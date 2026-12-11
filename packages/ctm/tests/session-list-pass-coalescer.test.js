'use strict';

// Page-delta and box-CPU behaviour under a typing delay.
// The LIST-PASS COALESCER — one `onSessionsList` per burst of resolved
// session-list deltas, at background priority, latest list wins.
//
// The DELTA CHAIN is untouched: the page still calls `resolveMessage` once per message, in
// order. Only the downstream list pass is coalesced. Every test here injects `schedule`, so no real
// timer is ever armed and no wall-clock is asserted (test-timing rule).

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const client = require('../public/js/core/session-list-delta-client');
const { createListPassCoalescer } = client;

const INDEX_HTML = fs.readFileSync(path.join(__dirname, '..', 'public', 'index.html'), 'utf8');

// The page's options object, verbatim (public/index.html:4261).
function listOptions(overrides = {}) {
  const lease = overrides.lease || { epoch: 1 };
  const socket = overrides.socket || { readyState: 1 };
  return { lease, socket, isCurrent: overrides.isCurrent || (() => true) };
}

// A resolved non-restoring list: the shape `resolveMessage` hands the page for a delta (its own
// object retyped to `sessions`, with the delta bookkeeping keys kept (reality).
function resolvedDelta(listSeq, baseSeq, extra = {}) {
  return Object.assign({
    type: 'sessions', restoring: false, listSeq, baseSeq,
    upsert: extra.upsert || [], remove: extra.remove || [], order: extra.order || ['a'],
    asOf: 1_000 + listSeq, sessions: extra.sessions || [{ id: 'a', liveStatusAt: 1_000 + listSeq }],
  }, extra.overrides || {});
}

// Build a REAL delta chain of `n` non-restoring deltas on top of one full frame, resolved one by one
// through the page's own `resolveMessage`. Returns the resolved messages in arrival order.
function resolveDeltaBurst(n) {
  const send = () => {};
  const ids = ['a'];
  let seq = 100;
  client.resolveMessage({ type: 'sessions', restoring: false, listSeq: seq, sessions: [{ id: 'a', liveStatusAt: 1_000 }] }, send);
  const resolved = [];
  for (let i = 1; i <= n; i += 1) {
    ids.push(`s${i}`);
    const next = seq + 1;
    const frame = {
      type: 'sessions-delta', restoring: false, listSeq: next, baseSeq: seq, asOf: 1_000 + i,
      upsert: [{ id: `s${i}`, liveStatusAt: 1_000 + i }], remove: [], order: ids.slice(),
    };
    resolved.push(client.resolveMessage(frame, send));
    seq = next;
  }
  return resolved;
}

// A `schedule` that records the queued task instead of arming a timer.
function recordingSchedule() {
  const queued = [];
  return { schedule: (fn) => { queued.push(fn); }, queued };
}

// ---------------------------------------------------------------------------------------------
// Verification: the resolved message must keep `type === 'sessions-delta'`.
// ---------------------------------------------------------------------------------------------

test('meta: after resolveMessage a delta is retyped to `sessions`, so `type` cannot be the coalescer discriminator', () => {
  // Seed the page cursor with a full frame (the module's one cursor is shared — a delta is only
  // resolvable on top of the base it names).
  client.resolveMessage({ type: 'sessions', restoring: false, listSeq: 1, sessions: [{ id: 'a' }] }, () => {});
  const delta = client.resolveMessage({
    type: 'sessions-delta', restoring: false, listSeq: 2, baseSeq: 1, asOf: 1_000,
    upsert: [{ id: 'a' }], remove: [], order: ['a'],
  }, () => {});
  assert.ok(delta, 'the delta resolves against the base it names');
  assert.equal(delta.type, 'sessions', 'a resolved delta is retyped (one frame shape for every consumer)');
  assert.notEqual(delta.type, 'sessions-delta', 'assumed this stayed `sessions-delta` — it does not');
  // The delta bookkeeping keys survive, and a full frame never carries `baseSeq` — that is the
  // discriminator the coalescer uses.
  assert.equal(delta.baseSeq, 1, 'the resolved delta keeps `baseSeq`');
  const full = client.resolveMessage({ type: 'sessions', restoring: false, listSeq: 5, sessions: [] }, () => {});
  assert.equal(Object.prototype.hasOwnProperty.call(full, 'baseSeq'), false, 'a full frame has no `baseSeq`');
});

// ---------------------------------------------------------------------------------------------
// One pass per burst, latest wins, every caller answered.
// ---------------------------------------------------------------------------------------------

