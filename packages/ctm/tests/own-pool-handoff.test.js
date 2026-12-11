'use strict';

// The manager's OWN pool -- the host THIS boot forked, never adopted -- must take the SAME handoff
// path an adopted host takes.
//
// Before the fix, lib/host-handoff-orchestrator.js's `liveAdapters()` selected only
// `adapter._hostId === hostId && adapter._adopted`, and an own-pool adapter carries neither
// (`_pooled` true, no `_hostId`/`_adopted`/`_socketConn`/`_socketPath`), so `handoffHost` answered
// `no-control-connection` and its caller fell through to the revive that killed the pool's agents.
// Every collaborator here is a fake: no host process, no socket, no I/O
// beyond one temp dir. The real-pool proof is in
// tests-integration/pool-threadpool-evacuation.test.js.
//
// FOLDED (test-file-count): tests/exit-verdict-agreement.test.js (ONE exit verdict, four call
// sites) now lives here, verbatim, inside the
// `describe('exit-verdict-agreement.test.js')` at the bottom of this file -- only its `require`s
// were hoisted to the top and deduped, and its file-local helpers moved into that suite. No test or
// assertion changed.

const { describe, it, test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');

const { waitFor } = require('../../../tools/wait-for');
const { extractFunctionSource, readLogicalSource } = require('./helpers/source-slice');
const { handoffHost, routeFrame } = require('../lib/host-handoff-orchestrator');
const { createFrameDecoder } = require('../lib/host-control-protocol');
const { HostedPtyAdapter } = require('../lib/session-host-manager');
const {
  isOwnPoolHost, ownPoolAdapters, ownPoolControlConn, ownPoolEndpoint, hostIdForSession,
} = require('../lib/own-pool-handoff');
const { isAbnormalExit, sessionExitPersistenceDecision } = require('../lib/resume-admission');
const { deferBlockForExit } = require('../lib/resume-blocked-wire');

const QUIET = { log() {}, warn() {}, error() {} };
const OWN_POOL_HOST_ID = 'pool-4242';
// Deliberately NOT a live pid: the orchestrator's post-release path SIGKILLs a successor it still
// believes is running (`isProcessAlive` -> process.kill), and a test must never signal a real
// process. `kill(2)` answers ESRCH for a pid this far above any macOS pid_max.
const SUCCESSOR_PID = 999_999_090;
const DEAD_HOST_PID = 999_999_091;

// A manager whose OWN pool is the host under test: real pooled adapters (no `_hostId`, no
// `_adopted`, no `_socketConn` -- exactly the production shape), a live `_poolSocketConn`, and a
// temp dataDir. The pool connection decodes every frame the orchestrator writes and answers the two
// frames the handoff waits for, the way the real pool worker does (workers/session-host-pool-process.js
// -> lib/host-handoff.js intercept()).
function makeManager({
  hostId = OWN_POOL_HOST_ID, pooled = 3, adopted = 0, connDestroyed = false,
  differentPoolHostId = null, dialFails = false,
} = {}) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-ownpool-'));
  const framesToPool = [];
  const framesToAdopted = [];
  const posted = [];
  const probeCalls = [];
  const adoptCalls = [];
  const emitted = [];
  const unregistered = [];
  const removedRecords = [];
  const manager = {
    dataDir,
    hosts: new Map(),
    hostCompatibility: new Map(),
    logger: QUIET,
    _poolHostId: differentPoolHostId || hostId,
    _poolSocketPath: path.join(dataDir, 'host-registry', `pool-${SUCCESSOR_PID}.sock`),
    _poolChild: { pid: 4242 },
    _poolPidCalls: 0,
    _poolPid() { this._poolPidCalls += 1; return 4242; },
    _postToPool(message) { posted.push(message); return true; },
    _bootSlug: () => 'ownpoolboot',
    isRecoveryProtectedHost: () => false,
    emit: (event, payload) => emitted.push({ event, payload }),
    // The four collaborators lib/adopted-host-redial.js's declareHostDead reaches on the
    // successor-lost-after-release path (it is the REAL module, so these must exist).
    _adoptedHostRedialAttempts: new Map(),
    _unregister(sessionId, host) {
      unregistered.push(sessionId);
      if (this.hosts.get(sessionId) === host) this.hosts.delete(sessionId);
    },
    hostRecordForId: (id) => ({ hostId: id, kind: 'pool', pid: DEAD_HOST_PID, sessionIds: [] }),
    _removeHostRecordAsync: (id) => { removedRecords.push(id); },
    _spies: { framesToPool, framesToAdopted, posted, probeCalls, adoptCalls, emitted, unregistered, removedRecords },
  };
  // The pool's own frames: `handoff-*` arrive on the manager's pool control connection and are
  // routed from lib/session-host-manager.js's `_handlePoolMessage` -- here the conn does it.
  const poolDecoder = createFrameDecoder({
    onFrame: (msg) => {
      framesToPool.push(msg);
      if (msg.type === 'handoff') {
        routeFrame(manager, manager._poolHostId, {
          type: 'handoff-spawned', handoffId: msg.handoffId, successorPid: SUCCESSOR_PID, successorSocketPath: msg.successorSocketPath,
        });
      } else if (msg.type === 'handoff-abort') {
        routeFrame(manager, manager._poolHostId, { type: 'handoff-aborted', handoffId: msg.handoffId, reason: msg.reason });
      }
    },
  });
  const adoptedDecoder = createFrameDecoder({
    onFrame: (msg) => {
      framesToAdopted.push(msg);
      if (msg.type === 'handoff') {
        routeFrame(manager, hostId, {
          type: 'handoff-spawned', handoffId: msg.handoffId, successorPid: SUCCESSOR_PID, successorSocketPath: msg.successorSocketPath,
        });
      } else if (msg.type === 'handoff-abort') routeFrame(manager, hostId, { type: 'handoff-aborted', handoffId: msg.handoffId, reason: msg.reason });
    },
  });
  manager._poolSocketConn = { destroyed: connDestroyed, write: (bytes) => poolDecoder.push(bytes) };
  const adoptedConn = { destroyed: false, write: (bytes) => adoptedDecoder.push(bytes) };
  manager._adoptedConn = adoptedConn;

  const ownSessionIds = [];
  for (let i = 0; i < pooled; i += 1) {
    const sessionId = `own-${i}`;
    ownSessionIds.push(sessionId);
    manager.hosts.set(sessionId, new HostedPtyAdapter({ sessionId, manager, pooled: true, autoStart: false, logger: QUIET }));
  }
  const adoptedSessionIds = [];
  for (let i = 0; i < adopted; i += 1) {
    const sessionId = `adopted-${i}`;
    adoptedSessionIds.push(sessionId);
    manager.hosts.set(sessionId, {
      sessionId, _hostId: hostId, _adopted: true, _pooled: true, closed: false,
      _socketConn: adoptedConn, _socketPath: '/tmp/adopted.sock', hostPid: 7777, pid: 1,
      _post: () => true,
    });
  }
  // The two collaborators a handoff reaches once the successor has been probed and re-pointed at.
  // The probe seam (below) stops the run at the set comparison in every test except the success one;
  // `dialFails` stops it one step LATER, after the release, on the successor-lost-after-release path.
  manager.dialHostState = async (record) => {
    adoptCalls.push({ stage: 'dial', record });
    if (dialFails) return { ok: false, reason: 'dial-timeout' };
    return { ok: true, conn: { destroyed: false }, state: { sessions: ownSessionIds.map((sessionId) => ({ sessionId, phase: 'running' })) } };
  };
  manager.adoptHost = async ({ record, reuse }) => {
    adoptCalls.push({ stage: 'adopt', record, reuse: [...(reuse || new Map()).keys()] });
    for (const adapter of manager.hosts.values()) {
      if (!reuse || !reuse.has(adapter.sessionId)) continue;
      adapter._hostId = record.hostId;
      adapter._adopted = true;
      adapter._socketConn = { destroyed: false };
    }
    return { adapters: new Map(), adoptedSessionIds: ownSessionIds.slice(), unadoptableSessionIds: [], compatibility: null };
  };
  // Probe seam: the successor reports a session set the caller chooses. [] -> 'adopted-set-mismatch'
  // (the abort path, fast and deterministic); ownSessionIds -> the full success path.
  manager.probeWith = (sessions) => async (target) => { probeCalls.push(target); return { state: { sessions } }; };
  manager._ownSessionIds = ownSessionIds;
  manager._adoptedSessionIds = adoptedSessionIds;
  return manager;
}

