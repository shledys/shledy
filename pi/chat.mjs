import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline/promises';
import { fsMissing, loadJson, writeDurable } from '../dist/src/workspace/files.js';
import { aggregate, MODEL, resumeShledy, runShledy } from './engine.mjs';
import { applySessionPatch, readSessionDiff, undoSessionPatch, verifySessionWorkspace } from './apply.mjs';
import { call, fixture, operations, reply } from './demo.mjs';

const VALID_EFFORTS = new Set(['low', 'medium', 'high', 'max', 'minimal', 'none']);
const MODEL_RE = /^[A-Za-z0-9_.:-]{1,80}$/;
const SESSION_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;

function makePainter(enabled) {
  return {
    bold: (s) => (enabled ? `\x1b[1m${s}\x1b[0m` : s),
    dim: (s) => (enabled ? `\x1b[2m${s}\x1b[0m` : s),
    red: (s) => (enabled ? `\x1b[31m${s}\x1b[0m` : s),
    green: (s) => (enabled ? `\x1b[32m${s}\x1b[0m` : s),
    yellow: (s) => (enabled ? `\x1b[33m${s}\x1b[0m` : s),
    magenta: (s) => (enabled ? `\x1b[35m${s}\x1b[0m` : s),
    cyan: (s) => (enabled ? `\x1b[36m${s}\x1b[0m` : s),
  };
}

function colorizeDiff(diff, paint) {
  return diff
    .trimEnd()
    .split('\n')
    .map((line) => {
      if (line.startsWith('@@')) return paint.magenta(line);
      if (line.startsWith('diff --git ') || line.startsWith('--- ') || line.startsWith('+++ ')) {
        return paint.cyan(line);
      }
      if (line.startsWith('+')) return paint.green(line);
      if (line.startsWith('-')) return paint.red(line);
      return line;
    })
    .join('\n');
}

async function listRecentSessions(stateDir, limit = 10) {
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
      sessions.push({
        sessionId: saved.sessionId ?? entry.name,
        updatedAt: typeof saved.updatedAt === 'string' ? saved.updatedAt : '',
        model: saved.model ?? 'n/a',
        complete: Boolean(saved.complete),
        changed: Boolean(saved.changed),
        task: typeof saved.task === 'string' ? saved.task : '',
      });
    } catch {
      // Skip unreadable or incomplete session directories.
    }
  }
  sessions.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  return sessions.slice(0, limit);
}

export function estimateCredits(tokens) {
  if (!tokens ||
      typeof tokens.uncached !== 'number' || !Number.isFinite(tokens.uncached) ||
      typeof tokens.cached !== 'number' || !Number.isFinite(tokens.cached) ||
      typeof tokens.output !== 'number' || !Number.isFinite(tokens.output)) {
    return null;
  }
  return (20 * tokens.uncached + tokens.cached + 100 * tokens.output) / 400000;
}

function formatStatus({ sessionId, model, effort, lastResult, paint }) {
  const attempts = lastResult?.attempts?.length ?? 0;
  const t = lastResult?.tokens ?? null;
  const credits = estimateCredits(t);
  const changed = Boolean(lastResult?.changed);
  const tokStr = t && t.total !== null
    ? `total=${t.total} cached=${t.cached} uncached=${t.uncached} output=${t.output} cache=${t.cachePercent ?? 0}%`
    : 'n/a';
  const credStr = credits === null ? 'n/a' : credits.toFixed(6);
  const changedStr = changed ? paint.green('true') : 'false';
  return [
    `session: ${paint.cyan(sessionId)}`,
    `model: ${model} | effort: ${effort} | attempts: ${attempts} | changed: ${changedStr}`,
    `tokens: ${tokStr}`,
    `credits: ${credStr}`,
  ].join('\n');
}

