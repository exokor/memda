'use strict';

// CTM's turn-end repaint nudge resizes the mirror to cols-1 and back (`nudge:'enter'` / `nudge:'exit'`).
// That detour is NOT a width change of
// the document, so the painted-row recorder must not observe the mirror inside the bracket -- observing it seals
// two `cols` stretches and re-stamps live rows, which breaks the reader's join afterwards (a finished answer is
// drawn twice). The gate lives on the terminal entry in lib/headless-term-service.js (`entry.paintedNudge`);
// lib/painted-row-recorder.js is unchanged.
//
// The service is driven in-process, exactly as the other headless-term-service tests do, and the recorder state is
// read back through the real `mirror-status` / `painted-read` ops.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const svc = require('../lib/headless-term-service');

const transportMessages = [];
let paintedStoreRoot; let paintedStore;

// Bind once (the service keeps module-level transport state): the postMessage every op's reply lands on.
test.before(async () => {
  svc.bindHeadlessTerminalService({ postMessage: (m) => transportMessages.push(m) });
  // The recorder of these sessions logs to a temp dir, never under the real data dir (test hygiene H-7).
  paintedStoreRoot = path.join(os.tmpdir(), `ctm-painted-nudge-gate-${process.pid}`);
  paintedStore = require('../lib/painted-row-store').createPaintedRowStore({ dir: paintedStoreRoot });
  svc._setPaintedRowStoreForTests(paintedStore);
});
test.after(async () => {
  svc._setPaintedRowStoreForTests(null);
  if (paintedStore) await paintedStore.close();
  fs.rmSync(paintedStoreRoot, { recursive: true, force: true });
});

// The recorder samples where writes go quiet (STATE_SYNC_SETTLE_MS, 8 ms by default), not after each read.
const SETTLE_MS = Math.max(0, Number(process.env.CTM_STATE_SYNC_SETTLE_MS) || 8) + 12;
const settle = () => new Promise((resolve) => setTimeout(resolve, SETTLE_MS));

let sessionCounter = 0;
const freshId = (label) => `nudge-gate-${label}-${process.pid}-${(sessionCounter += 1)}`;

const ALT_SCREEN = '\x1b[?1049h';
const rowText = (n, width) => `row ${String(n).padStart(3, '0')} ${'='.repeat(Math.max(1, width - 10))}`;

/** Paints document rows `k..k+count-1` at viewport rows 1..count, cursor-addressed and cleared first. Each row is
 *  `width - 1` columns wide, so the screen is a deterministic function of (k, count, width) and — as with a real
 *  fullscreen app — the SAME content renders as DIFFERENT row text at cols-1 (the app re-lays its own rows out).
 *  A width change is therefore visible to the recorder, which is what the `cols` seal keys off (identical
 *  rows at any width are `still`). */
const paint = (k, count, width) => Array.from({ length: count }, (_, r) => `\x1b[${r + 1};1H\x1b[2K${rowText(k + r, width)}`).join('');

const feed = (sessionId, data) => svc.handleMessage({ type: 'feed', sessionId, data });
const resize = (sessionId, cols, rows, nudge) => svc.handleMessage({
  type: 'resize', sessionId, cols, rows, ...(nudge ? { nudge } : {}),
});

async function paintedStatus(sessionId) {
  transportMessages.length = 0;
  await svc.handleMessage({ type: 'mirror-status', sessionId, requestId: 'painted-status' });
  return transportMessages.find((m) => m.type === 'mirror-status-result' && m.requestId === 'painted-status').painted;
}

async function paintedRead(sessionId, query) {
  transportMessages.length = 0;
  await svc.handleMessage({ type: 'painted-read', sessionId, requestId: 'painted-read-1', ...query });
  return transportMessages.find((m) => m.type === 'painted-read-result' && m.requestId === 'painted-read-1');
}

/** The four fields held constant across a nudge bracket. */
const shapeOf = (painted) => ({
  stretches: painted.stretches, cols: painted.restarts.cols, breaks: painted.breaks.length, revised: painted.revised,
});

