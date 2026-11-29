import {createHash,randomUUID} from "node:crypto";
import type {PoolClient} from "pg";
import {governanceHash} from "../rbac/governance-context";
import {formatReportingDecimal,parseReportingDecimal} from "../../lib/exact-reporting-decimal";
import {streamSavedSavingsCsv,type SavedSavingsRow,type SavingsRunManifest} from "./frozen-savings-csv";

export async function* savingsRunRows(c:PoolClient,org:number,id:string){
 let after=0;
 for(;;){
  const batch=await c.query<{ordinal:number;evidence:Omit<SavedSavingsRow,"ordinal">}>(`SELECT ordinal,evidence FROM procurement_savings_run_rows
     WHERE organization_id=$1 AND run_id=$2 AND ordinal>$3 ORDER BY ordinal LIMIT 500`,[org,id,after]);
  for(const row of batch.rows){after=row.ordinal;yield {...row.evidence,ordinal:row.ordinal};}
  if(batch.rows.length<500)return;
 }
}

export async function freezeSavingsRun(c:PoolClient,org:number,currency:string){
 const id=randomUUID();
 const cutoff=new Date((await c.query("SELECT transaction_timestamp() AS cutoff")).rows[0].cutoff).toISOString();
 const totals=(await c.query(`SELECT coalesce(max(scale(amount)),2)::int AS precision,
   count(*) FILTER(WHERE NOT EXISTS(SELECT 1 FROM procurement_savings_claim_decisions d
    WHERE d.organization_id=s.organization_id AND d.claim_id=s.id AND d.kind='validated' AND d.recorded_at<=$3))::int AS excluded
   FROM procurement_savings_claims s WHERE s.organization_id=$1 AND s.currency_code=$2 AND s.created_at<=$3`,[org,currency,cutoff])).rows[0];
 const digits=totals.precision;
 const inserted=(await c.query(`WITH events AS (
   SELECT s.*,d.kind,d.recorded_at,CASE WHEN d.kind='reversed' THEN -s.amount ELSE s.amount END AS delta
   FROM procurement_savings_claims s JOIN procurement_savings_claim_decisions d ON d.organization_id=s.organization_id AND d.claim_id=s.id
   WHERE s.organization_id=$1 AND s.currency_code=$2 AND s.created_at<=$4
     AND d.recorded_at<=$4 AND d.kind IN ('validated','reversed')
 ), saved AS (
  INSERT INTO procurement_savings_run_rows(organization_id,run_id,ordinal,evidence)
  SELECT $1,$3,row_number() OVER (ORDER BY approved_at,id,CASE kind WHEN 'validated' THEN 0 ELSE 1 END)::int,
   jsonb_build_object('eventId',id::text||':'||kind,'invoiceLineId',invoice_line_id::text,'approvalId',approval_id::text,
    'matchId',proposal->>'matchId','baselineRevisionId',baseline_id::text,'financeDecisionId',id::text||':'||kind,
    'correctionOf',CASE WHEN kind='reversed' THEN id::text||':validated' END,
    'amount',round(delta,$5)::text,'calculationVersion',proposal->>'calculationVersion',
    'counterfactualEvidence',proposal->'counterfactual','actualEvidence',proposal->'actual')
  FROM events RETURNING evidence
 ) SELECT count(*)::int AS count,coalesce(sum((evidence->>'amount')::numeric),0)::text AS total FROM saved`,
 [org,currency,id,cutoff,digits])).rows[0];
 const hash=createHash("sha256");
 for await (const row of savingsRunRows(c,org,id))hash.update(governanceHash(row));
 const manifest:SavingsRunManifest={observationId:id,cutoff,evidenceHash:hash.digest("hex"),filters:{currency,benefitType:"HARD_SAVINGS"},
   currency,decimalPlaces:digits,amount:inserted.count===0&&totals.excluded>0?null:formatReportingDecimal(parseReportingDecimal(inserted.total),digits),rowCount:inserted.count,excludedCount:totals.excluded};
 await c.query("INSERT INTO procurement_savings_runs(id,organization_id,manifest) VALUES($1,$2,$3::jsonb)",[id,org,JSON.stringify(manifest)]);
 return manifest;
}

export async function readSavingsRun(c:PoolClient,org:number,id:string){
 return (await c.query<{manifest:SavingsRunManifest}>("SELECT manifest FROM procurement_savings_runs WHERE organization_id=$1 AND id=$2",[org,id])).rows[0]?.manifest;
}

export async function openSavingsRunCsv(c:PoolClient,org:number,id:string){
 const manifest=await readSavingsRun(c,org,id);
 if(!manifest)return null;
 async function* verified(){
  const hash=createHash("sha256");
  for await(const row of savingsRunRows(c,org,id)){hash.update(governanceHash(row));yield row;}
  if(hash.digest("hex")!==manifest!.evidenceHash)throw new Error("Saved savings evidence hash does not match its manifest");
 }
 return {rowCount:manifest.rowCount,chunks:streamSavedSavingsCsv(manifest,verified())};
}
