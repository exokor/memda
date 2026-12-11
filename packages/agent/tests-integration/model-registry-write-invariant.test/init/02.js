'use strict';
const S = require('../state');
const seedLive = require('../parts/01-seed-live');
const test = require('node:test');
const assert = require('node:assert/strict');



// Re-measure the worker projection (largest page of a page_size=200 walk) once EVERY row also
// carries an identity_id (the 3-tuple branch, model-registry-worker-
// projection.js) -- the worst case for this payload's size, since a bare
// identity-less row costs the least. Reuses the identity-scale
// generator (a large identity / row / provider population) so the identity_id
// values are the same length distribution the identity feed itself measures
// against, then re-runs the rule: the ENCODED IPC ENVELOPE, not the raw
// body, is what must clear the cap.
test('GET /api/models/registry?projection=worker: with every row carrying identity_id (worst case), the largest page envelope still clears the page budget', async () => {
  const db = seedLive.openFixtureDb();
  try {
    const { generateLiveScaleIdentityFixtureRows } = require('../../fixtures/identity-live-scale');
    const { rows } = generateLiveScaleIdentityFixtureRows();
    const insertIdentity = db.prepare(`
      INSERT INTO model_identity (identity_id, maker, family, version, tier, display_name, external_ids_json, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, '[]', ?, ?)
      ON CONFLICT(identity_id) DO NOTHING
    `);
    const insertMapRow = db.prepare(`
      INSERT INTO model_identity_map
        (registry_id, identity_id, kind, variant, revision, region, packaging, grammar, confidence, status, source_kind, source_ref, retrieved_at, updated_at)
      VALUES (?, ?, ?, '', '', '', '', 'fixture', ?, 'grammar', 'grammar', '', ?, ?)
    `);
    const now = new Date().toISOString();
    const seededProviders = new Set();
    const seededIdentities = new Set();
    const insertAll = db.transaction((fixtureRows) => {
      for (const row of fixtureRows) {
        if (!seededProviders.has(row.provider_id)) {
          seedLive.insertProvider(db, { id: row.provider_id, type: row.provider_type });
          seededProviders.add(row.provider_id);
        }
        seedLive.insertModel(db, { id: row.registry_id, providerId: row.provider_id, modelId: row.model_id });
        if (!seededIdentities.has(row.identity_id)) {
          insertIdentity.run(row.identity_id, row.maker, row.family, row.version, row.tier, row.identity_id, now, now);
          seededIdentities.add(row.identity_id);
        }
        insertMapRow.run(row.registry_id, row.identity_id, row.kind, row.confidence, now, now);
      }
    });
    insertAll(rows);

    const { runModelAdminRequest } = require('../../../http/model-admin-isolated');
    const { encodeIpcResult } = require('../../../lib/ipc-result-codec');
    const walked = await seedLive.walkWorkerProjection(async (path) => {
      const response = await runModelAdminRequest({ method: 'GET', path, headers: {}, body: '' });
      assert.equal(response.statusCode, 200);
      return response;
    }, 200);
    const returnedCount = Object.values(walked.byProvider).reduce((sum, entries) => sum + entries.length, 0);
    assert.equal(returnedCount, rows.length);
    assert.ok(Object.values(walked.byProvider).every((entries) => entries.every((entry) => Array.isArray(entry) && entry[2])), 'every entry is an identity 3-tuple');

    const env = encodeIpcResult(walked.responses.reduce((a, b) => (JSON.stringify(b.body).length > JSON.stringify(a.body).length ? b : a)), { maxBytes: 1024 * 1024 });
    // eslint-disable-next-line no-console -- intentional: report the measured envelope bytes
    console.log(`[size-pin+identity] projection=worker IPC envelope for ${rows.length} identity-carrying rows: ${env.metrics.resultBytes} bytes (overLimit=${env.overLimit})`);
    assert.equal(env.overLimit, false, `IPC envelope must stay <= 1 MiB, measured ${env.metrics.resultBytes} bytes`);
    assert.ok(env.metrics.resultBytes <= 524288, `projection=worker page envelope was ${env.metrics.resultBytes} bytes, expected <= 524288`);
  } finally {
    seedLive.closeFixtureDb();
  }
});

test('GET /api/models/registry at the worker-scale fixture: the bare form is 400 page_size_required and one 500-row page fits the page budget', async () => {
  const db = seedLive.openFixtureDb();
  try {
    const { handleModelAdminApi } = require('../../../http/model-admin');
    seedLive.seedLiveWorkerScaleFixture(db);

    const bare = await seedLive.dispatchModelAdmin(handleModelAdminApi, '/api/models/registry', 'GET');
    assert.equal(bare.status, 400);
    assert.equal(bare.body.code, 'page_size_required');
    const bareWorker = await seedLive.dispatchModelAdmin(handleModelAdminApi, '/api/models/registry?projection=worker', 'GET');
    assert.equal(bareWorker.status, 400);
    assert.equal(bareWorker.body.code, 'page_size_required');
    const plain = await seedLive.dispatchModelAdmin(handleModelAdminApi, '/api/models/registry?page_size=5', 'GET');
    const worker = await seedLive.dispatchModelAdmin(handleModelAdminApi, '/api/models/registry?projection=worker&page_size=5', 'GET');
    assert.equal((await seedLive.dispatchModelAdmin(handleModelAdminApi, `/api/models/registry?projection=worker&page_size=5&page_token=${plain.body.next_page_token}`, 'GET')).body.code, 'invalid_page_token');
    assert.equal((await seedLive.dispatchModelAdmin(handleModelAdminApi, `/api/models/registry?page_size=5&page_token=${worker.body.next_page_token}`, 'GET')).body.code, 'invalid_page_token');
    const page = await seedLive.dispatchModelAdmin(handleModelAdminApi, '/api/models/registry?page_size=500', 'GET');
    assert.equal(page.status, 200);
    assert.ok(Buffer.byteLength(JSON.stringify(page.body)) <= 524288);
  } finally {
    seedLive.closeFixtureDb();
  }
});

// ---------------------------------------------------------------------------
// ctm-context-client.js's expandWorkerRegistry -- the one
// place that turns the grouped `by_provider` projection back into the flat
// row shape mcp-server.js / the worker-route resolver have always consumed.
// ---------------------------------------------------------------------------

test('expandWorkerRegistry: a bare model_id string expands to a row with display_name === model_id', () => {
  const { expandWorkerRegistry } = require('../../../memory/ctm-context-client');
  const rows = expandWorkerRegistry({ projection: 'worker', by_provider: { 'prov-a': ['model-1'] } });
  assert.deepStrictEqual(rows, [
    { id: 'prov-a:model-1', provider_id: 'prov-a', model_id: 'model-1', display_name: 'model-1', identity_id: '', enabled: true },
  ]);
});

test('expandWorkerRegistry: a [model_id, display_name] tuple expands with the given display_name, and id === `${provider_id}:${model_id}`', () => {
  const { expandWorkerRegistry } = require('../../../memory/ctm-context-client');
  const rows = expandWorkerRegistry({ projection: 'worker', by_provider: { 'prov-b': [['model-2', 'Model Two']] } });
  assert.deepStrictEqual(rows, [
    { id: 'prov-b:model-2', provider_id: 'prov-b', model_id: 'model-2', display_name: 'Model Two', identity_id: '', enabled: true },
  ]);
});

