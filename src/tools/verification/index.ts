import {lstat} from 'node:fs/promises';
import type {NativeResult,NativeRunner,VerificationLevel} from '../../contracts/index.js';
import {checkedPath,canChange,canCreateDiagnosticTest,readAllowedText,listAllowedTextFiles,checkedRoot,digest,errorCode} from '../../workspace/policy.js';
import {projectTestRole,planTestEntries,valueImports,type TestRole,ORACLE_MANIFEST,parseHostOracle,verifyWithHostOracle} from '../runners/verify.js';
export type Inspection={base:string;seed:string;sourceRoot?:string;signal?:AbortSignal;ownerTestEntries?:readonly string[]};
export type VerificationPlan={available:boolean;mode:'none'|'project'|'strict';reason?:string;selection:'automatic'|'owner'|'strict';tests:string[];dependencies:string[];protectedFiles:string[];ambiguous:string[];addedTests:string[];snapshotHash:string};
export type AddedTestDiagnostics={status:'passed'|'failed'|'unverified'|'not_run';files:number;passed?:number;failed?:number;skipped?:number;code?:string};
export type ProjectResult=NativeResult & {verificationLevel:VerificationLevel;snapshotHash:string;selection:VerificationPlan['selection'];source:'native-project-tests'|'native-host-oracle';verifierId:'native-project-tests-v1'|'native-host-oracle-v1';oracleCases:number;projectTestsPassed:boolean;addedTestDiagnostics?:AddedTestDiagnostics};
const order=(a:string,b:string)=>a<b?-1:a>b?1:0;
export const isProtectedVerificationInput=(p:string)=>!canChange(p)||/(?:^|\/)(?:__fixtures__|fixtures?|testdata|test-data|__snapshots__)(?:\/|$)|\.snap$/iu.test(p);
/** Measured on policy-allowed regular, single-link UTF-8 inputs, using RAW byte revisions (CRLF/BOM matter).
 * No project imports, shell, package scripts, npm config, or provider calls. */
async function revisions(root:string,signal?:AbortSignal,visit?:(p:string,body:string)=>void){signal?.throwIfAborted();const dir=await checkedRoot(root),listing=await listAllowedTextFiles(dir);if(listing.partial)throw Error('INCOMPLETE_VERIFICATION_SEED');
 const entries=new Map<string,string>();for(const p of [...listing.paths].sort(order)){signal?.throwIfAborted();const row=await readAllowedText(dir,p);entries.set(p,row.revision);visit?.(p,row.text);}return entries;}
