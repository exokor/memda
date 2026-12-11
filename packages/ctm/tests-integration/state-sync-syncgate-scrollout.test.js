'use strict';

// Regression coverage for the Codex "after-send garble":
//
// 1. SCROLL-OUT STALENESS: a viewport row that was OVERWRITTEN and then SCROLLED OUT within one
//    frame window pushed its STALE pre-overwrite content into the client's scrollback. The frame
//    body only addresses viewport rows, and the emitter diffs mirror-vs-acked-grid (it cannot see
//    client-side rows), so no later frame ever repaired it — the stranded "Working (Xs)…" status
//    line sat in the transcript until a full snapshot restore. Fix: cell-diff rewrites the rows
//    about to scroll out with their FINAL content (emitter fetches them from mirror scrollback)
//    before emitting the scroll, inside the same DEC-2026 atomic block.
//
// 2. MID-?2026 TORN FRAMES: a TUI wraps multi-step redraws in ?2026h…?2026l so no terminal ever
//    DISPLAYS the intermediates — but sync mode only defers rendering, and the mirror BUFFER
//    mutates chunk-by-chunk. The worker sampled the buffer after every chunk, shipping Codex's
//    torn mid-redraw states to the browser as legitimate frames. Fix: hold frame emission while
//    the mirror is inside a sync block (bounded by CTM_STATE_SYNC_SYNC_HOLD_MAX_MS so a stuck
//    block can never freeze a session).
//
// State-sync must be ENABLED (same pattern as headless-emit-clamp-frame):
//   CTM_STATE_SYNC=1 node --test tests/state-sync-syncgate-scrollout.test.js
//
// The flag default is applied inside a test.before() hook rather than at module top level so the
// mutation cannot leak into other files sharing a `node --test` process; test.after() restores it.

const test = require('node:test');
const assert = require('node:assert/strict');
const os = require('node:os');
const path = require('node:path');
const fs = require('node:fs');
const WebSocket = require('ws');
const { Terminal } = require('@xterm/headless');
const svc = require('../lib/headless-term-service');
const { computeAnsiPatch } = require('../lib/state-sync/cell-diff');
const { createFrameEmitter } = require('../lib/state-sync/frame-emitter');
const { startServer } = require('../tests/helpers/server-fixture');
const { waitFor, hangGuardMsFor } = require('../../../tools/wait-for');
// Every emitter call names the attached viewer.
const V = { clientId: 'v1', socketGeneration: 1 };
const { serializeRow } = require('../lib/state-sync/row-serializer');
const client = require('../public/js/state-sync-client');

let __originalCtmStateSync;
test.before(() => {
  __originalCtmStateSync = process.env.CTM_STATE_SYNC;
  if (process.env.CTM_STATE_SYNC !== '0') process.env.CTM_STATE_SYNC = '1';
});
test.after(() => {
  if (__originalCtmStateSync === undefined) delete process.env.CTM_STATE_SYNC;
  else process.env.CTM_STATE_SYNC = __originalCtmStateSync;
});

// The sync gate and its flush timers run on a MANUAL clock + timer queue injected through
// bindHeadlessTerminalService's seam. Global timers stay real -- @xterm/headless's
// term.write(data, cb) needs them -- so a step advances the manual clock only after the real
// event it depends on (an awaited feed = the xterm write callback, an awaited ack op).
// Start far from 0: a fresh entry's lastUserInputAt is 0, so the input-priority hold
// (100 ms since last input) must already be expired for sessions that never typed.
let clock = 1_000_000;
let timerSeq = 0;
const timers = [];
const setTimer = (fn, ms) => {
  const t = { fn, at: clock + Math.max(0, Number(ms) || 0), seq: ++timerSeq, cleared: false };
  timers.push(t);
  return t;
};
const clearTimer = (t) => { if (t && typeof t === 'object' && 'cleared' in t) t.cleared = true; };
// Advance the manual clock by `ms`, firing every due timer in (at, seq) order -- including
// timers a firing timer arms, when they also fall due inside the window.
function runDue(ms) {
  const target = clock + ms;
  for (;;) {
    let next = null;
    for (const t of timers) {
      if (t.cleared || t.at > target) continue;
      if (!next || t.at < next.at || (t.at === next.at && t.seq < next.seq)) next = t;
    }
    if (!next) break;
    timers.splice(timers.indexOf(next), 1);
    clock = Math.max(clock, next.at);
    next.fn();
  }
  for (let i = timers.length - 1; i >= 0; i--) if (timers[i].cleared) timers.splice(i, 1);
  clock = target;
}

