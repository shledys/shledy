/** Stage 7: local wire diagnostics are measured in UTF-8 bytes; usage is exclusively
 * provider-reported. No byte-to-token conversion, estimated quota, or billing rules. */
import {projectUsage,summarizeUsage,type UsageTraceRow,type UsageStatus} from './usage.js';
import {readWireShape,type WireShapeV1} from '../provider/wire-shape.js';
import type {CacheObservationV1,CachePolicy,RawUsage} from '../contracts/index.js';
import {isCachePolicy} from '../contracts/cache-policy.js';

const keys=['input','cached','uncached','output','reasoning','write','total'] as const;
type Field=typeof keys[number];
type Counters=Record<Field,number|null>;
type Outcome='pending'|'completed'|'failed'|'incomplete'|'unknown';
const reasons=new Set(['new-session','checkpoint','branch-change','settings-change','tool-schema-change','developer-change','history-change','append','unchanged','unknown']);
const partKeys=['settings','tools','developer','history','addition'] as const;
type Sizes={commonPrefixBytes:number|null;newBytes:number|null};
const object=(x:unknown):x is Record<string,unknown>=>typeof x==='object'&&x!==null&&!Array.isArray(x);
const uint=(x:unknown):x is number=>typeof x==='number'&&Number.isSafeInteger(x)&&x>=0;
const num=(n:unknown):number|null=>uint(n)?n:null;
const safeAdd=(a:number,b:number):number|null=>Number.isSafeInteger(a+b)?a+b:null;
function subset(n:unknown,parent:unknown){if(!uint(n))return null;
 if(parent!==undefined&&parent!==null&&(!uint(parent)||n>parent))return null; return n;}
