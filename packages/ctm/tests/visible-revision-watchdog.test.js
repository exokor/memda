'use strict';
const assert = require('node:assert');
const test = require('node:test');
const { createVisibleRevisionWatchdog } = require('../lib/visible-revision-watchdog');
const { createFrameEmitter } = require('../lib/state-sync/frame-emitter');
const { planFrameFanout } = require('../lib/state-sync/frame-fanout');
const { applyFrame } = require('../public/js/state-sync-client');

test('reports the first missing visible boundary and targets one client', () => {
  const reports = []; const recoveries = []; let now = 100;
  const w = createVisibleRevisionWatchdog({ now: () => now, deadlineMs: 50, report: x => reports.push(x), recover: x => recoveries.push(x) });
  for (const stage of ['server-received', 'pty-written', 'mirror-revision', 'frame-sent']) {
    w.note({ interactionId: 'i', sessionId: 's', clientId: 'c:2', agentType: 'codex', stage, at: 100 });
  }
  now = 151;
  assert.strictEqual(w.sweep()[0].missingBoundary, 'socket-received');
  assert.deepStrictEqual(recoveries[0].scope, 'client');
  assert.strictEqual(w.sweep().length, 0, 'one incident is not repeatedly recovered');
});

test('watchdog recovery and detach are exact to one socket generation', () => {
  let now = 100;
  const watchdog = createVisibleRevisionWatchdog({ now: () => now, deadlineMs: 10 });
  watchdog.note({
    interactionId: 'old', sessionId: 's1', clientId: 'client', socketGeneration: 1,
    agentType: 'codex', stage: 'mirror-revision', at: 100,
  });
  watchdog.note({
    interactionId: 'current', sessionId: 's1', clientId: 'client', socketGeneration: 2,
    agentType: 'codex', stage: 'mirror-revision', at: 100,
  });
  watchdog.detachClient('client', 1);
  now = 120;
  const incidents = watchdog.sweep();
  assert.deepStrictEqual(incidents.map(row => [row.interactionId, row.socketGeneration]), [['current', 2]]);
});

test('paint completion disarms the interaction', () => {
  let now = 0; const w = createVisibleRevisionWatchdog({ now: () => now, deadlineMs: 10 });
  w.note({ interactionId: 'i', stage: 'mirror-revision', at: 1 });
  w.note({ interactionId: 'i', stage: 'painted', at: 2 });
  now = 100;
  assert.deepStrictEqual(w.sweep(), []);
});

test('raw input and PTY progress do not arm a visible-revision watchdog', () => {
  let now = 100;
  const w = createVisibleRevisionWatchdog({ now: () => now, deadlineMs: 10 });
  w.note({ interactionId: 'i', stage: 'server-received', at: 100 });
  w.note({ interactionId: 'i', stage: 'pty-written', at: 101 });
  now = 1000;
  assert.deepStrictEqual(w.sweep(), []);
  assert.deepStrictEqual(w.snapshot(), { pending: 0 });
});

test('paint-only delay reports without changing the protocol baseline', () => {
  const recoveries = [];
  let now = 100;
  const w = createVisibleRevisionWatchdog({ now: () => now, deadlineMs: 10, recover: row => recoveries.push(row) });
  for (const stage of ['mirror-revision', 'frame-sent', 'socket-received', 'apply-started', 'applied']) {
    w.note({ interactionId: 'i', sessionId: 's', clientId: 'c', stage, at: 100 });
  }
  now = 111;
  assert.strictEqual(w.sweep()[0].missingBoundary, 'painted');
  assert.strictEqual(recoveries.length, 1);
  assert.deepStrictEqual(w.snapshot(), { pending: 0 }, 'report-only paint rows do not leak');
});

