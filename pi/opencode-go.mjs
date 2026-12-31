import { randomUUID } from 'node:crypto';
import { homedir } from 'node:os';
import { isAbsolute, join, relative, sep } from 'node:path';

import { lstat, realpath, open } from 'node:fs/promises';
import { checkedRoot } from '../dist/src/workspace/policy.js';

export const GO = 'opencode-go';
export const FLASH = 'deepseek-v4.1-flash';
const ENDPOINT = 'https://opencode.ai/inference/go/openai/v1/chat/completions';
const validId = id => typeof id === 'string' && /^[a-zA-Z0-9_:.\-]{1,200}$/.test(id);
const uint = n => Number.isSafeInteger(n) && n >= 0;
const fail = code => { throw Error(code); };

export function selectProvider({provider = 'siwc', model, effort, 'auth-profile': profile = 'default'}) {
  if (provider === 'siwc') {
    if (model === FLASH) fail('OPENCODE_GO_REQUIRES_EXPLICIT_PROVIDER');
    return { model: model ?? 'gpt-6.2-sol', effort: effort ?? 'medium' };
  }
  if (provider !== GO || profile !== 'default' || (model != null && model !== FLASH) ||
      (effort != null && effort !== 'max')) fail('INVALID_GO_OPTIONS');
  return {model: FLASH, effort: 'max'};
}

function inside(parent, child) {
  const r = relative(parent, child);
  return !isAbsolute(r) && r !== '..' && !r.startsWith('..' + sep);
}
export async function goCredential(source) {
  const dir = process.platform === 'win32'
    ? join(process.env.LOCALAPPDATA, 'ShledyCode', 'pi-go')
    : join(homedir(), '.shledy', 'pi-go');
  let key;
  try {
    const root = await checkedRoot(dir);
    const workspace = await checkedRoot(source);
    if (inside(workspace, root) || inside(root, workspace)) fail('STATE_OVERLAP');
    // Fixed provider profile, strictly outside the agent workspace.
    const file = join(root, 'auth.json');
    const stat = await lstat(file);
    if (!stat.isFile() || stat.nlink !== 1 || relative(file, await realpath(file)) !== '') fail('GO_KEY_NOT_READY');
    // Read just the selected profile without loading Pi's CLI on the request path.
    const handle=await open(file,'r');
    let record;
    try{
      const current=await handle.stat();
      if(!current.isFile()||current.nlink!==1||current.size>1048576||current.dev!==stat.dev||current.ino!==stat.ino)fail('GO_KEY_NOT_READY');
      record=JSON.parse((await handle.readFile('utf8')).replace(/^\uFEFF/,''))?.[GO];
    }finally{await handle.close()}

    if (record?.type === 'api_key') key = record.key;
  } catch (e) {
    if (e.message === 'STATE_OVERLAP') throw e;
  }
  if (typeof key !== 'string' || !/^oc_sk_[A-Za-z0-9_-]{24,250}$/.test(key)) fail('GO_KEY_NOT_READY');
  return key;
}

// Keep parallel tool calls in one assistant turn. Local guidance can be
// interleaved with results, but the API needs every result before any hint.
export function transcript(input, reasoning) {
  const messages = [], pending = new Set(), hints = [];
  let assistant;
  for (const item of input) {
    if (item.type === 'function_call') {
      if (!validId(item.call_id) || pending.has(item.call_id)) fail('GO_INVALID_CALL');
      if (!assistant) {
        assistant = {role:'assistant', content:null, reasoning_content:''};
        messages.push(assistant);
      }
      assistant.reasoning_content = reasoning.get(item.call_id) ?? assistant.reasoning_content;
      (assistant.tool_calls ??= []).push({id:item.call_id, type:'function',
        function:{name:item.name, arguments:item.arguments}});
      pending.add(item.call_id);
    } else if (item.type === 'function_call_output') {
      if (!pending.delete(item.call_id)) fail('GO_ORPHAN_RESULT');
      messages.push({role:'tool', tool_call_id:item.call_id, content:item.output});
      assistant = undefined;
      if (!pending.size) messages.push(...hints.splice(0));
    } else if (item.type === 'message') {
      const role = item.role === 'developer' ? 'system' : item.role;
      if (!['system','user','assistant'].includes(role)) fail('GO_INVALID_ROLE');
      const content = typeof item.content === 'string' ? item.content :
        item.content.map(c => c.text ?? '').join('\n');
      const m = {role,content};
      if (role === 'assistant') m.reasoning_content = '';
      if (pending.size) {
        if (role !== 'system') fail('GO_INCOMPLETE_CALLS');
        hints.push(m);
      } else messages.push(m);
      assistant = role === 'assistant' ? m : undefined;
    } else fail('GO_INVALID_ITEM');
  }
  if (pending.size) fail('GO_INCOMPLETE_CALLS');
  return messages;
}

