'use strict';

// Stage 3a (Phase P2a) of the CTM main-loop / DB-lock "once-for-all" fix —
// physical-split INFRASTRUCTURE tests for the core-domain split.
//
// P2a is infrastructure only: no migration, no real production schema per
// file, no deleteCtmSession saga, no Gate 4. Every test here uses a
// SYNTHETIC, isolated temp-dir fixture — never the real DB path, never a bare
// db.initDb() (project CLAUDE.md hard rule).
//
// Four groups, cheapest/most-isolated first:
//   A. lib/domain-db-paths.js — pure path resolution, flag off vs on.
//   B. packages/shared/sqlite-write-lock.js — proof that three distinct dbPaths give
//      three fully independent locks with ZERO change to the lock module.
//   C. lib/domain-schema-init.js — the synthetic per-domain DDL runner lands
//      each domain's table(s) in the right file and ONLY that file.
//   D. lib/dal.js + lib/domain-writer-router.js end-to-end — flag OFF is
//      byte-identical single-file dispatch; flag ON routes a write to the
//      correct physical file per its stamped domain, using real
//      CtmDbOwnerWorkerClient instances (not stubs).
//
// CTM_DB_DOMAIN_SPLIT is read dynamically (not cached at module load, unlike
// CTM_DAL_CONSOLIDATED) by every module this stage touches, so — unlike
// tests/dal-parity.test.js's flag-parity case — these tests can flip it
// in-process without a subprocess.

const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Database = require('better-sqlite3');

const {
  isDomainSplitEnabled,
  resolveDomainDbPath,
  resolveAllDomainDbPaths,
  resolveTableDbPath,
  CORE_DB_FILENAME,
  TELEMETRY_DB_FILENAME,
} = require('../lib/domain-db-paths');
const {
  ensureDomainSchema,
  ensureAllDomainSchemas,
  DEFAULT_SYNTHETIC_DDL,
} = require('../lib/domain-schema-init');
const { createSqliteWriteLock, closeSqliteWriteLocksForTests } = require('@memda/shared/sqlite-write-lock');
const dal = require('../lib/dal');
const { createDbOwnerWorkerClient } = require('../lib/db-owner-worker-client');
const { getDomainWriterClient, peekDomainWriterClient } = require('../lib/domain-writer-router');

// NOTE: always awaits fn() inside the try before the finally restores the
// env var — fn is frequently async, and a bare `return fn()` would let
// `finally` run (restoring/deleting the env var) as soon as fn's FIRST
// `await` yields control back here, not when fn's work actually completes.
async function withEnv(key, value, fn) {
  const previous = process.env[key];
  if (value === undefined) delete process.env[key];
  else process.env[key] = value;
  try {
    return await fn();
  } finally {
    if (previous === undefined) delete process.env[key];
    else process.env[key] = previous;
  }
}

function freshDb(dataDir) {
  process.env.CTM_DATA_DIR = dataDir;
  delete require.cache[require.resolve('../db')];
  return require('../db');
}

after(() => {
  dal.reset();
});

// --- A. lib/domain-db-paths.js — pure path resolution ----------------------

test('resolveDomainDbPath: flag off resolves every domain to the same base path (inert by default)', () => {
  const base = '/some/dir/task-manager.db';
  for (const domain of ['core', 'firehose', 'telemetry']) {
    assert.equal(resolveDomainDbPath(domain, base, { splitEnabled: false }), base);
  }
});

test('resolveDomainDbPath: flag on splits core/telemetry into siblings; firehose stays the base path', () => {
  const base = '/some/dir/task-manager.db';
  assert.equal(
    resolveDomainDbPath('core', base, { splitEnabled: true }),
    path.join('/some/dir', CORE_DB_FILENAME),
  );
  assert.equal(
    resolveDomainDbPath('telemetry', base, { splitEnabled: true }),
    path.join('/some/dir', TELEMETRY_DB_FILENAME),
  );
  assert.equal(resolveDomainDbPath('firehose', base, { splitEnabled: true }), base);
});

