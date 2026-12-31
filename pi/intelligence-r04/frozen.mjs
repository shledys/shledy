const older=process.argv.includes('--r02');
const root=new URL(older?'../intelligence-070/qa-r02/':'../intelligence-r03/qa/',import.meta.url);
const {TASKS,TASK_FILE_SHA256,SUITE_DIGEST}=await import(new URL('tasks.mjs',root));
const {runProfile,aggregate}=await import(new URL('lib.mjs',root));
import {digest,createIntelligence} from './index.mjs';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
const frozen=readFileSync(new URL('FROZEN.sha256',root),'utf8');
const lf=digest(readFileSync(new URL('tasks.mjs',root),'utf8').replaceAll('\r\n','\n'));
assert((frozen.includes(lf)||frozen.includes(TASK_FILE_SHA256))&&frozen.includes(SUITE_DIGEST));
const ci=createIntelligence('independent');
let baseline=0,wire=0;
try{
 const entries=await runProfile({async collect(request){
   const {sources,...query}=request;

   await ci.sync({sources});
   const result=await ci.plan(query);
   baseline+=sources.reduce((s,f)=>s+Buffer.byteLength(f.text),0);
   wire+=result.bytes;
   assert.equal(result.bytes,Buffer.byteLength(result.context));
   assert(result.bytes<=query.maxBytes);
   for(const b of result.blocks){
     const f=sources.find(x=>x.path===b.path);
     assert.equal(f.revision,b.revision);
     const text=f.text.split('\n').slice(b.startLine-1,b.endLine).join('\n');
     if(b.level>0)assert(result.context.includes(text));
   }
   const ranges=result.blocks.filter(b=>b.level>0).map(({level,...r},i)=>({...r,role:'related',score:1/(i+1)}));
   return {backend:'rust',ranges,abstained:result.abstained};
 }},TASKS,older?'original':'core080');
 const stats=aggregate(entries);
 console.log(JSON.stringify({baseline,wire,...stats}));
 assert(stats.lineRecallAll>=0.98&&stats.weightedRecallAll>=0.98&&wire<=0.60*baseline);
 assert.equal(stats.violationCount+stats.forbiddenHits,0);
 assert.equal(stats.fullSuccess,stats.tasks);
}finally{await ci.close()}
