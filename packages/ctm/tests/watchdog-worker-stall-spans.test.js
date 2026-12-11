'use strict';

// The box's
// "busy" metric must come from the watchdog THREAD's measured stall spans, not from a per-tick
// lateness sum. The probe showed the old source
// saturating: a loop whose 50 ms timer ran 300 ms late booked 50,000 ms out of a 60,000 ms window,
// so "busy" was always on. These tests pin the three pieces:
//   * lib/mainloop-stall-row.js  blockedMsWithin() + createStallSpanRing() — the uncapped, bounded
//     span ring and the window-clipped sum;
//   * workers/watchdog-worker.js — the ticker rings each MEASURED span and pushes the ring to the
//     main thread over its existing message channel;
//   * lib/relay-box-meta.js       — mainLoopBlockedMs reads the spans, with the incident store as
//     the fallback where no watchdog runs, so a stall-free loop reports 0 even when the
//     incident store is full of lateness entries.
//
// NOTE: the relay-box-meta assertions live here (not in a new tests/relay-box-meta.test.js) because
// that module's existing coverage is in tests/typing-interaction-rollup.test.js — see the report;
// this file is the home for the NEW span behaviour only.

const assert = require('node:assert/strict');
const test = require('node:test');

const {
  blockedMsWithin,
  createStallSpanRing,
  STALL_SPAN_WINDOW_MS,
  MAX_STALL_SPANS,
} = require('../lib/mainloop-stall-row');
const { createWatchdogTicker } = require('../workers/watchdog-worker');
const relayBoxMeta = require('../lib/relay-box-meta');

const T0 = 1_800_000_000_000; // fixed fake epoch: no wall clock, no flake
const PID = 4242;

// ------------------------------------------------------------------------------------------
// Pure: blockedMsWithin — only the OVERLAP of a span with the window counts.
// ------------------------------------------------------------------------------------------

test('blockedMsWithin counts only each span\'s overlap with the window', () => {
  const at = T0;
  const win = [at - 60_000, at];

  assert.equal(blockedMsWithin([], win[0], win[1]), 0, 'no spans -> 0');
  assert.equal(
    blockedMsWithin([{ startedAt: at - 30_000, endedAt: at - 29_700 }, { startedAt: at - 20_000, endedAt: at - 19_700 }], win[0], win[1]),
    600,
    'two 300 ms spans inside the window sum to 600',
  );
  // A span that started 70 s ago and ended 50 s ago is 20,000 ms long, but only its last 10,000 ms
  // falls inside the 60 s window.
  assert.equal(
    blockedMsWithin([{ startedAt: at - 70_000, endedAt: at - 50_000 }], win[0], win[1]),
    10_000,
    'a 20 s span overlapping the window by 10 s contributes 10,000 ms',
  );
  assert.equal(
    blockedMsWithin([{ startedAt: at - 300_000, endedAt: at - 299_000 }], win[0], win[1]),
    0,
    'a span entirely before the window contributes nothing',
  );
  // Degenerate inputs never throw and never invent time.
  assert.equal(blockedMsWithin(null, win[0], win[1]), 0);
  assert.equal(blockedMsWithin([{ startedAt: at, endedAt: at }], win[0], win[1]), 0, 'a zero-length span is not blocked time');
  assert.equal(blockedMsWithin([{ startedAt: at - 1000, endedAt: at - 2000 }], win[0], win[1]), 0, 'a reversed span is ignored');
  assert.equal(blockedMsWithin([{}], win[0], win[1]), 0, 'a span with no numbers is ignored');
  assert.equal(blockedMsWithin([{ startedAt: at - 100, endedAt: at - 50 }], win[1], win[0]), 0, 'an inverted window is empty');
  assert.equal(blockedMsWithin([{ startedAt: at - 100, endedAt: at - 50 }], NaN, win[1]), 0, 'a non-finite window edge is empty');
});

// ------------------------------------------------------------------------------------------
// Pure: createStallSpanRing — bounded by TIME and by COUNT, never by the hourly row cap.
// ------------------------------------------------------------------------------------------

