import { isContinuationTool, isValidContinuationToken } from './result-store.mjs';

const INVALID_CONTINUATION_CODE = 'CONTEXT050_INVALID_CONTINUATION';
const INVALID_CONTINUATION_MESSAGE =
  'CONTEXT050_INVALID_CONTINUATION: use only {"continuation":"ctx050_<16 hex>"} with no other arguments.';
const RECOVERY_VERIFY = 'Run verify({}) to reproduce the current check.';
const RECOVERY_EXEC =
  'Session-local buffer is time/size bounded; re-run the same allowed command explicitly only if it is safe and idempotent; no command was run automatically.';
const RECOVERY_GENERIC =
  'Re-run the original tool explicitly only if it is safe and idempotent; no command was run automatically.';

function isPlainObject(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function invalidContinuation() {
  return { ok: false, code: INVALID_CONTINUATION_CODE, message: INVALID_CONTINUATION_MESSAGE };
}

export function isContinuationToken(token) {
  return isValidContinuationToken(token);
}

export function parseContinuationArgs(name, args) {
  if (!isPlainObject(args)) return null;
  if (!Object.prototype.hasOwnProperty.call(args, 'continuation')) return null;
  if (!isContinuationTool(name)) return invalidContinuation();
  const keys = Reflect.ownKeys(args);
  if (keys.length !== 1 || keys[0] !== 'continuation') return invalidContinuation();
  const token = args.continuation;
  if (!isValidContinuationToken(token)) return invalidContinuation();
  return { ok: true, token };
}

export function unavailableContinuationMessage(tool, reason) {
  const safeReason =
    typeof reason === 'string' && /^[A-Z0-9_]{1,40}$/.test(reason) ? reason : 'UNKNOWN';
  const recovery =
    tool === 'verify' ? RECOVERY_VERIFY : tool === 'exec' ? RECOVERY_EXEC : RECOVERY_GENERIC;
  return (
    'CONTEXT050_RESULT_UNAVAILABLE: full result is not available (' + safeReason + '). ' + recovery
  );
}

export function repeatReference(input) {
  const source = isPlainObject(input) ? input : {};
  const tool =
    typeof source.tool === 'string' && /^[A-Za-z0-9_-]{1,32}$/.test(source.tool)
      ? source.tool
      : null;
  const previousCallId =
    typeof source.previousCallId === 'string' &&
    /^[A-Za-z0-9_.:-]{1,128}$/.test(source.previousCallId)
      ? source.previousCallId
      : null;
  const outputBytes =
    typeof source.outputBytes === 'number' &&
    Number.isSafeInteger(source.outputBytes) &&
    source.outputBytes >= 0
      ? source.outputBytes
      : null;
  if (tool !== null && previousCallId !== null && outputBytes !== null) {
    return (
      '[context-050 repeat: identical ' +
      tool +
      ' result (' +
      outputBytes +
      ' bytes) already delivered in call ' +
      previousCallId +
      ' in this window; no new text.]'
    );
  }
  return '[context-050 repeat: identical result already delivered earlier in this window; no new text.]';
}

export function recoveredResult(input) {
  const source = isPlainObject(input) ? input : {};
  const callId = typeof source.callId === 'string' ? source.callId : '';
  const tool = isContinuationTool(source.tool) ? source.tool : null;
  const output = typeof source.output === 'string' ? source.output : '';
  return {
    callId,
    status: 'ok',
    complete: true,
    output,
    evidence: [],
    revisions: {},
    exitCode: null,
    data: { format: 'context050-recovered-v1', tool, recovered: true },
  };
}