describe('handoffHost selectors', () => {
  it('an own pool reaches the handoff with every own-pool session id -- never no-control-connection', async () => {
    const manager = makeManager({ pooled: 3 });
    const result = await handoffHost(manager, OWN_POOL_HOST_ID, {
      reason: 'evacuate-threadpool',
      probeHostAliveDetailed: manager.probeWith([]), // successor reports nothing -> deterministic abort
    });

    // The pre-fix shape: `liveAdapters` finds no adapter for an own pool at all (no `_adopted`).
    assert.ok([...manager.hosts.values()].every((a) => !a._adopted && !a._hostId), 'the fixture is the own-pool shape: no _hostId, no _adopted');
    assert.notDeepEqual(result, { ok: false, attempted: false, reason: 'no-control-connection' });
    assert.equal(result.attempted, true, 'the handoff was actually attempted');
    assert.deepEqual([...result.sessionIds].sort(), [...manager._ownSessionIds].sort(), 'every own-pool session was routed into the attempt');
    assert.equal(result.reason, 'adopted-set-mismatch');

    // "Reaches the begin step": the first frame on the pool connection is a floor `handoff` frame
    // addressed at a successor under this manager's dataDir, with the own-pool endpoint's identity.
    const handoffFrame = manager._spies.framesToPool[0];
    assert.equal(handoffFrame.type, 'handoff');
    assert.match(handoffFrame.successorSocketPath, new RegExp(`^${manager.dataDir.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}/session-hosts/pool-ownpoolboot-ho\\d+\\.sock$`));
    assert.equal(handoffFrame.deadlineMs, 10_000);
    assert.equal(manager._poolPidCalls, 1, 'the old host id came from ownPoolEndpoint (see below), not from an adapter');
    assert.equal(manager._spies.framesToAdopted.length, 0, 'nothing was written to an adopted connection');
    // The probe compared the successor against the routed set: 0 running vs 3 routed.
    assert.equal(result.detail, 'successor=0 routed=3');
    assert.equal(manager._spies.probeCalls.length, 1);
    assert.equal(manager._spies.probeCalls[0].pid, SUCCESSOR_PID);
    // The abort ran and was acknowledged by the pool (no 3 s release-timeout wait, no kill).
    assert.deepEqual(manager._spies.framesToPool.map((f) => f.type), ['handoff', 'handoff-abort']);
  });

  it('an own pool with no live control connection still answers no-control-connection (nothing changes for a genuinely unreachable host)', async () => {
    const manager = makeManager({ pooled: 2, connDestroyed: true });
    const result = await handoffHost(manager, OWN_POOL_HOST_ID, { reason: 'evacuate-threadpool', probeHostAliveDetailed: manager.probeWith([]) });
    assert.deepEqual(result, { ok: false, attempted: false, reason: 'no-control-connection' });
    assert.equal(manager._spies.framesToPool.length, 0);
  });

  it('a hostId that is not this manager\'s pool falls back to the adopted path (empty -> no-control-connection)', async () => {
    const manager = makeManager({ pooled: 3 });
    const result = await handoffHost(manager, 'pool-someone-else', { reason: 'evacuate-threadpool', probeHostAliveDetailed: manager.probeWith([]) });
    assert.deepEqual(result, { ok: false, attempted: false, reason: 'no-control-connection' });
    assert.equal(manager._spies.framesToPool.length, 0, 'another host\'s id never touches this manager\'s pool connection');
  });

  it('an ADOPTED host is unchanged -- its own `_socketConn` is the connection, and the pool connection stays silent', async () => {
    // Both shapes present for the same hostId: the adopted set must win (an adopted host's
    // connection and identity are what today's code uses).
    const manager = makeManager({ pooled: 3, adopted: 2 });
    const result = await handoffHost(manager, OWN_POOL_HOST_ID, { reason: 'evacuate-threadpool', probeHostAliveDetailed: manager.probeWith([]) });
    assert.equal(result.attempted, true);
    assert.deepEqual([...result.sessionIds].sort(), [...manager._adoptedSessionIds].sort(), 'only the adopted adapters were routed');
    assert.deepEqual(manager._spies.framesToAdopted.map((f) => f.type), ['handoff', 'handoff-abort']);
    assert.equal(manager._spies.framesToPool.length, 0, 'the own-pool fallback is never consulted while an adopted set exists');
    assert.equal(manager._poolPidCalls, 0, 'the adopted path reads first.hostPid, never the pool endpoint');
  });

  it('a fully successful own-pool handoff adopts the successor and does NOT transfer the pool slot', async () => {
    const manager = makeManager({ pooled: 2 });
    const result = await handoffHost(manager, OWN_POOL_HOST_ID, {
      reason: 'evacuate-threadpool',
      probeHostAliveDetailed: manager.probeWith(manager._ownSessionIds.map((sessionId) => ({ sessionId, phase: 'running' }))),
    });
    assert.equal(result.ok, true, `handoff must succeed (${result.reason || ''})`);
    assert.equal(result.successorHostId, `pool-${SUCCESSOR_PID}`);
    assert.equal(result.oldHostId, OWN_POOL_HOST_ID);
    assert.deepEqual([...result.sessionIds].sort(), [...manager._ownSessionIds].sort());
    assert.deepEqual(manager._spies.framesToPool.map((f) => f.type), ['handoff', 'handoff-release']);
    assert.equal(manager._spies.emitted.filter((e) => e.event === 'host-replaced').length, 1);
    // The slot is the old child's, untouched: its exit (code 90) releases it, never this call.
    assert.equal(manager._poolHostId, OWN_POOL_HOST_ID, 'the pool slot was not moved to the successor');
    assert.equal(manager._poolChild.pid, 4242);
    // The adapters were re-pointed at the successor by adoptHost(reuse).
    const adopt = manager._spies.adoptCalls.find((c) => c.stage === 'adopt');
    assert.deepEqual([...adopt.reuse].sort(), [...manager._ownSessionIds].sort(), 'adoptHost got the own-pool adapters for reuse');
    assert.equal(adopt.record.kind, 'pool', 'the successor is recorded as a pool-kind host');
  });

  it('repoint/undoRepoint leaves an own-pool adapter\'s wire exactly where it was (`_post` -> the manager pool)', async () => {
    const manager = makeManager({ pooled: 1 });
    const [sessionId] = manager._ownSessionIds;
    const adapter = manager.hosts.get(sessionId);
    const before = { hostId: adapter._hostId, socketPath: adapter._socketPath, socketConn: adapter._socketConn, hostPid: adapter.hostPid };

    // Before: a pooled adapter posts through the manager's pool slot.
    manager._spies.posted.length = 0;
    assert.equal(adapter._post({ type: 'input', sessionId, data: 'a' }), true);
    assert.deepEqual(manager._spies.posted, [{ type: 'input', sessionId, data: 'a' }]);

    const result = await handoffHost(manager, OWN_POOL_HOST_ID, { reason: 'evacuate-threadpool', probeHostAliveDetailed: manager.probeWith([]) });
    assert.equal(result.ok, false);
    assert.equal(result.reason, 'adopted-set-mismatch', 'the abort path ran (nothing was released)');

    // After the abort: identity and wire are exactly what they were.
    assert.equal(adapter._hostId, before.hostId);
    assert.equal(adapter._socketPath, before.socketPath);
    assert.equal(adapter._socketConn, before.socketConn);
    assert.equal(adapter.hostPid, before.hostPid);
    manager._spies.posted.length = 0;
    assert.equal(adapter._post({ type: 'input', sessionId, data: 'b' }), true, 'the own-pool adapter still posts after the abort');
    assert.deepEqual(manager._spies.posted, [{ type: 'input', sessionId, data: 'b' }]);
  });

  it('an own-pool successor that dies AFTER the release still tears its sessions down', async () => {
    // The released branch is unrecoverable: the old pool is gone (it exited 90 on the release) and
    // the successor cannot be dialed, so the orchestrator declares the SUCCESSOR dead. Its victim
    // filter keys on `_adopted`, which repoint() never sets for an own pool -- before the fix the
    // re-pointed own-pool set survived, silently posting into a released slot instead of exiting.
    const manager = makeManager({ pooled: 3, dialFails: true });
    const exits = [];
    for (const [sessionId, adapter] of manager.hosts) adapter.onExit((event) => exits.push({ sessionId, ...event }));

    const result = await handoffHost(manager, OWN_POOL_HOST_ID, {
      reason: 'evacuate-threadpool',
      // The probe succeeds (the successor really holds all three sessions); the DIAL after the
      // release is what fails -- the successor died in the window between release and adoption.
      probeHostAliveDetailed: manager.probeWith(manager._ownSessionIds.map((sessionId) => ({ sessionId, phase: 'running' }))),
    });

    assert.equal(result.ok, false);
    assert.equal(result.attempted, true);
    assert.equal(result.reason, 'successor-lost-after-release');
    // The release really happened and the dial is the only step that ran after it.
    assert.deepEqual(manager._spies.framesToPool.map((f) => f.type), ['handoff', 'handoff-release']);
    assert.deepEqual(manager._spies.adoptCalls.map((c) => c.stage), ['dial']);

    // declareHostDead's retire -> exit tail is asynchronous (retireDeadHost's then()), so wait for
    // the exits themselves -- hosts.size is already 0 synchronously and would not yield at all.
    // The shared poller: the deadline is its default hang guard (>= 10 s), strictly longer
    // than the 100 x 5 ms hand-rolled loop this replaced, and the poll interval matches it.
    await waitFor(() => exits.length >= manager._ownSessionIds.length, {
      intervalMs: 5,
      label: 'every own-pool adapter exited',
    });

    assert.equal(manager.hosts.size, 0, 'no session is left routed to the dead successor');
    assert.deepEqual([...manager._spies.unregistered].sort(), [...manager._ownSessionIds].sort(), 'every own-pool adapter was unregistered');
    assert.deepEqual(exits.map((e) => e.sessionId).sort(), [...manager._ownSessionIds].sort(), 'exactly one exit per session');
    for (const event of exits) {
      assert.equal(event.hostClosed, true);
      assert.equal(event.reason, 'adopted-redial-exhausted');
      assert.equal(event.exitCode, 1);
      assert.equal(event.signal, null);
      assert.equal(event.hostPidAliveAtDeclare, false, 'the successor pid was never alive (no real process is signalled)');
    }
    assert.deepEqual(manager._spies.removedRecords, [`pool-${SUCCESSOR_PID}`], 'the dead successor\'s record was dropped');
    assert.deepEqual(manager._spies.emitted.filter((e) => e.event === 'host-exit'), [{ event: 'host-exit', payload: { hostId: `pool-${SUCCESSOR_PID}`, kind: 'adopted' } }]);
  });
});