test('expandWorkerRegistry: multiple providers and mixed bare/tuple entries all expand, in insertion order', () => {
  const { expandWorkerRegistry } = require('../../../memory/ctm-context-client');
  const rows = expandWorkerRegistry({
    projection: 'worker',
    by_provider: {
      'prov-a': ['model-1', ['model-2', 'Model Two']],
      'prov-b': [['model-3', 'Model Three']],
    },
  });
  assert.deepStrictEqual(rows.map((r) => r.id), ['prov-a:model-1', 'prov-a:model-2', 'prov-b:model-3']);
  assert.equal(rows[1].display_name, 'Model Two');
  assert.equal(rows[2].provider_id, 'prov-b');
});

test('expandWorkerRegistry: a merged multi-page by_provider expands to the pre-paging row shape', () => {
  const { expandWorkerRegistry } = require('../../../memory/ctm-context-client');
  // Pre-change behavior pin: one provider split across two pages concatenates, in order.
  const rows = expandWorkerRegistry({ by_provider: { 'prov-a': ['m1', ['m2', 'Two'], ['m3', null, 'id-3']], 'prov-b': ['m4'] } });
  assert.deepStrictEqual(rows, [
    { id: 'prov-a:m1', provider_id: 'prov-a', model_id: 'm1', display_name: 'm1', identity_id: '', enabled: true },
    { id: 'prov-a:m2', provider_id: 'prov-a', model_id: 'm2', display_name: 'Two', identity_id: '', enabled: true },
    { id: 'prov-a:m3', provider_id: 'prov-a', model_id: 'm3', display_name: 'm3', identity_id: 'id-3', enabled: true },
    { id: 'prov-b:m4', provider_id: 'prov-b', model_id: 'm4', display_name: 'm4', identity_id: '', enabled: true },
  ]);
});

