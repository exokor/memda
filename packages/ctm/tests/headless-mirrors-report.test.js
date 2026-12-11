'use strict';

// Mirror visibility: the headless terminal mirrors held by
// the pooled/dedicated PTY host process were invisible to every diagnostics surface —
// this locks getMirrorsReport() (module-level function) and the 'mirrors-report' IPC
// op (dispatchHeadlessMessage's no-sessionId branch, exercised the same way real hosts
// invoke it) against the real @xterm/headless Terminal instances the service creates.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const svc = require('../lib/headless-term-service');
const { waitFor } = require('../../../tools/wait-for');
const { MIRROR_FOREGROUND_ROWS, MIRROR_RIGHTSIZE_ENABLED } = require('../lib/terminal-snapshot-options');
const { createPaintedRowRecorder } = require('../lib/painted-row-recorder');

// Bind once at module load, same convention as tests/headless-set-visibility-defer.test.js
// — rebinding per-test would clobber the module-level postMessage other test files in the
// same process may already be relying on.
const transportMessages = [];
const service = svc.bindHeadlessTerminalService({ postMessage: (m) => transportMessages.push(m) });

// The sessions these tests create log their painted rows (lib/painted-row-store.js) in a temp directory, never under the real data dir.
let paintedStoreRoot; let paintedStore;
test.before(() => {
  paintedStoreRoot = path.join(require('node:os').tmpdir(), `ctm-mirrors-report-painted-${process.pid}`);
  paintedStore = require('../lib/painted-row-store').createPaintedRowStore({ dir: paintedStoreRoot });
  svc._setPaintedRowStoreForTests(paintedStore);
});
test.after(async () => {
  svc._setPaintedRowStoreForTests(null);
  await paintedStore.close();
  fs.rmSync(paintedStoreRoot, { recursive: true, force: true });
});

// Session ids used to end in a random hex suffix for uniqueness, but every one of
// those lines sat within the ±3-line port window (e.g. `mirror-rePORT-…`,
// `getMirrorsReport…`). A monotonic counter is just as unique within this file and carries
// no randomness; the prefixes are unchanged.
let sessionCounter = 0;
const nextSessionId = (prefix) => `${prefix}-${process.pid}-${(sessionCounter += 1)}`;

test('getMirrorsReport reports exactly one entry per live session, with the real scrollback dim', async () => {
  const id = nextSessionId('mirror-report');
  await svc.handleMessage({ type: 'create', sessionId: id, cols: 42, rows: 12 });
  try {
    const report = svc.getMirrorsReport();
    const own = report.filter(m => m.sessionId === id);
    assert.equal(own.length, 1, 'exactly one mirror entry for this session');
    const mirror = own[0];
    assert.equal(mirror.cols, 42);
    assert.equal(mirror.rows, 12);
    // scrollbackRows must equal the value actually passed to `new Terminal()`
    // (headless-term-service.js getOrCreate -> scrollback: MIRROR_FOREGROUND_ROWS),
    // read back from the live xterm.js instance's own options, not re-derived.
    // A later change flipped MIRROR_FOREGROUND_ROWS from 10000 to 2000 -- the mirror's own cap, not
    // MAX_SNAPSHOT_SCROLLBACK_ROWS (which still bounds requested snapshot/history-window
    // sizes, served beyond the mirror's depth by the archive top-up).
    assert.equal(mirror.scrollbackRows, MIRROR_FOREGROUND_ROWS);
    // Two states only --
    // 'background' is gone.
    assert.ok(['visible', 'hidden'].includes(mirror.visibility));
  } finally {
    await svc.handleMessage({ type: 'destroy', sessionId: id });
  }
});

test('getMirrorsReport estBytes grows with fed content (bufferLength * cols * 12)', async () => {
  const id = nextSessionId('mirror-report-growth');
  await svc.handleMessage({ type: 'create', sessionId: id, cols: 80, rows: 24 });
  try {
    const before = svc.getMirrorsReport().find(m => m.sessionId === id);
    // Feed enough lines to push content into scrollback (more than the visible 24 rows).
    const lines = Array.from({ length: 200 }, (_, i) => `line ${i}`).join('\r\n');
    await svc.handleMessage({ type: 'feed', sessionId: id, data: `${lines}\r\n` });
    const after = svc.getMirrorsReport().find(m => m.sessionId === id);
    assert.ok(after.bufferLength >= before.bufferLength, `bufferLength should grow: before=${before.bufferLength} after=${after.bufferLength}`);
    assert.ok(after.estBytes > before.estBytes, `estBytes should grow: before=${before.estBytes} after=${after.estBytes}`);
    assert.equal(after.estBytes, after.bufferLength * after.cols * 12);
  } finally {
    await svc.handleMessage({ type: 'destroy', sessionId: id });
  }
});

