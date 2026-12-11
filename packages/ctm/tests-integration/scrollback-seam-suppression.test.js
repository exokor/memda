'use strict';

// The deliberate
// background mirror shrink (lib/headless-term-service.js's `_shrinkMirrorStep`) archives
// the doomed rows FIRST via `captureBulkTrim()`, then suppresses capture across the
// `term.options.scrollback = next` assignment that actually evicts them. Before this WP,
// that benign trim counted into the SAME `suppressedTrims` latch as a genuinely lossy
// restore-overflow suppression -- and because the latch is never reset, the very first
// background shrink of a session's life permanently nulled `archiveNextAbsRow`
// (lib/headless-term-service.js's 'serialize' op) for the rest of that session. On the
// live primary this produced 63/65 on-disk snapshots with `archiveSeamRow: null`.
//
// Build a mirror, run one deliberate background shrink, then serialize -- the
// snapshot must carry a non-null archiveSeamRow. FAILS ON BASE (the shrink latches the
// null forever). Companion unit: lossySuppressedTrims increments only on the genuinely
// lossy restore-overflow path.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { createScrollbackArchive } = require('../lib/scrollback-archive-store');
const { MIRROR_BACKGROUND_ROWS } = require('../lib/terminal-snapshot-options');

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-seam-suppression-'));
test.after(() => {
  try { fs.rmSync(tmpRoot, { recursive: true, force: true }); } catch { /* best-effort */ }
});

let dirCounter = 0;
function newArchive() {
  dirCounter += 1;
  const dir = path.join(tmpRoot, `archive-${dirCounter}`);
  fs.mkdirSync(dir, { recursive: true });
  return createScrollbackArchive({ dir, flushMs: 0 });
}

// Same server.js primary-serialize-site derivation the seam assertion below mirrors
// (server.js's `_snapshotSessionScrollbackToFile`, `archiveSeamRow: Number.isFinite(...)
// ? resp.archiveNextAbsRow - 1 : null`) -- reproduced here rather than imported because
// it is a two-line expression inline in a much larger function, not an exported helper.
function deriveArchiveSeamRow(archiveNextAbsRow) {
  return Number.isFinite(archiveNextAbsRow) ? archiveNextAbsRow - 1 : null;
}

async function feedRows(svc, sessionId, count, label) {
  const chunk = 500;
  for (let start = 0; start < count; start += chunk) {
    const n = Math.min(chunk, count - start);
    const data = Array.from({ length: n }, (_, i) => `${label}${start + i}`).join('\r\n');
    // eslint-disable-next-line no-await-in-loop -- ordered feed
    await svc.handleMessage({ type: 'feed', sessionId, data: `${data}\r\n` });
  }
}

