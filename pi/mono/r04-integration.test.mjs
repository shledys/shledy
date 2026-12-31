import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { intelligence, R04_EXE } from '../core-086/intelligence.mjs';
import { context080 } from '../core-080/context.mjs';

test('intelligence() selects Rust R04 by default and feeds context080', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'sh-r04-int-'));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 4 }));
  writeFileSync(join(dir, 'money.js'), 'export function price(x) {\n  return x + 1;\n}\n');
  writeFileSync(join(dir, 'api.js'), 'import { price } from "./money.js";\nexport function invoice(x) {\n  return price(x);\n}\n');

  const ci = intelligence();
  t.after(() => ci.close());
  assert.equal(ci.backend, 'rust');
  assert.equal(ci.generation, 'r04');

  const ctx = await context080({
    paths: ['money.js', 'api.js'],
    root: dir,
    writable: ['money.js', 'api.js'],
    task: 'Fix price calculation in money.js',
  });
  assert.equal(ctx.backend, 'rust');
  assert.equal(ctx.generation, 'r04');
  assert.ok(ctx.seed.includes('price'));
  assert.ok(Object.keys(ctx.ranges).length >= 1);
});

test('SHLEDY_INTELLIGENCE=r03 forces R03 generation', async t => {
  const ci = intelligence({ env: { SHLEDY_INTELLIGENCE: 'r03' } });
  t.after(() => ci.close());
  assert.equal(ci.backend, 'rust');
  assert.equal(ci.generation, 'r03');
});

test('missing R04 executable transparently falls back to R03', async t => {
  assert.ok(R04_EXE.endsWith('.exe') || R04_EXE.includes('shledy-intelligence-r04'));
  const ci = intelligence({ r04Executable: join(tmpdir(), 'definitely-missing-r04.exe') });
  t.after(() => ci.close());
  assert.equal(ci.backend, 'rust');
  assert.equal(ci.generation, 'r03');
});
