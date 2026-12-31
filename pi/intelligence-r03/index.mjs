// Shledy R03 — JS bridge for the local Rust linked-code intelligence engine.
// No import-time side effects: the native addon is loaded only inside createIntelligence().
// Data comes exclusively from the request snapshot; no project files are read.
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const MAX_SOURCES = 2048;
const MAX_TOTAL_SOURCE_BYTES = 8 * 1024 * 1024;
const MAX_TASK_BYTES = 64 * 1024;
const MAX_REVISION_BYTES = 512;
const MAX_PATH_BYTES = 1024;
const MAX_TARGETS = 256;
const MAX_SYMBOL_BYTES = 256;
const MAX_OUTPUT_BYTES = 8 * 1024 * 1024;
const MAX_OUTPUT_RANGES = 64;
const MAX_REQUEST_BYTES = 32 * 1024 * 1024;

// C0 controls, DEL and C1 controls (Rust char::is_control parity).
const CONTROL_RE = /[\u0000-\u001f\u007f-\u009f]/;

// V8 implements well-formedness checks natively (ES2024); keep the manual scan as a fallback.
const nativeIsWellFormed = typeof ''.isWellFormed === 'function' ? (s) => s.isWellFormed() : null;

function hasLoneSurrogate(s) {
  if (nativeIsWellFormed !== null) return !nativeIsWellFormed(s);
  for (let i = 0; i < s.length; i += 1) {
    const c = s.charCodeAt(i);
    if (c >= 0xd800 && c <= 0xdbff) {
      const n = i + 1 < s.length ? s.charCodeAt(i + 1) : 0;
      if (n >= 0xdc00 && n <= 0xdfff) {
        i += 1;
        continue;
      }
      return true;
    }
    if (c >= 0xdc00 && c <= 0xdfff) return true;
  }
  return false;
}

function invalid(message) {
  const err = new Error(`INVALID_REQUEST: ${message}`);
  err.code = 'ERR_INTELLIGENCE_070_INVALID_REQUEST';
  return err;
}

function byteLength(text) {
  return Buffer.byteLength(text, 'utf8');
}

function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function validateSnapshotPath(p, label) {
  if (typeof p !== 'string') throw invalid(`${label} must be a string`);
  if (p.length === 0) throw invalid(`${label} must not be empty`);
  if (byteLength(p) > MAX_PATH_BYTES) throw invalid(`${label} is too long`);
  if (p.startsWith('/') || p.startsWith('\\')) throw invalid(`${label} must be root-relative, not absolute`);
  if (p.includes('\\')) throw invalid(`${label} must use '/' separators (backslash is ambiguous)`);
  if (p.includes(':')) throw invalid(`${label} must not contain ':' (drive/stream separator)`);
  if (CONTROL_RE.test(p)) throw invalid(`${label} must not contain control characters`);
  if (hasLoneSurrogate(p)) throw invalid(`${label} must be valid UTF-16 without lone surrogates`);
  if (p.endsWith('/')) throw invalid(`${label} must name a file, not a directory`);
  for (const seg of p.split('/')) {
    if (seg.length === 0 || seg === '.' || seg === '..') {
      throw invalid(`${label} must not contain empty, '.' or '..' segments`);
    }
  }
}

function validateBudget(value, name, max) {
  if (typeof value !== 'number') throw invalid(`${name} must be a number`);
  if (!Number.isFinite(value) || !Number.isInteger(value) || value < 1 || value > max) {
    throw invalid(`${name} must be an integer in [1, ${max}]`);
  }
}

const REQUEST_KEYS = new Set(['task', 'sources', 'targets', 'maxBytes', 'maxRanges']);
const SOURCE_KEYS = new Set(['path', 'revision', 'text']);
const TARGET_KEYS = new Set(['path', 'symbol']);
const ZERO_WIDTH_RE = /[\u200b-\u200d\u2060\ufeff]/;
const hasOwn = Object.prototype.hasOwnProperty;

