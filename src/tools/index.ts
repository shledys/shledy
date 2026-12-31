import {localMkdtemp} from "../workspace/local-temp.js";
import {join} from 'node:path';
import {rm,lstat,realpath} from 'node:fs/promises';
import {DatabaseSync} from 'node:sqlite';
import type {EditOperation,EditPlan,Evidence,JsonObject,ProjectVerificationCapability,NativeRunner,NativeResult,RunnerCapabilities,ToolCall,ToolDefinition,ToolResult,ToolsPort,Workspace} from '../contracts/index.js';
import {checkedPath,checkedRoot,decodeBytes,digest,ensureWritable,canChange,errorCode,listAllowedTextFiles,MAX_FILE,readAllowedText,reject,validateRelative} from '../workspace/policy.js';
import {assertNewPath,createWorkspace,copyTree,loadJson,openWorkspace,optionalBytes,putTreeFile,saveJson,workspaceDiff,workspaceMeta} from '../workspace/files.js';
import {applyPlan,createPlan,executeEdit,fail,opName,receiptPath,result,type Receipt} from './edit.js';
import {createNativeRunner,NATIVE_PROTOCOL_VERSION} from './runners/index.js';
import {explicitTestFiles} from './runners/verify.js';
import {inspectVerification,verificationSnapshot,verifyProject} from './verification/index.js';
import {availableCommands,commandCatalog,commandFor,describeCommands,parseCommand,validateArgv} from './commands/index.js';
import {sqlitePath} from '../workspace/sqlite-path.js';
import {efficientFileSchemas,efficientRead,efficientSearch} from './efficient-files.js';
import {stage15FileSchemas,stage15BatchSearch} from './stage15-files.js';
import {stage16FileSchemas} from './stage16-files.js';
import {ProjectMap} from '../index/project-map.js';
import {stage16Lookup,stage16MissingRead} from './stage16-discovery.js';
import type {CachePolicy} from '../contracts/index.js';
import {focusedEditAdvice} from './focused-files.js';
import {policyFeatures} from '../contracts/cache-policy.js';
const rangeTools=(p:CachePolicy|undefined)=>policyFeatures(p).rangeTools;
export type LocalToolsOptions={
 /** Host-owned, isolated lease from a process-local runner pool. */
 nativeRunner?:NativeRunner;
 /** HOST ONLY: explicit, fixed, declarative offline demo oracle. Must not execute repository code. No configuration from model or working directory. */
 demoVerifier?:{id:string;verify:(workspace:Workspace,signal?:AbortSignal)=>Promise<{exitCode:number;output:string}>};
 /** Test-only seam for a deterministic crash after a physical file write. */
 syntaxCheck?:import('./edit.js').SyntaxCheck;
 testAfterWrite?:(index:number,workspace:Workspace)=>void|Promise<void>;
 /** 0.4.1: enable read({path, symbol, context?}) and also:["path#symbol"]. Default false at LocalTools level for backward compatibility. */
 compactRead?:boolean;
 /** Legacy 0.3.3 alias for compactRead. Explicit compactRead wins; accepted so 0.3.3 callers keep working. */
 compactRead033?:boolean;
 /** 0.4.1: stage20 open-large-file outline/120-line cap. Default true; false disables only that cap/outline while keeping explicit ranges, forceFull and safety bounds. */
 wideReadCap?:boolean;
 /** Trusted host lookup for a single implicit first page. Never accepts paths from the index. */
 literalChoices?:boolean;
 takeFocus?:(path:string)=>{line:number;symbol:string}|undefined;
};
const MAX_READ=32*1024,MAX_LINES=200,MAX_SEARCH=200;
const S={type:'string'},I={type:'integer'};
function schema(properties:JsonObject,required:string[]=[]):JsonObject{return{type:'object',properties,required,additionalProperties:false};}
const definitions:ToolDefinition[]=[
 {name:'exec',description:'No isolated commands are confirmed available.',parameters:schema({argv:{type:'array',items:S,minItems:1,maxItems:128},timeoutMs:{type:'integer',minimum:1,maximum:60000}},['argv'])},
 {name:'read',description:'Read 1-based inclusive project lines. revision is SHA-256 of original bytes; incomplete output does not prove absence.',parameters:schema({path:S,startLine:I,endLine:I,forceFull:{type:'boolean',description:'Explicit reread; do not deduplicate by context visibility.'}},['path'])},
 {name:'search',description:'Literal case-sensitive single-line search, optional path (file or directory). A partial result cannot establish absence.',parameters:schema({query:S,path:S,limit:I},['query'])},
 {name:'edit',description:'Prepare and apply unique, revision-checked exact replacements. Create with revision:null and oldText:null. A batch preflights every file; check per-file outcomes on partial failures.',parameters:schema({operations:{type:'array',minItems:1,maxItems:32,items:schema({path:S,revision:{type:['string','null']},oldText:{type:['string','null']},newText:S},['path','revision','oldText','newText'])}},['operations'])},
 {name:'verify',description:'Run the configured native project tests (diagnostic) or the independent protected case oracle for this snapshot. No model-supplied verifier command; no host fallback.',parameters:schema({})},
];
function keys(args:JsonObject,allowed:string[]){if(!args||typeof args!=='object'||Array.isArray(args)||Object.keys(args).some(k=>!allowed.includes(k)))reject('INVALID_ARGUMENT','Unexpected tool arguments.');}
function integer(x:unknown,d:number,min:number,max:number){if(x===undefined)return d;if(typeof x!=='number'||!Number.isSafeInteger(x)||x<min||x>max)reject('INVALID_ARGUMENT','Integer outside allowed range.');return x;}
function sourceLines(text:string){if(!text)return [];const lines=text.split('\n');if(text.endsWith('\n'))lines.pop();return lines;}
function clipUtf8(s:string,limit:number){if(limit<=4)return '';const b=Buffer.from(s);if(b.length<=limit)return s;let i=limit-3;while(i>0&&(b[i]!&192)===128)i--;return b.subarray(0,i).toString('utf8')+'…';}
function range(p:string,rev:string,start:number,end:number):Evidence{return{path:p,revision:rev,startLine:start,endLine:end,complete:true};}
async function readTool(call:ToolCall,w:Workspace):Promise<ToolResult>{
 keys(call.args,['path','startLine','endLine','forceFull']);if(call.args.forceFull!==undefined&&typeof call.args.forceFull!=='boolean')reject('INVALID_ARGUMENT','forceFull must be boolean.');const path=validateRelative(call.args.path);const {text,revision}=await readAllowedText(w.root,path);
 const lines=sourceLines(text);const start=integer(call.args.startLine,1,1,10_000_000),end=integer(call.args.endLine,Math.max(start,lines.length),start,10_000_000);
 const intended=Math.min(lines.length,end);let actual=start-1,partial=false,chars=0;const encoded:string[]=[];
 for(let n=start;n<=intended;n++){const line=n+': '+lines[n-1];const size=Buffer.byteLength(line)+1;if(n-start>=MAX_LINES){partial=true;break;}
  if(chars+size>MAX_READ){if(n===start)encoded.push(clipUtf8(line,MAX_READ-96)+' [line truncated]');partial=true;break;}
  encoded.push(line);chars+=size;actual=n;}
 const out=path+' @'+revision+(actual>=start?' lines '+start+'-'+actual:' (no complete lines)')+' / '+lines.length+'\n'+encoded.join('\n')+(partial?'\n[partial; request a narrower range]':'');
 return{callId:call.callId,status:'ok',complete:!partial,output:out,revisions:{[path]:revision},evidence:actual>=start?[range(path,revision,start,actual)]:[],data:{path,revision,startLine:actual>=start?start:null,endLine:actual>=start?actual:null,totalLines:lines.length}};
}
async function searchTool(call:ToolCall,w:Workspace,signal?:AbortSignal):Promise<ToolResult>{
 keys(call.args,['query','path','limit']);const q=call.args.query;if(typeof q!=='string'||!q||q.length>2048||/[\r\n\0]/.test(q))reject('INVALID_ARGUMENT','Query must be a nonempty, single-line literal.');
 const limit=integer(call.args.limit,40,1,MAX_SEARCH);let filter:string|undefined;
 if(call.args.path!==undefined){filter=validateRelative(call.args.path);const root=await checkedRoot(w.root);let abs=root;for(const c of filter.split('/')){abs=join(abs,c);const st=await lstat(abs);if(st.isSymbolicLink()||(await realpath(abs))!==abs)reject('PATH_DENIED','Search path may not traverse a link or junction.');}}
 const meta=await workspaceMeta(w);const listed=await listAllowedTextFiles(w.root);let partial=listed.partial||meta.partial;const evidence:Evidence[]=[],hits:string[]=[],revisions:Record<string,string>=Object.create(null);let bytes=0,count=0,inspected=0;
 outer:for(const p of listed.paths){signal?.throwIfAborted();if(filter&&p!==filter&&!p.startsWith(filter+'/'))continue;let text:string,revision:string;
  try{({text,revision}=await readAllowedText(w.root,p));}catch{partial=true;continue;}inspected++;
  const ls=sourceLines(text);for(let i=0;i<ls.length;i++){const line=ls[i]!;if(!line.includes(q))continue;if(count>=limit||bytes>=MAX_READ-128){partial=true;break outer;}
   const head=p+' @'+revision+' L'+(i+1)+': ',value=head+line;const size=Buffer.byteLength(value)+1;
   if(bytes+size>MAX_READ){if(!hits.length)hits.push(clipUtf8(value,MAX_READ-128)+' [line truncated]');partial=true;break outer;}
   hits.push(value);count++;bytes+=size;revisions[p]=revision;evidence.push(range(p,revision,i+1,i+1));
  }}
 return{callId:call.callId,status:'ok',output:(hits.join('\n')||'No matching lines in the inspected portion.')+(partial?'\n[partial search; additional matches may exist]':''),complete:!partial,evidence,revisions,data:{matchedLinesReturned:count,filesInspected:inspected}};
}
const queues=new Map<string,Promise<void>>();
/** SQLite's OS write lock is released automatically on process death. The mutation journal itself is file-based. */
async function locked<T>(w:Workspace,fn:()=>Promise<T>):Promise<T>{
 await workspaceMeta(w);const prev=queues.get(w.stateDir)??Promise.resolve();let release!:()=>void;const gate=new Promise<void>(ok=>{release=ok});const turn=prev.then(()=>gate);queues.set(w.stateDir,turn);await prev;
 let db:DatabaseSync|undefined;
 try{db=new DatabaseSync(sqlitePath(join(w.stateDir,'workspace-lock.sqlite')),{timeout:150});try{db.exec('BEGIN IMMEDIATE');}catch{reject('WORKSPACE_BUSY','Another owner is changing this workspace.');}try{const answer=await fn();db.exec('COMMIT');return answer;}catch(e){try{db.exec('ROLLBACK');}catch{/* connection close unlocks */}throw e;}}
 finally{db?.close();release();if(queues.get(w.stateDir)===turn)queues.delete(w.stateDir);}
}
async function safeSeed(w:Workspace,strict:boolean):Promise<string>{
 const temp=await localMkdtemp(join(w.stateDir,'process-'));try{const copied=await copyTree(w.root,temp);if(copied.partial||strict&&(await workspaceMeta(w)).partial)reject('PARTIAL_TREE','A complete allowed-text snapshot is required before running commands.');return temp;}catch(e){await rm(temp,{recursive:true,force:true});throw e;}
}
async function protectedInputs(w:Workspace,seed:string){const base=join(w.stateDir,'base'),a=await listAllowedTextFiles(base),b=await listAllowedTextFiles(seed);if(a.partial||b.partial)reject('PARTIAL_TREE','Verification baseline is incomplete.');
 for(const p of new Set([...a.paths,...b.paths]))if(!canChange(p)){const before=await optionalBytes(base,p),now=await optionalBytes(seed,p);if(!before||!now||!before.equals(now))reject('VERIFIER_MODIFIED','A protected test or manifest differs from the trusted baseline.');}
 return explicitTestFiles(a.paths);}
