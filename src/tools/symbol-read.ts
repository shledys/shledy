/**
 * Targeted symbol-level definition resolver for read({path, symbol}).
 * Supports GDScript (.gd), Python (.py/.pyi), and JS/TS (.js/.mjs/.cjs/.jsx/.ts/.mts/.cts/.tsx)
 * with a conservative fallback for other line-oriented source languages.
 *
 * Pure, deterministic, read-only analysis over normalized source lines.
 * Never invents ranges, never uses future agent actions, and never silently
 * picks among ambiguous same-name definitions.
 */
import { extname } from 'node:path';

export type SymbolKind =
  | 'func'
  | 'method'
  | 'class'
  | 'interface'
  | 'type'
  | 'enum'
  | 'signal'
  | 'var'
  | 'const';

export interface SymbolDef {
  name: string;
  qualifiedName: string;
  owner?: string;
  kind: SymbolKind;
  /** 1-based inclusive start line (includes directly attached decorators). */
  startLine: number;
  /** 1-based inclusive header line where the declaration keyword/name appears. */
  headerLine: number;
  /** 1-based inclusive end line of the definition body (trailing blanks trimmed). */
  endLine: number;
  signature: string;
}

export interface SymbolCandidateSummary {
  name: string;
  qualifiedName: string;
  owner?: string;
  kind: SymbolKind;
  startLine: number;
  endLine: number;
  signature: string;
}

export type SymbolResolution =
  | {
      kind: 'found';
      def: SymbolDef;
      startLine: number;
      endLine: number;
      truncated: boolean;
      nextStart?: number;
      nextEnd?: number;
    }
  | {
      kind: 'ambiguous';
      total: number;
      candidates: SymbolCandidateSummary[];
    }
  | {
      kind: 'not_found';
      candidates: SymbolCandidateSummary[];
    };

export interface ResolveSymbolOptions {
  /** Lines of surrounding context before definition (default 2, max 10). */
  context?: number;
  /** Max lines returned for a single symbol body unless forceFull is true (default 90). */
  maxLines?: number;
  /** If true, return the full definition without the 90-line truncation cap. */
  forceFull?: boolean;
}

const DEFAULT_CONTEXT = 2;
const DEFAULT_MAX_SYMBOL_LINES = 90;
const MAX_CANDIDATES = 5;

function detectLang(path: string): 'gdscript' | 'python' | 'jsts' | 'generic' {
  const ext = extname(path).toLowerCase();
  if (ext === '.gd') return 'gdscript';
  if (ext === '.py' || ext === '.pyi') return 'python';
  if (
    ext === '.js' ||
    ext === '.mjs' ||
    ext === '.cjs' ||
    ext === '.jsx' ||
    ext === '.ts' ||
    ext === '.mts' ||
    ext === '.cts' ||
    ext === '.tsx'
  ) {
    return 'jsts';
  }
  return 'generic';
}

function indentWidth(line: string): number {
  let w = 0;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i]!;
    if (ch === ' ') w += 1;
    else if (ch === '\t') w += 4;
    else break;
  }
  return w;
}