test('destroyed sessions drop out of the mirrors report', async () => {
  const id = nextSessionId('mirror-report-destroy');
  await svc.handleMessage({ type: 'create', sessionId: id, cols: 10, rows: 5 });
  assert.ok(svc.getMirrorsReport().some(m => m.sessionId === id));
  await svc.handleMessage({ type: 'destroy', sessionId: id });
  assert.ok(!svc.getMirrorsReport().some(m => m.sessionId === id));
});

test('getRows IPC keeps dim placeholder evidence from the real headless mirror', async () => {
  const id = `getrows-dim-${process.pid}-${Date.now()}`;
  await svc.handleMessage({ type: 'create', sessionId: id, cols: 24, rows: 4 });
  try {
    await svc.handleMessage({ type: 'feed', sessionId: id, data: '› \x1b[2mhint\x1b[0m\r\n› typed' });
    transportMessages.length = 0;
    await svc.handleMessage({ type: 'getRows', sessionId: id, requestId: 'dim-projection' });
    const result = transportMessages.find(m => m.type === 'rows' && m.requestId === 'dim-projection');
    assert.ok(result);
    assert.equal(result.rows.find(row => row.text === '› hint')?.dim, true);
    assert.equal(result.rows.find(row => row.text === '› typed')?.dim, false);
  } finally {
    await svc.handleMessage({ type: 'destroy', sessionId: id });
  }
});

// The shared-process attribution fields --
// getMirrorsReport() must expose per-session bytes for the state the frame-emitter/
// revision-store retain (previously invisible), on top of the estBytes mirror-buffer model.
test('getMirrorsReport carries per-session attribution (revisionStoreBytes, recentFramesBytes, liveEvidenceBytes, estBytesNote)', async () => {
  const id = nextSessionId('mirror-report-attrib');
  await svc.handleMessage({ type: 'create', sessionId: id, cols: 80, rows: 24 });
  try {
    const mirror = svc.getMirrorsReport().find(m => m.sessionId === id);
    assert.ok(mirror, 'mirror entry exists for the created session');
    assert.equal(typeof mirror.revisionStoreBytes, 'number');
    assert.ok(mirror.revisionStoreBytes >= 0);
    assert.equal(typeof mirror.recentFramesBytes, 'number');
    assert.ok(mirror.recentFramesBytes >= 0);
    assert.equal(typeof mirror.liveEvidenceBytes, 'number');
    assert.equal(mirror.liveEvidenceBytes, 0, 'no live-evidence capture allocated yet for a fresh session');
    assert.equal(typeof mirror.estBytesNote, 'string');
    assert.match(mirror.estBytesNote, /12B\/cell/);
    assert.match(mirror.estBytesNote, /0\.67MB@300 rows/);
  } finally {
    await svc.handleMessage({ type: 'destroy', sessionId: id });
  }
});

test("the sessionId-less 'mirrors-report' op (dispatchHeadlessMessage's no-sessionId branch, the same path workers/session-host-pool-process.js's patched 'mirrors-report' forward drives) replies with the same data getMirrorsReport() returns", async () => {
  const id = nextSessionId('mirror-report-ipc');
  await svc.handleMessage({ type: 'create', sessionId: id, cols: 60, rows: 20 });
  try {
    const direct = svc.getMirrorsReport();
    transportMessages.length = 0;
    await svc.handleMessage({ type: 'mirrors-report', requestId: 'req-1' });
    const results = transportMessages.filter(m => m.type === 'mirrors-report-result');
    assert.equal(results.length, 1);
    assert.equal(results[0].requestId, 'req-1');
    assert.deepEqual(results[0].mirrors, direct);
  } finally {
    await svc.handleMessage({ type: 'destroy', sessionId: id });
  }
});

// ---------------------------------------------------------------------------------------------------------------
// (painted-row recorder): the recorder next to each
// mirror. The recorder's own rules live in lib/painted-row-recorder.js; this is the wiring: which writes
// sample, what `mirror-status` and the live grid say, and how the depth follows the mirror's scrollback policy.
// ---------------------------------------------------------------------------------------------------------------

const freshId = (label) => nextSessionId(`painted-${label}`);

async function paintedStatus(sessionId) {
  transportMessages.length = 0;
  await svc.handleMessage({ type: 'mirror-status', sessionId, requestId: 'painted-status' });
  return transportMessages.find((m) => m.type === 'mirror-status-result' && m.requestId === 'painted-status').painted;
}

