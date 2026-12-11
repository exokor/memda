'use strict';

// The real-pool proof. A REAL workers/session-host-pool-process.js is forked with
// tests/helpers/hang-threadpool.js preloaded through NODE_OPTIONS, so its libuv pool can never
// complete (727 pending fs requests, oldest 3 497 662 ms in the captured failure) and its own monitor
// reports state:'stalled'. That pool is handed to a second manager exactly the way a primary
// restart does it (restart intent, no kill), dialed and adopted -- it carries the 3 /bin/cat
// sessions -- and the supervisor chain server.js wires is rebuilt on top of it:
//
//   manager frame hook -> hostHealth.recordThreadpool -> createEvacuateStalledHost
//     -> lib/host-handoff-orchestrator.js handoffHost -> a successor that inherits the PTYs
//
// Proved here:
//   Within 45 s of the pool's own first stalled frame the outcome is 'evacuated' (the
//          ledger's armed 30 s timer); every session's adapter reports the SUCCESSOR hostId,
//          each /bin/cat pid is unchanged and alive, input echoes back through the successor, and
//          the old pool exits 90.
//   A successor spawn forced to fail (the orchestrator's own opts.onSpawned seam) revives
//          instead -- outcome 'revived', the crash ledger consulted (read + record + shutdown),
//          the old pool killed and its sessions taking the adopted-host terminal exit; with a
//          tripped crash cap the outcome is 'capped' and nothing is killed.
// The boot half (evacuateStalledAdoptedHosts) is unit level in
// tests/host-threadpool-evacuation.test.js; the _routeAdoptedFrame ingress is unit level there too.
//
// FRAME INGRESS: the pool's host-threadpool frame carries no sessionId
// (workers/session-host-pool-process.js's monitor onFrame), and lib/host-threadpool-monitor.js
// emits a frame only on a state TRANSITION (plus one per 60 s report tick). The real transport,
// with no test-side shortcut anywhere:
//
//   pool send() -> sendNow() -> writeFrame(activeControlConn, msg)   [the adopter's hello made its
//                                                                     connection the active one]
//     -> lib/session-host-manager.js _routeAdoptedFrame(hostId, msg, conn)   [host-threadpool branch]
//     -> _handleThreadpoolFrame(hostId, msg) -> onThreadpoolReport(snapshot)
//     -> hostHealth.recordThreadpool -> createEvacuateStalledHost -> handoffHost -> successor
//
// Because the emit is edge-triggered, timing is load-bearing: a pool wedged from its first tick
// flips to 'stalled' at 5 s+3 s, which can be BEFORE the adopter's hello -- its transition frame
// would then go to the previous boot's connection and the adopter would wait for the 60 s report
// tick. So the wedge is armed from here (the hang helper's CTM_TEST_HANG_ARM_FILE gate) only once
// the pool is adopted: the next probe misses, the transition frame is emitted with the adopter as
// activeControlConn, and it arrives over the socket. Nothing in this file calls
// _handleThreadpoolFrame or _routeAdoptedFrame directly; the ingress proof is the spy installed on
// the manager instance (fx.frameFunnel) plus the pool's own IPC copy of the same frame.
//
// NODE_OPTIONS and CTM_TEST_HANG_ARM_FILE are set in before() and restored in after() (never at
// module top level); every kill goes through tests/helpers/session-host-kill.js.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { before, after } = require('node:test');
const { execFileSync } = require('node:child_process');

const { waitFor, hangGuardMsFor } = require('../../../tools/wait-for');
const { sigkillSessionHost } = require('../tests/helpers/session-host-kill');
const { resolveRealNode } = require('../lib/real-node');
const { createSessionHostManager } = require('../lib/session-host-manager');
const { listHostRecords } = require('../lib/host-registry');
const { HOST_HANDOFF_EXIT_CODE } = require('../lib/host-control-protocol');
const { createHostHealthLedger } = require('../lib/host-health-ledger');
const { createEvacuateStalledHost } = require('../lib/host-threadpool-evacuation');
const { createReviveUnresponsiveHost } = require('../lib/host-health-revive');
// The standalone orchestrator function (manager as its first argument), NOT the manager's own
// method -- createEvacuateStalledHost calls handoffHost(manager, hostId, opts), exactly as server.js
// passes it. The module object itself is kept too: the own-pool ingress records the
// handoff frames this module routes, and the manager holds this same module instance.
const orchestrator = require('../lib/host-handoff-orchestrator');
const { handoffHost } = orchestrator;

// Hermetic session env: a runner shell that exports CTM_WORKER_AGENT (e.g. a CTM worker tab) would
// otherwise turn every plain PTY here into a worker-display session (same fix as
// host-socket-protocol's plainShellEnv).
const { CTM_WORKER_AGENT: _omitWorkerAgent, ...sessionEnv } = process.env;
const POOL_PATH = path.join(__dirname, '..', 'workers', 'session-host-pool-process.js');
const HANG_HELPER = path.join(__dirname, '..', 'tests', 'helpers', 'hang-threadpool.js');
const QUIET = { log() {}, warn() {} };
const NODE_OPTIONS_KEY = 'NODE_OPTIONS';
// The hang helper's ARM GATE (see its header): the pool starts with a healthy fs and wedges from
// the moment this file creates the sentinel. One path for the whole run; each fixture disarms it
// before it forks its own pool, so a previous test's arm can never pre-wedge the next pool.
const ARM_FILE_KEY = 'CTM_TEST_HANG_ARM_FILE';

let savedNodeOptions;
let savedArmFile;
let ARM_DIR;
let ARM_FILE;
before(() => {
  savedNodeOptions = process.env[NODE_OPTIONS_KEY];
  savedArmFile = process.env[ARM_FILE_KEY];
  ARM_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-wp3-hanggate-'));
  ARM_FILE = path.join(ARM_DIR, 'armed');
  // APPEND, never replace: the runner carries its own preloads (the external-network guard and the
  // hermetic-agent guard, bin/run-test-suite.js's buildChildEnvWithNetworkGuard) in NODE_OPTIONS,
  // and they must reach the pool child too. The space-separated `--require <file>` form is what the
  // helper's own strip has to recognise (see tests/helpers/hang-threadpool.js).
  process.env[NODE_OPTIONS_KEY] = `${savedNodeOptions ? `${savedNodeOptions} ` : ''}--require ${HANG_HELPER}`;
  process.env[ARM_FILE_KEY] = ARM_FILE;
});
after(() => {
  if (savedNodeOptions === undefined) delete process.env[NODE_OPTIONS_KEY];
  else process.env[NODE_OPTIONS_KEY] = savedNodeOptions;
  if (savedArmFile === undefined) delete process.env[ARM_FILE_KEY];
  else process.env[ARM_FILE_KEY] = savedArmFile;
  fs.rmSync(ARM_DIR, { recursive: true, force: true });
});

