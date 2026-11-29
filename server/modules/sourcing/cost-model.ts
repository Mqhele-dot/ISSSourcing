import type {ApprovedReportingRate} from "@shared/financial-measures";
import {acquisitionCategories,costCategories,type CostModelInput} from "@shared/sourcing-cost-model";
import {buildDatedReportingEvidence} from "../../lib/dated-reporting-evidence";
import {addReportingDecimals,formatReportingDecimal,parseReportingDecimal,type ExactDecimal} from "../../lib/exact-reporting-decimal";

type QuoteCostSource={lineId:number;quoteId:number;quoteVersion:number;currency:string;quantity:string;landed:string|null;date:string|null};
const decimal=(n:ExactDecimal)=>formatReportingDecimal(n,n.scale);

/** Full line and full horizon estimates, not rates, invoices, or actuals. */
export function calculateSourcingCostModel(input:CostModelInput,quote:QuoteCostSource,fx:{
 organizationId:number;reportingCurrency:string|null;decimalPlaces:number;observedAt:string;rates:readonly ApprovedReportingRate[];
}){
 const components=costCategories.map(category=>input.components.find(c=>c.category===category)!);
 const sum=(values:typeof components)=>values.reduce((value,row)=>addReportingDecimals(value,parseReportingDecimal(row.amount)),parseReportingDecimal("0"));
 const acquisition=sum(components.filter(c=>(acquisitionCategories as readonly string[]).includes(c.category)));
 const ownership=sum(components);
 const quoteLanded=quote.landed;
 let variance:string|null=null;
 if(quoteLanded!==null){
  const price=parseReportingDecimal(quoteLanded);
  variance=decimal(addReportingDecimals(price,{...acquisition,coefficient:-acquisition.coefficient}));
 }
 const amountInputs=[{sourceType:"quoted_landed",amount:quoteLanded},{sourceType:"should_cost_acquisition",amount:decimal(acquisition)},
  {sourceType:"estimated_ownership",amount:decimal(ownership)}];
 const converted=buildDatedReportingEvidence({organizationId:fx.organizationId,currencyCode:fx.reportingCurrency,decimalPlaces:fx.decimalPlaces,
  generatedAt:fx.observedAt,rates:fx.rates,contributions:amountInputs.map(a=>({...a,sourceId:String(quote.lineId),sourceRevision:String(quote.quoteVersion),
   currencyCode:quote.currency,date:quote.date}))});
 return {
  calculationVersion:"sourcing-line-cost-v1",quote,components,assumptions:input.assumptions,horizonMonths:input.horizonMonths,
  shouldCostAcquisition:decimal(acquisition),estimatedOwnership:decimal(ownership),quoteLessShouldCost:variance,actualCharges:null,
  reporting:{currency:converted.currencyCode,state:converted.state,generatedAt:converted.generatedAt,calculationVersion:converted.calculationVersion,lines:converted.evidence},
 };
}
