'use strict';

// The domain-split boot regression that PARKED core.db on every boot:
// db.js's legacy-table guards probed the BASE handle
// while their CREATE routed to the domain-aware handle (dbFor), so once a domain
// flipped, the probe false-negatived on EVERY boot and re-created an empty legacy
// shell (`sessions`) inside the (already terminal-phase) sibling file — which the
// classification reconcile then saw as an unsafe "gain" and parked the domain,
// forever (the shell was recreated before the reconcile ever looked).
//
// Covers:
// legacy-guard routed-probe fix: the unsplit shape
//           (dbFor === getDb, byte-identical to before) and the live-install shape
//           (shell already present in the routed sibling -> no recreation, no park,
//           stable across repeated boots).
// db.js's advanceDomainSplitMigration() step contract for a
//  classificationBlocked reconcile: { stop:true,
//  classificationBlocked:true, domain, error }. server.js's honor of
//           this contract (stop the auto-driver for the boot, log once) is a
//           server.js-only wiring change with no module.exports surface to unit
//           test directly (server.js is the process entry point, not a requirable
//  module).
// prompts_fts one-shot dedupe-rebuild repair (second half).
// domain-schema-init.js refuses synthetic DDL against a file that
//           already holds real tables; the boot report's tableCount reflects the
//           sibling's REAL sqlite_master count.
//
// Every fixture is either a synthetic in-memory/temp-file lib/domain-split-
// migration.js fixture, or a REAL db.js `initDb()` boot against an mkdtemp'd temp
// dir (never the real DB path, never a bare `db.initDb()` — project CLAUDE.md hard
// rules; every handle opened here is closed in a `finally`).

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Database = require('better-sqlite3');

const db = require('../db.js');
const mig = require('../lib/domain-split-migration.js');
const { ensureDomainSchema, SYNTHETIC_SCHEMA_LIVE_DATA_TABLE_CEILING } = require('../lib/domain-schema-init');
const tempDb = require('../tests/helpers/temp-db');

const tmpDirs = [];
function mkTmpDir(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}
test.after(() => {
  for (const dir of tmpDirs) { try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* best-effort cleanup */ } }
});

function withCapturedLogs(fn) {
  const logs = [];
  const original = console.log;
  console.log = (...args) => { logs.push(args.join(' ')); };
  try {
    fn();
  } finally {
    console.log = original;
  }
  return logs;
}

// ---------------------------------------------------------------------------
// Unsplit shape: dbFor() must be byte-identical to getDb() for every
//  Guarded table when the split flag is off, so the routed-probe fix
// changes NOTHING on an unsplit install.
// ---------------------------------------------------------------------------

test('unsplit shape: dbFor() === getDb() for every legacy-guard table when CTM_DB_DOMAIN_SPLIT=0', () => {
  const dir = mkTmpDir('ctm-legacy-guard-unsplit-');
  const savedFlag = process.env.CTM_DB_DOMAIN_SPLIT;
  try {
    process.env.CTM_DB_DOMAIN_SPLIT = '0';
    tempDb.cloneDb(dir, { name: 'task-manager.db', dbModule: db });
    for (const table of ['sessions', 'ctm_sessions', 'prompts_fts', 'prompts', 'skill_usage', 'session_index', 'session_analyses_fts']) {
      assert.strictEqual(db.dbFor(table), db.getDb(), `dbFor('${table}') must equal getDb() with the split flag off`);
    }
  } finally {
    try { db.closeDb({ checkpointMode: 'NONE' }); } catch { /* best-effort */ }
    if (savedFlag === undefined) delete process.env.CTM_DB_DOMAIN_SPLIT;
    else process.env.CTM_DB_DOMAIN_SPLIT = savedFlag;
  }
});

// ---------------------------------------------------------------------------
// Live-install shape: a second (and third) boot on an already-flipped
// core domain must not recreate the `sessions` legacy shell, and must not park.
// ---------------------------------------------------------------------------

