'use strict';

// @test-inputs: ../lib/peer-stream-forward.js ../lib/link-quality-wiring.js ../lib/link-quality.js

// The dial failure's REAL code,
// and the one rate-limited log line that names it.
//
//   A platform `fetch` rejects `TypeError: fetch failed` with the transport code on
//         `error.cause.code` (MEASURED `DEPTH_ZERO_SELF_SIGNED_CERT`) — `refuse` must name THAT code,
//         not "TypeError" (the pre-fix refusal said `detail: "TypeError"` and told an operator nothing).
//   An error with its own `.code` keeps it; an error with neither code yields its `name`; a
//         fired deadline still yields 'timeout'.
//   Two failures with the same (machine, detail) inside 60 s log exactly ONE line; a different
//         detail logs a second; the line carries the machine label, the method and the detail — never
//         the request url's path/query or a header value.
//
// Tier: unit. Nothing binds a port and nothing is dialled — `streamForward` is driven in-process with
// an injected rejecting `fetchImpl`, an IncomingMessage-shaped fake and a Writable response. The 30 s
// deadline timer is injected and fired by hand, so no real time passes and no wall clock is read.

const { describe, test, before, after, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { Writable } = require('node:stream');

const peer = require('../lib/peer-stream-forward');
const forward = require('../lib/peer-stream-forward');
const lq = require('../lib/link-quality');

// ---------------------------------------------------------------------------------------------
// Harness — a minimal fake req/res (the shape tests/remote-session-forward-pinned.test.js uses)
// ---------------------------------------------------------------------------------------------

/** An IncomingMessage-shaped request: a fully received GET carries no body and never aborts. */
class FakeRequest extends EventEmitter {
  constructor(method, url, headers = {}) {
    super();
    this.method = method;
    this.url = url;
    this.headers = { host: '127.0.0.1', ...headers };
    this.complete = true; // a fully received request: the request's own 'close' is never an abort
    this.readableFlowing = null;
  }
}

/** A ServerResponse-shaped Writable: writeHead + the bytes `pipeline` would stream into it. */
class FakeResponse extends Writable {
  constructor() {
    super();
    this.chunks = [];
    this.statusCode = 0;
    this.headers = {};
    this.headersSent = false;
  }

  _write(chunk, encoding, callback) {
    this.chunks.push(Buffer.from(chunk));
    callback();
  }

  writeHead(status, headers) {
    this.statusCode = status;
    this.headers = headers || {};
    this.headersSent = true;
    return this;
  }
}

/** The deadline timer is INJECTED and only ever fired by hand — no real time passes. */
function timerHarness() {
  let seq = 0;
  const timers = new Map();
  return {
    setTimeoutFn: (fn, ms) => { const id = ++seq; timers.set(id, { fn, ms }); return id; },
    clearTimeoutFn: (id) => { timers.delete(id); },
    fireAll: () => {
      for (const [id, timer] of [...timers.entries()]) { timers.delete(id); timer.fn(); }
    },
  };
}

/**
 * The forward options one `dial` uses: the session caller's allowlists, a distinctive peer token and
 * a request header whose value must never reach the log line.
 */
function optionsFor({ logLabel, fetchImpl, url, timers, refusals }) {
  return {
    targetUrl: new URL(url, 'http://127.0.0.1:3456'),
    peerHeaders: { authorization: 'Bearer MARKER_PEER_TOKEN' },
    requestHeaders: peer.SESSION_REQUEST_HEADERS,
    responseHeaders: peer.SESSION_RESPONSE_HEADERS,
    logLabel,
    refuse: (detail) => { refusals.push(detail); return true; },
    fetchImpl,
    setTimeoutFn: timers.setTimeoutFn,
    clearTimeoutFn: timers.clearTimeoutFn,
  };
}

/**
 * Drive one `streamForward` in-process. `fetchImpl` is the rejecting dial (or a function of its own,
 * for the timeout case, where the caller fires the injected timer). Returns the refusal details the
 * caller's `refuse` observed.
 */
async function dial({
  logLabel,
  fetchImpl,
  url = '/api/sessions/box-1/scrollback',
  headers = {},
  timers = timerHarness(),
}) {
  const request = new FakeRequest('GET', url, headers);
  const response = new FakeResponse();
  const refusals = [];
  const handled = await peer.streamForward(request, response, optionsFor({ logLabel, fetchImpl, url, timers, refusals }));
  return { handled, refusals, response, timers };
}

/** An error the way a platform `fetch` surfaces a transport failure: `TypeError: fetch failed`. */
function fetchFailed(causeCode) {
  return Object.assign(new TypeError('fetch failed'), { cause: { code: causeCode } });
}

// ---------------------------------------------------------------------------------------------
// console.error capture — replaced in `before`, restored in `after`
// ---------------------------------------------------------------------------------------------

const captured = [];
let realConsoleError = null;

before(() => {
  realConsoleError = console.error;
  console.error = (...args) => { captured.push(args.map((part) => String(part)).join(' ')); };
});

after(() => {
  console.error = realConsoleError;
});

/** Every captured line that names `label` — i.e. the dial-failure lines this test owns. */
function linesFor(label) {
  return captured.filter((line) => line.includes(`machine=${label}`));
}

// ---------------------------------------------------------------------------------------------
// The real transport code rides `error.cause.code`
// ---------------------------------------------------------------------------------------------

test('a fetch-failed TypeError surfaces its cause.code to refuse(), not "TypeError"', async () => {
  const label = 'ac1-machine';
  captured.length = 0;

  const { handled, refusals } = await dial({
    logLabel: label,
    fetchImpl: () => Promise.reject(fetchFailed('DEPTH_ZERO_SELF_SIGNED_CERT')),
  });

  assert.equal(handled, true, 'the refusal answered the request');
  assert.deepEqual(refusals, ['DEPTH_ZERO_SELF_SIGNED_CERT'], 'the refusal names the real transport code');
  assert.notEqual(refusals[0], 'TypeError', 'the pre-fix value told an operator nothing');

  const lines = linesFor(label);
  assert.equal(lines.length, 1, 'exactly one dial-failure line');
  assert.match(
    lines[0],
    /^\[session-forward\] dial failed machine=ac1-machine route=GET detail=DEPTH_ZERO_SELF_SIGNED_CERT$/,
  );
});

// ---------------------------------------------------------------------------------------------
// The code / name / timeout ladder
// ---------------------------------------------------------------------------------------------

test('an error with its own .code keeps that code', async () => {
  captured.length = 0;
  const { refusals } = await dial({
    logLabel: 'ac2-code',
    fetchImpl: () => Promise.reject(Object.assign(new Error('boom'), { code: 'ECONNREFUSED' })),
  });
  assert.deepEqual(refusals, ['ECONNREFUSED']);
});

test('an error with neither code nor cause.code yields its name', async () => {
  captured.length = 0;
  const named = new Error('nope');
  named.name = 'SyntheticDialError';
  const { refusals } = await dial({ logLabel: 'ac2-name', fetchImpl: () => Promise.reject(named) });
  assert.deepEqual(refusals, ['SyntheticDialError']);
});

test('a fired deadline still yields "timeout" (never the abort error\'s own name)', async () => {
  captured.length = 0;
  const timers = timerHarness();
  let markStarted = null;
  const started = new Promise((resolve) => { markStarted = resolve; });
  // The dial rejects only once the injected deadline aborts it, so `timedOut` is true in the catch.
  const dialed = dial({
    logLabel: 'ac2-timeout',
    timers,
    fetchImpl: (url, init) => new Promise((resolve, reject) => {
      markStarted();
      init.signal.addEventListener('abort', () => {
        reject(Object.assign(new Error('This operation was aborted'), { name: 'AbortError' }));
      }, { once: true });
    }),
  });
  await started; // the dial really started and its controller is armed
  timers.fireAll(); // the 30 s deadline expires — no real time passes
  const { refusals } = await dialed;
  assert.deepEqual(refusals, ['timeout'], 'a deadline is "timeout", never "AbortError"');
});

// ---------------------------------------------------------------------------------------------
// One line per (machine, detail) per 60 s, and the line never leaks the request
// ---------------------------------------------------------------------------------------------

test('two identical failures log one line; a different detail logs a second; no url or header leaks', async () => {
  const label = 'ac3-machine';
  captured.length = 0;
  const url = '/api/sessions/box-1/scrollback?secret_query=MARKER_QUERY_VALUE';
  const headers = { 'x-ctm-upload-request-id': 'MARKER_HEADER_VALUE' };

  // Two failures, same (machine, detail): exactly one line.
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const { refusals } = await dial({
      logLabel: label, url, headers,
      fetchImpl: () => Promise.reject(fetchFailed('DEPTH_ZERO_SELF_SIGNED_CERT')),
    });
    assert.deepEqual(refusals, ['DEPTH_ZERO_SELF_SIGNED_CERT']);
  }
  let lines = linesFor(label);
  assert.equal(lines.length, 1, 'the second identical failure inside 60 s is suppressed');
  assert.match(lines[0], /^\[session-forward\] dial failed machine=ac3-machine route=GET detail=DEPTH_ZERO_SELF_SIGNED_CERT$/);

  // A DIFFERENT detail for the same machine is its own line.
  await dial({
    logLabel: label, url, headers,
    fetchImpl: () => Promise.reject(Object.assign(new Error('reset'), { code: 'ECONNRESET' })),
  });
  lines = linesFor(label);
  assert.equal(lines.length, 2, 'a different detail is a second line');
  assert.match(lines[1], /detail=ECONNRESET$/);

  // The line never carries the request: not the path, not the query, not a header value.
  for (const line of lines) {
    assert.ok(!line.includes('scrollback'), `the path must never be logged: ${line}`);
    assert.ok(!line.includes('MARKER_QUERY_VALUE'), `the query must never be logged: ${line}`);
    assert.ok(!line.includes('MARKER_HEADER_VALUE'), `a header value must never be logged: ${line}`);
    assert.ok(!line.includes('MARKER_PEER_TOKEN'), `the peer credential must never be logged: ${line}`);
  }
});

