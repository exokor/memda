'use strict';

// Peer HTTP dials ask for gzip; this is the unit-level half. The listener-boundary compressor
// re-labels a 200's strong ETag `"x"` as `"x-gzip"` (RFC 9110 §8.8.3.3 — a content-coded
// representation needs its own validator), so a peer that stored only the coded tag must still get a
// 304 out of `sendConditionalJson`. `lib/api/conditional-json.js` `ifNoneMatchHits` is not exported;
// this file drives it through `sendConditionalJson` with a plain record-and-return req/res pair, so
// nothing binds a port and no `~/.memda` state is read.
//
// The wire round trip (a real listener coding a >1024 B body and the coded tag arriving back as a
// 304) lives in tests-integration/peer-gzip.test.js; this file pins the comparison rule itself.

const { test } = require('node:test');
const assert = require('node:assert/strict');

const { sendConditionalJson, computeJsonEtag } = require('../lib/api/conditional-json');
const { suffixEtag } = require('../lib/http-response-compression');

// A synthetic JSON body (shape only — NOT a real payload); its size is irrelevant here, because the
// suffixed tag is applied by the listener, not by this module.
const BODY = Object.freeze({ ok: true, rows: [{ id: 'synthetic-1', label: 'y'.repeat(80) }] });
const TEXT = JSON.stringify(BODY);
const ETAG = computeJsonEtag(TEXT);
const CODED = suffixEtag(ETAG, 'gzip');

/** The smallest req/res pair `sendConditionalJson` touches: it reads headers/method, writes a head, ends. */
function recorder() {
  const out = { status: null, headers: null, body: '' };
  return {
    out,
    writeHead(status, headers) { out.status = status; out.headers = headers; },
    end(body) { out.body = body === undefined ? '' : String(body); },
  };
}

/** What `sendConditionalJson` answers for one `If-None-Match` value and method. */
function answer({ ifNoneMatch, method = 'GET' } = {}) {
  const res = recorder();
  const req = { method, headers: ifNoneMatch === undefined ? {} : { 'if-none-match': ifNoneMatch } };
  sendConditionalJson(req, res, 200, BODY);
  return res.out;
}

test('the coded validator is the plain tag with the coding suffix (the form the listener sends)', () => {
  assert.match(ETAG, /^"[0-9a-f]{16}"$/, 'the stored tag is a strong quoted content hash');
  assert.equal(CODED, `${ETAG.slice(0, -1)}-gzip"`, '`-gzip` lands inside the quotes');
  assert.notEqual(CODED, ETAG);
});

test('a client that stored only the coded `-gzip` tag is answered 304', () => {
  const coded = answer({ ifNoneMatch: CODED });
  assert.equal(coded.status, 304);
  assert.equal(coded.body, '', 'a 304 carries no body');
});

test('a stored identity tag still hits (no regression for a stored uncoded validator)', () => {
  assert.equal(answer({ ifNoneMatch: ETAG }).status, 304);
});

test('the weak form of the coded tag hits (the `W/` prefix is dropped before comparison)', () => {
  assert.equal(answer({ ifNoneMatch: `W/${CODED}` }).status, 304);
});

test('the coded tag hits inside a comma list and inside an array-valued header', () => {
  assert.equal(answer({ ifNoneMatch: `"stale", ${CODED}` }).status, 304);
  assert.equal(answer({ ifNoneMatch: ['"stale"', CODED] }).status, 304);
});

test('`*` matches, and a stale tag still yields the 200 body', () => {
  const star = answer({ ifNoneMatch: '*' });
  assert.equal(star.status, 304);
  const stale = answer({ ifNoneMatch: '"stale-tag"' });
  assert.equal(stale.status, 200);
  assert.equal(stale.body, TEXT);
});

test('the suffix rule does not make every tag match — a bare coding suffix is not a tag', () => {
  // `-gzip"` with no hash, and the empty entry a trailing comma leaves, must both miss.
  assert.equal(answer({ ifNoneMatch: '-gzip"' }).status, 200);
  assert.equal(answer({ ifNoneMatch: ', ' }).status, 200);
});

test('no If-None-Match at all is a plain 200', () => {
  assert.equal(answer().status, 200);
});

test('a conditional reap is GET/HEAD only: the coded tag on a POST does not turn it into a 304', () => {
  assert.equal(answer({ ifNoneMatch: CODED, method: 'GET' }).status, 304);
  assert.equal(answer({ ifNoneMatch: CODED, method: 'HEAD' }).status, 304);
  assert.equal(answer({ ifNoneMatch: CODED, method: 'POST' }).status, 200);
});

test('a 304 keeps the caller-visible validator and Cache-Control the module writes', () => {
  const out = answer({ ifNoneMatch: CODED });
  assert.equal(out.headers.ETag, ETAG, 'the 304 re-sends the underlying validator');
  assert.equal(out.headers['Cache-Control'], 'no-store');
});
