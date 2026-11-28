import type {PoolClient} from "pg";
import {savingsBaselineConfig} from "@shared/procurement-savings";
import {readApprovedReportingRates,readReportingEvidenceContext} from "../../lib/reporting-evidence-context";
import {readOrganizationCalendar} from "../../lib/organization-calendar";
import {appendAuditEventWithClient} from "../../services/audit-chain-client";
import {GovernanceError,governanceHash} from "../rbac/governance-context";
import {verifySavingsMatch} from "../accounts-payable/verify-savings-match";
import {calculateSavingsProposal,isIndependentSavingsReviewer} from "./savings-claim-calculation";

const unavailable=(message:string)=>new GovernanceError("SAVINGS_SOURCE_UNVERIFIED",message);
const approvalStatuses=["APPROVED","SENT","OVERDUE","PARTIALLY_PAID","PAID"];
export async function currentSavingsSource(c:PoolClient,org:number,id:number,lineId:number){
 const i=(await c.query(`SELECT id,status,supplier_id,created_by,purchase_order_id,currency_code,issue_date
   FROM invoices WHERE organization_id=$1 AND id=$2 FOR UPDATE`,[org,id])).rows[0];
 if(!i)throw new GovernanceError("INVOICE_NOT_FOUND","Invoice unavailable in this organization.",404);
 if(!approvalStatuses.includes(i.status))throw unavailable("A current approved invoice is required.");
 const proof=(await c.query(`SELECT e.* FROM procurement_invoice_approval_evidence e
   WHERE e.organization_id=$1 AND e.invoice_id=$2 ORDER BY e.id DESC LIMIT 1`,[org,id])).rows[0];
 const saved=proof?.source_evidence?.verified;
 const frozen=saved?.lines?.find((l:{invoiceLineId:number})=>l.invoiceLineId===lineId);
 if(proof?.coverage_state!=="verified"||!frozen)throw unavailable("This line has no verified approval-time receipt or service match.");
 const later=(await c.query(`SELECT 1 FROM approval_history WHERE organization_id=$1 AND entity_type='invoice'
    AND entity_id=$2 AND id>$3 AND action IN ('submitted','approved','rejected') LIMIT 1`,[org,id,proof.approval_history_id])).rowCount;
 if(later)throw unavailable("The captured approval is no longer current.");
 const po=(await c.query("SELECT supplier_id FROM purchase_orders WHERE organization_id=$1 AND id=$2 FOR UPDATE",[org,i.purchase_order_id])).rows[0];
 if(!po||po.supplier_id!==i.supplier_id)throw unavailable("The linked purchase and invoice suppliers no longer agree.");
 const match=(await c.query(`SELECT id,match_type,status FROM ap_invoice_match_results
    WHERE organization_id=$1 AND invoice_id=$2 AND purchase_order_id=$3 ORDER BY created_at DESC,id DESC LIMIT 1 FOR SHARE`,[org,id,i.purchase_order_id])).rows[0];
 if(!match||match.id!==saved.matchId)throw unavailable("The approval-time match has been superseded.");
 const verified=await verifySavingsMatch(c,org,id,i.purchase_order_id,match);
 const current=verified.lines.find(l=>l.invoiceLineId===lineId);
 if(verified.documentFactsId!==saved.documentFactsId||!current||governanceHash(current)!==governanceHash(frozen)) {
  throw unavailable("The saved invoice facts or receipt allocation are no longer current.");
 }
 return {i,proof,line:frozen,saved};
}

