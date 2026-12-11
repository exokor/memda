'use strict';

// Verify contract: verifyPending()/confirm()/
// reject() against a real temp brain DB. Every LLM call in this file is a
// scripted fake (llmCaller) -- NEVER a real network call (hard rule).

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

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
  testDir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-model-identity-verify-'));
  brain.closeDb(true);
  brain.initDb(path.join(testDir, 'brain.db'));
  return brain.getDb();
}

function closeFixtureDb() {
  brain.closeDb(true);
  if (testDir) fs.rmSync(testDir, { recursive: true, force: true });
  testDir = undefined;
}

function insertProvider(db, { id, type }) {
  db.prepare('INSERT INTO model_providers (id, name, type, enabled) VALUES (?, ?, ?, 1)').run(id, id, type);
}

function insertModel(db, { id, providerId, modelId }) {
  db.prepare(`
    INSERT INTO model_registry (id, provider_id, model_id, display_name, enabled)
    VALUES (?, ?, ?, ?, 1)
  `).run(id, providerId, modelId, modelId);
}

const AGREE_VERDICT = {
  same_as: 'zai/glm-5.2',
  proposed: { maker: 'zai', family: 'glm', version: '5.2', tier: '', variant: 'nvfp4', revision: '' },
  confidence: 0.95,
  evidence: [{ kind: 'digits', ref: 'p-as-decimal: 5p2 -> 5.2' }],
};

// A verdict naming the row's CURRENT identity is
// 'unchanged', so the 'proposed' path needs a verdict naming a DIFFERENT
// offered candidate (zai/glm-5, seeded as its own registry row).
const PROPOSE_VERDICT = {
  same_as: 'zai/glm-5',
  proposed: { maker: 'zai', family: 'glm', version: '5', tier: '', variant: 'nvfp4', revision: '' },
  confidence: 0.95,
  evidence: [{ kind: 'digits', ref: 'digits' }],
};

function scriptedDisagreeCaller() {
  let n = 0;
  return async () => {
    n += 1;
    if (n === 1) return JSON.stringify(AGREE_VERDICT);
    return JSON.stringify({
      same_as: 'zai/glm-5',
      proposed: { maker: 'zai', family: 'glm', version: '5', tier: '', variant: 'nvfp4', revision: '' },
      confidence: 0.95,
      evidence: [{ kind: 'digits', ref: 'digits' }],
    });
  };
}

test('scripted swap-order agreement -> proposed, variant carried, corrections row has both verdicts/agreed=1/prompt_hash/model', async () => {
  const db = openFixtureDb();
  try {
    insertProvider(db, { id: 'zai-default', type: 'zai' });
    insertProvider(db, { id: 'modal-eval', type: 'modal' });
    insertModel(db, { id: 'zai-default:glm-5.2', providerId: 'zai-default', modelId: 'glm-5.2' });
    insertModel(db, { id: 'zai-default:glm-5', providerId: 'zai-default', modelId: 'glm-5' });
    insertModel(db, { id: 'modal-eval:glm5p2-nvfp4-eval', providerId: 'modal-eval', modelId: 'glm5p2-nvfp4-eval' });

    const { rebuildIdentityMap, verifyPending } = require('../llm/model-identity');
    rebuildIdentityMap(brain);

    let calls = 0;
    const llmCaller = async () => { calls += 1; return JSON.stringify(PROPOSE_VERDICT); };
    const result = await verifyPending(brain, { llmCaller });

    assert.equal(calls, 2, 'exactly two swap-order completions for the one low-confidence row');
    assert.equal(result.proposed, 1);
    assert.equal(result.disputed, 0);

    const row = db.prepare('SELECT * FROM model_identity_map WHERE registry_id = ?').get('modal-eval:glm5p2-nvfp4-eval');
    assert.equal(row.status, 'proposed');
    assert.equal(row.identity_id, 'zai/glm-5');
    assert.equal(row.variant, 'nvfp4');

    const corrections = db.prepare('SELECT * FROM model_identity_corrections WHERE registry_id = ?').all('modal-eval:glm5p2-nvfp4-eval');
    assert.equal(corrections.length, 1);
    const [correction] = corrections;
    assert.equal(correction.agreed, 1);
    assert.ok(correction.prompt_hash.length > 0);
    assert.ok(correction.model !== undefined);
    assert.ok(JSON.parse(correction.verdict_a_json).same_as === 'zai/glm-5');
    assert.ok(JSON.parse(correction.verdict_b_json).same_as === 'zai/glm-5');
  } finally {
    closeFixtureDb();
  }
});

test('scripted swap-order disagreement -> disputed, routing unchanged, exactly one audit row', async () => {
  const db = openFixtureDb();
  try {
    insertProvider(db, { id: 'zai-default', type: 'zai' });
    insertProvider(db, { id: 'modal-eval', type: 'modal' });
    insertModel(db, { id: 'zai-default:glm-5.2', providerId: 'zai-default', modelId: 'glm-5.2' });
    insertModel(db, { id: 'modal-eval:glm5p2-nvfp4-eval', providerId: 'modal-eval', modelId: 'glm5p2-nvfp4-eval' });

    const { rebuildIdentityMap, verifyPending } = require('../llm/model-identity');
    rebuildIdentityMap(brain);
    const before = db.prepare('SELECT identity_id FROM model_identity_map WHERE registry_id = ?').get('modal-eval:glm5p2-nvfp4-eval');

    const result = await verifyPending(brain, { llmCaller: scriptedDisagreeCaller() });

    assert.equal(result.disputed, 1);
    assert.equal(result.proposed, 0);

    const row = db.prepare('SELECT * FROM model_identity_map WHERE registry_id = ?').get('modal-eval:glm5p2-nvfp4-eval');
    assert.equal(row.status, 'disputed');
    assert.equal(row.identity_id, before.identity_id, 'identity/routing unchanged on disagreement');

    const corrections = db.prepare('SELECT * FROM model_identity_corrections WHERE registry_id = ?').all('modal-eval:glm5p2-nvfp4-eval');
    assert.equal(corrections.length, 1);
    assert.equal(corrections[0].agreed, 0);
  } finally {
    closeFixtureDb();
  }
});

test('malformed JSON verdict -> disputed, never written as a proposal', async () => {
  const db = openFixtureDb();
  try {
    insertProvider(db, { id: 'zai-default', type: 'zai' });
    insertProvider(db, { id: 'modal-eval', type: 'modal' });
    insertModel(db, { id: 'zai-default:glm-5.2', providerId: 'zai-default', modelId: 'glm-5.2' });
    insertModel(db, { id: 'modal-eval:glm5p2-nvfp4-eval', providerId: 'modal-eval', modelId: 'glm5p2-nvfp4-eval' });

    const { rebuildIdentityMap, verifyPending } = require('../llm/model-identity');
    rebuildIdentityMap(brain);

    const result = await verifyPending(brain, { llmCaller: async () => 'not json at all {{{' });

    assert.equal(result.disputed, 1);
    assert.equal(result.proposed, 0);
    const row = db.prepare('SELECT * FROM model_identity_map WHERE registry_id = ?').get('modal-eval:glm5p2-nvfp4-eval');
    assert.equal(row.status, 'disputed');
  } finally {
    closeFixtureDb();
  }
});

test('a confirmed row is skipped by a later verify batch', async () => {
  const db = openFixtureDb();
  try {
    insertProvider(db, { id: 'zai-default', type: 'zai' });
    insertProvider(db, { id: 'modal-eval', type: 'modal' });
    insertModel(db, { id: 'zai-default:glm-5.2', providerId: 'zai-default', modelId: 'glm-5.2' });
    insertModel(db, { id: 'modal-eval:glm5p2-nvfp4-eval', providerId: 'modal-eval', modelId: 'glm5p2-nvfp4-eval' });

    const { rebuildIdentityMap, verifyPending, confirm } = require('../llm/model-identity');
    rebuildIdentityMap(brain);

    confirm(brain, 'modal-eval:glm5p2-nvfp4-eval', { identityId: 'zai/glm-5.2' });
    const row = db.prepare('SELECT * FROM model_identity_map WHERE registry_id = ?').get('modal-eval:glm5p2-nvfp4-eval');
    assert.equal(row.status, 'confirmed');

    let calls = 0;
    const result = await verifyPending(brain, { llmCaller: async () => { calls += 1; return JSON.stringify(AGREE_VERDICT); } });
    assert.equal(calls, 0, 'a confirmed row must never be re-verified');
    assert.equal(result.verified, 0);
  } finally {
    closeFixtureDb();
  }
});

test('reject() falls back to a singleton identity (provider_type/raw_model_id)', async () => {
  const db = openFixtureDb();
  try {
    insertProvider(db, { id: 'zai-default', type: 'zai' });
    insertProvider(db, { id: 'modal-eval', type: 'modal' });
    insertModel(db, { id: 'zai-default:glm-5.2', providerId: 'zai-default', modelId: 'glm-5.2' });
    insertModel(db, { id: 'modal-eval:glm5p2-nvfp4-eval', providerId: 'modal-eval', modelId: 'glm5p2-nvfp4-eval' });

    const { rebuildIdentityMap, reject } = require('../llm/model-identity');
    rebuildIdentityMap(brain);

    const row = reject(brain, 'modal-eval:glm5p2-nvfp4-eval');
    assert.equal(row.status, 'rejected');
    assert.equal(row.identity_id, 'modal/glm5p2-nvfp4-eval');

    const identity = db.prepare('SELECT * FROM model_identity WHERE identity_id = ?').get('modal/glm5p2-nvfp4-eval');
    assert.ok(identity, 'singleton identity row created');

    const corrections = db.prepare('SELECT * FROM model_identity_corrections WHERE registry_id = ?').all('modal-eval:glm5p2-nvfp4-eval');
    assert.equal(corrections.length, 1);
    assert.equal(corrections[0].decided_by, 'user');
    assert.equal(corrections[0].decision, 'rejected');
    assert.equal(corrections[0].to_identity_id, 'modal/glm5p2-nvfp4-eval');
  } finally {
    closeFixtureDb();
  }
});

