// Usage accounting for the Shledy 0.9 Alpha shell. Pure functions: no I/O, no env, no mutation.

const UNKNOWN_FIELDS = Object.freeze(['input', 'cached', 'output', 'reasoning']);

function isCount(v) {
  return typeof v === 'number' && Number.isSafeInteger(v) && v >= 0;
}

function readRawCount(raw, snakeKey, camelKey) {
  if (!raw || typeof raw !== 'object') return null;
  const snake = raw[snakeKey];
  if (snake !== undefined) return isCount(snake) ? snake : null;
  return isCount(raw[camelKey]) ? raw[camelKey] : null;
}

function readRawDetail(raw, containerKey, detailKey, camelKey) {
  if (!raw || typeof raw !== 'object') return null;
  const box = raw[containerKey];
  if (box && typeof box === 'object') {
    const v = box[detailKey];
    if (v !== undefined) return isCount(v) ? v : null;
  }
  return isCount(raw[camelKey]) ? raw[camelKey] : null;
}

export function emptyLedger() {
  return {
    v: 1,
    physicalPosts: null,
    attempts: 0,
    usageKnown: false,
    input: null,
    cached: null,
    uncached: null,
    output: null,
    reasoning: null,
    total: null,
    cachePercent: null,
    unknown: [...UNKNOWN_FIELDS],
  };
}

export function normalizeUsage(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { input: null, cached: null, uncached: null, output: null, reasoning: null, total: null };
  }
  const input = readRawCount(raw, 'input_tokens', 'input');
  const output = readRawCount(raw, 'output_tokens', 'output');
  let cached = readRawDetail(raw, 'input_tokens_details', 'cached_tokens', 'cached');
  let reasoning = readRawDetail(raw, 'output_tokens_details', 'reasoning_tokens', 'reasoning');
  if (cached !== null && (input === null || cached > input)) cached = null;
  if (reasoning !== null && (output === null || reasoning > output)) reasoning = null;
  const uncached = input !== null && cached !== null ? input - cached : null;
  const total = input !== null && output !== null ? input + output : null;
  return { input, cached, uncached, output, reasoning, total };
}

export function aggregateAttempts(attempts, options = {}) {
  const list = Array.isArray(attempts) ? attempts : [];
  const normalized = list.map((a) => normalizeUsage(a && typeof a === 'object' ? a.usage : null));

  const sumField = (key) => {
    if (!normalized.length) return null;
    let sum = 0;
    for (const u of normalized) {
      const v = u[key];
      if (!isCount(v)) return null;
      sum += v;
    }
    return sum;
  };

  const input = sumField('input');
  const cached = sumField('cached');
  const output = sumField('output');
  const reasoning = sumField('reasoning');
  const uncached = sumField('uncached');
  const total = input !== null && output !== null ? input + output : null;
  const cachePercent = input !== null && input > 0 && cached !== null
    ? Math.round(10000 * cached / input) / 100
    : null;
  const values = { input, cached, output, reasoning };
  const unknown = UNKNOWN_FIELDS.filter((k) => values[k] === null);
  const usageKnown = unknown.length === 0;
  const explicitPosts = options && isCount(options.physicalPosts) ? options.physicalPosts : null;

  return {
    v: 1,
    physicalPosts: explicitPosts !== null ? explicitPosts : list.length,
    attempts: list.length,
    usageKnown,
    input,
    cached,
    uncached,
    output,
    reasoning,
    total,
    cachePercent,
    unknown,
  };
}

export function ledgerFromSession(saved) {
  const receipts = saved && typeof saved === 'object' && Array.isArray(saved.receipts) ? saved.receipts : [];
  return aggregateAttempts(receipts);
}

export function ledgerFromObject(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return emptyLedger();
  if (value.v !== 1) return emptyLedger();

  const attempts = value.attempts;
  if (!isCount(attempts)) return emptyLedger();
  const physicalPosts = value.physicalPosts;
  if (!(physicalPosts === null || isCount(physicalPosts))) return emptyLedger();

  const read = (key) => {
    const v = value[key];
    if (v === null) return null;
    return isCount(v) ? v : undefined;
  };
  const input = read('input');
  const cached = read('cached');
  const output = read('output');
  const reasoning = read('reasoning');
  if (input === undefined || cached === undefined || output === undefined || reasoning === undefined) {
    return emptyLedger();
  }
  if (cached !== null && (input === null || cached > input)) return emptyLedger();
  if (reasoning !== null && (output === null || reasoning > output)) return emptyLedger();

  const uncached = input !== null && cached !== null ? input - cached : null;
  const total = input !== null && output !== null ? input + output : null;
  const cachePercent = input !== null && input > 0 && cached !== null
    ? Math.round(10000 * cached / input) / 100
    : null;
  const values = { input, cached, output, reasoning };
  const unknownCanonical = UNKNOWN_FIELDS.filter((k) => values[k] === null);
  const usageKnown = unknownCanonical.length === 0;

  if (value.uncached !== uncached || value.total !== total || value.cachePercent !== cachePercent) {
    return emptyLedger();
  }
  if (typeof value.usageKnown !== 'boolean' || value.usageKnown !== usageKnown) return emptyLedger();
  if (!Array.isArray(value.unknown)) return emptyLedger();
  const seen = new Set();
  for (const name of value.unknown) {
    if (typeof name !== 'string' || !UNKNOWN_FIELDS.includes(name) || seen.has(name)) return emptyLedger();
    seen.add(name);
  }
  if (seen.size !== unknownCanonical.length || !unknownCanonical.every((n) => seen.has(n))) {
    return emptyLedger();
  }

  return {
    v: 1,
    physicalPosts,
    attempts,
    usageKnown,
    input,
    cached,
    uncached,
    output,
    reasoning,
    total,
    cachePercent,
    unknown: unknownCanonical,
  };
}

export function creditsFor(ledger) {
  if (!ledger || typeof ledger !== 'object') return null;
  const { uncached, cached, output } = ledger;
  for (const v of [uncached, cached, output]) {
    if (typeof v !== 'number' || !Number.isFinite(v) || v < 0) return null;
  }
  return (20 * uncached + cached + 100 * output) / 400000;
}
