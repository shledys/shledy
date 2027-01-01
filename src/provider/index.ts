import {isCachePolicy,policyFeatures} from '../contracts/cache-policy.js';
import { randomUUID } from 'node:crypto';
import {createServer,request as loopbackRequest} from 'node:http';
import {Readable} from 'node:stream';
import {stage15Sendable} from '../context/stage15-history.js';
import {isStage15Routing,planStage15Routing,stage15LiveRoutingAllowed,type Stage15Routing} from './stage15-routing.js';
import type { CacheObservationV1, BudgetPort, ModelInfo, ModelResult, PreparedRequest, ProviderPort, WireItem } from '../contracts/index.js';
import { AuthService, type AuthVault } from '../auth/service.js';
import type { KeyStore } from '../auth/vault.js';
import { CATALOG, RESPONSES, type Http, createDirectHttp, asFailure, Failure, deadline, httpFailure, readJson, record, safeId } from './http.js';
import { consumeSSE } from './sse.js';
import { CacheWireTracker, observationUsage, serializeOfflineCacheKeyFixture } from './cache-observation.js';
import {DIRECT_SIWC_CACHE_TRANSPORT,isOfflineRoutingMode,serializeDirectSiwcTransport,type OfflineRoutingMode} from './transport-capabilities.js';
export type {OfflineRoutingMode} from './transport-capabilities.js';
const efforts=new Set(['none','minimal','low','medium','high','xhigh','max']);
export const WIRE_NAMESPACE='local';
export function serializeResponsesRequest(r:PreparedRequest):string{
 planStage15Routing(r,false);return serializeResponsesBase(r);
}
/** Full wire serializer shared by live/loopback dispatch and serializer tests.
 * Produces the exact JSON body (with prompt_cache_key when routed) and routing header (session_id). */
export function serializeResponsesWire(r:PreparedRequest,loopback=false,explicit?:string):{body:string;headers:Record<string,string>;plan:ReturnType<typeof planStage15Routing>}{
 const plan=planStage15Routing(r,loopback,explicit);
 const ordinaryWire=serializeResponsesBase(r);
 const body=plan.bodyKey?serializeOfflineCacheKeyFixture(ordinaryWire,plan.bodyKey):ordinaryWire;
 const headers:Record<string,string>=plan.sessionHeader!==undefined?{session_id:plan.sessionHeader}:{};
 return {body,headers,plan};
}
function serializeResponsesBase(r:PreparedRequest):string{
 if(r.stage14!==undefined&&typeof r.stage14!=='boolean'||r.stage14===true&&r.cachePolicy!=='resolved')throw new Failure('stage14_requires_resolved');
 if(r.cachePolicy!==undefined&&!isCachePolicy(r.cachePolicy))throw new Failure('invalid_cache_policy');
 if(!safeId(r.model)||!efforts.has(r.effort))throw new Failure('invalid_model_or_effort');
 if(!Array.isArray(r.input)||!r.input.length||!Array.isArray(r.tools))throw new Failure('invalid_request');
 const names=new Set<string>();const tools=r.tools.map(t=>{
  if(!t||!/^[A-Za-z0-9_-]{1,128}$/.test(t.name)||names.has(t.name)||typeof t.description!=='string'||!record(t.parameters)||t.parameters.type!=='object')throw new Failure('invalid_tool_definition');
  names.add(t.name);return {type:'function',name:t.name,description:t.description,parameters:t.parameters,strict:false};
 });
 for(const i of r.input){
  if(!record(i)||!['message','function_call','function_call_output','reasoning'].includes(i.type))throw new Failure('unsupported_input_type');
  if(i.type==='message'&&(!['user','assistant','developer'].includes(String(i.role))||i.content===undefined))throw new Failure('unsupported_message');
  if(i.type==='function_call'&&(typeof i.name!=='string'||!names.has(i.name)||(i.namespace!==undefined&&i.namespace!==WIRE_NAMESPACE)))throw new Failure('invalid_tool_namespace_or_name');
 }
 // Only route-approved fields; never spread PreparedRequest (contains local journal IDs) or forward arbitrary request options.
 return serializeDirectSiwcTransport({model:r.model,input:r.stage15===true&&r.stage15History===true?stage15Sendable(r.input):r.input,...(tools.length?{tools:[{type:'namespace',name:WIRE_NAMESPACE,description:'Local workspace tools',tools}]}:{}),reasoning:{effort:r.effort},include:['reasoning.encrypted_content'],store:DIRECT_SIWC_CACHE_TRANSPORT.store,stream:DIRECT_SIWC_CACHE_TRANSPORT.stream},r.instructionPlacement);
}
export type PhysicalPostFacts=Readonly<{sessionId:string;turnId:string;attemptId:string;model:string;effort:string}>;
export type ProviderOptions={experimentalRouting?:string;stateDir:string;profile?:string;budget:BudgetPort;memoryOnly?:boolean;
 /** Optional trusted, synchronous shared admission; not an endpoint or routing override. */
 admitPhysicalPost?:(facts:PhysicalPostFacts)=>boolean;
 /** Trusted shared terminal sink. False/throw denies subsequent requests, never rewrites the receipt or refunds an attempt. */
 settlePhysicalPost?:(facts:PhysicalPostFacts,result:ModelResult,elapsedMs:number)=>boolean|void;
 /** In-process synthetic fixtures only. The CLI never accepts transport endpoints, key material, or a testing override. */
 testing?:{fetch:Http;keys?:KeyStore;now?:()=>number;vault?:AuthVault}};
