import ignore from 'ignore';
import {lstat,open} from 'node:fs/promises';
import {join} from 'node:path';
import {parseArgs} from 'node:util';
import {canChange,checkedRoot,readAllowedBytes,digest,listAllowedTextFiles} from '../../dist/src/workspace/policy.js';

// Only the host reads ignore rules. Never make dotfiles available to Pi.
async function rules(root,dir) {
  let folder;
  try{folder=await checkedRoot(join(root,dir));}catch(e){if(e.code==='ENOENT')return;throw e;}
  const file=join(folder,'.gitignore');
  let before;
  try { before=await lstat(file); }
  catch(e) { if(e.code==='ENOENT')return; throw e; }
  if(!before.isFile()||before.isSymbolicLink()||before.nlink!==1||before.size>262144)throw Error('INVALID_IGNORE');
  const h=await open(file,'r');
  try {
    const now=await h.stat();
    if(before.ino!==now.ino||before.dev!==now.dev||before.size!==now.size)throw Error('STALE_IGNORE');
    const data=Buffer.alloc(now.size);
    if((await h.read(data,0,data.length,0)).bytesRead!==data.length)throw Error('STALE_IGNORE');
    return ignore({ignorecase:process.platform==='win32'}).add(new TextDecoder('utf-8',{fatal:true}).decode(data));
  } finally { await h.close(); }
}

export async function visible(root,paths) {
  const cache=new Map(), keep=new Set();
  for(const path of paths) {
    const parts=path.split('/');
    let allowed=true;
    for(let i=0;i<parts.length;i++){
      const dir=parts.slice(0,i).join('/');
      if(!cache.has(dir))cache.set(dir,await rules(root,dir));
      if(cache.get(dir)?.ignores(parts.slice(i).join('/'))){allowed=false;break;}
    }
    if(allowed)keep.add(path);
  }
  return keep;
}

const words=s=>s.replace(/([a-z])([A-Z])/g,'$1 $2').toLowerCase().match(/[\p{L}\p{N}]{3,}/gu)??[];
const code=/\.(?:[cm]?[tj]sx?|pyw?|rs|go|gd|java|cs|cpp|cc|cxx|h|hpp|rb|php|swift|kt|lua|sh|scala|vue|svelte|css|html|sql|toml|yaml|yml|json|mdx?|rst|txt|cfg|ini|xml|tscn|tres|godot|gdshader)$/i;
const locks=/(^|\/)(?:package-lock\.json|pnpm-lock\.yaml|yarn\.lock|cargo\.lock|go\.sum|bun\.lock|poetry\.lock)$/i;

// Selection is local and independent of provider. Restrict the external copy to
// the planner's working set. Never treat names returned by a model as paths.
export async function focus(root,paths,task,prior=[],signal,verified){
  const query=task.toLowerCase();
  const terms=[...new Set(words(task))].slice(0,64);
  const rows=[];
  for(const p of paths){
    signal?.throwIfAborted();
    const lower=p.toLowerCase(),name=lower.split('/').at(-1);
    if(locks.test(p)||(!code.test(p)&&!query.includes(lower)))continue;
    const buf=verified?.get(p)??await readAllowedBytes(root,p);
    const text=buf.toString('utf8').toLowerCase();
    const explicit=query.includes(lower)||query.includes(name);
    const score=(explicit?1000:0)+(prior.includes(p)?120:0)+(/^readme\./.test(lower)?7:0)+
      (canChange(p)?2:0)+terms.reduce((sum,t)=>sum+(lower.includes(t)?12:0)+(text.includes(t)?2:0),0);
    rows.push({path:p,score,buf,text,revision:digest(buf),stem:name.replace(/\.[^.]+$/,'')});
  }
  const order=(a,b)=>b.score-a.score||a.path.localeCompare(b.path,'en');
  const anchors=rows.sort(order).filter(x=>x.score>=10).slice(0,5);
  for(const r of rows){
    if(r.stem.length<3)continue;
    for(const a of anchors)if(a!==r&&(a.text.includes(r.stem)||r.text.includes(a.stem)))r.score+=4;
  }
  const files=new Map();
  let left=5*1024*1024;
  for(const row of rows.sort(order)){
    if(files.size===40)break;
    if(row.buf.length>left)continue;
    files.set(row.path,row);
    left-=row.buf.length;
  }
  return {files,eligible:rows.length,writable:[...files.keys()].filter(canChange)};
}

export async function preview(args){
  const {values,positionals}=parseArgs({args,allowPositionals:true,options:{workspace:{type:'string'}}});
  const task=positionals.join(' ').trim();
  if(!task)throw Error('TASK_REQUIRED');
  const root=await checkedRoot(values.workspace??process.cwd());
  const verified=new Map();
  const {paths,partial}=await listAllowedTextFiles(root,(p,b)=>verified.set(p,b));
  const keep=await visible(root,paths);
  const {files,eligible,writable}=await focus(root,keep,task,[],undefined,verified);
  return {engine:'core092',attempts:0,partial:partial||eligible>files.size,eligible,
    selected:files.size,writable,readOnly:[...files.keys()].filter(p=>!canChange(p))};
}