// The recorder samples where writes go quiet (the service's STATE_SYNC_SETTLE_MS, 8 ms by default), not after each read.
const SETTLE_MS = Math.max(0, Number(process.env.CTM_STATE_SYNC_SETTLE_MS) || 8) + 4;
const settle = () => new Promise((resolve) => setTimeout(resolve, SETTLE_MS));

/** Shows document rows `from..to` one at a time, each settled, so every step is one sample. */
async function scrollThrough(sessionId, rows, from, to) {
  for (let k = from; k <= to; k += 1) {
    await svc.handleMessage({ type: 'feed', sessionId, data: scrollFrame(k, rows) });
    await settle();
  }
}

// A fullscreen app that scrolls by rewriting rows in place: enter the alternate screen, then show document rows
// k..k+rows-1 with cursor addressing for every k (the terminal itself never scrolls).
const scrollFrame = (k, rows) => Array.from({ length: rows }, (_, r) => `\x1b[${r + 1};1H\x1b[2Kscroller line ${k + r}`).join('');

test('only the settled screen after non-seed writes on the alternate screen outside synchronized output is sampled', async () => {
  const id = freshId('samples');
  await svc.handleMessage({ type: 'create', sessionId: id, cols: 120, rows: 40 });
  try {
    // A fullscreen app on the alternate screen with synchronized output closed: the settled screen is
    // sampled. Three frames written inside one settle window are three writes, one sample (the split
    // read below is the exact one-write/one-sample case).
    await svc.handleMessage({ type: 'feed', sessionId: id, data: `\x1b[?1049h${scrollFrame(0, 40)}` });
    await svc.handleMessage({ type: 'feed', sessionId: id, data: scrollFrame(1, 40) });
    await svc.handleMessage({ type: 'feed', sessionId: id, data: scrollFrame(2, 40) });
    await settle();
    const painted = await paintedStatus(id);
    assert.ok(painted.samples > 0, 'the alternate-screen writes were sampled');
    assert.ok(painted.samples <= 3, `${painted.samples} samples for at most 3 writes`);
    assert.equal(painted.errors, 0);
    assert.ok(painted.store && painted.store.ready === true && painted.store.dropped === 0 && painted.store.errors === 0, 'the durable log reports itself in mirror-status');

    const plain = freshId('plain');
    await svc.handleMessage({ type: 'create', sessionId: plain, cols: 40, rows: 10 });
    await svc.handleMessage({ type: 'feed', sessionId: plain, data: 'one\r\ntwo\r\nthree\r\n' });
    await svc.handleMessage({ type: 'feed', sessionId: plain, data: 'four\r\n' });
    await settle();
    assert.equal((await paintedStatus(plain)).samples, 0, 'a normal-buffer session is never sampled');
    await svc.handleMessage({ type: 'destroy', sessionId: plain });

    const seeded = freshId('seeded');
    await svc.handleMessage({ type: 'create', sessionId: seeded, cols: 40, rows: 10 });
    await svc.handleMessage({ type: 'feed', sessionId: seeded, seed: true, data: `\x1b[?1049h${scrollFrame(0, 10)}` });
    await settle();
    assert.equal((await paintedStatus(seeded)).samples, 0, 'a seeded feed adds no sample');
    await svc.handleMessage({ type: 'feed', sessionId: seeded, data: scrollFrame(1, 10) });
    await settle();
    assert.equal((await paintedStatus(seeded)).samples, 1, 'the next live write on the alternate screen does');
    await svc.handleMessage({ type: 'destroy', sessionId: seeded });
  } finally {
    await svc.handleMessage({ type: 'destroy', sessionId: id });
  }
});

test('one paint split across two PTY reads is one sample of the whole screen, not a half-painted reference', async () => {
  const id = freshId('split');
  const rows = 10;
  await svc.handleMessage({ type: 'create', sessionId: id, cols: 40, rows });
  try {
    await svc.handleMessage({ type: 'feed', sessionId: id, data: `\x1b[?1049h${scrollFrame(0, rows)}` });
    await settle();
    const before = (await paintedStatus(id)).samples;
    assert.equal(before, 1);

    const frame = scrollFrame(3, rows);
    const cut = frame.indexOf(`\x1b[${rows / 2 + 1};1H`); // the first read leaves rows 5..9 showing the previous screen
    assert.ok(cut > 0);
    await svc.handleMessage({ type: 'feed', sessionId: id, data: frame.slice(0, cut) });
    await svc.handleMessage({ type: 'feed', sessionId: id, data: frame.slice(cut) });
    await settle();
    const split = await paintedStatus(id);
    assert.equal(split.samples, before + 1, 'two reads of one paint, one sample');
    assert.equal(svc.getOrCreate(id).painted.state().top, 3, 'the whole screen was the reference: it scrolled 3');

    await svc.handleMessage({ type: 'feed', sessionId: id, data: scrollFrame(8, rows) });
    await settle();
    const state = svc.getOrCreate(id).painted.state();
    assert.equal(state.top, 8, 'the next scroll of 5 is recorded as up 5');
    assert.equal(state.epoch, 1, 'no restart');
    assert.equal(state.recorded, 8);
    assert.equal((await paintedStatus(id)).errors, 0);
  } finally {
    await svc.handleMessage({ type: 'destroy', sessionId: id });
  }
});

