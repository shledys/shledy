import { visibleEditSpans } from '../../dist/src/context/visible-read.js';

// context-050 A7: compact search presentation for unnumbered raw search results.
// Only literal spans validated by visibleEditSpans + data.directedLiteralRanges
// are merged/re-grouped; every other row and every other data field is preserved.
// Pure, fail-safe: returns the original result object on any doubt.

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function noop(result, reason) {
  return { result, changed: false, savedBytes: 0, omittedLines: 0, reason };
}

function utf8Bytes(value) {
  return Buffer.byteLength(value, 'utf8');
}

function isDigits(value) {
  if (typeof value !== 'string' || value.length === 0) return false;
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code < 48 || code > 57) return false;
  }
  return true;
}

// Only called for rows above a validated marker, after the exact path/revision prefix.
function parseHeaderTotal(row, path, revision) {
  if (typeof row !== 'string') return null;
  const prefix = path + ' @' + revision + ' / ';
  if (!row.startsWith(prefix)) return null;
  const tail = row.slice(prefix.length);
  if (!tail.endsWith(' lines')) return null;
  const digits = tail.slice(0, -6);
  if (!isDigits(digits)) return null;
  const total = Number(digits);
  return Number.isSafeInteger(total) && total >= 0 ? total : null;
}

export function compactSearchResult(options) {
  const originalResult = isPlainObject(options) ? options.result : undefined;
  try {
    if (!isPlainObject(options)) return noop(originalResult, 'not-eligible');
    const { name, args, result } = options;

    if (name !== 'search') return noop(result, 'not-eligible');
    if (!isPlainObject(result)) return noop(result, 'not-eligible');
    if (result.status !== 'ok' && result.status !== 'error') return noop(result, 'not-eligible');
    if (typeof result.output !== 'string') return noop(result, 'not-eligible');

    const data = result.data;
    if (!isPlainObject(data)) return noop(result, 'not-eligible');
    if (data.format !== 'search-ranges-v1') return noop(result, 'not-eligible');
    if (data.presentation !== undefined) return noop(result, 'not-eligible');
    if (data.numberedSource === true) return noop(result, 'not-eligible');

    const argsObj = isPlainObject(args) ? args : {};
    if (argsObj.forceFull === true) return noop(result, 'not-eligible');
    if (argsObj.ranges !== undefined) return noop(result, 'not-eligible');

    const directed = data.directedLiteralRanges;
    if (!Array.isArray(directed)) return noop(result, 'invalid-metadata');
    if (directed.length === 0) return noop(result, 'no-spans');

    const spans = visibleEditSpans(result);
    if (!Array.isArray(spans) || spans.length === 0) return noop(result, 'no-spans');
    if (spans.length === 1) return noop(result, 'single-span');

    const rows = result.output.split('\n');
    const items = [];
    let cursor = 0;

    for (const span of spans) {
      if (!isPlainObject(span) || typeof span.text !== 'string') return noop(result, 'invalid-metadata');
      const { path, revision, startLine, endLine, text } = span;
      if (
        typeof path !== 'string' || typeof revision !== 'string' ||
        !Number.isSafeInteger(startLine) || !Number.isSafeInteger(endLine) ||
        startLine < 1 || endLine < startLine
      ) {
        return noop(result, 'invalid-metadata');
      }
      const lineCount = endLine - startLine + 1;
      if (lineCount > 400) return noop(result, 'invalid-metadata');
      const lines = text.split('\n');
      if (lines.length !== lineCount) return noop(result, 'invalid-metadata');

      // Map the returned visible span back to its directedLiteralRanges entry
      // (redacted spans are skipped by visibleEditSpans and stay preserved rows).
      let matched = null;
      for (let i = cursor; i < directed.length; i++) {
        const d = directed[i];
        if (!isPlainObject(d)) continue;
        if (
          d.path !== path || d.revision !== revision ||
          d.startLine !== startLine || d.endLine !== endLine ||
          !Number.isSafeInteger(d.rowOffset) || d.rowOffset < 1
        ) {
          continue;
        }
        const markerIdx = d.rowOffset - 1;
        if (markerIdx < 0 || d.rowOffset + lineCount - 1 >= rows.length) continue;
        if (rows[markerIdx] !== 'L' + startLine + '-' + endLine) continue;
        let textMatches = true;
        for (let j = 0; j < lineCount; j++) {
          if (rows[d.rowOffset + j] !== lines[j]) {
            textMatches = false;
            break;
          }
        }
        if (!textMatches) continue;
        matched = { index: i, rowOffset: d.rowOffset };
        break;
      }
      if (!matched) return noop(result, 'invalid-metadata');
      cursor = matched.index + 1;

      items.push({
        path,
        revision,
        startLine,
        endLine,
        lineCount,
        lines,
        markerIdx: matched.rowOffset - 1,
        rowOffset: matched.rowOffset,
      });
    }

    // Rows occupied by validated literal spans must never be mistaken for a header.
    const blocked = new Set();
    for (const item of items) {
      blocked.add(item.markerIdx);
      for (let j = 0; j < item.lineCount; j++) blocked.add(item.rowOffset + j);
    }

    for (const item of items) {
      let headerIdx = -1;
      let totalLines = null;
      for (let j = item.markerIdx - 1; j >= 0; j--) {
        if (blocked.has(j)) continue;
        const total = parseHeaderTotal(rows[j], item.path, item.revision);
        if (total !== null) {
          headerIdx = j;
          totalLines = total;
          break;
        }
      }
      if (headerIdx < 0 || totalLines === null || totalLines < item.endLine) {
        return noop(result, 'invalid-metadata');
      }
      item.headerIdx = headerIdx;
      item.headerRow = rows[headerIdx];
      item.totalLines = totalLines;
    }

    const groups = new Map();
    const originalLineMap = new Map();
    for (const item of items) {
      const key = item.path + '\u0000' + item.revision;
      let group = groups.get(key);
      if (!group) {
        group = {
          path: item.path,
          revision: item.revision,
          totalLines: item.totalLines,
          headerRow: item.headerRow,
          items: [],
        };
        groups.set(key, group);
      } else if (group.totalLines !== item.totalLines) {
        return noop(result, 'header-conflict');
      }
      group.items.push(item);

      for (let j = 0; j < item.lineCount; j++) {
        const lineNo = item.startLine + j;
        const lineText = item.lines[j];
        const oldKey = JSON.stringify([item.path, item.revision, lineNo]);
        const prior = originalLineMap.get(oldKey);
        if (prior !== undefined && prior !== lineText) return noop(result, 'text-conflict');
        originalLineMap.set(oldKey, lineText);
      }
    }

    const consumed = new Set();
    const firstByIndex = new Map();
    const prepared = [];
    let expectedSpanCount = 0;

    for (const group of groups.values()) {
      const lineMap = new Map();
      for (const item of group.items) {
        for (let j = 0; j < item.lineCount; j++) {
          const lineNo = item.startLine + j;
          const lineText = item.lines[j];
          const prior = lineMap.get(lineNo);
          if (prior !== undefined && prior !== lineText) return noop(result, 'text-conflict');
          lineMap.set(lineNo, lineText);
        }
      }

      const sorted = [...group.items].sort(
        (a, b) => a.startLine - b.startLine || a.endLine - b.endLine || a.rowOffset - b.rowOffset
      );
      const intervals = [];
      for (const item of sorted) {
        const last = intervals[intervals.length - 1];
        if (last && item.startLine <= last.endLine + 1) {
          if (item.endLine > last.endLine) last.endLine = item.endLine;
        } else {
          intervals.push({ startLine: item.startLine, endLine: item.endLine });
        }
      }

      const merged = [];
      for (const interval of intervals) {
        const { startLine, endLine } = interval;
        if (endLine - startLine >= 400) return noop(result, 'span-too-large');
        const lines = [];
        for (let n = startLine; n <= endLine; n++) {
          if (!lineMap.has(n)) return noop(result, 'invalid-metadata');
          lines.push(lineMap.get(n));
        }
        merged.push({ startLine, endLine, lines, text: lines.join('\n') });
      }
      if (merged.length === 0) return noop(result, 'invalid-metadata');

      let firstIdx = Infinity;
      for (const item of group.items) {
        if (item.headerIdx < firstIdx) firstIdx = item.headerIdx;
        consumed.add(item.headerIdx);
        consumed.add(item.markerIdx);
        for (let j = 0; j < item.lineCount; j++) consumed.add(item.rowOffset + j);
      }
      if (!Number.isSafeInteger(firstIdx) || firstByIndex.has(firstIdx)) {
        return noop(result, 'invalid-metadata');
      }

      const prep = {
        path: group.path,
        revision: group.revision,
        headerRow: group.headerRow,
        firstIdx,
        merged,
      };
      firstByIndex.set(firstIdx, prep);
      prepared.push(prep);
      expectedSpanCount += merged.length;
    }

    // Emit preserved rows in their original positions; emit each rebuilt group once
    // at the position of its first consumed row (its first header).
    const outRows = [];
    const emittedSpans = [];
    for (let i = 0; i < rows.length; i++) {
      if (consumed.has(i)) {
        const prep = firstByIndex.get(i);
        if (prep) {
          outRows.push(prep.headerRow);
          for (const span of prep.merged) {
            const markerIdx = outRows.length;
            outRows.push('L' + span.startLine + '-' + span.endLine);
            outRows.push(...span.lines);
            emittedSpans.push({
              path: prep.path,
              revision: prep.revision,
              startLine: span.startLine,
              endLine: span.endLine,
              text: span.text,
              rowOffset: markerIdx + 1,
            });
          }
        }
        continue;
      }
      outRows.push(rows[i]);
    }

    if (emittedSpans.length !== expectedSpanCount) return noop(result, 'invalid-metadata');

    const newOutput = outRows.join('\n');
    const origBytes = utf8Bytes(result.output);
    const newBytes = utf8Bytes(newOutput);
    const savedBytes = origBytes - newBytes;
    if (!Number.isSafeInteger(savedBytes) || savedBytes < 8) return noop(result, 'no-savings');
    const omittedLines = rows.length - outRows.length;
    if (!Number.isSafeInteger(omittedLines) || omittedLines <= 0) return noop(result, 'no-savings');

    const newEvidence = [];
    const newRanges = [];
    for (const span of emittedSpans) {
      newEvidence.push({
        path: span.path,
        revision: span.revision,
        startLine: span.startLine,
        endLine: span.endLine,
        complete: true,
      });
      newRanges.push({
        path: span.path,
        revision: span.revision,
        startLine: span.startLine,
        endLine: span.endLine,
        rowOffset: span.rowOffset,
      });
    }

    const rebuilt = {
      ...result,
      output: newOutput,
      evidence: newEvidence,
      data: {
        ...data,
        directedLiteralRanges: newRanges,
        context050SearchCompact: { omittedLines, savedBytes },
      },
    };

    // Verify the exact output shape through the same authority used by edits.
    const verified = visibleEditSpans(rebuilt);
    if (!Array.isArray(verified) || verified.length !== emittedSpans.length) {
      return noop(result, 'verification-failed');
    }
    for (let i = 0; i < verified.length; i++) {
      const got = verified[i];
      const expected = emittedSpans[i];
      if (
        !isPlainObject(got) ||
        got.path !== expected.path || got.revision !== expected.revision ||
        got.startLine !== expected.startLine || got.endLine !== expected.endLine ||
        got.text !== expected.text
      ) {
        return noop(result, 'verification-failed');
      }
    }

    const rebuiltLineMap = new Map();
    for (const span of verified) {
      const lines = span.text.split('\n');
      if (lines.length !== span.endLine - span.startLine + 1) return noop(result, 'verification-failed');
      for (let j = 0; j < lines.length; j++) {
        const key = JSON.stringify([span.path, span.revision, span.startLine + j]);
        if (rebuiltLineMap.has(key)) return noop(result, 'verification-failed');
        rebuiltLineMap.set(key, lines[j]);
      }
    }
    if (rebuiltLineMap.size !== originalLineMap.size) return noop(result, 'verification-failed');
    for (const [key, text] of originalLineMap) {
      if (!rebuiltLineMap.has(key) || rebuiltLineMap.get(key) !== text) {
        return noop(result, 'verification-failed');
      }
    }

    return { result: rebuilt, changed: true, savedBytes, omittedLines, reason: 'compacted' };
  } catch {
    return noop(originalResult, 'error');
  }
}
