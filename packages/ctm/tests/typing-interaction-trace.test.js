'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  createTypingInteractionTraceStore, STAGES, GATES, noteWorkerStageMessage, pendingInteractionIdsFor,
} = require('../lib/typing-interaction-trace');

// API specs
// It pins the exact STAGES order and the gate enum, and proves an
// `emit-refused` record carries a `gate` from that enum plus the rollup's new gateHoldMs/gateTop
// fields.

// 'host-posted' is a new
// required stage between 'server-received' and 'pty-written' -- the frame was handed to the
// session host, but the syscall has not yet returned (see _onHostInputAck in server.js). A
// trace that expires there reports lastStage 'host-posted'.
// ──────────────────────────────────────────────────────────────────────────────────────────
// 'echo-bytes'/'echo-cell' land immediately after 'pty-output' -- the two shadow, per-key echo
// matchers from lib/typing-worker-stages.js. This is the ONE intentional change to this file's
// existing vectors (everything else in the stage walk is untouched).
// 'frame-posted'
// lands between 'emit-refused' and 'mirror-revision' -- the optional worker stamp for the ids the
// frame that just SHIPPED already covers (see lib/typing-worker-stages.js
// noteFramePostedForEchoed). Additive, exactly like the pair above.
// Two more
// optional stages -- 'host-pty-data' immediately before 'pty-output' (the HOST's mirror-feed
// coalescer receipt, carried on the 'feed' op as `hostReceivedAt`) and 'frame-arrived' between
// 'frame-posted' and 'mirror-revision' (main's first touch of the frame, `_mainArrivedAt`).
// Additive again: neither can move lastCompletedBoundary (both are in OPTIONAL_STAGES).
test('STAGES matches the API spec order exactly', () => {
  assert.deepEqual(STAGES, [
    'browser-keydown', 'server-received', 'host-posted', 'pty-written',
    'host-pty-data', 'pty-output',
    'echo-bytes', 'echo-cell',
    'worker-received', 'mirror-written', 'emit-offered', 'emit-refused',
    'frame-posted',
    'frame-arrived',
    'mirror-revision', 'frame-sent', 'socket-received', 'apply-started',
    'applied', 'ack-received', 'painted', 'frame-dropped',
  ]);
});

test('GATES is the closed gate enum (suppression/no-audience/client-fault gates deleted)', () => {
  // The
  // single in-flight slot became a bounded window, so the emitter's only refusal is 'window-full'.
  // The old 'in-flight-*' names stay in the enum so older rows still parse.
  assert.deepEqual(GATES, [
    'window-full', 'in-flight-keyframe', 'in-flight-delta', 'rate', 'hidden', 'nudge', 'sync-hold', 'settle',
  ]);
});

test('an emit-refused record carries a gate from GATES and the in-flight fields, and does not block the boundary walk', () => {
  let now = 5000;
  const traces = createTypingInteractionTraceStore({ now: () => now, limit: 8, ttlMs: 60_000 });
  const interactionId = traces.begin({ sessionId: 's1', inputSeq: 1, clientId: 'c1', socketGeneration: 1, at: now });
  now += 5;
  traces.note({ interactionId, stage: 'server-received', at: now });
  now += 5;
  traces.note({ interactionId, stage: 'host-posted', at: now });
  now += 5;
  traces.note({ interactionId, stage: 'pty-written', at: now });
  now += 5;
  traces.note({
    interactionId, stage: 'emit-refused', at: now,
    gate: 'in-flight-keyframe', inFlightSeq: 24, inFlightKind: 'keyframe',
    inFlightApplyStarted: 24, inFlightAgeMs: 12600, rejectedSurfaceEpoch: 2,
    sweepSkipReason: 'nack-epoch-bar',
  });
  for (const stage of ['mirror-revision', 'frame-sent', 'socket-received', 'apply-started', 'applied', 'ack-received', 'painted']) {
    now += 5;
    traces.note({ interactionId, stage, at: now });
  }

  const row = traces.snapshot().interactions[0];
  assert.equal(row.stages['emit-refused'].gate, 'in-flight-keyframe');
  assert.equal(row.stages['emit-refused'].inFlightSeq, 24);
  assert.equal(row.stages['emit-refused'].sweepSkipReason, 'nack-epoch-bar');
  // The stages (worker-received, mirror-written, emit-offered) and emit-refused itself
  // are OPTIONAL: their absence/presence must never block lastCompletedBoundary from reaching
  // painted -- exactly like pty-output today.
  assert.equal(row.lastCompletedBoundary, 'painted');

  let gateSeen = '';
  const rollups = [];
  const store2 = createTypingInteractionTraceStore({
    now: () => now, limit: 8, ttlMs: 60_000, onRollup: (r) => rollups.push(r),
  });
  const id2 = store2.begin({ sessionId: 's2', inputSeq: 1, clientId: 'c1', socketGeneration: 1, at: now });
  store2.note({ interactionId: id2, stage: 'emit-refused', at: now, gate: 'in-flight-keyframe' });
  now += 10;
  store2.note({ interactionId: id2, stage: 'frame-sent', at: now });
  now += 5;
  store2.note({ interactionId: id2, stage: 'painted', at: now });
  store2.flushRollups(now);
  assert.equal(rollups.length, 1);
  gateSeen = rollups[0].gateTop;
  assert.equal(gateSeen, 'in-flight-keyframe');
  assert.ok(rollups[0].gateHoldMs['in-flight-keyframe'] > 0);
  assert.equal(typeof rollups[0].workerReceivedP95Ms, 'number');
  assert.equal(typeof rollups[0].mirrorWrittenP95Ms, 'number');
  assert.equal(typeof rollups[0].emitOfferedP95Ms, 'number');
  assert.equal(rollups[0].workerLoopMaxMs, 0);
  assert.deepEqual(rollups[0].host, { loadPerCore: 0, elu: 0, ctxSwitchRate: 0 });
});

test('an unrecognized gate name is dropped to empty string, not silently widening the enum', () => {
  let now = 6000;
  const traces = createTypingInteractionTraceStore({ now: () => now, limit: 8, ttlMs: 60_000 });
  const interactionId = traces.begin({ sessionId: 's1', inputSeq: 1, clientId: 'c1', socketGeneration: 1, at: now });
  traces.note({ interactionId, stage: 'emit-refused', at: now, gate: 'not-a-real-gate' });
  const row = traces.snapshot().interactions[0];
  assert.equal(row.stages['emit-refused'].gate, '');
});