test('a batch of 20 low-confidence rows issues exactly 40 completions; the 21st row waits', async () => {
  const db = openFixtureDb();
  try {
    insertProvider(db, { id: 'modal-eval', type: 'modal' });
    for (let i = 0; i < 21; i += 1) {
      insertModel(db, { id: `modal-eval:opaque-team-${i}`, providerId: 'modal-eval', modelId: `opaque-team-${i}-deploy` });
    }
    const { rebuildIdentityMap, verifyPending } = require('../llm/model-identity');
    rebuildIdentityMap(brain);
    const lowConfidenceCount = db.prepare(`SELECT COUNT(*) AS c FROM model_identity_map WHERE status = 'grammar' AND confidence < 0.9`).get().c;
    assert.equal(lowConfidenceCount, 21, 'sanity: every modal row parses low-confidence via generic/modal-freeform');

    let calls = 0;
    const result = await verifyPending(brain, {
      llmCaller: async () => { calls += 1; return JSON.stringify({ same_as: null, proposed: { maker: '', family: '', version: '', tier: '' }, confidence: 0.5, evidence: [] }); },
    });

    assert.equal(calls, 40, 'exactly 2 completions per row, 20 rows, no unbounded loop');
    assert.equal(result.verified, 20);
    const stillGrammar = db.prepare(`SELECT COUNT(*) AS c FROM model_identity_map WHERE status = 'grammar'`).get().c;
    assert.equal(stillGrammar, 1, 'the 21st row is untouched, waiting for the next call');
  } finally {
    closeFixtureDb();
  }
});

test('same_as=null agreed verdict upserts a NEW model_identity row in the same write as the map-row update', async () => {
  const db = openFixtureDb();
  try {
    insertProvider(db, { id: 'modal-eval', type: 'modal' });
    insertModel(db, { id: 'modal-eval:widget-3-pro', providerId: 'modal-eval', modelId: 'widget-3-pro' });
    const { rebuildIdentityMap, verifyPending } = require('../llm/model-identity');
    rebuildIdentityMap(brain);

    const beforeIdentity = db.prepare('SELECT * FROM model_identity WHERE identity_id = ?').get('acme/widget-3-pro');
    assert.equal(beforeIdentity, undefined, 'sanity: acme/widget-3-pro does not exist yet -- nothing registered it');

    // same_as null on both, but the two verdicts still name a maker the
    // row's own grammar pass could not (unknown/widget-3-pro) -- the
    // "new identity, not one of the offered candidates" case.
    // The new row is the GRAMMAR's decomposition with the
    // verdict's maker as a hint -- the LLM's own family/version strings
    // ('3.0' here) never reach model_identity.
    const verdict = {
      same_as: null,
      proposed: { maker: 'acme', family: 'widget', version: '3.0', tier: 'pro', variant: 'nvfp4', revision: '' },
      confidence: 0.95,
      evidence: [{ kind: 'digits', ref: 'p-as-decimal: 5p2 -> 5.2' }],
    };
    const result = await verifyPending(brain, { llmCaller: async () => JSON.stringify(verdict) });

    assert.equal(result.proposed, 1);
    const identity = db.prepare('SELECT * FROM model_identity WHERE identity_id = ?').get('acme/widget-3-pro');
    assert.ok(identity, 'the new identity row was created before/with the map-row write -- never a dangling identity_id');
    assert.equal(identity.maker, 'acme');
    assert.equal(identity.family, 'widget');
    assert.equal(identity.version, '3', "grammar's version, not the LLM's '3.0'");
    assert.equal(identity.tier, 'pro');

    const row = db.prepare('SELECT * FROM model_identity_map WHERE registry_id = ?').get('modal-eval:widget-3-pro');
    assert.equal(row.identity_id, 'acme/widget-3-pro');
    assert.equal(row.status, 'proposed');
  } finally {
    closeFixtureDb();
  }
});

test('confirm() with an identity_id override that names no real model_identity row is rejected, never written', async () => {
  const db = openFixtureDb();
  try {
    insertProvider(db, { id: 'zai-default', type: 'zai' });
    insertProvider(db, { id: 'modal-eval', type: 'modal' });
    insertModel(db, { id: 'zai-default:glm-5.2', providerId: 'zai-default', modelId: 'glm-5.2' });
    insertModel(db, { id: 'modal-eval:glm5p2-nvfp4-eval', providerId: 'modal-eval', modelId: 'glm5p2-nvfp4-eval' });

    const { rebuildIdentityMap, confirm } = require('../llm/model-identity');
    rebuildIdentityMap(brain);
    const before = db.prepare('SELECT identity_id, status FROM model_identity_map WHERE registry_id = ?').get('modal-eval:glm5p2-nvfp4-eval');

    const result = confirm(brain, 'modal-eval:glm5p2-nvfp4-eval', { identityId: 'nobody/made-this-up' });

    assert.equal(result.ok, false);
    assert.equal(result.code, 'identity_not_found');
    const after = db.prepare('SELECT identity_id, status FROM model_identity_map WHERE registry_id = ?').get('modal-eval:glm5p2-nvfp4-eval');
    assert.deepEqual(after, before, 'the map row must be completely untouched -- never a dangling identity_id');
    assert.equal(db.prepare('SELECT 1 FROM model_identity WHERE identity_id = ?').get('nobody/made-this-up'), undefined);
  } finally {
    closeFixtureDb();
  }
});

test('an agreed same_as naming an identity that was never offered as a candidate -> disputed with reason same_as_not_offered', async () => {
  const db = openFixtureDb();
  try {
    // Only 'zai/glm-5.2' can ever be offered here (the only other identity
    // sharing family 'glm' or digits '5.2'); the scripted verdict instead
    // agrees on a hallucinated id that is neither offered nor the row's own
    // current identity.
    insertProvider(db, { id: 'zai-default', type: 'zai' });
    insertProvider(db, { id: 'modal-eval', type: 'modal' });
    insertModel(db, { id: 'zai-default:glm-5.2', providerId: 'zai-default', modelId: 'glm-5.2' });
    insertModel(db, { id: 'modal-eval:glm5p2-nvfp4-eval', providerId: 'modal-eval', modelId: 'glm5p2-nvfp4-eval' });

    const { rebuildIdentityMap, verifyPending } = require('../llm/model-identity');
    rebuildIdentityMap(brain);
    const before = db.prepare('SELECT identity_id FROM model_identity_map WHERE registry_id = ?').get('modal-eval:glm5p2-nvfp4-eval');

    const hallucinated = {
      same_as: 'zai/glm-9.9-does-not-exist',
      proposed: { maker: 'zai', family: 'glm', version: '9.9', tier: '', variant: 'nvfp4', revision: '' },
      confidence: 0.95,
      evidence: [{ kind: 'digits', ref: 'digits' }],
    };
    const result = await verifyPending(brain, { llmCaller: async () => JSON.stringify(hallucinated) });

    assert.equal(result.disputed, 1);
    assert.equal(result.proposed, 0);
    const row = db.prepare('SELECT * FROM model_identity_map WHERE registry_id = ?').get('modal-eval:glm5p2-nvfp4-eval');
    assert.equal(row.status, 'disputed');
    assert.equal(row.identity_id, before.identity_id, 'a not-offered same_as must never change routing');

    const [correction] = db.prepare('SELECT * FROM model_identity_corrections WHERE registry_id = ?').all('modal-eval:glm5p2-nvfp4-eval');
    assert.deepEqual(JSON.parse(correction.proposed_json), { reason: 'same_as_not_offered', canonical_a: null, canonical_b: null });
  } finally {
    closeFixtureDb();
  }
});

