'use strict';

// Off-LAN proxy 502s:
//   every failed native upstream attempt prints ONE bounded `upstream_fail` line; a relayed 200
//         records ttfbMs/maxGapMs.
//   the native upstream rides a dedicated Agent with a 2 s Happy Eyeballs slot; the process
//         default is untouched.
//   one same-origin re-dial, only for a request that provably never reached the server
// Tier: integration (it binds real loopback listeners, test-tier lint 'binds-real-port-listen').
// Everything is loopback on ephemeral ports (127.0.0.1:0 / ::1) with a fake `lookup`; nothing dials
// the network. A slow or black-holed IPv6 connect is simulated by deferring (or never issuing) the
// libuv connect6 call for one test port only, because a loopback listener with a full backlog still
// completes handshakes under SYN cookies (macOS and Linux) and so cannot black-hole a connect.

const { describe, it, before, after, mock } = require('node:test');
const assert = require('node:assert/strict');
const net = require('node:net');
// read BEFORE the module under test loads, so a load-time mutation would be visible.
const DEFAULT_FAMILY_ATTEMPT_MS_BEFORE = net.getDefaultAutoSelectFamilyAttemptTimeout();
const http = require('node:http');
const https = require('node:https');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const upstreamHttp = require('../lib/model-proxy/upstream-http');
const nativeForwarder = require('../lib/model-proxy/native-claude-forwarder');

const SECRET_HEADER = 'Bearer sk-ant-oat-must-never-be-logged';
const SECRET_BODY = '{"prompt":"must-never-be-logged"}';

// ---------------------------------------------------------------------------------------------
// helpers

function listen(server, host = '127.0.0.1', port = 0) {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => {
      server.removeListener('error', reject);
      resolve(server.address().port);
    });
  });
}

function closeServer(server) {
  return new Promise((resolve) => {
    if (!server || !server.listening) { resolve(); return; }
    if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
    server.close(() => resolve());
  });
}

// A port on which nothing listens on either loopback family (bound once, then released).
async function closedPort() {
  const probe = net.createServer();
  const port = await listen(probe, '127.0.0.1');
  await closeServer(probe);
  return port;
}

function getBody(res) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    res.on('data', (chunk) => chunks.push(chunk));
    res.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    res.on('error', reject);
    res.on('aborted', () => reject(Object.assign(new Error('aborted'), { code: 'ECONNRESET' })));
  });
}

// An http.Agent that counts dials and lets each test decide where dial N goes (a refused port, a
// working one). It is a real net socket each time, so phase/reuse facts are the real ones.
class CountingAgent extends http.Agent {
  constructor(planFn, opts = {}) {
    super({ keepAlive: true, maxSockets: 1, ...opts });
    this.planFn = planFn;
    this.dials = 0;
  }

  createConnection(options) {
    const target = this.planFn(this.dials);
    this.dials += 1;
    return net.createConnection({ ...options, ...target });
  }
}

// The host-fixture dialer shape the forwarder documents: assert the fixed origin, then redirect the
// transport to a local stub. Everything else the forwarder passed (retryUnsent, onAttemptError, the
// rawPath, headers, body, signal) is kept, so the real upstreamRequest logic runs.
function redirectDialer(target, overrides = {}) {
  return (opts) => {
    assert.equal(opts.url, nativeForwarder.NATIVE_UPSTREAM_ORIGIN);
    assert.equal(opts.agent, upstreamHttp.nativeAgent, 'the forwarder dials with the dedicated native Agent');
    assert.equal(opts.retryUnsent, true);
    return upstreamHttp.upstreamRequest({ ...opts, url: target, ...overrides });
  };
}

// A downstream server whose handler is the forwarder, so `res` is a real ServerResponse.
async function startForwarder(dialer) {
  const lines = [];
  const outcomes = [];
  const waiters = [];
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', async () => {
      const telemetry = { status: 0 };
      const result = await nativeForwarder.forwardNativeClaudeRequest(req, res, {
        suffix: '/v1/messages',
        query: '',
        rawBody: Buffer.concat(chunks),
        telemetry,
        upstreamRequest: dialer,
        log: (line) => lines.push(line),
      });
      outcomes.push({ result, telemetry });
      for (const waiter of waiters.splice(0)) waiter();
    });
  });
  const port = await listen(server);
  return { server, port, lines, outcomes, waiters };
}

