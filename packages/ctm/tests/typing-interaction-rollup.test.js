'use strict';

// The typing-interaction trace store rolls up closed/expired interactions into one flat
// per-(session,provider) object per flush window, so the keystroke-to-paint distribution
// survives past the 60s in-memory ring instead of vanishing when the ring prunes.

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { createTypingInteractionTraceStore } = require('../lib/typing-interaction-trace');
const { createEventLoopIncidentStore } = require('../lib/event-loop-incidents');
const relayLinkRtt = require('../lib/relay-link-rtt');
const relayTypingRollup = require('../lib/relay-typing-rollup');
const relayBoxMeta = require('../lib/relay-box-meta');
const link = require('../lib/remote-machine-link');
const { makeDeps, fakeCtx, BOX, FakeBoxSocket } = require('./helpers/remote-machine-link-fixtures');

test('closed + expired interactions for one session/provider group into one rollup', () => {
  let now = 0;
  const rollups = [];
  const traces = createTypingInteractionTraceStore({
    now: () => now, ttlMs: 1000, onRollup: (r) => rollups.push(r),
  });

  // A: keydown 0 -> painted 120
  const a = traces.begin({ sessionId: 's1', inputSeq: 1, clientId: 'c1', agentType: 'codex', at: 0 });
  now = 120;
  traces.note({ interactionId: a, stage: 'painted', at: 120 });

  // B: keydown 10 -> painted 100 (ktp 90)
  now = 10;
  const b = traces.begin({ sessionId: 's1', inputSeq: 2, clientId: 'c1', agentType: 'codex', at: 10 });
  now = 100;
  traces.note({ interactionId: b, stage: 'painted', at: 100 });

  // C: keydown 20, never painted -- expires via TTL (ttlMs: 1000)
  now = 20;
  traces.begin({ sessionId: 's1', inputSeq: 3, clientId: 'c1', agentType: 'codex', at: 20 });

  now = 20 + 1000 + 1; // past the TTL relative to C's startedAt

  const emitted = traces.flushRollups(now);
  assert.equal(emitted, 1, 'one group -> one rollup');
  assert.equal(rollups.length, 1);
  const rollup = rollups[0];
  assert.equal(rollup.sessionId, 's1');
  assert.equal(rollup.provider, 'codex');
  assert.equal(rollup.count, 3);
  assert.equal(rollup.paintedCount, 2);
  assert.equal(rollup.unpainted, 1);
  assert.deepEqual(rollup.unpaintedByLastStage, { 'browser-keydown': 1 });
  assert.equal(rollup.p99Ms, 120);
  assert.equal(rollup.maxMs, 120);
  // Both painted interactions here
  // are same-clock (server) rows, so both are real ktp samples and nothing is held out.
  assert.equal(rollup.ktpSamples, 2, 'both painted rows produced a real same-clock sample');
  assert.equal(rollup.ktpClockMixed, 0);
  assert.equal(rollup.ktpNegative, 0);
  assert.ok(rollup.unpaintedMaxMs >= 1000, `unpaintedMaxMs (${rollup.unpaintedMaxMs}) must be >= the TTL age at expiry`);
});

test('expired rollups report the last observed known stage without changing completed latency percentiles', () => {
  let now = 0;
  const rollups = [];
  const traces = createTypingInteractionTraceStore({
    now: () => now, ttlMs: 1000, onRollup: (r) => rollups.push(r),
  });
  const painted = traces.begin({ sessionId: 's1', inputSeq: 1, clientId: 'c1', agentType: 'codex', at: 0 });
  traces.note({ interactionId: painted, stage: 'painted', at: 20 });
  const applied = traces.begin({ sessionId: 's1', inputSeq: 2, clientId: 'c1', agentType: 'codex', at: 0 });
  traces.note({ interactionId: applied, stage: 'applied', at: 10 });
  const sent = traces.begin({ sessionId: 's1', inputSeq: 3, clientId: 'c1', agentType: 'codex', at: 0 });
  traces.note({ interactionId: sent, stage: 'frame-sent', at: 5 });

  now = 1001;
  assert.equal(traces.flushRollups(now), 1);
  assert.equal(rollups[0].paintedCount, 1);
  assert.equal(rollups[0].unpainted, 2);
  assert.deepEqual(rollups[0].unpaintedByLastStage, { applied: 1, 'frame-sent': 1 });
  assert.equal(rollups[0].p95Ms, 20, 'expired ages are not latency samples');
});

test('flushing with nothing new emits 0 rollups', () => {
  const traces = createTypingInteractionTraceStore({ now: () => 0 });
  assert.equal(traces.flushRollups(0), 0);
});

test('two sessions in the same window produce two separate rollups', () => {
  const rollups = [];
  const traces = createTypingInteractionTraceStore({ now: () => 0, onRollup: (r) => rollups.push(r) });
  const a = traces.begin({ sessionId: 's1', inputSeq: 1, clientId: 'c1', agentType: 'codex', at: 0 });
  traces.note({ interactionId: a, stage: 'painted', at: 10 });
  const b = traces.begin({ sessionId: 's2', inputSeq: 1, clientId: 'c2', agentType: 'claude', at: 0 });
  traces.note({ interactionId: b, stage: 'painted', at: 20 });
  const emitted = traces.flushRollups(30);
  assert.equal(emitted, 2);
  assert.deepEqual(new Set(rollups.map((r) => r.sessionId)), new Set(['s1', 's2']));
});