test('candidate blocking uses the grammar parse, not a bare regex over the raw id (fireworks accounts/ path)', async () => {
  const db = openFixtureDb();
  try {
    insertProvider(db, { id: 'openai-default', type: 'openai' });
    insertProvider(db, { id: 'fireworks-default', type: 'fireworks-ai' });
    // parseModelId('widgetron-2.0', {providerType:'openai'}) -> family
    // 'widgetron', version '2.0', confidence 1.0 -- a normal high-confidence
    // candidate identity, never itself re-verified.
    insertModel(db, { id: 'openai-default:widgetron-2.0', providerId: 'openai-default', modelId: 'widgetron-2.0' });
    // parseModelId('accounts/acme/models/widgetron-2p0', {providerType:'fireworks-ai'})
    // -> family 'widgetron', version '2.0' too, confidence 0.8 (< 0.9, goes
    // through verify). A bare regex over the RAW id would instead block on
    // the family token "accounts" (the first run of letters in the path)
    // and never find the widgetron candidate at all -- the fix resolves the
    // family via parseModelId's fireworks grammar instead of a hand-rolled regex.
    insertModel(db, { id: 'fireworks-default:accounts/acme/models/widgetron-2p0', providerId: 'fireworks-default', modelId: 'accounts/acme/models/widgetron-2p0' });

    const { rebuildIdentityMap, verifyPending } = require('../llm/model-identity');
    rebuildIdentityMap(brain);

    let capturedCandidates = null;
    await verifyPending(brain, {
      llmCaller: async ({ candidates }) => {
        if (!capturedCandidates) capturedCandidates = candidates;
        return JSON.stringify({
          same_as: 'openai/widgetron-2.0',
          proposed: { maker: 'openai', family: 'widgetron', version: '2.0', tier: '', variant: '', revision: '' },
          confidence: 0.95,
          evidence: [{ kind: 'digits', ref: 'digits' }],
        });
      },
    });

    assert.ok(capturedCandidates, 'the fireworks row went through verify (confidence 0.8 < 0.9)');
    assert.ok(
      capturedCandidates.some((c) => c.identity_id === 'openai/widgetron-2.0'),
      `expected openai/widgetron-2.0 among candidates (grammar-derived family "widgetron", not the raw-id regex's "accounts"), got ${JSON.stringify(capturedCandidates)}`,
    );
  } finally {
    closeFixtureDb();
  }
});

test('the captured prompt never carries more than 8 candidates nor any key/header/base_url material', async () => {
  const db = openFixtureDb();
  try {
    insertProvider(db, { id: 'zai-default', type: 'zai' });
    insertProvider(db, { id: 'modal-eval', type: 'modal' });
    insertModel(db, { id: 'zai-default:glm-5.2', providerId: 'zai-default', modelId: 'glm-5.2' });
    insertModel(db, { id: 'modal-eval:glm5p2-nvfp4-eval', providerId: 'modal-eval', modelId: 'glm5p2-nvfp4-eval' });

    const { rebuildIdentityMap, verifyPending } = require('../llm/model-identity');
    rebuildIdentityMap(brain);

    const capturedPrompts = [];
    await verifyPending(brain, {
      llmCaller: async ({ system, user }) => {
        capturedPrompts.push(`${system}\n${user}`);
        return JSON.stringify(AGREE_VERDICT);
      },
    });

    assert.ok(capturedPrompts.length >= 2);
    for (const prompt of capturedPrompts) {
      const parsedUser = JSON.parse(prompt.split('\n').slice(1).join('\n'));
      assert.ok(Array.isArray(parsedUser.candidates));
      assert.ok(parsedUser.candidates.length <= 8);
      // The makers list rides along, sorted by slug, slug + display only.
      const { loadMakers } = require('../llm/model-makers');
      const expectedMakers = [...loadMakers().bySlug.values()].map((m) => ({ slug: m.slug, display: m.display })).sort((x, y) => (x.slug < y.slug ? -1 : 1));
      assert.deepEqual(parsedUser.makers, expectedMakers);
      for (const forbidden of ['api_key', 'Authorization', 'base_url', 'custom_headers', 'ca_cert', 'portkey-int-']) {
        assert.ok(!prompt.includes(forbidden), `prompt must never contain ${forbidden}`);
      }
    }
  } finally {
    closeFixtureDb();
  }
});

// -- The disputed rows -------------------------------------------

const MODAL_ID = 'modal-eval:glm5p2-nvfp4-eval';

function seedGlmFixture(db) {
  insertProvider(db, { id: 'zai-default', type: 'zai' });
  insertProvider(db, { id: 'modal-eval', type: 'modal' });
  insertModel(db, { id: 'zai-default:glm-5.2', providerId: 'zai-default', modelId: 'glm-5.2' });
  insertModel(db, { id: MODAL_ID, providerId: 'modal-eval', modelId: 'glm5p2-nvfp4-eval' });
  require('../llm/model-identity').rebuildIdentityMap(brain);
}

function seedPinRow(db) {
  insertProvider(db, { id: 'ollama-local', type: 'ollama' });
  insertModel(db, { id: 'ollama-local:gemma4:26b', providerId: 'ollama-local', modelId: 'gemma4:26b' });
  brain.setModelDefault('model_identity', 'ollama-local:gemma4:26b');
}

function stubClients(chatImpl) {
  const clientMod = require('../llm/client');
  const real = { createClient: clientMod.createClient, getDefaultClient: clientMod.getDefaultClient };
  const created = [];
  const chatArgs = [];
  clientMod.createClient = (type, config) => {
    created.push({ type, config });
    return { chat: async (args) => { chatArgs.push(args); return chatImpl(args); } };
  };
  clientMod.getDefaultClient = () => { throw new Error('getDefaultClient must never be used by the identity verify job'); };
  return { created, chatArgs, restore() { Object.assign(clientMod, real); } };
}

test('verifyPending with NO injected caller calls the PINNED row\'s provider + model (stubbed client, no network) -> proposed', async () => {
  const db = openFixtureDb();
  const stub = stubClients(async () => ({ text: JSON.stringify(PROPOSE_VERDICT), model: 'gemma4:26b' }));
  try {
    seedGlmFixture(db);
    insertModel(db, { id: 'zai-default:glm-5', providerId: 'zai-default', modelId: 'glm-5' });
    require('../llm/model-identity').rebuildIdentityMap(brain);
    seedPinRow(db);
    const { verifyPending } = require('../llm/model-identity');
    const result = await verifyPending(brain, {});
    assert.equal(stub.chatArgs.length, 2);
    assert.equal(stub.chatArgs[0].model, 'gemma4:26b');
    assert.equal(stub.created[0].type, 'ollama', 'client built from the pinned row provider type');
    assert.equal(result.proposed, 1);
    assert.equal(result.errored, 0);
    assert.equal(db.prepare('SELECT status FROM model_identity_map WHERE registry_id = ?').get(MODAL_ID).status, 'proposed');
  } finally {
    stub.restore();
    closeFixtureDb();
  }
});

test('no model_identity pin -> no call at all, reason no_verify_pin, skipped = candidate count', async () => {
  const db = openFixtureDb();
  const stub = stubClients(async () => ({ text: '{}' }));
  try {
    seedGlmFixture(db);
    const { verifyPending } = require('../llm/model-identity');
    const result = await verifyPending(brain, {});
    assert.equal(stub.chatArgs.length, 0);
    assert.equal(stub.created.length, 0);
    assert.equal(result.reason, 'no_verify_pin');
    assert.equal(result.verified, 0);
    assert.ok(result.skipped >= 1);
  } finally {
    stub.restore();
    closeFixtureDb();
  }
});

test('pin lookup THROWS -> no call (never the tier default)', async () => {
  const db = openFixtureDb();
  const stub = stubClients(async () => ({ text: '{}' }));
  try {
    seedGlmFixture(db);
    seedPinRow(db);
    const throwing = Object.create(brain);
    throwing.getModelDefault = () => { throw new Error('Brain owner worker request timed out: brainCall'); };
    const { verifyPending } = require('../llm/model-identity');
    const result = await verifyPending(throwing, {});
    assert.equal(stub.chatArgs.length, 0);
    assert.equal(result.reason, 'no_verify_pin');
  } finally {
    stub.restore();
    closeFixtureDb();
  }
});

test('scheduleVerifyIfLowConfidence with no pin logs once and schedules nothing', async () => {
  const db = openFixtureDb();
  const stub = stubClients(async () => ({ text: '{}' }));
  const warns = [];
  const realWarn = console.warn;
  console.warn = (...a) => { warns.push(a.join(' ')); };
  try {
    seedGlmFixture(db);
    const { scheduleVerifyIfLowConfidence, _pendingVerify } = require('../llm/model-identity');
    assert.equal(scheduleVerifyIfLowConfidence(brain, 3), null);
    assert.equal(scheduleVerifyIfLowConfidence(brain, 3), null);
    assert.equal(_pendingVerify(), null);
    assert.equal(stub.chatArgs.length, 0);
    assert.ok(warns.filter((w) => w.includes('no model_identity pin')).length <= 1);
  } finally {
    console.warn = realWarn;
    stub.restore();
    closeFixtureDb();
  }
});

test('a caller throw leaves the row grammar, records decision=error, counts errored (never disputed); 60-min backoff, eligible again after', async () => {
  const db = openFixtureDb();
  try {
    seedGlmFixture(db);
    const { verifyPending } = require('../llm/model-identity');
    let calls = 0;
    const boom = async () => { calls += 1; throw new Error('socket hang up'); };

    const first = await verifyPending(brain, { llmCaller: boom });
    assert.equal(first.errored, 1);
    assert.equal(first.disputed, 0);
    assert.equal(db.prepare('SELECT status FROM model_identity_map WHERE registry_id = ?').get(MODAL_ID).status, 'grammar');
    const corr = db.prepare('SELECT * FROM model_identity_corrections WHERE registry_id = ?').all(MODAL_ID);
    assert.equal(corr.length, 1);
    assert.equal(corr[0].decision, 'error');
    assert.equal(corr[0].agreed, 0);
    assert.match(JSON.parse(corr[0].verdict_a_json).error, /socket hang up/);

    const callsAfterFirst = calls;
    const second = await verifyPending(brain, { llmCaller: boom });
    assert.equal(second.verified, 0, 'row skipped within the hour');
    assert.equal(calls, callsAfterFirst);

    const later = await verifyPending(brain, { llmCaller: boom, now: Date.now() + 61 * 60 * 1000 });
    assert.equal(later.verified, 1, 'eligible again after the hour');
    assert.equal(later.errored, 1);
  } finally {
    closeFixtureDb();
  }
});

