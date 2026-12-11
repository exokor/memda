'use strict';

// Drives the REAL lib/ws/state-sync.js handleSnapshot (via dispatchWs, not a
// re-implementation) against a fake headless worker that never answers
// 'serialize', with a REAL host-health-ledger injected and a fake
// sessionHostManager exposing hostIdForSession/hostRecordForId (their own
// contract for the two new SessionHostManager methods -- covered directly
// against the real manager in tests-integration/session-host-manager.test.js;
// this file's job is state-sync's WIRING to them, not re-proving their shape).
//
// The revive seam: `_reviveUnresponsiveHost` now has its own
// test seam -- lib/host-health-revive.js's createReviveUnresponsiveHost --
// extracted out of server.js specifically so this file no longer has to
// hand-mirror. This rig wires the REAL module against a REAL ledger and
// a fake manager/shutdown spy (server.js itself is still never required
// here -- it has wide top-level side effects (DB init, workers, HTTP
// listeners) this repo's CLAUDE.md warns against loading in a test). Its own
// single-flight/dedup behavior and the leak fix are covered
// directly in tests/host-health-revive.test.js; this file's job is proving
// state-sync's WIRING to the real revive function end-to-end.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const EventEmitter = require('node:events');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const stateSync = require('../lib/ws/state-sync');
const { dispatchWs } = require('../lib/ws-router');
const { createHostHealthLedger } = require('../lib/host-health-ledger');
const { isCrashCapTripped } = require('../lib/host-crash-cap');
const { createReviveUnresponsiveHost } = require('../lib/host-health-revive');
// The frame clock itself -- covered at the bottom of this file.
const { HostedPtyAdapter, createSessionHostManager } = require('../lib/session-host-manager');
const { waitFor, hangGuardMsFor } = require('../../../tools/wait-for');

// Captured at load, before any test enables mock.timers: MockTimers swaps globalThis.setTimeout, not this reference.
const realSetTimeout = globalThis.setTimeout;

