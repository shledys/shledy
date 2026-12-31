import {mkdir,lstat,unlink} from 'node:fs/promises';
import {homedir} from 'node:os';
import {join,resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {checkedFutureDirectory,checkedRoot,checkedPath,contained,digest,readAllowedBytes} from '../../dist/src/workspace/policy.js';
import {writeDurable} from '../../dist/src/workspace/files.js';
import {symbols} from '../../dist/src/index/project-symbols.js';
import {visibleEditSpans} from '../../dist/src/context/visible-read.js';

const cap=960*1024;
const hash=s=>digest(s).slice(0,32);
const valid=s=>typeof s==='string' && /^[a-f0-9]{32}$/.test(s);
const identifier=/[\p{L}_$][\p{L}\p{N}_$]{0,95}/gu;
const defaultDir=()=>join(homedir(),'.shledy','memory-070');

async function location(source,dir=defaultDir()){
  const root=await checkedRoot(resolve(source));
  const dest=await checkedFutureDirectory(dir);
  if(contained(root,dest)||contained(dest,root))throw Error('MEMORY_OVERLAP');
  const stat=await lstat(root,{bigint:true});
  if(!stat.ino)throw Error('MEMORY_IDENTITY');
  const key=digest(JSON.stringify(['project-070',root,String(stat.dev),String(stat.ino),String(stat.birthtimeNs)]));
  return {dest,key,name:key+'.json'};
}
async function readIndex({dest,key,name}){
  let bytes;
  try {bytes=await readAllowedBytes(dest,name);}
  catch(e){if(e.code==='ENOENT')return;throw e;}
  if(bytes.length>cap)throw Error('MEMORY_LIMIT');
  const data=JSON.parse(bytes);
  if(data.version!==1 || data.project!==key || !Array.isArray(data.files) ||
    data.files.length>1024 || digest(JSON.stringify(data.files))!==data.checksum)throw Error('MEMORY_FORMAT');
  const index=new Map();
  for(const file of data.files){
    if(!valid(file.id)||index.has(file.id)||!valid(file.rev)||!Array.isArray(file.defs)||
      file.defs.length>128 || file.defs.some(d=>!valid(d.id)||!Number.isSafeInteger(d.line)||
      d.line<1||d.line>30000||!Array.isArray(d.calls)||d.calls.length>12||
      !d.calls.every(valid)||typeof d.seen!=='boolean'))throw Error('MEMORY_RECORD');
    index.set(file.id,file);
  }
  return {index,checksum:data.checksum};
}

// No code, identifiers, task strings, command output or absolute paths on disk.
function analyze(source,id,rev,keyName){
  const {sites,partial}=symbols(source.path,source.text,source.revision);
  const defs=[],owners=new Map();
  if(!partial)for(const site of sites){
    if(site.kind==='def'){
      if(defs.length>=128)break;
      const def={id:keyName(site.name),line:site.line,calls:[],seen:false};
      defs.push(def);owners.set(site.name,def);
    }else if(site.kind==='call' && site.owner){
      const owner=owners.get(site.owner);
      if(owner && owner.calls.length<12)owner.calls.push(keyName(site.name));
    }
  }
  return {id,rev,defs};
}

export async function openMemory({source,dir,task,writable,signal}){
  const where=await location(source,dir);
  const previous=await readIndex(where);
  const old=previous?.index;
  const stats={state:old?'warm':'cold',added:0,changed:0,reused:0,removed:0,selected:0,stored:false};
  const keyName=name=>hash(where.key+'|'+name);
  const keywords=new Set((task.match(identifier)??[]).filter(x=>x.length>=4).map(keyName));
  const current=new Map(),byPath=new Map();
  const tag=s=>hash(where.key+'|file|'+s);
  function inspect(sources){
    if(!sources){stats.state='partial';return [];}
    const candidates=[];
    let budget=cap-200;
    for(const src of sources){
      signal.throwIfAborted();
      if(writable&&!writable.has(src.path))continue;
      const id=tag(src.path),rev=tag(src.revision),prev=old?.get(id);
      const same=prev?.rev===rev;
      const file=same?prev:analyze(src,id,rev,keyName);
      budget-=Buffer.byteLength(JSON.stringify(file))+1;
      if(budget<0){stats.state='limit';return [];}
      current.set(id,file);
      byPath.set(src.path,{file,revision:src.revision});
      stats[same?'reused':prev?'changed':'added']++;
      if(!old || !keywords.size)continue;
      let lines;
      for(const d of file.defs){
        const exact=keywords.has(d.id);
        if(!(exact || d.calls.some(x=>keywords.has(x))))continue;
        if(same&&!d.seen&&!exact)continue;
        // Recover display names only from the current filtered snapshot.
        lines??=src.text.split('\n');
        const line=lines[d.line-1];
        const symbol=line?.match(identifier)?.find(s=>keyName(s)===d.id);
        if(!symbol)continue;
        candidates.push({path:src.path,symbol,line:d.line,kind:'def',
          change:same?null:prev?'changed':'added',score:(exact?8:0)+(same?0:4)+(d.seen?2:0)});
      }
    }
    if(old)for(const id of old.keys())if(!current.has(id))stats.removed++;
    return candidates.sort((a,b)=>b.score-a.score||a.path.localeCompare(b.path)||a.line-b.line)
      .slice(0,2).map(({score,...target})=>target);
  }
  async function save(events){
    if(stats.state==='partial'||stats.state==='limit')return;
    signal.throwIfAborted();
    for(const event of events){
      if(!['local.read','tool.result'].includes(event.kind)||event.payload.status!=='ok')continue;
      for(const span of visibleEditSpans(event.payload)){
        const entry=byPath.get(span.path);
        if(entry?.revision!==span.revision)continue;
        for(const d of entry.file.defs)if(d.line>=span.startLine&&d.line<=span.endLine)d.seen=true;
      }
    }
    const files=[...current.values()].sort((a,b)=>a.id.localeCompare(b.id));
    const checksum=digest(JSON.stringify(files));
    if(checksum===previous?.checksum){stats.unchanged=true;return;}
    const data=JSON.stringify({version:1,project:where.key,checksum,files});
    if(Buffer.byteLength(data)>cap){stats.state='limit';return;}
    if((await location(source,dir)).key!==where.key)throw Error('PROJECT_CHANGED');
    await mkdir(where.dest,{recursive:true,mode:0o700});
    const path=await checkedPath(where.dest,where.name,true);
    await writeDurable(path,data,0o600,!previous,async()=>{
      signal.throwIfAborted();
      if((await readIndex(where))?.checksum!==previous?.checksum)throw Error('STALE_MEMORY');
    });
    stats.stored=true;
  }
  return {inspect,save,stats};
}

export async function manageMemory(source,action='status',dir){
  const where=await location(source,dir);
  if(action==='forget'){
    try{await unlink(await checkedPath(where.dest,where.name));}
    catch(e){if(e.code!=='ENOENT')throw e;}
    return {forgotten:true};
  }
  if(action!=='status')throw Error('Use status or forget');
  const files=(await readIndex(where))?.index;
  return {present:!!files,files:files?.size??0,definitions:[...files?.values()??[]].reduce((n,f)=>n+f.defs.length,0)};
}

if(process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href){
  const [action,project]=process.argv.slice(2);
  if(!project)throw Error('Usage: node memory.mjs status|forget PROJECT');
  console.log(JSON.stringify(await manageMemory(project,action)));
}
