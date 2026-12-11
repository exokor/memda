'use strict';

// End-to-end proof of the activation archive top-up, wiring the REAL pieces
// together instead of unit-testing any one of them in isolation:
//
//   lib/headless-term-service.js  -- a real worker instance (in-process, same pattern as
//                                    tests/headless-term-archive-capture.test.js and
//                                    tests/mirror-pressure-trim.test.js): 'create'/'feed'
//                                    drive a REAL @xterm/headless mirror with archive
//                                    capture attached, capped at MIRROR_FOREGROUND_ROWS.
//   lib/scrollback-archive-store.js -- the real on-disk archive `read()`, not a mock.
//   lib/terminal-archive-topup.js   -- the real planTopup()/composeTopupData() pure
//                                    functions, fed the real rows read back from disk.
//
// The property under test: feed more rows than the mirror can hold, let it trim, and
// confirm that archive-tail + mirror-content together account for EVERY row written,
// each exactly once -- the guarantee the whole top-up mechanism exists to provide.
//
// SEAM OFF-BY-ONE (fixed at the production sites, exercised here): the passive per-push
// capture hook (lib/scrollback-archive-capture.js) archives the mirror's CURRENT index-0
// row when the NEXT trim fires -- that row has not been evicted yet (see that file's
// "steady-state invariant... index 0 is already archived" comment, verified directly:
// `lines._array[0]` still reads the un-evicted row content from inside the trim handler).
// So the archive's newest row (`archiveNextAbsRow - 1`) and the mirror's own oldest
// retained row are the SAME absolute row, not two distinct rows. A top-up must therefore
// stop one row earlier -- `seamRow = archiveNextAbsRow - 2` -- which is exactly what
// server.js's `_composeActivationArchiveTopup` and this test both now use. This test runs
// the real production rule (no manual post-hoc dedup) and proves it via the "every marker
// exactly once" assertions below: reverting `seamRow` here to `archiveNextAbsRow - 1` (i.e.
// the pre-fix value) makes the `duplicated` assertion fail -- verified by hand while writing
// this file (temporarily changed the `- 2` below to `- 1`, ran this file, watched the
// "no row may appear more than once at the seam" assertion throw with the mirror's own
// first marker duplicated, then restored `- 2`).

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { createScrollbackArchive } = require('../lib/scrollback-archive-store');
const { planTopup, composeTopupData } = require('../lib/terminal-archive-topup');
const {
  composeActivationTopup, prefetchActivationTopup,
  archiveRow0For,
} = require('../lib/session-create/activation-topup');
const { MIRROR_FOREGROUND_ROWS } = require('../lib/terminal-snapshot-options');
// The exact pure decision server.js's real
// _probeHydrationAlignment delegates to -- exercised directly here (rather than only
// through the seedAligned flag) so the aligned tests prove the REAL probe would decide
// 'seam-row-match', not just that headless-term-service.js behaves correctly once told
// seedAligned:true by hand.
const { scrollDataRows: hydrationScrollDataRows, decideAlignment: hydrationDecideAlignment } = require('../lib/hydration-alignment');

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-archive-topup-integration-'));
const archiveDir = path.join(tmpRoot, 'archive');
fs.mkdirSync(archiveDir, { recursive: true });

// flushMs 0: an explicit 'flush-archive' op is all that stands between append() and
// bytes on disk, matching production's own flush-before-read discipline
// (server.js's _composeActivationArchiveTopup calls the same 'flush-archive' op first).
const archive = createScrollbackArchive({ dir: archiveDir, flushMs: 0 });

const svc = require('../lib/headless-term-service');
svc._setScrollbackArchiveForTests(archive);

const messages = [];
svc.bindHeadlessTerminalService({ postMessage: (m) => messages.push(m) });

test.after(() => {
  try { fs.rmSync(tmpRoot, { recursive: true, force: true }); } catch { /* best-effort temp cleanup */ }
});

const MARKER_RE = /MARK\d{4}/g;
const marker = (i) => `MARK${String(i).padStart(4, '0')}`;

async function seedMarkers(sessionId, count) {
  const chunk = 500;
  for (let start = 0; start < count; start += chunk) {
    const n = Math.min(chunk, count - start);
    const data = Array.from({ length: n }, (_, i) => marker(start + i)).join('\r\n');
    // eslint-disable-next-line no-await-in-loop -- ordered feed; each write must land before the next
    await svc.handleMessage({ type: 'feed', sessionId, data: `${data}\r\n` });
  }
}

async function driveSession(sessionId) {
  await svc.handleMessage({ type: 'create', sessionId, cols: 20, rows: 5 });
  const entry = svc.getOrCreate(sessionId);
  // Same reason tests/headless-term-archive-capture.test.js's and
  // tests/mirror-pressure-trim.test.js's awaitCaptureReady() both do this: the capture
  // attachment's absolute-row base comes from a real archive.bounds() fs read,
  // not a microtask -- feeding before it resolves races it for no reason here.
  await entry.captureHandle.ready;

  // SHRINK_CORPUS: smallest N that still overflows MIRROR_FOREGROUND_ROWS by a
  // comfortable, non-flaky margin (was a flat 5000).
  const N = MIRROR_FOREGROUND_ROWS + 300;
  await seedMarkers(sessionId, N);

  // Force ARCHIVE_FLUSH_MS's batching out of the way before reading, exactly as
  // server.js's real _composeActivationArchiveTopup does via the same op.
  messages.length = 0;
  await svc.handleMessage({ type: 'flush-archive', sessionId, requestId: 'flush-1' });
  assert.ok(messages.some((m) => m.type === 'archive-flushed' && m.requestId === 'flush-1'),
    'flush-archive must reply before we read the archive tail');

  messages.length = 0;
  await svc.handleMessage({ type: 'serialize', sessionId, requestId: 'ser-1', scrollback: N });
  const resp = messages.find((m) => m.type === 'serialized' && m.requestId === 'ser-1');
  assert.ok(resp, 'serialize must reply');
  return { N, resp, entry };
}

test('end-to-end: archive tail + mirror content together cover every fed row exactly once', async () => {
  const sessionId = `topup-e2e-${Date.now()}`;
  try {
    const { N, resp } = await driveSession(sessionId);

    // The mirror capped at MIRROR_FOREGROUND_ROWS (2000): with 5000 fed at cols:20/rows:5
    // (tiny viewport), the mirror cannot be holding anywhere near all 5000.
    assert.ok(resp.mirrorScrollbackRows > 0 && resp.mirrorScrollbackRows <= MIRROR_FOREGROUND_ROWS,
      `mirror must be capped, got ${resp.mirrorScrollbackRows}`);
    assert.equal(typeof resp.archiveNextAbsRow, 'number', 'serialize must report a real archiveNextAbsRow');
    assert.ok(resp.archiveNextAbsRow > 0, 'the burst was big enough that real archiving happened');

    // (i) Verify the underlying invariant this whole fix depends on: the archive's newest
    // row (archiveNextAbsRow - 1) really is the mirror's own oldest retained row, not a
    // distinct-and-later row -- read the FULL archived range directly off disk
    // (lib/scrollback-archive-store.js's real read(), not a mock) and confirm no gaps and
    // that its true newest row lands exactly at archiveNextAbsRow - 1.
    const fullTail = await archive.read(sessionId, { fromRow: 0, count: resp.archiveNextAbsRow });
    assert.equal(fullTail.complete, true, 'archive tail must report zero gaps');
    assert.deepEqual(fullTail.gaps, []);
    assert.equal(fullTail.rows.length, resp.archiveNextAbsRow, 'archive holds exactly the rows up to the cursor');
    const newestArchived = fullTail.rows[fullTail.rows.length - 1];
    assert.equal(newestArchived.r, resp.archiveNextAbsRow - 1,
      'archive tail is contiguous with archiveNextAbsRow - 1');

    // (ii) The actual top-up: production rule, `seamRow = archiveNextAbsRow - 2` (see this
    // file's header comment) -- the newest row a top-up may safely supply is ONE OLDER than
    // the mirror's own first retained row, so we read/plan only through there. No manual
    // dedup: planTopup's own contiguity check (truncateAtNewestGap) enforces the seam
    // directly against this boundary.
    const seamRow = resp.archiveNextAbsRow - 2;
    const tail = await archive.read(sessionId, { fromRow: 0, count: seamRow + 1 });
    assert.equal(tail.complete, true, 'archive tail through the true seam must report zero gaps');
    assert.deepEqual(tail.gaps, []);

    const plan = planTopup({
      rows: tail.rows,
      seamRow,
      shortfall: N, // generous; nowhere near enough fetched rows to trigger the budget clamp
      maxBytes: 64 * 1024 * 1024,
    });
    assert.equal(plan.droppedForGap, null, 'the full fetched range must be contiguity-clean');
    assert.equal(plan.droppedForBudget, null, 'well under the generous byte budget');
    assert.equal(plan.rows[plan.rows.length - 1].r, seamRow,
      'the newest prepended row is exactly the seam row, one older than the mirror\'s first retained row');

    const composed = composeTopupData(plan.rows, resp.data);

    // (iii) every trimmed marker appears, IN ORDER, ahead of the mirror's own content.
    const composedMarkers = composed.match(MARKER_RE) || [];
    const archivePrefixMarkers = plan.rows.map((r) => marker(r.r));
    assert.deepEqual(
      composedMarkers.slice(0, archivePrefixMarkers.length),
      archivePrefixMarkers,
      'the archived prefix appears first, in ascending row order',
    );
    // Strictly ascending row order across the whole archived prefix -- not just that the
    // right set of markers is present, but that composeTopupData did not reorder them.
    for (let i = 1; i < archivePrefixMarkers.length; i++) {
      const prevN = Number(archivePrefixMarkers[i - 1].slice(4));
      const curN = Number(archivePrefixMarkers[i].slice(4));
      assert.equal(curN, prevN + 1, `archived markers must be contiguous and ascending at index ${i}`);
    }

    // (iv) total coverage: every one of the N fed rows appears EXACTLY once in the
    // composed payload -- no row lost (every marker present), none duplicated at the
    // seam (no marker present more than once). This is the assertion that fails if the
    // seam off-by-one regresses: with `seamRow = archiveNextAbsRow - 1` (the pre-fix
    // value), the mirror's own first marker would be BOTH the last archived-prefix marker
    // AND the first marker of resp.data's own content, so `duplicated` would contain it --
    // verified by hand while writing this file (see the header comment above).
    const counts = new Map();
    for (const m of composedMarkers) counts.set(m, (counts.get(m) || 0) + 1);
    const expected = Array.from({ length: N }, (_, i) => marker(i));
    const missing = expected.filter((m) => !counts.has(m));
    const duplicated = expected.filter((m) => (counts.get(m) || 0) > 1);
    assert.deepEqual(missing, [], `every fed row must appear in the composed payload; missing: ${JSON.stringify(missing.slice(0, 10))}`);
    assert.deepEqual(duplicated, [], `no row may appear more than once at the seam; duplicated: ${JSON.stringify(duplicated.slice(0, 10))}`);
    assert.equal(new Set(composedMarkers).size, N, `total distinct markers in the composed payload must equal ${N}`);

    console.log(`[topup-e2e] fed=${N} mirrorScrollbackRows=${resp.mirrorScrollbackRows} `
      + `archiveNextAbsRow=${resp.archiveNextAbsRow} seamRow=${seamRow} archivedPrefix=${plan.rows.length} `
      + `composedDistinct=${new Set(composedMarkers).size}`);
  } finally {
    await svc.handleMessage({ type: 'destroy', sessionId });
  }
});