test('fetchWorkerRegistry: follows next_page_token, merges by_provider across pages, and throws instead of returning a partial list', async () => {
  const http = require('node:http');
  const { fetchWorkerRegistry } = require('../../../memory/ctm-context-client');
  let plan;
  const seen = [];
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://x');
    seen.push(url.searchParams.get('page_token') || '');
    const reply = plan(url.searchParams.get('page_token') || '');
    res.writeHead(reply.status || 200, { 'content-type': 'application/json' });
    res.end(JSON.stringify(reply.body));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const env = { ...process.env, CTM_API_BASE_URL: `http://127.0.0.1:${server.address().port}` };
  try {
    plan = (t) => (t === '' ? { body: { by_provider: { a: ['1'] }, next_page_token: 't1' } }
      : (t === 't1' ? { body: { by_provider: { a: ['2'], b: ['3'] }, next_page_token: '' } } : { status: 500, body: {} }));
    assert.deepEqual(await fetchWorkerRegistry({ timeoutMs: S.HANG_GUARD_MS, env }), { projection: 'worker', by_provider: { a: ['1', '2'], b: ['3'] } });
    assert.deepEqual(seen, ['', 't1']);
    plan = () => ({ body: { next_page_token: '' } });
    await assert.rejects(fetchWorkerRegistry({ timeoutMs: S.HANG_GUARD_MS, env }), /by_provider/);
    plan = () => ({ body: { by_provider: {} } });
    await assert.rejects(fetchWorkerRegistry({ timeoutMs: S.HANG_GUARD_MS, env }), /next_page_token/);
    plan = () => ({ body: { by_provider: {}, next_page_token: 'same' } });
    await assert.rejects(fetchWorkerRegistry({ timeoutMs: S.HANG_GUARD_MS, env }), /repeated/);
    let n = 0;
    plan = () => ({ body: { by_provider: {}, next_page_token: `t${n++}` } });
    await assert.rejects(fetchWorkerRegistry({ timeoutMs: S.HANG_GUARD_MS, env }), /more than 400 pages/);
    plan = () => ({ status: 500, body: { error: 'boom' } });
    await assert.rejects(fetchWorkerRegistry({ timeoutMs: S.HANG_GUARD_MS, env }));
    // An unavailable-registry page (first or mid-walk) is never a route list.
    plan = () => ({ body: { by_provider: {}, next_page_token: '', catalog_unavailable: true } });
    await assert.rejects(fetchWorkerRegistry({ timeoutMs: S.HANG_GUARD_MS, env }), /ctm_registry_invalid.*unavailable/);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('expandWorkerRegistry: a missing/empty payload expands to an empty array, never throws', () => {
  const { expandWorkerRegistry } = require('../../../memory/ctm-context-client');
  assert.deepStrictEqual(expandWorkerRegistry(undefined), []);
  assert.deepStrictEqual(expandWorkerRegistry({}), []);
  assert.deepStrictEqual(expandWorkerRegistry({ projection: 'worker', by_provider: {} }), []);
});

// ---------------------------------------------------------------------------
// The regression test for the IPC-envelope cap. GET /api/models/registry through
// the SAME path the brain
// read pool uses (runModelAdminRequest -> the isolated HTTP handler) on the
// live-scale fixture, then encoded across the IPC boundary exactly like the
// pool does. Before that fix (encode the JSON body once, not twice), the bound
// payload's escaped quotes/backslashes re-escaped a second time and pushed
// the envelope over the 1 MiB pool cap even though the body itself was
// already bounded under it.
// ---------------------------------------------------------------------------
test('a paged GET /api/models/registry page on the live-scale fixture stays under the IPC envelope cap and carries no degradation', async () => {
  const db = seedLive.openFixtureDb();
  try {
    const { runModelAdminRequest } = require('../../../http/model-admin-isolated');
    const { encodeIpcResult } = require('../../../lib/ipc-result-codec');
    seedLive.seedLiveWorkerScaleFixture(db);

    const response = await runModelAdminRequest({ method: 'GET', path: '/api/models/registry?page_size=500', headers: {}, body: '' });
    assert.equal(response.statusCode, 200);
    assert.equal(typeof response.body, 'object', 'the isolated handler must resolve a JSON body as a parsed object, not a re-escapable string');

    const env = encodeIpcResult(response, { maxBytes: 1024 * 1024 });
    // eslint-disable-next-line no-console -- intentional: report the measured envelope bytes
    console.log(`IPC envelope for one paged GET /api/models/registry page on the live-scale fixture: ${env.metrics.resultBytes} bytes (overLimit=${env.overLimit})`);
    assert.equal(env.overLimit, false, `IPC envelope must stay <= 1 MiB, measured ${env.metrics.resultBytes} bytes`);
    assert.ok(env.metrics.resultBytes <= 524288);
    assert.equal(response.body.truncated, undefined);
    assert.equal(response.body.catalog_status, 'ok');
  } finally {
    seedLive.closeFixtureDb();
  }
});

// ---------------------------------------------------------------------------
// The live-scale registry fixture
// (tests-integration/fixtures/registry-live-scale.js, a large synthetic population) and
// the reproduction pins every later package inverts. Everything here runs
// through the same code the brain read pool runs: runModelAdminRequest (the
// isolated HTTP handler, 1 MiB response cap) and encodeIpcResult/
// decodeIpcResult (the pool's 1 MiB envelope cap).
// ---------------------------------------------------------------------------

S.ONE_MIB = 1024 * 1024;

// Pins inverted: the bare registry and pricing reads are refused, never degraded or oversized.
test('bare GET /api/models/registry and /api/models/pricing at live scale are 400 page_size_required', async () => {
  const db = seedLive.openFixtureDb();
  try {
    const { seedRegistryLiveScale } = require('../../fixtures/registry-live-scale');
    const { runModelAdminRequest } = require('../../../http/model-admin-isolated');
    seedRegistryLiveScale(db, { gateways: 2 });

    for (const route of ['registry', 'pricing', 'facts', 'coding-catalog']) {
      const response = await runModelAdminRequest({ method: 'GET', path: `/api/models/${route}`, headers: {}, body: '' });
      assert.equal(response.statusCode, 400, route);
      assert.equal(response.body.code, 'page_size_required', route);
    }
    const providerScoped = await runModelAdminRequest({ method: 'GET', path: '/api/models/registry?provider_id=anything', headers: {}, body: '' });
    assert.equal(providerScoped.statusCode, 400);
    assert.equal(providerScoped.body.code, 'page_size_required');
    // page_token without page_size keeps its own code.
    const tokenOnly = await runModelAdminRequest({ method: 'GET', path: '/api/models/pricing?page_token=abc', headers: {}, body: '' });
    assert.equal(tokenOnly.body.code, 'invalid_page_size');
  } finally {
    seedLive.closeFixtureDb();
  }
});

// Pin inverted: the scorecard now emits only evaluated models, so it fits at live scale.
test('(inverted pin): GET /api/models/scorecard?days=7 at live scale fits under the 1 MiB response cap', async () => {
  const db = seedLive.openFixtureDb();
  try {
    const { seedRegistryLiveScale } = require('../../fixtures/registry-live-scale');
    const { runModelAdminRequest } = require('../../../http/model-admin-isolated');
    const { encodeIpcResult } = require('../../../lib/ipc-result-codec');
    seedRegistryLiveScale(db, { gateways: 2 });

    const response = await runModelAdminRequest({ method: 'GET', path: '/api/models/scorecard?days=7', headers: {}, body: '' });
    const env = encodeIpcResult(response, { maxBytes: S.ONE_MIB });
    // eslint-disable-next-line no-console -- intentional: report the measured bytes as requested
    console.log(`/api/models/scorecard?days=7 at gateways:2: ${env.metrics.resultBytes} bytes (cap ${S.ONE_MIB})`);
    assert.equal(response.statusCode, 200);
    assert.equal(env.overLimit, false);
  } finally {
    seedLive.closeFixtureDb();
  }
});

// Pin inverted: the op returns a per-provider summary, not every enabled row.
test('(inverted pin): read op chatFallbackRegistry at live scale encodes under 65,536 bytes', () => {
  const db = seedLive.openFixtureDb();
  try {
    const { seedRegistryLiveScale } = require('../../fixtures/registry-live-scale');
    const { runApiReadOperation } = require('../../../lib/api-read-operations');
    const { encodeIpcResult } = require('../../../lib/ipc-result-codec');
    seedRegistryLiveScale(db, { gateways: 2 });

    const result = runApiReadOperation(db, 'chatFallbackRegistry', { taskType: 'chat' }, S.brain, {});
    // One entry per LISTED provider (the op reads the
    // fallback list, not every provider on record); the summary shape is unchanged.
    const listed = require('../../../lib/listed-routes').listedProviderIds(require('../../../llm/routing-policy').getFallbackRoutes({ brain: S.brain }));
    const listedCards = S.brain.listModelProviders().filter((provider) => listed.has(provider.id));
    assert.ok(listedCards.length > 0 && listedCards.length < 42, 'the list is a strict subset of the 42 provider rows');
    assert.equal(result.length, listedCards.length, 'one entry per listed provider');
    assert.deepEqual(result.map((entry) => entry.provider.id), [...listed].filter((id) => listedCards.some((p) => p.id === id)), 'stored order');
    assert.ok(result.every((entry) => 'model_count' in entry && 'first_model_id' in entry && !('models' in entry)));
    const enabledCounts = new Map(db.prepare('SELECT provider_id, COUNT(*) AS c FROM model_registry WHERE enabled = 1 GROUP BY provider_id').all().map((row) => [row.provider_id, row.c]));
    assert.equal(result.reduce((sum, entry) => sum + entry.model_count, 0), listedCards.reduce((sum, p) => sum + (enabledCounts.get(p.id) || 0), 0), 'every enabled row of a listed provider is counted once');
    const env = encodeIpcResult(result, { maxBytes: S.ONE_MIB });
    // eslint-disable-next-line no-console -- intentional: report the measured bytes as requested
    console.log(`chatFallbackRegistry at gateways:2: ${env.metrics.resultBytes} bytes (cap ${S.ONE_MIB})`);
    assert.equal(env.overLimit, false);
    assert.ok(env.metrics.resultBytes < 65536, `chatFallbackRegistry was ${env.metrics.resultBytes} bytes`);
  } finally {
    seedLive.closeFixtureDb();
  }
});

test('the large-scale fixture reproduces its expected counts and the mean public row size', () => {
  const db = seedLive.openFixtureDb();
  try {
    const { seedRegistryLiveScale, REGISTRY_LIVE_SCALE_CENSUS } = require('../../fixtures/registry-live-scale');
    const seeded = seedRegistryLiveScale(db, { gateways: 2 });

    assert.match(REGISTRY_LIVE_SCALE_CENSUS.censusDate, /^\d{4}-\d{2}-\d{2}$/);
    assert.equal(seeded.providerCount, 42);
    assert.equal(seeded.rowCount, 4877);
    assert.equal(seeded.enabledRowCount, 4019);
    assert.equal(seeded.factsCount, REGISTRY_LIVE_SCALE_CENSUS.factsRows);
    assert.equal(db.prepare('SELECT COUNT(*) AS c FROM model_providers').get().c, 42);
    assert.equal(db.prepare("SELECT COUNT(*) AS c FROM model_providers WHERE type = 'portkey_gateway'").get().c, 3);
    assert.equal(db.prepare('SELECT COUNT(*) AS c FROM model_registry').get().c, 4877);
    assert.equal(db.prepare('SELECT COUNT(*) AS c FROM model_registry WHERE enabled = 1').get().c, 4019);
    assert.equal(db.prepare('SELECT COUNT(*) AS c FROM model_registry WHERE id <> provider_id || \':\' || model_id').get().c, 0);

    const rows = seedLive.buildFullPublicRegistryRows(db);
    assert.equal(rows.length, 4019);
    const mean = rows.reduce((sum, row) => sum + Buffer.byteLength(JSON.stringify(row)), 0) / rows.length;
    // eslint-disable-next-line no-console -- intentional: report the measured mean as requested
    console.log(`mean public row at gateways:2: ${mean.toFixed(1)} bytes (target 619)`);
    assert.ok(Math.abs(mean - 619) <= 619 * 0.05, `mean public row ${mean} must be within 5% of 619`);
  } finally {
    seedLive.closeFixtureDb();
  }
});

test('the live-scale fixture scales to gateways:5 (9,400-9,800 enabled rows)', () => {
  const db = seedLive.openFixtureDb();
  try {
    const { seedRegistryLiveScale } = require('../../fixtures/registry-live-scale');
    const seeded = seedRegistryLiveScale(db, { gateways: 5 });

    assert.equal(seeded.providerCount, 11 + 3 + 14 * 5);
    assert.ok(seeded.enabledRowCount >= 9400 && seeded.enabledRowCount <= 9800, `enabled rows ${seeded.enabledRowCount}`);
    assert.equal(db.prepare('SELECT COUNT(*) AS c FROM model_registry WHERE enabled = 1').get().c, seeded.enabledRowCount);
  } finally {
    seedLive.closeFixtureDb();
  }
});

// ---------------------------------------------------------------------------
// The paged registry read, walked
// through the real read-pool handler at live scale. One seed serves the whole
// walk; the mutation test runs last because it edits the registry.
// ---------------------------------------------------------------------------
test('paged GET /api/models/registry at live scale returns every enabled row once, within the page budget', async () => {
  const db = seedLive.openFixtureDb();
  try {
    const { seedRegistryLiveScale } = require('../../fixtures/registry-live-scale');
    const { runModelAdminRequest } = require('../../../http/model-admin-isolated');
    const { encodeIpcResult } = require('../../../lib/ipc-result-codec');
    const { registryListResponse } = require('../../../http/model-registry-list');
    const { projectPublicRegistryModel } = require('../../../lib/model-registry-public-row');
    seedRegistryLiveScale(db, { gateways: 2 });
    const get = (query) => runModelAdminRequest({ method: 'GET', path: `/api/models/registry?${query}`, headers: {}, body: '' });
    const baseFields = Object.keys(projectPublicRegistryModel({}));
    assert.equal(baseFields.length, 17);

    // Full walk at page_size=500.
    const seen = [];
    const rows = [];
    let pages = 0;
    let largestEnvelope = 0;
    let token = '';
    do {
      const response = await get(`page_size=500${token ? `&page_token=${token}` : ''}`);
      assert.equal(response.statusCode, 200);
      pages += 1;
      assert.equal(response.body.total_size, 4019);
      assert.equal(response.body.catalog_status, 'ok');
      for (const row of response.body.models) { seen.push(row.id); rows.push(row); }
      const env = encodeIpcResult(response, { maxBytes: S.ONE_MIB });
      assert.equal(env.overLimit, false);
      largestEnvelope = Math.max(largestEnvelope, env.metrics.resultBytes);
      token = response.body.next_page_token;
    } while (token);
    assert.equal(new Set(seen).size, 4019);
    assert.equal(seen.length, 4019);
    assert.equal(pages, 9);
    assert.deepEqual(seen, [...seen].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)), 'pages are in byte order of id');
    assert.ok(largestEnvelope <= 524288, `largest page envelope ${largestEnvelope} B must be <= 524288`);
    // eslint-disable-next-line no-console -- intentional: report the measured envelope as requested
    console.log(`${pages} pages, largest IPC envelope ${largestEnvelope} bytes`);

    // All 17 base fields; values equal a locally built full public row.
    for (const row of rows) for (const field of baseFields) assert.ok(field in row, `row ${row.id} is missing ${field}`);
    const expectedById = new Map(seedLive.buildFullPublicRegistryRows(db).map((row) => [row.id, row]));
    assert.equal(expectedById.size, rows.length);
    for (let i = 0; i < rows.length; i += 11) assert.deepEqual(rows[i], expectedById.get(rows[i].id), `row ${rows[i].id}`);
    const sampleProvider = rows[Math.floor(rows.length / 2)].provider_id;
    const scoped = [];
    for (let t = ''; t || !scoped.length;) {
      const r = await get(`page_size=100&provider_id=${encodeURIComponent(sampleProvider)}${t ? `&page_token=${t}` : ''}`);
      scoped.push(...r.body.models);
      t = r.body.next_page_token;
    }
    assert.deepEqual(scoped.map((row) => row.id), rows.filter((row) => row.provider_id === sampleProvider).map((row) => row.id));
    // The unpaged provider_id form is refused.
    assert.equal((await get(`provider_id=${encodeURIComponent(sampleProvider)}`)).body.code, 'page_size_required');

    // page_size and token validation.
    for (const bad of ['0', 'abc', '-3', '1.5']) {
      const r = await get(`page_size=${bad}`);
      assert.equal(r.statusCode, 400);
      assert.equal(r.body.code, 'invalid_page_size');
    }
    assert.equal((await get('page_token=abc')).body.code, 'invalid_page_size');
    const huge = await get('page_size=9999');
    assert.equal(huge.statusCode, 200);
    assert.equal(huge.body.models.length, 500);
    const providerIds = [...new Set(rows.map((row) => row.provider_id))];
    const [provA, provB] = providerIds;
    const pageA = await get(`page_size=5&provider_id=${encodeURIComponent(provA)}`);
    assert.ok(pageA.body.next_page_token);
    const crossed = await get(`page_size=5&provider_id=${encodeURIComponent(provB)}&page_token=${pageA.body.next_page_token}`);
    assert.equal(crossed.statusCode, 400);
    assert.equal(crossed.body.code, 'invalid_page_token');
    assert.equal((await get('page_size=5&page_token=!!!')).body.code, 'invalid_page_token');

    // Ids filter.
    const known = [rows[0].id, rows[1000].id, rows[4000].id];
    const idsResponse = await get(`ids=${known.map(encodeURIComponent).join(',')},no-such:model`);
    assert.equal(idsResponse.statusCode, 200);
    assert.deepEqual(idsResponse.body.models.map((row) => row.id).sort(), [...known].sort());
    assert.equal(idsResponse.body.next_page_token, '');
    for (const row of idsResponse.body.models) for (const field of baseFields) assert.ok(field in row);
    const tooMany = await get(`ids=${Array.from({ length: 101 }, (_, i) => `x${i}`).join(',')}`);
    assert.equal(tooMany.statusCode, 400);
    assert.equal(tooMany.body.code, 'too_many_ids');

    // A tiny byte budget forces halving; the walk is still exact.
    const tinySeen = [];
    let tinyToken = '';
    let tinyPages = 0;
    do {
      const r = registryListResponse(S.brain, new URL(`http://x/api/models/registry?page_size=500${tinyToken ? `&page_token=${tinyToken}` : ''}`), { maxBytes: 20000 });
      assert.equal(r.status, 200);
      assert.ok(Buffer.byteLength(JSON.stringify(r.body)) <= 20000);
      assert.ok(r.body.models.length > 0);
      tinySeen.push(...r.body.models.map((row) => row.id));
      tinyToken = r.body.next_page_token;
      tinyPages += 1;
    } while (tinyToken);
    assert.ok(tinyPages > 9);
    assert.deepEqual(tinySeen, seen);

    // A concurrent insert and delete of not-yet-returned rows do not repeat or skip any other row.
    const first = await get('page_size=500');
    const lastId = first.body.models[first.body.models.length - 1].id;
    const victim = seen[600];
    const host = rows.find((row) => row.id > lastId);
    const insertedId = `${host.provider_id}:zz-wp1-inserted`;
    assert.ok(insertedId > lastId);
    S.brain.upsertModelRegistryEntry({ id: insertedId, providerId: host.provider_id, modelId: 'zz-wp1-inserted', displayName: 'zz inserted', enabled: 1 });
    db.prepare('DELETE FROM model_registry WHERE id = ?').run(victim);
    const rest = [];
    let restToken = first.body.next_page_token;
    while (restToken) {
      const r = await get(`page_size=500&page_token=${restToken}`);
      rest.push(...r.body.models.map((row) => row.id));
      restToken = r.body.next_page_token;
    }
    const walked = [...first.body.models.map((row) => row.id), ...rest];
    assert.equal(new Set(walked).size, walked.length, 'no row repeated');
    const expected = seen.filter((id) => id !== victim).concat(insertedId).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    assert.deepEqual(walked, expected);
  } finally {
    seedLive.closeFixtureDb();
  }
});

// ---------------------------------------------------------------------------
// Pin of the fallback
// candidate list on a small 3-provider fixture. The expected values were
// captured from the pre-change behavior (the read op returning every enabled
// row per provider) and must not move when the op returns a summary instead.
// ---------------------------------------------------------------------------
test('_listChatFallbackRows candidates (provider, runtimeType, modelCount, model) are unchanged by the summary-shaped read op', async () => {
  seedLive.openFixtureDb();
  try {
    const { _listChatFallbackRows } = require('../../../chat');
    S.brain.upsertModelProvider({ id: 'fb-openai', name: 'FB OpenAI', type: 'openai', apiKeyEncrypted: 'key-o', enabled: 1 });
    S.brain.upsertModelProvider({ id: 'fb-anthropic', name: 'FB Anthropic', type: 'anthropic', apiKeyEncrypted: 'key-a', enabled: 1 });
    S.brain.upsertModelProvider({ id: 'fb-ollama', name: 'FB Ollama', type: 'ollama', baseUrl: 'http://127.0.0.1:11434', enabled: 1 });
    // Insert order = rowid order; the first ENABLED row per provider is the fallback model.
    S.brain.upsertModelRegistryEntry({ id: 'fb-openai:gpt-off', providerId: 'fb-openai', modelId: 'gpt-off', displayName: 'off', enabled: 0 });
    S.brain.upsertModelRegistryEntry({ id: 'fb-openai:gpt-5.4-mini', providerId: 'fb-openai', modelId: 'gpt-5.4-mini', displayName: 'mini', enabled: 1 });
    S.brain.upsertModelRegistryEntry({ id: 'fb-openai:gpt-5.4', providerId: 'fb-openai', modelId: 'gpt-5.4', displayName: 'full', enabled: 1 });
    S.brain.upsertModelRegistryEntry({ id: 'fb-anthropic:claude-sonnet-4-5', providerId: 'fb-anthropic', modelId: 'claude-sonnet-4-5', displayName: 'sonnet', enabled: 1 });

    // This test pins the STORED fallback order, so the fixture stores it
    // explicitly through the real writer (llm/routing-policy.js seedFallbackRoutes'
    // path: seedModelRoutingPolicyRoutes -> source 'effective' + seeded_at). Without
    // a stored list getFallbackRoutes() falls back to the computed suggestion
    // (_seedPolicy/buildRoutingPolicy), whose orderCandidates breaks ties between
    // equally-scored provider cards by updated_at DESC then label — an incidental,
    // second-boundary-sensitive order (all three upserts normally land in one
    // datetime('now') second, but a crossing between two of them puts the
    // later-written card first), never a stored order.
    // The explicit list separates this summary-mapping assertion from that ranking.
    const seeded = S.brain.seedModelRoutingPolicyRoutes('default', [
      { provider_id: 'fb-anthropic', provider_type: 'anthropic', runtime_type: 'anthropic', model: 'claude-sonnet-4-5' },
      { provider_id: 'fb-ollama', provider_type: 'ollama', runtime_type: 'ollama', model: 'gemma4:e4b' },
      { provider_id: 'fb-openai', provider_type: 'openai', runtime_type: 'openai', model: 'gpt-5.4-mini' },
    ]);
    assert.equal(seeded.applied, true);
    assert.equal(seeded.count, 3);
    assert.deepEqual(
      S.brain.listModelRoutingPolicyRoutes('default', 'effective').map((route) => route.provider_id),
      ['fb-anthropic', 'fb-ollama', 'fb-openai'],
      'the fixture stores the fallback order this test pins',
    );

    const rows = await _listChatFallbackRows({ attemptedRoutes: new Set(), providerAvailability: {}, taskType: 'chat' });
    const candidates = rows.map((r) => ({ provider: r.row.id, runtimeType: r.runtimeType, modelCount: r.modelCount, model: r.model }));
    // Same candidate fields as the pre-summary behavior; only the ORDER differs now:
    // Candidates come in the fallback list's order, not provider-enumeration order.
    assert.deepEqual(candidates, [
      { provider: 'fb-anthropic', runtimeType: 'anthropic', modelCount: 1, model: 'claude-sonnet-4-5' },
      { provider: 'fb-ollama', runtimeType: 'ollama', modelCount: 0, model: 'gemma4:e4b' },
      { provider: 'fb-openai', runtimeType: 'openai', modelCount: 2, model: 'gpt-5.4-mini' },
    ]);
  } finally {
    seedLive.closeFixtureDb();
  }
});

// ---------------------------------------------------------------------------
// Pricing and facts walked at live scale through the real handler;
// scorecard filtered; identity/pending bounded.
// ---------------------------------------------------------------------------
test('paged GET /api/models/pricing walks every registry row once, within the page budget, rows equal the pricing mapper', async () => {
  const db = seedLive.openFixtureDb();
  try {
    const { seedRegistryLiveScale } = require('../../fixtures/registry-live-scale');
    const { runModelAdminRequest } = require('../../../http/model-admin-isolated');
    const { encodeIpcResult } = require('../../../lib/ipc-result-codec');
    seedRegistryLiveScale(db, { gateways: 2 });
    const get = (query) => runModelAdminRequest({ method: 'GET', path: `/api/models/pricing?${query}`, headers: {}, body: '' });

    const rows = [];
    let token = '';
    let pages = 0;
    let largest = 0;
    do {
      const response = await get(`page_size=500${token ? `&page_token=${token}` : ''}`);
      assert.equal(response.statusCode, 200);
      assert.equal(response.body.schema_version, 2);
      assert.equal(response.body.total_size, 4877);
      assert.equal('fallbacks' in response.body, pages === 0, 'fallbacks ride on the first page only');
      if (pages === 0) assert.ok(response.body.fallbacks.length > 0);
      rows.push(...response.body.models);
      const env = encodeIpcResult(response, { maxBytes: S.ONE_MIB });
      assert.equal(env.overLimit, false);
      largest = Math.max(largest, env.metrics.resultBytes);
      assert.ok(env.metrics.resultBytes <= 524288, `pricing page envelope ${env.metrics.resultBytes} B must be <= 524288`);
      token = response.body.next_page_token;
      pages += 1;
    } while (token);
    // eslint-disable-next-line no-console -- intentional: report the measured envelope as requested
    console.log(`pricing: ${pages} pages, largest IPC envelope ${largest} bytes`);
    assert.equal(rows.length, 4877);
    assert.equal(new Set(rows.map((row) => row.id)).size, 4877);

    const { pricingRow } = require('../../../http/model-registry-list');
    const expectedById = new Map(S.brain.listAllModels().map((row) => [row.id, pricingRow(row, '')]));
    const strip = ({ generated_at: _g, ...rest }) => rest;
    for (let i = 0; i < rows.length; i += 37) assert.deepEqual(strip(rows[i]), strip(expectedById.get(rows[i].id)), `row ${rows[i].id}`);

    // page_token without page_size, and a bad page_size, are 400s.
    assert.equal((await get('page_size=0')).statusCode, 400);
    assert.equal((await get('page_token=abc')).statusCode, 400);
    assert.equal((await get('')).body.code, 'page_size_required');
  } finally {
    seedLive.closeFixtureDb();
  }
});

test('paged GET /api/models/facts walks exactly the model_facts rows, each equal to listModelFacts()', async () => {
  const db = seedLive.openFixtureDb();
  try {
    const { seedRegistryLiveScale } = require('../../fixtures/registry-live-scale');
    const { runModelAdminRequest } = require('../../../http/model-admin-isolated');
    const { encodeIpcResult } = require('../../../lib/ipc-result-codec');
    seedRegistryLiveScale(db, { gateways: 2 });
    const get = (query) => runModelAdminRequest({ method: 'GET', path: `/api/models/facts?${query}`, headers: {}, body: '' });

    const facts = [];
    let token = '';
    let largest = 0;
    do {
      const response = await get(`page_size=500${token ? `&page_token=${token}` : ''}`);
      assert.equal(response.statusCode, 200);
      assert.equal(response.body.total_size, 2277);
      facts.push(...response.body.facts);
      const env = encodeIpcResult(response, { maxBytes: S.ONE_MIB });
      largest = Math.max(largest, env.metrics.resultBytes);
      assert.ok(env.metrics.resultBytes <= 524288);
      token = response.body.next_page_token;
    } while (token);
    // eslint-disable-next-line no-console -- intentional: report the measured envelope as requested
    console.log(`facts: largest IPC envelope ${largest} bytes`);
    const expected = S.brain.listModelFacts();
    assert.equal(facts.length, 2277);
    assert.deepEqual(facts.map((row) => row.model_id), db.prepare('SELECT model_id FROM model_facts ORDER BY model_id').all().map((row) => row.model_id));
    assert.deepEqual(facts, expected);
    assert.equal((await get('page_size=abc')).statusCode, 400);
  } finally {
    seedLive.closeFixtureDb();
  }
});

test('/api/models/scorecard returns only evaluated models and total_models', async () => {
  const db = seedLive.openFixtureDb();
  try {
    const { seedRegistryLiveScale } = require('../../fixtures/registry-live-scale');
    const { runModelAdminRequest } = require('../../../http/model-admin-isolated');
    const { encodeIpcResult } = require('../../../lib/ipc-result-codec');
    seedRegistryLiveScale(db, { gateways: 2 });
    const get = () => runModelAdminRequest({ method: 'GET', path: '/api/models/scorecard?days=7', headers: {}, body: '' });

    const none = await get();
    assert.equal(none.statusCode, 200);
    assert.deepEqual(none.body.scorecard, []);
    assert.equal(none.body.total_models, 4877);

    const evaluated = db.prepare('SELECT id FROM model_registry ORDER BY id LIMIT 5').all().map((row) => row.id);
    for (const id of evaluated) {
      S.brain.insertModelEvaluation({ modelRegistryId: id, taskType: 'chat', qualityScore: 0.7, latencyMs: 900, wasSelected: true });
    }
    const some = await get();
    assert.deepEqual(some.body.scorecard.map((row) => row.id).sort(), [...evaluated].sort());
    assert.ok(some.body.scorecard.every((row) => row.stats.total_evals === 1));
    assert.equal(some.body.total_models, 4877);
    assert.ok('benchmarks' in some.body && 'benchmarkCoverage' in some.body);
    const env = encodeIpcResult(some, { maxBytes: S.ONE_MIB });
    // eslint-disable-next-line no-console -- intentional: report the measured bytes as requested
    console.log(`scorecard with 5 evaluated models: ${env.metrics.resultBytes} bytes`);
    assert.ok(env.metrics.resultBytes < 65536);
  } finally {
    seedLive.closeFixtureDb();
  }
});

test('/api/models/identity/pending returns at most 500 rows with truncated and total', async () => {
  const db = seedLive.openFixtureDb();
  try {
    const { runModelAdminRequest } = require('../../../http/model-admin-isolated');
    seedLive.insertProvider(db, { id: 'pend-prov', type: 'openai' });
    const now = new Date().toISOString();
    db.prepare(`INSERT INTO model_identity (identity_id, maker, family, version, tier, display_name, external_ids_json, created_at, updated_at)
      VALUES ('pend-id', 'openai', 'gpt', '', '', 'GPT', '[]', ?, ?)`).run(now, now);
    const insertMap = db.prepare(`
      INSERT INTO model_identity_map
        (registry_id, identity_id, kind, variant, revision, region, packaging, grammar, confidence, status, source_kind, source_ref, retrieved_at, updated_at)
      VALUES (?, 'pend-id', 'api', '', '', '', '', 'fixture', 0.5, 'proposed', 'llm', '', ?, ?)`);
    const seed = (n) => {
      db.exec('DELETE FROM model_identity_map; DELETE FROM model_registry;');
      for (let i = 0; i < n; i += 1) {
        const id = `pend-prov:m${String(i).padStart(4, '0')}`;
        seedLive.insertModel(db, { id, providerId: 'pend-prov', modelId: `m${i}` });
        insertMap.run(id, now, new Date(Date.parse(now) + i * 1000).toISOString());
      }
    };
    const get = () => runModelAdminRequest({ method: 'GET', path: '/api/models/identity/pending', headers: {}, body: '' });

    seed(600);
    const big = await get();
    assert.equal(big.statusCode, 200);
    assert.equal(big.body.proposals.length, 500);
    assert.equal(big.body.truncated, true);
    assert.equal(big.body.total, 600);
    assert.equal(big.body.proposals[0].registry_id, 'pend-prov:m0599', 'newest first');

    seed(3);
    const small = await get();
    assert.equal(small.body.proposals.length, 3);
    assert.equal(small.body.truncated, false);
    assert.equal(small.body.total, 3);
  } finally {
    seedLive.closeFixtureDb();
  }
});

// GET /api/models/coding-catalog is
// paged by position in the built catalog and ships every route of every model.
for (const gateways of [2, 5]) {
  test(`paged GET /api/models/coding-catalog at live scale (gateways:${gateways}) walks every model once with all routes`, async () => {
    const db = seedLive.openFixtureDb();
    try {
      const { seedRegistryLiveScale } = require('../../fixtures/registry-live-scale');
      const { runModelAdminRequest } = require('../../../http/model-admin-isolated');
      const { encodeIpcResult } = require('../../../lib/ipc-result-codec');
      seedRegistryLiveScale(db, { gateways });
      const get = (query) => runModelAdminRequest({ method: 'GET', path: `/api/models/coding-catalog?${query}`, headers: {}, body: '' });

      const models = [];
      let token = '';
      let pages = 0;
      let largest = 0;
      let first;
      do {
        const response = await get(`page_size=500${token ? `&page_token=${token}` : ''}`);
        assert.equal(response.statusCode, 200);
        first = first || response.body;
        assert.deepEqual(response.body.counts, first.counts, 'counts ride on every page');
        assert.equal(response.body.providers.length, first.providers.length);
        assert.equal(response.body.total_size, first.counts.models);
        models.push(...response.body.models);
        const env = encodeIpcResult(response, { maxBytes: S.ONE_MIB });
        assert.equal(env.overLimit, false);
        assert.ok(env.metrics.resultBytes <= 524288, `catalog page envelope ${env.metrics.resultBytes} B must be <= 524288`);
        largest = Math.max(largest, env.metrics.resultBytes);
        token = response.body.next_page_token;
        pages += 1;
      } while (token);

      const routes = models.reduce((sum, model) => sum + model.routes.length, 0);
      // eslint-disable-next-line no-console -- intentional: report the measured numbers as requested
      console.log(`coding-catalog gateways:${gateways}: ${models.length} models, ${routes} routes, ${pages} pages, largest IPC envelope ${largest} bytes`);
      assert.ok(models.length >= 50, `fixture yields only ${models.length} catalog models`);
      assert.equal(new Set(models.map((model) => model.catalog_id)).size, models.length, 'every model exactly once');
      assert.equal(models.length, first.total_size);
      for (const model of models) assert.equal(model.routes.length, model.route_count, `${model.catalog_id} ships all its routes`);
      assert.equal(routes, first.counts.configured_routes);

      const direct = seedLive.buildDirectCodingCatalog();
      assert.deepEqual(models, direct.models);
      assert.ok(direct.models.some((model) => model.route_count > 8), 'the fixture has models past the old 8-route cap');

      // A small page_size walks the same list across many pages.
      const small = await get('page_size=7');
      assert.equal(small.body.models.length, 7);
      assert.deepEqual(small.body.models, direct.models.slice(0, 7));
      const walked = [];
      let smallPages = 0;
      for (let t = ''; (t || !smallPages); smallPages += 1) {
        const page = await get(`page_size=50${t ? `&page_token=${t}` : ''}`);
        walked.push(...page.body.models);
        t = page.body.next_page_token;
      }
      assert.ok(smallPages > 1, 'page_size=50 must exercise paging');
      assert.deepEqual(walked, direct.models);
      // A token whose model vanished is a 400 invalid_page_token.
      const stale = require('../../../lib/paged-list').encodePageToken('anthropic|no-such-model', { provider_id: '', live: false });
      const gone = await get(`page_size=7&page_token=${stale}`);
      assert.equal(gone.statusCode, 400);
      assert.equal(gone.body.code, 'invalid_page_token');
    } finally {
      seedLive.closeFixtureDb();
    }
  });
}

// ---------------------------------------------------------------------------
// Every route classed `paged`
// walked to the end at gateways:5 through the read-pool handler. One seed.
// ---------------------------------------------------------------------------
test('every paged route walks to the end at gateways:5 within the page budget, covering the database exactly once', async () => {
  const db = seedLive.openFixtureDb();
  try {
    const { seedRegistryLiveScale } = require('../../fixtures/registry-live-scale');
    const { runModelAdminRequest } = require('../../../http/model-admin-isolated');
    const { encodeIpcResult } = require('../../../lib/ipc-result-codec');
    const { projectPublicRegistryModel, enabledRegistryProviders } = require('../../../lib/model-registry-public-row');
    const { MODEL_ADMIN_GET_ROUTE_CLASSES } = require('../../../lib/model-admin-route-classes');
    seedRegistryLiveScale(db, { gateways: 5 });
    const baseFields = Object.keys(projectPublicRegistryModel({}));
    assert.equal(baseFields.length, 17);

    const walk = async (route, listKey, keyOf) => {
      const items = [];
      let pages = 0;
      let largest = 0;
      let token = '';
      do {
        const response = await runModelAdminRequest({ method: 'GET', path: `/api/models/${route}?page_size=500${token ? `&page_token=${token}` : ''}`, headers: {}, body: '' });
        assert.equal(response.statusCode, 200, route);
        const env = encodeIpcResult(response, { maxBytes: S.ONE_MIB });
        assert.ok(env.metrics.resultBytes <= 524288, `${route} page envelope ${env.metrics.resultBytes} B must be <= 524288`);
        largest = Math.max(largest, env.metrics.resultBytes);
        const warnings = (response.body.catalog_warnings || []).map((warning) => warning.code);
        assert.deepEqual(warnings.filter((code) => /^registry_/.test(code)), [], `${route} carries no registry_* warning`);
        items.push(...response.body[listKey]);
        pages += 1;
        token = response.body.next_page_token;
      } while (token);
      // eslint-disable-next-line no-console -- intentional: report the measured numbers as requested
      console.log(`${route} gateways:5: ${items.length} items, ${pages} pages, largest IPC envelope ${largest} bytes`);
      const keys = items.map(keyOf);
      assert.equal(new Set(keys).size, keys.length, `${route}: every item exactly once`);
      return { items, keys };
    };
    const sorted = (list) => [...list].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));

    const pagedRoutes = Object.entries(MODEL_ADMIN_GET_ROUTE_CLASSES).filter(([, v]) => v.class === 'paged').map(([k]) => k).sort();
    assert.deepEqual(pagedRoutes, ['/api/models/coding-catalog', '/api/models/facts', '/api/models/pricing', '/api/models/registry']);

    const registry = await walk('registry', 'models', (row) => row.id);
    const enabledProviderIds = enabledRegistryProviders(S.brain.listModelProviders()).map((provider) => provider.id);
    const expectedRegistry = db.prepare('SELECT id, provider_id FROM model_registry WHERE enabled = 1').all()
      .filter((row) => enabledProviderIds.includes(row.provider_id)).map((row) => row.id);
    assert.deepEqual(sorted(registry.keys), sorted(expectedRegistry));
    for (const row of registry.items) for (const field of baseFields) assert.ok(field in row, `row ${row.id} is missing ${field}`);

    const pricing = await walk('pricing', 'models', (row) => row.id);
    assert.deepEqual(sorted(pricing.keys), db.prepare('SELECT id FROM model_registry ORDER BY id').all().map((row) => row.id));

    const facts = await walk('facts', 'facts', (row) => row.model_id);
    assert.deepEqual(sorted(facts.keys), db.prepare('SELECT model_id FROM model_facts ORDER BY model_id').all().map((row) => row.model_id));

    const catalog = await walk('coding-catalog', 'models', (row) => row.catalog_id);
    assert.deepEqual(catalog.items, seedLive.buildDirectCodingCatalog().models);

    // Worker projection: paged walk, every page envelope within the budget, entries equal the enabled rows once.
    const { expandWorkerRegistry } = require('../../../memory/ctm-context-client');
    let workerLargest = 0;
    const walked = await seedLive.walkWorkerProjection(async (path) => {
      const response = await runModelAdminRequest({ method: 'GET', path, headers: {}, body: '' });
      assert.equal(response.statusCode, 200);
      const env = encodeIpcResult(response, { maxBytes: S.ONE_MIB });
      assert.ok(env.metrics.resultBytes <= 524288, `worker page envelope ${env.metrics.resultBytes} B must be <= 524288`);
      workerLargest = Math.max(workerLargest, env.metrics.resultBytes);
      assert.deepEqual((response.body.catalog_warnings || []).filter((w) => /^registry_/.test(w.code)), []);
      return response;
    }, 5000);
    // eslint-disable-next-line no-console -- intentional: report the measured numbers as requested
    console.log(`registry?projection=worker gateways:5: ${walked.pages} pages, largest IPC envelope ${workerLargest} bytes, providers spanning pages: ${walked.spanning.size}`);
    const expanded = expandWorkerRegistry({ by_provider: walked.byProvider });
    assert.deepEqual(sorted(expanded.map((row) => row.id)), sorted(expectedRegistry));
    assert.equal(new Set(expanded.map((row) => row.id)).size, expanded.length, 'every enabled row exactly once');
    assert.ok(walked.pages <= 3, `the worker walk took ${walked.pages} pages`);
    // A small page_size still walks exactly, splitting providers across pages (merged by the consumer).
    const small = await seedLive.walkWorkerProjection(async (path) => {
      const response = await runModelAdminRequest({ method: 'GET', path, headers: {}, body: '' });
      assert.equal(response.statusCode, 200);
      return response;
    }, 500);
    // Rows of a provider are contiguous in id order, so only a page boundary can split one provider.
    assert.ok(small.spanning.size >= 1 && small.spanning.size <= small.pages - 1, `${small.spanning.size} providers span pages over ${small.pages} pages`);
    assert.deepEqual(sorted(expandWorkerRegistry({ by_provider: small.byProvider }).map((row) => row.id)), sorted(expectedRegistry));
  } finally {
    seedLive.closeFixtureDb();
  }
});

