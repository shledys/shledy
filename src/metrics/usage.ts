/** Fixed projection at the SSE/ledger/journal boundaries. Never walk unknown branches.
 * Limits: 2 levels; 7 numeric leaf paths; constant-size output; no untrusted label/value stored.
 * The original event-size and persisted-JSON read limits still apply independently. */
import type {RawUsage} from '../contracts/index.js';
const uint=(v:unknown):v is number=>typeof v==='number'&&Number.isSafeInteger(v)&&v>=0;
const object=(v:unknown):v is object=>v!==null&&typeof v==='object'&&!Array.isArray(v)&&(Object.getPrototypeOf(v)===Object.prototype||Object.getPrototypeOf(v)===null);
type Picked={usage:RawUsage|null;invalid:boolean};
const denied=['__proto__','constructor','prototype','authorization','api_key','password','secret','credential','cookie','access_token','refresh_token','id_token'] as const;

export function projectUsage(v:unknown):Picked{
 if(v===null||v===undefined)return {usage:null,invalid:false};
 if(!object(v))return {usage:null,invalid:true};
 let invalid=false;
 const absent=Symbol(),bad=Symbol();
 const datum=(o:object,k:string):unknown=>{
  const d=Object.getOwnPropertyDescriptor(o,k);
  if(!d)return absent;
  if(!('value'in d)||!d.enumerable){invalid=true;return bad;}
  return d.value;
 };
 const blocked=(o:object)=>{if(denied.some(k=>Object.hasOwn(o,k)))invalid=true;};
 blocked(v);const out:RawUsage={};
 const read=(o:object,k:string,dst:RawUsage):'valid'|'missing'|'bad'=>{
  const x=datum(o,k);if(x===absent||x===null)return 'missing';
  if(!uint(x)){invalid=true;return 'bad';}dst[k]=x===0?0:x;return 'valid';
 };
 const ip=read(v,'input_tokens',out),op=read(v,'output_tokens',out);
 read(v,'total_tokens',out);read(v,'cache_write_tokens',out);
 const details=(key:string,fields:readonly string[])=>{
  const x=datum(v,key),d:RawUsage={};
  if(x!==absent&&x!==null){if(!object(x))invalid=true;
   else{blocked(x);for(const k of fields)read(x,k,d);}}
  return d;
 };
 const i=details('input_tokens_details',['cached_tokens','cache_write_tokens']),o=details('output_tokens_details',['reasoning_tokens']);
 const reject=(dst:RawUsage,key:string)=>{if(Object.hasOwn(dst,key)){delete dst[key];invalid=true;}};
 const input=out.input_tokens,output=out.output_tokens;
 if(ip==='bad'||(uint(input)&&uint(i.cached_tokens)&&i.cached_tokens>input))reject(i,'cached_tokens');
 if(op==='bad'||(uint(output)&&uint(o.reasoning_tokens)&&o.reasoning_tokens>output))reject(o,'reasoning_tokens');
 const a=out.cache_write_tokens,b=i.cache_write_tokens,w=a??b;
 if(ip==='bad'||(uint(a)&&uint(b)&&a!==b)||(uint(input)&&uint(w)&&w>input-(uint(i.cached_tokens)?i.cached_tokens:0))){
  reject(out,'cache_write_tokens');reject(i,'cache_write_tokens');
 }
 if(uint(input)&&uint(output)){const sum=input+output;
  if(!uint(sum)){invalid=true;reject(out,'total_tokens');}
  else if(uint(out.total_tokens)&&out.total_tokens!==sum)reject(out,'total_tokens');
 }
 if(Object.keys(i).length)out.input_tokens_details=i;if(Object.keys(o).length)out.output_tokens_details=o;
 return {usage:Object.keys(out).length?out:null,invalid};
}
export const usageStatuses=['complete','partial','missing','invalid','duplicate','conflict'] as const;
export type UsageStatus=typeof usageStatuses[number];
export const safeUsageStatus=(v:unknown):UsageStatus|null=>typeof v==='string'&&usageStatuses.includes(v as UsageStatus)?v as UsageStatus:null;
type Outcome='pending'|'completed'|'failed'|'incomplete'|'unknown';
type Candidate={responseId?:string|null;usage:RawUsage|null;invalid?:boolean;outcome?:Outcome};
/** Repeated delivery of a response is not another token observation. Distinct dispatches
 * remain charged. A disagreement for the same response makes the WHOLE group unreliable. */
