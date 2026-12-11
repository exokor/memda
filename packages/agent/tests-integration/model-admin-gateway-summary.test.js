'use strict';

// buildGatewaySummary's per-gateway `state`, identity
// (key_masked/duplicate_of, fingerprint held request-scoped) — plus the
// page-level `sync` object that replaces the old per-gateway global
// last_run_at/last_success_at/last_error copies (one gateway's failure no
// longer paints every card red).

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Readable } = require('node:stream');

const brain = require('../brain');
const { drainResolutions } = require('../llm/portkey-resolve');
const { handleModelAdminApi, GATEWAY_STATES } = require('../http/model-admin');
const { portkeyIntegrationRowId, portkeyKeyMasked } = require('../llm/portkey');

function makeJsonReq(method, body) {
  const req = Readable.from([Buffer.from(JSON.stringify(body || {}))]);
  req.method = method;
  req.headers = { 'content-type': 'application/json' };
  return req;
}

function makeRes() {
  let resolveDone;
  const done = new Promise((resolve) => { resolveDone = resolve; });
  return {
    statusCode: 200,
    headers: {},
    body: '',
    done,
    writeHead(status, headers) {
      this.statusCode = status;
      this.headers = headers || {};
    },
    end(chunk) {
      if (chunk) this.body += chunk.toString();
      resolveDone();
    },
  };
}

async function dispatch(pathname, method, body) {
  const req = makeJsonReq(method, body);
  const res = makeRes();
  await handleModelAdminApi(req, res, new URL('http://localhost' + pathname));
  await res.done;
  return {
    status: res.statusCode,
    body: JSON.parse(res.body || '{}'),
  };
}

function withBrainDb(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-model-admin-gateway-summary-'));
  brain.closeDb(true);
  brain.initDb(path.join(dir, 'brain.db'));
  return (async () => {
    try {
      await fn();
    } finally {
      // A create/PATCH kicks a host resolution that outlives the
      // request — let it finish before the DB it writes to goes away.
      await drainResolutions();
      brain.closeDb(true);
      fs.rmSync(dir, { recursive: true, force: true });
    }
  })();
}

function seedGatewayCredential(id, { baseUrl = 'https://api.portkey.ai/v1', apiKey = 'unit-portkey-key', enabled = 1 } = {}) {
  brain.upsertModelProvider({
    id,
    name: `Portkey Gateway (${id})`,
    type: 'portkey_gateway',
    baseUrl,
    apiKeyEncrypted: apiKey,
    customHeaders: JSON.stringify({}),
    enabled,
  });
}

function seedIntegration({ gatewayId, slug, type, models = [], lastSuccessAt = new Date().toISOString() }) {
  const gateway = brain.getModelProviderWithKey(gatewayId);
  const rowId = portkeyIntegrationRowId(gatewayId, slug);
  brain.upsertModelProvider({
    id: rowId,
    name: `${type} via ${gateway.name}`,
    type,
    baseUrl: gateway.base_url,
    apiKeyEncrypted: gateway.api_key_encrypted,
    customHeaders: JSON.stringify({ 'x-portkey-provider': `@${slug}` }),
    enabled: 1,
  });
  brain.setKv(`portkey_integration:${rowId}`, JSON.stringify({
    gateway_id: gatewayId,
    slug,
    created_at: new Date().toISOString(),
    last_success_at: lastSuccessAt,
    last_error: '',
  }));
  for (const modelId of models) {
    brain.upsertModelRegistryEntry({
      id: `${rowId}:${modelId}`,
      providerId: rowId,
      modelId,
      displayName: modelId,
      capabilities: ['chat'],
      enabled: true,
      source: 'portkey',
      gatewayType: 'portkey',
      verificationStatus: 'live',
    });
  }
  return rowId;
}

function writeKeyScope(gatewayId, patch) {
  const prior = JSON.parse(brain.getKv(`portkey_gateway:${gatewayId}:key_scope`) || '{}');
  brain.setKv(`portkey_gateway:${gatewayId}:key_scope`, JSON.stringify({ ...prior, ...patch }));
}

async function getGateways() {
  const res = await dispatch('/api/models/gateways', 'GET');
  assert.equal(res.status, 200);
  return res.body;
}

function findGateway(payload, id) {
  const gw = payload.gateways.find((g) => g.id === id);
  assert.ok(gw, `expected gateway ${id} in payload`);
  return gw;
}