// Clear-honoring guard (server.js's _composeActivationArchiveTopup / lib/headless-term-
// service.js's 'serialize' op): a TUI's own synchronized 3J clear must never be topped up
// with archived rows -- that would resurrect exactly the scrollback the clear removed, in
// front of a payload that deliberately has none. The op suppresses `archiveNextAbsRow` to
// null in that case (not just `scrollback === 0`) so every downstream consumer skips the
// top-up by construction. Exercises the same real service as the main test above, right
// after a burst big enough to have archived real rows -- proving the suppression applies
// even when there IS genuine archived history to (wrongly) top up from.
test('a synchronized 3J clear suppresses archiveNextAbsRow, even with real archived history behind it', async () => {
  const sessionId = `topup-e2e-clear-${Date.now()}`;
  try {
    await driveSession(sessionId);

    // A synchronized full clear -- see clearsScrollback() in lib/coalesce-sync-frames.js: '\x1b[3J' alone
    // (no ?2026h sync wrapper) is already enough to mark the mirror's scrollback cleared.
    await svc.handleMessage({ type: 'feed', sessionId, data: '\x1b[2J\x1b[3J\x1b[HPOST-CLEAR\r\n' });

    messages.length = 0;
    await svc.handleMessage({ type: 'serialize', sessionId, requestId: 'ser-clear', scrollback: 5000 });
    const resp = messages.find((m) => m.type === 'serialized' && m.requestId === 'ser-clear');
    assert.ok(resp, 'serialize must reply');

    assert.equal(resp.scrollback, 0, 'the clear-honoring snapshot carries zero scrollback');
    assert.equal(resp.archiveNextAbsRow, null,
      'archiveNextAbsRow must be suppressed to null after a scrollback clear, not just scrollback===0 -- ' +
      'this is the primary guard every top-up consumer relies on, not a second-layer check');
    // archiveRow0 is now computed in the
    // worker itself for every serialize op -- a recentScrollbackClear must refuse it too (the
    // "never trimmed" fresh-session exception must NOT fire here even though this session's
    // capture has plenty of real prior history behind it -- recentScrollbackClear itself is
    // the disqualifier, checked before the fresh-session fallback).
    assert.equal(resp.archiveRow0, null,
      'archiveRow0 must be null after a scrollback clear -- there is nothing safe to anchor to');
    assert.match(resp.data, /POST-CLEAR/, 'the post-clear content itself is still served');
  } finally {
    await svc.handleMessage({ type: 'destroy', sessionId });
  }
});

// lib/session-create/activation-topup.js's `archiveRow0For` shortfall correction is a
// mechanism, not an empirically calibrated constant. This
// measures the REAL served row 0 directly (parsing the numbered marker that actually lands
// at resp.data's row 0, via the real headless-term-service worker + real archive, no mock)
// against `archiveRow0For`'s own output, for BOTH the no-shortfall case (scrollback equal to
// the mirror's own full depth) and a genuine shortfall (50 rows fewer than the mirror
// holds) -- exactly the two cases archiveRow0For's own header comment now derives from
// @xterm/addon-serialize's real clamp math. If this regresses, the formula (or the
// derivation it's based on) is wrong, not "needs recalibrating".
test('archiveRow0For matches the real served row 0 exactly, with and without a shortfall', async () => {
  const sessionId = `topup-row0-e2e-${Date.now()}`;
  try {
    await svc.handleMessage({ type: 'create', sessionId, cols: 20, rows: 5 });
    const entry = svc.getOrCreate(sessionId);
    await entry.captureHandle.ready;
    // SHRINK_CORPUS: see driveSession's comment above.
    const N = MIRROR_FOREGROUND_ROWS + 300;
    await seedMarkers(sessionId, N);

    messages.length = 0;
    await svc.handleMessage({ type: 'flush-archive', sessionId, requestId: 'flush-row0' });
    assert.ok(messages.some((m) => m.type === 'archive-flushed' && m.requestId === 'flush-row0'),
      'flush-archive must reply before we read the archive tail');

    const servedRow0 = (resp) => {
      const match = resp.data.match(MARKER_RE);
      assert.ok(match && match.length, 'the served data must contain at least one marker row');
      return Number(match[0].slice(4));
    };

    // Case 1: no shortfall -- request the mirror's full depth (N far exceeds what the
    // MIRROR_FOREGROUND_ROWS-capped mirror can hold, so the mirror serves everything it has).
    messages.length = 0;
    await svc.handleMessage({ type: 'serialize', sessionId, requestId: 'ser-full', scrollback: N });
    const fullResp = messages.find((m) => m.type === 'serialized' && m.requestId === 'ser-full');
    assert.ok(fullResp, 'serialize must reply');
    assert.ok(fullResp.scrollback >= fullResp.mirrorScrollbackRows,
      'no-shortfall case: the request must ask for at least the mirror\'s own full depth '
      + '(resp.scrollback echoes the REQUEST, not what the mirror could actually serve -- '
      + 'the addon-serialize clamp is what makes shortfall = max(0, mirrorRows - scrollback) 0 here)');
    assert.equal(archiveRow0For(fullResp, null), servedRow0(fullResp),
      'no-shortfall: archiveRow0For must equal the real served row 0');

    // Case 2: shortfall 50 -- ask for 50 fewer rows than the mirror's own full depth.
    const shortfallAmount = 50;
    messages.length = 0;
    await svc.handleMessage({
      type: 'serialize', sessionId, requestId: 'ser-short',
      scrollback: fullResp.mirrorScrollbackRows - shortfallAmount,
    });
    const shortResp = messages.find((m) => m.type === 'serialized' && m.requestId === 'ser-short');
    assert.ok(shortResp, 'serialize must reply');
    assert.equal(shortResp.mirrorScrollbackRows - shortResp.scrollback, shortfallAmount,
      'shortfall case: the served scrollback must genuinely be 50 rows short of the mirror');
    assert.equal(archiveRow0For(shortResp, null), servedRow0(shortResp),
      'shortfall: archiveRow0For must equal the real served row 0');
  } finally {
    await svc.handleMessage({ type: 'destroy', sessionId });
  }
});

// the whole point of this
// case -- a session created in the CURRENT tab, never restored, that never even reaches a
// first trim before a client seeds from it. Before the fix `resp.archiveRow0` was simply
// absent for every serialize op except the attach path, so `s._archiveRow0` stayed
// `undefined` forever for exactly this (by far the MOST common) case.
//
// Measured (not assumed): a fresh session's absRowBase resolves to 0, but
// getArchiveCursor().nextAbsRow is 1, not 0 -- lib/scrollback-archive-capture.js's
// `_rowOffset(base)` returns 1 for base===0 (a PERMANENT reservation: absolute row 0 is
// reserved for the session's genuine first line, captured once via noteWriteComplete's
// reservation mechanism the moment the buffer first reaches capacity -- see that file's own
// comment above `_rowOffset`), so `nextAbsRow` never actually reads 0 for a fresh session
// even before any trim fires. The naive `archiveNextAbsRow - 1 + shortfall` formula (no
// special-casing needed) already lands correctly on this reserved identity: this test
// proves it end-to-end against the real service, and separately pins the exact
// archiveNextAbsRow value the reservation produces so a future change to `_rowOffset`
// cannot silently regress this without failing here first.
test('a fresh session (never restored, nothing ever trimmed) reports a 0-based archiveRow0 matching the real served row 0', async () => {
  const sessionId = `topup-row0-fresh-${Date.now()}`;
  try {
    await svc.handleMessage({ type: 'create', sessionId, cols: 20, rows: 5 });
    const entry = svc.getOrCreate(sessionId);
    await entry.captureHandle.ready; // deterministic: bounds() has resolved before this test reads the cursor or serializes
    const cursor = entry.captureHandle.getArchiveCursor();
    assert.equal(cursor.absRowBase, 0, 'a genuinely fresh session (no prior archive) resolves absRowBase to 0');
    assert.equal(cursor.nextAbsRow, 1, 'the permanent row-0 reservation (_rowOffset(0) === 1) applies immediately, before any trim');
    assert.equal(cursor.everTrimmed, false, 'nothing has been trimmed under this attachment yet');

    // A handful of rows, nowhere near enough to trim MIRROR_FOREGROUND_ROWS at cols:20/rows:5.
    await seedMarkers(sessionId, 3);

    messages.length = 0;
    await svc.handleMessage({ type: 'serialize', sessionId, requestId: 'ser-fresh', scrollback: 5000 });
    const resp = messages.find((m) => m.type === 'serialized' && m.requestId === 'ser-fresh');
    assert.ok(resp, 'serialize must reply');
    assert.equal(resp.archiveNextAbsRow, 1, 'still finite via the row-0 reservation, not null -- no trim ever fired');

    const match = resp.data.match(MARKER_RE);
    assert.ok(match && match.length, 'the served data must contain at least one marker row');
    const servedRow0 = Number(match[0].slice(4));
    assert.equal(servedRow0, 0, 'the mirror never trimmed -- its own row 0 is genuinely MARK0000');
    assert.equal(resp.archiveRow0, servedRow0,
      'archiveRow0 must land on the real served row 0 -- archiveNextAbsRow(1) - 1 + shortfall(0) = 0');
    assert.equal(archiveRow0For(resp, null), 0, 'archiveRow0For (now a passthrough) must agree');
  } finally {
    await svc.handleMessage({ type: 'destroy', sessionId });
  }
});

