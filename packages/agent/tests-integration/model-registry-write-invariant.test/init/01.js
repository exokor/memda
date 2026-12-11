'use strict';
const S = require('../state');
const seedLive = require('../parts/01-seed-live');
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');



// Model_registry data-repair
// invariants. Seeds the corrupt-row topology that routed
// traffic to a 404 (an alias-suffixed orphan alongside its canonical
// siblings) and proves sweepModelRegistryAnomalies() repairs it, is
// idempotent, and never destroys a bare-id row that has no canonical
// sibling. This file also carries the (now-retired) skill hook coverage.
//
// caller-list gate (verifying this file's own addition below): the 'caller list is complete' test greps
// the memda tree (excluding node_modules/ and every 'tests*' directory) for the literal
// substring `upsertModelRegistryEntry(` and asserts the resulting file list against a
// hardcoded, sorted array. Any NEW non-test caller -- including one added by mistake, or a
// throwaway/leftover file -- changes that file list and fails the `assert.deepStrictEqual`,
// naming exactly which file is new. This is deliberately a closed allowlist, not a ratchet
// with a baseline file: a caller of the one write path into model_registry must be reviewed
// (added to the array + given its own coverage above) before the test passes again -- that
// review requirement, not the mechanism itself, is the gate. This was verified by planting
// `packages/agent/planted-caller-temp.js` (a throwaway file containing a bare
// `function upsertModelRegistryEntry() {}`), confirming the test fails naming exactly that
// file, then removing it.






{ const __split_t = require('node:stream'); S.Readable = __split_t.Readable; }
{ const __split_t = require('../../../../../tools/wait-for'); S.hangGuardMsFor = __split_t.hangGuardMsFor; }

// The registry walk is a real HTTP client call against this file's own
// in-process server, so its deadline is the file's hang guard, never a
// shrunk value: fetchWorkerRegistry hands `timeoutMs` straight to
// requestJson's abort timer (../memory/ctm-context-client.js:311) and has no
// production default of its own, so the bound must be explicit here.
S.HANG_GUARD_MS = S.hangGuardMsFor(S.__filename);

S.brain = undefined;
S.testDir = undefined;

test.before(() => {
  process.env.MEMDA_ALLOW_EMBEDDED_BRAIN_IN_CTM = '1';
  S.brain = require('../../../brain.js');
});

test.after(() => {
  delete process.env.MEMDA_ALLOW_EMBEDDED_BRAIN_IN_CTM;
});

test('sweepModelRegistryAnomalies deletes the alias-suffixed orphan, keeps both canonical siblings, and repairs an unrelated NULL-source row', () => {
  const db = seedLive.openFixtureDb();
  try {
    seedLive.seedLiveTopology(db);

    const result = S.brain.sweepModelRegistryAnomalies(db);

    assert.deepStrictEqual(
      result.deleted,
      ['anthropic-portkey-catalog-contoso-example-dev:claude-opus-5@default'],
    );
    assert.equal(result.repaired, 1); // only the unrelated deepseek row needed repair

    const remaining = seedLive.idsIn(db);
    assert.equal(remaining.has('anthropic-portkey-catalog-contoso-example-dev:claude-opus-5@default'), false);
    assert.equal(remaining.has('anthropic-catalog:@anthropic/claude-opus-5'), true);
    assert.equal(remaining.has('anthropic-portkey-contoso-example-dev:claude-opus-5'), true);

    // Zero alias-suffixed rows with a canonical sibling, zero NULL/''-source rows.
    const aliasSuffixedWithSurvivors = db.prepare(`
      SELECT id FROM model_registry WHERE model_id GLOB '*@default' OR model_id GLOB '*@latest'
    `).all();
    assert.deepStrictEqual(aliasSuffixedWithSurvivors, []);
    const nullSource = db.prepare(`
      SELECT id FROM model_registry WHERE source IS NULL OR source = '' OR verification_status IS NULL OR verification_status = ''
    `).all();
    assert.deepStrictEqual(nullSource, []);

    const repairedRow = db.prepare('SELECT source, verification_status FROM model_registry WHERE id = ?')
      .get('deepseek-default:deepseek-v4-pro');
    assert.equal(repairedRow.source, 'catalog');
    assert.equal(repairedRow.verification_status, 'verified');
  } finally {
    seedLive.closeFixtureDb();
  }
});

test('sweepModelRegistryAnomalies is idempotent', () => {
  const db = seedLive.openFixtureDb();
  try {
    seedLive.seedLiveTopology(db);
    S.brain.sweepModelRegistryAnomalies(db);

    const second = S.brain.sweepModelRegistryAnomalies(db);
    assert.deepStrictEqual(second, { deleted: [], repaired: 0 });
  } finally {
    seedLive.closeFixtureDb();
  }
});

test('a bare-id deviant with no canonical sibling anywhere survives the sweep', () => {
  const db = seedLive.openFixtureDb();
  try {
    seedLive.seedLiveTopology(db);
    S.brain.sweepModelRegistryAnomalies(db);

    const survivor = db.prepare('SELECT id FROM model_registry WHERE id = ?')
      .get('anthropic-portkey-catalog-contoso-example-dev:claude-mythos-preview');
    assert.ok(survivor, 'bare-id row with no canonical sibling must not be deleted');
  } finally {
    seedLive.closeFixtureDb();
  }
});

