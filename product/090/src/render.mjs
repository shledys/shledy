// W3 — pure terminal rendering helpers for the Shledy 0.9 Alpha shell.
// Every function is pure: no process access, no I/O, no timers.
// Output lines are joined with '\n' (no trailing newline) and every line obeys
// visibleWidth(line) <= width. When color !== true, no ANSI escape sequences are emitted.

const ELLIPSIS = '\u2026';

function reset() { return '\x1b[0m'; }
function bold(s) { return '\x1b[1m' + s + reset(); }
function dim(s) { return '\x1b[2m' + s + reset(); }
function red(s) { return '\x1b[31m' + s + reset(); }
function green(s) { return '\x1b[32m' + s + reset(); }
function yellow(s) { return '\x1b[33m' + s + reset(); }
function magenta(s) { return '\x1b[35m' + s + reset(); }
function cyan(s) { return '\x1b[36m' + s + reset(); }

function toText(v) {
  if (v === null || v === undefined) return '';
  return typeof v === 'string' ? v : String(v);
}

function normWidth(width, fallback = 80) {
  const n = Number(width);
  if (!Number.isFinite(n)) return fallback;
  const w = Math.floor(n);
  return w < 1 ? 1 : w;
}

// Strip ANSI/VT escape sequences with a small state machine (more robust than a
// regex for OSC/CSI/2-byte escapes). Pure.
export function stripAnsi(input) {
  const s = toText(input);
  if (s.indexOf('\x1b') === -1 && s.indexOf('\x9b') === -1 && s.indexOf('\x9d') === -1) return s;
  let out = '';
  let i = 0;
  const n = s.length;
  while (i < n) {
    const ch = s[i];
    if (ch === '\x1b') {
      const next = i + 1 < n ? s[i + 1] : '';
      if (next === '[') {
        // CSI: ESC [ params/intermediates (0x30-0x3f, 0x20-0x2f) final (0x40-0x7e)
        let j = i + 2;
        while (j < n && s.charCodeAt(j) >= 0x20 && s.charCodeAt(j) <= 0x3f) j++;
        if (j < n && s.charCodeAt(j) >= 0x40 && s.charCodeAt(j) <= 0x7e) j++;
        i = j;
        continue;
      }
      if (next === ']' || next === 'P' || next === 'X' || next === '^' || next === '_') {
        // OSC/DCS/SOS/PM/APC: consume until BEL or ST (ESC \), or C1 ST
        let j = i + 2;
        while (j < n) {
          const c = s.charCodeAt(j);
          if (c === 0x07) { j++; break; }
          if (c === 0x1b && j + 1 < n && s[j + 1] === '\\') { j += 2; break; }
          j++;
        }
        i = j;
        continue;
      }
      if (next === '' ) { i += 1; continue; }
      // Other 2-byte ESC sequence (e.g. ESC c, ESC 7, ESC ( B charset)
      if (next === '(' || next === ')' || next === '*' || next === '+' || next === '-' || next === '.' || next === '/' || next === '#' || next === '%') {
        i += 3;
        continue;
      }
      i += 2;
      continue;
    }
    if (ch === '\x9b') {
      // 8-bit CSI
      let j = i + 1;
      while (j < n && s.charCodeAt(j) >= 0x20 && s.charCodeAt(j) <= 0x3f) j++;
      if (j < n && s.charCodeAt(j) >= 0x40 && s.charCodeAt(j) <= 0x7e) j++;
      i = j;
      continue;
    }
    if (ch === '\x9d') {
      let j = i + 1;
      while (j < n) {
        const c = s.charCodeAt(j);
        if (c === 0x07) { j++; break; }
        if (c === 0x9c) { j++; break; }
        if (c === 0x1b && j + 1 < n && s[j + 1] === '\\') { j += 2; break; }
        j++;
      }
      i = j;
      continue;
    }
    out += ch;
    i++;
  }
  return out;
}

function isZeroWidth(cp) {
  return (
    (cp >= 0x0300 && cp <= 0x036f) ||
    (cp >= 0x1ab0 && cp <= 0x1aff) ||
    (cp >= 0x1dc0 && cp <= 0x1dff) ||
    (cp >= 0x200b && cp <= 0x200f) ||
    (cp >= 0x202a && cp <= 0x202e) ||
    (cp >= 0x2060 && cp <= 0x206f) ||
    (cp >= 0x20d0 && cp <= 0x20ff) ||
    (cp >= 0xfe00 && cp <= 0xfe0f) ||
    (cp >= 0xfe20 && cp <= 0xfe2f) ||
    cp === 0x200d ||
    cp === 0xfeff
  );
}

function isWide(cp) {
  return (
    (cp >= 0x1100 && cp <= 0x115f) ||
    (cp >= 0x2e80 && cp <= 0xa4cf) ||
    (cp >= 0xac00 && cp <= 0xd7a3) ||
    (cp >= 0xf900 && cp <= 0xfaff) ||
    (cp >= 0xfe30 && cp <= 0xfe4f) ||
    (cp >= 0xff00 && cp <= 0xff60) ||
    (cp >= 0xffe0 && cp <= 0xffe6) ||
    (cp >= 0x1f300 && cp <= 0x1faff) ||
    (cp >= 0x20000 && cp <= 0x3fffd)
  );
}

function cpCells(cp) {
  if (cp < 0x20 || cp === 0x7f) return 0;
  if (isZeroWidth(cp)) return 0;
  if (isWide(cp)) return 2;
  return 1;
}