// 'frame-posted'
// is a new OPTIONAL worker stage stamped only for the ids the shipped frame already covers. Its
// absence must not move the boundary walk, and when present it must sit between
// 'emit-refused' and 'mirror-revision'.
test('frame-posted is optional and ordered between emit-refused and mirror-revision', () => {
  let now = 9000;
  const store = createTypingInteractionTraceStore({ now: () => now, limit: 8, ttlMs: 60_000 });

  // Row 1: the worker path WITH frame-posted between emit-refused and mirror-revision.
  const withStage = store.begin({
    sessionId: 's1', inputSeq: 1, clientId: 'c1', socketGeneration: 1, at: now,
  });
  for (const stage of ['server-received', 'host-posted', 'pty-written']) {
    now += 5;
    store.note({ interactionId: withStage, stage, at: now });
  }
  store.note({ interactionId: withStage, stage: 'emit-refused', at: now, gate: 'rate' });
  now += 3;
  store.note({ interactionId: withStage, stage: 'frame-posted', at: now, offeredEchoSeq: 5 });
  for (const stage of [
    'mirror-revision', 'frame-sent', 'socket-received', 'apply-started', 'applied', 'ack-received', 'painted',
  ]) {
    now += 5;
    store.note({ interactionId: withStage, stage, at: now });
  }

  // Row 2: the legacy shape -- every stage except frame-posted.
  const withoutStage = store.begin({
    sessionId: 's1', inputSeq: 2, clientId: 'c1', socketGeneration: 1, at: now,
  });
  for (const stage of ['server-received', 'host-posted', 'pty-written']) {
    now += 5;
    store.note({ interactionId: withoutStage, stage, at: now });
  }
  store.note({ interactionId: withoutStage, stage: 'emit-refused', at: now, gate: 'rate' });
  for (const stage of [
    'mirror-revision', 'frame-sent', 'socket-received', 'apply-started', 'applied', 'ack-received', 'painted',
  ]) {
    now += 5;
    store.note({ interactionId: withoutStage, stage, at: now });
  }

  const rows = store.snapshot().interactions;
  const withRow = rows.find((row) => row.interactionId === withStage);
  const withoutRow = rows.find((row) => row.interactionId === withoutStage);
  assert.equal(withRow.stages['frame-posted'].at, withRow.stages['emit-refused'].at + 3);
  assert.equal(withoutRow.stages['frame-posted'], undefined);
  // The SAME lastCompletedBoundary either way -- an optional stage never blocks the walk.
  assert.equal(withoutRow.lastCompletedBoundary, withRow.lastCompletedBoundary,
    'a row without frame-posted reports the same lastCompletedBoundary as one with it');
  assert.equal(withRow.lastCompletedBoundary, 'painted');
  // The stage sits after emit-refused, with 'frame-arrived' between it and
  // 'mirror-revision' -- the order is the contract, not the adjacency.
  assert.equal(STAGES.indexOf('frame-posted'), STAGES.indexOf('emit-refused') + 1);
  assert.equal(STAGES.indexOf('frame-arrived'), STAGES.indexOf('frame-posted') + 1);
  assert.equal(STAGES.indexOf('frame-arrived') + 1, STAGES.indexOf('mirror-revision'));
});

test('noteWorkerStageMessage fans a typing-stage message out to every id it carries', () => {
  let now = 7000;
  const traces = createTypingInteractionTraceStore({ now: () => now, limit: 8, ttlMs: 60_000 });
  const id1 = traces.begin({ sessionId: 's1', inputSeq: 1, clientId: 'c1', socketGeneration: 1, at: now });
  const id2 = traces.begin({ sessionId: 's1', inputSeq: 2, clientId: 'c1', socketGeneration: 1, at: now });
  now += 5;
  const handled = noteWorkerStageMessage(traces, {
    type: 'typing-stage', sessionId: 's1', stage: 'worker-received', at: now, interactionIds: [id1, id2],
  });
  assert.equal(handled, true);
  const rows = traces.snapshot().interactions;
  const row1 = rows.find((r) => r.interactionId === id1);
  const row2 = rows.find((r) => r.interactionId === id2);
  assert.equal(row1.stages['worker-received'].at, now);
  assert.equal(row2.stages['worker-received'].at, now);
  // A non-'typing-stage' message is not this function's job -- it returns false and notes nothing.
  assert.equal(noteWorkerStageMessage(traces, { type: 'feed-result' }), false);
  // An emit-refused typing-stage carries the gate + in-flight fields through the same fan-out.
  noteWorkerStageMessage(traces, {
    type: 'typing-stage', sessionId: 's1', stage: 'emit-refused', at: now,
    interactionIds: [id1], gate: 'in-flight-delta', inFlightSeq: 9, sweepSkipReason: 'suppressed',
  });
  const refusedRow = traces.snapshot().interactions.find((r) => r.interactionId === id1);
  assert.equal(refusedRow.stages['emit-refused'].gate, 'in-flight-delta');
  assert.equal(refusedRow.stages['emit-refused'].inFlightSeq, 9);
});

