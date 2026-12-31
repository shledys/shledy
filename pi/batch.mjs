import {bindVisibleRevisions} from './targeted.mjs';
import {isDeepStrictEqual} from 'node:util';
import {validateToolCall} from '@earendil-works/pi-ai';
import {stage20EditEvidence,stage20VisibleRows} from '../dist/src/runtime/stage20-visibility.js';
import {isLineEdit,resolveLineEdit} from '../dist/src/runtime/compact-edits.js';
import {stage16SummaryValid} from '../dist/src/runtime/stage16-completion.js';
import {missingAnchors,protectBody} from './anchors.mjs';
import {minimalEditAdvice} from './edit-advice-041.mjs';

// Coalesce ONLY 100% mathematically unambiguous compact-edit equivalences on
// already-visible lines:
// 1. {start:S, end:E, newText:A} + {after:E, newText:B} (E>=1) -> {start:S, end:E, newText:A+'\n'+B}
// 2. Blank {after:K, newText:A} adjacent to {after:K+1, newText:B} or {start:K+1, end:E, newText:B}
//    when K and K+1 are already visible at the exact revision.
function canonicalizeLineEdit(call, visible, joinDeletes=false) {
  if (!isLineEdit(call) || typeof call.args?.path !== 'string' || !Array.isArray(call.args?.operations)) {
    return call;
  }
  const source = visible?.get(call.args.path);
  if (!source || source.bad || source.revision !== call.args.revision) return call;
  let ops = call.args.operations.map(o => ({ ...o }));
  let changed = false;

  // Pass 1: merge {start:S, end:E, newText:A} with a unique {after:E, newText:B} (E >= 1)
  const afterByLine = new Map();
  for (let i = 0; i < ops.length; i++) {
    const o = ops[i];
    if (Object.hasOwn(o, 'after') && !Object.hasOwn(o, 'start') && typeof o.after === 'number' && o.after >= 1 && typeof o.newText === 'string' && o.newText.length > 0) {
      const arr = afterByLine.get(o.after) ?? [];
      arr.push(i);
      afterByLine.set(o.after, arr);
    }
  }
  const removed = new Set();
  for (let i = 0; i < ops.length; i++) {
    const o = ops[i];
    if (!Object.hasOwn(o, 'start') || !Object.hasOwn(o, 'end') || typeof o.newText !== 'string') continue;
    const matches = afterByLine.get(o.end);
    if (matches && matches.length === 1) {
      const ai = matches[0];
      if (!removed.has(ai)) {
        ops[i] = { start: o.start, end: o.end, newText: o.newText + '\n' + ops[ai].newText };
        removed.add(ai);
        changed = true;
      }
    }
  }
  if (removed.size) ops = ops.filter((_, i) => !removed.has(i));

  // Pass 2: coalesce blank {after:K, newText:A} immediately before {after:K+1, newText:B}
  // or {start:K+1, end:E, newText:B} when K and K+1 are visible (fixes GDScript double-blank anchors).
  const used = new Set();
  const merged = [];
  for (let i = 0; i < ops.length; i++) {
    if (used.has(i)) continue;
    const o = ops[i];
    const isBlankAfter = Object.hasOwn(o, 'after') && !Object.hasOwn(o, 'start') &&
      typeof o.after === 'number' && o.after >= 1 && typeof o.newText === 'string' && o.newText.length > 0 &&
      source.rows.has(o.after) && !source.rows.get(o.after).trim();
    if (isBlankAfter) {
      const nextLine = o.after + 1;
      const nextRow = source.rows.get(nextLine);
      if (nextRow !== undefined && nextRow.trim()) {
        const j = ops.findIndex((other, idx) =>
          idx !== i && !used.has(idx) && (
            (Object.hasOwn(other, 'after') && !Object.hasOwn(other, 'start') && other.after === nextLine && typeof other.newText === 'string' && other.newText.length > 0) ||
            (Object.hasOwn(other, 'start') && Object.hasOwn(other, 'end') && other.start === nextLine && typeof other.newText === 'string')
          )
        );
        if (j >= 0) {
          const other = ops[j];
          const blankRow = source.rows.get(o.after);
          if (Object.hasOwn(other, 'after')) {
            merged.push({
              start: o.after,
              end: nextLine,
              newText: blankRow + '\n' + o.newText + '\n' + nextRow + '\n' + other.newText,
            });
          } else {
            merged.push({
              start: o.after,
              end: other.end,
              newText: blankRow + '\n' + o.newText + '\n' + other.newText,
            });
          }
          used.add(i);
          used.add(j);
          changed = true;
          continue;
        }
      }
    }
    merged.push(o);
  }
  // Pass 3: coalesce adjacent delete {delStart, delEnd} with adjacent replace {start, end, newText}
  // on visible lines (e.g. replace L46 + del L47 -> replace L46-47 with L46's newText), which is
  // 100% mathematically equivalent and prevents false adjacent-anchor failures when lines on both
  // sides of a deleted line are edited in the same atomic op list.
  const work = merged.map(o => ({ ...o }));
  // Adjacent single-line deletions can block each other's anchor. Coalesce
  // only disjoint, fully visible operands. A colliding operation is still
  // sent to the ordinary atomic overlap validator.
  if(joinDeletes){
    const deletes=work.filter(o=>Number.isSafeInteger(o.delStart)&&Number.isSafeInteger(o.delEnd)&&
      o.delStart>0&&o.delEnd>=o.delStart&&o.delEnd-o.delStart<400&&
      Object.keys(o).length===2).sort((a,b)=>a.delStart-b.delStart);
    const consumed=new Set();
    let prev;
    for(const d of deletes){
      if(prev&&prev.delEnd+1===d.delStart&&d.delEnd-prev.delStart<400){
        let ok=true;
        for(let n=prev.delStart;n<=d.delEnd;n++)if(!source.rows.has(n)){ok=false;break;}
        if(ok){
          prev.delEnd=d.delEnd;
          consumed.add(d);
          changed=true;
          continue;
        }
      }
      prev=d;
    }
    for(let i=work.length-1;i>=0;i--)if(consumed.has(work[i]))work.splice(i,1);
  }
  const dropped = new Set();
  for (let i = 0; i < work.length; i++) {
    if (dropped.has(i)) continue;
    const o = work[i];
    if (Object.hasOwn(o, 'delStart') && Object.hasOwn(o, 'delEnd')) {
      const adjIdx = work.findIndex(
        (other, idx) =>
          idx !== i &&
          !dropped.has(idx) &&
          Object.hasOwn(other, 'start') &&
          Object.hasOwn(other, 'end') &&
          typeof other.newText === 'string' &&
          (o.delEnd + 1 === other.start || other.end + 1 === o.delStart)
      );
      if (adjIdx >= 0) {
        const other = work[adjIdx];
        work[adjIdx] = {
          start: Math.min(o.delStart, other.start),
          end: Math.max(o.delEnd, other.end),
          newText: other.newText,
        };
        dropped.add(i);
        changed = true;
      }
    }
  }
  const pass3 = work.filter((_, idx) => !dropped.has(idx));
  if (!changed) return call;
  return { ...call, args: { ...call.args, operations: pass3 } };
}