test('repair flips rows poisoned by the broken default caller (disputed + "Cannot destructure") back to grammar; genuine disputes stay', async () => {
  const db = openFixtureDb();
  try {
    seedGlmFixture(db);
    const store = require('../brain/model-identity-store');
    const err = { error: JSON.stringify({ error: "Cannot destructure property 'system' of 'undefined' as it is undefined." }) };
    store.recordVerifyDisputed(db, { registryId: MODAL_ID, verdictA: err, verdictB: err, model: '', provider: null, promptHash: 'h', proposedJson: '{}' });
    assert.equal(db.prepare('SELECT status FROM model_identity_map WHERE registry_id = ?').get(MODAL_ID).status, 'disputed');
    assert.equal(store.repairErrorDisputes(db), 1);
    assert.equal(db.prepare('SELECT status FROM model_identity_map WHERE registry_id = ?').get(MODAL_ID).status, 'grammar');

    store.recordVerifyDisputed(db, { registryId: MODAL_ID, verdictA: { same_as: 'a' }, verdictB: { same_as: 'b' }, model: '', provider: null, promptHash: 'h', proposedJson: '{}' });
    assert.equal(store.repairErrorDisputes(db), 0, 'a genuine disagreement is not repaired');
    assert.equal(db.prepare('SELECT status FROM model_identity_map WHERE registry_id = ?').get(MODAL_ID).status, 'disputed');
  } finally {
    closeFixtureDb();
  }
});

// -- Parser tolerance + JSON mode ---------------------------------------

test('_parseVerdict accepts a ```json fenced reply and a prose-wrapped reply; still null without proposed', () => {
  const { _parseVerdict } = require('../llm/model-identity');
  const body = JSON.stringify(AGREE_VERDICT);
  assert.deepEqual(_parseVerdict('```json\n' + body + '\n```'), AGREE_VERDICT);
  assert.deepEqual(_parseVerdict('```\n' + body + '```'), AGREE_VERDICT);
  assert.deepEqual(_parseVerdict('Here is my answer: ' + body + ' Hope that helps.'), AGREE_VERDICT);
  assert.equal(_parseVerdict('```json\n{"classification":"fireworks","grammar_rule":null}\n```'), null);
  assert.equal(_parseVerdict('not json at all'), null);
});

test('default caller requests JSON mode for ollama and openai-compatible pins, not for others; prompt names the exact keys', async () => {
  const { _defaultLlmCaller, _buildVerifyPrompt } = require('../llm/model-identity');
  const seen = [];
  const clientMod = require('../llm/client');
  const real = clientMod.createClient;
  clientMod.createClient = () => ({ chat: async (args) => { seen.push(args); return { text: '{}' }; } });
  try {
    for (const type of ['ollama', 'openai-compatible', 'openai', 'zai']) {
      await _defaultLlmCaller(null, { system: 's', user: 'u' }, { model: 'm', providerId: 'p', providerRow: { type } });
    }
  } finally {
    clientMod.createClient = real;
  }
  const { VERDICT_SCHEMA } = require('../llm/model-identity');
  const schemaFormat = { type: 'json_schema', name: 'model_identity_verdict', schema: VERDICT_SCHEMA };
  assert.deepEqual(seen.map((a) => a.responseFormat), [schemaFormat, schemaFormat, schemaFormat, undefined]);
  const { system } = _buildVerifyPrompt({ provider_type: 'x', model_id: 'y', display_name: 'y', confidence: 0.5 }, []);
  for (const key of ['"proposed"', '"same_as"', '"confidence"', '"evidence"', '"maker"', '"revision"', 'grammar_rule|url']) assert.ok(system.includes(key), key);
});

// -- Call parameters come from the pinned row --

test('the pinned provider row\'s reasoning_effort_default is sent; maxTokens is 1200; timeout is 60 s (no more 400/20000)', async () => {
  const db = openFixtureDb();
  const stub = stubClients(async () => ({ text: JSON.stringify(AGREE_VERDICT), model: 'gemma4:26b' }));
  const realTimeout = AbortSignal.timeout;
  const timeouts = [];
  AbortSignal.timeout = (ms) => { timeouts.push(ms); return realTimeout.call(AbortSignal, ms); };
  try {
    seedGlmFixture(db);
    seedPinRow(db);
    db.prepare("UPDATE model_providers SET reasoning_effort_default = 'medium' WHERE id = 'ollama-local'").run();
    const { verifyPending } = require('../llm/model-identity');
    await verifyPending(brain, {});
    assert.equal(stub.chatArgs.length, 2);
    for (const args of stub.chatArgs) {
      assert.equal(args.reasoningEffort, 'medium');
      assert.equal(args.maxTokens, 1200);
      assert.ok(args.signal instanceof AbortSignal);
    }
    assert.deepEqual(timeouts, [60000, 60000]);
  } finally {
    AbortSignal.timeout = realTimeout;
    stub.restore();
    closeFixtureDb();
  }
});

test('a pinned row with no reasoning default sends reasoningEffort "low"', async () => {
  const db = openFixtureDb();
  const stub = stubClients(async () => ({ text: JSON.stringify(AGREE_VERDICT), model: 'gemma4:26b' }));
  try {
    seedGlmFixture(db);
    seedPinRow(db);
    const { verifyPending } = require('../llm/model-identity');
    await verifyPending(brain, {});
    assert.deepEqual(stub.chatArgs.map((a) => a.reasoningEffort), ['low', 'low']);
    assert.deepEqual(stub.chatArgs.map((a) => a.maxTokens), [1200, 1200]);
  } finally {
    stub.restore();
    closeFixtureDb();
  }
});

test('_verifyCallParams: row default wins, blank/absent falls to low; timeout constant sits inside the 5 s..300 s clamp', () => {
  const { _verifyCallParams, VERIFY_MAX_TOKENS, VERIFY_TIMEOUT_MS } = require('../llm/model-identity');
  assert.equal(_verifyCallParams({ providerRow: { reasoning_effort_default: 'high' } }).reasoningEffort, 'high');
  assert.equal(_verifyCallParams({ providerRow: { reasoning_effort_default: '  ' } }).reasoningEffort, 'low');
  assert.equal(_verifyCallParams({ providerRow: {} }).reasoningEffort, 'low');
  assert.equal(_verifyCallParams(null).reasoningEffort, 'low');
  const p = _verifyCallParams({ providerRow: {} });
  assert.equal(p.maxTokens, VERIFY_MAX_TOKENS);
  assert.equal(VERIFY_MAX_TOKENS, 1200);
  assert.equal(p.timeoutMs, VERIFY_TIMEOUT_MS);
  assert.ok(p.timeoutMs >= 5000 && p.timeoutMs <= 300000);
});

// -- Verdict replay ------------------------
// A 61-row set of verdict pairs (fixture: raw verdict texts, model_id,
// provider_type, and a maker label with its source). Pure functions: each pair
// is re-run through _parseVerdict and _agree under the CURRENT grammar (the
// row's current identity is parseModelId(model_id), not what the fixture itself
// assumed), so the outcome table below is what the verify job would do today.
const verdictPairs = require('../tests/fixtures/model-identity-recorded-verdict-pairs.json');
const { _agree, _canonicalIdentityOf, _parseVerdict } = require('../llm/model-identity');
const { parseModelId } = require('../llm/model-id-grammar');

const currentIdentityOf = (pair) => parseModelId(pair.model_id, { providerType: pair.provider_type }).identity.id;

function outcomeOf(pair, mutate) {
  const a = _parseVerdict(pair.verdict_a_text);
  const b = _parseVerdict(pair.verdict_b_text);
  if (mutate) mutate(a, b);
  const result = _agree(a, b, { offeredIds: [], currentIdentityId: currentIdentityOf(pair), row: pair });
  const outcome = !result.agreed ? 'disputed' : (result.unchanged ? 'unchanged' : 'proposed');
  return { outcome, reason: result.reason || null, result };
}

const byId = (id) => verdictPairs.find((p) => p.id === id);
const outcomeKey = ({ outcome, reason }) => (outcome === 'disputed' ? `disputed:${reason}` : outcome);

// Row -> outcome under the current grammar and parser. A change that moves a
// row shows up here in review. Under the grammar most rows are
// 'unchanged' (the grammar now names the maker the fixture expected it to
// propose), so the interesting rows are the disputes and #22 (proposed).
// #3 (orca-mini -> microsoft, label example-author-one) and #14 (mythomax-l2-13b -> nous,
// label example-author-two) are the two WRONG proposals in the fixture: community
// fine-tunes/merges attributed to a famous ingredient's maker. A new wrong proposal,
// or either being fixed, fails this test. The replay passes offeredIds = [], so the
// second-route repeats of the Google models read same_as_not_offered here, where the
// fixture (identities already offered) proposed them.
const PROPOSALS_CONTRADICTING_LABEL = [3, 14];