test('mirror-status after alternate-screen writes: rows recorded, none lost', async () => {
  const id = freshId('claude');
  await svc.handleMessage({ type: 'create', sessionId: id, cols: 120, rows: 40 });
  try {
    await svc.handleMessage({ type: 'feed', sessionId: id, data: `\x1b[?1049h${scrollFrame(0, 40)}` });
    for (let k = 1; k <= 4; k += 1) {
      await svc.handleMessage({ type: 'feed', sessionId: id, data: scrollFrame(k, 40) });
      await settle();
    }
    const painted = await paintedStatus(id);
    assert.equal(painted.lost, 0);
    assert.ok(painted.samples > 0);
    assert.equal(typeof painted.stretches, 'number');
  } finally {
    await svc.handleMessage({ type: 'destroy', sessionId: id });
  }
});

test('a recorder that throws is reported once and dropped; the write and the mirror go on', async () => {
  const id = freshId('throws');
  await svc.handleMessage({ type: 'create', sessionId: id, cols: 40, rows: 10 });
  try {
    const entry = svc.getOrCreate(id);
    let calls = 0;
    entry.painted.observe = () => { calls += 1; throw new Error('painted recorder test failure'); };
    const reported = () => service.getStats().errors.top.filter((row) => row.scope === 'painted-rows:observe').reduce((sum, row) => sum + row.count, 0);
    const before = reported();
    await svc.handleMessage({ type: 'feed', sessionId: id, data: `\x1b[?1049h${scrollFrame(0, 10)}` });
    await settle();
    assert.equal(calls, 1);
    assert.equal(entry.term.buffer.active.getLine(0).translateToString(true), 'scroller line 0', 'the write completed');
    await svc.handleMessage({ type: 'feed', sessionId: id, data: scrollFrame(1, 10) });
    await settle();
    await svc.handleMessage({ type: 'feed', sessionId: id, data: scrollFrame(2, 10) });
    await settle();
    assert.equal(calls, 1, 'later writes never call the dropped recorder');
    assert.equal(reported() - before, 1, 'reported once');
    assert.equal(entry.painted, null);
    assert.equal(entry.paintedErrors, 1);
    assert.deepEqual(await paintedStatus(id), { errors: 1 });
    assert.equal(svc.extractGrid(id).painted, null, 'the grid carries no recorder position');
  } finally {
    await svc.handleMessage({ type: 'destroy', sessionId: id });
  }
});

test('the live grid carries the recorder position, and reading it takes a sample without the synchronized-output skip', async () => {
  const id = freshId('grid');
  await svc.handleMessage({ type: 'create', sessionId: id, cols: 40, rows: 10 });
  try {
    await svc.handleMessage({ type: 'feed', sessionId: id, data: `\x1b[?1049h${scrollFrame(0, 10)}` });
    await settle();
    const before = (await paintedStatus(id)).samples;
    await svc.handleMessage({ type: 'feed', sessionId: id, data: '\x1b[?2026h' + scrollFrame(1, 10) });
    await settle();
    assert.equal((await paintedStatus(id)).samples, before, 'a write that leaves synchronized output open is not sampled');
    const grid = svc.extractGrid(id, { scrollbackRows: 0 });
    assert.equal((await paintedStatus(id)).samples, before + 1, 'the live extraction samples even mid-frame');
    assert.equal(grid.painted.top, 1);
    assert.equal(grid.painted.epoch, 1);
    const history = svc.extractGrid(id, { scrollbackRows: 20 });
    assert.equal((await paintedStatus(id)).samples, before + 1, 'a scrollback extraction never samples');
    assert.ok(history.painted, 'and still reports the position');
  } finally {
    await svc.handleMessage({ type: 'destroy', sessionId: id });
  }
});

