'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { testFetch } = require('../tools/test-http');

function startServer(handler, configure = () => {}) {
  const server = http.createServer(handler);
  configure(server);
  const sockets = new Set();
  let connections = 0;
  server.on('connection', (socket) => {
    connections += 1;
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({
    url: `http://127.0.0.1:${server.address().port}`,
    connections: () => connections,
    close: () => new Promise((done) => { for (const socket of sockets) socket.destroy(); server.close(done); }),
  })));
}

test('200 sequential requests to a server with a 1 ms keepAliveTimeout each use their own closed connection and none is reset', async () => {
  const seen = [];
  const server = await startServer((req, res) => {
    seen.push(req.headers.connection);
    res.end('ok');
  }, (s) => { s.keepAliveTimeout = 1; });
  try {
    for (let i = 0; i < 200; i += 1) {
      const res = await testFetch(`${server.url}/n/${i}`);
      assert.equal(res.status, 200);
      assert.equal(await res.text(), 'ok');
    }
    // No pooled socket: every request opened a connection and asked the server to close it,
    // so the server's idle timer never has a socket a later request could reuse.
    assert.equal(server.connections(), 200);
    assert.deepEqual([...new Set(seen)], ['close']);
  } finally {
    await server.close();
  }
});

test('testFetch sends method, headers and a JSON body and returns a fetch Response', async () => {
  const server = await startServer((req, res) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      res.setHeader('Content-Type', 'application/json');
      res.setHeader('Set-Cookie', ['a=1', 'b=2']);
      res.statusCode = 201;
      res.end(JSON.stringify({ method: req.method, auth: req.headers.authorization, length: req.headers['content-length'], body: JSON.parse(Buffer.concat(chunks).toString()) }));
    });
  });
  try {
    const res = await testFetch(new URL('/x', server.url), {
      method: 'post',
      headers: new Headers({ Authorization: 'Bearer t', 'Content-Type': 'application/json' }),
      body: JSON.stringify({ a: 1 }),
    });
    assert.ok(res instanceof Response);
    assert.equal(res.status, 201);
    assert.equal(res.ok, true);
    assert.equal(res.url, `${server.url}/x`);
    assert.equal(res.headers.get('content-type'), 'application/json');
    assert.deepEqual(res.headers.getSetCookie(), ['a=1', 'b=2']);
    assert.deepEqual(await res.json(), { method: 'POST', auth: 'Bearer t', length: '7', body: { a: 1 } });
  } finally {
    await server.close();
  }
});

test('testFetch streams a chunked body as it arrives (an SSE reader sees the first event before the response ends)', async () => {
  let finish;
  const server = await startServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    res.write('data: one\n\n');
    finish = () => res.end('data: two\n\n');
  });
  try {
    const res = await testFetch(`${server.url}/sse`);
    const reader = res.body.getReader();
    const first = await reader.read();
    assert.equal(Buffer.from(first.value).toString(), 'data: one\n\n');
    finish();
    let rest = '';
    for (let chunk = await reader.read(); !chunk.done; chunk = await reader.read()) rest += Buffer.from(chunk.value).toString();
    assert.equal(rest, 'data: two\n\n');
  } finally {
    await server.close();
  }
});

test('testFetch resolves a 204 and a HEAD with a null body', async () => {
  const server = await startServer((req, res) => {
    if (req.method === 'HEAD') { res.setHeader('X-Probe', 'yes'); res.end(); return; }
    res.statusCode = 204;
    res.end();
  });
  try {
    const empty = await testFetch(`${server.url}/e`, { method: 'DELETE' });
    assert.equal(empty.status, 204);
    assert.equal(empty.body, null);
    const head = await testFetch(`${server.url}/h`, { method: 'HEAD' });
    assert.equal(head.status, 200);
    assert.equal(head.headers.get('x-probe'), 'yes');
    assert.equal(head.body, null);
  } finally {
    await server.close();
  }
});

test('testFetch names the request and the socket error when nothing listens, and never retries', async () => {
  const server = await startServer((req, res) => res.end());
  const url = `${server.url}/gone`;
  await server.close();
  await assert.rejects(testFetch(url, { method: 'POST', body: 'x' }), (error) => {
    assert.match(error.message, /^testFetch POST http:\/\/127\.0\.0\.1:\d+\/gone: ECONNREFUSED: /);
    assert.equal(error.cause.code, 'ECONNREFUSED');
    return true;
  });
});

test('testFetch rejects an aborted request with the signal reason, as fetch does', async () => {
  const server = await startServer(() => { /* never answers: the abort is the only way out */ });
  try {
    const controller = new AbortController();
    const pending = testFetch(`${server.url}/hang`, { signal: controller.signal });
    controller.abort();
    await assert.rejects(pending, (error) => error === controller.signal.reason && error.name === 'AbortError');
  } finally {
    await server.close();
  }
});
