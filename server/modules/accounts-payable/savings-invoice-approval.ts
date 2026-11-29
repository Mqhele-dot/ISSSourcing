import {and,eq} from "drizzle-orm";
import {drizzle} from "drizzle-orm/node-postgres";
import type {PoolClient} from "pg";
import {invoices,type Invoice} from "@shared/schema";
import {getTenantContext} from "../../organization-context";
import {authorizeApprovalStep} from "../../services/approval-workflow-service";
import {appendAuditEventWithClient} from "../../services/audit-chain-client";
import {recordGovernanceNotification} from "../../services/notification-emitter";
import {governanceActor,governanceTransaction,governanceRetry,governanceHash,GovernanceError} from "../rbac/governance-context";
import {paymentPolicyRoleMatches} from "./payment-risk";
import {verifySavingsMatch} from "./verify-savings-match";

/** An observation is not eligibility. Existing match rows do not bind their
 * result to a source revision, and invoice lines do not declare invoice UOM.
 * Preserve those gaps rather than inventing realized savings. */
export const invoiceSavingsExclusions=["match_freshness_unverified","invoice_unit_not_declared","net_allocation_unverified"];
export async function approveInvoiceWithSavingsProof(id:number,user:number,context:{idempotencyKey?:string;comment?:string},
 onFinal:(c:PoolClient,invoice:Invoice)=>Promise<void>){
 const t=getTenantContext(),org=t.organizationId;
 try{return await governanceTransaction(async c=>{
  if(t.userId!==user)throw new GovernanceError("INVOICE_ACTOR_INVALID","The authenticated session determines the approver.",403);
  const actor=await governanceActor(c,org,user);
  for(const key of ["finance","invoices"])if(!await actor.can(key,"read")||!await actor.can(key,"approve"))throw new GovernanceError("INVOICE_APPROVAL_DENIED","Current Finance and invoice approval authority is required.",403);
  if(actor.warehouse_id!==null)throw new GovernanceError("INVOICE_SCOPE_UNVERIFIED","Company-wide invoice approval requires unrestricted organization scope.",403);
  return governanceRetry(c,org,user,context.idempotencyKey??"","AP_SAVINGS_INVOICE_APPROVAL",{invoiceId:id,comment:context.comment},async()=>{
   const source=(await c.query("SELECT * FROM invoices WHERE organization_id=$1 AND id=$2 FOR UPDATE",[org,id])).rows[0];
   if(!source)throw new GovernanceError("INVOICE_NOT_FOUND","Invoice unavailable in this organization.",404);
   if(source.status!=="PENDING_APPROVAL")throw new GovernanceError("INVOICE_VERSION_CHANGED","Only the current submitted invoice can receive a new approval. Refresh its state.");
   if(Number(source.created_by)===user)throw new GovernanceError("INVOICE_SELF_APPROVAL_BLOCKED","The invoice maker cannot approve their own invoice, including through an administrator override.",403);
   if(!source.currency_code||!/^[A-Z]{3}$/.test(source.currency_code)||!Number.isFinite(Number(source.total)))throw new GovernanceError("INVOICE_AMOUNT_UNVERIFIED","Review the invoice currency and amount before approval.");
   const boundary=Number((await c.query("SELECT coalesce(max(id),0) n FROM approval_history WHERE organization_id=$1 AND entity_type='invoice' AND entity_id=$2 AND action='submitted' AND new_status='PENDING_APPROVAL'",[org,id])).rows[0].n);
   if(!boundary)throw new GovernanceError("INVOICE_SUBMISSION_PROOF_REQUIRED","Withdraw and resubmit through AP to establish the current approval cycle. Legacy status labels are not approval evidence.");
   await c.query("SELECT id FROM approval_policies WHERE organization_id=$1 AND entity_type='invoice' AND is_active ORDER BY id FOR SHARE",[org]);
   await c.query("SELECT id FROM user_approval_limits WHERE organization_id=$1 AND user_id=$2 AND entity_type='invoice' FOR SHARE",[org,user]);
   const step=await authorizeApprovalStep({organizationId:org,entityType:"invoice",entityId:id,amount:Number(source.total),amountCurrency:source.currency_code,actorUserId:user,actorRole:actor.role,actorPreferences:{customRoleId:actor.customRoleId}},drizzle(c),{independent:true,afterHistoryId:boundary});
   if(!paymentPolicyRoleMatches(step.progress.nextPolicy?.approverRole,actor.role,actor.customRoleId))throw new GovernanceError("APPROVER_ROLE_REQUIRED","The current invoice approval level must explicitly authorize your role.",403);
   const match=(await c.query("SELECT * FROM ap_invoice_match_results WHERE organization_id=$1 AND invoice_id=$2 ORDER BY created_at DESC,id DESC LIMIT 1 FOR SHARE",[org,id])).rows[0];
   if(!match||!["MATCHED","MATCHED_WITH_TOLERANCE","WAIVED"].includes(match.status))throw new GovernanceError("INVOICE_MATCH_REQUIRED","Resolve invoice matching before approval. A stale or missing match cannot be silently treated as successful.");
   const po=(await c.query("SELECT id,supplier_id,currency_code,revision_number FROM purchase_orders WHERE organization_id=$1 AND id=$2 FOR UPDATE",[org,source.purchase_order_id])).rows[0];
   if(!po||po.supplier_id!==source.supplier_id||po.id!==match.purchase_order_id)throw new GovernanceError("INVOICE_SOURCE_UNAVAILABLE","Review the invoice supplier, purchase order and matching references in this organization.");
   const approval=(await c.query("INSERT INTO approval_history(organization_id,entity_type,entity_id,action,performed_by,level,previous_status,new_status,comment) VALUES($1,'invoice',$2,'approved',$3,$4,'PENDING_APPROVAL',$5,$6) RETURNING id",[org,id,user,step.level,step.isFinal?"APPROVED":"PENDING_APPROVAL",context.comment??null])).rows[0];
   let proofId:string|null=null;
   let coverage="unverified",resultExclusions=invoiceSavingsExclusions;
   if(step.isFinal){
    const verified=await verifySavingsMatch(c,org,id,po.id,match);
    coverage=verified.lines.length?"verified":"unverified";
    await c.query("SELECT set_config('app.ap_reporting_actor',$1,true)",[String(user)]);
    await c.query("UPDATE invoices SET status='APPROVED',updated_at=clock_timestamp() WHERE organization_id=$1 AND id=$2",[org,id]);
    // Parent is locked; the canonical line trigger takes that same lock for all writes.
    const lines=(await c.query(`SELECT x.id AS "invoiceLineId",x.item_id AS "itemId",x.purchase_order_item_id AS "purchaseOrderLineId",
      x.quantity::numeric::text quantity,x.unit_price::numeric::text "unitPrice",x.discount::numeric::text discount,x.tax_rate::numeric::text "taxRate",x.tax_amount::numeric::text "taxAmount",x.total_price::numeric::text "totalPrice",
      p.unit_of_measure_id AS "observedPoUnitId",u.code AS "observedPoUnitCode",'linked_po_at_approval_not_invoice_confirmation' AS "unitBasis"
      FROM invoice_items x LEFT JOIN purchase_order_items p ON p.id=x.purchase_order_item_id AND p.order_id=$3
      LEFT JOIN units_of_measure u ON u.id=p.unit_of_measure_id AND u.organization_id=$1
      WHERE x.invoice_id=$2 ORDER BY x.id FOR SHARE OF x`,[org,id,po.id])).rows;
    const header=(await c.query(`SELECT id,supplier_id,purchase_order_id,currency_code,issue_date::text,governance_revision,
      subtotal::numeric::text,tax::numeric::text,discount::numeric::text,total::numeric::text FROM invoices WHERE organization_id=$1 AND id=$2`,[org,id])).rows[0];
    const snapshot={version:"invoice-approval-observation-v1",invoice:header,lines,verified,recordedMatch:match,purchaseOrder:po,approval:{historyId:approval.id,actorId:user,level:step.level,policyVersions:step.progress.applicablePolicyVersions},precisionNotice:"Legacy REAL amounts retain stored precision only. No historical unit or net-price allocation has been reconstructed."};
    resultExclusions=[...(!verified.lines.length?invoiceSavingsExclusions:[]),...(verified.exclusion?[verified.exclusion]:[]),...(!lines.length?["invoice_lines_missing"]:[])];
    proofId=(await c.query("INSERT INTO procurement_invoice_approval_evidence(organization_id,invoice_id,approval_history_id,actor_user_id,source_revision,command_key,source_hash,source_evidence,coverage_state,exclusions) VALUES($1,$2,$3,$4,$5,$6,$7,$8::jsonb,$9,$10::jsonb) RETURNING id",[org,id,approval.id,user,header.governance_revision,context.idempotencyKey,governanceHash(snapshot),JSON.stringify(snapshot),coverage,JSON.stringify(resultExclusions)])).rows[0].id;
    const result=(await drizzle(c).select().from(invoices).where(and(eq(invoices.organizationId,org),eq(invoices.id,id))))[0];
    await onFinal(c,result);
    await recordGovernanceNotification(c,org,{entityType:"invoice_approval",entityId:id,transitionKey:`invoice-approval:${org}:${proofId}`,title:"Invoice approval source captured",body:"Review the captured facts and remaining evidence gaps. This is not a realized-savings claim or proof of bank settlement.",targetPath:`/analytics/savings?invoiceId=${id}`});
   }
   const events=(await c.query("SELECT id::text,invoice_id FROM ap_balance_events WHERE organization_id=$1 AND invoice_id=$2 AND source_transaction_id=txid_current() ORDER BY id",[org,id])).rows;
   await appendAuditEventWithClient(c,{organizationId:org,actor:{userId:user},action:"AP_INVOICE_APPROVED",resourceType:"invoice",resourceId:id,before:{status:"PENDING_APPROVAL"},after:{status:step.isFinal?"APPROVED":"PENDING_APPROVAL",level:step.level,final:step.isFinal},details:{approvalHistoryId:approval.id,savingsSourceEvidenceId:proofId,balanceEvents:events,policyVersions:step.progress.applicablePolicyVersions},reason:context.comment,requestId:t.correlationId});
   const result=(await drizzle(c).select().from(invoices).where(and(eq(invoices.organizationId,org),eq(invoices.id,id))))[0];
   return {...result,savingsSourceEvidence:proofId?{id:proofId,state:coverage,exclusions:resultExclusions}:null};
  });
 });}catch(e){
  if(e instanceof GovernanceError)throw e;
  const error=e as {code?:string;status?:number;message?:string};
  if([400,403,409].includes(error.status??0)&&/^[A-Z_]+$/.test(error.code??""))throw new GovernanceError(error.code!,error.message??"Review invoice approval authority.",error.status);
  if(["42P01","42703"].includes(error.code??""))throw new GovernanceError("INVOICE_APPROVAL_SETUP_REQUIRED","Ask an administrator to review the separately approved invoice approval-evidence migration before retrying.");
  console.error(JSON.stringify({event:"savings_invoice_approval_failed",requestId:t.correlationId,code:/^[A-Z0-9]{5}$/.test(error.code??"")?error.code:"UNKNOWN"}));
  throw new GovernanceError("INVOICE_APPROVAL_UNAVAILABLE","Invoice approval could not be completed. No partial approval was saved. Retry with the same command key.",503);
 }
}
