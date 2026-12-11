'use strict';

// Identity: GET /api/models/identity[?projection=
// grouped][&maker=][&family=][&q=], GET /api/models/identity/pending, POST
// /api/models/identity/rebuild. Exercised through the real handleModelAdminApi
// dispatch chain (same path a live request takes) against a temp brain DB
// seeded through the normal migration path, then rebuilt through the one
// real writer (llm/model-identity.js's rebuildIdentityMap) -- never a direct
// INSERT into model_identity/model_identity_map from this test.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Readable } = require('node:stream');

let brain;
let testDir;

test.before(() => {
  process.env.MEMDA_ALLOW_EMBEDDED_BRAIN_IN_CTM = '1';
  brain = require('../brain.js');
});

test.after(() => {
  delete process.env.MEMDA_ALLOW_EMBEDDED_BRAIN_IN_CTM;
});

function openFixtureDb() {
  testDir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-model-identity-http-'));
  brain.closeDb(true);
  brain.initDb(path.join(testDir, 'brain.db'));
  return brain.getDb();
}

function closeFixtureDb() {
  brain.closeDb(true);
  if (testDir) fs.rmSync(testDir, { recursive: true, force: true });
  testDir = undefined;
}

function insertProvider(db, { id, type, baseUrl = 'https://api.example.com/v1' }) {
  db.prepare('INSERT INTO model_providers (id, name, type, base_url, enabled) VALUES (?, ?, ?, ?, 1)')
    .run(id, id, type, baseUrl);
}

function insertModel(db, { id, providerId, modelId }) {
  db.prepare(`
    INSERT INTO model_registry (id, provider_id, model_id, display_name, enabled)
    VALUES (?, ?, ?, ?, 1)
  `).run(id, providerId, modelId, modelId);
}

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
  const { handleModelAdminApi } = require('../http/model-admin');
  const req = makeJsonReq(method, body);
  const res = makeRes();
  await handleModelAdminApi(req, res, new URL('http://localhost' + pathname));
  await res.done;
  return { status: res.statusCode, body: JSON.parse(res.body || '{}') };
}

function seedGlmQwenTopology(db) {
  insertProvider(db, { id: 'zai-default', type: 'zai' });
  insertProvider(db, { id: 'zai-modal', type: 'modal' });
  insertProvider(db, { id: 'openai-default', type: 'openai' });
  insertModel(db, { id: 'zai-default:glm-5.2', providerId: 'zai-default', modelId: 'glm-5.2' });
  insertModel(db, { id: 'zai-modal:glm-5-2-fp8', providerId: 'zai-modal', modelId: 'glm-5-2-fp8' });
  insertModel(db, { id: 'openai-default:gpt-5.6-terra', providerId: 'openai-default', modelId: 'gpt-5.6-terra' });

  const { rebuildIdentityMap } = require('../llm/model-identity');
  rebuildIdentityMap(brain);
}

test('GET /api/models/identity?projection=grouped&q=glm 5.2 returns exactly the zai/glm-5.2 group with its routes and circuit state', async () => {
  const db = openFixtureDb();
  try {
    seedGlmQwenTopology(db);

    const result = await dispatch('/api/models/identity?projection=grouped&q=glm+5.2', 'GET');

    assert.equal(result.status, 200);
    assert.equal(result.body.identities.length, 1);
    const [identity] = result.body.identities;
    assert.equal(identity.identity_id, 'zai/glm-5.2');
    assert.equal(identity.routes.length, 2);
    for (const route of identity.routes) {
      assert.ok(['closed', 'open'].includes(route.circuit), 'route must carry a circuit field');
      assert.ok(Array.isArray(route.servable));
      assert.ok(Object.prototype.hasOwnProperty.call(route, 'confidence'));
      assert.ok(Object.prototype.hasOwnProperty.call(route, 'status'));
    }
    assert.equal(result.body.catalog_status, 'ok');
  } finally {
    closeFixtureDb();
  }
});

test('?q=glm (family only, no version) falls back to a maker+family filter and returns every zai/glm identity WITH routes[] (any filter, including the q family-only fallback, gets the routes-bearing shape)', async () => {
  const db = openFixtureDb();
  try {
    seedGlmQwenTopology(db);

    const result = await dispatch('/api/models/identity?projection=grouped&q=glm', 'GET');

    assert.equal(result.status, 200);
    assert.equal(result.body.identities.length, 1, 'exactly one identity in this fixture parses to maker=zai/family=glm');
    assert.equal(result.body.identities[0].identity_id, 'zai/glm-5.2');
    assert.equal(result.body.identities[0].maker, 'zai');
    assert.equal(result.body.identities[0].family, 'glm');
    assert.equal(Array.isArray(result.body.identities[0].routes), true, 'a filtered request (even via q\'s family-only fallback) must return routes[]');
    assert.equal(result.body.identities[0].routes.length, 2);
    assert.equal(Object.prototype.hasOwnProperty.call(result.body.identities[0], 'route_count'), false, 'a routes-bearing identity must not also carry the summary fields');
  } finally {
    closeFixtureDb();
  }
});

test('identity_id=<exact id> filter returns that one identity WITH routes[]', async () => {
  const db = openFixtureDb();
  try {
    seedGlmQwenTopology(db);

    const result = await dispatch('/api/models/identity?projection=grouped&identity_id=zai%2Fglm-5.2', 'GET');

    assert.equal(result.status, 200);
    assert.equal(result.body.identities.length, 1);
    assert.equal(result.body.identities[0].identity_id, 'zai/glm-5.2');
    assert.equal(result.body.identities[0].routes.length, 2);
  } finally {
    closeFixtureDb();
  }
});

