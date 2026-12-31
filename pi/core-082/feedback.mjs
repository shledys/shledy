import fs from 'node:fs';
import {join} from 'node:path';
import {setTimeout as sleep} from 'node:timers/promises';
export function feedback(pi,state,stats,config={}){
 let count=0,seq=0;
 Object.assign(stats,{probes:0,pendingNames:0,advice:0,reviews:0,compiled:0,errors:0,notChecked:0,codes:[],verdict:'unchecked'});
 pi.on('message_end',async e=>{
   if(e.message?.role==='assistant'&&Array.isArray(e.message.content)){
     count=e.message.content.filter(c=>c.type==='toolCall'&&c.name==='edit').length;
   }
 });
 async function inspect(failed){
   if(count>0)count--;
   if(count||failed||seq>=9)return;
   const n=++seq;
   stats.reviews++;
   try{
     fs.writeFileSync(join(state,'review-'+n),'',{flag:'wx'});
     const dest=join(state,'reply-'+n);
     const remaining=Number.isFinite(config.startedAt)&&Number.isFinite(config.timeoutMs)
       ?Math.max(4000,config.startedAt+config.timeoutMs-Date.now()-15000)
       :105000;
     const end=Date.now()+Math.min(105000,remaining);
     while(!fs.existsSync(dest)){
       if(Date.now()>end)throw Error('timeout');
       await sleep(70);
     }
     const r=JSON.parse(fs.readFileSync(dest,'utf8'));
     stats.probes=r.probes??0;stats.pendingNames=r.pending??0;
     if(r.verdict)stats.verdict=r.verdict;
     if(r.ledger)stats.ledger=r.ledger;
     if(r.advice)stats.advice++;
     if(r.compiled)stats.compiled++;
     if(r.status==='issue'&&r.hint){
       stats.errors++;stats.codes.push(r.code);
       return r.hint;
     }
     if(!['clean','syntax-only'].includes(r.status))stats.notChecked++;
     if(r.advice)return 'Edit applied. '+r.advice;
   }catch{stats.notChecked++}
 }
 inspect.batch=n=>{count=n};
 return inspect;
}
