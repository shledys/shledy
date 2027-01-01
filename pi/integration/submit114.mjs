// Shledy 0.11.4 Mechanisms 1, 2 & 3:
// - Compact structural edit lowering via Rust intelligence-r03 (`lowerEdits`) with safe fallback
// - Local cross-file contract verification (`analyzePatchContract`) + `audit111` + `check075`
// - Adaptive single-request local completion with at most ONE targeted review turn for unresolved risks
// - Strict partial retry (`retry` id + revision lock + duplicate suppression + full-batch re-evaluation)

import {createHash} from 'node:crypto';
import {inspectWritableFile} from '../orchestration/proposal.mjs';
import {check075} from '../loop/check.mjs';
import {decodeBytes} from '../../dist/src/workspace/policy.js';
import {nativeTools} from '../intelligence/intelligence.mjs';
import {preview111,audit111} from './control111.mjs';
import {behavior113} from './submit113.mjs';
import {analyzePatchContract} from './contract114.mjs';

const hash = x => createHash('sha256').update(JSON.stringify(x)).digest('hex');
const text = {type:'string'};
const int1 = {type:'integer', minimum:1};
const object = (properties, required = Object.keys(properties)) =>
  ({type:'object', properties, required, additionalProperties:false});

const STRUCTURAL_OPS = ['replace','replace_body','replace_symbol','insert_after','insert_before','insert_member','replace_lines'];

// Compact unified edit schema: classic {oldText, newText} OR structural op lowered by Rust.
// Avoids registering a duplicate tool (adds only ~310 bytes over 0.11.3 submit_patch).
const classicEditItem = object({oldText:text, newText:text});
const structuralEditItem = {
  type:'object',
  properties:{
    oldText:text,
    newText:text,
    op:{type:'string', enum:STRUCTURAL_OPS},
    symbol:text,
    anchor:text,
    startLine:int1,
    endLine:int1,
    text,
    segments:{type:'array', minItems:1, maxItems:64, items:{anyOf:[text, {type:'array', minItems:2, maxItems:2, items:int1}]}},
  },
  additionalProperties:false,
};

function buildSpec(hasNativeLower) {
  const editItem = hasNativeLower ? structuralEditItem : classicEditItem;
  const files = {
    type:'array', minItems:0, maxItems:32,
    items:object({path:text, edits:{type:'array', minItems:1, maxItems:128, items:editItem}}),
  };
  return {
    name:'submit_patch',
    description: hasNativeLower
      ? 'Finish with one checked patch (call alone). Use compact structural ops (op: replace_body|replace_symbol|insert_after|insert_before|insert_member|replace_lines with symbol/anchor/text or segments:[str|[start,end]]) OR exact oldText/newText. Set complete=true when done. On rejection/review, pass retry id with ONLY affected files, or confirm=true.'
      : 'Finish with one checked multi-file patch (call alone). Use unique exact oldText/newText. Set complete=true when done. On rejection/review, pass retry id with ONLY affected files, or confirm=true.',
    parameters:object({files, summary:text, complete:{type:'boolean'}, retry:text, confirm:{type:'boolean'}}, ['summary','complete']),
  };
}

export function schemaCostComparison() {
  const classic = buildSpec(false);
  const structural = buildSpec(true);
  return {
    classicBytes: Buffer.byteLength(JSON.stringify(classic), 'utf8'),
    structuralBytes: Buffer.byteLength(JSON.stringify(structural), 'utf8'),
    deltaBytes: Buffer.byteLength(JSON.stringify(structural), 'utf8') - Buffer.byteLength(JSON.stringify(classic), 'utf8'),
  };
}

function validKeys(x, keys) {
  return x && typeof x === 'object' && !Array.isArray(x) && Object.keys(x).every(k => keys.includes(k));
}

function reject(code, path, info, extra = {}) {
  throw Object.assign(Error(code), {reason:code, path, info, ...extra});
}

