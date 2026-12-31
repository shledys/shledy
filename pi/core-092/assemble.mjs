// Core 0.9.2 Mechanism 2: Local assembly of related fragments via Rust (with safe bounded JS fallback).
// Strictly enforces revision validity, read permissions, symlink safety, block boundaries,
// original indentation, and interval merging. Missing Rust never opens the entire tree.
import fs from 'node:fs';
import { join, relative, isAbsolute } from 'node:path';
import { createHash } from 'node:crypto';
import { intelligence as defaultIntelligence } from '../core-086/intelligence.mjs';
import { rerankCandidates } from './rerank114.mjs';

const CODE_RE = /\.(?:[cm]?[jt]sx?|py|rs|go|gd|java|cs|cpp|cc|cxx|h|hpp)$/i;
const DOC_RE = /\.(?:mdx?|rst)$/i;
const META_RE = /(?:^|\/)(?:package\.json|Cargo\.toml|go\.mod|pyproject\.toml)$/i;
const TEST_RE = /(?:^|\/)(?:tests?|spec|__tests__)\/|(?:^|\/)test_|\.(?:test|spec)\.[^.]+$|_test\.go$/i;
const IGNORE_WORDS = new Set(
  'the this from and for var function class import default const let def return self true false none null use public private new string number type async src path file data code tests test must should only without with static undefined value object error result name int str bool dict list void mut pub impl trait struct enum func package'.split(' ')
);
const DECL_RE = /^(\s*)(?:(?:pub(?:\([^)]*\))?|export|default|static|async|unsafe|private|public|protected|abstract|final|readonly|declare)\s+)*(?:(?:fn|func(?:\s*\([^)]*\))?|def|class|impl(?:<[^>]*>)?|struct|enum|function|interface|type|trait|const|let|var)\s+([A-Za-z_$][\w$]*)|([A-Za-z_$][\w$]*)\s*\([^;]*\)\s*(?:\{|:))/;
const IMPORT_RE = /^\s*(?:import\b|from\s+[\w.]+\s+import\b|use\s+[\w:]+|mod\s+\w+|(?:const|let|var)\s+.+require\(|#include\b)/;

const sha256 = buf => createHash('sha256').update(buf).digest('hex');
const byteLen = Buffer.byteLength;
const utf8Decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

export function safeRelativePath(p) {
  if (typeof p !== 'string' || !p || p.length > 1024) return false;
  if (p.includes(':') || p.includes('\\') || /[\x00-\x1f\x7f-\x9f]/.test(p)) return false;
  if (p.startsWith('/') || p.endsWith('/')) return false;
  const parts = p.split('/');
  return parts.every(s => s && s !== '.' && s !== '..' && s !== 'node_modules' && !s.startsWith('.'));
}

function insideRoot(realRoot, target) {
  const rel = relative(realRoot, target);
  return rel === '' || (!isAbsolute(rel) && rel !== '..' && !rel.startsWith('..\\') && !rel.startsWith('../'));
}

export function extractTaskTerms(task) {
  const slice = task.slice(0, 64000);
  const terms = new Set();
  const quoted = new Set();
  for (const m of slice.matchAll(/[A-Za-z_$][\w$]{2,59}/g)) {
    const w = m[0];
    if (!IGNORE_WORDS.has(w) || w.includes('_')) terms.add(w);
  }
  for (const m of slice.matchAll(/`([^`\n]{1,128})`/g)) {
    for (const w of m[1].match(/[A-Za-z_$][\w$]{2,59}/g) ?? []) {
      if (!IGNORE_WORDS.has(w) || w.includes('_')) {
        quoted.add(w);
        terms.add(w);
      }
    }
  }
  return { terms, quoted };
}

/**
 * Load verified, symlink-checked, UTF-8 decoded snapshot entries from host-authorized `files`.
 * Throws on symlink/junction escape or hash mismatch with the sealed snapshot.
 */
export function loadVerifiedSnapshot(root, files, writable) {
  const allowedWrite = new Set(writable);
  const realRoot = fs.realpathSync(root);
  const entries = [];
  let left = 5 * 1024 * 1024;
  const ordered = [...files].sort((a, b) => Number(allowedWrite.has(b.path)) - Number(allowedWrite.has(a.path)));

  for (const f of ordered) {
    const p = f.path;
    const isCode = CODE_RE.test(p);
    const isDoc = DOC_RE.test(p);
    const isMeta = META_RE.test(p);
    if ((!isCode && !isDoc && !isMeta) || !safeRelativePath(p)) continue;
    if (f.size > 512000 || f.size > left || entries.length >= 128) continue;

    const parts = p.split('/');
    let cur = root;
    for (const seg of parts) {
      cur = join(cur, seg);
      if (fs.lstatSync(cur).isSymbolicLink()) throw Error('linked planner input');
    }
    const realFile = fs.realpathSync(cur);
    if (!insideRoot(realRoot, realFile)) throw Error('linked planner input');

    const st = fs.statSync(cur);
    if (!st.isFile() || st.size !== f.size) throw Error('invalid planner input');
    const raw = fs.readFileSync(cur);
    if (sha256(raw) !== f.sha256) throw Error('planner snapshot changed');

    let text;
    try {
      text = utf8Decoder.decode(raw);
    } catch {
      continue;
    }
    if (text.includes('\0')) continue;
    left -= f.size;

    const hasBom = text.startsWith('\uFEFF');
    const normalized = hasBom ? text.slice(1) : text;
    const lines = normalized.split(/\r?\n/);
    entries.push({
      p,
      text: normalized,
      lines,
      rev: f.sha256,
      bytes: f.size,
      w: allowedWrite.has(p),
      code: isCode,
      doc: isDoc,
      meta: isMeta,
      test: TEST_RE.test(p),
      hasBom,
    });
  }
  return entries;
}

/**
 * Parse declaration blocks (functions, methods, classes, structs, traits, interfaces, types, constants)
 * with accurate start/end line boundaries and indentation.
 */
export function parseBlocks(lines, isDoc = false) {
  const blocks = [];
  if (isDoc) {
    for (let i = 0; i < lines.length; i++) {
      if (/^#{1,5}\s/.test(lines[i])) blocks.push({ start: i, name: '', kind: 'heading', indent: 0 });
    }
    if (!blocks.length || blocks[0].start !== 0) blocks.unshift({ start: 0, name: '', kind: 'heading', indent: 0 });
    for (let i = 0; i < blocks.length; i++) {
      blocks[i].end = (blocks[i + 1]?.start ?? lines.length) - 1;
    }
    return blocks;
  }

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (line.length > 900) continue;
    const m = DECL_RE.exec(line);
    const name = m?.[2] ?? m?.[3];
    if (!name || /^(?:if|while|for|switch|catch|match|loop|else|return|throw)$/.test(name)) continue;
    const indent = m[1].length;
    if (indent > 0 && /^\s*(?:let|var|const)\s+/.test(line)) continue;
    const kind = /\b(?:class|struct|enum|trait|interface|type|impl)\b/.test(line)
      ? 'type'
      : /\bconst\b/.test(line)
        ? 'const'
        : 'callable';
    blocks.push({ start: i, name, kind, indent });
  }
  if (!blocks.length || blocks[0].start !== 0) {
    blocks.unshift({ start: 0, name: '', kind: 'header', indent: 0 });
  }
  for (let i = 0; i < blocks.length; i++) {
    const cur = blocks[i];
    let end = (blocks[i + 1]?.start ?? lines.length) - 1;
    // Include preceding doc-comment lines (up to 3 lines) only when expanding, keep start exact.
    cur.end = Math.max(cur.start, end);
  }
  return blocks;
}

/**
 * Expand a 1-based [startLine, endLine] span to clean block boundaries (bounded by maxSpanLines)
 * while preserving original indentation and never clipping a multi-line signature.
 */
function snapToBlockBoundary(lines, blocks, startLine, endLine, maxSpanLines = 64) {
  let lo = Math.max(0, startLine - 1);
  let hi = Math.min(lines.length - 1, endLine - 1);

  // If the start line is inside a short declaration block or starts at a signature header,
  // expand cleanly to include the enclosing block if it fits within maxSpanLines.
  const enc = blocks.find(b => b.start <= lo && b.end >= lo);
  if (enc) {
    if (enc.end - enc.start + 1 <= maxSpanLines) {
      lo = Math.min(lo, enc.start);
      hi = Math.max(hi, enc.end);
    } else if (lo === enc.start && hi - lo < 12) {
      // Signature-only hit on a big block: include enough body context to see structure/types.
      hi = Math.min(enc.end, lo + Math.min(28, maxSpanLines - 1));
    }
  }

  // Pull up to 2 contiguous doc-comment / attribute lines directly above a declaration.
  let docUp = 0;
  while (lo > 0 && docUp < 2 && /^\s*(?:\/\/\/|#!|#|@|\/\*\*|\*)/.test(lines[lo - 1])) {
    lo--;
    docUp++;
  }

  // Cap overly long single ranges so budget is shared fairly across linked fragments.
  if (hi - lo + 1 > maxSpanLines) {
    hi = lo + maxSpanLines - 1;
  }
  return [lo + 1, hi + 1];
}

/**
 * Merge overlapping or near-adjacent (gap <= maxGap lines) 1-based inclusive spans.
 */
export function mergeIntervals(spans, maxGap = 4) {
  if (!spans.length) return [];
  const sorted = [...spans].sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const out = [sorted[0].slice()];
  for (let i = 1; i < sorted.length; i++) {
    const [a, b] = sorted[i];
    const prev = out[out.length - 1];
    if (a <= prev[1] + 1 + maxGap) {
      prev[1] = Math.max(prev[1], b);
    } else {
      out.push([a, b]);
    }
  }
  return out;
}

/**
 * Build explicit `{ path, symbol }` targets from the task prompt matched against declarations
 * in writable files (and directly imported symbols) so Rust R03 covers multi-file edit surfaces.
 */
function buildTargets(codeEntries, terms, quoted) {
  const targets = [];
  const seen = new Set();
  const add = (p, symbol) => {
    const k = p + '\0' + symbol;
    if (seen.has(k) || targets.length >= 48) return;
    if (!symbol || symbol.length > 128 || /\s/.test(symbol)) return;
    seen.add(k);
    targets.push({ path: p, symbol });
  };

  // Prioritize writable files first, then read-only code files.
  const ordered = [...codeEntries].sort((a, b) => Number(b.w) - Number(a.w));
  for (const entry of ordered) {
    const blocks = parseBlocks(entry.lines, false);
    entry._blocks = blocks;
    const scored = [];
    for (const b of blocks) {
      if (!b.name) continue;
      let sc = 0;
      if (quoted.has(b.name)) sc += 20;
      else if (terms.has(b.name)) sc += 12;
      else {
        // Check camelCase/snake_case component match for multi-word identifiers.
        const parts = b.name.split(/_|(?=[A-Z])/).map(x => x.toLowerCase()).filter(x => x.length >= 3);
        const hits = parts.filter(pt => terms.has(pt) || [...terms].some(t => t.toLowerCase() === pt));
        if (hits.length >= 2) sc += 7;
      }
      if (sc > 0) scored.push({ name: b.name, sc: sc + (entry.w ? 6 : 0) });
    }
    scored.sort((a, b) => b.sc - a.sc);
    for (const item of scored.slice(0, entry.w ? 8 : 3)) {
      add(entry.p, item.name);
    }
  }
  return targets;
}

/**
 * Deterministic, strictly bounded JS fallback used ONLY when Rust addon is unavailable.
 * Never opens the entire tree; selects definitions, imports, types/constants, callers, and examples
 * within the exact same byte & range caps as the Rust engine.
 */
function collectBoundedJsFallback(codeEntries, terms, quoted, { maxBytes, maxRanges }) {
  const candidates = [];
  const referencedByWritable = new Set();

  for (const entry of codeEntries) {
    if (!entry.w) continue;
    for (const line of entry.lines) {
      if (IMPORT_RE.test(line)) {
        for (const m of line.matchAll(/[A-Za-z_]\w{2,50}/g)) {
          if (!IGNORE_WORDS.has(m[0])) referencedByWritable.add(m[0]);
        }
      }
    }
  }

  for (const entry of codeEntries) {
    const blocks = entry._blocks ?? parseBlocks(entry.lines, false);
    entry._blocks = blocks;

    // Include import header block (bounded) for writable files.
    if (entry.w) {
      const importLines = [];
      for (let i = 0; i < Math.min(entry.lines.length, 60); i++) {
        if (IMPORT_RE.test(entry.lines[i])) importLines.push(i + 1);
      }
      if (importLines.length) {
        candidates.push({
          entry,
          startLine: importLines[0],
          endLine: Math.min(importLines[importLines.length - 1], importLines[0] + 14),
          role: 'import',
          score: 8,
        });
      }
    }

    for (const b of blocks) {
      let score = 0;
      let focusLine = b.start;
      if (b.name && quoted.has(b.name)) score += 22;
      else if (b.name && terms.has(b.name)) score += 14;
      if (!entry.w && b.name && referencedByWritable.has(b.name)) score += 10;
      if (b.kind === 'type' || b.kind === 'const') score += score > 0 ? 4 : 0;

      let lineBest = 0;
      for (let i = b.start; i <= b.end; i++) {
        const l = entry.lines[i];
        if (l.length > 900) continue;
        let w = 0;
        for (const m of l.matchAll(/[A-Za-z_$][\w$]{2,59}/g)) {
          if (quoted.has(m[0])) w += 6;
          else if (terms.has(m[0])) w += 2.5;
        }
        if (/^\s*(?:\/\/|#|\*)/.test(l)) w *= 0.4;
        if (w > lineBest) {
          lineBest = w;
          focusLine = i;
        }
      }
      score += lineBest;
      if (entry.w) score *= 1.25;
      if (entry.test && score > 0) score *= 0.8;
      if (score < 4) continue;

      let lo = b.start;
      let hi = b.end;
      if (hi - lo + 1 > 56) {
        lo = Math.max(b.start, focusLine - 14);
        hi = Math.min(b.end, focusLine + 36);
      }
      candidates.push({
        entry,
        startLine: lo + 1,
        endLine: hi + 1,
        role: entry.test ? 'test' : b.name && (terms.has(b.name) || quoted.has(b.name)) ? 'definition' : 'related',
        score,
      });
    }
  }

  candidates.sort((a, b) => b.score - a.score);
  const ranges = [];
  let usedBytes = 0;
  for (const c of candidates) {
    if (ranges.length >= maxRanges) break;
    const text = c.entry.lines.slice(c.startLine - 1, c.endLine).join('\n');
    const cost = byteLen(text) + byteLen(c.entry.p) + 24;
    if (usedBytes + cost > maxBytes) continue;
    usedBytes += cost;
    ranges.push({
      path: c.entry.p,
      revision: c.entry.rev,
      startLine: c.startLine,
      endLine: c.endLine,
      role: c.role,
      score: c.score,
    });
  }
  return { backend: 'unavailable', fallback: 'js-bounded', abstained: ranges.length === 0, ranges };
}

/**
 * Assemble linked code fragments across all authorized readable source files using Rust R03
 * (with verified revision/scope filtering, block boundary preservation, interval merging,
 * ambiguity detection, and bounded JS fallback when Rust is unavailable).
 */
export async function assembleLinked({
  task,
  entries,
  create = defaultIntelligence,
  maxBytes = 42000,
  maxRanges = 44,
  disable114 = false,
}) {
  const codeEntries = entries.filter(e => e.code);
  const byPath = new Map(codeEntries.map(e => [e.p, e]));
  const { terms, quoted } = extractTaskTerms(task);
  const targets = buildTargets(codeEntries, terms, quoted);
  const writablePaths = codeEntries.filter(e => e.w).map(e => e.p);

  let backend = 'empty';
  let generation = 'empty';
  let fallback = null;
  let abstained = true;
  let rawRanges = [];
  let graphMap = new Map();

  if (codeEntries.length > 0) {
    const ci = create();
    try {
      const sources = codeEntries.map(e => ({ path: e.p, revision: e.rev, text: e.text }));
      const res = await ci.collect({ task: task.slice(0, 64000), sources, targets, maxBytes, maxRanges });
      backend = res.backend ?? 'unavailable';
      generation = ci.generation ?? (backend === 'rust' ? 'custom' : 'unavailable');
      abstained = Boolean(res.abstained);

      if (backend === 'rust' && Array.isArray(res.ranges)) {
        rawRanges = res.ranges;
        if (!disable114 && rawRanges.length > 0 && typeof ci.graphFeatures === 'function') {
          const gf = await ci.graphFeatures({
            writable: writablePaths,
            spans: rawRanges.map(r => ({ path: r.path, startLine: r.startLine, endLine: r.endLine })),
          });
          if (gf?.ok && Array.isArray(gf.features) && gf.features.length === rawRanges.length) {
            for (let i = 0; i < rawRanges.length; i++) {
              const r = rawRanges[i];
              graphMap.set(`${r.path}:${r.startLine}-${r.endLine}`, gf.features[i]);
            }
          }
        }
      } else {
        const fb = collectBoundedJsFallback(codeEntries, terms, quoted, { maxBytes, maxRanges });
        backend = 'unavailable';
        generation = 'unavailable';
        fallback = fb.fallback;
        abstained = fb.abstained;
        rawRanges = fb.ranges;
      }
    } finally {
      await ci.close();
    }
  }

  // Strictly verify every returned range against authorized snapshot + exact revision.
  const verifiedByFile = new Map();
  const rolesByFile = new Map();
  const graphByFile = new Map();
  let totalVerified = 0;

  for (const r of rawRanges) {
    const entry = byPath.get(r.path);
    if (!entry || entry.rev !== r.revision) continue;
    const a = r.startLine;
    const b = r.endLine;
    if (!Number.isSafeInteger(a) || !Number.isSafeInteger(b) || a < 1 || b < a || b > entry.lines.length) continue;

    const blocks = entry._blocks ?? parseBlocks(entry.lines, false);
    entry._blocks = blocks;
    // Expand definition/type/caller hits to clean block boundaries (bounded); keep short callers/imports crisp.
    const maxSpan = r.role === 'definition' ? 72 : r.role === 'test' ? 42 : 44;
    const [lo, hi] = snapToBlockBoundary(entry.lines, blocks, a, b, maxSpan);

    let list = verifiedByFile.get(entry.p);
    if (!list) {
      list = [];
      verifiedByFile.set(entry.p, list);
    }
    const gfeat = graphMap.get(`${r.path}:${a}-${b}`) ?? null;
    list.push({ lo, hi, role: r.role ?? 'related', score: Number(r.score ?? 0), graph: gfeat });

    let roleSet = rolesByFile.get(entry.p);
    if (!roleSet) {
      roleSet = new Set();
      rolesByFile.set(entry.p, roleSet);
    }
    roleSet.add(r.role ?? 'related');
    if (gfeat) {
      const prev = graphByFile.get(entry.p);
      if (!prev) graphByFile.set(entry.p, { ...gfeat, symbols: [...(gfeat.symbols ?? [])] });
      else {
        prev.isDef = prev.isDef || gfeat.isDef;
        prev.exported = prev.exported || gfeat.exported;
        prev.writableCallers = Math.max(prev.writableCallers ?? 0, gfeat.writableCallers ?? 0);
        prev.writableCallees = Math.max(prev.writableCallees ?? 0, gfeat.writableCallees ?? 0);
        prev.importedByWritable = prev.importedByWritable || gfeat.importedByWritable;
        prev.importsWritable = prev.importsWritable || gfeat.importsWritable;
        prev.consumerCount = Math.max(prev.consumerCount ?? 0, gfeat.consumerCount ?? 0);
        for (const s of gfeat.symbols ?? []) if (!prev.symbols.includes(s) && prev.symbols.length < 6) prev.symbols.push(s);
      }
    }
    totalVerified++;
  }

  // Check coverage of task-named symbols & detect ambiguity (abstained, low coverage, or multi-file ambiguity).
  const coveredSymbols = new Set();
  for (const [p, items] of verifiedByFile) {
    const entry = byPath.get(p);
    const merged = mergeIntervals(items.map(x => [x.lo, x.hi]), 4);
    for (const [a, b] of merged) {
      const snippet = entry.lines.slice(a - 1, b).join('\n');
      for (const t of targets) {
        if (t.path === p && snippet.includes(t.symbol)) coveredSymbols.add(t.symbol);
      }
    }
  }

  const uniqueTargetSymbols = new Set(targets.map(t => t.symbol));
  const ambiguous =
    abstained ||
    totalVerified === 0 ||
    (uniqueTargetSymbols.size >= 2 && coveredSymbols.size * 2 < uniqueTargetSymbols.size);

  // On ambiguity, do bounded neighboring expansion (+/- 6 lines) on top verified ranges.
  const mergedRanges = Object.create(null);
  let scoredBlocks = [];
  for (const [p, items] of verifiedByFile) {
    const entry = byPath.get(p);
    const expanded = items.map(x => {
      if (!ambiguous) return [x.lo, x.hi];
      return [Math.max(1, x.lo - 6), Math.min(entry.lines.length, x.hi + 6)];
    });
    const merged = mergeIntervals(expanded, 4);
    mergedRanges[p] = merged;
    const topScore = Math.max(...items.map(x => x.score));
    const roles = [...(rolesByFile.get(p) ?? [])];
    const primaryRole = roles.includes('definition') ? 'definition'
      : roles.includes('caller') ? 'caller'
        : roles.includes('callee') ? 'callee'
          : roles.includes('import') ? 'import'
            : roles[0] ?? 'related';
    for (const [a, b] of merged) {
      const spanText = entry.lines.slice(a - 1, b).join('\n');
      const matchedItems = items.filter(it => it.lo <= b && it.hi >= a);
      const graph = matchedItems.find(it => it.graph)?.graph ?? graphByFile.get(p) ?? null;
      scoredBlocks.push({
        entry,
        path: p,
        a: a - 1,
        b,
        text: spanText,
        bytes: byteLen(spanText),
        role: primaryRole,
        name: graph?.symbols?.[0] ?? '',
        graph,
        score: topScore + (entry.w ? 15 : 5),
        roles,
        source: backend === 'rust' ? 'rust' : 'fallback',
      });
    }
  }

  scoredBlocks.sort((a, b) => b.score - a.score);
  let rerank = { enabled: false, mode: 'disabled', version: null, fallback: 'disabled', ms: 0, candidates: scoredBlocks.length };
  if (!disable114 && scoredBlocks.length > 1) {
    const rr = rerankCandidates(scoredBlocks, {
      task,
      terms,
      quoted,
      writable: writablePaths,
      ambiguous,
      maxItems: scoredBlocks.length,
    });
    scoredBlocks = rr.ranked;
    rerank = { enabled: true, mode: rr.mode, version: rr.version, fallback: rr.fallback, ms: rr.ms, candidates: scoredBlocks.length };
  }

  return {
    backend,
    generation,
    fallback,
    abstained,
    ambiguous,
    targets,
    taskSymbolCount: uniqueTargetSymbols.size,
    coveredSymbolCount: coveredSymbols.size,
    ranges: mergedRanges,
    scoredBlocks,
    rerank,
  };
}
