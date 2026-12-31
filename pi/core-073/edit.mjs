import {createRequire} from 'node:module';
import {randomUUID} from 'node:crypto';
import {digest} from '../../dist/src/workspace/policy.js';

import {normalize,recovery,excerpt} from '../core-074/recovery.mjs';
let addon;
try{addon=createRequire(import.meta.url)('../../native/intelligence-070/target/release/shledy_intelligence_070.node')}catch{}
export const available=typeof addon?.lowerEdit==='function';
const lower=req=>JSON.parse(addon.lowerEdit(JSON.stringify(req)));
const names=['replace_function','replace_body','insert_member'];
const exact=(obj,keys)=>Object.keys(obj).length===keys.length&&keys.every(k=>Object.hasOwn(obj,k));
const string={type:'string',minLength:1,maxLength:65536};
export function schema(defs){
 const p=defs.find(d=>d.name==='edit').parameters.properties;
 for(const ops of new Set([p.ops,p.files.items.properties.ops])){
   for(const name of names)ops.items.anyOf.push({type:'object',properties:{[name]:string,text:string},required:[name,'text'],additionalProperties:false});
 }
 p.repair_delta={type:'object',properties:{id:string,find:string,replace:{type:'string',maxLength:65536}},required:['id','find','replace'],additionalProperties:false};
}
export function describe(tools,eligible){
 if(eligible===false)return;
 const edit=tools.find(t=>t.name==='edit');
 edit.description+=' For fully visible unique functions prefer ops:[{replace_function:"name",text:"complete definition"}] or {replace_body:"name",text:"body only"}; insert_member names a class. On syntax rejection use repair_delta:{id,find,replace} alone with finalSummary to fix one unique literal in rejected text.';
}
function full(file){
 if(!file||file.bad||!file.rows.size||file.rows.size>2500)return;
 const lines=[];
 for(let i=1;i<=file.rows.size;i++){
   const line=file.rows.get(i);
   if(typeof line!=='string')return;
   lines.push(line);
 }
 for(const sep of ['\n','\r\n']){
   const text=lines.join(sep);
   if(Buffer.byteLength(text)>131072)return;
   if([text,text+sep].some(t=>digest(t)===file.revision))return lines.join('\n');
 }
}
function entries(a){return a.files??[a]}
function literals(a){
 const fields=[];
 for(const f of entries(a))for(const op of f.ops??[]){
   for(const k of ['text','newText','replace'])if(typeof op[k]==='string')fields.push([op,k]);
 }
 return fields;
}
// Hints describe contract risks, never reject code based only on task wording.
export function focusedEditPlan(task){
 const ascii=/\bascii\b/i.test(task)&&/digit|цифр|числ|numeric|letter|букв|alnum/iu.test(task);
 return ' All writable files are attached in full. Work from these now. Aim for one edit call. Check each contract clause once; do not simulate tests or explore alternate implementations. Prefer the simplest standard library solution. For partial edits preserve neighboring control flow, handlers and output calls. Use replace_body only for listed functions. No narration.'+
   (ascii?' Check character sets explicitly: Unicode character predicates can admit non-ASCII input or make conversion throw.':'');
}
export function eligibleBodies(visible,writable){
 const list=[];
 for(const [path,file] of visible??[]){
   if(!writable?.has(path)||!/\.(?:rs|go|py|[cm]?[jt]sx?)$/i.test(path))continue;
   const source=full(file);
   if(!source||source.length>9000)continue;
   let checked=0;
   for(const m of source.matchAll(/^\s*(?:(?:export|async|pub|private|public|static)\s+)*(?:def|fn|function|func)\s+([A-Za-z_]\w{0,48})\s*\(/gm)){
     if(++checked>12)break;
     const name=m[1],r=lower({source,path,name,op:'replace_body',text:'x'});
     if(r?.end-r?.start>=3)list.push(name);
     if(list.length>=8)return list;
   }
 }
 return list;
}
export function editor(){
 const guard=recovery();
 let draft;
 const stats={structural:0,drafts:0,deltas:0};
 function prepare(calls,visible){
   const next=structuredClone(calls);
   const deny=key=>{guard.fail(key);return undefined};
   for(const c of next){
     let a=c.args;
     if(Object.hasOwn(a,'repair_delta')){
       const d=a.repair_delta;
       if(next.length!==1||!draft||!d||!exact(d,['id','find','replace'])||d.id!==draft.id||
         !d.find||typeof d.find!=='string'||typeof d.replace!=='string'||Object.keys(a).some(k=>!['repair_delta','finalSummary'].includes(k)))return deny('delta_shape');
       for(const [path,revision] of draft.revisions){
         const file=visible?.get(path);
         if(!file||file.bad||file.revision!==revision)return deny('delta_revision');
       }
       const copy=structuredClone(draft.args);
       const matches=literals(copy).filter(([op,k])=>op[k].includes(d.find));
       if(matches.length!==1)return deny('delta_match');
       const [op,k]=matches[0];
       const patched=lower({op:'delta',source:op[k],name:d.find,text:d.replace});
       if(typeof patched!=='string')return deny('delta_literal');
       op[k]=patched;
       if(a.finalSummary)copy.finalSummary=a.finalSummary;
       c.args=a=copy;
       stats.deltas++;
     }
     for(const f of entries(a))for(const [i,op] of (f.ops??[]).entries()){
       if(!op||typeof op!=='object')return deny('shape');
       if(!a.repair_delta&&!Object.hasOwn(calls[0].args,'repair_delta'))normalize(op,visible?.get(f.path),guard.stats);
       const name=names.find(n=>Object.hasOwn(op,n));
       if(!name)continue;
       if(!exact(op,[name,'text'])||typeof f.path!=='string'||!/\.(?:rs|go|py|[cm]?[jt]sx?)$/i.test(f.path))return deny('structural_shape');
       const source=full(visible?.get(f.path));
       if(!source)return deny('incomplete');
       const result=lower({source,path:f.path,op:name,name:op[name],text:op.text});
       if(!result)return deny('symbol');
       f.ops[i]=result;
       stats.structural++;
     }
   }
   return next;
 }
 function remember(calls,visible){
   draft=undefined;
   if(calls?.length!==1)return;
   const args=calls[0].args;
   if(args.operations||!literals(args).length||Buffer.byteLength(JSON.stringify(args))>131072)return;
   const revisions=new Map();
   for(const {path} of entries(args)){
     const file=visible?.get(path);
     if(!file||file.bad||!file.revision)return;
     revisions.set(path,file.revision);
   }
   draft={args:structuredClone(args),revisions,id:randomUUID()};
   stats.drafts++;
   return draft.id;
 }
 function feedback(output){
   if(!draft)return '';
   const context=excerpt(draft.args,output);
   if(context)guard.stats.compact++;
   return context;
 }
 return {prepare,remember,feedback,guard,clear(){draft=undefined;guard.reset()},stats};
}
