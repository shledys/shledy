import {isStage16OwnerWriteScope,stage16RegisteredTarget} from './stage16-owner-scope.js';
/** Resolution is a local, falsifiable observation of work, not a success oracle. */
import {isDeepStrictEqual} from 'node:util';
import type {JsonObject,RunOptions,StoredEvent,ToolCall,ToolDefinition,ToolResult,WireItem,Workspace} from '../contracts/index.js';
import {canonicalGitPath} from '../workspace/files.js';
import {readAllowedText,validateRelative} from '../workspace/policy.js';
import {readResolvedReceipt} from '../context/resolved-receipt.js';
import {classifyIntent} from './intent.js';
import {atResponse,eligible,nat,obj,physical,rev,targets,code} from './focused-progress.js';
import {resolveLineEdit} from './compact-edits.js';
import {finalText} from './projection.js';
import {currentPatch,type Proof,qualityDisposition} from './verification.js';
import {reviewDiff} from './review-diff.js';
import {assessResolvedQuality} from './quality.js';

export const RESOLUTION_RULE=' After a write, use the current write receipt and latest local resolution observation as data. When the request is covered, answer now with the actual scope and verification level. For an open risk, concrete gap or failing check, inspect or repair that point within permissions. Never treat a write or a local heuristic as proof of behavior.';
type Call={id:string;name:string;args:JsonObject;turn:string;seq:number};
const callsIn=(e:StoredEvent):Call[]=>{
 if(e.kind!=='model.completed'||!Array.isArray(e.payload.output))return [];
 const out:Call[]=[];
 for(const i of e.payload.output){if(!obj(i)||i.type!=='function_call'||typeof i.call_id!=='string'||typeof i.name!=='string'||typeof i.arguments!=='string')continue;
  try{const args:unknown=JSON.parse(i.arguments);if(obj(args)){
    const call=resolveLineEdit({callId:i.call_id,name:i.name,args},e.payload.lineBindings);
    out.push({id:i.call_id,name:i.name,args:call?.args??args,turn:e.turnId,seq:e.seq});
  }}catch{/* invalid: no evidence */}}
 return out;
};
function issued(es:readonly StoredEvent[]){const map=new Map<string,Call>();for(const e of es)for(const c of callsIn(e))map.set(c.id,c);return map;}
const terminalText=(e:StoredEvent)=>e.kind==='model.completed'&&!callsIn(e).length&&Array.isArray(e.payload.output)&&!!finalText(e.payload.output as WireItem[]).trim();
const seal=(value:unknown)=>obj(value)&&value.v===1&&rev(value.before)&&rev(value.after)?{before:value.before,after:value.after,reconciled:value.reconciled===true}:null;
const named=(p:string)=>'diff --git '+canonicalGitPath('a/'+p)+' '+canonicalGitPath('b/'+p);
const afterWrite=(es:readonly StoredEvent[])=>es.some(e=>e.kind==='tool.result'&&e.payload.resolvedWriteBinding!==undefined);
export function resolvedSchemas(defs:ToolDefinition[],enabled:boolean):ToolDefinition[]{
 if(!enabled)return defs;
 return defs.map(d=>d.name!=='search'?d:{...d,description:d.description+' forceFull:true explicitly reruns an identical search.',parameters:{...d.parameters,properties:{...(obj(d.parameters.properties)?d.parameters.properties:{}),forceFull:{type:'boolean'}}}});
}

/** Only positive, explicit change clauses yield mandatory file hints. A file the
 * owner asks us to inspect/use/leave alone is not an obligation to mutate. Unknown
 * prose does not establish a requirement and this parser grants no tool authority. */
