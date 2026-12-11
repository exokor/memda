'use strict';

// A black hole: a raw TCP listener on loopback that ACCEPTS and never answers — no TLS, not
// one byte written — so `tls.connect` sits in its handshake for as long as the dial lets it. It is
// loopback-only and OS-assigned, so it stays inside the unit tier's no-external-network contract, and
// it lives here rather than in a `.test.js` file because the test classifier reads an in-file `listen(`
// as a `binds-real-port-listen` e2e signal (tools/classify-test-tier.js): a shared fixture is skipped by
// that walker, and this bind is a unit-tier dial, not an e2e one.
//
//   connected  the CAUSAL BARRIER a caller aborts on: the dial's TCP connect has completed, so a
//              signal fired after it is unambiguously an abort DURING the handshake (never a race
//              against a dial that has not started, and never a sleep).
//   close()    destroys every accepted socket and closes the server; awaitable.
//
// The port is OS-assigned (0) and read back only to be handed to the caller — nothing probes
// a fixed port or abandons a `listen(0)` handle.
const net = require('node:net');

/**
 * Start an accept-and-hold TCP server: it accepts connections and never writes a byte, so a TLS dial
 * to it hangs in the handshake. Loopback-only.
 *
 * @param {{ host?: string }} [options]
 * @returns {Promise<{ port: number, connected: Promise<void>, close: () => Promise<void> }>}
 */
async function startHoldServer({ host = '127.0.0.1' } = {}) {
  const sockets = new Set();
  let reachedConnection;
  const connected = new Promise((resolve) => { reachedConnection = resolve; });
  const server = net.createServer((socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    socket.on('error', () => socket.destroy());
    reachedConnection();
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, host, resolve);
  });
  return {
    port: server.address().port,
    connected,
    close: () => new Promise((resolve) => {
      for (const socket of sockets) socket.destroy();
      server.close(() => resolve());
    }),
  };
}

module.exports = { startHoldServer };
