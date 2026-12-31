import {moduleShape} from '../verification/module-role.js';
import {localMkdtemp} from "../../workspace/local-temp.js";
import {validateRelative,isConventionalFixture} from '../../workspace/policy.js';

/** The fixed host manifest is assembled from the protected baseline, never from model argv. */
export function explicitTestFiles(names:string[]):string[]{
 return names.filter(n=>{try{validateRelative(n);}catch{return false;}return /(?:^|\/)(?:tests?\/.*|[^/]+(?:\.test|\.spec|_test|[-_]tests?)|test-[^/]+)\.(?:[cm]?js|[cm]?ts)$/i.test(n);}).sort();
}

/** The legacy name-only function above enumerates CANDIDATES, not runnable entries.
 * Ordinary discovery inspects the original, policy-filtered text without importing it.
 * The passive language is deliberately small: anything else in a test directory is
 * ambiguous, not evidence that a custom suite can be dropped. */
export type TestRole='entry'|'dependency'|'ambiguous'|'possible-test'|'source';
const nodeExt=/\.(?:[cm]?js|[cm]?ts)$/i;
const named=/(?:^|\/)(?:[^/]+(?:\.test|\.spec|_test|[-_]tests?)|test-[^/]+)\.(?:[cm]?js|[cm]?ts)$/i;
const inTests=/(?:^|\/)(?:tests?|specs?|__tests__)(?:\/|$)/i;
const id='[A-Za-z_$][A-Za-z0-9_$]*';
const idRe=new RegExp('^'+id+'$');
const simpleLhs=new RegExp('^(?:exports\\.'+id+'|module\\.exports(?:\\.'+id+')?|export\\s+const\\s+'+id+')\\s*=\\s*');
/** Only closed literal exports or small arrow functions with a parameter/number
 * arithmetic expression. No calls, property reads, code execution or dynamic lookup.
 * Never silence an arbitrary file merely because its NAME says helper/fixture. */
function passiveModule(text:string):boolean{
 if(text.length>32768)return false;
 const s=text.trim().replace(/^(?:"use strict"|'use strict')\s*;\s*/,'');
 if(!s)return false;
 const parts=s.split(';');if(!parts[parts.length-1]!.trim())parts.pop();
 if(!parts.length||parts.length>64)return false;
 return parts.every(part=>{
  const line=part.trim(),m=simpleLhs.exec(line)??/^export\s+default\s+/.exec(line);if(!m)return false;const rhs=line.slice(m[0].length).trim();
  if(/^'[^'\\\r\n]*'$/.test(rhs))return true;
  try{JSON.parse(rhs);return true;}catch{/* Non-JSON is accepted only by the restricted arrow grammar below. */}
  const arrow=/^(\([^()]*\)|[A-Za-z_$][\w$]*)\s*=>\s*([^;]+)$/.exec(rhs);if(!arrow)return false;
  const args=arrow[1]!.startsWith('(')?arrow[1]!.slice(1,-1).trim():arrow[1]!;
  const params=args?args.split(',').map(a=>a.trim()):[];if(params.some(a=>!idRe.test(a))||new Set(params).size!==params.length)return false;
  const tokens=arrow[2]!.trim().split(/\s*([+*/%-])\s*/);
  return tokens.length<=65&&tokens.every((v,i)=>i%2===1?/^[+*/%-]$/.test(v):params.includes(v)||/^(?:0|[1-9]\d*)(?:\.\d+)?$/.test(v));
 });
}
/** Match literal ESM/CJS module specifiers without treating ordinary comments or
 * quoted examples as imports. Unrecognized syntax in a candidate stays ambiguous. */
