'use strict';
const S = require('../state');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const VALUE_COLUMNS_SQL = `max_context_tokens, max_output_tokens, cost_per_1m_input, cost_per_1m_output,
  cost_per_1m_cache_read, cost_per_1m_cache_write, speed_tier`;



function openFixtureDb() {
  S.testDir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-model-registry-invariant-'));
  S.brain.closeDb(true);
  S.brain.initDb(path.join(S.testDir, 'brain.db'));
  return S.brain.getDb();
}

function closeFixtureDb() {
  S.brain.closeDb(true);
  if (S.testDir) fs.rmSync(S.testDir, { recursive: true, force: true });
  S.testDir = undefined;
}

function insertProvider(db, { id, type }) {
  db.prepare(`
    INSERT INTO model_providers (id, name, type, enabled)
    VALUES (?, ?, ?, 1)
  `).run(id, id, type);
}

function insertModel(db, {
  id, providerId, modelId, source = null, verificationStatus = null,
  gatewayType = null, lastSeenAt = null, enabled = 1,
}) {
  db.prepare(`
    INSERT INTO model_registry
      (id, provider_id, model_id, display_name, source, verification_status, gateway_type, last_seen_at, enabled)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(id, providerId, modelId, modelId, source, verificationStatus, gatewayType, lastSeenAt, enabled);
}

// Seeds the registry topology this test models: a Portkey catalog
// provider wrote a raw, un-canonicalized `claude-opus-5@default` row (all
// metadata NULL — the shape a corrupt weekly sync leaves it) alongside
// two healthy canonical siblings that already route correctly, plus one
// unrelated NULL-source row and one bare-id row with no sibling anywhere.
function seedLiveTopology(db) {
  insertProvider(db, { id: 'anthropic-catalog', type: 'anthropic' });
  insertProvider(db, { id: 'anthropic-portkey-catalog-contoso-example-dev', type: 'anthropic' });
  insertProvider(db, { id: 'anthropic-portkey-contoso-example-dev', type: 'anthropic' });
  insertProvider(db, { id: 'deepseek-default', type: 'deepseek' });

  insertModel(db, {
    id: 'anthropic-portkey-catalog-contoso-example-dev:claude-opus-5@default',
    providerId: 'anthropic-portkey-catalog-contoso-example-dev',
    modelId: 'claude-opus-5@default',
  }); // orphan: source/verification_status/gateway_type/last_seen_at all NULL

  insertModel(db, {
    id: 'anthropic-catalog:@anthropic/claude-opus-5',
    providerId: 'anthropic-catalog',
    modelId: '@anthropic/claude-opus-5',
    source: 'catalog',
    verificationStatus: 'verified',
  });

  insertModel(db, {
    id: 'anthropic-portkey-contoso-example-dev:claude-opus-5',
    providerId: 'anthropic-portkey-contoso-example-dev',
    modelId: 'claude-opus-5',
    source: 'catalog',
    verificationStatus: 'verified',
  });

  insertModel(db, {
    id: 'deepseek-default:deepseek-v4-pro',
    providerId: 'deepseek-default',
    modelId: 'deepseek-v4-pro',
  }); // unrelated row, NULL source/verification_status, no siblings

  insertModel(db, {
    id: 'anthropic-portkey-catalog-contoso-example-dev:claude-mythos-preview',
    providerId: 'anthropic-portkey-catalog-contoso-example-dev',
    modelId: 'claude-mythos-preview',
    source: 'catalog',
    verificationStatus: 'verified',
  }); // bare-id deviant with NO canonical sibling anywhere

  db.prepare(`
    INSERT INTO model_defaults (task_type, model_registry_id)
    VALUES ('chat', 'anthropic-portkey-catalog-contoso-example-dev:claude-opus-5@default')
  `).run();
}

function idsIn(db) {
  return new Set(db.prepare('SELECT id FROM model_registry').all().map((r) => r.id));
}

function seedEnrichedRow(db, { id, providerId, modelId, source = 'litellm', verificationStatus = 'verified', values = S.CANON_VALUES }) {
  db.prepare(`
    INSERT INTO model_registry
      (id, provider_id, model_id, display_name, source, verification_status,
       max_context_tokens, max_output_tokens, cost_per_1m_input, cost_per_1m_output,
       cost_per_1m_cache_read, cost_per_1m_cache_write, speed_tier, enabled)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1)
  `).run(
    id, providerId, modelId, modelId, source, verificationStatus,
    values.max_context_tokens, values.max_output_tokens, values.cost_per_1m_input, values.cost_per_1m_output,
    values.cost_per_1m_cache_read, values.cost_per_1m_cache_write, values.speed_tier,
  );
}

function readValueColumns(db, id) {
  return db.prepare(`SELECT ${VALUE_COLUMNS_SQL} FROM model_registry WHERE id = ?`).get(id);
}

function makeJsonReq(method, body) {
  const req = S.Readable.from([Buffer.from(JSON.stringify(body || {}))]);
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

async function dispatchModelAdmin(handleModelAdminApi, pathname, method, body) {
  const req = makeJsonReq(method, body);
  const res = makeRes();
  await handleModelAdminApi(req, res, new URL('http://localhost' + pathname));
  await res.done;
  return { status: res.statusCode, body: JSON.parse(res.body || '{}') };
}

// ---------------------------------------------------------------------------
// GET /api/models/registry gains
// `?projection=worker`, a grouped `by_provider` shape
// (`{ "<provider_id>": ["<model_id>" | ["<model_id>", "<display_name>"], ...] }`)
// that skips resolveModelFacts entirely -- the full projection resolves
// model_facts per row and, at scale, would blow past the
// brain read pool's 1 MiB modelAdminRequest result cap
// (MEMDA_QUERY_RESULT_TOO_LARGE). The shape was simplified from an
// earlier flat five-field-per-row form that ran close to the cap;
// grouping by provider_id and collapsing model_id to a
// bare string (or a 2-tuple only when display_name differs) removes the
// redundant `id === "${provider_id}:${model_id}"` and
// `display_name === model_id` bytes. The one consumer,
// ctm-context-client.js's `expandWorkerRegistry`, reconstructs the flat
// row shape locally (covered by its own tests below).
// ---------------------------------------------------------------------------

// Walks GET /api/models/registry?projection=worker&page_size=N through `get(path)` to the end and
// merges by_provider across pages the way the consumer does (concatenate per provider id).
async function walkWorkerProjection(get, pageSize = 500) {
  const byProvider = {};
  const spanning = new Set();
  let pages = 0;
  let token = '';
  const responses = [];
  do {
    const response = await get(`/api/models/registry?projection=worker&page_size=${pageSize}${token ? `&page_token=${token}` : ''}`);
    responses.push(response);
    const body = response.body;
    assert.equal(body.projection, 'worker');
    for (const [providerId, entries] of Object.entries(body.by_provider)) {
      if (byProvider[providerId]) spanning.add(providerId);
      byProvider[providerId] = (byProvider[providerId] || []).concat(entries);
    }
    pages += 1;
    token = body.next_page_token;
  } while (token);
  return { byProvider, pages, spanning, responses };
}

// Builds the fixture statistics for the large-scale registry: a total row
// count across many providers, provider ids in the
// `portkey-int-example-team-<vendor>-api-k-<6 hex>` pattern (45-50
// chars), model ids drawn from realistic vendor model slugs (10-45 chars),
// and a distinct-display_name subset -- the shape the worker projection's
// page budget is measured against.
function seedLiveWorkerScaleFixture(db) {
  const TOTAL_ROWS = 3964;
  const PROVIDER_COUNT = 42;
  const DISTINCT_DISPLAY_COUNT = 638;
  const MODEL_TEMPLATES = [
    'claude-sonnet-4-6',
    'accounts/fireworks/models/qwen3-235b-a22b',
    'glm-5-2-fp8',
    'gpt-5.6-terra',
  ];
  const providerIds = [];
  for (let p = 0; p < PROVIDER_COUNT; p += 1) {
    const midLen = 7 + (p % 6); // total id length lands in [45, 50]
    const vendor = `t${p}`.padEnd(midLen, 'x').slice(0, midLen);
    const hex = ((p * 2654435761) % 0xffffff).toString(16).padStart(6, '0');
    const providerId = `portkey-int-example-team-${vendor}-api-k-${hex}`;
    providerIds.push(providerId);
    insertProvider(db, { id: providerId, type: 'openai' });
  }
  const insertStmt = db.prepare(`
    INSERT INTO model_registry (id, provider_id, model_id, display_name, enabled)
    VALUES (?, ?, ?, ?, 1)
  `);
  const insertMany = db.transaction((rows) => {
    for (const row of rows) insertStmt.run(row.id, row.providerId, row.modelId, row.displayName);
  });
  const rowsPerProvider = Math.ceil(TOTAL_ROWS / PROVIDER_COUNT);
  const rows = [];
  let distinctDisplayLeft = DISTINCT_DISPLAY_COUNT;
  for (let p = 0; p < PROVIDER_COUNT && rows.length < TOTAL_ROWS; p += 1) {
    const providerId = providerIds[p];
    for (let n = 0; n < rowsPerProvider && rows.length < TOTAL_ROWS; n += 1) {
      const template = MODEL_TEMPLATES[(p + n) % MODEL_TEMPLATES.length];
      const modelId = `${template}-${n}`;
      const givesDistinctDisplay = distinctDisplayLeft > 0 && (rows.length % 6 === 0);
      if (givesDistinctDisplay) distinctDisplayLeft -= 1;
      rows.push({
        id: `${providerId}:${modelId}`,
        providerId,
        modelId,
        displayName: givesDistinctDisplay ? `Custom Display ${rows.length}` : modelId,
      });
    }
  }
  insertMany(rows);
  return { rows, providerCount: PROVIDER_COUNT };
}

// The full public row exactly as GET /api/models/registry builds it before
// bounding: resolveModelFacts -> projectPublicRegistryModel, then the batch
// identity stamp (identity_id / identity_display_name only when mapped).
function buildFullPublicRegistryRows(db) {
  const { resolveModelFacts } = require('../../../lib/model-facts');
  const { projectPublicRegistryModel, enabledRegistryProviders } = require('../../../lib/model-registry-public-row');
  const { listIdentityDisplayByRegistryIds } = require('../../../brain/model-identity-store');
  const rows = [];
  for (const provider of enabledRegistryProviders(S.brain.listModelProviders())) {
    for (const model of S.brain.listModelsByProvider(provider.id)) {
      const facts = resolveModelFacts({ registryRow: model, modelId: model.model_id, providerId: model.provider_id });
      rows.push(projectPublicRegistryModel({
        ...model,
        max_context_tokens: facts.contextWindow,
        cost_per_1m_input: facts.cost.input,
        cost_per_1m_output: facts.cost.output,
        cost_per_1m_cache_read: facts.cost.cacheRead,
        cost_per_1m_cache_write: facts.cost.cacheWrite,
        context_source: facts.source.context,
      }, provider));
    }
  }
  const identities = listIdentityDisplayByRegistryIds(db, rows.map((row) => row.id));
  return rows.map((row) => {
    const hit = identities.get(row.id);
    return hit ? { ...row, identity_id: hit.identity_id, identity_display_name: hit.display_name } : row;
  });
}

// The coding catalog built directly from the same inputs the handler uses (one builder call).
function buildDirectCodingCatalog() {
  const { _test } = require('../../../http/model-admin');
  const { buildSessionModelCatalog } = require('../../../llm/model-catalog');
  const { listIdentityDisplayByRegistryIds } = require('../../../brain/model-identity-store');
  const providerRows = [];
  let rows = [];
  for (const provider of S.brain.listModelProviders().filter((p) => p.enabled !== 0 && p.enabled !== false)) {
    const modelRead = { ok: true, models: S.brain.listModelsByProvider(provider.id) || [] };
    providerRows.push(_test.getProviderWithMeta(S.brain, provider, { warnings: [], modelRead, modelCatalogStatus: 'ok', modelCount: modelRead.models.length }));
    for (const row of modelRead.models) rows.push({ ...row, provider_name: provider.name, provider_type: provider.type });
  }
  const identities = listIdentityDisplayByRegistryIds(S.brain.getDb(), rows.map((row) => row.id));
  rows = rows.map((row) => {
    const hit = identities.get(row.id);
    return hit ? { ...row, identity_id: hit.identity_id, identity_display_name: hit.display_name } : row;
  });
  return buildSessionModelCatalog({ providers: providerRows, models: rows });
}

// ---------------------------------------------------------------------------
// Postgres twins of the paged registry reads (packages/shared/storage/pg-model-registry-page.js).
// No Postgres runs in the local test tiers (none installed, no pg-mem/pglite), so
// the established style applies: PG_HANDLERS.<op>(fakePool, [args]) with a pool
// that records SQL + params and returns canned rows (see the test above).
// These pin the SQL shape of a keyset query and the row shape against the SQLite twin.
// ---------------------------------------------------------------------------
function recordingPool(rows = []) {
  const calls = [];
  return { calls, async query(sql, params) { calls.push({ sql: sql.replace(/\s+/g, ' ').trim(), params }); return { rows }; } };
}

function placeholdersOf(sql) {
  return [...new Set([...sql.matchAll(/\$(\d+)/g)].map((m) => Number(m[1])))].sort((a, b) => a - b);
}
exports.openFixtureDb = openFixtureDb;
exports.closeFixtureDb = closeFixtureDb;
exports.insertProvider = insertProvider;
exports.insertModel = insertModel;
exports.seedLiveTopology = seedLiveTopology;
exports.idsIn = idsIn;
exports.seedEnrichedRow = seedEnrichedRow;
exports.readValueColumns = readValueColumns;
exports.makeJsonReq = makeJsonReq;
exports.makeRes = makeRes;
exports.dispatchModelAdmin = dispatchModelAdmin;
exports.walkWorkerProjection = walkWorkerProjection;
exports.seedLiveWorkerScaleFixture = seedLiveWorkerScaleFixture;
exports.buildFullPublicRegistryRows = buildFullPublicRegistryRows;
exports.buildDirectCodingCatalog = buildDirectCodingCatalog;
exports.recordingPool = recordingPool;
exports.placeholdersOf = placeholdersOf;
