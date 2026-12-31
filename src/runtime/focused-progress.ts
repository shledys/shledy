import type {JsonObject,StoredEvent} from '../contracts/index.js';
import {canChange,digest} from '../workspace/policy.js';
import {FOCUSED_ACTION_NOTE} from '../context/history-marker.js';
import {cycleProgress,goalKind} from './progress.js';
import {classifyIntent} from './intent.js';

export {FOCUSED_ACTION_NOTE};
export const FOCUSED_CYCLE_RULE=' Batch independent evidence. For requested changes, choose a justified revision-bound edit or the specific missing evidence; never guess. Verify only when permitted; otherwise report unverified.';
type Goal='change'|'read-only'|'unknown';
type Opt={profile:'edit'|'lean';deadlineMs?:number;allowUnverifiedPatch?:boolean};
export type FocusInputs={now?:number;goalMode?:'legacy'|'focused';loopMode?:'legacy'|'focused';hasSafeVerification?:boolean;hasDiff?:boolean;status?:string};
export type Span=[number,number];
type Call={name:string;args:JsonObject};
type Group={turn:string;at:number|null;calls:Map<string,Call>;closed:Set<string>;research:boolean;newEvidence:boolean;insufficient:boolean;targetOverlap:boolean;forced:boolean;onlyRepeat:boolean};
export const obj=(v:unknown):v is JsonObject=>typeof v==='object'&&v!==null&&!Array.isArray(v);
export const nat=(v:unknown):v is number=>typeof v==='number'&&Number.isSafeInteger(v)&&v>=0;
export const rev=(v:unknown):v is string=>typeof v==='string'&&/^[a-f0-9]{64}$/u.test(v);
export const writable=(p:string)=>{try{return canChange(p);}catch{return false;}};
export const isFocusedNote=(v:unknown)=>obj(v)&&v.type==='message'&&v.role==='developer'&&v.content===FOCUSED_ACTION_NOTE;
export function addSpan(map:Map<string,Span[]>,k:string,a:number,b:number){
 const rows=map.get(k)??[];let over=0;for(const [lo,hi] of rows)over+=Math.max(0,Math.min(hi,b)-Math.max(lo,a)+1);
 const out:Span[]=[];for(const [lo,hi] of [...rows,[a,b] as Span].sort((x,y)=>x[0]-y[0])){const last=out.at(-1);if(last&&lo<=last[1]+1)last[1]=Math.max(last[1],hi);else out.push([lo,hi]);}
 map.set(k,out);return {fresh:b-a+1-over,over};
}
export const hasSpan=(map:Map<string,Span[]>,k:string,a:number,b:number)=>(map.get(k)??[]).some(([lo,hi])=>lo<=a&&hi>=b);
export function targets(task:string,stage14=false):string[]{
 if(stage14){
  const quoted:string[]=[];const unquoted=task.replace(/["'«]([^"'«»\r\n]{1,160}\.(?:[cm]?[jt]sx?|gd|py|json|cfg|conf|ini|txt|md|yaml|toml))["'»]/giu,(_whole:string,path:string)=>{quoted.push(path);return ' ';});
  const hits=[...targets(unquoted),...(unquoted.match(/[\p{L}\p{N}_./-]+\.(?:cfg|conf|ini|txt)\b/giu)??[]),...quoted];
  return [...new Set(hits.map(s=>s.replace(/^\.\//,'')).filter(writable))].slice(0,32);
 }
 // User-task hints only. Unrecognized/ambiguous targets suppress confidence; this
 // does not authorize any path. Internal strings are not part of the metrics.
 return [...new Set((task.match(/[\p{L}\p{N}_./-]+\.(?:[cm]?[jt]sx?|gd|py|rs|go|cs|c|cpp|h|hpp|java|kt|swift|rb|php|lua|dart|sql|vue|svelte|html|css|scss|json|yaml|toml|md)\b/giu)??[]).map(s=>s.replace(/^\.\//,'')).filter(x=>writable(x)))].slice(0,32);
}
export const eligible=(wanted:string[],p:string)=>wanted.length===0||wanted.some(t=>t===p||!t.includes('/')&&p.endsWith('/'+t));
export function receiptRanges(p:JsonObject){
 if(!Array.isArray(p.evidence)||p.evidence.length>256||!obj(p.revisions)||p.status!=='ok')return [];
 const a:{p:string;r:string;lo:number;hi:number}[]=[];for(const e of p.evidence){
  if(!obj(e)||e.complete!==true||typeof e.path!=='string'||!rev(e.revision)||p.revisions[e.path]!==e.revision||!nat(e.startLine)||e.startLine<1||!nat(e.endLine)||e.endLine<e.startLine||e.endLine>10_000_000)return [];
  a.push({p:e.path,r:e.revision,lo:e.startLine,hi:e.endLine});}
 return a;
}
export function physical(report:JsonObject){
 const total=nat(report.physicalAttempts)?report.physicalAttempts:null,rows=report.attempts;
 if(total===null||!Array.isArray(rows)||rows.length!==total||rows.some(x=>!obj(x)||typeof x.turnId!=='string'))return {total,valid:false,rows:[] as JsonObject[]};
 return {total,valid:true,rows:rows as JsonObject[]};
}
export function atResponse(e:StoredEvent,a:JsonObject[]){
 const found=a.map((r,i)=>({r,at:i+1})).filter(x=>x.r.turnId===e.turnId),exact=found.filter(x=>x.r.responseId===e.payload.responseId&&typeof e.payload.responseId==='string');
 return exact.length===1?exact[0]!.at:exact.length===0&&found.length===1?found[0]!.at:null;
}
export function intentAttempts(e:StoredEvent,a:JsonObject[],events:readonly StoredEvent[]){
 const id=e.sessionId+':'+e.seq,found=a.map((r,i)=>({r,at:i+1})).filter(x=>x.r.turnId===e.turnId&&x.r.reserveEventId===id);
 if(found.length)return found.map(x=>x.at);
 // Legacy/synthetic receipts with no intent identifier can only be associated
 // when the turn had exactly one durable intent and one physical reservation.
 const same=a.map((r,i)=>({r,at:i+1})).filter(x=>x.r.turnId===e.turnId);
 return same.length===1&&same[0]!.r.reserveEventId==null&&events.filter(x=>x.kind==='request.sent'&&x.turnId===e.turnId).length===1?[same[0]!.at]:[];
}
export const DENIED=new Set(['PROTECTED','PATH_DENIED','EACCES','EPERM','PERMISSION_DENIED','SANDBOX_UNAVAILABLE','RUNNER_UNAVAILABLE_OR_PATCH_ONLY','INVALID_ARGUMENT']);
export const CONFLICT=new Set(['STALE','STALE_REVISION','REVISION_MISMATCH','PARTIAL','REPLAY_DIVERGED']);
export const code=(p:JsonObject)=>typeof p.data==='object'&&obj(p.data)&&typeof p.data.code==='string'?p.data.code:typeof p.output==='string'?p.output.match(/^[A-Z_]{2,60}(?=[:\s]|$)/)?.[0]??'':'';
/** Deterministic local observations, not a correctness oracle or a permit. */
export function focusedCycleProgress(events:readonly StoredEvent[],task:string,options:Opt,windowId:string,report:JsonObject,inputs:FocusInputs={}){
 const intent=classifyIntent(task),goalInitial=inputs.goalMode==='legacy'?goalKind(task):intent.goal,wanted=targets(task);
 let goal:Goal=goalInitial,goalReason:string=inputs.goalMode==='legacy'?'legacy':intent.reason;
 const ledger=physical(report),remaining=nat(report.remainingRequests)?report.remainingRequests:null;
 const captured=new Set<string>(),identities=new Set<string>(),history=new Map<string,Span[]>(),visible=new Map<string,Span[]>(),literal=new Map<string,Span[]>(),latest=new Map<string,string>();
 const readyPaths=new Map<string,string>(),callLiterals=new Map<string,ReturnType<typeof receiptRanges>>();
 let current='',userSeen=false,g:Group|undefined,denied=false,conflict=false,verificationFailed=false,terminal=false,
     overLimit=false,missingSinceTarget=false,lastMutation:'attempt'|'applied'|'verification'|null=null;
 let editRequests=0,appliedEdits=0,verificationReceipts=0,firstEditAttemptAt:number|null=null,firstAppliedEditAt:number|null=null,firstVerificationAt:number|null=null;
 let newResearchResults=0,repeatedResearchResults=0,insufficientResearchResults=0,newRelevantResearchResults=0,overlapResearchResults=0,newResearchBytes=0,unknownResearchBytes=0,
     newRanges=0,repeatedRanges=0,overlapRanges=0,relevantNewLines=0,overlappingLines=0,researchTurns=0,noProgressTurns=0,consecutiveRepeatTurns=0;
 let lastNewDataAt:number|null=null,lastRepeatAt:number|null=null,remindersCalculated=0,remindersIncluded=0,remindersSent=0,
     firstReminderCalculatedAt:number|null=null,firstReminderIncludedAt:number|null=null,firstReminderSentAt:number|null=null,reminderCarryingRequests=0;
 const reset=()=>{visible.clear();literal.clear();readyPaths.clear();callLiterals.clear();latest.clear();noProgressTurns=0;consecutiveRepeatTurns=0;missingSinceTarget=false;};
 const ready=()=>{if(overLimit||denied||!readyPaths.size)return false;if(!wanted.length)return true;
  return wanted.every(x=>[...readyPaths.keys()].filter(p=>eligible([x],p)).length===1);};
 const finish=()=>{if(!g)return;
  const closed=g.at!==null&&g.calls.size>0&&g.calls.size===g.closed.size;
  if(g.research&&closed)researchTurns++;
  if(closed&&g.research&&ready()&&!g.newEvidence&&!g.insufficient&&!g.forced&&g.targetOverlap){noProgressTurns++;consecutiveRepeatTurns=g.onlyRepeat?consecutiveRepeatTurns+1:0;missingSinceTarget=false;}
  else{noProgressTurns=0;consecutiveRepeatTurns=0;if(g.research&&g.insufficient)missingSinceTarget=true;else if(g.newEvidence)missingSinceTarget=false;}
  g=undefined;
 };
 for(const e of events){
  const p=e.payload;
  if(current!==e.windowId){finish();reset();current=e.windowId;}
  if(e.kind==='user.message'){if(userSeen){goal='unknown';goalReason='additional-user-instruction';reset();}userSeen=true;continue;}
  if(e.kind==='checkpoint'){finish();reset();continue;}
  if(e.kind==='request.sent'){
   finish();const marked=Array.isArray(p.optional)&&p.optional.some(isFocusedNote);
   const has=p.focusedReminderIncluded===true||marked&&p.focusedReminderIncluded!==false,calc=p.focusedReminderCalculated===true||marked,attempts=intentAttempts(e,ledger.rows,events),at=attempts[0]??null;
   if(calc){remindersCalculated++;firstReminderCalculatedAt??=at;}
   if(has){if(marked||!remindersIncluded){remindersIncluded++;firstReminderIncludedAt??=at;}if(attempts.length){reminderCarryingRequests+=attempts.length;if(!remindersSent){remindersSent=1;firstReminderSentAt=at;}}}
   continue;
  }
  if(e.kind==='model.failed'){finish();noProgressTurns=0;consecutiveRepeatTurns=0;continue;}
  if(e.kind==='model.completed'){
   finish();const at=atResponse(e,ledger.rows),calls=new Map<string,Call>();
   for(const x of Array.isArray(p.output)?p.output:[]){if(!obj(x)||x.type!=='function_call'||typeof x.call_id!=='string'||typeof x.name!=='string')continue;
    if(x.name==='edit'){if(editRequests++===0)firstEditAttemptAt=at;lastMutation='attempt';}
    let args:JsonObject={};try{const a:unknown=typeof x.arguments==='string'?JSON.parse(x.arguments):null;if(obj(a))args=a;}catch{/* unproved */}
    calls.set(x.call_id,{name:x.name,args});}
   terminal=calls.size===0;
   g={turn:e.turnId,at,calls,closed:new Set(),research:calls.size>0&&[...calls.values()].every(x=>x.name==='read'||x.name==='search'),newEvidence:false,insufficient:false,targetOverlap:false,forced:false,onlyRepeat:true};continue;
  }
  if(e.kind!=='tool.result'||!g||g.turn!==e.turnId||typeof p.callId!=='string'||g.closed.has(p.callId))continue;
  const c=g.calls.get(p.callId);if(!c)continue;g.closed.add(p.callId);
  const d=obj(p.data)?p.data:{},why=code(p);
  if(p.status==='unknown'||p.status==='rejected'&&DENIED.has(why))denied=true;
  if(c.name==='edit'||c.name==='exec'){
   if(CONFLICT.has(why))conflict=true;
   if(c.name==='edit'&&p.status==='applied'||c.name==='exec'&&p.status==='ok'&&nat(d.importedFiles)&&d.importedFiles>0){if(appliedEdits++===0)firstAppliedEditAt=g.at;lastMutation='applied';conflict=false;}
   reset();continue;
  }
  if(c.name==='verify'){if(verificationReceipts++===0)firstVerificationAt=g.at;verificationFailed=p.status!=='ok'||p.exitCode!==0;lastMutation='verification';continue;}
  if(c.name!=='read'&&c.name!=='search')continue;
  const fmt=d.presentation,rows=receiptRanges(p);
  g.forced||=c.args.forceFull===true;
  if(typeof p.output==='string'){
   const k=rev(d.artifactId)?String(d.artifactId):typeof d.artifactId==='string'&&/^art_[a-f0-9]{64}$/.test(d.artifactId)?d.artifactId:digest(p.output);
   if(!captured.has(k)){captured.add(k);newResearchBytes+=nat(d.artifactBytes)?d.artifactBytes:Buffer.byteLength(p.output);}
  }else unknownResearchBytes++;
  if(history.size>4096||visible.size>4096||captured.size>8192){overLimit=true;reset();g.insufficient=true;insufficientResearchResults++;continue;}
  const key=digest(JSON.stringify([c.name,c.name==='search'?[c.args.query??null,c.args.path??null,c.args.from??null]:null,rows,d.artifactId??(typeof p.output==='string'?digest(p.output):null)]));
  let fresh=0,over=0,localFresh=0;const same=identities.has(key);identities.add(key);
  if(rows.length){
   for(const a of rows){
    const k=a.p+'\0'+a.r,changed=latest.has(a.p)&&latest.get(a.p)!==a.r;
    if(changed){readyPaths.delete(a.p);for(const m of [visible,literal])for(const old of m.keys())if(old.startsWith(a.p+'\0'))m.delete(old);g.newEvidence=true;}
    latest.set(a.p,a.r);
    const q=addSpan(history,k,a.lo,a.hi),v=addSpan(visible,k,a.lo,a.hi);fresh+=q.fresh;over+=q.over;localFresh+=v.fresh;
    if(q.fresh)newRanges++;if(q.over&&q.fresh)overlapRanges++;if(q.over&&!q.fresh)repeatedRanges++;
    if(hasSpan(literal,k,a.lo,a.hi)&&eligible(wanted,a.p))g.targetOverlap=true;
    // Search lines may suggest a dependency, but not establish a writable target.
    // Focused partial results only contribute their actual literal ranges.
    if(c.name==='read'&&p.complete===true&&fmt===undefined&&writable(a.p)&&typeof p.output==='string'&&p.output.length>0&&
       (d.format==='read-ranges-v1'||rows.length===1&&c.args.path===a.p)){
     addSpan(literal,k,a.lo,a.hi);if(eligible(wanted,a.p))readyPaths.set(a.p,a.r);
    }
   }
   if(c.name==='read'&&p.complete===true&&fmt===undefined)callLiterals.set(p.callId,rows);
  }else if(c.name==='read'&&fmt==='visible-reference'){
   const refs=Array.isArray(d.previousCallIds)?d.previousCallIds:typeof d.previousCallId==='string'?[d.previousCallId]:[];
   const known=refs.map(x=>typeof x==='string'?callLiterals.get(x):undefined),prior=known.flatMap(x=>x??[]);
   // Only exact, acknowledged literal in the current window. Never reconstruct
   // omitted text from the pointer; it is an observation of repeated research.
   if(refs.length&&known.every(x=>!!x?.length)&&prior.length&&prior.every(a=>latest.get(a.p)===a.r&&hasSpan(literal,a.p+'\0'+a.r,a.lo,a.hi))){
    g.targetOverlap||=prior.some(a=>eligible(wanted,a.p));over=prior.reduce((n,a)=>n+a.hi-a.lo+1,0);
   }
  }
  const insufficient=p.status!=='ok'||(!rows.length&&over===0)||p.complete!==true&&fmt!=='visible-reference'&&fmt!=='visible-overlap';
  if(insufficient){insufficientResearchResults++;g.insufficient=true;}
  else if(same||fmt==='visible-reference'&&over>0){repeatedResearchResults++;lastRepeatAt=g.at;}
  else {newResearchResults++;lastNewDataAt=g.at;}
  g.onlyRepeat&&=!insufficient&&(same||fmt==='visible-reference'&&over>0);
  if(over){overlapResearchResults++;overlappingLines+=over;}
  if(fresh){newRelevantResearchResults++;relevantNewLines+=fresh;lastNewDataAt=g.at;}
  if(fresh||localFresh){g.newEvidence=true;}
 }
 finish();
 const sameWindow=current===windowId,usable=ready()&&sameWindow;
 const verifyPermitted=inputs.hasSafeVerification!==false&&options.allowUnverifiedPatch!==true&&!intent.constraints?.noExecution&&!intent.constraints?.noTests;
 const need=verifyPermitted?2:1;
 const deadline=nat(report.deadlineMs)?report.deadlineMs:options.deadlineMs;
 const expired=(typeof deadline==='number'&&deadline<=(inputs.now??Date.now())+1000)||(nat(report.remainingMs)&&report.remainingMs<=1000)||report.pauseReason==='deadline';
 let decisionReason:string;
 if(goal!=='change')decisionReason='goal-uncertain';
 else if(options.profile!=='edit')decisionReason='profile';
 else if(denied||conflict||report.pauseReason==='subscription'||terminal)decisionReason='blocked';
 else if(editRequests||appliedEdits||verificationReceipts)decisionReason='previous-edit';
 else if(remindersSent||remindersIncluded>0&&events.some(e=>e.kind==='request.sent'&&e.windowId===windowId&&Array.isArray(e.payload.optional)&&e.payload.optional.some(isFocusedNote)))decisionReason='note-already-shown';
 else if(!ledger.valid||remaining===null||remaining<need||ledger.total===null||ledger.total<2)decisionReason='budget';
 else if(expired)decisionReason='deadline';
 else if(!usable||missingSinceTarget)decisionReason='no-evidence';
 else if(noProgressTurns<1)decisionReason='productive-research';
 else decisionReason='ready-stalled';
 let reminder=decisionReason==='ready-stalled';
 if(inputs.loopMode==='legacy')reminder=cycleProgress(events,task,options,windowId,report,goal).reminder;
 const state=inputs.status==='completed'||inputs.status==='unverified_patch'||terminal?'result':inputs.status==='cancelled'||inputs.status==='failed'||denied?'blocked':conflict?'conflict':lastMutation==='verification'?'verification':
   inputs.hasDiff===true&&appliedEdits>0?'applied':lastMutation==='applied'?(inputs.hasDiff===false?'attempt':'applied'):lastMutation==='attempt'?'attempt':usable?'ready':'investigation';
 return {reminder,metrics:{v:2,goal,goalReason,state,decisionReason,physicalRequests:ledger.total,remainingRequests:remaining,
   newResearchResults,repeatedResearchResults,insufficientResearchResults,newRelevantResearchResults,overlapResearchResults,newResearchBytes:unknownResearchBytes?null:newResearchBytes,
   unknownResearchBytes,newRanges,repeatedRanges,overlapRanges,relevantNewLines,overlappingLines,researchTurns,noProgressTurns:sameWindow?noProgressTurns:0,
   consecutiveRepeatTurns:sameWindow?consecutiveRepeatTurns:0,lastNewDataAt,lastRepeatAt,evidence:usable?'revisioned-read':'insufficient',
   editRequests,firstEditAttemptAt,appliedEdits,firstAppliedEditAt,verificationReceipts,firstVerificationAt,verificationFailed,
   reminders:remindersSent,remindersCalculated,remindersIncluded,remindersSent,firstReminderCalculatedAt,firstReminderIncludedAt,firstReminderSentAt,reminderCarryingRequests,verifyPermitted}};
}
