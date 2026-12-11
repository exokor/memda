'use strict';

// Memda's brain backup retention is a `kv_store.backup_retention_days`
// setting (default 3, 1..365) evaluated by the shared pure policy — no longer a hard-coded
// "keep newest 3 past 7 days" loop that unlinks the base and strands its `-wal`/`-shm`.
//
// Real better-sqlite3 brain (initDb) against a temp data dir + temp backup dirs; never
// ~/.memda/data, never ports 3456/3457.
//
// tests-INTEGRATION tier (not tests/): it requires `../brain` (a real DB/initDb module) and
// `../http/admin-api`, which tools/classify-test-tier.js classifies as integration
// (requires-heavy-module), and tools/tier-placement-lint.js fails a unit-tier file that
// classifies higher.

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Readable } = require('node:stream');

const { handleAdminApi } = require('../http/admin-api');

let brain = null;
let dataDir = '';
const scratchDirs = [];

const DAY_MS = 24 * 60 * 60 * 1000;
const KEY = 'backup_retention_days';

function freshDir(prefix = 'memda-retention-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  scratchDirs.push(dir);
  return dir;
}

/**
 * fixture: 6 `memda-brain-<ISO>-daily.db` + 2 `memda-brain-pre-v10N-<stamp>.db`
 * spread over 8 consecutive UTC days (2026-10-01T12:00Z .. 2026-10-08T12:00Z via
 * fs.utimesSync), each base accompanied by a `-wal` and `-shm` sidecar. Returns the names
 * in day order (oldest first).
 */
function seedEightDays(dir) {
  const start = Date.UTC(2026, 9, 1, 12, 0, 0); // 2026-10-01T12:00Z
  const names = [];
  for (let i = 0; i < 6; i += 1) {
    const iso = new Date(start + i * DAY_MS).toISOString();
    names.push(`memda-brain-${iso.slice(0, 19).replace(/:/g, '-')}-daily.db`);
  }
  for (let i = 6; i < 8; i += 1) {
    const iso = new Date(start + i * DAY_MS).toISOString();
    names.push(`memda-brain-pre-v10${i}-${iso.slice(0, 10).replace(/-/g, '')}.db`);
  }
  names.forEach((name, i) => {
    const base = path.join(dir, name);
    fs.writeFileSync(base, 'base');
    fs.writeFileSync(`${base}-wal`, 'wal');
    fs.writeFileSync(`${base}-shm`, 'shm');
    const seconds = (start + i * DAY_MS) / 1000;
    fs.utimesSync(base, seconds, seconds);
  });
  return names;
}

/** The names `cleanOldBackups` removed from a freshly seeded 8-day dir, given a retention. */
function pruneAndDiff(dir, days) {
  const names = seedEightDays(dir);
  brain.setBackupDir(dir, { persist: false });
  brain.setBackupRetentionDays(days);
  brain.__testing.cleanOldBackups(dir);
  return names.filter((name) => !fs.existsSync(path.join(dir, name)));
}

// --- HTTP harness (mirrors tests-integration/imessage-config-api.test.js). ---

function makeReq(method, bodyObj) {
  const r = new Readable({ read() {} });
  r.method = method;
  process.nextTick(() => {
    if (bodyObj !== undefined) r.push(JSON.stringify(bodyObj));
    r.push(null);
  });
  return r;
}

function makeRes() {
  const res = {
    statusCode: null,
    headers: {},
    body: '',
    ended: false,
    setHeader(k, v) { res.headers[k] = v; },
    writeHead(status, headers) { res.statusCode = status; Object.assign(res.headers, headers || {}); },
    end(chunk) { res.body = chunk || ''; res.ended = true; },
  };
  res.done = new Promise((resolve) => {
    const origEnd = res.end;
    res.end = (chunk) => { origEnd(chunk); resolve(); };
  });
  res.json = () => JSON.parse(res.body || '{}');
  return res;
}

/** The `listBackupFiles` helper api-memda.js injects into the admin-api deps. */
async function listBackupFiles(dir) {
  let names;
  try { names = await fs.promises.readdir(dir); } catch { return []; }
  const selected = names.filter((n) => n.startsWith('memda-brain-') && n.endsWith('.db')).sort().reverse();
  const rows = await Promise.all(selected.map(async (name) => {
    const filePath = path.join(dir, name);
    try {
      const stat = await fs.promises.stat(filePath);
      return { name, path: filePath, size: stat.size, createdAt: stat.mtime.toISOString() };
    } catch { return null; }
  }));
  return rows.filter(Boolean);
}

