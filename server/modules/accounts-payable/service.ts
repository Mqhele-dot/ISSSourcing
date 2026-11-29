import { and, desc, eq, inArray, sql } from "drizzle-orm";
import { createHash } from "node:crypto";
import { db, pool } from "../../db";
import { getActiveOrganizationId } from "../../organization-context";
import { storage } from "../../storage";
import { emitNotificationToRoles } from "../../services/notification-emitter";
import { getApprovalSuggestions } from "../../approval-suggestions";
import { enforceApprovalPolicy } from "./ap-approval-policy";
import {drizzle} from "drizzle-orm/node-postgres";
import {approveInvoiceWithSavingsProof} from "./savings-invoice-approval";
import { governanceEnabled } from "../rbac/governance-context";
import {guardInvoicePayload,requireDraftInvoice,requireDraftInvoiceLine} from "./governed-invoice-payload";
import { createGovernedPaymentBatch,governedPaymentAction } from "./governed-payment-command";
import { receiptEvidenceByPoLine } from "./receipt-match-evidence";
import { writeApAuditLog, type ApAuditAction } from "./ap-audit-log";
import { resolveSupplierCommercialDefaults } from "../procurement/supplier-defaults";
import {
  assertBatchReleaseApproverSeparation,
  assertNotSelfBatchApproval,
  assertNotSelfInvoiceApproval,
} from "./ap-segregation-controls";
import { assertInvoiceTransition, assertPaymentBatchTransition } from "./ap-state-machine";
import {
  apInvoiceCaptures,
  apInvoiceMatchResults,
  apPaymentBatchItems,
  apPaymentBatches,
  apReceiptItems,
  apReceipts,
  approvalHistory,
  invoices,
  invoiceItems,
  inventoryItems,
  paymentTerms,
  paymentMethodEnum,
  payments,
  purchaseOrders,
  purchaseOrderItems,
  stockMovements,
  warehouseInventory,
  type InsertApInvoiceCapture,
  type InsertApPaymentBatch,
  type InsertApReceipt,
  type InsertApReceiptItem,
  type InsertInvoice,
  type InsertInvoiceItem,
  type InsertPayment,
  type Payment,
} from "@shared/schema";

type ApprovalActionContext = {
  actorRole: string;
  overrideExplicit?: boolean;
  overrideReason?: string;
  comment?: string;
  riskAssessmentId?:number;
  idempotencyKey?:string;
};

type InvoiceFilters = {
  customerId?: number;
  status?: string;
  fromDate?: Date;
  toDate?: Date;
  overdue?: boolean;
  dueInDays?: number;
};

type MatchOptions = {
  priceTolerancePct?: number;
  quantityTolerancePct?: number;
  taxTolerancePct?: number;
};

/** Same defaults as the AP workbench "Match" action — used when submitting for approval without a prior match row. */
const DEFAULT_MATCH_ON_SUBMIT_APPROVAL: MatchOptions = {
  priceTolerancePct: 2,
  quantityTolerancePct: 2,
  taxTolerancePct: 0,
};

export class ApStructuredError extends Error {
  readonly status: number;
  readonly code: string;
  readonly details?: unknown;
  readonly hint?: string;

  constructor(code: string, message: string, status = 400, options?: { details?: unknown; hint?: string }) {
    super(message);
    this.name = "ApStructuredError";
    this.code = code;
    this.status = status;
    this.details = options?.details;
    this.hint = options?.hint;
  }
}

function invoicePoLinkRequired(invoiceId: number) {
  return new ApStructuredError(
    "AP_INVOICE_PO_LINK_REQUIRED",
    "Invoice must be linked to a purchase order before matching or submitting for approval.",
    400,
    {
      details: { invoiceId },
      hint: "Link this invoice to a purchase order before matching or submitting for approval.",
    },
  );
}

function toDateOrUndefined(value: unknown): Date | undefined {
  if (value == null || value === "") return undefined;
  const parsed = value instanceof Date ? value : new Date(String(value));
  return Number.isNaN(parsed.getTime()) ? undefined : parsed;
}

function toNumber(value: unknown, fallback = 0): number {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : fallback;
}

function normalizeCurrencyCode(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const code = value.trim().toUpperCase();
  return /^[A-Z]{3}$/.test(code) ? code : null;
}

function clampPct(value: unknown): number {
  const parsed = toNumber(value, 0);
  return parsed < 0 ? 0 : parsed;
}

function buildDuplicateCheckKey(input: {
  supplierId?: number | null;
  invoiceNumber?: string | null;
  totalAmount?: number | null;
  issueDate?: Date | string | null;
}): string {
  const issueDate = toDateOrUndefined(input.issueDate)?.toISOString().slice(0, 10) ?? "unknown-date";
  return [
    String(input.supplierId ?? "unknown-supplier"),
    String(input.invoiceNumber ?? "unknown-invoice").trim().toUpperCase(),
    toNumber(input.totalAmount, 0).toFixed(2),
    issueDate,
  ].join("|");
}

async function invoiceNumberExistsForSupplier(input: {
  orgId: number;
  supplierId: number;
  invoiceNumber: string;
  excludeInvoiceId?: number;
}): Promise<boolean> {
  const rows = await db
    .select({ id: invoices.id })
    .from(invoices)
    .where(
      and(
        eq(invoices.organizationId, input.orgId),
        eq(invoices.supplierId, input.supplierId),
        eq(invoices.invoiceNumber, input.invoiceNumber),
      ),
    );
  return rows.some((row) => row.id !== input.excludeInvoiceId);
}

function addDays(date: Date, days: number): Date {
  return new Date(date.getTime() + days * 24 * 60 * 60 * 1000);
}

async function getPaymentTermNetDays(paymentTermsId: number | null | undefined): Promise<number | null> {
  if (!paymentTermsId || !Number.isFinite(Number(paymentTermsId))) return null;
  const rows = await db
    .select({ netDays: paymentTerms.netDays })
    .from(paymentTerms)
    .where(eq(paymentTerms.id, Number(paymentTermsId)))
    .limit(1);
  return rows[0]?.netDays ?? null;
}

function normalizeDateOnly(value: Date | null | undefined): string {
  if (!value) return "unknown-date";
  return new Date(value).toISOString().slice(0, 10);
}

async function getLatestMatchResult(invoiceId: number, orgId: number) {
  const rows = await db
    .select()
    .from(apInvoiceMatchResults)
    .where(and(eq(apInvoiceMatchResults.organizationId, orgId), eq(apInvoiceMatchResults.invoiceId, invoiceId)))
    .orderBy(desc(apInvoiceMatchResults.createdAt))
    .limit(1);
  return rows[0] ?? null;
}

async function createApprovalHistoryEntry(input: {
  organizationId: number;
  entityType: "invoice" | "payment_batch";
  entityId: number;
  action: string;
  performedBy: number;
  previousStatus?: string | null;
  newStatus?: string | null;
  comment?: string | null;
  level?: number;
}) {
  await db.insert(approvalHistory).values({
    organizationId: input.organizationId,
    entityType: input.entityType,
    entityId: input.entityId,
    action: input.action,
    performedBy: input.performedBy,
    previousStatus: input.previousStatus ?? null,
    newStatus: input.newStatus ?? null,
    comment: input.comment ?? null,
    level: input.level ?? 1,
  });
}

async function emitApDomainEvent(input: {
  organizationId: number;
  aggregateType: string;
  aggregateId: string;
  eventType: string;
  payload: Record<string, unknown>;
},database:Pick<typeof db,"execute">=db) {
  await database.execute(sql`
    INSERT INTO event_outbox (organization_id, aggregate_type, aggregate_id, event_type, event_version, payload)
    VALUES (${input.organizationId}, ${input.aggregateType}, ${input.aggregateId}, ${input.eventType}, 1, ${JSON.stringify(input.payload)}::jsonb)
  `);
}

async function postInvoiceApprovedSubledger(input: {
  organizationId: number;
  invoiceId: number;
  invoiceNumber: string;
  supplierId: number | null;
  amount: number;
  currency: string;
},database:Pick<typeof db,"execute">=db) {
  const amount = Number(input.amount.toFixed(2));
  if (!Number.isFinite(amount) || amount <= 0) return;
  const sourceId = String(input.invoiceId);
  const eventRows = await database.execute(sql`
    INSERT INTO subledger_events (organization_id, source_type, source_id, event_type, currency, amount, payload)
    VALUES (
      ${input.organizationId},
      'invoice',
      ${sourceId},
      'invoice_approved',
      ${input.currency},
      ${amount},
      ${JSON.stringify({ invoiceId: input.invoiceId, invoiceNumber: input.invoiceNumber, supplierId: input.supplierId })}::jsonb
    )
    ON CONFLICT (organization_id, source_type, source_id, event_type)
    DO UPDATE SET event_time = subledger_events.event_time
    RETURNING id
  `);
  const subledgerEventId = Number((eventRows.rows[0] as { id?: unknown } | undefined)?.id);
  if (!Number.isFinite(subledgerEventId)) return;
  const batchKey = `AP-INV-${input.invoiceId}`;
  const batchRows = await database.execute(sql`
    INSERT INTO journal_batches (organization_id, batch_key, status)
    VALUES (${input.organizationId}, ${batchKey}, 'posted')
    ON CONFLICT (organization_id, batch_key)
    DO UPDATE SET status = journal_batches.status
    RETURNING id
  `);
  const batchId = Number((batchRows.rows[0] as { id?: unknown } | undefined)?.id);
  if (!Number.isFinite(batchId)) return;
  const existingEntry = await database.execute(sql`
    SELECT id FROM journal_entries
    WHERE organization_id = ${input.organizationId}
      AND subledger_event_id = ${subledgerEventId}
    LIMIT 1
  `);
  if (existingEntry.rows.length > 0) return;
  const entryRows = await database.execute(sql`
    INSERT INTO journal_entries (organization_id, batch_id, subledger_event_id, entry_number, description)
    VALUES (${input.organizationId}, ${batchId}, ${subledgerEventId}, ${`JE-AP-${input.invoiceId}`}, ${`AP invoice approved: ${input.invoiceNumber}`})
    RETURNING id
  `);
  const entryId = Number((entryRows.rows[0] as { id?: unknown } | undefined)?.id);
  if (!Number.isFinite(entryId)) return;
  await database.execute(sql`
    INSERT INTO journal_lines (journal_entry_id, line_no, account_code, dr_amount, cr_amount)
    VALUES
      (${entryId}, 1, 'AP_EXPENSE_CLEARING', ${amount}, 0),
      (${entryId}, 2, 'ACCOUNTS_PAYABLE', 0, ${amount})
  `);
}