test('the ring prunes spans older than the window and caps at maxEntries', () => {
  const ring = createStallSpanRing({ now: () => T0, windowMs: 120_000, maxEntries: 512 });

  ring.note(T0 - 130_000, T0 - 129_500); // older than the window: pruned on note
  ring.note(T0 - 100_000, T0 - 99_700);
  assert.deepEqual(ring.list(), [{ startedAt: T0 - 100_000, endedAt: T0 - 99_700 }], 'nothing older than the window survives');
  assert.equal(ring.state().windowMs, 120_000);

  // Time-only pruning: a span whose END is exactly the cutoff is kept; one a millisecond older is
  // dropped. At `at = T0` with a 1000 ms window the cutoff is T0 - 1000.
  const edge = createStallSpanRing({ now: () => T0, windowMs: 1000, maxEntries: 512 });
  edge.note(T0 - 2000, T0 - 1001); // ends 1 ms before the cutoff: pruned
  edge.note(T0 - 1500, T0 - 1000); // ends exactly at the cutoff: kept
  edge.note(T0 - 1000, T0 - 500); // well inside: kept
  assert.deepEqual(
    edge.list(T0),
    [{ startedAt: T0 - 1500, endedAt: T0 - 1000 }, { startedAt: T0 - 1000, endedAt: T0 - 500 }],
    'spans ending at or after the cutoff survive; an older one is dropped',
  );

  // Count-only pruning: with a window wider than the run, the oldest entries are dropped.
  const small = createStallSpanRing({ now: () => T0, windowMs: 10_000_000, maxEntries: 3 });
  for (let i = 0; i < 10; i += 1) small.note(T0 + i * 1000, T0 + i * 1000 + 300);
  assert.equal(small.list().length, 3, 'at most maxEntries are kept');
  assert.deepEqual(small.list().map((s) => s.startedAt), [T0 + 7000, T0 + 8000, T0 + 9000], 'the most recent entries win');

  // The exported defaults are the brief's: 120 s, 512 entries.
  assert.equal(STALL_SPAN_WINDOW_MS, 120_000);
  assert.equal(MAX_STALL_SPANS, 512);
  assert.deepEqual(createStallSpanRing().state(), { count: 0, windowMs: 120_000, maxEntries: 512 });
});

test('the ring never mutates its callers\' arguments and blockedMsWithin prunes first', () => {
  const ring = createStallSpanRing({ now: () => T0, windowMs: 1000, maxEntries: 512 });
  ring.note(T0 - 5000, T0 - 4000); // stale
  ring.note(T0 - 500, T0 - 200);
  assert.equal(ring.blockedMsWithin(T0 - 1000, T0, T0), 300, 'only the in-window span counts, pruned before the sum');
  assert.equal(ring.state().count, 1, 'the sum pruned the stale span from the ring');

  const spans = ring.list();
  const copy = spans.map((s) => ({ ...s }));
  assert.deepEqual(ring.list(), copy, 'list() returns copies, not shared references');
});

// ------------------------------------------------------------------------------------------
// The ticker: it RINGS each measured span and pushes the ring to the main thread.
// ------------------------------------------------------------------------------------------

function makeTicker(overrides = {}) {
  const state = { t: T0, wallMs: T0, cpuMs: 0, messages: [], rows: [] };
  const ticker = createWatchdogTicker({
    now: () => state.t,
    readHeartbeat: () => ({ wallMs: state.wallMs, cpuMs: state.cpuMs }),
    readOpStamp: () => ({ op: 'none', sessionId8: 'none', opStartedAtMs: 0 }),
    cpuMs: () => state.cpuMs,
    post: (msg) => state.messages.push(msg),
    writeRecord: (row) => state.rows.push(row),
    logPath: '/tmp/ctm-watchdog-stall-spans/stalls.jsonl',
    platform: 'darwin',
    pid: PID,
    intervalMs: 50,
    thresholdMs: 500,
    recordMs: 200,
    ...overrides,
  });
  return { state, ticker, of: (type) => state.messages.filter((msg) => msg.type === type) };
}

// A stall of `stallMs` driven through the ticker (mirrors tests/mainloop-stall-row.test.js): a
// healthy tick, the tick that sees the stale heartbeat (window opens), then the tick at which the
// main thread has caught up (window closes and the span is measured).
function runStall(h, startT, stallMs = 300) {
  h.state.wallMs = startT;
  h.state.t = startT;
  h.ticker.tick();
  h.state.t = startT + stallMs;
  h.ticker.tick();
  h.state.wallMs = startT + stallMs;
  h.state.t = startT + stallMs + 50;
  h.ticker.tick();
}