type OfflineRoute={mode:OfflineRoutingMode;identifier:(sessionId:string)=>string};
// The only constructor options eligible for unsupported experiments are minted in this
// module by the closed fake fixture factory below. Never interpret JSON/env/config as
// capability. These fixture maps are independent of the explicit Stage15 host mode.
const offlineRoutes=new WeakMap<ProviderOptions,OfflineRoute>();
const stage15LoopbackRoutes=new WeakMap<ProviderOptions,(id:string,sessionId:string,mode:Stage15Routing)=>void>();
const positive=(v:unknown)=>typeof v==='number'&&Number.isSafeInteger(v)&&v>0?v:undefined;
export class SiwcProvider implements ProviderPort{
 private readonly auth:AuthService;private readonly http:Http;private session=new AbortController();private closing=false;private disposed=false;
 private closeWhenDrained?:Promise<void>;private readonly active=new Set<Promise<unknown>>();
 private readonly closePool:()=>void;
 private cache?:CacheWireTracker;
 private sharedBlocked?:string;
 private readonly stage16Bindings=new Map<string,{id:string;mode:Stage15Routing}>();
 private readonly stage16Owners=new Map<string,string>();
 private readonly offlineRoute?:OfflineRoute;
 private readonly stage15Loopback?: (id:string,sessionId:string,mode:Stage15Routing)=>void;
 private forgetComparisons():void{this.cache?.clear();this.cache=undefined;this.stage16Bindings.clear();this.stage16Owners.clear();}
 private observeQuietly(o:CacheObservationV1):void{
  // Diagnostic failure must not reclassify a response, send a retry, or release a permit.
  try{this.options.budget.recordCacheObservation?.(o);}catch{/* no payload/error logging */}
 }
 constructor(private readonly options:ProviderOptions, makeDirectTransport:typeof createDirectHttp=createDirectHttp){
  if(options.settlePhysicalPost&&!options.admitPhysicalPost)throw new Failure('invalid_global_admission_hooks');
  this.offlineRoute=offlineRoutes.get(options);this.stage15Loopback=stage15LoopbackRoutes.get(options);
  const transport=options.testing?{fetch:options.testing.fetch,dispose:()=>{}}:makeDirectTransport();this.http=transport.fetch;this.closePool=transport.dispose;this.auth=new AuthService({stateDir:options.stateDir,profile:options.profile??'default',budget:options.budget,http:this.http,now:options.testing?.now??Date.now,keys:options.testing?.keys,memoryOnly:options.memoryOnly,testVault:options.testing?.vault});
 }
 stage15RoutingAllowed(mode:Stage15Routing):boolean{return this.stage15Loopback?isStage15Routing(mode):stage15LiveRoutingAllowed(mode,this.options.experimentalRouting);}
 private tracked<T>(fn:()=>Promise<T>):Promise<T>{
  // Add before running user callbacks, so dispose called by a callback also sees this operation.
  const p=Promise.resolve().then(fn);this.active.add(p);
  void p.then(()=>this.active.delete(p),()=>this.active.delete(p));return p;
 }
 dispose():Promise<void>{
  if(!this.closeWhenDrained){
   this.disposed=true;this.session.abort();
   this.closeWhenDrained=Promise.allSettled([...this.active]).then(()=>{this.forgetComparisons();this.auth.releaseMemory();this.closePool();});
  }return this.closeWhenDrained;
 }
 login(opts:Parameters<ProviderPort['login']>[0]={}):Promise<void>{
  if(this.closing||this.disposed)return Promise.reject(new Failure(this.disposed?'provider_disposed':'logout_in_progress'));
  const signal=opts?.signal?AbortSignal.any([opts.signal,this.session.signal]):this.session.signal;
  return this.tracked(()=>this.auth.login({...opts,signal}));
 }
 logout():Promise<void>{
  if(this.closing||this.disposed)return Promise.reject(new Failure(this.disposed?'provider_disposed':'logout_in_progress'));
  this.closing=true;this.session.abort();const others=[...this.active];
  // Explicit logout is the only path which calls the revocation endpoint.
  return this.tracked(async()=>{try{await Promise.allSettled(others);await this.auth.logout();}
   finally{this.forgetComparisons();if(!this.disposed)this.session=new AbortController();this.closing=false;}});
 }
 listModels(sessionId=this.auth.control,callerSignal?:AbortSignal):Promise<ModelInfo[]>{
  if(this.closing||this.disposed)return Promise.reject(new Failure(this.disposed?'provider_disposed':'logout_in_progress'));
  return this.tracked(()=>this.listOwned(sessionId,callerSignal));
 }
 private async listOwned(sessionId:string,callerSignal?:AbortSignal):Promise<ModelInfo[]>{
  if(this.closing)throw new Failure('logout_in_progress');
  const signal=deadline(callerSignal?AbortSignal.any([callerSignal,this.session.signal]):this.session.signal,30000);
  const t=await this.auth.access(sessionId,signal);signal.throwIfAborted();
  this.options.budget.countEvent(sessionId,'catalog',randomUUID());
  const r=await this.http(CATALOG,{method:'GET',headers:{authorization:'Bearer '+t,accept:'application/json'},signal});if(!r.ok)throw await httpFailure(r,[t],signal);
  const d=await readJson(r,2*1024*1024,signal);if(!record(d)||!Array.isArray(d.models))throw new Failure('invalid_model_catalog');
  const out:ModelInfo[]=[],found=new Set<string>();
  for(const m of d.models){if(!record(m)||m.visibility!=='list'||!safeId(m.slug)||typeof m.slug!=='string'||typeof m.display_name!=='string'||found.has(m.slug))continue;
   found.add(m.slug);const x:ModelInfo={slug:m.slug,displayName:m.display_name.replace(/[\x00-\x1f\x7f]/gu,' ').slice(0,150)};
   const w=positive(m.context_window),mi=positive(m.max_input_tokens),mo=positive(m.max_output_tokens);
   if(w)x.contextWindow=w;if(mi)x.maxInputTokens=mi;if(mo)x.maxOutputTokens=mo;
   if(Array.isArray(m.supported_reasoning_levels)){const e=m.supported_reasoning_levels.map(a=>record(a)?a.effort:a).filter((a):a is string=>typeof a==='string'&&efforts.has(a));if(e.length)x.efforts=[...new Set(e)];}
   out.push(x);
  }return out;
 }
 stream(req:PreparedRequest,signal?:AbortSignal,onEvent?:(e:WireItem)=>void):Promise<ModelResult>{
  if(this.closing||this.disposed)return Promise.resolve({status:'failed',code:this.disposed?'provider_disposed':'logout_in_progress',usage:null});
  return this.tracked(()=>this.streamOwned(req,signal,onEvent));
 }
 private async streamOwned(req:PreparedRequest,signal?:AbortSignal,onEvent?:(e:WireItem)=>void):Promise<ModelResult>{
  let observation:CacheObservationV1|undefined,attemptId:string|undefined,globalFacts:PhysicalPostFacts|undefined,globalStart:number|undefined;let result:ModelResult={status:'interrupted',code:'stream_interrupted',usage:null};
  const combined=deadline(signal?AbortSignal.any([signal,this.session.signal]):this.session.signal,20*60*1000);
  try{
   if(this.closing)throw new Failure('logout_in_progress');if(this.sharedBlocked)throw new Failure(this.sharedBlocked);if(combined.aborted)throw new Failure('aborted');
   const serializedWire=serializeResponsesWire(req,!!this.stage15Loopback,this.options.experimentalRouting);
   const plan=serializedWire.plan;
   if(req.stage16===true&&plan.uuid){
    const owner=req.scope.sessionId,old=this.stage16Bindings.get(owner),known=this.stage16Owners.get(plan.uuid);
    if(known!==undefined&&known!==owner||old&&(old.id!==plan.uuid||old.mode!==plan.mode))throw new Failure('stage16_session_binding_conflict');
    if(!old){if(this.stage16Bindings.size>=1024)throw new Failure('stage16_session_binding_limit');this.stage16Bindings.set(owner,{id:plan.uuid,mode:plan.mode});this.stage16Owners.set(plan.uuid,owner);}
   }
   if(req.stage15===true&&this.offlineRoute)throw new Failure('stage15_fixture_mismatch');
   if(this.stage15Loopback){if(req.stage15!==true||!plan.uuid)throw new Failure('stage15_fixture_mismatch');this.stage15Loopback(plan.uuid,req.scope.sessionId,plan.mode);}
   // Only an exact host opt-in admits the experimental direct mode.
   // Never retry a rejected option with a different configuration.
   const f=this.offlineRoute,uuid=f&&f.mode!=='none'?f.identifier(req.scope.sessionId):undefined;
   const bodyKey=plan.bodyKey??(uuid&&(f?.mode==='key'||f?.mode==='both')?uuid:undefined);
   const wire=plan.bodyKey?serializedWire.body:bodyKey?serializeOfflineCacheKeyFixture(serializedWire.body,bodyKey):serializedWire.body;
   const sessionHeader=plan.sessionHeader??(uuid&&(f?.mode==='header'||f?.mode==='both')?uuid:undefined);
   const tok=await this.auth.access(req.scope.sessionId,combined);
   // Fingerprint the final wire, not PreparedRequest. Do the linear work outside
   // the grant-to-dispatch window. An optional diagnostic cannot stop a valid send.
   let capture:ReturnType<CacheWireTracker['prepare']>|undefined;
   if(this.options.budget.recordCacheObservation)try{capture=(this.cache??=new CacheWireTracker()).prepare(wire,sessionHeader,policyFeatures(req.cachePolicy).resolved,req.stage14===true||req.stage15===true);}catch{/* no retained content */}
   if(combined.aborted)throw new Failure('aborted');
   const id=randomUUID();const permit=this.options.budget.reserve({sessionId:req.scope.sessionId,turnId:req.scope.turnId,attemptId:id,eventId:req.protocolEventId,retry:req.dispatchDiagnostic==='retry'||req.dispatchDiagnostic==='resume-retry'});
   if(!permit.allowed){return {status:'failed',code:permit.reason==='subscription'?'subscription_sharing_usage_limit_exceeded':permit.reason,message:permit.usageUrl,usage:null};}
   attemptId=id; // no await between grant, trusted global admission and dispatch; never automatic replay
   if(this.options.admitPhysicalPost){
    const facts=Object.freeze({sessionId:req.scope.sessionId,turnId:req.scope.turnId,attemptId:id,model:req.model,effort:req.effort}),start=performance.now();
    let allowed=false;try{allowed=this.options.admitPhysicalPost(facts)===true;}catch{/* fail closed */}
    if(!allowed){this.sharedBlocked='stage15_global_admission_denied';result={status:'failed',code:this.sharedBlocked,usage:null};return result;}
    globalFacts=facts;globalStart=start;
   }
   if(capture)try{observation=capture(req,id,permit.sequence);}catch{/* comparison unavailable */}
   // The monotonic clock is sampled here, after potentially expensive shape comparisons.
   // No disk, auth or network callbacks between this observation and the single POST.
   if(observation?.wire?.stage14)this.cache?.markDispatch(observation);
   const dispatched=this.http(RESPONSES,{method:'POST',headers:{authorization:'Bearer '+tok,accept:'text/event-stream','content-type':'application/json',...(sessionHeader!==undefined?{session_id:sessionHeader}:{})},body:wire,signal:combined});
   // No disk callback between the grant and actual dispatch. The ledger already
   // owns the sole reservation; observations only annotate that same attempt.
   if(observation)this.observeQuietly(observation);
   try{onEvent?.({type:'dispatched'});}catch{}
   const rsp=await dispatched;
   const fields:Record<string,string>={};
   for(const name of ['x-ratelimit-remaining-requests','x-ratelimit-reset-requests','x-ratelimit-remaining-tokens','x-ratelimit-reset-tokens','retry-after']){
    const val=rsp.headers.get(name);
    if(val&&/^[0-9dhms.]{1,36}$/.test(val))fields[name]=val;
   }
   // Allowlist numeric window metadata only. These headers are optional on SIWC.
   for(const slot of ['primary','secondary']){
    for(const metric of ['used-percent','window-minutes','reset-at']){
     const name='x-codex-'+slot+'-'+metric;
     const value=rsp.headers.get(name);
     if(value&&/^\d{1,10}(?:\.\d{1,6})?$/.test(value))fields[name]=value;
    }
   }
   try{onEvent?.({type:'limits',fields});}catch{}
   const secrets=[tok,...(bodyKey?[bodyKey]:[]),...(sessionHeader?[sessionHeader]:[])];
   if(!rsp.ok){const f=await httpFailure(rsp,secrets,combined);result={status:'failed',code:f.code,message:f.message,httpStatus:f.status,usage:null};}
   else result=await consumeSSE(rsp,combined,onEvent,secrets,req.stage14===true||req.stage15===true?{stage14:true,...(req.stage16===true?{stage16:true}:{})}:undefined);
   if(req.stage16===true&&(result.observedModel!==undefined&&result.observedModel!==req.model||result.observedEffort!==undefined&&result.observedEffort!==req.effort)){
    this.sharedBlocked='stage16_model_mismatch';result={status:'failed',code:this.sharedBlocked,usage:result.usage,responseId:result.responseId,...(result.usageInvalid?{usageInvalid:true}:{}),...(result.observedModel!==undefined?{observedModel:result.observedModel}:{}),...(result.observedEffort!==undefined?{observedEffort:result.observedEffort}:{})};
   }
  }catch(e){const f=asFailure(e);result={status:attemptId?'interrupted':'failed',code:combined.aborted?'aborted':f.code,message:f.message,httpStatus:f.status,usage:null};}
  finally{
   if(observation?.wire?.stage14)this.cache?.finishAttempt(observation);
   try{if(attemptId)this.options.budget.settle(attemptId,{outcome:result.status==='interrupted'?'unknown':result.status,code:result.status==='completed'?undefined:result.code,usage:result.usage,...(result.usageInvalid?{usageInvalid:true}:{}),responseId:result.responseId,eventId:req.protocolEventId});}
   catch(e){this.sharedBlocked??='stage16_local_settlement_unknown';throw e;}
   finally{
    if(globalFacts&&globalStart!==undefined&&this.options.settlePhysicalPost){
     try{if(this.options.settlePhysicalPost(globalFacts,result,Math.max(0,performance.now()-globalStart))===false)this.sharedBlocked??='stage16_global_settlement_denied';}
     catch{this.sharedBlocked??='stage16_global_settlement_unknown';}
    }
   }
   if(observation)this.observeQuietly({...observation,usage:observationUsage(result.usage)});
  }return result;
 }
}

