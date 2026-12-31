import type {NativeRunner} from '../../contracts/index.js';
export type BackendStamp={key:string;helper:string;runtime:string};
export type BackendGeneration={stamp:BackendStamp;runner:NativeRunner};
/** A generation is an in-process owner, never a transferable permission. Its
 * previous owner is retired on null, change, or close (including active jobs).
 * Selection is serialized so an older asynchronous read cannot reinstate a
 * retired backend. Per-execution policy in the native broker remains mandatory. */
export function createBackendGenerations(readStamp:()=>Promise<BackendStamp|null>,make:()=>Promise<NativeRunner|null>){
 let active:BackendGeneration|null=null,closed=false,tail=Promise.resolve(),exit:Promise<void>|undefined;
 const drains=new Set<Promise<void>>();let cleanupFailed=false;
 function retire(){const prev=active;active=null;if(!prev)return;
  const p=Promise.resolve().then(()=>prev.runner.dispose());drains.add(p);void p.then(()=>drains.delete(p),()=>{drains.delete(p);cleanupFailed=true;});}
 function select(){const p=tail.then(async()=>{
  if(closed||cleanupFailed)return null;let stamp:BackendStamp|null;try{stamp=await readStamp();}catch{stamp=null;}
  if(closed||!stamp){retire();return null;}
  if(active&&active.stamp.key===stamp.key&&active.stamp.helper===stamp.helper&&active.stamp.runtime===stamp.runtime)return active;
  retire();await Promise.allSettled([...drains]);if(closed||cleanupFailed)return null;
  const r=await make();if(!r)return null;
  if(closed){await r.dispose();return null;}return active={stamp,runner:r};
 });tail=p.then(()=>{},()=>{});return p;}
 return{select,current:(g:BackendGeneration)=>!closed&&active===g,close(){if(exit)return exit;closed=true;retire();
  return exit=tail.then(async()=>{retire();await Promise.allSettled([...drains]);if(cleanupFailed)throw Error('NATIVE_RUNNER_CLEANUP_FAILED');});}};
}