test('9 non-restoring deltas resolved before the scheduled task runs → one `run`, with the 9th list', async () => {
  const resolved = resolveDeltaBurst(9);
  assert.equal(resolved.length, 9);
  for (const [index, message] of resolved.entries()) {
    assert.ok(message, `delta ${index + 1} was resolved (the chain stayed exact — a gap would be null)`);
    assert.equal(message.type, 'sessions');
  }
  assert.equal(resolved[8].sessions.length, 10, 'the 9th resolved list carries the whole reconstructed row set');

  const { schedule, queued } = recordingSchedule();
  const runCalls = [];
  const runResult = { pass: 9 };
  const run = (message, options) => { runCalls.push({ message, options }); return Promise.resolve(runResult); };
  const coalescer = createListPassCoalescer({ run, schedule });

  const options = listOptions();
  const promises = resolved.map((message) => coalescer.offer(message, options));
  assert.equal(runCalls.length, 0, 'nothing runs before the scheduled task fires');
  assert.equal(queued.length, 1, 'exactly one background task is scheduled for the burst');
  assert.equal(coalescer.pending(), true);

  queued[0]();
  assert.equal(runCalls.length, 1, 'the burst collapses to ONE list pass');
  assert.equal(runCalls[0].message, resolved[8], 'the pass runs with the LATEST (9th) resolved list');
  assert.equal(runCalls[0].options, options, 'the winning options object is passed through');

  const results = await Promise.all(promises);
  assert.equal(results.length, 9);
  for (const value of results) assert.equal(value, runResult, 'every offered promise resolves with the run result');
  assert.equal(coalescer.pending(), false);
});

test('a resolved pass schedules once per window, and again only after the window drains', async () => {
  const { schedule, queued } = recordingSchedule();
  let runs = 0;
  const coalescer = createListPassCoalescer({ run: () => { runs += 1; return Promise.resolve(true); }, schedule });
  const options = listOptions();
  const first = coalescer.offer(resolvedDelta(2, 1), options);
  coalescer.offer(resolvedDelta(3, 2), options);
  assert.equal(queued.length, 1, 'one queued task per pending window');
  queued[0]();
  const second = coalescer.offer(resolvedDelta(4, 3), options);
  assert.equal(queued.length, 2, 'a fresh window schedules again');
  queued[1]();
  await Promise.all([first, second]);
  assert.equal(runs, 2, 'two windows → two passes');
});

// ---------------------------------------------------------------------------------------------
// Restoring / full / different socket-or-lease flushes first, then runs inline, in order.
// ---------------------------------------------------------------------------------------------

test('a full `sessions` frame flushes the pending pass first, then runs inline', () => {
  const { schedule } = recordingSchedule();
  const order = [];
  const run = (message) => { order.push(message.tag); return Promise.resolve(message.tag); };
  const coalescer = createListPassCoalescer({ run, schedule });

  const options = listOptions();
  coalescer.offer(resolvedDelta(2, 1, { overrides: { tag: 'delta-1' } }), options);
  coalescer.offer(resolvedDelta(3, 2, { overrides: { tag: 'delta-2' } }), options);
  assert.deepEqual(order, [], 'the pending pass has not run yet');

  const full = { type: 'sessions', restoring: false, listSeq: 9, sessions: [], tag: 'full' };
  const inline = coalescer.offer(full, options);
  assert.deepEqual(order, ['delta-2', 'full'], 'pending pass runs first, then the full frame, in order');
  assert.equal(typeof inline.then, 'function', 'the full frame is passed straight through (its own return value)');
  assert.equal(coalescer.pending(), false);
});

test('a restoring delta flushes the pending pass first, then runs inline', () => {
  const { schedule, queued } = recordingSchedule();
  const order = [];
  const run = (message) => { order.push(message.tag); return true; };
  const coalescer = createListPassCoalescer({ run, schedule });

  const options = listOptions();
  coalescer.offer(resolvedDelta(2, 1, { overrides: { tag: 'non-restoring' } }), options);
  const restoring = resolvedDelta(3, 2, { overrides: { tag: 'restoring' } });
  restoring.restoring = true;
  const inline = coalescer.offer(restoring, options);
  assert.deepEqual(order, ['non-restoring', 'restoring']);
  assert.equal(inline, true, 'a non-coalescible frame returns `run`’s value verbatim');
  assert.equal(queued.length, 1, 'the restoring frame scheduled no new task');
});

