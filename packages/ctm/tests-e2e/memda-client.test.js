'use strict';

const http = require('node:http');
const test = require('node:test');
const assert = require('node:assert/strict');

const memdaClient = require('../lib/memda-client');

function listen(server) {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
}

async function closeServer(server) {
  if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
}

function getJson(port, path = '/') {
  return new Promise((resolve, reject) => {
    const request = http.get({ host: '127.0.0.1', port, path }, (response) => {
      let body = '';
      response.setEncoding('utf8');
      response.on('data', (chunk) => { body += chunk; });
      response.on('end', () => resolve({ status: response.statusCode, body: JSON.parse(body || '{}') }));
    });
    request.on('error', reject);
  });
}

function writeSse(res, event) {
  res.write(`data: ${JSON.stringify(event)}\n\n`);
}

// A promise the test resolves explicitly -- the causal barrier of choice: the wait ends
// on the state the next assertion reads, never on a clock.
function deferred() {
  let resolve;
  const promise = new Promise((resolver) => { resolve = resolver; });
  return { promise, resolve };
}

// Causal barrier for "the reader consumed what the server just wrote". setImmediate is
// deliberately NOT faked (`mock.timers` is enabled for 'setTimeout' only), so this resumes in the
// check phase -- after the poll phase has delivered the read that a synchronous write to a
// loopback socket made available.
function readerDrained() {
  return new Promise((resolve) => setImmediate(resolve));
}

