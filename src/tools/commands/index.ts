import type {CommandCapability,CommandId,RunnerCapabilities} from '../../contracts/index.js';
import {validateRelative,reject} from '../../workspace/policy.js';
/** Immutable product-owned program; never evals or requires any repository module. Input is treated as inert JSON bytes. */
export const JSON_CHECK=String.raw`const fs=require('node:fs'),path=require('node:path'),root=fs.realpathSync.native(process.cwd());let code=0;
for(const rel of process.argv.slice(1)){
 let fd;try{const name=path.resolve(root,rel),physical=fs.realpathSync.native(name);
 if(path.relative(root,physical)!==rel.split('/').join(path.sep))throw Error();
 const lst=fs.lstatSync(name);if(!lst.isFile()||lst.isSymbolicLink()||lst.nlink!==1||lst.size>1048576)throw Error();
 fd=fs.openSync(name,fs.constants.O_RDONLY|(fs.constants.O_NOFOLLOW||0));const st=fs.fstatSync(fd);
 if(st.dev!==lst.dev||st.ino!==lst.ino||st.size!==lst.size)throw Error();
 const buf=Buffer.alloc(st.size);let n=0;while(n<buf.length){const k=fs.readSync(fd,buf,n,buf.length-n,n);if(!k)throw Error();n+=k;}
 const data=new TextDecoder('utf-8',{fatal:true}).decode(buf);JSON.parse(data);console.log('JSON OK '+rel);
 }catch{code=1;console.error('JSON INVALID OR UNREADABLE '+rel);}finally{if(fd!==undefined)fs.closeSync(fd);}
}process.exitCode=code;`;
type Spec={id:CommandId;prefix:string[];usage:string;rules:string[]};
const specs:Spec[]=[
 {id:'node',prefix:['node'],usage:'node <relative.js|.mjs|.cjs> [args], node -e <JS> [-- args], node --version',rules:['Pinned sandbox Node only; no host shell or inherited environment.','Model JS, imported modules and descendants remain untrusted inside native OS isolation. A project exit is not verification.']},
 {id:'node-test',prefix:['node','--test'],usage:'node --test [relative test files]',rules:['Direct isolated node:test CLI; no project package scripts or arbitrary Node startup options. Diagnostic only.']},
 {id:'json-check',prefix:['json-check'],usage:'json-check <relative.json> [more.json]',rules:['Bundled read-only JSON validator under isolated Node; no project modules, package config, hooks or argument-supplied code. Up to 32 UTF-8 files of 1 MiB each.']},
 {id:'python3',prefix:['python3','-I','-S'],usage:'python3 -I -S <relative.py> [data]',rules:['Only the OS-trusted isolated Linux interpreter, with isolated mode and site disabled; no module launcher, package install or user site.']}
];
export const commandCatalog=(platform:string,why='Not measured in this native runner.'):CommandCapability[]=>specs.map(s=>({id:s.id,argvPrefix:[...s.prefix],available:false,evidence:'not_run',constraints:[...s.rules],reason:s.id==='python3'&&platform!=='linux'?'No supported isolated Python backend for this OS.':why}));
const prefixOK=(a:unknown,b:string[])=>Array.isArray(a)&&a.length===b.length&&a.every((x,i)=>x===b[i]);
/** A native receipt may provide a known command, never arbitrary binaries, descriptions or argv spelling.
 * Reject duplicate IDs and contradictions as a whole rather than accepting a second forged entry. */