// Restart-seed overflow (server.js's _hydrateRestoredScrollbackInBackground replaying a
// prior run's saved scrollback via feed msg.seed===true; lib/scrollback-archive-capture.js's
// `suppressedTrims` counter): a seeded replay's trimmed rows are dropped WITHOUT being
// re-archived (they already own absolute indices from before the restart) and WITHOUT
// advancing localCounter -- correct when the replay fits inside the mirror's cap, but if the
// replay overflows the cap (post-flip: saved scrollData can be ~10000 rows against a
// 2000-row MIRROR_FOREGROUND_ROWS), the overflowed rows are genuinely lost -- not in the
// mirror, not (re-)archived under a fresh index -- and the archive tail's alignment with the
// mirror's current content becomes unknown. A top-up must be disabled entirely for this
// attachment, not just truncated, since index-based contiguity cannot see this kind of hole
// (archiveNextAbsRow is still internally contiguous; it simply no longer describes what sits
// at the mirror's index 0).
// This test is now
// the MISALIGNED case specifically -- it never sets `seedAligned: true` on the feed
// messages, so server.js's real caller-side equivalent is "the alignment probe said
// aligned:false (or CTM_HYDRATION_ALIGNED=0)". lib/headless-term-service.js's enqueueWrite
// suppresses capture whenever `seed && !seedAligned`, which is exactly what a bare
// `seed: true` (no `seedAligned` field) produces -- so this test's assertions, and the
// mechanism they pin, are UNCHANGED from before. The companion ALIGNED case
// immediately below covers the new, loss-free path.
test('a seeded replay that overflows the mirror cap suppresses archiveNextAbsRow (misaligned case)', async () => {
  const sessionId = `topup-e2e-restart-overflow-${Date.now()}`;
  try {
    await svc.handleMessage({ type: 'create', sessionId, cols: 20, rows: 5 });
    const entry = svc.getOrCreate(sessionId);
    await entry.captureHandle.ready;

    // Feed well more than MIRROR_FOREGROUND_ROWS (2000) as a SEEDED replay -- exactly what
    // _hydrateRestoredScrollbackInBackground does with a prior run's saved scrollback. At
    // cols:20/rows:5 this overflows the mirror's cap many times over, so onTrim fires
    // (suppressed) repeatedly during the replay.
    const OVERFLOW_ROWS = MIRROR_FOREGROUND_ROWS + 3000;
    const chunk = 500;
    for (let start = 0; start < OVERFLOW_ROWS; start += chunk) {
      const n = Math.min(chunk, OVERFLOW_ROWS - start);
      const data = Array.from({ length: n }, (_, i) => marker(start + i)).join('\r\n');
      // eslint-disable-next-line no-await-in-loop -- ordered seeded feed, matching production's own replay
      await svc.handleMessage({ type: 'feed', sessionId, data: `${data}\r\n`, seed: true });
    }

    // Real (non-seeded) output afterwards, matching the "replay finishes, live PTY bytes
    // resume" sequence in production -- exercises the same path the main test above does.
    await svc.handleMessage({ type: 'feed', sessionId, data: 'LIVE-AFTER-REPLAY\r\n' });

    messages.length = 0;
    await svc.handleMessage({ type: 'serialize', sessionId, requestId: 'ser-overflow', scrollback: 5000 });
    const resp = messages.find((m) => m.type === 'serialized' && m.requestId === 'ser-overflow');
    assert.ok(resp, 'serialize must reply');

    const cursor = entry.captureHandle.getArchiveCursor();
    assert.ok(cursor.suppressedTrims > 0,
      `the overflowing seeded replay must have suppressed at least one trim, got ${cursor.suppressedTrims}`);

    // FAILABILITY PROOF (documented, not asserted against production code -- the guard is
    // the `archiveCursor.suppressedTrims > 0` check in lib/headless-term-service.js's
    // 'serialize' op): without it, this response would report `archiveNextAbsRow` as
    // whatever `cursor.nextAbsRow` is -- a real, finite, positive number (the live-output
    // feed after the replay does get archived normally once captureSuppressed clears), which
    // a caller would treat as safe to top up from. Verified by hand while writing this test:
    // with the `archiveCursor.suppressedTrims > 0` clause temporarily removed from that op,
    // `resp.archiveNextAbsRow` came back as `2` (a small but real, finite, positive index --
    // exactly the kind of "looks safe" value a caller would wrongly trust) instead of null,
    // and this assertion failed.
    assert.equal(resp.archiveNextAbsRow, null,
      'archiveNextAbsRow must be suppressed to null after a mirror-overflowing seeded replay -- ' +
      `the archive/mirror alignment is unknown, got ${JSON.stringify(resp.archiveNextAbsRow)}`);
    // a lossy-suppressed replay must
    // refuse archiveRow0 too, not fall through to the "never trimmed" fresh-session
    // exception -- this attachment's absRowBase resolved (from a real archive.bounds() read)
    // well before the overflow replay ran, so archiveCursor.absRowBase is NOT null here; the
    // exception requires absRowBase === null, so it correctly never engages regardless of
    // lossySuppressedTrims.
    assert.equal(resp.archiveRow0, null,
      'archiveRow0 must be null after a lossy-suppressed replay -- nothing safe to anchor to');
    assert.match(resp.data, /LIVE-AFTER-REPLAY/, 'the live post-replay content itself is still served');
  } finally {
    await svc.handleMessage({ type: 'destroy', sessionId });
  }
});