// server.js's onRollup wrapper composes the rollup with
// _eventLoopIncidents.summarize() (replacing the old single-incident correlate() call) so the
// persisted row names the minute's main-loop attribution instead of just eventLoopMaxMs. This
// test drives the SAME composition server.js uses, through a real event-loop-incidents store,
// to prove the rollup carries all four fields plus the unchanged eventLoopMaxMs.
test('server-style composition onto the rollup carries mainLoopBlockedMs/mainLoopBusyMs/mainLoopDeschedMs/mainLoopTopOp via summarize', () => {
  const eventLoopIncidents = createEventLoopIncidentStore();
  eventLoopIncidents.record({
    startedAt: 100, endedAt: 400, blockedMs: 300, op: 'conversation-import-complete', mainThreadCpuFraction: 0.9,
  });
  const rollups = [];
  const traces = createTypingInteractionTraceStore({
    now: () => 0, ttlMs: 1000,
    onRollup: (r) => {
      const ml = eventLoopIncidents.summarize({ startedAt: r.minuteStartedAt, endedAt: r.minuteStartedAt + 60_000 }) || {};
      rollups.push({
        ...r,
        eventLoopMaxMs: Number(ml.topOp?.maxMs || 0),
        mainLoopBlockedMs: Number(ml.blockedMs || 0),
        mainLoopBusyMs: Number(ml.busyMs || 0),
        mainLoopDeschedMs: Number(ml.deschedMs || 0),
        mainLoopTopOp: ml.topOp || null,
      });
    },
  });
  const a = traces.begin({ sessionId: 's1', inputSeq: 1, clientId: 'c1', agentType: 'codex', at: 0 });
  traces.note({ interactionId: a, stage: 'painted', at: 10 });
  traces.flushRollups(20);

  assert.equal(rollups.length, 1);
  const rollup = rollups[0];
  assert.equal(rollup.eventLoopMaxMs, 300, 'unchanged behaviour: max blocked ms in the minute');
  assert.equal(rollup.mainLoopBlockedMs, 300);
  assert.equal(rollup.mainLoopBusyMs, 300, 'mainThreadCpuFraction 0.9 >= 0.5 -> busy, not desched');
  assert.equal(rollup.mainLoopDeschedMs, 0);
  assert.deepEqual(rollup.mainLoopTopOp, { name: 'conversation-import-complete', maxMs: 300, cpuFraction: 0.9 });
});

// The protected `typing-latency-rollup` row must carry the minute's WORST keystroke's
// full stage vector. The per-keystroke `typing-interaction-slow` rows are throttled to 1/s/session
// AND sit outside db.js's protected retention reserve, so a freeze minute whose slow rows were
// all lost left its worst keystroke's stage vector nowhere to be found.
// `typing-interaction-slow` stays unprotected on purpose (60 rows/min would evict other protected
// evidence from the shared 150-row reserve) -- the rollup is the carrier that survives.
function paintInteraction(traces, { sessionId, inputSeq, clientId = 'c1', agentType = 'codex', stages }) {
  const id = traces.begin({
    sessionId, inputSeq, clientId, agentType, at: stages['browser-keydown'],
  });
  for (const [stage, at] of Object.entries(stages)) {
    if (stage === 'browser-keydown') continue;
    traces.note({ interactionId: id, stage, at });
  }
  return id;
}

test('the rollup carries the minute\'s worst painted keystroke stage vector, null when every ktp <= 300ms', () => {
  const rollups = [];
  const traces = createTypingInteractionTraceStore({
    now: () => 0, ttlMs: 60_000, onRollup: (r) => rollups.push(r),
  });

  // Minute 1: three painted interactions, one group, ktp 200 / 900 / 4,000 ms.
  paintInteraction(traces, {
    sessionId: 's1', inputSeq: 1, stages: { 'browser-keydown': 0, 'pty-written': 50, painted: 200 },
  });
  paintInteraction(traces, {
    sessionId: 's1', inputSeq: 2, stages: { 'browser-keydown': 0, 'pty-written': 300, painted: 900 },
  });
  paintInteraction(traces, {
    sessionId: 's1',
    inputSeq: 3,
    stages: {
      'browser-keydown': 0,
      'pty-written': 3100,
      'pty-output': 3200,
      'mirror-revision': 3400,
      'frame-sent': 3600,
      painted: 4000,
    },
  });

  assert.equal(traces.flushRollups(5000), 1);
  assert.equal(rollups.length, 1);
  const rollup = rollups[0];
  assert.equal(rollup.count, 3);
  assert.equal(rollup.paintedCount, 3);
  assert.equal(rollup.maxMs, 4000, 'unchanged field: the pre-existing maxMs still sees the worst ktp');
  assert.ok(rollup.worst, 'the minute has a keystroke slower than 300 ms -> worst is populated');
  assert.equal(rollup.worst.ktpMs, 4000, 'worst is the slowest painted keystroke, not the last one');
  assert.equal(rollup.worst.lastStage, 'painted');
  assert.equal(rollup.worst.sessionId, 's1');
  assert.equal(rollup.worst.provider, 'codex');
  for (const key of ['ptyWrittenMs', 'ptyOutputMs', 'mirrorRevisionMs', 'frameSentMs', 'paintedMs']) {
    assert.ok(Object.hasOwn(rollup.worst, key), `worst must carry the ${key} stage field`);
  }
  assert.equal(rollup.worst.ptyWrittenMs, 3100, 'stage ms deltas are measured from browser-keydown');
  assert.equal(rollup.worst.ptyOutputMs, 3200);
  assert.equal(rollup.worst.mirrorRevisionMs, 3400);
  assert.equal(rollup.worst.frameSentMs, 3600);
  assert.equal(rollup.worst.paintedMs, 4000);
  assert.equal(rollup.worstUnpainted, null, 'nothing expired unpainted in this minute');

  // Minute 2 (fresh window, same group): every ktp <= 300 ms -> worst is null, not the previous
  // minute's vector. 300 exactly must NOT qualify (the threshold is > 300).
  for (const [i, ktp] of [100, 200, 300].entries()) {
    paintInteraction(traces, {
      sessionId: 's1', inputSeq: 10 + i, stages: { 'browser-keydown': 60_000, painted: 60_000 + ktp },
    });
  }
  assert.equal(traces.flushRollups(61_000), 1);
  assert.equal(rollups.length, 2);
  assert.equal(rollups[1].count, 3, 'minute 1 rows were painted, so they never land in pendingExpired');
  assert.equal(rollups[1].worst, null, 'a minute whose worst keystroke is <= 300 ms carries no worst vector');
  assert.equal(rollups[1].worstUnpainted, null);
});

