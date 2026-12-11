'use strict';

// One in-flight 'serialize' RPC per (session, grid) instead of one per client snapshot
// request. Drives the REAL lib/ws/state-sync.js handleSnapshot (via
// dispatchWs, not a re-implementation) against a fake headless worker whose
// reply timing is fully controlled by the test, with a real host-health
// ledger injected the same way tests-integration/host-unresponsive-revive.test.js
// does, so the exactly-once recordMiss is
// proven against the real ledger, not a mock that always says yes.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const EventEmitter = require('node:events');

const stateSync = require('../lib/ws/state-sync');
const lifecycle = require('../lib/ws/lifecycle');
const { dispatchWs } = require('../lib/ws-router');
const { createHostHealthLedger } = require('../lib/host-health-ledger');

function createControlledHeadlessWorker() {
  const emitter = new EventEmitter();
  const posted = [];
  return {
    posted,
    postMessage: (msg) => posted.push(msg),
    on: (event, fn) => emitter.on(event, fn),
    off: (event, fn) => emitter.off(event, fn),
    emit: (event, payload) => emitter.emit(event, payload),
    listenerCount: (event) => emitter.listenerCount(event),
  };
}

function createFakeSession(id) {
  return {
    id,
    _ptyCols: 80,
    _ptyRows: 24,
    clients: [],
    _restoreDeferred: false,
    _cachedSnapshot: null,
    _resumeLoading: false,
  };
}

function createFakeWs() {
  return {
    readyState: 1,
    clientId: `client-${Math.random().toString(36).slice(2, 8)}`,
    frameProtocol: undefined,
    sent: [],
    subscribedSessions: new Set(),
    viewing: new Set(),
  };
}

// The client's per-socket
// view is a plain Set this rig owns directly (server.js's real sessionPaint writes ws.viewing
// directly now; this minimal stub does the same so handleView's own reads see it).
function fakeSessionPaint() {
  return {
    applyVisibleSet: (ws, nextIds) => { ws.viewing = new Set(nextIds); },
  };
}

