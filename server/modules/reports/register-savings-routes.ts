import type {Express,RequestHandler} from "express";
import {z} from "zod";
import {governanceTransaction,governanceRetry,governanceEnabled,GovernanceError} from "../rbac/governance-context";
import {getTenantContext} from "../../organization-context";
import {sendOk,sendError} from "../../api-response";
import {appendAuditEventWithClient} from "../../services/audit-chain-client";
import {savingsAccess,savingsSources,ownedSavingsConfigSql} from "../master-data/governed-savings-baseline";
import {DocumentAccessError} from "../documents/document-access";
import {savingsBaselineProposal,savingsPage,savingsBaselineNotice} from "@shared/procurement-savings";
import {savingsInvoiceFactsInput} from "@shared/savings-invoice-facts";
import {recordSavingsInvoiceFacts} from "../accounts-payable/savings-invoice-facts";
import {proposeSavingsClaim,decideSavingsClaim} from "./savings-claims";
import {freezeSavingsRun,readSavingsRun} from "./savings-run-store";
import {createExportJob} from "../exports/export-jobs";
import type {PoolClient} from "pg";
export function registerSavingsRoutes(app:Express,auth:{ensureAuthenticated:RequestHandler}){
 const wrap=(work:(c:PoolClient,req:Parameters<RequestHandler>[0])=>Promise<unknown>):RequestHandler=>async(req,res)=>{
  try{const result=await governanceTransaction(c=>work(c,req));res.setHeader("Cache-Control","private, no-store");return sendOk(res,result);}
  catch(e){if(e instanceof GovernanceError||e instanceof DocumentAccessError)return sendError(res,e.status,e.code,e.message);if((e as {constraint?:string}).constraint==="savings_claim_approval_line_unique")return sendError(res,409,"SAVINGS_ALREADY_CLAIMED","A claim already exists for this approval and invoice line.");if(e instanceof z.ZodError)return sendError(res,400,"SAVINGS_INPUT_INVALID",req.path.endsWith("/savings-facts")?"Enter supported invoice fields and exact decimal strings for all lines and totals.":"Use supported fields, exact decimal prices, valid exclusive dates and 25/50/100 pagination.");
   if(["42P01","42703"].includes((e as {code?:string}).code??""))return sendError(res,409,"SAVINGS_SETUP_REQUIRED",`Savings evidence storage is not installed. Ask an administrator to review the separately approved ${req.path.endsWith("/savings-facts")?"20261127120000_savings_invoice_document_facts.sql":req.path.endsWith("/savings-source")?"20261124180000_savings_invoice_approval_evidence.sql":"20261122180000_procurement_savings_baselines.sql"} migration and its prerequisites before enabling this capability.`);
   console.error(JSON.stringify({event:"savings_failed",code:(e as {code?:string}).code??"UNKNOWN",requestId:getTenantContext().correlationId}));return sendError(res,503,"SAVINGS_UNAVAILABLE","The savings evidence could not be processed. Retry with the same command key; no partial publication was saved.");}
 };
 const root="/api/v2/analytics/savings";
 const intId=z.number().int().positive().max(2147483647);
 const claimId=z.string().regex(/^[1-9][0-9]{0,17}$/);
 app.post(root+"/cases",auth.ensureAuthenticated,wrap(async(c,req)=>{
  const t=getTenantContext(),org=t.organizationId,a=await savingsAccess(c,org);
  if(!await a.can("finance","create")||!await a.can("invoices"))throw new GovernanceError("SAVINGS_CASE_DENIED","Current invoice read and Finance create access are required.",403);
  if(!await governanceEnabled(org,"procurement_savings",c))throw new GovernanceError("SAVINGS_DISABLED","Savings cases are not enabled.");
  const decimal=z.string().regex(/^(?:0|[1-9]\d{0,19})(?:\.\d{1,8})?$/).optional();
  const p=z.object({policyId:intId,title:z.string().trim().min(2).max(160),target:decimal,expected:decimal,contracted:decimal}).strict().parse(req.body);
  return governanceRetry(c,org,t.userId,req.get("Idempotency-Key")??"","SAVINGS_CASE_CREATED",p,async()=>{
   const b=(await c.query(`SELECT r.id,r.config FROM procurement_savings_baseline_revisions r WHERE r.organization_id=$1 AND r.policy_id=$2 AND r.active
       AND r.id=(SELECT max(n.id) FROM procurement_savings_baseline_revisions n WHERE n.organization_id=$1 AND n.policy_id=$2)
       AND ${ownedSavingsConfigSql("r.config")}`,[org,p.policyId])).rows[0];
   if(!b)throw new GovernanceError("SAVINGS_BASELINE_REQUIRED","Choose an active approved baseline in this organization.",404);
   const saved=(await c.query(`INSERT INTO procurement_savings_cases(organization_id,policy_id,baseline_revision_id,owner_id,title,currency_code,target,expected,contracted)
     VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9) ON CONFLICT DO NOTHING RETURNING *`,
    [org,p.policyId,b.id,t.userId,p.title,b.config.currencyCode,p.target??null,p.expected??null,p.contracted??null])).rows[0];
   if(!saved)throw new GovernanceError("SAVINGS_CASE_EXISTS","This baseline already has a savings case.");
   await appendAuditEventWithClient(c,{organizationId:org,actor:{userId:t.userId},action:"SAVINGS_CASE_CREATED",resourceType:"savings_case",resourceId:p.policyId,details:{baselineRevisionId:b.id}});
   return saved;
  });
 }));
 app.get(root+"/cases",auth.ensureAuthenticated,wrap(async(c,req)=>{
  const org=getTenantContext().organizationId,a=await savingsAccess(c,org);
  if(!await a.can("invoices"))throw new GovernanceError("SAVINGS_CASE_DENIED","Current invoice read is required.",403);
  const p=savingsPage.parse(req.query);
  const items=(await c.query(`WITH paged AS (
    SELECT s.*,b.config FROM procurement_savings_cases s JOIN procurement_savings_baseline_revisions b
     ON b.organization_id=s.organization_id AND b.id=s.baseline_revision_id WHERE s.organization_id=$1
     ORDER BY s.policy_id DESC LIMIT $2 OFFSET $3
   ), totals AS (
    SELECT s.case_policy_id,s.currency_code,
     sum(CASE WHEN reversal.kind IS NULL THEN s.amount ELSE s.amount-s.amount END) FILTER(WHERE valid.kind='validated')::text AS realized,
     sum(s.amount) FILTER(WHERE valid.kind='validated' AND reversal.kind IS NULL AND s.amount<0)::text AS erosion,
     sum(s.amount) FILTER(WHERE valid.kind IS NULL)::text AS pending
    FROM paged p JOIN procurement_savings_claims s ON s.organization_id=p.organization_id AND s.case_policy_id=p.policy_id
    LEFT JOIN procurement_savings_claim_decisions valid ON valid.organization_id=s.organization_id AND valid.claim_id=s.id AND valid.kind IN ('validated','rejected')
    LEFT JOIN procurement_savings_claim_decisions reversal ON reversal.organization_id=s.organization_id AND reversal.claim_id=s.id AND reversal.kind='reversed'
    GROUP BY s.case_policy_id,s.currency_code
   ), projected AS (SELECT t.case_policy_id,jsonb_agg(to_jsonb(t) ORDER BY t.currency_code) AS totals FROM totals t GROUP BY t.case_policy_id)
   SELECT p.*,coalesce(x.totals,'[]'::jsonb) AS totals FROM paged p LEFT JOIN projected x ON x.case_policy_id=p.policy_id ORDER BY p.policy_id DESC`,
    [org,p.pageSize,(p.page-1)*p.pageSize])).rows;
  const total=(await c.query("SELECT count(*)::int n FROM procurement_savings_cases WHERE organization_id=$1",[org])).rows[0].n;
  return {items,total,...p};
 }));
 app.post(root+"/runs",auth.ensureAuthenticated,wrap(async(c,req)=>{
  const t=getTenantContext(),org=t.organizationId,a=await savingsAccess(c,org);
  if(!await a.can("invoices")||!await a.can("reports","export"))throw new GovernanceError("SAVINGS_EXPORT_DENIED","Current invoice access and reporting export permission are required.",403);
  if(!await governanceEnabled(org,"procurement_savings",c))throw new GovernanceError("SAVINGS_DISABLED","Savings reports are not enabled.");
  const {currency}=z.object({currency:z.string().regex(/^[A-Z]{3}$/)}).strict().parse(req.body);
  return governanceRetry(c,org,t.userId,req.get("Idempotency-Key")??"","SAVINGS_RUN_SAVED",{currency},async()=>{
   const manifest=await freezeSavingsRun(c,org,currency);
   const job=await createExportJob({userId:t.userId,dataset:"procurement_savings",format:"csv",filters:{runId:manifest.observationId},sourcePage:"/analytics/savings"},c);
   await appendAuditEventWithClient(c,{organizationId:org,actor:{userId:t.userId},action:"SAVINGS_RUN_SAVED",resourceType:"export_job",resourceId:job.id,
     details:{runId:manifest.observationId,evidenceHash:manifest.evidenceHash,rowCount:manifest.rowCount}});
   return {...manifest,jobId:job.id};
  });
 }));
 app.get(root+"/runs/:id",auth.ensureAuthenticated,wrap(async(c,req)=>{
  const org=getTenantContext().organizationId,a=await savingsAccess(c,org);
  if(!await a.can("invoices"))throw new GovernanceError("SAVINGS_RUN_DENIED","Current invoice access is required.",403);
  const id=z.string().uuid().parse(req.params.id),p=savingsPage.parse(req.query),manifest=await readSavingsRun(c,org,id);
  if(!manifest)throw new GovernanceError("SAVINGS_RUN_NOT_FOUND","Saved observation unavailable in this organization.",404);
  const items=(await c.query(`SELECT ordinal,evidence FROM procurement_savings_run_rows WHERE organization_id=$1 AND run_id=$2
    AND ordinal>$3 ORDER BY ordinal LIMIT $4`,[org,id,(p.page-1)*p.pageSize,p.pageSize])).rows;
  return {manifest,items,total:manifest.rowCount,...p};
 }));
 app.post(root+"/claims",auth.ensureAuthenticated,wrap(async(c,req)=>{
  const t=getTenantContext(),org=t.organizationId,a=await savingsAccess(c,org);
  if(!await a.can("invoices")||!await a.can("finance","create"))throw new GovernanceError("SAVINGS_CLAIM_DENIED","Current invoice read and Finance create access are required.",403);
  if(!await governanceEnabled(org,"procurement_savings",c))throw new GovernanceError("SAVINGS_DISABLED","Savings claims are not enabled.");
  const p=z.object({invoiceId:intId,invoiceLineId:intId,baselinePolicyId:intId}).strict().parse(req.body);
  return governanceRetry(c,org,t.userId,req.get("Idempotency-Key")??"","SAVINGS_CLAIM_SUBMITTED",p,()=>proposeSavingsClaim(c,org,t.userId,p));
 }));
 app.post(root+"/claims/:id/decision",auth.ensureAuthenticated,wrap(async(c,req)=>{
  const t=getTenantContext(),org=t.organizationId,a=await savingsAccess(c,org);
  if(!await a.can("invoices")||!await a.can("finance","approve"))throw new GovernanceError("SAVINGS_FINANCE_DENIED","Current invoice read and Finance approval are required.",403);
  if(!await governanceEnabled(org,"procurement_savings",c))throw new GovernanceError("SAVINGS_DISABLED","Savings claims are not enabled.");
  const id=claimId.parse(req.params.id);
  const p=z.object({kind:z.enum(["validated","rejected","reversed"]),reason:z.string().trim().min(10).max(2000).optional()}).strict()
    .refine(x=>x.kind==="validated"||!!x.reason).parse(req.body);
  return governanceRetry(c,org,t.userId,req.get("Idempotency-Key")??"","SAVINGS_CLAIM_DECISION",{id,...p},()=>decideSavingsClaim(c,org,t.userId,id,p.kind,p.reason));
 }));
 app.get(root+"/claims",auth.ensureAuthenticated,wrap(async(c,req)=>{
  const t=getTenantContext(),org=t.organizationId,a=await savingsAccess(c,org);
  if(!await a.can("invoices"))throw new GovernanceError("SAVINGS_CLAIM_DENIED","Current invoice read is required.",403);
  const p=savingsPage.extend({id:claimId.optional()}).parse(req.query);
  const base=`WITH claims AS (SELECT s.id,s.invoice_id,s.invoice_line_id,s.claimant_id,s.approved_at,s.created_at,
    s.proposal,s.currency_code,s.amount,d.kind,d.recorded_at AS decided_at,d.reason,
    CASE d.kind WHEN 'validated' THEN 'FINANCE_VALIDATED' WHEN 'rejected' THEN 'REJECTED' WHEN 'reversed' THEN 'REVERSED'
    ELSE 'PENDING_FINANCE_VALIDATION' END AS status FROM procurement_savings_claims s
    LEFT JOIN LATERAL (SELECT kind,recorded_at,reason FROM procurement_savings_claim_decisions v WHERE v.organization_id=s.organization_id AND v.claim_id=s.id
      ORDER BY (v.kind='reversed') DESC,v.recorded_at DESC LIMIT 1) d ON true
    WHERE s.organization_id=$1 AND ($2::bigint IS NULL OR s.id=$2))`;
  const args=[org,p.id??null],items=(await c.query(base+" SELECT * FROM claims ORDER BY id DESC LIMIT $3 OFFSET $4",[...args,p.pageSize,(p.page-1)*p.pageSize])).rows;
  const summary=(await c.query(base+` SELECT currency_code,count(*)::int AS count,
    sum(CASE WHEN kind='reversed' THEN amount-amount ELSE amount END) FILTER(WHERE kind IN ('validated','reversed'))::text AS realized,
    sum(amount) FILTER(WHERE kind='validated' AND amount<0)::text AS erosion,
    sum(amount) FILTER(WHERE kind IS NULL)::text AS pending
    FROM claims GROUP BY currency_code ORDER BY currency_code`,args)).rows;
  return {items,summary,total:summary.reduce((sum,row)=>sum+row.count,0),canCreate:await a.can("finance","create"),canReview:await a.can("finance","approve")};
 }));
 app.post("/api/v2/ap/invoices/:id/savings-facts",auth.ensureAuthenticated,wrap(async(c,req)=>{
  const t=getTenantContext(),org=t.organizationId,access=await savingsAccess(c,org);
  if(!await access.can("invoices")||!await access.can("invoices","update")||!await access.can("finance","update"))
   throw new GovernanceError("SAVINGS_INVOICE_ACCESS_DENIED","Current invoice and Finance update access is required to record draft invoice facts.",403);
  if(!await governanceEnabled(org,"procurement_savings",c))throw new GovernanceError("SAVINGS_DISABLED","New savings evidence is disabled pending release approval.");
  const id=z.coerce.number().int().positive().max(2147483647).parse(req.params.id);
  const input=savingsInvoiceFactsInput.parse(req.body);
  return governanceRetry(c,org,t.userId,req.get("Idempotency-Key")??"","SAVINGS_INVOICE_FACTS_RECORDED",{id,input},async()=>{
   const observation=await recordSavingsInvoiceFacts(c,org,id,t.userId,input);
   await appendAuditEventWithClient(c,{organizationId:org,actor:{userId:t.userId},action:"SAVINGS_INVOICE_FACTS_RECORDED",resourceType:"invoice",resourceId:id,
    details:{observationId:observation.id,invoiceRevision:input.expectedRevision,documentId:input.documentId,documentVersion:input.documentVersion}});
   return observation;
  });
 }));
 app.get("/api/v2/ap/invoices/:id/savings-source",auth.ensureAuthenticated,wrap(async(c,req)=>{
  const org=getTenantContext().organizationId,access=await savingsAccess(c,org);
  if(!await access.can("invoices"))throw new GovernanceError("SAVINGS_INVOICE_ACCESS_DENIED","Current invoice read access is also required to review captured invoice facts.",403);
  const id=z.coerce.number().int().positive().max(2147483647).parse(req.params.id),q=savingsPage.extend({evidenceId:z.string().regex(/^[1-9][0-9]{0,17}$/).optional()}).parse(req.query);
  const proof=(await c.query(`SELECT e.id,e.source_revision,e.approval_history_id,e.recorded_at,e.source_hash,e.coverage_state,e.exclusions,e.source_evidence->'invoice' invoice,
   jsonb_array_length(e.source_evidence->'lines') AS total FROM procurement_invoice_approval_evidence e JOIN invoices i ON i.id=e.invoice_id AND i.organization_id=e.organization_id
   WHERE e.organization_id=$1 AND e.invoice_id=$2 AND ($3::bigint IS NULL OR e.id=$3) ORDER BY e.id DESC LIMIT 1`,[org,id,q.evidenceId??null])).rows[0];
  if(!proof)throw new GovernanceError("SAVINGS_INVOICE_SOURCE_UNAVAILABLE","This invoice has no captured canonical approval source in the active organization. Legacy approval labels are not reconstructed.",404);
  const items=(await c.query(`SELECT ordinal,value FROM procurement_invoice_approval_evidence e,
   jsonb_array_elements(e.source_evidence->'lines') WITH ORDINALITY x(value,ordinal)
   WHERE e.organization_id=$1 AND e.id=$2 ORDER BY ordinal LIMIT $3 OFFSET $4`,[org,proof.id,q.pageSize,(q.page-1)*q.pageSize])).rows;
  return {...proof,items,page:q.page,pageSize:q.pageSize,eligibleForSavings:proof.coverage_state==="verified",
   guidance:proof.coverage_state==="verified"?"Some lines have verified approval-time evidence. Claim submission rechecks current eligibility; approval is not realized savings.":"Approval facts were captured, but matched source freshness, explicit invoice units and net allocation are not yet verified. No realized savings or zero estimate is inferred."};
 }));
 app.get(root+"/choices",auth.ensureAuthenticated,wrap(async(c,req)=>{
  const org=getTenantContext().organizationId;await savingsAccess(c,org);
  const q=savingsPage.extend({kind:z.enum(["suppliers","items","currencies","documents"]),q:z.string().max(100).default(""),supplierId:z.coerce.number().int().positive().optional()}).parse(req.query);
  const term=`%${q.q.replace(/[\\%_]/g,"\\$&")}%`;
  const source=q.kind==="suppliers"?"SELECT id,name label,NULL::int unit_id FROM suppliers WHERE organization_id=$1 AND lower(status)='active'":q.kind==="items"?"SELECT i.id,i.name||' ('||i.sku||'; '||u.code||')' label,u.id unit_id FROM inventory_items i JOIN units_of_measure u ON u.id=i.unit_of_measure_id AND u.organization_id=i.organization_id AND u.active WHERE i.organization_id=$1 AND lower(i.status)='active'":q.kind==="currencies"?"SELECT id,code label,NULL::int unit_id FROM currencies WHERE organization_id=$1 AND active":
   "SELECT d.id,d.file_name||' · version '||d.version label,NULL::int unit_id FROM documents d JOIN suppliers s ON s.id=d.entity_id AND s.organization_id=d.organization_id WHERE d.organization_id=$1 AND d.entity_type='supplier' AND d.archived_at IS NULL AND ($3::int IS NULL OR d.entity_id=$3)";
  const args=q.kind==="documents"?[org,term,q.supplierId??null]:[org,term];
  const filter=`FROM (${source}) x WHERE label ILIKE $2 ESCAPE '\\'`;
  const total=(await c.query(`SELECT count(*)::int n ${filter}`,args)).rows[0].n;
  const items=(await c.query(`SELECT * ${filter} ORDER BY label COLLATE "C",id LIMIT $${args.length+1} OFFSET $${args.length+2}`,[...args,q.pageSize,(q.page-1)*q.pageSize])).rows;return {items,total,page:q.page,pageSize:q.pageSize};
 }));
 app.get(root+"/context",auth.ensureAuthenticated,wrap(async c=>{const t=getTenantContext(),a=await savingsAccess(c,t.organizationId);return {enabled:await governanceEnabled(t.organizationId,"procurement_savings",c),canSubmit:await a.can("finance","create")&&await a.can("master_data","create"),canApprove:await a.can("finance","approve")&&await a.can("master_data","approve"),canApply:await a.can("finance","approve")&&await a.can("master_data","execute"),notice:savingsBaselineNotice};}));
 app.post(root+"/baselines",auth.ensureAuthenticated,wrap(async(c,req)=>{
  const t=getTenantContext(),input=savingsBaselineProposal.parse(req.body),org=t.organizationId;await savingsAccess(c,org,input.policyId?"update":"create");
  if(!await governanceEnabled(org,"procurement_savings",c))throw new GovernanceError("SAVINGS_DISABLED","Savings baseline submission is disabled until organization prerequisites and the release gate pass.");
  return governanceRetry(c,org,t.userId,req.get("Idempotency-Key")??"","SAVINGS_BASELINE_SUBMITTED",input,async()=>{
   await c.query("SELECT pg_advisory_xact_lock(723512,$1)",[org]);
   let before=null;
   if(input.policyId){const source=(await c.query("SELECT to_jsonb(p) snapshot FROM mdm_procurement_policies p WHERE p.organization_id=$1 AND p.id=$2 AND p.policy_type='savings_baseline' FOR UPDATE",[org,input.policyId])).rows[0];
    const previous=(await c.query("SELECT version FROM procurement_savings_baseline_revisions WHERE organization_id=$1 AND policy_id=$2 ORDER BY version DESC LIMIT 1",[org,input.policyId])).rows[0];
    if(!source||!previous||Number(previous.version)!==input.expectedVersion)throw new GovernanceError("SAVINGS_VERSION_STALE","Refresh the latest published baseline before proposing an amendment.");before=source.snapshot;
   }
   await savingsSources(c,org,input.config);
   const patch={code:input.code,name:input.name,policyType:"savings_baseline",config:input.config,active:true};
   const r=(await c.query("INSERT INTO mdm_change_requests(organization_id,domain,entity_id,action,proposed_patch,before_state,risk_level,status,submitted_by,reason,target_version) VALUES($1,'procurement-policies',$2,$3,$4::jsonb,$5::jsonb,'critical','pending_approval',$6,$7,$8) RETURNING id,status",[org,input.policyId??null,input.policyId?"update":"create",JSON.stringify(patch),before?JSON.stringify(before):null,t.userId,input.reason,input.expectedVersion??1])).rows[0];
   await c.query("INSERT INTO mdm_change_request_steps(organization_id,change_request_id,step,status,actor_id,reason,after_state) VALUES($1,$2,'submission','pending_approval',$3,$4,$5::jsonb)",[org,r.id,t.userId,input.reason,JSON.stringify(patch)]);
   await appendAuditEventWithClient(c,{organizationId:org,actor:{userId:t.userId},action:"SAVINGS_BASELINE_SUBMITTED",resourceType:"mdm_change_request",resourceId:r.id,reason:input.reason,after:patch});return r;
  });
 }));
 app.get(root+"/baselines",auth.ensureAuthenticated,wrap(async(c,req)=>{
  const org=getTenantContext().organizationId;await savingsAccess(c,org);const q=savingsPage.parse(req.query);
  const scope=`organization_id=$1 AND ${ownedSavingsConfigSql("r.config")}`;
  const base=`WITH latest AS (SELECT DISTINCT ON(policy_id) * FROM procurement_savings_baseline_revisions WHERE organization_id=$1 ORDER BY policy_id,version DESC) SELECT * FROM latest r WHERE ${scope}`;
  const total=Number((await c.query(`SELECT count(*)::int n FROM (${base}) scoped`,[org])).rows[0].n);
  const items=(await c.query(`${base} ORDER BY applied_at DESC,id DESC LIMIT $2 OFFSET $3`,[org,q.pageSize,(q.page-1)*q.pageSize])).rows;
  return {items,total,...q,notice:savingsBaselineNotice};
 }));
 app.post(root+"/baselines/:id/withdrawal",auth.ensureAuthenticated,wrap(async(c,req)=>{
  const t=getTenantContext(),org=t.organizationId,id=z.coerce.number().int().positive().parse(req.params.id),input=z.object({expectedVersion:z.number().int().positive(),reason:z.string().trim().min(10).max(2000)}).strict().parse(req.body);await savingsAccess(c,org,"update");
  if(!await governanceEnabled(org,"procurement_savings",c))throw new GovernanceError("SAVINGS_DISABLED","Savings changes are disabled pending release approval.");
  return governanceRetry(c,org,t.userId,req.get("Idempotency-Key")??"","SAVINGS_BASELINE_WITHDRAWAL_SUBMITTED",{id,...input},async()=>{
   await c.query("SELECT pg_advisory_xact_lock(723512,$1)",[org]);const p=(await c.query("SELECT * FROM procurement_savings_baseline_revisions WHERE organization_id=$1 AND policy_id=$2 ORDER BY version DESC LIMIT 1",[org,id])).rows[0];
   if(!p||!p.active||p.version!==input.expectedVersion)throw new GovernanceError("SAVINGS_VERSION_STALE","Refresh the currently applied version before requesting withdrawal.");
   const patch={policyType:"savings_baseline",config:p.config};
   const r=(await c.query("INSERT INTO mdm_change_requests(organization_id,domain,entity_id,action,proposed_patch,risk_level,status,submitted_by,reason,target_version) VALUES($1,'procurement-policies',$2,'deactivate',$3::jsonb,'critical','pending_approval',$4,$5,$6) RETURNING id,status",[org,id,JSON.stringify(patch),t.userId,input.reason,input.expectedVersion])).rows[0];
   await c.query("INSERT INTO mdm_change_request_steps(organization_id,change_request_id,step,status,actor_id,reason) VALUES($1,$2,'submission','pending_approval',$3,$4)",[org,r.id,t.userId,input.reason]);
   await appendAuditEventWithClient(c,{organizationId:org,actor:{userId:t.userId},action:"SAVINGS_BASELINE_WITHDRAWAL_SUBMITTED",resourceType:"mdm_change_request",resourceId:r.id,reason:input.reason,after:{policyId:id,version:input.expectedVersion}});return r;
  });
 }));
 app.get(root+"/requests",auth.ensureAuthenticated,wrap(async(c,req)=>{
  const org=getTenantContext().organizationId;await savingsAccess(c,org);const q=savingsPage.parse(req.query);
  const scope=`r.organization_id=$1 AND r.domain='procurement-policies' AND coalesce(r.proposed_patch->>'policyType',r.proposed_patch->>'policy_type')='savings_baseline' AND ${ownedSavingsConfigSql("(r.proposed_patch->'config')")}`;
  const total=(await c.query(`SELECT count(*)::int n FROM mdm_change_requests r WHERE ${scope}`,[org])).rows[0].n;
  const items=(await c.query(`SELECT r.id,r.entity_id,r.status,r.submitted_by,r.approved_by,r.created_at,r.decided_at,r.reason,r.proposed_patch FROM mdm_change_requests r WHERE ${scope} ORDER BY r.created_at DESC,r.id DESC LIMIT $2 OFFSET $3`,[org,q.pageSize,(q.page-1)*q.pageSize])).rows;
  return {items,total,...q};
 }));
 app.get(root+"/requests/:id",auth.ensureAuthenticated,wrap(async(c,req)=>{
  const org=getTenantContext().organizationId;await savingsAccess(c,org);const id=z.coerce.number().int().positive().max(2147483647).parse(req.params.id);
  const row=(await c.query(`SELECT r.id,r.status,r.submitted_by AS "submittedBy",r.approved_by AS "approvedBy",r.proposed_patch AS "proposedPatch",r.reason
   FROM mdm_change_requests r WHERE r.organization_id=$1 AND r.id=$2 AND r.domain='procurement-policies'
   AND coalesce(r.proposed_patch->>'policyType',r.proposed_patch->>'policy_type')='savings_baseline' AND ${ownedSavingsConfigSql("(r.proposed_patch->'config')")}`,[org,id])).rows[0];
  if(!row)throw new GovernanceError("SAVINGS_REQUEST_UNAVAILABLE","Choose a savings baseline request owned by this organization.",404);return row;
 }));
 app.get(root+"/baselines/:id/history",auth.ensureAuthenticated,wrap(async(c,req)=>{
  const org=getTenantContext().organizationId;await savingsAccess(c,org);const id=z.coerce.number().int().positive().max(2147483647).parse(req.params.id),q=savingsPage.parse(req.query);
  const scope=`r.organization_id=$1 AND r.policy_id=$2 AND ${ownedSavingsConfigSql("r.config")}`;
  const total=(await c.query(`SELECT count(*)::int n FROM procurement_savings_baseline_revisions r WHERE ${scope}`,[org,id])).rows[0].n;
  const items=(await c.query(`SELECT r.* FROM procurement_savings_baseline_revisions r WHERE ${scope} ORDER BY r.version DESC LIMIT $3 OFFSET $4`,[org,id,q.pageSize,(q.page-1)*q.pageSize])).rows;return {items,total,...q,notice:savingsBaselineNotice};
 }));
}