test('a fanned-out emit-offered/frame-posted keeps the frame echoedThroughSeq, first-wins, omitted when absent', () => {
  let now = 20_000;
  const store = createTypingInteractionTraceStore({ now: () => now, limit: 8, ttlMs: 60_000 });
  const interactionId = store.begin({
    sessionId: 's1', inputSeq: 3, clientId: 'c1', socketGeneration: 1, at: now,
  });
  const fanOut = (stage) => noteWorkerStageMessage(store, {
    type: 'typing-stage', sessionId: 's1', stage, at: (now += 1), interactionIds: [interactionId],
    offeredEchoSeq: 5,
  });
  assert.equal(fanOut('emit-offered'), true);
  assert.equal(fanOut('frame-posted'), true);

  const row = store.snapshot().interactions.find((entry) => entry.interactionId === interactionId);
  // The row's own inputSeq (begin()) is what the new field is meant to be compared against.
  assert.equal(row.inputSeq, 3);
  assert.equal(row.stages['emit-offered'].offeredEchoSeq, 5);
  assert.equal(row.stages['frame-posted'].offeredEchoSeq, 5);

  // First-wins, exactly like every other stage: a later note (even with a different seq) keeps
  // the original record and its timestamp.
  const firstAt = row.stages['frame-posted'].at;
  now += 5;
  store.note({ interactionId, stage: 'frame-posted', at: now, offeredEchoSeq: 9 });
  const after = store.snapshot().interactions.find((entry) => entry.interactionId === interactionId);
  assert.equal(after.stages['frame-posted'].offeredEchoSeq, 5);
  assert.equal(after.stages['frame-posted'].at, firstAt);

  // A worker message with no seq at all records `{ at }` -- an absent seq must not read as 0.
  const plainId = store.begin({
    sessionId: 's1', inputSeq: 4, clientId: 'c1', socketGeneration: 1, at: (now += 1),
  });
  noteWorkerStageMessage(store, {
    type: 'typing-stage', sessionId: 's1', stage: 'emit-offered', at: (now += 1), interactionIds: [plainId],
  });
  const plainRow = store.snapshot().interactions.find((entry) => entry.interactionId === plainId);
  assert.equal('offeredEchoSeq' in plainRow.stages['emit-offered'], false);
});

// The newer:
// -- the `frame-arrived` record's own shape. The stage is main's arrival stamp and
// carries `mainSpans` (what main was running while the frame was in flight); `host-pty-data`
// It is a bare timestamp like its neighbours. Both are OPTIONAL, so neither may move the walk.
test('frame-arrived keeps the top-3 mainSpans and drops malformed entries; host-pty-data stays a bare stamp', () => {
  let now = 30_000;
  const store = createTypingInteractionTraceStore({ now: () => now, limit: 8, ttlMs: 60_000 });
  const interactionId = store.begin({
    sessionId: 's1', inputSeq: 1, clientId: 'c1', socketGeneration: 1, at: now,
  });
  now += 4;
  store.note({ interactionId, stage: 'host-pty-data', at: now });
  now += 1;
  store.note({ interactionId, stage: 'pty-output', at: now });
  now += 10;
  store.note({ interactionId, stage: 'frame-posted', at: now, offeredEchoSeq: 1 });
  now += 37;
  // Deliberately unsorted, over-long and malformed: the store owns the ranking, the 120-char name
  // bound and the "drop what cannot be read" rule, not the sender.
  store.note({
    interactionId, stage: 'frame-arrived', at: now,
    mainSpans: [
      { name: 'small', overlapMs: 2 },
      null,
      { name: `${'x'.repeat(200)}`, overlapMs: 9 },
      { overlapMs: 5 },
      'not-an-object',
      { name: 'biggest', overlapMs: 12 },
      { name: 'middle', overlapMs: 7 },
    ],
  });

  const row = store.snapshot().interactions.find((entry) => entry.interactionId === interactionId);
  assert.equal(row.stages['host-pty-data'].at, 30_004);
  assert.deepEqual(Object.keys(row.stages['host-pty-data']), ['at'],
    'host-pty-data carries a bare timestamp, exactly like pty-output/worker-received');
  const spans = row.stages['frame-arrived'].mainSpans;
  assert.equal(spans.length, 3, 'at most 3 entries survive');
  assert.deepEqual(spans.map((span) => span.name), ['biggest', 'x'.repeat(120), 'middle'],
    'ordered by overlapMs descending, with each name bounded to 120 chars');
  assert.deepEqual(spans.map((span) => span.overlapMs), [12, 9, 7]);
  assert.ok(spans.every((span) => Number.isInteger(span.overlapMs) && span.overlapMs >= 0),
    'overlapMs is a non-negative integer');
  assert.ok(spans.every((span) => typeof span.name === 'string' && span.name.length <= 120));

  // No array offered means `{ at }` alone -- an absent set of spans must never read as `[]`.
  const bareId = store.begin({
    sessionId: 's1', inputSeq: 2, clientId: 'c1', socketGeneration: 1, at: (now += 1),
  });
  store.note({ interactionId: bareId, stage: 'frame-arrived', at: (now += 1) });
  const bareRow = store.snapshot().interactions.find((entry) => entry.interactionId === bareId);
  assert.deepEqual(Object.keys(bareRow.stages['frame-arrived']), ['at']);

  // First-wins, like every other stage: a later arrival note neither rewrites `at` nor the spans.
  store.note({ interactionId, stage: 'frame-arrived', at: (now += 5), mainSpans: [{ name: 'late', overlapMs: 99 }] });
  const after = store.snapshot().interactions.find((entry) => entry.interactionId === interactionId);
  assert.equal(after.stages['frame-arrived'].at, 30_052);
  assert.deepEqual(after.stages['frame-arrived'].mainSpans, spans);
});

// The two new stages are additive -- a row that never gets them reports the SAME
// lastCompletedBoundary as one that does, and a row whose walk stops at `frame-posted` still
// stops there (the earlier figure, unchanged by the newer insertion between it and `mirror-revision`).
test('rows without host-pty-data/frame-arrived report the same lastCompletedBoundary as today', () => {
  const store = createTypingInteractionTraceStore({ now: () => 1000, limit: 8, ttlMs: 60_000 });
  const withNew = store.begin({ interactionId: 'with-new', sessionId: 's1', inputSeq: 1, at: 1000 });
  const withoutNew = store.begin({ interactionId: 'without-new', sessionId: 's1', inputSeq: 2, at: 1000 });
  const framesOnly = store.begin({ interactionId: 'frames-only', sessionId: 's1', inputSeq: 3, at: 1000 });
  let at = 1000;
  for (const stage of ['server-received', 'host-posted', 'pty-written']) {
    at += 2;
    store.note({ interactionId: withNew, stage, at });
    store.note({ interactionId: withoutNew, stage, at });
    store.note({ interactionId: framesOnly, stage, at });
  }
  // The newer row gets both new stages on the way past; the earlier-shaped row gets neither.
  store.note({ interactionId: withNew, stage: 'host-pty-data', at: (at += 1) });
  store.note({ interactionId: withNew, stage: 'pty-output', at: (at += 1) });
  store.note({ interactionId: withoutNew, stage: 'pty-output', at });
  store.note({ interactionId: framesOnly, stage: 'frame-posted', at: (at += 1), offeredEchoSeq: 3 });
  store.note({ interactionId: withNew, stage: 'frame-posted', at, offeredEchoSeq: 1 });
  store.note({ interactionId: withNew, stage: 'frame-arrived', at: (at += 30) });
  store.note({ interactionId: withoutNew, stage: 'mirror-revision', at });
  store.note({ interactionId: withNew, stage: 'mirror-revision', at: (at += 1) });
  for (const stage of ['frame-sent', 'socket-received', 'apply-started', 'applied', 'ack-received', 'painted']) {
    store.note({ interactionId: withNew, stage, at: (at += 1) });
    store.note({ interactionId: withoutNew, stage, at });
  }

  const rows = store.snapshot().interactions;
  const rowFor = (id) => rows.find((entry) => entry.interactionId === id);
  assert.equal(rowFor('with-new').lastCompletedBoundary, 'painted');
  assert.equal(rowFor('without-new').lastCompletedBoundary, 'painted',
    'a row with neither new stage still reaches painted');
  // The stopped row (frame-posted, never mirrored) reports the same boundary it did before --
  // an absent `frame-arrived` is skipped by the walk, not treated as the end of progress.
  assert.equal(rowFor('frames-only').lastCompletedBoundary, 'frame-posted');
  assert.equal(rowFor('with-new').stages['frame-arrived'].at, 1039);
});

