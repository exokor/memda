'use strict';

// The off-boot AUTO-DRIVER (db.advanceDomainSplitMigration): called repeatedly like the
// coop-scheduler's 'domain-split-advance' job, it must drive every extractable domain through
// enrolled -> copying -> copied -> verified -> flipped with NO manual CLI, preserve the copied
// rows in the sibling files, and then report done:true so the scheduler stops. This is what makes
// the split complete automatically for `npx create-memda` installs.

const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { resolveDomainDbPath } = require('../lib/domain-db-paths');
const mig = require('../lib/domain-split-migration');

function freshRequireDb(dataDir) {
  process.env.CTM_DATA_DIR = dataDir;
  delete require.cache[require.resolve('../db')];
  return require('../db');
}

test('advanceDomainSplitMigration auto-drives both domains to flipped with data intact, then reports done', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-auto-driver-'));
  const dbPath = path.join(dir, 'task-manager.db');
  const prevSplit = process.env.CTM_DB_DOMAIN_SPLIT;
  const prevDataDir = process.env.CTM_DATA_DIR;
  let db = null;
  try {
    // 1. Flag OFF: full real schema, no enroll. Seed a few CORE + TELEMETRY rows so the copy
    //    path (not the empty fast-forward path) is what runs.
    process.env.CTM_DB_DOMAIN_SPLIT = '0'; // split is default-ON; '0' is how a test pins the unsplit topology
    db = freshRequireDb(dir);
    db.initDb(dbPath);
    db.runDbOwnerMutationAction('ensureUsageSchema', []);
    const base = db.getDb();
    for (let i = 0; i < 6; i++) {
      base.prepare('INSERT OR IGNORE INTO ctm_sessions (id, title) VALUES (?, ?)').run(`s${i}`, `t${i}`);
      base.prepare("INSERT OR IGNORE INTO agent_sessions (agent_session_id, ctm_session_id) VALUES (?, ?)").run(`a${i}`, `s${i}`);
    }
    base.prepare(`INSERT INTO usage_source_record_purge_fences
      (owner,session_id,source,source_record_id,content_generation,fenced_at) VALUES (?,?,?,?,?,?)`)
      .run('ctm', 's0', 'claude_transcript', 'fenced-record', 9, '2026-10-09T12:34:56.789Z');
    try {
      base.prepare('INSERT OR IGNORE INTO session_analyses (ctm_session_id, summary) VALUES (?, ?)').run('s0', 'sum');
    } catch { /* schema variant — core rows alone still exercise the copy path */ }
    db.closeDb({ checkpointMode: 'TRUNCATE' });

    // 2. Flag ON: re-init runs migrateToV18 -> enroll (data present, so 'enrolled', not flipped).
    process.env.CTM_DB_DOMAIN_SPLIT = '1';
    db = freshRequireDb(dir);
    db.initDb(dbPath);
    const baseDb = db.getDb();
    const initial = mig.EXTRACTABLE_DOMAINS.map((d) => mig.getDomainSplitState(baseDb, d)?.phase);
    assert.ok(initial.every((p) => p === 'enrolled'), `expected both enrolled, got ${JSON.stringify(initial)}`);

    // 3. Drive it exactly like the scheduler: repeated bounded calls until done.
    let ticks = 0; let result = { done: false };
    while (!result.done && ticks < 2000) {
      result = db.advanceDomainSplitMigration({ batchSize: 100 });
      assert.ok(!result.error, `driver step errored: ${JSON.stringify(result)}`);
      ticks += 1;
    }
    assert.equal(result.done, true, `driver did not converge in ${ticks} ticks`);

    // 4. Both flipped, flip flags set, rows preserved in the sibling, retired husks in base.
    for (const d of mig.EXTRACTABLE_DOMAINS) {
      assert.equal(mig.getDomainSplitState(baseDb, d)?.phase, 'flipped', `${d} must be flipped`);
    }
    const retired = baseDb.prepare("SELECT count(*) AS n FROM sqlite_master WHERE name LIKE '_retired_split%'").get().n;
    assert.ok(retired > 0, 'base must hold _retired_split__* husks after flip');

    const Database = require('better-sqlite3');
    const coreDb = new Database(resolveDomainDbPath('core', dbPath, { splitEnabled: true, flipped: true }), { readonly: true });
    const telemetryDb = new Database(resolveDomainDbPath('telemetry', dbPath, { splitEnabled: true, flipped: true }), { readonly: true });
    try {
      assert.equal(coreDb.prepare('SELECT count(*) AS n FROM ctm_sessions').get().n, 6, 'core.db must hold the 6 copied ctm_sessions');
      assert.equal(coreDb.prepare('SELECT count(*) AS n FROM agent_sessions').get().n, 6, 'core.db must hold the 6 copied agent_sessions');
      assert.deepEqual(telemetryDb.prepare(`SELECT owner,session_id,source,source_record_id,content_generation,fenced_at
        FROM usage_source_record_purge_fences`).get(), {
        owner: 'ctm', session_id: 's0', source: 'claude_transcript', source_record_id: 'fenced-record',
        content_generation: 9, fenced_at: '2026-10-09T12:34:56.789Z',
      }, 'telemetry.db must retain the seeded source-record purge fence');
    } finally { coreDb.close(); telemetryDb.close(); }

    // 5. Idempotent: a further call is a no-op that still reports done.
    assert.equal(db.advanceDomainSplitMigration({ batchSize: 100 }).done, true);
  } finally {
    try { if (db) db.closeDb({ checkpointMode: 'NONE' }); } catch {}
    delete require.cache[require.resolve('../db')];
    if (prevSplit === undefined) delete process.env.CTM_DB_DOMAIN_SPLIT; else process.env.CTM_DB_DOMAIN_SPLIT = prevSplit;
    if (prevDataDir === undefined) delete process.env.CTM_DATA_DIR; else process.env.CTM_DATA_DIR = prevDataDir;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
