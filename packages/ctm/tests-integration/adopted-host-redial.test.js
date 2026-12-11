'use strict';

// A session survived a CTM restart
// (boot adoption logged `outcome=adopted reattachMs=0`) but every keyframe-req
// afterward got `route: 'hosted-missing'` / `reason: 'host-missing'` forever --
// an infinite activation-deadline retry loop ("Terminal activation stalled")
// while the client's own liveness signal kept reporting `ptyAlive: true`.
// Root cause: adoptHost()'s per-instance `_post` override for a POOLED adopted
// adapter writes to ONE dial socket with no fallback -- unlike a freshly-spawned
// dedicated adapter's IPC reset, a dead adopt socket had no recovery path at
// all. This test reproduces the exact failure (a destroyed `_socketConn`,
// write returns false) and asserts the manager redials instead of failing
// every future write permanently, that a stale close event on the OLD
// connection can't kill a session the redial already recovered, that a
// permanently dead host is eventually declared dead instead of redialing
// forever, that a successful redial resets the attempt counter, and that
// terminateAll() aborts an in-flight redial instead of resurrecting a torn-down
// session.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const net = require('node:net');
const path = require('node:path');
const test = require('node:test');
const { fork, spawn } = require('node:child_process');
const { EventEmitter } = require('node:events');

const { resolveRealNode } = require('../lib/real-node');
const { createFrameDecoder, encodeFrame } = require('../lib/host-control-protocol');
const { createSessionHostManager } = require('../lib/session-host-manager');
const { redialAdoptedHost, declareHostDead, ADOPT_REDIAL_MAX_ATTEMPTS, ADOPT_REDIAL_BACKOFF_MS } = require('../lib/adopted-host-redial');
// The SAME liveness probe lib/adopted-host-redial.js itself borrows (it is the codebase's one
// probe), so the fixture's "this pid is dead" precondition is asserted with production logic.
const { isProcessAlive } = require('../lib/host-registry');
const { handoffHostWithRetry, handoffHost } = require('../lib/host-handoff-orchestrator');
const { waitFor, hangGuardMsFor } = require('../../../tools/wait-for');
const { sigkillSessionHost } = require('../tests/helpers/session-host-kill');

// Test-side wait deadline = the file's hang guard, never a shorter literal.
const HANG_GUARD_MS = hangGuardMsFor(__filename);

function tmpDataDir(prefix) {
  // Unix domain socket paths are capped (sun_path, ~104 bytes on macOS) --
  // nest under /tmp directly, same reasoning as host-socket-protocol.test.js.
  return fs.mkdtempSync(path.join('/tmp', prefix));
}

function waitForEvent(emitter, eventName, predicate = () => true, timeoutMs = HANG_GUARD_MS) {
  const startedAt = Date.now();
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`Timed out waiting for ${eventName} after ${Date.now() - startedAt}ms`)), timeoutMs);
    const onEvent = (...args) => {
      if (!predicate(...args)) return;
      clearTimeout(timer);
      emitter.off(eventName, onEvent);
      resolve(args.length > 1 ? args : args[0]);
    };
    emitter.on(eventName, onEvent);
  });
}

// note: a per-file shared pool-worker child was considered here, but
// `SessionHostManager.terminateAll()` sends the pool it is connected to a
// `{type:'shutdown-all'}` that kills the WHOLE pool process -- including for
// an ADOPTED host (see lib/session-host-manager.js ~line 949/995), and three
// of the tests below call `terminateAll()`, so each test below keeps its OWN
// forked pool child; sharing one would have test N's `terminateAll()` kill the
// process test N+1 dials.

async function startPoolChild(dataDir) {
  const socketPath = path.join(dataDir, 'pool.sock');
  const child = fork(path.join(__dirname, '..', 'workers', 'session-host-pool-process.js'), [], {
    cwd: path.join(__dirname, '..'),
    execPath: resolveRealNode(),
    env: { ...process.env, CTM_HOST_CONTROL_SOCKET: socketPath, CTM_PROCESS_ROLE: 'ctm-session-host-pool' },
    stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
  });
  // 'ready' is sent from the control socket's listen callback (workers/session-host-pool-process.js), so it is connectable now.
  await waitForEvent(child, 'message', (msg) => msg?.type === 'ready');
  return { child, socketPath };
}

async function seedSession(socketPath, sessionId) {
  const seedConn = net.createConnection(socketPath);
  const seedFrames = [];
  const seedDecoder = createFrameDecoder({ onFrame: (msg) => seedFrames.push(msg) });
  seedConn.on('data', (chunk) => seedDecoder.push(chunk));
  await new Promise((resolve, reject) => {
    seedConn.once('connect', resolve);
    seedConn.once('error', reject);
  });
  seedConn.write(encodeFrame({ type: 'hello', serverBootId: 'seed-boot', lastSeq: 0 }));
  seedConn.write(encodeFrame({
    type: 'start', sessionId, cmd: '/bin/cat', args: [], cwd: '/tmp', env: process.env, cols: 40, rows: 8,
  }));
  await waitFor(() => seedFrames.some((m) => m.type === 'started' && m.sessionId === sessionId), { label: 'seed session started' });
  seedConn.destroy();
}

