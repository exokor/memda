'use strict';

// the payoff: a NEW
// SessionHostManager instance (a fresh server boot, in production) reattaches to a
// still-alive host left lingering by a PREVIOUS manager instance (restart
// linger + intent-aware teardown), instead of respawning `claude --resume`.
// Real pool-child harness: manager A forks the actual
// workers/session-host-pool-process.js, lingers it via terminateAll({intent:
// 'restart'}), then manager B (simulating the next boot) discovers + adopts it
// over the real control socket -- no mocks of the host process itself.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const { createSessionHostManager } = require('../lib/session-host-manager');
const { listHostRecords, probeHostAlive } = require('../lib/host-registry');
// Shared poller: its only deadline is this file's hang guard, so a wait
// that never satisfies its condition still fails with its own label instead of a shortened
// literal passed off as a verdict.
const { waitFor } = require('../../../tools/wait-for');
const { sigkillSessionHost } = require('../tests/helpers/session-host-kill');
// the ONE converter the
// adoption block runs, asserted here at the adapter boundary the host state reply fills.
const { deriveAdoptedLaunchEnvironment } = require('../lib/adopted-launch-environment');

function tmpDataDir(prefix) {
  // Unix domain socket paths are length-capped (sun_path, ~104 bytes on macOS) --
  // see tests/host-socket-protocol.test.js's identical note. Use '/tmp' directly.
  return fs.mkdtempSync(path.join('/tmp', prefix));
}

// Resolves with the event's payload (or its argument list when it carried more than one).
// No test-side deadline: the wait ends on the event itself, bounded by the tier hang guard.
function waitForEvent(emitter, eventName, predicate = () => true) {
  const seen = [];
  const onEvent = (...args) => { seen.push(args); };
  emitter.on(eventName, onEvent);
  return waitFor(() => seen.find((args) => predicate(...args)), { intervalMs: 10, label: `${eventName} event` })
    .then((args) => (args.length > 1 ? args : args[0]))
    .finally(() => emitter.off(eventName, onEvent));
}

function pidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function waitForRegistryRecord(dataDir) {
  let records = [];
  await waitFor(async () => {
    records = await listHostRecords(dataDir);
    return records.length > 0;
  }, { intervalMs: 20, label: 'a host registry record to be written' });
  return records;
}

// the harness
// (start a real pool host, restart-intent teardown, adopt with a FRESH manager over the real control
// socket) factored out so the three launch-environment cases share one lifecycle, and so the process
// facts it learns mid-flight (pool pid) are always cleaned up even when an assertion throws first.
function adoptionHarness(dataDir) {
  const state = { dataDir, poolChildPid: null, ptyPid: null, managerB: null };
  state.spawnThenAdopt = async ({ sessionId, env, launchEnvironment }) => {
    const managerA = createSessionHostManager({ usePool: true, logger: { log() {}, warn() {} }, dataDir, serverBootId: 'boot-a' });
    const hostA = managerA.createPty({ sessionId, cmd: '/bin/cat', args: [], cwd: '/tmp', env, cols: 40, rows: 8, launchEnvironment });
    await waitForEvent(hostA._events, 'started');
    state.ptyPid = hostA.pid;
    // Same note as: manager A's own control-flip dial must settle before teardown, or a
    // not-yet-finished ladder can re-hello later and steal the worker's control connection.
    await waitFor(() => managerA._poolTransport === 'socket', { intervalMs: 20, label: 'manager A control flip to socket' });
    const records = await waitForRegistryRecord(dataDir);
    state.poolChildPid = records[0].pid;
    await managerA.terminateAll({ intent: 'restart' });
    assert.ok(pidAlive(state.poolChildPid), 'the pool host must survive a restart-intent terminateAll');
    state.managerB = createSessionHostManager({ usePool: true, logger: { log() {}, warn() {} }, dataDir, serverBootId: 'boot-b' });
    const { adapters } = await state.managerB.adoptHost({ record: records[0] });
    const entry = adapters.get(sessionId);
    assert.ok(entry, 'the host must hand back an adapter for the still-running session');
    return entry.adapter;
  };
  state.cleanup = async () => {
    if (state.managerB) await state.managerB.terminateAll().catch(() => {});
    if (state.poolChildPid && pidAlive(state.poolChildPid)) {
      try { sigkillSessionHost(state.poolChildPid); } catch { /* expected: already gone */ }
    }
    await fs.promises.rm(dataDir, { recursive: true, force: true }).catch(() => {});
  };
  return state;
}

// The legacy spawn shape: a lead-reachable private environment, stamped by the RECEIPT only (no
// host-carried record) -- exactly what a pre-CTM wrote.
function legacySpawn({ sessionId, processGeneration, agent }) {
  const { modelExecutionRecipeForSpawn, applyModelExecutionRecipeToSpawnEnv } = require('../lib/session-create/provider-process');
  const recipe = modelExecutionRecipeForSpawn({ sessionId, processGeneration, agent,
    sourceEnvironmentReference: 'private-owner-required' });
  assert.ok(recipe, 'the spawn recipe must build');
  const env = applyModelExecutionRecipeToSpawnEnv(
    { ...process.env, CTM_MODEL_PROCESS_GENERATION: String(processGeneration) },
    recipe,
    { sessionId, processGeneration });
  return { recipe, env };
}