test('UNFILTERED projection=grouped returns SUMMARIES only -- no routes[] key, has route_count/by_status/provider_types/circuit_summary', async () => {
  const db = openFixtureDb();
  try {
    seedGlmQwenTopology(db);

    const result = await dispatch('/api/models/identity?projection=grouped', 'GET');

    assert.equal(result.status, 200);
    assert.equal(result.body.identities.length, 2, 'zai/glm-5.2 and the openai gpt identity');
    const glm = result.body.identities.find((entry) => entry.identity_id === 'zai/glm-5.2');
    assert.ok(glm, 'expected the zai/glm-5.2 identity in the unfiltered summary');
    assert.equal(Object.prototype.hasOwnProperty.call(glm, 'routes'), false, 'unfiltered summaries must not carry routes[]');
    assert.equal(glm.route_count, 2);
    assert.deepEqual(glm.by_status, { grammar: 2, proposed: 0, confirmed: 0, rejected: 0, disputed: 0 });
    assert.deepEqual(glm.provider_types.slice().sort(), ['modal', 'zai']);
    assert.ok(glm.circuit_summary);
    assert.equal(glm.circuit_summary.closed + glm.circuit_summary.open + glm.circuit_summary.throttled, 2);
    assert.equal(result.body.catalog_status, 'ok');
  } finally {
    closeFixtureDb();
  }
});

test('unchanged by the family-only-fallback fix: ?q=glm 5.2 (family + version) still resolves the exact single identity, not the broader family', async () => {
  const db = openFixtureDb();
  try {
    seedGlmQwenTopology(db);
    // Add a second zai/glm identity at a different version to prove the
    // named-version query does NOT fall back to matching the whole family.
    insertProvider(db, { id: 'zai-old', type: 'zai' });
    insertModel(db, { id: 'zai-old:glm-4.0', providerId: 'zai-old', modelId: 'glm-4.0' });
    const { rebuildIdentityMap } = require('../llm/model-identity');
    rebuildIdentityMap(brain);

    const result = await dispatch('/api/models/identity?projection=grouped&q=glm+5.2', 'GET');

    assert.equal(result.status, 200);
    assert.equal(result.body.identities.length, 1);
    assert.equal(result.body.identities[0].identity_id, 'zai/glm-5.2');
  } finally {
    closeFixtureDb();
  }
});

test('maker filter: GET /api/models/identity?projection=grouped&maker=zai returns only zai identities', async () => {
  const db = openFixtureDb();
  try {
    seedGlmQwenTopology(db);

    const result = await dispatch('/api/models/identity?projection=grouped&maker=zai', 'GET');

    assert.equal(result.status, 200);
    assert.ok(result.body.identities.length >= 1);
    for (const identity of result.body.identities) assert.equal(identity.maker, 'zai');
  } finally {
    closeFixtureDb();
  }
});

test('family filter: GET /api/models/identity?projection=grouped&family=<gpt-5.6-terra\'s parsed family> returns only that family\'s identity', async () => {
  const db = openFixtureDb();
  try {
    seedGlmQwenTopology(db);
    // "terra" is not (yet) in TIER_WORDS, so the openai grammar folds it
    // into `family` rather than `tier` -- assert against the real parse
    // (llm/model-id-grammar.js is frozen; not this task's to change)
    // rather than hardcoding an assumption about its shape.
    const { parseModelId } = require('../llm/model-id-grammar');
    const expectedFamily = parseModelId('gpt-5.6-terra', { providerType: 'openai' }).identity.family;

    const result = await dispatch(`/api/models/identity?projection=grouped&family=${encodeURIComponent(expectedFamily)}`, 'GET');

    assert.equal(result.status, 200);
    assert.equal(result.body.identities.length, 1);
    assert.equal(result.body.identities[0].family, expectedFamily);
    assert.equal(result.body.identities[0].maker, 'openai');
  } finally {
    closeFixtureDb();
  }
});

test('empty registry: GET /api/models/identity?projection=grouped returns zero identities, catalog_status ok', async () => {
  openFixtureDb();
  try {
    const result = await dispatch('/api/models/identity?projection=grouped', 'GET');

    assert.equal(result.status, 200);
    assert.deepEqual(result.body.identities, []);
    assert.equal(result.body.counts.identities, 0);
    assert.equal(result.body.counts.rows, 0);
    assert.equal(result.body.catalog_status, 'ok');
  } finally {
    closeFixtureDb();
  }
});

test('unknown projection: GET /api/models/identity?projection=bogus -> 400', async () => {
  openFixtureDb();
  try {
    const result = await dispatch('/api/models/identity?projection=bogus', 'GET');
    assert.equal(result.status, 400);
  } finally {
    closeFixtureDb();
  }
});

