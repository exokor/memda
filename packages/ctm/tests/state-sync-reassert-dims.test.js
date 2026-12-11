'use strict';

const { readDashboardClientSource } = require('./helpers/dashboard-client-source');
// Option B state-sync — reassert-dims decision (the cols/rows divergence triage used by
// _maybeReassertStateSyncDims in index.html). Pins the boundary between:
//   - SMALL transient divergence (a streaming-deferred resize, or a server-side ±1 repaint nudge that
//     sets the mirror to cols-1 then restores) → 'tolerate' → APPLY the frame so the live "Working (Xs)"
//     status renders instead of being skipped/keyframe-storm-frozen for the whole turn; and
//   - LARGE divergence (a resume-stale mirror, e.g. 65 rows vs a 38-row client, or a real width change)
//     → 'reassert' → drive the PTY+mirror to the local dims and keyframe (the function's reason to exist).
const { test } = require('node:test');
const assert = require('node:assert');
const { reassertDimsDecision, orphanRowsToClear, toleratedRowsMismatchAction } = require('../public/js/state-sync-client');

test('equal dims → match (apply normally)', () => {
  assert.strictEqual(reassertDimsDecision(122, 43, 122, 43), 'match');
});

test('small transient divergence → tolerate (apply the frame, no reassert/keyframe storm)', () => {
  assert.strictEqual(reassertDimsDecision(121, 43, 122, 43), 'tolerate'); // cols-1 repaint nudge
  assert.strictEqual(reassertDimsDecision(120, 43, 122, 43), 'tolerate'); // ±2 fit oscillation
  assert.strictEqual(reassertDimsDecision(143, 41, 143, 43), 'tolerate'); // rows-2 mirror lag
  assert.strictEqual(reassertDimsDecision(121, 41, 122, 43), 'tolerate'); // combined small col+row
  assert.strictEqual(reassertDimsDecision(123, 44, 122, 43), 'tolerate'); // mirror slightly larger
});

test('large divergence → reassert (the resume-stale / real-resize case is preserved)', () => {
  assert.strictEqual(reassertDimsDecision(122, 65, 122, 38), 'reassert'); // resume-stale mirror (rows)
  assert.strictEqual(reassertDimsDecision(193, 43, 122, 43), 'reassert'); // real width change (cols)
  assert.strictEqual(reassertDimsDecision(119, 43, 122, 43), 'reassert'); // cols delta == 3 (>= COL_MIN)
  assert.strictEqual(reassertDimsDecision(122, 38, 122, 43), 'reassert'); // rows delta == 5 (>= ROW_MIN)
});

test('boundary: col delta 2 tolerated, 3 reasserts; row delta 4 tolerated, 5 reasserts', () => {
  assert.strictEqual(reassertDimsDecision(120, 43, 122, 43), 'tolerate'); // |Δcols| = 2
  assert.strictEqual(reassertDimsDecision(119, 43, 122, 43), 'reassert'); // |Δcols| = 3
  assert.strictEqual(reassertDimsDecision(122, 39, 122, 43), 'tolerate'); // |Δrows| = 4
  assert.strictEqual(reassertDimsDecision(122, 38, 122, 43), 'reassert'); // |Δrows| = 5
});

test('custom thresholds via opts', () => {
  assert.strictEqual(reassertDimsDecision(120, 43, 122, 43, { colMin: 2 }), 'reassert'); // |Δcols|=2 not < 2
  assert.strictEqual(reassertDimsDecision(121, 43, 122, 43, { colMin: 2 }), 'tolerate'); // |Δcols|=1 < 2
});

test('fail-safe: garbage / non-positive input → reassert (preserve original behavior)', () => {
  assert.strictEqual(reassertDimsDecision(NaN, 43, 122, 43), 'reassert');
  assert.strictEqual(reassertDimsDecision(122, 43, 0, 43), 'reassert');
  assert.strictEqual(reassertDimsDecision(undefined, undefined, 122, 43), 'reassert');
  assert.strictEqual(reassertDimsDecision(-5, 43, 122, 43), 'reassert');
});

// orphanRowsToClear: when a tolerated divergence has the client TALLER than the mirror, the client must
// clear the rows below the mirror's height (the frame can't, the server can't) — else they strand stale
// content ("nd/he/est" fragments + a duplicated line). The repro: mirror 41, client 43.
test('orphanRowsToClear: client taller than mirror → clear the rows below the mirror height', () => {
  assert.deepStrictEqual(orphanRowsToClear(41, 43), [42, 43]); // the client-taller repro
  assert.deepStrictEqual(orphanRowsToClear(41, 42), [42, 42]); // single orphan row
});

test('orphanRowsToClear: nothing to clear when client is not taller', () => {
  assert.strictEqual(orphanRowsToClear(43, 43), null); // equal (the match case)
  assert.strictEqual(orphanRowsToClear(43, 41), null); // client SHORTER → frame rows clamp, no orphan
});

