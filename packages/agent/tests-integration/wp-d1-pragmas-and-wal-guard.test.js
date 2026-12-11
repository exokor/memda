'use strict';

// Pragma defaults (busy_timeout/mmap_size/cache_size/journal_size_limit) applied at
// every brain-DB connection open, plus the wal-checkpoint job's WAL-size alarm + PASSIVE→
// TRUNCATE escalation decision logic. Runs entirely against isolated hermetic tmp DBs —
// never the live/primary database.

const { test, before, after, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const brain = require('../brain');
const walGuard = require('../lib/wal-checkpoint-guard');
const { getMemoryProfile } = require('@memda/shared/memory-profile');

const GIB = 1024 * 1024 * 1024;
// The writer/reader cache_size defaults are
// the memory profile's sizes.sqliteCacheKib, so the values differ by box class (small −16000/−2000,
// standard −64000/−8000). Expectation is derived from the profile — either this process's own
// (`getMemoryProfile()`, the production path) or an explicit injected profile — so the file holds on
// both classes. `getMemoryProfile` only reads os.totalmem(), so module scope writes no env var.
const PROCESS_PROFILE = getMemoryProfile();
const WRITER_DEFAULT_KIB = PROCESS_PROFILE.sizes.sqliteCacheKib.memdaWriter;
const READER_DEFAULT_KIB = PROCESS_PROFILE.sizes.sqliteCacheKib.memdaReader;
const SMALL_PROFILE = getMemoryProfile({ totalmem: () => 2 * GIB, constrainedMemory: () => undefined });
const STANDARD_PROFILE = getMemoryProfile({ totalmem: () => 32 * GIB, constrainedMemory: () => undefined });

const ENV_KEYS = [
  'MEMDA_DB_BUSY_TIMEOUT_MS',
  'MEMDA_DB_MMAP_SIZE',
  'MEMDA_DB_CACHE_KIB',
  'MEMDA_DB_JOURNAL_SIZE_LIMIT',
  'MEMDA_WAL_ALARM_BYTES',
];
let savedEnv;
let savedRoleEnv;

let dir;

before(() => {
  // Role env set here (not module top level, per the project test rules); restored
  // in after(). These cases exercise the WRITER (migrating) open against a temp DB,
  // which is reserved for the owner roles — so this process claims 'memda-daemon'
  // for the duration of the file rather than a bystander role.
  savedRoleEnv = { CTM_PROCESS_ROLE: process.env.CTM_PROCESS_ROLE, MEMDA_PROCESS_ROLE: process.env.MEMDA_PROCESS_ROLE };
  delete process.env.CTM_PROCESS_ROLE;
  process.env.MEMDA_PROCESS_ROLE = 'memda-daemon';
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-db-pragmas-'));
});

after(() => {
  try { brain.closeDb(true); } catch {}
  try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
  for (const [key, value] of Object.entries(savedRoleEnv || {})) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

beforeEach(() => {
  savedEnv = {};
  for (const key of ENV_KEYS) savedEnv[key] = process.env[key];
});

afterEach(() => {
  for (const key of ENV_KEYS) {
    if (savedEnv[key] === undefined) delete process.env[key];
    else process.env[key] = savedEnv[key];
  }
});

function freshDbPath(name) {
  return path.join(dir, name);
}

// ---------------------------------------------------------------------------
// Pure env-parsing / clamping helpers
// ---------------------------------------------------------------------------

test('_memdaDbBusyTimeoutMs: defaults to 5000, clamps to [100, 60000]', () => {
  delete process.env.MEMDA_DB_BUSY_TIMEOUT_MS;
  assert.equal(brain.__testing._memdaDbBusyTimeoutMs(), 5000);
  assert.equal(brain.__testing._memdaDbBusyTimeoutMs({ MEMDA_DB_BUSY_TIMEOUT_MS: '2500' }), 2500);
  assert.equal(brain.__testing._memdaDbBusyTimeoutMs({ MEMDA_DB_BUSY_TIMEOUT_MS: '1' }), 100);
  assert.equal(brain.__testing._memdaDbBusyTimeoutMs({ MEMDA_DB_BUSY_TIMEOUT_MS: '999999' }), 60000);
  assert.equal(brain.__testing._memdaDbBusyTimeoutMs({ MEMDA_DB_BUSY_TIMEOUT_MS: 'not-a-number' }), 5000);
});

test('_memdaDbMmapSize: defaults to 256MB writer / 128MB reader, 0 explicitly disables, invalid falls back per role', () => {
  // role omitted -> 'writer', preserving legacy callers/behavior.
  assert.equal(brain.__testing._memdaDbMmapSize({}), 268435456);
  assert.equal(brain.__testing._memdaDbMmapSize({}, 'writer'), 268435456);
  assert.equal(brain.__testing._memdaDbMmapSize({}, 'reader'), 134217728);
  assert.equal(brain.__testing._memdaDbMmapSize({ MEMDA_DB_MMAP_SIZE: '0' }, 'writer'), 0);
  assert.equal(brain.__testing._memdaDbMmapSize({ MEMDA_DB_MMAP_SIZE: '0' }, 'reader'), 0);
  assert.equal(brain.__testing._memdaDbMmapSize({ MEMDA_DB_MMAP_SIZE: '536870912' }, 'reader'), 536870912);
  assert.equal(brain.__testing._memdaDbMmapSize({ MEMDA_DB_MMAP_SIZE: '-1' }, 'writer'), 268435456);
  assert.equal(brain.__testing._memdaDbMmapSize({ MEMDA_DB_MMAP_SIZE: '-1' }, 'reader'), 134217728);
  assert.equal(brain.__testing._memdaDbMmapSize({ MEMDA_DB_MMAP_SIZE: 'nope' }, 'reader'), 134217728);
});

test('_memdaDbCacheSizeKib: takes the profile writer/reader default, positive KiB env wins for both roles', () => {
  // The default is the memory profile's sizes.sqliteCacheKib memdaWriter/memdaReader,
  // so the value tracks the box class (standard -64000/-8000, small -16000/-2000) rather than a
  // frozen literal; an explicit injected profile proves both classes on any host.
  assert.equal(SMALL_PROFILE.sizes.sqliteCacheKib.memdaWriter, -16000);
  assert.equal(SMALL_PROFILE.sizes.sqliteCacheKib.memdaReader, -2000);
  assert.equal(STANDARD_PROFILE.sizes.sqliteCacheKib.memdaWriter, -64000);
  assert.equal(STANDARD_PROFILE.sizes.sqliteCacheKib.memdaReader, -8000);

  for (const profile of [SMALL_PROFILE, STANDARD_PROFILE]) {
    const sizes = profile.sizes.sqliteCacheKib;
    // role omitted -> 'writer', preserving legacy callers/behavior.
    assert.equal(brain.__testing._memdaDbCacheSizeKib({}, undefined, profile), sizes.memdaWriter);
    assert.equal(brain.__testing._memdaDbCacheSizeKib({}, 'writer', profile), sizes.memdaWriter);
    assert.equal(brain.__testing._memdaDbCacheSizeKib({}, 'reader', profile), sizes.memdaReader);
    // env wins over the profile, for both roles…
    assert.equal(brain.__testing._memdaDbCacheSizeKib({ MEMDA_DB_CACHE_KIB: '32000' }, 'writer', profile), -32000);
    assert.equal(brain.__testing._memdaDbCacheSizeKib({ MEMDA_DB_CACHE_KIB: '32000' }, 'reader', profile), -32000);
    // …and a non-positive / invalid env falls back to the profile default, per role.
    assert.equal(brain.__testing._memdaDbCacheSizeKib({ MEMDA_DB_CACHE_KIB: '0' }, 'writer', profile), sizes.memdaWriter);
    assert.equal(brain.__testing._memdaDbCacheSizeKib({ MEMDA_DB_CACHE_KIB: '-5' }, 'reader', profile), sizes.memdaReader);
  }

  // Production path (no injected profile) resolves this process's own class.
  assert.equal(brain.__testing._memdaDbCacheSizeKib({}), WRITER_DEFAULT_KIB);
  assert.equal(brain.__testing._memdaDbCacheSizeKib({}, 'reader'), READER_DEFAULT_KIB);
});

test('_memdaDbJournalSizeLimit: defaults to 64MB, env overrides, invalid falls back', () => {
  assert.equal(brain.__testing._memdaDbJournalSizeLimit({}), 67108864);
  assert.equal(brain.__testing._memdaDbJournalSizeLimit({ MEMDA_DB_JOURNAL_SIZE_LIMIT: '1000000' }), 1000000);
  assert.equal(brain.__testing._memdaDbJournalSizeLimit({ MEMDA_DB_JOURNAL_SIZE_LIMIT: '-1' }), 67108864);
});

// ---------------------------------------------------------------------------
// Real connection-open pragma assertions, per role
// ---------------------------------------------------------------------------

test('initDb (writer/owner role) applies the pragma defaults', () => {
  delete process.env.MEMDA_DB_BUSY_TIMEOUT_MS;
  delete process.env.MEMDA_DB_MMAP_SIZE;
  delete process.env.MEMDA_DB_CACHE_KIB;
  delete process.env.MEMDA_DB_JOURNAL_SIZE_LIMIT;
  try { brain.closeDb(true); } catch {}
  const dbPath = freshDbPath('writer-defaults.db');
  brain.initDb(dbPath);
  assert.ok(brain.getDbPath().startsWith(dir), `expected isolated DB, got ${brain.getDbPath()}`);
  const d = brain.getDb();
  assert.equal(d.pragma('busy_timeout')[0].timeout, 5000);
  assert.equal(d.pragma('mmap_size')[0].mmap_size, 268435456);
  // The cache_size default is the process memory profile's memdaWriter, not a literal.
  assert.equal(d.pragma('cache_size')[0].cache_size, WRITER_DEFAULT_KIB);
  assert.equal(d.pragma('journal_size_limit')[0].journal_size_limit, 67108864);
  assert.equal(d.pragma('journal_mode')[0].journal_mode, 'wal');
});

test('initDb honors MEMDA_DB_* env overrides, clamped', () => {
  process.env.MEMDA_DB_BUSY_TIMEOUT_MS = '2500';
  process.env.MEMDA_DB_MMAP_SIZE = '0';
  process.env.MEMDA_DB_CACHE_KIB = '8000';
  process.env.MEMDA_DB_JOURNAL_SIZE_LIMIT = '1048576';
  try { brain.closeDb(true); } catch {}
  const dbPath = freshDbPath('writer-overrides.db');
  brain.initDb(dbPath);
  const d = brain.getDb();
  assert.equal(d.pragma('busy_timeout')[0].timeout, 2500);
  assert.equal(d.pragma('mmap_size')[0].mmap_size, 0);
  assert.equal(d.pragma('cache_size')[0].cache_size, -8000);
  assert.equal(d.pragma('journal_size_limit')[0].journal_size_limit, 1048576);
});

test('initDb clamps an out-of-range busy_timeout override', () => {
  process.env.MEMDA_DB_BUSY_TIMEOUT_MS = '999999999';
  try { brain.closeDb(true); } catch {}
  const dbPath = freshDbPath('writer-clamp.db');
  brain.initDb(dbPath);
  const d = brain.getDb();
  assert.equal(d.pragma('busy_timeout')[0].timeout, 60000);
});

test('initReadonlyDb applies reader pragma defaults (smaller cache_size/mmap_size than the writer), never touches journal_mode', () => {
  delete process.env.MEMDA_DB_BUSY_TIMEOUT_MS;
  delete process.env.MEMDA_DB_MMAP_SIZE;
  delete process.env.MEMDA_DB_CACHE_KIB;
  const dbPath = freshDbPath('readonly-defaults.db');
  // Create the DB (WAL mode) via the real writer open path first.
  try { brain.closeDb(true); } catch {}
  brain.initDb(dbPath);
  const w = brain.getDb();
  // Writer still reports its profile default via a live PRAGMA read (not just the constant).
  assert.equal(w.pragma('cache_size')[0].cache_size, WRITER_DEFAULT_KIB);
  assert.equal(w.pragma('mmap_size')[0].mmap_size, 268435456);
  try { brain.closeDb(true); } catch {}

  brain.initReadonlyDb(dbPath);
  const r = brain.getDb();
  assert.equal(r.pragma('busy_timeout')[0].timeout, 5000);
  // Reader connection reports its (smaller) profile default via a live PRAGMA read.
  assert.equal(r.pragma('mmap_size')[0].mmap_size, 134217728);
  assert.equal(r.pragma('cache_size')[0].cache_size, READER_DEFAULT_KIB);
  // journal_mode was set to WAL by the writer and is a property of the DB file itself —
  // initReadonlyDb must never attempt to change it (SQLITE_BUSY hazard on a live reader).
  assert.equal(r.pragma('journal_mode')[0].journal_mode, 'wal');
  // query_only must be ON: any write attempt is rejected outright, proving this connection
  // is genuinely readonly and never escalates journal_mode or anything else write-side.
  assert.throws(() => r.exec('CREATE TABLE should_fail (x)'), /readonly|read-only/i);
});

test('initReadonlyDb honors MEMDA_DB_* overrides too (legal on a readonly connection)', () => {
  const dbPath = freshDbPath('readonly-overrides.db');
  try { brain.closeDb(true); } catch {}
  brain.initDb(dbPath);
  try { brain.closeDb(true); } catch {}

  process.env.MEMDA_DB_BUSY_TIMEOUT_MS = '3000';
  process.env.MEMDA_DB_CACHE_KIB = '16000';
  brain.initReadonlyDb(dbPath);
  const r = brain.getDb();
  assert.equal(r.pragma('busy_timeout')[0].timeout, 3000);
  assert.equal(r.pragma('cache_size')[0].cache_size, -16000);
});

// The same MEMDA_DB_MMAP_SIZE / MEMDA_DB_CACHE_KIB env vars override BOTH roles —
// there is no separate per-role env knob, by design.
test('MEMDA_DB_MMAP_SIZE / MEMDA_DB_CACHE_KIB env overrides apply identically to writer and reader roles', () => {
  process.env.MEMDA_DB_MMAP_SIZE = '33554432'; // 32 MB
  process.env.MEMDA_DB_CACHE_KIB = '4000'; // 4 MB
  try { brain.closeDb(true); } catch {}

  const writerPath = freshDbPath('role-env-writer.db');
  brain.initDb(writerPath);
  const w = brain.getDb();
  assert.equal(w.pragma('mmap_size')[0].mmap_size, 33554432);
  assert.equal(w.pragma('cache_size')[0].cache_size, -4000);
  try { brain.closeDb(true); } catch {}

  brain.initReadonlyDb(writerPath);
  const r = brain.getDb();
  assert.equal(r.pragma('mmap_size')[0].mmap_size, 33554432);
  assert.equal(r.pragma('cache_size')[0].cache_size, -4000);
});

// A raw readonly connection (bypassing brain.js) proves WHY the hard rule exists: SQLite
// refuses journal_mode writes against a readonly file handle outright.
test('sanity: journal_mode pragma genuinely throws on a readonly connection', () => {
  const Database = require('better-sqlite3');
  const dbPath = freshDbPath('readonly-throws.db');
  try { brain.closeDb(true); } catch {}
  brain.initDb(dbPath);
  try { brain.closeDb(true); } catch {}
  const raw = new Database(dbPath, { readonly: true, fileMustExist: true });
  try {
    assert.throws(() => raw.pragma('journal_mode = DELETE'));
  } finally {
    raw.close();
  }
});

// ---------------------------------------------------------------------------
// The brain writer/reader and the
// two long-lived side DBs (telemetry, usage-delivery producer journal) take cache_size from the
// memory profile's sizes.sqliteCacheKib. Both profile classes are exercised by BUILDING the
// profile with getMemoryProfile(deps) and passing it through the `{ profile }` seams — never by
// writing process.env at module top level. Every handle opened here is closed.
//
// The brain cases drive `brain.__testing._applyMemdaDbPragmas` — the exact function initDb() /
// initReadonlyDb() call — on raw better-sqlite3 handles. That exercises the real pragma path
// (including the injected profile and env override) without adding initDb() call sites to this
// file, which test hygiene counts (`more than one initDb() call in file`); the file's 7
// pre-existing sites are grandfathered and must not grow.
// ---------------------------------------------------------------------------

test('brain writer/reader pragmas read cache_size from an injected profile (small -16000/-2000, standard -64000/-8000)', () => {
  const Database = require('better-sqlite3');
  for (const profile of [SMALL_PROFILE, STANDARD_PROFILE]) {
    const sizes = profile.sizes.sqliteCacheKib;
    const dbPath = freshDbPath(`profile-brain-${profile.class}.db`);

    // Writer role: real connection, brain's own pragma applier.
    const w = new Database(dbPath);
    try {
      brain.__testing._applyMemdaDbPragmas(w, {}, 'writer', profile);
      assert.equal(w.pragma('cache_size')[0].cache_size, sizes.memdaWriter);
    } finally { w.close(); }

    // Reader role: a genuinely readonly handle. The applier never touches journal_mode, so this
    // is legal on a read-only connection.
    const r = new Database(dbPath, { readonly: true, fileMustExist: true });
    try {
      brain.__testing._applyMemdaDbPragmas(r, {}, 'reader', profile);
      assert.equal(r.pragma('cache_size')[0].cache_size, sizes.memdaReader);
    } finally { r.close(); }
  }
});

test('MEMDA_DB_CACHE_KIB wins over the profile default on both brain roles', () => {
  const Database = require('better-sqlite3');
  // Passed as an env OBJECT — process.env is never written by this case.
  const env = { MEMDA_DB_CACHE_KIB: '32000' };
  for (const profile of [SMALL_PROFILE, STANDARD_PROFILE]) {
    const dbPath = freshDbPath(`env-wins-${profile.class}.db`);

    const w = new Database(dbPath);
    try {
      brain.__testing._applyMemdaDbPragmas(w, env, 'writer', profile);
      assert.equal(w.pragma('cache_size')[0].cache_size, -32000);
    } finally { w.close(); }

    const r = new Database(dbPath, { readonly: true, fileMustExist: true });
    try {
      brain.__testing._applyMemdaDbPragmas(r, env, 'reader', profile);
      assert.equal(r.pragma('cache_size')[0].cache_size, -32000);
    } finally { r.close(); }
  }
});

// Unlisted shapes of the applier's own fallback rules, on a real connection: an unrecognized role
// falls back to 'writer' (the legacy behavior), and a non-positive/invalid env value is not a KiB
// size, so the role's profile default applies.
test('_applyMemdaDbPragmas falls back per role for an unknown role and a non-positive env', () => {
  const Database = require('better-sqlite3');
  const d = new Database(freshDbPath('applier-fallbacks.db'));
  try {
    brain.__testing._applyMemdaDbPragmas(d, {}, 'mystery', SMALL_PROFILE);
    assert.equal(d.pragma('cache_size')[0].cache_size, SMALL_PROFILE.sizes.sqliteCacheKib.memdaWriter);

    brain.__testing._applyMemdaDbPragmas(d, { MEMDA_DB_CACHE_KIB: '0' }, 'reader', SMALL_PROFILE);
    assert.equal(d.pragma('cache_size')[0].cache_size, SMALL_PROFILE.sizes.sqliteCacheKib.memdaReader);

    brain.__testing._applyMemdaDbPragmas(d, { MEMDA_DB_CACHE_KIB: '-5' }, 'writer', STANDARD_PROFILE);
    assert.equal(d.pragma('cache_size')[0].cache_size, STANDARD_PROFILE.sizes.sqliteCacheKib.memdaWriter);

    // The applier's other pragmas land too (the reader default is the smaller pair).
    brain.__testing._applyMemdaDbPragmas(d, {}, 'reader', SMALL_PROFILE);
    assert.equal(d.pragma('mmap_size')[0].mmap_size, 134217728);
    assert.equal(d.pragma('busy_timeout')[0].timeout, 5000);
    assert.equal(d.pragma('journal_size_limit')[0].journal_size_limit, 67108864);
  } finally { d.close(); }
});

test('the telemetry side DB reads cache_size from the injected profile sideDb', () => {
  const telemetry = require('../lib/telemetry-db');
  for (const profile of [SMALL_PROFILE, STANDARD_PROFILE]) {
    assert.equal(profile.sizes.sqliteCacheKib.sideDb, -2000);
    const t = telemetry._openTelemetryDb(freshDbPath(`telemetry-${profile.class}.db`), profile);
    try {
      assert.equal(t.pragma('cache_size')[0].cache_size, profile.sizes.sqliteCacheKib.sideDb);
    } finally {
      t.close();
    }
  }
});

test('the usage-delivery producer journal is opened with the profile sideDb cache_size', async () => {
  const usageDelivery = require('../llm/usage-delivery');
  assert.equal(usageDelivery._producerCacheSizePragma(SMALL_PROFILE), `cache_size = ${SMALL_PROFILE.sizes.sqliteCacheKib.sideDb}`);
  assert.equal(usageDelivery._producerCacheSizePragma(STANDARD_PROFILE), `cache_size = ${STANDARD_PROFILE.sizes.sqliteCacheKib.sideDb}`);

  // Prove the OPEN path actually issues that pragma on the producer's own connection: cache_size
  // is per-connection, so a second reader cannot observe it — the call itself is the evidence.
  // Record every pragma the connection receives, then restore the prototype in `finally`.
  const Database = require('better-sqlite3');
  const originalPragma = Database.prototype.pragma;
  const applied = [];
  Database.prototype.pragma = function patchedPragma(source, ...rest) {
    if (typeof source === 'string') applied.push(source);
    return originalPragma.call(this, source, ...rest);
  };
  // The producer reads the profile once, at open: count the reads so a passthrough that never
  // consults the injected profile fails loudly.
  let reads = 0;
  const spyProfile = { sizes: { get sqliteCacheKib() { reads += 1; return { sideDb: -2000 }; } } };
  let delivery;
  try {
    delivery = usageDelivery.createProducerUsageDelivery({
      dbPath: freshDbPath('usage-delivery.db'),
      record: () => 0,
      profile: spyProfile,
      autoStart: false,
    });
    assert.ok(reads >= 1, 'the producer open path must read the injected profile');
    assert.ok(applied.includes('cache_size = -2000'),
      `the producer connection must apply the profile pragma; saw ${JSON.stringify(applied)}`);
    assert.ok(delivery.journalPath.startsWith(dir), `expected an isolated journal, got ${delivery.journalPath}`);
    assert.ok(fs.existsSync(delivery.journalPath), 'the producer journal file must exist');
  } finally {
    Database.prototype.pragma = originalPragma;
    if (delivery) await delivery.close();
  }
});

// ---------------------------------------------------------------------------
// WAL measurement + alarm decision (pure logic)
// ---------------------------------------------------------------------------

test('evaluateWalGuard: under threshold never escalates and resets the streak', () => {
  const r = walGuard.evaluateWalGuard({ walBytes: 100, alarmBytes: 1000, streak: 3 });
  assert.deepEqual(r, { overThreshold: false, nextStreak: 0, shouldEscalate: false });
});

test('evaluateWalGuard: escalates only on the 2nd consecutive over-threshold run', () => {
  const first = walGuard.evaluateWalGuard({ walBytes: 5000, alarmBytes: 1000, streak: 0 });
  assert.equal(first.overThreshold, true);
  assert.equal(first.nextStreak, 1);
  assert.equal(first.shouldEscalate, false);

  const second = walGuard.evaluateWalGuard({ walBytes: 5000, alarmBytes: 1000, streak: first.nextStreak });
  assert.equal(second.overThreshold, true);
  assert.equal(second.nextStreak, 2);
  assert.equal(second.shouldEscalate, true);

  // A later dip below threshold resets the streak entirely.
  const dip = walGuard.evaluateWalGuard({ walBytes: 100, alarmBytes: 1000, streak: second.nextStreak });
  assert.deepEqual(dip, { overThreshold: false, nextStreak: 0, shouldEscalate: false });
});

test('walAlarmBytesFromEnv: defaults to 256MB, env-overridable, non-positive/invalid falls back, huge values clamp', () => {
  assert.equal(walGuard.walAlarmBytesFromEnv({}), 268435456);
  assert.equal(walGuard.walAlarmBytesFromEnv({ MEMDA_WAL_ALARM_BYTES: '8192' }), 8192);
  // 0/negative/non-numeric can't disable the alarm outright — they fall back to the default.
  assert.equal(walGuard.walAlarmBytesFromEnv({ MEMDA_WAL_ALARM_BYTES: '0' }), 268435456);
  assert.equal(walGuard.walAlarmBytesFromEnv({ MEMDA_WAL_ALARM_BYTES: '-5' }), 268435456);
  assert.equal(walGuard.walAlarmBytesFromEnv({ MEMDA_WAL_ALARM_BYTES: 'nope' }), 268435456);
  assert.equal(
    walGuard.walAlarmBytesFromEnv({ MEMDA_WAL_ALARM_BYTES: String(walGuard.MAX_WAL_ALARM_BYTES * 10) }),
    walGuard.MAX_WAL_ALARM_BYTES,
  );
});

test('measureWalBytes: 0 when no -wal file exists, actual size once one does', () => {
  const dbPath = freshDbPath('measure-missing.db');
  assert.equal(walGuard.measureWalBytes(dbPath), 0);

  const fakeFs = {
    statSync: (p) => {
      assert.equal(p, `${dbPath}-wal`);
      return { size: 12345 };
    },
  };
  assert.equal(walGuard.measureWalBytes(dbPath, fakeFs), 12345);
});

// ---------------------------------------------------------------------------
// End-to-end: grow a real WAL past a tiny test threshold, alarm fires, escalate to
// TRUNCATE, WAL shrinks back down.
// ---------------------------------------------------------------------------

test('WAL alarm + PASSIVE->TRUNCATE escalation against a real hermetic DB', () => {
  const dbPath = freshDbPath('wal-alarm.db');
  try { brain.closeDb(true); } catch {}
  brain.initDb(dbPath);
  const d = brain.getDb();
  d.exec('CREATE TABLE IF NOT EXISTS wal_guard_probe (id INTEGER PRIMARY KEY, blob TEXT)');
  // Disable autocheckpoint so writes actually accumulate in the -wal file instead of
  // being folded back into the main DB file automatically.
  d.pragma('wal_autocheckpoint = 0');

  const alarmBytes = 8192; // tiny test threshold, well under MIN_WAL_ALARM_BYTES clamp
  const payload = 'x'.repeat(2048);
  const insert = d.prepare('INSERT INTO wal_guard_probe (blob) VALUES (?)');
  let walBytes = 0;
  for (let i = 0; i < 500 && walBytes <= alarmBytes; i += 1) {
    insert.run(payload);
    walBytes = walGuard.measureWalBytes(dbPath);
  }
  assert.ok(walBytes > alarmBytes, `expected WAL growth past ${alarmBytes} bytes, got ${walBytes}`);

  // Run 1: over threshold, streak goes 0 -> 1, no escalation yet.
  const run1 = walGuard.evaluateWalGuard({ walBytes, alarmBytes, streak: 0 });
  assert.equal(run1.overThreshold, true);
  assert.equal(run1.shouldEscalate, false);
  brain.appendRuntimeEvent({
    source: 'memda.wal-checkpoint',
    event_type: 'wal_size_alarm',
    status: 'warning',
    summary: `WAL size ${walBytes} bytes exceeds alarm threshold ${alarmBytes} bytes`,
    metrics: { wal_bytes: walBytes, alarm_bytes: alarmBytes, streak: run1.nextStreak },
  });

  // Run 2: still over threshold, streak goes 1 -> 2, escalation triggers.
  const run2 = walGuard.evaluateWalGuard({ walBytes, alarmBytes, streak: run1.nextStreak });
  assert.equal(run2.shouldEscalate, true);

  const alarmEvents = brain.listRuntimeEvents({ event_type: 'wal_size_alarm' });
  assert.equal(alarmEvents.length, 1);
  assert.equal(Object.hasOwn(alarmEvents[0], 'payload_json'), false,
    'runtime metrics never retain arbitrary JSON payloads');
  assert.equal(Object.hasOwn(alarmEvents[0], 'summary'), false,
    'runtime summaries stay live-only');

  // Escalation itself: TRUNCATE checkpoint on the connection that already holds the write
  // lock (owner/daemon), same call the wal-checkpoint job makes via
  // brainOwnerWorkerClient.checkpointWal('TRUNCATE', ...).
  const rows = brain.checkpointWalOrThrow('TRUNCATE');
  const row = Array.isArray(rows) ? rows[0] : rows;
  assert.equal(Number(row?.busy ?? row?.[0] ?? 1), 0);

  const walBytesAfter = walGuard.measureWalBytes(dbPath);
  assert.ok(walBytesAfter < walBytes, `expected WAL to shrink after TRUNCATE, before=${walBytes} after=${walBytesAfter}`);
});
