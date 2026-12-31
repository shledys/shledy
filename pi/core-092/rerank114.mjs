// Shledy 0.11.4 Mechanism 4: Local context reranker over authorized Rust/snapshot candidates.
// Extracts 12 structural/lexical/graph/cost/novelty features, applies MMR duplicate suppression,
// preserves mandatory & explicitly requested spans, and falls back to the previous order on weak signal.
// NEVER authorizes editing unread code or mutates writable scope.

import {DETERMINISTIC_WEIGHTS, FEATURE_NAMES, TRAINED_WEIGHTS} from './rerank114-weights.mjs';

const BOILERPLATE_RE = /(?:^|\/)(?:license|copying|notice|changelog|history|security|contributing|code_of_conduct)/i;
const TEST_RE = /(?:^|\/)(?:tests?|spec|__tests__)\/|(?:^|\/)test_|\.(?:test|spec)\.[^.]+$|_test\.go$/i;
const WEAK_SIGNAL_THRESHOLD = 0.25;

function tokenizeSet(text) {
  const set = new Set();
  const matches = text.slice(0, 6000).match(/[A-Za-z_]\w{2,40}/g);
  if (matches) {
    for (let i = 0; i < matches.length && set.size < 96; i++) {
      set.add(matches[i].toLowerCase());
    }
  }
  return set;
}

function jaccard(a, b) {
  if (!a.size || !b.size) return 0;
  let inter = 0;
  for (const x of a) if (b.has(x)) inter++;
  const union = a.size + b.size - inter;
  return union > 0 ? inter / union : 0;
}

/**
 * Compute base (static, pre-selection) features for each candidate span.
 */
export function extractBaseFeatures(cand, {terms, quoted, taskLower, writableSet, ambiguous}) {
  const path = cand.path;
  const text = cand.text ?? '';
  const bytes = cand.bytes ?? Buffer.byteLength(text, 'utf8');
  const gf = cand.graph ?? {};
  const tokens = tokenizeSet(text);
  const name = cand.name ?? '';
  const symbols = [...new Set([name, ...(gf.symbols ?? [])].filter(Boolean))];

  let reqExact = 0;
  for (const s of symbols) {
    if (quoted.has(s)) { reqExact = 1; break; }
    if (terms.has(s)) reqExact = Math.max(reqExact, 0.75);
  }
  if (reqExact < 1 && taskLower.includes(path.toLowerCase())) reqExact = 1;

  let termHits = 0;
  const termTotal = Math.min(terms.size, 24) || 1;
  let checked = 0;
  for (const t of terms) {
    if (++checked > 24) break;
    if (tokens.has(t.toLowerCase())) termHits++;
  }
  const reqTerm = Math.min(1, termHits / Math.min(termTotal, 6));

  const role = cand.role ?? 'related';
  const isDef = (role === 'definition' || gf.isDef) ? 1 : 0;

  const callLinks = (gf.writableCallers ?? 0) + (gf.writableCallees ?? 0);
  const callGraph = Math.min(
    1,
    (role === 'caller' || role === 'callee' ? 0.65 : 0) + Math.min(0.65, callLinks * 0.35)
  );

  const importExport = Math.min(
    1,
    (role === 'import' ? 0.7 : 0) +
      (gf.exported ? 0.35 : 0) +
      (gf.importedByWritable ? 0.45 : 0)
  );

  const consumer = Math.min(
    1,
    (gf.importsWritable ? 0.55 : 0) + Math.min(0.55, (gf.consumerCount ?? 0) * 0.25)
  );

  const isWritable = writableSet.has(path);
  const neighborChange = isWritable ? 1 : (gf.importedByWritable || gf.importsWritable ? 0.55 : 0);

  const uncertainty = ambiguous && (callGraph > 0 || importExport > 0 || consumer > 0) ? 1 : 0;
  const costLog = Math.min(1, Math.log2(1 + Math.max(0, bytes) / 256) / 6);

  let boilerplate = 0;
  if (BOILERPLATE_RE.test(path)) boilerplate = 1;
  else if (!isWritable && TEST_RE.test(path) && !/\b(?:test|тест)\b/iu.test(taskLower)) boilerplate = 0.75;
  else if (cand.doc && !isWritable && reqExact === 0 && reqTerm < 0.25) boilerplate = 0.6;

  return {
    tokens,
    bytes,
    explicit: Boolean(cand.explicit || taskLower.includes(path.toLowerCase()) || (name && quoted.has(name))),
    mandatory: Boolean(cand.mandatory),
    features: {
      reqExact,
      reqTerm,
      isDef,
      callGraph,
      importExport,
      consumer,
      neighborChange,
      uncertainty,
      novelty: 1,
      costLog,
      dupOverlap: 0,
      boilerplate,
    },
  };
}

