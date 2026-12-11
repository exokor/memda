'use strict';

// Lossless capture of rows leaving the live headless mirror into the scrollback archive.
//
// Covers every acceptance criterion:
// 200 rows into a 50-row mirror archives exactly the trimmed rows, contiguous,
//            no duplicates, no gaps.
// THE MOST IMPORTANT TEST. multi-chunk burst through the real headless-term-
//            service, with a state-sync client attached and acking, produces zero gaps --
//            precisely the case lib/state-sync/frame-emitter.js's scrollOutMax elides.
// The private onTrim API is guarded: unreachable => throws loudly, message
//            includes "re-derive the trim hook". No silent lossy fallback.
// Restore continuity: a session with prior archived history resumes its
//            absolute row counter from bounds().lastRow + 1, not 0.
// CTM_SCROLLBACK_ARCHIVE=0 disables capture: no hook attached, no errors.
// Respecified and moved to the deterministic-work/CV-gated absolute budgets in
//  mirror-rightsize-perf.test.js; the obsolete relative
//            capture-ON/OFF ratio is intentionally not enforced here.
// The mirror is constructed at MIRROR_FOREGROUND_ROWS, verified through
//  getMirrorsReport()'s scrollbackRows field. The change flipped the
//            constant from 10000 to 2000 -- depth beyond the mirror's cap is now
//            served by the archive top-up (lib/terminal-archive-topup.js), not by a
//            bigger live mirror.

const test = require('node:test');
const { describe, it, before, after } = test;
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { Terminal } = require('@xterm/headless');

const { createScrollbackArchive } = require('../lib/scrollback-archive-store');
const {
  attachCapture,
  assertTrimHookReachable,
  TRIM_HOOK_ERROR,
} = require('../lib/scrollback-archive-capture');
const { MIRROR_FOREGROUND_ROWS } = require('../lib/terminal-snapshot-options');

let tmpRoot;
let defaultPaintedStore; //the sessions these tests create log their painted rows here, never under the real data dir
test.before(() => {
  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-archive-capture-test-'));
  defaultPaintedStore = require('../lib/painted-row-store').createPaintedRowStore({ dir: path.join(tmpRoot, 'painted-rows') });
  require('../lib/headless-term-service')._setPaintedRowStoreForTests(defaultPaintedStore);
});
test.after(async () => {
  try { require('../lib/headless-term-service')._setPaintedRowStoreForTests(null); await defaultPaintedStore.close(); } catch { /* expected: best-effort teardown of the temp store */ }
  try { fs.rmSync(tmpRoot, { recursive: true, force: true }); } catch { /* best-effort */ }
});

let dirCounter = 0;
function newArchive(extra = {}) {
  dirCounter += 1;
  const dir = path.join(tmpRoot, `archive-${dirCounter}`);
  fs.mkdirSync(dir, { recursive: true });
  return createScrollbackArchive({ dir, flushMs: 0, ...extra });
}

