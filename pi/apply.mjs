import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { mkdir, readFile, unlink } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { LocalTools } from '../dist/src/tools/index.js';
import { fsMissing, loadJson, writeDurable } from '../dist/src/workspace/files.js';
import { checkedPath, checkedRoot, validateRelative } from '../dist/src/workspace/policy.js';

const SESSION_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;

function makeError(code, detail) {
  const err = new Error(detail ? `${code}: ${detail}` : code);
  err.code = code;
  return err;
}

function sha256(buf) {
  return createHash('sha256').update(buf).digest('hex');
}

function unquoteGitPath(raw) {
  let s = raw.trim();
  if (s.startsWith('"') && s.endsWith('"') && s.length >= 2) {
    const inner = s.slice(1, -1);
    const bytes = [];
    for (let i = 0; i < inner.length; i++) {
      if (inner[i] === '\\' && i + 1 < inner.length) {
        const next = inner[i + 1];
        if (next >= '0' && next <= '7' && i + 3 < inner.length && /^[0-7]{3}$/.test(inner.slice(i + 1, i + 4))) {
          bytes.push(parseInt(inner.slice(i + 1, i + 4), 8));
          i += 3;
        } else {
          const map = { '"': 34, '\\': 92, n: 10, r: 13, t: 9 };
          bytes.push(map[next] ?? next.charCodeAt(0));
          i += 1;
        }
      } else {
        bytes.push(...Buffer.from(inner[i], 'utf8'));
      }
    }
    s = Buffer.from(bytes).toString('utf8');
  }
  if (s.startsWith('a/') || s.startsWith('b/')) s = s.slice(2);
  return s;
}

function parseDiffGitHeader(line) {
  const rest = line.slice('diff --git '.length);
  const tokens = [];
  let i = 0;
  while (i < rest.length && tokens.length < 2) {
    while (i < rest.length && rest[i] === ' ') i++;
    if (i >= rest.length) break;
    if (rest[i] === '"') {
      let j = i + 1;
      while (j < rest.length) {
        if (rest[j] === '\\') { j += 2; continue; }
        if (rest[j] === '"') { j++; break; }
        j++;
      }
      tokens.push(rest.slice(i, j));
      i = j;
    } else {
      let j = i;
      while (j < rest.length && rest[j] !== ' ') j++;
      tokens.push(rest.slice(i, j));
      i = j;
    }
  }
  if (tokens.length < 2) return null;
  return unquoteGitPath(tokens[1]);
}

function parseUnifiedDiff(diff) {
  const files = [];
  const seen = new Set();
  let insertions = 0;
  let deletions = 0;
  if (!diff) return { files, insertions, deletions };

  const addFile = (p) => {
    if (p && p !== '/dev/null' && !seen.has(p)) {
      seen.add(p);
      files.push(p);
    }
  };

  let pendingOld = null;
  for (const line of diff.split(/\r?\n/)) {
    if (line.startsWith('diff --git ')) {
      pendingOld = null;
      addFile(parseDiffGitHeader(line));
    } else if (line.startsWith('--- ')) {
      const p = unquoteGitPath(line.slice(4));
      pendingOld = p === '/dev/null' ? null : p;
    } else if (line.startsWith('+++ ')) {
      const p = unquoteGitPath(line.slice(4));
      addFile(p === '/dev/null' ? pendingOld : p);
      pendingOld = null;
    } else if (line.startsWith('+') && !line.startsWith('+++')) {
      insertions++;
    } else if (line.startsWith('-') && !line.startsWith('---')) {
      deletions++;
    }
  }
  return { files, insertions, deletions };
}

function gitEnv() {
  const env = { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_TERMINAL_PROMPT: '0' };
  delete env.GIT_DIR;
  delete env.GIT_WORK_TREE;
  delete env.GIT_INDEX_FILE;
  return env;
}

async function loadSavedSession(stateDir, sessionId) {
  if (typeof sessionId !== 'string' || !SESSION_ID_RE.test(sessionId)) {
    throw makeError('SESSION_NOT_FOUND');
  }
  const sessionFile = join(stateDir, 'pi-runs', sessionId, 'pi-session.json');
  let saved;
  try {
    saved = await loadJson(sessionFile);
  } catch {
    throw makeError('SESSION_NOT_FOUND');
  }
  if (!saved || saved.v !== 1 || !saved.workspace || !saved.source) {
    throw makeError('SESSION_NOT_FOUND');
  }
  return saved;
}