test('gateHoldMs is frame-sent.at minus emit-refused.at, 0 when either endpoint is missing', () => {
  let now = 8000;
  const rollups = [];
  const store = createTypingInteractionTraceStore({
    now: () => now, limit: 8, ttlMs: 60_000, onRollup: (r) => rollups.push(r),
  });
  // Refused, then a frame ships 37ms later -- gateHoldMs is exactly that span, not the whole
  // keydown-to-paint duration (the proxy this replaces).
  const id1 = store.begin({ sessionId: 'sA', inputSeq: 1, clientId: 'c1', socketGeneration: 1, at: now });
  now += 100; // keydown-to-refusal gap the OLD proxy would have counted; the new formula ignores it
  store.note({ interactionId: id1, stage: 'emit-refused', at: now, gate: 'rate' });
  now += 37;
  store.note({ interactionId: id1, stage: 'frame-sent', at: now });
  now += 5;
  store.note({ interactionId: id1, stage: 'painted', at: now });

  // Refused but never got a frame-sent stamp (row expires unpainted) -- gateHoldMs falls back to 0.
  const id2 = store.begin({ sessionId: 'sA', inputSeq: 2, clientId: 'c1', socketGeneration: 1, at: now });
  store.note({ interactionId: id2, stage: 'emit-refused', at: now, gate: 'rate' });

  store.flushRollups(now + 70_000); // past ttlMs -- id2 expires (never painted), id1 already closed
  assert.equal(rollups.length, 1);
  assert.equal(rollups[0].gateHoldMs.rate, 37);
});

test('pendingInteractionIdsFor reads interactionId off the session._typingInteractionByInputSeq map, bounded to the tail', () => {
  assert.deepEqual(pendingInteractionIdsFor(null), []);
  const map = new Map();
  for (let i = 1; i <= 30; i++) map.set(i, { interactionId: `int-${i}`, clientId: 'c1' });
  const ids = pendingInteractionIdsFor(map);
  assert.equal(ids.length, 24);
  assert.equal(ids[0], 'int-7'); // the oldest 6 are dropped, newest 24 kept
  assert.equal(ids[23], 'int-30');
  // Tolerates the legacy bare-string record shape _recordInputEchoFromFrame already handles.
  const legacyMap = new Map([[1, 'legacy-id']]);
  assert.deepEqual(pendingInteractionIdsFor(legacyMap), ['legacy-id']);
});

test('joins ordinary running input through applied and sampled paint', () => {
  let now = 1000;
  const traces = createTypingInteractionTraceStore({ now: () => now, limit: 8, ttlMs: 60_000 });
  const interactionId = traces.begin({
    sessionId: 's1', inputSeq: 7, clientId: 'c1', socketGeneration: 3,
    agentType: 'codex', at: now,
  });
  assert.equal(interactionId, 's1:7:c1:3');

  const stages = [
    ['server-received', 1001], ['host-posted', 1001], ['pty-written', 1002], ['mirror-revision', 1010],
    ['frame-sent', 1014], ['socket-received', 1018], ['apply-started', 1020],
    ['applied', 1030], ['ack-received', 1032], ['painted', 1040],
  ];
  for (const [stage, at] of stages) {
    now = at;
    traces.note({ interactionId, stage, at, gridRevision: 11, frameSeq: 9 });
  }

  const row = traces.snapshot().interactions[0];
  assert.equal(row.agentType, 'codex');
  assert.equal(row.lastCompletedBoundary, 'painted');
  assert.equal(row.durationMs, 40);
  assert.equal(row.stages.applied.at, 1030);
  assert.equal(row.stages.painted.at, 1040);
  assert.equal(traces.snapshot().providers.codex.applied.count, 1);
});

test('keeps socket generations isolated and diagnoses the first missing boundary', () => {
  let now = 2000;
  const traces = createTypingInteractionTraceStore({ now: () => now, limit: 8, ttlMs: 60_000 });
  const oldId = traces.begin({ sessionId: 's1', inputSeq: 1, clientId: 'c1', socketGeneration: 1, agentType: 'claude' });
  const newId = traces.begin({ sessionId: 's1', inputSeq: 1, clientId: 'c1', socketGeneration: 2, agentType: 'claude' });
  for (const stage of ['server-received', 'host-posted', 'pty-written', 'mirror-revision', 'frame-sent']) {
    traces.note({ interactionId: oldId, stage, at: 2005 });
  }
  traces.note({ interactionId: newId, stage: 'applied', at: 2010 });

  now = 2600;
  const violations = traces.violations({ thresholdMs: 500 });
  assert.equal(violations.length, 1);
  assert.equal(violations[0].interactionId, oldId);
  assert.equal(violations[0].lastCompletedBoundary, 'frame-sent');
  assert.equal(violations[0].missingBoundary, 'socket-received');
});