test('GET /api/models/identity/pending: only proposed/disputed rows are listed, each with its corrections', async () => {
  const db = openFixtureDb();
  try {
    seedGlmQwenTopology(db);
    const now = new Date().toISOString();
    db.prepare(`UPDATE model_identity_map SET status = 'proposed' WHERE registry_id = ?`).run('zai-modal:glm-5-2-fp8');
    db.prepare(`
      INSERT INTO model_identity_corrections
        (registry_id, from_identity_id, to_identity_id, proposed_json, verdict_a_json, verdict_b_json, agreed, model, provider, prompt_hash, decided_by, decision, created_at)
      VALUES (?, '', 'zai/glm-5.2', '{}', '{}', '{}', 1, 'fast-model', 'ollama', 'hash1', 'llm', 'proposed', ?)
    `).run('zai-modal:glm-5-2-fp8', now);

    const result = await dispatch('/api/models/identity/pending', 'GET');

    assert.equal(result.status, 200);
    assert.equal(result.body.proposals.length, 1);
    const [proposal] = result.body.proposals;
    assert.equal(proposal.registry_id, 'zai-modal:glm-5-2-fp8');
    assert.equal(proposal.status, 'proposed');
    assert.equal(proposal.corrections.length, 1);
    assert.equal(proposal.corrections[0].to_identity_id, 'zai/glm-5.2');
  } finally {
    closeFixtureDb();
  }
});

test('POST /api/models/identity/verify: {limit} -> {verified, proposed, disputed, skipped}', async () => {
  const db = openFixtureDb();
  try {
    seedGlmQwenTopology(db);
    insertProvider(db, { id: 'modal-eval', type: 'modal' });
    insertModel(db, { id: 'modal-eval:glm5p2-nvfp4-eval', providerId: 'modal-eval', modelId: 'glm5p2-nvfp4-eval' });
    const { rebuildIdentityMap, verifyPending } = require('../llm/model-identity');
    rebuildIdentityMap(brain);

    // POST /api/models/identity/verify has no way to inject a scripted
    // llmCaller through the wire (hard rule: never a real LLM call in a
    // test) -- this proves the exact response shape jsonResponse(handler)
    // returns by calling the same verifyPending() the route calls, against
    // the same DB/fixture the route would see, with a scripted caller.
    const direct = await verifyPending(brain, { limit: 1, llmCaller: async () => JSON.stringify({ same_as: null, proposed: {}, confidence: 0, evidence: [] }) });
    assert.ok(Object.prototype.hasOwnProperty.call(direct, 'verified'));
    assert.ok(Object.prototype.hasOwnProperty.call(direct, 'proposed'));
    assert.ok(Object.prototype.hasOwnProperty.call(direct, 'disputed'));
    assert.ok(Object.prototype.hasOwnProperty.call(direct, 'skipped'));
  } finally {
    closeFixtureDb();
  }
});

test('POST /api/models/identity/:registry_id/confirm and /reject respond {ok, row}; unknown registry_id -> 404', async () => {
  const db = openFixtureDb();
  try {
    seedGlmQwenTopology(db);

    const confirmResult = await dispatch('/api/models/identity/zai-default%3Aglm-5.2/confirm', 'POST', {});
    assert.equal(confirmResult.status, 200);
    assert.equal(confirmResult.body.ok, true);
    assert.equal(confirmResult.body.row.status, 'confirmed');

    const rejectResult = await dispatch('/api/models/identity/zai-modal%3Aglm-5-2-fp8/reject', 'POST', {});
    assert.equal(rejectResult.status, 200);
    assert.equal(rejectResult.body.ok, true);
    assert.equal(rejectResult.body.row.status, 'rejected');
    assert.equal(rejectResult.body.row.identity_id, 'modal/glm-5-2-fp8');

    const missingConfirm = await dispatch('/api/models/identity/no-such-row/confirm', 'POST', {});
    assert.equal(missingConfirm.status, 404);

    const missingReject = await dispatch('/api/models/identity/no-such-row/reject', 'POST', {});
    assert.equal(missingReject.status, 404);
  } finally {
    closeFixtureDb();
  }
});

test('POST /confirm with an identity_id override naming no real model_identity row -> 400, never a dangling write', async () => {
  const db = openFixtureDb();
  try {
    seedGlmQwenTopology(db);
    const before = db.prepare('SELECT identity_id, status FROM model_identity_map WHERE registry_id = ?').get('zai-default:glm-5.2');

    const result = await dispatch('/api/models/identity/zai-default%3Aglm-5.2/confirm', 'POST', { identity_id: 'nobody/made-this-up' });

    assert.equal(result.status, 400);
    const after = db.prepare('SELECT identity_id, status FROM model_identity_map WHERE registry_id = ?').get('zai-default:glm-5.2');
    assert.deepEqual(after, before);
  } finally {
    closeFixtureDb();
  }
});

test('POST /api/models/identity/rebuild returns the rebuildIdentityMap result shape', async () => {
  const db = openFixtureDb();
  try {
    insertProvider(db, { id: 'zai-default', type: 'zai' });
    insertModel(db, { id: 'zai-default:glm-5.2', providerId: 'zai-default', modelId: 'glm-5.2' });

    const result = await dispatch('/api/models/identity/rebuild', 'POST', {});

    assert.equal(result.status, 200);
    assert.equal(result.body.rows, 1);
    assert.ok(Object.prototype.hasOwnProperty.call(result.body, 'changed'));
    assert.ok(Object.prototype.hasOwnProperty.call(result.body, 'low_confidence'));

    const row = db.prepare('SELECT * FROM model_identity_map WHERE registry_id = ?').get('zai-default:glm-5.2');
    assert.ok(row, 'rebuild through the HTTP route actually populated the map');
  } finally {
    closeFixtureDb();
  }
});