test('a different socket flushes the pending pass first, then opens a fresh window', async () => {
  const { schedule, queued } = recordingSchedule();
  const order = [];
  const run = (message) => { order.push(message.tag); return Promise.resolve(message.tag); };
  const coalescer = createListPassCoalescer({ run, schedule });

  coalescer.offer(resolvedDelta(2, 1, { overrides: { tag: 'sock-1' } }), listOptions({ socket: { id: 1 } }));
  const second = coalescer.offer(resolvedDelta(3, 2, { overrides: { tag: 'sock-2' } }), listOptions({ socket: { id: 2 } }));
  assert.deepEqual(order, ['sock-1'], 'the old socket’s pending pass ran before the new one was queued');
  assert.equal(queued.length, 2, 'the new socket opens its own window');
  queued[1]();
  assert.deepEqual(order, ['sock-1', 'sock-2']);
  assert.equal(await second, 'sock-2');
});

test('a different lease flushes the pending pass first, then opens a fresh window', () => {
  const { schedule, queued } = recordingSchedule();
  const order = [];
  const run = (message) => { order.push(message.tag); return true; };
  const coalescer = createListPassCoalescer({ run, schedule });

  coalescer.offer(resolvedDelta(2, 1, { overrides: { tag: 'lease-A' } }), listOptions({ lease: { epoch: 'A' } }));
  coalescer.offer(resolvedDelta(3, 2, { overrides: { tag: 'lease-B' } }), listOptions({ lease: { epoch: 'B' } }));
  assert.deepEqual(order, ['lease-A']);
  assert.equal(queued.length, 2);
});

// ---------------------------------------------------------------------------------------------
// The DEFAULT schedule: background postTask, else setTimeout, never rAF.
// ---------------------------------------------------------------------------------------------

test('the default schedule prefers scheduler.postTask(fn, { priority: "background" })', async () => {
  const originalScheduler = globalThis.scheduler;
  const originalRaf = globalThis.requestAnimationFrame;
  const postTaskCalls = [];
  let rafCalls = 0;
  try {
    globalThis.scheduler = { postTask: (fn, opts) => { postTaskCalls.push(opts); fn(); return { scheduled: true }; } };
    globalThis.requestAnimationFrame = () => { rafCalls += 1; };
    const coalescer = createListPassCoalescer({ run: () => Promise.resolve('ran') });
    const promise = coalescer.offer(resolvedDelta(2, 1), listOptions());
    assert.equal(postTaskCalls.length, 1, 'exactly one background task');
    assert.deepEqual(postTaskCalls[0], { priority: 'background' }, 'the task runs at background priority');
    assert.equal(rafCalls, 0, 'never requestAnimationFrame');
    assert.equal(await promise, 'ran');
  } finally {
    if (originalScheduler === undefined) delete globalThis.scheduler;
    else globalThis.scheduler = originalScheduler;
    if (originalRaf === undefined) delete globalThis.requestAnimationFrame;
    else globalThis.requestAnimationFrame = originalRaf;
  }
});

test('without scheduler.postTask the default schedule falls back to setTimeout(fn, 0)', async () => {
  const originalScheduler = globalThis.scheduler;
  const originalSetTimeout = globalThis.setTimeout;
  const originalRaf = globalThis.requestAnimationFrame;
  const setTimeoutCalls = [];
  let rafCalls = 0;
  try {
    delete globalThis.scheduler;
    // A fake `setTimeout` that records the delay and runs the task synchronously — no real timer.
    globalThis.setTimeout = (fn, delay) => { setTimeoutCalls.push(delay); fn(); return 0; };
    globalThis.requestAnimationFrame = () => { rafCalls += 1; };
    const coalescer = createListPassCoalescer({ run: () => Promise.resolve('ran') });
    const promise = coalescer.offer(resolvedDelta(2, 1), listOptions());
    assert.deepEqual(setTimeoutCalls, [0], 'fallback is setTimeout(fn, 0)');
    assert.equal(rafCalls, 0, 'never requestAnimationFrame');
    assert.equal(await promise, 'ran');
  } finally {
    if (originalScheduler === undefined) delete globalThis.scheduler;
    else globalThis.scheduler = originalScheduler;
    globalThis.setTimeout = originalSetTimeout;
    if (originalRaf === undefined) delete globalThis.requestAnimationFrame;
    else globalThis.requestAnimationFrame = originalRaf;
  }
});

// ---------------------------------------------------------------------------------------------
// flush / pending and rejection propagation — the page's settle path must see it.
// ---------------------------------------------------------------------------------------------

test('flush() runs the pending pass synchronously and pending() reports the window', () => {
  const { schedule } = recordingSchedule();
  const seen = [];
  const coalescer = createListPassCoalescer({ run: (message) => { seen.push(message.tag); return true; }, schedule });
  assert.equal(coalescer.pending(), false);
  coalescer.flush();
  assert.deepEqual(seen, [], 'flush with nothing pending is a no-op');
  coalescer.offer(resolvedDelta(2, 1, { overrides: { tag: 'x' } }), listOptions());
  assert.equal(coalescer.pending(), true);
  coalescer.flush();
  assert.deepEqual(seen, ['x']);
  assert.equal(coalescer.pending(), false);
});

