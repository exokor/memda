'use strict';

// @test-inputs: ../lib/peer-stream-forward.js

// The `[session-forward] route=…` completion line names the session the forwarded request is scoped
// to, as an 8-char prefix, so a burst of forwarded requests can be attributed to a session (and so to
// a page component). The line still never carries a path, a query value, a header or the full
// session id.
//
//   A forwarded request with `?session=abcdef12-3456-…` logs `sid=abcdef12`;
//          a request with no `?session=` logs `sid=-`.
//
// Tier: unit. Nothing binds a port and nothing is dialled: `streamForward` is driven in-process with an
// injected `fetchImpl`, a real inbound Readable and a Writable response. All fixtures are SYNTHETIC
// (made-up uuids); no real session id appears here.

const { test, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const { Readable, Writable } = require('node:stream');

const forward = require('../lib/peer-stream-forward');
const lq = require('../lib/link-quality');

/** A ServerResponse-shaped Writable: writeHead + the bytes `pipeline` would stream into it. */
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

/** A fully received GET: no body, and the request's own `close` is never an abort (`complete: true`). */
function inbound(pathname) {
  const req = new Readable({ read() {} });
  req.method = 'GET';
  req.url = pathname;
  req.headers = { host: '127.0.0.1' };
  req.complete = true;
  req.push(null);
  return req;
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

/** Drive one successful forward through the real `streamForward` and return the completion lines. */
async function run(pathname) {
  const req = inbound(pathname);
  const res = new ClientResponse();
  await forward.streamForward(req, res, {
    targetUrl: forward.buildTargetUrl('https://box-a.example:3456', new URL(pathname, 'http://127.0.0.1:3456')),
    peerHeaders: {},
    requestHeaders: forward.SESSION_REQUEST_HEADERS,
    responseHeaders: forward.SESSION_RESPONSE_HEADERS,
    refuse: () => true,
    machineId: 'box-a',
    fetchImpl: async () => ({ status: 204, headers: new Headers(), body: null }),
  });
  return lines.slice();
}

test('a forwarded request logs the 8-char session prefix, never the full id', async () => {
  const out = await run('/api/programs/grants/pending?session=abcdef12-3456-7890-abcd-ef1234567890');
  assert.equal(out.length, 1, 'exactly one completion line');
  assert.match(out[0], /^\[session-forward\] route=programs-grants-pending machine=box-a /);
  assert.match(out[0], / sid=abcdef12$/);
  assert.ok(!out[0].includes('abcdef12-3456'), 'the full session id must never be logged');
});

test('a forwarded request with no `?session=` logs sid=-', async () => {
  const out = await run('/api/programs/grants/pending');
  assert.equal(out.length, 1, 'exactly one completion line');
  assert.match(out[0], / sid=-$/);
});

test('a blank session value is "-", and a short one is passed through as its own prefix', async () => {
  const blank = await run('/api/x?session=');
  assert.match(blank[0], / sid=-$/, 'an empty value is "no session"');

  lines = [];
  const short = await run('/api/x?session=abc');
  assert.match(short[0], / sid=abc$/, 'a shorter-than-8 value is not padded or dropped');
});

test('the query value itself never leaks — only the 8-char prefix is on the line', async () => {
  const out = await run('/api/programs/grants/pending?session=deadbeef-cafe-4000-8000-0123456789ab&token=MARKER_TOKEN');
  assert.equal(out.length, 1);
  assert.match(out[0], / sid=deadbeef$/);
  assert.ok(!out[0].includes('cafe'), 'the remainder of the id is not logged');
  assert.ok(!out[0].includes('MARKER_TOKEN'), 'the stripped hub token never reaches the line');
});
