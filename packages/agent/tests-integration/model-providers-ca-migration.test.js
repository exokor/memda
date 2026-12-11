'use strict';

// A DB at the previous schema version (67, before
// the ca_cert_pem column) migrates cleanly through the real
// brain.initDb() entrypoint, and a pre-existing model_providers row reads
// back ca_cert_pem null (never throws on the missing column, never leaves
// it undefined).
//
// Split into its own file (rather than living alongside the
// tests in model-providers-ca.test.js): test-hygiene-lint's H-4 allows only
// ONE textual initDb() call per file, and only from module scope or
// test.before() — this fixture needs a "build fresh, then rewind, then
// re-migrate" shape (same pattern as tests-integration/migration-fixture-
// upgrade.test.js), so the "build fresh" half is done via the shared
// cloneDb() helper (whose own initDb() call lives in that helper file, not
// here) and the "re-migrate" half is the one initDb() call this file makes,
// from test.before().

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

test.before(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-ca-migration-'));

  // 1. A real, fully-migrated DB (cloneDb's own initDb() call, not this file's).
  cloneDb(dir);
  brain.closeDb(true);

  // 2. Rewind to the pre-column shape: drop the column, stamp user_version back
  // to 67, and seed a row in the OLD shape via a raw handle (brain.js's
  // app-layer INSERT now always writes ca_cert_pem, so seeding must go
  // around it).
  dbPath = path.join(dir, 'brain.db');
  const raw = new Database(dbPath);
  try {
    raw.prepare('ALTER TABLE model_providers DROP COLUMN ca_cert_pem').run();
    raw.pragma('user_version = 67');
    raw.prepare(`
      INSERT INTO model_providers (id, name, type, base_url, api_key_encrypted, enabled)
      VALUES ('pre-wp1-provider', 'Legacy provider', 'openai-compatible-legacy', 'https://legacy.example.internal/v1', 'legacy-key', 1)
    `).run();
  } finally {
    raw.close();
  }

  // 3. Reopen through the real entrypoint — the same call every real boot makes.
  brain.initDb(dbPath);
  migratedRow = brain.getModelProviderWithKey('pre-wp1-provider');
  migratedUserVersion = brain.getDb().pragma('user_version', { simple: true });
  brain.closeDb(true);
});

test.after(() => {
  try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* expected: best-effort tmpdir cleanup */ }
});

test('a pre-ca_cert_pem DB (no ca_cert_pem column) migrates through to the current schema', () => {
  // Rewound to 67 (pre-ca_cert_pem); the real entrypoint runs the whole ladder,
  // so this always lands on brain.SCHEMA_VERSION (68's ca_cert_pem, 69's
  // max_output_tokens/reasoning_field/reasoning_effort_default), not a
  // hardcoded 68 — see packages/agent/tests-integration/model-providers-effort-migration.test.js
  // for the 69-specific column proof.
  assert.equal(migratedUserVersion, brain.SCHEMA_VERSION);
});

test('a pre-existing model_providers row survives the migration and reads back ca_cert_pem null', () => {
  assert.ok(migratedRow, 'pre-existing row must survive the migration');
  assert.equal(migratedRow.id, 'pre-wp1-provider');
  assert.equal(migratedRow.ca_cert_pem, null, 'must read back null, never undefined-as-missing-column');
  // Untouched columns prove this was a real additive migration, not a rebuild.
  assert.equal(migratedRow.base_url, 'https://legacy.example.internal/v1');
  assert.equal(migratedRow.api_key_encrypted, 'legacy-key');
});
