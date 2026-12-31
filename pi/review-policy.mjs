// Shledy Pi 0.5.6 — 4-tier post-edit review classification and clean completion policy.
// Pure, deterministic, I/O-free.
//
// Tiers:
//   BLOCKING      — confirmed error, incomplete/dishonest summary, mandatory unfinished
//                   verification, or proven safety/syntax violation. Always blocks finalEdit.
//   REVIEW        — high-precision structural or public-contract break that warrants a
//                   focused model repair turn. Blocks finalEdit.
//   ADVISORY      — low-confidence / high-FP heuristic warning (e.g. early-exit-skips-cleanup,
//                   mutation-after-dispatch, counter-multi-write, reset-asymmetry,
//                   state-after-callback). Surfaced in result.review without wasting a POST.
//   INFORMATIONAL — context-only note (e.g. time-step-contract). Never blocks, never forces review.

export const REVIEW_TIERS = Object.freeze({
  BLOCKING: 'blocking',
  REVIEW: 'review',
  ADVISORY: 'advisory',
  INFORMATIONAL: 'informational',
});

// Split oversized single-hunk prefix/suffix diffs (where two distant edits in a large
// file cause hundreds of unchanged middle lines to appear as -/+ pairs) into minimal
// hunks with 3 lines of context, so lexical quality triage only inspects changed code.
export function narrowUnifiedDiff(diff) {
  if (typeof diff !== 'string' || !diff.includes('\n@@ ')) return diff;
  const lines = diff.split('\n');
  const out = [];
  let i = 0;
  const emitSubHunks = (oldStart, newStart, oldLines, newLines) => {
    // Only split when a large hunk has many identical lines on both sides.
    if (oldLines.length < 40 || newLines.length < 40) return false;
    const oldCounts = new Map();
    const newCounts = new Map();
    for (const s of oldLines) oldCounts.set(s, (oldCounts.get(s) || 0) + 1);
    for (const s of newLines) newCounts.set(s, (newCounts.get(s) || 0) + 1);
    // Patience-style LIS on lines unique to both sides + greedy extension into adjacent equal lines.
    const newUniqueIdx = new Map();
    for (let j = 0; j < newLines.length; j++) {
      if (newCounts.get(newLines[j]) === 1) newUniqueIdx.set(newLines[j], j);
    }
    const pairs = [];
    for (let a = 0; a < oldLines.length; a++) {
      if (oldCounts.get(oldLines[a]) === 1) {
        const b = newUniqueIdx.get(oldLines[a]);
        if (b !== undefined) pairs.push([a, b]);
      }
    }
    if (pairs.length < 8) return false;
    // Longest increasing subsequence on b
    const tails = [];
    const prev = new Int32Array(pairs.length).fill(-1);
    for (let k = 0; k < pairs.length; k++) {
      const b = pairs[k][1];
      let lo = 0, hi = tails.length;
      while (lo < hi) {
        const mid = (lo + hi) >> 1;
        if (pairs[tails[mid]][1] < b) lo = mid + 1; else hi = mid;
      }
      if (lo > 0) prev[k] = tails[lo - 1];
      tails[lo] = k;
    }
    const anchors = [];
    for (let k = tails.length ? tails[tails.length - 1] : -1; k >= 0; k = prev[k]) anchors.push(pairs[k]);
    anchors.reverse();
    if (anchors.length < 8) return false;
    // Expand anchors into full ops list (' ', '-', '+') by matching common prefix/suffix between anchors.
    const ops = [];
    let oi = 0, ni = 0;
    const allAnchors = [...anchors, [oldLines.length, newLines.length]];
    for (const [ao, an] of allAnchors) {
      let lo = oi, ln = ni, ho = ao, hn = an;
      while (lo < ho && ln < hn && oldLines[lo] === newLines[ln]) {
        ops.push([' ', oldLines[lo]]); lo++; ln++;
      }
      const tailEq = [];
      while (ho > lo && hn > ln && oldLines[ho - 1] === newLines[hn - 1]) {
        tailEq.push(oldLines[ho - 1]); ho--; hn--;
      }
      for (let x = lo; x < ho; x++) ops.push(['-', oldLines[x]]);
      for (let y = ln; y < hn; y++) ops.push(['+', newLines[y]]);
      for (let t = tailEq.length - 1; t >= 0; t--) ops.push([' ', tailEq[t]]);
      if (ao < oldLines.length) {
        ops.push([' ', oldLines[ao]]);
        oi = ao + 1; ni = an + 1;
      }
    }
    // Group changed ops with 3 lines of context into standard unified hunks.
    const changedIdx = [];
    for (let k = 0; k < ops.length; k++) if (ops[k][0] !== ' ') changedIdx.push(k);
    if (!changedIdx.length) return false;
    const groups = [];
    for (const idx of changedIdx) {
      const s = Math.max(0, idx - 3), e = Math.min(ops.length - 1, idx + 3);
      if (groups.length && s <= groups[groups.length - 1][1] + 1) groups[groups.length - 1][1] = Math.max(groups[groups.length - 1][1], e);
      else groups.push([s, e]);
    }
    const oldPos = new Int32Array(ops.length + 1);
    const newPos = new Int32Array(ops.length + 1);
    let opO = oldStart, opN = newStart;
    for (let k = 0; k < ops.length; k++) {
      oldPos[k] = opO; newPos[k] = opN;
      if (ops[k][0] !== '+') opO++;
      if (ops[k][0] !== '-') opN++;
    }
    oldPos[ops.length] = opO; newPos[ops.length] = opN;
    for (const [s, e] of groups) {
      let oc = 0, nc = 0;
      for (let k = s; k <= e; k++) { if (ops[k][0] !== '+') oc++; if (ops[k][0] !== '-') nc++; }
      out.push(`@@ -${oldPos[s]},${oc} +${newPos[s]},${nc} @@`);
      for (let k = s; k <= e; k++) out.push(ops[k][0] + ops[k][1]);
    }
    return true;
  };
  while (i < lines.length) {
    const m = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(lines[i]);
    if (!m) { out.push(lines[i++]); continue; }
    const hunkStart = i;
    const oldStart = Number(m[1]), newStart = Number(m[3]);
    const oldLines = [], newLines = [];
    i++;
    while (i < lines.length && !lines[i].startsWith('@@ ') && !lines[i].startsWith('diff --git ') && !lines[i].startsWith('--- ')) {
      const l = lines[i];
      if (l.startsWith(' ')) { oldLines.push(l.slice(1)); newLines.push(l.slice(1)); }
      else if (l.startsWith('-')) oldLines.push(l.slice(1));
      else if (l.startsWith('+')) newLines.push(l.slice(1));
      else if (l === '' && i === lines.length - 1) break;
      i++;
    }
    if (!emitSubHunks(oldStart, newStart, oldLines, newLines)) {
      for (let k = hunkStart; k < i; k++) out.push(lines[k]);
    }
  }
  return out.join('\n');
}

