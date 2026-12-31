import {external} from './registry.mjs'
// Session metadata store, config store and apply-journal helpers for the Shledy 0.9 Alpha shell.
import { mkdir, readdir, stat } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import os from 'node:os';
import {
  DEFAULT_MODEL,
  EFFORTS,
  GO_EFFORT,
  GO_PROVIDER,
  MODES,
  PROVIDER_IDS,
  SESSION_ID_RE,
  SESSION_STATUSES,
} from './constants.mjs';
import { ShellError } from './errors.mjs';
import { readJsonFile, sha256Buffer, writeFileAtomic } from './fs-atomic.mjs';
import { ledgerFromObject } from './usage.mjs';

const CONFIG_FILE = 'config.json';
const CONFIG_WARNING = 'config was invalid; defaults used';

const RECORD_KEYS = Object.freeze([
  'v', 'sessionId', 'createdAt', 'updatedAt', 'mode', 'provider', 'model', 'effort',
  'workspace', 'status', 'lastStop', 'pid', 'diff', 'apply', 'usage',
]);
const DIFF_KEYS = Object.freeze(['changed', 'files', 'insertions', 'deletions']);
const APPLY_REQUIRED = Object.freeze(['state', 'target', 'appliedAt', 'journal']);
const APPLY_OPTIONAL = Object.freeze(['undoneAt']);
const CONFIG_KEYS = Object.freeze(['v', 'provider', 'model', 'effort', 'mode']);
const LEDGER_KEYS = Object.freeze([
  'v', 'physicalPosts', 'attempts', 'usageKnown', 'input', 'cached', 'uncached',
  'output', 'reasoning', 'total', 'cachePercent', 'unknown',
]);
const LEDGER_TOKEN_FIELDS = Object.freeze(['input', 'cached', 'uncached', 'output', 'reasoning', 'total']);
const LEDGER_UNKNOWN_VALUES = Object.freeze(['input', 'cached', 'output', 'reasoning']);
const JOURNAL_ANY_RE = /^[A-Za-z0-9_-]{1,128}\.apply(?:\.\d+)?\.json$/;
const ISO_TS_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/;

function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function hasOwn(obj, key) {
  return Object.prototype.hasOwnProperty.call(obj, key);
}

function keysExact(obj, required, optional = []) {
  const allowed = new Set([...required, ...optional]);
  for (const key of Object.keys(obj)) {
    if (!allowed.has(key)) return false;
  }
  for (const key of required) {
    if (!hasOwn(obj, key)) return false;
  }
  return true;
}

function isNonNegInt(value) {
  return Number.isInteger(value) && value >= 0;
}

function hasControlChars(value) {
  return /[\x00-\x1f\x7f]/.test(value);
}

function isTimestamp(value) {
  return typeof value === 'string' && ISO_TS_RE.test(value) && Number.isFinite(Date.parse(value));
}

function assertSessionId(sessionId) {
  if (typeof sessionId !== 'string' || !SESSION_ID_RE.test(sessionId)) {
    throw new ShellError('SESSION_NOT_FOUND');
  }
}

// Journal basename for a session: <id>.apply.json for n=1, <id>.apply.<n>.json for n>1.
export function journalFileName(sessionId, n) {
  assertSessionId(sessionId);
  if (!Number.isInteger(n) || n < 1) throw new ShellError('USAGE', 'Invalid apply journal number.');
  return n === 1 ? sessionId + '.apply.json' : sessionId + '.apply.' + n + '.json';
}

export function isApplyJournalName(sessionId, fileName) {
  if (typeof sessionId !== 'string' || !SESSION_ID_RE.test(sessionId)) return false;
  if (typeof fileName !== 'string') return false;
  const escaped = sessionId.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp('^' + escaped + '\\.apply(?:\\.\\d+)?\\.json$').test(fileName);
}

function isAnyApplyJournalName(name) {
  return typeof name === 'string' && JOURNAL_ANY_RE.test(name);
}

