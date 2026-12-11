'use strict';

// The box's own model-availability
// answer, and the no-credential rule that makes it safe to ask.
//
//   The probe sends no credential header (for keyed rows of EVERY type), an origin that never
//          accepts reads `unreachable` inside the connect cap, a 401 answers `reachable`, and a
//          refused loopback port reads `no_server`.
//   The serialized response carries none of the fixture keys' bytes; `keyed` follows
//          `has_credential`.
//   The per-origin cache serves a second call inside ORIGIN_TTL_MS without probing again,
//          `?refresh=1` re-probes, and a second refresh inside 60 s does not.
//   Meta-test under load: 40 rows / 12 origins / 3 dead, ≤ PROBE_CONCURRENCY sockets at once,
//          and exactly ONE probe per origin per TTL even with 20 concurrent availability calls.
//
// Every probe here is driven through an injected `request` (a recording fake socket) and an injected
// clock, so no test in this file opens a real connection.
const test = require('node:test');
const assert = require('node:assert/strict');

const availability = require('../lib/model-availability');
const deepseek = require('@memda/agent/llm/deepseek');
const moonshot = require('@memda/agent/llm/moonshot');

const T0 = 1_700_000_000_000;

/**
 * A fake `http(s).request` that records every option bag and never opens a socket. Plans:
 *   { kind: 'response', status }  the origin answered with headers
 *   { kind: 'error', code }       the socket failed (ECONNREFUSED / ENOTFOUND / …)
 *   { kind: 'timeout' }           the origin accepted nothing — node's own connect cap fires
 *   { kind: 'never' }             no callback at all (the probe must not rely on it)
 */
function recordingRequest(behaviour = () => ({ kind: 'never' })) {
  const seen = [];
  const impl = (options, onResponse) => {
    seen.push(options);
    const plan = behaviour(options) || {};
    const handlers = {};
    const req = {
      on(event, fn) { handlers[event] = fn; return req; },
      once(event, fn) { handlers[event] = fn; return req; },
      destroy() { return req; },
      setTimeout() { return req; },
      end() {
        setImmediate(() => {
          if (plan.kind === 'response') {
            onResponse({ statusCode: plan.status, resume() {} });
            return;
          }
          if (plan.kind === 'error') {
            const err = new Error(plan.message || 'probe failed');
            if (plan.code) err.code = plan.code;
            if (handlers.error) handlers.error(err);
            return;
          }
          if (plan.kind === 'timeout' && handlers.timeout) handlers.timeout();
        });
        return req;
      },
    };
    return req;
  };
  impl.seen = seen;
  return impl;
}

/** No outgoing probe may carry a credential, from the row or from anywhere else. */
function assertNoCredentialHeaders(seen) {
  const forbidden = /^(authorization|x-api-key|api-key|x-portkey-|proxy-authorization|cookie)$/i;
  for (const options of seen) {
    for (const name of Object.keys(options.headers || {})) {
      assert.ok(!forbidden.test(name), `the probe must not send ${name} (${JSON.stringify(options.headers)})`);
    }
    assert.equal(options.method, 'GET');
    assert.equal(options.path, '/');
  }
}

/**
 * The box's loopback Memda stub for the READ path, extended to RECORD every call so the
 * removal's DELETE traffic can be asserted. `readStatus` / `deleteStatus` force a Memda failure.
 */
function memdaStub(providers, { readStatus = 200, deleteStatus = 200, deleteStatuses = null } = {}) {
  const calls = [];
  return {
    calls,
    requestJson: async (pathname, options = {}) => {
      const method = String((options && options.method) || 'GET');
      calls.push({ method, pathname });
      if (method === 'DELETE') {
        const status = deleteStatuses && Object.prototype.hasOwnProperty.call(deleteStatuses, pathname)
          ? deleteStatuses[pathname]
          : deleteStatus;
        return { status, json: { ok: status >= 200 && status < 300 } };
      }
      assert.equal(pathname, '/api/models/providers');
      return { status: readStatus, json: { providers } };
    },
    /** Every DELETE path this stub was asked for, in order. */
    deletes() {
      return calls.filter((call) => call.method === 'DELETE').map((call) => call.pathname);
    },
  };
}

// --- The probe itself -------------------------------------------------------------------