test('adopted pooled host redials after a dead write connection instead of failing forever', async (t) => {
  const dataDir = tmpDataDir('ctm-adopt-redial-test-');
  const { child, socketPath } = await startPoolChild(dataDir);
  t.after(async () => {
    try { sigkillSessionHost(child); } catch { /* expected: may already be gone */ }
    await fs.promises.rm(dataDir, { recursive: true, force: true }).catch(() => {});
  });

  const sessionId = `redial-test-${Date.now()}`;
  await seedSession(socketPath, sessionId);

  const manager = createSessionHostManager({
    workerPath: path.join(__dirname, '..', 'workers', 'session-host-process.js'),
    logger: { log() {}, warn() {} },
    dataDir,
  });
  t.after(async () => { await manager.terminateAll(); });

  const record = { hostId: 'redial-test-host', socketPath, kind: 'pool', pid: child.pid, startedAt: Date.now() };
  const { adapters } = await manager.adoptHost({ record });
  assert.ok(adapters.get(sessionId), 'adoptHost must adopt the seeded session');

  const adapter = manager.hosts.get(sessionId);
  assert.equal(adapter, manager.hosts.get(sessionId), 'adapter is registered under this manager');
  const deadConn = adapter._socketConn;
  assert.ok(deadConn && !deadConn.destroyed, 'precondition: adopt dial connection starts alive');

  // Simulate the live incident: the adopt dial socket dies (destroyed) while
  // the pool-owned PTY itself is untouched -- the session must stay routable.
  deadConn.destroy();
  await waitFor(() => deadConn.destroyed, { label: 'adopt dial connection destroyed' });

  const rejected = manager.postHeadlessMessage({
    type: 'keyframe-req', sessionId, clientId: 'test-client', socketGeneration: 1, requestToken: 'redial-dead',
  });
  assert.equal(rejected, false, 'the write against the dead connection must report failure, not silently succeed');

  // The fix: that failed write must have triggered a redial, not a permanent
  // dead route. Once it resolves, the adapter's connection is fresh and live.
  await waitFor(() => adapter._socketConn && adapter._socketConn !== deadConn && !adapter._socketConn.destroyed, {
    label: 'adapter redialed onto a fresh live connection',
  });
  assert.equal(adapter.closed, false, 'a redial must not have marked the session as exited');
  assert.equal(manager.hosts.get(sessionId), adapter, 'the SAME adapter instance stays registered across a redial');

  // Once redialed, headless writes reach the pool again -- prove it round-trips
  // for real instead of just checking local state (the exact "hosted-missing"
  // regression was reachable-looking local state that could never actually answer).
  const posted = manager.postHeadlessMessage({ type: 'mirror-status', sessionId });
  assert.equal(posted, true, 'a write after redial must succeed');

  // The STALE close event on the ORIGINAL (destroyed)
  // connection must not retroactively kill the session the redial already
  // recovered -- this is the `adapter._socketConn !== conn` guard, and this
  // guard must be REAL: assert the adapter's current connection genuinely
  // differs from `deadConn` (the earlier "always true" comparison bug would
  // have let this assertion pass vacuously even with no fix at all, so pin
  // down the precondition explicitly before trusting the close-is-a-no-op
  // assertion below).
  assert.notEqual(adapter._socketConn, deadConn, 'precondition: the live connection is genuinely a different object than the stale one');
  deadConn.emit('close');
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(adapter.closed, false, 'a stale close on the OLD connection must be a no-op after redial');
  assert.equal(manager.hosts.get(sessionId), adapter, 'session must still be registered after the stale close');
  // The guard's whole job is to recognize this close
  // as stale and do NOTHING with it -- not even start a spurious new redial.
  // A broken `{ adapter }`-wrapper comparison (the original dead code) would
  // let this assertion pass vacuously (adapter.closed==false regardless), so
  // pin the guard down by also proving no redial got armed off this event.
  assert.equal(manager._adoptedHostRedials.has('redial-test-host'), false, 'a stale close must not start a spurious redial');
});

