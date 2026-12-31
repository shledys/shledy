// Retrospective diagnostic only. Plan from public source and task before loading the old patch.
import {createIntelligence} from './index.mjs';
import {readFileSync,readdirSync,lstatSync} from 'node:fs';
import {execFileSync} from 'node:child_process';
import {join,relative} from 'node:path';
import assert from 'node:assert/strict';
const read=p=>readFileSync(p,'utf8');
const rows=JSON.parse(read('reports/core091/arena40/results.json')).rows;
const root=process.argv[2];
if(!root)throw Error('Pass local 0.9.1 tournament root');
const summary={tasks:0,baseline:0,bytes:0,required:0,covered:0,complete:0};
const ci=createIntelligence('offline-replay');
try{
 for(const row of rows.filter(x=>x.pass)){
   const dir=join('arena/tasks',row.id),visible=join(dir,'visible');
   const sources=[];
   function walk(d){
     for(const n of readdirSync(d)){
       const p=join(d,n),st=lstatSync(p);assert(!st.isSymbolicLink());
       if(st.isDirectory())walk(p);
       else if(st.isFile())sources.push({path:relative(visible,p).replaceAll('\\','/'),text:read(p)});
     }
   }
   walk(visible);
   const writable=JSON.parse(read(join(dir,'meta.json'))).allowedWrites;
   await ci.sync({sources,writable});
   const plan=await ci.plan({task:read(join(dir,'task.md')),targets:[],scopeHint:'bounded',maxBytes:Number(process.argv[3]??215000),maxRanges:64});
   const output=join(root,'091','auto',row.id,'run','replay','coreauto',row.id,'workspace');
   let n=0,hits=0;
   for(const p of writable){
    const a=join(visible,p),b=join(output,p);
    assert(!lstatSync(b).isSymbolicLink());
    let diff='';
    try{execFileSync('git',['diff','--no-index','--no-ext-diff','--no-textconv','--ignore-cr-at-eol','-U0','--',a,b],{stdio:['ignore','pipe','pipe']})}
    catch(e){if(e.status!==1)throw e;diff=e.stdout.toString()}
    for(const m of diff.matchAll(/^@@ -(\d+)(?:,(\d+))? \+/gm)){
      const first=Math.max(1,Number(m[1])),count=Math.max(1,Number(m[2]??1));
      for(let i=first;i<first+count;i++){
       n++;
       if(plan.blocks.some(x=>x.path===p&&x.level===2&&x.startLine<=i&&x.endLine>=i))hits++;
      }
    }
   }
   summary.tasks++;summary.baseline+=row.metrics.seedBytes;summary.bytes+=plan.bytes;
   summary.required+=n;summary.covered+=hits;summary.complete+=Number(n>0&&hits===n);
 }
 console.log(JSON.stringify(summary));
}finally{await ci.close()}
