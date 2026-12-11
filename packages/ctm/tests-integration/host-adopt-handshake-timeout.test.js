'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const net = require('node:net');
const path = require('node:path');
const test = require('node:test');
const { createSessionHostManager } = require('../lib/session-host-manager');

test('adoptHost rejects when a connected control socket never completes the state handshake', async () => {
  const dataDir = fs.mkdtempSync(path.join('/tmp', 'ctm-adopt-silent-'));
  const socketPath = path.join(dataDir, 'silent.sock');
  const peers = new Set();
  const server = net.createServer((socket) => {
    peers.add(socket);
    socket.on('close', () => peers.delete(socket));
  });
  await new Promise((resolve, reject) => server.listen(socketPath, resolve).once('error', reject));
  const manager = createSessionHostManager({ usePool: true, dataDir, logger: { log() {}, warn() {} } });
  try {
    // One-sided race, so the shrunk deadline is safe: the peer accepts the connection and never writes a
    // state reply, so the handshake deadline is the only event that can settle this call. The production
    // default is ADOPT_DIAL_TIMEOUT_MS = 3000 (lib/session-host-manager.js:254, applied at :717/:1257),
    // and the dial helper has no disabling value -- `Math.max(0, Number(timeoutMs) || 5000)` (:64) reads 0
    // as "unset" and falls back to 5000, so the deadline here is the subject and cannot be removed. The
    // deadline is also stall-credited (lib/host-dial-stall-clock.js), so load extends it instead of
    // misfiring; the rejection reason below is the verdict, never how long the deadline took.
    await assert.rejects(
      manager.adoptHost({ record: { hostId: 'silent', kind: 'pool', pid: process.pid, socketPath }, timeoutMs: 100 }), /* timing-keep: one-sided; the silent host never writes a state reply */
      /control socket handshake timed out/,
    );
  } finally {
    for (const socket of peers) socket.destroy();
    await new Promise((resolve) => server.close(resolve));
    await fs.promises.rm(dataDir, { recursive: true, force: true });
  }
});
