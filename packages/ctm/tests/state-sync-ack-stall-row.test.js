'use strict';

// The box's ack-stall row already computes four report-only counters on the
// emitter (`ignoredAcks`, `lastIgnoredAckSeq`, `supersededReleases`, `lastSupersededSeq`), but the
// worker's `state-sync-ack-stall` postMessage and main's persist dropped them, so "no ack arrived"
// and "acks arrived and were ignored" were indistinguishable from one telemetry row.
//
// All three legs are driven against PRODUCTION source, never a re-typed copy:
//   1. the real `createFrameEmitter` produces the stall row from real traffic (one ignored ack +
//      one bootstrap-gate superseded release + one frame left in flight);
//   2. the worker's `S.postMessage({...})` call is EXTRACTED from
//      lib/headless-term-service/init/01.js and EXECUTED in a vm against that row;
//   3. main's `if (msg.type === 'state-sync-ack-stall')` branch is EXTRACTED from
//      server/init/09.js and EXECUTED against the worker's own message.
// Both files are split `init/` files, so the extraction is anchor-based, never line-number-based.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const vm = require('node:vm');

const { createFrameEmitter } = require('../lib/state-sync/frame-emitter');
const { readLogicalSource } = require('./helpers/source-slice');

const WORKER_INIT = path.resolve(__dirname, '..', 'lib', 'headless-term-service', 'init', '01.js');
const SERVER_INIT = path.resolve(__dirname, '..', 'server', 'init', '09.js');

const SESSION = 'sess-ack-stall-row';
const CLIENT = { clientId: 'client-ack', socketGeneration: 2 };
const STALL_MS = 3000; // the production ceiling; listStalledSessions warns at 3x it
const BLANK_GRID = { cols: 20, rows: 2, rowAnsi: ['', ''], cursor: { row: 1, col: 1, visible: true } };
const gridAt = (i) => ({ cols: 20, rows: 2, rowAnsi: ['head', `row-${i}`], cursor: { row: 2, col: 1, visible: true } });

/** Real emitter, injected clock: one ignored ack, one superseded release, then a stalled frame. */
function stallRowFromEmitter() {
  const sent = [];
  const series = Array.from({ length: 8 }, (_, i) => gridAt(i));
  let t = 1000;
  let gi = -1;
  const em = createFrameEmitter({
    send: (id, msg) => sent.push(msg),
    extractGrid: () => (gi < 0 ? BLANK_GRID : series[gi]),
    now: () => t,
    frameOpts: { minIntervalMs: 16, maxIntervalMs: 25 },
  });
  const step = (i) => { gi = i; t += 20; return em.onMirrorUpdated(SESSION, {}); };
  em.noteClientAttached(SESSION, CLIENT.clientId, { socketGeneration: CLIENT.socketGeneration });
  assert.equal(step(0), true, 'seq 1');
  assert.equal(step(1), true, 'seq 2');
  assert.equal(step(2), true, 'seq 3');
  // An ack naming a seq that was never minted: counted as an ignored ack, never retires the window.
  assert.equal(em.onAck(SESSION, 999, CLIENT), false, 'a never-minted seq is an ignored ack');
  // A bootstrap-gate release of what the client refused, which empties the window.
  assert.equal(em.onSupersededByBootstrap(SESSION, { ...CLIENT, seq: 3 }), true, 'seq 3 is released');
  assert.equal(step(3), true, 'a fresh frame is left in flight');
  t += STALL_MS * 3 + 1;
  const rows = em.listStalledSessions(t, { stallMs: STALL_MS });
  const row = rows.find((candidate) => candidate.clientId === CLIENT.clientId);
  assert.ok(row, 'the stalled delivery has a row');
  return row;
}