export async function listInvoices(filters: InvoiceFilters = {}) {
  const rows =
    filters.overdue
      ? await storage.getOverdueInvoices()
      : filters.dueInDays != null
        ? await storage.getInvoiceDueInDays(filters.dueInDays)
        : filters.customerId != null
          ? await storage.getInvoicesByCustomerId(filters.customerId)
          : filters.status
            ? await storage.getInvoicesByStatus(filters.status)
            : filters.fromDate && filters.toDate
              ? await storage.getInvoicesByDateRange(filters.fromDate, filters.toDate)
              : await storage.getAllInvoices();

  if (rows.length === 0) return rows;

  const latestMatches = await db
    .select()
    .from(apInvoiceMatchResults)
    .where(
      and(
        eq(apInvoiceMatchResults.organizationId, getActiveOrganizationId()),
        inArray(apInvoiceMatchResults.invoiceId, rows.map((row) => row.id)),
      ),
    )
    .orderBy(desc(apInvoiceMatchResults.createdAt));

  const latestByInvoice = new Map<number, (typeof latestMatches)[number]>();
  for (const match of latestMatches) {
    if (!latestByInvoice.has(match.invoiceId)) {
      latestByInvoice.set(match.invoiceId, match);
    }
  }

  return rows.map((row) => ({
    ...row,
    latestMatchResult: latestByInvoice.get(row.id) ?? null,
  }));
}

export async function getInvoiceDetail(invoiceId: number) {
  const invoice = await storage.getInvoice(invoiceId);
  if (!invoice) return undefined;

  const [items, invoicePayments, latestMatchRows] = await Promise.all([
    storage.getInvoiceItems(invoiceId),
    storage.getPaymentsByInvoiceId(invoiceId),
    db
      .select()
      .from(apInvoiceMatchResults)
      .where(
        and(
          eq(apInvoiceMatchResults.invoiceId, invoiceId),
          eq(apInvoiceMatchResults.organizationId, getActiveOrganizationId()),
        ),
      )
      .orderBy(desc(apInvoiceMatchResults.createdAt)),
  ]);

  return {
    ...invoice,
    items,
    payments: invoicePayments,
    latestMatchResult: latestMatchRows[0] ?? null,
  };
}

export async function createInvoiceRecord(invoiceData: Record<string, unknown>, userId: number) {
  const orgId = getActiveOrganizationId();
  const governed=await guardInvoicePayload(orgId,invoiceData);
  const items = Array.isArray(invoiceData.items) ? (invoiceData.items as InsertInvoiceItem[]) : [];
  const supplierId = toNumber(invoiceData.supplierId, 0);
  if (!supplierId) {
    throw new Error("Supplier is required");
  }

  const supplier = await storage.getSupplier(supplierId);
  if (!supplier) {
    throw new Error("Supplier does not exist");
  }
  const supplierCommercialDefaults = await resolveSupplierCommercialDefaults(supplierId, {
    transactionLabel: "new AP invoices",
  });

  const purchaseOrderId = invoiceData.purchaseOrderId == null ? null : toNumber(invoiceData.purchaseOrderId, 0);
  let purchaseOrder: Awaited<ReturnType<typeof storage.getPurchaseOrder>> | null = null;
  let linkedPurchaseOrderItems: Awaited<ReturnType<typeof storage.getPurchaseOrderItems>> = [];
  if (purchaseOrderId) {
    purchaseOrder = (await storage.getPurchaseOrder(purchaseOrderId)) ?? null;
    if (!purchaseOrder) throw new Error("Purchase order does not exist");
    if (Number(purchaseOrder.supplierId) !== supplierId) {
      throw new Error("Invoice supplier must match purchase order supplier");
    }
    linkedPurchaseOrderItems = await storage.getPurchaseOrderItems(purchaseOrderId);
  }

  for (let i = 0; i < items.length; i += 1) {
    const line = items[i];
    if (toNumber(line.quantity) <= 0 || toNumber(line.unitPrice) <= 0) {
      throw new Error(`Invoice item ${i + 1} must have positive quantity and unit price`);
    }
    const linkedPoLineId = toNumber(line.purchaseOrderItemId, 0);
    const linkedPoLine = linkedPoLineId
      ? linkedPurchaseOrderItems.find((candidate) => Number(candidate.id) === linkedPoLineId)
      : undefined;
    if (linkedPoLineId && !linkedPoLine) {
      throw new Error(`Invoice item ${i + 1} references a purchase-order line outside this invoice's PO`);
    }
    if (!toNumber(line.itemId, 0) && !linkedPoLine) {
      throw new Error(`Invoice item ${i + 1} must include a catalogue item or linked purchase-order line`);
    }
    if (linkedPoLine && linkedPoLine.itemId != null && line.itemId != null && Number(linkedPoLine.itemId) !== Number(line.itemId)) {
      throw new Error(`Invoice item ${i + 1} does not match its linked purchase-order line`);
    }
  }

  const poDefaults = purchaseOrder as { paymentTermsId?: number | null; currencyCode?: string | null } | null;
  const explicitPaymentTermsId = invoiceData.paymentTermsId == null ? null : toNumber(invoiceData.paymentTermsId, 0);
  const paymentTermsId =
    explicitPaymentTermsId || poDefaults?.paymentTermsId || supplierCommercialDefaults?.paymentTermsId || null;
  const supplierDefaultCurrencyCode =
    supplierCommercialDefaults?.contractCurrencyCode ?? supplierCommercialDefaults?.supplierCurrencyCode ?? null;
  const explicitCurrency =
    typeof invoiceData.currencyCode === "string" && invoiceData.currencyCode.trim()
      ? invoiceData.currencyCode.trim().toUpperCase()
      : null;
  const currencyCode = explicitCurrency || poDefaults?.currencyCode || supplierDefaultCurrencyCode;
  const issueDate = toDateOrUndefined(invoiceData.issueDate) ?? new Date();
  const paymentTermNetDays = await getPaymentTermNetDays(paymentTermsId);
  const dueDate =
    toDateOrUndefined(invoiceData.dueDate) ??
    addDays(issueDate, paymentTermNetDays ?? 30);
  const total = toNumber(invoiceData.total ?? invoiceData.totalAmount, 0);
  const subtotal = toNumber(invoiceData.subtotal, total);
  const tax = toNumber(invoiceData.tax ?? invoiceData.totalTax, 0);
  const discount = toNumber(invoiceData.discount, 0);

  if(governed&&Object.hasOwn(invoiceData,"dueAmount")&&Number(invoiceData.dueAmount)!==total){
    throw new ApStructuredError("INVOICE_PAYMENT_COMMAND_REQUIRED","Opening draft balance must equal its declared total. Recorded payments require the governed payment workflow.",409);
  }

  const invoiceNumber =
    typeof invoiceData.invoiceNumber === "string" && invoiceData.invoiceNumber.trim()
      ? invoiceData.invoiceNumber.trim()
      : `INV-${Date.now().toString().slice(-8)}`;
  if (await invoiceNumberExistsForSupplier({ orgId, supplierId, invoiceNumber })) {
    throw new Error("Duplicate supplier invoice number detected for this supplier.");
  }

  const created = await storage.createInvoice(
    {
      invoiceNumber,
      supplierId,
      customerId: invoiceData.customerId == null ? null : toNumber(invoiceData.customerId, 0),
      purchaseOrderId: purchaseOrderId || null,
      paymentTermsId,
      currencyCode,
      issueDate,
      dueDate,
      status: (governed?"DRAFT":String(invoiceData.status ?? "DRAFT")) as InsertInvoice["status"],
      subtotal,
      tax,
      discount,
      total,
      dueAmount: governed?total:toNumber(invoiceData.dueAmount, total),
      paidAmount: governed?0:toNumber(invoiceData.paidAmount, 0),
      notes: typeof invoiceData.notes === "string" ? invoiceData.notes : null,
      termsAndConditions:
        typeof invoiceData.termsAndConditions === "string" ? invoiceData.termsAndConditions : null,
      createdBy: userId,
    },
    items,
  );

  await storage.createActivityLog({
    action: "AP_INVOICE_CREATED",
    description: `Invoice ${created.invoiceNumber} created in AP workflow`,
    referenceType: "invoice",
    referenceId: created.id,
    userId,
  }).catch(() => {});

  if (purchaseOrderId) {
    await evaluateInvoiceMatch(created.id, { priceTolerancePct: 0, quantityTolerancePct: 0, taxTolerancePct: 0 }, userId)
      .catch((error) => {
        console.warn("Initial AP match case creation failed:", error);
      });
  }

  return created;
}