const HELP_TEXT = [
  'Commands:',
  '  /help            Show this help',
  '  /status          Show session, token, and credit status',
  '  /files           Show changed files and +/- line stats',
  '  /diff            Show current session patch and +/- stats',
  '  /verify          Run workspace verification without using LLM tokens',
  '  /apply [--check] Apply (or dry-run check) session patch to workspace',
  '  /undo [--check]  Revert (or dry-run check) applied session patch',
  '  /sessions        List up to 10 recent sessions in stateDir',
  '  /model <slug>    Change active model for subsequent turns',
  '  /effort <level>  Change reasoning effort (low|medium|high|max|minimal|none)',
  '  /exit | /quit    Exit interactive chat',
].join('\n');

export async function runChatLoop({
  source,
  stateDir,
  provider,
  model = MODEL,
  effort = 'medium',
  allowVerify = false,
  allowExec = false,
  demoVerifier,
  maxRequestsPerTurn = 9,
  timeoutSec = 180,
  resumeSessionId,
  color,
  input = process.stdin,
  output = process.stdout,
}) {
  const useColor = color === undefined
    ? Boolean(output?.isTTY && !process.env.NO_COLOR)
    : Boolean(color);
  const paint = makePainter(useColor);

  let sessionId = randomUUID();
  let state = join(stateDir, 'pi-runs', sessionId);
  let activeModel = model;
  let activeEffort = effort;
  let turns = 0;
  let lastResult = null;
  let modelOrEffortDirty = false;

  if (resumeSessionId !== undefined && resumeSessionId !== null) {
    if (typeof resumeSessionId !== 'string' || !SESSION_ID_RE.test(resumeSessionId)) {
      throw new Error('SESSION_NOT_FOUND');
    }
    const resumeState = join(stateDir, 'pi-runs', resumeSessionId);
    let saved;
    try {
      saved = await loadJson(join(resumeState, 'pi-session.json'));
    } catch {
      throw new Error('SESSION_NOT_FOUND');
    }
    if (!saved || saved.v !== 1 || !saved.workspace || !saved.routingId) {
      throw new Error('SESSION_NOT_FOUND');
    }
    sessionId = saved.sessionId ?? resumeSessionId;
    state = resumeState;
    activeModel = saved.model ?? model;
    activeEffort = saved.effort ?? effort;
    const savedReceipts = Array.isArray(saved.receipts) ? saved.receipts : [];
    turns = savedReceipts.length ? 1 : 0;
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
  }

  const writeLine = (text = '') => {
    output.write(String(text) + '\n');
  };

  const onStep = (e) => {
    if (e.type === 'request') {
      writeLine(paint.dim(`[req #${e.ordinal} ${e.bytes}B]`));
    } else if (e.type === 'tool') {
      writeLine(paint.dim(`[tool ${e.name} ${e.status}]`));
    }
  };

  const rl = createInterface({
    input,
    output,
    terminal: Boolean(input?.isTTY),
  });

  try {
    const modeLabel = resumeSessionId ? 'shledy chat (resumed)' : 'shledy chat';
    writeLine(paint.bold(`${modeLabel} | session ${sessionId} | model ${activeModel} (${activeEffort}) | /help for commands`));
    for await (const rawLine of rl) {
      const line = rawLine.trim();
      if (!line) continue;

      if (line.startsWith('/')) {
        const parts = line.split(/\s+/);
        const cmd = parts[0].toLowerCase();

        if (cmd === '/exit' || cmd === '/quit') {
          writeLine('Bye.');
          break;
        }
        if (cmd === '/help') {
          writeLine(HELP_TEXT);
          continue;
        }
        if (cmd === '/status') {
          writeLine(formatStatus({ sessionId, model: activeModel, effort: activeEffort, lastResult, paint }));
          continue;
        }
        if (cmd === '/files') {
          if (turns === 0) {
            writeLine('No changes yet.');
            continue;
          }
          try {
            const info = await readSessionDiff(stateDir, sessionId);
            if (!info.changed) {
              writeLine('No changes yet.');
            } else {
              writeLine(`files (${info.files.length}): ${info.files.join(', ')} (+${info.insertions}/-${info.deletions})`);
            }
          } catch (err) {
            writeLine(`${paint.red('[error]')} ${err?.message ?? err}`);
          }
          continue;
        }
        if (cmd === '/diff') {
          if (turns === 0) {
            writeLine('No changes yet.');
            continue;
          }
          try {
            const info = await readSessionDiff(stateDir, sessionId);
            if (!info.changed) {
              writeLine('No changes yet.');
            } else {
              writeLine(`files (${info.files.length}): ${info.files.join(', ')} (+${info.insertions}/-${info.deletions})`);
              writeLine(useColor ? colorizeDiff(info.diff, paint) : info.diff.trimEnd());
            }
          } catch (err) {
            writeLine(`${paint.red('[error]')} ${err?.message ?? err}`);
          }
          continue;
        }
        if (cmd === '/verify') {
          if (turns === 0) {
            writeLine(`${paint.red('[error]')} No active session yet.`);
            continue;
          }
          try {
            const res = await verifySessionWorkspace(stateDir, sessionId, { demoVerifier });
            const ok = res.status === 'ok' && res.exitCode === 0;
            const badge = ok ? paint.green('PASS') : paint.red('FAIL');
            const stats = res.testsRun !== null
              ? ` | tests=${res.testsRun} passed=${res.passed ?? 0} failed=${res.failed ?? 0}`
              : '';
            writeLine(`Verify ${badge} (status=${res.status}, exit=${res.exitCode ?? 'n/a'}, level=${res.verificationLevel}${stats})`);
            if (res.output) {
              const lines = res.output.trimEnd().split(/\r?\n/);
              const preview = lines.slice(0, 20).join('\n');
              writeLine(lines.length > 20 ? `${preview}\n... (${lines.length - 20} more lines)` : preview);
            }
          } catch (err) {
            writeLine(`${paint.red('[error]')} ${err?.message ?? err}`);
          }
          continue;
        }
        if (cmd === '/apply') {
          if (turns === 0) {
            writeLine(`${paint.red('[error]')} No active session yet.`);
            continue;
          }
          const checkOnly = parts.includes('--check');
          const badFlags = parts.slice(1).filter(p => p !== '--check');
          if (badFlags.length) {
            writeLine(`${paint.red('[error]')} Usage: /apply [--check]`);
            continue;
          }
          try {
            const res = await applySessionPatch(stateDir, sessionId, { checkOnly });
            const verb = res.checkOnly ? paint.green('Check OK') : paint.green('Applied');
            writeLine(`${verb} (${res.mode}) to ${res.target}: ${res.files.length} file(s) (+${res.insertions}/-${res.deletions})`);
          } catch (err) {
            writeLine(`${paint.red('[error]')} ${err?.message ?? err}`);
          }
          continue;
        }
        if (cmd === '/undo') {
          if (turns === 0) {
            writeLine(`${paint.red('[error]')} No active session yet.`);
            continue;
          }
          const checkOnly = parts.includes('--check');
          const badFlags = parts.slice(1).filter(p => p !== '--check');
          if (badFlags.length) {
            writeLine(`${paint.red('[error]')} Usage: /undo [--check]`);
            continue;
          }
          try {
            const res = await undoSessionPatch(stateDir, sessionId, { checkOnly });
            const verb = res.checkOnly ? paint.green('Undo check OK') : paint.green('Reverted');
            writeLine(`${verb} (${res.mode}) in ${res.target}: ${res.files.length} file(s)`);
          } catch (err) {
            writeLine(`${paint.red('[error]')} ${err?.message ?? err}`);
          }
          continue;
        }
        if (cmd === '/sessions') {
          try {
            const recent = await listRecentSessions(stateDir, 10);
            if (!recent.length) {
              writeLine('No sessions found.');
            } else {
              writeLine(`Sessions (${recent.length}):`);
              for (const s of recent) {
                const mark = s.sessionId === sessionId ? '*' : ' ';
                const badge = s.complete ? paint.green('done') : paint.yellow('open');
                const snippet = s.task.replace(/\s+/g, ' ').trim().slice(0, 48);
                writeLine(`${mark} ${s.sessionId} | ${s.updatedAt || 'n/a'} | ${s.model} | ${badge} | ${snippet}`);
              }
            }
          } catch (err) {
            writeLine(`${paint.red('[error]')} ${err?.message ?? err}`);
          }
          continue;
        }
        if (cmd === '/model') {
          const next = parts[1];
          if (!next || parts.length !== 2 || !MODEL_RE.test(next) ||
            (provider.kind === 'opencode-go' && next !== model)) {
            writeLine(`${paint.red('[error]')} Invalid model slug.`);
          } else {
            activeModel = next;
            modelOrEffortDirty = true;
            writeLine(`Model set to ${activeModel}`);
          }
          continue;
        }
        if (cmd === '/effort') {
          const next = parts[1];
          if (!next || parts.length !== 2 || !VALID_EFFORTS.has(next) ||
            (provider.kind === 'opencode-go' && next !== effort)) {
            writeLine(`${paint.red('[error]')} Invalid effort level (low|medium|high|max|minimal|none).`);
          } else {
            activeEffort = next;
            modelOrEffortDirty = true;
            writeLine(`Effort set to ${activeEffort}`);
          }
          continue;
        }
        writeLine(`${paint.red('[error]')} Unknown command: ${cmd} (use /help)`);
        continue;
      }

      try {
        const deadlineMs = Date.now() + timeoutSec * 1000;
        let result;
        if (turns === 0) {
          await mkdir(state, { recursive: true, mode: 0o700 });
          result = await runShledy({
            source,
            state,
            task: line,
            sessionId,
            provider,
            model: activeModel,
            effort: activeEffort,
            maxRequests: maxRequestsPerTurn,
            deadlineMs,
            allowVerify,
            allowExec,
            demoVerifier,
            onStep,
          });
        } else {
          if (modelOrEffortDirty) {
            const sessionFile = join(state, 'pi-session.json');
            const saved = await loadJson(sessionFile);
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
            maxRequests: maxRequestsPerTurn,
            deadlineMs,
            nextPrompt: line,
            demoVerifier,
            onStep,
          });
        }
        turns++;
        lastResult = result;
        if (result.answer) writeLine(result.answer);
        if (result.review) writeLine('[review] ' + result.review.note);
        if (!result.complete && result.stop) writeLine(`${paint.yellow('[stopped]')} ${result.stop}`);
      } catch (err) {
        writeLine(`${paint.red('[error]')} ${err?.message ?? err}`);
      }
    }
  } finally {
    rl.close();
  }

  return { sessionId, state, turns, lastResult };
}

