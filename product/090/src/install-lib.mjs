// Local packaging, installation and uninstallation for the Shledy 0.9 Alpha product shell.
// Node built-ins only; zero npm dependencies, no network, no registry, no PATH/system changes.

import { createHash, randomBytes } from 'node:crypto';
import { gzipSync, gunzipSync } from 'node:zlib';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { ShellError, errorMessage, isShellError } from './errors.mjs';

export const PACKAGE_DIR_NAME = 'shledy';

const BLOCK = 512;
const MAX_ENTRY_BYTES = 4 * 1024 * 1024;
const MAX_TOTAL_BYTES = 32 * 1024 * 1024;
const MAX_ENTRIES = 512;
const MAX_PATH_CHARS = 260;
const MAX_TAR_BYTES = 36 * 1024 * 1024;
const DEFAULT_MTIME = 1700000000;
const PACKAGE_PREFIX = 'package/';
const VERSION_RE = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;
const WIN_RESERVED_RE = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\..*)?$/i;
const FORBIDDEN_ARTIFACT_RE = /\.(?:log|tgz|sqlite.*|db|exe|node|pfx|pem|key)$/i;

const SECRET_PATTERNS = [
  /oc_sk_[A-Za-z0-9_-]{24,}/,
  /sk-[A-Za-z0-9_-]{20,}/,
  /ghp_[A-Za-z0-9]{20,}/,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
  /Bearer\s+[A-Za-z0-9._-]{16,}/,
  /(?:api[_-]?key|secret|password|token)\s*[:=]\s*["'][A-Za-z0-9_\-]{16,}["']/i,
];

const utf8Fatal = new TextDecoder('utf-8', { fatal: true });

function archiveInvalid(detail) {
  const baseText = errorMessage('ARCHIVE_INVALID');
  return new ShellError('ARCHIVE_INVALID', detail ? baseText + ' (' + detail + ')' : baseText);
}

function safeErrorCode(e) {
  const c = e && typeof e.code === 'string' ? e.code : '';
  return /^[A-Z][A-Z0-9_]{0,40}$/.test(c) ? c : 'IO_ERROR';
}

function isWellFormed(s) {
  return typeof s.isWellFormed === 'function' ? s.isWellFormed() : true;
}

// Returns a short reason string when the relative POSIX path is unsafe, else null.
// Used for archive entries, packed files and manifest entries.
function pathProblem(p) {
  if (typeof p !== 'string' || p.length === 0) return 'empty path';
  if (p.length > MAX_PATH_CHARS) return 'path too long';
  if (!isWellFormed(p)) return 'invalid path encoding';
  if (p.includes('\\')) return 'backslash in path';
  if (p.includes('\0')) return 'NUL in path';
  if (/[\u0000-\u001f\u007f]/.test(p)) return 'control character in path';
  if (p.startsWith('/')) return 'absolute path';
  if (p.includes(':')) return 'drive letter or colon in path';
  const segs = p.split('/');
  for (const seg of segs) {
    if (seg === '' || seg === '.' || seg === '..') return 'invalid path segment';
    if (seg.endsWith('.') || seg.endsWith(' ')) return 'invalid path segment ending';
    if (WIN_RESERVED_RE.test(seg)) return 'reserved device name';
  }
  return null;
}

function isZeroBlock(block) {
  for (let i = 0; i < block.length; i++) {
    if (block[i] !== 0) return false;
  }
  return true;
}

function writeOctal(buf, offset, width, value) {
  const digits = width - 1;
  const text = value.toString(8);
  if (text.length > digits) throw archiveInvalid('numeric field overflow');
  buf.write(text.padStart(digits, '0'), offset, digits, 'latin1');
  buf[offset + digits] = 0;
}

function parseOctalOptional(block, offset, length, what) {
  const end = offset + length;
  let stop = end;
  for (let i = offset; i < end; i++) {
    if (block[i] === 0) {
      stop = i;
      break;
    }
  }
  const text = block.subarray(offset, stop).toString('latin1').trim();
  if (text === '') return null;
  if (!/^[0-7]+$/.test(text)) throw archiveInvalid('invalid ' + what + ' field');
  return parseInt(text, 8);
}

function parseOctal(block, offset, length, what) {
  const value = parseOctalOptional(block, offset, length, what);
  if (value === null) throw archiveInvalid('missing ' + what + ' field');
  return value;
}

function decodeTarName(bytes) {
  let end = bytes.length;
  for (let i = 0; i < bytes.length; i++) {
    if (bytes[i] === 0) {
      end = i;
      break;
    }
  }
  try {
    return utf8Fatal.decode(bytes.subarray(0, end));
  } catch {
    throw archiveInvalid('entry name is not valid UTF-8');
  }
}

export function archiveSha256(buffer) {
  if (!(buffer instanceof Uint8Array)) throw new TypeError('archiveSha256 expects a Buffer or Uint8Array');
  return createHash('sha256').update(buffer).digest('hex');
}

// ---------------------------------------------------------------------------
// Deterministic POSIX ustar + gzip writer
// ---------------------------------------------------------------------------

export function createTarGz(entries, { mtime = DEFAULT_MTIME } = {}) {
  if (!Array.isArray(entries)) throw archiveInvalid('entries must be an array');
  if (entries.length === 0) throw archiveInvalid('archive has no entries');
  if (entries.length > MAX_ENTRIES) throw archiveInvalid('too many entries');
  if (!Number.isInteger(mtime) || mtime < 0) throw archiveInvalid('mtime must be a non-negative integer');

  const normalized = [];
  const seen = new Set();
  let total = 0;
  for (const raw of entries) {
    if (!raw || typeof raw !== 'object') throw archiveInvalid('entry must be an object');
    if (typeof raw.path !== 'string') throw archiveInvalid('entry path must be a string');
    let rel = raw.path;
    if (rel.startsWith(PACKAGE_PREFIX)) rel = rel.slice(PACKAGE_PREFIX.length);
    const problem = pathProblem(rel);
    if (problem) throw archiveInvalid('invalid entry path (' + problem + ')');
    if (seen.has(rel)) throw archiveInvalid('duplicate entry path');
    seen.add(rel);

    let data;
    if (typeof raw.data === 'string') data = Buffer.from(raw.data, 'utf8');
    else if (Buffer.isBuffer(raw.data)) data = raw.data;
    else if (raw.data instanceof Uint8Array) data = Buffer.from(raw.data.buffer, raw.data.byteOffset, raw.data.byteLength);
    else throw archiveInvalid('entry data must be a string, Buffer or Uint8Array');

    if (data.length > MAX_ENTRY_BYTES) throw archiveInvalid('entry exceeds size limit');
    total += data.length;
    if (total > MAX_TOTAL_BYTES) throw archiveInvalid('archive exceeds size limit');

    let mode = raw.mode === undefined ? 0o644 : raw.mode;
    if (!Number.isInteger(mode) || mode < 0 || mode > 0o7777) throw archiveInvalid('invalid entry mode');
    mode &= 0o777;

    normalized.push({ path: rel, data, mode });
  }

  normalized.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));

  const blocks = [];
  for (const entry of normalized) {
    const header = Buffer.alloc(BLOCK);
    const full = PACKAGE_PREFIX + entry.path;
    let nameText;
    let prefixText;
    if (Buffer.byteLength(full, 'utf8') <= 100) {
      nameText = full;
      prefixText = '';
    } else {
      let split = -1;
      for (let i = 0; i < full.length; i++) {
        if (full[i] !== '/') continue;
        const p = full.slice(0, i);
        const n = full.slice(i + 1);
        if (!p || !n) continue;
        const pb = Buffer.byteLength(p, 'utf8');
        const nb = Buffer.byteLength(n, 'utf8');
        if (pb <= 155 && nb <= 100) {
          split = i;
          break;
        }
      }
      if (split < 0) throw archiveInvalid('path too long for ustar header');
      prefixText = full.slice(0, split);
      nameText = full.slice(split + 1);
    }
    const nameBytes = Buffer.from(nameText, 'utf8');
    const prefixBytes = Buffer.from(prefixText, 'utf8');
    if (nameBytes.length > 100 || prefixBytes.length > 155) throw archiveInvalid('path too long for ustar header');
    nameBytes.copy(header, 0);
    prefixBytes.copy(header, 345);

    writeOctal(header, 100, 8, entry.mode);
    writeOctal(header, 108, 8, 0);
    writeOctal(header, 116, 8, 0);
    writeOctal(header, 124, 12, entry.data.length);
    writeOctal(header, 136, 12, mtime);

    header.fill(0x20, 148, 156);
    header[156] = 0x30; // regular file only
    header.write('ustar\0', 257, 6, 'latin1');
    header.write('00', 263, 2, 'latin1');
    writeOctal(header, 329, 8, 0);
    writeOctal(header, 337, 8, 0);

    let sum = 0;
    for (let i = 0; i < BLOCK; i++) sum += header[i];
    header.write(sum.toString(8).padStart(6, '0'), 148, 6, 'latin1');
    header[154] = 0;
    header[155] = 0x20;

    blocks.push(header);
    if (entry.data.length > 0) {
      blocks.push(entry.data);
      const pad = (BLOCK - (entry.data.length % BLOCK)) % BLOCK;
      if (pad > 0) blocks.push(Buffer.alloc(pad));
    }
  }
  blocks.push(Buffer.alloc(BLOCK * 2));
  const tar = Buffer.concat(blocks);
  const gz = gzipSync(tar, { level: 9 });
  // Deterministic gzip header: zero MTIME, OS = unknown.
  gz[4] = 0;
  gz[5] = 0;
  gz[6] = 0;
  gz[7] = 0;
  gz[8] = 0;
  gz[9] = 0xff;
  return gz;
}

