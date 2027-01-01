// Shledy 0.9 Alpha — interactive/scriptable thin shell over Shledy Core.
import { randomUUID } from 'node:crypto';
import { stat, unlink, writeFile, mkdir, readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { resolve, dirname, join, isAbsolute } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  VERSION, PRODUCT, EFFORTS, MODES, DEFAULT_MODEL, GO_MODEL, GO_EFFORT,
  DEFAULT_MAX_REQUESTS, DEFAULT_TIMEOUT_SEC, SESSION_ID_RE, EXIT,
} from './constants.mjs';
import { ShellError, toShellError, toErrorEnvelope, errorMessage, isShellError } from './errors.mjs';
import { SessionStore, defaultStateDir, pidAlive } from './session.mjs';
import { createCoreAdapter, inspectCore, resolveCoreRoot } from './core-adapter.mjs';
import {
  providerAvailability, listModels, resolveSelection, normalizeProviderName, goProfileDir,
} from './providers.mjs';
import { createApplyService } from './apply.mjs';
import { aggregateAttempts, ledgerFromSession, emptyLedger } from './usage.mjs';
import { loadScenario, createScenarioProvider } from './mock-provider.mjs';
import * as R from './render.mjs';
import { createLineReader, completerFor } from './line-editor.mjs';

const SRC_DIR = dirname(fileURLToPath(import.meta.url));
const COMMAND_NAMES = Object.freeze([
  'help', 'doctor', 'model', 'effort', 'mode', 'status', 'diff', 'sessions', 'run',
  'resume', 'apply', 'undo', 'exit', 'quit', 'version', 'install', 'uninstall', '?',
]);
const COMMAND_SET = new Set(COMMAND_NAMES);
const USAGE_CODES = new Set([
  'USAGE', 'UNKNOWN_COMMAND', 'UNKNOWN_OPTION', 'MISSING_VALUE', 'UNKNOWN_MODEL', 'UNKNOWN_EFFORT',
  'UNKNOWN_PROVIDER', 'EFFORT_FIXED_FOR_PROVIDER', 'PROVIDER_MODEL_MISMATCH', 'INVALID_OPTIONS',
]);

const VALUE_OPTS = {
  '--add-dir':'addDirs', '--permission':'permission', '--state': 'state', '--core': 'core', '--workspace': 'workspace', '-C': 'workspace',
  '--max-tokens':'maxTokens', '--verify':'verify', '--allow-run':'allowRun', '--skill':'skill', '--extensions':'extensionsFile',
  '--provider': 'provider', '--model': 'model', '--effort': 'effort', '--mode': 'mode',
  '--width': 'width', '--max-requests': 'maxRequests', '--timeout': 'timeout',
  '--auth-profile': 'authProfile', '--offline': 'offline', '--target': 'target', '--task': 'task',
  '--prefix': 'prefix', '--archive': 'archive',
};
const BOOL_OPTS = {
  '--team': 'team',
  '--help': 'help', '-h': 'help', '--version': 'version', '-V': 'version',
  '--color': 'color', '--no-color': 'noColor', '--non-interactive': 'nonInteractive',
  '--json': 'json', '--yes': 'yes', '-y': 'yes', '--stat': 'stat', '--full': 'full',
  '--quiet': 'quiet',
};

function usageError(e) {
  const err = toShellError(e);
  if (USAGE_CODES.has(err.code)) err.exitCode = EXIT.USAGE;
  return err;
}

export function tokenizeLine(line) {
  const out = [];
  let cur = '';
  let quote = null;
  let has = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (quote) {
      if (ch === quote) quote = null;
      else if (quote === '"' && ch === '\\' && i + 1 < line.length && (line[i + 1] === '"' || line[i + 1] === '\\')) cur += line[++i];
      else cur += ch;
    } else if (ch === '"' || ch === "'") {
      quote = ch; has = true;
    } else if (/\s/.test(ch)) {
      if (cur.length || has) { out.push(cur); cur = ''; has = false; }
    } else {
      cur += ch; has = true;
    }
  }
  if (quote) throw new ShellError('USAGE', 'Unterminated quote.', { exitCode: EXIT.USAGE });
  if (cur.length || has) out.push(cur);
  return out;
}

export function parseArgv(argv) {
  const opts = {};
  const positionals = [];
  let dashArgs = null;
  for (let i = 0; i < argv.length; i++) {
    const a = String(argv[i]);
    if (a === '--') { dashArgs = argv.slice(i + 1).map(String); break; }
    if (a.startsWith('-') && a !== '-') {
      let name = a;
      let inline;
      if (a.startsWith('--')) {
        const eq = a.indexOf('=');
        if (eq > 0) { name = a.slice(0, eq); inline = a.slice(eq + 1); }
      }
      if (Object.hasOwn(VALUE_OPTS, name)) {
        let value = inline;
        if (value === undefined) {
          i += 1;
          if (i >= argv.length) throw new ShellError('MISSING_VALUE', `Option ${name} requires a value.`, { exitCode: EXIT.USAGE });
          value = String(argv[i]);
        }
        if (value === '') throw new ShellError('MISSING_VALUE', `Option ${name} requires a value.`, { exitCode: EXIT.USAGE });
        if(name==='--add-dir')(opts.addDirs??=[]).push(value);else opts[VALUE_OPTS[name]] = value;
        continue;
      }
      if (Object.hasOwn(BOOL_OPTS, name)) {
        if (inline !== undefined) throw new ShellError('UNKNOWN_OPTION', `Option ${name} does not take a value.`, { exitCode: EXIT.USAGE });
        opts[BOOL_OPTS[name]] = true;
        continue;
      }
      throw new ShellError('UNKNOWN_OPTION', `Unknown option: ${name}`, { exitCode: EXIT.USAGE });
    }
    positionals.push(a);
  }
  let command = null;
  let args = [];
  let unknownCommand = null;
  if (positionals.length) {
    const raw = positionals[0];
    const lower = raw.toLowerCase();
    if (COMMAND_SET.has(lower)) {
      command = lower === '?' ? 'help' : lower === 'quit' ? 'exit' : lower;
      args = positionals.slice(1);
    } else {
      unknownCommand = raw;
    }
  } else if (dashArgs && dashArgs.length) {
    command = 'run';
  }
  return { opts, command, args, dashArgs: dashArgs ?? [], positionals, unknownCommand, hadDash: dashArgs !== null };
}

const AUTH_STOP_RE = /^(login_required|not_logged_in|reauth_required|auth_required|needs_login|invalid_grant)$/i;

function normalizeStop(stop) {
  const s = String(stop ?? '');
  if (AUTH_STOP_RE.test(s)) return 'CREDENTIAL_NOT_CONFIGURED';
  return s;
}

function classifyStop(stop) {
  const code = normalizeStop(stop);
  if (!code) return 'incomplete';
  if (code === 'NO_PATCH') return 'refused';
  if (/^(BACKEND_|CREDENTIAL_|UNEXPECTED_REQUEST|GO_|subscription_|unconfigured|provider_|HTTP_|.*UNAVAILABLE.*|.*_TIMEOUT$|.*TIMEDOUT.*|ECONN.*|ENOTFOUND|EAI_AGAIN|FETCH_FAILED|NETWORK_|MODEL_MISMATCH|EFFORT_MISMATCH|SCENARIO_)/i.test(code)) return 'failed';
  return 'incomplete';
}

function isFailureStatus(status) {
  return status === 'failed' || status === 'interrupted';
}

function parsePositiveInt(raw, name, min, max) {
  const n = Number(raw);
  if (!Number.isInteger(n) || n < min || n > max) {
    throw new ShellError('USAGE', `${name} must be an integer in ${min}..${max}.`, { exitCode: EXIT.USAGE });
  }
  return n;
}

