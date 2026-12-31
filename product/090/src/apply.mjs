// Journaled, revision-checked apply/undo service over Core's patch application.
import { readFile, stat, unlink } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { ERROR_TEXT, ShellError, errorCode, isShellError, toShellError } from './errors.mjs';
import { isInside, sha256Buffer, writeFileAtomic } from './fs-atomic.mjs';
import { journalFileName } from './session.mjs';

const SAFE_DETAIL_RE = /^[A-Za-z0-9_./ ,\\-]+$/;
const SHA256_RE = /^[0-9a-f]{64}$/;
const BASE64_RE = /^[A-Za-z0-9+/]*={0,2}$/;
const MAX_BEFORE_BASE64 = 64 * 1024 * 1024;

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

function hasControlChars(value) {
  return /[\x00-\x1f\x7f]/.test(value);
}

function validateRelPath(rel) {
  if (typeof rel !== 'string' || rel.length === 0 || rel.length > 500) {
    throw new ShellError('PATH_DENIED');
  }
  if (hasControlChars(rel) || rel.includes('\\') || rel.includes(':')) throw new ShellError('PATH_DENIED');
  if (rel.startsWith('/') || /^[A-Za-z]:/.test(rel)) throw new ShellError('PATH_DENIED');
  const segments = rel.split('/');
  for (const segment of segments) {
    if (segment === '' || segment === '.' || segment === '..') throw new ShellError('PATH_DENIED');
  }
  return rel;
}

function resolveInside(baseDir, rel) {
  validateRelPath(rel);
  const base = resolve(baseDir);
  const full = resolve(base, ...rel.split('/'));
  if (!isInside(base, full)) throw new ShellError('PATH_DENIED');
  return full;
}

async function readBytesOrNull(filePath) {
  try {
    return await readFile(filePath);
  } catch (err) {
    if (err && (err.code === 'ENOENT' || err.code === 'ENOTDIR')) return null;
    throw err;
  }
}

// Detailed safe conflict paths from a Core-style 'CODE: path, path' error, or null.
function conflictDetails(err) {
  const msg = typeof err?.message === 'string' ? err.message : '';
  if (!msg || /[\r\n]/.test(msg)) return null;
  const m = /^[A-Z][A-Z0-9_]{1,80}: (.+)$/.exec(msg);
  if (!m) return null;
  const detail = m[1].trim();
  if (!detail || detail.length > 300 || !SAFE_DETAIL_RE.test(detail)) return null;
  const items = detail.split(',').map((s) => s.trim()).filter(Boolean);
  if (items.length === 0 || items.length > 50) return null;
  return { detail, items };
}

function fallbackMessage(code) {
  if (code === 'APPLY_FAILED') return 'Applying the patch failed.';
  return ERROR_TEXT[code] || code;
}

function mapCoreError(err, { fallback = null, files = [] } = {}) {
  const code = isShellError(err) ? err.code : errorCode(err);
  if (code === 'PATCH_CONFLICT' || code === 'SOURCE_DRIFTED') {
    let safe = conflictDetails(err);
    if (!safe && isShellError(err) && err.cause) safe = conflictDetails(err.cause);
    const base = ERROR_TEXT[code] || code;
    const message = safe ? base + ' (' + safe.detail + ')' : base;
    return new ShellError(code, message, { details: { files: safe ? safe.items : [...files] } });
  }
  let mapped = toShellError(err);
  if (mapped.code === 'INTERNAL_ERROR' && fallback) {
    mapped = new ShellError(fallback, fallbackMessage(fallback));
  }
  return mapped;
}

function resolveTarget(targetDir, record, diff, saved) {
  const candidates = [targetDir, record.workspace, diff?.source, saved?.source];
  for (const candidate of candidates) {
    if (typeof candidate === 'string' && candidate.trim().length > 0) return resolve(candidate);
  }
  throw new ShellError('WORKSPACE_NOT_FOUND');
}

