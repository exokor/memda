'use strict';

// The stored-choice half of the unified model picker.
// `model_defaults` rows gain `identity_id` + `route_mode`
// (migration 114); a row whose `route_mode` is 'auto' is resolved by the ONE engine
// (llm/model-choice.js) under the purpose its task name implies, and `PUT /api/models/defaults`
// accepts { taskType, identityId, routeMode:'auto' } ('chat' is a real task now).
//
// PUT { taskType:'chat', identityId, routeMode:'auto' } → resolveRoleModel({role:'chat'})
// returns the engine's chosen route; with the row deleted the role is 'unset' (the old
// silent KV fallback — no provider/tier default is invented).
//
// SCHEMA NOTE: the two columns are DDL that belongs to brain migration 114
// (`packages/agent/brain/model-defaults-choice-schema.js`, registered in brain/migrations.js +
// brain/schema-ensures.js + brain/migration-invariants.js, with 114 added to the three
// packages/shared/release-schema.json copies). The fixture used to apply that DDL by hand because the module
// did not exist yet; it does now, so every brain this file opens already carries the columns and the
// hand-applied ALTER is gone. `stripChoiceColumns` below still builds the PRE-114 shape on demand —
// that is what the PUT's schema guard is for (the refusal path).
//
// TIER: integration, and deliberately so — every test here opens a real cloned brain, so
// tools/tier-placement-lint.js classifies this file [requires-heavy-module]. It was written under
// tests/ and moved here (same basename, requires re-rooted) rather than baselined.
//
// MERGED FILE (test-file-count ceiling): the former tests-integration/coding-catalog-purpose.test.js
// suite — the GET /api/models/coding-catalog?purpose=… option source — now lives below under its own
// "coding-catalog?purpose=" heading. Its fixtures share this
// file's brain plumbing (`dispatch`/`get`, one `withBrain` with a per-suite `seed`); each test kept
// its own name and assertions.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Readable } = require('node:stream');

const brain = require('../brain');
const { handleModelAdminApi } = require('../http/model-admin');
const { cloneDb } = require('../tests/helpers/temp-brain-db');
const identityStore = require('../brain/model-identity-store');
const { resolveRoleModel } = require('../llm/model-roles');
const { resolveModelChoice, purposeForDefaultTask, rankOptionsForPurpose, listPurposes } = require('../llm/model-choice');
const { buildIdentityRankInputs } = require('../llm/identity-rank-inputs');
const { rankRoutesForIdentity } = require('../llm/route-rank');
const { resolveModelPinStrict } = require('../llm/background-model-pin');
const { providerModelKey } = require('../llm/provider-health-state');

const IDENTITY = 'acme/widget';
const DIRECT_REGISTRY = 'anth-direct:claude-sonnet-4-6';
const KV_MODEL = 'claude-haiku-4-5';
// Constants carried by the merged coding-catalog suite (see the section at the foot of this file).
const OTHER_IDENTITY = 'other/thing';

function makeRes() {
  let done;
  const promise = new Promise((resolve) => { done = resolve; });
  return {
    statusCode: 200,
    body: '',
    promise,
    writeHead(status) { this.statusCode = status; },
    end(chunk) { if (chunk) this.body += chunk.toString(); done(); },
  };
}

async function dispatch(method, pathname, body) {
  const req = Readable.from([Buffer.from(JSON.stringify(body || {}))]);
  req.method = method;
  req.headers = { 'content-type': 'application/json' };
  const res = makeRes();
  await handleModelAdminApi(req, res, new URL(`http://localhost${pathname}`));
  await res.promise;
  return { status: res.statusCode, body: JSON.parse(res.body || '{}') };
}

// The PRE-114 shape of `model_defaults`, rebuilt on demand. Migration 114 is real now, so every
// brain this file opens already has the two columns; this is the only way left to open one that has
// not walked the ladder, and it is what the PUT's schema guard must refuse instead of surfacing a
// raw SQLite "no such column". A full rebuild (not ALTER … DROP COLUMN) keeps this independent of
// the bundled SQLite version, and the table it creates is byte-for-byte brain/schema.js's pre-114
// createTables() text.
function stripChoiceColumns(db) {
  db.exec(`
    CREATE TABLE model_defaults_pre114 (
      task_type TEXT PRIMARY KEY,
      model_registry_id TEXT REFERENCES model_registry(id),
      strategy TEXT DEFAULT 'single',
      quorum_size INTEGER DEFAULT 1,
      updated_at TEXT DEFAULT (datetime('now'))
    );
    INSERT INTO model_defaults_pre114 (task_type, model_registry_id, strategy, quorum_size, updated_at)
      SELECT task_type, model_registry_id, strategy, quorum_size, updated_at FROM model_defaults;
    DROP TABLE model_defaults;
    ALTER TABLE model_defaults_pre114 RENAME TO model_defaults;
  `);
}

// One non-local (paid-looking) route under one identity, written through the product's own writers.
function seed() {
  brain.upsertModelProvider({ id: 'anth-direct', name: 'Acme Direct', type: 'anthropic', baseUrl: 'https://api.anthropic.test', apiKeyEncrypted: 'unit-direct-key', enabled: 1 });
  brain.upsertModelRegistryEntry({ id: DIRECT_REGISTRY, providerId: 'anth-direct', modelId: 'claude-sonnet-4-6', displayName: 'Claude Sonnet 4.6', capabilities: ['code'], enabled: 1 });
  const db = brain.getDb();
  identityStore.upsertIdentity(db, { identityId: IDENTITY, maker: 'acme', family: 'widget', version: '1', displayName: 'Acme Widget' });
  identityStore.upsertMapRow(db, { registryId: DIRECT_REGISTRY, identityId: IDENTITY, grammar: 'acme/widget', confidence: 1, status: 'confirmed' });
  // Today's fallback source, so "the row is gone / unresolvable" has something to answer with.
  brain.setKv('memda_provider', 'anthropic');
  brain.setKv('memda_model', KV_MODEL);
}

