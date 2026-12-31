// Interactive fixture provider. It sees only wire tool outputs. The decision
// rule and inputs are identical for both engines in every pair.
import { mkdtemp, mkdir, writeFile, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import assert from 'node:assert/strict';
import { runShledy } from '../engine.mjs';
import { call } from '../demo.mjs';

const path='billing.gd';
const original='extends Node\nfunc compute_fee(amount: int) -> int:\n\treturn amount + 1\n\nfunc close():\n\tpass\n';
const fixed=original.replace(' + 1','');
async function measure(mode,cycle060){
  const root=await mkdtemp(join(tmpdir(),'shledy-060-offline-'));
  try{
    const source=join(root,'input');
    await mkdir(source);
    await writeFile(join(source,path),original);
    let count=0,bytes=0;
    const provider={async stream(req){
      const id='fixture'+(++count);
      bytes+=req.estimatedInputTokens;
      const outputs=req.input.filter(x=>x.type==='function_call_output').map(x=>x.output).join('\n');
      const ready=outputs.includes('return amount + 1');
      let item;
      if(ready||(mode==='gap'&&count===2)){
        item=call('edit',{path,ops:[{at:3,text:'\treturn amount'}],finalSummary:'Removed the extra increment.'},id);
      }else{
        const args=mode==='gap'&&count===1 ? {path,startLine:1,endLine:2} : {path,symbol:'compute_fee',context:2};
        item=call('read',args,id);
      }
      return {status:'completed',responseId:id,output:[item]};
    }};
    const result=await runShledy({source,state:join(root,'session'),provider,cycle060,
      task:'Fix compute_fee in billing.gd to return the original amount.',
      localSearch:mode==='seed'?'auto':false,maxRequests:5,allowVerify:false,allowExec:false});
    assert.ok(result.complete && result.finalEdit, result.stop??'incomplete');
    assert.equal(await readFile(join(result.workspace,path),'utf8'),fixed);
    assert.equal(await readFile(join(source,path),'utf8'),original);
    return {mode,cycle060,count,bytes,reads:result.actions.filter(x=>x==='ok').length,
      localReads:(result.cycle060?.seedReads??0)+(result.cycle060?.gapReads??0),correct:true};
  }finally{await rm(root,{recursive:true,force:true,maxRetries:3});}
}
export async function demo060(){
  const rows=[];
  for(const mode of ['seed','gap','control']){
    const baseline=await measure(mode,false);
    const cycle=await measure(mode,true);
    rows.push(baseline,cycle);
    assert.equal(baseline.count-cycle.count,mode==='control'?0:1);
  }
  return {offline:true,modelRequests:0,unit:'scripted provider calls and total request bytes',rows};
}