/** The unsupported experiment has its own closed, volatile transport. It has no login,
 * logout, network callback, key store, environment lookup, account credentials, or filesystem.
 * Use synthetic requests only. Public observations contain no request bodies/values/IDs. */
export function createOfflineRoutingFixture(mode:OfflineRoutingMode){
 if(!isOfflineRoutingMode(mode))throw new Failure('invalid_offline_variant');
 type Capture={body:string;base:string;key:string|null;header:string|null;method:string;endpoint:boolean;headers:string[];bytes:number;profile:string};
 // Private within this fixture, never stored or printed. Hard bounds make it a small diagnostic.
 const captures:Capture[]=[],ids=new Map<string,string>();let fail=false,posts=0,catalogs=0;
 const uuidOK=(x:unknown)=>typeof x==='string'&&/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(x);
 const token='offline-routing-credential';
 const vault:AuthVault={
  releaseMemory(){},async eraseUnreadable(){throw Error('OFFLINE_FIXTURE_NO_VAULT');},
  async use(_profile,_memory,_create,fn){return (await fn({generation:1,hostId:'offline-fixture-host',reg:{clientId:'offline-fixture-client',subjectHash:'synthetic-subject'},
    tokens:{access:token,refresh:null,idToken:'offline-fixture-id',nonce:'offline-fixture-nonce',scopes:['chatgpt.tokens.use.direct'],expires:2000000000000,earliestRefresh:0}})).value;}
 };
 const identity=(profile:string,sessionId:string)=>{const k=JSON.stringify([profile,sessionId]);let v=ids.get(k);if(!v){if(ids.size>=128)throw Error('OFFLINE_FIXTURE_LIMIT');v=randomUUID();ids.set(k,v);}return v;};
 function open(budget:BudgetPort,profile='fixture'):Pick<ProviderPort,'stream'|'listModels'|'dispose'>{
  // The fixture never takes a caller-supplied fetch, token, callback, host, or vault.
  const fetch:Http=async(url,init)=>{
   if(url===CATALOG&&init.method==='GET'){catalogs++;return Response.json({models:[{slug:'gpt-6.2-sol',display_name:'Synthetic selected model',visibility:'list',supported_reasoning_levels:['medium']}]});}
   if(url!==RESPONSES||init.method!=='POST'||init.headers?.authorization!=='Bearer '+token||typeof init.body!=='string')throw Error('OFFLINE_FIXTURE_ROUTE_REFUSED');
   if(captures.length>=64||Buffer.byteLength(init.body)>1024*1024)throw Error('OFFLINE_FIXTURE_LIMIT');
   const body=JSON.parse(init.body) as Record<string,unknown>,{prompt_cache_key,...base}=body,key=typeof prompt_cache_key==='string'?prompt_cache_key:null;
   const header=init.headers?.session_id??null;
   captures.push({body:init.body,base:JSON.stringify(base),key,header,method:init.method,endpoint:url===RESPONSES,headers:Object.keys(init.headers??{}).sort(),bytes:Buffer.byteLength(init.body),profile});posts++;
   if(fail){fail=false;return Response.json({error:{code:'invalid_request_error'}},{status:400});}
   return new Response('data: '+JSON.stringify({type:'response.completed',response:{id:'routing-fixture-response-'+posts,status:'completed',output:[],usage:{input_tokens:1024,input_tokens_details:{cached_tokens:0},output_tokens:8}}})+'\n\n',{headers:{'content-type':'text/event-stream'}});
  };
  const opts:ProviderOptions={stateDir:'volatile-routing-fixture-no-disk',profile,budget,memoryOnly:true,testing:{fetch,vault,now:()=>1000}};
  offlineRoutes.set(opts,{mode,identifier:id=>identity(profile,id)});
  const p=new SiwcProvider(opts,()=>{throw Error('OFFLINE_FIXTURE_LIVE_CONSTRUCTION');});
  return {stream:p.stream.bind(p),listModels:p.listModels.bind(p),dispose:p.dispose.bind(p)};
 }
 function at(n:number){if(!Number.isSafeInteger(n)||n<0||n>=captures.length)throw Error('OFFLINE_FIXTURE_INDEX');return captures[n]!;}
 function prefix(a:string,b:string){const A=Buffer.from(a),B=Buffer.from(b);let n=0;while(n<A.length&&n<B.length&&A[n]===B[n])n++;return n;}
 return {open,failNext(){fail=true;},counts:()=>({posts,catalogs}),clear(){captures.length=0;ids.clear();},
  inspect(n:number,expected:PreparedRequest){
   const x=at(n),parsed=JSON.parse(x.base) as Record<string,unknown>;
   const expectedBody=serializeResponsesRequest(expected);
   return {method:x.method,publicResponsesEndpoint:x.endpoint,bodyFieldNames:Object.keys(JSON.parse(x.body)).sort(),headerNames:[...x.headers],
    wireBytes:x.bytes,unchangedBase:x.base===expectedBody,modelMatches:parsed.model===expected.model,effortMatches:record(parsed.reasoning)&&parsed.reasoning.effort===expected.effort,storeFalse:parsed.store===false,streamTrue:parsed.stream===true,
    keyPresent:x.key!==null,headerPresent:x.header!==null,keyUuid:x.key===null?null:uuidOK(x.key),headerUuid:x.header===null?null:uuidOK(x.header),
    sameIdentifier:x.key!==null&&x.header!==null?x.key===x.header:null};
  },compare(a:number,b:number){
   const x=at(a),y=at(b),A=JSON.parse(x.base),B=JSON.parse(y.base);let common=0;
   while(common<A.input.length&&common<B.input.length&&JSON.stringify(A.input[common])===JSON.stringify(B.input[common]))common++;
   return {rawCommonBytes:prefix(x.body,y.body),commonInputItems:common,previousInputItems:A.input.length,
    toolsStable:JSON.stringify(A.tools)===JSON.stringify(B.tools),settingsStable:JSON.stringify({...A,input:null,tools:null})===JSON.stringify({...B,input:null,tools:null}),
    baseEqual:x.base===y.base,keyStable:x.key!==null&&y.key!==null?x.key===y.key:null,headerStable:x.header!==null&&y.header!==null?x.header===y.header:null};
  }};
}