test('DEFAULT_ORIGINS carries the adapters\' own constants (deepseek/moonshot exported by the adapters themselves)', () => {
  assert.equal(availability.DEFAULT_ORIGINS.deepseek, deepseek.DEFAULT_BASE_URL);
  assert.equal(availability.DEFAULT_ORIGINS.moonshot, availability.originOf(moonshot.DEFAULT_BASE_URL));
  assert.equal(availability.DEFAULT_ORIGINS.ollama, 'http://127.0.0.1:11434');
  assert.equal(availability.PROBE_CONNECT_MS, 3000);
  assert.equal(availability.PROBE_TOTAL_MS, 5000);
  assert.equal(availability.ORIGIN_TTL_MS, 10 * 60 * 1000);
  assert.equal(availability.PROBE_CONCURRENCY, 4);
});

test('a keyed row of every type is probed with NO credential header at all', async () => {
  const providers = Object.keys(availability.DEFAULT_ORIGINS).map((type, index) => ({
    id: `row-${type}`,
    type,
    enabled: 1,
    has_credential: true,
    api_key_encrypted: `sk-fixture-secret-${index}`,
    custom_headers: { 'x-api-key': `sk-fixture-secret-${index}` },
    base_url: `https://${type}.example.test/v1`,
  }));
  const request = recordingRequest(() => ({ kind: 'response', status: 401 }));
  const body = await availability.buildAvailability({
    memdaClient: memdaStub(providers),
    loginState: {},
    delegatePrefs: [],
    cache: new Map(),
    now: () => T0,
    request,
  });
  assert.equal(request.seen.length, providers.length, 'one probe per distinct origin');
  assertNoCredentialHeaders(request.seen);
  assert.deepEqual(request.seen.map((o) => o.timeout), providers.map(() => availability.PROBE_CONNECT_MS));
  assert.deepEqual(body.routes.map((r) => r.reach), providers.map(() => 'reachable'));
  assert.deepEqual(body.routes.map((r) => r.status), providers.map(() => 401));
});

test('an origin that never accepts reads unreachable inside the connect cap (fake socket, no sleep)', async () => {
  // A real origin that accepts nothing settles on the socket's connect cap, which the probe arms via
  // `options.timeout`. The fake fires that same event, so the test proves the arithmetic
  // (`connectMs <= PROBE_CONNECT_MS`) with no 3 s sleep.
  const request = recordingRequest(() => ({ kind: 'timeout' }));
  assert.ok(availability.PROBE_CONNECT_MS <= 3200, 'the connect cap is what "within 3.2 s" means');
  const result = await availability.probeOrigin('https://dead.example.test', { request, now: () => T0 });
  assert.equal(result.reach, 'unreachable');
  assert.equal(result.status, null);
  assert.ok(result.connectMs <= availability.PROBE_CONNECT_MS, `connectMs ${result.connectMs} within the cap`);
  assert.deepEqual(request.seen.map((o) => o.timeout), [availability.PROBE_CONNECT_MS]);
  assertNoCredentialHeaders(request.seen);
});

test('a server that answers 401 is reachable; a refused loopback port is no_server', async () => {
  const ok = recordingRequest(() => ({ kind: 'response', status: 401 }));
  const reachable = await availability.probeOrigin('https://api.deepseek.com', { request: ok, now: () => T0 });
  assert.equal(reachable.reach, 'reachable');
  assert.equal(reachable.status, 401);
  assertNoCredentialHeaders(ok.seen);

  const refused = recordingRequest(() => ({ kind: 'error', code: 'ECONNREFUSED', message: 'connect ECONNREFUSED' }));
  const loopback = await availability.probeOrigin('http://127.0.0.1:11434', { request: refused, now: () => T0 });
  assert.equal(loopback.reach, 'no_server');
  assert.equal(loopback.status, null);

  const refusedOffBox = recordingRequest(() => ({ kind: 'error', code: 'ECONNREFUSED', message: 'connect ECONNREFUSED' }));
  const offBox = await availability.probeOrigin('https://api.openai.com', { request: refusedOffBox, now: () => T0 });
  assert.equal(offBox.reach, 'unreachable', 'a refused NON-loopback host is a network verdict, not "no server"');
});

test('DNS failure and an unusable origin are verdicts, never throws', async () => {
  const dns = recordingRequest(() => ({ kind: 'error', code: 'ENOTFOUND', message: 'getaddrinfo ENOTFOUND' }));
  assert.equal((await availability.probeOrigin('https://nope.invalid', { request: dns, now: () => T0 })).reach, 'unreachable');
  assert.equal((await availability.probeOrigin('', { request: dns, now: () => T0 })).reach, 'unknown');
  assert.equal((await availability.probeOrigin('not a url', { request: dns, now: () => T0 })).reach, 'unknown');
});

