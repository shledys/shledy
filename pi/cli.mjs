#!/usr/bin/env node
import pkg from './package.json' with { type: 'json' };
import { searchMode } from './search-mode.mjs';
import { randomUUID } from 'node:crypto';
import { homedir } from 'node:os';
import { join, resolve, relative, isAbsolute, sep } from 'node:path';
import { mkdir, readdir } from 'node:fs/promises';
import { parseArgs } from 'node:util';
import { loadJson } from '../dist/src/workspace/files.js';
import { checkedFutureDirectory, checkedRoot } from '../dist/src/workspace/policy.js';

const VALID_EFFORTS = new Set(['low', 'medium', 'high', 'max', 'minimal', 'none']);

async function listSessions(stateDir) {
  const runsDir = join(stateDir, 'pi-runs');
  let entries = [];
  try { entries = await readdir(runsDir, { withFileTypes: true }); } catch { return []; }
  const rows = [];
  for (const ent of entries) {
    if (!ent.isDirectory()) continue;
    const saved = await loadJson(join(runsDir, ent.name, 'pi-session.json')).catch(() => null);
    if (!saved || saved.v !== 1) continue;
    rows.push({
      sessionId: saved.sessionId,
      model: saved.model,
      ...(saved.provider ? {provider:saved.provider} : {}),
      effort: saved.effort,
      complete: Boolean(saved.complete),
      stop: saved.stop ?? null,
      changed: Boolean(saved.changed),
      attempts: Array.isArray(saved.receipts) ? saved.receipts.length : 0,
      source: saved.source,
      patch: saved.patch ?? null,
      updatedAt: saved.updatedAt ?? null,
    });
  }
  rows.sort((a, b) => String(b.updatedAt ?? '').localeCompare(String(a.updatedAt ?? '')));
  return rows;
}

function inside(parent, child) {
  const r = relative(parent, child);
  return r === '' || (!isAbsolute(r) && r !== '..' && !r.startsWith('..' + sep));
}

