// Host only. Use a private local state directory outside the repository.
import {lstat,mkdir,open,rename,unlink} from 'node:fs/promises';
import {isAbsolute,join} from 'node:path';
import {randomUUID} from 'node:crypto';
import {digest} from './index.mjs';
export function memoryStore(directory,project){
 if(!isAbsolute(directory)||typeof project!=='string'||!project)throw Error('private state directory and project required');
 const path=join(directory,digest(project)+'.json');
 async function check(){
  await mkdir(directory,{recursive:true,mode:0o700});
  const dir=await lstat(directory);
  if(!dir.isDirectory()||dir.isSymbolicLink())throw Error('invalid state directory');
  try{
   const st=await lstat(path);
   if(st.isSymbolicLink()||!st.isFile()||st.nlink!==1||st.size>4194304)throw Error('invalid memory file');
  }catch(e){if(e.code!=='ENOENT')throw e}
 }
 return {
  async save(ci){
   const memory=await ci.exportMemory();
   if(memory.project!==project)throw Error('project mismatch');
   // Never persist names, source text, arbitrary revision strings or task descriptions.
   const data=JSON.stringify({version:1,entries:memory.entries.map(([p,r,n,h])=>[digest(p),digest(r),n,h])});
   await check();
   const tmp=path+'.'+randomUUID();
   const file=await open(tmp,'wx',0o600);
   try{
    try{await file.writeFile(data);await file.sync()}finally{await file.close()}
    await rename(tmp,path);
   }catch(e){await unlink(tmp).catch(()=>{});throw e}
  },
  async load(sources){
   await check();
   let file;
   try{file=await open(path,'r')}catch(e){if(e.code==='ENOENT')return;throw e}
   try{
    const data=JSON.parse(await file.readFile('utf8'));
    if(data.version!==1||!Array.isArray(data.entries)||data.entries.length>2048)throw Error('invalid memory data');
    const byPath=new Map(data.entries.map(row=>[row[0],row]));
    const entries=[];
    for(const s of sources){
     const hit=byPath.get(digest(s.path));if(!hit)continue;
     const h=digest(s.text),r=s.revision??h;
     if(h===hit[3]&&digest(r)===hit[1]&&Number.isSafeInteger(hit[2])&&hit[2]>0)entries.push([s.path,r,hit[2],h]);
    }
    return {project,entries};
   }finally{await file.close()}
  }
 };
}