test('the ticker posts the measured span ring on its existing message channel', () => {
  const h = makeTicker();
  runStall(h, T0, 300);
  runStall(h, T0 + 1000, 400);

  const posted = h.of('stall-spans');
  assert.equal(posted.length, 2, 'one span push per measured stall');
  assert.equal(posted[1].windowMs, STALL_SPAN_WINDOW_MS);
  assert.deepEqual(posted[1].spans, [
    { startedAt: T0, endedAt: T0 + 300 },
    { startedAt: T0 + 1000, endedAt: T0 + 1400 },
  ]);
  assert.deepEqual(h.ticker.stallSpans(), posted[1].spans, 'the ring the ticker exposes is the ring it posted');
  // Reading it from a main-thread window clips to the overlap.
  assert.equal(blockedMsWithin(posted[1].spans, T0 + 500, T0 + 1200), 200, 'only the 1.4 s span\'s overlap with a later window counts');
  assert.equal(h.of('stall-row').length, 2, 'the row ledger is untouched by the span ring');
});

test('a sub-threshold gap never enters the ring', () => {
  const h = makeTicker();
  h.ticker.tick();
  h.state.t = T0 + 150; // 150 ms < recordMs (200)
  h.ticker.tick();
  h.state.wallMs = T0 + 150;
  h.state.t = T0 + 200;
  h.ticker.tick();

  assert.equal(h.of('stall-spans').length, 0, 'nothing under the record threshold is ringed');
  assert.deepEqual(h.ticker.stallSpans(), []);
});

test('the ring is capped at maxEntries and pruned by time through the ticker', () => {
  const h = makeTicker({ stallSpanWindowMs: 10_000_000, maxStallSpans: 512 }); // 10 min window, forces count pruning
  for (let i = 0; i < 600; i += 1) runStall(h, T0 + i * 1000, 300);

  const spans = h.ticker.stallSpans();
  assert.equal(spans.length, 512, 'never more than 512 entries');
  assert.equal(spans[0].startedAt, T0 + 88 * 1000, 'the oldest entries were dropped');
});

test('the ring drops spans older than 120 s as the clock advances', () => {
  const h = makeTicker(); // default 120 s window
  // 20 stalls 10 s apart: 190 s of history, all within the run but not within the window.
  for (let i = 0; i < 20; i += 1) runStall(h, T0 + i * 10_000, 300);

  const last = T0 + 19 * 10_000 + 350;
  const spans = h.ticker.stallSpans();
  assert.ok(spans.length > 0, 'recent stalls are kept');
  assert.ok(spans.length < 20, 'older stalls are pruned');
  assert.ok(spans.every((s) => s.endedAt >= last - STALL_SPAN_WINDOW_MS), 'nothing older than the window survives');
});

test('a measured SUSPENSION is not main-loop blocked time, so it is not ringed', () => {
  // No window open when the freeze is measured: nothing to close, nothing ringed.
  const h = makeTicker({ recordMs: 200 });
  h.ticker.tick(); // healthy, lastTickAt = T0
  h.state.t += 117_000; // every thread frozen (macOS sleep)
  h.ticker.tick();
  assert.equal(h.of('suspended').length, 1, 'the freeze is measured as a suspension');
  assert.deepEqual(h.ticker.stallSpans(), [], 'a measured suspension contributes no blocked time');
  assert.equal(h.of('stall-spans').length, 0, 'and posts nothing');

  // A window OPEN at the freeze closes as `suspended`: the row is still written (class
  // 'suspended'), but the span must not reach the "busy" ring.
  const open = makeTicker({ recordMs: 200 });
  open.ticker.tick(); // healthy at T0
  open.state.t = T0 + 300; // gap 300 opens the window
  open.ticker.tick();
  assert.equal(open.of('stall-record').length, 1, 'the window is open');
  open.state.t = T0 + 300 + 2000; // the worker itself is 2 s late: the process was frozen
  open.ticker.tick();
  assert.equal(open.of('suspended').length, 1);
  assert.equal(open.state.rows.length, 1, 'the suspended window still writes its row');
  assert.equal(open.state.rows[0].class, 'suspended');
  assert.deepEqual(open.ticker.stallSpans(), [], 'the suspended window is not ringed');
  assert.equal(open.of('stall-spans').length, 0);
});

