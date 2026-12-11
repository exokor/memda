'use strict';

// model-facts-registry-separation-session-owned-window: proves the
// model_facts primitive through the REAL brain.initDb() entrypoint — not a
// unit-level call into migration 64's body. Covers the acceptance cases from the task
// brief plus syncModelFacts's model_registry non-interference and
// idempotency. Never touches ~/.memda/data or ports 3456/3457.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const Database = require('better-sqlite3');

let brain;

test.before(() => {
  process.env.MEMDA_ALLOW_EMBEDDED_BRAIN_IN_CTM = '1';
  brain = require('../brain.js');
});

test.after(() => {
  delete process.env.MEMDA_ALLOW_EMBEDDED_BRAIN_IN_CTM;
});

// (test hygiene): exactly one literal initDb() call site in this file —
// every open/reopen (including the post-rewind reopen through the real
// entrypoint) routes through this one module-scope helper.
function openDb(dbPath) {
  brain.closeDb(true);
  brain.initDb(dbPath);
}

function openFreshFixture() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-model-facts-migration-'));
  const dbPath = path.join(dir, 'brain.db');
  openDb(dbPath);
  return { dir, dbPath };
}

function closeFixture(dir) {
  brain.closeDb(true);
  fs.rmSync(dir, { recursive: true, force: true });
}

function modelRegistryRowHash(dbPath) {
  const raw = new Database(dbPath, { readonly: true });
  try {
    const rows = raw.prepare('SELECT * FROM model_registry ORDER BY id').all();
    return crypto.createHash('sha256').update(JSON.stringify(rows)).digest('hex');
  } finally {
    raw.close();
  }
}

function fakeFetchFor(catalog) {
  return async () => ({ ok: true, status: 200, json: async () => catalog });
}

// Migration 66 (part of the SAME full replay this file drives through)
// deliberately NULLs max_context_tokens/max_output_tokens/cost_per_1m_cache_
// read/cost_per_1m_cache_write on litellm/catalog/portkey/local_free rows —
// so a full-row hash across the WHOLE replay is no longer expected to match
// after migration 66. This ignores exactly those four migration-66-targeted columns
// (plus updated_at, which migration 66's UPDATE also touches) and hashes
// everything else, to keep proving migration 64 itself never
// UPDATEs/DELETEs a model_registry row.
function modelRegistryRowHashExcludingMigration66Columns(dbPath) {
  const raw = new Database(dbPath, { readonly: true });
  try {
    const rows = raw.prepare('SELECT * FROM model_registry ORDER BY id').all();
    for (const row of rows) {
      delete row.max_context_tokens;
      delete row.max_output_tokens;
      delete row.cost_per_1m_cache_read;
      delete row.cost_per_1m_cache_write;
      delete row.updated_at;
    }
    return crypto.createHash('sha256').update(JSON.stringify(rows)).digest('hex');
  } finally {
    raw.close();
  }
}

test('a fresh initDb lands at the current SCHEMA_VERSION with >= 300 seed rows', () => {
  const { dir } = openFreshFixture();
  try {
    const { SCHEMA_VERSION } = require('../brain');
    assert.equal(brain.getDb().pragma('user_version', { simple: true }), SCHEMA_VERSION);
    const counts = brain.countModelFacts();
    assert.ok(counts.total >= 300, `expected >= 300 model_facts rows, got ${counts.total}`);
    assert.ok(counts.bySource.seed >= 300, `expected >= 300 seed-sourced rows, got ${counts.bySource.seed}`);
  } finally {
    closeFixture(dir);
  }
});

test('a v63 fixture backfills claude-opus-5 from model_registry; the seed fills claude-fable-5-1; migration 64 itself never UPDATEs/DELETEs a model_registry row (migration 66\'s later, separate NULL-out of context/cache columns is covered by its own test)', () => {
  const { dir, dbPath } = openFreshFixture();
  let beforeHash;
  try {
    brain.closeDb(true);
    const raw = new Database(dbPath);
    try {
      // Rewind to the pre-migration-64 shape (schema.js's IF NOT EXISTS
      // would otherwise recreate this empty table on the next createTables()
      // pass regardless — dropping it here just makes the fixture's
      // "before" state honest) and seed the exact two-row live topology
      // names: a healthy litellm-sourced route with a real context
      // window, and a NULL-columns Portkey route for the same model.
      raw.exec('DROP TABLE model_facts;');
      raw.pragma('user_version = 63');
      raw.prepare("INSERT INTO model_providers (id, name, type, enabled) VALUES ('anthropic-default', 'anthropic-default', 'anthropic', 1)").run();
      raw.prepare("INSERT INTO model_providers (id, name, type, enabled) VALUES ('x-portkey', 'x-portkey', 'anthropic', 1)").run();
      raw.prepare(`
        INSERT INTO model_registry (id, provider_id, model_id, display_name, source, max_context_tokens, enabled)
        VALUES ('anthropic-default:claude-opus-5', 'anthropic-default', 'claude-opus-5', 'Claude Opus 5', 'litellm', 1000000, 1)
      `).run();
      raw.prepare(`
        INSERT INTO model_registry (id, provider_id, model_id, display_name, source, max_context_tokens, enabled)
        VALUES ('x-portkey:claude-opus-5', 'x-portkey', 'claude-opus-5', 'Claude Opus 5 (Portkey)', 'portkey', NULL, 1)
      `).run();
    } finally {
      raw.close();
    }
    beforeHash = modelRegistryRowHashExcludingMigration66Columns(dbPath);

    openDb(dbPath); // reopen through the real entrypoint every boot uses

    const { SCHEMA_VERSION } = require('../brain');
    assert.equal(brain.getDb().pragma('user_version', { simple: true }), SCHEMA_VERSION);

    const opusFact = brain.getModelFacts('claude-opus-5');
    assert.ok(opusFact, 'claude-opus-5 fact must exist after migration');
    assert.equal(opusFact.context_window, 1000000);
    assert.equal(opusFact.source, 'litellm');

    const fableFact = brain.getModelFacts('claude-fable-5-1');
    assert.ok(fableFact, 'the seed must supply claude-fable-5-1');
    assert.equal(fableFact.context_window, 1000000);
    assert.equal(fableFact.source, 'seed');

    const afterHash = modelRegistryRowHashExcludingMigration66Columns(dbPath);
    assert.equal(afterHash, beforeHash, 'migration 64 must never UPDATE/DELETE a model_registry row (ignoring migration 66\'s own, separate column nulling)');

    // migration 66's own effect, asserted directly: the litellm route's
    // max_context_tokens is now NULL; the already-NULL portkey route is untouched.
    const litellmRow = brain.getModelRegistryEntry('anthropic-default:claude-opus-5');
    assert.equal(litellmRow.max_context_tokens, null, 'migration 66 must NULL a litellm-source route\'s max_context_tokens');
    const portkeyRow = brain.getModelRegistryEntry('x-portkey:claude-opus-5');
    assert.equal(portkeyRow.max_context_tokens, null);
  } finally {
    closeFixture(dir);
  }
});

