import { continuationCall } from './result-store.mjs';

// Context 0.5.0 presentation for long verify/exec diagnostics (agent A8).
// Pure ESM, no module-level mutable state, fail-safe: every unexpected shape
// returns the original result unchanged. Counts are UTF-8 bytes via Buffer.byteLength.

const DEFAULT_THRESHOLD_BYTES = 4096;
const TIGHT_THRESHOLD_BYTES = 1536;
const DEFAULT_HEAD_LINES = 8;
const DEFAULT_TAIL_LINES = 8;
const MIN_SAVINGS_BYTES = 9; // final must be strictly smaller than original - 8
const SAFE_REASON_RE = /^[A-Z0-9_]{1,40}$/;

// Deterministic, non-global regexes (no lastIndex state).
// A line is critical if ANY pattern matches. Counting a non-critical line as
// critical is harmless (it is merely kept); dropping a real error is not.
const CRITICAL_PATTERNS = Object.freeze([
  // errors / failures (Error, TypeError, errors, failed, failing, failure...)
  /\berror/i,
  /[A-Za-z_$][\w$]*Error\b/,
  /\bfail(?:s|ed|ing|ure|ures)?\b/i,
  // Russian-language error words (product UI and reports are Russian)
  /ошибк|исключени|провал|паник|сбо[йяеи]|фатальн/i,
  /\bnot ok\b/i,
  // test/assert markers and symbols
  /[\u2716\u2717\u2718\u2715\u274c]/,
  /\bassert/i,
  /\bexception|[A-Za-z_$][\w$]*Exception\b/i,
  /\bpanic/i,
  /\bfatal\b/i,
  /traceback/i,
  /ERR!/,
  // stack frames: "    at foo (file.js:1:2)", "at async ..."
  /^\s*at\s+\S/,
  // source coordinates: path.ext:line(:col), slash-path:line(:col), Python File "x", line N
  /(?:[A-Za-z]:)?[-\w./\\]*\.[A-Za-z][A-Za-z0-9_]{0,15}:\d+(?::\d+)?/,
  /(?:[A-Za-z]:)?[-\w.\\/]*[\\/][-\w.]+:\d+(?::\d+)?/,
  /\bFile\s+["'][^"']+["'],\s+line\s+\d+/,
  // unified diff markers
  /\bdiff --(?:git|cc|combined)\b/,
  /^\s*@@/,
  /^\s*\+\+\+/,
  /^\s*---/,
  // stderr / exit / status
  /\bstderr\b/i,
  /\bexit(?:ed)?\s+(?:with\s+)?(?:code|status)\b/i,
  /\bexit\s*[:=]\s*[1-9]\d*\b/i,
  /\bexited\s+with\s+[1-9]\d*\b/i,
  /\bHTTP\/\d(?:\.\d)?\s+[45]\d\d\b/i,
  /\bstatus(?:\s+code)?\s*[:=]?\s*[45]\d\d\b/i,
  // other common hard-failure markers
  /\b(?:uncaught|unhandled)\b/i,
  /\b(?:segmentation fault|segfault|core dumped|stack trace|backtrace)\b/i,
  /\b(?:command not found|no such file or directory|permission denied|access denied|out of memory)\b/i,
  /\b(?:denied|refused|rejected|killed|timed?\s*out|timeout)\b/i,
  /\b(?:EACCES|EPERM|ENOENT|ECONNREFUSED|ECONNRESET|ETIMEDOUT|EADDRINUSE|ENOMEM)\b/,
]);

const utf8Bytes = (value) => Buffer.byteLength(value, 'utf8');

const isPlainObject = (value) =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

function nonNegativeInteger(value, fallback) {
  return Number.isSafeInteger(value) && value >= 0 ? value : fallback;
}

/**
 * True if a line looks like a diagnostic that must never be omitted:
 * errors/failures, assertions/exceptions/panics/tracebacks, test failure marks,
 * stack frames, file:line(:col) coordinates, diff markers, stderr/exit/status.
 * Deterministic and fail-safe: non-strings return false.
 */
export function isCriticalDiagnosticLine(line) {
  if (typeof line !== 'string' || line.length === 0) return false;
  // Match on an ANSI-stripped copy so colorized failures/frames keep their anchors.
  // The regex literal is created per call: no shared lastIndex state.
  const text = line.indexOf('\x1b') === -1 ? line : line.replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, '');
  for (let i = 0; i < CRITICAL_PATTERNS.length; i++) {
    if (CRITICAL_PATTERNS[i].test(text)) return true;
  }
  return false;
}