test('seam survives a deliberate background shrink -- lossySuppressedTrims stays 0, benignSuppressedTrims > 0, serialize derives a finite archiveSeamRow', async () => {
  const svc = require('../lib/headless-term-service');
  const archive = newArchive();
  svc._setScrollbackArchiveForTests(archive);
  const messages = [];
  svc.bindHeadlessTerminalService({ postMessage: (m) => messages.push(m) });

  const sessionId = `g1-seam-${Date.now()}`;
  await svc.handleMessage({ type: 'create', sessionId, cols: 40, rows: 10 });
  try {
    const entry = svc.getOrCreate(sessionId);
    await entry.captureHandle.ready;

    // Build real NORMAL-buffer scrollback well past MIRROR_BACKGROUND_ROWS, the target
    // this test shrinks to below -- same shape as headless-term-archive-capture.test.js's
    // sibling case, which proves the shrink itself archives what it drops.
    await feedRows(svc, sessionId, MIRROR_BACKGROUND_ROWS + 1500, 'ROW');
    await archive.flush(sessionId);

    const cursorBeforeShrink = entry.captureHandle.getArchiveCursor();
    assert.equal(cursorBeforeShrink.lossySuppressedTrims, 0, 'sanity: nothing lossy has happened yet');
    assert.equal(cursorBeforeShrink.benignSuppressedTrims, 0, 'sanity: no shrink has run yet');

    // ONE deliberate background shrink sweep -- trimMirrors() is the real pressure-relief
    // entry point production calls; it steps _shrinkMirrorStep in MIRROR_TRIM_STEP_ROWS
    // chunks under the hood (see that function), yielding between steps, until the
    // session reaches targetRows or the sweep's row budget runs out.
    const result = await svc.trimMirrors({ targetRows: MIRROR_BACKGROUND_ROWS });
    assert.ok(result.mirrorRowsTrimmed > 100, `expected a substantial drop, got ${JSON.stringify(result)}`);

    await archive.flush(sessionId);
    const cursorAfterShrink = entry.captureHandle.getArchiveCursor();

    // THE FIX: the shrink's own trim(s) must count as benign, never lossy.
    assert.equal(cursorAfterShrink.lossySuppressedTrims, 0,
      `a deliberate background shrink must never count as lossy suppression, got ${cursorAfterShrink.lossySuppressedTrims}`);
    assert.ok(cursorAfterShrink.benignSuppressedTrims > 0,
      `the shrink's own suppressed trim must be counted as benign, got ${cursorAfterShrink.benignSuppressedTrims}`);
    // Back-compat: suppressedTrims stays the sum, so old readers still see something
    // nonzero (never a silent behavior regression for anyone still reading the old field).
    assert.equal(cursorAfterShrink.suppressedTrims,
      cursorAfterShrink.lossySuppressedTrims + cursorAfterShrink.benignSuppressedTrims,
      'suppressedTrims must stay the additive sum of lossy + benign');

    // After the shrink, a real serialize's archiveNextAbsRow -- and the seam
    // derived from it exactly as server.js's primary snapshot site does -- must be
    // finite, not null. This is the ratio this test exists for: on base, this assertion is
    // what fails (the failing-first run is the proof).
    messages.length = 0;
    await svc.handleMessage({ type: 'serialize', sessionId, requestId: 'ser-g1', scrollback: 500 });
    const resp = messages.find((m) => m.type === 'serialized' && m.requestId === 'ser-g1');
    assert.ok(resp, 'serialize must reply');
    assert.equal(typeof resp.archiveNextAbsRow, 'number',
      `archiveNextAbsRow must be a finite number after one benign shrink, got ${resp.archiveNextAbsRow}`);
    const archiveSeamRow = deriveArchiveSeamRow(resp.archiveNextAbsRow);
    assert.ok(Number.isFinite(archiveSeamRow),
      `the serialize-path seam derivation must yield a finite archiveSeamRow, got ${archiveSeamRow}`);

    console.log(`dropped=${result.mirrorRowsTrimmed} lossy=${cursorAfterShrink.lossySuppressedTrims} `
      + `benign=${cursorAfterShrink.benignSuppressedTrims} archiveNextAbsRow=${resp.archiveNextAbsRow} `
      + `archiveSeamRow=${archiveSeamRow}`);
  } finally {
    await svc.handleMessage({ type: 'destroy', sessionId });
  }
});

// The restore-overflow suppression path (the genuinely lossy one -- a seeded
// replay that overflows the mirror's cap and drops rows without re-archiving them) must
// still null the seam. The fix must not weaken this real guard while addressing the benign one.
test('lossy path still latches: restore-overflow suppression increments lossySuppressedTrims and still nulls the seam', async () => {
  const svc = require('../lib/headless-term-service');
  const archive = newArchive();
  svc._setScrollbackArchiveForTests(archive);
  const messages = [];
  svc.bindHeadlessTerminalService({ postMessage: (m) => messages.push(m) });

  const sessionId = `lossy-seam-${Date.now()}`;

  // Fabricate a "prior life" archive, same technique as
  // tests/headless-term-archive-capture.test.js's misaligned seed test.
  const priorRows = [];
  for (let i = 0; i < 500; i++) priorRows.push({ r: i, t: Date.now(), c: 80, a: `PRIOR${i}` });
  archive.append(sessionId, priorRows);
  await archive.flush(sessionId);

  await svc.handleMessage({ type: 'create', sessionId, cols: 80, rows: 24 });
  try {
    const entry = svc.getOrCreate(sessionId);
    await entry.captureHandle.ready;

    // A MISALIGNED seeded replay (no seedAligned:true) that overflows the mirror --
    // enqueueWrite suppresses capture across the whole write (`!seedAligned`), so the
    // overflowed rows are dropped without being re-archived: the genuinely lossy case.
    const SEED_ROWS = 10_500;
    let seedData = '';
    for (let i = 0; i < SEED_ROWS; i++) seedData += `SEED${i}\r\n`;
    await svc.handleMessage({ type: 'feed', sessionId, data: seedData, seed: true });

    const cursor = entry.captureHandle.getArchiveCursor();
    assert.ok(cursor.lossySuppressedTrims > 0,
      `restore-overflow suppression must increment lossySuppressedTrims, got ${cursor.lossySuppressedTrims}`);
    assert.equal(cursor.benignSuppressedTrims, 0,
      `restore-overflow suppression must not be misclassified as benign, got ${cursor.benignSuppressedTrims}`);

    messages.length = 0;
    await svc.handleMessage({ type: 'serialize', sessionId, requestId: 'ser-lossy', scrollback: 500 });
    const resp = messages.find((m) => m.type === 'serialized' && m.requestId === 'ser-lossy');
    assert.ok(resp, 'serialize must reply');
    assert.equal(resp.archiveNextAbsRow, null,
      `a genuinely lossy suppression must still null archiveNextAbsRow, got ${resp.archiveNextAbsRow}`);
    assert.equal(deriveArchiveSeamRow(resp.archiveNextAbsRow), null,
      'the seam derivation must still yield null for the lossy case');

    console.log(`[lossy] lossySuppressedTrims=${cursor.lossySuppressedTrims} archiveNextAbsRow=${resp.archiveNextAbsRow}`);
  } finally {
    await svc.handleMessage({ type: 'destroy', sessionId });
  }
});

