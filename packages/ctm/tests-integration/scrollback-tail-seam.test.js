'use strict';

// After flush-tail advances the archive cursor to the viewport top
// (normal-buffer rows [1, baseY]), a snapshot serialized right afterward must describe an ALIGNED
// seam -- server.js's real restore-time check (lib/hydration-alignment.js's
// decideAlignment(), fed server.js's `_snapshotSessionScrollbackToFile`-computed
// `archiveSeamRow = resp.archiveNextAbsRow - 1`) must agree that the snapshot's row 0 IS
// the archive's newest row, not stitch a seam-moved refusal on top of a flush this WP just
// performed.
//
// Also locks the pre-existing refusal paths (suppressedTrims>0, recentScrollbackClear)
// so flush-tail's own honesty (never a partial guess -- see scrollback-tail-flush.test.js)
// composes correctly with the existing 'serialize' op's archiveNextAbsRow suppression.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { createScrollbackArchive } = require('../lib/scrollback-archive-store');
const { decideAlignment, scrollDataRows, stripAnsi } = require('../lib/hydration-alignment');

let tmpRoot;
test.before(() => {
  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-tail-seam-test-'));
});
test.after(() => {
  try { fs.rmSync(tmpRoot, { recursive: true, force: true }); } catch { /* best-effort */ }
});

let dirCounter = 0;
function newArchive(extra = {}) {
  dirCounter += 1;
  const dir = path.join(tmpRoot, `archive-${dirCounter}`);
  fs.mkdirSync(dir, { recursive: true });
  return createScrollbackArchive({ dir, flushMs: 0, ...extra });
}

async function serializeReq(svc, sessionId, messages) {
  messages.length = 0;
  const requestId = `seam-serialize-${sessionId}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
  await svc.handleMessage({ type: 'serialize', sessionId, requestId, scrollback: 0 });
  return messages.find((m) => m.type === 'serialized' && m.requestId === requestId);
}

async function flushTailReq(svc, sessionId, messages) {
  messages.length = 0;
  const requestId = `seam-flush-tail-${sessionId}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
  await svc.handleMessage({ type: 'flush-tail', sessionId, requestId });
  return messages.find((m) => m.type === 'flush-tail-result' && m.requestId === requestId);
}

test('after flush-tail, a serialize\'s archiveSeamRow decides ALIGNED against the flushed archive tail', async () => {
  const svc = require('../lib/headless-term-service');
  const archive = newArchive();
  svc._setScrollbackArchiveForTests(archive);
  const messages = [];
  svc.bindHeadlessTerminalService({ postMessage: (m) => messages.push(m) });

  const sessionId = `ac-4b-${Date.now()}`;
  await svc.handleMessage({ type: 'create', sessionId, cols: 80, rows: 24 });
  const entry = svc.getOrCreate(sessionId);
  await entry.captureHandle.ready;

  const N = 3000;
  const CHUNK = 500;
  for (let start = 0; start < N; start += CHUNK) {
    const end = Math.min(N, start + CHUNK);
    let data = '';
    for (let i = start; i < end; i++) data += `R${i}\r\n`;
    // eslint-disable-next-line no-await-in-loop -- ordered feed
    await svc.handleMessage({ type: 'feed', sessionId, data });
  }

  const flushResult = await flushTailReq(svc, sessionId, messages);
  assert.equal(flushResult.refused, null, `flush-tail must succeed here: ${flushResult.refused}`);
  await archive.flush(sessionId);

  const serialized = await serializeReq(svc, sessionId, messages);
  assert.ok(serialized, 'serialize must reply');
  assert.notEqual(serialized.archiveNextAbsRow, null, 'archiveNextAbsRow must be reported after a successful flush-tail');

  // Mirrors server.js's _snapshotSessionScrollbackToFile derivation exactly.
  const archiveSeamRow = Number.isFinite(serialized.archiveNextAbsRow) ? serialized.archiveNextAbsRow - 1 : null;
  assert.notEqual(archiveSeamRow, null);

  const bounds = await archive.bounds(sessionId);
  assert.equal(archiveSeamRow, bounds.lastRow,
    'archiveSeamRow (derived from the post-flush-tail archiveNextAbsRow) must equal the archive\'s actual lastRow');

  const seamRowRead = await archive.read(sessionId, { fromRow: bounds.lastRow, count: 1 });
  assert.equal(seamRowRead.rows.length, 1);
  const archiveRows = [seamRowRead.rows[0]];

  // GENUINE identity, not just index agreement: flush-tail stops at the viewport top,
  // so the viewport-only (scrollback:0) snapshot's first row IS the archive's newest
  // row -- feed decideAlignment the real serialized rows and require it to pass the
  // belt-and-braces TEXT verify too (a blank scrollRows[0] would sidestep it and hide a
  // flush that overshot the seam).
  const scrollRows = scrollDataRows(serialized.data, 20);
  const row0Text = stripAnsi(scrollRows[0] || '').trim();
  assert.notEqual(row0Text, '', 'test precondition: the snapshot\'s row 0 must be non-blank so the text verify actually runs');
  assert.equal(row0Text, stripAnsi(archiveRows[0].a).trim(),
    'the viewport-only snapshot\'s row 0 text must BE the archive\'s newest row (1-row overlap seam)');

  const verdict = decideAlignment({
    recordedSeamRow: archiveSeamRow,
    archiveLastRow: bounds.lastRow,
    scrollRows,
    archiveRows,
  });
  assert.equal(verdict.aligned, true, `expected ALIGNED, got: ${JSON.stringify(verdict)}`);
  assert.equal(verdict.reason, 'seam-row-match');

  console.log(`archiveSeamRow=${archiveSeamRow}, bounds.lastRow=${bounds.lastRow}, verdict=${JSON.stringify(verdict)}`);

  await svc.handleMessage({ type: 'destroy', sessionId });
});

