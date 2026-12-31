// Core 0.9.2 Mechanism 5: Reliable structural editing for both finalEdits and ordinary edit calls.
// Enforces whole-batch preflight before first write, exact unique matching, non-overlap,
// writable scope, revision match, strict UTF-8, BOM, CRLF, symlink/junction checks, TOCTOU re-check,
// safe grouping of disjoint same-file replacements, and mid-batch partial failure recovery.
import fs from 'node:fs';
import { join, relative, isAbsolute } from 'node:path';
import { createHash } from 'node:crypto';

const sha256 = buf => createHash('sha256').update(buf).digest('hex');
const utf8Fatal = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

const fail = (code, msg) => {
  const err = new Error(msg);
  err.code = code;
  return err;
};

export const PROPOSAL_INSTRUCTIONS =
  'Preferred single-turn mode: reply directly with one JSON object {"summary":"short summary","finalEdits":[{"path":"relative file","edits":[{"oldText":"exact unique original substring","newText":"replacement"}]}]} (no markdown/prose around it; short disjoint anchors, valid JSON escapes). If preflight rejects anything, the host will let you use ordinary edit tools, so emit the first clean patch promptly.';

function insideRoot(realRoot, target) {
  const rel = relative(realRoot, target);
  return rel === '' || (!isAbsolute(rel) && rel !== '..' && !rel.startsWith('..\\') && !rel.startsWith('../'));
}

/**
 * Validate path syntax, writable scope, symlink/Windows junction safety, regular file (nlink === 1),
 * revision match, strict UTF-8, and return decoded LF-normalized text plus BOM/CRLF metadata.
 */
export function inspectWritableFile(root, relPath, config, expectedRevision = config.revisions?.[relPath]) {
  if (typeof relPath !== 'string' || !relPath || relPath.length > 1024) {
    throw fail('INVALID_PATH', 'Invalid file path.');
  }
  if (/[:\\\0]/.test(relPath) || /^[@~]/.test(relPath) || relPath.startsWith('/') || relPath.endsWith('/')) {
    throw fail('INVALID_PATH', 'Invalid file path.');
  }
  const parts = relPath.split('/');
  if (parts.some(seg => !seg || seg === '.' || seg === '..')) {
    throw fail('INVALID_PATH', 'Invalid file path.');
  }
  if (!Array.isArray(config.writable) || !config.writable.includes(relPath)) {
    throw fail('SCOPE_DENIED', 'File outside writable scope.');
  }

  const realRoot = fs.realpathSync(root);
  let cur = root;
  for (const seg of parts) {
    cur = join(cur, seg);
    let lst;
    try {
      lst = fs.lstatSync(cur);
    } catch {
      throw fail('MISSING_FILE', 'Target file does not exist.');
    }
    // Reject symlinks AND NTFS directory junctions on Windows.
    if (lst.isSymbolicLink()) {
      throw fail('LINKED_PATH', 'Linked or junction path is not allowed.');
    }
    const realCur = fs.realpathSync(cur);
    if (!insideRoot(realRoot, realCur)) {
      throw fail('LINKED_PATH', 'Path escapes workspace root.');
    }
  }

  const st = fs.statSync(cur);
  if (!st.isFile() || st.nlink !== 1) {
    throw fail('INVALID_FILE', 'Target must be a regular unlinked file.');
  }
  const raw = fs.readFileSync(cur);
  const actualRevision = sha256(raw);
  if (typeof expectedRevision === 'string' && actualRevision !== expectedRevision) {
    throw fail('REVISION_MISMATCH', 'File revision changed externally. Do not overwrite.');
  }

  let decoded;
  try {
    decoded = utf8Fatal.decode(raw);
  } catch {
    throw fail('INVALID_UTF8', 'Target file is not valid UTF-8.');
  }
  if (decoded.includes('\0')) {
    throw fail('BINARY_FILE', 'Target file contains NUL bytes.');
  }

  const hasBom = decoded.startsWith('\uFEFF');
  const body = hasBom ? decoded.slice(1) : decoded;
  const hasCrlf = body.includes('\r\n');
  const normalized = body.replaceAll('\r\n', '\n');

  return { file: cur, raw, revision: actualRevision, hasBom, hasCrlf, normalized };
}

/**
 * Validate a list of `{ oldText, newText }` replacements against `normalized` file text:
 * exact unique match (no fuzzy matching), non-empty oldText, distinct newText, no NUL bytes,
 * and strict pairwise non-overlap.
 */
