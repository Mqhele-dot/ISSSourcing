import { z } from "zod";

const id = z.number().int().positive().max(2147483647);
const decimal = z.string().regex(/^(?:0|[1-9]\d{0,19})(?:\.\d{1,8})?$/);
const line = z.object({
  invoiceLineId: id,
  unitId: id,
  quantity: decimal.refine(value => /[1-9]/.test(value)),
  unitPrice: decimal,
  discountAmount: decimal,
  netAmount: decimal,
  taxAmount: decimal,
}).strict();

export const savingsInvoiceFactsInput = z.object({
  expectedRevision: id,
  documentId: id,
  documentVersion: id,
  currencyCode: z.string().regex(/^[A-Z]{3}$/),
  grossBeforeDiscount: decimal,
  discountAmount: decimal,
  taxAmount: decimal,
  payableAmount: decimal,
  lines: z.array(line).min(1).max(10000),
}).strict();

export type SavingsInvoiceFacts = z.infer<typeof savingsInvoiceFactsInput>;
