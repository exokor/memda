'use strict';

// The box's
// `typing-latency-rollup` reported heldHostRttP95Ms / heldMainRttP95Ms / heldRelayP95Ms as 0 on
// every row because the frame emitter names a window-full refusal with `oldestSeq/oldestKind/
// oldestAgeMs` while the typing trace's `emit-refused` record reads `inFlightSeq/inFlightKind/
// inFlightAgeMs` and matches `refused.inFlightSeq === retiredSeq` to set `row.heldBehind`.
//
// This drives the REAL frame emitter until it refuses a frame with `window-full`, takes the
// emitter's own payload, maps it through the SAME helper the headless adapter's onRefused uses
// (lib/typing-refusal-fields.js) into the REAL trace store, rolls up, and pins both directions:
// mapped fields yield a held round trip, the emitter's raw (unmapped) fields yield heldBehind
// null / held*P95Ms 0 -- i.e. the test fails if the adapter ever drops the mapping.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createFrameEmitter, STATE_SYNC_WINDOW_FRAMES } = require('../lib/state-sync/frame-emitter');
const { refusalStageFields } = require('../lib/typing-refusal-fields');
const { createTypingInteractionTraceStore } = require('../lib/typing-interaction-trace');

const grid = (...rows) => ({ cols: 10, rows: rows.length, rowAnsi: rows, cursor: { row: 1, col: 1, visible: true } });
const C1 = { clientId: 'c1', socketGeneration: 1 };
const BLANK_GRID = grid('');
// Both round-trip legs are supplied by the server ledger / emitter ack (onAcked) in production;
// the test only needs a host leg larger than the main leg so the relay remainder is non-zero.
const HOST_RTT_MS = 480;
const MAIN_RTT_MS = 300;

// Mirror tests/state-sync-frame-emitter.01.test.js's harness: one default client attaches against
// a synthetic blank pre-grid (no seq, no in-flight slot), then the scripted grids drive real
// emits until the in-flight window is full and the next frame is refused.
function refuseWindowFull() {
  const grids = Array.from({ length: STATE_SYNC_WINDOW_FRAMES + 2 }, (_, i) => grid('row-' + i));
  const refusals = [];
  let t = 1000;
  let gi = -1;
  const em = createFrameEmitter({
    send: () => {},
    extractGrid: () => (gi < 0 ? BLANK_GRID : grids[Math.min(gi, grids.length - 1)]),
    now: () => t,
    frameOpts: { minIntervalMs: 16, maxIntervalMs: 50 },
    onRefused: (id, gate, info) => refusals.push({ id, gate, info }),
  });
  em.noteClientAttached('s', C1.clientId, { socketGeneration: C1.socketGeneration });
  for (let i = 0; i < STATE_SYNC_WINDOW_FRAMES; i++) {
    gi = i; t += 20;
    assert.equal(em.onMirrorUpdated('s', {}), true, `frame ${i + 1} fills the window`);
  }
  gi = STATE_SYNC_WINDOW_FRAMES; t += 20;
  assert.equal(em.onMirrorUpdated('s', {}), false, 'the next frame is held behind the full window');
  const refusal = refusals.at(-1);
  assert.equal(refusal.gate, 'window-full');
  assert.ok(refusal.info.oldestSeq > 0, 'the refusal names the oldest unacked frame');
  return refusal;
}