const frames = [];
const pendingAcks = [];
// Auto-ack every frame (a real browser client acks after applying) so the emitter's diff base
// advances and incremental frames keep flowing — this also exercises the mid-sync ack hold path.
svc.bindHeadlessTerminalService({ now: () => clock, setTimer, clearTimer, postMessage: (m) => {
  if (m && m.type === 'frame') {
    frames.push(m);
    // Ack AS the delivery the frame was sent to (a viewer is a clientId+generation).
    pendingAcks.push(svc.handleMessage({ type: 'ack', sessionId: m.sessionId, seq: m.seq, clientId: m.targetClientId, socketGeneration: m.targetSocketGeneration }));
  }
} });
// Await every ack op posted so far (and any an ack's catch-up frame posts in turn).
async function drainAcks() {
  while (pendingAcks.length) await pendingAcks.shift();
}
// Was a 350 ms real sleep: now every queued ack lands, then the manual clock passes every
// settle/max-wait/sync-settle window (all <= 50 ms) and the fired emits' acks land too.
async function settle() {
  await drainAcks();
  runDue(350);
  await drainAcks();
}
const writeTerm = (term, data) => new Promise((resolve) => term.write(data, resolve));
function visibleLines(term) {
  const buf = term.buffer.active;
  const out = [];
  for (let r = 0; r < term.rows; r++) {
    const line = buf.getLine(buf.baseY + r);
    out.push(line ? line.translateToString(true) : '');
  }
  return out;
}
function scrollbackLines(term) {
  const buf = term.buffer.active;
  const out = [];
  for (let r = 0; r < buf.baseY; r++) {
    const line = buf.getLine(r);
    out.push(line ? line.translateToString(true) : '');
  }
  return out;
}

// ── 1. cell-diff: scroll-out reconciliation ────────────────────────────────────────────────

test('cell-diff: rows about to scroll out are rewritten with their FINAL content first', () => {
  const prev = { cols: 20, rows: 4, baseRow: 10, rowAnsi: ['Working (5s)', 'B', 'C', 'D'] };
  const next = { cols: 20, rows: 4, baseRow: 12, rowAnsi: ['C', 'D', 'new-1', 'new-2'] };
  const { ansi } = computeAnsiPatch(prev, next, { scrolledOutRows: ['final-A', 'B'] });
  // Row 1 changed (Working → final-A): rewritten BEFORE the scroll. Row 2 (B) unchanged: skipped.
  const scrollAt = ansi.indexOf('\x1b[4;1H\n\n');
  const fixAt = ansi.indexOf('\x1b[1;1H\x1b[0m\x1b[2Kfinal-A');
  assert.ok(fixAt >= 0, 'stale scroll-out row gets one final rewrite');
  assert.ok(scrollAt > fixAt, 'the rewrite happens BEFORE the scroll flushes it into scrollback');
  assert.ok(!ansi.includes('\x1b[2;1H\x1b[0m\x1b[2KB'), 'an unchanged scroll-out row is not rewritten');
});

test('cell-diff: missing or length-mismatched scrolledOutRows degrades to the old behavior', () => {
  const prev = { cols: 20, rows: 4, baseRow: 10, rowAnsi: ['A', 'B', 'C', 'D'] };
  const next = { cols: 20, rows: 4, baseRow: 12, rowAnsi: ['C', 'D', 'E', 'F'] };
  const plain = computeAnsiPatch(prev, next).ansi;
  assert.equal(computeAnsiPatch(prev, next, {}).ansi, plain);
  assert.equal(computeAnsiPatch(prev, next, { scrolledOutRows: ['only-one'] }).ansi, plain, 'wrong length ignored');
  assert.ok(plain.startsWith('\x1b[?2026h\x1b[4;1H\n\n'), 'old format preserved');
});

test('cell-diff: burst scroll streams scrolled-out rows into client scrollback before repaint', async () => {
  const cli = new Terminal({ cols: 40, rows: 3, scrollback: 50, allowProposedApi: true });
  await writeTerm(cli, 'old-0\r\nold-1\r\nold-2');
  const prev = { cols: 40, rows: 3, baseRow: 0, rowAnsi: ['old-0', 'old-1', 'old-2'] };
  const next = { cols: 40, rows: 3, baseRow: 5, rowAnsi: ['new-5', 'new-6', 'new-7'] };
  const { ansi } = computeAnsiPatch(prev, next, { scrolledOutRows: ['row-0', 'row-1', 'row-2', 'row-3', 'row-4'] });
  await writeTerm(cli, ansi);
  assert.deepEqual(scrollbackLines(cli).slice(-5), ['row-0', 'row-1', 'row-2', 'row-3', 'row-4']);
  assert.deepEqual(visibleLines(cli), ['new-5', 'new-6', 'new-7']);
});

test('cell-diff: row-count change streams scrolled rows and repaints viewport', async () => {
  const cli = new Terminal({ cols: 40, rows: 4, scrollback: 50, allowProposedApi: true });
  await writeTerm(cli, 'p0\r\np1\r\np2\r\np3');
  const prev = { cols: 40, rows: 3, baseRow: 20, rowAnsi: ['p0', 'p1', 'p2'] };
  const next = { cols: 40, rows: 4, baseRow: 22, rowAnsi: ['n0', 'n1', 'n2', 'n3'] };
  const { ansi } = computeAnsiPatch(prev, next, { scrolledOutRows: ['row-20', 'row-21'] });
  await writeTerm(cli, ansi);
  assert.deepEqual(scrollbackLines(cli).slice(-2), ['row-20', 'row-21']);
  assert.deepEqual(visibleLines(cli), ['n0', 'n1', 'n2', 'n3']);
});

