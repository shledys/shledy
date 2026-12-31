/** A saved edit plan is a local recovery record, not permission to change any
 * other file. Bind every postimage to the actual authorized operation set;
 * rederive fresh postimages from the revision-checked bytes before the first
 * publication. The integrity seal detects changed recovery records, not a
 * hostile process that owns the entire private agent state directory. */
import type {EditOperation,EditPlan} from '../contracts/index.js';
import type {RecordedFile} from '../context/resolved-receipt.js';
import {locateWrite} from '../context/resolved-receipt.js';
import {decodeBytes,digest,MAX_FILE,reject} from '../workspace/policy.js';
import {diffFile} from '../workspace/files.js';
export type Stage16SavedPlan=EditPlan&{files:RecordedFile[]};
const record=(x:unknown):x is Record<string,unknown>=>!!x&&typeof x==='object'&&!Array.isArray(x);
const rev=(x:unknown):x is string=>typeof x==='string'&&/^[a-f0-9]{64}$/u.test(x);
const invalid=():never=>reject('INVALID_PLAN','Stored plan does not match the authorized exact replacements.');
export function validateOperationPaths(ops:readonly EditOperation[]){
 if(process.platform!=='win32')return;
 const seen=new Map<string,string>();
 for(const op of ops){const k=op.path.toLowerCase(),old=seen.get(k);if(old!==undefined&&old!==op.path)reject('INVALID_ARGUMENT','Use one exact path spelling per edit file.');seen.set(k,op.path);}
}
export function operationGroups(ops:readonly EditOperation[]){
 const groups=new Map<string,EditOperation[]>();for(const op of ops){const group=groups.get(op.path);if(group)group.push(op);else groups.set(op.path,[op]);}return groups;
}
export function validateStage16SavedPlan(value:unknown,ops:readonly EditOperation[],request:string):Stage16SavedPlan{
 if(!record(value)||value.planId!==request||!Array.isArray(value.operations)||value.operations.length!==ops.length||!Array.isArray(value.files)||
    typeof value.diff!=='string'||Buffer.byteLength(value.diff)>32*MAX_FILE)return invalid();
 for(const [i,o] of ops.entries()){
  const item:unknown=value.operations[i];if(!record(item)||Object.keys(item).length!==4||item.path!==o.path||item.revision!==o.revision||item.oldText!==o.oldText||item.newText!==o.newText)return invalid();
 }
 const groups=operationGroups(ops);if(value.files.length!==groups.size)return invalid();let i=0,total=0;
 for(const [path,group] of groups){
  const f:unknown=value.files[i++];if(!record(f)||f.path!==path||f.base!==group[0]!.revision||group.some(o=>o.revision!==f.base)||
   !rev(f.target)||f.target===f.base||f.base===null&&group.length!==1||typeof f.bytes!=='string'||f.bytes.length>Math.ceil(MAX_FILE*4/3)+4)return invalid();
  const b=Buffer.from(f.bytes,'base64');
  if(b.length>MAX_FILE||b.toString('base64')!==f.bytes||digest(b)!==f.target)return invalid();total+=b.length;if(total>8*MAX_FILE)return invalid();
  try{decodeBytes(b);}catch{return invalid();}
 }
 return value as unknown as Stage16SavedPlan;
}
export function stage16PlanSeal(plan:Stage16SavedPlan){return digest(JSON.stringify([1,plan.planId,plan.operations,plan.files,plan.diff]));}
export function validateRecoveryPrefix(started:unknown,plan:Stage16SavedPlan,knownSeal:unknown){
 if(knownSeal!==undefined&&(!rev(knownSeal)||knownSeal!==stage16PlanSeal(plan)))return false;
 return Array.isArray(started)&&started.length<=plan.files.length&&started.every((p,i)=>p===plan.files[i]!.path);
}
export function validateFreshPostimages(plan:Stage16SavedPlan,ops:readonly EditOperation[],preimages:ReadonlyMap<string,Buffer|null>,rewrite:(before:Buffer,ops:EditOperation[])=>Buffer){
 const groups=operationGroups(ops),diffs:string[]=[];
 for(const f of plan.files){
  if(!preimages.has(f.path))return invalid();const before=preimages.get(f.path)!;
  if((before===null?null:digest(before))!==f.base)return invalid();
  const group=groups.get(f.path)!;
  let after:Buffer;try{after=before===null?Buffer.from(group[0]!.newText):rewrite(before,group);}catch{return invalid();}
  if(!after.equals(Buffer.from(f.bytes,'base64'))||digest(after)!==f.target)return invalid();
  if(f.locator!==undefined&&!sameLocator(f.locator,locateWrite(plan.planId,before,after,f,group)))return invalid();
  diffs.push(diffFile(f.path,before,after));
 }
 if(diffs.join('')!==plan.diff)return invalid();
}
function sameLocator(a:unknown,b:unknown){return JSON.stringify(a)===JSON.stringify(b);}