const nativeToolStatus=(r:NativeResult):ToolResult['status']=>r.kind==='completed'?(r.exitCode===0&&!r.code?'ok':'error'):r.kind==='refused'?'rejected':r.kind==='unknown'||r.kind==='protocol_error'?'unknown':'error';
/** The shared host oracle calls native exec in addition to the native test diagnostic. */
export function protectedVerificationCapabilities(native:RunnerCapabilities):RunnerCapabilities{
 if(native.verify.available&&(!native.exec.available||native.commands!==undefined&&!availableCommands(native).some(c=>c.id==='node')))return {...native,verify:{available:false,reason:'Independent protected cases require native exec using a confirmed Node file entry point: '+(native.exec.reason??'unavailable')}};return native;
}
export class LocalTools implements ToolsPort{
 private readonly projectMap=new ProjectMap();
 private readonly ordered=new Map<string,Promise<void>>();
 private readonly options:Readonly<LocalToolsOptions>;private readonly compactRead:boolean;private readonly wideReadCap:boolean;private readonly runner:NativeRunner|null;private readonly closingSignal=new AbortController();private readonly jobs=new Set<Promise<ToolResult>>();private closing?:Promise<void>;
 close():Promise<void>{if(this.closing)return this.closing;this.closingSignal.abort('dispose');return this.closing=(async()=>{try{await this.runner?.dispose();}finally{await Promise.allSettled([...this.jobs]);this.projectMap.clear();}})();}
 constructor(options:LocalToolsOptions={}){
  const fixture=options.demoVerifier;if(fixture&&options.nativeRunner)throw Error("Demo fixture and native runner cannot be combined");
  if(fixture&&(!/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,95}$/.test(fixture.id)||typeof fixture.verify!=='function'))throw Error('Invalid explicit demo verifier.');
  // Bind the product mode once; later mutation of the host's constructor object must never turn
  // a deterministic fixture into a runner that can launch processes. No native instance exists in demo.
  this.options=Object.freeze({...options,demoVerifier:fixture?Object.freeze({id:fixture.id,verify:fixture.verify.bind(fixture)}):undefined});
  // 0.4.1 contract: explicit compactRead wins over legacy compactRead033; LocalTools defaults
  // to compact read OFF for backward compatibility (the engine passes effective flags).
  this.compactRead=options.compactRead!==undefined?Boolean(options.compactRead):Boolean(options.compactRead033);
  this.wideReadCap=options.wideReadCap!==false;
  this.runner=fixture?null:(options.nativeRunner??createNativeRunner());
 }
 createWorkspace=createWorkspace;openWorkspace=openWorkspace;
 async capabilities():Promise<RunnerCapabilities>{
  if(!this.runner){
   const checks:NonNullable<RunnerCapabilities['checks']>=['isolation','filesystem','network','environment','process-tree','limits','positive-exec','protected-verify'].map(id=>({id,status:'not_run'}));
   return {backend:'explicit-offline-fixture',mode:'explicit-offline-fixture',platform:process.platform,arch:process.arch,protocolVersion:NATIVE_PROTOCOL_VERSION,versions:{node:process.version},checks,commands:commandCatalog(process.platform,'Fixture mode never launches a native command.'),
    exec:{available:false,reason:'Offline fixture only.'},nativeVerify:{available:false,reason:'Native verification was not probed in fixture mode.'},
    verify:this.closingSignal.signal.aborted?{available:false,reason:'Fixture disposed.'}:{available:true,reason:'Fixed, explicitly selected offline fixture only (not native execution).'}};
  }
  const caps=await this.runner.probe();return {...caps,nativeVerify:{...caps.verify}};
 }
 /** Read-only admission. Never executes a repository file or starts a provider. The full
  * runner repeats these checks and compares a fresh snapshot after the actual verification. */
 async preflightVerification(w:Workspace,signal?:AbortSignal):Promise<ProjectVerificationCapability>{
  const no=(code:string)=>({available:false,reason:code});
  if(this.closingSignal.signal.aborted||signal?.aborted)return no('CANCELLED');
  if(this.options.demoVerifier)return{available:true,reason:'Explicit, fixed offline demo fixture only.'};
  try{return await locked(w,async()=>{const seed=await safeSeed(w,true);
   try{const plan=await inspectVerification({base:join(w.stateDir,'base'),seed,sourceRoot:w.sourceRoot,ownerTestEntries:w.ownerTestEntries,signal});
    return {available:plan.available,mode:plan.mode,selection:plan.selection,ambiguous:plan.ambiguous,testFiles:plan.tests.length,...(plan.reason?{reason:plan.reason}:{})};
   }finally{await rm(seed,{recursive:true,force:true});}
  });}catch(e){const c=errorCode(e);return no(/^[A-Z0-9_]{1,64}$/.test(c)?c:'PROJECT_VERIFICATION_UNAVAILABLE');}
 }
 async verificationSnapshot(w:Workspace,signal?:AbortSignal){return locked(w,()=>verificationSnapshot(w.root,signal));}
 async diff(w:Workspace){return locked(w,()=>workspaceDiff(w));}
 definitions(profile:'lean'|'edit',caps?:RunnerCapabilities,policy?:CachePolicy,stage14Tools=false,stage15Tools=false,stage16Tools=false,stage20Tools=false):ToolDefinition[]{
  const defs=structuredClone(profile==='lean'?definitions.filter(x=>x.name==='exec'||x.name==='verify'):definitions);
  const d=defs.find(x=>x.name==='exec');if(d){d.description=describeCommands(caps);
   const arg=(d.parameters.properties as JsonObject).argv as JsonObject;arg.description='Allowed argv prefixes: '+(availableCommands(caps).map(c=>c.argvPrefix.join(' ')).join('; ')||'none')+'. See exec description for arguments.';}
  const chosen=rangeTools(policy)?efficientFileSchemas(defs,policyFeatures(policy).directed,policyFeatures(policy).targeted,(stage14Tools||stage15Tools)&&policy==='resolved'):defs;
  const composite=(stage15Tools||stage16Tools)&&policy==='resolved'?stage15FileSchemas(chosen):chosen;
  return (stage16Tools||stage20Tools)&&policy==='resolved'?stage16FileSchemas(composite):composite;
 }
 async planEdit(ops:EditOperation[],w:Workspace){return locked(w,()=>createPlan(ops,w));}
 async applyEdit(plan:EditPlan,w:Workspace,id:string):Promise<ToolResult>{try{return await locked(w,()=>applyPlan(plan,w,id,this.options.testAfterWrite));}catch(e){return{...fail(id,e),operationId:id};}}
 execute(call:ToolCall,w:Workspace,signal?:AbortSignal,policy?:CachePolicy,stage14Tools=false,stage15Tools=false,stage16Tools=false,stage20Tools=false):Promise<ToolResult>{
  if(this.closingSignal.signal.aborted)return Promise.resolve(result(call.callId,'rejected','Tools disposed.','RUNNER_DISPOSED'));
  const control=signal?AbortSignal.any([signal,this.closingSignal.signal]):this.closingSignal.signal;
  // Preserve the call order even for concurrent embedders: no prefetched read
  // crosses a mutation. Independent paths inside a single bounded read can run together.
  let job:Promise<ToolResult>;
  if(rangeTools(policy)){const pinned=structuredClone(call),workspace=structuredClone(w),key=workspace.stateDir,prev=this.ordered.get(key)??Promise.resolve();
   job=prev.then(()=>this.runTool(pinned,workspace,control,policy,stage14Tools,stage15Tools,stage16Tools,stage20Tools));const tail=job.then(()=>{},()=>{});this.ordered.set(key,tail);
   void tail.then(()=>{if(this.ordered.get(key)===tail)this.ordered.delete(key);});
  }else job=this.runTool(call,w,control,policy,stage14Tools,stage15Tools,stage16Tools,stage20Tools);this.jobs.add(job);void job.then(()=>this.jobs.delete(job),()=>this.jobs.delete(job));return job;
 }
 private async runTool(call:ToolCall,w:Workspace,signal?:AbortSignal,policy?:CachePolicy,stage14Tools=false,stage15Tools=false,stage16Tools=false,stage20Tools=false):Promise<ToolResult>{
  try{await workspaceMeta(w);if(signal?.aborted)return{...result(call.callId,'rejected','Cancelled before dispatch.','CANCELLED'),operationId:call.operationId};
   let res:ToolResult;
   switch(call.name){
    case 'read':res=rangeTools(policy)?await locked(w,()=>efficientRead(call,w,signal,policyFeatures(policy).directed,policyFeatures(policy).targeted,(stage14Tools||stage15Tools||stage16Tools||stage20Tools)&&policy==='resolved',(stage15Tools||stage16Tools||stage20Tools)&&policy==='resolved',stage20Tools&&policy==='resolved',this.compactRead,this.wideReadCap,this.options.takeFocus)):await readTool(call,w);break;
    case 'search':
     if(stage20Tools&&stage16Tools&&policy==='resolved'&&Object.hasOwn(call.args,'map')){
      res=await locked(w,()=>this.projectMap.lookup(w,call,signal));
      break;
     }
     res=stage16Tools&&policy==='resolved'?await locked(w,()=>stage16Lookup(call,w,signal,stage20Tools,this.options.literalChoices)):stage15Tools&&policy==='resolved'&&call.args.also!==undefined?await locked(w,()=>stage15BatchSearch(call,w,signal)):rangeTools(policy)?await locked(w,()=>efficientSearch(call,w,signal,policyFeatures(policy).focused,policyFeatures(policy).directed,policyFeatures(policy).targeted,(stage14Tools||stage15Tools)&&policy==='resolved',undefined,stage20Tools)):await searchTool(call,w,signal);break;
    case 'edit':keys(call.args,['operations']);res=await locked(w,()=>executeEdit(call.args.operations,w,call.operationId??'',this.options.testAfterWrite,signal,policyFeatures(policy).resolved,stage20Tools,stage20Tools?call.boundStarts:undefined,this.options.syntaxCheck));break;
    case 'verify':keys(call.args,[]);res=await locked(w,()=>this.verify(call,w,signal));break;
    case 'exec':res=await locked(w,()=>this.exec(call,w,signal));break;
    default:return result(call.callId,'rejected','Unknown local tool.','UNKNOWN_TOOL');
   }
   if((stage16Tools||stage20Tools)&&policy==='resolved'&&call.name==='read')res=await stage16MissingRead(w,call,res);
   if(policyFeatures(policy).focused&&call.name==='edit')res=focusedEditAdvice(res);
   return{...res,callId:call.callId,...(call.operationId?{operationId:call.operationId}:{})};
  }catch(e){const rejected=fail(call.callId,e);return{...(policyFeatures(policy).focused&&call.name==='edit'?focusedEditAdvice(rejected):rejected),...(call.operationId?{operationId:call.operationId}:{})};}
 }
 private async verify(call:ToolCall,w:Workspace,signal?:AbortSignal):Promise<ToolResult>{
  const fixture=this.options.demoVerifier,runner=this.runner;
  const seed=await safeSeed(w,true);
  try{
   if(fixture){await protectedInputs(w,seed);signal?.throwIfAborted();const r=await fixture.verify({...w,root:seed},signal);const ok=Number.isInteger(r.exitCode)&&r.exitCode===0&&!signal?.aborted;const text=clipUtf8(r.output,384*1024);
    return{callId:call.callId,status:ok?'ok':'error',output:text,complete:text===r.output,exitCode:signal?.aborted?null:r.exitCode,data:{verifierId:fixture.id,source:'explicit-offline-fixture',...(signal?.aborted?{code:'CANCELLED'}:{})}};
   }
   if(!runner)return{...result(call.callId,'rejected','Native verification was not probed in fixture mode.','DEMO_NATIVE_DISABLED'),exitCode:null};
   const base=join(w.stateDir,'base'),plan=await inspectVerification({base,seed,sourceRoot:w.sourceRoot,ownerTestEntries:w.ownerTestEntries,signal});
   if(!plan.available){const hint=plan.reason==='AMBIGUOUS_TEST_ENTRYPOINTS'?'Owner must choose relative paths with --test-entry: '+plan.ambiguous.slice(0,16).join(', '):plan.reason??'No protected project tests are available.';return{...result(call.callId,'rejected',hint,plan.reason??'NO_VERIFIED_TESTS'),exitCode:null,data:{code:plan.reason??'NO_VERIFIED_TESTS',selection:plan.selection,ambiguous:plan.ambiguous,verificationLevel:'unverified',snapshotHash:plan.snapshotHash}};}
   const c=await runner.probe(plan.mode==='strict'?'catalog':'verify'),cap=plan.mode==='strict'?protectedVerificationCapabilities(c).verify:c.verify;
   if(!cap.available)return{...result(call.callId,'rejected',cap.reason??'Native verification unavailable.','SANDBOX_UNAVAILABLE'),exitCode:null};
   if(plan.mode==='none'&&!plan.addedTests.length)return{...result(call.callId,'rejected',plan.reason??'No project tests.',plan.reason??'NO_PROJECT_TESTS'),exitCode:null,data:{code:plan.reason??'NO_PROJECT_TESTS',verificationLevel:'unverified',snapshotHash:plan.snapshotHash}};
   const r=await verifyProject(runner,{base,seed,sourceRoot:w.sourceRoot,ownerTestEntries:w.ownerTestEntries,timeoutMs:60_000,signal});
   if(r.verificationLevel!=='unverified'){let stable=false;try{stable=!signal?.aborted&&await verificationSnapshot(w.root,signal)===r.snapshotHash;}catch{}
    if(!stable)return{...result(call.callId,'error','The working snapshot changed during native verification.','VERIFICATION_STALE'),complete:false,exitCode:null,data:{code:'VERIFICATION_STALE',verificationLevel:'unverified'}};}
   return{callId:call.callId,status:r.kind==='unknown'||r.kind==='protocol_error'?'error':nativeToolStatus(r),complete:r.complete,exitCode:r.exitCode,output:r.output,data:{runnerOutcome:r.kind,selection:r.selection,verifierId:r.verifierId,source:r.source,verificationLevel:r.verificationLevel,snapshotHash:r.snapshotHash,oracleCases:r.oracleCases,projectTestsPassed:r.projectTestsPassed,...(r.addedTestDiagnostics?{addedTestDiagnostics:JSON.parse(JSON.stringify(r.addedTestDiagnostics)) as JsonObject}:{}),...(r.testsRun!==undefined?{testsRun:r.testsRun}:{}),...(r.testFiles!==undefined?{testFiles:r.testFiles}:{}),...(r.passed!==undefined?{passed:r.passed}:{}),...(r.failed!==undefined?{failed:r.failed}:{}),...(r.skipped!==undefined?{skipped:r.skipped}:{}),...(r.harnessFailed!==undefined?{harnessFailed:r.harnessFailed}:{}),...(r.code?{code:r.code}:{})}};
  }finally{await rm(seed,{recursive:true,force:true});}
 }
 private async exec(call:ToolCall,w:Workspace,signal?:AbortSignal):Promise<ToolResult>{
  keys(call.args,['argv','timeoutMs']);const args=validateArgv(call.args.argv),timeout=integer(call.args.timeoutMs,15_000,1,60_000),id=call.operationId??'';opName(id);
  const request=digest(JSON.stringify([args,timeout]));const file=receiptPath(w,id);
  const old=await loadJson<Receipt>(file);if(old){if(old.kind!=='exec'||old.request!==request)return result(id,'rejected','Operation ID is already bound.','OPERATION_ID_REUSE');if(!old.result)return {...result(id,'unknown','Command dispatch was recorded without a receipt. It was NOT run again.','EXEC_OUTCOME_UNKNOWN'),complete:false};
   if(old.result.revisions){for(const [p,rev] of Object.entries(old.result.revisions)){const b=await optionalBytes(w.root,p).catch(()=>null);if(!b||digest(b)!==rev)return{...result(id,'unknown','The earlier command receipt is valid, but current file revisions differ. No command was re-run.','REPLAY_DIVERGED'),complete:false};}}
   return old.result;}
  // An old durable receipt can be inspected; no new process or native probe is permitted in fixture mode.
  const runner=this.runner;if(!runner){const denied={...result(id,'rejected','Offline fixture only; exec is disabled.','DEMO_EXEC_DISABLED'),exitCode:null};await saveJson(file,{v:1,kind:'exec',request,started:[],result:denied} satisfies Receipt);return denied;}
  const deny=async(e:unknown)=>{const code=errorCode(e),r={...result(id,'rejected',e instanceof Error?e.message:'Unsupported command; do not retry.',code),exitCode:null};await saveJson(file,{v:1,kind:'exec',request,started:[],result:r} satisfies Receipt);return r;};
  if(['linux','win32'].includes(process.platform))try{parseCommand(args,process.platform);}catch(e){return deny(e);}
  const caps=await runner.probe(),cap=caps.exec;if(!cap.available){const r={...result(id,'rejected',cap.reason??'Native execution unavailable.','SANDBOX_UNAVAILABLE'),exitCode:null};await saveJson(file,{v:1,kind:'exec',request,started:[],result:r} satisfies Receipt);return r;}
  if(['linux','win32'].includes(process.platform))try{commandFor(args,caps);}catch(e){return deny(e);}
  const seed=await safeSeed(w,false);const journal:Receipt={v:1,kind:'exec',request,started:[]};
  try{await saveJson(file,journal);
   const r=await runner.exec({seed,argv:args,timeoutMs:timeout,signal});
   let res:ToolResult={callId:id,status:nativeToolStatus(r),exitCode:r.exitCode,output:r.output,complete:r.complete,data:{runnerOutcome:r.kind,...(r.code?{code:r.code}:{})}};
   if(r.kind==='completed'&&!r.code&&r.exitCode===0&&r.changes.length){
    const pending:{path:string;base:string|null;bytes:Buffer}[]=[],seen=new Set<string>();let total=0;
    try{
     for(const c of r.changes){if(!c||typeof c!=='object'||typeof c.path!=='string'||(c.base!==null&&(typeof c.base!=='string'||!/^[a-f0-9]{64}$/.test(c.base)))||typeof c.bytes!=='string'||c.bytes.length>Math.ceil(MAX_FILE/3)*4||seen.has(c.path))reject('UNSUPPORTED_CHANGE','Only regular, unique changed/created UTF-8 files can be imported (no deletions).');
      ensureWritable(c.path);seen.add(c.path);const bytes=Buffer.from(c.bytes,'base64');if(bytes.length>MAX_FILE||bytes.toString('base64')!==c.bytes||(total+=bytes.length)>4*MAX_FILE)reject('EDIT_LIMIT','Invalid command change frame.');decodeBytes(bytes);
      const original=await optionalBytes(seed,c.path),current=await optionalBytes(w.root,c.path);if((original===null?null:digest(original))!==c.base||(current===null?null:digest(current))!==c.base)reject('STALE','Command snapshot changed before import.');
      if(c.base===null)await assertNewPath(w,c.path);pending.push({path:c.path,base:c.base,bytes});
     }
     const revisions:Record<string,string>=Object.create(null);for(const f of pending){signal?.throwIfAborted();journal.started.push(f.path);await saveJson(file,journal);await putTreeFile(w.root,f.path,f.bytes,f.base);revisions[f.path]=digest(f.bytes);}
     res={...res,revisions,data:{runnerOutcome:r.kind,importedFiles:pending.length}};
    }catch(e){const rows:{path:string;state:string;observed:string|null}[]=[];for(const p of pending){try{const b=await optionalBytes(w.root,p.path),actual=b===null?null:digest(b);rows.push({path:p.path,state:actual===digest(p.bytes)&&journal.started.includes(p.path)?'applied':actual===p.base?'untouched':'diverged',observed:actual});}catch{rows.push({path:p.path,state:'unreadable',observed:null});}}
     const uncertain=journal.started.length>0;res={...res,status:uncertain?'unknown':'rejected',complete:false,output:res.output+'\nCommand changes could not all be imported.',data:{code:uncertain?'PARTIAL':errorCode(e),files:rows}};}
   }
   journal.result=res;await saveJson(file,journal);return res;
  }finally{await rm(seed,{recursive:true,force:true});}
 }
}
/** Legacy facade for embedders, now selected by the actual OS. */
export async function sandboxAvailability(){const r=createNativeRunner();try{const c=await r.probe();return{available:c.exec.available,reason:c.exec.reason??c.backend};}finally{await r.dispose();}}
