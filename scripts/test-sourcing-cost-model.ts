import assert from "node:assert/strict";
import {costCategories,costModelInput} from "../shared/sourcing-cost-model";
import {calculateSourcingCostModel} from "../server/modules/sourcing/cost-model";
import type {ApprovedReportingRate} from "../shared/financial-measures";

const input=costModelInput.parse({quoteLineId:8,horizonMonths:18,assumptions:"Synthetic unduplicated full-line horizon",
 components:costCategories.map((category,i)=>({category,amount:i===0?"9007199254740993.01":"0.10",source:"Synthetic reference"}))});
assert.equal(costModelInput.safeParse({...input,components:[...input.components.slice(1),input.components[1]]}).success,false);
assert.equal(costModelInput.safeParse({...input,actualCharges:"1"}).success,false);
const quote={lineId:8,quoteId:4,quoteVersion:2,currency:"USD",quantity:"2",landed:"9007199254740990.00",date:"2026-03-01T00:00:00Z"};
const rate:ApprovedReportingRate={id:"6",version:3,organizationId:1,fromCurrencyCode:"USD",toCurrencyCode:"ZAR",rate:"2",approvedAt:"2026-01-01T00:00:00Z",
 effectiveAt:"2026-02-01T00:00:00Z",appliedAt:"2026-02-02T00:00:00Z",supersededAt:null,expiresAt:null};
const fx={organizationId:1,reportingCurrency:"ZAR",decimalPlaces:2,observedAt:"2026-03-05T00:00:00Z",rates:[rate]};
const cost=calculateSourcingCostModel(input,quote,fx);
assert.equal(cost.shouldCostAcquisition,"9007199254740993.51");
assert.equal(cost.estimatedOwnership,"9007199254740993.81");
assert.equal(cost.quoteLessShouldCost,"-3.51");
assert.equal(cost.actualCharges,null);
assert.equal(cost.reporting.lines[2].reportingAmount,"18014398509481987.62");
assert.equal(cost.reporting.lines[2].rateId,"6");
assert.equal(calculateSourcingCostModel(input,quote,{...fx,rates:[{...rate,appliedAt:"2026-04-01T00:00:00Z"}]}).reporting.state,"unavailable");
assert.equal(calculateSourcingCostModel(input,{...quote,landed:null},fx).quoteLessShouldCost,null);
assert.deepEqual(calculateSourcingCostModel({...input,components:[...input.components].reverse()},quote,fx),cost);
console.log("Sourcing cost model exact arithmetic, FX, bounds and reproducibility checks passed.");