export async function proposeSavingsClaim(c:PoolClient,org:number,actor:number,selection:{invoiceId:number;invoiceLineId:number;baselinePolicyId:number}){
 if(!(await c.query("SELECT 1 FROM procurement_savings_cases WHERE organization_id=$1 AND policy_id=$2",[org,selection.baselinePolicyId])).rowCount)
  throw new GovernanceError("SAVINGS_CASE_NOT_FOUND","Create a savings case using the approved baseline first.",404);
 const {i,proof,line,saved}=await currentSavingsSource(c,org,selection.invoiceId,selection.invoiceLineId);
 // Parent invoice lock serializes every claim for its whole lines, across keys and runs.
 const existing=(await c.query(`SELECT 1 FROM procurement_savings_claims s WHERE s.organization_id=$1 AND s.invoice_line_id=$2
   AND NOT EXISTS(SELECT 1 FROM procurement_savings_claim_decisions d WHERE d.organization_id=s.organization_id
    AND d.claim_id=s.id AND d.kind IN ('rejected','reversed')) LIMIT 1`,[org,selection.invoiceLineId])).rowCount;
 if(existing)throw new GovernanceError("SAVINGS_ALREADY_CLAIMED","This invoice line already has an active hard-savings claim.");
 const currency=await readReportingEvidenceContext(c,org);
 if(!currency)throw unavailable("Configure the organization reporting currency before claiming savings.");
 const approvedAt=new Date(proof.recorded_at).toISOString();
 const {timezone}=await readOrganizationCalendar(c,org);
 const dates=(await c.query(`SELECT to_char(issue_date,'YYYY-MM-DD') AS day,
   extract(epoch FROM (issue_date AT TIME ZONE $3))*1000 AS instant
   FROM invoices WHERE organization_id=$1 AND id=$2`,[org,i.id,timezone])).rows[0];
 if(!dates?.day||dates.instant==null)throw unavailable("An invoice issue date is required.");
 const published=(await c.query(`WITH latest AS (
   SELECT DISTINCT ON(policy_id) * FROM procurement_savings_baseline_revisions
   WHERE organization_id=$1 AND applied_at<=$2 ORDER BY policy_id,version DESC
 ) SELECT id,policy_id,version,active,applied_at,config FROM latest
 WHERE config->>'supplierId'=$3 AND config->>'itemId'=$4 AND config->>'unitOfMeasureId'=$5`,
 [org,approvedAt,String(i.supplier_id),String(line.itemId),String(line.unitId)])).rows;
 const baselines=published.map(b=>({organizationId:org,policyId:b.policy_id,revisionId:String(b.id),version:b.version,active:b.active,
   appliedAt:new Date(b.applied_at).toISOString(),config:savingsBaselineConfig.parse(b.config)}));
 const rates=await readApprovedReportingRates(c,org,currency.currencyCode,[...new Set([i.currency_code,...baselines.map(b=>b.config.currencyCode)])]);
 const proposal=calculateSavingsProposal({line:{...line,state:"verified",organizationId:org,supplierId:i.supplier_id,
   matchId:String(saved.matchId),approvalId:String(proof.id),matchedQuantity:line.quantity,currencyCode:i.currency_code,
   issueDay:dates.day,issueInstant:new Date(Number(dates.instant)).toISOString(),approvedAt},
   baselines,rates,reportingCurrency:currency.currencyCode,decimalPlaces:currency.decimalPlaces});
 if(proposal.state==="excluded")throw new GovernanceError("SAVINGS_CLAIM_EXCLUDED","The invoice line does not have a qualifying baseline, amount, or FX observation.",409,{reason:proposal.reason});
 const baseline=baselines.find(b=>b.revisionId===proposal.baselineRevisionId)!;
 if(baseline.policyId!==selection.baselinePolicyId)throw new GovernanceError("SAVINGS_BASELINE_CHANGED","Select the qualifying governed baseline case.");
 const evidence={...proposal,benefitType:"HARD_SAVINGS",baseline:baseline.config,source:line,documentFactsId:saved.documentFactsId,
   baselinePolicyId:baseline.policyId,reportingPrecision:currency.decimalPlaces};
 const savedClaim=(await c.query(`INSERT INTO procurement_savings_claims(organization_id,invoice_id,invoice_line_id,approval_id,baseline_id,
   claimant_id,invoice_creator_id,invoice_approver_id,source_hash,amount,currency_code,proposal,approved_at,case_policy_id)
   VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12::jsonb,$13,$14) RETURNING id,created_at`,
 [org,i.id,selection.invoiceLineId,proof.id,baseline.revisionId,actor,i.created_by,proof.actor_user_id,
   governanceHash({approval:proof.source_hash,line,documentFactsId:saved.documentFactsId}),proposal.amount,currency.currencyCode,JSON.stringify(evidence),approvedAt,baseline.policyId])).rows[0];
 await appendAuditEventWithClient(c,{organizationId:org,actor:{userId:actor},action:"SAVINGS_CLAIM_SUBMITTED",resourceType:"invoice",resourceId:i.id,
   details:{claimId:savedClaim.id,invoiceLineId:selection.invoiceLineId,approvalId:proof.id,baselineRevisionId:baseline.revisionId}});
 return {...savedClaim,status:"PENDING_FINANCE_VALIDATION",proposal:evidence};
}

