// Shledy 0.11.4 Mechanism 1: Local cross-file contract verification over authorized snapshots
// and virtual diffs. Reuses the Rust R03 index (with bounded JS fallback).
// Blocks ONLY proven contract/permission violations; emits concise, specific witnesses
// (path:line + condition) for high-signal risks, and marks unknown semantics as uncertain.
// Never executes candidate code and never presents heuristics as test execution.

import {createHash} from 'node:crypto';
import {decodeBytes} from '../../dist/src/workspace/policy.js';
import {nativeTools} from '../core-086/intelligence.mjs';

const CODE_RE = /\.(?:[cm]?[jt]sx?|pyw?|rs|go|gd|cs|java|cpp|cc|cxx|h|hpp)$/i;
const MAX_FILES = 256;
const MAX_FILE_BYTES = 512 * 1024;
const MAX_TOTAL_BYTES = 6 * 1024 * 1024;

const sha = s => createHash('sha256').update(s).digest('hex').slice(0, 16);

function toText(v) {
  if (typeof v === 'string') return v;
  if (Buffer.isBuffer(v)) {
    try { return decodeBytes(v).text; }
    catch { return v.toString('utf8'); }
  }
  return '';
}

function lineOf(text, index) {
  let ln = 1;
  for (let i = 0; i < index && i < text.length; i++) if (text.charCodeAt(i) === 10) ln++;
  return ln;
}

function snippetAt(text, line, radius = 2) {
  const rows = text.split(/\r?\n/);
  if (!line || line < 1 || line > rows.length) return '';
  const a = Math.max(0, line - 1 - radius);
  const b = Math.min(rows.length, line + radius);
  return rows.slice(a, b).map((l, i) => `${a + i + 1} ${l.slice(0, 140)}`).join('\n');
}

function buildSnapshotList(map) {
  const out = [];
  let total = 0;
  for (const [path, val] of map) {
    if (!CODE_RE.test(path) || out.length >= MAX_FILES) continue;
    const text = toText(val);
    const bytes = Buffer.byteLength(text, 'utf8');
    if (bytes > MAX_FILE_BYTES || total + bytes > MAX_TOTAL_BYTES) continue;
    total += bytes;
    out.push({ path, revision: sha(text), text });
  }
  return out;
}

/**
 * Safe bounded JS fallback when the native Rust addon is unavailable.
 * Checks JS/TS/Python named imports against removed exports in changed sibling files.
 */