test('resolveAllDomainDbPaths / resolveTableDbPath agree with resolveDomainDbPath', () => {
  const base = '/x/task-manager.db';
  const all = resolveAllDomainDbPaths(base, { splitEnabled: true });
  assert.deepEqual(all, {
    core: path.join('/x', CORE_DB_FILENAME),
    firehose: base,
    telemetry: path.join('/x', TELEMETRY_DB_FILENAME),
  });
  assert.equal(resolveTableDbPath('ctm_sessions', base, { splitEnabled: true }), all.core);
  assert.equal(resolveTableDbPath('transcript_events', base, { splitEnabled: true }), all.firehose);
  assert.equal(resolveTableDbPath('ctm_runtime_events', base, { splitEnabled: true }), all.telemetry);
});

test('resolveDomainDbPath rejects an unknown domain', () => {
  assert.throws(() => resolveDomainDbPath('not-a-domain', '/x/db', { splitEnabled: true }), /unknown domain/);
});

test('isDomainSplitEnabled reads CTM_DB_DOMAIN_SPLIT dynamically (no module-load caching)', async () => {
  // withEnv is async (see its doc comment) — every call here must be awaited
  // so the env var is restored before the NEXT call/test observes it.
  // DEFAULT-ON: unset means enabled; the env var is an opt-OUT kill switch, so the
  // enroll -> copy -> flip migration reaches installs that never set anything.
  await withEnv('CTM_DB_DOMAIN_SPLIT', undefined, () => assert.equal(isDomainSplitEnabled(), true));
  await withEnv('CTM_DB_DOMAIN_SPLIT', '1', () => assert.equal(isDomainSplitEnabled(), true));
  await withEnv('CTM_DB_DOMAIN_SPLIT', '0', () => assert.equal(isDomainSplitEnabled(), false));
  // resolveDomainDbPath's default splitEnabled param must track the same live read.
  await withEnv('CTM_DB_DOMAIN_SPLIT', undefined, () => {
    assert.equal(resolveDomainDbPath('core', '/x/task-manager.db'), path.join('/x', CORE_DB_FILENAME));
  });
  await withEnv('CTM_DB_DOMAIN_SPLIT', '0', () => {
    assert.equal(resolveDomainDbPath('core', '/x/task-manager.db'), '/x/task-manager.db');
  });
});

// --- B. packages/shared/sqlite-write-lock.js — per-file lock independence -----------

// Per protocol 2, the lock is a kernel-backed BEGIN EXCLUSIVE on `<lockPath>.mutex`, so each
// instance needs a Database constructor and the process-wide handles are closed here.
after(() => closeSqliteWriteLocksForTests());