function buildRig(t, { softMs = 100000, hardMs = 200000, staleGridEmbargo = false, cacheThrows = false, reviveRejects = false, staleCacheReplies = 0 } = {}) {
  const diagnostics = [];
  const ledger = createHostHealthLedger();
  const recordMissCalls = [];
  const realRecordMiss = ledger.recordMiss.bind(ledger);
  ledger.recordMiss = (id, details) => { recordMissCalls.push({ id, details }); return realRecordMiss(id, details); };
  const hostId = 'pool-coalesce';
  const manager = {
    hostIdForSession: () => hostId,
    hostRecordForId: () => ({ hostId, kind: 'pool', pid: 1, socketPath: '/tmp/x.sock', sessionIds: [] }),
  };
  const revivedCalls = [];
  const _reviveUnresponsiveHost = (id, verdict) => {
    revivedCalls.push({ id, verdict });
    if (reviveRejects) return Promise.reject(new Error('revive exploded'));
    return undefined;
  };
  const headlessWorker = createControlledHeadlessWorker();
  const cacheRefreshCalls = [];
  let staleCacheRepliesRemaining = staleCacheReplies;
  stateSync.configure({
    recordSessionDiagnostic: (sid, event, details) => diagnostics.push({ sid, event, details }),
    headlessWorker,
    normalizeSnapshotScrollbackRows: (v) => Number(v) || 0,
    sendTerminalSessionUnavailableSnapshot: () => {},
    isMemdaLikeSession: () => false,
    _sendMemdaSessionHistory: async () => {},
    _sendMemdaHistoryErrorFrame: () => {},
    _wsSend: (ws, data) => { ws.sent.push(data); },
    _terminalActivationRegistry: { get: () => null },
    activationOwnsRestoreProjection: () => false,
    _maybeAutoStartDeferredRestore: () => false,
    sendDeferredRestoreStatus: () => {},
    CTM_PREWARM_INTERACTIVE_GATE: false,
    _interactiveSerializePending: () => false,
    _resolveRestoredHeadlessRequestGrid: (session, msg) => ({ cols: msg.cols || 80, rows: msg.rows || 24 }),
    decideServeGrid: () => ({ coerced: false }),
    CTM_STALE_GRID_EMBARGO_ENABLED: staleGridEmbargo,
    _admitStaleGridServe: () => true,
    _sendRestoredScrollbackSnapshotFile: () => false,
    _ensureScrollbackTailCache: () => {},
    cachedSnapshotMatchesAuthority: () => false,
    _serializedSnapshotIsBlank: () => false,
    sendCachedSnapshot: () => {},
    _snapshotOutputMarker: () => 0,
    _codexRolloutHistoryActive: () => false,
    _liveRolloutSnapshotComposeDecision: () => false,
    _composeCodexRolloutResp: (s, sid, resp) => resp,
    _cacheSerializedSnapshot: (s, resp, marker, opts) => {
      cacheRefreshCalls.push({ sessionId: s.id, source: opts?.source || null });
      if (cacheThrows) throw new Error('cache refresh exploded');
      if (staleCacheRepliesRemaining > 0) {
        staleCacheRepliesRemaining -= 1;
        return { stale: true, marker, current: marker + 1 };
      }
      s._cachedSnapshot = 'stub';
      return { stale: false };
    },
    _wsClientAsset: () => '',
    _coalesceSnapshotSynchronizedFrames: (data) => data,
    _restoreMirrorToPtyGridAfterSerialize: () => {},
    hostHealth: ledger,
    sessionHostManager: manager,
    _reviveUnresponsiveHost,
    SNAPSHOT_SOFT_TIMEOUT_MS: softMs,
    SNAPSHOT_HARD_TIMEOUT_MS: hardMs,
  });
  // Minimal lifecycle configure() so the REAL lost-id path (handleView's
  // _viewLoseId -> _runUnsubscribePrecache, lib/ws/lifecycle.js) can be
  // driven too -- only the deps that path actually reads are supplied; the
  // rest of that handler's DI list is untouched by this rig's assertions.
  lifecycle.configure({
    _notifyStateSyncClientDetached: () => {},
    _forgetViewer: () => {},
    _handoffGeometryFocusAfterDeparture: () => false,
    _viewerArbitration: () => {},
    _broadcastViewerRoles: () => {},
    _flowOnViewerChange: () => {},
    _revokeTerminalGeometryOwnerForIneligibleViewer: () => {},
    _clearKeyframeFloorTimers: () => {},
    _stateSyncClientLedger: { noteSubscription: () => {} },
    _pushViewingToWorker: () => {},
    normalizeSnapshotScrollbackRows: (v) => Number(v) || 0,
    _snapshotOutputMarker: () => 0,
    _codexRolloutHistoryActive: () => false,
    headlessWorker,
    _liveRolloutSnapshotComposeDecision: () => false,
    _composeCodexRolloutResp: (s, sid, resp) => resp,
    _cacheSerializedSnapshot: (s, resp, marker, opts) => {
      cacheRefreshCalls.push({ sessionId: s.id, source: opts?.source || null });
      if (cacheThrows) throw new Error('cache refresh exploded');
      if (staleCacheRepliesRemaining > 0) {
        staleCacheRepliesRemaining -= 1;
        return { stale: true, marker, current: marker + 1 };
      }
      s._cachedSnapshot = 'stub';
      return { stale: false };
    },
    recordSessionDiagnostic: (sid, event, details) => diagnostics.push({ sid, event, details }),
    CTM_STALE_GRID_EMBARGO_ENABLED: staleGridEmbargo,
    // An earlier review fix: the pre-cache call site now threads the readiness
    // ledger too, so its OWN coalescer entry records a hard-deadline miss.
    hostHealth: ledger,
    sessionHostManager: manager,
    _reviveUnresponsiveHost,
    PRECACHE_SOFT_TIMEOUT_MS: softMs,
    PRECACHE_HARD_TIMEOUT_MS: hardMs,
  });
  // Tests intentionally control reply timing. Settle any request that their
  // assertions leave outstanding only after the test finishes, through the
  // same worker reply path the production coalescer normally receives. This
  // clears that entry's own timers, listener, and private map entry without
  // changing the timing exercised by the test body.
  t.after(() => {
    for (const post of serializePosts(headlessWorker)) {
      replyTo(headlessWorker, post.requestId, { data: 'fixture-cleanup', cols: post.cols, rows: post.rows });
    }
    assert.equal(headlessWorker.listenerCount('message'), 0, 'fixture teardown must settle every owned serialize request');
  });
  return { ledger, manager, diagnostics, headlessWorker, revivedCalls, recordMissCalls, cacheRefreshCalls };
}

let _registered = false;
function ensureRegistered() {
  if (_registered) return;
  stateSync.register();
  lifecycle.register();
  _registered = true;
}