// Hang guard for events a pooled or adopted host produces over IPC/socket (`started`, PTY `data`,
// `message`, `exit`). Each resolves the moment its event arrives; the budget is only how long a
// genuinely dead host is tolerated, so it is the file's hang guard, never a shorter literal
// (tools/wait-for.js hangGuardMsFor; a fixed 5 s deadline here timed out under gate load).
function waitForEvent(emitter, eventName, predicate = () => true) {
  return new Promise((resolve, reject) => {
    const watchExit = eventName !== 'exit' && typeof emitter.pid === 'number';
    const cleanup = () => {
      clearTimeout(timer);
      emitter.off(eventName, onEvent);
      if (watchExit) emitter.off('exit', onExit);
    };
    const timer = setTimeout(() => { cleanup(); reject(new Error(`hang guard expired waiting for ${eventName}`)); }, hangGuardMsFor(__filename));
    const onExit = (code, signal) => { cleanup(); reject(new Error(`child exited (code=${code} signal=${signal}) while waiting for ${eventName}`)); };
    const onEvent = (...args) => {
      if (!predicate(...args)) return;
      cleanup();
      // Always the FIRST argument: child_process emits 'message' as (message, handle), so
      // "did the emitter pass more than one argument?" would hand back an array for every
      // frame here. The predicate still sees every argument.
      resolve(args[0]);
    };
    emitter.on(eventName, onEvent);
    if (watchExit) emitter.on('exit', onExit);
  });
}

function pidIsAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // ESRCH = no such process; anything else (EPERM) means a process is still there.
    return error?.code !== 'ESRCH';
  }
}

function echoes(adapter, token) {
  return waitForEvent(adapter._events, 'data', (chunk) => String(chunk).includes(token));
}