const hash=(m:Map<string,string>)=>digest(JSON.stringify([...m])); // JSON array boundaries are unambiguous; sort is code-unit, not ambient locale.
export async function verificationSnapshot(root:string,signal?:AbortSignal):Promise<string>{return hash(await revisions(root,signal));}
/** Source is inspected for existence/type ONLY at the fixed manifest path. A manifest filtered by the workspace policy must not vanish into ordinary mode. */
async function manifestEntry(root:string):Promise<'absent'|'regular'|'invalid'>{try{const p=await checkedPath(root,ORACLE_MANIFEST,true),st=await lstat(p);return st.isFile()&&st.nlink===1&&!st.isSymbolicLink()?'regular':'invalid';}catch(e){return errorCode(e)==='ENOENT'?'absent':'invalid';}}
const policyCode=(e:unknown)=>{const s=e instanceof Error?e.message:'';return /^[A-Z][A-Z_0-9]{1,70}$/.test(s)?s:'INVALID_VERIFICATION_SEED';};
const testLimit=256;
export async function inspectVerification(req:Inspection):Promise<VerificationPlan>{
 let plan:VerificationPlan={available:false,mode:'none',selection:'automatic',tests:[],dependencies:[],protectedFiles:[],ambiguous:[],addedTests:[],snapshotHash:''};const denied=(reason:string)=>({...plan,available:false,reason});
 try{const {base,seed,sourceRoot,signal}=req;signal?.throwIfAborted();
  const origin=sourceRoot?await manifestEntry(sourceRoot):undefined,baselineEntry=await manifestEntry(base),workingEntry=await manifestEntry(seed);
  if([origin,baselineEntry,workingEntry].some(x=>x!==undefined&&x!=='absent'))plan={...plan,mode:'strict',selection:'strict'};
  if(baselineEntry==='invalid'||workingEntry==='invalid'||origin==='invalid'||origin!==undefined&&origin!==baselineEntry||workingEntry!==baselineEntry)return denied('INVALID_HOST_ORACLE');
  const roles=new Map<string,TestRole>(),imports=new Map<string,string[]>();const b=await revisions(base,signal,(p,text)=>{roles.set(p,projectTestRole(p,text));const refs=valueImports(p,text);if(refs.length)imports.set(p,refs);});
  const addedTests:string[]=[];const s=await revisions(seed,signal,(p,text)=>{if(!b.has(p)&&(canCreateDiagnosticTest(p)||projectTestRole(p,text)==='entry'))addedTests.push(p);});
  const strict=baselineEntry==='regular';
  const chosen=planTestEntries(roles,strict?undefined:req.ownerTestEntries,imports);
  // Strict mode never accepts owner exclusions: every undecidable legacy candidate must actually run.
  const tests=strict?[...new Set([...chosen.tests,...chosen.ambiguous])].sort(order):chosen.tests;
  const foreign=[...b.keys()].filter(p=>/(?:\.test|\.spec)\.(?:jsx|tsx|py|rb|go|rs|java|cs|php|sh)$|(?:^|\/)(?:test_[^/]+\.py|pytest\.ini|(?:vitest|jest|mocha)\.config\.[^/]+)$/i.test(p));
  const protectedSet=new Set([...b.keys()].filter(p=>isProtectedVerificationInput(p)||roles.get(p)!=='source'));for(const p of foreign)protectedSet.add(p);
  for(const p of tests)protectedSet.add(p);
  plan={...plan,...chosen,ambiguous:[...new Set([...chosen.ambiguous,...(strict?[]:foreign)])].sort(order),dependencies:chosen.dependencies.filter(p=>!foreign.includes(p)),mode:strict?'strict':tests.length||chosen.ambiguous.length?'project':'none',selection:strict?'strict':req.ownerTestEntries===undefined?'automatic':'owner',tests,protectedFiles:[...protectedSet].sort(order),addedTests,snapshotHash:hash(s)};
  if(tests.length>testLimit||addedTests.length>testLimit)return denied('VERIFIER_LIMIT');
  if(strict&&(!b.has(ORACLE_MANIFEST)||!s.has(ORACLE_MANIFEST)))return denied('INVALID_HOST_ORACLE');
  for(const p of protectedSet){signal?.throwIfAborted();if(s.get(p)!==b.get(p))return denied('VERIFIER_MODIFIED');}
  const permittedNew=new Set(addedTests.filter(canCreateDiagnosticTest));for(const p of s.keys())if(!b.has(p)&&isProtectedVerificationInput(p)&&!permittedNew.has(p))return denied('VERIFIER_MODIFIED');
  if(plan.mode==='strict'){
   if(addedTests.length)return denied('VERIFIER_MODIFIED'); // Stage 3 frozen strict suite includes exactly its baseline.
   const {text,revision}=await readAllowedText(seed,ORACLE_MANIFEST);if(s.get(ORACLE_MANIFEST)!==revision)return denied('VERIFIER_MODIFIED');
   let cases;try{cases=parseHostOracle(text);}catch{return denied('INVALID_HOST_ORACLE');}
   for(const c of cases){signal?.throwIfAborted();if(!b.has(c.entry)||!s.has(c.entry)||b.has(c.output)||s.has(c.output))return denied('INVALID_HOST_ORACLE');
    try{await lstat(await checkedPath(seed,c.output,true));return denied('INVALID_HOST_ORACLE');}catch(e){if(errorCode(e)!=='ENOENT')return denied('INVALID_HOST_ORACLE');}}
   if(req.ownerTestEntries!==undefined)return denied('STRICT_SELECTION_FIXED');
   if(!tests.length)return denied('NO_VERIFIED_TESTS');
  }
  if(!strict&&foreign.length&&tests.length&&req.ownerTestEntries===undefined)return denied('UNSUPPORTED_TEST_FORMAT');
  if(!strict&&chosen.ambiguous.length&&req.ownerTestEntries===undefined)return denied('AMBIGUOUS_TEST_ENTRYPOINTS');
  if(plan.mode==='none'){
   let unsupported=[...b.keys()].some(p=>/(?:\.test|\.spec)\.(?:jsx|tsx|py|rb)$|(?:^|\/)(?:test_[^/]+\.py|pytest\.ini|(?:vitest|jest|mocha)\.config\.[^/]+)$/i.test(p));
   if(b.has('package.json'))try{const pkg=JSON.parse((await readAllowedText(base,'package.json')).text);unsupported||=typeof pkg?.scripts?.test==='string'&&pkg.scripts.test.trim()!=='';}catch{/* No package scripts are executed; package syntax is left to the chosen runtime. */}
   return {...plan,available:true,reason:unsupported?'UNSUPPORTED_TEST_FORMAT':'NO_PROJECT_TESTS'};
  }
  return {...plan,available:true};
 }catch(e){return denied(req.signal?.aborted?'CANCELLED':policyCode(e));}
}
type VerifyInput=Inspection & {timeoutMs:number};
const n=(v:unknown):v is number=>Number.isSafeInteger(v)&&Number(v)>=0&&Number(v)<=1_000_000;
const validCounts=(r:NativeResult)=>n(r.passed)&&n(r.failed)&&n(r.skipped)&&n(r.testsRun)&&n(r.testFiles)&&typeof r.harnessFailed==='boolean'&&r.passed+r.failed===r.testsRun;
function stamp(p:VerificationPlan,r:NativeResult):ProjectResult{
 const strict=p.mode==='strict';const omitted=p.ambiguous.filter(x=>!p.tests.includes(x)).length;
 return {...r,output:(p.selection==='owner'?'Owner-selected Node test scope only ('+omitted+' ambiguous paths not selected). ':'')+r.output,changes:[],verificationLevel:'unverified',snapshotHash:p.snapshotHash,selection:p.selection,source:strict?'native-host-oracle':'native-project-tests',verifierId:strict?'native-host-oracle-v1':'native-project-tests-v1',oracleCases:0,projectTestsPassed:false};
}
const refusal=(p:VerificationPlan,code:string,output=code):ProjectResult=>stamp(p,{kind:'refused',exitCode:null,code,output,changes:[],complete:false});
/** Dispatch ONLY through NativeRunner. No-host-execution invariant also holds for zero tests and alternative frameworks. */
export async function verifyProject(runner:NativeRunner,req:VerifyInput):Promise<ProjectResult>{
 const started=performance.now(),remaining=()=>Math.max(0,Math.floor(req.timeoutMs-(performance.now()-started)));const plan=await inspectVerification(req);
 if(req.signal?.aborted){const expired=req.signal.reason?.name==='TimeoutError';return {...refusal(plan,expired?'TIMEOUT':'CANCELLED'),kind:expired?'timeout':'cancelled'};}
 if(!plan.available)return refusal(plan,plan.reason??'INVALID_VERIFICATION_SEED');
 if(!Number.isSafeInteger(req.timeoutMs)||req.timeoutMs<1||req.timeoutMs>120000)return refusal(plan,'INVALID_TIMEOUT');
 const tests=plan.mode==='none'?plan.addedTests:plan.tests;if(!tests.length)return refusal(plan,plan.reason??'NO_PROJECT_TESTS');
 const timer=AbortSignal.timeout(remaining()),signal=req.signal?AbortSignal.any([req.signal,timer]):timer;
 const stopped=(r?:NativeResult)=>{const deadline=!req.signal?.aborted||req.signal?.reason?.name==='TimeoutError';return {...refusal(plan,deadline?'TIMEOUT':'CANCELLED'),kind:deadline?'timeout' as const:'cancelled' as const,...(r?.windowsObservations?{windowsObservations:r.windowsObservations}:{})};};
 try{if(remaining()<1||signal.aborted)return stopped();const strict=plan.mode==='strict',q={seed:req.seed,tests:[...tests],signal,timeoutMs:remaining()};
  const r=strict?await verifyWithHostOracle(runner,q):await runner.verify(q);if(r.kind==='unknown'||r.kind==='protocol_error')return stamp(plan,r);if(signal.aborted)return stopped(r);
  const current=await inspectVerification({...req,signal});if(signal.aborted)return stopped(r);if(!current.available||current.snapshotHash!==plan.snapshotHash||current.mode!==plan.mode)return refusal(plan,'VERIFICATION_STALE');
  if(r.changes.length)return refusal(plan,'UNEXPECTED_VERIFY_WRITES');
  const out=stamp(plan,r);if(validCounts(r)&&Number(r.testFiles)>tests.length)return refusal(plan,'INVALID_VERIFICATION_COUNTS');
  if(strict&&'projectTestsPassed' in r&&r.projectTestsPassed===true)out.projectTestsPassed=true;
  if(plan.mode==='none')return {...out,code:'MODEL_TESTS_DIAGNOSTIC_ONLY',output:'Agent-added tests only; no protected baseline cases. '+r.output};
  if(r.kind!=='completed'||r.exitCode!==0||r.code){if(plan.addedTests.length)out.addedTestDiagnostics={status:'not_run',files:plan.addedTests.length,code:'BASELINE_NOT_GREEN'};return out;}
  if(!r.complete||!validCounts(r)||r.harnessFailed||r.failed!==0||Number(r.passed)<tests.length||r.testFiles!==tests.length)return refusal(plan,'INVALID_VERIFICATION_COUNTS');
  if(strict){const oracle='oracleCases' in r?r.oracleCases:undefined;if(!n(oracle)||oracle<1)return refusal(plan,'INDEPENDENT_EVIDENCE_MISSING');
   return {...out,verificationLevel:'independently_verified',oracleCases:oracle,projectTestsPassed:true};}
  const passed=stamp(plan,r);if(!plan.addedTests.length)return {...out,verificationLevel:'project_tests_passed',projectTestsPassed:true};
  // Agent-proposed tests are diagnostics in a SECOND native job. They never satisfy or inflate the original baseline.
  const left=remaining();if(left<1||signal.aborted)return stopped();let extra:NativeResult;
  try{extra=await runner.verify({...q,tests:[...plan.addedTests],timeoutMs:left});}catch{return {...passed,verificationLevel:'unverified',projectTestsPassed:true,kind:'unknown',exitCode:null,complete:false,code:'ADDED_TEST_HARNESS_FAILED',addedTestDiagnostics:{status:'unverified',files:plan.addedTests.length,code:'ADDED_TEST_HARNESS_FAILED'}};}
  if(extra.kind==='unknown'||extra.kind==='protocol_error')return {...stamp(plan,extra),projectTestsPassed:true,addedTestDiagnostics:{status:'unverified',files:plan.addedTests.length,code:extra.code??'ADDED_TEST_HARNESS_FAILED'}};
  if(signal.aborted)return stopped(extra);const after=await inspectVerification({...req,signal});if(signal.aborted)return stopped(extra);if(!after.available||after.snapshotHash!==plan.snapshotHash||after.mode!==plan.mode)return refusal(plan,'VERIFICATION_STALE');
  const valid=validCounts(extra)&&extra.testFiles!==undefined&&extra.testFiles<=plan.addedTests.length;
  const ok=valid&&extra.kind==='completed'&&extra.exitCode===0&&!extra.code&&extra.complete&&!extra.changes.length&&!extra.harnessFailed&&extra.failed===0&&Number(extra.passed)>=plan.addedTests.length&&extra.testFiles===plan.addedTests.length;
  const addedTestDiagnostics:AddedTestDiagnostics={status:ok?'passed':extra.kind==='completed'&&extra.exitCode!==0?'failed':'unverified',files:plan.addedTests.length,...(valid?{passed:extra.passed,failed:extra.failed,skipped:extra.skipped}:{}),...(!ok?{code:extra.code??'ADDED_TEST_HARNESS_FAILED'}:{})};
  return {...out,kind:ok?'completed':extra.kind==='completed'?'completed':extra.kind,verificationLevel:ok?'project_tests_passed':'unverified',projectTestsPassed:true,addedTestDiagnostics,
   ...(!ok?{exitCode:extra.kind==='completed'?1:null,code:'VERIFY_FAILED',complete:extra.complete}:{}),output:r.output+'\nAgent-added tests (not independent): '+addedTestDiagnostics.status+'; '+extra.output};
 }catch(e){return signal.aborted?stopped():refusal(plan,policyCode(e));}
}
