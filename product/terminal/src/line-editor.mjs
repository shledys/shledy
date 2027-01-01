// W3 — terminal line editor for the Shledy 0.9 Alpha shell.
// Node built-ins only. No disk history. Never throws on malformed stream input.

import { StringDecoder } from 'node:string_decoder';

const MAX_ESC = 4096;

// ---------- Key decoder ----------

const CSI_FINAL = Object.freeze({
  A: { type: 'up' },
  B: { type: 'down' },
  C: { type: 'right' },
  D: { type: 'left' },
  H: { type: 'home' },
  F: { type: 'end' },
});

function csiTilde(params,pages) {
  if (params === '1' || params === '7') return { type: 'home' };
  if (params === '4' || params === '8') return { type: 'end' };
  if (pages&&(params === '5'||params === '6')) return {type:params==='5'?'page-up':'page-down'};
  if (params === '3') return { type: 'delete' };
  return { type: 'ignore' };
}

function controlAction(code) {
  switch (code) {
    case 0x16: return {type:'image'};
    case 0x03: return { type: 'ctrl-c' };
    case 0x04: return { type: 'ctrl-d' };
    case 0x15: return { type: 'ctrl-u' };
    case 0x17: return { type: 'ctrl-w' };
    case 0x0c: return { type: 'ctrl-l' };
    case 0x01: return { type: 'home' };
    case 0x05: return { type: 'end' };
    case 0x7f: return { type: 'backspace' };
    case 0x08: return { type: 'backspace' };
    case 0x09: return { type: 'tab' };
    default: return { type: 'ignore' };
  }
}