export function defaultStateDir(env = process.env) {
  const raw = env && typeof env.SHLEDY_090_STATE === 'string' ? env.SHLEDY_090_STATE : '';
  if (raw.length > 0) return resolve(raw);
  return join(os.tmpdir(), 'shledy-product-090', 'state');
}

export function pidAlive(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0 || pid > 2147483647) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return Boolean(err) && err.code === 'EPERM';
  }
}

function defaultConfig() {
  return { v: 1, provider: 'chatgpt', model: DEFAULT_MODEL, effort: 'medium', mode: 'build' };
}

function selectionProblem(sel) {
  if (!isPlainObject(sel)) return { code: 'USAGE', message: '' };
  if (typeof sel.provider !== 'string' || (!PROVIDER_IDS.includes(sel.provider)&&!external(sel.provider))) return { code: 'UNKNOWN_PROVIDER', message: '' };
  if (typeof sel.model !== 'string' || sel.model.trim().length === 0 || sel.model.length > 100 || hasControlChars(sel.model)) {
    return { code: 'UNKNOWN_MODEL', message: '' };
  }
  if (typeof sel.effort !== 'string' || sel.effort.length === 0) return { code: 'UNKNOWN_EFFORT', message: '' };
  if (sel.provider === GO_PROVIDER) {
    if (sel.effort !== GO_EFFORT) {
      return { code: EFFORTS.includes(sel.effort) ? 'EFFORT_FIXED_FOR_PROVIDER' : 'UNKNOWN_EFFORT', message: '' };
    }
  } else if (!EFFORTS.includes(sel.effort)) {
    return { code: 'UNKNOWN_EFFORT', message: '' };
  }
  return null;
}

function parseStoredConfig(value) {
  if (!isPlainObject(value)) return null;
  if (!keysExact(value, CONFIG_KEYS)) return null;
  if (value.v !== 1) return null;
  if (!MODES.includes(value.mode)) return null;
  if (selectionProblem(value)) return null;
  return {
    v: 1,
    provider: value.provider,
    model: value.model,
    effort: value.effort,
    mode: value.mode,
  };
}

function normalizeConfigForSave(config) {
  if (!isPlainObject(config)) throw new ShellError('USAGE', 'Invalid config.');
  if (hasOwn(config, 'v') && config.v !== 1) throw new ShellError('STATE_CORRUPTED', 'Invalid config version.');
  if (!MODES.includes(config.mode)) throw new ShellError('USAGE', 'Unknown mode.');
  const problem = selectionProblem(config);
  if (problem) throw new ShellError(problem.code, problem.message);
  return {
    v: 1,
    provider: config.provider,
    model: config.model,
    effort: config.effort,
    mode: config.mode,
  };
}

function jsonEqual(a, b) {
  if (a === b) return true;
  if (typeof a !== typeof b) return false;
  if (a === null || b === null) return false;
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) {
      if (!jsonEqual(a[i], b[i])) return false;
    }
    return true;
  }
  if (typeof a === 'object') {
    const ka = Object.keys(a);
    const kb = Object.keys(b);
    if (ka.length !== kb.length) return false;
    for (const k of ka) {
      if (!hasOwn(b, k)) return false;
      if (!jsonEqual(a[k], b[k])) return false;
    }
    return true;
  }
  return false;
}

function structuralLedger(value) {
  if (!isPlainObject(value)) return false;
  if (!keysExact(value, LEDGER_KEYS)) return false;
  if (value.v !== 1) return false;
  if (value.physicalPosts !== null && !isNonNegInt(value.physicalPosts)) return false;
  if (!isNonNegInt(value.attempts)) return false;
  if (typeof value.usageKnown !== 'boolean') return false;
  for (const key of LEDGER_TOKEN_FIELDS) {
    if (value[key] !== null && !isNonNegInt(value[key])) return false;
  }
  if (value.cachePercent !== null && !(typeof value.cachePercent === 'number' && Number.isFinite(value.cachePercent) && value.cachePercent >= 0 && value.cachePercent <= 100)) {
    return false;
  }
  if (!Array.isArray(value.unknown)) return false;
  for (const item of value.unknown) {
    if (typeof item !== 'string' || !LEDGER_UNKNOWN_VALUES.includes(item)) return false;
  }
  return true;
}

