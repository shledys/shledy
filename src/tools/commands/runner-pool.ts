import type {NativeRunner,NativeResult,RunnerCapabilities} from '../../contracts/index.js';

type Purpose='catalog'|'verify';
const unavailable=():RunnerCapabilities=>({backend:'closed-native-lease',mode:'native',exec:{available:false,reason:'Runner handle closed.'},verify:{available:false,reason:'Runner handle closed.'}});
const refused=():NativeResult=>({kind:'refused',code:'RUNNER_DISPOSED',exitCode:null,output:'Runner handle closed.',changes:[],complete:false});

/** One trusted interactive shell owns this pool. A session owns only its
 * abortable lease, never a global runner. Concurrent equal inquiries share
 * the pending operation; later inquiries re-enter the generation-bound
 * registry. Completed command/OS proofs live only in that backend. */
export function createRunnerPool(make:()=>NativeRunner){
 let runner:NativeRunner|undefined,closing=false,disposed:Promise<void>|undefined;
 const leases=new Set<()=>Promise<void>>(),pending=new Map<Purpose,Promise<RunnerCapabilities>>();
 const get=()=>runner??=make();
 function shared(p:Purpose){
  let job=pending.get(p);
  if(!job){job=Promise.resolve().then(()=>closing||pending.get(p)!==job?unavailable():get().probe(p));pending.set(p,job);
   const finish=()=>{if(pending.get(p)===job)pending.delete(p);};void job.then(finish,finish);}
  return job;
 }
 function lease():NativeRunner{
  const stop=new AbortController(),jobs=new Set<Promise<unknown>>();let released:Promise<void>|undefined;
  const closed=()=>stop.signal.aborted||closing,signal=(s?:AbortSignal)=>s?AbortSignal.any([stop.signal,s]):stop.signal;
  function track<T>(p:Promise<T>){jobs.add(p);const fin=()=>{jobs.delete(p);};void p.then(fin,fin);return p;}
  function release(){if(released)return released;stop.abort('lease disposed');leases.delete(release);
   let physical:Promise<void>|undefined;
   // A cancelled final waiter must not leave an unowned helper still probing.
   if(!closing&&!leases.size&&pending.size){const old=runner;runner=undefined;pending.clear();physical=old?.dispose();}
   return released=Promise.all([physical,Promise.allSettled([...jobs])]).then(()=>{});}
  if(!closing)leases.add(release);
  return {probe:(p:Purpose='catalog')=>closed()?Promise.resolve(unavailable()):track(shared(p).then(c=>closed()?unavailable():structuredClone(c))),
   exec:q=>closed()?Promise.resolve(refused()):track(get().exec({...q,signal:signal(q.signal)})),
   verify:q=>closed()?Promise.resolve(refused()):track(get().verify({...q,signal:signal(q.signal)})),dispose:release};
 }
 return {lease,dispose(){if(disposed)return disposed;closing=true;
  return disposed=Promise.all([runner?.dispose(),...Array.from(leases,release=>release())]).then(()=>{});}};
}
