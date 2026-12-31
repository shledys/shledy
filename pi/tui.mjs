import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import {
  CombinedAutocompleteProvider,
  Container,
  Editor,
  Key,
  ProcessTerminal,
  Spacer,
  Text,
  TuiMainScreen,
  matchesKey,
} from '@earendil-works/pi-tui';
import { fsMissing, loadJson, writeDurable } from '../dist/src/workspace/files.js';
import { aggregate, MODEL, resumeShledy, runShledy } from './engine.mjs';
import * as applyMod from './apply.mjs';
import { estimateCredits } from './chat.mjs';
import { call, fixture, operations, reply } from './demo.mjs';
import {
  renderDiff,
  renderHeader,
  renderStatusCard,
  renderStep,
  stripAnsi,
} from './ui-format.mjs';

const VALID_EFFORTS = new Set(['low', 'medium', 'high', 'max', 'minimal', 'none']);
const MODEL_RE = /^[A-Za-z0-9_.:-]{1,80}$/;
const SESSION_ID_RE = /^[A-Za-z0-9_-]{1,80}$/;
const SPINNER_FRAMES = ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏'];
const ANSI_TOKEN_RE = /(\x1b(?:\][^\x07\x1b]*(?:\x07|\x1b\\)|_[^\x07\x1b]*(?:\x07|\x1b\\)|\[[0-?]*[ -/]*[@-~]|[@-Z\\-_]))/;

const SLASH_COMMANDS = [
  { name: 'help', description: 'Show available commands' },
  { name: 'status', description: 'Show session, token, cache, and credit card' },
  { name: 'diff', description: 'Show colorized unified diff' },
  { name: 'files', description: 'List modified files and +/- stats' },
  { name: 'verify', description: 'Run workspace verification' },
  { name: 'apply', description: 'Apply session patch (--check for dry-run)' },
  { name: 'undo', description: 'Undo previously applied session patch' },
  { name: 'sessions', description: 'List saved sessions in state directory' },
  { name: 'resume', description: 'Resume a saved session (/resume <id>)' },
  { name: 'model', description: 'Switch active model (<slug>)' },
  { name: 'effort', description: 'Switch reasoning effort (<level>)' },
  { name: 'clear', description: 'Clear conversation view' },
  { name: 'exit', description: 'Exit Shledy TUI' },
  { name: 'quit', description: 'Exit Shledy TUI' },
];

const HELP_TEXT = [
  'Commands:',
  '  /help            Show this help',
  '  /status          Show session, token, cache, and credit status card',
  '  /diff            Show current session unified diff',
  '  /files           List changed files and +/- stats',
  '  /verify          Verify isolated session workspace',
  '  /apply [--check] Apply (or dry-run check) session patch to workspace',
  '  /undo            Undo applied session patch',
  '  /sessions        List saved sessions in state directory',
  '  /resume <id>     Resume a saved session',
  '  /model <slug>    Change active model for subsequent turns',
  '  /effort <level>  Change reasoning effort (low|medium|high|max|minimal|none)',
  '  /clear           Clear conversation output',
  '  /exit | /quit    Exit interactive TUI',
].join('\n');

function createEditorTheme(color) {
  const wrap = (code) => (s) => (color ? `\x1b[${code}m${s}\x1b[0m` : s);
  return {
    borderColor: wrap('36'),
    selectList: {
      selectedPrefix: wrap('1;36'),
      selectedText: wrap('1;37'),
      description: wrap('2'),
      scrollInfo: wrap('2'),
      noMatch: wrap('33'),
    },
  };
}

function truncateAnsi(str, maxVisible, color) {
  if (stripAnsi(str).length <= maxVisible) return str;
  const keep = Math.max(1, maxVisible - 1);
  const parts = String(str).split(ANSI_TOKEN_RE);
  let out = '';
  let count = 0;
  for (let i = 0; i < parts.length; i++) {
    const part = parts[i];
    if (!part) continue;
    if (i % 2 === 1) {
      out += part;
      continue;
    }
    const remaining = keep - count;
    if (remaining <= 0) break;
    if (part.length <= remaining) {
      out += part;
      count += part.length;
    } else {
      out += part.slice(0, remaining);
      count += remaining;
      break;
    }
  }
  return out + '…' + (color ? '\x1b[0m' : '');
}