// The ALIGNED companion to the misaligned case above
// the new loss-free replay path. Simulates a full prior-run/restart cycle for real: run a
// session to the point it has genuinely archived history (a "prior life"), serialize its
// live mirror (exactly the ANSI blob a real shutdown snapshot would be), destroy it,
// recreate a FRESH mirror for the SAME sessionId against the SAME archive (exactly what a
// real restore does), and replay that serialized blob back in with `seedAligned: true` --
// the flag server.js's real _probeHydrationAlignment would set after confirming the blob's
// first scrollback row IS archive row L's own content. That confirmation is not asserted
// here, it is TRUE here: priorResp.data comes from the SAME mirror the archive was built
// from, so the seam invariant ("scrollData row 0 has absolute identity L") holds for
// real, not by construction of the test.
test('an ALIGNED seeded replay archives its own overflow -- zero loss, no duplication, row L not re-archived', async () => {
  const sessionId = `topup-e2e-aligned-${Date.now()}`;
  try {
    // --- "prior run": build genuine archived history ---
    await svc.handleMessage({ type: 'create', sessionId, cols: 20, rows: 5 });
    let entry = svc.getOrCreate(sessionId);
    await entry.captureHandle.ready;

    const PRIOR_ROWS = MIRROR_FOREGROUND_ROWS + 500; // overflow the mirror: real archiving happens
    await seedMarkers(sessionId, PRIOR_ROWS);

    messages.length = 0;
    await svc.handleMessage({ type: 'flush-archive', sessionId, requestId: 'flush-prior' });
    const priorBounds = await archive.bounds(sessionId);
    assert.ok(priorBounds.lastRow > 0, 'the prior run must have genuinely archived rows before "shutdown"');
    const L = priorBounds.lastRow;

    // Row L's own archived text -- the replay's row 0 must equal this EXACTLY ('s seam
    // invariant: "scrollData row 0 has absolute identity L") -- and it is used again below
    // to prove row L is never duplicated.
    const rowLRead = await archive.read(sessionId, { fromRow: L, count: 1 });
    const rowLText = rowLRead.rows[0] && rowLRead.rows[0].a;
    assert.ok(rowLText, 'archive row L must be readable');

    // --- "restart": fresh mirror, same sessionId, same archive ---
    await svc.handleMessage({ type: 'destroy', sessionId });
    await svc.handleMessage({ type: 'create', sessionId, cols: 20, rows: 5 });
    entry = svc.getOrCreate(sessionId);
    await entry.captureHandle.ready;

    // Build the replay blob by hand rather than reusing a live-mirror serialize: a real
    // restore's persisted snapshot file is independent of (and can be much larger than) the
    // LIVE mirror's own cap -- a single simulated mirror can never produce an unarchived
    // "tail" bigger than its own cap, since the cap bounds what stays resident regardless of
    // how much was fed. Row 0 is row L's OWN archived text (the real seam this asserts);
    // every row after continues the SAME marker() identity sequence used to build the
    // archive (`marker(L)`, `marker(L+1)`, ...), deliberately run well past the mirror's cap
    // so the aligned replay genuinely overflows and trims.
    // SHRINK_CORPUS: smallest margin that still overflows and trims (was +1500).
    const REPLAY_ROWS = MIRROR_FOREGROUND_ROWS + 300;
    const replayRowTexts = [rowLText];
    for (let i = 1; i < REPLAY_ROWS; i++) replayRowTexts.push(marker(L + i));
    const scrollData = `${replayRowTexts.join('\r\n')}\r\n`;

    // Prove the REAL probe decision (not just the
    // seedAligned flag set by hand below) would take the INDEX path here. A real prior-run
    // serialize would have recorded `archiveSeamRow = L` (server.js's
    // _snapshotSessionScrollbackToFile: `archiveNextAbsRow - 1` at serialize time, which is
    // exactly L per the invariant) -- reproduce that recorded value and feed it to the
    // same pure decideAlignment the real probe calls.
    const recordedSeamRow = L;
    const probeArchiveRows = (await archive.read(sessionId, { fromRow: L, count: 20 })).rows;
    const probeScrollRows = hydrationScrollDataRows(scrollData, 20);
    const probeDecision = hydrationDecideAlignment({
      recordedSeamRow, archiveLastRow: L, scrollRows: probeScrollRows, archiveRows: probeArchiveRows,
    });
    assert.equal(probeDecision.aligned, true, 'the real probe must decide aligned for this genuinely-aligned replay');
    assert.equal(probeDecision.reason, 'seam-row-match', 'a recorded seam row present -> INDEX path, not the legacy text scan');

    // --- aligned replay: the flag server.js's probe would set after confirming the seam ---
    await svc.handleMessage({ type: 'feed', sessionId, data: scrollData, seed: true, seedAligned: true });

    const cursorAfterReplay = entry.captureHandle.getArchiveCursor();
    assert.equal(cursorAfterReplay.suppressedTrims, 0,
      'an ALIGNED replay must never suppress a trim -- its overflow is archived, not dropped');

    // Explicit flush before reading, matching server.js's real flush-before-read discipline
    // (_flushSessionArchiveForTopup / _probeHydrationAlignment) -- append() only buffers in
    // memory until flushed; reading without an explicit flush races the background timer.
    messages.length = 0;
    await svc.handleMessage({ type: 'flush-archive', sessionId, requestId: 'flush-aligned' });
    const boundsAfterReplay = await archive.bounds(sessionId);
    assert.ok(boundsAfterReplay.lastRow > L,
      `the aligned replay's own overflow must be archived (bounds must grow past L=${L}, got ${boundsAfterReplay.lastRow})`);

    // Row L itself must appear exactly once, unchanged -- the replay's first row IS row L
    // ('s seam invariant) and must be evicted by the replay's first trim WITHOUT being
    // re-captured under a new index. The exactly-once census below (spanning the WHOLE
    // archive) is the general form of this check; this is the row-L-specific instance
    // calls out by name ("row L is evicted first and never re-captured").
    const rowLAfter = await archive.read(sessionId, { fromRow: L, count: 2 });
    assert.equal(rowLAfter.rows.length, 2, 'rows L and L+1 must both be present, contiguous');
    assert.equal(rowLAfter.rows[0].a, rowLText, "row L's content must be unchanged (not duplicated, not overwritten)");

    // --- new real output after the replay, proving capture resumed normally ---
    const POST_START = L + REPLAY_ROWS;
    const POST_MARKERS = 200;
    let postData = '';
    for (let i = 0; i < POST_MARKERS; i++) postData += `${marker(POST_START + i)}\r\n`;
    await svc.handleMessage({ type: 'feed', sessionId, data: postData });

    messages.length = 0;
    await svc.handleMessage({ type: 'flush-archive', sessionId, requestId: 'flush-aligned-final' });
    const finalBounds = await archive.bounds(sessionId);
    const finalArchive = await archive.read(sessionId, {
      fromRow: finalBounds.firstRow,
      count: finalBounds.lastRow - finalBounds.firstRow + 1,
    });
    assert.equal(finalArchive.complete, true, 'archive must be contiguous end to end after the aligned replay + new output');
    assert.deepEqual(finalArchive.gaps, []);

    messages.length = 0;
    await svc.handleMessage({ type: 'serialize', sessionId, requestId: 'ser-final', scrollback: POST_START + POST_MARKERS });
    const finalResp = messages.find((m) => m.type === 'serialized' && m.requestId === 'ser-final');
    assert.ok(finalResp, 'serialize must reply');

    // --- top-up serves the full original depth after an aligned restart, exactly once ---
    // Same seam rule as the "end-to-end" test at the top of this file (`seamRow =
    // archiveNextAbsRow - 2`, see this file's header comment): the archive's newest row IS
    // the mirror's own oldest retained row, not a distinct one -- a naive union of the FULL
    // archive with the mirror's own serialize would double-count that single row. planTopup
    // stops one row short of it by construction, which is exactly what makes this the
    // correct loss-free-AND-no-duplication proof (not just a size check).
    assert.equal(typeof finalResp.archiveNextAbsRow, 'number', 'top-up must be enabled after an aligned replay (suppressedTrims===0)');
    const seamRow = finalResp.archiveNextAbsRow - 2;
    const topupTail = await archive.read(sessionId, { fromRow: 0, count: seamRow + 1 });
    const plan = planTopup({
      rows: topupTail.rows,
      seamRow,
      shortfall: POST_START + POST_MARKERS,
      maxBytes: 64 * 1024 * 1024,
    });
    assert.equal(plan.droppedForGap, null, 'top-up after an aligned restart must be contiguity-clean');
    const composed = composeTopupData(plan.rows, finalResp.data);
    const composedMarkers = composed.match(MARKER_RE) || [];
    const counts = new Map();
    for (const m of composedMarkers) counts.set(m, (counts.get(m) || 0) + 1);
    const expected = Array.from({ length: POST_START + POST_MARKERS }, (_, i) => marker(i));
    const missing = expected.filter((m) => !counts.has(m));
    const duplicated = expected.filter((m) => (counts.get(m) || 0) > 1);
    assert.deepEqual(missing, [], `every row from the prior run + the aligned replay + new output must survive; missing: ${JSON.stringify(missing.slice(0, 10))}`);
    assert.deepEqual(duplicated, [], `no row may be duplicated by the aligned replay; duplicated: ${JSON.stringify(duplicated.slice(0, 10))}`);
    assert.equal(new Set(composedMarkers).size, POST_START + POST_MARKERS,
      'top-up after an aligned restart must serve the FULL original depth, not just what survived in the fresh mirror');

    console.log(`[topup-aligned] priorRows=${PRIOR_ROWS} L=${L} `
      + `boundsAfterReplay=${boundsAfterReplay.firstRow}..${boundsAfterReplay.lastRow} `
      + `suppressedTrims=${cursorAfterReplay.suppressedTrims} topupDistinct=${new Set(composedMarkers).size}`);
  } finally {
    await svc.handleMessage({ type: 'destroy', sessionId });
  }
});

// FAILABILITY PROOF for the aligned test above (documented, matching this file's existing
// convention -- see the "seam off-by-one" note at the top of this file and the misaligned
// test's own FAILABILITY PROOF comment): forcing `entry.captureSuppressed = true`
// immediately after the aligned `feed`/`seedAligned: true` call above reproduces exactly
// the misaligned test's behavior for the SAME blob -- `cursorAfterReplay.suppressedTrims`
// becomes > 0 and `boundsAfterReplay.lastRow` stops growing past L -- so the exactly-once
// census fails with real, non-empty `missing` markers (every row the fresh mirror could not
// hold disappears with no archived copy). Verified by hand while writing this test:
// inserting `entry.captureSuppressed = true;` right after that feed call turned the
// `missing` assertion from `[]` into a list covering the entire overflowed range, then
// removed.

// The case the ORIGINAL text-only probe
// could never resolve -- row L is genuinely BLANK. The archive holds nothing above L, so
// there is no real archived counterpart at any later offset to fall back to; a text-only
// scan is structurally stuck refusing forever for a session whose seam lands on an empty
// line, even though the replay is perfectly aligned. This test fabricates that exact seam
// shape directly against the archive (same style as tests/headless-term-archive-capture
// .test.js's "seed-no-dup" test), proves the LEGACY text path really does refuse it (pinning
// the honest limitation), then proves the INDEX path (recordedSeamRow) resolves it, then
// drives the full real replay end to end to prove the mechanism is loss-free for this case
// too -- not just decideAlignment in isolation.
test('an ALIGNED seeded replay with a BLANK seam row takes the INDEX path -- the case the legacy text probe can never resolve', async () => {
  const sessionId = `topup-e2e-aligned-blank-${Date.now()}`;
  try {
    // Fabricate a "prior life" directly against the archive (bypassing the live mirror,
    // same technique the sibling seed-no-dup test uses) whose LAST archived row is BLANK.
    const priorRows = [];
    for (let i = 0; i < 200; i += 1) {
      priorRows.push({ r: i, t: Date.now(), c: 20, a: i === 199 ? '' : marker(i) });
    }
    archive.append(sessionId, priorRows);
    await archive.flush(sessionId);
    const priorBounds = await archive.bounds(sessionId);
    assert.equal(priorBounds.lastRow, 199);
    const L = priorBounds.lastRow;
    const rowLRead = await archive.read(sessionId, { fromRow: L, count: 1 });
    assert.equal(rowLRead.rows[0].a, '', 'row L must genuinely be blank -- the exact case under test');

    // --- LEGACY path (no recordedSeamRow): pin that it really does refuse this case ---
    const legacyScrollRows = hydrationScrollDataRows('\r\nSEED1\r\nSEED2\r\n', 20);
    const legacyArchiveRows = (await archive.read(sessionId, { fromRow: L, count: 20 })).rows;
    const legacyDecision = hydrationDecideAlignment({
      archiveLastRow: L, scrollRows: legacyScrollRows, archiveRows: legacyArchiveRows,
    });
    assert.equal(legacyDecision.aligned, false,
      'the legacy text-only probe cannot verify a blank seam row -- this is the exact gap the index path fixes, pinned honestly');

    // --- INDEX path (recordedSeamRow present): resolves it ---
    const indexDecision = hydrationDecideAlignment({
      recordedSeamRow: L, archiveLastRow: L, scrollRows: legacyScrollRows, archiveRows: legacyArchiveRows,
    });
    assert.equal(indexDecision.aligned, true, 'the recorded seam identity resolves a blank row 0 that text alone cannot');
    assert.equal(indexDecision.reason, 'seam-row-match');

    // --- full real replay end to end, proving the mechanism is loss-free for this case too ---
    await svc.handleMessage({ type: 'create', sessionId, cols: 20, rows: 5 });
    const entry = svc.getOrCreate(sessionId);
    await entry.captureHandle.ready;

    const REPLAY_ROWS = MIRROR_FOREGROUND_ROWS + 300;
    const replayRowTexts = ['']; // row 0 is row L's own blank content
    for (let i = 1; i < REPLAY_ROWS; i += 1) replayRowTexts.push(marker(L + i));
    const scrollData = `${replayRowTexts.join('\r\n')}\r\n`;

    // Real production would feed with seedAligned = (probe.aligned === true) -- the INDEX
    // path decided true above, so this is what the real hydration flow would do.
    await svc.handleMessage({ type: 'feed', sessionId, data: scrollData, seed: true, seedAligned: true });

    const cursor = entry.captureHandle.getArchiveCursor();
    assert.equal(cursor.suppressedTrims, 0, 'an ALIGNED replay must never suppress a trim, blank seam or not');

    messages.length = 0;
    await svc.handleMessage({ type: 'flush-archive', sessionId, requestId: 'flush-blank-seam' });
    const boundsAfterReplay = await archive.bounds(sessionId);
    assert.ok(boundsAfterReplay.lastRow > L,
      `the aligned replay's own overflow must be archived even with a blank seam (bounds must grow past L=${L}, got ${boundsAfterReplay.lastRow})`);

    // Row L itself: exactly one copy, still blank, not duplicated.
    const rowLAfter = await archive.read(sessionId, { fromRow: L, count: 2 });
    assert.equal(rowLAfter.rows.length, 2, 'rows L and L+1 must both be present, contiguous');
    assert.equal(rowLAfter.rows[0].a, '', "row L's blank content must be unchanged (not duplicated, not overwritten)");

    console.log(`[topup-aligned-blank] L=${L} (blank) boundsAfterReplay=${boundsAfterReplay.firstRow}..${boundsAfterReplay.lastRow} `
      + `suppressedTrims=${cursor.suppressedTrims}`);
  } finally {
    await svc.handleMessage({ type: 'destroy', sessionId });
  }
});

