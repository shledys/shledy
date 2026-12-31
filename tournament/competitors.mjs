import fs from 'node:fs';
import {join,resolve} from 'node:path';
import {hashTree} from '../arena/lib/integrity.mjs';
import {adaptRunShledy} from '../arena/lib/ledger.mjs';

export const clients=['pi','omp','opencode','codex','freehand'];
function read(dir,name){
  const path=join(dir,name),st=fs.lstatSync(path);
  if(!st.isFile()||st.nlink!==1||st.size>16*1024*1024)throw Error('unsafe receipt');
  return JSON.parse(fs.readFileSync(path,'utf8'));
}
function usage(u){
  if(!u)return null;
  return {input_tokens:u.input,output_tokens:u.output,
    input_tokens_details:{cached_tokens:u.cached},output_tokens_details:{reasoning_tokens:u.reasoning}};
}
// Receipts are produced by the trusted request meter, outside the participant workspace.
export function normalize(name,rows,end,{model,effort},bridge=false){
  if(!clients.includes(name)||!Array.isArray(rows)||!model||!effort)throw Error('invalid client');
  const free=name==='freehand'&&!bridge;
  if(free&&end.client!=='freehand')throw Error('wrong client');
  const list=free?rows.filter(r=>r.laneId===end.lane):rows;
  if((free?end.physical:end.posts)!==list.length||!list.length)throw Error('incomplete ledger');
  const attempts=list.map((r,i)=>{
    if(free&&(r.client!==name||r.task!==end.task||r.versionHash!==end.versionHash||
       r.settingsHash!==end.settingsHash||r.effort!==effort||r.model!==model))throw Error('lane mismatch');
    if(!free&&r.actual&&r.actual!==model)throw Error('model mismatch');
    const ordinal=free?r.ordinal:r.post,status=free?r.outcome:r.state;
    if(ordinal!==i+1||!status)throw Error('attempt sequence');
    if(status==='completed'&&(free?(!r.observedModelExact||!r.observedEffortExact):r.actual!==model))
      throw Error('unverified model');
    return {ordinal,status,usage:usage(free?r:r.usage)};
  });
  const complete=(free?end.complete:end.normal)===true&&!end.timeout&&(free?end.childCode:end.code)===0&&
    attempts.every(r=>r.status==='completed');
  const durationMs=free?end.elapsedMs:Math.round(end.seconds*1000);
  return {attempts,model,effort,complete,stop:complete?null:end.timeout?'TIMEOUT':'INCOMPLETE',durationMs};
}
export function receipts(dir,name,config){
  if(name==='freehand')return normalize(name,read(dir,'global-numeric.json').attempts,read(dir,'numeric-result.json'),config);
  return normalize(name,read(dir,'calls.json'),read(dir,'end.json'),config);
}
export function meterOnly(dir,name,model,effort){
  const r=adaptRunShledy(receipts(dir,name,{model,effort}),{harness:{name,version:'historical'}});
  return {name,attempts:r.attempts.physical,complete:r.completion.normal,tokens:r.tokens};
}

// Trusted controller may supply fresh metered runs or a sealed directory per task.
// No commands, versions or paths are taken from model output.
export function competitor({name,version,root,launch}){
  if(!clients.includes(name)||!version||(!root===!launch))throw Error('invalid competitor');
  return {name,version,async run(input){
    const {id,model,effort,suiteId,fingerprint,permissions}=input;
    if(!/^[a-z0-9][a-z0-9_-]*$/.test(id))throw Error('invalid task');
    const dir=launch?await launch({...input,name,version}):resolve(root,name,id);
    if(root&&fs.lstatSync(resolve(root,name)).isSymbolicLink())throw Error('linked participant');
    if(fs.lstatSync(dir).isSymbolicLink())throw Error('linked result');
    const meta=read(dir,'arena.json');
    const identity={name,version,id,model,effort,suiteId,fingerprint,permissions,sourceHash:hashTree(input.source).hash};
    if(Object.entries(identity).some(([k,v])=>!v||v!==meta[k]))throw Error('incompatible series');
    const workspace=join(dir,name==='freehand'?'worktree':'work');
    if(fs.lstatSync(workspace).isSymbolicLink()||!meta.candidateHash||hashTree(workspace).hash!==meta.candidateHash)
      throw Error('candidate mismatch');
    const raw=launch?normalize(name,read(dir,'calls.json'),read(dir,'end.json'),input,true):receipts(dir,name,input);
    const answer=meta.answer===undefined?undefined:JSON.stringify(meta.answer);
    return {workspace,raw,answer};
  }};
}