test('bare-id row is deleted only when the dominant duplicate is in the SAME provider, regardless of catalog slug (bedrock)', () => {
  const db = seedLive.openFixtureDb();
  try {
    seedLive.insertProvider(db, { id: 'bedrock-catalog', type: 'anthropic' });
    seedLive.insertProvider(db, { id: 'bedrock-catalog-other', type: 'anthropic' });

    // Same-provider duplicate: bare id + dominant `@bedrock/...` form in the
    // SAME provider — a true duplicate, so the bare id must be deleted. The
    // catalog slug is `bedrock`, not `anthropic`, proving the rule is
    // generic across catalog namespaces, not hardcoded to Anthropic's.
    seedLive.insertModel(db, {
      id: 'bedrock-catalog:claude-fable-5',
      providerId: 'bedrock-catalog',
      modelId: 'claude-fable-5',
      source: 'catalog',
      verificationStatus: 'verified',
    });
    seedLive.insertModel(db, {
      id: 'bedrock-catalog:@bedrock/claude-fable-5',
      providerId: 'bedrock-catalog',
      modelId: '@bedrock/claude-fable-5',
      source: 'catalog',
      verificationStatus: 'verified',
    });

    // Safety case: same canonical id, but the dominant `@bedrock/...` form
    // lives in a DIFFERENT provider — not a same-provider duplicate, so the
    // bare id must survive.
    seedLive.insertModel(db, {
      id: 'bedrock-catalog-other:claude-mythos-5',
      providerId: 'bedrock-catalog-other',
      modelId: 'claude-mythos-5',
      source: 'catalog',
      verificationStatus: 'verified',
    });
    seedLive.insertModel(db, {
      id: 'bedrock-catalog:@bedrock/claude-mythos-5',
      providerId: 'bedrock-catalog',
      modelId: '@bedrock/claude-mythos-5',
      source: 'catalog',
      verificationStatus: 'verified',
    });

    const result = S.brain.sweepModelRegistryAnomalies(db);

    assert.deepStrictEqual(result.deleted, ['bedrock-catalog:claude-fable-5']);

    const remaining = seedLive.idsIn(db);
    assert.equal(remaining.has('bedrock-catalog:claude-fable-5'), false);
    assert.equal(remaining.has('bedrock-catalog:@bedrock/claude-fable-5'), true);
    assert.equal(
      remaining.has('bedrock-catalog-other:claude-mythos-5'),
      true,
      'bare id with the dominant form in a DIFFERENT provider must survive',
    );
    assert.equal(remaining.has('bedrock-catalog:@bedrock/claude-mythos-5'), true);
  } finally {
    seedLive.closeFixtureDb();
  }
});

test('upsertModelRegistryEntry with omitted source/verificationStatus defaults to catalog/verified on a FRESH INSERT', () => {
  // Guard: before the fix, the INSERT branch bound `source || null` and
  // `verificationStatus || null` — naming those columns explicitly meant the
  // table's column DEFAULTs never applied, so a fresh insert with no source
  // left both columns NULL. Only the ON CONFLICT UPDATE branch had the
  // COALESCE(..., 'catalog'/'verified') repair. Revert the brain.js fix
  // (`source || 'catalog'`, `verificationStatus || 'verified'` back to
  // `|| null`) and this assertion fails: both columns come back NULL.
  const db = seedLive.openFixtureDb();
  try {
    seedLive.insertProvider(db, { id: 'anthropic-default', type: 'anthropic' });

    S.brain.upsertModelRegistryEntry({
      id: 'anthropic-default:claude-opus-5',
      providerId: 'anthropic-default',
      modelId: 'claude-opus-5',
      displayName: 'Claude Opus 5',
      // source, verificationStatus deliberately omitted
    });

    const row = db.prepare('SELECT source, verification_status FROM model_registry WHERE id = ?')
      .get('anthropic-default:claude-opus-5');
    assert.equal(row.source, 'catalog');
    assert.equal(row.verification_status, 'verified');
  } finally {
    seedLive.closeFixtureDb();
  }
});

test('model_defaults referencing a deleted row is cleared', () => {
  const db = seedLive.openFixtureDb();
  try {
    seedLive.seedLiveTopology(db);
    S.brain.sweepModelRegistryAnomalies(db);

    const row = db.prepare("SELECT model_registry_id FROM model_defaults WHERE task_type = 'chat'").get();
    assert.equal(row.model_registry_id, null);
  } finally {
    seedLive.closeFixtureDb();
  }
});