// This test documents the ARCHIVE-CORRUPTION VECTOR the guard in server.js's
// _enqueueRestoredScrollbackHydration (server.js ~60231) exists to prevent -- it does NOT
// exercise the guard itself (server.js is not requirable as a pure module; the guard's
// presence is pinned by the source-contract test in
// tests/hydration-initial-headless-data-contract.test.js). What it proves instead, against
// the REAL lib/headless-term-service.js + lib/scrollback-archive-store.js, is WHY that
// guard is a correctness fix and not an optimization: a restore activation that (absent the
// guard) calls both of server.js's enqueue sites back-to-back would feed the SAME aligned
// replay blob through this exact service TWICE in a row, with no state in between to tell
// the second feed "this already happened" -- which is exactly what this test drives.
//
// Pre-, both feeds were unconditionally suppressed (captureSuppressed=true), so a
// double feed only duplicated MIRROR content up to the cap -- cosmetic, self-healing on the
// next real write, never touched the archive. This test shows the consequence:
// with seedAligned:true (what an aligned probe verdict produces), the SECOND replay of the
// identical blob is NOT suppressed either, so its own trims re-archive the SAME rows the
// first replay already archived, now under a SECOND, later set of absolute indices --
// duplicate content, permanently, in the durable archive.
test('CORRUPTION VECTOR (documents why the double-enqueue guard exists): two back-to-back aligned replays of the same blob duplicate archive content', async () => {
  const sessionId = `topup-e2e-double-enqueue-${Date.now()}`;
  try {
    // --- "prior run": genuine archived history, exactly like the aligned test above ---
    await svc.handleMessage({ type: 'create', sessionId, cols: 20, rows: 5 });
    let entry = svc.getOrCreate(sessionId);
    await entry.captureHandle.ready;

    const PRIOR_ROWS = MIRROR_FOREGROUND_ROWS + 500;
    await seedMarkers(sessionId, PRIOR_ROWS);

    messages.length = 0;
    await svc.handleMessage({ type: 'flush-archive', sessionId, requestId: 'flush-prior-de' });
    const priorBounds = await archive.bounds(sessionId);
    const L = priorBounds.lastRow;
    const rowLRead = await archive.read(sessionId, { fromRow: L, count: 1 });
    const rowLText = rowLRead.rows[0] && rowLRead.rows[0].a;
    assert.ok(rowLText, 'archive row L must be readable');

    // --- "restart": fresh mirror, same sessionId, same archive -- exactly what a real
    // restore does, and where server.js's two enqueue sites would BOTH fire for the SAME
    // activation absent the guard. ---
    await svc.handleMessage({ type: 'destroy', sessionId });
    await svc.handleMessage({ type: 'create', sessionId, cols: 20, rows: 5 });
    entry = svc.getOrCreate(sessionId);
    await entry.captureHandle.ready;

    const REPLAY_ROWS = MIRROR_FOREGROUND_ROWS + 300;
    const replayRowTexts = [rowLText];
    for (let i = 1; i < REPLAY_ROWS; i++) replayRowTexts.push(marker(L + i));
    const scrollData = `${replayRowTexts.join('\r\n')}\r\n`;

    // --- FIRST aligned replay: correct, loss-free (same as the aligned test above) ---
    await svc.handleMessage({ type: 'feed', sessionId, data: scrollData, seed: true, seedAligned: true });
    messages.length = 0;
    await svc.handleMessage({ type: 'flush-archive', sessionId, requestId: 'flush-first-de' });
    const boundsAfterFirst = await archive.bounds(sessionId);
    assert.ok(boundsAfterFirst.lastRow > L, 'the first aligned replay must archive its overflow correctly, as established above');

    // --- SECOND aligned replay of the IDENTICAL blob -- what the un-guarded double-enqueue
    // produces. Nothing about this replay's own mechanics distinguishes it from a genuine
    // fresh restore: seedAligned:true is exactly what a real probe would say (this blob's
    // row 0 IS still row L's text -- the archive's row L never changed), so it is NOT
    // suppressed, and its trims archive the SAME rows a second time. ---
    await svc.handleMessage({ type: 'feed', sessionId, data: scrollData, seed: true, seedAligned: true });
    messages.length = 0;
    await svc.handleMessage({ type: 'flush-archive', sessionId, requestId: 'flush-second-de' });
    const boundsAfterSecond = await archive.bounds(sessionId);

    // THE VECTOR: bounds grew AGAIN (a second batch of absolute indices was assigned)...
    assert.ok(boundsAfterSecond.lastRow > boundsAfterFirst.lastRow,
      'the second (un-guarded) replay archives MORE rows -- proving it was not suppressed and re-ran capture');

    // ...and the CONTENT in that second batch duplicates content already archived by the
    // first replay -- the corruption itself, not just extra bytes. Every marker text that
    // appears in the first replay's archived range also appears again somewhere in the
    // second replay's archived range.
    const firstBatch = await archive.read(sessionId, { fromRow: L + 1, count: boundsAfterFirst.lastRow - L });
    const secondBatch = await archive.read(sessionId, {
      fromRow: boundsAfterFirst.lastRow + 1,
      count: boundsAfterSecond.lastRow - boundsAfterFirst.lastRow,
    });
    const firstMarkers = new Set(firstBatch.rows.map((r) => String(r.a)).filter((t) => /^MARK\d{4}$/.test(t)));
    const secondMarkers = secondBatch.rows.map((r) => String(r.a)).filter((t) => /^MARK\d{4}$/.test(t));
    const duplicatedAcrossBatches = secondMarkers.filter((t) => firstMarkers.has(t));
    assert.ok(duplicatedAcrossBatches.length > 0,
      'the second replay must re-archive content the first replay already archived, at DIFFERENT (later) absolute indices -- ' +
      `this IS the corruption the guard prevents; found ${duplicatedAcrossBatches.length} duplicated marker(s)`);

    console.log(`[double-enqueue-vector] L=${L} boundsAfterFirst=${boundsAfterFirst.lastRow} boundsAfterSecond=${boundsAfterSecond.lastRow} `
      + `duplicatedMarkers=${duplicatedAcrossBatches.length} (documents the vector server.js's guard at ` +
      '_enqueueRestoredScrollbackHydration now prevents by refusing the second enqueue before any of this ever runs)');
  } finally {
    await svc.handleMessage({ type: 'destroy', sessionId });
  }
});

// "forward
// drift IS alignment". A busy session archives rows continuously while it runs,
// so ANY recorded seam more than a few seconds stale falls behind the archive's CURRENT
// last row by the time a restore actually replays it. Pre-, `decideAlignment` refused
// this shape outright (`recordedSeamRow !== archiveLastRow` -> 'seam-moved'), so almost
// every busy-session restore fell back to the lossy suppressed replay. This test builds
// the production shape for real: continue the SAME live session past the point a snapshot
// would have recorded its seam (the "live-append" a real crash-then-restart races against
// a periodic snapshot), then restart and replay using that STALE recorded seam.
//
// FAILING ON BASE (house rule): before this WP, calling `hydrationDecideAlignment`
// with this exact `recordedSeamRow=S < archiveLastRow=L` shape returns
// `{ aligned: false, reason: 'seam-moved' }` unconditionally (reproduced by requiring
// an earlier revision of `lib/hydration-alignment.js`, called with the identical
// S/L/scrollRows/archiveRows this test computes). Below asserts the FIXED behavior; the failing-first
// evidence is captured out-of-band because this file requires the CURRENT lib/hydration-alignment.js
// (there is no clean way to import two versions of the same module from one test file).
async function seedMarkersFrom(sessionId, startIdx, count) {
  const chunk = 500;
  for (let start = 0; start < count; start += chunk) {
    const n = Math.min(chunk, count - start);
    const data = Array.from({ length: n }, (_, i) => marker(startIdx + start + i)).join('\r\n');
    // eslint-disable-next-line no-await-in-loop -- ordered feed; each write must land before the next
    await svc.handleMessage({ type: 'feed', sessionId, data: `${data}\r\n` });
  }
}

