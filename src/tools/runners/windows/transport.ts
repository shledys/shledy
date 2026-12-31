import {validLifecycle} from './evidence.js';
import {spawn,type ChildProcessWithoutNullStreams} from 'node:child_process';
import {fileURLToPath} from 'node:url';import {dirname,join,parse,resolve} from 'node:path';
import {lstat,readFile,readdir,realpath,open} from 'node:fs/promises';import {createHash} from 'node:crypto';
export const PROTOCOL=1;
export type Wire={version:1;root:string;node:string;nodeSha256:string;argv:string[];input:string;readOnly:boolean;registryCanary?:boolean;projectLeaf?:boolean;signalTree?:boolean;witnessTree?:boolean;boundSetup?:boolean;timeoutMs:number};
export type Lifecycle={version:1;runtimeCopyReadyMs:number|null;resumeMs:number|null;treeMs:number|null;diagnosticMs:number|null;stopRequestedMs:number|null;reapRequestedMs:number|null;jobEmptyMs:number|null;releasedMs:number|null;jobNotEmptyAtLimit:boolean};
export type Frame={lifecycle?:Lifecycle;version:number;kind:string;code:string|null;exitCode:number|null;stdout:string;stderr:string;projectReport?:string;attested:boolean;reaped:boolean};
const equal=(a:string,b:string)=>a.toLowerCase()===b.toLowerCase();
async function plainChain(path:string){let p=path;while(true){const s=await lstat(p);if(s.isSymbolicLink()||s.isFile()&&s.nlink!==1)throw Error('RUNNER_PATH_ALIASED');const d=dirname(p);if(d===p)break;p=d;}
 if(!equal(await realpath(path),resolve(path)))throw Error('RUNNER_PATH_NOT_CANONICAL');}
export async function installed(){if(process.platform!=='win32'||process.arch!=='x64')throw Error('REQUIRES_WINDOWS_X64');const here=dirname(fileURLToPath(import.meta.url));let root=resolve(here,'../../../..');if(parse(root).base==='dist')root=dirname(root);
 const dir=join(root,'native','windows','build','win32-x64','v1'),manifest=join(dir,'manifest.json'),exe=join(dir,'lca-runner.exe');await plainChain(exe);await plainChain(manifest);
 const names=(await readdir(dir)).sort();if(names.join(',')!=='lca-runner.exe,manifest.json')throw Error('UNEXPECTED_NATIVE_PACKAGE_FILE');const m=JSON.parse(await readFile(manifest,'utf8')) as Record<string,unknown>;
 if(m.platform!=='win32'||m.arch!=='x64'||m.protocolVersion!==1||m.file!=='lca-runner.exe'||typeof m.sha256!=='string'||!/^[a-f0-9]{64}$/.test(m.sha256))throw Error('RUNNER_MANIFEST_INVALID');
 const h=await open(exe,'r');try{const st=await h.stat();if(!st.isFile()||st.nlink!==1||st.size<1024||st.size>4*1024*1024)throw Error('RUNNER_FILE_INVALID');if(createHash('sha256').update(await h.readFile()).digest('hex')!==m.sha256)throw Error('RUNNER_DIGEST_MISMATCH');}finally{await h.close();}
 return {dir,root,exe,identity:m.sha256};}