// True only for a plain record (Object.prototype or null prototype, no toJSON hook) whose own
// enumerable string keys are exactly `keys`. Everything else takes the canonical round-trip path.
function isExactRecord(value, keys) {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) return false;
  if (typeof value.toJSON === 'function') return false;
  let count = 0;
  for (const key in value) {
    if (!hasOwn.call(value, key)) continue;
    if (!keys.has(key)) return false;
    count += 1;
  }
  return count === keys.size;
}

// Fast single-serialization path for the common valid request shape. Applies the same rules as
// validateRequest to the live request and copies only the contract fields into a fresh plain
// payload, so a single JSON.stringify produces the same bytes the round-trip did. Returns null
// (caller falls back to the canonical path) for every request whose JSON semantics could differ:
// unknown fields, toJSON hooks, non-plain prototypes, accessors yielding non-strings, exotic
// values (BigInt/cyclic included) and any validation failure. Rejection behavior is therefore
// always owned by the canonical path and stays identical in available/unavailable modes.
function buildFastPayload(request) {
  if (!isExactRecord(request, REQUEST_KEYS)) return null;
  const task = request.task;
  const maxBytes = request.maxBytes;
  const maxRanges = request.maxRanges;
  const sources = request.sources;
  const targets = request.targets;
  if (typeof task !== 'string' || typeof maxBytes !== 'number' || typeof maxRanges !== 'number') return null;
  if (!Array.isArray(sources) || !Array.isArray(targets)) return null;
  if (sources.length > MAX_SOURCES || targets.length > MAX_TARGETS) return null;
  if (hasLoneSurrogate(task) || byteLength(task) > MAX_TASK_BYTES) return null;
  validateBudget(maxBytes, 'maxBytes', MAX_OUTPUT_BYTES);
  validateBudget(maxRanges, 'maxRanges', MAX_OUTPUT_RANGES);
  const seen = new Set();
  const outSources = new Array(sources.length);
  let total = 0;
  for (let i = 0; i < sources.length; i += 1) {
    const s = sources[i];
    if (!isExactRecord(s, SOURCE_KEYS)) return null;
    const sourcePath = s.path;
    const revision = s.revision;
    const text = s.text;
    if (typeof sourcePath !== 'string' || typeof revision !== 'string' || typeof text !== 'string') return null;
    validateSnapshotPath(sourcePath, `sources[${i}].path`);
    if (byteLength(revision) > MAX_REVISION_BYTES) return null;
    if (CONTROL_RE.test(revision) || hasLoneSurrogate(revision)) return null;
    if (hasLoneSurrogate(text)) return null;
    if (seen.has(sourcePath)) return null;
    seen.add(sourcePath);
    total += byteLength(text);
    if (total > MAX_TOTAL_SOURCE_BYTES) return null;
    outSources[i] = { path: sourcePath, revision, text };
  }
  const outTargets = new Array(targets.length);
  for (let i = 0; i < targets.length; i += 1) {
    const t = targets[i];
    if (!isExactRecord(t, TARGET_KEYS)) return null;
    const targetPath = t.path;
    const symbol = t.symbol;
    if (typeof targetPath !== 'string' || typeof symbol !== 'string') return null;
    validateSnapshotPath(targetPath, `targets[${i}].path`);
    if (hasLoneSurrogate(symbol)) return null;
    if (symbol.length === 0 || symbol.trim() !== symbol) return null;
    if (byteLength(symbol) > MAX_SYMBOL_BYTES) return null;
    if (/\s/.test(symbol) || CONTROL_RE.test(symbol) || ZERO_WIDTH_RE.test(symbol)) return null;
    outTargets[i] = { path: targetPath, symbol };
  }
  return { task, sources: outSources, targets: outTargets, maxBytes, maxRanges };
}