// One stalled pool, handed from boot A to boot B the way a primary restart does it, with server.js's
// supervisor wiring rebuilt on top of the adopter. Returns everything a test needs to assert the
// evacuation; all children are cleaned up in the test's own after().
async function stalledPoolAdoptedBySupervisor(t, { handoffOpts = {}, capTripped = false } = {}) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-wp3-evac-'));
  const managers = [];
  const extraPids = []; // pool/successor pids to SIGKILL at teardown
  const catPids = [];
  // Disarm the hang gate BEFORE this fixture's pool exists, so its fs is healthy until this fixture
  // arms it -- and so a previous test's arm file can never pre-wedge this pool at boot.
  fs.rmSync(ARM_FILE, { force: true });
  const fx = {
    snapshots: [], // every snapshot the manager's onThreadpoolReport hook saw
    frameFunnel: { calls: [] }, // every { hostId, type, state } that reached the manager's frame funnel
    evacuations: [], // { hostId, verdict, outcome }
    failures: [], // anything an evacuation rejected with
    diagnostics: [],
    logs: [],
    reviveCalls: { read: 0, record: 0, shutdown: 0 },
    catPidsBySession: new Map(), // sessionId -> boot A's /bin/cat pid (must be unchanged after the handoff)
    extraPids,
    catPids,
    dataDir,
  };
  t.after(async () => {
    for (const manager of managers) {
      try { await manager.terminateAll(); } catch { /* expected: teardown is best-effort */ }
    }
    for (const pid of extraPids) { try { sigkillSessionHost(pid); } catch { /* expected: already gone */ } }
    for (const pid of catPids) { try { process.kill(pid, 'SIGKILL'); } catch { /* expected: already gone */ } } // host-kill: cat pids are the sessions' /bin/cat PTY pids, not forked session hosts
    await fs.promises.rm(dataDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }).catch(() => {});
  });

  const stamp = Date.now();
  const sessionIds = [1, 2, 3].map((n) => `wp3-evac-${stamp}-${n}`);

  // ---- boot A: the real pool, patched but not yet armed (its child inherits the NODE_OPTIONS
  // preload and the arm-gate path; the fixture arms the wedge once boot B has adopted it) ----
  const managerA = createSessionHostManager({ usePool: true, poolPath: POOL_PATH, dataDir, logger: QUIET, serverBootId: 'boot-evac-a' });
  managers.push(managerA);
  const hostsA = sessionIds.map((sessionId) => managerA.createPty({ sessionId, cmd: '/bin/cat', args: [], cwd: '/tmp', env: sessionEnv, cols: 40, rows: 8 }));
  await Promise.all(hostsA.map((host) => waitForEvent(host._events, 'started', () => true)));
  await waitFor(() => (managerA._poolTransport === 'socket' && !managerA._poolSocketConn?.destroyed ? true : null), { label: 'pool control flip' });
  const oldPoolPid = managerA._poolPid();
  extraPids.push(oldPoolPid);
  const oldPoolChild = managerA._poolChild;
  const exitCode = new Promise((resolve) => oldPoolChild.once('exit', (code) => resolve(code)));

  // The pool is HEALTHY here: no host-threadpool frame has been emitted (the monitor's state starts
  // at 'ok' and it only ever frames on a transition), so the wedge below is what produces the one
  // frame this test cares about -- after the adopter is the active control connection.

  // A restart hands the pool to the next boot instead of killing it (the original incident sequence).
  const record = await waitFor(async () => (await listHostRecords(dataDir)).find((r) => r.pid === oldPoolPid) || null, { intervalMs: 50, label: 'pool registry record' });
  const catPidsBeforeRestart = new Map(hostsA.map((host) => [host.sessionId, host.pid]));
  await managerA.terminateAll({ intent: 'restart' });
  fx.hostId = record.hostId;
  fx.record = record;
  fx.catPidsBySession = catPidsBeforeRestart;

  // ---- boot B: the supervisor (server.js's wiring, rebuilt on the adopter) ----
  const hostHealth = createHostHealthLedger({
    // The armed-timer half of the escalation.
    onEvacuate: (v) => evacuateSafe(v),
    log: (line) => fx.logs.push(line),
  });
  const manager = createSessionHostManager({
    usePool: true, poolPath: POOL_PATH, dataDir, logger: QUIET, serverBootId: 'boot-evac-b',
    // adoptDialTimeoutMs is left at the manager's own PRODUCTION default (ADOPT_DIAL_TIMEOUT_MS,
    // 3 s): it bounds every redial attempt lib/adopted-host-redial.js makes once this host dies, so
    // raising it here would turn the 5-attempt redial ladder into a 22-minute wait. The adoption dial
    // itself gets the file's hang guard through dialHostState's own timeoutMs instead -- that one is
    // a single handshake against a LIVE host, which is the case the hang guard is for.
    // The live half of the escalation, exactly server.js's shape.
    onThreadpoolReport: (snapshot) => {
      fx.snapshots.push(snapshot);
      const v = hostHealth.recordThreadpool(snapshot && snapshot.hostId, snapshot);
      if (v) evacuateSafe(v);
    },
  });
  managers.push(manager);
  fx.manager = manager;
  fx.managerA = managerA;
  fx.hostHealth = hostHealth;

  // Ingress witness: an own-property spy that shadows the prototype method, so a frame arriving on
  // the adopted host's control connection (_routeAdoptedFrame -> this._handleThreadpoolFrame) is
  // recorded on its way to the production implementation. Nothing in this file calls the method.
  const realHandleThreadpoolFrame = manager._handleThreadpoolFrame;
  manager._handleThreadpoolFrame = function spiedHandleThreadpoolFrame(hostId, msg) {
    fx.frameFunnel.calls.push({ hostId, type: msg?.type, state: msg?.state, pid: Number(msg?.pid) || null });
    return realHandleThreadpoolFrame.call(this, hostId, msg);
  };

  const reviveUnresponsiveHost = createReviveUnresponsiveHost({
    hostHealth,
    hostRecordForId: (id) => manager.hostRecordForId(id),
    readHostCrashes: async () => { fx.reviveCalls.read += 1; return []; }, // in-memory fake: no crash ledger on disk
    recordHostCrash: async () => { fx.reviveCalls.record += 1; },
    isCrashCapTripped: () => capTripped,
    shutdownHost: async (rec) => { fx.reviveCalls.shutdown += 1; sigkillSessionHost(rec.pid); },
    recordSessionDiagnostic: (sessionId, kind, details) => fx.diagnostics.push({ sessionId, kind, details }),
    log: (line) => fx.logs.push(line),
  });
  const evacuateStalledHost = createEvacuateStalledHost({
    manager,
    handoffHost, // the real orchestrator, unbound -- same call shape as server.js
    reviveUnresponsiveHost,
    recordSessionDiagnostic: (sessionId, kind, details) => fx.diagnostics.push({ sessionId, kind, details }),
    hostHealth,
    log: (line) => fx.logs.push(line),
    handoffOpts,
  });
  function evacuateSafe(v) {
    const p = evacuateStalledHost(v.hostId, v);
    p.then(
      (outcome) => fx.evacuations.push({ hostId: v.hostId, verdict: v, outcome }),
      (err) => fx.failures.push(err),
    );
    return p;
  }
  fx.evacuateStalledHost = evacuateStalledHost;

  const dialed = await manager.dialHostState(record, { timeoutMs: hangGuardMsFor(__filename) });
  assert.equal(dialed.ok, true, `dial must succeed (${dialed.reason})`);
  // The gate has not been armed yet: the pool must report a HEALTHY fs at adoption. Its hello also
  // makes this manager's connection the pool's activeControlConn, which is what routes the frame
  // the arming below produces (see FRAME INGRESS in the header).
  console.log(`[evacuation] adopted pool state.threadpool=${JSON.stringify(dialed.state.threadpool)}`);
  assert.equal(dialed.state.threadpool.state, 'ok', 'the pool is healthy when the adopter hello\'s it');
  const adopted = await manager.adoptHost({ record, preDialed: dialed, timeoutMs: hangGuardMsFor(__filename) });
  fx.dialed = dialed;
  fx.adapters = new Map([...adopted.adapters].map(([id, { adapter }]) => [id, adapter]));
  assert.deepEqual([...fx.adapters.keys()].sort(), [...sessionIds].sort(), 'all three sessions were adopted');
  for (const [sessionId, adapter] of fx.adapters) {
    assert.equal(adapter.pid, fx.catPidsBySession.get(sessionId), 'the adopted adapter reports the same /bin/cat pid');
    assert.ok(pidIsAlive(adapter.pid), `cat pid ${adapter.pid} survived the restart`);
    catPids.push(adapter.pid);
  }
  assert.deepEqual(fx.frameFunnel.calls, [], 'no host-threadpool frame has reached the manager while the pool was healthy');

  // Arm the wedge: the pool's next probe (probeIntervalMs 5 s) never calls back, its probe deadline
  // (probeDeadlineMs 3 s) fires, the monitor flips 'ok' -> 'stalled' and emits its transition frame
  // to activeControlConn -- the adopter's connection -- and to its IPC channel, which is still the
  // test process's (boot A's manager). Both copies are the same frame; the IPC one is the evidence
  // that the POOL really emitted it, the funnel spy is the evidence that it arrived over the socket.
  fs.writeFileSync(ARM_FILE, String(Date.now()));
  const stalledFrame = await waitForEvent(oldPoolChild, 'message', (msg) => msg?.type === 'host-threadpool' && msg.state === 'stalled');
  fx.stalledFrame = stalledFrame;
  fx.firstStalledAt = Date.now();
  fx.oldPoolPid = oldPoolPid;
  fx.exitCode = exitCode;
  console.log(`[evacuation] real stalled frame off the pool's own IPC channel: pid=${stalledFrame.pid} state=${stalledFrame.state} pendingRequests=${stalledFrame.pendingRequests} oldestPendingMs=${stalledFrame.oldestPendingMs} requestsPerMin=${stalledFrame.requestsPerMin}`);
  return fx;
}