// =================================================================================================
// The former `peer-stream-forward-idle` test file, folded in to stay under the test-file ceiling. Every case keeps its name;
// its fixtures and hooks are scoped to this describe.
// =================================================================================================
describe('peer-stream-forward-idle', () => {
  // Low-connectivity operation:
  // The stream forward's deadline is IDLE-based and every forward writes one
  // [session-forward] completion line.
  //
  // Everything is in-process: the inbound request is a real Readable, the client response a real
  // Writable with writeHead, the upstream `fetchImpl` a fake that reads the web-stream body as the real
  // transport would, and the deadline runs on a FAKE clock (`setTimeoutFn`/`clearTimeoutFn` injected), so
  // "45 s of upload" is 45 manual clock steps — no wall-clock wait and no measured duration.
  //

  const { Readable, Writable } = require('node:stream');

  const KB = 1024;

  /** A manual clock: timers fire only when the test advances it. */
  function fakeClock() {
    let now = 0;
    let seq = 0;
    const timers = new Map();
    const armed = [];
    return {
      armed,
      setTimeoutFn(fn, ms) {
        seq += 1;
        timers.set(seq, { fn, at: now + ms });
        armed.push(ms);
        return seq;
      },
      clearTimeoutFn(id) { timers.delete(id); },
      advance(ms) {
        now += ms;
        for (const [id, timer] of [...timers]) {
          if (timer.at <= now && timers.has(id)) {
            timers.delete(id);
            timer.fn();
          }
        }
      },
      pending() { return timers.size; },
    };
  }

  class ClientResponse extends Writable {
    constructor() {
      super();
      this.statusCode = 0;
      this.headers = null;
      this.chunks = [];
    }
    writeHead(status, headers) { this.statusCode = status; this.headers = headers; return this; }
    _write(chunk, encoding, callback) { this.chunks.push(Buffer.from(chunk)); callback(); }
  }

  function inbound(method, pathname = '/api/sessions/s-1/images') {
    const req = new Readable({ read() {} });
    req.method = method;
    req.url = pathname;
    req.headers = { 'content-type': 'image/png' };
    req.complete = false;
    return req;
  }

  const tick = () => new Promise((resolve) => setImmediate(resolve));

  function webBody(onPull) {
    return new ReadableStream({ pull: onPull });
  }

  let lines = [];
  beforeEach(() => {
    lines = [];
    forward._setForwardLogForTests((line) => lines.push(line));
    lq._resetForTests();
  });
  afterEach(() => {
    forward._setForwardLogForTests(null);
    lq._resetForTests();
  });

  function refusal(res) {
    return (detail) => {
      res.writeHead(503, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: false, code: 'machine_unreachable', detail }));
      return true;
    };
  }

  // ---------------------------------------------------------------------------------------------
  // A successful forward writes exactly one line with abort=none
  // ---------------------------------------------------------------------------------------------

  test('a successful forward writes one [session-forward] line with abort=none and no id or query', async () => {
    const clock = fakeClock();
    const req = inbound('GET', '/api/sessions/secret-session-id/images/pic.png');
    req.push(null);
    const res = new ClientResponse();
    const seen = {};
    await forward.streamForward(req, res, {
      targetUrl: new URL('https://box-a.example:3456/api/sessions/secret-session-id/images/pic.png?token=x'),
      peerHeaders: {},
      requestHeaders: forward.SESSION_REQUEST_HEADERS,
      responseHeaders: forward.SESSION_RESPONSE_HEADERS,
      refuse: refusal(res),
      machineId: 'box-a',
      fetchImpl: async (url, init) => {
        seen.purpose = init.purpose;
        let sent = false;
        return {
          status: 200,
          headers: new Headers({ 'content-type': 'image/png' }),
          body: webBody((controller) => { if (!sent) { sent = true; controller.enqueue(new Uint8Array(3 * KB)); } else controller.close(); }),
        };
      },
      setTimeoutFn: clock.setTimeoutFn,
      clearTimeoutFn: clock.clearTimeoutFn,
    });
    assert.equal(res.statusCode, 200);
    assert.equal(Buffer.concat(res.chunks).length, 3 * KB);
    assert.equal(lines.length, 1, 'exactly one completion line');
    assert.match(lines[0], /^\[session-forward\] route=images machine=box-a status=200 ttfbMs=\d+ totalMs=\d+ bytesUp=0 bytesDown=3072 abort=none sid=-$/);
    assert.ok(!lines[0].includes('secret-session-id') && !lines[0].includes('pic.png') && !lines[0].includes('token'));
    assert.equal(seen.purpose, 'session-forward:images', 'the pinned transport line is tagged with the route');
    assert.equal(clock.pending(), 0, 'no timer is left armed');
  });

  // ---------------------------------------------------------------------------------------------
  // A slow upload that keeps moving completes; a silent one aborts at the idle budget
  // ---------------------------------------------------------------------------------------------

  test('a body uploading at 20 KB/s for 45 s completes (past the old 30 s TOTAL deadline)', async () => {
    const clock = fakeClock();
    const req = inbound('POST');
    const res = new ClientResponse();
    let received = 0;
    const done = forward.streamForward(req, res, {
      targetUrl: new URL('https://box-a.example:3456/api/sessions/s-1/images'),
      peerHeaders: {},
      requestHeaders: forward.SESSION_REQUEST_HEADERS,
      responseHeaders: forward.SESSION_RESPONSE_HEADERS,
      refuse: refusal(res),
      machineId: 'box-a',
      fetchImpl: async (url, init) => {
        const reader = init.body.getReader();
        for (;;) {
          const { value, done: finished } = await reader.read();
          if (finished) break;
          received += value.byteLength;
        }
        return { status: 201, headers: new Headers({ 'content-type': 'application/json' }), body: null };
      },
      setTimeoutFn: clock.setTimeoutFn,
      clearTimeoutFn: clock.clearTimeoutFn,
    });
    assert.equal(clock.armed[0], forward.FORWARD_IDLE_FLOOR_MS, 'an unmeasured box gets the 30 s idle floor');
    for (let second = 0; second < 45; second += 1) {
      req.push(Buffer.alloc(20 * KB));
      await tick();
      await tick();
      clock.advance(1000);
    }
    req.complete = true;
    req.push(null);
    await done;
    assert.equal(res.statusCode, 201, 'the 45 s upload completed — the box answered');
    assert.equal(received, 45 * 20 * KB, 'every byte reached the box');
    assert.equal(lines.length, 1);
    assert.match(lines[0], new RegExp(` status=201 .* bytesUp=${45 * 20 * KB} bytesDown=0 abort=none sid=-$`));
  });

  test('a forward with no bytes for the idle budget aborts with abort=idle and the caller\'s timeout refusal', async () => {
    const clock = fakeClock();
    const req = inbound('POST');
    const res = new ClientResponse();
    const done = forward.streamForward(req, res, {
      targetUrl: new URL('https://box-a.example:3456/api/sessions/s-1/images'),
      peerHeaders: {},
      requestHeaders: forward.SESSION_REQUEST_HEADERS,
      responseHeaders: forward.SESSION_RESPONSE_HEADERS,
      refuse: refusal(res),
      machineId: 'box-a',
      fetchImpl: (url, init) => new Promise((resolve, reject) => {
        init.signal.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })), { once: true });
      }),
      setTimeoutFn: clock.setTimeoutFn,
      clearTimeoutFn: clock.clearTimeoutFn,
    });
    req.push(Buffer.alloc(KB)); // one chunk, then silence
    await tick();
    clock.advance(forward.FORWARD_IDLE_FLOOR_MS - 1);
    await tick();
    assert.equal(res.statusCode, 0, 'still inside the idle budget');
    clock.advance(1);
    await done;
    assert.equal(res.statusCode, 503);
    assert.match(Buffer.concat(res.chunks).toString(), /"detail":"timeout"/);
    assert.match(lines[0], / status=503 .* abort=idle sid=-$/);
  });

  test('a measured box stretches the idle budget to 8 RTO (RTO 6 600 ms -> 52 800 ms), floor 30 s, ceiling 120 s', async () => {
    lq.forMachine('box-a').observeRtt(2200); // srtt 2200, rttvar 1100 -> RTO 6600
    const clock = fakeClock();
    const req = inbound('GET');
    req.push(null);
    const res = new ClientResponse();
    await forward.streamForward(req, res, {
      targetUrl: new URL('https://box-a.example:3456/api/sessions/s-1/images/x'),
      peerHeaders: {},
      requestHeaders: forward.SESSION_REQUEST_HEADERS,
      responseHeaders: forward.SESSION_RESPONSE_HEADERS,
      refuse: refusal(res),
      machineId: 'box-a',
      fetchImpl: async () => ({ status: 204, headers: new Headers(), body: null }),
      setTimeoutFn: clock.setTimeoutFn,
      clearTimeoutFn: clock.clearTimeoutFn,
    });
    assert.equal(clock.armed[0], 52_800);
  });

  // ---------------------------------------------------------------------------------------------
  // A response body that stalls after its headers is destroyed at the idle budget
  // ---------------------------------------------------------------------------------------------

  test('a response body that stalls after the headers is destroyed at the idle budget (it used to hang)', async () => {
    const clock = fakeClock();
    const req = inbound('GET');
    req.push(null);
    const res = new ClientResponse();
    const done = forward.streamForward(req, res, {
      targetUrl: new URL('https://box-a.example:3456/api/sessions/s-1/images/x'),
      peerHeaders: {},
      requestHeaders: forward.SESSION_REQUEST_HEADERS,
      responseHeaders: forward.SESSION_RESPONSE_HEADERS,
      refuse: refusal(res),
      machineId: 'box-a',
      fetchImpl: async (url, init) => {
        let sent = false;
        return {
          status: 200,
          headers: new Headers({ 'content-type': 'image/png' }),
          body: new ReadableStream({
            start(controller) {
              init.signal.addEventListener('abort', () => controller.error(Object.assign(new Error('aborted'), { name: 'AbortError' })), { once: true });
            },
            pull(controller) {
              if (!sent) { sent = true; controller.enqueue(new Uint8Array(KB)); }
              return new Promise(() => {}); // then stalls for ever
            },
          }),
        };
      },
      setTimeoutFn: clock.setTimeoutFn,
      clearTimeoutFn: clock.clearTimeoutFn,
    });
    for (let i = 0; i < 5; i += 1) await tick();
    assert.equal(res.statusCode, 200, 'the headers went out');
    assert.equal(res.destroyed, false);
    clock.advance(forward.FORWARD_IDLE_FLOOR_MS);
    await done;
    assert.equal(res.destroyed, true, 'the stalled response was destroyed (the client sees a network error)');
    assert.match(lines[0], / status=200 .* bytesDown=1024 abort=idle sid=-$/);
    assert.equal(clock.pending(), 0);
  });
});