function compactSignature(lines: readonly string[], startIdx: number, stopChar: ':' | '{'): string {
  const parts: string[] = [];
  const maxScan = Math.min(lines.length - 1, startIdx + 5);
  for (let i = startIdx; i <= maxScan; i++) {
    const trimmed = lines[i]!.trim();
    if (!trimmed) break;
    parts.push(trimmed);
    if (stopChar === ':' && /:\s*(?:#.*)?$/.test(trimmed)) break;
    if (stopChar === '{' && (trimmed.includes('{') || trimmed.endsWith(';'))) break;
    if (parts.join(' ').length >= 140) break;
  }
  const joined = parts.join(' ').replace(/\s+/g, ' ').trim();
  return joined.length > 140 ? joined.slice(0, 137) + '...' : joined;
}

function trimTrailingBlankLines(lines: readonly string[], startIdx: number, endIdx: number): number {
  let end = endIdx;
  while (end > startIdx && !lines[end]!.trim()) end--;
  return end;
}

function scanBackDecorators(lines: readonly string[], headerIdx: number, headerIndent: number, prefixChar: '@'): number {
  let start = headerIdx;
  let i = headerIdx - 1;
  while (i >= 0) {
    const trimmed = lines[i]!.trim();
    if (!trimmed) break;
    if (trimmed.startsWith(prefixChar) && indentWidth(lines[i]!) === headerIndent) {
      start = i;
      i--;
      continue;
    }
    break;
  }
  return start;
}

/**
 * Scan line-by-line paren/bracket/brace delta outside single-line strings and # comments
 * for indentation-based languages (GDScript / Python), plus optional Python triple-quotes.
 */
function indentBlockEnd(lines: readonly string[], headerIdx: number, headerIndent: number, pythonTripleQuotes: boolean): number {
  let parenDepth = 0;
  let tripleQuote: '"""' | "'''" | null = null;
  let headerClosed = false;
  let lastBodyIdx = headerIdx;

  for (let i = headerIdx; i < lines.length; i++) {
    const line = lines[i]!;
    const trimmed = line.trim();

    if (i > headerIdx && headerClosed && tripleQuote === null && parenDepth === 0) {
      if (!trimmed) continue;
      if (trimmed.startsWith('#')) {
        // Only treat comment as part of body if indented deeper than header.
        if (indentWidth(line) > headerIndent) {
          lastBodyIdx = i;
          continue;
        }
        break;
      }
      if (indentWidth(line) <= headerIndent) break;
      lastBodyIdx = i;
    } else if (i > headerIdx) {
      lastBodyIdx = i;
    }

    // Scan tokens on this line to update parenDepth and tripleQuote.
    let quote: string | null = null;
    for (let j = 0; j < line.length; j++) {
      const ch = line[j]!;
      if (tripleQuote) {
        if (ch === '\\') { j++; continue; }
        if (line.startsWith(tripleQuote, j)) {
          tripleQuote = null;
          j += 2;
        }
        continue;
      }
      if (quote) {
        if (ch === '\\') { j++; continue; }
        if (ch === quote) quote = null;
        continue;
      }
      if (ch === '#') break;
      if (pythonTripleQuotes && (line.startsWith('"""', j) || line.startsWith("'''", j))) {
        tripleQuote = line.slice(j, j + 3) as '"""' | "'''";
        j += 2;
        continue;
      }
      if (ch === '"' || ch === "'") {
        quote = ch;
        continue;
      }
      if (ch === '(' || ch === '[' || ch === '{') parenDepth++;
      else if (ch === ')' || ch === ']' || ch === '}') parenDepth = Math.max(0, parenDepth - 1);
    }

    if (!headerClosed && parenDepth === 0 && tripleQuote === null) {
      // Check if header ended with ':' (or single-line body like `func f(): return 1`).
      const noComment = stripHashComment(line).trimEnd();
      if (noComment.includes(':')) {
        headerClosed = true;
        // One-liner like `func foo() -> int: return 1` or `def f(x): return x`
        const colonIdx = noComment.lastIndexOf(':');
        const afterColon = noComment.slice(colonIdx + 1).trim();
        if (afterColon.length > 0 && !afterColon.startsWith('#')) {
          return trimTrailingBlankLines(lines, headerIdx, i);
        }
      } else if (i > headerIdx + 12) {
        // Safety bound for malformed header
        headerClosed = true;
      }
    }
  }

  return trimTrailingBlankLines(lines, headerIdx, lastBodyIdx);
}

function stripHashComment(line: string): string {
  let quote: string | null = null;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i]!;
    if (quote) {
      if (ch === '\\') { i++; continue; }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") { quote = ch; continue; }
    if (ch === '#') return line.slice(0, i);
  }
  return line;
}

function parseGDScript(lines: readonly string[]): SymbolDef[] {
  const defs: SymbolDef[] = [];
  const classStack: { name: string; indent: number; endIdx: number }[] = [];

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const indent = indentWidth(line);

    while (classStack.length && (i > classStack.at(-1)!.endIdx || indent <= classStack.at(-1)!.indent)) {
      classStack.pop();
    }
    const owner = classStack.length ? classStack.map(c => c.name).join('.') : undefined;

    // func / static func
    const funcMatch = /^(?:static\s+)?func\s+([A-Za-z_][A-Za-z0-9_]*)\s*\(/.exec(trimmed);
    if (funcMatch) {
      const name = funcMatch[1]!;
      const startIdx = scanBackDecorators(lines, i, indent, '@');
      const endIdx = indentBlockEnd(lines, i, indent, false);
      defs.push({
        name,
        qualifiedName: owner ? `${owner}.${name}` : name,
        ...(owner ? { owner } : {}),
        kind: owner ? 'method' : 'func',
        startLine: startIdx + 1,
        headerLine: i + 1,
        endLine: endIdx + 1,
        signature: compactSignature(lines, i, ':'),
      });
      continue;
    }

    // inner class
    const classMatch = /^class\s+([A-Za-z_][A-Za-z0-9_]*)\b/.exec(trimmed);
    if (classMatch) {
      const name = classMatch[1]!;
      const startIdx = scanBackDecorators(lines, i, indent, '@');
      const endIdx = indentBlockEnd(lines, i, indent, false);
      defs.push({
        name,
        qualifiedName: owner ? `${owner}.${name}` : name,
        ...(owner ? { owner } : {}),
        kind: 'class',
        startLine: startIdx + 1,
        headerLine: i + 1,
        endLine: endIdx + 1,
        signature: compactSignature(lines, i, ':'),
      });
      classStack.push({ name, indent, endIdx });
      continue;
    }

    // Top-level or class-level enum / signal / const / var (never local vars inside functions)
    const isClassOrTop = indent === 0 || (classStack.length > 0 && indent === classStack.at(-1)!.indent + 4);
    if (!isClassOrTop) continue;

    const enumMatch = /^enum\s+([A-Za-z_][A-Za-z0-9_]*)\b/.exec(trimmed);
    if (enumMatch) {
      const name = enumMatch[1]!;
      let endIdx = i;
      if (trimmed.includes('{') && !trimmed.includes('}')) {
        for (let j = i + 1; j < Math.min(lines.length, i + 80); j++) {
          endIdx = j;
          if (lines[j]!.includes('}')) break;
        }
      }
      defs.push({
        name,
        qualifiedName: owner ? `${owner}.${name}` : name,
        ...(owner ? { owner } : {}),
        kind: 'enum',
        startLine: i + 1,
        headerLine: i + 1,
        endLine: endIdx + 1,
        signature: trimmed.slice(0, 140),
      });
      continue;
    }

    const sigMatch = /^signal\s+([A-Za-z_][A-Za-z0-9_]*)\b/.exec(trimmed);
    if (sigMatch) {
      const name = sigMatch[1]!;
      defs.push({
        name,
        qualifiedName: owner ? `${owner}.${name}` : name,
        ...(owner ? { owner } : {}),
        kind: 'signal',
        startLine: i + 1,
        headerLine: i + 1,
        endLine: i + 1,
        signature: trimmed.slice(0, 140),
      });
      continue;
    }

    const fieldMatch = /^(?:@\w+(?:\([^)]*\))?\s+)*(const|var)\s+([A-Za-z_][A-Za-z0-9_]*)\b/.exec(trimmed);
    if (fieldMatch) {
      const kind = fieldMatch[1] === 'const' ? 'const' : 'var';
      const name = fieldMatch[2]!;
      const startIdx = scanBackDecorators(lines, i, indent, '@');
      defs.push({
        name,
        qualifiedName: owner ? `${owner}.${name}` : name,
        ...(owner ? { owner } : {}),
        kind,
        startLine: startIdx + 1,
        headerLine: i + 1,
        endLine: i + 1,
        signature: trimmed.slice(0, 140),
      });
    }
  }
  return defs;
}