function sendSnapshot(ws, session, extra = {}) {
  const ctx = { ws, getSession: (id) => (id === session.id ? session : null) };
  return dispatchWs(ctx, {
    type: 'snapshot', id: session.id, cols: 80, rows: 24, scrollback: 0, clientRestoreSeq: 1, ...extra,
  });
}

// Drives the REAL lib/ws/lifecycle.js unsubscribe pre-cache path -- the
// cross-call-site tests below need this to be the actual production code,
// not a re-implementation, since the bug under review was specifically
// about two DIFFERENT call sites' hooks getting tangled on the shared entry.
// 'unsubscribe' is retired -- a lost-id transition through 'view' is what
// now drives handleView's lost branch (_viewLoseId -> _runUnsubscribePrecache).
// This ws is made to already be "viewing" the session so declaring an empty
// view is a real loss, not a no-op.
function sendUnsubscribe(ws, session, extra = {}) {
  ws.viewing = new Set([session.id]);
  const ctx = {
    ws,
    getSession: (id) => (id === session.id ? session : null),
    sessionPaint: fakeSessionPaint(),
  };
  return dispatchWs(ctx, { type: 'view', ids: [], activeId: '', reason: 'test', scrollback: 0, ...extra });
}

// Clock-free timer control: the
// coalescer's soft/hard timers are plain global setTimeout calls whose
// thresholds this rig already injects (SNAPSHOT_*/PRECACHE_* deps), so a test
// that needs a deadline to pass mocks setTimeout and ticks past it AFTER the
// observable barrier (the serialize post) -- never a real sleep.
function mockSetTimeout(t) {
  t.mock.timers.enable({ apis: ['setTimeout'] });
}

// One real check-phase turn: lets setImmediate-scheduled notices and the
// process's unhandled-rejection pass run. Not a sleep -- no wall-clock wait.
function nextTurn() {
  return new Promise((resolve) => setImmediate(resolve));
}

function serializePosts(worker) {
  return worker.posted.filter((m) => m.type === 'serialize');
}

function replyTo(worker, requestId, data = { data: 'hello', cols: 80, rows: 24 }) {
  worker.emit('message', { type: 'serialized', requestId, ...data });
}

test('200 concurrent snapshot requests for one session+grid post exactly 1 serialize and fan out 200 replies', async (t) => {
  ensureRegistered();
  const rig = buildRig(t);
  const session = createFakeSession('sess-2a');
  const clients = Array.from({ length: 200 }, () => createFakeWs());

  await Promise.all(clients.map((ws) => sendSnapshot(ws, session)));

  const posts = serializePosts(rig.headlessWorker);
  assert.equal(posts.length, 1, 'exactly one serialize must be posted for 200 coalesced requests');

  replyTo(rig.headlessWorker, posts[0].requestId);

  const answered = clients.filter((ws) => ws.sent.some((raw) => JSON.parse(raw).type === 'snapshot' && JSON.parse(raw).data === 'hello'));
  assert.equal(answered.length, 200, 'all 200 waiters must receive the fanned-out reply');
});

test('a different grid while one is in flight posts a second serialize; first reply only answers its own grid; late reply still refreshes cache', async (t) => {
  ensureRegistered();
  const rig = buildRig(t);
  const session = createFakeSession('sess-2b');
  const wsA = createFakeWs();
  const wsB = createFakeWs();

  await sendSnapshot(wsA, session, { cols: 80, rows: 24 });
  await sendSnapshot(wsB, session, { cols: 100, rows: 30 });

  const posts = serializePosts(rig.headlessWorker);
  assert.equal(posts.length, 2, 'a different grid in flight must post its own serialize');

  const postA = posts.find((p) => p.sessionId === 'sess-2b' && p !== posts[1]) || posts[0];
  // Reply only to the FIRST grid's request.
  replyTo(rig.headlessWorker, posts[0].requestId, { data: 'grid-a', cols: 80, rows: 24 });

  const aAnswered = wsA.sent.some((raw) => { const p = JSON.parse(raw); return p.type === 'snapshot' && p.data === 'grid-a'; });
  assert.ok(aAnswered, 'wsA (matching grid) must receive the reply');
  const bAnswered = wsB.sent.some((raw) => { const p = JSON.parse(raw); return p.type === 'snapshot' && p.data; });
  assert.ok(!bAnswered, 'wsB (different grid) must NOT be answered by the first grid reply');

  // Late reply for the second grid still refreshes the cache.
  session._cachedSnapshot = null;
  replyTo(rig.headlessWorker, posts[1].requestId, { data: 'grid-b', cols: 100, rows: 30 });
  assert.equal(session._cachedSnapshot, 'stub', 'late reply for the second grid must still refresh _cachedSnapshot');
  const bAnsweredNow = wsB.sent.some((raw) => { const p = JSON.parse(raw); return p.type === 'snapshot' && p.data === 'grid-b'; });
  assert.ok(bAnsweredNow, 'wsB must be answered once its own grid replies');
});