function nearby(body, entry) {
  const lines = body.split('\n');
  const anchors = entry.edits.flatMap(e => {
    const s = e.oldText ?? e.anchor ?? e.symbol ?? '';
    return typeof s === 'string' ? s.split('\n') : [];
  }).map(x => x.trim()).filter(x => x.length > 3).sort((a, b) => b.length - a.length).slice(0, 5);
  const found = lines.findIndex(line => anchors.some(a => line.includes(a)));
  if (found < 0) return '';
  return lines.slice(Math.max(0, found - 3), found + 6).join('\n').slice(0, 900);
}

function isStructuralEdit(e) {
  return Boolean(e && typeof e === 'object' && (e.op !== undefined || e.segments !== undefined || e.symbol !== undefined || e.anchor !== undefined || e.startLine !== undefined));
}

function validateEditItem(e) {
  if (!e || typeof e !== 'object' || Array.isArray(e)) return false;
  if (!isStructuralEdit(e)) {
    return validKeys(e, ['oldText','newText']) && typeof e.oldText === 'string' && typeof e.newText === 'string';
  }
  const allowed = ['oldText','newText','op','symbol','anchor','startLine','endLine','text','segments'];
  if (!validKeys(e, allowed)) return false;
  if (typeof e.op !== 'string' || !STRUCTURAL_OPS.includes(e.op)) return false;
  if (e.op === 'replace') return typeof e.oldText === 'string' && typeof e.newText === 'string';
  if (e.text !== undefined && typeof e.text !== 'string') return false;
  if (e.segments !== undefined && !Array.isArray(e.segments)) return false;
  if (e.text === undefined && e.segments === undefined) return false;
  return true;
}

/**
 * Lower an entry's edits (either classic oldText/newText or Rust structural ops) into
 * canonical LF-normalized text AND exact verified `{oldText, newText}` replacements.
 * Enforces parity: applying the lowered edits via `preview111` MUST match `res.normalized`.
 */
export function lowerFileEntry({path, normalized, edits, visibleRanges, native = nativeTools()}) {
  const hasStruct = edits.some(isStructuralEdit);
  if (!hasStruct) {
    const next = preview111(normalized, edits);
    return {
      normalized: next,
      edits: edits.map(e => ({oldText:e.oldText.replaceAll('\r\n','\n'), newText:e.newText.replaceAll('\r\n','\n')})),
      structural: 0,
      reused: 0,
      argBytes: Buffer.byteLength(JSON.stringify(edits), 'utf8'),
      expandedBytes: Buffer.byteLength(JSON.stringify(edits), 'utf8'),
      usedNative: false,
    };
  }
  if (!native?.lowerEdits) {
    reject('NATIVE_UNAVAILABLE', path, 'Native structural edit lowering is unavailable; resubmit using exact oldText/newText.');
  }
  const req = {
    path,
    source: normalized,
    ops: edits,
    ...(visibleRanges ? {visibleRanges} : {}),
  };
  const res = native.lowerEdits(req);
  if (!res || !res.ok) {
    reject(res?.code ?? 'STRUCTURAL_EDIT_FAILED', path, res?.message ?? 'Structural edit lowering failed.');
  }
  // Parity check: lowered exact oldText/newText edits must produce the exact same file bytes!
  const verifiedNext = preview111(normalized, res.edits);
  if (verifiedNext !== res.normalized) {
    reject('PARITY_MISMATCH', path, 'Lowered edits did not match structural preview; use exact oldText/newText.');
  }
  const argBytes = Buffer.byteLength(JSON.stringify(edits), 'utf8');
  const expandedBytes = Buffer.byteLength(JSON.stringify(res.edits), 'utf8');
  return {
    normalized: res.normalized,
    edits: res.edits,
    structural: res.stats?.structural ?? edits.filter(isStructuralEdit).length,
    reused: res.stats?.reused ?? 0,
    argBytes,
    expandedBytes,
    usedNative: true,
  };
}