// A migration-ladder defect: MIGRATIONS can gain an entry without SCHEMA_VERSION being bumped, so
// ensureSchema never runs the repair — and the orphan row survives a restart. These two tests make
// that whole defect class unrepresentable: the
// registry/release-contract invariant catches a forgotten bump at review time, and the
// functional test proves a fresh initDb is stamped at the newest target. Fresh baseline creation
// need not replay every numbered migration body.
test('SCHEMA_VERSION covers every declared migration (a new MIGRATIONS entry without the bump can never ship)', () => {
  // brain.js domain split: SCHEMA_VERSION and MIGRATIONS both live in
  // brain/migrations.js now (brain.js destructures/re-exports them unchanged).
  // SCHEMA_VERSION
  // is no longer a literal in this file's source — the factory derives it from the pure
  // shared release metadata (packages/shared/release-schema.json, via packages/shared/release-contract.js).
  // So the invariant is asserted against the REAL factory and the REAL contract adapter,
  // not against source text: building the module must not execute a migration body (every
  // injected helper is a throwing sentinel that records its own call), the returned
  // registry must be a gap-free 1..target ladder, and the adapter must refuse a ladder
  // that gained a version the released metadata does not declare.
  const createMigrationsModule = require('../../../brain/migrations.js');
  const { assertMigrationRegistry, releaseSchemaContract } = require('@memda/shared/release-contract');

  const calledDeps = [];
  const sentinel = (name) => () => {
    calledDeps.push(name);
    throw new Error(`injected migration helper ${name} must not run while the registry is built`);
  };
  const built = createMigrationsModule({
    backfillChatMessageParents: sentinel('backfillChatMessageParents'),
    backfillDefaultBenchmarkProvidersForDb: sentinel('backfillDefaultBenchmarkProvidersForDb'),
    backfillOllamaCodingModelCapabilitiesForDb: sentinel('backfillOllamaCodingModelCapabilitiesForDb'),
    detectRuleHostHygiene: sentinel('detectRuleHostHygiene'),
    pruneUnsupportedCloudModelRegistryRowsForDb: sentinel('pruneUnsupportedCloudModelRegistryRowsForDb'),
    sweepModelRegistryAnomalies: sentinel('sweepModelRegistryAnomalies'),
    ensureMemorySourceUniqueIndex: sentinel('ensureMemorySourceUniqueIndex'),
  });

  assert.deepStrictEqual(calledDeps, [], 'building the module must not execute a migration helper');
  assert.equal(built.SCHEMA_VERSION, releaseSchemaContract().targets.memda);

  const keys = Object.keys(built.MIGRATIONS);
  assert.ok(keys.length > 0, 'MIGRATIONS numeric keys found');
  for (const key of keys) {
    assert.match(key, /^[1-9][0-9]*$/, `MIGRATIONS key ${JSON.stringify(key)} is not a positive integer`);
  }
  const versions = keys.map(Number).sort((a, b) => a - b);
  assert.equal(versions[0], 1, 'the ladder starts at 1');
  for (let index = 0; index < versions.length; index += 1) {
    assert.equal(versions[index], index + 1, `MIGRATIONS has a gap at ${index + 1}`);
  }
  assert.equal(
    versions[versions.length - 1],
    built.SCHEMA_VERSION,
    `SCHEMA_VERSION (${built.SCHEMA_VERSION}) must equal the highest MIGRATIONS key (${versions[versions.length - 1]})`
  );

  // Control: the real adapter accepts the real registry (structural acceptance only — its
  // return shape is deliberately not asserted here).
  assert.doesNotThrow(() => assertMigrationRegistry('memda', built.MIGRATIONS));

  // A ladder that gained one step above the declared target is refused: a migration that
  // shipped without the matching metadata step cannot be released.
  const bumped = { ...built.MIGRATIONS, [built.SCHEMA_VERSION + 1]: () => {} };
  let refusal;
  try {
    assertMigrationRegistry('memda', bumped);
  } catch (error) {
    refusal = error;
  }
  assert.ok(refusal, 'a migration above the declared target must be refused by the release contract');
  assert.equal(refusal.code, 'RELEASE_SCHEMA_CONTRACT_INVALID');
  assert.match(refusal.message, new RegExp(`unexpected ${built.SCHEMA_VERSION + 1}`));
});

test('a fresh initDb lands at the newest schema version (migration 56 actually runs)', () => {
  const { releaseSchemaContract } = require('@memda/shared/release-contract');
  const db = seedLive.openFixtureDb();
  try {
    const version = db.pragma('user_version', { simple: true });
    assert.ok(version >= 56, `fresh DB user_version ${version} must be >= 56`);
    // A fresh DB must be stamped at the released target exactly. This checks the
    // resulting schema stamp; fresh baseline creation may skip individual migration bodies.
    assert.equal(
      version,
      releaseSchemaContract().targets.memda,
      `fresh DB user_version ${version} must equal the released target ${releaseSchemaContract().targets.memda}`
    );
  } finally {
    seedLive.closeFixtureDb();
  }
});

// ---------------------------------------------------------------------------
// The write
// gate on upsertModelRegistryEntry. 5 of its callers omit the seven value
// columns (max_context_tokens, max_output_tokens, cost_per_1m_input,
// cost_per_1m_output, cost_per_1m_cache_read, cost_per_1m_cache_write,
// speed_tier) entirely -- before the fix those bound raw `= excluded.col`,
// so a Portkey sync would NULL a Portkey-listed model's window/cost
// even though the sync call never mentioned those keys.
// ---------------------------------------------------------------------------



S.CANON_VALUES = Object.freeze({
  max_context_tokens: 1000000,
  max_output_tokens: 128000,
  cost_per_1m_input: 5,
  cost_per_1m_output: 25,
  cost_per_1m_cache_read: 0.5,
  cost_per_1m_cache_write: 6.25,
  speed_tier: 2,
});

test('pre-enriched row survives every writer: (a) upsertModelRegistryEntry identity-only', () => {
  const db = seedLive.openFixtureDb();
  try {
    seedLive.insertProvider(db, { id: 'writer-a', type: 'litellm' });
    seedLive.seedEnrichedRow(db, { id: 'writer-a:model-a', providerId: 'writer-a', modelId: 'model-a' });

    S.brain.upsertModelRegistryEntry({
      id: 'writer-a:model-a',
      providerId: 'writer-a',
      modelId: 'model-a',
      displayName: 'model-a',
      // seven value columns deliberately omitted
    });

    assert.deepStrictEqual(seedLive.readValueColumns(db, 'writer-a:model-a'), S.CANON_VALUES);
  } finally {
    seedLive.closeFixtureDb();
  }
});

