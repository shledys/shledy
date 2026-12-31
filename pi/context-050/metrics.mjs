// Shledy Pi 0.5.0 — per-turn context metrics without storing private text.
// Pure ESM, no module-level mutable state. Persisted data contains only
// ordinals, numbers, enums, tool names and error codes.
import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';

export const METRICS_VERSION = 1;

const HASH_RE = /^[a-f0-9]{64}$/;
const CODE_RE = /^[A-Z0-9_]{1,60}$/;
const NAME_RE = /^[A-Za-z0-9_.-]{1,64}$/;
const ACTIONS = Object.freeze([
  'original', 'existing-dedup', 'repeat-reference', 'search-compact',
  'diagnostic-compact', 'recovery', 'other',
]);
const ACTION_SET = new Set(ACTIONS);
const POSTURES = new Set(['normal', 'tight']);
const PARTITION_KEYS = Object.freeze([
  'assistantTextBytes', 'functionCallItemBytes', 'toolOutputBytes',
  'controllerBytes', 'userBytes', 'otherBytes',
]);
const INVALID = Symbol('invalid');

const isPlainObject = value => Boolean(value) && typeof value === 'object' && !Array.isArray(value);
const nonNegInt = (value, fallback = 0) => (Number.isSafeInteger(value) && value >= 0 ? (value === 0 ? 0 : value) : fallback);
const isNonNegFinite = value => typeof value === 'number' && Number.isFinite(value) && value >= 0;
const utf8Bytes = value => (typeof value === 'string' ? Buffer.byteLength(value, 'utf8') : 0);

function safeJson(value) {
  try {
    const text = JSON.stringify(value);
    return typeof text === 'string' ? text : '';
  } catch {
    return '';
  }
}

function sha256Hex(text) {
  return createHash('sha256').update(typeof text === 'string' ? text : '', 'utf8').digest('hex');
}

// ---- Wire diff (pure) -------------------------------------------------------

function emptyDiffAcc() {
  return {
    assistantTextBytes: 0,
    functionCallItemBytes: 0,
    toolOutputBytes: 0,
    controllerBytes: 0,
    userBytes: 0,
    otherBytes: 0,
    editArgumentBytes: 0,
    addedItems: 0,
    changedItems: 0,
    appendedItems: 0,
  };
}

function classifyItem(item, index) {
  if (item === null || typeof item !== 'object' || Array.isArray(item)) {
    return { key: 'otherBytes', editBytes: 0 };
  }
  if (item.type === 'function_call') {
    let editBytes = 0;
    if (item.name === 'edit') {
      const raw = typeof item.arguments === 'string' ? item.arguments : safeJson(item.arguments ?? '');
      editBytes = utf8Bytes(raw);
    }
    return { key: 'functionCallItemBytes', editBytes };
  }
  if (item.type === 'function_call_output') {
    return { key: 'toolOutputBytes', editBytes: 0 };
  }
  const isMessage = item.type === 'message' || (item.type === undefined && typeof item.role === 'string');
  if (isMessage) {
    if (item.role === 'assistant') return { key: 'assistantTextBytes', editBytes: 0 };
    if (item.role === 'user') return { key: 'userBytes', editBytes: 0 };
    // Index 0 developer message is the base instructions (never controller).
    // Developer messages after index 0 are controller/progress notes.
    if (item.role === 'developer') {
      return { key: index === 0 ? 'otherBytes' : 'controllerBytes', editBytes: 0 };
    }
  }
  return { key: 'otherBytes', editBytes: 0 };
}

function accumulate(acc, item, index, bytes) {
  const { key, editBytes } = classifyItem(item, index);
  acc[key] += bytes;
  if (editBytes > 0) acc.editArgumentBytes += editBytes;
}

function finalizeDiff(acc) {
  const addedBytes = acc.assistantTextBytes + acc.functionCallItemBytes + acc.toolOutputBytes
    + acc.controllerBytes + acc.userBytes + acc.otherBytes;
  return {
    addedBytes,
    assistantTextBytes: acc.assistantTextBytes,
    functionCallItemBytes: acc.functionCallItemBytes,
    toolOutputBytes: acc.toolOutputBytes,
    controllerBytes: acc.controllerBytes,
    userBytes: acc.userBytes,
    otherBytes: acc.otherBytes,
    editArgumentBytes: acc.editArgumentBytes,
    addedItems: acc.addedItems,
    changedItems: acc.changedItems,
    appendedItems: acc.appendedItems,
  };
}