export function goUsage(u) {
  if (!uint(u?.prompt_tokens) || !uint(u.completion_tokens)) return null;
  const usage = {input_tokens:u.prompt_tokens, output_tokens:u.completion_tokens};
  const cached = u.prompt_tokens_details?.cached_tokens ?? u.prompt_cache_hit_tokens;
  const thinking = u.completion_tokens_details?.reasoning_tokens;
  if (uint(cached) && cached <= u.prompt_tokens) usage.input_tokens_details = {cached_tokens:cached};
  if (uint(thinking) && thinking <= u.completion_tokens) usage.output_tokens_details = {reasoning_tokens:thinking};
  if (u.total_tokens === u.prompt_tokens + u.completion_tokens) usage.total_tokens = u.total_tokens;
  return usage;
}

// Normalize read-only requests before Pi validation. Never change a path,
// revision, edit or explicit selector. The local tools still validate every item.
export function clampSearch(raw, name='search') {
  let args;
  try { args = JSON.parse(raw); } catch { return raw; }
  if (!args || typeof args !== 'object' || Array.isArray(args)) return raw;
  if (name === 'read') {
    if (!Number.isSafeInteger(args.context) || args.context <= 10) return raw;
    args.context = 10;
    return JSON.stringify(args);
  }
  if (name !== 'search') return raw;
  let changed = false;
  const others = Array.isArray(args.also) ? args.also : [];
  const parts = typeof args.query === 'string' ? args.query.split('|') : [];
  // Split a long union of bare identifiers only when every term fits in
  // the existing four-query budget. Keep escaped/literal pipes unchanged.
  if (!args.also && !args.from && !args.map && !args.symbol && !args.ranges && !args.related &&
      parts.length > 8 && parts.length <= 32 && parts.every(x=>/^[a-zA-Z_][a-zA-Z0-9_.]{0,79}$/.test(x))) {
    args.query = parts.splice(0,8).join('|');
    while (parts.length) others.push({...args,query:parts.splice(0,8).join('|')});
    args.also = others;
    changed = true;
  }
  for (const query of [args, ...others]) {
    if (!query || typeof query !== 'object' || Array.isArray(query)) continue;
    if (query !== args && typeof args.query === 'string' && typeof query.path === 'string' &&
        Object.keys(query).every(k=>['path','context','limit'].includes(k))) {
      query.query = args.query;
      changed = true;
    }
    if (Number.isSafeInteger(query.context) && query.context > 12) {
      query.context = 12;
      changed = true;
    }
    if (Number.isSafeInteger(query?.limit) && query.limit > 40) {
      query.limit = 40;
      changed = true;
    }
  }
  return changed ? JSON.stringify(args) : raw;
}

const COMPACT_OP_KEYS = new Set(['at', 'start', 'end', 'before', 'after', 'find', 'replace', 'text', 'newText', 'del', 'delStart', 'delEnd']);