async function listSavedSessions(stateDir, limit = 15) {
  const runsDir = join(stateDir, 'pi-runs');
  let entries;
  try {
    entries = await readdir(runsDir, { withFileTypes: true });
  } catch (e) {
    if (fsMissing(e)) return [];
    throw e;
  }
  const sessions = [];
  for (const entry of entries) {
    if (!entry.isDirectory() || !SESSION_ID_RE.test(entry.name)) continue;
    try {
      const saved = await loadJson(join(runsDir, entry.name, 'pi-session.json'));
      if (!saved || saved.v !== 1) continue;
      const turnsCount = typeof saved.turns === 'number' && Number.isFinite(saved.turns)
        ? saved.turns
        : (Array.isArray(saved.receipts) ? saved.receipts.length : 0);
      sessions.push({
        sessionId: entry.name,
        model: saved.model ?? 'n/a',
        turns: turnsCount,
        complete: Boolean(saved.complete),
        stop: saved.stop ?? null,
        changed: Boolean(saved.changed),
        updatedAt: typeof saved.updatedAt === 'string' ? saved.updatedAt : '',
      });
    } catch {
      // Skip unreadable or incomplete session directories.
    }
  }
  sessions.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  return sessions.slice(0, limit);
}

export function buildFooterText({
  model = 'unknown',
  effort = 'medium',
  busy = false,
  lastResult = null,
  diffStats = null,
  verification = 'unverified',
  color = false,
  columns = 120,
  spinnerFrame = '',
  elapsedMs = 0,
} = {}) {
  const c = (code, s) => (color ? `\x1b[${code}m${s}\x1b[0m` : s);
  const sep = c('2', ' │ ');
  const maxWidth = Math.max(40, (Number.isFinite(columns) ? Math.floor(columns) : 120) - 1);

  let stateLabel;
  if (busy) {
    const glyph = spinnerFrame || '●';
    const showSec = Boolean(spinnerFrame) || (typeof elapsedMs === 'number' && elapsedMs > 0);
    const secStr = showSec ? ` ${(Math.max(0, Number(elapsedMs) || 0) / 1000).toFixed(1)}s` : '';
    stateLabel = c('33', `${glyph} running${secStr}`);
  } else {
    stateLabel = c('32', '● ready');
  }

  const tokens = lastResult?.tokens ?? null;
  const credits = estimateCredits(tokens);
  const cacheStr = tokens?.cachePercent !== null && tokens?.cachePercent !== undefined
    ? `${Number(tokens.cachePercent).toFixed(1)}%`
    : 'n/a';
  const credStr = credits === null ? 'n/a' : credits.toFixed(6);
  const patchStr = diffStats?.changed
    ? `${diffStats.files.length}F +${diffStats.insertions}/-${diffStats.deletions}`
    : 'clean';

  const full = [
    stateLabel,
    `${c('2', 'model:')} ${c('36', model)}`,
    `${c('2', 'effort:')} ${c('33', effort)}`,
    `${c('2', 'cache:')} ${c('32', cacheStr)}`,
    `${c('2', 'credits:')} ${c('33', credStr)}`,
    `${c('2', 'patch:')} ${patchStr}`,
    `${c('2', 'verify:')} ${verification}`,
    c('2', 'Ctrl+C cancel/exit · /help'),
  ].join(sep);

  if (stripAnsi(full).length <= maxWidth) {
    return full;
  }

  const medium = [
    stateLabel,
    `${c('2', 'model:')} ${c('36', model)}`,
    `${c('2', 'eff:')} ${c('33', effort)}`,
    `${c('2', 'cache:')} ${c('32', cacheStr)}`,
    `${c('2', 'cr:')} ${c('33', credStr)}`,
    `${c('2', 'patch:')} ${patchStr}`,
    `${c('2', 'v:')} ${verification}`,
  ].join(sep);

  if (stripAnsi(medium).length <= maxWidth) {
    return medium;
  }

  const compact = [
    stateLabel,
    c('36', model),
    `${c('2', 'cache:')} ${c('32', cacheStr)}`,
    `${c('2', 'cr:')} ${c('33', credStr)}`,
    `${c('2', 'patch:')} ${patchStr}`,
  ].join(sep);

  if (stripAnsi(compact).length <= maxWidth) {
    return compact;
  }

  return truncateAnsi(compact, maxWidth, color);
}

