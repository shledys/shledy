// Adaptive low-progress guidance and compact completion helpers for Shledy Pi 0.4.1.
// Pure, deterministic, dependency-free: no I/O, timers, randomness or project/task names.
//
// Design contract:
// - At most one compact developer message (<= hintMaxBytes, default 220) per round.
// - Hints only fire on measurable stagnation: consecutive rounds without new visible
//   lines or applied edits, repeated edit rejections, or idle rounds after an applied
//   edit. Any new visible line or applied edit resets the stagnation episode and
//   suppresses guidance ("no message while making progress").
// - The advisor never mutates history, never blocks tool calls, never terminates a
//   run, and never pressures an edit when evidence is insufficient: every template is
//   conditional ("edit only if sufficient, else ...", "If no concrete gap remains...").
// - State is plain JSON (snapshot/restore) so resumed sessions keep the hint cap and
//   never repeat an already surfaced hint.

export const HINT_MAX_BYTES = 220;
export const LOOP_STATE_VERSION = 1;
export const LOOP_TRIGGERS = Object.freeze(['stagnant', 'rejected', 'post-edit']);

const DEFAULT_OPTIONS = Object.freeze({
  enabled: true,
  maxRequests: 9,
  goal: 'change',
  maxHints: 3,
  hintMaxBytes: HINT_MAX_BYTES,
  stagnantRounds: 2,
  rejectionRounds: 2,
  rejectionBatch: 2,
  rejectionTotal: 3,
  postEditStagnantRounds: 1,
  minProgressRows: 1,
});

function count(value) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
}

function flag(value) {
  return Boolean(value);
}

function intOption(value, fallback, min = 0) {
  const n = Number(value);
  return Number.isFinite(n) && n >= min ? Math.floor(n) : fallback;
}

function sanitizeCode(code) {
  if (typeof code !== 'string') return '';
  return code.trim().replace(/[^A-Za-z0-9_]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 24);
}

export function utf8ByteLength(text) {
  return Buffer.byteLength(typeof text === 'string' ? text : String(text ?? ''), 'utf8');
}

// Cut on code-point boundaries so multi-byte characters and surrogate pairs stay intact.
export function utf8SafeTruncate(text, maxBytes = HINT_MAX_BYTES) {
  const source = typeof text === 'string' ? text : String(text ?? '');
  const limit = Math.max(0, Math.floor(Number(maxBytes) || 0));
  if (!limit) return '';
  if (utf8ByteLength(source) <= limit) return source;
  let out = '';
  let used = 0;
  for (const ch of source) {
    const bytes = utf8ByteLength(ch);
    if (used + bytes > limit) break;
    out += ch;
    used += bytes;
  }
  return out;
}

// Compact, language-agnostic hint templates. Each is a suggestion with an explicit
// alternative, never a coercion or a claim that an edit is safe.
export function formatLoopHint(trigger, facts = {}, options = {}) {
  const goal = options.goal ?? facts.goal ?? 'change';
  const maxBytes = Math.max(32, intOption(options.hintMaxBytes ?? facts.hintMaxBytes, HINT_MAX_BYTES, 32));
  let text;
  if (trigger === 'rejected') {
    const n = Math.min(99, Math.max(1, count(facts.rejections ?? facts.rejected) || 1));
    const code = sanitizeCode(facts.code ?? facts.rejectionCode);
    text = `${n} edit ${n === 1 ? 'rejection' : 'rejections'}${code ? ` (${code})` : ''}. ` +
      'Use the diagnostic to change the target or evidence; do not repeat the same operation.';
  } else if (trigger === 'post-edit') {
    text = 'Edit applied. If no concrete gap remains, reply with the short result instead of more reads/searches; otherwise read only that gap.';
  } else if (trigger === 'stagnant') {
    const n = Math.min(99, Math.max(1, count(facts.rounds ?? facts.stagnantRounds) || 1));
    const turns = `${n} ${n === 1 ? 'turn' : 'turns'}`;
    text = goal === 'change'
      ? `No new visible lines for ${turns}. Reuse existing evidence: edit only if sufficient, else read one specific missing range/symbol.`
      : `No new visible lines for ${turns}. Reuse existing evidence or read one specific missing range/symbol.`;
  } else {
    throw new Error('UNKNOWN_LOOP_TRIGGER');
  }
  if (utf8ByteLength(text) <= maxBytes) return text;
  return utf8SafeTruncate(text, maxBytes).trimEnd();
}