// The recorder's depth follows the mirror's scrollback policy as a MEMORY bound: with the painted store a hidden tab keeps every painted row
// in the document (they stay in the stretch file), and nothing is lost when the viewer comes back.
test('a hidden mirror shrinks the recorder\'s memory, not its document: recorded is unchanged, resident rows are bounded, painted-read still answers the rows below the window', async (t) => {
  if (!MIRROR_RIGHTSIZE_ENABLED) { t.skip('CTM_MIRROR_RIGHTSIZE=0'); return; }
  const id = freshId('depth');
  const rows = 12;
  await svc.handleMessage({ type: 'create', sessionId: id, cols: 40, rows });
  try {
    const entry = svc.getOrCreate(id);
    await entry.painted.loaded();
    await svc.handleMessage({ type: 'feed', sessionId: id, data: `\x1b[?1049h${scrollFrame(0, rows)}` });
    await settle();
    const scrollTo = (from, to) => scrollThrough(id, rows, from, to);
    const depth = svc.MIRROR_BACKGROUND_ROWS;
    await scrollTo(1, depth + 150);
    const full = entry.painted.state();
    assert.ok(full.recorded > depth, 'more rows recorded than the background depth');
    assert.equal(entry.painted.read(1, 0, Infinity).rows.length, depth + 150, 'all of them served while the bound is the foreground depth');
    assert.equal((await paintedStatus(id)).resident.rows, depth + 150, 'every recorded row is resident while the bound is the foreground depth');

    await svc.handleMessage({ type: 'set-viewing', sessionId: id, viewers: [] });
    const hidden = entry.painted.state();
    const status = await paintedStatus(id);
    assert.equal(status.recorded, full.recorded, 'hiding the tab drops no row from the document');
    assert.equal(hidden.floor, full.floor);
    assert.ok(status.resident.rows <= depth, `resident rows ${status.resident.rows} <= ${depth} (this session has no sealed stretch)`);
    assert.ok(status.resident.rows < full.recorded, 'memory holds fewer rows than the document');
    const below = await paintedRead(id, { epoch: hidden.epoch, from: 0, count: 5 });
    assert.equal(below.rows.length, 5, 'a row below the resident window is answered (from the stretch file)');
    assert.match(below.rows[0], /scroller line 0$/);
    assert.match(below.rows[4], /scroller line 4$/);
    assert.equal((await entry.painted.read(1, 0, Infinity)).rows.length, depth + 150, 'the whole document is still served');
    console.log(`[painted-depth] recorded ${full.recorded} -> ${status.recorded}; resident rows ${status.resident.rows} (max ${status.resident.max}); painted-read from 0 answered ${below.rows.length} rows`);

    await svc.handleMessage({ type: 'set-viewing', sessionId: id, viewers: [{ clientId: 'painted-viewer', socketGeneration: 1 }] });
    const restored = entry.painted.state();
    assert.equal(restored.floor, hidden.floor, 'no rows come back, none are lost');
    await scrollTo(depth + 151, depth + 250);
    const after = entry.painted.state();
    assert.equal(after.floor, hidden.floor, 'the document keeps growing from the same floor');
    assert.equal((await entry.painted.read(1, 0, Infinity)).rows.length, depth + 250, 'the served rows grow past the background depth');
  } finally {
    await svc.handleMessage({ type: 'set-viewing', sessionId: id, viewers: [] });
    await svc.handleMessage({ type: 'destroy', sessionId: id });
  }
});

// ---------------------------------------------------------------------------------------------------------------
// (painted rows on the wire and the fetch-by-index op): the host op `painted-read`, and the
// Claude recording replayed through a real mirror and the real frame emitter to one viewer that acknowledges everything.
// ---------------------------------------------------------------------------------------------------------------

async function paintedRead(sessionId, query) {
  transportMessages.length = 0;
  await svc.handleMessage({ type: 'painted-read', sessionId, requestId: 'painted-read-1', ...query });
  return transportMessages.find((m) => m.type === 'painted-read-result' && m.requestId === 'painted-read-1');
}