// ---------------------------------------------------------------------------
// Strict ustar + gzip parser (regular files only)
// ---------------------------------------------------------------------------

export function parseTarGz(buffer) {
  if (!(buffer instanceof Uint8Array)) throw archiveInvalid('archive must be a Buffer or Uint8Array');
  const input = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer.buffer, buffer.byteOffset, buffer.byteLength);
  if (input.length === 0) throw archiveInvalid('empty archive');
  let tar;
  try {
    tar = gunzipSync(input, { maxOutputLength: MAX_TAR_BYTES });
  } catch {
    throw archiveInvalid('not a valid gzip stream');
  }
  if (!Buffer.isBuffer(tar)) tar = Buffer.from(tar);
  if (tar.length === 0 || tar.length % BLOCK !== 0) throw archiveInvalid('tar length is not a multiple of 512 bytes');

  const entries = [];
  const seen = new Set();
  let totalBytes = 0;
  let pos = 0;
  let sawEnd = false;

  while (pos < tar.length) {
    if (pos + BLOCK > tar.length) throw archiveInvalid('truncated tar header');
    const block = tar.subarray(pos, pos + BLOCK);
    if (isZeroBlock(block)) {
      sawEnd = true;
      break;
    }

    const storedChecksum = parseOctal(block, 148, 8, 'checksum');
    let sum = 0;
    for (let i = 0; i < BLOCK; i++) sum += i >= 148 && i < 156 ? 0x20 : block[i];
    if (sum !== storedChecksum) throw archiveInvalid('tar header checksum mismatch');

    const magic = block.subarray(257, 263).toString('latin1');
    const version = block.subarray(263, 265).toString('latin1');
    if (magic !== 'ustar\u0000' || version !== '00') throw archiveInvalid('not a POSIX ustar header');

    const type = block[156];
    if (type !== 0x30 && type !== 0x00) throw archiveInvalid('unsupported tar entry type');

    const size = parseOctal(block, 124, 12, 'size');
    if (size > MAX_ENTRY_BYTES) throw archiveInvalid('entry exceeds size limit');
    const modeRaw = parseOctalOptional(block, 100, 8, 'mode');
    const mode = modeRaw === null ? 0o644 : modeRaw & 0o777;

    const name = decodeTarName(block.subarray(0, 100));
    const prefix = decodeTarName(block.subarray(345, 500));
    if (!name) throw archiveInvalid('empty entry name');
    const fullPath = prefix ? prefix + '/' + name : name;
    let rel = fullPath;
    if (rel.startsWith(PACKAGE_PREFIX)) rel = rel.slice(PACKAGE_PREFIX.length);
    const problem = pathProblem(rel);
    if (problem) throw archiveInvalid('unsafe entry path (' + problem + ')');
    if (seen.has(rel)) throw archiveInvalid('duplicate entry path');
    seen.add(rel);

    if (entries.length >= MAX_ENTRIES) throw archiveInvalid('too many entries');
    totalBytes += size;
    if (totalBytes > MAX_TOTAL_BYTES) throw archiveInvalid('archive exceeds size limit');

    const dataStart = pos + BLOCK;
    const padded = Math.ceil(size / BLOCK) * BLOCK;
    const next = dataStart + padded;
    if (next > tar.length) throw archiveInvalid('truncated entry data');

    entries.push({
      path: rel,
      data: Buffer.from(tar.subarray(dataStart, dataStart + size)),
      mode,
      type: '0',
    });
    pos = next;
  }

  if (!sawEnd) throw archiveInvalid('missing end-of-archive marker');
  const rest = tar.subarray(pos);
  if (rest.length < BLOCK * 2) throw archiveInvalid('truncated end-of-archive marker');
  for (let i = 0; i < rest.length; i++) {
    if (rest[i] !== 0) throw archiveInvalid('unexpected data after end-of-archive marker');
  }
  if (entries.length === 0) throw archiveInvalid('archive contains no files');
  return { entries, totalBytes };
}