test('a fresh manager adopts a lingering pool host -- same PTY pid, real write/read round trip, registry ownership transfer', async () => {
  const dataDir = tmpDataDir('ctm-host-adoption-a-');
  const managerA = createSessionHostManager({
    usePool: true,
    logger: { log() {}, warn() {} },
    dataDir,
    serverBootId: 'boot-a',
  });
  const sessionId = `adopt-a-${Date.now()}`;
  let poolChildPid = null;
  let managerB = null;
  try {
    const hostA = managerA.createPty({
      sessionId,
      cmd: '/bin/cat',
      args: [],
      cwd: '/tmp',
      env: process.env,
      cols: 40,
      rows: 8,
    });
    await waitForEvent(hostA._events, 'started');
    const ptyPid = hostA.pid;
    assert.ok(ptyPid > 0);

    const recordsBefore = await waitForRegistryRecord(dataDir);
    assert.equal(recordsBefore.length, 1);
    assert.equal(recordsBefore[0].kind, 'pool');
    assert.equal(recordsBefore[0].serverBootId, 'boot-a');
    poolChildPid = recordsBefore[0].pid;
    assert.ok(pidAlive(poolChildPid));

    // Manager A's OWN control-flip dial (from _ensurePool, at fork time) must finish
    // before we tear it down -- in production the whole process exits with
    // terminateAll(), which kills any still-retrying dial ladder for free; this test
    // keeps manager A's JS object alive in the SAME process (there is no second real
    // process here), so a not-yet-settled dial can otherwise keep retrying in the
    // background and re-hello LATER, stealing the worker's "most recently hello'd"
    // control connection away from manager B's adopted one. Waiting for the real
    // flip first is what a real second-boot scenario gets for free.
    await waitFor(() => managerA._poolTransport === 'socket', { intervalMs: 20, label: 'manager A control flip to socket' });

    // Restart-intent teardown: manager A's process is "exiting" but the host lingers.
    await managerA.terminateAll({ intent: 'restart' });
    assert.ok(pidAlive(poolChildPid), 'pool child must survive a restart-intent terminateAll');

    // Next boot: a BRAND NEW manager instance, same dataDir, a NEW serverBootId --
    // this manager never forked the lingering pool child.
    managerB = createSessionHostManager({
      usePool: true,
      logger: { log() {}, warn() {} },
      dataDir,
      serverBootId: 'boot-b',
    });

    const records = await listHostRecords(dataDir);
    assert.equal(records.length, 1);
    const record = records[0];
    assert.equal(record.serverBootId, 'boot-a', 'record still tags the OLD boot before adoption');
    assert.ok(await probeHostAlive(record), 'the lingering host must probe alive before adoption');

    // adoptHost no longer pays a fixed ~1.5s wait for
    // 'snapshot' frames the production consumer never reads -- it resolves at the
    // host's 'state' reply.
    // The former `adoptMs < 1000` bound here was an elapsed-time verdict and is
    // deleted; its latency measurement now lives as a bench in
    // packages/ctm/tests-slow/slo-bench.test.js, which prints it and never
    // asserts it. The PROPERTY it stood for -- adoption completes on the 'state' reply and
    // never waits for a snapshot frame -- is proved structurally by the ' (structural)'
    // case below, which adopts from a fake host that answers 'hello' with a state frame and
    // then never sends anything else. The state assertions immediately below (adapter pid,
    // _headlessReady, hasLiveHeadless) are what this gate still verifies against a real pool
    // child.
    const { adapters } = await managerB.adoptHost({ record });
    assert.equal(adapters.size, 1);
    const { adapter } = adapters.get(sessionId);
    assert.ok(adapter, 'adoptHost must return an adapter for the still-running session');
    assert.equal(adapter.pid, ptyPid, 'adopted adapter must report the SAME PTY pid');
    assert.equal(adapter.hostPid, poolChildPid);
    assert.equal(adapter._pooled, true);
    assert.equal(managerB.hosts.get(sessionId), adapter, 'adopted adapter must be routed into the new manager\'s hosts map');
    assert.equal(adapter._headlessReady, true, 'the host state handshake must prove its embedded mirror exists');
    assert.equal(managerB.hasLiveHeadless(sessionId), true, 'a healthy adopted host owns both the PTY and its mirror');

    // Real write/read round trip through the ADOPTED adapter (manager B never
    // forked this process -- this exercises the takeover of pool-connection
    // state end to end, not just bookkeeping).
    const dataPromise = waitForEvent(adapter._events, 'data', (chunk) => chunk.includes('adopted-round-trip'));
    adapter.write('adopted-round-trip\n');
    const echoed = await dataPromise;
    assert.ok(echoed.includes('adopted-round-trip'));

    // Registry ownership transfer: the record now carries manager B's serverBootId.
    const afterAdopt = await waitFor(async () => {
      const list = await listHostRecords(dataDir);
      return list.length === 1 && list[0].serverBootId === 'boot-b';
    }, { intervalMs: 20, label: 'registry record rewritten with the new boot id' });
    assert.ok(afterAdopt, 'registry record must be rewritten with the NEW boot\'s serverBootId after adoption');

    // B kills the adopted session -- the real PTY dies through the SAME path a
    // spawned (non-adopted) pooled adapter's kill() uses. A pooled host PROCESS
    // outlives any single session it hosts by design (lib/session-host-exit-
    // policy.js's EMPTY_EXIT idle sweep, not an immediate per-session teardown --
    // matches today's behavior for a normal pooled adapter's kill(), not something
    // new to adoption), so "record cleaned" for a pooled session is a later, explicit
    // destroySession()/host-closed event, not an automatic side effect of kill().
    const exitPromise = waitForEvent(adapter._events, 'exit');
    adapter.kill();
    const exitEvent = await exitPromise;
    assert.ok(adapter.ptyClosed, 'the adopted adapter must observe its own PTY exit');
    assert.ok(pidAlive(poolChildPid), 'a pooled host process must survive its one session being killed');
    assert.ok(exitEvent, 'exit event must carry a payload');
  } finally {
    if (poolChildPid && pidAlive(poolChildPid)) {
      try { sigkillSessionHost(poolChildPid); } catch { /* expected: already gone */ }
    }
    await fs.promises.rm(dataDir, { recursive: true, force: true }).catch(() => {});
  }
});