// Visible cell width of a string after ANSI stripping. ANSI sequences cost 0 cells.
export function visibleWidth(input) {
  const s = toText(input);
  let cells = 0;
  let i = 0;
  const n = s.length;
  while (i < n) {
    const code = s.charCodeAt(i);
    if (code === 0x1b || code === 0x9b || code === 0x9d) {
      // Skip this escape sequence exactly as stripAnsi would.
      const skipped = skipEscape(s, i);
      i = skipped > i ? skipped : i + 1;
      continue;
    }
    let cp = code;
    let step = 1;
    if (code >= 0xd800 && code <= 0xdbff && i + 1 < n) {
      const low = s.charCodeAt(i + 1);
      if (low >= 0xdc00 && low <= 0xdfff) {
        cp = (code - 0xd800) * 0x400 + (low - 0xdc00) + 0x10000;
        step = 2;
      }
    }
    cells += cpCells(cp);
    i += step;
  }
  return cells;
}

// Return the index just past the escape sequence starting at i (ESC, 8-bit CSI, or 8-bit OSC).
function skipEscape(s, i) {
  const n = s.length;
  const code = s.charCodeAt(i);
  if (code === 0x9b) {
    let j = i + 1;
    while (j < n && s.charCodeAt(j) >= 0x20 && s.charCodeAt(j) <= 0x3f) j++;
    if (j < n && s.charCodeAt(j) >= 0x40 && s.charCodeAt(j) <= 0x7e) j++;
    return j;
  }
  if (code === 0x9d) {
    let j = i + 1;
    while (j < n) {
      const c = s.charCodeAt(j);
      if (c === 0x07 || c === 0x9c) { j++; break; }
      if (c === 0x1b && j + 1 < n && s[j + 1] === '\\') { j += 2; break; }
      j++;
    }
    return j;
  }
  // ESC
  if (i + 1 >= n) return i + 1;
  const next = s[i + 1];
  if (next === '[') {
    let j = i + 2;
    while (j < n && s.charCodeAt(j) >= 0x20 && s.charCodeAt(j) <= 0x3f) j++;
    if (j < n && s.charCodeAt(j) >= 0x40 && s.charCodeAt(j) <= 0x7e) j++;
    return j;
  }
  if (next === ']' || next === 'P' || next === 'X' || next === '^' || next === '_') {
    let j = i + 2;
    while (j < n) {
      const c = s.charCodeAt(j);
      if (c === 0x07) { j++; break; }
      if (c === 0x1b && j + 1 < n && s[j + 1] === '\\') { j += 2; break; }
      j++;
    }
    return j;
  }
  if ('()*+-./#%'.includes(next)) return Math.min(n, i + 3);
  return i + 2;
}

// Normalize EOLs, strip ANSI + C0 controls except \n and \t. Keeps tabs (layout
// functions expand them where needed) and Unicode text (Cyrillic, CJK, emoji).
export function sanitizeText(input) {
  let s = toText(input);
  s = s.replace(/\r\n?/g, '\n');
  s = stripAnsi(s);
  let out = '';
  for (const ch of s) {
    const cp = ch.codePointAt(0);
    if (ch === '\n' || ch === '\t') { out += ch; continue; }
    if (cp < 0x20 || cp === 0x7f) continue; // C0 controls, ESC, DEL
    if (cp >= 0x80 && cp <= 0x9f) continue; // C1 controls (incl. 8-bit CSI)
    out += ch;
  }
  return out;
}

// Expand tabs to two spaces for display/wrapping (sanitizeText keeps them).
function expandTabs(text) {
  return toText(text).replace(/\t/g, '  ');
}

// Plain-text truncation to <= width cells, with '…' suffix when cut.
export function truncate(text, width) {
  const w = normWidth(width, 1);
  // Flatten newlines/tabs to spaces but keep the line's own spacing (diff/code indentation).
  const s = expandTabs(sanitizeText(text)).replace(/\n/g, ' ');
  const chars = [...s];
  let total = 0;
  for (const ch of chars) total += cpCells(ch.codePointAt(0));
  if (total <= w) return s;
  if (w === 1) return ELLIPSIS;
  const limit = w - 1;
  let out = '';
  let used = 0;
  for (const ch of chars) {
    const cw = cpCells(ch.codePointAt(0));
    if (used + cw > limit) break;
    out += ch;
    used += cw;
  }
  return out + ELLIPSIS;
}

// Cut plain text to <= width cells without adding an ellipsis (width 0 -> '').
function cutCells(text, width) {
  const n = Number(width);
  const w = Number.isFinite(n) ? Math.max(0, Math.floor(n)) : 0;
  let out = '';
  let used = 0;
  for (const ch of text) {
    const cw = cpCells(ch.codePointAt(0));
    if (used + cw > w) break;
    out += ch;
    used += cw;
  }
  return { text: out, cells: used };
}

function cellsOfText(s) {
  let w = 0;
  for (const ch of s) w += cpCells(ch.codePointAt(0));
  return w;
}

// Break a single long token into chunks of <= avail cells (wide chars never split).
// A single glyph wider than the whole line (e.g. CJK at width 1) cannot be shown
// without breaking the width invariant, so it is omitted.
function hardBreak(token, avail) {
  const out = [];
  let cur = '';
  let used = 0;
  for (const ch of token) {
    const cw = cpCells(ch.codePointAt(0));
    if (cw > avail) continue;
    if (used + cw > avail) {
      if (cur.length > 0) out.push(cur);
      cur = '';
      used = 0;
    }
    cur += ch;
    used += cw;
  }
  if (cur.length > 0) out.push(cur);
  return out;
}

