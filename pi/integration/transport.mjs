import {randomUUID} from 'node:crypto';
import {setTimeout as wait} from 'node:timers/promises';
import {serializeResponsesWire} from '../../dist/src/provider/index.js';
import {GO} from '../opencode-go.mjs';

export const DEFAULT_RETRY_DELAYS_MS = Object.freeze([2000, 4000, 6000, 10000, 14000, 20000, 25000, 30000]);

const NEVER_RETRY_RE = /^(?:SUBSCRIPTION_SHARING_(?:WORKPLACE_INDIVIDUAL_)?USAGE_LIMIT_EXCEEDED|SUBSCRIPTION_SHARING_USAGE_UNAVAILABLE|RATE_LIMITED|QUOTA_EXCEEDED|USAGE_LIMIT_EXCEEDED|ABORTED|CREDENTIAL_NOT_CONFIGURED|NOT_LOGGED_IN|AUTH_REQUIRED|GO_KEY_NOT_READY|MODEL_MISMATCH|GO_MODEL_MISMATCH|CONTEXT_LIMIT|(?:GO_)?HTTP_4\d\d)$/;
const RETRYABLE_UNAVAILABLE_RE = /^(?:GO_ECONNRESET|GO_TRANSPORT_ERROR|GO_TRUNCATED_STREAM|GO_UND_ERR_SOCKET|GO_ETIMEDOUT|GO_UND_ERR_HEADERS_TIMEOUT|GO_BAD_DELTA|GO_BAD_EVENT|PROVIDER_UNAVAILABLE|(?:GO_)?HTTP_5(?:0[0234]|2[024])|SERVICE_UNAVAILABLE|OVERLOADED)$/;

export function isRetryableUnavailable(result) {
  if (!result || result.status === 'completed') return false;
  const code = String(result.code ?? '').toUpperCase();
  if (!code || NEVER_RETRY_RE.test(code)) return false;
  return RETRYABLE_UNAVAILABLE_RE.test(code);
}