// Stateful incremental key decoder. feed(chunk) -> Action[].
// Buffers partial escape sequences and bracketed-paste markers across chunks.
export function createKeyDecoder(pages=false) {
  let utf8 = new StringDecoder('utf8');
  let state = 'ground'; // ground | esc | csi | ss3 | paste | pasteEsc | pasteCsi
  let csiBuf = '';
  let pendingCr = false;

  function resetSeq() {
    state = 'ground';
    csiBuf = '';
  }

  // Parse a complete CSI sequence body (params+intermediates) with final byte.
  function finishCsi(params, final, actions) {
    if (final === '~') {
      if (params === '200') { state = 'paste'; csiBuf = ''; return; }
      actions.push(csiTilde(params,pages));
      state = 'ground'; csiBuf = '';
      return;
    }
    const mapped = pages && final==='Z' ? {type:'shift-tab'} : CSI_FINAL[final];
    // Only unmodified arrows/home/end are mapped; modified CSI (e.g. 1;5C) is ignored.
    if (mapped && params === '') actions.push({ ...mapped });
    else actions.push({ type: 'ignore' });
    state = 'ground';
    csiBuf = '';
  }

  function feedString(str) {
    const actions = [];
    // Iterate by code point (handles surrogate pairs).
    for (const ch of str) {
      const cp = ch.codePointAt(0);
      switch (state) {
        case 'ground': {
          if (cp === 0x1b) { pendingCr = false; state = 'esc'; break; }
          if (cp === 0x0d) { pendingCr = true; actions.push({ type: 'enter' }); break; }
          if (cp === 0x0a) {
            if (pendingCr) { pendingCr = false; break; }
            actions.push({ type: 'enter' });
            break;
          }
          pendingCr = false;
          if (cp === 0x09) { actions.push({ type: 'tab' }); break; }
          if (cp < 0x20 || cp === 0x7f) { actions.push(controlAction(cp)); break; }
          if (cp >= 0x80 && cp <= 0x9f) { actions.push({ type: 'ignore' }); break; }
          actions.push({ type: 'char', ch });
          break;
        }
        case 'esc': {
          pendingCr = false;
          if (cp === 0x1b) { actions.push({ type: 'ignore' }); state = 'esc'; break; }
          if (cp === 0x5b /* [ */) { state = 'csi'; csiBuf = ''; break; }
          if (cp === 0x4f /* O */) { state = 'ss3'; break; }
          // Lone ESC followed by something else: ignore ESC, reprocess ch in ground.
          actions.push({ type: 'ignore' });
          state = 'ground';
          if (cp === 0x0d) { pendingCr = true; actions.push({ type: 'enter' }); }
          else if (cp === 0x0a) actions.push({ type: 'enter' });
          else if (cp === 0x09) actions.push({ type: 'tab' });
          else if (cp < 0x20 || cp === 0x7f) actions.push(controlAction(cp));
          else if (cp >= 0x80 && cp <= 0x9f) actions.push({ type: 'ignore' });
          else actions.push({ type: 'char', ch });
          break;
        }
        case 'csi': {
          if (cp === 0x1b) {
            // Incomplete CSI interrupted by a new ESC: drop it, start new ESC.
            actions.push({ type: 'ignore' });
            state = 'esc'; csiBuf = '';
            break;
          }
          if (cp >= 0x30 && cp <= 0x3f) {
            csiBuf += ch;
            if (csiBuf.length > MAX_ESC) { actions.push({ type: 'ignore' }); state = 'ground'; csiBuf = ''; }
            break;
          }
          if (cp >= 0x20 && cp <= 0x2f) {
            // Intermediate bytes: tolerate but cap length.
            csiBuf += ch;
            if (csiBuf.length > MAX_ESC) { actions.push({ type: 'ignore' }); state = 'ground'; csiBuf = ''; }
            break;
          }
          if (cp >= 0x40 && cp <= 0x7e) {
            finishCsi(csiBuf, ch, actions);
            break;
          }
          // Invalid byte: abort sequence and reprocess this char in ground.
          actions.push({ type: 'ignore' });
          state = 'ground';
          csiBuf = '';
          if (cp === 0x0d) { pendingCr = true; actions.push({ type: 'enter' }); }
          else if (cp === 0x0a) actions.push({ type: 'enter' });
          else if (cp === 0x09) actions.push({ type: 'tab' });
          else if (cp < 0x20 || cp === 0x7f) actions.push(controlAction(cp));
          else if (cp >= 0x80 && cp <= 0x9f) actions.push({ type: 'ignore' });
          else actions.push({ type: 'char', ch });
          break;
        }
        case 'ss3': {
          if (cp === 0x1b) { actions.push({ type: 'ignore' }); state = 'esc'; break; }
          const mapped = CSI_FINAL[ch];
          if (mapped) actions.push({ ...mapped });
          else actions.push({ type: 'ignore' });
          state = 'ground';
          break;
        }
        case 'paste': {
          if (cp === 0x1b) { pendingCr = false; state = 'pasteEsc'; break; }
          if (cp === 0x0d) { pendingCr = true; actions.push({ type: 'ignore' }); break; }
          if (cp === 0x0a) {
            if (pendingCr) { pendingCr = false; break; }
            actions.push({ type: 'ignore' });
            break;
          }
          pendingCr = false;
          if (cp === 0x09) { actions.push({ type: 'char', ch: ' ' }); break; }
          if (cp < 0x20 || cp === 0x7f) { actions.push({ type: 'ignore' }); break; }
          if (cp >= 0x80 && cp <= 0x9f) { actions.push({ type: 'ignore' }); break; }
          actions.push({ type: 'char', ch });
          break;
        }
        case 'pasteEsc': {
          if (cp === 0x5b /* [ */) { state = 'pasteCsi'; csiBuf = ''; break; }
          if (cp === 0x1b) { actions.push({ type: 'ignore' }); state = 'pasteEsc'; break; }
          // Not an end marker: ignore ESC, keep pasting this char.
          state = 'paste';
          if (cp === 0x0d) { pendingCr = true; actions.push({ type: 'ignore' }); }
          else if (cp === 0x0a) actions.push({ type: 'ignore' });
          else if (cp === 0x09) actions.push({ type: 'char', ch: ' ' });
          else if (cp < 0x20 || cp === 0x7f) actions.push({ type: 'ignore' });
          else if (cp >= 0x80 && cp <= 0x9f) actions.push({ type: 'ignore' });
          else actions.push({ type: 'char', ch });
          break;
        }
        case 'pasteCsi': {
          // Accumulate digits for the end marker ESC[201~
          if (cp >= 0x30 && cp <= 0x3f) {
            csiBuf += ch;
            if (csiBuf.length > MAX_ESC) { state = 'paste'; csiBuf = ''; }
            break;
          }
          if (cp === 0x7e /* ~ */) {
            if (csiBuf === '201') {
              state = 'ground';
              csiBuf = '';
              break;
            }
            // Some other CSI inside paste: ignore the whole sequence, stay in paste.
            state = 'paste';
            csiBuf = '';
            break;
          }
          if (cp >= 0x40 && cp <= 0x7e) {
            // Other final inside paste: ignore; stay in paste.
            state = 'paste';
            csiBuf = '';
            break;
          }
          if (cp === 0x1b) { state = 'pasteEsc'; csiBuf = ''; break; }
          // Invalid byte: abort candidate end marker, treat as paste content.
          state = 'paste';
          csiBuf = '';
          if (cp === 0x0d) { pendingCr = true; actions.push({ type: 'ignore' }); }
          else if (cp === 0x0a) actions.push({ type: 'ignore' });
          else if (cp === 0x09) actions.push({ type: 'char', ch: ' ' });
          else if (cp < 0x20 || cp === 0x7f) actions.push({ type: 'ignore' });
          else if (cp >= 0x80 && cp <= 0x9f) actions.push({ type: 'ignore' });
          else actions.push({ type: 'char', ch });
          break;
        }
        default:
          state = 'ground';
      }
    }
    return actions;
  }

  return {
    feed(chunk) {
      try {
        const str = typeof chunk === 'string' ? chunk : (Buffer.isBuffer(chunk) ? utf8.write(chunk) : String(chunk ?? ''));
        if (str.length === 0) return [];
        return feedString(str);
      } catch {
        resetSeq();
        return [{ type: 'ignore' }];
      }
    },
    reset() { resetSeq(); pendingCr = false; utf8 = new StringDecoder('utf8'); },
  };
}