describe('lib/own-pool-handoff selectors', () => {
  it('ownPoolAdapters: pooled, not adopted, open, unlabelled (or labelled with this pool) -- and only for this pool', () => {
    const manager = makeManager({ pooled: 2, adopted: 1 });
    const adapters = ownPoolAdapters(manager, OWN_POOL_HOST_ID);
    assert.deepEqual([...adapters.keys()], manager._ownSessionIds);
    assert.deepEqual([...ownPoolAdapters(manager, 'pool-other').keys()], [], 'a different hostId is not this pool');
    assert.deepEqual([...ownPoolAdapters(manager, '').keys()], []);
    assert.deepEqual([...ownPoolAdapters(manager, null).keys()], []);

    const closed = manager.hosts.get(manager._ownSessionIds[0]);
    closed.closed = true;
    assert.deepEqual([...ownPoolAdapters(manager, OWN_POOL_HOST_ID).keys()], [manager._ownSessionIds[1]], 'a closed adapter is not routed');
    closed.closed = false;

    // Mid-handoff shape: already labelled with this pool's hostId -> still this pool's adapter.
    closed._hostId = OWN_POOL_HOST_ID;
    assert.deepEqual([...ownPoolAdapters(manager, OWN_POOL_HOST_ID).keys()], manager._ownSessionIds);
    // ...but a pooled adapter labelled with a FOREIGN hostId is not.
    closed._hostId = 'pool-elsewhere';
    assert.deepEqual([...ownPoolAdapters(manager, OWN_POOL_HOST_ID).keys()], [manager._ownSessionIds[1]]);
    assert.equal(isOwnPoolHost(manager, OWN_POOL_HOST_ID), true);
    assert.equal(isOwnPoolHost(manager, 'pool-other'), false);
  });

  it('ownPoolControlConn: this pool\'s live connection, null for a destroyed one or another hostId', () => {
    const manager = makeManager({ pooled: 1 });
    assert.equal(ownPoolControlConn(manager, OWN_POOL_HOST_ID), manager._poolSocketConn);
    assert.equal(ownPoolControlConn(manager, 'pool-other'), null);
    manager._poolSocketConn.destroyed = true;
    assert.equal(ownPoolControlConn(manager, OWN_POOL_HOST_ID), null);
    manager._poolSocketConn = null;
    assert.equal(ownPoolControlConn(manager, OWN_POOL_HOST_ID), null);
  });

  it('ownPoolEndpoint: the live slot\'s socketPath and pid (with the child pid as the fallback)', () => {
    const manager = makeManager({ pooled: 1 });
    assert.deepEqual(ownPoolEndpoint(manager), { socketPath: manager._poolSocketPath, pid: 4242 });
    manager._poolPid = undefined;
    assert.deepEqual(ownPoolEndpoint(manager), { socketPath: manager._poolSocketPath, pid: 4242 });
    manager._poolChild = null;
    assert.deepEqual(ownPoolEndpoint(manager), { socketPath: manager._poolSocketPath, pid: 0 });
  });

  it('hostIdForSession: own pool, dedicated, adopted and unknown (the lookup moved out of the frozen manager file)', () => {
    const manager = makeManager({ pooled: 1, adopted: 1 });
    const [ownSessionId] = manager._ownSessionIds;
    assert.equal(hostIdForSession(manager, ownSessionId), OWN_POOL_HOST_ID, 'an own-pool session carries no _hostId and is still attributed to the pool');
    manager.hosts.set('dedicated-1', { _hostId: 'dedicated-1', closed: false });
    assert.equal(hostIdForSession(manager, 'dedicated-1'), 'dedicated-1');
    assert.equal(hostIdForSession(manager, manager._adoptedSessionIds[0]), OWN_POOL_HOST_ID);
    assert.equal(hostIdForSession(manager, 'no-such-session'), null);
    manager.hosts.set('orphan', { closed: false });
    assert.equal(hostIdForSession(manager, 'orphan'), null, 'a non-pooled adapter with no hostId answers null');
  });
});