test('hard timeout of one coalesced request records exactly 1 recordMiss and leaves no listener leak', async (t) => {
  ensureRegistered();
  mockSetTimeout(t);
  const rig = buildRig(t, { softMs: 20, hardMs: 40 });
  const session = createFakeSession('sess-2c');
  const baseline = rig.headlessWorker.listenerCount('message');
  const clients = Array.from({ length: 5 }, () => createFakeWs());

  await Promise.all(clients.map((ws) => sendSnapshot(ws, session)));
  assert.equal(serializePosts(rig.headlessWorker).length, 1, 'still one post for the 5 coalesced waiters');
  assert.equal(rig.headlessWorker.listenerCount('message'), baseline + 1, 'exactly one listener registered for the coalesced group');
  assert.equal(rig.recordMissCalls.length, 0, 'no miss before the hard deadline elapses');

  t.mock.timers.tick(40);

  // One hard timeout for the ENTIRE coalesced group (5 waiters, 1 request) must
  // record exactly one miss on the ledger, never one per waiter.
  assert.equal(rig.recordMissCalls.length, 1, 'recordMiss must be called exactly once per coalesced request');
  assert.equal(rig.headlessWorker.listenerCount('message'), baseline, 'listener must be removed after hard timeout — no leak');
});

// An earlier review round, critical finding: the entry-creating call's hooks used to be
// reused for EVERY waiter, regardless of which call site attached later. Since
// lib/ws/lifecycle.js's unsubscribe pre-cache keys by the session's current PTY
// grid -- usually the same key an interactive 'snapshot' request uses -- this
// meant an interactive-created entry could fan its ws-send hooks out to a
// pre-cache waiter (sending a message to an unsubscribing socket that never
// asked for one), or a pre-cache-created entry could swallow an interactive
// client's reply/soft-timeout entirely (the pre-cache hooks never send). These
// three tests drive the REAL handleSnapshot AND the REAL unsubscribe pre-cache
// path at the same grid to prove per-waiter hooks fixed both directions.

test('cross-call-site case a: interactive first, then pre-cache -- 1 post, interactive gets its snapshot, unsubscribed socket gets nothing, cache refreshed once', async (t) => {
  ensureRegistered();
  const rig = buildRig(t);
  const session = createFakeSession('sess-cross-a');
  const wsInteractive = createFakeWs();
  const wsUnsubscribing = createFakeWs();

  await sendSnapshot(wsInteractive, session); // creates the entry (interactive hooks)
  await sendUnsubscribe(wsUnsubscribing, session); // attaches to the SAME entry (pre-cache waiter)

  const posts = serializePosts(rig.headlessWorker);
  assert.equal(posts.length, 1, 'the pre-cache must coalesce onto the interactive entry, not post its own');

  replyTo(rig.headlessWorker, posts[0].requestId, { data: 'hello', cols: 80, rows: 24 });

  const interactiveAnswered = wsInteractive.sent.some((raw) => { const p = JSON.parse(raw); return p.type === 'snapshot' && p.data === 'hello'; });
  assert.ok(interactiveAnswered, 'the interactive socket must receive its snapshot on reply');
  assert.equal(wsUnsubscribing.sent.length, 0, 'the unsubscribed (pre-cache) socket must receive NO message at all');
  assert.equal(rig.cacheRefreshCalls.length, 1, 'the cache must be refreshed exactly once for the reply, not once per waiter');
});

