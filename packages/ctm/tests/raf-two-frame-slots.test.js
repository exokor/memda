'use strict';

// One pending double-frame (outer + inner rAF) per owner for the three
// unguarded animation-frame sites in the idle-wake rAF backlog:
//
//   public/js/terminal/runtime-11.js
//     `_reconcileCodexStaleSubmittedPromptRows`           -> _codexStaleRowPostWriteRaf
//     `_reconcileCodexStaleSubmittedPromptRowsAfterAppliedOutput` -> _codexStaleRowAppliedOutputRaf
//     `_scheduleCodexSubmittedPromptRowReconcile`         -> _codexSubmittedPromptRowsReconcileRaf
//     `_scheduleCodexTransientStatusReconcile`            -> _codexTransientStatusReconcileRaf
//   (all through requestOwnerFrame, public/js/core/frame-slot.js)
//   public/js/memda-session.js
//     :5936 `releaseMemdaHistoryScrollGuard`                   -> ws._scrollGuardReleaseFrame
//
// The two-frame DELAY is preserved (the inner callback still runs two frames after
// the request, never in the same frame as the outer); only the queue is bounded.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { extractFunctionSource } = require('./helpers/source-slice');

const ROOT = path.join(__dirname, '..');
const RUNTIME_PATH = path.join(ROOT, 'public/js/terminal/runtime-11.js');
const MEMDA_PATH = path.join(ROOT, 'public/js/memda-session.js');
const RUNTIME_SRC = fs.readFileSync(RUNTIME_PATH, 'utf8');
const MEMDA_SRC = fs.readFileSync(MEMDA_PATH, 'utf8');
const FRAME_SLOT_SRC = fs.readFileSync(path.join(ROOT, 'public/js/core/frame-slot.js'), 'utf8');

const RUNTIME_LITERAL = 'requestAnimationFrame(() => requestAnimationFrame(';
const MEMDA_LITERAL = 'nextFrame(function() {';

// Held-rAF stub: rAF does not run on a hidden page, so callbacks accumulate in
// `held` and only run when flush() splices the batch. An inner callback requested
// during the outer flush therefore lands in `held` for the NEXT flush -- exactly
// how a wake frame drains the real queue.
function makeHeldRaf() {
  const held = [];
  let id = 0;
  return {
    held,
    request: (fn) => { held.push(fn); return (id += 1); },
    flush() {
      const batch = held.splice(0, held.length);
      for (let i = 0; i < batch.length; i += 1) batch[i]();
      return batch.length;
    },
  };
}

function countOccurrences(haystack, needle) {
  let count = 0;
  let index = haystack.indexOf(needle);
  while (index >= 0) {
    count += 1;
    index = haystack.indexOf(needle, index + needle.length);
  }
  return count;
}

// runtime-11.js is a plain browser script. The two scheduler functions are top-level
// declarations; evaluating their extracted text next to core/frame-slot.js under a held
// `requestAnimationFrame` (and a manual timer) gives the real implementations.
const SCHEDULERS = [
  { name: '_scheduleCodexSubmittedPromptRowReconcile', slot: '_codexSubmittedPromptRowsReconcileRaf', target: '_reconcileCodexStaleSubmittedPromptRows', timer: '_codexSubmittedPromptRowsReconcileTimer' },
  { name: '_scheduleCodexTransientStatusReconcile', slot: '_codexTransientStatusReconcileRaf', target: '_reconcileCodexTransientStatusRows', timer: '_codexTransientStatusReconcileTimer' },
];

function buildScheduler(spec, raf) {
  const slice = extractFunctionSource(RUNTIME_SRC, spec.name, { kind: 'function' });
  const sessions = new Map();
  const timers = [];
  const calls = [];
  const factory = new Function(
    'requestAnimationFrame', 'cancelAnimationFrame', 'state', 'setTimeout', 'clearTimeout',
    '_isClientCodexSession', spec.target,
    `${FRAME_SLOT_SRC}\n${slice.text}\nreturn ${spec.name};`,
  );
  const schedule = factory(
    raf.request, () => {}, { sessions },
    (fn) => { timers.push(fn); return timers.length; }, () => {},
    () => true, (s, id, reason) => calls.push(reason),
  );
  return { schedule, sessions, timers, calls, fireTimers() { timers.splice(0).forEach((fn) => fn()); } };
}

