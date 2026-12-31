import {isStage16OwnerWriteScope,stage16RegisteredTarget} from './stage16-owner-scope.js';
/** Stage16 host terminal decision. All data derives from committed events and
 * current snapshot/resolution. No model call, readback, mutation or verification. */
import type {JsonObject,StoredEvent,WireItem} from '../contracts/index.js';
import {stage15Completion,type Stage15Completion} from './stage15-completion.js';
import {stage14TaskPaths} from './stage14-progress.js';
import {object,finalText,screen} from './projection.js';
import {isDigest,type Snapshot} from './verification.js';
import type {Resolution} from './resolution.js';
import {assessStage16Quality,stage16QualityNote,type Stage16Quality} from './stage16-quality.js';

export const STAGE16_EXTERNAL_RULE=' External patch-only: a separate trusted harness will judge the saved diff. Never infer tests passed. If this is your final proposed edit batch and no other action or answer is owed, include one brief Russian final_answer message alongside the calls, or set edit.finalSummary on the last edit call, describing the intended completed patch conditional on every call succeeding. The host releases the result only after checking all receipts and the current diff. Do not require a routine read-back or new model turn solely to restate this result. If multiple files, doubts, checks or other obligations remain, continue normally.';
type Source='model-final-with-edit'|'edit-final-summary'|'exact-literal-host';
export type Stage16Completion=Stage15Completion&{eligible:boolean;terminalSource:Source|null;modelSeq:number|null;finalText:string|null;terminalReason:string;quality:Stage16Quality;qualityAlreadySent:boolean};
export type Stage16Marker={v:1;patch:string;tree:string;lastEditSeq:number;modelSeq:number;source:Source};

type Batch={model:StoredEvent;calls:{item:WireItem;receipt:StoredEvent}[]};
/** Strict provenance for every call, not just edit receipts. A prior unclosed
 * response/call or a terminal failure after writes cannot become a host success. */
