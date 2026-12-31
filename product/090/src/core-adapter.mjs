// Thin shell adapter over Core (Shledy Pi 0.8.x). No agent loop, tools, providers or patch logic live here.

import { randomUUID } from 'node:crypto';
import { readFileSync, statSync } from 'node:fs';
import { mkdir, readFile, readdir, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { DEFAULT_MAX_REQUESTS, DEFAULT_TIMEOUT_SEC, SESSION_ID_RE } from './constants.mjs';
import { ShellError, isShellError, toShellError } from './errors.mjs';
import { createRealProvider, providerAvailability } from './providers.mjs';

const MODULE_DIR = dirname(fileURLToPath(import.meta.url));

const CORE_FILES = Object.freeze([
  'pi/engine.mjs',
  'pi/apply.mjs',
  'pi/opencode-go.mjs',
  'dist/src/budget/index.js',
  'dist/src/provider/index.js',
]);
const EXTRA_CORE_FILES = Object.freeze(['pi/ui-format.mjs']);
const ALL_CORE_FILES = Object.freeze([...CORE_FILES, ...EXTRA_CORE_FILES]);

const coreCache = new Map();

function pathKey(p) {
  const abs = resolve(p);
  return process.platform === 'win32' ? abs.toLowerCase() : abs;
}

function isRegularFile(filePath) {
  try {
    return statSync(filePath).isFile();
  } catch {
    return false;
  }
}

function isCoreRoot(dir) {
  if (typeof dir !== 'string' || !dir) return false;
  try {
    if (!statSync(dir).isDirectory()) return false;
  } catch {
    return false;
  }
  return CORE_FILES.every((rel) => isRegularFile(join(dir, ...rel.split('/'))));
}

function isInsideOrEqual(parent, child) {
  const rel = relative(pathKey(parent), pathKey(child));
  if (rel === '') return true;
  if (isAbsolute(rel)) return false;
  return rel.split(/[\\/]+/)[0] !== '..';
}

export function resolveCoreRoot({ explicit, env = process.env, cwd = process.cwd(), moduleDir } = {}) {
  const e = env && typeof env === 'object' ? env : {};
  const baseCwd = typeof cwd === 'string' && cwd.trim() ? resolve(cwd) : process.cwd();
  const candidates = [];
  const push = (p, base = baseCwd) => {
    if (typeof p !== 'string' || !p.trim()) return;
    candidates.push(isAbsolute(p) ? resolve(p) : resolve(base, p));
  };

  push(explicit);
  push(e.SHLEDY_CORE_ROOT);
  const modDir = typeof moduleDir === 'string' && moduleDir.trim() ? resolve(moduleDir) : MODULE_DIR;
  push(resolve(modDir, '..', '..', '..'));

  // The working directory is untrusted. Never auto-import executable code
  // from the project being edited or from its enclosing directories.

  const seen = new Set();
  for (const cand of candidates) {
    const key = pathKey(cand);
    if (seen.has(key)) continue;
    seen.add(key);
    if (isCoreRoot(cand)) return cand;
  }
  return null;
}

function safeVersion(root) {
  try {
    const parsed = JSON.parse(readFileSync(join(root, 'pi', 'package.json'), 'utf8'));
    return typeof parsed?.version === 'string' && parsed.version ? parsed.version : null;
  } catch {
    return null;
  }
}

function safeTag(value) {
  const tag = String(value ?? '').replace(/[^A-Za-z0-9_]/g, '').slice(0, 40);
  return tag || 'ERR';
}

function cloneCoreResult(result) {
  return { ...result, problems: [...result.problems] };
}

async function inspectCoreUncached(rootAbs) {
  let dirOk = false;
  try {
    dirOk = statSync(rootAbs).isDirectory();
  } catch {
    dirOk = false;
  }
  if (!dirOk) {
    return { found: false, root: rootAbs, ok: false, version: null, problems: ['root_missing'], modules: null };
  }

  const version = safeVersion(rootAbs);
  const problems = [];
  const missing = ALL_CORE_FILES.filter((rel) => !isRegularFile(join(rootAbs, ...rel.split('/'))));
  for (const rel of missing) problems.push(`missing:${rel}`);
  const found = CORE_FILES.every((rel) => !missing.includes(rel));
  if (missing.length > 0) {
    return { found, root: rootAbs, ok: false, version, problems, modules: null };
  }

  const imports = {};
  const importOne = async (key, rel) => {
    try {
      imports[key] = await import(pathToFileURL(join(rootAbs, ...rel.split('/'))).href);
      return true;
    } catch (e) {
      problems.push(`import_failed:${safeTag(e?.code ?? e?.name)}`);
      return false;
    }
  };

  const imported = {
    engine: await importOne('engine', 'pi/engine.mjs'),
    apply: await importOne('apply', 'pi/apply.mjs'),
    go: await importOne('go', 'pi/opencode-go.mjs'),
    budget: await importOne('budget', 'dist/src/budget/index.js'),
    provider: await importOne('provider', 'dist/src/provider/index.js'),
    ui: await importOne('ui', 'pi/ui-format.mjs'),
  };

  const needFunction = (modKey, modName, exp) => {
    if (!imported[modKey]) return;
    if (typeof imports[modKey]?.[exp] !== 'function') problems.push(`missing_export:${modName}.${exp}`);
  };
  needFunction('engine', 'engine', 'runShledy');
  needFunction('engine', 'engine', 'resumeShledy');
  needFunction('engine', 'engine', 'aggregate');
  if (imported.engine && !(typeof imports.engine.MODEL === 'string' && imports.engine.MODEL.length > 0)) {
    problems.push('missing_export:engine.MODEL');
  }
  needFunction('apply', 'apply', 'readSessionDiff');
  needFunction('apply', 'apply', 'applySessionPatch');
  needFunction('apply', 'apply', 'undoSessionPatch');
  needFunction('apply', 'apply', 'verifySessionWorkspace');
  needFunction('go', 'go', 'GoProvider');
  needFunction('go', 'go', 'selectProvider');
  needFunction('budget', 'budget', 'LocalBudget');
  needFunction('provider', 'provider', 'SiwcProvider');
  needFunction('ui', 'ui', 'stripAnsi');

  if (problems.length > 0) {
    return { found, root: rootAbs, ok: false, version, problems, modules: null };
  }

  return {
    found: true,
    root: rootAbs,
    ok: true,
    version,
    problems: [],
    modules: {
      runShledy: imports.engine.runShledy,
      resumeShledy: imports.engine.resumeShledy,
      aggregate: imports.engine.aggregate,
      MODEL: imports.engine.MODEL,
      readSessionDiff: imports.apply.readSessionDiff,
      applySessionPatch: imports.apply.applySessionPatch,
      undoSessionPatch: imports.apply.undoSessionPatch,
      verifySessionWorkspace: imports.apply.verifySessionWorkspace,
      LocalBudget: imports.budget.LocalBudget,
      SiwcProvider: imports.provider.SiwcProvider,
      GoProvider: imports.go.GoProvider,
      selectProvider: imports.go.selectProvider,
      stripAnsi: imports.ui.stripAnsi,
    },
  };
}

export async function inspectCore({ root } = {}) {
  try {
    let rootAbs;
    if (typeof root === 'string' && root.trim()) {
      rootAbs = resolve(root);
    } else {
      rootAbs = resolveCoreRoot({});
    }
    if (!rootAbs) {
      return { found: false, root: null, ok: false, version: null, problems: ['core_root_not_found'], modules: null };
    }
    const key = pathKey(rootAbs);
    if (coreCache.has(key)) return cloneCoreResult(coreCache.get(key));
    const result = await inspectCoreUncached(rootAbs);
    coreCache.set(key, result);
    return cloneCoreResult(result);
  } catch {
    return { found: false, root: null, ok: false, version: null, problems: ['inspect_failed'], modules: null };
  }
}

// Lazy per-module loader for adapter operations: diff/apply/undo only need pi/apply.mjs (~70 ms),
// and mock-provider runs never import the provider modules. Full importability is still checked by inspectCore().
const FILE_FOR_MODULE = Object.freeze({
  engine: 'pi/engine.mjs',
  product: 'pi/product-010/session.mjs',
  compatible:'pi/product-010/compatible.mjs',
  scope: 'pi/product-010/scope.mjs',
  apply: 'pi/apply.mjs',
  go: 'pi/opencode-go.mjs',
  budget: 'dist/src/budget/index.js',
  provider: 'dist/src/provider/index.js',
  ui: 'pi/ui-format.mjs',
});
const moduleFileCache = new Map();

function importCoreModule(rootAbs, key) {
  const rel = FILE_FOR_MODULE[key];
  const file = join(rootAbs, ...rel.split('/'));
  const k = pathKey(file);
  if (!moduleFileCache.has(k)) {
    const pending = import(pathToFileURL(file).href).catch((e) => {
      moduleFileCache.delete(k);
      throw new ShellError('CORE_UNAVAILABLE', '', { details: [`import_failed:${key}`], cause: e });
    });
    moduleFileCache.set(k, pending);
  }
  return moduleFileCache.get(k);
}

function isValidSavedShape(saved) {
  return Boolean(saved) && typeof saved === 'object' && !Array.isArray(saved) &&
    saved.v === 1 &&
    Boolean(saved.workspace) && typeof saved.workspace === 'object' &&
    typeof saved.workspace.root === 'string' &&
    Boolean(saved.workspace.stateDir) &&
    Boolean(saved.source);
}

async function readPiSessionFile(filePath) {
  let text;
  try {
    text = await readFile(filePath, 'utf8');
  } catch (e) {
    if (e && (e.code === 'ENOENT' || e.code === 'ENOTDIR')) throw new ShellError('SESSION_NOT_FOUND');
    throw new ShellError('SESSION_CORRUPTED');
  }
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new ShellError('SESSION_CORRUPTED');
  }
  if (!isValidSavedShape(parsed)) throw new ShellError('SESSION_CORRUPTED');
  return parsed;
}

