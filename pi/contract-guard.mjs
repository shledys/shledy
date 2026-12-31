// Shledy Pi 0.5.6 — High-precision public contract & event-handler guard.
// Pure, deterministic, linear-time, I/O-free, language-agnostic (GDScript, JS/TS, Python, Rust).
// Detects two high-confidence contract-break anti-patterns in unified diffs:
//   1. signal-subscription-replaced: an existing event/signal subscription is removed
//      and replaced by a newly introduced event/signal (or re-bound on the same handler).
//   2. handler-gated-on-new-signal: an existing event callback/handler is newly gated
//      behind a new internal flag that is only set truthy by a newly introduced signal
//      handler or cross-file dispatch wrapper, silently dropping direct/external calls.

const MAX_DIFF = 196608;
const MAX_LINES = 3000;
const MAX_FILES = 40;
const MAX_LINE = 4000;
const MAX_MESSAGE = 220;

const GENERIC_EMITTERS = new Set([
  'this', 'self', 'emitter', 'events', 'event', 'bus', 'node', 'signal', 'signals', 'manager',
]);

const HANDLER_NAME_RE = /^(?:_?on_[A-Za-z0-9_]+|handle[A-Z_][A-Za-z0-9_]*|[A-Za-z0-9_]+(?:Handler|Callback|Listener))$/;

