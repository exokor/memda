'use strict';

// A state-sync delivery that STOPS receiving frames must
// record why, once per transition, and a client-detached post must name the source that caused the
// departure. Nothing is recorded on the healthy path.
//
// Three legs, all against production source (never a re-typed copy):
//   1. the REAL `createFrameEmitter` latches the silent reason and answers `listSilentDeliveries`,
//      and its bounded `absent` ring answers `drainAbsentDeliveries`;
//   2. the worker's 1 s sweep callback is EXTRACTED from lib/headless-term-service/init/01.js and
//      EXECUTED against a stub emitter, so the "once per transition" dedup is the real wiring;
//   3. main's `if (msg.type === 'state-sync-delivery-silent')` branch is EXTRACTED from
//      server/init/09.js and EXECUTED against the worker's own message.
// It is a source scan over the caller list.

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');
const vm = require('node:vm');

const { createFrameEmitter } = require('../lib/state-sync/frame-emitter');
const { createFirstOccurrenceTracker } = require('../lib/state-sync/drop-throttle');
const { createDropThrottle } = require('../lib/state-sync/drop-throttle');
const { readLogicalSource } = require('./helpers/source-slice');
const functions1 = require('../lib/headless-term-service/parts/01-functions');

const WORKER_INIT = path.resolve(__dirname, '..', 'lib', 'headless-term-service', 'init', '01.js');
const SERVER_INIT = path.resolve(__dirname, '..', 'server', 'init', '09.js');
const OUTBOUND_PART = path.resolve(__dirname, '..', 'server', 'parts', '01-ws-outbound.js');

const SESSION = 'sess-delivery-silent';
const VIEWING = { clientId: 'client-viewing', socketGeneration: 1 };
// The only source names a detach caller may pass ('view-lost' included).
const DETACH_SOURCES = new Set([
  'frame-fanout-miss', 'socket-close', 'detach-msg', 'geometry-departure',
  'bootstrap-reset', 'retire', 'capacity', 'view-lost',
]);
const BLANK_GRID = { cols: 20, rows: 2, rowAnsi: ['', ''], cursor: { row: 1, col: 1, visible: true } };
const gridAt = (i) => ({ cols: 20, rows: 2, rowAnsi: ['head', `row-${i}`], cursor: { row: 2, col: 1, visible: true } });

/** The production viewing dep, verbatim in shape from lib/headless-term-service/init/01.js. */
function productionViewingDep(viewers) {
  return (id, clientId, socketGeneration) =>
    !!viewers.get(id)?.has(functions1._stateSyncViewerKey(clientId, socketGeneration));
}

function harness({ viewers = new Map(), grids } = {}) {
  const sent = [];
  const series = grids || Array.from({ length: 4 }, (_, i) => gridAt(i));
  let t = 1000;
  let gi = -1;
  const em = createFrameEmitter({
    send: (id, msg) => sent.push(msg),
    extractGrid: () => (gi < 0 ? BLANK_GRID : series[Math.min(gi, series.length - 1)]),
    now: () => t,
    frameOpts: { minIntervalMs: 16, maxIntervalMs: 25 },
    isDeliveryViewing: productionViewingDep(viewers),
  });
  return {
    em, sent, viewers,
    setGrid: (i) => { gi = i; },
    advance: (ms) => { t += ms; },
    now: () => t,
  };
}

// --- The silent transition ---------------------------------------------------------------