// ---------- Line buffer ----------

function stripControls(text) {
  let out = '';
  for (const ch of String(text ?? '')) {
    const cp = ch.codePointAt(0);
    if (cp < 0x20 || cp === 0x7f) continue;
    if (cp >= 0x80 && cp <= 0x9f) continue;
    out += ch;
  }
  return out;
}

export class LineBuffer {
  constructor({ history = [] } = {}) {
    this._history = Array.isArray(history) ? history.filter((h) => typeof h === 'string' && h.length > 0) : [];
    this._chars = [];
    this._cursor = 0;
    this._draft = '';
    this._histIndex = null; // null = editing fresh line; number = browsing history
  }

  get value() { return this._chars.join(''); }
  get cursor() { return this._cursor; }
  get historyIndex() { return this._histIndex; }

  setValue(text) {
    this._chars = [...stripControls(text)];
    this._cursor = this._chars.length;
  }

  insert(text) {
    const clean = stripControls(text);
    if (!clean) return;
    const ins = [...clean];
    this._chars.splice(this._cursor, 0, ...ins);
    this._cursor += ins.length;
  }

  backspace() {
    if (this._cursor <= 0) return;
    this._chars.splice(this._cursor - 1, 1);
    this._cursor -= 1;
  }

  del() {
    if (this._cursor >= this._chars.length) return;
    this._chars.splice(this._cursor, 1);
  }

  left() { if (this._cursor > 0) this._cursor -= 1; }
  right() { if (this._cursor < this._chars.length) this._cursor += 1; }
  home() { this._cursor = 0; }
  end() { this._cursor = this._chars.length; }

  killToStart() {
    this._chars.splice(0, this._cursor);
    this._cursor = 0;
  }

  killWordBack() {
    let i = this._cursor;
    // Skip whitespace directly before cursor.
    while (i > 0 && /\s/.test(this._chars[i - 1])) i--;
    // Delete the word characters before that.
    while (i > 0 && !/\s/.test(this._chars[i - 1])) i--;
    if (i < this._cursor) {
      this._chars.splice(i, this._cursor - i);
      this._cursor = i;
    }
  }

  historyPrev() {
    const h = this._history;
    if (h.length === 0) return false;
    if (this._histIndex === null) {
      this._draft = this.value;
      this._histIndex = h.length - 1;
    } else if (this._histIndex > 0) {
      this._histIndex -= 1;
    } else {
      return false;
    }
    this._setRaw(h[this._histIndex]);
    return true;
  }

  historyNext() {
    const h = this._history;
    if (this._histIndex === null) return false;
    if (this._histIndex < h.length - 1) {
      this._histIndex += 1;
      this._setRaw(h[this._histIndex]);
    } else {
      this._histIndex = null;
      this._setRaw(this._draft);
    }
    return true;
  }

  _setRaw(text) {
    this._chars = [...String(text ?? '')];
    this._cursor = this._chars.length;
  }

  // Apply a decoded action. Returns 'submit' on enter, otherwise null.
  // Editing/navigation actions reset history browsing state so the edited line
  // becomes the new draft base on the next historyPrev.
  apply(action) {
    if (!action || typeof action !== 'object') return null;
    switch (action.type) {
      case 'char': this.insert(action.ch); break;
      case 'backspace': this.backspace(); break;
      case 'delete': this.del(); break;
      case 'left': this.left(); break;
      case 'right': this.right(); break;
      case 'home': this.home(); break;
      case 'end': this.end(); break;
      case 'up': this.historyPrev(); return null;
      case 'down': this.historyNext(); return null;
      case 'ctrl-u': this.killToStart(); break;
      case 'ctrl-w': this.killWordBack(); break;
      case 'enter': return 'submit';
      default: return null;
    }
    // Any other action that modified or moved the line leaves history mode as-is,
    // but subsequent historyPrev should continue from where we are if browsing.
    return null;
  }
}

