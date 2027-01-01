import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createIntelligence,digest} from './index.mjs';
import {memoryStore} from './memory.mjs';
import {mkdtemp,readFile,readdir,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';

const sources=[
 {path:'api.js',text:'import {price} from "./money.js";\nexport function invoice(x){\n return price(x);\n}\n'},
 {path:'money.js',text:'export function price(x){\n return x+1;\n}\n'}
];
const targets=[{path:'money.js',symbol:'price'}],query={task:'Fix price\nDo not change invoice\nHandle empty input',targets,maxBytes:500,maxRanges:8};
const edit={...targets[0],kind:'replace_body',revision:digest(sources[1].text),text:'return x+2;'};
const setup=async(t,s=sources,writable=['money.js'])=>{
 const ci=createIntelligence('myProject');t.after(()=>ci.close());await ci.sync({sources:s,writable});return ci;
};
test('calls, reverse impact, imports and requirement evidence',async t=>{
 const ci=await setup(t);
 assert.deepEqual(await ci.graph('imports'),[['api.js','money.js']]);
 const defs=await ci.graph('definitions'),calls=await ci.graph('calls');
 assert.equal(defs[calls[0][1]][2],'price');
 const r=await ci.impact(query);
 assert(r.affected.some(x=>x.symbol==='invoice'&&x.depth===1));
 assert.deepEqual(r.requirements.map(x=>x.kind),['behavior','invariant','boundary']);
 assert(r.requirements.every(x=>x.status==='unverified'));
});
test('preview validates the entire batch before returning a patch',async t=>{
 const ci=await setup(t);
 const {turn}=await ci.plan(query);
 const r=await ci.preview(turn,[edit]);
 assert.equal(r.patches[0].edits[0].expected,' return x+1;');
 assert.equal(r.patches[0].edits[0].replacement,' return x+2;');
 for(const op of [edit,{...edit,path:'api.js'},{...edit,revision:'wrong'},{...edit,kind:'write'},{...edit,symbol:'none'}])
  await assert.rejects(ci.preview(turn,[edit,op]));
 await assert.rejects(ci.preview(turn,[{...edit,path:'api.js'}]),/read only/);
 await ci.plan({...query,maxBytes:1});
 await assert.rejects(ci.preview(turn,[edit]),/stale/);
 await assert.rejects(ci.preview(turn+1,[edit]),/hidden/);
});
test('only full exposure grants editing and smaller budgets degrade to L1/L0',async t=>{
 const text='export function charge(x) {\n  return x;\n}\nexport function order(x) {\n  return charge(x);\n}\n';
 const path='x.js',ci=await setup(t,[{path,text}],[path]);
 for(const [maxBytes,expected] of [[83,0],[103,1]]){
  const p=await ci.plan({task:'charge',targets:[{path,symbol:'charge'}],maxBytes,maxRanges:2});
  assert.deepEqual(p.blocks.map(x=>x.level),[2,expected]);
  await assert.rejects(ci.preview(p.turn,[{...edit,path,revision:digest(text),symbol:'order'}]),/hidden/);
 }
});
test('bounded-scope windows preserve UTF-8 budgets and include exact anchors',async t=>{
 const text=Array.from({length:500},(_,i)=>'export const val'+i+' = "Δ";\n').join('');
 const path='values.js',ci=await setup(t,[{path,text}],[path]);
 const plan=await ci.plan({task:'Use val318',targets:[],maxBytes:1100,maxRanges:6,scopeHint:'bounded'});
 assert.equal(plan.strategy,'windows');assert(plan.context.includes('val318'));
 assert.equal(Buffer.byteLength(plan.context),plan.bytes);assert(plan.bytes<=1100);
});
test('BOM, Unicode and CRLF preserved by byte offsets',async t=>{
 const text='\uFEFFexport function price(x){\r\n  return "грн";\r\n}\r\n';
 const ci=await setup(t,[{path:'money.js',text}]);
 const {turn}=await ci.plan(query);
 const patch=await ci.preview(turn,[{...edit,revision:digest(text),kind:'prepend_body',text:'if (!x) return "€";'}]);
 const {startByte,endByte,replacement}=patch.patches[0].edits[0],b=Buffer.from(text);
 assert.equal(Buffer.concat([b.subarray(0,startByte),Buffer.from(replacement),b.subarray(endByte)]).toString(),text.replace('  return','  if (!x) return "€";\r\n  return'));
});
test('stale changes, revoked visibility, and invalid snapshots fail closed',async t=>{
 const ci=await setup(t);
 const first=await ci.plan(query);
 const state=await ci.sync({sources:[sources[0]],writable:[]});
 assert.equal(state.reused,1);
 assert.equal((await ci.graph('calls')).length,0);
 await assert.rejects(ci.preview(first.turn,[edit]));
 assert.equal((await ci.plan(query)).context,'');
 for(const path of ['../key','C:/key','//remote/a','nul:stream','a\\b','.env','.git/config','x.pem','a/./b']){
  await assert.rejects(ci.sync({sources:[{path,text:'x'}]}));
  await assert.rejects(ci.graph('calls'));
 }
 await assert.rejects(ci.sync({sources:[sources[0],{path:'API.JS',text:'x'}]}));
 await assert.rejects(ci.sync({sources:[{...sources[0],revision:digest(sources[0].text),text:'changed'}]}));
});
test('ambiguous symbols never grant structural edits',async t=>{
 const text=sources[1].text.repeat(2);
 const ci=await setup(t,[{path:'money.js',text}]);
 const r=await ci.plan(query);
 assert(r.abstained);
 await assert.rejects(ci.preview(r.turn,[{...edit,revision:digest(text)}]));
});
test('memory survives restart and rejects changed or foreign files',async t=>{
 const dir=await mkdtemp(join(tmpdir(),'r04-'));
 t.after(()=>rm(dir,{recursive:true,force:true}));
 const store=memoryStore(dir,'myProject');
 const ci=await setup(t);
 await assert.rejects(ci.remember({paths:['api.js'],verified:true}));
 await assert.rejects(ci.remember({paths:['money.js'],verified:false}));
 await ci.remember({paths:['money.js'],verified:true});
 await store.save(ci);await ci.close();
 const raw=await readFile(join(dir,(await readdir(dir))[0]),'utf8');
 assert(!/price|money|myProject/.test(raw));
 const loaded=await store.load(sources);
 assert.equal((await store.load([{path:'money.js',text:'changed'}])).entries.length,0);
 const other=createIntelligence('elsewhere');t.after(()=>other.close());
 assert.equal((await other.sync({sources,memory:loaded})).remembered,0);
 const next=await setup(t);
 assert.equal((await next.sync({sources,memory:loaded})).remembered,1);
 assert.equal((await next.sync({sources:[sources[0]]})).remembered,0);
});
test('incremental and cold graph agree, concurrent queries stay ordered',async t=>{
 const a=await setup(t);
 const updated=[sources[0],{path:'money.js',text:sources[1].text.replace('price','tax')}];
 assert.equal((await a.sync({sources:updated})).parsed,1);
 const b=await setup(t,updated);
 for(const k of ['definitions','imports','calls'])assert.deepEqual(await a.graph(k),await b.graph(k));
 const results=await Promise.all(Array.from({length:20},()=>a.plan(query)));
 assert.deepEqual(results.map(r=>r.turn),Array.from({length:20},(_,i)=>i+1));
});