test('renegotiated: a stale recorded seam is only trusted when the text AT the seam verifies -- forward drift accepts on proof, mismatch and backward drift still refuse', () => {
  // Renegotiation: the original
  // pin here was "recordedSeamRow !== archiveLastRow refuses, always". The revised
  // contract: forward drift (recordedSeamRow < L) is a TRUE claim about row identity when
  // the archive merely grew past it, so it accepts -- but ONLY after text-verifying the
  // snapshot's row 0 against the archive row AT recordedSeamRow (the probe now fetches
  // archiveRows starting at the seam, not at L). The original intent -- "flush-tail
  // existing now is not license to trust an out-of-date record blindly" -- survives as
  // the text-verify + the backward-drift refusal below.
  const accepted = decideAlignment({
    recordedSeamRow: 100, archiveLastRow: 250,
    scrollRows: ['x'], archiveRows: [{ r: 100, a: 'x' }],
  });
  assert.equal(accepted.aligned, true);
  assert.equal(accepted.mode, 'forward-drift');
  const mismatch = decideAlignment({
    recordedSeamRow: 100, archiveLastRow: 250,
    scrollRows: ['x'], archiveRows: [{ r: 100, a: 'DIFFERENT' }],
  });
  assert.equal(mismatch.aligned, false);
  assert.equal(mismatch.reason, 'seam-text-mismatch');
  const backward = decideAlignment({
    recordedSeamRow: 400, archiveLastRow: 250,
    scrollRows: ['x'], archiveRows: [],
  });
  assert.equal(backward.aligned, false);
  assert.equal(backward.reason, 'seam-moved-backward');
});

test('flush-tail itself refuses (does not archive anything) when suppressedTrims > 0, so a downstream seam probe never sees a false archiveNextAbsRow', async () => {
  const svc = require('../lib/headless-term-service');
  const archive = newArchive();
  svc._setScrollbackArchiveForTests(archive);
  const messages = [];
  svc.bindHeadlessTerminalService({ postMessage: (m) => messages.push(m) });

  const sessionId = `ac-4e-suppressed-${Date.now()}`;
  const priorRows = [];
  for (let i = 0; i < 500; i++) priorRows.push({ r: i, t: Date.now(), c: 80, a: `PRIOR${i}` });
  archive.append(sessionId, priorRows);
  await archive.flush(sessionId);

  await svc.handleMessage({ type: 'create', sessionId, cols: 80, rows: 24 });
  const entry = svc.getOrCreate(sessionId);
  await entry.captureHandle.ready;

  const SEED_ROWS = 10_500;
  let seedData = '';
  for (let i = 0; i < SEED_ROWS; i++) seedData += `SEED${i}\r\n`;
  await svc.handleMessage({ type: 'feed', sessionId, data: seedData, seed: true }); // misaligned -> suppresses

  const cursor = entry.captureHandle.getArchiveCursor();
  assert.ok(cursor.suppressedTrims > 0, 'sanity: misaligned seeded replay suppresses trims');

  const flushResult = await flushTailReq(svc, sessionId, messages);
  assert.equal(flushResult.flushed, 0);
  assert.equal(flushResult.refused, 'suppressed-trims');

  const serialized = await serializeReq(svc, sessionId, messages);
  assert.equal(serialized.archiveNextAbsRow, null, 'a suppressed-trims session must still report archiveNextAbsRow: null after a refused flush-tail');

  await svc.handleMessage({ type: 'destroy', sessionId });
});

test('flush-tail refuses during a recent scrollback clear, matching the existing recentScrollbackClear suppression on serialize', async () => {
  const svc = require('../lib/headless-term-service');
  const archive = newArchive();
  svc._setScrollbackArchiveForTests(archive);
  const messages = [];
  svc.bindHeadlessTerminalService({ postMessage: (m) => messages.push(m) });

  const sessionId = `ac-4e-clear-${Date.now()}`;
  await svc.handleMessage({ type: 'create', sessionId, cols: 80, rows: 24 });
  const entry = svc.getOrCreate(sessionId);
  await entry.captureHandle.ready;
  await svc.handleMessage({ type: 'feed', sessionId, data: 'hello\r\n'.repeat(50) });

  const liveEntry = svc.getOrCreate(sessionId);
  liveEntry._recentScrollbackClearAt = Date.now();

  const flushResult = await flushTailReq(svc, sessionId, messages);
  assert.equal(flushResult.flushed, 0);
  assert.equal(flushResult.refused, 'recent-scrollback-clear');

  await svc.handleMessage({ type: 'destroy', sessionId });
});

test('flush-tail refuses when capture is not attached (CTM_SCROLLBACK_ARCHIVE=0)', async () => {
  const svc = require('../lib/headless-term-service');
  const archive = newArchive();
  svc._setScrollbackArchiveForTests(archive);
  const messages = [];
  svc.bindHeadlessTerminalService({ postMessage: (m) => messages.push(m) });

  const prev = process.env.CTM_SCROLLBACK_ARCHIVE;
  process.env.CTM_SCROLLBACK_ARCHIVE = '0';
  const sessionId = `ac-4e-off-${Date.now()}`;
  try {
    await svc.handleMessage({ type: 'create', sessionId, cols: 40, rows: 10 });
    const flushResult = await flushTailReq(svc, sessionId, messages);
    assert.equal(flushResult.flushed, 0);
    assert.equal(flushResult.refused, 'capture-not-attached');
    await svc.handleMessage({ type: 'destroy', sessionId });
  } finally {
    if (prev === undefined) delete process.env.CTM_SCROLLBACK_ARCHIVE;
    else process.env.CTM_SCROLLBACK_ARCHIVE = prev;
  }
});