test('painted-read: rows by document index, clamped to 500, served only inside [floor, top), another epoch answers state only', async () => {
  const id = freshId('read');
  const rows = 10;
  await svc.handleMessage({ type: 'create', sessionId: id, cols: 40, rows });
  try {
    await svc.handleMessage({ type: 'feed', sessionId: id, data: `\x1b[?1049h${scrollFrame(0, rows)}` });
    await settle();
    await scrollThrough(id, rows, 1, 700);
    const state = svc.getOrCreate(id).painted.state();
    assert.equal(state.top, 700);

    const some = await paintedRead(id, { epoch: state.epoch, from: 5, count: 3 });
    assert.equal(some.known, true);
    assert.deepEqual([some.epoch, some.top, some.pinned, some.floor, some.from], [state.epoch, 700, 0, 0, 5]);
    assert.equal(some.rows.length, 3);
    assert.match(some.rows[0], /scroller line 5$/);
    assert.match(some.rows[2], /scroller line 7$/);
    assert.equal(some.paintedAfter, null, 'no afterMs: no answer');

    const big = await paintedRead(id, { epoch: state.epoch, from: 0, count: 100000 });
    assert.equal(big.rows.length, 500, 'count is clamped to 500');
    assert.deepEqual([some.revision, some.breaks], [state.revision, state.breaks], 'the reply carries the revision and the breaks');
    const negative = await paintedRead(id, { epoch: state.epoch, from: -5, count: 3 });
    assert.deepEqual([negative.known, negative.from, negative.rows.length], [true, 0, 3], 'a negative from is accepted and served from the floor');
    const zero = await paintedRead(id, { epoch: state.epoch, from: 0, count: 0 });
    assert.equal(zero.rows.length, 1, 'count is at least 1');
    const junk = await paintedRead(id, { epoch: state.epoch, from: 'x', count: 'y' });
    assert.equal(junk.known, true);
    assert.equal(junk.rows.length, 1);

    const past = await paintedRead(id, { epoch: state.epoch, from: 690, count: 500 });
    assert.equal(past.from, 690);
    assert.equal(past.rows.length, 10, 'nothing at or beyond top');
    assert.match(past.rows[9], /scroller line 699$/);
    const beyond = await paintedRead(id, { epoch: state.epoch, from: 700, count: 5 });
    assert.deepEqual([beyond.known, beyond.from, beyond.rows], [true, 700, []]);

    const other = await paintedRead(id, { epoch: state.epoch + 1, from: 0, count: 5 });
    assert.deepEqual([other.known, other.epoch, other.top, other.from, other.rows], [true, state.epoch, 700, 700, []], 'another epoch: the current state, from = top, no rows');
  } finally {
    await svc.handleMessage({ type: 'destroy', sessionId: id });
  }
});

test('painted-read: a request below the floor is answered from the floor; afterMs answers paintedAfter; no mirror or no recorder is known: false', async () => {
  const id = freshId('floor');
  const rows = 10;
  await svc.handleMessage({ type: 'create', sessionId: id, cols: 40, rows });
  try {
    const entry = svc.getOrCreate(id);
    await entry.painted.close();
    entry.painted = createPaintedRowRecorder({ maxRows: MIRROR_FOREGROUND_ROWS });   // no store: a depth bound still discards rows, which is what puts a floor above 0
    await svc.handleMessage({ type: 'feed', sessionId: id, data: `\x1b[?1049h${scrollFrame(0, rows)}` });
    await settle();
    const beforeMs = Date.now() - 1;
    await scrollThrough(id, rows, 1, 30);
    entry.painted.setMaxRows(20);
    const state = entry.painted.state();
    assert.equal(state.floor, 10);
    const below = await paintedRead(id, { epoch: state.epoch, from: 0, count: 4 });
    assert.equal(below.from, 10, 'from is the first index actually returned');
    assert.equal(below.floor, 10);
    assert.match(below.rows[0], /scroller line 10$/);
    assert.equal(below.rows.length, 4);

    const after = await paintedRead(id, { epoch: state.epoch, from: 10, count: 1, afterMs: beforeMs });
    assert.equal(typeof after.paintedAfter, 'number');
    assert.ok(after.paintedAfter >= state.floor);
    assert.equal((await paintedRead(id, { epoch: state.epoch, from: 10, count: 1, afterMs: Date.now() + 60000 })).paintedAfter, null, 'nothing painted after a time in the future');
    assert.equal((await paintedRead(id, { epoch: state.epoch, from: 10, count: 1, afterMs: 'soon' })).paintedAfter, null, 'a non-numeric afterMs is ignored');

    entry.painted = null; // a recorder that was dropped after an error
    const dropped = await paintedRead(id, { epoch: 1, from: 0, count: 5 });
    assert.deepEqual([dropped.known, dropped.epoch, dropped.top, dropped.pinned, dropped.floor, dropped.from, dropped.rows, dropped.paintedAfter], [false, 0, 0, 0, 0, 0, [], null]);
  } finally {
    await svc.handleMessage({ type: 'destroy', sessionId: id });
  }
  const gone = await paintedRead(freshId('unknown'), { epoch: 1, from: 0, count: 5 });
  assert.deepEqual([gone.known, gone.top, gone.rows], [false, 0, []]);
  assert.equal(gone.requestId, 'painted-read-1');
});