function callForwarder(port, { onChunk } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({
      host: '127.0.0.1',
      port,
      method: 'POST',
      path: '/x',
      agent: false,
      headers: { authorization: SECRET_HEADER, 'content-type': 'application/json' },
    }, (res) => {
      if (onChunk) res.on('data', onChunk);
      getBody(res).then((body) => resolve({ status: res.statusCode, body, aborted: false }),
        () => resolve({ status: res.statusCode, body: '', aborted: true }));
    });
    req.on('error', (err) => {
      if (err.code === 'ECONNRESET') resolve({ status: 0, body: '', aborted: true });
      else reject(err);
    });
    req.end(SECRET_BODY);
  });
}

// Resolves on the forwarder's own completion event (no polling); the file's hang guard owns a hang.
async function waitForOutcome(fwd, count = 1) {
  while (fwd.outcomes.length < count) {
    await new Promise((resolve) => { fwd.waiters.push(resolve); });
  }
  return fwd.outcomes[count - 1];
}

function assertNoSecrets(lines) {
  for (const line of lines) {
    assert.ok(!line.includes('must-never-be-logged'), `no header/body content in: ${line}`);
    assert.ok(!line.includes('sk-ant'), `no credential in: ${line}`);
  }
}

// Defer (delayMs) or never issue (delayMs === Infinity) the libuv connect6 for ::1:<port>. Every other
// connect goes straight through. The handle's own close() is tracked so a deferred connect is never
// issued on a handle Node already abandoned (that is the 500 ms default's kill).
// `events` records what happened to each intercepted attempt ('dial', 'abandoned', 'connected'), so a
// test proves ordering from events instead of measuring wall-clock time; `onDial` fires when the
// intercepted connect is pending.
function patchConnect6(port, delayMs, { onDial } = {}) {
  // eslint-disable-next-line n/no-deprecated-api
  const { TCP } = process.binding('tcp_wrap');
  const original = TCP.prototype.connect6;
  const timers = new Set();
  const events = [];
  TCP.prototype.connect6 = function patchedConnect6(req, address, targetPort, ...rest) {
    if (address !== '::1' || targetPort !== port) return original.call(this, req, address, targetPort, ...rest);
    events.push('dial');
    const handle = this;
    let closed = false;
    const originalClose = handle.close;
    handle.close = function trackedClose(...args) {
      if (!closed) events.push('abandoned');
      closed = true;
      return originalClose.apply(this, args);
    };
    if (onDial) setImmediate(onDial);
    if (delayMs === Infinity) return 0; // black hole: never completes until Node closes the handle
    const timer = setTimeout(() => {
      timers.delete(timer);
      if (closed) return;
      events.push('connected');
      const err = original.call(handle, req, address, targetPort, ...rest);
      if (err) throw new Error(`deferred connect6 failed: ${err}`);
    }, delayMs);
    timers.add(timer);
    return 0;
  };
  const restore = () => {
    TCP.prototype.connect6 = original;
    for (const timer of timers) clearTimeout(timer);
  };
  restore.events = events;
  return restore;
}

function hasLoopbackV6() {
  return Object.values(os.networkInterfaces()).flat()
    .some((entry) => entry && entry.family === 'IPv6' && entry.address === '::1');
}

// ---------------------------------------------------------------------------------------------

