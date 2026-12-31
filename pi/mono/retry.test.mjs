import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { runProduct } from '../product-010/session.mjs';
import { DEFAULT_RETRY_DELAYS_MS, isRetryableUnavailable } from '../product-010/transport.mjs';
import { activity } from '../../product/090/src/activity.mjs';
import { screen } from '../../product/090/src/screen.mjs';

function makeDirs(t) {
  const dir = mkdtempSync(join(tmpdir(), 'sh-retry-'));
  const source = join(dir, 'src');
  const state = join(dir, 'state');
  mkdirSync(source);
  mkdirSync(state);
  writeFileSync(join(source, 'a.js'), 'export const value = 1;\n');
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 4 }));
  return { source, state };
}

const say = text => ({
  status: 'completed',
  output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text }] }],
  usage: { input_tokens: 100, output_tokens: 10, input_tokens_details: { cached_tokens: 64 } },
});

test('DEFAULT_RETRY_DELAYS_MS schedules 9 total attempts and classifies errors safely', () => {
  assert.equal(DEFAULT_RETRY_DELAYS_MS.length, 8);
  assert.equal(isRetryableUnavailable({ status: 'interrupted', code: 'GO_ECONNRESET' }), true);
  assert.equal(isRetryableUnavailable({ status: 'failed', code: 'GO_HTTP_503' }), true);
  assert.equal(isRetryableUnavailable({ status: 'failed', code: 'PROVIDER_UNAVAILABLE' }), true);
  assert.equal(isRetryableUnavailable({ status: 'failed', code: 'GO_HTTP_429' }), false);
  assert.equal(isRetryableUnavailable({ status: 'failed', code: 'SUBSCRIPTION_SHARING_USAGE_LIMIT_EXCEEDED' }), false);
  assert.equal(isRetryableUnavailable({ status: 'failed', code: 'RATE_LIMITED' }), false);
  assert.equal(isRetryableUnavailable({ status: 'failed', code: 'GO_HTTP_401' }), false);
  assert.equal(isRetryableUnavailable({ status: 'failed', code: 'GO_HTTP_400' }), false);
  assert.equal(isRetryableUnavailable({ status: 'interrupted', code: 'ABORTED' }), false);
});

test('interactive turn recovers after 2 transient drops without replaying tools or changing routing', async t => {
  const { source, state } = makeDirs(t);
  const requests = [];
  const steps = [];
  let n = 0;
  const provider = {
    async stream(req) {
      requests.push({ routing: req.stage15RoutingId, input: JSON.stringify(req.input), tools: JSON.stringify(req.tools) });
      n++;
      if (n === 1) {
        return {
          status: 'completed',
          output: [{ type: 'function_call', call_id: 'call_read_1', name: 'project', arguments: '{"path":"a.js","offset":1}' }],
          usage: { input_tokens: 80, output_tokens: 8, input_tokens_details: { cached_tokens: 0 } },
        };
      }
      if (n === 2) return { status: 'interrupted', code: 'GO_ECONNRESET', usage: null };
      if (n === 3) return { status: 'failed', code: 'GO_HTTP_503', usage: null };
      return say('Value is 1.');
    },
  };
  const r = await runProduct({
    source, state, sessionId: randomUUID(), mode: 'plan', task: 'Explain value in a.js',
    provider, providerId: 'chatgpt', model: 'gpt-6.2-sol', effort: 'medium',
    maxRequests: 3, deadlineMs: Date.now() + 60000,
    onStep: ev => steps.push(ev),
    options: { interactiveReply: true, retryDelaysMs: [5, 5, 5] },
  });
  assert.equal(r.complete, true, JSON.stringify(r.stop));
  assert.equal(r.stop, null);
  assert.equal(r.answer, 'Value is 1.');
  assert.equal(r.receipts.length, 4);
  assert.equal(r.project.read, 1); // tool executed once, never replayed
  assert.equal(requests[1].routing, requests[2].routing);
  assert.equal(requests[1].routing, requests[3].routing);
  assert.equal(requests[1].input, requests[2].input);
  assert.equal(requests[1].input, requests[3].input);
  assert.equal(requests[1].tools, requests[2].tools);
  assert.equal(requests[1].tools, requests[3].tools);
  const retries = steps.filter(e => e.type === 'retry');
  assert.equal(retries.length, 2);
  assert.equal(retries[0].attempt, 2);
  assert.equal(retries[0].maxAttempts, 4);
  assert.equal(retries[1].attempt, 3);
  assert.equal(retries[1].maxAttempts, 4);
});

test('exhausted transient retries stop cleanly after maxAttempts', async t => {
  const { source, state } = makeDirs(t);
  let calls = 0;
  const provider = {
    async stream() {
      calls++;
      return { status: 'interrupted', code: 'GO_ECONNRESET', usage: null };
    },
  };
  const r = await runProduct({
    source, state, sessionId: randomUUID(), mode: 'plan', task: 'Explain a.js',
    provider, providerId: 'chatgpt', model: 'gpt-6.2-sol', effort: 'medium',
    maxRequests: 5, deadlineMs: Date.now() + 60000,
    options: { interactiveReply: true, retryDelaysMs: [5, 5, 5] },
  });
  assert.equal(r.complete, false);
  assert.equal(r.stop, 'PROVIDER_UNAVAILABLE');
  assert.equal(calls, 4);
});