function emptyPlan(output, totalLines, reason) {
  return {
    changed: false,
    compacted: output,
    omittedLines: 0,
    omittedBytes: 0,
    criticalLinesKept: 0,
    criticalOccurrences: 0,
    totalLines,
    reason,
  };
}

/**
 * Plan a line-preserving diagnostic compaction.
 * - Splits on '\n' (trailing empty line kept if output ends with newline).
 * - Keeps first headLines and last tailLines, plus EVERY critical line.
 * - Consecutive exact-duplicate critical lines may be collapsed to one
 *   "<line> [xN]" entry when that saves bytes; criticalOccurrences still
 *   counts every original occurrence.
 * - Each maximal run of omitted non-critical middle lines becomes
 *   '[... N line(s) omitted ...]'.
 * omittedBytes = sum of UTF-8 byte lengths of omitted line texts (no newlines).
 * changed only when omittedLines > 0 and compacted bytes < original bytes.
 */
export function planDiagnosticCompaction(output, options = {}) {
  if (typeof output !== 'string') return emptyPlan('', 0, 'invalid-output');
  const lines = output.split('\n');
  const totalLines = lines.length;
  const origBytes = utf8Bytes(output);

  const opts = isPlainObject(options) ? options : {};
  const thresholdBytes = Number.isFinite(opts.thresholdBytes) && opts.thresholdBytes >= 0
    ? opts.thresholdBytes
    : DEFAULT_THRESHOLD_BYTES;
  const headLines = nonNegativeInteger(opts.headLines, DEFAULT_HEAD_LINES);
  const tailLines = nonNegativeInteger(opts.tailLines, DEFAULT_TAIL_LINES);

  if (origBytes <= thresholdBytes) {
    return emptyPlan(output, totalLines, 'below-threshold');
  }

  const n = totalLines;
  const critical = new Array(n);
  let criticalOccurrences = 0;
  for (let i = 0; i < n; i++) {
    const flag = isCriticalDiagnosticLine(lines[i]);
    critical[i] = flag;
    if (flag) criticalOccurrences++;
  }

  const tailStart = Math.max(0, n - tailLines);
  const isOmitted = (index) => !critical[index] && index >= headLines && index < tailStart;

  const emitted = [];
  let omittedLines = 0;
  let omittedBytes = 0;
  let criticalLinesKept = 0;

  let i = 0;
  while (i < n) {
    if (isOmitted(i)) {
      let j = i;
      let runBytes = 0;
      while (j < n && isOmitted(j)) {
        runBytes += utf8Bytes(lines[j]);
        j++;
      }
      const count = j - i;
      emitted.push('[... ' + count + ' line(s) omitted ...]');
      omittedLines += count;
      omittedBytes += runBytes;
      i = j;
      continue;
    }

    if (critical[i]) {
      let j = i + 1;
      while (j < n && critical[j] && lines[j] === lines[i]) j++;
      const count = j - i;
      if (count > 1) {
        const line = lines[i];
        const hasCR = line.endsWith('\r');
        const body = hasCR ? line.slice(0, -1) : line;
        const collapsed = body + ' [x' + count + ']' + (hasCR ? '\r' : '');
        const plainBytes = count * utf8Bytes(line) + (count - 1);
        if (utf8Bytes(collapsed) < plainBytes) {
          emitted.push(collapsed);
          criticalLinesKept += 1;
        } else {
          for (let t = 0; t < count; t++) emitted.push(line);
          criticalLinesKept += count;
        }
      } else {
        emitted.push(lines[i]);
        criticalLinesKept += 1;
      }
      i = j;
      continue;
    }

    // Non-critical line kept because it is in head or tail.
    emitted.push(lines[i]);
    i++;
  }

  const candidate = emitted.join('\n');
  const stats = {
    compacted: output,
    omittedLines,
    omittedBytes,
    criticalLinesKept,
    criticalOccurrences,
    totalLines,
  };

  if (omittedLines === 0) {
    return { changed: false, ...stats, reason: 'no-omitted-lines' };
  }
  if (utf8Bytes(candidate) >= origBytes) {
    return { changed: false, ...stats, reason: 'not-smaller' };
  }
  return { changed: true, ...stats, compacted: candidate, reason: 'compacted' };
}

function unchanged(result, reason) {
  return { result, changed: false, reason };
}

function safeDelete(store, token) {
  try {
    if (store && typeof store.delete === 'function') return Boolean(store.delete(token));
  } catch {
    // rollback is best-effort; the token is never exposed to the caller
  }
  return false;
}

