'use strict';

// @test-inputs: ../http/admin-api.js ../http/api-utils.js ../lib/service-alert-store.js ../../shared/backup-retention.js

// The Memda door CTM's LAN listener posts to. CTM cannot write Memda's brain-kv store
// directly, so an unreachable LAN address raises a machine alert through the existing admin surface:
//
//   POST /api/memda/alerts   body {service, type, title?, message?}
//
// The route is the thin validator/forwarder; `addServiceAlert` (packages/agent/lib/service-alert-store.js)
// owns dedup by `{service,type}`, the 20-row cap and the `service:type:at` id the dashboard's own
// dismiss keys on. This file pins the route contract: valid body → forwarded verbatim, missing/oversized
// service|type → 400 with the store untouched, a non-2xx-forgery shape never reaching the store, and a
// throwing store → 500 rather than an unhandled rejection.
//
// Tier: UNIT. The handler is driven directly (no server, no port) with a real request stream and a fake
// response; `deps.addServiceAlert` is a spy, so `skill-planner`/`brain` never load. The dedup/dismiss
// halves are exercised against the store's own pure kv face.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { Readable } = require('node:stream');

const { handleAdminApi } = require('../http/admin-api');
const alerts = require('../lib/service-alert-store');

const ALERTS_PATH = '/api/memda/alerts';

function makeReq(method, body) {
  const chunks = body === undefined ? [] : [Buffer.from(typeof body === 'string' ? body : JSON.stringify(body))];
  const req = Readable.from(chunks);
  req.method = method;
  return req;
}

function makeRes() {
  return {
    statusCode: null,
    headers: {},
    body: '',
    ended: false,
    setHeader(key, value) { this.headers[key] = value; },
    writeHead(status, headers) {
      this.statusCode = status;
      if (headers) Object.assign(this.headers, headers);
      return this;
    },
    end(chunk) {
      if (chunk !== undefined) this.body += chunk;
      this.ended = true;
      return this;
    },
  };
}

// Drive the route handler and resolve once the response is written. `handleAdminApi` returns `true`
// synchronously for a matched route; the body write settles on a later turn.
function callRoute({ method = 'POST', path = ALERTS_PATH, body, deps = {} } = {}) {
  const req = makeReq(method, body);
  const res = makeRes();
  const url = new URL(`http://127.0.0.1${path}`);
  const done = new Promise((resolve) => {
    const end = res.end.bind(res);
    res.end = (chunk) => { end(chunk); resolve(); };
  });
  const handled = handleAdminApi(req, res, url, deps);
  const json = () => JSON.parse(res.body);
  return { handled, res, done, json };
}

// The store's own kv face — dedup/dismiss are the store's job, so the route only has to forward
// `service`/`type` unchanged for those to hold.
function fakeKv() {
  let value = '';
  return { getKv: () => value, setKv: (_key, next) => { value = next; } };
}

test('a valid POST forwards {service,type,title,message} to addServiceAlert and answers 200', async () => {
  const seen = [];
  const { handled, res, done, json } = callRoute({
    body: { service: 'lan-listener', type: 'addr_in_use', title: 'LAN listener port is in use', message: 'port 8123 busy' },
    deps: { addServiceAlert: async (alert) => { seen.push(alert); } },
  });
  assert.equal(handled, true, 'the route is matched');
  await done;
  assert.equal(res.statusCode, 200);
  assert.deepEqual(json(), { ok: true });
  assert.deepEqual(seen, [{
    service: 'lan-listener', type: 'addr_in_use', title: 'LAN listener port is in use', message: 'port 8123 busy',
  }]);
});

