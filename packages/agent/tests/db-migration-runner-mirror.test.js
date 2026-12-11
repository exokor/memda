'use strict';

// The migration-runner primitive lives canonically at
// packages/shared/db-migration-runner.js; memda requires that one copy (`../shared/db-migration-runner`).
//
// The release-schema authority
// is packages/shared/release-contract.js + packages/shared/release-schema.json. It was once vendored as a byte-identical
// copy under packages/agent/shared/ and this file guarded the pair with two copy-identity tests.
//
// An earlier change removed every packages/agent/shared/ duplicate -- memda now
// requires the ONE canonical packages/shared/ copy -- so the mirror no longer exists in ANY layout. The two
// identity tests went with it (they had nothing left to compare, and their "mirror not present" skip
// became an unexpected release-mode skip, which the nightly full tier forbids). What always ran in
// every layout, and still does, is the check below: the release contract is REQUIRED (not merely read
// as text) and derives the published targets.

const test = require('node:test');
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const Database = require('better-sqlite3');

const releaseContract = require('@memda/shared/release-contract.js');
// Migration 123's block moved here from tests/brain-migration-123-route-decisions.test.js
// (test-file-count ceiling). It builds the migrations module exactly as the split suite's init/01.js
// does -- createMigrationsModule() with the shared noop deps.
const pnoop = require('./brain-migrations-module.test/parts/01-noop');
const createMigrationsModule = require('../brain/migrations.js');

const mod = createMigrationsModule(pnoop.makeDeps());

test('the release-contract authority loads and derives the published targets', () => {
  const expected = {
    schema: 1,
    targets: { ctm: 64, memda: 123 },
    migrationInputs: { ctm: { min: 0, max: 64 }, memda: { min: 0, max: 123 } },
    readable: { ctm: { min: 64, max: 64 }, memda: { min: 123, max: 123 } },
    authorities: { ctm: 'ctm-settings', memda: 'sqlite-user-version' },
  };

  assert.equal(typeof releaseContract.releaseSchemaContract, 'function', 'releaseSchemaContract must be exported');
  assert.equal(typeof releaseContract.validateReleaseSchemaMetadata, 'function', 'validateReleaseSchemaMetadata must be exported');
  assert.equal(typeof releaseContract.assertMigrationRegistry, 'function', 'assertMigrationRegistry must be exported');
  assert.deepEqual(releaseContract.releaseSchemaContract(), expected, 'the derived contract must match');
});