export async function demoChat({ input = process.stdin, output = process.stdout } = {}) {
  const root = await mkdtemp(join(tmpdir(), 'shledy-chat-demo-'));
  const source = join(root, 'workspace');
  const stateDir = join(root, 'state');
  await mkdir(source, { recursive: true });
  await mkdir(stateDir, { recursive: true });
  for (const [name, line] of Object.entries(fixture)) {
    await writeFile(join(source, name), line + '\n', 'utf8');
  }

  const turns = [
    [call('read', { path: 'price.js', also: ['status.js'] }, 'demo_read')],
    [call('edit', { operations }, 'demo_edit')],
    [reply('Fixed price.js (price = 2) and status.js (active = true) in the isolated copy.')],
    [reply('I updated price to 2 in price.js and active to true in status.js.')],
  ];
  let idx = 0;
  const provider = {
    async stream() {
      const i = idx++;
      const out = i < turns.length
        ? structuredClone(turns[i])
        : [reply('Offline demo session already completed its scripted turns.')];
      return {
        status: 'completed',
        responseId: `resp_demo_${i}`,
        output: out,
        usage: {
          input_tokens: 1000 + i * 200,
          output_tokens: 120,
          input_tokens_details: { cached_tokens: i === 0 ? 0 : 800 },
          output_tokens_details: { reasoning_tokens: 40 },
        },
      };
    },
  };

  try {
    return await runChatLoop({
      source,
      stateDir,
      provider,
      input,
      output,
    });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}