function parsePython(lines: readonly string[]): SymbolDef[] {
  const defs: SymbolDef[] = [];
  const classStack: { name: string; indent: number; endIdx: number }[] = [];
  let inTriple: '"""' | "'''" | null = null;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (inTriple) {
      if (line.includes(inTriple)) {
        // Count occurrences to see if closed
        let idx = 0;
        while ((idx = line.indexOf(inTriple, idx)) !== -1) {
          inTriple = inTriple ? null : inTriple;
          idx += 3;
          if (!inTriple) break;
        }
      }
      continue;
    }

    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;

    // Track triple-quoted string openings outside definitions
    const indent = indentWidth(line);
    while (classStack.length && (i > classStack.at(-1)!.endIdx || indent <= classStack.at(-1)!.indent)) {
      classStack.pop();
    }
    const owner = classStack.length ? classStack.map(c => c.name).join('.') : undefined;

    const defMatch = /^(?:async\s+)?def\s+([A-Za-z_][A-Za-z0-9_]*)\s*\(/.exec(trimmed);
    if (defMatch) {
      const name = defMatch[1]!;
      const startIdx = scanBackDecorators(lines, i, indent, '@');
      const endIdx = indentBlockEnd(lines, i, indent, true);
      defs.push({
        name,
        qualifiedName: owner ? `${owner}.${name}` : name,
        ...(owner ? { owner } : {}),
        kind: owner ? 'method' : 'func',
        startLine: startIdx + 1,
        headerLine: i + 1,
        endLine: endIdx + 1,
        signature: compactSignature(lines, i, ':'),
      });
      continue;
    }

    const classMatch = /^class\s+([A-Za-z_][A-Za-z0-9_]*)\b/.exec(trimmed);
    if (classMatch) {
      const name = classMatch[1]!;
      const startIdx = scanBackDecorators(lines, i, indent, '@');
      const endIdx = indentBlockEnd(lines, i, indent, true);
      defs.push({
        name,
        qualifiedName: owner ? `${owner}.${name}` : name,
        ...(owner ? { owner } : {}),
        kind: 'class',
        startLine: startIdx + 1,
        headerLine: i + 1,
        endLine: endIdx + 1,
        signature: compactSignature(lines, i, ':'),
      });
      classStack.push({ name, indent, endIdx });
      continue;
    }

    // Check if this non-def line opens an unclosed triple-quoted string
    let q: string | null = null;
    for (let j = 0; j < line.length; j++) {
      const ch = line[j]!;
      if (q) {
        if (ch === '\\') { j++; continue; }
        if (ch === q) q = null;
        continue;
      }
      if (ch === '#') break;
      if (line.startsWith('"""', j) || line.startsWith("'''", j)) {
        const marker = line.slice(j, j + 3) as '"""' | "'''";
        const closeAt = line.indexOf(marker, j + 3);
        if (closeAt === -1) {
          inTriple = marker;
          break;
        }
        j = closeAt + 2;
        continue;
      }
      if (ch === '"' || ch === "'") q = ch;
    }
  }
  return defs;
}