// Word-wrap text to width cells (including indent). Preserves paragraphs and
// explicit empty lines (empty lines stay ''), hard-breaks long tokens, expands
// tabs, handles wide/zero-width chars. Every returned line is <= width cells.
export function wrapText(input, width, { indent = '' } = {}) {
  const w = normWidth(width, 80);
  const indRaw = expandTabs(sanitizeText(indent)).replace(/\n/g, ' ');
  // The indent must leave room for at least 1 cell of content.
  const ind = cellsOfText(indRaw) > w - 1 ? cutCells(indRaw, Math.max(0, w - 1)).text : indRaw;
  const indW = cellsOfText(ind);
  const avail = Math.max(1, w - indW);
  const rawLines = expandTabs(sanitizeText(input)).split('\n');
  const lines = [];
  for (const raw of rawLines) {
    const words = raw.split(/\s+/).filter((x) => x.length > 0);
    if (words.length === 0) { lines.push(''); continue; }
    let cur = '';
    let curW = 0;
    let fresh = true; // no word on the current output line yet
    const flush = () => { if (cur.length > 0) { lines.push(ind + cur); cur = ''; curW = 0; fresh = true; } };
    for (const word of words) {
      const ww = cellsOfText(word);
      if (!fresh) {
        if (curW + 1 + ww <= avail) { cur += ' ' + word; curW += 1 + ww; continue; }
        flush();
      }
      // fresh line
      if (ww <= avail) { cur = word; curW = ww; fresh = false; continue; }
      // Long token: hard-break by display cells; only the last piece stays open
      // so following words may share its line if they fit.
      const pieces = hardBreak(word, avail);
      for (let i = 0; i < pieces.length; i++) {
        if (i === pieces.length - 1) { cur = pieces[i]; curW = cellsOfText(pieces[i]); fresh = false; }
        else lines.push(ind + pieces[i]);
      }
    }
    flush();
  }
  return lines;
}

// ---- Box ----

export function renderBox({ title = '', lines = [], color = false, width = 80 } = {}) {
  const w = normWidth(width, 80);
  const plain = color !== true;
  const titleText = expandTabs(sanitizeText(toText(title))).replace(/\n/g, ' ').trim();
  const src = Array.isArray(lines) ? lines : [lines];
  // Each item may itself contain newlines; empty lines are kept as blank rows.
  const rawLines = [];
  for (const item of src) {
    for (const ln of sanitizeText(toText(item)).split('\n')) rawLines.push(ln);
  }
  if (w < 30) {
    // Plain fallback: header line + wrapped content, no box drawing.
    const out = [];
    if (titleText) for (const t of wrapText(titleText, w)) out.push(plain ? t : bold(cyan(t)));
    for (const ln of rawLines) for (const wrapped of wrapText(ln, w)) out.push(wrapped);
    return joinLines(out);
  }
  const inner = Math.max(1, w - 4);
  const rows = [];
  for (const ln of rawLines) {
    if (ln === '') { rows.push(''); continue; }
    for (const wrapped of wrapText(ln, inner)) rows.push(wrapped);
  }
  const titleCells = titleText ? cellsOfText(titleText) + 2 : 0; // " title "
  const titleFits = Boolean(titleText) && titleCells <= w - 3;
  let top;
  if (titleFits) {
    const fill = Math.max(0, w - 3 - titleCells);
    const body = ' ' + titleText + ' ';
    top = '\u256d\u2500' + body + '\u2500'.repeat(fill) + '\u256e';
  } else {
    top = '\u256d' + '\u2500'.repeat(w - 2) + '\u256e';
  }
  const out = [];
  out.push(plain ? top : cyan(top));
  if (titleText && !titleFits) {
    // Title doesn't fit in the border: print it as the first content row.
    for (const t of wrapText(titleText, inner)) out.push('\u2502 ' + padVisible(t, inner) + ' \u2502');
  }
  for (const r of rows) {
    const padded = padVisible(r, inner);
    out.push('\u2502 ' + padded + ' \u2502');
  }
  const bottom = '\u2570' + '\u2500'.repeat(w - 2) + '\u256f';
  out.push(plain ? bottom : cyan(bottom));
  return out.join('\n');
}

function padVisible(s, cells) {
  const cur = cellsOfText(s);
  if (cur >= cells) return cur === cells ? s : cutCells(s, cells).text;
  return s + ' '.repeat(cells - cur);
}

// ---- Table ----

