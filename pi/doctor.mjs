import { DatabaseSync } from 'node:sqlite';
import { sqlitePath } from '../dist/src/workspace/sqlite-path.js';

import { lstat, readFile, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { LocalTools } from '../dist/src/tools/index.js';
import { CONTEXT_FILE_CANDIDATES } from './context-files.mjs';
import { stripAnsi } from './ui-format.mjs';

const DEFAULT_VERSION = '0.20.0-alpha.1';
const REQUIRED_NODE_MAJOR = 24;
const DIST_MTIME_TOLERANCE_MS = 1000;

const DIST_PAIRS = Object.freeze([
  ['src/tools/index.ts', 'dist/src/tools/index.js'],
  ['src/runtime/stage16-quality.ts', 'dist/src/runtime/stage16-quality.js'],
  ['src/tools/stage20-preflight.ts', 'dist/src/tools/stage20-preflight.js'],
  ['src/index/project-map.ts', 'dist/src/index/project-map.js'],
]);

function shouldColor(color) {
  if (color === false) return false;
  if (process.env.NO_COLOR !== undefined && process.env.NO_COLOR !== '') return false;
  return Boolean(color);
}

function ansi(code, text, color) {
  const s = String(text ?? '');
  if (!shouldColor(color) || !s) return s;
  return `\x1b[${code}m${s}\x1b[0m`;
}

const style = {
  bold: (s, c) => ansi('1', s, c),
  dim: (s, c) => ansi('2', s, c),
  cyan: (s, c) => ansi('36', s, c),
  cyanBold: (s, c) => ansi('1;36', s, c),
  green: (s, c) => ansi('32', s, c),
  greenBold: (s, c) => ansi('1;32', s, c),
  yellow: (s, c) => ansi('33', s, c),
  red: (s, c) => ansi('31', s, c),
  redBold: (s, c) => ansi('1;31', s, c),
};

function visibleLen(s) {
  return stripAnsi(s).length;
}

async function safeStat(filePath) {
  try {
    return await stat(filePath);
  } catch {
    return null;
  }
}

async function readPackageVersion(repoRoot) {
  try {
    const raw = await readFile(join(repoRoot, 'pi', 'package.json'), 'utf8');
    const parsed = JSON.parse(raw);
    if (typeof parsed?.version === 'string' && parsed.version.trim()) {
      return parsed.version.trim();
    }
  } catch {
    // Fallback to default version if package.json is absent or unreadable.
  }
  return DEFAULT_VERSION;
}

function checkNode() {
  const version = process.versions.node;
  const major = Number.parseInt(String(version).split('.')[0] ?? '', 10);
  const ok = major === REQUIRED_NODE_MAJOR;
  return {
    id: 'node',
    status: ok ? 'ok' : 'fail',
    summary: ok
      ? `v${version} (major ${REQUIRED_NODE_MAJOR} matched)`
      : `v${version} (expected Node ${REQUIRED_NODE_MAJOR}.x)`,
    details: {
      version,
      major: Number.isNaN(major) ? null : major,
      requiredMajor: REQUIRED_NODE_MAJOR,
    },
  };
}

async function checkDist(repoRoot) {
  const missing = [];
  const stale = [];
  const fresh = [];

  for (const [srcRel, distRel] of DIST_PAIRS) {
    const srcStat = await safeStat(join(repoRoot, srcRel));
    const distStat = await safeStat(join(repoRoot, distRel));

    if (!distStat || !distStat.isFile()) {
      missing.push(distRel);
      continue;
    }

    if (srcStat && srcStat.isFile() && distStat.mtimeMs + DIST_MTIME_TOLERANCE_MS < srcStat.mtimeMs) {
      stale.push(distRel);
      continue;
    }

    fresh.push(distRel);
  }

  let status = 'ok';
  let summary = `all ${DIST_PAIRS.length} compiled artifacts fresh`;
  if (missing.length > 0) {
    status = 'fail';
    summary = `missing ${missing.length}/${DIST_PAIRS.length} dist artifact(s): ${missing.join(', ')}`;
  } else if (stale.length > 0) {
    status = 'warn';
    summary = `${stale.length}/${DIST_PAIRS.length} dist artifact(s) older than src: ${stale.join(', ')}`;
  }

  return {
    id: 'dist',
    status,
    summary,
    details: {
      total: DIST_PAIRS.length,
      fresh,
      stale,
      missing,
    },
  };
}

async function checkSandbox(probeSandbox) {
  if (probeSandbox === false) {
    return {
      id: 'sandbox',
      status: 'ok',
      summary: 'skipped (--no-sandbox)',
      details: {
        skipped: true,
      },
    };
  }

  let tools = null;
  try {
    tools = new LocalTools();
    const caps = await tools.capabilities();
    const backend = String(caps?.backend ?? 'unknown');
    const execAvailable = Boolean(caps?.exec?.available);
    const verifyAvailable = Boolean(caps?.verify?.available);
    const checks = Array.isArray(caps?.checks) ? caps.checks : [];
    const passedChecks = checks.filter((c) => c?.status === 'passed').length;
    const totalChecks = checks.length;
    const ready = execAvailable && verifyAvailable;

    const reasons = [];
    if (!execAvailable && caps?.exec?.reason) reasons.push(`exec: ${caps.exec.reason}`);
    if (!verifyAvailable && caps?.verify?.reason) reasons.push(`verify: ${caps.verify.reason}`);

    return {
      id: 'sandbox',
      status: ready ? 'ok' : 'warn',
      summary: ready
        ? `${backend} (exec=ok, verify=ok, checks=${passedChecks}/${totalChecks})`
        : `${backend} (exec=${execAvailable ? 'ok' : 'no'}, verify=${verifyAvailable ? 'ok' : 'no'}, checks=${passedChecks}/${totalChecks}${reasons.length ? `; ${reasons.join('; ')}` : ''})`,
      details: {
        backend,
        execAvailable,
        verifyAvailable,
        passedChecks,
        totalChecks,
        execReason: caps?.exec?.reason ?? null,
        verifyReason: caps?.verify?.reason ?? null,
      },
    };
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    return {
      id: 'sandbox',
      status: 'warn',
      summary: `probe error: ${reason}`,
      details: {
        backend: 'unknown',
        execAvailable: false,
        verifyAvailable: false,
        passedChecks: 0,
        totalChecks: 0,
        error: reason,
      },
    };
  } finally {
    if (tools) {
      try {
        await tools.close();
      } catch {
        // Ignore cleanup errors during diagnostics.
      }
    }
  }
}

async function checkAuth(stateDir, authProfile) {
  const root = resolve(stateDir);
  const dir = join(root, 'auth');
  const path = join(dir, 'profiles.db');
  const result = (status, summary) => ({ id: 'auth', status, summary });
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(authProfile)) return result('fail', 'Invalid auth profile');
  let db;
  try {
    for (const parent of [root, dir]) {
      if (!(await lstat(parent)).isDirectory()) return result('warn', 'Unsafe auth directory');
    }
    for (const suffix of ['', '-journal', '-wal', '-shm']) {
      const st = await lstat(path + suffix).catch(e => {
        if (suffix && e.code === 'ENOENT') return null;
        throw e;
      });
      if (st && (!st.isFile() || st.nlink !== 1)) return result('warn', 'Unsafe auth storage');
    }
    // Only the existence bit leaves SQLite. No keychain, decryption or refresh.
    db = new DatabaseSync(sqlitePath(path), { readOnly: true });
    db.exec('PRAGMA trusted_schema=OFF; PRAGMA query_only=ON');
    const found = db.prepare('SELECT 1 FROM profiles WHERE label=? AND sealed IS NOT NULL LIMIT 1').get(authProfile);
    return found
      ? result('ok', 'Stored SIWC profile found (validity not checked)')
      : result('warn', 'No stored login for the requested profile');
  } catch (e) {
    return result('warn', e.code === 'ENOENT' ? 'No local SIWC auth database' : 'Cannot check local SIWC profile');
  } finally {
    db?.close();
  }
}