export function disposition(rows:readonly Candidate[]):(null|'duplicate'|'conflict')[]{
 const groups=new Map<string,{first:number;same:string;conflict:boolean}>();
 const sig=(r:Candidate)=>JSON.stringify([r.outcome??null,r.usage,r.invalid===true]);
 rows.forEach((r,index)=>{if(!r.responseId)return;const s=sig(r),g=groups.get(r.responseId);
  if(!g)groups.set(r.responseId,{first:index,same:s,conflict:false});else if(s!==g.same)g.conflict=true;});
 return rows.map((r,i)=>{const g=r.responseId?groups.get(r.responseId):undefined;return !g?null:g.conflict?'conflict':g.first!==i?'duplicate':null;});
}
export type UsageTraceRow={input:number|null;cached:number|null;uncached:number|null;output:number|null;reasoning:number|null;write:number|null;total:number|null;
 outcome:Outcome|null;retry:boolean|null;usageStatus:UsageStatus;responseIdentity:'first'|'repeat'|'unidentified'|null;};
const fieldNames=['input','cached','uncached','output','reasoning','write','total'] as const;
type Field=typeof fieldNames[number];
type Fields=Record<Field,number|null>;
function add(a:number|null,b:number|null){return a===null||b===null||!uint(a+b)?null:a+b;}
const values=(rows:readonly UsageTraceRow[],f:Field)=>rows.map(r=>r[f]).filter((x):x is number=>x!==null);
const sum=(v:number[]):number|null=>v.length?v.reduce<number|null>(add,0):null;
/** Numeric-only metadata. Full values require complete coverage, including interrupted
 * and repeated physical attempts. Observed shares apply ONLY to the specified coverage. */
export function summarizeUsage(rows:readonly UsageTraceRow[]){
 const n=rows.length,full={} as Fields,lowerBound={} as Fields,covered={} as Record<Field,number>,overflow={} as Record<Field,boolean>;
 for(const f of fieldNames){const v=values(rows,f),s=sum(v);covered[f]=v.length;full[f]=n>0&&v.length===n?s:null;lowerBound[f]=s;overflow[f]=v.length>0&&s===null;}
 // Known input/output on different receipts still contribute to a true lower bound.
 // Report null for zero observations. Arithmetic overflow never wraps or rounds.
 const v=rows.flatMap(r=>[r.input,r.output]).filter((x):x is number=>x!==null);
 lowerBound.total=sum(v);overflow.total=v.length>0&&lowerBound.total===null;
 const pair=rows.filter(r=>r.input!==null&&r.cached!==null),pi=sum(values(pair,'input')),pc=sum(values(pair,'cached'));
 const hits=rows.filter(r=>r.cached!==null&&r.cached>0).length,retryCovered=rows.filter(r=>r.retry!==null).length;
 const count=(s:UsageStatus)=>rows.filter(r=>r.usageStatus===s).length;
 const missingCompleted=rows.filter(r=>r.outcome==='completed'&&r.responseIdentity==='unidentified').length;
 const identified=rows.filter(r=>r.outcome==='completed'&&r.responseIdentity==='first').length;
 const countOutcome=(o:Outcome)=>rows.filter(r=>r.outcome===o).length;
 const knownRetries=rows.filter(r=>r.retry===true).length,weighted=pi!==null&&pi>0&&pc!==null?pc/pi:null;
 return {v:1 as const,unit:'tokens' as const,physicalAttempts:n,completedAttempts:countOutcome('completed'),completedResponses:missingCompleted?null:identified,
  identifiedCompletedResponses:identified,completedWithoutId:missingCompleted,failedAttempts:countOutcome('failed'),incompleteAttempts:countOutcome('incomplete'),
  interruptedAttempts:countOutcome('unknown'),pendingAttempts:countOutcome('pending'),retryCovered,knownRetries:retryCovered||!n?knownRetries:null,retries:retryCovered===n?knownRetries:null,
  reports:{complete:count('complete'),partial:count('partial'),missing:count('missing'),invalid:count('invalid'),duplicate:count('duplicate'),conflict:count('conflict')},
  full,lowerBound,covered,overflow,paired:pair.length,positiveCached:hits,cachedShare:pair.length===n?weighted:null,coveredCachedShare:weighted,
  hitRequestShare:n>0&&covered.cached===n?hits/n:null,coveredHitRequestShare:covered.cached?hits/covered.cached:null,minHitRequestShare:covered.cached&&n?hits/n:null};
}