test('adopted host redial resets its attempt counter after a successful redial', async (t) => {
  const dataDir = tmpDataDir('ctm-adopt-redial-reset-test-');
  const { child, socketPath } = await startPoolChild(dataDir);
  t.after(async () => {
    try { sigkillSessionHost(child); } catch { /* expected: may already be gone */ }
    await fs.promises.rm(dataDir, { recursive: true, force: true }).catch(() => {});
  });

  const sessionId = `redial-reset-test-${Date.now()}`;
  await seedSession(socketPath, sessionId);

  const manager = createSessionHostManager({
    workerPath: path.join(__dirname, '..', 'workers', 'session-host-process.js'),
    logger: { log() {}, warn() {} },
    dataDir,
  });
  t.after(async () => { await manager.terminateAll(); });

  const record = { hostId: 'redial-reset-host', socketPath, kind: 'pool', pid: child.pid, startedAt: Date.now() };
  await manager.adoptHost({ record });
  const adapter = manager.hosts.get(sessionId);

  const firstDeadConn = adapter._socketConn;
  firstDeadConn.destroy();
  await waitFor(() => firstDeadConn.destroyed, { label: 'first adopt connection destroyed' });
  manager.postHeadlessMessage({ type: 'keyframe-req', sessionId, clientId: 'c1', socketGeneration: 1, requestToken: 'redial-first' });
  await waitFor(() => adapter._socketConn && adapter._socketConn !== firstDeadConn && !adapter._socketConn.destroyed, { label: 'first redial landed' });
  // Counter must be cleared on success -- no lingering attempt state for this hostId.
  assert.equal(manager._adoptedHostRedialAttempts.has('redial-reset-host'), false, 'a successful redial must reset the attempt counter');

  // Kill it again -- the second redial must start from attempt 1 (0ms backoff),
  // not continue climbing the backoff ladder from the first incident. Assert
  // the MECHANISM directly (the backoff delay `redialAdoptedHost` actually
  // schedules via `_sleep()`'s internal `setTimeout`) instead of bounding
  // real elapsed wall-clock ms, which is flaky under host load.
  // `_post`'s write-failure path calls `_redialAdoptedHost` synchronously
  // within `postHeadlessMessage`, so the spy only needs to wrap that one call.
  const secondDeadConn = adapter._socketConn;
  secondDeadConn.destroy();
  await waitFor(() => secondDeadConn.destroyed, { label: 'second adopt connection destroyed' });

  let capturedBackoffMs = null;
  const originalSetTimeout = global.setTimeout;
  global.setTimeout = function spySetTimeout(fn, ms, ...args) {
    if (capturedBackoffMs === null && ADOPT_REDIAL_BACKOFF_MS.includes(ms)) capturedBackoffMs = ms;
    return originalSetTimeout(fn, ms, ...args);
  };
  try {
    manager.postHeadlessMessage({ type: 'keyframe-req', sessionId, clientId: 'c2', socketGeneration: 1, requestToken: 'redial-second' });
  } finally {
    global.setTimeout = originalSetTimeout;
  }
  assert.equal(capturedBackoffMs, ADOPT_REDIAL_BACKOFF_MS[0], 'a reset counter must redial with the attempt-1 backoff (index 0), not a climbed ladder value');

  await waitFor(() => adapter._socketConn && adapter._socketConn !== secondDeadConn && !adapter._socketConn.destroyed, { label: 'second redial landed' });
});

test('adopted host redial declares the host dead after exhausting its attempt ladder', async (t) => {
  const dataDir = tmpDataDir('ctm-adopt-redial-exhaust-test-');
  // A socket path that will NEVER accept a connection (no listener, and the
  // directory itself is removed after seeding) -- every redial attempt must fail.
  fs.mkdirSync(dataDir, { recursive: true });
  const deadSocketPath = path.join(dataDir, 'never-listens.sock');

  const manager = createSessionHostManager({
    workerPath: path.join(__dirname, '..', 'workers', 'session-host-process.js'),
    logger: { log() {}, warn() {} },
    dataDir,
  });
  t.after(async () => {
    await manager.terminateAll();
    await fs.promises.rm(dataDir, { recursive: true, force: true }).catch(() => {});
  });

  // Build a fake adopted adapter registration directly (no real pool process
  // needed -- this test only exercises `_redialAdoptedHost`'s exhaustion path).
  const hostId = 'exhaust-host';
  const sessionId = 'exhaust-session';
  const fakeAdapter = {
    _hostId: hostId,
    _adopted: true,
    closed: false,
    _socketConn: { destroyed: true },
    _events: { emit() {} },
    _emitExitOnce(event) {
      this._exitEvent = event;
      return true;
    },
  };
  manager.hosts.set(sessionId, fakeAdapter);

  manager._redialAdoptedHost(hostId, deadSocketPath);

  // Walks the real ladder (5 dials at the production ADOPT_DIAL_TIMEOUT_MS plus the
  // ADOPT_REDIAL_BACKOFF_MS backoffs); the file's hang guard bounds it, not a verdict deadline.
  // The sequence is now "unregister (sync) -> retire the host -> emit exits",
  // so wait for the EXIT, not just for `closed` (which is set synchronously).
  await waitFor(() => fakeAdapter._exitEvent, { intervalMs: 100, label: 'adopted host declared dead after the ladder' });
  assert.equal(fakeAdapter.closed, true, 'exhaustion must tear the adapter down');
  assert.equal(fakeAdapter._exitEvent?.reason, 'adopted-redial-exhausted', 'exhaustion must take the terminal exit path with its own reason');
  assert.equal(fakeAdapter._exitEvent?.hostRetired, false, 'no retireDeadHost collaborator was supplied, so nothing was retired');
  assert.equal(fakeAdapter._exitEvent?.hostPidAliveAtDeclare, false, 'the fake adapter carries no host pid, so the declare-time probe is false');
  assert.equal(manager.hosts.has(sessionId), false, 'the session must be unregistered once the host is declared dead');
  assert.equal(manager._adoptedHostRedialAttempts.has(hostId), false, 'the attempt counter must be cleared once terminal');
  assert.equal(manager._adoptedHostRedials.has(hostId), false, 'the in-flight redial entry must be cleared once terminal');
});