// ---------------------------------------------------------------------------
// packProduct
// ---------------------------------------------------------------------------

async function lstatOrNull(p) {
  try {
    return await fs.lstat(p);
  } catch (e) {
    if (e && (e.code === 'ENOENT' || e.code === 'ENOTDIR')) return null;
    throw e;
  }
}

function isIncludedCode(name) {
  const lower = name.toLowerCase();
  if (!lower.endsWith('.mjs')) return false;
  if (lower.endsWith('.test.mjs')) return false;
  return true;
}

function isIncludedFixture(rel, name) {
  const segs = rel.split('/');
  if (segs.includes('tests')) return false;
  const lower = name.toLowerCase();
  if (lower.endsWith('.test.mjs')) return false;
  if (lower.endsWith('.log') || lower.endsWith('.tgz')) return false;
  if (lower.endsWith('.md')) return false; // only root-level allowlisted docs
  if (lower.includes('.sqlite')) return false;
  return true;
}

export async function packProduct({ productDir, outDir } = {}) {
  try {
    return await packProductImpl({ productDir, outDir });
  } catch (e) {
    if (isShellError(e)) throw e;
    throw new ShellError('PACK_FAILED', 'Could not pack the product (' + safeErrorCode(e) + ').', { cause: e });
  }
}

async function packProductImpl({ productDir, outDir } = {}) {
  if (typeof productDir !== 'string' || productDir.length === 0 || productDir.includes('\0')) {
    throw new ShellError('PACK_INCOMPLETE', 'The product directory is missing.');
  }
  const root = path.resolve(productDir);
  const rootStat = await lstatOrNull(root);
  if (!rootStat || !rootStat.isDirectory()) throw new ShellError('PACK_INCOMPLETE', 'The product directory is missing.');

  let out;
  if (outDir === undefined || outDir === null) out = path.join(root, 'dist');
  else if (typeof outDir === 'string' && outDir.length > 0 && !outDir.includes('\0')) out = path.resolve(outDir);
  else throw new ShellError('PACK_FAILED', 'The output directory is invalid.');

  const files = new Map();

  async function readExplicit(rel, required) {
    const abs = path.join(root, ...rel.split('/'));
    const st = await lstatOrNull(abs);
    if (!st) {
      if (required) throw new ShellError('PACK_INCOMPLETE', rel + ' is missing.');
      return;
    }
    if (st.isSymbolicLink()) throw new ShellError('PACK_UNSAFE', 'refusing to pack symbolic link: ' + rel);
    if (!st.isFile()) throw new ShellError('PACK_UNSAFE', 'refusing to pack non-regular file: ' + rel);
    files.set(rel, await fs.readFile(abs));
  }

  // package.json is mandatory and defines version / bin / dependency policy.
  const pkgStat = await lstatOrNull(path.join(root, 'package.json'));
  if (!pkgStat) throw new ShellError('PACK_INCOMPLETE', 'package.json is missing.');
  if (pkgStat.isSymbolicLink()) throw new ShellError('PACK_UNSAFE', 'refusing to pack symbolic link: package.json');
  if (!pkgStat.isFile()) throw new ShellError('PACK_UNSAFE', 'refusing to pack non-regular file: package.json');
  const pkgBytes = await fs.readFile(path.join(root, 'package.json'));
  let pkg;
  try {
    pkg = JSON.parse(pkgBytes.toString('utf8'));
  } catch {
    throw new ShellError('PACK_INCOMPLETE', 'package.json is not valid JSON.');
  }
  if (!pkg || typeof pkg !== 'object' || Array.isArray(pkg)) throw new ShellError('PACK_INCOMPLETE', 'package.json is invalid.');
  if (pkg.name !== 'shledy') throw new ShellError('PACK_INCOMPLETE', "package.json name must be 'shledy'.");
  if (typeof pkg.version !== 'string' || !VERSION_RE.test(pkg.version)) {
    throw new ShellError('PACK_INCOMPLETE', 'package.json version is not valid.');
  }
  if (!pkg.bin || typeof pkg.bin !== 'object' || Array.isArray(pkg.bin) || pkg.bin.shledy !== 'bin/shledy.mjs') {
    throw new ShellError('PACK_INCOMPLETE', "package.json bin.shledy must be 'bin/shledy.mjs'.");
  }
  for (const field of ['dependencies', 'optionalDependencies']) {
    const deps = pkg[field];
    if (deps === undefined || deps === null) continue;
    if (typeof deps !== 'object' || Array.isArray(deps)) {
      throw new ShellError('PACK_DEPENDENCIES', 'refusing to pack: runtime npm dependencies are not allowed.');
    }
    if (Object.keys(deps).length > 0) {
      throw new ShellError('PACK_DEPENDENCIES', 'refusing to pack: runtime npm dependencies are not allowed.');
    }
  }
  files.set('package.json', pkgBytes);

  for (const rel of ['README.md', 'LICENSE']) await readExplicit(rel, false);

  async function walkDirInner(absDir, relDir, kind) {
    const entries = await fs.readdir(absDir, { withFileTypes: true });
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const dirent of entries) {
      const name = dirent.name;
      if (!name || name.startsWith('.')) continue; // hidden files/dirs: .git, .gitignore, .DS_Store, ...
      const rel = relDir + '/' + name;
      const abs = path.join(absDir, name);
      const st = await fs.lstat(abs);
      if (st.isSymbolicLink()) throw new ShellError('PACK_UNSAFE', 'refusing to pack symbolic link: ' + rel);
      if (st.isDirectory()) {
        if (name === 'tests' || name === 'node_modules' || name === 'dist') continue;
        await walkDirInner(abs, rel, kind);
        continue;
      }
      if (!st.isFile()) throw new ShellError('PACK_UNSAFE', 'refusing to pack non-regular file: ' + rel);
      const include = kind === 'fixtures' ? isIncludedFixture(rel, name) : isIncludedCode(name);
      if (!include) continue;
      if (pathProblem(rel)) throw new ShellError('PACK_UNSAFE', 'refusing to pack a file with an unsafe name under ' + relDir + '/.');
      files.set(rel, await fs.readFile(abs));
    }
  }

  async function walkDir(relDir, kind) {
    const absDir = path.join(root, ...relDir.split('/'));
    const st = await lstatOrNull(absDir);
    if (!st) {
      if (kind === 'fixtures') return;
      throw new ShellError('PACK_INCOMPLETE', relDir + '/ is missing.');
    }
    if (st.isSymbolicLink()) throw new ShellError('PACK_UNSAFE', 'refusing to pack symbolic link: ' + relDir);
    if (!st.isDirectory()) {
      if (kind === 'fixtures') throw new ShellError('PACK_UNSAFE', 'refusing to pack non-directory: ' + relDir);
      throw new ShellError('PACK_INCOMPLETE', relDir + '/ is not a directory.');
    }
    await walkDirInner(absDir, relDir, kind);
  }

  await walkDir('bin', 'bin');
  await walkDir('src', 'src');
  await walkDir('fixtures', 'fixtures');

  if (!files.has('bin/shledy.mjs')) throw new ShellError('PACK_INCOMPLETE', 'bin/shledy.mjs is missing.');
  if (!files.has('src/constants.mjs')) throw new ShellError('PACK_INCOMPLETE', 'src/constants.mjs is missing.');

  const rels = [...files.keys()].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));

  // Secret scan over every included text file. Report only the relative path.
  for (const rel of rels) {
    const text = files.get(rel).toString('utf8');
    for (const re of SECRET_PATTERNS) {
      if (re.test(text)) throw new ShellError('PACK_SECRET_SCAN', 'refusing to pack: possible secret pattern in ' + rel);
    }
  }

  // Artifact-name scan over everything that survived the allowlist filters.
  for (const rel of rels) {
    const base = rel.slice(rel.lastIndexOf('/') + 1);
    if (FORBIDDEN_ARTIFACT_RE.test(base)) throw new ShellError('PACK_UNSAFE', 'refusing to pack artifact file: ' + rel);
  }

  const entries = rels.map((rel) => ({
    path: rel,
    data: files.get(rel),
    mode: rel === 'bin/shledy.mjs' ? 0o755 : 0o644,
  }));

  let gz;
  try {
    gz = createTarGz(entries, { mtime: DEFAULT_MTIME });
  } catch (e) {
    if (isShellError(e)) throw new ShellError('PACK_UNSAFE', 'refusing to pack: a file path is not representable in a portable archive.');
    throw e;
  }
  const sha256 = archiveSha256(gz);

  await fs.mkdir(out, { recursive: true });
  const outStat = await fs.stat(out);
  if (!outStat.isDirectory()) throw new ShellError('PACK_FAILED', 'The output path is not a directory.');

  const archive = path.join(out, 'shledy-' + pkg.version + '.tgz');
  const tmp = path.join(out, '.shledy-pack-' + process.pid + '-' + randomBytes(6).toString('hex') + '.tmp');
  try {
    await fs.writeFile(tmp, gz, { mode: 0o644 });
    await fs.rename(tmp, archive);
  } catch (e) {
    await fs.rm(tmp, { force: true }).catch(() => {});
    throw e;
  }

  return { ok: true, archive, bytes: gz.length, sha256, version: pkg.version, count: rels.length, files: rels };
}