// --- The response never carries key material ---------------------------------------------

test('the serialized response contains no fixture key bytes, and keyed follows has_credential', async () => {
  const providers = [
    { id: 'keyed', type: 'deepseek', enabled: 1, has_credential: true, api_key_encrypted: 'sk-AAAA-fixture-key-one', base_url: 'https://api.deepseek.com' },
    { id: 'empty', type: 'moonshot', enabled: 1, has_credential: false, api_key_encrypted: '', base_url: 'https://api.moonshot.ai/v1' },
    { id: 'null-url', type: 'openai', enabled: 1, has_credential: true, api_key_encrypted: 'sk-BBBB-fixture-key-two', base_url: null },
    { id: 'disabled', type: 'google', enabled: 0, has_credential: true, api_key_encrypted: 'sk-CCCC-fixture-key-three', base_url: null },
  ];
  const request = recordingRequest(() => ({ kind: 'response', status: 200 }));
  const body = await availability.buildAvailability({
    memdaClient: memdaStub(providers),
    loginState: { providers: { claude: { account: { signedIn: true } }, codex: { account: { signedIn: false } } } },
    delegatePrefs: [{ agent: 'claude', lane: 'routed', model: 'deepseek-v4p1-flash', routeId: 'keyed' }],
    cache: new Map(),
    now: () => T0,
    request,
  });
  const serialized = JSON.stringify(body);
  for (const key of ['sk-AAAA-fixture-key-one', 'sk-BBBB-fixture-key-two', 'sk-CCCC-fixture-key-three']) {
    assert.equal(serialized.includes(key), false, `the response must not carry ${key}`);
  }
  assert.equal(serialized.includes('api_key_encrypted'), false);
  assert.equal(serialized.includes('custom_headers'), false);
  const byId = new Map(body.routes.map((row) => [row.id, row]));
  assert.equal(byId.get('keyed').keyed, true);
  assert.equal(byId.get('empty').keyed, false);
  assert.equal(byId.get('null-url').keyed, true);
  assert.equal(byId.get('disabled').enabled, false);
  // base_url NULL falls back to the adapter default; an unmapped type stays unknown.
  assert.equal(byId.get('null-url').origin, 'https://api.openai.com');
  assert.equal(byId.get('disabled').origin, 'https://generativelanguage.googleapis.com');
  assert.deepEqual(body.native, { claude: { signedIn: true }, codex: { signedIn: false } });
  assert.deepEqual(body.delegateDefaults, [
    { agent: 'claude', lane: 'routed', model: 'deepseek-v4p1-flash', routeId: 'keyed', reach: 'reachable' },
  ]);
});

test('a row whose type has no default origin reads reach unknown and is never probed', async () => {
  const request = recordingRequest(() => ({ kind: 'response', status: 200 }));
  const body = await availability.buildAvailability({
    memdaClient: memdaStub([{ id: 'exotic', type: 'mystery-gateway', enabled: 1, has_credential: true, base_url: '' }]),
    loginState: {},
    delegatePrefs: [],
    cache: new Map(),
    now: () => T0,
    request,
  });
  assert.equal(request.seen.length, 0);
  assert.equal(body.routes[0].origin, null);
  assert.equal(body.routes[0].reach, 'unknown');
  assert.equal(body.routes[0].status, null);
});

// --- The ONE probe path ----------------

test('originVerdict rides the same cache/single-flight as buildAvailability (one probe in total)', async () => {
  const X = 'https://gw.example.test';
  const cache = new Map();
  let probes = 0;
  const probe = async () => {
    probes += 1;
    return { reach: 'reachable', status: 200, connectMs: 7, probedAt: new Date(T0).toISOString() };
  };
  const body = await availability.buildAvailability({
    memdaClient: memdaStub([{ id: 'row-x', type: 'openai', enabled: 1, has_credential: true, base_url: X + '/v1' }]),
    loginState: {},
    delegatePrefs: [],
    cache,
    now: () => T0,
    probe,
  });
  assert.equal(probes, 1);
  assert.equal(body.routes[0].reach, 'reachable');

  const verdict = await availability.originVerdict(X + '/v1', { probe, cache, now: () => T0 });
  assert.equal(probes, 1, 'the cached verdict is reused -- never a second probe path');
  assert.equal(verdict.reach, 'reachable');
  assert.equal(verdict.status, 200);
  assert.equal(verdict.connectMs, 7);

  const unknown = await availability.originVerdict('not a url', { probe });
  assert.equal(unknown.reach, 'unknown');
  assert.equal(unknown.status, null);
  assert.equal(unknown.connectMs, null);
  assert.equal(probes, 1, 'a non-URL origin is never probed');
});