// Validate the request before it is serialized or handed to the native engine. This keeps
// the rejection contract identical when the Rust binary is unavailable.
function validateRequest(request) {
  if (!isPlainObject(request)) throw invalid('request must be an object');
  if (typeof request.task !== 'string') throw invalid('task must be a string');
  if (hasLoneSurrogate(request.task)) throw invalid('task must not contain lone surrogates');
  if (byteLength(request.task) > MAX_TASK_BYTES) throw invalid(`task exceeds ${MAX_TASK_BYTES} bytes`);
  validateBudget(request.maxBytes, 'maxBytes', MAX_OUTPUT_BYTES);
  validateBudget(request.maxRanges, 'maxRanges', MAX_OUTPUT_RANGES);
  if (!Array.isArray(request.sources)) throw invalid('sources must be an array');
  if (request.sources.length > MAX_SOURCES) throw invalid(`sources exceed ${MAX_SOURCES} files`);
  const seen = new Set();
  let total = 0;
  for (let i = 0; i < request.sources.length; i += 1) {
    const s = request.sources[i];
    if (!isPlainObject(s)) throw invalid(`sources[${i}] must be an object`);
    validateSnapshotPath(s.path, `sources[${i}].path`);
    if (typeof s.revision !== 'string') throw invalid(`sources[${i}].revision must be a string`);
    if (byteLength(s.revision) > MAX_REVISION_BYTES) throw invalid(`sources[${i}].revision is too long`);
    if (CONTROL_RE.test(s.revision) || hasLoneSurrogate(s.revision)) throw invalid(`sources[${i}].revision is invalid`);
    if (typeof s.text !== 'string') throw invalid(`sources[${i}].text must be a string`);
    if (hasLoneSurrogate(s.text)) throw invalid(`sources[${i}].text must not contain lone surrogates`);
    if (seen.has(s.path)) throw invalid(`duplicate or conflicting source path: ${s.path}`);
    seen.add(s.path);
    total += byteLength(s.text);
    if (total > MAX_TOTAL_SOURCE_BYTES) throw invalid(`snapshot text exceeds ${MAX_TOTAL_SOURCE_BYTES} bytes`);
  }
  if (!Array.isArray(request.targets)) throw invalid('targets must be an array');
  if (request.targets.length > MAX_TARGETS) throw invalid(`targets exceed ${MAX_TARGETS} entries`);
  for (let i = 0; i < request.targets.length; i += 1) {
    const t = request.targets[i];
    if (!isPlainObject(t)) throw invalid(`targets[${i}] must be an object`);
    validateSnapshotPath(t.path, `targets[${i}].path`);
    if (typeof t.symbol !== 'string') throw invalid(`targets[${i}].symbol must be a string`);
    if (hasLoneSurrogate(t.symbol)) throw invalid(`targets[${i}].symbol must not contain lone surrogates`);
    if (t.symbol.length === 0 || t.symbol.trim() !== t.symbol) {
      throw invalid(`targets[${i}].symbol must be a non-empty trimmed string`);
    }
    if (byteLength(t.symbol) > MAX_SYMBOL_BYTES) throw invalid(`targets[${i}].symbol is too long`);
    if (/\s/.test(t.symbol) || CONTROL_RE.test(t.symbol) || /[\u200b-\u200d\u2060\ufeff]/.test(t.symbol)) {
      throw invalid(`targets[${i}].symbol must not contain whitespace, control or zero-width format characters`);
    }
  }
  validateCochange(request.cochange);
}

const MAX_COCHANGE_EDGES = 4096;
const MAX_COCHANGE_WEIGHT = 1000000;

