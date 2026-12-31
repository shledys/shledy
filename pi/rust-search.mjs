import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {createInterface} from 'node:readline';
import {fileURLToPath} from 'node:url';
import {join} from 'node:path';
import {SymbolCatalog} from '../dist/src/index/catalog.js';
import {searchVocabulary} from '../dist/src/index/search-terms.js';
import {withSnapshot} from './offline-search.mjs';

export const binary=join(fileURLToPath(new URL('../native/search/target/release/',import.meta.url)),
  process.platform==='win32'?'shledy-search.exe':'shledy-search');

export function encodeCatalog(files){
  return JSON.stringify({files:Array.from(files,([path,{sites}])=>({path,sites})),vocabulary:searchVocabulary()})+'\n';
}

// No subprocess path comes from the repository under inspection. Never send
// source, absolute workspace paths, credentials, or revision tokens.
export async function withWorker(command,args,data,run){
  const started=performance.now();
  const child=spawn(command,args,{windowsHide:true,stdio:['pipe','pipe','inherit'],
    cwd:fileURLToPath(new URL('../',import.meta.url)),
    env:process.platform==='win32'?{SystemRoot:process.env.SystemRoot}:{}});
  const timeout=setTimeout(()=>child.kill(),30000);
  const closed=once(child,'close').catch(()=>[-1]);
  child.stdin.on('error',()=>child.kill());
  const lines=createInterface({input:child.stdout,crlfDelay:Infinity})[Symbol.asyncIterator]();
  async function request(payload){
    child.stdin.write(payload);
    const line=await lines.next();
    if(line.done)throw Error('SEARCH_WORKER_STOPPED');
    return JSON.parse(line.value);
  }
  try{
    const init=await request(data);
    const ready=performance.now()-started;
    const result=await run({pid:child.pid,init,ready,started,
      query:(q,limit=4,translate=true)=>request(JSON.stringify({q,limit,translate})+'\n')});
    child.stdin.end();
    if((await closed)[0]!==0)throw Error('SEARCH_WORKER_EXIT');
    return result;
  }finally{
    clearTimeout(timeout);
    if(child.exitCode===null)child.kill();
    await closed;
  }
}

export async function previewRust(root,q){
  return withSnapshot(root,async w=>{
    const {files,partial}=await new SymbolCatalog().snapshot(w);
    return withWorker(binary,[],encodeCatalog(files),async ({query})=>{
      const {hits,hint}=await query(q);
      return {offline:true,files:files.size,partial,candidates:hits,hint};
    });
  });
}
