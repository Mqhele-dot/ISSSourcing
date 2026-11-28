import { addReportingDecimals, formatReportingDecimal, parseReportingDecimal } from "../../lib/exact-reporting-decimal";

export type SavingsRunManifest = {
  observationId: string;
  cutoff: string;
  evidenceHash: string;
  filters: Readonly<Record<string, unknown>>;
  currency: string;
  decimalPlaces: number;
  amount: string | null;
  rowCount: number;
  excludedCount: number;
};
export type SavedSavingsRow = {
  ordinal: number;
  eventId: string;
  invoiceLineId: string;
  approvalId: string;
  matchId: string;
  baselineRevisionId: string;
  financeDecisionId: string;
  correctionOf: string | null;
  amount: string;
  calculationVersion: string;
  counterfactualEvidence: object;
  actualEvidence: object;
};

const columns = ["observationId", "cutoff", "evidenceHash", "filters", "currency", "total", "excludedCount",
  "eventId", "invoiceLineId", "approvalId", "matchId", "baselineRevisionId", "financeDecisionId", "correctionOf",
  "amount", "calculationVersion", "counterfactualEvidence", "actualEvidence"];
const numeric = /^-?\d+(?:\.\d+)?$/;
function csvCell(value: string | null, decimal = false) {
  const text = value ?? "";
  const formula = /^[\s\uFEFF]*[=+@-]|^[\t\r\n]/.test(text);
  const safe = formula && !(decimal && numeric.test(text)) ? `'${text}` : text;
  return `"${safe.replaceAll('"', '""')}"`;
}
const csvLine = (cells: string[]) => cells.join(",") + "\r\n";

/** Snapshot-only serializer. The future export adapter must scope and read the
 * immutable rows with keyset pagination, recheck rights and publish only after
 * this stream ends successfully. This function never queries or recalculates FX. */
export async function* streamSavedSavingsCsv(saved: SavingsRunManifest, rows: AsyncIterable<SavedSavingsRow>) {
  if (![saved.rowCount, saved.excludedCount, saved.decimalPlaces].every(n => Number.isSafeInteger(n) && n >= 0) ||
      saved.decimalPlaces > 12 || (saved.amount === null && saved.rowCount !== 0)) {
    throw new Error("Invalid saved savings manifest");
  }
  const prefix = [csvCell(saved.observationId), csvCell(saved.cutoff), csvCell(saved.evidenceHash),
    csvCell(JSON.stringify(saved.filters)), csvCell(saved.currency), csvCell(saved.amount, true), csvCell(String(saved.excludedCount))];
  yield csvLine(columns.map(value => csvCell(value)));
  let count = 0;
  let total = parseReportingDecimal("0");
  for await (const row of rows) {
    const amount = parseReportingDecimal(row.amount);
    if (count >= saved.rowCount || row.ordinal !== count + 1 ||
        formatReportingDecimal(amount, saved.decimalPlaces) !== row.amount) {
      throw new Error("Saved savings evidence does not match its manifest");
    }
    count++;
    total = addReportingDecimals(total, amount);
    yield csvLine([...prefix, ...[row.eventId, row.invoiceLineId, row.approvalId, row.matchId, row.baselineRevisionId,
      row.financeDecisionId, row.correctionOf].map(value => csvCell(value)), csvCell(row.amount, true),
      csvCell(row.calculationVersion), csvCell(JSON.stringify(row.counterfactualEvidence)), csvCell(JSON.stringify(row.actualEvidence))]);
  }
  if (count !== saved.rowCount || (saved.amount !== null && saved.amount !== formatReportingDecimal(total, saved.decimalPlaces))) {
    throw new Error("Saved savings evidence does not match its manifest");
  }
  if (!count) yield csvLine([...prefix, ...columns.slice(prefix.length).map(() => csvCell(null))]);
}