test('terminateAll aborts an in-flight adopted-host redial instead of resurrecting a torn-down session', async (t) => {
  const dataDir = tmpDataDir('ctm-adopt-redial-terminate-test-');
  const { child, socketPath } = await startPoolChild(dataDir);
  t.after(async () => {
    try { sigkillSessionHost(child); } catch { /* expected: may already be gone */ }
    await fs.promises.rm(dataDir, { recursive: true, force: true }).catch(() => {});
  });

  const sessionId = `redial-terminate-test-${Date.now()}`;
  await seedSession(socketPath, sessionId);

  const manager = createSessionHostManager({
    workerPath: path.join(__dirname, '..', 'workers', 'session-host-process.js'),
    logger: { log() {}, warn() {} },
    dataDir,
  });

  const record = { hostId: 'redial-terminate-host', socketPath, kind: 'pool', pid: child.pid, startedAt: Date.now() };
  await manager.adoptHost({ record });
  const adapter = manager.hosts.get(sessionId);

  // A redial that resolves AFTER terminateAll ran has
  // nowhere to land and must destroy its fresh connection rather than leaking
  // a live socket. We have no direct handle on that not-yet-created late
  // connection, so capture it precisely by spying on `net.createConnection`
  // for THIS socketPath (a broad `Socket.prototype.destroy` spy is too noisy
  // -- Node's own stream machinery calls `.destroy()` internally on ordinary
  // socket teardown/connect-failure paths unrelated to this fix, which made
  // an earlier version of this assertion pass even against the unfixed code).
  const capturedConns = [];
  const originalCreateConnection = net.createConnection;
  net.createConnection = function spyCreateConnection(...args) {
    const conn = originalCreateConnection.apply(net, args);
    if (args[0] === socketPath) capturedConns.push(conn);
    return conn;
  };
  t.after(() => { net.createConnection = originalCreateConnection; });

  const deadConn = adapter._socketConn;
  deadConn.destroy();
  await waitFor(() => deadConn.destroyed, { label: 'adopt dial connection destroyed' });
  manager.postHeadlessMessage({ type: 'keyframe-req', sessionId, clientId: 'c1', socketGeneration: 1, requestToken: 'redial-terminate' });
  assert.equal(manager._adoptedHostRedials.has('redial-terminate-host'), true, 'precondition: a redial must be in flight');

  await manager.terminateAll();

  assert.equal(manager._adoptedHostRedials.size, 0, 'terminateAll must clear in-flight redial bookkeeping');
  assert.equal(manager._adoptedHostRedialAttempts.size, 0, 'terminateAll must clear redial attempt bookkeeping');
  assert.equal(manager.hosts.size, 0, 'terminateAll must have cleared the host registry');

  // Let the in-flight redial's own dial actually land (against the still-live
  // pool process), then confirm the exact connection it produced got
  // destroyed rather than left open with nothing routing through it.
  await waitFor(() => capturedConns.length > 0, { label: 'in-flight redial dialed the pool' });
  net.createConnection = originalCreateConnection;
  const lateConn = capturedConns[capturedConns.length - 1];
  await waitFor(() => lateConn.destroyed === true, { label: 'late redial connection destroyed' });
  assert.equal(manager.hosts.size, 0, 'a late-resolving redial must not repopulate hosts after terminateAll');
});

function makeFakeManager({ sessionId, hostId }) {
  const hosts = new Map();
  const adapter = {
    _hostId: hostId,
    _adopted: true,
    closed: false,
    _socketConn: null,
    _events: { emit() {} },
    _emitExitOnce(event) { this._exitEvent = event; return true; },
  };
  hosts.set(sessionId, adapter);
  const manager = {
    hosts,
    _adoptedHostRedials: new Map(),
    _adoptedHostRedialAttempts: new Map(),
    _terminatingAdoptedRedials: false,
    _serverBootId: 'fake-boot',
    logger: { warn() {} },
    _routeAdoptedFrame() {},
    _unregister(sid) { hosts.delete(sid); },
    _removeHostRecordAsync() {},
  };
  return { manager, adapter };
}

