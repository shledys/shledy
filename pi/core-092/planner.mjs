// Core 0.9.2 planner: combines Rust linked-code assembly (Mechanism 2) with adaptive context delivery
// (Mechanism 1), concise mandatory conditions (Mechanism 4), and time-bounded incremental staging (Mechanism 6).
import { assembleLinked, extractTaskTerms, loadVerifiedSnapshot, mergeIntervals, parseBlocks } from './assemble.mjs';
import { chooseContext, decideRoute, planIncrement, stubCount, taskConditions } from './strategy.mjs';

const byteLen = Buffer.byteLength;
const IMPORT_RE = /^\s*(?:import\b|from\s+[\w.]+\s+import\b|use\s+[\w:]+|mod\s+\w+|(?:const|let|var)\s+.+require\(|#include\b)/;

/**
 * Find a large trailing Rust `#[cfg(test)]` block (>= 4 KB inside a >= 12 KB `.rs` file)
 * when the user task does not ask to touch/add/update tests and no public declarations follow it.
 * Returns the 0-based line index where the omitted test tail begins, or null.
 */
export function rustTestTailLine(entry, task) {
  if (!entry.p.endsWith('.rs') || entry.bytes < 12000) return null;
  if (/\b(?:cfg\(test\)|mod\s+tests|unit\s+tests?)\b|(?:add|write|update|fix|keep|pass|break)\s+[^\n]{0,30}\btests?\b|добав\p{L}*\s+тест/iu.test(task)) {
    return null;
  }
  const lines = entry.lines;
  let cfgLine = -1;
  for (let i = 0; i < lines.length; i++) {
    if (/^#\[cfg\(test\)\]\s*$/.test(lines[i])) {
      // Only consider top-level test module/items where nothing public follows.
      const rest = lines.slice(i + 1);
      const hasPubAfter = rest.some(l => /^pub(?:\([^)]*\))?\s+(?:fn|struct|enum|trait|type|const|static|mod|use)\b/.test(l));
      if (!hasPubAfter) {
        cfgLine = i;
        break;
      }
    }
  }
  if (cfgLine <= 0) return null;
  const tailBytes = byteLen(lines.slice(cfgLine).join('\n'));
  return tailBytes >= 4000 ? cfgLine : null;
}

function renderSpan(entry, start0, endExcl) {
  return (entry.w ? 'rw ' : 'r ') + JSON.stringify(entry.p) + ' L' + (start0 + 1) + '-' + endExcl + '\n' + entry.lines.slice(start0, endExcl).join('\n');
}

function scoreEntryBlocks(entry, terms, quoted, rustRanges) {
  const blocks = entry._blocks ?? parseBlocks(entry.lines, entry.doc);
  entry._blocks = blocks;
  const hits = [];
  for (const b of blocks) {
    const a = b.start;
    const end = b.end + 1;
    const targetName = b.name && (quoted.has(b.name) || terms.has(b.name));
    let bestLineScore = 0;
    let focus = a;
    for (let n = a; n < end; n++) {
      const l = entry.lines[n];
      if (l.length > 1200) continue;
      let w = 0;
      for (const m of l.matchAll(/[A-Za-z_$][\w$]{2,59}/g)) {
        if (quoted.has(m[0])) w += 7;
        else if (terms.has(m[0])) w += 3;
      }
      if (!entry.doc && /^\s*(?:# |\/\/|\*)/.test(l)) w *= 0.45;
      if (w > bestLineScore) {
        bestLineScore = w;
        focus = n;
      }
    }
    const rustHit = rustRanges.some(([lo, hi]) => lo <= end && hi > a);
    const points = bestLineScore + (targetName ? 18 : 0) + (rustHit ? 12 : 0) + (b.kind === 'type' || b.kind === 'const' ? (bestLineScore > 0 ? 4 : 0) : 0);
    if (!points) continue;

    let lo = a;
    let hi = end;
    if (end - a > 90) {
      lo = Math.max(a, focus - 16);
      hi = Math.min(end, focus + 42);
      if (lo > a && targetName) {
        hits.push({ entry, a, b: Math.min(end, a + 10), score: points + 2, name: b.name });
      }
    }
    hits.push({ entry, a: lo, b: hi, score: points * (entry.doc ? 0.55 : 1), name: b.name });
  }
  hits.sort((x, y) => y.score - x.score);
  entry._hits = hits;
  return hits;
}

function isFileComplete(entry, coverage) {
  const spans = coverage[entry.p];
  if (!spans || !spans.length) return false;
  const merged = mergeIntervals(spans, 0);
  return merged.length === 1 && merged[0][0] === 1 && merged[0][1] === entry.lines.length;
}

/**
 * Plan and assemble the initial context snapshot for Core 0.9.2 `auto` profile.
 * Never mutates `writable`, never marks partial slices as complete, never leaks internal strategy metrics to the prompt.
 */
export async function plan092(ctx, { task, root, files, writable, clauses = 0, create, adaptive111=false, disable114=false }) {
  const entries = loadVerifiedSnapshot(root, files, writable);
  const totalRawBytes = entries.reduce((n, e) => n + e.bytes, 0);

  // Drop irrelevant read-only boilerplate (licenses, changelogs, bulky package.json) unless writable or explicitly referenced.
  const BOILERPLATE_RE = /(?:^|\/)(?:license[^/]*|copying[^/]*|notice[^/]*|history\.md|changelog[^/]*|security\.md)$/i;
  const filtered = entries.filter(e => {
    if (e.w) return true;
    if (BOILERPLATE_RE.test(e.p) && !task.includes(e.p)) return false;
    if (e.meta && totalRawBytes <= 60000 && e.bytes > 2048 && !task.includes(e.p)) return false;
    return true;
  });

  const activeCode = filtered.filter(e => e.w && e.code);
  if (!activeCode.length) return ctx;

  const activeDocs = filtered.filter(e => e.w && e.doc);
  const roCode = filtered.filter(e => !e.w && e.code);
  const roDocs = filtered.filter(e => !e.w && e.doc);
  const { terms, quoted } = extractTaskTerms(task);

  // Step 1 (Mechanism 2): Run Rust R03 (or bounded JS fallback) across ALL authorized readable code files.
  const rust = await assembleLinked({
    task,
    entries: filtered,
    create,
    maxBytes: 42000,
    maxRanges: 44,
    disable114,
  });

  ctx.backend = rust.backend;
  ctx.generation = rust.generation;
  ctx.rustFallback = rust.fallback;

  // Score declaration/doc blocks for all entries (combining Rust ranges + exact task terms).
  for (const e of filtered) {
    const rSpans = Object.hasOwn(rust.ranges, e.p) ? rust.ranges[e.p] : [];
    scoreEntryBlocks(e, terms, quoted, rSpans);
  }

  // Detect optional large trailing #[cfg(test)] blocks in Rust files so we never burn 15-40 KB of uncached tokens on unrelated tests.
  const testTail = new Map();
  for (const e of filtered) {
    if (!e.code) continue;
    const tl = rustTestTailLine(e, task);
    if (tl != null) testTail.set(e.p, tl);
  }
  const implEnd = e => testTail.get(e.p) ?? e.lines.length;
  const implBytes = e => {
    const end = implEnd(e);
    return end === e.lines.length ? e.bytes : byteLen(e.lines.slice(0, end).join('\n'));
  };

  // Estimate candidate sizes before choosing delivery strategy.
  const renderCost = items => items.reduce((n, e) => n + implBytes(e) + byteLen(e.p) + 42, 0);
  const writableCodeBytes = activeCode.reduce((n, e) => n + implBytes(e), 0);
  const writableDocBytes = activeDocs.reduce((n, e) => n + e.bytes, 0);
  const maxWritableFileBytes = Math.max(...activeCode.map(e => implBytes(e)));
  const wholeCodeBytes = renderCost(filtered.filter(e => e.code));
  const wholeBytes = filtered.reduce((n, e) => n + e.bytes + byteLen(e.p) + 42, 0);

  // Estimate Rust linked read-only bytes + focused writable bytes + doc excerpt bytes.
  let linkedRoBytes = 0;
  let focusedRwBytes = 0;
  for (const blk of rust.scoredBlocks) {
    const cost = byteLen(blk.entry.lines.slice(blk.a, blk.b).join('\n')) + byteLen(blk.entry.p) + 32;
    if (blk.entry.w) focusedRwBytes += cost;
    else linkedRoBytes += cost;
  }
  const smallRoImports = [];
  const rwImportIds = new Set();
  for (const e of activeCode) {
    for (const l of e.lines) {
      if (IMPORT_RE.test(l)) {
        for (const m of l.matchAll(/[A-Za-z_]\w{2,50}/g)) rwImportIds.add(m[0]);
      }
    }
  }
  for (const e of roCode) {
    const stem = e.p.split('/').at(-1).replace(/\.[^.]+$/, '');
    if (e.bytes <= 3800 && (rwImportIds.has(stem) || task.includes(e.p) || e.test)) {
      smallRoImports.push(e);
    }
  }
  const smallRoBytes = smallRoImports.reduce((n, e) => n + e.bytes + 42, 0);
  const estLinkedRoBytes = Math.min(15000, Math.max(linkedRoBytes, smallRoBytes));
  const docHits = [...activeDocs, ...roDocs].flatMap(e => e._hits ?? []);
  const estDocExcerptBytes = Math.min(4500, docHits.slice(0, 4).reduce((n, h) => n + byteLen(h.entry.lines.slice(h.a, h.b).join('\n')) + 32, 0));

  const totalStubs = activeCode.reduce((n, e) => n + stubCount(e.text), 0);
  const importsCount = activeCode.filter(e => e.lines.some(l => IMPORT_RE.test(l))).length;
  const codeAndDocSnapshotCount = files.filter(f => /\.(?:[cm]?[jt]sx?|py|rs|go|gd|java|cs|cpp|cc|cxx|h|hpp|mdx?|rst)$/i.test(f.path)).length;
  const allCodeDocRepresented = entries.filter(e => e.code || e.doc).length === codeAndDocSnapshotCount;
  const allWritableCodePresent = activeCode.length === writable.filter(p => !/\.(?:mdx?|rst)$/i.test(p)).length;
  const valid = filtered.length >= 1 && filtered.length <= 40 && files.length <= 64 && allWritableCodePresent && allCodeDocRepresented;

  // Step 2 (Mechanism 1): Compare complete small project vs editable-linked vs editable vs focused.
  const strategy = chooseContext({
    writableCodeBytes,
    writableDocBytes,
    wholeBytes,
    wholeCodeBytes,
    linkedRoBytes: estLinkedRoBytes,
    focusedBytes: focusedRwBytes,
    docExcerptBytes: estDocExcerptBytes,
    files: files.length,
    sourceCount: filtered.length,
    writableCodeCount: activeCode.length,
    valid,
    stubs: totalStubs,
    edges: ctx.adaptive?.edges ?? 0,
    imports: importsCount,
    taskBytes: byteLen(task),
    rustBackend: rust.backend,
    rustAbstained: rust.abstained,
    rustCoveredSymbols: rust.coveredSymbolCount,
    taskSymbolCount: rust.taskSymbolCount,
    maxWritableFileBytes,
  });

  // Step 3: Assemble exact, non-overlapping, block-clean spans under strategy budget.
  const sparse=adaptive111&&writableCodeBytes>58000&&rust.backend==='rust'&&!rust.abstained&&rust.coveredSymbolCount>=2&&totalStubs===0;
  const bundle = sparse?null:strategy.bundle;
  const rustHighConf = rust.backend === 'rust' && !rust.abstained && (rust.taskSymbolCount === 0 || rust.coveredSymbolCount * 4 >= rust.taskSymbolCount * 3);
  const roAllowance =
    bundle === 'editable-linked'
      ? writableCodeBytes <= 24000
        ? (!disable114 ? 3800 : 2600)
        : 1800
      : bundle === 'editable'
        ? 900
        : 2600;
  const focusedTargetBudget = sparse?32000:activeCode.length >= 2 ? 44000 : rustHighConf ? 34000 : 38000;
  const budget =
    bundle === 'all'
      ? 29000
      : bundle === 'sources'
        ? Math.min(86000, wholeCodeBytes + 5200)
        : bundle === 'editable-linked'
          ? Math.min(46000, renderCost(activeCode) + roAllowance + 3400)
          : bundle === 'editable'
            ? Math.min(96000, renderCost(activeCode) + roAllowance + 2400)
            : focusedTargetBudget;

  const spansByFile = new Map();
  let used = 0;

  function addSpan(entry, start0, endExcl, limit = budget) {
    const a = Math.max(0, start0);
    const b = Math.min(entry.lines.length, endExcl);
    if (b <= a) return false;
    const existing = spansByFile.get(entry.p) ?? [];
    const chunks = [];
    let cur = a;
    for (const [lo, hi] of [...existing, [b + 1, b + 1]]) {
      if (cur >= b) break;
      if (cur < lo - 1) chunks.push([cur, Math.min(lo - 1, b)]);
      cur = Math.max(cur, hi);
    }
    if (!chunks.length) return false;
    const cost = chunks.reduce((n, [x, y]) => n + byteLen(renderSpan(entry, x, y)) + 1, 0);
    if (used + cost > limit) return false;
    used += cost;
    const next = mergeIntervals([...existing, ...chunks.map(([x, y]) => [x + 1, y])], 0);
    spansByFile.set(entry.p, next);
    return true;
  }

  if (bundle === 'all') {
    // Small project: include all non-test source files in full; cap large read-only test suites (> 1.8 KB)
    // and verbose read-only docs (> 900 B without layout examples) to avoid wasting uncached input tokens.
    const HAS_LAYOUT_RE = /```(?:text|plain|output)?[ \t]*\r?\n[^`]{1,900}\{[a-z_]\w*(?::[^}]+)?\}[^`]*```/i;
    for (const e of filtered.filter(x => x.code)) {
      if (!e.w && e.test && e.bytes > 1800) {
        let sz = 0, end = 0;
        while (end < e.lines.length && end < 60 && sz + byteLen(e.lines[end]) + 1 <= 1600) {
          sz += byteLen(e.lines[end]) + 1;
          end++;
        }
        addSpan(e, 0, Math.max(20, end), budget);
      } else {
        addSpan(e, 0, e.lines.length, budget);
      }
    }
    for (const e of filtered.filter(x => !x.code)) {
      if (e.w || (!disable114 ? (e.bytes <= 650 && byteLen(task) <= 1800) : e.bytes <= 900) || (e.doc && e.bytes <= 5500 && HAS_LAYOUT_RE.test(e.text))) {
        addSpan(e, 0, e.lines.length, budget);
      } else if (e.doc && byteLen(task) <= 1800) {
        for (const h of (e._hits ?? []).slice(0, 2)) {
          if (byteLen(e.lines.slice(h.a, h.b).join('\n')) <= 1200) addSpan(e, h.a, h.b, budget);
        }
      }
    }
  } else if (bundle === 'sources') {
    // Thin adapter / external library contract: include ALL code files (never bulky ro docs/CHANGELOGs)
    // plus bounded excerpts of writable docs.
    for (const e of activeCode) addSpan(e, 0, e.lines.length, budget);
    for (const e of roCode.sort((a, b) => (b._hits?.[0]?.score ?? 0) - (a._hits?.[0]?.score ?? 0) || a.bytes - b.bytes)) {
      addSpan(e, 0, e.lines.length, budget);
    }
    const docCap = Math.min(budget, used + 4500);
    for (const e of activeDocs) {
      if (e.bytes <= 4200) addSpan(e, 0, e.lines.length, docCap);
      else for (const h of (e._hits ?? []).slice(0, 5)) addSpan(e, h.a, h.b, docCap);
    }
  } else if (bundle === 'editable-linked' || bundle === 'editable') {
    // 1. Writable code files: full production implementation, except in large multi-file `editable` repos
    //    when an individual file > 22 KB is > 70% unmentioned top-level declarations (slice honestly as partial).
    for (const e of activeCode) {
      const end = implEnd(e);
      let sliceSparse = false;
      if (bundle === 'editable' && e.p.endsWith('.py') && implBytes(e) > 22000 && e._blocks?.length >= 4) {
        const blocks = e._blocks;
        let mentionedBytes = 0, totalBlkBytes = 0;
        for (const b of blocks) {
          if (b.start >= end) continue;
          const bEnd = Math.min(b.end + 1, end);
          const textBlk = e.lines.slice(b.start, bEnd).join('\n');
          const sz = byteLen(textBlk);
          totalBlkBytes += sz;
          if (b.name && (task.includes(b.name) || quoted.has(b.name) || terms.has(b.name))) {
            mentionedBytes += sz;
          }
        }
        if (totalBlkBytes > 20000 && mentionedBytes * 20 < totalBlkBytes * 3) {
          sliceSparse = true;
        }
      }
      if (sliceSparse) {
        addSpan(e, 0, Math.min(35, end), budget);
        for (const blk of rust.scoredBlocks) {
          if (blk.entry === e && blk.a < end) addSpan(e, blk.a, Math.min(blk.b, end), budget);
        }
        for (const h of (e._hits ?? []).slice(0, 6)) {
          if (h.score >= 10 && h.a < end) addSpan(e, h.a, Math.min(h.b, end), budget);
        }
      } else {
        addSpan(e, 0, end, budget);
      }
    }

    // 2. Directly imported small read-only code files + Rust reranked linked read-only fragments.
    const roCap = Math.min(budget, used + roAllowance);
    let roBlocksAdded = 0;
    if (!disable114) {
      // Prioritize reranked Rust linked read-only fragments (callers/callees/consumers/helpers) first!
      for (const blk of rust.scoredBlocks) {
        if (blk.entry.w) continue;
        const limitLine = implEnd(blk.entry);
        if (blk.a >= limitLine) continue;
        if (addSpan(blk.entry, blk.a, Math.min(blk.b, limitLine), roCap)) roBlocksAdded++;
      }
      for (const e of smallRoImports.sort((a, b) => Number(a.test) - Number(b.test) || a.bytes - b.bytes)) {
        if (e.test && used > roCap - 1600) continue;
        if (addSpan(e, 0, implEnd(e), roCap)) roBlocksAdded++;
      }
    } else {
      for (const e of smallRoImports.sort((a, b) => Number(a.test) - Number(b.test) || a.bytes - b.bytes)) {
        if (e.test && used > roCap - 1600) continue;
        if (addSpan(e, 0, implEnd(e), roCap)) roBlocksAdded++;
      }
      for (const blk of rust.scoredBlocks) {
        if (blk.entry.w) continue;
        const limitLine = implEnd(blk.entry);
        if (blk.a >= limitLine) continue;
        if (addSpan(blk.entry, blk.a, Math.min(blk.b, limitLine), roCap)) roBlocksAdded++;
      }
    }

    // 4. Only supplement with high-signal task hits in read-only code if Rust returned < 2 read-only blocks.
    if (roBlocksAdded < 2 && bundle === 'editable-linked') {
      for (const h of roCode.flatMap(e => e._hits ?? []).sort((a, b) => b.score - a.score).slice(0, 8)) {
        if (h.score < 14) break;
        const limitLine = implEnd(h.entry);
        if (h.a >= limitLine) continue;
        addSpan(h.entry, h.a, Math.min(h.b, limitLine), roCap);
      }
    }

    // 5. Relevant writable documentation sections (NEVER dump bulky ro docs).
    const docCap = Math.min(budget, used + (activeDocs.length ? 3200 : 1000));
    for (const e of activeDocs) {
      if (e.bytes <= 3000) addSpan(e, 0, e.lines.length, docCap);
      else for (const h of (e._hits ?? []).slice(0, 4)) addSpan(e, h.a, h.b, docCap);
    }
    if (!activeDocs.length && roDocs.length) {
      for (const h of roDocs.flatMap(e => e._hits ?? []).sort((a, b) => b.score - a.score).slice(0, 2)) {
        if (h.score < 14) break;
        addSpan(h.entry, h.a, h.b, docCap);
      }
    }
  } else {
    // Focused mode for huge single files (> 34 KB) or massive editable trees (> 92 KB).
    const rwCap = budget - 4800;

    // 1. Small sibling writable code files (<= 14 KB) in full.
    for (const e of activeCode.filter(x => implBytes(x) <= 14000).sort((a, b) => implBytes(a) - implBytes(b))) {
      addSpan(e, 0, implEnd(e), rwCap);
    }

    // 2. File headers / imports / top-level types for large partial writable files.
    for (const e of activeCode) {
      if (isFileComplete(e, Object.fromEntries(spansByFile))) continue;
      addSpan(e, 0, Math.min(20, implEnd(e)), rwCap);
    }

    // 3. Rust-assembled linked blocks in writable files (definitions, callers, callees, types, tests).
    for (const blk of rust.scoredBlocks) {
      if (!blk.entry.w) continue;
      const limitLine = implEnd(blk.entry);
      if (blk.a >= limitLine) continue;
      addSpan(blk.entry, blk.a, Math.min(blk.b, limitLine), rwCap);
    }

    // 4. High-signal task-term-matched blocks per writable file (guarantee coverage of every writable file!).
    for (const e of activeCode) {
      const limitLine = implEnd(e);
      for (const h of (e._hits ?? []).slice(0, 4)) {
        if (h.score >= 10 && h.a < limitLine) addSpan(h.entry, h.a, Math.min(h.b, limitLine), rwCap);
      }
    }
    for (const h of activeCode.flatMap(e => e._hits ?? []).sort((a, b) => b.score - a.score).slice(0, 28)) {
      if (h.score < 15) break;
      const limitLine = implEnd(h.entry);
      if (h.a < limitLine) addSpan(h.entry, h.a, Math.min(h.b, limitLine), rwCap);
    }

    // 5. Rust-assembled read-only linked fragments + small direct imports.
    const roCap = Math.min(budget, used + 3200);
    for (const e of smallRoImports.filter(x => !x.test).slice(0, 2)) {
      if (implBytes(e) <= 2000) addSpan(e, 0, implEnd(e), roCap);
    }
    for (const blk of rust.scoredBlocks) {
      if (blk.entry.w) continue;
      const limitLine = implEnd(blk.entry);
      if (blk.a >= limitLine) continue;
      addSpan(blk.entry, blk.a, Math.min(blk.b, limitLine), roCap);
    }

    // 6. Relevant writable doc excerpts (bounded; give multi-file focused tasks enough doc context to avoid an extra doc-only read turn).
    const docCap = Math.min(budget, used + (activeDocs.length ? (activeCode.length >= 2 ? 4200 : 2400) : 800));
    for (const e of activeDocs) {
      if (e.bytes <= 2400) addSpan(e, 0, e.lines.length, docCap);
      else for (const h of (e._hits ?? []).slice(0, activeCode.length >= 2 ? 5 : 3)) addSpan(e, h.a, h.b, docCap);
    }
  }

  // Merge nearby spans (larger gap bridge on compact single-file focused mode to avoid splitting sibling enums/impls)
  // and render clean contiguous blocks in deterministic path order.
  const entryByPath = new Map(filtered.map(e => [e.p, e]));
  const coverage = Object.create(null);
  const renderedParts = [];
  const bridgeGap = !bundle && activeCode.length === 1 && used < 24000 ? 30 : 3;
  for (const p of [...spansByFile.keys()].sort((a, b) => a.localeCompare(b))) {
    const entry = entryByPath.get(p);
    const merged = mergeIntervals(spansByFile.get(p), entry.w ? bridgeGap : 3);
    coverage[p] = merged;
    for (const [a, b] of merged) {
      renderedParts.push(renderSpan(entry, a - 1, b));
    }
  }

  const seed = renderedParts.join('\n');
  if (!seed) return ctx;

  // Revisions ONLY for authorized writable files (never grant edit rights to read-only files!).
  const revisions = Object.create(null);
  for (const e of filtered) {
    if (e.w) revisions[e.p] = e.rev;
  }

  // Build bounded reserve pack for on-demand supplementation during discovery turns (only uncovered blocks).
  const reserve = [];
  let reserveLeft = 16000;
  const allHits = filtered.flatMap(e => e._hits ?? []).sort((a, b) => b.score - a.score);
  for (const h of allHits) {
    if (reserveLeft < 150 || reserve.length >= 14) break;
    if (coverage[h.entry.p]?.some(([x, y]) => x <= h.b && y > h.a)) continue;
    const text = renderSpan(h.entry, h.a, h.b);
    const n = byteLen(text);
    if (n > reserveLeft || n > 4000 || n < 60) continue;
    reserve.push({ p: h.entry.p, a: h.a + 1, b: h.b, name: h.name, text, rev: h.entry.rev });
    reserveLeft -= n;
  }

  // Honestly determine per-target completeness (NEVER report a partial slice as complete!).
  const targets = activeCode
    .map(e => {
      const fullFile = isFileComplete(e, coverage);
      const tl = testTail.get(e.p);
      const spans = coverage[e.p] ?? [];
      const merged = spans.length ? mergeIntervals(spans, 0) : [];
      const implComplete = fullFile || (tl != null && merged.length >= 1 && merged[0][0] === 1 && merged[0][1] >= tl);
      return {
        path: e.p,
        bytes: e.bytes,
        stubs: stubCount(e.text),
        rank: e._hits?.[0]?.score ?? 0,
        complete: fullFile,
        implComplete,
        omittedTests: !fullFile && implComplete && tl != null ? [tl + 1, e.lines.length] : null,
        names: [...new Set((e._hits ?? []).filter(h => h.name && (terms.has(h.name) || quoted.has(h.name))).map(h => h.name))].slice(0, 6),
      };
    })
    .sort((a, b) => b.rank - a.rank || a.bytes - b.bytes);

  const writableDocsComplete = activeDocs.every(e => isFileComplete(e, coverage));
  const full = targets.every(t => t.complete || t.implComplete) && allWritableCodePresent;
  const allWritableComplete = targets.every(t => t.complete) && allWritableCodePresent && writableDocsComplete && activeCode.length + activeDocs.length === writable.length;
  const complete =
    allCodeDocRepresented &&
    filtered.every(e => isFileComplete(e, coverage)) &&
    files.length === filtered.length;
  const sourceComplete =
    filtered.filter(e => e.code && !e.test).every(e => isFileComplete(e, coverage)) &&
    files.filter(f => /\.(?:[cm]?[jt]sx?|py|rs|go|gd|java|cs|cpp|cc|cxx|h|hpp)$/i.test(f.path) && !/(?:^|\/)(?:tests?|__tests__|spec)\/|(?:\.|_)(?:test|spec)\.[a-z]+$|_test\.go$/i.test(f.path)).length === filtered.filter(e => e.code && !e.test).length;
  const allFilesDelivered = complete && files.every(f => entryByPath.has(f.path) && isFileComplete(entryByPath.get(f.path), coverage));

  const conditions = taskConditions(task);
  const planObj = {
    version: '0.9.2',
    strategy,
    full,
    allWritableComplete,
    sourceComplete,
    complete,
    bundle,
    targets,
    writableDocs: activeDocs.map(e => ({ path: e.p, complete: isFileComplete(e, coverage), bytes: e.bytes })),
    reserve,
    conditions,
    bytes: byteLen(seed),
    rust: {
      backend: rust.backend,
      generation: rust.generation,
      fallback: rust.fallback,
      abstained: rust.abstained,
      ambiguous: rust.ambiguous,
      targets: rust.targets.length,
      covered: rust.coveredSymbolCount,
      totalSymbols: rust.taskSymbolCount,
    },
    rerank: rust.rerank,
  };

  const route = decideRoute({
    plan: planObj,
    clauses,
    taskBytes: byteLen(task),
    stubs: totalStubs,
    task,
    rustBackend: rust.backend,
    rustAbstained: rust.abstained,
    allFilesDelivered,
    allWritableComplete,
    writableCodeBytes,
    writableDocCount: activeDocs.length,
  });

  planObj.editOnly = route.editOnly;
  planObj.allowProposal = route.allowProposal;
  planObj.routeReason = route.routeReason;
  planObj.increment = route.largeImplementation ? { enabled: true, ...planIncrement(activeCode) } : { enabled: false, firstBatch: [], rest: [] };

  ctx.seed = seed;
  ctx.coverage = coverage;
  ctx.revisions = revisions;
  ctx.adaptive = {
    ...(ctx.adaptive ?? {}),
    mode: full ? 'whole' : 'linked',
    contract: {
      ...(ctx.adaptive?.contract ?? { risks: [], named: [], split: false }),
      risks: conditions,
    },
  };
  ctx.focus = { rebuilt: true, files: Object.keys(coverage).length };
  ctx.plan = planObj;
  return ctx;
}