test('worstUnpainted carries the OLDEST never-painted interaction\'s stage vector and age', () => {
  const rollups = [];
  const traces = createTypingInteractionTraceStore({
    now: () => 0, ttlMs: 10_000, onRollup: (r) => rollups.push(r),
  });

  // X: keydown 0, stalls after `applied` -> 70 s old at the flush, so it is the worst unpainted.
  const x = traces.begin({ sessionId: 's1', inputSeq: 1, clientId: 'c1', agentType: 'codex', at: 0 });
  traces.note({ interactionId: x, stage: 'pty-written', at: 500 });
  traces.note({ interactionId: x, stage: 'applied', at: 1000 });
  // Y: keydown 5 s, stalls after `frame-sent` -> only 65 s old at the flush.
  const y = traces.begin({ sessionId: 's1', inputSeq: 2, clientId: 'c1', agentType: 'codex', at: 5000 });
  traces.note({ interactionId: y, stage: 'frame-sent', at: 5100 });

  assert.equal(traces.flushRollups(70_000), 1);
  assert.equal(rollups.length, 1);
  const rollup = rollups[0];
  assert.equal(rollup.unpainted, 2);
  assert.equal(rollup.unpaintedMaxMs, 70_000, 'unchanged field: the pre-existing max age still sees the oldest');
  assert.ok(rollup.worstUnpainted, 'an interaction expired unpainted -> worstUnpainted is populated');
  assert.equal(rollup.worstUnpainted.ageMs, 70_000, 'the OLDER of 70 s / 65 s wins, not the later one');
  assert.equal(rollup.worstUnpainted.lastStage, 'applied', 'the stage the oldest interaction last reached');
  assert.equal(rollup.worstUnpainted.ktpMs, 70_000);
  assert.equal(rollup.worstUnpainted.ptyWrittenMs, 500);
  assert.equal(rollup.worst, null, 'no interaction in this group ever painted');
});

test('worst and worstUnpainted carry echoBytesMs/echoCellMs when stamped, null otherwise', () => {
  const rollups = [];
  const traces = createTypingInteractionTraceStore({
    now: () => 0, ttlMs: 10_000, onRollup: (r) => rollups.push(r),
  });

  // s1: the slowest painted keystroke of the minute carries both shadow echo legs.
  paintInteraction(traces, {
    sessionId: 's1',
    inputSeq: 1,
    stages: {
      'browser-keydown': 0,
      'pty-written': 100,
      'echo-bytes': 140,
      'echo-cell': 180,
      painted: 900,
    },
  });
  // s2: a keystroke that never painted, with only the byte matcher hit.
  const stalled = traces.begin({ sessionId: 's2', inputSeq: 1, clientId: 'c1', agentType: 'claude', at: 0 });
  traces.note({ interactionId: stalled, stage: 'pty-written', at: 60 });
  traces.note({ interactionId: stalled, stage: 'echo-bytes', at: 90 });

  assert.equal(traces.flushRollups(20_000), 2);
  const s1 = rollups.find((r) => r.sessionId === 's1');
  const s2 = rollups.find((r) => r.sessionId === 's2');

  assert.equal(s1.worst.echoBytesMs, 140, 'stage ms deltas are measured from browser-keydown');
  assert.equal(s1.worst.echoCellMs, 180);
  assert.equal(s2.worst, null, 'nothing painted in the s2 group');
  assert.equal(s2.worstUnpainted.echoBytesMs, 90);
  assert.equal(s2.worstUnpainted.echoCellMs, null, 'a matcher that never hit leaves its leg null');
  assert.equal(s2.worstUnpainted.lastStage, 'pty-written');
  assert.equal(s2.worstUnpainted.lastOptionalStage, 'echo-bytes');
  // Nothing in this window is read as truth by anything else: the pre-existing legs are intact.
  assert.equal(s1.worst.ptyWrittenMs, 100);
  assert.equal(s1.worst.paintedMs, 900);
});

test('the rollup counts the 1/s slow-row throttle and both counts reset after each flush', () => {
  const rollups = [];
  const slow = [];
  const traces = createTypingInteractionTraceStore({
    now: () => 0,
    ttlMs: 60_000,
    onRollup: (r) => rollups.push(r),
    onSlow: (row) => slow.push(row),
  });

  // 10 slow painted keystrokes inside one second for one session: 1 row emitted, 9 dropped.
  for (let i = 0; i < 10; i++) {
    const id = traces.begin({ sessionId: 's1', inputSeq: i, clientId: 'c1', agentType: 'codex', at: 0 });
    traces.note({ interactionId: id, stage: 'painted', at: 400 + i });
  }
  assert.equal(slow.length, 1, 'the 1/s throttle behaviour is unchanged: exactly one row got out');

  assert.equal(traces.flushRollups(500), 1);
  assert.equal(rollups.length, 1);
  assert.equal(rollups[0].slowEmitted, 1);
  assert.equal(rollups[0].slowThrottled, 9, 'the 9 silently dropped rows are now counted');
  assert.equal(rollups[0].worst.ktpMs, 409);
  assert.equal(rollups[0].count, 10);

  // A window with nothing new emits no rollup for the group and clears the four maps.
  assert.equal(traces.flushRollups(600), 0);
  assert.equal(rollups.length, 1, 'no new interactions -> no rollup, so nothing re-reports the counts');

  // A later minute starts from 0 rather than inheriting the previous minute's counts.
  const later = traces.begin({ sessionId: 's1', inputSeq: 50, clientId: 'c1', agentType: 'codex', at: 60_000 });
  traces.note({ interactionId: later, stage: 'painted', at: 61_000 });
  assert.equal(traces.flushRollups(61_000), 1);
  assert.equal(rollups.length, 2);
  assert.equal(rollups[1].slowEmitted, 1, 'counts reset: one emit in this minute, not two');
  assert.equal(rollups[1].slowThrottled, 0);
});