// Normalize Go tool call arguments before Pi validation:
// 1. Repackage compact edit ops with per-op `path` (`{ops|operations: [{path, start, end, text}]}`)
//    into the canonical `{files: [{path, ops}]}` shape without altering any path, line, or text.
// 2. Convert malformed/truncated model JSON into a fail-closed sentinel object so Pi returns
//    a schema validation error to the model instead of crashing the whole session.
export function normalizeGoCall(raw, name) {
  const clamped = clampSearch(raw, name);
  let args;
  try { args = JSON.parse(clamped); } catch { return '{"__malformedJsonArgs":true}'; }
  if (!args || typeof args !== 'object' || Array.isArray(args)) return '{"__malformedJsonArgs":true}';
  if (name === 'search' && typeof args.query === 'string') {
    let changed = false;
    for (const k of ['ranges', 'related', 'symbol']) {
      if (Object.hasOwn(args, k)) { delete args[k]; changed = true; }
    }
    if (Object.hasOwn(args, 'revision') && args.from === undefined) { delete args.revision; changed = true; }
    return changed ? JSON.stringify(args) : clamped;
  }
  if (name !== 'edit') return clamped;
  const listKey = Array.isArray(args.ops) ? 'ops' : Array.isArray(args.operations) ? 'operations' : null;
  if (!listKey || Object.hasOwn(args, 'path') || Object.hasOwn(args, 'files') || Object.hasOwn(args, 'revision')) return clamped;
  if (Object.hasOwn(args, 'ops') && Object.hasOwn(args, 'operations')) return clamped;
  const list = args[listKey];
  if (!list.length || list.length > 32) return clamped;
  if (!list.every(op => op && typeof op === 'object' && !Array.isArray(op) &&
      typeof op.path === 'string' && op.path.length > 0 && !Object.hasOwn(op, 'oldText') &&
      Object.keys(op).some(k => COMPACT_OP_KEYS.has(k)) &&
      Object.keys(op).every(k => k === 'path' || k === 'revision' || COMPACT_OP_KEYS.has(k)))) {
    return clamped;
  }
  const files = [];
  const byKey = new Map();
  for (const op of list) {
    const { path, revision, ...rest } = op;
    const key = path + '\0' + (revision ?? '');
    let entry = byKey.get(key);
    if (!entry) {
      entry = { path, ...(revision !== undefined ? { revision } : {}), ops: [] };
      byKey.set(key, entry);
      files.push(entry);
    }
    entry.ops.push(rest);
  }
  const out = { files };
  for (const [k, v] of Object.entries(args)) {
    if (k !== listKey) out[k] = v;
  }
  return JSON.stringify(out);
}

export function decode(data, reasoning, normalize=normalizeGoCall, expected=FLASH) {
  const usage = goUsage(data.usage);
  const failed = code => ({status:'failed', code, usage});
  if (data.model !== expected) return failed('GO_MODEL_MISMATCH');
  const choice = data.choices?.[0], m = choice?.message;
  if (data.choices?.length !== 1 || m?.role !== 'assistant' || !['stop','tool_calls'].includes(choice.finish_reason))
    return failed('GO_INCOMPLETE_RESPONSE');
  const output = [], calls = m.tool_calls ?? [];
  if (!Array.isArray(calls) || calls.length > 32 || (choice.finish_reason === 'tool_calls') !== !!calls.length)
    return failed('GO_INVALID_CALLS');
  if (typeof m.content === 'string' && m.content)
    output.push({type:'message', role:'assistant', content:[{type:'output_text',text:m.content}]});
  const seen = new Set();
  for (const c of calls) {
    if (c?.type !== 'function' || !validId(c.id) || seen.has(c.id) || !validId(c.function?.name) ||
        typeof c.function.arguments !== 'string') return failed('GO_INVALID_CALLS');
    seen.add(c.id);
    output.push({type:'function_call',call_id:c.id,name:c.function.name,
      arguments:normalize(c.function.arguments,c.function.name)});
  }
  if (!output.length) return failed('GO_EMPTY_RESPONSE');
  const replay = m.reasoning_content ?? m.reasoning;
  if (typeof replay === 'string') for (const id of seen) reasoning.set(id,replay);
  return {status:'completed', observedModel:data.model, responseId:randomUUID(), output, usage};
}