test('cell-diff: capped burst emits visible elision before streamed tail rows', async () => {
  const cli = new Terminal({ cols: 80, rows: 3, scrollback: 50, allowProposedApi: true });
  await writeTerm(cli, 'old-0\r\nold-1\r\nold-2');
  const prev = { cols: 80, rows: 3, baseRow: 0, rowAnsi: ['old-0', 'old-1', 'old-2'] };
  const next = { cols: 80, rows: 3, baseRow: 8, rowAnsi: ['new-8', 'new-9', 'new-10'] };
  const { ansi } = computeAnsiPatch(prev, next, { scrolledOutRows: ['row-6', 'row-7'], scrolledOutElidedCount: 6 });
  await writeTerm(cli, ansi);
  const tail = scrollbackLines(cli).slice(-3);
  assert.match(tail[0], /6 rows elided/);
  assert.deepEqual(tail.slice(1), ['row-6', 'row-7']);
  assert.deepEqual(visibleLines(cli), ['new-8', 'new-9', 'new-10']);
});

test('cell-diff: burst scroll replay preserves every recovered row in xterm scrollback', async () => {
  const COLS = 20, ROWS = 3;
  const cli = new Terminal({ cols: COLS, rows: ROWS, scrollback: 20, allowProposedApi: true });
  const write = (term, d) => new Promise((r) => term.write(d, r));
  const prev = { cols: COLS, rows: ROWS, baseRow: 0, rowAnsi: ['a', 'b', 'c'] };
  const next = { cols: COLS, rows: ROWS, baseRow: 3, rowAnsi: ['x', 'y', 'z'] };

  await write(cli, computeAnsiPatch({ rowAnsi: [] }, prev).ansi);
  await write(cli, computeAnsiPatch(prev, next, { scrolledOutRows: ['a', 'b', 'c'] }).ansi);

  const buf = cli.buffer.active;
  assert.equal(buf.baseY, 3, 'client scrolled by the burst delta');
  assert.equal(buf.getLine(0).translateToString(true), 'a', 'row a reached scrollback');
  assert.equal(buf.getLine(1).translateToString(true), 'b', 'row b reached scrollback');
  assert.equal(buf.getLine(2).translateToString(true), 'c', 'row c reached scrollback');
  assert.equal(buf.getLine(buf.baseY).translateToString(true), 'x', 'final viewport row 1 repainted');
  assert.equal(buf.getLine(buf.baseY + 2).translateToString(true), 'z', 'final viewport row 3 repainted');
});

// ── 2. emitter: scrolled-out rows are fetched for every positive scroll delta ───────────────

test('emitter: extractScrolledOutRows is consulted on a partial scroll and its content ships', () => {
  const grids = [
    { cols: 10, rows: 3, baseRow: 0, rowAnsi: ['stale', 'b', 'c'], cursor: { row: 3, col: 1 } },
    { cols: 10, rows: 3, baseRow: 2, rowAnsi: ['c', 'd', 'e'], cursor: { row: 3, col: 1 } },
  ];
  let gi = 0;
  const calls = [];
  const sent = [];
  const em = createFrameEmitter({
    send: (id, msg) => sent.push(msg),
    extractGrid: () => grids[Math.min(gi, grids.length - 1)],
    extractScrolledOutRows: (id, start, count) => { calls.push([start, count]); return ['FINAL', 'b']; },
    now: () => 1_000_000 + gi * 1000,
    frameOpts: { minIntervalMs: 0, maxIntervalMs: 0 },
  });
  em.noteClientAttached('s', 'v1', { socketGeneration: 1 }); // the attach keyframe; prev is EMPTY — must NOT consult scroll-out
  em.onAck('s', sent[0].seq, V);
  gi = 1;
  em.onMirrorUpdated('s', { bypassRate: true }); // partial scroll (+2 over 3 rows)
  assert.deepEqual(calls, [[0, 2]], 'fetched exactly the scrolled-out rows [prevBase, prevBase+delta)');
  const patch = sent[1].ansiPatch;
  assert.ok(patch.includes('FINAL'), 'final content of the changed scroll-out row ships in the frame');
});

test('emitter: capped burst fetches the scroll-out tail and marks elision', () => {
  const grids = [
    { cols: 10, rows: 3, baseRow: 0, rowAnsi: ['a', 'b', 'c'], cursor: { row: 3, col: 1 } },
    { cols: 10, rows: 3, baseRow: 8, rowAnsi: ['i', 'j', 'k'], cursor: { row: 3, col: 1 } },
  ];
  let gi = 0;
  const calls = [];
  const sent = [];
  const em = createFrameEmitter({
    send: (id, msg) => sent.push(msg),
    extractGrid: () => grids[Math.min(gi, grids.length - 1)],
    extractScrolledOutRows: (id, start, count) => { calls.push([start, count]); return ['row-5', 'row-6', 'row-7']; },
    now: () => 1_000_000 + gi * 1000,
    frameOpts: { minIntervalMs: 0, maxIntervalMs: 0 },
    scrollOutMax: 3,
  });
  em.noteClientAttached('s', 'v1', { socketGeneration: 1 }); // the attach keyframe
  em.onAck('s', sent[0].seq, V);
  gi = 1;
  em.onMirrorUpdated('s', { bypassRate: true });
  assert.deepEqual(calls, [[5, 3]], 'only the bounded tail of the burst is fetched');
  assert.ok(sent[1].ansiPatch.includes('5 rows elided'), 'the dropped prefix is visible in scrollback');
  assert.ok(sent[1].ansiPatch.includes('row-5'));
  assert.ok(sent[1].ansiPatch.includes('row-7'));
});