function normalizeRound(round) {
  const r = round && typeof round === 'object' ? round : {};
  const usedRaw = Number(r.used);
  return {
    used: Number.isFinite(usedRaw) && usedRaw >= 0 ? Math.floor(usedRaw) : null,
    left: r.left === undefined || r.left === null ? null : Number(r.left),
    newRows: count(r.newVisibleRows ?? r.deltaRows),
    applied: count(r.applied ?? r.appliedEdits ?? r.appliedCount),
    rejected: count(r.rejected ?? r.rejectedEdits ?? r.rejectedCount),
    codes: Array.isArray(r.rejectionCodes)
      ? r.rejectionCodes
      : (typeof r.rejectionCode === 'string' ? [r.rejectionCode] : []),
    goal: typeof r.goal === 'string' && r.goal ? r.goal : null,
  };
}

export function isStagnantRound(round, { minProgressRows = 1 } = {}) {
  const obs = normalizeRound(round);
  return obs.applied === 0 && obs.newRows < Math.max(1, intOption(minProgressRows, 1, 1));
}

function pickCode(codes, fallback = '') {
  const tally = new Map();
  for (const raw of codes) {
    const code = sanitizeCode(raw);
    if (!code) continue;
    tally.set(code, (tally.get(code) ?? 0) + 1);
  }
  let best = '';
  let bestCount = 0;
  for (const [code, n] of tally) {
    if (n > bestCount) {
      best = code;
      bestCount = n;
    }
  }
  return best || sanitizeCode(fallback);
}

function emptyState() {
  return {
    v: LOOP_STATE_VERSION,
    rounds: 0,
    hintCount: 0,
    totalHintBytes: 0,
    hints: [],
    stagnant: 0,
    stagnantHinted: false,
    appliedTotal: 0,
    lastAppliedTurn: null,
    postEditIdle: 0,
    postEditHinted: false,
    rejectedStreak: 0,
    rejectedSinceProgress: 0,
    rejectionHinted: false,
    lastRejectionCode: '',
    lastTrigger: null,
    lastHintTurn: null,
  };
}

function intOrNull(value) {
  return Number.isInteger(value) && value >= 0 ? value : null;
}

function hydrateState(saved, config) {
  const state = emptyState();
  if (!saved || typeof saved !== 'object') return state;
  state.rounds = count(saved.rounds);
  state.stagnant = count(saved.stagnant);
  state.stagnantHinted = flag(saved.stagnantHinted);
  state.appliedTotal = count(saved.appliedTotal);
  state.lastAppliedTurn = intOrNull(saved.lastAppliedTurn);
  state.postEditIdle = count(saved.postEditIdle);
  state.postEditHinted = flag(saved.postEditHinted);
  state.rejectedStreak = count(saved.rejectedStreak);
  state.rejectedSinceProgress = count(saved.rejectedSinceProgress);
  state.rejectionHinted = flag(saved.rejectionHinted);
  state.lastRejectionCode = sanitizeCode(saved.lastRejectionCode);
  state.lastTrigger = LOOP_TRIGGERS.includes(saved.lastTrigger) ? saved.lastTrigger : null;
  state.lastHintTurn = intOrNull(saved.lastHintTurn);
  if (config.maxHints > 0 && Array.isArray(saved.hints)) {
    for (const h of saved.hints.slice(-config.maxHints)) {
      if (!h || typeof h !== 'object' || !LOOP_TRIGGERS.includes(h.trigger)) continue;
      state.hints.push({
        turn: intOrNull(h.turn),
        trigger: h.trigger,
        bytes: count(h.bytes),
      });
    }
  }
  state.hintCount = Math.max(count(saved.hintCount), state.hints.length);
  state.totalHintBytes = Math.max(count(saved.totalHintBytes), state.hints.reduce((a, h) => a + h.bytes, 0));
  return state;
}

function resolveLeft(obs, config) {
  if (Number.isFinite(obs.left)) return obs.left;
  if (obs.used !== null) return config.maxRequests - obs.used;
  return null;
}

