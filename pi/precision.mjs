// Native hints identify a candidate, never edit evidence. The read layer
// independently resolves a unique definition against the current snapshot.
export function nativeFocus(row) {
  const pick = row?.selection;
  if (pick?.mode !== 'adaptive') return null;
  const signals = row.signals?.candidates ?? [];
  const exact = signals.filter(c => c.isDefinition && c.exactSymbol);
  if (exact.length !== 1) return null;
  const match = exact[0];
  const {path,line,symbol} = match;
  // Adaptive hints suppress paths already present in the task. An exact
  // file + symbol match still works for a direct read of that same file.
  const named = match.exactFilename && pick.suppressed?.some(c =>
    c.reason === 'user-path' && c.path === path && c.symbol === symbol);
  if (!named && (pick.confidence !== 'high' || pick.rows[0]?.[0] !== path ||
      pick.rows[0]?.[1] !== line || pick.rows[0]?.[2] !== symbol)) return null;
  if (!match?.isDefinition || !match.exactSymbol || match.generic ||
      match.sameSymbolCount > 1 || !Number.isSafeInteger(line) || line < 1 ||
      typeof symbol !== 'string' || !/^[A-Za-z_][\w.]{0,119}$/u.test(symbol)) return null;
  return {path,line,symbol};
}

// Allocate one shared allowance for the whole response, including parallel
// tool calls. Approximate new input locally; never charge generated reasoning
// that isn't replayed on the wire.
export function createReadPlan() {
  let candidate = null, remaining = Infinity;
  return {
    setCandidate(row) { candidate = nativeFocus(row); },
    invalidate() { candidate = null; },
    take(path) {
      if (candidate?.path !== path) return undefined;
      const found = candidate;
      candidate = null;
      return found;
    },
    begin(budget, items) {
      remaining = Number.isFinite(budget?.guidanceTokens)
        ? Math.max(0, Math.floor(budget.guidanceTokens * 4) -
            Buffer.byteLength(JSON.stringify(items.filter(x => x.type !== 'reasoning'))))
        : Infinity;
    },
    consume(text) { remaining = Math.max(0, remaining - Buffer.byteLength(JSON.stringify(text))); },
    stride(args, result) {
      if (args.forceFull || args.offset !== undefined || result.status !== 'ok' ||
          result.data?.format !== 'read-ranges-v1' || result.data.directedDenied ||
          !Array.isArray(result.evidence)) return 1;
      const lines = result.evidence.reduce((t,e) => t + e.endLine - e.startLine + 1, 0);
      if (lines < 36 || result.output.includes('[REDACTED]')) return 1;
      const tight = Buffer.byteLength(JSON.stringify(result.output)) > remaining;
      return tight || lines >= 96 ? 4 : 2;
    },
  };
}