// memda-session.js nests both functions inside one big IIFE; the slicer matches by
// name + balanced braces, and we re-bind the closure names it reads
// (`nextFrame`, `setTimeout`, `MEMDA_SCROLL_GUARD_RELEASE_FALLBACK_MS`) as params.
function buildMemdaSites() {
  const queue = extractFunctionSource(MEMDA_SRC, 'queueMemdaScrollGuardRelease', { kind: 'function' });
  const release = extractFunctionSource(MEMDA_SRC, 'releaseMemdaHistoryScrollGuard', { kind: 'function' });
  const body = `${queue.text}\n${release.text}\n`
    + 'return { queueMemdaScrollGuardRelease, releaseMemdaHistoryScrollGuard };';
  const factory = (opts) => new Function(
    'nextFrame', 'setTimeout', 'MEMDA_SCROLL_GUARD_RELEASE_FALLBACK_MS', body,
  )(opts.nextFrame, opts.setTimeout, opts.fallbackMs);
  return { queue, release, build: factory };
}

for (const spec of SCHEDULERS) {
  test(`T-2b-1 runtime-11 ${spec.name}: N timer fires hold one pending two-frame pair, latest wins`, () => {
    const raf = makeHeldRaf();
    const h = buildScheduler(spec, raf);
    const s = { term: {} };
    h.sessions.set('a', s);
    for (let i = 0; i < 200; i += 1) {
      assert.equal(h.schedule('a', `r${i}`), true);
      h.fireTimers();
    }
    assert.equal(raf.held.length, 1, '200 timer fires hold exactly one outer frame');
    raf.flush();
    assert.equal(raf.held.length, 1, 'the outer flush holds the inner frame');
    assert.deepEqual(h.calls, [], 'the inner callback must not run in the outer flush');
    raf.flush();
    assert.deepEqual(h.calls, ['r199'], 'only the most recent reason ran, exactly once');
    assert.equal(s[spec.slot], 0, 'outer slot cleared');
    assert.equal(s[`${spec.slot}Fn`], null, 'fn slot cleared');
  });

  test(`T-2b-2 runtime-11 ${spec.name}: the pending slot is per session`, () => {
    const raf = makeHeldRaf();
    const h = buildScheduler(spec, raf);
    h.sessions.set('a', { term: {} });
    h.sessions.set('b', { term: {} });
    h.schedule('a', 'x'); h.fireTimers();
    h.schedule('b', 'x'); h.fireTimers();
    h.schedule('a', 'y'); h.fireTimers();
    assert.equal(raf.held.length, 2, 'two sessions hold two frames, a repeat adds nothing');
  });
}

test('T-2b-3 requestOwnerFrame: a request made from inside the running fn schedules a fresh pair; slots are per slotKey', () => {
  const raf = makeHeldRaf();
  const { requestOwnerFrame } = new Function(
    'requestAnimationFrame', 'cancelAnimationFrame',
    `${FRAME_SLOT_SRC}\nreturn { requestOwnerFrame };`,
  )(raf.request, () => {});
  const s = {};
  const calls = [];
  const schedule = (n) => requestOwnerFrame(s, '_codexStaleRowPostWriteRaf', () => {
    calls.push(n);
    if (n === 0) schedule(1);
  }, { frames: 2 });
  schedule(0);
  raf.flush();
  raf.flush();
  assert.deepEqual(calls, [0]);
  assert.equal(raf.held.length, 1, 'the nested request is held as a fresh outer frame');
  raf.flush();
  raf.flush();
  assert.deepEqual(calls, [0, 1]);
  assert.equal(raf.held.length, 0);
  requestOwnerFrame(s, '_codexStaleRowPostWriteRaf', () => {}, { frames: 2 });
  requestOwnerFrame(s, '_codexStaleRowAppliedOutputRaf', () => {}, { frames: 2 });
  assert.equal(raf.held.length, 2, 'different slot keys on one session hold two frames');
});

test('T-2b-4 memda-session: one pending pair per ws, every queued release drains in order', () => {
  const raf = makeHeldRaf();
  const { queueMemdaScrollGuardRelease } = buildMemdaSites().build({
    nextFrame: raf.request,
    setTimeout: () => 1,
    fallbackMs: 150,
  });
  const ws = {};
  const ran = [];
  for (let i = 0; i < 200; i += 1) {
    const n = i;
    queueMemdaScrollGuardRelease(ws, () => ran.push(n));
  }
  assert.equal(raf.held.length, 1, '200 queued releases hold exactly one outer frame');
  raf.flush();
  assert.equal(raf.held.length, 1, 'the outer flush holds the inner frame');
  assert.deepEqual(ran, [], 'nothing drains in the outer flush');
  raf.flush();
  const expected = [];
  for (let i = 0; i < 200; i += 1) expected.push(i);
  assert.deepEqual(ran, expected, 'all 200 releases ran once, in queue order');
  assert.equal(ws._scrollGuardReleaseFrame, 0, 'frame slot cleared');
  assert.equal(ws._scrollGuardReleaseQueue.length, 0, 'queue drained empty');
});