export function createLoopAdvisor(options = {}) {
  const config = { ...DEFAULT_OPTIONS, ...(options && typeof options === 'object' ? options : {}) };
  config.enabled = flag(config.enabled);
  config.maxHints = Math.max(0, intOption(config.maxHints, DEFAULT_OPTIONS.maxHints, 0));
  config.hintMaxBytes = Math.max(32, intOption(config.hintMaxBytes, HINT_MAX_BYTES, 32));
  config.stagnantRounds = Math.max(1, intOption(config.stagnantRounds, DEFAULT_OPTIONS.stagnantRounds, 1));
  config.rejectionRounds = Math.max(1, intOption(config.rejectionRounds, DEFAULT_OPTIONS.rejectionRounds, 1));
  config.rejectionBatch = Math.max(1, intOption(config.rejectionBatch, DEFAULT_OPTIONS.rejectionBatch, 1));
  config.rejectionTotal = Math.max(1, intOption(config.rejectionTotal, DEFAULT_OPTIONS.rejectionTotal, 1));
  config.postEditStagnantRounds = Math.max(1, intOption(config.postEditStagnantRounds, DEFAULT_OPTIONS.postEditStagnantRounds, 1));
  config.minProgressRows = Math.max(1, intOption(config.minProgressRows, DEFAULT_OPTIONS.minProgressRows, 1));
  config.maxRequests = Math.max(1, intOption(config.maxRequests, DEFAULT_OPTIONS.maxRequests, 1));
  config.goal = typeof config.goal === 'string' && config.goal ? config.goal : DEFAULT_OPTIONS.goal;

  let state = hydrateState(options?.state, config);

  function restore(saved) {
    state = hydrateState(saved, config);
    return api;
  }

  function recordHint(trigger, text, turn) {
    const bytes = utf8ByteLength(text);
    state.hintCount += 1;
    state.totalHintBytes += bytes;
    state.hints.push({ turn, trigger, bytes });
    if (config.maxHints === 0) state.hints = [];
    else if (state.hints.length > config.maxHints) state.hints = state.hints.slice(-config.maxHints);
    state.lastTrigger = trigger;
    state.lastHintTurn = turn;
    return text;
  }

  function advise(round) {
    if (!config.enabled) return null;
    const obs = normalizeRound(round);
    const turn = obs.used !== null ? obs.used : state.rounds + 1;
    const left = resolveLeft(obs, config);
    state.rounds += 1;

    const goal = obs.goal ?? config.goal;
    const progressed = obs.applied > 0 || obs.newRows >= config.minProgressRows;

    if (progressed) {
      if (obs.applied > 0) {
        state.appliedTotal += obs.applied;
        state.lastAppliedTurn = turn;
        state.postEditIdle = 0;
        state.postEditHinted = false;
      } else {
        state.postEditIdle = 0;
      }
      state.stagnant = 0;
      state.stagnantHinted = false;
      state.rejectedStreak = 0;
      state.rejectedSinceProgress = 0;
      state.rejectionHinted = false;
      state.lastRejectionCode = '';
      return null;
    }

    state.stagnant += 1;
    if (obs.rejected > 0) {
      state.rejectedStreak += 1;
      state.rejectedSinceProgress += obs.rejected;
      state.lastRejectionCode = pickCode(obs.codes, state.lastRejectionCode);
      state.postEditIdle = 0;
    } else {
      state.rejectedStreak = 0;
      if (state.appliedTotal > 0) state.postEditIdle += 1;
    }

    // Track state on every round, but surface at most one message and only when a
    // further request exists (left > 0) and the session hint cap allows it.
    const canSurface = state.hintCount < config.maxHints &&
      (left === null || !Number.isFinite(left) || left > 0);
    if (!canSurface) return null;

    // 1) Repeated rejections: new diagnostic information; change of approach.
    if (obs.rejected > 0 && !state.rejectionHinted &&
        (state.rejectedStreak >= config.rejectionRounds ||
         obs.rejected >= config.rejectionBatch ||
         state.rejectedSinceProgress >= config.rejectionTotal)) {
      const text = formatLoopHint('rejected', {
        rejections: state.rejectedSinceProgress,
        code: state.lastRejectionCode,
        goal,
      }, config);
      state.rejectionHinted = true;
      state.stagnantHinted = true;
      return recordHint('rejected', text, turn);
    }

    // 2) Idle after an applied edit: suggest finishing only if nothing concrete is missing.
    if (goal === 'change' && state.appliedTotal > 0 && obs.rejected === 0 &&
        state.rejectedSinceProgress === 0 &&
        state.postEditIdle >= config.postEditStagnantRounds &&
        !state.postEditHinted && !state.stagnantHinted) {
      const text = formatLoopHint('post-edit', {}, config);
      state.postEditHinted = true;
      state.stagnantHinted = true;
      return recordHint('post-edit', text, turn);
    }

    // 3) Measurable stagnation: consecutive rounds without new visible lines or edits.
    if (state.stagnant >= config.stagnantRounds && !state.stagnantHinted && obs.rejected === 0) {
      const text = formatLoopHint('stagnant', { rounds: state.stagnant, goal }, config);
      state.stagnantHinted = true;
      return recordHint('stagnant', text, turn);
    }

    return null;
  }

  function snapshot() {
    return {
      v: LOOP_STATE_VERSION,
      rounds: state.rounds,
      hintCount: state.hintCount,
      totalHintBytes: state.totalHintBytes,
      hints: state.hints.map(h => ({ ...h })),
      stagnant: state.stagnant,
      stagnantHinted: state.stagnantHinted,
      appliedTotal: state.appliedTotal,
      lastAppliedTurn: state.lastAppliedTurn,
      postEditIdle: state.postEditIdle,
      postEditHinted: state.postEditHinted,
      rejectedStreak: state.rejectedStreak,
      rejectedSinceProgress: state.rejectedSinceProgress,
      rejectionHinted: state.rejectionHinted,
      lastRejectionCode: state.lastRejectionCode,
      lastTrigger: state.lastTrigger,
      lastHintTurn: state.lastHintTurn,
    };
  }

  function stats() {
    return {
      hints: state.hintCount,
      bytes: state.totalHintBytes,
      triggers: state.hints.map(h => h.trigger),
      hintLog: state.hints.map(h => ({ ...h })),
      rounds: state.rounds,
      appliedEdits: state.appliedTotal,
      stagnationRounds: state.stagnant,
      rejectionRounds: state.rejectedStreak,
      postEditHinted: state.postEditHinted,
      lastTrigger: state.lastTrigger,
    };
  }

  const api = { advise, snapshot, restore, stats };
  return api;
}