function requestedEditPaths(edits) {
  const paths = new Set();
  for (const c of edits) {
    if (typeof c.args?.path === 'string') paths.add(c.args.path);
    if (Array.isArray(c.args?.files)) {
      for (const f of c.args.files) {
        if (f && typeof f.path === 'string') paths.add(f.path);
      }
    }
    if (Array.isArray(c.args?.operations)) {
      for (const op of c.args.operations) {
        if (op && typeof op.path === 'string') paths.add(op.path);
      }
    }
    if (Array.isArray(c.args?.ops)) {
      for (const op of c.args.ops) {
        if (op && typeof op.path === 'string') paths.add(op.path);
      }
    }
  }
  return [...paths];
}

function collectTouchedLines(ops) {
  const lines = new Set();
  for (const op of ops) {
    if (!op || typeof op !== 'object') continue;
    if (Number.isSafeInteger(op.at)) lines.add(op.at);
    if (Number.isSafeInteger(op.start) && Number.isSafeInteger(op.end)) {
      for (let l = op.start; l <= op.end && l - op.start < 200; l++) lines.add(l);
    }
    if (Number.isSafeInteger(op.after) && op.after >= 1) lines.add(op.after);
    if (Number.isSafeInteger(op.delStart) && Number.isSafeInteger(op.delEnd)) {
      for (let l = op.delStart; l <= op.delEnd && l - op.delStart < 200; l++) lines.add(l);
    }
    if (Number.isSafeInteger(op.del)) lines.add(op.del);
    if (Array.isArray(op.del) && op.del.length === 2 && Number.isSafeInteger(op.del[0]) && Number.isSafeInteger(op.del[1])) {
      for (let l = op.del[0]; l <= op.del[1] && l - op.del[0] < 200; l++) lines.add(l);
    }
  }
  return lines;
}