test('the pending bucket caps at 5,000 samples per group (drops oldest)', () => {
  const rollups = [];
  const traces = createTypingInteractionTraceStore({ now: () => 0, onRollup: (r) => rollups.push(r) });
  for (let i = 0; i < 5010; i++) {
    const id = traces.begin({ sessionId: 's1', inputSeq: i, clientId: 'c1', agentType: 'codex', at: 0 });
    traces.note({ interactionId: id, stage: 'painted', at: i === 0 ? 999999 : 1 });
  }
  traces.flushRollups(1_000_000);
  assert.equal(rollups.length, 1);
  assert.equal(rollups[0].count, 5000, 'bucket cap holds at 5,000 samples');
  assert.equal(rollups[0].maxMs, 1, 'the oldest sample (the one with maxMs 999999) must have been dropped');
});

// the protected minute rollup is the one carrier that survives the 1/s slow-row throttle, so the
// in-flight frame window in force and the round trip of every
// keystroke the minute actually HELD behind an in-flight frame ride here -- split into the two
// measured legs plus the relay remainder (host - main).
test('the rollup carries windowFrames plus the three held round-trip p95 fields', () => {
  const rollups = [];
  const traces = createTypingInteractionTraceStore({
    now: () => 0, ttlMs: 60_000, onRollup: r => rollups.push(r),
  });

  // A: held behind seq 7 -- host 480 / main 300 -> relay 180.
  const a = traces.begin({ sessionId: 's1', inputSeq: 1, clientId: 'c1', agentType: 'codex', at: 0 });
  traces.note({ interactionId: a, stage: 'emit-refused', at: 100, gate: 'in-flight-delta', inFlightSeq: 7 });
  traces.note({ interactionId: a, stage: 'inflight-acked', at: 120, inFlightSeq: 7, hostRttMs: 480, mainRttMs: 300, windowFrames: 1 });
  traces.note({ interactionId: a, stage: 'painted', at: 400 });

  // B: held behind seq 8 -- host 900, main UNKNOWN (-1): the host leg still counts, the main and
  // relay legs must not be polluted by the sentinel.
  const b = traces.begin({ sessionId: 's1', inputSeq: 2, clientId: 'c1', agentType: 'codex', at: 0 });
  traces.note({ interactionId: b, stage: 'emit-refused', at: 150, gate: 'in-flight-delta', inFlightSeq: 8 });
  traces.note({ interactionId: b, stage: 'inflight-acked', at: 160, inFlightSeq: 8, hostRttMs: 900, mainRttMs: -1, windowFrames: 1 });
  traces.note({ interactionId: b, stage: 'painted', at: 500 });

  // C: never refused -- contributes no held sample at all.
  const c = traces.begin({ sessionId: 's1', inputSeq: 3, clientId: 'c1', agentType: 'codex', at: 0 });
  traces.note({ interactionId: c, stage: 'painted', at: 100 });

  assert.equal(traces.flushRollups(5000), 1);
  const rollup = rollups[0];
  assert.equal(rollup.count, 3);
  assert.equal(rollup.windowFrames, 1, 'the gate is one frame in flight today; 1 when nothing was seen');
  assert.equal(rollup.heldHostRttP95Ms, 900, 'nearest-rank p95 over both held host legs');
  assert.equal(rollup.heldMainRttP95Ms, 300, 'the -1 sentinel is not a sample');
  assert.equal(rollup.heldRelayP95Ms, 180);

  // A minute with nothing held reports 0 for all three (not -1) and the default window.
  const later = traces.begin({ sessionId: 's2', inputSeq: 1, clientId: 'c1', agentType: 'codex', at: 60_000 });
  traces.note({ interactionId: later, stage: 'painted', at: 60_100 });
  assert.equal(traces.flushRollups(61_000), 1);
  assert.equal(rollups[1].windowFrames, 1);
  assert.equal(rollups[1].heldHostRttP95Ms, 0);
  assert.equal(rollups[1].heldMainRttP95Ms, 0);
  assert.equal(rollups[1].heldRelayP95Ms, 0);
});

test('the rollup reports the WINDOW size the minute actually saw, last non-zero value winning', () => {
  const rollups = [];
  const traces = createTypingInteractionTraceStore({
    now: () => 0, ttlMs: 60_000, onRollup: r => rollups.push(r),
  });
  const id = traces.begin({ sessionId: 's1', inputSeq: 1, clientId: 'c1', agentType: 'codex', at: 0 });
  // The gate is a window; a 0-window report (never seen) must not erase a real 8.
  traces.note({ interactionId: id, stage: 'inflight-acked', at: 10, inFlightSeq: 1, hostRttMs: 10, mainRttMs: 5, windowFrames: 8 });
  traces.note({ interactionId: id, stage: 'inflight-acked', at: 20, inFlightSeq: 2, hostRttMs: 10, mainRttMs: 5, windowFrames: 0 });
  traces.note({ interactionId: id, stage: 'painted', at: 100 });
  assert.equal(traces.flushRollups(200), 1);
  assert.equal(rollups[0].windowFrames, 8);
});

