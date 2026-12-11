'use strict';

const { createShutdownRequestDispatcher } = require('../../lib/brain-owner-signal-drain');

// Coordinated owner lifetime — the gating contracts for the process/thread
// transports and the client-side shutdown request, plus the cohesive close-drain
// contract they offset.
//
// They live in this helper (brain-owner-worker-client.test.js is FROZEN at its current
// size) and are registered from that entry file by ONE call. These are the same gating
// tests — no skips, no deletions — just owned next to the module whose subject they
// exercise. Every fixture resolves its runtime paths from the SUPPLIED worker path, so
// relocating this file cannot break a generated fixture.
//
// The fixtures are REAL production owners (initDb:false, process transport, no DB is
// ever opened) in their own detached process GROUP, so a group signal reaches both the
// fixture parent and the owner child exactly as production does. They are never the
// primary daemon and never one of this suite's own processes.

/**
 * Registers every owner-lifetime contract on the caller's `test`. The entry file
 * supplies the fixtures it already owns (test/assert/fs/os/path/fork/waitFor and its
 * script writers); nothing here re-implements them.
 */
function registerSignalDrainContracts(context = {}) {
  const {
    test, assert, fs, os, path, fork, waitFor, makeFakeProcess, BrainOwnerWorkerClient, REAL_WORKER_PATH, HANG_PROCESS,
  } = context;
  const NO_OP_LOGGER = { log() {}, warn() {}, error() {} };

  const CLOSE_DELTA_PROCESS = `
    let completed = 0;
    let failed = 0;
    const queued = [];
    process.send({ type: 'ready', status: { ready: true, completed, failed, pending: 0 } });
    process.on('message', (msg) => {
      if (msg.type === 'request' && msg.op === 'prior') {
        completed += 1;
        process.send({ type: 'status', status: { ready: true, completed, failed, pending: 0 } });
        process.send({ type: 'response', requestId: msg.requestId, result: { ok: true } });
        return;
      }
      if (msg.type === 'request') {
        queued.push(msg);
        process.send({ type: 'status', status: { ready: true, completed, failed, pending: queued.length } });
        return;
      }
      if (msg.type !== 'close') return;
      const baseline = { completed, failed };
      for (const item of queued.splice(0)) {
        if (item.op === 'succeed-during-close') {
          completed += 1;
          process.send({ type: 'response', requestId: item.requestId, result: { ok: true } });
        } else {
          failed += 1;
          process.send({ type: 'response', requestId: item.requestId, error: { message: 'expected close failure' } });
        }
      }
      process.send({
        type: 'closed',
        drained: (completed - baseline.completed) + (failed - baseline.failed),
        succeeded: completed - baseline.completed,
        failed: failed - baseline.failed,
        dropped: 0,
        rejectedAfterClose: 0,
        status: { ready: false, completed, failed, pending: 0 },
      }, () => process.disconnect());
    });
  `;

  const SHUTDOWN_REQUEST_PROCESS = `
    process.send({ type: 'ready', status: { ready: true } });
    process.on('message', (msg) => {
      if (!msg || typeof msg !== 'object') return;
      if (msg.type === 'close') { process.send({ type: 'closed' }); process.disconnect(); return; }
      // Ping/pong is the causal barrier: a later event on the SAME ordered IPC channel.
      if (msg.type === 'ping') { process.send({ type: 'pong', n: msg.n }); return; }
      if (msg.type === 'signal') { process.send({ type: 'shutdown-request', signal: msg.signal }); return; }
      if (msg.type === 'request') process.send({ type: 'response', requestId: msg.requestId, result: { ok: true } });
    });
  `;

  function makeOwnerSignalFixture() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-owner-signal-fixture-'));
    const fixturePath = path.join(dir, 'owner-signal-fixture.js');
    // Resolved from the SUPPLIED worker path, never __dirname: relocating this helper
    // must not change what the generated fixture requires.
    const clientModule = path.join(path.resolve(REAL_WORKER_PATH, '..', '..'), 'lib', 'brain-owner-worker-client.js');
    fs.writeFileSync(fixturePath, `
      'use strict';
      const { BrainOwnerWorkerClient } = require(${JSON.stringify(clientModule)});
      const send = (msg) => { try { process.send(msg); } catch { /* the harness is gone; nothing left to report to */ } };
      const requests = [];
      const client = new BrainOwnerWorkerClient({
        dbPath: ${JSON.stringify(path.join(dir, 'never-opened.db'))},
        workerPath: ${JSON.stringify(REAL_WORKER_PATH)},
        initDb: false,
        transport: 'process',
        logger: { log() {}, warn() {}, error() {} },
        onShutdownRequest: (signal) => { requests.push(signal); send({ type: 'shutdown_request', signal, count: requests.length }); },
      });
      process.on('SIGTERM', () => send({ type: 'parent_signal', signal: 'SIGTERM' }));
      process.on('SIGINT', () => send({ type: 'parent_signal', signal: 'SIGINT' }));
      process.on('message', async (msg) => {
        if (!msg || typeof msg !== 'object') return;
        if (msg.type === 'probe') {
          try { const status = await client.drain(); send({ type: 'probe_result', n: msg.n, ok: true, ownerReady: status.ready === true }); }
          catch (err) { send({ type: 'probe_result', n: msg.n, ok: false, code: (err && err.code) || null }); }
          return;
        }
        if (msg.type === 'finish') {
          const owner = client._worker;
          const ownerExit = owner
            ? new Promise((resolve) => owner.once('exit', (code, signal) => resolve({ code, signal })))
            : Promise.resolve({ code: null, signal: null });
          const result = await client.close();
          const exit = await ownerExit;
          const status = client.getStatus();
          send({ type: 'owner_exit', code: exit.code, signal: exit.signal, lastExitCode: status.lastExitCode, lastExitSignal: status.lastExitSignal, forced: result.forced === true });
          send({ type: 'closed', shutdownRequests: requests.length });
          try { process.disconnect(); } catch { /* already disconnected */ }
        }
      });
      client.start().then(() => {
        send({ type: 'ready', ownerPid: client._worker.pid });
      }).catch((err) => {
        send({ type: 'fixture_error', code: (err && err.code) || 'start_failed', message: err && err.message });
        process.exitCode = 1;
      });
    `, 'utf8');
    return {
      fixturePath,
      cleanup() {
        fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
      },
    };
  }

  function startOwnerSignalFixture(fixturePath) {
    const child = fork(fixturePath, [], { detached: true, stdio: ['ignore', 'ignore', 'pipe', 'ipc'] });
    const seen = [];
    child.on('message', (msg) => seen.push(msg));
    // Registered BEFORE any wait: the fixture disconnects right after its last frame,
    // so an exit listener added later could miss an already-exited child.
    const exited = new Promise((resolve) => child.once('exit', (code, signal) => resolve({ code, signal })));
    return { child, seen, exited };
  }

  function killFixtureGroup(child, signal) {
    try { process.kill(-child.pid, signal); } catch { /* the group is already gone */ }
  }

  test('a process-GROUP SIGTERM asks the parent to shut down once, and the owner keeps serving until close', async () => {
    const fixture = makeOwnerSignalFixture();
    const { child, seen, exited } = startOwnerSignalFixture(fixture.fixturePath);
    try {
      await waitFor(() => seen.find((msg) => msg.type === 'ready'), { label: 'the owner fixture became ready' });
      assert.ok(Number.isInteger(seen.find((msg) => msg.type === 'ready').ownerPid), 'the fixture owns a real forked owner process');

      // The supervisor's cgroup sweep signals the WHOLE group: fixture parent AND owner child.
      killFixtureGroup(child, 'SIGTERM');
      await waitFor(
        () => seen.some((msg) => msg.type === 'parent_signal') && seen.some((msg) => msg.type === 'shutdown_request'),
        { label: 'the parent handled its signal and the owner asked it to shut down' },
      );
      assert.deepStrictEqual(
        seen.filter((msg) => msg.type === 'shutdown_request').map((msg) => msg.signal),
        ['SIGTERM'],
        'one bounded, literal shutdown request',
      );

      // Causal barrier on the owner's own ordered channel: the owner still ANSWERS a
      // real request after the signal (the parent still needs its writes).
      child.send({ type: 'probe', n: 1 });
      await waitFor(() => seen.find((msg) => msg.type === 'probe_result' && msg.n === 1), { label: 'the owner answered after the group signal' });
      assert.equal(seen.find((msg) => msg.type === 'probe_result' && msg.n === 1).ok, true);

      // Two more signals (SIGINT + SIGTERM) must coalesce into the ONE request, proven
      // by two further round-trips on that same ordered channel.
      killFixtureGroup(child, 'SIGINT');
      killFixtureGroup(child, 'SIGTERM');
      child.send({ type: 'probe', n: 2 });
      child.send({ type: 'probe', n: 3 });
      await waitFor(() => seen.some((msg) => msg.type === 'probe_result' && msg.n === 3), { label: 'the owner answered twice more' });
      assert.equal(seen.filter((msg) => msg.type === 'shutdown_request').length, 1, 'both signals coalesce once per child lifetime');

      child.send({ type: 'finish' });
      await waitFor(() => seen.find((msg) => msg.type === 'closed'), { label: 'the fixture closed the owner' });
      const ownerExit = seen.find((msg) => msg.type === 'owner_exit');
      assert.equal(ownerExit.code, 0, 'the owner exits normally, never killed by the forwarded signal');
      assert.equal(ownerExit.signal, null);
      assert.equal(ownerExit.lastExitCode, 0, 'getStatus preserves the real exit code');
      assert.equal(ownerExit.lastExitSignal, null, 'process transport reports the real (null) signal');
      assert.equal(ownerExit.forced, false, 'a coordinated close is not the forced/kill path');
      assert.equal(seen.find((msg) => msg.type === 'closed').shutdownRequests, 1);

      assert.deepEqual(await exited, { code: 0, signal: null }, 'the fixture process itself exits normally');
    } finally {
      killFixtureGroup(child, 'SIGKILL');
      fixture.cleanup();
    }
  });

  test('a parent-ONLY signal leaves the owner untouched and produces no shutdown request', async () => {
    const fixture = makeOwnerSignalFixture();
    const { child, seen } = startOwnerSignalFixture(fixture.fixturePath);
    try {
      await waitFor(() => seen.find((msg) => msg.type === 'ready'), { label: 'the owner fixture became ready' });
      // Signal ONLY the fixture pid, never the group: the owner has no reason to react.
      child.kill('SIGTERM');
      await waitFor(() => seen.some((msg) => msg.type === 'parent_signal'), { label: 'the parent handled its own signal' });

      child.send({ type: 'probe', n: 1 });
      await waitFor(() => seen.find((msg) => msg.type === 'probe_result' && msg.n === 1), { label: 'the owner is unaffected and still serving' });
      assert.equal(seen.some((msg) => msg.type === 'shutdown_request'), false, 'the owner never saw a signal');

      child.send({ type: 'finish' });
      await waitFor(() => seen.find((msg) => msg.type === 'closed'), { label: 'the fixture closed the owner' });
      const ownerExit = seen.find((msg) => msg.type === 'owner_exit');
      assert.equal(ownerExit.code, 0);
      assert.equal(ownerExit.signal, null, 'existing close/disconnect bound is untouched: a normal exit, no signal');
    } finally {
      killFixtureGroup(child, 'SIGKILL');
      fixture.cleanup();
    }
  });

  test('the worker-thread transport installs NO process signal listeners', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-owner-thread-signals-'));
    const workerPath = path.join(dir, 'thread-signal-probe.js');
    fs.writeFileSync(workerPath, `
      'use strict';
      const { parentPort } = require('node:worker_threads');
      // Loading the REAL owner module in a worker_thread must leave this thread's
      // process signal table alone (a thread dies with its process).
      require(${JSON.stringify(REAL_WORKER_PATH)});
      parentPort.postMessage({
        type: 'thread-signal-listeners',
        sigterm: process.listenerCount('SIGTERM'),
        sigint: process.listenerCount('SIGINT'),
      });
    `, 'utf8');
    const client = new BrainOwnerWorkerClient({
      dbPath: path.join(dir, 'never-opened.db'),
      workerPath,
      transport: 'worker',
      initDb: false,
      logger: NO_OP_LOGGER,
    });
    try {
      const frames = [];
      const started = client.start();
      const worker = client._worker;
      assert.equal(worker.constructor.name, 'Worker', 'worker_threads transport');
      worker.on('message', (msg) => { if (msg?.type === 'thread-signal-listeners') frames.push(msg); });
      await started;
      await waitFor(() => frames.length === 1, { label: 'the worker thread reported its own signal table' });
      assert.equal(frames[0].sigterm, 0, 'no SIGTERM listener in worker-thread mode');
      assert.equal(frames[0].sigint, 0, 'no SIGINT listener in worker-thread mode');
    } finally {
      await client.close({ timeoutMs: 0 }).catch(() => {});
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
    }
  });

  test('the client validates and coalesces the owner shutdown-request once per generation', async () => {
    const fake = makeFakeProcess(SHUTDOWN_REQUEST_PROCESS);
    const requests = [];
    const client = new BrainOwnerWorkerClient({
      dbPath: '/tmp/example-shutdown-request-owner.db',
      workerPath: fake.workerPath,
      transport: 'process',
      logger: NO_OP_LOGGER,
      onShutdownRequest: (signal) => requests.push(signal),
    });
    try {
      await client.start();
      const pongs = [];
      client._worker.on('message', (msg) => { if (msg?.type === 'pong') pongs.push(msg.n); });
      client._worker.postMessage({ type: 'signal', signal: 'SIGTERM' });
      await waitFor(() => requests.length === 1, { label: 'the first shutdown request reached the callback' });

      // A non-literal signal is never accepted, and the second real signal coalesces.
      // The pong is a LATER event on the same ordered IPC channel, so it proves both
      // earlier frames were already delivered when the assertion below runs.
      client._worker.postMessage({ type: 'signal', signal: 'SIGKILL' });
      client._worker.postMessage({ type: 'signal', signal: 'SIGINT' });
      client._worker.postMessage({ type: 'ping', n: 1 });
      await waitFor(() => pongs.includes(1), { label: 'the owner port echoed the barrier ping' });
      assert.deepStrictEqual(requests, ['SIGTERM'], 'exactly one validated signal per live worker generation');
    } finally {
      await client.close({ timeoutMs: 0 }).catch(() => {});
      fake.cleanup();
    }
  });

  test('with no onShutdownRequest a standalone client gracefully closes itself instead of hanging', async () => {
    const fake = makeFakeProcess(SHUTDOWN_REQUEST_PROCESS);
    const client = new BrainOwnerWorkerClient({
      dbPath: '/tmp/example-standalone-shutdown-request.db',
      workerPath: fake.workerPath,
      transport: 'process',
      logger: NO_OP_LOGGER,
    });
    try {
      await client.start();
      client._worker.postMessage({ type: 'signal', signal: 'SIGTERM' });
      await waitFor(() => client.getStatus().closed === true, { label: 'the client closed itself without a handler' });
      assert.equal(client.getStatus().ready, false);
    } finally {
      await client.close({ timeoutMs: 0 }).catch(() => {});
      fake.cleanup();
    }
  });

  // The dispatcher must CONTAIN the handler it delivers to. agent.js
  // installs its async `shutdown`, and a rejection escaping a bare `handler(signal)`
  // would surface as an unhandled rejection on the owner-client IPC pump. The one
  // shared containment policy closes the real owner client exactly once per
  // generation — for the immediate delivery AND for the boot-time replay.
  test('a shutdown handler that returns a REJECTING promise is contained at dispatch and at boot replay', async () => {
    const closes = [];
    const rejections = [];
    const onUnhandled = (reason) => rejections.push(reason);
    process.on('unhandledRejection', onUnhandled);
    try {
      const immediate = createShutdownRequestDispatcher({
        closeOwnerClient: () => { closes.push('immediate'); },
        logger: NO_OP_LOGGER,
      });
      immediate.install(async () => { throw new Error('owner shutdown rejected'); });
      assert.equal(immediate.dispatch('SIGTERM'), true, 'an accepted signal still reports the one-shot boolean');
      assert.equal(immediate.dispatch('SIGINT'), false, 'one-shot: a second signal is never delivered');
      await waitFor(() => closes.length === 1, { label: 'the contained fallback closed the owner client once' });
      await new Promise((resolve) => setImmediate(resolve));
      assert.deepEqual(closes, ['immediate'], 'the fallback close runs exactly once, never per retry');
      assert.deepEqual(rejections, [], 'the rejected shutdown never becomes an unhandled rejection');

      const replay = createShutdownRequestDispatcher({
        closeOwnerClient: () => { closes.push('replay'); },
        logger: NO_OP_LOGGER,
      });
      assert.equal(replay.dispatch('SIGINT'), true, 'held while no handler exists yet');
      assert.equal(replay.install(async () => { throw new Error('replayed owner shutdown rejected'); }), true);
      await waitFor(() => closes.length === 2, { label: 'the boot replay fallback closed the owner client once' });
      await new Promise((resolve) => setImmediate(resolve));
      assert.deepEqual(closes, ['immediate', 'replay'], 'each generation falls back exactly once');
      assert.deepEqual(rejections, [], 'the replayed rejection is contained too');
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });

  test('a shutdown handler that THROWS synchronously is contained at dispatch and at boot replay', async () => {
    const closes = [];
    const immediate = createShutdownRequestDispatcher({
      closeOwnerClient: () => { closes.push('immediate'); },
      logger: NO_OP_LOGGER,
    });
    immediate.install(() => { throw new Error('sync owner shutdown exploded'); });
    assert.equal(immediate.dispatch('SIGTERM'), true, 'a sync throw never escapes the dispatcher');
    await waitFor(() => closes.length === 1, { label: 'the contained fallback closed the owner client once' });
    assert.deepEqual(closes, ['immediate'], 'the fallback close runs exactly once');

    const replay = createShutdownRequestDispatcher({
      closeOwnerClient: () => { closes.push('replay'); },
      logger: NO_OP_LOGGER,
    });
    replay.dispatch('SIGINT');
    assert.equal(replay.install(() => { throw new Error('replayed sync throw'); }), true);
    await waitFor(() => closes.length === 2, { label: 'the boot replay fallback closed the owner client once' });
    assert.deepEqual(closes, ['immediate', 'replay'], 'each generation falls back exactly once');
  });

  test('getStatus and the exit error carry the real exit code AND signal (process transport)', async () => {
    const fake = makeFakeProcess(HANG_PROCESS);
    const client = new BrainOwnerWorkerClient({
      dbPath: '/tmp/example-owner-signal-status.db',
      workerPath: fake.workerPath,
      transport: 'process',
      requestTimeoutMs: 0, // no request timer: the kill below is the only settlement
      logger: NO_OP_LOGGER,
    });
    try {
      await client.start();
      const worker = client._worker;
      const pending = client.request('slow');
      worker.kill('SIGKILL');
      await assert.rejects(
        () => pending,
        (err) => err?.code === 'MEMDA_BRAIN_OWNER_WORKER_EXITED'
          && err.exitSignal === 'SIGKILL'
          && err.exitCode === null
          && /on SIGKILL/.test(err.message),
      );
      const status = client.getStatus();
      assert.equal(status.lastExitCode, null, 'a signalled child has no exit code');
      assert.equal(status.lastExitSignal, 'SIGKILL', 'the real signal is preserved, never invented');
    } finally {
      await client.close({ timeoutMs: 0 }).catch(() => {});
      fake.cleanup();
    }
  });


  test('BrainOwnerWorkerClient close reports only close-drain deltas with separate outcomes', async () => {
    const fake = makeFakeProcess(CLOSE_DELTA_PROCESS);
    const client = new BrainOwnerWorkerClient({
      dbPath: '/tmp/example-close-delta-brain.db',
      workerPath: fake.workerPath,
      transport: 'process',
      requestTimeoutMs: 0, // no request timer: a real process must not race a wall-clock deadline under host load
      logger: NO_OP_LOGGER,
    });
    try {
      await client.request('prior');
      const succeeds = client.request('succeed-during-close');
      const fails = client.request('fail-during-close');
      await new Promise((resolve) => setImmediate(resolve));
      const closePromise = client.close({ timeoutMs: 0 });
      const [outcomes, closeResult] = await Promise.all([
        Promise.allSettled([succeeds, fails]),
        closePromise,
      ]);
      assert.deepEqual(
        outcomes.map((outcome) => outcome.status),
        ['fulfilled', 'rejected'],
        outcomes.map((outcome) => outcome.reason?.message || outcome.value?.id || '').join(' | '),
      );
      assert.equal(closeResult.succeeded, 1);
      assert.equal(closeResult.failed, 1);
      assert.equal(closeResult.dropped, 0);
      assert.equal(closeResult.drained, 2, 'the lifetime operation before close must not count as drained');
      assert.equal(closeResult.lifetimeSucceeded, 2);
      assert.equal(closeResult.lifetimeFailed, 1);
    } finally {
      await client.close().catch(() => {});
      fake.cleanup();
    }
  });
}

module.exports = { registerSignalDrainContracts };