test('a delivery whose session leaves the worker viewer set latches not-viewing and reports it after 1 s', () => {
  const viewers = new Map();
  viewers.set(SESSION, new Set([functions1._stateSyncViewerKey(VIEWING.clientId, VIEWING.socketGeneration)]));
  const h = harness({ viewers });
  h.em.noteClientAttached(SESSION, VIEWING.clientId, { socketGeneration: VIEWING.socketGeneration });

  h.setGrid(0);
  assert.equal(h.em.onMirrorUpdated(SESSION, {}), true, 'the viewing delivery gets its frame');
  assert.deepEqual(h.em.listSilentDeliveries(h.now(), { minSilentMs: 1000 }), [], 'a served delivery is not silent');

  // The page switches away: the session leaves the worker viewer set.
  h.viewers.set(SESSION, new Set());
  h.setGrid(1);
  h.advance(20);
  assert.equal(h.em.onMirrorUpdated(SESSION, {}), false, 'no frame is minted for a non-viewing delivery');
  assert.deepEqual(
    h.em.listSilentDeliveries(h.now(), { minSilentMs: 1000 }),
    [],
    'a skip younger than minSilentMs is not reported yet',
  );

  h.advance(1001);
  const rows = h.em.listSilentDeliveries(h.now(), { minSilentMs: 1000 });
  assert.equal(rows.length, 1, 'exactly one silent row for the delivery');
  assert.equal(rows[0].sessionId, SESSION);
  assert.equal(rows[0].clientId, VIEWING.clientId);
  assert.equal(rows[0].socketGeneration, VIEWING.socketGeneration);
  assert.equal(rows[0].reason, 'not-viewing');
  assert.ok(rows[0].silentMs >= 1001, `silentMs grows with the silence, got ${rows[0].silentMs}`);
  assert.equal(rows[0].viewing, false, 'the row carries the emitter viewer predicate, not a guess');
  assert.ok(rows[0].lastSentSeq > 0, 'the row names the last seq that actually left');
  assert.ok(rows[0].lastSentAgeMs >= 1001, 'and how long ago it was sent');
});

test('1,000 healthy emits over one delivery record nothing', () => {
  const viewers = new Map();
  viewers.set(SESSION, new Set([functions1._stateSyncViewerKey(VIEWING.clientId, VIEWING.socketGeneration)]));
  const h = harness({ viewers });
  h.em.noteClientAttached(SESSION, VIEWING.clientId, { socketGeneration: VIEWING.socketGeneration });

  for (let i = 0; i < 1000; i += 1) {
    h.setGrid(i);
    h.advance(20);
    h.em.onMirrorUpdated(SESSION, { liveOutputSeq: i + 1 });
    h.em.onAck(SESSION, h.sent[h.sent.length - 1].seq, VIEWING);
  }

  assert.deepEqual(h.em.listSilentDeliveries(h.now(), { minSilentMs: 1 }), [], 'no silent row on the healthy path');
  assert.deepEqual(h.em.drainAbsentDeliveries(), [], 'and nothing in the absent ring');
});

test('an emit clears the latch -- the next silence is a new transition', () => {
  const viewers = new Map();
  viewers.set(SESSION, new Set([functions1._stateSyncViewerKey(VIEWING.clientId, VIEWING.socketGeneration)]));
  const h = harness({ viewers });
  h.em.noteClientAttached(SESSION, VIEWING.clientId, { socketGeneration: VIEWING.socketGeneration });
  h.setGrid(0);
  h.em.onMirrorUpdated(SESSION, {});
  h.em.onAck(SESSION, h.sent[h.sent.length - 1].seq, VIEWING);

  h.viewers.set(SESSION, new Set());
  h.advance(20);
  h.em.onMirrorUpdated(SESSION, {});
  h.advance(2000);
  assert.equal(h.em.listSilentDeliveries(h.now(), { minSilentMs: 1000 }).length, 1);

  // The view comes back: onKeyframeReq is always served, so the latch clears.
  h.viewers.set(SESSION, new Set([functions1._stateSyncViewerKey(VIEWING.clientId, VIEWING.socketGeneration)]));
  assert.equal(h.em.onKeyframeReq(SESSION, VIEWING), true, 'the keyframe-req path is still served');
  assert.deepEqual(h.em.listSilentDeliveries(h.now(), { minSilentMs: 1000 }), [], 'the latch is cleared by the emit');
});

// --- The absent ring -------------------------------------------------------------------

test('noteClientDetached yields one absent row carrying the source', () => {
  const h = harness();
  h.em.noteClientAttached(SESSION, VIEWING.clientId, { socketGeneration: VIEWING.socketGeneration });

  assert.equal(
    h.em.noteClientDetached(SESSION, VIEWING.clientId, { socketGeneration: VIEWING.socketGeneration, source: 'socket-close' }),
    true,
  );

  const drained = h.em.drainAbsentDeliveries();
  assert.equal(drained.length, 1, 'exactly one absent row');
  assert.equal(drained[0].sessionId, SESSION);
  assert.equal(drained[0].clientId, VIEWING.clientId);
  assert.equal(drained[0].socketGeneration, VIEWING.socketGeneration);
  assert.equal(drained[0].reason, 'absent');
  assert.equal(drained[0].source, 'socket-close');
  assert.deepEqual(h.em.drainAbsentDeliveries(), [], 'the ring is drained, not read twice');
});