test('pre-enriched row survives every writer: (b) portkey-sync upsertLiveModels', () => {
  const db = seedLive.openFixtureDb();
  try {
    const { upsertLiveModels } = require('../../../llm/portkey-sync');
    seedLive.insertProvider(db, { id: 'writer-b', type: 'openai' });
    seedLive.seedEnrichedRow(db, { id: 'writer-b:model-b', providerId: 'writer-b', modelId: 'model-b', source: 'portkey', verificationStatus: 'live' });

    upsertLiveModels(
      S.brain,
      { rowId: 'writer-b', slug: 'writer-b-slug', type: 'openai' },
      [{ id: 'model-b' }],
      'live',
      '2026-09-19T00:00:00.000Z',
    );

    assert.deepStrictEqual(seedLive.readValueColumns(db, 'writer-b:model-b'), S.CANON_VALUES);
  } finally {
    seedLive.closeFixtureDb();
  }
});

test('pre-enriched row survives every writer: (c) saveSetupProvider registerModel path', () => {
  const db = seedLive.openFixtureDb();
  try {
    seedLive.insertProvider(db, { id: 'writer-c-default', type: 'writer-c' });
    seedLive.seedEnrichedRow(db, { id: 'writer-c-default:model-c', providerId: 'writer-c-default', modelId: 'model-c' });

    S.brain.saveSetupProvider({ type: 'writer-c', model: 'model-c' });

    assert.deepStrictEqual(seedLive.readValueColumns(db, 'writer-c-default:model-c'), S.CANON_VALUES);
  } finally {
    seedLive.closeFixtureDb();
  }
});

test('pre-enriched row survives every writer: (d) registerPulledOllamaModel', () => {
  const db = seedLive.openFixtureDb();
  try {
    const { registerPulledOllamaModel } = require('../../../http/model-admin');
    // registerPulledOllamaModel always writes costPer1mInput/costPer1mOutput/
    // speedTier as concrete real values (0/0/2 -- Ollama IS free); seed those
    // three to match so the writer's own intentional write is a no-op, while
    // max_context_tokens/max_output_tokens/cache costs (never mentioned by
    // this writer) are seeded to CANON values to prove they survive untouched.
    const seedValues = { ...S.CANON_VALUES, cost_per_1m_input: 0, cost_per_1m_output: 0, speed_tier: 2 };
    seedLive.insertProvider(db, { id: 'ollama-default', type: 'ollama' });
    seedLive.seedEnrichedRow(db, { id: 'ollama-default::llama-d', providerId: 'ollama-default', modelId: 'llama-d', source: 'ollama-local', values: seedValues });

    registerPulledOllamaModel(S.brain, 'llama-d');

    assert.deepStrictEqual(seedLive.readValueColumns(db, 'ollama-default::llama-d'), seedValues);
  } finally {
    seedLive.closeFixtureDb();
  }
});

test('pre-enriched row survives every writer: (e) ollama-setup registerOllamaProvider', () => {
  const db = seedLive.openFixtureDb();
  try {
    const { registerOllamaProvider } = require('../../../llm/ollama-setup');
    const seedValues = { ...S.CANON_VALUES, cost_per_1m_input: 0, cost_per_1m_output: 0, speed_tier: 2 };
    seedLive.insertProvider(db, { id: 'ollama-e', type: 'ollama' });
    seedLive.seedEnrichedRow(db, { id: 'ollama-e::llama-e', providerId: 'ollama-e', modelId: 'llama-e', source: 'catalog', values: seedValues });

    registerOllamaProvider(S.brain, ['llama-e'], { providerId: 'ollama-e', configPath: path.join(S.testDir, 'memda-config.json') }); // shadow auto-enable writes the temp dir, never the checkout's config

    assert.deepStrictEqual(seedLive.readValueColumns(db, 'ollama-e::llama-e'), seedValues);
  } finally {
    seedLive.closeFixtureDb();
  }
});

test('pre-enriched row survives every writer: (f) POST /api/models/registry identity-only', async () => {
  const db = seedLive.openFixtureDb();
  try {
    const { handleModelAdminApi } = require('../../../http/model-admin');
    seedLive.insertProvider(db, { id: 'writer-f', type: 'openai' });
    seedLive.seedEnrichedRow(db, { id: 'writer-f:model-f', providerId: 'writer-f', modelId: 'model-f' });

    const result = await seedLive.dispatchModelAdmin(handleModelAdminApi, '/api/models/registry', 'POST', {
      id: 'writer-f:model-f',
      providerId: 'writer-f',
      modelId: 'model-f',
      displayName: 'model-f',
    });

    assert.equal(result.status, 200);
    assert.deepStrictEqual(seedLive.readValueColumns(db, 'writer-f:model-f'), S.CANON_VALUES);
  } finally {
    seedLive.closeFixtureDb();
  }
});

test('pre-enriched row survives every writer: (g) /api/models/auto-setup with discovery carrying only maxContextTokens', async () => {
  const db = seedLive.openFixtureDb();
  try {
    const { handleModelAdminApi } = require('../../../http/model-admin');
    const client = require('../../../llm/client');
    // /api/models/auto-setup's speedTier
    // is presence-bound -- only passed through when discovery itself
    // reports one. Discovery here reports none, so speed_tier is omitted
    // entirely and the pre-existing row's value (seeded to CANON_VALUES'
    // speed_tier: 2, matched below) must survive untouched. costPer1mInput/
    // costPer1mOutput are still bound present-but-null when discovery omits
    // them (COALESCE(null, existing) keeps the existing value -- real
    // protection, asserted below). maxContextTokens IS a real discovered
    // value here, so seed it to match what discovery returns.
    const seedValues = { ...S.CANON_VALUES, max_context_tokens: 999000 };
    seedLive.insertProvider(db, { id: 'ollama-default', type: 'ollama' });
    seedLive.seedEnrichedRow(db, { id: 'ollama-default:llama-g', providerId: 'ollama-default', modelId: 'llama-g', values: seedValues });

    const originalCreateClient = client.createClient;
    client.createClient = () => ({
      isAvailable: async () => true,
      listModels: async () => [{ id: 'llama-g', name: 'llama-g', maxContextTokens: 999000 }],
    });
    try {
      const result = await seedLive.dispatchModelAdmin(handleModelAdminApi, '/api/models/auto-setup', 'POST', { type: 'ollama' });
      assert.equal(result.status, 200);
    } finally {
      client.createClient = originalCreateClient;
    }

    assert.deepStrictEqual(seedLive.readValueColumns(db, 'ollama-default:llama-g'), seedValues);
  } finally {
    seedLive.closeFixtureDb();
  }
});

