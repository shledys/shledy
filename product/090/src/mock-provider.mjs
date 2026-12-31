// Offline scripted provider for tests/demo. Never touches the network and never throws from stream().

import { readFileSync } from 'node:fs';
import { ShellError } from './errors.mjs';

const TURN_STATUSES = new Set(['completed', 'failed', 'interrupted']);

function isTurn(turn) {
  return Boolean(turn) && typeof turn === 'object' && !Array.isArray(turn) &&
    typeof turn.status === 'string' && TURN_STATUSES.has(turn.status);
}

function isValidScenario(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  if (!Array.isArray(value.turns)) return false;
  if (!value.turns.every(isTurn)) return false;
  if (value.resumeTurns !== undefined) {
    if (!Array.isArray(value.resumeTurns)) return false;
    if (!value.resumeTurns.every(isTurn)) return false;
  }
  return true;
}

export function loadScenario(fileOrObject) {
  let value = fileOrObject;
  if (typeof fileOrObject === 'string') {
    try {
      value = JSON.parse(readFileSync(fileOrObject, 'utf8'));
    } catch {
      throw new ShellError('SCENARIO_INVALID');
    }
  }
  if (!isValidScenario(value)) throw new ShellError('SCENARIO_INVALID');
  return value;
}

function safeClone(value, fallback) {
  try {
    return structuredClone(value);
  } catch {
    try {
      return JSON.parse(JSON.stringify(value));
    } catch {
      return fallback;
    }
  }
}

function abortableDelay(ms, signal) {
  return new Promise((resolve) => {
    if (signal?.aborted) {
      resolve(false);
      return;
    }
    let settled = false;
    const finish = (completed) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { signal?.removeEventListener?.('abort', onAbort); } catch { /* ignore */ }
      resolve(completed);
    };
    const onAbort = () => finish(false);
    const timer = setTimeout(() => finish(true), ms);
    try { signal?.addEventListener?.('abort', onAbort, { once: true }); } catch { /* timer still completes */ }
    if (signal?.aborted) finish(false);
  });
}

export function createScenarioProvider(scenario, { onRequest } = {}) {
  const turns = Array.isArray(scenario?.turns) ? scenario.turns : [];
  const resumeTurns = Array.isArray(scenario?.resumeTurns) ? scenario.resumeTurns : null;
  const name = typeof scenario?.name === 'string' && scenario.name ? scenario.name : 'scenario';
  let turnIndex = 0;
  let resumeIndex = 0;

  return {
    kind: undefined,
    async stream(req, signal) {
      try {
        if (typeof onRequest === 'function') {
          try {
            const maybePromise = onRequest(req);
            if (maybePromise && typeof maybePromise.then === 'function') maybePromise.catch(() => {});
          } catch { /* callback errors never break the mock */ }
        }
        const input = Array.isArray(req?.input) ? req.input : [];
        const wantsResume = resumeTurns !== null && input.some((item) =>
          item && item.type === 'message' && item.role === 'assistant');
        const list = wantsResume ? resumeTurns : turns;
        const index = wantsResume ? resumeIndex : turnIndex;
        if (wantsResume) resumeIndex += 1; else turnIndex += 1;

        if (index >= list.length) {
          return { status: 'failed', code: 'UNEXPECTED_REQUEST', usage: null };
        }
        const turn = list[index];
        if (!turn || typeof turn !== 'object' || Array.isArray(turn)) {
          return { status: 'failed', code: 'UNEXPECTED_REQUEST', usage: null };
        }
        if (signal?.aborted) {
          return { status: 'interrupted', code: 'ABORTED', usage: null };
        }
        const delayMs = turn.delayMs;
        if (typeof delayMs === 'number' && Number.isFinite(delayMs) && delayMs > 0) {
          const completed = await abortableDelay(delayMs, signal);
          if (!completed || signal?.aborted) {
            return { status: 'interrupted', code: 'ABORTED', usage: null };
          }
        }

        if (turn.status === 'completed') {
          const output = Array.isArray(turn.output) ? safeClone(turn.output, []) : [];
          const result = {
            status: 'completed',
            responseId: `mock-${name}-${index + 1}`,
            output,
            usage: turn.usage ? safeClone(turn.usage, null) : null,
          };
          if (turn.observedModel) result.observedModel = turn.observedModel;
          if (turn.observedEffort) result.observedEffort = turn.observedEffort;
          return result;
        }
        if (turn.status === 'failed' || turn.status === 'interrupted') {
          return {
            status: turn.status,
            code: typeof turn.code === 'string' && turn.code ? turn.code : 'BACKEND_UNAVAILABLE',
            usage: null,
          };
        }
        return { status: 'failed', code: 'BACKEND_UNAVAILABLE', usage: null };
      } catch {
        return { status: 'failed', code: 'BACKEND_UNAVAILABLE', usage: null };
      }
    },
  };
}