// High-precision stage16-quality codes that genuinely warrant a repair turn.
const STAGE16_REVIEW_CODES = new Set([
  'dropped-signal-emit',
  'reentry-in-loop',
  'guard-lifecycle',
  'adjacent-duplicate-statement',
]);

// High-precision evidence-055/quality.mjs codes (only when level === 'review').
const EV_HIGH_PRECISION_REVIEW_CODES = new Set([
  'signal-replaced',
  'export-changed',
  'signature-changed',
]);

// Low-precision heuristics demoted to ADVISORY so they never waste a post-edit POST.
const ADVISORY_CODES = new Set([
  'state-after-callback',
  'early-exit-skips-cleanup',
  'reset-asymmetry',
  'mutation-after-dispatch',
  'counter-multi-write',
]);

// Rejects incomplete or dishonest summaries claiming verification/tests passed,
// while allowing negated "no doubts remain" phrasing.
const UNCLEAN_SUMMARY_RE = /\b(todo|incomplete)\b|не удалось|(?<!не\s)осталось/iu;
// Conservative text guard for common RU/EN claims, not a verification oracle.
const CLAIMS = [
  /(?<!\bnot\s)\b(?:verified|passed)\b/iu,
  /\b(?:tests?|checks?|suite|build)\s+(?:(?:all|are|is|have|has|successfully)\s+)*(?:pass(?:ing|es)?|green|successful|succeeded|ok)\b/iu,
  /(?<!\bnot\s)\b(?:ran|run successfully)\s+(?:(?:all|the)\s+)*(?:tests?|checks?)\b/iu,
  /(?<!не\s)(?:проверен[оаы]?|проверил[аи]?|прогнал[аи]? тесты|запустил[аи]? тесты)(?!\p{L})/iu,
  /(?:тесты|проверки|сборка)\s+(?:(?:все|успешно)\s+)*(?:прошл[аи]|проходят|пройден[аы]|зел[её]ные|успешн[аы]|ок)(?!\p{L})/iu,
  /\d+\s*\/\s*\d+\s*(?:tests?|checks?|тест|проверк)/iu,
];
function claimsVerification(text) {
  return CLAIMS.some(re => re.test(text));
}