// ---------------------------------------------------------------------------
// Path / prefix helpers
// ---------------------------------------------------------------------------

function normCompare(p) {
  const r = path.resolve(p);
  return process.platform === 'win32' ? r.toLowerCase() : r;
}

function samePath(a, b) {
  return normCompare(a) === normCompare(b);
}

function isSameOrAncestor(ancestor, child) {
  const a = normCompare(ancestor);
  const c = normCompare(child);
  if (a === c) return true;
  const rel = path.relative(a, c);
  return rel !== '' && rel !== '..' && !rel.startsWith('..' + path.sep) && !path.isAbsolute(rel);
}

function isInsideResolved(parent, child) {
  const p = normCompare(parent);
  const c = normCompare(child);
  if (p === c) return true;
  const rel = path.relative(p, c);
  return rel !== '' && rel !== '..' && !rel.startsWith('..' + path.sep) && !path.isAbsolute(rel);
}

function defaultStateDir() {
  if (process.env.SHLEDY_090_STATE) return path.resolve(process.env.SHLEDY_090_STATE);
  return path.join(path.resolve(os.tmpdir()), 'shledy-product-090', 'state');
}

function validateInstallPrefix(prefix) {
  if (typeof prefix !== 'string' || prefix.length === 0 || /[\0\r\n]/.test(prefix)) throw new ShellError('PREFIX_UNSAFE');
  if (!path.isAbsolute(prefix)) throw new ShellError('PREFIX_UNSAFE');
  if (/^[\\/]{2}/.test(prefix)) throw new ShellError('PREFIX_UNSAFE');
  const resolved = path.resolve(prefix);
  if (samePath(resolved, path.parse(resolved).root)) throw new ShellError('PREFIX_UNSAFE');
  const home = path.resolve(os.homedir());
  const tmp = path.resolve(os.tmpdir());
  if (isSameOrAncestor(resolved, home) || isSameOrAncestor(resolved, tmp)) throw new ShellError('PREFIX_UNSAFE');
  if (isSameOrAncestor(resolved, defaultStateDir())) throw new ShellError('PREFIX_UNSAFE');
  return resolved;
}

