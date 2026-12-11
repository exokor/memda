'use strict';

// `directFetch` is the fetch-shaped
// escape from Node's start-time env proxy, built on `http(s).request` + `directAgent()` because no
// bundled undici exists to build a `dispatcher:` from (measured: see egress-proxy.test.js).
//
// Hermetic by construction: every server is a local `http` server on 127.0.0.1 port 0 in THIS
// process, and the child that proves the switch runs with NO_PROXY EMPTY so that 127.0.0.1 is NOT
// bypassed — otherwise the "global fetch is proxied" half would prove nothing.

const http = require('node:http');
const net = require('node:net');
const path = require('node:path');
const { Readable } = require('node:stream');
const { spawn } = require('node:child_process');
const { test, after } = require('node:test');
const assert = require('node:assert/strict');

const { directFetch, meshFetch, egressProxyActive } = require('../network/egress-proxy');

const MODULE_PATH = path.join(__dirname, '..', 'network', 'egress-proxy.js');

function listen(server) {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve(server.address().port));
  });
}

const openServers = [];
after(() => { for (const server of openServers) server.close(); });

// A counting forward proxy. Node's built-in env proxy TUNNELS via CONNECT even for an `http:` target
// (measured here), so the proxy completes the tunnel with a real `net` pipe — that is what lets the
// global-fetch half of the test below succeed and prove the comparison is not vacuous.
function countingProxy() {
  const hits = [];
  const server = http.createServer((req, res) => { hits.push(req.url); res.writeHead(200, { 'content-type': 'text/plain' }); res.end('PROXY'); });
  server.on('connect', (req, clientSocket, head) => {
    hits.push(`CONNECT ${req.url}`);
    const [host, port] = String(req.url).split(':');
    const upstream = net.connect(Number(port), host, () => {
      clientSocket.write('HTTP/1.1 200 Connection established\r\n\r\n');
      if (head && head.length) upstream.write(head);
      upstream.pipe(clientSocket);
      clientSocket.pipe(upstream);
    });
    upstream.on('error', () => clientSocket.destroy());
    clientSocket.on('error', () => upstream.destroy());
  });
  openServers.push(server);
  return { server, hits };
}

function targetServer() {
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => { body += chunk; });
    req.on('end', () => {
      if (req.url === '/json') { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ ok: true, method: req.method })); return; }
      if (req.url === '/echo') { res.writeHead(200, { 'content-type': 'text/plain' }); res.end(`echo:${body}`); return; }
      if (req.url === '/stream') { res.writeHead(200); res.end('streamed-response-body'); return; }
      res.writeHead(404, { 'content-type': 'text/plain' }); res.end('nope');
    });
  });
  openServers.push(server);
  return server;
}

function runChild(code, extraEnv) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, ['-e', code], {
      env: { PATH: process.env.PATH, HOME: process.env.HOME, ...extraEnv },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let out = ''; let err = '';
    child.stdout.on('data', (chunk) => { out += chunk; });
    child.stderr.on('data', (chunk) => { err += chunk; });
    child.on('close', () => resolve({ out: out.trim(), err: err.trim() }));
  });
}

test('under the env switch directFetch makes ZERO proxy hits; global fetch is really proxied', async () => {
  const { server: proxy, hits } = countingProxy();
  const target = targetServer();
  const proxyPort = await listen(proxy);
  const targetPort = await listen(target);
  const proxyUrl = `http://127.0.0.1:${proxyPort}`;

  // NO_PROXY EMPTY on purpose: with the loopback bypass in place, even the global fetch would go
  // direct (M6) and the comparison below would be vacuous.
  const env = {
    NODE_USE_ENV_PROXY: '1', HTTPS_PROXY: proxyUrl, HTTP_PROXY: proxyUrl,
    https_proxy: proxyUrl, http_proxy: proxyUrl, NO_PROXY: '', no_proxy: '',
    TARGET_PORT: String(targetPort),
  };
  const result = await runChild(`
    const { directFetch } = require(${JSON.stringify(MODULE_PATH)});
    (async () => {
      const url = 'http://127.0.0.1:' + process.env.TARGET_PORT + '/json';
      const direct = await directFetch(url);
      const directBody = await direct.text();
      const global = await fetch(url);
      process.stdout.write(JSON.stringify({ directStatus: direct.status, directBody, globalStatus: global.status, globalBody: await global.text() }));
    })().catch((error) => { process.stdout.write('ERR:' + (error && error.message)); });
  `, env);

  assert.equal(result.err, '');
  const parsed = JSON.parse(result.out);
  const body = JSON.stringify({ ok: true, method: 'GET' });
  assert.equal(parsed.directStatus, 200);
  assert.equal(parsed.directBody, body, 'directFetch reaches the target itself');
  assert.equal(parsed.globalStatus, 200);
  assert.equal(parsed.globalBody, body, 'the global fetch reaches the target through the proxy, so the env switch is really in effect');
  assert.deepEqual(hits, [`CONNECT 127.0.0.1:${targetPort}`], 'ONE proxy hit — the global fetch; directFetch made none');
});

