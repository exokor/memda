'use strict';

// The brain backup writer's temp-file contract, in one file (the test-file-count ratchet caps
// tests-integration, so the snapshot-cancel cases live here beside their sweep cases rather than in
// a second file).
//
// The brain backup writer must never strand a destination. Memda's createBackup writes
// `.<backupName>.<pid>.tmp` in the backups dir, and the dot name is invisible to listBackups()
// and cleanOldBackups() (both filter on the non-dot `memda-brain-` prefix) — so a backup killed
// mid-flight (shutdown forces the DB closed after 1 s, terminates after 1.5 s, while a backup runs
// for minutes) stranded a large set of `-journal`/`-wal`/`-shm` sidecars and bases nobody swept.
//
// Extends this file: STALE_BACKUP_TEMP_RE now also covers the config snapshot temp
// lib/config-backup.js writes, and ensureDailyBackup sweeps
// before its today-check so a stranded temp is reclaimed on the hourly tick.
//
// Adds the snapshot-cancel cases: a cancelled daily brain backup must
// unwind IN PROCESS and delete its own dot-temp. The incident: the daily backup's db-process child
// was SIGKILLed 5 s after a cancel it never observed — the task already held an aborted AbortSignal
// (see packages/agent/lib/runtime-execution-queue.js:49) and nothing in brain.js read it — so
// createConsistentSnapshot's catch never ran and a `.memda-brain-*.db.<pid>.tmp` stranded.
// createConsistentSnapshot now aborts better-sqlite3's online backup from its progress callback.
//
// Meta-test (verified by hand for this change): drop the
// `progress` option from the getDb().backup() call in createConsistentSnapshot and
// '(mid-copy)' below fails — the copy runs to completion and the promise resolves.
//
// Real better-sqlite3 handle against temp-dir files; never ~/.memda/data, never ports 3456/3457.
//
// Tests-INTEGRATION tier (not tests/): it requires `../brain` (a real DB/initDb module) plus
// node:child_process and node_modules/better-sqlite3, which tools/classify-test-tier.js classifies as
// integration (requires-heavy-module + requires-sqlite-module + uses-child-process), and
// tools/tier-placement-lint.js fails a unit-tier file that classifies higher. The ratchet names the
// snapshot cases under tests/; the ratchet's remedy ("move to tests-integration/") is what this
// path follows.

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const Database = require('better-sqlite3');

// The stranded-temp spellings, re-declared here on purpose: the assertion is "the directory holds
// no file that LOOKS like an abandoned backup temp", so it must not import brain's private list.
const STALE_BACKUP_TEMP_RE = /^\.(?:(?:memda-brain|brain-pre-provider-v1|provider-keys-pre-seal)-.+\.db|memda-config-.+)\.(\d+)\.tmp(-journal|-wal|-shm)?$/;
const SNAPSHOT_LINE_PREFIX = '[brain] snapshot ';
const ROWS = 20000;
const BLOB_BYTES = 4096;

let brain = null;
let dataDir = '';
const scratchDirs = [];

/** A fresh backups dir per test, removed on exit. */
function freshBackupsDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-backup-set-'));
  scratchDirs.push(dir);
  return dir;
}

/** A fresh snapshot-destination dir per test, removed on exit. */
function freshDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-snapshot-cancel-'));
  scratchDirs.push(dir);
  return dir;
}

/** A pid that is certainly dead: spawnSync reaps the child before it returns. */
function deadPid() {
  const child = spawnSync(process.execPath, ['-e', ''], { stdio: 'ignore' });
  assert.equal(child.status, 0, 'fixture sanity: the probe child exits cleanly');
  assert.ok(child.pid > 0, 'fixture sanity: the probe child has a pid');
  return child.pid;
}

function write(p, contents = 'x') {
  fs.writeFileSync(p, contents);
}

function staleTempsIn(dir) {
  return fs.readdirSync(dir).filter((name) => STALE_BACKUP_TEMP_RE.test(name));
}

