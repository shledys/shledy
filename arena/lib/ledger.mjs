import crypto from 'node:crypto';
import { SCHEMA, canonicalJson, sha256Hex } from './contracts.mjs';

const isInt = v => Number.isSafeInteger(v) && v >= 0;
const clone = v => v === undefined ? undefined : JSON.parse(JSON.stringify(v));

function metric(value, kind, extra = {}) {
  return { value: value ?? null, kind, ...extra };
}

export function normalizeAttemptReceipts(attempts) {
  const errors = [];
  const diagnostics = { rawCount: 0, duplicatesIgnored: 0, conflictingDuplicates: 0, invalidReceipts: 0, invalidUsageOrdinals: [] };
  if (attempts === undefined || attempts === null) {
    return { receipts: [], errors, diagnostics: { ...diagnostics, missingAttempts: true } };
  }
  if (!Array.isArray(attempts)) {
    return { receipts: [], errors: ['attempts must be an array when present'], diagnostics: { ...diagnostics, missingAttempts: false } };
  }
  diagnostics.rawCount = attempts.length;
  const seen = new Map();
  for (const a of attempts) {
    if (!a || typeof a !== 'object') { errors.push('attempt receipt must be an object'); diagnostics.invalidReceipts++; continue; }
    if (!Number.isSafeInteger(a.ordinal) || a.ordinal < 1) { errors.push('attempt ordinal must be a positive integer'); diagnostics.invalidReceipts++; continue; }
    if (typeof a.status !== 'string' || !a.status) { errors.push('attempt ' + a.ordinal + ' missing status'); diagnostics.invalidReceipts++; continue; }
    const key = a.ordinal;
    const normalizedRaw = { ordinal: a.ordinal, status: a.status, usage: a.usage === undefined ? null : clone(a.usage) };
    if (seen.has(key)) {
      const prev = seen.get(key);
      if (canonicalJson(prev.raw) === canonicalJson(normalizedRaw)) { diagnostics.duplicatesIgnored++; continue; }
      diagnostics.conflictingDuplicates++;
      errors.push('conflicting duplicate receipt ordinal ' + key);
      continue;
    }
    seen.set(key, { raw: normalizedRaw });
  }
  const receipts = [...seen.values()].map(x => x.raw).sort((a, b) => a.ordinal - b.ordinal);
  for (const r of receipts) {
    if (r.usage === null) continue;
    if (typeof r.usage !== 'object' || Array.isArray(r.usage)) { diagnostics.invalidUsageOrdinals.push(r.ordinal); continue; }
    const u = r.usage;
    const input = u.input_tokens, cached = u.input_tokens_details?.cached_tokens, output = u.output_tokens, reasoning = u.output_tokens_details?.reasoning_tokens;
    const bad = (v) => v !== undefined && v !== null && !isInt(v);
    if (bad(input) || bad(output) || bad(cached) || bad(reasoning)) { diagnostics.invalidUsageOrdinals.push(r.ordinal); continue; }
    if (isInt(input) && isInt(cached) && cached > input) { diagnostics.invalidUsageOrdinals.push(r.ordinal); continue; }
    if (isInt(output) && isInt(reasoning) && reasoning > output) { diagnostics.invalidUsageOrdinals.push(r.ordinal); continue; }
  }
  return { receipts, errors, diagnostics };
}

function usageValues(receipt, invalidOrdinals) {
  if (!receipt.usage || typeof receipt.usage !== 'object' || invalidOrdinals.includes(receipt.ordinal)) return { input: null, cached: null, output: null, reasoning: null };
  const u = receipt.usage;
  const pick = v => isInt(v) ? v : null;
  const input = pick(u.input_tokens);
  const output = pick(u.output_tokens);
  return {
    input,
    cached: input === null ? null : pick(u.input_tokens_details?.cached_tokens),
    output,
    reasoning: output === null ? null : pick(u.output_tokens_details?.reasoning_tokens),
  };
}

