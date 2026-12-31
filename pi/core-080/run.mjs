import {parseArgs} from 'node:util';
import fs from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join,dirname} from 'node:path';
import {fileURLToPath} from 'node:url';
import {agent080} from './agent.mjs';
import {createGateway as goGateway} from '../../tournament/bridge.mjs';
import {FLASH,goCredential} from '../opencode-go.mjs';
import {checkedRoot,ensureWritable,validateRelative,readAllowedBytes,decodeBytes} from '../../dist/src/workspace/policy.js';
import {diffFile} from '../../dist/src/workspace/files.js';
import {hashTree} from '../../arena/lib/integrity.mjs';
export const help='shledy-go core --workspace DIR [--profile auto|B|C|D] --file src/a.ts [--file src/b.ts] [--read src/types.ts] [--max-requests 9] [--dry-run] -- "Task"';
export async function run080(args,{gateway,piPath}={}){
 const {values:v,positionals}=parseArgs({args,allowPositionals:true,options:{
  workspace:{type:'string'},profile:{type:'string'},file:{type:'string',multiple:true},read:{type:'string',multiple:true},
  'max-requests':{type:'string'},'dry-run':{type:'boolean'}
 }});
 const maxRequests=Number(v['max-requests']??9),profile=v.profile??'auto';
 if(!['B','C','D','auto'].includes(profile)||!v.workspace||!v.file?.length||positionals.length!==1||!positionals[0].trim()||
    !Number.isInteger(maxRequests)||maxRequests<1||maxRequests>9)throw Error(help);
 const root=await checkedRoot(v.workspace),entries=new Map(),seen=new Set();
 let size=0;
 for(const p of [...v.file,...v.read??[]]){
   if(entries.size>=128||validateRelative(p)!==p||seen.has(p.toLowerCase()))throw Error('Invalid or duplicate path');
   seen.add(p.toLowerCase());
   if(v.file.includes(p))ensureWritable(p);
   const buf=await readAllowedBytes(root,p);
   decodeBytes(buf);size+=buf.length;
   if(size>5*1024*1024)throw Error('Selected files exceed 5 MiB');
   entries.set(p,buf);
 }
 const summary={profile,model:FLASH,effort:'max',writable:v.file,readOnly:v.read??[],maxRequests};
 if(v['dry-run'])return {...summary,bytes:size,attempts:0};
 if(!gateway)await goCredential(root);
 const tempRoot=await checkedRoot(tmpdir());
 const tmp=await fs.mkdtemp(join(tempRoot,'shledy080-'));
 try{
   const source=join(tmp,'source'),state=join(tmp,'state');
   await fs.mkdir(state);
   for(const [p,buf] of entries){
     const f=join(source,p);
     await fs.mkdir(dirname(f),{recursive:true});
     await fs.writeFile(f,buf,{flag:'wx',mode:0o600});
   }
   const snapshot=hashTree(source);
   if(!snapshot.ok)throw Error('Invalid snapshot');
   const attempts=[];
   let metrics;
   const agent=agent080({profile,maxRequests,paths:{pi:piPath??join(dirname(fileURLToPath(import.meta.resolve('@earendil-works/pi-coding-agent'))),'cli.js')},
     gateway:gateway??goGateway({maxRequests,timeoutMs:300000,onAttempt:r=>attempts.push(r)}),metrics:m=>metrics=m});
   const {workspace,raw}=await agent.run({id:'local',model:FLASH,effort:'max',writablePaths:v.file,source,state,
     permissions:'brokered-files',suiteId:'local',fingerprint:snapshot.hash,prompt:positionals[0]});
   const out=hashTree(workspace);
   if(!out.ok||out.files.length!==entries.size||out.files.some(f=>!entries.has(f.path)))throw Error('Unexpected file list');
   let patch='';
   for(const [p,buf] of entries){
     const next=await readAllowedBytes(workspace,p);
     if(buf.equals(next))continue;
     if(!v.file.includes(p))throw Error('Read-only file changed');
     if(!buf.equals(await readAllowedBytes(root,p)))throw Error('Original changed during run');
     patch+=diffFile(p,buf,next);
   }
   return {...summary,complete:raw.complete,stop:raw.stop,attempts:raw.attempts.length,usage:attempts.map(r=>r.usage),metrics,verification:'unverified',patch};
 }finally{await fs.rm(tmp,{recursive:true,force:true,maxRetries:4})}
}
