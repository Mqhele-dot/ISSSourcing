import type {PoolClient} from "pg";
import {z} from "zod";
import {pool} from "../../db";
import {getOptionalTenantContext,getTenantContext} from "../../organization-context";
import {governanceTransaction,governanceEnabled,governanceHash,GovernanceError} from "../rbac/governance-context";
import {documentAccess,DocumentAccessError} from "../documents/document-access";
import {documentProofsSql,documentColumnsSql,openDocument,type EvidenceRow} from "../documents/document-evidence";
import {savingsBaselineConfig,type SavingsBaselineConfig} from "@shared/procurement-savings";
import {appendAuditEventWithClient} from "../../services/audit-chain-client";

export const savingsReadResources=["reports","finance","purchases","suppliers","inventory","master_data","documents"] as const;
export async function savingsAccess(c:PoolClient,org:number,action?:"create"|"update"|"approve"|"execute",lock=true){
 const t=getTenantContext();if(t.organizationId!==org)throw new GovernanceError("SAVINGS_ACCESS_DENIED","Choose the active organization.",403);
 const access=await documentAccess(c,t,true,lock);
 for(const resource of savingsReadResources)if(!await access.can(resource))throw new GovernanceError("SAVINGS_ACCESS_DENIED","Current Finance, reporting, purchasing, supplier, inventory, Master Data and document access is required.",403);
 if(action&&(!await access.can("master_data",action)||!await access.can("finance",["approve","execute"].includes(action)?"approve":action)))throw new GovernanceError("SAVINGS_AUTHORITY_REQUIRED","Finance and Master Data authority for this governed action is required.",403);
 return access;
}
export async function canReadSavings(c:PoolClient,org:number){
 if(!getOptionalTenantContext())return false;
 try{await savingsAccess(c,org,undefined,false);return true;}catch(e){if(e instanceof DocumentAccessError||e instanceof GovernanceError&&e.status===403)return false;throw e;}
}
export async function isSavingsBaselineRequest(org:number,row:Record<string,unknown>){
 if(row.domain!=="procurement-policies")return false;
 const p=row.proposed_patch as Record<string,unknown>|null;
 return p?.policyType==="savings_baseline"||p?.policy_type==="savings_baseline"||!!row.entity_id&&(await pool.query("SELECT id FROM mdm_procurement_policies WHERE organization_id=$1 AND id=$2 AND policy_type='savings_baseline'",[org,row.entity_id])).rowCount===1;
}
const patchSchema=z.object({code:z.string().trim().min(2).max(80).optional(),name:z.string().trim().min(2).max(200).optional(),policyType:z.literal("savings_baseline").optional(),policy_type:z.literal("savings_baseline").optional(),config:savingsBaselineConfig.optional(),active:z.boolean().optional()}).strict();
const payload=(r:Record<string,unknown>)=>({action:r.action,entityId:r.entity_id,patch:r.proposed_patch,targetVersion:r.target_version});
/** Current ownership before ANY historical label/evidence is returned. No implicit admin bypass. */
export function ownedSavingsConfigSql(config:string){return ["supplierId","itemId","documentId"].map((key,i)=>{
 const table=["suppliers","inventory_items","documents"][i],field=`${config}->>'${key}'`;
 return `EXISTS(SELECT 1 FROM ${table} owned WHERE owned.organization_id=$1 AND owned.id=CASE WHEN ${field} ~ '^[0-9]{1,10}$' THEN (${field})::bigint END)`;
 }).join(" AND ");}