test('cross-call-site case b: pre-cache first, then interactive -- 1 post, interactive gets timedOut on soft timeout and its snapshot on reply, unsubscribed socket gets nothing', async (t) => {
  ensureRegistered();
  mockSetTimeout(t);
  const rig = buildRig(t, { softMs: 20, hardMs: 100000 });
  const session = createFakeSession('sess-cross-b');
  const wsInteractive = createFakeWs();
  const wsUnsubscribing = createFakeWs();

  await sendUnsubscribe(wsUnsubscribing, session); // creates the entry (pre-cache hooks)
  await sendSnapshot(wsInteractive, session); // attaches to the SAME entry (interactive waiter)

  const posts = serializePosts(rig.headlessWorker);
  assert.equal(posts.length, 1, 'the interactive request must coalesce onto the pre-cache entry, not post its own');
  assert.ok(!wsInteractive.sent.some((raw) => JSON.parse(raw).timedOut === true), 'no soft-timeout notice before the soft deadline');

  t.mock.timers.tick(20);

  const interactiveTimedOut = wsInteractive.sent.some((raw) => { const p = JSON.parse(raw); return p.type === 'snapshot' && p.timedOut === true; });
  assert.ok(interactiveTimedOut, 'the interactive socket must get timedOut:true on soft timeout even though a different call site created the entry');
  assert.equal(wsUnsubscribing.sent.length, 0, 'the unsubscribed (pre-cache) socket must still receive NO message on soft timeout');

  replyTo(rig.headlessWorker, posts[0].requestId, { data: 'late-hello', cols: 80, rows: 24 });
  const interactiveAnswered = wsInteractive.sent.some((raw) => { const p = JSON.parse(raw); return p.type === 'snapshot' && p.data === 'late-hello'; });
  assert.ok(interactiveAnswered, 'the interactive socket must still receive its snapshot on the late reply');
  assert.equal(wsUnsubscribing.sent.length, 0, 'the unsubscribed (pre-cache) socket must receive NO message on reply either');
});

test('cross-call-site case c: hard timeout with both an interactive and a pre-cache waiter attached records exactly 1 recordMiss', async (t) => {
  ensureRegistered();
  mockSetTimeout(t);
  const rig = buildRig(t, { softMs: 20, hardMs: 40 });
  const session = createFakeSession('sess-cross-c');
  const wsInteractive = createFakeWs();
  const wsUnsubscribing = createFakeWs();

  await sendSnapshot(wsInteractive, session);
  await sendUnsubscribe(wsUnsubscribing, session);
  assert.equal(serializePosts(rig.headlessWorker).length, 1, 'both waiters must share the one post');

  t.mock.timers.tick(40);

  assert.equal(rig.recordMissCalls.length, 1, 'recordMiss must be called exactly once even with two different call sites attached');
});

// An earlier review round, important finding: lib/ws/lifecycle.js's pre-cache used to
// hardcode `sendGridStale: false` and skip the CTM_STALE_GRID_EMBARGO_ENABLED
// check entirely. When the pre-cache creates the shared entry, an
// interactive waiter's reply was built from the pre-cache's own refreshCache
// -- so that client silently lost the stale-grid embargo. Fixed by unifying
// on ONE `_refreshSerializedSnapshotCache` (lib/ws/state-sync.js) both
// creators use, parameterized only by `source`.
test('cross-call-site case d: pre-cache creates the entry with the stale-grid embargo ON -- a stale-grid reply is embargoed for the interactive waiter exactly as the interactive path always did, and the cache is still refreshed once', async (t) => {
  ensureRegistered();
  const rig = buildRig(t, { staleGridEmbargo: true });
  const session = createFakeSession('sess-cross-d'); // _ptyCols: 80, _ptyRows: 24
  const wsInteractive = createFakeWs();
  const wsUnsubscribing = createFakeWs();

  await sendUnsubscribe(wsUnsubscribing, session); // creates the entry (pre-cache is the creator)
  await sendSnapshot(wsInteractive, session); // attaches (interactive waiter, same grid)

  const posts = serializePosts(rig.headlessWorker);
  assert.equal(posts.length, 1, 'both waiters share the one post');

  // Reply carries a DIFFERENT grid than the session's current PTY dims -- the
  // PTY moved on mid-flight. Previously only the interactive path ever
  // checked this; with the pre-cache as the entry creator, the shared
  // refreshCache must still catch it for the interactive waiter.
  replyTo(rig.headlessWorker, posts[0].requestId, { data: 'stale-grid-data', cols: 100, rows: 30 });

  const interactiveGotData = wsInteractive.sent.some((raw) => { const p = JSON.parse(raw); return p.type === 'snapshot' && p.data; });
  assert.ok(!interactiveGotData, 'the interactive client must NOT receive the stale-grid payload -- embargoed exactly as the interactive path always did');
  assert.equal(wsUnsubscribing.sent.length, 0, 'the unsubscribed (pre-cache) socket must still receive NO message');
  assert.equal(rig.cacheRefreshCalls.length, 1, 'the cache must still be refreshed exactly once even when the reply is embargoed');
});