const EXPECTED_OUTCOMES = {
  1: 'proposed', 2: 'disputed:low_confidence', 3: 'proposed', 4: 'disputed:low_confidence',
  5: 'disputed:low_confidence', 6: 'disputed:low_confidence', 7: 'disputed:low_confidence', 8: 'disputed:low_confidence',
  9: 'unchanged', 10: 'disputed:low_confidence', 11: 'disputed:low_confidence', 12: 'disputed:low_confidence',
  13: 'disputed:low_confidence', 14: 'proposed', 15: 'disputed:low_confidence', 16: 'disputed:low_confidence',
  17: 'unchanged', 18: 'unchanged', 19: 'unchanged', 20: 'unchanged',
  21: 'proposed', 22: 'disputed:same_as_not_offered', 23: 'disputed:same_as_not_offered', 24: 'proposed',
  25: 'disputed:same_as_not_offered', 26: 'proposed', 27: 'proposed', 28: 'proposed',
  29: 'proposed', 30: 'proposed', 31: 'proposed', 32: 'proposed',
  33: 'proposed', 34: 'proposed', 35: 'proposed', 36: 'disputed:same_as_not_offered',
  37: 'proposed', 38: 'proposed', 39: 'proposed', 40: 'proposed',
  41: 'disputed:same_as_not_offered', 42: 'proposed', 43: 'proposed', 44: 'proposed',
  45: 'proposed', 46: 'proposed', 47: 'proposed', 48: 'disputed:same_as_not_offered',
  49: 'disputed:same_as_not_offered', 50: 'disputed:same_as_not_offered', 51: 'disputed:same_as_not_offered', 52: 'disputed:same_as_not_offered',
  53: 'disputed:same_as_not_offered', 54: 'disputed:same_as_not_offered', 55: 'disputed:same_as_not_offered', 56: 'disputed:same_as_not_offered',
  57: 'disputed:same_as_not_offered', 58: 'proposed', 59: 'proposed', 60: 'proposed',
  61: 'disputed:same_as_not_offered',
};

test('replay: 61 recorded pairs -- no answer is unreadable because of its shape; outcome table matches; precision', () => {
  assert.equal(verdictPairs.length, 61);
  assert.deepEqual(verdictPairs.map((p) => p.id), Array.from({ length: 61 }, (_, i) => i + 1));
  for (const pair of verdictPairs) {
    assert.equal(Object.prototype.hasOwnProperty.call(pair, 'registry_id'), false, 'no registry id (personal tenant slug) in the fixture');
    assert.ok(['recorded-set'].includes(pair.label_source), `#${pair.id} label_source`);
  }
  const totals = { proposed: 0, unchanged: 0, disputed: 0 };
  const reasons = {};
  const lines = ['# id  outcome                              maker  label'];
  let proposals = 0;
  let proposalsRight = 0;
  const contradicting = [];
  let agreedLabelled = 0;
  let agreedRight = 0;
  for (const pair of verdictPairs) {
    const o = outcomeOf(pair);
    assert.equal(outcomeKey(o), EXPECTED_OUTCOMES[pair.id], `#${pair.id} ${pair.model_id}`);
    totals[o.outcome] += 1;
    if (o.outcome === 'disputed') reasons[o.reason] = (reasons[o.reason] || 0) + 1;
    const maker = o.result.agreed ? o.result.identityId.split('/')[0] : null;
    if (o.result.agreed && pair.label_maker) {
      agreedLabelled += 1;
      if (maker === pair.label_maker) agreedRight += 1;
    }
    if (o.outcome === 'proposed' && pair.label_maker) {
      proposals += 1;
      if (maker === pair.label_maker) proposalsRight += 1;
      else contradicting.push(pair.id);
    }
    lines.push(`# ${String(pair.id).padStart(3)}  ${outcomeKey(o).padEnd(36)} ${String(maker)}  ${pair.label_maker}`);
  }
  lines.push(`# totals: proposed=${totals.proposed} unchanged=${totals.unchanged} disputed=${totals.disputed}`);
  lines.push(`# disputes by reason: ${JSON.stringify(reasons)}`);
  lines.push(`# precision (proposals with a label): ${proposalsRight}/${proposals}; precision (agreed pairs with a label, unknown maker counts as wrong): ${agreedRight}/${agreedLabelled}`);
  console.log(lines.join('\n'));

  // No pair fails because of answer shape.
  assert.equal(reasons.unparsed || 0, 0, 'no pair is unparsed (the flat shape is read)');
  assert.deepEqual(totals, { proposed: 28, unchanged: 5, disputed: 28 });
  assert.deepEqual(reasons, { low_confidence: 12, same_as_not_offered: 16 });
  // Precision >= 0.90. The proposal-only figure is 0/0 under
  // the grammar (it names the maker itself), so the agreed-pair figure
  // (proposed + unchanged) is the one with a denominator.
  assert.deepEqual(contradicting, PROPOSALS_CONTRADICTING_LABEL, 'proposals whose maker contradicts the label');
  assert.ok(agreedLabelled >= 30, `agreed labelled pairs: ${agreedLabelled}`);
  assert.ok(agreedRight / agreedLabelled >= 0.90, `agreed precision ${agreedRight}/${agreedLabelled}`);
});

test('replay: the two known wrong proposals are still proposed with the wrong maker (orca-mini -> microsoft, mythomax-l2-13b -> nous)', () => {
  for (const id of PROPOSALS_CONTRADICTING_LABEL) {
    assert.equal(outcomeOf(byId(id)).outcome, 'proposed', '#' + id);
  }
  assert.equal(byId(3).label_maker, 'example-author-one');
  assert.equal(byId(14).label_maker, 'example-author-two');
});

test('replay: the flat answer shape is read as if the keys were inside proposed', () => {
  const flat = _parseVerdict('{"maker":"google","family":"imagen","version":"3.0","tier":null,"variant":null,"revision":"002","same_as":null,"confidence":0.9,"evidence":[{"kind":"url","ref":"x"}]}');
  assert.deepEqual(flat.proposed, { maker: 'google', family: 'imagen', version: '3.0', tier: null, variant: null, revision: '002' });
  assert.equal(flat.same_as, null);
  assert.equal(flat.confidence, 0.9);
  assert.equal(flat.evidence.length, 1);
  assert.equal(flat.maker, undefined, 'the six keys move into proposed');
  const bare = _parseVerdict('{"maker":"google","family":"imagen"}');
  assert.deepEqual([bare.evidence, bare.confidence], [[], 0]);
  assert.equal(_parseVerdict('{"proposed":"google"}'), null);
  assert.equal(_parseVerdict('{"maker":"google","evidence":"x"}'), null, 'a present but non-list evidence is still unreadable');
});

// Hostile cases: none of these may end 'proposed'.
const HOSTILE_ROW = { model_id: 'accounts/fireworks/models/rolm-ocr', provider_type: 'fireworks-ai' };
const hostileVerdict = (over = {}) => ({
  proposed: { maker: 'example-maker', family: 'rolm', version: null, tier: null, variant: null, revision: null },
  same_as: null,
  confidence: 0.95,
  evidence: [{ kind: 'url', ref: 'https://example.test' }],
  ...over,
});
const hostileAgree = (a, b, over = {}) => _agree(a, b, { offeredIds: [], currentIdentityId: 'unknown/rolm-ocr', row: HOSTILE_ROW, ...over });

test('hostile: a flat answer with no evidence and no confidence is a dispute, never a proposal', () => {
  const flat = _parseVerdict('{"maker":"example-maker","family":"rolm"}');
  const r = hostileAgree(flat, flat);
  assert.equal(r.agreed, false);
  assert.equal(r.reason, 'no_evidence');
  const withEvidence = _parseVerdict('{"maker":"example-maker","family":"rolm","evidence":[{"kind":"url","ref":"x"}]}');
  assert.equal(hostileAgree(withEvidence, withEvidence).reason, 'low_confidence', 'a missing confidence reads as 0');
});

test('hostile: a maker written as another maker\'s alias normalises (not a spelling dispute); an unknown maker is flagged new_maker', () => {
  const nousA = hostileVerdict({ proposed: { maker: 'NousResearch', family: 'hermes' } });
  const nousB = hostileVerdict({ proposed: { maker: 'nous-research', family: 'hermes' } });
  const row = { model_id: 'accounts/fireworks/models/mystery-7b', provider_type: 'fireworks-ai' };
  const r = _agree(nousA, nousB, { offeredIds: [], currentIdentityId: 'unknown/mystery-7b', row });
  assert.equal(r.agreed, true);
  assert.equal(r.identityId, 'nous/mystery-7b', 'both spellings reach the makers-file slug');
  assert.equal(r.newMaker, undefined, 'nous is in the makers file');
  const newA = hostileVerdict({ proposed: { maker: 'Example Maker AI' } });
  const newB = hostileVerdict({ proposed: { maker: 'example-maker' } });
  const n = _agree(newA, newB, { offeredIds: [], currentIdentityId: 'unknown/mystery-7b', row });
  assert.equal(n.identityId, 'example-maker/mystery-7b');
  assert.equal(n.newMaker, true);
});

test('hostile: a same_as that was never offered is a dispute with that reason', () => {
  const v = hostileVerdict({ same_as: 'example-maker/rolm-ocr-9000' });
  const r = hostileAgree(v, v);
  assert.equal(r.agreed, false);
  assert.equal(r.reason, 'same_as_not_offered');
});