// today's recurrence --
// a restart while a lead-model switch is pending -- is that a fresh CTM adopted a session whose private
// environment it could no longer reproduce. These three cases run the REAL host, the REAL restart-intent
// teardown and the REAL adoption, then derive the launch environment exactly as the adoption block does.
// The derivation is asserted AT THE ADAPTER BOUNDARY: `adapter.launchEnvironment` and
// `adapter.modelExecutionRecipe` are the two fields the host's state reply fills. This suite
// never boots server.js, so the `launch-env-adopted` diagnostic and the three session fields the
// adoption block writes are NOT reachable here.
test('(record): a host-carried record survives spawn -> restart -> adoption with its values, source host-record', async () => {
  const dataDir = tmpDataDir('ctm-host-adoption-le-record-');
  const sessionId = `adopt-le-record-${Date.now()}`;
  const captured = { rule: 2, state: 'captured', values: { FOO: 'x' }, reason: null };
  const fx = adoptionHarness(dataDir);
  try {
    const adapter = await fx.spawnThenAdopt({ sessionId, env: process.env, launchEnvironment: captured });
    assert.deepEqual(adapter.launchEnvironment, captured, 'the adopted adapter carries the record the spawn sent');
    const derived = deriveAdoptedLaunchEnvironment({
      launchEnvironment: adapter.launchEnvironment,
      modelStorageRoots: adapter.modelStorageRoots || {},
      recipe: adapter.modelExecutionRecipe || null,
      agentRole: 'lead',
      agentType: 'claude',
    });
    assert.equal(derived.state, 'captured');
    assert.equal(derived.overrides.FOO, 'x');
    assert.equal(derived.source, 'host-record');
  } finally { await fx.cleanup(); }
});

test('(legacy lead): a receipt-only private environment derives captured-empty / legacy-reinterpreted', async () => {
  const dataDir = tmpDataDir('ctm-host-adoption-le-legacy-lead-');
  const sessionId = `adopt-le-lead-${Date.now()}`;
  const fx = adoptionHarness(dataDir);
  try {
    const { recipe, env } = legacySpawn({ sessionId, processGeneration: 7, agent: 'claude' });
    const adapter = await fx.spawnThenAdopt({ sessionId, env, launchEnvironment: undefined });
    assert.equal(adapter.launchEnvironment, undefined, 'no record was sent, so the adopted adapter carries none');
    assert.deepEqual(adapter.modelExecutionRecipe, recipe, 'the adopted adapter carries the recipe the spawn env stamped');
    const derived = deriveAdoptedLaunchEnvironment({
      launchEnvironment: adapter.launchEnvironment,
      modelStorageRoots: adapter.modelStorageRoots || {},
      recipe: adapter.modelExecutionRecipe || null,
      agentRole: 'lead',
      agentType: 'claude',
    });
    assert.equal(derived.state, 'captured-empty');
    assert.equal(derived.source, 'legacy-reinterpreted');
    assert.equal(derived.fromRule, 1);
  } finally { await fx.cleanup(); }
});

test('(legacy worker): the same receipt for a worker derives unavailable / legacy_worker_private_env', async () => {
  const dataDir = tmpDataDir('ctm-host-adoption-le-legacy-worker-');
  const sessionId = `adopt-le-worker-${Date.now()}`;
  const fx = adoptionHarness(dataDir);
  try {
    const { env } = legacySpawn({ sessionId, processGeneration: 8, agent: 'claude' });
    const adapter = await fx.spawnThenAdopt({ sessionId, env, launchEnvironment: undefined });
    assert.equal(adapter.launchEnvironment, undefined, 'no record was sent, so the adopted adapter carries none');
    const derived = deriveAdoptedLaunchEnvironment({
      launchEnvironment: adapter.launchEnvironment,
      modelStorageRoots: adapter.modelStorageRoots || {},
      recipe: adapter.modelExecutionRecipe || null,
      agentRole: 'worker',
      agentType: 'claude',
    });
    assert.equal(derived.state, 'unavailable');
    assert.equal(derived.reason, 'legacy_worker_private_env');
    assert.equal(derived.source, 'legacy-worker');
  } finally { await fx.cleanup(); }
});