// Buffer partial calls until the endpoint confirms a completed turn.
// Usage may arrive in a separate event with an empty choices array.
async function receiveGo(response,observe) {
  const mime = response.headers.get('content-type')?.split(';')[0].trim().toLowerCase();
  if (mime === 'application/json') return boundedJson(response);
  if (mime !== 'text/event-stream') {
    await response.body?.cancel();
    fail('GO_MIME');
  }
  const decoder = new TextDecoder('utf-8',{fatal:true});
  const message = {role:'assistant',content:'',reasoning_content:'',tool_calls:[]};
  let model, id, usage, finish, done=false, size=0, buffer='', lines=[];
  function record(line) {
    if (line.startsWith('data:')) { lines.push(line.slice(5).trimStart()); return; }
    if (line !== '' || !lines.length) return;
    const frame=lines.join('\n');
    lines=[];
    if (done) fail('GO_TRAILING_EVENT');
    if (frame==='[DONE]') { done=true;return; }
    const e=JSON.parse(frame);
    if (e.error || !Array.isArray(e.choices) || e.choices.length>1) fail('GO_BAD_EVENT');
    if (e.model) {
      if (model && e.model!==model) fail('GO_MODEL_MISMATCH');
      model=e.model;
    }
    if (e.id) {
      if (id && id!==e.id) fail('GO_RESPONSE_MISMATCH');
      id=e.id;
    }
    if (e.usage) usage=e.usage;
    if (!e.choices.length) return;
    const c=e.choices[0], d=c.delta ?? {};
    if (c.index!==0 || finish || (d.role && d.role!=='assistant')) fail('GO_BAD_DELTA');
    if (typeof d.content==='string') message.content+=d.content;
    const reasoning=d.reasoning_content ?? d.reasoning;
    if (typeof reasoning==='string') message.reasoning_content+=reasoning;
    for (const part of d.tool_calls ?? []) {
      if (!uint(part.index) || part.index>=32 || part.index>message.tool_calls.length ||
          (part.type && part.type!=='function')) fail('GO_BAD_DELTA');
      const call=message.tool_calls[part.index] ??= {type:'function',function:{name:'',arguments:''}};
      if (part.id) {
        if (call.id && call.id!==part.id) fail('GO_RESPONSE_MISMATCH');
        call.id=part.id;
      }
      if (part.function?.name) call.function.name+=part.function.name;
      if (part.function?.arguments) call.function.arguments+=part.function.arguments;
    }
    if(observe){
      const args=(d.tool_calls??[]).map(p=>p.function?.arguments??'').join('')
      const bytes=Buffer.byteLength((typeof reasoning==='string'?reasoning:'')+(d.content??'')+args)
      if(bytes)try{observe({phase:args?'tool':reasoning?'thinking':'answer',bytes,...(typeof d.content==='string'&&d.content&&!reasoning&&!args?{text:d.content}:{})})}catch{}
    }
    if (c.finish_reason) finish=c.finish_reason;
  }
  for await (const chunk of response.body) {
    size+=chunk.byteLength;
    if (size>32*1024*1024) fail('GO_OVERSIZED_RESPONSE');
    buffer+=decoder.decode(chunk,{stream:true});
    let start=0,end;
    while((end=buffer.indexOf('\n',start))>=0) {
      record(buffer.slice(start,end).replace(/\r$/u,''));
      start=end+1;
    }
    buffer=buffer.slice(start);
  }
  buffer+=decoder.decode();
  if (buffer) record(buffer.replace(/\r$/u,''));
  record('');
  if (!done || !finish || !model) fail('GO_TRUNCATED_STREAM');
  return {model,usage,choices:[{finish_reason:finish,message}]};
}

