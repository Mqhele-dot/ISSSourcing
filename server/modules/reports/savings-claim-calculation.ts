import type { ApprovedReportingRate } from "@shared/financial-measures";
import type { SavingsBaselineConfig } from "@shared/procurement-savings";
import { buildDatedReportingEvidence } from "../../lib/dated-reporting-evidence";
import { addReportingDecimals, formatReportingDecimal, multiplyReportingDecimals, parseReportingDecimal } from "../../lib/exact-reporting-decimal";

type Baseline = {
  organizationId: number;
  policyId: number;
  revisionId: string;
  version: number;
  active: boolean;
  appliedAt: string;
  config: SavingsBaselineConfig;
};

type Line = {
  organizationId: number;
  supplierId: number;
  itemId: number;
  unitId: number;
  invoiceLineId: number;
  quantity: string;
  matchedQuantity: string;
  netAmount: string;
  currencyCode: string;
  issueDay: string;
  issueInstant: string;
  approvedAt: string;
} & ({ state: "unverified" } | { state: "verified"; approvalId: string; matchId: string });

const excluded = <T extends string>(reason: T) => ({ state: "excluded" as const, reason });
const unsigned = /^(?:0|[1-9]\d{0,39})(?:\.\d{1,16})?$/;
const validDay = (day: string) => /^\d{4}-\d{2}-\d{2}$/.test(day) &&
  Number.isFinite(Date.parse(day)) && new Date(day).toISOString().slice(0, 10) === day;

/** Internal calculation only. The future command must load verification,
 * identity, canonical issue calendar and rates on its authorized DB client.
 * No HTTP request or draft/legacy observation can assert verified state. */
export function calculateSavingsProposal(input: {
  line: Line;
  baselines: readonly Baseline[];
  rates: readonly ApprovedReportingRate[];
  reportingCurrency: string | null;
  decimalPlaces: number;
}) {
  const { line } = input;
  if (line.state !== "verified" || !line.approvalId || !line.matchId) return excluded("match_unverified");
  const approvalTime = Date.parse(line.approvedAt), issueTime = Date.parse(line.issueInstant);
  if (!validDay(line.issueDay) || !Number.isFinite(approvalTime) || !Number.isFinite(issueTime) || issueTime > approvalTime) {
    return excluded("invalid_source_date");
  }
  if (![line.quantity, line.matchedQuantity, line.netAmount].every(value => unsigned.test(value))) {
    return excluded("invalid_line_amount");
  }
  const quantity = parseReportingDecimal(line.quantity), matched = parseReportingDecimal(line.matchedQuantity);
  if (quantity.coefficient <= 0n ||
    addReportingDecimals(quantity, { ...matched, coefficient: -matched.coefficient }).coefficient !== 0n) {
    return excluded("full_quantity_not_verified");
  }
  const latest = new Map<number, Baseline>();
  const ambiguous = new Set<number>();
  // Choose the policy's latest published revision before checking activity,
  // dimensions or dates: withdrawal/amendment must not revive a prior version.
  for (const baseline of input.baselines) {
    if (baseline.organizationId !== line.organizationId || !(Date.parse(baseline.appliedAt) <= approvalTime)) continue;
    const saved = latest.get(baseline.policyId);
    if (!saved || baseline.version > saved.version) {
      latest.set(baseline.policyId, baseline);
      ambiguous.delete(baseline.policyId);
    } else if (baseline.version === saved.version && baseline.revisionId !== saved.revisionId) {
      ambiguous.add(baseline.policyId);
    }
  }
  if (ambiguous.size) return excluded("ambiguous_baseline");
  const candidates = [...latest.values()].filter(({ active, config }) => active &&
    config.supplierId === line.supplierId && config.itemId === line.itemId && config.unitOfMeasureId === line.unitId &&
    config.taxBasis === "unit_net" && validDay(config.effectiveFrom) && validDay(config.expiresOn) &&
    config.effectiveFrom <= line.issueDay && line.issueDay < config.expiresOn);
  if (candidates.length !== 1) return excluded(candidates.length ? "ambiguous_baseline" : "missing_baseline");
  const baseline = candidates[0];
  const { config } = baseline;
  if (!unsigned.test(config.unitPrice) || parseReportingDecimal(config.unitPrice).coefficient <= 0n) {
    return excluded("invalid_baseline_amount");
  }
  const reference = multiplyReportingDecimals(parseReportingDecimal(config.unitPrice), quantity);
  const base = { date: line.issueInstant };
  const observation = buildDatedReportingEvidence({
    organizationId: line.organizationId, currencyCode: input.reportingCurrency, decimalPlaces: input.decimalPlaces,
    generatedAt: line.approvedAt, rates: input.rates,
    contributions: [
      { ...base, sourceType: "savings_baseline", sourceId: String(baseline.policyId), sourceRevision: baseline.revisionId,
        amount: formatReportingDecimal(reference, reference.scale), currencyCode: config.currencyCode },
      { ...base, sourceType: "invoice_line", sourceId: String(line.invoiceLineId), sourceRevision: line.approvalId,
        amount: line.netAmount, currencyCode: line.currencyCode },
    ],
  });
  const [counterfactual, actual] = observation.evidence;
  if (counterfactual.reportingAmount === null || actual.reportingAmount === null) {
    return excluded(counterfactual.exclusion ?? actual.exclusion ?? "missing_reporting_currency");
  }
  const booked = parseReportingDecimal(actual.reportingAmount);
  const delta = addReportingDecimals(parseReportingDecimal(counterfactual.reportingAmount), { ...booked, coefficient: -booked.coefficient });
  return {
    state: "pending_finance_validation" as const,
    calculationVersion: `savings-claim-v1+${observation.calculationVersion}`,
    approvalId: line.approvalId, matchId: line.matchId, baselineRevisionId: baseline.revisionId,
    approvedAt: line.approvedAt, issueDay: line.issueDay, matchedQuantity: line.matchedQuantity,
    reportingCurrency: observation.currencyCode, amount: formatReportingDecimal(delta, input.decimalPlaces),
    counterfactual, actual,
  };
}

/** Permissions and distinct actor IDs are both required at decision time. */
export function isIndependentSavingsReviewer(actor: number, source: {
  claimant: number; invoiceCreator: number; finalInvoiceApprover: number;
}) {
  return [actor, source.claimant, source.invoiceCreator, source.finalInvoiceApprover].every(id => Number.isSafeInteger(id) && id > 0) &&
    actor !== source.claimant && actor !== source.invoiceCreator && actor !== source.finalInvoiceApprover;
}