// Structural companion to the deleted `adoptMs < 1000` bound in above: the "adopt at the state reply" property: a real production host
// sends `state` and THEN one `snapshot` frame per session
// (workers/session-host-pool-process.js:519-531). The pre-dial waited for that
// snapshot, which is where its fixed ~1.5s cost came from. This case adopts from a fake
// host that answers `hello` with a valid state frame and then NEVER sends anything else --
// in particular no snapshot -- so adoptHost resolving here IS the property: adoption is
// settled by the state reply alone. No clock is read and no duration is bounded, so the
// proof cannot flake on a loaded host.
test('(structural): adoption is settled by the host\'s state reply alone -- no snapshot frame is awaited', async () => {
  const { encodeFrame, createFrameDecoder, PROTOCOL_VERSION, FLOOR_VERSION } = require('../lib/host-control-protocol');
  const net = require('node:net');
  const dataDir = tmpDataDir('ctm-host-adoption-struct-');
  const socketPath = path.join(dataDir, 'fake-host.sock');
  const sessionId = 'struct-state-only';
  const hostPid = 987654; // never signalled: this case only reads the record's pid
  const clientFrames = [];
  const server = net.createServer((conn) => {
    const decoder = createFrameDecoder({
      onFrame: (msg) => {
        clientFrames.push(msg.type);
        if (msg.type !== 'hello') return;
        conn.write(encodeFrame({
          type: 'state',
          protocolVersion: PROTOCOL_VERSION,
          floorVersion: FLOOR_VERSION,
          closureHash: 'structural-proof-host-closure',
          closureFiles: [],
          sessions: [{ sessionId, pid: hostPid, cols: 40, rows: 8, phase: 'running', headlessReady: true }],
        }));
        // ...and nothing else, ever: in particular no `snapshot` frame.
      },
      onError: () => conn.destroy(),
    });
    conn.on('data', (chunk) => decoder.push(chunk));
  });
  await new Promise((resolve) => server.listen(socketPath, resolve));
  const manager = createSessionHostManager({
    usePool: false,
    logger: { log() {}, warn() {} },
    dataDir,
    serverBootId: 'boot-structural',
  });
  let adopted = null;
  try {
    const { adapters } = await manager.adoptHost({
      record: { hostId: 'fake-state-only', kind: 'dedicated', pid: hostPid, socketPath },
    });
    assert.equal(adapters.size, 1, 'the state reply alone must be enough to adopt');
    const { adapter } = adapters.get(sessionId);
    adopted = adapter;
    assert.ok(adapter, 'adoptHost must return an adapter for the running session the state reply listed');
    assert.equal(adapter.pid, hostPid, 'the adapter pid comes from the state entry');
    assert.equal(manager.hosts.get(sessionId), adapter, 'the adopted adapter must be routed into the hosts map');
    assert.equal(adapter._headlessReady, true, 'headlessReady comes from the state entry, never from a snapshot frame');
    // `hello` is written strictly before the dial starts awaiting the state reply, so by the
    // time adoptHost resolves the client side of this connection has sent hello and nothing
    // else -- adoption issued no snapshot request, so no snapshot can be what settled it.
    assert.deepEqual(clientFrames, ['hello'], 'the dial must send hello only, never a snapshot request');
  } finally {
    if (adopted) {
      adopted.closed = true; // stop the conn 'close' handler from starting a background redial ladder
      try { adopted._socketConn?.destroy(); } catch { /* expected: already gone */ }
    }
    server.close();
    await fs.promises.rm(dataDir, { recursive: true, force: true }).catch(() => {});
  }
});