describe('upstream failure cause + timing telemetry', () => {
  it('a refusing upstream prints exactly one bounded phase=connect ECONNREFUSED line and a 502', async () => {
    const port = await closedPort();
    // Single-attempt dial (retryUnsent off) so "exactly one line" measures one failure; the retry
    // case (one line per attempt) is.
    const fwd = await startForwarder(redirectDialer(`http://127.0.0.1:${port}`, { retryUnsent: false }));
    try {
      const reply = await callForwarder(fwd.port);
      assert.equal(reply.status, 502);
      assert.match(reply.body, /native_forward_upstream_unreachable/);
      const fails = fwd.lines.filter((line) => line.includes('upstream_fail'));
      assert.equal(fails.length, 1, fwd.lines.join('\n'));
      assert.match(fails[0],
        /^\[model-proxy\] upstream_fail phase=connect name=Error code=ECONNREFUSED syscall=connect subs=- elapsedMs=\d+ reused=0 retried=0$/);
      assertNoSecrets(fwd.lines);
    } finally {
      await closeServer(fwd.server);
    }
  });

  it('an AggregateError prints every sub-error as code@address', async () => {
    const port = await closedPort();
    const lookup = (_host, _opts, cb) => cb(null, [
      { address: '::1', family: 6 },
      { address: '127.0.0.1', family: 4 },
    ]);
    const agent = new http.Agent({ keepAlive: true, lookup });
    const fwd = await startForwarder(redirectDialer(`http://localhost:${port}`, { agent, retryUnsent: false }));
    try {
      const reply = await callForwarder(fwd.port);
      assert.equal(reply.status, 502);
      assert.equal(fwd.lines.length, 1, fwd.lines.join('\n'));
      assert.match(fwd.lines[0], /upstream_fail phase=connect name=AggregateError code=ECONNREFUSED /);
      assert.match(fwd.lines[0], / subs=ECONNREFUSED@::1,ECONNREFUSED@127\.0\.0\.1 /);
      assertNoSecrets(fwd.lines);
    } finally {
      agent.destroy();
      await closeServer(fwd.server);
    }
  });

  it('the line is bounded -- token alphabet, at most 4 subs, never the error message', () => {
    const err = new AggregateError([1, 2, 3, 4, 5, 6].map((n) => Object.assign(new Error(`secret ${n}`), {
      code: 'ETIMEDOUT', address: `10.0.0.${n}`,
    })), 'top secret message');
    Object.assign(err, { code: 'E TIMED\nOUT', phase: 'connect', elapsedMs: 512.4, reusedSocket: false, retried: true });
    const line = nativeForwarder.formatUpstreamFailLine(err);
    assert.equal(line, '[model-proxy] upstream_fail phase=connect name=AggregateError code=E_TIMED_OUT syscall=-'
      + ' subs=ETIMEDOUT@10.0.0.1,ETIMEDOUT@10.0.0.2,ETIMEDOUT@10.0.0.3,ETIMEDOUT@10.0.0.4,+2 elapsedMs=512 reused=0 retried=1');
    assert.ok(!line.includes('secret'));
    assert.equal(nativeForwarder.formatUpstreamFailLine(null),
      '[model-proxy] upstream_fail phase=- name=- code=- syscall=- subs=- elapsedMs=- reused=0 retried=0');
  });

  it('a relayed 200 stream records ttfbMs and maxGapMs, and the req-line suffix prints them', async () => {
    // Only `Date` is mocked (sockets and timers stay real), so the forwarder's clock moves exactly when
    // the test ticks it: 40 ms before the headers, 150 ms between the first and second chunk.
    mock.timers.enable({ apis: ['Date'], now: 1_000_000 });
    let upstreamResponse = null;
    const upstream = http.createServer((req, response) => {
      req.resume();
      upstreamResponse = response;
      mock.timers.tick(40);
      response.writeHead(200, { 'content-type': 'text/event-stream' });
      response.write('event: a\n\n');
    });
    const upstreamPort = await listen(upstream);
    const agent = new http.Agent({ keepAlive: true });
    const fwd = await startForwarder(redirectDialer(`http://127.0.0.1:${upstreamPort}`, { agent }));
    let sentRest = false;
    const onChunk = () => {
      if (sentRest) return;
      sentRest = true; // the first chunk reached the downstream client: advance the clock, finish
      mock.timers.tick(150);
      upstreamResponse.write('event: b\n\n');
      upstreamResponse.end('event: c\n\n');
    };
    try {
      const reply = await callForwarder(fwd.port, { onChunk });
      assert.equal(reply.status, 200);
      assert.equal(reply.body, 'event: a\n\nevent: b\n\nevent: c\n\n', 'the relay stays byte-exact');
      const { telemetry } = await waitForOutcome(fwd);
      assert.equal(telemetry.ttfbMs, 40);
      assert.equal(telemetry.maxGapMs, 150);
      assert.match(nativeForwarder.formatUpstreamTimingSuffix(telemetry), /^ ttfbMs=\d+ maxGapMs=\d+$/);
      assert.equal(nativeForwarder.formatUpstreamTimingSuffix({ status: 200 }), '', 'routed lanes print nothing new');
      assert.deepEqual(fwd.lines, [], 'a success prints no upstream_fail line');
    } finally {
      mock.timers.reset();
      agent.destroy();
      await closeServer(fwd.server);
      await closeServer(upstream);
    }
  });

  it('a mid-body upstream failure prints phase=body and the downstream response is destroyed', async () => {
    const upstream = http.createServer((req, response) => {
      req.resume();
      response.writeHead(200, { 'content-type': 'text/event-stream' });
      // Headers + one chunk are flushed, THEN the connection drops: a failure strictly mid-body.
      response.write('event: a\n\n', () => response.socket.destroy());
    });
    const upstreamPort = await listen(upstream);
    const agent = new http.Agent({ keepAlive: true });
    const fwd = await startForwarder(redirectDialer(`http://127.0.0.1:${upstreamPort}`, { agent }));
    try {
      const reply = await callForwarder(fwd.port);
      assert.equal(reply.aborted, true, 'a half-relayed body is never presented as complete');
      const { result } = await waitForOutcome(fwd);
      assert.equal(result.aborted, true);
      assert.equal(fwd.lines.length, 1, fwd.lines.join('\n'));
      assert.match(fwd.lines[0], /^\[model-proxy\] upstream_fail phase=body name=\S+ code=\S+ syscall=\S+ subs=- elapsedMs=\d+ reused=0 retried=0$/);
      assertNoSecrets(fwd.lines);
    } finally {
      agent.destroy();
      await closeServer(fwd.server);
      await closeServer(upstream);
    }
  });
});