test('an attach that sweeps an older socket generation records that generation as absent', () => {
  const h = harness();
  h.em.noteClientAttached(SESSION, VIEWING.clientId, { socketGeneration: 1 });
  h.em.drainAbsentDeliveries();

  h.em.noteClientAttached(SESSION, VIEWING.clientId, { socketGeneration: 2 });

  const drained = h.em.drainAbsentDeliveries();
  assert.equal(drained.length, 1);
  assert.equal(drained[0].socketGeneration, 1, 'the swept generation is the one reported absent');
  assert.equal(drained[0].reason, 'absent');
});

test('the absent ring is bounded at 64 entries', () => {
  const h = harness();
  for (let i = 0; i < 200; i += 1) {
    h.em.noteClientDetached(SESSION, `client-${i}`, { socketGeneration: 1, source: 'detach-msg' });
  }
  const drained = h.em.drainAbsentDeliveries();
  assert.equal(drained.length, 64, 'the ring keeps the newest 64 departures');
  assert.equal(drained[drained.length - 1].clientId, 'client-199');
});

// --- The worker sweep posts once per transition ------------------------------------------

/**
 * EXECUTE the worker's real 1 s sweep callback body against a stub emitter. `S` is mutated in
 * place (never copied) so the first-occurrence tracker the callback installs on it survives
 * across ticks -- that persistence IS the "one row per transition" property under test.
 *
 * Pass `emitter` to run the real `createFrameEmitter` instead of the stub (the
 * second-freeze test needs the real latch and its silentSince).
 */
function runWorkerSweep({ rows, absent = [], S, t = 5000, emitter = null }) {
  const source = readLogicalSource(WORKER_INIT);
  const start = source.indexOf('const _stalledList = setInterval(() => {');
  assert.ok(start > 0, 'the worker must still own the 1 s sweep interval');
  const end = source.indexOf('}, STATE_SYNC_STALL_LIST_MS);', start);
  assert.ok(end > start, 'the interval must close on its own constant');
  const body = source.slice(source.indexOf('{', start) + 1, end);
  const run = vm.runInNewContext(
    `(function (S, functions1, functions2, Date, console, STATE_SYNC_STALL_WARN_THROTTLE_MS, STATE_SYNC_SILENT_MIN_MS) { ${body} })`,
  );
  S._stateSyncEmitter = emitter || {
    listStalledSessions: () => [],
    listSilentDeliveries: () => rows,
    drainAbsentDeliveries: () => absent.splice(0, absent.length),
  };
  S.postMessage = (message) => S.posts.push({ ...message });
  S.createFirstOccurrenceTracker = createFirstOccurrenceTracker;
  S._stalledSessionWarnings = { reconcile: () => 0 };
  S.STATE_SYNC_INFLIGHT_STALL_MS = 3000;
  S.STATE_SYNC_SCROLLBACK_ROWS = 80;
  S._stateSyncViewers = S._stateSyncViewers || new Map();
  run(
    S,
    functions1,
    { extractGrid: () => null, _mirrorVisibility: () => 'visible' },
    { now: () => t },
    { warn: () => {} },
    60000,
    1000,
  );
}

function silentRow(overrides = {}) {
  return {
    sessionId: SESSION, clientId: VIEWING.clientId, socketGeneration: VIEWING.socketGeneration,
    reason: 'not-viewing', silentSince: 4000, silentMs: 1200, lastSentSeq: 7, lastSentAgeMs: 1200,
    viewing: false, latestEchoedThroughSeq: 3,
    ...overrides,
  };
}