function validateCochange(value) {
  if (value === undefined || value === null) return null;
  if (!Array.isArray(value)) throw invalid('cochange must be an array');
  if (value.length > MAX_COCHANGE_EDGES) throw invalid('cochange exceeds 4096 edges');
  const out = new Array(value.length);
  for (let i = 0; i < value.length; i += 1) {
    const e = value[i];
    if (!isPlainObject(e)) throw invalid('cochange[' + i + '] must be an object');
    for (const k of Object.keys(e)) {
      if (k !== 'a' && k !== 'b' && k !== 'weight') throw invalid('cochange[' + i + '] has unknown key ' + k);
    }
    validateSnapshotPath(e.a, 'cochange[' + i + '].a');
    validateSnapshotPath(e.b, 'cochange[' + i + '].b');
    if (e.a === e.b) throw invalid('cochange[' + i + '] self edge is not allowed');
    let weight = 1;
    if (Object.prototype.hasOwnProperty.call(e, 'weight')) {
      const w = e.weight;
      if (typeof w !== 'number' || !Number.isFinite(w) || w <= 0 || w > MAX_COCHANGE_WEIGHT) {
        throw invalid('cochange[' + i + '].weight must be a finite number in (0, 1000000]');
      }
      weight = w;
    }
    out[i] = { a: e.a, b: e.b, weight };
  }
  return out;
}

function defaultAddonPath() {
  const envPath = process.env.SHLEDY_INTELLIGENCE_R03_ADDON || process.env.SHLEDY_INTELLIGENCE_070_ADDON;
  if (typeof envPath === 'string' && envPath.length > 0) return path.resolve(envPath);
  return fileURLToPath(new URL('../../native/intelligence-r03/target/release/shledy_intelligence_r03.node', import.meta.url));
}

function loadNative(options) {
  let addonPath = defaultAddonPath();
  if (options && Object.prototype.hasOwnProperty.call(options, 'addonPath')) {
    if (typeof options.addonPath !== 'string' || options.addonPath.length === 0) return null;
    addonPath = path.resolve(options.addonPath);
  }
  try {
    const req = createRequire(import.meta.url);
    const mod = req(addonPath);
    if (!mod || typeof mod.createEngine !== 'function' || typeof mod.collect !== 'function' || typeof mod.close !== 'function') {
      return null;
    }
    return mod;
  } catch {
    return null;
  }
}

/**
 * Create an isolated intelligence instance backed by one long-lived native engine handle.
 * @param {{addonPath?: string | null}} [options] test/packaging override for the addon path
 */
