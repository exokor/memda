'use strict';

// Intent-aware teardown at the SessionHostManager
// level. A RESTART must leave a hosted session's pool child + PTY running (its
// detached host lingers; the next boot's registry
// sweep) while a real user-intent shutdown kills exactly as today. This is a
// real pool-child harness (forks the actual workers/session-host-pool-process.js
// via the manager, same as tests/host-socket-protocol.test.js's), so it
// exercises SessionHostManager.terminateAll()'s real intent branching end to end
// -- not a mock of the pool child.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const net = require('node:net');
const path = require('node:path');
const test = require('node:test');

const { createSessionHostManager } = require('../lib/session-host-manager');
const { listHostRecords } = require('../lib/host-registry');
const { createFrameDecoder, encodeFrame } = require('../lib/host-control-protocol');
const { waitFor, hangGuardMsFor } = require('../../../tools/wait-for');
const { sigkillSessionHost } = require('../tests/helpers/session-host-kill');

// Test-side wait deadline = the file's hang guard, never a shorter literal.
const HANG_GUARD_MS = hangGuardMsFor(__filename);

// Same thin control-socket client as tests/host-linger.test.js /
// tests/host-socket-protocol.test.js. Used here to prove PTY liveness
// independently of the OLD manager's own (deliberately torn-down) in-memory
// `hosts` map -- terminateAll() clears that bookkeeping unconditionally since
// production exits the whole process right after it returns; a fresh socket
// dial is what real adoption path will do too, so it is the faithful
// way to prove "still alive" here.
function connectControlClient(socketPath) {
  const conn = net.createConnection(socketPath);
  const frames = [];
  const waiters = [];
  const decoder = createFrameDecoder({
    onFrame: (msg) => {
      frames.push(msg);
      for (let i = waiters.length - 1; i >= 0; i -= 1) {
        if (waiters[i].predicate(msg)) {
          const [waiter] = waiters.splice(i, 1);
          clearTimeout(waiter.timer);
          waiter.resolve(msg);
        }
      }
    },
    onError: () => { try { conn.destroy(); } catch { /* expected: already gone */ } },
  });
  conn.on('data', (chunk) => decoder.push(chunk));
  return {
    conn,
    frames,
    send(obj) { conn.write(encodeFrame(obj)); },
    waitFor(predicate, timeoutMs = HANG_GUARD_MS) {
      const already = frames.find(predicate);
      if (already) return Promise.resolve(already);
      const startedAt = Date.now();
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          const idx = waiters.findIndex((w) => w.predicate === predicate);
          if (idx >= 0) waiters.splice(idx, 1);
          reject(new Error(`Timed out waiting for control frame after ${Date.now() - startedAt}ms`));
        }, timeoutMs);
        waiters.push({ predicate, resolve, timer });
      });
    },
  };
}

async function connectAndHello(socketPath, serverBootId) {
  const client = connectControlClient(socketPath);
  await new Promise((resolve, reject) => {
    client.conn.once('connect', resolve);
    client.conn.once('error', reject);
  });
  client.send({ type: 'hello', serverBootId, lastSeq: 0 });
  await client.waitFor((m) => m.type === 'state');
  return client;
}

function tmpDataDir(prefix) {
  // Unix domain socket paths are length-capped (sun_path, ~104 bytes on macOS) --
  // see tests/host-socket-protocol.test.js's identical note. Use '/tmp' directly.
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
  }, { intervalMs: 20, label: 'host registry record written' });
  return records;
}