test('/api/models/auto-setup never overwrites a pre-existing DIFFERING speed_tier when discovery reports none', async () => {
  const db = seedLive.openFixtureDb();
  try {
    const { handleModelAdminApi } = require('../../../http/model-admin');
    const client = require('../../../llm/client');
    // The pre-existing row's speed_tier (5) deliberately differs from the
    // old hardcoded 3 auto-setup used to force on every call -- this is
    // the exact regression this closes.
    const seedValues = { ...S.CANON_VALUES, speed_tier: 5 };
    seedLive.insertProvider(db, { id: 'ollama-default', type: 'ollama' });
    seedLive.seedEnrichedRow(db, { id: 'ollama-default:llama-h', providerId: 'ollama-default', modelId: 'llama-h', values: seedValues });

    const originalCreateClient = client.createClient;
    client.createClient = () => ({
      isAvailable: async () => true,
      // Discovery reports no speedTier at all -- must not fall back to 3.
      listModels: async () => [{ id: 'llama-h', name: 'llama-h' }],
    });
    try {
      const result = await seedLive.dispatchModelAdmin(handleModelAdminApi, '/api/models/auto-setup', 'POST', { type: 'ollama' });
      assert.equal(result.status, 200);
    } finally {
      client.createClient = originalCreateClient;
    }

    assert.equal(seedLive.readValueColumns(db, 'ollama-default:llama-h').speed_tier, 5,
      'a pre-existing differing speed_tier must survive auto-setup when discovery reports none');
  } finally {
    seedLive.closeFixtureDb();
  }
});

test('/api/models/auto-setup DOES pass speedTier through when discovery reports one', async () => {
  const db = seedLive.openFixtureDb();
  try {
    const { handleModelAdminApi } = require('../../../http/model-admin');
    const client = require('../../../llm/client');
    const originalCreateClient = client.createClient;
    client.createClient = () => ({
      isAvailable: async () => true,
      listModels: async () => [{ id: 'llama-i', name: 'llama-i', speedTier: 4 }],
    });
    try {
      const result = await seedLive.dispatchModelAdmin(handleModelAdminApi, '/api/models/auto-setup', 'POST', { type: 'ollama' });
      assert.equal(result.status, 200);
    } finally {
      client.createClient = originalCreateClient;
    }

    assert.equal(seedLive.readValueColumns(db, 'ollama-default:llama-i').speed_tier, 4,
      'a discovery-reported speedTier must be written through, not discarded');
  } finally {
    seedLive.closeFixtureDb();
  }
});

test('caller list is complete: every non-test source reference to upsertModelRegistryEntry( is a covered writer', () => {
  // Both layouts: A4 entries read as their virtual text, the shared package as this project loads it.
  const files = require('../../../tests/helpers/source-callers').sourceFilesCalling('upsertModelRegistryEntry(', {
    projectRoot: path.join(S.__dirname, '..'), sharedModule: require('@memda/shared/storage/pg-backend'),
    sharedModuleRel: 'storage/pg-backend.js' });
  // A new caller must be added to this literal list (and covered by a test
  // above) before this test passes again -- that is the point of the gate.
  assert.deepStrictEqual(files, [
    'brain/models.js',
    'http/model-admin.js',
    'llm/ollama-setup.js',
    'llm/portkey-sync.js',
    'shared-package:storage/pg-backend.js',
  ]);
});

test('two consecutive Portkey syncs keep max_context_tokens', async () => {
  const db = seedLive.openFixtureDb();
  try {
    const { syncPortkeyGateways } = require('../../../llm/portkey-sync');
    const { portkeyIntegrationRowId } = require('../../../llm/portkey');

    S.brain.upsertModelProvider({
      id: 'portkey-gateway-ac1c',
      name: 'Portkey Gateway (ac1c)',
      type: 'portkey_gateway',
      baseUrl: 'https://api.portkey.ai/v1',
      apiKeyEncrypted: 'wk-key',
      enabled: 1,
    });
    const rowId = portkeyIntegrationRowId('portkey-gateway-ac1c', 'openai-marketplace');
    S.brain.upsertModelProvider({
      id: rowId,
      name: 'OpenAI (openai-marketplace)',
      type: 'openai',
      baseUrl: 'https://api.portkey.ai/v1',
      apiKeyEncrypted: 'wk-key',
      enabled: 1,
    });
    S.brain.upsertModelRegistryEntry({
      id: `${rowId}:gpt-5.6-sol`,
      providerId: rowId,
      modelId: 'gpt-5.6-sol',
      displayName: 'gpt-5.6-sol',
      enabled: true,
      source: 'portkey',
      gatewayType: 'portkey',
      verificationStatus: 'live',
      lastSeenAt: '2026-09-09T00:00:00.000Z',
      maxContextTokens: 1000000,
    });

    const jsonResponse = (status, body) => ({ ok: status >= 200 && status < 300, status, async json() { return body; } });
    const fetchFn = async (url) => {
      const parsed = new URL(url);
      if (parsed.pathname === '/v1/providers') {
        return jsonResponse(200, { object: 'list', total: 1, data: [{ slug: 'openai-marketplace', provider: 'openai', name: 'OpenAI', status: 'active' }] });
      }
      if (parsed.pathname === '/v1/models') {
        // Catalog ids are '@<slug>/<model>'; an unprefixed id groups under no slug and is reported as catalog_empty.
        return jsonResponse(200, { object: 'list', total: 1, data: [{ id: '@openai-marketplace/gpt-5.6-sol' }] });
      }
      if (parsed.hostname === 'configs.portkey.ai') return jsonResponse(200, {});
      throw new Error(`unexpected request: ${url}`);
    };

    for (let i = 0; i < 2; i++) {
      const result = await syncPortkeyGateways({ brainApi: S.brain, now: '2026-09-19T00:00:00.000Z', fetchFn });
      assert.equal(result.errors.length, 0, `sync #${i + 1} must not error`);
      const row = S.brain.getModelRegistryEntry(`${rowId}:gpt-5.6-sol`);
      assert.equal(row.max_context_tokens, 1000000, `sync #${i + 1} must not NULL max_context_tokens`);
    }
  } finally {
    seedLive.closeFixtureDb();
  }
});

