import {randomUUID} from "node:crypto";
import {readFileSync} from "node:fs";
import {gunzipSync} from "node:zlib";
import {test,expect} from "@playwright/test";
import {pool} from "../server/db";
import {apiJsonRequest,loginForTests} from "../scripts/test-http";
import {requireDisposableE2eDatabase,loginAsSeededUser} from "./wave7-helpers";
import {seedProcurementEvidenceFixture,unwrapData,errorCode} from "../scripts/runtime-fixtures/procurement-line-evidence-fixture";
let cookie="",checkCookie="",thirdCookie="",admin=0,checker=0,third=0,checkerName="",savedInvoice=0;
let originalFlags:unknown,policies:Array<{id:number;is_active:boolean}>=[],policy=0;
let financeName="";
let fixture:Awaited<ReturnType<typeof seedProcurementEvidenceFixture>>;
const post=(url:string,body:unknown={},key=randomUUID(),actor=checkCookie)=>apiJsonRequest(url,{method:"POST",cookie:actor,body,headers:{"Idempotency-Key":key}});
const get=(url:string,actor=checkCookie)=>apiJsonRequest(url,{cookie:actor});
async function actor(label:string){const username=`${label}-${randomUUID().slice(0,8)}`,id=(await pool.query("INSERT INTO users(username,email,password,role,active,email_verified,default_organization_id) SELECT $1,$1||'@example.invalid',password,'admin',true,true,1 FROM users WHERE id=$2 RETURNING id",[username,admin])).rows[0].id;await pool.query("INSERT INTO organization_members(organization_id,user_id,application_role,active,status) VALUES(1,$1,'admin',true,'active')",[id]);return {id,username,cookie:(await loginForTests(username,"Admin123!"))!};}
async function submitted(lines=1, draftOnly=false){
 const c=await pool.connect();let id=0;try{await c.query("BEGIN");
 const po=(await c.query("INSERT INTO purchase_orders(organization_id,order_number,supplier_id,status,approval_status,currency_code,total_amount) VALUES(1,$1,$2,'APPROVED','APPROVED','ZAR',$3) RETURNING id",[randomUUID(),fixture.supplierId,lines*100])).rows[0].id;
 const p=(await c.query("INSERT INTO purchase_order_items(order_id,item_id,quantity,unit_price,total_price,unit_of_measure_id) VALUES($1,$2,$3,100,$4,$5) RETURNING id",[po,fixture.itemId,lines,lines*100,fixture.unitOfMeasureId])).rows[0].id;
 id=(await c.query("INSERT INTO invoices(organization_id,invoice_number,supplier_id,purchase_order_id,status,currency_code,subtotal,tax,total,paid_amount,due_amount,due_date,created_by) VALUES(1,$1,$2,$3,'DRAFT','ZAR',$4,$5,$6,0,$6,now()+interval '30 days',$7) RETURNING id",[randomUUID(),fixture.supplierId,po,lines*100,lines*15,lines*115,admin])).rows[0].id;
 await c.query("INSERT INTO invoice_items(invoice_id,item_id,purchase_order_item_id,description,quantity,unit_price,discount,tax_rate,tax_amount,total_price) SELECT $1,$2,$3,'Synthetic source fact',1,100,0,15,15,115 FROM generate_series(1,$4)",[id,fixture.itemId,p,lines]);
 // Deliberately a recorded legacy match, not proof of source freshness. The API must disclose that gap.
 await c.query("INSERT INTO ap_invoice_match_results(organization_id,invoice_id,purchase_order_id,status,match_type,matched_line_count,reviewed_by) VALUES(1,$1,$2,'MATCHED','synthetic_legacy_fixture',$3,$4)",[id,po,lines,admin]);await c.query("COMMIT");
 }catch(e){await c.query("ROLLBACK");throw e;}finally{c.release();}
 if(!draftOnly){const r=await post(`/ap/invoices/${id}/submit-approval`,{},randomUUID(),cookie);expect(r.status,JSON.stringify(r.json)).toBe(200);}return id;
}
async function approve(id:number,key=randomUUID(),who=checkCookie){return post(`/ap/invoices/${id}/approve`,{},key,who);}
test.beforeAll(async()=>{
 requireDisposableE2eDatabase();expect((await pool.query("SELECT current_database() n")).rows[0].n).toBe(new URL(process.env.TEST_DATABASE_URL!).pathname.slice(1));cookie=(await loginForTests("admin","Admin123!"))!;admin=(await pool.query("SELECT id FROM users WHERE username='admin'")).rows[0].id;
 originalFlags=(await pool.query("SELECT feature_flags FROM organization_settings WHERE organization_id=1")).rows[0].feature_flags;await pool.query("UPDATE organization_settings SET feature_flags=feature_flags||'{\"procurement_savings\":true,\"payment_risk\":false,\"sod\":false}' WHERE organization_id=1");fixture=await seedProcurementEvidenceFixture();
 const a=await actor("source-check"),b=await actor("source-third");checker=a.id;checkerName=a.username;checkCookie=a.cookie;third=b.id;thirdCookie=b.cookie;financeName=b.username;
 policies=(await pool.query("SELECT id,is_active FROM approval_policies WHERE organization_id=1 AND entity_type='invoice'")).rows;await pool.query("UPDATE approval_policies SET is_active=false WHERE organization_id=1 AND entity_type='invoice'");
 policy=(await pool.query("INSERT INTO approval_policies(organization_id,name,entity_type,amount_min,amount_max,approver_role,approval_level,is_active) VALUES(1,'Synthetic savings source policy','invoice',0,1000000,'admin',1,true) RETURNING id")).rows[0].id;
});
test.afterAll(async()=>{await pool.query("UPDATE organization_settings SET feature_flags=$1::jsonb WHERE organization_id=1",[JSON.stringify(originalFlags)]);await pool.query("UPDATE approval_policies SET is_active=false WHERE organization_id=1 AND entity_type='invoice'");for(const p of policies)await pool.query("UPDATE approval_policies SET is_active=$2 WHERE organization_id=1 AND id=$1",[p.id,p.is_active]);});
test("receipt-backed claim, independent Finance inbox review and frozen worker export",async({page,browser})=>{
 test.setTimeout(120000);
 const root="/v2/analytics/savings",id=await submitted(1,true),reason="Synthetic acceptance using original evidence";
 const src=(await pool.query(`SELECT i.purchase_order_id,i.governance_revision,x.id AS line_id,x.purchase_order_item_id
  FROM invoices i JOIN invoice_items x ON x.invoice_id=i.id WHERE i.organization_id=1 AND i.id=$1`,[id])).rows[0];
 const warehouse=(await pool.query("SELECT id FROM warehouses WHERE organization_id=1 ORDER BY id LIMIT 1")).rows[0].id;
 const original=(await pool.query("SELECT currency_code FROM app_settings WHERE organization_id=1")).rows[0].currency_code;
 const oldPhase=(await pool.query("SELECT phase2_enabled FROM procurement_feature_settings WHERE organization_id=1")).rows[0];
 await pool.query("INSERT INTO procurement_feature_settings(organization_id,phase2_enabled) VALUES(1,true) ON CONFLICT(organization_id) DO UPDATE SET phase2_enabled=true");
 await pool.query("UPDATE app_settings SET currency_code='ZAR' WHERE organization_id=1");
 try{
  await loginAsSeededUser(page,"admin",admin);
  async function upload(entityType:string,entityId:number,name:string){
   const csrf=await (await page.request.get("/api/csrf-token")).json();
   const r=await page.request.post("/api/documents/upload",{headers:{"X-CSRF-Token":csrf.data?.csrfToken??csrf.csrfToken},
    multipart:{entityType,entityId:String(entityId),file:{name,mimeType:"text/plain",buffer:Buffer.from("Synthetic baseline or invoice source")}}});
   expect(r.status(),await r.text()).toBe(201);return await r.json();
  }
  const supplierDoc=await upload("supplier",fixture.supplierId,"synthetic-savings-baseline.txt");
  const submittedBaseline=await post(root+"/baselines",{name:"Receipt backed claim baseline",code:`CLAIM-${randomUUID().slice(0,8)}`,reason,
   config:{supplierId:fixture.supplierId,itemId:fixture.itemId,unitOfMeasureId:fixture.unitOfMeasureId,documentId:supplierDoc.id,
    unitPrice:"125.00",currencyCode:"ZAR",effectiveFrom:"2020-01-01",expiresOn:"2040-01-01",rationale:reason}},randomUUID(),cookie);
  expect(submittedBaseline.status,JSON.stringify(submittedBaseline.json)).toBe(200);
  const request=unwrapData<{id:number}>(submittedBaseline.json,"baseline").id;
  const reviewed=await post(`/mdm/change-requests/${request}/approve`,{reason},randomUUID(),checkCookie);expect(reviewed.status,JSON.stringify(reviewed.json)).toBe(200);
  const applied=await post(`/mdm/change-requests/${request}/apply`,{reason},randomUUID(),checkCookie);expect(applied.status,JSON.stringify(applied.json)).toBe(200);
  const baselinePolicyId=unwrapData<{revision:{policy_id:number}}>(applied.json,"baseline applied").revision.policy_id;
  await page.goto("/analytics/savings");
  const cases=page.getByRole("region",{name:"Savings cases"}),caseTitle="Synthetic receipt savings case";
  await cases.getByLabel("Savings case title").fill(caseTitle);
  await cases.getByLabel("Case baseline").selectOption(String(baselinePolicyId));
  await cases.getByRole("button",{name:"Create savings case"}).click();
  await expect(cases.getByText(caseTitle+" · Hard savings")).toBeVisible();
  const doc=await upload("invoice",id,"synthetic-receipt-backed-invoice.txt");
  const facts=await post(`/v2/ap/invoices/${id}/savings-facts`,{expectedRevision:src.governance_revision,documentId:doc.id,documentVersion:doc.version,
   grossBeforeDiscount:"100",discountAmount:"0",taxAmount:"15",payableAmount:"115",currencyCode:"ZAR",
   lines:[{invoiceLineId:src.line_id,unitId:fixture.unitOfMeasureId,quantity:"1",unitPrice:"100",discountAmount:"0",netAmount:"100",taxAmount:"15"}]},randomUUID(),cookie);
  expect(facts.status,JSON.stringify(facts.json)).toBe(200);
  const receipt=await post("/ap/receipts",{receiptNumber:randomUUID(),purchaseOrderId:src.purchase_order_id,warehouseId:warehouse,
    items:[{receiptId:0,purchaseOrderItemId:src.purchase_order_item_id,itemId:fixture.itemId,quantity:1}]},randomUUID(),cookie);
  expect(receipt.status,JSON.stringify(receipt.json)).toBe(201);
  const matched=await post(`/ap/invoices/${id}/match`,{taxTolerancePct:15},randomUUID(),cookie);expect(matched.status,JSON.stringify(matched.json)).toBe(200);
  const submittedInvoice=await post(`/ap/invoices/${id}/submit-approval`,{},randomUUID(),cookie);expect(submittedInvoice.status,JSON.stringify(submittedInvoice.json)).toBe(200);
  const approved=await approve(id);
  expect(approved.status,JSON.stringify(approved.json)).toBe(200);
  expect(unwrapData<{savingsSourceEvidence:{state:string}}>(approved.json,"approval").savingsSourceEvidence.state).toBe("verified");
  const selection={invoiceId:id,invoiceLineId:src.line_id,baselinePolicyId};
  await pool.query(`CREATE FUNCTION synthetic_claim_audit_failure() RETURNS trigger LANGUAGE plpgsql AS $b$ BEGIN
   IF NEW.action='SAVINGS_CLAIM_SUBMITTED' THEN RAISE EXCEPTION 'synthetic claim audit failure'; END IF;RETURN NEW;END $b$;
   CREATE TRIGGER synthetic_claim_audit_failure BEFORE INSERT ON audit_logs FOR EACH ROW EXECUTE FUNCTION synthetic_claim_audit_failure()`);
  const failedKey=randomUUID();
  try{
   expect((await post(root+"/claims",selection,failedKey,cookie)).status).toBe(503);
   expect((await pool.query("SELECT count(*)::int n FROM procurement_savings_claims WHERE organization_id=1 AND invoice_id=$1",[id])).rows[0].n).toBe(0);
   expect((await pool.query("SELECT count(*)::int n FROM workflow_idempotency WHERE organization_id=1 AND idempotency_key=$1",[failedKey])).rows[0].n).toBe(0);
  }finally{await pool.query("DROP TRIGGER synthetic_claim_audit_failure ON audit_logs;DROP FUNCTION synthetic_claim_audit_failure()");}
  const claimPanel=page.getByRole("region",{name:"Savings claims",exact:true});
  await claimPanel.getByLabel("Approved baseline case").selectOption(String(baselinePolicyId));
  await claimPanel.getByLabel("Approved invoice ID").fill(String(id));
  await claimPanel.getByLabel("Invoice line ID").fill(String(src.line_id));
  const claimRequest=page.waitForRequest(r=>r.method()==="POST"&&new URL(r.url()).pathname==="/api"+root+"/claims");
  const claimResponse=page.waitForResponse(r=>r.request().method()==="POST"&&new URL(r.url()).pathname==="/api"+root+"/claims");
  await claimPanel.getByRole("button",{name:"Submit claim to Finance"}).click();
  const key=(await claimRequest).headers()["idempotency-key"];expect(key).toBeTruthy();
  const [fresh,retry]=await Promise.all([claimResponse,post(root+"/claims",selection,key,cookie)]);
  expect(fresh.status(),await fresh.text()).toBe(200);expect(retry.status,JSON.stringify(retry.json)).toBe(200);
  const claim=unwrapData<{id:string;proposal:{amount:string}}>(await fresh.json(),"claim");
  expect(claim.proposal.amount).toBe("25.00");expect(unwrapData(retry.json,"retry")).toEqual(claim);
  expect((await post(root+"/claims",{...selection,invoiceLineId:src.line_id+1},key,cookie)).status).toBe(409);
  expect((await post(root+"/claims",selection,randomUUID(),cookie)).status).toBe(409);
  expect((await post(`${root}/claims/${claim.id}/decision`,{kind:"validated"},randomUUID(),checkCookie)).status).toBe(403);
  expect((await post(`${root}/claims/${claim.id}/decision`,{kind:"validated"},randomUUID(),cookie)).status).toBe(403);
  const inbox=await get("/v2/action-inbox?state=active&pageSize=100",thirdCookie);expect(JSON.stringify(inbox.json)).toContain(`savings-claim:${claim.id}`);
  const finance=await browser.newContext({viewport:page.viewportSize()??undefined});
  try{
   const fp=await finance.newPage();await loginAsSeededUser(fp,financeName,third);
   await fp.goto("/operations/action-inbox");
   await fp.getByTestId(`action-inbox-item-savings-claim:${claim.id}`).getByRole("link",{name:"Open work item"}).click();
   const evidence=fp.getByRole("region",{name:"Claim evidence"});
   await expect(evidence).toContainText("Why this number?");
   await evidence.getByRole("button",{name:"Validate claim"}).click();
   await expect(evidence).toContainText("FINANCE VALIDATED");
  }finally{await finance.close();}
  await page.reload();
  await expect(claimPanel).toContainText("validated realized 25.00");
  const freezeResponse=page.waitForResponse(r=>r.request().method()==="POST"&&new URL(r.url()).pathname==="/api"+root+"/runs");
  await claimPanel.getByRole("button",{name:"Freeze ZAR CSV"}).click();
  const frozen=await freezeResponse;expect(frozen.status(),await frozen.text()).toBe(200);
  const manifest=unwrapData<{observationId:string;jobId:number;amount:string;rowCount:number}>(await frozen.json(),"frozen");
  await expect(claimPanel.getByRole("region",{name:"Saved savings observation"})).toContainText("frozen total 25.00 ZAR");
  expect(manifest.amount).toBe("25.00");expect(manifest.rowCount).toBe(1);
  expect((await get(root+"/runs/"+manifest.observationId,cookie)).status).toBe(200);
  await expect.poll(async()=>{const j=(await pool.query("SELECT status,last_error FROM export_jobs WHERE organization_id=1 AND id=$1",[manifest.jobId])).rows[0];if(j?.status==="failed")throw new Error(j.last_error);return j?.status;},{timeout:30000}).toBe("succeeded");
  const token=(await pool.query("SELECT download_token FROM export_jobs WHERE organization_id=1 AND id=$1",[manifest.jobId])).rows[0].download_token;
  const dl=await page.request.get(`/api/export/download/${manifest.jobId}?token=${token}`);
  expect(dl.status()).toBe(200);expect(gunzipSync(await dl.body()).toString()).toContain("25.00");
  const receiptId=unwrapData<{id:number}>(receipt.json,"receipt").id;
  expect((await post(`${root}/claims/${claim.id}/decision`,{kind:"reversed",reason},randomUUID(),thirdCookie)).status).toBe(409);
  const reversed=await post(`/v2/procurement/receipts/${receiptId}/reverse`,{reason},randomUUID(),cookie);
  expect([200,201],JSON.stringify(reversed.json)).toContain(reversed.status);
  const correction=await post(`${root}/claims/${claim.id}/decision`,{kind:"reversed",reason},randomUUID(),thirdCookie);
  expect(correction.status,JSON.stringify(correction.json)).toBe(200);
  const frozenAfter=await post(root+"/runs",{currency:"ZAR"},randomUUID(),cookie);
  expect(frozenAfter.status,JSON.stringify(frozenAfter.json)).toBe(200);
  expect(unwrapData(frozenAfter.json,"corrected snapshot")).toMatchObject({amount:"0.00",rowCount:2});
  expect(unwrapData((await get(root+"/runs/"+manifest.observationId,cookie)).json,"original snapshot")).toMatchObject({manifest:{amount:"25.00",rowCount:1}});
  await pool.query("UPDATE users SET warehouse_id=$2 WHERE id=$1",[admin,warehouse]);
  try{expect((await page.request.get(`/api/export/download/${manifest.jobId}?token=${token}`)).status()).toBe(403);}
  finally{await pool.query("UPDATE users SET warehouse_id=NULL WHERE id=$1",[admin]);}
  // Synthetic persisted scale fixture: the preceding flow is the real positive
  // match proof. These rows stress read/freeze/stream, not match eligibility.
  const scaleInvoice=await submitted(5001,true);
  const scale=(await pool.query(`INSERT INTO approval_history(organization_id,entity_type,entity_id,action,performed_by,level,new_status)
   VALUES(1,'invoice',$1,'approved',$2,1,'APPROVED') RETURNING id`,[scaleInvoice,checker])).rows[0].id;
  const proof=(await pool.query(`INSERT INTO procurement_invoice_approval_evidence(organization_id,invoice_id,approval_history_id,actor_user_id,
    source_revision,command_key,source_hash,source_evidence,coverage_state,exclusions)
    VALUES(1,$1,$2,$3,1,$4,repeat('a',64),'{}','unverified','[]') RETURNING id`,[scaleInvoice,scale,checker,randomUUID()])).rows[0].id;
  await pool.query(`WITH synthetic AS (
   INSERT INTO procurement_savings_claims(organization_id,invoice_id,invoice_line_id,approval_id,baseline_id,claimant_id,
    invoice_creator_id,invoice_approver_id,source_hash,amount,currency_code,proposal,approved_at,case_policy_id)
   SELECT 1,$1,x.id,$2,s.baseline_id,$3,$3,$4,repeat('a',64),0.03,'USD',
     jsonb_set(s.proposal,'{reportingCurrency}','"USD"'::jsonb),clock_timestamp(),s.case_policy_id
   FROM invoice_items x CROSS JOIN procurement_savings_claims s WHERE x.invoice_id=$1 AND s.organization_id=1 AND s.id=$5 RETURNING id
  ) INSERT INTO procurement_savings_claim_decisions(organization_id,claim_id,kind,actor_id)
   SELECT 1,id,'validated',$6 FROM synthetic`,[scaleInvoice,proof,admin,checker,claim.id,third]);
  const scaleRun=await post(root+"/runs",{currency:"USD"},randomUUID(),cookie);
  expect(scaleRun.status,JSON.stringify(scaleRun.json)).toBe(200);
  const large=unwrapData<typeof manifest>(scaleRun.json,"large snapshot");
  expect(large).toMatchObject({rowCount:5001,amount:"150.03"});
  const last=await get(`${root}/runs/${large.observationId}?page=51&pageSize=100`,cookie);
  expect(unwrapData<{items:unknown[];total:number}>(last.json,"last saved page")).toMatchObject({total:5001,items:[expect.objectContaining({ordinal:5001})]});
  await expect.poll(async()=>{const j=(await pool.query("SELECT status,last_error FROM export_jobs WHERE organization_id=1 AND id=$1",[large.jobId])).rows[0];if(j?.status==="failed")throw new Error(j.last_error);return j?.status;},{timeout:40000}).toBe("succeeded");
  const largeToken=(await pool.query("SELECT download_token FROM export_jobs WHERE organization_id=1 AND id=$1",[large.jobId])).rows[0].download_token;
  const largeDownload=await page.request.get(`/api/export/download/${large.jobId}?token=${largeToken}`);
  expect(largeDownload.status()).toBe(200);
  expect(gunzipSync(await largeDownload.body()).toString().trimEnd().split("\r\n")).toHaveLength(5002);
 }finally{
  await pool.query("UPDATE app_settings SET currency_code=$1 WHERE organization_id=1",[original]);
  if(oldPhase)await pool.query("UPDATE procurement_feature_settings SET phase2_enabled=$1 WHERE organization_id=1",[oldPhase.phase2_enabled]);
  else await pool.query("DELETE FROM procurement_feature_settings WHERE organization_id=1");
 }
});
test("draft transcription binds exact reconciled facts to the original invoice without granting eligibility",async({page})=>{
 const id=await submitted(1,true),url=`/v2/ap/invoices/${id}/savings-facts`;
 const invoice=(await pool.query("SELECT governance_revision FROM invoices WHERE organization_id=1 AND id=$1",[id])).rows[0];
 const line=(await pool.query("SELECT id FROM invoice_items WHERE invoice_id=$1",[id])).rows[0];
 await loginAsSeededUser(page,"admin",admin);
 const csrf=await (await page.request.get("/api/csrf-token")).json();
 const upload=await page.request.post("/api/documents/upload",{headers:{"X-CSRF-Token":csrf.data?.csrfToken??csrf.csrfToken},multipart:{
  entityType:"invoice",entityId:String(id),file:{name:"synthetic-invoice.txt",mimeType:"text/plain",buffer:Buffer.from("Synthetic invoice: 1 unit, 100.00 net, 15.00 tax, 115.00 ZAR payable")},
 }});
 expect(upload.status(),await upload.text()).toBe(201);
 const uploaded=await upload.json(),body={expectedRevision:invoice.governance_revision,documentId:uploaded.id,documentVersion:1,currencyCode:"ZAR",
  grossBeforeDiscount:"100.00",discountAmount:"0.00",taxAmount:"15.00",payableAmount:"115.00",
  lines:[{invoiceLineId:line.id,unitId:fixture.unitOfMeasureId,quantity:"1.00",unitPrice:"100.00",discountAmount:"0.00",netAmount:"100.00",taxAmount:"15.00"}]};
 expect((await post(url,{...body,expectedRevision:body.expectedRevision+1})).status).toBe(409);
 expect((await post(url,{...body,documentVersion:2})).status).toBe(400);
 expect((await post(url,{...body,payableAmount:"115.00000001"})).status).toBe(400);
 expect((await post(url,{...body,lines:[...body.lines,...body.lines]})).status).toBe(400);
 const key=randomUUID(),first=await post(url,body,key),retry=await post(url,body,key);
 expect(first.status,JSON.stringify(first.json)).toBe(200);expect(retry.status).toBe(200);
 const evidence=unwrapData<{id:string;eligibleForSavings:boolean}>(first.json,"transcription");
 expect(evidence.eligibleForSavings).toBe(false);expect(unwrapData(retry.json,"retry")).toEqual(evidence);
 const rows=(await pool.query("SELECT facts,document_hash FROM procurement_invoice_document_facts WHERE organization_id=1 AND invoice_id=$1",[id])).rows;
 expect(rows).toHaveLength(1);expect(rows[0].facts.lines[0].netAmount).toBe("100.00");expect(rows[0].document_hash).toMatch(/^[a-f0-9]{64}$/);
 await expect(pool.query("UPDATE procurement_invoice_document_facts SET facts='{}' WHERE organization_id=1 AND id=$1",[evidence.id])).rejects.toThrow();
 expect((await get(`/v2/ap/invoices/${id}/savings-source`)).status).toBe(404);
});
test("canonical approval, audit, balance, source, ledger and outbox commit once; unknown eligibility stays explicit",async()=>{
 savedInvoice=await submitted();expect((await approve(savedInvoice,randomUUID(),cookie)).status).toBe(403);
 const key=randomUUID(),responses=await Promise.all([approve(savedInvoice,key),approve(savedInvoice,key)]);for(const r of responses)expect(r.status,JSON.stringify(r.json)).toBe(200);expect(unwrapData(responses[0].json,"retry")).toEqual(unwrapData(responses[1].json,"retry"));expect((responses[0].json as {meta:{requestId:string}}).meta.requestId).not.toBe((responses[1].json as {meta:{requestId:string}}).meta.requestId);
 expect(unwrapData<{status:string}>(responses[0].json,"approval").status).toBe("APPROVED");
 const proof=(await pool.query("SELECT * FROM procurement_invoice_approval_evidence WHERE organization_id=1 AND invoice_id=$1",[savedInvoice])).rows;expect(proof).toHaveLength(1);expect(proof[0].actor_user_id).toBe(checker);expect(proof[0].coverage_state).toBe("unverified");expect(proof[0].source_evidence.lines[0].unitBasis).toBe("linked_po_at_approval_not_invoice_confirmation");
 for(const [table,scope,param] of [["approval_history","entity_type='invoice' AND entity_id=$1 AND action='approved'",savedInvoice],["event_outbox","aggregate_type='invoice' AND aggregate_id=$1 AND event_type='ap_invoice.approved'",String(savedInvoice)],["subledger_events","source_type='invoice' AND source_id=$1 AND event_type='invoice_approved'",String(savedInvoice)]])expect((await pool.query(`SELECT count(*)::int n FROM ${table} WHERE organization_id=1 AND ${scope}`,[param])).rows[0].n).toBe(1);
 const source=await get(`/v2/ap/invoices/${savedInvoice}/savings-source`);expect(source.status).toBe(200);const data=unwrapData<{eligibleForSavings:boolean;exclusions:string[];items:unknown[]}>(source.json,"source");expect(data.eligibleForSavings).toBe(false);expect(data.exclusions).toContain("match_freshness_unverified");expect(data.exclusions).toContain("invoice_unit_not_declared");expect(data.items).toHaveLength(1);
 expect((await get("/v2/action-inbox?state=all&pageSize=100")).status).toBe(200);expect((await pool.query("SELECT count(*)::int n FROM notifications WHERE organization_id=1 AND entity_type='invoice_approval' AND entity_id=$1 AND user_id=$2",[savedInvoice,checker])).rows[0].n).toBe(1);
 await expect(pool.query("UPDATE procurement_invoice_approval_evidence SET coverage_state='unverified' WHERE organization_id=1 AND invoice_id=$1",[savedInvoice])).rejects.toThrow();await expect(pool.query("UPDATE invoice_items SET unit_price=1 WHERE invoice_id=$1",[savedInvoice])).rejects.toThrow();
});
test("each failed authoritative write rolls back the entire approval and permits same-key retry",async()=>{
 test.setTimeout(90000);
 for(const table of ["approval_history","procurement_invoice_approval_evidence","event_outbox","subledger_events","audit_logs","notifications"]){
  const id=await submitted(),key=randomUUID(),balanceCount=(await pool.query("SELECT count(*)::int n FROM ap_balance_events WHERE organization_id=1 AND invoice_id=$1",[id])).rows[0].n;const condition=table==="audit_logs"?"NEW.action='AP_INVOICE_APPROVED'":table==="approval_history"?"NEW.entity_type='invoice' AND NEW.action='approved'":table==="event_outbox"?"NEW.event_type='ap_invoice.approved'":table==="subledger_events"?"NEW.event_type='invoice_approved'":table==="notifications"?"NEW.entity_type='invoice_approval'":"true";
  await pool.query(`CREATE FUNCTION source_fail() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF ${condition} THEN RAISE EXCEPTION 'synthetic invoice source failure'; END IF; RETURN NEW; END $$;CREATE TRIGGER source_fail BEFORE INSERT ON ${table} FOR EACH ROW EXECUTE FUNCTION source_fail()`);
  try{const r=await approve(id,key);expect(r.status,table+JSON.stringify(r.json)).toBe(503);expect(JSON.stringify(r.json)).not.toContain("synthetic invoice source failure");expect((await pool.query("SELECT status FROM invoices WHERE organization_id=1 AND id=$1",[id])).rows[0].status).toBe("PENDING_APPROVAL");expect((await pool.query("SELECT count(*)::int n FROM procurement_invoice_approval_evidence WHERE organization_id=1 AND invoice_id=$1",[id])).rows[0].n).toBe(0);expect((await pool.query("SELECT count(*)::int n FROM approval_history WHERE organization_id=1 AND entity_type='invoice' AND entity_id=$1 AND action='approved'",[id])).rows[0].n).toBe(0);expect((await pool.query("SELECT count(*)::int n FROM workflow_idempotency WHERE organization_id=1 AND idempotency_key=$1",[key])).rows[0].n).toBe(0);}
  finally{await pool.query(`DROP TRIGGER source_fail ON ${table};DROP FUNCTION source_fail()`);}
  expect((await pool.query("SELECT count(*)::int n FROM ap_balance_events WHERE organization_id=1 AND invoice_id=$1",[id])).rows[0].n).toBe(balanceCount);
  for(const [target,scope,param] of [["event_outbox","aggregate_type='invoice' AND aggregate_id=$1 AND event_type='ap_invoice.approved'",String(id)],["subledger_events","source_type='invoice' AND source_id=$1 AND event_type='invoice_approved'",String(id)],["notifications","entity_type='invoice_approval' AND entity_id=$1",id],["audit_logs","resource_type='invoice' AND resource_id=$1 AND action='AP_INVOICE_APPROVED'",id]])expect((await pool.query(`SELECT count(*)::int n FROM ${target} WHERE organization_id=1 AND ${scope}`,[param])).rows[0].n).toBe(0);
  expect((await approve(id,key)).status,table).toBe(200);
 }
});
test("approval levels use the current submission cycle and independent actors",async()=>{
 const extra=(await pool.query("INSERT INTO approval_policies(organization_id,name,entity_type,amount_min,amount_max,approver_role,approval_level,is_active) VALUES(1,'Synthetic second source level','invoice',0,1000000,'admin',2,true) RETURNING id")).rows[0].id;
 try{const id=await submitted(),first=await approve(id);expect(first.status).toBe(200);expect(unwrapData<{status:string}>(first.json,"step").status).toBe("PENDING_APPROVAL");expect((await get(`/v2/ap/invoices/${id}/savings-source`)).status).toBe(404);expect((await approve(id)).status).toBe(403);const final=await approve(id,randomUUID(),thirdCookie);expect(final.status).toBe(200);expect(unwrapData<{status:string}>(final.json,"final").status).toBe("APPROVED");}finally{await pool.query("UPDATE approval_policies SET is_active=false WHERE organization_id=1 AND id=$1",[extra]);}
});
test("source facts stay frozen and 5,001 lines are paged without truncating counts",async()=>{
 test.setTimeout(90000);const id=await submitted(5001),r=await approve(id);expect(r.status,JSON.stringify(r.json)).toBe(200);
 for(const n of [25,50,100]){const s=await get(`/v2/ap/invoices/${id}/savings-source?pageSize=${n}`);expect(s.status).toBe(200);const d=unwrapData<{total:number;items:unknown[]}>(s.json,"scale");expect(d.total).toBe(5001);expect(d.items).toHaveLength(n);}
 const before=await get(`/v2/ap/invoices/${id}/savings-source?pageSize=100`);await pool.query("UPDATE units_of_measure SET name='Changed current source label' WHERE organization_id=1 AND id=$1",[fixture.unitOfMeasureId]);expect(unwrapData((await get(`/v2/ap/invoices/${id}/savings-source?pageSize=100`)).json,"frozen")).toEqual(unwrapData(before.json,"frozen"));expect(unwrapData<{items:unknown[]}>((await get(`/v2/ap/invoices/${id}/savings-source?page=51&pageSize=100`)).json,"last").items).toHaveLength(1);
});
test("source access and invalid/legacy references fail closed",async()=>{
 expect((await get("/v2/ap/invoices/2147483647/savings-source")).status).toBe(404);expect((await get(`/v2/ap/invoices/${savedInvoice}/savings-source?pageSize=5000`)).status).toBe(400);
 const id=await submitted();expect((await apiJsonRequest(`/ap/invoices/${id}/approve`,{cookie:checkCookie,method:"POST",body:{}})).status).toBe(400);
 await pool.query("UPDATE organization_members SET active=false WHERE organization_id=1 AND user_id=$1",[checker]);try{expect([401,403]).toContain((await get(`/v2/ap/invoices/${savedInvoice}/savings-source`)).status);}finally{await pool.query("UPDATE organization_members SET active=true WHERE organization_id=1 AND user_id=$1",[checker]);}
});
test("approval evidence migration is repeatable without rewriting saved observations",async()=>{
 const sql=readFileSync("migrations/20261124180000_savings_invoice_approval_evidence.sql","utf8"),c=await pool.connect();try{await c.query("BEGIN");await c.query(sql);await c.query(sql);await c.query("ROLLBACK");}finally{c.release();}
 await expect(pool.query("DELETE FROM procurement_invoice_approval_evidence WHERE organization_id=1")).rejects.toThrow();
});
test("baseline read permission never implies invoice access; grants and revocation are rechecked",async()=>{
 const id=await submitted();expect((await approve(id)).status).toBe(200);
 const role=(await pool.query("INSERT INTO custom_roles(organization_id,name,created_by,is_active) VALUES(1,$1,$2,true) RETURNING id",[randomUUID(),admin])).rows[0].id;
 for(const r of ["reports","finance","purchases","suppliers","inventory","master_data","documents"])await pool.query("INSERT INTO custom_role_permissions(role_id,resource,permission_type) VALUES($1,$2,'read')",[role,r]);
 const u=`source-reader-${randomUUID().slice(0,8)}`,user=(await pool.query("INSERT INTO users(username,email,password,role,active,email_verified,default_organization_id,preferences) SELECT $1,$1||'@example.invalid',password,'custom',true,true,1,jsonb_build_object('customRoleId',$3::int) FROM users WHERE id=$2 RETURNING id",[u,admin,role])).rows[0].id;
 await pool.query("INSERT INTO organization_members(organization_id,user_id,application_role,active,status) VALUES(1,$1,'custom',true,'active')",[user]);const reader=(await loginForTests(u,"Admin123!"))!;
 expect((await get("/v2/analytics/savings/baselines",reader)).status).toBe(200);expect((await get(`/v2/ap/invoices/${id}/savings-source`,reader)).status).toBe(403);
 await pool.query("INSERT INTO custom_role_permissions(role_id,resource,permission_type) VALUES($1,'invoices','read')",[role]);expect((await get(`/v2/ap/invoices/${id}/savings-source`,reader)).status).toBe(200);
 await pool.query("DELETE FROM custom_role_permissions WHERE role_id=$1 AND resource='invoices'",[role]);expect((await get(`/v2/ap/invoices/${id}/savings-source`,reader)).status).toBe(403);
 expect((await apiJsonRequest(`/v2/ap/invoices/${id}/savings-source`)).status).toBe(401);
});
test("browser deep link explains gaps, paginates facts and retries without fabricating savings",async({page},info)=>{
 savedInvoice=await submitted();expect((await approve(savedInvoice)).status).toBe(200);
 await loginAsSeededUser(page,checkerName,checker);const errors:string[]=[];page.on("pageerror",e=>errors.push(e.message));await page.goto(`/analytics/savings?invoiceId=${savedInvoice}`);
 const section=page.getByRole("region",{name:"Invoice approval source",exact:true});await expect(section).toContainText("Not eligible for a savings claim");await expect(section).toContainText("No savings amount is calculated");await section.getByRole("heading",{name:"Invoice approval source facts",exact:true}).scrollIntoViewIfNeeded();expect(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth)).toBe(true);await page.screenshot({path:info.outputPath("invoice-source.png"),fullPage:true});expect(errors).toEqual([]);
 await page.route("**/api/v2/ap/invoices/*/savings-source?*",r=>r.fulfill({status:503,contentType:"application/json",body:JSON.stringify({ok:false,error:{message:"Synthetic source failure"}})}));await page.reload();await expect(section.getByRole("button",{name:"Retry invoice source",exact:true})).toBeVisible();await page.unroute("**/api/v2/ap/invoices/*/savings-source?*");await section.getByRole("button",{name:"Retry invoice source",exact:true}).click();await expect(section).toContainText("Not eligible for a savings claim");
});