test('painted-read: the reply for a session the host has no state for (headlessMissingReplies) has the same shape as the op', async () => {
  const { headlessMissingReplies } = require('../lib/headless-missing-reply');
  const [reply] = headlessMissingReplies({ type: 'painted-read', sessionId: 's', requestId: 'r', epoch: 1, from: 0, count: 5 });
  const unknown = await paintedRead(freshId('shape'), { epoch: 1, from: 0, count: 5 });
  assert.deepEqual(Object.keys(reply).sort(), Object.keys(unknown).sort());
  assert.deepEqual({ ...unknown, sessionId: 's', requestId: 'r' }, reply);
});

test('the service emitter carries the recorder state, and the rows a viewer lacks, on the frames it sends (readPainted wired)', async () => {
  const id = freshId('service-frames');
  const rows = 10;
  await svc.handleMessage({ type: 'create', sessionId: id, cols: 40, rows });
  const viewer = { clientId: 'service-frames-viewer', socketGeneration: 1 };
  try {
    await svc.handleMessage({ type: 'feed', sessionId: id, data: `\x1b[?1049h${scrollFrame(0, rows)}` });
    transportMessages.length = 0;
    await svc.handleMessage({ type: 'client-attached', sessionId: id, ...viewer });
    await svc.handleMessage({ type: 'set-viewing', sessionId: id, viewers: [viewer] }); // gaining the viewer keyframes once more
    const isFrame = (m) => m.type === 'frame';
    await waitFor(() => transportMessages.filter(isFrame).length >= 2, { intervalMs: 10, label: 'both keyframes' });
    const keyframe = transportMessages.filter(isFrame).pop();
    assert.equal(keyframe.keyframe, true);
    const { samples, ...paintedState } = keyframe.painted;
    assert.deepEqual(paintedState, { epoch: 1, top: 0, pinned: 0, floor: 0, revision: 0, breaks: [], below: 0 }); // The frame's painted field always carries `below`
    assert.ok(Number.isSafeInteger(samples) && samples > 0, `the recorder's observe count rides the frame`);
    await svc.handleMessage({ type: 'ack', sessionId: id, seq: keyframe.seq, ...viewer });
    transportMessages.length = 0;
    await svc.handleMessage({ type: 'feed', sessionId: id, data: scrollFrame(3, rows) });
    await waitFor(() => transportMessages.some((m) => m.type === 'frame'), { intervalMs: 10, label: 'delta' });
    const delta = transportMessages.find((m) => m.type === 'frame');
    assert.equal(delta.keyframe, false);
    assert.deepEqual([delta.painted.top, delta.painted.from], [3, 0]);
    assert.equal(delta.painted.rows.length, 3);
    assert.match(delta.painted.rows[2], /scroller line 2$/);
  } finally {
    await svc.handleMessage({ type: 'destroy', sessionId: id });
  }
});

// ---------------------------------------------------------------------------------------------------------------
// Probe (mouse-mode handoff): the mirror's parsed modes are readable without a browser, and every private-mode
// set/reset the parser sees is timelined (observe-only: xterm still applies the mode).
// ---------------------------------------------------------------------------------------------------------------
async function mirrorModesOf(sessionId) {
  transportMessages.length = 0;
  await svc.handleMessage({ type: 'mirror-status', sessionId, requestId: 'modes-status' });
  return transportMessages.find((m) => m.type === 'mirror-status-result' && m.requestId === 'modes-status').mirror;
}
const modeChanges = () => transportMessages.filter((m) => m.type === 'mirror-mode-change');

test('probe: mirror-status reports bufferType and the parsed mouse modes', async () => {
  const alt = freshId('modes-alt');
  const plain = freshId('modes-plain');
  await svc.handleMessage({ type: 'create', sessionId: alt, cols: 40, rows: 8 });
  await svc.handleMessage({ type: 'create', sessionId: plain, cols: 40, rows: 8 });
  try {
    await svc.handleMessage({ type: 'feed', sessionId: alt, data: '\x1b[?1049h\x1b[?1000h\x1b[?1002h\x1b[?1003h\x1b[?1006h' });
    await svc.handleMessage({ type: 'feed', sessionId: plain, data: 'hello\r\n' });
    const a = await mirrorModesOf(alt);
    assert.equal(a.bufferType, 'alternate');
    assert.equal(a.mouseTracking, 'any');
    assert.equal(a.mouseEncoding, 'sgr');
    assert.equal(a.cols, 40);
    assert.equal(a.rows, 8);
    const p = await mirrorModesOf(plain);
    assert.deepEqual([p.bufferType, p.mouseTracking, p.mouseEncoding], ['normal', 'none', 'x10']);
  } finally {
    await svc.handleMessage({ type: 'destroy', sessionId: alt });
    await svc.handleMessage({ type: 'destroy', sessionId: plain });
  }
});

