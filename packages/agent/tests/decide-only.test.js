'use strict';

// Decide-only is an IDENTITY property. A row
// whose model parses to maker typesafe + family jev is decide-only on ANY
// provider type, while typesafe/jev-router (family `jev-router`, a real chat
// product) and every other model are untouched.

const { test, describe, before, after } = require('node:test');
const assert = require('node:assert');
const Database = require('better-sqlite3');

const {
  DECIDE_ONLY_PROVIDER_TYPES,
  isDecideOnlyProviderType,
  isDecideOnlyModel,
} = require('../llm/decide-only');
const { loadMakers } = require('../llm/model-makers');
const { resolveWorkerModel } = require('../llm/worker-model-resolver');
// chatLinkVerdict() reuses the decide-only
// identity rule above, so its matrix lives beside these tests.
const {
  chatLinkVerdict,
  hasChatCapability,
  hasServedChat,
  LINK_REASONS,
  HAS_SERVED_CHAT_SQL,
} = require('../llm/chat-link-eligibility');
const { ensureModelUsageLedgerMigration17Schema } = require('../brain/model-usage-schema');

const OPENROUTER = 'openrouter';

// A brain-shaped fake: registry rows are supplied in-memory, the read handle is a
// real ledger db (null when the case never reaches the ledger).
function makeBrain({ rows = {}, db = null } = {}) {
  return {
    getModelRegistryEntry(id) {
      return Object.prototype.hasOwnProperty.call(rows, id) ? rows[id] : null;
    },
    getDb() {
      return db;
    },
  };
}

function insertLedgerRow(db, { id, providerType, modelId, providerId, status = 'success' }) {
  db.prepare(
    'INSERT INTO model_usage_ledger (id, provider_type, model_id, provider_id, status) VALUES (?, ?, ?, ?, ?)',
  ).run(id, providerType, modelId, providerId, status);
}

test('isDecideOnlyModel keys on the parsed identity, not the provider type', () => {
  // The Jev family is decide-only whatever provider type catalogues it.
  assert.equal(isDecideOnlyModel({ providerType: 'openrouter', modelId: 'typesafe/jev-1.13' }), true);
  assert.equal(isDecideOnlyModel({ providerType: 'openrouter', modelId: '~typesafe/jev-latest' }), true);
  assert.equal(isDecideOnlyModel({ providerType: 'openai-compatible-openrouter', modelId: 'typesafe/jev-1.13' }), true);
  assert.equal(isDecideOnlyModel({ providerType: 'openai-compatible-openrouter', modelId: '~typesafe/jev-latest' }), true);
  assert.equal(isDecideOnlyModel({ providerType: 'typesafe', modelId: '' }), true);
  assert.equal(isDecideOnlyModel({ providerType: 'typesafe', modelId: 'jev-latest' }), true);
  // A type-level match is not required, and must not leak to other models.
  assert.equal(isDecideOnlyModel({ providerType: 'openrouter', modelId: 'openai/gpt-x' }), false);
  assert.equal(isDecideOnlyModel({ providerType: 'openrouter', modelId: 'anthropic/claude-x' }), false);
  // typesafe/jev-router is a real chat product (family `jev-router`): the
  // identity rule leaves it alone. On a typesafe-typed row the pre-existing
  // type rule still applies (unchanged here).
  assert.equal(isDecideOnlyModel({ providerType: 'openrouter', modelId: 'typesafe/jev-router' }), false);
  assert.equal(isDecideOnlyModel({ providerType: 'typesafe', modelId: 'typesafe/jev-router' }), true);
  // A decide-only provider TYPE is still true even with no/odd model id.
  assert.equal(isDecideOnlyModel({ providerType: 'typesafe' }), true);
  assert.equal(isDecideOnlyModel(), false);
  assert.equal(DECIDE_ONLY_PROVIDER_TYPES.includes('typesafe'), true);
  assert.equal(isDecideOnlyProviderType('typesafe'), true);
  assert.equal(isDecideOnlyProviderType('openrouter'), false);
});

