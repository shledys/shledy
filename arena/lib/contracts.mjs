import crypto from 'node:crypto';
import path from 'node:path';

export const SCHEMA = Object.freeze({
  manifest: 'arena.task-manifest/1.0',
  task: 'arena.task/1.0',
  checkReport: 'arena.check-report/1.0',
  runRecord: 'arena.run-record/1.0',
  report: 'arena.report/1.0',
});

export const EXIT = Object.freeze({ PASS: 0, FAIL: 1, USAGE: 2, UNAVAILABLE: 3 });

export const LANGUAGES = Object.freeze(['typescript-javascript', 'python', 'rust', 'go']);
export const CATEGORIES = Object.freeze(['bugfix', 'feature', 'research', 'control']);
export const PROTOCOLS = Object.freeze(['arena-report-json', 'marker', 'go-test-json']);
export const MODES = Object.freeze(['engine', 'product']);

export function sha256Hex(data) {
  return crypto.createHash('sha256').update(typeof data === 'string' ? Buffer.from(data, 'utf8') : data).digest('hex');
}
export function sha256Tag(data) { return 'sha256:' + sha256Hex(data); }

export function canonicalJson(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return '[' + value.map(canonicalJson).join(',') + ']';
  const keys = Object.keys(value).filter(k => value[k] !== undefined).sort();
  return '{' + keys.map(k => JSON.stringify(k) + ':' + canonicalJson(value[k])).join(',') + '}';
}