function fallbackAnalyzeContract(beforeList, afterList, changed) {
  const changedSet = new Set(changed);
  const beforeMap = new Map(beforeList.map(x => [x.path, x.text]));
  const afterMap = new Map(afterList.map(x => [x.path, x.text]));
  const exportsOf = (text, path) => {
    const set = new Set();
    if (/\.[cm]?[jt]sx?$/.test(path)) {
      for (const m of text.matchAll(/\bexport\s+(?:default\s+)?(?:async\s+)?(?:function|class|const|let|var|type|interface|enum)\s+([A-Za-z_$][\w$]*)/g)) {
        set.add(m[1]);
      }
      for (const m of text.matchAll(/\bexport\s*\{([^}]+)\}/g)) {
        for (const part of m[1].split(',')) {
          const toks = part.trim().split(/\s+as\s+/);
          const name = (toks[1] ?? toks[0])?.trim();
          if (name) set.add(name);
        }
      }
    } else if (/\.pyw?$/.test(path)) {
      for (const m of text.matchAll(/^(?:async\s+)?(?:def|class)\s+([A-Za-z_]\w*)/gm)) set.add(m[1]);
    }
    return set;
  };
  const removedByFile = new Map();
  const afterExportsByFile = new Map();
  for (const p of changedSet) {
    const bEx = exportsOf(beforeMap.get(p) ?? '', p);
    const aEx = exportsOf(afterMap.get(p) ?? '', p);
    afterExportsByFile.set(p, aEx);
    const rem = new Set([...bEx].filter(x => !aEx.has(x)));
    if (rem.size) removedByFile.set(p, rem);
  }
  const brokenImports = [];
  for (const [p, text] of afterMap) {
    if (!/\.[cm]?[jt]sx?$/.test(p)) continue;
    const dir = p.includes('/') ? p.slice(0, p.lastIndexOf('/')) : '';
    for (const m of text.matchAll(/import\s*\{([^}]+)\}\s*from\s*['"](\.[^'"]+)['"]/g)) {
      const spec = m[2];
      const parts = (dir ? dir.split('/') : []).concat(spec.split('/'));
      const norm = [];
      for (const seg of parts) {
        if (!seg || seg === '.') continue;
        if (seg === '..') norm.pop();
        else norm.push(seg);
      }
      const base = norm.join('/');
      const target = [base, base + '.js', base + '.ts', base + '.mjs'].find(c => afterMap.has(c));
      if (!target || !changedSet.has(target)) continue;
      const targetText = afterMap.get(target) ?? '';
      if (targetText.includes('export *')) continue;
      const afterEx = afterExportsByFile.get(target) ?? new Set();
      const rem = removedByFile.get(target) ?? new Set();
      for (const rawItem of m[1].split(',')) {
        const sym = rawItem.trim().split(/\s+as\s+/)[0]?.trim();
        if (!sym || afterEx.has(sym)) continue;
        if (rem.has(sym) || !targetText.includes(sym)) {
          brokenImports.push({
            code: 'BROKEN_IMPORT',
            path: p,
            line: lineOf(text, m.index),
            symbol: sym,
            targetPath: target,
            wasRemoved: rem.has(sym),
          });
        }
      }
    }
  }
  return {
    ok: true,
    backend: 'fallback',
    changedApis: [],
    brokenImports,
    arityMismatches: [],
    dependencies: [],
    uncertain: [{ reason: 'native-unavailable-js-fallback' }],
  };
}

/**
 * Witness 1: Wrapper vs shared implementation empty-input divergence.
 * Triggers when the prompt specifies empty-input identity/behavior AND consistency between a wrapper
 * and a shared lower-level write/feed/update method, while the shared method mutates state without
 * an empty-input guard (or only the wrapper guards empty input).
 */