// A host that completes the handshake and then drops
// immediately (flapping) must not reset the attempt counter on connect --
// tested directly against lib/adopted-host-redial.js (not through real
// sockets) so the "connects, then closes right away" sequence is exact and
// repeatable rather than racing real OS socket teardown timing.
test('a flapping adopted host (handshake succeeds then closes immediately) still reaches exhaustion instead of looping forever at attempt 1', async (t) => {
  // lib/adopted-host-redial.js's backoff (_sleep) and stability timer call the global setTimeout,
  // so the ladder is driven with a mock clock instead of paid in real seconds.
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const hostId = 'flap-host';
  const sessionId = 'flap-session';
  const { manager, adapter } = makeFakeManager({ sessionId, hostId });
  const conns = [];
  const dialFn = async () => {
    const conn = new EventEmitter();
    conn.destroyed = false;
    conn.destroy = () => { conn.destroyed = true; };
    conns.push(conn);
    return conn;
  };

  redialAdoptedHost(manager, hostId, 'fake-socket-path', dialFn, 1000);

  for (let i = 0; i < ADOPT_REDIAL_MAX_ATTEMPTS; i += 1) {
    const attempt = manager._adoptedHostRedials.get(hostId);
    assert.ok(attempt, `attempt ${i + 1} must be scheduled`);
    const backoffMs = ADOPT_REDIAL_BACKOFF_MS[i];
    // The ladder must actually be walked, not reset to attempt-1 (0 ms) on every flap -- that
    // reset bug is exactly what would otherwise let this loop forever without ever exhausting.
    if (backoffMs > 0) {
      t.mock.timers.tick(backoffMs - 1);
      await new Promise((resolve) => setImmediate(resolve));
      assert.equal(conns.length, i, `attempt ${i + 1} must not dial before its ${backoffMs} ms backoff`);
      t.mock.timers.tick(1);
    } else {
      t.mock.timers.tick(0);
    }
    await attempt; // the dial resolved, the adapter is re-pointed and the close listener attached
    assert.equal(conns.length, i + 1, `attempt ${i + 1} must dial once its backoff elapses`);
    // The handshake succeeded, then the host drops well before ADOPT_REDIAL_STABLE_MS.
    conns[i].emit('close');
  }

  // The exits are emitted once the retire step settles (a microtask), so
  // flush it before reading the exit event -- `closed` is still set synchronously.
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(adapter.closed, true, 'a flapping host must be declared dead');
  assert.equal(adapter._exitEvent?.reason, 'adopted-redial-exhausted', 'a flapping host must eventually take the terminal exit path');
  assert.equal(conns.length, ADOPT_REDIAL_MAX_ATTEMPTS, `must have made exactly ${ADOPT_REDIAL_MAX_ATTEMPTS} connect attempts, not looped forever`);
  assert.equal(manager._adoptedHostRedialAttempts.has(hostId), false, 'the attempt counter must be cleared once terminal');
  assert.equal(manager._adoptedHostRedials.has(hostId), false, 'the in-flight redial entry must be cleared once terminal');
});

// Spawn a process that exits at once and wait for it to be fully reaped (its
// 'close' fires only after libuv has reaped the child), so its pid is provably
// gone -- asserted below with the SAME probe lib/adopted-host-redial.js uses,
// instead of assuming some magic number like 999999 is dead.
function spawnReapedPid() {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['-e', ''], { stdio: 'ignore' });
    child.on('error', reject);
    child.on('close', () => resolve(child.pid));
  });
}

// The redial guard's POSITIVE case -- a
// host record whose process is already gone can never be redialed, so the
// terminal path must be reached at once instead of burning the whole
// ADOPT_REDIAL_BACKOFF_MS + 5 x ADOPT_DIAL_TIMEOUT_MS ladder (~30 s live) while
// every keystroke arriving in the meantime is refused by the per-instance
// `_post` override and dropped in silence.
test('a redial for a host whose pid is already gone declares it dead at once, with no dial attempt', async () => {
  const deadPid = await spawnReapedPid();
  assert.equal(isProcessAlive(deadPid), false, 'precondition: the spawned pid was reaped and is not alive');

  const hostId = 'pid-dead-host';
  const sessionId = 'pid-dead-session';
  const { manager, adapter } = makeFakeManager({ sessionId, hostId });
  manager.hostRecordForId = () => ({ hostId, pid: deadPid });
  const warnLines = [];
  manager.logger = { warn: (line) => warnLines.push(line) };
  let dials = 0;
  const dialFn = async () => { dials += 1; throw new Error('a pid-dead host must never be dialed'); };

  redialAdoptedHost(manager, hostId, 'fake-socket-path', dialFn, 1000);

  // Synchronous: the terminal path is taken immediately, the ladder is never armed.
  assert.equal(manager._adoptedHostRedials.has(hostId), false, 'no ladder entry may be created for a pid-dead host');
  assert.equal(adapter.closed, true, 'a pid-dead host is declared dead synchronously');
  assert.equal(dials, 0, 'a pid-dead host must not be dialed even once');
  assert.ok(
    warnLines.some((l) => l.includes(`skips hostId=${hostId}`) && l.includes(`pid ${deadPid}`)),
    `the skip must be logged with the dead pid; got ${JSON.stringify(warnLines)}`,
  );

  // The exits fire once the retire microtask settles, carrying the declare-time evidence.
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(adapter._exitEvent?.reason, 'adopted-redial-exhausted', 'a pid-dead host takes the same terminal exit path as ladder exhaustion');
  assert.equal(adapter._exitEvent?.hostPidAliveAtDeclare, false, 'the exit evidence must record that the pid was already dead');
  assert.equal(dials, 0, 'still no dial after the exit fired');
});

// The NEGATIVE case: a record with no positive pid (here 0) says nothing
// about liveness, so it must be read as "unknown", never as "dead" -- the
// ladder runs unchanged. A missing pid is normal for a pool host this boot
// never forked, so confusing the two would retire a live host.
test('a record with pid 0 still walks the ladder -- an unknown pid is never read as dead', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const hostId = 'pid-zero-host';
  const sessionId = 'pid-zero-session';
  const { manager, adapter } = makeFakeManager({ sessionId, hostId });
  manager.hostRecordForId = () => ({ hostId, pid: 0 });
  let dials = 0;
  const conn = new EventEmitter();
  conn.destroyed = false;
  conn.destroy = () => { conn.destroyed = true; };
  const dialFn = async () => { dials += 1; return conn; };

  redialAdoptedHost(manager, hostId, 'fake-socket-path', dialFn, 1000);

  // pid 0 is not a positive pid -- the dead-pid short-circuit must NOT fire.
  assert.equal(manager._adoptedHostRedials.has(hostId), true, 'a pid-0 record must still enter the redial ladder');
  assert.equal(adapter.closed, false, 'a pid-0 record must not be declared dead');

  const attempt = manager._adoptedHostRedials.get(hostId);
  t.mock.timers.tick(0); // attempt 1's backoff is 0 ms
  await attempt;
  assert.equal(dials, 1, 'the ladder must dial (attempt 1) for a pid-0 record');
  assert.equal(adapter._socketConn, conn, 'the resolved dial is re-pointed onto the adapter');
  assert.equal(adapter.closed, false, 'the session survives the pid-0 redial');
});