/**
 * Closed Stage15 diagnostic. The only capability permitting the unconfirmed
 * routing pair creates and owns a real ephemeral IPv4 loopback server. There is
 * no endpoint, arbitrary fetch, auth profile, vault, callback, or live credential
 * argument. Captured values never leave this object; inspection reports equality,
 * presence, shape, size and counters only. No claim about upstream support/hits.
 */
export async function createStage15LoopbackFixture(){
 const syntheticToken='stage15-loopback-only';
 type Capture={wire:string;withoutKey:string;key:string|null;header:string|null;names:string[];auth:boolean};
 type Reply='positive'|'zero'|'missing'|'duplicate'|'drop'|'hold'|'reject';
 const posts:Capture[]=[],queue:Reply[]=[],ownerIds=new Map<string,{id:string;mode:Stage15Routing}>(),idOwners=new Map<string,string>();
 const providers=new Set<SiwcProvider>();let closed=false,lastResponse=0,maxGrants=64,grants=0;
 const terminal=(id:number,usage:unknown)=>'data: '+JSON.stringify({type:'response.completed',response:{id:'stage15-mock-'+id,status:'completed',output:[],usage}})+'\n\n';
 const sseHeader={'content-type':'text/event-stream','connection':'close'};
 const server=createServer(async(req,res)=>{try{
  if(closed||req.socket.remoteAddress!=='127.0.0.1'||req.method!=='POST'||req.url!=='/v1/responses'||req.headers.authorization!=='Bearer '+syntheticToken||posts.length>=64){res.destroy();return;}
  const parts:Buffer[]=[];let len=0;for await(const c of req){const b=Buffer.from(c);len+=b.length;if(len>1024*1024){res.destroy();return;}parts.push(b);}
  const wire=Buffer.concat(parts).toString('utf8'),obj=JSON.parse(wire) as Record<string,unknown>,{prompt_cache_key,...base}=obj;
  const key=typeof prompt_cache_key==='string'?prompt_cache_key:null,header=typeof req.headers.session_id==='string'?req.headers.session_id:null;
  posts.push({wire,withoutKey:JSON.stringify(base),key,header,names:Object.keys(req.headers).sort(),auth:true});
  const reply=queue.shift()??'positive';
  if(reply==='reject'){res.writeHead(400,{'content-type':'application/json'});res.end(JSON.stringify({error:{code:'invalid_request_error',param:'prompt_cache_key'}}));return;}
  res.writeHead(200,sseHeader);
  const usage={input_tokens:11000,input_tokens_details:{cached_tokens:7168},output_tokens:81,output_tokens_details:{reasoning_tokens:7}};
  if(reply==='hold'||reply==='drop'){res.write('data: '+JSON.stringify({type:'response.created',response:{id:'stage15-interrupted-'+posts.length}})+'\n\n');if(reply==='drop')res.end();return;}
  if(reply==='duplicate'){res.end(terminal(lastResponse,usage));return;}
  const id=++lastResponse;
  if(reply==='zero')res.end(terminal(id,{...usage,input_tokens_details:{cached_tokens:0}}));
  else if(reply==='missing')res.end(terminal(id,{input_tokens:11000,output_tokens:81}));
  else res.end(terminal(id,usage));
 }catch{res.destroy();}});
 await new Promise<void>((resolve,reject)=>{server.once('error',reject);server.listen(0,'127.0.0.1',resolve);});
 const address=server.address();if(!address||typeof address==='string'){server.close();throw new Failure('stage15_loopback_unavailable');}
 const port=address.port;
 const fetch:Http=async(url,i)=>{
  if(closed||url!==RESPONSES||i.method!=='POST'||typeof i.body!=='string'||i.headers?.authorization!=='Bearer '+syntheticToken)throw new Failure('stage15_loopback_route_refused');
  return new Promise<Response>((resolve,reject)=>{
   const req=loopbackRequest({hostname:'127.0.0.1',port,path:'/v1/responses',method:'POST',agent:false,headers:i.headers,signal:i.signal},res=>{
    const headers=new Headers();for(const [k,v] of Object.entries(res.headers))if(typeof v==='string')headers.set(k,v);
    resolve(new Response(Readable.toWeb(res) as ReadableStream<Uint8Array<ArrayBuffer>>,{status:res.statusCode??502,headers}));});
   req.once('error',()=>reject(new Failure(i.signal?.aborted?'aborted':'stage15_loopback_failure')));req.end(i.body);
  });
 };
 const vault:AuthVault={releaseMemory(){},async eraseUnreadable(){throw new Failure('stage15_loopback_vault_refused');},
  async use(_p,_m,_c,fn){return (await fn({generation:1,hostId:'stage15-loopback-host',reg:{clientId:'stage15-loopback-registration',subjectHash:'fixture'},
   tokens:{access:syntheticToken,refresh:null,idToken:'fixture',nonce:'fixture',scopes:['chatgpt.tokens.use.direct'],expires:2000000000000,earliestRefresh:0}})).value;}};
 function open(budget:BudgetPort,profile='fixture'):Pick<ProviderPort,'stream'|'dispose'|'stage15RoutingAllowed'>{
  if(closed||providers.size>=32)throw new Failure('stage15_loopback_limit');
  const options:ProviderOptions={stateDir:'volatile-stage15-loopback-no-disk',profile,budget,memoryOnly:true,testing:{fetch,vault,now:()=>1000},
   admitPhysicalPost:()=>{if(grants>=maxGrants)return false;grants++;return true;}};
  stage15LoopbackRoutes.set(options,(id,session,mode)=>{
   const owner=JSON.stringify([profile,session]),old=ownerIds.get(owner);
   if(idOwners.has(id)&&idOwners.get(id)!==owner||old&&(old.id!==id||old.mode!==mode))throw new Failure('stage15_session_binding_conflict');
   if(!old){if(ownerIds.size>=64)throw new Failure('stage15_loopback_limit');ownerIds.set(owner,{id,mode});idOwners.set(id,owner);}
  });
  const p=new SiwcProvider(options,()=>{throw new Failure('stage15_loopback_live_transport_refused');});providers.add(p);
  return {stream:p.stream.bind(p),dispose:p.dispose.bind(p),stage15RoutingAllowed:p.stage15RoutingAllowed.bind(p)};
 }
 const at=(n:number)=>{if(!Number.isSafeInteger(n)||n<0||!posts[n])throw new Failure('stage15_loopback_index');return posts[n]!;};
 return {open,reply(next:Reply){if(!['positive','zero','missing','duplicate','drop','hold','reject'].includes(next)||queue.length>=64)throw new Failure('stage15_loopback_bad_reply');queue.push(next);},
  setGrantLimit(n:number){if(!Number.isSafeInteger(n)||n<grants||n>64)throw new Failure('stage15_loopback_bad_limit');maxGrants=n;},
  counts:()=>({posts:posts.length,authorized:grants}),
  inspect(n:number,expected:PreparedRequest){const x=at(n),plan=planStage15Routing(expected,true);
   return {wireBytes:Buffer.byteLength(x.wire),baseEqual:x.withoutKey===serializeResponsesBase(expected),keyPresent:x.key!==null,headerPresent:x.header!==null,
    keyExpected:plan.bodyKey===undefined?x.key===null:x.key===plan.bodyKey,headerExpected:plan.sessionHeader===undefined?x.header===null:x.header===plan.sessionHeader,
    sameIdentifier:x.key===null||x.header===null?null:x.key===x.header,syntheticAuth:x.auth,headerNames:[...x.names]};},
  compare(a:number,b:number){const x=at(a),y=at(b);return {baseEqual:x.withoutKey===y.withoutKey,keyStable:x.key===null||y.key===null?null:x.key===y.key,headerStable:x.header===null||y.header===null?null:x.header===y.header};},
  async waitForPosts(n:number){const until=performance.now()+3000;while(posts.length<n){if(closed||performance.now()>=until)throw new Failure('stage15_loopback_post_timeout');await new Promise(r=>setTimeout(r,5));}},
  async close(){if(closed)return;closed=true;await Promise.allSettled([...providers].map(p=>p.dispose()));server.closeAllConnections();await new Promise<void>(r=>server.close(()=>r()));posts.length=0;queue.length=0;ownerIds.clear();idOwners.clear();providers.clear();}
 };
}
