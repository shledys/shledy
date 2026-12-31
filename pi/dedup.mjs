import { visibleEditSpans } from '../dist/src/context/visible-read.js';

function formatIntervals(intervals) {
  return intervals
    .map(({ startLine, endLine }) => (startLine === endLine ? `L${startLine}` : `L${startLine}-${endLine}`))
    .join(',');
}

function recordDelivered(intraTurnSeen, items) {
  if (!(intraTurnSeen instanceof Map)) return;
  for (const item of items) {
    const lines = Array.isArray(item.lines) ? item.lines : item.text.split('\n');
    let entry = intraTurnSeen.get(item.path);
    if (!entry || entry.revision !== item.revision) {
      entry = { revision: item.revision, rows: new Set() };
      intraTurnSeen.set(item.path, entry);
    }
    for (let i = 0; i < lines.length; i++) {
      const lineNo = item.startLine + i;
      if (entry.rows instanceof Map) entry.rows.set(lineNo, lines[i]);
      else entry.rows.add(lineNo);
    }
  }
}

function resolveSpanMeta(result, spans, origRows) {
  const format = result.data.format;
  const directed = Array.isArray(result.data.directedLiteralRanges) ? result.data.directedLiteralRanges : null;
  const legacy = directed === null && format === 'read-ranges-v1' && spans.length === 1;
  const spanRowIndices = new Set();
  const metaList = [];
  let cursor = 0;

  for (const span of spans) {
    let rowOffset = -1;
    if (legacy) {
      rowOffset = 1;
    } else if (directed) {
      for (let i = cursor; i < directed.length; i++) {
        const d = directed[i];
        if (
          d &&
          d.path === span.path &&
          d.revision === span.revision &&
          d.startLine === span.startLine &&
          d.endLine === span.endLine &&
          Number.isSafeInteger(d.rowOffset)
        ) {
          rowOffset = d.rowOffset;
          cursor = i + 1;
          break;
        }
      }
    }
    if (rowOffset < 1) return null;

    const endIdx = rowOffset + (span.endLine - span.startLine);
    if (endIdx >= origRows.length) return null;

    for (let idx = rowOffset - 1; idx <= endIdx; idx++) spanRowIndices.add(idx);

    let totalLines = span.endLine;
    if (format === 'read-ranges-v1') {
      const header = origRows[rowOffset - 1];
      const prefix = `${span.path} @${span.revision} lines ${span.startLine}-${span.endLine} / `;
      if (header.startsWith(prefix)) {
        const parsed = Number(header.slice(prefix.length));
        if (Number.isSafeInteger(parsed) && parsed >= span.endLine) totalLines = parsed;
      }
    } else {
      const prefix = `${span.path} @${span.revision} / `;
      for (let idx = rowOffset - 2; idx >= 0; idx--) {
        const line = origRows[idx];
        if (line.startsWith(prefix) && /^\d+ lines$/u.test(line.slice(prefix.length))) {
          const parsed = Number(line.slice(prefix.length, -' lines'.length));
          if (Number.isSafeInteger(parsed) && parsed >= span.endLine) totalLines = parsed;
          spanRowIndices.add(idx);
          break;
        }
      }
    }

    metaList.push({ span, rowOffset, totalLines });
  }

  const preservedMeta = [];
  for (let idx = 0; idx < origRows.length; idx++) {
    if (spanRowIndices.has(idx)) continue;
    if (origRows[idx].trim() === '') continue;
    preservedMeta.push(origRows[idx]);
  }

  return { metaList, preservedMeta };
}