// The rollup
// gains the three stage offsets the slow row already carried per keystroke -- server-received
// (inbound: admission + server queueing), socket-received (return: wire back + browser socket
// hold) and applied (return: browser apply) -- as p95 offsets from keydown, in the same units and
// computed by the same rule as the existing ptyWrittenP95Ms/frameSentP95Ms legs. No client or hub
// code is added: only stamps that already reach the server count.
test('the rollup carries serverReceivedP95Ms/socketReceivedP95Ms/appliedP95Ms as p95 keydown offsets', () => {
  const rollups = [];
  const traces = createTypingInteractionTraceStore({
    now: () => 0, ttlMs: 60_000, onRollup: r => rollups.push(r),
  });

  // 20 painted keystrokes in one (session, provider) group. Nineteen carry the three new stamps
  // with an offset that grows with the index, so a nearest-rank p95 (the 19th of 19 sorted
  // samples) is distinguishable from both 0 and the max; the twentieth carries none of them, so
  // it must be left OUT of the percentile rather than counted as a 0 ms leg.
  for (let i = 1; i <= 20; i++) {
    const stages = i < 20
      ? {
        'browser-keydown': 0,
        'server-received': i,
        'socket-received': 100 + i,
        applied: 110 + i,
        painted: 1000,
      }
      : { 'browser-keydown': 0, painted: 1000 };
    paintInteraction(traces, { sessionId: 's1', inputSeq: i, stages });
  }

  assert.equal(traces.flushRollups(2000), 1);
  assert.equal(rollups.length, 1);
  const rollup = rollups[0];
  assert.equal(rollup.count, 20);
  assert.equal(rollup.paintedCount, 20);
  // nearest rank p95 of [1..19] / [101..119] / [111..129]: the 19th smallest, i.e. never 0
  // (which the unstamped twentieth would have produced) and never the max (20 / 120 / 130).
  assert.equal(rollup.serverReceivedP95Ms, 19, 'inbound sub-leg: keydown -> owning server received');
  assert.equal(rollup.socketReceivedP95Ms, 119, 'return sub-leg: keydown -> browser socket receipt');
  assert.equal(rollup.appliedP95Ms, 129, 'return sub-leg: keydown -> browser apply');
  // The pre-existing legs are computed by the same rule and are untouched by the additions.
  for (const field of ['ptyWrittenP95Ms', 'frameSentP95Ms', 'ackP95Ms', 'workerReceivedP95Ms', 'mirrorWrittenP95Ms', 'emitOfferedP95Ms']) {
    assert.equal(rollup[field], 0, `${field} keeps its 0-for-no-evidence convention`);
  }

  // A later minute whose only keystroke never carried the three stamps: the fields are OMITTED,
  // not 0 -- 0 ms would read as an instant leg where there is simply no evidence.
  paintInteraction(traces, {
    sessionId: 's1', inputSeq: 100, stages: { 'browser-keydown': 60_000, 'pty-written': 60_050, painted: 60_200 },
  });

  assert.equal(traces.flushRollups(61_000), 1);
  assert.equal(rollups.length, 2);
  const later = rollups[1];
  assert.equal(later.count, 1);
  for (const field of ['serverReceivedP95Ms', 'socketReceivedP95Ms', 'appliedP95Ms']) {
    assert.equal(Object.hasOwn(later, field), false, `${field} must be omitted (undefined), never 0, with no such stamp`);
  }
  // The pre-existing legs keep their unchanged 0-with-no-evidence shape in the same minute.
  assert.equal(later.ptyWrittenP95Ms, 50);
  assert.equal(later.appliedP95Ms, undefined, 'reading an omitted field yields undefined, not 0');
});

// ---------------------------------------------------------------------------------------------
// The RELAYED typing rollup contract — the mirror-image of the local rows above.
//
// A session the hub only RELAYS as a mirror wrote nothing on the hub, so its owner-visible
// key-to-paint distribution was unmeasured. Three pieces cover it, all pinned here:
//   * lib/relay-link-rtt.js — the probe pong RTT histogram per (machine, minute) and the minute's
//     link-down ms;
//   * lib/relay-box-meta.js — the BOX's load on the state-sync frame meta, at most once per second
//     per session;
//   * lib/relay-typing-rollup.js — the hub-side row joining them, reached through the relay's
//     REAL pre-dispatch seam in the last two tests below.
// A RELAYED row carries `relayed: true` and every new field; a LOCAL row (produced by
// lib/typing-interaction-trace.js, never noted into this module) carries none of them.
// ---------------------------------------------------------------------------------------------

const MACHINE = 'ctm-example-0000-3456';

/** A tiny clock + diagnostic sink, the shape the relay passes as `d`. */
function relaySink() {
  const rows = [];
  const deps = {
    now: () => deps._t,
    _t: 1_000_000,
    recordDiagnostic: (sessionId, event, details) => rows.push({ sessionId, event, details }),
  };
  return { rows, deps, advance: (ms) => { deps._t += ms; } };
}

const NEW_FIELDS = [
  'relayed', 'machine',
  'linkRttP50Ms', 'linkRttP95Ms', 'linkDownMs',
  'boxLoad1', 'boxCpuSome10', 'boxMainLoopBlockedMs',
];

test.beforeEach(() => {
  relayLinkRtt._resetForTests();
  relayTypingRollup._resetForTests();
  relayBoxMeta._resetForTests();
  link._resetForTests();
  FakeBoxSocket.reset();
});
test.after(() => {
  relayLinkRtt._resetForTests();
  relayTypingRollup._resetForTests();
  relayBoxMeta._resetForTests();
  link.configure(null);
  link._resetForTests();
});

