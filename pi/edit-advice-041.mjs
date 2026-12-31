// Shledy Pi 0.4.1 — advisory minimal-sufficient-edit hints.
//
// Pure, deterministic, I/O-free. minimalEditAdvice() inspects an edit plan
// (resolved operations, raw ops, files[] batches, or edit calls) plus the task
// text and returns ONE short hint (<= ~240 bytes) or null.
//
// The hint is advisory only: it never blocks an edit, never changes an edit,
// never limits how many files an edit may touch, and never forces a premature
// edit. Callers decide whether/when to show it.

export const EDIT_ADVICE_MAX_BYTES = 240;

const IGNORED_DEFS = new Set([
  'ready', 'init', 'main', 'setup', 'reset', 'update', 'render', 'run', 'test', 'tests',
  'helper', 'handle', 'process', 'enter', 'exit', 'start', 'stop', 'config', 'default',
  'constructor', 'destroy', 'dispose', 'create', 'build', 'load', 'save', 'apply',
]);

const GENERIC_STEMS = new Set([
  'main', 'index', 'mod', 'lib', 'app', 'game', 'utils', 'util', 'helper', 'helpers',
  'config', 'types', 'type', 'test', 'tests', 'spec', 'file', 'files', 'core', 'base',
  'common', 'shared', 'data', 'model', 'view', 'api', 'src', 'init', 'setup', 'build',
  'default', 'manager', 'controller', 'handler', 'service', 'state', 'const', 'constants',
]);

const isIdent = ch => !!ch && /[A-Za-z0-9_$]/.test(ch);
const normName = s => String(s).toLowerCase().replace(/[^a-z0-9]/g, '');
const normLine = s => s.trim().replace(/\s+/g, ' ');

function hasWord(text, word) {
  if (typeof text !== 'string' || typeof word !== 'string' || !word) return false;
  let i = text.indexOf(word);
  while (i !== -1) {
    const before = i === 0 ? '' : text[i - 1];
    const after = text[i + word.length] ?? '';
    if (!isIdent(before) && !isIdent(after)) return true;
    i = text.indexOf(word, i + 1);
  }
  return false;
}

function countWord(text, word) {
  if (typeof text !== 'string' || typeof word !== 'string' || !word) return 0;
  let n = 0, i = text.indexOf(word);
  while (i !== -1) {
    const before = i === 0 ? '' : text[i - 1];
    const after = text[i + word.length] ?? '';
    if (!isIdent(before) && !isIdent(after)) n++;
    i = text.indexOf(word, i + 1);
  }
  return n;
}

const baseName = p => String(p).replace(/\\/g, '/').split('/').pop() ?? '';
const stemName = base => {
  const b = String(base);
  const i = b.lastIndexOf('.');
  return i > 0 ? b.slice(0, i) : b;
};
const safeName = (s, max = 24) => {
  const clean = String(s).replace(/[\x00-\x1f\x7f]+/g, '').trim();
  return clean.length > max ? clean.slice(0, max - 1) + '~' : clean;
};
const shortPath = (p, max = 34) => {
  const clean = String(p).replace(/[\x00-\x1f\x7f]+/g, '').trim();
  return clean.length > max ? '...' + clean.slice(clean.length - (max - 3)) : clean;
};
function listPaths(paths, max = 2) {
  const shown = paths.slice(0, max).map(p => shortPath(p, 32));
  return shown.join(', ') + (paths.length > max ? ` (+${paths.length - max} more)` : '');
}

function pathTokens(p) {
  const base = baseName(p).toLowerCase();
  const stem = stemName(base);
  const out = [];
  if (base.length >= 3 && base.includes('.')) out.push(base);
  if (stem.length >= 3 && !GENERIC_STEMS.has(stem)) out.push(stem);
  return out;
}

function mentionedInTask(p, task) {
  const t = String(task || '').toLowerCase().replace(/\\/g, '/');
  if (!t) return false;
  const pLower = String(p).toLowerCase().replace(/\\/g, '/');
  if (pLower && hasWord(t, pLower)) return true;
  const base = baseName(pLower);
  if (base.length >= 3 && base.includes('.') && hasWord(t, base)) return true;
  const stem = stemName(base);
  if (stem.length >= 4 && !GENERIC_STEMS.has(stem) && hasWord(t, stem)) return true;
  return false;
}