function mapError(err) {
  return isShellError(err) ? err : toShellError(err);
}

export function createCoreAdapter({ coreRoot, stateDir, authDir, profile = 'default', env = process.env, providerOverride } = {}) {
  const e = env && typeof env === 'object' ? env : {};
  const productStateDir = resolve(stateDir);
  const coreStateDir = join(productStateDir, 'core');
  const runsDir = join(coreStateDir, 'pi-runs');
  const resolvedAuthDir = authDir || (typeof e.SHLEDY_090_AUTH_DIR === 'string' && e.SHLEDY_090_AUTH_DIR) || join(homedir(), '.shledy');
  const useRealProvider = providerOverride === undefined || providerOverride === null;

  let rootPromise = null;
  const resolveRoot = () => {
    if (!rootPromise) {
      rootPromise = Promise.resolve().then(() => {
        let root = null;
        if (typeof coreRoot === 'string' && coreRoot.trim()) root = resolve(coreRoot);
        else root = resolveCoreRoot({ env: e });
        if (!root || !isCoreRoot(root)) return { ok: false, root: root ?? null };
        return { ok: true, root };
      });
    }
    return rootPromise;
  };
  const requireRoot = async () => {
    const r = await resolveRoot();
    if (!r.ok) throw new ShellError('CORE_UNAVAILABLE');
    return r.root;
  };
  const load = async (keys) => {
    const root = await requireRoot();
    const mods = {};
    for (const key of keys) mods[key] = await importCoreModule(root, key);
    return mods;
  };

  const sessionDir = (sessionId) => join(runsDir, String(sessionId));

  const status = async () => {
    const r = await resolveRoot();
    if (!r.ok) return { found: false, root: r.root, ok: false, version: null, problems: ['core_root_not_found'], modules: null };
    return inspectCore({ root: r.root });
  };

  const savedSession = async (sessionId) => {
    if (typeof sessionId !== 'string' || !SESSION_ID_RE.test(sessionId)) {
      throw new ShellError('SESSION_NOT_FOUND');
    }
    return readPiSessionFile(join(sessionDir(sessionId), 'pi-session.json'));
  };

  const runTask = async ({
    sessionId, workspace, task, mode = 'build', providerId = 'chatgpt', model, effort,
    maxRequests = DEFAULT_MAX_REQUESTS, timeoutSec = DEFAULT_TIMEOUT_SEC, signal, onStep, options={},
  } = {}) => {
    if (typeof sessionId !== 'string' || !SESSION_ID_RE.test(sessionId)) throw new ShellError('SESSION_NOT_FOUND');
    if (mode !== 'build' && mode !== 'plan' && mode !== 'review') throw new ShellError('USAGE');

    let wsAbs = null;
    if (typeof workspace === 'string' && workspace.trim()) {
      wsAbs = resolve(workspace);
      let ok = false;
      try {
        ok = (await stat(wsAbs)).isDirectory();
      } catch {
        ok = false;
      }
      if (!ok) throw new ShellError('WORKSPACE_NOT_FOUND');
    } else {
      throw new ShellError('WORKSPACE_NOT_FOUND');
    }

    if (isInsideOrEqual(productStateDir, wsAbs) || isInsideOrEqual(wsAbs, productStateDir) ||
        isInsideOrEqual(coreStateDir, wsAbs) || isInsideOrEqual(wsAbs, coreStateDir)) {
      throw new ShellError('STATE_OVERLAP');
    }

    const useCore = useRealProvider || providerOverride.core092 === true;
    if (useCore && useRealProvider && providerId === 'chatgpt' &&
        !providerAvailability({coreOk:true,authDir:resolvedAuthDir,profile,env:e}).find(p=>p.id==='chatgpt')?.credentialPresent)
      throw new ShellError('CREDENTIAL_NOT_CONFIGURED');
    let runTaskText = task;
    let writablePaths = null;
    if (mode === 'plan') {
      runTaskText = 'Read-only planning task. Do not modify files. Produce a concise step-by-step plan.\n\n' + task;
      writablePaths = [];
    } else if (mode === 'review') {
      runTaskText = 'Read-only review task. Do not modify files. Report findings, risks and missing checks.\n\n' + task;
      writablePaths = [];
    }

    const sDir = sessionDir(sessionId);
    const budgetsDir = join(sDir, 'budgets');
    let provider = null;
    let budget = null;

    try {
      await mkdir(budgetsDir, { recursive: true, mode: 0o700 });
      const entry = useCore ? 'product' : 'engine';
      const external=!['opencode-go','chatgpt'].includes(providerId);
      const mods = await load(useRealProvider ? [entry, 'budget', external?'compatible':providerId === 'opencode-go' ? 'go' : 'provider'] : [entry]);
      if (useRealProvider) {
        budget = new mods.budget.LocalBudget(join(budgetsDir, randomUUID()));
        if(external)provider=new mods.compatible.Compatible(providerId,model,e);
        else {
        const coreHandle = { ok: true, modules: providerId === 'opencode-go' ? { GoProvider: mods.go.GoProvider } : { SiwcProvider: mods.provider.SiwcProvider } };
        provider = await createRealProvider({ core: coreHandle, providerId, budget, authDir: resolvedAuthDir, profile, nativeClientTools: useCore });
        }
      } else {
        provider = providerOverride;
      }
      const deadlineMs = Date.now() + timeoutSec * 1000;
      if (useRealProvider && providerId === 'chatgpt') {
        budget.configure(sessionId, { maxRequests: options.interactiveReply && !options.maxTokens ? Math.min(64, maxRequests + 16) : maxRequests, maxConcurrent: options.team?2:1, deadlineMs });
      }
      if (useCore) return await mods.product.runProduct({
        state:sDir, sessionId, mode, source:wsAbs, task, provider, providerId, model, effort,
        maxRequests, deadlineMs, signal, onStep, budget,options:{...options,memoryDir:join(productStateDir,'projects')},
      });
      const result = await mods.engine.runShledy({
        snapshotFilter: useRealProvider ? (await load(['scope'])).scope.visible : undefined,
        intelligence070: useRealProvider && mode === 'build',
        source: wsAbs,
        state: sDir,
        task: runTaskText,
        sessionId,
        provider,
        model,
        effort,
        maxRequests,
        deadlineMs,
        allowVerify: false,
        allowExec: false,
        writablePaths,
        signal,
        onStep,
      });
      if (signal?.aborted) throw new ShellError('ABORTED', '', { exitCode: 130 });
      return result;
    } catch (err) {
      if (signal?.aborted) throw new ShellError('ABORTED', '', { exitCode: 130 });
      if (isShellError(err)) throw err;
      throw toShellError(err);
    } finally {
      if (useRealProvider) {
        if (provider && typeof provider.dispose === 'function') {
          try { await provider.dispose(); } catch { /* cleanup must not mask result */ }
        }
        if (budget && typeof budget.close === 'function') {
          try { budget.close(); } catch { /* cleanup must not mask result */ }
        }
      }
    }
  };

  const resumeTask = async ({
    sessionId, nextPrompt, providerId = 'chatgpt', model, effort,
    maxRequests = DEFAULT_MAX_REQUESTS, timeoutSec = DEFAULT_TIMEOUT_SEC, signal, onStep, options={},
  } = {}) => {
    const saved = await savedSession(sessionId);
    const useCore = saved.engine === 'core092';
    if (useCore && saved.offline !== !useRealProvider) throw new ShellError('SESSION_PROVIDER_MISMATCH');
    const expected = providerId === 'opencode-go' ? 'opencode-go' : 'siwc';
    if (!useCore && (saved.provider ?? 'siwc') !== expected) throw new ShellError('SESSION_PROVIDER_MISMATCH');

    const sDir = sessionDir(sessionId);
    const budgetsDir = join(sDir, 'budgets');
    let provider = null;
    let budget = null;

    try {
      await mkdir(budgetsDir, { recursive: true, mode: 0o700 });
      const entry = useCore ? 'product' : 'engine';
      const external=!['opencode-go','chatgpt'].includes(providerId);
      const mods = await load(useRealProvider ? [entry, 'budget', external?'compatible':providerId === 'opencode-go' ? 'go' : 'provider'] : [entry]);
      if (useRealProvider) {
        budget = new mods.budget.LocalBudget(join(budgetsDir, randomUUID()));
        if(external)provider=new mods.compatible.Compatible(providerId,model,e);
        else {
        const coreHandle = { ok: true, modules: providerId === 'opencode-go' ? { GoProvider: mods.go.GoProvider } : { SiwcProvider: mods.provider.SiwcProvider } };
        provider = await createRealProvider({ core: coreHandle, providerId, budget, authDir: resolvedAuthDir, profile, nativeClientTools: useCore });
        }
      } else {
        provider = providerOverride;
      }
      const deadlineMs = Date.now() + timeoutSec * 1000;
      if (useRealProvider && providerId === 'chatgpt') {
        budget.configure(sessionId, { maxRequests: options.interactiveReply && !options.maxTokens ? Math.min(64, maxRequests + 16) : maxRequests, maxConcurrent: options.team?2:1, deadlineMs });
      }
      if (useCore) return await mods.product.runProduct({
        state:sDir, sessionId, saved, task:nextPrompt, provider, providerId, model, effort,
        maxRequests, deadlineMs, signal, onStep, budget,options:{...options,memoryDir:join(productStateDir,'projects')},
      });
      const result = await mods.engine.resumeShledy({
        state: sDir,
        provider,
        maxRequests,
        deadlineMs,
        nextPrompt,
        signal,
        onStep,
      });
      if (signal?.aborted) throw new ShellError('ABORTED', '', { exitCode: 130 });
      return result;
    } catch (err) {
      if (signal?.aborted) throw new ShellError('ABORTED', '', { exitCode: 130 });
      if (isShellError(err)) throw err;
      throw toShellError(err);
    } finally {
      if (useRealProvider) {
        if (provider && typeof provider.dispose === 'function') {
          try { await provider.dispose(); } catch { /* cleanup must not mask result */ }
        }
        if (budget && typeof budget.close === 'function') {
          try { budget.close(); } catch { /* cleanup must not mask result */ }
        }
      }
    }
  };

  const readDiff = async (sessionId) => {
    await savedSession(sessionId);
    try {
      const mods = await load(['apply']);
      return await mods.apply.readSessionDiff(coreStateDir, sessionId);
    } catch (err) {
      throw mapError(err);
    }
  };

  const applyPatch = async (sessionId, { checkOnly = false, targetDir } = {}) => {
    await savedSession(sessionId);
    try {
      const mods = await load(['apply']);
      return await mods.apply.applySessionPatch(coreStateDir, sessionId, { checkOnly: Boolean(checkOnly), targetDir });
    } catch (err) {
      throw mapError(err);
    }
  };

  const undoPatch = async (sessionId, { checkOnly = false, targetDir } = {}) => {
    await savedSession(sessionId);
    try {
      const mods = await load(['apply']);
      return await mods.apply.undoSessionPatch(coreStateDir, sessionId, { checkOnly: Boolean(checkOnly), targetDir });
    } catch (err) {
      throw mapError(err);
    }
  };

  const listCoreSessions = async () => {
    let entries;
    try {
      entries = await readdir(runsDir, { withFileTypes: true });
    } catch {
      return [];
    }
    const out = [];
    for (const entry of entries) {
      if (!entry || !entry.isDirectory()) continue;
      const name = entry.name;
      if (!SESSION_ID_RE.test(name)) continue;
      let saved;
      try {
        const text = await readFile(join(runsDir, name, 'pi-session.json'), 'utf8');
        saved = JSON.parse(text);
      } catch {
        continue;
      }
      if (!isValidSavedShape(saved)) continue;
      out.push({
        sessionId: typeof saved.sessionId === 'string' && SESSION_ID_RE.test(saved.sessionId) ? saved.sessionId : name,
        complete: Boolean(saved.complete),
        stop: saved.stop ?? null,
        changed: Boolean(saved.changed),
        updatedAt: typeof saved.updatedAt === 'string' ? saved.updatedAt : null,
        provider: saved.provider ?? 'siwc',
        model: saved.model ?? null,
        effort: saved.effort ?? null,
      });
    }
    out.sort((a, b) => {
      const ta = a.updatedAt ?? '';
      const tb = b.updatedAt ?? '';
      if (ta !== tb) return ta < tb ? 1 : -1;
      if (a.sessionId !== b.sessionId) return a.sessionId < b.sessionId ? -1 : 1;
      return 0;
    });
    return out;
  };

  return {
    coreStateDir,
    sessionDir,
    status,
    runTask,
    warmup:async()=>{if(useRealProvider)await load(['product','budget'])},
    resumeTask,
    readDiff,
    applyPatch,
    undoPatch,
    savedSession,
    listCoreSessions,
  };
}