test('forward drift is accepted, the replay runs unsuppressed, and the archive holds zero duplicate rows', async () => {
  const sessionId = `topup-e2e-forward-drift-${Date.now()}`;
  try {
    await svc.handleMessage({ type: 'create', sessionId, cols: 20, rows: 5 });
    let entry = svc.getOrCreate(sessionId);
    await entry.captureHandle.ready;

    // --- "prior run" up to the recorded seam S (what a snapshot taken right now records) ---
    const PRIOR_ROWS = MIRROR_FOREGROUND_ROWS + 500;
    await seedMarkers(sessionId, PRIOR_ROWS);
    messages.length = 0;
    await svc.handleMessage({ type: 'flush-archive', sessionId, requestId: 'flush-seam' });
    const seamBounds = await archive.bounds(sessionId);
    const S = seamBounds.lastRow;
    const rowSRead = await archive.read(sessionId, { fromRow: S, count: 1 });
    const rowSText = rowSRead.rows[0] && rowSRead.rows[0].a;
    assert.ok(rowSText, 'archive row S must be readable');

    // --- live-append simulation: the SAME session keeps running past the recorded seam,
    // so by "restart" time the archive has genuinely grown ~500 rows past what the
    // snapshot recorded -- forward drift, not corruption. ---
    const DRIFT_ROWS = 200;
    await seedMarkersFrom(sessionId, S + 1, DRIFT_ROWS);
    messages.length = 0;
    await svc.handleMessage({ type: 'flush-archive', sessionId, requestId: 'flush-drift' });
    const driftBounds = await archive.bounds(sessionId);
    const L = driftBounds.lastRow;
    assert.ok(L > S, `archive must have genuinely grown past S=${S}, got L=${L}`);

    // --- restart: fresh mirror, same sessionId/archive, replay the STALE snapshot taken
    // at S (row 0 is row S's own archived text; the rest continues the same marker
    // sequence, well past the mirror's cap so the replay itself overflows and trims) ---
    await svc.handleMessage({ type: 'destroy', sessionId });
    await svc.handleMessage({ type: 'create', sessionId, cols: 20, rows: 5 });
    entry = svc.getOrCreate(sessionId);
    await entry.captureHandle.ready;

    const REPLAY_ROWS = MIRROR_FOREGROUND_ROWS + 300;
    const replayRowTexts = [rowSText];
    for (let i = 1; i < REPLAY_ROWS; i++) replayRowTexts.push(marker(S + i));
    const scrollData = `${replayRowTexts.join('\r\n')}\r\n`;

    // --- the real probe decision (pure function; same call server.js's real
    // _probeHydrationAlignment makes, fetching archive rows starting AT S per, not at
    // the current L) must say forward-drift, never the old undifferentiated seam-moved ---
    const probeArchiveRows = (await archive.read(sessionId, { fromRow: S, count: 20 })).rows;
    const probeScrollRows = hydrationScrollDataRows(scrollData, 20);
    const probeDecision = hydrationDecideAlignment({
      recordedSeamRow: S, archiveLastRow: L, scrollRows: probeScrollRows, archiveRows: probeArchiveRows,
    });
    assert.equal(probeDecision.aligned, true, 'forward drift with a matching seam row must be accepted, not refused');
    assert.equal(probeDecision.mode, 'forward-drift');
    assert.equal(probeDecision.drift, L - S);
    assert.ok(Math.abs(probeDecision.drift - DRIFT_ROWS) <= 5,
      `drift should be roughly the ${DRIFT_ROWS} live-appended rows, got ${probeDecision.drift}`);

    // --- the aligned (unsuppressed) forward-drift replay, with the seam carried through
    // exactly as server.js's _hydrateRestoredScrollbackFeed -> lib/headless-term-service.js
    // now does (forwardDriftSeamRow on the 'feed' message) ---
    await svc.handleMessage({
      type: 'feed', sessionId, data: scrollData, seed: true, seedAligned: true, forwardDriftSeamRow: S,
    });

    const cursorAfterReplay = entry.captureHandle.getArchiveCursor();
    assert.equal(cursorAfterReplay.suppressedTrims, 0,
      'a forward-drift ALIGNED replay must never suppress a trim -- its overflow is archived, not dropped');
    assert.equal(cursorAfterReplay.absRowBase, S + 1,
      'the capture must rebase to recordedSeamRow + 1, not the bounds()-derived archiveLastRow + 1');

    messages.length = 0;
    await svc.handleMessage({ type: 'flush-archive', sessionId, requestId: 'flush-fwd-final' });
    const finalBounds = await archive.bounds(sessionId);
    assert.ok(finalBounds.lastRow >= L,
      'the replay must at least reach (never retreat behind) the pre-restart archive tail');

    // --- zero duplicate rows, full contiguity, every row under its TRUE absolute index ---
    const allRows = await archive.read(sessionId, { fromRow: 0, count: finalBounds.lastRow + 1 });
    assert.equal(allRows.complete, true, 'archive must be contiguous end to end after the forward-drift replay');
    assert.deepEqual(allRows.gaps, []);
    const counts = new Map();
    for (const r of allRows.rows) counts.set(r.a, (counts.get(r.a) || 0) + 1);
    const duplicated = [...counts.entries()].filter(([, n]) => n > 1);
    assert.deepEqual(duplicated, [], `no row may be duplicated by a forward-drift replay; duplicated: ${JSON.stringify(duplicated.slice(0, 10))}`);
    // Every archived row's text is exactly the marker for ITS OWN absolute index -- proves
    // the overlap [S+1, L] was re-archived under its TRUE existing index (a no-op per the
    // store's dedup-by-r contract), not shifted onto fresh indices.
    const mismatched = allRows.rows.filter((r) => String(r.a) !== marker(r.r));
    assert.deepEqual(mismatched.slice(0, 5), [], `every row must carry its OWN index's marker text; mismatches: ${JSON.stringify(mismatched.slice(0, 5))}`);

    console.log(`[topup-forward-drift] S=${S} L=${L} drift=${probeDecision.drift} `
      + `absRowBase=${cursorAfterReplay.absRowBase} finalBounds=${finalBounds.firstRow}..${finalBounds.lastRow} duplicated=${duplicated.length}`);
  } finally {
    await svc.handleMessage({ type: 'destroy', sessionId });
  }
});

// backward drift companion: recordedSeamRow AHEAD of the archive's current last row
// (the archive lost or never flushed rows the snapshot itself recorded as durable --
// genuinely ambiguous) must refuse, and the caller's existing suppressed-replay fallback
// must still engage exactly as it does for any other refusal.
test('backward drift (recordedSeamRow > archiveLastRow) refuses as seam-moved-backward, suppressed fallback engages', async () => {
  const sessionId = `topup-e2e-backward-drift-${Date.now()}`;
  try {
    await svc.handleMessage({ type: 'create', sessionId, cols: 20, rows: 5 });
    let entry = svc.getOrCreate(sessionId);
    await entry.captureHandle.ready;

    const PRIOR_ROWS = MIRROR_FOREGROUND_ROWS + 500;
    await seedMarkers(sessionId, PRIOR_ROWS);
    messages.length = 0;
    await svc.handleMessage({ type: 'flush-archive', sessionId, requestId: 'flush-back' });
    const priorBounds = await archive.bounds(sessionId);
    const L = priorBounds.lastRow;

    // A recordedSeamRow claiming MORE history than the archive actually has (the archive
    // was pruned/reset, or never flushed what the snapshot recorded).
    const claimedSeamRow = L + 50;
    const decision = hydrationDecideAlignment({
      recordedSeamRow: claimedSeamRow, archiveLastRow: L,
      scrollRows: ['ANYTHING'], archiveRows: [{ r: L, a: 'ANYTHING' }],
    });
    assert.equal(decision.aligned, false);
    assert.equal(decision.reason, 'seam-moved-backward');
    assert.equal(decision.drift, L - claimedSeamRow);

    // --- restart: fresh mirror, feed WITHOUT seedAligned (exactly what server.js's real
    // caller does on any probe refusal) -- the suppressed-replay fallback must engage
    // exactly as it does today, unchanged. ---
    await svc.handleMessage({ type: 'destroy', sessionId });
    await svc.handleMessage({ type: 'create', sessionId, cols: 20, rows: 5 });
    entry = svc.getOrCreate(sessionId);
    await entry.captureHandle.ready;

    const REPLAY_ROWS = MIRROR_FOREGROUND_ROWS + 500;
    let replayData = '';
    for (let i = 0; i < REPLAY_ROWS; i++) replayData += `SEED${i}\r\n`;
    await svc.handleMessage({ type: 'feed', sessionId, data: replayData, seed: true });

    const cursor = entry.captureHandle.getArchiveCursor();
    assert.ok(cursor.suppressedTrims > 0, 'the misaligned (refused) replay must suppress every trim -- the fallback');

    messages.length = 0;
    await svc.handleMessage({ type: 'serialize', sessionId, requestId: 'ser-backward', scrollback: REPLAY_ROWS });
    const resp = messages.find((m) => m.type === 'serialized' && m.requestId === 'ser-backward');
    assert.ok(resp, 'serialize must reply');
    assert.equal(resp.archiveNextAbsRow, null,
      'archiveNextAbsRow must stay suppressed after a refused (backward-drift) replay -- top-up must not be enabled');

    console.log(`[topup-backward-drift] L=${L} claimedSeamRow=${claimedSeamRow} drift=${decision.drift} suppressedTrims=${cursor.suppressedTrims}`);
  } finally {
    await svc.handleMessage({ type: 'destroy', sessionId });
  }
});