async function waitForEvacuation(fx) {
  await waitFor(() => (fx.evacuations.length || fx.failures.length ? true : null), { label: 'evacuation outcome' });
  assert.deepEqual(fx.failures, [], 'the evacuation promise must never reject');
  assert.equal(fx.evacuations.length, 1, 'exactly one evacuation per stall episode');
  return fx.evacuations[0];
}

// The SAME escalation, on the pool THIS manager forked -- no restart, no adoption step. This is the
// live 2026-11-08 shape (pool-77841, 24 sessions): the manager's own `_poolHostId`/`_poolSocketConn`
// slot, every adapter a plain pooled adapter (no `_hostId`, no `_adopted`, no `_socketConn`). Before
// `handoffHost` answered `no-control-connection` here and the fallback revive killed every agent.
//
//   own pool (this manager's fork) -> pool control socket -> _handlePoolMessage  [handoff branch]
//     -> handoffHost(manager, manager._poolHostId, {reason:'evacuate-threadpool'}) -> successor
//
// The manager's own frame funnel is spied directly (both `_handleThreadpoolFrame` and the handoff branch
// in `_handlePoolMessage`, plus the orchestrator's own `routeFrame` -- the manager holds the same
// module object), so the ingress hop is evidence rather than an assumption. Nothing here calls any of
// those methods itself.
async function stalledOwnPoolSupervised(t, { handoffOpts = {} } = {}) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-wp2-ownpool-evac-'));
  const managers = [];
  const extraPids = [];
  const catPids = [];
  fs.rmSync(ARM_FILE, { force: true }); // this fixture's pool boots with a healthy fs
  const fx = {
    snapshots: [], frameFunnel: { calls: [], poolTypes: [], routed: [] }, evacuations: [], failures: [],
    diagnostics: [], logs: [], reviveCalls: { read: 0, record: 0, shutdown: 0 },
    catPidsBySession: new Map(), extraPids, catPids, dataDir, hostHealth: null,
  };
  // The orchestrator's routeFrame is the manager's own handoff-frame sink (session-host-manager.js
  // holds this same module object): recording here proves an own-pool `handoff-*` frame was ROUTED,
  // not merely delivered and dropped.
  const realOrchestratorRouteFrame = orchestrator.routeFrame;
  orchestrator.routeFrame = function spiedRouteFrame(mgr, hostId, msg) {
    if (String(msg?.type || '').startsWith('handoff-')) fx.frameFunnel.routed.push({ hostId, type: msg.type });
    return realOrchestratorRouteFrame.call(this, mgr, hostId, msg);
  };
  t.after(async () => {
    orchestrator.routeFrame = realOrchestratorRouteFrame;
    for (const manager of managers) {
      try { await manager.terminateAll(); } catch { /* expected: teardown is best-effort */ }
    }
    for (const pid of extraPids) { try { sigkillSessionHost(pid); } catch { /* expected: already gone */ } }
    for (const pid of catPids) { try { process.kill(pid, 'SIGKILL'); } catch { /* expected: already gone */ } } // host-kill: cat pids are the sessions' /bin/cat PTY pids, not forked session hosts
    await fs.promises.rm(dataDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }).catch(() => {});
  });

  const hostHealth = createHostHealthLedger({ onEvacuate: (v) => evacuateSafe(v), log: (line) => fx.logs.push(line) });
  fx.hostHealth = hostHealth;
  const manager = createSessionHostManager({
    usePool: true, poolPath: POOL_PATH, dataDir, logger: QUIET, serverBootId: 'boot-evac-ownpool',
    // server.js's live half, exactly its shape: the manager's own frame hook feeds the ledger.
    onThreadpoolReport: (snapshot) => {
      fx.snapshots.push(snapshot);
      const v = hostHealth.recordThreadpool(snapshot && snapshot.hostId, snapshot);
      if (v) evacuateSafe(v);
    },
  });
  managers.push(manager);
  fx.manager = manager;

  const realHandleThreadpoolFrame = manager._handleThreadpoolFrame;
  manager._handleThreadpoolFrame = function spiedHandleThreadpoolFrame(hostId, msg) {
    fx.frameFunnel.calls.push({ hostId, type: msg?.type, state: msg?.state, pid: Number(msg?.pid) || null });
    return realHandleThreadpoolFrame.call(this, hostId, msg);
  };
  // Ingress witness: every frame the manager's OWN pool handler sees, recorded before either
  // the handoff branch or the old drop could act on it.
  const realHandlePoolMessage = manager._handlePoolMessage;
  manager._handlePoolMessage = function spiedHandlePoolMessage(msg, sourceChild) {
    const type = String(msg?.type || '');
    if (type.startsWith('handoff-')) fx.frameFunnel.poolTypes.push(type);
    return realHandlePoolMessage.call(this, msg, sourceChild);
  };

  const reviveUnresponsiveHost = createReviveUnresponsiveHost({
    hostHealth,
    hostRecordForId: (id) => manager.hostRecordForId(id),
    readHostCrashes: async () => { fx.reviveCalls.read += 1; return []; },
    recordHostCrash: async () => { fx.reviveCalls.record += 1; },
    isCrashCapTripped: () => false,
    shutdownHost: async (rec) => { fx.reviveCalls.shutdown += 1; sigkillSessionHost(rec.pid); },
    recordSessionDiagnostic: (sessionId, kind, details) => fx.diagnostics.push({ sessionId, kind, details }),
    log: (line) => fx.logs.push(line),
  });
  const evacuateStalledHost = createEvacuateStalledHost({
    manager,
    handoffHost, // the real orchestrator, unbound -- same call shape as server.js
    reviveUnresponsiveHost,
    recordSessionDiagnostic: (sessionId, kind, details) => fx.diagnostics.push({ sessionId, kind, details }),
    hostHealth,
    log: (line) => fx.logs.push(line),
    handoffOpts,
  });
  function evacuateSafe(v) {
    const p = evacuateStalledHost(v.hostId, v);
    p.then(
      (outcome) => fx.evacuations.push({ hostId: v.hostId, verdict: v, outcome }),
      (err) => fx.failures.push(err),
    );
    return p;
  }
  fx.evacuateStalledHost = evacuateStalledHost;

  // The manager's OWN pool, forked by this boot (no restart/adopt step anywhere in this fixture).
  const stamp = Date.now();
  const sessionIds = [1, 2, 3].map((n) => `wp2-evac-${stamp}-${n}`);
  const hosts = sessionIds.map((sessionId) => manager.createPty({ sessionId, cmd: '/bin/cat', args: [], cwd: '/tmp', env: sessionEnv, cols: 40, rows: 8 }));
  await Promise.all(hosts.map((host) => waitForEvent(host._events, 'started', () => true)));
  await waitFor(() => (manager._poolTransport === 'socket' && !manager._poolSocketConn?.destroyed ? true : null), { label: 'own pool control flip' });
  fx.adapters = new Map(hosts.map((host) => [host.sessionId, host]));
  fx.oldPoolPid = manager._poolPid();
  extraPids.push(fx.oldPoolPid);
  const oldPoolChild = manager._poolChild;
  fx.exitCode = new Promise((resolve) => oldPoolChild.once('exit', (code) => resolve(code)));
  for (const host of hosts) {
    assert.equal(host._pooled, true);
    assert.equal(host._hostId, undefined, 'an own-pool adapter carries no _hostId');
    assert.equal(host._adopted, undefined, 'an own-pool adapter is not adopted');
    fx.catPidsBySession.set(host.sessionId, host.pid);
    catPids.push(host.pid);
  }
  assert.equal(manager._poolHostId, `pool-${fx.oldPoolPid}`, 'the manager\'s own pool slot');
  assert.deepEqual(fx.frameFunnel.poolTypes, [], 'no handoff frame has been seen while the pool is healthy');

  // Arm the wedge (the same gate the first evacuation case uses): the next probe never calls back, the monitor flips
  // 'ok' -> 'stalled' and emits its one transition frame to activeControlConn -- this manager.
  fs.writeFileSync(ARM_FILE, String(Date.now()));
  const stalledFrame = await waitForEvent(oldPoolChild, 'message', (msg) => msg?.type === 'host-threadpool' && msg.state === 'stalled');
  fx.stalledFrame = stalledFrame;
  fx.firstStalledAt = Date.now();
  console.log(`[own pool] ${manager._poolHostId} pid=${fx.oldPoolPid} wedged; real stalled frame off its IPC channel: oldestPendingMs=${stalledFrame.oldestPendingMs}`);
  return fx;
}