// ---------------------------------------------------------------------------
// Coalesced waiters and the soft-timer retry signal.
// ---------------------------------------------------------------------------

// First: the entry's soft timer fires ONCE, for the waiters attached at that
// moment. A client whose request coalesces onto an entry whose soft timer has
// already fired used to hear nothing at all -- no `timedOut:true`, so no retry
// signal, so a blank tab until the (up to 60s) hard deadline.
test('a waiter attaching AFTER the soft timeout still receives timedOut:true', async (t) => {
  ensureRegistered();
  mockSetTimeout(t);
  const rig = buildRig(t, { softMs: 20, hardMs: 100000 });
  const session = createFakeSession('sess-c1');
  const wsEarly = createFakeWs();
  const wsLate = createFakeWs();

  await sendSnapshot(wsEarly, session);
  assert.equal(serializePosts(rig.headlessWorker).length, 1, 'the early request posts the one serialize');
  t.mock.timers.tick(20);
  assert.ok(
    wsEarly.sent.some((raw) => JSON.parse(raw).timedOut === true),
    'sanity: the waiter present when the soft timer fired is notified',
  );

  await sendSnapshot(wsLate, session);
  assert.equal(serializePosts(rig.headlessWorker).length, 1, 'the late request must coalesce, not post its own serialize');
  await nextTurn();

  assert.ok(
    wsLate.sent.some((raw) => { const p = JSON.parse(raw); return p.type === 'snapshot' && p.timedOut === true; }),
    'the late waiter must receive the same timedOut:true notice',
  );

  // ...and it must still get the real reply when it lands.
  replyTo(rig.headlessWorker, serializePosts(rig.headlessWorker)[0].requestId, { data: 'eventual', cols: 80, rows: 24 });
  assert.ok(
    wsLate.sent.some((raw) => { const p = JSON.parse(raw); return p.data === 'eventual'; }),
    'the late waiter must still be answered on reply',
  );
});

// A coalescer entry created by the unsubscribe pre-cache used to carry no
// hostId/hostHealth at all, so ITS hard timeout recorded nothing -- a wedged
// host that only ever served pre-cache serializes was never verdicted.
test('a pre-cache-CREATED entry records exactly one recordMiss on hard timeout', async (t) => {
  ensureRegistered();
  mockSetTimeout(t);
  const rig = buildRig(t, { softMs: 20, hardMs: 40 });
  const session = createFakeSession('sess-i5');
  const wsUnsubscribing = createFakeWs();

  await sendUnsubscribe(wsUnsubscribing, session);
  assert.equal(serializePosts(rig.headlessWorker).length, 1, 'the pre-cache posts the one serialize');

  t.mock.timers.tick(40);

  assert.equal(rig.recordMissCalls.length, 1, 'the pre-cache-created entry must record exactly one hard-deadline miss');
  assert.equal(rig.recordMissCalls[0].details.kind, 'hard', 'the miss must be recorded as a hard-deadline miss');
});

// Coalescing MERGES requests -- so two requests that would produce
// DIFFERENT replies must never share one. The key used to ignore the
// scrollback row count entirely.
test('two snapshot requests differing only in scrollback rows post two serializes', async (t) => {
  ensureRegistered();
  const rig = buildRig(t);
  const session = createFakeSession('sess-i8');
  const wsA = createFakeWs();
  const wsB = createFakeWs();

  await sendSnapshot(wsA, session, { scrollback: 0 });
  await sendSnapshot(wsB, session, { scrollback: 500 });

  const posts = serializePosts(rig.headlessWorker);
  assert.equal(posts.length, 2, 'a different scrollback request must not be merged into the in-flight one');
  assert.deepEqual(posts.map((p) => p.scrollback).sort((a, b) => a - b), [0, 500], 'each post carries its own scrollback');
});

