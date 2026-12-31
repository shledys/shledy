import {resolveLineEdit} from './compact-edits.js';
/** Stage 14's post-write observer. It can request a next step, never execute it,
 * grant an edit, certify behavior, manufacture assistant text or bypass a budget.
 * The Stage 12 receipt and snapshot verifier remain authoritative. */
import type {JsonObject,StoredEvent} from '../contracts/index.js';
import {readResolvedReceipt,type WriteRange} from '../context/resolved-receipt.js';
import {visibleEditSpans} from '../context/visible-read.js';
import {object} from './projection.js';
import {isDigest} from './verification.js';
import {resolvedScope,type Resolution} from './resolution.js';

type Action='continue'|'edit'|'narrow-read'|'verify'|'repair'|'clarify'|'final-text';
export type WrittenFile={path:string;revision:string;lastWriteSeq:number};
export type Stage14Completion={
 v:1;action:Action;reason:string;firstEditSeq:number|null;lastEditSeq:number|null;edits:number;appliedOperations:number;
 files:WrittenFile[];remainingNamedFiles:number|null;checks:string;needsReadback:boolean;needsModelText:true;
 open:string[];readback:{path:string;startLine:number|null;endLine:number|null}|null;
};
type Call={name:string;args:JsonObject;turn:string;seq:number};
type Tracked=WrittenFile&{ranges:WriteRange[];missingRanges:boolean};
type Seen={path:string;rev:string;lo:number;hi:number;seq:number;window:string};
type Facts={count:number;operations:number;first:number|null;last:number|null;files:Map<string,Tracked>;reads:Seen[];duplicate:boolean};
const initial=():Facts=>({count:0,operations:0,first:null,last:null,files:new Map(),reads:[],duplicate:false});
const marker=(x:unknown)=>object(x)&&x.v===1&&isDigest(x.before)&&isDigest(x.after)&&(x.before!==x.after||x.reconciled===true);

/** Projection from existing durable facts, not new mutable state. Model-written text,
 * tool stdout and bare revisions are never accepted as an edit or a readback. */
function facts(events:readonly StoredEvent[],readbacks:ReadonlySet<string>):Facts{
 const f=initial(),calls=new Map<string,Call>(),done=new Set<string>(),scope=events[0];let high=0;
 for(const event of events){
  if(!scope||event.sessionId!==scope.sessionId||event.branchId!==scope.branchId||!Number.isSafeInteger(event.seq)||event.seq<=high){f.duplicate=true;continue;}
  high=event.seq;const p=event.payload;
  if(event.kind==='model.completed'&&Array.isArray(p.output)){
   for(const i of p.output){
    if(!object(i)||i.type!=='function_call'||typeof i.call_id!=='string'||typeof i.arguments!=='string'||typeof i.name!=='string')continue;
    if(i.name!=='edit'&&(i.name!=='read'||!readbacks.size))continue;
    if(calls.has(i.call_id)){f.duplicate=true;continue;}
    try{const a:unknown=JSON.parse(i.arguments);if(object(a)){
     const call=resolveLineEdit({callId:i.call_id,name:i.name,args:a},p.lineBindings);
     if(call||p.lineBindings===undefined)calls.set(i.call_id,{name:i.name,args:call?.args??a,turn:event.turnId,seq:event.seq});
    }}catch{/* no trusted operation */}
   }
   continue;
  }
  if(event.kind!=='tool.result'||typeof p.callId!=='string')continue;
  const c=calls.get(p.callId);if(!c||c.turn!==event.turnId||c.seq>=event.seq)continue;
  if(done.has(p.callId)){f.duplicate=true;continue;}done.add(p.callId);
  if(c.name==='read'&&p.status==='ok'&&typeof c.args.path==='string'&&f.files.has(c.args.path)&&readbacks.has(c.args.path)){
   for(const s of visibleEditSpans(p)){
    if(s.path===c.args.path)f.reads.push({path:s.path,rev:s.revision,lo:s.startLine,hi:s.endLine,seq:event.seq,window:event.windowId});
   }
   continue;
  }
  if(c.name!=='edit'||p.status!=='applied'||p.complete!==true||!marker(p.resolvedWriteBinding))continue;
  const receipt=readResolvedReceipt(p),ops=c.args.operations;
  if(!receipt||receipt.truncated||receipt.unknown||receipt.rejected||!Array.isArray(ops)||!ops.length||receipt.applied!==ops.length)continue;
  const wanted=new Map<string,number>();
  for(const op of ops)if(object(op)&&typeof op.path==='string')wanted.set(op.path,(wanted.get(op.path)??0)+1);
  if(receipt.files.length!==wanted.size||receipt.files.some(x=>x.state!=='applied'||!isDigest(x.revision)||wanted.get(x.path)!==x.operations))continue;
  f.count++;f.operations+=receipt.applied;f.first??=event.seq;f.last=event.seq;
  for(const x of receipt.files)f.files.set(x.path,{path:x.path,revision:x.revision!,lastWriteSeq:event.seq,ranges:x.ranges,missingRanges:x.omittedRanges>0});
 }
 return f;
}