// Folded from tests/exit-verdict-agreement.test.js (test-file-count):
// ONE exit verdict, four call sites.
//
// node-pty reports a process killed by a signal as `{exitCode: 0, signal: N}`: a lead under CTM's
// own revive reports {"exitCode":0,"signal":1}; a SIGHUP-trapping shell reports
// {"exitCode":129,"signal":0}. Four sites classified exits with two different rules, so a killed
// lead was never auto-restarted while the hub showed "This session exited with an error".
//
// For {0/0, 0/1, 0/'SIGHUP', null/1, 129/0, 1/0}, the restart gate (resumable,
// identity, budget left) agrees with `sessionExitPersistenceDecision(...).reason === 'resumable-crash'`
// and with the crash block `deferBlockForExit` stamps on the defer path. Any future site that forks
// the verdict fails here.
// The four sites contain `isAbnormalExit(` and none respells the old comparison.

describe('exit-verdict-agreement.test.js', () => {
const ROOT = path.join(__dirname, '..');
const read = (...parts) => fs.readFileSync(path.join(ROOT, ...parts), 'utf8');
const SERVER_PATH = path.join(ROOT, 'server.js');
const server = readLogicalSource(path.relative(path.join(ROOT, '../..'), SERVER_PATH));

// The restart gate lives in server/parts/33-fire-resume.js, which only runs inside the CTM
// boot program; extract it from the logical server source and run it with the same sandbox shape
// tests/codex-resume-loading-server.test.js uses, plus the one verdict it must call.
let gateFn = null;
function restartGate(options) {
  if (!gateFn) {
    const context = { isAbnormalExit, console };
    vm.runInNewContext(
      `${extractFunctionSource(server, '_shouldAutoRestartExitedSession', { kind: 'function', sourcePath: SERVER_PATH }).text}\nthis._fn = _shouldAutoRestartExitedSession;`,
      context,
    );
    gateFn = context._fn;
  }
  return gateFn(options);
}

function gateFor({ exitCode, signal, ...rest }) {
  return restartGate({
    intentionalKill: false,
    exitCode,
    signal,
    isResumable: true,
    exitedBeforeResumeReady: false,
    hasResumeIdentity: true,
    restartCount: 0,
    maxAutoRestarts: 3,
    resumeBlocked: false,
    ...rest,
  });
}

// The truth table of the ONE verdict.
const TRUTH_TABLE = [
  { exitCode: 0, signal: 0, abnormal: false },
  { exitCode: 0, signal: 1, abnormal: true },
  { exitCode: 0, signal: 'SIGHUP', abnormal: true },
  { exitCode: null, signal: 1, abnormal: true },
  { exitCode: null, signal: null, abnormal: false },
  { exitCode: 129, signal: 0, abnormal: true },
  { exitCode: 1, signal: null, abnormal: true },
  { exitCode: undefined, signal: undefined, abnormal: false },
];

test('isAbnormalExit is the one truth table (code, signal)', () => {
  for (const row of TRUTH_TABLE) {
    assert.equal(
      isAbnormalExit({ exitCode: row.exitCode, signal: row.signal }),
      row.abnormal,
      `{exitCode:${String(row.exitCode)}, signal:${String(row.signal)}}`,
    );
  }
  assert.equal(isAbnormalExit(), false, 'no evidence is never a crash verdict');
});

// The restart gate reads the signal through the same verdict.
test('a signal-only death restarts; a clean exit still never does', () => {
  const clean = { exitCode: 0, signal: 1 };
  assert.equal(gateFor(clean), true, '{0,1} is a crash: restart like any other');
  assert.equal(gateFor({ exitCode: 0, signal: 0 }), false, 'a clean exit never restarts');
  assert.equal(gateFor({ ...clean, intentionalKill: true }), false, 'a user/CTM stop is decided first');
  assert.equal(gateFor({ ...clean, restartCount: 3 }), false, 'the restart budget still bounds a real crash loop');
  assert.equal(gateFor({ ...clean, hasResumeIdentity: false }), false, 'no retry recipe, no restart');
  assert.equal(gateFor({ ...clean, resumeBlocked: true }), false, 'a blocked resume is never auto-restarted');
  assert.equal(gateFor({ exitCode: 129, signal: 0 }), true, 'a SIGHUP-trapping shell exits 129');
});

// Gate ⇔ persistence verdict ⇔ the crash block on the defer path.
const AGREEMENT_CASES = [
  { exitCode: 0, signal: 0, abnormal: false, what: 'clean exit' },
  { exitCode: 0, signal: 1, abnormal: true, what: 'signal-only death (node-pty: codex under SIGHUP)' },
  { exitCode: 0, signal: 'SIGHUP', abnormal: true, what: 'signal name (child_process)' },
  { exitCode: null, signal: 1, abnormal: true, what: 'unknown code, signalled' },
  { exitCode: 129, signal: 0, abnormal: true, what: 'SIGHUP-trapping shell' },
  { exitCode: 1, signal: 0, abnormal: true, what: 'plain crash' },
];

for (const row of AGREEMENT_CASES) {
  test(`all four sites agree on ${row.what} ({exitCode:${String(row.exitCode)}, signal:${String(row.signal)}})`, () => {
    const gate = gateFor({ exitCode: row.exitCode, signal: row.signal });
    const decision = sessionExitPersistenceDecision({ exitCode: row.exitCode, signal: row.signal, isResumable: true });
    // The disagreement this change exists to remove: the restart gate said "clean" while the card said "crash".
    assert.equal(gate, row.abnormal, 'restart gate must agree with the one verdict');
    assert.equal(decision.reason === 'resumable-crash', row.abnormal, 'exit-persistence verdict must agree');
    assert.equal(isAbnormalExit({ exitCode: row.exitCode, signal: row.signal }), row.abnormal, 'the one verdict itself');
    assert.equal(decision.action, row.abnormal ? 'defer' : 'retire');
    if (row.abnormal) {
      // Only the DEFER path reaches deferBlockForExit (response.js gates it on action === 'defer'),
      // so an abnormal exit is the only one that can stamp a crash code on a card.
      const block = deferBlockForExit({
        exitPersistence: { reason: 'resumable-crash' },
        latestResumeExit: null,
        exitCode: row.exitCode,
        signal: row.signal,
        autoRestartCount: 0,
        label: 'Codex',
      });
      assert.ok(block?.code, 'an abnormal defer carries a crash code');
    } else {
      assert.equal(decision.action, 'retire', 'a clean exit is retired, so no crash card is ever written for it');
    }
  });
}

test('a handed-off PTY (eof, null code) defers with no crash block and no restart', () => {
  const decision = sessionExitPersistenceDecision({ exitCode: null, signal: null, exitSource: 'eof', isResumable: true });
  assert.equal(decision.action, 'defer');
  assert.equal(decision.reason, 'unknown-exit');
  assert.equal(gateFor({ exitCode: null, signal: null }), false, 'an unknown exit is not a crash verdict either');
  assert.equal(deferBlockForExit({
    exitPersistence: decision, latestResumeExit: null, exitCode: null, signal: null, autoRestartCount: 0, label: 'Codex',
  }), null, 'the defer carries no block: exited, and the next input resumes it');
});

// Source pins — the four sites call the one verdict, and no site respells the comparison.
test('the four sites call isAbnormalExit and none respells an exit-code comparison', () => {
  const admission = read('lib', 'resume-admission.js');
  const blockedWire = read('lib', 'resume-blocked-wire.js');
  const gateSource = read('server', 'parts', '33-fire-resume.js');
  const attach = read('lib', 'api', 'session-attach.js');
  for (const [name, source] of [
    ['lib/resume-admission.js', admission],
    ['lib/resume-blocked-wire.js', blockedWire],
    ['server/parts/33-fire-resume.js', gateSource],
    ['lib/api/session-attach.js', attach],
  ]) {
    assert.ok(source.includes('isAbnormalExit('), `${name} must call the one verdict`);
  }
  assert.ok(!gateSource.includes('Number(opts.exitCode) !== 0'), 'must not respell the exit-code comparison');
  assert.ok(!attach.includes('&& exitCode !== 0;'), 'must not respell the exit-code comparison');
  assert.ok(!blockedWire.includes('Number.isFinite(exitCode) && exitCode !== 0'), 'must not respell it either');
  // The attached path classifies the exit with the shared verdict, signal included.
  assert.match(attach, /const isCrash = !session\._intentionalKill && isAbnormalExit\(\{ exitCode, signal \}\);/);
  assert.match(attach, /require\('\.\.\/(?:exit-verdict|resume-admission)'\)/);
});

test('the create-path exit handler hands its signal to the restart gate', () => {
  const response = read('lib', 'session-create', 'response.js');
  const start = response.indexOf('_shouldAutoRestartExitedSession({');
  assert.ok(start > 0, 'the restart-gate call site exists');
  const call = response.slice(start, response.indexOf('});', start));
  assert.match(call, /^\s*exitCode, signal,\s*(?:\/\/.*)?$/m, 'signal travels beside exitCode into the gate');
  assert.match(call, /intentionalKill: runtime\.session\._intentionalKill,/);
});

test('only the defer path can stamp a block, so a crash code and a restart can never disagree', () => {
  const response = read('lib', 'session-create', 'response.js');
  const deferBranch = response.indexOf("if (exitPersistence.action === 'defer')");
  const blockCall = response.indexOf('deferBlockForExit({');
  assert.ok(deferBranch > 0 && blockCall > deferBranch, 'deferBlockForExit is reached only inside the defer branch');
});
});