/** Run `fn`, collecting the `[brain] snapshot …` lines it logs and passing every other line through. */
async function captureSnapshotLines(fn) {
  const lines = [];
  const realLog = console.log;
  const realError = console.error;
  const intercept = (sink) => (...args) => {
    const text = args.map(String).join(' ');
    if (text.startsWith(SNAPSHOT_LINE_PREFIX)) lines.push(text);
    else sink(...args);
  };
  console.log = intercept(realLog);
  console.error = intercept(realError);
  try {
    return { result: await fn(), lines };
  } finally {
    console.log = realLog;
    console.error = realError;
  }
}

function pagesFrom(line) {
  const match = /\bpages=(\d+)\b/.exec(line);
  assert.ok(match, `no pages= field in "${line}"`);
  return Number(match[1]);
}

// One brain for the whole file: the sweep cases and the snapshot-cancel cases share it. The seeded
// blob table gives it >= 20 000 pages, so the snapshot cases' online copy runs for hundreds of
// 100-page batches and a cancel is always mid-copy, never a single-statement special case.
before(() => {
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-backup-brain-'));
  process.env.MEMDA_DATA_DIR = dataDir;
  process.env.MEMDA_ALLOW_EMBEDDED_BRAIN_IN_CTM = '1';
  delete require.cache[require.resolve('../brain')];
  brain = require('../brain');
  brain.initDb(path.join(dataDir, 'brain.db'));
  const blob = Buffer.alloc(BLOB_BYTES, 0x61);
  const handle = brain.getDb();
  handle.exec('CREATE TABLE wp1_blob_pages (id INTEGER PRIMARY KEY, payload BLOB NOT NULL)');
  const insert = handle.prepare('INSERT INTO wp1_blob_pages (id, payload) VALUES (?, ?)');
  handle.transaction(() => { for (let i = 0; i < ROWS; i += 1) insert.run(i, blob); })();
  const pages = handle.pragma('page_count', { simple: true });
  assert.ok(pages >= 20000, `fixture sanity: the temp brain needs >= 20 000 pages, got ${pages}`);
});

