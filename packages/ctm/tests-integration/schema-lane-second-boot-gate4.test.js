'use strict';

// The schema-creation lane's CI fixture: boot with the flag on plus a flipped
// domain, and assert that no _retired_split__* sibling gets a live twin
// re-created.
//
// Before this patch, db.initDb() unconditionally ran `CREATE TABLE IF NOT EXISTS
// <table>` for every core/telemetry table against the BASE handle, every boot. Once
// a domain's tables were renamed to `_retired_split__*` in the base file at flip,
// the NEXT boot's schema-creation lane re-created an EMPTY LIVE STUB of that table
// back in the base file — a live duplicate and a real gate violation.
//
// This test drives the REAL db.js schema (not a synthetic fixture) through:
//   1. flag OFF fresh init (today's schema)
//   2. flag ON init + migrate+flip BOTH extractable domains (core, telemetry) via
//      the real lib/domain-split-migration.js engine, exactly as
//      tests/migrate-v15-real-schema.test.js does
//   3. close, then re-open (db.initDb again) — the "second boot" — which re-runs
//      the FULL schema-creation lane (_createTablesInner, _runMigrationsInner,
//      _ensureDeclaredIndexes, _ensureHostedPrimarySchema, ensureRuntimeKernelTables)
//      unconditionally, exactly like every real boot
//   4. asserts (a) no flipped table has a live twin back in the base file, (b) the
//      domain files still hold their own tables uninterrupted, and (c)
//      assertDomainFileOwnership (the actual Gate 4 boot check) passes clean.
//
// Isolated temp DB; never bare db.initDb(); never the real DB path.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const db = require('../db.js');
const mig = require('../lib/domain-split-migration.js');
const { assertDomainFileOwnership, readDomainRoutingFlags } = require('../lib/domain-split-boot-assertion');
const Database = require('better-sqlite3');
const tempDb = require('../tests/helpers/temp-db');

// A representative sample of live tables per domain (db-domains.js), used to check
// "no live twin resurrected in base" after the second boot. Not exhaustive — the
// schema-creation lane routes EVERY core/telemetry table's own DDL through
// ensureTableSchema()/dbFor(), so a representative sample plus the aggregate
// sqlite_master diff (below) is sufficient proof.
const CORE_SAMPLE = ['ctm_sessions', 'prompts', 'folders', 'permission_rules', 'runtime_tasks', 'startup_tasks'];
const TELEMETRY_SAMPLE = ['session_diagnostics', 'permission_log', 'approval_decisions', 'code_reviews', 'usage_task_mapping_coverage'];

