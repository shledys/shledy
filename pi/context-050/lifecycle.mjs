import { createHash } from 'node:crypto';
import path from 'node:path';

export const CONTEXT_050_STATE_VERSION = 1;

const MAX_DELIVERED = 512;
const MAX_CANON_DEPTH = 128;
const HASH64_RE = /^[a-f0-9]{64}$/;
const REPEAT_TOOLS = Object.freeze(['list', 'verify', 'search']);
const COUNTER_KEYS = Object.freeze(['repeats', 'repeatSavedBytes', 'epochBumps', 'restores', 'pruned']);

const plainObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

function isValidWorkspaceKey(value) {
  return typeof value === 'string' && HASH64_RE.test(value);
}

function incSafe(current, delta) {
  const base = Number.isSafeInteger(current) && current >= 0 ? current : 0;
  const add = Number.isSafeInteger(delta) && delta > 0 ? delta : 0;
  const next = base + add;
  return Number.isSafeInteger(next) ? next : Number.MAX_SAFE_INTEGER;
}

function utf8Bytes(text) {
  return Buffer.byteLength(typeof text === 'string' ? text : '', 'utf8');
}

function argsKeyOf(args) {
  return sha256Hex(canonicalJson(args === undefined || args === null ? {} : args));
}

export function sha256Hex(value) {
  try {
    const hash = createHash('sha256');
    if (typeof value === 'string') hash.update(value, 'utf8');
    else if (Buffer.isBuffer(value) || value instanceof Uint8Array) hash.update(value);
    else hash.update(String(value ?? ''), 'utf8');
    return hash.digest('hex');
  } catch {
    return createHash('sha256').update('', 'utf8').digest('hex');
  }
}

export function workspaceKeyFor(workspaceRoot) {
  try {
    if (typeof workspaceRoot !== 'string' || workspaceRoot.trim().length === 0) return null;
    let resolved = path.resolve(workspaceRoot);
    if (process.platform === 'win32') {
      resolved = resolved.replace(/\\/g, '/');
      if (/^[A-Za-z]:/.test(resolved)) resolved = resolved[0].toLowerCase() + resolved.slice(1);
    }
    return sha256Hex(resolved);
  } catch {
    return null;
  }
}

export function canonicalJson(value) {
  const stack = new Set();

  function serialize(v, inArray, depth) {
    if (depth > MAX_CANON_DEPTH) return inArray ? 'null' : undefined;
    if (v === null) return 'null';
    const t = typeof v;
    if (t === 'string') return JSON.stringify(v);
    if (t === 'number') return Number.isFinite(v) ? JSON.stringify(v) : 'null';
    if (t === 'boolean') return v ? 'true' : 'false';
    if (t === 'undefined' || t === 'function' || t === 'symbol') return inArray ? 'null' : undefined;
    if (t === 'bigint') return JSON.stringify(v.toString());
    if (t !== 'object') return inArray ? 'null' : undefined;

    const obj = v;
    if (typeof obj.toJSON === 'function') {
      let replacement;
      try {
        replacement = obj.toJSON();
      } catch {
        return inArray ? 'null' : undefined;
      }
      if (replacement !== obj) return serialize(replacement, inArray, depth + 1);
    }
    if (stack.has(obj)) return inArray ? 'null' : undefined;
    stack.add(obj);
    try {
      if (Array.isArray(obj)) {
        const parts = [];
        const len = obj.length;
        for (let i = 0; i < len; i++) {
          let item;
          try {
            item = serialize(obj[i], true, depth + 1);
          } catch {
            item = 'null';
          }
          parts.push(item === undefined ? 'null' : item);
        }
        return '[' + parts.join(',') + ']';
      }
      const keys = Object.keys(obj).sort();
      const parts = [];
      for (const key of keys) {
        let child;
        try {
          child = obj[key];
        } catch {
          continue;
        }
        let encoded;
        try {
          encoded = serialize(child, false, depth + 1);
        } catch {
          encoded = undefined;
        }
        if (encoded === undefined) continue;
        parts.push(JSON.stringify(key) + ':' + encoded);
      }
      return '{' + parts.join(',') + '}';
    } finally {
      stack.delete(obj);
    }
  }

  try {
    const out = serialize(value, false, 0);
    return out === undefined ? 'null' : out;
  } catch {
    return 'null';
  }
}