const JS_NOT_METHOD = new Set([
  'if', 'else', 'for', 'while', 'switch', 'catch', 'do', 'return',
  'throw', 'try', 'finally', 'with', 'new', 'typeof', 'delete', 'void', 'yield', 'await',
]);

/**
 * Find the matching closing brace '}' for a JS/TS declaration starting at headerIdx.
 * Handles single/double/template strings (with `${...}`), line/block comments, and basic regexes.
 */
function jsBraceBlockEnd(lines: readonly string[], headerIdx: number): number {
  let braceDepth = 0;
  let seenOpenBrace = false;
  let inBlockComment = false;
  const templateBraceStack: number[] = [];
  let inTemplate = false;

  for (let i = headerIdx; i < lines.length; i++) {
    const line = lines[i]!;
    let quote: "'" | '"' | null = null;
    let prevNonSpace = '';

    for (let j = 0; j < line.length; j++) {
      const ch = line[j]!;
      const next = line[j + 1];

      if (inBlockComment) {
        if (ch === '*' && next === '/') {
          inBlockComment = false;
          j++;
        }
        continue;
      }
      if (quote) {
        if (ch === '\\') { j++; continue; }
        if (ch === quote) quote = null;
        continue;
      }
      if (inTemplate) {
        if (ch === '\\') { j++; continue; }
        if (ch === '`') {
          inTemplate = false;
          continue;
        }
        if (ch === '$' && next === '{') {
          templateBraceStack.push(braceDepth);
          inTemplate = false;
          j++;
          continue;
        }
        continue;
      }

      if (ch === '/' && next === '/') break;
      if (ch === '/' && next === '*') {
        inBlockComment = true;
        j++;
        continue;
      }
      if (ch === "'" || ch === '"') {
        quote = ch;
        prevNonSpace = ch;
        continue;
      }
      if (ch === '`') {
        inTemplate = true;
        prevNonSpace = '`';
        continue;
      }
      // Basic regex literal heuristic
      if (
        ch === '/' &&
        next !== '/' &&
        next !== '*' &&
        (prevNonSpace === '' || '=([,:!&|?;{'.includes(prevNonSpace))
      ) {
        let k = j + 1;
        let inClass = false;
        let closed = false;
        while (k < line.length) {
          const rc = line[k]!;
          if (rc === '\\') { k += 2; continue; }
          if (rc === '[') inClass = true;
          else if (rc === ']') inClass = false;
          else if (rc === '/' && !inClass) { closed = true; break; }
          k++;
        }
        if (closed) {
          j = k;
          prevNonSpace = '/';
          continue;
        }
      }

      if (ch === '{') {
        braceDepth++;
        seenOpenBrace = true;
      } else if (ch === '}') {
        if (templateBraceStack.length && templateBraceStack.at(-1) === braceDepth) {
          templateBraceStack.pop();
          inTemplate = true;
        } else {
          braceDepth--;
          if (seenOpenBrace && braceDepth <= 0) {
            return trimTrailingBlankLines(lines, headerIdx, i);
          }
        }
      } else if (ch === ';' && !seenOpenBrace && braceDepth === 0) {
        // Statement-terminated declaration (e.g. `export type Foo = string;` or arrow expr `const f = x => x + 1;`)
        return trimTrailingBlankLines(lines, headerIdx, i);
      }

      if (ch !== ' ' && ch !== '\t') prevNonSpace = ch;
    }

    // Single-line arrow without braces and without semicolon
    if (!seenOpenBrace && i > headerIdx + 6) {
      return trimTrailingBlankLines(lines, headerIdx, i);
    }
  }
  return trimTrailingBlankLines(lines, headerIdx, Math.min(lines.length - 1, headerIdx + 40));
}