test('the hang helper strips its own --require token, so a handoff successor starts with a healthy fs', () => {
  // Proved directly: the token travels in NODE_OPTIONS, and lib/host-handoff.js's
  // spawnSuccessorHost spawns the successor with `env: process.env` -- i.e. with whatever this module
  // leaves behind. Without the strip the successor inherits the patched fs and the next stall relays
  // forever. The probe is a real node child (`-e`) that itself spawns a grandchild with the same env,
  // exactly like the successor spawn does.
  const probe = [
    "const { execFileSync } = require('node:child_process');",
    "const inner = \"process.stdout.write(JSON.stringify({ nodeOptions: process.env.NODE_OPTIONS ?? null, access: require('fs').access.name }))\";",
    "const out = execFileSync(process.execPath, ['-e', inner], { env: process.env, encoding: 'utf8' });",
    "process.stdout.write(JSON.stringify({ self: { nodeOptions: process.env.NODE_OPTIONS ?? null, access: require('fs').access.name }, successor: JSON.parse(out) }));",
  ].join('\n');
  const raw = execFileSync(resolveRealNode(), ['-e', probe], {
    encoding: 'utf8',
    env: { ...process.env, [NODE_OPTIONS_KEY]: `--max-old-space-size=4096 --require ${HANG_HELPER}` },
  });
  const seen = JSON.parse(raw);
  // The preload really did run in the probe child (its fs IS the patched one)...
  assert.equal(seen.self.access, 'hangingAccess');
  // ...and it cleared its own token, keeping every other NODE_OPTIONS entry.
  assert.equal(seen.self.nodeOptions, '--max-old-space-size=4096');
  // The process spawned from it -- the successor's exact env -- starts unpatched.
  assert.equal(seen.successor.nodeOptions, '--max-old-space-size=4096');
  assert.equal(seen.successor.access, 'access', 'the successor must NOT inherit the fs patch');
  console.log(`[hang helper] probe self=${JSON.stringify(seen.self)} successor=${JSON.stringify(seen.successor)}`);
});

test('the hang helper\'s arm gate forwards to the real fs until the sentinel exists', () => {
  // The mechanism every evacuation case depends on (see FRAME INGRESS in the header): with
  // CTM_TEST_HANG_ARM_FILE naming an absent file the patched entry points must behave EXACTLY like
  // the real ones -- otherwise the pool would be wedged from boot and the adopter would miss the
  // transition frame -- and must hang the instant the sentinel appears. Proved against a real node
  // child, no pool involved.
  const gate = path.join(ARM_DIR, 'gate');
  fs.rmSync(gate, { force: true });
  const probeScript = [
    "const fs = require('fs');",
    "const probePath = process.argv[1];",
    "let decided = false;",
    "const timer = setTimeout(() => { decided = true; process.stdout.write(JSON.stringify({ result: 'hung', accessName: fs.access.name })); process.exit(0); }, 400);",
    "fs.access(probePath, () => { if (decided) return; decided = true; clearTimeout(timer); process.stdout.write(JSON.stringify({ result: 'callback', accessName: fs.access.name })); process.exit(0); });",
  ].join('\n');
  const runProbe = () => JSON.parse(execFileSync(resolveRealNode(), ['-e', probeScript, HANG_HELPER], {
    encoding: 'utf8',
    env: { ...process.env, [NODE_OPTIONS_KEY]: `--require ${HANG_HELPER}`, [ARM_FILE_KEY]: gate },
  }));
  const unarmed = runProbe();
  assert.equal(unarmed.accessName, 'hangingAccess', 'the helper is still the one preloaded');
  assert.equal(unarmed.result, 'callback', 'an un-armed gate must reach the real fs');
  fs.writeFileSync(gate, String(Date.now()));
  const armed = runProbe();
  assert.equal(armed.result, 'hung', 'an armed gate must never call back');
  console.log(`[hang helper gate] unarmed=${JSON.stringify(unarmed)} armed=${JSON.stringify(armed)}`);
});

