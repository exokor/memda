'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const WebSocket = require('ws');
const {
  closeWebSocketClients,
  installHttpConnectionTracking,
  stopAcceptingHttpRequests,
} = require('../lib/graceful-shutdown');

function listen(server) {
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve(server.address().port));
  });
}

test('stopAcceptingHttpRequests closes idle and active HTTP sockets with a bounded force step', async () => {
  let releaseActive;
  const activeStarted = new Promise((resolve) => {
    releaseActive = resolve;
  });
  let markHoldSeen;
  const holdSeen = new Promise((resolve) => {
    markHoldSeen = resolve;
  });
  const server = http.createServer((req, res) => {
    if (req.url === '/hold') {
      markHoldSeen();
      activeStarted.then(() => {
        if (!res.destroyed) res.end('released');
      });
      return;
    }
    res.end('ok');
  });
  const listener = { id: 'test-http', server, started: false };
  installHttpConnectionTracking([listener]);
  const port = await listen(server);
  listener.started = true;

  const agent = new http.Agent({ keepAlive: true });
  await new Promise((resolve, reject) => {
    http.get({ host: '127.0.0.1', port, path: '/', agent }, (res) => {
      res.resume();
      res.on('end', resolve);
    }).on('error', reject);
  });

  const held = http.get({ host: '127.0.0.1', port, path: '/hold', agent });
  held.on('error', () => {});
  await holdSeen;

  // No shrunk production timeout: the force step (25 ms) always wins the
  // same-tick race against the production default (2 000 ms,
  // lib/graceful-shutdown.js:4), and the assertion below is that it did.
  const result = await stopAcceptingHttpRequests([listener], {
    forceAfterMs: 25,
  });
  releaseActive();
  agent.destroy();

  assert.equal(listener.started, false);
  assert.equal(result[0].id, 'test-http');
  assert.equal(result[0].timedOut, undefined);
});

test('closeWebSocketClients gracefully closes tracked noServer clients and terminates stragglers', async () => {
  const server = http.createServer();
  const wss = new WebSocket.Server({ noServer: true });
  server.on('upgrade', (req, socket, head) => {
    wss.handleUpgrade(req, socket, head, (ws) => wss.emit('connection', ws, req));
  });
  const port = await listen(server);
  const client = new WebSocket(`ws://127.0.0.1:${port}`);
  const closeEvent = new Promise((resolve) => {
    client.on('close', (code, reason) => resolve({ code, reason: reason.toString() }));
  });
  await new Promise((resolve) => wss.once('connection', resolve));

  const result = await closeWebSocketClients(wss, {
    code: 1012,
    reason: 'CTM restart',
    graceMs: 250,
  });
  const closed = await closeEvent;
  server.close();

  assert.equal(result.total, 1);
  assert.equal(result.terminated, 0);
  assert.equal(closed.code, 1012);
  assert.equal(closed.reason, 'CTM restart');
});
