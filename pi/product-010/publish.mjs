import {join,dirname} from 'node:path';
import {lstat,unlink,mkdir,rmdir} from 'node:fs/promises';
import {canChange,checkedRoot,checkedPath,digest,readAllowedBytes,decodeBytes} from '../../dist/src/workspace/policy.js';
import {workspaceMeta,diffFile,writeDurable,optionalBytes,saveJson,loadJson} from '../../dist/src/workspace/files.js';

function conflict(undo,path){
  const code=undo?'UNDO_CONFLICT':'SOURCE_DRIFTED';
  throw Object.assign(Error(code+': '+path),{code});
}
const same=(a,b)=>a===null?b===null:b!==null&&a.equals(b);
export async function productDiff(workspace,pending){
  await workspaceMeta(workspace);
  const parts=[];
  for(const p of [...new Set(pending)].sort()){
    if(!canChange(p))throw Error('PROTECTED');
    const before=await optionalBytes(join(workspace.stateDir,'base'),p);
    const after=await optionalBytes(workspace.root,p);
    parts.push(diffFile(p,before,after));
  }
  return parts.join('');
}
async function clean(target,dirs){
  for(const [dir,ino] of [...dirs].reverse()){
    try{
      const path=join(target,dir);
      if(await checkedRoot(path)===join(await checkedRoot(target),dir)&&String((await lstat(path,{bigint:true})).ino)===ino)await rmdir(path);
    }catch{/* Retain directories containing user files or no longer owned. */}
  }
}

// Same revision checks for staging, publishing and undo. A null side is an
// explicit absence requirement. Never overwrite an untracked destination.
export async function changeSet(target,plan,{undo=false,checkOnly=false}={}){
  const names=new Set(),dirs=[],written=[];
  for(const item of plan){
    const {path,expected,next}=item;
    if(!canChange(path)||names.has(path.toLowerCase())||next===null&&expected===null)conflict(undo,path);
    names.add(path.toLowerCase());
    if(next!==null){if(next.length>1048576)conflict(undo,path);decodeBytes(next);}
    try{
      const actual=await optionalBytes(target,path);
      if(!same(actual,expected))conflict(undo,path);
      item.dest=await checkedPath(target,path,true);
      if(actual!==null)item.mode=(await lstat(item.dest)).mode&0o777;
    }catch{conflict(undo,path);}
  }
  if(checkOnly)return [];
  async function replace({path,dest,mode},from,to){
    const check=async()=>{
      if(await checkedPath(target,path,true)!==dest||!same(await optionalBytes(target,path),from))conflict(undo,path);
    };
    if(to===null){await check();await unlink(dest);return;}
    if(from===null){
      const parts=path.split('/').slice(0,-1);
      for(let i=0;i<parts.length;i++){
        const d=parts.slice(0,i+1).join('/'),abs=join(target,d);
        await checkedRoot(dirname(abs));
        try{await mkdir(abs,{mode:0o700});dirs.push([d,String((await lstat(abs,{bigint:true})).ino)]);}
        catch(e){if(e.code!=='EEXIST')throw e;}
        await checkedRoot(abs);
      }
    }
    await writeDurable(dest,to,mode??0o600,from===null,check);
  }
  try{
    for(const item of plan){await replace(item,item.expected,item.next);written.push(item);}
    for(const item of plan)if(!same(await optionalBytes(target,item.path),item.next))conflict(undo,item.path);
    return dirs;
  }catch(e){
    let failed=false;
    for(const item of written.reverse()){
      try{await replace(item,item.next,item.expected);}catch{failed=true;}
    }
    await clean(target,dirs);
    if(failed)throw Error('ROLLBACK_CONFLICT');
    throw e;
  }
}

export async function publish(saved,info,target,checkOnly,undo){
  const {workspace}=saved;
  if(saved.patch!==join(workspace.stateDir,'result.patch')||!info.files.length||
     await productDiff(workspace,saved.pending)!==info.diff||digest(info.diff)!==saved.patchHash)conflict(undo,'patch');
  const plan=[],base=join(workspace.stateDir,'base');
  for(const path of info.files){
    if(!canChange(path)||!saved.pending.includes(path))conflict(undo,path);
    const before=await optionalBytes(base,path),after=await optionalBytes(workspace.root,path);
    plan.push({path,expected:undo?after:before,next:undo?before:after,
      mode:before?(await lstat(await checkedPath(base,path))).mode&0o777:0o600});
  }
  const journal=join(workspace.stateDir,'published-'+digest(target)+'.json');
  const prior=undo?await loadJson(journal):null;
  if(undo&&prior)for(const item of plan)item.mode=prior.modes?.[item.path]??item.mode;
  const dirs=await changeSet(target,plan,{undo,checkOnly});
  if(!checkOnly){
    if(!undo){
      try{await saveJson(journal,{dirs,modes:Object.fromEntries(plan.map(i=>[i.path,i.mode]))});}
      catch(err){
        await changeSet(target,plan.map(x=>({...x,next:x.expected,expected:x.next})),{undo:true});
        await clean(target,dirs);throw err;
      }
    }else if(prior?.dirs){
      await clean(target,prior.dirs.filter(([d])=>plan.some(i=>i.path.startsWith(d+'/'))));
    }
  }
  return {checkOnly,mode:'direct',target,files:info.files,insertions:info.insertions,deletions:info.deletions,
    ...(undo?{reverted:!checkOnly}:{applied:!checkOnly})};
}