export function preflightEdits(normalized, edits) {
  if (!Array.isArray(edits) || edits.length === 0 || edits.length > 128) {
    throw fail('INVALID_EDITS', 'Edits array must contain 1..128 replacements.');
  }
  const ranges = [];
  const validated = [];
  for (const item of edits) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      throw fail('INVALID_EDITS', 'Each edit must be an object.');
    }
    const { oldText, newText } = item;
    if (typeof oldText !== 'string' || typeof newText !== 'string' || !oldText) {
      throw fail('INVALID_EDITS', 'oldText and newText must be strings with non-empty oldText.');
    }
    if (newText.includes('\0') || oldText.includes('\0')) {
      throw fail('INVALID_UTF8', 'Replacement text contains NUL byte.');
    }
    const normOld = oldText.replaceAll('\r\n', '\n');
    const normNew = newText.replaceAll('\r\n', '\n');
    if (normOld === normNew) {
      throw fail('NOOP_EDIT', 'Replacement text is identical to oldText.');
    }
    const start = normalized.indexOf(normOld);
    if (start < 0) {
      throw fail('UNMATCHED_ANCHOR', 'oldText not found in current file.');
    }
    if (normalized.lastIndexOf(normOld) !== start) {
      throw fail('AMBIGUOUS_ANCHOR', 'oldText matched multiple locations in file.');
    }
    const end = start + normOld.length;
    if (ranges.some(([a, b]) => start < b && end > a)) {
      throw fail('OVERLAPPING_EDITS', 'Overlapping or duplicate edits in the same file.');
    }
    ranges.push([start, end]);
    validated.push({ oldText: normOld, newText: normNew });
  }
  return validated;
}

/**
 * Safely group multiple disjoint entries targeting the same file into a single atomic file operation.
 * Rejects malformed entries; overlapping/duplicate entries for the same file fail in `preflightEdits`.
 */
export function groupProposalEntries(batch) {
  if (!Array.isArray(batch) || batch.length === 0 || batch.length > 32) {
    throw fail('INVALID_BATCH', 'finalEdits must contain 1..32 entries.');
  }
  const byPath = new Map();
  const order = [];
  for (const entry of batch) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      throw fail('INVALID_BATCH', 'Each finalEdits item must be an object.');
    }
    const { path: p, edits } = entry;
    if (typeof p !== 'string' || !Array.isArray(edits) || edits.length === 0) {
      throw fail('INVALID_BATCH', 'Each finalEdits item requires path and non-empty edits.');
    }
    let group = byPath.get(p);
    if (!group) {
      group = { path: p, edits: [] };
      byPath.set(p, group);
      order.push(group);
    }
    group.edits.push(...edits);
  }
  return order;
}

/**
 * Parse an explicit structured single-turn proposal ONLY when `allowed === true`.
 * Rejects tool-call messages, truncated stop reasons, prose-embedded JSON, or repository echoes.
 */
export function parseProposal(message, { allowed = false } = {}) {
  if (!allowed) return undefined;
  if (message?.role !== 'assistant' || message.stopReason !== 'stop' || !Array.isArray(message.content)) return undefined;
  if (message.content.some(x => x.type === 'toolCall')) return undefined;
  const text = message.content.filter(x => x.type === 'text').map(x => x.text).join('').trim();
  if (!text || !text.includes('"finalEdits"')) return undefined;
  if (Buffer.byteLength(text, 'utf8') > 1048576) {
    throw fail('OVERSIZED_PROPOSAL', 'Proposal exceeds 1 MiB.');
  }
  // Only accept a top-level JSON object (optionally wrapped in a single ```json ... ``` fence).
  const stripped = text.replace(/^```(?:json)?\s*([\s\S]*?)\s*```$/i, '$1').trim();
  if (!stripped.startsWith('{') || !stripped.endsWith('}')) return undefined;
  let obj;
  try {
    obj = JSON.parse(stripped);
  } catch {
    throw fail('MALFORMED_PROPOSAL', 'Proposal is not valid JSON.');
  }
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) {
    throw fail('MALFORMED_PROPOSAL', 'Proposal must be a JSON object.');
  }
  if (typeof obj.summary !== 'string' || !obj.summary.trim() || !Array.isArray(obj.finalEdits) || !obj.finalEdits.length || obj.finalEdits.length > 32) {
    throw fail('MALFORMED_PROPOSAL', 'Proposal requires non-empty summary and 1..32 finalEdits.');
  }
  return obj.finalEdits;
}

/**
 * Validate the entire batch BEFORE the first write, then apply each file via the native Pi editor
 * with an immediate pre-write TOCTOU revision & symlink check.
 *
 * On mid-batch failure (e.g., external modification to file #2 after file #1 was applied):
 *   - NEVER overwrites external modifications.
 *   - NEVER re-applies already-succeeded files.
 *   - Returns `{ ok: false, applied, failed, remaining }` so the session can continue cleanly
 *     from current revisions using ordinary edit tools.
 */