test('PUT /api/models/defaults returns 200 with the row carrying provider_id + model_id; GET shows both; unknown registry id -> 400', async () => {
  const db = openFixtureDb();
  try {
    insertProvider(db, { id: 'ollama-local', type: 'ollama', baseUrl: 'http://127.0.0.1:11434' });
    insertModel(db, { id: 'ollama-local:gemma4:26b', providerId: 'ollama-local', modelId: 'gemma4:26b' });
    const put = await dispatch('/api/models/defaults', 'PUT', { taskType: 'model_identity', modelRegistryId: 'ollama-local:gemma4:26b' });
    assert.equal(put.status, 200);
    assert.equal(put.body.task_type, 'model_identity');
    assert.equal(put.body.model_registry_id, 'ollama-local:gemma4:26b');
    assert.equal(put.body.provider_id, 'ollama-local');
    assert.equal(put.body.model_id, 'gemma4:26b');

    const get = await dispatch('/api/models/defaults', 'GET');
    const row = get.body.defaults.find((d) => d.task_type === 'model_identity');
    assert.equal(row.provider_id, 'ollama-local');
    assert.equal(row.model_id, 'gemma4:26b');

    const bad = await dispatch('/api/models/defaults', 'PUT', { taskType: 'model_identity', modelRegistryId: 'nope:nope' });
    assert.equal(bad.status, 400);
  } finally {
    closeFixtureDb();
  }
});

// A verify run is started in the background, always answered
// 202 with the status, and its progress is read from GET /verify/status.
function seedVerifyFixture(db, { pin = true, rows = 3 } = {}) {
  seedGlmQwenTopology(db);
  insertProvider(db, { id: 'modal-eval', type: 'modal' });
  for (let i = 0; i < rows; i += 1) {
    insertModel(db, { id: `modal-eval:glm5p${i}-nvfp4-eval`, providerId: 'modal-eval', modelId: `glm5p${i}-nvfp4-eval` });
  }
  insertProvider(db, { id: 'ollama-local', type: 'ollama', baseUrl: 'http://127.0.0.1:11434' });
  insertModel(db, { id: 'ollama-local:gemma4:26b', providerId: 'ollama-local', modelId: 'gemma4:26b' });
  if (pin) brain.setModelDefault('model_identity', 'ollama-local:gemma4:26b');
  require('../llm/model-identity').rebuildIdentityMap(brain);
}

// A stub client whose calls stay pending until the test releases them, so a
// run can be observed mid-flight without a real timer or network.
function installGatedClient() {
  const clientMod = require('../llm/client');
  const realCreate = clientMod.createClient;
  const waiting = [];
  clientMod.createClient = () => ({
    chat: () => new Promise((resolve) => { waiting.push(() => resolve({ text: '{}', model: 'gemma4:26b' })); }),
  });
  return {
    waiting,
    releaseAll() { while (waiting.length) waiting.shift()(); },
    async releaseOne() {
      while (!waiting.length) await new Promise((r) => setImmediate(r));
      waiting.shift()();
    },
    restore() { clientMod.createClient = realCreate; },
  };
}

async function waitUntil(predicate, label) {
  for (let i = 0; i < 400; i += 1) {
    if (predicate()) return;
    await new Promise((r) => setImmediate(r));
  }
  assert.fail(`timed out waiting for ${label}`);
}

test('with no verify model the status is no_pin, POST answers 202 started:false and starts nothing', async () => {
  const db = openFixtureDb();
  try {
    seedVerifyFixture(db, { pin: false });
    const { _pendingVerify } = require('../llm/model-identity');

    const status = await dispatch('/api/models/identity/verify/status', 'GET');
    assert.equal(status.status, 200);
    assert.equal(status.body.state, 'no_pin');
    assert.equal(status.body.pin, null);
    assert.ok(status.body.pending_low_confidence >= 1);

    const accepted = await dispatch('/api/models/identity/verify', 'POST', { limit: 5 });
    assert.equal(accepted.status, 202);
    assert.equal(accepted.body.accepted, true);
    assert.equal(accepted.body.started, false);
    assert.equal(accepted.body.status.state, 'no_pin');
    assert.equal(_pendingVerify(), null, 'nothing was started');
  } finally {
    closeFixtureDb();
  }
});

test('POST answers 202 at once with a slow caller; twenty concurrent POSTs start exactly one run', async () => {
  const db = openFixtureDb();
  const gated = installGatedClient();
  try {
    seedVerifyFixture(db);
    const { _pendingVerify } = require('../llm/model-identity');

    // Every model call stays pending until released, so an answer at all
    // means the request did not wait for the run.
    const first = await dispatch('/api/models/identity/verify', 'POST', { limit: 20 });
    assert.equal(first.status, 202);
    assert.equal(first.body.started, true);
    assert.equal(first.body.status.state, 'running');

    const rest = await Promise.all(Array.from({ length: 19 }, () => dispatch('/api/models/identity/verify', 'POST', { limit: 20 })));
    for (const r of rest) {
      assert.equal(r.status, 202);
      assert.equal(r.body.started, false);
      assert.equal(r.body.status.run.started_at, first.body.status.run.started_at);
    }

    for (let i = 0; i < 40 && _pendingVerify(); i += 1) {
      gated.releaseAll();
      await new Promise((r) => setImmediate(r));
    }
    await _pendingVerify();
  } finally {
    gated.releaseAll();
    gated.restore();
    closeFixtureDb();
  }
});

