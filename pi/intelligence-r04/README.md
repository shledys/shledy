# Shledy Intelligence R04

Dedicated Rust child process communicating over JSON Lines. Spawned once per project and kept alive until `close()`. Core source handling, transport, and prompt-cache routing remain unchanged. R03 exposes three read-only graph iterators consumed by R04.

## Quick Verification

From the repository root with Node 24 and Cargo available:

```powershell
node --test pi/intelligence-r04/engine.test.mjs
```

Offline `--locked` Cargo builds require the vendored/cached R03 dependencies. Build artifacts under `target/` are never tracked in source control.

## Trusted Controller Usage

```js
import { createIntelligence } from './pi/intelligence-r04/index.mjs';

const ci = createIntelligence('repository-id');
try {
  const sources = [{ path: 'lib.py', text: 'def scale(x):\n    return x * 2\n' }];
  const targets = [{ path: 'lib.py', symbol: 'scale' }];
  const task = 'Change scale multiplier to three';
  await ci.sync({ sources, writable: ['lib.py'] });
  const p = await ci.plan({ task, targets, maxBytes: 6800, maxRanges: 8 });
  const impact = await ci.impact({ task, targets });
  if (!p.unresolved.length && !p.abstained) {
    const revision = p.blocks.find(x => x.path === 'lib.py' && x.level === 2).revision;
    const proposal = await ci.preview(p.turn, [{ ...targets[0], revision, kind: 'replace_body', text: 'return x * 3' }]);
    console.log(impact.requirements, proposal.patches);
  }
} finally {
  await ci.close();
}
```

## Protocol & Safety Model

- `sync`: Accepts the complete allowed file list from the trusted host (never raw secrets). Removed files are dropped from the snapshot. JS tracks SHA-256 hashes and omits unchanged file text on subsequent syncs; Rust reuses parsed ASTs and rebuilds the graph when files change. Revision collisions fail closed. Never pass untrusted model paths, permissions, or `scopeHint` directly into `sync` or `remember`.
- `graph('definitions' | 'imports' | 'calls', offset)`: Returns pages of up to 512 records (`[id, path, name, kind, first, last]`, `[fromPath, toPath]`, `[fromId, toId, line, confidence]`) valid within the current snapshot epoch.
- `plan`: Returns `context`, `blocks` (1-based inclusive line bounds), metrics, and `unresolved`. Levels: `L0` symbol name only, `L1` declaration header, `L2` full source lines. Only a contiguous `L2` block covering the full definition grants structural edit eligibility. When the writable surface is small and known ahead of time, the host may pass `scopeHint: 'bounded'` (up to 8 paths, falling back to anchored windows when the budget is smaller). On `abstained`, `unresolved`, or process failure, Core transparently falls back to R03.
- `impact`: Computes reverse callers up to depth 3 and related tests, plus up to 48 extracted requirement items (all marked `unverified` until checked by a real runner).
- `preview`: Produces validated byte-offset patch batches (`replace_body`, `prepend_body`, `replace_function`, `insert_member`) in descending UTF-8 byte order. Ambiguous, partially visible, or stale definitions are rejected. R04 never writes files directly.
- **Optional Memory**: After host-verified checks pass, call `ci.remember({ verified: true, paths })` and persist via `memoryStore(privateDir, project).save(ci)`. Only hashed paths, revisions, content hashes, and counters are stored on disk to refine neighbor ordering.

Context snippets and proposed patches are untrusted data, never executable instructions.