async function main(args) {
  if (args.length === 1 && ['--version', '-v'].includes(args[0])) {
    console.log('Shledy ' + pkg.version);
    return;
  }
  if (!args.length && process.stdin.isTTY && process.stdout.isTTY) {
    args = ['tui', '--workspace', process.cwd()];
  }
  if (args[0] === 'core') {
    const { help, run080 } = await import('./core-080/run.mjs');
    if (args.length === 1 || ['-h','--help'].includes(args[1])) {
      console.log(help.replace('shledy-go core', 'shledy core') + '\nProvider: OpenCode Go. Use --dry-run for an offline preview.');
      return;
    }
    return run080(args.slice(1));
  }
  if (!args.length || args[0] === '--help' || args[0] === '-h') {
    console.log(
      'Shledy ' + pkg.version + '\n\n' +
      'shledy                       Open this project in the terminal UI\n' +
      'shledy --version\n' +
      'shledy core --help           Isolated patch via OpenCode Go\n' +
      'shledy --demo\n' +
      'shledy --demo-060\n' +
      'shledy doctor [--json] [--workspace DIR] [--auth-profile default] [--no-sandbox]\n' +
      'shledy tui --demo\n' +
      'shledy tui --workspace DIR [--session ID] [--auth-profile default] [--model gpt-6.2-sol] [--effort medium] [--max-requests 9] [--timeout 180] [--allow-verify] [--allow-exec]\n' +
      'shledy chat --demo\n' +
      'shledy chat --workspace DIR [--session ID] [--tui] [--auth-profile default] [--model gpt-6.2-sol] [--effort medium] [--max-requests 9] [--timeout 180] [--allow-verify] [--allow-exec]\n' +
      'shledy search [--rust|--rust-exe|--typescript] --workspace DIR -- "Query" (offline)\n' +
      'shledy run --workspace DIR [--cycle-060] [--intelligence-070] [--local-search|--rust-search|--no-local-search] [--search-hints adaptive|static|off] [--no-compact-read] [--no-compact-edit] [--no-dedup] [--no-wide-read] [--no-progress-guidance] [--no-minimal-edit] [--auth-profile default] [--model gpt-6.2-sol] [--effort medium] [--max-requests 9] [--timeout 180] [--allow-verify] [--allow-exec] -- "Task"\n' +
      'shledy resume --session ID [--auth-profile default] [--max-requests 9] [--timeout 180] [-- "Follow-up"]\n' +
      'shledy sessions\n' +
      'shledy diff --session ID\n' +
      'shledy verify --session ID\n' +
      'shledy apply --session ID [--check] [--target DIR]\n' +
      'shledy undo --session ID [--check] [--target DIR]\n' +
      'tui/chat/run/resume default to ChatGPT SIWC with prompt_cache_key + session_id. Isolated copy only.\n' +
      'Use --provider opencode-go for DeepSeek V4.1 Flash 1214 / max (also required on resume). No Zen fallback.'
    );
    return;
  }
  const onStep = e => console.error(JSON.stringify(e));
  if (args.length === 1 && args[0] === '--demo-060') return (await import('./cycle-060/demo.mjs')).demo060();
  if (args.length === 1 && args[0] === '--demo') return (await import('./demo.mjs')).demo(onStep);
  if (args[0] === 'search') {
    const rust = ['--rust','--rust-exe','--typescript'].includes(args[1]) && args[1];
    if (rust) args.splice(1,1);
    if (args.length !== 5 || args[1] !== '--workspace' || !args[2] || args[3] !== '--' ||
        !args[4].trim() || args[4].length > 32000) throw Error('INVALID_ARGUMENTS');
    if (rust === '--rust-exe') return (await import('./rust-search.mjs')).previewRust(args[2],args[4]);
    const backend=searchMode(rust === '--typescript' ? true : rust === '--rust' ? 'native' : 'auto');
    if (backend === 'native') return (await import('./native-search.mjs')).previewNative(args[2],args[4]);
    return (await import('./offline-search.mjs')).preview(args[2], args[4]);
  }
  // Offline search needs no Pi session, providers, or terminal UI.
  const [
    { resumeShledy, runShledy },
    { demoChat, runChatLoop },
    { demoTui, launchTui },
    { formatDoctorReport, runDoctor },
    { LocalBudget },
    { SiwcProvider },
    { applySessionPatch, readSessionDiff, undoSessionPatch, verifySessionWorkspace },
  ] = await Promise.all([
    import('./engine.mjs'), import('./chat.mjs'), import('./tui.mjs'),
    import('./doctor.mjs'), import('../dist/src/budget/index.js'), import('../dist/src/provider/index.js'), import('./apply.mjs'),
  ]);
  const { GO, GoProvider, selectProvider } = await import('./opencode-go.mjs');
  const makeProvider = (v, budget) => v.provider === GO ? new GoProvider({budget}) :
    new SiwcProvider({ stateDir, profile:v['auth-profile'], budget, experimentalRouting: 'both' });
  const stateDir = await checkedFutureDirectory(join(homedir(), '.shledy'));
  if (args[0] === 'doctor') {
    const { values: v } = parseArgs({
      args: args.slice(1),
      options: {
        json: { type: 'boolean', default: false },
        workspace: { type: 'string' },
        'auth-profile': { type: 'string', default: 'default' },
        'no-sandbox': { type: 'boolean', default: false },
      },
    });
    const report = await runDoctor({
      workspace: v.workspace ? resolve(v.workspace) : process.cwd(),
      stateDir,
      authProfile: v['auth-profile'],
      probeSandbox: !v['no-sandbox'],
    });
    if (v.json) {
      if (!report.ok) process.exitCode = 1;
      return report;
    }
    console.log(formatDoctorReport(report, { color: Boolean(process.stdout.isTTY) }));
    if (!report.ok) process.exitCode = 1;
    return;
  }
  if (args.length === 1 && args[0] === 'sessions') {
    return { sessions: await listSessions(stateDir) };
  }
  if (args[0] === 'diff') {
    const { values: v } = parseArgs({ args: args.slice(1), options: { session: { type: 'string' } } });
    if (!v.session) throw Error('INVALID_OPTIONS');
    return await readSessionDiff(stateDir, v.session);
  }
  if (args[0] === 'verify') {
    const { values: v } = parseArgs({ args: args.slice(1), options: { session: { type: 'string' } } });
    if (!v.session) throw Error('INVALID_OPTIONS');
    return await verifySessionWorkspace(stateDir, v.session);
  }
  if (args[0] === 'apply') {
    const { values: v } = parseArgs({
      args: args.slice(1),
      options: {
        session: { type: 'string' },
        check: { type: 'boolean', default: false },
        target: { type: 'string' },
      },
    });
    if (!v.session) throw Error('INVALID_OPTIONS');
    return await applySessionPatch(stateDir, v.session, { checkOnly: Boolean(v.check), targetDir: v.target });
  }
  if (args[0] === 'undo') {
    const { values: v } = parseArgs({
      args: args.slice(1),
      options: {
        session: { type: 'string' },
        check: { type: 'boolean', default: false },
        target: { type: 'string' },
      },
    });
    if (!v.session) throw Error('INVALID_OPTIONS');
    return await undoSessionPatch(stateDir, v.session, { checkOnly: Boolean(v.check), targetDir: v.target });
  }
  if (args[0] === 'tui' || args[0] === 'chat') {
    const isTuiCmd = args[0] === 'tui';
    if (args.length === 2 && args[1] === '--demo') {
      if (isTuiCmd) await demoTui();
      else await demoChat();
      return;
    }
    const { values: v } = parseArgs({
      args: args.slice(1),
      options: {
        workspace: { type: 'string' },
        session: { type: 'string' },
        tui: { type: 'boolean', default: false },
        'auth-profile': { type: 'string', default: 'default' },
        provider: { type: 'string' }, model: { type: 'string' },
        effort: { type: 'string' },
        'max-requests': { type: 'string', default: '9' },
        timeout: { type: 'string', default: '180' },
        'allow-verify': { type: 'boolean', default: false },
        'allow-exec': { type: 'boolean', default: false },
      },
    });
    const profile = v['auth-profile'], maxRequests = Number(v['max-requests']), seconds = Number(v.timeout);
    const {model, effort} = selectProvider(v), resumeSessionId = v.session;
    if ((!v.workspace && !resumeSessionId) ||
        (resumeSessionId && !/^[A-Za-z0-9_-]{1,128}$/.test(resumeSessionId)) ||
        !/^[A-Za-z0-9_-]{1,64}$/.test(profile) ||
        !/^[A-Za-z0-9_.:-]{1,80}$/.test(model) || !VALID_EFFORTS.has(effort) ||
        !Number.isInteger(seconds) || seconds < 1 || seconds > 1800 ||
        !Number.isInteger(maxRequests) || maxRequests < 1 || maxRequests > 64) throw Error('INVALID_OPTIONS');
    let workspaceDir = v.workspace;
    if (resumeSessionId) {
      const saved = await loadJson(join(stateDir, 'pi-runs', resumeSessionId, 'pi-session.json'));
      if (!saved?.source) throw Error('SESSION_NOT_FOUND');
      if ((saved.provider ?? 'siwc') !== (v.provider ?? 'siwc')) throw Error('SESSION_PROVIDER_MISMATCH');
      workspaceDir ??= saved.source;
    }
    const source = await checkedRoot(resolve(workspaceDir));
    if (inside(source, stateDir) || inside(stateDir, source)) throw Error('STATE_OVERLAP');
    const budgetState = await checkedFutureDirectory(join(stateDir, 'pi-chat-budget'));
    await mkdir(budgetState, { recursive: true, mode: 0o700 });
    const budget = new LocalBudget(budgetState);
    const provider = makeProvider(v, budget);
    const useTui = isTuiCmd || Boolean(v.tui);
    try {
      const opts = {
        source, stateDir, provider, model, effort, resumeSessionId,
        allowVerify: Boolean(v['allow-verify']),
        allowExec: Boolean(v['allow-exec']),
        maxRequestsPerTurn: maxRequests,
        timeoutSec: seconds,
      };
      if (useTui && process.stdin.isTTY && process.stdout.isTTY) {
        await launchTui(opts);
      } else {
        await runChatLoop(opts);
      }
      return;
    } finally {
      try { await provider.dispose(); } finally { budget.close(); }
    }
  }
  if (args[0] === 'resume') {
    const dash = args.indexOf('--');
    const optArgs = dash >= 0 ? args.slice(1, dash) : args.slice(1);
    const nextPrompt = dash >= 0 ? args.slice(dash + 1).join(' ') : undefined;
    const { values: v } = parseArgs({
      args: optArgs,
      options: {
        session: { type: 'string' }, provider: { type: 'string' },
        'auth-profile': { type: 'string', default: 'default' },
        'max-requests': { type: 'string', default: '9' },
        timeout: { type: 'string', default: '180' },
      },
    });
    const profile = v['auth-profile'], maxRequests = Number(v['max-requests']), seconds = Number(v.timeout);
    const sessionId = v.session;
    if (!sessionId || !/^[A-Za-z0-9_-]{1,128}$/.test(sessionId) || !/^[A-Za-z0-9_-]{1,64}$/.test(profile) ||
        !Number.isInteger(seconds) || seconds < 1 || seconds > 1800 ||
        !Number.isInteger(maxRequests) || maxRequests < 1 || maxRequests > 64) throw Error('INVALID_OPTIONS');
    const state = await checkedFutureDirectory(join(stateDir, 'pi-runs', sessionId));
    const deadlineMs = Date.now() + seconds * 1000;
    const budget = new LocalBudget(state);
    const controller = new AbortController();
    const cancel = () => controller.abort();
    let provider;
    try {
      process.on('SIGINT', cancel);
      const saved = await loadJson(join(state, 'pi-session.json'));
      selectProvider(v);
      if ((saved?.provider ?? 'siwc') !== (v.provider ?? 'siwc')) throw Error('SESSION_PROVIDER_MISMATCH');
      const prior = Array.isArray(saved?.receipts) ? saved.receipts.length : 0;
      if (v.provider !== GO) {
        budget.configure(sessionId, { maxRequests: prior + maxRequests, maxConcurrent: 1, deadlineMs });
        budget.extendDeadline?.(sessionId, deadlineMs);
      }
      provider = makeProvider(v, budget);
      return await resumeShledy({ state, provider, maxRequests, deadlineMs, nextPrompt, signal: controller.signal, onStep });
    } finally {
      process.off('SIGINT', cancel);
      try { await provider?.dispose(); } finally { budget.close(); }
    }
  }
  const dash = args.indexOf('--');
  if (args[0] !== 'run' || dash < 1 || dash !== args.length - 2) throw Error('INVALID_ARGUMENTS');
  const { values: v } = parseArgs({
    args: args.slice(1, dash),
    options: {
      workspace: { type: 'string' },
      'cycle-060': { type: 'boolean' },
      'intelligence-070': { type: 'boolean' },
      'rust-search': { type: 'boolean', default: false },
      'no-local-search': { type: 'boolean', default: false },
      'local-search': { type: 'boolean', default: false },
      'search-hints': { type: 'string' },
      'no-compact-read': { type: 'boolean', default: false },
      'no-compact-edit': { type: 'boolean', default: false },
      'no-dedup': { type: 'boolean', default: false },
      'no-wide-read': { type: 'boolean', default: false },
      'no-progress-guidance': { type: 'boolean', default: false },
      'no-minimal-edit': { type: 'boolean', default: false },
      'auth-profile': { type: 'string', default: 'default' },
      provider: { type: 'string' }, model: { type: 'string' },
      effort: { type: 'string' },
      'max-requests': { type: 'string', default: '9' },
      timeout: { type: 'string', default: '180' },
      'allow-verify': { type: 'boolean', default: false },
      'allow-exec': { type: 'boolean', default: false },
    },
  });
  const profile = v['auth-profile'], maxRequests = Number(v['max-requests']), seconds = Number(v.timeout);
  const {model, effort} = selectProvider(v);
  if ([v['local-search'],v['rust-search'],v['no-local-search']].filter(Boolean).length > 1 ||
      (v['search-hints'] !== undefined && !['adaptive', 'static', 'off'].includes(v['search-hints'])) ||
      !v.workspace || !/^[A-Za-z0-9_-]{1,64}$/.test(profile) ||
      !/^[A-Za-z0-9_.:-]{1,80}$/.test(model) || !VALID_EFFORTS.has(effort) ||
      !Number.isInteger(seconds) || seconds < 1 || seconds > 1800 ||
      !Number.isInteger(maxRequests) || maxRequests < 1 || maxRequests > 64) throw Error('INVALID_OPTIONS');
  const sessionId = randomUUID(), deadlineMs = Date.now() + seconds * 1000;
  const source = await checkedRoot(resolve(v.workspace));
  const state = await checkedFutureDirectory(join(stateDir, 'pi-runs', sessionId));
  if (inside(source, stateDir) || inside(stateDir, source)) throw Error('STATE_OVERLAP');
  await mkdir(state, { recursive: true, mode: 0o700 });
  const budget = new LocalBudget(state);
  const controller = new AbortController();
  const cancel = () => controller.abort();
  let provider;
  try {
    process.on('SIGINT', cancel);
    if (v.provider !== GO) budget.configure(sessionId, { maxRequests, maxConcurrent: 1, deadlineMs });
    provider = makeProvider(v, budget);
    return await runShledy({
      source, state, task: args.at(-1), sessionId, provider, cycle060:v['cycle-060'],intelligence070:v['intelligence-070'],
      model, effort, maxRequests, deadlineMs,
      localSearch: v['no-local-search'] ? false : v['rust-search'] ? 'native' : v['local-search'] ? true : 'auto',
      searchHints: v['search-hints'],
      compactRead: v['no-compact-read'] ? false : undefined,
      compactEdit: v['no-compact-edit'] ? false : undefined,
      dedup: v['no-dedup'] ? false : undefined,
      wideReadCap: v['no-wide-read'] ? false : undefined,
      progressGuidance: v['no-progress-guidance'] ? false : undefined,
      minimalEditAdvice: v['no-minimal-edit'] ? false : undefined,
      allowVerify: Boolean(v['allow-verify']),
      allowExec: Boolean(v['allow-exec']),
      signal: controller.signal, onStep,
    });
  } finally {
    process.off('SIGINT', cancel);
    try { await provider?.dispose(); } finally { budget.close(); }
  }
}

try {
  const result = await main(process.argv.slice(2));
  if (result) {
    console.log(JSON.stringify(result, null, 2));
    if (result.complete === false) process.exitCode = 2;
  }
} catch (e) {
  console.error(/^[A-Za-z0-9_-]{1,100}$/.test(e.message) ? e.message : e.code || 'SHLEDY_PI_ERROR');
  process.exitCode = 1;
}
