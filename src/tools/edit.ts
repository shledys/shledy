import {join} from 'node:path';
import {lstat} from 'node:fs/promises';
import type {EditOperation,EditPlan,JsonObject,ToolResult,Workspace} from '../contracts/index.js';
import {decodeBytes,digest,ensureWritable,canCreateDiagnosticTest,checkedPath,errorCode,MAX_FILE,PolicyError,reject} from '../workspace/policy.js';
import {assertNewPath,diffFile,loadJson,optionalBytes,putTreeFile,saveJson,workspaceMeta} from '../workspace/files.js';
import {originalOffset,locateWrite,resolvedMetadata,type RecordedFile} from '../context/resolved-receipt.js';
import {validateOperationPaths,validateStage16SavedPlan,stage16PlanSeal,validateRecoveryPrefix,validateFreshPostimages} from './stage16-edit-validation.js';
import {validatePostimage,formatPreflightError} from './stage20-preflight.js';
type FileChange=RecordedFile;
type SavedPlan=EditPlan&{files:FileChange[]};
export type Receipt={v:1;kind:'edit'|'exec';request:string;planId?:string;planSeal?:string;started:string[];result?:ToolResult};
function isRecord(v:unknown):v is Record<string,unknown>{return v!==null&&typeof v==='object'&&!Array.isArray(v);}
export function opName(id:unknown):string{if(typeof id!=='string'||!id||id.length>512||/[\x00-\x1f]/.test(id))reject('OPERATION_ID_REQUIRED','A host-issued operationId is required.');return digest(id);}
export const receiptPath=(w:Workspace,id:string)=>join(w.stateDir,'ops',opName(id)+'.json');
export const planPath=(w:Workspace,id:string)=>join(w.stateDir,'plans',id+'.json');
export const result=(callId:string,status:ToolResult['status'],output:string,code?:string):ToolResult=>({callId,status,complete:true,output,...(code?{data:{code}}:{})});
export function fail(id:string,e:unknown):ToolResult{
 const code=errorCode(e);const msg=e instanceof PolicyError?e.message:code==='ENOENT'?'Project path does not exist.':'The operation could not be completed safely.';
 return result(id,'rejected',code+': '+msg,code);
}
export function parseOps(v:unknown):EditOperation[]{
 if(!Array.isArray(v)||v.length<1||v.length>32)reject('INVALID_ARGUMENT','Supply 1–32 edit operations.');let total=0;
 const ops=v.map(x=>{
  if(!isRecord(x)||Object.keys(x).some(k=>!['path','revision','oldText','newText'].includes(k))||typeof x.path!=='string'||typeof x.newText!=='string'||!(x.revision===null||typeof x.revision==='string'&&/^[0-9a-f]{64}$/.test(x.revision))||!(x.oldText===null||typeof x.oldText==='string'&&x.oldText.length>0)||(x.revision===null)!==(x.oldText===null))reject('INVALID_ARGUMENT','Expected {path,revision,oldText,newText}; create requires revision:null and oldText:null.');
  if(!(x.revision===null&&x.oldText===null&&canCreateDiagnosticTest(x.path)))ensureWritable(x.path);if(x.newText!==WellFormed(x.newText)||(typeof x.oldText==='string'&&x.oldText!==WellFormed(x.oldText)))reject('NOT_TEXT','Ill-formed Unicode.');
  const next=Buffer.from(x.newText),old=x.oldText===null?null:Buffer.from(x.oldText);
  total+=next.length+(old?.length??0);if(next.length>MAX_FILE||(old?.length??0)>MAX_FILE||total>2*MAX_FILE)reject('EDIT_LIMIT','Edit payload is too large.');
  decodeBytes(next);if(old)decodeBytes(old);
  return{path:x.path,revision:x.revision as string|null,oldText:x.oldText as string|null,newText:x.newText};
 });
 validateOperationPaths(ops);return ops;
}
function WellFormed(s:string){return s.toWellFormed();}
// Coordinates are host metadata, never accepted in model-supplied operations.
function positioned(ops:EditOperation[],starts?:readonly (number|null)[]):EditOperation[]{
 if(!starts)return ops;
 if(ops.length!==starts.length)reject('INVALID_ARGUMENT','Invalid bound coordinates.');
 return ops.map((o,i)=>{
  const start=starts[i];
  if(start===null||start===undefined)return o;
  if(o.oldText===null||!Number.isSafeInteger(start)||start<1)reject('INVALID_ARGUMENT','Invalid bound coordinates.');
  return {...o,boundStart:start};
 });
}
export const planKey=(ops:EditOperation[],starts?:readonly (number|null)[])=>digest(JSON.stringify(positioned(ops,starts)));
/** Convert LF-normalized indices back into the untouched physical buffer's UTF-16 offsets.
 * Model ranges are never interpreted as byte offsets. Non-edited mixed line endings stay untouched.
 */