// The shared cache refresh runs once per reply for every attached waiter.
// If it throws, the reply handler used to abort mid-fan-out -- the throw
// escaped into the worker's 'message' emit and every waiter was stranded with
// its timers already cleared.
test('a throwing shared cache refresh does not strand the waiters or escape the reply handler', async (t) => {
  ensureRegistered();
  const rig = buildRig(t, { cacheThrows: true });
  const session = createFakeSession('sess-m1');
  const wsA = createFakeWs();
  const wsB = createFakeWs();
  const baseline = rig.headlessWorker.listenerCount('message') - 0;

  await sendSnapshot(wsA, session);
  await sendSnapshot(wsB, session);
  const posts = serializePosts(rig.headlessWorker);
  assert.equal(posts.length, 1, 'both waiters share the one post');

  assert.doesNotThrow(
    () => replyTo(rig.headlessWorker, posts[0].requestId, { data: 'hello', cols: 80, rows: 24 }),
    'a refreshCache throw must never escape the coalescer reply handler',
  );
  assert.equal(rig.cacheRefreshCalls.length, 1, 'the refresh is still attempted exactly once');
  assert.equal(rig.headlessWorker.listenerCount('message'), baseline, 'the shared listener is still removed -- no leak');

  // The entry was cleaned up, so a fresh request posts a NEW serialize instead
  // of attaching to a dead one and hanging forever.
  const wsC = createFakeWs();
  await sendSnapshot(wsC, session);
  assert.equal(serializePosts(rig.headlessWorker).length, 2, 'a later request must not attach to the settled entry');
});

// (call site half): the revive is fired and forgotten from the hard timer.
// Without a `.catch` there, ANY rejection inside it becomes an unhandled
// rejection -- which server.js turns into _fatalShutdown(1), killing the whole
// primary because one host could not be revived.
test('a rejecting _reviveUnresponsiveHost from the hard timer never becomes an unhandled rejection', async (t) => {
  ensureRegistered();
  mockSetTimeout(t);
  const rig = buildRig(t, { softMs: 20, hardMs: 40, reviveRejects: true });
  const session = createFakeSession('sess-c2');
  const ws = createFakeWs();

  const rejections = [];
  const onRejection = (err) => rejections.push(err);
  process.on('unhandledRejection', onRejection);
  try {
    // Two hard timeouts: the second one crosses the ledger's miss threshold and
    // triggers the (rejecting) revive.
    await sendSnapshot(ws, session);
    assert.equal(serializePosts(rig.headlessWorker).length, 1, 'first request posted');
    t.mock.timers.tick(40);
    assert.equal(rig.recordMissCalls.length, 1, 'first hard timeout recorded');
    await sendSnapshot(ws, session);
    assert.equal(serializePosts(rig.headlessWorker).length, 2, 'second request posted a fresh serialize');
    t.mock.timers.tick(40);
    assert.equal(rig.recordMissCalls.length, 2, 'second hard timeout recorded');
    assert.equal(rig.revivedCalls.length, 1, 'sanity: the revive was actually attempted');
    // The rejected revive promise settles in microtasks; the unhandled-rejection
    // pass runs before the next check phase, so two real turns is a causal barrier.
    await nextTurn();
    await nextTurn();
  } finally {
    process.off('unhandledRejection', onRejection);
  }

  assert.equal(rejections.length, 0, 'a failing revive must never surface as an unhandled rejection');
});

test('stale output acknowledges each interactive waiter and a later request posts a fresh serialize', async (t) => {
  ensureRegistered();
  const rig = buildRig(t, { staleCacheReplies: 1 });
  const session = createFakeSession('sess-stale-output-ack');
  const wsA = createFakeWs();
  const wsB = createFakeWs();

  await sendSnapshot(wsA, session, { clientRestoreSeq: 41 });
  await sendSnapshot(wsB, session, { clientRestoreSeq: 42 });
  const firstPost = serializePosts(rig.headlessWorker)[0];
  assert.ok(firstPost, 'the coalesced request posts a serialize');
  replyTo(rig.headlessWorker, firstPost.requestId, { data: 'must-not-ship', cols: 80, rows: 24 });

  for (const [ws, seq] of [[wsA, 41], [wsB, 42]]) {
    const messages = ws.sent.map((raw) => JSON.parse(raw));
    const acknowledgements = messages.filter((p) => p.type === 'snapshot');
    assert.equal(acknowledgements.length, 1, 'each interactive waiter receives exactly one completion acknowledgement');
    assert.ok(!messages.some((p) => p.data === 'must-not-ship'), 'no message carries the stale serialized bytes');
    const [ack] = acknowledgements;
    assert.equal(ack.data, null, 'stale serialized bytes are never sent');
    assert.equal(ack.stale, true);
    assert.equal(ack.clientRestoreSeq, seq, 'the acknowledgement preserves this waiter sequence');
    assert.equal(ack.restoreSource, 'snapshot');
    assert.equal(ack.snapshotRequestId, firstPost.requestId);
  }
  assert.equal(session._cachedSnapshot, null, 'the controlled stale result must not claim to store stale bytes');

  const wsFresh = createFakeWs();
  await sendSnapshot(wsFresh, session, { clientRestoreSeq: 43 });
  const posts = serializePosts(rig.headlessWorker);
  assert.equal(posts.length, 2, 'a request after stale completion must post a new serialize');
  replyTo(rig.headlessWorker, posts[1].requestId, { data: 'fresh-bytes', cols: 80, rows: 24 });
  assert.ok(wsFresh.sent.some((raw) => {
    const p = JSON.parse(raw);
    return p.type === 'snapshot' && p.data === 'fresh-bytes' && p.clientRestoreSeq === 43;
  }), 'the later fresh reply reaches its own interactive waiter');
});