async function ensureTargetDir(target) {
  let st = null;
  try {
    st = await stat(target);
  } catch {
    st = null;
  }
  if (!st || !st.isDirectory()) throw new ShellError('WORKSPACE_NOT_FOUND');
}

function journalEntry(entry) {
  return {
    path: entry.path,
    before: entry.before,
    beforeSha256: entry.beforeSha256,
    afterSha256: entry.afterSha256,
  };
}

async function nextJournalName(store, sessionId) {
  const existing = await store.listApplyJournals(sessionId);
  let max = 0;
  for (const name of existing) {
    const m = /\.apply(?:\.(\d+))?\.json$/.exec(name);
    if (!m) continue;
    const n = m[1] === undefined ? 1 : Number(m[1]);
    if (Number.isFinite(n) && n > max) max = n;
  }
  return journalFileName(sessionId, max + 1);
}

async function buildEntries(target, savedRoot, files) {
  const entries = [];
  const seen = new Set();
  for (const rawRel of files) {
    validateRelPath(rawRel);
    if (seen.has(rawRel)) continue;
    seen.add(rawRel);
    const fullPath = resolveInside(target, rawRel);
    let before;
    let after;
    try {
      before = await readBytesOrNull(fullPath);
      const afterPath = resolveInside(savedRoot, rawRel);
      after = await readBytesOrNull(afterPath);
    } catch (err) {
      if (isShellError(err)) throw err;
      throw new ShellError('APPLY_FAILED', fallbackMessage('APPLY_FAILED'));
    }
    entries.push({
      path: rawRel,
      fullPath,
      beforeBuf: before,
      before: before === null ? null : before.toString('base64'),
      beforeSha256: before === null ? null : sha256Buffer(before),
      afterSha256: after === null ? null : sha256Buffer(after),
    });
  }
  return entries;
}

async function restoreEntry(fullPath, beforeBuf) {
  if (beforeBuf === null) {
    try {
      await unlink(fullPath);
    } catch (err) {
      if (!err || err.code !== 'ENOENT') throw err;
    }
  } else {
    await writeFileAtomic(fullPath, beforeBuf);
  }
}

async function rollbackMatching(entries) {
  for (const entry of [...entries].reverse()) {
    let current;
    try {
      current = await readBytesOrNull(entry.fullPath);
    } catch {
      continue;
    }
    const matchesAfter = entry.afterSha256 === null
      ? current === null
      : current !== null && sha256Buffer(current) === entry.afterSha256;
    if (!matchesAfter) continue;
    try {
      await restoreEntry(entry.fullPath, entry.beforeBuf);
    } catch {}
  }
}

async function verifyApplied(entries) {
  let mismatches = 0;
  for (const entry of entries) {
    let current;
    try {
      current = await readBytesOrNull(entry.fullPath);
    } catch {
      mismatches++;
      continue;
    }
    const ok = entry.afterSha256 === null
      ? current === null
      : current !== null && sha256Buffer(current) === entry.afterSha256;
    if (!ok) mismatches++;
  }
  return mismatches;
}

