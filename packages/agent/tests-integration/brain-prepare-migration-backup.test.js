'use strict';

// Brain.prepareMigrationBackup() — the
// async pre-migration backup agent.js awaits immediately before its synchronous
// brain.initDb(). It must be a no-op on a fresh install (no file), a no-op on a brain
// already at this code's version, and on an OLDER brain it must produce the backup the
// following initDb() then reuses — instead of initDb() holding the main thread for a
// second, synchronous VACUUM INTO copy (12-55 s on the primary, and the liveness
// heartbeat cannot fire while it runs).
//
// Fixture is built in-process (CLAUDE.md forbids committing .db files) exactly like
// tests-integration/migration-fixture-upgrade.test.js: a real brain.initDb() lands at
// the live SCHEMA_VERSION, then user_version is rewound one step so the next initDb()
// has exactly one pending migration. Never touches ~/.memda/data or ports 3456/3457.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Database = require('better-sqlite3');

let brain;
let dataDir;
const tmpDirs = [];

function mkdir(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

function backupFiles() {
  const dir = path.join(dataDir, 'backups');
  return fs.existsSync(dir) ? fs.readdirSync(dir).filter((f) => f.endsWith('.db')) : [];
}

/** Record everything the code under test writes to console while `fn` runs (the
 * runner's log is console by default — that is how it "reports" the backup). */
async function captureConsole(fn) {
  const lines = [];
  const realLog = console.log;
  const realError = console.error;
  const realWarn = console.warn;
  console.log = (...a) => lines.push(a.join(' '));
  console.error = (...a) => lines.push(a.join(' '));
  console.warn = (...a) => lines.push(a.join(' '));
  try {
    return { value: await fn(), lines };
  } finally {
    console.log = realLog;
    console.error = realError;
    console.warn = realWarn;
  }
}

test.before(() => {
  process.env.MEMDA_ALLOW_EMBEDDED_BRAIN_IN_CTM = '1';
  dataDir = mkdir('memda-prepare-backup-datadir-');
  process.env.MEMDA_DATA_DIR = dataDir;
  brain = require('../brain.js');
});

test.after(() => {
  delete process.env.MEMDA_ALLOW_EMBEDDED_BRAIN_IN_CTM;
  delete process.env.MEMDA_DATA_DIR;
  try { brain?.closeDb(true); } catch { /* expected: best-effort teardown */ }
  for (const dir of tmpDirs) {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* expected: best-effort cleanup */ }
  }
});

test('prepareMigrationBackup on a missing db path returns null and creates nothing', async () => {
  const missing = path.join(mkdir('memda-prepare-backup-missing-'), 'no-such-brain.db');
  const { value, lines } = await captureConsole(() => brain.prepareMigrationBackup(missing));
  assert.equal(value, null);
  assert.equal(fs.existsSync(missing), false, 'a missing brain must not be created');
  assert.deepEqual(lines, [], 'a fresh install is not an error and must not log one');
});

test('a brain already at SCHEMA_VERSION prepares no backup', async () => {
  const dbPath = path.join(mkdir('memda-prepare-backup-current-'), 'brain.db');
  brain.initDb(dbPath);
  brain.closeDb(true);
  assert.equal(brain.isDbOpen(), false);

  const before = backupFiles().length;
  const prepared = await brain.prepareMigrationBackup(dbPath);
  assert.equal(prepared, null, 'nothing is pending, so there is nothing to back up');
  assert.equal(backupFiles().length, before, 'no backup file may be added for an already-current brain');
});

