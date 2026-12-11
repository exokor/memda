'use strict';

// @test-inputs: ../lib/fleet-session-lists.js ../lib/api/fleet-session-lists.js ../lib/api/conditional-json.js ../lib/revalidating-cache.js

// A repeat fleet-list read whose content has not changed
// transfers no body. Two halves:
//   The HUB's forward asks the member with the ETag it last saw and folds a 304 into the held
//        body (the fan-out caller parses exactly what a 200 would have given it);
//   The MEMBER answers a forwarded leg through `sendConditionalJson`, with the tag computed over
//        the churn-stripped body so `stale`/`catalogGeneration` (which move on every read without the
//        content changing) cannot defeat the 304.
// The transfer numbers are measured over synthetic bodies of a fixed width; no session data
// and no real host appear. No port, no server, no child process: every transport is injected, and the
// hub forward is driven through the EXACT production wrapper (`createRevalidatingForward`) over a
// fake member rather than the module's own cache.

const test = require('node:test');
const assert = require('node:assert/strict');

const fleet = require('../lib/fleet-session-lists');
const { createRevalidatingCache } = require('../lib/revalidating-cache');
const { fleetListEtagBody } = require('../lib/api/fleet-session-lists');
const { computeJsonEtag } = require('../lib/api/conditional-json');

// ---- fixtures ---------------------------------------------------------------------------------

function machine(instanceId) {
  return { instanceId, displayName: `box-${instanceId}`, url: `http://${instanceId}.invalid:3456`, enabled: true, health: 'reachable' };
}

/** The Recent catalog body shape: content rows + the two per-read churn fields. */
function catalogBody({ generation = 1, stale = false, sessions = [] } = {}) {
  return { sessions, lastActiveProject: null, stale, catalogGeneration: generation };
}

/** The tag the MEMBER computes: over the churn-stripped body (what lib/api/fleet-session-lists.js does). */
function memberTag(body) {
  return computeJsonEtag(JSON.stringify(fleetListEtagBody(body)));
}

/** A member stand-in: owns a stable body, answers `ifNoneMatch` with a bodiless 304, records wire bytes. */
function memberServer(holder, wire) {
  return (request) => {
    const tag = memberTag(holder.body);
    if (request.ifNoneMatch && request.ifNoneMatch === tag) {
      wire.push(0);
      return Promise.resolve({ ok: true, status: 304, contentType: 'application/json', text: '', etag: tag });
    }
    const text = JSON.stringify(holder.body);
    wire.push(Buffer.byteLength(text));
    return Promise.resolve({ ok: true, status: 200, contentType: 'application/json', text, etag: tag });
  };
}

function fakeRes() {
  const state = { status: 0, headers: null, chunks: [] };
  return {
    state,
    writeHead(status, headers) { state.status = status; if (headers) state.headers = headers; return this; },
    setHeader(key, value) { state.headers = { ...(state.headers || {}), [key]: value }; return this; },
    end(chunk) {
      if (chunk !== undefined && chunk !== null) state.chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
      return this;
    },
    body() { return Buffer.concat(state.chunks).toString('utf8'); },
    json() { return JSON.parse(this.body()); },
  };
}

function recentSpec() {
  return {
    rowsKey: 'sessions',
    rowId: (row) => String(row.id || ''),
    select: (rows, { limit }) => rows.slice(0, limit),
    lastGood: true,
    unfiltered: () => true,
    limitOf: () => 50,
  };
}

function localCatalog(body) {
  return (req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(body));
  };
}

/** Drive the exact production forward wrapper for one member request. */
function hubForward(member, wire) {
  return fleet.createRevalidatingForward(memberServer(member, wire), createRevalidatingCache(), 2_000);
}

// ---- The hub forward asks with the held tag and folds the 304 ---------------------

test('two identical reads — the 2nd leg is a bodiless 304 and the caller still gets the held body', async () => {
  const holder = { body: catalogBody({ sessions: [{ id: 's1', activityMs: 5 }] }) };
  const wire = [];
  const forward = hubForward(holder, wire);
  const request = { machine: machine('box-a'), pathname: '/api/recent-sessions', search: '?limit=50&owner=self' };

  const first = await forward(request);
  assert.equal(first.status, 200, 'the first read is a full 200');
  assert.equal(first.text, JSON.stringify(holder.body));

  const second = await forward(request);
  assert.equal(second.status, 200, 'the 304 is folded back to a 200');
  assert.equal(second.text, JSON.stringify(holder.body), 'the caller sees the held body, not an empty 304');

  assert.deepEqual(wire, [Buffer.byteLength(JSON.stringify(holder.body)), 0], 'the second leg carried no body');
});

test('a changed row comes back as a fresh 200 with a new tag', async () => {
  const holder = { body: catalogBody({ sessions: [{ id: 's1' }] }) };
  const wire = [];
  const forward = hubForward(holder, wire);
  const request = { machine: machine('box-a'), pathname: '/api/recent-sessions', search: '?limit=50&owner=self' };

  await forward(request);
  holder.body = catalogBody({ sessions: [{ id: 's1' }, { id: 's2' }] });
  const changed = await forward(request);

  assert.equal(changed.status, 200);
  assert.deepEqual(JSON.parse(changed.text).sessions.map((r) => r.id), ['s1', 's2']);
  assert.ok(wire[1] > 0, 'the changed list moves its body');
});