// Shared by the summary and snapshot cases: the eight-fixture state matrix, one gateway per
// classifyGatewayState enum value.
function seedStateMatrixFixtures() {
  // disabled: !enabled wins over everything else, even a 033 flag.
  seedGatewayCredential('gw-disabled', { enabled: 0 });
  writeKeyScope('gw-disabled', { checked_at: new Date().toISOString() });
  brain.setKv('portkey_gateway:gw-disabled:needs_data_plane_url', '1');

  // resolving: a write persisted the row and the host resolver
  // is running — evaluated right after `disabled`, so a checked_at from an
  // earlier pass does not hide it.
  seedGatewayCredential('gw-resolving');
  writeKeyScope('gw-resolving', {
    checked_at: new Date().toISOString(),
    resolution: { status: 'running', reason: 'patch', started_at: new Date().toISOString() },
  });

  // unchecked: enabled, never probed/synced (no key_scope.checked_at).
  seedGatewayCredential('gw-unchecked');

  // needs_data_plane_url: 033 flag set.
  seedGatewayCredential('gw-needs-dp');
  writeKeyScope('gw-needs-dp', { checked_at: new Date().toISOString(), can_list_providers: true, can_list_catalog: false, code: '033' });
  brain.setKv('portkey_gateway:gw-needs-dp:needs_data_plane_url', '1');

  // credential_rejected: 401, non-AB03/033 code, both list flags false.
  seedGatewayCredential('gw-rejected');
  writeKeyScope('gw-rejected', {
    checked_at: new Date().toISOString(),
    can_list_providers: false,
    can_list_catalog: false,
    last_error: { plane: 'control', status: 401, code: '', message: 'unauthorized', at: new Date().toISOString() },
  });

  // unreachable: data-plane transport failure (status null).
  seedGatewayCredential('gw-unreachable');
  writeKeyScope('gw-unreachable', {
    checked_at: new Date().toISOString(),
    can_list_providers: true,
    can_list_catalog: false,
    last_error: { plane: 'data', status: null, code: 'transport', message: 'ECONNREFUSED', at: new Date().toISOString() },
  });

  // scope_limited: can_list_providers false, no recent integration success.
  seedGatewayCredential('gw-scope-limited');
  writeKeyScope('gw-scope-limited', { checked_at: new Date().toISOString(), can_list_providers: false, can_list_catalog: true });

  // no_models: an integration row exists but never had a recent success.
  seedGatewayCredential('gw-no-models');
  writeKeyScope('gw-no-models', { checked_at: new Date().toISOString(), can_list_providers: true, can_list_catalog: true });
  seedIntegration({ gatewayId: 'gw-no-models', slug: 'stale', type: 'anthropic', lastSuccessAt: '2020-01-01T00:00:00.000Z' });

  // connected: an integration with a recent success and models.
  seedGatewayCredential('gw-connected');
  writeKeyScope('gw-connected', { checked_at: new Date().toISOString(), can_list_providers: true, can_list_catalog: true });
  seedIntegration({ gatewayId: 'gw-connected', slug: 'fresh', type: 'anthropic', models: ['m1'] });

  // Determinism: every row above shares one api
  // key, so buildGatewaySummary's duplicate_of pointers are decided by
  // gatewayRowsByCreatedThenId (http/model-gateways.js) — created_at first,
  // id second. `model_providers.created_at` defaults to `datetime('now')`,
  // which has ONE-SECOND resolution and is never written by
  // brain/models.js, so a seed run that straddles a second boundary split
  // these nine rows into two created_at groups and flipped the pointers.
  // Pin them all to one constant: the tie-break is then the total id order
  // the snapshot already encodes.
  brain.getDb().prepare("UPDATE model_providers SET created_at = ? WHERE type = 'portkey_gateway'").run('2026-01-01T00:00:00.000Z');
}

// Redact every ISO-8601 timestamp before comparing
// against the checked-in snapshot — the fixtures above stamp checked_at/
// last_success_at/last_error.at with `new Date().toISOString()` so the
// 24h "connected" window is always satisfied at test time, which makes the
// raw strings differ run-to-run. Redacting them keeps the guard sensitive to
// real shape/value regressions (missing fields, wrong booleans/counts,
// candidate list drift) without being sensitive to wall-clock time.
function redactTimestamps(value) {
  return JSON.stringify(value, null, 2).replace(/\d{4}-\d{2}-\d{2}T[\d:.]+Z/g, '<timestamp>');
}

