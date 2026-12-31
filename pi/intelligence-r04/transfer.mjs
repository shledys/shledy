// Five language families. Different names, distractors, source order and newlines
// are perturbations of each family, not independent repositories.
import {createIntelligence,digest} from './index.mjs';
import assert from 'node:assert/strict';
const forms={
 js:(n,expr)=>'export function '+n+'(v) {\n  return '+expr+';\n}\n',
 py:(n,expr)=>'def '+n+'(v):\n    return '+expr+'\n',
 gd:(n,expr)=>'func '+n+'(v):\n    return '+expr+'\n',
 rs:(n,expr)=>'pub fn '+n+'(v: i32) -> i32 {\n    return '+expr+';\n}\n',
 go:(n,expr)=>'func '+n+'(v int) int {\n\treturn '+expr+'\n}\n'
};
const summary={families:5,variants:0,required:0,hits:0,badDefinitions:0,forbidden:0,baseline:0,bytes:0};
const ci=createIntelligence('transfer');
try{
 for(const [lang,fn] of Object.entries(forms))for(let i=0;i<12;i++){
   const key=digest(lang+'-'+i).slice(0,8);
   const [helper,target,caller]=['cost','settle','render'].map(x=>x+key);
   const path='module'+key+'.'+lang;
   const parts=[fn(helper,'v * 7'),fn(target,helper+'(v) + 19'),fn(caller,target+'(v)')];
   const noise=Array.from({length:48},(_,j)=>fn('unrelated'+j,'v + '+(j+231)));
   const snippets=[...noise.slice(0,i),parts[0],...noise.slice(i,20),parts[1],...noise.slice(20,39),parts[2],...noise.slice(39)];
   const nl=i%2?'\r\n':'\n';
   const text=((lang==='go'?'package ledger\n':'')+snippets.join('\n')).replaceAll('\n',nl);
   const sources=[{path,text},{path:'other.'+lang,text:fn('discard'+key,'v + 58')}];
   if(i%3===0)sources.reverse();
   await ci.sync({sources,writable:[path]});
   const query={task:'Review '+target+' and its immediate caller and callee',targets:[{path,symbol:target}],maxBytes:1000,maxRanges:8};
   const r=await ci.plan(query);
   assert(r.bytes<=query.maxBytes);
   summary.variants++;summary.bytes+=r.bytes;summary.baseline+=sources.reduce((s,x)=>s+Buffer.byteLength(x.text),0);
   for(const part of parts){
     const expected=part.trimEnd().replaceAll('\n',nl);
     summary.required++;summary.hits+=Number(r.context.includes(expected));
   }
   for(const b of r.blocks){
     if(b.path!==path)summary.forbidden++;
     const source=sources.find(x=>x.path===b.path);
     assert.equal(b.revision,digest(source.text));
     if(b.level!==0)assert(r.context.includes(source.text.split('\n').slice(b.startLine-1,b.endLine).join('\n')));
   }
   for(const [,p,name,,first,last] of await ci.graph('definitions')){
      const file=sources.find(x=>x.path===p);
      if(!file||!file.text.split('\n').slice(first-1,last).join('\n').includes(name))summary.badDefinitions++;
   }
 }
 console.log(JSON.stringify(summary));
 assert(summary.hits/summary.required>=.98&&!summary.badDefinitions&&!summary.forbidden&&summary.bytes<=summary.baseline*.6);
}finally{await ci.close()}