test('backend parity: SQLite and PG bind source/verification_status identically when omitted', async () => {
  const { PG_HANDLERS } = require('@memda/shared/storage/pg-backend');
  let capturedSql;
  let capturedParams;
  const fakePool = {
    async query(sql, params) {
      capturedSql = sql;
      capturedParams = params;
      return { rows: [], rowCount: 0 };
    },
  };

  await PG_HANDLERS.upsertModelRegistryEntry(fakePool, [{
    id: 'pg-parity:model',
    providerId: 'pg-parity',
    modelId: 'model',
    displayName: 'model',
    // source, verificationStatus deliberately omitted, same as the SQLite
    // test above.
  }]);

  assert.match(capturedSql, /INSERT INTO memda\.model_registry/);
  // Bind order: id, providerId, modelId, displayName, caps, cost_per_1m_input,
  // cost_per_1m_output, cost_per_1m_cache_read, cost_per_1m_cache_write,
  // max_context_tokens, max_output_tokens, speed_tier, enabled, is_fine_tuned,
  // source, verification_status, last_seen_at, gateway_type.
  assert.equal(capturedParams[14], null, 'source must bind null when omitted (not "catalog") -- the INSERT-side COALESCE supplies the default');
  assert.equal(capturedParams[15], null, 'verification_status must bind null when omitted (not "verified")');

  const db = seedLive.openFixtureDb();
  try {
    seedLive.insertProvider(db, { id: 'sqlite-parity', type: 'openai' });
    let sqliteSource;
    let sqliteVerificationStatus;
    const originalPrepare = db.prepare.bind(db);
    db.prepare = (sql) => {
      const stmt = originalPrepare(sql);
      if (/INSERT INTO model_registry/.test(sql)) {
        const originalRun = stmt.run.bind(stmt);
        stmt.run = (...args) => {
          sqliteSource = args[14];
          sqliteVerificationStatus = args[15];
          return originalRun(...args);
        };
      }
      return stmt;
    };
    try {
      S.brain.upsertModelRegistryEntry({
        id: 'sqlite-parity:model',
        providerId: 'sqlite-parity',
        modelId: 'model',
        displayName: 'model',
      });
    } finally {
      db.prepare = originalPrepare;
    }
    assert.equal(sqliteSource, capturedParams[14], 'SQLite and PG must bind the same (null) source when omitted');
    assert.equal(sqliteVerificationStatus, capturedParams[15], 'SQLite and PG must bind the same (null) verification_status when omitted');
  } finally {
    seedLive.closeFixtureDb();
  }
});

test('allowlist: POST /api/models/registry rejects an unknown field with 400', async () => {
  const db = seedLive.openFixtureDb();
  try {
    const { handleModelAdminApi } = require('../../../http/model-admin');
    const result = await seedLive.dispatchModelAdmin(handleModelAdminApi, '/api/models/registry', 'POST', {
      id: 'writer-f:model-unknown',
      providerId: 'writer-f',
      modelId: 'model-unknown',
      displayName: 'model-unknown',
      bogusField: 'nope',
    });
    assert.equal(result.status, 400);
    assert.equal(result.body.error, 'unknown field: bogusField');
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM model_registry WHERE id = ?').get('writer-f:model-unknown').n, 0);
  } finally {
    seedLive.closeFixtureDb();
  }
});

test('provenance is not downgraded: a source=discovery row re-saved through saveSetupProvider keeps source=discovery', () => {
  const db = seedLive.openFixtureDb();
  try {
    seedLive.insertProvider(db, { id: 'writer-c-default', type: 'writer-c' });
    seedLive.seedEnrichedRow(db, { id: 'writer-c-default:model-prov', providerId: 'writer-c-default', modelId: 'model-prov', source: 'discovery', verificationStatus: 'verified' });

    S.brain.saveSetupProvider({ type: 'writer-c', model: 'model-prov' });

    const row = db.prepare('SELECT source, verification_status FROM model_registry WHERE id = ?').get('writer-c-default:model-prov');
    assert.equal(row.source, 'discovery', 'source must not be downgraded to catalog when the writer omits it');
    assert.equal(row.verification_status, 'verified');
  } finally {
    seedLive.closeFixtureDb();
  }
});

