'use strict';

// The CTM→Memda route-health endpoint and the coding-catalog
// circuit annotation. Every test here uses an in-memory fake brain (Map-backed
// getKv/setKv) — never a real brain DB — plus a brainApi stub with
// listModelProviders() and minimal fake req/res objects.
const assert = require('node:assert/strict');
const test = require('node:test');

const {
  DEFAULT_MODEL_CIRCUIT_MAX_EVENTS,
  getProviderModelCircuit,
} = require('../llm/provider-health-state');
const {
  handleModelRouteHealthRoute,
  annotateCatalogRouteCircuits,
} = require('../http/model-route-health');

const ROUTE_HEALTH_PATH = '/api/models/route-health';
const CIRCUIT_KV_KEY = 'provider_model_circuit_breakers';
const STATUS_KV_KEY = 'provider_health_status';
const MODEL = 'anthropic.claude-opus-5-5';

function fakeBrain() {
  const kv = new Map();
  return {
    kv,
    getKv(key) {
      return kv.get(key) || '';
    },
    setKv(key, value) {
      kv.set(key, value);
    },
    snapshot() {
      return JSON.stringify([...kv.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
    },
  };
}

function brainApiStub(providers = [{ id: 'r-bedrock', type: 'bedrock' }]) {
  return { listModelProviders: () => providers };
}

function fakeReq(body) {
  const handlers = {};
  const req = {
    on(event, cb) { handlers[event] = cb; return req; },
    destroy() {},
  };
  setImmediate(() => {
    if (body !== undefined) {
      const payload = typeof body === 'string' ? body : JSON.stringify(body);
      handlers.data?.(Buffer.from(payload));
    }
    handlers.end?.();
  });
  return req;
}

function fakeRes() {
  return {
    statusCode: 0,
    payload: '',
    writeHead(status) { this.statusCode = status; },
    end(payload) { this.payload = payload; },
  };
}

async function postRouteHealth(body, { brain = fakeBrain(), brainApi = brainApiStub(), path = ROUTE_HEALTH_PATH, method = 'POST' } = {}) {
  const res = fakeRes();
  const handled = await handleModelRouteHealthRoute({
    req: fakeReq(body), res, p: path, m: method, brainApi, deps: { brain },
  });
  return { handled, res, status: res.statusCode, json: res.payload ? JSON.parse(res.payload) : null, brain };
}

function healthBody(overrides = {}) {
  return { route_id: 'r-bedrock', model: MODEL, ok: false, outcome: 'model_not_invocable', http_status: 400, ...overrides };
}

test('a non-invocable verdict opens the pair circuit with error_type model_unavailable', async () => {
  const brain = fakeBrain();
  const { status, json } = await postRouteHealth(healthBody(), { brain });
  assert.equal(status, 200);
  assert.equal(json.recorded, true);
  assert.equal(json.circuit && json.circuit.state, 'open');

  const circuit = getProviderModelCircuit('r-bedrock', MODEL, { brain });
  assert.ok(circuit, 'circuit must be open after a non-retryable failure');
  assert.equal(circuit.error_type, 'model_unavailable');
  assert.ok(circuit.next_probe_in_ms > 0 && circuit.next_probe_in_ms <= 300000, `next_probe_in_ms=${circuit.next_probe_in_ms}`);
  // Per-pair key: `${route_id}:${model}` lower-cased — NOT the bare provider type.
  assert.ok(brain.kv.has(CIRCUIT_KV_KEY));
  assert.ok(JSON.parse(brain.kv.get(CIRCUIT_KV_KEY))['r-bedrock:' + MODEL]);
});

// A 403 route verdict is no longer labelled `auth_error`. It is
// reported with the classifier's 403 type `auth_forbidden`, which stays in
// IMMEDIATE_CIRCUIT_ERROR_TYPES — so the intent of this test (one
// model_access_denied opens the pair circuit) is preserved, not weakened.
test('model_access_denied opens the circuit with error_type auth_forbidden', async () => {
  const brain = fakeBrain();
  const { status } = await postRouteHealth(healthBody({ outcome: 'model_access_denied', http_status: 403 }), { brain });
  assert.equal(status, 200);
  const circuit = getProviderModelCircuit('r-bedrock', MODEL, { brain });
  assert.ok(circuit, 'circuit must be open after a 403 model_access_denied verdict');
  assert.equal(circuit.error_type, 'auth_forbidden');
});

// A route that does not serve the model id is the same class of
// non-retryable, pair-scoped verdict as model_not_invocable -- recorded as model_unavailable.
test('model_not_found opens the pair circuit with error_type model_unavailable', async () => {
  const brain = fakeBrain();
  const { status, json } = await postRouteHealth(healthBody({ outcome: 'model_not_found', http_status: 404 }), { brain });
  assert.equal(status, 200);
  assert.equal(json.recorded, true);
  assert.equal(json.circuit && json.circuit.state, 'open');

  const circuit = getProviderModelCircuit('r-bedrock', MODEL, { brain });
  assert.ok(circuit, 'circuit must be open after a model_not_found verdict');
  assert.equal(circuit.error_type, 'model_unavailable');
  assert.equal(circuit.error, 'model_not_found');
  // ...and one ok:true still closes it, exactly like the other pair-class verdicts.
  const recovered = await postRouteHealth({ route_id: 'r-bedrock', model: MODEL, ok: true }, { brain });
  assert.equal(recovered.status, 200);
  assert.equal(getProviderModelCircuit('r-bedrock', MODEL, { brain }), null);
});

test('one ok:true closes an open pair (recoverySuccesses: 1)', async () => {
  const brain = fakeBrain();
  await postRouteHealth(healthBody(), { brain });
  assert.ok(getProviderModelCircuit('r-bedrock', MODEL, { brain }), 'open before the recovery report');

  const { status, json } = await postRouteHealth({ route_id: 'r-bedrock', model: MODEL, ok: true }, { brain });
  assert.equal(status, 200);
  assert.equal(json.circuit, null);
  assert.equal(getProviderModelCircuit('r-bedrock', MODEL, { brain }), null);
});

test('every rejected report is a 400/404 and writes nothing', async () => {
  const cases = [
    ['unknown route_id', healthBody({ route_id: 'r-missing' }), 404],
    ['null outcome on ok:false', healthBody({ outcome: null }), 400],
    ['retryable rate_limit_exceeded', healthBody({ outcome: 'rate_limit_exceeded' }), 400],
    ['retryable server_error', healthBody({ outcome: 'server_error' }), 400],
    ['bogus outcome', healthBody({ outcome: 'bogus' }), 400],
    ['ok:true with an outcome', { route_id: 'r-bedrock', model: MODEL, ok: true, outcome: 'model_not_invocable' }, 400],
    ['121-char route_id', healthBody({ route_id: 'r'.repeat(121) }), 400],
    ['missing model', { route_id: 'r-bedrock', ok: false, outcome: 'model_not_invocable' }, 400],
    ['201-char model', healthBody({ model: 'm'.repeat(201) }), 400],
    ['non-boolean ok', healthBody({ ok: 'false' }), 400],
    ['out-of-range http_status', healthBody({ http_status: 99 }), 400],
    ['non-integer http_status', healthBody({ http_status: 400.5 }), 400],
    ['invalid JSON body', '{not json', 400],
  ];
  for (const [label, body, expected] of cases) {
    const brain = fakeBrain();
    const before = brain.snapshot();
    const { status, json } = await postRouteHealth(body, { brain });
    assert.equal(status, expected, `${label}: status`);
    assert.ok(json && json.error, `${label}: error body`);
    assert.equal(brain.snapshot(), before, `${label}: KV must be untouched`);
  }
});

test('http_status is optional and a null http_status is accepted', async () => {
  const brain = fakeBrain();
  const noStatus = await postRouteHealth({ route_id: 'r-bedrock', model: MODEL, ok: false, outcome: 'invalid_prompt' }, { brain });
  assert.equal(noStatus.status, 200);
  const nullStatus = await postRouteHealth({ route_id: 'r-bedrock', model: MODEL, ok: false, outcome: 'invalid_prompt', http_status: null }, { brain });
  assert.equal(nullStatus.status, 200);
});

test('a missing brainApi answers 500 and writes nothing', async () => {
  const brain = fakeBrain();
  const before = brain.snapshot();
  const { status, json } = await postRouteHealth(healthBody(), { brain, brainApi: null });
  assert.equal(status, 500);
  assert.equal(json.error, 'Memda brain not available');
  assert.equal(brain.snapshot(), before);
});

test('the handler returns null for any other path or method', async () => {
  const other = [
    { path: ROUTE_HEALTH_PATH, method: 'GET' },
    { path: '/api/models/other', method: 'POST' },
    { path: '/api/models/coding-catalog', method: 'GET' },
  ];
  for (const { path, method } of other) {
    const { handled, res } = await postRouteHealth(healthBody(), { path, method });
    assert.equal(handled, null, `${method} ${path}`);
    assert.equal(res.statusCode, 0, `${method} ${path}: nothing written`);
  }
});

test('only an OPEN pair carries circuit fields; the input is never mutated', () => {
  const calls = [];
  const lookup = (providers, modelId) => {
    calls.push([providers, modelId]);
    if (providers[0] === 'r-bedrock' && modelId === MODEL) {
      return { state: 'open', next_probe_in_ms: 600000, error_type: 'auth_error' };
    }
    if (providers[0] === 'r-no-probe') return { state: 'open', next_probe_in_ms: undefined, error_type: '' };
    return null;
  };
  const body = {
    source: 'catalog',
    models: [
      {
        catalog_id: 'opus-5.5',
        routes: [
          { provider_id: 'r-bedrock', model_id: MODEL, display_name: 'Bedrock' },
          { provider_id: 'r-vertex', model_id: MODEL, display_name: 'Vertex' },
          { provider_id: 'r-no-probe', model_id: MODEL, display_name: 'Odd' },
        ],
      },
      { catalog_id: 'gpt-5.5', routes: [{ provider_id: 'r-openai', model_id: 'gpt-5.5' }] },
    ],
  };
  const snapshot = JSON.parse(JSON.stringify(body));
  const out = annotateCatalogRouteCircuits(body, { lookup });

  assert.notEqual(out, body, 'a new body object');
  assert.deepEqual(body, snapshot, 'the pinned snapshot must not be mutated');

  assert.deepEqual(out.models[0].routes[0], {
    provider_id: 'r-bedrock', model_id: MODEL, display_name: 'Bedrock',
    circuit: 'open', circuit_retry_after_ms: 600000, circuit_error_type: 'auth_error',
  });
  // The sibling route on the same model_id but another provider_id is its own
  // pair, and a CLOSED pair carries no circuit fields at all (absent = closed).
  assert.deepEqual(out.models[0].routes[1], { provider_id: 'r-vertex', model_id: MODEL, display_name: 'Vertex' });
  assert.equal('circuit' in out.models[0].routes[1], false);
  // An open pair with no usable retry number reports 0, not null.
  assert.deepEqual(out.models[0].routes[2], {
    provider_id: 'r-no-probe', model_id: MODEL, display_name: 'Odd',
    circuit: 'open', circuit_retry_after_ms: 0, circuit_error_type: null,
  });
  assert.deepEqual(out.models[1].routes[0], { provider_id: 'r-openai', model_id: 'gpt-5.5' });

  assert.equal(calls.length, 4, 'one lookup per route');
  assert.deepEqual(calls[0], [['r-bedrock'], MODEL]);
  assert.deepEqual(calls[3], [['r-openai'], 'gpt-5.5']);
});

test('an all-closed page is byte-identical to its input (no page-budget cost)', () => {
  const body = {
    source: 'catalog',
    generated_at: '2026-10-28T00:00:00.000Z',
    models: [
      { catalog_id: 'a', route_count: 2, routes: [{ provider_id: 'r-1', model_id: 'm-1' }, { provider_id: 'r-2', model_id: 'm-2' }] },
      { catalog_id: 'b', route_count: 1, routes: [{ provider_id: 'r-3', model_id: 'm-3' }] },
    ],
  };
  const out = annotateCatalogRouteCircuits(body, { lookup: () => null });
  assert.equal(JSON.stringify(out), JSON.stringify(body));
});

test('a body without models and an item without routes pass through unchanged', () => {
  const lookup = () => null;
  const noModels = { source: 'catalog', counts: { models: 0 } };
  const outNoModels = annotateCatalogRouteCircuits(noModels, { lookup });
  assert.notEqual(outNoModels, noModels);
  assert.deepEqual(outNoModels, noModels);

  const body = { models: [{ catalog_id: 'a' }, null, 'x'] };
  const out = annotateCatalogRouteCircuits(body, { lookup });
  assert.deepEqual(out, { models: [{ catalog_id: 'a' }, null, 'x'] });
  assert.notEqual(out.models[0], body.models[0]);
});

test('annotateCatalogRouteCircuits builds its lookup factory exactly once per call', () => {
  const brainEvents = require('../lib/brain-events');
  const providerHealthState = require('../llm/provider-health-state');
  const originalGetBrainCapabilities = brainEvents.getBrainCapabilities;
  const originalBuildLookup = providerHealthState.buildProviderModelCircuitLookup;
  const brain = fakeBrain();
  let factoryCalls = 0;
  try {
    brainEvents.getBrainCapabilities = () => brain;
    providerHealthState.buildProviderModelCircuitLookup = (...args) => {
      factoryCalls += 1;
      return originalBuildLookup(...args);
    };
    const body = {
      models: [{
        catalog_id: 'opus-5.5',
        routes: [{ provider_id: 'r-bedrock', model_id: MODEL }, { provider_id: 'r-vertex', model_id: MODEL }],
      }],
    };
    const out = annotateCatalogRouteCircuits(body);
    // ONE parse/prune of the circuit KV map for the whole page, not one per route.
    assert.equal(factoryCalls, 1);
    assert.equal('circuit' in out.models[0].routes[0], false, 'nothing is open in an empty brain');
    assert.equal('circuit' in out.models[0].routes[1], false);
  } finally {
    brainEvents.getBrainCapabilities = originalGetBrainCapabilities;
    providerHealthState.buildProviderModelCircuitLookup = originalBuildLookup;
  }
});

test('a throwing lookup build leaves the page body unchanged', () => {
  const brainEvents = require('../lib/brain-events');
  const originalGetBrainCapabilities = brainEvents.getBrainCapabilities;
  try {
    brainEvents.getBrainCapabilities = () => { throw new Error('brain not ready'); };
    const body = { models: [{ catalog_id: 'a', routes: [{ provider_id: 'r-bedrock', model_id: MODEL }] }] };
    const out = annotateCatalogRouteCircuits(body);
    assert.notEqual(out, body);
    assert.deepEqual(out, body);
  } finally {
    brainEvents.getBrainCapabilities = originalGetBrainCapabilities;
  }
});

test('a burst of failures bounds the stored events and touches only the two circuit keys', async () => {
  const brain = fakeBrain();
  const burst = Array.from({ length: 50 }, () => postRouteHealth(healthBody(), { brain }));
  const results = await Promise.all(burst);
  for (const r of results) assert.equal(r.status, 200);
  assert.ok(getProviderModelCircuit('r-bedrock', MODEL, { brain }), 'open after the burst');

  const recovery = await postRouteHealth({ route_id: 'r-bedrock', model: MODEL, ok: true }, { brain });
  assert.equal(recovery.status, 200);
  assert.equal(getProviderModelCircuit('r-bedrock', MODEL, { brain }), null, 'closed after one recovery report');

  const stored = JSON.parse(brain.kv.get(CIRCUIT_KV_KEY));
  const entry = stored['r-bedrock:' + MODEL];
  assert.ok(entry, 'the pair entry is stored under its own route_id key');
  assert.ok(entry.events.length <= DEFAULT_MODEL_CIRCUIT_MAX_EVENTS, `events=${entry.events.length}`);
  assert.equal(entry.state, 'closed');
  assert.deepEqual([...brain.kv.keys()].sort(), [CIRCUIT_KV_KEY, STATUS_KV_KEY].sort());
});