export function renderTable({ headers = [], rows = [], color = false, width = 80 } = {}) {
  const w = normWidth(width, 80);
  const plain = color !== true;
  const head = (Array.isArray(headers) ? headers : [headers]).map((h) => sanitizeText(toText(h)).replace(/\s+/g, ' ').trim());
  const body = (Array.isArray(rows) ? rows : []).map((row) => (Array.isArray(row) ? row : [row]).map((c) => sanitizeText(toText(c)).replace(/\s+/g, ' ').trim()));
  const cols = Math.max(head.length, ...body.map((r) => r.length), 0);
  const normHead = [];
  for (let c = 0; c < cols; c++) normHead.push((head[c] ?? '').replace(/\s+/g, ' ').trim());
  const normRows = body.map((r) => {
    const o = [];
    for (let c = 0; c < cols; c++) o.push(r[c] ?? '');
    return o;
  });
  if (cols === 0) return '';
  const natural = [];
  for (let c = 0; c < cols; c++) {
    let m = cellsOfText(normHead[c]);
    for (const r of normRows) m = Math.max(m, cellsOfText(r[c]));
    natural.push(m);
  }
  const sepW = 2; // two spaces between columns
  const total = natural.reduce((a, b) => a + b, 0) + sepW * (cols - 1);
  if (total <= w) {
    const out = [];
    if (normHead.some((h) => h.length > 0)) {
      const cells = normHead.map((h, i) => padVisible(h, natural[i]));
      const line = cells.join('  ').replace(/\s+$/, '');
      out.push(plain ? line : bold(line));
    }
    for (const r of normRows) {
      const cells = r.map((cell, i) => padVisible(cell, natural[i]));
      out.push(cells.join('  ').replace(/\s+$/, ''));
    }
    return out.join('\n');
  }
  // Stacked 'header: value' blocks, one blank line between rows.
  const out = [];
  for (let ri = 0; ri < normRows.length; ri++) {
    const r = normRows[ri];
    if (ri > 0) out.push('');
    for (let c = 0; c < cols; c++) {
      const label = normHead[c] || ('field ' + (c + 1));
      const val = r[c];
      const prefix = label + ': ';
      const pW = cellsOfText(prefix);
      const valWidth = Math.max(1, w - pW);
      if (pW >= w || val === '') {
        if (pW >= w) {
          for (const pl of wrapText(label + ':', w)) out.push(plain ? pl : bold(pl));
          if (val !== '') {
            for (const vl of wrapText(val, Math.max(1, w - 2), { indent: '  ' })) out.push(vl);
          }
        } else if (val === '') {
          const l = label + ':';
          out.push(plain ? l : bold(l));
        } else {
          const l = prefix + val;
          out.push(plain ? l : bold(label + ': ') + val);
        }
        continue;
      }
      const wrapped = wrapText(val, valWidth);
      const first = wrapped[0] ?? '';
      const firstLine = prefix + first;
      out.push(plain ? firstLine : bold(label + ':') + ' ' + first);
      for (let i = 1; i < wrapped.length; i++) {
        const cont = wrapped[i];
        if (cont === '') { out.push(''); continue; }
        // Indent continuation under the value column when it fits.
        const ind = ' '.repeat(Math.min(pW, Math.max(0, w - 1)));
        const line = ind + truncate(cont, Math.max(1, w - cellsOfText(ind)));
        out.push(line);
      }
    }
  }
  return joinLines(out);
}

// ---- Diff ----

function trimTrailingEmpty(arr) {
  let end = arr.length;
  while (end > 0 && arr[end - 1] === '') end--;
  return arr.slice(0, end);
}

// Join lines without leaving a trailing empty line (renderers never end in '\n').
function joinLines(lines) {
  return trimTrailingEmpty(lines).join('\n');
}

export function renderDiff(diff, { color = false, width = 80, maxLines = 120, full = false } = {}) {
  const w = normWidth(width, 80);
  const plain = color !== true;
  const cleanDiff = sanitizeText(toText(diff));
  if (cleanDiff.trim() === '') return '';
  let lines = cleanDiff.split('\n');
  lines = trimTrailingEmpty(lines);
  if (lines.length === 0) return '';
  let max = Number.isFinite(Number(maxLines)) ? Math.floor(Number(maxLines)) : 120;
  if (max < 1) max = 120;
  let more = 0;
  if (!full && lines.length > max) {
    more = lines.length - max;
    lines = lines.slice(0, max);
  }
  const out = [];
  for (const ln of lines) {
    const clipped = truncate(ln, w);
    if (plain) { out.push(clipped); continue; }
    if (ln.startsWith('diff --git')) out.push(cyan(bold(clipped)));
    else if (ln.startsWith('@@')) out.push(magenta(clipped));
    else if (ln.startsWith('+++')) out.push(green(clipped));
    else if (ln.startsWith('---')) out.push(red(clipped));
    else if (ln.startsWith('+')) out.push(green(clipped));
    else if (ln.startsWith('-')) out.push(red(clipped));
    else out.push(clipped);
  }
  if (more > 0) {
    const note = truncate(ELLIPSIS + ' ' + more + (more === 1 ? ' more line' : ' more lines') + ' (use diff --full)', w);
    out.push(plain ? note : dim(note));
  }
  return out.join('\n');
}

// ---- Usage ----

function fmtNum(v) {
  return typeof v === 'number' && Number.isFinite(v) ? String(v) : null;
}

// Identical formula to usage.mjs creditsFor(ledger): only when uncached, cached
// and output are finite non-negative numbers. (20*uncached + cached + 100*output) / 400000
function nonNegativeOrNull(v) {
  return typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : null;
}

export function creditsOf(ledger) {
  if (!ledger || typeof ledger !== 'object') return null;
  const uncached = nonNegativeOrNull(ledger.uncached);
  const cached = nonNegativeOrNull(ledger.cached);
  const output = nonNegativeOrNull(ledger.output);
  if (uncached === null || cached === null || output === null) return null;
  return (20 * uncached + cached + 100 * output) / 400000;
}

export function formatUsage(ledger, { provider = 'chatgpt' } = {}) {
  const L = ledger && typeof ledger === 'object' ? ledger : {};
  const posts = fmtNum(L.physicalPosts);
  const input = fmtNum(L.input);
  const cached = fmtNum(L.cached);
  const uncached = fmtNum(L.uncached);
  const output = fmtNum(L.output);
  const reasoning = fmtNum(L.reasoning);
  const parts = [];
  parts.push('POST ' + (posts === null ? 'unknown' : posts));
  if (input === null) {
    parts.push('input unknown (cached unknown, new unknown)');
  } else {
    parts.push('input ' + input + ' (cached ' + (cached === null ? 'unknown' : cached) + ', new ' + (uncached === null ? 'unknown' : uncached) + ')');
  }
  if (output === null) {
    parts.push('output unknown (reasoning unknown)');
  } else {
    parts.push('output ' + output + ' (reasoning ' + (reasoning === null ? 'unknown' : reasoning) + ')');
  }
  if (provider === 'opencode-go') {
    parts.push('credits n/a (not converted)');
  } else if (provider === 'chatgpt') {
    const credits = creditsOf(L);
    parts.push('credits ' + (credits === null ? 'unknown' : credits.toFixed(6)));
  } else {
    parts.push('credits unknown');
  }
  return parts.join(' \u00b7 ');
}