// ---------- Completion ----------

const SECOND_TOKEN = Object.freeze({
  mode: ['plan', 'review', 'build'],
  model: ['gpt-6.2-sol', 'opencode-go', 'deepseek-v4.1-flash'],
  effort: ['low', 'medium', 'high', 'max', 'minimal', 'none'],
});

function uniqSorted(list) {
  return [...new Set((list || []).filter((x) => typeof x === 'string' && x.length > 0))].sort((a, b) => (a < b ? -1 : (a > b ? 1 : 0)));
}

function longestCommonPrefix(list) {
  if (!list.length) return '';
  let prefix = list[0];
  for (let i = 1; i < list.length; i++) {
    const s = list[i];
    let j = 0;
    const max = Math.min(prefix.length, s.length);
    while (j < max && prefix[j] === s[j]) j++;
    prefix = prefix.slice(0, j);
    if (!prefix) break;
  }
  return prefix;
}

// completerFor(commands, sessionIds) -> (line, cursor) => {line, cursor, suggestions}
// Positions are JS string (UTF-16) indices, matching readline conventions.
export function completerFor(commands, sessionIds = []) {
  const cmds = uniqSorted(commands);
  const sessions = uniqSorted(sessionIds);

  function poolFor(cmd) {
    if (cmd === 'resume') return sessions;
    if (cmd === 'help') return cmds;
    if (Object.prototype.hasOwnProperty.call(SECOND_TOKEN, cmd)) return [...SECOND_TOKEN[cmd]].sort();
    return [];
  }

  return function complete(line, cursor) {
    const src = typeof line === 'string' ? line : String(line ?? '');
    const cur = Number.isFinite(Number(cursor)) ? Math.max(0, Math.min(src.length, Math.trunc(Number(cursor)))) : src.length;
    const unchanged = { line: src, cursor: cur, suggestions: [] };
    if (cur !== src.length) return unchanged;
    if (src.indexOf('\n') !== -1 || src.indexOf('\r') !== -1) return unchanged;

    const firstWs = src.search(/\s/);
    if (firstWs === -1) {
      // Completing the command token.
      const token = src;
      const matches = cmds.filter((c) => c.startsWith(token));
      return applyCompletion(src, cur, token, 0, matches);
    }
    const cmd = src.slice(0, firstWs);
    const rest = src.slice(firstWs + 1);
    // Only second-token completion; more than one argument token is left alone.
    if (/\s/.test(rest)) return unchanged;
    const pool = poolFor(cmd);
    if (pool.length === 0) return unchanged;
    const matches = pool.filter((x) => x.startsWith(rest));
    return applyCompletion(src, cur, rest, firstWs + 1, matches);
  };

  function applyCompletion(src, cur, token, tokenStart, matches) {
    if (matches.length === 0) return { line: src, cursor: cur, suggestions: [] };
    if (matches.length === 1) {
      const only = matches[0];
      // Empty token (e.g. right after a trailing space): never auto-insert a single match.
      if (token.length === 0 || only === token) return { line: src, cursor: cur, suggestions: matches };
      const nextLine = src.slice(0, tokenStart) + only;
      return { line: nextLine, cursor: nextLine.length, suggestions: matches };
    }
    const lcp = longestCommonPrefix(matches);
    if (lcp.length > token.length) {
      const nextLine = src.slice(0, tokenStart) + lcp;
      return { line: nextLine, cursor: nextLine.length, suggestions: matches };
    }
    return { line: src, cursor: cur, suggestions: matches };
  }
}

// ---------- Helpers for display width ----------

function cpWidth(cp) {
  if (cp < 0x20 || cp === 0x7f) return 0;
  if (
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
  ) return 0;
  if (
    (cp >= 0x1100 && cp <= 0x115f) ||
    (cp >= 0x2e80 && cp <= 0xa4cf) ||
    (cp >= 0xac00 && cp <= 0xd7a3) ||
    (cp >= 0xf900 && cp <= 0xfaff) ||
    (cp >= 0xfe30 && cp <= 0xfe4f) ||
    (cp >= 0xff00 && cp <= 0xff60) ||
    (cp >= 0xffe0 && cp <= 0xffe6) ||
    (cp >= 0x1f300 && cp <= 0x1faff) ||
    (cp >= 0x20000 && cp <= 0x3fffd)
  ) return 2;
  return 1;
}

function textWidth(s) {
  let w = 0;
  for (const ch of s) w += cpWidth(ch.codePointAt(0));
  return w;
}