export function createIntelligence(options = {}) {
  if (options !== undefined && options !== null && !isPlainObject(options)) {
    throw new TypeError('createIntelligence options must be an object');
  }
  const addon = loadNative(options);
  let handle = 0;
  let available = false;
  if (addon) {
    try {
      handle = addon.createEngine();
      available = Number.isInteger(handle) && handle > 0;
    } catch {
      available = false;
      handle = 0;
    }
  }
  let closed = false;
  let queue = Promise.resolve();

  const enqueue = (task) => {
    const p = queue.then(task, task);
    queue = p.then(() => undefined, () => undefined);
    return p;
  };

  const instance = {
    get backend() {
      return available ? 'rust' : 'unavailable';
    },
    collect(request) {
      return enqueue(async () => {
        if (closed) {
          const err = new Error('INTELLIGENCE_070_CLOSED: intelligence instance is closed');
          err.code = 'ERR_INTELLIGENCE_070_CLOSED';
          throw err;
        }
        // Fast path: a directly validated, freshly built plain payload is serialized exactly once.
        // Any request shape that needs JSON round-trip semantics falls back to the canonical path.
        let fastPayload = null;
        try {
          fastPayload = buildFastPayload(request);
        } catch {
          fastPayload = null;
        }
        let json;
        if (fastPayload !== null) {
          json = JSON.stringify(fastPayload);
          if (Buffer.byteLength(json, 'utf8') > MAX_REQUEST_BYTES) {
            throw invalid(`request JSON exceeds ${MAX_REQUEST_BYTES} bytes`);
          }
        } else {
          // Canonical JSON round-trip first: this rejects cyclic/BigInt values, applies toJSON()
          // and gives both available and unavailable modes identical validation semantics.
          let roundTripped;
          try {
            roundTripped = JSON.stringify(request);
          } catch {
            throw invalid('request is not JSON-serializable');
          }
          if (typeof roundTripped !== 'string') throw invalid('request must serialize to a JSON object');
          if (Buffer.byteLength(roundTripped, 'utf8') > MAX_REQUEST_BYTES) {
            throw invalid(`request JSON exceeds ${MAX_REQUEST_BYTES} bytes`);
          }
          let canonical;
          try {
            canonical = JSON.parse(roundTripped);
          } catch {
            throw invalid('request is not JSON-serializable');
          }
          validateRequest(canonical);
          const canonicalPayload = {
            task: canonical.task,
            sources: canonical.sources.map((s) => ({ path: s.path, revision: s.revision, text: s.text })),
            targets: canonical.targets.map((t) => ({ path: t.path, symbol: t.symbol })),
            maxBytes: canonical.maxBytes,
            maxRanges: canonical.maxRanges,
          };
          const cochange = validateCochange(canonical.cochange);
          if (cochange !== null) canonicalPayload.cochange = cochange;
          json = JSON.stringify(canonicalPayload);
          if (Buffer.byteLength(json, 'utf8') > MAX_REQUEST_BYTES) {
            throw invalid(`request JSON exceeds ${MAX_REQUEST_BYTES} bytes`);
          }
        }
        if (!available) {
          return { backend: 'unavailable', ranges: [], abstained: true };
        }
        let raw;
        try {
          raw = addon.collect(handle, json);
        } catch (cause) {
          const message = cause && cause.message ? cause.message : String(cause);
          const err = new Error(`INTELLIGENCE_070_ENGINE_ERROR: ${message}`);
          err.code = 'ERR_INTELLIGENCE_070_ENGINE_ERROR';
          if (message.startsWith('INVALID_REQUEST:') || message.startsWith('REQUEST_TOO_LARGE:') || message.startsWith('INVALID_ARGS:')) {
            err.code = 'ERR_INTELLIGENCE_070_INVALID_REQUEST';
            err.message = message;
          }
          throw err;
        }
        let response;
        try {
          response = JSON.parse(raw);
        } catch {
          const err = new Error('INTELLIGENCE_070_ENGINE_ERROR: malformed engine response');
          err.code = 'ERR_INTELLIGENCE_070_ENGINE_ERROR';
          throw err;
        }
        return response;
      });
    },
    stats() {
      return enqueue(async () => {
        if (closed) {
          const err = new Error('INTELLIGENCE_070_CLOSED: intelligence instance is closed');
          err.code = 'ERR_INTELLIGENCE_070_CLOSED';
          throw err;
        }
        if (!available) return { backend: 'unavailable', active: false, closed: false };
        const data = JSON.parse(addon.stats(handle));
        data.backend = 'rust';
        data.active = true;
        data.closed = false;
        return data;
      });
    },
    graphFeatures(request) {
      return enqueue(async () => {
        if (closed || !available || typeof addon?.graphFeatures !== 'function') {
          return { ok: false, backend: 'unavailable', features: [] };
        }
        try {
          const raw = addon.graphFeatures(handle, JSON.stringify(request));
          return { backend: 'rust', ...JSON.parse(raw) };
        } catch {
          return { ok: false, backend: 'rust', features: [] };
        }
      });
    },
    close() {
      const p = enqueue(async () => {
        if (closed) return;
        closed = true;
        if (available) {
          try {
            addon.close(handle);
          } catch {
            // closing is best-effort and idempotent; the handle is gone from JS either way
          }
          available = false;
          handle = 0;
        }
      });
      return p;
    },
  };
  return instance;
}

export function loadNativeTools(options = {}) {
  const addon = loadNative(options);
  if (!addon) {
    return {
      backend: 'unavailable',
      lowerEdits: null,
      analyzeContract: null,
    };
  }
  return {
    backend: 'rust',
    lowerEdits: typeof addon.lowerEdits === 'function'
      ? (req) => JSON.parse(addon.lowerEdits(JSON.stringify(req)))
      : null,
    analyzeContract: typeof addon.analyzeContract === 'function'
      ? (req) => JSON.parse(addon.analyzeContract(JSON.stringify(req)))
      : null,
  };
}

export default { createIntelligence, loadNativeTools };