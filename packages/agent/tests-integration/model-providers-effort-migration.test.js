'use strict';

// The model proxy's
// buildRoute() (packages/ctm/lib/model-proxy/routes.js) reads
// providerRow.max_output_tokens/reasoning_field/reasoning_effort_default, but
// model_providers had no such columns, so every route ran on defaults. This
// migration (69) adds them additively/nullably. Follows the exact structure of
// the sibling model-providers-ca-migration.test.js (migration 68) — see that
// file's header comment for why the "rewind, re-migrate" fixture needs its own
// file, and why everything else that needs a live DB piggybacks on the SAME
// initDb() call rather than adding a second one (H-4: only one textual
// initDb() call per file, from module scope or test.before()).

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Database = require('better-sqlite3');

const brain = require('../brain');
const { cloneDb } = require('../tests/helpers/temp-brain-db');

let dir;
let dbPath;
let migratedRow;
let migratedUserVersion;
let schemaVersionAfterMigration;
let migratedUsageLedgerColumns;
let upsertRow;
let invalidEffortThrew;
let invalidMaxOutputTokensThrew;

test.before(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-effort-migration-'));

  // 1. A real, fully-migrated DB (cloneDb's own initDb() call, not this file's).
  cloneDb(dir);
  brain.closeDb(true);

  // 2. Rewind to the pre-migration shape: drop the three columns, stamp user_version
  // back to 68, and seed a row in the OLD shape via a raw handle (brain.js's
  // app-layer INSERT now always writes them, so seeding must go around it).
  dbPath = path.join(dir, 'brain.db');
  const raw = new Database(dbPath);
  try {
    raw.prepare('ALTER TABLE model_providers DROP COLUMN max_output_tokens').run();
    raw.prepare('ALTER TABLE model_providers DROP COLUMN reasoning_field').run();
    raw.prepare('ALTER TABLE model_providers DROP COLUMN reasoning_effort_default').run();
    raw.pragma('user_version = 68');
    raw.prepare(`
      INSERT INTO model_providers (id, name, type, base_url, api_key_encrypted, enabled)
      VALUES ('pre-wp0-provider', 'Legacy provider', 'openai-compatible-legacy', 'https://legacy.example.internal/v1', 'legacy-key', 1)
    `).run();
  } finally {
    raw.close();
  }

  // 3. Reopen through the real entrypoint — the same call every real boot makes.
  brain.initDb(dbPath);
  migratedRow = brain.getModelProviderWithKey('pre-wp0-provider');
  migratedUserVersion = brain.getDb().pragma('user_version', { simple: true });
  schemaVersionAfterMigration = brain.SCHEMA_VERSION;
  migratedUsageLedgerColumns = new Set(
    brain.getDb().pragma('table_info(model_usage_ledger)').map(({ name }) => name),
  );

  // 4. Piggybacked on the same already-migrated (still-open) DB rather
  // than opening a second one: upsert/get round-trip the three new fields,
  // and an invalid reasoning_effort_default / maxOutputTokens throws.
  brain.upsertModelProvider({
    id: 'effort-upsert-row',
    name: 'Effort Upsert Row',
    type: 'openai-compatible-effort',
    baseUrl: 'https://box-a.example.internal/v1',
    apiKeyEncrypted: 'k',
    enabled: 1,
    maxOutputTokens: 4096,
    reasoningField: 'reasoning_content',
    reasoningEffortDefault: 'low',
  });
  upsertRow = brain.getModelProviderWithKey('effort-upsert-row');

  try {
    brain.upsertModelProvider({ id: 'effort-bad-row', name: 'Bad', type: 'openai-compatible-effort', reasoningEffortDefault: 'not-a-real-effort' });
    invalidEffortThrew = null;
  } catch (err) {
    invalidEffortThrew = err;
  }

  try {
    brain.upsertModelProvider({ id: 'effort-bad-tokens-row', name: 'Bad', type: 'openai-compatible-effort', maxOutputTokens: -1 });
    invalidMaxOutputTokensThrew = null;
  } catch (err) {
    invalidMaxOutputTokensThrew = err;
  }

  brain.closeDb(true);
});

test.after(() => {
  try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* expected: best-effort tmpdir cleanup */ }
});

test('a schema-68 DB (no effort columns) migrates to the current exported schema version', () => {
  assert.equal(migratedUserVersion, schemaVersionAfterMigration);
  // Identity (migration 72, renumbered from 70 in the main merge, 2026-09-28)
  // and main's usage-accounting migrations (70/71) both bumped SCHEMA_VERSION past
  // this test's original 69 — asserted against the module's own constant so a
  // future bump does not require touching this unrelated test again.
  assert.equal(schemaVersionAfterMigration, brain.SCHEMA_VERSION);
});

test('the current schema includes every additive migration 70 usage-ledger column', () => {
  for (const column of [
    'cache_write_input_tokens',
    'cache_write_5m_input_tokens',
    'cache_write_1h_input_tokens',
    'origin_prompt_id',
    'agent_run_id',
    'parent_agent_run_id',
    'execution_id',
    'requested_model_id',
    'usage_final',
    'normalization_version',
    'raw_usage_json',
  ]) {
    assert.ok(migratedUsageLedgerColumns.has(column), `expected migration 70 column ${column}`);
  }
});

test('a pre-existing model_providers row survives the migration and reads back all three columns null', () => {
  assert.ok(migratedRow, 'pre-existing row must survive the migration');
  assert.equal(migratedRow.id, 'pre-wp0-provider');
  assert.equal(migratedRow.max_output_tokens, null, 'must read back null, never undefined-as-missing-column');
  assert.equal(migratedRow.reasoning_field, null);
  assert.equal(migratedRow.reasoning_effort_default, null);
  // Untouched columns prove this was a real additive migration, not a rebuild.
  assert.equal(migratedRow.base_url, 'https://legacy.example.internal/v1');
  assert.equal(migratedRow.api_key_encrypted, 'legacy-key');
});

test('upsertModelProvider round-trips max_output_tokens/reasoning_field/reasoning_effort_default', () => {
  assert.ok(upsertRow);
  assert.equal(upsertRow.max_output_tokens, 4096);
  assert.equal(upsertRow.reasoning_field, 'reasoning_content');
  assert.equal(upsertRow.reasoning_effort_default, 'low');
});

test('an invalid reasoning_effort_default throws', () => {
  assert.ok(invalidEffortThrew instanceof Error, 'expected upsertModelProvider to throw for an invalid reasoningEffortDefault');
  assert.match(invalidEffortThrew.message, /Invalid reasoningEffortDefault/);
});

test('an invalid (non-positive) maxOutputTokens throws', () => {
  assert.ok(invalidMaxOutputTokensThrew instanceof Error, 'expected upsertModelProvider to throw for a non-positive maxOutputTokens');
  assert.match(invalidMaxOutputTokensThrew.message, /maxOutputTokens must be a positive integer or null/);
});
