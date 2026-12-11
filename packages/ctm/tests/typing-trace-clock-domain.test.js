'use strict';

// The typing-interaction rollup must never
// compute a keystroke-to-paint value from two DIFFERENT clocks. The keydown stamp may be the
// browser's accepted wall clock (server/parts/32-resume-lifecycle.js accepts it only within a
// minute of the server's receive time) and the painted stamp is the client-reported `clientAt`,
// so on a machine whose browser clock ran 298 s behind `Date.now()` every live rollup read
// p50=p95=p99=max=0. A cross-domain pair (or a same-domain pair whose paint precedes its key) is
// counted, never sampled.

const test = require('node:test');
const assert = require('node:assert/strict');
const { createTypingInteractionTraceStore } = require('../lib/typing-interaction-trace');

test('keydown and painted on the client clock produce one real ktp sample', () => {
  const rollups = [];
  const traces = createTypingInteractionTraceStore({
    now: () => 0, ttlMs: 60_000, onRollup: (r) => rollups.push(r),
  });
  const id = traces.begin({
    sessionId: 'sess-a', inputSeq: 1, clientId: 'client-1', agentType: 'codex', at: 1000, clock: 'client',
  });
  traces.note({ interactionId: id, stage: 'painted', at: 1040, clock: 'client' });

  // The stage vector records the client domain, so a reader can tell the two stamps are comparable.
  const row = traces.snapshot().interactions.find((entry) => entry.interactionId === id);
  assert.equal(row.stages['browser-keydown'].clock, 'client');
  assert.equal(row.stages.painted.clock, 'client');

  assert.equal(traces.flushRollups(2000), 1);
  const rollup = rollups[0];
  assert.equal(rollup.paintedCount, 1);
  assert.equal(rollup.ktpSamples, 1);
  assert.equal(rollup.ktpClockMixed, 0);
  assert.equal(rollup.ktpNegative, 0);
  assert.equal(rollup.p95Ms, 40);
  assert.equal(rollup.p50Ms, 40);
  assert.equal(rollup.maxMs, 40);
});

test('a client-clock paint that precedes its key is counted negative, never sampled', () => {
  const rollups = [];
  const traces = createTypingInteractionTraceStore({
    now: () => 0, ttlMs: 60_000, onRollup: (r) => rollups.push(r),
  });
  const keydownAt = 1000;
  const id = traces.begin({
    sessionId: 'sess-a', inputSeq: 1, clientId: 'client-1', agentType: 'codex', at: keydownAt, clock: 'client',
  });
  traces.note({ interactionId: id, stage: 'painted', at: keydownAt - 298_000 + 40, clock: 'client' });

  assert.equal(traces.flushRollups(2000), 1);
  const rollup = rollups[0];
  assert.equal(rollup.paintedCount, 1, 'paintedCount keeps its meaning: the interaction did paint');
  assert.equal(rollup.ktpSamples, 0);
  assert.equal(rollup.ktpClockMixed, 0);
  assert.equal(rollup.ktpNegative, 1);
  assert.equal(rollup.p95Ms, 0);
  assert.equal(rollup.maxMs, 0);
});

test('keydown on the server clock + painted on the client clock is mixed, never sampled', () => {
  const rollups = [];
  const traces = createTypingInteractionTraceStore({
    now: () => 0, ttlMs: 60_000, onRollup: (r) => rollups.push(r),
  });
  const id = traces.begin({
    sessionId: 'sess-a', inputSeq: 1, clientId: 'client-1', agentType: 'codex', at: 1000, clock: 'server',
  });
  traces.note({ interactionId: id, stage: 'painted', at: 1040, clock: 'client' });

  const row = traces.snapshot().interactions.find((entry) => entry.interactionId === id);
  // 'server' is the default domain and is not materialized on the record (an absent clock reads as
  // the server clock), so only the client-domain stage carries the field.
  assert.equal(row.stages['browser-keydown'].clock, undefined);
  assert.equal(row.stages.painted.clock, 'client');

  assert.equal(traces.flushRollups(2000), 1);
  const rollup = rollups[0];
  assert.equal(rollup.paintedCount, 1);
  assert.equal(rollup.ktpSamples, 0);
  assert.equal(rollup.ktpClockMixed, 1);
  assert.equal(rollup.ktpNegative, 0);
  assert.equal(rollup.p95Ms, 0);
});

