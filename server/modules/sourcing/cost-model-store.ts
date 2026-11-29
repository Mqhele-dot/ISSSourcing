import type {PoolClient} from "pg";
import type {CostModelInput} from "@shared/sourcing-cost-model";
import {appendAuditEventWithClient} from "../../services/audit-chain-client";
import {readApprovedReportingRates} from "../../lib/reporting-evidence-context";
import {readOrganizationCalendar} from "../../lib/organization-calendar";
import {GovernanceError,governanceHash} from "../rbac/governance-context";
import {calculateSourcingCostModel} from "./cost-model";

export async function costModelEnabled(c:PoolClient,org:number){
 return (await c.query("SELECT feature_flags->>'sourcing_cost_models'='true' AS enabled FROM organization_settings WHERE organization_id=$1",[org])).rows[0]?.enabled===true;
}

export async function saveSourcingCostModel(c:PoolClient,org:number,event:number,actor:number,input:CostModelInput){
 const {timezone}=await readOrganizationCalendar(c,org);
 const row=(await c.query(`SELECT q.id AS quote_id,q.quote_number,q.version,q.currency_code,q.supplier_id,sp.name AS supplier_name,
   l.quantity::text,l.landed_cost::text,x.description,x.line_number,x.unit_of_measure_id,
   l.quantity=x.quantity AS scope_agrees,s.reporting_currency_code,
   extract(epoch FROM (q.submitted_at AT TIME ZONE $4))*1000 AS submitted_ms,
   transaction_timestamp() AS observed_at
  FROM supplier_quote_lines l JOIN supplier_quotes q ON q.organization_id=l.organization_id AND q.id=l.quote_id
  JOIN sourcing_events s ON s.organization_id=q.organization_id AND s.id=q.event_id
  JOIN sourcing_event_lines x ON x.organization_id=s.organization_id AND x.event_id=s.id AND x.id=l.event_line_id
  JOIN units_of_measure u ON u.organization_id=x.organization_id AND u.id=x.unit_of_measure_id
  JOIN suppliers sp ON sp.organization_id=q.organization_id AND sp.id=q.supplier_id
  WHERE l.organization_id=$1 AND s.id=$2 AND l.id=$3 AND q.status='SUBMITTED' AND l.compliant
    AND NOT EXISTS (SELECT 1 FROM supplier_quotes newer WHERE newer.organization_id=q.organization_id AND newer.supersedes_quote_id=q.id AND newer.status='SUBMITTED')
  FOR SHARE OF l,q,s,x,sp,u`,[org,event,input.quoteLineId,timezone])).rows[0];
 if(!row)throw new GovernanceError("SOURCING_COST_QUOTE_UNAVAILABLE","Select a current compliant submitted quote line in this event.",404);
 if(!row.scope_agrees||!row.unit_of_measure_id||!/^(?:0|[1-9]\d*)(?:\.\d+)?$/.test(row.quantity)||!/^[A-Z]{3}$/.test(row.currency_code)){
  throw new GovernanceError("SOURCING_COST_SCOPE_UNVERIFIED","The quote must cover the full RFQ line and have a recorded unit and valid currency.");
 }
 const currency=(await c.query("SELECT decimal_places FROM currencies WHERE organization_id=$1 AND active AND code=$2 LIMIT 2",[org,row.reporting_currency_code])).rows;
 const decimalPlaces=currency[0]?.decimal_places, reporting=currency.length===1&&Number.isInteger(decimalPlaces)&&decimalPlaces>=0&&decimalPlaces<=12?row.reporting_currency_code:null;
 const date=row.submitted_ms==null?null:new Date(Number(row.submitted_ms)).toISOString();
 const rates=reporting?await readApprovedReportingRates(c,org,reporting,[row.currency_code]):[];
 const evidence={...calculateSourcingCostModel(input,{lineId:input.quoteLineId,quoteId:row.quote_id,quoteVersion:row.version,
  currency:row.currency_code,quantity:row.quantity,landed:/^(?:0|[1-9]\d*)(?:\.\d+)?$/.test(row.landed_cost)?row.landed_cost:null,date},
 {organizationId:org,reportingCurrency:reporting,decimalPlaces:reporting?decimalPlaces:2,observedAt:new Date(row.observed_at).toISOString(),rates}),
  context:{quoteNumber:row.quote_number,supplierId:row.supplier_id,supplierName:row.supplier_name,lineNumber:row.line_number,description:row.description,
   unitId:row.unit_of_measure_id,timezone,precisionNotice:"Quoted amounts retain the precision of the stored source."}};
 const hash=governanceHash(evidence);
 const stored=(await c.query(`INSERT INTO sourcing_cost_model_revisions(organization_id,event_id,quote_line_id,actor_id,evidence,evidence_hash)
    VALUES($1,$2,$3,$4,$5::jsonb,$6) RETURNING id,actor_id,created_at`,[org,event,input.quoteLineId,actor,JSON.stringify(evidence),hash])).rows[0];
 await appendAuditEventWithClient(c,{organizationId:org,actor:{userId:actor},action:"SOURCING_COST_MODEL_CAPTURED",resourceType:"sourcing_event",resourceId:event,
  details:{revisionId:stored.id,quoteLineId:input.quoteLineId,evidenceHash:hash}});
 return {...stored,evidence,evidence_hash:hash};
}