test('retention is bounded by capacity and ttl', () => {
  let now = 0;
  const traces = createTypingInteractionTraceStore({ now: () => now, limit: 2, ttlMs: 100 });
  traces.begin({ sessionId: 'a', inputSeq: 1, clientId: 'c', socketGeneration: 1 });
  now = 10;
  traces.begin({ sessionId: 'b', inputSeq: 1, clientId: 'c', socketGeneration: 1 });
  now = 20;
  traces.begin({ sessionId: 'c', inputSeq: 1, clientId: 'c', socketGeneration: 1 });
  assert.deepEqual(traces.snapshot().interactions.map(row => row.sessionId), ['b', 'c']);
  now = 200;
  assert.equal(traces.snapshot().interactions.length, 0);
});

test('captures provider workload and browser queue attribution without retaining input text', () => {
  const traces = createTypingInteractionTraceStore({ now: () => 50 });
  const interactionId = traces.begin({ sessionId: 's', inputSeq: 2, agentType: 'codex', input: 'secret' });
  traces.note({
    interactionId,
    stage: 'applied',
    rawBatchClass: 'synchronized-redraw',
    synchronizedFrameCount: 3,
    mirrorChangedRows: 12,
    frameKind: 'interactive-keyframe',
    frameBytes: 4096,
    queuedBytes: 8192,
    queueDepth: 4,
    codexRepairActions: ['prompt-mask', 'cursor-repair'],
    statusRenderSource: 'stream-push',
  });
  const row = traces.snapshot().interactions[0];
  assert.equal(Object.hasOwn(row, 'input'), false);
  assert.equal(row.workload.frameBytes, 4096);
  assert.deepEqual(row.workload.codexRepairActions, ['prompt-mask', 'cursor-repair']);
});

test('client-reported stages must match the originating socket generation', () => {
  const store = createTypingInteractionTraceStore({ now: () => 100 });
  store.begin({ interactionId: 'i1', sessionId: 's1', clientId: 'focused', socketGeneration: 2, at: 100 });
  assert.strictEqual(store.note({
    interactionId: 'i1',
    stage: 'applied',
    at: 120,
    clientReported: true,
    sessionId: 's1',
    clientId: 'focused',
    socketGeneration: 1,
  }), null);
  assert.strictEqual(store.snapshot().interactions[0].stages.applied, undefined);

  assert.ok(store.note({
    interactionId: 'i1',
    stage: 'applied',
    at: 125,
    clientReported: true,
    sessionId: 's1',
    clientId: 'focused',
    socketGeneration: 2,
  }));
  // r5 (gained expectation, no existing assertion changed): a stage noted with
  // clientReported: true carries the client clock domain, while the server-stamped keydown does
  // not (an absent clock reads as 'server').
  assert.equal(store.snapshot().interactions[0].stages.applied.clock, 'client');
  assert.equal(store.snapshot().interactions[0].stages['browser-keydown'].clock, undefined);
});

test('filters frame interaction ids to the originating client generation', () => {
  const store = createTypingInteractionTraceStore();
  store.begin({ interactionId: 'i1', sessionId: 's1', clientId: 'focused', socketGeneration: 2 });
  store.begin({ interactionId: 'i2', sessionId: 's1', clientId: 'hidden', socketGeneration: 4 });
  assert.deepStrictEqual(store.forReporter(['i1', 'i2'], {
    sessionId: 's1', clientId: 'focused', socketGeneration: 2,
  }), ['i1']);
});

test('a begun interaction records keydown and reports server receipt as the first missing boundary', () => {
  let now = 1;
  const store = createTypingInteractionTraceStore({ now: () => now, ttlMs: 1000 });
  store.begin({ interactionId: 'empty', at: 1 });
  now = 600;
  assert.strictEqual(store.violations({ thresholdMs: 500 })[0].missingBoundary, 'server-received');
});

test('public Codex traces expose only random id, timing, bytes, provider, and bounded context', () => {
  let now = 1_000;
  const store = createTypingInteractionTraceStore({ now: () => now, limit: 8, ttlMs: 60_000 });
  const interactionId = '5e556a0d-5e55-4519-8adf-9770fb3ae2ec';
  store.begin({
    interactionId,
    sessionId: 'private-session-id',
    clientId: 'private-client-id',
    inputSeq: 99,
    socketGeneration: 7,
    agentType: 'codex',
    inputBytes: 3,
    printable: true,
    sampled: true,
    context: {
      hostPressure: 0.72,
      shedding: true,
      analysisPhase: 'running',
      checkpointPhase: 'idle',
      privatePath: '/Users/example-private/secret',
    },
  });
  for (const [stage, at] of [
    ['server-received', 1_004],
    ['pty-written', 1_007],
    ['pty-output', 1_025],
    ['applied', 1_031],
    ['painted', 1_040],
  ]) {
    now = at;
    store.note({ interactionId, stage, at });
  }

  const correlated = [];
  const snapshot = store.publicSnapshot({
    eventLoopMaxMs: 999,
    contextFor: (window) => {
      correlated.push(window);
      return { eventLoopMaxMs: 21 };
    },
  });
  assert.equal(snapshot.interactions.length, 1);
  assert.deepEqual(snapshot.interactions[0], {
    interactionId,
    provider: 'codex',
    inputBytes: 3,
    stagesMs: {
      browserToServer: 4,
      serverToPty: 3,
      ptyRoundTrip: 18,
      outputToTerminal: 6,
      terminalToPaint: 9,
      renderToPaint: 15,
      total: 40,
    },
    context: {
      eventLoopMaxMs: 21,
      hostPressure: 0.72,
      shedding: true,
      analysisPhase: 'running',
      checkpointPhase: 'idle',
    },
  });
  const serialized = JSON.stringify(snapshot);
  assert.doesNotMatch(serialized, /private-session-id|private-client-id|privatePath|secret/);
  assert.deepEqual(correlated, [{
    interactionId,
    startedAt: 1_000,
    endedAt: 1_040,
    completed: true,
  }]);
});