test('hostile: a verdict maker that contradicts the grammar\'s maker is a dispute, and so is a same_as naming another maker', () => {
  const row = { model_id: 'gemma-3-27b', provider_type: 'ollama' };
  const grammarMaker = parseModelId(row.model_id, { providerType: row.provider_type }).identity.maker;
  assert.equal(grammarMaker, 'google');
  const v = hostileVerdict({ proposed: { maker: 'meta', family: 'gemma' } });
  const r = _agree(v, v, { offeredIds: [], currentIdentityId: currentIdentityOf(row), row });
  assert.equal(r.agreed, false);
  assert.equal(r.reason, 'maker_conflicts_with_grammar');
  const via = hostileVerdict({ proposed: { maker: 'meta' }, same_as: 'google/gemma-3-27b-x' });
  const s = _agree(via, via, { offeredIds: ['google/gemma-3-27b-x'], currentIdentityId: 'unknown/gemma-3-27b', row });
  assert.equal(s.agreed, false);
  assert.equal(s.reason, 'maker_conflicts_with_grammar');
});

test('agreement reasons: unparsed, no_evidence, low_confidence, different_identity are all reported', () => {
  const v = hostileVerdict();
  assert.equal(hostileAgree(null, v).reason, 'unparsed');
  assert.equal(hostileAgree(v, hostileVerdict({ evidence: [] })).reason, 'no_evidence');
  assert.equal(hostileAgree(v, hostileVerdict({ confidence: 0.79 })).reason, 'low_confidence');
  const other = hostileVerdict({ proposed: { maker: null, family: 'rolm' }, same_as: 'other/rolm' });
  assert.equal(hostileAgree(v, other, { offeredIds: ['other/rolm'] }).reason, 'different_identity');
});

test('canonical: confidence < 0.8 or missing evidence disputes even when the ids are equal', () => {
  const pair = byId(9);
  assert.equal(outcomeOf(pair, (a) => { a.confidence = 0.79; }).outcome, 'disputed');
  assert.equal(outcomeOf(pair, (a, b) => { b.confidence = 0.5; }).outcome, 'disputed');
  assert.equal(outcomeOf(pair, (a, b) => { a.confidence = 0.8; b.confidence = 0.8; }).outcome, 'unchanged');
  assert.equal(outcomeOf(pair, (a) => { a.evidence = []; }).outcome, 'disputed');
});

test('canonical: same_as = the current identity is ignored; an unoffered same_as disputes with a reason; an offered DIFFERENT one wins', () => {
  const pair = byId(9);
  const current = currentIdentityOf(pair);
  const echo = outcomeOf(pair, (a) => { a.same_as = current; });
  assert.equal(echo.outcome, 'unchanged');
  const bad = outcomeOf(pair, (a, b) => { a.same_as = 'x/made-up'; b.same_as = 'x/made-up'; });
  assert.equal(bad.outcome, 'disputed');
  assert.equal(bad.result.reason, 'same_as_not_offered');
  // A synthetic placeholder org/model pair. The fixture verdict texts carry a
  // maker that need not match this placeholder, so the maker is overridden to
  // match — which keeps the agreement path (rather than the maker-conflict
  // path) what this case exercises.
  const withSameAs = (text) => {
    const parsed = _parseVerdict(text);
    return { ...parsed, proposed: { ...parsed.proposed, maker: 'example-org' }, same_as: 'example-org/example-model-v2' };
  };
  const a = withSameAs(pair.verdict_a_text);
  const b = withSameAs(pair.verdict_b_text);
  const offered = _agree(a, b, { offeredIds: ['example-org/example-model-v2'], currentIdentityId: current, row: pair });
  assert.equal(offered.agreed, true);
  assert.equal(offered.identityId, 'example-org/example-model-v2');
  assert.equal(offered.newIdentity, undefined);
});

test('canonical: both say maker unknown with the same parse -> UNCHANGED (agreed id = current)', () => {
  const pair = byId(21);
  assert.equal(outcomeOf(byId(9)).outcome, 'unchanged');
  const v = { same_as: null, proposed: { maker: 'unknown', family: 'imagegeneration' }, confidence: 0.9, evidence: [{ kind: 'grammar_rule', ref: 'x' }] };
  const r = _agree(v, v, { offeredIds: [], currentIdentityId: 'unknown/imagegeneration', row: pair });
  assert.equal(r.agreed, true);
  assert.equal(r.unchanged, true);
  assert.equal(r.newIdentity, undefined);
});

test('_canonicalIdentityOf: null for null verdict, all-empty proposal, unoffered same_as; current same_as ignored; hint resolved through the grammar', () => {
  const row = { model_id: 'accounts/fireworks/models/whisper-v3', provider_type: 'fireworks-ai', identity_id: 'unknown/whisper-v3' };
  const empty = { maker: null, family: '', version: null, tier: null, variant: null, revision: null };
  assert.equal(_canonicalIdentityOf(null, row), null);
  assert.equal(_canonicalIdentityOf({ proposed: empty, same_as: null }, row), null);
  assert.equal(_canonicalIdentityOf({ proposed: empty, same_as: 'example-org/example-model-v2' }, row, { offeredIds: ['example-org/example-model-v2'] }), null);
  assert.equal(_canonicalIdentityOf({ proposed: { family: 'x' }, same_as: 'nope/nope' }, row, { offeredIds: [] }), null);
  assert.equal(_canonicalIdentityOf({ proposed: { family: 'whisper' }, same_as: 'other/x' }, row, { offeredIds: ['other/x'] }), 'other/x');
  // The hint only fills a maker the grammar could not name: a row the grammar cannot attribute takes the verdict's maker.
  const opaque = { model_id: 'accounts/fireworks/models/rolm-ocr', provider_type: 'fireworks-ai' };
  assert.equal(_canonicalIdentityOf({ proposed: { maker: 'Example Maker' }, same_as: null }, opaque), 'example-maker/rolm-ocr');
});

test('UNCHANGED outcome: map row untouched (status grammar), corrections row decision=unchanged agreed=1 from=to, counted, row excluded from later candidates and not in pending', async () => {
  const db = openFixtureDb();
  try {
    insertProvider(db, { id: 'modal-eval', type: 'modal' });
    insertModel(db, { id: 'modal-eval:widget-3-pro', providerId: 'modal-eval', modelId: 'widget-3-pro' });
    const { rebuildIdentityMap, verifyPending } = require('../llm/model-identity');
    const store = require('../brain/model-identity-store');
    rebuildIdentityMap(brain);
    const before = db.prepare('SELECT * FROM model_identity_map WHERE registry_id = ?').get('modal-eval:widget-3-pro');
    assert.equal(before.status, 'grammar');

    const verdict = { same_as: null, proposed: { maker: 'unknown', family: 'widget', version: '3', tier: 'pro' }, confidence: 0.9, evidence: [{ kind: 'grammar_rule', ref: 'modal-freeform' }] };
    let calls = 0;
    const llmCaller = async () => { calls += 1; return JSON.stringify(verdict); };
    const result = await verifyPending(brain, { llmCaller });
    assert.equal(result.unchanged, 1);
    assert.equal(result.proposed, 0);
    assert.equal(result.disputed, 0);

    const after = db.prepare('SELECT * FROM model_identity_map WHERE registry_id = ?').get('modal-eval:widget-3-pro');
    assert.deepEqual(after, before, 'map row is completely untouched');
    const [corr] = db.prepare('SELECT * FROM model_identity_corrections WHERE registry_id = ?').all('modal-eval:widget-3-pro');
    assert.equal(corr.decision, 'unchanged');
    assert.equal(corr.agreed, 1);
    assert.equal(corr.from_identity_id, before.identity_id);
    assert.equal(corr.to_identity_id, before.identity_id);

    assert.equal(store.listVerifyCandidateRows(db, { limit: 20, threshold: 0.9 }).length, 0, 'excluded from candidates, permanently');
    assert.equal(store.listVerifyCandidateRows(db, { limit: 20, threshold: 0.9, now: Date.now() + 10 * 24 * 3600 * 1000 }).length, 0, 'not a timed backoff');
    assert.equal(store.listPendingMapRows(db).length, 0, 'pending panel does not list unchanged rows');
    const again = await verifyPending(brain, { llmCaller });
    assert.equal(again.verified, 0);
    assert.equal(calls, 2, 'no re-verify');
  } finally {
    closeFixtureDb();
  }
});

test('prompt: system line tells the model same_as is only for a listed non-current candidate and what maker means', () => {
  const { _buildVerifyPrompt } = require('../llm/model-identity');
  const { system } = _buildVerifyPrompt({ provider_type: 'x', model_id: 'y', display_name: 'y', confidence: 0.5 }, []);
  assert.ok(/NOT the current/.test(system));
  assert.ok(/organisation that created the model/.test(system));
  assert.ok(/"unknown"/.test(system));
  // The three rules.
  assert.ok(/maker of a fine-tune is the organisation that released the fine-tune, not the maker of its base model/.test(system));
  assert.ok(/org\/ prefix in a model id names the uploader; it is evidence of the maker, not proof/.test(system));
  assert.ok(/use that entry's "slug" exactly; otherwise write the maker lower-case/.test(system));
});

// -- The DEFAULT caller against a local stub --
// No injected llmCaller and no stubbed client: verifyPending builds the real
// OpenAI-compatible client from the pinned provider row and talks HTTP to a
// server on 127.0.0.1 (never a real provider).

const STUB_VERDICT = { same_as: null, proposed: { maker: 'unknown', family: 'widget', version: '3', tier: 'pro' }, confidence: 0.9, evidence: [{ kind: 'grammar_rule', ref: 'modal-freeform' }] };

async function startChatStub(respond) {
  const http = require('node:http');
  const requests = [];
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
      requests.push({ url: req.url, body });
      const { status, json } = respond(body, requests.length);
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(json));
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    requests,
    baseUrl: `http://127.0.0.1:${server.address().port}/v1`,
    close: () => new Promise((resolve) => { server.close(resolve); server.closeAllConnections?.(); }),
  };
}

