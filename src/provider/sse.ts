import { isDeepStrictEqual } from 'node:util';
import { projectUsage } from '../metrics/usage.js';
import type { RawUsage, WireItem, ModelResult } from '../contracts/index.js';
import { Failure, record, safeId, code, publicField } from './http.js';

/** Compatibility API: never forward arbitrary response metadata into a journal or usage ledger. */
export function rawUsage(v:unknown):RawUsage|null{return projectUsage(v).usage;}
const MAX_EVENT=8*1024*1024;
async function* events(body:ReadableStream<Uint8Array>,signal:AbortSignal):AsyncGenerator<Record<string,unknown>>{
 const reader=body.getReader(),decoder=new TextDecoder('utf-8',{fatal:true});let lines:string[]=[],size=0,parts:string[]=[],pendingCR=false,field='';
 const cancel=()=>{void reader.cancel().catch(()=>{});};if(signal.aborted)cancel();signal.addEventListener('abort',cancel,{once:true});
 function* feed(s:string):Generator<Record<string,unknown>>{
  let start=0;
  function part(s:string){if(!s)return;size+=Buffer.byteLength(s);if(size>MAX_EVENT||parts.length>65536)throw new Failure('oversized_sse_event');parts.push(s);}
  function line():Record<string,unknown>|undefined{
   const row=parts.join('');parts=[];if(row===''){
    const data=lines.join('\n');const expected=field;lines=[];field='';size=0;if(!data)return;
    if(data==='[DONE]')return {type:'transport.done'};
    let o:unknown;try{o=JSON.parse(data);}catch{throw new Failure('invalid_sse_json');}
    if(!record(o)||typeof o.type!=='string'||(expected&&expected!=='message'&&expected!==o.type))throw new Failure('invalid_sse_event');return o;
   }
   if(row[0]!==':'){const colon=row.indexOf(':');const k=colon<0?row:row.slice(0,colon);let v=colon<0?'':row.slice(colon+1);if(v.startsWith(' '))v=v.slice(1);if(k==='data'){lines.push(v);if(lines.length>65536)throw new Failure('oversized_sse_event');}if(k==='event')field=v;}
  }
  for(let i=0;i<s.length;i++){
   const c=s.charCodeAt(i);if(pendingCR){pendingCR=false;if(c===10){start=i+1;continue;}}
   if(c!==10&&c!==13)continue;
   part(s.slice(start,i));size++;if(size>MAX_EVENT)throw new Failure('oversized_sse_event');const e=line();start=i+1;pendingCR=c===13;if(e)yield e;
  }part(s.slice(start));
 }
 try{for(;;){if(signal.aborted)throw new Failure('aborted');const {done,value}=await reader.read();if(signal.aborted)throw new Failure('aborted');
   if(done){yield*feed(decoder.decode());break;}yield*feed(decoder.decode(value,{stream:true}));}
  // Truncated data or a sentinel without response.completed is not a completed response.
 }finally{signal.removeEventListener('abort',cancel);await reader.cancel().catch(()=>{});reader.releaseLock();}
}
export async function consumeSSE(response:Response,signal:AbortSignal,onEvent?: (e:WireItem)=>void,secrets:readonly string[]=[],opts?:{stage14?:boolean;stage16?:boolean}):Promise<ModelResult>{
 // The direct Responses route can deliver SSE without a MIME header or with
 // repeated matching values. Never accept a conflicting media type. The SSE
 // parser must still validate a complete terminal response before any tool runs.
 const mime=response.headers.get('content-type');
 const compatible=mime===null || mime.split(',').every(v=>v.split(';')[0]?.trim().toLowerCase()==='text/event-stream');
 if(!response.body||!compatible){
  await response.body?.cancel().catch(()=>{});return {status:'interrupted',code:'invalid_event_stream',usage:null};
 }
 let created:string|undefined,observedModel:string|undefined,observedEffort:string|undefined;
 const observeModel=(r:Record<string,unknown>|undefined)=>{
  if(!opts?.stage16||!r)return;
  if(r.model!==undefined&&r.model!==null){
   const m=safeId(publicField(r.model,secrets));if(!m||observedModel!==undefined&&observedModel!==m)throw new Failure('invalid_terminal_model_metadata');observedModel=m;
  }
  const effort=record(r.reasoning)?r.reasoning.effort:undefined;
  if(effort!==undefined&&effort!==null){
   if(typeof effort!=='string'||!['none','minimal','low','medium','high','xhigh','max'].includes(effort)||observedEffort!==undefined&&observedEffort!==effort)throw new Failure('invalid_terminal_model_metadata');
   observedEffort=effort;
  }
 };
 const observed=()=>({...(observedModel!==undefined?{observedModel}:{}),...(observedEffort!==undefined?{observedEffort}:{})});
 let lastSeq:number|undefined,lastNumbered:Record<string,unknown>|undefined;
 try{for await(const e of events(response.body,signal)){
  if(e.sequence_number!==undefined){
   if(typeof e.sequence_number!=='number'||!Number.isSafeInteger(e.sequence_number)||e.sequence_number<0)throw new Failure('invalid_sse_sequence');
   if(lastSeq!==undefined&&e.sequence_number<=lastSeq){
    if(e.sequence_number===lastSeq&&isDeepStrictEqual(e,lastNumbered))continue;
    throw new Failure('conflicting_sse_sequence');
   }
   lastSeq=e.sequence_number;lastNumbered=e;
  }
  if(e.type==='response.output_text.delta'&&typeof e.delta==='string'){onEvent?.({type:'response.output_text.delta',delta:e.delta});continue;}
  if(e.type==='transport.done')break;
  const r=record(e.response)?e.response:undefined;
  if(e.type==='response.created'){const id=safeId(publicField(r?.id,secrets));if(!id||(created&&created!==id))throw new Failure('invalid_response_id');created=id;observeModel(r);continue;}
  if(!['response.completed','response.failed','response.incomplete','error'].includes(String(e.type)))continue;
  const id=safeId(publicField(r?.id,secrets));
  const projection=projectUsage(r?.usage),usage=projection.usage,quality=projection.invalid?{usageInvalid:true}:{};const err=record(r?.error)?r.error:record(e.error)?e.error:e;
  // A terminal with a foreign identity cannot assign even failed-attempt usage to this POST.
  // Keep legacy behavior outside the explicit experiment. An uncorrelated error with no receipt
  // can still report failure; its unsolicited usage must not become measured server usage.
  if(opts?.stage14&&(e.type==='response.failed'||e.type==='error')&&r&&
     ((r.id!==undefined&&!id)||(created!==undefined&&id!==created)||(projection.usage!==null&&!id)))throw new Failure('invalid_response_id');
  observeModel(r);
  if(e.type==='response.failed'||e.type==='error')return {status:'failed',code:code(publicField(err.code,secrets))??'response_failed',responseId:id&&(!created||id===created)?id:undefined,usage,...quality,...observed()};
  if(r&&r.id!==undefined&&(!id||(created&&created!==id)))throw new Failure('invalid_response_id');
  if(e.type==='response.incomplete')return {status:'incomplete',code:code(publicField(record(r?.incomplete_details)?r.incomplete_details.reason:undefined,secrets))??'response_incomplete',responseId:id,usage,...quality,...observed()};
  if(!r||r.status!=='completed'||!id||!Array.isArray(r.output)||r.output.some(x=>!record(x)||typeof x.type!=='string'))throw new Failure('invalid_completed_response');
  const callIds=new Set<string>();
  for(const item of r.output){
   if(item.type==='function_call'){
    if((item.status!==undefined&&item.status!=='completed')||!safeId(item.call_id)||typeof item.name!=='string'||typeof item.arguments!=='string')throw new Failure('invalid_completed_call');
    if(callIds.has(item.call_id))throw new Failure('duplicate_output_call');callIds.add(item.call_id);
    let args:unknown;try{args=JSON.parse(item.arguments);}catch{throw new Failure('invalid_completed_call');}if(!record(args))throw new Failure('invalid_completed_call');
   }
  }
  // Terminal output is authoritative; never reconstruct calls from deltas or replace it with earlier item.done.
  return {status:'completed',responseId:id,output:r.output as WireItem[],usage,...quality,...observed()};
 }}catch(e){return {status:'interrupted',code:signal.aborted?'aborted':e instanceof Failure?e.code:'stream_interrupted',usage:null,...observed()};}
 return {status:'interrupted',code:signal.aborted?'aborted':'stream_ended_without_terminal',usage:null,...observed()};
}