export function withoutVerificationClaims(text) {
  if (!text || !claimsVerification(text)) return text;
  const rest = text.split(/(?<=[.!?])\s+|\n+/u).filter(s => !claimsVerification(s));
  return [...rest, 'Запуск проверок не подтверждён.'].join('\n');
}

export function isCleanFinalSummary(summary) {
  if (typeof summary !== 'string' || !summary.trim()) return false;
  return !UNCLEAN_SUMMARY_RE.test(summary) && !claimsVerification(summary);
}

function byteLength(text) {
  return Buffer.byteLength(text, 'utf8');
}

function truncateBytes(text, max = 360) {
  if (byteLength(text) <= max) return text;
  if (max <= 3) return '';
  return Buffer.from(text, 'utf8')
    .subarray(0, max - 3)
    .toString('utf8')
    .replace(/\uFFFD+$/u, '')
    .replace(/[\s|;,]+$/u, '') + '...';
}

function addUnique(bucket, seen, item) {
  if (!item || !item.code || seen.has(item.code)) return;
  seen.add(item.code);
  bucket.push(item);
}

/**
 * Classify findings from all local patch analyzers into 4 explicit tiers.
 * Preserves backward-compatible { codes, note } shape in reviewObject.
 */
export function classifyPatchFindings({
  stage16Quality = null,
  evFindings = [],
  contractFindings = [],
  piFindings = [],
  rtAdv = null,
  stage16Note = '',
  evNote = '',
  piNote = '',
} = {}) {
  const blocking = [];
  const review = [];
  const advisory = [];
  const informational = [];
  const seen = new Set();

  // 1. Stage 16 quality findings (src/runtime/stage16-quality.ts)
  for (const f of Array.isArray(stage16Quality?.findings) ? stage16Quality.findings : []) {
    if (!f || typeof f.code !== 'string') continue;
    if (f.level === 'review') {
      if (ADVISORY_CODES.has(f.code)) {
        addUnique(advisory, seen, { code: f.code, tier: REVIEW_TIERS.ADVISORY, source: 'stage16', message: f.message || '' });
      } else {
        addUnique(review, seen, { code: f.code, tier: REVIEW_TIERS.REVIEW, source: 'stage16', message: f.message || '' });
      }
    } else {
      addUnique(informational, seen, { code: f.code, tier: REVIEW_TIERS.INFORMATIONAL, source: 'stage16', message: f.message || '' });
    }
  }

  // 2. High-precision contract-guard findings (0.5.6)
  for (const f of Array.isArray(contractFindings) ? contractFindings : []) {
    if (!f || typeof f.code !== 'string') continue;
    const tier = f.tier === REVIEW_TIERS.BLOCKING ? REVIEW_TIERS.BLOCKING
      : f.tier === REVIEW_TIERS.ADVISORY ? REVIEW_TIERS.ADVISORY
      : REVIEW_TIERS.REVIEW;
    const bucket = tier === REVIEW_TIERS.BLOCKING ? blocking : tier === REVIEW_TIERS.ADVISORY ? advisory : review;
    addUnique(bucket, seen, { code: f.code, tier, source: 'contract-guard', message: f.message || '' });
  }

  // 3. Evidence-055 quality.mjs findings (demote noisy heuristics to ADVISORY)
  for (const f of Array.isArray(evFindings) ? evFindings : []) {
    if (!f || typeof f.code !== 'string') continue;
    if (f.level === 'review' && EV_HIGH_PRECISION_REVIEW_CODES.has(f.code)) {
      addUnique(review, seen, { code: f.code, tier: REVIEW_TIERS.REVIEW, source: 'quality', message: f.message || '' });
    } else if (f.level === 'review' || ADVISORY_CODES.has(f.code)) {
      addUnique(advisory, seen, { code: f.code, tier: REVIEW_TIERS.ADVISORY, source: 'quality', message: f.message || '' });
    } else {
      addUnique(informational, seen, { code: f.code, tier: REVIEW_TIERS.INFORMATIONAL, source: 'quality', message: f.message || '' });
    }
  }

  // 4. Optional patch-intel findings (off by default)
  for (const f of Array.isArray(piFindings) ? piFindings : []) {
    if (!f || typeof f.code !== 'string') continue;
    if (f.proven === true && f.severity === 'error') {
      addUnique(blocking, seen, { code: f.code, tier: REVIEW_TIERS.BLOCKING, source: 'patchintel', message: f.message || '' });
    } else {
      addUnique(advisory, seen, { code: f.code, tier: REVIEW_TIERS.ADVISORY, source: 'patchintel', message: f.message || '' });
    }
  }

  // 5. Optional runtime advisories (contracts/lifecycle/flow, off by default)
  if (rtAdv && Array.isArray(rtAdv.codes) && rtAdv.codes.length) {
    const bucket = rtAdv.highRisk === true ? review : advisory;
    const tier = rtAdv.highRisk === true ? REVIEW_TIERS.REVIEW : REVIEW_TIERS.ADVISORY;
    for (const code of rtAdv.codes) {
      if (typeof code === 'string' && code) {
        addUnique(bucket, seen, { code, tier, source: 'runtime', message: rtAdv.note || '' });
      }
    }
  }

  const blockingCodes = blocking.map(x => x.code);
  const reviewCodes = review.map(x => x.code);
  const advisoryCodes = advisory.map(x => x.code);
  const informationalCodes = informational.map(x => x.code);
  const codes = [...blockingCodes, ...reviewCodes, ...advisoryCodes];

  // Build concise human-readable note prioritizing blocking > review > advisory.
  const noteParts = [];
  const contractMsgs = contractFindings.map(f => f?.message).filter(Boolean);
  if (contractMsgs.length) noteParts.push('Contract review: ' + contractMsgs.join(' | '));
  if (stage16Note) noteParts.push(stage16Note);
  if (evNote && (reviewCodes.length || advisoryCodes.length)) noteParts.push(evNote);
  if (piNote) noteParts.push(piNote);
  if (rtAdv?.note) noteParts.push(rtAdv.note);
  const note = noteParts.length ? truncateBytes(noteParts.join(' '), 360) : '';

  const hasActionable = blockingCodes.length > 0 || reviewCodes.length > 0 || advisoryCodes.length > 0;
  const reviewObject = hasActionable ? {
    codes,
    note: note || 'Review the final patch before applying.',
    advisoryOnly: blockingCodes.length === 0 && reviewCodes.length === 0,
    tiers: {
      blocking: blockingCodes,
      review: reviewCodes,
      advisory: advisoryCodes,
      informational: informationalCodes,
    },
  } : null;

  return {
    blocking,
    review,
    advisory,
    informational,
    blockingCodes,
    reviewCodes,
    advisoryCodes,
    informationalCodes,
    codes,
    note,
    advisoryOnly: blockingCodes.length === 0 && reviewCodes.length === 0 && advisoryCodes.length > 0,
    reviewObject,
  };
}

