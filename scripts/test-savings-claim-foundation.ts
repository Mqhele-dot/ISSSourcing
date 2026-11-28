import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { calculateSavingsProposal, isIndependentSavingsReviewer } from "../server/modules/reports/savings-claim-calculation";
import { streamSavedSavingsCsv } from "../server/modules/reports/frozen-savings-csv";

const input: Parameters<typeof calculateSavingsProposal>[0] = {
  line: {
    organizationId: 1, supplierId: 7, itemId: 8, unitId: 9, invoiceLineId: 11,
    quantity: "2.000", matchedQuantity: "2", netAmount: "225.12", currencyCode: "ZAR",
    issueDay: "2026-02-01", issueInstant: "2026-01-31T22:00:00Z", approvedAt: "2026-02-03T11:00:00Z",
    state: "verified", approvalId: "a1", matchId: "m1",
  },
  baselines: [{
    organizationId: 1, policyId: 3, revisionId: "b1", version: 1, active: true, appliedAt: "2026-02-01T10:00:00Z",
    config: { supplierId: 7, itemId: 8, unitOfMeasureId: 9, documentId: 10, rationale: "Synthetic governed baseline",
      effectiveFrom: "2026-02-01", expiresOn: "2026-02-05", unitPrice: "125.12345678", currencyCode: "ZAR", taxBasis: "unit_net" },
  }],
  reportingCurrency: "ZAR", decimalPlaces: 2, rates: [],
};
const [baseline] = input.baselines;
const run = (patch: Partial<typeof input> = {}) => calculateSavingsProposal({ ...input, ...patch });
const proposal = run();
assert.equal(proposal.state, "pending_finance_validation");
if (proposal.state !== "pending_finance_validation") throw new Error("Synthetic proposal unavailable");
assert.equal(proposal.amount, "25.13");
assert.equal(proposal.counterfactual.amount, "250.24691356000");
assert.equal(proposal.actual.rate, "1");
assert.equal(proposal.baselineRevisionId,"b1");
assert.deepEqual(run({ line: { ...input.line, state: "unverified" } }), { state: "excluded", reason: "match_unverified" });
assert.deepEqual(run({ line: { ...input.line, matchedQuantity: "1" } }), { state: "excluded", reason: "full_quantity_not_verified" });
assert.deepEqual(run({ line: { ...input.line, unitId: 99 } }), { state: "excluded", reason: "missing_baseline" });
assert.deepEqual(run({ line: { ...input.line, issueDay: "2026-02-30" } }), { state: "excluded", reason: "invalid_source_date" });
assert.deepEqual(run({ baselines: [{ ...baseline, config: { ...baseline.config, expiresOn: "2026-02-01" } }] }), { state: "excluded", reason: "missing_baseline" });
const successor = { ...baseline, version: 2, revisionId: "b2", active: false };
assert.deepEqual(run({ baselines: [baseline, successor] }), { state: "excluded", reason: "missing_baseline" });
assert.deepEqual(run({ baselines: [baseline, { ...successor, appliedAt: "2026-02-04T00:00:00Z" }] }), proposal);
assert.deepEqual(run({ baselines: [baseline, { ...baseline, policyId: 4, revisionId: "other" }] }), { state: "excluded", reason: "ambiguous_baseline" });
assert.deepEqual(run({ baselines: [{ ...baseline, organizationId: 2 }] }), { state: "excluded", reason: "missing_baseline" });
assert.match(JSON.stringify(run({ line: { ...input.line, netAmount: "300" } })), /"amount":"-49\.75"/);
const usd = { ...baseline, config: { ...baseline.config, currencyCode: "USD", unitPrice: "10" } };
const rate = { id: "fx1", version: 2, organizationId: 1, fromCurrencyCode: "USD", toCurrencyCode: "ZAR", rate: "18.5",
  effectiveAt: input.line.issueInstant, expiresAt: null, approvedAt: "2026-01-30T00:00:00Z", appliedAt: "2026-02-01T00:00:00Z", supersededAt: null };
assert.deepEqual(run({ baselines: [usd] }), { state: "excluded", reason: "missing_approved_fx" });
assert.deepEqual(run({ baselines: [usd], rates: [{ ...rate, expiresAt: input.line.issueInstant }] }), { state: "excluded", reason: "missing_approved_fx" });
assert.deepEqual(run({ baselines: [usd], rates: [{ ...rate, appliedAt: "2026-02-04T00:00:00Z" }] }), { state: "excluded", reason: "missing_approved_fx" });
const converted = run({ baselines: [usd], rates: [rate] });
assert.equal(converted.state, "pending_finance_validation");
if (converted.state === "pending_finance_validation") {
  assert.equal(converted.amount, "144.88");
  assert.equal(converted.counterfactual.rateVersion, 2);
  assert.equal(converted.counterfactual.rateId, "fx1");
}
const parties = { claimant: 1, invoiceCreator: 2, finalInvoiceApprover: 3 };
for (const actor of [0, 1, 2, 3, NaN]) assert.equal(isIndependentSavingsReviewer(actor, parties), false);
assert.equal(isIndependentSavingsReviewer(4, parties), true);

const summary = { observationId: "saved-1", cutoff: input.line.approvedAt, evidenceHash: "saved-hash",
  filters: { supplierId: 7 }, currency: "ZAR", decimalPlaces: 2, amount: "-5001.00", rowCount: 5001, excludedCount: 1 };
const row = { eventId: " =unsafe", invoiceLineId: "11", approvalId: "a1", matchId: "m1", baselineRevisionId: "b1",
  financeDecisionId: "f1", correctionOf: null, amount: "-1.00", calculationVersion: proposal.calculationVersion,
  counterfactualEvidence: proposal.counterfactual, actualEvidence: proposal.actual };
async function* rows(count: number, step = 1) {
  for (let index = 1; index <= count; index++) yield { ...row, ordinal: index * step };
}
async function collect(snapshot: typeof summary, source: ReturnType<typeof rows>) {
  let count = 0, first = "";
  const hash = createHash("sha256");
  for await (const chunk of streamSavedSavingsCsv(snapshot, source)) {
    hash.update(chunk);
    if (++count === 2) first = chunk;
  }
  return { count, first, sha256: hash.digest("hex") };
}
async function main() {
  const frozen = await collect(summary, rows(5001));
  assert.equal(frozen.count, 5002);
  assert.match(frozen.first, /"' =unsafe"/);
  assert.match(frozen.first, /"-1\.00"/);
  assert.deepEqual(await collect(summary, rows(5001)), frozen);
  await assert.rejects(collect(summary, rows(5000)), /does not match/);
  await assert.rejects(collect(summary, rows(5002)), /does not match/);
  await assert.rejects(collect(summary, rows(5001, 2)), /does not match/);
  await assert.rejects(collect({ ...summary, amount: "0.00" }, rows(5001)), /does not match/);
  assert.equal((await collect({ ...summary, rowCount: 0, amount: "0.00" }, rows(0))).count, 2);
  console.log("Savings proposal, independence and 5,001-row frozen CSV foundation checks passed.");
}
void main().catch(error => { console.error(error); process.exitCode = 1; });