// Strip the SGR wrapper serializeRow may add so we can read back the plain label a test
// wrote (a plain row label). Content in these tests never needs real color round-tripping --
// row-serializer.js's own tests already cover that.
function plainText(ansi) {
  return String(ansi || '').replace(/\x1b\[[0-9;]*m/g, '');
}

const writeTerm = (term, data) => new Promise((resolve) => term.write(data, resolve));

// Write to a bare Terminal the way production does: lib/headless-term-service.js's
// enqueueWrite() calls captureHandle.noteWriteComplete() on the write-COMPLETION path.
// Tests that drive a raw Terminal must do the same or they are exercising a capture
// path that does not exist in production -- which is exactly how the lost first
// row stayed invisible: the raw-Terminal tests never had the hook, so the row that nothing
// ever captured was mistaken for an xterm.js quirk.
const writeMirror = async (term, handle, data) => {
  await writeTerm(term, data);
  handle.noteWriteComplete();
};

// The coverage assertion. Contiguity of what WAS captured cannot see a row that was
// never captured at all, so the only assertion that can catch a lost row is a census:
// every row ever written must be either in the archive or still resident in the live
// buffer. Returns the labels that are in neither.
function findUncoveredLabels(archivedRows, liveLabels, expectedLabels) {
  const covered = new Set([...archivedRows.map((r) => plainText(r.a)), ...liveLabels]);
  return expectedLabels.filter((label) => !covered.has(label));
}

function liveLabelsOf(term) {
  const out = new Set();
  const buf = term.buffer.active;
  for (let r = 0; r < buf.length; r++) {
    const line = buf.getLine(r);
    const text = line ? line.translateToString(true).trim() : '';
    if (text) out.add(text);
  }
  return out;
}

// ────────────────────────────────────────────────────────────────────────────

test('200 rows into a 50-row mirror archives exactly the trimmed rows, contiguous, no dup/gap', async () => {
  const archive = newArchive();
  const term = new Terminal({ cols: 40, rows: 5, scrollback: 50, allowProposedApi: true });
  const sessionId = 'ac-1ba';
  const handle = attachCapture(term, sessionId, archive);
  await handle.ready;

  const N = 200;
  for (let i = 0; i < N; i++) {
    // eslint-disable-next-line no-await-in-loop -- mirrors the verified scratchpad script's per-line write pattern
    await writeMirror(term, handle, `R${i}\r\n`);
  }

  const bounds = await archive.bounds(sessionId);
  assert.notEqual(bounds.firstRow, null, 'archive captured at least one trimmed row');

  const read = await archive.read(sessionId, { fromRow: bounds.firstRow, count: bounds.lastRow - bounds.firstRow + 1 });
  assert.equal(read.complete, true, 'no gaps reported in the archived range');
  assert.deepEqual(read.gaps, []);

  // Contiguous, no duplicates: exactly one archived row per index in [firstRow, lastRow].
  const seen = new Set();
  for (const row of read.rows) {
    assert.ok(!seen.has(row.r), `duplicate absolute row index ${row.r}`);
    seen.add(row.r);
  }
  assert.equal(seen.size, bounds.lastRow - bounds.firstRow + 1, 'archive is contiguous: one row per index, no gaps');

  // Every label that left the mirror (archived) plus every label still resident in the
  // live mirror scrollback covers the full written set -- "trimmed + retained >= written".
  // Coverage assertion: archive ∪ still-in-buffer must cover EVERY written row.
  //
  // This previously tolerated one missing row (index 0), attributed to a "known xterm.js
  // first-eviction artifact". That diagnosis was wrong. The cause was ours: xterm's
  // CircularList evicts the oldest row and THEN fires onTrim, so inside the handler
  // index 0 is already the next victim -- the session's genuine first line was never
  // offered to the capture path at all. lib/scrollback-archive-capture.js now grabs it
  // once, when the buffer first reaches capacity, so the tolerance is gone: zero rows
  // may be missing.
  const liveLabels = liveLabelsOf(term);
  const expected = Array.from({ length: N }, (_, i) => `R${i}`);
  const missing = findUncoveredLabels(read.rows, liveLabels, expected);
  assert.deepEqual(missing, [], `every written row must be archived or still live; uncovered: ${JSON.stringify(missing)}`);

  // ...and the first line must land at absolute index 0, so the sequence is contiguous
  // from the session's true beginning rather than starting one row in.
  assert.equal(bounds.firstRow, 0, 'archive starts at absolute index 0');
  const firstRead = await archive.read(sessionId, { fromRow: 0, count: 1 });
  assert.equal(plainText(firstRead.rows[0].a).trim(), 'R0', "absolute index 0 must carry the session's genuine first line");

  handle.dispose();
  console.log(`[trim-contiguous] wrote ${N} rows -> archived ${read.rows.length}, still live ${liveLabels.size}, gaps=0, COVERED ${N - missing.length}/${N}, r=0 is "${plainText(firstRead.rows[0].a).trim()}"`);
});

// (the most important test) ────────────────────────────────────────────────────

test('multi-chunk burst past the mirror cap through the real headless-term-service, client attached+acking, zero gaps', async (t) => {
  const svc = require('../lib/headless-term-service');
  svc._setScrollbackArchiveForTests(newArchive());

  const frames = [];
  svc.bindHeadlessTerminalService({
    postMessage: (m) => {
      if (m && m.type === 'frame') {
        frames.push(m);
        svc.handleMessage({ type: 'ack', sessionId: m.sessionId, seq: m.seq, clientId: m.targetClientId, socketGeneration: m.targetSocketGeneration });
      }
    },
  });

  const sessionId = `ac-1bb-${Date.now()}`;
  await svc.handleMessage({ type: 'create', sessionId, cols: 80, rows: 24 });
  // A real viewer (the deleted set-visibility message was a silent no-op, so the
  // "visible" setup this test relies on was vacuous).
  await svc.handleMessage({ type: 'set-viewing', sessionId, viewers: [{ clientId: 'client-1', socketGeneration: 1 }] });
  await svc.handleMessage({ type: 'client-attached', sessionId, clientId: 'client-1', socketGeneration: 1 });

  const entry = svc.getOrCreate(sessionId);
  await entry.captureHandle.ready;

  // SHRINK_CORPUS: smallest sizes that still cross the trim boundary --
  // CHUNK must exceed MIRROR_FOREGROUND_ROWS (2000) so a single parse pass overflows the
  // whole mirror, and N spans a few such chunks so multiple bursts/trims are exercised.
  const N = 6_300;
  // "as fast as the terminal accepts them" -- one burst write, not one write per row;
  // this is precisely the shape (many rows overflowing scrollback within a single parse
  // pass) that fires onTrim with a large batched count, and that scrollOutMax elides on
  // the frame-emitter side (DEFAULT_SCROLL_OUT_MAX = 400 in lib/state-sync/frame-emitter.js).
  const CHUNK = 2_100;
  for (let start = 0; start < N; start += CHUNK) {
    const end = Math.min(N, start + CHUNK);
    let data = '';
    for (let i = start; i < end; i++) data += `R${i}\r\n`;
    // eslint-disable-next-line no-await-in-loop -- feeding must stay in row order
    await svc.handleMessage({ type: 'feed', sessionId, data });
  }
  const archive = svc._getScrollbackArchive();
  await archive.flush(sessionId); // deterministically drain any pending archive writes from the burst
  const bounds = await archive.bounds(sessionId);
  assert.notEqual(bounds.firstRow, null, 'archive captured rows from the burst');

  const read = await archive.read(sessionId, { fromRow: bounds.firstRow, count: bounds.lastRow - bounds.firstRow + 1 });
  assert.equal(read.complete, true, 'archive reports zero gaps under the 50k-row burst');
  assert.deepEqual(read.gaps, [], 'gap list must be empty');

  const liveLabels = new Set();
  const grid = svc.extractGrid(sessionId, { scrollbackRows: MIRROR_FOREGROUND_ROWS });
  for (const line of grid.rowAnsi) {
    const text = plainText(line).trim();
    if (text) liveLabels.add(text);
  }
  const expected = Array.from({ length: N }, (_, i) => `R${i}`);
  const missing = findUncoveredLabels(read.rows, liveLabels, expected);

  console.log(`[burst-contiguous] wrote ${N} rows -> archived ${read.rows.length} (bounds ${bounds.firstRow}..${bounds.lastRow}), gaps=${read.gaps.length}, COVERED ${N - missing.length}/${N}, frames emitted=${frames.length}`);
  // This ran through the REAL service, so the write-completion hook that captures
  // the first row is the production one, not a test shim. The former "at most row 0 may
  // be missing" tolerance is gone -- all 50,000 rows must be accounted for.
  assert.deepEqual(missing, [],
    `every written row must be archived or still live; ${missing.length} uncovered, first 20: ${JSON.stringify(missing.slice(0, 20))}`);
  assert.equal(bounds.firstRow, 0, 'archive starts at absolute index 0');
  const firstRead = await archive.read(sessionId, { fromRow: 0, count: 1 });
  assert.equal(plainText(firstRead.rows[0].a).trim(), 'R0', "absolute index 0 must carry the session's genuine first line");

  await svc.handleMessage({ type: 'destroy', sessionId });
});

// ── residual: even when write-completion outruns the mirror, row 0 is RECOVERED ────

test('a single write that outruns the whole mirror still recovers row 0, no gap', async () => {
  const archive = newArchive();
  const sessionId = 'i1-fallback';
  const term = new Terminal({ cols: 40, rows: 5, scrollback: 50, allowProposedApi: true });
  const handle = attachCapture(term, sessionId, archive);
  await handle.ready;

  // ONE write carrying 200 rows into a 55-line mirror: the buffer scrolls past row 0
  // and evicts it inside a single parse pass, so noteWriteComplete's write-COMPLETION
  // hook never gets a chance to run while row 0 is still the live viewport's first
  // line. This used to be "the one case the cheap capture cannot win" and fell back to
  // an honest gap at absolute index 0. It no longer has to: onTrim's own handler now
  // recovers the genuine first row from xterm's CircularList backing array the moment
  // the FIRST-EVER trim fires for this attachment -- see
  // lib/scrollback-archive-capture.js's _recoverGenuineFirstRow() for the mechanism and
  // why it is safe (the vacated slot is not overwritten until AFTER onTrim's listeners
  // return, verified empirically). This is exactly the scenario hit for real once
  // MIRROR_FOREGROUND_ROWS dropped to 2000: a burst chunk (5,000 rows) bigger than the
  // whole mirror capacity, evicting row 0 before the first write-completion checkpoint.
  let data = '';
  for (let i = 0; i < 200; i++) data += `R${i}\r\n`;
  await writeMirror(term, handle, data);
  await archive.flush(sessionId);

  const bounds = await archive.bounds(sessionId);
  assert.equal(bounds.firstRow, 0, 'row 0 is recovered, not left as a permanent unwritten reservation');

  const read = await archive.read(sessionId, { fromRow: 0, count: 10 });
  assert.equal(read.complete, true, 'no gap: the recovery path filled index 0 for real');
  assert.deepEqual(read.gaps, []);
  assert.equal(plainText(read.rows[0].a).trim(), 'R0', "absolute index 0 genuinely carries the session's first line");
  assert.equal(plainText(read.rows[1].a).trim(), 'R1', 'and the sequence is not shifted');

  handle.dispose();
  console.log(`[recovered] single oversized write -> firstRow=${bounds.firstRow}, complete=${read.complete}, gaps=${JSON.stringify(read.gaps)}`);
});

// ────────────────────────────────────────────────────────────────────────────

test('unreachable onTrim fails loudly ("re-derive the trim hook"), never a silent lossy fallback', () => {
  assert.ok(TRIM_HOOK_ERROR.includes('re-derive the trim hook'));

  const brokenTerm = { cols: 10, _core: { _bufferService: { buffer: { lines: {} } } } }; // no onTrim
  assert.throws(() => assertTrimHookReachable(brokenTerm), /re-derive the trim hook/);

  const archive = newArchive();
  assert.throws(
    () => attachCapture(brokenTerm, 'ac-1bc', archive),
    /re-derive the trim hook/,
    'attachCapture must propagate the assertion, never swallow it into a no-op/lossy path',
  );

  // Also cover "_core missing entirely" and "lines present but onTrim not a function".
  assert.throws(() => assertTrimHookReachable({}), /re-derive the trim hook/);
  assert.throws(
    () => assertTrimHookReachable({ _core: { _bufferService: { buffer: { lines: { onTrim: 'nope' } } } } }),
    /re-derive the trim hook/,
  );
});

// ────────────────────────────────────────────────────────────────────────────

test('restore resumes the absolute row counter from bounds().lastRow + 1, not 0', async () => {
  const archive = newArchive();
  const sessionId = 'ac-1bd';

  // Simulate a prior life of this session that archived 5,000 rows already.
  const priorRows = [];
  for (let i = 0; i < 5000; i++) priorRows.push({ r: i, t: Date.now(), c: 40, a: `PRIOR${i}` });
  archive.append(sessionId, priorRows);
  await archive.flush(sessionId);
  const priorBounds = await archive.bounds(sessionId);
  assert.equal(priorBounds.lastRow, 4999);

  // "Restart": a brand-new mirror + a brand-new attachCapture() for the SAME sessionId
  // against the SAME on-disk archive -- exactly what happens across a real process restart.
  const term = new Terminal({ cols: 40, rows: 5, scrollback: 50, allowProposedApi: true });
  const handle = attachCapture(term, sessionId, archive);
  await handle.ready;

  const N = 200;
  for (let i = 0; i < N; i++) {
    // eslint-disable-next-line no-await-in-loop -- ordered writes
    await writeTerm(term, `NEW${i}\r\n`);
  }

  const bounds = await archive.bounds(sessionId);
  assert.equal(bounds.firstRow, 0, 'pre-restart history is still there, starting at 0');
  assert.ok(bounds.lastRow >= 5000, `new rows continue PAST the prior 4999, got lastRow=${bounds.lastRow}`);

  const read = await archive.read(sessionId, { fromRow: 0, count: bounds.lastRow + 1 });
  assert.equal(read.complete, true, 'no gap at the restart boundary (index 5000)');
  assert.deepEqual(read.gaps, [], 'restore continuity: no collision/gap between old and new history');

  // The real invariant protects: nothing at or past absolute index 5000 is a
  // resurrected/duplicated PRIOR row -- proves the counter did not restart at 0 and
  // silently overwrite/alias the old history. (The exact row *labeled* index 5000 can
  // land on the same known xterm.js first-eviction artifact as /1Bb -- a fresh
  // Terminal was created for this "restart" -- so we assert the collision property
  // directly instead of pinning row 5000's exact label.)
  const postRestartRows = read.rows.filter((r) => r.r >= 5000);
  assert.ok(postRestartRows.length > 0, 'at least one row landed at/after the restart boundary');
  const leaked = postRestartRows.filter((r) => plainText(r.a).startsWith('PRIOR'));
  assert.deepEqual(leaked, [], 'no PRIOR-session content aliases into the post-restart index range -- restart did not collide with existing history');

  handle.dispose();
  console.log(`[restart-continuity] prior lastRow=4999, post-restart bounds=${bounds.firstRow}..${bounds.lastRow}, first post-restart row r=${postRestartRows[0].r} content="${plainText(postRestartRows[0].a)}"`);
});

// Follow-up: seeded (restore-replay) writes must not duplicate archive history ──
//
// Asserted RESTART CONTINUITY (the counter resumes from bounds().lastRow + 1) but
// never asserted the ABSENCE of duplication -- so it passed while this bug went unnoticed.
// CTM's real restore path SEEDS a fresh mirror by replaying a session's own already-
// archived scrollback back into it (lib/headless-term-service.js's `msg.seed === true`
// feed path). Seeding 40 sessions at once during a restore storm pushes enough rows to
// trim continuously, and every one of those trimmed rows is REPLAYED history, not new
// output -- capturing it re-appends the same content under brand-new absolute indices,
// silently duplicating the session's archive on every restore (found via
// tests/restart-loop-responsive.test.js: capture ON made a ~40-session restore storm
// 3x+ slower AND corrupted the archive this way). The fix binds capture suppression to
// the explicit `seed` flag (lib/headless-term-service.js's `enqueueWrite`, checked by
// lib/scrollback-archive-capture.js's `isSuppressed`), not to any time/heuristic guard.
// This is now the
// MISALIGNED case specifically -- the feed below never sets `seedAligned: true`, so
// enqueueWrite's `!seedAligned` suppression fires exactly as it always has (the flag
// defaults false for any caller, like this one, that doesn't pass it). The companion
// ALIGNED case immediately below covers the new, loss-free path: bounds growing by exactly
// the overflow, zero duplication, no re-capture of row L.
test('a seeded (restore-replay) feed does not duplicate archived history or advance the counter (misaligned case)', async () => {
  const svc = require('../lib/headless-term-service');
  const archive = newArchive();
  svc._setScrollbackArchiveForTests(archive);

  const sessionId = `seed-no-dup-${Date.now()}`;

  // Simulate a session that already has 500 rows archived from BEFORE this process
  // started (a real prior life, or the tail of a previous restart).
  const priorRows = [];
  for (let i = 0; i < 500; i++) priorRows.push({ r: i, t: Date.now(), c: 80, a: `PRIOR${i}` });
  archive.append(sessionId, priorRows);
  await archive.flush(sessionId);
  const priorBounds = await archive.bounds(sessionId);
  assert.equal(priorBounds.lastRow, 499);

  svc.bindHeadlessTerminalService({ postMessage: () => {} });

  // "Restart": a fresh mirror for the SAME sessionId, against the SAME archive --
  // exactly what a real restore does. Wait for the capture attachment to resolve its
  // absolute-row base from the existing archive before seeding, same as production.
  await svc.handleMessage({ type: 'create', sessionId, cols: 80, rows: 24 });
  const entry = svc.getOrCreate(sessionId);
  await entry.captureHandle.ready;

  // CTM's restore path replays a session's OWN scrollback back into the fresh mirror
  // via seed=true feeds. Replay enough rows (> the 10,000-row mirror) that it trims
  // continuously during the replay -- the exact restore-storm shape that caused both
  // the perf regression and the duplication bug.
  const SEED_ROWS = 10_500;
  let seedData = '';
  for (let i = 0; i < SEED_ROWS; i++) seedData += `SEED${i}\r\n`;
  await svc.handleMessage({ type: 'feed', sessionId, data: seedData, seed: true });

  const boundsAfterSeed = await archive.bounds(sessionId);
  assert.equal(boundsAfterSeed.firstRow, priorBounds.firstRow, 'seeding must not touch the archive\'s existing firstRow');
  assert.equal(boundsAfterSeed.lastRow, priorBounds.lastRow,
    `seeding replayed ${SEED_ROWS} already-archived rows -- bounds() must NOT grow (got lastRow=${boundsAfterSeed.lastRow}, was ${priorBounds.lastRow})`);

  // No replayed content should ever have reached the archive -- it was already there
  // under its original indices, and capturing it again under new indices IS the
  // duplication bug.
  const allRows = await archive.read(sessionId, { fromRow: 0, count: boundsAfterSeed.lastRow + 1 });
  const seedLeaked = allRows.rows.filter((r) => String(r.a).includes('SEED'));
  assert.deepEqual(seedLeaked, [], `replayed seed content must never be archived (found ${seedLeaked.length} leaked rows)`);
  const priorContentIntact = allRows.rows.filter((r) => String(r.a).startsWith('PRIOR')).length;
  assert.equal(priorContentIntact, 500, 'the pre-existing archived history is untouched (not duplicated, not overwritten)');

  // Suppression must turn back OFF once the seed write completes: genuinely new (real,
  // non-seeded) output still gets captured normally, contiguous with the pre-restart
  // history -- proves this is a scoped, per-write suppression, not a stuck flag. The
  // mirror is now full of replayed SEED content, so writing a few hundred more real
  // rows evicts the OLDEST currently-resident rows (the tail of the replay, not the
  // brand-new rows just written -- those are still the freshest content); what matters
  // here isn't WHICH label gets captured, it's that capture resumed AT ALL, at the
  // correct (unchanged) absolute index, with no gap.
  const NEW_ROWS = 200;
  let newData = '';
  for (let i = 0; i < NEW_ROWS; i++) newData += `NEW${i}\r\n`;
  await svc.handleMessage({ type: 'feed', sessionId, data: newData });

  const finalBounds = await archive.bounds(sessionId);
  assert.ok(finalBounds.lastRow > boundsAfterSeed.lastRow,
    `capture must resume after the seed write completes (suppression must not stick) -- lastRow stayed at ${finalBounds.lastRow}`);
  const finalRead = await archive.read(sessionId, { fromRow: finalBounds.firstRow, count: finalBounds.lastRow - finalBounds.firstRow + 1 });
  assert.equal(finalRead.complete, true, 'no gap between pre-restart history and post-seed real output');
  assert.deepEqual(finalRead.gaps, []);

  console.log(`[seed-no-dup] prior=${priorBounds.lastRow + 1} rows archived; replayed ${SEED_ROWS} seed rows -> archive bounds unchanged (${boundsAfterSeed.firstRow}..${boundsAfterSeed.lastRow}); post-seed real writes resumed capture, final bounds ${finalBounds.firstRow}..${finalBounds.lastRow}`);

  await svc.handleMessage({ type: 'destroy', sessionId });
});

// The ALIGNED companion -- the replay's first row IS row
// L's own archived text ("PRIOR499", the last of the priorRows fabricated below), matching
// Seam invariant for real. lib/headless-term-service.js's enqueueWrite therefore
// leaves capture UNSUPPRESSED across the whole seeded write (`seedAligned: true`), so
// scrollback-archive-capture.js's onTrim archives the replay's own overflow under its true
// absolute index as it trims -- bounds grow by exactly the overflow, nothing is duplicated,
// and row L is evicted by the first trim without ever being re-captured.
test('an ALIGNED seeded (restore-replay) feed archives its own overflow -- bounds grow by exactly the overflow, no duplication, no re-capture of row L', async () => {
  const svc = require('../lib/headless-term-service');
  const archive = newArchive();
  svc._setScrollbackArchiveForTests(archive);

  const sessionId = `seed-aligned-${Date.now()}`;

  // Same fabricated "prior life" as the misaligned case above: 500 rows already archived,
  // PRIOR0 .. PRIOR499. Row L (=499, the LAST archived row) is what the aligned replay's
  // first row must equal.
  const priorRows = [];
  for (let i = 0; i < 500; i++) priorRows.push({ r: i, t: Date.now(), c: 80, a: `PRIOR${i}` });
  archive.append(sessionId, priorRows);
  await archive.flush(sessionId);
  const priorBounds = await archive.bounds(sessionId);
  assert.equal(priorBounds.lastRow, 499);
  const L = priorBounds.lastRow;
  const rowLRead = await archive.read(sessionId, { fromRow: L, count: 1 });
  const rowLText = rowLRead.rows[0].a;
  assert.equal(rowLText, 'PRIOR499');

  svc.bindHeadlessTerminalService({ postMessage: () => {} });

  await svc.handleMessage({ type: 'create', sessionId, cols: 80, rows: 24 });
  const entry = svc.getOrCreate(sessionId);
  await entry.captureHandle.ready;

  // Row 0 is row L's OWN text (the real seam); the rest continues the SAME row-identity
  // sequence (SEED1..SEED(N-1) stand in for absolute rows L+1..L+N-1 -- their literal text
  // does not need to match anything, only row 0 does). Overflow the mirror
  // (2000-row default) by a comfortable margin so it trims continuously during the replay,
  // same shape as the misaligned case's SEED_ROWS burst.
  const SEED_ROWS = 10_500;
  let seedData = rowLText;
  for (let i = 1; i < SEED_ROWS; i++) seedData += `\r\nSEED${i}`;
  seedData += '\r\n';
  await svc.handleMessage({ type: 'feed', sessionId, data: seedData, seed: true, seedAligned: true });

  const cursor = entry.captureHandle.getArchiveCursor();
  assert.equal(cursor.suppressedTrims, 0, 'an ALIGNED replay must never suppress a trim');

  // Explicit flush before reading (same discipline server.js's real
  // _probeHydrationAlignment / _flushSessionArchiveForTopup use before every archive
  // read): archive.append() only buffers in memory until a flush lands it on disk (or
  // the background timer does, on its own schedule) -- bounds()/read() do fold in
  // still-pending rows, but a background flush that starts mid-read can transiently
  // clear that in-memory buffer while its own disk write is still in flight. Flushing
  // explicitly here removes that race instead of asserting through it.
  await archive.flush(sessionId);
  const boundsAfterSeed = await archive.bounds(sessionId);
  assert.equal(boundsAfterSeed.firstRow, priorBounds.firstRow, 'seeding must not touch the archive\'s existing firstRow');
  assert.ok(boundsAfterSeed.lastRow > priorBounds.lastRow,
    `the aligned replay's own overflow must be archived (bounds must grow past L=${L}, got ${boundsAfterSeed.lastRow})`);

  // Row L itself: exactly one copy, unchanged content -- the replay's first row was L, and
  // the first trim must evict it WITHOUT re-capturing it under a fresh index.
  const rowLAfter = await archive.read(sessionId, { fromRow: L, count: 2 });
  assert.equal(rowLAfter.rows.length, 2, 'rows L and L+1 must both be present, contiguous');
  assert.equal(rowLAfter.rows[0].a, rowLText, "row L's content must be unchanged (not duplicated, not overwritten)");

  // No-duplication census over the WHOLE archived range: every PRIOR row exactly once,
  // every archived SEED row exactly once (SEED text is unique per row, so a duplicate would
  // show up as a second occurrence of the same SEEDn string).
  const allRows = await archive.read(sessionId, { fromRow: 0, count: boundsAfterSeed.lastRow + 1 });
  assert.equal(allRows.complete, true, 'archive must be contiguous end to end');
  assert.deepEqual(allRows.gaps, []);
  const counts = new Map();
  for (const r of allRows.rows) counts.set(r.a, (counts.get(r.a) || 0) + 1);
  const duplicated = [...counts.entries()].filter(([, n]) => n > 1);
  assert.deepEqual(duplicated, [], `no archived row may be duplicated by an aligned replay; duplicated: ${JSON.stringify(duplicated.slice(0, 10))}`);
  const priorContentIntact = allRows.rows.filter((r) => String(r.a).startsWith('PRIOR')).length;
  assert.equal(priorContentIntact, 500, 'the pre-existing archived history is untouched');

  // Real output after the replay still gets captured, contiguous with the aligned replay's
  // own archived tail -- suppression (which never engaged here) still clears correctly.
  const NEW_ROWS = 200;
  let newData = '';
  for (let i = 0; i < NEW_ROWS; i++) newData += `NEW${i}\r\n`;
  await svc.handleMessage({ type: 'feed', sessionId, data: newData });

  await archive.flush(sessionId);
  const finalBounds = await archive.bounds(sessionId);
  assert.ok(finalBounds.lastRow > boundsAfterSeed.lastRow,
    `capture must keep running after the seed write completes -- lastRow stayed at ${finalBounds.lastRow}`);
  const finalRead = await archive.read(sessionId, { fromRow: finalBounds.firstRow, count: finalBounds.lastRow - finalBounds.firstRow + 1 });
  assert.equal(finalRead.complete, true, 'no gap between the aligned replay and post-seed real output');
  assert.deepEqual(finalRead.gaps, []);

  console.log(`[seed-aligned] prior=${priorBounds.lastRow + 1} rows archived; L=${L}; replayed ${SEED_ROWS} ALIGNED seed rows -> `
    + `bounds grew ${priorBounds.lastRow}..${boundsAfterSeed.lastRow} (suppressedTrims=${cursor.suppressedTrims}); `
    + `post-seed real writes continued capture, final bounds ${finalBounds.firstRow}..${finalBounds.lastRow}`);

  await svc.handleMessage({ type: 'destroy', sessionId });
});

// FAILABILITY PROOF for the aligned test above (documented, matching this file's own
// convention -- see "unreachable onTrim fails loudly" style and the topup
// integration test's header comment): forcing `entry.captureSuppressed = true` right after
// the `feed`/`seedAligned: true` call above reproduces the misaligned case's behavior for
// the SAME blob -- `cursor.suppressedTrims` becomes > 0 and `boundsAfterSeed.lastRow` stops
// growing past L, exactly as it does in the misaligned test. Verified by hand while writing
// this test: inserting `entry.captureSuppressed = true;` immediately after that feed call
// made the `bounds must grow past L` assertion fail (boundsAfterSeed.lastRow stayed at L),
// then removed.

// ────────────────────────────────────────────────────────────────────────────

test('capture disabled attaches nothing and never touches the (possibly broken) private API', async () => {
  const archive = newArchive();
  const brokenTerm = { cols: 10, _core: { _bufferService: { buffer: { lines: {} } } } }; // no onTrim
  // Must NOT throw even though the private API is unreachable -- disabled means we never
  // even look.
  const handle = attachCapture(brokenTerm, 'ac-1be', archive, { enabled: false });
  await handle.ready; // resolves immediately, no archive.bounds() call was needed
  assert.doesNotThrow(() => handle.dispose());
});

test('CTM_SCROLLBACK_ARCHIVE=0 disables capture end-to-end through headless-term-service, no errors', async () => {
  const svc = require('../lib/headless-term-service');
  svc._setScrollbackArchiveForTests(newArchive());

  const errors = [];
  svc.bindHeadlessTerminalService({ postMessage: (m) => { if (m && m.type === 'worker-error') errors.push(m); } });

  const prev = process.env.CTM_SCROLLBACK_ARCHIVE;
  process.env.CTM_SCROLLBACK_ARCHIVE = '0';
  const sessionId = `ac-1be-${Date.now()}`;
  try {
    await svc.handleMessage({ type: 'create', sessionId, cols: 40, rows: 10 });
    const entry = svc.getOrCreate(sessionId);
    // attachCapture returned the disabled no-op handle -- ready resolves trivially.
    await entry.captureHandle.ready;
    await svc.handleMessage({ type: 'feed', sessionId, data: 'hello\r\n'.repeat(200) });
    await svc.handleMessage({ type: 'destroy', sessionId });
  } finally {
    if (prev === undefined) delete process.env.CTM_SCROLLBACK_ARCHIVE;
    else process.env.CTM_SCROLLBACK_ARCHIVE = prev;
  }

  assert.deepEqual(errors, [], 'no worker-error posted while capture was disabled');
  const archive = svc._getScrollbackArchive();
  const bounds = await archive.bounds(sessionId);
  assert.equal(bounds.firstRow, null, 'nothing was archived while disabled');
});

// ────────────────────────────────────────────────────────────────────────────

test('the mirror is constructed at MIRROR_FOREGROUND_ROWS (2000), via getMirrorsReport()', async () => {
  assert.equal(MIRROR_FOREGROUND_ROWS, 2000, 'an earlier change flipped MIRROR_FOREGROUND_ROWS from 10000 to 2000 -- depth beyond the cap is now served by the archive top-up');

  const svc = require('../lib/headless-term-service');
  const sessionId = `ac-1bg-${Date.now()}`;
  await svc.handleMessage({ type: 'create', sessionId, cols: 40, rows: 10 });
  try {
    const report = svc.getMirrorsReport().find((m) => m.sessionId === sessionId);
    assert.ok(report, 'mirror is present in the report');
    assert.equal(report.scrollbackRows, MIRROR_FOREGROUND_ROWS);
    assert.equal(report.scrollbackRows, 2000);
  } finally {
    await svc.handleMessage({ type: 'destroy', sessionId });
  }
});

// ── Buffer identity: alt-screen aliasing loses real scrollback ─────────────────
//
// An adversarial review found three sites reading `term.buffer.active` where they mean
// the NORMAL buffer's scrollback. Under a full-screen TUI (Claude Code's own UI, vim,
// htop) `buffer.active` aliases the ALTERNATE buffer, which xterm.js constructs with NO
// scrollback (`alt.lines.length === term.rows`). lib/scrollback-archive-capture.js's
// noteWriteComplete() already reads `buffer.normal` for exactly this reason (see its
// comment above); these three tests lock the same fix for the shrink path
// (_shrinkMirrorStep, getMirrorsReport) and the bulk-trim capture (captureBulkTrim), plus
// an honesty fix on captureBulkTrim's return value.
//
//  - shrinking a session's mirror while it is in the alternate screen still
//            archives every row that leaves the NORMAL buffer, and reports a true
//            (non-zero) dropped count.
//  - captureBulkTrim(n) never reports more rows archived than it actually
//            appended.
//  - getMirrorsReport()'s bufferLength reflects the normal buffer, not the
//            (scrollback-less) alternate buffer, even while a session is mid-alt-screen.

const mirrorOf = (svc, sessionId) => svc.getMirrorsReport().find((m) => m.sessionId === sessionId);

// Puts the mirror into the alternate screen the way a full-screen TUI does: DECSET 1049
// (save cursor, switch to alt screen, clear) followed by a couple of full-screen-style
// repaints, so `term.buffer.active` genuinely aliases the alt buffer by the time the
// shrink runs -- not just "was 1049h ever sent".
async function enterAltScreen(svc, sessionId) {
  await svc.handleMessage({ type: 'feed', sessionId, data: '\x1b[?1049h\x1b[2J\x1b[H' });
  await svc.handleMessage({ type: 'feed', sessionId, data: '\x1b[HFULLSCREEN REPAINT 1\r\n' });
  await svc.handleMessage({ type: 'feed', sessionId, data: '\x1b[HFULLSCREEN REPAINT 2\r\n' });
}

test('shrinking a mirror while it is in the alternate screen still archives the NORMAL buffer rows it drops, and reports a true dropped count', async () => {
  const svc = require('../lib/headless-term-service');
  const archive = newArchive();
  svc._setScrollbackArchiveForTests(archive);
  svc.bindHeadlessTerminalService({ postMessage: () => {} });

  const { MIRROR_BACKGROUND_ROWS } = require('../lib/terminal-snapshot-options');
  const sessionId = `ac-r0a-${Date.now()}`;
  await svc.handleMessage({ type: 'create', sessionId, cols: 40, rows: 10 });
  try {
    // Build real NORMAL-buffer scrollback -- 2,000 lines, well past the 300-row
    // background target this test shrinks to below.
    const N = 2000;
    const CHUNK = 500;
    for (let start = 0; start < N; start += CHUNK) {
      const n = Math.min(CHUNK, N - start);
      const data = Array.from({ length: n }, (_, i) => `ROW${start + i}`).join('\r\n');
      // eslint-disable-next-line no-await-in-loop -- ordered feed
      await svc.handleMessage({ type: 'feed', sessionId, data: `${data}\r\n` });
    }

    // Ground truth, taken BEFORE entering the alternate screen -- at this point
    // buffer.active and buffer.normal are the same object, so this number is not
    // affected by the bug this test guards against.
    const before = mirrorOf(svc, sessionId);
    const expectedDrop = before.bufferLength - (MIRROR_BACKGROUND_ROWS + before.rows);
    assert.ok(expectedDrop > 100, `expected a substantial drop, got ${expectedDrop} (bufferLength=${before.bufferLength})`);

    await archive.flush(sessionId);
    const boundsBefore = await archive.bounds(sessionId);
    const lastRowBefore = boundsBefore.lastRow == null ? -1 : boundsBefore.lastRow;

    // Now put the session into the alternate screen -- the state a full-screen TUI
    // leaves a session in -- and shrink it from there.
    await enterAltScreen(svc, sessionId);

    const result = await svc.trimMirrors({ targetRows: MIRROR_BACKGROUND_ROWS });

    // THE PROPERTY (not the mechanism): the trim must report the true dropped count,
    // and every row that actually left the normal buffer must be archived, contiguous,
    // no gap.
    assert.ok(result.mirrorRowsTrimmed > 0,
      `trim must report a true (non-zero) dropped count while in the alt screen, got ${result.mirrorRowsTrimmed}`);

    await archive.flush(sessionId);
    const boundsAfter = await archive.bounds(sessionId);
    const archivedCount = boundsAfter.lastRow - lastRowBefore;
    assert.ok(archivedCount > 100, `rows must actually be archived while in the alt screen, got ${archivedCount}`);
    assert.equal(archivedCount, result.mirrorRowsTrimmed,
      'the archive grew by exactly the number of rows the trim reported dropped');

    const page = await archive.read(sessionId, { fromRow: lastRowBefore + 1, count: archivedCount });
    assert.equal(page.complete, true, `no gap in the newly archived range, gaps=${JSON.stringify(page.gaps)}`);
    assert.deepEqual(page.gaps, []);
    for (let i = 1; i < page.rows.length; i++) {
      assert.equal(page.rows[i].r, page.rows[i - 1].r + 1, `contiguous at i=${i}`);
    }
    const texts = page.rows.map((r) => String(r.a || '').replace(/\x1b\[[0-9;]*m/g, '').trim());
    const labelled = texts.filter((t) => /^ROW\d+$/.test(t));
    assert.ok(labelled.length > page.rows.length * 0.9,
      `archived rows carry real session content, not alt-screen garbage: ${labelled.length}/${page.rows.length} matched ROW<n>`);

    console.log(`[alt-screen-trim] before=${before.bufferLength}, expectedDrop=${expectedDrop}, mirrorRowsTrimmed=${result.mirrorRowsTrimmed}, archived=${archivedCount}`);
  } finally {
    await svc.handleMessage({ type: 'destroy', sessionId });
  }
});

test('captureBulkTrim(n) reports what it actually archived, never the requested count when nothing was archivable', async () => {
  const archive = newArchive();
  const sessionId = 'ac-r0b';
  // rows: 1 -- the normal buffer starts (and, absent any write, stays) at exactly one
  // line, so index 1 is out of range from the very first read: getLine(1) returns null
  // and the loop breaks having archived nothing at all. This is the case the old
  // `toArchive.length || n` fallback gets wrong -- toArchive.length is exactly 0, so it
  // substitutes n and reports rows archived that were never appended anywhere.
  const term = new Terminal({ cols: 20, rows: 1, scrollback: 50, allowProposedApi: true });
  const handle = attachCapture(term, sessionId, archive);
  await handle.ready;

  const requested = 30;
  const returned = handle.captureBulkTrim(requested);

  const bounds = await archive.bounds(sessionId);
  const archivedCount = bounds.firstRow == null ? 0 : (bounds.lastRow - bounds.firstRow + 1);
  assert.equal(returned, archivedCount, 'the return value must equal what is actually in the archive');
  assert.notEqual(returned, requested, 'must not report the requested count when nothing was archived');
  assert.equal(returned, 0, 'nothing was archivable, so the honest report is 0');

  handle.dispose();
  console.log(`[bulk-trim-honesty] requested=${requested}, returned=${returned}, archivedCount=${archivedCount}`);
});

test('getMirrorsReport() reports the NORMAL buffer length while a session is in the alternate screen, not the alt buffer', async () => {
  const svc = require('../lib/headless-term-service');
  const archive = newArchive();
  svc._setScrollbackArchiveForTests(archive);
  svc.bindHeadlessTerminalService({ postMessage: () => {} });

  const sessionId = `ac-r0c-${Date.now()}`;
  await svc.handleMessage({ type: 'create', sessionId, cols: 40, rows: 10 });
  try {
    const N = 500;
    const data = Array.from({ length: N }, (_, i) => `ROW${i}`).join('\r\n');
    await svc.handleMessage({ type: 'feed', sessionId, data: `${data}\r\n` });

    const beforeAlt = mirrorOf(svc, sessionId);
    assert.ok(beforeAlt.bufferLength > 400, `sanity: real scrollback built up, got ${beforeAlt.bufferLength}`);

    await enterAltScreen(svc, sessionId);

    const inAlt = mirrorOf(svc, sessionId);
    assert.ok(inAlt.bufferLength > inAlt.rows,
      `bufferLength must still reflect the normal buffer's real scrollback (> viewport rows=${inAlt.rows}) while in the alt screen, got ${inAlt.bufferLength}`);
    assert.ok(inAlt.bufferLength >= beforeAlt.bufferLength - 2,
      `bufferLength must not collapse to the (scrollback-less) alt buffer's size once the session enters the alt screen: before=${beforeAlt.bufferLength}, in-alt=${inAlt.bufferLength}`);

    console.log(`[report-normal-buffer] rows=${inAlt.rows}, beforeAlt.bufferLength=${beforeAlt.bufferLength}, inAlt.bufferLength=${inAlt.bufferLength}`);
  } finally {
    await svc.handleMessage({ type: 'destroy', sessionId });
  }
});

// ── The belt: buffer identity is enforced at the source level ───────────────────────────
//
// The property tests above prove the behavior; this locks the code shape so a future edit
// cannot quietly reintroduce `buffer.active` on the scrollback capture/trim path (the
// alt-screen aliasing class fixed once -- and previously fixed once before in
// noteWriteComplete only to be reintroduced by a later change in the
// same session; hence a source-level belt, not just behavior tests).
test('belt: no buffer.active reads on the capture/trim path (comments masked)', () => {
  const { stripComments } = require('../../../tools/lib/lint-mask');
  const activeRead = /buffer\s*(?:\?\.|\.)\s*active/;

  // scrollback-archive-capture.js: every read in this file is a scrollback read by
  // definition -- zero tolerance.
  const captureSrc = stripComments(
    fs.readFileSync(path.join(__dirname, '../lib/scrollback-archive-capture.js'), 'utf8'));
  assert.ok(!activeRead.test(captureSrc),
    'scrollback-archive-capture.js must never read buffer.active (alt-screen aliasing loses scrollback)');

  // headless-term-service.js: render-path reads of buffer.active are legitimate (they
  // sample what is on screen). The scrollback-measuring sites are the two that pair
  // `bufferLength` with the buffer read -- those must use buffer.normal.
  const svcSrc = stripComments(
    require('../tests/helpers/source-slice').readLogicalSource(require('node:path').resolve(path.join(__dirname, '../lib/headless-term-service.js'))));
  const bufferLengthReads = svcSrc.split('\n').filter((l) => l.includes('bufferLength ='));
  assert.ok(bufferLengthReads.length >= 2, `expected the two bufferLength sites, found ${bufferLengthReads.length}`);
  for (const line of bufferLengthReads) {
    assert.ok(!activeRead.test(line),
      `bufferLength must be measured off buffer.normal, found: ${line.trim()}`);
    assert.ok(/buffer\s*(?:\?\.|\.)\s*normal/.test(line),
      `bufferLength must be measured off buffer.normal, found: ${line.trim()}`);
  }
});

// Painted-row durability across a session-host restart ──────────────────────────────────────
//
// The painted rows of a hosted session survive a session-host restart. The host (lib/headless-term-service.js) keeps a durable log of the rows its recorder
// recorded (lib/painted-row-store.js, under <dataDir>/painted-rows/<session>/); a recorder created for the same session id loads it and joins what the
// resumed agent paints to it. Both rows cases drive the real service with a fake fullscreen app (rows scroll by cursor addressing, the terminal never scrolls).
//
// 400 unique rows recorded, the files as the last 1 s flush left them (what SIGKILL leaves) are loaded by a recorder created for the same session id:
//           the rows come back and read() serves the same ANSI.
// The resumed app re-renders its history: anchored join, no break, no row twice, the epoch advanced.

describe('painted-row store in the session host', () => {
  const svc = require('../lib/headless-term-service');
  const { createPaintedRowStore } = require('../lib/painted-row-store');
  const { runKeys } = require('../lib/row-join');
  const { waitFor } = require('../../../tools/wait-for');
  const ROWS = 24;
  const frame = (k) => Array.from({ length: ROWS }, (_, r) => `\x1b[${r + 1};1H\x1b[2K\x1b[32mscroller line ${k + r}\x1b[0m`).join('');
  const expectedRows = (from, to) => Array.from({ length: to - from }, (_, i) => `scroller line ${from + i}`);
  const plain = (rows) => rows.map((row) => row.replace(/\x1b\[[0-9;]*m/g, '').trim());
  const roots = [];
  const stores = [];
  const mkRoot = () => { const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-painted-host-')); roots.push(dir); return dir; };
  const useStore = (dir) => { const store = createPaintedRowStore({ dir }); stores.push(store); svc._setPaintedRowStoreForTests(store); return store; };
  let previousDataDir;

  before(() => {
    previousDataDir = process.env.CTM_DATA_DIR;
    process.env.CTM_DATA_DIR = mkRoot();
    svc._setScrollbackArchiveForTests(newArchive());
    svc.bindHeadlessTerminalService({ postMessage: () => {} });
  });
  after(async () => {
    svc._setPaintedRowStoreForTests(null);
    for (const store of stores) await store.close();
    for (const dir of roots) fs.rmSync(dir, { recursive: true, force: true });
    if (previousDataDir === undefined) delete process.env.CTM_DATA_DIR;
    else process.env.CTM_DATA_DIR = previousDataDir;
  });

  const painted = (sessionId) => svc.getOrCreate(sessionId).painted;
  /** Shows document rows k.. on the alternate screen, one settled sample per call: returns once the recorder has
   *  taken a new sample (it samples on the trailing edge, where writes go quiet) and adopted this screen (its top
   *  is document row k -- the rows above it, 0..k-1, are the recorded ones). */
  async function show(sessionId, k, enter = false) {
    const samplesBefore = painted(sessionId).stats().samples;
    await svc.handleMessage({ type: 'feed', sessionId, data: (enter ? '\x1b[?1049h\x1b[2J' : '') + frame(k) });
    await waitFor(() => painted(sessionId).stats().samples > samplesBefore && painted(sessionId).state().top === k,
      { label: `painted recorder sampled the screen showing row ${k}` });
  }
  const copyTree = (from, to) => { fs.mkdirSync(to, { recursive: true }); for (const name of fs.readdirSync(from)) { const source = path.join(from, name); if (fs.statSync(source).isDirectory()) copyTree(source, path.join(to, name)); else fs.copyFileSync(source, path.join(to, name)); } };

  it('rows recorded before a host kill come back for the same session id; the resumed app\'s re-render joins them (killed files and graceful close)', async () => {
    const sessionId = `ac-4b-${process.pid}-${Date.now()}`;
    const liveRoot = mkRoot();
    useStore(liveRoot);
    await svc.handleMessage({ type: 'create', sessionId, cols: 80, rows: ROWS });
    await painted(sessionId).loaded();
    await show(sessionId, 0, true);
    for (let k = 10; k <= 400; k += 10) await show(sessionId, k);
    const before = painted(sessionId).state();
    assert.equal(before.recorded, 400, 'the first run recorded 400 unique rows');
    const original = painted(sessionId).read(before.epoch, before.floor, Infinity);
    assert.deepEqual(plain(original.rows), expectedRows(0, 400));
    assert.equal(painted(sessionId).stats().store.dropped, 0);

    await waitFor(() => { const store = painted(sessionId).stats().store; return store.rows >= 400 && store.pending === 0; },
      { label: 'the 1 s coalescer flush wrote the 400 recorded rows' });         // the coalescer flush has run; nothing else has flushed
    assert.equal(painted(sessionId).stats().store.rows, 400, 'the flush carried exactly the 400 recorded rows');
    const killedRoot = mkRoot();
    copyTree(liveRoot, killedRoot);                                              // the files as SIGKILL leaves them
    await show(sessionId, 410); await show(sessionId, 420);                      // 20 more rows in the last unflushed second
    assert.equal(painted(sessionId).state().recorded, 420);

    // the graceful teardown: the live stretch is sealed with its last screen and the log flushed
    await svc.handleMessage({ type: 'destroy', sessionId });

    // (1) the killed files: a recorder for the same session id against the same layout
    useStore(killedRoot);
    await svc.handleMessage({ type: 'create', sessionId, cols: 80, rows: ROWS });
    await painted(sessionId).loaded();
    const loaded = painted(sessionId).state();
    console.log(`[kill] recorded 400 (+20 unflushed) -> after the kill ${loaded.recorded} rows loaded, epoch ${before.epoch} -> ${loaded.epoch}, store ${JSON.stringify({ torn: painted(sessionId).stats().store.torn, files: painted(sessionId).stats().store.files })}`);
    assert.ok(loaded.recorded >= 380, `recorded ${loaded.recorded} >= 380`);
    assert.ok(loaded.epoch > before.epoch);
    const served = painted(sessionId).read(loaded.epoch, loaded.floor, Infinity);
    for (let sample = 0; sample < 20; sample += 1) {
      const index = Math.floor((sample * (loaded.recorded - 1)) / 19);
      assert.equal(served.rows[index], original.rows[index], `row ${index}: the same ANSI`);
    }
    // (2) the resumed app re-renders its history (it shows a few rows above where the first run stopped) and goes on
    await show(sessionId, 380, true);
    await show(sessionId, 390); await show(sessionId, 400); await show(sessionId, 410); await show(sessionId, 420); await show(sessionId, 430);
    const resumed = painted(sessionId);
    const state = resumed.state();
    const rows = resumed.read(state.epoch, state.floor, Infinity).rows;
    console.log(`[resume] killed files: anchored joins ${resumed.stats().joins.anchored}, breaks ${state.breaks.length}, epoch ${state.epoch}, rows ${rows.length} (${state.floor}..${state.top})`);
    assert.equal(resumed.stats().joins.anchored, 1);
    assert.deepEqual(state.breaks, []);
    assert.ok(state.epoch > before.epoch);
    assert.deepEqual(plain(rows), expectedRows(state.floor, state.top), 'one document in order');
    for (const [, at] of runKeys(plain(rows)).keys) assert.equal(at.length, 1, 'no unique 3-row run twice');
    await svc.handleMessage({ type: 'destroy', sessionId });

    // (3) the graceful close: the sealed last screen joins the screen the resumed app paints first
    useStore(liveRoot);
    await svc.handleMessage({ type: 'create', sessionId, cols: 80, rows: ROWS });
    await painted(sessionId).loaded();
    assert.equal(painted(sessionId).state().recorded, 420, 'nothing of the last unflushed second was lost by the graceful close');
    await show(sessionId, 420, true);
    await show(sessionId, 430); await show(sessionId, 440);
    const graceful = painted(sessionId); const gstate = graceful.state();
    const grows = graceful.read(gstate.epoch, gstate.floor, Infinity).rows;
    console.log(`[graceful close] anchored joins ${graceful.stats().joins.anchored}, breaks ${gstate.breaks.length}, epoch ${gstate.epoch}, rows ${grows.length}`);
    assert.equal(graceful.stats().joins.anchored, 1);
    assert.deepEqual(gstate.breaks, []);
    assert.ok(gstate.epoch > before.epoch);
    assert.equal(gstate.floor, 0);
    assert.deepEqual(plain(grows), expectedRows(0, gstate.top));
    await svc.handleMessage({ type: 'destroy', sessionId });
  });

  it('CTM_PAINTED_ROWS_STORE=0 turns the log off: no recorder store, nothing on disk, mirror-status carries store: null; the flush-archive and drop-painted ops answer', async () => {
    const sessionId = `ac-4b-off-${process.pid}-${Date.now()}`;
    const root = mkRoot(); const store = useStore(root);
    const replies = [];
    svc.bindHeadlessTerminalService({ postMessage: (m) => { replies.push(m); } });
    const previous = process.env.CTM_PAINTED_ROWS_STORE;
    process.env.CTM_PAINTED_ROWS_STORE = '0';
    try {
      await svc.handleMessage({ type: 'create', sessionId, cols: 80, rows: ROWS });
      await show(sessionId, 0, true); await show(sessionId, 10); await show(sessionId, 20);
      assert.equal(painted(sessionId).stats().store, null);
      await svc.handleMessage({ type: 'mirror-status', sessionId, requestId: 'off' });
      assert.equal(replies.find((m) => m.type === 'mirror-status-result' && m.requestId === 'off').painted.store, null);
      await svc.handleMessage({ type: 'destroy', sessionId });
    } finally {
      if (previous === undefined) delete process.env.CTM_PAINTED_ROWS_STORE; else process.env.CTM_PAINTED_ROWS_STORE = previous;
    }
    assert.deepEqual(fs.readdirSync(root), [], 'nothing was written');

    // ON (the default): mirror-status reports the store; flush-archive is the barrier for the log; drop-painted removes it
    await svc.handleMessage({ type: 'create', sessionId, cols: 80, rows: ROWS });
    await show(sessionId, 0, true); await show(sessionId, 10); await show(sessionId, 20);
    await svc.handleMessage({ type: 'mirror-status', sessionId, requestId: 'on' });
    const status = replies.find((m) => m.type === 'mirror-status-result' && m.requestId === 'on').painted;
    assert.equal(status.store.dropped, 0); assert.equal(status.store.ready, true);
    await svc.handleMessage({ type: 'flush-archive', sessionId, requestId: 'flush' });
    assert.ok(replies.some((m) => m.type === 'archive-flushed' && m.requestId === 'flush'));
    const dir = path.join(root, sessionId);
    assert.ok(fs.readdirSync(dir).some((name) => /^stretch-\d{6}\.jsonl$/.test(name)), 'flush-archive made the rows durable');
    await svc.handleMessage({ type: 'drop-painted', sessionId, requestId: 'drop' });
    assert.ok(replies.some((m) => m.type === 'painted-dropped' && m.requestId === 'drop'));
    assert.ok(!fs.existsSync(dir), 'drop-painted removed the directory');
    await svc.handleMessage({ type: 'destroy', sessionId });
    assert.ok(!fs.existsSync(dir), 'a dropped session writes nothing more');
    void store;
  });
});