function parseJsTs(lines: readonly string[]): SymbolDef[] {
  const defs: SymbolDef[] = [];
  const classStack: { name: string; endIdx: number; depth: number }[] = [];
  let inBlockComment = false;
  let braceDepth = 0;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const trimmed = line.trim();

    // Update block comment state when line starts inside block comment
    if (inBlockComment) {
      const closeIdx = line.indexOf('*/');
      if (closeIdx !== -1) inBlockComment = false;
      continue;
    }
    if (trimmed.startsWith('/*')) {
      if (!trimmed.includes('*/')) inBlockComment = true;
      continue;
    }
    if (!trimmed || trimmed.startsWith('//')) continue;

    while (classStack.length && i > classStack.at(-1)!.endIdx) {
      classStack.pop();
    }
    const activeClass = classStack.at(-1);
    const owner = activeClass ? classStack.map(c => c.name).join('.') : undefined;
    const indent = indentWidth(line);

    const isClassBody = activeClass !== undefined && braceDepth === activeClass.depth + 1;
    const isTopLevel = braceDepth === 0;

    if (isTopLevel) {
      // [export [default]] [declare] [async] function [*] name(
      const fnMatch =
        /^(?:export\s+(?:default\s+)?)?(?:declare\s+)?(?:async\s+)?function\s*\*?\s+([A-Za-z_$][A-Za-z0-9_$]*)\s*(?:<[^>]*>)?\s*\(/.exec(
          trimmed
        );
      if (fnMatch) {
        const name = fnMatch[1]!;
        const startIdx = scanBackDecorators(lines, i, indent, '@');
        const endIdx = jsBraceBlockEnd(lines, i);
        defs.push({
          name,
          qualifiedName: name,
          kind: 'func',
          startLine: startIdx + 1,
          headerLine: i + 1,
          endLine: endIdx + 1,
          signature: compactSignature(lines, i, '{'),
        });
        braceDepth = updateBraceDepth(line, braceDepth);
        continue;
      }

      // [export [default]] [declare] [abstract] class Name
      const clsMatch =
        /^(?:export\s+(?:default\s+)?)?(?:declare\s+)?(?:abstract\s+)?class\s+([A-Za-z_$][A-Za-z0-9_$]*)\b/.exec(
          trimmed
        );
      if (clsMatch) {
        const name = clsMatch[1]!;
        const startIdx = scanBackDecorators(lines, i, indent, '@');
        const endIdx = jsBraceBlockEnd(lines, i);
        defs.push({
          name,
          qualifiedName: name,
          kind: 'class',
          startLine: startIdx + 1,
          headerLine: i + 1,
          endLine: endIdx + 1,
          signature: compactSignature(lines, i, '{'),
        });
        classStack.push({ name, endIdx, depth: braceDepth });
        braceDepth = updateBraceDepth(line, braceDepth);
        continue;
      }

      // interface / enum / type
      const ifaceMatch = /^(?:export\s+)?(?:declare\s+)?(interface|enum|type)\s+([A-Za-z_$][A-Za-z0-9_$]*)\b/.exec(
        trimmed
      );
      if (ifaceMatch) {
        const kind = ifaceMatch[1] as 'interface' | 'enum' | 'type';
        const name = ifaceMatch[2]!;
        const endIdx = jsBraceBlockEnd(lines, i);
        defs.push({
          name,
          qualifiedName: name,
          kind,
          startLine: i + 1,
          headerLine: i + 1,
          endLine: endIdx + 1,
          signature: compactSignature(lines, i, '{'),
        });
        braceDepth = updateBraceDepth(line, braceDepth);
        continue;
      }

      // [export] const/let/var name = [async] (...) => ... or = [async] function
      const arrowMatch =
        /^(?:export\s+)?(?:const|let|var)\s+([A-Za-z_$][A-Za-z0-9_$]*)(?:\s*:\s*[^=]+)?\s*=\s*(?:async\s+)?(?:\([^)]*\)\s*(?::\s*[^=]+)?\s*=>|[A-Za-z_$][A-Za-z0-9_$]*\s*=>|function\b)/.exec(
          trimmed
        );
      if (arrowMatch) {
        const name = arrowMatch[1]!;
        const endIdx = jsBraceBlockEnd(lines, i);
        defs.push({
          name,
          qualifiedName: name,
          kind: 'func',
          startLine: i + 1,
          headerLine: i + 1,
          endLine: endIdx + 1,
          signature: compactSignature(lines, i, '{'),
        });
        braceDepth = updateBraceDepth(line, braceDepth);
        continue;
      }
    } else if (isClassBody) {
      // Class method: [modifiers] name(...) [: ...] {
      const methodMatch =
        /^(?:(?:public|private|protected|static|async|override|readonly|abstract|get|set)\s+)*\*?\s*([A-Za-z_$][A-Za-z0-9_$]*)\s*(?:<[^>]*>)?\s*\([^)]*\)\s*(?::\s*[^{;]+)?\{/.exec(
          trimmed
        );
      if (methodMatch && !JS_NOT_METHOD.has(methodMatch[1]!)) {
        const name = methodMatch[1]!;
        const startIdx = scanBackDecorators(lines, i, indent, '@');
        const endIdx = jsBraceBlockEnd(lines, i);
        defs.push({
          name,
          qualifiedName: owner ? `${owner}.${name}` : name,
          ...(owner ? { owner } : {}),
          kind: 'method',
          startLine: startIdx + 1,
          headerLine: i + 1,
          endLine: endIdx + 1,
          signature: compactSignature(lines, i, '{'),
        });
        braceDepth = updateBraceDepth(line, braceDepth);
        continue;
      }

      // Class arrow field: [modifiers] name = [async] (...) => {
      const classArrowMatch =
        /^(?:(?:public|private|protected|static|readonly)\s+)*([A-Za-z_$][A-Za-z0-9_$]*)(?:\s*:\s*[^=]+)?\s*=\s*(?:async\s+)?(?:\([^)]*\)\s*(?::\s*[^=]+)?\s*=>|[A-Za-z_$][A-Za-z0-9_$]*\s*=>)/.exec(
          trimmed
        );
      if (classArrowMatch && !JS_NOT_METHOD.has(classArrowMatch[1]!)) {
        const name = classArrowMatch[1]!;
        const startIdx = scanBackDecorators(lines, i, indent, '@');
        const endIdx = jsBraceBlockEnd(lines, i);
        defs.push({
          name,
          qualifiedName: owner ? `${owner}.${name}` : name,
          ...(owner ? { owner } : {}),
          kind: 'method',
          startLine: startIdx + 1,
          headerLine: i + 1,
          endLine: endIdx + 1,
          signature: compactSignature(lines, i, '{'),
        });
        braceDepth = updateBraceDepth(line, braceDepth);
        continue;
      }
    }

    braceDepth = updateBraceDepth(line, braceDepth);
  }
  return defs;
}