// Pi connects only to the existing authenticated loopback bridge. Keys, budgets
// and provider-specific wire encoding remain in the parent process.
export function productTransport({images,provider,providerId,sessionId,routingId,source,model,effort,
  maxRequests,deadlineMs,signal,onAnswer,onFailure,onRecovered,onStep,receipts,budget,begun=false,
  retryTransient=false,retryDelaysMs=DEFAULT_RETRY_DELAYS_MS}) {
  const go=providerId===GO,compatible=!go&&providerId!=='chatgpt';
  const alias=compatible?'shledy-external':model;
  const started=Date.now();
  let grants=0;
  const base=receipts?.length??0;
  let attemptOrdinal=base;
  const history=new Map();
  const route=req=>{
    const input=[];
    for(const item of req.input){
      if(!go&&item.type==='message'&&item.role==='system')input.push({...item,role:'developer'});
      else if(!go&&item.type==='function_call'){
        const prior=history.get(item.call_id);
        if(prior)input.push(...prior);
        else input.push({...item,namespace:'local'});
      }else input.push(item);
    }
    if(images?.length&&!compatible){
      if(go)throw Error('Images unsupported')
      input.push({type:'message',role:'user',content:images.map(i=>({type:'input_image',image_url:'data:'+i.mimeType+';base64,'+i.data}))})
    }
    return {...req,...(compatible&&images?.length?{images}:{}),model,input,effort,scope:{...req.scope,sessionId,windowId:'w1',branchId:'main'},
      stage15:true,stage16:true,stage15History:true,cachePolicy:'resolved',
      stage15Routing:'both',stage15RoutingId:routingId,estimateKind:'upper-estimate'};
  };
  function encode(req){
    if(compatible)return provider.prepare(req);
    const wire=go?provider.prepare(req):serializeResponsesWire(req,false,'both');
    if(go?wire.headers['x-opencode-session']!==routingId:
       wire.headers.session_id!==routingId||JSON.parse(wire.body).prompt_cache_key!==routingId)throw Error('ROUTING_MISMATCH');
    return wire;
  }
  // The local Pi client only supports a subset of effort labels. The real
  // provider always receives the exact effort selected by the user.
  const bridgeEffort=['minimal','none'].includes(effort)?'low':effort;
  return {
    model:alias,effort:bridgeEffort,sessionId,deadlineMs,signal,onAnswer,
    remaining:()=>maxRequests-grants,
    used:()=>grants,
    async begin(){
      signal.throwIfAborted();
      if(go&&!begun)await provider.begin({source,sessionId,model,effort,maxRequests,deadlineMs});
    },
    prepare(req){return encode(route(req));},
    async stream(req,abort){
      const request=route(req);
      request.estimatedInputTokens=Buffer.byteLength(encode(request).body);
      if(grants>=maxRequests)throw Error('REQUEST_LIMIT');
      grants++;
      const turnOrdinal=base+grants;
      const delays=retryTransient&&Array.isArray(retryDelaysMs)?retryDelaysMs:[];
      const maxAttempts=delays.length+1;
      const report=e=>{try{onStep?.(e)}catch{}};
      let r;
      for(let attempt=1;;attempt++){
        abort?.throwIfAborted();signal?.throwIfAborted();
        const ordinal=++attemptOrdinal;
        const reqAttempt=attempt===1?request:{...request,protocolEventId:randomUUID()};
        report({type:'request',ordinal:turnOrdinal,bytes:request.estimatedInputTokens,ms:Date.now()-started,attempt});
        const before=budget&&!go&&!compatible?budget.report(sessionId).physicalAttempts:null;
        const start=performance.now();
        r=go?await provider.stream(reqAttempt,abort,e=>report({type:'delta',...e})):await provider.stream(reqAttempt,abort,e=>{
          if(e.type==='response.output_text.delta')report({type:'delta',phase:'answer',text:e.delta,bytes:Buffer.byteLength(e.delta)})
          if(e.type==='limits'||e.type==='dispatched')report(e)
        });
        report({type:'receipt',ms:performance.now()-start,usage:r.usageInvalid?null:r.usage});
        if(before===null||budget.report(sessionId).physicalAttempts>before)
          receipts.push({ordinal,providerId,model:r.servedModel??model,status:r.status,usage:r.usageInvalid?null:r.usage??null});
        if(r.status==='completed')break;
        const delayMs=delays[attempt-1];
        if(retryTransient&&delayMs!=null&&isRetryableUnavailable(r)&&!abort?.aborted&&!signal?.aborted&&Date.now()+delayMs+500<deadlineMs){
          const code=String(r.code??'PROVIDER_UNAVAILABLE').toUpperCase();
          report({type:'retry',attempt:attempt+1,maxAttempts,retryAt:Date.now()+delayMs,code});
          const waitSig=abort&&signal?AbortSignal.any([abort,signal]):(abort??signal);
          await wait(delayMs,undefined,waitSig?{signal:waitSig}:undefined);
          continue;
        }
        const code=String(r.code??'').toUpperCase();
        onFailure?.(/^(?:GO_HTTP_\d{3}|HTTP_\d{3}|GO_KEY_NOT_READY|SUBSCRIPTION_SHARING_(?:WORKPLACE_INDIVIDUAL_)?USAGE_LIMIT_EXCEEDED|SUBSCRIPTION_SHARING_USAGE_UNAVAILABLE|CREDENTIAL_NOT_CONFIGURED|NOT_LOGGED_IN|ABORTED|AUTH_REQUIRED|RATE_LIMITED|QUOTA_EXCEEDED|USAGE_LIMIT_EXCEEDED)$/.test(code)?code:'PROVIDER_UNAVAILABLE');
        return r;
      }
      onRecovered?.();
      if((r.observedModel&&r.observedModel!==model)||(r.observedEffort&&r.observedEffort!==effort))throw Error('MODEL_MISMATCH');
      const output=[];
      let reasoning=[];
      for(const item of r.output){
        if(item.type==='reasoning'){reasoning.push(item);continue;}
        if(item.type==='function_call'){
          report({type:'operation',name:item.name});
          if(item.namespace&&item.namespace!=='local')throw Error('UNEXPECTED_TOOL_NAMESPACE');
          if(!go)history.set(item.call_id,[...reasoning,structuredClone(item)]);
          reasoning=[];
          output.push({type:'function_call',call_id:item.call_id,name:item.name,arguments:item.arguments});
        }else if(item.type==='message'){
          const text=item.content.filter(x=>x.type==='output_text').map(x=>x.text).join('\n');
          if(text)output.push({type:'message',role:'assistant',content:[{type:'output_text',text}]});
        }
      }
      if(!output.length)throw Error('EMPTY_RESPONSE');
      return {...r,output,observedModel:alias};
    },
    dispose(){history.clear();}
  };
}
