import type { PoolClient } from "pg";
import { savingsInvoiceFactsInput } from "@shared/savings-invoice-facts";
import { GovernanceError } from "../rbac/governance-context";
import { readSavingsFactsSnapshot } from "./savings-invoice-facts";

/** Recheck exact goods coverage inside final approval; never promote the old
 * mutable match label or reconstruct a missing unit on a historical receipt. */
export async function verifySavingsMatch(c: PoolClient, org: number, invoiceId: number, poId: number, match: {id:number; match_type:string; status:string}) {
  if (match.match_type !== "three_way" || !["MATCHED","MATCHED_WITH_TOLERANCE"].includes(match.status)) return {lines:[], exclusion:"match_freshness_unverified"};
  const saved = (await c.query(`SELECT f.id,f.invoice_hash,f.facts
    FROM procurement_invoice_document_facts f JOIN documents d ON d.id=f.document_id AND d.organization_id=f.organization_id
    WHERE f.organization_id=$1 AND f.invoice_id=$2 AND d.entity_type='invoice' AND d.entity_id=f.invoice_id
      AND d.version=f.document_version AND d.checksum=f.document_hash AND d.archived_at IS NULL
      AND f.id=(SELECT max(n.id) FROM procurement_invoice_document_facts n WHERE n.organization_id=$1 AND n.invoice_id=$2)
    FOR SHARE OF d`, [org,invoiceId])).rows[0];
  if (!saved) return {lines:[], exclusion:"invoice_document_facts_unverified"};
  const facts=savingsInvoiceFactsInput.safeParse(saved.facts);
  if (!facts.success) return {lines:[], exclusion:"invoice_document_facts_unverified"};
  let service=false;
  try {
    const snapshot=await readSavingsFactsSnapshot(c,org,invoiceId,facts.data);
    if (snapshot.hash!==saved.invoice_hash) return {lines:[],exclusion:"invoice_document_facts_stale"};
    service=snapshot.lines.some(line=>line.line_type==="SERVICE");
  } catch (error) {
    if (error instanceof GovernanceError) return {lines:[],exclusion:"invoice_document_facts_stale"};
    throw error;
  }
  const q=await c.query(`WITH declared AS (
    SELECT i.id,i.item_id,i.line_type,i.purchase_order_item_id,p.unit_id,p.quantity,p.net,p.price,
      count(*) OVER(PARTITION BY i.purchase_order_item_id) AS line_count
    FROM invoice_items i JOIN jsonb_to_recordset($4::jsonb) AS p(id int,unit_id int,quantity numeric,net numeric,price numeric) USING(id)
    WHERE i.invoice_id=$2
  ), available AS (
    SELECT d.id,e.id AS evidence_id,d.quantity AS needed,e.quantity,
     coalesce(sum(e.quantity) OVER(PARTITION BY d.id ORDER BY e.posted_at,e.id ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING),0) AS previous
    FROM declared d JOIN purchase_order_items p ON p.id=d.purchase_order_item_id AND p.order_id=$3 AND p.item_id=d.item_id
    JOIN ap_receipt_items ri ON ri.purchase_order_item_id=p.id AND ri.item_id=d.item_id
    JOIN ap_receipts r ON r.id=ri.receipt_id AND r.organization_id=$1 AND r.purchase_order_id=$3 AND r.status='POSTED'
    JOIN purchase_orders po ON po.id=$3 AND po.organization_id=$1 AND po.supplier_id=r.supplier_id
    JOIN receipt_value_evidence e ON e.organization_id=$1 AND e.receipt_item_id=ri.id AND e.original_evidence_id IS NULL
      AND e.savings_unit_id=d.unit_id AND e.currency_code=$5 AND e.quantity>0 AND e.unit_price=d.price
    WHERE d.line_type='CATALOG' AND p.line_type='CATALOG' AND d.line_count=1
      AND NOT EXISTS(SELECT 1 FROM goods_receipt_reversals g WHERE g.organization_id=$1 AND g.receipt_id=r.id)
      AND NOT EXISTS(SELECT 1 FROM receipt_inspection_evidence ie WHERE ie.organization_id=$1 AND ie.receipt_item_id=ri.id
        AND NOT EXISTS(SELECT 1 FROM inventory_safety_releases sr WHERE sr.hold_id=ie.hold_id))
      AND NOT EXISTS(SELECT 1 FROM invoices other JOIN invoice_items oi ON oi.invoice_id=other.id
        WHERE other.organization_id=$1 AND other.purchase_order_id=$3 AND other.id<>$2
          AND (oi.purchase_order_item_id=p.id OR oi.purchase_order_item_id IS NULL)
          AND (other.status NOT IN ('CANCELLED','VOID') OR EXISTS (
            SELECT 1 FROM procurement_savings_claims claim WHERE claim.organization_id=$1 AND claim.invoice_line_id=oi.id
              AND NOT EXISTS(SELECT 1 FROM procurement_savings_claim_decisions d WHERE d.organization_id=$1 AND d.claim_id=claim.id
                AND d.kind IN ('rejected','reversed')))))
  ), allocated AS (
    SELECT id,sum(least(quantity,needed-previous)) AS available,jsonb_agg(evidence_id::text ORDER BY evidence_id) AS receipts,
      jsonb_agg(jsonb_build_object('receiptEvidenceId',evidence_id::text,'quantity',least(quantity,needed-previous)::text) ORDER BY evidence_id) AS allocations
    FROM available WHERE previous<needed GROUP BY id
  ) SELECT d.id AS "invoiceLineId",d.item_id AS "itemId",d.unit_id AS "unitId",d.quantity::text,
     d.net::text AS "netAmount",d.price::text AS "actualUnitPrice",a.receipts AS "receiptEvidenceIds",a.allocations
    FROM declared d JOIN allocated a USING(id) WHERE a.available>=d.quantity ORDER BY d.id`,
  [org,invoiceId,poId,JSON.stringify(facts.data.lines.map(l=>({id:l.invoiceLineId,unit_id:l.unitId,quantity:l.quantity,net:l.netAmount,price:l.unitPrice}))),facts.data.currencyCode]);
  return {lines:q.rows,documentFactsId:saved.id,matchId:match.id,exclusion:q.rows.length===facts.data.lines.length?null:
    service?"SERVICE_ACCEPTANCE_UNVERIFIED":"RECEIPT_ACCEPTANCE_UNVERIFIED"};
}