// --- Cache + refresh limit ---------------------------------------------------------------

test('the cache serves a second call inside ORIGIN_TTL_MS, and ?refresh=1 re-probes at most once per 60 s', async () => {
  const cache = new Map();
  const providers = [{ id: 'r1', type: 'deepseek', enabled: 1, has_credential: true, base_url: null }];
  let clock = T0;
  let probes = 0;
  const probe = async () => {
    probes += 1;
    return { reach: 'reachable', status: 200, connectMs: 5, probedAt: new Date(clock).toISOString() };
  };
  const call = (refresh = false, callerKey = 'hub-1') => availability.buildAvailability({
    memdaClient: memdaStub(providers),
    loginState: {},
    delegatePrefs: [],
    cache,
    probe,
    refresh,
    callerKey,
    now: () => clock,
  });

  await call();
  assert.equal(probes, 1);
  clock += 60_000;
  await call();
  assert.equal(probes, 1, 'a second call inside 10 min is served from the cache');

  await call(true);
  assert.equal(probes, 2, '?refresh=1 re-probes');
  await call(true);
  assert.equal(probes, 2, 'but not twice inside 60 s');

  clock += 60_001;
  await call(true);
  assert.equal(probes, 3, 'past the window the refresh is honoured again');

  clock += availability.ORIGIN_TTL_MS;
  await call();
  assert.equal(probes, 4, 'and the TTL alone expires the entry');
});

// --- The meta-test under load ---------------------------------------------------------------

test('meta: 40 rows over 12 origins (3 dead) keep probes serialized at <= 4, and 20 concurrent calls cost one probe per origin', async () => {
  const originTypes = ['deepseek', 'moonshot', 'openai', 'anthropic', 'google', 'zai', 'bedrock', 'portkey', 'modal', 'fireworks', 'ollama', 'openrouter'];
  const providers = [];
  for (let i = 0; i < 40; i += 1) {
    const type = originTypes[i % originTypes.length];
    providers.push({
      id: `row-${i}`,
      type,
      enabled: 1,
      has_credential: true,
      base_url: `https://origin-${i % 12}.example.test/v1`,
    });
  }
  const dead = new Set(['https://origin-0.example.test', 'https://origin-5.example.test', 'https://origin-11.example.test']);
  let active = 0;
  let maxActive = 0;
  const probedOrigins = new Map();
  const probe = async (origin) => {
    active += 1;
    maxActive = Math.max(maxActive, active);
    probedOrigins.set(origin, (probedOrigins.get(origin) || 0) + 1);
    await new Promise((resolve) => setImmediate(resolve));
    active -= 1;
    if (dead.has(origin)) return { reach: 'unreachable', status: null, connectMs: availability.PROBE_TOTAL_MS, probedAt: new Date(T0).toISOString() };
    return { reach: 'reachable', status: 200, connectMs: 3, probedAt: new Date(T0).toISOString() };
  };
  const cache = new Map();
  const call = () => availability.buildAvailability({
    memdaClient: memdaStub(providers),
    loginState: {},
    delegatePrefs: [],
    cache,
    probe,
    now: () => T0,
  });

  const startedAt = Date.now();
  const bodies = await Promise.all(Array.from({ length: 20 }, call));
  //  Budget: ceil(12 / 4) FULL probes + 500 ms. The fake probes answer immediately, so this is
  // a bound on the module's own scheduling, not a timing measurement.
  const budget = Math.ceil(12 / availability.PROBE_CONCURRENCY) * availability.PROBE_TOTAL_MS + 500;
  assert.ok(Date.now() - startedAt < budget, `the sweep finished inside ${budget} ms`);
  assert.ok(maxActive <= availability.PROBE_CONCURRENCY, `at most ${availability.PROBE_CONCURRENCY} probes at once, saw ${maxActive}`);
  assert.equal(probedOrigins.size, 12, 'every distinct origin was probed');
  for (const [origin, count] of probedOrigins) {
    assert.equal(count, 1, `single-flight: ${origin} was probed exactly once`);
  }
  const body = bodies[0];
  assert.equal(body.routes.length, 40);
  assert.equal(body.routes.filter((row) => row.reach === 'unreachable').length, 10, 'the 3 dead origins cover 10 rows');
  assert.equal(body.routes.filter((row) => row.reach === 'reachable').length, 30);
});