function validLedger(value) {
  if (!structuralLedger(value)) return false;
  let normalized;
  try {
    normalized = ledgerFromObject(value);
  } catch {
    return false;
  }
  if (!structuralLedger(normalized)) return false;
  return jsonEqual(normalized, value);
}

function validDiff(value) {
  if (!isPlainObject(value)) return false;
  if (!keysExact(value, DIFF_KEYS)) return false;
  if (typeof value.changed !== 'boolean') return false;
  if (!Array.isArray(value.files)) return false;
  for (const file of value.files) {
    if (typeof file !== 'string' || file.length === 0 || file.length > 500 || hasControlChars(file)) return false;
  }
  if (!isNonNegInt(value.insertions) || !isNonNegInt(value.deletions)) return false;
  return true;
}

function validApply(value, sessionId) {
  if (!isPlainObject(value)) return false;
  if (!keysExact(value, APPLY_REQUIRED, APPLY_OPTIONAL)) return false;
  if (value.state !== 'applied' && value.state !== 'undone') return false;
  if (typeof value.target !== 'string' || value.target.length === 0 || value.target.length > 4096 || hasControlChars(value.target)) return false;
  if (!isTimestamp(value.appliedAt)) return false;
  if (hasOwn(value, 'undoneAt') && !isTimestamp(value.undoneAt)) return false;
  if (typeof value.journal !== 'string' || !isApplyJournalName(sessionId, value.journal)) return false;
  return true;
}

function validateRecord(record) {
  try {
    if (!isPlainObject(record)) return false;
    if (!keysExact(record, RECORD_KEYS)) return false;
    if (record.v !== 1) return false;
    if (typeof record.sessionId !== 'string' || !SESSION_ID_RE.test(record.sessionId)) return false;
    if (!isTimestamp(record.createdAt) || !isTimestamp(record.updatedAt)) return false;
    if (!MODES.includes(record.mode)) return false;
    const problem = selectionProblem({ provider: record.provider, model: record.model, effort: record.effort });
    if (problem) return false;
    if (typeof record.workspace !== 'string' || record.workspace.length === 0 || record.workspace.length > 4096 || hasControlChars(record.workspace)) return false;
    if (!SESSION_STATUSES.includes(record.status)) return false;
    if (record.lastStop !== null) {
      if (typeof record.lastStop !== 'string' || record.lastStop.length > 120 || hasControlChars(record.lastStop)) return false;
    }
    if (record.pid !== null) {
      if (!Number.isInteger(record.pid)) return false;
    }
    if (record.diff !== null && !validDiff(record.diff)) return false;
    if (record.apply !== null && !validApply(record.apply, record.sessionId)) return false;
    if (record.usage !== null && !validLedger(record.usage)) return false;
    return true;
  } catch {
    return false;
  }
}

export class SessionStore {
  constructor(stateDir) {
    this._stateDir = resolve(stateDir || defaultStateDir());
  }

  get stateDir() {
    return this._stateDir;
  }

  sessionsDir() {
    return join(this._stateDir, 'sessions');
  }

  coreStateDir() {
    return join(this._stateDir, 'core');
  }

  configPath() {
    return join(this._stateDir, CONFIG_FILE);
  }

  sessionFile(sessionId) {
    assertSessionId(sessionId);
    return join(this.sessionsDir(), sessionId + '.json');
  }

  async init() {
    await mkdir(this.sessionsDir(), { recursive: true, mode: 0o700 });
    await mkdir(join(this.coreStateDir(), 'pi-runs'), { recursive: true, mode: 0o700 });
  }