export class Shell {
  constructor({ input = process.stdin, output = process.stdout, error = process.stderr, env = process.env, cwd = process.cwd(), opts = {}, moduleDir = SRC_DIR } = {}) {
    this.input = input;
    this.output = output;
    this.error = error;
    this.env = env;
    this.cwd = resolve(cwd);
    this.opts = opts;
    this.moduleDir = moduleDir;
    this.json = Boolean(opts.json);
    this.nonInteractive = Boolean(opts.nonInteractive);
    this.interactive = !this.nonInteractive && !this.json && Boolean(input?.isTTY) && Boolean(output?.isTTY);
    this.transcript = false;
    this.lastCancelAt = 0;
    this.reader = null;
    this.busy = false;
    this.abortController = null;
    this.abortCurrent = null;
    this.currentSessionId = null;
    this.adapter = null;
    this.applyService = null;
    this.offlinePath = opts.offline ? resolve(this.cwd, String(opts.offline)) : null;
    this.offlineScenario = null;
    this.scenarioProviders = new Map();
    this.availabilityCache = null;
    this.coreStatusCache = null;
    this.initialized = false;
    // Width / color are cheap to compute now; can be adjusted in init().
    const rawWidth = opts.width !== undefined ? Number(opts.width) : (Number(output?.columns) || Number(env.COLUMNS) || 80);
    this.width = Number.isFinite(rawWidth) ? Math.max(20, Math.min(500, Math.floor(rawWidth))) : 80;
    this.color = opts.color === true ? true : opts.noColor === true ? false
      : Boolean(output?.isTTY) && !env.NO_COLOR && env.TERM !== 'dumb' && !this.json;
    this.maxTokens = opts.maxTokens === undefined ? undefined : parsePositiveInt(opts.maxTokens, '--max-tokens', 1, 100000000);
    this.maxRequests = opts.maxRequests !== undefined ? parsePositiveInt(opts.maxRequests, '--max-requests', 1, 64) : DEFAULT_MAX_REQUESTS;
    this.timeoutSec = opts.timeout !== undefined ? parsePositiveInt(opts.timeout, '--timeout', 1, 1800) : DEFAULT_TIMEOUT_SEC;
  }

  widthOf(stream = this.output) {
    const raw = this.opts.width !== undefined ? Number(this.opts.width) : (Number(stream?.columns) || Number(this.env.COLUMNS) || 80);
    return Number.isFinite(raw) ? Math.max(20, Math.min(500, Math.floor(raw))) : 80;
  }

  async init() {
    if (this.initialized) return;
    const stateOpt = this.opts.state;
    if (stateOpt !== undefined) this.stateDir = resolve(this.cwd, String(stateOpt));
    else this.stateDir = resolve(defaultStateDir(this.env));
    this.authProfile = this.opts.authProfile !== undefined ? String(this.opts.authProfile) : 'default';
    if (!/^[A-Za-z0-9_-]{1,64}$/.test(this.authProfile)) {
      throw new ShellError('USAGE', 'Invalid auth profile name.', { exitCode: EXIT.USAGE });
    }
    this.authDir = this.env.SHLEDY_090_AUTH_DIR ? resolve(this.env.SHLEDY_090_AUTH_DIR) : join(homedir(), '.shledy');
    this.goDir = goProfileDir(this.env);
    this.workspace = resolve(this.cwd, this.opts.workspace !== undefined ? String(this.opts.workspace) : '.');
    this.store = new SessionStore(this.stateDir);
    await this.store.init();
    const loaded = await this.store.loadConfig();
    this.config = loaded.config;
    this.configWarning = loaded.warning ?? null;
    this.forced = null;
    if (this.opts.provider !== undefined || this.opts.model !== undefined || this.opts.effort !== undefined) {
      try {
        this.forced = resolveSelection({ provider: this.opts.provider, model: this.opts.model, effort: this.opts.effort }, this.config);
      } catch (e) { throw usageError(e); }
    }
    this.forcedMode = null;
    if (this.opts.mode !== undefined) {
      const m = String(this.opts.mode).toLowerCase();
      if (!MODES.includes(m)) throw new ShellError('USAGE', `Mode must be one of: ${MODES.join(', ')}.`, { exitCode: EXIT.USAGE });
      this.forcedMode = m;
    }
    if (this.offlinePath) this.getOfflineScenario();
    this.initialized = true;
  }

  // ---------- selection / config helpers ----------

  getSelection() {
    if (this.forced) return { ...this.forced };
    if (!this.config) return { provider: 'chatgpt', model: DEFAULT_MODEL, effort: 'medium' };
    return { provider: this.config.provider, model: this.config.model, effort: this.config.effort };
  }

  getMode() {
    if(this.restrictions?.files==='read')return 'plan';
    return this.forcedMode ?? this.config?.mode ?? 'build';
  }

  getOfflineScenario() {
    if (!this.offlinePath) return null;
    if (!this.offlineScenario) this.offlineScenario = loadScenario(this.offlinePath);
    return this.offlineScenario;
  }

  resetOfflineProvider(sessionId) {
    this.scenarioProviders.delete(sessionId);
  }

  providerOverride() {
    if (!this.offlinePath) return undefined;
    return {
      core092: this.getOfflineScenario().engine === 'core092',
      stream: async (req, signal) => {
        const scenario = this.getOfflineScenario();
        const sid = req?.scope?.sessionId ?? 'default';
        let provider = this.scenarioProviders.get(sid);
        if (!provider) {
          provider = createScenarioProvider(scenario);
          this.scenarioProviders.set(sid, provider);
        }
        return provider.stream(req, signal);
      },
    };
  }

  // Private crash-recovery note: only used when Core has not written pi-session.json yet.
  pendingTaskPath(sessionId) {
    return join(this.stateDir, 'core', 'pi-runs', sessionId, 'shell-pending-task.json');
  }

  async writePendingTask(sessionId, data) {
    const file = this.pendingTaskPath(sessionId);
    await mkdir(dirname(file), { recursive: true, mode: 0o700 });
    await writeFile(file, JSON.stringify({ v: 1, ...data }), { mode: 0o600 });
  }

  async readPendingTask(sessionId) {
    try {
      const raw = await readFile(this.pendingTaskPath(sessionId), 'utf8');
      const j = JSON.parse(raw);
      if (!j || j.v !== 1 || j.sessionId !== sessionId || typeof j.task !== 'string' || !j.task.trim() ||
          typeof j.workspace !== 'string' || !MODES.includes(j.mode)) return null;
      return j;
    } catch { return null; }
  }

  async clearPendingTask(sessionId) {
    try { await unlink(this.pendingTaskPath(sessionId)); } catch { /* ignore */ }
  }

  resolveCoreRootPath() {
    return resolveCoreRoot({ explicit: this.opts.core, env: this.env, cwd: this.cwd, moduleDir: this.moduleDir });
  }

  getAdapter() {
    if (!this.adapter) {
      this.adapter = createCoreAdapter({
        coreRoot: this.resolveCoreRootPath(),
        stateDir: this.stateDir,
        authDir: this.authDir,
        profile: this.authProfile,
        env: this.env,
        providerOverride: this.providerOverride(),
      });
    }
    return this.adapter;
  }

  getApplyService() {
    if (!this.applyService) this.applyService = createApplyService({ store: this.store, core: this.getAdapter() });
    return this.applyService;
  }

  async getCoreStatus(force = false) {
    if (!force && this.coreStatusCache) return this.coreStatusCache;
    const root = this.resolveCoreRootPath();
    const status = await inspectCore({ root });
    this.coreStatusCache = status;
    return status;
  }

  async getAvailability(force = false) {
    if (!force && this.availabilityCache) return this.availabilityCache;
    const core = await this.getCoreStatus(force);
    const problem = core.problems?.[0] ?? (core.found ? 'Core failed to import' : 'Core root not found');
    const availability = await providerAvailability({
      coreOk: Boolean(core.ok),
      coreProblem: String(problem),
      authDir: this.authDir,
      goDir: this.goDir,
      profile: this.authProfile,
      env: this.env,
    });
    this.availabilityCache = availability;
    return availability;
  }