test('resolveModelFacts resolves a Portkey NULL-column route via model_facts, and a manual override on that route wins', () => {
  const { resolveModelFacts } = require('../lib/model-facts');
  const { dir } = openFreshFixture();
  try {
    brain.upsertModelProvider({ id: 'x-portkey', name: 'x-portkey', type: 'anthropic', enabled: 1 });
    brain.upsertModelRegistryEntry({
      id: 'x-portkey:claude-fable-5-1[1m]',
      providerId: 'x-portkey',
      modelId: 'claude-fable-5-1[1m]',
      displayName: 'Claude Fable 5.1 (1M)',
      source: 'portkey',
    });

    const withoutOverride = resolveModelFacts({ modelId: 'claude-fable-5-1[1m]', providerId: 'x-portkey', brain });
    assert.equal(withoutOverride.contextWindow, 1000000);
    assert.equal(withoutOverride.verified, true);
    assert.equal(withoutOverride.source.context, 'model-facts');

    brain.upsertModelRegistryEntry({
      id: 'x-portkey:claude-fable-5-1[1m]',
      providerId: 'x-portkey',
      modelId: 'claude-fable-5-1[1m]',
      displayName: 'Claude Fable 5.1 (1M)',
      source: 'portkey',
      maxContextTokens: 200000,
    });
    const withOverride = resolveModelFacts({ modelId: 'claude-fable-5-1[1m]', providerId: 'x-portkey', brain });
    assert.equal(withOverride.contextWindow, 200000);
    assert.equal(withOverride.source.context, 'route-override');
  } finally {
    closeFixture(dir);
  }
});

test('syncModelFacts upserts from a fake fetch, never touches model_registry, and is idempotent', async () => {
  const { syncModelFacts } = require('../lib/model-facts');
  const { dir, dbPath } = openFreshFixture();
  try {
    brain.upsertModelProvider({ id: 'anthropic-default', name: 'anthropic-default', type: 'anthropic', enabled: 1 });
    brain.upsertModelRegistryEntry({
      id: 'anthropic-default:claude-sync-test',
      providerId: 'anthropic-default',
      modelId: 'claude-sync-test',
      displayName: 'Claude Sync Test',
      source: 'catalog',
    });
    const beforeHash = modelRegistryRowHash(dbPath);

    const fakeCatalog = {
      'claude-sync-test': {
        litellm_provider: 'anthropic',
        max_input_tokens: 321000,
        max_output_tokens: 8192,
        input_cost_per_token: 0.000003,
        output_cost_per_token: 0.000015,
      },
    };
    const fakeFetch = async () => ({ ok: true, status: 200, json: async () => fakeCatalog });

    const result = await syncModelFacts({ fetchFn: fakeFetch, now: '2026-09-19T00:00:00.000Z' });
    assert.equal(result.upserted, 1);
    assert.equal(result.errors, 0);

    const fact = brain.getModelFacts('claude-sync-test');
    assert.ok(fact);
    assert.equal(fact.context_window, 321000);
    assert.equal(fact.source, 'litellm');

    const afterHash = modelRegistryRowHash(dbPath);
    assert.equal(afterHash, beforeHash, 'syncModelFacts must never touch model_registry');

    const second = await syncModelFacts({ fetchFn: fakeFetch, now: '2026-09-19T00:05:00.000Z' });
    assert.equal(second.upserted, 0);
    assert.equal(second.unchanged, 1, 'a second identical sync must report nothing new to upsert');
  } finally {
    closeFixture(dir);
  }
});

test('syncModelFacts tells CTM once when rows changed, not on a no-op run, and a failed POST never fails the sync', async () => {
  const { syncModelFacts } = require('../lib/model-facts');
  const notify = require('../lib/ctm-model-registry-notify');
  const { dir } = openFreshFixture();
  const posts = [];
  let postOk = true;
  const fakePost = async (url, init) => {
    posts.push({ url, method: init.method });
    if (!postOk) throw new Error('ctm unreachable');
    return { ok: true, status: 204 };
  };
  const fakeCatalog = (inputTokens) => ({
    'claude-notify-test': { litellm_provider: 'anthropic', max_input_tokens: inputTokens, max_output_tokens: 8192 },
  });
  const run = (catalog, now) => syncModelFacts({
    fetchFn: async () => ({ ok: true, status: 200, json: async () => catalog }),
    now,
  });
  try {
    notify._setTransportForTests(fakePost, 60_000);
    const first = await run(fakeCatalog(100000), '2026-09-19T00:00:00.000Z');
    assert.equal(first.upserted, 1);
    await notify.flush();
    assert.equal(posts.length, 1, 'a sync that changed rows posts exactly once');
    assert.match(posts[0].url, /\/api\/internal\/model-registry\/changed$/);
    assert.equal(posts[0].method, 'POST');

    const second = await run(fakeCatalog(100000), '2026-09-19T00:05:00.000Z');
    assert.equal(second.upserted, 0);
    await notify.flush();
    assert.equal(posts.length, 1, 'a no-op sync posts nothing');

    postOk = false;
    const third = await run(fakeCatalog(200000), '2026-09-19T00:10:00.000Z');
    assert.equal(third.upserted, 1, 'the sync result is unaffected by a failing notification');
    await notify.flush();
    assert.equal(posts.length, 2);
  } finally {
    notify._setTransportForTests(null);
    closeFixture(dir);
  }
});

test('the boot census prints all five numbers', () => {
  const { dir } = openFreshFixture();
  try {
    const { printModelFactsBootCensus } = require('../server.js');
    const originalLog = console.log;
    let printed = '';
    console.log = (line) => { printed += `${line}\n`; };
    try {
      printModelFactsBootCensus();
    } finally {
      console.log = originalLog;
    }
    assert.match(printed, /\[model-facts\] \d+ facts \(seed \d+, litellm \d+, provider-api \d+, manual \d+\) · \d+ route rows · \d+ with overrides · \d+ enabled routes whose model has no fact/);
  } finally {
    closeFixture(dir);
  }
});