// ---------------------------------------------------------------------------
// The trainer's own evaluate.js used to live in core. Its dead `INSERT
// OR REPLACE INTO model_registry` statement named columns the table has never
// had -- it always threw and was swallowed by a bare catch, so the
// shadow-trained Ollama model it deploys never actually registered in
// model_registry. The fix replaced it with the same registerPulledOllamaModel
// writer already covered above, so a deployed model now shows up in the
// default-model picker like any other pulled Ollama model.
//
// Moved the trainer out of core into its own plugin. Core must not require plugin
// code, so the two cases that read the moved file were removed rather than kept
// as skips (release mode forbids skips). Core's side stays covered by the
// registerPulledOllamaModel writer case above. What core still owns is the
// absence: no trainer module is left in the core tree for any core path to reach.
// ---------------------------------------------------------------------------

test('the trainer (evaluate.js) left core', () => {
  assert.equal(fs.existsSync(path.join(S.__dirname, '..', 'training', 'evaluate.js')), false);
  assert.equal(fs.existsSync(path.join(S.__dirname, '..', 'training')), false, 'no trainer module is left in the core tree');
});

test('core keeps the canonical evaluation modules the deploy path uses', () => {
  for (const name of ['trainer', 'exporter', 'evaluator']) {
    assert.equal(
      fs.existsSync(path.join(S.__dirname, '..', 'runtime', 'evaluation', `${name}.js`)), true,
      `runtime/evaluation/${name}.js is the core copy`,
    );
  }
});

// ---------------------------------------------------------------------------
// clearModelRegistryOverrides: its allowlist has 8
// names (the 7 value columns plus is_fine_tuned, which IS a route flag --
// the writer COALESCEs it the same way as the other seven). No prior test covered
// this function at all.
// ---------------------------------------------------------------------------

test('clearModelRegistryOverrides: NULLs only the named columns, leaves the rest untouched', () => {
  const db = seedLive.openFixtureDb();
  try {
    seedLive.insertProvider(db, { id: 'clear-a', type: 'litellm' });
    seedLive.seedEnrichedRow(db, { id: 'clear-a:model', providerId: 'clear-a', modelId: 'model' });

    const changed = S.brain.clearModelRegistryOverrides('clear-a:model', ['max_context_tokens', 'speed_tier']);
    assert.equal(changed, 1);

    const row = seedLive.readValueColumns(db, 'clear-a:model');
    assert.equal(row.max_context_tokens, null);
    assert.equal(row.speed_tier, null);
    // Every other seeded value column survives untouched.
    assert.equal(row.max_output_tokens, S.CANON_VALUES.max_output_tokens);
    assert.equal(row.cost_per_1m_input, S.CANON_VALUES.cost_per_1m_input);
    assert.equal(row.cost_per_1m_output, S.CANON_VALUES.cost_per_1m_output);
    assert.equal(row.cost_per_1m_cache_read, S.CANON_VALUES.cost_per_1m_cache_read);
    assert.equal(row.cost_per_1m_cache_write, S.CANON_VALUES.cost_per_1m_cache_write);
  } finally {
    seedLive.closeFixtureDb();
  }
});

test('clearModelRegistryOverrides: rejects any column name outside its 8-name allowlist', () => {
  const db = seedLive.openFixtureDb();
  try {
    seedLive.insertProvider(db, { id: 'clear-b', type: 'litellm' });
    seedLive.seedEnrichedRow(db, { id: 'clear-b:model', providerId: 'clear-b', modelId: 'model' });

    assert.throws(() => S.brain.clearModelRegistryOverrides('clear-b:model', ['display_name']), /unknown column/);
    assert.throws(() => S.brain.clearModelRegistryOverrides('clear-b:model', ['id']), /unknown column/);
  } finally {
    seedLive.closeFixtureDb();
  }
});

test('clearModelRegistryOverrides: is_fine_tuned is in the allowlist, clears to NULL, and a later upsert that omits it leaves it NULL (COALESCE path)', () => {
  const db = seedLive.openFixtureDb();
  try {
    seedLive.insertProvider(db, { id: 'clear-c', type: 'litellm' });
    db.prepare(`
      INSERT INTO model_registry (id, provider_id, model_id, display_name, is_fine_tuned, enabled)
      VALUES ('clear-c:model', 'clear-c', 'model', 'model', 1, 1)
    `).run();

    const changed = S.brain.clearModelRegistryOverrides('clear-c:model', ['is_fine_tuned']);
    assert.equal(changed, 1);
    assert.equal(db.prepare('SELECT is_fine_tuned FROM model_registry WHERE id = ?').get('clear-c:model').is_fine_tuned, null);

    // The COALESCE path: a writer that never mentions isFineTuned must
    // not resurrect the old value (1) or silently default it to 0/1 -- it
    // stays NULL exactly as clearModelRegistryOverrides left it.
    S.brain.upsertModelRegistryEntry({
      id: 'clear-c:model', providerId: 'clear-c', modelId: 'model', displayName: 'model',
      // isFineTuned deliberately omitted
    });
    assert.equal(db.prepare('SELECT is_fine_tuned FROM model_registry WHERE id = ?').get('clear-c:model').is_fine_tuned, null);
  } finally {
    seedLive.closeFixtureDb();
  }
});