// ---- Status ----

function diffText(diff, { files = true, maxFiles = 8 } = {}) {
  if (!diff || typeof diff !== 'object') return 'none';
  const changed = diff.changed === true;
  const list = Array.isArray(diff.files) ? diff.files.map((f) => sanitizeText(toText(f)).replace(/\s+/g, ' ').trim()).filter(Boolean) : [];
  const ins = Number.isFinite(Number(diff.insertions)) ? Math.max(0, Math.trunc(Number(diff.insertions))) : 0;
  const del = Number.isFinite(Number(diff.deletions)) ? Math.max(0, Math.trunc(Number(diff.deletions))) : 0;
  if (!changed && list.length === 0) return 'none';
  const n = list.length;
  let s = n + (n === 1 ? ' file' : ' files') + ' +' + ins + '/-' + del + (changed ? '' : ' (unchanged)');
  if (files && list.length > 0) {
    const shown = list.slice(0, maxFiles);
    s += ' \u2014 ' + shown.join(', ') + (list.length > shown.length ? ', \u2026 (+' + (list.length - shown.length) + ' more)' : '');
  }
  return s;
}

function shortStop(v) {
  return v === null || v === undefined || v === '' ? '' : sanitizeText(toText(v));
}

function fmtTime(value) {
  if (value === null || value === undefined || value === '') return '';
  if (typeof value === 'number' && Number.isFinite(value)) {
    const d = new Date(value);
    if (Number.isNaN(d.getTime())) return '';
    return d.toISOString().replace('T', ' ').replace(/\.\d+Z$/, '');
  }
  const s = toText(value).trim();
  if (!s) return '';
  if (/^\d{10,16}$/.test(s)) {
    const d = new Date(Number(s));
    if (!Number.isNaN(d.getTime())) return d.toISOString().replace('T', ' ').replace(/\.\d+Z$/, '');
  }
  return s.replace('T', ' ').replace(/\.\d+Z?$/, '').replace(/Z$/, '');
}

function availabilityLines(availability) {
  const out = [];
  if (!availability) return out;
  const list = Array.isArray(availability) ? availability : (typeof availability === 'object' ? Object.values(availability) : []);
  for (const a of list) {
    if (a === null || a === undefined) continue;
    if (typeof a === 'string') { out.push(sanitizeText(a)); continue; }
    if (typeof a !== 'object') continue;
    const id = sanitizeText(toText(a.id ?? a.provider ?? a.name ?? 'provider'));
    const status = sanitizeText(toText(a.status ?? (a.available === true ? 'available' : (a.available === false ? 'unavailable' : 'unknown'))));
    let line = (a.label ? sanitizeText(toText(a.label)) + ' (' + id + ')' : id) + ': ' + status;
    if (a.detail) line += ' \u2014 ' + sanitizeText(toText(a.detail));
    out.push(line);
  }
  return out;
}

export function renderStatus({ record = null, usage = undefined, availability = undefined, color = false, width = 80, now = undefined } = {}) {
  const w = normWidth(width, 80);
  const plain = color !== true;
  if (!record || typeof record !== 'object') {
    return wrapText('No session selected.', w).join('\n');
  }
  const r = record;
  const kv = [];
  const sid = sanitizeText(toText(r.sessionId ?? r.id ?? 'unknown'));
  kv.push(['mode', sanitizeText(toText(r.mode ?? 'unknown'))]);
  let status = sanitizeText(toText(r.status ?? 'unknown'));
  const stop = shortStop(r.lastStop);
  if (stop) status += ' (last stop: ' + stop + ')';
  kv.push(['status', status]);
  kv.push(['provider', sanitizeText(toText(r.provider ?? 'unknown')) + ' / ' + sanitizeText(toText(r.model ?? 'unknown')) + ' / effort ' + sanitizeText(toText(r.effort ?? 'unknown'))]);
  if (r.workspace) kv.push(['workspace', sanitizeText(toText(r.workspace))]);
  kv.push(['diff', diffText(r.diff)]);
  const apply = r.apply && typeof r.apply === 'object' ? r.apply : null;
  if (apply && apply.state === 'applied') {
    let s = 'applied';
    if (apply.target) s += ' to ' + sanitizeText(toText(apply.target));
    if (apply.appliedAt) s += ' at ' + fmtTime(apply.appliedAt);
    kv.push(['apply', s]);
  } else if (apply && apply.state === 'undone') {
    let s = 'undone';
    if (apply.target) s += ' (target ' + sanitizeText(toText(apply.target)) + ')';
    if (apply.undoneAt) s += ' at ' + fmtTime(apply.undoneAt);
    kv.push(['apply', s]);
  } else {
    kv.push(['apply', 'not applied']);
  }
  const ledger = usage !== undefined && usage !== null ? usage : (r.usage ?? null);
  const provider = typeof r.provider === 'string' ? r.provider : 'chatgpt';
  kv.push(['usage', formatUsage(ledger, { provider })]);
  const avail = availabilityLines(availability);
  const lines = [];
  for (const [k, v] of kv) {
    if (v.includes('\n')) {
      const vl = v.split('\n');
      lines.push(k + ': ' + vl[0]);
      for (const more of vl.slice(1)) lines.push('  ' + more);
    } else {
      lines.push(k + ': ' + v);
    }
  }
  if (avail.length > 0) {
    lines.push('availability:');
    for (const a of avail) lines.push('  ' + a);
  }
  const title = 'session ' + sid;
  if (w >= 30) return renderBox({ title, lines, color: !plain, width: w });
  // Narrow: plain layout keeps the session id on its own header line.
  return renderBox({ title: '', lines: ['session: ' + sid, ...lines], color: !plain, width: w });
}