test('a pre-cache-created stale entry acknowledges only its interactive waiter', async (t) => {
  ensureRegistered();
  const rig = buildRig(t, { staleCacheReplies: 1 });
  const session = createFakeSession('sess-stale-precache');
  const wsPrecache = createFakeWs();
  const wsInteractive = createFakeWs();

  await sendUnsubscribe(wsPrecache, session);
  await sendSnapshot(wsInteractive, session, { clientRestoreSeq: 52 });
  const post = serializePosts(rig.headlessWorker)[0];
  replyTo(rig.headlessWorker, post.requestId, { data: 'must-not-ship', cols: 80, rows: 24 });

  const acks = wsInteractive.sent.map((raw) => JSON.parse(raw)).filter((p) => p.type === 'snapshot');
  assert.equal(acks.length, 1);
  assert.equal(acks[0].data, null);
  assert.equal(acks[0].stale, true);
  assert.equal(acks[0].clientRestoreSeq, 52);
  assert.equal(acks[0].snapshotRequestId, post.requestId);
  assert.equal(wsPrecache.sent.length, 0, 'the unsubscribed pre-cache socket never receives the acknowledgement');
  assert.equal(session._cachedSnapshot, null, 'stale bytes are not cached by the controlled result');
});

test('stale-grid embargo acknowledges without stale data and performs one cache refresh plus one regrid', async (t) => {
  ensureRegistered();
  const rig = buildRig(t, { staleGridEmbargo: true });
  const session = createFakeSession('sess-stale-grid-ack');
  const ws = createFakeWs();

  await sendSnapshot(ws, session, { clientRestoreSeq: 63 });
  const post = serializePosts(rig.headlessWorker)[0];
  replyTo(rig.headlessWorker, post.requestId, { data: 'stale-grid-bytes', cols: 100, rows: 30 });

  const ack = ws.sent.map((raw) => JSON.parse(raw)).find((p) => p.type === 'snapshot');
  assert.ok(ack, 'the interactive requester receives a completion acknowledgement');
  assert.equal(ack.data, null);
  assert.equal(ack.stale, true);
  assert.equal(ack.clientRestoreSeq, 63);
  assert.equal(ack.snapshotRequestId, post.requestId);
  assert.equal(serializePosts(rig.headlessWorker).filter((p) => p.requestId === `${post.requestId}-regrid`).length, 1,
    'the embargo schedules exactly one regrid serialize');
  assert.equal(rig.cacheRefreshCalls.length, 1, 'the original reply performs exactly one cache refresh');
  assert.ok(!ws.sent.some((raw) => JSON.parse(raw).data === 'stale-grid-bytes'), 'stale-grid bytes never reach the socket');
});

test('a closed interactive socket receives no stale completion acknowledgement', async (t) => {
  ensureRegistered();
  const rig = buildRig(t, { staleCacheReplies: 1 });
  const session = createFakeSession('sess-stale-closed');
  const ws = createFakeWs();

  await sendSnapshot(ws, session, { clientRestoreSeq: 74 });
  const post = serializePosts(rig.headlessWorker)[0];
  ws.readyState = 3;
  replyTo(rig.headlessWorker, post.requestId, { data: 'must-not-ship', cols: 80, rows: 24 });

  assert.equal(ws.sent.length, 0, 'closed sockets receive no acknowledgement');
  assert.equal(session._cachedSnapshot, null, 'the stale response remains excluded from the cache');
});