export function aggregateReceiptUsage(receipts, diagnostics = {}) {
  const invalid = diagnostics.invalidUsageOrdinals ?? [];
  const physical = receipts.length;
  if (physical === 0) {
    const unavailable = (why) => metric(null, 'unavailable', { reason: why, knownAttempts: 0, missingAttempts: 0 });
    return {
      input: unavailable('no_meter'), cached: unavailable('no_meter'), uncachedInput: unavailable('no_meter'),
      output: unavailable('no_meter'), reasoning: unavailable('no_meter'), total: unavailable('no_meter'),
      note: 'no receipts means no usage meter; unknown is null, never zero',
    };
  }
  const vals = receipts.map(r => usageValues(r, invalid));
  const keys = ['input', 'cached', 'uncachedInput', 'output', 'reasoning', 'total'];
  const sums = Object.fromEntries(keys.map(k => [k, { sum: 0, known: 0 }]));
  for (const v of vals) {
    if (v.input !== null) { sums.input.sum += v.input; sums.input.known++; }
    if (v.cached !== null) { sums.cached.sum += v.cached; sums.cached.known++; }
    if (v.output !== null) { sums.output.sum += v.output; sums.output.known++; }
    if (v.reasoning !== null) { sums.reasoning.sum += v.reasoning; sums.reasoning.known++; }
    if (v.input !== null && v.cached !== null) { sums.uncachedInput.sum += v.input - v.cached; sums.uncachedInput.known++; }
    if (v.input !== null && v.output !== null) { sums.total.sum += v.input + v.output; sums.total.known++; }
  }
  const out = {};
  for (const k of keys) {
    const s = sums[k];
    if (s.known === 0) out[k] = metric(null, 'unavailable', { reason: 'no_attempt_with_this_meter', knownAttempts: 0, missingAttempts: physical });
    else if (s.known === physical) out[k] = metric(s.sum, 'exact', { knownAttempts: s.known, missingAttempts: 0 });
    else out[k] = metric(s.sum, 'lower_bound', { knownAttempts: s.known, missingAttempts: physical - s.known, reason: 'some attempt usage missing; reported value is a lower bound' });
  }
  out.note = 'input includes cached tokens; uncached input = input - cached; total = input + output; reasoning is included in output and never added twice';
  return out;
}

export function normalizeEvents(events) {
  const errors = [], diagnostics = { rawCount: 0, duplicatesIgnored: 0, conflictingDuplicates: 0 };
  if (!Array.isArray(events)) return { events: [], errors: ['events must be an array'], diagnostics };
  diagnostics.rawCount = events.length;
  const seen = new Map();
  for (const ev of events) {
    if (!ev || typeof ev !== 'object') { errors.push('event must be an object'); continue; }
    const id = ev.id ?? ev.eventId;
    if (typeof id !== 'string' || !id) { errors.push('event id required'); continue; }
    if (seen.has(id)) {
      if (canonicalJson(seen.get(id)) === canonicalJson(ev)) diagnostics.duplicatesIgnored++;
      else { diagnostics.conflictingDuplicates++; errors.push('conflicting duplicate event id ' + id); }
      continue;
    }
    seen.set(id, ev);
  }
  return { events: [...seen.values()], errors, diagnostics };
}

export function receiptsFromEvents(events) {
  const norm = normalizeEvents(events);
  const rawReceipts = [];
  for (const ev of norm.events) {
    const r = ev.receipt ?? (ev.type === 'attempt.receipt' ? ev.payload : null);
    if (r && (ev.type === undefined || ev.type === 'attempt.receipt')) rawReceipts.push(r);
  }
  const rn = normalizeAttemptReceipts(rawReceipts);
  return {
    events: norm.events,
    receipts: rn.receipts,
    errors: [...norm.errors, ...rn.errors],
    diagnostics: {
      rawEventCount: norm.diagnostics.rawCount,
      rawReceiptCount: rn.diagnostics.rawCount,
      duplicatesIgnored: norm.diagnostics.duplicatesIgnored + rn.diagnostics.duplicatesIgnored,
      conflictingDuplicates: norm.diagnostics.conflictingDuplicates + rn.diagnostics.conflictingDuplicates,
      eventDuplicatesIgnored: norm.diagnostics.duplicatesIgnored,
      receiptDuplicatesIgnored: rn.diagnostics.duplicatesIgnored,
      conflictingEventDuplicates: norm.diagnostics.conflictingDuplicates,
      conflictingReceiptDuplicates: rn.diagnostics.conflictingDuplicates,
    },
  };
}