// ---- Sessions ----

export function renderSessions({ sessions = [], corrupted = [], currentId = null, color = false, width = 80 } = {}) {
  const w = normWidth(width, 80);
  const plain = color !== true;
  const list = Array.isArray(sessions) ? sessions.filter((s) => s && typeof s === 'object') : [];
  const bad = Array.isArray(corrupted) ? corrupted.filter((c) => c !== null && c !== undefined) : [];
  if (list.length === 0 && bad.length === 0) {
    return wrapText('No sessions yet.', w).join('\n');
  }
  const out = [];
  const rows = [];
  for (const s of list) {
    const id = sanitizeText(toText(s.sessionId ?? s.id ?? 'unknown'));
    const cur = currentId !== null && currentId !== undefined && String(s.sessionId ?? s.id) === String(currentId);
    const applyState = s.apply && typeof s.apply === 'object' ? s.apply.state : null;
    const diff = diffText(s.diff);
    rows.push([
      (cur ? '* ' : '  ') + id,
      fmtTime(s.updatedAt) || '-',
      sanitizeText(toText(s.mode ?? 'unknown')),
      sanitizeText(toText(s.status ?? 'unknown')) + (shortStop(s.lastStop) ? ' (' + shortStop(s.lastStop) + ')' : ''),
      sanitizeText(toText(s.provider ?? 'unknown')) + '/' + sanitizeText(toText(s.model ?? 'unknown')),
      diff,
      applyState === 'applied' ? 'applied' : (applyState === 'undone' ? 'undone' : 'not applied'),
    ]);
  }
  const headers = ['session', 'updated', 'mode', 'status', 'provider/model', 'diff', 'apply'];
  // renderTable picks an aligned table when it fits in width, else stacked blocks.
  if (rows.length > 0) {
    const t = renderTable({ headers, rows, color: !plain, width: w });
    if (t) out.push(t);
  }
  for (const c of bad) {
    const cid = c && typeof c === 'object' ? sanitizeText(toText(c.sessionId ?? c.id ?? 'unknown')) : sanitizeText(toText(c));
    const code = c && typeof c === 'object' && c.code ? sanitizeText(toText(c.code)) : 'SESSION_CORRUPTED';
    const line = 'corrupted: ' + cid + ' (' + code + ')';
    for (const l of wrapText(line, w)) out.push(plain ? l : yellow(l));
  }
  return joinLines(out);
}

// ---- Doctor ----

function doctorKind(item) {
  const st = typeof item.status === 'string' ? item.status.toLowerCase() : '';
  if (st === 'ok' || st === 'pass' || st === 'passed' || st === 'configured' || st === 'available') return 'ok';
  if (st === 'fail' || st === 'error' || st === 'failed' || st === 'unavailable') return 'fail';
  if (st === 'warn' || st === 'warning' || st === 'not-configured' || st === 'skip' || st === 'skipped' || st === 'unknown') return 'warn';
  if (item.ok === true) return 'ok';
  if (item.ok === false) return 'fail';
  return 'warn';
}

