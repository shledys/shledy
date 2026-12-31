
import {createHash} from 'node:crypto';
import {parse} from '../core-070/quality.mjs';
import {preflightEdits} from '../core-092/proposal.mjs';
import {buildContract,verifySemantics} from '../core-092/verify.mjs';
import {decodeBytes} from '../../dist/src/workspace/policy.js';
import {analyzePatchContract} from './contract114.mjs';

export function strategy111(plan,mode){
 if(!plan||mode!=='build')return 'inspect';
 const complete=plan.full&&plan.allWritableComplete&&plan.targets.length&&plan.targets.every(t=>t.complete);
 const bounded=plan.bytes<=38000&&plan.targets.length<=4&&!plan.writableDocs?.length;
 if(complete&&bounded&&!plan.increment?.enabled)return 'proposal';
 return plan.full?'batch':'linked';
}
export function guide111(plan,route){
 const action=route==='proposal'
   ?'Return a single JSON patch now. Only use read tools if a missing dependency affects the solution.'
   :route==='linked'?'Use one parallel batch for uncovered dependencies. Edit as soon as the necessary evidence is in view.'
   :'Implement related files in one edit batch. For long changes commit a coherent part early, then finish remaining work.';
 return action+' Check the requested behavior against callers, errors, order, mutation and boundary cases. Reason briefly, avoid duplicate drafts and full-file rewrites. Use small unique anchors. Keep the final summary to one sentence.';
}
export function progress111(){
 let previous,stalls=0;
 const counters={repeated:0,compacted:0};
 return {counters,frame(input){
   const calls=new Map(),results=[],seen=new Map();
   for(const [i,e] of input.entries()){
     if(e.type==='function_call')calls.set(e.call_id,e);
     if(e.type!=='function_call_output')continue;
     const call=calls.get(e.call_id);
     if(!call)continue;
     if(!['grep','read','find','ls'].includes(call.name)){seen.clear();results.length=0;continue;}
     if(typeof e.output!=='string')continue;
     const key=createHash('sha256').update(JSON.stringify([call.name,call.arguments,e.output])).digest('hex');
     results.push(key);
     if(seen.has(key)&&e.output.length>300){
       const old=seen.get(key);
       input[old]={...input[old],output:'Identical read appears below for the same request.'};
       counters.compacted++;
     }
     seen.set(key,i);
   }
   const last=results.at(-1);
   if(last&&(last===previous||results.slice(0,-1).includes(last))){
     stalls++;counters.repeated++;
     input.push({type:'message',role:'user',content:'Unchanged evidence. Do not repeat the same search. Use a precise missing range or apply the supported edit now.'});
     if(stalls>=3)throw Error('NO_PROGRESS');
   }else stalls=0;
   previous=last;
   return input;
 }};
}
export function preview111(old,edits){
 const ordered=preflightEdits(old,edits).map(e=>({...e,i:old.indexOf(e.oldText)})).sort((a,b)=>b.i-a.i);
 for(const e of ordered)old=old.slice(0,e.i)+e.newText+old.slice(e.i+e.oldText.length);
 return old;
}
export async function audit111(prompt,before,after,changed,opts={}){
 const current=new Map(),old=new Map(),delta=new Map();
 for(const p of changed){
   const a=before.get(p),b=after.get(p);
   if(!b)continue;
   const prev=a?decodeBytes(a).text:'',next=decodeBytes(b).text;
   const line=await parse(p,next);
   if(line>0&&(!a||await parse(p,prev)===0))return {issue:'syntax',hint:JSON.stringify(p)+' line '+line+' has a new syntax error.'};
   if(/^(?:<<<<<<< |>>>>>>> )/m.test(next)&&!/^(?:<<<<<<< |>>>>>>> )/m.test(prev))
     return {issue:'conflict',hint:'Resolve merge markers in '+JSON.stringify(p)};
   old.set(p,prev);current.set(p,next);delta.set(p,next);
 }
 if(!delta.size)return {checked:0};
 for(const [path,b] of before)if(!old.has(path)&&b.length<512000&&after.has(path)){
   old.set(path,b.toString());current.set(path,after.get(path).toString());
 }
 const contract=buildContract(prompt,old.get('README.md')??'',old);
 const r=verifySemantics({contract,oldFiles:old,currentFiles:current,changedFiles:delta});
 if(r.status==='proven_defect'&&r.repairDelta)return {issue:'contract',hint:r.repairDelta.slice(0,1000)};
 if(!opts.disable114){
   const cross=analyzePatchContract({prompt,before,after,changed:[...delta.keys()]});
   if(cross.status==='proven_defect'&&cross.proven.length){
     return {issue:'contract',hint:cross.proven.slice(0,3).map(x=>x.message).join(' | ').slice(0,1000)};
   }
   return {checked:delta.size,unconfirmed:r.missingNew.length,contract:{status:cross.status,backend:cross.backend,apis:cross.apiMap.changedCount,edges:cross.apiMap.edgeCount,risks:cross.risks.length}};
 }
 return {checked:delta.size,unconfirmed:r.missingNew.length};
}