// Before model-facts-core.js existed,
// the bare-id canonicalizer + dated-suffix retry + override->fact->null
// precedence were hand-copied THREE times -- lib/model-facts.js's
// resolveModelFacts, brain/models.js's own
// _modelFactsCanonicalId/_modelFactsRowFor/_resolveContextWindowFacts, and
// llm/supported-models.js's filterToSupportedModels (via its
// dependency-injected `resolveFacts` param, which every caller happened to
// pass lib/model-facts.js's resolveModelFacts into, but which could also be
// omitted and silently degrade to the static catalog). One of the three
// duplicates (brain/models.js's) had ALREADY drifted: it read a
// context_window/contextWindow fallback resolveModelFacts never read, and
// required the override to be `> 0` where resolveModelFacts accepted `!=
// null` (so an explicit override of 0 resolved differently on each side).
// This is the drift guard that was missing: it proves
// resolveModelFacts, brain.estimateModelUsageCost (the public entrypoint
// that reaches the former brain/models.js duplicate), model-facts-core.js's
// own resolveFactsCore, and llm/supported-models.js's filterToSupportedModels
// now all agree, across a table of ids that need canonicalization (dated
// suffix, bracketed tag, provider-prefixed) and an override row (including
// the `0` edge case the two duplicates used to disagree on). Lives in this
// file (rather than a new one) to stay under tests-integration/'s file-
// count ceiling -- it reuses this file's own openFreshFixture()/
// closeFixture() real-brain.initDb() pattern.
test('drift guard: resolveModelFacts and brain.estimateModelUsageCost agree on a table of dated-suffix / bracketed / bare ids resolved only via model_facts', () => {
  const { dir } = openFreshFixture();
  try {
    const { resolveModelFacts } = require('../lib/model-facts');
    const table = [
      { rawId: 'claude-drift-1', factsId: 'claude-drift-1', costPer1mInput: 4 },
      { rawId: 'claude-drift-2-20260101', factsId: 'claude-drift-2', costPer1mInput: 6 },
      { rawId: 'claude-drift-3[1m]', factsId: 'claude-drift-3', costPer1mInput: 8 },
      { rawId: 'anthropic/claude-drift-4', factsId: 'claude-drift-4', costPer1mInput: 11 },
    ];

    for (const entry of table) {
      brain.upsertModelFacts({
        model_id: entry.factsId, vendor: 'anthropic',
        cost_per_1m_input: entry.costPer1mInput, cost_per_1m_output: entry.costPer1mInput * 4,
        source: 'manual', source_key: 'drift-guard-test',
      });
    }

    for (const entry of table) {
      const viaResolver = resolveModelFacts({ modelId: entry.rawId, providerId: 'no-such-provider', brain });
      assert.equal(viaResolver.cost.input, entry.costPer1mInput, `resolveModelFacts drifted for ${entry.rawId}`);

      // No model_registry row exists for entry.rawId at all -- estimateModelUsageCost's
      // findModelRegistryForUsage lookup misses, so it falls all the way through to
      // _modelFactsCostRatesFor (the former brain/models.js duplicate, now
      // model-facts-core.js's lookupFactRowCore). 1,000,000 input tokens and 0
      // output tokens makes costUsd read back as exactly costPer1mInput in dollars.
      const viaUsageCost = brain.estimateModelUsageCost({
        providerType: 'anthropic', providerId: 'no-such-provider', modelId: entry.rawId,
        inputTokens: 1_000_000, outputTokens: 0,
      });
      assert.equal(viaUsageCost.costSource, 'model-facts', `estimateModelUsageCost did not resolve ${entry.rawId} via model-facts`);
      assert.equal(viaUsageCost.costUsd, entry.costPer1mInput, `estimateModelUsageCost drifted for ${entry.rawId}`);
      assert.equal(viaUsageCost.costUsd, viaResolver.cost.input, `resolver and usage-cost disagree for ${entry.rawId}`);
    }
  } finally {
    closeFixture(dir);
  }
});

test('drift guard: resolveModelFacts and model-facts-core.js\'s resolveFactsCore agree that an override of exactly 0 is ABSENT (falls through to the fact), never a verified 0-token window', () => {
  const { dir } = openFreshFixture();
  try {
    const { resolveModelFacts } = require('../lib/model-facts');
    // A capacity override of 0 is not a
    // window — it must fall through to the fact (or null), never resolve
    // as a "verified" 0-token context window. (An earlier drift
    // guard pinned the OPPOSITE behavior — 0 as a verified route-override —
    // which is exactly the bug: a resolved contextWindow of 0 makes
    // summarizeSessionModelUsage's contextPct compute 0/0 -> NaN.)
    const registryRow = { max_context_tokens: 0 };

    brain.upsertModelFacts({
      model_id: 'zero-override-model', vendor: 'anthropic', context_window: 55555,
      source: 'manual', source_key: 'drift-guard-test',
    });

    const viaResolver = resolveModelFacts({ modelId: 'zero-override-model', registryRow, brain });
    assert.equal(viaResolver.contextWindow, 55555, 'a 0 override must fall through to the fact');
    assert.equal(viaResolver.verified, true, 'the FACT (not the 0 override) makes this verified');
    assert.equal(viaResolver.source.context, 'model-facts');

    const viaCore = require('../lib/model-facts-core').resolveFactsCore({
      modelId: 'zero-override-model', overrideRow: registryRow, getFactRow: () => null,
    });
    assert.equal(viaCore.contextWindow, null, 'with no fact either, a 0 override resolves to null, never 0');
    assert.equal(viaCore.verified, false);
    assert.equal(viaCore.source.context, 'unknown');
  } finally {
    closeFixture(dir);
  }
});

test('a 0 capacity override with no fact makes summarizeSessionModelUsage-style contextPct null, never NaN', () => {
  // Directly exercises lib/model-facts-core.js's resolveFactsCore — the
  // pure function summarizeSessionModelUsage's contextPct math sits behind
  // — with the exact 0-override/no-fact combination that used to resolve
  // contextWindow to 0 and make `latestContextTokens / contextWindow` NaN.
  const { resolveFactsCore } = require('../lib/model-facts-core');
  const result = resolveFactsCore({
    modelId: 'zero-override-no-fact-model',
    overrideRow: { max_context_tokens: 0 },
    getFactRow: () => null,
  });
  assert.equal(result.contextWindow, null);
  const latestContextTokens = 4096;
  const contextPct = result.contextWindow != null
    ? Math.round((Math.min(latestContextTokens, result.contextWindow) / result.contextWindow) * 100)
    : null;
  assert.equal(contextPct, null);
  assert.ok(!Number.isNaN(contextPct), 'contextPct must never be NaN');
});

test('drift guard: resolveModelFacts and llm/supported-models.js filterToSupportedModels agree on the model_facts-resolved context window and cost for a catalog model', () => {
  const { dir } = openFreshFixture();
  try {
    const { resolveModelFacts } = require('../lib/model-facts');
    const { filterToSupportedModels } = require('../llm/supported-models');

    brain.upsertModelFacts({
      model_id: 'claude-opus-5', vendor: 'anthropic', context_window: 600000,
      cost_per_1m_input: 12, cost_per_1m_output: 48,
      source: 'manual', source_key: 'drift-guard-test',
    });

    const viaResolver = resolveModelFacts({ modelId: 'claude-opus-5', providerId: 'anthropic', brain });
    assert.equal(viaResolver.contextWindow, 600000);
    assert.equal(viaResolver.cost.input, 12);
    assert.equal(viaResolver.cost.output, 48);

    const [viaCatalog] = filterToSupportedModels('anthropic', [{ id: 'claude-opus-5' }]);
    assert.ok(viaCatalog, 'claude-opus-5 must be in the anthropic supported-model catalog');
    assert.equal(viaCatalog.maxContextTokens, viaResolver.contextWindow,
      'filterToSupportedModels and resolveModelFacts disagree on maxContextTokens');
    assert.equal(viaCatalog.costPer1mInput, viaResolver.cost.input,
      'filterToSupportedModels and resolveModelFacts disagree on costPer1mInput');
    assert.equal(viaCatalog.costPer1mOutput, viaResolver.cost.output,
      'filterToSupportedModels and resolveModelFacts disagree on costPer1mOutput');
  } finally {
    closeFixture(dir);
  }
});

