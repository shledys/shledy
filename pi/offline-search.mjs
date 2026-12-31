import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {createWorkspace} from '../dist/src/workspace/files.js';
import {LocalSearch} from '../dist/src/index/local-search.js';

export async function withSnapshot(root,fn,onInitialSnapshot){
  const dir=await mkdtemp(join(tmpdir(),'shledy-search-'));
  try {
    const workspace=await createWorkspace(resolve(root),dir,undefined,onInitialSnapshot);
    return await fn(workspace);
  } finally {
    await rm(dir,{recursive:true,force:true,maxRetries:3});
  }
}

export function preview(root,query,{mode='adaptive'}={}){
  return withSnapshot(root,async w=>{
    const index=await LocalSearch.build(w);
    const {hint,mode:m,confidence,reason,rows,suppressed}=index.hintSelection(query,{mode});
    return {offline:true,files:index.count,partial:index.partial,candidates:index.search(query),hint,
      selection:{mode:m,confidence,reason,rows,suppressed}};
  });
}