test('ten unchanged reads move exactly one body + nine bodiless legs (>= 80% fewer bytes)', async () => {
  const rows = Array.from({ length: 200 }, (_, i) => ({ id: `sess-${String(i).padStart(4, '0')}`, activityMs: i }));
  const holder = { body: catalogBody({ sessions: rows }) };
  const wire = [];
  const forward = hubForward(holder, wire);
  const request = { machine: machine('box-a'), pathname: '/api/recent-sessions', search: '?limit=50&owner=self' };

  for (let i = 0; i < 10; i += 1) {
    const answer = await forward(request);
    assert.equal(answer.status, 200, `read ${i + 1} answers (folded from 304 when unchanged)`);
    assert.equal(JSON.parse(answer.text).sessions.length, 200, 'every read returns the full list to the caller');
  }

  const oneBody = Buffer.byteLength(JSON.stringify(holder.body));
  const total = wire.reduce((a, b) => a + b, 0);
  const before = oneBody * 10;
  const drop = 1 - total / before;
  assert.equal(wire.filter((n) => n === 0).length, 9, 'nine of the ten legs carried no body');
  assert.equal(total, oneBody, 'the whole burst moved exactly one body');
  assert.ok(drop >= 0.8, `expected >= 80% fewer transferred bytes, measured ${(drop * 100).toFixed(1)}%`);
  assert.ok(before - total > 0);
});

test('a revalidation cache miss on a fresh key is a full 200 (never a phantom 304)', async () => {
  const holder = { body: catalogBody({ sessions: [{ id: 's1' }] }) };
  const wire = [];
  const forward = hubForward(holder, wire);
  const answer = await forward({ machine: machine('box-a'), pathname: '/api/recent-sessions', search: '?limit=50&owner=self' });
  assert.equal(answer.text, JSON.stringify(holder.body));
  assert.equal(wire[0] > 0, true);
});

// ---- The member's own conditional answer --------------------------------------------------

test('a forwarded read is 200 + ETag, then a bodiless 304 on the matching If-None-Match', () => {
  const body = catalogBody({ generation: 7, stale: true, sessions: [{ id: 's1' }] });
  const local = localCatalog(body);

  const first = fakeRes();
  const ret = fleet.runConditionalMemberRead(
    local, recentSpec(),
    { headers: { 'x-ctm-forwarded-by': 'hub-1' }, method: 'GET' },
    first,
    new URL('http://box.invalid/api/recent-sessions?limit=50&owner=self'),
  );
  assert.equal(ret, undefined, 'the local handler\'s own return value is passed through');
  assert.equal(first.state.status, 200);
  const tag = first.state.headers.ETag;
  assert.ok(tag, 'the 200 carries a validator');
  assert.equal(first.body(), JSON.stringify(body), 'the emitted body is whole and unchanged');

  const second = fakeRes();
  fleet.runConditionalMemberRead(
    local, recentSpec(),
    { headers: { 'x-ctm-forwarded-by': 'hub-1', 'if-none-match': tag }, method: 'GET' },
    second,
    new URL('http://box.invalid/api/recent-sessions?limit=50&owner=self'),
  );
  assert.equal(second.state.status, 304);
  assert.equal(second.body(), '', 'a 304 carries no body');
  assert.equal(second.state.headers.ETag, tag);
});

test('a LOCAL caller (no forwarded/machine header) is written byte-for-byte as the handler wrote it', () => {
  const body = catalogBody({ generation: 3, sessions: [{ id: 'x' }] });
  const res = fakeRes();
  const ret = fleet.fleetRouted('GET /api/recent-sessions', localCatalog(body), recentSpec(), { env: {} })(
    { headers: {}, method: 'GET' },
    res,
    new URL('http://box.invalid/api/recent-sessions?limit=50'),
  );
  assert.equal(ret, undefined);
  assert.equal(res.state.status, 200);
  assert.equal(res.body(), JSON.stringify(body));
  assert.equal(res.state.headers.ETag, undefined, 'a local browser read gains no ETag');
});

test('a non-2xx or non-JSON local answer is re-emitted verbatim, never reshaped', () => {
  const nonJson = fakeRes();
  fleet.runConditionalMemberRead(
    (req, res) => { res.writeHead(200, { 'Content-Type': 'text/plain' }); res.end('<html>nope</html>'); },
    recentSpec(),
    { headers: { 'x-ctm-forwarded-by': 'hub-1' }, method: 'GET' },
    nonJson,
    new URL('http://box.invalid/api/recent-sessions'),
  );
  assert.equal(nonJson.state.status, 200);
  assert.equal(nonJson.body(), '<html>nope</html>');
  assert.equal(nonJson.state.headers.ETag, undefined);

  const pending = fakeRes();
  fleet.runConditionalMemberRead(
    (req, res) => { res.writeHead(202, { 'Content-Type': 'application/json' }); res.end('{"pending":true}'); },
    recentSpec(),
    { headers: { 'x-ctm-forwarded-by': 'hub-1' }, method: 'GET' },
    pending,
    new URL('http://box.invalid/api/recent-sessions'),
  );
  assert.equal(pending.state.status, 202, 'a 202 pending buffer keeps its status');
  assert.equal(pending.state.headers.ETag, undefined, 'a non-2xx answer gains no validator');
});

test('isForwardedListRead: either hub marker names a forwarded leg; a plain browser read does not', () => {
  assert.equal(fleet.isForwardedListRead({ headers: { 'x-ctm-forwarded-by': 'hub-1' } }), true);
  assert.equal(fleet.isForwardedListRead({ headers: { 'x-ctm-machine': 'box-a' } }), true);
  assert.equal(fleet.isForwardedListRead({ headers: {} }), false);
  assert.equal(fleet.isForwardedListRead(undefined), false);
});