const completionOk = () => ({
  status: 200,
  json: { id: 'c1', object: 'chat.completion', model: 'stub-model', choices: [{ index: 0, message: { role: 'assistant', content: JSON.stringify(STUB_VERDICT) }, finish_reason: 'stop' }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } },
});

function seedStubPin(db, baseUrl, modalModels) {
  db.prepare('INSERT INTO model_providers (id, name, type, enabled, base_url, api_key_encrypted, reasoning_effort_default) VALUES (?, ?, ?, 1, ?, ?, ?)')
    .run('stub-oa', 'stub-oa', 'openai-compatible', baseUrl, 'stub-key', 'medium');
  insertModel(db, { id: 'stub-oa:gpt-4o-mini', providerId: 'stub-oa', modelId: 'gpt-4o-mini' });
  insertProvider(db, { id: 'modal-eval', type: 'modal' });
  for (const m of modalModels) insertModel(db, { id: `modal-eval:${m}`, providerId: 'modal-eval', modelId: m });
  require('../llm/model-identity').rebuildIdentityMap(brain);
  brain.setModelDefault('model_identity', 'stub-oa:gpt-4o-mini');
}

test('the default caller sends response_format json_schema with VERDICT_SCHEMA, plus reasoning effort and max tokens', async () => {
  const db = openFixtureDb();
  const stub = await startChatStub(() => completionOk());
  try {
    seedStubPin(db, stub.baseUrl, ['widget-3-pro']);
    const { verifyPending, VERDICT_SCHEMA } = require('../llm/model-identity');
    const result = await verifyPending(brain, { limit: 1 });
    assert.equal(result.errored, 0);
    assert.equal(result.unchanged, 1);
    assert.equal(result.response_format, 'json_schema');
    assert.equal(stub.requests.length, 2, 'two calls per row');
    for (const { url, body } of stub.requests) {
      assert.equal(url, '/v1/chat/completions');
      assert.equal(body.response_format.type, 'json_schema');
      assert.equal(body.response_format.json_schema.strict, true);
      assert.deepEqual(body.response_format.json_schema.schema, VERDICT_SCHEMA);
      assert.equal(body.reasoning_effort, 'medium');
      assert.equal(body.max_completion_tokens, 1200);
      assert.equal(body.model, 'gpt-4o-mini');
    }
  } finally {
    await stub.close();
    closeFixtureDb();
  }
});

test('a 400 naming the response format is retried once as json_object and the rest of the run sends json_object first', async () => {
  const db = openFixtureDb();
  const stub = await startChatStub((body) => (body.response_format && body.response_format.type === 'json_schema'
    ? { status: 400, json: { error: { message: 'response_format json_schema is not supported', type: 'invalid_request_error' } } }
    : completionOk()));
  try {
    seedStubPin(db, stub.baseUrl, ['widget-3-pro', 'widget-4-pro']);
    const { verifyPending } = require('../llm/model-identity');
    const result = await verifyPending(brain, { limit: 2 });
    assert.equal(result.errored, 0);
    assert.equal(result.unchanged, 2);
    assert.equal(result.response_format, 'json_object');
    const formats = stub.requests.map((r) => r.body.response_format.type);
    assert.deepEqual(formats, ['json_schema', 'json_object', 'json_object', 'json_object', 'json_object'], 'request 1 rejected, request 2 is its retry, every later request starts as json_object');
  } finally {
    await stub.close();
    closeFixtureDb();
  }
});

test('a 400 that does not name the response format is a plain error (row stays grammar, errored), never a downgrade', async () => {
  const db = openFixtureDb();
  const stub = await startChatStub(() => ({ status: 400, json: { error: { message: 'context length exceeded', type: 'invalid_request_error' } } }));
  try {
    seedStubPin(db, stub.baseUrl, ['widget-3-pro']);
    const { verifyPending } = require('../llm/model-identity');
    const result = await verifyPending(brain, { limit: 1 });
    assert.equal(result.errored, 1);
    assert.equal(result.response_format, 'json_schema');
    assert.equal(stub.requests.length, 1, 'no retry');
  } finally {
    await stub.close();
    closeFixtureDb();
  }
});

test('a proposal naming a maker outside the makers file stores new_maker=true; a known maker does not', async () => {
  const db = openFixtureDb();
  try {
    insertProvider(db, { id: 'modal-eval', type: 'modal' });
    insertModel(db, { id: 'modal-eval:widget-3-pro', providerId: 'modal-eval', modelId: 'widget-3-pro' });
    insertModel(db, { id: 'modal-eval:gadget-9-pro', providerId: 'modal-eval', modelId: 'gadget-9-pro' });
    const { rebuildIdentityMap, verifyPending } = require('../llm/model-identity');
    rebuildIdentityMap(brain);
    const makerFor = (family) => (family === 'widget' ? 'Example Maker AI' : 'Nous Research');
    const llmCaller = async ({ row }) => JSON.stringify({
      same_as: null,
      proposed: { maker: makerFor(row.model_id.split('-')[0]), family: row.model_id.split('-')[0], version: null, tier: null, variant: null, revision: null },
      confidence: 0.9,
      evidence: [{ kind: 'url', ref: 'https://example.test' }],
    });
    const result = await verifyPending(brain, { llmCaller });
    assert.equal(result.proposed, 2);
    const proposed = (registryId) => JSON.parse(db.prepare('SELECT proposed_json FROM model_identity_corrections WHERE registry_id = ?').get(registryId).proposed_json);
    assert.equal(proposed('modal-eval:widget-3-pro').new_maker, true);
    assert.equal(proposed('modal-eval:gadget-9-pro').new_maker, undefined);
    // The pending projection returns the corrections row, so the flag survives verbatim.
    const store = require('../brain/model-identity-store');
    const pendingIds = store.listPendingMapRows(db).map((r) => r.registry_id);
    const corrections = store.listCorrectionsByRegistryIds(db, pendingIds);
    assert.ok(corrections.some((c) => JSON.parse(c.proposed_json).new_maker === true));
  } finally {
    closeFixtureDb();
  }
});

test('result.response_format reports what was actually sent -- none for an injected caller, no pin, or a provider outside the JSON-mode set', async () => {
  const { verifyPending } = require('../llm/model-identity');
  // injected caller
  let db = openFixtureDb();
  try {
    seedGlmFixture(db);
    const injected = await verifyPending(brain, { llmCaller: async () => JSON.stringify(AGREE_VERDICT) });
    assert.equal(injected.response_format, 'none');
  } finally {
    closeFixtureDb();
  }
  // no pin
  db = openFixtureDb();
  try {
    seedGlmFixture(db);
    const noPin = await verifyPending(brain, {});
    assert.equal(noPin.reason, 'no_verify_pin');
    assert.equal(noPin.response_format, 'none');
  } finally {
    closeFixtureDb();
  }
  // pinned provider type outside the JSON-mode set (zai)
  db = openFixtureDb();
  const stub = stubClients(async () => ({ text: JSON.stringify(AGREE_VERDICT), model: 'glm-5.2' }));
  try {
    seedGlmFixture(db);
    db.prepare("UPDATE model_providers SET reasoning_effort_default = 'low' WHERE id = 'zai-default'").run();
    brain.setModelDefault('model_identity', 'zai-default:glm-5.2');
    const zai = await verifyPending(brain, {});
    assert.ok(stub.chatArgs.length >= 2);
    assert.ok(stub.chatArgs.every((a) => a.responseFormat === undefined));
    assert.equal(zai.response_format, 'none');
  } finally {
    stub.restore();
    closeFixtureDb();
  }
});

test('onProgress fires once before the first row, then after every row including an errored one', async () => {
  const db = openFixtureDb();
  try {
    insertProvider(db, { id: 'modal-eval', type: 'modal' });
    for (let i = 0; i < 3; i += 1) {
      insertModel(db, { id: `modal-eval:opaque-team-${i}`, providerId: 'modal-eval', modelId: `opaque-team-${i}-deploy` });
    }
    const { rebuildIdentityMap, verifyPending } = require('../llm/model-identity');
    rebuildIdentityMap(brain);

    let n = 0;
    const events = [];
    const result = await verifyPending(brain, {
      llmCaller: async () => {
        n += 1;
        if (n <= 2) throw new Error('boom');
        return JSON.stringify({ same_as: null, proposed: { maker: '', family: '', version: '', tier: '' }, confidence: 0.5, evidence: [] });
      },
      onProgress: (p) => events.push({ ...p }),
    });

    assert.equal(events.length, 4);
    assert.deepEqual(events.map((e) => e.done), [0, 1, 2, 3]);
    assert.ok(events.every((e) => e.planned === 3));
    assert.equal(events[0].errored, 0);
    assert.equal(events[1].errored, 1, 'the error branch reports too');
    assert.ok(events[1].error instanceof Error);
    assert.equal(events[3].done, result.verified);
  } finally {
    closeFixtureDb();
  }
});