test('the maker loader keeps decide_only_families on the maker object', () => {
  const makers = loadMakers();
  const typesafe = makers.bySlug.get('typesafe');
  assert.ok(typesafe, 'the typesafe maker is catalogued');
  assert.deepStrictEqual([...typesafe.decide_only_families], ['jev']);
  assert.ok(Object.isFrozen(typesafe.decide_only_families));
  // Every maker carries the field; only typesafe declares a family.
  for (const [slug, maker] of makers.bySlug) {
    assert.ok(Array.isArray(maker.decide_only_families), `${slug} carries a decide_only_families array`);
    if (slug !== 'typesafe') assert.deepStrictEqual([...maker.decide_only_families], []);
  }
});

test('an invalid decide_only_families value fails loading', () => {
  const doc = (decideOnlyFamilies) => ({
    version: 1,
    makers: [{ slug: 'typesafe', display: 'TypeSafe AI', family_prefixes: ['jev'], decide_only_families: decideOnlyFamilies }],
  });
  assert.throws(() => loadMakers({ doc: doc(['Jev']) }), /decide_only_families entry "Jev" must be a non-empty lower-case family word/);
  assert.throws(() => loadMakers({ doc: doc([' ']) }), /decide_only_families must be an array of non-empty strings/);
  assert.throws(() => loadMakers({ doc: doc([1]) }), /decide_only_families must be an array of non-empty strings/);
  assert.throws(() => loadMakers({ doc: doc('jev') }), /decide_only_families must be an array of non-empty strings/);
  // A well-formed value loads.
  assert.deepStrictEqual([...loadMakers({ doc: doc(['jev', 'jev-router']) }).bySlug.get('typesafe').decide_only_families], ['jev', 'jev-router']);
});

// Lives here because the canonical worker-resolver test file
// (packages/agent/tests/worker-model-resolver.test.js) is not owned by this change; this
// asserts the same contract through the same public entry point.
test('resolveWorkerModel never chooses a decide-only Jev identity row', () => {
  const identityRow = (o) => Object.assign({
    status: 'grammar', kind: 'model', region: '', variant: '', revision: '',
    source: 'live', verification_status: 'verified',
  }, o);
  const jevRow = identityRow({
    registry_id: 'id-jev-or', identity_id: 'typesafe/jev', maker: 'typesafe', family: 'jev', version: '', tier: '',
    display_name: 'Jev', provider_id: 'openrouter-int-x', provider_type: 'openrouter',
    model_id: 'typesafe/jev-1.13', base_url: 'https://openrouter.ai/api/v1', provider_name: 'OpenRouter',
  });
  // typesafe/jev-router is a real chat product: it stays resolvable.
  const routerRow = identityRow({
    registry_id: 'id-jev-router', identity_id: 'typesafe/jev-router', maker: 'typesafe', family: 'jev-router', version: '', tier: '',
    display_name: 'Jev Router', provider_id: 'openrouter-int-x', provider_type: 'openrouter',
    model_id: 'typesafe/jev-router', base_url: 'https://openrouter.ai/api/v1', provider_name: 'OpenRouter',
  });
  const glmRow = identityRow({
    registry_id: 'id-glm', identity_id: 'zai/glm-5.2', maker: 'zai', family: 'glm', version: '5.2', tier: '',
    display_name: 'GLM 5.2', provider_id: 'zai-default', provider_type: 'zai',
    model_id: 'glm-5.2', base_url: 'https://api.z.ai/v1', provider_name: 'Z.AI',
  });
  const ctx = (identityRows) => ({
    routes: [], registryModels: [], agent: 'codex', identityRows,
    circuitFor: () => null, admissionFor: () => null, policyByMaker: {}, prefs: {},
  });

  // The only identity row for this family is decide-only: nothing to choose.
  const jevOnly = resolveWorkerModel('jev', ctx([jevRow]));
  assert.equal(jevOnly.ok, false, 'the decide-only identity is not a worker target');
  assert.equal(JSON.stringify(jevOnly).includes('typesafe/jev-1.13'), false);

  // Alongside other identities the decide-only row is never the answer.
  const mixed = ctx([jevRow, routerRow, glmRow]);
  const jev = resolveWorkerModel('jev', mixed);
  assert.equal(JSON.stringify(jev).includes('typesafe/jev-1.13'), false, 'the decide-only model is never chosen');
  const router = resolveWorkerModel('jev router', mixed);
  assert.equal(router.ok, true);
  assert.equal(router.model, 'typesafe/jev-router');
  const glm = resolveWorkerModel('glm 5.2', mixed);
  assert.equal(glm.ok, true, 'a non-decide-only identity still resolves');
  assert.equal(glm.identity_id, 'zai/glm-5.2');
});