function effectiveThreshold(thresholdBytes, posture) {
  if (Number.isFinite(thresholdBytes) && thresholdBytes >= 0) return thresholdBytes;
  return posture === 'tight' ? TIGHT_THRESHOLD_BYTES : DEFAULT_THRESHOLD_BYTES;
}

/**
 * Compact a verify/exec tool result when its output is a long diagnostic log.
 * Returns {result, changed, ...}; on any refusal returns the original result
 * object unchanged with {changed:false, reason}. Full output is kept only in
 * the session-local result store; the returned data never contains the token.
 */
function compactDiagnosticResultImpl(input) {
  const { name, args, result, store, scope, posture = 'normal', thresholdBytes } = isPlainObject(input) ? input : {};
  if (!isPlainObject(result)) return unchanged(result, 'invalid-result');
  if (name !== 'verify' && name !== 'exec') return unchanged(result, 'unsupported-tool');
  if (result.status !== 'ok' && result.status !== 'error') return unchanged(result, 'unsupported-status');
  if (typeof result.output !== 'string') return unchanged(result, 'non-string-output');
  if (result.data !== undefined && result.data !== null && !isPlainObject(result.data)) {
    return unchanged(result, 'invalid-data');
  }
  if (args !== undefined && args !== null && !isPlainObject(args)) return unchanged(result, 'invalid-args');

  const argsObj = args ?? {};
  if (argsObj.continuation !== undefined) return unchanged(result, 'continuation-args');
  if (argsObj.forceFull === true) return unchanged(result, 'force-full');

  const data = isPlainObject(result.data) ? result.data : {};
  if (data.presentation) return unchanged(result, 'existing-presentation');
  if (data.format === 'context050-recovered-v1') return unchanged(result, 'recovered-format');
  if (!store || typeof store.put !== 'function') return unchanged(result, 'store-unavailable');

  const output = result.output;
  const origBytes = utf8Bytes(output);
  const plan = planDiagnosticCompaction(output, {
    thresholdBytes: effectiveThreshold(thresholdBytes, posture),
    headLines: DEFAULT_HEAD_LINES,
    tailLines: DEFAULT_TAIL_LINES,
  });
  if (!plan || plan.changed !== true) {
    return unchanged(result, plan && typeof plan.reason === 'string' ? plan.reason : 'not-changed');
  }

  let put;
  try {
    put = store.put({ output, tool: name, scope });
  } catch {
    return unchanged(result, 'store-put-error');
  }
  if (!isPlainObject(put) || put.ok !== true || typeof put.token !== 'string') {
    const rawReason = isPlainObject(put) && typeof put.reason === 'string' ? put.reason : '';
    const safeReason = SAFE_REASON_RE.test(rawReason) ? rawReason : 'UNKNOWN';
    return unchanged(result, 'store-' + safeReason);
  }

  const token = put.token;
  let call;
  try {
    call = continuationCall(name, token);
  } catch {
    safeDelete(store, token);
    return unchanged(result, 'store-invalid-token');
  }
  if (typeof call !== 'string' || call.length === 0) {
    safeDelete(store, token);
    return unchanged(result, 'store-invalid-token');
  }

  const finalOutput = plan.compacted + '\n[context-050: omitted ' + plan.omittedLines + ' line(s), '
    + plan.omittedBytes + ' UTF-8 bytes; full result: ' + call + ']';
  const finalBytes = utf8Bytes(finalOutput);
  const savedBytes = origBytes - finalBytes;
  if (finalBytes >= origBytes - 8 || savedBytes < MIN_SAVINGS_BYTES) {
    safeDelete(store, token);
    return unchanged(result, 'marginal-savings');
  }

  const nextResult = {
    ...result,
    output: finalOutput,
    data: {
      ...data,
      presentation: 'context050-compact-diagnostic',
      context050OriginalBytes: origBytes,
      context050OmittedBytes: plan.omittedBytes,
    },
  };

  return {
    result: nextResult,
    changed: true,
    savedBytes,
    omittedLines: plan.omittedLines,
    omittedBytes: plan.omittedBytes,
    token,
    criticalLinesKept: plan.criticalLinesKept,
  };
}

export function compactDiagnosticResult(input = {}) {
  let original;
  try {
    original = isPlainObject(input) ? input.result : undefined;
  } catch {
    original = undefined;
  }
  try {
    return compactDiagnosticResultImpl(input);
  } catch {
    // Never leak exception text or private output; fall back to the original.
    return { result: original, changed: false, reason: 'unexpected-error' };
  }
}
