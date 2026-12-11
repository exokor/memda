'use strict';

// Adopted-host readiness:
// the "wedged host is killed -> its adopted sessions come back" chain starts with
// the adopted control connection closing. Before the fix the close
// chain never fired: adoptHost's `adapters` Map stores `{ adapter }` wrappers (the shape it
// RESOLVES to), but the conn 'close' handler destructured the entry straight into
// `adapter`, so the wrapper's `.closed` was always undefined and
// `this.hosts.get(sessionId) !== adapter` was always true -- every session hit
// `continue`, no synthetic exit was emitted, startup tasks stayed 'running' and
// the registry record was never removed (zombie tabs).
//
// This is a REAL SessionHostManager adopting a fake unix-socket host (protocol
// frames only, no forked worker) that is then killed.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const net = require('node:net');
const path = require('node:path');
const test = require('node:test');

const { createSessionHostManager } = require('../lib/session-host-manager');
const { listHostRecords } = require('../lib/host-registry');
const { spawn } = require('node:child_process');
const { createFrameDecoder, encodeFrame, PROTOCOL_VERSION, FLOOR_VERSION } = require('../lib/host-control-protocol');
const { hashClosureFiles } = require('../lib/host-closure-hash');
const { waitFor } = require('../../../tools/wait-for');

function startFakeHost(socketPath, sessions) {
  const peers = new Set();
  const server = net.createServer((socket) => {
    peers.add(socket);
    socket.on('close', () => peers.delete(socket));
    socket.on('error', () => { /* expected: peer torn down by the test */ });
    const decoder = createFrameDecoder({
      onFrame: (msg) => {
        if (msg?.type !== 'hello') return;
        // The same state frame a real host sends (workers/session-host-pool-process.js:519):
        // the dialer refuses a host without a matching floor version and a closure hash
        // (lib/host-runtime-compatibility.js). An empty closure hashes the same on both
        // sides, so the fake host is 'compatible', not 'upgrade-pending'.
        socket.write(encodeFrame({
          type: 'state', protocolVersion: PROTOCOL_VERSION, floorVersion: FLOOR_VERSION,
          closureHash: hashClosureFiles([]), closureFiles: [], sessions,
        }));
      },
      onError: () => { try { socket.destroy(); } catch { /* expected: already gone */ } },
    });
    socket.on('data', (chunk) => decoder.push(chunk));
  });
  return { server, peers };
}

test('F0: killing an adopted host emits a terminal exit for every session (via the redial ladder) and removes its registry record', async () => {
  const dataDir = fs.mkdtempSync(path.join('/tmp', 'ctm-adopt-close-'));
  const socketPath = path.join(dataDir, 'fake-host.sock');
  const sessionA = 'aaaaaaaa-0000-4000-8000-000000000001';
  const sessionB = 'bbbbbbbb-0000-4000-8000-000000000002';
  const { server, peers } = startFakeHost(socketPath, [
    { sessionId: sessionA, phase: 'running', headlessReady: true, cols: 120, rows: 30 },
    { sessionId: sessionB, phase: 'running', headlessReady: true, cols: 120, rows: 30 },
  ]);
  await new Promise((resolve, reject) => server.listen(socketPath, resolve).once('error', reject));
  const manager = createSessionHostManager({ usePool: true, dataDir, logger: { log() {}, warn() {} } });
  // The host record needs a live pid that is not this test process: terminateAll() signals an
  // adopted host's record pid, and process.pid would SIGTERM the test itself.
  const standIn = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1 << 30)'], { stdio: 'ignore' });
  try {
    const hostId = 'pool-fake-1';
    // No dial deadline is passed -- adoptHost falls back to its own default
    // (ADOPT_DIAL_TIMEOUT_MS = 3000, lib/session-host-manager.js:257), the same value
    // this call used to spell out. The fake host answers hello immediately, so the
    // dial ends on the state frame either way.
    const { adapters } = await manager.adoptHost({
      record: { hostId, kind: 'pool', pid: standIn.pid, socketPath },
    });
    assert.equal(adapters.size, 2, 'both running sessions must be adopted');

    // I6: the manager must ANNOUNCE the death so the primary's readiness ledger
    // can drop this hostId (otherwise its miss history outlives the process and
    // a later host reusing the same `pool-<pid>` inherits it).
    const hostExits = [];
    manager.on('host-exit', (e) => hostExits.push(e));

    const exits = new Map();
    for (const [sessionId, entry] of adapters) {
      entry.adapter.onExit((event) => exits.set(sessionId, event));
      assert.equal(manager.hosts.get(sessionId), entry.adapter, 'adoption must route through this.hosts');
    }

    // The registry record write is fire-and-forget -- wait for it to land so the
    // removal assertion below cannot pass simply because it never existed.
    await waitFor(async () => (await listHostRecords(dataDir)).some((r) => r.hostId === hostId), {
      label: 'host record written to registry',
    });

    // Kill the host: every peer socket dies, exactly like a SIGKILLed host process.
    for (const socket of peers) socket.destroy();
    server.close();

    // redial ladder: 5 dial attempts (each with its own dial timeout) before the host is declared dead
    await waitFor(() => exits.size === 2, { label: 'both sessions receive a synthetic exit' });
    for (const sessionId of [sessionA, sessionB]) {
      const event = exits.get(sessionId);
      assert.ok(event, `session ${sessionId} must receive a synthetic exit`);
      assert.equal(event.reason, 'adopted-redial-exhausted', 'exit must arrive via the redial ladder\'s terminal path');
      assert.equal(event.hostClosed, true, 'exit must be flagged hostClosed so the server takes the host-death path');
      assert.equal(manager.hosts.has(sessionId), false, 'the dead adapter must be unregistered from routing');
    }

    await waitFor(async () => !(await listHostRecords(dataDir)).some((r) => r.hostId === hostId), {
      label: 'host record removed from registry',
    });

    assert.deepEqual(
      hostExits.map((e) => e.hostId),
      [hostId],
      'the manager must emit exactly one host-exit for the dead adopted host',
    );
  } finally {
    await manager.terminateAll();
    try { standIn.kill('SIGKILL'); } catch { /* expected: terminateAll may already have signalled it */ }
    try { server.close(); } catch { /* expected: may already be closed */ }
    await fs.promises.rm(dataDir, { recursive: true, force: true });
  }
});