export async function updateInvoiceRecord(
  invoiceId: number,
  patch: Record<string, unknown>,
  userId: number,
) {
  const existing = await storage.getInvoice(invoiceId);
  if (!existing) return undefined;

  const governed=await guardInvoicePayload(getActiveOrganizationId(),patch,existing);
  const revision=Number((existing as typeof existing & {governanceRevision?:number|null}).governanceRevision);
  if(governed&&(!Number.isInteger(revision)||revision<1))throw new ApStructuredError("INVOICE_GOVERNANCE_SETUP_REQUIRED","Install the approved Build 4 invoice revision prerequisite before editing invoices.",503);
  if(governed){
    if(Object.hasOwn(patch,"totalAmount")&&!Object.hasOwn(patch,"total"))patch={...patch,total:Number(patch.totalAmount)};
    const total=Object.hasOwn(patch,"total")?Number(patch.total):Number(existing.total);
    const balance=Object.hasOwn(patch,"total")?(await pool.query("SELECT ($1::numeric-$2::numeric)::text due",[String(total),String(existing.paidAmount??0)])).rows[0].due:existing.dueAmount;
    if(Object.hasOwn(patch,"dueAmount")&&Number(patch.dueAmount)!==Number(balance))throw new ApStructuredError("INVOICE_PAYMENT_COMMAND_REQUIRED","The remaining balance is calculated from the invoice total and recorded payments. Use the governed payment workflow.",409);
    patch={...patch,paidAmount:existing.paidAmount,dueAmount:Number(balance)};
  }

  const nextStatus = String(patch.status ?? existing.status ?? "DRAFT") as NonNullable<InsertInvoice["status"]>;
  const allowsCommercialRelink = ["DRAFT", "PENDING_APPROVAL"].includes(String(existing.status ?? "").toUpperCase());
  const supplierIdPatched = Object.prototype.hasOwnProperty.call(patch, "supplierId");
  const purchaseOrderIdPatched = Object.prototype.hasOwnProperty.call(patch, "purchaseOrderId");
  const commercialRelinkRequested = supplierIdPatched || purchaseOrderIdPatched;

  if (commercialRelinkRequested && !allowsCommercialRelink) {
    throw Object.assign(
      new Error("Supplier and purchase-order links can only be changed while the invoice is in draft or pending approval."),
      { code: "AP_INVOICE_COMMERCIAL_RELINK_LOCKED", status: 409 },
    );
  }

  const nextSupplierId = supplierIdPatched ? toNumber(patch.supplierId, 0) : toNumber(existing.supplierId, 0);
  if (!nextSupplierId) {
    throw Object.assign(new Error("Supplier is required"), { code: "AP_INVOICE_SUPPLIER_REQUIRED", status: 400 });
  }

  const supplier = await storage.getSupplier(nextSupplierId);
  if (!supplier) {
    throw Object.assign(new Error("Supplier does not exist"), { code: "AP_INVOICE_SUPPLIER_NOT_FOUND", status: 400 });
  }

  const supplierCommercialDefaults = await resolveSupplierCommercialDefaults(nextSupplierId, {
    transactionLabel: "updated AP invoices",
  });

  const nextPurchaseOrderId =
    purchaseOrderIdPatched
      ? patch.purchaseOrderId == null
        ? null
        : toNumber(patch.purchaseOrderId, 0)
      : existing.purchaseOrderId == null
        ? null
        : toNumber(existing.purchaseOrderId, 0);
  let purchaseOrder: Awaited<ReturnType<typeof storage.getPurchaseOrder>> | null = null;
  if (nextPurchaseOrderId) {
    purchaseOrder = (await storage.getPurchaseOrder(nextPurchaseOrderId)) ?? null;
    if (!purchaseOrder) {
      throw Object.assign(new Error("Purchase order does not exist"), {
        code: "AP_INVOICE_PURCHASE_ORDER_NOT_FOUND",
        status: 400,
      });
    }
    if (Number(purchaseOrder.supplierId) !== nextSupplierId) {
      throw Object.assign(new Error("Invoice supplier must match purchase order supplier"), {
        code: "AP_INVOICE_SUPPLIER_PO_MISMATCH",
        status: 409,
      });
    }
  }

  const nextInvoiceNumber =
    typeof patch.invoiceNumber === "string"
      ? patch.invoiceNumber.trim()
      : typeof existing.invoiceNumber === "string"
        ? existing.invoiceNumber.trim()
        : "";
  if (!nextInvoiceNumber) {
    throw Object.assign(new Error("Invoice number is required"), {
      code: "AP_INVOICE_NUMBER_REQUIRED",
      status: 400,
    });
  }

  if (
    nextSupplierId !== Number(existing.supplierId ?? 0) ||
    nextInvoiceNumber !== String(existing.invoiceNumber ?? "").trim()
  ) {
    if (
      await invoiceNumberExistsForSupplier({
        orgId: getActiveOrganizationId(),
        supplierId: nextSupplierId,
        invoiceNumber: nextInvoiceNumber,
        excludeInvoiceId: invoiceId,
      })
    ) {
      throw Object.assign(new Error("Duplicate supplier invoice number detected for this supplier."), {
        code: "AP_INVOICE_DUPLICATE_SUPPLIER_NUMBER",
        status: 409,
      });
    }
  }

  const issueDateProvided = Object.prototype.hasOwnProperty.call(patch, "issueDate");
  const dueDateProvided = Object.prototype.hasOwnProperty.call(patch, "dueDate");
  const nextIssueDate = issueDateProvided ? toDateOrUndefined(patch.issueDate) : toDateOrUndefined(existing.issueDate);
  const paymentTermsExplicit =
    Object.prototype.hasOwnProperty.call(patch, "paymentTermsId")
      ? patch.paymentTermsId == null
        ? null
        : toNumber(patch.paymentTermsId, 0)
      : undefined;
  const explicitCurrency =
    Object.prototype.hasOwnProperty.call(patch, "currencyCode")
      ? typeof patch.currencyCode === "string" && patch.currencyCode.trim()
        ? patch.currencyCode.trim().toUpperCase()
        : null
      : undefined;
  const poDefaults = purchaseOrder as { paymentTermsId?: number | null; currencyCode?: string | null } | null;
  const supplierDefaultCurrencyCode =
    supplierCommercialDefaults?.contractCurrencyCode ?? supplierCommercialDefaults?.supplierCurrencyCode ?? null;
  const shouldRedefaultCommercials =
    allowsCommercialRelink &&
    (commercialRelinkRequested || paymentTermsExplicit !== undefined || explicitCurrency !== undefined);
  const paymentTermsId =
    paymentTermsExplicit !== undefined
      ? paymentTermsExplicit
      : shouldRedefaultCommercials
        ? poDefaults?.paymentTermsId || supplierCommercialDefaults?.paymentTermsId || existing.paymentTermsId || null
        : existing.paymentTermsId || null;
  const currencyCode =
    explicitCurrency !== undefined
      ? explicitCurrency
      : shouldRedefaultCommercials
        ? poDefaults?.currencyCode || supplierDefaultCurrencyCode || existing.currencyCode || null
        : existing.currencyCode || null;
  const paymentTermNetDays = await getPaymentTermNetDays(paymentTermsId);
  const nextDueDate = dueDateProvided
    ? toDateOrUndefined(patch.dueDate)
    : shouldRedefaultCommercials || issueDateProvided
      ? addDays(nextIssueDate ?? new Date(), paymentTermNetDays ?? 30)
      : toDateOrUndefined(existing.dueDate);
  const updated = await storage.updateInvoice(invoiceId, {
    ...patch,
    supplierId: nextSupplierId,
    purchaseOrderId: nextPurchaseOrderId,
    invoiceNumber: nextInvoiceNumber,
    status: nextStatus,
    paymentTermsId,
    currencyCode,
    issueDate: nextIssueDate ?? undefined,
    dueDate: nextDueDate ?? undefined,
  },governed?{expectedRevision:revision,expectedStatus:existing.status}:undefined);

  if (updated) {
    await storage.createActivityLog({
      action: "AP_INVOICE_UPDATED",
      description: `Invoice ${updated.invoiceNumber} updated in AP workflow`,
      referenceType: "invoice",
      referenceId: updated.id,
      userId,
    }).catch(() => {});
  }

  return updated;
}

export async function deleteInvoiceRecord(invoiceId: number) {
  await requireDraftInvoice(getActiveOrganizationId(),invoiceId);
  const existing = await storage.getInvoice(invoiceId);
  if (!existing) return false;
  if (existing.status === "PAID" || existing.status === "PARTIALLY_PAID") {
    throw new Error("Cannot delete a paid invoice. Consider cancelling it instead.");
  }
  return storage.deleteInvoice(invoiceId,await governanceEnabled(getActiveOrganizationId(),"payment_risk")?{requireDraft:true}:undefined);
}

export async function updateInvoiceStatus(
  invoiceId: number,
  status: NonNullable<InsertInvoice["status"]>,
  userId: number,
  comment?: string,
  approvalLevel?: number,
) {
  const orgId = getActiveOrganizationId();
  const existing = await storage.getInvoice(invoiceId);
  if (!existing) return undefined;
  assertInvoiceTransition(String(existing.status), String(status));
  const updated = await storage.updateInvoice(invoiceId, { status });
  if (!updated) return undefined;

  await createApprovalHistoryEntry({
    organizationId: orgId,
    entityType: "invoice",
    entityId: invoiceId,
    action: String(status).toLowerCase(),
    performedBy: userId,
    previousStatus: existing.status,
    newStatus: status,
    comment,
    level: approvalLevel,
  }).catch(() => {});

  const prior = String(existing.status);
  const next = String(status);
  let auditAction: ApAuditAction = "AP_INVOICE_SUBMITTED";
  if (next === "APPROVED") auditAction = "AP_INVOICE_APPROVED";
  else if (next === "DISPUTED") auditAction = "AP_INVOICE_REJECTED";
  else if (prior === "PENDING_APPROVAL" && next === "DRAFT") auditAction = "AP_INVOICE_WITHDRAWN_FROM_APPROVAL";

  await writeApAuditLog({
    organizationId: orgId,
    actorUserId: userId,
    action: auditAction,
    entityType: "invoice",
    entityId: invoiceId,
    priorState: existing.status,
    nextState: status,
    reason: comment,
  }).catch(() => {});

  return updated;
}

export async function withdrawInvoiceFromApproval(
  invoiceId: number,
  userId: number,
  comment?: string,
) {
  const existing = await storage.getInvoice(invoiceId);
  if (!existing) return undefined;
  if (String(existing.status) !== "PENDING_APPROVAL") {
    throw new Error(`Invoice must be PENDING_APPROVAL before withdraw; current status is ${existing.status}.`);
  }
  return updateInvoiceStatus(invoiceId, "DRAFT", userId, comment);
}