// Meta/abuse test: a forward-drift
// replay running while a SEPARATE session's writer pump keeps hammering the SAME shared
// archive store concurrently -- the shape a real restore storm produces (many sessions'
// capture attachments and one session's hydration replay all writing through the one
// in-process archive instance at once). Proves this WP's rebase (absRowBase =
// recordedSeamRow + 1) is session-scoped and does not race or corrupt across sessions, and
// that the store's own pending-buffer cap (lib/scrollback-archive-store.js's
// ARCHIVE_PENDING_MAX_ROWS) is never exceeded under the combined load.
test('meta/abuse: a forward-drift replay survives a concurrent writer pump on another session -- no cross-session corruption, no duplicates, pending cap respected', async () => {
  const driftSessionId = `topup-e2e-fwd-abuse-drift-${Date.now()}`;
  const pumpSessionId = `topup-e2e-fwd-abuse-pump-${Date.now()}`;
  try {
    // --- build the drift session's "prior life" + live-append, exactly as the drift test above ---
    await svc.handleMessage({ type: 'create', sessionId: driftSessionId, cols: 20, rows: 5 });
    let driftEntry = svc.getOrCreate(driftSessionId);
    await driftEntry.captureHandle.ready;

    const PRIOR_ROWS = MIRROR_FOREGROUND_ROWS + 500;
    await seedMarkers(driftSessionId, PRIOR_ROWS);
    messages.length = 0;
    await svc.handleMessage({ type: 'flush-archive', sessionId: driftSessionId, requestId: 'flush-abuse-seam' });
    const S = (await archive.bounds(driftSessionId)).lastRow;
    const rowSText = (await archive.read(driftSessionId, { fromRow: S, count: 1 })).rows[0].a;

    await seedMarkersFrom(driftSessionId, S + 1, 500);
    messages.length = 0;
    await svc.handleMessage({ type: 'flush-archive', sessionId: driftSessionId, requestId: 'flush-abuse-drift' });
    const L = (await archive.bounds(driftSessionId)).lastRow;

    await svc.handleMessage({ type: 'destroy', sessionId: driftSessionId });
    await svc.handleMessage({ type: 'create', sessionId: driftSessionId, cols: 20, rows: 5 });
    driftEntry = svc.getOrCreate(driftSessionId);
    await driftEntry.captureHandle.ready;

    const REPLAY_ROWS = MIRROR_FOREGROUND_ROWS + 300;
    const replayRowTexts = [rowSText];
    for (let i = 1; i < REPLAY_ROWS; i++) replayRowTexts.push(marker(S + i));
    const scrollData = `${replayRowTexts.join('\r\n')}\r\n`;

    // --- the writer pump: a wholly separate session, feeding its OWN content
    // concurrently (not `await`ed -- fired alongside the drift session's replay below) ---
    await svc.handleMessage({ type: 'create', sessionId: pumpSessionId, cols: 20, rows: 5 });
    const pumpEntry = svc.getOrCreate(pumpSessionId);
    await pumpEntry.captureHandle.ready;
    const PUMP_ROWS = MIRROR_FOREGROUND_ROWS + 1000;
    const pumpMarker = (i) => `PUMP${String(i).padStart(4, '0')}`;
    const pumpPromise = (async () => {
      const chunk = 300;
      for (let start = 0; start < PUMP_ROWS; start += chunk) {
        const n = Math.min(chunk, PUMP_ROWS - start);
        const data = Array.from({ length: n }, (_, i) => pumpMarker(start + i)).join('\r\n');
        // eslint-disable-next-line no-await-in-loop -- this pump's own writes must stay
        // ordered relative to each other; it races the drift replay below, not itself
        await svc.handleMessage({ type: 'feed', sessionId: pumpSessionId, data: `${data}\r\n` });
      }
    })();

    // --- the drift session's forward-drift replay, running CONCURRENTLY with the pump
    // above (both promises started before either is awaited) ---
    const driftPromise = svc.handleMessage({
      type: 'feed', sessionId: driftSessionId, data: scrollData, seed: true, seedAligned: true, forwardDriftSeamRow: S,
    });

    await Promise.all([pumpPromise, driftPromise]);

    // --- the drift session: identical assertions to the drift test above ---
    const cursorAfterReplay = driftEntry.captureHandle.getArchiveCursor();
    assert.equal(cursorAfterReplay.suppressedTrims, 0, 'concurrent pump activity on another session must not suppress the drift session\'s own replay');
    assert.equal(cursorAfterReplay.absRowBase, S + 1, 'the drift session\'s rebase must be unaffected by the concurrent pump session');

    messages.length = 0;
    await svc.handleMessage({ type: 'flush-archive', sessionId: driftSessionId, requestId: 'flush-abuse-final' });
    await svc.handleMessage({ type: 'flush-archive', sessionId: pumpSessionId, requestId: 'flush-abuse-pump-final' });

    const driftFinalBounds = await archive.bounds(driftSessionId);
    const driftAllRows = await archive.read(driftSessionId, { fromRow: 0, count: driftFinalBounds.lastRow + 1 });
    assert.equal(driftAllRows.complete, true, 'the drift session\'s archive must stay contiguous under concurrent cross-session load');
    assert.deepEqual(driftAllRows.gaps, []);
    const driftCounts = new Map();
    for (const r of driftAllRows.rows) driftCounts.set(r.a, (driftCounts.get(r.a) || 0) + 1);
    const driftDuplicated = [...driftCounts.entries()].filter(([, n]) => n > 1);
    assert.deepEqual(driftDuplicated, [], `no cross-session corruption may duplicate the drift session's rows; found: ${JSON.stringify(driftDuplicated.slice(0, 10))}`);
    // No PUMP-prefixed content ever appears in the drift session's archive, and vice versa.
    const leakedPumpIntoDrift = driftAllRows.rows.filter((r) => String(r.a).startsWith('PUMP'));
    assert.deepEqual(leakedPumpIntoDrift, [], 'the writer pump\'s content must never leak into the drift session\'s archive');

    // --- the pump session: its own content landed correctly, no drift-session leakage ---
    const pumpBounds = await archive.bounds(pumpSessionId);
    const pumpAllRows = await archive.read(pumpSessionId, { fromRow: 0, count: pumpBounds.lastRow + 1 });
    assert.equal(pumpAllRows.complete, true, 'the pump session\'s own archive must stay contiguous');
    assert.deepEqual(pumpAllRows.gaps, []);
    const leakedDriftIntoPump = pumpAllRows.rows.filter((r) => /^MARK\d{4}$/.test(String(r.a)));
    assert.deepEqual(leakedDriftIntoPump, [], 'the drift session\'s content must never leak into the writer pump\'s archive');

    // --- the store's own pending-buffer cap held under the combined concurrent load ---
    const finalReport = archive.report();
    assert.ok(finalReport.pendingRows <= finalReport.pendingMaxRows,
      `pending rows (${finalReport.pendingRows}) must never exceed the cap (${finalReport.pendingMaxRows})`);
    assert.equal(finalReport.droppedRows, 0, 'the modest row counts here must never trip the pending-cap drop path');

    console.log(`[topup-forward-drift-abuse] S=${S} L=${L} driftFinal=${driftFinalBounds.firstRow}..${driftFinalBounds.lastRow} `
      + `pumpFinal=${pumpBounds.firstRow}..${pumpBounds.lastRow} pendingRows=${finalReport.pendingRows}/${finalReport.pendingMaxRows}`);
  } finally {
    await svc.handleMessage({ type: 'destroy', sessionId: driftSessionId });
    await svc.handleMessage({ type: 'destroy', sessionId: pumpSessionId });
  }
});

// Flag-off: CTM_HYDRATION_FORWARD_
// DRIFT=0 must reproduce exactly today's pre-change refusal for a forward-drift snapshot --
// this exercises the REAL env-var-reading default (lib/hydration-alignment.js's
// decideAlignment), not the explicit `forwardDriftEnabled` override the unit tests use, so
// it is proof the flag actually gates the real code path a production toggle would flip.
test('CTM_HYDRATION_FORWARD_DRIFT=0 refuses forward drift like today, restored after', async () => {
  const prevEnv = process.env.CTM_HYDRATION_FORWARD_DRIFT;
  try {
    process.env.CTM_HYDRATION_FORWARD_DRIFT = '0';
    // eslint-disable-next-line global-require -- must re-require AFTER the env flip since
    // decideAlignment reads process.env at call time, not at module load
    const { decideAlignment } = require('../lib/hydration-alignment');
    const decision = decideAlignment({
      recordedSeamRow: 499,
      archiveLastRow: 500,
      scrollRows: ['MARK0499'],
      archiveRows: [{ r: 499, a: 'MARK0499' }],
    });
    assert.equal(decision.aligned, false);
    assert.equal(decision.reason, 'seam-moved', 'flag-off reproduces the pre-undifferentiated refusal reason');
    assert.equal(decision.drift, 1, 'drift is still surfaced even when the flag refuses (every refusal names its numbers)');
  } finally {
    if (prevEnv === undefined) delete process.env.CTM_HYDRATION_FORWARD_DRIFT;
    else process.env.CTM_HYDRATION_FORWARD_DRIFT = prevEnv;
  }
});

// The SAME real
// service/archive pieces as the "end-to-end" test at the top of this file, but driving the
// live orchestration module (lib/session-create/activation-topup.js's composeActivationTopup)
// instead of calling planTopup/composeTopupData directly. This is the module server.js's
// handleAttach now calls (`_applyActivationArchiveTopup`); the tests above prove the pure
// seam math, these prove the I/O wiring (flush + paged real-archive reads via `archive.read`)
// end to end.
function realArchiveReader() {
  return async (sessionId, fromRow, count, opts) => {
    if (opts?.metadataOnly) {
      const bounds = await archive.bounds(sessionId, { metadataOnly: true });
      return { rows: [], complete: true, archiveBounds: bounds };
    }
    const result = await archive.read(sessionId, { fromRow, count });
    const bounds = await archive.bounds(sessionId, { metadataOnly: true });
    return { rows: result.rows, complete: result.complete === true, archiveBounds: bounds };
  };
}

// drives the real two-phase API in production order
// Phase A prefetch BEFORE the serialize even runs, Phase B (composeActivationTopup given the
// prefetch) AFTER, matching server.js's handleAttach exactly (`_prefetchActivationArchiveTopup`
// before `_attachOutputMarker`/postMessage('serialize'), `_applyActivationArchiveTopup` inside
// `_onSnap`). `wantRows` is fixed up front (the real server.js request depth is known before
// the serialize, too -- `_attachScrollbackRows`), unlike the old single-phase driveSession()
// which only needed it after the fact.
async function driveSessionTwoPhase(sessionId, { N = 5000, wantRows = 10000, deadlineMs } = {}) {
  await svc.handleMessage({ type: 'create', sessionId, cols: 20, rows: 5 });
  const entry = svc.getOrCreate(sessionId);
  await entry.captureHandle.ready;

  await seedMarkers(sessionId, N);

  // Phase A: bulk prefetch BEFORE the serialize -- exactly server.js's ordering (see
  // handleAttach's own comment on why this must happen before `_attachOutputMarker`).
  // exist to prove the SEAM/RECONCILIATION math, not the deadline mechanism
  // (that is the probe's job, against a fake reader, and its honest cold/warm measurement
  // against the real store) -- a generous deadline here keeps them from flaking under
  // shared-host CPU contention (a deadline-truncated Phase A is a real, correct, DIFFERENT
  // outcome: fewer rows served, not a bug -- see this file's own comment).
  const prefetch = await prefetchActivationTopup(sessionId, wantRows, {
    flushArchive: (id) => archive.flush(id),
    readArchive: realArchiveReader(),
    deadlineMs: deadlineMs || 30000,
  });

  messages.length = 0;
  await svc.handleMessage({ type: 'serialize', sessionId, requestId: 'ser-2phase', scrollback: N });
  const resp = messages.find((m) => m.type === 'serialized' && m.requestId === 'ser-2phase');
  assert.ok(resp, 'serialize must reply');
  return {
    N, resp, entry, prefetch,
  };
}