/** Narrow positive owner grammar, not a classifier of general prose. Project text,
 * fenced examples, quoted instructions and negative/conditional clauses do not
 * create obligations. Only a readback of an actually edited path is deduced.
 * Arbitrary semantic acceptance requests still require the agent and/or owner. */
function ownerReadbacks(task:string):string[]{
 if(task.length>128*1024)return [];
 const out=new Set<string>();let fence='';
 for(const raw of task.split(/\r?\n/u)){
  const line=raw.trim();const q=/^(?:\x60{3,}|~{3,})/u.exec(line)?.[0];
  if(q){if(!fence)fence=q;else if(q[0]===fence[0]&&q.length>=fence.length)fence='';continue;}
  if(fence||!line||line.startsWith('>'))continue;
  for(const clause of line.split(/;\s*|[.!?](?:\s+|$)/u)){
   const m=/^\s*(?:(?:after (?:the (?:edit|change|patch)|editing|applying the patch)|после (?:правки|изменения|записи)|після (?:зміни|запису))\s*[,—:-]?\s*)?(?:then\s+|затем\s+|потім\s+)?(?:read\s+back|re-?read|перечитай(?:те)?|повторно прочитай(?:те)?|перечитай(?:те)? ще раз)\s+(?:the file\s+|файл\s+)?(?:"([^"\r\n]+)"|'([^'\r\n]+)'|\x60([^\x60\r\n]+)\x60|([\p{L}\p{N}_./-]+\.[\p{L}\p{N}]+))\s*$/iu.exec(clause);
   const path=m?.[1]??m?.[2]??m?.[3]??m?.[4];if(path&&out.size<32)out.add(path);
  }
 }
 return [...out];
}
function missingSpan(r:Tracked,reads:Seen[],window:string){
 const pieces=reads.filter(x=>x.path===r.path&&x.rev===r.revision&&x.seq>r.lastWriteSeq&&x.window===window).sort((a,b)=>a.lo-b.lo);
 if(r.missingRanges||!r.ranges.length)return {path:r.path,startLine:null,endLine:null}; // no invented location
 for(const range of r.ranges){
  let n=range.startLine;
  for(const x of pieces){if(x.hi<n)continue;if(x.lo>n)break;n=x.hi+1;if(n>range.endLine)break;}
  if(n<=range.endLine)return {path:r.path,startLine:n,endLine:range.endLine};
 }
 return null;
}

/** Uses Stage 12's current diff/revision and proof classification; it must not be
 * called with a stale persisted Resolution in lieu of today's checked snapshot. */