export async function submitInvoiceForApproval(invoiceId: number, userId: number) {
  const orgId = getActiveOrganizationId();
  const invoice = await storage.getInvoice(invoiceId);
  if (!invoice) return undefined;
  if (!invoice.purchaseOrderId) {
    throw invoicePoLinkRequired(invoiceId);
  }
  assertInvoiceTransition(String(invoice.status), "PENDING_APPROVAL");
  let latestMatch = await getLatestMatchResult(invoiceId, orgId);
  if (!latestMatch) {
    await evaluateInvoiceMatch(invoiceId, DEFAULT_MATCH_ON_SUBMIT_APPROVAL, userId);
    latestMatch = await getLatestMatchResult(invoiceId, orgId);
  }
  if (!latestMatch) {
    throw new Error("Invoice must be matched before submission for approval.");
  }
  if (latestMatch.status === "EXCEPTION") {
    throw new Error("Invoice has unresolved matching exceptions and cannot be submitted.");
  }
  const updated = await storage.updateInvoice(invoiceId, { status: "PENDING_APPROVAL" });
  if (!updated) return undefined;

  await createApprovalHistoryEntry({
    organizationId: orgId,
    entityType: "invoice",
    entityId: invoiceId,
    action: "submitted",
    performedBy: userId,
    previousStatus: invoice.status,
    newStatus: "PENDING_APPROVAL",
  }).catch(() => {});

  await writeApAuditLog({
    organizationId: orgId,
    actorUserId: userId,
    action: "AP_INVOICE_SUBMITTED",
    entityType: "invoice",
    entityId: invoiceId,
    priorState: invoice.status,
    nextState: "PENDING_APPROVAL",
  }).catch(() => {});

  await emitNotificationToRoles(["manager", "admin"], {
    type: "ap_invoice_pending_approval",
    title: `Invoice ${invoice.invoiceNumber} ready for approval`,
    body: `Invoice ${invoice.invoiceNumber} is awaiting AP approval.`,
    entityType: "invoice",
    entityId: invoiceId,
  }).catch(() => {});

  return updated;
}

export async function approveInvoice(
  invoiceId: number,
  userId: number,
  comment?: string,
  context: ApprovalActionContext = { actorRole: "" },
) {
  const orgId = getActiveOrganizationId();
  if(await governanceEnabled(orgId,"procurement_savings"))return approveInvoiceWithSavingsProof(invoiceId,userId,{idempotencyKey:context.idempotencyKey,comment:comment??context.overrideReason},async(c,invoice)=>{
    const database=drizzle(c);
    await emitApDomainEvent({organizationId:orgId,aggregateType:"invoice",aggregateId:String(invoice.id),eventType:"ap_invoice.approved",payload:{invoiceId:invoice.id,invoiceNumber:invoice.invoiceNumber,supplierId:invoice.supplierId,amount:invoice.total,approvedBy:userId}},database);
    // Preserve the existing AP subledger hook on the same client; do not add a second ledger.
    await postInvoiceApprovedSubledger({organizationId:orgId,invoiceId:invoice.id,invoiceNumber:invoice.invoiceNumber,supplierId:invoice.supplierId??null,amount:toNumber(invoice.total,0),currency:invoice.currencyCode!},database);
  });
  const existing = await storage.getInvoice(invoiceId);
  if (!existing) return undefined;
  if (String(existing.status) !== "PENDING_APPROVAL") {
    throw new Error(`Invoice must be PENDING_APPROVAL before approval; current status is ${existing.status}.`);
  }
  if(await governanceEnabled(orgId,"payment_risk")&&Number(existing.createdBy)===userId){
    const {GovernanceError}=await import("../rbac/governance-context");
    throw new GovernanceError("INVOICE_SELF_APPROVAL_BLOCKED","The invoice creator cannot approve their own invoice. Administrator overrides do not bypass independent approval.",403);
  }
  assertNotSelfInvoiceApproval({
    actorUserId: userId,
    actorRole: context.actorRole,
    invoiceCreatedBy: existing.createdBy,
    overrideExplicit: context.overrideExplicit,
    overrideReason: context.overrideReason,
  });
  const workflowStep = await enforceApprovalPolicy({
    organizationId: orgId,
    entityType: "invoice",
    entityId: invoiceId,
    amount: toNumber(existing.total ?? 0),
    actorUserId: userId,
    actorRole: context.actorRole,
  });
  if (!workflowStep.isFinal) {
    await createApprovalHistoryEntry({
      organizationId: orgId,
      entityType: "invoice",
      entityId: invoiceId,
      level: workflowStep.level,
      action: "approved",
      performedBy: userId,
      previousStatus: existing.status,
      newStatus: existing.status,
      comment: comment ?? context.overrideReason,
    });
    return existing;
  }
  const updated = await updateInvoiceStatus(
    invoiceId,
    "APPROVED",
    userId,
    comment ?? context.overrideReason,
    workflowStep.level,
  );
  if (updated) {
    await emitApDomainEvent({
      organizationId: orgId,
      aggregateType: "invoice",
      aggregateId: String(updated.id),
      eventType: "ap_invoice.approved",
      payload: {
        invoiceId: updated.id,
        invoiceNumber: updated.invoiceNumber,
        supplierId: updated.supplierId,
        amount: updated.total,
        approvedBy: userId,
      },
    }).catch(() => {});
    await postInvoiceApprovedSubledger({
      organizationId: orgId,
      invoiceId: updated.id,
      invoiceNumber: updated.invoiceNumber,
      supplierId: updated.supplierId ?? null,
      amount: toNumber(updated.total, 0),
      currency: "ZAR",
    }).catch((error) => {
      console.warn("AP invoice subledger posting failed:", error);
    });
    await emitNotificationToRoles(["manager", "admin"], {
      type: "ap_invoice_approved",
      title: `Invoice ${updated.invoiceNumber} approved`,
      body: `Invoice ${updated.invoiceNumber} is now ready for payment batching.`,
      entityType: "invoice",
      entityId: invoiceId,
    }).catch(() => {});
  }
  return updated;
}

export async function rejectInvoice(
  invoiceId: number,
  userId: number,
  comment?: string,
  context: ApprovalActionContext = { actorRole: "" },
) {
  const orgId = getActiveOrganizationId();
  const existing = await storage.getInvoice(invoiceId);
  if (!existing) return undefined;
  if (String(existing.status) !== "PENDING_APPROVAL") {
    throw new Error(`Invoice must be PENDING_APPROVAL before rejection; current status is ${existing.status}.`);
  }
  const workflowStep = await enforceApprovalPolicy({
    organizationId: orgId,
    entityType: "invoice",
    entityId: invoiceId,
    amount: toNumber(existing.total ?? 0),
    actorUserId: userId,
    actorRole: context.actorRole,
  });
  return updateInvoiceStatus(
    invoiceId,
    "DISPUTED",
    userId,
    comment ?? context.overrideReason,
    workflowStep.level,
  );
}

export async function listApprovalQueue() {
  const orgId = getActiveOrganizationId();
  const [invoiceQueue, batchQueue] = await Promise.all([
    db
      .select()
      .from(invoices)
      .where(and(eq(invoices.organizationId, orgId), eq(invoices.status, "PENDING_APPROVAL")))
      .orderBy(desc(invoices.updatedAt)),
    db
      .select()
      .from(apPaymentBatches)
      .where(
        and(
          eq(apPaymentBatches.organizationId, orgId),
          eq(apPaymentBatches.status, "PENDING_APPROVAL"),
        ),
      )
      .orderBy(desc(apPaymentBatches.updatedAt)),
  ]);

  return { invoices: invoiceQueue, paymentBatches: batchQueue };
}

export async function listInvoiceItems(invoiceId: number) {
  return storage.getInvoiceItems(invoiceId);
}

export async function addInvoiceItemRecord(item: InsertInvoiceItem) {
  await requireDraftInvoice(getActiveOrganizationId(),item.invoiceId);
  const invoice = await storage.getInvoice(Number(item.invoiceId));
  if (!invoice) {
    throw new ApStructuredError("INVOICE_NOT_FOUND", "Invoice not found.", 404);
  }

  if (item.purchaseOrderItemId != null) {
    const [linkedLine] = await db
      .select({
        lineId: purchaseOrderItems.id,
        orderId: purchaseOrderItems.orderId,
      })
      .from(purchaseOrderItems)
      .innerJoin(purchaseOrders, eq(purchaseOrders.id, purchaseOrderItems.orderId))
      .where(
        and(
          eq(purchaseOrderItems.id, Number(item.purchaseOrderItemId)),
          eq(purchaseOrders.organizationId, getActiveOrganizationId()),
        ),
      )
      .limit(1);

    if (!linkedLine) {
      throw new ApStructuredError(
        "AP_PURCHASE_ORDER_LINE_NOT_FOUND",
        "The selected purchase-order line is not available in the active organization.",
        404,
        { hint: "Select a purchase-order line from this invoice's organization." },
      );
    }
    if (invoice.purchaseOrderId == null || Number(invoice.purchaseOrderId) !== Number(linkedLine.orderId)) {
      throw new ApStructuredError(
        "AP_INVOICE_PO_LINE_MISMATCH",
        "The selected purchase-order line does not belong to the invoice purchase order.",
        409,
        { hint: "Use a line from the purchase order linked to this invoice." },
      );
    }
  }

  if (item.itemId != null) {
    const [linkedItem] = await db
      .select({ id: inventoryItems.id })
      .from(inventoryItems)
      .where(
        and(
          eq(inventoryItems.id, Number(item.itemId)),
          eq(inventoryItems.organizationId, getActiveOrganizationId()),
        ),
      )
      .limit(1);
    if (!linkedItem) {
      throw new ApStructuredError(
        "AP_INVENTORY_ITEM_NOT_FOUND",
        "The selected item is not available in the active organization.",
        404,
        { hint: "Select an item from the active organization." },
      );
    }
  }
  return storage.addInvoiceItem(item);
}

export async function updateInvoiceItemRecord(itemId: number, patch: Partial<InsertInvoiceItem>) {
  await requireDraftInvoiceLine(getActiveOrganizationId(),itemId,patch.invoiceId);
  return storage.updateInvoiceItem(itemId, patch);
}

export async function deleteInvoiceItemRecord(itemId: number) {
  await requireDraftInvoiceLine(getActiveOrganizationId(),itemId);
  return storage.deleteInvoiceItem(itemId);
}