export function tokenCounters(x:unknown):Counters{
 const u=object(x)?x:{},i=num(u.input_tokens),o=num(u.output_tokens);
 const id=object(u.input_tokens_details)?u.input_tokens_details:{},od=object(u.output_tokens_details)?u.output_tokens_details:{};
 const c=subset(id.cached_tokens,u.input_tokens),r=subset(od.reasoning_tokens,u.output_tokens);
 const w=u.cache_write_tokens,inner=id.cache_write_tokens;
 const write=w==null?subset(inner,u.input_tokens):inner!=null&&inner!==w?null:subset(w,u.input_tokens);
 const acceptedWrite=write!==null&&i!==null&&c!==null&&write>i-c?null:write;
 return {input:i,cached:c,uncached:i!==null&&c!==null?i-c:null,output:o,reasoning:r,
  write:acceptedWrite,total:i!==null&&o!==null?safeAdd(i,o):null};
}
export type LocalObservationMeta={v:1;sequence:number;first:boolean;reason:string;policy:CachePolicy;commonPrefixBytes:number|null;newBytes:number|null;unit:'utf8-bytes';parts?:Record<string,Sizes>;wire?:WireShapeV1};
/** Allowlist all printable fields. No labels, identifiers, source text, hashes, or headers escape. */
export function observationMeta(x:unknown):LocalObservationMeta|null{
 if(!object(x)||x.v!==1||!uint(x.sequence)||x.sequence<1||typeof x.first!=='boolean'||x.unit!=='utf8-bytes'||!isCachePolicy(x.policy))return null;
 const wire=readWireShape(x.wire);
 const sizes=(s:Record<string,unknown>):Sizes=>({commonPrefixBytes:num(s.commonPrefixBytes),newBytes:num(s.newBytes)});
 const parts:Record<string,Sizes>={};if(object(x.parts))for(const k of partKeys){const p=x.parts[k];if(object(p))parts[k]=sizes(p);}
 return {v:1,sequence:x.sequence,first:x.first,reason:typeof x.reason==='string'&&reasons.has(x.reason)?x.reason:'unknown',policy:x.policy as CachePolicy,unit:'utf8-bytes',...sizes(x),...(wire?{wire}:{}),...(Object.keys(parts).length?{parts}:{})};
}
/** Input rows in reservation order. Local IDs only link attempts / logical turns, not public outputs. */
export type CacheRow=Pick<CacheObservationV1,'attemptId'|'turnId'|'sessionId'|'usage'>&Partial<Omit<CacheObservationV1,'attemptId'|'turnId'|'sessionId'|'usage'>>&{outcome?:Outcome;retry?:boolean|null;usageInvalid?:boolean;disposition?:'duplicate'|'conflict'|null;responseIdentity?:UsageTraceRow['responseIdentity']};
type PublicRow=UsageTraceRow&{wire?:WireShapeV1;sequence:number;turn:number;first:boolean;policy:CachePolicy|null;reason:string;unit:'utf8-bytes';commonPrefixBytes:number|null;newBytes:number|null;parts:Record<string,Sizes>|null;outcome:Outcome|null};
function summarizeSlice(rows:readonly PublicRow[]){
 const known={} as Counters,full={} as Counters,count={} as Record<Field,number>,missing={} as Record<Field,number>;
 for(const k of keys){let sum:number|null=0,n=0;for(const row of rows){const v=row[k];if(v!==null){n++;if(sum!==null)sum=safeAdd(sum,v);}}
  known[k]=n===0?null:sum;full[k]=n>0&&n===rows.length?sum:null;count[k]=n;missing[k]=rows.length-n;}
 const hits=rows.filter(r=>r.cached!==null&&r.cached>0).length; let paired=0,pairedInput:number|null=0,pairedCached:number|null=0;
 for(const r of rows)if(r.input!==null&&r.cached!==null){paired++;if(pairedInput!==null)pairedInput=safeAdd(pairedInput,r.input);if(pairedCached!==null)pairedCached=safeAdd(pairedCached,r.cached);}
 return {attempts:rows.length,known,full,coverage:{...count,paired},missing,hitRequests:hits,hitRequestDenominator:count.cached,
  pairedInput:paired?pairedInput:null,pairedCached:paired?pairedCached:null,
  cachedShare:pairedInput!==null&&pairedInput>0&&pairedCached!==null?pairedCached/pairedInput:null,hitRequestShare:count.cached?hits/count.cached:null};
}
export function summarizeCache(observations:readonly CacheRow[]){
 const byTurn:PublicRow[]=[],sessions=new Map<string,{rows:PublicRow[];turns:Map<string,number>}>(),seen=new Map<string,string>();
 for(const x of observations){if(typeof x.sessionId!=='string'||typeof x.turnId!=='string'||typeof x.attemptId!=='string')throw Error('Missing cache linkage');
  const projected=projectUsage(x.usage),raw=x.disposition?null:projected.usage;
  const meta=observationMeta(x),c=tokenCounters(raw),outcome=x.outcome&&['pending','completed','failed','incomplete','unknown'].includes(x.outcome)?x.outcome:null;
  const usageStatus:UsageStatus=x.disposition??((projected.invalid||x.usageInvalid===true)?'invalid':raw===null?'missing':
   c.input!==null&&c.cached!==null&&c.output!==null&&c.reasoning!==null&&c.total!==null?'complete':'partial');
  const retry=typeof x.retry==='boolean'?x.retry:null,responseIdentity=x.responseIdentity??(outcome==='completed'?'unidentified':null);
  const signature=JSON.stringify([x.sessionId,x.turnId,x.windowId??null,outcome,meta,c,retry,responseIdentity,usageStatus]);const previous=seen.get(x.attemptId);if(previous!==undefined){if(signature!==previous)throw Error('Conflicting cache observation for an attempt');continue;}seen.set(x.attemptId,signature);
  const s=sessions.get(x.sessionId)??{rows:[],turns:new Map<string,number>()};sessions.set(x.sessionId,s);
  let turn=s.turns.get(x.turnId);if(turn===undefined){turn=s.turns.size+1;s.turns.set(x.turnId,turn);}
  const row:PublicRow={...c,turn,retry,responseIdentity,usageStatus,...(meta?.wire?{wire:meta.wire}:{}),sequence:meta?.sequence??s.rows.length+1,first:turn===1,policy:meta?.policy??null,reason:meta?.reason??'unknown',unit:'utf8-bytes',
   commonPrefixBytes:meta?.commonPrefixBytes??null,newBytes:meta?.newBytes??null,parts:meta?.parts??null,outcome};s.rows.push(row);byTurn.push(row);
 }
 const long=[...sessions.values()].filter(s=>s.turns.size>=12);
 return {v:1 as const,...summarizeSlice(byTurn),stage8:summarizeUsage(byTurn),byTurn,observationCount:byTurn.filter(r=>r.policy!==null).length,knownUsageRows:byTurn.filter(r=>keys.some(k=>r[k]!==null)).length,
  completedAttempts:byTurn.filter(r=>r.outcome==='completed').length,failedAttempts:byTurn.filter(r=>r.outcome==='failed').length,incompleteAttempts:byTurn.filter(r=>r.outcome==='incomplete').length,
  unknownOutcomes:byTurn.filter(r=>r.outcome==='unknown').length,inFlight:byTurn.filter(r=>r.outcome==='pending').length,
  firstTurns:summarizeSlice(byTurn.filter(r=>r.first)),continuations:summarizeSlice(byTurn.filter(r=>!r.first)),longSessions:{sessionCount:long.length,minimumDistinctTurns:12,...summarizeSlice(long.flatMap(s=>s.rows))},
  // A completed response is not a completed task, much less an independently verified one.
  completedTasks:null,verifiedSolutions:null,toolActions:null as number|null};
}
