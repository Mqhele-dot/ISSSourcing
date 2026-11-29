import {z} from "zod";

export const acquisitionCategories=["materials","labor","overhead","margin","tax","freight"] as const;
export const lifecycleCategories=["operation","maintenance","disposal"] as const;
export const costCategories=[...acquisitionCategories,...lifecycleCategories] as const;
export const costModelInput=z.object({
 quoteLineId:z.number().int().positive().max(2147483647),
 horizonMonths:z.number().int().min(1).max(600),
 assumptions:z.string().trim().min(10).max(2000),
 components:z.array(z.object({
  category:z.enum(costCategories),
  amount:z.string().regex(/^(?:0|[1-9]\d{0,19})(?:\.\d{1,8})?$/),
  source:z.string().trim().min(5).max(500),
 }).strict()).length(costCategories.length),
}).strict().refine(input=>new Set(input.components.map(c=>c.category)).size===costCategories.length,{
 path:["components"],message:"Enter exactly one sourced amount per category. Explain any zero.",
});
export type CostModelInput=z.infer<typeof costModelInput>;