export function diffWireInput(prevInput, nextInput) {
  const next = Array.isArray(nextInput) ? nextInput : [];
  const prev = Array.isArray(prevInput) ? prevInput : null;
  const prevLen = prev ? prev.length : 0;
  const acc = emptyDiffAcc();
  for (let i = 0; i < next.length; i++) {
    const item = next[i];
    const existed = prev !== null && i < prevLen;
    if (existed && isDeepStrictEqual(prev[i], item)) continue;
    const text = safeJson(item);
    accumulate(acc, item, i, utf8Bytes(text));
    acc.addedItems += 1;
    if (existed) acc.changedItems += 1;
    else acc.appendedItems += 1;
  }
  return finalizeDiff(acc);
}

export function hashWireInput(input) {
  const arr = Array.isArray(input) ? input : [];
  const out = [];
  for (let i = 0; i < arr.length; i++) {
    const text = safeJson(arr[i]);
    out.push({ h: sha256Hex(text), b: utf8Bytes(text) });
  }
  return out;
}

export function diffWireInputHashes(prevHashes, nextInput) {
  if (!Array.isArray(prevHashes)) return diffWireInput(null, nextInput);
  const next = Array.isArray(nextInput) ? nextInput : [];
  const prevLen = prevHashes.length;
  const acc = emptyDiffAcc();
  for (let i = 0; i < next.length; i++) {
    const item = next[i];
    const text = safeJson(item);
    const h = sha256Hex(text);
    const b = utf8Bytes(text);
    const prior = i < prevLen ? prevHashes[i] : null;
    const unchanged = isPlainObject(prior)
      && typeof prior.h === 'string' && HASH_RE.test(prior.h)
      && Number.isSafeInteger(prior.b) && prior.b >= 0
      && prior.h === h && prior.b === b;
    if (unchanged) continue;
    accumulate(acc, item, i, b);
    acc.addedItems += 1;
    if (i < prevLen) acc.changedItems += 1;
    else acc.appendedItems += 1;
  }
  return finalizeDiff(acc);
}

// ---- Metrics store (pure closure, plain JSON snapshot) ----------------------

function zeroBreakdown() {
  return {
    assistantTextBytes: 0,
    functionCallItemBytes: 0,
    editArgumentBytes: 0,
    toolOutputBytes: 0,
    controllerBytes: 0,
    userBytes: 0,
    otherBytes: 0,
  };
}

function cloneBreakdown(b) {
  return {
    assistantTextBytes: b.assistantTextBytes,
    functionCallItemBytes: b.functionCallItemBytes,
    editArgumentBytes: b.editArgumentBytes,
    toolOutputBytes: b.toolOutputBytes,
    controllerBytes: b.controllerBytes,
    userBytes: b.userBytes,
    otherBytes: b.otherBytes,
  };
}

function partitionSum(b) {
  return b.assistantTextBytes + b.functionCallItemBytes + b.toolOutputBytes
    + b.controllerBytes + b.userBytes + b.otherBytes;
}

function normalizeDiff(diff) {
  const breakdown = zeroBreakdown();
  if (!isPlainObject(diff)) return { addedBytes: 0, breakdown };
  const nested = isPlainObject(diff.addedBreakdown) ? diff.addedBreakdown : null;
  const pick = key => {
    if (Number.isSafeInteger(diff[key]) && diff[key] >= 0) return diff[key] === 0 ? 0 : diff[key];
    if (nested && Number.isSafeInteger(nested[key]) && nested[key] >= 0) return nested[key] === 0 ? 0 : nested[key];
    return 0;
  };
  for (const key of PARTITION_KEYS) breakdown[key] = pick(key);
  breakdown.editArgumentBytes = Math.min(pick('editArgumentBytes'), breakdown.functionCallItemBytes);
  const sum = partitionSum(breakdown);
  let reported = -1;
  if (Number.isSafeInteger(diff.addedBytes) && diff.addedBytes >= 0) reported = diff.addedBytes;
  else if (nested && Number.isSafeInteger(nested.addedBytes) && nested.addedBytes >= 0) reported = nested.addedBytes;
  if (reported > sum) {
    breakdown.otherBytes += reported - sum;
    return { addedBytes: reported, breakdown };
  }
  return { addedBytes: sum, breakdown };
}