test('a window-full refusal mapped by the adapter yields heldHostRttP95Ms/heldRelayP95Ms > 0', () => {
  const refusal = refuseWindowFull();

  // The adapter's onRefused line calls exactly this helper on exactly these arguments.
  const mapped = refusalStageFields(refusal.gate, refusal.info);
  assert.equal(mapped.gate, 'window-full');
  assert.equal(mapped.inFlightSeq, refusal.info.oldestSeq, 'the emitter\'s oldestSeq reaches the trace as inFlightSeq');
  assert.equal(mapped.inFlightKind, refusal.info.oldestKind);
  assert.equal(mapped.inFlightAgeMs, refusal.info.oldestAgeMs);

  const rollups = [];
  const traces = createTypingInteractionTraceStore({
    now: () => 0, ttlMs: 60_000, onRollup: (r) => rollups.push(r),
  });
  const id = traces.begin({ sessionId: 's1', inputSeq: 1, clientId: 'c1', agentType: 'codex', at: 0 });
  traces.note({ interactionId: id, stage: 'emit-refused', at: 100, ...mapped });
  // The ack that retires the very seq the refusal named: this is what sets row.heldBehind.
  traces.note({
    interactionId: id, stage: 'inflight-acked', at: 120,
    inFlightSeq: refusal.info.oldestSeq, hostRttMs: HOST_RTT_MS, mainRttMs: MAIN_RTT_MS, windowFrames: 1,
  });
  traces.note({ interactionId: id, stage: 'painted', at: 400 });

  assert.equal(traces.flushRollups(5000), 1);
  const rollup = rollups[0];
  assert.equal(rollup.heldHostRttP95Ms, HOST_RTT_MS, 'the host leg survives the refusal -> ack match');
  assert.equal(rollup.heldMainRttP95Ms, MAIN_RTT_MS);
  assert.equal(rollup.heldRelayP95Ms, HOST_RTT_MS - MAIN_RTT_MS, 'the relay remainder (host - main)');
  assert.ok(rollup.heldHostRttP95Ms > 0, 'the regression was this reading 0');
  assert.ok(rollup.heldRelayP95Ms > 0);

  // The evidence also rides the interaction row itself, not just the rollup.
  const row = traces.snapshot().interactions.find((r) => r.interactionId === id);
  assert.equal(row.heldBehind.seq, refusal.info.oldestSeq);
  assert.equal(row.heldBehind.hostRttMs, HOST_RTT_MS);
});

test('the emitter\'s RAW fields (the legacy wiring) leave heldBehind null and heldRelayP95Ms 0', () => {
  const refusal = refuseWindowFull();

  const rollups = [];
  const traces = createTypingInteractionTraceStore({
    now: () => 0, ttlMs: 60_000, onRollup: (r) => rollups.push(r),
  });
  const id = traces.begin({ sessionId: 's1', inputSeq: 1, clientId: 'c1', agentType: 'codex', at: 0 });
  // The unmapped adapter line: `{ gate, ...fields }` -- oldestSeq never becomes inFlightSeq.
  traces.note({ interactionId: id, stage: 'emit-refused', at: 100, gate: refusal.gate, ...refusal.info });
  traces.note({
    interactionId: id, stage: 'inflight-acked', at: 120,
    inFlightSeq: refusal.info.oldestSeq, hostRttMs: HOST_RTT_MS, mainRttMs: MAIN_RTT_MS, windowFrames: 1,
  });
  traces.note({ interactionId: id, stage: 'painted', at: 400 });

  assert.equal(traces.flushRollups(5000), 1);
  const rollup = rollups[0];
  assert.equal(rollup.heldHostRttP95Ms, 0, 'unmapped: the refusal never matches its ack');
  assert.equal(rollup.heldMainRttP95Ms, 0);
  assert.equal(rollup.heldRelayP95Ms, 0);

  const row = traces.snapshot().interactions.find((r) => r.interactionId === id);
  assert.equal(row.stages['emit-refused'].inFlightSeq, 0, 'the trace stored 0, not the emitter\'s oldestSeq');
  assert.equal(row.heldBehind, null, 'heldBehind stays unset');
});

test('the adapter onRefused line actually routes the emitter fields through the shared mapping', () => {
  const source = require('./helpers/source-slice').readLogicalSource(require('node:path').resolve(path.join(__dirname, '..', 'lib', 'headless-term-service.js')));
  assert.match(source, /refusalStageFields\(gate, fields\)/, 'headless-term-service.js must map via lib/typing-refusal-fields.js');
});