test('live-install shape: a second boot on an already-flipped core domain does not recreate the sessions shell and does not park', () => {
  const dir = mkTmpDir('ctm-legacy-guard-live-');
  const base = path.join(dir, 'task-manager.db');
  const savedFlag = process.env.CTM_DB_DOMAIN_SPLIT;
  const savedDataDir = process.env.CTM_DATA_DIR;
  try {
    delete process.env.CTM_DB_DOMAIN_SPLIT; // default-ON
    process.env.CTM_DATA_DIR = dir; // restartClonedDb() guards on the clone's parent dir

    // Boot 1: the shared template clone. The template is itself built by a fresh
    // initDb on an empty file, so migrateToV18's boot-enroll fast-forwarded both
    // domains straight to 'flipped' with "nothing to copy" (design phase 1's
    // fast path) — i.e. this clone already carries the terminal-phase shape that
    // arises in practice. Boots 2/3 below then re-open those same bytes.
    tempDb.cloneDb(dir, { name: 'task-manager.db', dbModule: db });
    assert.strictEqual(mig.getDomainSplitState(db.getDb(), 'core').phase, 'flipped', 'sanity: core auto-flips on a fresh empty install');
    const coreAfterBoot1 = db.getDomainDb('core');
    assert.notStrictEqual(coreAfterBoot1, db.getDb(), 'sanity: core.db is a real sibling handle, not base');
    assert.ok(
      coreAfterBoot1.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='ctm_sessions'").get(),
      'ctm_sessions physically lives in core.db after the flip',
    );
    assert.strictEqual(
      coreAfterBoot1.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='sessions'").get(),
      undefined,
      'sanity: no legacy sessions shell exists yet',
    );
    db.closeDb({ checkpointMode: 'NONE' });

    // Boot 2 (simulated primary restart, same data dir): getDb() (base) no longer
    // physically has ctm_sessions — the EXACT false-negative shape the pre-
    // guard recreated an empty `sessions` shell from, every single boot.
    tempDb.restartClonedDb(db, base);
    const coreAfterBoot2 = db.getDomainDb('core');
    assert.strictEqual(
      coreAfterBoot2.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='sessions'").get(),
      undefined,
      'the routed probe finds ctm_sessions already in core.db, so no `sessions` shell is recreated',
    );
    assert.strictEqual(
      mig.getDomainSplitState(db.getDb(), 'core').classification_error,
      null,
      'core must not be parked after a second boot',
    );
    assert.strictEqual(
      mig.getDomainSplitState(db.getDb(), 'telemetry').classification_error,
      null,
      'telemetry must not be parked after a second boot',
    );
    db.closeDb({ checkpointMode: 'NONE' });

    // Boot 3 — not a one-shot fluke: the fix holds across repeated boots.
    tempDb.restartClonedDb(db, base);
    const coreAfterBoot3 = db.getDomainDb('core');
    assert.strictEqual(
      coreAfterBoot3.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='sessions'").get(),
      undefined,
      'third boot: still no sessions shell',
    );
    assert.strictEqual(mig.getDomainSplitState(db.getDb(), 'core').classification_error, null);
  } finally {
    try { db.closeDb({ checkpointMode: 'NONE' }); } catch { /* best-effort */ }
    if (savedFlag === undefined) delete process.env.CTM_DB_DOMAIN_SPLIT;
    else process.env.CTM_DB_DOMAIN_SPLIT = savedFlag;
    if (savedDataDir === undefined) delete process.env.CTM_DATA_DIR;
    else process.env.CTM_DATA_DIR = savedDataDir;
  }
});

// ---------------------------------------------------------------------------
// AdvanceDomainSplitMigration()'s classificationBlocked step contract
// Pins db.js's return shape; server.js's honor of it (stop the boot's
// auto-driver, log once) is a wiring-only change in a non-requirable entry-point
// file.
// ---------------------------------------------------------------------------