// adoptHost used to seize the
// manager's manager-global `_poolChild`/`_poolSocketConn`/`_poolTransport` slot
// unconditionally, which would silently orphan write routing for any session
// hosted by a FRESH pool the manager forked for itself (a real, reachable mixed
// eager+adopt restore scenario). An adopted host -- pooled or dedicated -- is a
// foreign process and must get its own routing entry instead.
test('an adopted pool host coexists with a live FRESH pool -- both round-trip, manager keeps its own pool slot', async () => {
  const dataDir = tmpDataDir('ctm-host-adoption-mixed-');
  const managerA = createSessionHostManager({
    usePool: true,
    logger: { log() {}, warn() {} },
    dataDir,
    serverBootId: 'boot-a',
  });
  const oldSessionId = `mixed-old-${Date.now()}`;
  let oldPoolChildPid = null;
  let managerB = null;
  let freshHost = null;
  try {
    const oldHostA = managerA.createPty({
      sessionId: oldSessionId,
      cmd: '/bin/cat',
      args: [],
      cwd: '/tmp',
      env: process.env,
      cols: 40,
      rows: 8,
    });
    await waitForEvent(oldHostA._events, 'started');
    const oldRecords = await waitForRegistryRecord(dataDir);
    oldPoolChildPid = oldRecords[0].pid;
    await waitFor(() => managerA._poolTransport === 'socket', { intervalMs: 20, label: 'manager A control flip to socket' });
    await managerA.terminateAll({ intent: 'restart' });
    assert.ok(pidAlive(oldPoolChildPid), 'the OLD pool child must survive a restart-intent terminateAll');

    // Next boot: manager B spawns its OWN fresh pool FIRST (a normal eager-restored
    // or newly-created session), before ever touching the lingering old host.
    managerB = createSessionHostManager({
      usePool: true,
      logger: { log() {}, warn() {} },
      dataDir,
      serverBootId: 'boot-b',
    });
    const freshSessionId = `mixed-fresh-${Date.now()}`;
    freshHost = managerB.createPty({
      sessionId: freshSessionId,
      cmd: '/bin/cat',
      args: [],
      cwd: '/tmp',
      env: process.env,
      cols: 40,
      rows: 8,
    });
    await waitForEvent(freshHost._events, 'started');
    // A faster adoptHost path (no more fixed
    // ~1.5s snapshot wait), which exposed a pre-existing test-harness-only race:
    // manager B's OWN pool fork-time dial ladder (_ensurePool's ipc->socket
    // control flip) used to have that ~1.5s window to finish in the background
    // before this test reached its final assertions; now it doesn't always. Wait
    // for the real flip first, same pattern already used for manager A above.
    await waitFor(() => managerB._poolTransport === 'socket', { intervalMs: 20, label: 'manager B control flip to socket' });
    const freshPoolChildBefore = managerB._poolChild;
    assert.ok(freshPoolChildBefore, 'manager B must have its own live pool child after spawning a fresh session');
    const freshPoolPidBefore = freshPoolChildBefore.pid;
    assert.notEqual(freshPoolPidBefore, oldPoolChildPid, 'the fresh pool must be a DIFFERENT process than the old lingering one');

    // NOW adopt the old lingering host -- this must not disturb the fresh pool.
    const oldRecordsNow = await listHostRecords(dataDir);
    const oldRecord = oldRecordsNow.find((r) => r.pid === oldPoolChildPid);
    assert.ok(oldRecord, 'the old lingering pool record must still be present');
    const adopted = (await managerB.adoptHost({ record: oldRecord })).adapters;
    const oldEntry = adopted.get(oldSessionId);
    assert.ok(oldEntry, 'the old session must be adopted');

    // Manager B's OWN pool slot must be completely untouched by the adoption.
    assert.equal(managerB._poolChild, freshPoolChildBefore, 'manager B\'s _poolChild must still be the FRESH pool, not clobbered by adoptHost');
    assert.equal(managerB._poolChild.pid, freshPoolPidBefore);

    // Both sessions round-trip write/read through their own, independent routes.
    const freshDataPromise = waitForEvent(freshHost._events, 'data', (c) => c.includes('fresh-round-trip'));
    freshHost.write('fresh-round-trip\n');
    assert.ok((await freshDataPromise).includes('fresh-round-trip'));

    const oldDataPromise = waitForEvent(oldEntry.adapter._events, 'data', (c) => c.includes('old-round-trip'));
    oldEntry.adapter.write('old-round-trip\n');
    assert.ok((await oldDataPromise).includes('old-round-trip'));

    // Re-check after both round trips -- the fresh pool slot must STILL be intact.
    assert.equal(managerB._poolChild, freshPoolChildBefore, 'manager B\'s pool slot must remain the fresh pool after the adopted session\'s own traffic');
    assert.equal(managerB._poolTransport, 'socket');
  } finally {
    if (oldPoolChildPid && pidAlive(oldPoolChildPid)) {
      try { sigkillSessionHost(oldPoolChildPid); } catch { /* expected: already gone */ }
    }
    if (managerB?._poolChild?.pid && pidAlive(managerB._poolChild.pid)) {
      try { sigkillSessionHost(managerB._poolChild.pid); } catch { /* expected: already gone */ }
    }
    await fs.promises.rm(dataDir, { recursive: true, force: true }).catch(() => {});
  }
});