test('the sweep posts one state-sync-delivery-silent per (session, clientId, gen, reason, silentSince) episode', () => {
  // The worker mirror holds THIS delivery's viewer key, so workerViewerHas is true for it.
  const S = {
    posts: [],
    _silentDeliveryFirstSeen: null,
    _stateSyncViewers: new Map([[SESSION, new Set([
      functions1._stateSyncViewerKey(VIEWING.clientId, VIEWING.socketGeneration),
    ])]]),
  };
  const rows = [silentRow()];
  runWorkerSweep({ rows, S, t: 5000 });
  runWorkerSweep({ rows, S, t: 6000 });
  runWorkerSweep({ rows, S, t: 7000 });
  assert.equal(S.posts.length, 1, 'a delivery that stays silent is reported once, not once per tick');

  const post = S.posts[0];
  assert.equal(post.type, 'state-sync-delivery-silent');
  assert.equal(post.sessionId, SESSION);
  assert.equal(post.clientId, VIEWING.clientId);
  assert.equal(post.socketGeneration, VIEWING.socketGeneration);
  assert.equal(post.reason, 'not-viewing');
  assert.equal(post.silentSince, 4000, 'the episode identity rides along');
  assert.equal(post.silentMs, 1200);
  assert.equal(post.lastSentSeq, 7);
  assert.equal(post.viewing, false);
  assert.equal(post.latestEchoedThroughSeq, 3);
  assert.equal(post.workerViewerHas, true, 'the worker mirror holds THIS delivery\'s key');
  assert.equal(post.source, '');
});

test('workerViewerHas answers for the delivery, not the session', () => {
  const S = {
    posts: [],
    _silentDeliveryFirstSeen: null,
    _stateSyncViewers: new Map([[SESSION, new Set([
      functions1._stateSyncViewerKey('viewing-client', 1),
    ])]]),
  };
  runWorkerSweep({ rows: [silentRow({ clientId: 'viewing-client', socketGeneration: 1 })], S, t: 5000 });
  assert.equal(S.posts.length, 1);
  assert.equal(S.posts[0].workerViewerHas, true, 'this delivery holds a viewer key');

  const other = { ...S, posts: [], _silentDeliveryFirstSeen: null };
  runWorkerSweep({ rows: [silentRow({ clientId: 'silent-client', socketGeneration: 1 })], S: other, t: 6000 });
  assert.equal(other.posts.length, 1);
  assert.equal(other.posts[0].workerViewerHas, false, 'the silent client is not in the worker viewer set');
});

test('a second silent episode on the same delivery records a second row', () => {
  const key = functions1._stateSyncViewerKey(VIEWING.clientId, VIEWING.socketGeneration);
  const viewers = new Map([[SESSION, new Set([key])]]);
  const h = harness({ viewers });
  const S = { posts: [], _silentDeliveryFirstSeen: null, _stateSyncViewers: viewers };
  h.em.noteClientAttached(SESSION, VIEWING.clientId, { socketGeneration: VIEWING.socketGeneration });
  h.setGrid(0);
  h.em.onMirrorUpdated(SESSION, {});
  h.em.onAck(SESSION, h.sent[h.sent.length - 1].seq, VIEWING);

  // Episode 1: the page switches away; 1 s of silence is reported once.
  viewers.set(SESSION, new Set());
  h.advance(20);
  h.em.onMirrorUpdated(SESSION, {});
  h.advance(2000);
  runWorkerSweep({ S, t: h.now(), emitter: h.em });
  assert.equal(S.posts.length, 1, 'episode 1 is reported');

  // Recovery: the view returns and the keyframe-req path serves it (emit clears the latch).
  viewers.set(SESSION, new Set([key]));
  assert.equal(h.em.onKeyframeReq(SESSION, VIEWING), true);

  // Episode 2: silent again -- a NEW silentSince, so it is a new transition.
  viewers.set(SESSION, new Set());
  h.advance(20);
  h.em.onMirrorUpdated(SESSION, {});
  h.advance(2000);
  runWorkerSweep({ S, t: h.now(), emitter: h.em });

  assert.equal(S.posts.length, 2, 'a second freeze on the same hub link must record its own row');
  assert.notEqual(S.posts[0].silentSince, S.posts[1].silentSince, 'the episode identity is the latch timestamp');
  assert.ok(S.posts[1].silentSince > S.posts[0].silentSince, 'the second episode latched later');
});

test('the sweep reports the healthy path with nothing at all', () => {
  const S = { posts: [], _silentDeliveryFirstSeen: null };
  runWorkerSweep({ rows: [], S });
  runWorkerSweep({ rows: [], S });
  assert.equal(S.posts.length, 0, 'no silent delivery, no post');
});