after(() => {
  try { if (brain) brain.closeDb(true); } catch { /* expected: the file's own teardown must not mask a test failure */ }
  delete require.cache[require.resolve('../brain')];
  delete process.env.MEMDA_DATA_DIR;
  delete process.env.MEMDA_ALLOW_EMBEDDED_BRAIN_IN_CTM;
  for (const dir of scratchDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
  fs.rmSync(dataDir, { recursive: true, force: true });
});

test('a throwing backup write leaves none of the temp file set behind', async () => {
  const backupDir = freshBackupsDir();
  brain.setBackupDir(backupDir, { persist: false });

  const handle = brain.getDb();
  const originalBackup = handle.backup;
  const planted = [];
  handle.backup = async (dest) => {
    // Exactly what an interrupted better-sqlite3 online backup leaves: a partial base plus
    // the sidecars of the copy transaction.
    for (const p of [dest, `${dest}-journal`, `${dest}-wal`]) {
      write(p, 'partial');
      planted.push(p);
    }
    throw new Error('injected backup failure');
  };

  try {
    await assert.rejects(brain.createBackup('boom'), /injected backup failure/);
  } finally {
    handle.backup = originalBackup;
  }

  assert.equal(planted.length, 3, 'fixture sanity: the stub wrote base + -journal + -wal');
  const tmpBase = planted[0];
  for (const suffix of ['', '-journal', '-wal', '-shm']) {
    assert.equal(
      fs.existsSync(`${tmpBase}${suffix}`),
      false,
      `the temp file set member "${suffix || 'base'}" survived a failed backup`,
    );
  }
  assert.deepEqual(fs.readdirSync(backupDir), [], 'the backups dir is left with no dot-temp at all');
  assert.deepEqual(brain.listBackups(), [], 'a failed backup is not listed');
});

test('createBackup sweeps a dead-pid dot-temp set, keeps a live-pid one, still writes its backup', async () => {
  const backupDir = freshBackupsDir();
  brain.setBackupDir(backupDir, { persist: false });

  const dead = deadPid();
  const live = process.ppid; // alive for the whole test (EPERM-safe: _isProcessAliveByPid counts EPERM as alive)
  assert.notEqual(dead, live, 'fixture sanity: the dead pid is not the live parent pid');

  const deadName = `.memda-brain-2026-01-01T00-00-00-manual.db.${dead}.tmp`;
  const liveName = `.memda-brain-2026-01-02T00-00-00-manual.db.${live}.tmp`;
  const deadSet = [deadName, `${deadName}-journal`, `${deadName}-wal`, `${deadName}-shm`];
  const liveSet = [liveName, `${liveName}-wal`];
  // Must be left alone: a real (non-dot) backup name, and a dot file that is not a backup temp.
  const keptReal = 'memda-brain-2026-01-03T00-00-00-manual.db';
  const keptOther = '.not-a-backup-temp';
  for (const name of [...deadSet, ...liveSet, keptReal, keptOther]) write(path.join(backupDir, name));

  const created = await brain.createBackup('sweep');

  for (const name of deadSet) {
    assert.equal(fs.existsSync(path.join(backupDir, name)), false, `dead-pid temp ${name} was not reclaimed`);
  }
  for (const name of liveSet) {
    assert.equal(fs.existsSync(path.join(backupDir, name)), true, `live-pid temp ${name} must be left alone`);
  }
  assert.equal(fs.existsSync(path.join(backupDir, keptReal)), true, 'a real backup name is never touched');
  assert.equal(fs.existsSync(path.join(backupDir, keptOther)), true, 'a non-matching dot file is never touched');
  assert.equal(fs.existsSync(created.backupPath), true, 'the new backup was still produced');
  assert.ok(
    brain.listBackups().some((backup) => backup.name === created.backupName),
    'the new backup is listed',
  );
});

test('(keepPath): the sweep spares the live tmpPath it is handed and reclaims this pid\'s stale ones', () => {
  const backupDir = freshBackupsDir();
  const keepName = `.memda-brain-2026-01-04T00-00-00-manual.db.${process.pid}.tmp`;
  // A previous run of THIS process that threw past its catch: same pid, not the live tmpPath.
  const staleName = `.memda-brain-2026-01-05T00-00-00-manual.db.${process.pid}.tmp-wal`;
  write(path.join(backupDir, keepName));
  write(path.join(backupDir, staleName));

  const removed = brain.sweepStaleBackupTemps(backupDir, { keepPath: path.join(backupDir, keepName) });

  assert.equal(removed, 1, 'only the stale temp of this pid is removed');
  assert.equal(fs.existsSync(path.join(backupDir, keepName)), true, "this call's own tmpPath survives");
  assert.equal(fs.existsSync(path.join(backupDir, staleName)), false, 'a stale temp of this pid is reclaimed');
});

// The same ownership rule has to cover every dot-temp spelling the writers
// have used. The pre-seal provider temps matter most — they hold the PLAINTEXT provider keys
// (observed stranded at 0644), so a dead owner's set must never survive a sweep.
test('(prefixes): every dot-temp spelling is reclaimed; no non-dot name is ever touched', () => {
  const backupDir = freshBackupsDir();
  const dead = deadPid();
  const live = process.ppid;
  // The legacy daily-backup prefix, joined to its dot the way brain.js's regex lists it.
  const legacy = `.${'memda-brain'}-2026-01-02T00-00-00-manual.db.${dead}`;
  const deadTemps = [
    `.memda-brain-2026-01-01T00-00-00-manual.db.${dead}.tmp`,
    `${legacy}.tmp`,
    `${legacy}.tmp-shm`,
    `${legacy}.tmp-wal`,
    `.brain-pre-provider-v1-2026-01-03T00-00-00-000Z.db.${dead}.tmp`,
    `.brain-pre-provider-v1-2026-01-03T00-00-00-000Z.db.${dead}.tmp-journal`,
    `.provider-keys-pre-seal-2026-01-04T00-00-00-000Z.db.${dead}.tmp`,
    `.provider-keys-pre-seal-2026-01-04T00-00-00-000Z.db.${dead}.tmp-wal`,
  ];
  const keptNames = [
    // A live peer may still be writing its temp.
    `.provider-keys-pre-seal-2026-01-05T00-00-00-000Z.db.${live}.tmp`,
    `.brain-pre-provider-v1-2026-01-05T00-00-00-000Z.db.${live}.tmp`,
    // Non-dot names are finals, never temps: the pre-seal backups listBackups/cleanOldBackups own,
    // and anything that is simply not a dot-temp.
    'brain-pre-provider-v1-2026-01-03T00-00-00-000Z.db',
    'provider-keys-pre-seal-2026-01-04T00-00-00-000Z.db',
    'memda-brain-2026-01-01T00-00-00-manual.db',
    '.not-a-backup-temp',
    '.provider-keys-pre-seal-nottmp',
  ];
  for (const name of [...deadTemps, ...keptNames]) write(path.join(backupDir, name));

  const removed = brain.sweepStaleBackupTemps(backupDir, {});

  assert.equal(removed, deadTemps.length, 'every dead-pid dot-temp of every spelling is reclaimed');
  for (const name of deadTemps) {
    assert.equal(fs.existsSync(path.join(backupDir, name)), false, `${name} was not reclaimed`);
  }
  for (const name of keptNames) {
    assert.equal(fs.existsSync(path.join(backupDir, name)), true, `${name} must be left alone`);
  }
});

// The sweep reclaims EVERY dot-temp carrying this process's pid, so on its own it is a hazard for
// its own process: two overlapping createBackup calls (ensureDailyBackup + a prompt-purge or manual
// backup) would have the second call unlink the first call's in-flight temp. better-sqlite3 keeps
// copying into the unlinked inode and the first backup then fails at its rename — with its bytes
// sitting in deleted space nobody can see. _inFlightBackupTemps is what makes that impossible.
test('(overlap): a second createBackup never unlinks the first call\'s in-flight temp', async () => {
  const backupDir = freshBackupsDir();
  brain.setBackupDir(backupDir, { persist: false });

  const handle = brain.getDb();
  const originalBackup = handle.backup;
  let releaseFirst;
  const firstReleased = new Promise((resolve) => { releaseFirst = resolve; });
  let markFirstInFlight;
  const firstInFlight = new Promise((resolve) => { markFirstInFlight = resolve; });
  let firstTmp = null;
  let calls = 0;

  handle.backup = async function (dest, ...rest) {
    calls += 1;
    if (calls === 1) {
      // Backup A, mid-flight: a partial temp set in the dir, the write still in progress.
      firstTmp = dest;
      for (const p of [dest, `${dest}-journal`, `${dest}-wal`]) write(p, 'partial');
      markFirstInFlight();
      await firstReleased;
      // A resumes: clear its own plant so its real write produces a genuine db, as it would.
      for (const p of [dest, `${dest}-journal`, `${dest}-wal`]) fs.rmSync(p, { force: true });
    }
    return originalBackup.call(handle, dest, ...rest);
  };

  let first = null;
  try {
    first = brain.createBackup('overlap-a');
    await firstInFlight;
    assert.equal(typeof firstTmp, 'string', 'fixture sanity: backup A is in flight on its tmpPath');

    // B runs to completion while A is still pending. B's own pre-write sweep is the hazard.
    const second = await brain.createBackup('overlap-b');

    for (const suffix of ['', '-journal', '-wal']) {
      assert.equal(
        fs.existsSync(`${firstTmp}${suffix}`),
        true,
        `the in-flight temp member "${suffix || 'base'}" of backup A was unlinked by the overlapping backup`,
      );
    }

    releaseFirst();
    const firstResult = await first;
    assert.equal(fs.existsSync(firstResult.backupPath), true, 'backup A still produced its backup');
    assert.equal(fs.existsSync(second.backupPath), true, 'backup B produced its backup');
    assert.deepEqual(
      brain.listBackups().map((backup) => backup.name).sort(),
      [firstResult.backupName, second.backupName].sort(),
      'both overlapping backups are listed',
    );
    assert.equal(fs.existsSync(firstTmp), false, "A's temp was renamed away, not left behind");

    // The registration must not outlive the call: a leftover of the same base is stale again.
    write(`${firstTmp}-shm`);
    assert.ok(brain.sweepStaleBackupTemps(backupDir, { keepPath: null }) >= 1, 'a later sweep still reclaims');
    assert.equal(fs.existsSync(`${firstTmp}-shm`), false, "A's base is reclaimable again once A has finished");
  } finally {
    releaseFirst(); // idempotent: never leave A pending on a failed assertion
    handle.backup = originalBackup;
    if (first) await first.catch(() => {});
  }
});

// The snapshot's own temp is pre-created 0600, and quick_check's readonly open
// of the WAL-mode copy creates `<tmp>-shm`/`<tmp>-wal` — which the rename of the base alone used
// to strand under the old temp name (a snapshot of a brain may hold plaintext provider keys).
test('A successful snapshot leaves no dot-temp sidecar and is 0600', async () => {
  const backupDir = freshBackupsDir();
  brain.setBackupDir(backupDir, { persist: false });

  const created = await brain.createBackup('hygiene');

  assert.equal(fs.existsSync(created.backupPath), true, 'the backup landed');
  assert.equal(fs.statSync(created.backupPath).mode & 0o777, 0o600, 'the snapshot must be 0600');
  assert.deepEqual(
    fs.readdirSync(backupDir).filter((name) => name.startsWith('.')),
    [],
    "quick_check's readonly open left <tmp>-shm/-wal under the old temp name",
  );
});

test('deleteBackup removes the base together with its -wal and -shm', async () => {  const backupDir = freshBackupsDir();
  brain.setBackupDir(backupDir, { persist: false });

  const created = await brain.createBackup('doomed');
  const base = path.join(backupDir, created.backupName);
  assert.equal(fs.existsSync(base), true, 'fixture sanity: the backup exists');
  write(`${base}-wal`);
  write(`${base}-shm`);
  write(`${base}-journal`);

  brain.deleteBackup(created.backupName);

  for (const suffix of ['', '-journal', '-wal', '-shm']) {
    assert.equal(fs.existsSync(`${base}${suffix}`), false, `"${suffix || 'base'}" survived deleteBackup`);
  }
  assert.equal(
    brain.listBackups().some((backup) => backup.name === created.backupName),
    false,
    'the deleted backup is not listed',
  );
});

// The sweep must cover every dot-temp spelling, not just the current one —
// `.memda-brain-<ts>-<label>.db.<pid>.tmp` (createConsistentSnapshot) and the config snapshot
// temp lib/config-backup.js:49 writes
// (`.memda-config-<backupName>.config.json.<pid>.tmp`) — each with its -journal/-wal/-shm
// sidecars. A dead pid's set is garbage; a live pid's is left alone. isProcessAlive is injected
// so the test does not depend on real pids for the "dead" side.
test('every dot-temp spelling is reclaimed for a dead pid and kept for a live one', () => {
  const backupDir = freshBackupsDir();
  const dead = 987001;
  const live = 987002;
  const deadNames = [
    `.memda-brain-2026-03-01T00-00-00-daily.db.${dead}.tmp`,
    `.memda-brain-2026-03-01T00-00-00-daily.db.${dead}.tmp-journal`,
    `.memda-brain-2026-03-01T01-00-00-daily.db.${dead}.tmp-shm`,
    `.memda-config-memda-brain-2026-03-01T00-00-00-daily.db.config.json.${dead}.tmp`,
    `.memda-config-memda-brain-2026-03-01T00-00-00-daily.db.config.json.${dead}.tmp-wal`,
  ];
  const liveNames = [
    `.memda-brain-2026-03-02T00-00-00-daily.db.${live}.tmp`,
    `.memda-brain-2026-03-02T00-00-00-daily.db.${live}.tmp-wal`,
    `.memda-config-memda-brain-2026-03-02T00-00-00-daily.db.config.json.${live}.tmp`,
  ];
  const keptNames = [
    'memda-brain-2026-03-03T00-00-00-manual.db', // a real backup name is never touched
    'memda-brain-2026-03-03T00-00-00-manual.db.config.json', // nor the config pair beside it
    '.memda-brain-not-a-temp.db', // a dot name that is not a temp spelling
    '.memda-config-not-a-temp', // a config dot name with no pid/tmp tail
  ];
  for (const name of [...deadNames, ...liveNames, ...keptNames]) write(path.join(backupDir, name));

  const removed = brain.sweepStaleBackupTemps(backupDir, { isProcessAlive: (pid) => pid === live });

  assert.equal(removed, deadNames.length, 'every dead-pid member of every spelling is reclaimed');
  for (const name of deadNames) {
    assert.equal(fs.existsSync(path.join(backupDir, name)), false, `dead-pid temp ${name} was not reclaimed`);
  }
  for (const name of [...liveNames, ...keptNames]) {
    assert.equal(fs.existsSync(path.join(backupDir, name)), true, `"${name}" must never be removed`);
  }
});

// The sweep runs FIRST in ensureDailyBackup, before the today-check, so the
// hourly idempotent tick reclaims a stranded temp even when today's backup already exists and
// nothing is written.
test('ensureDailyBackup sweeps a dead-pid temp even when today\'s daily backup exists', async () => {
  const backupDir = freshBackupsDir();
  brain.setBackupDir(backupDir, { persist: false });
  const today = new Date().toISOString().slice(0, 10);
  const todayName = `memda-brain-${today}T00-00-00-daily.db`;
  const dead = deadPid();
  const stranded = `.memda-brain-${today}T00-00-00-daily.db.${dead}.tmp`;
  write(path.join(backupDir, todayName));
  write(path.join(backupDir, stranded));
  write(path.join(backupDir, `${stranded}-wal`));

  const result = await brain.ensureDailyBackup();

  assert.deepEqual(result, { created: false }, "today's backup still short-circuits creation");
  assert.equal(fs.existsSync(path.join(backupDir, stranded)), false, 'the stranded temp is reclaimed');
  assert.equal(fs.existsSync(path.join(backupDir, `${stranded}-wal`)), false, 'its sidecar goes with it');
  assert.equal(fs.existsSync(path.join(backupDir, todayName)), true, "today's backup is untouched");
});

test('(mid-copy): aborting mid-copy rejects MEMDA_BACKUP_CANCELLED and leaves no temp behind', async () => {
  const dir = freshDir();
  const dest = path.join(dir, 'memda-brain-2026-01-01T00-00-00-daily.db');
  const controller = new AbortController();

  const { lines } = await captureSnapshotLines(() => {
    const pending = brain.createConsistentSnapshot(dest, { signal: controller.signal });
    // Scheduled right after the call: the backup's first page batch has run, so the abort is
    // observed from INSIDE the copy and the throw unwinds the await.
    setImmediate(() => controller.abort());
    return assert.rejects(pending, (err) => err.code === 'MEMDA_BACKUP_CANCELLED');
  });

  assert.equal(fs.existsSync(dest), false, 'a cancelled snapshot never appears at its destination');
  assert.deepEqual(staleTempsIn(dir), [], 'the cancelled snapshot left a dot-temp (or a sidecar) behind');
  assert.equal(lines.length, 1, 'exactly one [brain] snapshot line per call');
  assert.match(lines[0], /outcome=cancelled$/);
  assert.ok(
    pagesFrom(lines[0]) >= ROWS,
    `the abort was observed inside the copy, not before it started: ${lines[0]}`,
  );
});

test('(pre-aborted): a signal already aborted never starts the copy', async () => {
  const dir = freshDir();
  const dest = path.join(dir, 'memda-brain-2026-01-02T00-00-00-daily.db');
  const controller = new AbortController();
  controller.abort();

  const { lines } = await captureSnapshotLines(() =>
    assert.rejects(
      brain.createConsistentSnapshot(dest, { signal: controller.signal }),
      (err) => err.code === 'MEMDA_BACKUP_CANCELLED',
    ));

  assert.equal(fs.existsSync(dest), false);
  assert.deepEqual(staleTempsIn(dir), []);
  assert.equal(lines.length, 1);
  assert.match(lines[0], /outcome=cancelled$/);
});

test('without a signal the snapshot is produced and passes quick_check', async () => {
  const dir = freshDir();
  const dest = path.join(dir, 'memda-brain-2026-01-03T00-00-00-manual.db');

  const { result, lines } = await captureSnapshotLines(() => brain.createConsistentSnapshot(dest));

  assert.deepEqual(result, { path: dest });
  assert.equal(fs.existsSync(dest), true, 'the snapshot was renamed into place');
  // The rename moves the BASE only, so the destination's WAL sidecars — under this process's tmp
  // names — are left behind. They are
  // the sweep's job, and they must never be anything else.
  const residue = staleTempsIn(dir);
  assert.ok(
    residue.every((name) => name.endsWith('.tmp-wal') || name.endsWith('.tmp-shm')),
    `a completed snapshot may only leave its WAL sidecars behind, found: ${residue}`,
  );
  assert.equal(brain.sweepStaleBackupTemps(dir), residue.length, 'the next sweep reclaims that residue');
  assert.deepEqual(staleTempsIn(dir), [], 'nothing stranded survives a sweep');
  assert.equal(lines.length, 1);
  assert.match(lines[0], /outcome=ok$/);
  assert.ok(pagesFrom(lines[0]) >= ROWS, `the copy covered the seeded pages: ${lines[0]}`);

  const copy = new Database(dest, { readonly: true, fileMustExist: true });
  try {
    assert.equal(copy.pragma('quick_check', { simple: true }), 'ok');
    assert.equal(copy.prepare('SELECT COUNT(*) AS n FROM wp1_blob_pages').get().n, ROWS);
  } finally {
    copy.close();
  }
});

test('(error): a snapshot that fails for another reason logs exactly one outcome=error line', async () => {
  const dir = freshDir();
  const dest = path.join(dir, 'memda-brain-2026-01-04T00-00-00-manual.db');
  const handle = brain.getDb();
  const originalBackup = handle.backup;
  handle.backup = async () => { throw new Error('injected backup failure'); };

  try {
    const { lines } = await captureSnapshotLines(() =>
      assert.rejects(brain.createConsistentSnapshot(dest), /injected backup failure/));

    assert.equal(lines.length, 1, 'exactly one [brain] snapshot line per call');
    assert.match(lines[0], /outcome=error$/);
    assert.deepEqual(staleTempsIn(dir), [], 'a failed snapshot leaves no dot-temp behind');
  } finally {
    handle.backup = originalBackup;
  }
});

test('createBackup forwards the signal to its snapshot', async () => {
  const backupDir = freshDir();
  brain.setBackupDir(backupDir, { persist: false });
  const controller = new AbortController();

  const { lines } = await captureSnapshotLines(() => {
    const pending = brain.createBackup('cancelled', { signal: controller.signal });
    setImmediate(() => controller.abort());
    return assert.rejects(pending, (err) => err.code === 'MEMDA_BACKUP_CANCELLED');
  });

  assert.deepEqual(staleTempsIn(backupDir), [], 'the cancelled backup left a dot-temp behind');
  assert.deepEqual(brain.listBackups(), [], 'a cancelled backup is not inventory');
  assert.equal(lines.filter((line) => line.endsWith('outcome=cancelled')).length, 1);
});