test('meshFetch uses directFetch while the proxy is active and the global fetch otherwise', async () => {
  // Inactive branch: meshFetch is the global fetch — proven by substituting a sentinel.
  const realFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response('SENTINEL');
  const previous = process.env.NODE_USE_ENV_PROXY;
  try {
    delete process.env.NODE_USE_ENV_PROXY;
    assert.equal(egressProxyActive(), false);
    const viaGlobal = await meshFetch('http://127.0.0.1:1/never-dialed');
    assert.equal(await viaGlobal.text(), 'SENTINEL', 'inactive: meshFetch is the global fetch');

    process.env.NODE_USE_ENV_PROXY = '1';
    process.env.HTTPS_PROXY = 'http://127.0.0.1:1';
    assert.equal(egressProxyActive(), true);
    const target = targetServer();
    const port = await listen(target);
    const viaDirect = await meshFetch(`http://127.0.0.1:${port}/json`);
    assert.equal(await viaDirect.text(), JSON.stringify({ ok: true, method: 'GET' }), 'active: meshFetch is directFetch');
  } finally {
    globalThis.fetch = realFetch;
    if (previous === undefined) delete process.env.NODE_USE_ENV_PROXY; else process.env.NODE_USE_ENV_PROXY = previous;
    delete process.env.HTTPS_PROXY;
  }
});

test('directFetch: JSON round trip, streamed request body and streamed response body', async () => {
  const target = targetServer();
  const port = await listen(target);

  const posted = await directFetch(`http://127.0.0.1:${port}/json`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ a: 1 }),
  });
  assert.equal(posted.status, 200);
  assert.deepEqual(await posted.json(), { ok: true, method: 'POST' });
  assert.equal(posted.headers.get('content-type'), 'application/json');

  // A streamed REQUEST body (Node Readable) reaches the target byte-for-byte.
  const echoed = await directFetch(`http://127.0.0.1:${port}/echo`, {
    method: 'POST', body: Readable.from(['streamed', '-', 'request']),
  });
  assert.equal(await echoed.text(), 'echo:streamed-request');

  // A streamed RESPONSE body reads through a real global Response body stream.
  const streamed = await directFetch(`http://127.0.0.1:${port}/stream`);
  assert.ok(streamed.body && typeof streamed.body.getReader === 'function', 'response.body is a web ReadableStream');
  let text = '';
  const reader = streamed.body.getReader();
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    text += Buffer.from(value).toString();
  }
  assert.equal(text, 'streamed-response-body');
});

test('directFetch: a 404 status passes through untouched (no throw, no redirect)', async () => {
  const target = targetServer();
  const port = await listen(target);
  const response = await directFetch(`http://127.0.0.1:${port}/missing`);
  assert.equal(response.status, 404);
  assert.equal(response.statusText, 'Not Found');
  assert.equal(await response.text(), 'nope');
  assert.equal(response.redirected, false);
});

test('directFetch: an abort rejects with the fetch AbortError name', async () => {
  const target = http.createServer((req, res) => { /* never answers; the signal must win */ });
  openServers.push(target);
  const port = await listen(target);
  await assert.rejects(
    directFetch(`http://127.0.0.1:${port}/slow`, { signal: AbortSignal.timeout(60) }),
    (error) => error && error.name === 'AbortError',
  );
});

test('directFetch: redirects are manual by default, followed same-origin only on request', async () => {
  const server = http.createServer((req, res) => {
    if (req.url === '/start') { res.writeHead(302, { location: '/end' }); res.end(); return; }
    if (req.url === '/end') { res.writeHead(200); res.end('arrived'); return; }
    res.writeHead(404); res.end();
  });
  openServers.push(server);
  const port = await listen(server);

  const manual = await directFetch(`http://127.0.0.1:${port}/start`);
  assert.equal(manual.status, 302, 'default is redirect: manual — the 3xx is returned as-is');
  assert.equal(manual.headers.get('location'), '/end');

  const followed = await directFetch(`http://127.0.0.1:${port}/start`, { redirect: 'follow' });
  assert.equal(followed.status, 200);
  assert.equal(await followed.text(), 'arrived');
});

test('directFetch refuses a non-http(s) scheme rather than dialing it', async () => {
  await assert.rejects(directFetch('ftp://127.0.0.1/x'), (error) => error instanceof TypeError);
});
