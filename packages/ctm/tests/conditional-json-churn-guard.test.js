'use strict';

// @test-inputs: ../lib/api/fleet-session-lists.js ../lib/api/conditional-json.js ../lib/recent-session-catalog-response.js

// The ETag for a fleet-list response is computed over the CHURN-STRIPPED
// body, so a field that moves on every read without the content changing (`stale`, `catalogGeneration`
// — both present in the real Recent catalog body) cannot churn the tag and defeat the 304. The 200
// emitted to the caller is still the WHOLE body: only the tag ignores those keys.
//
// The real catalog builder is driven here to prove the churn keys the strip list names are the keys
// the body actually carries. All fixtures are synthetic.

const test = require('node:test');
const assert = require('node:assert/strict');

const { fleetListEtagBody, sendConditionalFleetList, PER_READ_TOP_LEVEL_KEYS } = require('../lib/api/fleet-session-lists');
const { computeJsonEtag, sendConditionalJson } = require('../lib/api/conditional-json');
const { buildRecentSessionCatalogResponse } = require('../lib/recent-session-catalog-response');

function fakeRes() {
  const state = { status: 0, headers: null, chunks: [] };
  return {
    state,
    writeHead(status, headers) { state.status = status; if (headers) state.headers = headers; return this; },
    end(chunk) {
      if (chunk !== undefined && chunk !== null) state.chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
      return this;
    },
    body() { return Buffer.concat(state.chunks).toString('utf8'); },
  };
}

test('two bodies differing only in `stale`/`catalogGeneration` share one ETag', () => {
  const a = { sessions: [{ id: 's1' }], lastActiveProject: null, stale: false, catalogGeneration: 1 };
  const b = { sessions: [{ id: 's1' }], lastActiveProject: null, stale: true, catalogGeneration: 42 };
  assert.equal(computeJsonEtag(JSON.stringify(fleetListEtagBody(a))), computeJsonEtag(JSON.stringify(fleetListEtagBody(b))));
});

test('a body whose CONTENT changed gets a new ETag', () => {
  const a = { sessions: [{ id: 's1' }], lastActiveProject: null, stale: true, catalogGeneration: 3 };
  const b = { sessions: [{ id: 's1' }, { id: 's2' }], lastActiveProject: null, stale: true, catalogGeneration: 3 };
  assert.notEqual(computeJsonEtag(JSON.stringify(fleetListEtagBody(a))), computeJsonEtag(JSON.stringify(fleetListEtagBody(b))));
});

test('the churn list names the keys the REAL catalog body carries (stale, catalogGeneration)', () => {
  const built = buildRecentSessionCatalogResponse({
    query: { limit: 50 },
    hostname: 'box.invalid',
    sessions: [{ id: 's1', activityMs: 1 }],
    lastActiveProject: null,
    stale: true,
    generation: 9,
  });
  const body = JSON.parse(built.buffer.toString('utf8'));
  for (const key of ['stale', 'catalogGeneration']) {
    assert.ok(Object.prototype.hasOwnProperty.call(body, key), `the catalog body has ${key}`);
    assert.ok(PER_READ_TOP_LEVEL_KEYS.has(key), `the strip list drops ${key}`);
  }
  // …and the strip does NOT remove content (`sessions`/`lastActiveProject`).
  const stripped = fleetListEtagBody(body);
  assert.ok(Array.isArray(stripped.sessions) && stripped.sessions.length === 1);
  assert.ok(Object.prototype.hasOwnProperty.call(stripped, 'lastActiveProject'));
  assert.equal('stale' in stripped, false);
  assert.equal('catalogGeneration' in stripped, false);

  // Two builds with the SAME rows but a bumped generation serve the same validator.
  const built2 = buildRecentSessionCatalogResponse({
    query: { limit: 50 }, hostname: 'box.invalid', sessions: [{ id: 's1', activityMs: 1 }], lastActiveProject: null, stale: false, generation: 10,
  });
  const body2 = JSON.parse(built2.buffer.toString('utf8'));
  assert.equal(computeJsonEtag(JSON.stringify(fleetListEtagBody(body))), computeJsonEtag(JSON.stringify(fleetListEtagBody(body2))));
});

test('only TOP-LEVEL per-read keys are dropped — a row field that happens to end in At is content', () => {
  const body = { sessions: [{ id: 's1', observedAt: '2026-01-01T00:00:00.000Z' }], scannedAt: 'x' };
  const stripped = fleetListEtagBody(body);
  assert.equal('scannedAt' in stripped, false, 'a top-level per-read stamp is dropped');
  assert.equal(stripped.sessions[0].observedAt, '2026-01-01T00:00:00.000Z', 'a ROW field is never dropped');
});

test('a non-object body is returned untouched (its JSON text is the tag input)', () => {
  assert.equal(fleetListEtagBody(null), null);
  assert.deepEqual(fleetListEtagBody([1, 2]), [1, 2]);
});

test('sendConditionalFleetList: 200 carries the WHOLE body; a matching If-None-Match answers 304', () => {
  const body = { sessions: [{ id: 's1' }], lastActiveProject: null, stale: true, catalogGeneration: 5 };
  const first = fakeRes();
  sendConditionalFleetList({ method: 'GET', headers: {} }, first, 200, body);
  assert.equal(first.state.status, 200);
  assert.equal(first.body(), JSON.stringify(body), 'the churn fields ARE on the wire in the 200');
  const tag = first.state.headers.ETag;

  const second = fakeRes();
  sendConditionalFleetList({ method: 'GET', headers: { 'if-none-match': tag } }, second, 200, body);
  assert.equal(second.state.status, 304);
  assert.equal(second.body(), '');
});

test('a caller that supplies its own etagBody overrides the default strip', () => {
  const body = { sessions: [{ id: 's1' }], custom: 1 };
  const first = fakeRes();
  sendConditionalFleetList({ method: 'GET', headers: {} }, first, 200, body, {}, { etagBody: { keep: 'this' } });
  assert.equal(first.state.headers.ETag, computeJsonEtag(JSON.stringify({ keep: 'this' })));
});

test('sendConditionalJson (the underlying writer) is unchanged: no etagBody means the whole body is the tag', () => {
  const body = { a: 1 };
  const res = fakeRes();
  sendConditionalJson({ method: 'GET', headers: {} }, res, 200, body);
  assert.equal(res.state.headers.ETag, computeJsonEtag(JSON.stringify(body)));
});

test('a POST is never answered 304 (conditional reads are GET/HEAD only)', () => {
  const body = { sessions: [] };
  const first = fakeRes();
  sendConditionalFleetList({ method: 'POST', headers: {} }, first, 200, body);
  const tag = first.state.headers.ETag;

  const second = fakeRes();
  sendConditionalFleetList({ method: 'POST', headers: { 'if-none-match': tag } }, second, 200, body);
  assert.equal(second.state.status, 200, 'a non-GET keeps its full body');
});