// A fake headless worker: on/off/postMessage only, and NEVER emits a
// 'message' event for a 'serialize' request -- the exact "wedged host main
// thread never replies" shape this guards against.
function createDeafHeadlessWorker() {
  const emitter = new EventEmitter();
  return {
    postMessage: () => {},
    on: (event, fn) => emitter.on(event, fn),
    off: (event, fn) => emitter.off(event, fn),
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
  return { readyState: 1, clientId: 'client-1', frameProtocol: undefined, sent: [] };
}

// Builds one shared test rig: real ledger, fake manager, a spied
// `_shutdownOrphanHost`, and this test's own mirroring revive function
// (see the file-header note on why it is not server.js's private one).
function buildRig({ hardTimeoutMs, hostId = 'pool-999', sessionIds = ['sess-a'], deaths = [], lastFrameAt = null } = {}) {
  const diagnostics = [];
  const shutdownCalls = [];
  const forgetHostCalls = [];
  // real: missThreshold=2, stallThresholdMs=30000 defaults. `lastFrameAt` is the
  //  liveness hook server.js injects from the session host manager --
  // a test passes a fake frame clock to simulate a host that keeps talking.
  const ledger = createHostHealthLedger({ lastFrameAt });
  const manager = {
    hostIdForSession: (sid) => (sessionIds.includes(sid) ? hostId : null),
    hostRecordForId: (id) => (id === hostId ? { hostId: id, kind: 'pool', pid: 999, socketPath: '/tmp/x.sock', sessionIds } : null),
  };
  const _shutdownOrphanHost = async (record) => { shutdownCalls.push(record); };
  // The REAL revive module -- forgetHostCalls is
  // observed via a thin wrap around ledger.forgetHost rather than a fake,
  // so the ledger itself stays the one real instance state-sync also holds.
  const realForgetHost = ledger.forgetHost;
  ledger.forgetHost = (id) => { forgetHostCalls.push(id); return realForgetHost(id); };
  const _reviveUnresponsiveHost = createReviveUnresponsiveHost({
    hostHealth: ledger,
    hostRecordForId: (id) => manager.hostRecordForId(id),
    readHostCrashes: async () => deaths,
    recordHostCrash: async () => {},
    isCrashCapTripped,
    shutdownHost: (record) => _shutdownOrphanHost(record),
    recordSessionDiagnostic: (sid, event, details) => diagnostics.push({ sid, event, details }),
    log: () => {},
  });
  const headlessWorker = createDeafHeadlessWorker();
  const session = createFakeSession(sessionIds[0]);
  stateSync.configure({
    recordSessionDiagnostic: (sid, event, details) => diagnostics.push({ sid, event, details }),
    headlessWorker,
    normalizeSnapshotScrollbackRows: () => 0,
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
    _resolveRestoredHeadlessRequestGrid: () => ({ cols: 80, rows: 24 }),
    decideServeGrid: () => ({ coerced: false }),
    CTM_STALE_GRID_EMBARGO_ENABLED: false,
    _admitStaleGridServe: () => true,
    _sendRestoredScrollbackSnapshotFile: () => false,
    _ensureScrollbackTailCache: () => {},
    cachedSnapshotMatchesAuthority: () => false,
    _serializedSnapshotIsBlank: () => false,
    sendCachedSnapshot: () => {},
    _snapshotOutputMarker: () => 0,
    _codexRolloutHistoryActive: () => false,
    _composeCodexRolloutResp: (s, sid, resp) => resp,
    _cacheSerializedSnapshot: () => ({ stale: false }),
    _wsClientAsset: () => '',
    _coalesceSnapshotSynchronizedFrames: (data) => data,
    _restoreMirrorToPtyGridAfterSerialize: () => {},
    hostHealth: ledger,
    sessionHostManager: manager,
    _reviveUnresponsiveHost,
    SNAPSHOT_SOFT_TIMEOUT_MS: hardTimeoutMs, // soft fires first regardless; harmless here
    SNAPSHOT_HARD_TIMEOUT_MS: hardTimeoutMs,
  });
  return { ledger, manager, diagnostics, shutdownCalls, forgetHostCalls, headlessWorker, session };
}

let _registered = false;
function ensureRegistered() {
  if (_registered) return;
  stateSync.register();
  _registered = true;
}

function sendSnapshot(ws, session) {
  const ctx = { ws, getSession: (id) => (id === session.id ? session : null) };
  return dispatchWs(ctx, {
    type: 'snapshot', id: session.id, cols: 80, rows: 24, scrollback: 0, clientRestoreSeq: 1,
  });
}

// The snapshot soft/hard timers are scheduled through the global setTimeout at
// call time (lib/ws/state-sync.js _attachOrPostSerialize), so each test fakes
// ONLY setTimeout and advances past the hard deadline with tick(). recordMiss
// runs synchronously inside the hard-timer callback; the revive that follows
// is async (crash-cap read, shutdown), so its outcome is awaited by polling the
// observable state with waitFor driven by the REAL setTimeout captured at load.
const HARD_TIMEOUT_MS = 200;

function enableFakeTimeouts(t) {
  t.mock.timers.enable({ apis: ['setTimeout'] });
}

function expireHardDeadline(t) {
  t.mock.timers.tick(HARD_TIMEOUT_MS + 1);
}

function missesFor(rig, hostId = 'pool-999') {
  return rig.ledger.snapshot().hosts[hostId]?.misses ?? 0;
}

// Real-clock polling: the hang guard stays a wall-clock bound, so slow real I/O under CPU load cannot exhaust it
// the way ~10.8k setImmediate turns could.
function waitForState(predicate, label) {
  return waitFor(predicate, { label, setTimeoutFn: realSetTimeout });
}

test('two hard misses on the same host revive it -- shutdown called once, diagnostic per session, ledger forgets the host', async (t) => {
  ensureRegistered();
  enableFakeTimeouts(t);
  const rig = buildRig({ hardTimeoutMs: HARD_TIMEOUT_MS });
  const ws = createFakeWs();

  await sendSnapshot(ws, rig.session);
  expireHardDeadline(t); // first hard timeout: one miss, no verdict yet
  assert.equal(missesFor(rig), 1, 'first hard timeout must record exactly one miss');
  assert.equal(rig.ledger.verdict('pool-999'), 'ok');
  assert.equal(rig.shutdownCalls.length, 0);

  await sendSnapshot(ws, rig.session);
  expireHardDeadline(t); // second hard timeout: verdict -> revive
  await waitForState(() => rig.diagnostics.some((d) => d.event === 'host-unresponsive'), 'revive finished (host-unresponsive diagnostic)');
  assert.equal(rig.shutdownCalls.length, 1, '_shutdownOrphanHost must be called exactly once');
  assert.equal(rig.shutdownCalls[0].hostId, 'pool-999');
  const hostUnresponsive = rig.diagnostics.filter((d) => d.event === 'host-unresponsive');
  assert.equal(hostUnresponsive.length, 1);
  assert.equal(hostUnresponsive[0].sid, 'sess-a');
  // The ledger forgets the host after the kill.
  assert.equal(rig.ledger.verdict('pool-999'), 'ok');
  assert.deepEqual(rig.forgetHostCalls, ['pool-999']);
});

test('a stall that then replies before the 2nd hard timeout is NOT killed (one miss, then a reply)', async (t) => {
  ensureRegistered();
  enableFakeTimeouts(t);
  const rig = buildRig({ hardTimeoutMs: HARD_TIMEOUT_MS });
  const ws = createFakeWs();

  await sendSnapshot(ws, rig.session);
  expireHardDeadline(t); // one miss recorded, no verdict
  assert.equal(missesFor(rig), 1, 'first hard timeout must record exactly one miss');
  assert.equal(rig.ledger.verdict('pool-999'), 'ok');

  // A reply now lands (as if the host answered the 2nd request in time) --
  // simulate it directly against the same ledger instance state-sync itself
  // holds, exactly what handleSnapshot's _onSnap does on a real reply.
  rig.ledger.recordReply('pool-999');

  assert.equal(missesFor(rig), 0, 'the reply must reset the miss count');

  await sendSnapshot(ws, rig.session);
  expireHardDeadline(t); // this request also times out, but it is only the FIRST
                         // miss again post-reply -- must not reach the threshold.
  // recordMiss runs synchronously in the hard-timer callback, and a revive is
  // only ever started from that same callback when recordMiss returns a
  // verdict -- so misses===1 with verdict 'ok' here is the causal proof that no
  // revive (and so no shutdown) was started.
  assert.equal(missesFor(rig), 1);
  assert.equal(rig.ledger.verdict('pool-999'), 'ok');
  assert.equal(rig.shutdownCalls.length, 0, '_shutdownOrphanHost must never be called on a reply-then-single-miss host');
});

test('crash cap pre-tripped -- no kill, unresponsive-capped logged, no further RPC', async (t) => {
  ensureRegistered();
  enableFakeTimeouts(t);
  // 3 deaths inside the trailing 10-minute window trips lib/host-crash-cap.js's
  // real isCrashCapTripped -- same inputs the boot path itself would read.
  const now = Date.now();
  const rig = buildRig({ hardTimeoutMs: HARD_TIMEOUT_MS, deaths: [now - 60_000, now - 120_000, now - 30_000] });
  const ws = createFakeWs();

  await sendSnapshot(ws, rig.session);
  expireHardDeadline(t);
  assert.equal(missesFor(rig), 1);
  await sendSnapshot(ws, rig.session);
  expireHardDeadline(t);
  // Causal barrier for the negative below: the capped branch is the revive's
  // terminal step (markCapped + diagnostic, then return without shutdown).
  await waitForState(() => rig.diagnostics.some((d) => d.event === 'host-unresponsive-capped'), 'revive finished (host-unresponsive-capped diagnostic)');

  assert.equal(rig.shutdownCalls.length, 0, 'a capped host must never be killed');
  assert.equal(rig.ledger.verdict('pool-999'), 'unresponsive-capped');
  const capped = rig.diagnostics.filter((d) => d.event === 'host-unresponsive-capped');
  assert.equal(capped.length, 1);
  assert.equal(capped[0].sid, 'sess-a');

  // Verdict is now unresponsive-capped -- a THIRD snapshot request must be
  // answered immediately with {data:null,timedOut:true} and must NOT post a
  // fresh serialize to the (still-deaf) headless worker at all.
  let posted = false;
  const originalPost = rig.headlessWorker.postMessage;
  rig.headlessWorker.postMessage = (msg) => { if (msg.type === 'serialize') posted = true; originalPost(msg); };
  const wsThird = createFakeWs();
  await sendSnapshot(wsThird, rig.session);
  assert.equal(posted, false, 'no further serialize may be posted to a capped host');
  assert.equal(wsThird.sent.length, 1);
  const parsed = JSON.parse(wsThird.sent[0]);
  assert.equal(parsed.type, 'snapshot');
  assert.equal(parsed.data, null);
  assert.equal(parsed.timedOut, true);
});

test('the verdict line format carries stall=<op>/<sid8>/<ms> when readStall returns data, stall=none otherwise', () => {
  const noStallLedger = createHostHealthLedger();
  const r1 = noStallLedger.recordMiss('host-x', { sessionId: 's', kind: 'hard', deadlineMs: 60000 });
  assert.equal(r1, null);
  const r2 = noStallLedger.recordMiss('host-x', { sessionId: 's', kind: 'hard', deadlineMs: 60000 });
  assert.equal(r2.stall, null); // caller (server.js's _reviveUnresponsiveHost) renders null -> 'none'

  const stall = { op: 'serialize', sessionId8: 'deadbeef', durationMs: 45000 };
  const stallLedger = createHostHealthLedger({ readStall: () => stall });
  const r3 = stallLedger.recordMiss('host-y', { sessionId: 's', kind: 'hard', deadlineMs: 60000 });
  assert.deepEqual(r3.stall, stall);
  const rendered = `${r3.stall.op}/${r3.stall.sessionId8.slice(0, 8)}/${r3.stall.durationMs}`;
  assert.equal(rendered, 'serialize/deadbeef/45000');
});

// ---------------------------------------------------------------------------
//
// The incident: pool-90899's libuv threadpool was wedged for 68 min
// while every session in it kept relaying PTY output. Serialize (the one
// threadpool-dependent request family) hit its 60 s deadline twice and the
// readiness ledger verdict 'unresponsive' killed the host and all 6 agents --
// even though the host had proved it was alive 4.5-7 s earlier. Here the host is
// the opposite of silent: the frame clock keeps moving while serialize never
// answers (exactly the wedged-threadpool shape -- PTY I/O does not use the pool).
// ---------------------------------------------------------------------------
test('a talking host (hung threadpool, PTY output still flowing) is never shut down across >= 2 hard-miss cycles', async (t) => {
  ensureRegistered();
  enableFakeTimeouts(t);
  // lastFrameAt is the liveness hook server.js injects from the manager;
  // "now" is always at or after the request that just timed out was issued.
  const rig = buildRig({ hardTimeoutMs: HARD_TIMEOUT_MS, lastFrameAt: () => Date.now() });
  const ws = createFakeWs();

  // Cycle 1: the serialize deadline expires while the host is still talking.
  await sendSnapshot(ws, rig.session);
  expireHardDeadline(t);
  assert.equal(missesFor(rig), 0, 'a degraded signal must not count toward the miss threshold');
  assert.equal(rig.ledger.verdict('pool-999'), 'ok');
  assert.equal(rig.shutdownCalls.length, 0);

  // Cycle 2: still talking, still timed out -- this is the cycle that killed the
  // real host (misses=2 -> verdict=unresponsive -> shutdownHost).
  await sendSnapshot(ws, rig.session);
  expireHardDeadline(t);

  assert.equal(rig.shutdownCalls.length, 0, 'a talking host must never be shut down');
  assert.equal(rig.ledger.verdict('pool-999'), 'ok');
  assert.equal(rig.diagnostics.filter((d) => d.event === 'host-unresponsive').length, 0, 'no kill diagnostic for a talking host');
  const degraded = rig.diagnostics.filter((d) => d.event === 'host-degraded');
  assert.equal(degraded.length, 1, 'exactly one host-degraded row per host until a reply, not one per miss');
  assert.equal(degraded[0].sid, 'sess-a');
  assert.equal(degraded[0].details.hostId, 'pool-999');
  assert.equal(degraded[0].details.reason, 'serialize-timeout');
  assert.equal(typeof degraded[0].details.lastFrameAgoMs, 'number');

  // Cycle 3: nothing changes -- the degradation is reported once, and the host
  // and its agents keep running.
  await sendSnapshot(ws, rig.session);
  expireHardDeadline(t);
  assert.equal(rig.shutdownCalls.length, 0);
  assert.equal(rig.diagnostics.filter((d) => d.event === 'host-degraded').length, 1);
  assert.deepEqual(rig.forgetHostCalls, [], 'the ledger entry must survive -- the host is still ours');
});

// The counterpart: the SAME rig with a host that has gone silent (no frame
// since the request was issued) still reaches the verdict and is shut down --
// Changes which input is counted, not whether a dead host dies.
test('the same rig with a silent host still reaches unresponsive and shuts it down', async (t) => {
  ensureRegistered();
  enableFakeTimeouts(t);
  const rig = buildRig({ hardTimeoutMs: HARD_TIMEOUT_MS, lastFrameAt: () => 0 });
  const ws = createFakeWs();

  await sendSnapshot(ws, rig.session);
  expireHardDeadline(t);
  assert.equal(missesFor(rig), 1);

  await sendSnapshot(ws, rig.session);
  expireHardDeadline(t);
  await waitForState(() => rig.diagnostics.some((d) => d.event === 'host-unresponsive'), 'silent host revived');
  assert.equal(rig.shutdownCalls.length, 1);
  assert.equal(rig.diagnostics.filter((d) => d.event === 'host-degraded').length, 0);
});

// ---------------------------------------------------------------------------
// The frame clock lives on the manager and must be keyed
// by the SAME hostId the ledger uses. lib/ws/state-sync.js derives it as
// `sessionHostManager.hostIdForSession(sid)`, so a POOLED session records under
// its pool's `pool-<pid>`, never under its own sessionId -- otherwise every
// pooled session would silently look silent forever and would never fire
// for the exact host shape the incident killed.
// ---------------------------------------------------------------------------
function adapterManager() {
  // No pool is forked: the adapter is registered by hand and started with
  // autoStart:false, so this stays an in-process test of the frame clock.
  const manager = createSessionHostManager({ usePool: true, logger: { log() {}, warn() {}, error() {} } });
  manager._poolHostId = 'pool-4242';
  return manager;
}

test('a pooled adapter\'s frames advance the POOL hostId clock, not the sessionId', () => {
  const manager = adapterManager();
  const adapter = new HostedPtyAdapter({
    sessionId: 'sess-pooled', manager, pooled: true, autoStart: false, logger: { log() {}, warn() {} },
  });
  manager.hosts.set('sess-pooled', adapter);
  assert.equal(manager.hostIdForSession('sess-pooled'), 'pool-4242', 'sanity: the ledger keys pooled sessions by pool hostId');
  assert.equal(manager.lastFrameAt('pool-4242'), 0);

  const before = Date.now();
  adapter._handleChildMessage({ type: 'data', data: 'pty bytes' });
  const afterData = manager.lastFrameAt('pool-4242');
  assert.ok(afterData >= before, 'a PTY data frame must advance pool-4242');
  assert.equal(manager.lastFrameAt('sess-pooled'), 0, 'a pooled host is never keyed by its sessionId');

  manager._handleThreadpoolFrame('pool-4242', { state: 'stalled', pid: 4242 });
  assert.ok(manager.lastFrameAt('pool-4242') >= afterData, 'a host-threadpool frame is a frame too');

  adapter._handleChildMessage({ type: 'host-threadpool', state: 'ok', pid: 4242 });
  assert.ok(manager.lastFrameAt('pool-4242') >= afterData, 'the adapter dispatch path also advances the clock');

  // A malformed frame is not evidence of anything.
  const stale = manager.lastFrameAt('pool-4242');
  adapter._handleChildMessage(null);
  adapter._handleChildMessage('not-an-object');
  assert.equal(manager.lastFrameAt('pool-4242'), stale);
});

test('a dedicated adapter\'s frames advance its own hostId (== sessionId)', () => {
  const manager = adapterManager();
  const adapter = new HostedPtyAdapter({
    sessionId: 'sess-dedicated', manager, autoStart: false, logger: { log() {}, warn() {} },
  });
  adapter._hostId = 'sess-dedicated'; // what _startDedicated sets
  manager.hosts.set('sess-dedicated', adapter);
  assert.equal(manager.hostIdForSession('sess-dedicated'), 'sess-dedicated');

  const before = Date.now();
  adapter._handleChildMessage({ type: 'data', data: 'x' });
  assert.ok(manager.lastFrameAt('sess-dedicated') >= before);
  assert.equal(manager.lastFrameAt('pool-4242'), 0);
});

test('lastFrameAt is 0 for an unknown or empty hostId', () => {
  const manager = adapterManager();
  assert.equal(manager.lastFrameAt('never-seen'), 0);
  assert.equal(manager.lastFrameAt(''), 0);
  assert.equal(manager.lastFrameAt(undefined), 0);
  manager._noteHostFrame('');
  manager._noteHostFrame(null);
  assert.deepEqual([...manager._hostFrameAt.keys()], []);
});

// ---------------------------------------------------------------------------
// EVERY host death must
// announce itself as `host-exit {hostId, kind}`, and the manager drops the frame
// clock in its ONE `host-exit` listener -- not inline at each death site. Before
// the dedicated adapter's child 'exit' handler unregistered the session
// and removed the registry record but said nothing, so `lastFrameAt(<hostId>)`
// outlived the host (and, with no host-exit, so did its readiness-ledger entry --
// server.js forgets a host only on host-exit). A dedicated hostId IS the sessionId,
// so a host respawned for that same session inherited the dead one's ledger misses.
//
// The dedicated 'exit' handler is wired inside _startDedicated, whose only seam is
// the module-level `fork` (destructured at require time, so the already-loaded
// module copy cannot be re-pointed). Since the split moved HostedPtyAdapter
// into lib/session-host-adapters.js, BOTH physical owners of that seam are
// re-required with node:child_process.fork stubbed to a fake EventEmitter child:
// the production handler runs verbatim and NO process is forked.
// ---------------------------------------------------------------------------
function dedicatedRigWithFakeChild(sessionId) {
  const cp = require('node:child_process');
  const modPath = require.resolve('../lib/session-host-manager');
  // HostedPtyAdapter (and its `const { fork } = require('node:child_process')`) lives here after
  // the split: evicting only the manager would leave this cached copy holding the REAL fork.
  const adaptersPath = require.resolve('../lib/session-host-adapters');
  const realFork = cp.fork;
  const cachedModule = require.cache[modPath];
  const cachedAdapters = require.cache[adaptersPath];
  let forked = null;
  cp.fork = () => {
    const fake = new EventEmitter();
    fake.pid = 24680;
    fake.killed = false;
    fake.connected = false;
    fake.unref = () => {};
    fake.channel = { unref() {} };
    fake.kill = () => true;
    forked = fake;
    return fake;
  };
  let mod;
  try {
    delete require.cache[modPath];
    delete require.cache[adaptersPath];
    mod = require('../lib/session-host-manager'); // literal (dynamic-require-lint); the cache entry was just deleted
  } finally {
    cp.fork = realFork;
    if (cachedModule) require.cache[modPath] = cachedModule; else delete require.cache[modPath];
    if (cachedAdapters) require.cache[adaptersPath] = cachedAdapters; else delete require.cache[adaptersPath];
  }

  const manager = mod.createSessionHostManager({ usePool: false, logger: { log() {}, warn() {}, error() {} } });
  const exits = [];
  manager.on('host-exit', (e) => exits.push(e));
  const adapter = new mod.HostedPtyAdapter({
    sessionId, manager, autoStart: false, logger: { log() {}, warn() {} },
  });
  adapter._start(); // -> _startDedicated(): forks through the stub above, attaches the real 'exit' handler
  assert.ok(forked, 'sanity: _startDedicated went through the stubbed fork (no real process)');
  return { manager, adapter, exits, child: forked };
}

test('emitting host-exit is what drops a host\'s frame clock', () => {
  const manager = adapterManager();
  manager._noteHostFrame('pool-4242');
  assert.ok(manager.lastFrameAt('pool-4242') > 0, 'sanity: the clock is set before the death');

  manager.emit('host-exit', { hostId: 'pool-4242', kind: 'pool' });
  assert.equal(manager.lastFrameAt('pool-4242'), 0, 'the manager\'s host-exit listener owns the drop');

  // A hostId-less or unknown-host emit is a no-op, never a throw (the listener
  // destructures defensively) and never touches another host's clock.
  manager._noteHostFrame('pool-4242');
  manager.emit('host-exit', {});
  manager.emit('host-exit');
  assert.ok(manager.lastFrameAt('pool-4242') > 0, 'an id-less host-exit drops nothing');
});

test('a dedicated host\'s child exit announces host-exit once and drops its clock', () => {
  const { manager, adapter, exits, child } = dedicatedRigWithFakeChild('sess-dedicated-exit');
  assert.equal(adapter._hostId, 'sess-dedicated-exit', 'sanity: a dedicated hostId IS its sessionId');

  adapter._handleChildMessage({ type: 'data', data: 'x' });
  assert.ok(manager.lastFrameAt('sess-dedicated-exit') > 0, 'sanity: the dedicated host recorded a frame');
  assert.deepEqual(exits, [], 'sanity: nothing announced while the host is alive');

  child.emit('exit', 0, null);
  assert.deepEqual(exits, [{ hostId: 'sess-dedicated-exit', kind: 'dedicated' }]);
  assert.equal(manager.lastFrameAt('sess-dedicated-exit'), 0, 'a dead host leaves no frame clock behind');
});

test('a second exit on the already-closed dedicated adapter announces nothing', () => {
  const { manager, adapter, exits, child } = dedicatedRigWithFakeChild('sess-dedicated-exit-2');
  manager._noteHostFrame('sess-dedicated-exit-2');

  child.emit('exit', 0, null);
  assert.equal(exits.length, 1);
  assert.equal(adapter.closed, true);

  child.emit('exit', 1, null);
  assert.equal(exits.length, 1, 'the `if (this.closed) return;` guard makes announce-once hold');
});

// =============================================================================================
// One scenario, two layers that were both generation-blind.
//
// Scenario (the production resume shape, worker-continuation.js:992-993 then :1080-1086): gen-1 is
// live under an id; a resume-style destroy releases gen-1's route; gen-2 is created under the SAME
// id as a NEW object; then gen-1's late work runs.
//  Case one: the fence in server/parts/08-get-headless.js#_destroySession, driven from its REAL
//           source text (a vm sandbox over the real function bodies, the repo's own idiom for a hub
//           module: tests/provider-exit-quiesce.test.js does this for response.js) with the REAL
//           pooled SessionHostManager as the host seam. It must pose no host destroy for the id and
//           gen-2 must stay live.
//  Case two: the fence in workers/session-host-pool-process.js#attachSessionProcess's
//           proc.onExit: a destroyed LIVE PTY's late `exit` frame and its 60 s post-exit cleanup
//  must not land on gen-2's pool entry.
// @test-inputs: ../server/parts/08-get-headless.js
// =============================================================================================

const QUIET_LOGGER = { log() {}, warn() {}, error() {} };
const HANG_GUARD_MS = hangGuardMsFor(__filename);
const TICK_MS = 25;
// The pool's post-exit drain is POST_EXIT_PTY_DRAIN_MS = 50 ms (workers/session-host-pool-process.js);
// gen-2 must outlive it by several of its own ticks (event/condition-based, never a fixed sleep).
const DRAIN_TICKS = 4;

// gen-1 survives the pool's destroy (`kill('SIGHUP')` + `pty.destroy()`) so its PTY exit callback
// provably runs only when THIS TEST kills it -- i.e. after a same-id successor owns the pool entry.
// That pins the window by construction instead of racing the destroy, and its `G1PID:` line is
// how the test learns which process to kill.
const GEN1_SURVIVOR_SCRIPT = [
  "process.on('SIGHUP', () => {});",
  "process.on('SIGTERM', () => {});",
  "try { process.stdout.on('error', () => {}); } catch {}",
  "process.stdout.write('G1PID:' + process.pid + '\\n');",
  `setInterval(() => { try { process.stdout.write('G1TICK\\n'); } catch {} }, ${TICK_MS});`,
].join('');
const GEN2_SCRIPT = `setInterval(() => { try { process.stdout.write('G2TICK\\n'); } catch {} }, ${TICK_MS});`;

// The PTY children are plain node processes; the pool-role variables are stripped so a child never
// believes it is a session host (same idiom as pool-threadpool-evacuation.test.js:76).
const {
  CTM_WORKER_AGENT: _omitWorkerAgent,
  CTM_PROCESS_ROLE: _omitProcessRole,
  CTM_DATA_DIR: _omitDataDir,
  ...childEnv
} = process.env;

function makeTmpDataDir() {
  return fs.mkdtempSync(path.join('/tmp', 'ctm-successor-'));
}

function countTicks(host, marker) {
  let ticks = 0;
  host.onData((text) => { if (String(text).includes(marker)) ticks += 1; });
  return { get value() { return ticks; } };
}

function waitForTicks(ticks, minimum, label) {
  return waitFor(() => (ticks.value >= minimum ? true : null), { timeoutMs: HANG_GUARD_MS, label });
}

// The real fence source: _sessionStillNamedBy + _destroySession, verbatim from the part file, run in
// a vm context whose globals are the seam every free variable in those two bodies reads.
function sliceDestroyFence() {
  const source = fs.readFileSync(path.join(__dirname, '..', 'server', 'parts', '08-get-headless.js'), 'utf8');
  const start = source.indexOf('function _sessionStillNamedBy(');
  assert.ok(start >= 0, 'anchor: function _sessionStillNamedBy(');
  const end = source.indexOf('\nfunction _useSessionHostProcessForPty()', start);
  assert.ok(end > start, 'end anchor: function _useSessionHostProcessForPty()');
  return source.slice(start, end);
}

function createDestroyFenceSandbox({ sessions, manager, calls }) {
  const S = {
    sessions,
    serverConfig: { CTM_SESSION_HOST_PROCESS: '1' },
    sessionHostManager: manager,
    headlessWorker: { postMessage: () => { calls.posts += 1; } },
    _imageWriteProofs: { releaseSession: () => { calls.released += 1; } },
    _headlessFpMemo: new Map(),
    _terminalTailState: new Map(),
    _terminalTailSubscribers: new Map(),
    _terminalTailScreenSockets: new Map(),
    approvalAgent: {
      clearSessionDedup: () => { calls.dedup += 1; },
      forgetApprovalBreakerSession: () => { calls.breaker += 1; },
    },
    _mouseModeFlips: { forget: () => { calls.mouse += 1; } },
    sessionRuntime: { retireSession: async () => { calls.retire += 1; } },
    delegateWorker: { cancelRetirement: () => { calls.cancels += 1; } },
    _statusBindings: { cancelWaitEvaluations: () => { calls.waitEvals += 1; } },
  };
  const sandbox = {
    S,
    wsOutbound: {
      recordSessionDiagnostic: (id, event, detail) => calls.diagnostics.push({ id, event, detail }),
      _reportWorkerIpc: () => { calls.reports += 1; },
    },
    stateSync: { _forgetViewingKey: () => { calls.viewingKeys += 1; } },
    resolveMemda: { _resetMemdaHistoryCatchUpEpisode: () => { calls.catchUp += 1; } },
    executeGeometry: { _executeGeometryRevokeGraceForSession: () => { calls.geometry += 1; } },
    _sessionHostOwnsLivePty: (id) => S.serverConfig.CTM_SESSION_HOST_PROCESS !== '0' && S.sessionHostManager.hasLiveHost(id),
    clearTimeout,
    Promise,
  };
  vm.createContext(sandbox);
  vm.runInContext(
    `${sliceDestroyFence()}\n;globalThis._destroySession = _destroySession; globalThis._sessionStillNamedBy = _sessionStillNamedBy;`,
    sandbox,
  );
  return sandbox;
}

test('a predecessor exit-path teardown poses no host destroy once a successor owns the id', async (t) => {
  const dataDir = makeTmpDataDir();
  const manager = createSessionHostManager({ usePool: true, dataDir, logger: QUIET_LOGGER });
  t.after(async () => {
    try { await manager.terminateAll(); } catch { /* expected: teardown is best-effort */ }
    await fs.promises.rm(dataDir, { recursive: true, force: true }).catch(() => { /* expected: temp dir may already be gone */ });
  });

  const sessionId = `destroy-fence-${process.pid}`;
  // gen-1: a live PTY under the id, destroyed the way a resume releases its predecessor's route.
  const gen1 = manager.createPty({ sessionId, cmd: process.execPath, args: ['-e', GEN2_SCRIPT], cwd: '/tmp', env: childEnv, cols: 40, rows: 8 });
  const gen1Ticks = countTicks(gen1, 'G2TICK');
  await waitForTicks(gen1Ticks, 1, 'gen-1 ticks');
  const closed = await manager.destroySession(sessionId);
  assert.equal(closed?.status, 'closed', 'the resume-style destroy released gen-1\'s route');

  // gen-2: the SAME id, a NEW object -- exactly what the resume installs at :1080-1086.
  const gen1Session = { id: sessionId };
  const gen2Session = { id: sessionId };
  const gen2Exits = [];
  const gen2 = manager.createPty({ sessionId, cmd: process.execPath, args: ['-e', GEN2_SCRIPT], cwd: '/tmp', env: childEnv, cols: 40, rows: 8 });
  gen2.onExit((event) => gen2Exits.push(event));
  const gen2Ticks = countTicks(gen2, 'G2TICK');
  await waitForTicks(gen2Ticks, 1, 'gen-2 ticks');
  assert.equal(manager.get(sessionId), gen2, 'sanity: gen-2 owns the id before the teardown runs');

  // gen-1's captured exit-path teardown, through the real fence source, with the real manager as the
  // host seam. Its `_sessionHostOwnsLivePty(id)` is TRUE because of gen-2 -- so the pre-fence body
  // would have awaited `S.sessionHostManager.destroySession(id)` for an id it does not own.
  const sessions = new Map([[sessionId, gen2Session]]);
  const calls = {
    diagnostics: [], posts: 0, released: 0, viewingKeys: 0, retire: 0, geometry: 0, catchUp: 0,
    dedup: 0, breaker: 0, mouse: 0, waitEvals: 0, cancels: 0, reports: 0,
  };
  const sandbox = createDestroyFenceSandbox({ sessions, manager, calls });
  let hostDestroys = 0;
  const realDestroySession = manager.destroySession.bind(manager);
  manager.destroySession = (...args) => { hostDestroys += 1; return realDestroySession(...args); };

  const result = await sandbox._destroySession(sessionId, 'process-teardown', { deleteSession: false, expectSession: gen1Session });

  assert.equal(result, false, 'a superseded destroy returns false');
  assert.equal(hostDestroys, 0, 'the fence posed no host-manager destroy for the id');
  assert.equal(calls.posts, 0, 'and posted no headless destroy');
  assert.equal(sandbox._sessionStillNamedBy(sessionId, gen2Session), true, 'the id still names gen-2');
  assert.equal(sandbox._sessionStillNamedBy(sessionId, gen1Session), false, 'it does not name gen-1');
  assert.equal(sessions.get(sessionId), gen2Session, 'the session map is left exactly as it was');
  for (const [name, value] of Object.entries(calls)) {
    if (name === 'diagnostics') continue;
    assert.equal(value, 0, `a superseded teardown touches nothing -- ${name} stayed 0`);
  }
  assert.ok(calls.diagnostics.some((d) => d.event === 'destroy-superseded' && d.id === sessionId),
    'a destroy-superseded diagnostic is recorded');

  // Liveness: gen-2 outlives the pool's post-exit drain and records no exit event.
  const ticksBefore = gen2Ticks.value;
  await waitForTicks(gen2Ticks, ticksBefore + DRAIN_TICKS, 'gen-2 live past the post-exit drain');
  assert.deepEqual(gen2Exits, [], 'gen-2 received no exit event');
  assert.equal(manager.get(sessionId), gen2, 'gen-2 still owns the id');
  assert.equal(manager.hasLiveHost(sessionId), true, 'gen-2 is still live');
});

test('a destroyed live PTY\'s late exit frame never lands on a same-id successor', async (t) => {
  const dataDir = makeTmpDataDir();
  const manager = createSessionHostManager({ usePool: true, dataDir, logger: QUIET_LOGGER });
  t.after(async () => {
    try { await manager.terminateAll(); } catch { /* expected: teardown is best-effort */ }
    await fs.promises.rm(dataDir, { recursive: true, force: true }).catch(() => { /* expected: temp dir may already be gone */ });
  });

  const ITERATIONS = 5;
  const spuriousExits = [];
  const livenessFailures = [];
  const ownerFailures = [];
  for (let i = 0; i < ITERATIONS; i += 1) {
    const sessionId = `late-exit-${process.pid}-${i}`;
    let gen1Pid = 0;
    const gen1 = manager.createPty({ sessionId, cmd: process.execPath, args: ['-e', GEN1_SURVIVOR_SCRIPT], cwd: '/tmp', env: childEnv, cols: 40, rows: 8 });
    gen1.onData((text) => { const m = /G1PID:(\d+)/.exec(String(text)); if (m) gen1Pid = Number(m[1]); });
    const gen1Ticks = countTicks(gen1, 'G1TICK');
    await waitForTicks(gen1Ticks, 1, `iteration ${i}: gen-1 ticks`);
    assert.ok(gen1Pid > 0, `iteration ${i}: gen-1 reported its pid`);

    const closed = await manager.destroySession(sessionId);
    assert.equal(closed?.status, 'closed', `iteration ${i}: the destroy released gen-1's route`);

    const gen2Exits = [];
    const gen2 = manager.createPty({ sessionId, cmd: process.execPath, args: ['-e', GEN2_SCRIPT], cwd: '/tmp', env: childEnv, cols: 40, rows: 8 });
    gen2.onExit((event) => gen2Exits.push(event));
    const gen2Ticks = countTicks(gen2, 'G2TICK');
    await waitForTicks(gen2Ticks, 1, `iteration ${i}: gen-2 ticks`);

    // gen-1 (still alive: it trapped the destroy's SIGHUP) now exits -- its PTY exit callback runs with
    // gen-2 owning the id, and its 50 ms drain timer fires ~2 gen-2 ticks later.
    process.kill(gen1Pid, 'SIGKILL'); // host-kill: gen1Pid is the PTY CHILD this test spawned (its own `process.pid`), not a forked session host -- the pool owns that child and reaps it
    const ticksAtKill = gen2Ticks.value;
    await waitForTicks(gen2Ticks, ticksAtKill + DRAIN_TICKS * 2, `iteration ${i}: gen-2 live past the post-exit drain`);

    if (gen2Exits.length) spuriousExits.push({ iteration: i, gen2Exits: [...gen2Exits] });
    if (!manager.hasLiveHost(sessionId)) livenessFailures.push(i);
    if (manager.get(sessionId) !== gen2) ownerFailures.push(i);
  }

  t.diagnostic(`${ITERATIONS - spuriousExits.length}/${ITERATIONS} iterations with no exit frame on the successor; ${ITERATIONS - livenessFailures.length}/${ITERATIONS} still live; ${ITERATIONS - ownerFailures.length}/${ITERATIONS} still owning the id`);
  assert.deepEqual(spuriousExits, [], 'a same-id successor must never receive its predecessor\'s late exit frame');
  assert.deepEqual(livenessFailures, [], 'a same-id successor must stay live');
  assert.deepEqual(ownerFailures, [], 'a same-id successor must keep the route');
});