export function resultFingerprint(input) {
  const p = plainObj(input) ? input : {};
  const parts = [
    typeof p.workspaceKey === 'string' ? p.workspaceKey : '',
    Number.isSafeInteger(p.epoch) && p.epoch >= 0 ? p.epoch : 0,
    typeof p.name === 'string' ? p.name : '',
    typeof p.argsKey === 'string' ? p.argsKey : '',
    typeof p.status === 'string' ? p.status : '',
    typeof p.output === 'string' ? p.output : '',
  ];
  return sha256Hex(canonicalJson(parts));
}

function freshState(workspaceKey) {
  return {
    workspaceKey: isValidWorkspaceKey(workspaceKey) ? workspaceKey : null,
    epoch: 0,
    delivered: new Map(),
    counters: { repeats: 0, repeatSavedBytes: 0, epochBumps: 0, restores: 0, pruned: 0 },
  };
}

function restoreCounters(raw) {
  if (!plainObj(raw)) return null;
  const out = {};
  for (const key of COUNTER_KEYS) {
    const value = raw[key];
    if (!Number.isSafeInteger(value) || value < 0) return null;
    out[key] = value;
  }
  return out;
}

function restoreDelivered(raw) {
  if (!Array.isArray(raw)) return null;
  const entries = [];
  for (const entry of raw) {
    if (!Array.isArray(entry) || entry.length !== 2) return null;
    const callId = entry[0];
    const meta = entry[1];
    if (typeof callId !== 'string' || callId.length === 0) return null;
    if (!plainObj(meta)) return null;
    if (!Number.isSafeInteger(meta.epoch) || meta.epoch < 0) return null;
    if (typeof meta.status !== 'string' || typeof meta.name !== 'string') return null;
    if (typeof meta.argsKey !== 'string' || !HASH64_RE.test(meta.argsKey)) return null;
    entries.push([callId, { epoch: meta.epoch, status: meta.status, name: meta.name, argsKey: meta.argsKey }]);
  }
  return entries.length > MAX_DELIVERED ? entries.slice(entries.length - MAX_DELIVERED) : entries;
}

function resolveRequestedKey(options) {
  try {
    const opts = plainObj(options) ? options : {};
    const hasKey = Object.prototype.hasOwnProperty.call(opts, 'workspaceKey') && opts.workspaceKey !== undefined;
    if (!hasKey) return { supplied: false, valid: true, key: null };
    if (isValidWorkspaceKey(opts.workspaceKey)) return { supplied: true, valid: true, key: opts.workspaceKey };
    return { supplied: true, valid: false, key: null };
  } catch {
    return { supplied: true, valid: false, key: null };
  }
}

function tryRestore(saved, requested) {
  if (!plainObj(saved)) return null;
  if (saved.v !== CONTEXT_050_STATE_VERSION) return null;
  const savedKey = saved.workspaceKey === null ? null : (isValidWorkspaceKey(saved.workspaceKey) ? saved.workspaceKey : undefined);
  if (savedKey === undefined) return null;
  if (requested.supplied) {
    if (!requested.valid || requested.key !== savedKey) return null;
  }
  if (!Number.isSafeInteger(saved.epoch) || saved.epoch < 0) return null;
  const delivered = restoreDelivered(saved.delivered);
  if (!delivered) return null;
  const counters = restoreCounters(saved.counters);
  if (!counters) return null;
  return {
    workspaceKey: savedKey,
    epoch: saved.epoch,
    delivered: new Map(delivered),
    counters: {
      ...counters,
      restores: incSafe(counters.restores, 1),
    },
  };
}

