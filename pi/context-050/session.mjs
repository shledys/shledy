import { context050Label } from './config.mjs';
import { deriveBudgetGuidance, presentationPolicy } from './budget.mjs';
import { createLifecycleState, workspaceKeyFor } from './lifecycle.mjs';
import { createMetrics, diffWireInputHashes, hashWireInput } from './metrics.mjs';
import { createResultStore } from './result-store.mjs';
import { parseContinuationArgs, unavailableContinuationMessage, recoveredResult, repeatReference } from './references.mjs';
import { compactSearchResult } from './search-presentation.mjs';
import { compactDiagnosticResult } from './diagnostics.mjs';

// Mirrors stage20 visible-rows mutation fence semantics for the 0.5.0 lifecycle epoch.
const NON_MUTATING_REJECT_CODES = new Set([
  'INVALID_ARGUMENT', 'SCHEMA_INVALID', 'NO_MATCH', 'AMBIGUOUS', 'OVERLAP', 'NO_CHANGE',
  'OWNER_WRITE_CONSTRAINT', 'WRITE_DENIED', 'VISIBLE_EDIT_EVIDENCE_REQUIRED', 'PREFLIGHT_SYNTAX_ERROR',
  'EDIT_LIMIT', 'FILE_LIMIT', 'NOT_TEXT', 'PROTECTED', 'PATH_DENIED',
]);
const HASH64 = /^[a-f0-9]{64}$/;
const plainObj = v => Boolean(v) && typeof v === 'object' && !Array.isArray(v);
const utf8 = s => Buffer.byteLength(typeof s === 'string' ? s : '', 'utf8');
const safeCode = code => typeof code === 'string' && /^[A-Z0-9_]{1,60}$/.test(code) ? code : undefined;

function cleanHashes(saved) {
  if (!Array.isArray(saved)) return null;
  const out = [];
  for (const x of saved.slice(0, 4096)) {
    if (!plainObj(x) || typeof x.h !== 'string' || !HASH64.test(x.h) || !Number.isSafeInteger(x.b) || x.b < 0) return null;
    out.push({ h: x.h, b: x.b });
  }
  return out;
}