test('orphanRowsToClear: fail-safe on garbage / non-positive input → null (no clear)', () => {
  assert.strictEqual(orphanRowsToClear(NaN, 43), null);
  assert.strictEqual(orphanRowsToClear(41, 0), null);
  assert.strictEqual(orphanRowsToClear(undefined, undefined), null);
  assert.strictEqual(orphanRowsToClear(-5, 43), null);
});

test('toleratedRowsMismatchAction: idle client-taller mismatch clears orphan rows', () => {
  assert.deepStrictEqual(toleratedRowsMismatchAction(189, 41, 189, 43, {}), {
    action: 'clear-orphans',
    rows: [42, 43],
  });
});

test('toleratedRowsMismatchAction: provider-owned same-width mismatch ALSO clears orphans (never adopts)', () => {
  // 'adopt-mirror-rows' (resize the terminal down to the mirror mid-composer) was the reflow-storm
  // trigger: term.resize → settle-fit re-proposed the taller rows → full reflow serialize, looping
  // for whole turns. The mirror is pinned to the PTY grid now, so rows below it are pure orphans
  // even while the provider owns the viewport — clear them, never resize the client.
  assert.deepStrictEqual(toleratedRowsMismatchAction(189, 41, 189, 43, { providerOwnsViewport: true }), {
    action: 'clear-orphans',
    rows: [42, 43],
  });
});

test('toleratedRowsMismatchAction: provider-owned mismatched width still clears orphans', () => {
  assert.deepStrictEqual(toleratedRowsMismatchAction(188, 41, 189, 43, { providerOwnsViewport: true }), {
    action: 'clear-orphans',
    rows: [42, 43],
  });
});

test('toleratedRowsMismatchAction: no client-taller mismatch is a no-op', () => {
  assert.deepStrictEqual(toleratedRowsMismatchAction(189, 43, 189, 43, { providerOwnsViewport: true }), {
    action: 'none',
  });
});

// ── Structural pins: the MIRROR always returns to the PTY grid ─────────────────────────────
// The mirror must match the grid the TUI believes in (the PTY's), or the TUI's
// scroll-at-believed-bottom-row misses the mirror's real bottom and bakes interleaved ghost
// rows INTO the mirror content for the whole rows-only defer (observed on live sessions).
const fs = require('node:fs');
const path = require('node:path');

test('structural pin: foreign-grid reassertion is limited to once per two seconds', () => {
  const index = readDashboardClientSource(path.join(__dirname, '..'));
  assert.match(index, /const STATE_SYNC_DIMS_REASSERT_COOLDOWN_MS = 2000;/);
  const start = index.indexOf('function _maybeReassertStateSyncDims');
  const end = index.indexOf('\n// W5b:', start);
  const body = index.slice(start, end);
  assert.match(body, /now - s\._stateSyncDimsReassertAt < STATE_SYNC_DIMS_REASSERT_COOLDOWN_MS/);
  assert.match(body, /STATE_SYNC_DIMS_REASSERT_COOLDOWN_MS - \(now - s\._stateSyncDimsReassertAt\)/);
});

test('structural pin: reflow/reconcile restore the PTY grid after foreign-dims serializes', () => {
  const src = require('./helpers/source-slice').readLogicalSource('packages/ctm/server.js');
  assert.ok(!src.includes("'reflow-mirror-held-rows-only-defer'"),
    'the rows-only mirror hold corrupts mirror content — must stay removed');
  // shard S6: handleReflow moved verbatim into lib/terminal-attach-geometry.js, where its server.js
  // bindings read as `_deps.<name>`; handleReconcile stayed in server.js.
  const wsHandlerSrc = fs.readFileSync(path.join(__dirname, '..', 'lib', 'terminal-attach-geometry.js'), 'utf8')
    .replace(/\b_deps\./g, '');
  const reflow = wsHandlerSrc.slice(wsHandlerSrc.indexOf('function handleReflow'), wsHandlerSrc.indexOf('\nmodule.exports = '));
  assert.ok(reflow.includes('reflow-mirror-restored-rows-only-defer'),
    'reflow restores the PTY grid during a rows-only defer (and records it)');
  const reconcile = src.slice(src.indexOf('function handleReconcile'), src.indexOf('// Fast reflow'));
  assert.ok(/cols: session\._ptyCols, rows: session\._ptyRows/.test(reconcile),
    'reconcile restores the PTY grid after serializing at the client dims');
});

test('structural pin: the client never adopts mirror rows (the reflow-storm trigger)', () => {
  const clientSrc = require('./helpers/source-slice').readLogicalSource('packages/ctm/public/js/state-sync-client.js');
  assert.ok(!clientSrc.includes("action: 'adopt-mirror-rows'"),
    'toleratedRowsMismatchAction must never resize the client terminal down to the mirror');
});