function normalizeCompact033Ops(path, revision, rawOps, visible, dropEmptyInsert = false) {
  const fail = (output, code = 'VISIBLE_EDIT_EVIDENCE_REQUIRED') => ({ error: { output, code } });
  if (rawOps === undefined) {
    return fail('Validation failed. operations: missing. Supply ops or operations for the target file.', 'INVALID_ARGUMENT');
  }
  if (!Array.isArray(rawOps) || !rawOps.length || rawOps.length > 32) {
    return fail('Supply 1–32 edit operations.', 'INVALID_ARGUMENT');
  }
  const source = visible?.get(path);
  const touched = collectTouchedLines(rawOps);
  const out = [];

  const requireVisibleRange = (start, end) => {
    if (!source || source.bad) return { err: fail('No reliable visible rows. Read the target ranges first.') };
    if (source.revision !== revision) return { err: fail('Revision differs from visible source. Recheck the affected ranges before retrying.') };
    const lines = [];
    for (let i = start; i <= end; i++) {
      const row = source.rows.get(i);
      if (row === undefined) {
        let last = i;
        while (last < end && last - i < 79 && !source.rows.has(last + 1)) last++;
        return { err: fail(`Missing visible source L${i}-${last}. Read this gap before retrying.`) };
      }
      lines.push(row);
    }
    return { lines };
  };

  for (const op of rawOps) {
    if (!op || typeof op !== 'object' || Array.isArray(op)) {
      return fail('Invalid edit operation.', 'INVALID_ARGUMENT');
    }
    // 1. Substring replacement inside visible line(s): {at, find, replace} or {start, end, find, replace}
    if (Object.hasOwn(op, 'find') && Object.hasOwn(op, 'replace')) {
      const hasAt = Object.hasOwn(op, 'at');
      const start = hasAt ? op.at : op.start;
      const end = hasAt ? op.at : (Object.hasOwn(op, 'end') ? op.end : op.start);
      if (
        !Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 1 || end < start ||
        typeof op.find !== 'string' || !op.find.length || typeof op.replace !== 'string'
      ) {
        return fail('Substring edit requires valid visible line bounds, non-empty find, and string replace.', 'INVALID_ARGUMENT');
      }
      const vis = requireVisibleRange(start, end);
      if (vis.err) return vis.err;
      const origText = vis.lines.join('\n');
      const firstIdx = origText.indexOf(op.find);
      if (firstIdx === -1) {
        return fail(`SUBSTRING_NOT_FOUND: find text not found in visible L${start}-${end}.`, 'SUBSTRING_NOT_FOUND');
      }
      if (origText.indexOf(op.find, firstIdx + 1) !== -1) {
        return fail(`AMBIGUOUS_SUBSTRING: find text occurs multiple times in visible L${start}-${end}; narrow lines or widen find.`, 'AMBIGUOUS_SUBSTRING');
      }
      const newText = origText.slice(0, firstIdx) + op.replace + origText.slice(firstIdx + op.find.length);
      out.push({ start, end, newText });
      continue;
    }

    // 2. Single-line replace: {at, text}
    if (Object.hasOwn(op, 'at') && Object.hasOwn(op, 'text')) {
      if (!Number.isSafeInteger(op.at) || op.at < 1 || typeof op.text !== 'string') {
        return fail('Single-line replace requires integer at >= 1 and string text.', 'INVALID_ARGUMENT');
      }
      out.push({ start: op.at, end: op.at, newText: op.text });
      continue;
    }

    // 3. Range replace with compact key: {start, end, text}
    if (Object.hasOwn(op, 'start') && Object.hasOwn(op, 'end') && Object.hasOwn(op, 'text')) {
      out.push({ start: op.start, end: op.end, newText: op.text });
      continue;
    }

    // 4. Insert after with compact key: {after, text}
    if (Object.hasOwn(op, 'after') && Object.hasOwn(op, 'text')) {
      if (dropEmptyInsert && rawOps.length > 1 && op.text === '' && Number.isSafeInteger(op.after) && op.after >= 0) {
        if (op.after >= 1) {
          const vis = requireVisibleRange(op.after, op.after);
          if (vis.err) return vis.err;
        }
        continue;
      }
      out.push({ after: op.after, newText: op.text });
      continue;
    }

    // 5. Insert before visible line N: {before, text}
    if (Object.hasOwn(op, 'before') && (Object.hasOwn(op, 'text') || Object.hasOwn(op, 'newText'))) {
      const text = Object.hasOwn(op, 'text') ? op.text : op.newText;
      if (!Number.isSafeInteger(op.before) || op.before < 1 || typeof text !== 'string' || !text.length) {
        return fail('Insert before requires integer before >= 1 and non-empty text.', 'INVALID_ARGUMENT');
      }
      const vis = requireVisibleRange(op.before, op.before);
      if (vis.err) return vis.err;
      if (op.before === 1) {
        out.push({ after: 0, newText: text });
      } else {
        const prevRow = source.rows.get(op.before - 1);
        if (prevRow !== undefined && prevRow.trim() && !touched.has(op.before - 1)) {
          touched.add(op.before - 1);
          out.push({ after: op.before - 1, newText: text });
        } else {
          out.push({ start: op.before, end: op.before, newText: text + '\n' + vis.lines[0] });
        }
      }
      continue;
    }

    // 6. Compact delete: {del: N} or {del: [start, end]}
    if (Object.hasOwn(op, 'del')) {
      if (Number.isSafeInteger(op.del) && op.del >= 1) {
        out.push({ delStart: op.del, delEnd: op.del });
        continue;
      }
      if (Array.isArray(op.del) && op.del.length === 2 &&
          Number.isSafeInteger(op.del[0]) && Number.isSafeInteger(op.del[1]) &&
          op.del[0] >= 1 && op.del[1] >= op.del[0]) {
        out.push({ delStart: op.del[0], delEnd: op.del[1] });
        continue;
      }
      return fail('Compact delete requires del: line or del: [start, end].', 'INVALID_ARGUMENT');
    }

    // 7. Existing 0.3.2 operation format passes through unchanged
    out.push(op);
  }
  if (!out.length) {
    return fail('Insert requires non-empty newText.', 'INVALID_ARGUMENT');
  }
  return { operations: out };
}