// ------------------------------------------------------------------------------------------
// relay-box-meta — the box's mainLoopBlockedMs reads the spans, with a real fallback.
// ------------------------------------------------------------------------------------------

test('boxMetaFor reads mainLoopBlockedMs from the measured spans (two 300 ms stalls -> 600)', () => {
  const at = T0;
  const ring = createStallSpanRing({ now: () => at });
  ring.note(at - 30_000, at - 29_700);
  ring.note(at - 20_000, at - 19_700);
  const deps = {
    now: () => at,
    loadavg: () => [0, 0, 0],
    stallSpans: { blockedMsWithin: (s, e) => ring.blockedMsWithin(s, e, at) },
  };
  assert.equal(relayBoxMeta.boxMetaFor(deps, at).mainLoopBlockedMs, 600);
});

test('a span that started 70 s ago and ended 50 s ago contributes its 10 s overlap', () => {
  const at = T0;
  const deps = {
    now: () => at,
    loadavg: () => [0, 0, 0],
    stallSpans: { blockedMsWithin: (s, e) => blockedMsWithin([{ startedAt: at - 70_000, endedAt: at - 50_000 }], s, e) },
  };
  assert.equal(relayBoxMeta.boxMetaFor(deps, at).mainLoopBlockedMs, 10_000);
});

test('no measured span reports 0 even when the incident store holds lateness entries', () => {
  const at = T0;
  let summarizeCalls = 0;
  const deps = {
    now: () => at,
    loadavg: () => [1, 0, 0],
    // A steady loop whose ticks ran late: the OLD source would report a large number here.
    eventLoopIncidents: { summarize: () => { summarizeCalls += 1; return { blockedMs: 50_000 }; } },
    stallSpans: { blockedMsWithin: () => 0 },
  };
  const meta = relayBoxMeta.boxMetaFor(deps, at);
  assert.equal(meta.mainLoopBlockedMs, 0, 'the span source is used, so a stall-free loop reads 0');
  assert.equal(summarizeCalls, 0, 'the incident store is not even consulted when the spans are available');
  // ...and the cap-bearing spread() puts the same 0 on the wire.
  relayBoxMeta._resetForTests();
  assert.equal(relayBoxMeta.spread('sess', deps).boxMeta.mainLoopBlockedMs, 0);
});

test('with no span source the incident store is used, and a broken reader falls back too', () => {
  const at = T0;
  const windows = [];
  const store = { summarize: (w) => { windows.push(w); return { blockedMs: 210 }; } };
  // No stallSpans at all (worker absent / non-Linux / test): the old path, unchanged.
  assert.equal(relayBoxMeta.boxMetaFor({ now: () => at, loadavg: () => [1, 0, 0], eventLoopIncidents: store }, at).mainLoopBlockedMs, 210);
  assert.equal(windows[0].endedAt - windows[0].startedAt, relayBoxMeta.MAIN_LOOP_WINDOW_MS, 'the fallback window is still the 60 s one');

  // A span reader that throws or returns nothing usable must not break the frame.
  assert.equal(
    relayBoxMeta.boxMetaFor({ now: () => at, loadavg: () => [1, 0, 0], eventLoopIncidents: store, stallSpans: { blockedMsWithin: () => { throw new Error('reader fault'); } } }, at).mainLoopBlockedMs,
    210,
    'a throwing span reader falls back to the incident store',
  );
  assert.equal(
    relayBoxMeta.boxMetaFor({ now: () => at, loadavg: () => [1, 0, 0], eventLoopIncidents: store, stallSpans: { blockedMsWithin: () => null } }, at).mainLoopBlockedMs,
    210,
    'a null span reading falls back to the incident store',
  );
  assert.equal(
    relayBoxMeta.boxMetaFor({ now: () => at, loadavg: () => [1, 0, 0], eventLoopIncidents: store, stallSpans: {} }, at).mainLoopBlockedMs,
    210,
    'a stallSpans object with no reader is ignored',
  );
  // No source at all -> the field is 0 (the local row's convention), never thrown.
  assert.equal(relayBoxMeta.boxMetaFor({ now: () => at, loadavg: () => [1, 0, 0] }, at).mainLoopBlockedMs, 0);
});