test('a drained absent row is posted with its source', () => {
  const S = { posts: [], _silentDeliveryFirstSeen: null };
  const absent = [{
    sessionId: SESSION, clientId: VIEWING.clientId, socketGeneration: VIEWING.socketGeneration,
    reason: 'absent', source: 'geometry-departure', at: 4000,
  }];
  runWorkerSweep({ rows: [], absent, S, t: 5500 });

  assert.equal(S.posts.length, 1);
  assert.equal(S.posts[0].type, 'state-sync-delivery-silent');
  assert.equal(S.posts[0].reason, 'absent');
  assert.equal(S.posts[0].source, 'geometry-departure');
  assert.equal(S.posts[0].silentSince, 4000);
  assert.equal(S.posts[0].silentMs, 1500);
  assert.equal(S.posts[0].viewing, false, 'the delivery is already gone -- nothing claims it is viewing');
  assert.equal(S.posts[0].workerViewerHas, false, 'the swept generation is not in the worker viewer set');
});

// --- server side: the row reaches session_diagnostics ------------------------------------------

test('main persists the worker row through the same recordSessionDiagnostic path as an ack-stall', () => {
  const source = readLogicalSource(SERVER_INIT);
  // The branch is folded onto the ack-stall dispatch line (`} else if (…) { … }`),
  // so slice the single line from its own `if (` onward -- the extraction still runs the REAL text.
  const start = source.indexOf("if (msg.type === 'state-sync-delivery-silent') {");
  assert.ok(start > 0, 'main must handle the worker silent-delivery row');
  const end = source.indexOf('\n', start);
  assert.ok(end > start, 'the branch closes on this line');
  const block = source.slice(start, end);
  const { recordDeliverySilentRow } = require('../lib/state-sync/delivery-silence');
  // A newline before `return null;` keeps the branch line's trailing `//` comment from swallowing it.
  const run = vm.runInNewContext(`(function (msg, wsOutbound, recordDeliverySilentRow) { ${block}\n return null; })`);
  const recorded = [];
  run({
    type: 'state-sync-delivery-silent',
    sessionId: SESSION,
    clientId: VIEWING.clientId,
    socketGeneration: VIEWING.socketGeneration,
    reason: 'not-viewing',
    source: '',
    silentSince: 4000,
    silentMs: 1200,
    lastSentSeq: 7,
    lastSentAgeMs: 1200,
    viewing: false,
    workerViewerHas: true,
    latestEchoedThroughSeq: 3,
  }, {
    recordSessionDiagnostic: (id, event, details) => recorded.push({ id, event, details: { ...details } }),
  }, recordDeliverySilentRow);

  assert.equal(recorded.length, 1, 'exactly one diagnostic row');
  assert.equal(recorded[0].id, SESSION);
  assert.equal(recorded[0].event, 'state-sync-delivery-silent');
  assert.equal(recorded[0].details.reason, 'not-viewing');
  assert.equal(recorded[0].details.clientId, VIEWING.clientId);
  assert.equal(recorded[0].details.socketGeneration, VIEWING.socketGeneration);
  assert.equal(recorded[0].details.silentSince, 4000);
  assert.equal(recorded[0].details.silentMs, 1200);
  assert.equal(recorded[0].details.viewing, false);
  assert.equal(recorded[0].details.workerViewerHas, true);
});

// --- Every detach caller names a source --------------------------------------------

test('every _postWorkerClientDetached/_notifyStateSyncClientDetached caller passes a source', () => {
  const files = [
    'server/init/08.js',
    'server/init/09.js',
    'server/init/11.js',
    'server/parts/36-image-delivery.js',
    'server/parts/37-execute-geometry.js',
    'lib/terminal-attach-geometry.js',
    // The view-hidden/unsubscribe departure, named 'view-lost'.
    'lib/ws/lifecycle.js',
  ];
  const used = new Set();
  let callSites = 0;
  for (const file of files) {
    const source = fs.readFileSync(path.join(__dirname, '..', ...file.split('/')), 'utf8')
      .replace(/\b_deps\./g, '');
    const re = /_postWorkerClientDetached\(([\s\S]{0,400}?)\);|_notifyStateSyncClientDetached\(([\s\S]{0,400}?)\);/g;
    let match;
    while ((match = re.exec(source)) !== null) {
      const args = match[1] !== undefined ? match[1] : match[2];
      const sourcesFound = [...args.matchAll(/source:\s*'([^']+)'/g)].map((m) => m[1]);
      assert.equal(sourcesFound.length, 1, `${file}: a detach call must pass exactly one source, got ${JSON.stringify(args)}`);
      assert.ok(DETACH_SOURCES.has(sourcesFound[0]), `${file}: '${sourcesFound[0]}' is not one of the source names`);
      used.add(sourcesFound[0]);
      callSites += 1;
    }
  }
  assert.ok(callSites >= 8, `expected every caller to be found, saw ${callSites}`);
  // The pass-through in _notifyStateSyncClientDetached forwards its caller's opts, so it is not
  // counted above; the source names that must be reached by the callers are covered instead.
  for (const required of ['frame-fanout-miss', 'socket-close', 'detach-msg', 'geometry-departure', 'bootstrap-reset', 'retire', 'capacity', 'view-lost']) {
    assert.ok(used.has(required), `no caller passes '${required}'`);
  }
});

