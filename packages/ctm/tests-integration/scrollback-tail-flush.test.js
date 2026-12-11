'use strict';

// Mirror tail flush at mirror death: rows leave the
// live headless mirror into the archive ONLY on xterm eviction (onTrim/captureBulkTrim,
// lib/scrollback-archive-capture.js). The un-evicted SUFFIX -- everything between the
// archive's already-flushed tail and the mirror's own current end -- is never persisted
// anywhere; at server stop the durable snapshot for a rollout-history session is
// serialized at scrollback:0 (viewport-only), so that suffix is exactly what a restart
// loses. flush-tail (lib/scrollback-archive-capture.js's flushTail(), wired as the
// 'flush-tail' op in lib/headless-term-service.js) exists to persist that suffix
// immediately before mirror death.
//
// This file: a real headless-term-service session writes 5,000 rows into a
// MIRROR_FOREGROUND_ROWS(=2000)-capacity mirror -- most rows get evicted (and are already
// captured by the existing onTrim path), but a substantial suffix remains resident in the
// live mirror and, WITHOUT flush-tail, is never archived at all. flush-tail archives that
// resident scrollback THROUGH THE VIEWPORT TOP (normal-buffer rows [1, baseY]) so the
// archive's newest row is exactly the viewport-only death snapshot's row 0 (THE SEAM
// CONTRACT); the viewport itself is recovered from that snapshot, not the archive. This
// test MUST FAIL on the tree before flush-tail existed (the failing-first run is the proof) --
// the archive+snapshot census is missing every row of the resident
// scrollback band between the onTrim prefix and the viewport.
//
// Includes the abuse variant: a write that arrives AFTER flush-tail's latch is set must
// not silently re-enter the archive under fresh/overlapping absolute indices -- the latch
// disables further capture for that attachment (one warning, fail loud), so the archive
// stays exactly as flush-tail left it.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { createScrollbackArchive } = require('../lib/scrollback-archive-store');