test('public Codex sampling omits fast unsampled input but always retains slow input', () => {
  let now = 0;
  const store = createTypingInteractionTraceStore({ now: () => now, limit: 3, ttlMs: 60_000 });
  const finish = (interactionId, totalMs, sampled = false, agentType = 'codex') => {
    now += 1_000;
    const startedAt = now;
    store.begin({ interactionId, agentType, inputBytes: 1, printable: true, sampled, at: startedAt });
    store.note({ interactionId, stage: 'server-received', at: startedAt + 1 });
    store.note({ interactionId, stage: 'pty-written', at: startedAt + 2 });
    store.note({ interactionId, stage: 'pty-output', at: startedAt + Math.max(3, totalMs - 20) });
    store.note({ interactionId, stage: 'painted', at: startedAt + totalMs });
    now = startedAt + totalMs;
  };
  finish('fast-unsampled', 40);
  finish('slow-unsampled', 151);
  finish('claude-slow', 300, true, 'claude');

  assert.deepEqual(
    store.publicSnapshot({ slowThresholdMs: 150 }).interactions.map(row => row.interactionId),
    ['slow-unsampled'],
  );
});

test('synthetic PTY delay is attributed to the PTY round-trip segment', () => {
  let now = 10_000;
  const store = createTypingInteractionTraceStore({ now: () => now });
  store.begin({
    interactionId: 'delayed-pty',
    agentType: 'codex',
    inputBytes: 1,
    printable: true,
    sampled: true,
    at: now,
  });
  store.note({ interactionId: 'delayed-pty', stage: 'server-received', at: 10_002 });
  store.note({ interactionId: 'delayed-pty', stage: 'pty-written', at: 10_004 });
  store.note({ interactionId: 'delayed-pty', stage: 'pty-output', at: 10_204 });
  store.note({ interactionId: 'delayed-pty', stage: 'applied', at: 10_210 });
  store.note({ interactionId: 'delayed-pty', stage: 'painted', at: 10_216 });
  now = 10_216;

  const stages = store.publicSnapshot().interactions[0].stagesMs;
  assert.equal(stages.ptyRoundTrip, 200);
  assert.ok(stages.ptyRoundTrip > stages.browserToServer + stages.serverToPty + stages.renderToPaint);
});

test('public Codex trace retention has an independent cap', () => {
  let now = 0;
  const store = createTypingInteractionTraceStore({
    now: () => now,
    limit: 10,
    publicLimit: 2,
    ttlMs: 60_000,
  });
  for (let index = 1; index <= 4; index += 1) {
    now = index * 100;
    const interactionId = `trace-${index}`;
    store.begin({ interactionId, agentType: 'codex', inputBytes: 1, printable: true, sampled: true, at: now });
    store.note({ interactionId, stage: 'painted', at: now + 10 });
  }
  assert.equal(store.snapshot().interactions.length, 4);
  assert.deepEqual(
    store.publicSnapshot().interactions.map(row => row.interactionId),
    ['trace-3', 'trace-4'],
  );
});

test('a promoted slow trace survives later fast unsampled shared-store churn', () => {
  let now = 0;
  const store = createTypingInteractionTraceStore({
    now: () => now,
    limit: 4,
    publicLimit: 2,
    ttlMs: 60_000,
  });
  store.begin({
    interactionId: 'slow', agentType: 'codex', inputBytes: 1, printable: true, sampled: false, at: now,
  });
  now = 151;
  store.note({ interactionId: 'slow', stage: 'painted', at: now });
  for (let index = 0; index < 4; index += 1) {
    now += 10;
    const interactionId = `fast-${index}`;
    store.begin({ interactionId, agentType: 'codex', inputBytes: 1, printable: true, sampled: false, at: now });
    store.note({ interactionId, stage: 'painted', at: now + 1 });
  }

  assert.deepEqual(store.publicSnapshot().interactions.map(row => row.interactionId), ['slow']);
});

// onSlow()
// persistence for interactions that painted slowly, expired unpainted, or carry a
// frame-dropped stage -- report-only, no change to the rollup path above.

test('onSlow: a 400ms painted interaction emits exactly one typing-interaction-slow row with every stage delta', () => {
  let now = 10_000;
  const slow = [];
  const store = createTypingInteractionTraceStore({
    now: () => now, limit: 8, ttlMs: 60_000,
    onSlow: (row) => slow.push(row),
  });
  const interactionId = store.begin({
    interactionId: 'i-slow', sessionId: 's1', clientId: 'c1', socketGeneration: 1,
    agentType: 'claude', printable: true, at: now,
  });
  const stages = [
    ['server-received', 10_010], ['pty-written', 10_020], ['mirror-revision', 10_120],
    ['frame-sent', 10_150], ['socket-received', 10_180], ['apply-started', 10_200],
    ['applied', 10_300], ['ack-received', 10_320], ['painted', 10_400],
  ];
  for (const [stage, at] of stages) {
    now = at;
    store.note({ interactionId, stage, at });
  }
  assert.equal(slow.length, 1);
  assert.deepEqual(slow[0], {
    interactionId: 'i-slow', sessionId: 's1', clientId: 'c1', provider: 'claude', printable: true,
    ktpMs: 400, lastStage: 'painted', dropReason: '',
    // No
    // emit-refused stage was noted for this interaction, so every gate/in-flight field is its
    // empty/zero default.
    gate: '', gateTop: '', inFlightSeq: 0, inFlightKind: '', inFlightApplyStarted: 0,
    inFlightAgeMs: 0, rejectedSurfaceEpoch: 0, sweepSkipReason: '',
    // no ack ever retired an in-flight frame for this interaction, so no held-frame evidence.
    heldBehind: null,
    browserKeydownMs: 0, serverReceivedMs: 10, ptyWrittenMs: 20, ptyOutputMs: null,
    // A painted row carries the shadow echo legs (null when never stamped) and
    // its last optional stage.
    echoBytesMs: null, echoCellMs: null, lastOptionalStage: '',
    // The shipped-frame leg joins the summary next to mirrorRevisionMs, null when the
    // row never got a frame-posted stamp -- the only change to this vector.
    mirrorRevisionMs: 120, framePostedMs: null, frameSentMs: 150, socketReceivedMs: 180, applyStartedMs: 200,
    appliedMs: 300, ackReceivedMs: 320, paintedMs: 400,
  });
});

test('onSlow: a 200ms painted interaction emits no row', () => {
  let now = 0;
  const slow = [];
  const store = createTypingInteractionTraceStore({
    now: () => now, ttlMs: 60_000,
    onSlow: (row) => slow.push(row),
  });
  const interactionId = store.begin({ interactionId: 'i-fast', sessionId: 's1', at: now });
  now = 200;
  store.note({ interactionId, stage: 'painted', at: now });
  assert.equal(slow.length, 0);
});