// A redial can resolve after every
// session it was for has already exited (e.g. a DIFFERENT trigger declared
// the host dead first) -- nothing is left to re-point, so the fresh
// connection must still be destroyed rather than leaked.
test('a redial that resolves with nothing left to re-point destroys its fresh connection', async () => {
  const hostId = 'orphaned-host';
  const sessionId = 'orphaned-session';
  const { manager, adapter } = makeFakeManager({ sessionId, hostId });
  let resolveDial;
  const dialPromise = new Promise((resolve) => { resolveDial = resolve; });
  const dialFn = async () => dialPromise;

  redialAdoptedHost(manager, hostId, 'fake-socket-path', dialFn, 1000);
  const attempt = manager._adoptedHostRedials.get(hostId);
  // The dial is in flight -- simulate every session for this host already
  // exiting (via some other path) before the dial resolves.
  adapter.closed = true;

  const conn = new EventEmitter();
  conn.destroyed = false;
  conn.destroy = () => { conn.destroyed = true; };
  resolveDial(conn);

  await attempt; // the redial's own settle: its .then() has run against the resolved dial
  assert.equal(conn.destroyed, true, 'the orphaned redial must destroy its fresh connection');
  assert.equal(adapter._socketConn, null, 'the orphaned adapter must never be re-pointed at the leaked connection');
});

// terminateAll() sets
// `_terminatingAdoptedRedials` synchronously; a redial already in flight at
// that moment must destroy its connection on late resolution instead of
// leaking it, even though nothing else about `manager.hosts` changed here.
test('a redial that resolves after terminateAll has started destroys its fresh connection', async () => {
  const hostId = 'terminating-host';
  const sessionId = 'terminating-session';
  const { manager, adapter } = makeFakeManager({ sessionId, hostId });
  let resolveDial;
  const dialPromise = new Promise((resolve) => { resolveDial = resolve; });
  const dialFn = async () => dialPromise;

  redialAdoptedHost(manager, hostId, 'fake-socket-path', dialFn, 1000);
  const attempt = manager._adoptedHostRedials.get(hostId);
  manager._terminatingAdoptedRedials = true;

  const conn = new EventEmitter();
  conn.destroyed = false;
  conn.destroy = () => { conn.destroyed = true; };
  resolveDial(conn);

  await attempt; // the redial's own settle: its .then() has run against the resolved dial
  assert.equal(conn.destroyed, true, 'a terminating manager\'s late redial must destroy its fresh connection');
  assert.equal(adapter._socketConn, null, 'a terminating manager must never re-point an adapter at a late connection');
});

// A DEAD host must
// leave no compat entry behind. `handoffStale` (lib/host-handoff-orchestrator.js)
// is gated on `manager.hostCompatibility.get(hostId)?.staleHost`, so a surviving
// entry for a host that is already gone is exactly what let the 10-minute stale
// retry re-arm forever. `handoffStale`
// itself is NOT exported -- its "no entry => null, no re-arm" semantics are
// therefore asserted here through the exported surface that WOULD arm one:
// `handoffHostWithRetry` (its setStale/scheduleStaleRetry branch is guarded by
// `result.attempted`) plus the absent entry itself.

function makeDeadHostManager({ hostId, sessionId, isRecoveryProtectedHost = () => false }) {
  const hosts = new Map();
  const adapter = {
    _hostId: hostId,
    _adopted: true,
    closed: false,
    _emitExitOnce(event) { this._exitEvent = event; return true; },
  };
  hosts.set(sessionId, adapter);
  const exitEvents = [];
  const manager = {
    hosts,
    hostCompatibility: new Map([[hostId, { reason: 'upgrade-pending' }]]),
    isRecoveryProtectedHost,
    _adoptedHostRedialAttempts: new Map(),
    logger: { warn() {} },
    _unregister(sid) { hosts.delete(sid); },
    _removeHostRecordAsync() {},
    emit(event, payload) { exitEvents.push([event, payload]); },
  };
  return { manager, adapter, exitEvents };
}