// ---------------------------------------------------------------------------------------------
// migration 123 widens `delegate_route_decisions.source`'s CHECK to admit 'rule' (a
// measured-rung win). SQLite cannot alter a CHECK, so the migration REBUILDS the table from the
// module's own DELEGATE_ROUTE_DECISIONS_DDL text, copying every row. Same shape as the 116/121
// blocks in the split suite: one DDL function shared by the ladder step and the boot `ensures`
// entry, with a sqlite_master probe for idempotence. The table carries no index, so the rebuild
// needs no index recreation and there is deliberately no SCHEMA_INVARIANTS row.
//
// (Moved here from tests/brain-migration-123-route-decisions.test.js to stay under
// the test-file-count ceiling. It was carved out of the mechanically split
// brain-migrations-module.test.js ladder suite: that split entry's plan cannot carry a hand-added
// init part (the split-file proof re-derives every emitted file from the plan), so this block lives
// here and builds the migrations module exactly as the split suite's init/01.js does --
// createMigrationsModule() with the shared noop deps -- rather than copying that wiring.)
describe('brain/migrations.js migration 123 (delegate_route_decisions.source admits rule)', () => {
  const { ensureHelperRulesSchemaV5, DELEGATE_ROUTE_DECISIONS_DDL } = require('../brain/helper-rules-schema');
  const { brainSchemaEnsures } = require('../brain/schema-ensures');

  // The pre-widening text, copied verbatim from migration 106's module DDL before this change.
  const OLD_DDL = `
CREATE TABLE IF NOT EXISTS delegate_route_decisions (
  id TEXT PRIMARY KEY,
  worker_id TEXT,
  task_class TEXT NOT NULL, harness TEXT NOT NULL,
  champion_route TEXT NOT NULL, champion_model TEXT NOT NULL,
  chosen_route TEXT NOT NULL, chosen_model TEXT NOT NULL,
  source TEXT NOT NULL CHECK (source IN ('champion','override')),
  reason TEXT NOT NULL DEFAULT '',
  inputs_json TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
`;
  const tableSql = (db) => db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'delegate_route_decisions'").get()?.sql || '';
  const insert = (db, id, source) => db.prepare(`INSERT INTO delegate_route_decisions
    (id, worker_id, task_class, harness, champion_route, champion_model, chosen_route, chosen_model, source, reason, inputs_json)
    VALUES (?,?,?,?,?,?,?,?,?,?,?)`).run(id, null, 'review', 'claude-code', 'r', 'm', 'r', 'm', source, '', '{"candidates":[]}');

  it('is registered as the ladder tail, shares the ensures DDL function, and has no invariant row', () => {
    assert.equal(typeof mod.MIGRATIONS[123], 'function');
    assert.equal(typeof ensureHelperRulesSchemaV5, 'function', 'the shared module exports the DDL function');
    assert.equal(Math.max(...Object.keys(mod.MIGRATIONS).map(Number)), 123, 'the ladder tail is 123');
    assert.equal(mod.SCHEMA_VERSION, 123);
    // The rebuild keeps every column, so an invariant row naming one would never detect a loss.
    assert.equal(mod.SCHEMA_INVARIANTS.some((row) => row.migration === 123), false);
  });

  it('rebuilds the pre-widening table, keeps every row, admits rule, still refuses an unknown source', () => {
    const db = new Database(':memory:');
    try {
      db.exec(OLD_DDL);
      // A row per OLD source value -- the two the narrow CHECK admitted.
      insert(db, 'd1', 'champion');
      insert(db, 'd2', 'override');
      assert.throws(() => insert(db, 'd3', 'rule'), /CHECK constraint failed/, 'the old CHECK refuses rule');

      mod.MIGRATIONS[123](db);
      assert.match(tableSql(db), /source TEXT NOT NULL CHECK \(source IN \('champion','override','rule'\)\)/);
      assert.deepEqual(
        db.prepare('SELECT id, source FROM delegate_route_decisions ORDER BY id').all(),
        [{ id: 'd1', source: 'champion' }, { id: 'd2', source: 'override' }],
        'every pre-existing row survives the rebuild',
      );
      insert(db, 'd3', 'rule');
      assert.equal(db.prepare("SELECT source FROM delegate_route_decisions WHERE id = 'd3'").get().source, 'rule');
      assert.throws(() => insert(db, 'd4', 'sampled'), /CHECK constraint failed/, 'the widened CHECK still refuses an invented source');

      // Idempotence: a rerun changes neither the DDL nor the rows.
      const before = tableSql(db);
      const rows = JSON.stringify(db.prepare('SELECT * FROM delegate_route_decisions ORDER BY id').all());
      mod.MIGRATIONS[123](db);
      assert.equal(tableSql(db), before, 'a rerun rewrites nothing');
      assert.equal(JSON.stringify(db.prepare('SELECT * FROM delegate_route_decisions ORDER BY id').all()), rows);
    } finally {
      db.close();
    }
  });

  it('the boot ensures list carries the fresh-install entry and runs that same DDL function', () => {
    const ensures = brainSchemaEnsures({
      conversationProjectionV2: { ensureConversationProjectionV2() {} },
      ensureModelFactsSeeded() {},
      ensureUsageSchema() {},
    });
    const entry = ensures.find((candidate) => candidate.label === 'helper-rules-schema-v5');
    assert.ok(entry, 'the ensures list must carry the helper-rules-schema-v5 entry');
    const fresh = new Database(':memory:');
    const upgraded = new Database(':memory:');
    try {
      // The FRESH path: migration 106's own DDL text (now widened) creates the table.
      fresh.exec(DELEGATE_ROUTE_DECISIONS_DDL);
      // The UPGRADE path: the pre-widening table, then the rebuild entry.
      upgraded.exec(OLD_DDL);
      entry.run(upgraded);
      assert.equal(tableSql(fresh), tableSql(upgraded), 'fresh and upgraded paths produce identical DDL');
      assert.match(tableSql(upgraded), /'rule'/);
      // A bare handle with no such table (an older CTM) is left alone, never a throw.
      const bare = new Database(':memory:');
      try {
        assert.doesNotThrow(() => entry.run(bare));
      } finally {
        bare.close();
      }
    } finally {
      fresh.close();
      upgraded.close();
    }
  });
});