function checkWrapperSharedEmptyInput(prompt, afterTextMap, changed) {
  const mentionsEmpty = /(?:пуст\p{L}*\s+(?:срез|ввод|массив|буфер|строк)|empty\s+(?:slice|input|bytes|buffer|array|string)|&\[\])/iu.test(prompt);
  const mentionsEquiv = /(?:согласован|эквивалент|равен|тот\s+же\s+результат|consistent|equivalent|same\s+result|match(?:es)?)/iu.test(prompt);
  if (!mentionsEmpty || !mentionsEquiv) return [];

  const risks = [];
  for (const path of changed) {
    const code = afterTextMap.get(path) ?? '';
    if (path.endsWith('.rs')) {
      // Find any `fn write(&mut self, bytes: &[u8])` (or similar slice-taking shared method)
      const writeMatch = /\bfn\s+(write|feed|update|absorb|push_bytes|write_bytes)\s*\(\s*&mut\s+self\s*,\s*(\w+)\s*:\s*&\[u8\]\s*\)\s*\{([\s\S]{1,420}?)\n\s*\}/m.exec(code);
      if (writeMatch) {
        const [, fnName, argName, body] = writeMatch;
        const hasEmptyGuard = new RegExp(`\\b${argName}\\.is_empty\\s*\\(\\s*\\)|\\b${argName}\\.len\\s*\\(\\s*\\)\\s*==\\s*0\\b|\\bmatch\\s+${argName}\\b`).test(body);
        const mutatesState = /\bself\.\w+\s*\(|\bself\.\w+\s*=/.test(body);
        // Check if a wrapper in the same file calls this shared method (e.g. `Hasher::write` or `.write(`)
        const calledByWrapper = new RegExp(`(?:Hasher::${fnName}|\\.${fnName})\\s*\\(`).test(code);
        if (!hasEmptyGuard && mutatesState && calledByWrapper) {
          const line = lineOf(code, writeMatch.index);
          risks.push({
            code: 'wrapper-shared-empty-input',
            path,
            line,
            condition: `Shared method '${fnName}(&mut self, ${argName}: &[u8])' mutates state unconditionally on empty &[], whereas the contract requires empty-input identity and equivalence between wrapper and '${fnName}'. Guard empty input in '${fnName}' rather than only in the wrapper.`,
            snippet: snippetAt(code, line, 2),
          });
        }
      }
    } else if (/\.(?:go|[cm]?[jt]sx?|pyw?)$/.test(path)) {
      // General check for wrapper guarding empty input while delegating to a shared method without an empty guard
      const wrapperGuard = /(?:if\s*\(\s*(?:len\((\w+)\)\s*==\s*0|(\w+)\.length\s*===\s*0|not\s+(\w+))\s*\)|if\s+len\((\w+)\)\s*==\s*0)/m.exec(code);
      if (wrapperGuard) {
        const arg = wrapperGuard[1] || wrapperGuard[2] || wrapperGuard[3] || wrapperGuard[4];
        const afterGuard = code.slice(wrapperGuard.index, wrapperGuard.index + 320);
        const callMatch = new RegExp(`\\.(write|feed|update|absorb|process)\\s*\\(\\s*${arg}\\b`).exec(afterGuard);
        if (callMatch) {
          const method = callMatch[1];
          const defRe = new RegExp(`(?:func\\s+\\([^)]+\\)\\s+${method}|def\\s+${method}|${method}\\s*\\([^)]*\\)\\s*\\{)([\\s\\S]{1,360}?)\\n\\s*\\}`, 'm');
          const dm = defRe.exec(code);
          if (dm && !new RegExp(`\\.length\\s*===\\s*0|len\\([^)]+\\)\\s*==\\s*0|if\\s+not\\s+`).test(dm[1])) {
            const line = lineOf(code, dm.index);
            risks.push({
              code: 'wrapper-shared-empty-input',
              path,
              line,
              condition: `Wrapper guards empty input, but shared '${method}' does not; callers invoking '${method}' directly on empty input will diverge from the wrapper.`,
              snippet: snippetAt(code, line, 2),
            });
          }
        }
      }
    }
  }
  return risks;
}

/**
 * Witness 2: Cross-file `undefined` vs `null` propagation (e.g. a shared normalizer allows `null`
 * to mean omitted/unbounded while a consumer module requires a strict positive integer / non-null).
 */
function checkNullVsUndefinedPropagation(afterTextMap, changed) {
  const risks = [];
  // 1. Find helper functions in changed files that map `null` -> omitted/null sentinel.
  const nullPermissiveHelpers = new Map();
  for (const path of changed) {
    if (!/\.[cm]?[jt]sx?$/.test(path)) continue;
    const code = afterTextMap.get(path) ?? '';
    const fnRe = /\bexport\s+function\s+([A-Za-z_$][\w$]*)\s*\(\s*([A-Za-z_$][\w$]*)\s*\)\s*\{([\s\S]{1,420}?)\}/g;
    let m;
    while ((m = fnRe.exec(code)) !== null) {
      const [, fnName, param, body] = m;
      const acceptsNull = new RegExp(
        `\\b${param}\\s*===\\s*undefined\\s*\\|\\|\\s*${param}\\s*===\\s*null\\b|\\b${param}\\s*===\\s*null\\s*\\|\\|\\s*${param}\\s*===\\s*undefined\\b|\\b${param}\\s*==\\s*null\\b`
      ).test(body);
      const validatesPositive = /Number\.isInteger\s*\([^)]*\)|<\s*1\b|<=\s*0\b/.test(body);
      if (acceptsNull && validatesPositive) {
        nullPermissiveHelpers.set(fnName, { path, line: lineOf(code, m.index), param });
      }
    }
  }
  if (!nullPermissiveHelpers.size) return risks;

  // 2. Check consumer files that enforce strict positive integer in their factory/constructor
  //    yet delegate an option property through a null-permissive helper!
  for (const path of changed) {
    if (!/\.[cm]?[jt]sx?$/.test(path)) continue;
    const code = afterTextMap.get(path) ?? '';
    // Does this file strictly validate a positive integer option (>= 1) directly (rejecting null)?
    const strictCheck = /if\s*\([^)]*(?:!Number\.isInteger\(\s*([A-Za-z_$][\w$]*)\s*\)|([A-Za-z_$][\w$]*)\s*<\s*1)[^)]*\)\s*(?:\{[^}]*)?throw\s+new\s+TypeError/m.exec(code);
    if (!strictCheck) continue;
    const strictVar = strictCheck[1] || strictCheck[2];
    for (const [helperName, helperInfo] of nullPermissiveHelpers) {
      if (helperInfo.path === path) continue;
      const callRe = new RegExp(`\\b${helperName}\\s*\\(\\s*([\\w.]+)\\s*\\)`, 'g');
      let cm;
      while ((cm = callRe.exec(code)) !== null) {
        const argExpr = cm[1];
        // Specifically suspicious when consumer passes `options.<strictVar>` into null-permissive normalizer
        if (argExpr.endsWith('.' + strictVar) || argExpr === strictVar) {
          const line = lineOf(code, cm.index);
          risks.push({
            code: 'null-vs-undefined-propagation',
            path,
            line,
            condition: `'${path}:${line}' passes '${argExpr}' to '${helperName}' (from '${helperInfo.path}'), which treats null as omitted/unbounded, while this module enforces strict positive integer validation on '${strictVar}'. Verify whether null must throw TypeError instead of disabling the bound.`,
            snippet: snippetAt(code, line, 2),
          });
        }
      }
    }
  }
  return risks;
}