test('a rejecting pass rejects every offered promise with the same error (never an unhandled rejection)', async () => {
  const { schedule, queued } = recordingSchedule();
  const boom = new Error('onSessionsList rejected');
  const coalescer = createListPassCoalescer({ run: () => Promise.reject(boom), schedule });
  const promises = [coalescer.offer(resolvedDelta(2, 1), listOptions()), coalescer.offer(resolvedDelta(3, 2), listOptions())];
  queued[0]();
  const settled = await Promise.allSettled(promises);
  assert.deepEqual(settled.map((entry) => entry.status), ['rejected', 'rejected']);
  for (const entry of settled) assert.equal(entry.reason, boom);
});

test('a synchronously throwing pass rejects every offered promise', async () => {
  const { schedule, queued } = recordingSchedule();
  const boom = new Error('sync throw');
  const coalescer = createListPassCoalescer({ run: () => { throw boom; }, schedule });
  const promise = coalescer.offer(resolvedDelta(2, 1), listOptions());
  queued[0]();
  await assert.rejects(promise, boom);
});

// ---------------------------------------------------------------------------------------------
// Meta — an inline `offer` fails. This is the flag on why the
// coalescer exists: the same assertion is applied to a reference that calls `run` inline per
// message, and it must fail.
// ---------------------------------------------------------------------------------------------

test('meta: an inline `offer` fails (run runs 9 times, not once)', () => {
  const resolved = resolveDeltaBurst(9);
  let runCount = 0;
  const inlineRun = () => { runCount += 1; return Promise.resolve('inline'); };
  // The reference "offer": no coalescing — `run` (onSessionsList) inline per message.
  for (const message of resolved) inlineRun(message, listOptions());
  assert.notEqual(runCount, 1, '(one pass per burst) must FAIL for an inline `offer`');
  assert.equal(runCount, 9, 'the inline reference runs the list pass once per delta — exactly the cost it removes');
});

// ---------------------------------------------------------------------------------------------
// The page's `listDone` contract (every reader still gets a promise).
// ---------------------------------------------------------------------------------------------

test('the sessions dispatch still binds `listDone` from the coalescer and settles it via settleSessionsListOperation', () => {
  const caseStart = INDEX_HTML.indexOf("case 'sessions-delta': case 'sessions': {");
  const caseEnd = INDEX_HTML.indexOf("case 'session-restore-deferred':", caseStart);
  assert.ok(caseStart >= 0 && caseEnd > caseStart, 'the sessions dispatch case is discoverable');
  const caseSrc = INDEX_HTML.slice(caseStart, caseEnd);

  assert.match(caseSrc, /const listDone = \(window\._ctmListPass \|\|= window\.CTMSessionListDelta\.createListPassCoalescer\(\{ run: onSessionsList \}\)\)\.offer\(msg, \{ lease: rootLease, socket: ws, isCurrent: ownsRoot \}\);/,
    'the single `listDone` binding goes through the page-level coalescer');
  // Exactly one reader of `listDone` in the case: settleSessionsListOperation(listDone, …). It
  // receives the coalescer's promise (or, for a full/restoring frame, the same `onSessionsList`
  // promise as before) and settles the barrier on either outcome.
  const readers = caseSrc.match(/listDone/g) || [];
  assert.equal(readers.length, 2, '`listDone` is named exactly twice: its binding and the one reader in settleSessionsListOperation');
  assert.match(caseSrc, /settleSessionsListOperation\(\s*listDone, ownsRoot, _handleSessionsListRejection, resolveSessionsListBarrier,/);
  assert.match(caseSrc, /if \(ownsRoot\(\)\) state\._sessionsListDone = listCompletion;/);
});

test('the page change is line-neutral (one existing line replaced, no line added)', () => {
  // The frozen page snapshot (lint/file-size-freeze.json pins `public/index.html` at 39451 lines)
  // must not grow: the coalescer call replaces the old inline `onSessionsList(msg, …)` call on the
  // SAME line, so exactly one line of the file mentions `_ctmListPass`.
  const mentions = INDEX_HTML.split('\n').filter((line) => line.includes('_ctmListPass'));
  assert.equal(mentions.length, 1, 'exactly one line creates/uses the page-level coalescer');
  assert.match(mentions[0], /const listDone = \(window\._ctmListPass \|\|= window\.CTMSessionListDelta\.createListPassCoalescer\(\{ run: onSessionsList \}\)\)\.offer\(msg,/);
  assert.equal(INDEX_HTML.endsWith('\n'), true, 'trailing newline preserved');
});
