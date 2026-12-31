import {createIntelligence,executable} from './index.mjs';
import {statSync} from 'node:fs';
import {performance} from 'node:perf_hooks';
import assert from 'node:assert/strict';
const ci=createIntelligence('latency-test');
const files=Array.from({length:160},(_,i)=>({path:'unit'+i+'.ts',
 text:(i?'import {calc'+(i-1)+'} from "./unit'+(i-1)+'";\n':'')+
 'export function calc'+i+'(x:number) {\n  return '+(i?'calc'+(i-1)+'(x)':'x')+' + '+i+';\n}\n'+
 Array.from({length:24},(_,j)=>'export function eval'+i+'_'+j+'(x:number) {\n  const key = x + '+j+';\n  return key * '+(j+1)+';\n}\n').join('')}));
const samples=[];
const time=performance.now();
try{
 const first=await ci.sync({sources:files});
 const cold=performance.now()-time;
 const run=async i=>{
   const id=1+((i*71)%158);
   const before=performance.now();
   const result=await ci.plan({targets:[{path:'unit'+id+'.ts',symbol:'calc'+id}],task:'Fix boundary in calc'+id+' and preserve its callers.',maxBytes:6800,maxRanges:8});
   const duration=performance.now()-before;
   assert(!result.unresolved.length&&result.blocks.length);
   return duration;
 };
 for(let i=0;i<5;i++)await run(i);
 for(let i=0;i<101;i++)samples.push(await run(i+5));
 samples.sort((a,b)=>a-b);
 files[38].text=files[38].text.replace(' + 38;',' + 41;');
 const before=performance.now();
 const second=await ci.sync({sources:files});
 const updateMs=performance.now()-before;
 assert.equal(second.parsed,1);
 assert.equal(second.reused,159);
 const binary=statSync(executable).size;
 console.log(JSON.stringify({files:files.length,bytes:first.bytes,coldMs:cold,updateMs,queries:samples.length,p50Ms:samples[50],p95Ms:samples[95],binary}));
 assert(binary<=15000000&&samples[50]<=20);
}finally{await ci.close()}