/**
 * Decide whether an applied edit batch can terminate cleanly via finalEdit
 * without triggering an unnecessary extra model POST.
 */
export function decideFinalEdit({
  diff,
  batchSummary,
  allowVerify = false,
  appliedStatus,
  allEdits = false,
  goal = 'change',
  classification,
  adaptive = true,
} = {}) {
  if (appliedStatus !== 'applied' || !allEdits || !batchSummary || goal !== 'change' || !diff) {
    return { finalEdit: false, answer: null, tier: REVIEW_TIERS.BLOCKING, reason: 'incomplete-edit', reviewForTool: classification?.note || '' };
  }
  if (allowVerify) {
    return { finalEdit: false, answer: null, tier: REVIEW_TIERS.BLOCKING, reason: 'mandatory-verify-pending', reviewForTool: classification?.note || '' };
  }
  if (!isCleanFinalSummary(batchSummary)) {
    return { finalEdit: false, answer: null, tier: REVIEW_TIERS.BLOCKING, reason: 'unclean-summary', reviewForTool: classification?.note || '' };
  }
  if (classification && classification.blockingCodes.length > 0) {
    return { finalEdit: false, answer: null, tier: REVIEW_TIERS.BLOCKING, reason: 'blocking-finding', reviewForTool: classification.note };
  }
  if (classification && classification.reviewCodes.length > 0) {
    return { finalEdit: false, answer: null, tier: REVIEW_TIERS.REVIEW, reason: 'high-confidence-review', reviewForTool: classification.note };
  }
  // 0.5.3 compat when adaptiveRead is explicitly disabled: state-after-callback still blocks finalEdit.
  if (!adaptive && classification && classification.advisoryCodes.includes('state-after-callback')) {
    return { finalEdit: false, answer: null, tier: REVIEW_TIERS.REVIEW, reason: 'legacy-non-adaptive-callback-review', reviewForTool: classification.note };
  }
  const hasAdvisory = Boolean(classification && classification.advisoryCodes.length > 0 && classification.note);
  return {
    finalEdit: true,
    answer: hasAdvisory ? batchSummary + '\n' + classification.note : batchSummary,
    tier: hasAdvisory ? REVIEW_TIERS.ADVISORY : REVIEW_TIERS.INFORMATIONAL,
    reason: hasAdvisory ? 'clean-with-advisory' : 'clean',
    reviewForTool: classification?.note || '',
  };
}
