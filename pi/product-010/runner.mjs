import fs from 'node:fs';
import {spawn} from 'node:child_process';
import {join,dirname} from 'node:path';
import {fileURLToPath} from 'node:url';
import {tmpdir} from 'node:os';
import {parseArgs} from 'node:util';
import {validateRelative,decodeBytes,digest,listAllowedTextFiles,checkedRoot} from '../../dist/src/workspace/policy.js';
import {visible} from './scope.mjs';

const broker=fileURLToPath(new URL('../../native/windows/build/arena/arena.exe',import.meta.url));
const pin='8033054680082d4cab3b1a07f0ef644fb13cd2f7f4e84d527bf39e698e9e8e95';
const child=String.raw`
const fs=require('node:fs'),{spawnSync}=require('node:child_process'),p=require('node:path');
const {action,argv,files}=JSON.parse(fs.readFileSync('job.json'));
const cwd=p.resolve('project'),tmp=p.resolve('../tmp');
const env={SystemRoot:process.env.SystemRoot,TEMP:tmp,TMP:tmp,HOME:tmp,USERPROFILE:tmp,NO_COLOR:'1'};
function run(args){
 const logs=['out','err'].map(s=>p.join(tmp,s+'-'+require('node:crypto').randomUUID()));
 const fds=logs.map(file=>fs.openSync(file,'wx'));
 const r=spawnSync(process.execPath,['--preserve-symlinks-main','--preserve-symlinks',...args],{env,cwd,windowsHide:true,stdio:[0,...fds]});
 fds.forEach(fd=>fs.closeSync(fd));
 [r.stdout,r.stderr]=logs.map(file=>{if(fs.statSync(file).size>131072)throw Error('Output overflow');return fs.readFileSync(file,'utf8')});
 if(r.error||r.status!==0){process.stderr.write((r.stderr||r.stdout||'Process failed').slice(-3400));process.exit(1)}
 return r.stdout;
}
if(action==='exec')process.stdout.write(run(argv).slice(-3400));
else if(action==='test'){
 const out=run(['--test','--test-isolation=none','--test-reporter=tap','--test-concurrency=1',...files]);
 if(!/^# pass [1-9][0-9]*\r?$/m.test(out)||!/^# fail 0\r?$/m.test(out)||/^# (?:skipped|cancelled|todo) [1-9]/m.test(out))throw Error('No complete test report');
 process.stdout.write(out.slice(-3400));
}else{
 const {stripTypeScriptTypes}=require('node:module');
 for(const f of files){
  if(action==='build'){
   const src=fs.readFileSync(p.join(cwd,f),'utf8');
   const out=p.join(tmp,'out',f.replace(/\.([cm]?)ts$/,'.$1js'));
   fs.mkdirSync(p.dirname(out),{recursive:true});
   fs.writeFileSync(out,/\.[cm]?ts$/.test(f)?stripTypeScriptTypes(src,{mode:'transform'}):src,{flag:'wx'});
   run(['--check',out]);
  }else run(['--check',f]);
 }
 console.log(action,files.length);
}
`;
export function revision(entries){
 return digest(JSON.stringify([...entries].map(([p,b])=>[p,digest(b)]).sort(([a],[b])=>a.localeCompare(b))));
}
export async function runIsolated(entries,action,argv=[],signal){
 if(!['exec','test','check','build'].includes(action))throw Error('UNKNOWN_ACTION');
 signal?.throwIfAborted();
 if(process.platform!=='win32'||!fs.existsSync(broker)||digest(fs.readFileSync(broker))!==pin)throw Error('LPAC_UNAVAILABLE');
 const files=[...entries.keys()].filter(p=>action==='test'?/(^|\/)(?:[^/]+\.(?:test|spec)|test)\.[cm]?[jt]s$/.test(p):/\.[cm]?[jt]s$/.test(p)&&!p.endsWith('.d.ts'));
 if(action==='exec'){
   if(!entries.has(argv[0])||!/^[^-].*\.[cm]?[jt]s$/.test(argv[0])||argv.length>48||argv.some(s=>typeof s!=='string'||s.length>1000||/[\x00-\x1f]/.test(s)))throw Error('UNSUPPORTED_COMMAND');
 }else if(!files.length||files.length>128)throw Error('NO_BOUNDED_TARGETS');
 const root=fs.mkdtempSync(join(await checkedRoot(tmpdir()),'lca-win-'));
 try{
   fs.mkdirSync(join(root,'sdk'));
   const work=join(root,'work'),project=join(work,'project');fs.mkdirSync(project,{recursive:true});
   let bytes=0;
   for(const [name,b] of entries){
     validateRelative(name);decodeBytes(b);
     if((bytes+=b.length)>33554432)throw Error('PROJECT_TOO_LARGE');
     const path=join(project,name);fs.mkdirSync(dirname(path),{recursive:true});fs.writeFileSync(path,b,{flag:'wx'});
   }
   fs.writeFileSync(join(work,'job.json'),JSON.stringify({action,argv,files}));
   const request={version:1,root,node:process.execPath,nodeSha256:digest(fs.readFileSync(process.execPath)),argv:['node','-e',child],readOnly:true,registryCanary:true,timeoutMs:32000};
   const r=await new Promise((ok,no)=>{
     const sub=spawn(broker,[],{cwd:dirname(broker),env:{SystemRoot:process.env.SystemRoot},windowsHide:true,stdio:['pipe','pipe','ignore']});
     const stop=()=>sub.stdin.end();
     const timer=setTimeout(stop,42000);signal?.addEventListener('abort',stop,{once:true});
     let body='';sub.stdout.setEncoding('utf8').on('data',s=>body+=s);sub.stdin.on('error',()=>{});
     sub.once('error',no);sub.once('close',code=>{
       clearTimeout(timer);signal?.removeEventListener('abort',stop);
       try{if(code!==0)throw Error('LPAC_FAILED');ok(JSON.parse(body));}catch(err){no(err);}
     });
     sub.stdin.write(JSON.stringify(request)+'\n');
   });
   signal?.throwIfAborted();
   if(!r.attested||!r.reaped||r.kind!=='completed')throw Error('ISOLATION_'+String(r.kind));
   const output=Buffer.from((r.exitCode?r.stderr:r.stdout)??'','base64').toString('utf8').replaceAll(root,'<sandbox>').replace(/[\x00-\x08\x0b-\x1f\x7f]/g,' ').slice(-3200);
   return {action,status:r.exitCode===0?'passed':'failed',isolation:'windows-lpac',attested:true,reaped:true,revision:revision(entries),exitCode:r.exitCode,output};
 }finally{fs.rmSync(root,{recursive:true,force:true,maxRetries:4});}
}
export async function terminal(args){
 const {values,positionals}=parseArgs({args,allowPositionals:true,options:{workspace:{type:'string'}}});
 const [cmd,...argv]=positionals;
 if(!['node','test','build','check'].includes(cmd)||cmd!=='node'&&argv.length)throw Error('UNSUPPORTED_COMMAND');
 const root=await checkedRoot(values.workspace??process.cwd()),entries=new Map();
 const {paths,partial}=await listAllowedTextFiles(root,(p,b)=>entries.set(p,b));
 if(partial)throw Error('PARTIAL_TREE');
 const keep=await visible(root,paths);
 for(const p of paths)if(!keep.has(p))entries.delete(p);
 return runIsolated(entries,cmd==='node'?'exec':cmd,argv);
}
