'use strict';

// `detectProxyCandidates` — the on-demand
// probe that PROPOSES candidate proxies. It is CTM-side (`packages/shared/network/egress-detect.js`, never
// mirrored into the installer) and it applies nothing by itself.
//
// Hermetic by construction: every "proxy" here is a local `http` server on 127.0.0.1 port 0 in THIS
// process, so no probe ever reaches the real `api.anthropic.com` — the CONNECT tunnel is destroyed
// at the status line and no TLS byte is exchanged. The WSL cases inject a canned `/proc` through
// the platform seam (`packages/shared/platform/wsl.js`), never a real file.

const http = require('node:http');
const { test, after } = require('node:test');
const assert = require('node:assert/strict');

const { detectProxyCandidates, DETECT_PORTS, DETECT_PROBE_TARGET } = require('../network/egress-detect');

function listen(server) {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve(server.address().port));
  });
}

const openServers = [];
after(() => {
  for (const server of openServers) server.close();
});

function answerConnect(server, statusLine) {
  server.on('connect', (req, socket) => { socket.write(statusLine); socket.destroy(); });
  return server;
}

test('only a 200 CONNECT makes a port a candidate; a closed port and a 400 proxy do not', async () => {
  // A fake proxy that answers the CONNECT with 200, and one that answers 400 — both local, both port 0.
  const good = http.createServer((req, res) => { res.writeHead(400); res.end(); });
  answerConnect(good, 'HTTP/1.1 200 Connection established\r\n\r\n');
  const bad = http.createServer((req, res) => { res.writeHead(400); res.end(); });
  answerConnect(bad, 'HTTP/1.1 400 Bad Request\r\n\r\n');
  openServers.push(good, bad);
  const goodPort = await listen(good);
  const badPort = await listen(bad);
  const closed = http.createServer();
  const closedPort = await listen(closed);
  await new Promise((resolve) => closed.close(resolve));

  const found = await detectProxyCandidates({ ports: [goodPort, badPort, closedPort] });
  const urls = found.map((candidate) => candidate.url);
  assert.ok(urls.includes(`http://127.0.0.1:${goodPort}`), `expected the 200 proxy in ${JSON.stringify(urls)}`);
  assert.ok(!urls.includes(`http://127.0.0.1:${badPort}`), 'a 400 answer is not a candidate');
  assert.ok(!urls.includes(`http://127.0.0.1:${closedPort}`), 'a closed port is not a candidate');
  const hit = found.find((candidate) => candidate.port === goodPort);
  assert.deepEqual(hit, { url: `http://127.0.0.1:${goodPort}`, host: '127.0.0.1', port: goodPort, source: 'loopback' });
});

test('a WSL2 /proc/version adds the parsed default gateway; a non-WSL host does not', async () => {
  // The route gateway is little-endian hex; 0100007F -> 127.0.0.1, so a local fake proxy can stand in
  // and the candidate is returned with source 'wsl-gateway' — proving the bytes were parsed, not shelled.
  const procs = {
    '/proc/version': 'Linux version 5.15.90.1-microsoft-standard-WSL2 (gcc)',
    '/proc/net/route': 'Iface\tDestination\tGateway\tFlags\tRefCnt\tUse\tMetric\tMask\neth0\t00000000\t0100007F\t0003\t0\t0\t0\t00000000\n',
  };
  const fakeFs = { readFileSync: (file) => { if (!(file in procs)) throw new Error(`no ${file}`); return procs[file]; } };
  const gateway = answerConnect(http.createServer(), 'HTTP/1.1 200 Connection established\r\n\r\n');
  openServers.push(gateway);
  const gatewayPort = await listen(gateway);

  const wsl = await detectProxyCandidates({ platform: 'linux', fsImpl: fakeFs, ports: [gatewayPort], timeoutMs: 200 });
  assert.ok(wsl.some((candidate) => candidate.source === 'wsl-gateway' && candidate.host === '127.0.0.1' && candidate.port === gatewayPort),
    `expected a parsed wsl-gateway candidate in ${JSON.stringify(wsl)}`);

  const nonWsl = await detectProxyCandidates({ platform: 'darwin', fsImpl: fakeFs, ports: [gatewayPort], timeoutMs: 200 });
  assert.ok(nonWsl.every((candidate) => candidate.source === 'loopback'), 'darwin never probes a WSL gateway');
  assert.ok(nonWsl.some((candidate) => candidate.source === 'loopback' && candidate.port === gatewayPort));

  // Never throws even when /proc is entirely unreadable (the non-Linux shape).
  const empty = await detectProxyCandidates({ platform: 'linux', fsImpl: { readFileSync: () => { throw new Error('ENOENT'); } }, ports: [gatewayPort], timeoutMs: 200 });
  assert.ok(empty.every((candidate) => candidate.source === 'loopback'));
});

test('DETECT_PORTS are the three documented client defaults and the probe authority is anthropic', () => {
  assert.deepEqual([...DETECT_PORTS], [7890, 7897, 10809]);
  assert.equal(DETECT_PROBE_TARGET, 'api.anthropic.com:443');
});

test('a probe timeout is a non-candidate, not a throw (never throws)', async () => {
  // A server that ACCEPTS the connection and then answers nothing: the 1 ms probe times out.
  const silent = http.createServer();
  silent.on('connect', () => { /* expected: never answer — the probe must time itself out */ });
  openServers.push(silent);
  const port = await listen(silent);
  const found = await detectProxyCandidates({ ports: [port], timeoutMs: 1 });
  assert.deepEqual(found.filter((candidate) => candidate.port === port), []);
});