function makeEmptyTurn(ordinal) {
  return {
    ordinal,
    request: { bodyBytes: 0, addedBytes: 0, addedBreakdown: zeroBreakdown(), editArgumentBytes: 0 },
    tools: [],
    compaction: null,
    budget: null,
  };
}

function cloneTool(t) {
  const record = {
    name: t.name,
    rawBytes: t.rawBytes,
    afterExistingDedupBytes: t.afterExistingDedupBytes,
    deliveredBytes: t.deliveredBytes,
    existingDedupSavedBytes: t.existingDedupSavedBytes,
    context050SavedBytes: t.context050SavedBytes,
    action: t.action,
  };
  if (t.code !== undefined) record.code = t.code;
  return record;
}

function cloneBudget(b) {
  if (!b) return null;
  return {
    usageAvailable: b.usageAvailable,
    targetShare: b.targetShare ?? null,
    guidanceTokens: b.guidanceTokens,
    addedBytes: b.addedBytes,
    addedHeuristicTokens: b.addedHeuristicTokens,
    pressure: b.pressure,
    posture: b.posture,
    remainingRequests: b.remainingRequests,
  };
}

function cloneTurn(t) {
  return {
    ordinal: t.ordinal,
    request: {
      bodyBytes: t.request.bodyBytes,
      addedBytes: t.request.addedBytes,
      addedBreakdown: cloneBreakdown(t.request.addedBreakdown),
      editArgumentBytes: t.request.editArgumentBytes,
    },
    tools: t.tools.map(cloneTool),
    compaction: t.compaction ? { savedBytes: t.compaction.savedBytes, maskedCount: t.compaction.maskedCount } : null,
    budget: cloneBudget(t.budget),
  };
}

function normalizeName(name) {
  return typeof name === 'string' && NAME_RE.test(name) ? name : 'unknown';
}

function normalizeBudgetSummary(budget) {
  if (!isPlainObject(budget)) return null;
  const guidanceTokens = budget.guidanceTokens === undefined ? null
    : (budget.guidanceTokens === null ? null : (isNonNegFinite(budget.guidanceTokens) ? budget.guidanceTokens : null));
  const pressure = budget.pressure === undefined || budget.pressure === null ? null
    : (isNonNegFinite(budget.pressure) ? budget.pressure : null);
  const posture = budget.posture === 'tight' ? 'tight' : (budget.posture === 'normal' ? 'normal' : null);
  return {
    usageAvailable: isPlainObject(budget.observed),
    targetShare: budget.targetShare ?? null,
    guidanceTokens,
    addedBytes: nonNegInt(budget.addedBytes, 0),
    addedHeuristicTokens: nonNegInt(budget.addedHeuristic?.tokens, 0),
    pressure,
    posture,
    remainingRequests: nonNegInt(budget.remainingRequests, 0),
  };
}

// ---- Saved-state validation -------------------------------------------------

