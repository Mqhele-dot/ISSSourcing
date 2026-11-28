import {useState} from "react";
import {useMutation,useQuery,useQueryClient} from "@tanstack/react-query";
import {Button} from "@/components/ui/button";
import {Input} from "@/components/ui/input";
import {errorMessageWithRequestId,requestJson} from "@/lib/queryClient";

const root="/api/v2/analytics/savings";
type Claim={id:string;invoice_id:number;invoice_line_id:number;claimant_id:number;status:string;currency_code:string;amount:string;reason:string|null;
 proposal:{matchedQuantity:string;baselinePolicyId:number;baselineRevisionId:string;approvalId:string;matchId:string;calculationVersion:string;
  baseline:{documentId:number;supplierId:number;unitPrice:string;unitOfMeasureId:number};
  actual:{amount:string;currencyCode:string;rate:string;rateId:string|null};counterfactual:{amount:string;currencyCode:string;rate:string;rateId:string|null}}};
type ClaimPage={items:Claim[];total:number;canCreate:boolean;canReview:boolean;summary:Array<{currency_code:string;realized:string|null;pending:string|null;erosion:string|null}>};
type Run={observationId:string;jobId:number;amount:string|null;rowCount:number;currency:string};
type SavingsCase={policy_id:number;title:string;owner_id:number;baseline_revision_id:string;currency_code:string;target:string|null;
 expected:string|null;contracted:string|null;config:{supplierId:number;itemId:number;unitOfMeasureId:number;documentId:number};totals:ClaimPage["summary"]};
