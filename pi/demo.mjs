import {mkdtemp,writeFile,mkdir} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {createHash} from 'node:crypto';
import {runShledy} from './engine.mjs';
export const fixture={'price.js':'export const price = -2;', 'status.js':'export const active = false;'};
export const operations=Object.entries(fixture).map(([path,oldText])=>({path,oldText,
  newText:oldText.replace('-2','2').replace('false','true'),
  revision:createHash('sha256').update(oldText+'\n').digest('hex')}));
export const call=(name,args,id=name)=>({type:'function_call',call_id:'call_'+id,name,arguments:JSON.stringify(args)});
export const reply=(text='Two edits staged in the workspace copy. Project checks were not run.')=>({type:'message',role:'assistant',content:[{type:'output_text',text}]});
export const sequence=[[call('read',{path:'price.js',also:['status.js']})],[call('edit',{operations})],[reply()]];
export function scripted(turns=sequence,observe=()=>{}) {
 let i=0;
 return {async stream(req){
   observe(req);
   if(i>=turns.length) throw Error('UNEXPECTED_REQUEST');
   return {status:'completed',responseId:'resp_'+i,output:structuredClone(turns[i++])};
 }};
}
export async function example(options={}) {
 const state=await mkdtemp(join(tmpdir(),'shledy-pi-'));
 const source=join(state,'original');
 await mkdir(source);
 for(const [name,line] of Object.entries(fixture)) await writeFile(join(source,name),line+'\n');
 return {source,state:join(state,'run'),task:'Fix price to 2 and active to true in both files.',provider:scripted(),...options};
}
export async function demo(onStep) {
 const result=await runShledy(await example({onStep}));
 if(!result.complete || !result.changed) throw Error(result.stop||'DEMO_FAILED');
 return {...result,offline:true};
}