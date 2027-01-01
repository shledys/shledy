import {parseArgs} from 'node:util';
import {resolve,join,isAbsolute,dirname} from 'node:path';
import {lstat,readFile,realpath} from 'node:fs/promises';
import {checkedRoot,contained,listAllowedTextFiles} from '../../dist/src/workspace/policy.js';
import {resolveSelection} from '../../product/terminal/src/providers.mjs';
import {indexProject} from './context.mjs';
import {visible} from './scope.mjs';

async function profile(path,source){
  if(!isAbsolute(path))throw Error('ABSOLUTE_PROFILE_REQUIRED');
  const s=await lstat(path);
  await checkedRoot(dirname(path));
  if(!s.isFile()||s.isSymbolicLink()||s.nlink!==1||s.size>8192||contained(source,await realpath(path)))throw Error('PROFILE_FILE');
  const p=JSON.parse(await readFile(path,'utf8'));
  if(!p||!['chatgpt','opencode-go','ollama'].includes(p.provider)||
     Object.keys(p).some(k=>!['provider','model','effort','maxRequests','maxTokens','timeout'].includes(k)))throw Error('PROFILE_CONFIG');
  for(const [key,limit] of Object.entries({maxRequests:64,maxTokens:100000000,timeout:1800}))
    if(key in p&&(!Number.isSafeInteger(p[key])||p[key]<1||p[key]>limit))throw Error('PROFILE_LIMIT');
  return {...p,...resolveSelection(p)};
}

export async function configure(args){
  const [cmd,...rest]=args;
  if(cmd==='index'){
    const {values:v}=parseArgs({args:rest,options:{workspace:{type:'string'},state:{type:'string'}}});
    if(!v.state)throw Error('STATE_REQUIRED');
    const root=await checkedRoot(resolve(v.workspace??'.')),files=new Map();
    const {paths,partial}=await listAllowedTextFiles(root,(p,b)=>files.set(p,b));
    const keep=await visible(root,paths);
    for(const p of files.keys())if(!keep.has(p))files.delete(p);
    const index=await indexProject(root,files,join(resolve(v.state),'projects'),'');
    await index.save([]);
    return {indexed:index.indexed,reused:index.reused,partial,attempts:0};
  }
  if(cmd==='profile-check'){
    if(rest.length!==1)throw Error('ARGS');
    return {selection:await profile(rest[0],await checkedRoot(process.cwd())),attempts:0};
  }
  // Deliberately require an explicit first option. No implicit config discovery.
  if(rest[0]!=='--profile-file')return;
  const tail=rest.slice(2),opts=tail.slice(0,tail.includes('--')?tail.indexOf('--'):tail.length);
  if(opts.some(x=>/^--(profile-file|provider|model|effort|max-requests|max-tokens|timeout|workspace=)/.test(x)||x.startsWith('-C')))throw Error('PROFILE_OVERRIDE');
  const idx=opts.indexOf('--workspace');
  if(idx!==opts.lastIndexOf('--workspace'))throw Error('WORKSPACE');
  const p=await profile(rest[1],await checkedRoot(resolve(idx<0?'.':opts[idx+1])));
  const flags=Object.entries(p).flatMap(([k,v])=>['--'+k.replace('maxR','max-r').replace('maxT','max-t'),String(v)]);
  args.splice(1,2,...flags);
}