// One fixture per classifyGatewayState enum value, exhaustively —
// imports the real GATEWAY_STATES constant
// rather than a hand-copied literal, so a new enum value added without a
// fixture here fails the last assertion below instead of silently passing.
test('eight-fixture state matrix through buildGatewaySummary, one per enum value', async () => {
  await withBrainDb(async () => {
    seedStateMatrixFixtures();

    const payload = await getGateways();

    const expected = {
      'gw-disabled': 'disabled',
      'gw-resolving': 'resolving',
      'gw-unchecked': 'unchecked',
      'gw-needs-dp': 'needs_data_plane_url',
      'gw-rejected': 'credential_rejected',
      'gw-unreachable': 'unreachable',
      'gw-scope-limited': 'scope_limited',
      'gw-no-models': 'no_models',
      'gw-connected': 'connected',
    };
    for (const [id, state] of Object.entries(expected)) {
      assert.equal(findGateway(payload, id).state, state, `${id} should be ${state}`);
    }

    // Exhaustiveness: every enum value has a fixture above.
    const covered = new Set(Object.values(expected));
    for (const value of GATEWAY_STATES) {
      assert.ok(covered.has(value), `enum value '${value}' has no fixture in this test`);
    }
    assert.equal(covered.size, GATEWAY_STATES.length, 'fixture set and enum must be the same size');
  });
});

// buildGatewaySummary (and everything it calls) moved out of
// model-admin.js into http/model-gateways.js verbatim — zero behaviour
// change. This snapshot was captured from the PRE-move code over the same
// eight-fixture state matrix and is checked in at
// tests-integration/fixtures/gateway-summary-snapshot.json; a diff here
// means the extraction changed real output, not just where the code lives.
test('buildGatewaySummary output matches the pre-move snapshot (extraction guard)', async () => {
  await withBrainDb(async () => {
    seedStateMatrixFixtures();
    const payload = await getGateways();
    const actual = redactTimestamps(payload.gateways);
    const snapshotPath = path.join(__dirname, 'fixtures', 'gateway-summary-snapshot.json');
    const expected = fs.readFileSync(snapshotPath, 'utf8').replace(/\n$/, '');
    assert.equal(actual, expected);
  });
});

// live-shape fixture — contoso is connected AND is the
// persisted routing policy's primary for 'anthropic'; li is
// needs_data_plane_url, duplicate_of points at j (same key, disabled), and
// is never named by any route. contoso's key scope also carries an AB03
// (key_limited) resolution attempt with a single integration -> 'scoped';
// li's workspace key (can_list_providers true, 14 integrations) -> 'workspace'.
test('live-shape fixture — contoso connected, li needs_data_plane_url with duplicate_of', async () => {
  await withBrainDb(async () => {
    const sameKey = 'shared-li-j-key';

    seedGatewayCredential('portkey-gateway-contoso', { baseUrl: 'https://dp.example/v1', apiKey: 'contoso-only-key' });
    writeKeyScope('portkey-gateway-contoso', {
      checked_at: new Date().toISOString(),
      can_list_providers: false,
      can_list_catalog: true,
      resolution: {
        status: 'key_limited',
        attempts: [{ host: 'https://dp.example/v1', verdict: 'key_limited', status: 403, code: 'AB03' }],
      },
    });
    const contosoIntegrationRowId = seedIntegration({
      gatewayId: 'portkey-gateway-contoso',
      slug: 'anthropic-prod',
      type: 'anthropic',
      models: Array.from({ length: 11 }, (_, i) => `claude-model-${i}`),
      lastSuccessAt: new Date(Date.now() - 60 * 60 * 1000).toISOString(),
    });
    brain.replaceModelRoutingPolicyRoutes('default', 'effective', [{
      provider_id: contosoIntegrationRowId,
      provider_type: 'anthropic',
      role: 'primary',
      enabled: 1,
    }]);

    seedGatewayCredential('portkey-gateway-li', { baseUrl: 'https://li.example/v1', apiKey: sameKey });
    writeKeyScope('portkey-gateway-li', { checked_at: new Date().toISOString(), can_list_providers: true, can_list_catalog: false, code: '033' });
    brain.setKv('portkey_gateway:portkey-gateway-li:needs_data_plane_url', '1');
    for (let i = 0; i < 14; i += 1) {
      seedIntegration({ gatewayId: 'portkey-gateway-li', slug: `int-${i}`, type: 'anthropic', models: [], lastSuccessAt: new Date(Date.now() - 60 * 60 * 1000).toISOString() });
    }

    seedGatewayCredential('portkey-gateway-j', { baseUrl: 'https://j.example/v1', apiKey: sameKey, enabled: 0 });

    const payload = await getGateways();

    const contoso = findGateway(payload, 'portkey-gateway-contoso');
    assert.equal(contoso.state, 'connected');
    assert.equal(contoso.serving.primary, true);
    assert.deepEqual(contoso.serving.types, ['anthropic']);
    assert.equal(contoso.key_kind, 'scoped');

    const li = findGateway(payload, 'portkey-gateway-li');
    assert.equal(li.state, 'needs_data_plane_url');
    assert.equal(li.duplicate_of, 'portkey-gateway-j');
    assert.equal(li.serving.types.length, 0);
    assert.equal(li.key_kind, 'workspace');
  });
});