export function createApplyService({ store, core }) {
  if (!store || !core) throw new ShellError('INTERNAL_ERROR', 'Apply service is not configured.');

  const journalPath = (fileName) => join(store.stateDir, 'sessions', fileName);

  async function inspect(sessionId, options = {}) {
    const { targetDir } = options || {};
    const record = store.reconcile(await store.read(sessionId));
    let diff;
    try {
      diff = await core.readDiff(sessionId);
    } catch (err) {
      throw mapCoreError(err);
    }
    if (!diff || typeof diff !== 'object') diff = {};
    const files = Array.isArray(diff.files) ? [...diff.files] : [];
    for (const rel of files) validateRelPath(rel);
    let saved = null;
    try {
      saved = await core.savedSession(sessionId);
    } catch {
      saved = null;
    }
    const target = resolveTarget(targetDir, record, diff, saved);
    const changed = Boolean(diff.diff) && diff.changed !== false;
    const applied = record.apply?.state === 'applied';
    const result = {
      sessionId,
      target,
      files,
      insertions: Number.isInteger(diff.insertions) ? diff.insertions : 0,
      deletions: Number.isInteger(diff.deletions) ? diff.deletions : 0,
      changed,
      applied,
      apply: record.apply ?? null,
    };
    if (changed && !applied) {
      try {
        await core.applyPatch(sessionId, { checkOnly: true, targetDir: target });
        result.drift = [];
      } catch (err) {
        const code = isShellError(err) ? err.code : errorCode(err);
        if (code === 'PATCH_CONFLICT' || code === 'SOURCE_DRIFTED') {
          let safe = conflictDetails(err);
          if (!safe && isShellError(err) && err.cause) safe = conflictDetails(err.cause);
          result.drift = safe ? safe.items : [...files];
        }
      }
    } else if (changed) {
      result.drift = [];
    }
    return result;
  }

  async function apply(sessionId, options = {}) {
    const { targetDir, confirmed } = options || {};
    if (confirmed !== true) throw new ShellError('CONFIRMATION_REQUIRED');
    let record = await store.read(sessionId);
    if (record.mode !== 'build') throw new ShellError('NO_PATCH');
    if (record.apply && record.apply.state === 'applied') throw new ShellError('ALREADY_APPLIED');
    record = store.reconcile(record);

    let diff;
    try {
      diff = await core.readDiff(sessionId);
    } catch (err) {
      throw mapCoreError(err);
    }
    if (!diff || !diff.diff || diff.changed === false) throw new ShellError('NO_PATCH');
    const rawFiles = Array.isArray(diff.files) ? diff.files : [];
    const files = [];
    const seenFiles = new Set();
    for (const rel of rawFiles) {
      validateRelPath(rel);
      if (seenFiles.has(rel)) continue;
      seenFiles.add(rel);
      files.push(rel);
    }
    if (files.length === 0) throw new ShellError('NO_PATCH');
    const insertions = Number.isInteger(diff.insertions) && diff.insertions >= 0 ? diff.insertions : 0;
    const deletions = Number.isInteger(diff.deletions) && diff.deletions >= 0 ? diff.deletions : 0;

    let saved;
    try {
      saved = await core.savedSession(sessionId);
    } catch (err) {
      throw mapCoreError(err);
    }
    const savedRootRaw = saved && isPlainObject(saved.workspace) ? saved.workspace.root : null;
    if (typeof savedRootRaw !== 'string' || savedRootRaw.length === 0) throw new ShellError('SESSION_CORRUPTED');
    const savedRoot = resolve(savedRootRaw);

    const target = resolveTarget(targetDir, record, diff, saved);
    await ensureTargetDir(target);

    if (saved.engine === 'core092') await core.applyPatch(sessionId,{checkOnly:true,targetDir:target});
    const entries = await buildEntries(target, savedRoot, files);

    const journalName = await nextJournalName(store, sessionId);
    const journal = {
      v: 1,
      sessionId,
      target,
      createdAt: new Date().toISOString(),
      state: 'pending',
      files: entries.map(journalEntry),
    };
    try {
      await store.writeApplyJournal(sessionId, journalName, journal);
    } catch (err) {
      throw mapCoreError(err, { fallback: 'APPLY_FAILED' });
    }

    try {
      await core.applyPatch(sessionId, { checkOnly: true, targetDir: target });
    } catch (err) {
      try {
        await unlink(journalPath(journalName));
      } catch {}
      throw mapCoreError(err, { files });
    }

    let result;
    try {
      result = await core.applyPatch(sessionId, { checkOnly: false, targetDir: target });
    } catch (err) {
      if (saved.engine !== 'core092') await rollbackMatching(entries);
      journal.state = 'failed';
      journal.finishedAt = new Date().toISOString();
      try {
        await store.writeApplyJournal(sessionId, journalName, journal);
      } catch {}
      throw mapCoreError(err, { fallback: 'APPLY_FAILED', files });
    }

    const mismatches = await verifyApplied(entries);
    if (mismatches > 0) {
      if (saved.engine !== 'core092') await rollbackMatching(entries);
      journal.state = 'failed';
      journal.finishedAt = new Date().toISOString();
      try {
        await store.writeApplyJournal(sessionId, journalName, journal);
      } catch {}
      throw new ShellError('APPLY_VERIFY_FAILED');
    }

    const appliedAt = new Date().toISOString();
    journal.state = 'applied';
    journal.finishedAt = appliedAt;
    try {
      await store.writeApplyJournal(sessionId, journalName, journal);
    } catch {}

    record.status = 'applied';
    record.apply = { state: 'applied', target, appliedAt, journal: journalName };
    record.diff = { changed: true, files: entries.map((e) => e.path), insertions, deletions };
    record.pid = null;
    try {
      record = await store.save(record);
    } catch (err) {
      throw mapCoreError(err, { fallback: 'APPLY_FAILED' });
    }

    return {
      applied: true,
      target,
      files: entries.map((e) => e.path),
      insertions,
      deletions,
      mode: result && result.mode !== undefined ? result.mode : null,
      journal: journalName,
    };
  }

  async function undo(sessionId) {
    const record = store.reconcile(await store.read(sessionId));
    if (!record.apply || record.apply.state !== 'applied') throw new ShellError('NOTHING_TO_UNDO');
    const journalName = record.apply.journal;
    let journal;
    try {
      journal = await store.readApplyJournal(sessionId, journalName);
    } catch (err) {
      if (isShellError(err) && err.code === 'JOURNAL_CORRUPTED') throw err;
      throw new ShellError('JOURNAL_CORRUPTED');
    }
    if (!journal || journal.missing === true || !isPlainObject(journal)) throw new ShellError('JOURNAL_CORRUPTED');
    if (journal.v !== 1) throw new ShellError('JOURNAL_CORRUPTED');
    if (journal.sessionId !== sessionId) throw new ShellError('JOURNAL_CORRUPTED');
    if (typeof journal.target !== 'string' || journal.target.length === 0 || hasControlChars(journal.target)) {
      throw new ShellError('JOURNAL_CORRUPTED');
    }
    if (typeof record.apply.target !== 'string' || record.apply.target.length === 0) {
      throw new ShellError('JOURNAL_CORRUPTED');
    }
    const target = resolve(journal.target);
    const recordTarget = resolve(record.apply.target);
    if (!isInside(recordTarget, target) || !isInside(target, recordTarget)) {
      throw new ShellError('JOURNAL_CORRUPTED');
    }
    let pending;
    if (journal.state === 'pending') pending = true;
    else if (journal.state === 'applied') pending = false;
    else throw new ShellError('JOURNAL_CORRUPTED');

    if (!Array.isArray(journal.files) || journal.files.length === 0) throw new ShellError('JOURNAL_CORRUPTED');
    const entries = [];
    const seenPaths = new Set();
    for (const raw of journal.files) {
      if (!isPlainObject(raw)) throw new ShellError('JOURNAL_CORRUPTED');
      if (!keysExact(raw, ['path', 'before', 'beforeSha256', 'afterSha256'])) throw new ShellError('JOURNAL_CORRUPTED');
      if (typeof raw.path !== 'string') throw new ShellError('JOURNAL_CORRUPTED');
      validateRelPath(raw.path);
      if (seenPaths.has(raw.path)) throw new ShellError('JOURNAL_CORRUPTED');
      seenPaths.add(raw.path);

      let beforeBuf = null;
      if (raw.before !== null) {
        if (typeof raw.before !== 'string' || raw.before.length > MAX_BEFORE_BASE64) throw new ShellError('JOURNAL_CORRUPTED');
        if (raw.before.length % 4 !== 0 || !BASE64_RE.test(raw.before)) throw new ShellError('JOURNAL_CORRUPTED');
        beforeBuf = Buffer.from(raw.before, 'base64');
        if (beforeBuf.toString('base64') !== raw.before) throw new ShellError('JOURNAL_CORRUPTED');
      }
      if (raw.beforeSha256 !== null && (typeof raw.beforeSha256 !== 'string' || !SHA256_RE.test(raw.beforeSha256))) {
        throw new ShellError('JOURNAL_CORRUPTED');
      }
      if (raw.afterSha256 !== null && (typeof raw.afterSha256 !== 'string' || !SHA256_RE.test(raw.afterSha256))) {
        throw new ShellError('JOURNAL_CORRUPTED');
      }
      if (raw.before === null) {
        if (raw.beforeSha256 !== null) throw new ShellError('JOURNAL_CORRUPTED');
      } else {
        if (raw.beforeSha256 === null) throw new ShellError('JOURNAL_CORRUPTED');
        if (sha256Buffer(beforeBuf) !== raw.beforeSha256) throw new ShellError('JOURNAL_CORRUPTED');
      }
      const fullPath = resolveInside(target, raw.path);
      entries.push({
        path: raw.path,
        fullPath,
        beforeBuf,
        beforeSha256: raw.beforeSha256,
        afterSha256: raw.afterSha256,
      });
    }

    const exact = typeof core.savedSession === 'function' && (await core.savedSession(sessionId))?.engine === 'core092';
    if (exact) await core.undoPatch(sessionId,{checkOnly:true,targetDir:target});
    const conflicts = [];
    const actions = [];
    for (const entry of entries) {
      let current = null;
      let readFailed = false;
      try {
        current = await readBytesOrNull(entry.fullPath);
      } catch {
        readFailed = true;
      }
      if (readFailed) {
        conflicts.push(entry.path);
        continue;
      }
      const currentSha = current === null ? null : sha256Buffer(current);
      const matchesAfter = entry.afterSha256 === null ? current === null : currentSha === entry.afterSha256;
      const matchesBefore = entry.beforeSha256 === null ? current === null : currentSha === entry.beforeSha256;
      if (!(matchesAfter || (pending && matchesBefore))) {
        conflicts.push(entry.path);
        continue;
      }
      actions.push({ entry, needsRestore: !matchesBefore });
    }
    if (conflicts.length > 0) {
      throw new ShellError('UNDO_CONFLICT', 'Refusing to revert; changed since apply: ' + conflicts.join(', '), {
        details: { files: conflicts },
      });
    }

    const failed = [];
    if (exact) await core.undoPatch(sessionId,{targetDir:target});
    for (const { entry, needsRestore } of exact ? [] : actions) {
      if (!needsRestore) continue;
      try {
        await restoreEntry(entry.fullPath, entry.beforeBuf);
      } catch {
        failed.push(entry.path);
      }
    }
    if (failed.length > 0) {
      throw new ShellError('UNDO_FAILED', ERROR_TEXT.UNDO_FAILED + ' (' + failed.join(', ') + ')', {
        details: { files: failed },
      });
    }

    const undoneAt = new Date().toISOString();
    journal.state = 'undone';
    journal.finishedAt = undoneAt;
    try {
      await store.writeApplyJournal(sessionId, journalName, journal);
    } catch (err) {
      throw mapCoreError(err, { fallback: 'UNDO_FAILED' });
    }
    record.apply = { ...record.apply, state: 'undone', undoneAt };
    record.status = 'undone';
    record.pid = null;
    await store.save(record);

    return {
      undone: true,
      target,
      files: entries.map((e) => e.path),
      recovered: pending,
    };
  }

  async function recoveryStatus(sessionId) {
    const record = await store.read(sessionId);
    if (!record.apply) return { pending: false, journalFile: null };
    const journalFile = typeof record.apply.journal === 'string' ? record.apply.journal : null;
    let pending = false;
    if (journalFile) {
      try {
        const journal = await store.readApplyJournal(sessionId, journalFile);
        pending = Boolean(journal && journal.missing !== true && journal.state === 'pending');
      } catch {
        pending = false;
      }
    }
    return { pending, journalFile };
  }

  return { inspect, apply, undo, recoveryStatus };
}
