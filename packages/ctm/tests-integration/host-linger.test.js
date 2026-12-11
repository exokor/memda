'use strict';

// A session-host child no longer dies the instant
// its fork-IPC channel closes -- it enters a bounded LINGER instead (PTYs keep
// running, output keeps feeding the mirror) until a fresh control connection
// cancels it or the TTL expires. This is a real pool-child harness: it forks the
// actual workers/session-host-pool-process.js and drives it purely over its control
// socket (same pattern as tests/host-socket-protocol.test.js), so these tests
// exercise the worker's real disconnect/linger/shutdown-intent logic, not a mock.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const net = require('node:net');
const path = require('node:path');
const test = require('node:test');
const { fork, execSync } = require('node:child_process');

const { resolveRealNode } = require('../lib/real-node');
const { createFrameDecoder, encodeFrame } = require('../lib/host-control-protocol');
const { hangGuardMsFor } = require('../../../tools/wait-for');
const { sigkillSessionHost } = require('../tests/helpers/session-host-kill');

// Test-side wait deadline = the file's hang guard, never a shorter literal.
const HANG_GUARD_MS = hangGuardMsFor(__filename);

function tmpDataDir(prefix) {
  // Unix domain socket paths are length-capped (sun_path, ~104 bytes on macOS) --
  // see tests/host-socket-protocol.test.js's identical note. Use '/tmp' directly.
  return fs.mkdtempSync(path.join('/tmp', prefix));
}

// Same thin control-socket client as tests/host-socket-protocol.test.js.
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

// Fork with the SAME shape lib/session-host-manager.js now
// uses (detached: true) so the detachment assertion below exercises the real
// mechanism, not a hand-picked substitute. stdio stays 'pipe' (not a log fd) here
// purely so test failures still show host stderr in the runner's own output.
function forkPoolChild({ socketPath, snapshotDir }) {
  const env = {
    ...process.env,
    CTM_HOST_CONTROL_SOCKET: socketPath,
    CTM_PROCESS_ROLE: 'ctm-session-host-pool',
  };
  if (snapshotDir) env.CTM_HOST_SNAPSHOT_DIR = snapshotDir;
  return fork(path.join(__dirname, '..', 'workers', 'session-host-pool-process.js'), [], {
    cwd: path.join(__dirname, '..'),
    execPath: resolveRealNode(),
    env,
    detached: true,
    stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
  });
}

function pgidOf(pid) {
  return execSync(`ps -o pgid= -p ${pid}`, { encoding: 'utf8' }).trim();
}

async function startCatSession(client, sessionId) {
  client.send({
    type: 'start',
    sessionId,
    cmd: '/bin/cat',
    args: [],
    cwd: '/tmp',
    env: process.env,
    cols: 40,
    rows: 8,
  });
  await client.waitFor((m) => m.type === 'started' && m.sessionId === sessionId);
}

test('host linger (a): channel loss survives; a new socket connection cancels linger and resumes control', async (t) => {
  const dataDir = tmpDataDir('ctm-host-linger-a-');
  const socketPath = path.join(dataDir, 'pool.sock');
  const child = forkPoolChild({ socketPath });
  t.after(async () => {
    try { sigkillSessionHost(child); } catch { /* expected: may already be gone */ }
    await fs.promises.rm(dataDir, { recursive: true, force: true }).catch(() => {});
  });

  // 'ready' is sent from the control socket's listen callback (workers/session-host-pool-process.js), so it is connectable now.
  await waitForEvent(child, 'message', (msg) => msg?.type === 'ready');

  // Detachment: the child's process group must differ from ours --
  // lib/session-host-manager.js's fork() sites now pass detached: true.
  assert.notEqual(pgidOf(child.pid), pgidOf(process.pid), 'detached host must be in its own process group');

  const clientA = await connectAndHello(socketPath, 'test-a');
  const sessionId = `linger-a-${Date.now()}`;
  await startCatSession(clientA, sessionId);

  // Destroy BOTH control channels without ever sending a shutdown message: sever
  // the fork-IPC channel, then close the only live socket connection.
  // Absence proof by causal barrier (no real-time window): record any exit from here on; the
  // fresh echo through clientB below is a later round trip the host can only serve if it stayed up.
  let exited = false;
  child.once('exit', () => { exited = true; });
  child.disconnect();
  clientA.conn.destroy();

  // The host must still be alive -- process.kill(pid, 0) throws iff the pid is gone.
  assert.doesNotThrow(() => process.kill(child.pid, 0), 'host must survive total control-channel loss (linger, not suicide)');

  // A brand-new socket connection resumes control (this also proves linger-cancel:
  // hello -> state shows the still-running session, and the PTY still echoes).
  const clientB = await connectAndHello(socketPath, 'test-a-2');
  t.after(() => { try { clientB.conn.destroy(); } catch { /* expected */ } });
  const state = clientB.frames.find((m) => m.type === 'state');
  assert.equal(state.sessions.length, 1);
  assert.equal(state.sessions[0].sessionId, sessionId);
  assert.equal(state.sessions[0].phase, 'running');

  clientB.send({ type: 'input', sessionId, data: 'still-lingering\n' });
  await clientB.waitFor((m) => m.type === 'data' && m.sessionId === sessionId && String(m.data).includes('still-lingering'));
  assert.equal(exited, false, 'host must survive total control-channel loss (linger, not suicide)');
  assert.doesNotThrow(() => process.kill(child.pid, 0), 'host must survive total control-channel loss (linger, not suicide)');
});

