/**
 * Direct SIWC HTTP/SSE, not generic API-key Responses or WebSocket.
 * Evidence reviewed 2026-12-23; see docs/stage12/transport-sources.md for route-specific source links.
 * These are closed capabilities, not model-proposed or user-configurable fields.
 */
import {Failure} from './http.js';

type ApiEvidence='documented'|'model-specific'|'not-documented';
type SiwcEvidence='unconfirmed'|'explicitly-unsupported';
type CacheField='prompt_cache_key'|'session_id'|'prompt_cache_options.mode'|'prompt_cache_breakpoint'|'prompt_cache_retention';
type FieldCapability=Readonly<{
 location:'body'|'header'|'input-content';
 genericApi:ApiEvidence;
 directSiwc:SiwcEvidence;
 production:false;
 offline:'routing-fixture'|'analysis-fixture'|'none';
}>;
export const DIRECT_SIWC_CACHE_FIELDS:Readonly<Record<CacheField,FieldCapability>>=Object.freeze({
 prompt_cache_key:Object.freeze({location:'body',genericApi:'model-specific',directSiwc:'unconfirmed',production:false,offline:'routing-fixture'}),
 session_id:Object.freeze({location:'header',genericApi:'not-documented',directSiwc:'unconfirmed',production:false,offline:'routing-fixture'}),
 'prompt_cache_options.mode':Object.freeze({location:'body',genericApi:'model-specific',directSiwc:'unconfirmed',production:false,offline:'analysis-fixture'}),
 prompt_cache_breakpoint:Object.freeze({location:'input-content',genericApi:'model-specific',directSiwc:'unconfirmed',production:false,offline:'analysis-fixture'}),
 prompt_cache_retention:Object.freeze({location:'body',genericApi:'model-specific',directSiwc:'explicitly-unsupported',production:false,offline:'none'}),
});
export type OfflineRoutingMode='none'|'key'|'header'|'both';
export const OFFLINE_ROUTING_MODES=Object.freeze(['none','key','header','both'] as const);
export function isOfflineRoutingMode(x:unknown):x is OfflineRoutingMode{
 return typeof x==='string'&&(OFFLINE_ROUTING_MODES as readonly string[]).includes(x);
}
export const DIRECT_SIWC_CACHE_TRANSPORT=Object.freeze({
 route:'direct-siwc-http-sse' as const,store:false as const,stream:true as const,
 productionRouting:'none' as const,automaticRetries:0 as const,
 futureComparison:'stable-history-vs-controlled-reset' as const,
});
const blocked=new Set([...Object.keys(DIRECT_SIWC_CACHE_FIELDS),'prompt_cache_options']);
/**
 * Protect the actual serialized request against a nested cache-control field in
 * a replayed/model-supplied input item or content block. The normal caller builds
 * the top-level allowlist; this is an additional check, not permission to spread
 * PreparedRequest. No text is interpreted and legitimate tool schema property
 * names are unaffected. Check the values seen by JSON.stringify (including
 * toJSON results), not just the original objects. Do not rewrite old history.
 */
export function stringifyDirectSiwcBody(body:Record<string,unknown>):string{
 const inputTree=new WeakSet<object>();
 return JSON.stringify(body,function(key,value:unknown){
  const inInput=inputTree.has(this);
  if((this===body||inInput)&&blocked.has(key))throw new Failure('unsupported_siwc_cache_control');
  if((inInput||this===body&&key==='input')&&value!==null&&typeof value==='object')inputTree.add(value);
  return value;
 });
}

/** Direct HTTP explicitly accepts BOTH forms. This is a representation choice,
 * independent of history policy; never allows routing keys, provider switching or retries.
 * The Stage 11 futureComparison string above is the frozen Stage 11 fixture identifier. */
export type InstructionPlacement='developer'|'instructions';
export function serializeDirectSiwcTransport(body:Record<string,unknown>,placement?:InstructionPlacement):string{
 if(placement!==undefined&&placement!=='developer'&&placement!=='instructions')throw new Failure('invalid_instruction_placement');
 const wire=stringifyDirectSiwcBody(body); // all previous allowlist checks apply including post-toJSON input fields
 if(placement!=='instructions')return wire;
 // The optional one-factor experiment handles exactly the builder's own leading
 // plain-text developer record: never promote user/tool/project content or drop
 // metadata, duplicate a developer note, or change the relative priority of two.
 const input=body.input;if(!Array.isArray(input)||input.length<2)throw new Failure('unsupported_instruction_shape');
 const first=input[0] as unknown;if(!first||typeof first!=='object'||![Object.prototype,null].includes(Object.getPrototypeOf(first)))throw new Failure('unsupported_instruction_shape');
 const ds=Object.getOwnPropertyDescriptors(first);
 if(Reflect.ownKeys(first).length!==3||ds.type?.value!=='message'||ds.role?.value!=='developer'||typeof ds.content?.value!=='string'||!ds.content.value)
  throw new Failure('unsupported_instruction_shape');
 // Compare the *actual* approved fields. An unusual toJSON from an externally
 // injected port must not smuggle in a later higher-priority message.
 const parsed=JSON.parse(wire),[head,...tail]=parsed.input;
 if(head?.type!=='message'||head.role!=='developer'||head.content!==ds.content.value||Object.keys(head).length!==3||
    tail.some((i:{role?:unknown}|null)=>!i||i.role==='developer'||i.role==='system'))throw new Failure('unsupported_instruction_shape');
 parsed.input=tail;parsed.instructions=head.content;
 return JSON.stringify(parsed);
}