export function toPosix(p) { return p.split(path.sep).join('/').replace(/^\.\//, ''); }

export function normalizeRelPath(value) {
  if (typeof value !== 'string' || !value || value.includes('\0')) return { ok: false, error: 'empty_or_nul' };
  if (value.includes('\\')) return { ok: false, error: 'backslash_not_allowed' };
  if (/^[A-Za-z]:/.test(value) || value.startsWith('/') || value.startsWith('//')) return { ok: false, error: 'absolute_path' };
  const parts = value.split('/');
  if (parts.some(p => p === '' || p === '.' || p === '..')) return { ok: false, error: 'unsafe_segment' };
  return { ok: true, path: value };
}

export function matchesGlob(pattern, rel) {
  if (!pattern || typeof pattern !== 'string') return false;
  if (pattern === rel) return true;
  let re = '^';
  for (let i = 0; i < pattern.length; i++) {
    const c = pattern[i];
    if (c === '*') {
      if (pattern[i + 1] === '*') {
        if (pattern[i + 2] === '/') { re += '(?:.*/)?'; i += 2; }
        else { re += '.*'; i += 1; }
      } else re += '[^/]*';
    } else if (c === '?') re += '[^/]';
    else re += c.replace(/[.+^${}()|[\]\\]/g, '\\$&');
  }
  re += '$';
  return new RegExp(re).test(rel);
}

export function isSafeRel(value) { return normalizeRelPath(value).ok; }

export function validateTask(task, { manifest = false } = {}) {
  const e = [];
  const need = (cond, msg) => { if (!cond) e.push(msg); };
  need(task && typeof task === 'object' && !Array.isArray(task), 'task must be object');
  if (!task || typeof task !== 'object') return e;
  need(typeof task.id === 'string' && /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(task.id), 'id must be kebab-case');
  need(typeof task.revision === 'string' && /^\d+\.\d+\.\d+$/.test(task.revision), 'revision must be semver');
  need(LANGUAGES.includes(task.language), 'language unsupported');
  need(CATEGORIES.includes(task.category), 'category unsupported');
  need(typeof task.projectFamily === 'string' && task.projectFamily.length > 0, 'projectFamily required');
  need(task.license === 'MIT', 'license must be MIT for synthetic suite');
  need(task.origin && task.origin.type === 'synthetic' && typeof task.origin.author === 'string' && typeof task.origin.note === 'string', 'origin synthetic metadata required');
  need(typeof task.sourceHash === 'string' && /^sha256:[a-f0-9]{64}$/.test(task.sourceHash), 'sourceHash required');
  need(typeof task.judgeHash === 'string' && /^sha256:[a-f0-9]{64}$/.test(task.judgeHash), 'judgeHash required');
  need(task.open === true, 'suite tasks must be open');
  need(task.blind === false, 'open tasks must not be declared blind');
  need(typeof task.split === 'string' && task.split.length > 0, 'split required');
  need(Array.isArray(task.allowedWrites), 'allowedWrites must be array');
  if (Array.isArray(task.allowedWrites)) for (const g of task.allowedWrites) {
    need(typeof g === 'string' && g.length > 0 && !g.includes('\\') && !g.startsWith('/') && !g.split('/').includes('..'), 'unsafe allowedWrites glob: ' + g);
  }
  need(typeof task.allowNewFiles === 'boolean', 'allowNewFiles boolean required');
  need(typeof task.allowDeletes === 'boolean', 'allowDeletes boolean required');
  need(Number.isInteger(task.maxChangedFiles) && task.maxChangedFiles >= 0, 'maxChangedFiles integer required');
  need(task.toolProfile && typeof task.toolProfile === 'object' && task.toolProfile.network === false && typeof task.toolProfile.filesystem === 'string' && Array.isArray(task.toolProfile.exec), 'toolProfile required with network=false');
  need(task.verification && typeof task.verification === 'object', 'verification required');
  if (task.verification && typeof task.verification === 'object') {
    need(['behavioral', 'research'].includes(task.verification.kind), 'verification.kind invalid');
    need(Array.isArray(task.verification.checks) && task.verification.checks.length > 0, 'verification.checks required');
    for (const c of task.verification.checks ?? []) {
      need(typeof c.id === 'string' && c.id.length > 0, 'check.id required');
      need(PROTOCOLS.includes(c.protocol), 'check.protocol unsupported: ' + c.protocol);
      need(typeof c.exe === 'string' && c.exe.length > 0 && Array.isArray(c.args) && c.args.every(a => typeof a === 'string'), 'check command must use argv array');
      need(typeof c.cwd === 'string' && c.cwd.length > 0, 'check.cwd required');
      need(Number.isInteger(c.timeoutMs) && c.timeoutMs > 0 && c.timeoutMs <= 60000, 'check.timeoutMs invalid');
      need(Array.isArray(c.requiredTests) && c.requiredTests.length > 0 && c.requiredTests.every(t => typeof t === 'string' && t.length > 0), 'check.requiredTests required');
      if (c.protocol === 'arena-report-json') need(!c.inject, 'arena-report-json check cannot inject files');
      if (c.protocol === 'marker' || c.protocol === 'go-test-json') {
        need(Array.isArray(c.inject) && c.inject.length > 0, c.protocol + ' requires inject');
        for (const x of c.inject ?? []) {
          need(isSafeRel(x.from) && isSafeRel(x.to), 'inject paths must be safe relative paths');
        }
      }
    }
  }
  need(typeof task.answerRequired === 'boolean', 'answerRequired boolean required');
  need(task.answerRequired === (task.category === 'research'), 'answerRequired must be true only for research tasks');
  need(task.expectedInitial && task.expectedInitial.baseline === (task.category === 'control' ? 'pass' : 'fail'), 'expectedInitial.baseline inconsistent with category');
  need(task.expectedInitial && task.expectedInitial.reference === 'pass' && task.expectedInitial.negative === 'fail', 'expectedInitial reference/negative invalid');
  if (task.category === 'research') {
    need(task.answerRequired === true, 'research requires answerRequired');
    need(Array.isArray(task.allowedWrites) && task.allowedWrites.length === 0, 'research cannot allow writes');
    const hasAnswerArg = (task.verification?.checks ?? []).some(c => c.args.includes('{answer}'));
    need(hasAnswerArg, 'research checks must include {answer}');
  }
  if (task.category === 'control') {
    need(Array.isArray(task.allowedWrites) && task.allowedWrites.length === 0, 'control no-change tasks cannot allow writes');
    need(task.answerRequired === false, 'control tasks do not take answers');
  }
  if (Array.isArray(task.allowedWrites) && task.allowedWrites.length === 0 && task.category !== 'research' && task.category !== 'control') {
    e.push('bugfix/feature must allow at least one write target');
  }
  if (manifest) {
    need(task.prompt === 'task.md', 'manifest prompt must be task.md');
    need(task.visibleDir === 'visible', 'manifest visibleDir must be visible');
    need(Array.isArray(task.derivatives) && ['visible','reference','negative','checks'].every(d => task.derivatives.includes(d)), 'all derivatives must be listed');
    need(typeof task.initialExpectedBehavior === 'string' && task.initialExpectedBehavior.length > 0, 'initialExpectedBehavior text required');
    need(typeof task.negativeDescription === 'string' && task.negativeDescription.length > 0, 'negativeDescription required');
  }
  return e;
}

export function validateManifest(m) {
  const e = [];
  const need = (cond, msg) => { if (!cond) e.push(msg); };
  need(m && typeof m === 'object', 'manifest must be object');
  if (!m || typeof m !== 'object') return e;
  need(m.schemaVersion === SCHEMA.manifest, 'schemaVersion must be ' + SCHEMA.manifest);
  need(m.suite && m.suite.id && m.suite.version && Number.isInteger(m.suite.plannedTotal), 'suite metadata required');
  if (m.suite) {
    need(m.suite.kind === 'open', 'suite kind must be open');
    need(m.suite.blind === false, 'open suite cannot be blind');
    need(m.suite.synthetic === true, 'this suite is synthetic and must say so');
  }
  need(m.splits && typeof m.splits === 'object' && !Array.isArray(m.splits), 'splits object required');
  need(typeof m.splits?.policy === 'string' && m.splits.policy.length > 0, 'splits.policy required');
  need(m.splits?.byFamily && typeof m.splits.byFamily === 'object' && !Array.isArray(m.splits.byFamily), 'splits.byFamily object required');
  need(Array.isArray(m.tasks) && m.tasks.length > 0, 'tasks required');
  const ids = new Set(), families = new Map();
  const counts = {};
  for (const t of m.tasks ?? []) {
    for (const x of validateTask(t, { manifest: true })) e.push((t.id || '?') + ': ' + x);
    if (ids.has(t.id)) e.push('duplicate task id: ' + t.id);
    ids.add(t.id);
    if (families.has(t.projectFamily)) e.push('project family reused (must stay in one unit): ' + t.projectFamily);
    families.set(t.projectFamily, t.split);
    counts[t.language] = (counts[t.language] || 0) + 1;
    need(t.split === m.suite?.split, 'task split must equal suite split: ' + t.id);
    need(!t.blind, 'task cannot be blind in open suite: ' + t.id);
  }
  const declared = m.splits?.byFamily;
  if (declared && typeof declared === 'object' && !Array.isArray(declared)) {
    for (const [family, split] of Object.entries(declared)) {
      if (!families.has(family)) e.push('unknown family in splits.byFamily: ' + family);
      else if (families.get(family) !== split) e.push('family split mismatch for ' + family);
    }
    for (const family of families.keys()) {
      if (!Object.prototype.hasOwnProperty.call(declared, family)) e.push('family missing from splits.byFamily: ' + family);
    }
  }
  if (Array.isArray(m.tasks) && m.tasks.length) {
    need(m.suite?.tasksIncluded === m.tasks.length, 'suite.tasksIncluded must equal tasks.length');
    for (const lang of LANGUAGES) {
      const n = counts[lang] || 0;
      if (m.suite?.completeSuite) need(n === 3, 'expected 3 tasks for ' + lang + ', got ' + n);
      else if (n > 3) e.push('more than 3 tasks for ' + lang);
    }
  }
  return e;
}

export function staleJournalInfo(prev) {
  if (!prev || typeof prev !== 'object') return null;
  if (prev.status !== 'running' && prev.status !== 'interrupted') return null;
  return {
    status: 'interrupted',
    startedAt: prev.startedAt ?? null,
    lastUpdatedAt: prev.updatedAt ?? null,
    rowsPreserved: Array.isArray(prev.rows) ? prev.rows.length : 0,
    note: 'previous quick run did not finish normally; completed rows from its journal are preserved',
  };
}

export function validateReportSummary(s) {
  const e = [];
  const need = (cond, msg) => { if (!cond) e.push(msg); };
  need(s && typeof s === 'object', 'summary must be object');
  if (!s || typeof s !== 'object') return e;
  need(s.schemaVersion === SCHEMA.report, 'schemaVersion must be ' + SCHEMA.report);
  need(s.stage === 'A01+A02', 'stage must be A01+A02');
  need(s.suite && s.suite.open === true && s.suite.blind === false && s.suite.synthetic === true, 'suite must be open, non-blind, synthetic');
  need(s.environment && s.environment.node && typeof s.environment.node.version === 'string', 'environment.node required');
  need(s.overall && ['pass','fail','unavailable'].includes(s.overall.status) && Number.isInteger(s.overall.exitCode), 'overall.status/exitCode required');
  need(Array.isArray(s.matrix) && s.matrix.length === 12, 'matrix must have 12 rows');
  for (const row of s.matrix ?? []) {
    need(typeof row.taskId === 'string' && row.environment && ['available','unavailable'].includes(row.environment.status), 'matrix row taskId/environment required');
    for (const k of ['baseline','reference','negative']) {
      const v = row[k];
      need(v && ['pass','fail'].includes(v.expected) && ['pass','fail','unavailable'].includes(v.actual) && ['match','mismatch','unavailable'].includes(v.status) && typeof v.durationMs === 'number', 'matrix row ' + k + ' expected/actual/status/durationMs required');
    }
    need(typeof row.durationMs === 'number', 'matrix row durationMs required');
  }
  need(s.matrixSummary && typeof s.matrixSummary.matchedRows === 'number', 'matrixSummary required');
  need(s.selftests && Array.isArray(s.selftests.results) && s.selftests.results.length > 0, 'selftests.results required');
  need(s.timing && typeof s.timing.quickDurationMs === 'number' && typeof s.timing.coldBuildMs === 'number', 'timing.quickDurationMs/coldBuildMs required');
  need(s.integrity && s.integrity.ok === true && s.integrity.tasksVerified === 12, 'integrity ok with 12 verified tasks required');
  need(s.syntheticSummary && Array.isArray(s.syntheticSummary.groups), 'syntheticSummary.groups required');
  need(s.syntheticPaired && s.syntheticPaired.compatibility && s.syntheticPaired.incompatibleRejected === true, 'syntheticPaired required');
  need(s.references && typeof s.references.report === 'string', 'references.report required');
  return e;
}

export function validateRunRecord(r) {
  const e = [];
  const need = (c, m) => { if (!c) e.push(m); };
  need(r && typeof r === 'object', 'run record must be object');
  if (!r || typeof r !== 'object') return e;
  need(r.schemaVersion === SCHEMA.runRecord, 'schemaVersion must be ' + SCHEMA.runRecord);
  need(typeof r.runId === 'string' && r.runId.length > 0, 'runId required');
  need(typeof r.taskId === 'string' && r.taskId.length > 0, 'taskId required');
  need(MODES.includes(r.mode), 'mode must be engine|product');
  need(typeof r.suite === 'string' && r.suite.length > 0, 'suite required');
  need(r.harness && typeof r.harness.name === 'string' && typeof r.harness.version === 'string' && r.harness.version.length > 0, 'harness.name/version required');
  need(typeof r.model === 'string' && r.model.length > 0, 'model required');
  need(typeof r.effort === 'string' && r.effort.length > 0, 'effort required');
  need(typeof r.permissions === 'string' && r.permissions.length > 0, 'permissions required');
  need(r.outcome && ['pass','fail','not_evaluated'].includes(r.outcome.correctness), 'outcome.correctness invalid');
  need(r.outcome && typeof r.outcome.firstAttempt === 'boolean', 'outcome.firstAttempt boolean required');
  need(r.outcome && typeof r.outcome.regression === 'boolean', 'outcome.regression boolean required');
  need(r.completion && typeof r.completion.complete === 'boolean' && typeof r.completion.normal === 'boolean', 'completion required');
  need(r.verification && ['verified','needs_isolation','unavailable','not_evaluated'].includes(r.verification.status), 'verification.status invalid');
  need(r.attempts && Number.isInteger(r.attempts.physical) && r.attempts.physical >= 0, 'attempts.physical required');
  need(r.tokens && typeof r.tokens === 'object', 'tokens metric object required');
  for (const k of ['input','cached','uncachedInput','output','reasoning','total']) {
    const t = r.tokens?.[k];
    need(t && (t.value === null || (typeof t.value === 'number' && Number.isFinite(t.value) && t.value >= 0)) && ['exact','lower_bound','unavailable'].includes(t.kind), 'tokens.' + k + ' must be metric with value/kind');
    if (t && t.kind === 'unavailable') need(t.value === null, 'unavailable token metric must be null, not zero');
  }
  if (r.durationMs !== undefined && r.durationMs !== null) need(typeof r.durationMs === 'number' && r.durationMs >= 0, 'durationMs invalid');
  else need(r.durationMs === null || r.durationMs === undefined, 'durationMs must be number|null');
  return e;
}