// A gateway that was never probed at all (no key_scope.checked_at,
// no resolution) and has one integration row -> key_kind 'unknown'.
test('never-probed single-integration gateway -> key_kind unknown', async () => {
  await withBrainDb(async () => {
    seedGatewayCredential('portkey-gateway-fresh', { baseUrl: 'https://fresh.example/v1', apiKey: 'fresh-key' });
    seedIntegration({ gatewayId: 'portkey-gateway-fresh', slug: 'anthropic-only', type: 'anthropic', models: [] });

    const payload = await getGateways();
    const gw = findGateway(payload, 'portkey-gateway-fresh');
    assert.equal(gw.key_kind, 'unknown');
  });
});

// The skipped_disabled_at
// stamp must not make a never-probed gateway look "checked". Sweep a
// disabled, never-probed gateway, then flip it enabled WITHOUT going
// through a sync (directly via upsertModelProvider, so no discovery/catalog
// call ever runs) and read the summary — it must still classify as
// 'unchecked' with last_checked_at === null.
test('a swept-while-disabled never-probed gateway is still unchecked after being re-enabled (no sync ran)', async () => {
  const { syncPortkeyGateways } = require('../llm/portkey-sync');
  await withBrainDb(async () => {
    seedGatewayCredential('gw-never-probed', { enabled: 0 });

    await syncPortkeyGateways({
      brainApi: brain,
      now: '2026-09-09T23:05:00.000Z',
      fetchFn: async () => { assert.fail('a disabled gateway must never be discovered by the sweep'); },
    });

    // Flip enabled directly — no PATCH route, so no sync is triggered.
    const row = brain.getModelProviderWithKey('gw-never-probed');
    brain.upsertModelProvider({
      id: row.id,
      name: row.name,
      type: row.type,
      baseUrl: row.base_url,
      apiKeyEncrypted: row.api_key_encrypted,
      customHeaders: row.custom_headers,
      enabled: 1,
    });

    const payload = await getGateways();
    const gw = findGateway(payload, 'gw-never-probed');
    assert.equal(gw.state, 'unchecked');
    assert.equal(gw.last_checked_at, null);
  });
});

// With 3+ gateways sharing one key
// fingerprint, duplicate_of must converge on ONE canonical primary — the
// row with the earliest created_at (ties: id ascending) — with every
// duplicate pointing at it, and the primary itself pointing at the
// next-oldest of the remaining rows.
test('three gateways sharing a key converge duplicate_of on one canonical primary', async () => {
  await withBrainDb(async () => {
    const sharedKey = 'three-way-shared-key';
    // buildGatewaySummary iterates brainApi.listModelProviders(), which is
    // ordered by NAME (alphabetical) — deliberately pick ids whose
    // alphabetical/name order is the OPPOSITE of the created_at order set
    // below, so a naive "first seen in iteration order" implementation
    // disagrees with the "earliest created_at" rule and this test would
    // catch it.
    seedGatewayCredential('gw-dup-alpha', { apiKey: sharedKey });  // newest, but iterated FIRST (name order)
    seedGatewayCredential('gw-dup-bravo', { apiKey: sharedKey });  // middle
    seedGatewayCredential('gw-dup-charlie', { apiKey: sharedKey }); // oldest, but iterated LAST (name order)

    brain.getDb().prepare('UPDATE model_providers SET created_at = ? WHERE id = ?').run('2026-01-03T00:00:00.000Z', 'gw-dup-alpha');
    brain.getDb().prepare('UPDATE model_providers SET created_at = ? WHERE id = ?').run('2026-01-02T00:00:00.000Z', 'gw-dup-bravo');
    brain.getDb().prepare('UPDATE model_providers SET created_at = ? WHERE id = ?').run('2026-01-01T00:00:00.000Z', 'gw-dup-charlie');

    const payload = await getGateways();
    const newest = findGateway(payload, 'gw-dup-alpha');
    const middle = findGateway(payload, 'gw-dup-bravo');
    const oldest = findGateway(payload, 'gw-dup-charlie');

    // Every non-canonical row points at the oldest (the canonical primary),
    // even though the oldest is iterated LAST in name order.
    assert.equal(middle.duplicate_of, 'gw-dup-charlie');
    assert.equal(newest.duplicate_of, 'gw-dup-charlie');
    // The primary itself points at the next-oldest of the remaining rows.
    assert.equal(oldest.duplicate_of, 'gw-dup-bravo');
  });
});