/** EXECUTE the worker's real postMessage call against `stall`. */
function runWorkerPost(stall) {
  const source = readLogicalSource(WORKER_INIT);
  const anchor = source.indexOf("type: 'state-sync-ack-stall'");
  assert.ok(anchor > 0, 'the worker must still post a state-sync-ack-stall row');
  const callStart = source.lastIndexOf('S.postMessage(', anchor);
  const callEnd = source.indexOf('});', callStart) + 3;
  const call = source.slice(callStart, callEnd);
  assert.ok(call.startsWith('S.postMessage({') && call.endsWith('});'),
    `the postMessage call must extract cleanly, got ${JSON.stringify(call.slice(0, 40))}`);
  const posts = [];
  // The message is minted inside the vm realm; re-home it so a strict deepEqual compares values.
  const run = vm.runInNewContext(`(function (stall, mirrorRows, mirrorCols, S) { ${call} })`);
  run(stall, 42, 120, { postMessage: (message) => posts.push({ ...message }) });
  assert.equal(posts.length, 1, 'exactly one worker message');
  return posts[0];
}

/** EXECUTE main's real `state-sync-ack-stall` branch against the worker's message. */
function runMainPersist(msg) {
  const source = readLogicalSource(SERVER_INIT);
  const start = source.indexOf("if (msg.type === 'state-sync-ack-stall') {");
  assert.ok(start > 0, 'main must still handle the worker ack-stall row');
  const end = source.indexOf('\n  }\n', start);
  assert.ok(end > start, 'the branch must close at its own indentation');
  const block = source.slice(start, end + 4);
  const run = vm.runInNewContext(`(function (msg, wsOutbound) { ${block} return null; })`);
  const recorded = [];
  run(msg, {
    recordSessionDiagnostic: (id, event, details) => recorded.push({ id, event, details: { ...details } }),
  });
  assert.equal(recorded.length, 1, 'main persists exactly one diagnostic row');
  return recorded[0];
}

test('one ignored ack and one superseded release reach the persisted row through worker + main', () => {
  const row = stallRowFromEmitter();
  assert.equal(row.ignoredAcks, 1, 'the emitter counted the never-minted ack');
  assert.equal(row.lastIgnoredAckSeq, 999, 'and remembers which seq it named');
  assert.equal(row.supersededReleases, 1, 'the bootstrap-gate release is counted');
  assert.equal(row.lastSupersededSeq, 3, 'and remembers the released seq');

  const posted = runWorkerPost(row);
  assert.equal(posted.type, 'state-sync-ack-stall');
  assert.equal(posted.sessionId, SESSION);
  assert.equal(posted.ignoredAcks, 1, 'the worker carries the ignored-ack count');
  assert.equal(posted.lastIgnoredAckSeq, 999);
  assert.equal(posted.supersededReleases, 1, 'and the superseded-release count');
  assert.equal(posted.lastSupersededSeq, 3);

  const persisted = runMainPersist(posted);
  assert.equal(persisted.id, SESSION);
  assert.equal(persisted.event, 'state-sync-ack-stall');
  assert.equal(persisted.details.ignoredAcks, 1, 'the durable row distinguishes acks that arrived and were ignored');
  assert.equal(persisted.details.lastIgnoredAckSeq, 999);
  assert.equal(persisted.details.supersededReleases, 1);
  assert.equal(persisted.details.lastSupersededSeq, 3);
});

test('a row without the counters carries 0 through both halves, never undefined/NaN', () => {
  // A row from an older emitter names none of the four fields.
  const posted = runWorkerPost({
    sessionId: 'sess-a',
    clientId: 'client-1',
    socketGeneration: 1,
    inFlightSeq: 4,
    inFlightKind: 'delta',
    ackedSeq: 0,
    lastAckAgeMs: 5,
    lastAckClientId: '',
    sweepResends: 0,
  });
  for (const field of ['ignoredAcks', 'lastIgnoredAckSeq', 'supersededReleases', 'lastSupersededSeq']) {
    assert.equal(posted[field], 0, `the worker defaults ${field} to 0`);
  }

  const persisted = runMainPersist(posted);
  for (const field of ['ignoredAcks', 'lastIgnoredAckSeq', 'supersededReleases', 'lastSupersededSeq']) {
    assert.equal(persisted.details[field], 0, `the durable row defaults ${field} to 0`);
  }
  // A null counter is the same shape as a missing one.
  const persistedNull = runMainPersist({ type: 'state-sync-ack-stall', sessionId: 'sess-a', ignoredAcks: null });
  assert.equal(persistedNull.details.ignoredAcks, 0);
});