test('(dedicated): a fresh manager adopts a lingering DEDICATED host over its own socket', async () => {
  const dataDir = tmpDataDir('ctm-host-adoption-ded-');
  const managerA = createSessionHostManager({
    usePool: false,
    logger: { log() {}, warn() {} },
    dataDir,
    serverBootId: 'boot-a',
  });
  const sessionId = `adopt-ded-${Date.now()}`;
  // the DEDICATED host (workers/session-host-process.js) carries the launch-environment
  // record in its `started` receipt and in its `state` reply too; nothing else asserted that path.
  const captured = { rule: 2, state: 'captured', values: { FOO: 'x' }, reason: null };
  let hostPid = null;
  try {
    const hostA = managerA.createPty({
      sessionId,
      cmd: '/bin/cat',
      args: [],
      cwd: '/tmp',
      env: process.env,
      cols: 40,
      rows: 8,
      launchEnvironment: captured,
    });
    await waitForEvent(hostA._events, 'started');
    assert.deepEqual(hostA.launchEnvironment, captured, 'the dedicated host started receipt carries the record');
    const ptyPid = hostA.pid;
    hostPid = hostA.hostPid;
    assert.ok(pidAlive(hostPid));
    await waitFor(() => hostA._transport === 'socket', { intervalMs: 20, label: 'dedicated host control flip to socket' });

    // The host's registry record is published by the adapter's `ready` handler through
    // `_writeHostRecordAsync` -- deliberately fire-and-forget (lib/session-host-manager.js:200-215), and
    // its latency is load-dependent: it awaits `stampHostRecordOwnership`'s `readProcessStartTime(pid)`
    // (a `ps` exec) before the atomic write. Measured 180-350 ms on a loaded host, which is far longer
    // than the ~20 ms between this point and the read below, so a direct read is a read of the record
    // BEFORE its own write committed (the recurring `0 !== 1` at the `records.length` assert). Wait for
    // the record to EXIST first, the same wait every other case in this file already uses, instead of
    // assuming the fire-and-forget write has landed.
    const recordsBeforeRestart = await waitForRegistryRecord(dataDir);
    assert.equal(recordsBeforeRestart.length, 1);
    assert.equal(recordsBeforeRestart[0].kind, 'dedicated');

    await hostA.terminate({ intent: 'restart' });
    assert.ok(pidAlive(hostPid), 'dedicated host process must survive a restart-intent terminate');

    const managerB = createSessionHostManager({
      usePool: false,
      logger: { log() {}, warn() {} },
      dataDir,
      serverBootId: 'boot-b',
    });
    // Same reason as the read above: the record is published by a fire-and-forget write, so a
    // direct `listHostRecords` can observe the registry before that write has committed (the
    // recurring `0 !== 1` at the `records.length` assert). Wait for the record to EXIST instead of
    // assuming the write has landed.
    const records = await waitForRegistryRecord(dataDir);
    assert.equal(records.length, 1);
    assert.equal(records[0].kind, 'dedicated');

    const { adapters } = await managerB.adoptHost({ record: records[0] });
    assert.equal(adapters.size, 1);
    const { adapter } = adapters.get(sessionId);
    assert.equal(adapter.pid, ptyPid);
    assert.equal(adapter._pooled, false);
    assert.equal(adapter._transport, 'socket');
    // the dedicated host's `state` reply is what puts the record back on the adopted adapter.
    assert.deepEqual(adapter.launchEnvironment, captured, 'the adopted adapter re-reads the record from the host state reply');

    const dataPromise = waitForEvent(adapter._events, 'data', (chunk) => chunk.includes('dedicated-round-trip'));
    adapter.write('dedicated-round-trip\n');
    const echoed = await dataPromise;
    assert.ok(echoed.includes('dedicated-round-trip'));

    // kill() tears down the PTY -- same contract as a normal (non-adopted) dedicated
    // adapter's kill(): the host process itself stays alive post-exit (it keeps the
    // embedded headless terminal available for one final serialize pass -- see
    // workers/session-host-process.js's ptyProcess.onExit comment) until an explicit
    // destroy message. Adoption changes nothing about that contract.
    const exitPromise = waitForEvent(adapter._events, 'exit');
    adapter.kill();
    await exitPromise;
    assert.ok(adapter.ptyClosed, 'the adopted adapter must observe its own PTY exit');
    assert.ok(pidAlive(hostPid), 'the dedicated host process stays alive post-PTY-exit until an explicit destroy');
  } finally {
    if (hostPid && pidAlive(hostPid)) {
      try { sigkillSessionHost(hostPid); } catch { /* expected: already gone */ }
    }
    await fs.promises.rm(dataDir, { recursive: true, force: true }).catch(() => {});
  }
});

test('adoptHost rejects cleanly when the socket is gone -- no throw, caller can fall through', async () => {
  const dataDir = tmpDataDir('ctm-host-adoption-fail-');
  const managerA = createSessionHostManager({
    usePool: true,
    logger: { log() {}, warn() {} },
    dataDir,
    serverBootId: 'boot-a',
  });
  const sessionId = `adopt-fail-${Date.now()}`;
  let poolChildPid = null;
  try {
    const hostA = managerA.createPty({
      sessionId,
      cmd: '/bin/cat',
      args: [],
      cwd: '/tmp',
      env: process.env,
      cols: 40,
      rows: 8,
    });
    await waitForEvent(hostA._events, 'started');
    const records = await waitForRegistryRecord(dataDir);
    poolChildPid = records[0].pid;
    await managerA.terminateAll({ intent: 'restart' });
    assert.ok(pidAlive(poolChildPid));

    // Unlink the live socket -- simulates a stale/removed transport (or a dial
    // racing a host that just died) without killing the process itself.
    await fs.promises.unlink(records[0].socketPath);

    const managerB = createSessionHostManager({
      usePool: true,
      logger: { log() {}, warn() {} },
      dataDir,
      serverBootId: 'boot-b',
    });

    // No shrunk production timeout: adoptHost falls back to its own dial budget
    // (lib/session-host-manager.js:255 `ADOPT_DIAL_TIMEOUT_MS = 3000`), which the missing
    // socket cannot beat -- the dial retries and fails on its own deadline.
    await assert.rejects(
      managerB.adoptHost({ record: records[0] }),
      /control socket (?:dial|handshake)/,
    );
    // Nothing in the new manager's routing table -- a clean, no-op failure.
    assert.equal(managerB.hosts.size, 0);
  } finally {
    if (poolChildPid && pidAlive(poolChildPid)) {
      try { sigkillSessionHost(poolChildPid); } catch { /* expected: already gone */ }
    }
    await fs.promises.rm(dataDir, { recursive: true, force: true }).catch(() => {});
  }
});