export async function decideSavingsClaim(c:PoolClient,org:number,actor:number,id:string,kind:"validated"|"rejected"|"reversed",reason?:string){
 const claim=(await c.query("SELECT * FROM procurement_savings_claims WHERE organization_id=$1 AND id=$2 FOR UPDATE",[org,id])).rows[0];
 if(!claim)throw new GovernanceError("SAVINGS_CLAIM_NOT_FOUND","Claim unavailable in this organization.",404);
 if(!isIndependentSavingsReviewer(actor,{claimant:claim.claimant_id,invoiceCreator:claim.invoice_creator_id,finalInvoiceApprover:claim.invoice_approver_id})){
  throw new GovernanceError("SAVINGS_FINANCE_INDEPENDENCE_REQUIRED","An independent Finance reviewer is required.",403);
 }
 const states=(await c.query("SELECT kind FROM procurement_savings_claim_decisions WHERE organization_id=$1 AND claim_id=$2",[org,id])).rows.map(x=>x.kind);
 if(kind==="reversed"?(!states.includes("validated")||states.includes("reversed")):states.length>0){
  throw new GovernanceError("SAVINGS_DECISION_ALREADY_RECORDED","The claim no longer accepts this decision.");
 }
 if(kind==="validated"){
  const {proof,line,saved}=await currentSavingsSource(c,org,claim.invoice_id,claim.invoice_line_id);
  if(String(proof.id)!==String(claim.approval_id)||governanceHash({approval:proof.source_hash,line,documentFactsId:saved.documentFactsId})!==claim.source_hash){
   throw unavailable("Claim evidence has changed. Reject it and review the current sources.");
  }
 }
 if(kind==="reversed"){
  await c.query("SELECT id FROM invoices WHERE organization_id=$1 AND id=$2 FOR UPDATE",[org,claim.invoice_id]);
  const revoked=(await c.query(`SELECT 1 FROM invoices i WHERE i.organization_id=$1 AND i.id=$2 AND
    (i.status IN ('CANCELLED','VOID') OR EXISTS (SELECT 1 FROM procurement_invoice_approval_evidence a
       WHERE a.organization_id=i.organization_id AND a.invoice_id=i.id AND a.id>$3) OR
     EXISTS (SELECT 1 FROM receipt_value_evidence e JOIN ap_receipt_items l ON l.id=e.receipt_item_id
       JOIN goods_receipt_reversals r ON r.receipt_id=l.receipt_id AND r.organization_id=e.organization_id
       WHERE e.organization_id=i.organization_id AND e.id=ANY($4::bigint[])))`,
   [org,claim.invoice_id,claim.approval_id,claim.proposal.source.receiptEvidenceIds])).rowCount;
  if(!revoked) throw new GovernanceError("SAVINGS_REVERSAL_EVIDENCE_REQUIRED","No recorded cancellation, superseding approval or receipt reversal was found.");
 }
 const decision=(await c.query(`INSERT INTO procurement_savings_claim_decisions(organization_id,claim_id,kind,actor_id,reason)
   VALUES($1,$2,$3,$4,$5) RETURNING kind,recorded_at`,[org,id,kind,actor,reason??null])).rows[0];
 await appendAuditEventWithClient(c,{organizationId:org,actor:{userId:actor},action:`SAVINGS_CLAIM_${kind.toUpperCase()}`,resourceType:"invoice",
   resourceId:claim.invoice_id,reason,details:{claimId:id,approvalId:claim.approval_id}});
 return {id,...decision};
}