test('done rises by one per row and ends equal to planned; state returns to idle', async () => {
  const db = openFixtureDb();
  const gated = installGatedClient();
  try {
    seedVerifyFixture(db);
    const { _pendingVerify } = require('../llm/model-identity');
    const accepted = await dispatch('/api/models/identity/verify', 'POST', { limit: 20 });
    assert.equal(accepted.body.started, true);

    const read = async () => (await dispatch('/api/models/identity/verify/status', 'GET')).body;
    await waitUntil(() => gated.waiting.length > 0, 'the first call');
    let status = await read();
    assert.equal(status.state, 'running');
    const planned = status.run.planned;
    assert.ok(planned >= 3, `planned ${planned}`);
    assert.equal(status.run.done, 0);
    assert.equal(status.run.finished_at, null);
    assert.equal(status.pin.provider_id, 'ollama-local');
    assert.equal(status.pin.model_id, 'gemma4:26b');

    for (let done = 1; done <= planned; done += 1) {
      await gated.releaseOne();
      await gated.releaseOne(); // two swap-order calls per row
      await waitUntil(() => (_pendingVerify() === null) || gated.waiting.length > 0 || done === planned, 'the next row');
      if (done < planned) {
        status = await read();
        assert.equal(status.run.done, done);
      }
    }
    await _pendingVerify();
    status = await read();
    assert.equal(status.state, 'idle');
    assert.equal(status.run.done, status.run.planned);
    assert.ok(status.run.finished_at);
    assert.equal(status.run.disputed + status.run.proposed + status.run.unchanged + status.run.errored + status.run.skipped, planned);
  } finally {
    gated.releaseAll();
    gated.restore();
    closeFixtureDb();
  }
});

test('verify status: a row whose call throws sets last_error from the message and counts errored', async () => {
  const db = openFixtureDb();
  const clientMod = require('../llm/client');
  const realCreate = clientMod.createClient;
  try {
    seedVerifyFixture(db, { rows: 1 });
    clientMod.createClient = () => ({ chat: async () => { throw new Error('connect ECONNREFUSED 127.0.0.1:11434'); } });
    const { _pendingVerify } = require('../llm/model-identity');
    await dispatch('/api/models/identity/verify', 'POST', { limit: 20 });
    await _pendingVerify();
    const status = (await dispatch('/api/models/identity/verify/status', 'GET')).body;
    assert.equal(status.state, 'idle');
    assert.ok(status.run.errored >= 1);
    assert.match(status.run.last_error.message, /ECONNREFUSED/);
    assert.equal(typeof status.run.last_error.tls, 'boolean');
  } finally {
    clientMod.createClient = realCreate;
    closeFixtureDb();
  }
});

// GET /api/models/roles and PUT /api/models/defaults validation.
test('GET /api/models/roles returns 4 roles, strict_tasks and embeddings under 64 KiB, and is a classified route', async () => {
  const db = openFixtureDb();
  try {
    insertProvider(db, { id: 'zai-default', type: 'zai' });
    insertModel(db, { id: 'zai-default:glm-5.2', providerId: 'zai-default', modelId: 'glm-5.2' });
    brain.setModelDefault('background', 'zai-default:glm-5.2');
    brain.setModelDefault('session-title', 'zai-default:glm-5.2');
    db.prepare("INSERT INTO model_usage_ledger (id, occurred_at, feature, cost_usd) VALUES ('u1', ?, 'session-title', 0.5), ('u2', ?, 'not-a-task', NULL)")
      .run(new Date().toISOString(), new Date().toISOString());

    const result = await dispatch('/api/models/roles', 'GET');

    assert.equal(result.status, 200);
    // The model-defaults roles are now four — `judge` joins the original
    // three, so the three
    // grading tasks (eval-judge, memory-judge, writing-eval-judge) can resolve to a different model
    // from the writer/rewriter they score.
    assert.deepEqual(result.body.roles.map((r) => r.role), ['chat', 'coding', 'background', 'judge']);
    // There is NO read-time fallback — a brain with no `judge` row reports source 'unset' and
    // a null model, exactly like any other unset role (this fixture seeds only background and
    // session-title, so the route's own resolveRoleModel returns 'unset' here; the follows-background
    // relation is a stored row the setup seed / migration 119 write, not a resolver default).
    const judge = result.body.roles.find((r) => r.role === 'judge');
    assert.equal(judge.source, 'unset');
    assert.equal(judge.model_id, null);
    assert.equal(judge.registry_id, null);
    assert.deepEqual(judge.tasks.map((t) => t.task), ['eval-judge', 'memory-judge', 'memory-judge-cross', 'writing-eval-judge']);
    const background = result.body.roles.find((r) => r.role === 'background');
    assert.equal(background.source, 'role');
    assert.equal(background.model_id, 'glm-5.2');
    assert.equal(background.registry_id, 'zai-default:glm-5.2');
    assert.equal(background.usage_7d.requests, 2, 'an unknown feature counts as background');
    assert.equal(background.usage_7d.cost_usd, 0.5);
    assert.equal(background.usage_7d.unpriced, 1);
    assert.equal(background.tasks.find((t) => t.task === 'session-title').override_registry_id, 'zai-default:glm-5.2');
    assert.deepEqual(result.body.strict_tasks.map((t) => t.task), ['model_identity']);
    assert.ok('model' in result.body.embeddings);
    assert.ok(Buffer.byteLength(JSON.stringify(result.body)) < 64 * 1024);
    const { MODEL_ADMIN_GET_ROUTE_CLASSES } = require('../lib/model-admin-route-classes');
    assert.equal(MODEL_ADMIN_GET_ROUTE_CLASSES['/api/models/roles'].class, 'aggregated');
  } finally {
    closeFixtureDb();
  }
});

