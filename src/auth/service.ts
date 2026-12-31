import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { createLocalJWKSet, jwtVerify, type JSONWebKeySet } from 'jose';
import type { BudgetPort } from '../contracts/index.js';
import { AUTH, DISCOVERY, ISSUER, JWKS, REVOKE, RESOURCE, TOKEN, Failure, asFailure, deadline, httpFailure, readJson, record, type Http } from '../provider/http.js';
import { PLAN, authorize, same } from './loopback.js';
import { digest, Vault, type Tokens, type Registration, type KeyStore } from './vault.js';

const TERMINAL_REFRESH=new Set(['invalid_grant','invalid_refresh_token','token_expired','refresh_token_expired','refresh_token_invalidated','refresh_token_reused']);
const str=(v:unknown,max=131072):v is string=>typeof v==='string'&&v.length>0&&v.length<=max&&!/[\x00-\x20\x7f]/u.test(v);
function scopeList(v:unknown){return typeof v==='string'?[...new Set(v.split(/\s+/).filter(Boolean))]:[];}
function exp(x:unknown):number{if(typeof x!=='number'||!Number.isSafeInteger(x)||x<=0||x>86400*32)throw new Failure('invalid_token_expiry');return x*1000;}
function earliest(x:unknown):number{if(typeof x==='number'&&Number.isFinite(x))return x>1e12?x:x*1000;if(typeof x==='string'&&x.length<100){const t=Date.parse(x);if(Number.isFinite(t))return t;}return 0;}
/** Synthetic tests can supply a volatile registration; normal construction always uses the protected vault. */
export type AuthVault = Pick<Vault, 'use'|'releaseMemory'|'eraseUnreadable'>;
export class AuthService{
 private readonly vault:AuthVault;private memory=false;
 constructor(private readonly opts:{stateDir:string;profile:string;budget:BudgetPort;http:Http;now:()=>number;keys?:KeyStore;memoryOnly?:boolean;testVault?:AuthVault}){
  if(!/^[A-Za-z0-9_-]{1,64}$/.test(opts.profile))throw new Failure('invalid_auth_profile');
  this.memory=!!opts.memoryOnly;this.vault=opts.testVault??new Vault(opts.stateDir,opts.keys);
 }
 releaseMemory():void{this.vault.releaseMemory();}
 get control(){return 'control:'+this.opts.profile;}
 private async call(url:string,session:string,form?:URLSearchParams,signal?:AbortSignal):Promise<Response>{
  const s=deadline(signal,20_000);if(s.aborted)throw new Failure('aborted');this.opts.budget.countEvent(session,'oauth',randomUUID());
  let r:Response;try{r=await this.opts.http(url,{method:form?'POST':'GET',headers:form?{'content-type':'application/x-www-form-urlencoded',accept:'application/json'}:{accept:'application/json'},body:form?.toString(),signal:s});}
  catch{throw new Failure(s.aborted?'aborted':'network_failure');}
  if(!r.ok){const sensitive=['code','code_verifier','refresh_token','token'].map(k=>form?.get(k)).filter((s):s is string=>typeof s==='string'&&s.length>0);throw await httpFailure(r,sensitive,s);}return r;
 }
 private async discover(session:string,signal?:AbortSignal){
  const d=await readJson(await this.call(DISCOVERY,session,undefined,signal),undefined,signal);
  // Fail closed if discovery moves endpoints; do not send credentials to an inferred or redirected route.
  if(!record(d)||d.issuer!==ISSUER||d.authorization_endpoint!==AUTH||d.token_endpoint!==TOKEN||d.jwks_uri!==JWKS||d.revocation_endpoint!==REVOKE||!Array.isArray(d.id_token_signing_alg_values_supported)||!d.id_token_signing_alg_values_supported.includes('RS256'))throw new Failure('unexpected_oidc_configuration');
 }
 private async identity(jwt:string,id:string,nonce:string,session:string,signal?:AbortSignal,isRefresh=false):Promise<string>{
  const doc=await readJson(await this.call(JWKS,session,undefined,signal),undefined,signal);if(!record(doc)||!Array.isArray(doc.keys)||doc.keys.length>100)throw new Failure('invalid_jwks');
  try{
   const {payload,protectedHeader}=await jwtVerify(jwt,createLocalJWKSet(doc as unknown as JSONWebKeySet),{issuer:ISSUER,audience:id,algorithms:['RS256'],requiredClaims:['iss','aud','exp','iat','sub',...(isRefresh?[]:['nonce'])],currentDate:new Date(this.opts.now()),clockTolerance:5});
   if(!str(protectedHeader.kid,512)||!str(payload.sub,2048)||typeof payload.iat!=='number'||payload.iat>this.opts.now()/1000+5||
    (payload.azp!==undefined&&payload.azp!==id)||(Array.isArray(payload.aud)&&payload.aud.length>1&&payload.azp!==id)||
    ((!isRefresh||payload.nonce!==undefined)&&(typeof payload.nonce!=='string'||!same(payload.nonce,nonce))))throw Error();
   return digest(ISSUER+'\0'+payload.sub);
  }catch{throw new Failure('invalid_id_token','ID token signature, identity claims or nonce did not validate.');}
 }
 async login(options:{memoryOnly?:boolean;onVisit?:(s:string)=>void;signal?:AbortSignal}={}):Promise<void>{
  const {profile,now}=this.opts,session=this.control;this.memory=options.memoryOnly??this.memory;const mode=this.memory;
  const snapshot=await this.vault.use(profile,mode,true,async v=>({value:v}),options.signal);
  await this.discover(session,options.signal);
  // A retained ID hint is never handed to a terminal, browser opener process, or logger.
  const a=await authorize({hostId:snapshot.hostId,clientId:snapshot.reg?.clientId,idHint:snapshot.tokens?.idToken,
   askConsent:!!snapshot.reg&&!!snapshot.tokens&&!snapshot.tokens.scopes.includes(PLAN),onVisit:options.onVisit??(url=>process.stdout.write('Continue with ChatGPT: '+url+'\n')),signal:options.signal});
  const form=new URLSearchParams({grant_type:'authorization_code',client_id:a.clientId,code:a.code,code_verifier:a.verifier,redirect_uri:a.redirect,resource:RESOURCE});
  const obj=await readJson(await this.call(TOKEN,session,form,options.signal),undefined,options.signal);
  if(!record(obj)||!str(obj.id_token))throw new Failure('invalid_token_response');
  const subjectHash=await this.identity(obj.id_token,a.clientId,a.nonce,session,options.signal);
  if(snapshot.reg&&(snapshot.reg.clientId!==a.clientId||snapshot.reg.subjectHash!==subjectHash))throw new Failure('profile_identity_mismatch');
  const scopes=scopeList(obj.scope),granted=scopes.includes(PLAN);
  if(granted&&(!str(obj.access_token)||(scopes.includes('offline_access')&&!str(obj.refresh_token))||typeof obj.token_type!=='string'||obj.token_type.toLowerCase()!=='bearer'))throw new Failure('invalid_token_response');
  const tokens:Tokens={scopes,access:str(obj.access_token)?obj.access_token:null,refresh:str(obj.refresh_token)?obj.refresh_token:null,idToken:obj.id_token,nonce:a.nonce,expires:granted?now()+exp(obj.expires_in):0,earliestRefresh:earliest(obj.earliest_refresh_at)};
  await this.vault.use(profile,mode,true,async v=>{if(v.generation!==snapshot.generation)throw new Failure('profile_changed_during_login');
   return {value:undefined,save:{clientId:a.clientId,subjectHash,tokens}};},options.signal);
  if(!granted)throw new Failure('plan_permission_not_granted','Signed in, but ChatGPT plan usage was not granted. No inference was sent.');
 }
 async access(session:string,signal?:AbortSignal):Promise<string>{
  const {profile,now}=this.opts;const result=await this.vault.use<string|Failure>(profile,this.memory,false,async v=>{
   const t=v.tokens,reg=v.reg;
   if(!reg||!t)return {value:new Failure('login_required','Sign in with ChatGPT using login; no inference was sent.')};
   if(!t.scopes.includes(PLAN))return {value:new Failure('plan_permission_not_granted')};
   if(!t.access)return {value:new Failure('login_required')};
   if(t.expires>now()&&(!t.refresh||t.expires-now()>60_000||t.earliestRefresh>now()))return {value:t.access};
   if(!t.refresh)return {value:new Failure('login_required')};
   if(t.earliestRefresh>now())return {value:new Failure('refresh_not_yet_allowed')};
   let o:unknown;
   try{o=await readJson(await this.call(TOKEN,session,new URLSearchParams({grant_type:'refresh_token',client_id:reg.clientId,refresh_token:t.refresh,resource:RESOURCE}),signal),undefined,signal);}
   catch(e){const f=asFailure(e);
    // Confirmed revocation clears this registration's tokens; outages do not.
    return (f.status??0)<500&&TERMINAL_REFRESH.has(f.code)?{value:new Failure('login_required'),save:{...reg,tokens:null}}:{value:f};
   }
   if(!record(o)||!str(o.access_token)||!str(o.refresh_token)||typeof o.token_type!=='string'||o.token_type.toLowerCase()!=='bearer')return {value:new Failure('invalid_refresh_response'),save:{...reg,tokens:null}};
   let newId=t.idToken;
   if(o.id_token!==undefined){
    if(!str(o.id_token))return {value:new Failure('invalid_id_token'),save:{...reg,tokens:null}};
    try{if(await this.identity(o.id_token,reg.clientId,t.nonce,session,signal,true)!==reg.subjectHash)throw Error();}
    catch{return {value:new Failure('invalid_refreshed_identity'),save:{...reg,tokens:null}};}newId=o.id_token;
   }
   let expires:number;try{expires=now()+exp(o.expires_in);}catch{return {value:new Failure('invalid_refresh_response'),save:{...reg,tokens:null}};}
   const scopes=o.scope===undefined?t.scopes:scopeList(o.scope);
   const fresh:Tokens={access:o.access_token,refresh:o.refresh_token,idToken:newId,nonce:t.nonce,expires,scopes,earliestRefresh:earliest(o.earliest_refresh_at)};
   return {value:scopes.includes(PLAN)?fresh.access!:new Failure('plan_permission_not_granted'),save:{...reg,tokens:fresh}};
  },signal);if(result instanceof Failure)throw result;return result;
 }
 async logout():Promise<void>{
  const localOnly=()=>new Failure('remote_revocation_unconfirmed','Signed out locally. Remote revocation was not confirmed; disconnect this app in ChatGPT Settings.');
  let result:Failure|null;try{result=await this.vault.use<Failure|null>(this.opts.profile,this.memory,false,async v=>{
   if(!v.reg||!v.tokens)return {value:null};
   let confirmed=!v.tokens.refresh;let f:Failure|null=null;
   if(v.tokens.refresh)for(let i=0;i<2;i++){try{
    await this.discover(this.control);const r=await this.call(REVOKE,this.control,new URLSearchParams({token:v.tokens.refresh,token_type_hint:'refresh_token',client_id:v.reg.clientId}));
    await r.body?.cancel().catch(()=>{});confirmed=r.status===200;break;
   }catch(e){f=asFailure(e);if(i===0&&(f.code==='network_failure'||f.code==='aborted'||(f.status??0)>=500)){await delay(100);continue;}break;}}
   return {value:confirmed?null:localOnly(),save:{...v.reg,tokens:null}};
  });}catch(e){
   const f=asFailure(e);if(!['secure_store_unavailable','credential_record_unreadable'].includes(f.code))throw f;
   await this.vault.eraseUnreadable(this.opts.profile,this.memory);throw localOnly();
  }if(result)throw result;
 }
}