export function submission114({writable, verified, prompt, project, native = nativeTools(), enableReview = true, deadlineMs = Infinity, remainingRequests = () => 9}) {
  let targets, config, coverage = {}, retained = null, failures = 0, reviews = 0, closed = false;
  const seen = new Set();
  const counts = {
    repairBytesRemoved: 0,
    offers: 0,
    submissions: 0,
    rejections: 0,
    deltas: 0,
    accepted: 0,
    reviewsTriggered: 0,
    reviewsConfirmed: 0,
    reviewsAmended: 0,
    structuralOps: 0,
    reusedSegments: 0,
    structuralBytesSaved: 0,
    nativeUsed: false,
    contractChecks: 0,
    contractProvenBlocks: 0,
    contractRiskWitnesses: 0,
    routeReasons: [],
    witnessCodes: [],
    rejectCodes: [],
  };

  const hasNativeLower = Boolean(native?.lowerEdits);
  const spec = buildSpec(hasNativeLower);

  function baseRevHash() {
    const pairs = [...(targets ?? [])].sort().map(p => [p, config?.revisions?.[p] ?? '']);
    return hash(pairs);
  }

  function enable(plan, revisions, planCoverage = {}) {
    if (!plan?.allWritableComplete || !plan.full || !writable.length) return false;
    const full = [...plan.targets, ...(plan.writableDocs ?? [])].filter(t => t.complete).map(t => t.path);
    if (!writable.every(p => full.includes(p) && typeof revisions[p] === 'string')) return false;
    config = {writable, revisions};
    targets = new Set(writable);
    coverage = planCoverage ?? {};
    return true;
  }

  // Keep prompt prefix immutable for caching; repairFrame is a safe no-op in 0.11.4.
  function repairFrame() {}

  function offer(req) {
    if (!targets || closed || failures >= 3 || project.extra.size || !req.tools.some(t => t.name === 'edit')) return;
    if (req.input.some(i => i.type === 'function_call' && i.name === 'edit')) return;
    req.tools.push(spec);
    counts.offers++;
  }

  async function accept(call, work) {
    counts.submissions++;
    let data, combined;
    const curBaseRev = baseRevHash();
    try {
      if (!targets || closed || failures >= 3 || project.extra.size) reject('NOT_AVAILABLE');
      try { data = JSON.parse(call.arguments); }
      catch { reject('INVALID_JSON', undefined, 'Malformed JSON arguments in submit_patch.'); }
      if (!validKeys(data, ['summary','files','complete','retry','confirm']) ||
          data.complete !== true || typeof data.summary !== 'string' || !data.summary.trim() || data.summary.length > 1600) {
        reject('INVALID_SUBMISSION');
      }
      if (data.confirm !== undefined && typeof data.confirm !== 'boolean') reject('INVALID_SUBMISSION');
      const isConfirm = data.confirm === true;
      const incomingFiles = data.files ?? [];
      if (!Array.isArray(incomingFiles) || incomingFiles.length > 32) reject('INVALID_SUBMISSION');
      if (!isConfirm && incomingFiles.length === 0) reject('INVALID_SUBMISSION');

      if (data.retry !== undefined) {
        if (!retained || data.retry !== retained.id) reject('STALE_RETRY');
        if (retained.baseRevHash !== curBaseRev) reject('STALE_REVISION', undefined, 'Workspace revisions changed since previous attempt; old delta refused.');
      } else if (isConfirm) {
        reject('INVALID_SUBMISSION', undefined, 'confirm=true requires a valid retry id.');
      }

      const batch = new Map(data.retry ? retained.files : []);
      const incomingPaths = new Set();
      for (const entry of incomingFiles) {
        if (!validKeys(entry, ['path','edits']) || !targets.has(entry.path) || incomingPaths.has(entry.path) ||
            !Array.isArray(entry.edits) || !entry.edits.length || entry.edits.length > 128 ||
            entry.edits.some(x => !validateEditItem(x))) {
          reject('INVALID_FILE_OR_EDITS', entry?.path);
        }
        incomingPaths.add(entry.path);
        batch.set(entry.path, entry);
      }
      if (!batch.size || batch.size > 32) reject('TOO_MANY_FILES');
      const wasReviewReply = Boolean(data.retry && retained?.reviewPending);
      if (data.retry && incomingFiles.length > 0) counts.deltas++;

      const key = hash([...batch].sort(([a],[b]) => a.localeCompare(b)));
      if (!isConfirm && seen.has(key)) reject('UNCHANGED_PROPOSAL', undefined, 'Identical patch was already evaluated. Change the affected file or pass confirm=true after review.');
      if (!isConfirm) seen.add(key);
      combined = batch;

      const after = new Map(verified);
      const loweredFinalEdits = [];
      let batchStructOps = 0, batchReused = 0, batchArgBytes = 0, batchExpandedBytes = 0;

      for (const [path, entry] of batch) {
        const info = inspectWritableFile(work, path, config);
        if (!info.raw.equals(verified.get(path))) reject('STALE_REVISION', path);
        let lowered;
        try {
          const lineCount = info.normalized.endsWith('\n')
            ? Math.max(1, info.normalized.split('\n').length - 1)
            : Math.max(1, info.normalized.split('\n').length);
          const rawVis = coverage[path] ?? [[1, lineCount]];
          const clampedVis = rawVis.map(([a, b]) => [Math.max(1, Math.min(a, lineCount)), Math.max(1, Math.min(b, lineCount))]);
          lowered = lowerFileEntry({
            path,
            normalized: info.normalized,
            edits: entry.edits,
            visibleRanges: clampedVis,
            native,
          });
        } catch (e) {
          reject(e.reason ?? e.code ?? 'ANCHOR', path, e.info ?? e.message ?? nearby(info.normalized, entry));
        }
        batchStructOps += lowered.structural;
        batchReused += lowered.reused;
        batchArgBytes += lowered.argBytes;
        batchExpandedBytes += lowered.expandedBytes;
        if (lowered.usedNative) counts.nativeUsed = true;

        const next = lowered.normalized;
        const b = Buffer.from((info.hasBom ? '\uFEFF' : '') + (info.hasCrlf ? next.replaceAll('\n', '\r\n') : next));
        if (b.length > 1048576 || b.equals(info.raw)) reject('SIZE_OR_NO_CHANGE', path);
        decodeBytes(b);
        const problem = await check075(path, next, info.normalized) || behavior113(prompt, path, info.normalized, next);
        if (problem) reject('CHECK_FAILED', path, problem);
        after.set(path, b);
        loweredFinalEdits.push({path, edits: lowered.edits});
      }

      // Evaluate full combined batch: existing audit111 + Mechanism 1 cross-file contract check.
      const changedPaths = [...batch.keys()];
      const audit = await audit111(prompt, verified, after, changedPaths);
      if (audit.issue || audit.unconfirmed) {
        reject('CONTRACT', undefined, audit.hint ?? 'Required deliverables remain unconfirmed.');
      }

      counts.contractChecks++;
      const contract = analyzePatchContract({prompt, before: verified, after, changed: changedPaths, native});
      if (contract.status === 'proven_defect' && contract.proven.length > 0) {
        counts.contractProvenBlocks++;
        const first = contract.proven[0];
        reject('CONTRACT_VIOLATION', first.path, contract.proven.slice(0, 3).map(x => x.message).join(' | '));
      }

      // Mechanism 2: Adaptive single-request gate.
      // Only trigger at most ONE targeted review turn if Mechanism 1 reports unresolved high-signal risk(s)
      // AND this is not already a review reply AND time/request budget remains.
      const timeLeft = deadlineMs - Date.now();
      const canReview = enableReview && reviews < 1 && !wasReviewReply && !isConfirm && remainingRequests() >= 1 && timeLeft > 90000;
      if (contract.status === 'risk' && contract.risks.length > 0 && canReview) {
        reviews++;
        counts.reviewsTriggered++;
        counts.contractRiskWitnesses += contract.risks.length;
        counts.routeReasons.push('targeted-contract-review');
        for (const r of contract.risks) if (!counts.witnessCodes.includes(r.code)) counts.witnessCodes.push(r.code);
        seen.add(key);
        const retryId = hash([curBaseRev, ...batch]).slice(0, 20);
        retained = {id: retryId, baseRevHash: curBaseRev, files: new Map(batch), reviewPending: true};
        const witnesses = contract.risks.map(r => ({
          code: r.code,
          path: r.path,
          line: r.line,
          condition: r.condition,
          snippet: r.snippet,
        }));
        return {
          review: true,
          feedback: JSON.stringify({
            status: 'review_requested',
            note: 'Static contract check only (tests were NOT executed). All files passed preflight and are retained on host.',
            witnesses,
            retry: retryId,
            retained: [...batch.keys()],
            next: `Do NOT call read; all files are already visible above. Inspect ONLY the witness(es) above. If your patch already satisfies them, call submit_patch with retry="${retryId}", confirm=true, complete=true, summary="confirmed" (no files needed). Otherwise call submit_patch with retry="${retryId}", complete=true and ONLY the affected file entries.`,
          }),
        };
      }

      // Accepted!
      seen.add(key);
      if (wasReviewReply) {
        if (isConfirm && incomingFiles.length === 0) {
          counts.reviewsConfirmed++;
          counts.routeReasons.push('review-confirmed');
        } else {
          counts.reviewsAmended++;
          counts.routeReasons.push('review-amended');
        }
      } else {
        counts.routeReasons.push('accept-local');
      }
      counts.structuralOps += batchStructOps;
      counts.reusedSegments += batchReused;
      if (batchExpandedBytes > batchArgBytes) counts.structuralBytesSaved += (batchExpandedBytes - batchArgBytes);

      const proposal = JSON.stringify({summary: data.summary, finalEdits: loweredFinalEdits});
      if (Buffer.byteLength(proposal) > 1048576) reject('TOO_LARGE');
      counts.accepted++;
      closed = true;
      retained = null;
      return {proposal, contract: {status: contract.status, backend: contract.backend, apiCount: contract.apiMap.changedCount, edgeCount: contract.apiMap.edgeCount, risks: contract.risks.map(r => r.code)}};
    } catch (e) {
      counts.rejections++;
      failures++;
      const reason = e.reason ?? (e.code === 'REVISION_MISMATCH' ? 'STALE_REVISION' : 'INVALID_OR_STALE');
      counts.rejectCodes.push(reason);
      // Repeated malformed packets cannot be repaired with a retained file delta.
      if(reason==='INVALID_JSON'&&counts.rejectCodes.at(-2)===reason)failures=3;
      if (combined && failures < 3 && reason !== 'STALE_REVISION') {
        retained = {id: hash([curBaseRev, ...combined]).slice(0, 20), baseRevHash: curBaseRev, files: new Map(combined), reviewPending: false};
      } else if (failures >= 3 || reason === 'STALE_REVISION') {
        retained = null;
      }
      const retainedList = retained ? [...retained.files.keys()] : undefined;
      const otherRetained = retained && e.path ? retainedList.filter(p => p !== e.path) : retainedList;
      return {
        feedback: JSON.stringify({
          reason,
          path: e.path,
          detail: (e.info ?? e.message)?.slice(0, 1000),
          written: false,
          retry: retained?.id,
          retained: retainedList,
          next: retained
            ? (e.path && otherRetained?.length
                ? `Already retained on host (do NOT resend): ${JSON.stringify(otherRetained)}. Pass retry="${retained.id}" with ONLY ${JSON.stringify([e.path])}.`
                : `Pass retry="${retained.id}" replacing ONLY the affected file entries.`)
            : 'Use ordinary edit tools on current source.',
        }),
      };
    }
  }

  return {
    counts,
    enable,
    offer,
    accept,
    repairFrame,
    get available() { return !closed && failures < 3; },
    invalidate() { closed = true; retained = null; },
  };
}