export async function boundedJson(response) {
  const chunks = [];
  let size = 0;
  for await (const chunk of response.body) {
    size += chunk.byteLength;
    if (size > 4_194_304) fail('GO_OVERSIZED_RESPONSE');
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

// Restrict the advertised schema, not the local validation of received edits.
export function focusGo(menu) {
  const tools = structuredClone(menu);
  const edit = tools.find(t => t.name === 'edit');
  if (!edit?.parameters.properties.ops) return tools;
  const props = edit.parameters.properties;
  if (props.finalSummary) props.finalSummary.description = 'One brief sentence, up to 12 words.';
  // Line edits are sufficient for existing-file work. Preserve create support.
  if (props.operations) props.operations.description = 'New files ONLY. For existing files use ops.';
  edit.description = 'Use path+ops or files:[{path,ops}]. Original line numbers. No SHA. Replace {at,text} or {start,end,text}, insert {after,text}, delete {del:N}. Keep indentation. Include finalSummary.';
  const reader = tools.find(t=>t.name==='read');
  if (reader) {
    delete reader.parameters.properties.revision;
    reader.description='Prefer pick:[ids] or path+symbol. For gaps read 10-30 lines with path,startLine,endLine. also accepts path:A-B or path#symbol. Max 5 sources.';
  }
  const search = tools.find(t => t.name === 'search');
  if (search) {
    delete search.parameters.properties.also;
    delete search.parameters.properties.ranges;
    delete search.parameters.properties.related;
    delete search.parameters.properties.symbol;
    delete search.parameters.properties.revision;
    search.description = 'One query. Up to 8 literal names with |. Limit <=40. Send multiple calls together. No regex.';
  }
  // Keep tool definitions stable. Removing tools invalidates the cached
  // prefix and can leave a legitimate missing source line inaccessible.
  return tools;
}

export class GoProvider {
  kind = GO;
  #key;
  #ledger;
  #budget;
  #http;
  #auth;
  #reasoning = new Map();
  #session;
  #normalize;
  constructor({budget, http = fetch, auth = goCredential, nativeClientTools=false}) {
    this.#normalize=nativeClientTools?raw=>raw:normalizeGoCall;
    this.#budget = budget;
    this.#http = http;
    this.#auth = auth;
  }
  async begin({source,sessionId,maxRequests,deadlineMs,model,effort,team=false}) {
    selectProvider({provider:GO,model,effort});
    this.#key = undefined;
    this.#key = await this.#auth(source);
    if (this.#session !== sessionId) this.#reasoning.clear();
    this.#session = sessionId;
    // A new user prompt has its own allowance, including on resume.
    this.#ledger = randomUUID();
    this.#budget.configure(this.#ledger, {maxRequests,maxConcurrent:team?2:1,deadlineMs}, GO);
  }
  prepare(req) {
    if (!this.#key || req.scope.sessionId !== this.#session || !validId(req.stage15RoutingId) ||
        req.model !== FLASH || req.effort !== 'max') fail('GO_SESSION_MISMATCH');
    const body = JSON.stringify({
      model:FLASH, reasoning_effort:'max', thinking:{type:'enabled'}, stream:true, stream_options:{include_usage:true},
      messages:transcript(req.input,this.#reasoning),
      tools:req.tools.map(({name,description,parameters}) => ({type:'function',function:{name,description,parameters}})),
    });
    return {body,headers:{'x-opencode-session':req.stage15RoutingId}};
  }
  async stream(req, signal, observe) {
    const {body,headers} = this.prepare(req);
    if (Buffer.byteLength(body) > 460000) fail('CONTEXT_LIMIT');
    signal?.throwIfAborted();
    const attemptId = randomUUID(), eventId = req.protocolEventId;
    const permit = this.#budget.reserve({sessionId:this.#ledger,turnId:req.scope.turnId,attemptId,eventId,retry:false});
    if (!permit.allowed) fail('GO_BUDGET_DENIED');
    let result = {status:'interrupted',code:'GO_TRANSPORT_ERROR',usage:null};
    try {
      const resp = await this.#http(ENDPOINT, {method:'POST',redirect:'error',signal,body,headers:{
        ...headers, 'user-agent':'Shledy-Pi/0.6.5', 'content-type':'application/json',
        accept:'text/event-stream', authorization:'Bearer '+this.#key,
      }});
      if (!resp.ok) {
        result = {status:'failed',code:'GO_HTTP_'+resp.status,usage:null};
        await resp.body?.cancel();
      } else {
        const data = await receiveGo(resp,observe);
        result = decode(data,this.#reasoning,this.#normalize);
      }
    } catch (err) {
      if (signal?.aborted) result.code = 'ABORTED';
      else if (['GO_TRUNCATED_STREAM','GO_BAD_DELTA','GO_MIME','GO_OVERSIZED_RESPONSE','GO_BAD_EVENT',
        'GO_MODEL_MISMATCH','GO_RESPONSE_MISMATCH','GO_TRAILING_EVENT'].includes(err?.message)) result.code = err.message;
      else if (err instanceof SyntaxError) result.code = 'GO_INVALID_JSON';
      else if (['UND_ERR_SOCKET','ECONNRESET','ETIMEDOUT','UND_ERR_HEADERS_TIMEOUT'].includes(err?.cause?.code))
        result.code = 'GO_'+err.cause.code;

    } finally {
      this.#budget.settle(attemptId,{eventId, outcome:result.status === 'interrupted' ? 'unknown' : result.status,
        code:result.code, usage:result.usage,responseId:result.responseId});
    }
    return result;
  }
  dispose() {
    this.#key = undefined;
    this.#session = undefined;
    this.#reasoning.clear();
  }
}
