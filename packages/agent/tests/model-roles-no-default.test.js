'use strict';

// A Memda role with no usable `model_defaults` row is an
// explicit, recorded refusal — never a silent `memda_provider || 'anthropic'` + tier-model
// default nobody chose.
//
// resolveRoleModel: no role row → { source: 'unset', model: null, … }
// completeForRole: rejects ROLE_UNSET before any client is built, one refused ledger row
// completeForRole: a role row naming a decide-only model rejects ROLE_DECIDE_ONLY, no call
// saveSetupProvider: writes chat/coding/background rows for roles that have none,
//        never overwrites an existing row
//
// Hygiene: temp brain dirs, brain.closeDb(true) before every initDb, no module-top process.env,
// every opened DB closed. Nothing here touches a DB under ~/.memda.

const { test, describe, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const roles = require('../llm/model-roles');
const { completeForRole, resolveRoleModel, RoleModelError } = roles;

// A read-only brain double: never throws, resolves from its own maps.
function fakeBrain({ kv = {}, defaults = {}, registry = {}, providers = {} } = {}) {
  return {
    getKv: (k) => kv[k],
    getModelDefault: (t) => (defaults[t] ? { task_type: t, model_registry_id: defaults[t] } : null),
    getModelRegistryEntry: (id) => registry[id] || null,
    getModelProvider: (id) => providers[id] || null,
  };
}

describe('an unset role resolves to nothing and is refused before any call', () => {
  const clientModule = require('../llm/client');
  const brainWrite = require('../loops/brain-write');
  let origCreate; let origDefault; let origBrainWrite;
  const ledger = [];
  const clientCalls = [];

  before(() => {
    origCreate = clientModule.createClient;
    origDefault = clientModule.getDefaultClient;
    origBrainWrite = brainWrite.brainWrite;
    clientModule.createClient = () => { clientCalls.push('createClient'); return { chat: async () => ({ content: 'x' }) }; };
    clientModule.getDefaultClient = () => { clientCalls.push('getDefaultClient'); return { chat: async () => ({ content: 'x' }) }; };
    brainWrite.brainWrite = async (method, row) => { if (method === 'recordModelUsage') ledger.push(row); };
  });

  after(() => {
    clientModule.createClient = origCreate;
    clientModule.getDefaultClient = origDefault;
    brainWrite.brainWrite = origBrainWrite;
  });

  // kv says anthropic — the exact silent default this removes; it must change nothing.
  const brain = () => fakeBrain({ kv: { memda_provider: 'anthropic' } });

  test('resolveRoleModel with no role row is source unset / model null', () => {
    for (const role of ['chat', 'coding', 'background']) {
      const got = resolveRoleModel(brain(), { role });
      assert.equal(got.source, 'unset', role);
      assert.equal(got.model, null, role);
      assert.equal(got.registryId, null, role);
      assert.equal(got.providerId, null, role);
      assert.equal(got.providerType, null, role);
    }
  });

  test('completeForRole rejects ROLE_UNSET, builds no client, writes one refused row', async () => {
    ledger.length = 0;
    clientCalls.length = 0;
    await assert.rejects(
      completeForRole({ brain: brain(), task: 'knowledge-extraction', messages: [{ role: 'user', content: 'hi' }] }),
      (e) => e instanceof RoleModelError && e.code === 'ROLE_UNSET'
        && e.role === 'background' && e.task === 'knowledge-extraction',
    );
    assert.equal(clientCalls.length, 0, 'no client factory was called');
    assert.equal(ledger.length, 1, 'exactly one ledger row');
    assert.equal(ledger[0].status, 'refused');
    assert.equal(ledger[0].errorType, 'ROLE_UNSET');
    assert.equal(ledger[0].metadata.pinSource, 'unset');
    assert.equal(ledger[0].metadata.role, 'background');
    assert.equal(ledger[0].metadata.taskType, 'knowledge-extraction');
  });

  test('a role row naming a decide-only model rejects ROLE_DECIDE_ONLY, no call', async () => {
    ledger.length = 0;
    clientCalls.length = 0;
    const b = fakeBrain({
      registry: { 'p1:jev': { id: 'p1:jev', provider_id: 'p1', model_id: 'typesafe/jev-1.13', enabled: 1 } },
      providers: { p1: { id: 'p1', type: 'openrouter', enabled: 1 } },
      defaults: { background: 'p1:jev' },
    });
    await assert.rejects(
      completeForRole({ brain: b, task: 'knowledge-extraction', messages: [{ role: 'user', content: 'hi' }] }),
      (e) => e instanceof RoleModelError && e.code === 'ROLE_DECIDE_ONLY'
        && e.role === 'background' && e.model === 'typesafe/jev-1.13',
    );
    assert.equal(clientCalls.length, 0, 'no client factory was called');
    assert.equal(ledger.length, 1, 'exactly one ledger row');
    assert.equal(ledger[0].status, 'refused');
    assert.equal(ledger[0].errorType, 'ROLE_DECIDE_ONLY');
    assert.equal(ledger[0].metadata.pinSource, 'role');
  });
});

describe('saveSetupProvider seeds the role rows, never overwriting', () => {
  // The real brain module, reached through the brain-events seam (the shared fixture requires
  // brain.js, which installs its capabilities) — no literal `require('../brain')`, so this file
  // stays unit-tier; see tests/usage.test.js.
  const { cloneDb } = require('./helpers/temp-brain-db');
  const brain = require('../lib/brain-events').getBrainCapabilities();
  // Adds the fourth role `judge` to setup-role-defaults.js ROLES, so it is seeded too.
  const ROLE_TASKS = ['chat', 'coding', 'background', 'judge'];

  // One fresh cloned brain per test; closeDb before the next initDb, and always reap the dir.
  async function withBrain(run) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-role-defaults-'));
    brain.closeDb(true);
    cloneDb(dir, { name: 'brain.db', brainModule: brain });
    try {
      return await run();
    } finally {
      brain.closeDb(true);
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }

  const MODEL = 'claude-haiku-4-5-20251001';

  test('a brain with no role rows gets all four, naming the chosen model', () => withBrain(() => {
    const roleRows = () => brain.listModelDefaults().filter((r) => ROLE_TASKS.includes(r.task_type));
    assert.deepEqual(roleRows(), [], 'starts with no role default');
    brain.saveSetupProvider({ type: 'anthropic', model: MODEL, setDefault: true, apiKeyEncrypted: 'k' });

    const rows = roleRows();
    assert.deepEqual(rows.map((r) => r.task_type).sort(), ['background', 'chat', 'coding', 'judge']);
    for (const r of rows) {
      assert.equal(r.model_registry_id, `anthropic-default:${MODEL}`, `${r.task_type} names the chosen registry row`);
    }
    // The resolver now answers each role from its own row (not 'unset').
    for (const role of ROLE_TASKS) {
      const got = resolveRoleModel(brain, { role });
      assert.equal(got.source, 'role', role);
      assert.equal(got.model, MODEL, role);
    }
  }));

  test('an existing background row is byte-identical afterwards; chat/coding/judge are created', () => withBrain(() => {
    brain.setModelDefault('background', null);
    const db = brain.getDb();
    const before = db.prepare("SELECT * FROM model_defaults WHERE task_type = 'background'").get();

    brain.saveSetupProvider({ type: 'anthropic', model: MODEL, setDefault: true, apiKeyEncrypted: 'k' });

    const after = db.prepare("SELECT * FROM model_defaults WHERE task_type = 'background'").get();
    assert.deepEqual(after, before, 'the pre-existing background row is byte-identical');
    assert.ok(brain.getModelDefault('chat'), 'chat was created');
    assert.ok(brain.getModelDefault('coding'), 'coding was created');
    assert.ok(brain.getModelDefault('judge'), 'judge was created');
  }));
});

// ===========================================================================
// The stored "Coding follows Chat" relation.
//
//   A fresh brain carries model_defaults.follows_task and is at the ladder tail
//   The migration-118 back-fill: blank coding row -> follower; explicit pick untouched;
//          missing coding row -> inserted as a follower
//   A chat write (pinned / auto / clear) fans out to coding in the SAME transaction
//   An explicit coding pick clears the marker, and a later chat change leaves coding alone
//   Background may not follow chat: 400 follow_not_allowed
//   The resolver is unchanged — it reads coding's own copied row (or refuses)
//   The setup seed writes coding with follows_task='chat'
//
// The PUT cases drive the REAL route handler (http/model-admin's dispatcher), because the fan-out
// and the marker clear live in the route's transaction — a module-level test could not prove
// atomicity. Same brain plumbing as the suite above (the brain-events capabilities seam, so
// this file stays unit-tier) plus this file's own minimal dispatch.
// ===========================================================================

const { Readable } = require('node:stream');
const { cloneDb } = require('./helpers/temp-brain-db');
// The same seam the suite above uses: the real brain module, captured through brain-events at
// load time (no literal `require('../brain')`), so this file stays unit-tier.
const brain = require('../lib/brain-events').getBrainCapabilities();
const { handleModelAdminApi } = require('../http/model-admin');
const identityStore = require('../brain/model-identity-store');
const followDefaults = require('../brain/model-defaults-follow');
const followSchema = require('../brain/model-defaults-choice-schema');
const { resolveModelChoice, purposeForDefaultTask } = require('../llm/model-choice');
const { buildIdentityRankInputs } = require('../llm/identity-rank-inputs');

const IDENTITY_ID = 'acme/widget';
const DIRECT_ID = 'anth-direct:claude-sonnet-4-6';
const OTHER_ID = 'anth-direct:other-1';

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

async function dispatchModelApi(method, pathname, body) {
  const req = Readable.from([Buffer.from(JSON.stringify(body || {}))]);
  req.method = method;
  req.headers = { 'content-type': 'application/json' };
  const res = makeRes();
  await handleModelAdminApi(req, res, new URL(`http://localhost${pathname}`));
  await res.promise;
  return { status: res.statusCode, body: JSON.parse(res.body || '{}') };
}

// The 114 shape of `model_defaults`: what a brain at user_version 117 has. Rebuilt rather than
// ALTER ... DROP COLUMN so the test does not depend on the bundled SQLite version, and so the
// back-fill is proved against a genuine pre-118 table.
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

// The registries + identity the fixture writes through the product's own writers.
function seedModelFixture() {
  brain.upsertModelProvider({ id: 'anth-direct', name: 'Acme Direct', type: 'anthropic', baseUrl: 'https://api.anthropic.test', apiKeyEncrypted: 'unit-direct-key', enabled: 1 });
  brain.upsertModelRegistryEntry({ id: DIRECT_ID, providerId: 'anth-direct', modelId: 'claude-sonnet-4-6', displayName: 'Claude Sonnet 4.6', capabilities: ['code'], enabled: 1 });
  brain.upsertModelRegistryEntry({ id: OTHER_ID, providerId: 'anth-direct', modelId: 'other-1', displayName: 'Other 1', capabilities: ['code'], enabled: 1 });
  identityStore.upsertIdentity(brain.getDb(), { identityId: IDENTITY_ID, maker: 'acme', family: 'widget', version: '1', displayName: 'Acme Widget' });
  identityStore.upsertMapRow(brain.getDb(), { registryId: DIRECT_ID, identityId: IDENTITY_ID, grammar: 'acme/widget', confidence: 1, status: 'confirmed' });
}

async function withFollowBrain(run) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-model-follow-'));
  brain.closeDb(true);
  cloneDb(dir, { name: 'brain.db', brainModule: brain });
  try {
    seedModelFixture();
    return await run();
  } finally {
    brain.closeDb(true);
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

const rowOf = (taskType) => brain.getModelDefault(taskType);
const columnsOf = (row) => ({ model_registry_id: row.model_registry_id, identity_id: row.identity_id, route_mode: row.route_mode });

describe('the follow marker and its migration are registered', () => {
  test('a fresh brain has model_defaults.follows_task and is at the ladder tail', () => withFollowBrain(() => {
    const db = brain.getDb();
    const columns = db.prepare('PRAGMA table_info(model_defaults)').all().map((c) => c.name);
    assert.ok(columns.includes('follows_task'), 'the fresh-install baseline carries the marker column');
    assert.equal(db.pragma('user_version', { simple: true }), brain.SCHEMA_VERSION, 'the brain walked to the ladder tail');
    assert.ok(brain.SCHEMA_VERSION >= 118, `this file registers migration 118 (ladder tail is ${brain.SCHEMA_VERSION})`);
    // A brand-new brain is NOT seeded with a coding row: the setup wizard writes the three role rows
    // and only it can name a model. A blank coding follower at boot would be skipped by that
    // INSERT-only seed and would leave coding unset — the defect this change closes.
    assert.equal(rowOf('coding'), null, 'no role row is invented on a fresh brain');
  }));

  test('the module owns ladder step 118 and its verify-the-actual-state invariant row', () => {
    assert.equal(typeof followSchema.MIGRATIONS[118], 'function');
    assert.equal(followSchema.MIGRATIONS[118], followSchema.ensureModelDefaultsFollowSchema);
    assert.deepEqual(
      followSchema.SCHEMA_INVARIANTS.filter((r) => r.migration === 118),
      [{ migration: 118, table: 'model_defaults', column: 'follows_task' }],
    );
  });
});

describe('the migration-118 back-fill', () => {
  test('a blank coding row on a 117 brain becomes a follower holding chat’s columns', () => withFollowBrain(() => {
    const db = brain.getDb();
    stripFollowColumn(db);
    db.prepare("INSERT INTO model_defaults (task_type, model_registry_id, strategy, quorum_size, updated_at, identity_id, route_mode) VALUES ('chat', NULL, 'single', 1, datetime('now'), ?, 'auto')").run(IDENTITY_ID);
    db.prepare("INSERT INTO model_defaults (task_type, model_registry_id, strategy, quorum_size, updated_at, identity_id, route_mode) VALUES ('coding', NULL, 'single', 1, datetime('now'), NULL, 'pinned')").run();

    followSchema.ensureModelDefaultsFollowSchema(db);

    const coding = rowOf('coding');
    assert.equal(coding.follows_task, 'chat', 'the blank row is now a follower');
    assert.deepEqual(columnsOf(coding), columnsOf(rowOf('chat')), 'chat’s three columns were copied');

    // The resolver answers from coding's OWN stored row — no read-time coding->chat fallback.
    const resolved = resolveRoleModel(brain, { role: 'coding' });
    const engine = resolveModelChoice({ identity_id: IDENTITY_ID, route: 'auto' }, purposeForDefaultTask('coding'), buildIdentityRankInputs(brain));
    assert.equal(resolved.source, 'role');
    assert.equal(resolved.registryId, engine.registry_id);
    assert.equal(resolved.model, engine.model);
    assert.equal(resolved.stale, false);
  }));

  test('an explicit coding pick is never touched and keeps a NULL marker', () => withFollowBrain(() => {
    const db = brain.getDb();
    stripFollowColumn(db);
    db.prepare("INSERT INTO model_defaults (task_type, model_registry_id, strategy, quorum_size, updated_at, identity_id, route_mode) VALUES ('chat', NULL, 'single', 1, datetime('now'), ?, 'auto')").run(IDENTITY_ID);
    db.prepare("INSERT INTO model_defaults (task_type, model_registry_id, strategy, quorum_size, updated_at, identity_id, route_mode) VALUES ('coding', ?, 'single', 1, datetime('now'), NULL, 'pinned')").run(OTHER_ID);
    const before = rowOf('coding');

    followSchema.ensureModelDefaultsFollowSchema(db);

    const after = rowOf('coding');
    assert.equal(after.follows_task, null, 'the user’s own pick is not turned into a follower');
    assert.equal(after.model_registry_id, OTHER_ID);
    assert.equal(after.updated_at, before.updated_at, 'the row is not even rewritten');
  }));

  test('a missing coding row is inserted as a follower naming chat’s choice', () => withFollowBrain(() => {
    const db = brain.getDb();
    stripFollowColumn(db);
    db.prepare("INSERT INTO model_defaults (task_type, model_registry_id, strategy, quorum_size, updated_at, identity_id, route_mode) VALUES ('chat', ?, 'single', 1, datetime('now'), ?, 'pinned')").run(DIRECT_ID, IDENTITY_ID);

    followSchema.ensureModelDefaultsFollowSchema(db);

    const coding = rowOf('coding');
    assert.ok(coding, 'the missing row was created');
    assert.equal(coding.follows_task, 'chat');
    assert.deepEqual(columnsOf(coding), columnsOf(rowOf('chat')));
  }));

  test('with chat itself blank, coding follows it into the unset refusal', () => withFollowBrain(() => {
    const db = brain.getDb();
    stripFollowColumn(db);
    db.prepare("INSERT INTO model_defaults (task_type, model_registry_id, strategy, quorum_size, updated_at, identity_id, route_mode) VALUES ('chat', NULL, 'single', 1, datetime('now'), NULL, 'pinned')").run();
    db.prepare("INSERT INTO model_defaults (task_type, model_registry_id, strategy, quorum_size, updated_at, identity_id, route_mode) VALUES ('coding', NULL, 'single', 1, datetime('now'), NULL, 'pinned')").run();

    followSchema.ensureModelDefaultsFollowSchema(db);

    assert.equal(rowOf('coding').follows_task, 'chat', 'the marker is set even with nothing to copy');
    const resolved = resolveRoleModel(brain, { role: 'coding' });
    assert.equal(resolved.source, 'unset', 'a blank follower is still refused — nothing is invented');
    assert.equal(resolved.model, null);
  }));

  test('re-running the back-fill changes nothing (idempotent, on a fresh and an upgraded brain)', () => withFollowBrain(() => {
    const db = brain.getDb();
    stripFollowColumn(db);
    db.prepare("INSERT INTO model_defaults (task_type, model_registry_id, strategy, quorum_size, updated_at, identity_id, route_mode) VALUES ('chat', ?, 'single', 1, datetime('now'), ?, 'pinned')").run(DIRECT_ID, IDENTITY_ID);
    db.prepare("INSERT INTO model_defaults (task_type, model_registry_id, strategy, quorum_size, updated_at, identity_id, route_mode) VALUES ('coding', NULL, 'single', 1, datetime('now'), NULL, 'pinned')").run();
    followSchema.ensureModelDefaultsFollowSchema(db);

    const snapshot = () => JSON.stringify({
      hash: db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'model_defaults'").get().sql,
      rows: db.prepare('SELECT * FROM model_defaults ORDER BY task_type').all(),
    });
    const first = snapshot();
    followSchema.ensureModelDefaultsFollowSchema(db);
    followSchema.ensureModelDefaultsFollowSchema(db);
    assert.equal(snapshot(), first, 'no column is added twice and no row is rewritten');
  }));
});

describe('the PUT route is the one writer', () => {
  test('a chat write fans out to its followers and says so; pinned, auto and clear each copy', () => withFollowBrain(async () => {
    const follow = await dispatchModelApi('PUT', '/api/models/defaults', { taskType: 'coding', followsTask: 'chat' });
    assert.equal(follow.status, 200, JSON.stringify(follow.body));
    assert.equal(follow.body.follows_task, 'chat');
    assert.equal(follow.body.ok, true);

    // (1) a pinned chat write
    const pinned = await dispatchModelApi('PUT', '/api/models/defaults', { taskType: 'chat', modelRegistryId: DIRECT_ID });
    assert.equal(pinned.status, 200, JSON.stringify(pinned.body));
    assert.deepEqual(pinned.body.followers_updated, ['coding']);
    assert.deepEqual(columnsOf(rowOf('coding')), columnsOf(rowOf('chat')));
    assert.equal(rowOf('coding').model_registry_id, DIRECT_ID);
    assert.equal(rowOf('coding').follows_task, 'chat', 'a copy never clears the marker');

    // (2) an auto chat write: coding copies the identity and the mode, not a resolved registry id
    const auto = await dispatchModelApi('PUT', '/api/models/defaults', { taskType: 'chat', identityId: IDENTITY_ID, routeMode: 'auto' });
    assert.equal(auto.status, 200, JSON.stringify(auto.body));
    assert.deepEqual(auto.body.followers_updated, ['coding']);
    const coding = rowOf('coding');
    assert.equal(coding.route_mode, 'auto');
    assert.equal(coding.identity_id, IDENTITY_ID);
    assert.equal(coding.model_registry_id, null, 'an auto row names no fixed registry id, and neither does its copy');
    assert.deepEqual(columnsOf(coding), columnsOf(rowOf('chat')));

    // (3) a clear: coding is blanked with the marker still set
    const clear = await dispatchModelApi('PUT', '/api/models/defaults', { taskType: 'chat', routeMode: 'pinned', modelRegistryId: null });
    assert.equal(clear.status, 200, JSON.stringify(clear.body));
    assert.deepEqual(clear.body.followers_updated, ['coding']);
    assert.deepEqual(columnsOf(rowOf('coding')), { model_registry_id: null, identity_id: null, route_mode: 'pinned' });
    assert.equal(rowOf('coding').follows_task, 'chat');
    assert.equal(resolveRoleModel(brain, { role: 'coding' }).source, 'unset', 'a blank follower refuses, exactly like a blank row');
  }));

  test('the first chat write creates the missing coding follower', () => withFollowBrain(async () => {
    assert.equal(rowOf('chat'), null, 'no chat row to start');
    assert.equal(rowOf('coding'), null, 'no coding row to start');

    const pinned = await dispatchModelApi('PUT', '/api/models/defaults', { taskType: 'chat', modelRegistryId: DIRECT_ID });
    assert.equal(pinned.status, 200, JSON.stringify(pinned.body));
    assert.ok(pinned.body.followers_updated.includes('coding'), `followers_updated names coding: ${JSON.stringify(pinned.body)}`);

    const coding = rowOf('coding');
    assert.ok(coding, 'the missing follower row was created by the leader write');
    assert.equal(coding.follows_task, 'chat');
    assert.equal(coding.model_registry_id, DIRECT_ID);
    assert.deepEqual(columnsOf(coding), columnsOf(rowOf('chat')), 'coding holds chat’s three columns');
    assert.equal(resolveRoleModel(brain, { role: 'coding' }).source, 'role', 'coding is no longer unset');

    // An auto chat write keeps the row this write just created in step (identity + mode, no registry id).
    const auto = await dispatchModelApi('PUT', '/api/models/defaults', { taskType: 'chat', identityId: IDENTITY_ID, routeMode: 'auto' });
    assert.equal(auto.status, 200, JSON.stringify(auto.body));
    assert.ok(auto.body.followers_updated.includes('coding'), `the follower is still reported: ${JSON.stringify(auto.body)}`);
    assert.equal(rowOf('coding').route_mode, 'auto');
    assert.equal(rowOf('coding').identity_id, IDENTITY_ID);
  }));

  test('a chat write never creates a background row', () => withFollowBrain(async () => {
    assert.equal(rowOf('background'), null);
    const pinned = await dispatchModelApi('PUT', '/api/models/defaults', { taskType: 'chat', modelRegistryId: DIRECT_ID });
    assert.equal(pinned.status, 200, JSON.stringify(pinned.body));
    assert.ok(pinned.body.followers_updated.includes('coding'), 'coding is the one follower this creates');
    assert.equal(rowOf('background'), null, 'background has no relation to chat and gains no row');

    await dispatchModelApi('PUT', '/api/models/defaults', { taskType: 'chat', identityId: IDENTITY_ID, routeMode: 'auto' });
    assert.equal(rowOf('background'), null, 'and a later chat write still creates none');
  }));

  test('an explicit coding pick clears the marker, and a later chat write leaves coding alone', () => withFollowBrain(async () => {
    await dispatchModelApi('PUT', '/api/models/defaults', { taskType: 'coding', followsTask: 'chat' });
    await dispatchModelApi('PUT', '/api/models/defaults', { taskType: 'chat', modelRegistryId: DIRECT_ID });
    assert.equal(rowOf('coding').model_registry_id, DIRECT_ID);

    const pick = await dispatchModelApi('PUT', '/api/models/defaults', { taskType: 'coding', modelRegistryId: OTHER_ID });
    assert.equal(pick.status, 200, JSON.stringify(pick.body));
    assert.equal(rowOf('coding').follows_task, null, 'the explicit pick stops following');
    assert.equal(pick.body.follows_task, null, 'and the response says so');

    const moved = await dispatchModelApi('PUT', '/api/models/defaults', { taskType: 'chat', identityId: IDENTITY_ID, routeMode: 'auto' });
    assert.deepEqual(moved.body.followers_updated, [], 'nothing follows chat any more');
    assert.deepEqual(columnsOf(rowOf('coding')), { model_registry_id: OTHER_ID, identity_id: null, route_mode: 'pinned' }, 'coding keeps the model the user chose');

    // Re-following copies chat's NEW choice, so the relation is one action away.
    const again = await dispatchModelApi('PUT', '/api/models/defaults', { taskType: 'coding', followsTask: 'chat' });
    assert.equal(again.status, 200);
    assert.deepEqual(columnsOf(rowOf('coding')), columnsOf(rowOf('chat')));
  }));

  test('only FOLLOWABLE’s pairs are accepted — background may not follow chat', () => withFollowBrain(async () => {
    const res = await dispatchModelApi('PUT', '/api/models/defaults', { taskType: 'background', followsTask: 'chat' });
    assert.equal(res.status, 400, JSON.stringify(res.body));
    assert.equal(res.body.error, 'follow_not_allowed');
    assert.deepEqual(res.body.followable, { coding: 'chat', judge: 'background' });
    assert.equal(rowOf('background'), null, 'nothing was written');

    // A follower may not follow anything but its own leader either.
    assert.equal((await dispatchModelApi('PUT', '/api/models/defaults', { taskType: 'coding', followsTask: 'background' })).status, 400);
    // …and followsTask is only read when present: a plain chat write is untouched by this rule.
    const plain = await dispatchModelApi('PUT', '/api/models/defaults', { taskType: 'chat', modelRegistryId: DIRECT_ID });
    assert.equal(plain.status, 200);
  }));

  test('FOLLOWABLE is the frozen relation table the route reports', () => {
    assert.deepEqual(followDefaults.FOLLOWABLE, { coding: 'chat', judge: 'background' });
    assert.ok(Object.isFrozen(followDefaults.FOLLOWABLE));
  });
});

describe('the setup seed writes coding as a follower of chat', () => {
  test('saveSetupProvider seeds coding with follows_task=chat and leaves the other roles alone', () => withFollowBrain(() => {
    assert.deepEqual(brain.listModelDefaults().filter((r) => ['chat', 'coding', 'background'].includes(r.task_type)), [], 'starts with no role rows');
    brain.saveSetupProvider({ type: 'anthropic', model: 'claude-haiku-4-5-20251001', setDefault: true, apiKeyEncrypted: 'k' });
    assert.equal(rowOf('coding').follows_task, 'chat');
    assert.equal(rowOf('chat').follows_task, null);
    assert.equal(rowOf('background').follows_task, null);
    // The follower names the same model chat does, so coding is never blank on a fresh install.
    assert.deepEqual(columnsOf(rowOf('coding')), columnsOf(rowOf('chat')));
  }));
});

describe('the alternating meta-test and the transaction test', () => {
  test('50 alternating chat writes and coding follow/unfollow steps never drift', () => withFollowBrain(async () => {
    const CHAT_STEPS = [
      { label: 'pinned', body: { taskType: 'chat', modelRegistryId: DIRECT_ID } },
      { label: 'auto', body: { taskType: 'chat', identityId: IDENTITY_ID, routeMode: 'auto' } },
      { label: 'clear', body: { taskType: 'chat', routeMode: 'pinned', modelRegistryId: null } },
    ];
    const PICKED = { model_registry_id: OTHER_ID, identity_id: null, route_mode: 'pinned' };
    for (let step = 0; step < 50; step += 1) {
      if (step % 2 === 0) {
        const mode = CHAT_STEPS[(step / 2) % CHAT_STEPS.length];
        const res = await dispatchModelApi('PUT', '/api/models/defaults', mode.body);
        assert.equal(res.status, 200, `step ${step} (${mode.label}): ${JSON.stringify(res.body)}`);
        const coding = rowOf('coding');
        const following = !!coding && coding.follows_task === 'chat';
        assert.deepEqual(res.body.followers_updated, following ? ['coding'] : [], `step ${step} (${mode.label}) reports its followers`);
        if (following) {
          assert.deepEqual(columnsOf(coding), columnsOf(rowOf('chat')), `step ${step} (${mode.label}): the follower holds the leader's columns`);
        } else if (coding) {
          assert.deepEqual(columnsOf(coding), PICKED, `step ${step} (${mode.label}): a non-follower is NOT moved by a chat write`);
        }
      } else if (step % 4 === 1) {
        const res = await dispatchModelApi('PUT', '/api/models/defaults', { taskType: 'coding', followsTask: 'chat' });
        assert.equal(res.status, 200, `step ${step} follow: ${JSON.stringify(res.body)}`);
        assert.equal(rowOf('coding').follows_task, 'chat');
        assert.deepEqual(columnsOf(rowOf('coding')), columnsOf(rowOf('chat')), `step ${step} follow copies the leader`);
      } else {
        const res = await dispatchModelApi('PUT', '/api/models/defaults', { taskType: 'coding', modelRegistryId: OTHER_ID });
        assert.equal(res.status, 200, `step ${step} pick: ${JSON.stringify(res.body)}`);
        assert.equal(rowOf('coding').follows_task, null);
        assert.deepEqual(columnsOf(rowOf('coding')), PICKED, `step ${step} pick clears the marker`);
      }
    }
  }));

  test('a fan-out that throws rolls the chat write back with it (no half state)', () => withFollowBrain(async () => {
    await dispatchModelApi('PUT', '/api/models/defaults', { taskType: 'coding', followsTask: 'chat' });
    const db = brain.getDb();
    // A genuine failure INSIDE the fan-out, at the SQLite level: the follower UPDATE the fan-out
    // issues is aborted, so the disk write the chat row already made in the same transaction must
    // roll back with it.
    db.exec(`
      CREATE TRIGGER fanout_boom BEFORE UPDATE ON model_defaults
        WHEN NEW.task_type = 'coding' AND NEW.follows_task = 'chat'
        BEGIN SELECT RAISE(ABORT, 'fan-out boom'); END;
    `);
    try {
      const before = JSON.stringify(db.prepare('SELECT * FROM model_defaults ORDER BY task_type').all());
      const res = await dispatchModelApi('PUT', '/api/models/defaults', { taskType: 'chat', modelRegistryId: DIRECT_ID });
      assert.equal(res.status, 400, JSON.stringify(res.body));
      assert.match(String(res.body.error), /fan-out boom/);
      assert.equal(JSON.stringify(db.prepare('SELECT * FROM model_defaults ORDER BY task_type').all()), before, 'the chat write rolled back too');
      assert.equal(rowOf('chat'), null, 'no chat row survived the aborted transaction');
      assert.equal(rowOf('coding').follows_task, 'chat', 'and the follower row is exactly as it was');
    } finally {
      db.exec('DROP TRIGGER fanout_boom');
    }
  }));
});

// ===========================================================================
// The fourth role `judge`, which follows `background` by the SAME mechanism built for
// coding -> chat (migration 118 + brain/model-defaults-follow.js).
//
//   Migration 119 inserts a judge follower copying background's three columns when a
//          background row exists; inserts nothing with no background row; a rerun changes nothing;
//          an existing judge row is never touched
//   A background PUT copies into judge (followers_updated includes judge); an explicit judge
//          pick clears the marker; a judge PUT of followsTask:'background' re-follows; any other
//          pair is refused
//   resolveRoleModel({task}) for writing-eval-judge / eval-judge / memory-judge resolves
//          through the judge row with source:'role'
//   GET /api/models/roles lists four role cards; judge lists its four tasks
//   A fresh setup seed creates judge following background
//   A blank judge row refuses (ROLE_UNSET) — it never reads background at read time
//
// Same plumbing as the suite above (the brain-events capabilities seam, this file's own
// minimal dispatch, one fresh cloned brain per test).
// ===========================================================================

// The 119 shape of a fresh cloned brain: migration 119 runs on initDb, but inserts nothing when
// there is no background row (a fresh brain has no role rows at all). The direct-row helper keeps
// every case honest about what the migration — not a writer — did.
function insertRole(db, taskType, { modelRegistryId = null, identityId = null, routeMode = 'pinned', followsTask = null } = {}) {
  db.prepare(
    "INSERT INTO model_defaults (task_type, model_registry_id, identity_id, route_mode, strategy, quorum_size, updated_at, follows_task) VALUES (?, ?, ?, ?, 'single', 1, datetime('now'), ?)"
  ).run(taskType, modelRegistryId, identityId, routeMode, followsTask);
}

describe('migration 119 inserts a judge follower of background', () => {
  test('the module owns ladder step 119 but adds no invariant row', () => {
    assert.equal(typeof followSchema.MIGRATIONS[119], 'function');
    assert.equal(followSchema.MIGRATIONS[119], followSchema.ensureModelDefaultsJudgeSchema);
    assert.ok(brain.SCHEMA_VERSION >= 119, `this file registers migration 119 (ladder tail is ${brain.SCHEMA_VERSION})`);
    // 119 adds no column or index — it is an idempotent data INSERT guarded on an existing
    // `background` row — so it carries NO verify-the-actual-state belt row (a belt row names a COLUMN
    // the runner can probe; there is none to name). The ladder step stays in MIGRATIONS[119] for the
    // upgrade walk; the same reasoning session-summary-index-schema.js records for its index-only step.
    assert.deepEqual(followSchema.SCHEMA_INVARIANTS.filter((r) => r.migration === 119), []);
  });

  test('a background row yields a judge follower holding its three columns', () => withFollowBrain(() => {
    const db = brain.getDb();
    insertRole(db, 'background', { modelRegistryId: DIRECT_ID, identityId: IDENTITY_ID, routeMode: 'auto' });

    followSchema.ensureModelDefaultsJudgeSchema(db);

    const judge = rowOf('judge');
    assert.ok(judge, 'the missing judge row was created');
    assert.equal(judge.follows_task, 'background');
    assert.deepEqual(columnsOf(judge), columnsOf(rowOf('background')), 'background’s three columns were copied');
  }));

  test('with no background row nothing is inserted', () => withFollowBrain(() => {
    assert.equal(rowOf('background'), null, 'a fresh brain has no role rows');
    followSchema.ensureModelDefaultsJudgeSchema(brain.getDb());
    assert.equal(rowOf('judge'), null, 'nothing to copy from, so nothing is invented');
  }));

  test('a rerun changes nothing, and an existing judge row is never touched', () => withFollowBrain(() => {
    const db = brain.getDb();
    insertRole(db, 'background', { modelRegistryId: DIRECT_ID, identityId: IDENTITY_ID, routeMode: 'pinned' });
    followSchema.ensureModelDefaultsJudgeSchema(db);

    const snapshot = () => JSON.stringify(db.prepare('SELECT * FROM model_defaults ORDER BY task_type').all());
    const first = snapshot();
    followSchema.ensureModelDefaultsJudgeSchema(db);
    assert.equal(snapshot(), first, 'a rerun inserts nothing and rewrites no row');

    // An existing judge row — the owner's own explicit pick — is never rewritten, even as it
    // stops following (follows_task NULL).
    db.prepare("UPDATE model_defaults SET follows_task = NULL, model_registry_id = ? WHERE task_type = 'judge'").run(OTHER_ID);
    db.prepare('UPDATE model_defaults SET model_registry_id = ? WHERE task_type = ?').run(DIRECT_ID, 'background');
    followSchema.ensureModelDefaultsJudgeSchema(db);
    assert.equal(rowOf('judge').model_registry_id, OTHER_ID, 'the explicit pick survives');
    assert.equal(rowOf('judge').follows_task, null);
  }));
});

describe('the background leader fans out to judge', () => {
  test('a background PUT copies into judge and reports it in followers_updated', () => withFollowBrain(async () => {
    const db = brain.getDb();
    insertRole(db, 'background', { routeMode: 'pinned' });
    followSchema.ensureModelDefaultsJudgeSchema(db);
    assert.equal(rowOf('judge').follows_task, 'background', 'judge starts as background’s follower');

    const put = await dispatchModelApi('PUT', '/api/models/defaults', { taskType: 'background', modelRegistryId: DIRECT_ID });
    assert.equal(put.status, 200, JSON.stringify(put.body));
    assert.ok(put.body.followers_updated.includes('judge'), `followers_updated names judge: ${JSON.stringify(put.body)}`);
    assert.deepEqual(columnsOf(rowOf('judge')), columnsOf(rowOf('background')));
    assert.equal(rowOf('judge').follows_task, 'background', 'a copy never clears the marker');
  }));

  test('a judge PUT follows/re-follows; an explicit judge pick clears the marker', () => withFollowBrain(async () => {
    // A fresh brain has no background row: seed one (with judge as its follower) first.
    const db = brain.getDb();
    insertRole(db, 'background', { modelRegistryId: DIRECT_ID });
    followSchema.ensureModelDefaultsJudgeSchema(db);

    const pick = await dispatchModelApi('PUT', '/api/models/defaults', { taskType: 'judge', modelRegistryId: OTHER_ID });
    assert.equal(pick.status, 200, JSON.stringify(pick.body));
    assert.equal(rowOf('judge').follows_task, null, 'an explicit pick stops following');

    // A later background write leaves the picked judge alone.
    const moved = await dispatchModelApi('PUT', '/api/models/defaults', { taskType: 'background', modelRegistryId: DIRECT_ID });
    assert.deepEqual(moved.body.followers_updated, [], 'nothing follows background any more');
    assert.equal(rowOf('judge').model_registry_id, OTHER_ID);

    // A judge PUT that NAMES the relation re-follows and copies background's current choice.
    const again = await dispatchModelApi('PUT', '/api/models/defaults', { taskType: 'judge', followsTask: 'background' });
    assert.equal(again.status, 200, JSON.stringify(again.body));
    assert.equal(again.body.follows_task, 'background');
    assert.deepEqual(columnsOf(rowOf('judge')), columnsOf(rowOf('background')));
  }));

  test('a follow of any other pair is refused with follow_not_allowed', () => withFollowBrain(async () => {
    for (const body of [
      { taskType: 'judge', followsTask: 'chat' }, // judge may only follow background
      { taskType: 'coding', followsTask: 'judge' }, // coding may only follow chat
      { taskType: 'background', followsTask: 'judge' }, // a leader has no leader
    ]) {
      const res = await dispatchModelApi('PUT', '/api/models/defaults', body);
      assert.equal(res.status, 400, `${JSON.stringify(body)}: ${JSON.stringify(res.body)}`);
      assert.equal(res.body.error, 'follow_not_allowed', JSON.stringify(res.body));
      assert.deepEqual(res.body.followable, { coding: 'chat', judge: 'background' });
    }
  }));
});

describe('the three judge tasks resolve through the judge row', () => {
  test('resolveRoleModel({task}) for the judge tasks answers from the judge row, source role', () => withFollowBrain(() => {
    const db = brain.getDb();
    insertRole(db, 'judge', { modelRegistryId: DIRECT_ID });
    for (const task of ['writing-eval-judge', 'eval-judge', 'memory-judge']) {
      assert.equal(roles.roleForTask(task), 'judge', `${task} maps to the judge role`);
      const got = resolveRoleModel(brain, { task });
      assert.equal(got.role, 'judge', task);
      assert.equal(got.source, 'role', task);
      assert.equal(got.model, 'claude-sonnet-4-6', task);
      assert.equal(got.registryId, DIRECT_ID, task);
    }
    // The REWRITER is not a judge task — it stays on background (that rule is about grading).
    assert.equal(roles.roleForTask('writing-eval'), 'background');
  }));
});

describe('GET /api/models/roles lists four cards and judge’s tasks', () => {
  test('the endpoint lists chat/coding/background/judge; judge lists its four tasks', () => withFollowBrain(async () => {
    const res = await dispatchModelApi('GET', '/api/models/roles');
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.deepEqual(res.body.roles.map((r) => r.role).sort(), ['background', 'chat', 'coding', 'judge']);
    const judge = res.body.roles.find((r) => r.role === 'judge');
    assert.deepEqual(judge.tasks.map((t) => t.task).sort(), ['eval-judge', 'memory-judge', 'memory-judge-cross', 'writing-eval-judge']);
  }));
});

describe('the setup seed creates judge following background', () => {
  test('saveSetupProvider seeds judge with follows_task=background, same model as background', () => withFollowBrain(() => {
    assert.deepEqual(brain.listModelDefaults().filter((r) => ['chat', 'coding', 'background', 'judge'].includes(r.task_type)), [], 'starts with no role rows');
    brain.saveSetupProvider({ type: 'anthropic', model: 'claude-haiku-4-5-20251001', setDefault: true, apiKeyEncrypted: 'k' });
    const judge = rowOf('judge');
    assert.ok(judge, 'the seed created the judge row');
    assert.equal(judge.follows_task, 'background');
    assert.deepEqual(columnsOf(judge), columnsOf(rowOf('background')), 'judge names the model background names');
    assert.equal(rowOf('chat').follows_task, null);
    assert.equal(rowOf('background').follows_task, null, 'background is a leader, never a follower');
  }));
});

describe('a blank judge row refuses — no read-time fallback to background', () => {
  test('a background row with no judge row leaves the judge tasks unset (refusal kept)', () => withFollowBrain(() => {
    const db = brain.getDb();
    insertRole(db, 'background', { modelRegistryId: DIRECT_ID });
    // background resolves through its own row…
    assert.equal(resolveRoleModel(brain, { role: 'background' }).source, 'role');
    // …but no judge task borrows it: there is no read-time judge -> background fallback.
    for (const task of ['writing-eval-judge', 'eval-judge', 'memory-judge']) {
      const got = resolveRoleModel(brain, { task });
      assert.equal(got.source, 'unset', task);
      assert.equal(got.model, null, task);
    }
    assert.equal(resolveRoleModel(brain, { role: 'judge' }).source, 'unset');
  }));
});
