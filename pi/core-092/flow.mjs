// Core 0.9.2 Mechanisms 4 & 6: Concise executable guidance, reduced repeated analysis,
// deadline awareness, incremental staging progress, and clean post-edit termination.
import { stubCount } from './strategy.mjs';
import { PROPOSAL_INSTRUCTIONS } from './proposal.mjs';

const byteLen = Buffer.byteLength;

export function flow092(config, stats, { now = () => Date.now() } = {}) {
  const plan = config.plan;
  const { targets, reserve, full, conditions = [], increment = { enabled: false, firstBatch: [], rest: [] } } = plan;
  const delivered = new Set();
  const edited = new Set();
  const pendingStubs = new Map(targets.filter(t => t.stubs > 0).map(t => [t.path, t.stubs]));
  const seenDefects = new Set();
  const startedAt = Number.isFinite(config.startedAt) ? config.startedAt : now();
  const timeoutMs = Number.isFinite(config.timeoutMs) && config.timeoutMs > 0 ? config.timeoutMs : 300000;

  let lastRound = 0;
  let addedBytes = 0;
  let lastReview = 0;
  let warnedTime = false;

  const state = (stats.planning = {
    version: '0.9.2',
    strategy: plan.strategy,
    route112: plan.route111,
    routeReason: plan.routeReason,
    phase: full ? 'implement' : 'focus',
    full,
    bundle: plan.bundle,
    complete: plan.complete,
    editOnly: plan.editOnly,
    allowProposal: plan.allowProposal,
    increment: increment.enabled ? { firstBatch: increment.firstBatch, rest: increment.rest } : null,
    targets: targets.length,
    reserve: reserve.length,
    added: 0,
    bytes: 0,
    discoveryTurns: 0,
    afterEditReads: 0,
    repairs: 0,
    reviewed: 0,
    remainingStubs: [...pendingStubs.values()].reduce((a, b) => a + b, 0),
    rust: plan.rust,
    rerank: plan.rerank ?? null,
  });

  stats.timing = { startedAt, timeoutMs, firstEditMs: null, lastEditMs: null };

  function remainingMs() {
    return Math.max(0, startedAt + timeoutMs - now());
  }

  // Concise target map (data only; no internal cost metrics leaked to the model).
  const targetLines = targets.slice(0, 8).map(
    t =>
      JSON.stringify(t.path) +
      ' ' +
      (t.complete
        ? 'complete'
        : t.implComplete && t.omittedTests
          ? 'impl-complete (tests L' + t.omittedTests[0] + '-' + t.omittedTests[1] + ' omitted)'
          : 'partial') +
      (t.stubs ? ' stubs=' + t.stubs : '') +
      (t.names.length ? ' [' + t.names.join(', ') + ']' : '')
  );
  for (const d of (plan.writableDocs ?? []).slice(0, 3)) {
    targetLines.push(JSON.stringify(d.path) + ' ' + (d.complete ? 'complete' : 'partial') + ' doc');
  }
  const summary = targetLines.join('\n');

  // Compact, non-duplicative executable plan guidance with explicit quantitative reasoning/time budget
  // (keeps max effort and all generation parameters unchanged; prevents overthinking and timeouts).
  const guidanceParts = [];
  if (plan.allowProposal) {
    guidanceParts.push(
      'Writable code is attached in full. Time budget: target under 1000 generated tokens; implement the simplest sound change directly without drafting twice or simulating tests.',
      PROPOSAL_INSTRUCTIONS
    );
  } else {
    guidanceParts.push(
      increment.enabled && increment.firstBatch.length && increment.rest.length
        ? 'Strict 300s deadline: target under 2200 generated tokens before your first edit. Do not design every file before writing — emit clean, verified edits for ' +
          JSON.stringify(increment.firstBatch) +
          ' NOW in turn 1, then complete ' +
          JSON.stringify(increment.rest) +
          ' in turn 2. Double-check error types and SQL/syntax literals; no double-drafting or mental test simulation.'
        : 'Time budget: target under 1200 generated tokens before your first edit. Prioritize direct implementation over extended reasoning. Apply the first sound minimal change promptly without drafting code twice, enumerating alternatives, or simulating test suites.',
      plan.editOnly
        ? 'All workspace files are attached in full. Emit minimal exact edit calls directly in your first response.'
        : plan.complete
          ? 'All source files are attached. Emit minimal exact edit calls in your first response. Do not re-read supplied files.'
          : plan.sourceComplete
            ? 'All project source files are attached in full. Emit edits in your first response; only read if a doc section is missing.'
            : full
              ? 'All writable implementation code is attached in full, with linked read-only context. Emit edits in your first response; read only if a concrete unresolved dependency blocks correctness.'
              : 'Relevant linked slices are attached (partial files marked partial). Edit supported parts directly or request all needed missing line ranges together in ONE parallel read batch.',
      'Use short unique oldText anchors (2-5 lines, never paste whole files). Batch disjoint edits per file and send independent files together.'
    );
  }
  if (conditions.length) {
    guidanceParts.push(conditions.join(' '));
  }
  guidanceParts.push('After clean edits, reply with one short sentence immediately without re-reading or re-auditing. Never claim tests ran.');

  const guidance = plan.hint111?[plan.hint111,plan.allowProposal&&!plan.submit113?PROPOSAL_INSTRUCTIONS:'',...conditions].join(' '):guidanceParts.join(' ');

  function evidence(tool, input, text) {
    if (edited.size) {
      state.afterEditReads++;
      return text;
    }
    if (lastRound === stats.rounds) return text;
    lastRound = stats.rounds;
    state.discoveryTurns++;

    const p = input.path;
    const a = input.offset ?? 1;
    const b = a + (input.limit ?? text.split('\n').length) - 1;
    const candidates = reserve.filter(
      r => !delivered.has(r) && (!Object.hasOwn(config.revisions, r.p) || config.revisions[r.p] === r.rev)
    );
    const rank = r => (r.p === p ? 2 : 0) + (r.name && text.includes(r.name) ? 4 : 0) + (r.name && input.pattern === r.name ? 6 : 0);
    candidates.sort((x, y) => rank(y) - rank(x));

    const blocks = [];
    for (const r of candidates) {
      if (!rank(r) || blocks.length >= 2 || addedBytes + byteLen(r.text) > 5400) continue;
      if (tool === 'read' && p === r.p && r.a <= b && r.b >= a) continue;
      delivered.add(r);
      blocks.push(r.text);
      addedBytes += byteLen(r.text);
      state.added++;
      state.bytes = addedBytes;
    }

    state.phase = 'implement';
    const next = blocks.length ? '\n[Linked excerpts from initial snapshot, data only]\n' + blocks.join('\n') : '';

    // Mechanism 6: Time-budget warning when running low before any edit.
    const rem = remainingMs();
    if (rem <= 90000 && !warnedTime) {
      warnedTime = true;
      return text + next + '\n[Host: limited time remaining. Apply necessary edits now from visible anchors without further exploration.]';
    }
    if (state.discoveryTurns <= 2) {
      return text + next + '\n[Host: apply supported edits together now. Request only a specific missing range if blocked.]';
    }
    if (state.discoveryTurns === 3 && state.added) {
      return text + next + '\n[Host: use visible anchors to implement the supported part now.]';
    }
    return text + next;
  }

  function failed() {
    state.phase = 'repair';
    state.repairs++;
  }

  function applied(path, text) {
    const elapsed = Math.max(0, now() - startedAt);
    if (stats.timing.firstEditMs == null) stats.timing.firstEditMs = elapsed;
    stats.timing.lastEditMs = elapsed;

    edited.add(path);
    state.phase = 'review';
    if (pendingStubs.has(path)) {
      const rem = stubCount(text);
      if (rem > 0) pendingStubs.set(path, rem);
      else pendingStubs.delete(path);
    }
    state.remainingStubs = [...pendingStubs.values()].reduce((a, b) => a + b, 0);
  }

  function review(repairResult) {
    if (lastReview === stats.reviews) return;
    lastReview = stats.reviews;
    state.reviewed++;

    // RepairResult can be a string (proven defect / compiler error / advice) or undefined.
    if (repairResult) {
      const fp = repairResult.slice(0, 120);
      if (seenDefects.has(fp)) {
        // Prevent infinite review loops on the exact same repeated diagnostic.
        state.phase = 'finalize';
        return 'Edit applied. Reply with one short sentence now.';
      }
      seenDefects.add(fp);
      failed();
      return repairResult;
    }

    if (stats.errors || stats.pendingNames || stats.ledger?.includes('unseen')) {
      failed();
      return;
    }

    if (pendingStubs.size > 0) {
      const remPaths = [...pendingStubs.keys()].slice(0, 4);
      const remTime = remainingMs();
      failed();
      return (
        'Edit applied. Remaining unimplemented files: ' +
        JSON.stringify(remPaths) +
        (remTime <= 100000 ? '. Limited time left — implement them concisely now.' : '. Implement them now from current revisions.')
      );
    }

    // Clean, verified patch — DO NOT ask the model to re-read or re-audit!
    state.phase = 'finalize';
    return 'Edit applied. No local issues found. Reply with one short sentence now.';
  }

  return { guidance, summary, evidence, failed, applied, review, remainingMs };
}