// The per-(machine, minute) link RTT histogram and down time.
test('relay-link-rtt: p50/p95 per minute and linkDownMs only between an observed close and reopen', () => {
  let t = 0;
  const deps = { now: () => t };
  const minute = 0;
  relayLinkRtt.noteLinkOpen(MACHINE, deps); // up
  for (const ms of [10, 20, 30, 40, 100]) relayLinkRtt.noteProbeRtt(MACHINE, ms, deps);
  let stats = relayLinkRtt.linkStatsFor(MACHINE, minute, deps);
  assert.equal(stats.rttSamples, 5);
  assert.equal(stats.rttP50Ms, 30);
  assert.equal(stats.rttP95Ms, 100);
  assert.equal(stats.linkDownMs, 0);
  // Link closes at 20s into the minute and reopens at 45s -> 25s down inside the minute.
  t = 20_000;
  relayLinkRtt.noteLinkClosed(MACHINE, deps);
  t = 45_000;
  relayLinkRtt.noteLinkOpen(MACHINE, deps);
  stats = relayLinkRtt.linkStatsFor(MACHINE, minute, deps);
  assert.equal(stats.linkDownMs, 25_000);
  // A machine this module never saw open reports zeros, never a fabricated minute of downtime.
  assert.deepEqual(relayLinkRtt.linkStatsFor('never-seen', minute, deps), { rttP50Ms: 0, rttP95Ms: 0, linkDownMs: 0, rttSamples: 0 });
});

// A relayed row carries relayed:true and every new field.
test('relayed row: carries relayed:true and every field, with the joined ktp + box meta', () => {
  const { rows, deps, advance } = relaySink();
  relayLinkRtt.noteLinkOpen(MACHINE, deps);
  relayLinkRtt.noteProbeRtt(MACHINE, 12, deps);
  relayLinkRtt.noteProbeRtt(MACHINE, 40, deps);
  relayLinkRtt.noteProbeRtt(MACHINE, 20, deps);
  relayTypingRollup.noteRelayedFrameMeta(deps, MACHINE, 'sess-1', {
    boxMeta: { load1: 22.5, cpuSome10: null, mainLoopBlockedMs: 310, ptyWrittenP95Ms: 9, emitOfferedP95Ms: 14, frameSentP95Ms: 15 },
  });
  // Two owner-visible keys, one painted.
  relayTypingRollup.noteRelayedInput(deps, { machine: MACHINE, sessionId: 'sess-1', interactionId: 'i1', keydownAt: deps._t, hasViewer: true, agentType: 'claude' });
  relayTypingRollup.noteRelayedAck(deps, { machine: MACHINE, sessionId: 'sess-1', interactionIds: ['i1'], at: deps._t + 30 });
  relayTypingRollup.noteRelayedInput(deps, { machine: MACHINE, sessionId: 'sess-1', interactionId: 'i2', keydownAt: deps._t + 5, hasViewer: true });

  advance(60_000);
  assert.equal(relayTypingRollup.flushRelayTypingRollups(), 1, 'one row for the closed minute');

  assert.equal(rows.length, 1);
  const { sessionId, event, details: row } = rows[0];
  assert.equal(sessionId, 'sess-1');
  assert.equal(event, 'typing-latency-rollup');
  for (const field of NEW_FIELDS) assert.ok(field in row, `row carries ${field}`);
  assert.equal(row.relayed, true);
  assert.equal(row.machine, MACHINE);
  assert.equal(row.count, 2);
  assert.equal(row.paintedCount, 1);
  assert.equal(row.p50Ms, 30);
  assert.equal(row.p95Ms, 30);
  assert.equal(row.linkRttP50Ms, 20, 'p50 of {12,20,40}');
  assert.equal(row.linkRttP95Ms, 40, 'p95 of {12,20,40}');
  assert.equal(row.linkDownMs, 0, 'the link stayed open');
  assert.equal(row.boxLoad1, 22.5);
  assert.equal(row.boxCpuSome10, null, 'PSI unavailable -> null, never a fabricated 0');
  assert.equal(row.boxMainLoopBlockedMs, 310);
  assert.equal(row.ptyWrittenP95Ms, 9);
  assert.equal(row.emitOfferedP95Ms, 14);
  assert.equal(row.frameSentP95Ms, 15);
});