// ---------------------------------------------------------------------------------------------

describe('dedicated native Agent with a 2 s family slot', { skip: hasLoopbackV6() ? false : 'no ::1 loopback' }, () => {
  let tlsDir;
  let material;

  before(async () => {
    tlsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mp-upstream-tls-'));
    const lanTls = require('../lib/lan-tls');
    material = await lanTls.ensureLanTlsMaterial({ dataDir: tlsDir, ips: ['127.0.0.1', '::1'], hostname: 'localhost' });
  });

  after(() => {
    if (tlsDir) fs.rmSync(tlsDir, { recursive: true, force: true });
  });

  const dualLookup = (_host, _opts, cb) => cb(null, [
    { address: '::1', family: 6 },
    { address: '127.0.0.1', family: 4 },
  ]);

  function tlsServer(tag) {
    return https.createServer({ key: material.keyPem, cert: material.certPem }, (req, res) => {
      req.resume();
      res.end(tag);
    });
  }

  it('loading the module leaves the process default and https.globalAgent untouched', () => {
    assert.equal(net.getDefaultAutoSelectFamilyAttemptTimeout(), DEFAULT_FAMILY_ATTEMPT_MS_BEFORE);
    assert.equal(https.globalAgent.options.autoSelectFamilyAttemptTimeout, undefined);
    assert.equal(upstreamHttp.NATIVE_FAMILY_ATTEMPT_MS, 2000);
    assert.equal(upstreamHttp.nativeAgent.options.autoSelectFamilyAttemptTimeout, 2000);
    assert.equal(upstreamHttp.nativeAgent.keepAlive, true);
    assert.notEqual(upstreamHttp.nativeAgent, https.globalAgent);
    assert.equal(upstreamHttp.nativeAgent.protocol, 'https:');
  });

  it('black-holed v6 + working v4 succeeds via v4 after ~2 s (the 2 s slot, not 500 ms)', async () => {
    const v4 = tlsServer('v4');
    const port = await listen(v4, '127.0.0.1');
    const restore = patchConnect6(port, Infinity);
    const agent = upstreamHttp.createNativeAgent({ lookup: dualLookup });
    try {
      const resp = await upstreamHttp.upstreamRequest({ url: `https://localhost:${port}/`, caPem: material.certPem, agent });
      assert.equal(resp.status, 200);
      assert.equal(await upstreamHttp.readBodyBuffer(resp.body).then(String), 'v4');
      // The v6 attempt was dialled first and abandoned by Node's family timer (the slot is finite);
      // the slot's length (2000 ms, not 500) is proven by ordering in and by config in.
      assert.deepEqual(restore.events, ['dial', 'abandoned']);
    } finally {
      restore();
      agent.destroy();
      await closeServer(v4);
    }
  });

  it('v6 accepting after ~900 ms (v4 refusing) succeeds via v6; the 500 ms default fails (meta)', async () => {
    const v6 = tlsServer('v6');
    const port = await listen(v6, '::1');
    // nothing listens on 127.0.0.1:<port>: v4 refuses at once, like an unroutable IPv4 address
    const restore = patchConnect6(port, 900);
    const agent = upstreamHttp.createNativeAgent({ lookup: dualLookup });
    const defaultAgent = new https.Agent({ keepAlive: true, lookup: dualLookup }); // inherits Node's 500 ms
    try {
      const resp = await upstreamHttp.upstreamRequest({ url: `https://localhost:${port}/`, caPem: material.certPem, agent });
      assert.equal(resp.status, 200);
      assert.equal(await upstreamHttp.readBodyBuffer(resp.body).then(String), 'v6');
      // Ordering, not a stopwatch: the v6 connect issued 900 ms late completed before the slot expired.
      assert.deepEqual(restore.events, ['dial', 'connected']);

      // Meta-test: the same network with the process-default slot is today's 502 signature --
      // the late v6 connect is abandoned before it is ever issued, and v4 refuses.
      const err = await upstreamHttp.upstreamRequest({
        url: `https://localhost:${port}/`, caPem: material.certPem, agent: defaultAgent,
      }).then(() => null, (e) => e);
      assert.ok(err, 'the 500 ms default abandons the slow v6 connect');
      assert.equal(err.name, 'AggregateError');
      assert.equal(err.phase, 'connect');
      assert.deepEqual(err.errors.map((e) => `${e.code}@${e.address}`), ['ETIMEDOUT@::1', 'ECONNREFUSED@127.0.0.1']);
      assert.deepEqual(restore.events, ['dial', 'connected', 'dial', 'abandoned']);
    } finally {
      restore();
      agent.destroy();
      defaultAgent.destroy();
      await closeServer(v6);
    }
  });
});