function usesNodeTest(s:string):boolean{
 if(!s.includes('node:test'))return false;
 const toks=/\/\/[^\r\n]*|\/\*[\s\S]*?(?:\*\/|$)|"(?:\\[\s\S]|[^"\\])*"|'(?:\\[\s\S]|[^'\\])*'|\x60(?:\\[\s\S]|[^\x60\\])*\x60|[A-Za-z_$][\w$]*|[^\s]/g;
 let prev='',prev2='';for(const [tok] of s.matchAll(toks)){
  if(tok.startsWith('//')||tok.startsWith('/*'))continue;
  if((tok==='"node:test"'||tok==="'node:test'")&&(prev==='from'||prev==='import'||prev==='('&&(prev2==='require'||prev2==='import')))return true;
  prev2=prev;prev=tok;
 }return false;
}
export function projectTestRole(path:string,text:string):TestRole{
 if(!nodeExt.test(path))return path!==ORACLE_MANIFEST&&(inTests.test(path)||isConventionalFixture(path))?'dependency':'source';
 if(named.test(path))return 'entry'; // a conventionally named empty/skipped suite is still mandatory
 const nodeTest=usesNodeTest(text);if(!nodeTest&&!inTests.test(path)&&!isConventionalFixture(path))return 'source';
 const shape=moduleShape(text,nodeTest);if(shape==='entry')return 'entry';
 if(shape==='passive'||!nodeTest&&passiveModule(text))return 'dependency';
 // Mere ESM reachability is not proof that an unknown node:test program registers no cases.
 return nodeTest?'possible-test':'ambiguous';
}
/** Only leading ESM VALUE declarations are proof of dependency loading. Names must be
 * explicit relative specifiers present in the baseline; no resolver, probing, project
 * loader, dynamic imports, comments/strings, conditional require, or type-only edges. */