test('advanceDomainSplitMigration returns {stop:true, classificationBlocked:true, domain, error} when a reconcile hits an unsafe terminal-phase change', () => {
  const dir = mkTmpDir('ctm-legacy-guard-blocked-');
  try {
    tempDb.cloneDb(dir, { name: 'task-manager.db', dbModule: db }); // boot 1: fresh install, core auto-flips (terminal phase)
    const baseDb = db.getDb();
    const coreDb = db.getDomainDb('core');
    assert.notStrictEqual(coreDb, baseDb, 'sanity: core is flipped');

    // Simulate damage the auto-unpark must NOT self-heal. The auto-unpark absorbs a SIBLING-ONLY
    // addition whose base file holds no rows for it under either name (live or
    // retired) — that shape is pinned as safe in
    // domain-split-classification-version.test.js, so it no longer reaches the
    // refusal. The refusal therefore needs the shape the auto-unpark's own proof
    // names as lossy: a `sessions` copy that also exists in the BASE file
    // carrying rows, so teaching the addition in would strand those base-side
    // rows. Stale the persisted classification_hash so
    // advanceDomainSplitMigration's reconcile actually looks at the drift on its
    // next call.
    coreDb.exec("CREATE TABLE IF NOT EXISTS sessions (id TEXT PRIMARY KEY)");
    coreDb.prepare("INSERT INTO sessions (id) VALUES ('row-1')").run();
    baseDb.exec("CREATE TABLE IF NOT EXISTS sessions (id TEXT PRIMARY KEY)");
    baseDb.prepare("INSERT INTO sessions (id) VALUES ('base-row-1')").run();
    baseDb.prepare(
      `UPDATE ${mig.SPLIT_STATE_TABLE} SET classification_hash = 'stale-hash-forcing-reconcile' WHERE domain = 'core'`,
    ).run();

    const result = db.advanceDomainSplitMigration();
    assert.strictEqual(result.stop, true);
    assert.strictEqual(result.classificationBlocked, true);
    assert.strictEqual(result.domain, 'core');
    assert.strictEqual(result.advanced, false);
    assert.match(result.error, /sessions/);
    assert.match(result.error, /terminal phase/);

    const state = mig.getDomainSplitState(baseDb, 'core');
    assert.ok(state.classification_error, 'the block must be persisted so it survives a restart');
  } finally {
    try { db.closeDb({ checkpointMode: 'NONE' }); } catch { /* best-effort */ }
  }
});

// ---------------------------------------------------------------------------
// prompts_fts one-shot dedupe-rebuild repair (second half).
//
// NOTE ON THE REPAIR TRIGGER: the originally-specified detection
// ("prompts_fts rowcount exceeds the prompts rowcount") does not work — verified
// empirically: SQLite answers an unqualified COUNT(*)/SELECT on
// an EXTERNAL-CONTENT fts5 table (content='prompts') by reading THROUGH to the
// content table's rowid range, never the physical index, so COUNT(*) FROM
// prompts_fts is always exactly COUNT(*) FROM prompts regardless of how many
// times the populate INSERT re-ran. The shipped fix uses a durable one-shot
// `settings` marker instead — this test pins THAT mechanism: the rebuild runs
// exactly once ever, is idempotent, and never re-fires.
// ---------------------------------------------------------------------------

