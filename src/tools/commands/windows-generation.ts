import {createHash} from 'node:crypto';
import {open,realpath} from 'node:fs/promises';
import {release,tmpdir} from 'node:os';
import {installed} from '../runners/windows/transport.js';
import type {BackendStamp} from './backend-generation.js';
/** This is not a probe result. Rebind the real LPAC/Job preflight to the
 * current trusted broker (including its compiled policy), exact Node bytes
 * and selected OS/path context. No timestamps alone authorize reuse. The
 * real broker still attests token, runtime-copy hash, Job and cleanup on each
 * launch. Never log path/environment data or persist a positive decision. */
export async function windowsGeneration():Promise<BackendStamp|null>{
 try{
  const install=await installed(),node=await realpath(process.execPath),system=process.env.SystemRoot;
  if(!system||!/^[A-Za-z]:[\\/]/.test(system))return null;
  const file=await open(node,'r');let runtime:string;
  try{const st=await file.stat({bigint:true});if(!st.isFile()||st.nlink!==1n||st.size<1024n||st.size>1024n*1024n*1024n)return null;
   const hash=createHash('sha256'),buf=Buffer.allocUnsafe(256*1024);let at=0;
   while(at<Number(st.size)){const n=await file.read(buf,0,Math.min(buf.length,Number(st.size)-at),at);if(!n.bytesRead)return null;hash.update(buf.subarray(0,n.bytesRead));at+=n.bytesRead;}
   const end=await file.stat({bigint:true});if(end.size!==st.size||end.ctimeNs!==st.ctimeNs||end.mtimeNs!==st.mtimeNs)return null;runtime=hash.digest('hex');
  }finally{await file.close();}
  const helper=install.identity,key=createHash('sha256').update(JSON.stringify(['windows-lpac-v1-stage6',helper,runtime,install.dir,node,process.version,process.versions.uv,process.versions.modules,release(),await realpath(system),await realpath(tmpdir())])).digest('hex');
  return{key,helper,runtime};
 }catch{return null;}
}