// `choiceColumns: false` opens the same brain with migration 114's columns stripped again.
// `seed` selects the fixture: this file's own `seed` (the stored-choice half) or `seedCatalog`
// (the merged coding-catalog suite at the foot of this file).
async function withBrain(run, { choiceColumns = true, seed: seedFn = seed } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-model-roles-auto-'));
  brain.closeDb(true);
  cloneDb(dir, { name: 'brain.db', brainModule: brain });
  try {
    seedFn();
    if (!choiceColumns) stripChoiceColumns(brain.getDb());
    return await run();
  } finally {
    brain.closeDb(true);
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

// The merged coding-catalog suite's own fixture brain (a third identity plus the gateway provider).
const withCatalogBrain = (run) => withBrain(run, { seed: seedCatalog });

// GET a coding-catalog path through the REAL handler — the merged suite's one-line wrapper over
// `dispatch` (same req/res plumbing, GET with an empty JSON body).
const get = (pathname) => dispatch('GET', pathname);

const rowOf = (taskType) => brain.getModelDefault(taskType);

test('PUT {taskType:chat, identityId, routeMode:auto} is what resolveRoleModel({role:chat}) then resolves', () => withBrain(async () => {
  const put = await dispatch('PUT', '/api/models/defaults', { taskType: 'chat', identityId: IDENTITY, routeMode: 'auto' });
  assert.equal(put.status, 200, JSON.stringify(put.body));
  const row = rowOf('chat');
  assert.equal(row.route_mode, 'auto');
  assert.equal(row.identity_id, IDENTITY);
  assert.equal(row.model_registry_id, null, 'an auto row names no fixed registry id');
  assert.equal(put.body.route_mode, 'auto', 'the response carries the saved row');

  const resolved = resolveRoleModel(brain, { role: 'chat' });
  const engine = resolveModelChoice({ identity_id: IDENTITY, route: 'auto' }, purposeForDefaultTask('chat'), buildIdentityRankInputs(brain));
  assert.equal(resolved.source, 'role', 'the chat role row answered, not the KV fallback');
  assert.equal(resolved.stale, false);
  assert.equal(resolved.registryId, engine.registry_id);
  assert.equal(resolved.model, engine.model);
  assert.equal(resolved.providerId, engine.route);
  assert.equal(resolved.providerType, 'anthropic');
  assert.equal(resolved.registryId, DIRECT_REGISTRY, 'the fixture identity has exactly one route');
  // The return shape is unchanged: exactly these keys, no route_mode/identity_id leak.
  assert.deepEqual(Object.keys(resolved).sort(), ['model', 'providerId', 'providerType', 'registryId', 'role', 'source', 'stale']);
}));

test('with the row deleted the role is unset — no KV/provider fallback is invented', () => withBrain(async () => {
  const put = await dispatch('PUT', '/api/models/defaults', { taskType: 'chat', identityId: IDENTITY, routeMode: 'auto' });
  assert.equal(put.status, 200);
  assert.equal(resolveRoleModel(brain, { role: 'chat' }).source, 'role');
  brain.getDb().prepare("DELETE FROM model_defaults WHERE task_type = 'chat'").run();
  const unset = resolveRoleModel(brain, { role: 'chat' });
  assert.equal(unset.source, 'unset');
  assert.equal(unset.model, null);
  assert.equal(unset.registryId, null);
  assert.equal(unset.providerId, null);
  assert.equal(unset.providerType, null);
  assert.equal(unset.stale, false);
}));

test('a pinned row is still written and resolved the way it was', () => withBrain(async () => {
  const put = await dispatch('PUT', '/api/models/defaults', { taskType: 'chat', modelRegistryId: DIRECT_REGISTRY });
  assert.equal(put.status, 200, JSON.stringify(put.body));
  const row = rowOf('chat');
  assert.equal(row.route_mode, 'pinned', 'the column default keeps today’s meaning');
  assert.equal(row.model_registry_id, DIRECT_REGISTRY);
  assert.equal(row.identity_id, IDENTITY, 'the write back-fills the identity the registry id maps to');
  const resolved = resolveRoleModel(brain, { role: 'chat' });
  assert.equal(resolved.source, 'role');
  assert.equal(resolved.registryId, DIRECT_REGISTRY);
  assert.equal(resolved.model, 'claude-sonnet-4-6');
}));

test('an auto row the engine cannot resolve is stale and never a silently different route', () => withBrain(async () => {
  // No identity row at all for this id: identity_unknown, so the row has no route to serve.
  brain.getDb().prepare("INSERT INTO model_defaults (task_type, route_mode, identity_id, updated_at) VALUES ('chat', 'auto', 'nobody/knows', datetime('now'))").run();
  const resolved = resolveRoleModel(brain, { role: 'chat' });
  assert.equal(resolved.source, 'unset', 'a stale auto row falls through to the unset refusal, never a different route');
  assert.equal(resolved.stale, true, 'and says so, exactly as a stale pinned row does');
  assert.equal(resolved.model, null);
}));

test('the PUT refusals are the existing vocabulary plus identity_required', () => withBrain(async () => {
  const cases = [
    [{ taskType: 'chat', routeMode: 'auto' }, 400, 'identity_required'],
    [{ taskType: 'chat', identityId: IDENTITY, routeMode: 'sideways' }, 400, 'unknown_route_mode'],
    [{ taskType: 'nope', modelRegistryId: DIRECT_REGISTRY }, 400, 'unknown_task'],
    [{ taskType: 'delegated_worker', modelRegistryId: DIRECT_REGISTRY }, 400, 'task_retired'],
  ];
  for (const [body, status, error] of cases) {
    const res = await dispatch('PUT', '/api/models/defaults', body);
    assert.equal(res.status, status, JSON.stringify(body));
    assert.equal(res.body.error, error, JSON.stringify(body));
  }
  // An unknown identity is the resolver's own answer, carried through as a 400 body.
  const unknownIdentity = await dispatch('PUT', '/api/models/defaults', { taskType: 'chat', identityId: 'nobody/knows', routeMode: 'auto' });
  assert.equal(unknownIdentity.status, 400);
  assert.equal(unknownIdentity.body.code, 'identity_unknown');
}));

test('the paid-route ack rule is kept for the model_identity auto row and NOT extended to other tasks', () => withBrain(async () => {
  const auto = { identityId: IDENTITY, routeMode: 'auto' };
  const chat = await dispatch('PUT', '/api/models/defaults', { taskType: 'chat', ...auto });
  assert.equal(chat.status, 200, 'a chat auto row never asked for an acknowledgement');
  const gated = await dispatch('PUT', '/api/models/defaults', { taskType: 'model_identity', ...auto });
  assert.equal(gated.status, 409, JSON.stringify(gated.body));
  assert.equal(gated.body.error, 'paid_route_needs_ack');
  assert.equal(gated.body.provider_id, 'anth-direct', 'the ack names the route the ENGINE chose');
  const acked = await dispatch('PUT', '/api/models/defaults', { taskType: 'model_identity', ...auto, acknowledge_paid: true });
  assert.equal(acked.status, 200, JSON.stringify(acked.body));
  assert.equal(rowOf('model_identity').route_mode, 'auto');
}));

test('a brain without migration 114 refuses the write with the migration named (no raw SQL error)', () => withBrain(async () => {
  const res = await dispatch('PUT', '/api/models/defaults', { taskType: 'chat', identityId: IDENTITY, routeMode: 'auto' });
  assert.equal(res.status, 500);
  assert.equal(res.body.error, 'model_defaults_choice_schema_missing');
  assert.match(res.body.hint, /114/);
  // The legacy body is NOT affected by that migration and must keep working there — probing
  // unconditionally turned every legacy write into this same 500 (caught by
  // tests-integration/model-providers-ca.test.js).
  const legacy = await dispatch('PUT', '/api/models/defaults', { taskType: 'coding', modelRegistryId: DIRECT_REGISTRY });
  assert.equal(legacy.status, 200, JSON.stringify(legacy.body));
  assert.equal(rowOf('coding').model_registry_id, DIRECT_REGISTRY);
}, { choiceColumns: false }));

test('migration 114 back-fills identity_id for a mapped row, leaves an unmapped one NULL, and route_mode is pinned for both', () => withBrain(async () => {
  const { ensureModelDefaultsChoiceSchema } = require('../brain/model-defaults-choice-schema');
  const db = brain.getDb();
  // A second registry route with NO model_identity_map row: the unmapped case.
  brain.upsertModelRegistryEntry({ id: 'anth-direct:orphan-1', providerId: 'anth-direct', modelId: 'orphan-1', displayName: 'Orphan 1', capabilities: ['code'], enabled: 1 });
  // Walk back to the pre-114 shape, then write the two legacy rows the way a pre-114 brain had them.
  stripChoiceColumns(db);
  db.prepare("INSERT INTO model_defaults (task_type, model_registry_id) VALUES ('coding', ?)").run(DIRECT_REGISTRY);
  db.prepare("INSERT INTO model_defaults (task_type, model_registry_id) VALUES ('background', 'anth-direct:orphan-1')").run();

  ensureModelDefaultsChoiceSchema(db);

  const coding = rowOf('coding');
  assert.equal(coding.identity_id, IDENTITY, 'the mapped row gains the identity its registry id maps to');
  assert.equal(coding.route_mode, 'pinned');
  const background = rowOf('background');
  assert.equal(background.identity_id, null, 'a registry id with no mapping row stays NULL — never an invented identity');
  assert.equal(background.route_mode, 'pinned');
  // No identity is ever written for a row that named no registry id at all.
  db.prepare("INSERT INTO model_defaults (task_type, model_registry_id) VALUES ('chat', NULL)").run();
  ensureModelDefaultsChoiceSchema(db);
  assert.equal(rowOf('chat').identity_id, null);
  assert.equal(rowOf('chat').route_mode, 'pinned');
}));

test('re-running migration 114 changes nothing (idempotent), and a fresh brain is at the ladder tail (>= 114)', () => withBrain(async () => {
  const { ensureModelDefaultsChoiceSchema, MIGRATIONS } = require('../brain/model-defaults-choice-schema');
  assert.equal(typeof MIGRATIONS[114], 'function', 'the module owns the ladder step');
  assert.equal(MIGRATIONS[114], ensureModelDefaultsChoiceSchema);
  const db = brain.getDb();
  // The fixture brain was opened by the product's own initDb, so the ladder ran to its target.
  // Migration 114 (model-defaults-choice) is no longer the tail — the tail advances with each new
  // rung (116 today) — so assert the brain reached the ladder's own SCHEMA_VERSION, not a literal.
  assert.equal(db.pragma('user_version', { simple: true }), brain.SCHEMA_VERSION);
  assert.ok(brain.SCHEMA_VERSION >= 114);
  const columns = () => db.prepare('PRAGMA table_info(model_defaults)').all().map((c) => `${c.name}:${c.type}:${c.dflt_value}:${c.notnull}`);
  const sqlOf = () => db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'model_defaults'").get().sql;
  const before = { columns: columns(), sql: sqlOf(), rows: db.prepare('SELECT * FROM model_defaults ORDER BY task_type').all() };
  ensureModelDefaultsChoiceSchema(db);
  ensureModelDefaultsChoiceSchema(db);
  assert.deepEqual(columns(), before.columns, 'no column is added twice');
  assert.equal(sqlOf(), before.sql, 'the stored table text is unchanged by a re-run');
  assert.deepEqual(db.prepare('SELECT * FROM model_defaults ORDER BY task_type').all(), before.rows);
}));

test('POST /api/models/choice/resolve is the engine’s HTTP face', () => withBrain(async () => {
  const ok = await dispatch('POST', '/api/models/choice/resolve', { purpose: 'delegate:claude', identity_id: IDENTITY, route: 'auto' });
  assert.equal(ok.status, 200);
  assert.equal(ok.body.ok, true);
  assert.equal(ok.body.registry_id, DIRECT_REGISTRY);
  const engine = resolveModelChoice({ identity_id: IDENTITY, route: 'auto' }, 'delegate:claude', buildIdentityRankInputs(brain));
  assert.deepEqual(ok.body, engine, 'byte-for-byte the resolver’s own answer');

  const pinned = await dispatch('POST', '/api/models/choice/resolve', { purpose: 'delegate:claude', identity_id: IDENTITY, route: DIRECT_REGISTRY });
  assert.equal(pinned.status, 200);
  assert.equal(pinned.body.source, 'pinned');

  const missingPurpose = await dispatch('POST', '/api/models/choice/resolve', { identity_id: IDENTITY });
  assert.equal(missingPurpose.status, 400);
  assert.equal(missingPurpose.body.error, 'purpose_required');
  assert.ok(missingPurpose.body.purposes.includes('delegate:claude'));
  const missingIdentity = await dispatch('POST', '/api/models/choice/resolve', { purpose: 'delegate:claude' });
  assert.equal(missingIdentity.status, 400);
  assert.equal(missingIdentity.body.error, 'identity_id_required');
  const badPurpose = await dispatch('POST', '/api/models/choice/resolve', { purpose: 'nope', identity_id: IDENTITY });
  assert.equal(badPurpose.status, 400);
  assert.equal(badPurpose.body.error, 'unknown_purpose');
  // A refusal the engine owns is a legitimate 200: the caller asked a question and got its answer.
  const unknownIdentity = await dispatch('POST', '/api/models/choice/resolve', { purpose: 'delegate:claude', identity_id: 'nobody/knows' });
  assert.equal(unknownIdentity.status, 200);
  assert.equal(unknownIdentity.body.code, 'identity_unknown');
}));

test('GET /api/models/roles reports the auto row through the same resolver', () => withBrain(async () => {
  const put = await dispatch('PUT', '/api/models/defaults', { taskType: 'chat', identityId: IDENTITY, routeMode: 'auto' });
  assert.equal(put.status, 200);
  const res = await dispatch('GET', '/api/models/roles');
  assert.equal(res.status, 200);
  const chat = res.body.roles.find((r) => r.role === 'chat');
  assert.equal(chat.source, 'role');
  assert.equal(chat.registry_id, DIRECT_REGISTRY);
  assert.equal(chat.model_id, 'claude-sonnet-4-6');
  assert.equal(chat.provider_id, 'anth-direct');
  // The stored-choice columns ride along on the role row so a settings field can
  // pre-select what is actually stored, instead of re-deriving it from the resolved model.
  assert.equal(chat.identity_id, IDENTITY);
  assert.equal(chat.route_mode, 'auto');
  // …and on a task row, together with the row's own legacy registry id (a pinned row reports
  // `pinned` + the identity its registry id maps to, which is what migration 114 back-filled).
  const taskName = (res.body.roles.find((r) => r.role === 'background')?.tasks || [])[0]?.task;
  assert.ok(taskName, 'the background role lists its tasks');
  const pinnedPut = await dispatch('PUT', '/api/models/defaults', { taskType: taskName, modelRegistryId: DIRECT_REGISTRY });
  assert.equal(pinnedPut.status, 200, JSON.stringify(pinnedPut.body));
  const after = await dispatch('GET', '/api/models/roles');
  const taskRow = (after.body.roles.find((r) => r.role === 'background')?.tasks || []).find((t) => t.task === taskName);
  assert.ok(taskRow, 'the task is listed under its role');
  assert.equal(taskRow.override_registry_id, DIRECT_REGISTRY);
  assert.equal(taskRow.route_mode, 'pinned', 'a legacy pinned row reports pinned');
  assert.equal(taskRow.identity_id, IDENTITY, 'a pinned row still reports the identity its registry id maps to');
}));

// The other half: on a brain that has NOT walked migration 114 the two keys are simply absent —
// the read never throws and never invents a stored choice for a row that has none.
test('GET /api/models/roles omits the choice columns on a pre-114 brain instead of throwing', () => withBrain(async () => {
  const res = await dispatch('GET', '/api/models/roles');
  assert.equal(res.status, 200, JSON.stringify(res.body));
  for (const role of res.body.roles) {
    assert.equal(Object.prototype.hasOwnProperty.call(role, 'identity_id'), false, `${role.role} has no identity_id`);
    assert.equal(Object.prototype.hasOwnProperty.call(role, 'route_mode'), false, `${role.role} has no route_mode`);
    for (const task of role.tasks) {
      assert.equal(Object.prototype.hasOwnProperty.call(task, 'identity_id'), false);
      assert.equal(Object.prototype.hasOwnProperty.call(task, 'route_mode'), false);
    }
  }
}, { choiceColumns: false }));

// ---------------------------------------------------------------------------
// The STRICT pin
// resolves an `auto` row through the ONE engine too, so the name-check job follows the same route
// decision as every other caller -- and the failover reason is the engine's own.
// ---------------------------------------------------------------------------

const GATEWAY_REGISTRY = 'gw-portkey:deepseek-v4-pro';

// A second (gateway) route on the SAME identity: the engine's own next-ranked fallback, written
// through the product's own writers. `seed()` keeps the one-route identity the earlier tests
// pin, so the extra route is added per-test.
function seedGatewayRoute() {
  brain.upsertModelProvider({ id: 'gw-portkey', name: 'Acme via Portkey', type: 'deepseek', baseUrl: 'https://api.portkey.ai/v1', apiKeyEncrypted: 'unit-portkey-key', enabled: 1 });
  brain.upsertModelRegistryEntry({ id: GATEWAY_REGISTRY, providerId: 'gw-portkey', modelId: 'deepseek-v4-pro', displayName: 'DeepSeek v4 Pro', capabilities: ['code'], enabled: 1 });
  identityStore.upsertMapRow(brain.getDb(), { registryId: GATEWAY_REGISTRY, identityId: IDENTITY, grammar: 'acme/widget', confidence: 1, status: 'confirmed' });
}

// The engine's answer for this brain, under the purpose the task name implies -- what the pin must
// equal (never a second opinion).
function engineAnswer(taskType) {
  return resolveModelChoice({ identity_id: IDENTITY, route: 'auto' }, purposeForDefaultTask(taskType), buildIdentityRankInputs(brain));
}

// An OPEN circuit in the product's own store, keyed by the provider row + wire model.
function openCircuit() {
  brain.setKv('provider_model_circuit_breakers', JSON.stringify({
    [providerModelKey('anth-direct', 'claude-sonnet-4-6')]: {
      state: 'open', provider: 'anthropic', route_id: 'anth-direct', model: 'claude-sonnet-4-6',
      reason: 'high_error_rate', failures: 5, total: 5, error_rate: 1,
      next_probe_at: new Date(Date.now() + 90_000).toISOString(),
    },
  }));
}

test('an auto row resolves through the engine, and an open circuit moves it to the next ranked route with the engine’s own reason', () => withBrain(async () => {
  seedGatewayRoute();
  const put = await dispatch('PUT', '/api/models/defaults', { taskType: 'model_identity', identityId: IDENTITY, routeMode: 'auto', acknowledge_paid: true });
  assert.equal(put.status, 200, JSON.stringify(put.body));

  // (1) No circuit open: the pin IS the engine's answer -- same route, same model, same registry row.
  const engine = engineAnswer('model_identity');
  assert.equal(engine.ok, true);
  assert.equal(engine.registry_id, DIRECT_REGISTRY, 'the fixture prefers the direct route while it is healthy');
  const pin = resolveModelPinStrict(brain, { taskType: 'model_identity' });
  assert.equal(pin.model, engine.model);
  assert.equal(pin.providerId, engine.route);
  assert.equal(pin.registryId, engine.registry_id);
  assert.equal(pin.providerType, 'anthropic', 'the provider row the engine chose decides the client type');
  assert.equal(pin.source, 'auto', 'the pin says which resolution path produced it');
  assert.equal(pin.identityId, IDENTITY);
  assert.equal(pin.reason, '', 'no failover: the preferred route was chosen');
  assert.equal(pin.providerRow.id, 'anth-direct', 'the strict caller gets the provider ROW, not just its id');

  // (2) The preferred route's circuit is open: the engine fails over, and the pin follows it.
  openCircuit();
  const failedOver = engineAnswer('model_identity');
  assert.equal(failedOver.registry_id, GATEWAY_REGISTRY, 'the next ranked route is chosen');
  assert.equal(failedOver.excluded.find((e) => e.registry_id === DIRECT_REGISTRY).reason, 'circuit_open', 'the preferred route is excluded for the open circuit');
  const moved = resolveModelPinStrict(brain, { taskType: 'model_identity' });
  assert.equal(moved.registryId, GATEWAY_REGISTRY, 'the job runs on the next ranked route, never skipped');
  assert.equal(moved.providerId, 'gw-portkey');
  assert.equal(moved.model, 'deepseek-v4-pro');
  assert.equal(moved.providerType, 'deepseek');
  assert.equal(moved.providerRow.id, 'gw-portkey');
  // The route ledger's reason: route-rank.js writes `auto-failover-from:<provider_id>` for exactly
  // this case (the same string the delegate path records as `chosen_reason`), and the pin carries it
  // so its caller records WHY the job left the preferred route.
  assert.equal(moved.reason, `auto-failover-from:anth-direct`);
  assert.equal(moved.reason, failedOver.chosen.reason, 'the pin never invents a reason of its own');
  assert.match(moved.reason, /^auto-failover-from:/);
}));

test('an auto row the engine cannot serve is still NO pin — never a silently different route', () => withBrain(async () => {
  seedGatewayRoute();
  // An identity with no route rows at all (identity_unknown) and an auto row with no identity.
  const db = brain.getDb();
  const autoRow = (taskType, identityId) => db.prepare(
    `INSERT INTO model_defaults (task_type, route_mode, identity_id, updated_at) VALUES (?, 'auto', ?, datetime('now'))
       ON CONFLICT(task_type) DO UPDATE SET route_mode = 'auto', identity_id = excluded.identity_id, model_registry_id = NULL`
  ).run(taskType, identityId);
  autoRow('model_identity', 'nobody/knows');
  assert.equal(resolveModelPinStrict(brain, { taskType: 'model_identity' }), null);
  autoRow('boot-check', null);
  assert.equal(resolveModelPinStrict(brain, { taskType: 'boot-check' }), null);
  // ... and with EVERY route's circuit open, the engine has nothing to choose: still no pin.
  openCircuit();
  brain.setKv('provider_model_circuit_breakers', JSON.stringify({
    [providerModelKey('anth-direct', 'claude-sonnet-4-6')]: { state: 'open', provider: 'anthropic', route_id: 'anth-direct', model: 'claude-sonnet-4-6', reason: 'high_error_rate', failures: 5, total: 5, error_rate: 1, next_probe_at: new Date(Date.now() + 90_000).toISOString() },
    [providerModelKey('gw-portkey', 'deepseek-v4-pro')]: { state: 'open', provider: 'deepseek', route_id: 'gw-portkey', model: 'deepseek-v4-pro', reason: 'high_error_rate', failures: 5, total: 5, error_rate: 1, next_probe_at: new Date(Date.now() + 90_000).toISOString() },
  }));
  autoRow('model_identity', IDENTITY);
  assert.equal(resolveModelPinStrict(brain, { taskType: 'model_identity' }), null, 'no servable route means no pin, never a tier default');
}));

test('a PINNED row keeps the strict pin semantics byte-for-byte (the auto fields are auto-only)', () => withBrain(async () => {
  const put = await dispatch('PUT', '/api/models/defaults', { taskType: 'model_identity', modelRegistryId: DIRECT_REGISTRY, acknowledge_paid: true });
  assert.equal(put.status, 200, JSON.stringify(put.body));
  const pin = resolveModelPinStrict(brain, { taskType: 'model_identity' });
  assert.equal(pin.model, 'claude-sonnet-4-6');
  assert.equal(pin.providerId, 'anth-direct');
  assert.equal(pin.providerType, 'anthropic');
  assert.equal(pin.registryId, DIRECT_REGISTRY);
  assert.deepEqual(Object.keys(pin).sort(), ['model', 'providerId', 'providerRow', 'providerType', 'registryId'], 'a pinned row is resolved the way it always was; the engine never sees it');
  // A pinned row the engine does not even know about (no identity) is still a pin: the strict
  // branch is exactly the pre-change code path.
  brain.getDb().prepare("INSERT INTO model_defaults (task_type, route_mode, identity_id, model_registry_id, updated_at) VALUES ('boot-check', 'pinned', NULL, ?, datetime('now'))").run(DIRECT_REGISTRY);
  assert.equal(resolveModelPinStrict(brain, { taskType: 'boot-check' }).registryId, DIRECT_REGISTRY);
}));

// ===========================================================================
// The model-defaults read surfaces:
// the `follows_task` marker on the two model_defaults READ
// surfaces, and the migration-118 ladder registration. The writer half (the fan-out transaction, the
// marker clear, the back-fill, the 50-step meta-test and the rollback test) lives in the sibling
// unit file tests/model-roles-no-default.test.js; this section pins what the API reports.
// ===========================================================================

// The PRE-118 shape of `model_defaults`: migration 114's two columns are there, `follows_task` is
// not. Rebuilt rather than ALTER ... DROP COLUMN, like `stripChoiceColumns` above, so this does not
// depend on the bundled SQLite version.
function stripFollowColumn(db) {
  db.exec(`
    CREATE TABLE model_defaults_pre118 (
      task_type TEXT PRIMARY KEY,
      model_registry_id TEXT REFERENCES model_registry(id),
      strategy TEXT DEFAULT 'single',
      quorum_size INTEGER DEFAULT 1,
      updated_at TEXT DEFAULT (datetime('now')),
      identity_id TEXT NULL,
      route_mode TEXT NOT NULL DEFAULT 'pinned'
    );
    INSERT INTO model_defaults_pre118 (task_type, model_registry_id, strategy, quorum_size, updated_at, identity_id, route_mode)
      SELECT task_type, model_registry_id, strategy, quorum_size, updated_at, identity_id, route_mode FROM model_defaults;
    DROP TABLE model_defaults;
    ALTER TABLE model_defaults_pre118 RENAME TO model_defaults;
  `);
}

test('the ladder tail is migration 118, and the release contract covers it', () => {
  const { MIGRATIONS } = require('../brain/migrations.js')({});
  assert.equal(typeof MIGRATIONS[118], 'function', 'the follow marker step is registered at 118');
  assert.equal(require('@memda/shared/release-contract').releaseSchemaContract().targets.memda, brain.SCHEMA_VERSION,
    'SCHEMA_VERSION is the canonical ladder top');
  assert.ok(brain.SCHEMA_VERSION >= 118);
});

test('both model_defaults read surfaces carry follows_task', () => withBrain(async () => {
  const chat = await dispatch('PUT', '/api/models/defaults', { taskType: 'chat', modelRegistryId: DIRECT_REGISTRY });
  assert.equal(chat.status, 200, JSON.stringify(chat.body));
  const put = await dispatch('PUT', '/api/models/defaults', { taskType: 'coding', followsTask: 'chat' });
  assert.equal(put.status, 200, JSON.stringify(put.body));
  assert.equal(put.body.follows_task, 'chat');

  const roles = await dispatch('GET', '/api/models/roles');
  assert.equal(roles.status, 200);
  assert.equal(roles.body.roles.find((r) => r.role === 'coding').follows_task, 'chat', 'the follower role entry says so');
  // A stored row that is its own choice reports null rather than omitting the key — the marker is a
  // value, not an absence. (A role with NO row reports neither, exactly like identity_id/route_mode.)
  assert.equal(roles.body.roles.find((r) => r.role === 'chat').follows_task, null);

  const defaults = await dispatch('GET', '/api/models/defaults');
  assert.equal(defaults.status, 200);
  assert.ok(defaults.body.defaults.every((d) => Object.prototype.hasOwnProperty.call(d, 'follows_task')), 'every row carries the key');
  assert.equal(defaults.body.defaults.find((d) => d.task_type === 'coding').follows_task, 'chat');

  // The next chat write moves the follower, and the two surfaces agree about it.
  await dispatch('PUT', '/api/models/defaults', { taskType: 'chat', identityId: IDENTITY, routeMode: 'auto' });
  const after = await dispatch('GET', '/api/models/defaults');
  const codingRow = after.body.defaults.find((d) => d.task_type === 'coding');
  const chatRow = after.body.defaults.find((d) => d.task_type === 'chat');
  assert.equal(codingRow.follows_task, 'chat');
  assert.equal(codingRow.route_mode, 'auto');
  assert.equal(codingRow.identity_id, chatRow.identity_id, 'the follower holds the leader’s choice');
}));

test('a brain that has not walked migration 118 reports no follows_task key at all', () => withBrain(async () => {
  stripFollowColumn(brain.getDb());
  const roles = await dispatch('GET', '/api/models/roles');
  assert.equal(roles.status, 200, JSON.stringify(roles.body));
  for (const role of roles.body.roles) {
    assert.equal(Object.prototype.hasOwnProperty.call(role, 'follows_task'), false, `${role.role} has no follows_task`);
    for (const task of role.tasks) {
      assert.equal(Object.prototype.hasOwnProperty.call(task, 'follows_task'), false);
    }
  }
  const defaults = await dispatch('GET', '/api/models/defaults');
  assert.equal(defaults.status, 200);
  for (const row of defaults.body.defaults) {
    assert.equal(Object.prototype.hasOwnProperty.call(row, 'follows_task'), false, `${row.task_type} has no follows_task`);
  }
  // A follow write on that brain is refused plainly, naming the migration — never a raw SQL error,
  // and never a silent write to a table that has no marker column.
  const res = await dispatch('PUT', '/api/models/defaults', { taskType: 'coding', followsTask: 'chat' });
  assert.equal(res.status, 500);
  assert.equal(res.body.error, 'model_defaults_follow_schema_missing');
  assert.match(res.body.hint, /118/);
}));

// ===========================================================================
// coding-catalog?purpose=… — the one option source
// GET /api/models/coding-catalog?purpose=… drives the REAL handler against a REAL brain
// (tests/helpers/temp-brain-db.js, the same fixture the e2e model-admin suite uses) so the purpose
// block is proved end to end: the handler's own parse, the snapshot key the page token rides on, and
// the ctx builder (llm/identity-rank-inputs.js) that llm/model-choice.js ranks through.
//
// The no-purpose case (the base response), the catalog's choice being the resolver's answer (one
// engine), and an open circuit excluded with its retry time so the next route is chosen — all
// live here; the engine's own contract is in tests/route-rank-policy.test.js.
//
// Merged here from tests-integration/coding-catalog-purpose.test.js (test-file-count ceiling); the
// suite keeps its own fixture selection (`seedCatalog`) over this file's shared brain plumbing.
// ===========================================================================

// The fixture: one identity with a direct row and a gateway row, one route on a second identity
// (so a page token has somewhere to point), all written through the product's own writers.
function seedCatalog() {
  brain.upsertModelProvider({ id: 'anth-direct', name: 'Acme Direct', type: 'anthropic', baseUrl: 'https://api.anthropic.test', apiKeyEncrypted: 'unit-direct-key', enabled: 1 });
  brain.upsertModelProvider({ id: 'gw-portkey', name: 'Acme via Portkey', type: 'deepseek', baseUrl: 'https://api.portkey.ai/v1', apiKeyEncrypted: 'unit-portkey-key', enabled: 1 });
  brain.upsertModelProvider({ id: 'other-direct', name: 'Other Direct', type: 'anthropic', baseUrl: 'https://api.other.test', apiKeyEncrypted: 'unit-other-key', enabled: 1 });
  brain.upsertModelRegistryEntry({ id: DIRECT_REGISTRY, providerId: 'anth-direct', modelId: 'claude-sonnet-4-6', displayName: 'Claude Sonnet 4.6', capabilities: ['code'], enabled: 1 });
  brain.upsertModelRegistryEntry({ id: GATEWAY_REGISTRY, providerId: 'gw-portkey', modelId: 'deepseek-v4-pro', displayName: 'DeepSeek v4 Pro', capabilities: ['code'], enabled: 1 });
  brain.upsertModelRegistryEntry({ id: 'other-direct:other-1', providerId: 'other-direct', modelId: 'other-1', displayName: 'Other 1', capabilities: ['code'], enabled: 1 });
  const db = brain.getDb();
  identityStore.upsertIdentity(db, { identityId: IDENTITY, maker: 'acme', family: 'widget', version: '1', displayName: 'Acme Widget' });
  identityStore.upsertIdentity(db, { identityId: OTHER_IDENTITY, maker: 'other', family: 'thing', version: '1', displayName: 'Other Thing' });
  identityStore.upsertMapRow(db, { registryId: DIRECT_REGISTRY, identityId: IDENTITY, grammar: 'acme/widget', confidence: 1, status: 'confirmed' });
  identityStore.upsertMapRow(db, { registryId: GATEWAY_REGISTRY, identityId: IDENTITY, grammar: 'acme/widget', confidence: 1, status: 'confirmed' });
  identityStore.upsertMapRow(db, { registryId: 'other-direct:other-1', identityId: OTHER_IDENTITY, grammar: 'other/thing', confidence: 1, status: 'confirmed' });
}

const stripped = (body) => ({
  ...body,
  models: body.models.map(({ choice, ...item }) => item), // eslint-disable-line no-unused-vars
});

// The catalog stamps a clock per request (`generated_at`, and each item's `last_seen_at`), so the
// two comparisons below hold those fields fixed: everything ELSE must be identical, which is the
// honest form of "the purpose-less response is the base response" and "a purpose only adds choice".
const normalize = (body) => JSON.parse(JSON.stringify(body, (k, v) => (k === 'generated_at' || k === 'last_seen_at' ? '<clock>' : v)));

test('a purpose-less catalog response carries no choice block and the purpose response differs only by it', () => withCatalogBrain(async () => {
  const base = await get('/api/models/coding-catalog?page_size=500');
  assert.equal(base.status, 200);
  assert.equal(base.body.models.length, 3, 'one catalog item per seeded registry row');
  for (const item of base.body.models) {
    assert.equal(Object.prototype.hasOwnProperty.call(item, 'choice'), false, 'no purpose means no choice key at all');
  }
  const again = await get('/api/models/coding-catalog?page_size=500');
  assert.deepEqual(normalize(again.body), normalize(base.body), 'a purpose-less walk is stable');
  const purpose = await get('/api/models/coding-catalog?page_size=500&purpose=delegate:claude');
  assert.equal(purpose.status, 200);
  assert.deepEqual(normalize(stripped(purpose.body)), normalize(base.body), 'the purpose response IS the base response plus choice');
}));

test('an unknown purpose is a 400 with the purpose table, and the catalog is never built', () => withCatalogBrain(async () => {
  const res = await get('/api/models/coding-catalog?page_size=500&purpose=make_it_up');
  assert.equal(res.status, 400);
  assert.equal(res.body.error, 'unknown_purpose');
  assert.deepEqual(res.body.purposes, listPurposes());
  const blank = await get('/api/models/coding-catalog?page_size=500&purpose=');
  assert.equal(blank.status, 200, 'an empty purpose is the no-purpose case');
  assert.equal(blank.body.models[0].choice, undefined);
}));

test('every item.choice is the same engine the resolver returns (one ranker, one purpose table)', () => withCatalogBrain(async () => {
  const res = await get('/api/models/coding-catalog?page_size=500&purpose=delegate:claude');
  assert.equal(res.status, 200);
  const ctx = buildIdentityRankInputs(brain);
  assert.ok(ctx && Array.isArray(ctx.identityRows) && ctx.identityRows.length >= 3, 'the fixture brain produced projection rows');
  for (const item of res.body.models) {
    assert.equal(item.choice.purpose, 'delegate:claude');
    assert.equal(item.choice.servable, true, `${item.id} is servable in this fixture`);
    // (1) the resolver's answer for the same identity …
    const resolved = resolveModelChoice({ identity_id: item.identity_id, route: 'auto' }, 'delegate:claude', ctx);
    assert.equal(resolved.ok, true);
    assert.equal(item.choice.chosen.route, resolved.route);
    assert.equal(item.choice.chosen.model, resolved.model);
    assert.equal(item.choice.chosen.registry_id, resolved.registry_id);
    // (2) … and the ranker's own answer under the purpose's options.
    const ranked = rankRoutesForIdentity(item.identity_id, ctx.identityRows, rankOptionsForPurpose('delegate:claude'));
    assert.deepEqual(item.choice.chosen, ranked.chosen);
    assert.deepEqual(item.choice.excluded, ranked.excluded);
    assert.deepEqual(item.choice.offers, ranked.offers);
  }
  // The item that carries the direct row chose the direct route (the fixture's preference).
  const acme = res.body.models.find((m) => m.identity_id === IDENTITY);
  assert.equal(acme.choice.chosen.registry_id, DIRECT_REGISTRY);
}));

test('the purpose decides the options — an in-process role keeps a route the worker harness would drop', () => withCatalogBrain(async () => {
  const worker = await get('/api/models/coding-catalog?page_size=500&purpose=delegate:claude');
  const inProcess = await get('/api/models/coding-catalog?page_size=500&purpose=role:coding');
  assert.equal(worker.body.models.length, inProcess.body.models.length);
  const wid = worker.body.models.find((m) => m.identity_id === IDENTITY);
  const iid = inProcess.body.models.find((m) => m.identity_id === IDENTITY);
  assert.equal(wid.choice.servable, true);
  assert.equal(iid.choice.servable, true);
  // Both purposes answer on the same fixture, but through their own opts object.
  assert.notDeepEqual(rankOptionsForPurpose('delegate:claude'), rankOptionsForPurpose('role:coding'));
}));

test('an open circuit on the preferred route is excluded with its retry time; the next route is chosen', () => withCatalogBrain(async () => {
  // The product's own circuit store: an OPEN entry keyed by the provider row + wire model.
  const until = new Date(Date.now() + 90_000).toISOString();
  brain.setKv('provider_model_circuit_breakers', JSON.stringify({
    [providerModelKey('anth-direct', 'claude-sonnet-4-6')]: {
      state: 'open', provider: 'anthropic', route_id: 'anth-direct', model: 'claude-sonnet-4-6',
      reason: 'high_error_rate', failures: 5, total: 5, error_rate: 1, next_probe_at: until,
    },
  }));
  const res = await get('/api/models/coding-catalog?page_size=500&purpose=delegate:claude');
  assert.equal(res.status, 200);
  const acme = res.body.models.find((m) => m.identity_id === IDENTITY);
  assert.equal(acme.choice.chosen.registry_id, GATEWAY_REGISTRY, 'the next surviving route is chosen');
  const excluded = acme.choice.excluded.find((e) => e.registry_id === DIRECT_REGISTRY);
  assert.ok(excluded, 'the circuit-open preferred route is in the item\'s excluded[]');
  assert.equal(excluded.reason, 'circuit_open');
  assert.ok(Number.isFinite(excluded.retry_after_ms) && excluded.retry_after_ms > 0, `retry_after_ms is a positive number (got ${excluded.retry_after_ms})`);
}));

test('the page token is bound to the purpose (a token from another purpose is refused)', () => withCatalogBrain(async () => {
  const first = await get('/api/models/coding-catalog?page_size=1&purpose=delegate:claude');
  assert.equal(first.status, 200);
  assert.ok(first.body.next_page_token, 'the fixture pages');
  const samePurpose = await get(`/api/models/coding-catalog?page_size=1&purpose=delegate:claude&page_token=${encodeURIComponent(first.body.next_page_token)}`);
  assert.equal(samePurpose.status, 200, 'the token slices its own purpose snapshot');
  const otherPurpose = await get(`/api/models/coding-catalog?page_size=1&purpose=role:coding&page_token=${encodeURIComponent(first.body.next_page_token)}`);
  assert.equal(otherPurpose.status, 400);
  assert.equal(otherPurpose.body.code, 'invalid_page_token');
  const noPurpose = await get(`/api/models/coding-catalog?page_size=1&page_token=${encodeURIComponent(first.body.next_page_token)}`);
  assert.equal(noPurpose.status, 400, 'and a purpose-less request cannot slice a purpose walk either');
}));
