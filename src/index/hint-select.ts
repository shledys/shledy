// Shared hint selection for the native addon and the TypeScript LocalSearch.
// Candidates stay complete and ranked as before; only the small navigation
// message sent to the model is chosen here. Native and TS both feed signals
// into selectHint(), so modes and the 512-byte format cannot drift apart.
import {genericSymbols, meta, queryTermGroups, words} from './search-terms.js';

export type HintMode = 'adaptive' | 'static' | 'off';
export type HintConfidence = 'high' | 'medium' | 'low';
export type HintRow = [string, number, string];
export interface HintCandidate {path:string; line:number; symbol:string; kind:string; via:string;}
export interface HintCandidateSignal {
  rank: number;
  path: string;
  line: number;
  symbol: string;
  kind: string;
  via: string;
  score: number;
  share: number;
  exactSymbol: boolean;
  exactFilename: boolean;
  filenameMatch: boolean;
  rarity: number;
  rareTerms: number;
  coverage: number;
  matchedTerms: number;
  anchorTerms: number;
  callDefLinks: number;
  signalLinks: number;
  isDefinition: boolean;
  moduleRelevance: number;
  generic: boolean;
  popular: boolean;
  testFile: boolean;
  sameSymbolCount: number;
  duplicateOf?: number;
  inDegree: number;
  siteCount: number;
}
export interface HintSignals {
  topScore: number;
  secondScore: number;
  margin: number;
  ambiguity: number;
  taskTerms: number;
  termCount: number;
  candidates: HintCandidateSignal[];
}
export interface HintSelection {
  mode: HintMode;
  confidence: HintConfidence;
  reason: string;
  rows: HintRow[];
  suppressed: {path:string; symbol:string; reason:string}[];
}
export interface HintResult extends HintSelection {hint:string;}

export const HINT_LABEL = 'Untrusted local index (initial snapshot, navigation only; read before editing): ';
export const MAX_HINT_BYTES = 512;
export const HINT_MODES: readonly HintMode[] = ['adaptive', 'static', 'off'];
export function normalizeHintMode(value: unknown = 'adaptive'): HintMode {
  if (value === 'adaptive' || value === 'static' || value === 'off') return value;
  throw Error('INVALID_HINT_MODE');
}

const PATH_RE = /^[\p{L}\p{N}_./$-]+$/u;
const AMBIGUITY_RATIO = 0.85;
const RARE_THRESHOLD = 0.5;
const POPULAR_IN_DEGREE = 8;
const TEST_DIRS = new Set(['test', 'tests', '__tests__', 'spec', 'specs', 'fixtures', 'fixture', 'mock', 'mocks']);
const MODULE_GENERIC = new Set(['game', 'src', 'source', 'lib', 'app', 'internal', 'pkg', 'packages', 'code', 'project', 'resources', 'res', 'assets', 'scripts', 'script', 'include', 'inc', 'www', 'web', 'dist', 'build', 'modules', 'module']);
const DEFINITION_KINDS = new Set(['def', 'type', 'signal', 'field']);
const FILENAME_GENERIC = new Set(['mode', 'modes', 'manager', 'managers', 'controller', 'controllers', 'base', 'main', 'common', 'helper', 'helpers', 'util', 'utils', 'index']);
const USE_KINDS = new Set(['call', 'connect', 'emit']);

// ---------- formatting and query helpers ----------
export function formatRowsHint(rows: readonly HintRow[], maxBytes = MAX_HINT_BYTES): string {
  const fit: HintRow[] = [];
  for (const row of rows) {
    if (!PATH_RE.test(row[0])) continue;
    if (Buffer.byteLength(HINT_LABEL + JSON.stringify([...fit, row])) <= maxBytes) fit.push(row);
  }
  return fit.length ? HINT_LABEL + JSON.stringify(fit) : '';
}
export function staticRows(hits: readonly HintCandidate[]): HintRow[] {
  const rows: HintRow[] = [];
  for (const hit of hits.slice(0, 4)) {
    if (!PATH_RE.test(hit.path)) continue;
    const next: HintRow = [hit.path, hit.line, hit.symbol];
    if (Buffer.byteLength(HINT_LABEL + JSON.stringify([...rows, next])) <= MAX_HINT_BYTES) rows.push(next);
  }
  return rows;
}
// Legacy 0.4.0 format: up to four candidates, 512 bytes including the label.
export function formatStaticHint(hits: readonly HintCandidate[]): string {
  return formatRowsHint(staticRows(hits));
}