test('emitter: burst scroll fetch failure emits visible elision instead of silent loss', () => {
  const grids = [
    { cols: 10, rows: 3, baseRow: 0, rowAnsi: ['a', 'b', 'c'], cursor: { row: 3, col: 1 } },
    { cols: 10, rows: 3, baseRow: 8, rowAnsi: ['i', 'j', 'k'], cursor: { row: 3, col: 1 } },
  ];
  let gi = 0;
  const calls = [];
  const sent = [];
  const em = createFrameEmitter({
    send: (id, msg) => sent.push(msg),
    extractGrid: () => grids[Math.min(gi, grids.length - 1)],
    extractScrolledOutRows: (id, start, count) => { calls.push([start, count]); return null; },
    now: () => 1_000_000 + gi * 1000,
    frameOpts: { minIntervalMs: 0, maxIntervalMs: 0 },
    scrollOutMax: 3,
  });
  em.noteClientAttached('s', 'v1', { socketGeneration: 1 }); // the attach keyframe
  em.onAck('s', sent[0].seq, V);
  gi = 1;
  em.onMirrorUpdated('s', { bypassRate: true });
  assert.deepEqual(calls, [[5, 3]], 'tries the bounded mirror tail first');
  assert.ok(sent[1].ansiPatch.includes('8 rows elided'), 'failed burst extraction is explicit, not silent');
});

// onAck's `holdCatchUp` plumbing
// (holding a dirty catch-up back for a mid ?2026-block re-arm) is deleted along with the rest of
// the interactive-supersession lane -- an ack for the in-flight seq now unconditionally flushes
// one dirty catch-up immediately, per the plain "ack(seq): ... if dirty emit one catch-up" rule.
test('emitter: onAck flushes the dirty catch-up immediately (no holdCatchUp lane any more)', () => {
  const sent = [];
  let grid = { cols: 10, rows: 2, baseRow: 0, rowAnsi: ['a', 'b'], cursor: { row: 1, col: 1 } };
  const em = createFrameEmitter({
    send: (id, msg) => sent.push(msg),
    extractGrid: () => grid,
    now: () => 1_000_000,
    frameOpts: { minIntervalMs: 0, maxIntervalMs: 0 },
  });
  const live = grid;
  grid = { cols: 10, rows: 2, baseRow: 0, rowAnsi: ['', ''], cursor: { row: 1, col: 1 } };
  em.noteClientAttached('s', 'v1', { socketGeneration: 1 }); // attach against a blank pre-grid (holds, no frame)
  grid = live;
  em.onMirrorUpdated('s', { bypassRate: true });
  assert.equal(sent.length, 1);
  grid = { cols: 10, rows: 2, baseRow: 0, rowAnsi: ['a', 'CHANGED'], cursor: { row: 1, col: 1 } };
  em.onMirrorUpdated('s', { bypassRate: true }); // in flight → dirty
  em.onAck('s', sent[0].seq, V);
  assert.equal(sent.length, 2, 'the dirty catch-up ships as part of the ack itself');
  assert.ok(sent[1].ansiPatch.includes('CHANGED'));
});

// ── 3. distilled live repro: overwrite + scroll in one frame window ────────────────────────