export function stage14Completion(events:readonly StoredEvent[],r:Resolution|null,task:string):Stage14Completion{
 const requested=new Set(ownerReadbacks(task)),f=facts(events,requested),files=[...f.files.values()].map(({path,revision,lastWriteSeq})=>({path,revision,lastWriteSeq}));
 const value:Stage14Completion={v:1,action:'continue',reason:'no-confirmed-write',firstEditSeq:f.first,lastEditSeq:f.last,
  edits:f.count,appliedOperations:f.operations,files,remainingNamedFiles:r?.remainingNamedFiles??null,checks:r?.checks??'unknown',
  needsReadback:false,needsModelText:true,open:[],readback:null};
 const decide=(action:Action,reason:string,obligation?:string):Stage14Completion=>{
  value.action=action;value.reason=reason;if(obligation&&!value.open.includes(obligation))value.open.push(obligation);return value;
 };
 if(f.duplicate)return decide('clarify','inconsistent-event-provenance','journal');
 if(!r)return value;
 if(r.reason==='mutation-outcome-unknown')return decide('clarify','write-outcome-unknown','uncertain-write');
 if(r.reason==='owner-excluded-file-changed'||r.reason==='changed-or-restricted-task'&&f.count)return decide('clarify','owner-scope-changed','scope');
 if(!f.count){
  // An unchanged, checked baseline may be legitimate. Never fabricate an edit from a diff alone.
  if(r.state==='partial'&&r.attempted)return decide('narrow-read','no-confirmed-write','unsatisfied-write');
  if(r.state==='investigating'&&r.checks==='unverified'&&resolvedScope(task,true).scoped.goal==='change')
   return decide('continue','requested-change-unobserved','unsatisfied-write');
  return value;
 }
 // Record independently open items together: fixing a second file does not erase a failing
 // check or an explicit readback. The chosen action below is a priority, not an assertion of sufficiency.
 if(r.remainingNamedFiles>0)value.open.push('named-target');
 if(r.checks==='failed')value.open.push('failing-check');
 if(r.risk)value.open.push('advisory-risk');
 if(r.requiredGaps>0)value.open.push('evidence-gap');
 if(r.state==='needs-check')value.open.push('current-check');
 const window=events.at(-1)?.windowId??'';
 for(const path of requested){
  const file=f.files.get(path);if(!file)continue;
  const gap=missingSpan(file,f.reads,window);
  if(gap){value.readback=gap;value.needsReadback=true;value.open.push('explicit-readback');break;}
 }
 if(!r.currentDiff||r.state==='partial'){value.needsReadback=true;return decide('narrow-read','receipt-or-revision-no-longer-current','revision-or-write');}
 if(r.state==='required-edit'||r.remainingNamedFiles>0)return decide('edit','named-target-still-open','named-target');
 if(r.checks==='failed')return decide('repair','current-check-failed','failing-check');
 if(r.risk||r.reason==='potential-progress-defect')return decide('repair','specific-progress-risk','advisory-risk');
 if(r.requiredGaps>0){value.needsReadback=true;return decide('narrow-read','specific-evidence-gap','evidence-gap');}
 if(value.readback)return decide('narrow-read','owner-requested-readback','explicit-readback');
 if(r.state==='needs-check')return decide('verify','current-permitted-check-needed','current-check');
 if(r.state==='blocked')return decide('clarify','blocked-open-scope','scope');
 if(r.state==='check-unavailable')return decide('final-text','report-unavailable-check');
 if(r.reason==='recent-research-refusal'||r.reason==='read-path-not-permitted')return decide('clarify','specific-lookup-or-report-limit');
 if(r.state==='ready-answer')return decide('final-text','write-covered-answer-now');
 // Unknown prose is not evidence of task completion, nor a reason to force a second broad scan.
 return decide('continue','unproved-scope-review-specific-gap');
}

/** Do not append durable history or repeat a ledger in every request. Path/revision
 * pairs stay in local facts. The optional user-role item is neither authority
 * nor evidence for edit tokens. No new developer instruction or model call. */
export function stage14CompletionNote(d:Stage14Completion):string|null{
 if(!d.edits&&d.action==='continue')return null;
 const where=d.readback&&d.readback.path.length<=80?'; target='+JSON.stringify(d.readback.path)+(d.readback.startLine!==null?':'+d.readback.startLine+'-'+d.readback.endLine:''):'';
 const messages:Record<Action,string>={
  'final-text':'Give the requested final answer now with scope and limits. No routine reread.',
  'edit':'Address the outstanding file or requirement. An earlier edit is not the last edit.',
  'narrow-read':'Recover only the missing current range, then continue. A receipt is not literal edit evidence.',
  'verify':'Run the permitted project check for this revision; an older check is not current.',
  'repair':'Inspect the specific failing check or risk and correct it if justified. Do not discard earlier work.',
  'clarify':'Respect the blocker. Correct the specific gap or report it; do not scan again without a reason.',
  'continue':'Use the owner request to identify a specific remaining gap or give the requested qualified answer.'
 };
 return 'Post-write observation (not proof): '+d.reason+where+'; checks='+d.checks+'. '+messages[d.action];
}
/** Narrow veto only. Never turns a refusal, failed check, patch-only handoff or
 * an empty answer into success. Advisory quality signals remain advisory. */
export function stage14FinalGate(d:Stage14Completion,hasModelText:boolean):{pauseCode:string|null}{
 if(!hasModelText)return {pauseCode:'NO_TERMINAL_ANSWER'};
 if(d.open.some(o=>o!=='advisory-risk'&&o!=='failing-check'))return {pauseCode:'STAGE14_OPEN_OBLIGATIONS'};
 return {pauseCode:null};
}