test('onSlow: an interaction that expires without painting always emits one row with lastStage', () => {
  let now = 0;
  const slow = [];
  const store = createTypingInteractionTraceStore({
    now: () => now, ttlMs: 100,
    onSlow: (row) => slow.push(row),
  });
  const interactionId = store.begin({
    interactionId: 'i-expired', sessionId: 's1', clientId: 'c1', agentType: 'codex', at: now,
  });
  store.note({ interactionId, stage: 'server-received', at: 10 });
  store.note({ interactionId, stage: 'pty-written', at: 20 });
  now = 200; // past ttlMs=100 -- prune() captures it as expired
  store.snapshot();
  assert.equal(slow.length, 1);
  assert.equal(slow[0].interactionId, 'i-expired');
  assert.equal(slow[0].lastStage, 'pty-written');
  assert.equal(slow[0].dropReason, '');
});

// A trace that never
// gets an 'input-ack' (host-posted stamped, pty-written never arrives) expires with
// lastStage 'host-posted' -- proving the write itself never completed, as distinct from
// 'pty-written' (write completed, nothing echoed).
test('onSlow: an interaction that never receives an input-ack expires with lastStage "host-posted"', () => {
  let now = 0;
  const slow = [];
  const store = createTypingInteractionTraceStore({
    now: () => now, ttlMs: 100,
    onSlow: (row) => slow.push(row),
  });
  const interactionId = store.begin({
    interactionId: 'i-never-acked', sessionId: 's1', clientId: 'c1', agentType: 'codex', at: now,
  });
  store.note({ interactionId, stage: 'server-received', at: 10 });
  store.note({ interactionId, stage: 'host-posted', at: 12 });
  // No 'pty-written' -- the host never sent an input-ack (e.g. it crashed, or the
  // syscall never returned before the trace expired).
  now = 200; // past ttlMs=100 -- prune() captures it as expired
  store.snapshot();
  assert.equal(slow.length, 1);
  assert.equal(slow[0].interactionId, 'i-never-acked');
  assert.equal(slow[0].lastStage, 'host-posted');
});

// an expired row reports the last REQUIRED stage it reached -- never an optional one
// (that reverse scan is the misattribution this replaces) -- and the optional stages it did
// reach are reported separately, so the shadow echo stamps stay readable without being read as
// progress.
test('lastObservedStage is required-only and lastOptionalStage carries the optional stages', () => {
  let now = 0;
  const slow = [];
  const rollups = [];
  const store = createTypingInteractionTraceStore({
    now: () => now, ttlMs: 100,
    onSlow: (row) => slow.push(row),
    onRollup: (r) => rollups.push(r),
  });
  const interactionId = store.begin({
    interactionId: 'i-echo', sessionId: 's1', clientId: 'c1', agentType: 'claude', at: 0,
  });
  store.note({ interactionId, stage: 'pty-written', at: 20 });
  store.note({ interactionId, stage: 'pty-output', at: 25 }); // optional: "first output after the key"
  store.note({ interactionId, stage: 'echo-bytes', at: 30 }); // Shadow stamp for that one key
  now = 200; // past ttlMs=100 -- prune() captures it as expired
  store.snapshot();

  assert.equal(slow.length, 1);
  assert.equal(slow[0].lastStage, 'pty-written', 'an optional pty-output is not reported as progress');
  assert.equal(slow[0].lastOptionalStage, 'echo-bytes');
  assert.equal(slow[0].echoBytesMs, 30);
  assert.equal(slow[0].echoCellMs, null);

  assert.equal(store.flushRollups(now), 1);
  assert.deepEqual(rollups[0].unpaintedByLastStage, { 'pty-written': 1 });
  assert.equal(rollups[0].worstUnpainted.lastStage, 'pty-written');
  assert.equal(rollups[0].worstUnpainted.lastOptionalStage, 'echo-bytes');
  assert.equal(rollups[0].worstUnpainted.echoBytesMs, 30);
  assert.equal(rollups[0].worstUnpainted.echoCellMs, null);

  // The two new stages are OPTIONAL: present or absent, they never shorten the boundary walk.
  const optionalStore = createTypingInteractionTraceStore({ now: () => 0 });
  const withEcho = optionalStore.begin({ interactionId: 'i-both', sessionId: 's2', at: 0 });
  for (const stage of [
    'server-received', 'host-posted', 'pty-written', 'echo-bytes', 'echo-cell',
    'mirror-revision', 'frame-sent', 'socket-received', 'apply-started', 'applied',
    'ack-received', 'painted',
  ]) {
    optionalStore.note({ interactionId: withEcho, stage, at: 10 });
  }
  assert.equal(optionalStore.snapshot().interactions[0].lastCompletedBoundary, 'painted');
});

test('onSlow: at most 1 row per second per sessionId -- 3 slow interactions within the window emit exactly 1', () => {
  let now = 0;
  const slow = [];
  const store = createTypingInteractionTraceStore({
    now: () => now, ttlMs: 60_000,
    onSlow: (row) => slow.push(row),
  });
  for (let i = 0; i < 3; i += 1) {
    now = i * 100;
    const interactionId = `i-${i}`;
    store.begin({ interactionId, sessionId: 's1', at: now });
    now += 400; // ktpMs = 400 > 300 for every one of the three
    store.note({ interactionId, stage: 'painted', at: now });
  }
  assert.equal(slow.length, 1);
  assert.equal(slow[0].interactionId, 'i-0');
});

test('onSlow: the frame-dropped stage is recorded with its reason and surfaces as dropReason', () => {
  let now = 0;
  const slow = [];
  const store = createTypingInteractionTraceStore({
    now: () => now, ttlMs: 60_000,
    onSlow: (row) => slow.push(row),
  });
  const interactionId = store.begin({ interactionId: 'i-dropped', sessionId: 's1', at: now });
  now = 50;
  store.note({ interactionId, stage: 'frame-sent', at: now });
  now = 100;
  store.note({ interactionId, stage: 'frame-dropped', at: now, reason: 'client-hidden' });
  const row = store.snapshot().interactions.find(item => item.interactionId === interactionId);
  assert.equal(row.stages['frame-dropped'].at, 100);
  assert.equal(row.stages['frame-dropped'].reason, 'client-hidden');
  now = 500;
  store.note({ interactionId, stage: 'painted', at: now });
  assert.equal(slow.length, 1);
  assert.equal(slow[0].dropReason, 'client-hidden');
});

