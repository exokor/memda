'use strict';

// Phase 5 "reclaim" auto-driver coverage — the grace-guarded, transactional DROP of the
// `_retired_split__*` safety-net tables a flip leaves behind (lib/domain-split-migration.js's
// reclaimDomain, already covered standalone by tests/migrate-v15-split.test.js's D6). This file
// covers the NEW wiring: db.js's advanceDomainSplitMigration auto-attempting reclaim once a
// domain has been flipped for >= the grace window, the CTM_DB_DOMAIN_SPLIT_RECLAIM kill switch
// (default ON — features are default-on; the env var is an opt-OUT), the per-domain error
// backoff, and the pure reclaimTimerDelayMs helper server.js uses to arm its single wake-up
// timer for the grace-pending case.
//
// Fixture pattern follows tests/domain-split-auto-driver.test.js exactly: a real db.initDb()
// against an mkdtemp'd temp dir (never the real DB path — project CLAUDE.md hard rule), flag OFF
// then ON so migrateToV18 enrolls against the real schema, then the driver is called repeatedly
// like the coop-scheduler would. Grace elapsing is simulated by directly backdating the
// persisted `flipped_at` column (SQL, same technique tests/migrate-v15-split.test.js's D3 uses
// for its cursor) rather than sleeping real wall-clock time.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const mig = require('../lib/domain-split-migration');
const { reclaimTimerDelayMs } = mig;

function freshRequireDb(dataDir) {
  process.env.CTM_DATA_DIR = dataDir;
  delete require.cache[require.resolve('../db')];
  return require('../db');
}

// Env keys this whole file touches; snapshot/restore around every test (never set at module
// top level — CLAUDE.md hard rule).
const ENV_KEYS = [
  'CTM_DB_DOMAIN_SPLIT', 'CTM_DATA_DIR',
  'CTM_DB_DOMAIN_SPLIT_RECLAIM', 'CTM_DB_DOMAIN_SPLIT_RECLAIM_GRACE_MS',
];

function withEnv(fn) {
  const saved = {};
  for (const k of ENV_KEYS) saved[k] = process.env[k];
  try {
    return fn();
  } finally {
    for (const k of ENV_KEYS) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  }
}

// Drives a freshly-enrolled db to the point both extractable domains are flipped. Reclaim is
// harmless here regardless of the caller's env: the default 72h grace window means the very
// first flipped/flipped tick reports done:true with reclaimPendingUntil rather than actually
// reclaiming, so this converges at exactly "both flipped, nothing reclaimed yet" for a fresh
// (real-time) flip — matching every caller's expectation below.
function driveToBothFlipped(db) {
  let ticks = 0;
  let result = { done: false };
  while (!result.done && ticks < 3000) {
    result = db.advanceDomainSplitMigration({ batchSize: 200 });
    assert.ok(!result.error, `driver step errored while driving to flipped: ${JSON.stringify(result)}`);
    ticks += 1;
  }
  assert.equal(result.done, true, `driver did not converge to flipped in ${ticks} ticks`);
  for (const d of mig.EXTRACTABLE_DOMAINS) {
    assert.equal(mig.getDomainSplitState(db.getDb(), d)?.phase, 'flipped', `${d} must be flipped before reclaim scenarios run`);
  }
  return result;
}

function retiredTableCount(baseDb) {
  return baseDb.prepare("SELECT count(*) AS n FROM sqlite_master WHERE name LIKE '_retired_split%'").get().n;
}

function backdateFlippedAt(baseDb, domain, flippedAt) {
  mig.ensureSplitStateSchema(baseDb);
  baseDb.prepare(`UPDATE ${mig.SPLIT_STATE_TABLE} SET flipped_at = ? WHERE domain = ?`).run(flippedAt, domain);
}

function setup(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const dbPath = path.join(dir, 'task-manager.db');
  process.env.CTM_DB_DOMAIN_SPLIT = '0'; // split is default-ON; '0' is how a test pins the unsplit topology
  let db = freshRequireDb(dir);
  db.initDb(dbPath);
  const base = db.getDb();
  for (let i = 0; i < 6; i++) {
    base.prepare('INSERT OR IGNORE INTO ctm_sessions (id, title) VALUES (?, ?)').run(`s${i}`, `t${i}`);
  }
  db.closeDb({ checkpointMode: 'TRUNCATE' });

  process.env.CTM_DB_DOMAIN_SPLIT = '1';
  db = freshRequireDb(dir);
  db.initDb(dbPath);
  return { dir, dbPath, db };
}