test('requestSse rejects on handler errors without crashing the process', async () => {
  const server = http.createServer((req, res) => {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
      Connection: 'keep-alive',
    });
    writeSse(res, { type: 'error', message: 'provider failed', providerError: { provider: 'fake' } });
    res.end();
  });

  await new Promise((resolve, reject) => {
    server.on('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });

  try {
    const { port } = server.address();
    await assert.rejects(
      memdaClient.requestSse('/stream', {
        port,
        onEvent: (event) => {
          if (event.type === 'error') throw new Error(event.message);
        },
      }),
      /provider failed/
    );
  } finally {
    await new Promise(resolve => server.close(resolve));
  }
});

test('requestSse fails a silent stream with a typed idle-timeout error', async (t) => {
  // This test covers the idle timeout itself: the idle window is the reader's OWN
  // in-process timer (lib/memda-client.js:125), so this test DRIVES it on a fake clock rather
  // than waiting 30 real milliseconds for it -- the host's load can no longer decide this
  // verdict. The 30ms window is kept verbatim, as the fake timer's delay.
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const server = http.createServer((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    res.write('data: {"type":"started"}\n\n');
  });
  await listen(server);
  try {
    const started = deferred();
    const pending = memdaClient.requestSse('/stream', {
      port: server.address().port,
      idleTimeoutMs: 30,
      onEvent: (event) => { if (event.type === 'started') started.resolve(); },
    });
    const rejection = assert.rejects(pending, (error) => error.code === 'MEMDA_SSE_IDLE');
    // Causal barrier: the reader has consumed the frame and armed its idle timer, so the
    // tick below is what fires it -- no real time passes and none is waited on.
    await started.promise;
    t.mock.timers.tick(31);
    await rejection;
  } finally {
    await closeServer(server);
  }
});

test('requestSse treats SSE comments as liveness beyond the idle window', async (t) => {
  // The idle window is an in-process timer AND the comment cadence is driven by
  // the test itself (a real setInterval racing a real idle window is exactly the two-sided race
  // that flaked under load). Both sides are the test's own, so the verdict is clock-free.
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let upstream = null;
  const server = http.createServer((_req, res) => {
    upstream = res;
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    writeSse(res, { type: 'started' });
  });
  await listen(server);
  try {
    const started = deferred();
    const pending = memdaClient.requestSse('/stream', {
      port: server.address().port,
      idleTimeoutMs: 1000,
      onEvent: (event) => { if (event.type === 'started') started.resolve(); },
    });
    await started.promise; // the reader consumed the first frame and armed its idle window
    // Six comment-only frames, 200 fake ms apart: 1200 fake ms -- MORE than the 1000ms window --
    // pass with no event dispatched, so a comment must re-arm the window or the window armed
    // above fires inside this loop and fails the stream. readerDrained() is the barrier that
    // each write was consumed before the next tick advances the clock.
    for (let index = 0; index < 6; index += 1) {
      upstream.write(`: ping ${index}\n\n`);
      await readerDrained();
      t.mock.timers.tick(200);
    }
    writeSse(upstream, { type: 'done' });
    upstream.end();
    const result = await pending;
    assert.deepEqual(
      result.events.map((event) => event.type),
      ['started', 'done'],
      'comments are liveness only -- they must never be dispatched as events',
    );
  } finally {
    await closeServer(server);
  }
});

test('requestSse retains bounded history across a 10MB synthetic stream', async () => {
  const eventCount = 160;
  const padding = 'x'.repeat(64 * 1024);
  const server = http.createServer((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    for (let index = 0; index < eventCount; index += 1) {
      writeSse(res, { type: 'progress', index, padding });
    }
    res.end();
  });
  await listen(server);
  try {
    const result = await memdaClient.requestSse('/stream', {
      port: server.address().port,
      maxEvents: 64,
      maxRawBytes: 128 * 1024,
    });
    assert.equal(result.events.length, 64);
    assert.equal(result.events[0].index, eventCount - 64);
    assert.ok(Buffer.byteLength(result.body) <= 128 * 1024);
    assert.equal(result.diagnostics.eventsDropped, eventCount - 64);
    assert.ok(result.diagnostics.rawBytesDropped > 10 * 1024 * 1024);
  } finally {
    await closeServer(server);
  }
});

test('requestSse degrades (not kills) an oversized unterminated frame, then stays alive for idle timeout', async (t) => {
  // A cap-trip is a transport memory guard, not a turn-failure signal: it
  // must drop the offending block and KEEP READING rather than destroy the
  // socket. This server never sends a terminator or closes, so if the drop
  // worked (socket alive, still listening) the stream only ends via the
  // idle-timeout below — never via MEMDA_SSE_FRAME_TOO_LARGE.
  //
  // That ending is the reader's own in-process timer, so the test
  // establishes the drop with a causal barrier (the frame_dropped diagnostic it already
  // asserted on) and then advances a fake clock past the 200ms window, instead of waiting
  // the real window out.
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const server = http.createServer((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    res.write(`data: {"type":"progress","padding":"${'x'.repeat(2048)}`);
  });
  await listen(server);
  try {
    const dropped = deferred();
    const pending = memdaClient.requestSse('/stream', {
      port: server.address().port,
      idleTimeoutMs: 200,
      maxRawBytes: 1024,
      onEvent: (event) => { if (event.type === 'frame_dropped') dropped.resolve(); },
    });
    // Causal barrier: the guard tripped and the reader kept reading -- the stream is
    // still alive, so its own idle window is the only thing left that can end it.
    await dropped.promise;
    t.mock.timers.tick(201);
    let caught = null;
    try {
      await pending;
    } catch (err) {
      caught = err;
    }
    assert.ok(caught, 'expected requestSse to reject');
    assert.equal(caught.code, 'MEMDA_SSE_IDLE');
    assert.ok(caught.diagnostics.framesDropped >= 1);
  } finally {
    await closeServer(server);
  }
});

test('requestSse degrades a single oversized complete frame and keeps the stream going to completion', async () => {
  const server = http.createServer((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    writeSse(res, { type: 'progress', padding: 'x'.repeat(2048) });
    writeSse(res, { type: 'done' });
    res.end();
  });
  await listen(server);
  try {
    const result = await memdaClient.requestSse('/stream', {
      port: server.address().port,
      maxRawBytes: 1024,
    });
    assert.deepEqual(result.events.map((event) => event.type), ['frame_dropped', 'done']);
    assert.equal(result.diagnostics.framesDropped, 1);
  } finally {
    await closeServer(server);
  }
});

// Chunk frames carry wire-supplied `id`, `seq` and `total`. `total` bounds the
// completion loop and `seq` indexes the parts map, so an absurd or malformed
// value is a CPU/memory sink even when the bytes are trivial. Flagged by
// security review of the first cut of the chunk reassembler.
test('requestSse rejects malformed chunk framing instead of allocating on it', async () => {
  const server = http.createServer((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    writeSse(res, { type: 'chunk', id: 1, seq: 0, total: 1e9, payload: 'a' });      // absurd loop bound
    writeSse(res, { type: 'chunk', id: 2, seq: -1, total: 2, payload: 'a' });        // negative index
    writeSse(res, { type: 'chunk', id: 3, seq: 1.5, total: 4, payload: 'a' });       // fractional index
    writeSse(res, { type: 'chunk', id: 4, seq: 9, total: 2, payload: 'a' });         // seq >= total
    writeSse(res, { type: 'done' });
    res.end();
  });
  await listen(server);
  try {
    const result = await memdaClient.requestSse('/stream', { port: server.address().port });
    assert.deepEqual(result.events.map((e) => e.type), ['done'], 'no malformed chunk may be dispatched');
    assert.equal(result.diagnostics.parseErrors, 4);
  } finally {
    await closeServer(server);
  }
});

// The per-assembly byte cap bounds ONE message; without an aggregate bound a
// writer emitting many distinct ids reintroduces the memory exhaustion the
// per-frame cap exists to prevent.
test('requestSse bounds the number of concurrent chunk assemblies', async () => {
  const server = http.createServer((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    // 40 never-completed assemblies (each claims 2 parts, sends only 1).
    for (let i = 0; i < 40; i += 1) {
      writeSse(res, { type: 'chunk', id: `open-${i}`, seq: 0, total: 2, payload: 'x'.repeat(64) });
    }
    writeSse(res, { type: 'done' });
    res.end();
  });
  await listen(server);
  try {
    const result = await memdaClient.requestSse('/stream', { port: server.address().port });
    assert.deepEqual(result.events.map((e) => e.type), ['done']);
    // Evictions are counted, proving the map did not simply grow to 40.
    assert.ok(result.diagnostics.framesDropped >= 30,
      `expected stale assemblies to be evicted, got ${result.diagnostics.framesDropped}`);
  } finally {
    await closeServer(server);
  }
});

test('requestSse retains only the newest bounded event history', async () => {
  const server = http.createServer((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    for (let index = 0; index < 300; index += 1) {
      writeSse(res, { type: 'progress', index, padding: 'x'.repeat(20) });
    }
    res.end();
  });
  await listen(server);
  try {
    const result = await memdaClient.requestSse('/stream', {
      port: server.address().port,
      maxEvents: 64,
      maxRawBytes: 1024,
    });
    assert.equal(result.events.length, 64);
    assert.equal(result.events[0].index, 236);
    assert.ok(Buffer.byteLength(result.body) <= 1024);
    assert.equal(result.diagnostics.eventsDropped, 236);
  } finally {
    await closeServer(server);
  }
});

test('requestSse reports malformed event data and continues to the terminal event', async () => {
  const parseErrors = [];
  const server = http.createServer((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    res.write('data: {bad json}\r\n\r\n');
    res.end('data: {"type":"done"}\r\n\r\n');
  });
  await listen(server);
  try {
    const result = await memdaClient.requestSse('/stream', {
      port: server.address().port,
      onParseError: (diagnostic) => parseErrors.push(diagnostic),
    });
    assert.equal(parseErrors.length, 1);
    assert.equal(result.diagnostics.parseErrors, 1);
    assert.deepEqual(result.events.map((event) => event.type), ['parse_error', 'done']);
  } finally {
    await closeServer(server);
  }
});

test('requestSse reassembles a 4MiB chunked done payload end to end', async () => {
  // Real writer (packages/agent/http/chat-api.js createSseSender) + real reader
  // (memdaClient.requestSse) over a real HTTP socket — the two halves of one
  // wire protocol. A payload this large would previously trip the reader's
  // 1 MiB frame guard and destroy the socket via `fail()`, discarding the
  // whole turn's events/diagnostics.
  const { createSseSender } = require('@memda/agent/http/chat-api.js');
  const bigReply = 'y'.repeat(4 * 1024 * 1024);
  const server = http.createServer(async (_req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    const sendEvent = createSseSender(res);
    sendEvent({ type: 'started' });
    sendEvent({ type: 'done', reply: bigReply, data: { reply: bigReply } });
    await sendEvent.end();
  });
  await listen(server);
  try {
    const result = await memdaClient.requestSse('/stream', {
      port: server.address().port,
      maxEvents: 8,
    });
    assert.deepEqual(result.events.map((event) => event.type), ['started', 'done']);
    const done = result.events.find((event) => event.type === 'done');
    assert.equal(done.reply.length, bigReply.length);
    assert.equal(done.reply, bigReply);
    assert.equal(result.diagnostics.framesDropped, 0);
    assert.equal(result.diagnostics.parseErrors, 0);
  } finally {
    await closeServer(server);
  }
});

test('requestSse frame_dropped diagnostics reach the caller via onEvent and result', async () => {
  const drops = [];
  const server = http.createServer((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    writeSse(res, { type: 'progress', padding: 'x'.repeat(2048) });
    writeSse(res, { type: 'done' });
    res.end();
  });
  await listen(server);
  try {
    const result = await memdaClient.requestSse('/stream', {
      port: server.address().port,
      maxRawBytes: 1024,
      onEvent: (event) => { if (event.type === 'frame_dropped') drops.push(event); },
    });
    assert.equal(drops.length, 1);
    assert.equal(drops[0].code, 'MEMDA_SSE_FRAME_TOO_LARGE');
    assert.ok(drops[0].bytes > 1024);
    assert.equal(result.diagnostics.framesDropped, 1);
    assert.ok(result.diagnostics.rawBytesDropped > 0);
    assert.deepEqual(result.events.map((event) => event.type), ['frame_dropped', 'done']);
  } finally {
    await closeServer(server);
  }
});

test('unavailable proxy payload preserves Memda supervisor diagnostics', () => {
  const payload = memdaClient._buildUnavailablePayload(
    new Error('connect ECONNREFUSED 127.0.0.1:3457'),
    {
      running: false,
      pidSource: 'stale_pid_file',
      code: 'native_dependency_abi_mismatch',
      error: 'better-sqlite3 was compiled against a different Node.js version',
      nativeDependency: {
        ok: false,
        code: 'native_dependency_abi_mismatch',
        message: 'better-sqlite3 was compiled against a different Node.js version',
      },
      lastStartError: {
        code: 'native_dependency_abi_mismatch',
        message: 'better-sqlite3 was compiled against a different Node.js version',
      },
    }
  );

  assert.equal(payload.ok, false);
  assert.equal(payload.code, 'native_dependency_abi_mismatch');
  assert.match(payload.error, /better-sqlite3/);
  assert.equal(payload.memda.pid_source, 'stale_pid_file');
  assert.equal(payload.memda.native_dependency.code, 'native_dependency_abi_mismatch');
});

test('proxyHttp returns 504 and settles when an upstream accepts but never responds', async () => {
  const stalledSockets = new Set();
  const stalled = http.createServer(() => {});
  stalled.on('connection', (socket) => {
    stalledSockets.add(socket);
    socket.on('close', () => stalledSockets.delete(socket));
  });
  await listen(stalled);

  const proxy = http.createServer((req, res) => {
    void memdaClient.proxyHttp(req, res, {
      port: stalled.address().port,
      token: '',
      timeoutMs: 40, /* timing-keep: one-sided; this fixture's stalled upstream accepts the connection and never writes, so the upstream's own 40ms timer is the ONLY event that can settle the proxied request -- and it is a libuv socket timeout (upstream.setTimeout), which t.mock.timers cannot drive */
    });
  });
  await listen(proxy);

  let result;
  try {
    // Race replacement: no test-side timer decides this verdict. The request is
    // genuinely asynchronous (still pending one microtask turn after it is issued), and the
    // only event that can settle it is the stalled upstream's own timeout, so the wait for the
    // terminal response is bounded by this file's hang guard -- never by a shortened literal.
    const pending = getJson(proxy.address().port, '/api/models/local-runtime');
    let settled = false;
    void pending.then(() => { settled = true; }, () => { settled = true; });
    await Promise.resolve();
    assert.equal(settled, false, 'the proxied request must still be pending one microtask turn after it is issued');
    result = await pending;
  } finally {
    for (const socket of stalledSockets) socket.destroy();
    await closeServer(proxy);
    await closeServer(stalled);
  }

  assert.equal(result.status, 504, 'the proxy request must reach a terminal response');
  assert.equal(result.body.code, 'CTM_MEMDA_UPSTREAM_TIMEOUT');
});

test('proxyHttp does not apply the request timeout to SSE streams', async () => {
  const upstream = http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write('data: {"type":"started"}\n\n');
    res.end('data: {"type":"done"}\n\n');
  });
  await listen(upstream);
  const proxy = http.createServer((req, res) => {
    // A deliberately shrunk production timeout: the `timeoutMs: 30` this call used to pass is
    // deleted. Removal is safe because the production default it falls back to is the DISABLING
    // value, not a shorter one: _proxyTimeoutForRequest returns 0 for a streaming request
    // (lib/memda-client.js:424), and proxyHttp arms upstream.setTimeout only when the value
    // is > 0 -- so the option was inert here and no deadline at all applies to this request.
    void memdaClient.proxyHttp(req, res, {
      port: upstream.address().port,
      token: '',
    });
  });
  await listen(proxy);

  try {
    // The property this test is named for, proved structurally instead of by an elapsed-time
    // verdict: even an explicitly passed caller timeout is ignored for a streaming
    // request -- the disabling value 0 is what the production default resolves to as well.
    assert.equal(
      memdaClient._proxyTimeoutForRequest(
        { method: 'GET', url: '/api/memda/coding/progress/test', headers: { accept: 'text/event-stream' } },
        '/api/memda/coding/progress/test',
        30,
      ),
      0,
      'a caller-supplied timeout must be ignored for a streaming request',
    );

    const response = await new Promise((resolve, reject) => {
      const request = http.get({
        host: '127.0.0.1',
        port: proxy.address().port,
        path: '/api/memda/coding/progress/test',
        headers: { accept: 'text/event-stream' },
      }, (res) => {
        let body = '';
        res.on('data', (chunk) => { body += chunk; });
        res.on('end', () => resolve({ status: res.statusCode, body }));
      });
      request.on('error', reject);
    });
    assert.equal(response.status, 200);
    assert.match(response.body, /started/);
    assert.match(response.body, /done/);
  } finally {
    await closeServer(proxy);
    await closeServer(upstream);
  }
});

test('manual skill runs use a bounded route-specific proxy timeout', () => {
  const previous = process.env.CTM_MEMDA_SKILL_RUN_PROXY_TIMEOUT_MS;
  process.env.CTM_MEMDA_SKILL_RUN_PROXY_TIMEOUT_MS = '45000';
  try {
    assert.equal(
      memdaClient._proxyTimeoutForRequest(
        { method: 'POST', url: '/api/memda/skills/skill-id/run', headers: {} },
        undefined,
        undefined,
      ),
      45000,
    );
    assert.equal(
      memdaClient._proxyTimeoutForRequest(
        { method: 'GET', url: '/api/memda/skills/skill-id', headers: {} },
        undefined,
        undefined,
      ),
      8000,
    );
    assert.equal(
      memdaClient._proxyTimeoutForRequest(
        { method: 'POST', url: '/api/memda/skills/skill-id/run', headers: {} },
        undefined,
        75,
      ),
      75,
      'an explicit caller timeout remains authoritative',
    );
  } finally {
    if (previous === undefined) delete process.env.CTM_MEMDA_SKILL_RUN_PROXY_TIMEOUT_MS;
    else process.env.CTM_MEMDA_SKILL_RUN_PROXY_TIMEOUT_MS = previous;
  }
});