// A bracketed repaint adds nothing -- same stretches, restarts.cols, breaks, revised -- and a
// paint-time read taken just before the bracket answers paintedAfter: null (no row was stamped inside or after it).
test('a repaint-nudge bracket adds no stretch, no cols restart, no break, no revision', async () => {
  const id = freshId('bracket');
  const COLS = 80; const ROWS = 24; const CONTENT = 20;
  await svc.handleMessage({ type: 'create', sessionId: id, cols: COLS, rows: ROWS });
  try {
    await feed(id, `${ALT_SCREEN}${paint(0, CONTENT, COLS)}`);
    await settle();
    const before = await paintedStatus(id);
    assert.equal(before.samples, 1, 'the settled alt-screen paint was sampled');
    const beforeMs = Date.now();                                   // "a time just before the bracket"

    // The turn-end repaint nudge: cols-1 (the app repaints there), then the restore at the real width.
    await resize(id, COLS - 1, ROWS, 'enter');
    await feed(id, paint(0, CONTENT, COLS - 1));
    await settle();
    await resize(id, COLS, ROWS, 'exit');
    await feed(id, paint(0, CONTENT, COLS));
    await settle();

    const after = await paintedStatus(id);
    assert.deepEqual(shapeOf(after), shapeOf(before), 'the bracketed repaint is invisible to the recorder');
    assert.ok(after.nudgeSkipped >= 1, `the gate skipped the bracketed observation(s); got ${after.nudgeSkipped}`);
    assert.equal(svc.getOrCreate(id).paintedNudge, null, 'the app\'s repaint at the restored width closed the bracket');

    const read = await paintedRead(id, { epoch: after.epoch, from: 0, count: 5, afterMs: beforeMs });
    assert.equal(read.paintedAfter, null, 'nothing was painted inside or after the bracket: the fence stays empty');
  } finally {
    await svc.handleMessage({ type: 'destroy', sessionId: id });
  }
});

// The same sequence WITHOUT the nudge fields is a real width change and still seals cols (the
// seal unchanged), and it DOES stamp rows after `beforeMs` -- the contrast that gives the test its teeth.
test('the same two resizes without the nudge fields still seal cols', async () => {
  const id = freshId('real-resize');
  const COLS = 80; const ROWS = 24; const CONTENT = 20;
  await svc.handleMessage({ type: 'create', sessionId: id, cols: COLS, rows: ROWS });
  try {
    await feed(id, `${ALT_SCREEN}${paint(0, CONTENT, COLS)}`);
    await settle();
    const before = await paintedStatus(id);
    const beforeMs = Date.now();

    await resize(id, COLS - 1, ROWS);
    await feed(id, paint(0, CONTENT, COLS - 1));
    await settle();
    await resize(id, COLS, ROWS);
    await feed(id, paint(0, CONTENT, COLS));
    await settle();

    const after = await paintedStatus(id);
    assert.equal(after.restarts.cols, before.restarts.cols + 2, 'two real width changes, two cols stretches sealed');
    assert.equal(after.nudgeSkipped, 0, 'no bracket was opened, so nothing was gated');

    const read = await paintedRead(id, { epoch: after.epoch, from: 0, count: 5, afterMs: beforeMs });
    assert.equal(typeof read.paintedAfter, 'number', 'a real resize re-stamps live rows with new times');
  } finally {
    await svc.handleMessage({ type: 'destroy', sessionId: id });
  }
});

// A lost `exit` cannot freeze recording -- past the 500 ms bound the next observation clears the
// gate and is recorded. The clock is injected (the bracket's `at` is moved back), never slept through.
test('an enter with no exit unblocks recording after PAINTED_NUDGE_MAX_MS', async () => {
  const id = freshId('lost-exit');
  const COLS = 80; const ROWS = 24; const CONTENT = 20;
  await svc.handleMessage({ type: 'create', sessionId: id, cols: COLS, rows: ROWS });
  try {
    await feed(id, `${ALT_SCREEN}${paint(0, CONTENT, COLS)}`);
    await settle();
    assert.equal((await paintedStatus(id)).restarts.cols, 0);

    await resize(id, COLS - 1, ROWS, 'enter');
    await feed(id, paint(0, CONTENT, COLS - 1));
    await settle();

    const open = await paintedStatus(id);
    assert.equal(open.restarts.cols, 0, 'the open bracket was not observed');
    assert.ok(open.nudgeSkipped >= 1, 'the gated observation is counted');
    const entry = svc.getOrCreate(id);
    assert.ok(entry.paintedNudge && entry.paintedNudge.phase === 'open', 'no exit arrived: the bracket is still open');

    entry.paintedNudge.at -= 600; // 500 ms + slack, injected -- the bound denies no observation beyond it
    await feed(id, paint(0, CONTENT, COLS - 1));
    await settle();

    const after = await paintedStatus(id);
    assert.equal(svc.getOrCreate(id).paintedNudge, null, 'the bound cleared the gate');
    assert.equal(after.restarts.cols, 1, 'the next settled observation was recorded (the width change sealed a stretch)');
    assert.equal(after.nudgeSkipped, open.nudgeSkipped, 'the recorded observation was not gated');
  } finally {
    await svc.handleMessage({ type: 'destroy', sessionId: id });
  }
});