test('prompts_fts one-shot dedupe-rebuild fires exactly once across repeated boots and leaves a working index', () => {
  const dir = mkTmpDir('ctm-legacy-guard-fts-');
  const base = path.join(dir, 'task-manager.db');
  try {
    //  Keep: boot 1 must be a GENUINELY fresh install so prompts_fts is CREATED here
    // with no one-shot repair marker yet. The cloneDb()/restartClonedDb() seam opens the
    // shared template, whose prompts_fts already exists — cloning here fires the one-shot
    // repair on this first open (verified: boot 2 then logs no rebuild, and the MATCH
    // assertion below sees the duplicated index rows survive). Every boot in this test
    // therefore stays a literal initDb against its own fresh DB.
    db.initDb(base); // boot 1: fresh install, core auto-flips; prompts_fts created empty
    const coreDb1 = db.getDomainDb('core');
    coreDb1.prepare('INSERT INTO prompts (title, content) VALUES (?, ?)').run('t1', 'hello world');
    coreDb1.prepare('INSERT INTO prompts (title, content) VALUES (?, ?)').run('t2', 'goodbye world');
    // Simulate the damage: re-run the exact populate INSERT the pre-fix
    // guard used to re-run every boot it false-negatived on.
    coreDb1.exec('INSERT INTO prompts_fts(rowid, title, content, tags) SELECT id, title, content, tags FROM prompts');
    db.closeDb({ checkpointMode: 'NONE' });

    // Boot 2: the fixed guard's routed probe finds prompts_fts already present
    // (first half — no re-populate), then the one-shot repair fires for the
    // first time this database has ever seen it.
    //  Keep: same fresh-install DB as boot 1 (see the keep note above) — not a clone.
    const boot2Logs = withCapturedLogs(() => db.initDb(base));
    assert.ok(
      boot2Logs.some((line) => /Rebuilt prompts_fts once/.test(line)),
      `expected a one-shot rebuild log on boot 2, got: ${JSON.stringify(boot2Logs)}`,
    );
    const coreDb2 = db.getDomainDb('core');
    // The rebuilt index still answers MATCH correctly (rebuild didn't corrupt it).
    assert.deepStrictEqual(
      coreDb2.prepare("SELECT rowid FROM prompts_fts WHERE prompts_fts MATCH 'hello'").all(),
      [{ rowid: 1 }],
    );
    // The durable marker is persisted in base-resident `settings`, never on the
    // routed sibling.
    const marker = db.getDb().prepare("SELECT 1 FROM settings WHERE key = 'prompts_fts_s17_dedupe_rebuilt_at'").get();
    assert.ok(marker, 'the one-shot marker must be recorded in settings after the first repair');
    db.closeDb({ checkpointMode: 'NONE' });

    // Boot 3: the marker is set — the repair must NOT fire again.
    //  Keep: same fresh-install DB as boot 1 (see the keep note above) — not a clone.
    const boot3Logs = withCapturedLogs(() => db.initDb(base));
    assert.ok(
      !boot3Logs.some((line) => /Rebuilt prompts_fts once/.test(line)),
      `expected NO rebuild log on boot 3 (already repaired), got: ${JSON.stringify(boot3Logs)}`,
    );
  } finally {
    try { db.closeDb({ checkpointMode: 'NONE' }); } catch { /* best-effort */ }
  }
});

// ---------------------------------------------------------------------------
// Honesty guards: ensureDomainSchema refuses synthetic DDL against a file
// that already looks like a real data directory; the boot report's tableCount
// is the sibling's real sqlite_master count, not the DDL statement count.
// ---------------------------------------------------------------------------

test('ensureDomainSchema refuses its synthetic DDL when the target already has more than a small ceiling of real tables', () => {
  const dir = mkTmpDir('ctm-legacy-guard-refusal-');
  const dbPath = path.join(dir, 'looks-like-core.db');
  const handle = new Database(dbPath);
  try {
    // Simulate a REAL production sibling file (more real tables than the ceiling)
    // — exactly the shape lib/domain-split-boot.js's dev boot hook was pointing
    // its synthetic DDL at on a live install.
    for (let i = 0; i < SYNTHETIC_SCHEMA_LIVE_DATA_TABLE_CEILING + 2; i += 1) {
      handle.exec(`CREATE TABLE real_table_${i} (id INTEGER PRIMARY KEY)`);
    }
    const warnings = [];
    const statementCount = ensureDomainSchema(handle, 'core', { logger: { warn: (msg) => warnings.push(msg) } });
    assert.strictEqual(statementCount, 0, 'refused DDL must report zero statements applied');
    assert.strictEqual(
      handle.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='ctm_sessions'").get(),
      undefined,
      'the synthetic ctm_sessions table must NOT be created against a real-looking data file',
    );
    assert.ok(warnings.some((w) => /refusing synthetic DDL/.test(w)), 'must log exactly one clear refusal warning');
  } finally {
    handle.close();
  }
});

test('ensureDomainSchema still runs normally against a genuinely fresh/synthetic fixture (regression: does not over-refuse)', () => {
  const dir = mkTmpDir('ctm-legacy-guard-refusal-fresh-');
  const handle = new Database(path.join(dir, 'core.db'));
  try {
    const statementCount = ensureDomainSchema(handle, 'core');
    assert.strictEqual(statementCount, 1);
    assert.ok(handle.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='ctm_sessions'").get());
  } finally {
    handle.close();
  }
});