test('a stalled pool is evacuated by handoff -- sessions, pids and input survive; the old pool exits 90', async (t) => {
  const fx = await stalledPoolAdoptedBySupervisor(t);
  const originalHostId = fx.hostId;

  // The supervisor's live half, wired exactly like server.js: the frame the REAL pool emitted over
  // its adopter's control connection reached the manager's funnel and its onThreadpoolReport hook,
  // which feeds the readiness ledger -- whose ONE stall episode fires ONE evacuation (the 30 s
  // armed-timer rule: this pool's own frame reports oldestPendingMs from a pool with no tracked
  // threadpool op in flight, so only the episode clock can escalate it).
  await waitFor(() => (fx.snapshots.length ? true : null), { label: 'manager-side stalled frame' });
  // The adopter never forked a pool of its own (it has no sessions of its own), so its IPC channel
  // is not a possible source for this frame: the ONLY route into the manager's funnel is the adopted
  // host's control connection (lib/session-host-manager.js's _routeAdoptedFrame onFrame).
  assert.ok(!fx.manager._poolChild, 'the adopter forked no pool -- the frame can only have come over the adopted host\'s connection');
  assert.deepEqual(fx.frameFunnel.calls, [{ hostId: originalHostId, type: 'host-threadpool', state: 'stalled', pid: fx.stalledFrame.pid }],
    'the frame arrived over the adopted host\'s connection, addressed to the adopted hostId');
  assert.equal(fx.snapshots[0].hostId, originalHostId);
  assert.equal(fx.snapshots[0].state, 'stalled');
  assert.equal(fx.snapshots[0].pid, fx.stalledFrame.pid);

  const { outcome, verdict } = await waitForEvacuation(fx);
  // The 45 s bound is evidence, not an assertion: tools/test-timing-lint.js's TM-2 forbids a test
  // bounding a duration it measured, and the wait above is already bounded by the file's hang guard.
  console.log(`[evacuation] outcome=${outcome} action=${verdict.action} oldestPendingMs=${verdict.oldestPendingMs} stalledForMs=${verdict.stalledForMs} sinceFirstStalledFrameMs=${Date.now() - fx.firstStalledAt} (bound 45000)`);
  assert.equal(outcome, 'evacuated');
  assert.equal(verdict.action, 'evacuate');
  assert.equal(verdict.hostId, originalHostId);

  // The successor: recorded in the registry with the old host as its predecessor.
  const successor = await waitFor(async () => (await listHostRecords(fx.dataDir)).find((r) => r.predecessorHostId === originalHostId) || null,
    { intervalMs: 50, label: 'successor registry record' });
  fx.extraPids.push(successor.pid);
  assert.notEqual(successor.hostId, originalHostId, 'the successor is a new hostId');
  console.log(`[evacuation] hostId=${originalHostId} -> successorHostId=${successor.hostId} successorPid=${successor.pid} oldPoolPid=${fx.oldPoolPid}`);

  for (const [sessionId, adapter] of fx.adapters) {
    assert.equal(adapter._hostId, successor.hostId, 'the adapter was re-pointed at the successor');
    assert.equal(fx.manager.hostIdForSession(sessionId), successor.hostId);
    assert.equal(adapter.pid, fx.catPidsBySession.get(sessionId), 'the CLI keeps the exact pid it had before the stall');
    assert.ok(pidIsAlive(adapter.pid), 'the CLI kept its pid and is alive');
  }
  for (const pid of fx.catPids) assert.ok(pidIsAlive(pid), `cat pid ${pid} survived the evacuation`);

  // Input still reaches the agents: a write through each adapter echoes through the successor.
  for (const [sessionId, adapter] of fx.adapters) {
    const token = `wp3-after-${sessionId.slice(-1)}-${Date.now()}`;
    const echoed = echoes(adapter, token);
    adapter.write(`${token}\n`);
    assert.ok(String(await echoed).includes(token), `input echoes through the successor for ${sessionId}`);
  }

  // The old pool is gone, by the handoff's own terminal code.
  assert.equal(await fx.exitCode, HOST_HANDOFF_EXIT_CODE, 'the old pool exits 90 after the release');
  assert.equal(pidIsAlive(fx.oldPoolPid), false, 'the old pool process is gone');
});

test('a forced successor failure revives instead -- crash ledger consulted, pool killed, sessions exit', async (t) => {
  const successorPids = [];
  const fx = await stalledPoolAdoptedBySupervisor(t, {
    // The orchestrator's own test seam, reached after the old host spawned the successor and before
    // the release: nothing was re-pointed, so the abort path runs and the handoff fails.
    handoffOpts: { onSpawned: (spawned) => { successorPids.push(spawned.successorPid); throw new Error('forced: successor rejected by the test seam'); } },
  });
  fx.extraPids.push(...successorPids);
  const exits = [];
  for (const [sessionId, adapter] of fx.adapters) adapter.onExit((event) => exits.push({ sessionId, ...event }));

  // The same real frame as the first case (its own pool, its own wedge): state 'stalled' with the pool
  // reporting no tracked threadpool op, so the escalation comes from the ledger's 30 s armed-timer
  // rule -- the immediate rule (oldestPendingMs >= 30 s) is unit level in
  // tests/host-health-ledger.test.js and is deliberately NOT faked in here.
  await waitFor(() => (fx.snapshots.length ? true : null), { label: 'manager-side stalled frame' });
  const { outcome, verdict } = await waitForEvacuation(fx);
  console.log(`[evacuation, capped redial] outcome=${outcome} oldestPendingMs=${verdict.oldestPendingMs} stalledForMs=${verdict.stalledForMs} reviveCalls=${JSON.stringify(fx.reviveCalls)} successorPids=${successorPids.join(',')}`);
  assert.equal(outcome, 'revived');
  assert.equal(verdict.action, 'evacuate');
  assert.equal(verdict.hostId, fx.hostId);
  assert.equal(verdict.oldestPendingMs, 0, 'the pool reports no tracked threadpool op -- this is the armed-timer rule');

  // The revive's crash-cap collaborators were consulted, in order, and it killed the host.
  assert.deepEqual(fx.reviveCalls, { read: 1, record: 1, shutdown: 1 });
  await waitFor(() => (pidIsAlive(fx.oldPoolPid) ? null : true), { label: 'old pool killed by the revive path' });
  assert.equal(pidIsAlive(fx.oldPoolPid), false);

  // Its sessions take the adopted host's ONE terminal path (lib/adopted-host-redial.js): the redial
  // ladder runs out (5 attempts, 0/1/2/4/8 s of backoff, each dial bounded by the manager's OWN
  // production dial budget -- see the fixture's adoptDialTimeoutMs note) and every adapter exits as
  // hostClosed.
  await waitFor(() => (exits.length === fx.adapters.size ? true : null), { label: 'sessions exit after the host death' });
  assert.equal(fx.manager.hosts.size, 0, 'no session is left routed to the dead host');
  for (const event of exits) {
    assert.equal(event.hostClosed, true);
    assert.equal(event.reason, 'adopted-redial-exhausted');
  }
  assert.equal(fx.diagnostics.filter((d) => d.kind === 'host-unresponsive').length, fx.adapters.size);
  assert.equal(fx.diagnostics.filter((d) => d.kind === 'host-evacuate').length, fx.adapters.size);
  assert.deepEqual(fx.diagnostics.filter((d) => d.kind === 'host-evacuate').map((d) => d.details.outcome), ['revived', 'revived', 'revived']);
});