// protocol-version guard leg at the manager's dial layer --
// same guard probeHostAlive exercises in tests/host-registry.test.js, proved here
// through adoptHost's own dial path via a fake connect factory (no real process).
test('compatibility leg: adoptHost treats a state reply with no floorVersion/closureHash (pre-host) as a dial failure', async () => {
  const { encodeFrame, createFrameDecoder } = require('../lib/host-control-protocol');
  const net = require('node:net');
  const dataDir = tmpDataDir('ctm-host-adoption-protover-');
  const socketPath = path.join(dataDir, 'fake-host.sock');
  await fs.promises.mkdir(dataDir, { recursive: true });
  const server = net.createServer((conn) => {
    const decoder = createFrameDecoder({
      onFrame: (msg) => {
        // Deliberately no protocolVersion / floorVersion / closureHash in the reply.
        if (msg.type === 'hello') conn.write(encodeFrame({ type: 'state', sessions: [{ sessionId: 'x', pid: 1, cols: 40, rows: 8, phase: 'running' }] }));
      },
      onError: () => conn.destroy(),
    });
    conn.on('data', (chunk) => decoder.push(chunk));
  });
  await new Promise((resolve) => server.listen(socketPath, resolve));
  const manager = createSessionHostManager({
    usePool: true,
    logger: { log() {}, warn() {} },
    dataDir,
    serverBootId: 'boot-b',
  });
  try {
    // No shrunk production timeout: the fake host answers 'hello' immediately, so the
    // rejection is the compatibility decision, never the dial deadline (manager default
    // `ADOPT_DIAL_TIMEOUT_MS = 3000`, lib/session-host-manager.js:255).
    await assert.rejects(
      manager.adoptHost({ record: { hostId: 'fake', kind: 'dedicated', pid: process.pid, socketPath } }),
      /host compatibility mismatch \((?:floor-version-mismatch|host-closure-missing)\)/,
    );
  } finally {
    server.close();
    await fs.promises.rm(dataDir, { recursive: true, force: true }).catch(() => {});
  }
});

// The bug's
// exact repro shape -- a manager prewarms its pool with ZERO sessions (createPty()
// was never involved yet), the pool's own 'ready' handler writes a registry record
// with sessionIds:[] -- and proves the boot-reconcile orphan-sweep predicate
// (`record.serverBootId === thisBoot's serverBootId || manager.ownsHostId(hostId)`,
// mirrored here since the real predicate lives in server.js's
// _reconcileSurvivingHostsForRestore, which cannot be require()'d in a test) would
// correctly SKIP this record instead of sweeping it. `tests/host-adoption.test.js`'s
// other tests never exercised this: every other test here calls `createPty()`
// directly, which attaches a real session (and a non-empty sessionIds list) in the
// SAME call that forks the pool -- this test is the one leg that goes through
// `prewarmPool()` specifically to reproduce the empty-sessionIds registry-write
// window the live bug hit.
test('a freshly prewarmed (session-less) pool\'s own registry record is never sweepable as an orphan', async () => {
  const dataDir = tmpDataDir('ctm-host-adoption-prewarm-');
  const manager = createSessionHostManager({
    usePool: true,
    logger: { log() {}, warn() {} },
    dataDir,
    serverBootId: 'boot-prewarm',
  });
  try {
    assert.ok(manager.prewarmPool(), 'prewarmPool() must actually fork the pool');
    await waitFor(async () => {
      const records = await listHostRecords(dataDir);
      return records.length > 0;
    }, { intervalMs: 20, label: 'the prewarmed pool to write its registry record' });
    const records = await listHostRecords(dataDir);
    assert.equal(records.length, 1);
    const record = records[0];
    assert.equal(record.kind, 'pool');
    assert.deepEqual(record.sessionIds, [], 'a freshly prewarmed pool\'s record must have zero sessionIds -- this is the exact live-bug precondition');
    assert.equal(record.serverBootId, 'boot-prewarm');

    // Mirrors server.js's _reconcileSurvivingHostsForRestore guard exactly (the
    // real function can't be require()'d -- server.js is never loaded as a module
    // in this suite). This is the fix: BOTH conditions must independently agree
    // this record is skippable-as-owned before the orphan-sweep's own
    // "no matching startup tasks" check is even consulted.
    const thisBootId = 'boot-prewarm';
    const ownedByThisBoot = record.serverBootId === thisBootId || manager.ownsHostId(record.hostId);
    assert.equal(ownedByThisBoot, true, 'the current boot\'s own freshly-prewarmed pool must never be treated as a sweepable orphan');

    // A record from a DIFFERENT (foreign) boot, even with empty sessionIds, must
    // still be correctly identified as NOT owned -- the fix must not become a
    // blanket "never sweep empty-sessionIds records" rule.
    const foreignRecord = { ...record, hostId: 'pool-99999-foreign', serverBootId: 'some-other-boot', pid: 999999 };
    const ownedForeign = foreignRecord.serverBootId === thisBootId || manager.ownsHostId(foreignRecord.hostId);
    assert.equal(ownedForeign, false, 'a foreign record with empty/unmatched sessionIds must still be a sweep candidate');
  } finally {
    manager.terminateAll();
    await fs.promises.rm(dataDir, { recursive: true, force: true }).catch(() => {});
  }
});

