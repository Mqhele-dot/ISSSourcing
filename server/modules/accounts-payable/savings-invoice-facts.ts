import type { PoolClient } from "pg";
import type { SavingsInvoiceFacts } from "@shared/savings-invoice-facts";
import { addReportingDecimals, multiplyReportingDecimals, parseReportingDecimal, type ExactDecimal } from "../../lib/exact-reporting-decimal";
import { GovernanceError, governanceHash } from "../rbac/governance-context";
import { documentColumnsSql, documentProofsSql, openDocument, type EvidenceRow } from "../documents/document-evidence";

const zero: ExactDecimal = { coefficient: 0n, scale: 0 };
const parse = parseReportingDecimal;
const add = addReportingDecimals;
const subtract = (a: ExactDecimal, b: ExactDecimal) => add(a, { ...b, coefficient: -b.coefficient });
const equal = (a: ExactDecimal, b: ExactDecimal) => subtract(a, b).coefficient === 0n;
const invalid = (message: string) => new GovernanceError("SAVINGS_INVOICE_FACTS_INVALID", message, 400);

export function reconcileSavingsInvoiceFacts(input: SavingsInvoiceFacts) {
  const ids = new Set<number>();
  let gross = zero, discount = zero, tax = zero, net = zero;
  for (const line of input.lines) {
    if (ids.has(line.invoiceLineId)) throw invalid("Enter each invoice line exactly once.");
    ids.add(line.invoiceLineId);
    const lineGross = multiplyReportingDecimals(parse(line.quantity), parse(line.unitPrice));
    const lineDiscount = parse(line.discountAmount);
    const lineNet = subtract(lineGross, lineDiscount);
    if (lineNet.coefficient < 0n || !equal(lineNet, parse(line.netAmount))) {
      throw invalid("Line quantity × unit price less the line discount must equal the declared pre-tax net amount exactly.");
    }
    gross = add(gross, lineGross);
    discount = add(discount, lineDiscount);
    tax = add(tax, parse(line.taxAmount));
    net = add(net, lineNet);
  }
  if (!equal(gross, parse(input.grossBeforeDiscount)) || !equal(discount, parse(input.discountAmount)) ||
      !equal(tax, parse(input.taxAmount)) || !equal(add(net, tax), parse(input.payableAmount))) {
    throw invalid("The declared invoice totals do not reconcile. Unallocated discounts, rounding and charges cannot establish savings evidence.");
  }
}

export async function readSavingsFactsSnapshot(c: PoolClient, org: number, invoiceId: number, input: SavingsInvoiceFacts) {
  const invoice = (await c.query(`SELECT id, governance_revision, status, currency_code, supplier_id, purchase_order_id, issue_date::text,
      subtotal::text, discount::text, tax::text, total::text,
      (subtotal=$3::numeric::real AND discount=$4::numeric::real AND tax=$5::numeric::real AND total=$6::numeric::real) AS totals_agree
    FROM invoices WHERE organization_id=$1 AND id=$2 FOR UPDATE`, [
    org, invoiceId, input.grossBeforeDiscount, input.discountAmount, input.taxAmount, input.payableAmount,
  ])).rows[0];
  if (!invoice) throw new GovernanceError("INVOICE_NOT_FOUND", "Invoice unavailable in this organization.", 404);
  if (invoice.currency_code !== input.currencyCode || invoice.totals_agree !== true) {
    throw invalid("The original document currency and totals must agree with the current invoice.");
  }
  // The canonical invoice-item write guard takes the same parent lock.
  const lines = (await c.query(`SELECT i.id, i.item_id, i.purchase_order_item_id, i.line_type, i.quantity::text,
      i.unit_price::text, i.discount::text, i.tax_amount::text, i.total_price::text,
      (u.id IS NOT NULL AND i.quantity=f.quantity::numeric::real AND i.unit_price=f.price::numeric::real
       AND i.tax_amount=f.tax::numeric::real AND i.total_price=(f.net::numeric+f.tax::numeric)::real) AS line_agrees
    FROM invoice_items i
    LEFT JOIN jsonb_to_recordset($3::jsonb) AS f(id int, unit int, quantity text, price text, tax text, net text) ON f.id=i.id
    LEFT JOIN units_of_measure u ON u.organization_id=$1 AND u.id=f.unit AND u.active
    WHERE i.invoice_id=$2 ORDER BY i.id FOR SHARE OF i`, [
    org, invoiceId, JSON.stringify(input.lines.map(line => ({
      id: line.invoiceLineId, unit: line.unitId, quantity: line.quantity, price: line.unitPrice, tax: line.taxAmount, net: line.netAmount,
    }))),
  ])).rows;
  if (lines.length !== input.lines.length || lines.some(line => line.line_agrees !== true)) {
    throw invalid("Supply facts for every current invoice line, with an active organization unit and matching booked amounts.");
  }
  return {invoice, lines, hash: governanceHash({invoice:{...invoice,status:"DRAFT",governance_revision:input.expectedRevision},lines})};
}

export async function recordSavingsInvoiceFacts(c: PoolClient, org: number, invoiceId: number, actor: number, input: SavingsInvoiceFacts) {
  reconcileSavingsInvoiceFacts(input);
  const {invoice,hash}=await readSavingsFactsSnapshot(c,org,invoiceId,input);
  if (invoice.status !== "DRAFT" || invoice.governance_revision !== input.expectedRevision) {
    throw new GovernanceError("INVOICE_VERSION_CHANGED", "Refresh the draft invoice before recording its document facts.");
  }
  const document = (await c.query<EvidenceRow>(`${documentProofsSql}
    SELECT ${documentColumnsSql} FROM documents d LEFT JOIN proofs p ON p.resource_id=d.id
    WHERE d.organization_id=$1 AND d.id=$2 AND d.entity_type='invoice' AND d.entity_id=$3
      AND d.version=$4 AND d.archived_at IS NULL FOR SHARE OF d`, [org, input.documentId, invoiceId, input.documentVersion])).rows[0];
  if (!document?.proofHash) throw invalid("Attach the original invoice through Documents and select its current verified version.");
  try {
    const file = await openDocument(document);
    await new Promise<void>((resolve, reject) => { file.once("close", resolve); file.once("error", reject); file.destroy(); });
  } catch {
    throw invalid("The original invoice file could not be verified. No facts were recorded.");
  }
  const result = await c.query(`INSERT INTO procurement_invoice_document_facts
      (organization_id, invoice_id, invoice_revision, document_id, document_version, document_hash, invoice_hash, facts, actor_user_id)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8::jsonb,$9) RETURNING id, recorded_at`, [
    org, invoiceId, input.expectedRevision, document.id, document.version, document.proofHash, hash,
    JSON.stringify({ ...input, lines: [...input.lines].sort((a, b) => a.invoiceLineId - b.invoiceLineId) }), actor,
  ]);
  return { ...result.rows[0], state: "transcribed", eligibleForSavings: false };
}