async function checkContext(workspace) {
  const resolvedWorkspace = resolve(workspace);
  const wsStat = await safeStat(resolvedWorkspace);

  if (!wsStat || !wsStat.isDirectory()) {
    return {
      id: 'context',
      status: 'warn',
      summary: `workspace directory does not exist (${resolvedWorkspace})`,
      details: {
        workspace: resolvedWorkspace,
        exists: false,
        files: [],
      },
    };
  }

  // Stat size only — read-only metadata check.
  const found = [];
  for (const name of CONTEXT_FILE_CANDIDATES) {
    const fileStat = await safeStat(join(resolvedWorkspace, name));
    if (fileStat && fileStat.isFile()) {
      found.push({ name, bytes: fileStat.size });
    }
  }

  return {
    id: 'context',
    status: 'ok',
    summary: found.length > 0
      ? `found: [${found.map((f) => `${f.name} (${f.bytes}B)`).join(', ')}]`
      : 'none (0 cold-start overhead)',
    details: {
      workspace: resolvedWorkspace,
      exists: true,
      files: found,
    },
  };
}

export async function runDoctor({
  workspace = process.cwd(),
  stateDir = join(homedir(), '.shledy'),
  authProfile = 'default',
  probeSandbox = true,
  repoRoot,
} = {}) {
  const resolvedRepoRoot = repoRoot
    ? resolve(repoRoot)
    : resolve(dirname(fileURLToPath(import.meta.url)), '..');
  const resolvedWorkspace = resolve(workspace);
  const version = await readPackageVersion(resolvedRepoRoot);

  const checks = [
    checkNode(),
    await checkDist(resolvedRepoRoot),
    await checkSandbox(probeSandbox),
    await checkAuth(stateDir, authProfile),
    await checkContext(resolvedWorkspace),
  ];

  const ok = checks.every((c) => c.status !== 'fail');

  return {
    ok,
    version,
    platform: process.platform,
    arch: process.arch,
    node: process.versions.node,
    workspace: resolvedWorkspace,
    checks,
  };
}