test('e2e: a status row overwritten-then-scrolled lands in client scrollback with FINAL content', async () => {
  const COLS = 40, ROWS = 5;
  const id = 'scrollout-e2e';
  const entry = svc.getOrCreate(id, COLS, ROWS);
  const mirror = entry.term;
  const cli = new Terminal({ cols: COLS, rows: ROWS, scrollback: 100, allowProposedApi: true });
  const write = (term, d) => new Promise((r) => term.write(d, r));

  const outbox = [];
  const em = createFrameEmitter({
    send: (sid, msg) => outbox.push(msg),
    extractGrid: (sid) => svc.extractGrid(sid, { scrollbackRows: 0 }),
    extractScrolledOutRows: (sid, start, count) => {
      const buf = mirror.buffer.active;
      if (start < 0 || start + count > buf.length) return null;
      const out = [];
      for (let r = start; r < start + count; r++) out.push(serializeRow(buf.getLine(r), COLS));
      return out;
    },
    now: Date.now,
    frameOpts: { minIntervalMs: 0, maxIntervalMs: 0 },
  });
  const session = {};
  // 0.9.33 timing: the ack fires synchronously at write issue, ahead of the real xterm write
  // actually landing -- so advancing the delivery loop on the ack (as production does, to keep
  // the emitter's one-frame-in-flight pipeline moving) is no longer proof the previous frame's
  // content is in the buffer yet. Track each frame's `onRendered` completion separately and await
  // every one of them before reading final buffer state below.
  const renderedDone = [];
  const deliverAll = async () => {
    while (outbox.length) {
      const frame = outbox.shift();
      let resolveRendered;
      renderedDone.push(new Promise((res) => { resolveRendered = res; }));
      await new Promise((resolve) => {
        const action = client.applyFrame(session, cli, frame, {
          sendAck: (seq) => {
            em.onAck(id, seq, V);
            resolve();
          },
          requestKeyframe: () => {
            em.onKeyframeReq(id, { ...V });
            resolve();
          },
          onRendered: () => resolveRendered(),
        });
        if (action === 'ignore') { resolve(); resolveRendered(); }
        else if (action === 'request-keyframe') resolveRendered();
      });
    }
    await Promise.all(renderedDone);
  };

  // Turn state: transcript + Working spinner row + composer at the bottom.
  await write(mirror, 'transcript 1\r\ntranscript 2\r\nWorking (5s) . esc to interrupt\r\n> composer\x1b[5;1Hfooter');
  em.noteClientAttached(id, 'v1', { socketGeneration: 1 }); // the viewer's own first keyframe
  await deliverAll();

  // Prompt-send redraw IN ONE FRAME WINDOW: erase the Working row, write new transcript lines
  // (scrolls by 2), repaint the UI below. The Working row is overwritten AND scrolled out
  // before the next frame samples the mirror.
  await write(mirror, '\x1b[3;1H\x1b[0Jtranscript 3\r\ntranscript 4\r\ntranscript 5\r\nWorking (6s)\x1b[5;1H> composer\x1b[5;20Hfooter');
  em.onMirrorUpdated(id, { bypassRate: true });
  await deliverAll();

  const mbuf = mirror.buffer.active;
  const cbuf = cli.buffer.active;
  assert.equal(cbuf.baseY, mbuf.baseY, 'client scrolled exactly as much as the mirror');
  for (let r = 0; r < mbuf.baseY; r++) {
    const m = mbuf.getLine(r).translateToString(true);
    const c = cbuf.getLine(r).translateToString(true);
    assert.equal(c, m, `scrollback row ${r} parity`);
    assert.ok(!/Working \(5s\)/.test(c), `stale Working row must not survive in client scrollback (row ${r})`);
  }
  svc.handleMessage({ type: 'destroy', sessionId: id });
});

// ── 4. service-level DEC-2026 gate ─────────────────────────────────────────────────────────

let emitterProbeSequence = 0;
async function emitterIsLive() {
  const id = `sg-probe-${++emitterProbeSequence}`;
  frames.length = 0;
  await svc.handleMessage({ type: 'create', sessionId: id, cols: 20, rows: 5 });
  await svc.handleMessage({ type: 'set-viewing', sessionId: id, viewers: [{ clientId: 'sg-viewer', socketGeneration: 1 }] }); // the viewer set, not the deleted set-visibility no-op
  await svc.handleMessage({ type: 'feed', sessionId: id, data: 'probe content here\r\n> ' });
  await settle();
  const live = frames.length > 0;
  await svc.handleMessage({ type: 'destroy', sessionId: id });
  return live;
}

test('sync gate: no frame ships while the mirror sits inside a ?2026 block; the ?2026l chunk ships clean', async (t) => {
  if (!(await emitterIsLive())) {
    return t.skip('state-sync emitter inert (env-guard CTM_STATE_SYNC=0) — run standalone with CTM_STATE_SYNC=1');
  }
  const id = 'sg-torn';
  await svc.handleMessage({ type: 'create', sessionId: id, cols: 30, rows: 5 });
  await svc.handleMessage({ type: 'set-viewing', sessionId: id, viewers: [{ clientId: 'sg-viewer', socketGeneration: 1 }] }); // the viewer set, not the deleted set-visibility no-op
  await svc.handleMessage({ type: 'feed', sessionId: id, data: 'settled base\r\n> ' });
  await settle();

  // Chunk 1: sync block OPENS with a torn intermediate (old status scrolled, not yet cleaned).
  frames.length = 0;
  await svc.handleMessage({ type: 'feed', sessionId: id, data: '\x1b[?2026h\x1b[1;1H\x1b[2KTORN-INTERMEDIATE' });
  runDue(250); // well past the 40 ms sync settle (the emit is attempted + refused), still inside the 400ms sync-hold cap
  assert.equal(frames.length, 0, 'torn mid-sync state must not ship as a frame');

  // Chunk 2: the redraw completes and the block CLOSES.
  await svc.handleMessage({ type: 'feed', sessionId: id, data: '\x1b[1;1H\x1b[2KFINAL-STATE\x1b[?2026l' });
  await settle();
  assert.ok(frames.length >= 1, 'clean settled frame ships after ?2026l');
  const all = frames.map((f) => f.ansiPatch).join('');
  assert.ok(all.includes('FINAL-STATE'), 'the shipped frame carries the final state');
  assert.ok(!all.includes('TORN-INTERMEDIATE'), 'the torn intermediate never reached the client');
});