// Back-compat: suppressedTrims === lossy + benign, for a mix of both kinds within the
// same attachment's lifetime (a restore-overflow followed by a later background shrink).
test('back-compat: suppressedTrims equals lossySuppressedTrims + benignSuppressedTrims when both kinds occur', async () => {
  const svc = require('../lib/headless-term-service');
  const archive = newArchive();
  svc._setScrollbackArchiveForTests(archive);
  svc.bindHeadlessTerminalService({ postMessage: () => {} });

  const priorRows = [];
  const sessionId = `mixed-seam-${Date.now()}`;
  for (let i = 0; i < 500; i++) priorRows.push({ r: i, t: Date.now(), c: 80, a: `PRIOR${i}` });
  archive.append(sessionId, priorRows);
  await archive.flush(sessionId);

  await svc.handleMessage({ type: 'create', sessionId, cols: 80, rows: 24 });
  try {
    const entry = svc.getOrCreate(sessionId);
    await entry.captureHandle.ready;

    // Lossy first: misaligned seeded overflow.
    const SEED_ROWS = 10_500;
    let seedData = '';
    for (let i = 0; i < SEED_ROWS; i++) seedData += `SEED${i}\r\n`;
    await svc.handleMessage({ type: 'feed', sessionId, data: seedData, seed: true });

    let cursor = entry.captureHandle.getArchiveCursor();
    assert.ok(cursor.lossySuppressedTrims > 0, 'sanity: lossy suppression happened');
    assert.equal(cursor.benignSuppressedTrims, 0, 'sanity: no shrink yet');

    // Then benign: a deliberate background shrink sweep of the same, now-refilled mirror.
    await feedRows(svc, sessionId, MIRROR_BACKGROUND_ROWS + 1500, 'ROW');
    await archive.flush(sessionId);
    const shrinkResult = await svc.trimMirrors({ targetRows: MIRROR_BACKGROUND_ROWS });
    assert.ok(shrinkResult.mirrorRowsTrimmed > 100, `expected a substantial drop, got ${JSON.stringify(shrinkResult)}`);

    cursor = entry.captureHandle.getArchiveCursor();
    assert.ok(cursor.lossySuppressedTrims > 0, 'lossy count from the earlier overflow must persist');
    assert.ok(cursor.benignSuppressedTrims > 0, 'benign count from the shrink must now be nonzero');
    assert.equal(cursor.suppressedTrims, cursor.lossySuppressedTrims + cursor.benignSuppressedTrims,
      'suppressedTrims must equal the sum of both counters even with a mix of both kinds');

    console.log(`[mixed] lossy=${cursor.lossySuppressedTrims} benign=${cursor.benignSuppressedTrims} sum=${cursor.suppressedTrims}`);
  } finally {
    await svc.handleMessage({ type: 'destroy', sessionId });
  }
});