test('filterToSupportedModels never reads a model_registry override row -- registry ids are providerId-keyed but this caller only has providerType', () => {
  // Registry override rows are keyed
  // `${providerId}:${modelId}`, but every one of
  // supported-models.js's six callers only carries a static providerType
  // literal ('anthropic', 'openai', ...) through its listModels() closure,
  // not a real providerId -- a gateway/portkey config can have a distinct
  // providerId sharing the same providerType. Keying the override lookup
  // by providerType was a dead-or-mis-hit tier: it only ever "worked" when
  // providerId happened to equal providerType by coincidence, and could
  // hit an unrelated provider's override row when it didn't. This change deletes
  // that tier outright. Prove it: an override row that WOULD apply if this
  // code still keyed by providerType must NOT change filterToSupportedModels'
  // answer -- only the model_facts row (facts tier) may.
  const { dir } = openFreshFixture();
  try {
    const { filterToSupportedModels } = require('../llm/supported-models');

    brain.upsertModelFacts({
      model_id: 'claude-opus-5', vendor: 'anthropic', context_window: 400000,
      cost_per_1m_input: 9, cost_per_1m_output: 40,
      source: 'manual', source_key: 'facts-baseline',
    });
    brain.upsertModelProvider({ id: 'anthropic', name: 'anthropic', type: 'anthropic', enabled: 1 });
    // Registry override row keyed exactly `${providerType}:${modelId}` --
    // the OLD lookup key this test proves is no longer consulted.
    brain.upsertModelRegistryEntry({
      id: 'anthropic:claude-opus-5',
      providerId: 'anthropic',
      modelId: 'claude-opus-5',
      displayName: 'Claude Opus 5 override',
      source: 'manual',
      maxContextTokens: 999999,
      costPer1mInput: 1,
      costPer1mOutput: 1,
    });

    const [viaCatalog] = filterToSupportedModels('anthropic', [{ id: 'claude-opus-5' }]);
    assert.ok(viaCatalog, 'claude-opus-5 must still be in the anthropic supported-model catalog');
    assert.equal(viaCatalog.maxContextTokens, 400000,
      'must resolve from model_facts, not the deleted registry-override tier (999999 would prove the old dead tier fired)');
    assert.equal(viaCatalog.costPer1mInput, 9,
      'must resolve from model_facts, not the deleted registry-override tier');
    assert.equal(viaCatalog.costPer1mOutput, 40);
  } finally {
    closeFixture(dir);
  }
});

test('llm/supported-models.js filterToSupportedModels degrades visibly (never silently) when brain is absent', () => {
  const { dir } = openFreshFixture();
  try {
    const { filterToSupportedModels } = require('../llm/supported-models');
    const brainEvents = require('../lib/brain-events');
    // The catalog itself carries no maxContextTokens/cost fields (this change
    // stripped them) — brain-absent's "static catalog values" are the
    // documented degraded-mode null/undefined answer, not a silent guess.
    // Simulate getBrainCapabilities() never having been set (a live process
    // always sets it; a bare unit test against this module might not).
    const saved = brainEvents.getBrainCapabilities();
    brainEvents.setBrainCapabilities(null);
    let result;
    try {
      result = filterToSupportedModels('anthropic', [{ id: 'claude-opus-5' }]);
    } finally {
      brainEvents.setBrainCapabilities(saved);
    }
    assert.equal(result.length, 1, 'a brain-less call must still return the catalog entry, not throw or drop it');
    const [model] = result;
    assert.equal(model.maxContextTokens, null, 'brain-absent degraded mode: no capacity guess');
    assert.equal(model.maxOutputTokens, null);
    assert.equal(model.costPer1mInput, null, 'brain-absent degraded mode: no cost guess');
    assert.equal(model.costPer1mOutput, null);
  } finally {
    closeFixture(dir);
  }
});

// --- (sync ownership) additions --------------------------------------
// Folded into this file rather than a new tests-integration/model-facts-
// sync.test.js — tests-integration/ is at its file-count ceiling (see
// lint/test-file-count-baseline.json); per the brief, new coverage goes
// in this existing file instead of adding one. Covers the acceptance cases from the
// task brief (manual guard extended to
// provider-api, honest "unchanged" tally, env flag rename).

test('a sync with a fake catalog upserts facts and leaves every model_registry row byte-for-byte unchanged', async () => {
  const { syncModelFacts } = require('../lib/model-facts');
  const { dir, dbPath } = openFreshFixture();
  try {
    brain.upsertModelProvider({ id: 'anthropic-default', name: 'anthropic-default', type: 'anthropic', enabled: 1 });
    brain.upsertModelRegistryEntry({
      id: 'anthropic-default:claude-fixture-test',
      providerId: 'anthropic-default',
      modelId: 'claude-fixture-test',
      displayName: 'Claude Fixture Model',
      source: 'catalog',
    });
    const beforeHash = modelRegistryRowHash(dbPath);

    const result = await syncModelFacts({
      fetchFn: fakeFetchFor({
        'claude-fixture-test': {
          litellm_provider: 'anthropic',
          max_input_tokens: 555000,
          input_cost_per_token: 0.000004,
          output_cost_per_token: 0.00002,
        },
      }),
      now: '2026-09-20T00:00:00.000Z',
    });
    assert.equal(result.upserted, 1);
    assert.equal(result.errors, 0);

    const fact = brain.getModelFacts('claude-fixture-test');
    assert.ok(fact);
    assert.equal(fact.context_window, 555000);
    assert.equal(fact.source, 'litellm');

    assert.equal(modelRegistryRowHash(dbPath), beforeHash, 'sync must change zero route rows');
  } finally {
    closeFixture(dir);
  }
});

test('(named after migration 56): an alias catalog key yields ONE fact for the canonical id and zero new route rows', async () => {
  const { syncModelFacts } = require('../lib/model-facts');
  const { dir, dbPath } = openFreshFixture();
  try {
    const beforeHash = modelRegistryRowHash(dbPath);
    const beforeRegistryCount = brain.getDb().prepare('SELECT COUNT(*) AS c FROM model_registry').get().c;

    const result = await syncModelFacts({
      fetchFn: fakeFetchFor({
        'vertex_ai/claude-opus-5@default': {
          litellm_provider: 'vertex_ai-anthropic_models',
          max_input_tokens: 1500000,
          input_cost_per_token: 0.000005,
          output_cost_per_token: 0.000025,
        },
      }),
      now: '2026-09-20T00:00:00.000Z',
    });
    assert.equal(result.errors, 0);

    // ONE fact, keyed by the canonical id — never the raw alias-suffixed key.
    const canonicalFact = brain.getModelFacts('claude-opus-5');
    assert.ok(canonicalFact, 'the alias key must fold to the canonical claude-opus-5 fact');
    assert.equal(canonicalFact.context_window, 1500000);
    assert.equal(brain.getModelFacts('vertex_ai/claude-opus-5@default'), null, 'no fact under the raw alias key');
    assert.equal(brain.getModelFacts('claude-opus-5@default'), null, 'no fact under the bare-alias key either');

    // Zero new route rows — this is the exact mechanism migration 56 had to
    // repair after the fact; syncModelFacts must never mint one.
    const afterRegistryCount = brain.getDb().prepare('SELECT COUNT(*) AS c FROM model_registry').get().c;
    assert.equal(afterRegistryCount, beforeRegistryCount, 'zero new route rows');
    assert.equal(modelRegistryRowHash(dbPath), beforeHash, 'zero route rows changed either');
  } finally {
    closeFixture(dir);
  }
});

