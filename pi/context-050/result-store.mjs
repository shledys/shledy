import { createHash, randomBytes } from 'node:crypto';

export const CONTINUATION_TOKEN_RE = /^ctx050_[a-f0-9]{16}$/;

export const RESULT_STORE_LIMITS = Object.freeze({
  maxEntryBytes: 131072,
  maxTotalBytes: 524288,
  ttlMs: 900000,
});

export function isValidContinuationToken(token) {
  return typeof token === 'string' && CONTINUATION_TOKEN_RE.test(token);
}

export function isContinuationTool(tool) {
  return tool === 'verify' || tool === 'exec';
}

export function continuationCall(tool, token) {
  if (!isContinuationTool(tool) || !isValidContinuationToken(token)) {
    throw new Error('INVALID_CONTINUATION');
  }
  return `${tool}({continuation:"${token}"})`;
}

function isPlainObject(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function positiveSafeInt(value, fallback) {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : fallback;
}

function hashScope(scope) {
  if (typeof scope !== 'string' || scope.length === 0) return null;
  return createHash('sha256').update(scope, 'utf8').digest('hex');
}

export function createResultStore(options = {}) {
  const opts = isPlainObject(options) ? options : {};
  const maxEntryBytes = positiveSafeInt(opts.maxEntryBytes, RESULT_STORE_LIMITS.maxEntryBytes);
  const maxTotalBytes = positiveSafeInt(opts.maxTotalBytes, RESULT_STORE_LIMITS.maxTotalBytes);
  const ttlMs = positiveSafeInt(opts.ttlMs, RESULT_STORE_LIMITS.ttlMs);
  const nowFn = typeof opts.now === 'function' ? opts.now : () => Date.now();
  const randomTokenFn = typeof opts.randomToken === 'function' ? opts.randomToken : null;

  // All state stays in this closure: in-memory only, no disk, no logs, no raw scope.
  const entries = new Map();
  let totalBytes = 0;
  const counts = {
    puts: 0,
    hits: 0,
    misses: 0,
    evictions: 0,
    expired: 0,
    rejectedTooLarge: 0,
  };

  function readNow() {
    try {
      const value = nowFn();
      if (typeof value === 'number' && Number.isFinite(value)) return value;
    } catch {
      // fall through to system clock
    }
    return Date.now();
  }

  function isExpired(entry, nowTs) {
    return nowTs - entry.createdAt >= ttlMs;
  }

  function purgeExpired(nowTs) {
    for (const [key, entry] of entries) {
      if (isExpired(entry, nowTs)) {
        entries.delete(key);
        totalBytes -= entry.bytes;
        counts.expired += 1;
      }
    }
    if (totalBytes < 0) totalBytes = 0;
  }

  function nextToken() {
    if (randomTokenFn) {
      for (let i = 0; i < 16; i++) {
        let candidate = null;
        try {
          candidate = randomTokenFn();
        } catch {
          candidate = null;
        }
        if (isValidContinuationToken(candidate) && !entries.has(candidate)) return candidate;
      }
    }
    for (let i = 0; i < 32; i++) {
      const candidate = 'ctx050_' + randomBytes(8).toString('hex');
      if (!entries.has(candidate)) return candidate;
    }
    return null;
  }

  function put(input) {
    if (!isPlainObject(input)) return { ok: false, reason: 'INVALID' };
    const { output, tool, scope } = input;
    if (typeof output !== 'string') return { ok: false, reason: 'INVALID' };
    if (!isContinuationTool(tool)) return { ok: false, reason: 'UNSUPPORTED_TOOL' };
    const scopeHash = hashScope(scope);
    if (scopeHash === null) return { ok: false, reason: 'INVALID' };

    const bytes = Buffer.byteLength(output, 'utf8');
    if (bytes > maxEntryBytes || bytes > maxTotalBytes) {
      counts.rejectedTooLarge += 1;
      return { ok: false, reason: 'TOO_LARGE' };
    }

    const nowTs = readNow();
    purgeExpired(nowTs);
    while (totalBytes + bytes > maxTotalBytes && entries.size > 0) {
      const oldestKey = entries.keys().next().value;
      const oldest = entries.get(oldestKey);
      entries.delete(oldestKey);
      totalBytes -= oldest ? oldest.bytes : 0;
      counts.evictions += 1;
    }
    if (totalBytes < 0) totalBytes = 0;

    const token = nextToken();
    if (token === null) return { ok: false, reason: 'INVALID' };

    // Entry keeps only the sha256 hex of scope, never the raw scope value.
    entries.set(token, { output, tool, scopeHash, bytes, createdAt: nowTs });
    totalBytes += bytes;
    counts.puts += 1;
    return { ok: true, token };
  }

  function get(token, query) {
    const nowTs = readNow();
    const validToken = isValidContinuationToken(token);
    const beforePurge = validToken ? entries.get(token) : undefined;
    purgeExpired(nowTs);

    if (!validToken) {
      counts.misses += 1;
      return { ok: false, reason: 'UNKNOWN_TOKEN' };
    }

    const entry = entries.get(token);
    if (!entry) {
      counts.misses += 1;
      return { ok: false, reason: beforePurge ? 'EXPIRED' : 'UNKNOWN_TOKEN' };
    }

    const q = isPlainObject(query) ? query : {};
    if (entry.tool !== q.tool) {
      counts.misses += 1;
      return { ok: false, reason: 'TOOL_MISMATCH' };
    }
    const wantedScopeHash = hashScope(q.scope);
    if (wantedScopeHash === null || entry.scopeHash !== wantedScopeHash) {
      counts.misses += 1;
      return { ok: false, reason: 'SCOPE_MISMATCH' };
    }

    counts.hits += 1;
    return {
      ok: true,
      output: entry.output,
      meta: { tool: entry.tool, bytes: entry.bytes, createdAt: entry.createdAt },
    };
  }

  function remove(token) {
    if (!isValidContinuationToken(token)) return false;
    const entry = entries.get(token);
    if (!entry) return false;
    const nowTs = readNow();
    if (isExpired(entry, nowTs)) {
      purgeExpired(nowTs);
      return false;
    }
    entries.delete(token);
    totalBytes -= entry.bytes;
    if (totalBytes < 0) totalBytes = 0;
    return true;
  }

  function clear() {
    entries.clear();
    totalBytes = 0;
  }

  function stats() {
    purgeExpired(readNow());
    return {
      entries: entries.size,
      bytes: totalBytes,
      puts: counts.puts,
      hits: counts.hits,
      misses: counts.misses,
      evictions: counts.evictions,
      expired: counts.expired,
      rejectedTooLarge: counts.rejectedTooLarge,
    };
  }

  return {
    maxBytes: maxTotalBytes,
    maxTotalBytes,
    maxEntryBytes,
    ttlMs,
    put,
    get,
    delete: remove,
    clear,
    stats,
  };
}