// Reviewer guard for the rebase contract: setForwardDriftSeamRow must
// REPORT refusal (false) once any row has been captured under the bounds()-derived base,
// stay true for repeat calls after a successful force, and the 'feed' handler must honor
// a refusal by downgrading the replay to the suppressed path -- an unsuppressed replay on
// an un-rebased base would re-archive replayed history under brand-new too-high indices.
test('rebase contract: refused rebase reports false and the aligned feed downgrades to suppressed', async () => {
  const { attachCapture } = require('../lib/scrollback-archive-capture');
  const { Terminal } = require('@xterm/headless');
  const archive = newArchive();

  // Case 1: force before any capture -> true, and repeat calls stay true.
  const t1 = new Terminal({ cols: 80, rows: 5, scrollback: 10, allowProposedApi: true });
  const h1 = attachCapture(t1, 'rebase-ok', archive, { enabled: true, isSuppressed: () => false });
  await h1.ready;
  assert.equal(h1.setForwardDriftSeamRow(100), true, 'pre-capture force succeeds');
  assert.equal(h1.setForwardDriftSeamRow(100), true, 'repeat call after force stays true');
  h1.dispose(); t1.dispose();

  // Case 2: rows already captured under the bounds()-derived base -> false, base unchanged.
  const t2 = new Terminal({ cols: 80, rows: 5, scrollback: 10, allowProposedApi: true });
  const h2 = attachCapture(t2, 'rebase-refused', archive, { enabled: true, isSuppressed: () => false });
  await h2.ready;
  await new Promise((resolve) => {
    t2.write(Array.from({ length: 60 }, (_, i) => `live${i}`).join('\r\n') + '\r\n', resolve);
  });
  await new Promise((r) => setTimeout(r, 20));
  const before = h2.getArchiveCursor();
  assert.ok(before.nextAbsRow > 0, 'sanity: rows were captured');
  assert.equal(h2.setForwardDriftSeamRow(5), false, 'post-capture force is refused');
  const after = h2.getArchiveCursor();
  assert.equal(after.nextAbsRow, before.nextAbsRow, 'refusal leaves the base untouched');
  h2.dispose(); t2.dispose();

  // Case 3: handler downgrade -- a seedAligned feed whose rebase is refused must run
  // SUPPRESSED (lossySuppressedTrims latches; the seam nulls) instead of unsuppressed.
  const svc = require('../lib/headless-term-service');
  const archive3 = newArchive();
  svc._setScrollbackArchiveForTests(archive3);
  const messages = [];
  svc.bindHeadlessTerminalService({ postMessage: (m) => messages.push(m) });
  const sessionId = `rebase-downgrade-${Date.now()}`;
  await svc.handleMessage({ type: 'create', sessionId, cols: 40, rows: 10 });
  try {
    const entry = svc.getOrCreate(sessionId);
    await entry.captureHandle.ready;
    // Real live output first, enough to trim (mirror overflows), so localCounter !== 0
    // and the forward-drift rebase can no longer take effect.
    await feedRows(svc, sessionId, MIRROR_BACKGROUND_ROWS + 2200, 'pre');
    await archive3.flush(sessionId);
    assert.ok(entry.captureHandle.getArchiveCursor().nextAbsRow > 0, 'sanity: live rows captured');
    // Now an "aligned" replay claiming a forward-drift seam that cannot take effect: the
    // handler must downgrade it to the suppressed path instead of corrupting indices.
    const replay = Array.from({ length: MIRROR_BACKGROUND_ROWS + 2200 }, (_, i) => `replay${i}`).join('\r\n');
    await svc.handleMessage({
      type: 'feed', sessionId, data: `${replay}\r\n`,
      seed: true, seedAligned: true, forwardDriftSeamRow: 3,
    });
    const cursor = entry.captureHandle.getArchiveCursor();
    assert.ok(cursor.lossySuppressedTrims > 0,
      `downgraded replay must run suppressed (lossy latch), got ${JSON.stringify(cursor)}`);
    messages.length = 0;
    await svc.handleMessage({ type: 'serialize', sessionId, requestId: 'ser-rebase', scrollback: 50 });
    const resp = messages.find((m) => m.type === 'serialized' && m.requestId === 'ser-rebase');
    assert.ok(resp, 'serialize must reply');
    assert.equal(resp.archiveNextAbsRow, null,
      'downgraded replay ran suppressed: the lossy latch nulls the seam, never a corrupt rebase');
  } finally {
    await svc.handleMessage({ type: 'destroy', sessionId });
  }
});