export function scoreFeatures(features, model) {
  let z = model.bias ?? 0;
  for (const name of FEATURE_NAMES) {
    z += (model.weights[name] ?? 0) * (features[name] ?? 0);
  }
  return 1 / (1 + Math.exp(-Math.max(-20, Math.min(20, z))));
}

/**
 * Rerank authorized candidate spans using greedy MMR (novelty + duplicate suppression) while
 * preserving mandatory & explicit spans and falling back cleanly when signal is weak.
 */
export function rerankCandidates(candidates, {
  task = '',
  terms = new Set(),
  quoted = new Set(),
  writable = [],
  ambiguous = false,
  mode = TRAINED_WEIGHTS.activeMode === 'trained' ? 'trained' : 'deterministic',
  modelOverride = null,
  maxItems = 48,
} = {}) {
  const t0 = performance.now();
  if (!Array.isArray(candidates) || candidates.length === 0) {
    return {
      ranked: [],
      mode,
      version: modelOverride?.version ?? (mode === 'trained' ? TRAINED_WEIGHTS.version : DETERMINISTIC_WEIGHTS.version),
      fallback: 'empty',
      ms: +(performance.now() - t0).toFixed(3),
    };
  }
  const model = modelOverride ?? (mode === 'trained' ? TRAINED_WEIGHTS : DETERMINISTIC_WEIGHTS);
  const writableSet = new Set(writable);
  const taskLower = task.toLowerCase();

  const prepared = candidates.map((cand, index) => {
    const info = extractBaseFeatures(cand, {terms, quoted, taskLower, writableSet, ambiguous});
    const baseScore = scoreFeatures(info.features, model);
    const signalStrength =
      info.features.reqExact +
      info.features.reqTerm +
      info.features.callGraph +
      info.features.importExport +
      info.features.consumer;
    return {cand, index, info, baseScore, signalStrength};
  });

  // Weak-signal fallback: preserve safe previous order when no candidate has meaningful task/graph signal.
  const maxSignal = Math.max(...prepared.map(p => p.signalStrength));
  if (maxSignal < WEAK_SIGNAL_THRESHOLD) {
    return {
      ranked: prepared.slice(0, maxItems).map(p => ({
        ...p.cand,
        rerankScore: p.cand.score ?? 0,
        features: p.info.features,
      })),
      mode,
      version: model.version,
      fallback: 'weak-signal',
      ms: +(performance.now() - t0).toFixed(3),
    };
  }

  // Greedy MMR selection updating novelty & dupOverlap dynamically against already-selected spans.
  const remaining = prepared.slice();
  const selected = [];
  const coveredTokens = new Set();
  const selectedTokenSets = [];

  while (remaining.length > 0 && selected.length < maxItems) {
    let bestIdx = 0;
    let bestScore = -Infinity;
    let bestFeatures = null;

    for (let i = 0; i < remaining.length; i++) {
      const item = remaining[i];
      const toks = item.info.tokens;
      let unseen = 0;
      for (const t of toks) if (!coveredTokens.has(t)) unseen++;
      const novelty = toks.size > 0 ? unseen / toks.size : 0.5;
      let maxDup = 0;
      for (const prev of selectedTokenSets) {
        const j = jaccard(toks, prev);
        if (j > maxDup) maxDup = j;
      }
      const f = {
        ...item.info.features,
        novelty,
        dupOverlap: maxDup,
      };
      let sc = scoreFeatures(f, model);
      // Preserve mandatory and explicitly requested items at the top without distorting underlying features.
      if (item.info.mandatory) sc += 2.0;
      else if (item.info.explicit) sc += 0.65;
      if (sc > bestScore || (sc === bestScore && item.index < remaining[bestIdx].index)) {
        bestScore = sc;
        bestIdx = i;
        bestFeatures = f;
      }
    }

    const picked = remaining.splice(bestIdx, 1)[0];
    for (const t of picked.info.tokens) coveredTokens.add(t);
    selectedTokenSets.push(picked.info.tokens);
    selected.push({
      ...picked.cand,
      rerankScore: +bestScore.toFixed(5),
      features: bestFeatures,
    });
  }

  return {
    ranked: selected,
    mode,
    version: model.version,
    fallback: null,
    ms: +(performance.now() - t0).toFixed(3),
  };
}