test('the frame-drop row names its target client', () => {
  const source = readLogicalSource(SERVER_INIT);
  assert.match(
    source,
    /_noteStateSyncFrameDrop\(msg\.sessionId, plan\.dropReason, msg\.targetClientId \|\| ''\)/,
    'the fan-out drop row must carry the client it targeted',
  );
});

// --- The detach row's key and its socket-close suppression --------------------------------

/** EXECUTE the real _noteStateSyncDeliveryDetached body. */
function detachedRecorder() {
  const source = readLogicalSource(OUTBOUND_PART);
  const start = source.indexOf('const DETACH_FIRST_SEEN_SUPPRESSED_SOURCES');
  assert.ok(start > 0, 'the detach recorder must declare its suppressed-source set');
  const end = source.indexOf('\nfunction _postWorkerClientDetached(', start);
  assert.ok(end > start, 'the detach recorder must still end where the detach post begins');
  const chunk = source.slice(start, end);
  const run = vm.runInNewContext(
    `(function (S, recordSessionDiagnostic) { ${chunk}; return _noteStateSyncDeliveryDetached; })`,
  );
  const recorded = [];
  const note = run(
    { createFirstOccurrenceTracker, createDropThrottle },
    (id, event, details) => recorded.push({ id, event, details }),
  );
  return { note, recorded };
}

test('a detach records one unthrottled first-seen row the first time a key is seen', () => {
  const { note, recorded } = detachedRecorder();
  note(SESSION, { clientId: 'desk-1', socketGeneration: 7 }, { source: 'detach-msg' }, false);

  assert.equal(recorded.length, 1);
  assert.equal(recorded[0].id, SESSION);
  assert.equal(recorded[0].event, 'state-sync-delivery-detached');
  assert.equal(recorded[0].details.source, 'detach-msg');
  assert.equal(recorded[0].details.clientId, 'desk-1');
  assert.equal(recorded[0].details.socketGeneration, 7);
  assert.equal(recorded[0].details.firstSeen, true);
  assert.equal(recorded[0].details.hadOtherSubscriber, false);
});

test('socket-close suppresses the unthrottled first-seen row (but keeps the keyed count row)', () => {
  const { note, recorded } = detachedRecorder();
  // A page socket closing detaches from every session it was watching. One first-seen row per
  // session here would be ~110 rows on a single page refresh.
  note(SESSION, { clientId: 'desk-1', socketGeneration: 7 }, { source: 'socket-close' }, false);
  assert.equal(recorded.length, 0, 'the first socket-close writes no unthrottled row');

  // The keyed/5 s-throttled count row still covers the churn (threshold 1 ⇒ reported on the 2nd).
  note(SESSION, { clientId: 'desk-1', socketGeneration: 7 }, { source: 'socket-close' }, false);
  const rows = recorded.filter((row) => row.details.source === 'socket-close');
  assert.equal(rows.length, 1, 'exactly the throttled count row');
  assert.equal(rows[0].details.count, 2);
  assert.equal(rows[0].details.firstSeen, undefined, 'never the first-seen marker');
});

test('the detach key carries socketGeneration, so a fresh socket is its own key', () => {
  const { note, recorded } = detachedRecorder();
  note(SESSION, { clientId: 'desk-1', socketGeneration: 7 }, { source: 'detach-msg' }, false);
  note(SESSION, { clientId: 'desk-1', socketGeneration: 8 }, { source: 'detach-msg' }, false);

  const firstSeen = recorded.filter((row) => row.details.firstSeen === true);
  assert.equal(firstSeen.length, 2, 'a new socketGeneration is a new key');
  assert.deepEqual(firstSeen.map((row) => row.details.socketGeneration), [7, 8]);
});