export async function launchTui({
  source,
  stateDir,
  provider,
  model = MODEL,
  effort = 'medium',
  allowVerify = false,
  allowExec = false,
  demoVerifier,
  resumeSessionId,
  maxRequestsPerTurn = 9,
  timeoutSec = 180,
  terminal,
  modeLabel = 'ChatGPT SIWC',
} = {}) {
  const color = !(process.env.NO_COLOR !== undefined && process.env.NO_COLOR !== '');
  let sessionId = resumeSessionId || randomUUID();
  let state = join(stateDir, 'pi-runs', sessionId);
  const workspaceName = source ? basename(resolve(source)) : 'workspace';

  let activeModel = model;
  let activeEffort = effort;
  let hasSessionOnDisk = Boolean(resumeSessionId);
  let turns = 0;
  let lastResult = null;
  let diffStats = { changed: false, files: [], insertions: 0, deletions: 0, diff: '' };
  let verification = 'unverified';
  let modelOrEffortDirty = false;
  let busy = false;
  let activeAbort = null;
  let exiting = false;
  let spinnerTimer = null;
  let spinnerIdx = 0;
  let turnStartedAt = 0;

  const term = terminal ?? new ProcessTerminal();
  const tui = new TuiMainScreen(term);

  const headerText = new Text('', 0, 0);
  const logContainer = new Container();
  const footerText = new Text('', 0, 0);
  const editor = new Editor(tui, createEditorTheme(color), { paddingX: 1, autocompleteMaxVisible: 6 });
  editor.setAutocompleteProvider(
    new CombinedAutocompleteProvider(SLASH_COMMANDS, source ? resolve(source) : process.cwd()),
  );

  tui.addChild(headerText);
  tui.addChild(new Spacer(1));
  tui.addChild(logContainer);
  tui.addChild(new Spacer(1));
  tui.addChild(footerText);
  tui.addChild(editor);
  tui.setFocus(editor);

  const refreshHeader = () => {
    headerText.setText(renderHeader({
      model: activeModel,
      effort: activeEffort,
      modeLabel,
      workspaceName,
      sessionId,
      color,
    }));
  };

  const refreshFooter = () => {
    footerText.setText(buildFooterText({
      model: activeModel,
      effort: activeEffort,
      busy,
      lastResult,
      diffStats,
      verification,
      color,
      columns: term.columns,
      spinnerFrame: busy ? SPINNER_FRAMES[spinnerIdx] : '',
      elapsedMs: busy && turnStartedAt ? Date.now() - turnStartedAt : 0,
    }));
  };

  const renderNowSafe = () => {
    if (!exiting) {
      tui.renderNow();
    }
  };

  const stopSpinner = () => {
    if (spinnerTimer) {
      clearInterval(spinnerTimer);
      spinnerTimer = null;
    }
  };

  const startSpinner = () => {
    stopSpinner();
    turnStartedAt = Date.now();
    spinnerIdx = 0;
    spinnerTimer = setInterval(() => {
      if (exiting || !busy) {
        stopSpinner();
        return;
      }
      spinnerIdx = (spinnerIdx + 1) % SPINNER_FRAMES.length;
      refreshFooter();
      renderNowSafe();
    }, 120);
    spinnerTimer.unref?.();
  };

  const appendLog = (text) => {
    if (text === undefined || text === null || text === '') return;
    logContainer.addChild(new Text(String(text), 1, 0));
    renderNowSafe();
  };

  const refreshDiffStats = async () => {
    if (!hasSessionOnDisk) return diffStats;
    try {
      diffStats = await applyMod.readSessionDiff(stateDir, sessionId);
    } catch {
      // Session may not have a patch yet; keep previous stats.
    }
    return diffStats;
  };

  refreshHeader();
  refreshFooter();

  let resolveExit;
  const exitPromise = new Promise((r) => { resolveExit = r; });

  const requestExit = () => {
    stopSpinner();
    if (exiting) return;
    exiting = true;
    resolveExit();
  };

  const handleSlashCommand = async (line) => {
    const parts = line.split(/\s+/);
    const cmd = parts[0].toLowerCase();

    if (cmd === '/exit' || cmd === '/quit') {
      appendLog('Bye.');
      requestExit();
      return;
    }

    if (cmd === '/help') {
      appendLog(HELP_TEXT);
      return;
    }

    if (cmd === '/clear') {
      logContainer.clear();
      renderNowSafe();
      return;
    }

    if (cmd === '/status') {
      await refreshDiffStats();
      const t = lastResult?.tokens ?? null;
      const credits = estimateCredits(t);
      appendLog(renderStatusCard({
        sessionId,
        model: activeModel,
        effort: activeEffort,
        attempts: lastResult?.attempts?.length ?? 0,
        tokens: t,
        credits,
        cachePercent: t?.cachePercent ?? null,
        changed: Boolean(diffStats.changed || lastResult?.changed),
        filesCount: diffStats.files?.length ?? 0,
        insertions: diffStats.insertions ?? 0,
        deletions: diffStats.deletions ?? 0,
        verification,
        color,
      }));
      return;
    }

    if (cmd === '/diff') {
      if (!hasSessionOnDisk) {
        appendLog('No changes yet.');
        return;
      }
      try {
        const info = await applyMod.readSessionDiff(stateDir, sessionId);
        diffStats = info;
        refreshFooter();
        if (!info.changed) {
          appendLog('No changes yet.');
        } else {
          appendLog(`files (${info.files.length}): ${info.files.join(', ')} (+${info.insertions}/-${info.deletions})`);
          appendLog(renderDiff(info.diff, { color }));
        }
      } catch (err) {
        appendLog(`[error] ${err?.message ?? err}`);
      }
      return;
    }

    if (cmd === '/files') {
      if (!hasSessionOnDisk) {
        appendLog('No changed files yet.');
        return;
      }
      try {
        const info = await applyMod.readSessionDiff(stateDir, sessionId);
        diffStats = info;
        refreshFooter();
        if (!info.changed || !info.files.length) {
          appendLog('No changed files yet.');
        } else {
          const listing = info.files.map((f) => `  • ${f}`).join('\n');
          appendLog(`Changed files (${info.files.length}, +${info.insertions}/-${info.deletions}):\n${listing}`);
        }
      } catch (err) {
        appendLog(`[error] ${err?.message ?? err}`);
      }
      return;
    }

    if (cmd === '/verify') {
      if (!hasSessionOnDisk) {
        appendLog('[error] No active session yet.');
        return;
      }
      if (typeof applyMod.verifySessionWorkspace !== 'function') {
        appendLog('[info] /verify is not available in this build of apply.mjs.');
        return;
      }
      try {
        const res = await applyMod.verifySessionWorkspace(stateDir, sessionId, { demoVerifier });
        verification = res?.verificationLevel && res.verificationLevel !== 'unverified'
          ? res.verificationLevel
          : (res?.status === 'ok' || res?.status === 'passed' || res?.passed === true ? 'passed' : (res?.status ?? 'failed'));
        refreshFooter();
        const detail = res?.summary ?? (res?.output ? String(res.output).trim().split(/\r?\n/)[0] : '');
        appendLog(`Verification: ${verification}${detail ? ` — ${detail}` : ''}`);
      } catch (err) {
        appendLog(`[error] ${err?.message ?? err}`);
      }
      return;
    }

    if (cmd === '/apply') {
      if (!hasSessionOnDisk) {
        appendLog('[error] No active session yet.');
        return;
      }
      const checkOnly = parts.includes('--check');
      const badFlags = parts.slice(1).filter((p) => p !== '--check');
      if (badFlags.length) {
        appendLog('[error] Usage: /apply [--check]');
        return;
      }
      try {
        const res = await applyMod.applySessionPatch(stateDir, sessionId, { checkOnly });
        const verb = res.checkOnly ? 'Check OK' : 'Applied';
        appendLog(`${verb} (${res.mode}) to ${res.target}: ${res.files.length} file(s) (+${res.insertions}/-${res.deletions})`);
      } catch (err) {
        appendLog(`[error] ${err?.message ?? err}`);
      }
      return;
    }

    if (cmd === '/undo') {
      if (!hasSessionOnDisk) {
        appendLog('[error] No active session yet.');
        return;
      }
      if (typeof applyMod.undoSessionPatch !== 'function') {
        appendLog('[info] /undo is not available in this build of apply.mjs.');
        return;
      }
      const checkOnly = parts.includes('--check');
      const badFlags = parts.slice(1).filter((p) => p !== '--check');
      if (badFlags.length) {
        appendLog('[error] Usage: /undo [--check]');
        return;
      }
      try {
        const res = await applyMod.undoSessionPatch(stateDir, sessionId, { checkOnly });
        const verb = res?.checkOnly ? 'Undo check OK' : 'Undone';
        appendLog(`${verb} (${res?.mode ?? 'patch'}): ${res?.files?.length ?? 0} file(s) restored.`);
      } catch (err) {
        appendLog(`[error] ${err?.message ?? err}`);
      }
      return;
    }

    if (cmd === '/sessions') {
      try {
        const recent = await listSavedSessions(stateDir, 15);
        if (!recent.length) {
          appendLog('No saved sessions.');
        } else {
          const lines = [`Saved sessions (${recent.length}):`];
          for (const s of recent) {
            const mark = s.sessionId === sessionId ? '*' : ' ';
            const status = s.complete ? 'complete' : (s.stop ? `stop:${s.stop}` : 'open');
            const chg = s.changed ? 'changed' : 'clean';
            lines.push(
              `${mark} ${s.sessionId} | ${s.model} | turns=${s.turns} | ${status} | ${chg} | ${s.updatedAt || 'n/a'}`,
            );
          }
          appendLog(lines.join('\n'));
        }
      } catch (err) {
        appendLog(`[error] ${err?.message ?? err}`);
      }
      return;
    }

    if (cmd === '/resume') {
      const targetId = parts[1];
      if (!targetId || parts.length !== 2 || !SESSION_ID_RE.test(targetId)) {
        appendLog('[error] Invalid session ID. Usage: /resume <id>');
        return;
      }
      const nextState = join(stateDir, 'pi-runs', targetId);
      const sessionFile = join(nextState, 'pi-session.json');
      let saved;
      try {
        saved = await loadJson(sessionFile);
      } catch {
        appendLog(`[error] Session not found: ${targetId}`);
        return;
      }
      if (saved === null || saved === undefined) {
        appendLog(`[error] Session not found: ${targetId}`);
        return;
      }
      if (saved.v !== 1) {
        appendLog(`[error] Invalid session metadata: ${targetId}`);
        return;
      }

      if ((saved.provider ?? 'siwc') !== (provider.kind ?? 'siwc')) {
        appendLog('[error] SESSION_PROVIDER_MISMATCH');
        return;
      }
      sessionId = targetId;
      state = nextState;
      hasSessionOnDisk = true;
      if (typeof saved.model === 'string' && MODEL_RE.test(saved.model)) {
        activeModel = saved.model;
      }
      if (typeof saved.effort === 'string' && VALID_EFFORTS.has(saved.effort)) {
        activeEffort = saved.effort;
      }
      modelOrEffortDirty = false;
      const savedReceipts = Array.isArray(saved.receipts) ? saved.receipts : [];
      const savedTurns = typeof saved.turns === 'number' && Number.isFinite(saved.turns)
        ? saved.turns
        : savedReceipts.length;
      lastResult = {
        sessionId,
        model: activeModel,
        effort: activeEffort,
        complete: Boolean(saved.complete),
        stop: saved.stop ?? null,
        answer: saved.answer ?? '',
        changed: Boolean(saved.changed),
        patch: saved.patch ?? null,
        attempts: savedReceipts,
        tokens: aggregate(savedReceipts),
      };
      verification = saved.verification ?? 'unverified';
      diffStats = { changed: false, files: [], insertions: 0, deletions: 0, diff: '' };
      await refreshDiffStats();
      refreshHeader();
      refreshFooter();
      appendLog(`Resumed session ${sessionId} (model: ${activeModel}, effort: ${activeEffort}, turns: ${savedTurns})`);
      if (saved.review?.note) appendLog('[review] ' + saved.review.note);
      return;
    }

    if (cmd === '/model') {
      const next = parts[1];
      if (!next || parts.length !== 2 || !MODEL_RE.test(next) ||
            (provider.kind === 'opencode-go' && next !== model)) {
        appendLog('[error] Invalid model slug.');
      } else {
        activeModel = next;
        modelOrEffortDirty = true;
        refreshHeader();
        refreshFooter();
        appendLog(`Model set to ${activeModel}`);
      }
      return;
    }

    if (cmd === '/effort') {
      const next = parts[1];
      if (!next || parts.length !== 2 || !VALID_EFFORTS.has(next) ||
            (provider.kind === 'opencode-go' && next !== effort)) {
        appendLog('[error] Invalid effort level (low|medium|high|max|minimal|none).');
      } else {
        activeEffort = next;
        modelOrEffortDirty = true;
        refreshHeader();
        refreshFooter();
        appendLog(`Effort set to ${activeEffort}`);
      }
      return;
    }

    appendLog(`[error] Unknown command: ${cmd} (use /help)`);
  };

  const runTurn = async (promptText) => {
    const promptPrefix = color ? `\x1b[1;36m›\x1b[0m ${promptText}` : `> ${promptText}`;
    appendLog(promptPrefix);

    busy = true;
    activeAbort = new AbortController();
    startSpinner();
    refreshFooter();
    renderNowSafe();

    const onStep = (e) => {
      appendLog(`  ${renderStep(e, { color })}`);
    };

    try {
      const deadlineMs = Date.now() + timeoutSec * 1000;
      let result;
      if (!hasSessionOnDisk) {
        await mkdir(state, { recursive: true, mode: 0o700 });
        result = await runShledy({
          source,
          state,
          task: promptText,
          sessionId,
          provider,
          model: activeModel,
          effort: activeEffort,
          maxRequests: maxRequestsPerTurn,
          deadlineMs,
          allowVerify,
          allowExec,
          demoVerifier,
          signal: activeAbort.signal,
          onStep,
        });
        hasSessionOnDisk = true;
      } else {
        if (modelOrEffortDirty) {
          const sessionFile = join(state, 'pi-session.json');
          const saved = await loadJson(sessionFile).catch(() => null);
          if (saved && saved.v === 1) {
            saved.model = activeModel;
            saved.effort = activeEffort;
            await writeDurable(sessionFile, JSON.stringify(saved));
          }
          modelOrEffortDirty = false;
        }
        result = await resumeShledy({
          state,
          provider,
          model: activeModel,
          effort: activeEffort,
          maxRequests: maxRequestsPerTurn,
          deadlineMs,
          nextPrompt: promptText,
          demoVerifier,
          signal: activeAbort.signal,
          onStep,
        });
      }

      turns++;
      lastResult = result;
      verification = result.verification ?? verification;
      await refreshDiffStats();
      if (result.answer) appendLog(result.answer);
      if (result.review) appendLog('[review] ' + result.review.note);
      if (!result.complete && result.stop) appendLog(`[stopped] ${result.stop}`);
    } catch (err) {
      appendLog(`[error] ${err?.message ?? err}`);
    } finally {
      stopSpinner();
      busy = false;
      turnStartedAt = 0;
      activeAbort = null;
      refreshFooter();
      renderNowSafe();
    }
  };

  let commandQueue = Promise.resolve();
  const enqueue = (fn) => {
    commandQueue = commandQueue.then(fn, fn);
    return commandQueue;
  };

  editor.onSubmit = (rawText) => {
    const line = String(rawText ?? '').trim();
    if (!line || exiting) return;
    editor.addToHistory(line);
    enqueue(async () => {
      if (exiting) return;
      if (line.startsWith('/')) {
        await handleSlashCommand(line);
      } else {
        await runTurn(line);
      }
    });
  };

  const removeInputListener = tui.addInputListener((data) => {
    if (data === '\x03' || matchesKey(data, Key.ctrl('c'))) {
      if (busy && activeAbort) {
        activeAbort.abort();
        appendLog('[info] Cancelling active turn...');
      } else {
        requestExit();
      }
      return { consume: true };
    }
    return undefined;
  });

  const onSigInt = () => {
    if (busy && activeAbort) {
      activeAbort.abort();
      appendLog('[info] Cancelling active turn...');
    } else {
      requestExit();
    }
  };

  if (!terminal) {
    process.on('SIGINT', onSigInt);
  }

  tui.start();
  tui.renderNow();

  try {
    await exitPromise;
    await commandQueue;
  } finally {
    stopSpinner();
    removeInputListener();
    if (!terminal) {
      process.off('SIGINT', onSigInt);
    }
    tui.stop();
  }

  return { sessionId, state, turns, lastResult };
}