test('terminateAll({intent:"restart"}) acks fast, leaves the pool child + PTY alive, and keeps the registry record', async () => {
  const dataDir = tmpDataDir('ctm-host-restart-intent-a-');
  const manager = createSessionHostManager({
    usePool: true,
    logger: { log() {}, warn() {} },
    dataDir,
  });
  const sessionId = `restart-intent-a-${Date.now()}`;
  let poolChildPid = null;
  try {
    const host = manager.createPty({
      sessionId,
      cmd: '/bin/cat',
      args: [],
      cwd: '/tmp',
      env: process.env,
      cols: 40,
      rows: 8,
    });
    await waitForEvent(host._events, 'started');

    const records = await waitForRegistryRecord(dataDir);
    assert.equal(records.length, 1);
    assert.equal(records[0].kind, 'pool');
    poolChildPid = records[0].pid;
    assert.ok(pidAlive(poolChildPid), 'pool child must be alive before terminateAll');

    // The verdict is the ack EVENT (a mismatched restart-intent ack type -- class of
    // bug -- would fall through the ack timeout without it), never an elapsed time.
    let ackSeen = false;
    manager.once('shutdown-all-ack', () => { ackSeen = true; });
    // TerminateAll must close the ref'd pool control socket it opened (the pool child
    // stays alive under restart intent, so only the manager can have closed it).
    // The control-socket dial is async; wait for the event that it is installed.
    await waitFor(() => manager._poolSocketConn != null, { label: 'pool control socket installed' });
    const controlConn = manager._poolSocketConn;
    await manager.terminateAll({ intent: 'restart' });
    assert.equal(ackSeen, true, 'terminateAll({intent:"restart"}) must receive the pool shutdown-all-ack');
    assert.equal(controlConn.destroyed, true, 'terminateAll must destroy the pool control socket');

    assert.ok(pidAlive(poolChildPid), 'restart intent must NOT kill the pool child');

    const afterRecords = await listHostRecords(dataDir);
    assert.equal(afterRecords.length, 1, 'registry record must still be present after a restart-intent terminateAll');
    assert.equal(afterRecords[0].hostId, records[0].hostId);

    // PTY must still be alive too. Dial the pool's own control socket fresh
    // (terminateAll() clears the OLD manager's in-memory `hosts` map
    // unconditionally, since production exits the whole process right after --
    // a fresh dial is what real adoption path does too, so it is the
    // faithful way to prove liveness here rather than reusing the torn-down
    // manager's routing).
    const client = await connectAndHello(afterRecords[0].socketPath, 'restart-intent-a-verify');
    try {
      const state = client.frames.find((m) => m.type === 'state');
      assert.equal(state.sessions.length, 1);
      assert.equal(state.sessions[0].sessionId, sessionId);
      assert.equal(state.sessions[0].phase, 'running');
      client.send({ type: 'input', sessionId, data: 'still-alive-after-restart\n' });
      // A real end-to-end round trip through the forked pool child's PTY (the very thing being
      // proven alive); waits on the EVENT (a matching data frame), bounded only by the hang guard.
      await client.waitFor(
        (m) => m.type === 'data' && m.sessionId === sessionId && String(m.data).includes('still-alive-after-restart'),
      );
    } finally {
      try { client.conn.destroy(); } catch { /* expected: best-effort */ }
    }
  } finally {
    // The pool child is deliberately lingering (that's the point of this test) --
    // this harness owns it and must reap it itself; nothing else will.
    if (poolChildPid && pidAlive(poolChildPid)) {
      try { sigkillSessionHost(poolChildPid); } catch { /* expected: already gone */ }
    }
    await fs.promises.rm(dataDir, { recursive: true, force: true }).catch(() => {});
  }
});

test('terminateAll({intent:"user"}) still kills the pool child and removes the registry record', async () => {
  const dataDir = tmpDataDir('ctm-host-restart-intent-b-');
  const manager = createSessionHostManager({
    usePool: true,
    logger: { log() {}, warn() {} },
    dataDir,
  });
  const sessionId = `restart-intent-b-${Date.now()}`;
  try {
    const host = manager.createPty({
      sessionId,
      cmd: '/bin/cat',
      args: [],
      cwd: '/tmp',
      env: process.env,
      cols: 40,
      rows: 8,
    });
    await waitForEvent(host._events, 'started');

    const records = await waitForRegistryRecord(dataDir);
    assert.equal(records.length, 1);
    const poolChildPid = records[0].pid;
    assert.ok(pidAlive(poolChildPid));

    // Grab a direct handle to the pool child BEFORE terminateAll() clears the
    // manager's own reference to it, so we can observe its real 'exit' event.
    const poolChild = manager._poolChild;
    assert.ok(poolChild, 'manager must hold a live pool child reference before terminateAll');
    const exitPromise = waitForEvent(poolChild, 'exit');

    // Explicit 'user' intent -- byte-identical to today's real-kill path.
    await manager.terminateAll({ intent: 'user' });
    await exitPromise;

    await waitFor(() => !pidAlive(poolChildPid), { intervalMs: 20, label: 'pool child pid gone' });
    assert.equal(pidAlive(poolChildPid), false, 'user intent must kill the pool child');

    const after = await waitFor(async () => (await listHostRecords(dataDir)).length === 0, { intervalMs: 20, label: 'host registry record removed' });
    assert.ok(after, 'registry record must be removed after a user-intent terminateAll');
  } finally {
    await fs.promises.rm(dataDir, { recursive: true, force: true }).catch(() => {});
  }
});

test('(default opts): terminateAll() with no argument still defaults to user intent (kills + removes record)', async () => {
  const dataDir = tmpDataDir('ctm-host-restart-intent-default-');
  const manager = createSessionHostManager({
    usePool: true,
    logger: { log() {}, warn() {} },
    dataDir,
  });
  const sessionId = `restart-intent-default-${Date.now()}`;
  try {
    const host = manager.createPty({
      sessionId,
      cmd: '/bin/cat',
      args: [],
      cwd: '/tmp',
      env: process.env,
      cols: 40,
      rows: 8,
    });
    await waitForEvent(host._events, 'started');

    const records = await waitForRegistryRecord(dataDir);
    const poolChildPid = records[0].pid;

    await manager.terminateAll();

    await waitFor(() => !pidAlive(poolChildPid), { intervalMs: 20, label: 'pool child pid gone' });
    assert.equal(pidAlive(poolChildPid), false, 'default (no-arg) terminateAll must still kill the pool child');

    const after = await waitFor(async () => (await listHostRecords(dataDir)).length === 0, { intervalMs: 20, label: 'host registry record removed' });
    assert.ok(after);
  } finally {
    await fs.promises.rm(dataDir, { recursive: true, force: true }).catch(() => {});
  }
});