test('a tripped crash cap reports capped and kills nothing', async (t) => {
  // Same forced-failure seam as the test above: with a working successor the outcome would be
  // 'evacuated' and the crash cap would never be consulted at all.
  const successorPids = [];
  const fx = await stalledPoolAdoptedBySupervisor(t, {
    capTripped: true,
    handoffOpts: { onSpawned: (spawned) => { successorPids.push(spawned.successorPid); throw new Error('forced: successor rejected by the test seam'); } },
  });
  fx.extraPids.push(...successorPids);
  await waitFor(() => (fx.snapshots.length ? true : null), { label: 'manager-side stalled frame' });
  const { outcome } = await waitForEvacuation(fx);
  console.log(`[evacuation capped] outcome=${outcome} reviveCalls=${JSON.stringify(fx.reviveCalls)} poolAlive=${pidIsAlive(fx.oldPoolPid)}`);
  assert.equal(outcome, 'capped');
  assert.equal(fx.reviveCalls.read, 1, 'the crash ledger is still read first');
  assert.equal(fx.reviveCalls.record, 0, 'a capped host records no death');
  assert.equal(fx.reviveCalls.shutdown, 0, 'a capped host is never killed');
  assert.equal(pidIsAlive(fx.oldPoolPid), true, 'the pool is still alive');
  assert.equal(fx.manager.hosts.size, fx.adapters.size, 'its sessions are still routed');
  assert.equal(fx.hostHealth.verdict(fx.hostId), 'unresponsive-capped');
});