test('_declareHostDead drops the host compat entry, so the stale path can never re-arm', async () => {
  const hostId = 'dead-compat-host';
  const { manager, adapter, exitEvents } = makeDeadHostManager({ hostId, sessionId: 'dead-compat-session' });
  assert.equal(manager.hostCompatibility.has(hostId), true, 'precondition: the adopted host carries a compat entry');

  declareHostDead(manager, hostId, 1);
  // The compat-entry drop / host-exit announcement now happen after the
  // retire step settles, so flush the microtask queue before asserting.
  await new Promise((resolve) => setImmediate(resolve));

  assert.equal(adapter.closed, true, 'the terminal path still tears the adapters down');
  assert.equal(manager.hostCompatibility.has(hostId), false, 'a dead host leaves no compat entry behind');
  assert.deepEqual(exitEvents, [['host-exit', { hostId, kind: 'adopted' }]], 'the host-exit announcement is unchanged');

  // The stale path's own precondition is now false, so nothing re-arms it.
  const result = await handoffHostWithRetry(manager, hostId, {});
  assert.equal(result.attempted, false);
  assert.equal(result.reason, 'not-upgrade-pending');
  assert.equal(manager.hostCompatibility.size, 0, 'no stale flag / retry entry is re-created for a dead host');
  assert.deepEqual(await handoffHost(manager, hostId, { reason: 'upgrade' }), { ok: false, attempted: false, reason: 'not-upgrade-pending' });
});

test('a recovery-protected host keeps its compat entry and is not declared dead', async () => {
  const hostId = 'protected-host';
  const { manager, adapter, exitEvents } = makeDeadHostManager({ hostId, sessionId: 'protected-session', isRecoveryProtectedHost: () => true });

  assert.equal(declareHostDead(manager, hostId, 1), false, 'the recovery-protected early return still fires');
  assert.equal(manager.hostCompatibility.has(hostId), true, 'a protected host keeps its entry');
  assert.equal(adapter.closed, false, 'a protected host is not torn down');
  assert.deepEqual(exitEvents, [], 'no host-exit announcement for a protected host');
});

// ---------------------------------------------------------------------------
// "declaring the host dead" must STOP the host -- through the injected
// `retireDeadHost` collaborator -- BEFORE the synthetic exits are emitted, and
// must carry the retire outcome + the declare-time pid evidence on the exit
// event. These tests pin the ordering, the payload and every degrade path.
// ---------------------------------------------------------------------------

function makeRetireManager({ hostId, sessionIds, record, retireDeadHost, isRecoveryProtectedHost = () => false }) {
  const hosts = new Map();
  const exitEvents = [];
  const hostEvents = [];
  const warnLines = [];
  const calls = [];
  for (const sessionId of sessionIds) {
    hosts.set(sessionId, {
      _hostId: hostId,
      _adopted: true,
      closed: false,
      _emitExitOnce(event) { this._exitEvent = event; exitEvents.push({ sessionId, event }); return true; },
    });
  }
  const manager = {
    hosts,
    hostCompatibility: new Map([[hostId, { reason: 'upgrade-pending' }]]),
    isRecoveryProtectedHost,
    // Same coercion the real SessionHostManager constructor applies.
    retireDeadHost: typeof retireDeadHost === 'function' ? retireDeadHost : null,
    _adoptedHostRedialAttempts: new Map(),
    logger: { warn(line) { warnLines.push(line); } },
    // hostRecordForId iterates `this.hosts`, so the ordering assertion below
    // is about the REAL constraint, not an implementation detail.
    hostRecordForId(id) {
      calls.push('hostRecordForId');
      if (id !== hostId) return null;
      const live = [...hosts.values()].some((h) => h._hostId === id);
      return live ? record : null;
    },
    _unregister(sessionId) { calls.push('_unregister'); hosts.delete(sessionId); },
    _removeHostRecordAsync(id) { calls.push(`_removeHostRecordAsync:${id}`); },
    emit(event, payload) { hostEvents.push([event, payload]); },
  };
  return { manager, exitEvents, hostEvents, warnLines, calls };
}

const flushMicrotasks = () => new Promise((resolve) => setImmediate(resolve));

test('retireDeadHost is awaited BEFORE any exit is emitted, and the evidence rides the exit event', async () => {
  const hostId = 'retire-host';
  const record = { hostId, kind: 'pool', pid: process.pid, socketPath: '/tmp/fake-host.sock', sessionIds: ['retire-s1', 'retire-s2'] };
  let releaseRetire;
  const retireGate = new Promise((resolve) => { releaseRetire = resolve; });
  const retireCalls = [];
  const { manager, exitEvents, hostEvents, calls } = makeRetireManager({
    hostId, sessionIds: ['retire-s1', 'retire-s2'], record,
    retireDeadHost: (rec) => { retireCalls.push(rec); return retireGate; },
  });

  assert.equal(declareHostDead(manager, hostId, 5), true, 'declareHostDead still returns true synchronously (unchanged surface)');

  await flushMicrotasks();
  assert.equal(exitEvents.length, 0, 'no victim exit may fire before the retire promise settles');
  assert.deepEqual(hostEvents, [], 'no host-exit announcement before the retire promise settles');
  assert.equal(manager.hostCompatibility.has(hostId), true, 'the compat entry outlives the retire step');
  assert.equal(manager.hosts.size, 0, 'the adapters are unregistered immediately (evacuate first, never keep)');
  assert.equal(calls.includes(`_removeHostRecordAsync:${hostId}`), false, 'the record removal also waits for the retire');

  releaseRetire(true);
  await flushMicrotasks();

  assert.equal(retireCalls.length, 1, 'retireDeadHost is called exactly once');
  assert.equal(retireCalls[0], record, 'the record handed over is the one hostRecordForId returned');
  assert.deepEqual(exitEvents, [
    { sessionId: 'retire-s1', event: { exitCode: 1, signal: null, hostClosed: true, reason: 'adopted-redial-exhausted', hostRetired: true, hostPidAliveAtDeclare: true } },
    { sessionId: 'retire-s2', event: { exitCode: 1, signal: null, hostClosed: true, reason: 'adopted-redial-exhausted', hostRetired: true, hostPidAliveAtDeclare: true } },
  ], 'every victim fires exactly one exit carrying the retire + pid evidence');
  assert.deepEqual(hostEvents, [['host-exit', { hostId, kind: 'adopted' }]], 'exactly one host-exit announcement');
  assert.equal(manager.hostCompatibility.has(hostId), false, 'the compat entry is dropped once the retire settles');
  assert.equal(calls.filter((c) => c === `_removeHostRecordAsync:${hostId}`).length, 1, 'the registry record removal ran once');
});