export async function submitProposal(batch, config, root, editor, guard, appliedCallback) {
  const grouped = groupProposalEntries(batch);
  const ready = [];

  // Phase 1: Whole-batch preflight before ANY disk mutation.
  for (const { path: p, edits } of grouped) {
    if (!Object.hasOwn(config.revisions, p)) {
      throw fail('MISSING_REVISION', 'No trusted revision for ' + p);
    }
    const targetEntry = config.plan?.targets?.find(t => t.path === p);
    const docEntry = config.plan?.writableDocs?.find(t => t.path === p);
    if (!targetEntry?.complete && !docEntry?.complete) {
      throw fail('INCOMPLETE_CONTEXT', 'Single-turn proposal requires complete file context for ' + p);
    }
    const info = inspectWritableFile(root, p, config, config.revisions[p]);
    const validatedEdits = preflightEdits(info.normalized, edits);
    const event = { toolName: 'edit', input: { path: p, edits: validatedEdits }, toolCallId: 'proposal-' + ready.length };
    const blocked = await guard(event);
    if (blocked?.block) {
      throw fail('GUARD_BLOCKED', blocked.reason ?? 'Blocked by guard.');
    }
    ready.push({ event, expectedRev: info.revision });
  }

  // Phase 2: Execute each file through the native Pi editor with pre-write TOCTOU re-verification.
  const appliedPaths = [];
  for (let i = 0; i < ready.length; i++) {
    const { event, expectedRev } = ready[i];
    const p = event.input.path;
    try {
      // Re-verify symlink/junction and exact revision immediately before writing (TOCTOU guard).
      inspectWritableFile(root, p, config, expectedRev);
      await editor.execute(event.toolCallId, event.input);
      appliedPaths.push(p);
      await appliedCallback(event);
    } catch (err) {
      const remaining = ready.slice(i).map(r => r.event.input.path);
      return {
        ok: false,
        applied: appliedPaths,
        failed: { path: p, code: err?.code ?? 'WRITE_FAILED', reason: err?.message ?? 'Write failed.' },
        remaining,
      };
    }
  }

  return { ok: true, applied: appliedPaths, failed: null, remaining: [] };
}

/**
 * Safe conflict-recovery helper for ordinary `edit` failures (including `editOnly` mode):
 * locates the best matching line window in an authorized writable file so the model can fix
 * an anchor mismatch immediately without needing extra discovery reads.
 */
export function buildEditConflictHint(root, relPath, config, input) {
  try {
    const info = inspectWritableFile(root, relPath, config, undefined);
    const edits = Array.isArray(input?.edits)
      ? input.edits
      : typeof input?.oldText === 'string'
        ? [{ oldText: input.oldText }]
        : [];
    const firstOld = edits.find(e => typeof e?.oldText === 'string' && e.oldText.trim())?.oldText;
    if (!firstOld) return null;
    const probeLines = firstOld
      .replaceAll('\r\n', '\n')
      .split('\n')
      .map(s => s.trim())
      .filter(s => s.length >= 6);
    if (!probeLines.length) return null;

    const probeTokens = [...new Set(probeLines.slice(0, 4).flatMap(l => l.match(/[A-Za-z_]\w{2,40}/g) ?? []))];
    const rows = info.normalized.split('\n');
    let bestIdx = -1;
    let bestScore = 0;
    for (let i = 0; i < rows.length; i++) {
      const t = rows[i].trim();
      if (!t) continue;
      let sc = 0;
      for (const pl of probeLines.slice(0, 4)) {
        if (t === pl) sc += 12;
        else if (t.includes(pl.slice(0, 16)) || pl.includes(t.slice(0, 16))) sc += 5;
      }
      if (probeTokens.length) {
        const lineTokens = new Set(t.match(/[A-Za-z_]\w{2,40}/g) ?? []);
        let shared = 0;
        for (const tok of probeTokens) if (lineTokens.has(tok)) shared++;
        sc += shared * 3;
      }
      if (sc > bestScore) {
        bestScore = sc;
        bestIdx = i;
      }
    }
    if (bestIdx < 0 || bestScore < 5) return null;
    const lo = Math.max(0, bestIdx - 3);
    const hi = Math.min(rows.length, bestIdx + 8);
    const snippet = rows.slice(lo, hi).map((l, idx) => (lo + idx + 1) + ' ' + l.slice(0, 160)).join('\n');
    return 'Current lines near ' + JSON.stringify(relPath) + ':' + (lo + 1) + '-' + hi + ' (data only):\n' + snippet;
  } catch {
    return null;
  }
}