export async function savingsSources(c:PoolClient,org:number,config:SavingsBaselineConfig){
 const [supplier,item,unit,currency]=await Promise.all([
 c.query("SELECT id,name,status FROM suppliers WHERE organization_id=$1 AND id=$2 AND lower(status)='active' FOR SHARE",[org,config.supplierId]),
 c.query("SELECT id,name,sku,status,unit_of_measure_id FROM inventory_items WHERE organization_id=$1 AND id=$2 AND lower(status)='active' AND unit_of_measure_id=$3 FOR SHARE",[org,config.itemId,config.unitOfMeasureId]),
 c.query("SELECT id,code,name,active FROM units_of_measure WHERE organization_id=$1 AND id=$2 AND active FOR SHARE",[org,config.unitOfMeasureId]),
 c.query("SELECT id,code,active FROM currencies WHERE organization_id=$1 AND code=$2 AND active ORDER BY id LIMIT 2 FOR SHARE",[org,config.currencyCode]),
 ]);
 if(supplier.rowCount!==1||item.rowCount!==1||unit.rowCount!==1||currency.rowCount!==1)throw new GovernanceError("SAVINGS_SOURCE_UNAVAILABLE","Choose active organization-owned supplier, item, matching unit and unambiguous currency. No conversion or unit substitution is inferred.");
 const doc=(await c.query<EvidenceRow>(`${documentProofsSql} SELECT ${documentColumnsSql} FROM documents d LEFT JOIN proofs p ON p.resource_id=d.id
 WHERE d.organization_id=$1 AND d.id=$2 AND d.entity_type='supplier' AND d.entity_id=$3 AND d.archived_at IS NULL FOR SHARE OF d`,[org,config.documentId,config.supplierId])).rows[0];
 if(!doc?.proofHash)throw new GovernanceError("SAVINGS_DOCUMENT_REQUIRED","Upload the original baseline evidence through Documents, attached to this supplier. Unverified or archived files cannot support approval.");
 try{const stream=await openDocument(doc);await new Promise<void>((resolve,reject)=>{stream.once("close",resolve);stream.once("error",reject);stream.destroy();});}
 catch{throw new GovernanceError("SAVINGS_DOCUMENT_UNAVAILABLE","The original evidence file could not be verified. Reattach it before Finance review.");}
 return {supplier:supplier.rows[0],item:item.rows[0],unit:unit.rows[0],currency:currency.rows[0],document:{id:doc.id,version:doc.version,sha256:doc.proofHash,fileName:doc.fileName,entityType:doc.entityType,entityId:doc.entityId}};
}
export async function governSavingsBaseline(input:{organizationId:number;id:number;actorId:number;reason?:string},action:"approve"|"apply"|"reject"){
 return governanceTransaction(async c=>{
  const org=input.organizationId,t=getTenantContext();if(t.userId!==input.actorId)throw new GovernanceError("SAVINGS_ACTOR_INVALID","The session determines the reviewer.",403);
  await savingsAccess(c,org,action==="apply"?"execute":"approve");
  if(!await governanceEnabled(org,"procurement_savings",c))throw new GovernanceError("SAVINGS_DISABLED","Savings baseline publication is disabled pending organization prerequisites and release approval.");
  // Same lock order across request, approval and application prevents competing versions.
  await c.query("SELECT pg_advisory_xact_lock(723512,$1)",[org]);
  const r=(await c.query("SELECT * FROM mdm_change_requests WHERE organization_id=$1 AND id=$2 AND domain='procurement-policies' FOR UPDATE",[org,input.id])).rows[0];
  if(!r)throw new GovernanceError("SAVINGS_REQUEST_UNAVAILABLE","The baseline request is unavailable in this organization.",404);
  if(!r.submitted_by||Number(r.submitted_by)===input.actorId)throw new GovernanceError("SAVINGS_INDEPENDENCE_REQUIRED","The maker cannot approve or apply their own savings baseline, including with an administrator override.",403);
  if(action==="reject"){
   const kind=r.proposed_patch?.policyType??r.proposed_patch?.policy_type;
   if(kind!=="savings_baseline"&&!(r.entity_id&&(await c.query("SELECT id FROM mdm_procurement_policies WHERE organization_id=$1 AND id=$2 AND policy_type='savings_baseline'",[org,r.entity_id])).rowCount))throw new GovernanceError("SAVINGS_REQUEST_UNAVAILABLE","Choose a savings baseline request.",404);
   const reason=input.reason?.trim()??"";if(reason.length<10||reason.length>2000)throw new GovernanceError("SAVINGS_REASON_REQUIRED","Record an independent rejection reason of 10–2,000 characters.",400);
   if(r.status==="rejected"&&r.rejected_by===input.actorId&&r.reason===reason)return {id:r.id,status:"rejected",replayed:true};
   if(["applied","rejected"].includes(r.status))throw new GovernanceError("SAVINGS_NOT_PENDING","An applied or already rejected request cannot be rejected again.");
   await c.query("UPDATE mdm_change_requests SET status='rejected',rejected_by=$3,reason=$4,decided_at=clock_timestamp() WHERE organization_id=$1 AND id=$2",[org,r.id,input.actorId,reason]);
   await c.query("INSERT INTO mdm_change_request_steps(organization_id,change_request_id,step,status,actor_id,reason) VALUES($1,$2,'rejection','rejected',$3,$4)",[org,r.id,input.actorId,reason]);
   await appendAuditEventWithClient(c,{organizationId:org,actor:{userId:input.actorId},action:"SAVINGS_BASELINE_REJECTED",resourceType:"mdm_change_request",resourceId:r.id,reason});return {id:r.id,status:"rejected"};
  }
  const parsed=patchSchema.safeParse(r.proposed_patch);if(!parsed.success)throw new GovernanceError("SAVINGS_PAYLOAD_INVALID","Use only supported savings baseline fields and exact decimal evidence.",400);
  const patch=parsed.data;if(patch.policyType&&patch.policy_type)throw new GovernanceError("SAVINGS_PAYLOAD_INVALID","Use one policy-type naming convention.",400);
  const source=r.entity_id?(await c.query("SELECT to_jsonb(p) snapshot FROM mdm_procurement_policies p WHERE organization_id=$1 AND id=$2 FOR UPDATE",[org,r.entity_id])).rows[0]?.snapshot:null;
  const create=r.action==="create",withdraw=["archive","deactivate"].includes(r.action);
  if(!["create","update","archive","deactivate"].includes(r.action)||create&&r.entity_id||!create&&!source||source&&source.policy_type!=="savings_baseline"||create&&(patch.policyType??patch.policy_type)!=="savings_baseline")throw new GovernanceError("SAVINGS_IDENTITY_INVALID","Use a new savings baseline or an amendment/withdrawal of that same policy. Other policy types cannot be converted.");
  const prior=source?(await c.query("SELECT id,version,config,source_evidence FROM procurement_savings_baseline_revisions WHERE organization_id=$1 AND policy_id=$2 ORDER BY version DESC LIMIT 1",[org,r.entity_id])).rows[0]:null;
  const approval=(await c.query("SELECT * FROM procurement_savings_baseline_approvals WHERE organization_id=$1 AND change_request_id=$2",[org,r.id])).rows[0];
  const publication=(await c.query("SELECT id,policy_id,version,applied_at FROM procurement_savings_baseline_revisions WHERE organization_id=$1 AND change_request_id=$2",[org,r.id])).rows[0];
  if(publication){if(!approval||governanceHash(approval.payload)!==governanceHash(payload(r)))throw new GovernanceError("SAVINGS_APPROVAL_STALE","The request no longer matches its immutable approval.");return {id:r.id,status:"applied",revision:publication,replayed:true};}
  if(!create&&(!prior||Number(r.target_version)!==Number(prior.version)))throw new GovernanceError("SAVINGS_VERSION_STALE","Refresh the latest published baseline and resubmit this amendment for independent review.");
  const parsedConfig=savingsBaselineConfig.safeParse(withdraw?prior?.config:patch.config??source?.config);if(!parsedConfig.success)throw new GovernanceError("SAVINGS_PAYLOAD_INVALID","Review the supplier, item, unit, currency, document, positive decimal price and exclusive date interval.",400);
  const config=parsedConfig.data;
  const name=patch.name??source?.name,code=patch.code??source?.code;
  if(!name||!code)throw new GovernanceError("SAVINGS_NAME_REQUIRED","A baseline name and code are required.",400);
  if((await c.query("SELECT id FROM mdm_procurement_policies WHERE organization_id=$1 AND code=$2 AND id IS DISTINCT FROM $3::int",[org,code,r.entity_id??null])).rowCount)throw new GovernanceError("SAVINGS_CODE_CONFLICT","That policy code is already used in this organization. Submit a fresh proposal with a unique code.");
  const refs=withdraw?{withdrawalOf:prior.id}:await savingsSources(c,org,config);
  const reason=input.reason?.trim()||String(r.reason??"").trim();if(reason.length<10||reason.length>2000)throw new GovernanceError("SAVINGS_REASON_REQUIRED","Record a Finance review reason of 10–2,000 characters.",400);
  if(action==="approve"){
   if(approval&&r.status==="approved"&&governanceHash(approval.payload)===governanceHash(payload(r)))return {id:r.id,status:"approved",replayed:true};
   if(!["submitted","pending_approval","validation_passed"].includes(r.status))throw new GovernanceError("SAVINGS_NOT_PENDING","Submit a fresh baseline request for Finance review.");
   await c.query("INSERT INTO procurement_savings_baseline_approvals(organization_id,change_request_id,policy_id,submitted_by,approved_by,payload,source_snapshot,source_evidence,reason) VALUES($1,$2,$3,$4,$5,$6::jsonb,$7::jsonb,$8::jsonb,$9)",[org,r.id,r.entity_id,r.submitted_by,input.actorId,JSON.stringify(payload(r)),source?JSON.stringify(source):null,JSON.stringify(refs),reason]);
   await c.query("UPDATE mdm_change_requests SET status='approved',approved_by=$3,decided_at=clock_timestamp() WHERE organization_id=$1 AND id=$2",[org,r.id,input.actorId]);
  }else{
   if(!approval||r.status!=="approved"||approval.approved_by===r.submitted_by||governanceHash(approval.payload)!==governanceHash(payload(r))||governanceHash(approval.source_snapshot)!==governanceHash(source)||governanceHash(approval.source_evidence)!==governanceHash(refs))throw new GovernanceError("SAVINGS_APPROVAL_STALE","The reviewed payload, policy or evidence changed. Resubmit for independent Finance approval; no baseline was published.");
   let policyId=Number(r.entity_id);
   if(create)policyId=(await c.query("INSERT INTO mdm_procurement_policies(organization_id,code,name,policy_type,config,active) VALUES($1,$2,$3,'savings_baseline',$4::jsonb,true) RETURNING id",[org,code,name,JSON.stringify(config)])).rows[0].id;
   else await c.query("UPDATE mdm_procurement_policies SET code=$3,name=$4,config=$5::jsonb,active=$6,updated_at=clock_timestamp() WHERE organization_id=$1 AND id=$2",[org,policyId,code,name,JSON.stringify(config),!withdraw&&patch.active!==false]);
   const revision=(await c.query("INSERT INTO procurement_savings_baseline_revisions(organization_id,policy_id,version,change_request_id,approval_id,config,name,code,unit_price,active,source_evidence,approved_by,applied_by,approved_at) VALUES($1,$2,$3,$4,$5,$6::jsonb,$7,$8,$9,$10,$11::jsonb,$12,$13,$14) RETURNING id,policy_id,version,applied_at",[org,policyId,(prior?.version??0)+1,r.id,approval.id,JSON.stringify(config),name,code,config.unitPrice,!withdraw&&patch.active!==false,JSON.stringify(refs),approval.approved_by,input.actorId,approval.approved_at])).rows[0];
   await c.query("UPDATE mdm_change_requests SET status='applied' WHERE organization_id=$1 AND id=$2",[org,r.id]);
   await c.query("INSERT INTO mdm_change_request_steps(organization_id,change_request_id,step,status,actor_id,reason,after_state) VALUES($1,$2,'apply','applied',$3,$4,$5::jsonb)",[org,r.id,input.actorId,reason,JSON.stringify({revision})]);
   await appendAuditEventWithClient(c,{organizationId:org,actor:{userId:input.actorId},action:"SAVINGS_BASELINE_APPLIED",resourceType:"mdm_change_request",resourceId:r.id,reason,after:{revision}});
   return {id:r.id,status:"applied",revision};
  }
  await c.query("INSERT INTO mdm_change_request_steps(organization_id,change_request_id,step,status,actor_id,reason) VALUES($1,$2,'approval','approved',$3,$4)",[org,r.id,input.actorId,reason]);
  await appendAuditEventWithClient(c,{organizationId:org,actor:{userId:input.actorId},action:"SAVINGS_BASELINE_APPROVED",resourceType:"mdm_change_request",resourceId:r.id,reason,after:payload(r)});
  return {id:r.id,status:"approved"};
 });
}