// The host-key dedupe now lives entirely in
// candidateHostsFor (packages/agent/llm/portkey-resolve.js), covered by
// portkey-resolve.test.js; the payload-field version of this test
// was deleted along with the read-only candidate-host field itself.

// per-gateway object has no last_run_at/last_success_at keys; its
// last_error is the per-gateway object (or null); payload.sync carries the
// three globals.
test('per-gateway object drops the global fields; payload.sync carries them', async () => {
  await withBrainDb(async () => {
    seedGatewayCredential('gw-a');
    writeKeyScope('gw-a', {
      checked_at: new Date().toISOString(),
      can_list_providers: true,
      can_list_catalog: false,
      last_error: { plane: 'data', status: 500, code: '', message: 'boom', at: new Date().toISOString() },
    });
    seedGatewayCredential('gw-b');
    writeKeyScope('gw-b', { checked_at: new Date().toISOString(), can_list_providers: true, can_list_catalog: true });

    brain.setKv('model_gateway_sync:portkey:last_run_at', '2026-09-17T10:00:00.000Z');
    brain.setKv('model_gateway_sync:portkey:last_success_at', '2026-09-17T09:00:00.000Z');
    brain.setKv('model_gateway_sync:portkey:last_error', 'gw-a: boom');

    const payload = await getGateways();

    // The field list is exact — no
    // next_sync_hint or any other extra field. Assert the full key set,
    // not just the two removed globals, so a stray addition fails here too.
    const expectedKeys = [
      'id', 'name', 'label', 'base_url', 'host', 'control_plane_url', 'enabled',
      'state', 'last_checked_at', 'last_error',
      'key_masked', 'duplicate_of', 'key_scope', 'needs_data_plane_url',
      'gateway_model_count', 'connected', 'resolution',
      'providers', 'integrations', 'serving', 'key_kind',
    ].sort();

    const gwA = findGateway(payload, 'gw-a');
    assert.deepEqual(Object.keys(gwA).sort(), expectedKeys);
    assert.equal('last_run_at' in gwA, false);
    assert.equal('last_success_at' in gwA, false);
    assert.deepEqual(gwA.last_error, { plane: 'data', status: 500, code: '', message: 'boom', at: gwA.last_error.at });

    const gwB = findGateway(payload, 'gw-b');
    assert.equal('last_run_at' in gwB, false);
    assert.equal('last_success_at' in gwB, false);
    assert.equal(gwB.last_error, null);

    assert.deepEqual(payload.sync, {
      last_run_at: '2026-09-17T10:00:00.000Z',
      last_success_at: '2026-09-17T09:00:00.000Z',
      last_error: 'gw-a: boom',
    });
  });
});

// After a sync where A's data plane fails and B's succeeds, A's
// last_error is set and B's is null — proving the two gateways no longer
// share one global last_error.
test('after a mixed sync, A carries its own last_error and B is null', async () => {
  const { syncPortkeyGateways } = require('../llm/portkey-sync');
  await withBrainDb(async () => {
    seedGatewayCredential('gw-a', { baseUrl: 'https://a.example/v1', apiKey: 'a-key' });
    seedGatewayCredential('gw-b', { baseUrl: 'https://b.example/v1', apiKey: 'b-key' });

    const fetchFn = async (url) => {
      const u = String(url);
      if (u.includes('a.example')) {
        return { ok: false, status: 500, json: async () => ({ error: { message: 'boom' } }) };
      }
      if (u.includes('portkey.ai') || u.includes('b.example')) {
        return { ok: true, status: 200, json: async () => ({ data: [] }) };
      }
      return { ok: true, status: 200, json: async () => ({ data: [] }) };
    };

    await syncPortkeyGateways({ brainApi: brain, fetchFn, now: new Date().toISOString() });

    const payload = await getGateways();
    const gwA = findGateway(payload, 'gw-a');
    const gwB = findGateway(payload, 'gw-b');
    assert.ok(gwA.last_error, 'gw-a should carry its own last_error');
    assert.equal(gwB.last_error, null, 'gw-b should not inherit gw-a\'s error');
  });
});