test('T-2b-5 memda-session: release guard end-to-end keeps every afterRelease and the token check', () => {
  const raf = makeHeldRaf();
  const timers = [];
  const { releaseMemdaHistoryScrollGuard } = buildMemdaSites().build({
    nextFrame: raf.request,
    setTimeout: (fn, ms) => { timers.push({ fn, ms }); return timers.length; },
    fallbackMs: 150,
  });
  const ws = { _suppressOlderHistoryScroll: true };
  const ran = [];
  for (let i = 0; i < 50; i += 1) {
    const n = i;
    releaseMemdaHistoryScrollGuard(ws, () => ran.push(n));
  }
  assert.equal(raf.held.length, 1, '50 guarded renders hold one frame pair');
  assert.equal(timers.length, 50, 'each call still arms its own fallback timer');
  assert.equal(timers[0].ms, 150, 'fallback delay is the module constant');
  raf.flush();
  assert.equal(raf.held.length, 1);
  assert.deepEqual(ran, [], 'still nothing drains in the outer flush');
  raf.flush();
  const expected = [];
  for (let i = 0; i < 50; i += 1) expected.push(i);
  assert.deepEqual(ran, expected, 'every afterRelease ran once, in order');
  assert.equal(ws._suppressOlderHistoryScroll, false);

  const rafStale = makeHeldRaf();
  const stale = buildMemdaSites().build({ nextFrame: rafStale.request, setTimeout: () => 1, fallbackMs: 150 });
  const wsStale = { _scrollGuardToken: 0 };
  const staleRan = [];
  stale.releaseMemdaHistoryScrollGuard(wsStale, () => staleRan.push('ran'));
  wsStale._scrollGuardToken = 1;
  rafStale.flush();
  rafStale.flush();
  assert.deepEqual(staleRan, [], 'a release whose token was bumped mid-flight runs no afterRelease');
});

test('T-2b-6 source contract: no unguarded two-frame site remains in the two files', () => {
  assert.equal(RUNTIME_SRC.includes('_requestCodexTwoFrameRecheck'), false, 'the wrapper helper is gone');
  assert.equal(countOccurrences(RUNTIME_SRC, RUNTIME_LITERAL), 0, 'no bare nested requestAnimationFrame pair in runtime-11.js');
  const expectedSlots = {
    _reconcileCodexStaleSubmittedPromptRows: '_codexStaleRowPostWriteRaf',
    _reconcileCodexStaleSubmittedPromptRowsAfterAppliedOutput: '_codexStaleRowAppliedOutputRaf',
    _scheduleCodexSubmittedPromptRowReconcile: '_codexSubmittedPromptRowsReconcileRaf',
    _scheduleCodexTransientStatusReconcile: '_codexTransientStatusReconcileRaf',
  };
  for (const [name, slot] of Object.entries(expectedSlots)) {
    const slice = extractFunctionSource(RUNTIME_SRC, name, { kind: 'function' });
    assert.ok(slice.text.includes(`requestOwnerFrame(s, '${slot}'`), `${name} uses the ${slot} owner slot`);
    assert.ok(slice.text.includes('{ frames: 2 }'), `${name} keeps the two-frame delay`);
    assert.equal(slice.text.includes('requestAnimationFrame('), false, `${name} carries no bare requestAnimationFrame`);
  }
  const nested = [];
  let index = MEMDA_SRC.indexOf(MEMDA_LITERAL);
  while (index >= 0) {
    const rest = MEMDA_SRC.slice(index + MEMDA_LITERAL.length);
    if (/^[ \t]*\r?\n[ \t]*nextFrame\(function\(\) \{/.test(rest)) nested.push(index);
    index = MEMDA_SRC.indexOf(MEMDA_LITERAL, index + MEMDA_LITERAL.length);
  }
  assert.equal(nested.length, 1, 'exactly one nested nextFrame pair remains');
  const queueSlice = extractFunctionSource(MEMDA_SRC, 'queueMemdaScrollGuardRelease', { kind: 'function' });
  assert.ok(
    nested[0] >= queueSlice.start && nested[0] < queueSlice.end,
    'the remaining nested pair lives inside queueMemdaScrollGuardRelease',
  );
  const releaseSlice = extractFunctionSource(MEMDA_SRC, 'releaseMemdaHistoryScrollGuard', { kind: 'function' });
  assert.equal(
    countOccurrences(releaseSlice.text, MEMDA_LITERAL), 0,
    'releaseMemdaHistoryScrollGuard queues instead of nesting frames',
  );
});