export function createContext050Runtime({ mode, savedState = null, sessionId, workspaceRoot }) {
  if (!mode || typeof mode !== 'object') return null;
  const workspaceKey = workspaceKeyFor(workspaceRoot);
  const lifecycle = createLifecycleState(plainObj(savedState) ? savedState.lifecycle ?? null : null, { workspaceKey });
  const metrics = createMetrics(plainObj(savedState) ? savedState.metrics ?? null : null);
  const store = createResultStore();
  let prevHashes = plainObj(savedState) ? cleanHashes(savedState.prevHashes) : null;
  let currentWireInput = [];
  let currentOrdinal = 0;
  let lastAddedBytes = 0;
  let turnBudget = null;

  function beginRequest({ ordinal, bodyBytes = 0, input = [] }) {
    const arr = Array.isArray(input) ? input : [];
    const diff = diffWireInputHashes(prevHashes, arr);
    prevHashes = hashWireInput(arr);
    currentWireInput = arr;
    currentOrdinal = ordinal;
    lastAddedBytes = diff.addedBytes;
    turnBudget = null;
    lifecycle.pruneToWire(arr);
    metrics.startRequest({ ordinal, bodyBytes, diff });
    return { diff, ordinal };
  }

  function endResponse({ ordinal = currentOrdinal, receipts = [], used = 0, maxRequests = 0 }) {
    turnBudget = deriveBudgetGuidance({ receipts, used, maxRequests, addedBytes: lastAddedBytes });
    metrics.noteBudget({ ordinal, budget: turnBudget });
    return turnBudget;
  }

  function noteMutation({ name, result }) {
    if (!plainObj(result)) return false;
    if (name === 'exec') {
      if (result.status === 'rejected') return false;
      lifecycle.bumpEpoch('exec');
      return true;
    }
    if (name !== 'edit') return false;
    const code = safeCode(result.data?.code) ?? '';
    const clean = result.status === 'rejected' && result.complete === true && NON_MUTATING_REJECT_CODES.has(code);
    if (clean) return false;
    lifecycle.bumpEpoch('edit');
    return true;
  }

  function transformToolResult({ name, args, result, rawBytes, afterExistingDedupBytes, callId, ordinal = currentOrdinal }) {
    const argsObj = plainObj(args) ? args : {};
    let cur = result;
    let action = 'original';
    let contextSaved = 0;

    // Mutation fences take effect before any delivery bookkeeping for this call.
    noteMutation({ name, result: cur });

    if (mode.repetition && cur && typeof cur.output === 'string' && argsObj.forceFull !== true) {
      const confirmed = lifecycle.confirmRepeat({ input: currentWireInput, name, args: argsObj, result: cur, workspaceKey });
      if (confirmed?.repeat) {
        const note = repeatReference({ tool: name, previousCallId: confirmed.previousCallId, outputBytes: confirmed.outputBytes });
        const orig = utf8(cur.output);
        if (utf8(note) + 8 < orig) {
          cur = {
            ...cur,
            output: note,
            evidence: [],
            data: { ...(plainObj(cur.data) ? cur.data : {}), presentation: 'context050-repeat', context050RepeatOf: confirmed.previousCallId },
          };
          action = 'repeat-reference';
          contextSaved = orig - utf8(note);
          lifecycle.noteRepeatUsed(contextSaved);
        }
      }
    }

    if (mode.budget && action === 'original' && name === 'search' && cur && typeof cur.output === 'string') {
      const compacted = compactSearchResult({ name, args: argsObj, result: cur });
      if (compacted?.changed && compacted.result && typeof compacted.result.output === 'string') {
        const saved = utf8(cur.output) - utf8(compacted.result.output);
        if (saved > 0) {
          cur = compacted.result;
          action = 'search-compact';
          contextSaved = saved;
        }
      }
    }

    if (mode.budget && action === 'original' && (name === 'verify' || name === 'exec') && cur && typeof cur.output === 'string'
        && argsObj.continuation === undefined) {
      const explicit = argsObj.forceFull === true;
      const budget = turnBudget ?? deriveBudgetGuidance({ receipts: [], used: 0, maxRequests: 0, addedBytes: lastAddedBytes });
      const policy = presentationPolicy(budget, { explicit });
      if (policy.allow) {
        const compacted = compactDiagnosticResult({
          name, args: argsObj, result: cur, store, scope: sessionId,
          posture: policy.posture, thresholdBytes: policy.thresholdBytes,
        });
        if (compacted?.changed && compacted.result && typeof compacted.result.output === 'string') {
          const saved = utf8(cur.output) - utf8(compacted.result.output);
          if (saved > 0) {
            cur = compacted.result;
            action = 'diagnostic-compact';
            contextSaved = saved;
          }
        }
      }
    }

    lifecycle.recordDelivery({ callId, name, args: argsObj, status: cur?.status, epoch: lifecycle.getEpoch() });

    const raw = Number.isFinite(rawBytes) ? rawBytes : utf8(typeof cur?.output === 'string' ? cur.output : '');
    const afterDedup = Number.isFinite(afterExistingDedupBytes) ? afterExistingDedupBytes : raw;
    const delivered = utf8(typeof cur?.output === 'string' ? cur.output : '');
    metrics.noteToolResult({
      ordinal, name, rawBytes: raw, afterExistingDedupBytes: afterDedup, deliveredBytes: delivered,
      action, code: safeCode(cur?.data?.code),
    });
    return { result: cur, changed: cur !== result, action, savedBytes: Math.max(0, contextSaved) };
  }

  function parseContinuation(name, args) {
    if (name !== 'verify' && name !== 'exec') return null;
    return parseContinuationArgs(name, args);
  }

  function recoverContinuation({ name, args, callId, ordinal = currentOrdinal }) {
    const parsed = parseContinuationArgs(name, args);
    if (!parsed) return null;
    let result;
    let action = 'other';
    if (parsed.ok) {
      const got = store.get(parsed.token, { tool: name, scope: sessionId });
      if (got.ok) {
        result = recoveredResult({ callId, tool: name, output: got.output });
        action = 'recovery';
      } else {
        result = {
          callId, status: 'rejected', complete: false,
          output: unavailableContinuationMessage(name, got.reason),
          evidence: [], revisions: {},
          data: { code: 'CONTEXT050_RESULT_UNAVAILABLE', reason: got.reason },
        };
      }
    } else {
      result = {
        callId, status: 'rejected', complete: false, output: parsed.message,
        evidence: [], revisions: {}, data: { code: parsed.code },
      };
    }
    const bytes = utf8(result.output);
    metrics.noteToolResult({
      ordinal, name, rawBytes: bytes, afterExistingDedupBytes: bytes, deliveredBytes: bytes,
      action, code: safeCode(result.data?.code),
    });
    return { result, action: parsed.ok && result.status === 'ok' ? 'recovery' : 'recovery-error' };
  }

  function snapshot() {
    return { v: 1, lifecycle: lifecycle.snapshot(), metrics: metrics.snapshot(), prevHashes };
  }

  function result() {
    return {
      v: 1, mode: { ...mode }, label: context050Label(mode),
      metrics: metrics.summary(), lifecycle: lifecycle.stats(), store: store.stats(), turns: metrics.turns(),
    };
  }

  function dispose() { store.clear(); }

  return {
    mode, workspaceKey,
    beginRequest, endResponse, transformToolResult, parseContinuation, recoverContinuation,
    noteMutation, snapshot, result, dispose,
  };
}