function trimSummaryInput(text) {
  return text
    .replace(/\r\n?/g, '\n')
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '')
    .replace(/\s+/gu, ' ')
    .trim();
}

function cutToLimits(text, maxChars, maxBytes) {
  let out = '';
  let chars = 0;
  let bytes = 0;
  for (const ch of text) {
    const b = utf8ByteLength(ch);
    if (chars + 1 > maxChars || bytes + b > maxBytes) break;
    out += ch;
    chars += 1;
    bytes += b;
  }
  return out;
}

function lastSentenceCut(text) {
  let last = -1;
  for (const match of text.matchAll(/[.!?。！？](?=\s|$)/gu)) last = match.index;
  if (last <= 0) return '';
  return text.slice(0, last).trimEnd();
}

function lastWordCut(text) {
  const match = /\s+/gu;
  let last = -1;
  for (const m of text.matchAll(match)) last = m.index;
  if (last <= 0) return '';
  return text.slice(0, last).trimEnd();
}

// Collapse whitespace/control noise and bound a finalSummary to char/byte limits.
// Deterministic, UTF-8 safe, word/sentence aware; never invents or rewrites content.
export function compactFinalSummary(text, { maxChars = 600, maxBytes = 1800 } = {}) {
  if (typeof text !== 'string') return null;
  const charLimit = Math.max(1, Math.floor(Number(maxChars) || 600));
  const byteLimit = Math.max(1, Math.floor(Number(maxBytes) || 1800));
  const clean = trimSummaryInput(text);
  if (!clean) return null;
  if ([...clean].length <= charLimit && utf8ByteLength(clean) <= byteLimit) return clean;
  if (charLimit === 1 || byteLimit <= 3) return cutToLimits(clean, charLimit, byteLimit).trimEnd();
  const budgetChars = charLimit - 1;
  const budgetBytes = byteLimit - 3;
  let cut = cutToLimits(clean, budgetChars, budgetBytes);
  const minKeep = Math.min(cut.length, Math.floor(budgetChars * 0.5));
  const sentence = lastSentenceCut(cut);
  if (sentence && sentence.length >= minKeep) cut = sentence;
  else {
    const word = lastWordCut(cut);
    if (word && word.length >= minKeep) cut = word;
  }
  cut = cut.trimEnd().replace(/[.,;:!?…]+$/u, '').trimEnd();
  return cut ? `${cut}…` : '…';
}
