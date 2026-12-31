import { randomBytes, timingSafeEqual, createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { AUTH, ISSUER, RESOURCE, Failure, deadline, safeId } from '../provider/http.js';
export const APP='Shledy Code', PLAN='chatgpt.tokens.use.direct';
const SCOPES='openid profile email offline_access resource.invoke '+PLAN;
const rng=()=>randomBytes(32).toString('base64url');
export function same(a:string,b:string){const x=Buffer.from(a),y=Buffer.from(b);return x.length===y.length&&timingSafeEqual(x,y);}
type Params={hostId:string;clientId?:string;idHint?:string;askConsent?:boolean;onVisit:(url:string)=>void;signal?:AbortSignal};
export type Authorization={clientId:string;code:string;redirect:string;nonce:string;verifier:string};
/** Print only an unpredictable loopback entry point. The retained ID hint appears only in the authorization redirect. */
export async function authorize(opts:Params):Promise<Authorization>{
 const signal=deadline(opts.signal,300_000),state=rng(),nonce=rng(),verifier=randomBytes(64).toString('base64url'),startPath='/continue/'+rng();
 const challenge=createHash('sha256').update(verifier,'ascii').digest('base64url');
 if(signal.aborted)throw new Failure('aborted');
 const server=createServer();server.requestTimeout=10000;server.headersTimeout=5000;server.maxHeadersCount=20;
 try{
  await new Promise<void>((ok,fail)=>{server.once('error',fail);server.listen({host:'127.0.0.1',port:0,exclusive:true},()=>{server.off('error',fail);ok();});});
  const a=server.address();if(!a||typeof a==='string')throw new Failure('callback_unavailable');
  const host='127.0.0.1:'+a.port,origin='http://'+host,redirect=origin+'/auth/callback';
  const auth=new URL(AUTH);for(const [k,v] of Object.entries({client_id:opts.clientId??'dynamic_agent_client',ext_agent_host_id:opts.hostId,response_type:'code',redirect_uri:redirect,scope:SCOPES,resource:RESOURCE,state,nonce,code_challenge_method:'S256',code_challenge:challenge}))auth.searchParams.set(k,v);
  if(!opts.clientId)auth.searchParams.set('agent_name_hint',APP);if(opts.idHint)auth.searchParams.set('id_token_hint',opts.idHint);if(opts.askConsent)auth.searchParams.set('prompt','consent');
  return await new Promise<Authorization>((resolve,reject)=>{
   const stop=()=>reject(new Failure('aborted','Sign-in cancelled or timed out.'));
   if(signal.aborted){stop();return;}signal.addEventListener('abort',stop,{once:true});server.once('close',()=>signal.removeEventListener('abort',stop));
   let opened=false,consumed=false;
   server.on('error',()=>reject(new Failure('callback_unavailable')));
   server.on('request',(req,res)=>{
    res.setHeader('cache-control','no-store');res.setHeader('referrer-policy','no-referrer');res.setHeader('content-security-policy',"default-src 'none'; frame-ancestors 'none'");res.setHeader('content-type','text/plain; charset=utf-8');res.setHeader('connection','close');
    const raw=req.url??'';if(req.method!=='GET'||req.headers.host!==host||req.socket.remoteAddress!=='127.0.0.1'||raw.length>8192||!raw.startsWith('/')||raw.startsWith('//')){res.writeHead(400).end('Bad request');return;}
    let url:URL;try{url=new URL(raw,origin);}catch{res.writeHead(400).end('Bad request');return;}
    if(url.origin!==origin){res.writeHead(400).end('Bad request');return;}
    if(url.pathname===startPath&&!url.search&&!opened){opened=true;res.writeHead(302,{location:auth.toString()}).end();return;}
    if(url.pathname!=='/auth/callback'||!opened||consumed){res.writeHead(404).end('Not found');return;}
    const p=url.searchParams;
    if(p.getAll('state').length!==1||!same(p.get('state')!,state)){res.writeHead(400).end('Invalid OAuth state');return;}
    consumed=true;
    const decline=(name:string)=>res.writeHead(400).end('Sign-in not completed. Return to the terminal.',()=>reject(new Failure(name)));
    if(['code','client_id','error','iss'].some(k=>p.getAll(k).length>1)||(p.has('iss')&&p.get('iss')!==ISSUER)){decline('invalid_callback');return;}
    if(p.has('error')){decline(p.get('error')==='access_denied'?'access_denied':'oauth_declined');return;}
    const returned=p.get('client_id');const clientId=returned??opts.clientId;const code=p.get('code');
    if(!clientId||!safeId(clientId)||clientId==='dynamic_agent_client'||(opts.clientId&&clientId!==opts.clientId)){decline('invalid_issued_client');return;}
    if(!code||code.length>4096||/[\x00-\x20\x7f]/u.test(code)){decline('invalid_authorization_code');return;}
    res.writeHead(200).end('Return to the terminal for the result of sign-in.',()=>resolve({clientId,code,redirect,nonce,verifier}));
   });
   try{Promise.resolve(opts.onVisit(origin+startPath)).catch(()=>reject(new Failure('browser_handoff_failed')));}catch{reject(new Failure('browser_handoff_failed'));}
  });
 }finally{
  if(server.listening)await new Promise<void>(done=>{server.close(()=>done());server.closeAllConnections();});
 }
}
