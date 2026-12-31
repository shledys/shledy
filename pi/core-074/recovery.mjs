import {createHash} from 'node:crypto';
const digest=x=>createHash('sha256').update(JSON.stringify(x)).digest('hex');
const positive=x=>Number.isSafeInteger(x)&&x>0;
const shape=(op,keys)=>Object.keys(op).sort().join(',')===keys;
export function normalize(op,file,stats){
 if(!file||file.bad||!file.revision||!op||typeof op!=='object')return op;
 let changed=false;
 // Only normalize text of line operations, never the input of a literal substitution.
 if(typeof op.text==='string'&&/\r\n/.test(op.text)&&!/\r(?!\n)/.test(op.text)){
   op.text=op.text.replaceAll('\r\n','\n');changed=true;
 }
 if(shape(op,'at,end,start,text')&&positive(op.at)&&op.at===op.start&&op.end===op.at){
   delete op.start;delete op.end;changed=true;
 }
 if(shape(op,'end,start,text')&&positive(op.start)&&op.start===op.end){
   op.at=op.start;delete op.start;delete op.end;changed=true;
 }
 if(shape(op,'at,find,replace')&&positive(op.at)&&typeof op.find==='string'&&typeof op.replace==='string'&&
    !/[\r\n]/.test(op.find+op.replace)&&op.find.trim()&&op.replace.trim()){
   const row=file.rows.get(op.at);
   if(row&&row.trimStart()===op.find.trimStart()&&!row.includes(op.find)&&
      op.find.match(/^\s*/)[0]===op.replace.match(/^\s*/)[0]){
     // Preserve the original indentation and the exact original anchor.
     op.find=op.find.trimStart();op.replace=op.replace.trimStart();changed=true;
   }
 }
 if(changed)stats.normalized++;
 return op;
}
export function excerpt(args,output){
 const m=/Syntax error near (.+?):(\d+)\./.exec(output);
 if(!m)return '';
 const f=(args.files??[args]).find(x=>x.path===m[1]);
 if(!Array.isArray(f?.ops))return '';
 let offset=0;
 for(const op of f.ops.map(o=>({...o,line:o.at??o.start??(o.after+1)})).sort((a,b)=>a.line-b.line)){
   if(!positive(op.line)||typeof op.text!=='string')return '';
   const rows=op.text.split('\n'),index=Number(m[2])-op.line-offset;
   if(index>=0&&index<rows.length){
     const part=rows.slice(Math.max(0,index-1),index+2).join('\n');
     return part.length<=380?' Untrusted draft near error: '+JSON.stringify(part):'';
   }
   offset+=rows.length-(op.after!=null?0:(op.end??op.line)-op.line+1);
 }
 return '';
}
export function recovery(){
 const stats={normalized:0,reasons:{},switches:0,duplicate:0,compact:0};
 let prior,streak=0,spent=0,reason;
 function fail(code){reason=code}
 function reset(){prior=reason=undefined;streak=spent=0}
 function reject(calls,usage,stage){
   const hash=digest(calls.map(c=>({...c.args,finalSummary:undefined})));
   const same=hash===prior;
   if(same)stats.duplicate++;
   prior=hash;streak++;
   spent+=(usage?.input_tokens??0)+(usage?.output_tokens??0);
   const key=reason??stage;
   stats.reasons[key]=(stats.reasons[key]??0)+1;reason=undefined;
   const change=streak>=2||spent>=11000;
   if(change)stats.switches++;
   return {key,stop:streak>=3&&(same||spent>=30000),hint:change?
     ' Avoid repeating the rejected batch. Use one exact draft correction if available, otherwise the smallest visible line edits. Do not re-read unchanged code.':''};
 }
 return {stats,fail,reset,reject};
}