export function valueImports(path:string,text:string):string[]{
 if(!nodeExt.test(path)||!text.includes('import'))return [];
 // A TS transpiler may erase an apparently value-bearing import; do not infer coverage there.
 if(/\.[cm]?ts$/i.test(path))return [];
 const edges:string[]=[];let tail=text.slice(0,65536);
 for(let i=0;i<128;i++){
  tail=tail.replace(/^(?:\s+|\/\/[^\r\n]*(?:\r?\n|$)|\/\*[^*]*(?:\*(?!\/)[^*]*)*\*\/)+/,'');
  const m=/^import\s+(?:(?!type\b)([A-Za-z_$][\w$]*(?:\s*,\s*)?(?:\{[\w$\s,]*\}|\*\s+as\s+[A-Za-z_$][\w$]*)?|\{[\w$\s,]*\}|\*\s+as\s+[A-Za-z_$][\w$]*)\s+from\s*)?(["'])([^"'\\\r\n]{1,1024})\2[ \t]*(?:;|\r?\n|$)/u.exec(tail);
  if(!m)break;tail=tail.slice(m[0].length);const spec=m[3]!;
  if(/\btype\b/.test(m[1]??'')||!/^\.{1,2}\//.test(spec))continue;
  const local=posix.join(posix.dirname(path),spec);try{validateRelative(local);edges.push(local);}catch{/* outside or filtered: never use for classifying another file */}
 }return edges;
}
export function planTestEntries(roles:Map<string,TestRole>,owner?:readonly string[],imports=new Map<string,string[]>()){
 const automatic:string[]=[],dependencies:string[]=[],ambiguous:string[]=[];
 for(const [p,kind] of roles){if(kind==='entry')automatic.push(p);else if(kind==='dependency')dependencies.push(p);else if(kind==='ambiguous'||kind==='possible-test')ambiguous.push(p);}
 const tests=new Set(automatic);
 if(owner!==undefined){
  if(!Array.isArray(owner)||!owner.length||owner.length>256||new Set(owner).size!==owner.length)throw Error('INVALID_TEST_ENTRY_SELECTION');
  for(const p of owner){
   try{validateRelative(p);}catch{throw Error('INVALID_TEST_ENTRY_SELECTION');}
   if(!roles.has(p)||!nodeExt.test(p))throw Error('INVALID_TEST_ENTRY_SELECTION');
   tests.add(p);
  }
 }
 const reached=new Set(tests),queue=[...tests];
 for(let i=0;i<queue.length;i++)for(const rel of imports.get(queue[i]!)??[]){if(!roles.has(rel)||reached.has(rel))continue;reached.add(rel);queue.push(rel);}
 const loaded=ambiguous.filter(p=>roles.get(p)!=='possible-test'&&reached.has(p)&&!tests.has(p));
 return {tests:[...tests].sort(),dependencies:[...dependencies,...loaded].filter(p=>!tests.has(p)).sort(),ambiguous:ambiguous.filter(p=>roles.get(p)==='possible-test'||!reached.has(p)||tests.has(p)).sort()};
}

export type LegacyVerifyFrame={v:2;verdict:'PASSED'|'VERIFY_FAILED'|'NO_VERIFIED_TESTS';testsRun:number;testFiles:number};
export type CountedVerifyFrame={v:3;verdict:LegacyVerifyFrame['verdict'];testsRun:number;testFiles:number;passed:number;failed:number;skipped:number;harnessFailed:boolean};
export type VerifyFrame=LegacyVerifyFrame|CountedVerifyFrame;
export const nativeVerifyCounts=(f:VerifyFrame):{passed?:number;failed?:number;skipped?:number;harnessFailed?:boolean}=>f.v===3?{passed:f.passed,failed:f.failed,skipped:f.skipped,harnessFailed:f.harnessFailed}:{};
/** Only the fixed parent may write this channel. A legacy v2 never supplies invented counters.
 * Canonical JSON grammar rejects duplicates, extra fields, trailing data, invalid UTF-8 and impossible states. */
export function decodeVerifyFrame(raw:string|Uint8Array,expectedFiles:number):VerifyFrame{
 const invalid=():never=>{throw Error('INVALID_VERIFY_CONTROL_FRAME');},num=(n:unknown):n is number=>Number.isSafeInteger(n)&&Number(n)>=0&&Number(n)<=1_000_000;
 if(!Number.isSafeInteger(expectedFiles)||expectedFiles<1||expectedFiles>4096||(typeof raw==='string'?Buffer.byteLength(raw):raw.byteLength)>512)return invalid();
 let wire:string,frame:VerifyFrame;
 try{wire=typeof raw==='string'?raw:new TextDecoder('utf8',{fatal:true,ignoreBOM:true}).decode(raw);const r=JSON.parse(wire);
  const common={verdict:r.verdict,testsRun:r.testsRun,testFiles:r.testFiles};frame=r.v===2?{v:2,...common}:{v:r.v,...common,passed:r.passed,failed:r.failed,skipped:r.skipped,harnessFailed:r.harnessFailed};
 }catch{return invalid();}
 if(JSON.stringify(frame)!==wire||!['PASSED','VERIFY_FAILED','NO_VERIFIED_TESTS'].includes(frame.verdict)||!num(frame.testsRun)||!num(frame.testFiles)||frame.testFiles>expectedFiles)return invalid();
 if(frame.v===2){
  if(frame.testsRun<frame.testFiles||(frame.testsRun===0)!==(frame.testFiles===0)||(frame.verdict==='PASSED'&&(frame.testFiles!==expectedFiles||frame.testsRun<1)))return invalid();
 }else if(frame.v===3){
  const f=frame;if(!num(f.passed)||!num(f.failed)||!num(f.skipped)||typeof f.harnessFailed!=='boolean'||f.testsRun!==f.passed+f.failed||(f.testsRun+f.skipped>0&&f.testFiles===0))return invalid();
  const verdict=f.failed>0||f.harnessFailed?'VERIFY_FAILED':f.passed<1||f.testFiles!==expectedFiles?'NO_VERIFIED_TESTS':'PASSED';if(f.verdict!==verdict)return invalid();
 }else return invalid();
 return frame;
}
/** Fixed parent code on stdin: node - BACKEND_SELECTED_ABSOLUTE_CWD JSON_ENCODED_MANIFEST.
 * Children have node:test IPC and diagnostic stdio, but MUST NOT inherit the backend parent's
 * control endpoint. The OS backend must isolate the process/session and present the read-only
 * seed. This script and data validation alone do not establish an OS sandbox.
 */
export const VERIFY_DRIVER=String.raw`
const {run}=require('node:test'),fs=require('node:fs'),path=require('node:path'),{format}=require('node:util'),{createHash}=require('node:crypto');
(async()=>{
 const selected=process.argv[2],names=JSON.parse(process.argv[3]),bad=()=>{throw Error('INVALID_PROTECTED_MANIFEST')};
 if(typeof selected!=='string'||!path.isAbsolute(selected)||!Array.isArray(names)||!names.length||names.length>4096)bad();
 const root=fs.realpathSync.native(selected);if(path.relative(root,fs.realpathSync.native(process.cwd()))!=='')bad();
 const files=names.map(n=>{if(typeof n!=='string'||n.length>1024||/[\\:\x00-\x1f\x7f]/.test(n)||n.split('/').some(c=>!c||c.startsWith('.')))bad();
  const f=path.resolve(root,...n.split('/'));if(path.relative(root,f)!==n.split('/').join(path.sep)||path.relative(f,fs.realpathSync.native(f))!=='')bad();return f;});
 const expected=new Set(files),seen=new Set(),contributed=new Set();if(expected.size!==files.length)bad();
 function snapshot(file){const st=fs.lstatSync(file);if(!st.isFile()||st.isSymbolicLink()||st.nlink!==1||st.size>1024*1024)bad();
   return createHash('sha256').update(fs.readFileSync(file)).digest('hex');}
 const digests=files.map(snapshot);
 let passed=0,failed=0,skipped=0,harnessFailed=false,finished=false,success=false;
 const ev=run({files,cwd:root,isolation:'process',concurrency:1,execArgv:[],argv:[],timeout:55000});
 for await(const {type,data:d} of ev){
  if(type==='test:stdout'||type==='test:stderr'){process.stderr.write(String(d.message));continue;}
  if(type==='test:summary'&&!d.file&&!d.entryFile){finished=true;success=d.success===true&&d.counts?.failed===0&&d.counts?.cancelled===0;if(d.counts?.cancelled>0)harnessFailed=true;continue;}
  if(type!=='test:pass'&&type!=='test:fail')continue;
  const file=typeof d.file==='string'?path.resolve(root,d.file):null,entry=typeof d.entryFile==='string'?path.resolve(root,d.entryFile):null;
  if(entry&&expected.has(entry))seen.add(entry);else if(file&&expected.has(file))seen.add(file); // physical file wrapper covers a file, never a positive test
  if(file&&entry&&expected.has(file)&&expected.has(entry)&&d.details?.type==='test'&&Number.isSafeInteger(d.line)&&d.line>0&&!(typeof d.name==='string'&&path.resolve(root,d.name)===file)){
   if(d.skip===undefined&&d.todo===undefined)contributed.add(entry);
   if(d.skip!==undefined||d.todo!==undefined){skipped++;console.error('skipped - '+String(d.name));}
   else if(type==='test:pass'){passed++;console.error('ok - '+String(d.name));}
   else{failed++;console.error('not ok - '+String(d.name)+'\n'+format(d.details?.error?.stack??d.details?.error??'test failed'));}
  }else if(type==='test:fail'&&d.details?.error?.failureType!=='subtestsFailed'){harnessFailed=true;console.error('Test harness/file failed: '+String(d.name));}
  if(passed+failed+skipped>1000000)throw Error('TEST_COUNT_LIMIT');
 }
 if(!finished||!success&&!failed||!files.every((f,i)=>snapshot(f)===digests[i]))harnessFailed=true;
 // With any executed case, coverage counts entries that contributed a real non-skipped case, not synthetic file wrappers.
 const testsRun=passed+failed,testFiles=testsRun?contributed.size:seen.size,verdict=failed||harnessFailed?'VERIFY_FAILED':passed<1||testFiles!==files.length?'NO_VERIFIED_TESTS':'PASSED';
 console.error('Project node:test diagnostic: passed='+passed+', failed='+failed+', skipped/todo='+skipped+', files='+testFiles+'/'+files.length+', harnessFailed='+harnessFailed+'; '+verdict);
 process.stdout.write(JSON.stringify({v:3,verdict,testsRun,testFiles,passed,failed,skipped,harnessFailed}));})().catch(()=>{console.error('Protected verifier could not finish.');process.exitCode=70;});`;

import type {NativeRunner,NativeVerifyRequest,NativeResult} from '../../contracts/index.js';
import {checkedPath,canChange,listAllowedTextFiles,readAllowedText} from '../../workspace/policy.js';
import {lstat,rm} from 'node:fs/promises';
import {dirname,join,posix} from 'node:path';
import {copyTree} from '../../workspace/files.js';
export const ORACLE_MANIFEST='test/native-oracle.json';
type OracleCase={id:string;entry:string;args:string[];output:string;expected:string};
export type HostVerified=NativeResult & {oracleCases?:number;projectTestsPassed?:boolean};
const plain=(x:unknown):x is Record<string,unknown>=>x!==null&&typeof x==='object'&&!Array.isArray(x)&&Object.getPrototypeOf(x)===Object.prototype;
const exactKeys=(v:Record<string,unknown>,keys:string[])=>Object.keys(v).length===keys.length&&keys.every(k=>Object.hasOwn(v,k));
const badOracle=():never=>{throw Error('INVALID_HOST_ORACLE');};
// JSON.parse validates syntax first; this scanner sees whole string tokens and never treats
// punctuation in a string value as structure. A second spelling of any key is ambiguous.
function noDuplicateKeys(text:string):void{
 const stack:(Set<string>|null)[]=[];
 for(let i=0;i<text.length;i++){
  const c=text[i];if(c==="{"){stack.push(new Set());continue;}if(c==="["){stack.push(null);continue;}
  if(c==="}"||c==="]"){stack.pop();continue;}if(c!=='"')continue;
  const start=i;for(i++;i<text.length;i++){if(text[i]==="\\"){i++;continue;}if(text[i]==='"')break;}
  let j=i+1;while(j<text.length&&/\s/u.test(text[j]!))j++;
  if(text[j]===":"){const keys=stack.at(-1);if(!keys)badOracle();const name=JSON.parse(text.slice(start,i+1)) as string;
   if(keys!.has(name))badOracle();keys!.add(name);}
 }
}
/** Owner-reviewed protected JSON is data. No shell, host execution, stdout/regex verdict, environment or output outside the tree. */
export function parseHostOracle(text:string):OracleCase[]{
 if(Buffer.byteLength(text)>48*1024)return badOracle();let v:unknown;try{v=JSON.parse(text);noDuplicateKeys(text);}catch{return badOracle();}
 if(!plain(v)||!exactKeys(v,['version','cases'])||v.version!==1||!Array.isArray(v.cases)||!v.cases.length||v.cases.length>12)return badOracle();
 const ids=new Set<string>();
 return v.cases.map((x:unknown)=>{
  if(!plain(x)||!exactKeys(x,['id','entry','args','output','expected'])||typeof x.id!=='string'||!/^[a-zA-Z0-9_-]{1,64}$/.test(x.id)||ids.has(x.id)||
     typeof x.entry!=='string'||!/\.(?:mjs|cjs|js)$/.test(x.entry)||typeof x.output!=='string'||typeof x.expected!=='string'||
     Buffer.byteLength(x.expected)>32*1024||!Array.isArray(x.args)||x.args.length>24||x.args.some(z=>typeof z!=='string'||Buffer.byteLength(z)>1024||/[\x00-\x1f\x7f]/.test(z)))return badOracle();
  try{validateRelative(x.entry);validateRelative(x.output);if(!canChange(x.output)||x.output===x.entry)return badOracle();}catch{return badOracle();}
  ids.add(x.id);return {id:x.id,entry:x.entry,args:x.args as string[],output:x.output,expected:x.expected};
 });
}
const refused=(code:string,output:string):HostVerified=>({kind:'refused',exitCode:null,output,complete:false,code,changes:[]});
/** Snapshot only the checked, permitted seed. No project code is evaluated by this host process. */
async function snapshot(seed:string,roles?:Map<string,TestRole>,imports?:Map<string,string[]>):Promise<Map<string,string>>{
 const {paths,partial}=await listAllowedTextFiles(seed);if(partial)throw Error('INCOMPLETE_VERIFICATION_SEED');
 const r=new Map<string,string>();for(const p of paths){const v=await readAllowedText(seed,p);r.set(p,v.revision);roles?.set(p,projectTestRole(p,v.text));if(imports){const refs=valueImports(p,v.text);if(refs.length)imports.set(p,refs);}}return r;
}
const same=(a:Map<string,string>,b:Map<string,string>)=>a.size===b.size&&[...a].every(([p,h])=>b.get(p)===h);
/**
 * Native Node tests are a required diagnostic, not an independent attestation of hostile JS:
 * their imports execute alongside their assertions. Certification additionally requires every
 * host-side black-box case to match the *single new regular file* exported by the native
 * isolation backend. The untrusted program never returns a privileged verdict. This is a
 * finite observable behavior check, not a proof of the program's internal implementation.
 * Backend.exec must allocate a fresh isolated run for every call and must export changes by
 * independently enumerating bounded regular/single-link files after the child tree is gone.
 */
export async function verifyWithHostOracle(runner:NativeRunner,req:NativeVerifyRequest):Promise<HostVerified>{
 if(!Number.isSafeInteger(req.timeoutMs)||req.timeoutMs<1||req.timeoutMs>120000)return refused('INVALID_TIMEOUT','Invalid native verification deadline.');
 const end=performance.now()+req.timeoutMs,remaining=()=>Math.max(0,Math.floor(end-performance.now()));
 const timeout=AbortSignal.timeout(req.timeoutMs),signal=req.signal?AbortSignal.any([req.signal,timeout]):timeout;
 function stopped():HostVerified|null{return signal.aborted||remaining()<1?{kind:req.signal?.aborted?'cancelled':'timeout',code:req.signal?.aborted?'CANCELLED':'TIMEOUT',exitCode:null,output:'Independent verification did not finish in time.',complete:false,changes:[]}:null;}
 const noTests=()=>refused('NO_VERIFIED_TESTS','No genuine passing protected Node test suite.');
 try{
  if(stopped())return stopped()!;
  const roles=new Map<string,TestRole>(),imports=new Map<string,string[]>(),before=await snapshot(req.seed,roles,imports),chosen=planTestEntries(roles,undefined,imports);
  const actual=[...new Set([...chosen.tests,...chosen.ambiguous])].sort();if(!actual.length)return noTests();
  if(actual.length>256||req.tests.length!==actual.length||[...req.tests].sort().some((v,i)=>v!==actual[i]))return refused('VERIFIER_MODIFIED','Protected test manifest mismatch.');
  if(stopped())return stopped()!;
  const diag=await runner.verify({...req,tests:[...actual],timeoutMs:remaining(),signal});
  if(diag.kind==='unknown'||diag.kind==='protocol_error')return {...diag,changes:[],oracleCases:0};
  const diagStop=stopped();if(diagStop)return {...diagStop,...(diag.windowsObservations?{windowsObservations:diag.windowsObservations}:{})};
  if(diag.kind!=='completed'||diag.exitCode!==0||diag.code)return {...diag,changes:[],oracleCases:0};
  const counted=diag.passed!==undefined||diag.failed!==undefined||diag.skipped!==undefined||diag.harnessFailed!==undefined;
  if(!diag.complete||diag.changes.length||!Number.isSafeInteger(diag.testsRun)||!Number.isSafeInteger(diag.testFiles)||diag.testFiles!==actual.length||
     (counted?(!Number.isSafeInteger(diag.passed)||Number(diag.passed)<actual.length||diag.testsRun!==diag.passed||diag.failed!==0||diag.harnessFailed!==false||!Number.isSafeInteger(diag.skipped)||Number(diag.skipped)<0):Number(diag.testsRun)<actual.length))return noTests();
  const diagnostic={testsRun:diag.testsRun,testFiles:diag.testFiles,passed:diag.passed,failed:diag.failed,skipped:diag.skipped,harnessFailed:diag.harnessFailed,projectTestsPassed:true};
  if(!before.has(ORACLE_MANIFEST))return refused('HOST_ORACLE_REQUIRED','Passing Node output alone is diagnostic; protected test/native-oracle.json is required.');
  const manifest=await readAllowedText(req.seed,ORACLE_MANIFEST);if(before.get(ORACLE_MANIFEST)!==manifest.revision)return refused('VERIFIER_MODIFIED','Protected case data changed.');
  let cases:OracleCase[];try{cases=parseHostOracle(manifest.text);}catch{return refused('INVALID_HOST_ORACLE','Invalid protected black-box case manifest.');}
  for(const c of cases){
   if(stopped())return stopped()!;
   if(!before.has(c.entry)||before.has(c.output))return refused('INVALID_HOST_ORACLE','A protected case requires a present Node entry file and a new output file.');
   try{await lstat(await checkedPath(req.seed,c.output,true));return refused('INVALID_HOST_ORACLE','Case output path already exists.');}
   catch(e){if((e as NodeJS.ErrnoException).code!=='ENOENT')return refused('INVALID_HOST_ORACLE','Case output path is not a safe new regular file.');}
   // Prefix ./ even for unusual filenames: a project path must never become a Node CLI option.
   const fresh=await localMkdtemp(join(dirname(req.seed),'oracle-case-'));let r:NativeResult;
   try{
    const copied=await copyTree(req.seed,fresh);if(copied.partial||!same(before,await snapshot(fresh)))return refused('VERIFIER_MODIFIED','Independent case input did not match the original seed.');
    if(stopped())return stopped()!;
    r=await runner.exec({seed:fresh,argv:['node','./'+c.entry,...c.args],timeoutMs:remaining(),signal});
    if(!same(before,await snapshot(fresh)))return refused('VERIFIER_MODIFIED','Backend changed its host-side input.');
   }finally{await rm(fresh,{recursive:true,force:true});}
   if(r.kind==='unknown'||r.kind==='protocol_error')return {...r,exitCode:null,changes:[],oracleCases:0};
   const caseStop=stopped();if(caseStop)return {...caseStop,...(r.windowsObservations?{windowsObservations:r.windowsObservations}:{})};
   if(r.kind!=='completed')return {...r,exitCode:null,changes:[],oracleCases:0};
   const file=r.changes?.[0],wanted=Buffer.from(c.expected,'utf8').toString('base64');
   if(r.exitCode!==0||r.code||!r.complete||r.changes.length!==1||!file||file.path!==c.output||file.base!==null||file.bytes!==wanted){
    return {kind:'completed',exitCode:1,complete:true,code:'VERIFY_FAILED',output:'Independent file-output assertion failed: '+c.id,changes:[],oracleCases:0,...diagnostic};
   }
  }
  if(!same(before,await snapshot(req.seed)))return refused('VERIFIER_MODIFIED','Verification seed changed during native execution.');
  if(stopped())return stopped()!;
  return {kind:'completed',exitCode:0,complete:true,changes:[],...diagnostic,oracleCases:cases.length,
    output:'Independent file-output checks passed: '+cases.length+'. Native Node diagnostic passed: '+diag.testsRun+' case(s) in '+diag.testFiles+' protected file(s).'};
 }catch{return stopped()??refused('INVALID_VERIFICATION_SEED','Native verification inputs or backend could not be validated.');}
}
