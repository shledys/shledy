// Small durable-filesystem helpers for the Shledy 0.9 Alpha shell.
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, open, readFile, rename, unlink } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';

// Write data atomically: sibling temp file, fsync, rename over destination, cleanup on error.
export async function writeFileAtomic(filePath, data, { mode = 0o600 } = {}) {
  const target = resolve(filePath);
  const dir = dirname(target);
  await mkdir(dir, { recursive: true });
  const tmp = join(dir, '.tmp-' + randomUUID());
  let fh = null;
  try {
    fh = await open(tmp, 'wx', mode);
    await fh.writeFile(data);
    await fh.sync();
    await fh.close();
    fh = null;
    await rename(tmp, target);
  } catch (err) {
    if (fh) {
      try { await fh.close(); } catch {}
    }
    try { await unlink(tmp); } catch {}
    throw err;
  }
}

// Read and parse JSON without throwing: {ok:true,value} | {ok:false,missing:true} | {ok:false,missing:false,error:'INVALID_JSON'}
export async function readJsonFile(filePath) {
  let text;
  try {
    text = await readFile(filePath, 'utf8');
  } catch (err) {
    if (err && err.code === 'ENOENT') return { ok: false, missing: true };
    return { ok: false, missing: false, error: 'INVALID_JSON' };
  }
  try {
    const value = JSON.parse(text);
    return { ok: true, value };
  } catch {
    return { ok: false, missing: false, error: 'INVALID_JSON' };
  }
}

// Hex sha256 of a file's bytes, or null when the file is missing.
export async function sha256File(filePath) {
  let buf;
  try {
    buf = await readFile(filePath);
  } catch (err) {
    if (err && (err.code === 'ENOENT' || err.code === 'ENOTDIR')) return null;
    throw err;
  }
  return sha256Buffer(buf);
}

export function sha256Buffer(buf) {
  return createHash('sha256').update(buf).digest('hex');
}

// Resolved containment check including equality; case-insensitive on Windows.
export function isInside(parent, child) {
  const p = resolve(String(parent));
  const c = resolve(String(child));
  const norm = (s) => (process.platform === 'win32' ? s.toLowerCase() : s);
  const np = norm(p);
  const nc = norm(c);
  if (np === nc) return true;
  const rel = relative(np, nc);
  if (!rel || rel === '..' || rel.startsWith('..' + '\\') || rel.startsWith('../')) return false;
  return !isAbsolute(rel);
}