  async loadConfig() {
    const res = await readJsonFile(this.configPath());
    if (res.missing) return { config: defaultConfig(), warning: null };
    if (!res.ok) return { config: defaultConfig(), warning: CONFIG_WARNING };
    const config = parseStoredConfig(res.value);
    if (!config) return { config: defaultConfig(), warning: CONFIG_WARNING };
    return { config, warning: null };
  }

  async saveConfig(config) {
    const clean = normalizeConfigForSave(config);
    await writeFileAtomic(this.configPath(), JSON.stringify(clean, null, 2) + '\n', { mode: 0o600 });
    return clean;
  }

  async create(meta) {
    if (!isPlainObject(meta)) throw new ShellError('USAGE', 'Invalid session metadata.');
    if (typeof meta.sessionId !== 'string' || !SESSION_ID_RE.test(meta.sessionId)) {
      throw new ShellError('USAGE', 'Invalid session id.');
    }
    if (!MODES.includes(meta.mode)) throw new ShellError('USAGE', 'Unknown mode.');
    const problem = selectionProblem(meta);
    if (problem) throw new ShellError(problem.code, problem.message);
    if (typeof meta.workspace !== 'string' || meta.workspace.length === 0 || meta.workspace.length > 4096 || meta.workspace.includes('\0')) {
      throw new ShellError('USAGE', 'Invalid workspace.');
    }
    const file = this.sessionFile(meta.sessionId);
    let exists = true;
    try {
      await stat(file);
    } catch (err) {
      if (err && err.code === 'ENOENT') exists = false;
      else throw err;
    }
    if (exists) throw new ShellError('SESSION_EXISTS', 'Session already exists.');
    const now = new Date().toISOString();
    const record = {
      v: 1,
      sessionId: meta.sessionId,
      createdAt: now,
      updatedAt: now,
      mode: meta.mode,
      provider: meta.provider,
      model: meta.model,
      effort: meta.effort,
      workspace: resolve(meta.workspace),
      status: 'running',
      lastStop: null,
      pid: process.pid,
      diff: null,
      apply: null,
      usage: null,
    };
    if (!validateRecord(record)) throw new ShellError('USAGE', 'Invalid session metadata.');
    await writeFileAtomic(file, JSON.stringify(record, null, 2) + '\n', { mode: 0o600 });
    return { ...record };
  }

  async save(record) {
    if (!isPlainObject(record)) throw new ShellError('STATE_CORRUPTED', 'Refusing to save an invalid session record.');
    const now = new Date().toISOString();
    const next = { ...record, updatedAt: now };
    if (!validateRecord(next)) throw new ShellError('STATE_CORRUPTED', 'Refusing to save an invalid session record.');
    try {
      record.updatedAt = now;
    } catch {}
    await writeFileAtomic(this.sessionFile(next.sessionId), JSON.stringify(next, null, 2) + '\n', { mode: 0o600 });
    return next;
  }

  async read(sessionId) {
    if (typeof sessionId !== 'string' || !SESSION_ID_RE.test(sessionId)) throw new ShellError('SESSION_NOT_FOUND');
    const res = await readJsonFile(this.sessionFile(sessionId));
    if (res.missing) throw new ShellError('SESSION_NOT_FOUND');
    if (!res.ok) throw new ShellError('SESSION_CORRUPTED');
    if (!validateRecord(res.value)) throw new ShellError('SESSION_CORRUPTED');
    return { ...res.value };
  }

  async update(sessionId, patch) {
    if (!isPlainObject(patch)) throw new ShellError('USAGE', 'Invalid session update.');
    if (hasOwn(patch, 'sessionId') && patch.sessionId !== sessionId) {
      throw new ShellError('USAGE', 'sessionId cannot be changed.');
    }
    if (hasOwn(patch, 'v') && patch.v !== 1) {
      throw new ShellError('USAGE', 'Session version cannot be changed.');
    }
    const current = await this.read(sessionId);
    const merged = { ...current, ...patch };
    return await this.save(merged);
  }