function createDemoProvider() {
  const turns = [
    [call('read', { path: 'price.js', also: ['status.js'] }, 'demo_read')],
    [call('edit', { operations }, 'demo_edit')],
    [reply('Fixed price.js (price = 2) and status.js (active = true) in the isolated copy.')],
    [reply('Confirmed: price is now 2 in price.js and active is true in status.js.')],
  ];
  let idx = 0;
  return {
    async stream() {
      const i = idx++;
      const out = i < turns.length
        ? structuredClone(turns[i])
        : [reply('Offline demo session already completed its scripted turns.')];
      return {
        status: 'completed',
        responseId: `resp_tui_demo_${i}`,
        output: out,
        usage: {
          input_tokens: 1200 + i * 250,
          output_tokens: 110,
          input_tokens_details: { cached_tokens: i === 0 ? 0 : 950 },
          output_tokens_details: { reasoning_tokens: 35 },
        },
      };
    },
  };
}

export async function demoTui({
  terminal,
  input = process.stdin,
  output = process.stdout,
} = {}) {
  const root = await mkdtemp(join(tmpdir(), 'shledy-tui-demo-'));
  const source = join(root, 'workspace');
  const stateDir = join(root, 'state');
  await mkdir(source, { recursive: true });
  await mkdir(stateDir, { recursive: true });
  for (const [name, line] of Object.entries(fixture)) {
    await writeFile(join(source, name), line + '\n', 'utf8');
  }

  const provider = createDemoProvider();
  const isTty = Boolean(terminal) || (Boolean(input?.isTTY) && Boolean(output?.isTTY));

  try {
    if (isTty) {
      const res = await launchTui({
        source,
        stateDir,
        provider,
        terminal,
        modeLabel: 'Offline Demo',
      });
      return { ...res, offline: true, preview: false };
    }

    const color = !(process.env.NO_COLOR !== undefined && process.env.NO_COLOR !== '');
    const sessionId = randomUUID();
    const state = join(stateDir, 'pi-runs', sessionId);
    await mkdir(state, { recursive: true, mode: 0o700 });

    const steps = [];
    const result = await runShledy({
      source,
      state,
      task: 'Fix price to 2 and active to true in both files.',
      sessionId,
      provider,
      model: MODEL,
      effort: 'medium',
      onStep: (e) => steps.push(e),
    });

    const diffInfo = await applyMod.readSessionDiff(stateDir, sessionId);
    const credits = estimateCredits(result.tokens);
    const lines = [
      renderHeader({
        model: MODEL,
        effort: 'medium',
        modeLabel: 'Offline Demo',
        workspaceName: basename(source),
        sessionId,
        color,
      }),
      '',
      ...steps.map((s) => renderStep(s, { color })),
      '',
      result.answer,
      '',
      renderDiff(diffInfo.diff, { color }),
      '',
      renderStatusCard({
        sessionId,
        model: MODEL,
        effort: 'medium',
        attempts: result.attempts.length,
        tokens: result.tokens,
        credits,
        cachePercent: result.tokens?.cachePercent ?? null,
        changed: result.changed,
        filesCount: diffInfo.files.length,
        insertions: diffInfo.insertions,
        deletions: diffInfo.deletions,
        verification: result.verification,
        color,
      }),
      '',
    ];
    output.write(lines.join('\n'));
    return { sessionId, state, turns: 1, lastResult: result, offline: true, preview: true };
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}