test('an older brain prepares a backup that initDb() then reuses instead of copying again', async () => {
  const dbPath = path.join(mkdir('memda-prepare-backup-old-'), 'brain.db');
  const rewindTo = brain.SCHEMA_VERSION - 1;
  assert.ok(rewindTo > 0, 'the ladder must have a version below SCHEMA_VERSION to rewind to');

  // 1. A real, fully-migrated brain, then rewound one step: exactly one pending
  //    migration for the next initDb(), with nothing else about the shape changed.
  brain.initDb(dbPath);
  brain.closeDb(true);
  const raw = new Database(dbPath);
  raw.pragma(`user_version = ${rewindTo}`);
  raw.close();

  // 2. The async prepare, as agent.js runs it before initDb().
  const filesBefore = backupFiles();
  const { value: prepared, lines } = await captureConsole(() => brain.prepareMigrationBackup(dbPath));
  assert.ok(prepared, 'a rewound brain must produce a prepared backup');
  assert.equal(path.dirname(prepared), path.join(dataDir, 'backups'));
  assert.ok(
    path.basename(prepared).startsWith(`memda-brain-pre-v${brain.SCHEMA_VERSION}-`),
    `backup name must carry the runner name and target version, got ${path.basename(prepared)}`
  );
  assert.equal(
    lines.filter((l) => /pre-migration backup \(async\)/.test(l) && l.includes(prepared)).length,
    1,
    `the prepared path must be reported once: ${JSON.stringify(lines)}`
  );
  assert.deepEqual(
    backupFiles().filter((f) => !filesBefore.includes(f)),
    [path.basename(prepared)],
    'exactly one backup file was added before initDb()'
  );

  const before = fs.statSync(prepared);
  const copy = new Database(prepared, { readonly: true });
  const copyVersion = copy.pragma('user_version', { simple: true });
  copy.close();
  assert.equal(copyVersion, rewindTo, 'the copy is the PRE-migration state');

  // 3. The real boot entrypoint. It must reuse the prepared file, not take a second copy.
  const boot = await captureConsole(async () => brain.initDb(dbPath));
  assert.equal(brain.getDb().pragma('user_version', { simple: true }), brain.SCHEMA_VERSION);
  assert.deepEqual(
    boot.lines.filter((l) => /pre-migration backup/.test(l)),
    [],
    'initDb() must not take (or fail to take) its own backup when one was prepared'
  );

  const after = fs.statSync(prepared);
  assert.equal(after.ino, before.ino, 'the prepared file must be the same file, not a rewritten one');
  assert.equal(after.mtimeMs, before.mtimeMs, 'the prepared file must not have been written again');
  assert.equal(backupFiles().length, filesBefore.length + 1, 'still exactly one NEW backup file after initDb()');
  assert.ok(backupFiles().includes(path.basename(prepared)));
});

test('a fresh path: no backup is prepared, and initDb() creates the brain as usual', async () => {
  const dbPath = path.join(mkdir('memda-prepare-backup-fresh-'), 'brain.db');
  const before = backupFiles().length;
  assert.equal(await brain.prepareMigrationBackup(dbPath), null);
  brain.initDb(dbPath);
  assert.equal(brain.getDb().pragma('user_version', { simple: true }), brain.SCHEMA_VERSION);
  assert.equal(backupFiles().length, before, 'a fresh install adds no backup');
  brain.closeDb(true);
});

// The sensitivity check for the test above: with NO prepared backup the same rewound
// brain still gets the synchronous VACUUM INTO. Without this, the reuse assertion could
// be passing simply because nothing is observable on the boot path at all.
test('without a prepared backup, initDb() takes the synchronous one itself', async () => {
  const dbPath = path.join(mkdir('memda-prepare-backup-sync-'), 'brain.db');
  brain.initDb(dbPath);
  brain.closeDb(true);
  const raw = new Database(dbPath);
  raw.pragma(`user_version = ${brain.SCHEMA_VERSION - 1}`);
  raw.close();

  // Start from an empty backup dir: a same-second filename collision with an earlier
  // test's file would make SQLite refuse the copy, which is not what this test is about.
  const backupDir = path.join(dataDir, 'backups');
  if (fs.existsSync(backupDir)) {
    for (const entry of fs.readdirSync(backupDir)) fs.rmSync(path.join(backupDir, entry), { force: true });
  }

  const boot = await captureConsole(async () => brain.initDb(dbPath));
  assert.equal(brain.getDb().pragma('user_version', { simple: true }), brain.SCHEMA_VERSION);
  assert.deepEqual(
    boot.lines.filter((l) => /pre-migration backup/.test(l)),
    [],
    'the synchronous backup must succeed, not be skipped'
  );
  const files = backupFiles();
  assert.equal(files.length, 1, `initDb() must take its own backup: ${JSON.stringify(files)}`);
  assert.ok(files[0].startsWith(`memda-brain-pre-v${brain.SCHEMA_VERSION}-`), files[0]);
  brain.closeDb(true);
});