test('a single row over the page budget surfaces MEMDA_HTTP_RESPONSE_TOO_LARGE through runModelAdminRequest on a paged route', async () => {
  const db = seedLive.openFixtureDb();
  try {
    const { runModelAdminRequest } = require('../../../http/model-admin-isolated');
    seedLive.insertProvider(db, { id: 'big-row-prov', type: 'openai' });
    seedLive.insertModel(db, { id: 'big-row-prov:huge', providerId: 'big-row-prov', modelId: 'x'.repeat(600 * 1024) });
    for (const path of ['/api/models/registry?page_size=5', '/api/models/registry?projection=worker&page_size=5', '/api/models/pricing?page_size=5']) {
      await assert.rejects(
        runModelAdminRequest({ method: 'GET', path, headers: {}, body: '' }),
        (error) => error.code === 'MEMDA_HTTP_RESPONSE_TOO_LARGE',
        path,
      );
    }
  } finally {
    seedLive.closeFixtureDb();
  }
});

// ---------------------------------------------------------------------------
// Degraded mid-walk pages fail instead of ending the walk; tokens are bound to
// their route; coding-catalog validates the page
// request before building the catalog.
// ---------------------------------------------------------------------------

test('a corrupt-class read degrades to an empty 200 + warning on a first page, but a mid-walk page throws (registry and worker projection)', () => {
  const { registryListResponse } = require('../../../http/model-registry-list');
  const { workerRegistryResponse } = require('../../../http/model-registry-worker-projection');
  const corrupt = () => Object.assign(new Error('database disk image is malformed'), { code: 'SQLITE_CORRUPT' });
  const row = (n) => ({ id: `p:m${n}`, provider_id: 'p', model_id: `m${n}`, display_name: `m${n}`, enabled: 1 });
  let failNext = false;
  const brainApi = {
    listModelProviders: () => [{ id: 'p', name: 'P', type: 'openai', enabled: 1 }],
    listModelRegistryPage: ({ afterId, limit }) => {
      if (failNext) throw corrupt();
      return [1, 2, 3].map(row).filter((r) => r.id > afterId).slice(0, limit);
    },
    countModelRegistry: () => 3,
    getDb: () => null,
  };
  const fn = {
    registry: (url) => registryListResponse({ ...brainApi, getDb: () => { throw new Error('no db'); } }, url),
    worker: (url) => workerRegistryResponse({ ...brainApi, getDb: () => ({ prepare: () => ({ all: () => [] }) }) }, url),
  };
  for (const [name, call] of Object.entries(fn)) {
    const extra = name === 'worker' ? '&projection=worker' : '';
    const first = call(new URL(`http://x/api/models/registry?page_size=1${extra}`));
    assert.equal(first.status, 200, name);
    assert.ok(first.body.next_page_token, `${name}: first page has a continuation`);
    failNext = true;
    const degraded = call(new URL(`http://x/api/models/registry?page_size=1${extra}`));
    assert.equal(degraded.status, 200, name);
    assert.equal(degraded.body.next_page_token, '');
    assert.equal(degraded.body.catalog_status, 'partial');
    assert.equal(degraded.body.catalog_unavailable, true);
    assert.throws(() => call(new URL(`http://x/api/models/registry?page_size=1&page_token=${first.body.next_page_token}${extra}`)), /malformed/, `${name}: mid-walk must throw`);
    failNext = false;
  }
});

