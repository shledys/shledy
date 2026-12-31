// Bounded lexical analysis for GDScript, Python, TS/JS and Rust snapshots.
// Pure and synchronous: no fs, network, env, logging, randomness or wall-clock
// cutoffs. Caps are expressed only in files, bytes, lines, defs and edges.

import {
  STOPWORDS, KEYWORDS, GENERIC_RECEIVERS, SUBSCRIBE_METHODS, EMIT_STRING_METHODS,
  splitIdentifier, isResetLikeSymbol,
} from './lexicon.mjs';

export const LIMITS = {
  maxFiles: 1024,
  maxSourceEntries: 8192,
  maxTargetEntries: 4096,
  maxTotalBytes: 8 * 1024 * 1024,
  maxPathLength: 300,
  maxLineChars: 8192,
  maxLinesPerFile: 60000,
  maxTotalLines: 400000,
  maxDefs: 20000,
  maxDefsPerFile: 2000,
  maxContextPerDef: 24,
  maxContextTermsTotal: 400000,
  maxCallsPerDef: 24,
  maxRefsPerDef: 32,
  maxSubscriptions: 8000,
  maxEmits: 4000,
  maxEvents: 2000,
  maxEdgesPerDef: 128,
  maxRawEdges: 600000,
};

export function cmpStr(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

function lowerAscii(word) {
  for (let i = 0; i < word.length; i++) {
    const c = word.charCodeAt(i);
    if (c >= 65 && c <= 90) return word.toLowerCase();
  }
  return word;
}

function splitCached(ctx, word) {
  if (word.length > 64) return [];
  let parts = ctx.splitCache.get(word);
  if (parts === undefined) {
    parts = splitIdentifier(word);
    if (ctx.splitCache.size < 6000) ctx.splitCache.set(word, parts);
  }
  return parts;
}

function needsSplit(word) {
  for (let i = 0; i < word.length; i++) {
    const c = word.charCodeAt(i);
    if (c === 95 || c === 36 || (c >= 65 && c <= 90)) return true;
  }
  return false;
}

export function isSafePath(path) {
  if (typeof path !== 'string') return false;
  const len = path.length;
  if (len < 1 || len > LIMITS.maxPathLength) return false;
  const first = path.charCodeAt(0);
  if (first === 47 || first === 126) return false; // no absolute POSIX path, no '~'
  const last = path.charCodeAt(len - 1);
  if (last === 47) return false;
  for (let i = 0; i < len; i++) {
    const c = path.charCodeAt(i);
    if (c < 32 || c === 127) return false;
    // Reject backslash, drive/ADS colon, Windows-reserved and shell-odd chars.
    if (c === 92 || c === 58 || c === 60 || c === 62 || c === 34 || c === 124 || c === 63 || c === 42) return false;
  }
  const segs = path.split('/');
  for (const s of segs) if (!s || s === '.' || s === '..') return false;
  return true;
}

export function langOf(path) {
  const dot = path.lastIndexOf('.');
  if (dot < 0) return null;
  const ext = path.slice(dot + 1).toLowerCase();
  if (ext === 'gd') return 'gd';
  if (ext === 'py' || ext === 'pyw') return 'py';
  if (ext === 'rs') return 'rs';
  if (ext === 'js' || ext === 'jsx' || ext === 'mjs' || ext === 'cjs' ||
      ext === 'ts' || ext === 'tsx' || ext === 'mts' || ext === 'cts') return 'js';
  return null;
}

export function isIdStartCode(c) {
  return (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 95 || c === 36 || c > 127;
}
export function isIdPartCode(c) {
  return isIdStartCode(c) || (c >= 48 && c <= 57);
}

const EMPTY_STRINGS = Object.freeze([]);
const SPACES = [''];
for (let i = 1; i <= 256; i++) SPACES.push(' '.repeat(i));
function spaces(n) {
  return n <= 256 ? SPACES[n] : ' '.repeat(n);
}

function applyMask(line, spans, strings) {
  if (!spans.length) return strings.length ? { code: line, strings } : null;
  spans.sort((a, b) => a.s - b.s);
  let out = '';
  let last = 0;
  for (const sp of spans) {
    const s = sp.s < last ? last : sp.s;
    if (s > last) out += line.slice(last, s);
    if (sp.e > s) out += spaces(sp.e - s);
    last = sp.e > last ? sp.e : last;
  }
  if (last < line.length) out += line.slice(last);
  return { code: out, strings };
}

const GD_FAST_RE = /["'#]/;
const PY_FAST_RE = /["'#]/;
const JS_FAST_RE = /["'`\/]/;
const RUST_FAST_RE = /["'\/]/;

// Mask comments and string contents with spaces, preserving exact indices.
// Returns null when the line needed no masking. Single-line string values are
// recorded (positions + raw inner text) for subscription/emission extraction.
export function maskLine(lang, line, st) {
  if (lang === 'gd' || lang === 'py') return maskIndented(lang, line, st);
  if (lang === 'js') return maskJs(line, st);
  if (lang === 'rs') return maskRust(line, st);
  return null;
}

function maskIndented(lang, line, st) {
  const fast = lang === 'py' ? PY_FAST_RE : GD_FAST_RE;
  if (!st.triple && !fast.test(line)) return null;
  const n = line.length;
  const spans = [];
  const strings = [];
  let i = 0;
  while (i < n) {
    if (st.triple) {
      const close = st.triple;
      const idx = line.indexOf(close, i);
      if (idx === -1) {
        spans.push({ s: i, e: n });
        i = n;
        break;
      }
      spans.push({ s: i, e: idx + 3 });
      i = idx + 3;
      st.triple = null;
      continue;
    }
    const ch = line[i];
    if (ch === '#') {
      spans.push({ s: i, e: n });
      i = n;
      break;
    }
    if (ch === '"' || ch === "'") {
      // Include raw/f/b/u/& prefix letters in the mask.
      let ps = i;
      while (ps > 0) {
        const pc = line[ps - 1];
        const isPrefix = lang === 'py' ? 'rRbBuUfF'.includes(pc) : 'rRbBuUfF&^'.includes(pc);
        if (!isPrefix) break;
        ps--;
      }
      if (ps < i && ps > 0 && /[A-Za-z0-9_$]/.test(line[ps - 1])) ps = i;
      const triple = ch + ch + ch;
      if (line.startsWith(triple, i)) {
        const idx = line.indexOf(triple, i + 3);
        if (idx === -1) {
          spans.push({ s: ps, e: n });
          st.triple = triple;
          i = n;
          break;
        }
        spans.push({ s: ps, e: idx + 3 });
        strings.push({ start: i, end: idx + 3, value: line.slice(i + 3, idx) });
        i = idx + 3;
        continue;
      }
      let j = i + 1;
      let closed = false;
      while (j < n) {
        const c2 = line[j];
        if (c2 === '\\') { j += 2; continue; }
        if (c2 === ch) { closed = true; break; }
        j++;
      }
      const end = closed ? j + 1 : n;
      spans.push({ s: ps, e: end });
      strings.push({ start: i, end, value: closed ? line.slice(i + 1, j) : line.slice(i + 1) });
      i = end;
      continue;
    }
    i++;
  }
  return applyMask(line, spans, strings);
}

const REGEX_KEYWORDS = new Set([
  'return', 'case', 'throw', 'typeof', 'in', 'of', 'delete', 'void', 'instanceof',
  'new', 'do', 'else', 'yield', 'await',
]);

function regexAllowed(line, slashIdx) {
  let p = slashIdx - 1;
  while (p >= 0) {
    const c = line.charCodeAt(p);
    if (c === 32 || c === 9) p--;
    else break;
  }
  if (p < 0) return true;
  const ch = line[p];
  if ('=(:,[!&|?{};~+-*%^<>'.includes(ch)) return true;
  if (/[A-Za-z_$]/.test(ch)) {
    let s = p;
    while (s >= 0 && /[A-Za-z0-9_$]/.test(line[s])) s--;
    const word = line.slice(s + 1, p + 1);
    return REGEX_KEYWORDS.has(word);
  }
  return false;
}

function maskJs(line, st) {
  if (!st.block && !st.tpl && !JS_FAST_RE.test(line)) return null;
  const n = line.length;
  const spans = [];
  const strings = [];
  let i = 0;
  while (i < n) {
    if (st.block) {
      const idx = line.indexOf('*/', i);
      if (idx === -1) { spans.push({ s: i, e: n }); i = n; break; }
      spans.push({ s: i, e: idx + 2 });
      i = idx + 2;
      st.block = false;
      continue;
    }
    if (st.tpl) {
      let j = i;
      let found = -1;
      while (j < n) {
        const c2 = line[j];
        if (c2 === '\\') { j += 2; continue; }
        if (c2 === '`') { found = j; break; }
        j++;
      }
      if (found === -1) {
        spans.push({ s: i, e: n });
        strings.push({ start: i, end: n, value: line.slice(i) });
        i = n;
        break;
      }
      spans.push({ s: i, e: found + 1 });
      strings.push({ start: i, end: found + 1, value: line.slice(i, found) });
      i = found + 1;
      st.tpl = false;
      continue;
    }
    const ch = line[i];
    const next = line[i + 1];
    if (ch === '/' && next === '/') { spans.push({ s: i, e: n }); i = n; break; }
    if (ch === '/' && next === '*') {
      const idx = line.indexOf('*/', i + 2);
      if (idx === -1) { spans.push({ s: i, e: n }); st.block = true; i = n; break; }
      spans.push({ s: i, e: idx + 2 });
      i = idx + 2;
      continue;
    }
    if (ch === '"' || ch === "'") {
      let j = i + 1;
      let closed = false;
      while (j < n) {
        const c2 = line[j];
        if (c2 === '\\') { j += 2; continue; }
        if (c2 === ch) { closed = true; break; }
        j++;
      }
      const end = closed ? j + 1 : n;
      spans.push({ s: i, e: end });
      strings.push({ start: i, end, value: closed ? line.slice(i + 1, j) : line.slice(i + 1) });
      i = end;
      continue;
    }
    if (ch === '`') {
      let j = i + 1;
      let closed = false;
      while (j < n) {
        const c2 = line[j];
        if (c2 === '\\') { j += 2; continue; }
        if (c2 === '`') { closed = true; break; }
        j++;
      }
      if (closed) {
        spans.push({ s: i, e: j + 1 });
        strings.push({ start: i, end: j + 1, value: line.slice(i + 1, j) });
        i = j + 1;
        continue;
      }
      spans.push({ s: i, e: n });
      strings.push({ start: i, end: n, value: line.slice(i + 1) });
      st.tpl = true;
      i = n;
      break;
    }
    if (ch === '/' && regexAllowed(line, i)) {
      let j = i + 1;
      let closed = -1;
      let inClass = false;
      while (j < n) {
        const c2 = line[j];
        if (c2 === '\\') { j += 2; continue; }
        if (c2 === '[') inClass = true;
        else if (c2 === ']') inClass = false;
        else if (c2 === '/' && !inClass) { closed = j; break; }
        j++;
      }
      if (closed !== -1) {
        spans.push({ s: i, e: closed + 1 });
        i = closed + 1;
        continue;
      }
    }
    i++;
  }
  return applyMask(line, spans, strings);
}

const RUST_RAW_PREFIX_RE = /^(?:br|rb|r)(#*)"/;

function maskRust(line, st) {
  if (!st.comment && !st.str && !RUST_FAST_RE.test(line)) return null;
  const n = line.length;
  const spans = [];
  const strings = [];
  let i = 0;
  while (i < n) {
    if (st.comment > 0) {
      let j = i;
      while (j < n && st.comment > 0) {
        if (line[j] === '/' && line[j + 1] === '*') { st.comment++; j += 2; continue; }
        if (line[j] === '*' && line[j + 1] === '/') { st.comment--; j += 2; continue; }
        j++;
      }
      spans.push({ s: i, e: j });
      i = j;
      if (st.comment > 0) break;
      continue;
    }
    if (st.str === 'normal') {
      let j = i;
      let closed = -1;
      while (j < n) {
        const c2 = line[j];
        if (c2 === '\\') { j += 2; continue; }
        if (c2 === '"') { closed = j; break; }
        j++;
      }
      if (closed === -1) {
        spans.push({ s: i, e: n });
        strings.push({ start: i, end: n, value: line.slice(i) });
        i = n;
        break;
      }
      spans.push({ s: i, e: closed + 1 });
      strings.push({ start: i, end: closed + 1, value: line.slice(i, closed) });
      i = closed + 1;
      st.str = null;
      continue;
    }
    if (st.str === 'raw') {
      const close = '"' + '#'.repeat(st.raw);
      const idx = line.indexOf(close, i);
      if (idx === -1) {
        spans.push({ s: i, e: n });
        i = n;
        break;
      }
      spans.push({ s: i, e: idx + close.length });
      strings.push({ start: i, end: idx + close.length, value: line.slice(i, idx) });
      i = idx + close.length;
      st.str = null;
      st.raw = 0;
      continue;
    }
    const ch = line[i];
    const next = line[i + 1];
    if (ch === '/' && next === '/') { spans.push({ s: i, e: n }); i = n; break; }
    if (ch === '/' && next === '*') {
      st.comment = 1;
      let j = i + 2;
      while (j < n && st.comment > 0) {
        if (line[j] === '/' && line[j + 1] === '*') { st.comment++; j += 2; continue; }
        if (line[j] === '*' && line[j + 1] === '/') { st.comment--; j += 2; continue; }
        j++;
      }
      spans.push({ s: i, e: j });
      i = j;
      continue;
    }
    if (ch === 'r' || ch === 'b') {
      const prev = i > 0 ? line[i - 1] : '';
      if (!/[A-Za-z0-9_$]/.test(prev)) {
        const m = RUST_RAW_PREFIX_RE.exec(line.slice(i, i + 10));
        if (m) {
          const hashes = m[1].length;
          const q = i + m[0].length - 1;
          const close = '"' + '#'.repeat(hashes);
          const idx = line.indexOf(close, q + 1);
          if (idx === -1) {
            spans.push({ s: i, e: n });
            strings.push({ start: q, end: n, value: line.slice(q + 1) });
            st.str = 'raw';
            st.raw = hashes;
            i = n;
            break;
          }
          spans.push({ s: i, e: idx + close.length });
          strings.push({ start: q, end: idx + close.length, value: line.slice(q + 1, idx) });
          i = idx + close.length;
          continue;
        }
      }
      if (ch === 'b' && next === '"') {
        let j = i + 2;
        let closed = -1;
        while (j < n) {
          const c2 = line[j];
          if (c2 === '\\') { j += 2; continue; }
          if (c2 === '"') { closed = j; break; }
          j++;
        }
        const end = closed === -1 ? n : closed + 1;
        spans.push({ s: i, e: end });
        strings.push({ start: i + 1, end, value: line.slice(i + 2, closed === -1 ? n : closed) });
        if (closed === -1) { st.str = 'normal'; i = n; break; }
        i = end;
        continue;
      }
      i++;
      continue;
    }
    if (ch === '"') {
      let j = i + 1;
      let closed = -1;
      while (j < n) {
        const c2 = line[j];
        if (c2 === '\\') { j += 2; continue; }
        if (c2 === '"') { closed = j; break; }
        j++;
      }
      if (closed === -1) {
        spans.push({ s: i, e: n });
        strings.push({ start: i, end: n, value: line.slice(i + 1) });
        st.str = 'normal';
        i = n;
        break;
      }
      spans.push({ s: i, e: closed + 1 });
      strings.push({ start: i, end: closed + 1, value: line.slice(i + 1, closed) });
      i = closed + 1;
      continue;
    }
    if (ch === "'") {
      // Char literal (mask) vs lifetime (keep as code).
      let closeIdx = -1;
      if (line[i + 1] === '\\') {
        const rest = line.slice(i + 1, i + 14);
        const u = /^\\u\{[0-9a-fA-F_]{1,8}\}/.exec(rest);
        if (u) {
          const after = i + 1 + u[0].length;
          if (line[after] === "'") closeIdx = after;
        } else if (line[i + 3] === "'") {
          closeIdx = i + 3;
        }
      } else if (i + 2 < n && line[i + 2] === "'" && line[i + 1] !== "'") {
        closeIdx = i + 2;
      }
      if (closeIdx !== -1) {
        spans.push({ s: i, e: closeIdx + 1 });
        i = closeIdx + 1;
        continue;
      }
      i++;
      continue;
    }
    i++;
  }
  return applyMask(line, spans, strings);
}

// ---------------------------------------------------------------------------
// Definition patterns (matched on masked code only).

const GD_FUNC_RE = /^\s*(?:@[\p{L}_][\p{L}\p{N}_.]*(?:\s*\([^)]*\))?\s+)*(?:static\s+)?func\s+([\p{L}_][\p{L}\p{N}_]*)\s*\(/du;
const GD_CLASS_NAME_RE = /^\s*(?:@[\p{L}_][\p{L}\p{N}_.]*(?:\s*\([^)]*\))?\s+)*class_name\s+([\p{L}_][\p{L}\p{N}_]*)\b/du;
const GD_CLASS_RE = /^\s*(?:@[\p{L}_][\p{L}\p{N}_.]*(?:\s*\([^)]*\))?\s+)*class\s+([\p{L}_][\p{L}\p{N}_]*)\b/du;
const PY_DEF_RE = /^\s*(?:async\s+)?def\s+([\p{L}_][\p{L}\p{N}_]*)\s*\(/du;
const PY_CLASS_RE = /^\s*class\s+([\p{L}_][\p{L}\p{N}_]*)\b/du;
const JS_FUNC_RE = /^\s*(?:export\s+)?(?:default\s+)?(?:async\s+)?function\s*\*?\s*([\p{L}_$][\p{L}\p{N}_$]*)\s*(?:<[^>\n]*>)?\s*\(/du;
const JS_CLASS_RE = /^\s*(?:export\s+)?(?:default\s+)?(?:declare\s+)?(?:abstract\s+)?(?:class|interface|enum)\s+([\p{L}_$][\p{L}\p{N}_$]*)\b/du;
const JS_TYPE_RE = /^\s*(?:export\s+)?(?:declare\s+)?type\s+([\p{L}_$][\p{L}\p{N}_$]*)\s*(?:<[^=\n]*>)?\s*=/du;
const JS_ARROW_RE = /^\s*(?:export\s+)?(?:default\s+)?(?:const|let|var)\s+([\p{L}_$][\p{L}\p{N}_$]*)\s*(?::[^=\n]+)?=\s*(?:async\s+)?(?:<[^>\n]*>\s*)?(?:\([^)\n]*\)|[\p{L}_$][\p{L}\p{N}_$]*)\s*(?::[^=\n]+)?=>/du;
const JS_EXPR_FUNC_RE = /^\s*(?:export\s+)?(?:default\s+)?(?:const|let|var)\s+([\p{L}_$][\p{L}\p{N}_$]*)\s*(?::[^=\n]+)?=\s*(?:async\s+)?function\b/du;
const JS_METHOD_RE = /^\s*(?:(?:public|private|protected|static|async|readonly|override|abstract|declare|accessor|get|set)\s+)*\*?\s*([\p{L}_$][\p{L}\p{N}_$]*)\s*(?:<[^>\n]*>)?\s*\([^;{}\n]*\)\s*(?::[^{;\n]+)?\s*\{\s*\}?\s*$/du;
const JS_FIELD_FN_RE = /^\s*(?:(?:public|private|protected|static|readonly|override|declare|abstract|async|accessor)\s+)*([\p{L}_$][\p{L}\p{N}_$]*)\s*(?::[^=\n]+)?=\s*(?:async\s+)?(?:<[^>\n]*>\s*)?(?:function\b|(?:\([^)\n]*\)|[\p{L}_$][\p{L}\p{N}_$]*)\s*(?::[^=\n]+)?=>)/du;
const JS_METHOD_EXCLUDE = new Set([
  'if','for','while','switch','catch','with','else','do','try','function','return','throw','new',
  'typeof','instanceof','await','yield','delete','void','in','of','class','extends','import','export',
  'default','super','this','const','let','var','break','continue','case','debugger',
]);
const RUST_FN_RE = /^\s*(?:pub(?:\s*\([^)]*\))?\s+)?(?:(?:default|const|async|unsafe|extern)\s+)*fn\s+([\p{L}_][\p{L}\p{N}_]*)/du;
const RUST_TYPE_RE = /^\s*(?:pub(?:\s*\([^)]*\))?\s+)?(?:struct|enum|trait|union)\s+([\p{L}_][\p{L}\p{N}_]*)/du;
const RUST_ALIAS_RE = /^\s*(?:pub(?:\s*\([^)]*\))?\s+)?type\s+([\p{L}_][\p{L}\p{N}_]*)/du;
const RUST_IMPL_RE = /^\s*(?:unsafe\s+)?impl\b(.*)$/u;

function matchGd(code) {
  if (code.indexOf('func') < 0 && code.indexOf('class') < 0) return null;
  let m = GD_FUNC_RE.exec(code);
  if (m) return { symbol: m[1], kind: 'fn', col: m.indices[1][0], mtype: 'func' };
  m = GD_CLASS_NAME_RE.exec(code);
  if (m) return { symbol: m[1], kind: 'type', col: m.indices[1][0], mtype: 'class_name' };
  m = GD_CLASS_RE.exec(code);
  if (m) return { symbol: m[1], kind: 'type', col: m.indices[1][0], mtype: 'class' };
  return null;
}
function matchPy(code) {
  if (code.indexOf('def') < 0 && code.indexOf('class') < 0) return null;
  let m = PY_DEF_RE.exec(code);
  if (m) return { symbol: m[1], kind: 'fn', col: m.indices[1][0], mtype: 'func' };
  m = PY_CLASS_RE.exec(code);
  if (m) return { symbol: m[1], kind: 'type', col: m.indices[1][0], mtype: 'class' };
  return null;
}
function matchJs(code, allowFieldArrow) {
  const hasFn = code.indexOf('function') >= 0;
  if (hasFn) {
    const m = JS_FUNC_RE.exec(code);
    if (m) return { symbol: m[1], kind: 'fn', col: m.indices[1][0], mtype: 'func' };
  }
  if (code.indexOf('class') >= 0 || code.indexOf('interface') >= 0 || code.indexOf('enum') >= 0) {
    const m = JS_CLASS_RE.exec(code);
    if (m) return { symbol: m[1], kind: 'type', col: m.indices[1][0], mtype: 'class' };
  }
  if (code.indexOf('type') >= 0) {
    const m = JS_TYPE_RE.exec(code);
    if (m) return { symbol: m[1], kind: 'type', col: m.indices[1][0], mtype: 'type' };
  }
  if (code.indexOf('=>') >= 0 || hasFn) {
    let m = JS_ARROW_RE.exec(code);
    if (m) return { symbol: m[1], kind: 'fn', col: m.indices[1][0], mtype: 'arrow' };
    if (hasFn) {
      m = JS_EXPR_FUNC_RE.exec(code);
      if (m) return { symbol: m[1], kind: 'fn', col: m.indices[1][0], mtype: 'expr' };
    }
  }
  if (allowFieldArrow && code.indexOf('=') >= 0) {
    const m = JS_FIELD_FN_RE.exec(code);
    if (m && !JS_METHOD_EXCLUDE.has(m[1])) {
      return { symbol: m[1], kind: 'fn', col: m.indices[1][0], mtype: 'arrow' };
    }
  }
  if (code.indexOf('(') >= 0 && code.indexOf('{') >= 0 && code.indexOf(';') < 0) {
    const m = JS_METHOD_RE.exec(code);
    if (m && !JS_METHOD_EXCLUDE.has(m[1])) {
      return { symbol: m[1], kind: 'fn', col: m.indices[1][0], mtype: 'method' };
    }
  }
  return null;
}
function matchRust(code) {
  if (code.indexOf('fn') >= 0) {
    const m = RUST_FN_RE.exec(code);
    if (m) return { symbol: m[1], kind: 'fn', col: m.indices[1][0], mtype: 'func' };
  }
  if (code.indexOf('struct') >= 0 || code.indexOf('enum') >= 0 ||
      code.indexOf('trait') >= 0 || code.indexOf('union') >= 0) {
    const m = RUST_TYPE_RE.exec(code);
    if (m) return { symbol: m[1], kind: 'type', col: m.indices[1][0], mtype: 'class' };
  }
  if (code.indexOf('type') >= 0) {
    const m = RUST_ALIAS_RE.exec(code);
    if (m) return { symbol: m[1], kind: 'type', col: m.indices[1][0], mtype: 'type' };
  }
  return null;
}
function parseRustImpl(code) {
  if (code.indexOf('impl') < 0) return null;
  const m = RUST_IMPL_RE.exec(code);
  if (!m) return null;
  let tail = m[1];
  const cut = tail.search(/[{;]|\bwhere\b/u);
  if (cut >= 0) tail = tail.slice(0, cut);
  for (let i = 0; i < 3; i++) tail = tail.replace(/<[^<>]*>/g, ' ');
  const fm = /\bfor\b/u.exec(tail);
  if (fm) tail = tail.slice(fm.index + 3);
  const ids = tail.match(/[\p{L}_][\p{L}\p{N}_]*/gu);
  if (!ids || !ids.length) return null;
  const name = ids[ids.length - 1];
  const idx = code.indexOf(name, m.index + m[0].indexOf('impl') + 4);
  return { impl: true, symbol: name, col: idx >= 0 ? idx : m.index };
}

function matchDef(lang, code, opts) {
  if (lang === 'gd') return matchGd(code);
  if (lang === 'py') return matchPy(code);
  if (lang === 'js') return matchJs(code, !!(opts && opts.allowFieldArrow));
  if (lang === 'rs') return matchRust(code);
  return null;
}

// ---------------------------------------------------------------------------
// Small helpers for call argument handling.

function splitArgs(code, openPos) {
  const n = code.length;
  const limit = Math.min(n, openPos + 260);
  const args = [];
  let depth = 0;
  let argStart = openPos + 1;
  for (let i = openPos; i < limit; i++) {
    const ch = code.charCodeAt(i);
    if (ch === 40 || ch === 91 || ch === 123) depth++;
    else if (ch === 41 || ch === 93 || ch === 125) {
      depth--;
      if (depth === 0) {
        args.push({ a: argStart, b: i });
        return args;
      }
    } else if (ch === 44 && depth === 1) {
      args.push({ a: argStart, b: i });
      argStart = i + 1;
      if (args.length >= 3) {
        args.push({ a: argStart, b: limit });
        return args;
      }
    }
  }
  if (openPos + 1 < n) args.push({ a: argStart, b: limit });
  return args;
}

function stringInRange(strings, a, b) {
  if (!strings || !strings.length) return null;
  for (const sp of strings) {
    if (sp.start >= a && sp.end <= b) return sp.value;
  }
  return null;
}

// True only when the whole argument is a single string literal (prefixes such
// as &"..." or ^"..." are masked to spaces, so only whitespace may surround it).
function argStringLiteral(code, strings, a, b) {
  if (!strings || !strings.length) return null;
  for (const sp of strings) {
    if (sp.start >= a && sp.end <= b) {
      const before = code.slice(a, sp.start).trim();
      const after = code.slice(sp.end, b).trim();
      if (before === '' && after === '') return sp.value;
      return null;
    }
  }
  return null;
}

const HANDLER_IDENT_RE = /^[\p{L}_$][\p{L}\p{N}_$]{0,119}$/u;
const EVENT_RE = /^[\p{L}_$][\p{L}\p{N}_$.:/-]{0,63}$/u;

function sanitizeHandlerName(value) {
  if (typeof value !== 'string') return null;
  const name = value.trim();
  if (!name || name.length > 120 || !HANDLER_IDENT_RE.test(name)) return null;
  if (GENERIC_RECEIVERS.has(name.toLowerCase())) return null;
  return name;
}

function cleanEventName(value) {
  if (typeof value !== 'string') return null;
  const name = value.trim();
  if (!name || name.length > 64 || !EVENT_RE.test(name)) return null;
  return name;
}

function prevIdent(code, endPos) {
  let j = endPos;
  while (j >= 0) {
    const c = code.charCodeAt(j);
    if (c === 32 || c === 9) j--;
    else break;
  }
  if (j < 0) return '';
  const end = j + 1;
  while (j >= 0 && isIdPartCode(code.charCodeAt(j))) j--;
  const start = j + 1;
  if (start >= end) return '';
  if (!isIdStartCode(code.charCodeAt(start))) return '';
  return code.slice(start, end);
}

function argHandlerName(code, strings, a, b) {
  if (a >= b || a >= code.length) return null;
  const seg = code.slice(a, Math.min(b, a + 220));
  const trimmed = seg.trim();
  const str = stringInRange(strings, a, b);
  if (str !== null) {
    // Covers Callable(self, "_on_x"), &"..." and plain string handler args.
    return sanitizeHandlerName(str);
  }
  if (!trimmed) return null;
  if (trimmed.includes('=>') || /\bfunction\b/u.test(trimmed) || /\blambda\b/u.test(trimmed)) return null;
  if (/^(?:move\s+)?\|/u.test(trimmed)) return null;
  let last = null;
  let i = 0;
  while (i < trimmed.length) {
    if (!isIdStartCode(trimmed.charCodeAt(i))) { i++; continue; }
    const s = i;
    i++;
    while (i < trimmed.length && isIdPartCode(trimmed.charCodeAt(i))) i++;
    last = trimmed.slice(s, i);
  }
  if (!last) return null;
  return sanitizeHandlerName(last);
}

// ---------------------------------------------------------------------------
// Snapshot construction.

function createDef(ctx, file, path, line, symbol, kind, ownerDefId, ownerName) {
  // Only callable/function-like sites are kind 'def'. Type declarations
  // (GDScript class_name/class, Python class, TS/JS class/interface/enum/type,
  // Rust struct/enum/trait/union/type) are tracked as owner scopes only.
  if (kind !== 'fn') return null;
  if (typeof symbol !== 'string' || symbol.length < 1 || symbol.length > 120) return null;
  if (ctx.defs.length >= LIMITS.maxDefs || file.defs.length >= LIMITS.maxDefsPerFile) return null;
  const subwords = splitCached(ctx, symbol);
  const def = {
    id: ctx.defs.length,
    path,
    line,
    symbol,
    low: symbol.toLowerCase(),
    subwords,
    kind,
    ownerName: ownerName || null,
    ownerDefId: ownerDefId === undefined ? null : ownerDefId,
    resetLike: kind === 'fn' && isResetLikeSymbol(symbol, subwords),
    ctx: new Map(),
    calls: new Set(),
    refs: new Set(),
    terms: null,
  };
  ctx.defs.push(def);
  file.defs.push(def);
  ctx.defLookup.set(path + '\n' + line + '\n' + symbol, def);
  return def;
}

function addCtx(ctx, def, word, weight) {
  if (!def || typeof word !== 'string') return;
  let w = word;
  if (w.length > 64) w = w.slice(0, 64);
  if (w.length < 2 || /^\d+$/.test(w) || STOPWORDS.has(w)) return;
  const prev = def.ctx.get(w);
  if (prev !== undefined) {
    if (weight > prev) def.ctx.set(w, weight);
    return;
  }
  if (def.ctx.size >= LIMITS.maxContextPerDef) return;
  if (ctx.contextLeft <= 0) return;
  ctx.contextLeft--;
  def.ctx.set(w, weight);
}

function addEventCtx(ctx, def, event, weight) {
  if (!def || !event) return;
  const low = event.toLowerCase();
  addCtx(ctx, def, low, weight);
  const words = splitIdentifier(event);
  if (words.length > 1) {
    for (const w of words) addCtx(ctx, def, w, weight * 0.85);
  } else if (words.length === 1 && words[0] !== low) {
    addCtx(ctx, def, words[0], weight * 0.85);
  }
}

function handleSubscriptionCall(ctx, file, line, code, strings, owner, dotPos, openPos, method) {
  if (ctx.subscriptions.length >= LIMITS.maxSubscriptions) return;
  const args = splitArgs(code, openPos);
  if (!args.length) return;
  let event = null;
  let handler = null;
  const s0 = argStringLiteral(code, strings, args[0].a, args[0].b);
  if (s0 !== null) {
    event = cleanEventName(s0);
    if (args.length >= 2) handler = argHandlerName(code, strings, args[1].a, args[1].b);
  } else if ((method === 'connect' || method === 'add_listener' || method === 'listen') && dotPos >= 0) {
    const recv = prevIdent(code, dotPos - 1);
    if (recv && !GENERIC_RECEIVERS.has(recv.toLowerCase())) {
      event = cleanEventName(recv);
      handler = argHandlerName(code, strings, args[0].a, args[0].b);
    }
  }
  if (!event && !handler) return;
  const connectorId = owner ? owner.id : null;
  ctx.subscriptions.push({ connectorId, path: file.path, event, handler, line });
  if (owner && event) addEventCtx(ctx, owner, event, 0.95);
}

function handleEmitCall(ctx, file, line, code, strings, owner, dotPos, openPos, method) {
  if (ctx.emits.length >= LIMITS.maxEmits) return;
  const args = splitArgs(code, openPos);
  if (!args.length) return;
  let event = null;
  const s0 = argStringLiteral(code, strings, args[0].a, args[0].b);
  if (s0 !== null) event = cleanEventName(s0);
  else if (method !== 'emit') {
    // e.g. dispatchEvent(new CustomEvent("evt")): accept an inner literal.
    const inner = stringInRange(strings, args[0].a, args[0].b);
    if (inner !== null) event = cleanEventName(inner);
  }
  if (!event && method === 'emit' && dotPos >= 0) {
    const recv = prevIdent(code, dotPos - 1);
    if (recv && !GENERIC_RECEIVERS.has(recv.toLowerCase())) event = cleanEventName(recv);
  }
  if (!event) return;
  const emitterId = owner ? owner.id : null;
  ctx.emits.push({ emitterId, path: file.path, event, line });
  if (owner) addEventCtx(ctx, owner, event, 0.95);
}

function scanCodeLine(ctx, file, line, code, strings, owner, declCol) {
  const n = code.length;
  let i = 0;
  while (i < n) {
    let c = code.charCodeAt(i);
    if (!isIdStartCode(c)) { i++; continue; }
    const start = i;
    i++;
    while (i < n && isIdPartCode(code.charCodeAt(i))) i++;
    const end = i;
    if (start === declCol) continue;
    if (end - start > 120) continue;
    const word = code.slice(start, end);
    const low = lowerAscii(word);
    if (KEYWORDS.has(low)) continue;
    let k = end;
    while (k < n) {
      const ch = code.charCodeAt(k);
      if (ch === 32 || ch === 9) k++;
      else break;
    }
    const isCall = k < n && code.charCodeAt(k) === 40;
    if (owner) {
      if (isCall) {
        if (owner.calls.size < LIMITS.maxCallsPerDef) owner.calls.add(word);
      } else if (owner.refs.size < LIMITS.maxRefsPerDef) {
        owner.refs.add(word);
      }
      if (owner.ctx.size < LIMITS.maxContextPerDef && ctx.contextLeft > 0) {
        addCtx(ctx, owner, low, 0.5);
        if (needsSplit(word)) {
          const parts = splitCached(ctx, word);
          if (parts.length > 1) {
            for (let pi = 0; pi < parts.length; pi++) {
              const sw = parts[pi];
              if (sw !== low) addCtx(ctx, owner, sw, 0.42);
            }
          }
        }
      }
    }
    if (isCall) {
      let p = start - 1;
      while (p >= 0) {
        const ch = code.charCodeAt(p);
        if (ch === 32 || ch === 9) p--;
        else break;
      }
      const prevCh = p >= 0 ? code[p] : '';
      if (prevCh === '.' && SUBSCRIBE_METHODS.has(word)) {
        handleSubscriptionCall(ctx, file, line, code, strings, owner, p, k, word);
      } else if (prevCh !== '.' && (word === 'connect' || word === 'subscribe' || word === 'add_listener' || word === 'listenTo')) {
        handleSubscriptionCall(ctx, file, line, code, strings, owner, -1, k, word);
      }
      if (EMIT_STRING_METHODS.has(word)) {
        handleEmitCall(ctx, file, line, code, strings, owner, p, k, word);
      }
    }
  }
}

function indentWidth(line) {
  let w = 0;
  for (let i = 0; i < line.length; i++) {
    const c = line.charCodeAt(i);
    if (c === 32) w++;
    else if (c === 9) w += 4;
    else break;
  }
  return w;
}

function updateBracketDepth(code, depth) {
  let d = depth;
  for (let i = 0; i < code.length; i++) {
    const c = code.charCodeAt(i);
    if (c === 40 || c === 91 || c === 123) { if (d < 64) d++; }
    else if (c === 41 || c === 93 || c === 125) { if (d > 0) d--; }
  }
  return d;
}

function buildPathTerms(path, ctx) {
  const out = [];
  const seen = new Set();
  const add = (word, wt) => {
    if (word.length < 2 || word.length > 64 || STOPWORDS.has(word) || /^\d+$/.test(word)) return;
    const prev = seen.has(word);
    if (prev) {
      // Keep the highest weight for duplicate path components.
      for (const t of out) if (t.w === word) { if (wt > t.wt) t.wt = wt; break; }
      return;
    }
    seen.add(word);
    out.push({ w: word, wt });
  };
  const segs = path.split('/');
  for (let i = 0; i < segs.length; i++) {
    const isFile = i === segs.length - 1;
    let stem = segs[i];
    if (isFile) {
      const dot = stem.lastIndexOf('.');
      if (dot > 0) stem = stem.slice(0, dot);
    }
    const low = lowerAscii(stem);
    add(low, isFile ? 1.0 : 0.72);
    const parts = splitCached(ctx, stem);
    if (parts.length > 1) {
      for (const part of parts) add(part, isFile ? 0.62 : 0.5);
    }
  }
  return out;
}

function analyzeIndented(lang, path, text, ctx, maxLines) {
  const file = { path, lang, defs: [], pathTerms: buildPathTerms(path, ctx) };
  const st = { triple: null };
  const stack = [];
  let bracketDepth = 0;
  let lineNo = 0;
  let lines = 0;
  let pos = 0;
  const len = text.length;
  while (lines < maxLines && pos < len) {
    let nl = text.indexOf('\n', pos);
    if (nl === -1) nl = len;
    let raw = text.slice(pos, nl);
    pos = nl + 1;
    lines++;
    lineNo++;
    if (raw.length > LIMITS.maxLineChars) raw = raw.slice(0, LIMITS.maxLineChars);
    const masked = maskLine(lang, raw, st);
    const code = masked ? masked.code : raw;
    const strings = masked ? masked.strings : EMPTY_STRINGS;
    if (code.trim() === '') continue;
    const indent = indentWidth(raw);
    const continuation = bracketDepth > 0;
    if (!continuation) {
      while (stack.length && stack[stack.length - 1].indent >= indent) stack.pop();
    }
    const enclosing = stack.length ? stack[stack.length - 1] : null;
    let created = null;
    let declCol = -1;
    if (!continuation && ctx.defs.length < LIMITS.maxDefs) {
      const dm = matchDef(lang, code);
      if (dm) {
        if (dm.kind === 'type') {
          // class_name / class declarations are type sites, never kind 'def'.
          // Keep the name as an owner scope so methods still get owner terms.
          const scopeIndent = dm.mtype === 'class_name' ? -1 : indent;
          stack.push({ name: dm.symbol, defId: null, def: null, indent: scopeIndent });
        } else {
          created = createDef(ctx, file, path, lineNo, dm.symbol, dm.kind,
            enclosing ? enclosing.defId : null, enclosing ? enclosing.name : null);
          if (created) {
            declCol = dm.col;
            stack.push({ name: dm.symbol, defId: created.id, def: created, indent });
          }
        }
      }
    }
    bracketDepth = updateBracketDepth(code, bracketDepth);
    if (ctx.graph) {
      const owner = created || (stack.length ? stack[stack.length - 1].def : null);
      scanCodeLine(ctx, file, lineNo, code, strings, owner, declCol);
    }
    if (created && ctx.defs.length >= LIMITS.maxDefs) { ctx.stop = true; break; }
  }
  ctx.totalLines += lines;
  return file;
}

function popScopes(scopes, depth) {
  while (scopes.length) {
    const top = scopes[scopes.length - 1];
    if (top.pending) {
      if (depth >= top.bodyDepth) { top.pending = false; break; }
      if (depth < top.bodyDepth - 1) { scopes.pop(); continue; }
      break;
    }
    if (depth < top.bodyDepth) { scopes.pop(); continue; }
    break;
  }
}

function activeOwner(scopes) {
  for (let i = scopes.length - 1; i >= 0; i--) {
    if (!scopes[i].pending) return scopes[i];
  }
  return null;
}

function analyzeBraced(lang, path, text, ctx, maxLines) {
  const file = { path, lang, defs: [], pathTerms: buildPathTerms(path, ctx) };
  const st = lang === 'js' ? { block: false, tpl: false } : { comment: 0, str: null, raw: 0 };
  const scopes = [];
  let depth = 0;
  let lineNo = 0;
  let lines = 0;
  let pos = 0;
  const len = text.length;
  while (lines < maxLines && pos < len) {
    let nl = text.indexOf('\n', pos);
    if (nl === -1) nl = len;
    let raw = text.slice(pos, nl);
    pos = nl + 1;
    lines++;
    lineNo++;
    if (raw.length > LIMITS.maxLineChars) raw = raw.slice(0, LIMITS.maxLineChars);
    const masked = maskLine(lang, raw, st);
    const code = masked ? masked.code : raw;
    const strings = masked ? masked.strings : EMPTY_STRINGS;
    if (code.trim() === '') continue;
    popScopes(scopes, depth);
    const enclosing = activeOwner(scopes);
    let info = null;
    if (ctx.defs.length < LIMITS.maxDefs) {
      const inClass = !!(enclosing && enclosing.scopeKind === 'class');
      info = matchDef(lang, code, { allowFieldArrow: inClass });
      if (!info && lang === 'rs') info = parseRustImpl(code);
    }
    let created = null;
    let declCol = -1;
    if (info) {
      declCol = info.col;
      if (!info.impl && info.kind !== 'type') {
        created = createDef(ctx, file, path, lineNo, info.symbol, info.kind,
          enclosing && enclosing.defId != null ? enclosing.defId : null,
          enclosing ? enclosing.name : null);
        if (!created) declCol = -1;
      }
    }
    const lineOwner = created || (enclosing ? enclosing.def : null);
    const bodyBracePos = info ? code.indexOf('{', Math.max(0, info.col)) : -1;
    let d = depth;
    let bodyBraceDepth = -1;
    for (let i = 0; i < code.length; i++) {
      const c = code.charCodeAt(i);
      if (c === 123) {
        d++;
        if (i === bodyBracePos) bodyBraceDepth = d;
      } else if (c === 125) {
        if (d > 0) d--;
      }
    }
    if (info) {
      const trimmedEnd = code.trimEnd();
      const semi = trimmedEnd.endsWith(';');
      if (info.impl) {
        if (bodyBracePos !== -1 && bodyBraceDepth !== -1) {
          scopes.push({ name: info.symbol, defId: null, def: null, bodyDepth: bodyBraceDepth, pending: false, scopeKind: 'impl' });
        } else if (!semi) {
          scopes.push({ name: info.symbol, defId: null, def: null, bodyDepth: depth + 1, pending: true, scopeKind: 'impl' });
        }
      } else if (info.kind === 'type') {
        const mt = info.mtype;
        const sk = lang === 'js' && mt === 'class' ? 'class' : 'type';
        if (bodyBracePos !== -1 && bodyBraceDepth !== -1) {
          scopes.push({ name: info.symbol, defId: null, def: null, bodyDepth: bodyBraceDepth, pending: false, scopeKind: sk });
        } else if (mt === 'class' && bodyBracePos === -1 && !semi) {
          scopes.push({ name: info.symbol, defId: null, def: null, bodyDepth: depth + 1, pending: true, scopeKind: sk });
        }
      } else if (created) {
        const mt = info.mtype;
        if (bodyBracePos !== -1 && bodyBraceDepth !== -1) {
          scopes.push({ name: info.symbol, defId: created.id, def: created, bodyDepth: bodyBraceDepth, pending: false, scopeKind: 'fn' });
        } else if ((mt === 'func' || mt === 'class') && bodyBracePos === -1 && !semi && !(lang === 'js' && mt !== 'func')) {
          // Pending body: signature spans multiple lines before its opening brace.
          scopes.push({ name: info.symbol, defId: created.id, def: created, bodyDepth: depth + 1, pending: true, scopeKind: 'fn' });
        }
      }
    }
    depth = d;
    if (ctx.graph) {
      scanCodeLine(ctx, file, lineNo, code, strings, lineOwner, declCol);
    }
    if (created && ctx.defs.length >= LIMITS.maxDefs) { ctx.stop = true; break; }
  }
  ctx.totalLines += lines;
  return file;
}

function analyzeFile(lang, path, text, ctx, maxLines) {
  if (lang === 'gd' || lang === 'py') return analyzeIndented(lang, path, text, ctx, maxLines);
  return analyzeBraced(lang, path, text, ctx, maxLines);
}

// ---------------------------------------------------------------------------
// Graph + term finalization.

function buildDefTerms(def, ctx, pathTerms) {
  const terms = [];
  const symLow = def.low;
  if (symLow.length >= 2 && symLow.length <= 64) terms.push({ w: symLow, wt: 3.0 });
  const sub = def.subwords;
  for (let i = 0; i < sub.length; i++) {
    const sw = sub[i];
    if (sw !== symLow && sw.length >= 2 && sw.length <= 64 && !STOPWORDS.has(sw)) {
      terms.push({ w: sw, wt: 2.3 });
    }
  }
  if (def.ownerName) {
    const ow = lowerAscii(def.ownerName);
    if (ow.length >= 2 && ow.length <= 64 && !STOPWORDS.has(ow)) terms.push({ w: ow, wt: 0.8 });
    const osw = splitCached(ctx, def.ownerName);
    if (osw.length > 1) {
      for (let i = 0; i < osw.length; i++) {
        const s = osw[i];
        if (s.length >= 2 && s.length <= 64 && !STOPWORDS.has(s)) terms.push({ w: s, wt: 0.68 });
      }
    }
  }
  for (let i = 0; i < pathTerms.length; i++) terms.push(pathTerms[i]);
  for (const [w, wt] of def.ctx) terms.push({ w, wt });
  return terms;
}

function finalizeGraph(ctx, files) {
  const defs = ctx.defs;
  const adj = new Array(defs.length).fill(null);

  // Index names globally and by (name, path). Same-file resolution is then
  // O(1), avoiding an O(defs x common-name occurrences) scan on large snapshots.
  const byName = new Map();
  const byNamePath = new Map();
  for (const def of defs) {
    let list = byName.get(def.symbol);
    if (!list) { list = []; byName.set(def.symbol, list); }
    list.push(def.id);
    let perPath = byNamePath.get(def.symbol);
    if (!perPath) { perPath = new Map(); byNamePath.set(def.symbol, perPath); }
    let ids = perPath.get(def.path);
    if (!ids) { ids = []; perPath.set(def.path, ids); }
    ids.push(def.id);
  }
  const globalResolved = new Map();
  const cmpId = (a, b) => cmpStr(defs[a].path, defs[b].path) || defs[a].line - defs[b].line || cmpStr(defs[a].symbol, defs[b].symbol);
  const resolve = (name, fromPath) => {
    const perPath = byNamePath.get(name);
    if (!perPath) return null;
    const same = perPath.get(fromPath);
    if (same) {
      if (same.res === undefined) {
        same.res = { ids: same.length > 4 ? same.slice(0, 4) : same, amb: 1 / Math.sqrt(same.length) };
      }
      return same.res;
    }
    let res = globalResolved.get(name);
    if (res === undefined) {
      const list = byName.get(name);
      const sorted = list.slice().sort(cmpId);
      res = { ids: sorted.length > 8 ? sorted.slice(0, 8) : sorted, amb: 1 / Math.sqrt(sorted.length) };
      globalResolved.set(name, res);
    }
    return res;
  };

  let rawBudget = LIMITS.maxRawEdges;
  const addEdge = (from, to, w) => {
    if (from === to || from < 0 || to < 0 || !(w > 0)) return;
    if (rawBudget <= 0) return;
    let list = adj[from];
    if (list === null) { list = []; adj[from] = list; }
    else if (list.length >= LIMITS.maxEdgesPerDef * 2) return;
    rawBudget--;
    list.push({ to, w });
  };

  for (const def of defs) {
    if (def.calls.size) {
      for (const name of def.calls) {
        const res = resolve(name, def.path);
        if (!res) continue;
        for (const tid of res.ids) {
          addEdge(def.id, tid, 1.0 * res.amb);
          addEdge(tid, def.id, 0.65 * res.amb); // caller backlink from a seeded callee
        }
      }
    }
    if (def.refs.size) {
      for (const name of def.refs) {
        const res = resolve(name, def.path);
        if (!res) continue;
        for (const tid of res.ids) {
          addEdge(def.id, tid, 0.42 * res.amb);
          addEdge(tid, def.id, 0.28 * res.amb);
        }
      }
    }
  }

  const events = new Map();
  const getGroup = (event) => {
    let g = events.get(event);
    if (g) return g;
    if (events.size >= LIMITS.maxEvents) return null;
    g = { emitters: new Set(), handlers: new Set() };
    events.set(event, g);
    return g;
  };

  for (const sub of ctx.subscriptions) {
    const connector = sub.connectorId != null ? defs[sub.connectorId] : null;
    if (connector && sub.event) addEventCtx(ctx, connector, sub.event, 0.95);
    if (!sub.handler) continue;
    const res = resolve(sub.handler, sub.path);
    if (!res) continue;
    for (const hid of res.ids) {
      const hdef = defs[hid];
      if (sub.event) addEventCtx(ctx, hdef, sub.event, 0.95);
      if (connector && hid !== connector.id) {
        addEdge(connector.id, hid, 0.85 * res.amb);
        addEdge(hid, connector.id, 0.6 * res.amb);
      }
      if (sub.event) {
        const g = getGroup(sub.event);
        if (g && g.handlers.size < 24) g.handlers.add(hid);
      }
    }
  }

  for (const em of ctx.emits) {
    if (em.emitterId == null) continue;
    const edef = defs[em.emitterId];
    addEventCtx(ctx, edef, em.event, 0.95);
    const g = getGroup(em.event);
    if (g && g.emitters.size < 24) g.emitters.add(em.emitterId);
  }

  const eventNames = [...events.keys()].sort(cmpStr);
  for (const evName of eventNames) {
    const g = events.get(evName);
    const emitters = [...g.emitters].sort(cmpId).slice(0, 12);
    const handlers = [...g.handlers].sort(cmpId).slice(0, 12);
    for (const eid of emitters) {
      const limH = Math.min(handlers.length, 8);
      for (let hi = 0; hi < limH; hi++) {
        const hid = handlers[hi];
        if (eid === hid) continue;
        addEdge(eid, hid, 0.8);
        addEdge(hid, eid, 0.58);
      }
    }
    for (let i = 0; i < handlers.length; i++) {
      const limJ = Math.min(handlers.length, i + 5);
      for (let j = i + 1; j < limJ; j++) {
        addEdge(handlers[i], handlers[j], 0.3);
        addEdge(handlers[j], handlers[i], 0.3);
      }
    }
  }

  for (const file of files) {
    const fdefs = file.defs;
    for (const def of fdefs) {
      let ownerId = def.ownerDefId;
      if (ownerId == null && def.ownerName) {
        let best = null;
        for (const cand of fdefs) {
          if (cand.id === def.id || cand.kind !== 'type' || cand.symbol !== def.ownerName) continue;
          if (cand.line <= def.line) {
            if (!best || cand.line > best.line) best = cand;
          } else if (!best) {
            best = cand;
          }
        }
        if (best) ownerId = best.id;
      }
      if (ownerId != null && ownerId !== def.id) {
        addEdge(ownerId, def.id, 0.42);
        addEdge(def.id, ownerId, 0.5);
      }
    }
    for (let i = 0; i + 1 < fdefs.length; i++) {
      const a = fdefs[i];
      const b = fdefs[i + 1];
      if (b.line - a.line <= 250) {
        addEdge(a.id, b.id, 0.18);
        addEdge(b.id, a.id, 0.18);
      }
    }
  }

  for (let i = 0; i < defs.length; i++) {
    const raw = adj[i];
    if (raw === null || !raw.length) { adj[i] = EMPTY_ADJ; continue; }
    raw.sort((a, b) => a.to - b.to);
    const merged = [];
    for (const e of raw) {
      const last = merged.length ? merged[merged.length - 1] : null;
      if (last && last.to === e.to) {
        if (e.w > last.w) last.w = e.w;
      } else {
        merged.push(e);
      }
    }
    if (merged.length > LIMITS.maxEdgesPerDef) {
      merged.sort((a, b) => b.w - a.w || a.to - b.to);
      merged.length = LIMITS.maxEdgesPerDef;
    }
    adj[i] = merged;
  }

  for (const file of files) {
    const pt = file.pathTerms;
    for (const def of file.defs) def.terms = buildDefTerms(def, ctx, pt);
  }
  return adj;
}

const EMPTY_ADJ = Object.freeze([]);

export function buildSnapshot(sources, options) {
  const graph = !!(options && options.graph);
  const ctx = {
    graph,
    defs: [],
    defLookup: new Map(),
    subscriptions: [],
    emits: [],
    totalLines: 0,
    contextLeft: LIMITS.maxContextTermsTotal,
    splitCache: new Map(),
    stop: false,
  };
  const files = [];
  const fileByPath = new Map();
  if (!Array.isArray(sources)) {
    return { files, fileByPath, defs: ctx.defs, defLookup: ctx.defLookup, adj: [], partial: true };
  }
  let totalBytes = 0;
  const sourceLimit = Math.min(sources.length, LIMITS.maxSourceEntries);
  for (let si = 0; si < sourceLimit; si++) {
    if (files.length >= LIMITS.maxFiles || ctx.stop) break;
    const entry = sources[si];
    let path;
    let text;
    if (Array.isArray(entry)) {
      path = entry[0];
      text = entry[1];
    } else if (entry && typeof entry === 'object' && typeof entry.path === 'string' && typeof entry.text === 'string') {
      path = entry.path;
      text = entry.text;
    } else {
      continue;
    }
    if (typeof path !== 'string' || typeof text !== 'string') continue;
    if (!isSafePath(path) || fileByPath.has(path)) continue;
    const lang = langOf(path);
    if (!lang) continue;
    if (text.length > LIMITS.maxTotalBytes) continue;
    let norm = text;
    if (norm.charCodeAt(0) === 0xFEFF) norm = norm.slice(1);
    if (norm.indexOf('\r') >= 0) norm = norm.replace(/\r\n?/g, '\n');
    const bytes = Buffer.byteLength(norm, 'utf8');
    if (totalBytes + bytes > LIMITS.maxTotalBytes) break;
    if (ctx.totalLines >= LIMITS.maxTotalLines) break;
    totalBytes += bytes;
    const allowed = Math.min(LIMITS.maxLinesPerFile, LIMITS.maxTotalLines - ctx.totalLines);
    if (allowed <= 0) break;
    const file = analyzeFile(lang, path, norm, ctx, allowed);
    // Keep file identity stable even when defs cap truncated analysis.
    files.push(file);
    fileByPath.set(path, file);
  }
  const adj = graph ? finalizeGraph(ctx, files) : [];
  if (!graph) {
    // sanitizeSeeds only needs definitions; skip graph/term construction.
    return { files, fileByPath, defs: ctx.defs, defLookup: ctx.defLookup, adj, partial: ctx.stop };
  }
  return { files, fileByPath, defs: ctx.defs, defLookup: ctx.defLookup, adj, partial: ctx.stop };
}
