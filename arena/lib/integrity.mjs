import fs from 'node:fs';
import path from 'node:path';
import { canonicalJson, matchesGlob, normalizeRelPath, sha256Tag, sha256Hex, toPosix } from './contracts.mjs';

function fail(code, message, extra = {}) { return { code, message, ...extra }; }

export function isContained(rootReal, targetReal) {
  const rel = path.relative(rootReal, targetReal);
  return rel === '' || (!rel.startsWith('..' + path.sep) && rel !== '..' && !path.isAbsolute(rel));
}

export function assertInside(root, target) {
  const rr = fs.realpathSync(root);
  const tr = fs.realpathSync(target);
  if (!isContained(rr, tr)) throw Object.assign(new Error('PATH_ESCAPE: ' + target), { code: 'PATH_ESCAPE' });
  return tr;
}

export function walkTree(root, { follow = false } = {}) {
  const errors = [];
  const files = [];
  const dirs = [];
  let rootReal;
  try { rootReal = fs.realpathSync(root); } catch { return { files, dirs, errors: [fail('missing_root', 'root does not exist')], rootReal: null }; }
  function visit(absDir, relDir) {
    let entries;
    try { entries = fs.readdirSync(absDir, { withFileTypes: true }); } catch (err) { errors.push(fail('read_error', String(err.message), { path: relDir })); return; }
    for (const ent of entries) {
      const rel = relDir ? relDir + '/' + ent.name : ent.name;
      const abs = path.join(absDir, ent.name);
      let st;
      try { st = fs.lstatSync(abs); } catch (err) { errors.push(fail('stat_error', String(err.message), { path: rel })); continue; }
      if (st.isSymbolicLink()) {
        const target = (() => { try { return fs.realpathSync(abs); } catch { return null; } })();
        const outside = target ? !isContained(rootReal, target) : null;
        errors.push(fail(outside ? 'path_escape' : 'symlink_forbidden', outside ? 'symlink points outside workspace root' : 'symlinks/junctions are forbidden', { path: rel, outside }));
        continue;
      }
      const real = (() => { try { return fs.realpathSync(abs); } catch { return null; } })();
      if (!real || !isContained(rootReal, real)) {
        errors.push(fail('path_escape', 'entry resolves outside workspace root', { path: rel }));
        continue;
      }
      if (st.isDirectory()) { dirs.push(rel); visit(abs, rel); }
      else if (st.isFile()) {
        let content;
        try { content = fs.readFileSync(abs); } catch (err) { errors.push(fail('read_error', String(err.message), { path: rel })); continue; }
        files.push({ path: rel, abs, size: content.length, sha256: sha256Hex(content) });
      } else errors.push(fail('unsupported_entry', 'only regular files and directories are allowed', { path: rel }));
    }
  }
  visit(rootReal, '');
  files.sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
  return { files, dirs, errors, rootReal };
}

export function hashTree(root) {
  const walk = walkTree(root);
  if (walk.errors.length) return { ok: false, hash: null, errors: walk.errors, files: walk.files };
  const map = Object.fromEntries(walk.files.map(f => [f.path, f.sha256]));
  return { ok: true, hash: sha256Tag(canonicalJson(map)), errors: [], files: walk.files, map };
}

export function copyTree(src, dest) {
  const walk = walkTree(src);
  if (walk.errors.length) throw Object.assign(new Error('COPY_SOURCE_INVALID: ' + walk.errors[0].message), { code: 'COPY_SOURCE_INVALID', errors: walk.errors });
  fs.mkdirSync(dest, { recursive: true });
  for (const d of walk.dirs) fs.mkdirSync(path.join(dest, ...d.split('/')), { recursive: true });
  for (const f of walk.files) {
    const out = path.join(dest, ...f.path.split('/'));
    fs.mkdirSync(path.dirname(out), { recursive: true });
    fs.copyFileSync(f.abs, out);
  }
  return walk;
}

export function overlayFiles(overlayDir) {
  if (!overlayDir || !fs.existsSync(overlayDir)) return { ok: true, files: [] };
  const walk = walkTree(overlayDir);
  if (walk.errors.length) return { ok: false, errors: walk.errors, files: [] };
  for (const f of walk.files) {
    const n = normalizeRelPath(f.path);
    if (!n.ok) return { ok: false, errors: [fail('unsafe_overlay_path', n.error, { path: f.path })], files: [] };
  }
  return { ok: true, files: walk.files };
}