function stripCode(raw) {
  const s = String(raw ?? '').trim();
  if (!s || /^(\/\/|#|\/\*|\*|--|<!--)/.test(s)) return '';
  let quote = '';
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    const n = s[i + 1];
    if (quote) {
      if (c === '\\') { i++; continue; }
      if (c === quote) quote = '';
      continue;
    }
    if (c === '"' || c === "'" || c === '`') { quote = c; continue; }
    if (c === '#') return s.slice(0, i).trim();
    if (c === '/' && n === '/') return s.slice(0, i).trim();
  }
  return s.trim();
}

function safeId(s, max = 36) {
  const t = String(s ?? '').replace(/[^A-Za-z0-9_$.:-]/g, '');
  return t.length > max ? t.slice(0, max - 1) + '~' : t;
}

function parseDiff(diffText) {
  const text = String(diffText ?? '').slice(0, MAX_DIFF);
  if (!text) return [];
  const lines = text.replace(/\r\n?/g, '\n').split('\n');
  if (lines.length > MAX_LINES + 1) lines.length = MAX_LINES;
  const files = [];
  const newFile = path => ({ path: path || '', added: [], removed: [], context: [], events: [], hunkCount: 0 });
  let cur = null;
  let hunk = -1;
  let inHunk = false;
  let sawHeader = false;
  const finish = () => {
    if (cur && (cur.added.length || cur.removed.length || cur.context.length)) files.push(cur);
    cur = null;
  };
  for (const line of lines) {
    if (line.startsWith('diff --git ')) {
      finish(); sawHeader = true; inHunk = false; hunk = -1;
      const m = / b\/(.+)$/.exec(line);
      cur = newFile(m ? m[1] : '');
      continue;
    }
    if (line.startsWith('+++ ')) {
      sawHeader = true; inHunk = false;
      let p = line.slice(4).split('\t')[0].trim();
      if (p.startsWith('"') && p.endsWith('"')) p = p.slice(1, -1);
      if (p.startsWith('b/')) p = p.slice(2);
      if (p === '/dev/null') continue;
      if (!cur || cur.hunkCount > 0) { finish(); cur = newFile(p); } else cur.path = p;
      continue;
    }
    if (line.startsWith('--- ')) { sawHeader = true; continue; }
    if (line.startsWith('@@')) {
      sawHeader = true;
      if (!cur) cur = newFile('');
      hunk = cur.hunkCount++;
      inHunk = true;
      continue;
    }
    if (!inHunk || !cur) continue;
    if (line.startsWith('\\')) continue;
    const c = line[0];
    let kind = '';
    if (c === '+') kind = '+';
    else if (c === '-') kind = '-';
    else if (c === ' ' || line === '') kind = ' ';
    else { inHunk = false; continue; }
    const body = kind === ' ' && line === '' ? '' : line.slice(1);
    if (body.length > MAX_LINE) continue;
    const row = { text: body, hunk };
    if (kind === '+') cur.added.push(row);
    else if (kind === '-') cur.removed.push(row);
    else cur.context.push(row);
    cur.events.push({ kind, text: body, hunk });
  }
  finish();
  if (sawHeader) return files.slice(0, MAX_FILES);
  const f = newFile('');
  for (const line of lines) {
    if (line.startsWith('+++') || line.startsWith('---')) continue;
    if (line.startsWith('+')) { const row = { text: line.slice(1), hunk: 0 }; f.added.push(row); f.events.push({ kind: '+', text: row.text, hunk: 0 }); }
    else if (line.startsWith('-')) { const row = { text: line.slice(1), hunk: 0 }; f.removed.push(row); f.events.push({ kind: '-', text: row.text, hunk: 0 }); }
  }
  return f.added.length || f.removed.length ? [f] : [];
}

function extractDeclaredOrEmittedEvents(raw) {
  const code = stripCode(raw);
  const out = [];
  if (!code) return out;
  let m = /^\s*signal\s+([A-Za-z_][A-Za-z0-9_]*)/.exec(code);
  if (m) out.push(m[1]);
  const stringEmits = [
    /emit_signal\s*\(\s*["']([A-Za-z_][\w.:-]*)["']/g,
    /\.emit\s*\(\s*["']([A-Za-z_][\w.:-]*)["']/g,
    /(?:^|[^\w$.])(?:emit|dispatch|dispatchEvent|publish|broadcast|trigger|notify|fire)\s*\(\s*["']([A-Za-z_][\w.:-]*)["']/g,
    /dispatchEvent\s*\(\s*new\s+[A-Za-z_$][\w$]*Event\s*\(\s*["']([A-Za-z_][\w.:-]*)["']/g,
  ];
  for (const re of stringEmits) {
    re.lastIndex = 0;
    while ((m = re.exec(code))) out.push(m[1]);
  }
  const masked = code.replace(/"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'/g, '""');
  const dotEmit = /(?:^|[^\w$.])([A-Za-z_][\w$]*)\.emit\s*\(/g;
  while ((m = dotEmit.exec(masked))) {
    if (!GENERIC_EMITTERS.has(m[1].toLowerCase())) out.push(m[1]);
  }
  return out;
}

function extractSubscriptions(raw) {
  const code = stripCode(raw);
  const out = [];
  if (!code) return out;
  // Form 1: obj.connect("event", handler) / .on("event", handler) / .addEventListener("event", handler) / .subscribe("event", handler)
  const strSub = /\.(?:connect|on|once|addEventListener|add_listener|subscribe|bind)\s*\(\s*["']([A-Za-z_][\w.:-]*)["']\s*(?:,\s*([A-Za-z_$][\w$.]*))?/g;
  let m;
  while ((m = strSub.exec(code))) {
    const handler = m[2] ? m[2].split('.').pop() : '';
    out.push({ event: m[1], handler });
  }
  // Form 2: Godot 4 signal.connect(handler) where signal is an identifier != generic object
  const masked = code.replace(/"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'/g, '""');
  const sigSub = /(?:\.|^|[^\w$.])([A-Za-z_][\w$]*)\.connect\s*\(\s*([A-Za-z_$][\w$.]*)/g;
  while ((m = sigSub.exec(masked))) {
    const sig = m[1];
    const arg = m[2];
    if (!arg || arg === '""' || GENERIC_EMITTERS.has(sig.toLowerCase())) continue;
    // Exclude obj.connect("str", ...) already matched above (arg would be "" after masking)
    out.push({ event: sig, handler: arg.split('.').pop() });
  }
  return out;
}

function parseFuncDefName(raw) {
  const code = stripCode(raw);
  if (!code || code.length > 400) return null;
  let m;
  if ((m = /^\s*(?:static\s+)?func\s+([A-Za-z_]\w*)\s*\(/.exec(code))) return m[1];
  if ((m = /^\s*(?:async\s+)?def\s+([A-Za-z_]\w*)\s*\(/.exec(code))) return m[1];
  if ((m = /^\s*(?:export\s+)?(?:default\s+)?(?:async\s+)?function\s*\*?\s*([A-Za-z_$][\w$]*)\s*\(/.exec(code))) return m[1];
  if ((m = /^\s*(?:export\s+)?(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*(?::[^=\n]+)?=\s*(?:async\s+)?\([^)]*\)\s*=>/.exec(code))) return m[1];
  if ((m = /^\s*(?:(?:public|private|protected|static|async|override)\s+)*([A-Za-z_$][\w$]*)\s*\([^)]*\)\s*(?::[^{}\n]+)?\{\s*$/.exec(code))) {
    if (!/^(?:if|for|while|switch|catch|with|else|do|try|function|constructor|return)$/.test(m[1])) return m[1];
  }
  return null;
}

function extractDeclaredBoolFlags(raw) {
  const code = stripCode(raw);
  const out = [];
  if (!code) return out;
  // var _flag: bool = false / var _flag = false / let _flag = false / this._flag = false / self._flag = False
  let m = /^\s*(?:var|let)\s+([A-Za-z_$][\w$]*)\s*(?::\s*(?:bool|boolean)\s*)?=\s*(?:false|False|0)\s*;?\s*$/.exec(code);
  if (m) out.push(m[1]);
  m = /(?:^|[^\w$.])(?:this|self)\.([A-Za-z_$][\w$]*)\s*(?::\s*(?:bool|boolean)\s*)?=\s*(?:false|False|0)\s*;?\s*$/.exec(code);
  if (m) out.push(m[1]);
  return out;
}

function extractSetTrueFlag(raw) {
  const code = stripCode(raw);
  if (!code) return null;
  const m = /(?:^|[^\w$.])(?:(?:this|self)\.)?([A-Za-z_$][\w$]*)\s*=\s*(?:true|True)\b/.exec(code);
  return m ? m[1] : null;
}

function extractGuardFlags(raw) {
  const code = stripCode(raw);
  const out = [];
  if (!code || !/^\s*(?:if|elif|else\s+if)\b/.test(code)) return out;
  // Match: if not _flag / if !_flag / if (!this._flag) / if _flag and / if (_flag && / if ... and obj._flag
  const re = /(?:^|[^\w$.])(?:not\s+|!\s*)?(?:[A-Za-z_$][\w$]*\.)?([A-Za-z_$][\w$]*)/g;
  let m;
  while ((m = re.exec(code))) {
    const id = m[1];
    if (/^(?:if|elif|else|and|or|not|true|false|True|False|null|None|undefined|return|var|let|const)$/.test(id)) continue;
    out.push(id);
  }
  return out;
}

/**
 * Analyze a unified diff for high-confidence public contract breaks.
 * Returns bounded array of { code, tier: 'review', confidence: 'high', message }.
 */
export function analyzeContractBreaks(diffText, taskText = '') {
  void taskText;
  try {
    if (typeof diffText !== 'string' || !diffText) return [];
    const files = parseDiff(diffText);
    if (!files.length) return [];

    const findings = [];
    const seenCodes = new Set();
    const push = (code, message) => {
      if (seenCodes.has(code)) return;
      seenCodes.add(code);
      findings.push({
        code,
        tier: 'review',
        confidence: 'high',
        message: String(message).replace(/[\x00-\x1f\x7f]+/g, ' ').trim().slice(0, MAX_MESSAGE),
      });
    };

    // Pass 1: collect newly declared/emitted events and newly declared boolean flags across all files.
    const remEvents = new Set();
    const addEvents = new Set();
    const remFlags = new Set();
    const newBoolFlags = new Set();
    const addedSubsByFile = new Map();
    const removedSubsByFile = new Map();
    const allReferencedCallbacks = new Set();

    for (const f of files) {
      const aSubs = [];
      const rSubs = [];
      for (const r of f.removed) {
        for (const ev of extractDeclaredOrEmittedEvents(r.text)) remEvents.add(ev);
        for (const fl of extractDeclaredBoolFlags(r.text)) remFlags.add(fl);
        for (const s of extractSubscriptions(r.text)) {
          rSubs.push(s);
          if (s.handler) allReferencedCallbacks.add(s.handler);
        }
      }
      for (const r of f.context) {
        for (const s of extractSubscriptions(r.text)) {
          if (s.handler) allReferencedCallbacks.add(s.handler);
        }
      }
      for (const r of f.added) {
        for (const ev of extractDeclaredOrEmittedEvents(r.text)) addEvents.add(ev);
        for (const fl of extractDeclaredBoolFlags(r.text)) newBoolFlags.add(fl);
        for (const s of extractSubscriptions(r.text)) {
          aSubs.push(s);
          if (s.handler) allReferencedCallbacks.add(s.handler);
        }
      }
      addedSubsByFile.set(f, aSubs);
      removedSubsByFile.set(f, rSubs);
    }

    const newEvents = new Set([...addEvents].filter(ev => !remEvents.has(ev)));
    for (const fl of remFlags) newBoolFlags.delete(fl);

    // Rule A: signal-subscription-replaced
    for (const f of files) {
      const rSubs = removedSubsByFile.get(f) || [];
      const aSubs = addedSubsByFile.get(f) || [];
      if (!rSubs.length || !aSubs.length) continue;
      const addedEventNames = new Set(aSubs.map(s => s.event));
      for (const oldSub of rSubs) {
        if (addedEventNames.has(oldSub.event)) continue; // existing subscription still preserved
        const replacement = aSubs.find(newSub =>
          newSub.event !== oldSub.event && (
            newEvents.has(newSub.event) ||
            (oldSub.handler && newSub.handler && oldSub.handler === newSub.handler)
          )
        );
        if (replacement) {
          push(
            'signal-subscription-replaced',
            `Replaced existing subscription to ${safeId(oldSub.event)} with ${safeId(replacement.event)}; external callers emitting ${safeId(oldSub.event)} will no longer trigger the handler. Keep ${safeId(oldSub.event)} connected and filter/track within the existing handler.`
          );
          break;
        }
      }
    }

    // Rule B: handler-gated-on-new-signal
    if (newBoolFlags.size > 0) {
      // Collect callbacks connected to newly introduced events in added lines.
      const newSignalCallbacks = new Set();
      for (const f of files) {
        for (const sub of addedSubsByFile.get(f) || []) {
          if (newEvents.has(sub.event) && sub.handler) newSignalCallbacks.add(sub.handler);
        }
      }

      // Track per-file function definitions (existing vs newly added) and where each new flag is set true.
      const flagSetInNewSignalHandler = new Map(); // flag -> source label
      const flagSetInExistingFunc = new Set();
      const flagSetInOtherFile = new Map(); // flag -> file path where set true
      const flagDeclaredInFile = new Map(); // flag -> file path

      for (const f of files) {
        for (const r of f.added) {
          for (const fl of extractDeclaredBoolFlags(r.text)) {
            if (newBoolFlags.has(fl) && !flagDeclaredInFile.has(fl)) flagDeclaredInFile.set(fl, f.path);
          }
        }
        const existingFuncs = new Set();
        const addedFuncs = new Set();
        for (const r of f.removed) { const fn = parseFuncDefName(r.text); if (fn) existingFuncs.add(fn); }
        for (const r of f.context) { const fn = parseFuncDefName(r.text); if (fn) existingFuncs.add(fn); }
        for (const r of f.added) { const fn = parseFuncDefName(r.text); if (fn && !existingFuncs.has(fn)) addedFuncs.add(fn); }

        let curFunc = '';
        let curIsNewFunc = false;
        for (const ev of f.events) {
          const fn = parseFuncDefName(ev.text);
          if (fn) {
            curFunc = fn;
            curIsNewFunc = ev.kind === '+' && addedFuncs.has(fn);
            continue;
          }
          if (ev.kind !== '+') continue;
          const setFlag = extractSetTrueFlag(ev.text);
          if (!setFlag || !newBoolFlags.has(setFlag)) continue;
          if (curIsNewFunc && newSignalCallbacks.has(curFunc)) {
            flagSetInNewSignalHandler.set(setFlag, curFunc);
          } else if (flagDeclaredInFile.get(setFlag) === f.path && files.length >= 2) {
            // Flag declared and set true in emitter file (e.g. _pushing_batch = true)
            flagSetInOtherFile.set(setFlag, f.path);
          } else {
            flagSetInExistingFunc.add(setFlag);
          }
        }
      }

      // Now check if any existing callback/handler is gated on a flag that is ONLY set by a new signal handler or cross-file emitter flag.
      for (const f of files) {
        const existingFuncs = new Set();
        for (const r of f.removed) { const fn = parseFuncDefName(r.text); if (fn) existingFuncs.add(fn); }
        for (const r of f.context) { const fn = parseFuncDefName(r.text); if (fn) existingFuncs.add(fn); }

        let curFunc = '';
        let curIsExistingHandler = false;
        for (const ev of f.events) {
          const fn = parseFuncDefName(ev.text);
          if (fn) {
            curFunc = fn;
            curIsExistingHandler = existingFuncs.has(fn) && (HANDLER_NAME_RE.test(fn) || allReferencedCallbacks.has(fn));
            continue;
          }
          if (ev.kind !== '+' || !curIsExistingHandler) continue;
          const guardIds = extractGuardFlags(ev.text);
          for (const gid of guardIds) {
            if (!newBoolFlags.has(gid)) continue;
            if (flagSetInExistingFunc.has(gid)) continue;
            const viaNewHandler = flagSetInNewSignalHandler.get(gid);
            const viaOtherFile = flagSetInOtherFile.get(gid);
            if (viaNewHandler) {
              push(
                'handler-gated-on-new-signal',
                `Existing handler ${safeId(curFunc)}() is now gated on new flag ${safeId(gid)} set only by new signal handler ${safeId(viaNewHandler)}(); direct callers of the existing public event will be ignored. Keep existing callbacks self-contained.`
              );
              break;
            }
            if (viaOtherFile && viaOtherFile !== f.path) {
              push(
                'handler-gated-on-new-signal',
                `Existing handler ${safeId(curFunc)}() is now gated on new cross-file flag ${safeId(gid)}; direct callers of the existing public event will be ignored. Keep existing callbacks self-contained.`
              );
              break;
            }
          }
          if (seenCodes.has('handler-gated-on-new-signal')) break;
        }
      }
    }

    return findings;
  } catch {
    return [];
  }
}
