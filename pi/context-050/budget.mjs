// Shledy Pi 0.5.0 — soft budget controller for newly added context.
// Pure ESM, no I/O, no module-level mutable state, no text retained.

export const BUDGET_POLICY_VERSION = 'context-050-v1';

const UNIT_TOKENS = 'tokens';
const HEURISTIC_UNIT = 'heuristic-tokens';
const DEFAULT_BYTES_PER_TOKEN = 4;
const BASE_THRESHOLD_BYTES = 4096;
const TIGHT_THRESHOLD_BYTES = 1536;
const ZERO_GUIDANCE_PRESSURE = 999;

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function safeNonNegInt(value, fallback = 0) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return fallback;
  const truncated = Math.trunc(value);
  if (!Number.isSafeInteger(truncated)) return Number.MAX_SAFE_INTEGER;
  return truncated === 0 ? 0 : truncated;
}

function positiveFinite(value, fallback) {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : fallback;
}

function utf8Bytes(text) {
  if (typeof text !== 'string') return 0;
  try {
    return Buffer.byteLength(text, 'utf8');
  } catch {
    return 0;
  }
}

function jsonBytes(value) {
  try {
    const serialized = JSON.stringify(value);
    return typeof serialized === 'string' ? utf8Bytes(serialized) : 0;
  } catch {
    return 0;
  }
}

function addSafe(current, bytes) {
  const next = current + bytes;
  return Number.isSafeInteger(next) && next >= 0 ? next : Number.MAX_SAFE_INTEGER;
}

export function validateUsage(usage) {
  try {
    if (!isRecord(usage)) return null;
    const inputTokens = usage.input_tokens;
    const rawOutputTokens = usage.output_tokens;
    if (!Number.isSafeInteger(inputTokens) || inputTokens <= 0) return null;
    if (!Number.isSafeInteger(rawOutputTokens) || rawOutputTokens < 0) return null;
    const outputTokens = rawOutputTokens === 0 ? 0 : rawOutputTokens;
    const inputDetails = usage.input_tokens_details;
    if (!isRecord(inputDetails)) return null;
    const rawCachedTokens = inputDetails.cached_tokens;
    if (!Number.isSafeInteger(rawCachedTokens) || rawCachedTokens < 0 || rawCachedTokens > inputTokens) return null;
    const cachedTokens = rawCachedTokens === 0 ? 0 : rawCachedTokens;
    let reasoningTokens = null;
    const outputDetails = usage.output_tokens_details;
    if (isRecord(outputDetails)) {
      const reasoning = outputDetails.reasoning_tokens;
      if (Number.isSafeInteger(reasoning) && reasoning >= 0 && reasoning <= outputTokens) {
        reasoningTokens = reasoning === 0 ? 0 : reasoning;
      }
    }
    return {
      inputTokens,
      cachedTokens,
      uncachedTokens: inputTokens - cachedTokens,
      outputTokens,
      reasoningTokens,
      hitShare: cachedTokens / inputTokens,
    };
  } catch {
    return null;
  }
}

export function guidanceFor(input) {
  try {
    if (!isRecord(input)) return null;
    const reusedTokens = input.reusedTokens;
    const targetShare = input.targetShare;
    if (typeof reusedTokens !== 'number' || !Number.isFinite(reusedTokens) || reusedTokens < 0) return null;
    if (typeof targetShare !== 'number' || !Number.isFinite(targetShare) || targetShare <= 0 || targetShare > 1) return null;
    const guidance = reusedTokens * (1 / targetShare - 1);
    if (!Number.isFinite(guidance) || guidance < 0) return null;
    return guidance === 0 ? 0 : guidance;
  } catch {
    return null;
  }
}

export function targetForInput(tokens) {
  return tokens >= 100000 ? 0.99 : tokens >= 32000 ? 0.97 : 0.94;
}