export async function listPayments(invoiceId?: number) {
  return invoiceId != null ? storage.getPaymentsByInvoiceId(invoiceId) : storage.getAllPayments();
}

export async function createPaymentRecord(payment: InsertPayment) {
  await requireGovernedPaymentWorkflow();
  return storage.createPayment(payment);
}

export async function updatePaymentRecord(id: number, patch: Partial<InsertPayment>) {
  await requireGovernedPaymentWorkflow();
  return storage.updatePayment(id, patch);
}

export async function deletePaymentRecord(id: number) {
  await requireGovernedPaymentWorkflow();
  return storage.deletePayment(id);
}

async function requireGovernedPaymentWorkflow(){
  if(await governanceEnabled(getActiveOrganizationId(),"payment_risk")){
    const {GovernanceError}=await import("../rbac/governance-context");
    throw new GovernanceError("PAYMENT_GOVERNED_BATCH_REQUIRED","Record payments through an independently approved, current-risk payment batch. Corrections require Finance review; no payment was changed.");
  }
}

export async function listCaptures(status?: string) {
  const orgId = getActiveOrganizationId();
  if (!status) {
    return db
      .select()
      .from(apInvoiceCaptures)
      .where(eq(apInvoiceCaptures.organizationId, orgId))
      .orderBy(desc(apInvoiceCaptures.updatedAt));
  }

  return db
    .select()
    .from(apInvoiceCaptures)
    .where(
      and(
        eq(apInvoiceCaptures.organizationId, orgId),
        eq(apInvoiceCaptures.status, status as any),
      ),
    )
    .orderBy(desc(apInvoiceCaptures.updatedAt));
}

export async function createCapture(input: InsertApInvoiceCapture, userId: number) {
  const orgId = getActiveOrganizationId();
  const supplierCommercialDefaults = await resolveSupplierCommercialDefaults(input.supplierId, {
    transactionLabel: "new AP captures",
  });
  const supplierDefaultCurrencyCode =
    supplierCommercialDefaults?.contractCurrencyCode ?? supplierCommercialDefaults?.supplierCurrencyCode ?? null;
  const captureCurrencyCode = normalizeCurrencyCode(input.currencyCode) ?? supplierDefaultCurrencyCode;
  const issueDate = input.issueDate ?? null;
  const paymentTermNetDays = await getPaymentTermNetDays(supplierCommercialDefaults?.paymentTermsId ?? null);
  const defaultDueDate = issueDate && paymentTermNetDays != null ? addDays(new Date(issueDate), paymentTermNetDays) : null;
  const duplicateCheckKey = buildDuplicateCheckKey({
    supplierId: input.supplierId ?? null,
    invoiceNumber: input.invoiceNumber ?? null,
    totalAmount: input.totalAmount ?? null,
    issueDate: input.issueDate ?? null,
  });

  const duplicateInvoice =
    input.supplierId && input.invoiceNumber
      ? await db
          .select({ id: invoices.id })
          .from(invoices)
          .where(
            and(
              eq(invoices.organizationId, orgId),
              eq(invoices.supplierId, Number(input.supplierId)),
              eq(invoices.invoiceNumber, String(input.invoiceNumber)),
            ),
          )
      : [];

  const activeCaptureDupes =
    input.supplierId && input.invoiceNumber
      ? await db
          .select({ id: apInvoiceCaptures.id })
          .from(apInvoiceCaptures)
          .where(
            and(
              eq(apInvoiceCaptures.organizationId, orgId),
              eq(apInvoiceCaptures.supplierId, Number(input.supplierId)),
              eq(apInvoiceCaptures.invoiceNumber, String(input.invoiceNumber)),
              inArray(apInvoiceCaptures.status, ["STAGED", "REVIEW_REQUIRED", "READY_TO_PROMOTE"]),
            ),
          )
      : [];

  const nearDuplicateMatches =
    input.supplierId && input.issueDate
      ? await db
          .select({
            id: apInvoiceCaptures.id,
            issueDate: apInvoiceCaptures.issueDate,
            totalAmount: apInvoiceCaptures.totalAmount,
          })
          .from(apInvoiceCaptures)
          .where(
            and(
              eq(apInvoiceCaptures.organizationId, orgId),
              eq(apInvoiceCaptures.supplierId, Number(input.supplierId)),
              inArray(apInvoiceCaptures.status, ["STAGED", "REVIEW_REQUIRED", "READY_TO_PROMOTE", "PROMOTED"]),
            ),
          )
      : [];

  const warnings = [...(input.warnings ?? [])];
  let duplicateRiskScore = 0;
  if (duplicateInvoice.length > 0) {
    warnings.push("Potential duplicate invoice found in AP ledger.");
    duplicateRiskScore += 100;
  }
  if (activeCaptureDupes.length > 0) {
    warnings.push("Potential duplicate capture already exists in active capture queue.");
    duplicateRiskScore += 90;
  }
  for (const candidate of nearDuplicateMatches) {
    const issueA = normalizeDateOnly(toDateOrUndefined(input.issueDate));
    const issueB = normalizeDateOnly(toDateOrUndefined(candidate.issueDate));
    const dayDelta =
      Math.abs(new Date(`${issueA}T00:00:00.000Z`).getTime() - new Date(`${issueB}T00:00:00.000Z`).getTime()) /
      (24 * 60 * 60 * 1000);
    const amountDelta = Math.abs(toNumber(input.totalAmount, 0) - toNumber(candidate.totalAmount, 0));
    if (dayDelta <= 7 && amountDelta <= 1) {
      duplicateRiskScore = Math.max(duplicateRiskScore, 70);
    }
  }
  if (duplicateRiskScore >= 70) {
    warnings.push("Duplicate risk threshold exceeded; review required before promotion.");
  }

  const readyToPromote = Boolean(input.supplierId && input.invoiceNumber);
  const status =
    duplicateRiskScore >= 70 || !readyToPromote ? "REVIEW_REQUIRED" : input.status ?? "READY_TO_PROMOTE";

  const [created] = await db
    .insert(apInvoiceCaptures)
    .values({
      organizationId: orgId,
      source: input.source ?? "manual_upload",
      status,
      documentId: input.documentId ?? null,
      supplierId: input.supplierId ?? null,
      invoiceNumber: input.invoiceNumber ?? null,
      issueDate,
      dueDate: input.dueDate ?? defaultDueDate,
      currencyCode: captureCurrencyCode,
      subtotalAmount: toNumber(input.subtotalAmount, 0),
      taxAmount: toNumber(input.taxAmount, 0),
      totalAmount: toNumber(input.totalAmount, 0),
      confidenceScore: toNumber(input.confidenceScore, 0),
      duplicateCheckKey,
      extractedHeader: input.extractedHeader ?? {},
      extractedLines: input.extractedLines ?? [],
      warnings,
      reviewerNotes: input.reviewerNotes ?? null,
      promotedInvoiceId: null,
      createdBy: userId,
      reviewedBy: null,
    })
    .returning();

  await writeApAuditLog({
    organizationId: orgId,
    actorUserId: userId,
    action: "AP_CAPTURE_CREATED",
    entityType: "capture",
    entityId: created.id,
    nextState: created.status,
    extra: { duplicateRiskScore, warningCount: warnings.length },
  }).catch(() => {});

  return created;
}

export async function promoteCapture(
  captureId: number,
  userId: number,
  options?: { overrideReason?: string },
) {
  const orgId = getActiveOrganizationId();
  const [capture] = await db
    .select()
    .from(apInvoiceCaptures)
    .where(and(eq(apInvoiceCaptures.id, captureId), eq(apInvoiceCaptures.organizationId, orgId)));

  if (!capture) return undefined;
  if (capture.promotedInvoiceId) {
    return storage.getInvoice(capture.promotedInvoiceId);
  }
  if (!capture.supplierId) {
    throw new Error("Capture must be linked to a supplier before promotion.");
  }
  const duplicateLedgerRows = await db
    .select({ id: invoices.id })
    .from(invoices)
    .where(
      and(
        eq(invoices.organizationId, orgId),
        eq(invoices.supplierId, Number(capture.supplierId)),
        eq(invoices.invoiceNumber, String(capture.invoiceNumber ?? "")),
      ),
    );
  const activeCaptureRows = await db
    .select({ id: apInvoiceCaptures.id })
    .from(apInvoiceCaptures)
    .where(
      and(
        eq(apInvoiceCaptures.organizationId, orgId),
        eq(apInvoiceCaptures.supplierId, Number(capture.supplierId)),
        eq(apInvoiceCaptures.invoiceNumber, String(capture.invoiceNumber ?? "")),
        inArray(apInvoiceCaptures.status, ["STAGED", "REVIEW_REQUIRED", "READY_TO_PROMOTE", "PROMOTED"]),
      ),
    );
  const duplicateRiskScore = duplicateLedgerRows.length > 0 || activeCaptureRows.length > 1 ? 100 : 0;
  if (duplicateRiskScore >= 70 && !options?.overrideReason?.trim()) {
    throw new Error("Capture promotion blocked due to duplicate risk. Provide an explicit override reason.");
  }

  const extractedLines = Array.isArray(capture.extractedLines)
    ? capture.extractedLines
    : [];
  const items: InsertInvoiceItem[] = extractedLines
    .map((line) => ({
      invoiceId: 0,
      itemId: toNumber(line.itemId, 0),
      description: typeof line.description === "string" ? line.description : `Captured line`,
      quantity: toNumber(line.quantity, 0),
      unitPrice: toNumber(line.unitPrice, 0),
      taxRate: toNumber(line.taxRate, 0),
      taxAmount: toNumber(line.taxAmount, 0),
      totalPrice:
        toNumber(line.totalPrice, 0) ||
        toNumber(line.quantity, 0) * toNumber(line.unitPrice, 0) + toNumber(line.taxAmount, 0),
      glCode: typeof line.glCode === "string" ? line.glCode : null,
      costCenter: typeof line.costCenter === "string" ? line.costCenter : null,
      projectCode: typeof line.projectCode === "string" ? line.projectCode : null,
      taxCode: typeof line.taxCode === "string" ? line.taxCode : null,
    }))
    .filter((line) => line.itemId > 0 && line.quantity > 0);

  const created = await createInvoiceRecord(
    {
      supplierId: capture.supplierId,
      invoiceNumber: capture.invoiceNumber ?? undefined,
      issueDate: capture.issueDate ?? undefined,
      dueDate: capture.dueDate ?? undefined,
      currencyCode: capture.currencyCode ?? undefined,
      subtotal: capture.subtotalAmount ?? 0,
      tax: capture.taxAmount ?? 0,
      total: capture.totalAmount ?? 0,
      status: "DRAFT",
      notes: capture.reviewerNotes ?? undefined,
      items,
    },
    userId,
  );

  await db
    .update(apInvoiceCaptures)
    .set({
      status: "PROMOTED",
      promotedInvoiceId: created.id,
      reviewedBy: userId,
      reviewedAt: new Date(),
      updatedAt: new Date(),
    })
    .where(and(eq(apInvoiceCaptures.id, captureId), eq(apInvoiceCaptures.organizationId, orgId)));

  await writeApAuditLog({
    organizationId: orgId,
    actorUserId: userId,
    action: "AP_CAPTURE_PROMOTED",
    entityType: "capture",
    entityId: captureId,
    priorState: capture.status,
    nextState: "PROMOTED",
    reason: options?.overrideReason ?? null,
    extra: { promotedInvoiceId: created.id, duplicateRiskScore },
  }).catch(() => {});

  return created;
}