function parseRequest(raw) {
  if (!isPlainObject(raw)) return null;
  if (!Number.isSafeInteger(raw.bodyBytes) || raw.bodyBytes < 0) return null;
  if (!Number.isSafeInteger(raw.addedBytes) || raw.addedBytes < 0) return null;
  let fallbackEdit = 0;
  if (raw.editArgumentBytes !== undefined) {
    if (!Number.isSafeInteger(raw.editArgumentBytes) || raw.editArgumentBytes < 0) return null;
    fallbackEdit = raw.editArgumentBytes;
  }
  const rawBreakdown = raw.addedBreakdown;
  if (!isPlainObject(rawBreakdown)) return null;
  const breakdown = zeroBreakdown();
  for (const key of PARTITION_KEYS) {
    if (!Number.isSafeInteger(rawBreakdown[key]) || rawBreakdown[key] < 0) return null;
    breakdown[key] = rawBreakdown[key] === 0 ? 0 : rawBreakdown[key];
  }
  if (rawBreakdown.editArgumentBytes !== undefined) {
    if (!Number.isSafeInteger(rawBreakdown.editArgumentBytes) || rawBreakdown.editArgumentBytes < 0) return null;
    breakdown.editArgumentBytes = rawBreakdown.editArgumentBytes;
  } else {
    breakdown.editArgumentBytes = fallbackEdit;
  }
  if (breakdown.editArgumentBytes > breakdown.functionCallItemBytes) return null;
  if (raw.editArgumentBytes !== undefined && raw.editArgumentBytes > breakdown.functionCallItemBytes) return null;
  if (partitionSum(breakdown) !== raw.addedBytes) return null;
  return {
    bodyBytes: raw.bodyBytes === 0 ? 0 : raw.bodyBytes,
    addedBytes: raw.addedBytes === 0 ? 0 : raw.addedBytes,
    addedBreakdown: breakdown,
    editArgumentBytes: breakdown.editArgumentBytes,
  };
}

function parseTool(raw) {
  if (!isPlainObject(raw)) return null;
  if (typeof raw.name !== 'string' || !NAME_RE.test(raw.name)) return null;
  if (!Number.isSafeInteger(raw.rawBytes) || raw.rawBytes < 0) return null;
  if (!Number.isSafeInteger(raw.afterExistingDedupBytes) || raw.afterExistingDedupBytes < 0) return null;
  if (!Number.isSafeInteger(raw.deliveredBytes) || raw.deliveredBytes < 0) return null;
  for (const key of ['existingDedupSavedBytes', 'context050SavedBytes']) {
    if (raw[key] !== undefined && (!Number.isSafeInteger(raw[key]) || raw[key] < 0)) return null;
  }
  if (typeof raw.action !== 'string' || !ACTION_SET.has(raw.action)) return null;
  const tool = {
    name: raw.name,
    rawBytes: raw.rawBytes === 0 ? 0 : raw.rawBytes,
    afterExistingDedupBytes: raw.afterExistingDedupBytes === 0 ? 0 : raw.afterExistingDedupBytes,
    deliveredBytes: raw.deliveredBytes === 0 ? 0 : raw.deliveredBytes,
    existingDedupSavedBytes: Math.max(0, raw.rawBytes - raw.afterExistingDedupBytes),
    context050SavedBytes: Math.max(0, raw.afterExistingDedupBytes - raw.deliveredBytes),
    action: raw.action,
  };
  if (raw.code !== undefined) {
    if (typeof raw.code !== 'string' || !CODE_RE.test(raw.code)) return null;
    tool.code = raw.code;
  }
  return tool;
}

function parseCompaction(raw) {
  if (raw === null || raw === undefined) return null;
  if (!isPlainObject(raw)) return INVALID;
  if (!Number.isSafeInteger(raw.savedBytes) || raw.savedBytes < 0) return INVALID;
  if (!Number.isSafeInteger(raw.maskedCount) || raw.maskedCount < 0) return INVALID;
  return {
    savedBytes: raw.savedBytes === 0 ? 0 : raw.savedBytes,
    maskedCount: raw.maskedCount === 0 ? 0 : raw.maskedCount,
  };
}

