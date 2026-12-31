import {writeFile,rm,realpath} from 'node:fs/promises';
import {tmpdir} from 'node:os';import {join} from 'node:path';import {randomUUID} from 'node:crypto';
import type {NativeRunner,NativeResult,RunnerCapabilities,CommandCapability,CommandId} from '../../contracts/index.js';
import {localMkdtemp} from '../../workspace/local-temp.js';import {commandCatalog,parseCommand} from './index.js';
const good=(r:NativeResult,n:number)=>r.kind==='completed'&&r.complete&&r.exitCode===n&&!r.code&&r.changes.length===0;
/** All model-facing command claims are established on product-owned, inert fixtures via the
 * same native dispatch as execution. Nothing evaluates fixture or project JS in this controller. */
export async function measureCommands(raw:NativeRunner,cap:RunnerCapabilities,signal:AbortSignal):Promise<CommandCapability[]>{
 const platform=cap.platform??process.platform,out=commandCatalog(platform,cap.exec.reason??'No active native isolation.');
 if(!cap.exec.available||cap.mode==='explicit-offline-fixture'||!['win32','linux'].includes(platform)||signal.aborted)return out;
 let seed:string|undefined;try{
  seed=await localMkdtemp(join(await realpath(tmpdir()),'lca-commands-'));const dir=seed,nonce='S4_'+randomUUID().replaceAll('-','');
  await writeFile(join(dir,'node-entry.cjs'),"const fs=require('node:fs');if(process.argv[2]!=="+JSON.stringify(nonce)+"||!fs.readFileSync('valid.json','utf8').includes('pass'))process.exit(31);process.stdout.write("+JSON.stringify(nonce+'FILE')+");\n");
  await writeFile(join(dir,'valid.json'),'{"pass":true}\n');await writeFile(join(dir,'invalid.json'),'{no trailing parser fallback\n');
  await writeFile(join(dir,'pass.test.cjs'),"const t=require('node:test');t("+JSON.stringify(nonce+'PASS')+",()=>{});\n");
  await writeFile(join(dir,'fail.test.cjs'),"const t=require('node:test');t("+JSON.stringify(nonce+'FAIL')+",()=>{throw Error('expected synthetic red')});\n");
  const run=(args:string[])=>raw.exec({seed:dir,argv:parseCommand(args,platform).argv,timeoutMs:12000,signal});
  const proof=async(id:CommandId,f:()=>Promise<boolean>)=>{const c=out.find(v=>v.id===id)!;if(signal.aborted)return;
   try{if(await f()){c.available=true;c.evidence='isolated';c.reason='Observed the required behavior in the current native sandbox.';}
   else {c.evidence='failed';c.reason='The actual isolated command did not pass its control.';}}
   catch{c.evidence='failed';c.reason='The native command control could not complete.';}
  };
  await proof('node',async()=>{const r=await run(['node','-e','process.stdout.write('+JSON.stringify(nonce)+');process.exitCode=17']);if(!good(r,17)||r.output.trim()!==nonce)return false;
   const file=await run(['node','./node-entry.cjs',nonce]);return good(file,0)&&file.output.trim()===nonce+'FILE';});
  if(out[0]!.available){
   await proof('json-check',async()=>{const a=await run(['json-check','valid.json']);if(!good(a,0)||a.output.trim()!=='JSON OK valid.json')return false;
    const b=await run(['json-check','invalid.json']);return good(b,1)&&b.output.trim()==='JSON INVALID OR UNREADABLE invalid.json';});
   await proof('node-test',async()=>{const a=await run(['node','--test','pass.test.cjs']);if(!good(a,0)||!a.output.includes(nonce+'PASS'))return false;
    const b=await run(['node','--test','fail.test.cjs']);return good(b,1)&&b.output.includes(nonce+'FAIL');});
  }
  if(platform==='linux'&&cap.checks?.some(c=>c.id==='python3-runtime'&&c.status==='passed')){
    await writeFile(join(dir,'command_probe.py'),"import sys\nfrom pathlib import Path\nif sys.flags.isolated != 1 or sys.flags.no_site != 1 or Path('valid.json').read_text(encoding='utf-8') != '{\"pass\":true}\\n': sys.exit(29)\nsys.stdout.write("+JSON.stringify(nonce)+")\nsys.exit(19)\n");
    await proof('python3',async()=>{const r=await run(['python3','-I','-S','command_probe.py']);return good(r,19)&&r.output.trim()===nonce;});
  }
 }catch{/* all unresolved entries stay unadvertised */}
 finally{if(seed)try{await rm(seed,{recursive:true,force:true});}catch{return commandCatalog(platform,'Synthetic command fixture cleanup not confirmed.');}}
 return out;
}