// --- The box's own removal ---------------------------------------------------
//
// "Remove from <box>" deletes rows on the BOX through the box's own Memda. What is pinned here is
// the traffic and the shape: ONE pre-read, exactly ONE DELETE per PRESENT distinct id (an unknown id
// is reported `missing` and never deleted — Memda's DELETE answers 200 for an unknown id, so a
// blind delete could not be told apart from a real removal), ids only on the wire, and a typed
// `memda_unavailable` for any Memda refusal.

test('normalizeRouteIds accepts 1..64 non-empty strings, dedupes in order, and rejects the rest', () => {
  assert.deepEqual(availability.normalizeRouteIds(['a', 'b', 'a']), { ok: true, ids: ['a', 'b'] });
  assert.deepEqual(availability.normalizeRouteIds(['only']), { ok: true, ids: ['only'] });
  assert.deepEqual(availability.normalizeRouteIds(Array.from({ length: 64 }, (_, i) => `r-${i}`)).ok, true);
  for (const bad of [undefined, null, 'route', { 0: 'a' }, 42, ['a', 1], ['a', null], ['a', ''], [' '], ['a', {}]]) {
    const result = availability.normalizeRouteIds(bad);
    assert.equal(result.ok, false, `${JSON.stringify(bad)} is refused`);
    assert.equal(typeof result.message, 'string');
    assert.ok(result.message.length > 0);
  }
  assert.equal(availability.normalizeRouteIds([]).ok, false, 'an empty list is refused');
  assert.equal(availability.normalizeRouteIds(Array.from({ length: 65 }, (_, i) => `r-${i}`)).ok, false, '65 ids is one too many');
  assert.equal(availability.normalizeRouteIds(['x'.repeat(201)]).ok, false, 'a 201-char id is one too long');
  assert.equal(availability.normalizeRouteIds(['x'.repeat(200)]).ok, true, 'a 200-char id is accepted');
});

test('one DELETE per PRESENT distinct id — absent ids are reported missing and never deleted', async () => {
  const providers = [
    { id: 'corporate', type: 'openai', enabled: 1, has_credential: true, api_key_encrypted: 'sk-AAAA-fixture-key-one', base_url: 'https://gw.corp.test/v1' },
    { id: 'ollama-local', type: 'ollama', enabled: 1, has_credential: false, api_key_encrypted: '', base_url: 'http://127.0.0.1:11434' },
  ];
  const client = memdaStub(providers);
  const result = await availability.removeRoutes({
    memdaClient: client,
    // `corporate` twice (deduped to one DELETE) and `ghost` which the box does not have.
    routeIds: ['corporate', 'ghost', 'corporate'],
  });
  assert.deepEqual(result, { removed: ['corporate'], missing: ['ghost'] });
  assert.deepEqual(client.deletes(), ['/api/models/providers/corporate'], 'exactly one DELETE, for the present id only');
  assert.equal(client.calls.filter((call) => call.method === 'GET').length, 1, 'one pre-read, whatever the id count');
  // Ids only: the stub was never handed a row, so nothing key-shaped could travel. Assert the same
  // over the RESULT, which is what a caller echoes into a response body.
  const serialized = JSON.stringify(result);
  assert.equal(serialized.includes('sk-AAAA-fixture-key-one'), false, 'the removal result never carries key bytes');
  assert.equal(serialized.includes('api_key_encrypted'), false);
});

test('an id with URL-significant characters is encoded once, in its own DELETE', async () => {
  const providers = [{ id: 'weird/../id with space', type: 'openai', enabled: 1, has_credential: true, base_url: null }];
  const client = memdaStub(providers);
  const result = await availability.removeRoutes({ memdaClient: client, routeIds: ['weird/../id with space'] });
  assert.deepEqual(result, { removed: ['weird/../id with space'], missing: [] });
  assert.deepEqual(client.deletes(), [`/api/models/providers/${encodeURIComponent('weird/../id with space')}`]);
});