test('host linger (b): explicit user-intent shutdown still tears everything down', async (t) => {
  const dataDir = tmpDataDir('ctm-host-linger-b-');
  const socketPath = path.join(dataDir, 'pool.sock');
  const child = forkPoolChild({ socketPath });
  t.after(async () => {
    try { sigkillSessionHost(child); } catch { /* expected: may already be gone */ }
    await fs.promises.rm(dataDir, { recursive: true, force: true }).catch(() => {});
  });

  // 'ready' is sent from the control socket's listen callback (workers/session-host-pool-process.js), so it is connectable now.
  await waitForEvent(child, 'message', (msg) => msg?.type === 'ready');

  const clientA = await connectAndHello(socketPath, 'test-b');
  t.after(() => { try { clientA.conn.destroy(); } catch { /* expected */ } });
  const sessionId = `linger-b-${Date.now()}`;
  await startCatSession(clientA, sessionId);

  const exitPromise = waitForEvent(child, 'exit');
  // Missing intent treats as 'user' for backward compat -- assert that explicitly too.
  clientA.send({ type: 'shutdown-all' });
  const [code] = await exitPromise;
  assert.equal(code, 0);
  assert.throws(() => process.kill(child.pid, 0), 'user-intent shutdown must leave no surviving child (PTY dead too)');
});

test('host linger (c): restart-intent shutdown acks immediately and lingers instead of exiting', async (t) => {
  const dataDir = tmpDataDir('ctm-host-linger-c-');
  const socketPath = path.join(dataDir, 'pool.sock');
  const child = forkPoolChild({ socketPath });
  t.after(async () => {
    try { sigkillSessionHost(child); } catch { /* expected: may already be gone */ }
    await fs.promises.rm(dataDir, { recursive: true, force: true }).catch(() => {});
  });

  // 'ready' is sent from the control socket's listen callback (workers/session-host-pool-process.js), so it is connectable now.
  await waitForEvent(child, 'message', (msg) => msg?.type === 'ready');

  const clientA = await connectAndHello(socketPath, 'test-c');
  t.after(() => { try { clientA.conn.destroy(); } catch { /* expected */ } });
  const sessionId = `linger-c-${Date.now()}`;
  await startCatSession(clientA, sessionId);

  // The plain (no-sessionId) 'shutdown' message's ack type
  // is 'shutdown-ack' -- see the sibling test below for 'shutdown-all's own
  // 'shutdown-all-ack' (the type the manager's pool-wide terminateAll() wait
  // actually keys on).
  // Absence proof by causal barrier: record any exit; the post-ack echo below is a later ordered
  // round trip through the same host, so a host that exited on restart-intent cannot serve it.
  let exited = false;
  child.once('exit', () => { exited = true; });
  clientA.send({ type: 'shutdown', intent: 'restart' });
  await clientA.waitFor((m) => m.type === 'shutdown-ack');

  assert.doesNotThrow(() => process.kill(child.pid, 0), 'restart-intent shutdown must ack without killing the host');

  // The session must still be alive too (restart-intent entered linger, not a kill).
  clientA.send({ type: 'input', sessionId, data: 'still-here\n' });
  await clientA.waitFor((m) => m.type === 'data' && m.sessionId === sessionId && String(m.data).includes('still-here'));
  assert.equal(exited, false, 'restart-intent shutdown must ack without killing the host');
  assert.doesNotThrow(() => process.kill(child.pid, 0), 'restart-intent shutdown must ack without killing the host');
});