test('mirror 2,000 rows + archive ~8,000 rows + depth 10,000 -> ~10,000 contiguous rows via the two-phase API (prefetch -> serialize -> apply), seam = archive lastRow - 1', async () => {
  const sessionId = `topup-fa3a-${Date.now()}`;
  try {
    const { resp, prefetch } = await driveSessionTwoPhase(sessionId); // feeds 5,000 rows total
    assert.ok(resp.mirrorScrollbackRows > 0 && resp.mirrorScrollbackRows <= MIRROR_FOREGROUND_ROWS);
    assert.equal(typeof resp.archiveNextAbsRow, 'number');
    assert.ok(prefetch.rows.length > 0, 'Phase A must have collected something to hand to Phase B');

    let refused = null;
    const topup = await composeActivationTopup({
      sessionId,
      wantRows: 10000,
      seedMirrorRows: resp.mirrorScrollbackRows,
      archiveNextAbsRow: resp.archiveNextAbsRow,
      serializedScrollback: resp.scrollback,
      flushArchive: (id) => archive.flush(id),
      readArchive: realArchiveReader(),
      prefetch,
      onRefused: (info) => { refused = info; },
    });

    assert.equal(refused, null, 'a genuine shortfall with a valid seam must not be refused');
    assert.ok(topup, 'composeActivationTopup must produce a top-up');
    assert.equal(topup.seamRow, resp.archiveNextAbsRow - 2, 'seam row = archive lastRow - 1 (archiveNextAbsRow - 2)');
    assert.equal(topup.droppedForGap, null, 'the real archive tail is contiguous -- no gap');
    // Total rows served: mirror's own + the archived prefix -- every one of the 5,000 fed
    // rows accounted for exactly once (fewer than 10,000 are actually available since only
    // 5,000 were fed in driveSessionTwoPhase, so the top-up serves everything it safely can).
    const composed = composeTopupData(topup.rows, resp.data);
    const composedMarkers = composed.match(MARKER_RE) || [];
    const counts = new Map();
    for (const m of composedMarkers) counts.set(m, (counts.get(m) || 0) + 1);
    const duplicated = [...counts.keys()].filter((m) => counts.get(m) > 1);
    assert.deepEqual(duplicated, [], 'no row duplicated at the seam');
    assert.equal(new Set(composedMarkers).size, 5000, 'every fed row present exactly once');
    console.log(`seamRow=${topup.seamRow} prepended=${topup.rows.length} mirrorRows=${resp.mirrorScrollbackRows}`
      + `prefetchRows=${prefetch.rows.length} prefetchPages=${prefetch.pagesRead} deltaRows=${topup.deltaRows} totalDistinct=${new Set(composedMarkers).size}`);
  } finally {
    await svc.handleMessage({ type: 'destroy', sessionId });
  }
});

test('recentScrollbackClear -> archiveNextAbsRow null -> composeActivationTopup refuses (no prepend), discards the Phase A prefetch, and fires onRefused (topup-refused diag site)', async () => {
  const sessionId = `topup-fa3b-clear-${Date.now()}`;
  try {
    await driveSession(sessionId);
    // Phase A would have run against the pre-clear history (server.js gates it on
    // `_attachScrollbackRows > MIRROR_BACKGROUND_ROWS`, before the clear-honoring serialize
    // below even runs) -- a real, non-empty prefetch that Phase B must still discard on
    // refusal (composeActivationTopup's own comment: "a refusal DISCARDS the prefetch").
    const prefetch = await prefetchActivationTopup(sessionId, 10000, {
      flushArchive: (id) => archive.flush(id),
      readArchive: realArchiveReader(),
      deadlineMs: 30000, // this test proves refusal/discard behavior, not the deadline itself
    });
    assert.ok(prefetch.rows.length > 0, 'the prefetch must have collected real pre-clear history');

    await svc.handleMessage({ type: 'feed', sessionId, data: '\x1b[2J\x1b[3J\x1b[HPOST-CLEAR\r\n' });

    messages.length = 0;
    await svc.handleMessage({ type: 'serialize', sessionId, requestId: 'ser-fa3b-clear', scrollback: 5000 });
    const resp = messages.find((m) => m.type === 'serialized' && m.requestId === 'ser-fa3b-clear');
    assert.ok(resp);
    assert.equal(resp.scrollback, 0);
    assert.equal(resp.archiveNextAbsRow, null);

    let refused = null;
    const topup = await composeActivationTopup({
      sessionId,
      wantRows: 10000,
      seedMirrorRows: resp.mirrorScrollbackRows,
      archiveNextAbsRow: resp.archiveNextAbsRow,
      serializedScrollback: resp.scrollback,
      flushArchive: (id) => archive.flush(id),
      readArchive: realArchiveReader(),
      prefetch,
      onRefused: (info) => { refused = info; },
    });
    assert.equal(topup, null, 'a scrollback clear must produce no top-up, even with a real prefetch behind it');
    assert.ok(refused, 'the refusal must be diagnosable (server.js wires this to recordSessionDiagnostic("topup-refused", ...))');
    assert.equal(refused.reason, 'recent-scrollback-clear');
  } finally {
    await svc.handleMessage({ type: 'destroy', sessionId });
  }
});

test('a suppressed archive cursor (lossySuppressedTrims > 0, misaligned overflowed replay) -> composeActivationTopup refuses and fires onRefused', async () => {
  const sessionId = `topup-fa3b-suppressed-${Date.now()}`;
  try {
    await svc.handleMessage({ type: 'create', sessionId, cols: 20, rows: 5 });
    const entry = svc.getOrCreate(sessionId);
    await entry.captureHandle.ready;
    const OVERFLOW_ROWS = MIRROR_FOREGROUND_ROWS + 3000;
    const chunk = 500;
    for (let start = 0; start < OVERFLOW_ROWS; start += chunk) {
      const n = Math.min(chunk, OVERFLOW_ROWS - start);
      const data = Array.from({ length: n }, (_, i) => marker(start + i)).join('\r\n');
      // eslint-disable-next-line no-await-in-loop -- ordered seeded feed
      await svc.handleMessage({ type: 'feed', sessionId, data: `${data}\r\n`, seed: true });
    }
    messages.length = 0;
    await svc.handleMessage({ type: 'serialize', sessionId, requestId: 'ser-fa3b-suppressed', scrollback: 5000 });
    const resp = messages.find((m) => m.type === 'serialized' && m.requestId === 'ser-fa3b-suppressed');
    assert.ok(resp);
    assert.equal(resp.archiveNextAbsRow, null, 'a lossy-suppressed replay must suppress the cursor');

    let refused = null;
    const topup = await composeActivationTopup({
      sessionId,
      wantRows: 10000,
      seedMirrorRows: resp.mirrorScrollbackRows,
      archiveNextAbsRow: resp.archiveNextAbsRow,
      serializedScrollback: resp.scrollback,
      flushArchive: (id) => archive.flush(id),
      readArchive: realArchiveReader(),
      onRefused: (info) => { refused = info; },
    });
    assert.equal(topup, null);
    assert.ok(refused);
    assert.equal(refused.reason, 'archive-cursor-unknown');
  } finally {
    await svc.handleMessage({ type: 'destroy', sessionId });
  }
});

// Reuse complete prefetch data irrespective of how long disk/worker I/O takes.
// Date is frozen only in the test process; real worker timers continue normally.
for (const warm of [true, false]) {
  test(`${warm ? 'warm': 'cold'} archive composition reuses prefetched rows without archive reads`, async (t) => {
    t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
    const sessionId = `topup-fa3c-${warm ? 'warm' : 'cold'}`;
    try {
      await svc.handleMessage({ type: 'create', sessionId, cols: 20, rows: 5 });
      await svc.getOrCreate(sessionId).captureHandle.ready;
      await seedMarkers(sessionId, 12000);
      await svc.handleMessage({ type: 'flush-archive', sessionId, requestId: `flush-${sessionId}` });
      if (warm) await realArchiveReader()(sessionId, 0, 10000);
      const prefetch = await prefetchActivationTopup(sessionId, 10000, {
        flushArchive: id => archive.flush(id),
        readArchive: realArchiveReader(),
      });
      assert.equal(prefetch.deadlineHit, false);
      const bounds = await archive.bounds(sessionId, { metadataOnly: true });
      // The newest archived row overlaps the mirror seed and is intentionally excluded.
      const expectedRows = Math.min(10000, bounds.lastRow - bounds.firstRow);
      assert.ok(expectedRows > 8000, 'fixture must exercise multiple archive pages');
      assert.deepEqual(prefetch.rows.map(row => row.r).sort((a, b) => a - b),
        Array.from({ length: expectedRows }, (_, i) => bounds.lastRow - expectedRows + i));
      assert.equal(prefetch.pagesRead, Math.ceil(expectedRows / 2000));
      messages.length = 0;
      await svc.handleMessage({ type: 'serialize', sessionId, requestId: `ser-${sessionId}`, scrollback: 12000 });
      const resp = messages.find(m => m.type === 'serialized' && m.requestId === `ser-${sessionId}`);
      assert.ok(resp);
      let compositionReads = 0;
      const topup = await composeActivationTopup({
        sessionId,
        wantRows: 10000,
        seedMirrorRows: resp.mirrorScrollbackRows,
        archiveNextAbsRow: resp.archiveNextAbsRow,
        serializedScrollback: resp.scrollback,
        flushArchive: id => archive.flush(id),
        readArchive: async () => {
          compositionReads += 1;
          return { rows: [], complete: true };
        },
        prefetch,
      });
      assert.equal(compositionReads, 0, 'complete prefetch must satisfy composition without another archive read');
      assert.ok(topup && topup.rows.length > 0);
      assert.ok(composeTopupData(topup.rows, resp.data).includes(topup.rows[0].a));
    } finally {
      await svc.handleMessage({ type: 'destroy', sessionId });
    }
  });
}