export function deriveBudgetGuidance(input) {
  let args = {};
  try {
    if (isRecord(input)) args = input;
  } catch {
    args = {};
  }
  let receipts = [];
  try {
    if (Array.isArray(args.receipts)) receipts = args.receipts;
  } catch {
    receipts = [];
  }
  let addedBytes = 0;
  try {
    addedBytes = safeNonNegInt(args.addedBytes, 0);
  } catch {
    addedBytes = 0;
  }
  let bytesPerToken = DEFAULT_BYTES_PER_TOKEN;
  try {
    bytesPerToken = positiveFinite(args.bytesPerTokenHeuristic, DEFAULT_BYTES_PER_TOKEN);
  } catch {
    bytesPerToken = DEFAULT_BYTES_PER_TOKEN;
  }
  let used = 0;
  let maxRequests = 0;
  try {
    used = safeNonNegInt(args.used, 0);
    maxRequests = safeNonNegInt(args.maxRequests, 0);
  } catch {
    used = 0;
    maxRequests = 0;
  }

  let observed = null;
  try {
    // Missing usage cannot be replaced with an older turn's measurements.
    const receipt = receipts.at(-1);
    if (isRecord(receipt)) observed = validateUsage(receipt.usage);
  } catch {
    observed = null;
  }

  const heuristic = {
    tokens: addedBytes === 0 ? 0 : Math.ceil(addedBytes / bytesPerToken),
    method: `ceil(utf8-bytes/${bytesPerToken})`,
    realUsage: false,
    unit: HEURISTIC_UNIT,
  };

  const observedSummary = observed ? {
    inputTokens: observed.inputTokens,
    cachedTokens: observed.cachedTokens,
    uncachedTokens: observed.uncachedTokens,
    outputTokens: observed.outputTokens,
    hitShare: observed.hitShare,
  } : null;

  let reusedTokens = null;
  let targetShare = null;
  let guidanceTokens = null;
  if (observed) {
    reusedTokens = observed.cachedTokens;
    // Target the NEXT request. Observed hitShare as a target would
    // algebraically return the last miss count for every nonzero hit.
    targetShare = targetForInput(observed.inputTokens);
    if (reusedTokens > 0 && targetShare > 0) {
      const guidance = guidanceFor({ reusedTokens, targetShare });
      guidanceTokens = typeof guidance === 'number' && Number.isFinite(guidance) && guidance >= 0 ? guidance : null;
    }
  }

  let pressure = null;
  if (typeof guidanceTokens === 'number' && guidanceTokens > 0) {
    pressure = heuristic.tokens / guidanceTokens;
  } else if (guidanceTokens === 0 && addedBytes > 0) {
    pressure = ZERO_GUIDANCE_PRESSURE;
  }
  const posture = pressure !== null && pressure > 1 ? 'tight' : 'normal';

  // Stable reason codes: no-real-usage | no-reuse | zero-guidance | over-guidance | within-guidance.
  let reason;
  if (!observed) reason = 'no-real-usage';
  else if (guidanceTokens === null) reason = 'no-reuse';
  else if (guidanceTokens === 0) reason = 'zero-guidance';
  else if (posture === 'tight') reason = 'over-guidance';
  else reason = 'within-guidance';

  return {
    v: 1,
    policy: BUDGET_POLICY_VERSION,
    observed: observedSummary,
    reusedTokens,
    targetShare,
    guidanceTokens,
    unit: UNIT_TOKENS,
    addedBytes,
    addedHeuristic: heuristic,
    pressure,
    posture,
    remainingRequests: Math.max(0, maxRequests - used),
    reason,
  };
}

export function presentationPolicy(budget, options = {}) {
  let posture = 'normal';
  let hasBudget = false;
  let hasObserved = false;
  let explicit = false;
  try {
    explicit = isRecord(options) ? Boolean(options.explicit) : false;
  } catch {
    explicit = false;
  }
  try {
    hasBudget = isRecord(budget);
    if (hasBudget && budget.posture === 'tight') posture = 'tight';
    if (hasBudget) hasObserved = isRecord(budget.observed);
  } catch {
    hasBudget = false;
    hasObserved = false;
    posture = 'normal';
  }
  if (explicit) return { allow: false, thresholdBytes: null, posture };
  if (!hasBudget || !hasObserved) {
    return { allow: true, thresholdBytes: BASE_THRESHOLD_BYTES, posture: 'normal' };
  }
  if (posture === 'tight') return { allow: true, thresholdBytes: TIGHT_THRESHOLD_BYTES, posture: 'tight' };
  return { allow: true, thresholdBytes: BASE_THRESHOLD_BYTES, posture: 'normal' };
}

export function createTurnLedger(options = {}) {
  let bytesPerToken = DEFAULT_BYTES_PER_TOKEN;
  try {
    if (isRecord(options)) bytesPerToken = positiveFinite(options.bytesPerTokenHeuristic, DEFAULT_BYTES_PER_TOKEN);
  } catch {
    bytesPerToken = DEFAULT_BYTES_PER_TOKEN;
  }

  let assistantItemsBytes = 0;
  let toolOutputBytes = 0;
  let controllerBytes = 0;
  let otherBytes = 0;

  function addAssistantItem(item) {
    const bytes = jsonBytes(item);
    assistantItemsBytes = addSafe(assistantItemsBytes, bytes);
    return bytes;
  }

  function addToolOutput(text) {
    const bytes = typeof text === 'string' ? utf8Bytes(text) : 0;
    toolOutputBytes = addSafe(toolOutputBytes, bytes);
    return bytes;
  }

  function addControllerMessage(message) {
    let bytes;
    if (typeof message === 'string') bytes = utf8Bytes(message);
    else if (message !== null && typeof message === 'object') bytes = jsonBytes(message);
    else bytes = 0;
    controllerBytes = addSafe(controllerBytes, bytes);
    return bytes;
  }

  function addOther(bytes) {
    const normalized = safeNonNegInt(bytes, 0);
    otherBytes = addSafe(otherBytes, normalized);
    return normalized;
  }

  function totals() {
    const totalBytes = addSafe(addSafe(addSafe(assistantItemsBytes, toolOutputBytes), controllerBytes), otherBytes);
    return {
      assistantItemsBytes,
      toolOutputBytes,
      controllerBytes,
      otherBytes,
      totalBytes,
      heuristicTokens: totalBytes === 0 ? 0 : Math.ceil(totalBytes / bytesPerToken),
    };
  }

  function reset() {
    assistantItemsBytes = 0;
    toolOutputBytes = 0;
    controllerBytes = 0;
    otherBytes = 0;
  }

  return { addAssistantItem, addToolOutput, addControllerMessage, addOther, totals, reset };
}