test('host linger (c2): restart-intent shutdown-all acks with shutdown-all-ack, not shutdown-ack', async (t) => {
  // lib/session-host-manager.js's
  // pool-wide terminateAll() waits on 'shutdown-all-ack' specifically (both today's
  // real terminateAll() and the future {intent:'restart'} caller) -- a
  // {shutdown-all, intent:'restart'} that replied 'shutdown-ack' would never
  // satisfy that wait and would always burn the full ack timeout.
  const dataDir = tmpDataDir('ctm-host-linger-c2-');
  const socketPath = path.join(dataDir, 'pool.sock');
  const child = forkPoolChild({ socketPath });
  t.after(async () => {
    try { sigkillSessionHost(child); } catch { /* expected: may already be gone */ }
    await fs.promises.rm(dataDir, { recursive: true, force: true }).catch(() => {});
  });

  // 'ready' is sent from the control socket's listen callback (workers/session-host-pool-process.js), so it is connectable now.
  await waitForEvent(child, 'message', (msg) => msg?.type === 'ready');

  const clientA = await connectAndHello(socketPath, 'test-c2');
  t.after(() => { try { clientA.conn.destroy(); } catch { /* expected */ } });
  const sessionId = `linger-c2-${Date.now()}`;
  await startCatSession(clientA, sessionId);

  // Absence proof by causal barrier, as in (c): the post-ack echo is the later ordered event.
  let exited = false;
  child.once('exit', () => { exited = true; });
  clientA.send({ type: 'shutdown-all', intent: 'restart' });
  const ack = await clientA.waitFor((m) => m.type === 'shutdown-ack' || m.type === 'shutdown-all-ack');
  assert.equal(ack.type, 'shutdown-all-ack', 'shutdown-all must ack with shutdown-all-ack, matching the manager\'s pool-wide wait');

  assert.doesNotThrow(() => process.kill(child.pid, 0), 'restart-intent shutdown-all must ack without killing the host');

  clientA.send({ type: 'input', sessionId, data: 'still-here-c2\n' });
  await clientA.waitFor((m) => m.type === 'data' && m.sessionId === sessionId && String(m.data).includes('still-here-c2'));
  assert.equal(exited, false, 'restart-intent shutdown-all must ack without killing the host');
  assert.doesNotThrow(() => process.kill(child.pid, 0), 'restart-intent shutdown-all must ack without killing the host');
});

test('host linger (d): TTL expiry snapshots the session and exits 89', async (t) => {
  const dataDir = tmpDataDir('ctm-host-linger-d-');
  const socketPath = path.join(dataDir, 'pool.sock');
  const snapshotDir = path.join(dataDir, 'scrollback');
  const child = forkPoolChild({ socketPath, snapshotDir });
  t.after(async () => {
    try { sigkillSessionHost(child); } catch { /* expected: may already be gone */ }
    await fs.promises.rm(dataDir, { recursive: true, force: true }).catch(() => {});
  });

  // 'ready' is sent from the control socket's listen callback (workers/session-host-pool-process.js), so it is connectable now.
  await waitForEvent(child, 'message', (msg) => msg?.type === 'ready');

  const clientA = await connectAndHello(socketPath, 'test-d');
  t.after(() => { try { clientA.conn.destroy(); } catch { /* expected */ } });
  const sessionId = `linger-d-${Date.now()}`;
  await startCatSession(clientA, sessionId);
  clientA.send({ type: 'input', sessionId, data: 'snapshot-me\n' });
  await clientA.waitFor((m) => m.type === 'data' && m.sessionId === sessionId && String(m.data).includes('snapshot-me'));

  const exitPromise = waitForEvent(child, 'exit');
  // A no-env-flag test seam: an optional per-message lingerMs override the
  // manager never sets in production.
  clientA.send({ type: 'shutdown-all', intent: 'restart', lingerMs: 150 });
  await clientA.waitFor((m) => m.type === 'shutdown-all-ack');
  const [code] = await exitPromise;
  assert.equal(code, 89);

  // Causal barrier: onLingerExpire() awaits the snapshot's temp+rename write before process.exit(89),
  // so the exit event above already orders the artifact's arrival.
  const snapshotFile = path.join(snapshotDir, `${sessionId}.scrollback.json`);
  assert.ok(fs.existsSync(snapshotFile), 'linger-TTL expiry must have written a snapshot artifact');
  const record = JSON.parse(fs.readFileSync(snapshotFile, 'utf8'));
  assert.equal(typeof record.data, 'string');
  assert.match(record.data, /snapshot-me/);
});