test('a Memda failure on the read or on a delete is a typed memda_unavailable, never a partial success', async () => {
  const providers = [{ id: 'corporate', type: 'openai', enabled: 1, has_credential: true, base_url: null }];
  const readFailure = await availability.removeRoutes({ memdaClient: memdaStub(providers, { readStatus: 500 }), routeIds: ['corporate'] })
    .then(() => null, (error) => error);
  assert.equal(readFailure && readFailure.code, 'memda_unavailable', 'a non-2xx read is memda_unavailable');

  const deleteFailure = await availability.removeRoutes({ memdaClient: memdaStub(providers, { deleteStatus: 502 }), routeIds: ['corporate'] })
    .then(() => null, (error) => error);
  assert.equal(deleteFailure && deleteFailure.code, 'memda_unavailable', 'a non-2xx delete is memda_unavailable');

  // A malformed list reaching the module directly is typed too, so the routes cannot serve a shape
  // the validation refuses.
  const shapeFailure = await availability.removeRoutes({ memdaClient: memdaStub(providers), routeIds: 'corporate' })
    .then(() => null, (error) => error);
  assert.equal(shapeFailure && shapeFailure.code, 'invalid_request');
});

// --- The COPY path's box half and the export read -------------------
//
// The fake key below is deliberately obviously fake and is asserted NEVER to leave the module: the
// only carrier of a copied credential is the in-memory `POST /api/models/providers` request to the
// box's own Memda.

const COPY_KEY = 'sk-fixture-copy-key-do-not-log';
const COPY_ROW = {
  id: 'corporate-gw',
  name: 'Corporate gateway',
  type: 'openai',
  base_url: 'https://corporate.example.test/v1',
  auth_method: 'api_key',
  api_key: COPY_KEY,
  enabled: true,
  max_output_tokens: 8192,
  reasoning_field: 'reasoning_effort',
  reasoning_effort_default: 'medium',
};

/** The box's loopback Memda stub for the WRITE path: records the one POST and its body. */
function importStub({ status = 200, throwOn = null } = {}) {
  const posts = [];
  return {
    posts,
    requestJson: async (pathname, options = {}) => {
      posts.push({ pathname, method: String((options && options.method) || 'GET'), body: (options && options.body) || null });
      if (throwOn) throw throwOn;
      return { status, json: { ok: status >= 200 && status < 300 } };
    },
  };
}

test('normalizeImportRow accepts the row and refuses anything the write would ignore', () => {
  const accepted = availability.normalizeImportRow(COPY_ROW);
  assert.equal(accepted.ok, true);
  assert.deepEqual(accepted.row, COPY_ROW);

  // The allowlist is the point: an unknown key is a 400, never a silent drop.
  const unknown = availability.normalizeImportRow({ ...COPY_ROW, custom_headers: { 'x-secret': 'v' } });
  assert.equal(unknown.ok, false);
  assert.equal(unknown.message, 'row carries a field this route does not accept');
  assert.equal(unknown.message.includes('custom_headers'), false, 'the refusal never echoes caller content');

  for (const bad of [
    null, 'row', [], 42,
    { ...COPY_ROW, id: undefined }, { ...COPY_ROW, id: '' }, { ...COPY_ROW, id: 'x'.repeat(201) },
    { ...COPY_ROW, name: '' }, { ...COPY_ROW, type: '' },
    { ...COPY_ROW, api_key: 1234 }, { ...COPY_ROW, base_url: 'x'.repeat(501) },
    { ...COPY_ROW, enabled: 'yes' }, { ...COPY_ROW, max_output_tokens: 0 },
    { ...COPY_ROW, max_output_tokens: 12.5 }, { ...COPY_ROW, reasoning_effort_default: 'turbo' },
  ]) {
    assert.equal(availability.normalizeImportRow(bad).ok, false, `refused: ${JSON.stringify(bad).slice(0, 80)}`);
  }
  // …and the optional columns may be absent entirely (a row with no key is a local runtime route).
  const minimal = availability.normalizeImportRow({ id: 'ollama-local', name: 'Local', type: 'ollama', enabled: false });
  assert.equal(minimal.ok, true);
  assert.deepEqual(minimal.row, { id: 'ollama-local', name: 'Local', type: 'ollama', enabled: false });
});