// Extract function/class definitions from ADDED or REMOVED text (best effort).
function findDefs(text) {
  const out = [];
  if (typeof text !== 'string' || text.length < 4) return out;
  const src = text.replace(/\r\n?/g, '\n');
  const res = [
    // JS/TS
    /(?:^|[^\w$.])(?:export\s+)?(?:default\s+)?(?:async\s+)?function\s*\*?\s*([A-Za-z_$][\w$]*)/g,
    /(?:^|[^\w$.])(?:export\s+)?(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*(?::[^=\n]+)?=\s*(?:async\s+)?(?:\([^)\n]*\)|[A-Za-z_$][\w$]*)\s*=>/g,
    /(?:^|[^\w$.])(?:export\s+)?(?:default\s+)?(?:abstract\s+)?class\s+([A-Za-z_$][\w$]*)/g,
    // Python
    /^[ \t]*(?:async\s+)?def\s+([A-Za-z_]\w*)\s*\(/gm,
    /^[ \t]*class\s+([A-Za-z_]\w*)\s*[:(]/gm,
    // GDScript
    /^[ \t]*(?:static\s+)?func\s+([A-Za-z_]\w*)\s*\(/gm,
    /^[ \t]*class_name\s+([A-Za-z_]\w*)/gm,
    // Rust
    /(?:^|[^\w:])(?:pub(?:\([^)]*\))?\s+)?(?:async\s+)?(?:unsafe\s+)?(?:const\s+)?fn\s+([A-Za-z_]\w*)/g,
    // Go
    /(?:^|[^\w.])func\s+(?:\([^)\n]*\)\s*)?([A-Za-z_]\w*)\s*\(/g,
  ];
  const seen = new Set();
  for (const re of res) {
    re.lastIndex = 0;
    let m;
    while ((m = re.exec(src))) {
      const name = m[1];
      if (!name) { if (re.lastIndex === m.index) re.lastIndex++; continue; }
      const at = m.index + m[0].lastIndexOf(name);
      const key = at + ':' + name;
      if (!seen.has(key)) {
        seen.add(key);
        out.push({name, norm: normName(name), index: at});
      }
      if (re.lastIndex === m.index) re.lastIndex++;
    }
  }
  out.sort((a, b) => a.index - b.index);
  return out;
}

function substantiveLines(text) {
  const set = new Set();
  if (typeof text !== 'string' || !text) return set;
  for (const raw of text.replace(/\r\n?/g, '\n').split('\n')) {
    const line = raw.trim();
    if (line.length < 16) continue;
    if (/^(?:\/\/|#|\/\*|\*|--|<!--)/.test(line)) continue;
    if (/^[{}()\[\];,]+$/.test(line)) continue;
    set.add(normLine(line));
  }
  return set;
}

// Lines newly written by the edit: added text minus lines that already existed
// in the replaced text (so rewriting a function with shared boilerplate does not
// look like duplicated new code).
function freshAddedLines(row) {
  const set = new Set();
  for (const pair of row.pairs) {
    const fresh = substantiveLines(pair.newText);
    for (const line of substantiveLines(pair.oldText)) fresh.delete(line);
    for (const line of fresh) set.add(line);
  }
  return set;
}

// --- Input normalisation -----------------------------------------------------

function collectPlan(input) {
  const items = []; // {path, oldText, newText}
  const paths = [];
  const pushPath = p => { if (typeof p === 'string' && p && !paths.includes(p)) paths.push(p); };

  const addOp = (op, fallbackPath, inFile) => {
    if (!op || typeof op !== 'object' || Array.isArray(op)) return;
    const path = typeof op.path === 'string' ? op.path : fallbackPath;
    let oldText = null, newText = '';
    if (typeof op.oldText === 'string' && typeof op.newText === 'string') {
      oldText = op.oldText; newText = op.newText;
    } else if (typeof op.find === 'string' && typeof op.replace === 'string') {
      oldText = op.find; newText = op.replace;
    } else if (Object.hasOwn(op, 'del') && typeof op.newText !== 'string' && typeof op.text !== 'string') {
      newText = '';
    } else if (typeof op.text === 'string') {
      newText = op.text;
    } else if (typeof op.newText === 'string') {
      newText = op.newText;
    } else {
      return;
    }
    if (inFile) pushPath(fallbackPath);
    if (path) pushPath(path);
    items.push({path: path || '', oldText, newText});
  };
  const addOps = (ops, path, inFile) => {
    if (Array.isArray(ops)) for (const op of ops) addOp(op, path, inFile);
  };
  const addArgs = args => {
    if (!args || typeof args !== 'object' || Array.isArray(args)) return;
    const topPath = typeof args.path === 'string' ? args.path : undefined;
    if (topPath) pushPath(topPath);
    if (Array.isArray(args.files)) {
      for (const f of args.files) {
        if (typeof f === 'string') { pushPath(f); continue; }
        if (!f || typeof f !== 'object' || Array.isArray(f)) continue;
        const fp = typeof f.path === 'string' ? f.path : topPath;
        if (typeof f.path === 'string') pushPath(f.path);
        if (typeof f.oldText === 'string' || Array.isArray(f.ops) || Array.isArray(f.operations)) {
          if (Array.isArray(f.ops)) addOps(f.ops, fp, true);
          if (Array.isArray(f.operations)) addOps(f.operations, fp, true);
          if (typeof f.oldText === 'string' && typeof f.newText === 'string') addOp(f, fp, false);
        }
      }
      return;
    }
    if (Array.isArray(args.ops)) addOps(args.ops, topPath, !!topPath);
    if (Array.isArray(args.operations)) addOps(args.operations, topPath, !!topPath);
  };

  if (Array.isArray(input.operations)) {
    addOps(input.operations, typeof input.path === 'string' ? input.path : undefined, false);
  }
  if (Array.isArray(input.files)) {
    for (const f of input.files) {
      if (typeof f === 'string') { pushPath(f); continue; }
      if (!f || typeof f !== 'object' || Array.isArray(f)) continue;
      const fp = typeof f.path === 'string' ? f.path : typeof input.path === 'string' ? input.path : undefined;
      if (typeof f.path === 'string') pushPath(f.path);
      if (Array.isArray(f.ops)) addOps(f.ops, fp, true);
      if (Array.isArray(f.operations)) addOps(f.operations, fp, true);
      if (typeof f.oldText === 'string' && typeof f.newText === 'string') addOp(f, fp, false);
    }
  }
  if (Array.isArray(input.edits)) {
    for (const e of input.edits) {
      if (!e || typeof e !== 'object') continue;
      if (typeof e.name === 'string') {
        if (e.name !== 'edit') continue;
        if (e.args && typeof e.args === 'object') addArgs(e.args);
        else addArgs(e);
      } else {
        addArgs(e);
      }
    }
  }
  if (Array.isArray(input.ops)) addOps(input.ops, typeof input.path === 'string' ? input.path : undefined, false);

  for (const it of items) if (it.path && !paths.includes(it.path)) paths.push(it.path);
  return {items, paths};
}

function aggregate(items, paths) {
  const allPaths = [...paths];
  if (!allPaths.length && items.some(it => it.path === '')) allPaths.push('');
  const info = new Map();
  const blank = p => ({path: p, added: [], removed: [], pairs: [], addedAll: '', removedAll: '', defs: [], newDefs: []});
  for (const p of allPaths) info.set(p, blank(p));
  for (const it of items) {
    const key = it.path || (allPaths.length === 1 ? allPaths[0] : '');
    let row = info.get(key);
    if (!row) { row = blank(key); info.set(key, row); allPaths.push(key); }
    if (it.newText) row.added.push(it.newText);
    if (typeof it.oldText === 'string') row.removed.push(it.oldText);
    if (it.newText || typeof it.oldText === 'string') {
      row.pairs.push({oldText: typeof it.oldText === 'string' ? it.oldText : '', newText: it.newText || ''});
    }
  }
  for (const row of info.values()) {
    row.addedAll = row.added.join('\n');
    row.removedAll = row.removed.join('\n');
    row.defs = findDefs(row.addedAll);
    // Definitions that already existed in the replaced text are edits of existing
    // functions, not newly introduced helpers.
    const old = findDefs(row.removedAll);
    row.newDefs = row.defs.filter(d => !old.some(o => o.norm === d.norm));
  }
  return {paths: allPaths, info};
}

// --- Heuristics --------------------------------------------------------------

function duplicateHelper(paths, info) {
  const groups = new Map(); // norm -> {name, files: []}
  const within = [];
  for (const p of paths) {
    const row = info.get(p);
    if (!row) continue;
    const seenHere = new Map();
    for (const d of row.newDefs) {
      if (!d.norm || d.norm.length < 3 || IGNORED_DEFS.has(d.norm)) continue;
      const cur = seenHere.get(d.norm) ?? 0;
      seenHere.set(d.norm, cur + 1);
      if (cur === 1) within.push({name: d.name, path: p});
    }
    for (const [norm, count] of seenHere) {
      if (count < 1) continue;
      const name = row.newDefs.find(d => d.norm === norm)?.name ?? norm;
      let g = groups.get(norm);
      if (!g) { g = {name, files: []}; groups.set(norm, g); }
      g.files.push(p);
    }
  }
  let best = null;
  for (const g of groups.values()) {
    if (g.files.length >= 2 && (!best || g.files.length > best.files.length)) best = g;
  }
  if (best) {
    return `Helper ${safeName(best.name)}() added in ${best.files.length} files (${listPaths(best.files)}); define once and reuse.`;
  }
  if (within.length) {
    return `Helper ${safeName(within[0].name)}() is defined twice in this edit; keep one and reuse it.`;
  }
  return null;
}

function similarAddedBlocks(paths, info) {
  const sets = new Map();
  for (const p of paths) {
    const row = info.get(p);
    if (!row) continue;
    const set = freshAddedLines(row);
    if (set.size >= 4) sets.set(p, set);
  }
  const entries = [...sets.entries()];
  let best = null;
  for (let i = 0; i < entries.length; i++) {
    for (let j = i + 1; j < entries.length; j++) {
      const [pa, sa] = entries[i], [pb, sb] = entries[j];
      if (!pa || !pb) continue; // pseudo-file has no path to report
      const small = sa.size <= sb.size ? sa : sb;
      const large = sa.size <= sb.size ? sb : sa;
      let shared = 0;
      for (const line of small) if (large.has(line)) shared++;
      if (shared >= 4 && shared / small.size >= 0.6) {
        if (!best || shared > best.shared) best = {pa, pb, shared};
      }
    }
  }
  if (!best) return null;
  return `Similar code added in ${shortPath(best.pa, 28)} and ${shortPath(best.pb, 28)}; define once and reuse.`;
}

const fold = s => String(s).toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
function hasFoldedWord(text, token) {
  const f = fold(token).replace(/ /g, '');
  if (f.length < 4) return false;
  return hasWord(fold(text), f);
}

function isLinked(a, b, info) {
  const A = info.get(a), B = info.get(b);
  if (!A || !B) return false;
  for (const [x, y] of [[A, b], [B, a]]) {
    for (const token of pathTokens(y)) {
      if (hasWord(x.addedAll, token) || hasWord(x.removedAll, token)) return true;
      if (hasFoldedWord(x.addedAll, token) || hasFoldedWord(x.removedAll, token)) return true;
    }
  }
  for (const [X, Y] of [[A, B], [B, A]]) {
    for (const d of X.defs) {
      if (d.name.length < 4 || IGNORED_DEFS.has(d.norm)) continue;
      if (hasWord(Y.addedAll, d.name)) return true;
    }
  }
  return false;
}

function broadExpansion(paths, info, task) {
  const real = paths.filter(p => p);
  if (real.length < 2) return null;
  const mentioned = real.filter(p => mentionedInTask(p, task));
  const unmentioned = real.filter(p => !mentioned.includes(p));
  if (!unmentioned.length) return null;
  // If the task names no touched file, only flag 3+ files with an unlinked outlier.
  if (!mentioned.length && real.length < 3) return null;
  const unlinked = unmentioned.filter(u => !real.some(v => v !== u && isLinked(u, v, info)));
  if (!unlinked.length) return null;
  if (mentioned.length) {
    const verb = unlinked.length === 1 ? 'has' : 'have';
    return `Task names ${listPaths(mentioned)}; ${listPaths(unlinked)} ${verb} no dependency link. Keep the edit minimal.`;
  }
  const verb = unlinked.length === 1 ? 'has' : 'have';
  return `${real.length} files changed; ${listPaths(unlinked)} ${verb} no cross-reference to the rest. Prefer the owner-file fix.`;
}

function needlessRewrite(paths, info) {
  const rewrites = [];
  for (const p of paths) {
    const row = info.get(p);
    if (!row) continue;
    for (const pair of row.pairs) {
      const oldRaw = pair.oldText, newRaw = pair.newText;
      if (typeof oldRaw !== 'string' || typeof newRaw !== 'string' || !oldRaw) continue;
      const oldLines = oldRaw.replace(/\r\n?/g, '\n').split('\n');
      const newLines = newRaw.replace(/\r\n?/g, '\n').split('\n');
      if (oldLines.length < 4) continue;
      const defs = findDefs(oldRaw);
      if (!defs.length) continue;
      let pre = 0;
      while (pre < oldLines.length && pre < newLines.length && oldLines[pre] === newLines[pre]) pre++;
      let suf = 0;
      while (suf < oldLines.length - pre && suf < newLines.length - pre &&
             oldLines[oldLines.length - 1 - suf] === newLines[newLines.length - 1 - suf]) suf++;
      const changedOld = oldLines.length - pre - suf;
      const changedNew = newLines.length - pre - suf;
      const diff = changedOld + changedNew;
      if (diff < 1) continue;
      const small = (oldLines.length >= 4 && diff <= 2) || (oldLines.length >= 9 && diff <= 3);
      if (!small) continue;
      rewrites.push({name: defs[0].name, lines: oldLines.length, diff});
    }
  }
  if (!rewrites.length) return null;
  if (rewrites.length === 1) {
    const r = rewrites[0];
    return `Whole ${safeName(r.name)}() (${r.lines}L) rewritten for a ${r.diff}-line diff; prefer inline {at,find,replace}.`;
  }
  const names = rewrites.slice(0, 2).map(r => safeName(r.name) + '()').join(', ');
  return `Rewrites ${rewrites.length} whole functions (${names}); prefer inline {at,find,replace}.`;
}

function unusedNewHelper(paths, info) {
  let anyRemoved = false, combinedAdded = '';
  for (const p of paths) {
    const row = info.get(p);
    if (!row) continue;
    if (row.removedAll.length) anyRemoved = true;
    combinedAdded += '\n' + row.addedAll;
  }
  if (!anyRemoved) return null;
  const defCount = new Map();
  for (const p of paths) {
    for (const d of info.get(p)?.defs ?? []) defCount.set(d.norm, (defCount.get(d.norm) ?? 0) + 1);
  }
  for (const p of paths) {
    const row = info.get(p);
    if (!row) continue;
    for (const d of row.defs) {
      if (d.name.length < 3 || IGNORED_DEFS.has(d.norm)) continue;
      if (hasWord(row.removedAll, d.name)) continue;
      if (countWord(combinedAdded, d.name) > (defCount.get(d.norm) ?? 1)) continue;
      return `New helper ${safeName(d.name)}() is unused in this edit; reuse existing APIs or call it.`;
    }
  }
  return null;
}

// --- Output ------------------------------------------------------------------

function cutBytes(text, max) {
  const buf = Buffer.from(text, 'utf8');
  if (buf.length <= max) return text;
  if (max <= 3) return '';
  let cut = buf.subarray(0, max - 3).toString('utf8');
  cut = cut.replace(/\uFFFD+$/u, '');
  return cut + '...';
}

function compose(pieces, maxBytes) {
  const chosen = [];
  for (const piece of pieces) {
    if (!piece) continue;
    const next = [...chosen, piece].join(' ');
    if (Buffer.byteLength(next, 'utf8') <= maxBytes) chosen.push(piece);
    else if (!chosen.length) { chosen.push(cutBytes(piece, maxBytes)); break; }
    else break;
  }
  return chosen.length ? chosen.join(' ') : null;
}

/**
 * Advisory minimal-sufficient-edit hint. Never throws, never blocks.
 * Input: {task, intent, operations?, files?, edits?, path?, maxBytes?}
 * Returns a short string (<= maxBytes, default 240) or null.
 */
export function minimalEditAdvice(input) {
  try {
    if (!input || typeof input !== 'object' || Array.isArray(input)) return null;
    const goal = typeof input.intent === 'string' ? input.intent
      : input.intent && typeof input.intent === 'object' ? input.intent.goal : undefined;
    if (goal === 'read-only') return null;
    const maxBytes = Number.isInteger(input.maxBytes) && input.maxBytes >= 24
      ? input.maxBytes : EDIT_ADVICE_MAX_BYTES;
    const {items, paths} = collectPlan(input);
    if (!items.length) return null;
    const {paths: allPaths, info} = aggregate(items, paths);
    const task = typeof input.task === 'string' ? input.task : '';
    const pieces = [];
    const dup = duplicateHelper(allPaths, info);
    if (dup) pieces.push(dup);
    else {
      const similar = similarAddedBlocks(allPaths, info);
      if (similar) pieces.push(similar);
    }
    const broad = broadExpansion(allPaths, info, task);
    if (broad) pieces.push(broad);
    const rewrite = needlessRewrite(allPaths, info);
    if (rewrite) pieces.push(rewrite);
    // A duplicated helper is already covered by the duplicate message above.
    if (!dup) {
      const unused = unusedNewHelper(allPaths, info);
      if (unused) pieces.push(unused);
    }
    return compose(pieces, maxBytes);
  } catch {
    return null;
  }
}