// The chat-link-eligibility predicate (fallback-chain link eligibility):
// chatLinkVerdict() is a pure, synchronous predicate over a brain-shaped object
// (getModelRegistryEntry + getDb). A later step plans the real ledger schema on an
// in-memory better-sqlite3 handle. This file is at the unit tier: the tier
// classifier treats `:memory:` (and its requires-sqlite-module signal) as unit.
//
// Fixture ids are made up: no real provider id from any live brain appears here.
describe('chat-link-eligibility', () => {
  let db;

  before(() => {
    db = new Database(':memory:');
    ensureModelUsageLedgerMigration17Schema(db);
  });

  after(() => {
    if (db) db.close();
  });

  // -- Every reason, checked in the declared order -------------------------

  test('LINK_REASONS is the declared list, in order, frozen', () => {
    assert.deepStrictEqual([...LINK_REASONS], [
      'no_model',
      'decide_only',
      'no_registry_row',
      'disabled',
      'no_chat_capability',
      'inferred_unserved',
    ]);
    assert.ok(Object.isFrozen(LINK_REASONS));
  });

  test('a decide-only id with NO registry row reports decide_only, not no_registry_row', () => {
    const brain = makeBrain({ rows: {}, db });
    const verdict = chatLinkVerdict(brain, {
      providerId: 'or-account-a',
      providerType: OPENROUTER,
      modelId: 'typesafe/jev-1.13',
    });
    assert.deepStrictEqual(verdict, { ok: false, reason: 'decide_only' });
  });

  test('a blank model reports no_model even when everything else is bad', () => {
    const brain = makeBrain({ rows: {}, db });
    for (const modelId of ['', '   ', undefined, null, 7]) {
      const verdict = chatLinkVerdict(brain, {
        providerId: 'or-account-a',
        providerType: 'typesafe', // would be decide-only if the model were read first
        modelId,
      });
      assert.deepStrictEqual(verdict, { ok: false, reason: 'no_model' }, `modelId=${String(modelId)}`);
    }
  });

  test('a disabled row whose capabilities lack chat reports disabled', () => {
    const brain = makeBrain({
      rows: { 'or-account-a:vendor/embed-1': { enabled: 0, capabilities: [] } },
      db,
    });
    assert.deepStrictEqual(
      chatLinkVerdict(brain, { providerId: 'or-account-a', providerType: OPENROUTER, modelId: 'vendor/embed-1' }),
      { ok: false, reason: 'disabled' },
    );
    // enabled === false is the same refusal.
    const falsy = makeBrain({
      rows: { 'or-account-a:vendor/embed-1': { enabled: false, capabilities: [] } },
      db,
    });
    assert.deepStrictEqual(
      chatLinkVerdict(falsy, { providerId: 'or-account-a', providerType: OPENROUTER, modelId: 'vendor/embed-1' }),
      { ok: false, reason: 'disabled' },
    );
  });

  test('no registry row reports no_registry_row (also with an empty providerId)', () => {
    const brain = makeBrain({ rows: {}, db });
    assert.deepStrictEqual(
      chatLinkVerdict(brain, { providerId: 'or-account-a', providerType: OPENROUTER, modelId: 'vendor/chat-1' }),
      { ok: false, reason: 'no_registry_row' },
    );
    assert.deepStrictEqual(
      chatLinkVerdict(brain, { providerId: '', providerType: OPENROUTER, modelId: 'vendor/chat-1' }),
      { ok: false, reason: 'no_registry_row' },
    );
  });

  test('an empty capabilities array reports no_chat_capability', () => {
    const brain = makeBrain({
      rows: { 'or-account-a:vendor/embed-1': { enabled: 1, capabilities: [] } },
      db,
    });
    assert.deepStrictEqual(
      chatLinkVerdict(brain, { providerId: 'or-account-a', providerType: OPENROUTER, modelId: 'vendor/embed-1' }),
      { ok: false, reason: 'no_chat_capability' },
    );
  });

  test('exactly ["chat"] with no source column and no served evidence reports inferred_unserved', () => {
    const brain = makeBrain({
      rows: { 'or-account-a:vendor/chat-1': { enabled: 1, capabilities: ['chat'] } },
      db,
    });
    assert.deepStrictEqual(
      chatLinkVerdict(brain, { providerId: 'or-account-a', providerType: OPENROUTER, modelId: 'vendor/chat-1' }),
      { ok: false, reason: 'inferred_unserved' },
    );
  });

  // -- provenances that do not need served evidence --------------------------

  test('extra: a richer array with no source column is declared and needs no ledger row', () => {
    const brain = makeBrain({
      rows: { 'or-account-a:vendor/chat-tools': { enabled: 1, capabilities: ['chat', 'tools'] } },
      db, // no ledger rows at all
    });
    assert.deepStrictEqual(
      chatLinkVerdict(brain, { providerId: 'or-account-a', providerType: OPENROUTER, modelId: 'vendor/chat-tools' }),
      { ok: true, source: 'declared' },
    );
  });

  test('extra: a chat:true object with no source column is declared', () => {
    const brain = makeBrain({
      rows: { 'or-account-a:vendor/obj-chat': { enabled: 1, capabilities: { chat: true } } },
      db,
    });
    assert.deepStrictEqual(
      chatLinkVerdict(brain, { providerId: 'or-account-a', providerType: OPENROUTER, modelId: 'vendor/obj-chat' }),
      { ok: true, source: 'declared' },
    );
  });

  test('extra: an explicit capabilities_source of declared/catalog is trusted as-is', () => {
    for (const source of ['declared', 'catalog']) {
      const brain = makeBrain({
        rows: { 'or-account-a:vendor/chat-1': { enabled: 1, capabilities: ['chat'], capabilities_source: source } },
        db,
      });
      assert.deepStrictEqual(
        chatLinkVerdict(brain, { providerId: 'or-account-a', providerType: OPENROUTER, modelId: 'vendor/chat-1' }),
        { ok: true, source },
      );
    }
  });

  test('extra: an explicit capabilities_source of inferred with richer caps and no success row is inferred_unserved', () => {
    const brain = makeBrain({
      rows: {
        'or-account-a:vendor/rich-inferred': {
          enabled: 1,
          capabilities: ['chat', 'tools'],
          capabilities_source: 'inferred',
        },
      },
      db,
    });
    assert.deepStrictEqual(
      chatLinkVerdict(brain, { providerId: 'or-account-a', providerType: OPENROUTER, modelId: 'vendor/rich-inferred' }),
      { ok: false, reason: 'inferred_unserved' },
    );
  });

  // -- hasChatCapability ---------------------------------------------

  test('hasChatCapability accepts a chat array member and a chat:true object', () => {
    assert.equal(hasChatCapability(['chat']), true);
    assert.equal(hasChatCapability(['chat', 'tools']), true);
    assert.equal(hasChatCapability({ chat: true }), true);
    assert.equal(hasChatCapability(JSON.stringify(['chat'])), true);
    assert.equal(hasChatCapability(JSON.stringify({ chat: true })), true);
  });

  test('hasChatCapability rejects the non-chat shapes', () => {
    assert.equal(hasChatCapability([]), false);
    assert.equal(hasChatCapability(['decide']), false);
    assert.equal(hasChatCapability({ chat: false }), false);
    assert.equal(hasChatCapability('chat'), false); // non-JSON string
    assert.equal(hasChatCapability('not json'), false);
    assert.equal(hasChatCapability(null), false);
    assert.equal(hasChatCapability(undefined), false);
    assert.equal(hasChatCapability(7), false);
  });

  // -- Served evidence, and no widening of isDecideOnlyModel ----------

  test('jev-router with ["chat"] and one success row is served', () => {
    const providerId = 'or-account-a';
    const modelId = 'typesafe/jev-router';
    insertLedgerRow(db, { id: 'led-jev-router-1', providerType: OPENROUTER, modelId, providerId, status: 'success' });
    const brain = makeBrain({
      rows: { [`${providerId}:${modelId}`]: { enabled: 1, capabilities: ['chat'] } },
      db,
    });
    assert.deepStrictEqual(chatLinkVerdict(brain, { providerId, providerType: OPENROUTER, modelId }), {
      ok: true,
      source: 'served',
    });
    // The predicate did not widen the decide-only rule to reach this verdict.
    assert.equal(isDecideOnlyModel({ providerType: OPENROUTER, modelId: 'typesafe/jev-router' }), false);
    assert.equal(isDecideOnlyModel({ providerType: OPENROUTER, modelId: 'typesafe/jev-1.13' }), true);
  });

  test('extra: a ledger row with status="error" is not served evidence', () => {
    const providerId = 'or-account-a';
    const modelId = 'vendor/only-error';
    insertLedgerRow(db, { id: 'led-err-1', providerType: OPENROUTER, modelId, providerId, status: 'error' });
    const brain = makeBrain({
      rows: { [`${providerId}:${modelId}`]: { enabled: 1, capabilities: ['chat'] } },
      db,
    });
    assert.deepStrictEqual(chatLinkVerdict(brain, { providerId, providerType: OPENROUTER, modelId }), {
      ok: false,
      reason: 'inferred_unserved',
    });
  });

  test('extra: a success row for a different provider_id is not served evidence', () => {
    const modelId = 'vendor/other-provider';
    insertLedgerRow(db, {
      id: 'led-other-1',
      providerType: OPENROUTER,
      modelId,
      providerId: 'or-account-b',
      status: 'success',
    });
    const brain = makeBrain({
      rows: { [`or-account-a:${modelId}`]: { enabled: 1, capabilities: ['chat'] } },
      db,
    });
    assert.deepStrictEqual(
      chatLinkVerdict(brain, { providerId: 'or-account-a', providerType: OPENROUTER, modelId }),
      { ok: false, reason: 'inferred_unserved' },
    );
  });

  // -- hasServedChat is one prepared statement, and it is indexed -----

  test('hasServedChat prepares its statement once per db handle', () => {
    const realPrepare = db.prepare.bind(db);
    let prepareCalls = 0;
    const countedDb = {
      prepare(sql) {
        prepareCalls += 1;
        return realPrepare(sql);
      },
    };
    const brain = makeBrain({ db: countedDb });
    const link = { providerId: 'or-account-a', providerType: OPENROUTER, modelId: 'typesafe/jev-router' };

    assert.equal(hasServedChat(brain, link), true, 'the seeded jev-router success row is found');
    assert.equal(prepareCalls, 1, 'one prepare on the first call');
    assert.equal(hasServedChat(brain, link), true);
    assert.equal(hasServedChat(brain, { ...link, modelId: 'vendor/none' }), false);
    assert.equal(prepareCalls, 1, 'the cached statement is reused on later calls');
  });

  test('HAS_SERVED_CHAT_SQL plans through idx_model_usage_ledger_provider_model', () => {
    const plan = db.prepare(`EXPLAIN QUERY PLAN ${HAS_SERVED_CHAT_SQL}`).all(OPENROUTER, 'vendor/x', 'p-1');
    const detail = plan.map((row) => row.detail).join(' | ');
    assert.match(detail, /idx_model_usage_ledger_provider_model/);
  });
});