function expandCompact033Edits(edits, visible, mergeDupFiles = false) {
  const expanded = [];
  for (const c of edits) {
    if (Array.isArray(c.args.files)) {
      if (Object.hasOwn(c.args, 'path') || Object.hasOwn(c.args, 'revision') || Object.hasOwn(c.args, 'operations') || Object.hasOwn(c.args, 'ops')) {
        return { error: { code: 'INVALID_ARGUMENT', output: 'Do not mix files[] with top-level path, revision, ops, or operations.' } };
      }
      if (!c.args.files.length || c.args.files.length > 16) {
        return { error: { code: 'INVALID_ARGUMENT', output: 'files[] must contain 1–16 file entries.' } };
      }
      const seenPaths = new Map();
      let totalOps = 0;
      for (let i = 0; i < c.args.files.length; i++) {
        const entry = c.args.files[i];
        if (!entry || typeof entry !== 'object' || typeof entry.path !== 'string' || typeof entry.revision !== 'string') {
          return { error: { code: 'INVALID_ARGUMENT', output: 'Each files[] entry requires path, revision, and ops/operations.' } };
        }
        if (Object.hasOwn(entry, 'ops') && Object.hasOwn(entry, 'operations')) {
          return { error: { code: 'INVALID_ARGUMENT', output: 'Use either ops or operations, not both.' } };
        }
        const rawOps = Array.isArray(entry.ops) ? entry.ops : entry.operations;
        const norm = normalizeCompact033Ops(entry.path, entry.revision, rawOps, visible, mergeDupFiles);
        if (norm.error) return norm;
        const existing = seenPaths.get(entry.path);
        if (existing) {
          if (!mergeDupFiles) {
            return { error: { code: 'INVALID_ARGUMENT', output: `Duplicate path in files[]: ${entry.path}. Merge ops for the same file.` } };
          }
          if (existing.args.revision !== entry.revision) {
            return { error: { code: 'INVALID_ARGUMENT', output: `Conflicting revisions in files[] for ${entry.path}.` } };
          }
          existing.args.operations.push(...norm.operations);
          if (existing.args.operations.length > 32) {
            return { error: { code: 'INVALID_ARGUMENT', output: 'At most 32 operations per file.' } };
          }
          totalOps += norm.operations.length;
          continue;
        }
        totalOps += norm.operations.length;
        const item = {
          ...c,
          callId: `${c.callId}#f${i}`,
          args: { path: entry.path, revision: entry.revision, operations: norm.operations },
        };
        seenPaths.set(entry.path, item);
        expanded.push(item);
      }
      if (totalOps > 32) {
        return { error: { code: 'INVALID_ARGUMENT', output: 'At most 32 operations per atomic batch.' } };
      }
      continue;
    }

    const hasPath = Object.hasOwn(c.args, 'path') || Object.hasOwn(c.args, 'revision');
    if (hasPath) {
      if (Object.hasOwn(c.args, 'ops') && Object.hasOwn(c.args, 'operations')) {
        return { error: { code: 'INVALID_ARGUMENT', output: 'Use either ops or operations, not both.' } };
      }
      const rawOps = Array.isArray(c.args.ops) ? c.args.ops : c.args.operations;
      const norm = normalizeCompact033Ops(c.args.path, c.args.revision, rawOps, visible, mergeDupFiles);
      if (norm.error) return norm;
      expanded.push({
        ...c,
        args: { path: c.args.path, revision: c.args.revision, operations: norm.operations },
      });
      continue;
    }

    if (!Array.isArray(c.args.operations)) {
      return { error: { code: 'INVALID_ARGUMENT', output: 'Edit requires operations, path+revision+ops, or files[].' } };
    }
    expanded.push(c);
  }
  return { edits: expanded };
}