test('PUT /api/models/defaults: unknown_task is 400; chat and a TASK_ROLE key and a role are accepted', async () => {
  const db = openFixtureDb();
  try {
    insertProvider(db, { id: 'zai-default', type: 'zai' });
    insertModel(db, { id: 'zai-default:glm-5.2', providerId: 'zai-default', modelId: 'glm-5.2' });
    const put = (taskType) => dispatch('/api/models/defaults', 'PUT', { taskType, modelRegistryId: 'zai-default:glm-5.2' });
    const unknown = await put('no-such-task');
    assert.equal(unknown.status, 400);
    assert.equal(unknown.body.error, 'unknown_task');
    // 'chat' is a real model_defaults task
    // now — the picker writes { taskType:'chat', identityId, routeMode:'auto' } — so the old
    // 400 use_default_provider answer is gone. The auto mode's own refusals are the negative cases.
    const chat = await put('chat');
    assert.equal(chat.status, 200, JSON.stringify(chat.body));
    assert.equal(chat.body.task_type, 'chat');
    assert.equal(brain.getModelDefault('chat').model_registry_id, 'zai-default:glm-5.2');
    const noIdentity = await dispatch('/api/models/defaults', 'PUT', { taskType: 'chat', routeMode: 'auto' });
    assert.equal(noIdentity.status, 400);
    assert.equal(noIdentity.body.error, 'identity_required');
    const badMode = await dispatch('/api/models/defaults', 'PUT', { taskType: 'chat', identityId: 'acme/widget', routeMode: 'sideways' });
    assert.equal(badMode.status, 400);
    assert.equal(badMode.body.error, 'unknown_route_mode');
    for (const ok of ['background', 'coding', 'session-title']) assert.equal((await put(ok)).status, 200, ok);
    // The delegate model is a preference with a precedence now, not a model_defaults task.
    const retired = await put('delegated_worker');
    assert.equal(retired.status, 400);
    assert.equal(retired.body.error, 'task_retired');
    assert.match(retired.body.message, /\/api\/models\/delegate-prefs/);
    assert.equal(brain.getModelDefault('delegated_worker'), null);
  } finally {
    closeFixtureDb();
  }
});

test('worker exec profiles: admin API validation, round-trip, revision, delete, and route-feed projection', async () => {
  const db = openFixtureDb();
  try {
    seedGlmQwenTopology(db);
    const item = '/api/models/exec-profiles/zai%2Fglm-5.2/claude-code';
    const good = {
      max_turns: 90, max_provider_requests: 200, max_output_tokens_total: 500000,
      deadline_ms: 3600000, no_progress_terminal_turns: 50, source: 'operator', evidence: { note: 'test' },
    };
    const baseline = await dispatch(item, 'GET');
    assert.equal(baseline.status, 200);
    assert.equal(baseline.body.profile.source, 'baseline');
    assert.equal(baseline.body.profile.max_turns, 60);

    for (const bad of [
      { ...good, max_provider_requests: 10 },
      { ...good, max_turns: 0 },
      { ...good, source: 'baseline' },
      { ...good, evidence: 'x' },
    ]) {
      const r = await dispatch(item, 'PUT', bad);
      assert.equal(r.status, 400);
      assert.equal(r.body.error, 'exec_profile_invalid');
    }
    assert.equal((await dispatch('/api/models/exec-profiles/nope%2Fnone/claude-code', 'PUT', good)).status, 404);

    assert.deepEqual((await dispatch(item, 'PUT', good)).body, { ok: true, revision: 1 });
    assert.equal((await dispatch(item, 'PUT', { ...good, max_turns: 100 })).body.revision, 2);
    const got = await dispatch(item, 'GET');
    assert.equal(got.body.profile.max_turns, 100);
    assert.equal(got.body.profile.revision, 2);
    const list = await dispatch('/api/models/exec-profiles', 'GET');
    assert.equal(list.body.profiles.length, 1);
    assert.equal(list.body.baseline.source, 'baseline');

    const facts = brain.workerRouteProfileFacts('zai-default');
    assert.equal(facts.execution_profiles['glm-5.2']['claude-code'].max_turns, 100);
    assert.equal(facts.execution_profiles['glm-5.2']['codex-cli'].source, 'baseline');
    brain.upsertModelFacts({ model_id: 'glm-5.2', vendor: 'zai', max_output_tokens: 65536, source: 'manual' });
    assert.equal(brain.workerRouteProfileFacts('zai-default').max_output_tokens_facts['glm-5.2'], 65536);

    insertProvider(db, { id: 'bare', type: 'openai' });
    insertModel(db, { id: 'bare:mystery', providerId: 'bare', modelId: 'mystery' });
    assert.equal(brain.workerRouteProfileFacts('bare').max_output_tokens_facts.mystery, null);
    assert.equal(brain.workerRouteProfileFacts('bare').execution_profiles.mystery['claude-code'].source, 'baseline');

    assert.deepEqual((await dispatch(item, 'DELETE')).body, { ok: true, deleted: 1 });
    assert.equal((await dispatch(item, 'GET')).body.profile.source, 'baseline');
  } finally {
    closeFixtureDb();
  }
});