test('the paged route answers 500 {error} for a mid-walk corrupt-class error, not an empty last page', async () => {
  const db = seedLive.openFixtureDb();
  try {
    const { handleModelAdminApi } = require('../../../http/model-admin');
    seedLive.seedLiveWorkerScaleFixture(db);
    const first = await seedLive.dispatchModelAdmin(handleModelAdminApi, '/api/models/registry?page_size=5', 'GET');
    assert.ok(first.body.next_page_token);
    const original = S.brain.listModelRegistryPage;
    S.brain.listModelRegistryPage = () => { throw Object.assign(new Error('database disk image is malformed'), { code: 'SQLITE_CORRUPT' }); };
    try {
      const mid = await seedLive.dispatchModelAdmin(handleModelAdminApi, `/api/models/registry?page_size=5&page_token=${first.body.next_page_token}`, 'GET');
      assert.equal(mid.status, 500);
      assert.match(mid.body.error, /malformed/);
      assert.equal(mid.body.next_page_token, undefined);
      const firstDegraded = await seedLive.dispatchModelAdmin(handleModelAdminApi, '/api/models/registry?page_size=5', 'GET');
      assert.equal(firstDegraded.status, 200);
      assert.equal(firstDegraded.body.catalog_status, 'partial');
    } finally {
      S.brain.listModelRegistryPage = original;
    }
  } finally {
    seedLive.closeFixtureDb();
  }
});