export function createDeduplicator(savedState = null) {
  const refCounts = new Map(Array.isArray(savedState?.refCounts) ? savedState.refCounts : []);
  const stats = {
    savedBytes: Number.isSafeInteger(savedState?.stats?.savedBytes) ? savedState.stats.savedBytes : 0,
    omittedLines: Number.isSafeInteger(savedState?.stats?.omittedLines) ? savedState.stats.omittedLines : 0,
    fullRefs: Number.isSafeInteger(savedState?.stats?.fullRefs) ? savedState.stats.fullRefs : 0,
    partialTrims: Number.isSafeInteger(savedState?.stats?.partialTrims) ? savedState.stats.partialTrims : 0,
    loopRestores: Number.isSafeInteger(savedState?.stats?.loopRestores) ? savedState.stats.loopRestores : 0,
  };

  function snapshot() {
    return {
      refCounts: [...refCounts.entries()],
      stats: { ...stats },
    };
  }

  function getStats() {
    return { ...stats };
  }

  function deduplicate({ name, args, result, visibleRows, intraTurnSeen }) {
    if (name !== 'read' && name !== 'search') return { result, savedBytes: 0, omittedLines: 0 };
    if (result?.status !== 'ok') return { result, savedBytes: 0, omittedLines: 0 };
    if (result?.data?.numberedSource === true) return { result, savedBytes: 0, omittedLines: 0 };

    const format = result?.data?.format;
    if ((format !== 'read-ranges-v1' && format !== 'search-ranges-v1') || result?.data?.presentation !== undefined) {
      return { result, savedBytes: 0, omittedLines: 0 };
    }

    const spans = visibleEditSpans(result);
    if (spans.length === 0) return { result, savedBytes: 0, omittedLines: 0 };

    if (args?.forceFull === true) {
      recordDelivered(intraTurnSeen, spans);
      return { result, savedBytes: 0, omittedLines: 0 };
    }

    function isLineVisible(path, revision, line) {
      const vr = visibleRows?.get(path);
      if (vr && !vr.bad && vr.revision === revision && vr.rows?.has(line)) return true;
      const it = intraTurnSeen?.get(path);
      if (it && it.revision === revision && it.rows?.has(line)) return true;
      return false;
    }

    const origRows = result.output.split('\n');
    const resolved = resolveSpanMeta(result, spans, origRows);
    if (!resolved) {
      recordDelivered(intraTurnSeen, spans);
      return { result, savedBytes: 0, omittedLines: 0 };
    }

    const keptSubRanges = [];
    const omittedNotes = [];
    const pendingRefSets = [];
    let pendingFullRefs = 0;
    let pendingPartialTrims = 0;
    let omittedLines = 0;

    for (const { span, totalLines } of resolved.metaList) {
      const lines = span.text.split('\n');
      const spanLen = span.endLine - span.startLine + 1;
      const missingIntervals = [];
      const coveredIntervals = [];
      let coveredCount = 0;

      let curType = null;
      let curStart = span.startLine;

      for (let line = span.startLine; line <= span.endLine; line++) {
        const vis = isLineVisible(span.path, span.revision, line);
        const type = vis ? 'covered' : 'missing';
        if (vis) coveredCount++;
        if (curType === null) {
          curType = type;
          curStart = line;
        } else if (type !== curType) {
          const prevEnd = line - 1;
          if (curType === 'missing') {
            missingIntervals.push({
              startLine: curStart,
              endLine: prevEnd,
              lines: lines.slice(curStart - span.startLine, prevEnd - span.startLine + 1),
            });
          } else {
            coveredIntervals.push({ startLine: curStart, endLine: prevEnd });
          }
          curType = type;
          curStart = line;
        }
      }
      if (curType !== null) {
        if (curType === 'missing') {
          missingIntervals.push({
            startLine: curStart,
            endLine: span.endLine,
            lines: lines.slice(curStart - span.startLine, span.endLine - span.startLine + 1),
          });
        } else {
          coveredIntervals.push({ startLine: curStart, endLine: span.endLine });
        }
      }

      if (missingIntervals.length === 0) {
        const key = `${span.path}@${span.revision}:${span.startLine}-${span.endLine}`;
        const count = (refCounts.get(key) ?? 0) + 1;
        if (count >= 2) {
          refCounts.set(key, 0);
          stats.loopRestores += 1;
          keptSubRanges.push({
            path: span.path,
            revision: span.revision,
            startLine: span.startLine,
            endLine: span.endLine,
            lines,
            totalLines,
          });
        } else {
          pendingRefSets.push([key, count]);
          pendingFullRefs += 1;
          omittedLines += spanLen;
          const coveredStr = formatIntervals([{ startLine: span.startLine, endLine: span.endLine }]);
          omittedNotes.push(`[already visible: ${span.path} @${span.revision.slice(0, 8)} ${coveredStr}]`);
        }
      } else if (coveredCount >= 3) {
        pendingPartialTrims += 1;
        omittedLines += coveredCount;
        for (const interval of missingIntervals) {
          keptSubRanges.push({
            path: span.path,
            revision: span.revision,
            startLine: interval.startLine,
            endLine: interval.endLine,
            lines: interval.lines,
            totalLines,
          });
        }
        const coveredStr = formatIntervals(coveredIntervals);
        omittedNotes.push(`[already visible: ${span.path} @${span.revision.slice(0, 8)} ${coveredStr}]`);
      } else {
        keptSubRanges.push({
          path: span.path,
          revision: span.revision,
          startLine: span.startLine,
          endLine: span.endLine,
          lines,
          totalLines,
        });
      }
    }

    if (omittedLines === 0) {
      recordDelivered(intraTurnSeen, spans);
      return { result, savedBytes: 0, omittedLines: 0 };
    }

    const outRows = [];
    const newEvidence = [];
    const newDirectedLiteralRanges = [];

    if (format === 'read-ranges-v1') {
      for (const sub of keptSubRanges) {
        outRows.push(`${sub.path} @${sub.revision} lines ${sub.startLine}-${sub.endLine} / ${sub.totalLines}`);
        const rowOffset = outRows.length;
        for (const line of sub.lines) outRows.push(line);
        newEvidence.push({
          path: sub.path,
          revision: sub.revision,
          startLine: sub.startLine,
          endLine: sub.endLine,
          complete: true,
        });
        newDirectedLiteralRanges.push({
          path: sub.path,
          revision: sub.revision,
          startLine: sub.startLine,
          endLine: sub.endLine,
          rowOffset,
        });
      }
    } else {
      const groups = new Map();
      for (const sub of keptSubRanges) {
        const groupKey = `${sub.path}\0${sub.revision}`;
        let group = groups.get(groupKey);
        if (!group) {
          group = { path: sub.path, revision: sub.revision, totalLines: sub.totalLines, subs: [] };
          groups.set(groupKey, group);
        }
        group.subs.push(sub);
      }
      for (const group of groups.values()) {
        outRows.push(`${group.path} @${group.revision} / ${group.totalLines} lines`);
        for (const sub of group.subs) {
          outRows.push(`L${sub.startLine}-${sub.endLine}`);
          const rowOffset = outRows.length;
          for (const line of sub.lines) outRows.push(line);
          newEvidence.push({
            path: sub.path,
            revision: sub.revision,
            startLine: sub.startLine,
            endLine: sub.endLine,
            complete: true,
          });
          newDirectedLiteralRanges.push({
            path: sub.path,
            revision: sub.revision,
            startLine: sub.startLine,
            endLine: sub.endLine,
            rowOffset,
          });
        }
      }
    }

    for (const note of omittedNotes) outRows.push(note);
    for (const meta of resolved.preservedMeta) outRows.push(meta);

    const newOutput = outRows.join('\n');
    const origBytes = Buffer.byteLength(result.output);
    const newBytes = Buffer.byteLength(newOutput);

    const rebuilt = {
      ...result,
      output: newOutput,
      evidence: newEvidence,
      revisions: { ...result.revisions },
      data: {
        ...result.data,
        directedLiteralRanges: newDirectedLiteralRanges,
      },
    };

    const verified = visibleEditSpans(rebuilt);
    if (verified.length !== keptSubRanges.length || newBytes >= origBytes) {
      recordDelivered(intraTurnSeen, spans);
      return { result, savedBytes: 0, omittedLines: 0 };
    }

    for (const [key, count] of pendingRefSets) refCounts.set(key, count);
    stats.fullRefs += pendingFullRefs;
    stats.partialTrims += pendingPartialTrims;
    const savedBytes = origBytes - newBytes;
    stats.savedBytes += savedBytes;
    stats.omittedLines += omittedLines;

    recordDelivered(intraTurnSeen, keptSubRanges);
    return { result: rebuilt, savedBytes, omittedLines };
  }

  return {
    deduplicate,
    snapshot,
    stats: getStats,
  };
}