export async function listReceipts() {
  return db
    .select()
    .from(apReceipts)
    .where(eq(apReceipts.organizationId, getActiveOrganizationId()))
    .orderBy(desc(apReceipts.receivedDate));
}

export async function createReceiptRecord(
  receipt: InsertApReceipt,
  items: InsertApReceiptItem[],
  userId: number,
  options: { warehouseId?: number | null; warehouseLocation?: string | null; idempotencyKey?: string } = {},
) {
  const orgId = getActiveOrganizationId();
  const po = await storage.getPurchaseOrder(Number(receipt.purchaseOrderId));
  if (!po || Number(po.organizationId) !== orgId) throw new Error("po_not_found");
  if (receipt.supplierId != null && Number(receipt.supplierId) !== Number(po.supplierId)) throw new Error("RECEIPT_SUPPLIER_MISMATCH");
  if (!options.warehouseId) throw new Error("RECEIPT_WAREHOUSE_REQUIRED");
  if (!options.idempotencyKey) throw new Error("RECEIPT_IDEMPOTENCY_REQUIRED");
  if (receipt.status && receipt.status !== "POSTED") throw new Error("RECEIPT_POSTED_COMMAND_REQUIRED");
  const lines = await storage.getPurchaseOrderItems(po.id);
  const inputs = [];
  for (const entry of items) {
    const matches = lines.filter(line => entry.purchaseOrderItemId != null
      ? Number(line.id) === Number(entry.purchaseOrderItemId)
      : Number(line.itemId) === Number(entry.itemId));
    const line = matches.length === 1 ? matches[0] : undefined;
    if (!line || Number(line.itemId) !== Number(entry.itemId)) throw new Error("RECEIPT_AMBIGUOUS_OR_UNKNOWN_LINE");
    const quantity = Number(entry.quantity);
    const accepted = entry.acceptedQuantity == null ? quantity : Number(entry.acceptedQuantity);
    if (Number(entry.rejectedQuantity ?? 0) !== 0 || accepted !== quantity) throw new Error("RECEIPT_DISCREPANCY_REVIEW_REQUIRED");
    const item = await storage.getInventoryItem(Number(entry.itemId));
    if (!item || Number(item.organizationId) !== orgId) throw new Error("RECEIPT_ITEM_NOT_FOUND");
    inputs.push({sku:item.sku,purchaseOrderItemId:Number(line.id),qty_received_now:quantity});
  }
  const {postGoodsReceipt} = await import("../inventory/goods-receipt-service");
  const result = await postGoodsReceipt(orgId,userId,{
    orderId:po.id,warehouseId:options.warehouseId,key:options.idempotencyKey,
    lines:inputs,location:options.warehouseLocation??null,
    receivedAt:receipt.receivedDate??undefined,grnNumber:receipt.receiptNumber??null,
    notes:receipt.notes??undefined,
  });
  const [created] = await db.select().from(apReceipts).where(and(eq(apReceipts.organizationId,orgId),eq(apReceipts.id,result.receiptId))).limit(1);
  return created;
}

/** Idempotent AP receipt for operational PO receive (does not double-update PO line quantities). */
export async function syncOperationalReceiveToApReceipt(params: {
  purchaseOrderId: number;
  receiptLines: Array<{ purchaseOrderItemId: number; itemId: number; acceptedQty: number }>;
  receivedByUserId?: number | null;
}): Promise<{ receiptId: number | null; idempotent: boolean }> {
  if (params.receiptLines.length === 0) {
    return { receiptId: null, idempotent: false };
  }
  const orgId = getActiveOrganizationId();
  const payload = [...params.receiptLines]
    .map((r) => ({ id: r.purchaseOrderItemId, i: r.itemId, q: r.acceptedQty }))
    .sort((a, b) => a.id - b.id || a.i - b.i || a.q - b.q);
  const hash = createHash("sha256").update(JSON.stringify(payload)).digest("hex").slice(0, 24);
  const receiptNumber = `OP-${params.purchaseOrderId}-${hash}`;

  const [existing] = await db
    .select()
    .from(apReceipts)
    .where(and(eq(apReceipts.organizationId, orgId), eq(apReceipts.receiptNumber, receiptNumber)))
    .limit(1);

  let receiptId = existing?.id ?? null;
  const idempotent = Boolean(existing);

  if (!existing) {
    const po = await storage.getPurchaseOrder(params.purchaseOrderId);
    if (!po || Number(po.organizationId) !== orgId) {
      return { receiptId: null, idempotent: false };
    }
    receiptId = await db.transaction(async (tx) => {
      const [rec] = await tx
        .insert(apReceipts)
        .values({
          organizationId: orgId,
          receiptNumber,
          purchaseOrderId: params.purchaseOrderId,
          supplierId: po.supplierId ?? null,
          status: "POSTED",
          receivedDate: new Date(),
          receivedBy: params.receivedByUserId ?? null,
          notes: "Synced from operational PO receive",
        })
        .returning();
      for (const line of params.receiptLines) {
        await tx.insert(apReceiptItems).values({
          receiptId: rec.id,
          purchaseOrderItemId: line.purchaseOrderItemId,
          itemId: line.itemId,
          quantity: line.acceptedQty,
          acceptedQuantity: line.acceptedQty,
          rejectedQuantity: 0,
        });
      }
      return rec.id;
    });
  }

  const matchUserId =
    params.receivedByUserId != null && Number.isFinite(Number(params.receivedByUserId))
      ? Number(params.receivedByUserId)
      : 1;
  const linkedInvoices = await db
    .select({ id: invoices.id })
    .from(invoices)
    .where(and(eq(invoices.organizationId, orgId), eq(invoices.purchaseOrderId, params.purchaseOrderId)));
  for (const inv of linkedInvoices) {
    try {
      await evaluateInvoiceMatch(inv.id, DEFAULT_MATCH_ON_SUBMIT_APPROVAL, matchUserId);
    } catch {
      /* non-fatal */
    }
  }

  return { receiptId, idempotent };
}