// The app's post-exit repaint is recorded, not swallowed -- after the exit the app paints the
// original rows plus 2 new ones (the content scrolled up by 2, so 2 rows leave the top). Nothing is lost and the
// rows the app painted after the bracket carry post-bracket times.
test('content painted after the bracket is recorded, not lost', async () => {
  const id = freshId('new-content');
  const COLS = 80; const ROWS = 24; const CONTENT = 24;
  await svc.handleMessage({ type: 'create', sessionId: id, cols: COLS, rows: ROWS });
  try {
    await feed(id, `${ALT_SCREEN}${paint(0, CONTENT, COLS)}`);
    await settle();
    const before = await paintedStatus(id);
    const bracketMs = Date.now();

    await resize(id, COLS - 1, ROWS, 'enter');
    await feed(id, paint(0, CONTENT, COLS - 1));
    await settle();
    await resize(id, COLS, ROWS, 'exit');

    // The app repaints at the restored width with its new content: the same rows moved up by 2, plus 2 new rows
    // at the bottom (document rows 0 and 1 leave the top). This ONE write is the repaint that closes the bracket.
    await feed(id, paint(2, CONTENT, COLS));
    await settle();

    const after = await paintedStatus(id);
    assert.equal(after.restarts.cols, before.restarts.cols, 'the bracket sealed nothing');
    assert.ok(after.nudgeSkipped >= 1, 'the bracketed observation was gated');
    assert.equal(after.recorded, before.recorded + 2, 'the 2 rows that left the top are recorded: the gate lost nothing');
    const read = await paintedRead(id, { epoch: after.epoch, from: 0, count: 2 });
    assert.equal(read.rows.length, 2);
    assert.match(read.rows[0], /row 000/, 'the recorded rows are the ones the app painted, none lost');
    assert.match(read.rows[1], /row 001/);
    // The rows the app painted AFTER the bracket are stamped with post-bracket times, so the reader's
    // fence can see them. (The 2 rows just recorded above keep the time the app FIRST painted that text at
    // that row -- honest paint times, never re-stamp times.)
    const painted = await paintedRead(id, { epoch: after.epoch, from: 0, count: 2, afterMs: bracketMs });
    assert.equal(typeof painted.paintedAfter, 'number', 'rows painted after the bracket carry post-bracket times');
    assert.ok(painted.paintedAfter >= after.recorded, 'the fence names a row at the live top, past the recorded band');
  } finally {
    await svc.handleMessage({ type: 'destroy', sessionId: id });
  }
});

// (meta): 50 repaint nudges on an idle screen add 0 stretches, 0 breaks and 0 revisions, and no row is
// stamped after t0 -- the "nothing grows across resizes" check.
test('50 identical nudge brackets on an idle screen grow nothing', async () => {
  const id = freshId('storm');
  const COLS = 80; const ROWS = 24; const CONTENT = 24;
  await svc.handleMessage({ type: 'create', sessionId: id, cols: COLS, rows: ROWS });
  try {
    await feed(id, `${ALT_SCREEN}${paint(0, CONTENT, COLS)}`);
    await settle();
    const before = await paintedStatus(id);
    const t0 = Date.now();

    for (let i = 0; i < 50; i += 1) {
      await resize(id, COLS - 1, ROWS, 'enter');
      await feed(id, paint(0, CONTENT, COLS - 1));
      await settle();
      await resize(id, COLS, ROWS, 'exit');
      await feed(id, paint(0, CONTENT, COLS));
      await settle();
    }

    const after = await paintedStatus(id);
    assert.deepEqual(shapeOf(after), shapeOf(before), '50 nudges added nothing to the document');
    assert.ok(after.nudgeSkipped >= 50, `every bracketed observation was gated; got ${after.nudgeSkipped}`);
    const read = await paintedRead(id, { epoch: after.epoch, from: 0, count: 1, afterMs: t0 });
    assert.equal(read.paintedAfter, null, 'firstIndexPaintedAfter(t0) stays null');
  } finally {
    await svc.handleMessage({ type: 'destroy', sessionId: id });
  }
});

// (source pin): the gate is the FIRST statement of _observePainted -- no observation path may reach the
// recorder inside the bracket. (The emitter pins for `nudge: 'enter'` in server.js / lib/session-create/
// attachment.js are covered elsewhere; server.js's reflow-nudge already records.)
test('_paintedNudgeAllows is the first statement of _observePainted', () => {
  const source = require('./helpers/source-slice').readLogicalSource(require('node:path').resolve(path.join(__dirname, '..', 'lib', 'headless-term-service.js')));
  const header = 'function _observePainted(sessionId, entry, synchronizedOutputOpen, src) {';
  const at = source.indexOf(header);
  assert.ok(at > 0, 'the observation entry point exists');
  const body = source.slice(at + header.length, source.indexOf('function _stateSyncRowUnchanged(', at));
  const firstStatement = body.replace(/^\s*(?:\/\/[^\n]*\n|\/\*[\s\S]*?\*\/)*\s*/, '');
  assert.match(firstStatement, /^if \(!_paintedNudgeAllows\(entry, src\)\) return;/, 'the nudge gate must be the first statement');
  assert.match(source, /const PAINTED_NUDGE_MAX_MS = 500;/, 'the bound');
});