function parseBudget(raw) {
  if (raw === null || raw === undefined) return null;
  if (!isPlainObject(raw)) return INVALID;
  if (typeof raw.usageAvailable !== 'boolean') return INVALID;
  let guidanceTokens = null;
  if (raw.guidanceTokens !== undefined && raw.guidanceTokens !== null) {
    if (!isNonNegFinite(raw.guidanceTokens)) return INVALID;
    guidanceTokens = raw.guidanceTokens;
  }
  const addedBytes = raw.addedBytes === undefined ? 0 : raw.addedBytes;
  if (!Number.isSafeInteger(addedBytes) || addedBytes < 0) return INVALID;
  const heuristic = raw.addedHeuristicTokens === undefined ? 0 : raw.addedHeuristicTokens;
  if (!isNonNegFinite(heuristic)) return INVALID;
  let pressure = null;
  if (raw.pressure !== undefined && raw.pressure !== null) {
    if (!isNonNegFinite(raw.pressure)) return INVALID;
    pressure = raw.pressure;
  }
  let posture = null;
  if (raw.posture !== undefined && raw.posture !== null) {
    if (!POSTURES.has(raw.posture)) return INVALID;
    posture = raw.posture;
  }
  const remaining = raw.remainingRequests === undefined ? 0 : raw.remainingRequests;
  if (!Number.isSafeInteger(remaining) || remaining < 0) return INVALID;
  return {
    usageAvailable: raw.usageAvailable,
    targetShare: [0.94,0.97,0.99].includes(raw.targetShare) ? raw.targetShare : null,
    guidanceTokens,
    addedBytes: addedBytes === 0 ? 0 : addedBytes,
    addedHeuristicTokens: heuristic === 0 ? 0 : heuristic,
    pressure,
    posture,
    remainingRequests: remaining === 0 ? 0 : remaining,
  };
}

function parseTurn(raw) {
  if (!isPlainObject(raw)) return null;
  if (!Number.isSafeInteger(raw.ordinal) || raw.ordinal < 0) return null;
  const request = parseRequest(raw.request);
  if (!request) return null;
  const toolsRaw = raw.tools === undefined ? [] : raw.tools;
  if (!Array.isArray(toolsRaw)) return null;
  const tools = [];
  for (const entry of toolsRaw) {
    const tool = parseTool(entry);
    if (!tool) return null;
    tools.push(tool);
  }
  const compaction = parseCompaction(raw.compaction);
  if (compaction === INVALID) return null;
  const budget = parseBudget(raw.budget);
  if (budget === INVALID) return null;
  return { ordinal: raw.ordinal === 0 ? 0 : raw.ordinal, request, tools, compaction, budget };
}

function loadSavedTurns(saved) {
  if (!isPlainObject(saved) || saved.v !== METRICS_VERSION || !Array.isArray(saved.turns)) return [];
  const out = [];
  const seen = new Set();
  for (const raw of saved.turns) {
    const turn = parseTurn(raw);
    if (!turn || seen.has(turn.ordinal)) return [];
    seen.add(turn.ordinal);
    out.push(turn);
  }
  out.sort((a, b) => a.ordinal - b.ordinal);
  return out;
}