// Render the doctor payload. Accepts both the shell's flat report shape
// ({node, platform, state, core, providers, mode, ...}) and the generic
// check/section shape ({checks:[...], sections:[{title, items}], problems}).
export function renderDoctor({ report = {}, color = false, width = 80 } = {}) {
  const w = normWidth(width, 80);
  const plain = color !== true;
  const rep = report && typeof report === 'object' ? report : {};
  const out = [];
  const paintKind = (kind, s) => {
    if (plain) return s;
    if (kind === 'ok') return green(s);
    if (kind === 'warn') return yellow(s);
    return red(s);
  };
  const inline = (v) => sanitizeText(toText(v)).replace(/\n+/g, ' ').trim();
  const heading = (text) => {
    out.push('');
    const t = truncate(inline(text), w);
    out.push(plain ? t : bold(t));
  };
  const emitItem = (kind, label, detail) => {
    const sym = kind === 'ok' ? '\u2713' : (kind === 'warn' ? '!' : '\u2717');
    const labelText = inline(label);
    const detailText = inline(detail);
    const content = labelText + (detailText ? ': ' + detailText : '');
    const wrapW = Math.max(1, w - 4);
    const wrapped = wrapText(content, wrapW);
    if (wrapped.length === 0 || (wrapped.length === 1 && wrapped[0] === '')) {
      out.push(plain ? ('  ' + sym) : ('  ' + paintKind(kind, sym)));
      return;
    }
    let first = true;
    for (const piece of wrapped) {
      if (piece === '') { out.push(''); continue; }
      if (first) {
        out.push('  ' + (plain ? sym : paintKind(kind, sym)) + ' ' + piece);
        first = false;
      } else {
        out.push('    ' + piece);
      }
    }
  };
  const renderItem = (item) => {
    if (item === null || item === undefined) return;
    if (typeof item !== 'object') { emitItem('warn', item, ''); return; }
    const kind = doctorKind(item);
    const label = item.label ?? item.name ?? item.title ?? item.id ?? 'check';
    const detail = item.detail ?? item.message ?? item.value ?? '';
    emitItem(kind, label, detail);
  };

  const prod = rep.product && typeof rep.product === 'object' ? rep.product : {};
  const version = rep.version ?? prod.version ?? '';
  const head = truncate('shledy doctor' + (version ? ' ' + inline(version) : ''), w);
  out.push(plain ? head : bold(cyan(head)));

  const isGeneric = Array.isArray(rep.checks) || Array.isArray(rep.sections);
  if (isGeneric) {
    if (Array.isArray(rep.checks) && rep.checks.length > 0) {
      heading('checks');
      for (const item of rep.checks) renderItem(item);
    }
    for (const sec of Array.isArray(rep.sections) ? rep.sections : []) {
      if (!sec || typeof sec !== 'object') continue;
      const title = sec.title ?? sec.name ?? sec.id ?? 'section';
      const items = Array.isArray(sec.items) ? sec.items : (Array.isArray(sec.checks) ? sec.checks : []);
      heading(title);
      if (items.length === 0) emitItem('warn', 'items', 'none reported');
      for (const item of items) renderItem(item);
    }
    const problems = Array.isArray(rep.problems) ? rep.problems : [];
    if (problems.length > 0) {
      heading('problems');
      for (const p of problems) emitItem('fail', 'problem', p);
    }
  } else {
    const node = rep.node && typeof rep.node === 'object' ? rep.node : {};
    const plat = rep.platform && typeof rep.platform === 'object' ? rep.platform : {};
    const state = rep.state && typeof rep.state === 'object' ? rep.state : {};
    const core = rep.core && typeof rep.core === 'object' ? rep.core : {};

    heading('runtime');
    const nodeOk = node.ok !== false;
    emitItem(nodeOk ? 'ok' : 'fail', 'node', inline(node.version ?? 'unknown') + (node.required ? ' (required ' + inline(node.required) + ')' : ''));
    const platText = [plat.platform, plat.arch].filter(Boolean).join('/') || 'unknown';
    const extra = [];
    if (plat.tty !== undefined) extra.push('tty ' + (plat.tty ? 'yes' : 'no'));
    if (plat.color !== undefined) extra.push('color ' + (plat.color ? 'yes' : 'no'));
    if (plat.width !== undefined) extra.push('width ' + inline(plat.width));
    emitItem('ok', 'platform', platText + (extra.length ? ' (' + extra.join(', ') + ')' : ''));

    heading('state');
    emitItem(state.writable === false ? 'fail' : (state.writable === true ? 'ok' : 'warn'), 'dir', inline(state.dir ?? 'unknown') + (state.writable === true ? ' (writable)' : (state.writable === false ? ' (not writable)' : '')));

    heading('core');
    emitItem(core.ok === true ? 'ok' : (core.found ? 'warn' : 'fail'), 'root', inline(core.root ?? 'not found'));
    if (core.version) emitItem('ok', 'version', core.version);
    const problems = Array.isArray(core.problems) ? core.problems : [];
    if (problems.length === 0) {
      if (core.ok === true) emitItem('ok', 'problems', 'none');
    } else {
      for (const p of problems) emitItem('fail', 'problem', p);
    }

    heading('providers');
    const providers = Array.isArray(rep.providers) ? rep.providers : [];
    if (providers.length === 0) emitItem('warn', 'providers', 'none reported');
    for (const p of providers) {
      if (!p || typeof p !== 'object') { emitItem('warn', 'provider', p); continue; }
      const id = inline(p.id ?? 'provider');
      const label = p.label ? inline(p.label) : id;
      const st = inline(p.status ?? 'unknown');
      const kind = doctorKind({ status: st });
      let text = st;
      if (p.detail) text += ' \u2014 ' + inline(p.detail);
      if (p.onlineCheck === true) text += ' [online check]';
      else if (p.onlineCheck === false) text += ' [no network check]';
      emitItem(kind, p.label ? label : id, text);
    }

    heading('session');
    const sel = [];
    if (rep.mode !== undefined) sel.push('mode ' + inline(rep.mode));
    if (rep.provider !== undefined) sel.push('provider ' + inline(rep.provider));
    if (rep.model !== undefined) sel.push('model ' + inline(rep.model));
    if (rep.effort !== undefined) sel.push('effort ' + inline(rep.effort));
    if (rep.workspace !== undefined) sel.push('workspace ' + inline(rep.workspace));
    if (rep.offline !== undefined) sel.push('offline ' + (rep.offline ? 'yes' : 'no'));
    if (sel.length === 0) emitItem('warn', 'selection', 'not reported');
    else emitItem('ok', 'selection', sel.join(' \u00b7 '));
  }

  out.push('');
  const ok = rep.ok === true;
  const overall = 'overall: ' + (ok ? 'OK' : 'FAIL');
  out.push(plain ? overall : (ok ? green(bold(overall)) : red(bold(overall))));
  return out.join('\n');
}

// ---- Step lines ----

function oneLine(s) {
  return sanitizeText(toText(s)).replace(/\n/g, ' ').replace(/\s+/g, ' ').trim();
}