test('the route forwards service/type unchanged, so the store\'s {service,type} dedup holds', async () => {
  const seen = [];
  const deps = { addServiceAlert: async (alert) => { seen.push(alert); } };
  // Two bind failures in one episode → two posts, same {service,type}; the store collapses them.
  await callRoute({ body: { service: 'lan-listener', type: 'addr_in_use', title: 'first', message: 'a' }, deps }).done;
  await callRoute({ body: { service: 'lan-listener', type: 'addr_in_use', title: 'second', message: 'b' }, deps }).done;
  assert.equal(seen.length, 2, 'the route forwards every post; it does not dedup itself');
  assert.deepEqual(seen.map((a) => `${a.service}:${a.type}`), ['lan-listener:addr_in_use', 'lan-listener:addr_in_use']);

  // The store, driven directly, keeps ONE row (the latest) — the id the dashboard dismisses.
  const kv = fakeKv();
  await alerts.addServiceAlert(kv, seen[0], { now: () => 1 });
  await alerts.addServiceAlert(kv, seen[1], { now: () => 2 });
  const rows = alerts.getServiceAlerts(kv);
  assert.equal(rows.length, 1, 'same {service,type} collapses to one alert');
  assert.equal(rows[0].message, 'b', 'the latest post overwrites');
  // …and the store's own dismiss removes it — the path a "Dismiss" click takes.
  await alerts.dismissServiceAlert(kv, rows[0].id);
  assert.deepEqual(alerts.getServiceAlerts(kv), []);
});

test('a missing service or type is refused 400 and never reaches the store', async () => {
  const seen = [];
  const deps = { addServiceAlert: async (alert) => { seen.push(alert); } };

  const noType = callRoute({ body: { service: 'lan-listener' }, deps });
  await noType.done;
  assert.equal(noType.res.statusCode, 400);
  assert.match(noType.json().error, /service and type/);

  const noService = callRoute({ body: { type: 'addr_in_use' }, deps });
  await noService.done;
  assert.equal(noService.res.statusCode, 400);

  const empty = callRoute({ body: {}, deps });
  await empty.done;
  assert.equal(empty.res.statusCode, 400);

  const blank = callRoute({ body: { service: '   ', type: 'addr_in_use' }, deps });
  await blank.done;
  assert.equal(blank.res.statusCode, 400, 'whitespace-only service is not a name');

  assert.deepEqual(seen, [], 'a refused body is never forwarded');
});

test('an oversized service or type is refused 400 (no unbounded alert key)', async () => {
  const seen = [];
  const deps = { addServiceAlert: async (alert) => { seen.push(alert); } };
  const long = 'x'.repeat(65);
  for (const body of [{ service: long, type: 't' }, { service: 's', type: long }]) {
    const call = callRoute({ body, deps });
    await call.done;
    assert.equal(call.res.statusCode, 400);
  }
  assert.deepEqual(seen, []);
});

test('non-string title/message degrade to empty, and long strings are clipped', async () => {
  const seen = [];
  const deps = { addServiceAlert: async (alert) => { seen.push(alert); } };

  await callRoute({ body: { service: 's', type: 't', title: 42, message: { nope: true } }, deps }).done;
  assert.deepEqual(seen[0], { service: 's', type: 't', title: '', message: '' }, 'non-strings become empty strings');

  await callRoute({ body: { service: 's', type: 't', title: 'y'.repeat(500), message: 'z'.repeat(2000) }, deps }).done;
  assert.equal(seen[1].title.length, 200);
  assert.equal(seen[1].message.length, 500);
});

test('a malformed JSON body is refused 400, not forwarded', async () => {
  const seen = [];
  const call = callRoute({ body: '{"service":', deps: { addServiceAlert: async (a) => { seen.push(a); } } });
  await call.done;
  assert.equal(call.res.statusCode, 400, 'readBody resolves {} on bad JSON, so the 400 is the missing service/type');
  assert.deepEqual(seen, []);
});

test('a throwing store answers 500 instead of rejecting the request', async () => {
  const call = callRoute({
    body: { service: 'lan-listener', type: 'addr_in_use' },
    deps: { addServiceAlert: async () => { throw new Error('brain write failed'); } },
  });
  await call.done;
  assert.equal(call.res.statusCode, 500);
  assert.equal(call.json().error, 'brain write failed');
});

test('only POST /api/memda/alerts is this route — a sibling verb shape is not matched', () => {
  // The GET/DELETE siblings are separate branches; a POST to a DIFFERENT alerts path must not be
  // swallowed by this branch (guards against a prefix-match regression).
  const call = callRoute({ method: 'POST', path: '/api/memda/alerts/wrong/extra', body: {} });
  assert.equal(call.handled, false, 'an unrelated path is not handled here');
});
