import {spawn} from 'node:child_process';
import {createHash} from 'node:crypto';
import {createInterface} from 'node:readline';
import {fileURLToPath} from 'node:url';
import {once} from 'node:events';

export const executable=fileURLToPath(new URL('../../native/intelligence-r04/target/release/shledy-intelligence-r04'+(process.platform==='win32'?'.exe':''),import.meta.url));
export const digest=text=>createHash('sha256').update(text).digest('hex');

// One trusted controller per project. The child only receives bytes of allowed files.
export function createIntelligence(project,{executable:exe=executable}={}){
 if(typeof project!=='string'||!project)throw Error('project required');
 const proc=spawn(exe,[],{windowsHide:true,stdio:['pipe','pipe','ignore'],env:process.platform==='win32'?{SystemRoot:process.env.SystemRoot}:{}});
 let closed=false,queue=[],epoch,versions=new Map(),pending=Promise.resolve();
 const stop=()=>{closed=true;for(const p of queue.splice(0))p.reject(Error('R04 unavailable'))};
 proc.on('error',stop);proc.on('close',stop);proc.stdin.on('error',stop);
 const lines=createInterface({input:proc.stdout});
 lines.on('line',line=>{
   const item=queue.shift();if(!item)return;
   try{
    const value=JSON.parse(line);
    if(value.error)item.reject(Object.assign(Error('INVALID_REQUEST: '+value.error),{code:'INVALID_REQUEST'}));
    else item.resolve(value.ok);
   }catch(err){item.reject(err)}
 });
 const send=data=>new Promise((resolve,reject)=>{
   if(closed)throw Error('R04 unavailable');
   const raw=JSON.stringify(data)+'\n';
   if(Buffer.byteLength(raw)>33554432)throw Error('oversize request');
   queue.push({resolve,reject});proc.stdin.write(raw);
 });
 const serial=fn=>{const op=pending.then(fn);pending=op.catch(()=>{});return op};
 const invoke=(op,data={})=>serial(()=>send({...data,op,project,epoch}));
 return {
   sync({sources,writable=[],memory}){
    return serial(async()=>{
     epoch=undefined;
     const next=new Map();
     const manifest=sources.map(({path,text,revision})=>{
       if(typeof text!=='string'||!text.isWellFormed())throw Error('UTF-8 input required');
       const hash=digest(text);
       revision??=hash;
       next.set(path,{hash,revision});
       return {path,revision,...(versions.get(path)?.hash===hash&&versions.get(path)?.revision===revision?{}:{text})};
     });
     const saved=memory?.project===project&&Array.isArray(memory.entries)?{project,entries:memory.entries.filter(([p,r,n,h])=>next.get(p)?.hash===h&&next.has(p))}:undefined;
     const result=await send({project,op:'sync',sources:manifest,writable,memory:saved});
     epoch=result.epoch;versions=next;
     return result;
    });
   },
   plan:request=>invoke('plan',request),
   impact:request=>invoke('impact',request),
   graph:(kind,offset=0)=>invoke('graph',{kind,offset}),
   preview:(turn,operations)=>invoke('edit',{turn,operations}),
   remember:outcome=>invoke('remember',outcome),
   exportMemory:()=>serial(async()=>{
     const m=await send({op:'export',project,epoch});
     return {...m,entries:m.entries.map(([p,r,n])=>[p,r,n,versions.get(p).hash])};
   }),
   close:()=>serial(async()=>{if(closed)return;const exit=once(proc,'close');proc.stdin.end();await exit})
 };
}