test('worker route feed resolves a max-output fact through the identity id; PUT /api/models/facts/:id records a manual fact', async () => {
  const db = openFixtureDb();
  try {
    insertProvider(db, { id: 'zai-modal', type: 'modal' });
    insertModel(db, { id: 'zai-modal:glm-5-3', providerId: 'zai-modal', modelId: 'glm-5-3' });
    insertModel(db, { id: 'zai-modal:glm-5-2-fp8', providerId: 'zai-modal', modelId: 'glm-5-2-fp8' });
    insertModel(db, { id: 'zai-modal:mystery-x', providerId: 'zai-modal', modelId: 'mystery-x' });
    require('../llm/model-identity').rebuildIdentityMap(brain);
    assert.equal(brain.getDb().prepare("SELECT m.identity_id AS i FROM model_identity_map m JOIN model_registry r ON r.id = m.registry_id WHERE r.model_id = 'glm-5-3'").get()?.i, 'zai/glm-5.3');

    // A manual PUT over an existing litellm row keeps context/costs.
    brain.upsertModelFacts({
      model_id: 'glm-5.3', vendor: 'zai', context_window: 1048576, max_output_tokens: 1048576,
      cost_per_1m_input: 1, cost_per_1m_output: 3, cost_per_1m_cache_read: 0.2, cost_per_1m_cache_write: 0.5,
      source: 'litellm', source_key: 'litellm:glm-5.3',
    });
    brain.upsertModelFacts({ model_id: 'glm-5-2-fp8', vendor: 'zai', max_output_tokens: 4096, source: 'litellm' });
    const url = '/api/models/facts/glm-5.3';
    const evidence = 'https://docs.z.ai/guides/llm/glm-5.3';

    // Validation refusals for the manual fact PUT.
    for (const bad of [
      { max_output_tokens: 1.5, source_key: evidence },
      { max_output_tokens: 0, source_key: evidence },
      { max_output_tokens: -5, source_key: evidence },
      { max_output_tokens: '128000', source_key: evidence },
      { context_window: 0, source_key: evidence },
      { max_output_tokens: 128000 },
      { max_output_tokens: 128000, source_key: '  ' },
      { source_key: evidence },
    ]) assert.equal((await dispatch(url, 'PUT', bad)).status, 400, JSON.stringify(bad));
    assert.equal(brain.getModelFacts('glm-5.3').source, 'litellm');

    const put = await dispatch(url, 'PUT', { max_output_tokens: 128000, source_key: evidence });
    assert.equal(put.status, 200);
    assert.equal(put.body.ok, true);
    assert.equal(put.body.fact.max_output_tokens, 128000);
    assert.equal(put.body.fact.context_window, 1048576);
    assert.equal(put.body.fact.cost_per_1m_output, 3);
    assert.equal(put.body.fact.source, 'manual');
    assert.equal(put.body.fact.source_key, evidence);
    // A later litellm sync cannot overwrite it.
    brain.upsertModelFacts({ model_id: 'glm-5.3', vendor: 'zai', max_output_tokens: 999, source: 'litellm' });
    assert.equal(brain.getModelFacts('glm-5.3').max_output_tokens, 128000);

    // The worker route feed resolves max-output facts through the identity id.
    const facts = brain.workerRouteProfileFacts('zai-modal').max_output_tokens_facts;
    assert.equal(facts['glm-5-3'], 128000);
    assert.equal(facts['glm-5-2-fp8'], 4096, 'own row still wins');
    assert.equal(facts['mystery-x'], null);

    // The feed carries display-only per-model pricing alongside
    // max_output_tokens_facts. glm-5-3 resolves through its identity's model_facts
    // row (glm-5.3, priced above); mystery-x is unpriced and must be null, never 0.
    const pricing = brain.workerRouteProfileFacts('zai-modal').pricing;
    assert.deepEqual(pricing['glm-5-3'], {
      input: 1, output: 3, cacheRead: 0.2, cacheWrite: 0.5, source: 'model-facts',
    });
    assert.deepEqual(Object.keys(pricing['glm-5-2-fp8']).sort(), ['cacheRead', 'cacheWrite', 'input', 'output', 'source'],
      'every priced value carries exactly the feed contract shape');
    assert.equal(pricing['mystery-x'], null, 'an unknown model is null, never 0');
  } finally {
    closeFixtureDb();
  }
});