// ---------------------------------------------------------------------------------------------

describe('one retry for unsent requests', () => {
  it('classifyUnsent: exactly the two cases', () => {
    const e = (props, message = 'x') => Object.assign(new Error(message), props);
    assert.equal(upstreamHttp.classifyUnsent(e({ phase: 'connect', code: 'ECONNREFUSED' })), true);
    assert.equal(upstreamHttp.classifyUnsent(e({ phase: 'connect', code: 'ETIMEDOUT', name: 'AggregateError' })), true);
    assert.equal(upstreamHttp.classifyUnsent(e({ phase: 'headers', reusedSocket: true, code: 'ECONNRESET' })), true);
    assert.equal(upstreamHttp.classifyUnsent(e({ phase: 'headers', reusedSocket: true, code: 'EPIPE' })), true);
    assert.equal(upstreamHttp.classifyUnsent(e({ phase: 'headers', reusedSocket: true }, 'socket hang up')), true);
    // never: a fresh socket that connected, a response byte, an abort, an unknown code
    assert.equal(upstreamHttp.classifyUnsent(e({ phase: 'headers', reusedSocket: false, code: 'ECONNRESET' })), false);
    assert.equal(upstreamHttp.classifyUnsent(e({ phase: 'headers', reusedSocket: true, code: 'ECONNRESET', responseStarted: true })), false);
    assert.equal(upstreamHttp.classifyUnsent(e({ phase: 'connect', code: 'ECONNREFUSED', responseStarted: true })), false);
    assert.equal(upstreamHttp.classifyUnsent(e({ phase: 'connect', name: 'AbortError' })), false);
    assert.equal(upstreamHttp.classifyUnsent(e({ phase: 'headers', reusedSocket: true, code: 'ETIMEDOUT' })), false);
    assert.equal(upstreamHttp.classifyUnsent(null), false);
  });

  it('a connect-phase failure then success: 200, one retried=0 line for the first attempt', async () => {
    const refused = await closedPort();
    const upstream = http.createServer((req, res) => { req.resume(); res.end('ok'); });
    const upstreamPort = await listen(upstream);
    const agent = new CountingAgent((n) => ({ host: '127.0.0.1', port: n === 0 ? refused : upstreamPort }));
    const fwd = await startForwarder(redirectDialer(`http://127.0.0.1:${upstreamPort}`, { agent }));
    try {
      const reply = await callForwarder(fwd.port);
      assert.equal(reply.status, 200);
      assert.equal(reply.body, 'ok');
      assert.equal(agent.dials, 2);
      assert.equal(fwd.lines.length, 1, fwd.lines.join('\n'));
      assert.match(fwd.lines[0], /upstream_fail phase=connect name=Error code=ECONNREFUSED syscall=connect subs=- elapsedMs=\d+ reused=0 retried=0$/);
    } finally {
      agent.destroy();
      await closeServer(fwd.server);
      await closeServer(upstream);
    }
  });

  // A keep-alive upstream that answers the first request on a socket and treats every later request
  // on the SAME socket per `onReuse` -- the stale-keep-alive race, made deterministic.
  async function staleSocketUpstream(onReuse) {
    const perSocket = new WeakMap();
    const stats = { requests: 0, sockets: 0 };
    const server = http.createServer((req, res) => {
      stats.requests += 1;
      const seen = (perSocket.get(req.socket) || 0) + 1;
      perSocket.set(req.socket, seen);
      req.resume();
      if (seen > 1) { onReuse(req, res); return; }
      res.end('ok');
    });
    server.keepAliveTimeout = 10_000;
    server.on('connection', () => { stats.sockets += 1; });
    const port = await listen(server);
    return { server, port, stats };
  }

  async function warmSocket(agent, port) {
    const resp = await upstreamHttp.upstreamRequest({ url: `http://127.0.0.1:${port}/warm`, agent });
    assert.equal(resp.status, 200);
    assert.equal(resp.reusedSocket, false);
    await upstreamHttp.readBodyBuffer(resp.body);
    await new Promise((resolve) => setImmediate(resolve)); // the socket returns to the free pool
    assert.equal(Object.values(agent.freeSockets).flat().length, 1, 'one warm keep-alive socket');
  }

  it('a reused-socket reset before any response byte is retried once', async () => {
    const up = await staleSocketUpstream((req) => req.socket.resetAndDestroy());
    const agent = new http.Agent({ keepAlive: true, maxSockets: 1 });
    const fwd = await startForwarder(redirectDialer(`http://127.0.0.1:${up.port}`, { agent }));
    try {
      await warmSocket(agent, up.port);
      const reply = await callForwarder(fwd.port);
      assert.equal(reply.status, 200);
      assert.equal(reply.body, 'ok');
      assert.equal(up.stats.requests, 3, 'warm-up + the reset attempt + exactly one retry');
      assert.equal(up.stats.sockets, 2, 'the retry rode a fresh socket');
      assert.equal(fwd.lines.length, 1, fwd.lines.join('\n'));
      assert.match(fwd.lines[0], /upstream_fail phase=headers name=Error code=(ECONNRESET|EPIPE) .* reused=1 retried=0$/);
    } finally {
      agent.destroy();
      await closeServer(fwd.server);
      await closeServer(up.server);
    }
  });

  it('a reset after the first response byte is never retried (502 stays)', async () => {
    // Partial status line, then FIN: the bytes arrive in order before the close, so "a response byte
    // was read" is deterministic, and this is a reused socket that would otherwise qualify under (b).
    const up = await staleSocketUpstream((req) => req.socket.end('HTTP/1.1 200 OK\r\n'));
    const agent = new http.Agent({ keepAlive: true, maxSockets: 1 });
    const fwd = await startForwarder(redirectDialer(`http://127.0.0.1:${up.port}`, { agent }));
    try {
      await warmSocket(agent, up.port);
      const reply = await callForwarder(fwd.port);
      assert.equal(reply.status, 502);
      assert.equal(up.stats.requests, 2, 'warm-up + one attempt, no retry');
      assert.equal(fwd.lines.length, 1, fwd.lines.join('\n'));
      assert.match(fwd.lines[0], /upstream_fail phase=headers .* reused=1 retried=0$/);
    } finally {
      agent.destroy();
      await closeServer(fwd.server);
      await closeServer(up.server);
    }
  });

  it('a reset after the response headers is a body-phase failure, never re-dialled', async () => {
    const up = await staleSocketUpstream((req, response) => {
      response.writeHead(200, { 'content-type': 'text/plain' });
      response.write('partial', () => req.socket.destroy());
    });
    const agent = new http.Agent({ keepAlive: true, maxSockets: 1 });
    const fwd = await startForwarder(redirectDialer(`http://127.0.0.1:${up.port}`, { agent }));
    try {
      await warmSocket(agent, up.port);
      const reply = await callForwarder(fwd.port);
      assert.equal(reply.aborted, true);
      await waitForOutcome(fwd);
      assert.equal(up.stats.requests, 2, 'no retry after a response byte');
      assert.equal(fwd.lines.length, 1, fwd.lines.join('\n'));
      assert.match(fwd.lines[0], /upstream_fail phase=body .* reused=1 retried=0$/);
    } finally {
      agent.destroy();
      await closeServer(fwd.server);
      await closeServer(up.server);
    }
  });

  it('two consecutive connect failures give a 502 after exactly 2 attempts', async () => {
    const refused = await closedPort();
    const agent = new CountingAgent(() => ({ host: '127.0.0.1', port: refused }));
    const fwd = await startForwarder(redirectDialer(`http://127.0.0.1:${refused}`, { agent }));
    try {
      const reply = await callForwarder(fwd.port);
      assert.equal(reply.status, 502);
      assert.equal(agent.dials, 2);
      assert.equal(fwd.lines.length, 2, fwd.lines.join('\n'));
      assert.match(fwd.lines[0], /upstream_fail phase=connect .*code=ECONNREFUSED .* retried=0$/);
      assert.match(fwd.lines[1], /upstream_fail phase=connect .*code=ECONNREFUSED .* retried=1$/);
    } finally {
      agent.destroy();
      await closeServer(fwd.server);
    }
  });

  it('an AbortError during the connect phase is never retried and logs no failure', { skip: hasLoopbackV6() ? false : 'no ::1 loopback' }, async () => {
    const port = await closedPort();
    const controller = new AbortController();
    // The connect never completes; the client gives up while it is pending.
    const restore = patchConnect6(port, Infinity, { onDial: () => controller.abort() });
    const agent = new CountingAgent(() => ({ host: '::1', port }));
    const attempts = [];
    const lines = [];
    let aborts = 0;
    try {
      const result = await nativeForwarder.forwardNativeClaudeRequest(
        { method: 'POST', headers: {} },
        { writableEnded: false, headersSent: false, writeHead() { throw new Error('no write after abort'); }, end() {} },
        {
          suffix: '/v1/messages',
          rawBody: Buffer.from(SECRET_BODY),
          signal: controller.signal,
          onAbort: () => { aborts += 1; },
          log: (line) => lines.push(line),
          upstreamRequest: (opts) => upstreamHttp.upstreamRequest({
            ...opts,
            url: `http://[::1]:${port}`,
            agent,
            onAttemptError: (err, info) => { attempts.push({ err, info }); opts.onAttemptError(err, info); },
          }),
        },
      );
      assert.deepEqual(result, { status: 0, aborted: true });
      assert.equal(aborts, 1);
      assert.equal(agent.dials, 1, 'one dial, no retry');
      assert.equal(attempts.length, 1);
      assert.equal(attempts[0].err.name, 'AbortError');
      assert.equal(attempts[0].err.phase, 'connect', 'aborted before the socket connected');
      assert.equal(attempts[0].info.willRetry, false);
      assert.deepEqual(lines, [], 'a client abort is not an upstream failure');
    } finally {
      restore();
      agent.destroy();
    }
  });
});