function updateBraceDepth(line: string, depth: number): number {
  let d = depth;
  let quote: string | null = null;
  for (let j = 0; j < line.length; j++) {
    const ch = line[j]!;
    const next = line[j + 1];
    if (quote) {
      if (ch === '\\') { j++; continue; }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '/' && next === '/') break;
    if (ch === '/' && next === '*') {
      const end = line.indexOf('*/', j + 2);
      if (end === -1) break;
      j = end + 1;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === '`') { quote = ch; continue; }
    if (ch === '{') d++;
    else if (ch === '}') d = Math.max(0, d - 1);
  }
  return d;
}

function parseGeneric(lines: readonly string[]): SymbolDef[] {
  const defs: SymbolDef[] = [];
  for (let i = 0; i < lines.length; i++) {
    const trimmed = lines[i]!.trim();
    const m = /^(?:(?:export|pub|public|private|protected|static|async)\s+)*(?:func|fn|def|function|class|struct|interface|enum)\s+([A-Za-z_$][A-Za-z0-9_$]*)\b/.exec(
      trimmed
    );
    if (!m) continue;
    const name = m[1]!;
    const hasBrace = trimmed.includes('{');
    const endIdx = hasBrace ? jsBraceBlockEnd(lines, i) : indentBlockEnd(lines, i, indentWidth(lines[i]!), false);
    defs.push({
      name,
      qualifiedName: name,
      kind: /\bclass\b/.test(trimmed) ? 'class' : 'func',
      startLine: i + 1,
      headerLine: i + 1,
      endLine: endIdx + 1,
      signature: trimmed.slice(0, 140),
    });
  }
  return defs;
}

