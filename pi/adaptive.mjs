// Shledy Pi 0.5.4 — adaptive read budget, semantic slicing and repeat-search guard.
// Pure in-process logic: no I/O, no model calls, no new dependencies.
// A trimmed read is rebuilt in the same read-ranges-v1 wire format the reader
// emits, so only literally displayed rows become edit evidence. Omitted lines
// are listed explicitly with a continuation call; nothing is silently hidden.
import { createHash } from 'node:crypto';
import { symbols } from '../dist/src/index/project-symbols.js';
import { visibleEditSpans } from '../dist/src/context/visible-read.js';

export const ADAPTIVE_READ_VERSION = 1;
export const ADAPTIVE_DEFAULTS = Object.freeze({
  initialBudget: 7168,   // first read turn: enough for one function-menu pick
  baseBudget: 3072,      // ordinary exploration (2-5 KiB hypothesis)
  complexBudget: 6144,   // multi-file / multi-range analysis (5-9 KiB hypothesis)
  repairBudget: 10240,   // after a rejected edit or a tool error
  lastBudget: 24576,     // last request: no tightening
  minBudget: 2560,
  minCall: 768,
  hintWindow: 8,
  headStart: 14,         // head lines kept from a span that starts at line 1
  headMid: 5,            // head lines kept from a mid-file span
  symbolPassBytes: 8192, // symbol/pick reads at or below this size are never trimmed
  unionSearch: true,     // literal-choice 'a|b' union semantics (engine passes qualityMode)
  trimSlack: 0.15,       // do not chop output that only barely exceeds its allowance
  trimSlackBytes: 256,
});

const utf8 = s => Buffer.byteLength(typeof s === 'string' ? s : '', 'utf8');
const hashKey = s => createHash('sha256').update(String(s)).digest('hex').slice(0, 24);
const isInt = n => Number.isSafeInteger(n);
const plainOpenArgs = args => Boolean(args) && args.also === undefined && args.symbol === undefined && args.pick === undefined && args.offset === undefined && args.startLine === undefined && args.endLine === undefined;
const rangeOnPath = p => {
  if (typeof p !== 'string') return false;
  const m = /^[^:\\\r\n]+:([1-9]\d{0,7})-([1-9]\d{0,7})$/.exec(p);
  return Boolean(m && Number(m[2]) - Number(m[1]) + 1 > 120);
};
function evidenceFingerprint(result) {
  const es = Array.isArray(result?.evidence) ? result.evidence : [];
  const parts = [];
  for (const e of es) if (e && typeof e.path === 'string' && typeof e.revision === 'string') parts.push(e.path + '\0' + e.revision);
  return hashKey([...new Set(parts)].sort().join('\n'));
}

function indentOf(row) {
  let n = 0;
  for (const ch of row) { if (ch === ' ') n++; else if (ch === '\t') n += 4; else break; }
  return n;
}
function stripStringsComments(row) {
  let out = '';
  let quote = '';
  for (let i = 0; i < row.length; i++) {
    const c = row[i], n = row[i + 1];
    if (quote) {
      if (c === '\\') { i++; continue; }
      if (c === quote) quote = '';
      continue;
    }
    if (c === '/' && n === '/') break;
    if (c === '#') break;
    if (c === '"' || c === "'" || c === String.fromCharCode(96)) { quote = c; continue; }
    out += c;
  }
  return out;
}
const indentedLanguage = path => /\.(gd|py|gds|gdscript)$/i.test(path);

