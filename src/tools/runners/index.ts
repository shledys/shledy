import type { Capability,NativeCheck,NativeExecRequest,NativeResult,NativeRunner,NativeVerifyRequest,RunnerCapabilities } from '../../contracts/index.js';
import { isAbsolute } from 'node:path';
import { validateRelative,errorCode } from '../../workspace/policy.js';
import {commandCatalog,commandFor,parseCommand,validateCommands} from '../commands/index.js';
import {createCommandEvidence} from '../commands/evidence.js';
import {sanitizeWindowsObservations} from './windows/evidence.js';
import {measureCommands} from '../commands/probe.js';
import {channel} from 'node:diagnostics_channel';
import {createBackendGenerations} from '../commands/backend-generation.js';
import {createRunnerPool} from '../commands/runner-pool.js';
const nativeTiming=channel('shledy.stage6.native');

export const NATIVE_PROTOCOL_VERSION=1;
const checksForExec=['isolation','filesystem','network','environment','process-tree','limits','positive-exec'] as const;
const targetHelp:Record<string,string>={
 win32:'Build the matching Windows x64 helper and re-run shledy doctor --json in PowerShell.',
 darwin:'Verify the macOS helper build and signature, then re-run shledy doctor --json.',
 linux:'Check local Bubblewrap permissions and re-run shledy doctor --json as a standard user.'
};
export function nativeHelp(platform:string=process.platform,arch:string=process.arch):string{if(!registeredModule(platform,arch))return `No native backend is registered for ${platform}/${arch}. Host execution is disabled.`;return targetHelp[platform]!;}
/** Diagnostic lookup only. The active registry always uses the real process platform/arch. */
export function registeredModule(platform:string,arch:string):string|undefined{
 if(platform==='win32'&&arch==='x64')return './windows/index.js';
 if(platform==='darwin'&&(arch==='arm64'||arch==='x64'))return './darwin/index.js';
 if(platform==='linux'&&(arch==='x64'||arch==='arm64'))return './linux/index.js';
}
const own=(x:unknown):x is Record<string,unknown>=>!!x&&typeof x==='object'&&!Array.isArray(x);
const short=(s:unknown,n=800):s is string=>typeof s==='string'&&s.length>0&&s.length<=n&&!/[\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/u.test(s);
const name=(s:unknown):s is string=>short(s,100)&&/^[a-z0-9][a-z0-9_.:+-]*$/i.test(s);
const notReady=(reason:string):Capability=>({available:false,reason});
function unavailable(platform:string,arch:string,reason:string):RunnerCapabilities{
 return {backend:'native-unavailable',platform,arch,protocolVersion:NATIVE_PROTOCOL_VERSION,versions:{node:process.version},mode:'native',exec:notReady(reason),verify:notReady(reason),checks:[{id:'backend-load',status:'failed',detail:reason}]};
}
/** Field validation, duplicate rejection and positive evidence apply before any process launch.
 * A denied backend retains its precise, bounded diagnostic. No disk manifest or file presence can attest safety. */
export function admitCapabilities(value:unknown,platform:string=process.platform,arch:string=process.arch):RunnerCapabilities{
 const invalid=()=>unavailable(platform,arch,'Native probe returned invalid target, protocol version or evidence.');
 if(!own(value)||value.platform!==platform||value.arch!==arch||value.protocolVersion!==NATIVE_PROTOCOL_VERSION||!name(value.backend)||!own(value.versions)||!Array.isArray(value.checks)||value.checks.length>128)return invalid();
 const versions:Record<string,string>=Object.create(null);for(const [k,v] of Object.entries(value.versions)){if(!name(k)||!short(v,160)||Object.keys(versions).length>=32)return invalid();versions[k]=v;}versions.node=process.version;
 const checks:NativeCheck[]=[],seen=new Set<string>();
 for(const c of value.checks){if(!own(c)||!name(c.id)||seen.has(c.id)||!['passed','failed','not_run'].some(x=>x===c.status)||c.detail!==undefined&&!short(c.detail,1000))return invalid();seen.add(c.id);checks.push({id:c.id,status:c.status as NativeCheck['status'],...(typeof c.detail==='string'?{detail:c.detail}:{})});}
 const decision=(c:unknown,required:readonly string[]):Capability|undefined=>{
  if(!own(c)||typeof c.available!=='boolean'||c.reason!==undefined&&!short(c.reason,1200))return;
  if(!c.available)return notReady(typeof c.reason==='string'?c.reason:'Backend declined this operation; see recorded checks.');
  const missing=required.filter(id=>!checks.some(k=>k.id===id&&k.status==='passed'));
  return missing.length?notReady('Required native checks did not pass: '+missing.join(', ')):{available:true,...(typeof c.reason==='string'?{reason:c.reason}:{})};
 };
 const exec=decision(value.exec,checksForExec),verify=decision(value.verify,[...checksForExec,'protected-verify']);
 const commands=value.commands===undefined?undefined:validateCommands(value.commands,platform);if(value.commands!==undefined&&!commands||exec&&!exec.available&&commands?.some(c=>c.available))return invalid();
 return exec&&verify?{exec,verify,...(commands?{commands}:{}),backend:value.backend,platform,arch,versions,checks,protocolVersion:NATIVE_PROTOCOL_VERSION,mode:'native'}:invalid();
}
const fail=(kind:Exclude<NativeResult['kind'],'completed'>,code:string,message:string):NativeResult=>({kind,code,exitCode:null,output:message,complete:false,changes:[]});
const bad=()=>fail('protocol_error','NATIVE_PROTOCOL_ERROR','Invalid trusted native result. No changes imported.');
const counts=(n:unknown):n is number=>typeof n==='number'&&Number.isSafeInteger(n)&&n>=0;
const validKinds=new Set(['completed','refused','timeout','cancelled','limit','protocol_error','unknown']);
/** This accepts only the backend's structured envelope. Stdout is feedback, never a control message.
 * Missing/malformed proof or a change with a failed process never becomes a successful receipt. */
export function normalizeNativeResult(x:unknown,operation:'exec'|'verify',expectedFiles?:number):NativeResult{
 if(!own(x)||typeof x.kind!=='string'||!validKinds.has(x.kind)||typeof x.output!=='string'||Buffer.byteLength(x.output)>1024*1024||typeof x.complete!=='boolean'||!Array.isArray(x.changes)||x.changes.length>32||x.code!==undefined&&!name(x.code))return bad();
 const windowsObservations=x.windowsObservations===undefined?undefined:sanitizeWindowsObservations(x.windowsObservations);if(windowsObservations===null)return bad();
 if(x.kind==='completed'?(!Number.isInteger(x.exitCode)||Number(x.exitCode)<0||Number(x.exitCode)>4294967295):x.exitCode!==null)return bad();
 if(x.kind==='completed'&&x.exitCode===0&&!x.complete&&(operation==='verify'||x.changes.length))return fail('limit','NATIVE_OUTPUT_LIMIT','Incomplete native success cannot confirm a patch or import changes.');
 if(x.kind==='timeout'&&x.code!=='TIMEOUT'||x.kind==='cancelled'&&x.code!=='CANCELLED')return bad();
 if(x.changes.length&&(operation==='verify'||x.kind!=='completed'||x.exitCode!==0||x.code!==undefined))return bad();
 const changes:NativeResult['changes']=[],seen=new Set<string>();let bytes=0;
 for(const change of x.changes){if(!own(change)||typeof change.path!=='string'||seen.has(change.path)||(change.base!==null&&(typeof change.base!=='string'||!/^[0-9a-f]{64}$/.test(change.base)))||typeof change.bytes!=='string'||change.bytes.length>Math.ceil(1024*1024/3)*4||(bytes+=change.bytes.length)>Math.ceil(4*1024*1024/3)*4+128)return bad();
  try{validateRelative(change.path);}catch{return bad();}seen.add(change.path);changes.push({path:change.path,base:change.base as string|null,bytes:change.bytes});}
 if(x.testsRun!==undefined&&!counts(x.testsRun)||x.testFiles!==undefined&&!counts(x.testFiles)||expectedFiles!==undefined&&counts(x.testFiles)&&x.testFiles>expectedFiles)return bad();
 const hasV3=['passed','failed','skipped','harnessFailed'].some(k=>x[k]!==undefined);
 if(hasV3&&(operation!=='verify'||!counts(x.passed)||!counts(x.failed)||!counts(x.skipped)||typeof x.harnessFailed!=='boolean'||!counts(x.testsRun)||!counts(x.testFiles)||!Number.isSafeInteger(x.passed+x.failed+x.skipped)||x.testsRun!==x.passed+x.failed))return bad();
 if(operation==='verify'&&x.kind==='completed'&&x.exitCode===0&&(!counts(expectedFiles)||expectedFiles<1||x.testFiles!==expectedFiles||!counts(x.testsRun)||x.code!==undefined||
   (hasV3?(!counts(x.passed)||x.passed<1||x.failed!==0||x.harnessFailed!==false):x.testsRun<expectedFiles)))return bad();
 return {kind:x.kind as NativeResult['kind'],exitCode:x.exitCode as number|null,output:x.output,complete:x.complete,changes,...(windowsObservations?{windowsObservations}:{}),...(typeof x.code==='string'?{code:x.code}:{}),...(counts(x.testsRun)?{testsRun:x.testsRun}:{}),...(counts(x.testFiles)?{testFiles:x.testFiles}:{}),...(hasV3?{passed:x.passed as number,failed:x.failed as number,skipped:x.skipped as number,harnessFailed:x.harnessFailed as boolean}:{})};
}
function stopKind(signal:AbortSignal,deadline:AbortSignal):'timeout'|'cancelled'|undefined{
 if(!signal.aborted)return;
 const why=signal.reason;
 // AbortSignal.any fixes the first cause. Support our session clock and an external
 // AbortSignal.timeout as well as the registry's own per-command deadline.
 return deadline.aborted&&why===deadline.reason||why==='deadline'||why instanceof DOMException&&why.name==='TimeoutError'?'timeout':'cancelled';
}
/** After dispatch a stop signal expresses intent, not evidence that an OS process tree was reaped.
 * Only preserve a matching typed backend acknowledgement; never use diagnostic strings as control. */
export function terminalNativeResult(value:unknown,method:'exec'|'verify',expectedFiles:number|undefined,signal:AbortSignal,deadline:AbortSignal):NativeResult{
 const result=normalizeNativeResult(value,method,expectedFiles),cause=stopKind(signal,deadline);
 if(!cause||result.kind==='unknown'||result.kind==='protocol_error')return result;
 const code=cause==='timeout'?'TIMEOUT':'CANCELLED';
 if(result.kind===cause&&result.code===code&&result.exitCode===null&&!result.changes.length)return result;
 return {...fail('unknown','NATIVE_STOP_UNCONFIRMED','Native backend did not confirm the requested stop. No changes imported.'),...(result.windowsObservations?{windowsObservations:result.windowsObservations}:{})};
}

function validRequest(r:NativeExecRequest|NativeVerifyRequest,method:'exec'|'verify'):boolean{
 if(!r||typeof r.seed!=='string'||!isAbsolute(r.seed)||r.seed.includes('\0')||!Number.isSafeInteger(r.timeoutMs)||r.timeoutMs<1||r.timeoutMs>60000)return false;
 if(method==='exec'){const a=(r as NativeExecRequest).argv;return Array.isArray(a)&&a.length>0&&a.length<=128&&!!a[0]&&a.every(x=>typeof x==='string'&&!x.includes('\0')&&x.length<=16384)&&a.join('').length<=64000;}
 const a=(r as NativeVerifyRequest).tests;if(!Array.isArray(a)||!a.length||a.length>256||new Set(a).size!==a.length)return false;
 try{a.forEach(p=>validateRelative(p));return true;}catch{return false;}
}
/** No configuration, env var, project path or PATH is an import source. Only the real host's
 * packaged module can be loaded. Engines are lazy: help/status/dispose alone spawn nothing. */
export function createNativeRunner():NativeRunner{
 const platform=process.platform,arch=process.arch,source=registeredModule(platform,arch),active=new Set<Promise<unknown>>(),lifetime=new AbortController();
 const commandProof=createCommandEvidence();let legacyCommands:ReturnType<typeof measureCommands>|undefined;
 let loadPromise:Promise<NativeRunner|null>|undefined,closePromise:Promise<void>|undefined,closed=false;
 const track=<T>(job:Promise<T>)=>{active.add(job);void job.then(()=>active.delete(job),()=>active.delete(job));return job;};
 const make=async():Promise<NativeRunner|null>=>{
  if(!source)return null;
  try{const mod=await import(source);if(typeof mod.createRunner!=='function')return null;const b=await mod.createRunner();return b&&['probe','exec','verify','dispose'].every(k=>typeof b[k]==='function')?b as NativeRunner:null;}catch{return null;}
 };
 const windows=platform==='win32'&&arch==='x64'?createBackendGenerations(async()=>(await import('../commands/windows-generation.js')).windowsGeneration(),make):undefined;
 const sourceFor=async()=>{if(windows){const g=await windows.select();return {b:g?.runner??null,g};}return{b:await(loadPromise??=make()),g:null};};
 const inspect=async(mode:'catalog'|'verify'='catalog')=>{
  if(closed)return unavailable(platform,arch,'Native runner disposed.');
  const {b,g}=await sourceFor();if(closed)return unavailable(platform,arch,'Native runner disposed.');if(!b)return unavailable(platform,arch,(source?'Packaged native backend unavailable for ':'No native backend registered for ')+platform+'/'+arch+'. '+nativeHelp(platform));
  try{const cap=admitCapabilities(await b.probe(),platform,arch);
   if(g){
    if((cap.exec.available||cap.verify.available)&&(cap.versions?.helperSha256!==g.stamp.helper||cap.versions?.nodeSha256!==g.stamp.runtime)){commandProof.clear();return unavailable(platform,arch,'Native runtime or broker changed during preflight.');}
    cap.versions={...cap.versions,environmentIdentity:g.stamp.key};
   }
   if(!['linux','win32'].includes(platform))return cap;
   if(arch!=='x64'){ // Stage 5 does not change non-x64 admission or command discovery.
    const commands=cap.exec.available?await(legacyCommands??=measureCommands(b,cap,lifetime.signal)):commandCatalog(platform,cap.exec.reason);
    return {...cap,commands:structuredClone(commands),exec:cap.exec.available&&!commands.some(c=>c.available)?{available:false,reason:'No registered command passed its isolated control.'}:cap.exec};
   }
   // Verify requires all mandatory native checks, including protected-verify; optional
   // command controls only apply to the command catalog and actual exec dispatch.
   const result=await commandProof.capabilities(cap,mode,()=>measureCommands(b,cap,lifetime.signal));
   if(g&&await windows!.select()!==g){commandProof.clear();return unavailable(platform,arch,'Native environment changed during preflight.');}
   if(!g&&platform==='linux'&&arch==='x64'&&mode==='catalog'&&(result.exec.available||result.verify.available)){
    const now=admitCapabilities(await b.probe(),platform,arch);
    if(!cap.versions?.environmentIdentity||now.versions?.environmentIdentity!==cap.versions.environmentIdentity||now.exec.available!==cap.exec.available||now.verify.available!==cap.verify.available){
     commandProof.clear();return unavailable(platform,arch,'Linux runtime or policy changed during command controls.');}
   }
   return result;
  }catch{commandProof.clear();return unavailable(platform,arch,'Native probe failed. '+nativeHelp(platform));}
 };
 const probe=async(purpose:'catalog'|'verify'='catalog')=>{
  const start=performance.now();const c=await inspect(purpose);
  if(nativeTiming.hasSubscribers)nativeTiming.publish({event:'probe',purpose,durationMs:performance.now()-start,exec:c.exec.available,verify:c.verify.available});
  return c;
 };
 const dispatch=async(method:'exec'|'verify',req:NativeExecRequest|NativeVerifyRequest):Promise<NativeResult>=>{
  if(closed)return fail('refused','RUNNER_DISPOSED','Native runner is disposed.');
  if(!validRequest(req,method))return fail('refused',method==='verify'&&Array.isArray((req as NativeVerifyRequest)?.tests)&&(req as NativeVerifyRequest).tests.length===0?'NO_VERIFIED_TESTS':'INVALID_NATIVE_REQUEST','Invalid immutable native request or no protected test files.');
  if(method==='exec'&&['linux','win32'].includes(platform)){try{parseCommand((req as NativeExecRequest).argv,platform);}catch(e){return fail('refused',errorCode(e),e instanceof Error?e.message:'Unsupported native argv.');}}
  const request=method==='exec'?{...req,argv:[...(req as NativeExecRequest).argv]}:{...req,tests:[...(req as NativeVerifyRequest).tests]};
  const deadline=AbortSignal.timeout(req.timeoutMs),signal=AbortSignal.any([lifetime.signal,deadline,...(req.signal?[req.signal]:[])]);
  const stopped=()=>stopKind(signal,deadline)==='timeout'?fail('timeout','TIMEOUT','Native operation timed out before launch.'):fail('cancelled','CANCELLED','Native operation cancelled before launch.');
  if(signal.aborted)return stopped();const caps=await probe(method==='verify'?'verify':'catalog');if(signal.aborted)return stopped();if(!caps[method].available)return fail('refused','SANDBOX_UNAVAILABLE',caps[method].reason??'Required isolation not available.');
  if(method==='exec'&&['linux','win32'].includes(platform)){
   try{(request as NativeExecRequest).argv=commandFor((request as NativeExecRequest).argv,caps).argv;}
   catch(e){return fail('refused',errorCode(e),e instanceof Error?e.message:'Command not available.');}}
  const {b,g}=await sourceFor();if(signal.aborted)return stopped();if(!b||g&&caps.versions?.environmentIdentity!==g.stamp.key)return fail('refused','SANDBOX_UNAVAILABLE','Native backend unavailable or current environment differs from admitted generation.');
  // Give the child boundary a typed timeout even if the owning session used its
  // legacy 'deadline' reason. It must still independently confirm teardown.
  const physical=new AbortController();const relay=()=>{const cause=stopKind(signal,deadline);physical.abort(cause==='timeout'?new DOMException('Native deadline elapsed.','TimeoutError'):signal.reason);};
  signal.addEventListener('abort',relay,{once:true});
  try{
   if(signal.aborted)return stopped();
   const result=method==='exec'?await b.exec({...request,signal:physical.signal} as NativeExecRequest):await b.verify({...request,signal:physical.signal} as NativeVerifyRequest);
   return terminalNativeResult(result,method,method==='verify'?(request as NativeVerifyRequest).tests.length:undefined,signal,deadline);
  }catch{return fail('unknown','NATIVE_OUTCOME_UNKNOWN','Native operation did not return a trusted terminal receipt.');}
  finally{signal.removeEventListener('abort',relay);}

 };
 return {probe:purpose=>track(probe(purpose)),exec:r=>track(dispatch('exec',r)),verify:r=>track(dispatch('verify',r)),dispose(){
  if(closePromise)return closePromise;closed=true;commandProof.clear();closePromise=Promise.resolve().then(async()=>{const b=loadPromise?await loadPromise:null;const drain=Promise.allSettled([...active]);try{await Promise.all([b?.dispose(),windows?.close()]);}finally{await drain;}});lifetime.abort('dispose');return closePromise;
 }};
}

/** Each terminal owns one lazy pool, not a process-global permission cache. */
export function createNativeRunnerPool(){return createRunnerPool(createNativeRunner);}