test('a rejecting retireDeadHost still emits the exits (hostRetired:false) and logs the failure', async () => {
  const hostId = 'reject-retire-host';
  const record = { hostId, kind: 'dedicated', pid: process.pid, socketPath: '/tmp/reject.sock', sessionIds: ['reject-s1'] };
  const { manager, exitEvents, hostEvents, warnLines } = makeRetireManager({
    hostId, sessionIds: ['reject-s1'], record,
    retireDeadHost: () => Promise.reject(new Error('killer exploded')),
  });

  assert.equal(declareHostDead(manager, hostId, 3), true);
  await flushMicrotasks();

  assert.deepEqual(exitEvents, [
    { sessionId: 'reject-s1', event: { exitCode: 1, signal: null, hostClosed: true, reason: 'adopted-redial-exhausted', hostRetired: false, hostPidAliveAtDeclare: true } },
  ], 'a failed retire must never suppress the exits -- it degrades to hostRetired:false');
  assert.deepEqual(hostEvents, [['host-exit', { hostId, kind: 'adopted' }]], 'the host-exit announcement still fires');
  assert.ok(
    warnLines.some((line) => line.includes('retire dead host') && line.includes('killer exploded')),
    `the failure is reported through logger.warn (got ${JSON.stringify(warnLines)})`,
  );
});

test('the record is resolved BEFORE the adapters are unregistered', async () => {
  const hostId = 'order-host';
  const record = { hostId, kind: 'pool', pid: process.pid, socketPath: '/tmp/order.sock', sessionIds: ['order-s1'] };
  const { manager, calls } = makeRetireManager({
    hostId, sessionIds: ['order-s1'], record,
    retireDeadHost: () => true,
  });

  declareHostDead(manager, hostId, 1);
  await flushMicrotasks();

  const recordAt = calls.indexOf('hostRecordForId');
  const unregisterAt = calls.indexOf('_unregister');
  assert.equal(recordAt, 0, 'hostRecordForId is the first thing the terminal path does');
  assert.ok(unregisterAt > recordAt, `the record is read before any _unregister (calls: ${calls.join(',')})`);
  assert.equal(calls.indexOf(`_removeHostRecordAsync:${hostId}`) > unregisterAt, true, 'the record removal comes after the teardown');
});

test('without a retireDeadHost collaborator the exits still fire, asynchronously, with hostRetired:false', async () => {
  const hostId = 'no-retire-host';
  const record = { hostId, kind: 'pool', pid: process.pid, socketPath: '/tmp/no-retire.sock', sessionIds: ['no-retire-s1'] };
  const { manager, exitEvents, hostEvents } = makeRetireManager({ hostId, sessionIds: ['no-retire-s1'], record });

  assert.equal(manager.retireDeadHost, null, 'precondition: no collaborator was supplied');
  assert.equal(declareHostDead(manager, hostId, 2), true);
  assert.equal(exitEvents.length, 0, 'even with no collaborator the exit is emitted asynchronously, not inline');

  await flushMicrotasks();
  assert.deepEqual(exitEvents, [
    { sessionId: 'no-retire-s1', event: { exitCode: 1, signal: null, hostClosed: true, reason: 'adopted-redial-exhausted', hostRetired: false, hostPidAliveAtDeclare: true } },
  ], 'no collaborator degrades to hostRetired:false, never a suppressed exit');
  assert.deepEqual(hostEvents, [['host-exit', { hostId, kind: 'adopted' }]], 'the host-exit announcement is unchanged');
});

test('a recovery-protected host short-circuits before hostRecordForId / retireDeadHost is ever touched', async () => {
  const hostId = 'protected-retire-host';
  const { manager, calls } = makeRetireManager({
    hostId, sessionIds: ['protected-retire-s1'],
    record: { hostId, kind: 'pool', pid: process.pid, socketPath: '/tmp/protected.sock', sessionIds: ['protected-retire-s1'] },
    isRecoveryProtectedHost: () => true,
    retireDeadHost: () => assert.fail('a recovery-protected host must never be retired'),
  });

  assert.equal(declareHostDead(manager, hostId, 5), false, 'the early return is still synchronous and false');
  assert.deepEqual(calls, [], 'nothing at all is touched for a protected host (no record read, no unregister)');
  assert.equal(manager.hosts.size, 1, 'the adapters are retained');
});