// The join is by interactionId, and the id the page
// echoes back (public/js/terminal/runtime-16.js:217, `frame-receipt`) is the one the BOX put on the
// frame — which is the BROWSER's own id. public/js/core/01-util.js `_newTypingInteractionId()` mints a
// UUIDv4, and the box's `_randomTypingInteractionId` (server/parts/32-resume-lifecycle.js:246) keeps a
// v4 candidate verbatim, minting a fresh `crypto.randomUUID()` only for a candidate that is NOT a v4
// UUID. A live two-instance run sent 39 UUIDv4 ids and the box's frames carried all 39 back,
// so the join must hold for that shape — and an id the hub never keyed must contribute NO sample: a
// fabricated latency would be worse than a missing one.
test('relayed ktp join: a box-echoed UUIDv4 key joins its keydown; an unkeyed id adds no sample', () => {
  const { rows, deps } = relaySink();
  const browserId = crypto.randomUUID();
  // Two owner-visible keys, both with real browser-minted ids, one apart in keydown time.
  relayTypingRollup.noteRelayedInput(deps, { machine: MACHINE, sessionId: 'sess-join', interactionId: browserId, keydownAt: deps._t, hasViewer: true });
  relayTypingRollup.noteRelayedInput(deps, { machine: MACHINE, sessionId: 'sess-join', interactionId: crypto.randomUUID(), keydownAt: deps._t + 1, hasViewer: true });
  // The page echoes the FRAME's own ids: the browser's id, plus one the box re-minted (a client that
  // did not send a v4 UUID), which no hub keydown carries.
  relayTypingRollup.noteRelayedAck(deps, { machine: MACHINE, sessionId: 'sess-join', interactionIds: [browserId, crypto.randomUUID()], at: deps._t + 480 });
  deps._t += 60_000;
  assert.equal(relayTypingRollup.flushRelayTypingRollups(), 1);
  const row = rows[0].details;
  assert.equal(row.count, 2, 'both owner-visible keys are counted');
  assert.equal(row.paintedCount, 1, 'only the echoed key completed a paint');
  assert.equal(row.ktpSamples, 1);
  assert.equal(row.p50Ms, 480, 'the sample is the joined keydown -> frame-receipt span');
  assert.equal(row.maxMs, 480, 'the un-keyed id contributed no sample');
  // The local row's invariant, restored: a key the join never completed is unpainted, never a 0 that
  // would read as "every key painted".
  assert.equal(row.unpainted, 1);
  assert.equal(row.count, row.paintedCount + row.unpainted);
});

// The rule that produced the zero-knock join, pinned where it lives (a source pin, not a second
// implementation): the box preserves a v4 UUID candidate and re-mints anything else, lower-cased.
test('box id rule: a UUIDv4 browser id is preserved verbatim, anything else is re-minted', () => {
  const source = fs.readFileSync(path.join(__dirname, '..', 'server/parts/32-resume-lifecycle.js'), 'utf8');
  const start = source.indexOf('function _randomTypingInteractionId');
  const fn = source.slice(start, source.indexOf('function _sampleCodexTypingInteraction', start));
  assert.ok(start > 0 && fn.length > 0, 'the id rule is still a named function in that file');
  assert.match(fn, /\^\[0-9a-f\]\{8\}-\[0-9a-f\]\{4\}-4/, 'a v4 UUID candidate is recognized');
  assert.match(fn, /value\.toLowerCase\(\)/, 'a preserved candidate is normalized to lower case');
  assert.match(fn, /crypto\.randomUUID\(\)/, 'anything else is re-minted');
});

// The other half of the contract — a LOCAL row has none of the new fields.
test('local row: a session this module never notes carries none of the new fields', () => {
  const { rows } = relaySink();
  const rollups = [];
  const traces = createTypingInteractionTraceStore({
    now: () => 0, ttlMs: 1000, onRollup: (r) => rollups.push(r),
  });
  const id = traces.begin({ sessionId: 's1', inputSeq: 1, clientId: 'c1', agentType: 'codex', at: 0 });
  traces.note({ interactionId: id, stage: 'painted', at: 20 });
  assert.equal(traces.flushRollups(2000), 1);
  assert.equal(rollups.length, 1);
  for (const field of NEW_FIELDS) assert.equal(Object.hasOwn(rollups[0], field), false, `a local row has no ${field}`);
  // And the relayed module wrote nothing at all for that session.
  assert.deepEqual(rows, []);
});

// Hidden-session programmatic input produces no relayed row.
test('a hidden input (no hub viewer) writes no relayed row', () => {
  const { rows, deps, advance } = relaySink();
  relayTypingRollup.noteRelayedInput(deps, { machine: MACHINE, sessionId: 'hidden', interactionId: 'h1', keydownAt: deps._t, hasViewer: false });
  advance(60_000);
  assert.equal(relayTypingRollup.flushRelayTypingRollups(), 0);
  assert.deepEqual(rows, []);
});

test('an input with no browser keydown stamp (browserKeydownMs 0) writes no relayed row', () => {
  const { rows, deps, advance } = relaySink();
  relayTypingRollup.noteRelayedInput(deps, { machine: MACHINE, sessionId: 'prog', interactionId: 'p1', keydownAt: 0, hasViewer: true });
  relayTypingRollup.noteRelayedInput(deps, { machine: MACHINE, sessionId: 'prog', interactionId: 'p2', keydownAt: NaN, hasViewer: true });
  advance(60_000);
  assert.equal(relayTypingRollup.flushRelayTypingRollups(), 0);
  assert.deepEqual(rows, []);
});

// The box meta's 1 Hz cap and its fields (lib/relay-box-meta.js).
test('relay-box-meta: boxMeta rides at most one frame per second per session, with the expected fields', () => {
  let t = 10_000;
  const windows = [];
  const deps = {
    now: () => t,
    loadavg: () => [9.5, 4, 3],
    eventLoopIncidents: { summarize: (w) => { windows.push(w); return { blockedMs: 210 }; } },
    cpuSome10: () => null,
  };
  assert.deepEqual(relayBoxMeta.spread('sess-box', deps), {
    boxMeta: { load1: 9.5, cpuSome10: null, mainLoopBlockedMs: 210 },
  });
  assert.equal(windows.length, 1);
  assert.equal(windows[0].endedAt - windows[0].startedAt, relayBoxMeta.MAIN_LOOP_WINDOW_MS, 'the main-loop window is the 60 s the local rollup reports');
  assert.equal(windows[0].endedAt, t);
  // Two frames inside the same second carry nothing at all (this is what bounds the byte cost).
  t += 200;
  assert.deepEqual(relayBoxMeta.spread('sess-box', deps), {});
  t += 799;
  assert.deepEqual(relayBoxMeta.spread('sess-box', deps), {});
  assert.equal(windows.length, 1, 'the readers are not even called between the 1 s marks');
  // Past the second the next frame carries it again.
  t += 1;
  assert.ok(relayBoxMeta.spread('sess-box', deps).boxMeta, 'a new second carries the box meta again');
  // The cap is PER SESSION: another session is not muted by this one's emission.
  assert.ok(relayBoxMeta.spread('other-sess', deps).boxMeta);
});