export function adaptRunShledy(rawInput, meta = {}) {
  if (!rawInput || typeof rawInput !== 'object') throw Object.assign(new Error('saved run result must be a JSON object'), { code: 'INVALID_RESULT' });
  const raw = rawInput.result && typeof rawInput.result === 'object' && rawInput.attempts === undefined ? rawInput.result : rawInput;
  if (raw.attempts !== undefined && !Array.isArray(raw.attempts) && raw.attempts !== null) throw Object.assign(new Error('attempts must be an array'), { code: 'INVALID_ATTEMPTS' });
  const normalized = normalizeAttemptReceipts(raw.attempts);
  if (normalized.errors.length) throw Object.assign(new Error('invalid attempt receipts: ' + normalized.errors.join('; ')), { code: 'INVALID_ATTEMPTS', errors: normalized.errors });
  const tokens = aggregateReceiptUsage(normalized.receipts, normalized.diagnostics);
  const statusCounts = {};
  for (const r of normalized.receipts) statusCounts[r.status] = (statusCounts[r.status] || 0) + 1;

  const claimed = raw.tokens && typeof raw.tokens === 'object' ? raw.tokens : null;
  const claimedMismatches = [];
  if (claimed) {
    for (const k of ['input', 'cached', 'output', 'reasoning', 'total']) {
      const c = claimed[k];
      if (typeof c === 'number' && tokens[k].value !== null && c !== tokens[k].value) claimedMismatches.push({ metric: k, claimed: c, recomputed: tokens[k].value, recomputedKind: tokens[k].kind });
    }
  }

  const complete = raw.complete === true;
  const stop = raw.stop ?? null;
  const normal = complete && stop === null;
  let completionStatus = 'incomplete';
  if (normal) completionStatus = 'normal';
  else if (complete) completionStatus = 'error';
  if (typeof stop === 'string') {
    if (/LIMIT|BUDGET|MAX_REQUESTS/i.test(stop)) completionStatus = 'limit';
    else if (/TIMEOUT|DEADLINE|ETIMEDOUT|TIME_LIMIT/i.test(stop)) completionStatus = 'timeout';
    else if (/ABORT|CANCEL/i.test(stop)) completionStatus = 'canceled';
  }
  const completion = meta.completion ? { ...meta.completion, complete: meta.completion.complete ?? complete, stop: meta.completion.stop ?? stop, normal: meta.completion.normal ?? normal } : { complete, stop, normal, status: completionStatus };

  const ignoredClaims = [];
  if (raw.verified !== undefined) ignoredClaims.push({ field: 'verified', value: clone(raw.verified) });
  if (raw.verification !== undefined) ignoredClaims.push({ field: 'verification', value: clone(raw.verification) });

  const harnessIn = meta.harness ?? {};
  const harness = {
    name: harnessIn.name || (typeof meta.product === 'string' ? meta.product : 'shledy'),
    version: String(harnessIn.version || meta.version || 'unspecified'),
    ...(harnessIn.engineVersion || raw.engine ? { engineVersion: harnessIn.engineVersion || raw.engine } : {}),
    ...(harnessIn.revision ? { revision: harnessIn.revision } : {}),
  };
  const runId = String(meta.runId || raw.sessionId || ('saved-' + sha256Hex(canonicalJson({ attempts: raw.attempts ?? null, stop, model: raw.model ?? null })).slice(0, 12)));
  const durationMs = Number.isFinite(meta.durationMs) ? meta.durationMs : (Number.isFinite(raw.timings?.totalMs) ? raw.timings.totalMs : (Number.isFinite(raw.durationMs) ? raw.durationMs : null));
  const outcomeIn = meta.outcome ?? {};
  const outcome = {
    correctness: outcomeIn.correctness ?? 'not_evaluated',
    firstAttempt: outcomeIn.firstAttempt === true,
    regression: outcomeIn.regression === true,
  };
  let verification = { status: 'not_evaluated', source: 'none', note: 'adapter does not trust agent verification claims' };
  if (meta.verification && typeof meta.verification === 'object') {
    const v = clone(meta.verification);
    const trustedSource = ['fixture-judge', 'isolated-judge', 'judge'].includes(v.source);
    if (v.status === 'verified' && !trustedSource) {
      ignoredClaims.push({ field: 'meta.verification', value: clone(meta.verification) });
      verification = { status: 'needs_isolation', source: 'untrusted_meta', reason: 'meta verification=verified requires a trusted judge source (fixture-judge/isolated-judge/judge)' };
    } else verification = v;
  }
  const diagnostics = {
    rawAttemptsCount: normalized.diagnostics.rawCount,
    duplicatesIgnored: normalized.diagnostics.duplicatesIgnored,
    invalidUsageOrdinals: normalized.diagnostics.invalidUsageOrdinals,
    missingAttempts: normalized.diagnostics.missingAttempts === true,
    claimedTokensMismatches: claimedMismatches,
    ignoredAgentClaims: ignoredClaims,
    core070: raw.core070 === undefined ? null : clone(raw.core070),
  };
  return {
    schemaVersion: SCHEMA.runRecord,
    runId, taskId: String(meta.taskId || raw.taskId || 'unmapped-task'),
    mode: meta.mode === 'product' ? 'product' : 'engine',
    suite: String(meta.suite || raw.suite || 'open-070@1.0.0'),
    harness, model: String(meta.model || raw.model || 'unspecified'), effort: String(meta.effort || raw.effort || 'unspecified'),
    permissions: String(meta.permissions || raw.permissions || 'unspecified'),
    outcome, completion, changed: raw.changed === true,
    attempts: { physical: normalized.receipts.length, duplicatesIgnored: normalized.diagnostics.duplicatesIgnored, byStatus: statusCounts },
    tokens, verification, durationMs,
    diagnostics,
    provenance: { adapter: 'runShledy-saved-json/1.0', sourceHash: 'sha256:' + sha256Hex(canonicalJson(raw)) },
  };
}