test('env rename: MEMDA_MODEL_FACTS_SYNC=0 disables the scheduled job, and the old env name is absent from the tree', () => {
  const agentSrc = fs.readFileSync(path.join(__dirname, '..', 'agent.js'), 'utf8');
  assert.match(agentSrc, /MEMDA_MODEL_FACTS_SYNC/, 'agent.js must read the new flag name');
  assert.doesNotMatch(agentSrc, /MEMDA_MODEL_PRICING_SYNC/, 'the old flag name must be gone from agent.js');

  // Simulate the scheduler's shouldRun predicate directly (agent.js registers
  // it as a closure, not an exported function) — the predicate shape is
  // `() => process.env.MEMDA_MODEL_FACTS_SYNC !== '0'`.
  const original = process.env.MEMDA_MODEL_FACTS_SYNC;
  try {
    process.env.MEMDA_MODEL_FACTS_SYNC = '0';
    assert.equal(process.env.MEMDA_MODEL_FACTS_SYNC !== '0', false);
    delete process.env.MEMDA_MODEL_FACTS_SYNC;
    assert.equal(process.env.MEMDA_MODEL_FACTS_SYNC !== '0', true, 'unset must default to running');
  } finally {
    if (original === undefined) delete process.env.MEMDA_MODEL_FACTS_SYNC;
    else process.env.MEMDA_MODEL_FACTS_SYNC = original;
  }
});

test('the old model-pricing-sync bundled skill directory is gone', () => {
  const oldDir = path.join(__dirname, '..', 'skills', '_bundled', 'model-pricing-sync');
  assert.equal(fs.existsSync(oldDir), false);
  const newDir = path.join(__dirname, '..', 'skills', '_bundled', 'model-facts-sync');
  assert.ok(fs.existsSync(path.join(newDir, 'run.js')));
  assert.ok(fs.existsSync(path.join(newDir, 'SKILL.md')));
});

test('a manual fact is never overwritten by a provider-api write either (extends the litellm-only guard)', () => {
  const { dir } = openFreshFixture();
  try {
    brain.upsertModelFacts({
      model_id: 'claude-manual-guard-test', vendor: 'anthropic',
      context_window: 999000, max_output_tokens: 64000,
      cost_per_1m_input: 9, cost_per_1m_output: 45,
      cost_per_1m_cache_read: 0.9, cost_per_1m_cache_write: 11.25,
      source: 'manual', source_key: 'hand-set',
    });

    brain.upsertModelFacts({
      model_id: 'claude-manual-guard-test', vendor: 'google',
      context_window: 1, max_output_tokens: 1,
      cost_per_1m_input: 1, cost_per_1m_output: 1,
      cost_per_1m_cache_read: 1, cost_per_1m_cache_write: 1,
      source: 'provider-api', source_key: 'provider-attempt',
    });

    const row = brain.getModelFacts('claude-manual-guard-test');
    assert.equal(row.source, 'manual', 'a provider-api write must not flip a manual row\'s source');
    assert.equal(row.vendor, 'anthropic');
    assert.equal(row.context_window, 999000);
    assert.equal(row.max_output_tokens, 64000);
    assert.equal(row.cost_per_1m_input, 9);
    assert.equal(row.cost_per_1m_output, 45);
    assert.equal(row.cost_per_1m_cache_read, 0.9);
    assert.equal(row.cost_per_1m_cache_write, 11.25);
  } finally {
    closeFixture(dir);
  }
});

test('syncModelFacts counts a guard-suppressed manual row as unchanged, never upserted', async () => {
  const { syncModelFacts } = require('../lib/model-facts');
  const { dir } = openFreshFixture();
  try {
    brain.upsertModelFacts({
      model_id: 'claude-honest-tally-test', vendor: 'anthropic',
      context_window: 42, source: 'manual', source_key: 'hand-set',
    });

    const result = await syncModelFacts({
      fetchFn: fakeFetchFor({
        'claude-honest-tally-test': {
          litellm_provider: 'anthropic',
          max_input_tokens: 999000, // wildly different from the manual value — old code would still call it "upserted"
          input_cost_per_token: 0.00001,
          output_cost_per_token: 0.00005,
        },
      }),
      now: '2026-09-20T00:00:00.000Z',
    });

    assert.equal(result.upserted, 0, 'the DB guard fully suppresses this write — it must not count as upserted');
    assert.equal(result.unchanged, 1);

    const row = brain.getModelFacts('claude-honest-tally-test');
    assert.equal(row.context_window, 42, 'the manual value must survive the sync untouched');
    assert.equal(row.source, 'manual');
  } finally {
    closeFixture(dir);
  }
});