export function extractSymbolDefinitions(path: string, lines: readonly string[]): SymbolDef[] {
  const lang = detectLang(path);
  if (lang === 'gdscript') return parseGDScript(lines);
  if (lang === 'python') return parsePython(lines);
  if (lang === 'jsts') return parseJsTs(lines);
  return parseGeneric(lines);
}

function toSummary(d: SymbolDef): SymbolCandidateSummary {
  return {
    name: d.name,
    qualifiedName: d.qualifiedName,
    ...(d.owner ? { owner: d.owner } : {}),
    kind: d.kind,
    startLine: d.startLine,
    endLine: d.endLine,
    signature: d.signature,
  };
}

export function resolveSymbolRead(
  path: string,
  lines: readonly string[],
  symbol: string,
  opts: ResolveSymbolOptions = {}
): SymbolResolution {
  const query = symbol.trim();
  const defs = extractSymbolDefinitions(path, lines);

  const isQualified = query.includes('.');
  const exact = defs.filter(d => (isQualified ? d.qualifiedName === query : d.name === query));

  if (exact.length > 1) {
    return {
      kind: 'ambiguous',
      total: exact.length,
      candidates: exact.slice(0, MAX_CANDIDATES).map(toSummary),
    };
  }

  if (exact.length === 0) {
    const qLower = query.toLowerCase();
    const fuzzy = defs
      .filter(
        d =>
          d.name.toLowerCase() === qLower ||
          d.qualifiedName.toLowerCase() === qLower ||
          d.name.toLowerCase().includes(qLower) ||
          d.qualifiedName.toLowerCase().includes(qLower)
      )
      .slice(0, MAX_CANDIDATES)
      .map(toSummary);
    return {
      kind: 'not_found',
      candidates: fuzzy,
    };
  }

  const def = exact[0]!;
  const ctx = Math.max(0, Math.min(10, opts.context ?? DEFAULT_CONTEXT));
  const maxLines = Math.max(10, Math.min(400, opts.maxLines ?? DEFAULT_MAX_SYMBOL_LINES));
  const bodyLen = def.endLine - def.startLine + 1;

  // Explicit forceFull never truncates the resolved definition (page safety bounds still apply later).
  if (!opts.forceFull && bodyLen > maxLines) {
    const startLine = Math.max(1, def.startLine - Math.min(ctx, 2));
    const endLine = Math.min(def.endLine, def.startLine + maxLines - 1);
    return {
      kind: 'found',
      def,
      startLine,
      endLine,
      truncated: true,
      nextStart: endLine + 1,
      nextEnd: def.endLine,
    };
  }

  const startLine = Math.max(1, def.startLine - ctx);
  const endLine = Math.min(lines.length, def.endLine + Math.min(ctx, 1));
  return {
    kind: 'found',
    def,
    startLine,
    endLine,
    truncated: false,
  };
}