test('a throwing onProgress never breaks the run and warns once', async (t) => {
  const db = openFixtureDb();
  try {
    insertProvider(db, { id: 'modal-eval', type: 'modal' });
    for (let i = 0; i < 2; i += 1) {
      insertModel(db, { id: `modal-eval:opaque-team-${i}`, providerId: 'modal-eval', modelId: `opaque-team-${i}-deploy` });
    }
    const { rebuildIdentityMap, verifyPending } = require('../llm/model-identity');
    rebuildIdentityMap(brain);
    const warn = t.mock.method(console, 'warn', () => {});

    const result = await verifyPending(brain, {
      llmCaller: async () => JSON.stringify({ same_as: null, proposed: { maker: '', family: '', version: '', tier: '' }, confidence: 0.5, evidence: [] }),
      onProgress: () => { throw new Error('observer broke'); },
    });

    assert.equal(result.verified, 2);
    const observerWarnings = warn.mock.calls.filter((c) => /onProgress threw/.test(String(c.arguments[0])));
    assert.equal(observerWarnings.length, 1);
  } finally {
    closeFixtureDb();
  }
});

test('a pending scheduleRebuild debounce timer does not hold the process open', () => {
  const { spawnSync } = require('node:child_process');
  const script = `
    const { scheduleRebuild } = require('./llm/model-identity');
    scheduleRebuild({ getDb() { throw new Error('never reached'); } });
  `;
  // The debounce is 2000 ms; a child that is still alive at 1500 ms is killed
  // and reports an error, so a clean status 0 means the timer did not hold it.
  const result = spawnSync(process.execPath, ['-e', script], { cwd: path.join(__dirname, '..'), timeout: 1500, stdio: 'ignore' });
  assert.equal(result.error, undefined, 'the child exited on its own');
  assert.equal(result.status, 0);
});

// -- A configuration error ends the run and burns no row ---------------

test('a 401 answers the FIRST request, aborts with auth_rejected, writes no correction row and leaves every row a candidate', async () => {
  const db = openFixtureDb();
  const stub = await startChatStub(() => ({ status: 401, json: { error: { message: 'Incorrect API key provided', type: 'invalid_request_error', code: 'invalid_api_key' } } }));
  try {
    seedStubPin(db, stub.baseUrl, Array.from({ length: 20 }, (_, i) => `opaque-team-${i}-deploy`));
    const store = require('../brain/model-identity-store');
    const { rebuildIdentityMap, verifyPending } = require('../llm/model-identity');
    rebuildIdentityMap(brain);
    const before = store.listVerifyCandidateRows(db, { limit: 100 }).map((r) => r.registry_id);
    assert.ok(before.length >= 20);
    const events = [];
    const result = await verifyPending(brain, { limit: 20, onProgress: (p) => events.push({ ...p }) });
    assert.equal(stub.requests.length, 1, 'the first call of the pair failed, so exactly one request was made');
    assert.equal(result.aborted, true);
    assert.equal(result.abort_reason, 'auth_rejected');
    assert.equal(result.errored, 0);
    assert.equal(result.verified, 0, 'no row was processed');
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM model_identity_corrections').get().n, 0);
    assert.deepEqual(store.listVerifyCandidateRows(db, { limit: 100 }).map((r) => r.registry_id), before, 'no backoff: the same rows are still candidates');
    const last = events[events.length - 1];
    assert.equal(last.aborted, true);
    assert.equal(last.abort_reason, 'auth_rejected');
    assert.equal(last.done, 0);
    assert.ok(last.error instanceof Error);
  } finally {
    await stub.close();
    closeFixtureDb();
  }
});

test('a 500 on one row is an errored row with backoff and the run continues (unchanged behaviour)', async () => {
  const db = openFixtureDb();
  // The provider client runs with maxRetries: 0 (llm/openai.js), so the SDK does NOT
  // retry a 5xx — one request per attempt. Serve the 500 to the first row's first call
  // (request 1) only; the row is errored and the run proceeds to the second row, whose pair
  // then succeeds.
  const stub = await startChatStub((body, n) => (n <= 1
    ? { status: 500, json: { error: { message: 'upstream exploded', type: 'server_error' } } }
    : completionOk()));
  try {
    seedStubPin(db, stub.baseUrl, ['widget-3-pro', 'widget-4-pro']);
    const { verifyPending } = require('../llm/model-identity');
    const result = await verifyPending(brain, { limit: 2 });
    assert.equal(result.aborted, undefined);
    assert.equal(result.errored, 1);
    assert.equal(result.verified, 2);
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM model_identity_corrections WHERE decision = 'error'").get().n, 1);
  } finally {
    await stub.close();
    closeFixtureDb();
  }
});

test('the run record carries aborted/abort_reason/last_error, and an aborted run suppresses automatic re-runs until the provider row changes', async () => {
  const db = openFixtureDb();
  const stub = await startChatStub(() => ({ status: 403, json: { error: { message: 'forbidden', type: 'invalid_request_error' } } }));
  const mi = require('../llm/model-identity');
  mi._clearVerifyAbortSuppression();
  try {
    seedStubPin(db, stub.baseUrl, ['widget-3-pro']);
    const started = mi.startVerifyInBackground(brain);
    assert.equal(started.started, true);
    await started.result;
    const status = mi.getVerifyStatus(brain);
    assert.equal(status.run.aborted, true);
    assert.equal(status.run.abort_reason, 'auth_rejected');
    assert.equal(status.run.last_error.code, 'HTTP_403');
    assert.equal(status.run.last_error.hint, 'The provider rejected the API key.');
    const requestsAfterAbort = stub.requests.length;

    assert.equal(mi.scheduleVerifyIfLowConfidence(brain, 5), null, 'automatic re-run suppressed');
    assert.equal(stub.requests.length, requestsAfterAbort);

    // The provider row changes (a new key saved bumps updated_at): automatic runs resume.
    db.prepare("UPDATE model_providers SET updated_at = datetime('now', '+1 minute') WHERE id = 'stub-oa'").run();
    const guard = mi.scheduleVerifyIfLowConfidence(brain, 5);
    assert.ok(guard, 'a changed provider row lifts the suppression');
    await guard;
    assert.ok(stub.requests.length > requestsAfterAbort);
  } finally {
    mi._clearVerifyAbortSuppression();
    await stub.close();
    closeFixtureDb();
  }
});

// -- One transient network error must not end a run that was going well --

// Runs an 8-row verify whose injected caller throws EHOSTUNREACH on the request numbers in
// `failOn` (1-based, each row = 2 requests, a retry re-issues the pair). `wait` is injected so
// the 5 s retry pause never sleeps.
async function runUnreachableScenario(failOn) {
  const db = openFixtureDb();
  try {
    insertProvider(db, { id: 'modal-eval', type: 'modal' });
    for (let i = 0; i < 8; i += 1) {
      insertModel(db, { id: `modal-eval:opaque-team-${i}`, providerId: 'modal-eval', modelId: `opaque-team-${i}-deploy` });
    }
    const { rebuildIdentityMap, verifyPending } = require('../llm/model-identity');
    rebuildIdentityMap(brain);
    let n = 0;
    const waits = [];
    const result = await verifyPending(brain, {
      limit: 8,
      wait: async (ms) => { waits.push(ms); },
      llmCaller: async () => {
        n += 1;
        if (failOn.includes(n)) throw Object.assign(new Error('connect EHOSTUNREACH 192.0.2.9:443'), { code: 'EHOSTUNREACH' });
        return JSON.stringify({ same_as: null, proposed: { maker: '', family: '', version: '', tier: '' }, confidence: 0.5, evidence: [] });
      },
    });
    return { result, waits, requests: n };
  } finally {
    closeFixtureDb();
  }
}

test('an unreachable provider on the FIRST request aborts the run at once, no retry', async () => {
  const { result, waits } = await runUnreachableScenario([1]);
  assert.equal(result.aborted, true);
  assert.equal(result.abort_reason, 'unreachable');
  assert.equal(result.verified, 0);
  assert.deepEqual(waits, []);
});

test('one unreachable request at row 5 of 8 is retried after 5 s; the retry succeeds -> 8 verified, 0 errored, not aborted', async () => {
  const { result, waits } = await runUnreachableScenario([9]);
  assert.equal(result.aborted, undefined);
  assert.equal(result.verified, 8);
  assert.equal(result.errored, 0);
  assert.deepEqual(waits, [5000]);
});

test('unreachable at row 5 and again on its retry -> that row is errored, the run continues (7 verified rows + 1 errored, not aborted)', async () => {
  const { result, waits } = await runUnreachableScenario([9, 10]);
  assert.equal(result.aborted, undefined);
  assert.equal(result.errored, 1);
  assert.equal(result.verified, 8, 'every planned row was processed, one of them errored');
  assert.equal(result.proposed + result.unchanged + result.disputed, 7);
  assert.deepEqual(waits, [5000]);
});

test('three consecutive unreachable requests after earlier successes abort the run', async () => {
  // row 5: request 9 fails, its retry (10) fails, row 6's first request (11) fails -> third in a row.
  const { result } = await runUnreachableScenario([9, 10, 11]);
  assert.equal(result.aborted, true);
  assert.equal(result.abort_reason, 'unreachable');
  assert.equal(result.verified, 5, 'rows 1-4 verified and row 5 errored were processed; row 6 aborted');
  assert.equal(result.errored, 1);
});
