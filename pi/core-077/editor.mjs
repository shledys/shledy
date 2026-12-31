import {randomUUID} from 'node:crypto';
import {missingAnchors} from '../anchors.mjs';
const exact=(obj,keys)=>obj&&typeof obj==='object'&&Object.keys(obj).length===keys.length&&keys.every(k=>Object.hasOwn(obj,k));
const entries=a=>a.files??[a];
const valid=f=>f&&!f.bad&&f.revision&&f.rows instanceof Map;
const name='match_visible';
export function schema077(defs){
 const p=defs.find(t=>t.name==='edit').parameters.properties;
 for(const ops of new Set([p.ops,p.files.items.properties.ops])){
   ops.items.anyOf.push({type:'object',additionalProperties:false,required:[name,'replace'],properties:{
     match_visible:{type:'string',minLength:1,maxLength:8192},replace:{type:'string',maxLength:65536}}});
 }
 p.retry_op={type:'object',additionalProperties:false,required:['id','index','op'],properties:{
   id:{type:'string'},index:{type:'integer',minimum:1,maximum:32},op:{type:'object',additionalProperties:true}}};
}
// A missing line is a hard boundary. Search only the model's visible text.
// Coordinates returned here still pass the ordinary evidence and transaction checks.
export function locate(file,needle){
 if(!valid(file)||typeof needle!=='string'||needle.length>8192||!needle.trim()||needle.includes('\r'))return;
 const parts=needle.split('\n');
 if(parts.length>400||parts.some((v,i)=>(i===0||i===parts.length-1)&&!v))return;
 let match;
 for(const [n,row] of file.rows){
   if(typeof row!=='string'||!Number.isSafeInteger(n)||n<1)continue;
   if(parts.length===1){
     const i=row.indexOf(needle);
     if(i<0)continue;
     if(row.indexOf(needle,i+1)>=0)return;
   }else if(!row.endsWith(parts[0])||!file.rows.get(n+parts.length-1)?.startsWith(parts.at(-1))||
     !parts.slice(1,-1).every((v,i)=>file.rows.get(n+i+1)===v))continue;
   if(match)return;
   match={at:n,find:needle};
 }
 return match;
}
export function contract077(task){
 const required=new Set(),risks=[];
 // Only positive standalone directives can delay completion.
 for(const line of task.split('\n')){
   const m=/^\s*(?:[-*]\s+)?(?:add|implement|define|export|добавь|реализуй)\s+(?:(?:public|async|new|новую)\s+)*(?:function|method|class|функцию|метод|класс)\s+[\x60'"]?([A-Za-z_]\w{1,64})[\x60'"]?(?:\([^()\n]{0,120}\))?[.!]?\s*$/iu.exec(line);
   if(m&&required.size<6)required.add(m[1]);
 }
 if(/\b(?:invalid|malformed|reject|error|exception|failure)\b/i.test(task))risks.push('invalid inputs and failure paths');
 if(/\b(?:empty|zero|limit|range|inclusive|exclusive|overflow)\b/i.test(task))risks.push('empty and boundary values');
 if(/\b(?:backwards?|preserve|legacy|compatible|unchanged)\b/i.test(task))risks.push('compatibility and existing defaults');
 if(/\b(?:export|import|caller|callers|signature)\b/i.test(task))risks.push('exports and callers');
 const hint=(risks.length?' Check '+risks.join(', ')+' before submitting.':'')+
   (required.size?' Required definitions: '+[...required].join(', ')+'.':'');
 function check(diff){
   const code=diff.split('\n').filter(s=>(s.startsWith('+')&&!s.startsWith('+++'))||s.startsWith(' ')).map(s=>s.slice(1)).join('\n');
   return [...required].filter(s=>!new RegExp('\\b'+s+'\\b').test(code));
 }
 return {hint,check};
}
export function strategy077(){
 const stats={exact:0,ambiguous:0,reused:0,retained:0,gaps:0,checks:0,missing:0};
 let draft;
 function prepare(calls,visible){
   const result=structuredClone(calls);
   for(const c of result){
     if(Object.hasOwn(c.args,'retry_op')){
       const {retry_op:r,finalSummary}=c.args;
       if(!draft||result.length!==1||!exact(r,['id','index','op'])||r.id!==draft.id||
         !Number.isInteger(r.index)||r.index<1||r.index>32||!r.op||typeof r.op!=='object'||Array.isArray(r.op)||
         Object.keys(c.args).some(k=>!['retry_op','finalSummary'].includes(k)))return;
       for(const [p,rev] of draft.revs)if(!valid(visible?.get(p))||visible.get(p).revision!==rev)return;
       const copy=structuredClone(draft.args);
       let i=0;
       for(const f of entries(copy))for(const [j] of f.ops.entries())if(++i===r.index)f.ops[j]=r.op;
       if(i<r.index)return;
       c.args={...copy,finalSummary};
       stats.reused++;
     }
     if(!Array.isArray(entries(c.args)))return;
     for(const f of entries(c.args)){
       if(!f||f.ops!==undefined&&!Array.isArray(f.ops))return;
       for(const [i,op] of (f.ops??[]).entries()){
         if(!op||!Object.hasOwn(op,name))continue;
         if(!exact(op,[name,'replace'])||typeof op.replace!=='string'||op.replace.length>65536)return;
         const location=locate(visible?.get(f.path),op[name]);
         if(!location){stats.ambiguous++;return}
         f.ops[i]={...location,replace:op.replace};stats.exact++;
       }
     }
   }
   return result;
 }
 function reject(calls,visible,allowed,result){
   draft=undefined;
   const a=calls?.length===1?calls[0].args:null;
   if(!a||!Array.isArray(entries(a))||!entries(a).length||a.operations||a.repair_delta||a.retry_op||
      Buffer.byteLength(JSON.stringify(a))>131072)return '';
   const revs=new Map();
   let n=0;
   for(const f of entries(a)){
     const file=visible?.get(f?.path);
     if(!valid(file)||allowed&&!allowed.has(f.path)||!Array.isArray(f.ops)||!f.ops.length||
        f.revision!==undefined&&f.revision!==file.revision)return '';
     revs.set(f.path,file.revision);n+=f.ops.length;
   }
   if(n>32)return '';
   const gaps=missingAnchors(calls,visible);
   if(gaps.length&&!result.data?.gaps?.length&&result.data?.code==='VISIBLE_EDIT_EVIDENCE_REQUIRED'){
     result.data.gaps=gaps;stats.gaps++;
   }
   if(n<2)return '';
   draft={id:randomUUID(),args:structuredClone(a),revs};
   stats.retained++;
   return ' Keep unchanged operations via retry_op:{id:"'+draft.id+'",index:1,op:{at:N,text:"..."}} plus finalSummary alone. Index is 1-based across files, 1..'+n+'. Replace only the faulty operation. Entire batch will be validated again.';
 }
 return {stats,prepare,reject,clear(){draft=undefined}};
}