function adminDeps() {
  return {
    brain,
    ensureBrainInit: () => true,
    fsp: fs.promises,
    listBackupFiles,
    // The route writes through the owner; here the owner is the main-thread brain module.
    writeBrain: async (method, args) => brain[method](...args),
  };
}

async function callAdmin(method, bodyObj) {
  const url = new URL('http://localhost/api/memda/storage/backup-retention');
  const res = makeRes();
  const handled = handleAdminApi(makeReq(method, bodyObj), res, url, adminDeps());
  assert.notEqual(handled, false, `${method} /api/memda/storage/backup-retention must be handled`);
  await res.done;
  return res;
}

function unsetRetention() {
  try { brain.deleteKv(KEY); } catch { /* expected: kv_store may not yet have the row on a fresh brain — unset is the desired end state */ }
}

before(() => {
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-retention-brain-'));
  process.env.MEMDA_DATA_DIR = dataDir;
  process.env.MEMDA_ALLOW_EMBEDDED_BRAIN_IN_CTM = '1';
  delete require.cache[require.resolve('../brain')];
  brain = require('../brain');
  brain.initDb(path.join(dataDir, 'brain.db'));
});

after(() => {
  try { if (brain) brain.closeDb(true); } catch { /* expected: closeDb on an already-closed brain must not fail teardown */ }
  delete require.cache[require.resolve('../brain')];
  delete process.env.MEMDA_DATA_DIR;
  delete process.env.MEMDA_ALLOW_EMBEDDED_BRAIN_IN_CTM;
  for (const dir of scratchDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
  fs.rmSync(dataDir, { recursive: true, force: true });
});

test('with kv unset, cleanOldBackups keeps the 3 newest UTC days and removes each expired base with its -wal/-shm', () => {
  unsetRetention();
  assert.equal(brain.getKv(KEY), null, 'fixture sanity: the retention key is unset');
  assert.equal(brain.getBackupRetentionInfo().retention_days, 3, 'the default window is 3 days');

  const dir = freshDir();
  const names = seedEightDays(dir);
  brain.setBackupDir(dir, { persist: false });
  brain.__testing.cleanOldBackups(dir);

  const kept = names.slice(5);   // 2026-10-06, 07, 08
  const expired = names.slice(0, 5); // 2026-10-01 .. 2026-10-05

  for (const name of kept) {
    for (const suffix of ['', '-wal', '-shm']) {
      assert.equal(fs.existsSync(path.join(dir, `${name}${suffix}`)), true, `kept day's "${name}${suffix}" survived`);
    }
  }
  for (const name of expired) {
    for (const suffix of ['', '-wal', '-shm']) {
      assert.equal(
        fs.existsSync(path.join(dir, `${name}${suffix}`)),
        false,
        `expired "${name}${suffix}" was not reclaimed`,
      );
    }
  }
  assert.deepEqual(
    fs.readdirSync(dir).sort(),
    kept.flatMap((n) => [n, `${n}-wal`, `${n}-shm`]).sort(),
    'the dir holds exactly the 3 kept file sets',
  );
});

// A pre-seal provider backup holds the PLAINTEXT provider rows and predates
// the seal, so it is not backup HISTORY — the keep-N-most-recent-days rule would keep a single
// file forever. It ages out on the same retention window instead. Both rules run in one prune.
test('The prune ages out pre-seal backups while the day rule still owns the day backups', () => {
  unsetRetention();
  const dir = freshDir();
  const names = seedEightDays(dir);
  const stale = path.join(dir, 'provider-keys-pre-seal-2026-01-01T00-00-00-000Z.db');
  const legacyStale = path.join(dir, 'brain-pre-provider-v1-2026-01-02T00-00-00-000Z.db');
  const freshName = `provider-keys-pre-seal-${new Date(Date.now() - 3600e3).toISOString().replace(/[:.]/g, '-')}.db`;
  const fresh = path.join(dir, freshName);
  for (const p of [stale, legacyStale, fresh]) {
    fs.writeFileSync(p, 'plaintext provider rows');
    fs.writeFileSync(`${p}-wal`, 'wal');
  }
  const old = (Date.now() - 30 * DAY_MS) / 1000;
  fs.utimesSync(stale, old, old);
  fs.utimesSync(legacyStale, old, old);

  brain.setBackupDir(dir, { persist: false });
  brain.setBackupRetentionDays(3);
  brain.__testing.cleanOldBackups(dir);

  for (const suffix of ['', '-wal']) {
    assert.equal(fs.existsSync(`${stale}${suffix}`), false, `an expired pre-seal backup ("${suffix || 'base'}") must go`);
    assert.equal(fs.existsSync(`${legacyStale}${suffix}`), false, `the legacy pre-seal name ages out too ("${suffix || 'base'}")`);
  }
  assert.equal(fs.existsSync(fresh), true, 'a pre-seal backup inside the window survives');
  assert.equal(fs.existsSync(`${fresh}-wal`), true, 'its sidecar survives with it');
  for (const name of names.slice(0, 5)) {
    assert.equal(fs.existsSync(path.join(dir, name)), false, `the day rule still prunes ${name}`);
  }
  for (const name of names.slice(5)) {
    assert.equal(fs.existsSync(path.join(dir, name)), true, `the day rule still keeps ${name}`);
  }
});

test('setBackupRetentionDays persists, reads back as settings, and widens the window; invalid stored values fall back to 3', () => {
  unsetRetention();
  assert.deepEqual(brain.setBackupRetentionDays(5), {
    retention_days: 5,
    default_retention_days: 3,
    min: 1,
    max: 365,
    source: 'settings',
  });
  assert.equal(brain.getKv(KEY), '5', 'the setting is stored as the string "5"');
  assert.deepEqual(brain.getBackupRetentionInfo(), {
    retention_days: 5,
    default_retention_days: 3,
    min: 1,
    max: 365,
    source: 'settings',
  });

  // A fresh 8-day fixture keeps 5 days (2026-10-04 .. 2026-10-08) under the stored window.
  const dir = freshDir();
  const names = seedEightDays(dir);
  brain.setBackupDir(dir, { persist: false });
  brain.__testing.cleanOldBackups(dir);
  assert.deepEqual(
    fs.readdirSync(dir).filter((n) => n.endsWith('.db')).sort(),
    names.slice(3).sort(),
    'exactly the 5 newest days survive',
  );

  // An unparsable/out-of-range stored value is the default, never a crash.
  brain.setKv(KEY, '0');
  assert.equal(brain.getBackupRetentionInfo().retention_days, 3, '"0" normalizes to the default');
  brain.setKv(KEY, 'abc');
  assert.equal(brain.getBackupRetentionInfo().retention_days, 3, '"abc" normalizes to the default');
});

test('GET reports the window and exactly the names the prune would delete, and deletes nothing', async () => {
  unsetRetention();
  const dir = freshDir();
  seedEightDays(dir);
  brain.setBackupDir(dir, { persist: false });
  brain.setBackupRetentionDays(3);

  const before = fs.readdirSync(dir).sort();
  const res = await callAdmin('GET');
  assert.equal(res.statusCode, 200);
  const { data } = res.json();
  assert.equal(data.retention_days, 3);
  assert.equal(data.default_retention_days, 3);
  assert.equal(data.min, 1);
  assert.equal(data.max, 365);
  assert.equal(data.source, 'settings');

  // expiring === what cleanOldBackups removes on an identical fixture.
  const pruneDir = freshDir();
  const deleted = pruneAndDiff(pruneDir, 3);
  assert.deepEqual([...data.expiring].sort(), [...deleted].sort(), 'expiring matches the prune');

  assert.deepEqual(fs.readdirSync(dir).sort(), before, 'GET never deletes a file');
});

test('PUT persists a valid value and returns the same data shape as GET', async () => {
  brain.setBackupRetentionDays(4);
  const dir = freshDir();
  seedEightDays(dir);
  brain.setBackupDir(dir, { persist: false });

  const res = await callAdmin('PUT', { retention_days: 5 });
  assert.equal(res.statusCode, 200);
  assert.equal(brain.getKv(KEY), '5', 'the write reached the setting');
  const { data } = res.json();
  assert.equal(data.retention_days, 5);
  assert.equal(data.source, 'settings');
  assert.deepEqual([...data.expiring].sort(), [...pruneAndDiff(freshDir(), 5)].sort(), 'expiring matches a 5-day prune');
});

for (const [label, body] of [['0', { retention_days: 0 }], ['{}', {}], ["'5d'", { retention_days: '5d' }]]) {
  test(`PUT rejects ${label} with 400 retention_days_invalid and writes nothing`, async () => {
    brain.setBackupRetentionDays(4);
    const res = await callAdmin('PUT', body);
    assert.equal(res.statusCode, 400);
    assert.deepEqual(res.json(), { error: 'retention_days_invalid', min: 1, max: 365 });
    assert.equal(brain.getKv(KEY), '4', 'the stored value is untouched by a rejected write');
  });
}

// --- The agent config is snapshotted beside its DB backup (lib/config-backup.js) ---
// The config is not a SQLite file, so `createBackup` pairs a `<backupName>.config.json` copy with
// the DB it wrote, and BOTH `deleteBackup` and the retention prune remove the pair together. The
// config path is injected through the module's own test seam, so nothing here reads or writes the
// real `<memda>/memda-config.json` (which is absent in a source checkout anyway).

const configBackup = require('../lib/config-backup');

/** A temp config file with known bytes; returns its path. */
function writeConfigFixture() {
  const configPath = path.join(freshDir('memda-backup-config-'), 'memda-config.json');
  fs.writeFileSync(configPath, '{"owner":{"name":"BackupFixture"}}\n');
  return configPath;
}

test('createBackup writes the DB and its paired .db.config.json; deleteBackup removes both', async () => {
  const backupDir = freshDir('memda-backup-pair-');
  const configPath = writeConfigFixture();
  configBackup._setConfigPathForTests(configPath);
  try {
    brain.setBackupDir(backupDir, { persist: false });
    const { backupName } = await brain.createBackup('t');
    const dbPath = path.join(backupDir, backupName);
    const snapshotPath = path.join(backupDir, `${backupName}.config.json`);

    assert.equal(fs.existsSync(dbPath), true, 'the DB backup landed');
    assert.equal(fs.existsSync(snapshotPath), true, 'its config snapshot landed beside it');
    assert.deepEqual(fs.readFileSync(snapshotPath), fs.readFileSync(configPath), 'identical bytes');
    assert.equal(fs.statSync(snapshotPath).mode & 0o777, 0o600, 'the snapshot is owner-only');
    assert.deepEqual(brain.listBackups().map((row) => row.name), [backupName], 'the snapshot is never inventory');

    brain.deleteBackup(backupName);
    assert.equal(fs.existsSync(dbPath), false, 'the DB backup went');
    assert.equal(fs.existsSync(snapshotPath), false, 'its config snapshot went with it');
    // createConsistentSnapshot now removes its own temp's -wal/-shm after the
    // rename — see brain-backup-temp-sweep.test.js — and the config snapshot's temp is
    // this module's own, so neither may be stranded here.
    assert.deepEqual(fs.readdirSync(backupDir).filter((n) => n.includes('config')), [], 'no config temp is stranded');
  } finally {
    configBackup._setConfigPathForTests(null);
  }
});

test('the retention prune removes each expired backup\'s config pair with its file set', () => {
  const dir = freshDir('memda-backup-prune-config-');
  const names = seedEightDays(dir);
  for (const name of names) fs.writeFileSync(path.join(dir, `${name}.config.json`), `{"for":"${name}"}`);
  brain.setBackupDir(dir, { persist: false });
  brain.setBackupRetentionDays(3);

  brain.__testing.cleanOldBackups(dir);

  const expired = names.slice(0, 5); // 2026-10-01 .. 2026-10-05
  const kept = names.slice(5);       // 2026-10-06, 07, 08
  for (const name of expired) {
    assert.equal(
      fs.existsSync(path.join(dir, `${name}.config.json`)),
      false,
      `expired "${name}" left its config pair behind`,
    );
  }
  for (const name of kept) {
    assert.equal(fs.existsSync(path.join(dir, `${name}.config.json`)), true, `kept "${name}" lost its config pair`);
  }
});