// Compute the visible slice [startCp, endCp) of chars such that the cursor is visible
// and the displayed text fits within cols (prompt width included).
function windowChars(chars, cursor, promptW, cols) {
  let total = 0;
  const widths = new Array(chars.length);
  for (let i = 0; i < chars.length; i++) { widths[i] = cpWidth(chars[i].codePointAt(0)); total += widths[i]; }
  const avail = Math.max(1, cols - promptW);
  if (total <= avail) return { start: 0, end: chars.length };
  // We need a window that contains chars[0..cursor-1] (cursor position). Prefer keeping
  // as much of the tail as possible while showing the cursor.
  // Sum width of chars[0..cursor-1]; if cursor is at the end, show the tail.
  let wBeforeCursor = 0;
  for (let i = 0; i < cursor; i++) wBeforeCursor += widths[i];
  if (wBeforeCursor < avail) {
    // Show from start; cut at the end to fit.
    let w = 0; let end = 0;
    while (end < chars.length && w + widths[end] <= avail) { w += widths[end]; end++; }
    return { start: 0, end: Math.max(end, cursor) };
  }
  // Cursor beyond the visible window: show a tail ending just after the cursor,
  // reserving at least one cell so the cursor cell is addressable (cursor at end -> last char visible).
  let start = cursor;
  let w = 0;
  // Reserve 1 cell if cursor is at end of line (typical) so cursor sits on a cell.
  const reserve = cursor >= chars.length ? 1 : 0;
  const budget = Math.max(1, avail - reserve);
  let i = cursor - 1;
  while (i >= 0 && w + widths[i] <= budget) { w += widths[i]; i--; }
  start = Math.max(0, i + 1);
  let end = cursor;
  if (cursor >= chars.length) {
    // Nothing after the cursor; window ends at cursor.
    end = chars.length;
  }
  return { start, end };
}

// ---------- Line reader ----------

