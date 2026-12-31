import type { JsonObject, RunOptions, StoredEvent } from '../contracts/index.js';
import { canChange, digest } from '../workspace/policy.js';
import { EFFICIENCY_NOTE } from '../context/history-marker.js';
export { EFFICIENCY_NOTE };
/** One fixed suffix per opted-in session. No counter or changing instructions in the prefix. */
export const EFFICIENT_CYCLE_RULE = ' Batch independent reads. For requested edits, use sufficient revisioned evidence, then verify. Never guess or edit for read-only tasks.';

const obj=(v:unknown):v is JsonObject=>typeof v==='object'&&v!==null&&!Array.isArray(v);
const uint=(n:unknown):n is number=>typeof n==='number'&&Number.isSafeInteger(n)&&n>=0;
type Goal='change'|'read-only'|'unknown';
/** Advisory only. Natural language never confers permission. Unrecognized/ambiguous goals get no edit reminder. */
export function goalKind(task:string):Goal {
 const s=task.trim().toLowerCase();
 if(/\bread[- ]only\b|\b(?:inspect|analy[sz]e|review|report|explain) only\b|\b(?:no edits|no changes|without making (?:any )?changes)\b|\b(?:do not|don't|never)\s+(?:edit|modify|change|write)\s+(?:anything|any files|files|code|the project)(?:$|[.,;!:\n])/u.test(s)||
    /(?:только (?:анализ|чтение|проверка)|без (?:каких-либо )?(?:изменений|правок)|ничего не (?:меняй|изменяй|исправляй|записывай)|не (?:меняй|изменяй|редактируй) (?:ничего|файлы)(?:$|[.,;!:\n]))/u.test(s))return 'read-only';
 const lead=s.replace(/^(?:(?:please|пожалуйста)[,\s]+|(?:can|could) you (?:please )?|(?:можешь|можно) )/u,'');
 if(/^(?:explain|review|inspect|analy[sz]e|diagnose|compare|audit|describe|summari[sz]e|investigate|find out)\b/u.test(lead)||
    /^(?:объясни|посмотри|опиши|изучи|проверь|исследуй|сравни)(?=\s|$)/u.test(lead))return 'read-only';
 if(/^(?:fix|implement|modify|replace|repair|correct|update|add|remove|change|enable|disable|write|refactor)\s+\S/u.test(lead)||
    /^(?:исправь|исправить|почини|починить|реализуй|реализовать|добавь|замени|удали|измени|обнови|сделай)\s+\S/u.test(lead)){
  // Explicitly underspecified pronoun-only requests have no identified objective.
  if(/^(?:\S+)\s+(?:it|this|that|things|это|его|её|так|что-нибудь)[.!?\s]*$/u.test(lead))return 'unknown';
  return 'change';
 }
 return 'unknown';
}
type Ordinals={byTurn:Map<string,number[]>;byResponse:Map<string,number>;total:number|null};
function ordinals(report:JsonObject):Ordinals {
 const total=uint(report.physicalAttempts)?report.physicalAttempts:null,byTurn=new Map<string,number[]>(),byResponse=new Map<string,number>();
 // Receipts are in physical reservation order, including unsuccessful attempts. Never enumerate logical request.sent as a substitute.
 const rows=report.attempts;
 if(!Array.isArray(rows)||rows.length!==total)return{byTurn,byResponse,total};
 for(let i=0;i<rows.length;i++){const a=rows[i];if(!obj(a)||typeof a.turnId!=='string')continue;
  const seen=byTurn.get(a.turnId)??[];seen.push(i+1);byTurn.set(a.turnId,seen);
  if(typeof a.responseId==='string'){const key=JSON.stringify([a.turnId,a.responseId]);byResponse.set(key,byResponse.has(key)?0:i+1);}
 }
 return{total,byTurn,byResponse};
}
function physicalFor(e:StoredEvent,ords:Ordinals):number|null {
 const matched=typeof e.payload.responseId==='string'?ords.byResponse.get(JSON.stringify([e.turnId,e.payload.responseId])):undefined;
 if(matched!==undefined)return matched||null;
 const list=ords.byTurn.get(e.turnId);return list?.length===1?list[0]!:null;
}
/** A torn local intent without a corresponding physical reservation is not a retry. */
export function resumeDispatch(events:readonly StoredEvent[],report:JsonObject):'resume'|'resume-retry' {
 const intent=events.findLast(e=>e.kind==='request.sent');
 if(!intent||events.some(e=>e.seq>intent.seq&&e.kind==='model.completed')||!ordinals(report).byTurn.has(intent.turnId))return 'resume';
 return 'resume-retry';
}
export const isCycleNote=(v:unknown):boolean=>obj(v)&&v.type==='message'&&v.role==='user'&&v.content===EFFICIENCY_NOTE;
type Lookup='new'|'repeat'|'insufficient';
type Group={event:StoredEvent;at:number|null;expected:number;done:number;onlyRepeat:boolean;targetSeen:boolean};
type SeenCall={name:string;args:JsonObject};
type Probe={kind:Lookup;target:boolean;eligible:boolean};
const missing:Probe={kind:'insufficient',target:false,eligible:false};
function advisedWritable(path:string){try{return canChange(path);}catch{return false;}}
/** Pure local projection. Paths, arguments, artifacts and hashes below are transient comparison keys, never metric fields. */
export function cycleProgress(events:readonly StoredEvent[],task:string,options:Pick<RunOptions,'profile'>,windowId:string,report:JsonObject,goalOverride?:Goal) {
 const ords=ordinals(report);
 let goal=goalOverride??goalKind(task),firstEditAttemptAt:number|null=null,firstAppliedEditAt:number|null=null,firstVerificationAt:number|null=null;
 let editRequests=0,appliedEdits=0,verificationReceipts=0,newResearchResults=0,repeatedResearchResults=0,insufficientResearchResults=0,repeatTurns=0;
 let lastNewDataAt:number|null=null,lastRepeatAt:number|null=null,notes=0,seenUser=false,denied=false;
 let currentWindow='',group:Group|undefined;
 const seen=new Set<string>(),literals=new Map<string,string>(),latestRevision=new Map<string,string>(),byCall=new Map<string,SeenCall>(),literalCalls=new Map<string,{path:string;revision:string}>();
 const finish=()=>{if(!group)return;repeatTurns=group.at!==null&&group.expected>0&&group.expected===group.done&&group.onlyRepeat&&group.targetSeen?repeatTurns+1:0;group=undefined;};
 const clear=()=>{seen.clear();literals.clear();latestRevision.clear();literalCalls.clear();repeatTurns=0;denied=false;};
 const observe=(c:SeenCall,p:JsonObject):Probe=>{
  if(p.status!=='ok')return missing;
  const d=obj(p.data)?p.data:{};
  // Only a host-produced pointer to a literal in this epoch is evidence of repetition. No line is treated as newly read.
  if(c.name==='read'&&d.presentation==='visible-reference'&&typeof d.previousCallId==='string'){
   const prior=literalCalls.get(d.previousCallId);
   if(prior&&literals.get(prior.path)===prior.revision&&c.args.path===prior.path)return {kind:'repeat',target:true,eligible:c.args.forceFull!==true};
   return missing;
  }
  // Truncation, fresh artifact pages, missing ranges, and empty/unsuccessful search cannot justify pressure to edit.
  if(p.complete!==true||!Array.isArray(p.evidence)||p.evidence.length===0||p.evidence.length>256||!obj(p.revisions))return missing;
  const rows:Array<[string,string,number,number]>=[];
  for(const item of p.evidence){
   if(!obj(item)||item.complete!==true||typeof item.path!=='string'||typeof item.revision!=='string'||!/^[a-f0-9]{64}$/u.test(item.revision)||
     p.revisions[item.path]!==item.revision||!uint(item.startLine)||item.startLine===0||!uint(item.endLine)||item.endLine<item.startLine)return missing;
   rows.push([item.path,item.revision,item.startLine,item.endLine]);
  }
  const changed=rows.some(([path,rev])=>latestRevision.has(path)&&latestRevision.get(path)!==rev);
  if(changed){seen.clear();literalCalls.clear();literals.clear();}
  // This bounded advisory cache cannot evict proof from the actual protocol; if there are too many unique observations, suppress the hint.
  if(seen.size>=1024||latestRevision.size>=1024||literalCalls.size>=1024){clear();return missing;}
  for(const [path,rev] of rows)latestRevision.set(path,rev);
  if(c.name==='read'&&typeof p.callId==='string'&&(d.format==='read-ranges-v1'||rows.length===1&&rows[0]![0]===c.args.path)){
   for(const [path,revision] of rows)if(advisedWritable(path)){literals.set(path,revision);if(rows.length===1)literalCalls.set(p.callId,{path,revision});}
  }
  // Result identity includes revision + returned range; different search query/scope counts as investigation even if it hits the same lines.
  const key=digest(JSON.stringify([c.name, c.name==='search'?[c.args.query??null,c.args.path??null,c.args.limit??null]:null, rows,d.artifactId??null]));
  const repeated=seen.has(key);seen.add(key);
  return {kind:repeated?'repeat':'new',target:rows.some(([path,rev])=>literals.get(path)===rev),eligible:c.args.forceFull!==true};
 };
 for(const e of events){
  const p=e.payload;
  if(currentWindow!==e.windowId){finish();clear();byCall.clear();currentWindow=e.windowId;}
  if(e.kind==='user.message'){if(seenUser){goal='unknown';repeatTurns=0;}seenUser=true;continue;}
  if(e.kind==='request.sent'){finish();if(Array.isArray(p.optional)&&p.optional.some(isCycleNote))notes++;continue;}
  if(e.kind==='model.failed'){finish();repeatTurns=0;continue;}
  if(e.kind==='model.completed'){
   finish();byCall.clear();const at=physicalFor(e,ords),items=Array.isArray(p.output)?p.output:[];
   group={event:e,at,expected:0,done:0,onlyRepeat:true,targetSeen:false};
   for(const x of items){
    if(!obj(x)||x.type!=='function_call'||typeof x.call_id!=='string'||typeof x.name!=='string')continue;
    group.expected++;
    if(x.name==='edit'){if(editRequests++===0)firstEditAttemptAt=at;}
    let args:JsonObject={};
    if((x.name==='read'||x.name==='search')&&typeof x.arguments==='string')try{const a:unknown=JSON.parse(x.arguments);if(obj(a))args=a;}catch{/* opaque/invalid calls confer no evidence */}
    byCall.set(x.call_id,{name:x.name,args});if(x.name!=='read'&&x.name!=='search')group.onlyRepeat=false;
   }
   continue;
  }
  if(e.kind!=='tool.result'||typeof p.callId!=='string'||!group||e.turnId!==group.event.turnId)continue;
  const c=byCall.get(p.callId);if(!c)continue;group.done++;
  const data=obj(p.data)?p.data:{};
  if(p.status==='rejected'&&(['PROTECTED','PATH_DENIED','EACCES','EPERM','PERMISSION_DENIED','SANDBOX_UNAVAILABLE'].includes(String(data.code))))denied=true;
  if(c.name==='verify'){if(verificationReceipts++===0)firstVerificationAt=group.at;}
  if(c.name==='edit'&&p.status==='applied'||c.name==='exec'&&p.status==='ok'&&uint(data.importedFiles)&&data.importedFiles>0){
   if(appliedEdits++===0)firstAppliedEditAt=group.at;
  }
  if(c.name==='edit'||c.name==='exec'){seen.clear();literals.clear();literalCalls.clear();latestRevision.clear();continue;}
  if(c.name!=='read'&&c.name!=='search')continue;
  const o=observe(c,p);
  if(o.kind==='repeat'){repeatedResearchResults++;lastRepeatAt=group.at;}else if(o.kind==='new'){newResearchResults++;lastNewDataAt=group.at;}else{insufficientResearchResults++;}
  group.onlyRepeat&&=o.kind==='repeat'&&o.eligible;group.targetSeen||=o.target;
 }
 finish();
 const sameWindow=currentWindow===windowId,remaining=uint(report.remainingRequests)?report.remainingRequests:null;
 const ready=sameWindow&&literals.size>0&&!denied;
 const reminder=goal==='change'&&options.profile==='edit'&&ready&&notes===0&&editRequests===0&&appliedEdits===0&&verificationReceipts===0&&repeatTurns>=2&&
   ords.total!==null&&ords.total>=3&&remaining!==null&&remaining>=2&&remaining<=3;
 return {reminder,metrics:{v:1,goal,physicalRequests:ords.total,remainingRequests:remaining,newResearchResults,repeatedResearchResults,insufficientResearchResults,
  lastNewDataAt,lastRepeatAt,consecutiveRepeatTurns:sameWindow?repeatTurns:0,evidence:ready?'revisioned-read':'insufficient',editRequests,firstEditAttemptAt,
  appliedEdits,firstAppliedEditAt,verificationReceipts,firstVerificationAt,reminders:notes}};
}

export {focusedCycleProgress,isFocusedNote,FOCUSED_CYCLE_RULE,FOCUSED_ACTION_NOTE} from "./focused-progress.js";
export type {FocusInputs} from "./focused-progress.js";
