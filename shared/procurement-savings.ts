import {z} from "zod";
const id=z.number().int().positive().max(2147483647);
const day=z.string().regex(/^\d{4}-\d{2}-\d{2}$/).refine(v=>!v.startsWith("0000")&&Number.isFinite(Date.parse(v))&&new Date(v+"T00:00:00Z").toISOString().slice(0,10)===v);
export const savingsBaselineConfig=z.object({
 supplierId:id,itemId:id,unitOfMeasureId:id,documentId:id,
 unitPrice:z.string().regex(/^(?:0|[1-9]\d{0,19})(?:\.\d{1,8})?$/).refine(v=>/[1-9]/.test(v),"Use a positive exact decimal unit price"),
 currencyCode:z.string().regex(/^[A-Z]{3}$/),taxBasis:z.literal("unit_net").default("unit_net"),effectiveFrom:day,expiresOn:day,
 rationale:z.string().trim().min(10).max(2000),
}).strict().refine(v=>v.effectiveFrom<v.expiresOn,"Expiry is exclusive and must follow the effective date");
export type SavingsBaselineConfig=z.infer<typeof savingsBaselineConfig>;
export const savingsBaselineProposal=z.object({code:z.string().trim().min(2).max(80),name:z.string().trim().min(2).max(200),
 config:savingsBaselineConfig,policyId:id.optional(),expectedVersion:z.number().int().nonnegative().optional(),reason:z.string().trim().min(10).max(2000),
}).strict().refine(v=>v.policyId?v.expectedVersion!==undefined:v.expectedVersion===undefined,"Amendments require the last published version; new baselines have no target version");
export const savingsPage=z.object({page:z.coerce.number().int().min(1).max(100000).default(1),pageSize:z.coerce.number().refine(v=>[25,50,100].includes(v)).default(25)}).strict();
export const savingsBaselineNotice="A Finance-approved counterfactual unit-cost baseline is not realized savings. It authorizes no purchase, stock movement or payment. Expiry is exclusive; historical versions remain unchanged.";