function requiredWriteTargets(task:string,stage14=false):string[]{
 const out=new Set<string>();
 for(const clause of task.split(/(?:[;\n]|[.!?](?:\s|$))/u)){
  if(/^\s*(?:>|(?:do\s+not|don't|never|не|нехай)\s)/iu.test(clause))continue;
  const change=/(?:\b(?:fix|modify|edit|patch|correct|repair|change|update|replace|implement|adjust|refactor|rewrite|create|remove|rename|add)\b|исправ|измен|замени|обнови|реализ|добав|удали|создай|поправ|виправ|зміни|додай)/iu.exec(clause);
  if(!change||/(?:do\s+not|must\s+not|don't|never|(?:не)\s*)\s*$/iu.test(clause.slice(0,change.index)))continue;
  const governed=clause.slice(change.index).split(/\b(?:using|without|except|excluding|reference|compare|inspect|read|consult|refer|see|verify|do\s+not|don't|never|based\s+on|according\s+to|as\s+in)\b|(?:не\s+меня|не\s+измен|по\s+примеру|используя|посмотри|сравни|проговори|не\s+змін|використов)/iu,1)[0]??'';
  for(const target of targets(governed,stage14)){if(out.size>=32)break;out.add(target);}
 }
 return [...out];
}
/** Recognize a narrow, explicit exclusion (e.g. "Do not change ref.ts").
 * Never infer permission from it; unparsed negations leave intent conservative. */
export function resolvedScope(task:string,stage14=false){
 const clauses=task.split(/(?:[;\n]|[.!?](?:\s|$))/u),excluded:string[]=[],rest:string[]=[];
 for(const c of clauses){
  const m=/^\s*(?:(?:do\s+not|don't|never)\s+(?:edit|change|modify|touch|update|delete|remove)|не\s+(?:меняй|изменяй|редактируй|трогай|удаляй|змінюй))\s+(.+?)\s*$/iu.exec(c);
  if(!m){rest.push(c);continue;}
  const list=targets(m[1]!,stage14);let residual=m[1]!;
  for(const p of list)residual=residual.split(p).join('');
  if(list.length&&!residual.replace(/[\s,:'"\x60«»]+|\b(?:and|or|the|file|files)\b|(?:и|или)/giu,'')){excluded.push(...list);continue;}
  rest.push(c);
 }
 const raw=classifyIntent(task,stage14),scoped=excluded.length?classifyIntent(rest.join('. '),stage14):raw;
 return {excluded,raw,scoped,writeProhibited:raw.constraints.noTreeWrites||scoped.constraints.noTreeWrites||scoped.goal==='read-only'};
}
type DecisionInputs={task:string;options:Pick<RunOptions,'profile'|'allowUnverifiedPatch'|'stage14'|'stage14Output'|'stage16'|'stage16ExternalPatch'|'stage16OwnerWriteScope'|'compactEdits'>;diff:string;proof:Proof;safeVerify:boolean;requiredGaps:number;currentRevision:(p:string)=>Promise<string|null>;riskEnabled?:boolean};
export async function resolveWork(es:readonly StoredEvent[],x:DecisionInputs){
 const calls=issued(es),lexicalWanted=requiredWriteTargets(x.task,x.options.stage14===true&&x.options.stage14Output!==false),scope=resolvedScope(x.task,x.options.stage14===true&&x.options.stage14Output!==false),intent=scope.scoped;
 const registered=x.options.stage16===true&&x.options.stage16ExternalPatch===true&&x.options.allowUnverifiedPatch===true&&isStage16OwnerWriteScope(x.options.stage16OwnerWriteScope)?x.options.stage16OwnerWriteScope:undefined;
 const wanted=lexicalWanted.length?lexicalWanted:registered&&intent.goal==='change'&&!scope.writeProhibited?stage16RegisteredTarget(x.task,registered):lexicalWanted;
 const applied=new Map<string,string>(),awaiting=new Set<string>();let observed=0,unknown=0,rejected=0,attempted=false,forbidden=false;
 const stale=new Set<string>();let lastSeal:string|null=null,partial=false,pendingWrite=false,additional=false,users=0,lastRefusal:string|null=null;
 for(const e of es){
  if(e.kind==='user.message'){if(++users>1)additional=true;continue;}
  if(e.kind==='model.completed'&&callsIn(e).some(c=>c.name==='edit'))attempted=true;
  const p=e.payload,c=typeof p.callId==='string'?calls.get(p.callId):undefined;if(e.kind!=='tool.result'||!c||c.turn!==e.turnId)continue;
  const d=obj(p.data)?p.data:{};
  if(c.name==='exec'&&p.status!=='rejected'){applied.clear();lastSeal=null;partial=true;continue;}
  if(c.name==='edit'){
   const issuedPaths=Array.isArray(c.args.operations)?c.args.operations.flatMap(o=>obj(o)&&typeof o.path==='string'?[o.path]:[]):[];
   const receipt=readResolvedReceipt(p),binding=seal(p.resolvedWriteBinding);
   if(p.status==='unknown'){pendingWrite=true;unknown++;}if(p.status==='rejected')rejected++;
   if(!receipt||!binding||p.status!=='applied'||p.complete!==true||receipt.unknown>0||receipt.rejected>0||receipt.applied!==issuedPaths.length||receipt.truncated){
    partial=true;for(const n of issuedPaths)awaiting.add(n);
    if(p.status!=='rejected')lastSeal=null;continue;
   }
   if(binding.before===binding.after&&!binding.reconciled){partial=true;for(const n of issuedPaths)awaiting.add(n);continue;}
   lastSeal=binding.after;observed+=receipt.applied;partial=false;
   const got=new Set<string>();for(const f of receipt.files){
    if(f.state!=='applied'||!rev(f.revision)||!issuedPaths.includes(f.path))continue;
    got.add(f.path);applied.set(f.path,f.revision);awaiting.delete(f.path);stale.delete(f.path);
   }
   for(const n of issuedPaths)if(!got.has(n))awaiting.add(n);
  }else if(c.name==='read'||c.name==='search'){
   if(p.status==='rejected'||p.status==='error'){const err=code(p);lastRefusal=['PATH_DENIED','INVALID_ARGUMENT','SCHEMA_INVALID','STALE'].includes(err)?err:'OTHER_REFUSAL';}else if(p.status==='ok')lastRefusal=null;
   if(obj(p.revisions))for(const [n,v] of Object.entries(p.revisions))if(applied.has(n)&&applied.get(n)!==v){awaiting.add(n);applied.delete(n);stale.add(n);}
  }else if(c.name==='verify'&&p.status==='rejected'&&d.code==='RESOLVED_EXECUTION_DISALLOWED')forbidden=true;
 }
 const headers=new Set(x.diff.split('\n').filter(line=>line.startsWith('diff --git ')));
 const current:string[]=[];
 if(applied.size>128)partial=true;
 else for(const [p,v] of applied){try{if(headers.has(named(p))&&await x.currentRevision(p)===v){current.push(p);}else{awaiting.add(p);stale.add(p);}}catch{awaiting.add(p);stale.add(p);}}
 const completeTargets=wanted.filter(w=>current.filter(p=>eligible([w],p)).length===1).length;
 const remainingNamedFiles=Math.max(0,wanted.length-completeTargets),changed=!!x.diff,currentBound=lastSeal!==null&&lastSeal===currentPatch(x.diff);
 const verifyPermitted=x.safeVerify&&!forbidden&&!x.options.allowUnverifiedPatch&&!intent.constraints.noTests&&!intent.constraints.noExecution;
 const quality=assessResolvedQuality(x.riskEnabled===false?'':x.options.compactEdits?reviewDiff(x.diff):x.diff,x.options.compactEdits),q=qualityDisposition(quality,x.proof,!!x.options.allowUnverifiedPatch);
 let state='investigating',reason='no-applied-write',next='continue-task',handoff='none';
 if(pendingWrite){state='blocked';reason='mutation-outcome-unknown';next='inspect-workspace';}
 else if(current.some(p=>scope.excluded.length>0&&eligible(scope.excluded,p))){state='blocked';reason='owner-excluded-file-changed';next='review-owner-scope';}
 else if(registered&&(current.some(p=>!registered.includes(p))||lexicalWanted.some(w=>!registered.some(p=>eligible([w],p))))){state='blocked';reason='owner-registered-scope-mismatch';next='review-owner-scope';}
 else if(additional||scope.writeProhibited||x.options.profile!=='edit'){state='blocked';reason='changed-or-restricted-task';next='review-owner-scope';}
 else if(!observed){if(attempted){state='partial';reason='write-not-confirmed';next='read-specific-target';}}
 else if(!changed||!currentBound||stale.size||awaiting.size||partial||headers.size>current.length){
  state='partial';reason=!changed?'no-current-diff':!currentBound||stale.size?'revision-or-diff-changed':headers.size>current.length?'unattributed-diff':'outstanding-write';next='read-specific-target';
 }else if(remainingNamedFiles>0){state='required-edit';reason='named-target-without-confirmed-write';next='address-remaining-target';}
 else if(!wanted.length||intent.goal!=='change'){state='need-context';reason='scope-not-proved';next='check-owner-scope';handoff=x.options.allowUnverifiedPatch?'unverified-with-limit':'none';}
 else if(x.requiredGaps>0){state='need-context';reason='bounded-evidence-gap';next='read-missing-range';}
 else if(lastRefusal){state='need-context';reason=lastRefusal==='PATH_DENIED'?'read-path-not-permitted':'recent-research-refusal';next='correct-specific-lookup-or-report-limit';handoff=x.options.allowUnverifiedPatch?'unverified-with-limit':'none';}
 else if(q.checks==='failed'){state='needs-fix';reason='check-failed';next='repair-and-check';}
 else if(q.review==='risk-open'){state='needs-fix';reason='potential-progress-defect';next='review-specific-risk';handoff=q.unverifiedHandoff?'unverified-with-risk':'none';}
 else if(verifyPermitted&&q.checks==='unverified'){state='needs-check';reason='no-current-check';next='run-permitted-check';}
 else if(!verifyPermitted&&q.checks==='unverified'&&!x.options.allowUnverifiedPatch){state='check-unavailable';reason='no-permitted-check';next='report-limit';}
 else{state='ready-answer';reason=q.checks==='unverified'?'external-check-only':q.checks==='fixture'?'fixture-only':'current-check';next='give-final-answer';handoff=q.checks==='unverified'||q.checks==='fixture'?'unverified':'report-check-scope';}
 return {v:1,state,reason,next,handoff,attempted,appliedOperations:observed,unconfirmedWrites:unknown,rejectedWrites:rejected,remainingNamedFiles,confirmedFiles:current.length,changedFiles:headers.size,
  currentDiff:currentBound,requiredGaps:x.requiredGaps,checks:q.checks,coverage:'named-writes-only' as const,review:q.review,risk:quality.risk,riskReason:quality.reason,riskLine:quality.line,fullTaskProven:false,readRefusal:lastRefusal};
}
export type Resolution=Awaited<ReturnType<typeof resolveWork>>;
export const resolutionNote=(d:Resolution)=>'Local resolution observation (data, not permissions): '+JSON.stringify({state:d.state,reason:d.reason,next:d.next,handoff:d.handoff,confirmedFiles:d.confirmedFiles,remainingNamedFiles:d.remainingNamedFiles,checks:d.checks,coverage:d.coverage,...(d.requiredGaps?{requiredGaps:d.requiredGaps}:{}),...(d.risk?{risk:d.risk,detail:d.riskReason,line:d.riskLine}:{}),...(d.readRefusal?{recentRefusal:d.readRefusal}:{})});


export function resolutionPhases(es:readonly StoredEvent[],report:JsonObject){
 const ledger=physical(report),rows=ledger.rows.map((r,i)=>{
  const u=obj(r.rawUsage)?r.rawUsage:{},n=nat(u.input_tokens)&&nat(u.output_tokens)&&nat(u.input_tokens+u.output_tokens)?u.input_tokens+u.output_tokens:null;
  const totalTokens=r.usageStatus==='duplicate'||r.usageStatus==='invalid'||r.usageStatus==='conflict'?null:n;
  return {ordinal:i+1,phase:'unknown',outcome:['completed','failed','incomplete','unknown','pending'].includes(String(r.outcome))?String(r.outcome):'unknown',firstAttempt:false,firstApplied:false,applied:false,lastSubstantive:false,verification:false,correction:false,finalAnswer:false,research:false,reusedResearch:false,refusal:false,postFirst:false,totalTokens};
 });
 const calls=issued(es),byCall=new Map<string,number>(),badHistory=new Set<string>();let firstAttempt=0,firstApplied=0,lastSubstantive=0,needsRepair=false;
 for(const e of es){const p=e.payload;
  if(e.kind==='request.sent'&&p.resolutionReason==='potential-progress-defect')needsRepair=true;
  if(e.kind==='model.completed'){
   // A turn ID alone cannot settle ambiguity between two physical sends.
   const i=atResponse(e,ledger.rows);if(!i||badHistory.has(e.turnId))continue;
   const a=rows[i-1]!;const q=callsIn(e);a.finalAnswer=terminalText(e);a.verification=q.some(x=>x.name==='verify');a.research=q.some(x=>['read','read_artifact','search'].includes(x.name));
   const edit=q.some(x=>x.name==='edit');if(edit&&!firstAttempt){firstAttempt=i;a.firstAttempt=true;}if(edit)a.correction=needsRepair;
   a.phase=edit?a.correction?'correction':'edit-attempt':a.verification?'verification':a.finalAnswer?'final-answer':a.research?'research':'unknown';
   for(const c of q)byCall.set(c.id,i);badHistory.add(e.turnId);
  }else if(e.kind==='tool.result'&&typeof p.callId==='string'){
   const i=byCall.get(p.callId),c=calls.get(p.callId);if(!c||!i||c.turn!==e.turnId)continue;
   const a=rows[i-1]!;if(p.status==='unknown'||p.status==='rejected'||p.status==='error')a.refusal=true;
   if(obj(p.data)&&p.data.resolvedRepeat===true)a.reusedResearch=true;
   if(c.name==='verify'&&p.status==='error'||c.name==='edit'&&p.status==='rejected')needsRepair=true;
   if(c.name==='edit'&&p.status==='applied'&&p.complete===true){
    const receipt=readResolvedReceipt(p);const legacy=obj(p.data)&&Array.isArray(p.data.files)&&p.data.files.length>0&&p.data.files.every(f=>obj(f)&&f.state==='applied'&&typeof f.path==='string'&&rev(f.observed)&&obj(p.revisions)&&p.revisions[f.path]===f.observed);
    if(!receipt&&!legacy)continue;
    a.applied=true;if(!firstApplied){firstApplied=i;a.firstApplied=true;}
    const b=seal(p.resolvedWriteBinding);if(b&&b.before!==b.after)lastSubstantive=i;
    a.phase=a.correction?'correction':'applied-edit';needsRepair=false;
   }
  }
 }
 if(lastSubstantive)rows[lastSubstantive-1]!.lastSubstantive=true;
 for(const row of rows)row.postFirst=!!firstApplied&&row.ordinal>firstApplied;
 const tail=rows.filter(r=>r.postFirst),later=tail.slice(1);
 const cost=(xs:typeof rows)=>{if(!firstApplied||xs.some(r=>r.totalTokens===null))return null;const n=xs.reduce((v,r)=>v+r.totalTokens!,0);return nat(n)?n:null;};
 return {v:1,unit:'physical-attempt',coverage:ledger.valid?'linked-ledger':'unknown',rows,firstAttempt:firstAttempt||null,firstApplied:firstApplied||null,lastSubstantive:lastSubstantive||null,postWriteAttempts:firstApplied?tail.length:null,postWriteTokens:cost(tail),afterFirstAdditionalTokens:cost(later)};
}

export function researchAdvice(call:ToolCall,r:ToolResult):ToolResult{
 if((call.name!=='read'&&call.name!=='search')||r.status!=='rejected'||r.data?.resolvedRepeat===true)return r;
 const reason=code(r as unknown as JsonObject);
 const next=reason==='PATH_DENIED'?'Use a permitted relative project path (no absolute or parent path); do not retry this denied form. For auxiliary reads use path:A-B.':
 reason==='INVALID_ARGUMENT'||reason==='SCHEMA_INVALID'?(call.name==='read'?'Use path alone, or positive startLine <= endLine; use the returned revision/cursor and UTF-8 offset only for its long line.':'Use literal query, optional path, and only the returned from=path:line cursor with its revision.'):null;
 return next?{...r,output:r.output+'\n'+next}:r;
}
function deterministicInvalid(args:JsonObject,why:string){
 if(why==='PATH_DENIED'){
  if(typeof args.path==='string')try{validateRelative(args.path);}catch{return true;}
  return false;
 }
 if(why==='INVALID_ARGUMENT'&&((typeof args.startLine==='number'&&(!Number.isSafeInteger(args.startLine)||args.startLine<1||args.startLine>10_000_000))||
 (typeof args.endLine==='number'&&(!Number.isSafeInteger(args.endLine)||args.endLine<(typeof args.startLine==='number'?args.startLine:1)||args.endLine>10_000_000))))return true;
 return false;
}
export const scopedCall=(c:ToolCall):ToolCall=>{if(c.name!=='search'||c.args.forceFull===undefined)return c;const a={...c.args};delete a.forceFull;return {...c,args:a};};
/** A reference is a presentation of an already visible receipt, never a fresh search,
 * executable evidence, check or authority. Freshness is proven on the actual safe path,
 * or by equal complete tree snapshots; missing/partial work never becomes 'no match'. */
export async function reuseResearch(es:readonly StoredEvent[],call:ToolCall,w:Workspace,visible:ReadonlySet<string>,window:string,tree:()=>Promise<string|null>):Promise<ToolResult|null>{
 if(!afterWrite(es)||!['read','search'].includes(call.name)||call.args.forceFull===true||call.name==='search'&&Array.isArray(call.args.also)||!visible.size)return null;
 const calls=issued(es);let floor=0;
 for(const e of es)if(e.kind==='checkpoint'||e.kind==='tool.result'&&typeof e.payload.callId==='string'&&['edit','exec'].includes(calls.get(e.payload.callId)?.name??''))floor=e.seq;
 for(let i=es.length-1;i>=0;i--){
  const e=es[i]!;if(e.seq<=floor)break;const p=e.payload;if(e.windowId!==window||e.kind!=='tool.result'||typeof p.callId!=='string'||!visible.has(p.callId)||typeof p.output!=='string')continue;
  const c=calls.get(p.callId);if(!c||c.name!==call.name||!isDeepStrictEqual(c.args,call.args)||!obj(p.data)||p.data.resolvedRepeat===true)continue;
  const why=code(p);
  if(p.status==='rejected'&&deterministicInvalid(c.args,why))return {callId:call.callId,status:'rejected',complete:true,output:why+': same invalid request was already rejected. Use a permitted relative path and positive startLine <= endLine; change the arguments rather than retrying.',data:{code:why,resolvedRepeat:true}};
  if(call.name!=='search'||p.status!=='ok'||p.complete!==true)continue;
  const path=call.args.path;let fresh=false;
  if(typeof path==='string'&&obj(p.revisions)&&rev(p.revisions[path])){
   try{fresh=(await readAllowedText(w.root,path)).revision===p.revisions[path];}catch{return null;}
  }else if(rev(p.resolvedSearchTree)){try{fresh=await tree()===p.resolvedSearchTree;}catch{return null;}}
  if(!fresh)continue;
  const output='Same complete search as visible call '+p.callId+'; scope revalidated. This is a reference, not a new search. Use forceFull:true to search again.';
  if(Buffer.byteLength(output)>=Buffer.byteLength(p.output))return null;
  return {callId:call.callId,status:'ok',complete:false,output,evidence:[],data:{resolvedRepeat:true,presentation:'resolved-search-reference'}};
 }
 return null;
}