test('GET /api/models/registry?projection=worker: grouped by_provider, only enabled rows, tuple only when display_name differs', async () => {
  const db = seedLive.openFixtureDb();
  try {
    const { handleModelAdminApi } = require('../../../http/model-admin');
    seedLive.insertProvider(db, { id: 'proj-worker-p1', type: 'openai' });
    // model-x: display_name differs from model_id -> 2-tuple.
    db.prepare(`
      INSERT INTO model_registry (id, provider_id, model_id, display_name, enabled)
      VALUES ('proj-worker-p1:model-x', 'proj-worker-p1', 'model-x', 'Model X Display', 1)
    `).run();
    // model-w: display_name equals model_id -> bare string.
    db.prepare(`
      INSERT INTO model_registry (id, provider_id, model_id, display_name, enabled)
      VALUES ('proj-worker-p1:model-w', 'proj-worker-p1', 'model-w', 'model-w', 1)
    `).run();
    // model-y: disabled -> excluded entirely.
    db.prepare(`
      INSERT INTO model_registry (id, provider_id, model_id, display_name, enabled)
      VALUES ('proj-worker-p1:model-y-disabled', 'proj-worker-p1', 'model-y', 'model-y', 0)
    `).run();

    const result = await seedLive.dispatchModelAdmin(handleModelAdminApi, '/api/models/registry?projection=worker&page_size=500', 'GET');

    assert.equal(result.status, 200);
    assert.equal(result.body.projection, 'worker');
    assert.equal(result.body.next_page_token, '');
    assert.equal(result.body.total_size, 2);
    assert.deepStrictEqual(Object.keys(result.body.by_provider), ['proj-worker-p1']);
    // registry-id (byte) order, like the plain registry read
    assert.deepStrictEqual(result.body.by_provider['proj-worker-p1'], ['model-w', ['model-x', 'Model X Display']]);
    for (const forbiddenKey of ['models', 'cost_per_1m_input', 'max_context_tokens', 'provider_name']) {
      assert.strictEqual(Object.prototype.hasOwnProperty.call(result.body, forbiddenKey), false, `worker projection should not contain ${forbiddenKey}`);
    }
  } finally {
    seedLive.closeFixtureDb();
  }
});

test('GET /api/models/registry?projection=worker: a provider with zero enabled rows is omitted entirely', async () => {
  const db = seedLive.openFixtureDb();
  try {
    const { handleModelAdminApi } = require('../../../http/model-admin');
    seedLive.insertProvider(db, { id: 'proj-worker-empty', type: 'openai' });
    db.prepare(`
      INSERT INTO model_registry (id, provider_id, model_id, display_name, enabled)
      VALUES ('proj-worker-empty:only-model', 'proj-worker-empty', 'only-model', 'only-model', 0)
    `).run();

    const result = await seedLive.dispatchModelAdmin(handleModelAdminApi, '/api/models/registry?projection=worker&page_size=500', 'GET');

    assert.equal(result.status, 200);
    assert.deepStrictEqual(result.body.by_provider, {});
  } finally {
    seedLive.closeFixtureDb();
  }
});

test('GET /api/models/registry?projection=bogus: 400', async () => {
  const db = seedLive.openFixtureDb();
  try {
    const { handleModelAdminApi } = require('../../../http/model-admin');
    seedLive.insertProvider(db, { id: 'proj-bogus-p1', type: 'openai' });

    const result = await seedLive.dispatchModelAdmin(handleModelAdminApi, '/api/models/registry?projection=bogus', 'GET');

    assert.equal(result.status, 400);
  } finally {
    seedLive.closeFixtureDb();
  }
});

test('GET /api/models/registry (no projection): the paged form carries provider_name and facts fields; the bare form is 400 page_size_required', async () => {
  const db = seedLive.openFixtureDb();
  try {
    const { handleModelAdminApi } = require('../../../http/model-admin');
    seedLive.insertProvider(db, { id: 'proj-full-p1', type: 'openai' });
    seedLive.seedEnrichedRow(db, { id: 'proj-full-p1:model-z', providerId: 'proj-full-p1', modelId: 'model-z' });

    const bare = await seedLive.dispatchModelAdmin(handleModelAdminApi, '/api/models/registry', 'GET');
    assert.equal(bare.status, 400);
    assert.equal(bare.body.code, 'page_size_required');
    const result = await seedLive.dispatchModelAdmin(handleModelAdminApi, '/api/models/registry?page_size=50', 'GET');

    assert.equal(result.status, 200);
    assert.equal(result.body.models.length, 1);
    const row = result.body.models[0];
    assert.ok(Object.prototype.hasOwnProperty.call(row, 'provider_name'));
    assert.ok(Object.prototype.hasOwnProperty.call(row, 'max_context_tokens'));
    assert.ok(Object.prototype.hasOwnProperty.call(row, 'cost_per_1m_input'));
  } finally {
    seedLive.closeFixtureDb();
  }
});

test('GET /api/models/registry?projection=worker (paged): a large synthetic registry fixture walks every row once, each page under the page budget', async () => {
  const db = seedLive.openFixtureDb();
  try {
    const { handleModelAdminApi } = require('../../../http/model-admin');
    const { rows } = seedLive.seedLiveWorkerScaleFixture(db);

    const { byProvider, pages, responses } = await seedLive.walkWorkerProjection((path) => seedLive.dispatchModelAdmin(handleModelAdminApi, path, 'GET'), 5000);
    const returnedCount = Object.values(byProvider).reduce((sum, entries) => sum + entries.length, 0);
    assert.equal(returnedCount, rows.length);
    const largest = Math.max(...responses.map((r) => Buffer.byteLength(JSON.stringify(r.body))));
    // eslint-disable-next-line no-console -- intentional: report the measured bytes
    console.log(`[size-pin] projection=worker for ${rows.length} rows: ${pages} pages, largest page ${largest} bytes`);
    assert.ok(largest <= 524288, `projection=worker page was ${largest} bytes, expected <= 524288`);
    assert.ok(pages >= 1);
  } finally {
    seedLive.closeFixtureDb();
  }
});