test('probe: private-mode changes are timelined (live vs seed), coalesced and capped, and xterm still applies them', async () => {
  const id = freshId('modes-timeline');
  await svc.handleMessage({ type: 'create', sessionId: id, cols: 40, rows: 8 });
  try {
    transportMessages.length = 0;
    await svc.handleMessage({ type: 'feed', sessionId: id, data: '\x1b[?1049h\x1b[?1003h' });
    await waitFor(() => (modeChanges().length >= 1 ? true : null), { intervalMs: 10, label: 'first mode message' });
    await svc.handleMessage({ type: 'feed', sessionId: id, data: '\x1b[?1003l' });
    await waitFor(() => (modeChanges().length >= 2 ? true : null), { intervalMs: 10, label: 'second mode message' });
    const flat = modeChanges().flatMap((m) => m.changes);
    assert.deepEqual(flat.map((c) => [c.mode, c.set, c.seed]), [[1049, true, false], [1003, true, false], [1003, false, false]]);
    assert.equal(modeChanges()[0].sessionId, id);
    // xterm still ran its own handler: the alt buffer is active and any-motion tracking was reset by the `l`.
    assert.equal((await mirrorModesOf(id)).bufferType, 'alternate');
    assert.equal((await mirrorModesOf(id)).mouseTracking, 'none');
    await svc.handleMessage({ type: 'feed', sessionId: id, data: '\x1b[?1003h' });
    assert.equal((await mirrorModesOf(id)).mouseTracking, 'any', 'the set takes effect too');
  } finally {
    await svc.handleMessage({ type: 'destroy', sessionId: id });
  }
});

test('probe: the same bytes arriving as a seed feed are marked seed:true', async () => {
  const id = freshId('modes-seed');
  await svc.handleMessage({ type: 'create', sessionId: id, cols: 40, rows: 8 });
  try {
    transportMessages.length = 0;
    await svc.handleMessage({ type: 'feed', sessionId: id, data: '\x1b[?1049h\x1b[?1003h', seed: true });
    await waitFor(() => (modeChanges().length >= 1 ? true : null), { intervalMs: 10, label: 'seed mode message' });
    assert.deepEqual(modeChanges().flatMap((m) => m.changes).map((c) => [c.mode, c.set, c.seed]), [[1049, true, true], [1003, true, true]]);
  } finally {
    await svc.handleMessage({ type: 'destroy', sessionId: id });
  }
});

test('probe: 100 toggles inside one window produce at most 3 messages of at most 40 changes (fake clock, real parser)', async () => {
  const { Terminal } = require('@xterm/headless');
  const { attachMirrorModeProbe } = require('../lib/mirror-mode-probe');
  const term = new Terminal({ cols: 40, rows: 8, allowProposedApi: true });
  let clock = 1000; const timers = []; const posted = [];
  const probe = attachMirrorModeProbe(term, {
    sessionId: 'storm', isSeed: () => false, post: (m) => posted.push(m), now: () => clock,
    setTimer: (fn, ms) => { const t = { fn, at: clock + ms, unref() {} }; timers.push(t); return t; },
  });
  try {
    await new Promise((resolve) => term.write('\x1b[?1003h\x1b[?1003l'.repeat(50), resolve));
    // Fire whatever the probe armed, advancing the fake clock by each timer's delay, until it stops arming.
    for (let i = 0; i < 10 && timers.length; i += 1) { const t = timers.shift(); clock = Math.max(clock, t.at); t.fn(); }
    assert.ok(posted.length >= 1 && posted.length <= 3, `got ${posted.length} messages`);
    for (const m of posted) assert.ok(m.changes.length <= 40, `message carries ${m.changes.length} changes`);
    assert.equal(posted[0].changes.length, 40);
    assert.equal(posted[0].dropped, 60, 'the changes past the cap are counted, not silently lost');
    // A second burst inside 250 ms of the first post waits for the window; it is not posted early.
    await new Promise((resolve) => term.write('\x1b[?1003h', resolve));
    assert.equal(timers.length, 1);
    assert.equal(timers[0].at - clock, 250, 'the coalescing window is 250 ms');
  } finally {
    probe.dispose();
    term.dispose();
  }
});