async function readOptionalBuffer(filePath) {
  try {
    return await readFile(filePath);
  } catch (e) {
    if (fsMissing(e)) return null;
    throw e;
  }
}

export async function readSessionDiff(stateDir, sessionId) {
  const saved = await loadSavedSession(stateDir, sessionId);
  let diff = '';
  if (saved.patch) {
    try {
      diff = await readFile(saved.patch, 'utf8');
    } catch (e) {
      if (!fsMissing(e)) throw e;
      diff = '';
    }
  }
  const { files, insertions, deletions } = parseUnifiedDiff(diff);
  if (saved.engine === 'core092') {
    if (saved.patch !== join(saved.workspace.stateDir,'result.patch') || saved.patchHash !== sha256(diff)) throw makeError('SESSION_CORRUPTED');
    // A removed line can itself look like a --- header. Only canonical
    // diff --git headers identify actual changed files.
    files.splice(0, files.length, ...diff.split('\n').filter(l=>l.startsWith('diff --git ')).map(parseDiffGitHeader));
  }
  return {
    sessionId,
    source: saved.source,
    patchPath: saved.patch ?? null,
    diff,
    changed: Boolean(diff),
    files,
    insertions,
    deletions,
  };
}

export async function applySessionPatch(stateDir, sessionId, { checkOnly = false, targetDir } = {}) {
  const reverse = false;
  const saved = await loadSavedSession(stateDir, sessionId);
  const info = await readSessionDiff(stateDir, sessionId);
  if (!info.diff) throw makeError('NO_PATCH');

  const target = await checkedRoot(resolve(targetDir ?? saved.source));
  if (saved.engine === 'core092') {
    const { publish } = await import('./product-010/publish.mjs');
    return publish(saved,info,target,checkOnly,reverse);
  }
  const env = gitEnv();
  const gitCheck = spawnSync('git', ['rev-parse', '--is-inside-work-tree'], {
    cwd: target,
    encoding: 'utf8',
    env,
  });
  const isGit = !gitCheck.error && gitCheck.status === 0 && gitCheck.stdout.trim() === 'true';

  if (isGit) {
    const checkRes = spawnSync('git', ['-c', 'core.autocrlf=false', 'apply', '--check', '-'], {
      cwd: target,
      input: info.diff,
      encoding: 'utf8',
      env,
    });
    if (checkRes.error || checkRes.status !== 0) {
      const summary = (checkRes.stderr || checkRes.error?.message || 'git apply --check failed').trim().slice(0, 500);
      throw makeError('PATCH_CONFLICT', summary);
    }
    if (!checkOnly) {
      const applyRes = spawnSync('git', ['-c', 'core.autocrlf=false', 'apply', '-'], {
        cwd: target,
        input: info.diff,
        encoding: 'utf8',
        env,
      });
      if (applyRes.error || applyRes.status !== 0) {
        const summary = (applyRes.stderr || applyRes.error?.message || 'git apply failed').trim().slice(0, 500);
        throw makeError('PATCH_CONFLICT', summary);
      }
    }
  } else {
    const baseDir = join(saved.workspace.stateDir, 'base');
    const workRoot = saved.workspace.root;
    const plan = [];
    const drifted = [];

    for (const rel of info.files) {
      validateRelative(rel);
      const segments = rel.split('/');
      const baseBytes = await readOptionalBuffer(join(baseDir, ...segments));
      const afterBytes = await readOptionalBuffer(join(workRoot, ...segments));
      const targetFile = await checkedPath(target, rel, true);
      const currentBytes = await readOptionalBuffer(targetFile);

      if (baseBytes === null) {
        if (currentBytes !== null) drifted.push(rel);
      } else {
        if (currentBytes === null || sha256(currentBytes) !== sha256(baseBytes)) {
          drifted.push(rel);
        }
      }
      plan.push({ rel, targetFile, afterBytes });
    }

    if (drifted.length) {
      throw makeError('SOURCE_DRIFTED', drifted.join(', '));
    }

    if (!checkOnly) {
      for (const item of plan) {
        if (item.afterBytes === null) {
          await unlink(item.targetFile).catch(e => { if (!fsMissing(e)) throw e; });
        } else {
          await mkdir(dirname(item.targetFile), { recursive: true });
          await writeDurable(item.targetFile, item.afterBytes);
        }
      }
    }
  }

  return {
    applied: !checkOnly,
    checkOnly: Boolean(checkOnly),
    mode: isGit ? 'git' : 'direct',
    target,
    files: info.files,
    insertions: info.insertions,
    deletions: info.deletions,
  };
}