// A real server boot must observe a prompt painted under its predecessor's host,
// even though that PTY emits no output at all after adoption. No real CLI runs.
for (const [policy, command] of [['allow', 'ls /tmp'], ['review', 'rm -rf /']]) {
  test(`a fresh server observes a quiet adopted approval and respects ${policy} policy`, async () => {
    const os = require('node:os');
    const db = require('../db');
    const { cloneDb } = require('../tests/helpers/temp-db');
    const { startServer } = require('../tests/helpers/server-fixture');
    const { buildSandboxCliEnv } = require('@memda/shared/sandbox-cli-env');
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-adopt-approval-'));
    const manager = createSessionHostManager({ usePool: true, logger: { log() {}, warn() {} }, dataDir, serverBootId: 'approval-before-boot' });
    const sessionId = `quiet-adopted-codex-${policy}`;
    const mockCli = path.join(dataDir, 'mock-codex-adopted.js');
    const ready = path.join(dataDir, 'ready.json');
    const keys = path.join(dataDir, 'keys.jsonl');
    const marker = `quiet-adoption-distinctive-content-${policy}`;
    const args = [ready, keys, command, marker];
    let server;
    let poolPid;
    try {
      fs.copyFileSync(path.join(__dirname, '..', 'tests', 'helpers', 'mock-codex-adopted-approval.js'), mockCli);
      fs.chmodSync(mockCli, 0o755);
      cloneDb(dataDir, { dbModule: db });
      const core = db.getDomainDb('core');
      core.prepare(`INSERT INTO startup_tasks (ctm_session_id, label, cmd, args, cwd, type)
        VALUES (?, ?, ?, ?, ?, 'pty')`).run(sessionId, 'quiet adopted approval', mockCli, JSON.stringify(args), dataDir);
      db.closeDb();
      const host = manager.createPty({ sessionId, cmd: mockCli, args, cwd: dataDir,
        env: buildSandboxCliEnv({ baseEnv: { ...process.env, HOME: path.join(dataDir, 'home'), CTM_DATA_DIR: dataDir }, stateDir: dataDir }),
        cols: 120, rows: 30 });
      await waitForEvent(host._events, 'started');
      await waitFor(() => fs.existsSync(ready), { label: 'mock painted its only pre-adoption frame' });
      const before = JSON.parse(fs.readFileSync(ready, 'utf8'));
      assert.equal(host.pid, before.pid);
      // Confirm the hosted emulator consumed the final frame before detaching.
      const headless = [];
      const onHeadless = (message) => headless.push(message);
      manager.on('headless-message', onHeadless);
      try {
        await waitFor(() => {
          if (headless.some((m) => m.type === 'text' && m.requestId === 'before-adoption'
            && m.text.includes('Press enter to confirm'))) return true;
          manager.postHeadlessMessage({ type: 'getText', sessionId, requestId: 'before-adoption' });
          return false;
        }, { label: 'complete pending widget in the live host' });
      } finally {
        manager.off('headless-message', onHeadless);
      }
      await waitFor(() => manager._poolTransport === 'socket', { label: 'predecessor control connection ready' });
      const records = await waitForRegistryRecord(dataDir);
      poolPid = records[0].pid;
      await manager.terminateAll({ intent: 'restart' });
      assert.equal(fs.existsSync(keys), false, 'predecessor host alone never approves');
      server = await startServer({ dataDir, env: { CTM_SESSION_HOST_POOL_PREWARM: '0' } });
      if (policy === 'allow') {
        await waitFor(() => /\[approval-breaker\].*reason=delivery_succeeded/.test(server.getLog()), {
          label: 'canonical broker verified the one-time approval after adoption',
        });
        const chunks = fs.readFileSync(keys, 'utf8').trim().split('\n').map((line) => JSON.parse(line));
        assert.equal(chunks.join(''), 'y', 'exactly one provider-owned one-time approval');
      } else {
        await waitFor(() => /handleApprovalCheck result:.*reason=policy_(?:ask|deny)/.test(server.getLog()), {
          label: 'canonical policy review completed without approving the command',
        });
        assert.equal(fs.existsSync(keys), false, 'a completed policy review is a causal barrier: no allow input');
      }
      assert.match(server.getLog(), /outcome=adopted/);
      assert.ok(pidAlive(before.pid), 'the same PTY survives adoption');
      assert.equal(JSON.parse(fs.readFileSync(ready, 'utf8')).marker, marker);
    } finally {
      db.closeDb();
      if (server) await server.stop();
      await manager.terminateAll().catch(() => {});
      if (poolPid && pidAlive(poolPid)) sigkillSessionHost(poolPid);
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  });
}