// --- the window-full refusal rollup's PRODUCTION sink -----------------------------------
//
// lib/state-sync/frame-rate.js's createWindowRefusalRollup is wired into the emitter (frame-emitter.js)
// through deps.onWindowRefusalRollup / deps.isRelayedDelivery, but the ONLY production construction --
// lib/headless-term-service/init/01.js's `S.createFrameEmitter({...})` -- passed neither, so the count
// was never reported. This executes the REAL deps object literal from that file (never a re-typed copy)
// to prove the production deps carry the sink, then drives the REAL emitter with it: eight unacked
// frames fill the window, the next emit refuses, and closing the minute writes exactly ONE log line.

/** The production `S.createFrameEmitter({...})` deps, lifted verbatim from init/01.js and evaluated. */
function productionEmitterDeps(consoleStub) {
  const source = readLogicalSource(WORKER_INIT);
  const anchor = 'S._stateSyncEmitter = S.createFrameEmitter(';
  const at = source.indexOf(anchor);
  assert.ok(at > 0, 'the worker must still construct its emitter with createFrameEmitter');
  const open = source.indexOf('{', at);
  const close = source.indexOf('\n});', open);
  assert.ok(close > open, 'the emitter deps object literal must close on its own `});` line');
  const literal = source.slice(open, close + 2); // include the object's own closing `}` (the `\n}` of `\n});`)
  const S = { STATE_SYNC_FRAME_MIN_MS: 16, STATE_SYNC_FRAME_MAX_MS: 50, STATE_SYNC_SCROLL_OUT_MAX: 0 };
  return vm.runInNewContext(`(function (S, console, require) { return (${literal}); })`)(S, consoleStub, require);
}

test('the worker emitter logs exactly ONE window-full rollup line per closed minute', () => {
  const lines = [];
  const deps = productionEmitterDeps({ warn: (line) => lines.push(String(line)) });
  assert.equal(typeof deps.onWindowRefusalRollup, 'function', 'the production deps must carry the refusal-rollup sink');
  assert.equal(deps.isRelayedDelivery, undefined, 'the worker keeps no per-viewer relay truth, so the rollup classifies by measured srtt');

  // Drive the real emitter; only seams that carry no meaning without a host process are replaced.
  const base = Date.UTC(2026, 10, 23, 12, 34, 0);
  const BLANK = { cols: 20, rows: 2, rowAnsi: ['', ''], cursor: { row: 1, col: 1, visible: true } };
  const gridAt = (i) => ({ cols: 20, rows: 2, rowAnsi: ['head', `row-${i}`], cursor: { row: 2, col: 1, visible: true } });
  let t = base;
  let gi = -1;
  deps.send = () => {};
  deps.extractGrid = () => (gi < 0 ? BLANK : gridAt(gi));
  deps.now = () => t;
  deps.isDeliveryViewing = () => true;
  deps.getOutputProvenance = () => ({});
  deps.onRefused = () => {};
  deps.readPainted = () => ({ rows: [] });
  deps.paintedRevisedSince = () => null;
  deps.extractScrolledOutRows = () => ({ rows: [], elided: 0 });
  const em = createFrameEmitter(deps);
  em.noteClientAttached(SESSION, VIEWING.clientId, { socketGeneration: VIEWING.socketGeneration }); // blank pre-grid: no seq, no slot

  for (let i = 0; i < 8; i += 1) { gi = i; t += 20; assert.equal(em.onMirrorUpdated(SESSION, {}), true, `frame ${i + 1} is sent`); } // eight unacked frames fill the window
  gi = 8; t += 20;
  em.onMirrorUpdated(SESSION, {}); // the ninth: window-full refusal, counted into the open minute
  assert.deepEqual(lines, [], 'nothing is logged while the minute is open');

  t += 60_000;
  const closed = em.getWindowRefusalRollup(); // the first call after the minute ended closes it
  assert.equal(closed.relayed + closed.local, 0, 'the new minute starts at zero');
  assert.deepEqual(lines, [`[state-sync] window-full minute=${new Date(base).toISOString()} relayed=1 refusals=1`]);
});