export function createMetrics(saved = null) {
  let turns = loadSavedTurns(saved);

  function sortTurns() {
    turns.sort((a, b) => a.ordinal - b.ordinal);
  }

  function findTurn(ordinal) {
    for (const turn of turns) if (turn.ordinal === ordinal) return turn;
    return null;
  }

  function ensureTurn(ordinal) {
    let turn = findTurn(ordinal);
    if (turn) return turn;
    turn = makeEmptyTurn(ordinal);
    turns.push(turn);
    sortTurns();
    return turn;
  }

  function startRequest(input) {
    const params = isPlainObject(input) ? input : {};
    const ordinal = params.ordinal;
    if (!Number.isSafeInteger(ordinal) || ordinal < 0) return null;
    const normalizedOrdinal = ordinal === 0 ? 0 : ordinal;
    const bodyBytes = nonNegInt(params.bodyBytes, 0);
    const { addedBytes, breakdown } = normalizeDiff(params.diff);
    const turn = {
      ordinal: normalizedOrdinal,
      request: {
        bodyBytes,
        addedBytes,
        addedBreakdown: breakdown,
        editArgumentBytes: breakdown.editArgumentBytes,
      },
      tools: [],
      compaction: null,
      budget: null,
    };
    const existing = turns.findIndex(t => t.ordinal === normalizedOrdinal);
    if (existing >= 0) turns[existing] = turn;
    else turns.push(turn);
    sortTurns();
    return { turn: cloneTurn(turn), diff: params.diff === undefined ? null : params.diff };
  }

  function noteBudget(input) {
    const params = isPlainObject(input) ? input : {};
    const ordinal = params.ordinal;
    if (!Number.isSafeInteger(ordinal) || ordinal < 0) return null;
    const summary = normalizeBudgetSummary(params.budget);
    if (!summary) return null;
    const turn = ensureTurn(ordinal === 0 ? 0 : ordinal);
    turn.budget = summary;
    return cloneBudget(summary);
  }

  function noteCompaction(input) {
    const params = isPlainObject(input) ? input : {};
    const ordinal = params.ordinal;
    if (!Number.isSafeInteger(ordinal) || ordinal < 0) return null;
    const savedBytes = nonNegInt(params.savedBytes, 0);
    const maskedCount = nonNegInt(params.maskedCount, 0);
    const turn = ensureTurn(ordinal === 0 ? 0 : ordinal);
    turn.compaction = { savedBytes, maskedCount };
    return { savedBytes, maskedCount };
  }

  function noteToolResult(input) {
    const params = isPlainObject(input) ? input : {};
    const ordinal = params.ordinal;
    if (!Number.isSafeInteger(ordinal) || ordinal < 0) return null;
    const rawBytes = nonNegInt(params.rawBytes, 0);
    const afterExistingDedupBytes = nonNegInt(params.afterExistingDedupBytes, rawBytes);
    const deliveredBytes = nonNegInt(params.deliveredBytes, afterExistingDedupBytes);
    const action = typeof params.action === 'string' && ACTION_SET.has(params.action) ? params.action : 'other';
    const record = {
      name: normalizeName(params.name),
      rawBytes,
      afterExistingDedupBytes,
      deliveredBytes,
      existingDedupSavedBytes: Math.max(0, rawBytes - afterExistingDedupBytes),
      context050SavedBytes: Math.max(0, afterExistingDedupBytes - deliveredBytes),
      action,
    };
    if (typeof params.code === 'string' && CODE_RE.test(params.code)) record.code = params.code;
    const turn = ensureTurn(ordinal === 0 ? 0 : ordinal);
    turn.tools.push(record);
    return cloneTool(record);
  }

  function summary() {
    const addedBreakdown = zeroBreakdown();
    let bodyBytes = 0;
    let toolCalls = 0;
    let toolRawBytes = 0;
    let toolAfterExistingDedupBytes = 0;
    let toolDeliveredBytes = 0;
    let existingDedupSavedBytes = 0;
    let context050SavedBytes = 0;
    let totalToolSavedBytes = 0;
    let compactionSavedBytes = 0;
    let compactionMaskedCount = 0;
    let lastPosture = null;
    for (const turn of turns) {
      bodyBytes += turn.request.bodyBytes;
      for (const key of Object.keys(addedBreakdown)) {
        addedBreakdown[key] += turn.request.addedBreakdown[key];
      }
      if (turn.compaction) {
        compactionSavedBytes += turn.compaction.savedBytes;
        compactionMaskedCount += turn.compaction.maskedCount;
      }
      if (turn.budget && (turn.budget.posture === 'tight' || turn.budget.posture === 'normal')) {
        lastPosture = turn.budget.posture;
      }
      for (const tool of turn.tools) {
        toolCalls += 1;
        toolRawBytes += tool.rawBytes;
        toolAfterExistingDedupBytes += tool.afterExistingDedupBytes;
        toolDeliveredBytes += tool.deliveredBytes;
        existingDedupSavedBytes += tool.existingDedupSavedBytes;
        context050SavedBytes += tool.context050SavedBytes;
        totalToolSavedBytes += tool.existingDedupSavedBytes + tool.context050SavedBytes;
      }
    }
    return {
      v: METRICS_VERSION,
      requests: turns.length,
      toolCalls,
      addedInputBytes: partitionSum(addedBreakdown),
      addedBreakdown,
      bodyBytes,
      toolRawBytes,
      toolAfterExistingDedupBytes,
      toolDeliveredBytes,
      existingDedupSavedBytes,
      context050SavedBytes,
      totalToolSavedBytes,
      lastPosture,
      compactionSavedBytes,
      compactionMaskedCount,
    };
  }

  function turnsCopy() {
    return turns.map(cloneTurn);
  }

  function snapshot() {
    return { v: METRICS_VERSION, turns: turns.map(cloneTurn), totals: summary() };
  }

  return {
    startRequest,
    noteBudget,
    noteCompaction,
    noteToolResult,
    summary,
    snapshot,
    turns: turnsCopy,
  };
}
