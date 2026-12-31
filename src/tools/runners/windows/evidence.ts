import {channel} from 'node:diagnostics_channel';
import type {Frame,Lifecycle} from './transport.js';

// Per-leaf only; the trusted measurements may overlap other entities' clocks and
// are not added to whole-operation wall time. No output, file names, PIDs or identities.
export interface Observation {
 source:'controller'|'broker'; startup:'not_started'|'parent_only'|'tree_confirmed'|'unknown';
 diagnostic:'observed'|'marker_not_received'|'unknown';
 termination:'not_started'|'job_empty'|'process_not_terminated'|'unknown';
 copyMs:number|null;snapshotMs:number|null;processStartMs:number|null;executionMs:number|null;cleanupMs:number|null;
 broker:Lifecycle|null;
}
const perf=channel('local-coding-agent.stage5.performance');
export function observation(notStarted=false):Observation{
 return {source:'controller',startup:notStarted?'not_started':'unknown',diagnostic:notStarted?'marker_not_received':'unknown',
  termination:notStarted?'not_started':'unknown',copyMs:null,snapshotMs:null,processStartMs:null,executionMs:null,cleanupMs:null,broker:null};
}
export function inspect(o:Observation,f:Frame){
 const l=f.lifecycle;o.source='broker';if(!l){o.startup='unknown';o.termination='unknown';o.diagnostic='unknown';return;}
 o.broker=l;o.startup=l.treeMs!==null?'tree_confirmed':l.resumeMs!==null?'parent_only':'not_started';
 o.diagnostic=l.diagnosticMs===null?'marker_not_received':'observed';
 o.termination=l.jobNotEmptyAtLimit?'process_not_terminated':l.jobEmptyMs!==null?'job_empty':
  l.resumeMs===null&&f.kind==='refused'?'not_started':'unknown';
 if(l.runtimeCopyReadyMs!==null&&l.resumeMs!==null)o.processStartMs=l.resumeMs-l.runtimeCopyReadyMs;
 if(l.resumeMs!==null&&l.reapRequestedMs!==null)o.executionMs=l.reapRequestedMs-l.resumeMs;
}
export function publish(o:Observation){for(const phase of ['copyMs','snapshotMs','processStartMs','executionMs','cleanupMs'] as const){
 const durationMs=o[phase];if(durationMs!==null)perf.publish({phase,durationMs});
}}

const lifecycleKeys=['runtimeCopyReadyMs','resumeMs','treeMs','diagnosticMs','stopRequestedMs','reapRequestedMs','jobEmptyMs','releasedMs'] as const;
export function validLifecycle(value:unknown,f?:Pick<Frame,'reaped'|'kind'>):value is Lifecycle {
 if(!value||typeof value!=='object'||Array.isArray(value))return false;
 const l=value as Lifecycle;
 if(Object.keys(l).length!==lifecycleKeys.length+2||l.version!==1||typeof l.jobNotEmptyAtLimit!=='boolean'||lifecycleKeys.some(k=>l[k]!==null&&(!Number.isSafeInteger(l[k])||l[k]!<0||l[k]!>600000)))return false;
 const before=(a:number|null,b:number|null)=>b===null||a!==null&&a<=b;
 return before(l.runtimeCopyReadyMs,l.resumeMs)&&before(l.resumeMs,l.treeMs)&&before(l.reapRequestedMs,l.jobEmptyMs)
  &&(l.resumeMs===null||l.reapRequestedMs===null||l.resumeMs<=l.reapRequestedMs)
  &&(l.resumeMs===null||l.stopRequestedMs===null||l.resumeMs<=l.stopRequestedMs)
  &&(l.stopRequestedMs===null||l.reapRequestedMs===null||l.stopRequestedMs<=l.reapRequestedMs)
  &&(l.treeMs===null||l.reapRequestedMs===null||l.treeMs<=l.reapRequestedMs)
  &&(l.releasedMs===null||lifecycleKeys.every(k=>l[k]===null||l[k]!<=l.releasedMs!))
  &&(!f?.reaped||l.jobEmptyMs!==null)&&(!l.jobNotEmptyAtLimit||l.jobEmptyMs===null)
  &&(f?.kind!=='completed'||l.resumeMs!==null&&l.releasedMs!==null);
}
const phases=['copyMs','snapshotMs','processStartMs','executionMs','cleanupMs'] as const;
/** Narrow copy for the cross-platform public result; never pass through arbitrary metadata. */
export function sanitizeWindowsObservations(input:unknown):Observation[]|null{
 if(!Array.isArray(input)||input.length<1||input.length>257)return null;
 const result:Observation[]=[];
 for(const x of input){
  if(!x||typeof x!=='object'||Array.isArray(x)||Object.keys(x).length!==10||
   !['controller','broker'].includes(x.source)||!['not_started','parent_only','tree_confirmed','unknown'].includes(x.startup)||
   !['observed','marker_not_received','unknown'].includes(x.diagnostic)||!['not_started','job_empty','process_not_terminated','unknown'].includes(x.termination)||
   phases.some(k=>x[k]!==null&&(!Number.isFinite(x[k])||x[k]<0||x[k]>600000)))return null;
  if(x.broker!==null){
   if(!validLifecycle(x.broker)||x.source!=='broker')return null;
   const l=x.broker as Lifecycle;
   const setup=l.runtimeCopyReadyMs!==null&&l.resumeMs!==null?l.resumeMs-l.runtimeCopyReadyMs:null;
   const run=l.resumeMs!==null&&l.reapRequestedMs!==null?l.reapRequestedMs-l.resumeMs:null;
   if(x.processStartMs!==setup||x.executionMs!==run||l.reapRequestedMs!==null&&l.releasedMs!==null&&(x.cleanupMs===null||x.cleanupMs<l.releasedMs-l.reapRequestedMs))return null;
   if(x.startup!==(l.treeMs!==null?'tree_confirmed':l.resumeMs!==null?'parent_only':'not_started')||x.diagnostic!==(l.diagnosticMs===null?'marker_not_received':'observed')||
    l.jobNotEmptyAtLimit&&x.termination!=='process_not_terminated'||(l.jobEmptyMs!==null)!==(x.termination==='job_empty')||!l.jobNotEmptyAtLimit&&x.termination==='process_not_terminated'||
    x.termination==='not_started'&&l.resumeMs!==null)return null;
  }else if(x.source==='broker'?x.startup!=='unknown'||x.termination!=='unknown'||x.diagnostic!=='unknown':
   !['not_started','unknown'].includes(x.startup)||x.termination!==x.startup||x.diagnostic!==(x.startup==='not_started'?'marker_not_received':'unknown'))return null;
  const clean:Observation={source:x.source,startup:x.startup,diagnostic:x.diagnostic,termination:x.termination,copyMs:x.copyMs,snapshotMs:x.snapshotMs,
   processStartMs:x.processStartMs,executionMs:x.executionMs,cleanupMs:x.cleanupMs,broker:x.broker===null?null:{...x.broker}};
  result.push(clean);
 }
 return result;
}