export function formatDisambiguationOutput(
  path: string,
  revision: string,
  symbol: string,
  total: number,
  candidates: readonly SymbolCandidateSummary[]
): string {
  const lines = [
    `AMBIGUOUS_SYMBOL: "${symbol}" has ${total} definitions in ${path} @${revision} (showing ${candidates.length}):`,
  ];
  candidates.forEach((c, idx) => {
    const label = c.qualifiedName !== c.name ? `${c.qualifiedName} (${c.kind})` : c.kind;
    lines.push(`${idx + 1}. L${c.startLine}-${c.endLine} [${label}] ${c.signature}`);
  });
  lines.push('Read a specific range {path, startLine, endLine} or qualify as ClassName.method.');
  return lines.join('\n');
}

export function formatSymbolNotFoundOutput(
  path: string,
  revision: string,
  symbol: string,
  candidates: readonly SymbolCandidateSummary[]
): string {
  const lines = [`SYMBOL_NOT_FOUND: "${symbol}" was not found in ${path} @${revision}.`];
  if (candidates.length) {
    lines.push('Closest definitions:');
    candidates.forEach((c, idx) => {
      lines.push(`${idx + 1}. L${c.startLine}-${c.endLine} [${c.kind}] ${c.qualifiedName}: ${c.signature}`);
    });
  } else {
    lines.push('Use read with startLine/endLine or search({query, path}) to locate target lines.');
  }
  return lines.join('\n');
}