function completedBatch(es:readonly StoredEvent[]):Batch|null{
 const scope=es[0];if(!scope)return null;
 let previous=0,model:StoredEvent|undefined,lastSend=0;
 const all=new Map<string,{item:WireItem;event:StoredEvent;receipt?:StoredEvent}>();
 for(const e of es){
  if(e.sessionId!==scope.sessionId||e.branchId!==scope.branchId||!Number.isSafeInteger(e.seq)||e.seq<=previous)return null;previous=e.seq;
  if(e.kind==='request.sent')lastSend=e.seq;
  if(e.kind==='model.failed')model=undefined;
  if(e.kind==='model.completed'){
   model=e;if(!Array.isArray(e.payload.output))return null;
   for(const item of e.payload.output){
    if(!object(item)||item.type!=='function_call')continue;
    if(typeof item.call_id!=='string'||all.has(item.call_id)||typeof item.name!=='string'||item.status!==undefined&&item.status!=='completed')return null;
    all.set(item.call_id,{item:item as WireItem,event:e});
   }
  }
  if(e.kind==='tool.result'){
   const id=e.payload.callId,c=typeof id==='string'?all.get(id):undefined;
   if(!c||c.receipt||e.seq<=c.event.seq||e.turnId!==c.event.turnId||e.windowId!==c.event.windowId||e.payload.status==='unknown')return null;
   c.receipt=e;
  }
 }
 if(!model||lastSend>model.seq||[...all.values()].some(c=>!c.receipt))return null;
 const calls=[...all.values()].filter(c=>c.event===model).map(c=>({item:c.item,receipt:c.receipt!}));
 if(!calls.some(c=>c.item.name==='edit')||calls.some(c=>c.receipt.payload.complete!==true||
  (c.item.name==='edit'?c.receipt.payload.status!=='applied':c.receipt.payload.status!=='ok')||c.item.name==='verify'||c.item.name==='exec'))return null;
 // A completed model batch followed by a recorded abort/failure/pause does not
 // authorize resealing a local terminal result after a crash.
 const latestReceipt=Math.max(...calls.map(c=>c.receipt.seq));
 if(es.some(e=>e.seq>latestReceipt&&e.kind==='task.status'&&['cancelled','failed','paused'].includes(String(e.payload.status))))return null;
 return {model,calls};
}
export function stage16SummaryValid(x:unknown):x is string{
 return typeof x==='string'&&!!x.trim()&&x.length<=600&&Buffer.byteLength(x)<=1200&&!/[\x00-\x1f\x7f-\x9f]/u.test(x);
}
function usableSummary(x:unknown):string|null{
 if(!stage16SummaryValid(x))return null;const text=screen(x).trim();
 if(!text||/\b(?:cannot|can't|not done|incomplete|todo|still need|next step|will need|tests? (?:passed|succeeded)|verified successfully)\b|не (?:смог|готово|завершено|исправлено)|остал(?:ось|ись)|нужно ещё|тесты (?:пройдены|прошли)|проверка пройдена/iu.test(text))return null;
 return text;
}
function coFinal(batch:Batch):{text:string;source:'model-final-with-edit'|'edit-final-summary'}|null{
 const items=batch.model.payload.output as WireItem[];
 const final=items.filter(i=>i.type==='message'&&i.role==='assistant'&&i.phase==='final_answer');
 let message:string|null=null;
 if(final.length){if(final.length!==1||final[0]?.status!==undefined&&final[0]?.status!=='completed'||!Array.isArray(final[0]?.content)||final[0]!.content.some(p=>!object(p)||p.type!=='output_text'||typeof p.text!=='string'))return null;
  message=usableSummary(finalText(final));if(!message)return null;}
 const editCalls=batch.calls.filter(c=>c.item.name==='edit');
 let fromEdit:string|null=null;
 for(const [i,c] of editCalls.entries()){
  try{const a:unknown=JSON.parse(String(c.item.arguments));if(!object(a))return null;
   if(Object.hasOwn(a,'finalSummary')){
    if(i!==editCalls.length-1||fromEdit!==null)return null;
    fromEdit=usableSummary(a.finalSummary);if(!fromEdit)return null;
   }
  }catch{return null;}
 }
 if(message&&fromEdit&&message!==fromEdit)return null;
 return fromEdit?{text:fromEdit,source:'edit-final-summary'}:message?{text:message,source:'model-final-with-edit'}:null;
}
/** A narrow, independently checkable literal substitution. More general prose
 * requires an actual co-final model message even in externally judged mode.
 * The proof also requires exactly one applied operation and current receipt. */
function exactLiteral(task:string,b:Batch):boolean{
 const m=/^\s*(?:Update|Edit|Fix)\s+([\p{L}\p{N}_./-]+)\s+by replacing ([\p{L}\p{N}_=-]+) with ([\p{L}\p{N}_=-]+)\.(?:\s*Return (?:only the diff|the diff only)\.)?\s*$/iu.exec(task);
 if(!m||m[2]===m[3])return false;
 const edit=b.calls.filter(c=>c.item.name==='edit');if(edit.length!==1)return false;
 try{const a:unknown=JSON.parse(String(edit[0]!.item.arguments));if(!object(a)||!Array.isArray(a.operations)||a.operations.length!==1||!object(a.operations[0]))return false;
  const o=a.operations[0];return o.path===m[1]&&o.oldText===m[2]&&o.newText===m[3];
 }catch{return false;}
}
/** Positive explicit requests for further execution/readback or separate report
 * remain obligations. Do not infer instructions from fenced code or project data.
 * False negatives in this grammar cannot manufacture a host literal success,
 * because the exact-literal grammar above consumes the entire task. */
function ownerExecutionRequired(task:string):boolean{
 for(const raw of task.replace(/(?:\x60{3}|~~~)[\s\S]*?(?:\x60{3}|~~~|$)/gu,' ').split(/(?:[;\n]|[.!?](?:\s+|$))/u)){
  const l=raw.trim();if(!l||l.startsWith('>')||/^(?:do not|don't|never|не\s+)|(?:external(?:ly)?|внешн[а-яё]+\s+(?:стенд|судья))/iu.test(l))continue;
  if(/\b(?:run|execute)\s+(?:the\s+|all\s+)?(?:tests?|checks?|suite|verification)|\b(?:test|verify)\s+(?:the\s+)?(?:behavior|behaviour|implementation|patch|changes|it)|запусти(?:те)?\s+(?:все\s+)?тест|выполни(?:те)?\s+провер|протестируй|проверь(?:те)?\s+(?:поведение|работу|исправлен|патч)/iu.test(l))return true;
 }
 return false;
}
function extraOwnerObligation(task:string):boolean{
 const clean=task.replace(/(?:\x60{3}|~~~)[\s\S]*?(?:\x60{3}|~~~|$)/gu,' ').split('\n').filter(x=>!x.trimStart().startsWith('>')).join('\n');
 for(const raw of clean.split(/(?:[;\n]|[.!?](?:\s+|$))/u)){
  const s=raw.trim();
  if(!s||/^(?:do not|don't|never|не\s+(?:запускай|проверяй|тестируй|перечитывай|исполняй|выполняй))/iu.test(s)||/^(?:external (?:test|verifier|harness)|(?:tests?|verification) (?:will be|is) (?:run|done) externally|внешн[а-яё]+ (?:стенд|проверка|судья)|(?:тесты|проверку) (?:запустит|выполнит) внешн)/iu.test(s))continue;
  if(/\b(?:run|execute)\s+(?:the\s+)?(?:tests?|checks?|suite|verification)|\b(?:verify|test|check|compare|explain|justify|report|describe)\s+(?:the|that|why|how|behavior|behaviour|results?|changes?|all|it)\b|\b(?:read\s+back|reread|re-read)\b|\b(?:witness|separate report)\b|(?:запусти(?:те)?\s+тест|выполни(?:те)?\s+провер|проверь(?:те)?\s+|протестируй|объясни|обоснуй|перечитай|сформируй\s+отч[её]т|расскажи)/iu.test(s))return true;
 }
 return false;
}
export function stage16Completion(es:readonly StoredEvent[],r:Resolution|null,task:string,x:{external:boolean;diff:string;ownerWriteScope?:readonly string[];compact?:boolean}):Stage16Completion{
 const base=stage15Completion(es,r,task,{patchOnly:x.external,diff:x.diff});
 const quality=assessStage16Quality(x.diff,x.compact),d:Stage16Completion={...base,open:[...base.open],eligible:false,terminalSource:null,modelSeq:null,finalText:null,terminalReason:'unproved',quality,qualityAlreadySent:false};
 const stop=(s:string)=>{d.terminalReason=s;return d;};
 // Stage15's broad keyword advisory is superseded only by Stage16's specific
 // measured lexical findings. Preserve all separate Resolution risks.
 if(!r?.risk&&d.synchronousRisk?.reason&&quality.inspection==='observed'&&!quality.needsReview){
  d.open=d.open.filter(v=>v!=='advisory-risk');
  if(d.reason==='specific-synchronous-callback-risk'){d.action='final-text';d.reason='write-covered-answer-now';}
 }
 if(quality.needsReview&&d.edits>0){
  d.qualityAlreadySent=es.some(e=>e.kind==='request.sent'&&e.seq>(d.lastEditSeq??0)&&object(e.payload.stage16Completion)&&e.payload.stage16Completion.lastEditSeq===d.lastEditSeq&&e.payload.stage16QualityNote===true);
  if(!d.open.includes('advisory-risk'))d.open.push('advisory-risk');
  if(d.action==='final-text'&&!d.qualityAlreadySent){d.action='repair';d.reason='stage16-specific-quality-review';}
 }
 if(!x.external)return stop('external-patch-not-enabled');
 if(!r)return stop('awaiting-confirmed-write');
 if(x.ownerWriteScope!==undefined&&!isStage16OwnerWriteScope(x.ownerWriteScope))return stop('invalid-registered-owner-scope');
 if(ownerExecutionRequired(task)){if(!d.open.includes('owner-required-check'))d.open.push('owner-required-check');return stop('explicit-owner-check');}
 if(extraOwnerObligation(task))return stop('explicit-owner-obligation');
 if(!x.diff||!r.currentDiff||r.state!=='ready-answer'||r.reason!=='external-check-only'||r.checks!=='unverified'||r.risk!==null||
    r.remainingNamedFiles!==0||r.requiredGaps!==0||r.unconfirmedWrites!==0||r.rejectedWrites!==0||
    r.confirmedFiles<1||r.confirmedFiles!==r.changedFiles||r.confirmedFiles!==d.files.length||r.appliedOperations!==d.appliedOperations||
    d.action!=='final-text'||d.open.length||d.needsReadback||quality.needsReview)return stop('open-or-unproved-patch-obligations');
 const lexicalNamed=stage14TaskPaths(task).writes;
 const named=lexicalNamed.length?lexicalNamed:stage16RegisteredTarget(task,x.ownerWriteScope);
 if(x.ownerWriteScope&&d.files.some(f=>!x.ownerWriteScope!.includes(f.path)))return stop('owner-registered-scope-mismatch');
 const matches=(hint:string,p:string)=>hint===p||!hint.includes('/')&&p.endsWith('/'+hint);
 if(!named.length||named.length!==d.files.length||!named.every(p=>d.files.filter(f=>matches(p,f.path)).length===1)||!d.files.every(f=>named.filter(p=>matches(p,f.path)).length===1))return stop('scope-not-proved');
 const users=es.filter(e=>e.kind==='user.message');if(users.length!==1||users[0]?.payload.text!==task)return stop('task-changed');
 const batch=completedBatch(es);if(!batch)return stop('batch-not-complete');
 d.modelSeq=batch.model.seq;
 const text=coFinal(batch);
 if(text){d.terminalSource=text.source;d.finalText=text.text;}
 else if(exactLiteral(task,batch)&&d.appliedOperations===1){d.terminalSource='exact-literal-host';}
 else return stop('model-final-not-available');
 d.eligible=true;d.terminalReason=d.terminalSource;return d;
}
export function stage16CompletionNote(d:Stage16Completion):string|null{
 return d.reason==='stage16-specific-quality-review'&&!d.qualityAlreadySent?stage16QualityNote(d.quality)??null:null;
}
export function stage16Marker(d:Stage16Completion,s:Snapshot):Stage16Marker|null{
 if(!d.eligible||!d.terminalSource||d.lastEditSeq===null||d.modelSeq===null||!isDigest(s.patch)||!isDigest(s.tree))return null;
 return {v:1,patch:s.patch,tree:s.tree,lastEditSeq:d.lastEditSeq,modelSeq:d.modelSeq,source:d.terminalSource};
}
export function validStage16Marker(marker:unknown,d:Stage16Completion,s:Snapshot):boolean{
 const current=stage16Marker(d,s);return !!current&&object(marker)&&Object.keys(marker).length===6&&Object.entries(current).every(([k,v])=>marker[k]===v);
}
export function stage16Message(d:Stage16Completion):string{
 const head='Патч сохранён. Изменённых файлов: '+d.files.length+'; подтверждённых операций: '+d.appliedOperations+'. Внешняя проверка не выполнялась.';
 return d.terminalSource!=='exact-literal-host'&&d.finalText?head+'\nИтог модели (не доказательство проверки): '+d.finalText:head;
}

/** The A4 lens has two static semantic categories. Track only a category that
 * was physically included and acknowledged by a later successful terminal in
 * that turn. A failed/intended request is not evidence of model visibility.
 * On staged history expansion a newly discovered category may be sent once;
 * neither source text nor hash of source content is persisted. */
type LiteralNoteKind='callback'|'time';
export function stage16NextLiteralNote(es:readonly StoredEvent[],note:string|undefined):{text:string;kinds:LiteralNoteKind[]}|null{
 const prefix='Local review lens (not verification): ',cb='Review synchronous notification order:',tm='Check elapsed-time behavior via';
 if(!note||!note.startsWith(prefix)||note.length>550)return null;
 const body=note.slice(prefix.length),c=body.indexOf(cb),t=body.indexOf(tm);
 if(c!==0&&t!==0||c>0||t>=0&&c===0&&t<cb.length)return null;
 const done=new Set<LiteralNoteKind>();
 const ack=new Set(es.filter(e=>e.kind==='model.completed').map(e=>JSON.stringify([e.sessionId,e.branchId,e.windowId,e.turnId])));
 for(const e of es){
  if(e.kind!=='request.sent'||e.payload.stage16LiteralNote!==true||!ack.has(JSON.stringify([e.sessionId,e.branchId,e.windowId,e.turnId])))continue;
  const kinds=e.payload.stage16LiteralNoteKinds;
  if(!Array.isArray(kinds)){done.add('callback');done.add('time');continue;} // old Stage16 preview marker, conservative
  for(const k of kinds)if(k==='callback'||k==='time')done.add(k);
 }
 const parts:string[]=[],kinds:LiteralNoteKind[]=[];
 if(c===0&&!done.has('callback')){parts.push((t<0?body:body.slice(0,t)).trim());kinds.push('callback');}
 if(t>=0&&!done.has('time')){parts.push(body.slice(t).trim());kinds.push('time');}
 return kinds.length?{text:prefix+parts.join(' '),kinds}:null;
}