  // ---------- streams ----------

  writeOut(text) {
    if (text === undefined || text === null || text === '') return;
    const s = String(text);
    this.output.write(s.endsWith('\n') ? s : s + '\n');
  }

  wrapBlock(lines) {
    const out = [];
    for (const line of lines) {
      if (line === '') { out.push(''); continue; }
      for (const piece of R.wrapText(line, this.width)) out.push(piece);
    }
    return out.join('\n');
  }

  writeErr(text) {
    if (text === undefined || text === null || text === '') return;
    const s = String(text);
    this.error.write(s.endsWith('\n') ? s : s + '\n');
  }

  emitResult(result) {
    const exitCode = result?.exitCode ?? EXIT.OK;
    if (this.json) {
      let payload;
      if (result?.rawJson) payload = result.data;
      else if (exitCode === 0) payload = { ok: true, ...(result?.data ?? {}) };
      else payload = { ok: false, ...(result?.data ?? {}), error: { code: result?.errorCode ?? 'ERROR', message: result?.errorMessage ?? errorMessage(result?.errorCode ?? 'ERROR') } };
      this.writeOut(JSON.stringify(payload, null, 2));
      return exitCode;
    }
    if (result?.text) this.writeOut(result.text);
    if (exitCode !== 0 && result?.errorText) this.writeErr(result.errorText);
    return exitCode;
  }

  async invoke(fn) {
    try {
      const result = await fn();
      return this.emitResult(result);
    } catch (e) {
      let err = toShellError(e);
      if (USAGE_CODES.has(err.code) && err.exitCode === undefined) err = new ShellError(err.code, err.message, { exitCode: EXIT.USAGE });
      const code = err.exitCode ?? EXIT.ERROR;
      if (this.json) this.writeOut(JSON.stringify(toErrorEnvelope(err), null, 2));
      else this.writeErr(`error: ${err.code}: ${err.message}`);
      return code;
    }
  }

  // ---------- entrypoints ----------

  async run(parsed) {
    await this.init();
    if((this.opts.addDirs||this.opts.permission)&&(!this.interactive||parsed.command||this.env.SHLEDY_MONO!=='1'||!this.color||this.width<42||!['auto','turbo'].includes(this.opts.permission??'auto')))return this.invoke(()=>{throw new ShellError('USAGE','Use interactive Shledy with --permission auto|turbo and optional --add-dir DIR.',{exitCode:EXIT.USAGE})});
    if (this.configWarning && this.interactive) this.writeErr(`warning: ${this.configWarning}`);
    if (!parsed.command) {
      if (parsed.unknownCommand) {
        return this.invoke(() => { throw new ShellError('UNKNOWN_COMMAND', `Unknown command: ${parsed.unknownCommand}. Use help.`, { exitCode: EXIT.USAGE }); });
      }
      if (this.interactive) return this.runInteractive(parsed);
      return this.runScript(parsed);
    }
    if (parsed.opts.help && parsed.command !== 'help') {
      parsed = { ...parsed, command: 'help', args: [parsed.command] };
    }
    return this.invoke(() => this.dispatch(parsed));
  }

  async dispatch(parsed) {
    switch (parsed.command) {
      case 'help': return this.cmdHelp(parsed);
      case 'version': return this.cmdVersion(parsed);
      case 'doctor': return this.cmdDoctor(parsed);
      case 'model': return this.cmdModel(parsed);
      case 'effort': return this.cmdEffort(parsed);
      case 'mode': return this.cmdMode(parsed);
      case 'status': return this.cmdStatus(parsed);
      case 'diff': return this.cmdDiff(parsed);
      case 'sessions': return this.cmdSessions(parsed);
      case 'run': return this.cmdRun(parsed);
      case 'resume': return this.cmdResume(parsed);
      case 'apply': return this.cmdApply(parsed);
      case 'undo': return this.cmdUndo(parsed);
      case 'install': return this.cmdInstall(parsed);
      case 'uninstall': return this.cmdUninstall(parsed);
      case 'exit': return { exit: true, exitCode: EXIT.OK, data: { exited: true } };
      default:
        throw new ShellError('UNKNOWN_COMMAND', 'Unknown command. Use help.', { exitCode: EXIT.USAGE });
    }
  }

  // ---------- interactive & script loops ----------

  sessionIdsForCompletion() {
    // Async-free hint list cached in memory; refreshed opportunistically after commands.
    return this.knownSessionIds ?? [];
  }

  async refreshKnownSessionIds() {
    try {
      const listed = await this.store.list();
      this.knownSessionIds = listed.sessions.map((s) => s.sessionId);
    } catch { /* completion hint only */ }
  }

  makeCompleter() {
    const commands = COMMAND_NAMES.filter((c) => c !== '?' && c !== 'quit');
    return (line, cursor) => completerFor(commands, this.sessionIdsForCompletion())(line, cursor);
  }

  async runInteractive(parsed) {
    if(this.env.SHLEDY_MONO==='1'&&this.color&&this.width>=42)return (await import('./mono.mjs')).interactive(this)
    this.transcript = true;
    await this.refreshKnownSessionIds();
    this.reader = createLineReader({
      input: this.input,
      output: this.output,
      env: this.env,
      completer: this.makeCompleter(),
      historySize: 100,
    });
    const sel = this.getSelection();
    const banner = R.renderBanner({
      version: VERSION,
      workspace: this.workspace,
      mode: this.getMode(),
      model: sel.model,
      effort: sel.effort,
      providerLabel: this.offlinePath ? `${sel.provider} (offline mock)` : sel.provider,
      offline: Boolean(this.offlinePath),
      color: this.color,
      width: this.width,
    });
    this.writeOut(banner);
    this.writeOut(R.wrapText('Type help for commands. Ctrl+C cancels a line or a running task; Ctrl+D or exit leaves.', this.width).join('\n'));
    let code = EXIT.OK;
    try {
      for (;;) {
        const promptText = R.renderPrompt({ mode: this.getMode(), color: this.color });
        const res = await this.reader.readLine(promptText);
        if (res.type === 'eof') break;
        if (res.type === 'cancel') {
          const now = Date.now();
          if (now - this.lastCancelAt < 1500) { code = EXIT.INTERRUPTED; break; }
          this.lastCancelAt = now;
          this.writeOut('(Ctrl+C again within 1.5s to exit)');
          continue;
        }
        this.lastCancelAt = 0;
        const line = String(res.line ?? '');
        const trimmed = line.trim();
        if (!trimmed) continue;
        const exitCode = await this.executeInteractiveLine(trimmed);
        await this.refreshKnownSessionIds();
        if (exitCode === -1) break; // exit command
      }
      return code;
    } finally {
      try { this.reader.close(); } catch { /* ignore */ }
      this.reader = null;
    }
  }

  async executeInteractiveLine(trimmed) {
    const slash = trimmed.startsWith('/');
    const body = slash ? trimmed.slice(1).trim() : trimmed;
    if (!body) return EXIT.OK;
    const firstWord = body.split(/\s+/, 1)[0].toLowerCase();
    const known = COMMAND_SET.has(firstWord);
    if (slash && !known) {
      return this.invoke(() => { throw new ShellError('UNKNOWN_COMMAND', `Unknown command: /${firstWord}. Use help.`, { exitCode: EXIT.USAGE }); });
    }
    if (!known) {
      // Free text = run a new task in the current mode/workspace/selection.
      const task = body;
      const code = await this.invoke(() => this.cmdRun({ ...parseArgv(['run', '--', task]), dashArgs: [task], args: [] }));
      return code;
    }
    let tokens;
    try { tokens = tokenizeLine(body); } catch (e) { return this.invoke(() => { throw e; }); }
    let parsed;
    try { parsed = parseArgv(tokens); } catch (e) { return this.invoke(() => { throw e; }); }
    if (parsed.command === 'exit') return -1;
    return this.invoke(() => this.dispatch(parsed));
  }