test('sync gate: completed frames coalesce at the stable boundary before the next frame opens', async (t) => {
  if (!(await emitterIsLive())) {
    return t.skip('state-sync emitter inert — run standalone with CTM_STATE_SYNC=1');
  }
  const id = 'sg-continuous';
  await svc.handleMessage({ type: 'create', sessionId: id, cols: 30, rows: 5 });
  await svc.handleMessage({ type: 'set-viewing', sessionId: id, viewers: [{ clientId: 'sg-viewer', socketGeneration: 1 }] }); // the viewer set, not the deleted set-visibility no-op
  await svc.handleMessage({ type: 'feed', sessionId: id, data: 'settled base\r\n> ' });
  await settle();

  frames.length = 0;
  await svc.handleMessage({
    type: 'feed',
    sessionId: id,
    data: '\x1b[?2026h\x1b[1;1H\x1b[2KATOMIC-COMPLETE\x1b[?2026l',
  });
  assert.equal(frames.length, 0, 'stable close is admitted through the bounded coalescer');
  runDue(25); // past the 8 ms trailing settle
  assert.ok(frames.length >= 1, 'completed sync frame emits within the interactive deadline');

  const beforeOpen = frames.length;
  await svc.handleMessage({
    type: 'feed',
    sessionId: id,
    data: '\x1b[?2026h\x1b[1;1H\x1b[2KNEXT-TORN',
  });
  // Past the 40 ms sync settle, so the emit is ATTEMPTED and refused by the hold (not merely not
  // yet due), and still inside the 400 ms cap.
  runDue(200);
  await drainAcks();
  assert.equal(frames.length, beforeOpen, 'the following torn frame remains held');
  await svc.handleMessage({ type: 'destroy', sessionId: id });
});

test('sync gate: input-correlated closes retain the interactive deadline during output flood', async (t) => {
  if (!(await emitterIsLive())) {
    return t.skip('state-sync emitter inert — run standalone with CTM_STATE_SYNC=1');
  }
  const id = 'sg-interactive-flood';
  await svc.handleMessage({ type: 'create', sessionId: id, cols: 40, rows: 5 });
  await svc.handleMessage({ type: 'set-viewing', sessionId: id, viewers: [{ clientId: 'sg-viewer', socketGeneration: 1 }] }); // the viewer set, not the deleted set-visibility no-op
  await svc.handleMessage({ type: 'feed', sessionId: id, data: 'settled base\r\n> ' });
  await settle();

  frames.length = 0;
  await svc.handleMessage({ type: 'note-input', sessionId: id, inputSeq: 1 });
  await svc.handleMessage({
    type: 'feed',
    sessionId: id,
    data: `${'x'.repeat(17_000)}\x1b[?2026h\x1b[4;1HINPUT:a\x1b[?2026l`,
  });
  assert.equal(frames.length, 0, 'the close does not bypass coalescing synchronously');
  runDue(40); // the 32 ms interactive max-wait, short of the 50 ms flood ceiling
  assert.ok(frames.some(frame => Number(frame.echoedThroughSeq) === 1),
    'input-correlated state publishes before the 50 ms flood ceiling');
  await drainAcks();
  await svc.handleMessage({ type: 'destroy', sessionId: id });
});

test('sync gate: unrelated refreshes coalesce behind a bounded recent-input hold', async (t) => {
  if (!(await emitterIsLive())) {
    return t.skip('state-sync emitter inert — run standalone with CTM_STATE_SYNC=1');
  }
  const id = 'sg-input-priority-hold';
  await svc.handleMessage({ type: 'create', sessionId: id, cols: 40, rows: 5 });
  await svc.handleMessage({ type: 'set-viewing', sessionId: id, viewers: [{ clientId: 'sg-viewer', socketGeneration: 1 }] }); // the viewer set, not the deleted set-visibility no-op
  await svc.handleMessage({ type: 'feed', sessionId: id, data: 'settled base\r\n> ' });
  await settle();

  await svc.handleMessage({ type: 'note-input', sessionId: id, inputSeq: 1 });
  await svc.handleMessage({
    type: 'feed',
    sessionId: id,
    data: '\x1b[?2026h\x1b[4;1HINPUT:a\x1b[?2026l',
  });
  runDue(40); // the 32 ms interactive max-wait
  assert.ok(frames.some(frame => Number(frame.echoedThroughSeq) === 1), 'interactive revision ships first');
  await drainAcks();

  frames.length = 0;
  await svc.handleMessage({
    type: 'feed',
    sessionId: id,
    data: '\x1b[?2026h\x1b[2;1HBACKGROUND-REFRESH\x1b[?2026l',
  });
  runDue(25); // past the 8 ms settle, inside the 100 ms input-priority hold (40 ms of it spent above)
  assert.equal(frames.length, 0, 'non-input refresh does not create a competing repaint during typing');
  runDue(120); // past the hold
  assert.ok(frames.some(frame => frame.ansiPatch.includes('BACKGROUND-REFRESH')),
    'latest unrelated output catches up after the bounded input hold');
  await drainAcks();
  await svc.handleMessage({ type: 'destroy', sessionId: id });
});