const validB64=(s:unknown)=>typeof s==='string'&&s.length<=512*1024&&s.length%4===0&&/^[A-Za-z0-9+/]*={0,2}$/.test(s)&&Buffer.from(s,'base64').toString('base64')===s;
export function decodeFrame(data:Buffer):Frame {const f=JSON.parse(data.toString('utf8'))as Frame;if(!f||f.version!==PROTOCOL||!['completed','refused','timeout','cancelled','limit','unknown'].includes(f.kind)||!(f.code===null||typeof f.code==='string'&&/^[A-Za-z0-9_-]{1,100}$/.test(f.code))||!validB64(f.stdout)||!validB64(f.stderr)||(f.projectReport!==undefined&&(!validB64(f.projectReport)||f.projectReport.length>684||(f.kind!=='completed'&&f.projectReport!=='')))||typeof f.attested!=='boolean'||typeof f.reaped!=='boolean'||(f.kind==='completed'?!Number.isSafeInteger(f.exitCode):f.exitCode!==null)||(!['refused','unknown'].includes(f.kind)&&(!f.attested||!f.reaped))||(f.lifecycle!==undefined&&!validLifecycle(f.lifecycle,f)))throw Error('INVALID_BROKER_FRAME');return f;}
export type Seen=(p:ChildProcessWithoutNullStreams,root:string)=>void;
type Install=Awaited<ReturnType<typeof installed>>;
export type OnTree=(p:ChildProcessWithoutNullStreams,members:readonly [string,string]|undefined,h:Install)=>void;
export async function witnessCrash(p:ChildProcessWithoutNullStreams,members:readonly[string,string],h:Install):Promise<void>{
 const w=spawn(h.exe,['--watch-members',...members],{cwd:h.dir,shell:false,windowsHide:true,env:{SystemRoot:process.env.SystemRoot},stdio:['ignore','pipe','pipe']});
 await new Promise<void>((yes,no)=>{let log='',ready=false,bad=false;const timer=setTimeout(()=>{bad=true;w.kill();},12000);timer.unref();
  w.on('error',()=>{bad=true;});w.stderr.on('data',()=>{bad=true;w.kill();});w.stdout.on('data',(b:Buffer)=>{log+=b.toString('ascii');
   if(log.length>32){bad=true;w.kill();return;}if(!ready&&/^READY\r?\n/.test(log)){ready=true;if(!p.kill())bad=true;}
  });w.once('close',ec=>{clearTimeout(timer);if(!bad&&ec===0&&ready&&/^READY\r?\nEXITED\r?\n$/.test(log))yes();else no(Error('CRASH_TREE_NOT_CONFIRMED'));});
 });
}
export async function transmit(q:Wire,signal?:AbortSignal,seen?:Seen,onTree?:OnTree,expectedHelper?:string):Promise<Frame>{
 const h=await installed();if(!expectedHelper||h.identity!==expectedHelper)throw Error('STALE_HELPER_ADMISSION');if(signal?.aborted)throw Error('CANCELLED');const system=process.env.SystemRoot;if(!system||!/^([a-z]):\\/i.test(system))throw Error('SYSTEMROOT_REQUIRED');
 const child=spawn(h.exe,[],{cwd:h.dir,shell:false,windowsHide:true,env:{SystemRoot:system,...(seen?{LCA_FIXTURE_SECRET:'non-sensitive-canary'}:{})},stdio:['pipe','pipe','pipe']});
 return await new Promise<Frame>((yes,no)=>{const chunks:Buffer[]=[];let n=0,side='',sideBytes=0,treeSeen=false,bad:string|undefined,grace:NodeJS.Timeout|undefined;
  const kill=()=>{try{child.kill();}catch{/* job closes with broker */}};const cancel=()=>{if(!child.stdin.destroyed&&!child.stdin.writableEnded)child.stdin.end('stop\n');grace??=setTimeout(kill,4000);grace.unref();};
  const watchdog=setTimeout(()=>{bad='BROKER_DEADLINE';cancel();},q.timeoutMs+14000);watchdog.unref();signal?.addEventListener('abort',cancel,{once:true});
  child.on('error',()=>{bad='BROKER_LAUNCH_FAILED';});child.stdin.on('error',()=>{});child.stderr.on('data',(b:Buffer)=>{sideBytes+=b.length;if(sideBytes>160||(!q.signalTree&&!q.witnessTree)){bad='UNEXPECTED_BROKER_STDERR';kill();return;}
   side+=b.toString('ascii');const nl=side.indexOf('\n');if(nl<0)return;
   const line=side.slice(0,nl).replace(/\r$/,'');side=side.slice(nl+1);const m=/^MEMBERS ([1-9]\d{0,9}:[1-9]\d{0,18}) ([1-9]\d{0,9}:[1-9]\d{0,18})$/.exec(line);
   if(treeSeen||side||!(q.witnessTree?m:q.signalTree&&line==='TREE')){bad='INVALID_BROKER_PROGRESS';kill();return;}
   treeSeen=true;try{onTree?.(child,m?[m[1]!,m[2]!]:undefined,h);}catch{bad='PROBE_OBSERVER_FAILED';cancel();}
  });
  child.stdout.on('data',(b:Buffer)=>{n+=b.length;if(n>800*1024){bad='FRAME_LIMIT';kill();}else chunks.push(b);});
  child.once('close',(exit)=>{clearTimeout(watchdog);clearTimeout(grace);signal?.removeEventListener('abort',cancel);if(bad||side||exit!==0){no(Error(bad??(side?'INVALID_BROKER_PROGRESS':'BROKER_ABNORMAL_EXIT')));return;}
   try{yes(decodeFrame(Buffer.concat(chunks)));}catch{no(Error('INVALID_BROKER_FRAME'));}});
  child.stdin.write(JSON.stringify(q)+'\n');try{seen?.(child,q.root);}catch{bad='PROBE_OBSERVER_FAILED';cancel();}if(signal?.aborted)cancel();
 });
}