test('a fallback keydown (no clock carried) plus a client-reported paint is mixed', () => {
  const rollups = [];
  const traces = createTypingInteractionTraceStore({
    now: () => 0, ttlMs: 60_000, onRollup: (r) => rollups.push(r),
  });
  const id = traces.begin({ sessionId: 'sess-a', inputSeq: 1, clientId: 'client-1', agentType: 'codex', at: 1000 });
  // The receipt path (lib/ws/state-sync.js) notes painted with clientReported: true and passes the
  // socket identity the store validates against the row.
  traces.note({
    interactionId: id, stage: 'painted', at: 1040, clientReported: true,
    sessionId: 'sess-a', clientId: 'client-1', socketGeneration: 0,
  });
  assert.equal(traces.flushRollups(2000), 1);
  assert.equal(rollups[0].ktpClockMixed, 1);
  assert.equal(rollups[0].ktpSamples, 0);
  assert.equal(rollups[0].p95Ms, 0);
});

test('same-clock rows keep their old percentiles while mixed/negative rows are counted separately', () => {
  const rollups = [];
  const traces = createTypingInteractionTraceStore({
    now: () => 0, ttlMs: 60_000, onRollup: (r) => rollups.push(r),
  });
  // Two honest server-clock rows: ktp 100 and 300.
  for (const [seq, ktp] of [[1, 100], [2, 300]]) {
    const id = traces.begin({ sessionId: 'sess-a', inputSeq: seq, clientId: 'client-1', agentType: 'codex', at: 0 });
    traces.note({ interactionId: id, stage: 'painted', at: ktp });
  }
  // One mixed and one negative row: neither may move the percentile.
  const mixed = traces.begin({ sessionId: 'sess-a', inputSeq: 3, clientId: 'client-1', agentType: 'codex', at: 0 });
  traces.note({ interactionId: mixed, stage: 'painted', at: 900_000, clock: 'client' });
  const negative = traces.begin({
    sessionId: 'sess-a', inputSeq: 4, clientId: 'client-1', agentType: 'codex', at: 1_000_000, clock: 'client',
  });
  traces.note({ interactionId: negative, stage: 'painted', at: 999_000, clock: 'client' });

  assert.equal(traces.flushRollups(2_000_000), 1);
  const rollup = rollups[0];
  assert.equal(rollup.count, 4);
  assert.equal(rollup.paintedCount, 4);
  assert.equal(rollup.ktpSamples, 2);
  assert.equal(rollup.ktpClockMixed, 1);
  assert.equal(rollup.ktpNegative, 1);
  assert.equal(rollup.p50Ms, 100);
  assert.equal(rollup.p95Ms, 300);
  assert.equal(rollup.p99Ms, 300);
  assert.equal(rollup.maxMs, 300, 'the 900 s mixed row must not leak into maxMs');
});

test('the rolling window summary also excludes cross-clock and negative rows from its percentile', () => {
  const traces = createTypingInteractionTraceStore({ now: () => 0, ttlMs: 60_000 });
  const honest = traces.begin({ sessionId: 'sess-a', inputSeq: 1, clientId: 'client-1', agentType: 'codex', at: 0 });
  traces.note({ interactionId: honest, stage: 'painted', at: 120 });
  const mixed = traces.begin({ sessionId: 'sess-a', inputSeq: 2, clientId: 'client-1', agentType: 'codex', at: 0 });
  traces.note({ interactionId: mixed, stage: 'painted', at: 500_000, clock: 'client' });

  const summary = traces.getWindowSummary(10_000);
  assert.equal(summary.count, 2, 'count still counts every painted interaction in the window');
  assert.equal(summary.p95Ms, 120, 'only the same-clock sample is a percentile input');
});