test('plain stream: max-wait expiry publishes in the current turn instead of rearming zero-delay', async (t) => {
  if (!(await emitterIsLive())) {
    return t.skip('state-sync emitter inert — run standalone with CTM_STATE_SYNC=1');
  }
  const id = 'plain-max-wait';
  await svc.handleMessage({ type: 'create', sessionId: id, cols: 30, rows: 5 });
  await svc.handleMessage({ type: 'set-viewing', sessionId: id, viewers: [{ clientId: 'sg-viewer', socketGeneration: 1 }] }); // the viewer set, not the deleted set-visibility no-op

  frames.length = 0;
  await svc.handleMessage({ type: 'feed', sessionId: id, data: 'FIRST-PENDING' });
  // Was a 75 ms busy-wait: time passes but the timer phase never runs. Model exactly that --
  // move the manual clock past the 16 ms max-wait WITHOUT firing the armed settle timer.
  clock += 75;
  await svc.handleMessage({ type: 'feed', sessionId: id, data: '-LATEST' });
  assert.ok(frames.length >= 1, 'expired max-wait emits without another timer turn');
  await drainAcks();
  await svc.handleMessage({ type: 'destroy', sessionId: id });
});

test('sync gate: a stuck ?2026 block is force-closed before its accumulated state is published', async (t) => {
  if (!(await emitterIsLive())) {
    return t.skip('state-sync emitter inert — run standalone with CTM_STATE_SYNC=1');
  }
  const id = 'sg-stuck';
  await svc.handleMessage({ type: 'create', sessionId: id, cols: 30, rows: 5 });
  await svc.handleMessage({ type: 'set-viewing', sessionId: id, viewers: [{ clientId: 'sg-viewer', socketGeneration: 1 }] }); // the viewer set, not the deleted set-visibility no-op
  await svc.handleMessage({ type: 'feed', sessionId: id, data: 'settled base\r\n> ' });
  await settle();

  frames.length = 0;
  await svc.handleMessage({ type: 'feed', sessionId: id, data: '\x1b[?2026h\x1b[1;1H\x1b[2KSTUCK-BLOCK-CONTENT' });
  const entry = svc.getOrCreate(id);
  // The hold opens at the first refused emit (the 40 ms sync settle), so its 400ms cap expires
  // at ~+456 on the 16 ms retry cadence; there the retry issues the force-close write.
  runDue(500);
  assert.equal(frames.length, 0, 'nothing ships while the abandoned block is still open');
  assert.equal(entry._syncForceClosePending, true, 'the hold cap issued the mirror force-close');
  // The force-close is a REAL xterm write; its callback re-arms the held emit on the manual queue.
  await waitFor(() => entry._syncForceClosePending === false, { label: 'force-close ?2026l applied to the mirror' });
  runDue(50); // the 16 ms held-emit retry
  await drainAcks();
  assert.ok(frames.length >= 1, 'frames resume after the worker closes the abandoned envelope');
  assert.ok(frames.map((f) => f.ansiPatch).join('').includes('STUCK-BLOCK-CONTENT'));
  assert.equal(svc.getOrCreate(id).term.modes.synchronizedOutputMode, false,
    'the mirror is never sampled while DEC-2026 remains open');
});

// ── The injectable clock is an OPTION; the production sync-gate defaults stand.
test('sync gate: production default hold cap, retry, and input max-wait are unchanged', (t) => {
  const envs = ['CTM_STATE_SYNC_SYNC_HOLD_MAX_MS', 'CTM_STATE_SYNC_INPUT_MAX_WAIT_MS', 'CTM_STATE_SYNC_INPUT_SETTLE_MS'];
  const setEnv = envs.filter((name) => process.env[name] !== undefined);
  if (setEnv.length) return t.skip(`defaults are read at module load; unset ${setEnv.join(', ')} to pin them`);
  const { STATE_SYNC_SYNC_HOLD_MAX_MS, STATE_SYNC_SYNC_HOLD_RETRY_MS, STATE_SYNC_INPUT_MAX_WAIT_MS } = svc._internals;
  assert.equal(STATE_SYNC_SYNC_HOLD_MAX_MS, 400);
  assert.equal(STATE_SYNC_SYNC_HOLD_RETRY_MS, 16);
  assert.equal(STATE_SYNC_INPUT_MAX_WAIT_MS, 32);
});