test('importRoute writes the row to the box\'s own Memda under the raw upsert\'s field names', async () => {
  const client = importStub();
  const result = await availability.importRoute({ memdaClient: client, row: COPY_ROW });
  assert.deepEqual(result, { routeId: 'corporate-gw' });
  assert.equal(client.posts.length, 1, 'exactly one write');
  assert.equal(client.posts[0].pathname, '/api/models/providers');
  assert.equal(client.posts[0].method, 'POST');
  // The upsert destructures camelCase (brain/models.js) plus the three snake_case config aliases the
  // raw route maps explicitly (http/model-admin.js) — the key travels as apiKeyEncrypted.
  assert.deepEqual(client.posts[0].body, {
    id: 'corporate-gw',
    name: 'Corporate gateway',
    type: 'openai',
    enabled: true,
    baseUrl: 'https://corporate.example.test/v1',
    apiKeyEncrypted: COPY_KEY,
    max_output_tokens: 8192,
    reasoning_field: 'reasoning_effort',
    reasoning_effort_default: 'medium',
  });
  // The KEY exists only inside that one request: the answer the routes relay carries an id.
  assert.equal(JSON.stringify(result).includes(COPY_KEY), false, 'the import answer never carries key bytes');
  assert.equal(JSON.stringify(result).includes('api_key'), false);
});

test('importRoute is typed — a bad row is invalid_request, a Memda refusal is memda_unavailable', async () => {
  const shape = await availability.importRoute({ memdaClient: importStub(), row: { id: 'x' } })
    .then(() => null, (error) => error);
  assert.equal(shape && shape.code, 'invalid_request');
  assert.equal(String(shape && shape.message).includes(COPY_KEY), false, 'a refusal never quotes the row');

  for (const status of [400, 500, 502]) {
    const failure = await availability.importRoute({ memdaClient: importStub({ status }), row: COPY_ROW })
      .then(() => null, (error) => error);
    assert.equal(failure && failure.code, 'memda_unavailable', `status ${status} is memda_unavailable`);
    assert.equal(String(failure && failure.message).includes(COPY_KEY), false);
  }
});

test('exportOwnRoute reads ONE row with its key over the loopback export leaf, and 404 is "no such route"', async () => {
  const calls = [];
  const client = {
    requestJson: async (pathname, options = {}) => {
      calls.push({ pathname, method: String((options && options.method) || 'GET') });
      if (pathname.includes('ghost')) return { status: 404, json: { error: 'Provider not found' } };
      return { status: 200, json: { ok: true, row: { id: 'corporate-gw', api_key: COPY_KEY, type: 'openai' } } };
    },
  };
  const found = await availability.exportOwnRoute({ memdaClient: client, routeId: 'corporate-gw' });
  assert.deepEqual(found, { row: { id: 'corporate-gw', api_key: COPY_KEY, type: 'openai' } });
  assert.equal(calls[0].method, 'GET');
  assert.equal(calls[0].pathname, '/api/memda/internal/provider-export?id=corporate-gw');

  assert.equal(await availability.exportOwnRoute({ memdaClient: client, routeId: 'ghost' }), null, '404 is a typed null, never a throw');
  const failure = await availability.exportOwnRoute({ memdaClient: importStub({ status: 500 }), routeId: 'corporate-gw' })
    .then(() => null, (error) => error);
  assert.equal(failure && failure.code, 'memda_unavailable');
});

test('readOwnProviderRows returns the list rows and types an unusable read', async () => {
  const rows = await availability.readOwnProviderRows({ memdaClient: memdaStub([{ id: 'a' }, { id: 'b' }]) });
  assert.deepEqual(rows, [{ id: 'a' }, { id: 'b' }]);
  const failure = await availability.readOwnProviderRows({ memdaClient: memdaStub([], { readStatus: 503 }) })
    .then(() => null, (error) => error);
  assert.equal(failure && failure.code, 'memda_unavailable');
});

test('normalizeCopyRequest validates the { routeId, expectOrigin } pair and nothing else', () => {
  assert.deepEqual(availability.normalizeCopyRequest({ routeId: ' r-1 ', expectOrigin: ' https://x.test ' }), {
    ok: true, routeId: 'r-1', expectOrigin: 'https://x.test',
  });
  // An EMPTY origin is a real value (a row with no resolvable origin); a MISSING one is not — an
  // absent `expectOrigin` would silently turn the stale-UI guard off.
  assert.deepEqual(availability.normalizeCopyRequest({ routeId: 'r-1', expectOrigin: '' }), { ok: true, routeId: 'r-1', expectOrigin: '' });
  assert.equal(availability.normalizeCopyRequest({ routeId: 'r-1' }).ok, false, 'expectOrigin is required');
  assert.equal(availability.normalizeCopyRequest({ routeId: 'r-1', routeIds: ['r-1'] }).ok, false, 'an extra key is refused');
  for (const bad of [null, 'r-1', [], { routeId: '' }, { routeId: 7 }, { routeId: 'x'.repeat(201) },
    { routeId: 'r', expectOrigin: 42 }, { routeId: 'r', expectOrigin: 'x'.repeat(301) }]) {
    assert.equal(availability.normalizeCopyRequest(bad).ok, false, `refused: ${JSON.stringify(bad)}`);
  }
});