export async function evaluateInvoiceMatch(
  invoiceId: number,
  options: MatchOptions,
  userId: number,
) {
  const orgId = getActiveOrganizationId();
  const invoice = await storage.getInvoice(invoiceId);
  if (!invoice) return undefined;
  if (!invoice.purchaseOrderId) {
    throw invoicePoLinkRequired(invoiceId);
  }

  const po = await storage.getPurchaseOrder(invoice.purchaseOrderId);
  if (!po) {
    throw new Error("Linked purchase order not found");
  }

  const [poItems, invItems, receiptRows] = await Promise.all([
    storage.getPurchaseOrderItems(po.id),
    storage.getInvoiceItems(invoiceId),
    db
      .select()
      .from(apReceipts)
      .where(
        and(
          eq(apReceipts.organizationId, orgId),
          eq(apReceipts.purchaseOrderId, po.id),
          eq(apReceipts.status, "POSTED"),
        ),
      ),
  ]);

  const receiptIds = receiptRows.map((row) => row.id);
  const receiptLineRows =
    receiptIds.length > 0
      ? await db.select().from(apReceiptItems).where(and(inArray(apReceiptItems.receiptId, receiptIds), sql`NOT EXISTS (
          SELECT 1 FROM receipt_inspection_evidence ie
          WHERE ie.organization_id=${orgId} AND ie.receipt_item_id=${apReceiptItems.id}
          AND NOT EXISTS (SELECT 1 FROM inventory_safety_releases sr WHERE sr.hold_id=ie.hold_id)
        )`))
      : [];
  const receivedByPoLine = receiptEvidenceByPoLine(poItems, receiptLineRows, receiptRows.length === 0);

  const priceTolerancePct = clampPct(options.priceTolerancePct);
  const quantityTolerancePct = clampPct(options.quantityTolerancePct);
  const taxTolerancePct = clampPct(options.taxTolerancePct);

  const mismatches: Array<Record<string, unknown>> = [];
  let matchedLineCount = 0;

  for (const invItem of invItems) {
    const poItem = invItem.purchaseOrderItemId != null
      ? poItems.find((candidate) => Number(candidate.id) === Number(invItem.purchaseOrderItemId))
      : poItems.filter((candidate) => candidate.itemId != null && candidate.itemId === invItem.itemId).length === 1
        ? poItems.find((candidate) => candidate.itemId != null && candidate.itemId === invItem.itemId)
        : undefined;
    const lineKey = invItem.purchaseOrderItemId != null ? `po-line:${invItem.purchaseOrderItemId}` : `item:${invItem.itemId}`;
    if (!poItem) {
      mismatches.push({
        code: "MISSING_PO_LINE",
        itemId: invItem.itemId,
        purchaseOrderItemId: invItem.purchaseOrderItemId,
        lineKey,
        message: "Item not found on purchase order",
        severity: "high",
      });
      continue;
    }

    const poUnitPrice = toNumber(poItem.unitPrice, 0);
    const invoiceUnitPrice = toNumber(invItem.unitPrice, 0);
    const priceDeltaPct =
      poUnitPrice <= 0 ? 0 : (Math.abs(invoiceUnitPrice - poUnitPrice) / poUnitPrice) * 100;
    if (priceDeltaPct > priceTolerancePct) {
      mismatches.push({
        code: "PRICE_MISMATCH",
        itemId: invItem.itemId,
        purchaseOrderItemId: invItem.purchaseOrderItemId,
        lineKey,
        message: `Invoice unit price ${invoiceUnitPrice} differs from PO ${poUnitPrice}`,
        deltaPct: Number(priceDeltaPct.toFixed(2)),
        severity: "high",
      });
    }

    const receivedQty = receivedByPoLine.get(poItem.id) ?? 0;
    const invoicedQty = toNumber(invItem.quantity, 0);
    const maxQty = receivedQty * (1 + quantityTolerancePct / 100);
    if (invoicedQty > maxQty) {
      mismatches.push({
        code: "QTY_MISMATCH",
        itemId: invItem.itemId,
        purchaseOrderItemId: invItem.purchaseOrderItemId,
        lineKey,
        message: `Invoice quantity ${invoicedQty} exceeds received quantity ${receivedQty}`,
        expectedMax: maxQty,
        severity: "high",
      });
    }

    const invoiceTaxRate = toNumber(invItem.taxRate, 0);
    if (invoiceTaxRate > taxTolerancePct && taxTolerancePct === 0 && toNumber(invItem.taxAmount, 0) > 0) {
      mismatches.push({
        code: "TAX_REVIEW_REQUIRED",
        itemId: invItem.itemId,
        purchaseOrderItemId: invItem.purchaseOrderItemId,
        lineKey,
        message: `Invoice line has tax amount ${toNumber(invItem.taxAmount, 0)} and requires AP review`,
        severity: "medium",
      });
    }

    const hasMismatchForLine = mismatches.some((entry) => entry.lineKey === lineKey);
    if (!hasMismatchForLine) {
      matchedLineCount += 1;
    }
  }

  await db
    .delete(apInvoiceMatchResults)
    .where(
      and(
        eq(apInvoiceMatchResults.organizationId, orgId),
        eq(apInvoiceMatchResults.invoiceId, invoiceId),
      ),
    );

  const status =
    mismatches.length === 0
      ? priceTolerancePct > 0 || quantityTolerancePct > 0
        ? "MATCHED_WITH_TOLERANCE"
        : "MATCHED"
      : "EXCEPTION";
  const [created] = await db
    .insert(apInvoiceMatchResults)
    .values({
      organizationId: orgId,
      invoiceId,
      purchaseOrderId: po.id,
      status,
      matchType: receiptRows.length > 0 ? "three_way" : "po_only",
      priceTolerancePct,
      quantityTolerancePct,
      taxTolerancePct,
      matchedLineCount,
      mismatchCount: mismatches.length,
      mismatchSummary: mismatches,
      reviewedBy: userId,
      reviewedAt: new Date(),
    })
    .returning();

  await storage.createActivityLog({
    action: mismatches.length === 0 ? "AP_INVOICE_MATCH_PASSED" : "AP_INVOICE_MATCH_FAILED",
    description: `Invoice ${invoice.invoiceNumber} match status: ${status}`,
    referenceType: "invoice",
    referenceId: invoiceId,
    userId,
  }).catch(() => {});

  await writeApAuditLog({
    organizationId: orgId,
    actorUserId: userId,
    action: "AP_INVOICE_MATCHED",
    entityType: "match_result",
    entityId: created.id,
    priorState: null,
    nextState: created.status,
    extra: {
      invoiceId,
      recommendedNextState: mismatches.length === 0 ? "PENDING_APPROVAL" : "DISPUTED",
      mismatchCodes: mismatches.map((entry) => entry.code),
    },
  }).catch(() => {});

  return {
    invoiceId,
    purchaseOrderId: po.id,
    matched: mismatches.length === 0,
    status: invoice.status,
    recommendedNextState: mismatches.length === 0 ? "PENDING_APPROVAL" : "DISPUTED",
    matchResult: created,
    mismatches,
  };
}

export async function listExceptions() {
  const orgId = getActiveOrganizationId();
  const [captureRows, matchRows, disputedInvoices] = await Promise.all([
    db
      .select()
      .from(apInvoiceCaptures)
      .where(
        and(
          eq(apInvoiceCaptures.organizationId, orgId),
          eq(apInvoiceCaptures.status, "REVIEW_REQUIRED"),
        ),
      )
      .orderBy(desc(apInvoiceCaptures.updatedAt)),
    db
      .select()
      .from(apInvoiceMatchResults)
      .where(
        and(
          eq(apInvoiceMatchResults.organizationId, orgId),
          eq(apInvoiceMatchResults.status, "EXCEPTION"),
        ),
      )
      .orderBy(desc(apInvoiceMatchResults.updatedAt)),
    db
      .select()
      .from(invoices)
      .where(and(eq(invoices.organizationId, orgId), eq(invoices.status, "DISPUTED")))
      .orderBy(desc(invoices.updatedAt)),
  ]);

  return {
    captureExceptions: captureRows,
    matchExceptions: matchRows,
    disputedInvoices,
  };
}

export async function getOverview() {
  const orgId = getActiveOrganizationId();
  const [allInvoices, captures, exceptionMatches, batches] = await Promise.all([
    db.select().from(invoices).where(eq(invoices.organizationId, orgId)),
    db.select().from(apInvoiceCaptures).where(eq(apInvoiceCaptures.organizationId, orgId)),
    db
      .select()
      .from(apInvoiceMatchResults)
      .where(
        and(
          eq(apInvoiceMatchResults.organizationId, orgId),
          eq(apInvoiceMatchResults.status, "EXCEPTION"),
        ),
      ),
    db.select().from(apPaymentBatches).where(eq(apPaymentBatches.organizationId, orgId)),
  ]);

  return {
    invoiceCount: allInvoices.length,
    pendingApprovalCount: allInvoices.filter((row) => row.status === "PENDING_APPROVAL").length,
    approvedCount: allInvoices.filter((row) => row.status === "APPROVED").length,
    disputedCount: allInvoices.filter((row) => row.status === "DISPUTED").length,
    overdueCount: allInvoices.filter((row) => row.status === "OVERDUE").length,
    captureReviewCount: captures.filter((row) => row.status === "REVIEW_REQUIRED").length,
    readyToPromoteCount: captures.filter((row) => row.status === "READY_TO_PROMOTE").length,
    exceptionCount: exceptionMatches.length,
    paymentBatchCount: batches.length,
    pendingPaymentBatchCount: batches.filter((row) => row.status === "PENDING_APPROVAL").length,
    outstandingAmount: null,
    outstandingBasis: "Deprecated mixed-currency total. Use the shared approved AP balance report.",
  };
}

export async function createPaymentBatchRecord(
  input: InsertApPaymentBatch & { invoiceIds?: number[];idempotencyKey?:string },
  userId: number,
) {
  const orgId = getActiveOrganizationId();
  if(await governanceEnabled(orgId,"payment_risk"))return createGovernedPaymentBatch(input,userId,input.idempotencyKey??"");
  const invoiceIds = Array.isArray(input.invoiceIds)
    ? Array.from(new Set(input.invoiceIds.map((id) => Number(id)).filter((id) => id > 0)))
    : [];
  if (invoiceIds.length === 0) {
    throw new Error("Select at least one approved invoice for the batch.");
  }

  const blockedInvoices = await db
    .select({ invoiceId: apPaymentBatchItems.invoiceId })
    .from(apPaymentBatchItems)
    .innerJoin(apPaymentBatches, eq(apPaymentBatches.id, apPaymentBatchItems.batchId))
    .where(
      and(
        eq(apPaymentBatches.organizationId, orgId),
        inArray(apPaymentBatches.status, ["DRAFT", "PENDING_APPROVAL", "APPROVED"]),
        inArray(apPaymentBatchItems.invoiceId, invoiceIds),
      ),
    );
  if (blockedInvoices.length > 0) {
    throw new Error("One or more invoices are already attached to an active unreleased payment batch.");
  }

  const invoiceRows = await Promise.all(invoiceIds.map((id) => storage.getInvoice(id)));
  const eligibleInvoices = invoiceRows.filter(
    (row): row is NonNullable<(typeof invoiceRows)[number]> => {
      if (!row) return false;
      return (
        ["APPROVED", "PARTIALLY_PAID", "OVERDUE"].includes(String(row.status)) &&
        toNumber(row.dueAmount ?? row.total, 0) > 0
      );
    },
  );

  if (eligibleInvoices.length === 0) {
    throw new Error("No eligible invoices were selected for payment batching.");
  }

  for (const invoice of eligibleInvoices) {
    if (!invoice.purchaseOrderId) continue;
    const latestMatch = await getLatestMatchResult(invoice.id, orgId);
    if (!latestMatch) {
      throw new Error(`Invoice ${invoice.invoiceNumber} must be matched before payment batching.`);
    }
    if (latestMatch.status === "EXCEPTION") {
      throw new Error(`Invoice ${invoice.invoiceNumber} has unresolved matching exceptions and cannot be paid.`);
    }
  }

  return db.transaction(async (tx) => {
    const totalAmount = eligibleInvoices.reduce(
      (sum, row) => sum + toNumber(row.dueAmount ?? row.total, 0),
      0,
    );
    const [batch] = await tx
      .insert(apPaymentBatches)
      .values({
        organizationId: orgId,
        batchNumber: input.batchNumber?.trim() || `APB-${Date.now().toString().slice(-8)}`,
        status: input.status ?? "PENDING_APPROVAL",
        scheduledDate: input.scheduledDate ?? null,
        totalAmount,
        paymentMethod:
          input.paymentMethod && paymentMethodEnum.enumValues.includes(input.paymentMethod)
            ? input.paymentMethod
            : "BANK_TRANSFER",
        exportMetadata: input.exportMetadata ?? {},
        notes: input.notes ?? null,
        createdBy: userId,
      })
      .returning();
    assertPaymentBatchTransition("DRAFT", batch.status);

    for (const invoice of eligibleInvoices) {
      await tx.insert(apPaymentBatchItems).values({
        batchId: batch.id,
        invoiceId: invoice.id,
        amount: toNumber(invoice.dueAmount ?? invoice.total, 0),
        status: "PENDING",
      });
    }

    await createApprovalHistoryEntry({
      organizationId: orgId,
      entityType: "payment_batch",
      entityId: batch.id,
      action: "submitted",
      performedBy: userId,
      newStatus: batch.status,
    }).catch(() => {});

    await writeApAuditLog({
      organizationId: orgId,
      actorUserId: userId,
      action: "AP_PAYMENT_BATCH_CREATED",
      entityType: "payment_batch",
      entityId: batch.id,
      nextState: batch.status,
      extra: { invoiceCount: eligibleInvoices.length, totalAmount },
    }).catch(() => {});

    return batch;
  });
}