test('advanceDomainSplitMigration: (a) grace-elapsed flipped domains are reclaimed one per tick, retired tables dropped, driver converges to done with no reclaimPendingUntil', () => {
  withEnv(() => {
    const { dir, db } = setup('ctm-reclaim-a-');
    try {
      // Seed one bounded core-domain coverage row BEFORE the flip so the source→copy→finalize path
      // (lib/domain-split-migration.js) has a real row to carry: this is the rowid-table contract the
      // copy/finalize code depends on, and it fails outright if the table is declared WITHOUT ROWID.
      db.getDb().prepare(
        `INSERT INTO ctm_prompt_origin_coverage
           (ctm_session_id, provider_session_id, process_generation, coverage_epoch, source_cursor, state)
         VALUES (?, ?, ?, ?, ?, ?)`
      ).run('ctm-reclaim-1', 'prov-reclaim-1', 1, 'epoch-reclaim-1', 'cursor-reclaim-1', 'unknown');

      driveToBothFlipped(db);
      const baseDb = db.getDb();
      assert.ok(retiredTableCount(baseDb) > 0, 'retired husks exist right after flip');

      // The seeded row must survive the core flip copy+finalize byte-for-byte on the core domain db.
      assert.deepEqual(
        db.getDomainDb('core').prepare(
          `SELECT ctm_session_id, provider_session_id, process_generation, coverage_epoch, source_cursor, state
             FROM ctm_prompt_origin_coverage
            WHERE ctm_session_id = ? AND provider_session_id = ? AND process_generation = ?`
        ).get('ctm-reclaim-1', 'prov-reclaim-1', 1),
        {
          ctm_session_id: 'ctm-reclaim-1',
          provider_session_id: 'prov-reclaim-1',
          process_generation: 1,
          coverage_epoch: 'epoch-reclaim-1',
          source_cursor: 'cursor-reclaim-1',
          state: 'unknown',
        },
        'the rowid-table coverage row survives the core-domain flip copy+finalize unchanged'
      );

      // Backdate both domains' flipped_at well past the default 72h grace so the very next
      // tick(s) are eligible to reclaim.
      const longAgo = Date.now() - 259_200_000 - 60_000;
      for (const d of mig.EXTRACTABLE_DOMAINS) backdateFlippedAt(baseDb, d, longAgo);

      const reclaimedDomains = new Set();
      let ticks = 0;
      let result = { done: false };
      while (!(result.done && !result.reclaimPendingUntil) && ticks < 20) {
        result = db.advanceDomainSplitMigration({ batchSize: 200 });
        assert.ok(!result.error, `reclaim tick errored: ${JSON.stringify(result)}`);
        if (result.step === 'reclaim' && result.advanced) {
          assert.equal(result.phase, 'reclaimed');
          assert.ok(result.reclaimedTables > 0, 'reclaimedTables must report a positive count');
          reclaimedDomains.add(result.domain);
        }
        ticks += 1;
      }
      assert.equal(result.done, true, `did not converge after reclaim in ${ticks} ticks: ${JSON.stringify(result)}`);
      assert.equal(result.reclaimPendingUntil, undefined, 'fully reclaimed — no pending reclaim left to report');
      assert.deepEqual([...reclaimedDomains].sort(), [...mig.EXTRACTABLE_DOMAINS].sort(), 'both domains individually reclaimed (one per tick)');

      for (const d of mig.EXTRACTABLE_DOMAINS) {
        assert.equal(mig.getDomainSplitState(baseDb, d)?.phase, 'reclaimed', `${d} state must read reclaimed`);
      }
      assert.equal(retiredTableCount(baseDb), 0, 'all _retired_split__* husks dropped from base');

      // Idempotent — a further call is a no-op that still reports done, no error.
      const again = db.advanceDomainSplitMigration({ batchSize: 200 });
      assert.equal(again.done, true);
      assert.ok(!again.error);
    } finally {
      try { db.closeDb({ checkpointMode: 'NONE' }); } catch {}
      delete require.cache[require.resolve('../db')];
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

test('advanceDomainSplitMigration: (b) grace NOT yet elapsed reports done:true with reclaimPendingUntil == min(flipped_at)+grace, retired tables untouched', () => {
  withEnv(() => {
    const { dir, db } = setup('ctm-reclaim-b-');
    try {
      const first = driveToBothFlipped(db);
      const baseDb = db.getDb();
      assert.ok(retiredTableCount(baseDb) > 0);

      // driveToBothFlipped's terminal result already reflects the grace-pending state (default
      // 72h grace, real flipped_at just now) — assert its shape directly.
      assert.equal(typeof first.reclaimPendingUntil, 'number', 'expected reclaimPendingUntil on the terminal result');
      assert.equal(first.advanced, false);

      const states = mig.EXTRACTABLE_DOMAINS.map((d) => mig.getDomainSplitState(baseDb, d));
      const expectedMin = Math.min(...states.map((s) => s.flipped_at + 259_200_000));
      // Small tolerance for the ms elapsed between flip and the assertion above.
      assert.ok(Math.abs(first.reclaimPendingUntil - expectedMin) < 2000,
        `reclaimPendingUntil ${first.reclaimPendingUntil} should equal min flipped_at+grace ${expectedMin}`);

      // A further tick before grace elapses stays exactly here — no reclaim attempted.
      const beforeCount = retiredTableCount(baseDb);
      const again = db.advanceDomainSplitMigration({ batchSize: 200 });
      assert.equal(again.done, true);
      assert.equal(typeof again.reclaimPendingUntil, 'number');
      assert.equal(retiredTableCount(baseDb), beforeCount, 'retired table count unchanged — nothing reclaimed');
      assert.ok(beforeCount > 0, 'sanity: retired tables actually exist');
      for (const d of mig.EXTRACTABLE_DOMAINS) {
        assert.equal(mig.getDomainSplitState(baseDb, d)?.phase, 'flipped', `${d} must remain flipped (not reclaimed) before grace elapses`);
      }
    } finally {
      try { db.closeDb({ checkpointMode: 'NONE' }); } catch {}
      delete require.cache[require.resolve('../db')];
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

test('advanceDomainSplitMigration: (c) CTM_DB_DOMAIN_SPLIT_RECLAIM=0 kill switch — no reclaim attempted even past grace, done:true with no reclaimPendingUntil (terminal, as before reclaim existed)', () => {
  withEnv(() => {
    const { dir, db } = setup('ctm-reclaim-c-');
    try {
      driveToBothFlipped(db);
      const baseDb = db.getDb();
      const longAgo = Date.now() - 259_200_000 - 60_000;
      for (const d of mig.EXTRACTABLE_DOMAINS) backdateFlippedAt(baseDb, d, longAgo);

      process.env.CTM_DB_DOMAIN_SPLIT_RECLAIM = '0';
      const result = db.advanceDomainSplitMigration({ batchSize: 200 });
      assert.equal(result.done, true);
      assert.equal(result.reclaimPendingUntil, undefined, 'kill switch off — no pending-reclaim bookkeeping at all');
      assert.ok(!result.error);
      assert.ok(retiredTableCount(baseDb) > 0, 'kill switch off — retired tables untouched even though grace elapsed');
      for (const d of mig.EXTRACTABLE_DOMAINS) {
        assert.equal(mig.getDomainSplitState(baseDb, d)?.phase, 'flipped', `${d} stays flipped forever with the kill switch off`);
      }
    } finally {
      try { db.closeDb({ checkpointMode: 'NONE' }); } catch {}
      delete require.cache[require.resolve('../db')];
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

test('advanceDomainSplitMigration: (d) a throwing reclaimDomain is caught, reported with step="reclaim", and backed off — the SAME domain is skipped on the immediately-next tick while other domains still progress', () => {
  withEnv(() => {
    const { dir, db } = setup('ctm-reclaim-d-');
    let originalReclaimDomain = null;
    try {
      driveToBothFlipped(db);
      const baseDb = db.getDb();
      const longAgo = Date.now() - 259_200_000 - 60_000;
      for (const d of mig.EXTRACTABLE_DOMAINS) backdateFlippedAt(baseDb, d, longAgo);

      // db.js does `const mig = require('./lib/domain-split-migration')` fresh inside the
      // function on every call, but Node's require cache means it's the SAME module object this
      // test file already holds — monkey-patching the export here is visible to db.js too.
      originalReclaimDomain = mig.reclaimDomain;
      mig.reclaimDomain = (bDb, domain, opts) => {
        if (domain === 'core') throw new Error('injected-reclaim-failure');
        return originalReclaimDomain(bDb, domain, opts);
      };

      // Tick 1: EXTRACTABLE_DOMAINS is ['core','telemetry'] — core is visited first, throws.
      const r1 = db.advanceDomainSplitMigration({ batchSize: 200 });
      assert.equal(r1.step, 'reclaim');
      assert.equal(r1.domain, 'core');
      assert.equal(r1.advanced, false);
      assert.equal(r1.done, false);
      assert.match(r1.error, /injected-reclaim-failure/);
      assert.equal(mig.getDomainSplitState(baseDb, 'core')?.phase, 'flipped', 'core stays flipped — reclaim failure never leaves a partial state');

      // Tick 2: core is now in its post-error backoff window and must be SKIPPED (not
      // re-attempted), so the driver moves on and reclaims telemetry instead.
      const r2 = db.advanceDomainSplitMigration({ batchSize: 200 });
      assert.equal(r2.step, 'reclaim');
      assert.equal(r2.domain, 'telemetry');
      assert.equal(r2.advanced, true);
      assert.equal(r2.phase, 'reclaimed');
      assert.equal(mig.getDomainSplitState(baseDb, 'telemetry')?.phase, 'reclaimed');

      // Tick 3: telemetry is done; core is still backed off (10 minutes has not elapsed) — the
      // driver reports done:true with a pending-reclaim timestamp reflecting the backoff, NOT
      // another error, and does not touch core's retired tables.
      const r3 = db.advanceDomainSplitMigration({ batchSize: 200 });
      assert.equal(r3.done, true);
      assert.equal(typeof r3.reclaimPendingUntil, 'number');
      assert.ok(r3.reclaimPendingUntil > Date.now(), 'backoff window must still be in the future');
      assert.equal(mig.getDomainSplitState(baseDb, 'core')?.phase, 'flipped', 'core untouched while backed off');
      assert.ok(baseDb.prepare("SELECT count(*) AS n FROM sqlite_master WHERE name LIKE ?").get(`${mig.RETIRED_PREFIX}%`).n > 0,
        "core's retired tables are still present — never reclaimed while backed off");
    } finally {
      if (originalReclaimDomain) mig.reclaimDomain = originalReclaimDomain;
      try { db.closeDb({ checkpointMode: 'NONE' }); } catch {}
      delete require.cache[require.resolve('../db')];
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

// --- reclaimTimerDelayMs: pure helper server.js uses to arm its single reclaim wake-up timer ---

test('reclaimTimerDelayMs: floors at 60s for a pendingUntil already due, in the past, or due soon enough that the +60s buffer would undershoot the floor', () => {
  const now = 1_000_000;
  assert.equal(reclaimTimerDelayMs(now - 5000, now), 60_000, 'past due -> floor');
  assert.equal(reclaimTimerDelayMs(now, now), 60_000, 'due exactly now -> floor');
  assert.equal(reclaimTimerDelayMs(now + 1000, now), 61_000, 'due in 1s -> raw (1s + 60s buffer) already clears the floor');
});

test('reclaimTimerDelayMs: adds a 60s buffer past a future pendingUntil', () => {
  const now = 1_000_000;
  const pendingUntil = now + 3_600_000; // 1h out
  assert.equal(reclaimTimerDelayMs(pendingUntil, now), 3_600_000 + 60_000);
});

test('reclaimTimerDelayMs: clamps to the 2^31-1 max setTimeout delay for a far-future pendingUntil', () => {
  const now = 1_000_000;
  const farFuture = now + 100 * 24 * 3_600_000; // 100 days out
  assert.equal(reclaimTimerDelayMs(farFuture, now), 2147483647);
});