test('rowOrigin is the row\'s own base_url, else its type\'s adapter default', () => {
  assert.equal(availability.rowOrigin({ type: 'openai', base_url: 'https://corporate.example.test/v1/x' }), 'https://corporate.example.test');
  assert.equal(availability.rowOrigin({ type: 'deepseek', base_url: null }), 'https://api.deepseek.com');
  assert.equal(availability.rowOrigin({ type: 'nope', base_url: null }), null);
});

// =============================================================================================
// `probeOrigin` is gated on ONE predicate,
// `egressProxyActive()` (packages/shared/network/egress-proxy.js), and the OWNER HARD REQUIREMENT is that the
// gate is a strict no-op with no active env proxy — the pre-change `agent: false` runs unchanged.
// Both branches are proven here through the existing injected `request` seam, so neither case opens
// a connection; the real-dial half is in tests-integration/loopback-dial.test.js.
// =============================================================================================

const EGRESS_PROXY_KEYS = ['NODE_USE_ENV_PROXY', 'HTTPS_PROXY', 'HTTP_PROXY', 'https_proxy', 'http_proxy', 'NO_PROXY', 'no_proxy'];
const EGRESS_LOOPBACK = '127.0.0.1';

/** Run `fn` with `values` overlaid on the 7 proxy env keys, restoring the exact bytes afterwards. */
async function withEgressEnv(values, fn) {
  const saved = new Map();
  for (const key of EGRESS_PROXY_KEYS) {
    saved.set(key, Object.prototype.hasOwnProperty.call(process.env, key) ? process.env[key] : null);
  }
  try {
    for (const key of EGRESS_PROXY_KEYS) delete process.env[key];
    for (const [key, value] of Object.entries(values)) process.env[key] = value;
    return await fn();
  } finally {
    for (const [key, value] of saved) {
      if (value === null) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

/** The measured shape of an active env proxy: the switch AND a proxy URL, NO_PROXY empty. */
function activeEgressEnv(proxyPort) {
  return {
    NODE_USE_ENV_PROXY: '1',
    HTTPS_PROXY: `http://${EGRESS_LOOPBACK}:${proxyPort}`,
    HTTP_PROXY: `http://${EGRESS_LOOPBACK}:${proxyPort}`,
    NO_PROXY: '',
  };
}

/** A `request` seam that records the options object and fails fast (ENOTFOUND → 'unreachable'). */
function capturingEgressRequest(store) {
  const { EventEmitter } = require('node:events');
  return (options) => {
    store.options = options;
    const req = new EventEmitter();
    req.destroy = () => {};
    setImmediate(() => req.emit('error', Object.assign(new Error('no dns in this test'), { code: 'ENOTFOUND' })));
    return req;
  };
}

test('inactive: probeOrigin passes the pre-change `agent: false`', async () => {
  const store = {};
  await withEgressEnv({}, () => availability.probeOrigin(`http://${EGRESS_LOOPBACK}:1/`, { request: capturingEgressRequest(store) }));
  assert.ok(store.options, 'the injected request seam was used');
  assert.equal(store.options.agent, false, 'no active proxy ⇒ exactly the pre-change option');
});

test('active: probeOrigin dials through an agent that carries the proxy env', async () => {
  const http = require('node:http');
  const https = require('node:https');
  await withEgressEnv(activeEgressEnv(9999), async () => {
    const httpsStore = {};
    await availability.probeOrigin(`https://${EGRESS_LOOPBACK}:1/`, { request: capturingEgressRequest(httpsStore) });
    assert.ok(httpsStore.options.agent instanceof https.Agent, 'an https origin gets an https.Agent');
    assert.equal(httpsStore.options.agent.options.proxyEnv.HTTPS_PROXY, `http://${EGRESS_LOOPBACK}:9999`);

    const httpStore = {};
    await availability.probeOrigin(`http://${EGRESS_LOOPBACK}:1/`, { request: capturingEgressRequest(httpStore) });
    assert.ok(httpStore.options.agent instanceof http.Agent, 'an http origin gets an http.Agent (ERR_INVALID_PROTOCOL otherwise)');
    assert.equal(httpStore.options.agent.options.proxyEnv.HTTPS_PROXY, `http://${EGRESS_LOOPBACK}:9999`);
  });
});