export function renderStepLine(event, { color = false, width = 80 } = {}) {
  const w = normWidth(width, 80);
  const plain = color !== true;
  const ev = event && typeof event === 'object' ? event : {};
  const type = typeof ev.type === 'string' ? ev.type : 'unknown';
  let text;
  let paint = (s) => s;
  if (type === 'request') {
    const ord = Number.isFinite(Number(ev.ordinal)) ? Math.trunc(Number(ev.ordinal)) : '?';
    const bytes = Number.isFinite(Number(ev.bytes)) ? Math.max(0, Math.trunc(Number(ev.bytes))) : '?';
    text = '\u25b8 req #' + ord + ' ' + bytes;
    paint = cyan;
  } else if (type === 'tool') {
    const status = oneLine(ev.status ?? 'unknown');
    const sym = status === 'ok' || status === 'completed' || status === 'applied' ? '\u2713' : (status === 'rejected' || status === 'failed' || status === 'error' || status === 'denied' || status === 'unknown' ? '\u2717' : '\u2022');
    const name = oneLine(ev.name ?? 'tool');
    const batch = Number.isFinite(Number(ev.batch)) && Number(ev.batch) > 1 ? ' \u00d7' + Math.trunc(Number(ev.batch)) : '';
    const mode = ev.mode && String(ev.mode) !== String(ev.name) ? ' (' + oneLine(ev.mode) + ')' : '';
    text = sym + ' tool ' + name + mode + ' ' + status + batch;
    paint = sym === '\u2713' ? green : (sym === '\u2717' ? red : yellow);
  } else if (type === 'dedup') {
    const saved = Number.isFinite(Number(ev.savedBytes)) ? Math.max(0, Math.trunc(Number(ev.savedBytes))) : '?';
    const omitted = Number.isFinite(Number(ev.omittedLines)) ? ' lines=' + Math.trunc(Number(ev.omittedLines)) : '';
    text = '\u2298 dedup saved=' + saved + omitted;
    paint = dim;
  } else if (type === 'compact') {
    const saved = Number.isFinite(Number(ev.savedBytes)) ? Math.max(0, Math.trunc(Number(ev.savedBytes))) : '?';
    const masked = Number.isFinite(Number(ev.maskedCount)) ? ' masked=' + Math.trunc(Number(ev.maskedCount)) : '';
    text = '\u27f3 compact saved=' + saved + masked;
    paint = dim;
  } else if (type === 'progress') {
    const bits = [];
    if (ev.kind !== undefined && ev.kind !== null) bits.push(oneLine(ev.kind));
    const hasUsed = Number.isFinite(Number(ev.used));
    const hasLeft = Number.isFinite(Number(ev.left));
    if (hasUsed || hasLeft) bits.push((hasUsed ? Math.trunc(Number(ev.used)) : '?') + '/' + (hasLeft ? Math.trunc(Number(ev.left)) : '?'));
    if (Number.isFinite(Number(ev.rows))) bits.push('rows=' + Math.trunc(Number(ev.rows)));
    if (ev.repeated === true) bits.push('repeated');
    const msg = oneLine(ev.message ?? ev.text ?? ev.detail ?? '');
    text = '\u22ef progress' + (bits.length ? ' ' + bits.join(' ') : '') + (msg ? (bits.length ? ' \u2014 ' : ' ') + msg : '');
    paint = dim;
  } else {
    const t = oneLine(type);
    text = '\u2022 ' + t;
    const extraBits = [];
    for (const k of ['name', 'action', 'status', 'count', 'reason', 'bytes', 'savedBytes', 'tier', 'backend', 'files', 'partial', 'rejected', 'turn']) {
      if (ev[k] !== undefined && ev[k] !== null && typeof ev[k] !== 'object') extraBits.push(k + '=' + oneLine(ev[k]));
    }
    if (extraBits.length > 0) text += ' ' + extraBits.join(' ');
    paint = dim;
  }
  const clipped = truncate(text, w);
  return plain ? clipped : paint(clipped);
}

// ---- Banner ----

function basename(p) {
  const s = toText(p).replace(/[\\/]+$/, '');
  if (!s) return '';
  const parts = s.split(/[\\/]/);
  return parts[parts.length - 1] || s;
}

export function renderBanner({ version = '', workspace = '', mode = 'build', model = '', effort = '', providerLabel = '', offline = false, color = false, width = 80 } = {}) {
  const w = normWidth(width, 80);
  const plain = color !== true;
  const out = [];
  const flat = (v) => sanitizeText(toText(v)).replace(/\s+/g, ' ').trim();
  const ver = flat(version);
  const title = 'shledy' + (ver ? ' ' + ver : '');
  if (plain) out.push(truncate(title, w));
  else out.push(bold(cyan(truncate(title, w))));

  const bits = [];
  if (mode) bits.push(flat(mode));
  if (model) {
    const m = flat(model);
    const e = effort ? flat(effort) : '';
    bits.push(m + (e ? ' (' + e + ')' : ''));
  } else if (effort) bits.push('effort ' + flat(effort));
  if (providerLabel) bits.push(flat(providerLabel));
  const info = bits.filter(Boolean).join(' \u00b7 ');
  if (info) {
    const marker = offline ? '[offline mock]' : '';
    const sep = ' \u00b7 ';
    if (marker && cellsOfText(info) + cellsOfText(sep) + cellsOfText(marker) <= w) {
      const full = info + sep + marker;
      out.push(plain ? full : dim(info) + sep + yellow(marker));
    } else {
      for (const l of wrapText(info, w)) out.push(plain ? l : dim(l));
      if (marker) out.push(plain ? marker : yellow(marker));
    }
  } else if (offline) {
    out.push(plain ? '[offline mock]' : yellow('[offline mock]'));
  }
  if (workspace) {
    const ws = sanitizeText(toText(workspace)).replace(/\s+/g, ' ').trim();
    let label = 'workspace: ';
    let candidate = label + ws;
    if (cellsOfText(candidate) > w) {
      // Narrow: fall back to basename.
      const base = sanitizeText(basename(ws));
      candidate = label + base;
    }
    const lines = wrapText(candidate, w);
    for (const l of lines) out.push(plain ? l : dim(l));
  }
  return out.join('\n');
}

// ---- Prompt ----

export function renderPrompt({ mode = 'build', color = false } = {}) {
  const plain = color !== true;
  const m = mode === 'plan' ? 'plan' : (mode === 'review' ? 'review' : (mode === 'build' ? 'build' : 'build'));
  const label = m + '> ';
  if (plain) return label;
  return cyan(bold(m)) + '> ';
}

export default {
  stripAnsi,
  visibleWidth,
  truncate,
  wrapText,
  sanitizeText,
  renderBox,
  renderTable,
  renderDiff,
  formatUsage,
  renderStatus,
  renderSessions,
  renderDoctor,
  renderStepLine,
  renderBanner,
  renderPrompt,
};