let tmpRoot;
test.before(() => {
  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-tail-flush-test-'));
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

// Strip the SGR wrapper serializeRow may add, same convention as
// tests/headless-term-archive-capture.test.js's plainText().
function plainText(ansi) {
  return String(ansi || '').replace(/\x1b\[[0-9;]*m/g, '');
}

// The recoverability census below compares LABELS, not seam identity: the serialized
// snapshot's final row also carries cursor-movement CSI (e.g. \x1b[1B\x1b[5D restoring
// the cursor), which the SGR-only stripper above deliberately keeps. Strip every CSI
// sequence for the census only.
function censusText(ansi) {
  // eslint-disable-next-line no-control-regex -- intentionally matching ESC-[ CSI sequences
  return String(ansi || '').replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, '').trim();
}

test('flush-tail archives the mirror\'s entire un-evicted tail -- every written row is recoverable and contiguous, no gap at the seam', async () => {
  const svc = require('../lib/headless-term-service');
  const archive = newArchive();
  svc._setScrollbackArchiveForTests(archive);

  const messages = [];
  svc.bindHeadlessTerminalService({ postMessage: (m) => messages.push(m) });

  const sessionId = `tail-flush-gate1-${Date.now()}`;
  await svc.handleMessage({ type: 'create', sessionId, cols: 80, rows: 24 });
  const entry = svc.getOrCreate(sessionId);
  await entry.captureHandle.ready;

  const N = 5000;
  const CHUNK = 500;
  for (let start = 0; start < N; start += CHUNK) {
    const end = Math.min(N, start + CHUNK);
    let data = '';
    for (let i = start; i < end; i++) data += `R${i}\r\n`;
    // eslint-disable-next-line no-await-in-loop -- feeding must stay in row order
    await svc.handleMessage({ type: 'feed', sessionId, data });
  }

  // Sanity: onTrim's existing passive capture already archived the EVICTED prefix (the
  // mirror is MIRROR_FOREGROUND_ROWS=2000, 5000 rows written -- most were evicted).
  const boundsBeforeFlush = await archive.bounds(sessionId);
  assert.notEqual(boundsBeforeFlush.firstRow, null, 'sanity: onTrim already archived the evicted prefix');
  const archivedBeforeFlush = boundsBeforeFlush.lastRow - boundsBeforeFlush.firstRow + 1;
  assert.ok(archivedBeforeFlush < N, `sanity: NOT everything is archived yet by the passive path (${archivedBeforeFlush}/${N})`);

  messages.length = 0;
  const reqId = 'flush-tail-req-1';
  await svc.handleMessage({ type: 'flush-tail', sessionId, requestId: reqId });
  const flushResult = messages.find((m) => m.type === 'flush-tail-result' && m.requestId === reqId);
  assert.ok(flushResult, 'flush-tail must reply with a flush-tail-result message');
  assert.equal(flushResult.refused, null, `flush-tail must not refuse under normal conditions: ${flushResult.refused}`);
  assert.ok(flushResult.flushed > 0, `flush-tail must archive the rows still resident in the mirror, got ${flushResult.flushed}`);

  await archive.flush(sessionId);
  const boundsAfterFlush = await archive.bounds(sessionId);
  const read = await archive.read(sessionId, {
    fromRow: boundsAfterFlush.firstRow,
    count: boundsAfterFlush.lastRow - boundsAfterFlush.firstRow + 1,
  });
  assert.equal(read.complete, true, `no gaps after flush-tail, gaps=${JSON.stringify(read.gaps)}`);
  assert.deepEqual(read.gaps, []);

  // Contiguous, no duplicates.
  const seenRows = new Set();
  for (const row of read.rows) {
    assert.ok(!seenRows.has(row.r), `duplicate absolute row index ${row.r}`);
    seenRows.add(row.r);
  }

  // The death-path snapshot that pairs with flush-tail in production (park / shutdown
  // quiesce in server.js): a rollout-history session's durable snapshot is serialized
  // viewport-only (scrollback:0). Recoverability after a restart = archive + this
  // snapshot, seamed per THE SEAM CONTRACT (lib/terminal-archive-topup.js).
  messages.length = 0;
  const snapReqId = 'flush-tail-snapshot-req';
  await svc.handleMessage({ type: 'serialize', sessionId, requestId: snapReqId, scrollback: 0 });
  const snap = messages.find((m) => m.type === 'serialized' && m.requestId === snapReqId);
  assert.ok(snap && snap.data, 'viewport-only serialize must reply with data');
  const snapRows = String(snap.data).split('\r\n').map((r) => plainText(r).trim());

  // SEAM: the archive's newest row must BE the snapshot's row 0 (exactly a 1-row
  // overlap) -- flushing past it would duplicate a viewport of rows on every restore;
  // stopping short of it would leave a gap.
  const newestArchived = plainText(read.rows[read.rows.length - 1].a).trim();
  const snapRow0 = snapRows.find((r) => r !== '') || '';
  assert.equal(newestArchived, snapRow0,
    `SEAM: archive newest row (${JSON.stringify(newestArchived)}) must equal the viewport-only snapshot's row 0 (${JSON.stringify(snapRow0)})`);

  // THE GATE: every row ever written must now be recoverable from (archive + snapshot).
  // On the tree before flush-tail existed, the mirror's resident scrollback between the
  // passive onTrim prefix and the viewport was in NEITHER -- that band is exactly what a
  // restart lost (a measured ~1,123-row loss).
  const recoverable = new Set(read.rows.map((r) => censusText(r.a)));
  for (const label of snapRows) recoverable.add(censusText(label));
  const expected = Array.from({ length: N }, (_, i) => `R${i}`);
  const missing = expected.filter((label) => !recoverable.has(label));
  assert.deepEqual(missing, [],
    `THE GATE: every written row must be recoverable from archive+snapshot after flush-tail; ${missing.length} missing (first 20): ${JSON.stringify(missing.slice(0, 20))}`);

  console.log(`[Gate1] wrote ${N} rows; onTrim-archived-before-flush=${archivedBeforeFlush}; `
    + `flush-tail archived=${flushResult.flushed}; total archived after flush=${read.rows.length}; `
    + `seam row=${JSON.stringify(newestArchived)}`);

  // ── Abuse variant: a straggler write after flush-tail must not corrupt the archive ──
  await svc.handleMessage({ type: 'feed', sessionId, data: 'STRAGGLER-LINE\r\n' });
  await archive.flush(sessionId);
  const boundsAfterStraggler = await archive.bounds(sessionId);
  assert.equal(boundsAfterStraggler.lastRow, boundsAfterFlush.lastRow,
    'a post-flush-tail write must NOT extend the archive -- capture is disabled by the latch');

  const readAfterStraggler = await archive.read(sessionId, {
    fromRow: boundsAfterStraggler.firstRow,
    count: boundsAfterStraggler.lastRow - boundsAfterStraggler.firstRow + 1,
  });
  assert.equal(readAfterStraggler.complete, true, 'no gap after the straggler write');
  const seenAfterStraggler = new Set();
  for (const row of readAfterStraggler.rows) {
    assert.ok(!seenAfterStraggler.has(row.r), `duplicate/overlapping absolute row index ${row.r} after straggler write`);
    seenAfterStraggler.add(row.r);
  }
  const strayLeak = readAfterStraggler.rows.some((r) => plainText(r.a).includes('STRAGGLER-LINE'));
  assert.equal(strayLeak, false, 'the straggler write must never reach the archive once the latch has disabled capture');

  await svc.handleMessage({ type: 'destroy', sessionId });
});

test('flush-tail refuses honestly (never a partial guess) when suppressedTrims > 0', async () => {
  const svc = require('../lib/headless-term-service');
  const archive = newArchive();
  svc._setScrollbackArchiveForTests(archive);
  const messages = [];
  svc.bindHeadlessTerminalService({ postMessage: (m) => messages.push(m) });

  const sessionId = `tail-flush-suppressed-${Date.now()}`;
  // Simulate a session with prior archived history so a "restore" (seeded, misaligned
  // replay) is meaningful -- exactly the shape
  // tests/headless-term-archive-capture.test.js's misaligned seed test uses.
  const priorRows = [];
  for (let i = 0; i < 500; i++) priorRows.push({ r: i, t: Date.now(), c: 80, a: `PRIOR${i}` });
  archive.append(sessionId, priorRows);
  await archive.flush(sessionId);

  await svc.handleMessage({ type: 'create', sessionId, cols: 80, rows: 24 });
  const entry = svc.getOrCreate(sessionId);
  await entry.captureHandle.ready;

  const SEED_ROWS = 10_500; // overflow the 2000-row mirror during the seeded replay
  let seedData = '';
  for (let i = 0; i < SEED_ROWS; i++) seedData += `SEED${i}\r\n`;
  await svc.handleMessage({ type: 'feed', sessionId, data: seedData, seed: true });

  const cursor = entry.captureHandle.getArchiveCursor();
  assert.ok(cursor.suppressedTrims > 0, 'sanity: the misaligned seeded replay must have suppressed trims');

  const reqId = 'flush-tail-suppressed-req';
  await svc.handleMessage({ type: 'flush-tail', sessionId, requestId: reqId });
  const result = messages.find((m) => m.type === 'flush-tail-result' && m.requestId === reqId);
  assert.ok(result, 'flush-tail must reply');
  assert.equal(result.flushed, 0, 'a refused flush-tail must never partially archive anything');
  assert.equal(result.refused, 'suppressed-trims');

  await svc.handleMessage({ type: 'destroy', sessionId });
});

test('flush-tail refuses honestly when the archive\'s absolute-row base has not resolved yet (bounds-unresolved)', async () => {
  const { attachCapture } = require('../lib/scrollback-archive-capture');
  const { Terminal } = require('@xterm/headless');
  const archive = newArchive();
  // A never-resolving bounds() so absRowBase stays null forever -- simulates the window
  // between attachCapture() and archive.bounds() resolving.
  const stallingArchive = { ...archive, bounds: () => new Promise(() => {}) };
  const term = new Terminal({ cols: 40, rows: 5, scrollback: 50, allowProposedApi: true });
  const handle = attachCapture(term, 'bounds-unresolved', stallingArchive);

  const result = handle.flushTail();
  assert.equal(result.flushed, 0);
  assert.equal(result.refused, 'bounds-unresolved');
  assert.equal(result.nextAbsRow, null);

  handle.dispose();
});

test('flush-tail refuses atomically when any claimed resident row is unreadable', async () => {
  const { attachCapture } = require('../lib/scrollback-archive-capture');
  const { Terminal } = require('@xterm/headless');
  const archive = newArchive();
  const sessionId = 'incomplete-resident-tail';
  const term = new Terminal({ cols: 40, rows: 5, scrollback: 50, allowProposedApi: true });
  const handle = attachCapture(term, sessionId, archive);
  await handle.ready;
  await new Promise((resolve) => term.write('R0\r\nR1\r\nR2\r\nR3\r\nR4\r\nR5\r\nR6\r\n', resolve));
  handle.noteWriteComplete();
  await archive.flush(sessionId);
  const before = await archive.bounds(sessionId);

  const normal = term.buffer.normal;
  const originalGetLine = normal.getLine.bind(normal);
  normal.getLine = (index) => (index === 2 ? undefined : originalGetLine(index));
  const result = handle.flushTail();
  await archive.flush(sessionId);
  const after = await archive.bounds(sessionId);

  assert.equal(result.flushed, 0, 'an incomplete resident range must append no partial prefix');
  assert.equal(result.refused, 'incomplete-buffer');
  assert.deepStrictEqual(after, before, 'the archive cursor must not move on refusal');
  handle.dispose();
});