export function createLineReader({ input = process.stdin, output = process.stdout, env = process.env, completer, palette, historySize = 100 } = {}) {
  const isTTY = Boolean(input && input.isTTY === true && output && output.isTTY === true);
  const histMax = Number.isFinite(Number(historySize)) ? Math.max(0, Math.trunc(Number(historySize))) : 100;
  const history = [];
  let interruptHandler = null;
  let waiting = false;
  let closed = false;
  let rawActive = false;
  let dataAttached = false;
  let decoder = null;
  let lineDecoder = null;
  let pendingResolve = null;
  let buffer = new LineBuffer({ history: [] });
  let inputEnded = false;

  // Non-TTY buffering
  const lineQueue = [];
  let pendingText = '';
  const waiters = [];
  const nonTtyListeners = [];

  const columns = () => {
    const c = Number(output && output.columns);
    if (Number.isFinite(c) && c > 0) return Math.max(1, Math.floor(c));
    const e = Number(env && env.COLUMNS);
    if (Number.isFinite(e) && e > 0) return Math.max(1, Math.floor(e));
    return 80;
  };

  function pushHistory(line) {
    if (!line) return;
    if (history.length > 0 && history[history.length - 1] === line) return;
    history.push(line);
    while (history.length > histMax) history.shift();
    buffer._history = history.slice();
  }

  // ----- Non-TTY implementation -----

  function attachNonTty() {
    if (dataAttached) return;
    dataAttached = true;
    lineDecoder = new StringDecoder('utf8');
    const onData = (chunk) => {
      if (closed) return;
      try {
        let text;
        if (typeof chunk === 'string') text = chunk;
        else text = lineDecoder.write(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
        consumeText(text);
      } catch { /* ignore malformed stream data */ }
    };
    const onEnd = () => { if (!closed) finishNonTty(); };
    const onError = () => { if (!closed) finishNonTty(); };
    nonTtyListeners.push(['data', onData], ['end', onEnd], ['close', onEnd], ['error', onError]);
    for (const [ev, fn] of nonTtyListeners) input.on(ev, fn);
  }

  function consumeText(text) {
    pendingText += text;
    let idx;
    while ((idx = pendingText.indexOf('\n')) !== -1) {
      let line = pendingText.slice(0, idx);
      pendingText = pendingText.slice(idx + 1);
      if (line.endsWith('\r')) line = line.slice(0, -1);
      lineQueue.push(line);
    }
    deliver();
  }

  function finishNonTty() {
    if (inputEnded) return;
    inputEnded = true;
    try {
      if (lineDecoder) pendingText += lineDecoder.end();
    } catch { /* ignore */ }
    if (pendingText.length > 0) {
      let line = pendingText;
      pendingText = '';
      if (line.endsWith('\r')) line = line.slice(0, -1);
      lineQueue.push(line);
    }
    deliver();
  }

  function deliver() {
    while (waiters.length > 0) {
      const w = waiters.shift();
      if (lineQueue.length > 0) {
        w.resolve({ type: 'line', line: lineQueue.shift() });
      } else if (inputEnded) {
        w.resolve({ type: 'eof' });
      } else {
        waiters.unshift(w);
        break;
      }
    }
  }

  function readLineNonTty() {
    if (closed) return Promise.resolve({ type: 'eof' });
    if (lineQueue.length > 0) return Promise.resolve({ type: 'line', line: lineQueue.shift() });
    if (inputEnded) return Promise.resolve({ type: 'eof' });
    return new Promise((resolve) => { waiters.push({ resolve }); });
  }

  // ----- TTY implementation -----

  function attachTty() {
    if (dataAttached) return;
    dataAttached = true;
    decoder = createKeyDecoder(Boolean(palette));
    if (typeof input.setRawMode === 'function') {
      try { input.setRawMode(true); rawActive = true; } catch { rawActive = false; }
    }
    try { if (typeof input.resume === 'function') input.resume(); } catch { /* ignore */ }
    input.on('data', onTtyData);
    input.on('end', onTtyEnd);
    input.on('close', onTtyEnd);
    input.on('error', onTtyEnd);
  }

  let composing=false,stopping=false,draft=new LineBuffer()
  const queued=[]
  function paintDraft(){
    palette?.draft?.(draft.value,queued.length,stopping)
  }
  function stopTurn(){
    if(stopping)return
    stopping=true
    if(waiting)finishLine({type:'cancel'})
    interruptHandler?.()
    paintDraft()
  }
  let escTimer
  function onTtyData(chunk) {
    clearTimeout(escTimer)
    if(composing&&String(chunk)==='\x1b'){
      const current=draft
      escTimer=setTimeout(()=>{decoder.reset();if(composing&&draft===current)stopTurn()},45)
    }else if(dialog&&waiting&&String(chunk)==='\x1b'){
      const active=dialog
      escTimer=setTimeout(()=>{if(waiting&&dialog===active){decoder.reset();finishLine({type:'cancel'})}},45)
    }else if(palette&&waiting&&String(chunk)==='\x1b'&&currentPrompt==='❯ '){
      escTimer=setTimeout(()=>{decoder.reset();if(waiting&&currentPrompt==='❯ '){buffer.setValue('');renderLine()}},45)
    }
    if (closed) return;
    let actions;
    try {
      actions = decoder.feed(chunk);
    } catch {
      return;
    }
    for (const action of actions) handleAction(action);
  }

  function onTtyEnd() {
    if (closed) return;
    inputEnded = true;
    if (waiting && pendingResolve) {
      const resolve = pendingResolve;
      pendingResolve = null;
      waiting = false;
      try { if (output && typeof output.write === 'function') output.write('\r\x1b[K'); } catch { /* ignore */ }
      resolve({ type: 'eof' });
    }
  }

  function writeOut(s) {
    try { if (output && typeof output.write === 'function') output.write(s); } catch { /* ignore */ }
  }

  function renderLine() {
    const promptText = currentPrompt || '';
    if(dialog){
      const term=dialog.secret?'':buffer.value.toLowerCase()
      if(dialog.term!==term){dialog.index=0;dialog.term=term}
      dialog.filtered=dialog.rows?.filter(([a,b])=>(a+' '+b).toLowerCase().includes(term))??[]
      palette.dialog(dialog.title,dialog.filtered,dialog.index)
      palette.frame({dialog:true,promptText,shown:dialog.secret?(buffer.value?'••••••••':''):buffer.value,after:0})
      return
    }
    palette?.draw(promptText==='❯ '?buffer.value:'',columns());
    const promptW = palette?.frame?11:textWidth(promptText);
    const cols = columns();
    const chars = buffer._chars;
    const cur = buffer._cursor;
    const { start, end } = windowChars(chars, cur, promptW, cols);
    const shown = chars.slice(start, end).join('');
    let after = 0;
    for (let i = cur; i < end; i++) after += cpWidth(chars[i].codePointAt(0));
    if(palette?.frame){palette.frame({promptText,shown,after});return;}
    // Hide right-side content marker when the window doesn't reach the end? Keep simple.
    writeOut('\r\x1b[K' + promptText + shown);
    if (after > 0) writeOut('\x1b[' + after + 'D');
  }

  function clearLineDisplay() {
    writeOut('\r\x1b[K');
  }

  function printSuggestions(list) {
    clearLineDisplay();
    const cols = columns();
    const shown = list.slice(0, 40);
    for (const s of shown) {
      const str = String(s ?? '');
      if (textWidth(str) <= cols) writeOut(str + '\r\n');
      else writeOut(str.slice(0, Math.max(1, cols - 1)) + '\r\n');
    }
    if (list.length > shown.length) writeOut('...\r\n');
  }

  let currentPrompt = '';
  let dialog = null;

  function handleAction(action) {
    if (closed) return;
    if (!action || typeof action !== 'object') return;
    if(composing&&action.type==='ctrl-c'){stopTurn();return}
    if(action.type==='image'&&palette?.image&&!dialog&&((waiting&&currentPrompt==='❯ ')||(!waiting&&composing))){
      palette.image();return
    }
    if(composing&&!waiting){
      if(action.type==='enter'){
        const line=draft.value.trim()
        if(!line)return
        if(palette.attachment&&(/^\/attach(?:\s|$)/.test(line)||line==='/detach')){palette.attachment(line);draft=new LineBuffer();paintDraft();return}
        if(line.startsWith('/')){
          palette.warn('Send commands after the current turn. Ctrl+U clears the draft.')
          return
        }
        queued.push({type:'line',line,images:palette.takeImages?.()})
        pushHistory(line)
        draft=new LineBuffer()
      }else draft.apply(action)
      paintDraft()
      return
    }
    if (!waiting) {
      // Busy: only Ctrl+C reaches the interrupt handler; everything else is ignored.
      if (action.type === 'ctrl-c' && typeof interruptHandler === 'function') {
        try { interruptHandler(); } catch { /* handler errors are ignored */ }
      }
      return;
    }
    if(dialog?.rows){
      const rows=dialog.filtered;
      if(action.type==='up'||action.type==='down'){
        if(rows.length)dialog.index=(dialog.index+(action.type==='up'?-1:1)+rows.length)%rows.length;
        renderLine();return;
      }
      if(action.type==='enter'){
        const selected=rows[dialog.index];
        if(selected)finishLine({type:'line',line:selected[2]});
        return;
      }
    }
    if(palette&&currentPrompt==='❯ '){
      const picked=palette.key(action.type,buffer.value)
      if(picked!==undefined){
        if(picked.submit)return finishLine({type:'line',line:picked.value})
        buffer.setValue(picked.value);renderLine();return
      }
    }
    switch (action.type) {
      case 'enter': {
        finishLine({ type: 'line', line: buffer.value });
        break;
      }
      case 'ctrl-c': {
        finishLine({ type: 'cancel' });
        break;
      }
      case 'ctrl-d': {
        if (buffer.value.length === 0) finishLine({ type: 'eof' });
        break;
      }
      case 'ctrl-l': {
        writeOut('\x1b[2J\x1b[H');
        renderLine();
        break;
      }
      case 'tab': {
        if (typeof completer === 'function') {
          let res;
          try { res = completer(buffer.value, buffer.value.length); } catch { res = null; }
          if (res && typeof res === 'object' && typeof res.line === 'string') {
            const suggestions = Array.isArray(res.suggestions) ? res.suggestions : [];
            const changed = res.line !== buffer.value;
            buffer.setValue(res.line);
            const cur = Number.isFinite(Number(res.cursor)) ? Math.max(0, Math.min(buffer._chars.length, Math.trunc(Number(res.cursor)))) : buffer._chars.length;
            buffer._cursor = cur;
            if (!changed && suggestions.length > 1) {
              // Ambiguous: list candidates on their own lines, then redraw the prompt.
              printSuggestions(suggestions);
            }
            renderLine();
          }
        }
        break;
      }
      case 'ctrl-u': buffer.killToStart(); renderLine(); break;
      case 'ctrl-w': buffer.killWordBack(); renderLine(); break;
      case 'up': {
        const changed = buffer.historyPrev();
        if (changed) renderLine();
        break;
      }
      case 'down': {
        const changed = buffer.historyNext();
        if (changed) renderLine();
        break;
      }
      case 'char':
      case 'backspace':
      case 'delete':
      case 'left':
      case 'right':
      case 'home':
      case 'end': {
        buffer.apply(action);
        renderLine();
        break;
      }
      case 'ignore':
      default:
        break;
    }
  }

  function finishLine(result) {
    if (!waiting) return;
    const resolve = pendingResolve;
    pendingResolve = null;
    waiting = false;
    palette?.clear();
    if(palette?.frame){
      if(result.type==='line'&&currentPrompt==='❯ '){
        pushHistory(result.line)
        if(palette.draft&&result.line.trim()&&!result.line.trim().startsWith('/')){composing=true;result.images=palette.takeImages?.()}
      }
      buffer=new LineBuffer({history:history.slice()});
      if(resolve)resolve(result);return;
    }
    if (result.type === 'line') {
      const echoPrompt = currentPrompt || '';
      const line = result.line;
      // Echo the submitted line so the transcript reads naturally.
      writeOut('\r\x1b[K' + echoPrompt + line + '\r\n');
      pushHistory(line);
    } else {
      clearLineDisplay();
    }
    buffer = new LineBuffer({ history: history.slice() });
    if (resolve) resolve(result);
  }

  function readLineTty(promptText) {
    if (closed) return Promise.resolve({ type: 'eof' });
    attachTty();
    if (inputEnded) return Promise.resolve({ type: 'eof' });
    if (waiting && pendingResolve) {
      // Defensive: finish the previous wait as EOF.
      const prev = pendingResolve;
      pendingResolve = null;
      waiting = false;
      try { prev({ type: 'eof' }); } catch { /* ignore */ }
    }
    // Fresh buffer for the new line unless something was typed while idle (ignored anyway).
    buffer = new LineBuffer({ history: dialog?[]:history.slice() });
    if(promptText==='❯ '&&draft.value){buffer.setValue(draft.value);draft=new LineBuffer()}
    currentPrompt = typeof promptText === 'string' ? promptText : '';
    waiting = true;
    renderLine();
    return new Promise((resolve) => { pendingResolve = resolve; });
  }

  // Process-level SIGINT guard while raw mode is active (Chrome/old terminals).
  const onProcessSigint = () => {
    if (closed) return;
    if (waiting) {
      // Raw-mode terminals normally deliver Ctrl+C as a byte, but if a platform
      // still raises SIGINT while a line is being edited, treat it as cancel.
      finishLine({ type: 'cancel' });
    } else if (typeof interruptHandler === 'function') {
      try { interruptHandler(); } catch { /* ignore */ }
    }
  };

  function attachSigint() {
    if (typeof process !== 'undefined' && process && typeof process.on === 'function') {
      try { process.on('SIGINT', onProcessSigint); } catch { /* ignore */ }
    }
  }

  // ----- Public API -----

  const reader = {
    async prompt(title,rows=null,secret=false){
      if(!isTTY||!palette?.frame||!rawActive||waiting||dialog)throw Error('Interactive terminal required');
      dialog={title,rows,secret,index:0};
      try{
        const result=await readLineTty(title);
        return result.type==='line'?result.line:null;
      }finally{dialog=null;buffer=new LineBuffer();palette.clear()}
    },
    beginMessage(){composing=true;paintDraft()},
    endMessage(){composing=false;stopping=false;clearTimeout(escTimer);decoder?.reset()},
    get stopping(){return stopping},
    nextMessage(){return queued.shift()},
    cancelPrompt(){if(waiting&&currentPrompt!=='❯ ')finishLine({type:'cancel'})},
    repaint(){if(waiting)renderLine()},
    readLine(promptText = '') {
      if (isTTY) return readLineTty(promptText);
      attachNonTty();
      return readLineNonTty();
    },
    setInterruptHandler(fn) {
      interruptHandler = typeof fn === 'function' ? fn : null;
      if(stopping)interruptHandler?.();
      if (isTTY && interruptHandler && !dataAttached) attachTty();
    },
    close() {
      if (closed) return;
      closed = true;
      if (isTTY) {
        if (dataAttached) {
          try { input.removeListener('data', onTtyData); } catch { /* ignore */ }
          try { input.removeListener('end', onTtyEnd); } catch { /* ignore */ }
          try { input.removeListener('close', onTtyEnd); } catch { /* ignore */ }
          try { input.removeListener('error', onTtyEnd); } catch { /* ignore */ }
        }
        if (rawActive && typeof input.setRawMode === 'function') {
          try { input.setRawMode(false); } catch { /* ignore */ }
        }
        rawActive = false;
        if (typeof input.pause === 'function') { try { input.pause(); } catch { /* ignore */ } }
        if (typeof process !== 'undefined' && process && typeof process.removeListener === 'function') {
          try { process.removeListener('SIGINT', onProcessSigint); } catch { /* ignore */ }
        }
        if (waiting && pendingResolve) {
          const resolve = pendingResolve;
          pendingResolve = null;
          waiting = false;
          try { resolve({ type: 'eof' }); } catch { /* ignore */ }
        }
      } else {
        for (const [ev, fn] of nonTtyListeners) {
          try { input.removeListener(ev, fn); } catch { /* ignore */ }
        }
        nonTtyListeners.length = 0;
        lineQueue.length = 0;
        pendingText = '';
        inputEnded = true;
        while (waiters.length > 0) waiters.shift().resolve({ type: 'eof' });
      }
      interruptHandler = null;
    },
    get history() { return history.slice(); },
    get rawActive() { return rawActive; },
  };

  if (isTTY) attachSigint();
  return reader;
}

export default {
  createKeyDecoder,
  LineBuffer,
  completerFor,
  createLineReader,
};