  async readAllInput() {
    const pieces = [];
    this.input.setEncoding?.('utf8');
    for await (const chunk of this.input) pieces.push(typeof chunk === 'string' ? chunk : chunk.toString('utf8'));
    return pieces.join('');
  }

  async runScript(parsed) {
    this.transcript = false;
    const raw = await this.readAllInput();
    const lines = raw.replace(/\r\n/g, '\n').replace(/\r/g, '\n').split('\n');
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith('#')) continue;
      let tokens;
      try { tokens = tokenizeLine(trimmed); } catch (e) { return this.invoke(() => { throw e; }); }
      let p;
      try { p = parseArgv(tokens); } catch (e) { return this.invoke(() => { throw e; }); }
      if (!p.command) {
        if (p.unknownCommand) {
          return this.invoke(() => { throw new ShellError('UNKNOWN_COMMAND', `Unknown command: ${p.unknownCommand}. Use help.`, { exitCode: EXIT.USAGE }); });
        }
        continue;
      }
      // Script-level command options fall back to the global parsed options.
      p.opts = { ...parsed.opts, ...p.opts };
      if (p.opts.help && p.command !== 'help') { p = { ...p, command: 'help', args: [p.command] }; }
      const code = await this.invoke(() => this.dispatch(p));
      if (code !== 0) return code;
      if (p.command === 'exit') return EXIT.OK;
    }
    return EXIT.OK;
  }

  // ---------- session resolution helpers ----------

  async latestRecord() {
    const listed = await this.store.list();
    if (!listed.sessions.length) return null;
    return listed.sessions[0];
  }

  async resolveSessionId(explicit) {
    if (explicit) {
      const id = String(explicit);
      if (!SESSION_ID_RE.test(id)) throw new ShellError('SESSION_NOT_FOUND', 'Invalid session id.', { exitCode: EXIT.ERROR });
      return id;
    }
    if (this.currentSessionId) return this.currentSessionId;
    const latest = await this.latestRecord();
    return latest ? latest.sessionId : null;
  }

  async verifyCoreReadable(sessionId, record) {
    let saved;
    try { saved = await this.getAdapter().savedSession(sessionId); }
    catch (e) {
      const err = toShellError(e);
      if (err.code === 'SESSION_CORRUPTED') throw err;
      if (err.code === 'SESSION_NOT_FOUND') {
        const pending = await this.readPendingTask(sessionId);
        if (pending) return false;
        if (record.status === 'failed' || record.status === 'interrupted') return false;
        throw new ShellError('SESSION_CORRUPTED', 'Core session data is missing for this session.', { exitCode: EXIT.ERROR });
      }
      if (err.code === 'CORE_UNAVAILABLE') return false;
      throw err;
    }
    return true;
  }

  async readReconciledRecord(sessionId) {
    const record = await this.store.read(sessionId);
    const rec = this.store.reconcile(record);
    if (rec !== record) {
      try { await this.store.save(rec); } catch { /* display still uses rec */ }
    }
    return rec;
  }

  async makeDoctorReport() {
    const core = await this.getCoreStatus(true);
    const availability = await this.getAvailability(true);
    let stateWritable = false;
    try {
      const probe = join(this.stateDir, `.doctor-${randomUUID()}`);
      await writeFile(probe, 'ok', { mode: 0o600 });
      await unlink(probe);
      stateWritable = true;
    } catch { stateWritable = false; }
    const nodeVersion = process.versions.node;
    const nodeMajor = Number(String(nodeVersion).split('.')[0]);
    const nodeOk = nodeMajor === 24;
    const sel = this.getSelection();
    const report = {
      ok: Boolean(nodeOk && stateWritable && core.ok),
      product: { name: PRODUCT, version: VERSION },
      node: { version: nodeVersion, ok: nodeOk, required: '>=24.0.0 <25' },
      platform: {
        platform: process.platform, arch: process.arch,
        tty: Boolean(this.input?.isTTY && this.output?.isTTY),
        color: this.color, width: this.width,
      },
      state: { dir: this.stateDir, writable: stateWritable },
      core: {
        root: core.root ?? null, found: Boolean(core.found), ok: Boolean(core.ok),
        version: core.version ?? null, problems: Array.isArray(core.problems) ? core.problems : [],
      },
      providers: availability.map((p) => ({ ...p, label: `${p.label} (${p.id})` })),
      authProfile: this.authProfile,
      mode: this.getMode(), provider: sel.provider, model: sel.model, effort: sel.effort,
      workspace: this.workspace,
      offline: Boolean(this.offlinePath),
    };
    return report;
  }

  // ---------- commands ----------

  cmdVersion() {
    return { text: `${PRODUCT} ${VERSION}`, data: { product: PRODUCT, version: VERSION } };
  }

  helpText(topic) {
    const topics = {
      help: ['help [command]', 'Show general help or help for one command.'],
      doctor: ['doctor [--json]', 'Offline health check: Node 24, state directory, Core importability and provider availability (metadata only; never reads key contents and never sends network probes).'],
      model: ['model [selection]', 'Show supported models with real local availability, or switch: gpt-6.2-sol, chatgpt, opencode-go (alias go), deepseek-v4.1-flash.'],
      effort: ['effort [level]', `Show or set effort: ${EFFORTS.join(', ')}. OpenCode Go is fixed to max.`],
      mode: ['mode [plan|review|build]', 'Show or set the mode for new tasks. plan and review are read-only (Core receives writablePaths=[]). build edits an isolated copy; your workspace changes only after an explicit apply.'],
      status: ['status [--json] [sessionId]', 'Show the current or most recent session: mode, model, status, diff summary, apply state and metered usage.'],
      diff: ['diff [--stat] [--full] [--json] [sessionId]', 'Show the pending diff of a build session (from the isolated copy; nothing is written to your workspace).'],
      sessions: ['sessions [--json]', 'List local sessions and any corrupted records (corrupted data is never overwritten).'],
      run: ['run [--mode M] [--workspace DIR] -- TASK', 'Start a new task in an isolated copy of the workspace. Interactive free text does the same.'],
      resume: ['resume [sessionId] [--task TEXT | -- TEXT]', 'Select a session and continue it. Interrupted/incomplete/failed sessions continue automatically; completed ones need a follow-up text. Applied sessions must be undone first.'],
      apply: ['apply [--yes] [--target DIR] [--json] [sessionId]', 'Apply the pending diff after explicit confirmation (interactive prompt or --yes). Revision-checked: competing changes refuse the apply and nothing is written.'],
      undo: ['undo [--json] [sessionId]', 'Safely revert only this session\'s applied edits. Refuses if files changed after apply.'],
      exit: ['exit', 'Leave the interactive shell (also Ctrl+D / EOF).'],
      version: ['version', 'Print the shell version.'],
      install: ['install --prefix DIR [--archive TGZ]', 'Install the built local package archive into an explicit prefix (no PATH changes).'],
      uninstall: ['uninstall --prefix DIR', 'Remove a shledy installation created by install.'],
    };
    const width = this.width;
    const lines = [];
    if (topic && topics[topic.toLowerCase()]) {
      const [usage, desc] = topics[topic.toLowerCase()];
      lines.push(`usage: ${usage}`);
      lines.push(...R.wrapText(desc, width));
      return this.wrapBlock(lines);
    }
    if (topic) {
      lines.push(...R.wrapText(`No help topic '${R.sanitizeText(topic)}'. Type help.`, width));
      return this.wrapBlock(lines);
    }
    const sel = this.getSelection();
    lines.push(`${PRODUCT} ${VERSION} — user shell over Shledy Core`);
    lines.push('Providers (no hidden fallback):');
    for (const m of listModels()) {
      const efforts = m.fixedEffort ? `effort ${m.fixedEffort} (fixed)` : `efforts ${m.efforts.join(', ')}`;
      lines.push(...R.wrapText(`  ${m.provider}: ${m.model} — ${efforts}`, width, { indent: '' }));
    }
    lines.push('Commands:');
    for (const name of ['help', 'doctor', 'model', 'effort', 'mode', 'status', 'diff', 'sessions', 'run', 'resume', 'apply', 'undo', 'exit', 'version', 'install', 'uninstall']) {
      const [usage, desc] = topics[name];
      lines.push(...R.wrapText(`  ${usage}`, width));
      lines.push(...R.wrapText(`      ${desc}`, width));
    }
    lines.push('Modes:');
    lines.push(...R.wrapText('  plan, review — read-only (no edits can be accepted or applied)', width));
    lines.push(...R.wrapText('  build — edits only in an isolated copy; apply is a separate confirmed step', width));
    lines.push('Global options:');
    lines.push(...R.wrapText('  --workspace DIR, --permission auto|turbo, --add-dir DIR (repeatable, interactive), --state DIR, --core DIR, --provider ID, --model NAME, --effort LEVEL, --mode MODE, --auth-profile NAME, --max-requests N, --timeout SEC, --width N, --color, --no-color, --non-interactive, --json', width));
    lines.push(...R.wrapText(`Current: mode=${this.getMode()} provider=${sel.provider} model=${sel.model} effort=${sel.effort} workspace=${this.workspace}`, width));
    lines.push('Exit codes: 0 ok, 1 error/not completed, 2 usage, 130 interrupted.');
    return this.wrapBlock(lines);
  }

  cmdHelp(parsed) {
    const topic = parsed.args?.[0];
    const text = this.helpText(topic);
    return { text, data: { topic: topic ?? null, text } };
  }

  async cmdDoctor() {
    const report = await this.makeDoctorReport();
    const text = R.renderDoctor({ report, color: this.color, width: this.width });
    return { text, data: report, rawJson: true, exitCode: report.ok ? EXIT.OK : EXIT.ERROR };
  }

  async cmdModel(parsed) {
    const arg = (parsed.args ?? []).join(' ').trim();
    const current = this.getSelection();
    if (!arg) {
      const availability = await this.getAvailability();
      const models = listModels();
      const availById = new Map(availability.map((a) => [a.id, a]));
      const lines = [];
      lines.push(...R.wrapText(`current: ${current.provider}/${current.model} (effort: ${current.effort})`, this.width));
      for (const m of models) {
        const av = availById.get(m.provider);
        const status = av ? av.status : 'unknown';
        const efforts = m.fixedEffort ? `effort ${m.fixedEffort} (fixed)` : `efforts ${m.efforts.join(', ')}`;
        lines.push(...R.wrapText(`  ${m.provider}/${m.model} — ${efforts} — ${status}`, this.width));
        if (av?.detail) lines.push(...R.wrapText(`      ${av.detail}`, this.width));
      }
      if (this.offlinePath) lines.push(...R.wrapText('  note: --offline uses a scripted mock provider; it is not a real provider.', this.width));
      lines.push(...R.wrapText('Use: model gpt-6.2-sol | model opencode-go', this.width));
      return {
        text: this.wrapBlock(lines),
        data: {
          current,
          models: models.map((m) => ({ ...m, availability: availById.get(m.provider) ?? null })),
          offline: Boolean(this.offlinePath),
        },
      };
    }
    let selection;
    try {
      if (normalizeProviderName(arg)) {
        selection = resolveSelection({ provider: arg }, current);
      } else {
        const match = listModels().find((m) => m.model === arg);
        if (!match) {
          throw new ShellError('UNKNOWN_MODEL', `Unknown model. Supported: ${listModels().map((m) => `${m.provider}/${m.model}`).join(', ')}`, { exitCode: EXIT.USAGE });
        }
        selection = resolveSelection({ provider: match.provider, model: match.model }, current);
      }
    } catch (e) { throw usageError(e); }
    this.config = { ...this.config, provider: selection.provider, model: selection.model, effort: selection.effort };
    await this.store.saveConfig(this.config);
    this.forced = null;
    const text = this.wrapBlock([`model: ${selection.provider}/${selection.model} · effort: ${selection.effort}`]);
    return { text, data: { current: selection, changed: true } };
  }

  async cmdEffort(parsed) {
    const base = this.getSelection();
    if(!['chatgpt','opencode-go'].includes(base.provider)&&parsed.args?.length)throw new ShellError('UNKNOWN_EFFORT');
    const arg = (parsed.args ?? [])[0]?.toLowerCase();
    if (!arg) {
      const fixed = base.provider === 'opencode-go';
      const text = this.wrapBlock([`effort: ${base.effort} (provider: ${base.provider}${fixed ? ', fixed max' : ''})`]);
      return { text, data: { provider: base.provider, effort: base.effort, fixed, allowed: fixed ? ['max'] : [...EFFORTS] } };
    }
    try {
      if (!EFFORTS.includes(arg)) throw new ShellError('UNKNOWN_EFFORT', `Unknown effort. Supported: ${EFFORTS.join(', ')}`, { exitCode: EXIT.USAGE });
      if (base.provider === 'opencode-go' && arg !== 'max') {
        throw new ShellError('EFFORT_FIXED_FOR_PROVIDER', 'OpenCode Go always uses effort=max. Only ChatGPT allows other effort levels.', { exitCode: EXIT.USAGE });
      }
    } catch (e) { throw usageError(e); }
    this.config = { ...this.config, provider: base.provider, model: base.model, effort: arg };
    await this.store.saveConfig(this.config);
    this.forced = null;
    const text = this.wrapBlock([`effort: ${arg} (provider: ${base.provider})`]);
    return { text, data: { provider: base.provider, model: base.model, effort: arg, changed: true } };
  }

  async cmdMode(parsed) {
    const arg = (parsed.args ?? [])[0]?.toLowerCase();
    if (!arg) {
      const mode = this.getMode();
      const desc = mode === 'build' ? 'build — isolated copy; apply is separate and confirmed' : `${mode} — read-only`;
      return { text: this.wrapBlock([`mode: ${desc}`]), data: { mode } };
    }
    if (!MODES.includes(arg)) throw new ShellError('USAGE', `Mode must be one of: ${MODES.join(', ')}.`, { exitCode: EXIT.USAGE });
    this.config = { ...this.config, mode: arg };
    await this.store.saveConfig(this.config);
    this.forcedMode = null;
    const desc = arg === 'build' ? 'build — isolated copy; apply is separate and confirmed' : `${arg} — read-only`;
    return { text: this.wrapBlock([`mode: ${desc}`]), data: { mode: arg, changed: true } };
  }

  async cmdStatus(parsed) {
    const explicit = parsed.args?.[0];
    const id = await this.resolveSessionId(explicit);
    const sel = this.getSelection();
    if (!id) {
      return {
        text: 'No session selected.',
        data: { session: null, usage: null, mode: this.getMode(), provider: sel.provider, model: sel.model, effort: sel.effort },
      };
    }
    const record = await this.readReconciledRecord(id);
    await this.verifyCoreReadable(id, record);
    const usage = record.usage ?? emptyLedger();
    const text = R.renderStatus({ record, usage, availability: null, color: this.color, width: this.width, now: Date.now() });
    return { text, data: { session: record, usage, current: record.sessionId === this.currentSessionId } };
  }

  async cmdDiff(parsed) {
    const id = await this.resolveSessionId(parsed.args?.[0]);
    if (!id) {
      return { text: 'No session selected.', data: { sessionId: null, changed: false, files: [], insertions: 0, deletions: 0, diff: '' } };
    }
    const record = await this.readReconciledRecord(id);
    if (record.mode !== 'build') {
      return {
        text: 'No changes (read-only mode).',
        data: { sessionId: id, mode: record.mode, changed: false, files: [], insertions: 0, deletions: 0, diff: '' },
      };
    }
    const adapter = this.getAdapter();
    const info = await adapter.readDiff(id);
    const changed = Boolean(info?.changed && info?.diff);
    if (!changed) {
      return { text: 'No changes.', data: { sessionId: id, mode: record.mode, changed: false, files: [], insertions: 0, deletions: 0, diff: '', applied: record.apply?.state ?? 'not-applied' } };
    }
    const data = {
      sessionId: id, mode: record.mode, changed: true,
      files: info.files ?? [], insertions: info.insertions ?? 0, deletions: info.deletions ?? 0,
      diff: info.diff, applied: record.apply?.state ?? 'not-applied',
    };
    if (parsed.opts?.stat) {
      const lines = [`${data.files.length} file(s), +${data.insertions}/-${data.deletions}`];
      for (const f of data.files) lines.push(...R.wrapText(`  ${f}`, this.width));
      return { text: lines.join('\n'), data };
    }
    const head = R.wrapText(`${data.files.length} file(s), +${data.insertions}/-${data.deletions} ${this.mono&&data.applied==='applied'?'(applied)':'(isolated copy; not applied)'}`, this.width).join('\n');
    const body = R.renderDiff(info.diff, { color: this.color, width: this.width, full: Boolean(parsed.opts?.full) });
    return { text: body ? `${head}\n${body}` : head, data };
  }

  async cmdSessions() {
    const listed = await this.store.list();
    const sessions = listed.sessions.map((record) => this.store.reconcile(record));
    const text = R.renderSessions({ sessions, corrupted: listed.corrupted, currentId: this.currentSessionId, color: this.color, width: this.width });
    return { text, data: { sessions, corrupted: listed.corrupted, current: this.currentSessionId } };
  }

  async runCore(child) {
    // child = {kind, sessionId, record, workspace?, task?, nextPrompt?, selection, mode}
    const { kind, sessionId, selection, mode } = child;
    let { record } = child;
    const adapter = this.getAdapter();
    if (this.offlinePath) {
      if (selection.provider !== 'chatgpt') {
        throw new ShellError('PROVIDER_MODEL_MISMATCH', '--offline uses the mock ChatGPT scenario provider; select provider chatgpt.', { exitCode: EXIT.USAGE });
      }
      this.getOfflineScenario();
      this.resetOfflineProvider(sessionId);
    }
    const ac = new AbortController();
    this.busy = true;
    this.abortController = ac;
    const onAbort = () => { try { ac.abort(); } catch { /* ignore */ } };
    this.abortCurrent = onAbort;
    if (this.interactive && this.reader) this.reader.setInterruptHandler(onAbort);
    const procHandlers = [];
    if (!this.interactive) {
      for (const sig of ['SIGINT', 'SIGTERM']) {
        const h = () => onAbort();
        procHandlers.push([sig, h]);
        process.on(sig, h);
      }
    }
    const stepStream = this.interactive ? this.output : this.error;
    const onStep = (ev) => {
      if (this.json || this.opts.quiet) return;
      try {
        if(this.monoStep){this.monoStep(ev);return;}
        const line = R.renderStepLine(ev, { color: this.color, width: this.width });
        if (line) stepStream.write(line + '\n');
      } catch { /* steps are advisory */ }
    };
    record = { ...record, status: 'running', pid: process.pid };
    try { await this.store.save(record); } catch { /* continue */ }
    let result = null;
    let thrown = null;
    try {
      if (kind === 'run') {
        result = await adapter.runTask({
          sessionId, workspace: child.workspace, task: child.task, mode,
          providerId: selection.provider, model: selection.model, effort: selection.effort,
          maxRequests: this.maxRequests, timeoutSec: this.timeoutSec, signal: ac.signal, onStep,
          options:{images:this.turnImages,conversation:this.conversation,interactiveReply:this.mono===true,permissions:this.permissions,maxTokens:this.maxTokens,team:this.opts.team, allowRun:this.opts.allowRun, verify:this.opts.verify, config:this.opts.extensionsFile, skill:this.opts.skill},
        });
      } else {
        result = await adapter.resumeTask({
          sessionId, nextPrompt: child.nextPrompt,
          providerId: selection.provider, model: selection.model, effort: selection.effort,
          maxRequests: this.maxRequests, timeoutSec: this.timeoutSec, signal: ac.signal, onStep,
          options:{interactiveReply:this.mono===true,permissions:this.permissions,maxTokens:this.maxTokens,team:this.opts.team, allowRun:this.opts.allowRun, verify:this.opts.verify, config:this.opts.extensionsFile, skill:this.opts.skill},
        });
      }
    } catch (e) {
      thrown = e;
    } finally {
      for (const [sig, h] of procHandlers) process.off(sig, h);
      this.busy = false;
      this.abortController = null;
      this.abortCurrent = null;
      if (this.interactive && this.reader) this.reader.setInterruptHandler(null);
    }

    // Collect persisted Core state (receipts are cumulative; never sum per-turn ledgers twice).
    let saved = null;
    try { saved = await adapter.savedSession(sessionId); } catch { saved = null; }
    if (saved) await this.clearPendingTask(sessionId);
    let ledger;
    if (saved && Array.isArray(saved.receipts)) ledger = ledgerFromSession(saved);
    else if (result && Array.isArray(result.attempts)) ledger = aggregateAttempts(result.attempts);
    else ledger = record.usage ?? emptyLedger();

    let diffSummary = null;
    let readonlyViolation = false;
    if (mode === 'build') {
      try {
        const d = await adapter.readDiff(sessionId);
        diffSummary = {
          changed: Boolean(d?.changed), files: Array.isArray(d?.files) ? d.files : [],
          insertions: Number.isInteger(d?.insertions) ? d.insertions : 0,
          deletions: Number.isInteger(d?.deletions) ? d.deletions : 0,
        };
      } catch { diffSummary = record.diff ?? null; }
    } else {
      let changed = Boolean(result?.changed);
      try { const d = await adapter.readDiff(sessionId); if (d?.changed) changed = true; } catch { /* no diff */ }
      if (changed) readonlyViolation = true;
      diffSummary = null;
    }
    if (this.offlinePath) this.resetOfflineProvider(sessionId);

    const aborted = ac.signal.aborted || thrown && toShellError(thrown).code === 'ABORTED' || (result && result.stop === 'ABORTED');
    let status;
    let lastStop = null;
    let exitCode = EXIT.OK;
    let outCode = null;
    if (thrown) {
      const se = toShellError(thrown);
      if (se.code === 'ABORTED' || aborted) { status = 'interrupted'; lastStop = 'ABORTED'; exitCode = EXIT.INTERRUPTED; outCode = 'ABORTED'; }
      else { status = 'failed'; lastStop = se.code; exitCode = EXIT.ERROR; outCode = se.code; }
    } else if (readonlyViolation) {
      status = 'failed'; lastStop = 'READONLY_VIOLATION'; exitCode = EXIT.ERROR; outCode = 'READONLY_VIOLATION';
    } else if (aborted) {
      status = 'interrupted'; lastStop = 'ABORTED'; exitCode = EXIT.INTERRUPTED; outCode = 'ABORTED';
    } else if (mode === 'build') {
      if (result?.complete === true) { status = 'complete'; lastStop = null; }
      else { lastStop = normalizeStop(result?.stop ?? 'INCOMPLETE'); status = classifyStop(lastStop); exitCode = EXIT.ERROR; outCode = lastStop; }
    } else {
      const stop = result?.stop ?? null;
      const hasAnswer = typeof result?.answer === 'string' && result.answer.trim().length > 0;
      if (hasAnswer && (stop == null || stop === 'NO_PATCH')) { status = 'complete'; lastStop = null; }
      else { lastStop = normalizeStop(stop ?? 'NO_ANSWER'); status = classifyStop(lastStop); exitCode = EXIT.ERROR; outCode = lastStop; }
    }

    const updated = {
      ...record,
      ...(saved?.engine==='core092' ? {provider:saved.provider==='siwc'?'chatgpt':saved.provider,model:saved.model,effort:saved.effort}:{}),
      status,
      lastStop,
      pid: null,
      diff: diffSummary,
      usage: ledger,
      updatedAt: new Date().toISOString(),
    };
    try { await this.store.save(updated); } catch { /* keep going; report result */ }

    const answer = typeof result?.answer === 'string' ? R.sanitizeText(result.answer.trim()) : '';
    const lines = [];
    if (kind === 'resume') lines.push(`resumed: ${sessionId}`);
    lines.push(`mode: ${mode} · provider: ${selection.provider} · model: ${selection.model} · effort: ${selection.effort}${this.offlinePath ? ' · offline mock' : ''}`);
    if (answer) { lines.push(''); for (const l of R.wrapText(answer, this.width)) lines.push(l); lines.push(''); }
    if (kind === 'resume') lines.push(`status: ${status}${lastStop ? ` (${lastStop})` : ''}`);
    else lines.push(`session: ${sessionId}`);
    if (kind === 'resume') lines.push(`session: ${sessionId}`);
    if (mode === 'build') {
      lines.push(diffSummary && diffSummary.changed
        ? `diff: ${diffSummary.files.length} file(s), +${diffSummary.insertions}/-${diffSummary.deletions} in isolated copy (not applied)`
        : 'diff: no changes');
    } else {
      lines.push('read-only mode: no changes offered');
    }
    if (kind === 'run') lines.push(`status: ${status}${lastStop ? ` (${lastStop})` : ''}`);
    for (const l of R.wrapText(`usage: ${R.formatUsage(ledger, { provider: selection.provider })}`, this.width)) lines.push(l);
    if (status === 'complete') {
      if (mode === 'build' && diffSummary?.changed) lines.push('next: diff · apply (asks confirmation) · status');
      else lines.push('next: status · sessions · resume');
      if(this.mono&&diffSummary?.changed)lines.push('/diff   /quality   /apply   /why');
    }
    const text = this.wrapBlock(lines);
    const data = {
      sessionId, mode, provider: selection.provider, model: selection.model, effort: selection.effort,
      status, complete: status === 'complete',
      stop: result?.stop ?? null, lastStop,
      changed: Boolean(diffSummary?.changed), diff: diffSummary,
      apply: updated.apply ?? null, usage: ledger, answer: result?.answer ?? '',
      ...(result?.engine ? { engine:result.engine, scope:result.scope, intelligence:result.intelligence,project:result.project,workers:result.workers,team:result.team,diagnostic:result.diagnostic,progress:result.progress,route:result.route,audit:result.audit,recovery:result.recovery } : {}),
      verification: result?.verification ?? 'unverified', offline: Boolean(this.offlinePath),
    };
    return {
      text,
      data,
      exitCode,
      errorCode: outCode ?? undefined,
      errorMessage: outCode ? errorMessage(outCode) : undefined,
      errorText: outCode ? `error: ${outCode}: ${errorMessage(outCode)}` : undefined,
    };
  }

  async cmdRun(parsed) {
    const args = parsed.args ?? [];
    let task = '';
    if (parsed.dashArgs && parsed.dashArgs.length) task = parsed.dashArgs.join(' ');
    else if (args.length) task = args.join(' ');
    task = String(task).trim();
    if (!task) throw new ShellError('USAGE', 'Usage: run [--mode M] [--workspace DIR] -- TASK', { exitCode: EXIT.USAGE });
    if (task.length > 32000) throw new ShellError('USAGE', 'Task is too long (max 32000 characters).', { exitCode: EXIT.USAGE });

    const mode = (parsed.opts?.mode ? String(parsed.opts.mode).toLowerCase() : this.getMode());
    if (!MODES.includes(mode)) throw new ShellError('USAGE', `Mode must be one of: ${MODES.join(', ')}.`, { exitCode: EXIT.USAGE });
    const selection = this.getSelection();
    const workspaceOpt = parsed.opts?.workspace ?? this.opts.workspace;
    const workspace = resolve(this.cwd, workspaceOpt !== undefined ? String(workspaceOpt) : '.');
    let st;
    try { st = await stat(workspace); } catch { st = null; }
    if (!st || !st.isDirectory()) throw new ShellError('WORKSPACE_NOT_FOUND', `Workspace directory not found: ${workspace}`, { exitCode: EXIT.ERROR });
    if (this.offlinePath) {
      this.getOfflineScenario();
      if (selection.provider !== 'chatgpt') {
        throw new ShellError('PROVIDER_MODEL_MISMATCH', '--offline uses the mock ChatGPT scenario provider; select provider chatgpt.', { exitCode: EXIT.USAGE });
      }
    }
    const sessionId = randomUUID();
    // Write the private recovery note BEFORE the metadata record so a hard exit at any point is recoverable.
    await this.writePendingTask(sessionId, {
      sessionId, workspace, task, mode, provider: selection.provider, model: selection.model, effort: selection.effort,
      createdAt: new Date().toISOString(),
    });
    const record = await this.store.create({
      sessionId, mode, provider: selection.provider, model: selection.model, effort: selection.effort, workspace,
    });
    this.currentSessionId = sessionId;
    return this.runCore({ kind: 'run', sessionId, record, workspace, task, selection, mode });
  }

  async cmdResume(parsed) {
    const args = parsed.args ?? [];
    let id = null;
    let nextPrompt = null;
    if (args.length) {
      if (!SESSION_ID_RE.test(args[0])) {
        throw new ShellError('USAGE', 'Usage: resume [sessionId] [--task TEXT | -- TEXT]', { exitCode: EXIT.USAGE });
      }
      id = args[0];
      if (args.length > 1) nextPrompt = args.slice(1).join(' ');
    }
    if (parsed.opts?.task !== undefined) nextPrompt = String(parsed.opts.task);
    else if (parsed.dashArgs && parsed.dashArgs.length) nextPrompt = parsed.dashArgs.join(' ');
    if (nextPrompt !== null) {
      nextPrompt = String(nextPrompt).trim();
      if (!nextPrompt) throw new ShellError('USAGE', 'Follow-up text is empty.', { exitCode: EXIT.USAGE });
      if (nextPrompt.length > 32000) throw new ShellError('USAGE', 'Follow-up text is too long (max 32000 characters).', { exitCode: EXIT.USAGE });
    }
    let record;
    if (id) {
      record = await this.readReconciledRecord(id);
    } else {
      const latest = await this.latestRecord();
      if (!latest) throw new ShellError('SESSION_NOT_FOUND', 'No sessions to resume.', { exitCode: EXIT.ERROR });
      record = await this.readReconciledRecord(latest.sessionId);
      id = record.sessionId;
    }
    this.currentSessionId = id;
    if (record.apply?.state === 'applied') {
      throw new ShellError('SESSION_APPLIED', 'This session is applied to the workspace. Undo it or start a new task.', { exitCode: EXIT.ERROR });
    }
    const adapter = this.getAdapter();
    let saved = null;
    let recoverTask = null;
    try { saved = await adapter.savedSession(id); }
    catch (e) {
      const se = toShellError(e);
      if (se.code === 'SESSION_NOT_FOUND') {
        const pending = await this.readPendingTask(id);
        if (pending && pending.sessionId === id) recoverTask = pending;
        else throw new ShellError('SESSION_CORRUPTED', 'Core session data is missing for this session.', { exitCode: EXIT.ERROR });
      } else throw se;
    }
    if (recoverTask) {
      // Hard exit before Core wrote pi-session.json: restart the saved task in a fresh isolated workspace.
      const selection = { provider: record.provider, model: record.model, effort: record.effort };
      if (this.offlinePath) {
        this.getOfflineScenario();
        if (record.provider !== 'chatgpt') {
          throw new ShellError('PROVIDER_MODEL_MISMATCH', '--offline uses the mock ChatGPT scenario provider; this session belongs to opencode-go.', { exitCode: EXIT.USAGE });
        }
      }
      return this.runCore({
        kind: 'run', sessionId: id, record, workspace: recoverTask.workspace,
        task: recoverTask.task, selection, mode: record.mode,
      });
    }
    const savedProvider = !saved.provider || saved.provider==='siwc' ? 'chatgpt' : saved.provider;
    if (savedProvider !== record.provider) {
      throw new ShellError('SESSION_PROVIDER_MISMATCH', 'This session belongs to another provider and cannot be resumed with the selected one.', { exitCode: EXIT.ERROR });
    }
    if (this.offlinePath) {
      this.getOfflineScenario();
      if (record.provider !== 'chatgpt') {
        throw new ShellError('PROVIDER_MODEL_MISMATCH', '--offline uses the mock ChatGPT scenario provider; this session belongs to opencode-go.', { exitCode: EXIT.USAGE });
      }
    }
    const selection = saved.engine==='core092' && this.forced ? this.forced : { provider: record.provider, model: record.model, effort: record.effort };
    const autoContinue = nextPrompt === null && ['interrupted', 'incomplete', 'failed'].includes(record.status);
    if (!autoContinue && nextPrompt === null) {
      const usage = record.usage ?? emptyLedger();
      const text = R.renderStatus({ record, usage, availability: null, color: this.color, width: this.width, now: Date.now() });
      return { text: `${text}\nUse: resume ${id} -- <follow-up text> to continue this session.`, data: { session: record, usage, resumed: false, selected: true } };
    }
    return this.runCore({ kind: 'resume', sessionId: id, record, nextPrompt: nextPrompt ?? undefined, selection, mode: record.mode });
  }

  async cmdApply(parsed) {
    const args = parsed.args ?? [];
    const explicit = args[0];
    const id = await this.resolveSessionId(explicit);
    if (!id) throw new ShellError('NO_SESSION', 'No session selected.', { exitCode: EXIT.ERROR });
    const record = await this.readReconciledRecord(id);
    this.currentSessionId = id;
    if (record.mode !== 'build') throw new ShellError('NO_PATCH', 'This session is read-only and has no patch to apply.', { exitCode: EXIT.ERROR });
    const targetDir = parsed.opts?.target;
    if (targetDir !== undefined && (typeof targetDir !== 'string' || !targetDir.trim())) {
      throw new ShellError('USAGE', '--target requires a directory.', { exitCode: EXIT.USAGE });
    }
    const service = this.getApplyService();
    let inspect;
    try { inspect = await service.inspect(id, { targetDir: targetDir !== undefined ? resolve(this.cwd, String(targetDir)) : undefined }); }
    catch (e) { throw toShellError(e); }
    if (!inspect.changed) throw new ShellError('NO_PATCH', 'This session has no patch to apply.', { exitCode: EXIT.ERROR });
    if (inspect.applied) throw new ShellError('ALREADY_APPLIED', 'The patch from this session is already applied. Run undo first.', { exitCode: EXIT.ERROR });
    let confirmed = Boolean(parsed.opts?.yes);
    if (!confirmed) {
      if (!this.interactive || !this.reader) {
        throw new ShellError('CONFIRMATION_REQUIRED', 'Applying a diff requires explicit confirmation (interactive "y" or --yes).', { exitCode: EXIT.ERROR });
      }
      const fullPrompt = `Apply ${inspect.files.length} file(s) (+${inspect.insertions}/-${inspect.deletions}) to ${inspect.target}? [y/N] `;
      const shortPrompt = `Apply ${inspect.files.length} file(s) (+${inspect.insertions}/-${inspect.deletions})? [y/N] `;
      // Keep the confirmation prompt compact enough for narrow terminals (target is visible in diff/status).
      const tinyPrompt = `Apply ${inspect.files.length} file(s)? [y/N] `;
      const promptText = R.visibleWidth(fullPrompt) <= Math.max(24, this.width - 8) ? fullPrompt
        : R.visibleWidth(shortPrompt) <= Math.max(20, this.width - 4) ? shortPrompt
          : R.visibleWidth(tinyPrompt) <= Math.max(14, this.width - 2) ? tinyPrompt : 'Apply? [y/N] ';
      const res = await this.reader.readLine(promptText);
      if (res.type !== 'line') {
        const msg = 'Apply cancelled.';
        return { text: msg, data: { applied: false, cancelled: true } };
      }
      const answer = String(res.line ?? '').trim().toLowerCase();
      if (answer !== 'y' && answer !== 'yes') {
        const msg = 'Apply cancelled.';
        return { text: msg, data: { applied: false, cancelled: true } };
      }
      confirmed = true;
    }
    const result = await service.apply(id, {
      targetDir: targetDir !== undefined ? resolve(this.cwd, String(targetDir)) : undefined,
      confirmed,
    });
    const lines = [
      `applied: ${result.files.length} file(s), +${result.insertions}/-${result.deletions} to ${result.target}`,
      `journal: ${result.journal}`,
      'undo: run "undo" to revert only these edits (refuses if files changed since apply).',
    ];
    return { text: this.wrapBlock(lines), data: result };
  }

  async cmdUndo(parsed) {
    const args = parsed.args ?? [];
    const id = await this.resolveSessionId(args[0]);
    if (!id) throw new ShellError('NOTHING_TO_UNDO', 'There is no applied change of this session to undo.', { exitCode: EXIT.ERROR });
    const service = this.getApplyService();
    const result = await service.undo(id);
    const lines = [`undone: ${result.files.length} file(s) in ${result.target} (only own edits restored)`];
    if (result.recovered) lines.push('recovered: a pending apply journal was rolled back.');
    return { text: this.wrapBlock(lines), data: result };
  }

  async cmdInstall(parsed) {
    const prefix = parsed.opts?.prefix;
    if (!prefix) throw new ShellError('USAGE', 'Usage: install --prefix DIR [--archive TGZ]', { exitCode: EXIT.USAGE });
    const { installFromArchive } = await import('./install-lib.mjs');
    const archive = parsed.opts?.archive
      ? resolve(this.cwd, String(parsed.opts.archive))
      : join(dirname(this.moduleDir), 'dist', `shledy-${VERSION}.tgz`);
    const result = await installFromArchive({ archive, prefix: resolve(this.cwd, String(prefix)) });
    return {
      text: `installed ${PRODUCT} ${result.version} to ${result.prefix} (${result.files} files, ${result.bytes} bytes)\nrun: ${join(result.prefix, 'bin', process.platform === 'win32' ? 'shledy.cmd' : 'shledy')}`,
      data: result,
    };
  }

  async cmdUninstall(parsed) {
    const prefix = parsed.opts?.prefix;
    if (!prefix) throw new ShellError('USAGE', 'Usage: uninstall --prefix DIR', { exitCode: EXIT.USAGE });
    const { uninstallPrefix } = await import('./install-lib.mjs');
    const result = await uninstallPrefix({ prefix: resolve(this.cwd, String(prefix)) });
    return {
      text: `uninstalled from ${resolve(this.cwd, String(prefix))} (${result.removed.length} entries removed${result.prefixRemoved ? ', prefix removed' : ''})`,
      data: result,
    };
  }
}

export { COMMAND_NAMES, classifyStop };
