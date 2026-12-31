import {visibleEditSpans} from '../../dist/src/context/visible-read.js';

// This ledger describes evidence returned by tools, not a proof that every
// returned line survived later context compression or was seen by the model.
export function summarize(events, receipts, aggregate) {
  const seen = new Map();
  const calls = new Map(), closed = new Set();
  let ordinal = 0, attempts = 0, rejected = 0, firstAttempt = null;
  let firstApplied = null, lastApplied = null;
  const reads = {read:0, search:0, local:0, freshLines:0, repeatedLines:0,
    fullRepeats:0, noLiteral:0, failed:0};
  let before = null;
  for (const {kind, payload:p} of events) {
    if (kind === 'model.completed') {
      ordinal = p.ordinal070 ?? ordinal + 1;
      for (const c of p.output) {
        if (c.type !== 'function_call') continue;
        calls.set(c.call_id, c.name);
        if (c.name === 'edit') {
          attempts++;
          firstAttempt ??= ordinal;
        }
      }
      continue;
    }
    if (kind !== 'tool.result' && kind !== 'local.read') continue;
    if (closed.has(p.callId)) continue;
    closed.add(p.callId);
    const name = kind === 'local.read' ? 'local' : calls.get(p.callId);
    if (name === 'edit') {
      if (p.status === 'applied') {
        firstApplied ??= ordinal;
        lastApplied = ordinal;
        before ??= {...reads};
      }
      if (p.status === 'rejected') rejected++;
    }
    if (!['local','read','search'].includes(name)) continue;
    reads[name]++;
    if (p.status !== 'ok') { reads.failed++; continue; }
    const spans = visibleEditSpans(p);
    if (!spans.length) { reads.noLiteral++; continue; }
    let fresh = 0;
    for (const span of spans) {
      const key = JSON.stringify([span.path,span.revision]);
      if (!seen.has(key)) seen.set(key,new Set());
      const lines = seen.get(key);
      for (let n=span.startLine; n<=span.endLine; n++) {
        if (lines.has(n)) reads.repeatedLines++;
        else { lines.add(n); fresh++; }
      }
    }
    reads.freshLines += fresh;
    if (!fresh) reads.fullRepeats++;
  }
  const through = receipts.slice(0, firstApplied ?? receipts.length);
  return {
    version:1, reads, attempts, rejected, firstAttempt, firstApplied, lastApplied,
    afterLastApplied:lastApplied === null ? null : receipts.length-lastApplied,
    throughFirstApplied:{
      reached:firstApplied !== null, posts:through.length,
      missingUsage:through.filter(a=>!Number.isSafeInteger(a.usage?.input_tokens) ||
        !Number.isSafeInteger(a.usage?.output_tokens)).length,
      tokens:aggregate(through), reads:before ?? reads,
    },
  };
}