// The delegate-prefs admin API.
test('delegate prefs: PUT validates (400 delegate_pref_invalid), GET returns the effective pick with its ladder, DELETE falls back a rung', async () => {
  const db = openFixtureDb();
  try {
    const url = '/api/models/delegate-prefs';
    for (const bad of [
      { scope_key: 'global', lane: 'native', model: 'm' },
      { scope_key: 'default:claude', lane: 'bogus', model: 'm' },
      { scope_key: 'default:claude', lane: 'routed' },
      { scope_key: 'default:claude', lane: 'inherit', model: 'x' },
    ]) {
      const r = await dispatch(url, 'PUT', bad);
      assert.equal(r.status, 400, JSON.stringify(bad));
      assert.equal(r.body.error, 'delegate_pref_invalid');
      assert.equal(typeof r.body.message, 'string');
    }
    assert.equal((await dispatch(url, 'PUT', [1])).status, 400);

    // nothing stored: the vendor rung, with an empty ladder above it
    const vendor = await dispatch(`${url}?ctm_session_id=sess-1&agent=codex`, 'GET');
    assert.equal(vendor.status, 200);
    assert.equal(vendor.body.effective.source, 'vendor');
    assert.deepEqual(vendor.body.ladder.map((r) => r.rung), ['session', 'default', 'vendor']);

    const put = await dispatch(url, 'PUT', {
      scope_key: 'default:claude', lane: 'routed', model: 'glm-5.2', identity_id: 'zai/glm-5.2', route_id: 'zai-default', display: 'GLM 5.2',
    });
    assert.equal(put.status, 200);
    assert.equal(put.body.row.scope_key, 'default:claude');
    assert.equal((await dispatch(url, 'PUT', { scope_key: 'session:sess-1', lane: 'native', model: 'opus' })).status, 200);

    const session = await dispatch(`${url}?ctm_session_id=sess-1&agent=claude`, 'GET');
    assert.equal(session.body.effective.source, 'session');
    assert.equal(session.body.effective.model, 'opus');
    assert.equal(session.body.ladder.find((r) => r.rung === 'default').value.route_id, 'zai-default');
    const noSession = await dispatch(`${url}?agent=claude`, 'GET');
    assert.equal(noSession.body.effective.source, 'default');
    assert.equal(noSession.body.effective.display, 'GLM 5.2');

    assert.equal((await dispatch(`${url}?ctm_session_id=sess-1`, 'GET')).status, 400);
    assert.equal((await dispatch(`${url}?agent=gemini`, 'GET')).status, 400);
    assert.equal((await dispatch(`${url}?agent=claude&ctm_session_id=bad%20id`, 'GET')).status, 400);

    assert.deepEqual((await dispatch(`${url}/session%3Asess-1`, 'DELETE')).body, { ok: true, deleted: 1 });
    assert.equal((await dispatch(`${url}?ctm_session_id=sess-1&agent=claude`, 'GET')).body.effective.source, 'default');
    assert.equal((await dispatch(`${url}/not-a-scope`, 'DELETE')).status, 400);
    assert.equal((await dispatch(`${url}/default%3Aclaude`, 'DELETE')).body.deleted, 1);
    assert.equal((await dispatch(`${url}?agent=claude`, 'GET')).body.effective.source, 'vendor');
  } finally {
    closeFixtureDb();
  }
});

// `opencode` is a
// first-class lead agent in this store. Its bottom rung is `inherit` -- CTM names NO OpenCode model
// literal -- and its default:opencode row is read only when the request names the opencode agent.
test('delegate prefs: opencode falls back to its inherit vendor rung, a default:opencode row wins, and an unknown agent is refused', async () => {
  const db = openFixtureDb();
  try {
    const url = '/api/models/delegate-prefs';

    // (1) nothing stored: the vendor rung is INHERIT with an empty model, and the claude ladder is
    // read from its own default:claude row -- never from opencode's.
    const vendor = await dispatch(`${url}?ctm_session_id=s1&agent=opencode`, 'GET');
    assert.equal(vendor.status, 200);
    assert.equal(vendor.body.effective.lane, 'inherit');
    assert.equal(vendor.body.effective.model, '');
    assert.equal(vendor.body.effective.source, 'vendor');
    const vendorRung = vendor.body.ladder.find((r) => r.rung === 'vendor');
    assert.deepEqual(vendorRung.value, {
      lane: 'inherit', model: '', route_id: '', identity_id: '', display: '', effort: '', updated_at: null,
    }, 'the opencode vendor rung carries no model literal at all');
    const claudeBefore = await dispatch(`${url}?ctm_session_id=s1&agent=claude`, 'GET');
    assert.equal(claudeBefore.body.effective.source, 'vendor');

    // (2) a stored default:opencode native row outranks the vendor rung.
    const put = await dispatch(url, 'PUT', { scope_key: 'default:opencode', lane: 'native', model: 'zai-coding-plan/glm-5.3' });
    assert.equal(put.status, 200);
    assert.equal(put.body.row.scope_key, 'default:opencode');
    assert.equal(put.body.row.lane, 'native');
    const stored = await dispatch(`${url}?ctm_session_id=s1&agent=opencode`, 'GET');
    assert.equal(stored.body.effective.source, 'default');
    assert.equal(stored.body.effective.model, 'zai-coding-plan/glm-5.3');
    assert.equal(stored.body.ladder.find((r) => r.rung === 'default').value.model, 'zai-coding-plan/glm-5.3');

    // (3) the opencode default never leaks into another agent: claude's effective is what it was
    // before the PUT (still its own vendor rung).
    const claudeAfter = await dispatch(`${url}?ctm_session_id=s1&agent=claude`, 'GET');
    assert.equal(claudeAfter.body.effective.source, 'vendor');
    assert.deepEqual(claudeAfter.body.effective, claudeBefore.body.effective, 'the claude answer is untouched by default:opencode');

    // (4) an agent outside the list is refused with the exact message the store's own validator uses.
    const gemini = await dispatch(`${url}?agent=gemini`, 'GET');
    assert.equal(gemini.status, 400);
    assert.equal(gemini.body.error, 'delegate_pref_invalid');
    assert.equal(gemini.body.message, 'agent: must be claude, codex or opencode');
  } finally {
    closeFixtureDb();
  }
});
