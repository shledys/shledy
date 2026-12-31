/** Stage 15 additive completion policy. No local model, no tool execution, no synthetic
 * assistant turn and no increase in verification level. Baseline decisions remain intact. */
import type {StoredEvent} from '../contracts/index.js';
import type {Resolution} from './resolution.js';
import {stage14TaskPaths} from './stage14-progress.js';
import {stage14Completion,stage14CompletionNote,stage14FinalGate,type Stage14Completion} from './stage14-completion.js';

export type SynchronousRisk={inspection:'observed'|'partial'|'unavailable';reason:'sync-callback-state-transition'|null;line:number|null;guardVisible:boolean};
const empty=(inspection:SynchronousRisk['inspection']):SynchronousRisk=>({inspection,reason:null,line:null,guardVisible:false});
type Row={text:string;line:number;changed:boolean};
/** Lightweight bounded review of *postimage* hunks. Identify a possible synchronous
 * callback boundary near mutation of shared/receiver state, even when no loop is
 * visible. No snippets, names or proposed solution leave this function.
 * This is a triage signal, not AST/control flow, proof of synchronous dispatch,
 * absence of reentry, or a way to choose a new patch. */
export function assessSynchronousRisk(diff:string):SynchronousRisk{
 if(!diff)return empty('unavailable');
 const all=diff.slice(0,196608).split('\n',4097);let partial=diff.length>196608||all.length>4096,saw=false,codeFile=false;
 let quote='',block=false;const mask=(raw:string)=>{
  let out='';for(let i=0;i<raw.length;i++){
   const c=raw[i]!,next=raw[i+1]??'';
   if(block){if(c==='*'&&next==='/'){block=false;i++;out+='  ';}else out+=' ';continue;}
   if(quote){if(c==='\\'){i++;out+='  ';continue;}if(c===quote)quote='';out+=' ';continue;}
   if(c==='/'&&next==='*'){block=true;i++;out+='  ';continue;}
   if(c==='/'&&next==='/'||c==='#')break;
   if(c==='"'||c==="'"||c==='\x60'){quote=c;out+=' ';continue;}out+=c;
  }return out;
 };
 const callback=/(?:^|[^\p{L}\p{N}_$])(?:emit|emit_signal|dispatchEvent|notify|publish|trigger|callback|listener|onChange|onUpdate)\s*\(/u;
 // Intentionally require a property/index or explicit receiver. Plain local
 // counters are insufficient; aliasing and opaque helper effects are unknown.
 const mutation=/(?:[\p{L}_$][\p{L}\p{N}_$]*(?:\s*\.\s*[\p{L}_$][\p{L}\p{N}_$]*|\s*\[[^\]\n]{1,80}\])+\s*(?:=(?!=|>)|\+=|-=|\+\+|--|\*=|\/=)|(?:\+\+|--)\s*[\p{L}_$][\p{L}\p{N}_$]*\s*\.)/u;
 for(let i=0;i<Math.min(all.length,4096);i++){
  const l=all[i]!.replace(/\r$/,'');
  if(l.startsWith('diff --git ')){codeFile=false;continue;}
  if(l.startsWith('+++ ')){codeFile=/\.(?:[cm]?[jt]sx?|py|gd|c|cc|cpp|h|hpp|cs|java|kt|swift|rs|go|rb|php|lua|scala)"?$/iu.test(l.slice(4));continue;}
  const m=/^@@ -\d+(?:,(\d+))? \+(\d+)(?:,(\d+))? @@(?: |$)/u.exec(l);if(!m)continue;
  let left=Number(m[1]??1),line=Number(m[2]),right=Number(m[3]??1),removed=false,j=i+1;const rows:Row[]=[];quote='';block=false;
  while((left>0||right>0)&&j<Math.min(all.length,4096)){
   const raw=all[j]!.replace(/\r$/,''),kind=raw[0];
   if(kind==='\\'){j++;continue;}
   if(kind==='-'){if(left<=0)break;left--;removed=true;}
   else if(kind===' '||kind==='+'){
    if(right<=0||kind===' '&&left<=0)break;
    if(kind===' ')left--;right--;
    if(codeFile){if(raw.length>4096){partial=true;rows.length=0;quote='';block=false;}else rows.push({text:mask(raw.slice(1)),line,changed:removed||kind==='+'});}
    line++;removed=false;
   }else break;j++;
  }
  i=j-1;if(left||right)partial=true;if(!codeFile)continue;saw=true;
  if(removed&&rows.length)rows[rows.length-1]!.changed=true;
  for(let k=0;k<rows.length;k++){
   const r=rows[k]!;if(!callback.test(r.text))continue;
   const nearby=rows.slice(Math.max(0,k-10),Math.min(rows.length,k+11));
   if(!nearby.some(x=>mutation.test(x.text))||!nearby.some(x=>x.changed))continue;
   // Recognition of a visible guard is deliberately weak. It is a reason to
   // avoid nagging on an already guarded shape, NOT a grant of safety. The
   // independent counterexamples include incorrect guards/reentry despite
   // ordinary progress. Do not auto-finish even with a visible guard.
   const head=rows.slice(Math.max(0,k-20),k+1).map(x=>x.text).join('\n');
   const guard=/\b(?:if\s*\(?\s*[\w.]*?(?:busy|active|running|inProgress|locked|inFlight|reentering)\b|(?:try|finally)\b)/iu.test(head);
   return {inspection:partial?'partial':'observed',reason:'sync-callback-state-transition',line:r.line,guardVisible:guard};
  }
 }
 return empty(partial?'partial':saw?'observed':'unavailable');
}

export type Stage15Completion=Stage14Completion&{localFinishEligible:boolean;synchronousRisk:SynchronousRisk|null;advisoryAlreadySent:boolean};
export type Stage15CompletionOptions={localDiff?:boolean;patchOnly?:boolean;diff?:string};

/** Typed opt-in alone is not used to override an owner request for explanations
 * or verification. Deliberately conservative final-clause grammar. Unrecognized
 * tasks remain ordinary model-assisted completion. This is patch transport, not
 * a claim that arbitrary semantic requirements have been proved. */
function explicitDiffContract(task:string){
 if(task.length>8192||/(?:^\s*>|~~~|\x60{3,})/mu.test(task))return false;
 const end=/(?:[.;]\s*|\n\s*)(?:Return only the diff|Return the diff only|Верни только diff|Верни только патч)\s*\.?\s*$/iu.exec(task);
 if(!end)return false;
 const prefix=task.slice(0,end.index);
 if(!/^\s*(?:Update|Edit|Fix|Patch|Modify|Change|Correct|Repair|Обнови|Измени|Исправь)\s+\S/iu.test(prefix))return false;
 // Includes positive and negative clauses conservatively: rejecting a possible
 // text obligation costs at most the ordinary permitted model answer.
 const prose=stage14TaskPaths(prefix).writes.reduce((text,path)=>text.split(path).join(' '),prefix);
 return !/\b(?:explain|description|describe|summarize|summarise|report|show|justify|why|rationale|answer|question|verify|test|check|witness|readback|reread|read back|afterwards|tell|review|compare)\b|объясн|поясн|расскаж|опиш|отч[её]т|свидетел|перечит|проверь|проверка|тест|почему|покаж/iu.test(prose);
}

/** Recognize a separate positive owner sentence, not examples or model text. This
 * expands only local readback tracking; arbitrary semantic witness content must
 * still be obtained by the model and independently judged. */
function expandGenericReadback(task:string){
 if(task.length>8192||/(?:^\s*>|~~~|\x60{3,})/mu.test(task))return task;
 if(!/(?:^|[.!?;]\s+|\n\s*)(?:Read (?:the|each|every) file again after writing(?: to obtain the witness)?|Read each file after editing|Reread each file after editing)\s*(?:[.!?]|$)/iu.test(task))return task;
 const paths=stage14TaskPaths(task).writes.filter(p=>/^[\p{L}\p{N}_./-]+\.[\p{L}\p{N}]+$/u.test(p));
 return paths.length?task+'\n'+paths.map(p=>'After editing, read back '+p+'.').join('\n'):task;
}

export function stage15Completion(events:readonly StoredEvent[],r:Resolution|null,task:string,options:Stage15CompletionOptions={}):Stage15Completion{
 const base=stage14Completion(events,r,expandGenericReadback(task));
 const risk=base.edits>0&&r?.currentDiff&&options.diff?assessSynchronousRisk(options.diff):null;
 const d:Stage15Completion={...base,open:[...base.open],localFinishEligible:false,synchronousRisk:risk,advisoryAlreadySent:false};
 // A single advisory per latest confirmed edit. Existing Stage14 evidence,
 // explicit current check, named edit, readback or recovery always wins.
 if(risk?.reason&&r&&r.checks==='unverified'&&!risk.guardVisible){
  d.advisoryAlreadySent=events.some(e=>{
   if(e.kind!=='request.sent'||e.seq<=(d.lastEditSeq??0))return false;
   const previous=e.payload.stage15Completion;
   return !!previous&&typeof previous==='object'&&!Array.isArray(previous)&&previous.lastEditSeq===d.lastEditSeq&&previous.reason==='specific-synchronous-callback-risk';
  });
  if(!d.open.includes('advisory-risk'))d.open.push('advisory-risk');
  if(d.action==='final-text'&&!d.advisoryAlreadySent){
   d.action='repair';d.reason='specific-synchronous-callback-risk';
  }
 }
 if(!r||options.localDiff!==true||options.patchOnly!==true||!options.diff||!explicitDiffContract(task)||risk?.reason||
    r.state!=='ready-answer'||r.reason!=='external-check-only'||!r.currentDiff||r.checks!=='unverified'||r.risk!==null||
    r.remainingNamedFiles!==0||r.requiredGaps!==0||r.unconfirmedWrites!==0||r.rejectedWrites!==0||
    r.confirmedFiles<1||r.confirmedFiles!==r.changedFiles||r.confirmedFiles!==d.files.length||r.appliedOperations!==d.appliedOperations||
    d.action!=='final-text'||d.open.length>0||d.needsReadback||events.filter(e=>e.kind==='user.message').length!==1||events.find(e=>e.kind==='user.message')?.payload.text!==task)return d;
 const named=stage14TaskPaths(task).writes;
 if(!named.length||named.length!==d.files.length||!named.every(p=>d.files.some(f=>f.path===p)))return d;
 // No outstanding unreceipted tool in the journal. The runtime must re-check
 // the current snapshot and commit its own distinct host terminal marker;
 // no fake model.completed or verified-success status.
 const pending=new Set<string>();
 for(const e of events){
  if(e.kind==='model.completed'&&Array.isArray(e.payload.output))for(const x of e.payload.output){
   if(x&&typeof x==='object'&&!Array.isArray(x)&&x.type==='function_call'&&typeof x.call_id==='string')pending.add(x.call_id);
  }
  if(e.kind==='tool.result'&&typeof e.payload.callId==='string')pending.delete(e.payload.callId);
 }
 d.localFinishEligible=pending.size===0;
 return d;
}
export function stage15CompletionNote(d:Stage15Completion):string|null{
 if(d.reason==='specific-synchronous-callback-risk')return 'Post-write observation (not proof): inspect the specific changed callback/state transition for synchronous reentry or invalidated progress; no broad reread. Checks='+d.checks+'.';
 return stage14CompletionNote(d);
}
export function stage15FinalGate(d:Stage15Completion,hasModelText:boolean):{pauseCode:string|null}{
 // Do not treat eligibility as a model answer. Only a separate host terminal
 // path may transport a requested local diff; this gate cannot create it.
 return stage14FinalGate(d,hasModelText);
}