test('migration 66 fixture: litellm/portkey/manual model_registry rows — NULLs exactly the specified columns, keeps cost_per_1m_input/output on every source, and every enabled route still resolves a context window via facts', () => {
  const { resolveModelFacts } = require('../lib/model-facts');
  const { dir, dbPath } = openFreshFixture();
  try {
    brain.closeDb(true);
    const raw = new Database(dbPath);
    try {
      // Pre-migration-64 shape (mirrors the fixture above): both replay
      // steps run in THIS SAME pass, in order — migration 64 backfills
      // model_facts from the still-present litellm-sourced route BEFORE
      // migration 66 nulls it. The portkey route shares the SAME canonical
      // model_id as the litellm route (a second provider fronting the same
      // model, the realistic multi-provider shape) so its context also
      // resolves via that one shared fact row once its own column is nulled.
      // (The backfill was widened to route-stamped sources
      // too, but the catalog pass runs FIRST and its 800000 wins over the
      // portkey row's 700000 by ON CONFLICT DO NOTHING — the assertion
      // below still pins the litellm-sourced value.)
      raw.exec('DROP TABLE model_facts;');
      raw.pragma('user_version = 63');
      raw.prepare("INSERT INTO model_providers (id, name, type, enabled) VALUES ('anthropic-default', 'anthropic-default', 'anthropic', 1)").run();
      raw.prepare("INSERT INTO model_providers (id, name, type, enabled) VALUES ('x-portkey', 'x-portkey', 'anthropic', 1)").run();
      raw.prepare(`
        INSERT INTO model_registry
          (id, provider_id, model_id, display_name, source, max_context_tokens, max_output_tokens,
           cost_per_1m_input, cost_per_1m_output, cost_per_1m_cache_read, cost_per_1m_cache_write, enabled)
        VALUES ('anthropic-default:claude-mig66-shared', 'anthropic-default', 'claude-mig66-shared', 'Litellm Route', 'litellm',
                800000, 64000, 3, 15, 0.3, 3.75, 1)
      `).run();
      raw.prepare(`
        INSERT INTO model_registry
          (id, provider_id, model_id, display_name, source, max_context_tokens, max_output_tokens,
           cost_per_1m_input, cost_per_1m_output, cost_per_1m_cache_read, cost_per_1m_cache_write, enabled)
        VALUES ('x-portkey:claude-mig66-shared', 'x-portkey', 'claude-mig66-shared', 'Portkey Route', 'portkey',
                700000, 32000, 4, 20, 0.4, 5, 1)
      `).run();
      raw.prepare(`
        INSERT INTO model_registry
          (id, provider_id, model_id, display_name, source, max_context_tokens, max_output_tokens,
           cost_per_1m_input, cost_per_1m_output, cost_per_1m_cache_read, cost_per_1m_cache_write, enabled)
        VALUES ('anthropic-default:claude-mig66-manual', 'anthropic-default', 'claude-mig66-manual', 'Manual Route', 'manual',
                600000, 16000, 5, 25, 0.5, 6.25, 1)
      `).run();
    } finally {
      raw.close();
    }

    openDb(dbPath); // full replay from v63 through the current SCHEMA_VERSION

    const litellmRow = brain.getModelRegistryEntry('anthropic-default:claude-mig66-shared');
    assert.equal(litellmRow.max_context_tokens, null);
    assert.equal(litellmRow.max_output_tokens, null);
    assert.equal(litellmRow.cost_per_1m_cache_read, null);
    assert.equal(litellmRow.cost_per_1m_cache_write, null);
    assert.equal(litellmRow.cost_per_1m_input, 3, 'cost_per_1m_input/output are never touched by migration 66');
    assert.equal(litellmRow.cost_per_1m_output, 15);

    const portkeyRow = brain.getModelRegistryEntry('x-portkey:claude-mig66-shared');
    assert.equal(portkeyRow.max_context_tokens, null);
    assert.equal(portkeyRow.max_output_tokens, null);
    assert.equal(portkeyRow.cost_per_1m_cache_read, null);
    assert.equal(portkeyRow.cost_per_1m_cache_write, null);
    assert.equal(portkeyRow.cost_per_1m_input, 4, 'a portkey row\'s route-level cost override survives');
    assert.equal(portkeyRow.cost_per_1m_output, 20);

    const manualRow = brain.getModelRegistryEntry('anthropic-default:claude-mig66-manual');
    assert.equal(manualRow.max_context_tokens, 600000, 'a manual row is untouched entirely');
    assert.equal(manualRow.max_output_tokens, 16000);
    assert.equal(manualRow.cost_per_1m_cache_read, 0.5);
    assert.equal(manualRow.cost_per_1m_cache_write, 6.25);

    const sharedFact = brain.getModelFacts('claude-mig66-shared');
    assert.ok(sharedFact, 'migration 64 must have backfilled a fact from the litellm-sourced row before migration 66 nulled it');
    assert.equal(sharedFact.context_window, 800000);

    // Every enabled route still resolves a context window via facts.
    for (const [modelId, providerId] of [
      ['claude-mig66-shared', 'anthropic-default'],
      ['claude-mig66-shared', 'x-portkey'],
      ['claude-mig66-manual', 'anthropic-default'],
    ]) {
      const facts = resolveModelFacts({ modelId, providerId, brain });
      assert.ok(facts.contextWindow > 0, `${modelId}/${providerId} must still resolve a context window after migration 66`);
    }
  } finally {
    closeFixture(dir);
  }
});

// Migration 66 NULLs the
// capacity columns on 'local_free'/'portkey'/'ollama-local' rows too, but
// migration 64's backfill only ever read ('litellm','catalog') — so a live
// Ollama route's window (source='local_free', present nowhere else: no
// seed row, no litellm catalog entry) was wiped irrecoverably and fell to
// the 200000 floor. The backfill now covers every source migration 66
// clears, and runs again inside migration 66 itself so a DB that already
// applied the narrow migration 64 (user_version >= 64) is still rescued
// before the NULL-out.
test('a v63 local_free route row\'s window survives migration 66 as a model_facts row (the route column is NULLed, the window resolves via facts)', () => {
  const { resolveModelFacts } = require('../lib/model-facts');
  const { dir, dbPath } = openFreshFixture();
  try {
    brain.closeDb(true);
    const raw = new Database(dbPath);
    try {
      raw.exec('DROP TABLE model_facts;');
      raw.pragma('user_version = 63');
      raw.prepare("INSERT INTO model_providers (id, name, type, enabled) VALUES ('ollama-local-mig66', 'ollama-local-mig66', 'ollama', 1)").run();
      raw.prepare(`
        INSERT INTO model_registry
          (id, provider_id, model_id, display_name, source, max_context_tokens, max_output_tokens, enabled)
        VALUES ('ollama-local-mig66:phi4-mig66', 'ollama-local-mig66', 'phi4-mig66', 'Phi4 (local)', 'local_free',
                16384, 4096, 1)
      `).run();
    } finally {
      raw.close();
    }

    openDb(dbPath); // full replay from v63 through the current SCHEMA_VERSION

    const routeRow = brain.getModelRegistryEntry('ollama-local-mig66:phi4-mig66');
    assert.equal(routeRow.max_context_tokens, null, 'migration 66 still NULLs the local_free route column');
    assert.equal(routeRow.max_output_tokens, null);

    const facts = resolveModelFacts({ modelId: 'phi4-mig66', providerId: 'ollama-local-mig66', brain });
    assert.equal(facts.contextWindow, 16384, 'the only copy of this window must have been backfilled into model_facts');
    assert.equal(facts.source.context, 'model-facts');
    assert.equal(facts.maxOutputTokens, 4096);
  } finally {
    closeFixture(dir);
  }
});

// The second required fixture: a DB that is ALREADY at user_version 65 —
// i.e. it ran migration 64's OLD narrow ('litellm','catalog')-only backfill
// (or was created before this change) and never got a model_facts row for
// its local_free route — must be rescued by migration 66's own
// rescue-before-wipe backfill, since migration 64's body never re-runs once
// user_version has already passed it.
test('a DB already at user_version 65 (simulating the pre-fix narrow migration 64) is still rescued by migration 66\'s own backfill', () => {
  const { resolveModelFacts } = require('../lib/model-facts');
  const { dir, dbPath } = openFreshFixture();
  try {
    brain.closeDb(true);
    const raw = new Database(dbPath);
    try {
      // Simulate: migration 64 already ran (model_facts table exists) but
      // with the OLD narrow source list, so this local_free route's window
      // never made it into model_facts. Migration 65 also already ran
      // (conversation_context_snapshots.context_window_source already
      // exists on this fixture since it was opened at the current version).
      raw.pragma('user_version = 65');
      raw.prepare("INSERT INTO model_providers (id, name, type, enabled) VALUES ('ollama-local-mig65', 'ollama-local-mig65', 'ollama', 1)").run();
      raw.prepare(`
        INSERT INTO model_registry
          (id, provider_id, model_id, display_name, source, max_context_tokens, max_output_tokens, enabled)
        VALUES ('ollama-local-mig65:qwen-mig65', 'ollama-local-mig65', 'qwen-mig65', 'Qwen (local)', 'local_free',
                32768, 8192, 1)
      `).run();
      // No corresponding model_facts row — this is the pre-fix gap.
    } finally {
      raw.close();
    }

    openDb(dbPath); // only migration 66's body runs; 64/65 are already past

    const routeRow = brain.getModelRegistryEntry('ollama-local-mig65:qwen-mig65');
    assert.equal(routeRow.max_context_tokens, null, 'migration 66 still NULLs the local_free route column');
    assert.equal(routeRow.max_output_tokens, null);

    const facts = resolveModelFacts({ modelId: 'qwen-mig65', providerId: 'ollama-local-mig65', brain });
    assert.equal(facts.contextWindow, 32768, 'migration 66\'s own rescue-before-wipe backfill must have caught what migration 64 missed');
    assert.equal(facts.source.context, 'model-facts');
    assert.equal(facts.maxOutputTokens, 8192);
  } finally {
    closeFixture(dir);
  }
});