  async list() {
    let names;
    try {
      names = await readdir(this.sessionsDir());
    } catch (err) {
      if (err && err.code === 'ENOENT') return { sessions: [], corrupted: [] };
      throw err;
    }
    const sessions = [];
    const corrupted = [];
    for (const name of names) {
      if (typeof name !== 'string' || !name.endsWith('.json')) continue;
      if (isAnyApplyJournalName(name)) continue;
      const sessionId = name.slice(0, -'.json'.length);
      const res = await readJsonFile(join(this.sessionsDir(), name));
      if (res.missing) continue;
      if (!res.ok || !validateRecord(res.value)) {
        corrupted.push({ sessionId, code: 'SESSION_CORRUPTED' });
        continue;
      }
      sessions.push({ ...res.value });
    }
    sessions.sort((a, b) => {
      const ta = Date.parse(a.updatedAt);
      const tb = Date.parse(b.updatedAt);
      if (ta !== tb) return tb - ta;
      return a.sessionId < b.sessionId ? -1 : a.sessionId > b.sessionId ? 1 : 0;
    });
    corrupted.sort((a, b) => (a.sessionId < b.sessionId ? -1 : a.sessionId > b.sessionId ? 1 : 0));
    return { sessions, corrupted };
  }

  async latest() {
    const { sessions } = await this.list();
    return sessions.length > 0 ? sessions[0] : null;
  }

  async listApplyJournals(sessionId) {
    assertSessionId(sessionId);
    let names;
    try {
      names = await readdir(this.sessionsDir());
    } catch (err) {
      if (err && err.code === 'ENOENT') return [];
      throw err;
    }
    // Sort in apply-sequence order: <id>.apply.json (1), <id>.apply.2.json (2), ...
    const seq = (name) => {
      const m = /\.apply(?:\.(\d+))?\.json$/.exec(name);
      if (!m) return Number.MAX_SAFE_INTEGER;
      return m[1] === undefined ? 1 : Number(m[1]);
    };
    return names
      .filter((name) => isApplyJournalName(sessionId, name))
      .sort((a, b) => seq(a) - seq(b) || (a < b ? -1 : a > b ? 1 : 0));
  }

  async readApplyJournal(sessionId, fileName) {
    assertSessionId(sessionId);
    if (!isApplyJournalName(sessionId, fileName)) {
      throw new ShellError('JOURNAL_CORRUPTED', 'Invalid apply journal name.');
    }
    const res = await readJsonFile(join(this.sessionsDir(), fileName));
    if (res.missing) return { missing: true };
    if (!res.ok) throw new ShellError('JOURNAL_CORRUPTED');
    return res.value;
  }

  async writeApplyJournal(sessionId, fileName, journal) {
    assertSessionId(sessionId);
    if (!isApplyJournalName(sessionId, fileName)) {
      throw new ShellError('JOURNAL_CORRUPTED', 'Invalid apply journal name.');
    }
    let raw;
    try {
      raw = JSON.stringify(journal, null, 2);
    } catch {
      throw new ShellError('JOURNAL_CORRUPTED', 'Could not serialize the apply journal.');
    }
    if (typeof raw !== 'string') throw new ShellError('JOURNAL_CORRUPTED', 'Could not serialize the apply journal.');
    await writeFileAtomic(join(this.sessionsDir(), fileName), raw + '\n', { mode: 0o600 });
    return fileName;
  }

  reconcile(record) {
    if (!isPlainObject(record)) return record;
    if (record.status === 'running') {
      const alive = Number.isSafeInteger(record.pid) && record.pid > 0 && pidAlive(record.pid);
      if (!alive) {
        return { ...record, status: 'interrupted', lastStop: 'PROCESS_EXITED', pid: null };
      }
    }
    return record;
  }

  static validateRecord(record) {
    return validateRecord(record);
  }
}