// ── a real
// server fixture, two sessions each producing continuous output, a client that acks slowly (a
// "behind" viewer) and flips its declared view between the two sessions rapidly. Asserts the
// frame channel's admission bypass holds under load: the socket is never closed for
// backpressure, and every switch-in still receives a fresh frame -- the one-frame-in-flight
// emitter (unchanged) is the only backpressure mechanism now, not send admission.
test('200 alternating view activations under a slow-acking client -- viewing stays correct, the socket never closes, every switch-in gets a frame', async (t) => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-syncgate-flip-'));
  let server = null;
  let ws = null;
  try {
    server = await startServer({ dataDir, readyTimeoutMs: hangGuardMsFor(__filename) });
    ws = new WebSocket(server.url.replace('http://', 'ws://'));
    const messages = [];
    let closed = false;
    let closeInfo = null;
    ws.on('message', (raw) => {
      try { messages.push(JSON.parse(raw.toString())); } catch { /* expected: non-JSON control frame, ignore */ }
    });
    ws.on('close', (code, reason) => { closed = true; closeInfo = { code, reason: String(reason || '') }; });
    await new Promise((resolve, reject) => {
      ws.once('open', resolve);
      ws.once('error', reject);
    });

    await waitFor(() => messages.some((m) => m.type === 'hello'), { label: 'hello' });
    const hello = messages.find((m) => m.type === 'hello');
    ws.send(JSON.stringify({
      type: 'client-info',
      terminalProtocol: Number(hello.terminalProtocol),
      assetEpoch: String(hello.appVersion?.assetEpoch || ''),
      surface: 'state-sync-syncgate-flip',
    }));

    // Two sessions, each a shell loop producing continuous output -- a real PTY, real frames.
    const sessionIds = [];
    for (const suffix of ['a', 'b']) {
      const id = `flip-${suffix}-${Date.now().toString(36)}`;
      sessionIds.push(id);
      ws.send(JSON.stringify({
        type: 'create', id, label: `session ${suffix}`,
        cmd: '/bin/sh',
        args: ['-c', "while true; do head -c 200 /dev/urandom | base64; sleep 0.02; done"],
        cwd: dataDir,
      }));
    }
    await waitFor(() => sessionIds.every((id) => messages.some((m) => m.type === 'created' && m.id === id)),
      { label: 'both sessions created' });

    // A slow-acking client (its ack is delayed 2 s) -- every frame is
    // acked, but only after a 2s delay, well past what the old sustainedBehindMs/stream-high-
    // water admission ladder would have hard-closed for. Proves the frame channel no longer
    // cares: the frame channel bypasses admission entirely, so a slow ack can only ever delay the NEXT
    // frame for that (socket, session) via the one-in-flight emitter -- it can never close the
    // socket or drop a frame outright.
    let frameCount = { [sessionIds[0]]: 0, [sessionIds[1]]: 0 };
    let deferredDispositions = 0;
    ws.on('message', (raw) => {
      let msg;
      try { msg = JSON.parse(raw.toString()); } catch { return; }
      if (msg.type !== 'frame' || !sessionIds.includes(msg.id)) return;
      frameCount[msg.id] += 1;
      if (msg.disposition === 'deferred') deferredDispositions += 1;
      setTimeout(() => {
        if (ws.readyState === WebSocket.OPEN) {
          ws.send(JSON.stringify({ type: 'ack', id: msg.id, seq: msg.seq, gridRevision: msg.gridRevision || 0 }));
        }
      }, 2_000);
    });

    const ACTIVATIONS = 200;
    // Kept on purpose -- this pacing is the SCENARIO, not a verdict.
    // 200 * 50ms ~= 10s spans several 2 s ack delays, so delayed acks land while the flips continue;
    // without it the loop can finish before the first ack ever returns and stops exercising a
    // "behind" viewer, which is the coverage this test exists for.
    const INTERVAL_MS = 50; // 200 * 50ms ~= 10s
    for (let i = 0; i < ACTIVATIONS; i += 1) {
      const activeId = sessionIds[i % 2];
      const beforeCount = frameCount[activeId];
      // A single declared session at a time -- every flip is a real gain/loss, so
      // _viewGainId's 'set-viewing' worker push forces a fresh keyframe on EVERY activation,
      // independent of the 2s-delayed ack above (a gained viewer's in-flight slot is new).
      ws.send(JSON.stringify({ type: 'view', ids: [activeId], activeId, reason: 'flip' }));
      // Every switch-in receives a keyframe. The assertion is "delivery never stalls",
      // not an RTT bound, so the wait carries no deadline of its own -- only the tier hang guard
      // (tools/wait-for.js) -- and a contended host can never turn load into a verdict.
      await waitFor(() => frameCount[activeId] > beforeCount, { intervalMs: 10, label: `frame for ${activeId} after activation ${i}` });
      assert.equal(closed, false, `socket must never close (activation ${i}, close=${JSON.stringify(closeInfo)})`);
      await new Promise((resolve) => setTimeout(resolve, INTERVAL_MS)); /* timing-keep: the 2 s ack delay only straddles the flips because of this cadence */
    }

    assert.equal(closed, false, 'the socket survived every activation under a slow-acking client');
    assert.ok(frameCount[sessionIds[0]] > 0 && frameCount[sessionIds[1]] > 0, 'both sessions kept delivering frames');
    assert.equal(deferredDispositions, 0, 'no frame ever carried a deferred disposition (nothing server-side infers hidden/stale)');
  } finally {
    try { if (ws && ws.readyState === WebSocket.OPEN) ws.close(); } catch { /* expected: best-effort cleanup */ }
    if (server) await server.stop();
    fs.rmSync(dataDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});