export function createLifecycleState(saved = null, options = {}) {
  const requested = resolveRequestedKey(options);
  let restored = null;
  try {
    restored = tryRestore(saved, requested);
  } catch {
    restored = null;
  }
  let state = restored ?? freshState(requested.supplied && requested.valid ? requested.key : null);

  function ensureWorkspace(key) {
    if (!isValidWorkspaceKey(key)) return false;
    if (state.workspaceKey === key) return true;
    if (state.workspaceKey === null) {
      state.workspaceKey = key;
      return true;
    }
    state = freshState(key);
    return true;
  }

  function getEpoch() {
    return state.epoch;
  }

  function bumpEpoch(reason = 'mutation') {
    void reason;
    state.epoch = incSafe(state.epoch, 1);
    state.counters.epochBumps = incSafe(state.counters.epochBumps, 1);
    return state.epoch;
  }

  function recordDelivery(meta) {
    try {
      if (!plainObj(meta)) return false;
      const callId = meta.callId;
      if (typeof callId !== 'string' || callId.length === 0) return false;
      const name = typeof meta.name === 'string' ? meta.name : '';
      const status = typeof meta.status === 'string' ? meta.status : '';
      const epoch = Number.isSafeInteger(meta.epoch) && meta.epoch >= 0 ? meta.epoch : state.epoch;
      const entry = {
        epoch,
        status,
        name,
        argsKey: argsKeyOf(meta.args),
      };
      if (state.delivered.has(callId)) state.delivered.delete(callId);
      state.delivered.set(callId, entry);
      while (state.delivered.size > MAX_DELIVERED) {
        const oldest = state.delivered.keys().next().value;
        state.delivered.delete(oldest);
      }
      return true;
    } catch {
      return false;
    }
  }

  function noteRepeatUsed(savedBytes) {
    const bytes = Number.isFinite(savedBytes) && savedBytes > 0 ? Math.min(Math.floor(savedBytes), Number.MAX_SAFE_INTEGER) : 0;
    state.counters.repeats = incSafe(state.counters.repeats, 1);
    state.counters.repeatSavedBytes = incSafe(state.counters.repeatSavedBytes, bytes);
    return state.counters.repeats;
  }

  function pruneToWire(input) {
    try {
      if (!Array.isArray(input)) return 0;
      const present = new Set();
      for (const item of input) {
        if (plainObj(item) && item.type === 'function_call_output' && typeof item.call_id === 'string' && item.call_id.length > 0) {
          present.add(item.call_id);
        }
      }
      let removed = 0;
      for (const callId of [...state.delivered.keys()]) {
        if (!present.has(callId)) {
          state.delivered.delete(callId);
          removed++;
        }
      }
      if (removed > 0) state.counters.pruned = incSafe(state.counters.pruned, removed);
      return removed;
    } catch {
      return 0;
    }
  }

  function snapshot() {
    const delivered = [];
    for (const [callId, meta] of state.delivered) {
      delivered.push([callId, { epoch: meta.epoch, status: meta.status, name: meta.name, argsKey: meta.argsKey }]);
    }
    return {
      v: CONTEXT_050_STATE_VERSION,
      workspaceKey: state.workspaceKey,
      epoch: state.epoch,
      delivered,
      counters: { ...state.counters },
    };
  }

  function stats() {
    return {
      epoch: state.epoch,
      delivered: state.delivered.size,
      repeats: state.counters.repeats,
      repeatSavedBytes: state.counters.repeatSavedBytes,
      epochBumps: state.counters.epochBumps,
      restores: state.counters.restores,
      pruned: state.counters.pruned,
    };
  }

  function confirmRepeat(query) {
    try {
      return confirmRepeatImpl(query);
    } catch {
      return { repeat: false, reason: 'ERROR' };
    }
  }

  function confirmRepeatImpl(query) {
    const q = plainObj(query) ? query : {};
    const { input, name, args, result, workspaceKey } = q;
    if (typeof name !== 'string' || !REPEAT_TOOLS.includes(name)) return { repeat: false, reason: 'TOOL_NOT_ALLOWED' };
    if (plainObj(args) && args.forceFull === true) return { repeat: false, reason: 'FORCE_FULL' };
    if (!plainObj(result)) return { repeat: false, reason: 'INVALID_RESULT' };
    if (result.status !== 'ok' && result.status !== 'error') return { repeat: false, reason: 'STATUS_NOT_ELIGIBLE' };
    if (typeof result.output !== 'string') return { repeat: false, reason: 'INVALID_RESULT' };
    if (!isValidWorkspaceKey(workspaceKey) || workspaceKey !== state.workspaceKey) {
      return { repeat: false, reason: 'WORKSPACE_MISMATCH' };
    }
    if (name === 'search') {
      const data = plainObj(result.data) ? result.data : null;
      if (data && data.format === 'search-ranges-v1') return { repeat: false, reason: 'SEARCH_CANONICAL_EVIDENCE' };
      if (Array.isArray(result.evidence) && result.evidence.length > 0) {
        return { repeat: false, reason: 'SEARCH_CANONICAL_EVIDENCE' };
      }
    }
    if (!Array.isArray(input) || input.length === 0) return { repeat: false, reason: 'NO_INPUT' };
    if (state.delivered.size === 0) return { repeat: false, reason: 'NO_DELIVERED' };

    const currentArgsKey = argsKeyOf(args);
    const currentFp = resultFingerprint({
      workspaceKey: state.workspaceKey,
      epoch: state.epoch,
      name,
      argsKey: currentArgsKey,
      status: result.status,
      output: result.output,
    });

    const calls = new Map();
    const outputs = new Map();
    for (const item of input) {
      if (!plainObj(item)) continue;
      const callId = item.call_id;
      if (typeof callId !== 'string' || callId.length === 0) continue;
      if (item.type === 'function_call') {
        const existing = calls.get(callId);
        if (existing) {
          existing.unique = false;
          continue;
        }
        let argsKey = null;
        let valid = typeof item.name === 'string' && typeof item.arguments === 'string';
        if (valid) {
          try {
            argsKey = argsKeyOf(JSON.parse(item.arguments));
          } catch {
            valid = false;
          }
        }
        calls.set(callId, { name: typeof item.name === 'string' ? item.name : '', argsKey, valid, unique: true });
      } else if (item.type === 'function_call_output') {
        const existing = outputs.get(callId);
        if (existing) {
          existing.unique = false;
          continue;
        }
        const valid = typeof item.output === 'string';
        outputs.set(callId, { valid, unique: true, output: valid ? item.output : '' });
      }
    }

    const deliveredCountBefore = state.delivered.size;
    let found = null;
    let sawUniquePair = false;
    for (const [callId, out] of outputs) {
      if (!out.unique || !out.valid) continue;
      const call = calls.get(callId);
      if (!call || !call.unique || !call.valid) continue;
      sawUniquePair = true;
      const meta = state.delivered.get(callId);
      if (!meta) continue;
      if (meta.epoch !== state.epoch) continue;
      if (meta.name !== name || meta.status !== result.status) continue;
      if (meta.argsKey !== currentArgsKey) continue;
      if (call.name !== name || call.argsKey !== currentArgsKey) continue;
      const priorFp = resultFingerprint({
        workspaceKey: state.workspaceKey,
        epoch: state.epoch,
        name,
        argsKey: currentArgsKey,
        status: meta.status,
        output: out.output,
      });
      if (priorFp !== currentFp) continue;
      found = { callId, epoch: meta.epoch };
    }

    if (found) {
      return {
        repeat: true,
        previousCallId: found.callId,
        previousEpoch: found.epoch,
        outputBytes: utf8Bytes(result.output),
      };
    }
    if (deliveredCountBefore === 0) return { repeat: false, reason: 'NO_DELIVERED' };
    if (!sawUniquePair) return { repeat: false, reason: 'NO_UNIQUE_PAIR' };
    return { repeat: false, reason: 'NO_MATCH' };
  }

  return {
    ensureWorkspace,
    getEpoch,
    bumpEpoch,
    recordDelivery,
    confirmRepeat,
    noteRepeatUsed,
    pruneToWire,
    snapshot,
    stats,
  };
}