// key_masked is '••••' + last4; the whole payload never leaks a raw
// key longer than 4 chars as a substring.
test('key_masked shape and no raw key/fingerprint leakage', async () => {
  await withBrainDb(async () => {
    const apiKey = 'test-key-leakcanary-0001';
    seedGatewayCredential('gw-secret', { apiKey });
    writeKeyScope('gw-secret', { checked_at: new Date().toISOString(), can_list_providers: true, can_list_catalog: true });

    const payload = await getGateways();
    const gw = findGateway(payload, 'gw-secret');
    assert.equal(gw.key_masked, '••••' + apiKey.slice(-4));
    // The fingerprint is request-scoped — it never ships in the payload.
    assert.equal('key_fingerprint' in gw, false);
    // serving/key_kind are projections of the routing policy and key
    // scope facts, never of the key itself.
    assert.deepEqual(gw.serving, { primary: false, types: [], fallback_for: [] });
    assert.equal(gw.key_kind, 'workspace');

    const serialized = JSON.stringify(payload);
    // No substring of the raw key longer than 4 chars may appear anywhere.
    for (let i = 0; i + 5 <= apiKey.length; i += 1) {
      const chunk = apiKey.slice(i, i + 5);
      assert.equal(serialized.includes(chunk), false, `payload leaked raw key chunk '${chunk}'`);
    }
  });
});

// The raw POST /api/models/providers handler (bypasses the
// gateway-identity dedupe/PATCH path) logs one attributable line with the
// id and enabled flag — never the key or headers.
test('raw POST /api/models/providers logs id + enabled, never the key/headers', async () => {
  await withBrainDb(async () => {
    const apiKey = 'unit-super-secret-raw-provider-key';
    const originalLog = console.log;
    const captured = [];
    console.log = (...args) => { captured.push(args.join(' ')); };
    let res;
    try {
      res = await dispatch('/api/models/providers', 'POST', {
        id: 'raw-provider-1',
        name: 'Raw Provider',
        type: 'openai',
        baseUrl: 'https://api.example/v1',
        apiKeyEncrypted: apiKey,
        customHeaders: JSON.stringify({ 'x-portkey-metadata': '{"team":"infra"}' }),
        enabled: 1,
      });
    } finally {
      console.log = originalLog;
    }
    assert.equal(res.status, 200);
    const line = captured.find((entry) => entry.includes('[model-admin] raw provider upsert'));
    assert.ok(line, `expected a raw-provider-upsert log line; got: ${JSON.stringify(captured)}`);
    assert.equal(line, '[model-admin] raw provider upsert id=raw-provider-1 enabled=1');
    for (const entry of captured) {
      assert.equal(entry.includes(apiKey), false, 'log output must never contain the raw key');
    }
  });
});

// `portkeyHostKey` used to throw on a base_url that is
// not a valid https URL, and the (now-deleted) read-only candidate-host loop
// was the one unguarded call site in buildGatewaySummary — a single
// legacy/hand-edited row with a non-https base_url took the WHOLE gateways
// payload down (every card gone, not just its own). A later change deleted that loop
// entirely; this test still guards that a legacy non-https row classifies
// normally and does not 500 the whole payload.
test('a connected gateway with a non-https base_url does not 500 the payload', async () => {
  await withBrainDb(async () => {
    seedGatewayCredential('gw-legacy', { baseUrl: 'http://legacy-plain-host/v1', apiKey: 'unit-key-legacy' });
    seedIntegration({ gatewayId: 'gw-legacy', slug: 'openai', type: 'openai', models: ['gpt-test'] });
    writeKeyScope('gw-legacy', { checked_at: new Date().toISOString(), can_list_providers: true, can_list_catalog: true });

    seedGatewayCredential('gw-033', { baseUrl: 'https://api.portkey.ai/v1', apiKey: 'unit-key-033' });
    brain.setKv('portkey_gateway:gw-033:needs_data_plane_url', '1');

    const payload = await getGateways();
    const legacy = findGateway(payload, 'gw-legacy');
    assert.equal(legacy.state, 'connected');
    // The malformed host does not take the whole payload down with it —
    // every other row (here, gw-033) is still present and classified.
    assert.ok(findGateway(payload, 'gw-033'));
  });
});