// Validate the whole group before the first write. Later Pi calls receive
// the same atomic receipt under their own call IDs. Never execute twice.
//
// compactEdit (8th arg, default false) enables the 0.3.3 compact operations:
// {at/start,end,find,replace}, {at/start,end,text}, {before/after,text},
// {del}, and atomic multi-file {files:[{path,revision,ops}]}.
// minimalAdvice (9th arg, default true) attaches non-blocking advisory text
// (<= 240 bytes) as plan.advice or plan.rejection.advice. It never changes
// validation, permissions, evidence, or what gets written.
export function prepareEdits(group,definitions,req,events,task,intent,writableSet=null,compactEdit=false,minimalAdvice=true,targeted=false,cycle=false,lean062=false,joinDeletes=false) {
  const fail=(output,code='VISIBLE_EDIT_EVIDENCE_REQUIRED',extra={})=>({rejection:{status:'rejected',complete:true,output,
    data:{code,...extra}}});
  let adviceInput={task,intent,edits:group};
  const plan=(()=>{
    if(intent.goal==='read-only')return fail('Read-only task. No files changed.');
    const edits=[];
    for(const c of group) {
      let parsed;
      try {
        parsed=validateToolCall(definitions,{type:'toolCall',name:c.name,id:c.callId,arguments:structuredClone(c.args)});
      } catch {return fail('Invalid edit arguments. Resend one valid operations array.');}
      if(!isDeepStrictEqual(c.args,parsed))return fail('Use exact edit field types. No writes attempted.');
      // parsed is a validated deep copy. Never mutate the recorded tool call.
      if (lean062 && compactEdit) {
        for (const entry of Array.isArray(parsed.files) ? parsed.files : [parsed]) {
          const ops=entry?.ops ?? entry?.operations;
          if (!Array.isArray(ops) || ops.length>32) continue;
          for (const op of ops) {
            if (!op || typeof op!=='object') continue;
            if (Object.hasOwn(op,'del') && Object.keys(op).length!==1)
              return fail('Use {del:line} or {del:[start,end]} alone. No count or at.','INVALID_ARGUMENT');
            // A multiline literal anchored at N spans exactly its own number
            // of lines. No fuzzy search and no fallback outside that range.
            if (Number.isSafeInteger(op.at) && op.at>0 && typeof op.find==='string' &&
                typeof op.replace==='string' && Object.keys(op).length===3 &&
                op.find.includes('\n') && !op.find.includes('\r')) {
              const lines=op.find.split('\n',401).length;
              if (lines>400 || !Number.isSafeInteger(op.at+lines-1))
                return fail('Use a shorter literal range.','INVALID_ARGUMENT');
              op.start=op.at;
              op.end=op.at+lines-1;
              delete op.at;
            }
          }
        }
      }
      const {finalSummary,...args}=lean062 && compactEdit ? parsed : c.args;
      if(finalSummary!==undefined&&!stage16SummaryValid(finalSummary))return fail('Invalid finalSummary.');
      edits.push({...c,args});
    }
    if (writableSet) {
      const denied = requestedEditPaths(edits).filter(p => !writableSet.has(p)).sort();
      if (denied.length) {
        const verb = denied.length === 1 ? 'is' : 'are';
        return fail(
          `WRITE_DENIED: ${denied.join(', ')} ${verb} read-only.\nNo files were changed.\nReplan using writable files. Previously read revisions remain valid.`,
          'WRITE_DENIED',
          { deniedPaths: denied },
        );
      }
    }
    const visible = stage20VisibleRows(req, events);
    const kept=[];
    if (compactEdit && targeted) {
      const gaps=missingAnchors(edits,visible);
      if (gaps.length) {
        const split=gaps[0].lastIndexOf(':');
        const reason=visible?.get(gaps[0].slice(0,split))?.rows.size
          ? 'Missing visible source L'+gaps[0].slice(split+1) : 'No reliable visible rows';
        return fail(reason+'. Read together: '+JSON.stringify(gaps).slice(0,600)+'. Retry entire edit.','VISIBLE_EDIT_EVIDENCE_REQUIRED',cycle?{gaps}:{});
      }
    }
    let prepared = edits;
    if (compactEdit) {
      const exp = expandCompact033Edits(targeted ? bindVisibleRevisions(edits,visible) : edits, visible, Boolean(lean062 || joinDeletes));
      if (exp.error) return fail(exp.error.output, exp.error.code);
      prepared = targeted ? exp.edits.map(c=>protectBody(c,visible,kept)) : exp.edits;
    }
    const normalizedEdits = prepared.map(c => canonicalizeLineEdit(c, visible,joinDeletes));
    const bindings=[],issues=new Map();
    const accepted=stage20EditEvidence(req,events,normalizedEdits,task,bindings,issues);
    if(accepted.length!==normalizedEdits.length)return fail(issues.values().next().value??
      'Whole edit rejected. Check permissions and read only missing target lines at the current revision.');
    const resolved=normalizedEdits.map(c=>resolveLineEdit(c,bindings));
    if(resolved.some(c=>!c))return fail('Invalid visible range.');
    const operations=resolved.flatMap(c=>c.args.operations);
    if(operations.length>32)return fail('At most 32 operations per atomic batch.');
    adviceInput={task,intent,operations};
    if(resolved.length===1)return {...(kept.length?{kept}:{}),args:resolved[0].args,boundStarts:resolved[0].boundStarts};
    const boundStarts=resolved.flatMap(c=>c.boundStarts??c.args.operations.map(()=>null));
    return {...(kept.length?{kept}:{}),args:{operations},...(boundStarts.some(x=>x!==null)?{boundStarts}:{})};
  })();
  if (minimalAdvice) {
    const advice = minimalEditAdvice(adviceInput);
    if (advice) {
      if (plan.rejection) plan.rejection.advice = advice;
      else plan.advice = advice;
    }
  }
  return plan;
}