test('a stalled OWN pool is evacuated by handoff -- no restart, pids and input survive, the old pool exits 90, and the slot is released for a fresh pool', async (t) => {
  const fx = await stalledOwnPoolSupervised(t);
  const originalHostId = fx.manager._poolHostId;

  // The supervisor's live half (server.js's exact wiring): the frame the pool emitted reached the
  // manager's frame funnel through its OWN pool handler and its onThreadpoolReport hook, attributed
  // to THIS manager's own pool hostId -- the id the verdict carries.
  await waitFor(() => (fx.snapshots.length ? true : null), { label: 'manager-side stalled frame' });
  assert.deepEqual(fx.frameFunnel.calls, [{ hostId: originalHostId, type: 'host-threadpool', state: 'stalled', pid: fx.oldPoolPid }],
    'the own pool\'s frame reached the manager\'s funnel, addressed to this manager\'s own pool hostId');
  assert.equal(fx.snapshots[0].hostId, originalHostId);
  assert.equal(fx.snapshots[0].state, 'stalled');

  const { outcome, verdict } = await waitForEvacuation(fx);
  // The 45 s bound is evidence, not an assertion: tools/test-timing-lint.js's TM-2 forbids a test
  // bounding a duration it measured, and the wait above is already bounded by the file's hang guard
  // (135 s for an integration file). The escalation itself is the ledger's 30 s armed-timer rule.
  console.log(`[own-pool evacuation] outcome=${outcome} action=${verdict.action} hostId=${verdict.hostId} oldestPendingMs=${verdict.oldestPendingMs} sinceFirstStalledFrameMs=${Date.now() - fx.firstStalledAt} (bound 45000)`);
  assert.equal(outcome, 'evacuated', 'an own pool is handed off, never killed (before this fix a revive killed every agent)');
  assert.equal(verdict.action, 'evacuate');
  assert.equal(verdict.hostId, originalHostId);

  // Ingress proof: the own pool's `handoff-spawned` / `handoff-ack` replies were ROUTED by
  // lib/session-host-manager.js's own-pool branch (the spied _handlePoolMessage saw them arrive, the
  // spied orchestrator routeFrame saw them delivered). Without that branch the handoff would have
  // timed out and the outcome above would have been 'revived'.
  assert.ok(fx.frameFunnel.poolTypes.includes('handoff-spawned'), `the own pool's replies reach _handlePoolMessage (${fx.frameFunnel.poolTypes.join(',')})`);
  assert.ok(fx.frameFunnel.poolTypes.includes('handoff-ack'), 'the release was acknowledged by the own pool');
  assert.deepEqual([...new Set(fx.frameFunnel.routed.map((f) => f.hostId))], [originalHostId], 'every handoff frame was routed under the pool\'s own hostId');
  assert.deepEqual([...new Set(fx.frameFunnel.routed.map((f) => f.type))].sort(), ['handoff-ack', 'handoff-spawned']);

  // The successor: a pool-kind host recorded with the old pool as its predecessor.
  const successor = await waitFor(async () => (await listHostRecords(fx.dataDir)).find((r) => r.predecessorHostId === originalHostId) || null,
    { intervalMs: 50, label: 'successor registry record' });
  fx.extraPids.push(successor.pid);
  assert.notEqual(successor.hostId, originalHostId, 'the successor is a new hostId');
  assert.equal(successor.kind, 'pool');
  console.log(`[own-pool evacuation] hostId=${originalHostId} -> successorHostId=${successor.hostId} successorPid=${successor.pid} oldPoolPid=${fx.oldPoolPid}`);

  for (const [sessionId, adapter] of fx.adapters) {
    assert.equal(adapter._hostId, successor.hostId, 'the own-pool adapter was re-pointed at the successor');
    assert.equal(adapter._adopted, true, 'it is now an adopted adapter');
    assert.equal(fx.manager.hostIdForSession(sessionId), successor.hostId);
    assert.equal(adapter.pid, fx.catPidsBySession.get(sessionId), 'the CLI keeps the exact pid it had before the stall');
    assert.ok(pidIsAlive(adapter.pid), 'the CLI kept its pid and is alive');
  }
  for (const pid of fx.catPids) assert.ok(pidIsAlive(pid), `cat pid ${pid} survived the evacuation`);

  // Input still reaches the agents: a write through each re-pointed adapter echoes through the
  // successor. This is the own-pool `_post` question -- before adoption it went through the manager's
  // pool slot (the prototype's `_pooled` branch), after adoption through the per-instance override
  // adoptHost installs for the successor's connection. Both are exercised here.
  for (const [sessionId, adapter] of fx.adapters) {
    const token = `wp2-after-${sessionId.slice(-1)}-${Date.now()}`;
    const echoed = echoes(adapter, token);
    adapter.write(`${token}\n`);
    assert.ok(String(await echoed).includes(token), `input echoes through the successor for ${sessionId}`);
  }

  // The old pool is gone, by the handoff's own terminal code.
  assert.equal(await fx.exitCode, HOST_HANDOFF_EXIT_CODE, 'the old pool exits 90 after the release');
  await waitFor(() => (pidIsAlive(fx.oldPoolPid) ? null : true), { label: 'old pool gone' });
  assert.equal(pidIsAlive(fx.oldPoolPid), false, 'the old pool process is gone');

  // The pool slot is released by the exit-90 handler -- NOT by the handoff (the slot is never
  // transferred to the successor). That is why no releaseOwnPoolSlot call is needed on the ok path.
  await waitFor(() => (fx.manager._poolChild ? null : true), { label: 'pool slot released' });
  assert.equal(fx.manager._poolChild, null, 'the exiting pool\'s handler released the slot');
  assert.equal(fx.manager._poolHostId, '', 'and cleared the pool hostId');
  assert.equal(fx.manager._poolSocketConn, null, 'and dropped the pool control connection');

  // ...and a new session create works on a FRESH pool (a new fork, a new hostId, a new pid).
  const freshSessionId = `wp2-evac-fresh-${Date.now()}`;
  const fresh = fx.manager.createPty({ sessionId: freshSessionId, cmd: '/bin/cat', args: [], cwd: '/tmp', env: sessionEnv, cols: 40, rows: 8 });
  await waitForEvent(fresh._events, 'started', () => true);
  fx.catPids.push(fresh.pid);
  await waitFor(() => (fx.manager._poolHostId && fx.manager._poolHostId !== originalHostId ? true : null), { label: 'fresh pool hostId' });
  const freshPoolPid = fx.manager._poolPid();
  fx.extraPids.push(freshPoolPid);
  assert.notEqual(freshPoolPid, fx.oldPoolPid, 'a genuinely new pool process');
  assert.equal(fresh._pooled, true);
  assert.equal(fresh._hostId, undefined, 'the new session is routed through the fresh pool slot, not the successor');
  const freshToken = `wp2-fresh-${Date.now()}`;
  const freshEcho = echoes(fresh, freshToken);
  fresh.write(`${freshToken}\n`);
  assert.ok(String(await freshEcho).includes(freshToken), 'the fresh pool serves its new session');
  console.log(`[own-pool evacuation] fresh pool ${fx.manager._poolHostId} pid=${freshPoolPid} serves ${freshSessionId} (old pool pid ${fx.oldPoolPid})`);
});

test('a forced own-pool successor failure revives instead -- crash ledger consulted, the pool is killed', async (t) => {
  const successorPids = [];
  const fx = await stalledOwnPoolSupervised(t, {
    // The orchestrator's own test seam, reached after the OLD POOL spawned the successor and before
    // the release: nothing was re-pointed, so the abort path runs and the handoff fails -- the same
    // seam the capped-redial case uses, now on this manager's OWN pool.
    handoffOpts: { onSpawned: (spawned) => { successorPids.push(spawned.successorPid); throw new Error('forced: own-pool successor rejected by the test seam'); } },
  });
  fx.extraPids.push(...successorPids);
  const exits = [];
  for (const [sessionId, adapter] of fx.adapters) adapter.onExit((event) => exits.push({ sessionId, ...event }));

  await waitFor(() => (fx.snapshots.length ? true : null), { label: 'manager-side stalled frame' });
  const { outcome, verdict } = await waitForEvacuation(fx);
  console.log(`[own-pool abort] outcome=${outcome} oldestPendingMs=${verdict.oldestPendingMs} reviveCalls=${JSON.stringify(fx.reviveCalls)} successorPids=${successorPids.join(',')}`);
  assert.equal(outcome, 'revived', 'a failed handoff still falls through to the revive path');
  assert.equal(verdict.action, 'evacuate');
  assert.equal(verdict.hostId, `pool-${fx.oldPoolPid}`, 'the verdict names this manager\'s OWN pool');

  // The revive's collaborators were consulted, in order, and it killed the wedged pool.
  assert.deepEqual(fx.reviveCalls, { read: 1, record: 1, shutdown: 1 });
  await waitFor(() => (pidIsAlive(fx.oldPoolPid) ? null : true), { label: 'own pool killed by the revive path' });
  assert.equal(pidIsAlive(fx.oldPoolPid), false);

  // Its sessions take the pool-exit path: every adapter is torn down (the abort restored their
  // own-pool shape, so the exiting pool's own handler owns them).
  await waitFor(() => (exits.length === fx.adapters.size ? true : null), { label: 'sessions exit after the pool death' });
  assert.equal(fx.manager.hosts.size, 0, 'no session is left routed to the dead pool');
  assert.equal(fx.diagnostics.filter((d) => d.kind === 'host-unresponsive').length, fx.adapters.size);
  assert.equal(fx.diagnostics.filter((d) => d.kind === 'host-evacuate').length, fx.adapters.size);
  assert.deepEqual(fx.diagnostics.filter((d) => d.kind === 'host-evacuate').map((d) => d.details.outcome), ['revived', 'revived', 'revived']);
});