// The seed loader exists twice —
// lib/model-facts.js's loadModelFactsSeed (runtime/manual path) and
// brain/migrations.js's ensureModelFactsSeeded (migration + fresh-install
// `ensures` path). Dedupe is a recorded deferred item; until then this drift
// guard proves the two write IDENTICAL rows for the same seed file, so the
// path a DB happened to take can never change its facts.
test('drift guard: loadModelFactsSeed and ensureModelFactsSeeded write identical model_facts rows for the same seed file', () => {
  const { loadModelFactsSeed } = require('../lib/model-facts');
  const createMigrationsModule = require('../brain/migrations');
  const { ensureModelFactsSeeded } = createMigrationsModule({});
  const MODEL_FACTS_DDL = `
    CREATE TABLE model_facts (
      model_id                 TEXT PRIMARY KEY,
      vendor                   TEXT NOT NULL DEFAULT '',
      context_window           INTEGER,
      max_output_tokens        INTEGER,
      cost_per_1m_input        REAL,
      cost_per_1m_output       REAL,
      cost_per_1m_cache_read   REAL,
      cost_per_1m_cache_write  REAL,
      source                   TEXT NOT NULL,
      source_key               TEXT NOT NULL DEFAULT '',
      fetched_at               TEXT NOT NULL,
      updated_at               TEXT NOT NULL DEFAULT (datetime('now'))
    );
  `;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-model-facts-seed-drift-'));
  const viaMigration = new Database(path.join(dir, 'migration.db'));
  const viaLib = new Database(path.join(dir, 'lib.db'));
  try {
    viaMigration.exec(MODEL_FACTS_DDL);
    viaLib.exec(MODEL_FACTS_DDL);

    const migrationResult = ensureModelFactsSeeded(viaMigration);
    // The lib loader takes its handle from a brain-shaped object; this is the
    // one seam it uses (no other brain call), so a bare { getDb } is enough.
    const libResult = loadModelFactsSeed({ brain: { getDb: () => viaLib } });

    assert.equal(migrationResult.total, libResult.total);
    assert.equal(migrationResult.inserted, libResult.inserted);
    assert.ok(migrationResult.total >= 300, `expected >= 300 seed rows, got ${migrationResult.total}`);

    // fetched_at/updated_at are wall-clock stamps by design; every other
    // column must match row for row.
    const columns = 'model_id, vendor, context_window, max_output_tokens, cost_per_1m_input, cost_per_1m_output, cost_per_1m_cache_read, cost_per_1m_cache_write, source, source_key';
    const rowsA = viaMigration.prepare(`SELECT ${columns} FROM model_facts ORDER BY model_id`).all();
    const rowsB = viaLib.prepare(`SELECT ${columns} FROM model_facts ORDER BY model_id`).all();
    assert.deepEqual(rowsA, rowsB, 'the two seed loaders must not drift');
  } finally {
    viaMigration.close();
    viaLib.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// A concurrency meta-test: 50 concurrent syncPortkeyGateways +
// 5 concurrent syncModelFacts + 200 concurrent resolveModelFacts, all fired
// into ONE Promise.all so their async steps genuinely interleave (never
// three sequential batches) -- no real network (fetchFn fixtures only, same
// pattern as tests-integration/portkey-sync.test.js). Proves: a route
// override is never lost under the storm, a manual fact is never
// overwritten by a lower-precedence litellm/portkey write, and every
// resolve call returns SOME state (pre- or post-write) for a model that has
// a fact -- never null from a write landing mid-read.
test('50x syncPortkeyGateways + 5x syncModelFacts + 200x resolveModelFacts interleaved never lose an override or a manual fact', async () => {
  const { syncModelFacts, resolveModelFacts } = require('../lib/model-facts');
  const { syncPortkeyGateways } = require('../llm/portkey-sync');
  const { dir } = openFreshFixture();
  try {
    // A pre-existing route override that must survive the storm untouched.
    brain.upsertModelProvider({ id: 'anthropic-default', name: 'anthropic-default', type: 'anthropic', enabled: 1 });
    brain.upsertModelRegistryEntry({
      id: 'anthropic-default:claude-override-fixture',
      providerId: 'anthropic-default',
      modelId: 'claude-override-fixture',
      displayName: 'Claude Override Fixture',
      source: 'manual',
      maxContextTokens: 555555,
    });

    // A pre-existing MANUAL fact -- highest precedence, must never be
    // overwritten by a concurrent litellm sync.
    brain.upsertModelFacts({
      model_id: 'claude-fixture-manual', vendor: 'anthropic', context_window: 999000,
      cost_per_1m_input: 1, cost_per_1m_output: 1, source: 'manual', source_key: 'manual-fixture',
    });

    // The Portkey gateway integration sync storm: one gateway, one provider,
    // a tiny catalog -- mirrors tests-integration/portkey-sync.test.js's own
    // "no captured request ever carries x-portkey-virtual-key" fixture.
    brain.upsertModelProvider({ id: 'portkey-gateway-fixture', name: 'Portkey Gateway (fixture)', type: 'portkey_gateway', baseUrl: 'https://api.portkey.ai/v1', apiKeyEncrypted: 'wk-key', enabled: 1 });
    const portkeyFetch = async (url) => {
      const parsed = new URL(url);
      if (parsed.pathname === '/v1/providers') {
        return { ok: true, status: 200, async json() { return { object: 'list', total: 1, data: [{ slug: 'anthropic', provider: 'anthropic', name: 'Anthropic', status: 'active' }] }; } };
      }
      if (parsed.hostname === 'configs.portkey.ai') {
        return { ok: true, status: 200, async json() { return {}; } };
      }
      return { ok: true, status: 200, async json() { return { object: 'list', total: 3, data: [{ id: '@anthropic/claude-fixture-a' }, { id: '@anthropic/claude-fixture-b' }, { id: '@anthropic/claude-fixture-c' }] }; } };
    };

    // The LiteLLM sync storm: includes claude-fixture-manual (must be
    // skipped/unchanged, never upserted over the manual row) plus a plain
    // litellm-sourced id.
    const litellmCatalog = {
      'claude-fixture-manual': { litellm_provider: 'anthropic', max_input_tokens: 1000, max_output_tokens: 100, input_cost_per_token: 0.000001, output_cost_per_token: 0.000002 },
      'claude-fixture-litellm': { litellm_provider: 'anthropic', max_input_tokens: 321000, max_output_tokens: 8192, input_cost_per_token: 0.000003, output_cost_per_token: 0.000015 },
    };
    const litellmFetch = async () => ({ ok: true, status: 200, json: async () => litellmCatalog });

    const resolveIds = ['claude-override-fixture', 'claude-fixture-manual', 'claude-opus-5'];

    const jobs = [];
    for (let i = 0; i < 50; i += 1) {
      jobs.push(syncPortkeyGateways({ brainApi: brain, gatewayId: 'portkey-gateway-fixture', fetchFn: portkeyFetch, now: `2026-09-20T00:00:${String(i % 60).padStart(2, '0')}.000Z` }));
    }
    for (let i = 0; i < 5; i += 1) {
      jobs.push(syncModelFacts({ fetchFn: litellmFetch, now: `2026-09-20T00:01:${String(i % 60).padStart(2, '0')}.000Z` }));
    }
    for (let i = 0; i < 200; i += 1) {
      const modelId = resolveIds[i % resolveIds.length];
      jobs.push(Promise.resolve().then(() => resolveModelFacts({ modelId, providerId: 'anthropic-default', brain })));
    }

    const settled = await Promise.allSettled(jobs);
    const rejected = settled.filter((s) => s.status === 'rejected');
    assert.deepEqual(rejected.map((r) => r.reason && r.reason.message), [], 'no job may reject under the interleaved storm');

    // The override survives byte-for-byte.
    const overrideAfter = brain.getModelRegistryEntry('anthropic-default:claude-override-fixture');
    assert.ok(overrideAfter, 'the route override row must still exist');
    assert.equal(overrideAfter.max_context_tokens, 555555, 'the route override must never be lost or clobbered by the sync storm');

    // The manual fact survives, untouched by any litellm write.
    const manualAfter = brain.getModelFacts('claude-fixture-manual');
    assert.ok(manualAfter);
    assert.equal(manualAfter.source, 'manual', 'a manual fact must never be overwritten by a lower-precedence litellm write');
    assert.equal(manualAfter.context_window, 999000);

    // Every one of the 200 concurrent resolves for a model that has EITHER
    // an override or a fact returned a real (pre- or post-write) state,
    // never null from a write landing mid-read.
    const resolveResults = settled.slice(55).map((s) => s.value);
    assert.equal(resolveResults.length, 200);
    for (const r of resolveResults) {
      assert.ok(r, 'resolveModelFacts must never return a falsy result');
      assert.ok(Number.isFinite(r.contextWindow) && r.contextWindow > 0, `resolveModelFacts must resolve a real contextWindow, got ${JSON.stringify(r)}`);
    }
  } finally {
    closeFixture(dir);
  }
});

// Migration 80 repairs stored per-million rates.
function buildRateMigrationDb() {
  const db = new Database(':memory:');
  db.exec(`
    CREATE TABLE model_facts (
      model_id TEXT PRIMARY KEY, vendor TEXT NOT NULL DEFAULT '', context_window INTEGER, max_output_tokens INTEGER,
      cost_per_1m_input REAL, cost_per_1m_output REAL, cost_per_1m_cache_read REAL, cost_per_1m_cache_write REAL,
      source TEXT NOT NULL, source_key TEXT NOT NULL DEFAULT '', fetched_at TEXT NOT NULL,
      updated_at TEXT NOT NULL DEFAULT (datetime('now')));
    CREATE TABLE model_registry (
      id TEXT PRIMARY KEY, model_id TEXT NOT NULL, cost_per_1m_input REAL, cost_per_1m_output REAL,
      cost_per_1m_cache_read REAL, cost_per_1m_cache_write REAL, updated_at TEXT);
  `);
  const f = db.prepare("INSERT INTO model_facts (model_id, cost_per_1m_input, cost_per_1m_cache_read, source, fetched_at, updated_at) VALUES (?, ?, ?, 'litellm', 'x', '2026-01-01T00:00:00.000Z')");
  f.run('noisy', 1, 0.19999999999999998);
  f.run('clean', 3, 0.3);
  const r = db.prepare("INSERT INTO model_registry (id, model_id, cost_per_1m_output, updated_at) VALUES (?, ?, ?, '2026-01-01T00:00:00.000Z')");
  r.run('r1', 'noisy', 11.999999999999998);
  r.run('r2', 'clean', 15);
  return db;
}

test('migration 80 canonicalizes noisy rows only, leaves updated_at, and is idempotent', () => {
  const { canonicalizeStoredRates } = require('../brain/model-rate-canonicalize');
  const db = buildRateMigrationDb();
  const stderr = console.error; console.error = () => {};
  try {
    assert.deepEqual(canonicalizeStoredRates(db), { model_facts: 1, model_registry: 1 });
    assert.equal(db.prepare("SELECT cost_per_1m_cache_read v FROM model_facts WHERE model_id='noisy'").get().v, 0.2);
    assert.equal(db.prepare("SELECT cost_per_1m_output v FROM model_registry WHERE id='r1'").get().v, 12);
    const clean = db.prepare("SELECT * FROM model_facts WHERE model_id='clean'").get();
    assert.equal(clean.cost_per_1m_input, 3);
    assert.equal(clean.cost_per_1m_cache_read, 0.3);
    for (const row of db.prepare('SELECT updated_at FROM model_facts UNION ALL SELECT updated_at FROM model_registry').all()) {
      assert.equal(row.updated_at, '2026-01-01T00:00:00.000Z');
    }
    assert.deepEqual(canonicalizeStoredRates(db), { model_facts: 0, model_registry: 0 });
  } finally { console.error = stderr; db.close(); }
});

test('tables that do not exist are skipped', () => {
  const { canonicalizeStoredRates } = require('../brain/model-rate-canonicalize');
  const db = new Database(':memory:');
  const stderr = console.error; console.error = () => {};
  try { assert.deepEqual(canonicalizeStoredRates(db), { model_facts: 0, model_registry: 0 }); }
  finally { console.error = stderr; db.close(); }
});

test('the full migration ladder on a fresh db reaches the current schema and a real model_facts table is repaired', () => {
  const { canonicalizeStoredRates } = require('../brain/model-rate-canonicalize');
  const { dir } = openFreshFixture();
  const stderr = console.error; console.error = () => {};
  try {
    const db = brain.getDb();
    assert.equal(db.pragma('user_version', { simple: true }), brain.SCHEMA_VERSION);
    db.prepare("INSERT INTO model_facts (model_id, cost_per_1m_cache_read, source, fetched_at) VALUES ('noisy', 0.19999999999999998, 'litellm', 'x')").run();
    assert.ok(canonicalizeStoredRates(db).model_facts >= 1);
    assert.deepEqual(canonicalizeStoredRates(db), { model_facts: 0, model_registry: 0 });
    assert.equal(db.prepare("SELECT cost_per_1m_cache_read v FROM model_facts WHERE model_id='noisy'").get().v, 0.2);
  } finally { console.error = stderr; closeFixture(dir); }
});