export async function listPaymentBatches() {
  const orgId = getActiveOrganizationId();
  const batches = await db
    .select()
    .from(apPaymentBatches)
    .where(eq(apPaymentBatches.organizationId, orgId))
    .orderBy(desc(apPaymentBatches.createdAt));

  const result = [];
  for (const batch of batches) {
    const items = await db.select().from(apPaymentBatchItems).where(eq(apPaymentBatchItems.batchId, batch.id));
    result.push({ ...batch, items });
  }
  return result;
}

export async function approvePaymentBatch(
  batchId: number,
  userId: number,
  comment?: string,
  context: ApprovalActionContext = { actorRole: "" },
) {
  const orgId = getActiveOrganizationId();
  if(await governanceEnabled(orgId,"payment_risk"))return governedPaymentAction(batchId,userId,"approve",{...context,comment});
  const [existing] = await db
    .select()
    .from(apPaymentBatches)
    .where(and(eq(apPaymentBatches.id, batchId), eq(apPaymentBatches.organizationId, orgId)));
  if (!existing) return undefined;
  assertPaymentBatchTransition(String(existing.status), "APPROVED");
  assertNotSelfBatchApproval({
    actorUserId: userId,
    actorRole: context.actorRole,
    batchCreatedBy: existing.createdBy,
    overrideExplicit: context.overrideExplicit,
    overrideReason: context.overrideReason,
  });
  const workflowStep = await enforceApprovalPolicy({
    organizationId: orgId,
    entityType: "payment_batch",
    entityId: batchId,
    amount: toNumber(existing.totalAmount, 0),
    actorUserId: userId,
    actorRole: context.actorRole,
  });

  if (!workflowStep.isFinal) {
    await createApprovalHistoryEntry({
      organizationId: orgId,
      entityType: "payment_batch",
      entityId: batchId,
      level: workflowStep.level,
      action: "approved",
      performedBy: userId,
      previousStatus: existing.status,
      newStatus: existing.status,
      comment: comment ?? context.overrideReason,
    });
    return existing;
  }

  const [updated] = await db
    .update(apPaymentBatches)
    .set({
      status: "APPROVED",
      approvedAt: new Date(),
      approvedBy: userId,
      updatedAt: new Date(),
    })
    .where(and(eq(apPaymentBatches.id, batchId), eq(apPaymentBatches.organizationId, orgId)))
    .returning();

  await createApprovalHistoryEntry({
    organizationId: orgId,
    entityType: "payment_batch",
    entityId: batchId,
    action: "approved",
    performedBy: userId,
    previousStatus: existing.status,
    newStatus: "APPROVED",
    comment: comment ?? context.overrideReason,
    level: workflowStep.level,
  }).catch(() => {});

  await writeApAuditLog({
    organizationId: orgId,
    actorUserId: userId,
    action: "AP_PAYMENT_BATCH_APPROVED",
    entityType: "payment_batch",
    entityId: batchId,
    priorState: existing.status,
    nextState: "APPROVED",
    reason: comment ?? context.overrideReason,
  }).catch(() => {});

  return updated;
}

export async function releasePaymentBatch(
  batchId: number,
  userId: number,
  context: ApprovalActionContext = { actorRole: "" },
) {
  const orgId = getActiveOrganizationId();
  if(await governanceEnabled(orgId,"payment_risk"))return governedPaymentAction(batchId,userId,"release",context);
  return db.transaction(async (tx) => {
    await tx.execute(sql`SELECT set_config('app.ap_reporting_actor',${String(userId)},true)`);
    await tx.execute(
      sql`SELECT id FROM ap_payment_batches WHERE id = ${batchId} AND organization_id = ${orgId} FOR UPDATE`,
    );
    const [batch] = await tx
      .select()
      .from(apPaymentBatches)
      .where(and(eq(apPaymentBatches.id, batchId), eq(apPaymentBatches.organizationId, orgId)));
    if (!batch) return undefined;
    if (batch.status === "RELEASED") {
      return batch;
    }
    assertPaymentBatchTransition(String(batch.status), "RELEASED");
    assertNotSelfBatchApproval({
      actorUserId: userId,
      actorRole: context.actorRole,
      batchCreatedBy: batch.createdBy,
      overrideExplicit: context.overrideExplicit,
      overrideReason: context.overrideReason,
    });

    const items = await tx
      .select()
      .from(apPaymentBatchItems)
      .where(eq(apPaymentBatchItems.batchId, batchId));
    const unreleasedItems = items.filter((item) => !item.paymentId);
    const invoiceRows =
      unreleasedItems.length > 0
        ? await tx
            .select()
            .from(invoices)
            .where(
              and(
                eq(invoices.organizationId, orgId),
                inArray(
                  invoices.id,
                  unreleasedItems.map((item) => Number(item.invoiceId)),
                ),
              ),
            )
        : [];
    const invoiceById = new Map(invoiceRows.map((row) => [Number(row.id), row]));
    const historyRows =
      unreleasedItems.length > 0
        ? await tx
            .select()
            .from(approvalHistory)
            .where(
              and(
                eq(approvalHistory.organizationId, orgId),
                eq(approvalHistory.entityType, "invoice"),
                eq(approvalHistory.action, "approved"),
                inArray(
                  approvalHistory.entityId,
                  unreleasedItems.map((item) => Number(item.invoiceId)),
                ),
              ),
            )
        : [];
    assertBatchReleaseApproverSeparation({
      actorUserId: userId,
      actorRole: context.actorRole,
      approvedByIds: historyRows.map((row) => Number(row.performedBy)),
      overrideExplicit: context.overrideExplicit,
      overrideReason: context.overrideReason,
    });

    for (const item of unreleasedItems) {
      const invoice = invoiceById.get(Number(item.invoiceId));
      if (!invoice) throw new Error(`Invoice ${item.invoiceId} no longer exists in active organization.`);
      if (!["APPROVED", "PARTIALLY_PAID", "OVERDUE"].includes(String(invoice.status))) {
        throw new Error(`Invoice ${invoice.invoiceNumber} is no longer payable.`);
      }
      const remainingDue = toNumber(invoice.dueAmount ?? invoice.total, 0);
      const paymentAmount = toNumber(item.amount, 0);
      if (remainingDue <= 0) {
        throw new Error(`Invoice ${invoice.invoiceNumber} has no due balance remaining.`);
      }
      if (paymentAmount > remainingDue) {
        throw new Error(`Payment amount for invoice ${invoice.invoiceNumber} exceeds remaining due.`);
      }

      const [payment] = await tx
        .insert(payments)
        .values({
          invoiceId: Number(item.invoiceId),
          amount: paymentAmount,
          method: batch.paymentMethod as Payment["method"],
          receivedBy: userId,
          notes: `Released via AP payment batch ${batch.batchNumber}`,
          transactionReference: null,
          paymentDate: new Date(),
        })
        .returning();

      const nextPaid = toNumber(invoice.paidAmount, 0) + paymentAmount;
      const nextDue = Math.max(toNumber(invoice.total, 0) - nextPaid, 0);
      const nextInvoiceStatus = nextDue <= 0 ? "PAID" : nextPaid > 0 ? "PARTIALLY_PAID" : invoice.status;
      await tx
        .update(invoices)
        .set({
          paidAmount: nextPaid,
          dueAmount: nextDue,
          status: nextInvoiceStatus as any,
          paidDate: nextDue <= 0 ? new Date() : invoice.paidDate,
          updatedAt: new Date(),
        })
        .where(and(eq(invoices.id, Number(item.invoiceId)), eq(invoices.organizationId, orgId)));

      await tx
        .update(apPaymentBatchItems)
        .set({
          paymentId: payment.id,
          status: "RELEASED",
          updatedAt: new Date(),
        })
        .where(eq(apPaymentBatchItems.id, item.id));
    }

    const [updated] = await tx
      .update(apPaymentBatches)
      .set({
        status: "RELEASED",
        releasedAt: new Date(),
        releasedBy: userId,
        updatedAt: new Date(),
      })
      .where(and(eq(apPaymentBatches.id, batchId), eq(apPaymentBatches.organizationId, orgId)))
      .returning();

    await createApprovalHistoryEntry({
      organizationId: orgId,
      entityType: "payment_batch",
      entityId: batchId,
      action: "released",
      performedBy: userId,
      previousStatus: batch.status,
      newStatus: "RELEASED",
      comment: context.comment ?? context.overrideReason ?? null,
    }).catch(() => {});

    await writeApAuditLog({
      organizationId: orgId,
      actorUserId: userId,
      action: "AP_PAYMENT_BATCH_RELEASED",
      entityType: "payment_batch",
      entityId: batchId,
      priorState: batch.status,
      nextState: "RELEASED",
      reason: context.comment ?? context.overrideReason ?? null,
      extra: { releasedItemCount: unreleasedItems.length },
    }).catch(() => {});

    return updated;
  });
}

export async function previewInvoiceApprovers(invoiceId: number) {
  const invoice = await storage.getInvoice(invoiceId);
  if (!invoice) return undefined;
  return getApprovalSuggestions("invoice", toNumber(invoice.total ?? 0));
}
