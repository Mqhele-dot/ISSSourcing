import {randomUUID} from "node:crypto";
import {readFileSync} from "node:fs";
import {test,expect} from "@playwright/test";
import {pool} from "../server/db";
import {apiJsonRequest,loginForTests} from "../scripts/test-http";
import {requireDisposableE2eDatabase,loginAsSeededUser} from "./wave7-helpers";
import {seedProcurementEvidenceFixture,unwrapData,errorCode} from "../scripts/runtime-fixtures/procurement-line-evidence-fixture";
let cookie="",checkerCookie="",admin=0,checker=0,checkerName="",documentId=0,firstRequest=0,policyId=0,version=0;
let fixture:Awaited<ReturnType<typeof seedProcurementEvidenceFixture>>,originalFlags:unknown;
const root="/v2/analytics/savings",why="Synthetic test Finance review of original evidence";
const post=(path:string,body:unknown,key=randomUUID(),actor=cookie)=>apiJsonRequest(path,{method:"POST",cookie:actor,body,headers:{"Idempotency-Key":key}});
const get=(path:string,actor=cookie)=>apiJsonRequest(path,{cookie:actor});
const config=()=>({supplierId:fixture.supplierId,itemId:fixture.itemId,unitOfMeasureId:fixture.unitOfMeasureId,documentId,unitPrice:"125.12345678",currencyCode:"ZAR",effectiveFrom:"2026-01-01",expiresOn:"2027-01-01",rationale:why});
const body=()=>({code:`SAVE-${randomUUID().slice(0,8)}`,name:"Synthetic savings baseline",config:config(),reason:why});
async function submit(input:unknown=body(),key=randomUUID()){const r=await post(root+"/baselines",input,key);expect(r.status,JSON.stringify(r.json)).toBe(200);return unwrapData<{id:number}>(r.json,"submitted").id;}
async function approve(id:number,actor=checkerCookie){return post(`/mdm/change-requests/${id}/approve`,{reason:why},randomUUID(),actor);}
async function apply(id:number,actor=checkerCookie){return post(`/mdm/change-requests/${id}/apply`,{reason:why},randomUUID(),actor);}
test.beforeAll(async({browser})=>{
 requireDisposableE2eDatabase();expect((await pool.query("SELECT current_database() n")).rows[0].n).toBe(new URL(process.env.TEST_DATABASE_URL!).pathname.slice(1));cookie=(await loginForTests("admin","Admin123!"))!;
 admin=(await pool.query("SELECT id FROM users WHERE username='admin'")).rows[0].id;fixture=await seedProcurementEvidenceFixture();originalFlags=(await pool.query("SELECT feature_flags FROM organization_settings WHERE organization_id=1")).rows[0].feature_flags;
 await pool.query("UPDATE organization_settings SET feature_flags=coalesce(feature_flags,'{}')||'{\"procurement_savings\":true,\"sod\":false,\"payment_risk\":false}' WHERE organization_id=1");
 checkerName=`save-check-${randomUUID().slice(0,8)}`;checker=(await pool.query("INSERT INTO users(username,email,password,role,active,email_verified,default_organization_id) SELECT $1,$1||'@example.invalid',password,'admin',true,true,1 FROM users WHERE id=$2 RETURNING id",[checkerName,admin])).rows[0].id;
 await pool.query("INSERT INTO organization_members(organization_id,user_id,application_role,active,status) VALUES(1,$1,'admin',true,'active')",[checker]);checkerCookie=(await loginForTests(checkerName,"Admin123!"))!;
 const context=await browser.newContext(),page=await context.newPage();try{await loginAsSeededUser(page,"admin",admin);const csrf=await page.request.get("/api/csrf-token"),j=await csrf.json();const upload=await page.request.post("/api/documents/upload",{headers:{"X-CSRF-Token":j.data?.csrfToken??j.csrfToken},multipart:{entityType:"supplier",entityId:String(fixture.supplierId),file:{name:"synthetic-baseline.txt",mimeType:"text/plain",buffer:Buffer.from("SYNTHETIC QUOTE: unit 125.12345678 ZAR; not business data")}}});expect(upload.status(),await upload.text()).toBe(201);documentId=(await upload.json()).id;}finally{await context.close();}
});
test.afterAll(async()=>{await pool.query("UPDATE organization_settings SET feature_flags=$1::jsonb WHERE organization_id=1",[JSON.stringify(originalFlags)]);});
test("independent Finance review, exact publication and concurrent application",async()=>{
 firstRequest=await submit();const self=await post(`/mdm/change-requests/${firstRequest}/approve`,{reason:why,allowAdminOverride:true});expect(self.status).toBe(403);expect(errorCode(self.json)).toBe("SAVINGS_INDEPENDENCE_REQUIRED");
 expect((await apply(firstRequest)).status).toBe(409);expect((await approve(firstRequest)).status).toBe(200);
 const published=await Promise.all([apply(firstRequest),apply(firstRequest)]);for(const r of published)expect(r.status,JSON.stringify(r.json)).toBe(200);
 const a=unwrapData<{revision:{id:string;policy_id:number;version:number}}>(published[0].json,"applied"),b=unwrapData<typeof a>(published[1].json,"replayed");expect(a.revision.id).toBe(b.revision.id);policyId=a.revision.policy_id;version=a.revision.version;
 const row=(await pool.query("SELECT unit_price,source_evidence,approved_by FROM procurement_savings_baseline_revisions WHERE organization_id=1 AND policy_id=$1",[policyId])).rows[0];expect(row.unit_price).toBe("125.12345678");expect(row.source_evidence.document.id).toBe(documentId);expect(row.approved_by).toBe(checker);
 const inbox=await get("/v2/action-inbox?state=history&pageSize=100");expect(inbox.status,JSON.stringify(inbox.json)).toBe(200);expect(JSON.stringify(inbox.json)).toContain(`savings-baseline:${firstRequest}`);
});
test("submission retries and strict ownership, source and precision inputs",async()=>{
 const b=body(),key=randomUUID(),ids=await Promise.all([submit(b,key),submit(b,key)]);expect(ids[0]).toBe(ids[1]);expect((await post(root+"/baselines",{...b,name:"Different payload"},key)).status).toBe(409);
 for(const patch of [{organizationId:999},{approvedBy:checker},{total:100}])expect((await post(root+"/baselines",{...body(),...patch})).status).toBe(400);
 for(const cfg of [{unitPrice:"NaN"},{unitPrice:"1e8"},{unitPrice:"0"},{effectiveFrom:"2026-02-30"},{expiresOn:"2026-01-01"}])expect((await post(root+"/baselines",{...body(),config:{...config(),...cfg}})).status).toBe(400);
 const foreign=(await pool.query("INSERT INTO organizations(id,name) SELECT coalesce(max(id),0)+100,'Synthetic foreign savings' FROM organizations RETURNING id")).rows[0].id;
 const s=(await pool.query("INSERT INTO suppliers(organization_id,name,status) VALUES($1,'Private savings supplier','active') RETURNING id",[foreign])).rows[0].id;expect((await post(root+"/baselines",{...body(),config:{...config(),supplierId:s}})).status).toBe(409);
});
test("independent rejection is audited, retry-safe and cannot publish",async()=>{
 const id=await submit();const path=`/mdm/change-requests/${id}/reject`;
 expect((await post(path,{reason:why})).status).toBe(403);
 expect((await post(path,{reason:why},randomUUID(),checkerCookie)).status).toBe(200);
 expect((await post(path,{reason:why},randomUUID(),checkerCookie)).status).toBe(200);
 expect((await apply(id)).status).toBe(409);
 expect((await pool.query("SELECT count(*)::int n FROM audit_logs WHERE organization_id=1 AND action='SAVINGS_BASELINE_REJECTED' AND resource_id=$1",[id])).rows[0].n).toBe(1);
});
test("stale sources and approved payload cannot publish; audit failure rolls back and retries",async()=>{
 const stale=await submit();expect((await approve(stale)).status).toBe(200);await pool.query("UPDATE documents SET archived_at=clock_timestamp() WHERE organization_id=1 AND id=$1",[documentId]);try{expect((await apply(stale)).status).toBe(409);}finally{await pool.query("UPDATE documents SET archived_at=NULL WHERE organization_id=1 AND id=$1",[documentId]);}
 const tamper=await submit();await approve(tamper);await pool.query("UPDATE mdm_change_requests SET proposed_patch=jsonb_set(proposed_patch,'{config,unitPrice}','\"999.00\"') WHERE organization_id=1 AND id=$1",[tamper]);expect((await apply(tamper)).status).toBe(409);
 const id=await submit();await approve(id);const before=Number((await pool.query("SELECT count(*) n FROM mdm_procurement_policies WHERE organization_id=1")).rows[0].n);
 await pool.query("CREATE FUNCTION b5_savings_fail() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.action='SAVINGS_BASELINE_APPLIED' THEN RAISE EXCEPTION 'synthetic savings audit failure'; END IF;RETURN NEW;END $$;CREATE TRIGGER b5_savings_fail BEFORE INSERT ON audit_logs FOR EACH ROW EXECUTE FUNCTION b5_savings_fail()");
 try{const r=await apply(id);expect(r.status).toBe(500);expect(JSON.stringify(r.json)).not.toContain("synthetic savings audit failure");expect(Number((await pool.query("SELECT count(*) n FROM mdm_procurement_policies WHERE organization_id=1")).rows[0].n)).toBe(before);expect((await pool.query("SELECT status FROM mdm_change_requests WHERE organization_id=1 AND id=$1",[id])).rows[0].status).toBe("approved");}finally{await pool.query("DROP TRIGGER b5_savings_fail ON audit_logs;DROP FUNCTION b5_savings_fail()");}
 expect((await apply(id)).status).toBe(200);
});
test("amendments append and reject stale versions; withdrawal preserves immutable history",async()=>{
 const old=(await pool.query("SELECT to_jsonb(r) evidence FROM procurement_savings_baseline_revisions r WHERE organization_id=1 AND policy_id=$1",[policyId])).rows[0].evidence;
 const id=await submit({...body(),policyId,expectedVersion:version,config:{...config(),unitPrice:"120.00"}});await approve(id);expect((await apply(id)).status).toBe(200);version++;
 expect((await post(root+"/baselines",{...body(),policyId,expectedVersion:version-1})).status).toBe(409);
 const w=await post(`${root}/baselines/${policyId}/withdrawal`,{expectedVersion:version,reason:why});expect(w.status).toBe(200);const withdrawal=unwrapData<{id:number}>(w.json,"withdrawal").id;await approve(withdrawal);expect((await apply(withdrawal)).status).toBe(200);version++;
 expect((await pool.query("SELECT to_jsonb(r) evidence FROM procurement_savings_baseline_revisions r WHERE organization_id=1 AND id=$1",[old.id])).rows[0].evidence).toEqual(old);
 await expect(pool.query("UPDATE procurement_savings_baseline_revisions SET active=true WHERE organization_id=1 AND policy_id=$1",[policyId])).rejects.toThrow();
 const history=await get(`${root}/baselines/${policyId}/history`);expect(unwrapData<{items:unknown[];total:number}>(history.json,"history").total).toBe(3);
});
test("revoked Finance access is denied by both savings and generic Master Data readers",async()=>{
 const role=(await pool.query("INSERT INTO custom_roles(organization_id,name,created_by,is_active) VALUES(1,$1,$2,true) RETURNING id",[randomUUID(),admin])).rows[0].id;
 for(const r of ["reports","finance","purchases","suppliers","inventory","master_data","documents"])await pool.query("INSERT INTO custom_role_permissions(role_id,resource,permission_type) VALUES($1,$2,'read')",[role,r]);
 const u=`save-reader-${randomUUID().slice(0,8)}`,id=(await pool.query("INSERT INTO users(username,email,password,role,active,email_verified,default_organization_id,preferences) SELECT $1,$1||'@example.invalid',password,'custom',true,true,1,jsonb_build_object('customRoleId',$3::int) FROM users WHERE id=$2 RETURNING id",[u,admin,role])).rows[0].id;await pool.query("INSERT INTO organization_members(organization_id,user_id,application_role,active,status) VALUES(1,$1,'custom',true,'active')",[id]);const actor=(await loginForTests(u,"Admin123!"))!;
 expect((await get(root+"/baselines",actor)).status).toBe(200);await pool.query("DELETE FROM custom_role_permissions WHERE role_id=$1 AND resource='finance'",[role]);expect((await get(root+"/baselines",actor)).status).toBe(403);expect((await get(`/mdm/change-requests/${firstRequest}`,actor)).status).toBe(403);
 const list=await get("/mdm/change-requests",actor);expect(list.status).toBe(200);expect(JSON.stringify(list.json)).not.toContain("savings_baseline");
});
test("browser original-evidence review, independent apply, history and retry states",async({page},info)=>{
 test.setTimeout(90000);const b=body();await loginAsSeededUser(page,"admin",admin);await page.goto("/analytics/savings");
 await page.getByLabel("Baseline code",{exact:true}).fill(b.code);await page.getByLabel("Baseline name",{exact:true}).fill(b.name);
 for(const [kind,id,search] of [["supplier",fixture.supplierId,fixture.suffix],["item and unit",fixture.itemId,fixture.suffix],["original document",documentId,"synthetic-baseline"]] as const){await page.getByLabel(`Find ${kind}`,{exact:true}).fill(search);const s=page.getByLabel(kind,{exact:true});await expect(s.locator(`option[value='${id}']`)).toHaveCount(1);await s.selectOption(String(id));expect(await s.inputValue()).toBe(String(id));}
 await page.getByLabel("currency",{exact:true}).selectOption("ZAR");await page.getByLabel("Counterfactual unit price excluding tax",{exact:true}).fill(b.config.unitPrice);await page.getByLabel("Effective from",{exact:true}).fill(b.config.effectiveFrom);await page.getByLabel("Expires on (exclusive)",{exact:true}).fill(b.config.expiresOn);await page.getByLabel("Baseline rationale",{exact:true}).fill(why);await page.getByLabel("Submission reason",{exact:true}).fill(why);
 const submitted=page.waitForResponse(r=>r.url().endsWith("/api/v2/analytics/savings/baselines")&&r.request().method()==="POST");await page.getByRole("button",{name:"Submit for independent Finance review",exact:true}).click();const response=await submitted;expect(response.status()).toBe(200);const id=(await response.json()).data.id;await expect(page.getByRole("button",{name:"Independently approve baseline",exact:true})).toBeDisabled();
 await loginAsSeededUser(page,checkerName,checker);const errors:string[]=[];page.on("pageerror",e=>errors.push(e.message));
 await page.goto(`/analytics/savings?requestId=${id}`);await expect(page.getByRole("heading",{name:"Procurement Savings",exact:true})).toBeVisible();await expect(page.getByRole("region",{name:"Finance baseline review"})).toContainText("pending_approval");
 await page.getByLabel("Finance review reason",{exact:true}).fill(why);await page.getByRole("button",{name:"Independently approve baseline",exact:true}).click();await expect(page.getByRole("region",{name:"Finance baseline review"})).toContainText("approved");await page.getByRole("button",{name:"Apply approved baseline",exact:true}).click();await expect(page.getByRole("region",{name:"Finance baseline review"})).toContainText("applied");
 await expect(page.getByRole("region",{name:"Published baselines"})).toContainText("125.12345678 ZAR");await page.getByRole("button",{name:`History of ${b.code}`,exact:true}).click();await expect(page.getByRole("region",{name:"Immutable baseline history"})).toContainText("Version 1");expect(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth)).toBe(true);
 await page.getByRole("region",{name:"Finance baseline review"}).scrollIntoViewIfNeeded();await page.screenshot({path:info.outputPath("savings-review.png"),fullPage:true});expect(errors).toEqual([]);
 await page.route("**/api/v2/analytics/savings/baselines?*",r=>r.fulfill({status:503,contentType:"application/json",body:JSON.stringify({ok:false,error:{message:"Synthetic retry state"}})}));await page.reload();await expect(page.getByRole("button",{name:"Retry baselines",exact:true})).toBeVisible();await page.unroute("**/api/v2/analytics/savings/baselines?*");await page.getByRole("button",{name:"Retry baselines",exact:true}).click();await expect(page.getByRole("region",{name:"Published baselines"})).toContainText("125.12345678 ZAR");
});
test("5,001 synthetic baseline records keep complete totals and bounded pages",async()=>{
 requireDisposableE2eDatabase();const c=await pool.connect(),prefix=`synthetic-scale-${randomUUID()}`;
 try{await c.query("BEGIN");
  const sample=(await c.query("SELECT * FROM procurement_savings_baseline_revisions WHERE organization_id=1 ORDER BY id LIMIT 1")).rows[0];
  await c.query("INSERT INTO mdm_procurement_policies(organization_id,code,name,policy_type,config,active) SELECT 1,$1||n,'Synthetic scale fixture','savings_baseline',$2::jsonb,true FROM generate_series(1,5001)n",[prefix,JSON.stringify(sample.config)]);
  await c.query("INSERT INTO mdm_change_requests(organization_id,domain,entity_id,action,proposed_patch,status,submitted_by,approved_by,reason) SELECT 1,'procurement-policies',p.id,'create',jsonb_build_object('code',p.code,'policyType','savings_baseline','config',p.config),'applied',$2,$3,'Synthetic scale fixture, not business approval' FROM mdm_procurement_policies p WHERE p.organization_id=1 AND p.code LIKE $1||'%'",[prefix,admin,checker]);
  await c.query("INSERT INTO procurement_savings_baseline_approvals(organization_id,change_request_id,policy_id,submitted_by,approved_by,payload,source_evidence,reason) SELECT 1,r.id,r.entity_id,$2,$3,r.proposed_patch,$4::jsonb,'Synthetic scale fixture, not business approval' FROM mdm_change_requests r JOIN mdm_procurement_policies p ON p.organization_id=r.organization_id AND p.id=r.entity_id WHERE r.organization_id=1 AND p.code LIKE $1||'%'",[prefix,admin,checker,JSON.stringify(sample.source_evidence)]);
  await c.query("INSERT INTO procurement_savings_baseline_revisions(organization_id,policy_id,version,change_request_id,approval_id,config,name,code,unit_price,active,source_evidence,approved_by,applied_by,approved_at) SELECT 1,p.id,1,r.id,a.id,p.config,p.name,p.code,$2,true,a.source_evidence,$3,$3,a.approved_at FROM mdm_procurement_policies p JOIN mdm_change_requests r ON r.entity_id=p.id AND r.organization_id=p.organization_id JOIN procurement_savings_baseline_approvals a ON a.change_request_id=r.id AND a.organization_id=r.organization_id WHERE p.organization_id=1 AND p.code LIKE $1||'%'",[prefix,sample.unit_price,checker]);await c.query("COMMIT");
 }catch(e){await c.query("ROLLBACK");throw e;}finally{c.release();}
 for(const size of [25,50,100]){const r=await get(`${root}/baselines?pageSize=${size}`);expect(r.status,JSON.stringify(r.json)).toBe(200);const d=unwrapData<{items:unknown[];total:number}>(r.json,"scale");expect(d.total).toBeGreaterThanOrEqual(5001);expect(d.items).toHaveLength(size);}
 expect((await get(`${root}/requests/${firstRequest}`)).status).toBe(200);expect((await get(`${root}/requests/2147483647`)).status).toBe(404);
});
test("additive migration reapplies and keeps immutable approval evidence",async()=>{const sql=readFileSync("migrations/20261122180000_procurement_savings_baselines.sql","utf8"),c=await pool.connect();try{await c.query("BEGIN");await c.query(sql);await c.query(sql);await c.query("ROLLBACK");}finally{c.release();}await expect(pool.query("DELETE FROM procurement_savings_baseline_approvals WHERE organization_id=1")).rejects.toThrow();});