function rewrite(before:Buffer,ops:EditOperation[]):Buffer{
 const {text,raw,bom}=decodeBytes(before);const crlf=(raw.match(/\r\n/g)??[]).length;
 // Coarse mapping is built only for actual replacements (max 32), not an attacker-sized dense offset array.
 const spans=ops.map(op=>{const old=op.oldText!.replace(/\r\n|\r/g,'\n');const i=originalOffset(text,old,op.boundStart);
  if(i===-2)reject('AMBIGUOUS','Old text is not unique in '+op.path+'.');
  if(i<0)reject('NO_MATCH','Exact old text does not occur in '+op.path+'.');
  return{i,end:i+old.length,replacement:op.newText.replace(/\r\n|\r/g,'\n')};
 }).sort((a,b)=>a.i-b.i);
 for(let i=1;i<spans.length;i++)if(spans[i]!.i<spans[i-1]!.end)reject('OVERLAP','Batch replacements intersect in one file.');
 const boundaries=[...new Set(spans.flatMap(s=>[s.i,s.end]))].sort((a,b)=>a-b);const offset=new Map<number,number>();let norm=0,physical=0;
 for(const k of boundaries){while(norm<k){physical+=raw[physical]==='\r'&&raw[physical+1]==='\n'?2:1;norm++;}offset.set(k,physical);}
 let updated=raw;for(const s of spans.toReversed()){
  const i=offset.get(s.i)!,j=offset.get(s.end)!;
  const local=raw.slice(i,j).match(/\r\n|[\r\n]/)?.[0];const nearby=local??raw.slice(j).match(/\r\n|[\r\n]/)?.[0]??(crlf?'\r\n':'\n');
  updated=updated.slice(0,i)+s.replacement.replace(/\n/g,nearby)+updated.slice(j);
 }
 // EOF convention belongs to the file, not an accidental extra/missing delimiter in the replacement.
 const originalEnding=raw.match(/(?:\r\n|[\r\n])$/)?.[0];if(originalEnding&&!/[\r\n]$/.test(updated))updated+=originalEnding;
 if(!originalEnding&&/[\r\n]$/.test(updated))updated=updated.replace(/[\r\n]+$/,'');
 const out=Buffer.from((bom?'\uFEFF':'')+updated);
 if(out.length>MAX_FILE)reject('FILE_LIMIT','Result exceeds the file limit.');decodeBytes(out);return out;
}
async function proveNewPath(w:Workspace,p:string){
 await assertNewPath(w,p);if(!canCreateDiagnosticTest(p))return;const base=join(w.stateDir,'base');
 try{await lstat(await checkedPath(base,p,true));}catch(e){if(errorCode(e)==='ENOENT')return;throw e;}
 reject('PROTECTED','A baseline test cannot be recreated as a new diagnostic.');
}
export type SyntaxCheck=(path:string,text:string,old:string|null)=>Promise<string|undefined>;
export async function createPlan(input:EditOperation[],w:Workspace,resolved=false,preflight=false,starts?:readonly (number|null)[],syntaxCheck?:SyntaxCheck):Promise<EditPlan>{
 await workspaceMeta(w);const ops=parseOps(input),planId=planKey(ops,starts);const groups=new Map<string,EditOperation[]>();
 for(const op of positioned(ops,starts)){const g=groups.get(op.path)??[];g.push(op);groups.set(op.path,g);}
 const files:FileChange[]=[],chunks:string[]=[];let total=0;
 for(const [p,group] of groups){const before=await optionalBytes(w.root,p),base=before===null?null:digest(before);
  if(group.some(op=>op.revision!==base))reject('STALE','Content revision differs from the supplied revision: '+p);
  if(base===null)await proveNewPath(w,p);
  if(base===null&&group.length!==1)reject('OVERLAP','A file may only be created once.');
  const after=before===null?Buffer.from(group[0]!.newText):rewrite(before,group);
  total+=(before?.length??0)+after.length;if(total>8*MAX_FILE)reject('EDIT_LIMIT','Batch exceeds 8 MiB planning bound.');
  const target=digest(after);if(target===base)reject('NO_CHANGE','Replacement makes no change to '+p);
  if(preflight){
   const beforeText=before===null?null:decodeBytes(before).text;
   const afterText=decodeBytes(after).text;
   const issue=validatePostimage(p,afterText,beforeText);
   if(issue)reject(issue.code,formatPreflightError(issue));
   const syntax=await syntaxCheck?.(p,afterText,beforeText);if(syntax)reject('INVALID_ARGUMENT',syntax);
  }
  const file:FileChange={path:p,base,target,bytes:after.toString('base64')};if(resolved)file.locator=locateWrite(planId,before,after,file,group);
  chunks.push(diffFile(p,before,after));files.push(file);
 }
 const diff=chunks.join('');const saved:SavedPlan={planId,operations:ops,diff,files};
 await saveJson(planPath(w,planId),saved);return{planId,operations:ops,diff};
}
async function classify(w:Workspace,files:FileChange[],started:string[],capture=false){
 const preimages=new Map<string,Buffer|null>();
 const rows:{path:string;observed:string|null;state:'applied'|'untouched'|'diverged'|'unreadable'}[]=[],revisions:Record<string,string>=Object.create(null);
 for(const f of files){try{const b=await optionalBytes(w.root,f.path),observed=b===null?null:digest(b);if(observed!==null)revisions[f.path]=observed;
   const state=observed===f.target&&started.includes(f.path)?'applied':observed===f.base?'untouched':'diverged';rows.push({path:f.path,observed,state});if(capture&&state==='untouched')preimages.set(f.path,b);
  }catch{rows.push({path:f.path,observed:null,state:'unreadable'});}}
 return{rows,revisions,preimages};
}
export async function applyPlan(plan:EditPlan,w:Workspace,id:string,hook?:((i:number,w:Workspace)=>void|Promise<void>),signal?:AbortSignal,resolved=false,starts?:readonly (number|null)[]):Promise<ToolResult>{
 opName(id);await workspaceMeta(w);
 const ops=parseOps(plan.operations),request=planKey(ops,starts);let journal=await loadJson<Receipt>(receiptPath(w,id));
 if(journal&&(journal.request!==request||journal.kind!=='edit'))return{...result(id,'rejected','Operation ID is already bound to a different request.','OPERATION_ID_REUSE'),operationId:id};
 if(plan.planId!==request)reject('INVALID_PLAN','Plan id does not match its operations.');
 let saved:SavedPlan;
 try{
  saved=validateStage16SavedPlan(await loadJson<unknown>(planPath(w,plan.planId)),ops,request);
  if(journal&&!validateRecoveryPrefix(journal.started,saved,journal.planSeal))reject('INVALID_PLAN','Stored recovery plan changed.');
 }catch(e){
  // A previous physical publication may already have happened. A damaged
  // recovery record is never a fresh rejected/no-write claim or a replay.
  if(journal)return{callId:id,operationId:id,status:'unknown',complete:false,output:'INVALID_PLAN: stored recovery plan cannot be reconciled safely; no edits replayed.',data:{code:'INVALID_PLAN'}};
  reject('INVALID_PLAN','Stored plan failed the exact operation integrity check.');
 }
 async function keep(r:ToolResult){r.operationId=id;
 if(resolved)r.data={...r.data,...resolvedMetadata(r,ops,request,saved!.files)};
 if(r.status==='applied'){if(Buffer.byteLength(saved!.diff)<=16*1024)r.diff=saved!.diff;else r.data={...r.data,diffAvailableViaWorkspace:true};}journal!.result=r;await saveJson(receiptPath(w,id),journal);return r;}
 if(journal){
  if(journal.result?.status==='rejected')return journal.result;
  const {rows,revisions}=await classify(w,saved.files,journal.started);
  if(rows.every(r=>r.state==='applied'))return keep({callId:id,status:'applied',complete:true,output:'Confirmed previously applied plan.',revisions,data:{files:rows,planId:request}});
  const reason=journal.result?.status==='applied'?'REPLAY_DIVERGED':'PARTIAL';
  return keep({callId:id,status:'unknown',complete:false,output:'Saved operation reconciled to actual bytes; no edits replayed.',revisions,data:{code:reason,files:rows,planId:request}});
 }
 journal={v:1,kind:'edit',request,planId:request,planSeal:stage16PlanSeal(saved),started:[]};
 // An all-file preflight is completed before publishing any new bytes.
 const before=await classify(w,saved.files,[],true);if(before.rows.some(r=>r.state!=='untouched')){
  return keep({...result(id,'rejected','STALE: at least one file changed; nothing written.','STALE'),revisions:before.revisions,data:{code:'STALE',files:before.rows}});
 }
 validateFreshPostimages(saved,positioned(ops,starts),before.preimages,rewrite);
 await saveJson(receiptPath(w,id),journal);
 try{
  let i=0;for(const f of saved.files){signal?.throwIfAborted();journal.started.push(f.path);await saveJson(receiptPath(w,id),journal);
   if(f.base===null)await proveNewPath(w,f.path);
   await putTreeFile(w.root,f.path,Buffer.from(f.bytes,'base64'),f.base);
   await hook?.(++i,w);
  }
 }catch(e){
  const {rows,revisions}=await classify(w,saved.files,journal.started);
  const written=rows.some(x=>x.state==='applied'), uncertain=written||rows.some(x=>x.state==='unreadable');
  const code=uncertain?'PARTIAL':errorCode(e)==='STALE'?'STALE':'EDIT_FAILED';
  return keep({callId:id,status:uncertain?'unknown':'rejected',complete:!uncertain,output:code+': compared actual hashes for all paths; check per-file outcomes.',revisions,data:{code,files:rows,planId:request}});
 }
 const {rows,revisions}=await classify(w,saved.files,journal.started);const ok=rows.every(r=>r.state==='applied');
 return keep({callId:id,status:ok?'applied':'unknown',complete:ok,output:ok?'Applied '+rows.length+' file(s).':'Some post-write revisions could not be confirmed.',revisions,data:ok?{files:rows,planId:request}:{code:'PARTIAL',files:rows,planId:request}});
}
export async function executeEdit(v:unknown,w:Workspace,id:string,hook?:((i:number,w:Workspace)=>void|Promise<void>),signal?:AbortSignal,resolved=false,preflight=false,starts?:readonly (number|null)[],syntaxCheck?:SyntaxCheck):Promise<ToolResult>{
 opName(id);const ops=parseOps(v),request=planKey(ops,starts);const ledger=await loadJson<Receipt>(receiptPath(w,id));
 if(ledger?.kind==='edit'&&ledger.request===request&&ledger.result?.data?.unplanned===true)return ledger.result;
 if(ledger)return applyPlan({planId:request,operations:ops,diff:''},w,id,hook,signal,resolved,starts);
 let plan:EditPlan;try{plan=await createPlan(ops,w,resolved,preflight,starts,syntaxCheck);}catch(e){const r=fail(id,e);r.operationId=id;r.data={...r.data,unplanned:true};if(resolved)Object.assign(r.data,resolvedMetadata(r,ops,request,[]));
 await saveJson(receiptPath(w,id),{v:1,kind:'edit',request,started:[],result:r} satisfies Receipt);return r;}
 return applyPlan(plan,w,id,hook,signal,resolved,starts);
}