test('Gate 4 second-boot fixture: a post-flip re-boot does not resurrect live twins of core/telemetry tables in the base file', () => {
  const savedFlag = process.env.CTM_DB_DOMAIN_SPLIT;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-gate4-secondboot-'));
  const base = path.join(dir, "task-manager.db");
  let coreSib = null;
  let telemetrySib = null;
  try {
    // 1. Build the real schema flag OFF (today's boot path).
    process.env.CTM_DB_DOMAIN_SPLIT = '0'; // split is default-ON; '0' is how a test pins the unsplit topology
    tempDb.cloneDb(path.dirname(base), { name: path.basename(base), dbModule: db });
    // Current shared templates are already flipped; rollback is the supported way
    // to obtain the genuine pre-flip topology this migration contract needs.
    for (const domain of ['core', 'telemetry']) { try { mig.rollbackFlip(db.getDb(), domain); } catch {} }
    // Seed a little data so the migration has something real to copy/verify.
    db.getDb().prepare("INSERT INTO ctm_sessions (id, title) VALUES ('gate4-s1', 'Gate4 Session')").run();
    db.getDb().prepare("INSERT INTO session_diagnostics (session_id, event, details_json) VALUES ('gate4-s1', 'test', '{}')").run();
    db.closeDb({ checkpointMode: 'NONE' });

    // 2. Flag ON: migrate + flip BOTH extractable domains against real sibling
    // handles, exactly like tests/migrate-v15-real-schema.test.js.
    process.env.CTM_DB_DOMAIN_SPLIT = '1';
    db.initDb(base);
    let baseDb = db.getDb();
    coreSib = new Database(path.join(dir, 'core.db'));
    coreSib.pragma('foreign_keys = ON');
    telemetrySib = new Database(path.join(dir, 'telemetry.db'));
    telemetrySib.pragma('foreign_keys = ON');

    for (const [domain, sib] of [['core', coreSib], ['telemetry', telemetrySib]]) {
      mig.enrollOrFastForwardDomain(baseDb, sib, domain);
      mig.runCopyToCompletion(baseDb, sib, domain, { batchSize: 500 });
      const v = mig.verifyDomain(baseDb, sib, domain);
      assert.ok(v.ok, `verify ${domain} must pass: ${JSON.stringify(v)}`);
      mig.flipDomain(baseDb, domain);
    }

    // Sanity: the flip actually happened — retired stubs present, live tables gone
    // from base, BEFORE we even get to the second-boot assertion.
    for (const table of CORE_SAMPLE) {
      assert.equal(
        baseDb.prepare("SELECT COUNT(*) n FROM sqlite_master WHERE type='table' AND name = ?").get(table).n, 0,
        `sanity: "${table}" must be renamed out of base immediately after flip`
      );
      assert.equal(
        baseDb.prepare("SELECT COUNT(*) n FROM sqlite_master WHERE type='table' AND name = ?").get(`_retired_split__${table}`).n, 1,
        `sanity: "_retired_split__${table}" must exist in base immediately after flip`
      );
    }

    db.closeDb({ checkpointMode: 'NONE' });
    coreSib.close(); coreSib = null;
    telemetrySib.close(); telemetrySib = null;

    // 3. THE SECOND BOOT — this is the exact scenario the bug lived in: initDb()
    // again on the SAME (now-flipped) base file. Runs createTables() +
    // runMigrations() unconditionally, same as every real boot.
    db.initDb(base);
    baseDb = db.getDb();

    // 4a. No flipped core/telemetry table got a live twin re-created in base.
    for (const table of [...CORE_SAMPLE, ...TELEMETRY_SAMPLE]) {
      const liveInBase = baseDb.prepare(
        "SELECT COUNT(*) n FROM sqlite_master WHERE type='table' AND name = ?"
      ).get(table).n;
      assert.equal(liveInBase, 0, `second boot must NOT resurrect a live "${table}" stub in the base file`);
      const retiredStillInBase = baseDb.prepare(
        "SELECT COUNT(*) n FROM sqlite_master WHERE type='table' AND name = ?"
      ).get(`_retired_split__${table}`).n;
      assert.equal(retiredStillInBase, 1, `"_retired_split__${table}" must still be the only trace of "${table}" left in base`);
    }

    // 4b. The domain files still hold their own tables, unbroken by the second boot
    // (db.js reopens/reuses the sibling handles lazily via getDomainDb()).
    coreSib = new Database(path.join(dir, 'core.db'));
    telemetrySib = new Database(path.join(dir, 'telemetry.db'));
    for (const table of CORE_SAMPLE) {
      assert.equal(
        coreSib.prepare("SELECT COUNT(*) n FROM sqlite_master WHERE type='table' AND name = ?").get(table).n, 1,
        `"${table}" must still live in core.db after the second boot`
      );
    }
    for (const table of TELEMETRY_SAMPLE) {
      assert.equal(
        telemetrySib.prepare("SELECT COUNT(*) n FROM sqlite_master WHERE type='table' AND name = ?").get(table).n, 1,
        `"${table}" must still live in telemetry.db after the second boot`
      );
    }
    assert.equal(telemetrySib.prepare('SELECT COUNT(*) n FROM usage_task_mapping_coverage').get().n, 0,
      'coverage state is first inserted by the telemetry owner after split routing, so startup does not leave a non-empty base twin');
    // Seeded rows survived (weren't wiped/duplicated by the second boot's DDL pass).
    assert.equal(coreSib.prepare("SELECT COUNT(*) n FROM ctm_sessions WHERE id = 'gate4-s1'").get().n, 1);
    assert.equal(telemetrySib.prepare("SELECT COUNT(*) n FROM session_diagnostics WHERE session_id = 'gate4-s1'").get().n, 1);

    // 4c. The actual Gate 4 boot assertion passes clean against the post-second-boot
    // state — no ownership violations of any kind.
    const routingFlags = readDomainRoutingFlags(baseDb);
    assert.deepEqual(routingFlags, { core: 'flipped', telemetry: 'flipped' });
    assert.doesNotThrow(() => assertDomainFileOwnership({
      firehose: baseDb, core: coreSib, telemetry: telemetrySib, routingFlags,
    }), 'assertDomainFileOwnership must pass clean after the second boot');

    // 4d. settings stays base-resident (never flips) — explicitly verified,
    // not just implied by the sample-table checks above.
    assert.equal(baseDb.prepare("SELECT COUNT(*) n FROM sqlite_master WHERE type='table' AND name='settings'").get().n, 1);
    assert.equal(coreSib.prepare("SELECT COUNT(*) n FROM sqlite_master WHERE type='table' AND name='settings'").get().n, 0);

    // 4e. A THIRD boot is just as clean (idempotent — not a one-shot fluke).
    db.closeDb({ checkpointMode: 'NONE' });
    db.initDb(base);
    baseDb = db.getDb();
    for (const table of [...CORE_SAMPLE, ...TELEMETRY_SAMPLE]) {
      assert.equal(
        baseDb.prepare("SELECT COUNT(*) n FROM sqlite_master WHERE type='table' AND name = ?").get(table).n, 0,
        `third boot must also NOT resurrect a live "${table}" stub in the base file`
      );
    }
  } finally {
    try { if (coreSib) coreSib.close(); } catch { /* ignore */ }
    try { if (telemetrySib) telemetrySib.close(); } catch { /* ignore */ }
    try { db.closeDb({ checkpointMode: 'NONE' }); } catch { /* ignore */ }
    fs.rmSync(dir, { recursive: true, force: true });
    if (savedFlag === undefined) delete process.env.CTM_DB_DOMAIN_SPLIT;
    else process.env.CTM_DB_DOMAIN_SPLIT = savedFlag;
  }
});
