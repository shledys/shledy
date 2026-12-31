// Core 0.9.2 Mechanism 3: Semantic verification, requirement completeness, and compact repair_delta.
// Distinguishes proven_defect vs warning vs clean/unchecked. Never executes untrusted workspace code.
import { stubLocations } from './strategy.mjs';

const STDLIB_SKIP = new Set(
  'Some None Ok Err len str int float bool dict list set tuple print range enumerate zip map filter sorted reversed min max sum any all abs round isinstance issubclass hasattr getattr setattr delattr super open close read write make append delete cap copy new panic recover fmt error String Error TypeError ValueError RangeError KeyError IndexError RuntimeError Array Object Map Set Promise Symbol JSON Math Number Boolean RegExp Date Buffer strip lstrip rstrip lower upper casefold isspace split join replace startswith endswith trim push pop shift unshift slice splice concat includes indexOf keys values entries get has add clear from toString valueOf dumps loads encode decode format write_str write_fmt unwrap expect ok_or map_err into from_str'.split(' ')
);

const ADDITIVE_CLAUSE_RE = /(?<![\p{L}\p{N}_])(?:add|introduce|implement|create|expose|export|define|provide|support|добав\p{L}*|созда\p{L}*|реализу\p{L}*|введ\p{L}*|экспортир\p{L}*)(?![\p{L}\p{N}_])/iu;
const NEGATIVE_CLAUSE_RE = /\b(?:remove|delete|do not|don't|never|must not|удали|не меня|нельзя|запрещ)\b/iu;
const MATH_VAR_DESC_RE = /(?:—|–|-|=)\s*(?:число|количество|сумма|вес|длина|доля|частот|средн|коэффициент|индекс|number of|count of|sum of|weight of|length of|frequency|ratio|average)\b/iu;
const API_HINT_RE = /\b(?:function|method|class|struct|trait|interface|helper|api|export|fn|func|def|returns?|accepts?|takes?|creates?|throws?|raises?|метод|функц|класс|экспорт|возвращ|принима|созда|поднима|выбрасыва)\b/iu;

function isLikelyMathNotation(line, sym, argsStr) {
  if (API_HINT_RE.test(line)) return false;
  if (MATH_VAR_DESC_RE.test(line)) return true;
  const argList = argsStr.split(',').map(s => s.trim()).filter(Boolean);
  // Mathematical subscripted variables like df_f(t), tf_f(t, d), len_f(d) inside formula bullets
  if (/^[a-z]{1,4}_[a-z]$/.test(sym) && argList.length > 0 && argList.every(a => /^[a-z]$/i.test(a))) {
    return true;
  }
  return false;
}

function extractIdentifiers(code) {
  return new Set(code.match(/[A-Za-z_]\w{1,63}/g) ?? []);
}

/**
 * Extract structured contract requirements from task prompt + optional README/docs,
 * calibrated against the unmodified source snapshot so pre-existing APIs are never
 * mistaken for unimplemented new deliverables.
 */
export function buildContract(task, docs = '', oldFiles = new Map()) {
  const text = task.slice(0, 60000);
  const oldCode = [...oldFiles.values()].join('\n');
  const existingIds = extractIdentifiers(oldCode);

  const clauses = text
    .split(/\r?\n/)
    .filter(l => /^\s*(?:[-*]|\d+[.)])\s|must\b|shall\b|долж|обязат/iu.test(l));

  const newDeliverables = new Set();
  const referencedSymbols = new Set();
  const ledger = [];

  for (const l of clauses) {
    const names = [];
    const neg = NEGATIVE_CLAUSE_RE.test(l);
    const add = ADDITIVE_CLAUSE_RE.test(l);
    if (!neg) {
      // Match backticked function/method declarations or calls like `foo(...)` or `foo`.
      for (const m of l.matchAll(/`(?:[A-Za-z_]\w*(?:\.|::))?([A-Za-z_]\w{2,50})\s*\(([^()\n]{0,80})\)`/g)) {
        const sym = m[1];
        const argsStr = m[2] ?? '';
        if (STDLIB_SKIP.has(sym) || isLikelyMathNotation(l, sym, argsStr)) continue;
        if (!existingIds.has(sym) && (add || /^\s*(?:[-*]|\d+[.)])\s*`/.test(l))) {
          if (newDeliverables.size < 16 || newDeliverables.has(sym)) {
            newDeliverables.add(sym);
            names.push(sym);
          }
        } else {
          referencedSymbols.add(sym);
        }
      }
    }
    ledger.push(names);
  }

  // Extract fenced layout/output format examples from task + docs.
  const examples = [];
  for (const [, code] of (text + '\n' + docs.slice(0, 48000)).matchAll(/```(?:text|plain|output)?[ \t]*\r?\n([^`]{1,900})```/gi)) {
    const lines = code.split(/\r?\n/).filter(l => l && l.length <= 95 && !/^\s*(?:\.\.\.|#|\/\/)/.test(l));
    if (lines.length >= 2 && lines.some(l => /\{[a-z_]\w*(?::[^}]+)?\}/i.test(l))) {
      examples.push(lines.slice(0, 8));
    }
    if (examples.length === 2) break;
  }

  const legacyCompat = /compatib|legacy|bare|without|совместим|прежн|без префикс/iu.test(text);
  const separatorRule = /(?:separator|разделител)/iu.test(text) && /(?:parse|literal|разбор|литерал)/iu.test(text);
  const scalarUnits = /code points?|unicode scalar|кодовых точ|юникод.?.?символ/iu.exec(text)?.[0] ?? null;
  const requiresCleanup = /\b(?:AbortSignal|abort|cancel|unsubscribe|dispose|rollback|atomic|cleanup)\b|отмен|откат|атомарн/iu.test(text);
  const asymMatch = /(?:only\s+for|только\s+для)\s+`?([A-Za-z_]\w{2,48})`?/iu.exec(text);
  const asymmetricApi =
    asymMatch && /(?:ошибк|error|reject|invalid|недопустим|forbids?|disallows?)/iu.test(text)
      ? asymMatch[1]
      : null;
  const shortFlagsUnknown =
    /(?:short\s+flags?|коротк\p{L}*\s+флаг)/iu.test(text) &&
    /unknown\s+flag/i.test(text) &&
    /unexpected\s+argument/i.test(text);

  return {
    text,
    clauses: clauses.length,
    ledger,
    newDeliverables: [...newDeliverables],
    referencedSymbols: [...referencedSymbols],
    examples,
    legacyCompat,
    separatorRule,
    scalarUnits,
    requiresCleanup,
    asymmetricApi,
    shortFlagsUnknown,
  };
}

/**
 * Find line number (1-based) of a regex match inside text.
 */
function lineOfIndex(text, index) {
  let line = 1;
  for (let i = 0; i < index && i < text.length; i++) {
    if (text.charCodeAt(i) === 10) line++;
  }
  return line;
}

/**
 * Detect semantic divergence where a legacy/bare literal fallback bypasses or disables
 * separator validation that is enabled on the prefixed branch.
 * Catches:
 *   1. 0.8.4 pattern: fallback calls stdlib `from_str_radix` / `parseInt` / `ParseUint` / `ParseInt`
 *      directly while prefixed branch strips prefix / validates separators.
 *   2. 0.9.1 pattern: prefixed branch calls `helper(..., true, ...)` while bare fallback calls
 *      the SAME `helper(..., false, ...)` (e.g., `allow_separators: false` on bare hex!).
 */
export function findSeparatorDivergence(contract, changedFiles) {
  if (!contract.legacyCompat || !contract.separatorRule) return null;

  for (const [path, code] of changedFiles) {
    // Pattern 1: stdlib radix parser in fallback branch when prefix stripping exists.
    if (/strip_prefix|startsWith|HasPrefix|starts_with/.test(code)) {
      const m1 = /(?:None|else|default)[\s\S]{0,260}\b(?:from_str_radix|parseInt|ParseUint|ParseInt)\s*\(/.exec(code);
      if (m1) {
        const callMatch = /\b(?:from_str_radix|parseInt|ParseUint|ParseInt)\s*\(/.exec(m1[0]);
        const idx = m1.index + (callMatch ? callMatch.index : 0);
        return {
          code: 'separator-divergence',
          path,
          line: lineOfIndex(code, idx),
          detail: 'bare fallback delegates directly to raw radix parser',
          expected: 'Legacy/bare literals must follow the same separator validation rules as prefixed literals unless explicitly forbidden by the task.',
        };
      }
    }

    // Pattern 2: same digit/literal helper called with `true` in prefixed branch and `false` in fallback branch!
    const helperCalls = new Map();
    const callRe = /\b([A-Za-z_]\w{2,48})\s*\(([^()\n]{1,160})\)/g;
    let m;
    while ((m = callRe.exec(code)) !== null) {
      const fn = m[1];
      const args = m[2].split(',').map(s => s.trim());
      for (let pos = 0; pos < args.length; pos++) {
        if (args[pos] === 'true' || args[pos] === 'false') {
          const key = fn + '@' + pos;
          let rec = helperCalls.get(key);
          if (!rec) { rec = { fn, pos, trues: [], falses: [] }; helperCalls.set(key, rec); }
          if (args[pos] === 'true') rec.trues.push(m.index);
          else rec.falses.push(m.index);
        }
      }
    }
    for (const rec of helperCalls.values()) {
      if (!rec.trues.length || !rec.falses.length) continue;
      // Check if the function definition mentions '_' (separator handling) or 'sep'.
      const fnDefRe = new RegExp(`\\bfn\\s+${rec.fn}\\b|\\bfunc\\s+${rec.fn}\\b|\\bdef\\s+${rec.fn}\\b|\\bfunction\\s+${rec.fn}\\b`);
      const defMatch = fnDefRe.exec(code);
      if (!defMatch) continue;
      const bodyWindow = code.slice(defMatch.index, defMatch.index + 1200);
      if (/'_'|"_"|separator|allow_sep|allowSep|underscore/i.test(bodyWindow)) {
        const falseIdx = rec.falses[0];
        return {
          code: 'separator-divergence',
          path,
          line: lineOfIndex(code, falseIdx),
          detail: `${rec.fn}(..., false, ...) disables separator handling on fallback path`,
          expected: 'Bare/legacy literals must also accept valid `_` separators (and reject malformed ones) using the shared validation path.',
        };
      }
    }

    // Pattern 3: boolean flag (e.g. `separators`, `allow_sep`, `allowSep`, `prefixed`) assigned `true`
    // in prefixed branches (`0x`/`0b`/`0o`) and `false` in the bare/else branch, then gating `'_'` handling!
    const sepGateRe = /\b(?:if\s+!|&&\s*|if\s*\(\s*!)\s*((?:[A-Za-z_]\w*)?(?:sep|underscore|prefix)\w*)\b/gi;
    let gm;
    while ((gm = sepGateRe.exec(code)) !== null) {
      const varName = gm[1];
      const windowBefore = code.slice(Math.max(0, gm.index - 1800), gm.index);
      const windowNear = code.slice(Math.max(0, gm.index - 160), Math.min(code.length, gm.index + 240));
      if (!/b?'_'|"_"|==\s*b?'_'/.test(windowNear)) continue;
      // Look for true/false divergence on prefix match or assignment to varName before the '_' gate.
      const hasPrefixArms = /b?'[xX]'|"0[xX]"|b?'[bB]'|"0[bB]"|b?'[oO]'|"0[oO]"/.test(windowBefore);
      const hasTrue = /\btrue\b/.test(windowBefore);
      const falseMatch = /(?:_\s*=>|else\s*\{)[\s\S]{0,160}\bfalse\b/.exec(windowBefore);
      if (hasPrefixArms && hasTrue && falseMatch) {
        const absIdx = Math.max(0, gm.index - 1800) + falseMatch.index + falseMatch[0].lastIndexOf('false');
        return {
          code: 'separator-divergence',
          path,
          line: lineOfIndex(code, absIdx),
          detail: `bare/else branch disables '${varName}' (false) while prefixed branches enable it (true)`,
          expected: 'Enable shared `_` separator validation on the bare/legacy path as well (set separator flag to true or share one validator).',
        };
      }
    }
  }
  return null;
}

/**
 * Detect when two APIs with explicitly asymmetric acceptance rules ("only for X",
 * while the stricter API must reject those inputs) are collapsed into one newly-introduced
 * single-argument shared parser/helper without a mode/flag parameter.
 */
export function findAsymmetricSharedHelper(contract, oldFiles, changedFiles) {
  const permissive = contract?.asymmetricApi;
  if (!permissive) return null;

  for (const [path, code] of changedFiles) {
    const oldCode = oldFiles.get(path) ?? '';
    // Match newly-added 1-argument helper functions (no comma in parameter list -> no mode/flag arg).
    const defRe = /(?:^|\n)[ \t]*(?:pub(?:\([^)]*\))?\s+)?(?:fn|func|def|function)\s+([A-Za-z_]\w{2,48})\s*\(([^(),\n]{1,64})\)/g;
    let dm;
    while ((dm = defRe.exec(code)) !== null) {
      const fnName = dm[1];
      if (/^(?:from_str|parse|new|default|fmt|eq|cmp|partial_cmp|main|test_)$/i.test(fnName)) continue;
      if (new RegExp(`\\b${fnName}\\b`).test(oldCode)) continue;

      // Ensure the helper actually contains branching/string matching (not a trivial 1-line wrapper).
      const bodyWindow = code.slice(dm.index, Math.min(code.length, dm.index + 2400));
      const literalBranches = (bodyWindow.match(/"[^"\n]{1,24}"|'[^'\n]{1,24}'/g) ?? []).length;
      if (literalBranches < 3) continue;

      // Find all 1-arg call sites of fnName outside its own definition.
      const callRe = new RegExp(`\\b${fnName}\\s*\\(([^(),\\n]{1,64})\\)`, 'g');
      const callers = [];
      let cm;
      while ((cm = callRe.exec(code)) !== null) {
        if (Math.abs(cm.index - dm.index) < 120) continue;
        // Look back up to 600 chars for the enclosing `impl ... for <Type>` or `fn/def/function <Name>`.
        const before = code.slice(Math.max(0, cm.index - 600), cm.index);
        const implMatches = [...before.matchAll(/\bimpl\b[^{;\n]{0,80}\bfor\s+([A-Za-z_]\w+)/g)];
        const owner = implMatches.length ? implMatches.at(-1)[1] : null;
        callers.push({ index: cm.index, owner });
      }

      const distinctOwners = [...new Set(callers.map(c => c.owner).filter(Boolean))];
      if (distinctOwners.length >= 2 && distinctOwners.includes(permissive)) {
        const stricter = callers.find(c => c.owner && c.owner !== permissive);
        if (stricter) {
          return {
            code: 'asymmetric-shared-helper',
            path,
            line: lineOfIndex(code, stricter.index),
            detail: `${stricter.owner} and ${permissive} both call single-argument helper '${fnName}(...)'`,
            expected: `Values/aliases allowed only for ${permissive} must be rejected by ${stricter.owner}. Pass an explicit mode/flag to '${fnName}' or filter excluded inputs in ${stricter.owner}.`,
          };
        }
      }
    }
  }
  return null;
}

/**
 * Detect CLI argument parsers that reject all tokens not starting with "--" as
 * "unexpected argument" when the specification requires short flags ("-x") to be
 * reported as "unknown flag" (and only non-flags / "-" / "--" as "unexpected argument").
 */
export function findShortFlagClassificationDefect(contract, changedFiles) {
  if (!contract?.shortFlagsUnknown) return null;
  const re = /(?:!\s*[A-Za-z_]\w*\.startsWith\(\s*['"]--['"]\s*\)|!\s*strings\.HasPrefix\(\s*[A-Za-z_]\w*\s*,\s*"--"\s*\)|not\s+[A-Za-z_]\w*\.startswith\(\s*['"]--['"]\s*\)|!\s*[A-Za-z_]\w*\.starts_with\(\s*"--"\s*\))[\s\S]{0,180}unexpected argument/g;
  for (const [path, code] of changedFiles) {
    re.lastIndex = 0;
    const m = re.exec(code);
    if (m) {
      return {
        code: 'cli-short-flag-classification',
        path,
        line: lineOfIndex(code, m.index),
        detail: 'guard checks startsWith("--") before raising "unexpected argument", misclassifying short flags like "-x"',
        expected: 'Check startsWith("-") (excluding "-" and "--") so unknown short flags fall through to "unknown flag: <name>" while positional args, "-", and "--" raise "unexpected argument".',
      };
    }
  }
  return null;
}

/**
 * Detect accidental trailing commas inside a multi-line SQL statement placed in a
 * Python tuple/list or JS/Go array, splitting one SQL statement into syntactically
 * invalid fragments with unbalanced parentheses (e.g., `"CREATE TABLE ... (" ,`).
 */
export function findBrokenSqlTuple(changedFiles) {
  const sqlStart = /(['"])\s*(?:CREATE\s+(?:TEMP\s+|TEMPORARY\s+)?(?:TABLE|INDEX|VIEW)|INSERT\s+(?:OR\s+\w+\s+)?INTO|ALTER\s+TABLE|SELECT\s+|UPDATE\s+|DELETE\s+FROM)\b[^'"\n]*\1[ \t]*,/gi;
  for (const [path, code] of changedFiles) {
    sqlStart.lastIndex = 0;
    let m;
    while ((m = sqlStart.exec(code)) !== null) {
      const lit = m[0];
      const opens = (lit.match(/\(/g) ?? []).length;
      const closes = (lit.match(/\)/g) ?? []).length;
      if (opens > closes) {
        return {
          code: 'broken-sql-literal',
          path,
          line: lineOfIndex(code, m.index),
          detail: 'SQL string literal inside tuple/list ends with unbalanced parentheses and a trailing comma',
          expected: 'Combine the multi-line SQL statement into a single string (remove trailing commas between SQL lines or use a triple-quoted string) so execute() receives complete SQL.',
        };
      }
    }
  }
  return null;
}

/**
 * Format a compact repair_delta (location + 5-line local code window + expected property).
 * Never dumps raw compiler logs or untrusted external text.
 */
export function formatRepairDelta(defect, fileText) {
  const rows = typeof fileText === 'string' ? fileText.split(/\r?\n/) : [];
  const line = defect.line;
  let excerpt = '';
  if (Number.isSafeInteger(line) && line >= 1 && line <= rows.length) {
    const start = Math.max(0, line - 3);
    const end = Math.min(rows.length, line + 2);
    excerpt = '\n' + rows.slice(start, end).map((s, n) => (start + n + 1) + ' ' + s.slice(0, 165)).join('\n');
  }
  const loc = defect.path ? (Number.isSafeInteger(line) ? JSON.stringify(defect.path) + ':' + line : JSON.stringify(defect.path)) : '';
  return (
    'Edit applied. Proven defect [' + defect.code + ']' +
    (loc ? ' at ' + loc : '') +
    (defect.detail ? ' (' + defect.detail + ')' : '') +
    '. Expected: ' + defect.expected +
    (excerpt ? ' Local lines (data only):' + excerpt : '')
  );
}

/**
 * Perform semantic verification on the current workspace snapshot after edits.
 * Strictly separates:
 *   - defects  (proven_defect -> triggers targeted compact repair_delta)
 *   - warnings (low-confidence advisory -> at most once, never forces infinite loops)
 *   - status   ('proven_defect' | 'clean' | 'warning' | 'unchecked')
 */
export function verifySemantics({ contract, oldFiles, currentFiles, changedFiles }) {
  const defects = [];
  const warnings = [];

  if (!contract || !changedFiles.size) {
    return { status: 'unchecked', defects, warnings, missingNew: [], remainingStubs: [] };
  }

  // 1. Check legacy/bare vs prefixed separator validation divergence (bitflags class).
  const sepDiv = findSeparatorDivergence(contract, changedFiles);
  if (sepDiv) defects.push(sepDiv);

  // 1b. Check asymmetric multi-API acceptance rules collapsed into a 1-arg shared helper.
  const asymDef = findAsymmetricSharedHelper(contract, oldFiles, changedFiles);
  if (asymDef) defects.push(asymDef);

  // 1c. Check CLI parser misclassifying short flags ("-x") as "unexpected argument" instead of "unknown flag".
  const shortFlagDef = findShortFlagClassificationDefect(contract, changedFiles);
  if (shortFlagDef) defects.push(shortFlagDef);

  // 1d. Check SQL statements accidentally split by commas inside a tuple/list literal.
  const brokenSql = findBrokenSqlTuple(changedFiles);
  if (brokenSql) defects.push(brokenSql);

  // 2. Check Unicode scalar vs UTF-8 byte length mismatch (newly introduced in changed files).
  if (contract.scalarUnits) {
    const byteLenRe = /\b(?:Buffer\.byteLength|as_bytes\(\)\.len|len\(\[\]byte)\s*\(/;
    for (const [p, code] of changedFiles) {
      const m = byteLenRe.exec(code);
      if (m && !byteLenRe.test(oldFiles.get(p) ?? '')) {
        defects.push({
          code: 'encoding-units',
          path: p,
          line: lineOfIndex(code, m.index),
          detail: 'byte-length API used under Unicode scalar/code-point requirement',
          expected: 'Use Unicode scalar / code-point length (witness: U+1F600 is 1 scalar, 4 UTF-8 bytes).',
        });
      }
    }
  }

  // 3. Check documented standalone layout delimiter rows (rs-diagnostic-scaffold class).
  const allChangedCode = [...changedFiles.values()].join('\n');
  for (const lines of contract.examples) {
    for (const line of lines) {
      const m = /^\{[A-Za-z_]\w*\}([ \t]*[|:;>~-]+)$/.exec(line);
      if (!m || !allChangedCode.includes(m[1].trim()) || !/(?:write|print|format|render|push|append)/i.test(allChangedCode)) continue;
      const hasRow = allChangedCode.split(/\r?\n/).some(l => l.includes(m[1] + '"') || l.includes(m[1] + "'") || l.includes(m[1] + '\\n'));
      if (!hasRow) {
        const targetEntry = [...changedFiles.entries()].find(([, txt]) => /(?:write|print|format|render)/i.test(txt));
        defects.push({
          code: 'layout-row-missing',
          path: targetEntry?.[0] ?? [...changedFiles.keys()][0],
          line: null,
          detail: 'standalone layout row ' + JSON.stringify(line) + ' not found in render output',
          expected: 'Preserve the exact standalone delimiter row ' + JSON.stringify(line) + ' shown in the documented layout.',
        });
      }
    }
  }

  // 4. Check remaining unimplemented stubs across ALL writable files (only if original files had stubs).
  const remainingStubs = [];
  for (const [p, oldText] of oldFiles) {
    const initialStubs = stubLocations(oldText);
    if (!initialStubs.length) continue;
    const curText = currentFiles.get(p) ?? oldText;
    const curStubs = stubLocations(curText);
    for (const ln of curStubs) {
      remainingStubs.push({ path: p, line: ln });
    }
  }
  if (remainingStubs.length > 0) {
    const first = remainingStubs[0];
    defects.push({
      code: 'unimplemented-stub',
      path: first.path,
      line: first.line,
      detail: `${remainingStubs.length} unimplemented stub(s) remain`,
      expected: 'Complete all required scaffold implementations in ' + JSON.stringify([...new Set(remainingStubs.map(x => x.path))].slice(0, 4)) + '.',
    });
  }

  // 5. Check truly NEW required deliverables across ALL current writable files (never flagging pre-existing APIs!).
  const allCurrentCode = [...currentFiles.values()].join('\n');
  const currentIds = extractIdentifiers(allCurrentCode);
  const missingNew = contract.newDeliverables.filter(sym => !currentIds.has(sym));
  if (missingNew.length > 0 && missingNew.length <= 6) {
    defects.push({
      code: 'missing-deliverable',
      path: [...changedFiles.keys()][0],
      line: null,
      detail: 'required new symbol(s) absent: ' + missingNew.join(', '),
      expected: 'Implement and expose all newly requested symbols: ' + missingNew.join(', ') + '.',
    });
  }

  // 6. Resource lifecycle / rollback warning (advisory only — does not loop).
  if (contract.requiresCleanup) {
    for (const [p, code] of changedFiles) {
      if (/\bsqlite3\.connect\s*\(/.test(code) && !/\b(?:rollback|with\s+conn|close)\b/.test(code)) {
        warnings.push('Verify SQLite connection cleanup and rollback on error in ' + JSON.stringify(p) + '.');
      }
      if (/\baddEventListener\s*\(/.test(code) && !/\bremoveEventListener\s*\(/.test(code) && !/once\s*:\s*true/.test(code)) {
        warnings.push('Verify event listener cleanup via removeEventListener in ' + JSON.stringify(p) + '.');
      }
    }
  }

  const ledger = contract.ledger.map(names =>
    !names.length ? 'manual' : names.some(n => missingNew.includes(n)) ? 'unseen' : 'mentioned'
  );

  const status = defects.length > 0 ? 'proven_defect' : warnings.length > 0 ? 'warning' : 'clean';
  const primary = defects[0] ?? null;
  const repairDelta = primary ? formatRepairDelta(primary, currentFiles.get(primary.path) ?? changedFiles.get(primary.path)) : null;

  return {
    status,
    defects,
    warnings: [...new Set(warnings)],
    missingNew,
    remainingStubs,
    ledger,
    repairDelta,
  };
}