function validateUninstallPrefix(prefix) {
  return validateInstallPrefix(prefix);
}

function validateNodePath(nodePath) {
  if (typeof nodePath !== 'string' || nodePath.length === 0 || /["\r\n\0]/.test(nodePath)) {
    throw new ShellError('INSTALL_FAILED', 'Installation failed: the Node.js path is not valid for launchers.');
  }
}

async function assertNoSymlinkAncestors(resolved) {
  const root = path.parse(resolved).root;
  const parts = resolved.slice(root.length).split(path.sep).filter(Boolean);
  let cur = root;
  for (let i = 0; i < parts.length - 1; i++) {
    cur = path.join(cur, parts[i]);
    let st;
    try {
      st = await fs.lstat(cur);
    } catch (e) {
      if (e && e.code === 'ENOENT') break;
      throw e;
    }
    if (st.isSymbolicLink()) throw new ShellError('PREFIX_UNSAFE');
    if (!st.isDirectory()) throw new ShellError('PREFIX_UNSAFE');
  }
}

async function collectMissingDirs(resolvedPrefix) {
  const missing = [];
  let cur = resolvedPrefix;
  while (true) {
    let st = null;
    try {
      st = await fs.lstat(cur);
    } catch (e) {
      if (!e || e.code !== 'ENOENT') throw e;
    }
    if (st) break;
    missing.push(cur);
    const parent = path.dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  return missing; // deepest first
}

async function inspectPrefix(resolvedPrefix) {
  let st;
  try {
    st = await fs.lstat(resolvedPrefix);
  } catch (e) {
    if (e && e.code === 'ENOENT') {
      const createdDirs = await collectMissingDirs(resolvedPrefix);
      return { exists: false, createdDirs };
    }
    throw e;
  }
  if (st.isSymbolicLink()) throw new ShellError('PREFIX_UNSAFE');
  if (!st.isDirectory()) throw new ShellError('PREFIX_NOT_EMPTY');
  const children = await fs.readdir(resolvedPrefix);
  if (children.length > 0) throw new ShellError('PREFIX_NOT_EMPTY');
  return { exists: true, createdDirs: [] };
}

function isForbiddenInstallPath(p) {
  const segs = p.split('/');
  if (segs.includes('tests') || segs.includes('node_modules') || segs.includes('.git')) return true;
  const base = segs[segs.length - 1].toLowerCase();
  if (base.endsWith('.test.mjs')) return true;
  return false;
}

function checkExtractionLayout(entries) {
  const caseInsensitive = process.platform === 'win32';
  const keyOf = (p) => (caseInsensitive ? p.toLowerCase() : p);
  const filesSeen = new Set();
  const dirsSeen = new Set();
  for (const entry of entries) {
    const key = keyOf(entry.path);
    if (filesSeen.has(key) || dirsSeen.has(key)) throw archiveInvalid('conflicting entry paths');
    filesSeen.add(key);
    const segs = entry.path.split('/');
    let acc = '';
    for (let i = 0; i < segs.length - 1; i++) {
      acc = acc ? acc + '/' + segs[i] : segs[i];
      const dk = keyOf(acc);
      if (filesSeen.has(dk)) throw archiveInvalid('conflicting entry paths');
      dirsSeen.add(dk);
    }
  }
}

function buildCmdShim(nodePath) {
  const quotedNode = '"' + nodePath.replace(/%/g, '%%') + '"';
  return '@echo off\r\nsetlocal DisableDelayedExpansion\r\n' + quotedNode + ' "%~dp0..\\lib\\shledy\\bin\\shledy.mjs" %*\r\nexit /b %errorlevel%\r\n';
}

function buildShShim(nodePath) {
  // Keep the path verbatim for normal paths; neutralize POSIX double-quote expansions only.
  const escaped = nodePath.replace(/([$`])/g, '\\$1');
  return '#!/bin/sh\nexec "' + escaped + '" "$(dirname "$0")/../lib/shledy/bin/shledy.mjs" "$@"\n';
}

async function cleanupFailedInstall({ prefixExisted, createdDirs, stageDir, packageDir, libDir, binDir, writtenFiles }) {
  const rmFile = async (p) => {
    try {
      await fs.rm(p, { force: true, maxRetries: 3, retryDelay: 30 });
    } catch {
      /* best effort */
    }
  };
  const rmTree = async (p) => {
    if (!p) return;
    try {
      await fs.rm(p, { recursive: true, force: true, maxRetries: 3, retryDelay: 30 });
    } catch {
      /* best effort */
    }
  };
  const rmdir = async (p) => {
    if (!p) return;
    try {
      await fs.rmdir(p);
    } catch {
      /* best effort */
    }
  };
  for (const f of writtenFiles) await rmFile(f);
  await rmTree(stageDir);
  await rmTree(packageDir);
  await rmdir(binDir);
  await rmdir(libDir);
  if (!prefixExisted) {
    for (const d of createdDirs) await rmdir(d); // deepest first: prefix, parent, ...
  }
}

// ---------------------------------------------------------------------------
// installFromArchive
// ---------------------------------------------------------------------------

export async function installFromArchive({ archive, prefix, nodePath = process.execPath } = {}) {
  try {
    return await installFromArchiveImpl({ archive, prefix, nodePath });
  } catch (e) {
    if (isShellError(e)) throw e;
    throw new ShellError('INSTALL_FAILED', errorMessage('INSTALL_FAILED') + ' (' + safeErrorCode(e) + ')', { cause: e });
  }
}

async function installFromArchiveImpl({ archive, prefix, nodePath }) {
  const resolvedPrefix = validateInstallPrefix(prefix);
  if (typeof archive !== 'string' || archive.length === 0 || archive.includes('\0')) throw new ShellError('ARCHIVE_MISSING');
  validateNodePath(nodePath);

  await assertNoSymlinkAncestors(resolvedPrefix);
  const prefixState = await inspectPrefix(resolvedPrefix);

  let archiveBuf;
  try {
    const ast = await fs.stat(archive);
    if (!ast.isFile()) throw Object.assign(new Error('not a file'), { code: 'EISDIR' });
    archiveBuf = await fs.readFile(archive);
  } catch (e) {
    if (e && e.code === 'ENOENT') throw new ShellError('ARCHIVE_MISSING');
    throw new ShellError('ARCHIVE_INVALID', errorMessage('ARCHIVE_INVALID') + ' (archive could not be read)');
  }

  const archiveDigest = archiveSha256(archiveBuf);
  const parsed = parseTarGz(archiveBuf);
  const entries = parsed.entries;

  const pkgEntry = entries.find((e) => e.path === 'package.json');
  if (!pkgEntry) throw archiveInvalid('package.json is missing');
  let pkg;
  try {
    pkg = JSON.parse(pkgEntry.data.toString('utf8'));
  } catch {
    throw archiveInvalid('package.json is invalid');
  }
  if (!pkg || typeof pkg !== 'object' || Array.isArray(pkg)) throw archiveInvalid('package.json is invalid');
  if (pkg.name !== 'shledy') throw archiveInvalid("package.json name must be 'shledy'");
  if (typeof pkg.version !== 'string' || !VERSION_RE.test(pkg.version)) throw archiveInvalid('package.json version is invalid');
  if (!pkg.bin || typeof pkg.bin !== 'object' || Array.isArray(pkg.bin) || pkg.bin.shledy !== 'bin/shledy.mjs') {
    throw archiveInvalid("package.json bin.shledy must be 'bin/shledy.mjs'");
  }
  for (const entry of entries) {
    if (isForbiddenInstallPath(entry.path)) throw archiveInvalid('forbidden path in archive: ' + entry.path);
  }
  checkExtractionLayout(entries);

  const sorted = [...entries].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  const prefixExisted = prefixState.exists;
  const createdDirs = prefixState.createdDirs;
  let stageDir = null;
  let packageDir = null;
  let libDir = null;
  let binDir = null;
  const writtenFiles = [];

  try {
    if (!prefixExisted) await fs.mkdir(resolvedPrefix, { recursive: true, mode: 0o755 });
    libDir = path.join(resolvedPrefix, 'lib');
    binDir = path.join(resolvedPrefix, 'bin');
    await fs.mkdir(libDir);
    await fs.mkdir(binDir);
    stageDir = path.join(libDir, '.shledy-stage-' + randomBytes(6).toString('hex'));
    await fs.mkdir(stageDir, { mode: 0o755 });

    for (const entry of sorted) {
      const dest = path.resolve(stageDir, ...entry.path.split('/'));
      if (!isInsideResolved(stageDir, dest) || samePath(dest, stageDir)) throw archiveInvalid('entry path escapes the staging directory');
      await fs.mkdir(path.dirname(dest), { recursive: true });
      const mode = entry.mode & 0o111 ? 0o755 : 0o644;
      await fs.writeFile(dest, entry.data, { mode });
      try {
        await fs.chmod(dest, mode);
      } catch {
        /* best effort on Windows */
      }
    }

    packageDir = path.join(libDir, PACKAGE_DIR_NAME);
    await fs.rename(stageDir, packageDir);
    stageDir = null;

    const cmdPath = path.join(binDir, 'shledy.cmd');
    const shPath = path.join(binDir, 'shledy');
    await fs.writeFile(cmdPath, buildCmdShim(nodePath), { mode: 0o644 });
    writtenFiles.push(cmdPath);
    await fs.writeFile(shPath, buildShShim(nodePath), { mode: 0o755 });
    writtenFiles.push(shPath);
    try {
      await fs.chmod(shPath, 0o755);
    } catch {
      /* best effort on Windows */
    }

    const manifestPath = path.join(resolvedPrefix, 'install-manifest.json');
    const manifest = {
      v: 1,
      product: 'shledy',
      version: pkg.version,
      archiveSha256: archiveDigest,
      nodePath,
      prefix: resolvedPrefix,
      installedAt: new Date().toISOString(),
      files: sorted.map((e) => e.path),
    };
    await fs.writeFile(manifestPath, JSON.stringify(manifest, null, 2) + '\n', { mode: 0o600 });
    writtenFiles.push(manifestPath);
    try {
      await fs.chmod(manifestPath, 0o600);
    } catch {
      /* best effort on Windows */
    }

    return {
      ok: true,
      prefix: resolvedPrefix,
      packageDir,
      version: pkg.version,
      files: sorted.length,
      bytes: parsed.totalBytes,
      archiveSha256: archiveDigest,
    };
  } catch (e) {
    await cleanupFailedInstall({ prefixExisted, createdDirs, stageDir, packageDir, libDir, binDir, writtenFiles });
    throw e;
  }
}

// ---------------------------------------------------------------------------
// uninstallPrefix
// ---------------------------------------------------------------------------

export async function uninstallPrefix({ prefix } = {}) {
  try {
    return await uninstallPrefixImpl({ prefix });
  } catch (e) {
    if (isShellError(e)) throw e;
    throw new ShellError('UNINSTALL_FAILED', errorMessage('UNINSTALL_FAILED') + ' (' + safeErrorCode(e) + ')', { cause: e });
  }
}

async function uninstallPrefixImpl({ prefix }) {
  const resolved = validateUninstallPrefix(prefix);

  let rootStat;
  try {
    rootStat = await fs.lstat(resolved);
  } catch (e) {
    if (e && e.code === 'ENOENT') throw new ShellError('NOT_INSTALLED');
    throw e;
  }
  if (rootStat.isSymbolicLink()) throw new ShellError('MANIFEST_CORRUPTED', 'The install prefix is a symbolic link.');
  if (!rootStat.isDirectory()) throw new ShellError('NOT_INSTALLED');

  const manifestBad = () => new ShellError('MANIFEST_CORRUPTED');
  const manifestPath = path.join(resolved, 'install-manifest.json');
  let manifestStat;
  try {
    manifestStat = await fs.lstat(manifestPath);
  } catch (e) {
    if (e && e.code === 'ENOENT') throw new ShellError('NOT_INSTALLED');
    throw e;
  }
  if (manifestStat.isSymbolicLink() || !manifestStat.isFile()) throw manifestBad();

  let manifestRaw;
  try {
    manifestRaw = await fs.readFile(manifestPath, 'utf8');
  } catch (e) {
    if (e && e.code === 'ENOENT') throw new ShellError('NOT_INSTALLED');
    throw e;
  }
  let manifest;
  try {
    manifest = JSON.parse(manifestRaw);
  } catch {
    throw manifestBad();
  }
  if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) throw manifestBad();
  if (manifest.v !== 1 || manifest.product !== 'shledy') throw manifestBad();
  if (typeof manifest.prefix !== 'string' || !path.isAbsolute(manifest.prefix) || !samePath(manifest.prefix, resolved)) throw manifestBad();
  if (typeof manifest.version !== 'string' || manifest.version.length === 0) throw manifestBad();
  if (manifest.nodePath !== undefined && typeof manifest.nodePath !== 'string') throw manifestBad();
  if (manifest.archiveSha256 !== undefined && typeof manifest.archiveSha256 !== 'string') throw manifestBad();
  if (manifest.installedAt !== undefined && typeof manifest.installedAt !== 'string') throw manifestBad();
  if (!Array.isArray(manifest.files)) throw manifestBad();

  const libDir = path.join(resolved, 'lib');
  const packageDir = path.join(libDir, PACKAGE_DIR_NAME);
  const manifestFiles = new Set();
  for (const f of manifest.files) {
    if (pathProblem(f)) throw manifestBad();
    if (manifestFiles.has(f)) throw manifestBad();
    const target = path.resolve(packageDir, ...f.split('/'));
    if (!isInsideResolved(packageDir, target) || samePath(target, packageDir)) throw manifestBad();
    manifestFiles.add(f);
  }

  let libStat;
  try {
    libStat = await fs.lstat(libDir);
  } catch (e) {
    if (e && e.code === 'ENOENT') throw manifestBad();
    throw e;
  }
  if (libStat.isSymbolicLink()) throw new ShellError('UNINSTALL_UNSAFE');
  if (!libStat.isDirectory()) throw manifestBad();

  let pkgStat;
  try {
    pkgStat = await fs.lstat(packageDir);
  } catch (e) {
    if (e && e.code === 'ENOENT') throw manifestBad();
    throw e;
  }
  if (pkgStat.isSymbolicLink()) throw new ShellError('UNINSTALL_UNSAFE');
  if (!pkgStat.isDirectory()) throw new ShellError('UNINSTALL_UNSAFE');

  // Safety walk: no symlinks, no unexpected non-regular entries, all regular files must be in the manifest.
  const dirsToRemove = [{ abs: packageDir, rel: 'lib/shledy' }];
  const filesToRemove = [];
  async function walkTree(absDir, relDir) {
    const items = await fs.readdir(absDir, { withFileTypes: true });
    items.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const d of items) {
      const abs = path.join(absDir, d.name);
      const rel = relDir ? relDir + '/' + d.name : d.name;
      const st = await fs.lstat(abs);
      if (st.isSymbolicLink()) throw new ShellError('UNINSTALL_UNSAFE');
      if (st.isDirectory()) {
        dirsToRemove.push({ abs, rel: 'lib/shledy/' + rel });
        await walkTree(abs, rel);
      } else if (st.isFile()) {
        if (!manifestFiles.has(rel)) {
          throw new ShellError('MANIFEST_CORRUPTED', 'The install prefix contains files not listed in the install manifest; refusing to remove.');
        }
        filesToRemove.push({ abs, rel: 'lib/shledy/' + rel });
      } else {
        throw new ShellError('UNINSTALL_UNSAFE');
      }
    }
  }
  await walkTree(packageDir, '');

  const binDir = path.join(resolved, 'bin');
  const binStat = await lstatOrNull(binDir);

  const removed = [];
  for (const f of filesToRemove) {
    await fs.unlink(f.abs);
    removed.push(f.rel);
  }
  for (let i = dirsToRemove.length - 1; i >= 0; i--) {
    await fs.rmdir(dirsToRemove[i].abs);
    removed.push(dirsToRemove[i].rel);
  }

  if (binStat && binStat.isDirectory() && !binStat.isSymbolicLink()) {
    for (const name of ['shledy.cmd', 'shledy']) {
      const abs = path.join(binDir, name);
      let st;
      try {
        st = await fs.lstat(abs);
      } catch (e) {
        if (e && e.code === 'ENOENT') continue;
        throw e;
      }
      if (st.isSymbolicLink() || !st.isFile()) continue; // keep anything the user replaced
      await fs.unlink(abs);
      removed.push('bin/' + name);
    }
  }

  await fs.unlink(manifestPath);
  removed.push('install-manifest.json');

  for (const [name, dir] of [['bin', binDir], ['lib', libDir]]) {
    try {
      await fs.rmdir(dir);
      removed.push(name);
    } catch {
      /* not empty, missing or not a plain directory: keep */
    }
  }

  let prefixRemoved = false;
  try {
    await fs.rmdir(resolved);
    prefixRemoved = true;
  } catch {
    prefixRemoved = false;
  }

  let kept = [];
  if (!prefixRemoved) {
    const out = [];
    async function walkRemaining(absDir, relDir) {
      let items;
      try {
        items = await fs.readdir(absDir, { withFileTypes: true });
      } catch (e) {
        if (e && (e.code === 'ENOENT' || e.code === 'ENOTDIR')) return;
        throw e;
      }
      items.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
      for (const d of items) {
        const abs = path.join(absDir, d.name);
        const rel = relDir ? relDir + '/' + d.name : d.name;
        const st = await fs.lstat(abs);
        out.push(rel);
        if (st.isDirectory() && !st.isSymbolicLink()) await walkRemaining(abs, rel);
      }
    }
    await walkRemaining(resolved, '');
    kept = out.sort();
  }

  return { ok: true, removed: removed.sort(), kept, prefixRemoved };
}