export function SavingsClaimsPanel({actor,enabled,canExport,cases}:{actor:string;enabled:boolean;canExport:boolean;cases:Array<{policy_id:number;name:string}>}){
 const cache=useQueryClient();
 const [selected,setSelected]=useState(()=>new URLSearchParams(location.search).get("claimId")??"");
 const [page,setPage]=useState(1),[size,setSize]=useState(25),[invoiceId,setInvoiceId]=useState(""),[line,setLine]=useState(""),[caseId,setCaseId]=useState("");
 const [reason,setReason]=useState(""),[run,setRun]=useState<Run|null>(null);
 const [casePage,setCasePage]=useState(1),[title,setTitle]=useState(""),[baseline,setBaseline]=useState("");
 const [savedPage,setSavedPage]=useState(1);
 const [planning,setPlanning]=useState({target:"",expected:"",contracted:""});
 const [retry,setRetry]=useState<{url:string;key:string;body:unknown}|null>(null);
 const list=useQuery<ClaimPage>({queryKey:[root,"claims",actor,page,size],queryFn:()=>requestJson("GET",`${root}/claims?page=${page}&pageSize=${size}`),retry:false,gcTime:0});
 const caseList=useQuery<{items:SavingsCase[];total:number}>({queryKey:[root,"cases",actor,casePage],queryFn:()=>requestJson("GET",`${root}/cases?page=${casePage}`),retry:false,gcTime:0});
 const detail=useQuery<ClaimPage>({queryKey:[root,"claim-detail",actor,selected],queryFn:()=>requestJson("GET",`${root}/claims?id=${selected}`),
  enabled:/^[1-9][0-9]{0,17}$/.test(selected),retry:false,gcTime:0});
 const saved=useQuery<{manifest:Run;items:Array<{ordinal:number;evidence:{eventId:string;amount:string;correctionOf:string|null}}>;total:number}>({
  queryKey:[root,"saved-claims",actor,run?.observationId,savedPage,size],
  queryFn:()=>requestJson("GET",`${root}/runs/${run!.observationId}?page=${savedPage}&pageSize=${size}`),enabled:run!==null,retry:false,gcTime:0});
 const command=useMutation({mutationFn:(input:{url:string;key:string;body:unknown})=>requestJson<Run&{id?:string}>("POST",input.url,input.body,{headers:{"Idempotency-Key":input.key}}),
  onSuccess:result=>{if(result.observationId){setRun(result);setSavedPage(1);}else if(result.id)setSelected(result.id);setReason("");void cache.invalidateQueries({queryKey:[root]});void cache.invalidateQueries({queryKey:["/api/v2/action-inbox"]});}});
 const act=(url:string,body:unknown)=>{const input={url,body,key:crypto.randomUUID()};setRetry(input);command.mutate(input);};
 const active=detail.data?.items[0];
 return <section className="space-y-3 rounded border p-3" aria-label="Savings claims">
  <h2 className="text-lg font-semibold">Savings claims and realization</h2>
  <p>Validated hard savings are separate from pending claims. Expected and contracted values, cost avoidance, working capital and process efficiency are not measured by this invoice-based calculation.</p>
  <section className="space-y-2" aria-label="Savings cases"><h3 className="font-semibold">Cases</h3>
   {enabled&&list.data?.canCreate&&<form className="grid gap-2 sm:grid-cols-2" onSubmit={e=>{e.preventDefault();act(root+"/cases",
    {title,policyId:Number(baseline),...Object.fromEntries(Object.entries(planning).filter(([,v])=>v!==""))});}}>
    <label>Savings case title<Input required minLength={2} maxLength={160} value={title} onChange={e=>setTitle(e.target.value)}/></label>
    <label>Case baseline<select className="block w-full rounded border p-2" required value={baseline} onChange={e=>setBaseline(e.target.value)}>
     <option value="">Choose approved baseline</option>{cases.map(c=><option key={c.policy_id} value={c.policy_id}>{c.name}</option>)}</select></label>
    {(["target","expected","contracted"] as const).map(k=><label key={k}>{k} amount (baseline currency)
     <Input inputMode="decimal" placeholder="Not recorded" pattern="[0-9]{1,20}(\.[0-9]{1,8})?" value={planning[k]} onChange={e=>setPlanning({...planning,[k]:e.target.value})}/></label>)}
    <Button disabled={command.isPending}>Create savings case</Button>
   </form>}
   {caseList.isError&&<p role="alert">{errorMessageWithRequestId(caseList.error)} <Button onClick={()=>caseList.refetch()}>Retry cases</Button></p>}
   {caseList.data?.items.map(c=><details key={c.policy_id} className="rounded border p-2"><summary>{c.title} · Hard savings</summary>
    <p>Owner #{c.owner_id}. Supplier #{c.config.supplierId}, item #{c.config.itemId}, unit #{c.config.unitOfMeasureId}.</p>
    <p>Planning only ({c.currency_code}): target {c.target??"not recorded"}; expected {c.expected??"not recorded"}; contracted {c.contracted??"not recorded"}.</p>
    {c.totals.map(t=><p key={t.currency_code}>{t.currency_code}: pending {t.pending??"none"}; validated {t.realized??"none"}; value erosion {t.erosion??"none"}.</p>)}
    <a className="underline" href={`/api/documents/${c.config.documentId}/download`}>Original baseline evidence · revision {c.baseline_revision_id}</a>
   </details>)}
   {(caseList.data?.total??0)>25&&<div className="flex flex-wrap gap-2"><Button disabled={casePage===1} onClick={()=>setCasePage(casePage-1)}>Previous cases</Button>
    <Button disabled={casePage*25>=(caseList.data?.total??0)} onClick={()=>setCasePage(casePage+1)}>Next cases</Button></div>}
  </section>
  {list.isLoading?<p role="status">Loading savings claims…</p>:list.isError?<p role="alert">{errorMessageWithRequestId(list.error)} <Button onClick={()=>list.refetch()}>Retry claims</Button></p>:<>
   {!list.data?.total&&<p>No claims recorded.</p>}
   {list.data?.summary.map(s=><div className="flex flex-wrap items-center gap-2" key={s.currency_code}><span>{s.currency_code}: validated realized {s.realized??"none"}; pending Finance {s.pending??"none"}; value erosion {s.erosion??"none"}.</span>
    {enabled&&canExport&&<Button disabled={command.isPending} onClick={()=>act(root+"/runs",{currency:s.currency_code})}>Freeze {s.currency_code} CSV</Button>}</div>)}
   {enabled&&list.data?.canCreate&&<form className="flex flex-wrap items-end gap-2" onSubmit={e=>{e.preventDefault();act(root+"/claims",
    {invoiceId:Number(invoiceId),invoiceLineId:Number(line),baselinePolicyId:Number(caseId)});}}>
    <label>Approved baseline case<select required className="block w-full rounded border p-2" value={caseId} onChange={e=>setCaseId(e.target.value)}><option value="">Choose baseline</option>
     {caseList.data?.items.map(c=><option value={c.policy_id} key={c.policy_id}>{c.title}</option>)}</select></label>
    <label>Approved invoice ID<Input required inputMode="numeric" pattern="[1-9][0-9]{0,9}" value={invoiceId} onChange={e=>setInvoiceId(e.target.value)}/></label>
    <label>Invoice line ID<Input required inputMode="numeric" pattern="[1-9][0-9]{0,9}" value={line} onChange={e=>setLine(e.target.value)}/></label>
    <Button disabled={command.isPending}>Submit claim to Finance</Button>
   </form>}
   <label>Claims per page <select value={size} onChange={e=>{setSize(Number(e.target.value));setPage(1);}}>{[25,50,100].map(n=><option key={n}>{n}</option>)}</select></label>
   <ul className="space-y-2">{list.data?.items.map(c=><li key={c.id}><Button variant="outline" onClick={()=>{setSelected(c.id);setReason("");}}>
    Claim #{c.id} · {c.status.replaceAll("_"," ").toLowerCase()} · {c.amount} {c.currency_code}</Button></li>)}</ul>
   <div className="flex flex-wrap gap-2"><Button disabled={page===1} onClick={()=>setPage(page-1)}>Previous claims</Button>
    <Button disabled={page*size>=(list.data?.total??0)} onClick={()=>setPage(page+1)}>Next claims</Button></div>
  </>}
  {detail.isLoading&&<p role="status">Loading claim evidence…</p>}
  {detail.isError&&<p role="alert">{errorMessageWithRequestId(detail.error)} <Button onClick={()=>detail.refetch()}>Retry evidence</Button></p>}
  {active&&<section className="space-y-2 rounded border p-3" aria-label="Claim evidence"><h3 className="font-semibold">Why this number? Claim #{active.id}</h3>
   <p>{active.status.replaceAll("_"," ")} · {active.amount} {active.currency_code} {active.amount.startsWith("-")?"· Value erosion":""} · Claimant #{active.claimant_id}</p>
   <p>Baseline revision {active.proposal.baselineRevisionId}: {active.proposal.counterfactual.amount} {active.proposal.counterfactual.currencyCode}; actual net {active.proposal.actual.amount} {active.proposal.actual.currencyCode}; matched quantity {active.proposal.matchedQuantity}, unit #{active.proposal.baseline.unitOfMeasureId}.</p>
   <p>Baseline FX {active.proposal.counterfactual.rate} ({active.proposal.counterfactual.rateId??"same currency"}); invoice FX {active.proposal.actual.rate} ({active.proposal.actual.rateId??"same currency"}). Match #{active.proposal.matchId}. {active.proposal.calculationVersion}.</p>
   <div className="flex flex-wrap gap-3"><a className="underline" href={`/analytics/savings?invoiceId=${active.invoice_id}`}>Invoice approval evidence</a>
    <a className="underline" href={`/api/documents/${active.proposal.baseline.documentId}/download`}>Baseline original document</a></div>
   {active.reason&&<p>Decision reason: {active.reason}</p>}
   {enabled&&list.data?.canReview&&["PENDING_FINANCE_VALIDATION","FINANCE_VALIDATED"].includes(active.status)&&<>
    <label>Finance decision reason<Input value={reason} maxLength={2000} onChange={e=>setReason(e.target.value)}/></label>
    <div className="flex flex-wrap gap-2">{(active.status==="PENDING_FINANCE_VALIDATION"?["validated","rejected"]:["reversed"]).map(kind=>
     <Button key={kind} disabled={command.isPending||(kind!=="validated"&&reason.trim().length<10)} onClick={()=>act(`${root}/claims/${active.id}/decision`,{kind,...(reason.trim().length>=10?{reason}:{})})}>
      {kind==="validated"?"Validate claim":kind==="rejected"?"Reject claim":"Record source reversal"}</Button>)}</div>
   </>}
  </section>}
  {run&&<section aria-label="Saved savings observation" className="space-y-2">
   <p role="status" className="break-words">Saved observation {run.observationId}; {run.rowCount} events; frozen total {run.amount??"unavailable"} {run.currency}.
    {" "}<a className="underline" href="/analytics/export-center">Open Export Center (job #{run.jobId})</a></p>
   {saved.isError&&<p role="alert">{errorMessageWithRequestId(saved.error)} <Button onClick={()=>saved.refetch()}>Retry saved evidence</Button></p>}
   <ul>{saved.data?.items.map(row=><li key={row.ordinal}>{row.evidence.eventId}: {row.evidence.amount} {run.currency}
    {row.evidence.correctionOf? ` · Reverses ${row.evidence.correctionOf}`:""}</li>)}</ul>
   <div className="flex flex-wrap gap-2"><Button disabled={savedPage===1} onClick={()=>setSavedPage(savedPage-1)}>Previous saved events</Button>
    <Button disabled={savedPage*size>=run.rowCount} onClick={()=>setSavedPage(savedPage+1)}>Next saved events</Button></div>
  </section>}
  {command.isError&&<p role="alert">{errorMessageWithRequestId(command.error)} {retry&&<Button onClick={()=>command.mutate(retry)}>Retry same command</Button>}</p>}
 </section>;
}