/**
 * Witness 3: Flat shared-Map namespace prefix collision when empty namespace `""` yields `prefix === ""`.
 */
function checkEmptyPrefixNamespaceLeak(afterTextMap, changed) {
  const risks = [];
  for (const path of changed) {
    if (!/\.[cm]?[jt]sx?$/.test(path)) continue;
    const code = afterTextMap.get(path) ?? '';
    // Must be an in-memory shared backend (WeakMap/Map) with optional empty namespace prefix `ns ? `${ns}:` : ""`
    const hasSharedMap = /\bnew\s+WeakMap\s*\(/.test(code) && /\bnew\s+Map\s*\(/.test(code);
    const hasEmptyPrefix = /const\s+(\w*prefix\w*)\s*=\s*\w+\s*\?\s*(?:`\$\{\w+\}:`|\w+\s*\+\s*['"]:['"])\s*:\s*['"]["']/i.exec(code);
    if (!hasSharedMap || !hasEmptyPrefix) continue;
    const prefixVar = hasEmptyPrefix[1];
    // Check if keys/clear iterate over the shared map checking `.startsWith(prefixVar)`
    const leakUse = new RegExp(`\\.startsWith\\(\\s*${prefixVar}\\s*\\)`).exec(code);
    // Skip if the code actually isolates per-namespace Maps (`state.get(namespace)` / `backend.get(ns)`)
    const perNamespaceMap = /\.get\(\s*(?:namespace|ns)\s*\)/.test(code);
    if (leakUse && !perNamespaceMap) {
      const line = lineOf(code, leakUse.index);
      risks.push({
        code: 'empty-prefix-namespace-leak',
        path,
        line,
        condition: `Shared in-memory Map uses '${prefixVar} = ns ? ns + ":" : ""' and filters with '.startsWith(${prefixVar})'. When namespace is "", '${prefixVar}' is "", so keys()/clear()/get() leak entries from non-empty namespaces ("auth:k".startsWith("") is true). Isolate namespaces with separate per-namespace Maps or unambiguous framing.`,
        snippet: snippetAt(code, line, 2),
      });
    }
  }
  return risks;
}

/**
 * Witness 4: Stateful persistence & recovery invariants (pre-persist mutation, unvalidated callable
 * handler map, unchecked state machine transitions).
 */
function checkStatefulPersistenceInvariants(prompt, afterTextMap, changed) {
  const risks = [];
  const wantsAtomicFailSafe = /(?:неуспешн\p{L}*\s+вызов|состояние\s+и\s+файл\s+не\s+меня|атомарн|unchanged\s+on\s+(?:error|failure)|atomic(?:ally)?|rollback|recover|возобнов|контрольн\p{L}*\s+точк)/iu.test(prompt);
  const wantsCallableMap = /(?:callable|вызываем|action\s*(?:→|->)\s*callable)/iu.test(prompt);

  for (const path of changed) {
    if (!/\.pyw?$/.test(path)) continue;
    const code = afterTextMap.get(path) ?? '';

    // 4a. Unvalidated handler/callback mapping in __init__
    if (wantsCallableMap) {
      const initMatch = /def\s+__init__\s*\([^)]*handlers[^)]*\):([\s\S]{1,1200}?)(?=\n    def\s|\nclass\s|$)/.exec(code);
      if (initMatch) {
        const initBody = initMatch[1];
        const copiesDict = /\bdict\(\s*handlers(?:\s+or\s+\{\})?\s*\)|\bhandlers\.copy\(\)/.test(initBody);
        const checksCallable = /\bcallable\s*\(/.test(initBody);
        if (copiesDict && !checksCallable) {
          const line = lineOf(code, initMatch.index);
          risks.push({
            code: 'unvalidated-callback-map',
            path,
            line,
            condition: `'__init__' accepts 'handlers' dict without verifying each entry is callable (and keys are valid strings) as required by the contract.`,
            snippet: snippetAt(code, line, 3),
          });
        }
      }
    }

    // 4b. Pre-persistence in-memory mutation of self._state without copy-then-commit or rollback
    if (wantsAtomicFailSafe) {
      const mutBeforePersist = /self\._state\[[^\n]+\](?:\[[^\n]+\])*\s*=[^\n]+\n\s*self\._(?:persist|save)\(\s*\)/.exec(code);
      const hasCommitSwap = /def\s+_commit\s*\(/.test(code) || /state\s*=\s*copy\.deepcopy\(\s*self\._state\s*\)/.test(code);
      if (mutBeforePersist && !hasCommitSwap) {
        const line = lineOf(code, mutBeforePersist.index);
        risks.push({
          code: 'pre-persist-mutation',
          path,
          line,
          condition: `'self._state' is mutated in place before persistence ('_persist'). If saving to disk fails, in-memory state becomes inconsistent with storage. Mutate a copy and swap 'self._state' only after save succeeds (or roll back on error).`,
          snippet: snippetAt(code, line, 2),
        });
      }
    }

    // 4c. State-machine recovery method (`status == "running"`) that doesn't reject unknown statuses
    const runningBranch = /if\s+status\s*==\s*['"]running['"]\s*:([\s\S]{1,1800}?)\n[ \t]+for\s+\w+\s+in\s+[^\n]+:/.exec(code);
    if (runningBranch) {
      const segment = runningBranch[1];
      const checksAllowed = /elif\s+status\s+not\s+in\b|if\s+status\s+not\s+in\b/.test(segment);
      if (!checksAllowed) {
        const line = lineOf(code, runningBranch.index);
        risks.push({
          code: 'unchecked-state-transition',
          path,
          line,
          condition: `State dispatch handles terminal statuses and 'running', then proceeds into execution without rejecting unexpected/unknown statuses with an invalid-state error.`,
          snippet: snippetAt(code, line, 2),
        });
      }
    }
  }
  return risks;
}

/**
 * Witness 5: Python cache-key / hashability / `bool` vs `int` collision & mutable container closure aliasing.
 */
function checkPythonCacheKeyContract(prompt, afterTextMap, changed) {
  const risks = [];
  const wantsCacheable = /(?:is_cacheable|кешируем|cacheable|устойчив\p{L}*\s+хеш|stable\s+hash|query\s+cache|кеш\p{L}*\s+запрос)/iu.test(prompt);
  if (!wantsCacheable) return risks;

  for (const path of changed) {
    if (!/\.pyw?$/.test(path)) continue;
    const code = afterTextMap.get(path) ?? '';
    // Look for a newly added/changed method building a hashval tuple using a container freeze helper
    const freezeFn = /def\s+(_freeze\w*)\s*\(\s*(\w+)[^)]*\)\s*(?:->[^:]+)?:\s*([\s\S]{1,1200}?)(?=\ndef\s|\nclass\s|$)/.exec(code);
    if (freezeFn) {
      const [, fnName, , body] = freezeFn;
      // Check if bool vs int collision is guarded (e.g. checking isinstance(value, bool) or tagging type(value))
      const tagsBool = /isinstance\(\s*\w+\s*,\s*bool\s*\)|type\(\s*\w+\s*\)/.test(body);
      if (!tagsBool) {
        const line = lineOf(code, freezeFn.index);
        risks.push({
          code: 'python-bool-int-hash-collision',
          path,
          line,
          condition: `'${fnName}' freezes container types but returns scalar values untagged; in Python bool is a subclass of int (True == 1, False == 0, identical hashes), so cached queries for True vs 1 or False vs 0 collide in equality and dict/cache lookups.`,
          snippet: snippetAt(code, line, 2),
        });
      }
    }
    // Check if a method both freezes a mutable argument AND closes over the raw uncopied parameter in `def test(value):`
    const methodRe = /def\s+(\w+)\s*\(\s*self\s*,\s*(\w+)[^)]*\)\s*(?:->[^:]+)?:\s*([\s\S]{1,1800}?)(?=\n    def\s|\nclass\s|$)/g;
    let mm;
    while ((mm = methodRe.exec(code)) !== null) {
      const [, mName, param, body] = mm;
      if (!/(?:_freeze\w*|freeze\w*)\s*\(\s*/.test(body)) continue;
      const freezesParam = new RegExp(`(?:_freeze\\w*|freeze)\\s*\\(\\s*${param}\\b`).test(body);
      const snapshotsParam = new RegExp(`\\b${param}\\s*=\\s*(?:copy\\.deepcopy|deepcopy|list|tuple|dict|frozenset)\\(`).test(body);
      const closesOverRaw = new RegExp(`def\\s+test\\b[\\s\\S]{1,500}\\b${param}\\b`).test(body);
      if (freezesParam && closesOverRaw && !snapshotsParam) {
        const line = lineOf(code, mm.index);
        risks.push({
          code: 'mutable-arg-cache-aliasing',
          path,
          line,
          condition: `Method '${mName}' freezes '${param}' for the cache key, but the predicate closure captures the live mutable '${param}' without copying; mutating a passed list/dict/set after construction changes predicate behavior while keeping the old cache key.`,
          snippet: snippetAt(code, line, 2),
        });
      }
    }
  }
  return risks;
}

/**
 * Witness 6: Options plain-object validation parity across exported JS/TS factory functions.
 */
function checkOptionsValidationParity(prompt, afterTextMap, changed) {
  const risks = [];
  const wantsPlainObj = /\bplain\s+object\b/i.test(prompt);
  if (!wantsPlainObj || changed.length < 2) return risks;

  // Check if the patch itself defines/imports `isPlainObject` and uses it on method options
  let usesPlainObjCheck = false;
  for (const path of changed) {
    if (/\.[cm]?[jt]sx?$/.test(path) && /\bisPlainObject\s*\(/.test(afterTextMap.get(path) ?? '')) {
      usesPlainObjCheck = true;
      break;
    }
  }
  if (!usesPlainObjCheck) return risks;

  for (const path of changed) {
    if (!/\.[cm]?[jt]sx?$/.test(path)) continue;
    const code = afterTextMap.get(path) ?? '';
    const factoryRe = /export\s+function\s+(create[A-Z]\w*)\s*\(\s*\{[^}]+\}\s*=\s*\{\}\s*\)/g;
    let m;
    while ((m = factoryRe.exec(code)) !== null) {
      const line = lineOf(code, m.index);
      risks.push({
        code: 'options-validation-parity',
        path,
        line,
        condition: `Exported factory '${m[1]}({ ... } = {})' destructures options directly without checking 'isPlainObject(options)', so non-plain values like strings, numbers, or arrays silently behave like '{}' instead of throwing TypeError.`,
        snippet: snippetAt(code, line, 1),
      });
    }
  }
  return risks.slice(0, 2);
}

/**
 * Run Mechanism 1 local cross-file contract analysis over authorized before/after snapshots.
 */
export function analyzePatchContract({ prompt = '', before, after, changed, native = nativeTools() }) {
  const beforeList = buildSnapshotList(before);
  const afterList = buildSnapshotList(after);
  const changedCode = changed.filter(p => CODE_RE.test(p));
  if (!changedCode.length) {
    return {
      status: 'clean',
      backend: native?.analyzeContract ? 'rust' : 'fallback',
      proven: [],
      risks: [],
      uncertain: [],
      apiMap: { changedCount: 0, edgeCount: 0, changedApis: [], dependencies: [] },
    };
  }

  let graph;
  if (native?.analyzeContract) {
    graph = native.analyzeContract({ before: beforeList, after: afterList, changed: changedCode });
  }
  if (!graph || !graph.ok) {
    graph = fallbackAnalyzeContract(beforeList, afterList, changedCode);
  }

  const proven = [];
  for (const bi of graph.brokenImports ?? []) {
    proven.push({
      code: bi.code === 'DANGLING_CALLER' ? 'dangling-caller' : 'broken-import',
      path: bi.path,
      line: bi.line,
      message: `${bi.path}:${bi.line} imports/calls '${bi.symbol}' from '${bi.targetPath}', which is no longer exported after this patch.`,
    });
  }
  for (const am of graph.arityMismatches ?? []) {
    const exp = am.expectedMax == null
      ? `>= ${am.expectedMin}`
      : am.expectedMin === am.expectedMax
        ? `${am.expectedMin}`
        : `${am.expectedMin}..${am.expectedMax}`;
    proven.push({
      code: 'arity-mismatch',
      path: am.path,
      line: am.line,
      message: `${am.path}:${am.line} calls '${am.symbol}' with ${am.actual} arg(s), but '${am.defPath}:${am.defLine}' expects ${exp}.`,
    });
  }

  const afterTextMap = new Map(afterList.map(x => [x.path, x.text]));
  const risks = [
    ...checkWrapperSharedEmptyInput(prompt, afterTextMap, changedCode),
    ...checkNullVsUndefinedPropagation(afterTextMap, changedCode),
    ...checkEmptyPrefixNamespaceLeak(afterTextMap, changedCode),
    ...checkStatefulPersistenceInvariants(prompt, afterTextMap, changedCode),
    ...checkPythonCacheKeyContract(prompt, afterTextMap, changedCode),
    ...checkOptionsValidationParity(prompt, afterTextMap, changedCode),
  ];

  // Deduplicate risks by (code, path, line) and cap to concise high-signal witnesses.
  const seenRisk = new Set();
  const uniqueRisks = [];
  for (const r of risks) {
    const k = `${r.code}:${r.path}:${r.line}`;
    if (seenRisk.has(k)) continue;
    seenRisk.add(k);
    uniqueRisks.push(r);
    if (uniqueRisks.length >= 4) break;
  }

  const uncertain = [
    ...(graph.uncertain ?? []).slice(0, 8),
    { reason: 'static-only-no-test-execution' },
  ];

  const status = proven.length > 0 ? 'proven_defect' : uniqueRisks.length > 0 ? 'risk' : 'clean';
  return {
    status,
    backend: graph.backend ?? 'fallback',
    proven,
    risks: uniqueRisks,
    uncertain,
    apiMap: {
      changedCount: (graph.changedApis ?? []).length,
      edgeCount: (graph.dependencies ?? []).length,
      changedApis: (graph.changedApis ?? []).slice(0, 32),
      dependencies: (graph.dependencies ?? []).slice(0, 48),
    },
  };
}