/** Denominator is unique identified completed responses, not tool calls or all attempts.
 * A repeated delivery never adds another hit. Missing/invalid/conflicting breakdowns
 * remain in the denominator for coverage; they do not become zero. */
export function cacheReceiptCoverage(rows:readonly UsageTraceRow[]){
 const completed=rows.filter(r=>r.outcome==='completed'&&r.responseIdentity==='first');
 const unidentified=rows.filter(r=>r.outcome==='completed'&&r.responseIdentity==='unidentified').length;
 const withCached=completed.filter(r=>r.cached!==null&&r.input!==null&&r.usageStatus!=='invalid'&&r.usageStatus!=='conflict');
 const hits=withCached.filter(r=>r.cached!>0).length,inputs=sum(values(withCached,'input')),cached=sum(values(withCached,'cached'));
 const weights=inputs!==null&&inputs>0&&cached!==null?cached/inputs:null;
 const allKnown=unidentified===0&&withCached.length===completed.length;
 const writes=rows.filter(r=>r.write!==null&&r.usageStatus!=='invalid'&&r.usageStatus!=='conflict'&&r.usageStatus!=='duplicate');
 return {identifiedCompleted:completed.length,unidentifiedCompleted:unidentified,withCached:withCached.length,positiveResponses:hits,
  coveredResponseHitShare:withCached.length?hits/withCached.length:null,completeResponseHitShare:allKnown&&completed.length?hits/completed.length:null,
  coveredWeightedInputShare:weights,completeWeightedInputShare:allKnown?weights:null,
  observedWriteAttempts:writes.length,positiveWriteAttempts:writes.filter(r=>r.write!>0).length,observedWriteTokens:sum(values(writes,'write')),
  writeCoverageComplete:rows.length>0&&writes.length===rows.length};
}

// Explicit export view: ledger/debug content, labels, account/session IDs, and arbitrary
// nested structures never cross this boundary. Legacy rows report missing metadata.
const dict=(v:unknown):Record<string,unknown>=>object(v)?v as Record<string,unknown>:{};
const countOrNull=(v:unknown):number|null=>uint(v)?v:null;
export function usageRowFlags(v:unknown){
 const t=dict(v);
 return {retry:typeof t.retry==='boolean'?t.retry:null,usageStatus:safeUsageStatus(t.usageStatus),
  responseIdentity:t.responseIdentity==='first'||t.responseIdentity==='repeat'||t.responseIdentity==='unidentified'?t.responseIdentity:null};
}
export function exportUsageAccounting(v:unknown){
 const t=dict(v);if(t.v!==1||t.unit!=='tokens'||!uint(t.physicalAttempts))return null;
 const table=(k:string)=>{const s=dict(t[k]);return Object.fromEntries(fieldNames.map(f=>[f,countOrNull(s[f])]));};
 const ratio=(x:unknown)=>typeof x==='number'&&Number.isFinite(x)&&x>=0&&x<=1?x:null;
 const flag=dict(t.overflow);
 const integerFields=['physicalAttempts','completedAttempts','completedResponses','identifiedCompletedResponses','completedWithoutId','failedAttempts',
  'incompleteAttempts','interruptedAttempts','pendingAttempts','retryCovered','knownRetries','retries','paired','positiveCached'] as const;
 const shares=['cachedShare','coveredCachedShare','hitRequestShare','coveredHitRequestShare','minHitRequestShare'] as const;
 return {v:1,unit:'tokens',...Object.fromEntries(integerFields.map(k=>[k,countOrNull(t[k])])),
  reports:Object.fromEntries(usageStatuses.map(k=>[k,countOrNull(dict(t.reports)[k])])),
  full:table('full'),lowerBound:table('lowerBound'),covered:table('covered'),
  overflow:Object.fromEntries(fieldNames.map(k=>[k,typeof flag[k]==='boolean'?flag[k]:null])),
  ...Object.fromEntries(shares.map(k=>[k,ratio(t[k])]))};
}