test('a page token from each paged route is invalid_page_token on every other paged route', async () => {
  const db = seedLive.openFixtureDb();
  try {
    const { handleModelAdminApi } = require('../../../http/model-admin');
    seedLive.seedLiveWorkerScaleFixture(db);
    const routes = {
      registry: '/api/models/registry?page_size=2',
      'registry-worker': '/api/models/registry?projection=worker&page_size=2',
      pricing: '/api/models/pricing?page_size=2',
      facts: '/api/models/facts?page_size=2',
      'coding-catalog': '/api/models/coding-catalog?page_size=1',
    };
    const tokens = {};
    for (const [name, path] of Object.entries(routes)) {
      const r = await seedLive.dispatchModelAdmin(handleModelAdminApi, path, 'GET');
      tokens[name] = r.body.next_page_token;
      if (name !== 'facts' && name !== 'coding-catalog') assert.ok(tokens[name], `${name} issues a token`);
    }
    // Tokens are derived straight from the primitive for the routes the fixture leaves single-page.
    const { encodePageToken } = require('../../../lib/paged-list');
    for (const [from, filterToken] of [['facts', { route: 'facts' }], ['coding-catalog', { route: 'coding-catalog', provider_id: '', live: false }]]) {
      if (!tokens[from]) tokens[from] = encodePageToken('zzz', filterToken);
    }
    for (const [from, token] of Object.entries(tokens)) {
      for (const [to, path] of Object.entries(routes)) {
        if (from === to) continue;
        const r = await seedLive.dispatchModelAdmin(handleModelAdminApi, `${path}&page_token=${token}`, 'GET');
        assert.equal(r.status, 400, `${from} token on ${to}`);
        assert.equal(r.body.code, 'invalid_page_token', `${from} token on ${to}`);
      }
    }
  } finally {
    seedLive.closeFixtureDb();
  }
});