// Mirrors src/tools/literal-choice.ts: only a well-formed union of up to eight
// identifier-like literals is split; '||', spaced ' | ', escaped pipes and regex-
// looking terms stay one literal string.
const UNION_TERM_RE = /^[$\p{L}_][$\p{L}\p{N}_. ()=,:'"]{0,79}(?:\\?\(|\\s\*=)?$/u;
export function splitQueryTerms(query) {
  if (typeof query !== 'string') return null;
  if (!query.includes('|') || query.includes('\\|')) return [query];
  const terms = query.split('|');
  if (!terms.length || terms.length > 8 || terms.some(t => !UNION_TERM_RE.test(t))) return [query];
  return terms;
}

export function nameWords(name) {
  const out = [];
  for (const part of String(name || '').split(/[^A-Za-z0-9]+/)) if (part.length >= 3) out.push(part.toLowerCase());
  const camel = String(name || '').match(/[A-Z]?[a-z]+|[A-Z]+(?![a-z])|\d+/g) || [];
  for (const w of camel) if (w.length >= 3) out.push(w.toLowerCase());
  return [...new Set(out)];
}

function taskWords(task) {
  const out = new Set();
  if (typeof task !== 'string') return out;
  for (const m of task.matchAll(/[A-Za-z_][A-Za-z0-9_]{2,}/g)) out.add(m[0].toLowerCase());
  return out;
}

function normalizeState(saved) {
  const state = {
    v: ADAPTIVE_READ_VERSION,
    turns: 0,
    stats: { turns: 0, reads: 0, budgeted: 0, trimmed: 0, originalBytes: 0, keptBytes: 0, savedBytes: 0, omittedLines: 0, searchRepeats: 0, searchSavedBytes: 0 },
    hints: [],    // [[path, revision|null, [[line, weight], ...]], ...]
    searches: [], // [[keyHash, callId, hits, bytes], ...]
  };
  if (!saved || typeof saved !== 'object') return state;
  if (isInt(saved.turns) && saved.turns >= 0) state.turns = saved.turns;
  if (saved.stats && typeof saved.stats === 'object') {
    for (const k of Object.keys(state.stats)) if (isInt(saved.stats[k]) && saved.stats[k] >= 0) state.stats[k] = saved.stats[k];
  }
  if (Array.isArray(saved.hints)) {
    let total = 0;
    for (const h of saved.hints.slice(0, 24)) {
      if (!Array.isArray(h) || typeof h[0] !== 'string' || h[0].length > 1048 || total >= 600) continue;
      const rev = typeof h[1] === 'string' && /^[a-f0-9]{64}$/.test(h[1]) ? h[1] : null;
      const lines = [];
      for (const e of Array.isArray(h[2]) ? h[2] : []) {
        if (!Array.isArray(e) || !isInt(e[0]) || e[0] < 1 || !isInt(e[1]) || e[1] < 1 || e[1] > 9) continue;
        lines.push([e[0], e[1]]); total++;
        if (lines.length >= 120 || total >= 600) break;
      }
      if (lines.length) state.hints.push([h[0], rev, lines]);
    }
  }
  if (Array.isArray(saved.searches)) {
    for (const s of saved.searches.slice(-48)) {
      if (!Array.isArray(s) || typeof s[0] !== 'string' || !/^[a-f0-9]{24}$/.test(s[0])) continue;
      const pathHash = typeof s[4] === 'string' && /^[a-f0-9]{16}$/.test(s[4]) ? s[4] : null;
      const termHashes = Array.isArray(s[5]) ? s[5].filter(h => typeof h === 'string' && /^[a-f0-9]{16}$/.test(h)).slice(0, 16) : [];
      if (!pathHash || !termHashes.length) continue;
      const revHash = typeof s[7] === 'string' && /^[a-f0-9]{24}$/.test(s[7]) ? s[7] : null;
      state.searches.push([s[0], typeof s[1] === 'string' ? s[1].slice(0, 80) : '', isInt(s[2]) ? Math.max(0, s[2]) : 0, isInt(s[3]) ? Math.max(0, s[3]) : 0, pathHash, [...new Set(termHashes)].sort(), s[6] === true, revHash]);
    }
  }
  return state;
}

function parseReadSpans(result) {
  const data = result?.data;
  if (!data || data.format !== 'read-ranges-v1' || data.presentation !== undefined || data.numberedSource !== undefined) return null;
  if (data.directedDenied === true) return null;
  if (typeof result.output !== 'string' || utf8(result.output) > 65536) return null;
  const es = result.evidence, ranges = data.directedLiteralRanges;
  if (!Array.isArray(es) || !es.length || es.length > 200 || !Array.isArray(ranges) || ranges.length !== es.length) return null;
  const rows = result.output.split('\n');
  const spans = [];
  let prevEnd = -1;
  for (let i = 0; i < es.length; i++) {
    const e = es[i], d = ranges[i];
    if (!e || !d) return null;
    if (e.complete !== true || typeof e.path !== 'string' || typeof e.revision !== 'string' || !/^[a-f0-9]{64}$/.test(e.revision)) return null;
    if (!isInt(e.startLine) || !isInt(e.endLine) || e.startLine < 1 || e.endLine < e.startLine || e.endLine - e.startLine >= 400) return null;
    if (d.path !== e.path || d.revision !== e.revision || d.startLine !== e.startLine || d.endLine !== e.endLine) return null;
    if (!isInt(d.rowOffset) || d.rowOffset < 1 || d.rowOffset - 1 <= prevEnd) return null;
    if (!result.revisions || result.revisions[e.path] !== e.revision) return null;
    const header = rows[d.rowOffset - 1];
    const prefix = e.path + ' @' + e.revision + ' lines ' + e.startLine + '-' + e.endLine + ' / ';
    if (typeof header !== 'string' || !header.startsWith(prefix)) return null;
    const total = Number(header.slice(prefix.length));
    if (!isInt(total) || total < e.endLine || header !== prefix + total) return null;
    const n = e.endLine - e.startLine + 1;
    const lines = rows.slice(d.rowOffset, d.rowOffset + n);
    if (lines.length !== n) return null;
    prevEnd = d.rowOffset - 1 + n;
    spans.push({ path: e.path, revision: e.revision, startLine: e.startLine, endLine: e.endLine, totalLines: total, lines });
  }
  return spans;
}

export function createAdaptiveReader({ task = '', state: savedState = null, options = {} } = {}) {
  const config = { ...ADAPTIVE_DEFAULTS, ...(options && typeof options === 'object' ? options : {}) };
  const state = normalizeState(savedState);
  const terms = taskWords(task);
  let turn = null;          // {ordinal, budget, spent, readsLeft, context}
  let menuHints = [];       // [{path, line, weight}] from navigation menu (no revision)
  let pendingSearch = null; // {key, terms} set by beginSearch for the next search execution

  function addTermWords(name) {
    for (const w of nameWords(name)) if (w.length >= 4 && terms.size < 96) terms.add(w);
  }
  function setNavigation(navigation) {
    menuHints = [];
    if (typeof navigation !== 'string' || !navigation || utf8(navigation) > 2048) return;
    const start = navigation.indexOf('[[');
    if (start < 0) return;
    try {
      const rows = JSON.parse(navigation.slice(start));
      if (!Array.isArray(rows)) return;
      for (const r of rows.slice(0, 8)) {
        if (!Array.isArray(r) || r.length < 4) continue;
        const [, path, line, symbol] = r;
        if (typeof path === 'string' && isInt(line) && line >= 1 && typeof symbol === 'string') {
          menuHints.push({ path, line, weight: 4 });
          addTermWords(symbol);
        }
      }
    } catch { /* navigation stays advisory */ }
  }
  function hintMapFor(span) {
    const map = new Map();
    for (const [path, rev, lines] of state.hints) {
      if (path !== span.path) continue;
      if (rev !== null && rev !== span.revision) continue;
      for (const [line, weight] of lines) map.set(line, Math.max(map.get(line) ?? 0, weight));
    }
    for (const h of menuHints) {
      if (h.path === span.path && h.line >= span.startLine && h.line <= span.endLine) map.set(h.line, Math.max(map.get(h.line) ?? 0, h.weight));
    }
    return map;
  }

  function beginTurn({ ordinal = null, calls = [], context = {} } = {}) {
    pendingSearch = null;
    state.turns += 1;
    state.stats.turns += 1;
    const pending = Array.isArray(calls) ? calls.filter(Boolean) : [];
    const ctx = context && typeof context === 'object' ? context : {};
    const rounds = isInt(ctx.rounds) ? ctx.rounds : 0;
    // forceFull and a bare first-turn open read are exempt from the shared budget,
    // so they must not consume a share or starve parallel ordinary reads.
    const exemptRead = args => args?.forceFull === true || (rounds === 0 && plainOpenArgs(args));
    const readCalls = pending.filter(c => c.name === 'read' && !exemptRead(c.args));
    const reads = readCalls.length;
    if (!reads) { turn = { ordinal, budget: 0, spent: 0, readsLeft: 0, context }; return turn; }
    const left = isInt(ctx.left) ? ctx.left : 99;
    const files = isInt(ctx.visibleFiles) ? ctx.visibleFiles : 0;
    const rows = isInt(ctx.visibleRows) ? ctx.visibleRows : 0;
    const inputTokens = isInt(ctx.inputTokens) ? ctx.inputTokens : 0;
    const multiRange = readCalls.some(c => (Array.isArray(c.args?.also) && c.args.also.length >= 2) ||
      (Array.isArray(c.args?.pick) && c.args.pick.length >= 2) ||
      (isInt(c.args?.startLine) && isInt(c.args?.endLine) && (c.args.endLine - c.args.startLine + 1) > 120) ||
      rangeOnPath(c.args?.path));
    let budget;
    if (rows === 0 && rounds === 0) budget = config.initialBudget;
    else if (left <= 1) budget = config.lastBudget;
    else if (ctx.repair === true) budget = config.repairBudget;
    else if (reads >= 2 || files >= 3 || rows >= 300 || multiRange) budget = config.complexBudget;
    else budget = config.baseBudget;
    if (left > 1 && inputTokens > 0) {
      if (inputTokens >= 35000) budget = Math.floor(budget * 0.7);
      else if (inputTokens >= 20000) budget = Math.floor(budget * 0.85);
    }
    const originalBudget=budget;
    if(config.protect && Number.isFinite(ctx.readLimit))budget=Math.min(budget,ctx.readLimit);
    budget = Math.max(config.minBudget, budget);
    turn = { ordinal, budget, originalBudget, spent: 0, readsLeft: reads, context: ctx };
    return turn;
  }

  function nextReadAllowance() {
    if (!turn || turn.readsLeft <= 0) return Infinity;
    const remaining = Math.max(0, turn.budget - turn.spent);
    const share = Math.floor(remaining / turn.readsLeft);
    turn.readsLeft -= 1;
    return Math.max(config.minCall, share);
  }
  function account(bytes) {
    if (!turn) return;
    turn.spent = Math.min(turn.budget, turn.spent + Math.max(0, bytes));
  }

  function observeSearch({ args = {}, result = null } = {}) {
    if (!result || result.status !== 'ok' || !Array.isArray(result.evidence)) return;
    const byKey = new Map();
    for (const e of result.evidence.slice(0, 120)) {
      if (!e || typeof e.path !== 'string' || typeof e.revision !== 'string' || !isInt(e.startLine)) continue;
      const key = e.path + '\0' + e.revision;
      let row = byKey.get(key);
      if (!row) { row = { path: e.path, revision: e.revision, lines: [] }; byKey.set(key, row); }
      const lo = e.startLine, hi = isInt(e.endLine) && e.endLine >= e.startLine ? e.endLine : e.startLine;
      for (let ln = lo; ln <= Math.min(hi, lo + 40); ln++) row.lines.push([ln, 2]);
    }
    if (!byKey.size) return;
    const next = state.hints.slice();
    for (const row of byKey.values()) {
      const idx = next.findIndex(h => h[0] === row.path && h[1] === row.revision);
      if (idx >= 0) {
        const cur = next[idx];
        const merged = new Map(cur[2]);
        for (const [ln, w] of row.lines) merged.set(ln, Math.max(merged.get(ln) ?? 0, w));
        next[idx] = [cur[0], cur[1], [...merged.entries()].sort((a, b) => b[1] - a[1] || a[0] - b[0]).slice(0, 120)];
      } else if (next.length < 24) {
        next.push([row.path, row.revision, row.lines.slice(0, 120)]);
      }
    }
    state.hints = next;
    if (pendingSearch) {
      const key = pendingSearch.key;
      const entry = [key, typeof result.callId === 'string' ? result.callId.slice(0, 80) : '', result.evidence.length, utf8(result.output), pendingSearch.pathHash, pendingSearch.termHashes.slice(), result.complete === true, evidenceFingerprint(result)];
      const existing = state.searches.findIndex(s => s[0] === key);
      if (existing >= 0) state.searches[existing] = entry;
      else { state.searches.push(entry); if (state.searches.length > 48) state.searches.shift(); }
      pendingSearch = null;
    }
  }

  function beginSearch(args) {
    pendingSearch = null;
    if (!args || typeof args !== 'object') return null;
    if (args.from !== undefined || args.revision !== undefined || args.forceFull === true ||
        args.also !== undefined || args.ranges !== undefined || args.related !== undefined) return null;
    let queryKey = null;
    if (typeof args.query === 'string') queryKey = args.query;
    else if (typeof args.symbol === 'string') queryKey = 'symbol:' + args.symbol;
    else if (typeof args.map === 'string') queryKey = 'map:' + args.map;
    if (queryKey === null) return null;
    const parts = (config.unionSearch === true ? splitQueryTerms(queryKey) : [queryKey]) || [];
    const norm = [...new Set(parts.map(t => t.trim().toLowerCase()).filter(Boolean))].sort();
    if (config.unionSearch === true) {
      for (const part of parts) {
        for (const raw of part.split(/[^A-Za-z0-9_]+/)) {
          if (!raw || terms.size >= 96) continue;
          for (const w of nameWords(raw)) if (w.length >= 3) terms.add(w);
        }
      }
    }
    const pathHash = hashKey(String(args.path ?? '') + '\0' + (isInt(args.context) ? args.context : '') + '\0' + (isInt(args.limit) ? args.limit : '')).slice(0, 16);
    const termHashes = [...new Set(norm.map(t => hashKey(t).slice(0, 16)))].sort();
    pendingSearch = { key: hashKey(JSON.stringify([pathHash, termHashes])), pathHash, termHashes };
    return pendingSearch;
  }
  function repeatedSearch(args, token, result) {
    if (!token || !result || result.status !== 'ok' || typeof result.output !== 'string') return null;
    const outBytes = utf8(result.output);
    if (outBytes < 160) return null;
    let match = null;
    const currentRev = evidenceFingerprint(result);
    for (let i = state.searches.length - 1; i >= 0; i--) {
      const [key, callId, hits, bytes, pathHash, termHashes, complete, revHash] = state.searches[i];
      if (pathHash !== token.pathHash || !Array.isArray(termHashes)) continue;
      // A cited earlier result is only valid for the same file revisions (out-of-band edits invalidate it).
      if (revHash !== currentRev) continue;
      // Reordered identical term set is the same request. A narrower subset is only
      // covered when the earlier, broader search was complete (not truncated by limit/bytes);
      // otherwise a truncated union search may have hidden matches of the narrower term.
      if (key === token.key || (complete === true && token.termHashes.every(h => termHashes.includes(h)))) { match = { callId, hits, bytes }; break; }
    }
    if (!match) return null;
    pendingSearch = null;
    const note = '[already searched: call ' + (match.callId || 'earlier') + ' returned ' + match.hits + ' hit line(s) at the current revision; reuse those lines or read a narrower range]';
    if (utf8(note) + 12 >= outBytes) return null;
    const saved = outBytes - utf8(note);
    state.stats.searchRepeats += 1;
    state.stats.searchSavedBytes += saved;
    return {
      savedBytes: saved,
      result: {
        ...result,
        output: note,
        complete: false,
        evidence: [],
        revisions: {},
        data: { code: 'ADAPTIVE_SEARCH_REPEAT', adaptiveRead: { v: 1, repeatOf: match.callId || '', originalBytes: outBytes } },
      },
    };
  }

  function afterMutation(result = null) {
    // A successful (or unknown) mutation invalidates line hints and the search ledger.
    if (result && result.status === 'rejected') return;
    state.hints = [];
    state.searches = [];
    menuHints = [];
  }

  function blocksForSpan(span) {
    let sym = null;
    try { sym = symbols(span.path, span.lines.join('\n'), span.revision); } catch { sym = null; }
    const defs = [];
    if (sym && Array.isArray(sym.sites)) {
      for (const s of sym.sites) {
        if (!s || (s.kind !== 'def' && s.kind !== 'type' && s.kind !== 'signal')) continue;
        const idx = (s.line | 0) - 1;
        if (idx < 0 || idx >= span.lines.length) continue;
        if (!defs.some(d => d.idx === idx && d.name === s.name)) defs.push({ idx, name: String(s.name || ''), kind: s.kind });
      }
    }
    defs.sort((a, b) => a.idx - b.idx);
    const total = span.lines.length;
    const blocks = [];
    if (!defs.length || defs[0].idx > 0) {
      const endIdx = defs.length ? defs[0].idx - 1 : total - 1;
      blocks.push({ a: 0, b: endIdx, name: '', kind: 'header', score: 24 });
    }
    const indented = indentedLanguage(span.path);
    for (let i = 0; i < defs.length; i++) {
      const d = defs[i];
      const nextIdx = i + 1 < defs.length ? defs[i + 1].idx : total;
      let endIdx;
      if (indented) {
        const baseIndent = indentOf(span.lines[d.idx]);
        endIdx = Math.min(total - 1, nextIdx - 1);
        for (let j = d.idx + 1; j < total && j < nextIdx; j++) {
          const row = span.lines[j];
          if (!row.trim()) continue;
          if (row.trimStart().startsWith('#')) continue;
          if (indentOf(row) <= baseIndent) { endIdx = j - 1; break; }
        }
      } else {
        endIdx = Math.min(total - 1, nextIdx - 1);
        let depth = 0, seen = false, stop = -1;
        for (let j = d.idx; j < total && j < nextIdx; j++) {
          const code = stripStringsComments(span.lines[j]);
          for (const ch of code) { if (ch === '{') { depth++; seen = true; } else if (ch === '}') depth--; }
          if (seen && depth <= 0) { stop = j; break; }
        }
        if (seen && stop >= 0) endIdx = stop;
        else if (!seen) endIdx = Math.min(total - 1, d.idx + 3);
      }
      if (endIdx < d.idx) endIdx = d.idx;
      blocks.push({ a: d.idx, b: endIdx, name: d.name, kind: d.kind, score: 0 });
    }
    return { defs, blocks };
  }

  function scoreSpanBlocks(span, blocks, hintLines) {
    for (const b of blocks) {
      let score = b.score || 0;
      const lo = span.startLine + b.a, hi = span.startLine + b.b;
      for (const [line, w] of hintLines) if (line >= lo && line <= hi) { score += 60 + w * 12; break; }
      if (b.name) {
        let hits = 0;
        for (const w of nameWords(b.name)) if (terms.has(w)) hits++;
        if (hits) score += 30 + Math.min(hits, 3) * 12;
        if (terms.has(b.name.toLowerCase())) score += 24;
      }
      if (b.kind === 'type') score += 14;
      if (b.kind === 'signal') score += 16;
      const text = span.lines.slice(b.a, b.b + 1).join('\n');
      if (/\.connect\s*\(|\.emit\s*\(|emit_signal\s*\(|\bconnect\s*\(/.test(text)) score += 8;
      b.score = score;
    }
  }

  // Exact rebuild of a read-ranges-v1 result from kept line sets.
  function rebuild(result, spans, kept, notesDefs) {
    const rows = [];
    const evidence = [];
    const ranges = [];
    const readRanges = [];
    let keptLines = 0, omittedLines = 0;
    const gaps = [];
    const haveReadRanges = Array.isArray(result.data.directedReadRanges);
    for (let si = 0; si < spans.length; si++) {
      const span = spans[si];
      const set = kept[si];
      const intervals = [];
      let start = -1;
      for (let i = 0; i <= span.lines.length; i++) {
        const on = i < span.lines.length && set.has(i);
        if (on && start < 0) start = i;
        if (!on && start >= 0) { intervals.push([start, i - 1]); start = -1; }
      }
      let gapStart = -1;
      for (let i = 0; i <= span.lines.length; i++) {
        const off = i < span.lines.length && !set.has(i);
        if (off && gapStart < 0) gapStart = i;
        if (!off && gapStart >= 0) { gaps.push({ span, si, a: span.startLine + gapStart, b: span.startLine + i - 1 }); omittedLines += i - gapStart; gapStart = -1; }
      }
      for (const [a, b] of intervals) {
        const startLine = span.startLine + a, endLine = span.startLine + b;
        rows.push(span.path + ' @' + span.revision + ' lines ' + startLine + '-' + endLine + ' / ' + span.totalLines);
        const rowOffset = rows.length; // 1-based index of the header row
        for (let i = a; i <= b; i++) rows.push(span.lines[i]);
        keptLines += b - a + 1;
        evidence.push({ path: span.path, revision: span.revision, startLine, endLine, complete: true });
        ranges.push({ path: span.path, revision: span.revision, startLine, endLine, rowOffset });
        if (haveReadRanges) readRanges.push({ path: span.path, revision: span.revision, startLine, endLine, totalLines: span.totalLines, complete: true });
      }
    }
    if (!evidence.length) return null;
    const noteTexts = [];
    for (let si = 0; si < spans.length; si++) {
      const span = spans[si];
      const own = gaps.filter(g => g.si === si);
      if (!own.length) continue;
      const shown = own.slice(0, 3).map(g => 'L' + g.a + (g.b > g.a ? '-' + g.b : '')).join(',');
      const more = own.length > 3 ? ' (+' + (own.length - 3) + ' gaps)' : '';
      const first = own[0];
      // List definitions from ALL omitted gaps of this span, highest task score first,
      // as many as fit into the compact note budget (so a model can pick the exact range).
      const inGap = ln => own.some(g => ln >= g.a && ln <= g.b);
      const allDefs = (notesDefs.get(si) || []).filter(d => inGap(d.line)).sort((x, y) => (y.score - x.score) || (x.line - y.line));
      const call = 'read({path:' + JSON.stringify(span.path) + ',startLine:' + first.a + ',endLine:' + first.b + '})';
      const basePrefix = '[adaptive ' + span.path + ': omitted ' + shown + more;
      const callPart = '; continue ' + call + ']';
      const maxNote = 460;
      let defPart = '', defCount = 0, tried = 0;
      for (const d of allDefs) {
        if (defCount >= 12 || tried++ >= 28) break;
        const piece = (defCount ? ', ' : '') + d.name + '@L' + d.line;
        if (utf8(basePrefix + '; defs ' + defPart + piece + callPart) > maxNote) continue;
        defPart += piece; defCount += 1;
      }
      let note = basePrefix + (defPart ? '; defs ' + defPart : '') + callPart;
      if (utf8(note) > maxNote + 20) note = basePrefix + callPart;
      noteTexts.push(note);
    }
    rows.push(...noteTexts);
    const output = rows.join('\n');
    const rebuilt = {
      ...result,
      output,
      complete: false,
      evidence,
      revisions: { ...result.revisions },
      data: {
        ...result.data,
        directedLiteralRanges: ranges,
        adaptiveRead: { v: 1, originalBytes: utf8(result.output), keptBytes: utf8(output), omittedLines, gaps: gaps.length },
      },
    };
    if (haveReadRanges) rebuilt.data.directedReadRanges = readRanges;
    if (evidence.length === 1) {
      rebuilt.data.path = evidence[0].path; rebuilt.data.revision = evidence[0].revision;
      rebuilt.data.startLine = evidence[0].startLine; rebuilt.data.endLine = evidence[0].endLine;
    } else {
      delete rebuilt.data.path; delete rebuilt.data.revision; delete rebuilt.data.startLine; delete rebuilt.data.endLine;
    }
    return { rebuilt, gaps, evidence, keptLines, omittedLines, outputBytes: utf8(output) };
  }

  function finalizeMetadata(built, spans, result) {
    const { rebuilt, gaps } = built;
    const data = rebuilt.data;
    if (Array.isArray(result.data.directedMissing)) {
      const missing = result.data.directedMissing.filter(x => x && typeof x === 'object').map(x => ({ ...x }));
      for (const g of gaps) missing.push({ path: g.span.path, revision: g.span.revision, startLine: g.a, endLine: g.b });
      data.directedMissing = missing.slice(0, 64);
    }
    const requested = Array.isArray(result.data.targetedRequested) ? result.data.targetedRequested.filter(x => x && typeof x === 'object') : [];
    if (requested.length || Array.isArray(result.data.targetedMissing)) {
      const cur = (Array.isArray(result.data.targetedMissing) ? result.data.targetedMissing : []).filter(x => x && typeof x === 'object').map(x => ({ ...x }));
      for (const g of gaps) {
        const req = requested.find(r => r.path === g.span.path && r.revision === g.span.revision && isInt(r.startLine) && isInt(r.endLine) && r.startLine <= g.a && r.endLine >= g.b);
        const kind = req && typeof req.kind === 'string' ? req.kind : 'bounded';
        cur.push({ kind, path: g.span.path, revision: g.span.revision, startLine: g.a, endLine: g.b });
      }
      cur.sort((a, b) => String(a.path).localeCompare(String(b.path), 'en') || String(a.kind).localeCompare(String(b.kind), 'en') || (a.startLine ?? 0) - (b.startLine ?? 0) || (a.endLine ?? 0) - (b.endLine ?? 0));
      const merged = [];
      for (const c of cur) {
        const last = merged.at(-1);
        if (last && c.kind !== 'byte' && last.kind === c.kind && last.path === c.path && last.revision === c.revision && isInt(last.endLine) && isInt(c.startLine) && c.startLine <= last.endLine + 1) {
          last.endLine = Math.max(last.endLine, c.endLine ?? c.startLine);
        } else merged.push({ ...c });
      }
      data.targetedMissing = merged.slice(0, 64);
    }
    let firstGap = null;
    for (const g of gaps) if (!firstGap || g.a < firstGap.a) firstGap = g;
    const upstreamNext = isInt(result.data.nextLine) ? result.data.nextLine : null;
    const nextLine = firstGap ? (upstreamNext !== null ? Math.min(upstreamNext, firstGap.a) : firstGap.a) : upstreamNext;
    let nextOffset = null;
    if (isInt(result.data.nextOffset) && isInt(result.data.nextLine) && nextLine === result.data.nextLine) {
      const shown = built.evidence.some(x => x.startLine <= result.data.nextLine && x.endLine >= result.data.nextLine);
      nextOffset = shown ? result.data.nextOffset : null;
    }
    data.nextLine = nextLine;
    data.nextOffset = nextOffset;
    return rebuilt;
  }

  function selectAndRebuild({ result, spans, allowance, turnOrdinal, protectShort=false, primary }) {
    const infos = spans.map(span => {
      const { defs, blocks } = blocksForSpan(span);
      const hintLines = hintMapFor(span);
      scoreSpanBlocks(span, blocks, hintLines);
      return { span, defs, blocks, hintLines };
    });
    const kept = spans.map(sp => new Set());
    const priority = spans.map(sp => new Uint8Array(sp.lines.length)); // 4 head, 3 hint, 2 block, 1 expansion
    const blockScore = spans.map(sp => new Int32Array(sp.lines.length));
    const lineCost = spans.map(sp => sp.lines.map(l => utf8(l) + 1));
    const headerCost = spans.map(sp => utf8(sp.path + ' @' + sp.revision + ' lines 000000-000000 / 000000') + 1);
    const noteReserve = Math.min(Math.floor(allowance * 0.3), spans.length * 190);
    const roughBudget = Math.max(0, allowance - noteReserve);
    let roughUsed = 0;
    const spanStarted = spans.map(() => false);
    const tryAdd = (si, i, prio, score = 0) => {
      if (i < 0 || i >= spans[si].lines.length || kept[si].has(i)) return true;
      let cost = lineCost[si][i];
      if (!spanStarted[si]) cost += headerCost[si];
      if (roughUsed + cost > roughBudget) return false;
      if (!spanStarted[si]) { spanStarted[si] = true; roughUsed += headerCost[si]; }
      kept[si].add(i); priority[si][i] = prio; blockScore[si][i] = score | 0; roughUsed += lineCost[si][i];
      return true;
    };
    // 1) heads
    for (let si = 0; si < spans.length; si++) {
      const span = spans[si];
      const baseHead = span.startLine === 1 ? config.headStart : config.headMid;
      // Multi-span reads share one turn budget: scale heads so every span gets context
      // and semantic blocks/notes are not starved by the first spans.
      const head = spans.length > 1 ? Math.max(3, Math.ceil(baseHead / Math.sqrt(spans.length))) : baseHead;
      let added = 0;
      for (let i = 0; i < span.lines.length && added < head; i++) if (tryAdd(si, i, 4)) added++;
    }
    // Prioritize the small, explicit neighbors of a large range. Budget
    // pressure must not silently remove a whole short helper or callback.
    if(protectShort)for(const [si,span] of spans.entries()){
      if(span.path===primary?.path && span.endLine===primary.endLine){
        // A bounded primary range often ends at the mutation/dispatch.
        for(let i=span.lines.length-1;i>=Math.max(0,span.lines.length-9);i--)tryAdd(si,i,4,0);
      }
      if(span.lines.length<=24)
        for(let i=0;i<span.lines.length;i++)tryAdd(si,i,4,0);
    }
    // 2) windows around search/navigation hints
    const hintJobs = [];
    for (let si = 0; si < spans.length; si++) {
      for (const [line, w] of infos[si].hintLines) {
        const idx = line - spans[si].startLine;
        if (idx < 0 || idx >= spans[si].lines.length) continue;
        hintJobs.push({ si, idx, w });
      }
    }
    hintJobs.sort((a, b) => b.w - a.w || a.si - b.si || a.idx - b.idx);
    for (const job of hintJobs) {
      const span = spans[job.si];
      const lo = Math.max(0, job.idx - config.hintWindow), hi = Math.min(span.lines.length - 1, job.idx + config.hintWindow);
      for (let i = lo; i <= hi; i++) tryAdd(job.si, i, 3, 90 + job.w * 10);
    }
    // 3) semantic blocks by score density
    const blockJobs = [];
    for (let si = 0; si < spans.length; si++) {
      for (const b of infos[si].blocks) {
        if (!b.name || b.score <= 0) continue;
        let cost = 0, fresh = 0;
        for (let i = b.a; i <= b.b; i++) if (!kept[si].has(i)) { cost += lineCost[si][i]; fresh++; }
        if (!fresh) continue;
        blockJobs.push({ si, b, cost: Math.max(1, cost) });
      }
    }
    blockJobs.sort((x, y) => (y.b.score / Math.sqrt(y.cost)) - (x.b.score / Math.sqrt(x.cost)) || y.b.score - x.b.score || x.si - y.si || x.b.a - y.b.a);
    for (const job of blockJobs) {
      const { si, b } = job;
      let cost = spanStarted[si] ? 0 : headerCost[si];
      for (let i = b.a; i <= b.b; i++) if (!kept[si].has(i)) cost += lineCost[si][i];
      if (roughUsed + cost <= roughBudget) {
        for (let i = b.a; i <= b.b; i++) tryAdd(si, i, 2, b.score);
      } else {
        tryAdd(si, b.a, 2, b.score);
        if (b.a + 1 <= b.b) tryAdd(si, b.a + 1, 2, b.score);
      }
    }
    // 4) expand kept intervals round-robin to fill the remaining allowance
    let grew = true;
    while (grew && roughUsed < roughBudget) {
      grew = false;
      for (let si = 0; si < spans.length && roughUsed < roughBudget; si++) {
        const span = spans[si];
        const intervals = [];
        let s = -1;
        for (let i = 0; i <= span.lines.length; i++) {
          const on = i < span.lines.length && kept[si].has(i);
          if (on && s < 0) s = i;
          if (!on && s >= 0) { intervals.push([s, i - 1]); s = -1; }
        }
        for (const [a, b] of intervals) {
          if (roughUsed >= roughBudget) break;
          for (const i of [b + 1, a - 1]) {
            if (i < 0 || i >= span.lines.length || kept[si].has(i)) continue;
            if (tryAdd(si, i, 1, 0)) { grew = true; break; }
          }
        }
      }
    }
    const notesDefs = new Map();
    for (let si = 0; si < spans.length; si++) {
      notesDefs.set(si, infos[si].blocks.filter(b => b.name).map(b => ({ line: spans[si].startLine + b.a, name: b.name, score: b.score || 0 })));
    }
    let built = rebuild(result, spans, kept, notesDefs);
    if (!built) return null;
    let guard = 0;
    while (built && built.outputBytes > allowance && guard++ < 1500) {
      let victim = null;
      for (let prio = 1; prio <= 4 && !victim; prio++) {
        if (prio === 2) {
          let best = Infinity;
          for (let si = 0; si < spans.length; si++) for (let i = 0; i < spans[si].lines.length; i++) {
            if (kept[si].has(i) && priority[si][i] === 2 && blockScore[si][i] < best) { best = blockScore[si][i]; victim = { si, i }; }
          }
        } else {
          for (let si = 0; si < spans.length && !victim; si++) {
            for (let i = spans[si].lines.length - 1; i >= 0; i--) if (kept[si].has(i) && priority[si][i] === prio) { victim = { si, i }; break; }
          }
        }
      }
      if (!victim) break;
      kept[victim.si].delete(victim.i);
      built = rebuild(result, spans, kept, notesDefs);
    }
    if (!built || built.outputBytes > allowance || built.outputBytes >= utf8(result.output) || built.keptLines <= 0) return null;
    const checked = finalizeMetadata(built, spans, result);
    let spansOut = [];
    try { spansOut = visibleEditSpans(checked); } catch { spansOut = []; }
    if (!Array.isArray(spansOut) || spansOut.length !== built.evidence.length) return null;
    for (let i = 0; i < spansOut.length; i++) {
      const a = spansOut[i], e = built.evidence[i];
      if (a.path !== e.path || a.revision !== e.revision || a.startLine !== e.startLine || a.endLine !== e.endLine) return null;
    }
    return { result: checked, built };
  }

  function applyRead({ args = {}, result = null } = {}) {
    if (!result || typeof result !== 'object') return { changed: false, result };
    const outBytes = typeof result.output === 'string' ? utf8(result.output) : 0;
    // Exempt reads never touch the shared turn budget.
    if (args.forceFull === true || (plainOpenArgs(args) && turn?.context?.rounds === 0)) {
      state.stats.reads += 1;
      return { changed: false, result };
    }
    const allowance = nextReadAllowance();
    const eligible = result.status === 'ok' && typeof result.output === 'string' && result.output.length > 0 && Number.isFinite(allowance);
    if (!eligible) { state.stats.reads += 1; return { changed: false, result }; }
    const symbolPass = typeof args.symbol === 'string' && outBytes <= config.symbolPassBytes;
    if (symbolPass) {
      // Protected, but charged at most its own share so a sibling read is not starved.
      account(Math.min(outBytes, allowance));
      state.stats.reads += 1;
      return { changed: false, result };
    }
    const slackLimit = Math.floor(allowance * (1 + config.trimSlack)) + config.trimSlackBytes;
    if (outBytes <= slackLimit) {
      account(outBytes);
      state.stats.reads += 1;
      return { changed: false, result };
    }
    const spans = parseReadSpans(result);
    if (!spans) { account(outBytes); state.stats.reads += 1; return { changed: false, result }; }
    const limited=Boolean(config.protect && Number.isFinite(turn?.context?.readLimit));
    let adapted = selectAndRebuild({ result, spans, allowance, turnOrdinal: turn?.ordinal ?? null, protectShort:limited,primary:args });
    if(limited && (!adapted || !config.protect(args,result,adapted.result))){
      // If the tighter allocation cannot keep the targets, use the previous
      // policy. Never fall back from a compressed page to a full raw file.
      const fallback=Math.max(allowance,Math.floor((turn.originalBudget-turn.spent)/(turn.readsLeft+1)));
      adapted=outBytes>Math.floor(fallback*(1+config.trimSlack))+config.trimSlackBytes ?
        selectAndRebuild({result,spans,allowance:fallback,turnOrdinal:turn.ordinal}) : null;
    }
    if (!adapted) { account(outBytes); state.stats.reads += 1; return { changed: false, result }; }
    const keptBytes = utf8(adapted.result.output);
    account(keptBytes);
    const saved = outBytes - keptBytes;
    state.stats.reads += 1; state.stats.budgeted += 1; state.stats.trimmed += 1;
    state.stats.originalBytes += outBytes; state.stats.keptBytes += keptBytes;
    state.stats.savedBytes += Math.max(0, saved); state.stats.omittedLines += adapted.built.omittedLines;
    return {
      changed: true, result: adapted.result, savedBytes: Math.max(0, saved), omittedLines: adapted.built.omittedLines,
      keptBytes, originalBytes: outBytes, budget: turn?.budget ?? 0, allowance,
    };
  }

  function snapshot() {
    return {
      v: ADAPTIVE_READ_VERSION,
      turns: state.turns,
      stats: { ...state.stats },
      hints: state.hints.map(h => [h[0], h[1], h[2].map(e => [e[0], e[1]])]),
      searches: state.searches.map(s => s.slice()),
    };
  }
  function stats() { return { ...state.stats }; }
  function currentTurn() { return turn ? { ordinal: turn.ordinal, budget: turn.budget, spent: turn.spent, readsLeft: turn.readsLeft } : null; }

  return {
    setNavigation, beginTurn, applyRead, observeSearch, beginSearch, repeatedSearch, afterMutation,
    snapshot, stats, currentTurn,
  };
}