export async function undoSessionPatch(stateDir, sessionId, { checkOnly = false, targetDir } = {}) {
  const reverse = true;
  const saved = await loadSavedSession(stateDir, sessionId);
  const info = await readSessionDiff(stateDir, sessionId);
  if (!info.diff) throw makeError('NO_PATCH');

  const target = await checkedRoot(resolve(targetDir ?? saved.source));
  if (saved.engine === 'core092') {
    const { publish } = await import('./product-010/publish.mjs');
    return publish(saved,info,target,checkOnly,reverse);
  }
  const env = gitEnv();
  const gitCheck = spawnSync('git', ['rev-parse', '--is-inside-work-tree'], {
    cwd: target,
    encoding: 'utf8',
    env,
  });
  const isGit = !gitCheck.error && gitCheck.status === 0 && gitCheck.stdout.trim() === 'true';

  if (isGit) {
    const checkRes = spawnSync('git', ['-c', 'core.autocrlf=false', 'apply', '-R', '--check', '-'], {
      cwd: target,
      input: info.diff,
      encoding: 'utf8',
      env,
    });
    if (checkRes.error || checkRes.status !== 0) {
      const summary = (checkRes.stderr || checkRes.error?.message || 'git apply -R --check failed').trim().slice(0, 500);
      throw makeError('UNDO_CONFLICT', summary);
    }
    if (!checkOnly) {
      const undoRes = spawnSync('git', ['-c', 'core.autocrlf=false', 'apply', '-R', '-'], {
        cwd: target,
        input: info.diff,
        encoding: 'utf8',
        env,
      });
      if (undoRes.error || undoRes.status !== 0) {
        const summary = (undoRes.stderr || undoRes.error?.message || 'git apply -R failed').trim().slice(0, 500);
        throw makeError('UNDO_CONFLICT', summary);
      }
    }
  } else {
    const baseDir = join(saved.workspace.stateDir, 'base');
    const workRoot = saved.workspace.root;
    const plan = [];
    const drifted = [];

    for (const rel of info.files) {
      validateRelative(rel);
      const segments = rel.split('/');
      const baseBytes = await readOptionalBuffer(join(baseDir, ...segments));
      const afterBytes = await readOptionalBuffer(join(workRoot, ...segments));
      const targetFile = await checkedPath(target, rel, true);
      const currentBytes = await readOptionalBuffer(targetFile);

      if (afterBytes === null) {
        if (currentBytes !== null) drifted.push(rel);
      } else {
        if (currentBytes === null || sha256(currentBytes) !== sha256(afterBytes)) {
          drifted.push(rel);
        }
      }
      plan.push({ rel, targetFile, baseBytes });
    }

    if (drifted.length) {
      throw makeError('UNDO_CONFLICT', drifted.join(', '));
    }

    if (!checkOnly) {
      for (const item of plan) {
        if (item.baseBytes === null) {
          await unlink(item.targetFile).catch(e => { if (!fsMissing(e)) throw e; });
        } else {
          await mkdir(dirname(item.targetFile), { recursive: true });
          await writeDurable(item.targetFile, item.baseBytes);
        }
      }
    }
  }

  return {
    reverted: !checkOnly,
    checkOnly: Boolean(checkOnly),
    mode: isGit ? 'git' : 'direct',
    target,
    files: info.files,
  };
}

export async function verifySessionWorkspace(stateDir, sessionId, { demoVerifier } = {}) {
  const saved = await loadSavedSession(stateDir, sessionId);
  const tools = new LocalTools(demoVerifier ? { demoVerifier } : {});
  try {
    const workspace = await tools.openWorkspace(saved.workspace);
    const res = await tools.execute(
      { callId: 'cli_verify', name: 'verify', args: {} },
      workspace,
      undefined,
      'resolved',
    );
    return {
      sessionId,
      status: res.status,
      exitCode: res.exitCode ?? null,
      output: res.output,
      verificationLevel: res.data?.verificationLevel ?? 'unverified',
      testsRun: res.data?.testsRun ?? null,
      passed: res.data?.passed ?? null,
      failed: res.data?.failed ?? null,
    };
  } finally {
    await tools.close();
  }
}