test('captured trace-time context is not overwritten by diagnostic-read fallback context', () => {
  let now = 0;
  const store = createTypingInteractionTraceStore({ now: () => now });
  store.begin({
    interactionId: 'captured-context',
    agentType: 'codex',
    inputBytes: 1,
    printable: true,
    sampled: true,
    context: {
      eventLoopMaxMs: 0,
      hostPressure: 0.91,
      shedding: true,
      analysisPhase: 'running',
      checkpointPhase: 'running',
    },
  });
  now = 20;
  store.note({ interactionId: 'captured-context', stage: 'painted', at: now });
  const context = store.publicSnapshot({
    hostPressure: 0.1,
    shedding: false,
    analysisPhase: 'idle',
    checkpointPhase: 'idle',
    contextFor: () => ({ eventLoopMaxMs: 17 }),
  }).interactions[0].context;
  assert.deepEqual(context, {
    eventLoopMaxMs: 17,
    hostPressure: 0.91,
    shedding: true,
    analysisPhase: 'running',
    checkpointPhase: 'running',
  });
});

// the ack's report lands on the interaction that was itself refused behind the very seq
// the ack retired -- and on nothing else. `inflight-acked` is not a stage in STAGES, so it can
// never move lastCompletedBoundary.
test('inflight-acked attaches heldBehind for the matching refused seq only, first match wins', () => {
  let now = 1000;
  const store = createTypingInteractionTraceStore({ now: () => now, ttlMs: 60_000 });
  const id = store.begin({
    interactionId: 'i1', sessionId: 's1', inputSeq: 1, clientId: 'c1', agentType: 'codex', at: 1000,
  });
  store.note({
    interactionId: id, stage: 'emit-refused', at: 1010, gate: 'in-flight-delta',
    inFlightSeq: 7, inFlightKind: 'delta', inFlightAgeMs: 30,
  });

  // A note for a DIFFERENT seq attaches nothing.
  now = 1020;
  store.note({ interactionId: id, stage: 'inflight-acked', at: 1020, inFlightSeq: 9, hostRttMs: 500, mainRttMs: 100, windowFrames: 1 });
  let row = store.snapshot().interactions.find(r => r.interactionId === id);
  assert.equal(row.heldBehind, null, 'a note for another seq never attaches');
  assert.equal(row.lastCompletedBoundary, 'browser-keydown', 'inflight-acked is optional: it moves no boundary');

  // The matching seq attaches both legs plus the relay remainder (host - main).
  now = 1030;
  store.note({ interactionId: id, stage: 'inflight-acked', at: 1030, inFlightSeq: 7, hostRttMs: 480, mainRttMs: 300, windowFrames: 1 });
  row = store.snapshot().interactions.find(r => r.interactionId === id);
  assert.deepEqual(row.heldBehind, { seq: 7, hostRttMs: 480, mainRttMs: 300, relayMs: 180 });

  // First match wins: a later ack for the same seq never overwrites the evidence.
  now = 1040;
  store.note({ interactionId: id, stage: 'inflight-acked', at: 1040, inFlightSeq: 7, hostRttMs: 9999, mainRttMs: 1, windowFrames: 1 });
  row = store.snapshot().interactions.find(r => r.interactionId === id);
  assert.deepEqual(row.heldBehind, { seq: 7, hostRttMs: 480, mainRttMs: 300, relayMs: 180 });

  // No main-side evidence (-1) leaves relayMs at -1 rather than reporting a 0 ms relay.
  now = 2000;
  const b = store.begin({ interactionId: 'i2', sessionId: 's1', inputSeq: 2, clientId: 'c1', agentType: 'codex', at: 2000 });
  store.note({ interactionId: b, stage: 'emit-refused', at: 2010, gate: 'in-flight-keyframe', inFlightSeq: 4 });
  now = 2020;
  store.note({ interactionId: b, stage: 'inflight-acked', at: 2020, inFlightSeq: 4, hostRttMs: 250, mainRttMs: -1, windowFrames: 1 });
  const bRow = store.snapshot().interactions.find(r => r.interactionId === b);
  assert.deepEqual(bRow.heldBehind, { seq: 4, hostRttMs: 250, mainRttMs: -1, relayMs: -1 });

  // A never-refused interaction keeps heldBehind null even when an ack is reported for it.
  const c = store.begin({ interactionId: 'i3', sessionId: 's1', inputSeq: 3, clientId: 'c1', agentType: 'codex', at: 3000 });
  store.note({ interactionId: c, stage: 'inflight-acked', at: 3010, inFlightSeq: 4, hostRttMs: 250, mainRttMs: 100, windowFrames: 1 });
  assert.equal(store.snapshot().interactions.find(r => r.interactionId === c).heldBehind, null);
});

test('a slow row carries the held-frame evidence of the interaction that was really held', () => {
  let now = 0;
  const slow = [];
  const store = createTypingInteractionTraceStore({ now: () => now, ttlMs: 60_000, onSlow: row => slow.push(row) });
  const id = store.begin({ interactionId: 'i-slow-held', sessionId: 's1', inputSeq: 1, clientId: 'c1', agentType: 'codex', at: 0 });
  store.note({ interactionId: id, stage: 'emit-refused', at: 50, gate: 'in-flight-delta', inFlightSeq: 7 });
  now = 60;
  store.note({ interactionId: id, stage: 'inflight-acked', at: 60, inFlightSeq: 7, hostRttMs: 500, mainRttMs: 200, windowFrames: 1 });
  now = 700;
  store.note({ interactionId: id, stage: 'painted', at: 700 }); // ktp 700 > 300 -> persisted slow row
  assert.equal(slow.length, 1);
  assert.deepEqual(slow[0].heldBehind, { seq: 7, hostRttMs: 500, mainRttMs: 200, relayMs: 300 });
  assert.equal(slow[0].inFlightSeq, 7, 'the refusal fields are unchanged next to the new evidence');
});