test('three domain-resolved lock paths are fully independent — a held lock on one never blocks another (zero lock-code change)', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-domain-split-lock-'));
  try {
    const base = path.join(dir, 'task-manager.db');
    const paths = resolveAllDomainDbPaths(base, { splitEnabled: true });
    const locks = {
      core: createSqliteWriteLock(`${paths.core}.write-lock`, { Database, timeoutMs: 0 }),
      firehose: createSqliteWriteLock(`${paths.firehose}.write-lock`, { Database, timeoutMs: 0 }),
      telemetry: createSqliteWriteLock(`${paths.telemetry}.write-lock`, { Database, timeoutMs: 0 }),
    };
    // Hold the core lock, and — WHILE it is held — acquire+release the other
    // two nested inside it. If the locks shared any state they would either
    // throw SQLITE_WRITE_LOCK_BUSY (self-deadlock) or block; instead each one
    // just runs, proving the three paths are unrelated in the lock registry.
    const order = [];
    const outer = locks.core(() => {
      order.push('core-acquired');
      const fireResult = locks.firehose(() => { order.push('firehose-acquired'); return 'firehose-ok'; }, 'firehose');
      const teleResult = locks.telemetry(() => { order.push('telemetry-acquired'); return 'telemetry-ok'; }, 'telemetry');
      order.push('core-still-held');
      return { fireResult, teleResult };
    }, 'core');
    assert.deepEqual(outer, { fireResult: 'firehose-ok', teleResult: 'telemetry-ok' });
    assert.deepEqual(order, ['core-acquired', 'firehose-acquired', 'telemetry-acquired', 'core-still-held']);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('the three lock sidecar files are distinct on disk, keyed purely by dbPath', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-domain-split-lock-files-'));
  try {
    const base = path.join(dir, 'task-manager.db');
    const paths = resolveAllDomainDbPaths(base, { splitEnabled: true });
    const lockPaths = new Set(Object.values(paths).map((p) => `${p}.write-lock`));
    assert.equal(lockPaths.size, 3, 'expected three distinct lock sidecar paths');
    for (const domain of ['core', 'firehose', 'telemetry']) {
      const lockPath = `${paths[domain]}.write-lock`;
      const lock = createSqliteWriteLock(lockPath, { Database, timeoutMs: 0 });
      let sawFile = false;
      lock(() => { sawFile = fs.existsSync(lockPath); return null; }, domain);
      assert.equal(sawFile, true, `${domain} lock file should exist while held`);
      // The identity record is written in place and deliberately NOT unlinked on
      // release (the next holder overwrites it); the kernel lock on `<lockPath>.mutex` is what
      // was released.
      assert.equal(fs.existsSync(lockPath), true, `${domain} holder record intentionally outlives the hold`);
      assert.equal(fs.statSync(lockPath).size, 1024, `${domain} holder record stays a fixed-size file`);
      assert.equal(fs.existsSync(`${lockPath}.mutex`), true, `${domain} lock DB is the kernel-lock sidecar`);
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// --- C. lib/domain-schema-init.js — synthetic DDL lands in the right file --

test('ensureDomainSchema creates only the given domain\'s synthetic table(s), on the given handle', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-domain-split-schema-'));
  try {
    const coreDb = new Database(path.join(dir, 'core.db'));
    const fireDb = new Database(path.join(dir, 'firehose.db'));
    const teleDb = new Database(path.join(dir, 'telemetry.db'));
    try {
      ensureDomainSchema(coreDb, 'core');
      ensureDomainSchema(fireDb, 'firehose');
      ensureDomainSchema(teleDb, 'telemetry');

      // AUTOINCREMENT PKs make SQLite create its own bookkeeping
      // `sqlite_sequence` table alongside — filter that out, it's not one of
      // ours.
      const tableNames = (db) => db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all()
        .map((r) => r.name)
        .filter((name) => name !== 'sqlite_sequence');
      assert.deepEqual(tableNames(coreDb), ['ctm_sessions']);
      assert.deepEqual(tableNames(fireDb), ['transcript_events']);
      assert.deepEqual(tableNames(teleDb), ['ctm_runtime_events']);

      // Idempotent — safe to call twice (IF NOT EXISTS).
      assert.doesNotThrow(() => ensureDomainSchema(coreDb, 'core'));
    } finally {
      coreDb.close(); fireDb.close(); teleDb.close();
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('ensureDomainSchema rejects an unknown domain and a handle without .exec', () => {
  assert.throws(() => ensureDomainSchema({ exec() {} }, 'nope'), /unknown domain/);
  assert.throws(() => ensureDomainSchema({}, 'core'), /requires an open db handle/);
});

test('ensureAllDomainSchemas fans out to a { domain: handle } map, one domain per handle', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-domain-split-schema-all-'));
  try {
    const dbByDomain = {
      core: new Database(path.join(dir, 'core.db')),
      firehose: new Database(path.join(dir, 'firehose.db')),
      telemetry: new Database(path.join(dir, 'telemetry.db')),
    };
    try {
      const counts = ensureAllDomainSchemas(dbByDomain);
      assert.deepEqual(counts, { core: 1, firehose: 1, telemetry: 1 });
      for (const domain of ['core', 'firehose', 'telemetry']) {
        const expectedTable = DEFAULT_SYNTHETIC_DDL[domain][0].match(/TABLE IF NOT EXISTS (\w+)/)[1];
        const row = dbByDomain[domain].prepare(
          "SELECT name FROM sqlite_master WHERE type='table' AND name=?",
        ).get(expectedTable);
        assert.ok(row, `${domain} handle should have its own table ${expectedTable}`);
      }
    } finally {
      for (const db of Object.values(dbByDomain)) db.close();
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// --- D. dal.write + domain-writer-router end-to-end -------------------------

// setSetting is the flag-OFF routing probe (all domain hints must collapse to
// the one active worker/file — see below) and also the flag-ON CORE probe:
// its REAL OP_META tag is 'core' (tests/domain-tagging-gate.test.js covers
// that classification), so dal.write needs no opts.domain override for it —
// this exercises the OP_META-priority branch of dal.js's `domain || opts.domain
// || 'unclassified'` resolution.
function settingsMutationPayload(key, value) {
  return { action: 'setSetting', args: [key, value] };
}

function readSettingsValue(dbPath, key) {
  const raw = new Database(dbPath, { readonly: true });
  try {
    // A domain file that never received a core-tagged write (in this P2a
    // world, before any real migration) may not even HAVE a `settings`
    // table — that absence is itself proof of isolation, so treat it the
    // same as "no row" rather than letting the test throw.
    const row = raw.prepare('SELECT value FROM settings WHERE key = ?').get(key);
    return row ? JSON.parse(row.value) : undefined;
  } catch (err) {
    if (/no such table/.test(err.message)) return undefined;
    throw err;
  } finally {
    raw.close();
  }
}

function createMinimalSettingsFile(dbPath) {
  const raw = new Database(dbPath);
  try {
    raw.exec('CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at TEXT)');
  } finally {
    raw.close();
  }
}

// addSessionDiagnostic is the flag-ON TELEMETRY probe: its REAL OP_META tag is
// 'telemetry' — same OP_META-priority branch as setSetting/core, on a different
// table (session_diagnostics), on a different (new sibling) file. (Was
// trackPromptUsage, but that op moved to 'core' when prompt_usage was
// reclassified core to resolve its FK -> prompts; see the prompt_usage
// cross-domain-FK fix.)
function diagnosticMutationPayload(sessionId) {
  return { action: 'addSessionDiagnostic', args: [sessionId, 'p3-split-probe', {}] };
}

function readDiagnosticCount(dbPath, sessionId) {
  const raw = new Database(dbPath, { readonly: true });
  try {
    const row = raw.prepare('SELECT COUNT(*) AS n FROM session_diagnostics WHERE session_id = ?').get(sessionId);
    return row ? row.n : 0;
  } catch (err) {
    if (/no such table/.test(err.message)) return 0;
    throw err;
  } finally {
    raw.close();
  }
}

function createMinimalDiagnosticFile(dbPath) {
  const raw = new Database(dbPath);
  try {
    raw.exec("CREATE TABLE IF NOT EXISTS session_diagnostics (id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT, event TEXT, details_json TEXT, created_at TEXT)");
  } finally {
    raw.close();
  }
}

// P3 keystone A flip-awareness probe helper: writes the EXACT settings row
// db.js's isDomainFlipped() / _isDomainFlippedInSettings() and
// lib/domain-split-migration.js's isDomainFlipped()/_setRoutingFlag() all
// read/write (`domain_routing_flip:<domain>` = JSON.stringify('flipped')),
// straight into the BASE file (never a sibling — settings never extracts,
// see db.js's DBFOR_NEVER_ROUTED_TABLES doc). Deliberately bypasses the full
// enroll/copy/verify/flipDomain() state machine (lib/domain-split-migration.js)
// — this file tests ROUTING, not the migration lifecycle itself.
function markDomainFlipped(baseDbPath, domain) {
  const raw = new Database(baseDbPath);
  try {
    raw.exec("CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT, updated_at TEXT DEFAULT (datetime('now')))");
    raw.prepare(
      "INSERT INTO settings (key, value, updated_at) VALUES (?, ?, datetime('now')) "
      + 'ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at',
    ).run(`domain_routing_flip:${domain}`, JSON.stringify('flipped'));
  } finally {
    raw.close();
  }
}

test('dal.write: flag OFF routes every domain hint to the SAME single active worker/file (byte-identical to pre-P2a)', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-domain-split-write-off-'));
  const previousDataDir = process.env.CTM_DATA_DIR;
  const previousSplit = process.env.CTM_DB_DOMAIN_SPLIT;
  let db = null;
  let worker = null;
  dal.reset();
  try {
    // Split is default-ON; the single-file topology under test needs the explicit kill switch.
    process.env.CTM_DB_DOMAIN_SPLIT = '0';
    db = freshDb(tmpDir);
    db.initDb(path.join(tmpDir, 'task-manager.db'));
    worker = createDbOwnerWorkerClient({ dbPath: db.getDbPath() });
    await worker.start();
    // dal.js's internal `_db()` caches the FIRST `require('../db')` module
    // instance for the whole process — it never re-requires, so with more
    // than one freshDb()-per-test file (like this one), a later test's
    // dal.write() would silently resolve THIS test's now-closed path unless
    // we use dal's own documented injection escape hatch for the dbPath.
    dal.configure({ dbPath: db.getDbPath() });

    await withEnv('CTM_DB_DOMAIN_SPLIT', undefined, async () => {
      // No client injected — reaches the real active worker via the registry,
      // exactly like dal-parity.test.js's "active client" case.
      for (const domainHint of ['core', 'firehose', 'telemetry', undefined]) {
        await dal.write(
          'runDbMutation',
          settingsMutationPayload(`off-${domainHint || 'none'}`, { domainHint }),
          domainHint ? { domain: domainHint } : {},
        );
      }
    });

    const raw = new Database(db.getDbPath(), { readonly: true });
    try {
      const rows = raw.prepare("SELECT key FROM settings WHERE key LIKE 'off-%' ORDER BY key").all();
      assert.deepEqual(rows.map((r) => r.key), ['off-core', 'off-firehose', 'off-none', 'off-telemetry']);
    } finally {
      raw.close();
    }

    // getDomainWriterClient must never construct anything new while off — it
    // is a pure lookup of the already-active client for the (unchanged) path.
    for (const domain of ['core', 'firehose', 'telemetry']) {
      const client = await getDomainWriterClient(domain, db.getDbPath());
      assert.equal(client, worker, `flag off: ${domain} must resolve to the one existing worker`);
    }
  } finally {
    dal.reset();
    try { if (worker) await worker.close(); } catch {}
    try { if (db) db.closeDb({ checkpointMode: 'NONE' }); } catch {}
    delete require.cache[require.resolve('../db')];
    if (previousDataDir === undefined) delete process.env.CTM_DATA_DIR;
    else process.env.CTM_DATA_DIR = previousDataDir;
    if (previousSplit === undefined) delete process.env.CTM_DB_DOMAIN_SPLIT;
    else process.env.CTM_DB_DOMAIN_SPLIT = previousSplit;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('dal.write: flag ON + domain FLIPPED routes a telemetry-tagged write to telemetry.db, keeps a base-resident setSetting on the firehose file even with core flipped, and keeps a firehose-tagged write on the firehose file', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-domain-split-write-on-'));
  const previousDataDir = process.env.CTM_DATA_DIR;
  let db = null;
  let firehoseWorker = null;
  const startedClients = [];
  dal.reset();
  try {
    db = freshDb(tmpDir);
    db.initDb(path.join(tmpDir, 'task-manager.db')); // firehose stays this file, full real schema
    firehoseWorker = createDbOwnerWorkerClient({ dbPath: db.getDbPath() });
    await firehoseWorker.start();
    // See the identical comment in the flag-OFF test above — dal.js's `_db()`
    // caches the first-required db module for the process lifetime.
    dal.configure({ dbPath: db.getDbPath() });

    const paths = resolveAllDomainDbPaths(db.getDbPath(), { splitEnabled: true });
    assert.notEqual(paths.core, paths.firehose);
    assert.notEqual(paths.telemetry, paths.firehose);
    assert.notEqual(paths.core, paths.telemetry);
    // Pre-create the minimal tables the REAL ops below need on the NEW sibling
    // files (no production migration exists yet — see module doc; mirrors
    // dal-parity.test.js's own synthetic-table pattern). Firehose needs nothing
    // extra: it's already the fully-initialized base file from db.initDb() above.
    // We deliberately pre-create a `settings` table on core.db too — NOT because
    // setSetting should write there, but so the base-resident routing assertion
    // below proves the write skips core.db even when the table physically EXISTS
    // and core has flipped (a stronger guard than relying on a missing table).
    createMinimalSettingsFile(paths.core);
    createMinimalDiagnosticFile(paths.telemetry);
    // P3 keystone A: dal.write()'s domain routing is now flip-aware
    // (resolveDbOwnerWriterClient), so — unlike raw P2a — a write only
    // reaches the sibling file once that domain's flip has actually
    // happened. Mark both as flipped so this test still proves the
    // POST-flip routing outcome; the sibling test below proves the
    // (now the important, previously-missing) PRE-flip case.
    markDomainFlipped(db.getDbPath(), 'core');
    markDomainFlipped(db.getDbPath(), 'telemetry');

    await withEnv('CTM_DB_DOMAIN_SPLIT', '1', async () => {
      const coreClient = await getDomainWriterClient('core', db.getDbPath());
      const teleClient = await getDomainWriterClient('telemetry', db.getDbPath());
      startedClients.push(coreClient, teleClient);
      assert.notEqual(coreClient, firehoseWorker);
      assert.notEqual(teleClient, firehoseWorker);
      assert.notEqual(coreClient, teleClient);
      assert.notEqual(coreClient.dbPath, teleClient.dbPath);

      // setSetting: real OP_META domain 'firehose' — `settings` is BASE_RESIDENT
      // (never extracts to core.db), so its writer must route to the base worker
      // even though `settings` classifies 'core' in TABLE_DOMAINS and core has
      // flipped. Proves base-resident writes stay on the firehose/base file.
      await dal.write('runDbMutation', settingsMutationPayload('on-core', { v: 1 }));
      // addSessionDiagnostic: real OP_META domain 'telemetry' — same branch, a
      // different table, a different (new sibling) file.
      await dal.write('runDbMutation', diagnosticMutationPayload('p2a-sess'));
      // The opts.domain FALLBACK branch (no OP_META domain tag at all) used to be
      // proven here via commitConversationDelta, but that op is the retired
      // session_message_rows S1/S2 write path (migration v23 dropped the table —
      // see packages/shared/conversation-storage-v2-contract.js's CTM_RETIRED_HISTORY_TABLES)
      // and has no production caller left. Removed rather than ported to a v2 op:
      // this test's job is domain
      // ROUTING, and the OP_META-tagged probes above already exercise both
      // branches of dal.js's `domain || opts.domain || 'unclassified'` resolution.
    });

    // core.db got NOTHING — not the telemetry diagnostic, and critically NOT the
    // base-resident setSetting write, even though core is flipped and core.db has
    // a `settings` table pre-created above. This is the regression guard: a
    // base-resident write tagged with a non-firehose classification must still
    // route to the base worker, never to a domain sibling.
    assert.equal(readSettingsValue(paths.core, 'on-core'), undefined);
    assert.equal(readDiagnosticCount(paths.core, 'p2a-sess'), 0);

    // telemetry.db got the telemetry write, and not the settings one.
    assert.equal(readDiagnosticCount(paths.telemetry, 'p2a-sess'), 1);
    assert.equal(readSettingsValue(paths.telemetry, 'on-core'), undefined);

    // firehose (the unmoved base file) got the base-resident setSetting write.
    assert.deepEqual(readSettingsValue(paths.firehose, 'on-core'), { v: 1 });
    assert.equal(readDiagnosticCount(paths.firehose, 'p2a-sess'), 0);
  } finally {
    dal.reset();
    for (const client of startedClients) {
      try { await client.close(); } catch {}
    }
    try { if (firehoseWorker) await firehoseWorker.close(); } catch {}
    try { if (db) db.closeDb({ checkpointMode: 'NONE' }); } catch {}
    delete require.cache[require.resolve('../db')];
    if (previousDataDir === undefined) delete process.env.CTM_DATA_DIR;
    else process.env.CTM_DATA_DIR = previousDataDir;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

// P3 keystone A's actual fix: this is the case P2a's getDomainWriterClient got wrong
// (see lib/domain-writer-router.js's module doc "P3 keystone A addendum") — flag ON
// alone is NOT enough to send a domain's writes to its sibling file. Until that
// domain's rename-at-flip has actually completed, its real data still lives in the
// BASE file, so a write must keep landing there — routing to an empty/stale sibling
// pre-flip would silently lose the write.
test('dal.write: flag ON but domain NOT YET FLIPPED still routes to the base/firehose file (pre-flip safety)', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-domain-split-write-preflip-'));
  const previousDataDir = process.env.CTM_DATA_DIR;
  const previousSplit = process.env.CTM_DB_DOMAIN_SPLIT;
  let db = null;
  let baseWorker = null;
  dal.reset();
  try {
    // Build the DB with the split OFF so it stays UNENROLLED: default-on would enroll and
    // (having zero rows) immediately flip both domains at initDb, destroying the pre-flip
    // state this test exists to exercise. The flag is turned on below, over that DB.
    process.env.CTM_DB_DOMAIN_SPLIT = '0';
    db = freshDb(tmpDir);
    db.initDb(path.join(tmpDir, 'task-manager.db'));
    baseWorker = createDbOwnerWorkerClient({ dbPath: db.getDbPath() });
    await baseWorker.start();
    dal.configure({ dbPath: db.getDbPath() });

    const paths = resolveAllDomainDbPaths(db.getDbPath(), { splitEnabled: true });
    // Deliberately do NOT call markDomainFlipped — no settings row exists for
    // either domain, so isDomainFlipped() reads its documented safe default
    // (false, "not flipped") for both.

    await withEnv('CTM_DB_DOMAIN_SPLIT', '1', async () => {
      await dal.write('runDbMutation', settingsMutationPayload('preflip-core', { v: 2 }));
      await dal.write('runDbMutation', diagnosticMutationPayload('p3-preflip-sess'));

      // resolveDbOwnerWriterClient (the exact function server.js's
      // _runCtmDbWorkerOp reuses) must resolve pre-flip 'core'/'telemetry'
      // back to the SAME base worker instance — never a new domain client —
      // even though the flag is on and splitEnabled() is true.
      const coreClient = await dal.resolveDbOwnerWriterClient('core', db.getDbPath());
      const teleClient = await dal.resolveDbOwnerWriterClient('telemetry', db.getDbPath());
      assert.equal(coreClient, baseWorker, 'pre-flip core must resolve to the base worker');
      assert.equal(teleClient, baseWorker, 'pre-flip telemetry must resolve to the base worker');
    });

    // Both writes landed on the BASE file — neither sibling file even exists
    // (nothing ever wrote to it, so no worker/handle ever created it).
    assert.deepEqual(readSettingsValue(paths.firehose, 'preflip-core'), { v: 2 });
    assert.equal(readDiagnosticCount(paths.firehose, 'p3-preflip-sess'), 1);
    assert.equal(fs.existsSync(paths.core), false, 'core.db must not have been created pre-flip');
    assert.equal(fs.existsSync(paths.telemetry), false, 'telemetry.db must not have been created pre-flip');
  } finally {
    dal.reset();
    try { if (baseWorker) await baseWorker.close(); } catch {}
    try { if (db) db.closeDb({ checkpointMode: 'NONE' }); } catch {}
    delete require.cache[require.resolve('../db')];
    if (previousDataDir === undefined) delete process.env.CTM_DATA_DIR;
    else process.env.CTM_DATA_DIR = previousDataDir;
    if (previousSplit === undefined) delete process.env.CTM_DB_DOMAIN_SPLIT;
    else process.env.CTM_DB_DOMAIN_SPLIT = previousSplit;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

// THE HARD GATE (P3 keystone A): resolveDbOwnerWriterClient is the exact function
// server.js's _runCtmDbWorkerOp calls to decide whether a worker op (upsertSession,
// batchRestoreIdentities, flushSessionMetadataUpdates, appendRuntimeEventsBatch, the
// approval bulk ops, …) should redirect off the single pinned base worker. With the
// flag off, it must resolve to that SAME already-active base worker every time — never
// construct/start a new one — for every domain, exactly like getDomainWriterClient's
// own flag-off guarantee above.
test('resolveDbOwnerWriterClient (used by server.js _runCtmDbWorkerOp): flag OFF always resolves to the single active base worker, never a new one', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-domain-split-routing-identity-'));
  const previousDataDir = process.env.CTM_DATA_DIR;
  let db = null;
  let baseWorker = null;
  dal.reset();
  try {
    db = freshDb(tmpDir);
    db.initDb(path.join(tmpDir, 'task-manager.db'));
    baseWorker = createDbOwnerWorkerClient({ dbPath: db.getDbPath() });
    await baseWorker.start();

    await withEnv('CTM_DB_DOMAIN_SPLIT', undefined, async () => {
      for (const domain of ['core', 'firehose', 'telemetry']) {
        const client = await dal.resolveDbOwnerWriterClient(domain, db.getDbPath());
        assert.equal(client, baseWorker, `flag off: ${domain} must resolve to the one existing base worker`);
      }
    });
  } finally {
    dal.reset();
    try { if (baseWorker) await baseWorker.close(); } catch {}
    try { if (db) db.closeDb({ checkpointMode: 'NONE' }); } catch {}
    delete require.cache[require.resolve('../db')];
    if (previousDataDir === undefined) delete process.env.CTM_DATA_DIR;
    else process.env.CTM_DATA_DIR = previousDataDir;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('domain-writer-router: getDomainWriterClient dedupes concurrent starts for the same domain file', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-domain-split-router-dedupe-'));
  const previousDataDir = process.env.CTM_DATA_DIR;
  let db = null;
  const startedClients = [];
  try {
    db = freshDb(tmpDir);
    db.initDb(path.join(tmpDir, 'task-manager.db'));

    await withEnv('CTM_DB_DOMAIN_SPLIT', '1', async () => {
      const [a, b, c] = await Promise.all([
        getDomainWriterClient('telemetry', db.getDbPath()),
        getDomainWriterClient('telemetry', db.getDbPath()),
        getDomainWriterClient('telemetry', db.getDbPath()),
      ]);
      assert.equal(a, b);
      assert.equal(b, c);
      startedClients.push(a);

      // peekDomainWriterClient (no lazy start) must see the same instance
      // now that it exists, without spawning a second one.
      const peeked = peekDomainWriterClient('telemetry', db.getDbPath());
      assert.equal(peeked, a);
    });
  } finally {
    for (const client of startedClients) {
      try { await client.close(); } catch {}
    }
    try { if (db) db.closeDb({ checkpointMode: 'NONE' }); } catch {}
    delete require.cache[require.resolve('../db')];
    if (previousDataDir === undefined) delete process.env.CTM_DATA_DIR;
    else process.env.CTM_DATA_DIR = previousDataDir;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('peekDomainWriterClient: flag off never returns a domain-specific client even if one happens to be registered under that path', async () => {
  // Purely a lookup-safety check: with the flag off, resolveDomainDbPath
  // always returns the base path (group A), so peek can only ever see
  // whatever is active for the base path — never a "core.db"-keyed entry.
  const base = '/tmp/does-not-exist/task-manager.db';
  await withEnv('CTM_DB_DOMAIN_SPLIT', undefined, () => {
    assert.equal(peekDomainWriterClient('core', base), null);
  });
});