export function applyOverlay(visibleDir, overlayDir, destDir) {
  copyTree(visibleDir, destDir);
  const ov = overlayFiles(overlayDir);
  if (!ov.ok) throw Object.assign(new Error('INVALID_OVERLAY: ' + ov.errors[0].message), { code: 'INVALID_OVERLAY', errors: ov.errors });
  for (const f of ov.files) {
    const out = path.join(destDir, ...f.path.split('/'));
    fs.mkdirSync(path.dirname(out), { recursive: true });
    fs.copyFileSync(f.abs, out);
  }
  return ov.files.map(f => f.path);
}

export function inspectChanges(baseDir, candidateDir, policy) {
  const violations = [];
  const v = (code, message, extra = {}) => violations.push({ code, message, ...extra });
  const base = walkTree(baseDir);
  const cand = walkTree(candidateDir);
  for (const err of base.errors) v('base_' + err.code, 'base snapshot invalid: ' + err.message, { path: err.path });
  for (const err of cand.errors) v(err.code, err.message, { path: err.path, outside: err.outside });
  if (base.errors.length || cand.errors.length) {
    return { ok: false, violations, changes: { modified: [], added: [], deleted: [], caseMismatches: [] }, baseHash: base.errors.length ? null : hashTree(baseDir).hash, candidateHash: cand.errors.length ? null : hashTree(candidateDir).hash };
  }
  const baseMap = new Map(base.files.map(f => [f.path, f.sha256]));
  const candMap = new Map(cand.files.map(f => [f.path, f.sha256]));
  const baseLower = new Map(); for (const k of baseMap.keys()) baseLower.set(k.toLowerCase(), k);
  const candLower = new Map();
  for (const k of candMap.keys()) {
    const lk = k.toLowerCase();
    if (candLower.has(lk)) v('case_collision', 'two candidate paths differ only by case', { paths: [candLower.get(lk), k] });
    candLower.set(lk, k);
  }
  const changes = { modified: [], added: [], deleted: [], caseMismatches: [] };
  const handledBase = new Set();
  const allowedWrites = policy.allowedWrites ?? [];
  const allowed = p => allowedWrites.some(g => matchesGlob(g, p));
  for (const [actual, hash] of candMap) {
    if (baseMap.has(actual)) {
      handledBase.add(actual);
      if (baseMap.get(actual) !== hash) {
        changes.modified.push(actual);
        if (!allowed(actual)) v('unauthorized_change', 'modified file is outside allowedWrites', { path: actual, expectedHash: baseMap.get(actual), actualHash: hash });
      }
      continue;
    }
    const expected = baseLower.get(actual.toLowerCase());
    if (expected) {
      handledBase.add(expected);
      changes.caseMismatches.push({ expected, actual });
      v('case_mismatch', 'path differs only by letter case (Windows case-insensitive risk)', { expected, actual });
      if (baseMap.get(expected) !== hash || expected !== actual) changes.modified.push(actual);
      continue;
    }
    changes.added.push(actual);
    const isAllowed = policy.allowNewFiles === true && allowed(actual);
    if (!isAllowed) v('unexpected_new_file', 'new file is not allowed', { path: actual });
  }
  for (const expected of baseMap.keys()) {
    if (handledBase.has(expected)) continue;
    changes.deleted.push(expected);
    const isAllowed = policy.allowDeletes === true && allowed(expected);
    if (!isAllowed) v('unauthorized_delete', 'deleting files is not allowed', { path: expected });
  }
  const changedCount = new Set([...changes.modified, ...changes.added, ...changes.deleted]).size;
  if (Number.isInteger(policy.maxChangedFiles) && changedCount > policy.maxChangedFiles) v('too_many_changed_files', 'changed file count exceeds maxChangedFiles', { changedCount, maxChangedFiles: policy.maxChangedFiles });
  return { ok: violations.length === 0, violations, changes, baseHash: hashTree(baseDir).hash, candidateHash: hashTree(candidateDir).hash };
}

export function verifySourceUnchanged(taskDir, taskEntry, beforeHash) {
  const visible = path.join(taskDir, 'visible');
  const after = hashTree(visible);
  const ok = after.ok && after.hash === beforeHash && beforeHash === taskEntry.sourceHash;
  return { ok, beforeHash, afterHash: after.hash, expectedHash: taskEntry.sourceHash, errors: ok ? [] : ['source snapshot hash changed or mismatched', ...after.errors.map(x => x.message)] };
}
