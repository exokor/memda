'use strict';
// Post-flip domain routing must be DB-STATE-driven, never env-driven. A routing gate carried in
// the environment is a hazard: any environment that loses CTM_DB_DOMAIN_SPLIT (plist drift,
// launchd repair, every `dev.sh --refresh`) opens the flipped base file with
// routing OFF — core reads then target the base file whose tables were renamed to
// _retired_split__* at flip, and the boot dies on the missing table before
// listener activation. The fix: db.js initDb()/connectDb() read the recorded flip state and
// PROMOTE process.env.CTM_DB_DOMAIN_SPLIT before any schema/DDL work — including over an
// explicit '0', because honoring '0' against a flipped DB is a crash, not a preference (the
// supported path back is --rollback-flip). The env var remains only the pre-flip rollout
// gate for never-enrolled installs, which the no-promotion test below pins.
//
// Isolated temp DBs; never bare db.initDb(); never the real DB path.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const db = require('../db.js');
const mig = require('../lib/domain-split-migration.js');
const Database = require('better-sqlite3');

function withSavedSplitEnv(fn) {
  const saved = process.env.CTM_DB_DOMAIN_SPLIT;
  try {
    return fn();
  } finally {
    if (saved === undefined) delete process.env.CTM_DB_DOMAIN_SPLIT;
    else process.env.CTM_DB_DOMAIN_SPLIT = saved;
  }
}

test('listFlippedDomains: pure read — [] without a state table, flipped/reclaimed phases only, readonly-safe', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-split-promote-unit-'));
  const dbPath = path.join(dir, 'x.db');
  const raw = new Database(dbPath);
  let ro = null;
  try {
    // No state table at all (a DB that never enrolled) — and crucially no DDL side
    // effect from asking: the probe must stay usable on readonly handles.
    assert.deepEqual(mig.listFlippedDomains(raw), []);
    assert.equal(
      raw.prepare("SELECT COUNT(*) n FROM sqlite_master WHERE name='ctm_domain_split_state'").get().n, 0,
      'listFlippedDomains must not create the state table as a side effect',
    );
    mig.ensureSplitStateSchema(raw);
    const ins = raw.prepare(
      'INSERT INTO ctm_domain_split_state (domain, phase, table_list, cursor, updated_at) VALUES (?, ?, ?, ?, ?)',
    );
    ins.run('core', 'copying', '[]', '{}', 1);
    assert.deepEqual(mig.listFlippedDomains(raw), [], 'pre-flip phases must not promote');
    raw.prepare("UPDATE ctm_domain_split_state SET phase='flipped' WHERE domain='core'").run();
    ins.run('telemetry', 'reclaimed', '[]', '{}', 1);
    assert.deepEqual(mig.listFlippedDomains(raw), ['core', 'telemetry']);
    ro = new Database(dbPath, { readonly: true });
    assert.deepEqual(mig.listFlippedDomains(ro), ['core', 'telemetry'], 'must work on a readonly handle');
  } finally {
    try { ro?.close(); } catch {}
    raw.close();
  }
});

test('the kill switch stays honored on an unenrolled DB — no siblings, and no promotion to undo it', () => {
  withSavedSplitEnv(() => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-split-promote-fresh-'));
    const base = path.join(dir, 'task-manager.db');
    try {
      process.env.CTM_DB_DOMAIN_SPLIT = '0';
      db.initDb(base);
      assert.equal(process.env.CTM_DB_DOMAIN_SPLIT, '0',
        'nothing is flipped, so there is nothing for the promotion to override');
      assert.ok(!fs.existsSync(path.join(dir, 'core.db')), 'no sibling files while the kill switch is set');
    } finally {
      try { db.closeDb({ checkpointMode: 'NONE' }); } catch {}
    }
  });
});

test('a flipped DB routes correctly with the env unset; an explicit =0 is overridden from DB state', () => {
  withSavedSplitEnv(() => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-split-promote-boot-'));
    const base = path.join(dir, 'task-manager.db');
    let coreSib = null;
    let telemetrySib = null;
    try {
      // 1. Real schema, split explicitly OFF, with a seeded core + telemetry row to prove
      // routing later. (The kill switch keeps this boot unenrolled so step 2 drives the
      // migration by hand.)
      process.env.CTM_DB_DOMAIN_SPLIT = '0';
      db.initDb(base);
      db.getDb().prepare("INSERT INTO ctm_sessions (id, title) VALUES ('promo-s1', 'Promotion Session')").run();
      db.getDb().prepare("INSERT INTO session_diagnostics (session_id, event, details_json) VALUES ('promo-s1', 'test', '{}')").run();
      db.closeDb({ checkpointMode: 'NONE' });

      // 2. Real migrate + flip of both extractable domains (same flow as
      // tests/schema-lane-second-boot-gate4.test.js).
      process.env.CTM_DB_DOMAIN_SPLIT = '1';
      db.initDb(base);
      const baseDb = db.getDb();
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
      db.closeDb({ checkpointMode: 'NONE' });
      coreSib.close(); coreSib = null;
      telemetrySib.close(); telemetrySib = null;

      // 3. The env-less boot: the var is GONE (plist drift / dev.sh --refresh). The promotion must
      // still route core flip-aware, and must not re-create live twin stubs in base (the Gate-4 hazard).
      delete process.env.CTM_DB_DOMAIN_SPLIT;
      db.initDb(base);
      assert.equal(process.env.CTM_DB_DOMAIN_SPLIT, undefined,
        'default-ON: an unset var already routes flip-aware, so the promotion need not touch it');
      assert.equal(
        db.getDomainDb('core').prepare("SELECT COUNT(*) n FROM ctm_sessions WHERE id = 'promo-s1'").get().n, 1,
        'core reads must route to core.db and find the seeded row',
      );
      assert.equal(
        db.getDomainDb('telemetry').prepare("SELECT COUNT(*) n FROM session_diagnostics WHERE session_id = 'promo-s1'").get().n, 1,
        'telemetry reads must route to telemetry.db and find the seeded row',
      );
      const twins = db.getDb().prepare(
        "SELECT COUNT(*) n FROM sqlite_master WHERE type='table' AND name IN ('ctm_sessions', 'session_diagnostics')",
      ).get().n;
      assert.equal(twins, 0, 'no live twin may be resurrected in the base file by the env-less boot');
      db.closeDb({ checkpointMode: 'NONE' });

      // 4. An explicit '0' is overridden too — with a flipped DB it can only mean a crash.
      process.env.CTM_DB_DOMAIN_SPLIT = '0';
      db.initDb(base);
      assert.equal(process.env.CTM_DB_DOMAIN_SPLIT, '1',
        "explicit CTM_DB_DOMAIN_SPLIT=0 must not un-route a flipped DB (use --rollback-flip)");
    } finally {
      try { db.closeDb({ checkpointMode: 'NONE' }); } catch {}
      try { coreSib?.close(); } catch {}
      try { telemetrySib?.close(); } catch {}
    }
  });
});