test('relay-box-meta: an absent reader omits its own field, never the frame; nothing measurable -> no field', () => {
  const t = 5_000;
  // No incident store -> mainLoopBlockedMs falls back to 0 (the local row's convention) while the
  // load still rides. An unmeasurable cpuSome10 stays null.
  assert.deepEqual(relayBoxMeta.spread('s', { now: () => t, loadavg: () => [3.25, 1, 1] }), {
    boxMeta: { load1: 3.25, cpuSome10: null, mainLoopBlockedMs: 0 },
  });
  relayBoxMeta._resetForTests();
  // Nothing measurable at all -> no field on the wire, not an empty object.
  assert.deepEqual(relayBoxMeta.spread('s', { now: () => t, loadavg: () => [NaN, 0, 0], cpuSome10: () => null }), {});
  assert.deepEqual(relayBoxMeta.spread('', {}), {}, 'no session id -> no field');
  // The loadPerCore fallback reconstructs load1 only when the platform loadavg says nothing.
  relayBoxMeta._resetForTests();
  assert.deepEqual(
    relayBoxMeta.spread('s', { now: () => t, loadavg: () => null, loadPressure: { getStatus: () => ({ inputs: { loadPerCore: 2 } }) } }).boxMeta.load1,
    Math.round(2 * Math.max(1, require('node:os').cpus().length) * 100) / 100,
  );
});

// The routing itself — the wire types and the seam are pinned through the REAL
// pre-dispatch hook, so a rename of `input`/`frame-receipt` (or a moved seam) fails here instead of
// silently zeroing the join.
const SEAM_SESSION = 'mirror-seam-1';
const SEAM_HIDDEN = 'mirror-seam-hidden';
const SEAM_MIRROR = Object.freeze({ machineInstanceId: BOX, machineName: 'Box Instance', machineId: BOX });
// The id shape the page actually sends (a v4 UUID, public/js/core/01-util.js) — the box preserves it
// verbatim and the page echoes it back, so the seam test uses the real shape, not a placeholder.
const SEAM_KEY_ID = '11111111-1111-4111-8111-111111111111';

test('seam: interceptRelay routes input -> noteRelayedInput and frame-receipt -> noteRelayedAck', () => {
  let t = 10_000;
  const rows = [];
  const h = makeDeps({
    now: () => t,
    recordDiagnostic: (sessionId, event, details) => rows.push({ sessionId, event, details }),
    mirrorFor: (id) => (id === SEAM_SESSION ? SEAM_MIRROR : null),
  });
  link.configure(h.deps);
  try {
    const a = fakeCtx('seam');
    assert.equal(link.interceptRelay(a.ctx, { type: 'attach', id: SEAM_SESSION }), true, 'the mirror attach dials a viewer link');
    FakeBoxSocket.last().hello();
    // A keystroke through the REAL seam: the browser's keydown stamps ride the `input` frame.
    assert.equal(link.interceptRelay(a.ctx, {
      type: 'input', id: SEAM_SESSION, data: 'a', inputChannel: 'terminal',
      interactionId: SEAM_KEY_ID, interactionStartedAt: t, agentType: 'claude',
    }), true);
    t += 25;
    // The paint comes back as `frame-receipt` (the box-stamped interaction ids echoed by the page),
    // NOT `ack` — an `ack` is delivery credit keyed by seq and carries no interaction ids, so it
    // must not complete a paint.
    assert.equal(link.interceptRelay(a.ctx, { type: 'frame-receipt', id: SEAM_SESSION, interactionIds: [SEAM_KEY_ID] }), true);
    assert.equal(link.interceptRelay(a.ctx, { type: 'ack', id: SEAM_SESSION, seq: 1 }), true);
    t += 60_000;
    assert.equal(relayTypingRollup.flushRelayTypingRollups(), 1, 'the seam produced exactly one closed-minute row');
    assert.equal(rows.length, 1);
    const { sessionId, event, details } = rows[0];
    assert.equal(sessionId, SEAM_SESSION);
    assert.equal(event, 'typing-latency-rollup');
    assert.equal(details.relayed, true);
    assert.equal(details.machine, BOX);
    assert.equal(details.count, 1, 'one owner-visible key through the seam');
    assert.equal(details.paintedCount, 1, 'frame-receipt completed the paint');
    assert.equal(details.p50Ms, 25, 'keydown -> frame-receipt is the key-to-paint leg');
  } finally {
    link.configure(null);
  }
});

test('seam: an input for a mirror session no hub browser views writes no relayed row', () => {
  let t = 20_000;
  const rows = [];
  const h = makeDeps({
    now: () => t,
    recordDiagnostic: (sessionId, event, details) => rows.push({ sessionId, event, details }),
    mirrorFor: (id) => (id === SEAM_HIDDEN ? SEAM_MIRROR : null),
  });
  link.configure(h.deps);
  try {
    const a = fakeCtx('seam-hidden');
    // No attach: this socket never views the session, so the input is programmatic/hidden.
    assert.equal(link.interceptRelay(a.ctx, {
      type: 'input', id: SEAM_HIDDEN, data: 'x', interactionId: 'kh-1', interactionStartedAt: t,
    }), true, 'the frame is still relayed to the box');
    t += 60_000;
    assert.equal(relayTypingRollup.flushRelayTypingRollups(), 0);
    assert.deepEqual(rows, [], 'no owner-visible key -> no relayed row');
  } finally {
    link.configure(null);
  }
});