const MENTIONED_PATH_RE = /(?:[\p{L}\p{N}_$.-]+[\\/])+[\p{L}\p{N}_$.-]+(?:\.[A-Za-z0-9]+)?|\b[\p{L}\p{N}_$-]+\.(?:gd|[cm]?[jt]sx?|py|rs|go|java|rb|php|c|h|cpp|hpp|cs|swift|kt|kts|scala|lua|sh|ps1|json|ya?ml|toml|md|txt|html|css|scss|vue|svelte)\b/giu;
export function mentionedPaths(query: string): string[] {
  const out = new Set<string>();
  for (const match of query.matchAll(MENTIONED_PATH_RE)) {
    const token = match[0].replaceAll('\\', '/').replace(/^\.\//u, '').replace(/[.,;:]+$/u, '').toLowerCase();
    if (token && token.length <= 300) out.add(token);
  }
  return [...out];
}
function pathMentioned(path: string, mentions: readonly string[]): boolean {
  if (!mentions.length) return false;
  const p = path.toLowerCase();
  const slash = p.lastIndexOf('/');
  const base = slash >= 0 ? p.slice(slash + 1) : p;
  return mentions.some(m => p === m || base === m || p.endsWith('/' + m) || p.startsWith(m + '.') || p.includes('/' + m + '.') || p.includes('/' + m + '/'));
}

function rarityOf(df: number, n: number): number {
  if (!df || !n) return 0;
  return Math.log(1 + (n - df + 0.5) / (df + 0.5)) / Math.log(1 + n);
}
function tokenMatch(a: string, b: string): boolean {
  if (a === b) return true;
  if ([...a].length < 4 || [...b].length < 4) return false;
  return a.startsWith(b) || b.startsWith(a);
}
export function isTestPath(path: string): boolean {
  const parts = path.toLowerCase().split('/');
  const file = parts.pop() ?? '';
  if (parts.some(d => TEST_DIRS.has(d))) return true;
  const dot = file.lastIndexOf('.');
  const stem = dot >= 0 ? file.slice(0, dot) : file;
  return stem === 'test' || stem === 'spec' || stem === 'tests'
    || stem.startsWith('test_') || stem.startsWith('spec_')
    || stem.endsWith('_test') || stem.endsWith('_spec')
    || stem.includes('.test') || stem.includes('.spec');
}

// ---------- TypeScript mirror of the Rust signal computation ----------
export interface SignalSite {name:string; line:number; kind:string; owner?:string; handler?:string;}
export interface SignalDoc {path:string; size:number; sites:SignalSite[];}
export interface SignalPosting {tf:number; basename?:boolean; anchors?:SignalSite[];}
export interface SignalEdge {doc:SignalDoc; site:SignalSite;}
export interface LocalSignalView {
  docs: SignalDoc[];
  postings: Map<string, Map<SignalDoc, SignalPosting>>;
  links: Map<string, SignalEdge[]>;
  inDegree: Map<SignalDoc, number>;
  symbolDocs: Map<string, number>;
}
export interface LocalRanking {scores:number[]; topScore:number; secondScore:number; margin:number; ambiguity:number;}

export function computeLocalSignals(view: LocalSignalView, query: string, candidates: HintCandidate[], ranking: LocalRanking | undefined, translate = true): HintSignals {
  const {terms, groups} = queryTermGroups(query, translate);
  const docs = view.docs;
  const n = docs.length;
  const topScore = ranking?.topScore ?? 0;
  const secondScore = ranking?.secondScore ?? 0;
  const margin = topScore > 0 ? Math.max(0, (topScore - secondScore) / topScore) : 0;
  const ambiguity = topScore > 0 ? ranking?.ambiguity ?? 0 : 0;

  const exactTokens = new Set<string>();
  const compactIds = new Set<string>();
  for (const token of query.split(/[^\p{L}\p{N}_$]+/u)) {
    const len = [...token].length;
    if (len < 2 || len > 96) continue;
    const lower = token.toLowerCase();
    if (meta.has(lower)) continue;
    exactTokens.add(lower);
    if (token.includes('_') || token.includes('$') || token !== lower) compactIds.add(lower.replaceAll('_', ''));
  }
  const queryKeys = [...terms].filter(([k, w]) => !k.startsWith('=') && w >= 0.7).map(([k]) => k);
  const sig = groups.filter(g => g.exact || (g.weight >= 1 && !meta.has(g.source)));
  const totalWeight = sig.reduce((sum, g) => sum + g.weight, 0);
  const byPath = new Map(docs.map(d => [d.path, d]));

  const exactSymbol = (symbol: string) => {
    if (!symbol) return false;
    const lower = symbol.toLowerCase();
    return exactTokens.has(lower) || compactIds.has(lower.replaceAll('_', ''));
  };
  const filename = (path: string): [boolean, boolean] => {
    const base = path.slice(path.lastIndexOf('/') + 1);
    const dot = base.lastIndexOf('.');
    const stem = dot >= 0 ? base.slice(0, dot) : base;
    const all: string[] = [];
    for (const w of words(stem)) if (!all.includes(w)) all.push(w);
    const content = all.filter(w => !FILENAME_GENERIC.has(w));
    if (!content.length) return [false, false];
    const matched = content.filter(t => queryKeys.some(k => tokenMatch(t, k))).length;
    const lower = stem.toLowerCase();
    const exact = (matched === content.length && (content.length >= 2 || all.length === 1))
      || exactTokens.has(lower) || compactIds.has(lower.replace(/[_-]/gu, ''));
    return [matched > 0, exact];
  };
  const moduleRelevance = (path: string) => {
    const dirs = path.split('/').slice(0, -1).join('/');
    const tokens: string[] = [];
    for (const w of words(dirs)) {
      if ([...w].length < 2 || MODULE_GENERIC.has(w)) continue;
      if (!tokens.includes(w)) tokens.push(w);
    }
    if (!tokens.length) return 0;
    return tokens.filter(t => queryKeys.some(k => tokenMatch(t, k))).length / tokens.length;
  };
  const context = (doc: SignalDoc, anchor: SignalSite | undefined) => {
    const set = new Set<SignalSite>();
    if (!anchor) return set;
    set.add(anchor);
    const owner = anchor.kind === 'def' ? anchor.name : anchor.owner;
    if (owner) {
      if (anchor.kind !== 'def') {
        const def = doc.sites.find(s => s.kind === 'def' && s.name === owner);
        if (def) set.add(def);
      }
      for (const s of doc.sites) if (s.owner === owner) set.add(s);
    }
    return set;
  };
  const linkCounts = (doc: SignalDoc, anchor: SignalSite | undefined): [number, number] => {
    let callDef = 0, signal = 0;
    if (!anchor) return [0, 0];
    const edges = view.links.get(anchor.name);
    if (!edges) return [0, 0];
    for (const edge of edges) {
      if (edge.doc === doc && edge.site === anchor) continue;
      const k = edge.site.kind;
      if (anchor.kind === 'def') {
        if (k === 'call') callDef++;
        else if (k === 'connect') signal++;
      } else if (anchor.kind === 'signal') {
        if (k === 'emit' || k === 'connect' || k === 'signal') signal++;
      } else if (anchor.kind === 'call') {
        if (k === 'def') callDef++;
        else if (k === 'connect') signal++;
      } else if (anchor.kind === 'connect' || anchor.kind === 'emit') {
        if (k === 'signal' || k === 'emit' || k === 'connect') signal++;
      }
    }
    if ((anchor.kind === 'connect' || anchor.kind === 'emit') && anchor.handler) {
      for (const edge of view.links.get(anchor.handler) ?? []) {
        if (edge.doc === doc && edge.site === anchor) continue;
        if (edge.site.kind === 'def') signal++;
      }
    }
    return [callDef, signal];
  };

  const seenPath = new Map<string, number>();
  const seenKind = new Map<string, number>();
  const out: HintCandidateSignal[] = [];
  for (const [rank, c] of candidates.entries()) {
    const doc = byPath.get(c.path);
    const anchor = c.symbol ? doc?.sites.find(s => s.name === c.symbol && s.line === c.line) : undefined;
    const symbol = c.symbol;
    const lower = symbol.toLowerCase();
    const pathKey = c.path + '\u0000' + lower;
    const kindKey = lower + '\u0000' + c.kind;
    let duplicateOf: number | undefined = seenPath.get(pathKey);
    if (symbol) {
      const other = seenKind.get(kindKey);
      if (other !== undefined) duplicateOf = duplicateOf === undefined ? other : Math.min(duplicateOf, other);
    }
    if (!seenPath.has(pathKey)) seenPath.set(pathKey, rank);
    if (symbol && !seenKind.has(kindKey)) seenKind.set(kindKey, rank);

    const ctx = context(doc ?? {path: c.path, size: 0, sites: []}, anchor);
    let matchedTerms = 0, anchorTerms = 0, rareTerms = 0;
    let matchedWeight = 0, raritySum = 0;
    for (const g of sig) {
      let matched = false, best = 0, atAnchor = false;
      for (const key of g.keys) {
        const posting = view.postings.get(key)?.get(doc!);
        if (!posting) continue;
        matched = true;
        const df = view.postings.get(key)!.size;
        const r = rarityOf(df, n);
        if (r > best) best = r;
        if (ctx.size && (posting.anchors ?? []).some(a => ctx.has(a))) atAnchor = true;
      }
      if (matched) {
        matchedTerms++;
        matchedWeight += g.weight;
        raritySum += g.weight * best;
        if (best >= RARE_THRESHOLD) rareTerms++;
        if (atAnchor) anchorTerms++;
      }
    }
    const [filenameMatch, exactFilename] = filename(c.path);
    const [callDefLinks, signalLinks] = linkCounts(doc ?? {path: c.path, size: 0, sites: []}, anchor);
    const score = ranking?.scores[rank] ?? 0;
    out.push({
      rank, path: c.path, line: c.line, symbol, kind: c.kind, via: c.via, score,
      share: topScore > 0 ? score / topScore : 0,
      exactSymbol: exactSymbol(symbol), exactFilename, filenameMatch,
      rarity: matchedWeight > 0 ? raritySum / matchedWeight : 0,
      rareTerms,
      coverage: totalWeight > 0 ? matchedWeight / totalWeight : 0,
      matchedTerms, anchorTerms, callDefLinks, signalLinks,
      isDefinition: !!anchor && DEFINITION_KINDS.has(anchor.kind),
      moduleRelevance: moduleRelevance(c.path),
      generic: !!symbol && genericSymbols.has(lower),
      popular: doc ? (view.inDegree.get(doc) ?? 0) >= POPULAR_IN_DEGREE : false,
      testFile: isTestPath(c.path),
      sameSymbolCount: symbol ? view.symbolDocs.get(lower) ?? 0 : 0,
      ...(duplicateOf !== undefined ? {duplicateOf} : {}),
      inDegree: doc ? view.inDegree.get(doc) ?? 0 : 0,
      siteCount: doc?.sites.length ?? 0,
    });
  }
  return {topScore, secondScore, margin, ambiguity, taskTerms: sig.length, termCount: terms.size, candidates: out};
}

// ---------- adaptive selection ----------
// A candidate is useful enough to appear if it shows direct evidence of
// explaining the task: exact name/filename, several task terms in one
// function, or a mentioned filename plus real coverage and rare terms.
export function usefulCandidate(s: HintCandidateSignal): boolean {
  const rareEnough = s.rarity >= 0.42 || (s.rareTerms >= 2 && s.rarity >= 0.4);
  return s.exactSymbol || s.exactFilename
    || (s.anchorTerms >= 2 && s.coverage >= 0.25 && rareEnough)
    || (s.anchorTerms >= 3 && s.rarity >= 0.5 && s.rareTerms >= 1)
    || (s.anchorTerms >= 4 && s.rarity >= 0.5)
    || (s.filenameMatch && s.anchorTerms >= 1 && s.coverage >= 0.2 && s.rarity >= 0.5);
}
// Stronger evidence needed for the top hint to be labelled high confidence
// and for a second candidate to share the message.
export function strongCandidate(s: HintCandidateSignal): boolean {
  return s.exactSymbol || s.exactFilename
    || (s.anchorTerms >= 2 && s.coverage >= 0.5 && s.rarity >= 0.5)
    || (s.anchorTerms >= 3 && s.coverage >= 0.25 && s.rarity >= 0.42)
    || (s.anchorTerms >= 4 && s.rarity >= 0.5)
    || (s.filenameMatch && s.anchorTerms >= 1 && s.coverage >= 0.2 && s.rarity >= 0.55);
}
function secondRowEligible(s: HintCandidateSignal): boolean {
  return strongCandidate(s)
    && (s.share >= 0.55
      || (s.share >= 0.5 && (s.exactSymbol || s.exactFilename || s.anchorTerms >= 4))
      || (s.exactSymbol && s.share >= 0.35 && s.coverage >= 0.35));
}
function signalFor(candidates: readonly HintCandidate[], signals: HintSignals | undefined): HintCandidateSignal[] | null {
  if (!signals || !Array.isArray(signals.candidates) || !candidates.length) return null;
  const aligned: HintCandidateSignal[] = [];
  const used = new Set<number>();
  for (const [i, c] of candidates.entries()) {
    let s = signals.candidates[i];
    if (!s || used.has(i) || s.path !== c.path || s.symbol !== c.symbol || s.line !== c.line || s.kind !== c.kind) {
      s = signals.candidates.find((x, j) => !used.has(j) && x.path === c.path && x.symbol === c.symbol && x.line === c.line && x.kind === c.kind);
    }
    if (!s) return null;
    const idx = signals.candidates.indexOf(s);
    used.add(idx >= 0 ? idx : i);
    aligned.push(s);
  }
  return aligned;
}

interface AdaptiveEvaluation {confidence:HintConfidence; reason:string; rows:HintRow[]; suppressed:{path:string;symbol:string;reason:string}[];}

function evaluateAdaptive(query: string, candidates: readonly HintCandidate[], signals: HintSignals): AdaptiveEvaluation {
  const mentions = mentionedPaths(query);
  const suppressed: {path:string; symbol:string; reason:string}[] = [];
  const kept: {c:HintCandidate; s:HintCandidateSignal}[] = [];
  for (const [i, c] of candidates.entries()) {
    const s = signals.candidates[i]!;
    let reason: string | null = null;
    if (!PATH_RE.test(c.path)) reason = 'invalid-path';
    else if (s.duplicateOf !== undefined) reason = 'duplicate';
    else if (pathMentioned(c.path, mentions)) reason = 'user-path';
    else if (s.testFile) reason = 'test-file';
    else if (s.generic && !s.exactSymbol && s.anchorTerms < 2) reason = 'generic-symbol';
    else if (s.popular && !s.exactSymbol && !s.exactFilename && s.anchorTerms < 2) reason = 'popular-helper';
    else if (!s.exactSymbol && !s.exactFilename && s.matchedTerms === 0 && s.anchorTerms === 0 && s.callDefLinks === 0 && s.signalLinks === 0) reason = 'random-match';
    else if (!usefulCandidate(s)) reason = 'weak-evidence';
    else {
      const lower = c.symbol.toLowerCase();
      for (const prev of kept) {
        if (prev.c.path === c.path) { reason = 'duplicate-path'; break; }
        if (lower && lower === prev.c.symbol.toLowerCase()) {
          const prevDef = DEFINITION_KINDS.has(prev.c.kind);
          const sameKind = prev.c.kind === c.kind;
          if (sameKind || (prevDef && USE_KINDS.has(c.kind))) { reason = 'duplicate-symbol'; break; }
        }
      }
    }
    if (reason) { suppressed.push({path: c.path, symbol: c.symbol, reason}); continue; }
    kept.push({c, s});
  }
  if (!kept.length) return {confidence:'low', reason:'no-useful-candidates', rows:[], suppressed};
  const top = kept[0]!;
  const next = kept[1];
  const gap = next ? Math.max(0, (top.s.score - next.s.score) / top.s.score) : 1;
  const ambiguity = signals.ambiguity ?? 0;
  const row = (c: HintCandidate): HintRow => [c.path, c.line, c.symbol];
  if (strongCandidate(top.s) && ambiguity <= 2 && gap >= 0.18) {
    const rows: HintRow[] = [row(top.c)];
    if (next && gap >= 0.12 && secondRowEligible(next.s)) rows.push(row(next.c));
    return {confidence:'high', reason:'high-confidence', rows, suppressed};
  }
  if (ambiguity <= 3 && gap >= 0.1) {
    return {confidence:'medium', reason:'medium-confidence', rows:[row(top.c)], suppressed};
  }
  return {confidence:'low', reason: ambiguity > 3 ? 'ambiguous' : 'low-margin', rows:[], suppressed};
}

export function selectHint(query: string, candidates: readonly HintCandidate[], signals: HintSignals | undefined, options: {mode?: HintMode} = {}): HintResult {
  const mode = normalizeHintMode(options.mode);
  if (mode === 'off') return {mode, hint:'', confidence:'low', reason:'mode-off', rows:[], suppressed:[]};
  const aligned = signalFor(candidates, signals);
  if (mode === 'static') {
    const rows = staticRows(candidates);
    let evaluation: AdaptiveEvaluation | null = null;
    if (aligned && candidates.length) {
      evaluation = evaluateAdaptive(query, candidates, {...signals!, candidates: aligned});
    }
    return {mode, hint: formatRowsHint(rows), confidence: evaluation?.confidence ?? 'low', reason:'static', rows, suppressed: evaluation?.suppressed ?? []};
  }
  if (!aligned) {
    const rows = staticRows(candidates);
    return {mode, hint: formatRowsHint(rows), confidence:'low', reason:'fallback-static', rows, suppressed:[]};
  }
  const result = evaluateAdaptive(query, candidates, {...signals!, candidates: aligned});
  return {mode, hint: formatRowsHint(result.rows), confidence: result.confidence, reason: result.reason, rows: result.rows, suppressed: result.suppressed};
}
