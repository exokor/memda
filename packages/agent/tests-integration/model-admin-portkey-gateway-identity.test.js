'use strict';

// The Portkey gateway registry's identity
// primitive, PATCH edit-in-place, and on-demand probe route.
//
// Today a Portkey gateway row's id is derived from the operator-typed label
// alone — nothing dedupes on credential, so re-adding the same key under a
// different label fabricates a second row for the same workspace. This
// suite proves: (1) a POST with no explicit gatewayId dedupes on
// (host, key fingerprint) before deriving an id from the label — never a
// second row for the same credential, and a genuinely different
// credential under the same derived id gets a disambiguated id;
// (2) PATCH edits a row in place without ever requiring a full re-POST;
// (3) POST /probe checks a gateway on demand and writes the same
// key_scope shape sync writes, plus a last_error, without creating
// integration rows or listing models into the registry; (4) no key
// value or fingerprint ever appears in a log line or an error body;
// (5) 20 concurrent POSTs of the same credential leave exactly one row
// (meta-test).

const test = require('node:test');
const { before, after } = test;
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Readable } = require('node:stream');

const { blockExternalNetwork } = require('../tests/helpers/block-external-network');
const brain = require('../brain');
const { drainResolutions, resolutionInFlight } = require('../llm/portkey-resolve');
const { handleModelAdminApi } = require('../http/model-admin');
const { buildGatewaySummary } = require('../http/model-gateways');
const { portkeyKeyFingerprint, portkeyIntegrationRowId } = require('../llm/portkey');

