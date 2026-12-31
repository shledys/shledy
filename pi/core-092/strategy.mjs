// Core 0.9.2 adaptive context delivery, complexity/confidence routing, and time-budget chunking.
// Pure decisions over trusted host snapshots. Never depends on task IDs, paths, or past runs.

export function stubCount(text) {
  const lines = text.split(/\r?\n/);
  let total = 0;
  let inPyDef = false;
  let pyDefIndent = 0;
  let inPyDoc = false;
  let pyDocDelim = '';
  let inGoFunc = false;
  let goFuncHasStubHint = false;
  let goFuncBodyLines = 0;
  let inRsFn = false;
  let rsFnHasStubHint = false;
  let rsFnBodyLines = 0;

  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i];
    const trimmed = raw.trim();
    const indent = raw.length - raw.trimStart().length;

    // Track multi-line Python docstrings right after def header.
    if (inPyDoc) {
      const idx = trimmed.indexOf(pyDocDelim);
      if (idx >= 0) {
        inPyDoc = false;
        pyDocDelim = '';
      }
      continue;
    }

    if (!trimmed) continue;

    // Python def tracking (handles docstrings + comments before raise NotImplementedError).
    if (/^(?:async\s+)?def\s+[A-Za-z_]\w*\s*\(.*\)\s*(?:->[^:]+)?:\s*(?:#.*)?$/.test(trimmed)) {
      inPyDef = true;
      pyDefIndent = indent;
      continue;
    }

    if (inPyDef) {
      if (indent <= pyDefIndent && !trimmed.startsWith('#')) {
        inPyDef = false;
      } else if (trimmed.startsWith('#')) {
        continue;
      } else if (/^(?:[rRuUfFbB]{0,2})(?:"""|''')/.test(trimmed)) {
        const delim = trimmed.includes('"""') ? '"""' : "'''";
        const first = trimmed.indexOf(delim);
        const second = trimmed.indexOf(delim, first + 3);
        if (second < 0) {
          inPyDoc = true;
          pyDocDelim = delim;
        }
        continue;
      } else if (/^raise\s+NotImplementedError\b/.test(trimmed)) {
        // Empty NotImplementedError() or explicit stub/todo/not-implemented message is a scaffold stub.
        // An explicit unsupported-operation contract like NotImplementedError('unsupported') stays 0.
        if (
          /^raise\s+NotImplementedError(?:\(\s*\))?\s*(?:#.*)?$/.test(trimmed) ||
          /^raise\s+NotImplementedError\(\s*['"][^'"]*(?:not implemented|todo|stub|implement)[^'"]*['"]\s*\)\s*(?:#.*)?$/i.test(trimmed)
        ) {
          total++;
        }
        inPyDef = false;
        continue;
      } else {
        inPyDef = false;
      }
    }

    // JS/TS/Rust/Go explicit throw/panic/todo/unimplemented stubs.
    if (
      /^(?:throw\s+new\s+\w+\(\s*['"`][^'"`]*not implemented|(?:todo|unimplemented)!\(|panic\(\s*"[^"]*not implemented)/i.test(trimmed)
    ) {
      total++;
      continue;
    }

    // Go ErrNotImplemented or starter stub function bodies.
    if (/^\/\/.*(?:TODO:\s*implement|Starter stub|stub\b)/i.test(trimmed)) {
      if (inGoFunc) goFuncHasStubHint = true;
      else if (i + 1 < lines.length && /^func\s+/.test(lines[i + 1].trim())) goFuncHasStubHint = true;
      continue;
    }
    if (/^func\s+(?:\([^)]*\)\s+)?[A-Za-z_]\w*\s*\(/.test(trimmed) && trimmed.endsWith('{')) {
      inGoFunc = true;
      goFuncBodyLines = 0;
      // Preserve goFuncHasStubHint if preceding comment marked TODO: implement.
      if (i > 0 && /\/\/.*(?:TODO:\s*implement|Starter stub)/i.test(lines[i - 1])) {
        goFuncHasStubHint = true;
      }
      continue;
    }
    if (inGoFunc) {
      if (trimmed === '}') {
        inGoFunc = false;
        goFuncHasStubHint = false;
        goFuncBodyLines = 0;
        continue;
      }
      if (trimmed.startsWith('//')) {
        if (/Starter stub|TODO:\s*implement/i.test(trimmed)) goFuncHasStubHint = true;
        continue;
      }
      goFuncBodyLines++;
      if (/\bErrNotImplemented\b/.test(trimmed)) {
        total++;
        inGoFunc = false;
        goFuncHasStubHint = false;
        continue;
      }
      if (goFuncHasStubHint && goFuncBodyLines === 1 && /^return(?:\s+(?:""|nil|0|1|false))?\s*$/.test(trimmed)) {
        total++;
        inGoFunc = false;
        goFuncHasStubHint = false;
        continue;
      }
      if (goFuncBodyLines > 2) {
        inGoFunc = false;
        goFuncHasStubHint = false;
      }
    }

    // Rust doc/comment scaffold stubs (e.g. starter stub / scaffold on trivial dummy return).
    if (/^\/\/[!/]?\s*.*(?:заготовк|starter stub|scaffold)/iu.test(trimmed)) {
      rsFnHasStubHint = true;
      continue;
    }
    if (/^(?:pub(?:\([^)]*\))?\s+)?(?:async\s+)?fn\s+[A-Za-z_]\w*/.test(trimmed)) {
      inRsFn = true;
      rsFnBodyLines = 0;
      continue;
    }
    if (inRsFn) {
      if (trimmed === '}') {
        inRsFn = false;
        rsFnHasStubHint = false;
        rsFnBodyLines = 0;
        continue;
      }
      if (trimmed.startsWith('//')) continue;
      rsFnBodyLines++;
      if (rsFnHasStubHint && rsFnBodyLines === 1 && /^(?:Ok\(String::new\(\)\)|Ok\(Vec::new\(\)\)|Ok\(\(\)\)|None|Default::default\(\)|String::new\(\)|Vec::new\(\))$/.test(trimmed)) {
        total++;
        inRsFn = false;
        rsFnHasStubHint = false;
        continue;
      }
      if (rsFnBodyLines > 2) {
        inRsFn = false;
        rsFnHasStubHint = false;
      }
    }
  }
  return total;
}

export function stubLocations(text) {
  const lines = text.split(/\r?\n/);
  const found = [];
  let inPyDef = false;
  let pyDefIndent = 0;
  let inPyDoc = false;
  let pyDocDelim = '';
  let inGoFunc = false;
  let goHint = false;
  let goBody = 0;
  let inRsFn = false;
  let rsHint = false;
  let rsBody = 0;

  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i];
    const trimmed = raw.trim();
    const indent = raw.length - raw.trimStart().length;
    if (inPyDoc) {
      if (trimmed.includes(pyDocDelim)) {
        inPyDoc = false;
        pyDocDelim = '';
      }
      continue;
    }
    if (!trimmed) continue;
    if (/^(?:async\s+)?def\s+[A-Za-z_]\w*\s*\(.*\)\s*(?:->[^:]+)?:\s*(?:#.*)?$/.test(trimmed)) {
      inPyDef = true;
      pyDefIndent = indent;
      continue;
    }
    if (inPyDef) {
      if (indent <= pyDefIndent && !trimmed.startsWith('#')) {
        inPyDef = false;
      } else if (trimmed.startsWith('#')) {
        continue;
      } else if (/^(?:[rRuUfFbB]{0,2})(?:"""|''')/.test(trimmed)) {
        const delim = trimmed.includes('"""') ? '"""' : "'''";
        const first = trimmed.indexOf(delim);
        if (trimmed.indexOf(delim, first + 3) < 0) {
          inPyDoc = true;
          pyDocDelim = delim;
        }
        continue;
      } else if (
        /^raise\s+NotImplementedError(?:\(\s*\))?\s*(?:#.*)?$/.test(trimmed) ||
        /^raise\s+NotImplementedError\(\s*['"][^'"]*(?:not implemented|todo|stub|implement)[^'"]*['"]\s*\)\s*(?:#.*)?$/i.test(trimmed)
      ) {
        found.push(i + 1);
        inPyDef = false;
        continue;
      } else {
        inPyDef = false;
      }
    }
    if (/^(?:throw\s+new\s+\w+\(\s*['"`][^'"`]*not implemented|(?:todo|unimplemented)!\(|panic\(\s*"[^"]*not implemented)/i.test(trimmed)) {
      found.push(i + 1);
      continue;
    }
    if (/^\/\/.*(?:TODO:\s*implement|Starter stub|stub\b)/i.test(trimmed)) {
      if (inGoFunc || (i + 1 < lines.length && /^func\s+/.test(lines[i + 1].trim()))) goHint = true;
      continue;
    }
    if (/^func\s+(?:\([^)]*\)\s+)?[A-Za-z_]\w*\s*\(/.test(trimmed) && trimmed.endsWith('{')) {
      inGoFunc = true;
      goBody = 0;
      if (i > 0 && /\/\/.*(?:TODO:\s*implement|Starter stub)/i.test(lines[i - 1])) goHint = true;
      continue;
    }
    if (inGoFunc) {
      if (trimmed === '}') { inGoFunc = false; goHint = false; goBody = 0; continue; }
      if (trimmed.startsWith('//')) { if (/Starter stub|TODO:\s*implement/i.test(trimmed)) goHint = true; continue; }
      goBody++;
      if (/\bErrNotImplemented\b/.test(trimmed) || (goHint && goBody === 1 && /^return(?:\s+(?:""|nil|0|1|false))?\s*$/.test(trimmed))) {
        found.push(i + 1);
        inGoFunc = false; goHint = false; continue;
      }
      if (goBody > 2) { inGoFunc = false; goHint = false; }
    }
    if (/^\/\/[!/]?\s*.*(?:заготовк|starter stub|scaffold)/iu.test(trimmed)) { rsHint = true; continue; }
    if (/^(?:pub(?:\([^)]*\))?\s+)?(?:async\s+)?fn\s+[A-Za-z_]\w*/.test(trimmed)) { inRsFn = true; rsBody = 0; continue; }
    if (inRsFn) {
      if (trimmed === '}') { inRsFn = false; rsHint = false; rsBody = 0; continue; }
      if (trimmed.startsWith('//')) continue;
      rsBody++;
      if (rsHint && rsBody === 1 && /^(?:Ok\(String::new\(\)\)|Ok\(Vec::new\(\)\)|Ok\(\(\)\)|None|Default::default\(\)|String::new\(\)|Vec::new\(\))$/.test(trimmed)) {
        found.push(i + 1);
        inRsFn = false; rsHint = false; continue;
      }
      if (rsBody > 2) { inRsFn = false; rsHint = false; }
    }
  }
  return found;
}

export function taskConditions(task) {
  const out = [];
  const push = s => { if (s && !out.includes(s)) out.push(s); };

  const legacy = /compatib|legacy|bare|without|совместим|прежн|без префикс/iu.test(task);
  const syntax = /parse|literal|separator|разбор|литерал|разделител/iu.test(task);
  const hasSep = /(?:separator|разделител)/iu.test(task);
  if (legacy && syntax && hasSep) {
    push('Legacy/bare numeric literals and prefixed literals must share the same `_` separator rules (accept valid `_` between digits, reject malformed `_`) unless explicitly forbidden.');
  } else if (legacy && syntax) {
    push('Keep shared validation consistent across legacy and new forms; preserve existing behavior outside the change.');
  }
  if (/(?:only\s+for|только\s+для)\s+`?[A-Za-z_]\w+`?/iu.test(task) && /(?:ошибк|error|reject|invalid|недопустим)/iu.test(task)) {
    push('Two APIs have different acceptance rules: if sharing a helper, pass an explicit mode/flag so the stricter API rejects aliases or values allowed only for the other.');
  }
  if (/unicode|utf-?8|ascii|кодовых точ|юникод/iu.test(task) && /suffix|prefix|column|width|scalar|code point|суффикс|префикс|колонк/iu.test(task)) {
    push('Check UTF-8 byte vs Unicode scalar/code-point units explicitly.');
  }
  if (/\b(?:AbortSignal|abort(?:ed|ing)?|cancel(?:lation|led)?)\b/i.test(task) && /async (?:iterator|iterable)|Symbol\.asyncIterator/i.test(task)) {
    push('Use one idempotent cleanup path; separate buffered items from waiting consumers and keep terminal error separate from closed state.');
  }
  const flags = /--[a-zA-Z][\w-]*/.test(task);
  const required = /missing value|required (?:argument|value)|значение обязательно|обязател\p{L}* аргумент/iu.test(task);
  if (flags && required) {
    push('Distinguish required non-empty arguments (empty inline or separate = missing) from raw data options (preserve empty strings for downstream validation); treat unknown short flags (`-x`) as unknown flags rather than positional args when specified.');
  }
  return out.slice(0, 3);
}

/**
 * Evaluate candidate context delivery options before the first POST:
 *   1. `complete`         — full tiny project snapshot (<= 18.5 KB, or <= 28 KB when writable >= 50%)
 *   2. `sources`          — all code files (without bulky ro docs) for thin adapters (<= 4 KB rw inside <= 78 KB code)
 *   3. `editable-linked`  — full editable code files + Rust-assembled linked read-only fragments + relevant doc excerpts
 *   4. `editable`         — full editable code files (long comments compacted if > 26 KB) for distributed multi-file edits (<= 92 KB)
 *   5. `focused`          — compact Rust-assembled slices for huge single files (> 34 KB) or very large editable trees (> 92 KB)
 *
 * Returns observable `{ kind, bundle, reason, estimates }` (metrics only; never injected into model prompt).
 */
export function chooseContext({
  writableCodeBytes,
  writableDocBytes = 0,
  wholeBytes,
  wholeCodeBytes = wholeBytes,
  linkedRoBytes = 0,
  focusedBytes = 0,
  docExcerptBytes = 0,
  files,
  sourceCount,
  writableCodeCount = 1,
  valid,
  stubs = 0,
  edges = 0,
  imports = 0,
  taskBytes = 0,
  rustBackend = 'rust',
  rustAbstained = false,
  rustCoveredSymbols = 0,
  taskSymbolCount = 0,
  maxWritableFileBytes = writableCodeBytes,
}) {
  const mk = (kind, bundle, reason, estimates) => ({ kind, bundle, reason, estimates });

  const compactEstBytes = Math.min(38000, Math.max(focusedBytes, Math.min(writableCodeBytes, 24000)) + linkedRoBytes + docExcerptBytes);
  const editableLinkedEstBytes = writableCodeBytes + Math.min(12000, linkedRoBytes) + Math.min(3500, docExcerptBytes);
  const completeEstBytes = wholeBytes;

  const symbolCoverage = taskSymbolCount > 0 ? rustCoveredSymbols / taskSymbolCount : (rustAbstained ? 0.4 : 0.8);
  const compactExtraReadProb = rustBackend !== 'rust' ? 0.45 : (rustAbstained ? 0.5 : Math.max(0.1, 0.55 - symbolCoverage * 0.45));
  const editableExtraReadProb = wholeCodeBytes > writableCodeBytes * 2 && linkedRoBytes < 2000 && imports > 0 ? 0.35 : 0.1;

  const compactCost = Math.round((compactEstBytes + taskBytes) * (2 + compactExtraReadProb * 1.4) + compactExtraReadProb * 10000);
  const editableLinkedCost = Math.round((editableLinkedEstBytes + taskBytes) * (2 + editableExtraReadProb * 1.2) + editableExtraReadProb * 6000);
  const completeCost = Math.round((completeEstBytes + taskBytes) * 2);
  const estimates = {
    completeBytes: completeEstBytes,
    editableLinkedBytes: editableLinkedEstBytes,
    compactBytes: compactEstBytes,
    completeCost,
    editableLinkedCost,
    compactCost,
    symbolCoverage: +symbolCoverage.toFixed(2),
  };

  if (!valid || sourceCount < 1 || sourceCount > 40 || files > 64) {
    return mk('focused', null, 'scope', estimates);
  }

  // 1. Complete tiny project: full snapshot ONLY when the entire project is genuinely tiny (<= 18.5 KB)
  //    or <= 26 KB with writable code making up at least half of the snapshot (avoids dumping 15-20 KB of unused ro code).
  if (sourceCount >= 2 && (wholeBytes <= 18500 || (wholeBytes <= 26000 && writableCodeBytes * 2 >= wholeBytes && writableDocBytes <= 3000))) {
    return mk('complete', 'all', 'small-project', estimates);
  }

  // 2. Thin adapter / tightly coupled compact library (e.g. <= 4 KB rw inside <= 78 KB code,
  //    or <= 10 KB rw inside 28-44 KB code with >2.5x read-only base library):
  //    deliver all code files (skipping bulky read-only docs) so the model never wastes 3-6 discovery turns.
  if (
    (writableCodeBytes <= 4000 && wholeCodeBytes <= 78000 && wholeCodeBytes > writableCodeBytes * 5) ||
    (writableCodeBytes <= 10000 && wholeCodeBytes >= 28000 && wholeCodeBytes <= 44000 && wholeCodeBytes > writableCodeBytes * 2.5)
  ) {
    return mk('sources', 'sources', 'external-contract-code', estimates);
  }

  // 3. Bounded writable code (<= 40 KB, excluding a single > 34 KB monolith) inside a larger repo:
  //    full writable code + tight Rust-assembled linked read-only fragments + relevant doc excerpts.
  const singleHugeWritable = maxWritableFileBytes > 34000 && writableCodeCount === 1;
  if (writableCodeBytes <= 40000 && !singleHugeWritable) {
    return mk('editable-linked', 'editable-linked', 'bounded-writable-linked', estimates);
  }

  // 4. Multi-file distributed edits across medium-large writable code (40 KB - 92 KB, >= 2 writable files):
  //    slicing multi-file distributed edits causes 5-7 discovery turns (200k+ total); full editable code
  //    (with optional long-comment compaction) solves in 2 POSTs with equal or lower uncached input!
  if (writableCodeCount >= 2 && writableCodeBytes <= 92000 && (writableCodeBytes <= 55000 || wholeCodeBytes <= 190000)) {
    return mk('editable', 'editable', 'distributed-editable', estimates);
  }

  // 5. Very large single file (> 34 KB) or massive writable tree (> 92 KB):
  //    focused Rust-assembled slices + generous Round 1-2 read cap so any gap resolves in 1 batch.
  return mk('focused', null, singleHugeWritable ? 'large-single-file' : 'large-editable-focused', estimates);
}

/**
 * Decide editing route (single-turn finalEdits vs ordinary edit tools), editOnly eligibility,
 * and time-bounded incremental staging for large multi-file implementations.
 */
export function decideRoute({
  plan,
  clauses = 0,
  taskBytes = 0,
  stubs = 0,
  task = '',
  rustBackend = 'rust',
  rustAbstained = false,
  allFilesDelivered = false,
  allWritableComplete = false,
  writableCodeBytes = 0,
  writableDocCount = 0,
}) {
  const targets = plan.targets ?? [];
  const hasHeavyAsyncOrParser =
    /\b(?:AbortSignal|Symbol\.asyncIterator|async iterator)\b/i.test(task) ||
    (/\b(?:sqlite|transaction|migration|атомарн|миграц)\b/iu.test(task) && clauses >= 15);

  // Mechanism 6: Large multi-file stub implementations risk exceeding the 300s single-turn deadline.
  // Split ONLY when there are real stubs (>= 2) across >= 3 files or heavy scaffold specs.
  const largeImplementation =
    stubs >= 2 && (targets.length >= 3 || clauses >= 18 || taskBytes >= 5500);

  // Mechanism 5: Reserve single-turn finalEdits for small, low-complexity, fully delivered tasks
  // where 1 POST saves a round-trip and ~10-20k cached input without inflating reasoning output.
  const hasComplexDomain =
    /\b(?:benchmark|cache|rollback|atomic|migration|semver|hyphen|leeway|async\s+stream)\b|миграц|откат/iu.test(task) ||
    (/\b(?:refactor|рефактор|perf|производител)\b/iu.test(task) && (writableCodeBytes > 10500 || clauses > 15)) ||
    (/\b(?:perf|производител)\b/iu.test(task) && targets.length >= 3);

  const eligibleBundle =
    plan.complete ||
    plan.sourceComplete ||
    plan.bundle === 'editable-linked';

  const allowProposal = Boolean(
    plan.full &&
    allWritableComplete &&
    eligibleBundle &&
    !largeImplementation &&
    !hasHeavyAsyncOrParser &&
    !hasComplexDomain &&
    stubs === 0 &&
    writableDocCount === 0 &&
    targets.length >= 1 &&
    targets.length <= 2 &&
    writableCodeBytes <= 14500 &&
    plan.bytes <= 22000 &&
    clauses <= 15 &&
    task.length <= 4200
  );

  // Mechanism 1: Allow edit-only tools ONLY when completeness is proven (every byte of every workspace
  // file delivered verbatim) AND safe conflict recovery is guaranteed.
  const editOnly = Boolean(
    allFilesDelivered &&
    plan.full &&
    plan.complete &&
    allWritableComplete &&
    targets.length >= 1 &&
    plan.bytes > 10000 &&
    plan.bytes <= 26000 &&
    !largeImplementation
  );

  return {
    allowProposal,
    editOnly,
    largeImplementation,
    routeReason: allowProposal
      ? 'low-complexity-complete'
      : largeImplementation
        ? 'incremental-large-impl'
        : !plan.full
          ? 'partial-editable'
          : 'ordinary-edit-tools',
  };
}

/**
 * Compute topological order of writable target files based on local imports,
 * identifying the minimal standalone first increment for large implementations.
 */
export function planIncrement(activeFiles) {
  if (activeFiles.length <= 1) {
    return { firstBatch: activeFiles.map(f => f.p), rest: [] };
  }
  const stemToPath = new Map();
  for (const f of activeFiles) {
    const base = f.p.split('/').at(-1).replace(/\.[^.]+$/, '');
    stemToPath.set(base, f.p);
  }
  const deps = new Map();
  for (const f of activeFiles) {
    const text = f.lines.join('\n');
    const needed = new Set();
    for (const [stem, targetPath] of stemToPath) {
      if (targetPath === f.p) continue;
      // Match relative imports/requires/uses referencing sibling writable module stem.
      const re = new RegExp(`(?:from\\s+[./]*${stem}\\b|import\\s+[./'"]*${stem}\\b|require\\(['"][./]*${stem}|use\\s+crate::${stem}\\b)`, 'm');
      if (re.test(text)) needed.add(targetPath);
    }
    deps.set(f.p, needed);
  }
  const leaves = activeFiles.filter(f => deps.get(f.p).size === 0).map(f => f.p);
  const nonLeaves = activeFiles.filter(f => deps.get(f.p).size > 0).map(f => f.p);
  if (leaves.length > 0 && nonLeaves.length > 0) {
    const firstBatch = leaves.slice(0, Math.max(1, Math.min(2, leaves.length)));
    const firstSet = new Set(firstBatch);
    const rest = activeFiles.map(f => f.p).filter(p => !firstSet.has(p));
    return { firstBatch, rest };
  }
  const firstBatch = activeFiles.slice(0, Math.ceil(activeFiles.length / 2)).map(f => f.p);
  const firstSet = new Set(firstBatch);
  const rest = activeFiles.map(f => f.p).filter(p => !firstSet.has(p));
  return { firstBatch, rest };
}