test('quota, rate limit, auth and 4xx errors stop immediately with 0 retries', async t => {
  for (const code of ['GO_HTTP_429', 'SUBSCRIPTION_SHARING_USAGE_LIMIT_EXCEEDED', 'RATE_LIMITED', 'GO_HTTP_400', 'GO_HTTP_401']) {
    const { source, state } = makeDirs(t);
    let calls = 0;
    const provider = {
      async stream() {
        calls++;
        return { status: 'failed', code, usage: null };
      },
    };
    const r = await runProduct({
      source, state, sessionId: randomUUID(), mode: 'plan', task: 'Explain a.js',
      provider, providerId: 'chatgpt', model: 'gpt-6.2-sol', effort: 'medium',
      maxRequests: 5, deadlineMs: Date.now() + 60000,
      options: { interactiveReply: true, retryDelaysMs: [5, 5, 5] },
    });
    assert.equal(r.complete, false);
    assert.equal(r.stop, code);
    assert.equal(calls, 1, `expected 1 attempt for ${code}`);
  }
});

test('non-interactive and maxTokens modes never auto-retry', async t => {
  for (const options of [{}, { interactiveReply: true, maxTokens: 50000, retryDelaysMs: [5, 5] }]) {
    const { source, state } = makeDirs(t);
    let calls = 0;
    const provider = {
      async stream() {
        calls++;
        return { status: 'interrupted', code: 'GO_ECONNRESET', usage: null };
      },
    };
    const r = await runProduct({
      source, state, sessionId: randomUUID(), mode: 'plan', task: 'Explain a.js',
      provider, providerId: 'chatgpt', model: 'gpt-6.2-sol', effort: 'medium',
      maxRequests: 5, deadlineMs: Date.now() + 60000,
      options,
    });
    assert.equal(r.complete, false);
    assert.equal(calls, 1);
  }
});

test('interactive chat fast-path recovers from transient 503', async t => {
  const { source, state } = makeDirs(t);
  let calls = 0;
  const provider = {
    async stream() {
      calls++;
      if (calls === 1) return { status: 'failed', code: 'GO_HTTP_503', usage: null };
      return say('Hi there!');
    },
  };
  const r = await runProduct({
    source, state, sessionId: randomUUID(), mode: 'plan', task: 'hello',
    provider, providerId: 'chatgpt', model: 'gpt-6.2-sol', effort: 'medium',
    maxRequests: 5, deadlineMs: Date.now() + 60000,
    options: { interactiveReply: true, retryDelaysMs: [5, 5] },
  });
  assert.equal(r.complete, true, JSON.stringify(r.stop));
  assert.equal(r.stop, null);
  assert.equal(r.answer, 'Hi there!');
  assert.equal(calls, 2);
});

test('activity formats live retry countdown and screen shows clean quota stop', async () => {
  let wallNow = 10000;
  const m = activity(() => 5000, () => wallNow);
  m.update({ type: 'request', ordinal: 1, bytes: 100, ms: 10 });
  m.update({ type: 'retry', attempt: 6, maxAttempts: 9, retryAt: wallNow + 14000, code: 'GO_HTTP_503' });
  assert.equal(m.line(), 'Model unavailable, retrying in 14s (attempt 6/9)');
  wallNow += 5000;
  assert.equal(m.line(), 'Model unavailable, retrying in 9s (attempt 6/9)');
  m.update({ type: 'request', ordinal: 1, bytes: 100, ms: 5000 });
  assert.match(m.line(), /^Waiting for model/);

  let buf = '';
  const ui = screen({
    output: { columns: 100, rows: 30, write(s) { buf += s; } },
    env: { SHLEDY_NO_ANIMATION: '1' },
    workspace: 'C:\\repo',
    permission: 'auto',
    maxRequests: 24,
    getSelection: () => ({ provider: 'opencode-go', model: 'deepseek-v4.1', effort: 'medium' }),
    getMode: () => 'build',
  });
  ui.start('check bug');
  ui.step({ type: 'retry', attempt: 2, maxAttempts: 9, retryAt: Date.now() + 4000, code: 'GO_HTTP_503' });
  assert.match(buf, /Model unavailable, retrying in \ds \(attempt 2\/9\)/);
  buf = '';
  await ui.result({
    data: {
      sessionId: 's1',
      answer: '',
      changed: false,
      complete: false,
      status: 'failed',
      lastStop: 'SUBSCRIPTION_SHARING_USAGE_LIMIT_EXCEEDED',
      usage: null,
    },
  });
  ui.frame({ shown: '', promptText: '❯ ' });
  assert.match(buf, /Limit reached\. Stopped without retrying\. Check \/usage/);
  ui.close();
});