// Same shape as tests-integration/model-admin-portkey.test.js's
// seedIntegration — a prior full sync's leftover integration row + model,
// which the probe route must READ (never create) to resolve
// classifyGatewayState's 'connected' branch.
function seedIntegration({ gatewayId, slug, type, lastSuccessAt, models = [] }) {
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

// No test in this file may leave the process: every create/PATCH kicks a
// background host resolution whose default probe is the real global fetch.
// A test that needs a probe answer installs its own globalThis.fetch (and
// restores THIS guard); anything else fails loudly with the host named.
let guard;
before(() => { guard = blockExternalNetwork(); });
after(() => { guard.restore(); });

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
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-model-admin-gateway-identity-'));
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

// A create/PATCH/Check returns before its host resolution has
// run. Await the in-flight run for this gateway before asserting on what it
// wrote — there is no timer, so a settled run starts no new one.
async function settle(gatewayId) {
  for (let i = 0; i < 50; i += 1) {
    const inflight = resolutionInFlight(gatewayId);
    if (!inflight) return;
    await inflight;
  }
  assert.fail(`resolution for ${gatewayId} never settled`);
}

// The state the Gateways page would show for this row right now — the same
// buildGatewaySummary the page reads, never a second classification.
function _gatewayState(gatewayId) {
  const entry = buildGatewaySummary(brain).find((gw) => gw.id === gatewayId);
  assert.ok(entry, `expected gateway ${gatewayId} in the summary`);
  return entry.state;
}

function keyScopeOf(gatewayId) {
  return JSON.parse(brain.getKv(`portkey_gateway:${gatewayId}:key_scope`) || '{}');
}

function jsonFetchResponse(status, body) {
  return {
    ok: status >= 200 && status < 300,
    status,
    async json() { return body; },
  };
}

test('POST twice with the same credential (different label/host casing) dedupes to one row', async () => {
  await withBrainDb(async () => {
    const first = await dispatch('/api/models/gateways/portkey', 'POST', {
      label: 'x',
      apiKey: 'unit-shared-key',
      baseUrl: 'https://h/v1',
    });
    assert.equal(first.status, 200);
    assert.equal(first.body.ok, true);

    const second = await dispatch('/api/models/gateways/portkey', 'POST', {
      label: 'y',
      apiKey: 'unit-shared-key',
      baseUrl: 'https://H/v1/',
    });
    assert.equal(second.status, 200);
    assert.equal(second.body.ok, true);
    assert.equal(second.body.deduped, true);

    const rows = brain.listModelProviders().filter((p) => p.type === 'portkey_gateway');
    assert.equal(rows.length, 1, 'exactly one row for the shared credential');
    const row = brain.getModelProviderWithKey(rows[0].id);
    assert.equal(row.name, 'Portkey Gateway (y)');
    assert.equal(row.enabled, 1);
    assert.equal(second.body.gatewayId, row.id);
  });
});

test('POST with the same derived id but a DIFFERENT credential creates a disambiguated row', async () => {
  await withBrainDb(async () => {
    const first = await dispatch('/api/models/gateways/portkey', 'POST', {
      label: 'x',
      apiKey: 'unit-key-one',
      baseUrl: 'https://h1/v1',
    });
    assert.equal(first.status, 200);
    const firstId = first.body.provider.id;
    assert.equal(firstId, 'portkey-gateway-x');

    const second = await dispatch('/api/models/gateways/portkey', 'POST', {
      label: 'x',
      apiKey: 'unit-key-two-different',
      baseUrl: 'https://h2/v1',
    });
    assert.equal(second.status, 200);
    assert.notEqual(second.body.ok && second.body.provider ? second.body.provider.id : null, firstId);
    assert.match(second.body.provider.id, /^portkey-gateway-x-[0-9a-f]{6}$/);

    const rows = brain.listModelProviders().filter((p) => p.type === 'portkey_gateway');
    assert.equal(rows.length, 2);

    const firstRow = brain.getModelProviderWithKey(firstId);
    assert.equal(firstRow.api_key_encrypted, 'unit-key-one', 'first row\'s key is unchanged');
  });
});

// The disambiguation branch used to write the
// `<derived>-<fp6>` id with `existing = null`, i.e. blind — if that id was
// already taken (the same third credential POSTed twice from a different
// host, so the (host, fingerprint) dedupe above does not match it), the row
// was OVERWRITTEN: its x-portkey-metadata dropped and its host silently
// changed. The disambiguated id is now read before it is written.
test('a POST landing on an existing disambiguated id updates that row instead of overwriting it', async () => {
  await withBrainDb(async () => {
    const first = await dispatch('/api/models/gateways/portkey', 'POST', {
      label: 'x', apiKey: 'unit-key-one', baseUrl: 'https://h1/v1',
    });
    assert.equal(first.body.provider.id, 'portkey-gateway-x');

    const second = await dispatch('/api/models/gateways/portkey', 'POST', {
      label: 'x', apiKey: 'unit-key-two', baseUrl: 'https://h2/v1', metadata: '{"team":"core"}',
    });
    const disambiguatedId = second.body.provider.id;
    assert.match(disambiguatedId, /^portkey-gateway-x-[0-9a-f]{6}$/);

    // Same credential, DIFFERENT host: no (host, fingerprint) match, so this
    // falls through to the derived-id branch and lands on the id above.
    const third = await dispatch('/api/models/gateways/portkey', 'POST', {
      label: 'x', apiKey: 'unit-key-two', baseUrl: 'https://h3/v1',
    });
    assert.equal(third.status, 200);
    assert.equal(third.body.provider.id, disambiguatedId);

    const rows = brain.listModelProviders().filter((p) => p.type === 'portkey_gateway');
    assert.equal(rows.length, 2, 'no third row');
    const row = brain.getModelProviderWithKey(disambiguatedId);
    assert.equal(JSON.parse(row.custom_headers || '{}')['x-portkey-metadata'], '{"team":"core"}', 'metadata must survive');
    assert.equal(row.base_url, 'https://h3/v1');
  });
});

test('a disambiguated id already held by a DIFFERENT credential extends the suffix to 12 hex', async () => {
  await withBrainDb(async () => {
    const first = await dispatch('/api/models/gateways/portkey', 'POST', {
      label: 'x', apiKey: 'unit-key-one', baseUrl: 'https://h1/v1',
    });
    assert.equal(first.body.provider.id, 'portkey-gateway-x');

    // A fingerprint collision on the 6-hex suffix, forced: a squatter row
    // sitting on the id the next credential would derive, holding a
    // different key.
    const newKey = 'unit-key-two';
    const fingerprint = portkeyKeyFingerprint(newKey);
    const squatterId = `portkey-gateway-x-${fingerprint.slice(0, 6)}`;
    brain.upsertModelProvider({
      id: squatterId,
      name: 'Portkey Gateway (squatter)',
      type: 'portkey_gateway',
      baseUrl: 'https://squatter/v1',
      apiKeyEncrypted: 'unit-key-squatter',
      customHeaders: JSON.stringify({}),
      enabled: 1,
    });

    const second = await dispatch('/api/models/gateways/portkey', 'POST', {
      label: 'x', apiKey: newKey, baseUrl: 'https://h2/v1',
    });
    assert.equal(second.status, 200);
    assert.equal(second.body.provider.id, `portkey-gateway-x-${fingerprint.slice(0, 12)}`);

    const squatter = brain.getModelProviderWithKey(squatterId);
    assert.equal(squatter.api_key_encrypted, 'unit-key-squatter', 'the squatter row is untouched');
    assert.equal(squatter.base_url, 'https://squatter/v1');
  });
});

test('PATCH edits a gateway row in place', async () => {
  await withBrainDb(async () => {
    const created = await dispatch('/api/models/gateways/portkey', 'POST', {
      label: 'x',
      apiKey: 'unit-patch-key',
      baseUrl: 'https://patch-host/v1',
    });
    const gatewayId = created.body.provider.id;
    // The create's own background resolution must finish before the test
    // plants its 033 flag: a late run (key_rejected) legitimately clears it.
    await settle(gatewayId);

    // {label} changes only `name`.
    const labelPatch = await dispatch(`/api/models/gateways/portkey/${gatewayId}`, 'PATCH', { label: 'renamed' });
    assert.equal(labelPatch.status, 200);
    assert.equal(labelPatch.body.ok, true);
    assert.deepEqual(labelPatch.body.changed, ['label']);
    let row = brain.getModelProviderWithKey(gatewayId);
    assert.equal(row.name, 'Portkey Gateway (renamed)');
    assert.equal(row.base_url, 'https://patch-host/v1');

    // {apiKey:''} keeps the key.
    const keepKeyPatch = await dispatch(`/api/models/gateways/portkey/${gatewayId}`, 'PATCH', { apiKey: '' });
    assert.equal(keepKeyPatch.status, 200);
    row = brain.getModelProviderWithKey(gatewayId);
    assert.equal(row.api_key_encrypted, 'unit-patch-key');

    // {baseUrl} clears key_scope, starts ONE resolution scoped to THIS
    // gateway, and returns without awaiting it.
    //
    // The handler no longer clears needs_data_plane_url on
    // INPUT — typing a URL is not evidence that the URL is right. Proven
    // deterministically by holding the probe's fetch open: while the
    // resolution is blocked, the flag must still read '1'.
    //
    // This check still holds: spy on
    // brain.setKv and assert the handler issued its OWN explicit key_scope
    // clear, independent of whatever the resolution writes afterward.
    brain.setKv(`portkey_gateway:${gatewayId}:needs_data_plane_url`, '1');
    brain.setKv(`portkey_gateway:${gatewayId}:key_scope`, JSON.stringify({ can_list_providers: true, can_list_catalog: false, code: '033', checked_at: '2026-01-01T00:00:00.000Z' }));

    // A second, untouched gateway proves the resolution is SCOPED to
    // gatewayId, not a sweep that happens to also touch this one.
    const otherGateway = await dispatch('/api/models/gateways/portkey', 'POST', {
      label: 'other',
      apiKey: 'unit-other-key',
      baseUrl: 'https://other-host.example/v1',
    });
    const otherGatewayId = otherGateway.body.provider.id;
    await settle(otherGatewayId);
    brain.setKv(`portkey_gateway:${otherGatewayId}:key_scope`, JSON.stringify({ can_list_providers: true, can_list_catalog: true, code: '', checked_at: '2026-01-01T00:00:00.000Z' }));
    const otherKeyScopeBefore = brain.getKv(`portkey_gateway:${otherGatewayId}:key_scope`);

    const urls = [];
    const setKvCalls = [];
    const realFetch = globalThis.fetch;
    const realSetKv = brain.setKv;
    let releaseProbe;
    const probeGate = new Promise((resolve) => { releaseProbe = resolve; });
    globalThis.fetch = async (url) => {
      urls.push(String(url));
      await probeGate;
      if (String(url).includes('/providers')) return jsonFetchResponse(200, { data: [], total: 0 });
      // A non-033 data-plane failure: `key_rejected`, so the resolution ends
      // without a win and never persists a host.
      if (String(url).includes('/models')) return jsonFetchResponse(500, {});
      return jsonFetchResponse(404, {});
    };
    brain.setKv = (key, value) => {
      setKvCalls.push({ key, value });
      return realSetKv(key, value);
    };
    let baseUrlPatch;
    try {
      baseUrlPatch = await dispatch(`/api/models/gateways/portkey/${gatewayId}`, 'PATCH', { baseUrl: 'https://new-data-plane.example/v1' });
      assert.equal(baseUrlPatch.status, 200);
      assert.equal(baseUrlPatch.body.resolution_started, true);
      assert.equal(baseUrlPatch.body.state, 'resolving');
      assert.ok(baseUrlPatch.body.changed.includes('baseUrl'));
      // Still flagged while the resolution is in flight.
      assert.equal(brain.getKv(`portkey_gateway:${gatewayId}:needs_data_plane_url`), '1', 'PATCH must not clear the 033 flag on input');
      releaseProbe();
      await settle(gatewayId);
    } finally {
      releaseProbe();
      globalThis.fetch = realFetch;
      brain.setKv = realSetKv;
    }

    // Exactly one probed host — the row's own, user-set URL — and nothing
    // belonging to another gateway.
    assert.equal(urls.length, 1, `one probe for one resolution pass; got ${JSON.stringify(urls)}`);
    assert.ok(urls.every((u) => u.includes('new-data-plane.example')), 'every request belongs to the patched gateway');

    // The handler's OWN deliberate key_scope clear happened, independent of
    // what the resolution wrote afterward.
    assert.ok(
      setKvCalls.some((c) => c.key === `portkey_gateway:${gatewayId}:key_scope` && c.value === ''),
      'PATCH handler explicitly cleared key_scope before resolving'
    );

    row = brain.getModelProviderWithKey(gatewayId);
    assert.equal(row.base_url, 'https://new-data-plane.example/v1');
    assert.equal(keyScopeOf(gatewayId).resolution.status, 'key_rejected');

    // The second gateway's key_scope is byte-for-byte untouched — proves scope.
    assert.equal(brain.getKv(`portkey_gateway:${otherGatewayId}:key_scope`), otherKeyScopeBefore);

    // {enabled:false} leaves integration + registry rows and resolves nothing.
    const fetchCallsBefore = urls.length;
    const disablePatch = await dispatch(`/api/models/gateways/portkey/${gatewayId}`, 'PATCH', { enabled: false });
    assert.equal(disablePatch.status, 200);
    assert.equal(disablePatch.body.resolution_started, false);
    assert.equal(disablePatch.body.state, 'disabled');
    assert.deepEqual(disablePatch.body.changed, ['enabled']);
    assert.equal(urls.length, fetchCallsBefore, 'no resolution ran for a disable');
    row = brain.getModelProviderWithKey(gatewayId);
    assert.equal(row.enabled, 0);

    // unknown id -> 404.
    const unknown = await dispatch('/api/models/gateways/portkey/portkey-gateway-does-not-exist', 'PATCH', { label: 'x' });
    assert.equal(unknown.status, 404);
    assert.deepEqual(unknown.body, { error: 'gateway not found' });
  });
});

// A PATCH that flips enabled 0 -> 1 is a
// distinct trigger from a credential change (the "enabled:true (from 0) ⇒
// the same scoped sync once"). The trigger is now a RESOLUTION —
// which, once it wins, runs that same scoped sync itself.
test('PATCH {enabled:true} from a disabled row starts one resolution, whose win runs one scoped sync', async () => {
  await withBrainDb(async () => {
    const created = await dispatch('/api/models/gateways/portkey', 'POST', {
      label: 'reenable',
      apiKey: 'unit-reenable-key',
      baseUrl: 'https://reenable-host.example/v1',
    });
    const gatewayId = created.body.provider.id;
    await settle(gatewayId);

    const disable = await dispatch(`/api/models/gateways/portkey/${gatewayId}`, 'PATCH', { enabled: false });
    assert.equal(disable.status, 200);
    assert.equal(disable.body.resolution_started, false);
    assert.equal(brain.getModelProviderWithKey(gatewayId).enabled, 0);

    const urls = [];
    const realFetch = globalThis.fetch;
    globalThis.fetch = async (url) => {
      urls.push(String(url));
      if (String(url).includes('/providers')) return jsonFetchResponse(200, { data: [], total: 0 });
      if (String(url).includes('/models')) return jsonFetchResponse(200, { data: [], total: 0 });
      return jsonFetchResponse(404, {});
    };
    let enablePatch;
    try {
      enablePatch = await dispatch(`/api/models/gateways/portkey/${gatewayId}`, 'PATCH', { enabled: true });
      assert.equal(enablePatch.status, 200);
      assert.equal(enablePatch.body.resolution_started, true);
      assert.equal(enablePatch.body.state, 'resolving');
      assert.deepEqual(enablePatch.body.changed, ['enabled']);
      await settle(gatewayId);
    } finally {
      globalThis.fetch = realFetch;
    }

    // The row's own (user-set) host wins on the first probe, so the run is:
    // one probe, then exactly one scoped sync pass (control + data plane).
    assert.equal(keyScopeOf(gatewayId).resolution.status, 'win');
    assert.equal(keyScopeOf(gatewayId).resolution.reason, 'enable');
    assert.equal(urls.length, 3, `one probe + one scoped sync pass; got ${JSON.stringify(urls)}`);
    assert.equal(urls.filter((u) => u.includes('/providers')).length, 1, 'exactly one control-plane call = one scoped sync');
    assert.ok(urls.every((u) => u.includes('reenable-host.example') || u.includes('api.portkey.ai')), 'every request belongs to the patched gateway');
    assert.equal(brain.getModelProviderWithKey(gatewayId).enabled, 1);

    // A second {enabled:true} PATCH (already enabled) resolves nothing —
    // enabled did not just become true and no credential changed.
    const noopFetchCalls = [];
    globalThis.fetch = async (url) => { noopFetchCalls.push(String(url)); return jsonFetchResponse(200, { data: [], total: 0 }); };
    let noopPatch;
    try {
      noopPatch = await dispatch(`/api/models/gateways/portkey/${gatewayId}`, 'PATCH', { enabled: true });
      await settle(gatewayId);
    } finally {
      globalThis.fetch = realFetch;
    }
    assert.equal(noopPatch.body.resolution_started, false);
    assert.equal(noopFetchCalls.length, 0, 'no resolution for an already-enabled gateway');
  });
});

// PATCH must never silently drop an existing
// gateway's x-portkey-metadata when the caller's body doesn't mention it.
test('PATCH {label} preserves the gateway row\'s x-portkey-metadata', async () => {
  await withBrainDb(async () => {
    const created = await dispatch('/api/models/gateways/portkey', 'POST', {
      label: 'meta-check',
      apiKey: 'unit-meta-key',
      baseUrl: 'https://meta-check.example/v1',
      metadata: { team: 'infra' },
    });
    const gatewayId = created.body.provider.id;
    const rowBefore = brain.getModelProviderWithKey(gatewayId);
    const headersBefore = JSON.parse(rowBefore.custom_headers || '{}');
    assert.ok(headersBefore['x-portkey-metadata'], 'fixture: metadata was actually stored on create');

    const labelPatch = await dispatch(`/api/models/gateways/portkey/${gatewayId}`, 'PATCH', { label: 'meta-check-renamed' });
    assert.equal(labelPatch.status, 200);
    assert.deepEqual(labelPatch.body.changed, ['label']);

    const rowAfter = brain.getModelProviderWithKey(gatewayId);
    assert.equal(rowAfter.name, 'Portkey Gateway (meta-check-renamed)');
    const headersAfter = JSON.parse(rowAfter.custom_headers || '{}');
    assert.equal(headersAfter['x-portkey-metadata'], headersBefore['x-portkey-metadata'], 'x-portkey-metadata must survive a PATCH that never mentions it');

    // An EMPTY PATCH body must also preserve it.
    const emptyPatch = await dispatch(`/api/models/gateways/portkey/${gatewayId}`, 'PATCH', {});
    assert.equal(emptyPatch.status, 200);
    const rowAfterEmpty = brain.getModelProviderWithKey(gatewayId);
    const headersAfterEmpty = JSON.parse(rowAfterEmpty.custom_headers || '{}');
    assert.equal(headersAfterEmpty['x-portkey-metadata'], headersBefore['x-portkey-metadata'], 'x-portkey-metadata must survive an empty PATCH');
  });
});

// "Check" is no longer a two-plane
// probe of the one host we already know about — it starts the host resolver
// and returns at once. What it must still do is write the same key_scope
// shape (can_list_catalog + last_error + the 033 flag) and create NO
// integration rows and NO registry rows of its own.
test('Check starts a resolution that writes key_scope + last_error and creates no integration rows', async () => {
  await withBrainDb(async () => {
    const realFetch = globalThis.fetch;
    globalThis.fetch = async (url) => {
      const u = String(url);
      if (u.includes('/providers')) return jsonFetchResponse(200, { data: [], total: 0 });
      if (u.includes('/models')) return jsonFetchResponse(403, { error: { code: '033', message: 'wrong data plane' } });
      return jsonFetchResponse(404, {});
    };
    try {
      const created = await dispatch('/api/models/gateways/portkey', 'POST', {
        label: 'probe-needs-dp',
        apiKey: 'unit-probe-key',
        baseUrl: 'https://probe-data-plane.example/v1',
      });
      const gatewayId = created.body.provider.id;
      await settle(gatewayId);
      const rowsBefore = brain.listModelProviders().length;

      const probe = await dispatch(`/api/models/gateways/portkey/${gatewayId}/probe`, 'POST', {});
      assert.equal(probe.status, 200);
      assert.deepEqual(probe.body, { ok: true, gatewayId, state: 'resolving', resolution_started: true });
      await settle(gatewayId);

      // Every allow-listed host answered 033 -> the flag stands and the
      // recorded outcome names the data plane.
      const keyScope = keyScopeOf(gatewayId);
      assert.equal(keyScope.resolution.status, 'needs_data_plane_url');
      assert.equal(keyScope.resolution.reason, 'check');
      assert.equal(keyScope.last_error.plane, 'data');
      assert.equal(keyScope.last_error.code, '033');
      assert.equal(keyScope.can_list_catalog, false);
      assert.equal(brain.getKv(`portkey_gateway:${gatewayId}:needs_data_plane_url`), '1');
      assert.equal(_gatewayState(gatewayId), 'needs_data_plane_url');

      const rowsAfter = brain.listModelProviders().length;
      assert.equal(rowsAfter, rowsBefore, 'no integration rows created by a Check');
    } finally {
      globalThis.fetch = realFetch;
    }
  });
});

// A gateway whose credential works AND
// already has a live, recently-synced integration row reports 'connected'
// once its resolution settles — read from the row a prior sync left behind.
test('Check against a fully working gateway with a recent live integration ends connected', async () => {
  await withBrainDb(async () => {
    const realFetch = globalThis.fetch;
    globalThis.fetch = async (url) => {
      const u = String(url);
      if (u.includes('/providers')) return jsonFetchResponse(200, { data: [], total: 0 });
      if (u.includes('/models')) return jsonFetchResponse(200, { data: [], total: 0 });
      return jsonFetchResponse(404, {});
    };
    try {
      const created = await dispatch('/api/models/gateways/portkey', 'POST', {
        label: 'probe-connected',
        apiKey: 'unit-probe-connected-key',
        baseUrl: 'https://probe-connected.example/v1',
      });
      const gatewayId = created.body.provider.id;
      await settle(gatewayId);
      seedIntegration({
        gatewayId,
        slug: 'openai-prod',
        type: 'openai',
        lastSuccessAt: new Date(Date.now() - 60 * 60 * 1000).toISOString(), // 1h ago
        models: ['gpt-5.6-sol'],
      });
      const rowsBefore = brain.listModelProviders().length;

      const probe = await dispatch(`/api/models/gateways/portkey/${gatewayId}/probe`, 'POST', {});
      assert.equal(probe.body.state, 'resolving');
      await settle(gatewayId);

      assert.equal(keyScopeOf(gatewayId).resolution.status, 'win');
      assert.equal(keyScopeOf(gatewayId).can_list_catalog, true);
      assert.equal(_gatewayState(gatewayId), 'connected');
      // The winning host was the row's own, so nothing moved.
      assert.equal(brain.getModelProviderWithKey(gatewayId).base_url, 'https://probe-connected.example/v1');
      // The scoped sync that follows a win discovered no providers here, so
      // the 'connected' read came from the PRE-EXISTING row seeded above.
      assert.equal(brain.listModelProviders().length, rowsBefore);
    } finally {
      globalThis.fetch = realFetch;
    }
  });
});

test('Check against an unreachable data plane ends unreachable', async () => {
  await withBrainDb(async () => {
    const realFetch = globalThis.fetch;
    globalThis.fetch = async (url) => {
      const u = String(url);
      if (u.includes('/providers')) return jsonFetchResponse(200, { data: [], total: 0 });
      if (u.includes('/models')) throw new Error('connect ECONNREFUSED');
      return jsonFetchResponse(404, {});
    };
    try {
      const created = await dispatch('/api/models/gateways/portkey', 'POST', {
        label: 'probe-unreachable',
        apiKey: 'unit-probe-key-2',
        baseUrl: 'https://unreachable-data-plane.example/v1',
      });
      const gatewayId = created.body.provider.id;
      await settle(gatewayId);

      await dispatch(`/api/models/gateways/portkey/${gatewayId}/probe`, 'POST', {});
      await settle(gatewayId);

      const keyScope = keyScopeOf(gatewayId);
      assert.equal(keyScope.resolution.status, 'unreachable');
      assert.ok(keyScope.resolution.attempts.every((attempt) => attempt.verdict === 'unreachable'));
      assert.equal(keyScope.last_error.status, null);
      assert.equal(keyScope.last_error.code, 'transport');
      assert.equal(_gatewayState(gatewayId), 'unreachable');
    } finally {
      globalThis.fetch = realFetch;
    }
  });
});

test('no key value or fingerprint leaks into stdout/stderr or an error body', async () => {
  await withBrainDb(async () => {
    const apiKey = 'unit-super-secret-leak-check-key';
    const fingerprint = portkeyKeyFingerprint(apiKey);

    const originalLog = console.log;
    const originalWarn = console.warn;
    const originalError = console.error;
    const captured = [];
    console.log = (...args) => { captured.push(args.join(' ')); };
    console.warn = (...args) => { captured.push(args.join(' ')); };
    console.error = (...args) => { captured.push(args.join(' ')); };

    let created;
    let badPatch;
    let probe;
    try {
      created = await dispatch('/api/models/gateways/portkey', 'POST', {
        label: 'leak-check',
        apiKey,
        baseUrl: 'https://leak-check.example/v1',
      });
      const gatewayId = created.body.provider.id;

      // A PATCH with an invalid baseUrl (400) still must not leak the key
      // stored on the row into the error body.
      badPatch = await dispatch(`/api/models/gateways/portkey/${gatewayId}`, 'PATCH', { baseUrl: 'http://not-https' });

      const realFetch = globalThis.fetch;
      globalThis.fetch = async () => { throw new Error('boom for leak check'); };
      try {
        probe = await dispatch(`/api/models/gateways/portkey/${gatewayId}/probe`, 'POST', {});
      } finally {
        globalThis.fetch = realFetch;
      }
    } finally {
      console.log = originalLog;
      console.warn = originalWarn;
      console.error = originalError;
    }

    assert.equal(created.status, 200);
    assert.equal(badPatch.status, 400);
    assert.equal(probe.status, 200);

    const haystacks = [
      JSON.stringify(created.body),
      JSON.stringify(badPatch.body),
      JSON.stringify(probe.body),
      ...captured,
    ].join('\n');
    assert.ok(!haystacks.includes(apiKey), 'raw key must never appear');
    assert.ok(!haystacks.includes(fingerprint), 'fingerprint must never appear');
  });
});

test('meta: 20 concurrent POSTs of the same credential leave exactly one row', async () => {
  await withBrainDb(async () => {
    const requests = [];
    for (let i = 0; i < 20; i += 1) {
      requests.push(dispatch('/api/models/gateways/portkey', 'POST', {
        label: `concurrent-${i}`,
        apiKey: 'unit-concurrent-shared-key',
        baseUrl: 'https://concurrent-host/v1',
      }));
    }
    const results = await Promise.all(requests);
    for (const r of results) assert.equal(r.status, 200);

    const dedupedCount = results.filter((r) => r.body.deduped === true).length;
    assert.equal(dedupedCount, 19);

    const rows = brain.listModelProviders().filter((p) => p.type === 'portkey_gateway');
    assert.equal(rows.length, 1);
  });
});

// Runs last (node:test runs a file's tests in order): a record of what would
// have left the process. The product's default control-plane probe
// (api.portkey.ai) is blocked by the guard and is the only host beyond the
// fixtures' own; a new unexpected host fails here.
test('network guard: only fixture hosts and the default control plane were attempted', () => {
  const allowed = new Set(['api.portkey.ai', 'h', 'h1', 'h2', 'h3', 'squatter', 'patch-host', 'other-host.example',
    'reenable-host.example', 'meta-check.example', 'probe-data-plane.example', 'probe-connected.example',
    'unreachable-data-plane.example', 'leak-check.example', 'concurrent-host']);
  const hosts = [...new Set(guard.attempts.map((a) => a.host))];
  const unexpected = hosts.filter((h) => !allowed.has(h));
  assert.deepEqual(unexpected, [], `unexpected hosts attempted: ${unexpected.join(', ')}`);
});