export function validateCommands(raw:unknown,platform:string):CommandCapability[]|undefined{
 if(!Array.isArray(raw)||raw.length>specs.length)return;const seen=new Set<CommandId>(),out:CommandCapability[]=[];
 for(const c of raw){if(!c||typeof c!=='object')return;const spec=specs.find(s=>s.id===c.id);if(!spec||seen.has(spec.id)||!prefixOK(c.argvPrefix,spec.prefix)||!Array.isArray(c.constraints)||c.constraints.some((v:unknown)=>typeof v!=='string'||v.length>512)||c.constraints.length>12)return;
 if(typeof c.available!=='boolean'||!['isolated','failed','not_run'].includes(c.evidence)||c.available!==(c.evidence==='isolated')||(c.available&&spec.id==='python3'&&platform!=='linux'))return;
 if(c.reason!==undefined&&(typeof c.reason!=='string'||!c.reason||c.reason.length>1200||/[\x00-\x1f\x7f-\x9f]/.test(c.reason)))return;
 seen.add(spec.id);out.push({id:spec.id,argvPrefix:[...spec.prefix],available:c.available,evidence:c.evidence,constraints:[...spec.rules],...(c.reason?{reason:c.reason}:{})});
 }return out;
}
export function availableCommands(c:RunnerCapabilities|undefined):CommandCapability[]{
 if(!c?.exec.available||c.mode==='explicit-offline-fixture')return[];
 return (validateCommands(c.commands,c.platform??process.platform)??[]).filter(x=>x.available);
}
export function describeCommands(c:RunnerCapabilities|undefined){
 const available=availableCommands(c);if(!available.length)return 'No isolated commands are confirmed available. Do not call exec or repeat an unsupported command; use the available file tools.';
 return 'Offline isolated argv entry points for '+(c?.platform??process.platform)+': '+available.map(x=>specs.find(s=>s.id===x.id)!.usage+' ('+x.constraints.join(' ')+')').join('; ')+'. Structured argv, no host shell/fallback; do not retry a refused command.';
}
export function validateArgv(value:unknown):string[]{
 if(!Array.isArray(value)||!value.length||value.length>128||value.some(x=>typeof x!=='string'||x.includes('\0')||Buffer.byteLength(x)>16384)||!value[0]||value.reduce((n,v)=>n+Buffer.byteLength(v),0)>64000)reject('INVALID_ARGUMENT','argv must be a bounded array of strings.');
 return [...value] as string[];
}
function rel(arg:string|undefined,pattern:RegExp){if(!arg)reject('INVALID_ARGUMENT','Expected a relative project file.');const path=validateRelative(arg.startsWith('./')?arg.slice(2):arg);
 if(path.startsWith('-')||!pattern.test(path))reject('INVALID_ARGUMENT','Unsupported file type or option-like name.');return path;}
type Resolved={id:CommandId;argv:string[]};
export function parseCommand(raw:unknown,platform:string):Resolved{
 const a=validateArgv(raw),[exe,first,...rest]=a;
 if(exe==='json-check'){if(a.length<2||a.length>33)reject('INVALID_ARGUMENT','json-check requires 1–32 relative JSON paths.');const files=a.slice(1).map(v=>rel(v,/\.json$/i));
 return{id:'json-check',argv:['node','--input-type=commonjs','-e',JSON_CHECK,'--',...files]};}
 if(exe==='python3'&&platform==='linux'){if(first!=='-I'||rest[0]!=='-S')reject('COMMAND_NOT_SUPPORTED','Only the registered isolated Python script mode is supported. Do not retry this argv.');const file=rel(rest[1],/\.py$/i);
 return{id:'python3',argv:['python3','-I','-S',file,...rest.slice(2)]};}
 if(exe!=='node'&&!(platform==='win32'&&exe==='node.exe'))reject('COMMAND_NOT_SUPPORTED','Command entry point not registered; it will not run. Do not retry this argv.');
 if(first==='--test'){if(rest.length>64)reject('INVALID_ARGUMENT','Too many test paths.');return{id:'node-test',argv:['node','--test',...rest.map(x=>'./'+rel(x,/\.(?:c|m)?(?:js|ts)$/i))]};}
 if(first==='-v'||first==='--version'){if(rest.length)reject('INVALID_ARGUMENT','Version takes no extra arguments.');return{id:'node',argv:['node','--version']};}
 if(first==='-e'||first==='--eval'){const src=rest[0];if(!src)reject('INVALID_ARGUMENT','Explicit Node eval requires nonempty source.');
 // End option parsing before model-supplied script data. Keep argv layout deterministic.
 const data=rest.slice(rest[1]==='--'?2:1);return{id:'node',argv:['node','-e',src,'--',...data]};}
 if(!first||first.startsWith('-'))reject('COMMAND_NOT_SUPPORTED','Node startup option is not supported. Choose an advertised entry point; do not retry.');
 return{id:'node',argv:['node','./'+rel(first,/\.(?:c|m)?js$/i),...rest]};
}
export function commandFor(raw:unknown,caps:RunnerCapabilities):Resolved{const r=parseCommand(raw,caps.platform??process.platform);
 if(!availableCommands(caps).some(e=>e.id===r.id))reject('COMMAND_NOT_AVAILABLE','This isolated command is not confirmed available on this host. Do not retry this argv.');return r;}
