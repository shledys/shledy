import type {CommandCapability,RunnerCapabilities} from '../../contracts/index.js';
import {commandCatalog} from './index.js';

/** In-memory only, one cache per real backend instance. Never authorizes a
 * launch: the live backend must still validate its mandatory OS boundary.
 * Project files are never a command-proof input (the controls own their seed). */
export function createCommandEvidence(){
 let latest:RunnerCapabilities|undefined,identity:string|undefined,generation=0,pending:Promise<CommandCapability[]>|undefined;
 const clear=()=>{++generation;identity=undefined;pending=undefined;latest=undefined;};
 const observe=(c:RunnerCapabilities)=>{
  if(!c.exec.available||c.mode==='explicit-offline-fixture'){clear();return;}
  const key=JSON.stringify([c.platform,c.arch,c.protocolVersion,c.backend,c.mode,process.version,
   Object.entries(c.versions??{}).sort(([a],[b])=>a.localeCompare(b)),c.exec,
   (c.checks??[]).filter(x=>x.id!=='protected-verify').map(x=>[x.id,x.status,x.detail??null]).sort(([a],[b])=>String(a).localeCompare(String(b)))]);
  if(key!==identity){clear();identity=key;}latest=c;
 };
 return {clear,async capabilities(c:RunnerCapabilities,mode:'catalog'|'verify',prove:()=>Promise<CommandCapability[]>):Promise<RunnerCapabilities>{
  observe(c);if(mode==='verify')return c; // only a protected verify, not an advertisement of any optional command
  const platform=c.platform??process.platform;
  if(!c.exec.available||identity===undefined)return{...c,commands:commandCatalog(platform,c.exec.reason)};
  const ticket=generation;
  try {
   const commands=await(pending??=prove());
   if(generation!==ticket)return{...c,commands:commandCatalog(platform,'Native environment changed during command controls.'),exec:{available:false,reason:'Native environment changed during command controls.'},verify:{available:false,reason:'Native environment changed during command controls.'}};
   const current=latest??c;return{...current,commands:structuredClone(commands),exec:commands.some(x=>x.available)?current.exec:{available:false,reason:'No registered command passed its isolated control.'}};
  }catch(e){if(generation===ticket)clear();throw e;}
 }};
}
