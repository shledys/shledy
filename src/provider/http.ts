// Fixed direct TLS transport: no SDK, redirects, proxy dispatcher or credential environment variables.
import { Agent, request } from 'node:https';
import { Readable } from 'node:stream';

export const ISSUER='https://auth.openai.com';
export const RESOURCE='https://api.openai.com/v1';
export const AUTH=ISSUER+'/api/accounts/authorize';
export const TOKEN=ISSUER+'/api/accounts/oauth/token';
export const DISCOVERY=ISSUER+'/.well-known/openid-configuration';
export const JWKS=ISSUER+'/.well-known/jwks.json';
export const REVOKE=ISSUER+'/api/accounts/oauth/revoke';
export const CATALOG=RESOURCE+'/models', RESPONSES=RESOURCE+'/responses';
const routes=new Map([[DISCOVERY,'GET'],[JWKS,'GET'],[TOKEN,'POST'],[REVOKE,'POST'],[CATALOG,'GET'],[RESPONSES,'POST']]);
export type HttpInit={method:'GET'|'POST';headers?:Record<string,string>;body?:string;signal?:AbortSignal};
export type Http=(url:string, init:HttpInit)=>Promise<Response>;
export function createDirectHttp():{fetch:Http;dispose:()=>void}{
 // Each provider owns its pool. An offline fixture never creates a socket or a pool.
 const directAgent=new Agent({keepAlive:true,proxyEnv:{},rejectUnauthorized:true});
 const fetch:Http=(url,init)=>new Promise((resolve,reject)=>{
 if(routes.get(url)!==init.method)return reject(new Failure('unsupported_route'));
 const req=request(new URL(url),{method:init.method,headers:init.headers,signal:init.signal,agent:directAgent,rejectUnauthorized:true},incoming=>{
  const headers=new Headers();
  for(const [k,v] of Object.entries(incoming.headers)){if(typeof v==='string')headers.set(k,v);else if(Array.isArray(v))for(const s of v)headers.append(k,s);}
  const status=incoming.statusCode??502;
  if(status<200||status>599){incoming.destroy();reject(new Failure('invalid_http_status'));return;}
  if([204,205,304].includes(status)){incoming.resume();resolve(new Response(null,{status,headers}));return;}
  resolve(new Response(Readable.toWeb(incoming) as ReadableStream<Uint8Array<ArrayBuffer>>, {status,headers}));
 });
 req.once('error',()=>reject(new Failure(init.signal?.aborted?'aborted':'network_failure')));
 req.end(init.body);
 });
 return {fetch,dispose:()=>directAgent.destroy()};
}
export function deadline(signal:AbortSignal|undefined,millis:number):AbortSignal {
 const timer=AbortSignal.timeout(millis);return signal?AbortSignal.any([signal,timer]):timer;
}
export function record(x:unknown):x is Record<string,unknown>{return !!x&&typeof x==='object'&&!Array.isArray(x);}
export function code(x:unknown):string|undefined{return typeof x==='string'&&/^[a-z][a-z0-9_]{0,95}$/.test(x)?x:undefined;}
export function safeId(x:unknown):string|undefined{return typeof x==='string'&&/^[A-Za-z0-9_.:-]{1,180}$/.test(x)?x:undefined;}
export class Failure extends Error{
 constructor(readonly code:string, detail?:string,readonly status?:number){super(detail??code);this.name='SiwcError';}
}
export function asFailure(x:unknown):Failure{return x instanceof Failure?x:new Failure('operation_failed');}
export async function readJson(response:Response,limit=1024*1024,signal?:AbortSignal):Promise<unknown>{
 const reader=response.body?.getReader();if(!reader)throw new Failure('invalid_json_response');
 let size=0;const buffers:Uint8Array[]=[];const bounded=deadline(signal,20_000);
 const cancel=()=>{void reader.cancel().catch(()=>{});};bounded.addEventListener('abort',cancel,{once:true});if(bounded.aborted)cancel();
 try {for(;;){if(bounded.aborted)throw new Failure('aborted');const v=await reader.read();if(bounded.aborted)throw new Failure('aborted');if(v.done)break;size+=v.value.byteLength;if(size>limit)throw new Failure('response_too_large');buffers.push(v.value);}
  return JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(Buffer.concat(buffers,size))) as unknown;
 }catch(e){if(e instanceof Failure)throw e;throw new Failure('invalid_json_response');}
 finally{bounded.removeEventListener('abort',cancel);await reader.cancel().catch(()=>{});reader.releaseLock();}
}
// Never expose a request's owned credential just because an upstream echoes it in a
// machine-shaped field (e.g. x-request-id, param, or a short opaque error code).
export function publicField(x:unknown,secrets:readonly string[]):unknown{
 if(typeof x!=='string')return x;
 return secrets.some(v=>v.length>0&&x.includes(v))||/\b(?:Bearer\s+|sk-[a-zA-Z0-9_-]{8,}|eyJ[a-zA-Z0-9_-]+\.eyJ)/i.test(x)?undefined:x;
}
export async function httpFailure(response:Response,secrets:readonly string[]=[],signal?:AbortSignal):Promise<Failure>{
 let obj:unknown;try{obj=await readJson(response,64*1024,signal);}catch{/* Never expose a response body, including when it echoes a bearer token. */}
 const struct=record(obj)&&record(obj.error)?obj.error:undefined;
 const known=code(publicField(struct?.code,secrets))??(record(obj)?code(publicField(obj.error,secrets)):undefined);
 const id=safeId(publicField(response.headers.get('x-request-id'),secrets));
 const param=typeof struct?.param==='string'&&publicField(struct.param,secrets)!==undefined&&/^[a-zA-Z][\w.\[\]-]{0,80}$/.test(struct.param)?struct.param:undefined;
 const shape=struct?'error':record(obj)&&typeof obj.detail==='string'?'detail':'other';
 return new Failure(known??'http_'+response.status,'HTTP '+response.status+' ('+shape+')'+(known?': '+known:'')+(param?' ['+param+']':'')+(id?' request '+id:''),response.status);
}
