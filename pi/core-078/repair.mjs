import {missingAnchors} from '../anchors.mjs';
import {randomUUID} from 'node:crypto';

const fields=a=>a.files??[a];
const positive=n=>Number.isSafeInteger(n)&&n>0&&n<1e7;
function span(op){
 if(!op||typeof op!=='object')return [];
 if(op.del!=null)return Array.isArray(op.del)?op.del:[op.del,op.del];
 const n=op.at??op.start??op.before??op.after;
 return [n,op.end??n];
}
// Ask the host for evidence only. Neither these coordinates nor a draft
// confer write authority. The actual operation goes through prepareEdits.
export function planGaps(calls,visible,writable,detail){
 if(!Array.isArray(calls)||!writable)return [];
 const gaps=new Set();
 for(const c of calls){
   if(!Array.isArray(fields(c.args)))continue;
   for(const f of fields(c.args)){
     const file=visible?.get(f?.path);
     if(!writable.has(f?.path)||file?.bad||!Array.isArray(f.ops)||f.ops.length>32||
        f.revision!==undefined&&file?.revision!==f.revision)continue;
     for(const op of f.ops){
       const [a,b]=span(op);
       if(!positive(a)||!positive(b)||b<a||b-a>=400)continue;
       const add=(x,y)=>gaps.add(f.path+':'+x+'-'+y);
       if(op.del!=null||/Blank (anchor|range)|needs a free/.test(detail)){
         if(a>1&&!file?.rows.has(a-1))add(a-1,a-1);
         if(!file?.rows.has(b+1))add(b+1,b+1);
       }
       for(const range of missingAnchors([{args:{path:f.path,ops:[op]}}],visible))gaps.add(range);
     }
   }
 }
 return [...gaps].slice(0,5);
}
export function repair078(){
 let ticket;
 const stats={saved:0,resumed:0,invalid:0,planned:0,read:0,split:0,review:0,flagged:0};
 function clear(){ticket=undefined}
 function hold(calls,visible,writable,result){
   clear();
   if(result.data?.code!=='VISIBLE_EDIT_EVIDENCE_REQUIRED'||!writable||!calls)return '';
   const gaps=planGaps(calls,visible,writable,result.output);
   if(!gaps.length)return '';
   result.data.gaps=gaps;stats.planned++;
   if(calls.length!==1||Buffer.byteLength(JSON.stringify(calls[0].args))>65536)return '';
   const args=calls[0].args;
   if(args.retry_op||args.resume_batch||args.repair_delta||args.operations||!Array.isArray(fields(args)))return '';
   const revs=new Map();
   for(const f of fields(args)){
     const file=visible?.get(f?.path);
     if(!writable.has(f?.path)||!file?.revision||file.bad||!Array.isArray(f.ops)||!f.ops.length||
        f.revision!==undefined&&file.revision!==f.revision)return '';
     revs.set(f.path,file.revision);
   }
   ticket={args:structuredClone(args),id:randomUUID(),revs};
   stats.saved++;
   return ' After inspecting the missing rows, if the original batch is correct, send edit with resume_batch:"'+ticket.id+'" and finalSummary only. Otherwise correct the affected operation.';
 }
 function prepare(calls,visible,writable){
   if(!calls.some(c=>Object.hasOwn(c.args,'resume_batch')))return calls;
   const c=calls[0],a=c.args;
   const deny=()=>{stats.invalid++;return undefined};
   if(calls.length!==1||!ticket||ticket.id!==a.resume_batch||
      Object.keys(a).some(k=>!['resume_batch','finalSummary'].includes(k)))return deny();
   for(const [path,rev] of ticket.revs){
     const f=visible?.get(path);
     if(!writable?.has(path)||!f||f.bad||f.revision!==rev)return deny();
   }
   const restored=[{...c,args:{...structuredClone(ticket.args),finalSummary:a.finalSummary}}];
   if(missingAnchors(restored,visible).length)return deny();
   clear();stats.resumed++;
   return restored;
 }
 return {stats,clear,prepare,hold};
}

// Review evidence of accidental losses in a narrowly specified preservation
// contract. These are prompts for a single inspection, never a correctness oracle.
export function behavior(task,diff){
 if(typeof diff!=='string'||diff.length>600000)return [];
 const findings=new Set();
 const preserve=/\b(?:retain|preserve|keep|unchanged|backward[s]? compatible)\b|сохран|не меня/iu.test(task);
 if(!preserve)return [];
 for(const part of diff.split(/^diff --git |^--- /m)){
   const lines=part.split('\n');
   const removed=lines.filter(x=>x[0]==='-').map(x=>x.slice(1));
   const added=lines.filter(x=>x[0]==='+'&&!x.startsWith('+++')).map(x=>x.slice(1)).join('\n');
   if(!removed.length)continue;
   for(const line of removed){
     const api=/^\s*(?:export (?:default )?(?:async )?(?:function|class|const)|pub (?:async )?(?:fn|struct|enum)|func)\s+([a-zA-Z_]\w*)/.exec(line)?.[1];
     if(api&&/\b(?:public|API|exports?|signature)\b/i.test(task)&&!new RegExp('\\b'+api+'\\b').test(added))
       findings.add('public declaration removed: '+api);
     if(/\b(?:error|exception|reject|invalid)\b/i.test(task)&&/^\s*(?:throw |raise |return (?:Err\(|nil,\s*[^n]))/.test(line)&&
        !/\b(?:throw|raise|Err|error|return|panic|bail)\b|\?/.test(added))
       findings.add('error path removed without visible replacement');
     if(/\b(?:default|fallback|empty)\b/i.test(task)&&/^\s*return\s+(?:None|null|false|0|undefined)\s*;?\s*$/.test(line)&&
        !/\b(?:return|None|null|false|0|undefined)\b/.test(added))
       findings.add('fallback return removed');
   }
 }
 return [...findings].slice(0,3);
}