test('a delayed but healthy socket receipt reports late without suppressing the next diff', () => {
  let now = 0;
  let gridIndex = 0;
  const grids = ['A', 'B', 'C'].map((row, index) => ({
    cols: 10,
    rows: 1,
    rowAnsi: [row],
    cursor: { row: 1, col: index + 1, visible: true },
  }));
  const emitted = [];
  const emitter = createFrameEmitter({
    send: (_sessionId, frame) => emitted.push(frame),
    extractGrid: () => grids[gridIndex],
    now: () => now,
    frameOpts: { minIntervalMs: 0, maxIntervalMs: 0 },
  });
  const client = { clientId: 'viewer', socketGeneration: 1, readyState: 1 };
  const session = {};
  const term = { write: (_data, done) => done() };
  const apply = (frame) => applyFrame(session, term, frame, {
    sendAck: (seq) => {
      emitter.onAck('session', seq, { clientId: client.clientId, socketGeneration: client.socketGeneration });
      return true;
    },
  });
  const fanout = (frame) => planFrameFanout([client], {
    isSubscribed: () => true,
    sessionId: 'session',
    frameKind: frame.baseSeq === 0 ? 'keyframe' : 'diff',
    targetClientId: frame.targetClientId,
    targetSocketGeneration: frame.targetSocketGeneration,
  });

  // A frame is minted only from a per-viewer delivery -- attach the client before
  // the first mirror update; a real client's subscribe always sends `client-attached` first.
  // The attach itself ships the initial keyframe (grid 0 is non-blank), so that IS the first
  // frame this test applies -- no separate onMirrorUpdated call is needed for it.
  emitter.noteClientAttached('session', client.clientId, { socketGeneration: client.socketGeneration });
  assert.equal(apply(emitted.shift()), 'apply');

  gridIndex = 1;
  now = 20;
  emitter.onMirrorUpdated('session', {});
  const delayedDiff = emitted.shift();
  const reports = [];
  const watchdog = createVisibleRevisionWatchdog({
    now: () => now,
    report: (incident) => reports.push(incident),
  });
  for (const stage of ['mirror-revision', 'frame-sent']) {
    watchdog.note({
      interactionId: 'typing', sessionId: 'session', clientId: 'viewer', socketGeneration: 1, stage, at: now,
    });
  }

  now = 121;
  const [incident] = watchdog.sweep();
  assert.equal(incident.missingBoundary, 'socket-received');
  assert.deepEqual(reports, [incident], 'the late receipt remains observable');
  assert.equal(apply(delayedDiff), 'apply');
  assert.equal(session._stateSyncBaseline?.seq, 2);

  gridIndex = 2;
  now = 140;
  emitter.onMirrorUpdated('session', {});
  const nextDiff = emitted.shift();
  assert.equal(nextDiff.baseSeq, 2);
  // A delivery-path reset: planFrameFanout no longer reports an invalid-baseline
  // skip reason at all (the module never reads client._invalidBaseline any more) -- targeting
  // is now the only eligibility input, so the only thing left to assert is full delivery.
  assert.equal(fanout(nextDiff).deliverTo.length, 1);
  assert.equal(apply(nextDiff), 'apply');
  assert.equal(session._stateSyncBaseline?.seq, 3);
});

test('bounds and expires interactions that never make further progress', () => {
  let now = 100;
  const w = createVisibleRevisionWatchdog({ now: () => now, limit: 2, ttlMs: 100 });
  for (const id of ['one', 'two', 'three']) w.note({ interactionId: id, stage: 'mirror-revision', at: now++ });
  assert.deepStrictEqual(w.snapshot(), { pending: 2 });
  now = 250;
  assert.deepStrictEqual(w.snapshot(), { pending: 0 });
});

test('a late frame-sent boundary is report-only: it requests no replacement keyframe and releases the row', () => {
  let now = 100;
  const incidents = [];
  const w = createVisibleRevisionWatchdog({ now: () => now, report: x => incidents.push(x) });
  w.note({ interactionId: 'i', sessionId: 's', clientId: 'c', stage: 'mirror-revision', at: 100 });
  now = 900; // a loaded host: keydown -> frame-sent can lag by hundreds of milliseconds
  const [incident] = w.sweep();
  assert.strictEqual(incident.missingBoundary, 'frame-sent');
  assert.strictEqual('recoveryAction' in incident, false, 'no recovery is ever planned');
  assert.deepStrictEqual(w.snapshot(), { pending: 0 });
  assert.deepStrictEqual(incidents, [incident], 'the late boundary stays observable');
});