function statusIcon(status, color) {
  if (status === 'ok') return style.green('✓', color);
  if (status === 'warn') return style.yellow('!', color);
  return style.red('✗', color);
}

function renderBox(title, bodyLines, { color = true, minWidth = 60 } = {}) {
  const contentWidths = bodyLines.map(visibleLen);
  const titleLen = title ? visibleLen(title) + 2 : 0;
  const innerWidth = Math.max(minWidth, titleLen + 2, ...contentWidths);

  let top;
  if (title) {
    const padRight = Math.max(1, innerWidth - visibleLen(title) - 1);
    top = style.cyan('╭─ ', color) + title + style.cyan(` ${'─'.repeat(padRight)}╮`, color);
  } else {
    top = style.cyan(`╭${'─'.repeat(innerWidth + 2)}╮`, color);
  }

  const rows = bodyLines.map((line) => {
    const pad = Math.max(0, innerWidth - visibleLen(line));
    return `${style.cyan('│', color)} ${line}${' '.repeat(pad)} ${style.cyan('│', color)}`;
  });

  const bottom = style.cyan(`╰${'─'.repeat(innerWidth + 2)}╯`, color);
  return [top, ...rows, bottom].join('\n');
}

export function formatDoctorReport(report, { color = true } = {}) {
  const version = report?.version ?? DEFAULT_VERSION;
  const checks = Array.isArray(report?.checks) ? report.checks : [];
  const ok = Boolean(report?.ok);

  const title = style.cyanBold(`SHLEDY DOCTOR · v${version}`, color);
  const metaLine = [
    `${style.dim('platform:', color)} ${report?.platform ?? process.platform}/${report?.arch ?? process.arch}`,
    `${style.dim('node:', color)} v${report?.node ?? process.versions.node}`,
  ].join(style.dim(' · ', color));

  const maxIdLen = Math.max(7, ...checks.map((c) => String(c?.id ?? '').length));
  const checkLines = checks.map((c) => {
    const id = String(c?.id ?? 'check').padEnd(maxIdLen, ' ');
    const icon = statusIcon(c?.status, color);
    const idStyled = style.bold(id, color);
    const summary = String(c?.summary ?? '');
    return `${icon} ${idStyled}  ${summary}`;
  });

  const overallLine = ok
    ? style.greenBold('OVERALL: OK', color)
    : style.redBold('OVERALL: FAIL', color);

  const lines = [
    metaLine,
    `${style.dim('workspace:', color)} ${report?.workspace ?? ''}`,
    '',
    ...checkLines,
    '',
    overallLine,
  ];

  return renderBox(title, lines, { color, minWidth: 62 });
}
