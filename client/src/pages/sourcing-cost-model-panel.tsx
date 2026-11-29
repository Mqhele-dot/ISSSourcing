import {useState} from "react";
import {useMutation,useQuery,useQueryClient} from "@tanstack/react-query";
import {useAuth} from "@/hooks/use-auth";
import {usePermissions} from "@/hooks/use-permissions";
import {Button} from "@/components/ui/button";
import {Input} from "@/components/ui/input";
import {errorMessageWithRequestId,requestJson} from "@/lib/queryClient";
import {costCategories,type CostModelInput} from "@shared/sourcing-cost-model";

type Saved={id:string;created_at:string;evidence_hash:string;evidence:{
 context:{supplierName:string;quoteNumber:string;lineNumber:number};quote:{currency:string;landed:string|null;quantity:string;quoteVersion:number};
 shouldCostAcquisition:string;estimatedOwnership:string;quoteLessShouldCost:string|null;horizonMonths:number;
 assumptions:string;components:CostModelInput["components"];reporting:{currency:string|null;state:string;lines:Array<{sourceType:string;reportingAmount:string|null;rateId:string|null;rate:string|null;exclusion:string|null}>};
}};
function Planner({root,actor,choices,canManage}:{root:string;actor:string;choices:Array<{id:number;label:string}>;canManage:boolean}){
 const [before,setBefore]=useState<string|null>(null),[line,setLine]=useState(""),[months,setMonths]=useState("12"),[assumptions,setAssumptions]=useState("");
 const [components,setComponents]=useState<CostModelInput["components"]>(()=>costCategories.map(category=>({category,source:"",amount:""})));
 const [retry,setRetry]=useState<{key:string;input:CostModelInput}|null>(null),cache=useQueryClient();
 const query=useQuery<{items:Saved[];next:string|null;enabled:boolean}>({queryKey:[root,actor,before],
  queryFn:()=>requestJson("GET",before?`${root}?before=${before}`:root),retry:false,gcTime:0});
 const save=useMutation({mutationFn:({key,input}:{key:string;input:CostModelInput})=>requestJson("POST",root,input,{headers:{"Idempotency-Key":key}}),
  onSuccess:()=>{setBefore(null);setRetry(null);void cache.invalidateQueries({queryKey:[root,actor]});}});
 return <section className="space-y-3 rounded border p-4" aria-label="Should-cost and ownership estimates">
  <h2 className="font-semibold">Should-cost and ownership estimates</h2>
  <p>Enter whole-line amounts in the quote currency. Operation, maintenance and disposal cover the full horizon. Explain every value, including zero. Estimates do not change scores or awards.</p>
  {query.isLoading&&<p role="status">Loading saved cost models…</p>}
  {query.isError&&<p role="alert">{errorMessageWithRequestId(query.error)} <Button onClick={()=>query.refetch()}>Retry cost models</Button></p>}
  {query.data&&!query.data.enabled&&<p>New cost models are not enabled. Authorized saved revisions are still readable.</p>}
  {query.data?.enabled&&canManage&&choices.length>0&&<form className="space-y-3" onSubmit={e=>{e.preventDefault();
   const cmd={key:crypto.randomUUID(),input:{quoteLineId:Number(line),horizonMonths:Number(months),assumptions,components}};
   setRetry(cmd);save.mutate(cmd);}}>
   <label>Submitted quote line<select className="block w-full rounded border p-2" required value={line} onChange={e=>setLine(e.target.value)}>
    <option value="">Select quote line</option>{choices.map(c=><option key={c.id} value={c.id}>{c.label}</option>)}</select></label>
   <label>Ownership horizon (months)<Input type="number" min={1} max={600} required value={months} onChange={e=>setMonths(e.target.value)}/></label>
   <label>Assumptions<Input required minLength={10} maxLength={2000} value={assumptions} onChange={e=>setAssumptions(e.target.value)}/></label>
   <div className="grid gap-2 sm:grid-cols-2">{components.map((component,index)=><fieldset key={component.category} className="min-w-0 rounded border p-2">
    <legend>{component.category}</legend>
    <label>{component.category} amount<Input required inputMode="decimal" pattern="[0-9]{1,20}(\.[0-9]{1,8})?" value={component.amount}
     onChange={e=>setComponents(components.map((v,i)=>i===index?{...v,amount:e.target.value}:v))}/></label>
    <label>{component.category} source or zero rationale<Input required minLength={5} maxLength={500} value={component.source}
     onChange={e=>setComponents(components.map((v,i)=>i===index?{...v,source:e.target.value}:v))}/></label>
   </fieldset>)}</div><Button disabled={save.isPending}>Save cost model revision</Button>
  </form>}
  {save.isError&&<p role="alert">{errorMessageWithRequestId(save.error)} {retry&&<Button onClick={()=>save.mutate(retry)}>Retry same save</Button>}</p>}
  {query.data?.items.length===0&&<p>No saved cost models in this event.</p>}
  {query.data?.items.map(row=>{const e=row.evidence;return <details className="rounded border p-2 break-words" key={row.id}>
   <summary>Revision #{row.id} · {e.context.supplierName} · {e.context.quoteNumber} v{e.quote.quoteVersion}, line {e.context.lineNumber}</summary>
   <p>Quoted landed {e.quote.landed??"unavailable"}; should-cost acquisition {e.shouldCostAcquisition}; estimated ownership {e.estimatedOwnership} ({e.quote.currency}) over {e.horizonMonths} months.</p>
   <p>Quote less acquisition estimate: {e.quoteLessShouldCost??"unavailable"}. Quantity: {e.quote.quantity}. Actual charges: not measured.</p>
   <p>{e.assumptions}</p><ul>{e.components.map(c=><li key={c.category}>{c.category}: {c.amount} — {c.source}</li>)}</ul>
   <p>Reporting conversion: {e.reporting.state}. No unapproved FX fallback.</p>
   <ul>{e.reporting.lines.map(c=><li key={c.sourceType}>{c.sourceType.replaceAll("_"," ")}: {c.reportingAmount??"unavailable"} {e.reporting.currency}
    {c.reportingAmount!==null?(c.rateId?` · FX revision ${c.rateId}, rate ${c.rate}`:" · same currency"):c.exclusion?` · ${c.exclusion.replaceAll("_"," ")}`:""}</li>)}</ul>
   <p className="break-all">Captured {row.created_at}; evidence {row.evidence_hash}.</p>
  </details>;})}
  <div className="flex flex-wrap gap-2">{before&&<Button onClick={()=>setBefore(null)}>Latest revisions</Button>}
   {query.data?.next&&<Button onClick={()=>setBefore(query.data!.next)}>Older revisions</Button>}</div>
 </section>;
}
export function SourcingCostModelPanel({eventId,choices}:{eventId:number;choices:Array<{id:number;label:string}>}){
 const {user}=useAuth(),permissions=usePermissions();
 const actor=`${(user as typeof user&{activeOrganizationId?:number})?.activeOrganizationId}:${user?.id}`;
 return <Planner key={`${actor}:${eventId}`} root={`/api/sourcing/events/${eventId}/comparison/cost-models`} actor={actor} choices={choices} canManage={permissions.hasPermission("purchases","manage")}/>;
}