// `_startPooled()` adopted the pool's pid BEFORE anything had forked the pool, so a server whose boot
// prewarm did not run (server/init/05.js skips the call, or its `try` swallowed the fork failure)
// published `pid: 0` on its FIRST create -- the `created` frame is built synchronously, before the
// pool's own `started` reply could correct it -- and a real pid on every later one. That is the
// failure an export-layout run hit (`tests-e2e/session-e2e.test.js` :: "create session via WebSocket",
// `assert.ok(created.pid)` failing with the TAP `actual: 0`), and it is why the adapter forks the pool
// before reading its pid. The manager here has NO pool: only `_ensurePool()` can produce the pid, and
// `_postToPool()` deliberately does not call it, so the assertion below pins the adapter's own order.
describe('pooled adapter pid (no pool yet)', () => {
  const POOL_PID = 424_242; // invented: this manager forks no real child, so nothing is ever signalled

  it('reports the pid of the pool it forks, never 0', () => {
    const posted = [];
    const manager = {
      hosts: new Map(),
      logger: QUIET,
      _poolChild: null,
      _ensurePool() {
        if (!this._poolChild) this._poolChild = { pid: POOL_PID, connected: true };
        return this._poolChild;
      },
      _poolPid() { return this._poolChild?.pid || 0; },
      _postToPool(message) { posted.push(message); return true; },
    };
    const adapter = new HostedPtyAdapter({ sessionId: 'pool-pid-session', manager, pooled: true, logger: QUIET });
    assert.equal(adapter.pid, POOL_PID, 'the created frame must carry the pool pid, not 0');
    assert.equal(adapter.hostPid, POOL_PID);
    assert.equal(posted.length, 1, 'the start frame still reaches the pool exactly once');
    assert.equal(posted[0].sessionId, 'pool-pid-session');
  });
});
