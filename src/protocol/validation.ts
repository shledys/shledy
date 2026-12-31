import type { CachePolicy,Json,JsonObject,ProtocolEvent,ProtocolKind,StoredEvent,WireItem } from "../contracts/index.js";
import { assertClean,cleanText,fail,json,object,scrub,validIdentifier } from "../context/sanitize.js";
import { isCachePolicy,policyFeatures } from '../contracts/cache-policy.js';
import { FOCUSED_ACTION_NOTE, DIRECTED_EDIT_NOTE, DIRECTED_EVIDENCE_NOTE, DIRECTED_FINISH_NOTE } from "../context/history-marker.js";
const kinds=new Set<ProtocolKind>(["session.start","user.message","model.completed","model.failed","tool.result","checkpoint","task.status","request.sent"]);
/** A missing field denotes the pre-Stage-7 format. Null is not a missing field. */
export function resolveCachePolicy(value:unknown):CachePolicy{
  if(value===undefined)return "baseline";
  if(isCachePolicy(value))return value;
  return fail("INVALID_CACHE_POLICY");
}
const statuses=new Set(["ok","error","unknown","applied","rejected"]);
function allowed(o:JsonObject,keys:readonly string[]):void {
  for(const k of Object.keys(o))if(!keys.includes(k))fail("UNSUPPORTED_PROTOCOL_FIELD");
}
function text(x:unknown):asserts x is string {if(typeof x!=="string")fail("PROTOCOL_TEXT_EXPECTED");}
function phase(x:unknown){if(x!==undefined&&x!==null&&x!=="commentary"&&x!=="final_answer")fail("UNSUPPORTED_MESSAGE_PHASE");}
function outputText(part:Json) {
  if(!object(part))fail("PROTOCOL_CONTENT_INVALID");
  if(part.type==="output_text"){
    allowed(part,["type","text","annotations","logprobs"]); text(part.text);
    if(part.annotations!==undefined&&!Array.isArray(part.annotations))fail("PROTOCOL_INVALID_ANNOTATIONS");
    if(part.logprobs!==undefined&&part.logprobs!==null&&!Array.isArray(part.logprobs))fail("PROTOCOL_INVALID_LOGPROBS");
  }else if(part.type==="refusal"){allowed(part,["type","refusal"]);text(part.refusal);}else fail("UNSUPPORTED_OUTPUT_PART");
}
export function checkedOutput(x:Json):WireItem{
  if(!object(x)||typeof x.type!=="string")fail("PROTOCOL_OUTPUT_INVALID");
  if(x.id!==undefined&&x.id!==null)validIdentifier(x.id);
  if(x.status!==undefined&&x.status!==null&&x.status!=="completed")fail("INCOMPLETE_OUTPUT_ITEM");
  switch(x.type){
  case "message":
    allowed(x,["type","id","role","phase","status","content"]);
    if(x.role!=="assistant"||!Array.isArray(x.content))fail("INVALID_ASSISTANT_MESSAGE");
    phase(x.phase);for(const p of x.content)outputText(p);assertClean(x);break;
  case "reasoning":{
    allowed(x,["type","id","summary","encrypted_content","status","content"]);
    // Some completed reasoning items have an empty content array. Preserve it for replay.
    if(x.content!==undefined&&(!Array.isArray(x.content)||x.content.length!==0))fail("UNSUPPORTED_REASONING_CONTENT");
    if(x.encrypted_content!==undefined&&x.encrypted_content!==null)text(x.encrypted_content);
    if(x.summary!==undefined){
      if(!Array.isArray(x.summary))fail("INVALID_REASONING_SUMMARY");
      for(const p of x.summary){if(!object(p)||p.type!=="summary_text")fail("INVALID_REASONING_SUMMARY");
        allowed(p,["type","text"]);text(p.text);assertClean(p);}
    }
    // Provider-owned ciphertext is a replay value. No decoding, transformation, logging, or summary.
    break;
  }
  case "function_call":{
    allowed(x,["type","id","call_id","name","namespace","arguments","status"]);
    validIdentifier(x.call_id,"INVALID_CALL_ID");
    if(typeof x.name!=="string"||!/^[A-Za-z_][A-Za-z0-9_-]{0,63}$/.test(x.name))fail("INVALID_TOOL_NAME");
    if(x.namespace!==undefined&&x.namespace!==null&&x.namespace!=="local")fail("UNSUPPORTED_TOOL_NAMESPACE");
    text(x.arguments);
    let args:unknown;try{args=JSON.parse(x.arguments);}catch{fail("INVALID_CALL_ARGUMENTS");}
    if(!object(args))fail("INVALID_CALL_ARGUMENTS");assertClean(json(args));assertClean(x.arguments);
    break;
  }
  default:fail("UNSUPPORTED_OUTPUT_TYPE");
  }
  return x as WireItem;
}
export function checkedOptional(v:Json,policy:CachePolicy='baseline'):WireItem {
  if(!object(v)||v.type!=="message")fail("UNSUPPORTED_OPTIONAL_ITEM");
  if(v.role==="developer"){if(!(policy==="focused"&&v.content===FOCUSED_ACTION_NOTE)&&!(policyFeatures(policy).directed&&(v.content===DIRECTED_EDIT_NOTE||v.content===DIRECTED_EVIDENCE_NOTE||v.content===DIRECTED_FINISH_NOTE)))fail("UNSUPPORTED_OPTIONAL_ITEM");allowed(v,["type","role","content"]);return v as WireItem;}
  if(v.role!=="user")fail("UNSUPPORTED_OPTIONAL_ITEM");
  allowed(v,["type","role","content"]);
  if(typeof v.content!=="string"){
    if(!Array.isArray(v.content))fail("INVALID_OPTIONAL_CONTENT");
    for(const p of v.content){if(!object(p)||p.type!=="input_text")fail("INVALID_OPTIONAL_CONTENT");allowed(p,["type","text"]);text(p.text);}
  }
  return scrub(v) as WireItem;
}
function optionalList(v:Json|undefined,policy:CachePolicy):WireItem[]{if(v===undefined)return [];if(!Array.isArray(v))fail("INVALID_OPTIONAL_INPUT");return v.map(item=>checkedOptional(item,policy));}
export function normalizeEvent(event:unknown, expectedSession:string):ProtocolEvent{
  if(!object(event)||!object(event.payload)||!kinds.has(event.kind as ProtocolKind))fail("PROTOCOL_EVENT_INVALID");
  allowed(event,["kind","payload","sessionId","branchId","windowId","turnId"]);
  for(const s of ["sessionId","branchId","windowId","turnId"])validIdentifier(event[s]);
  if(event.sessionId!==expectedSession)fail("SESSION_SCOPE_MISMATCH");
  const e=json(event) as unknown as ProtocolEvent;
  let payload=e.payload;
  if(e.kind==="model.completed"){
    allowed(payload,["responseId","output","usage","usageInvalid","status","attemptId","directedEditEvidence","lineBindings"]);
    if(payload.usageInvalid!==undefined&&typeof payload.usageInvalid!=="boolean")fail("INVALID_USAGE_FLAG");
    if(payload.status!==undefined&&payload.status!=="completed")fail("MODEL_NOT_COMPLETED");
    if(!Array.isArray(payload.output))fail("MODEL_OUTPUT_MISSING");
    if(payload.responseId!==undefined)validIdentifier(payload.responseId);
    for(const x of payload.output)checkedOutput(x);
    if(payload.directedEditEvidence!==undefined){
      const ids=payload.directedEditEvidence;
      if(!Array.isArray(ids)||ids.length>32||new Set(ids).size!==ids.length)fail("INVALID_DIRECTED_EDIT_EVIDENCE");
      for(const id of ids){validIdentifier(id,"INVALID_DIRECTED_EDIT_EVIDENCE");if(!payload.output.some(x=>object(x)&&x.type==="function_call"&&x.name==="edit"&&x.call_id===id))fail("INVALID_DIRECTED_EDIT_EVIDENCE");}
    }
    if(payload.lineBindings!==undefined){
      const bindings=payload.lineBindings, ids=payload.directedEditEvidence;
      if(!Array.isArray(bindings)||!Array.isArray(ids)||!bindings.length||bindings.length>ids.length)fail("INVALID_LINE_BINDING");
      const used=new Set<string>();
      for(const b of bindings){
        if(!object(b)||typeof b.callId!=="string"||!ids.includes(b.callId)||used.has(b.callId)||
           typeof b.digest!=="string"||!/^[0-9a-f]{64}$/.test(b.digest)||
           !Array.isArray(b.originals)||!b.originals.length||b.originals.length>32||
           b.originals.some(s=>typeof s!=="string"||!s.trim()))fail("INVALID_LINE_BINDING");
        allowed(b,["callId","digest","originals"]);
        used.add(b.callId);
        assertClean(b.originals);
      }
    }
    if(payload.usage!==undefined)assertClean(payload.usage);
  }else{
    if(e.kind==="model.failed"){
      allowed(payload,["responseId","status","code","message","usage","usageInvalid","httpStatus","attemptId"]);
      if(payload.usageInvalid!==undefined&&typeof payload.usageInvalid!=="boolean")fail("INVALID_USAGE_FLAG");
      if(payload.status==="completed")fail("MODEL_STATUS_INVALID");
    }
    if(e.kind==="session.start"&&object(payload.options))resolveCachePolicy(payload.options.cachePolicy);
    if(e.kind==="request.sent"){
      const policy=resolveCachePolicy(payload.cachePolicy);optionalList(payload.optional,policy);
      for(const flag of ["focusedReminderCalculated","focusedReminderIncluded"])if(payload[flag]!==undefined&&typeof payload[flag]!=="boolean")fail("INVALID_FOCUSED_REMINDER_FLAG");
      const directedNotes=["edit","evidence","finish"];
      if(payload.targetedVisibleCalls!==undefined){const ids=payload.targetedVisibleCalls;if(!policyFeatures(policy).targeted||!Array.isArray(ids)||ids.length>4096||new Set(ids).size!==ids.length)fail("INVALID_TARGETED_VISIBILITY");for(const id of ids)validIdentifier(id,"INVALID_TARGETED_VISIBILITY");}
      if(payload.directedNoteCalculated!==undefined&&(!policyFeatures(policy).directed||payload.directedNoteCalculated!==null&&(typeof payload.directedNoteCalculated!=="string"||!directedNotes.includes(payload.directedNoteCalculated))))fail("INVALID_DIRECTED_NOTE");
      if(payload.directedNotesIncluded!==undefined&&(!policyFeatures(policy).directed||!Array.isArray(payload.directedNotesIncluded)||payload.directedNotesIncluded.length>3||new Set(payload.directedNotesIncluded).size!==payload.directedNotesIncluded.length||payload.directedNotesIncluded.some(x=>typeof x!=="string"||!directedNotes.includes(x))))fail("INVALID_DIRECTED_NOTE");
      if(payload.prefixDigest!==undefined&&payload.prefixDigest!==null&&(typeof payload.prefixDigest!=="string"||!/^[a-f0-9]{64}$/.test(payload.prefixDigest)))fail("INVALID_PREFIX_DIGEST");
      if(payload.inputCount!==undefined&&(typeof payload.inputCount!=="number"||!Number.isSafeInteger(payload.inputCount)||payload.inputCount<1))fail("INVALID_PREFIX_LENGTH");
    }
    // Preserve exact goal/constraints or reject. Do not silently perform a different task just
    // because a credential-like literal would have been redacted in diagnostic output.
    const task=e.kind==="user.message"?payload.text:e.kind==="session.start"?payload.task:undefined;
    if(typeof task==="string"&&cleanText(task)!==task)fail("TASK_REQUIRES_REDACTION");
    if(e.kind==="session.start"&&typeof payload.instructions==="string"&&cleanText(payload.instructions)!==payload.instructions)fail("INSTRUCTIONS_REQUIRE_REDACTION");
    payload=scrub(payload) as JsonObject;
    if(e.kind==="user.message")text(payload.text);
    if(e.kind==="tool.result"){
      validIdentifier(payload.callId,"INVALID_CALL_ID");text(payload.output);
      if(typeof payload.complete!=="boolean"||typeof payload.status!=="string"||!statuses.has(payload.status))fail("INVALID_TOOL_RESULT");
    }
  }
  return {...e,payload};
}
type BranchState={calls:Set<string>;pending:Map<string,{turnId:string;windowId:string}>;ids:Set<string>;responses:Set<string>;started:boolean;cachePolicy?:CachePolicy;windows:Set<string>;window?:string};
export class HistoryGuard {
  private branches=new Map<string,BranchState>();
  private get(b:string):BranchState{let s=this.branches.get(b);if(!s){s={calls:new Set(),pending:new Map(),ids:new Set(),responses:new Set(),windows:new Set(),started:false};this.branches.set(b,s);}return s;}
  accept(e:ProtocolEvent|StoredEvent):void{
    const s=this.get(e.branchId),p=e.payload;
    if(e.kind==="session.start"){
      if(s.started)fail("DUPLICATE_SESSION_START");s.cachePolicy=resolveCachePolicy(object(p.options)?p.options.cachePolicy:undefined);s.started=true;s.window=e.windowId;s.windows.add(e.windowId);return;
    }
    if(!s.started)fail("SESSION_NOT_STARTED");
    if(e.kind==="request.sent"&&p.cachePolicy!==undefined&&resolveCachePolicy(p.cachePolicy)!==s.cachePolicy)fail("PREFIX_CACHE_POLICY_CHANGED");
    if(e.kind==="request.sent"&&p.targetedVisibleCalls!==undefined){if(!policyFeatures(s.cachePolicy).targeted||!Array.isArray(p.targetedVisibleCalls)||p.targetedVisibleCalls.some(id=>typeof id!=="string"||!s.calls.has(id)||s.pending.has(id)))fail("INVALID_TARGETED_VISIBILITY");}
    if(e.kind==="checkpoint"){
      if(s.pending.size)fail("PENDING_TOOL_CALLS");
      if(p.previousWindowId!==undefined&&s.window!==undefined&&p.previousWindowId!==s.window)fail("WINDOW_SCOPE_MISMATCH");
      if(s.windows.has(e.windowId))fail("CHECKPOINT_REQUIRES_NEW_WINDOW");s.window=e.windowId;s.windows.add(e.windowId);return;
    }
    if(s.window!==undefined&&e.windowId!==s.window)fail("WINDOW_SCOPE_MISMATCH");
    if(e.kind==="model.completed"){
      if(p.directedEditEvidence!==undefined&&!policyFeatures(s.cachePolicy).directed)fail("INVALID_DIRECTED_EDIT_EVIDENCE");
      if(s.pending.size)fail("PENDING_TOOL_CALLS");
      if(typeof p.responseId==="string"){if(s.responses.has(p.responseId))fail("DUPLICATE_RESPONSE");s.responses.add(p.responseId);}
      for(const x of p.output as WireItem[]){
        if(typeof x.id==="string"){if(s.ids.has(x.id))fail("DUPLICATE_OUTPUT_ID");s.ids.add(x.id);}
        if(x.type==="function_call"){const id=x.call_id as string;if(s.calls.has(id))fail("DUPLICATE_CALL_ID");s.calls.add(id);s.pending.set(id,{turnId:e.turnId,windowId:e.windowId});}
      }
    }else if(e.kind==="tool.result"){
      const id=p.callId as string, issuer=s.pending.get(id);
      if(!issuer)fail("UNMATCHED_OR_DUPLICATE_CALL_RESULT");
      if(issuer.turnId!==e.turnId||issuer.windowId!==e.windowId)fail("CALL_SCOPE_MISMATCH");
      s.pending.delete(id);
    }else if((e.kind==="request.sent"||e.kind==="user.message")&&s.pending.size)fail("PENDING_TOOL_CALLS");
  }
  assertClosed(branchId:string){if(this.get(branchId).pending.size)fail("PENDING_TOOL_CALLS");}
}
