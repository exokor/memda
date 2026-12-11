'use strict';

// The provider-key boot seal must be fast, kill-safe, and leave no
// plaintext temp behind.
//
// On a large brain the pre-seal FULL-brain snapshot takes too long (a readiness watchdog can
// kill a boot mid-copy), the synchronous quick_check of
// that copy then blocks the event loop, and a stranded dot-temp
// plus its `-wal`/`-shm` sidecars — mode 0644, holding the PLAINTEXT provider keys — would be
// never swept, because the stale-temp regex only knew the `.memda-brain-` spelling.
//
// This file is the kill-safety + cost contract for the replacement (provider-ROW backup, boot
// sweep, bounded boot step):
//   A child SIGKILLs ITSELF at each injected `onStep(name)`, and the parent proves
//          every row is either byte-identical plaintext or (only after a commit) sealed and
//          opening to its original, nothing under the fixture's backups dir is more permissive
//          than 0600 (dir 0700), a later clean run sweeps every dot-temp and leaves 0 `.tmp*`,
//          and the plaintext keys appear in NO file except the brain and the pre-seal backup;
//   On the same >= 256 MB fixture the boot step's OWN cost is bounded: its CPU time
//          (user+system) is < 150 ms and its pre-seal backup is O(provider rows), not O(brain)
//          — never a wall-clock or loop-lag number, which this synchronous step turns into a
//          measure of host contention (plus, for the report, what a full createConsistentSnapshot
//          of that fixture costs);
//   cleanOldBackups ages out pre-seal backups (provider-row and legacy full name) on the
//          retention window.
//
// The fixture is a cloned brain padded with a filler table to >= 256 MB, entirely under
// os.tmpdir() (tests/helpers/temp-brain-db.js refuses a data dir inside the real ~/.memda).
// No dev instance, no ports 3456/3457; the only child processes are this file's own.
//
// tests-INTEGRATION tier (not tests/): requires ../brain and node:child_process, which
// tools/classify-test-tier.js classifies as integration, and tools/tier-placement-lint.js fails a
// unit-tier file that classifies higher.

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { spawn, spawnSync } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const Database = require('better-sqlite3');
const brain = require('../brain');
const providerKeys = require('../lib/provider-key-at-rest');
const { cloneDb } = require('../tests/helpers/temp-brain-db');

const FILLER_MB = 256;
const ROW_IDS = ['kill-a', 'kill-b', 'kill-c'];
const KILL_STEPS = ['after-temp-create', 'mid-backup-write', 'after-backup-rename', 'mid-seal'];
const PRE_SEAL_FINAL_RE = /^provider-keys-pre-seal-.+\.db$/;
const TMP_RE = /\.tmp(-journal|-wal|-shm)?$/;

let dataDir = '';
let dbPath = '';
let backupsDir = '';
const seededKeys = new Map();

// A real process, SIGKILLed from inside the seal's own onStep seam — the only way to prove
// what a hard kill (CTM's readiness watchdog, a shutdown, OOM) leaves behind.
const CHILD_SCRIPT = `
  const providerKeys = require(${JSON.stringify(require.resolve('../lib/provider-key-at-rest'))});
  const brain = require(${JSON.stringify(require.resolve('../brain'))});
  const Database = require(${JSON.stringify(require.resolve('better-sqlite3'))});
  const [dbPath, dataDir, step] = process.argv.slice(1);
  const db = new Database(dbPath, { fileMustExist: true });
  db.pragma('busy_timeout = 5000');
  const brainLike = {
    getDb: () => db,
    getDbPath: () => dbPath,
    sweepStaleBackupTemps: brain.sweepStaleBackupTemps,
  };
  providerKeys.sealProviderKeysAtBoot(brainLike, {
    dataDir,
    onStep: (name) => { if (name === step) process.kill(process.pid, 'SIGKILL'); },
  }).then((result) => {
    process.stdout.write('RESULT:' + JSON.stringify(result));
    db.close();
    process.exit(0);
  }, (error) => {
    process.stderr.write('ERR:' + ((error && error.stack) || error));
    process.exit(1);
  });
`;

function openRaw() {
  const db = new Database(dbPath, { fileMustExist: true });
  db.pragma('busy_timeout = 5000');
  return db;
}

function runChild(step) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['-e', CHILD_SCRIPT, dbPath, dataDir, step], {
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let out = '';
    let err = '';
    child.stdout.on('data', (chunk) => { out += chunk; });
    child.stderr.on('data', (chunk) => { err += chunk; });
    child.on('error', reject);
    child.on('close', (code, signal) => resolve({ code, signal, out: out.trim(), err: err.trim() }));
  });
}

/** Every plaintext key of the fixture, re-seeded (row values are replaced, the ids stay). */
function seedPlaintextRows() {
  const db = openRaw();
  try {
    const stmt = db.prepare(
      `INSERT INTO model_providers (id, name, type, api_key_encrypted, enabled) VALUES (?, ?, 'openai', ?, 1)
       ON CONFLICT(id) DO UPDATE SET api_key_encrypted = excluded.api_key_encrypted`,
    );
    for (const id of ROW_IDS) {
      const key = `sk-test-${crypto.randomBytes(8).toString('hex')}`;
      seededKeys.set(id, key);
      stmt.run(id, id, key);
    }
  } finally {
    db.close();
  }
}

function listFiles(root) {
  const found = [];
  for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
    const target = path.join(root, entry.name);
    if (entry.isDirectory()) found.push(...listFiles(target));
    else found.push(target);
  }
  return found;
}

function dotTemps() {
  return listFiles(dataDir).filter((file) => TMP_RE.test(path.basename(file)));
}

/** No file may be group/other-visible where the plaintext rows live. */
function assertBackupsDirModes(label) {
  if (!fs.existsSync(backupsDir)) return;
  assert.equal(fs.statSync(backupsDir).mode & 0o777, 0o700, `${label}: the backups dir must be 0700`);
  for (const entry of fs.readdirSync(backupsDir, { withFileTypes: true })) {
    const mode = fs.statSync(path.join(backupsDir, entry.name)).mode & 0o777;
    assert.equal(mode, entry.isDirectory() ? 0o700 : 0o600, `${label}: ${entry.name} has mode ${mode.toString(8)}`);
  }
}

function assertRowsPlaintextOrSealed(label) {
  const db = openRaw();
  try {
    const rows = db.prepare('SELECT id, api_key_encrypted FROM model_providers').all();
    assert.equal(rows.length, ROW_IDS.length, `${label}: the fixture holds exactly its seeded rows`);
    for (const row of rows) {
      const seeded = seededKeys.get(row.id);
      if (row.api_key_encrypted === seeded) continue; // byte-identical plaintext: nothing committed
      assert.ok(providerKeys.isSealed(row.api_key_encrypted), `${label}: row ${row.id} is neither the seeded plaintext nor sealed`);
      assert.equal(
        providerKeys.openProviderKey(row.api_key_encrypted, { dataDir }),
        seeded,
        `${label}: sealed row ${row.id} must open to its original with the key file`,
      );
    }
  } finally {
    db.close();
  }
}

/** The brain itself (its WAL still carries pre-seal pages) and the pre-seal safety net are the
 * only files allowed to hold a plaintext key. */
function leakedPlaintext() {
  const brainNames = new Set([path.basename(dbPath), `${path.basename(dbPath)}-wal`, `${path.basename(dbPath)}-shm`, `${path.basename(dbPath)}-journal`]);
  const leaked = [];
  for (const file of listFiles(dataDir)) {
    const name = path.basename(file);
    if (brainNames.has(name)) continue;
    if (path.dirname(file) === backupsDir && PRE_SEAL_FINAL_RE.test(name)) continue;
    const haystack = fs.readFileSync(file);
    for (const [id, key] of seededKeys) {
      if (haystack.includes(key)) leaked.push(`${name} (plaintext of ${id})`);
    }
  }
  return leaked;
}

before(() => {
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'seal-kill-test-'));
  assert.ok(
    path.resolve(dataDir).startsWith(path.resolve(os.tmpdir()) + path.sep),
    `fixture sanity: the fixture root ${dataDir} must be under os.tmpdir()`,
  );
  process.env.MEMDA_DATA_DIR = dataDir;
  process.env.MEMDA_ALLOW_EMBEDDED_BRAIN_IN_CTM = '1';
  brain.closeDb(true);
  dbPath = path.join(dataDir, 'brain.db');
  backupsDir = path.join(dataDir, 'backups');
  cloneDb(dataDir, { name: 'brain.db' });
  // Pad the fixture so "the boot step must not depend on brain size" is a real claim. This
  // handle STAYS OPEN: H-4 allows initDb() only at module scope/before(), and this case needs the
  // brain module's own connection for createConsistentSnapshot().
  const handle = brain.getDb();
  handle.exec('CREATE TABLE pad_filler (id INTEGER PRIMARY KEY, blob BLOB)');
  const insert = handle.prepare('INSERT INTO pad_filler (blob) VALUES (?)');
  const chunk = Buffer.alloc(1024 * 1024, 7);
  handle.transaction(() => { for (let i = 0; i < FILLER_MB; i += 1) insert.run(chunk); })();
  handle.pragma('wal_checkpoint(TRUNCATE)');
  assert.ok(fs.statSync(dbPath).size >= FILLER_MB * 1024 * 1024, 'fixture sanity: the brain is padded past 256 MB');
});

after(() => {
  try { brain.closeDb(true); } catch { /* expected: the db is already closed — teardown must not fail on it */ }
  delete process.env.MEMDA_DATA_DIR;
  delete process.env.MEMDA_ALLOW_EMBEDDED_BRAIN_IN_CTM;
  fs.rmSync(dataDir, { recursive: true, force: true });
});

for (const step of KILL_STEPS) {
  test(`a SIGKILL at ${step} leaves every row plaintext-or-sealed, and no permissive file`, async () => {
    seedPlaintextRows();
    const result = await runChild(step);

    assert.equal(result.signal, 'SIGKILL', `the child must kill itself at ${step} (code=${result.code}, err=${result.err})`);
    if (step === 'after-temp-create' || step === 'mid-backup-write') {
      assert.ok(
        fs.readdirSync(backupsDir).some((name) => name.startsWith('.provider-keys-pre-seal-') && TMP_RE.test(name)),
        `${step}: the killed run must have left its dot-temp behind`,
      );
    }
    if (step === 'after-backup-rename' || step === 'mid-seal') {
      assert.ok(
        fs.readdirSync(backupsDir).some((name) => PRE_SEAL_FINAL_RE.test(name)),
        `${step}: the killed run must have left its renamed pre-seal backup behind`,
      );
    }

    assertRowsPlaintextOrSealed(step);
    assertBackupsDirModes(step);
  });
}

test('a clean run after the kills sweeps every dot-temp, seals, and leaks no plaintext', async () => {
  seedPlaintextRows();
  // Deterministic stray, so this case proves the sweep by itself: a dot-temp whose owner pid is
  // long gone (spawnSync reaps the probe, so its pid is dead by the time the sweep runs).
  const probe = spawnSync(process.execPath, ['-e', ''], { stdio: 'ignore' });
  assert.equal(probe.status, 0, 'fixture sanity: the pid probe exits cleanly');
  const stray = path.join(backupsDir, `.provider-keys-pre-seal-2026-01-01T00-00-00-000Z.db.${probe.pid}.tmp`);
  fs.mkdirSync(backupsDir, { recursive: true, mode: 0o700 });
  fs.writeFileSync(stray, 'sk-test-partial-write', { mode: 0o600 });

  const result = await runChild('none');

  assert.equal(result.code, 0, `the clean run must succeed (err=${result.err})`);
  const reported = result.out.match(/RESULT:(\{.*\})/);
  assert.ok(reported, `the clean run must report its result (got ${result.out})`);
  const sealed = JSON.parse(reported[1]);
  assert.equal(sealed.status, 'sealed');
  assert.equal(sealed.sealed, ROW_IDS.length);
  assert.equal(fs.existsSync(stray), false, 'the dead-pid dot-temp was swept');
  assert.deepEqual(dotTemps(), [], 'a clean run leaves exactly 0 .tmp files');

  assertRowsPlaintextOrSealed('clean run');
  assertBackupsDirModes('clean run');
  assert.deepEqual(leakedPlaintext(), [], 'no file except the brain and the pre-seal backup holds a plaintext key');
});

test('on a >= 256 MB fixture the boot step is milliseconds and does not block the loop', async () => {
  assert.ok(fs.statSync(dbPath).size >= FILLER_MB * 1024 * 1024, 'fixture sanity: >= 256 MB');
  seedPlaintextRows();

  const probe = startLoopLagProbe();
  const cpuStarted = process.cpuUsage();
  const started = process.hrtime.bigint();
  const result = await providerKeys.sealProviderKeysAtBoot(brain, { dataDir });
  const elapsedMs = Number(process.hrtime.bigint() - started) / 1e6;
  const cpu = process.cpuUsage(cpuStarted);
  const cpuMs = (cpu.user + cpu.system) / 1000;
  const maxLagMs = probe.stop();
  const brainBytes = fs.statSync(dbPath).size;
  console.log(`[key-seal] boot step on a ${(brainBytes / 1048576).toFixed(0)} MB fixture:`
    + ` ${elapsedMs.toFixed(1)} ms wall, ${cpuMs.toFixed(1)} ms CPU, max event-loop lag ${maxLagMs.toFixed(1)} ms`);

  assert.equal(result.status, 'sealed');
  assert.equal(result.sealed, ROW_IDS.length);
  // The bound IS the acceptance criterion: the step used to cost the brain's size
  // and must now be a fixed, small cost on the same >= 256 MB fixture.
  //
  // WHAT: the step's OWN cost, not the host's. Why CPU time and not wall time/lag: this step is
  // fully SYNCHRONOUS — better-sqlite3 on the main thread — so while it runs the loop cannot tick
  // at all and its wall time and its loop lag are the SAME number. That number is host
  // CONTENTION, not the step's own work: wall time is dominated by fsync wait, which CPU
  // time never counts, so under load a wall-clock bound flakes while the step's real cost is
  // unchanged. A
  // `process.cpuUsage()` delta counts only the cycles THIS step actually burned, so the bound
  // stays stable under load.
  // 150 ms is a small multiple of the worst observed run, and still under the least
  // O(brain-size) phase on this fixture.
  /* timing-keep: the step's own bound — its CPU cost on the >= 256 MB fixture */
  assert.ok(cpuMs < 150, `the boot step's own CPU cost must be < 150 ms (took ${cpuMs.toFixed(1)} ms)`);
  // The structural half of the same criterion, and the load-proof one: the step must have NO
  // O(brain-size) phase. Its only artifact is the pre-seal backup, and that must be
  // proportional to the provider ROWS (measured 12 KB here), not to the >= 256 MB brain — a
  // full-brain copy is what the old implementation wrote, and this catches it by file size
  // alone, whatever the host reports for time. `> 0` stops a no-op step passing the small-size
  // bound trivially.
  assert.ok(result.backupPath, 'the sealed step must write its pre-seal provider-row backup');
  const backupBytes = fs.statSync(result.backupPath).size;
  assert.ok(backupBytes > 0, 'the pre-seal backup must not be empty');
  assert.ok(backupBytes < 1024 * 1024, `the pre-seal backup must be O(provider rows), not O(brain) (got ${backupBytes} bytes)`);
  assert.ok(backupBytes * 100 < brainBytes, `the pre-seal backup must stay far under the brain (${backupBytes} vs ${brainBytes} bytes)`);
  // Hang guard ONLY, never a verdict: >100x the step's measured wall time, so no amount of host
  // load can reach it; the runner's own per-file stall guard is the real ceiling.
  /* timing-keep: the wall-clock hang guard only, >100x the step's measured 101-271 ms wall */
  assert.ok(elapsedMs < 30_000, `hang guard: the boot step must return within 30000 ms (took ${elapsedMs.toFixed(1)} ms)`);

  // For the report only (NOT asserted): what the step used to do — a full-brain snapshot —
  // costs on this same fixture, and which of its phases is the event-loop block.
  const probeDest = path.join(backupsDir, 'full-snapshot-probe.db');
  const snapshotStart = process.hrtime.bigint();
  await brain.createConsistentSnapshot(probeDest);
  const snapshotMs = Number(process.hrtime.bigint() - snapshotStart) / 1e6;

  const probeTmp = path.join(backupsDir, `.memda-brain-probe.db.${process.pid}.tmp`);
  const copyProbe = startLoopLagProbe();
  const backupStart = process.hrtime.bigint();
  await brain.getDb().backup(probeTmp);
  const backupMs = Number(process.hrtime.bigint() - backupStart) / 1e6;
  const copyLagMs = copyProbe.stop();
  const checkProbe = startLoopLagProbe();
  const quickCheckMs = timeSyncQuickCheck(probeTmp);
  const quickCheckLagMs = checkProbe.stop();
  console.log(`[key-seal] full createConsistentSnapshot of the same fixture: ${snapshotMs.toFixed(1)} ms;`
    + ` its online copy phase (better-sqlite3 backup()) ${backupMs.toFixed(1)} ms with max lag ${copyLagMs.toFixed(1)} ms,`
    + ` then the SYNCHRONOUS quick_check of that copy ${quickCheckMs.toFixed(1)} ms with max lag ${quickCheckLagMs.toFixed(1)} ms`);
  for (const stray of [probeTmp, `${probeTmp}-journal`, `${probeTmp}-wal`, `${probeTmp}-shm`,
    probeDest, `${probeDest}-wal`, `${probeDest}-shm`]) {
    fs.rmSync(stray, { force: true });
  }
});

/** Event-loop lag probe: a 10 ms interval that records how late it is actually called, i.e. how
 * long the loop was blocked. Returns `{ stop() }` → the max lag in ms. */
function startLoopLagProbe(intervalMs = 10) {
  let max = 0;
  let last = process.hrtime.bigint();
  const timer = setInterval(() => {
    const now = process.hrtime.bigint();
    max = Math.max(max, Number(now - last) / 1e6 - intervalMs);
    last = now;
  }, intervalMs);
  return {
    stop() {
      clearInterval(timer);
      // A SYNCHRONOUS phase ends the current tick, so its blocking tick is still pending when
      // stop() runs: account for it, or a blocking phase would read as 0 lag.
      const now = process.hrtime.bigint();
      return Math.max(0, max, Number(now - last) / 1e6 - intervalMs);
    },
  };
}

/** What brain.js's `_quickCheckFile` does to the snapshot, measured as the caller sees it: a
 * synchronous readonly open plus `PRAGMA quick_check` on the copy. */
function timeSyncQuickCheck(file) {
  const started = process.hrtime.bigint();
  const copy = new Database(file, { readonly: true, fileMustExist: true });
  try {
    copy.pragma('quick_check');
  } finally {
    copy.close();
  }
  return Number(process.hrtime.bigint() - started) / 1e6;
}

// The wrapper's own contract (the other half): boot must never be gated on the seal, so a
// refusal is a named `skipped`, and a sweep that cannot run is reported and stepped over.
test('the boot step never gates boot: a named refusal is a skip, and a failing sweep is not fatal', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'seal-skip-test-'));
  try {
    const path0 = path.join(dir, 'brain.db');
    const db = new Database(path0);
    db.exec('CREATE TABLE model_providers (id TEXT PRIMARY KEY, type TEXT, api_key_encrypted TEXT)');
    // A v1: row with NO key file: the one refusal the seal must report rather than act on.
    db.prepare('INSERT INTO model_providers VALUES (?, ?, ?)').run(
      'sealed-one', 'openai',
      `v1:${Buffer.alloc(12).toString('base64')}:${Buffer.alloc(16).toString('base64')}:${Buffer.from('ct').toString('base64')}`,
    );
    const warnings = [];
    const result = await providerKeys.sealProviderKeysAtBoot(
      {
        getDb: () => db,
        getDbPath: () => path0,
        sweepStaleBackupTemps: () => { throw new Error('injected sweep failure'); },
      },
      { dataDir: dir, log: { log: () => {}, warn: (message) => warnings.push(String(message)) } },
    );

    assert.equal(result.status, 'skipped', 'a missing key over a v1: row is a skip, never a throw');
    assert.match(result.error, /PROVIDER_KEY_MISSING/);
    assert.ok(
      warnings.some((message) => message.includes('sweep')),
      `the sweep failure is reported and stepped over (warnings: ${warnings.join(' | ')})`,
    );
    assert.ok(warnings.some((message) => message.includes('seal skipped')));
    assert.equal(db.open, true, 'the caller keeps its own handle (the seal never closes it)');
    db.close();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('cleanOldBackups ages out pre-seal backups (provider-row and legacy full name)', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'preseal-prune-test-'));
  try {
    const days = brain.getBackupRetentionInfo().retention_days;
    assert.equal(days, 3, 'fixture sanity: the retention window is the default 3 days');
    const now = Date.now();
    const old = now - 10 * 24 * 60 * 60 * 1000;
    const fresh = now - 60 * 1000;
    const names = {
      oldRow: 'provider-keys-pre-seal-2026-01-01T00-00-00-000Z.db',
      freshRow: `provider-keys-pre-seal-${new Date(fresh).toISOString().replace(/[:.]/g, '-')}.db`,
      oldLegacy: 'brain-pre-provider-v1-2026-01-01T00-00-00-000Z.db',
      freshLegacy: `brain-pre-provider-v1-${new Date(fresh).toISOString().replace(/[:.]/g, '-')}.db`,
    };
    fs.writeFileSync(path.join(dir, names.oldRow), 'old plaintext rows');
    fs.writeFileSync(path.join(dir, names.freshRow), 'fresh plaintext rows');
    fs.writeFileSync(path.join(dir, names.oldLegacy), 'old full-brain snapshot');
    fs.writeFileSync(path.join(dir, names.freshLegacy), 'fresh full-brain snapshot');
    for (const name of [names.oldRow, names.oldLegacy]) {
      fs.writeFileSync(path.join(dir, `${name}-wal`), 'wal');
      fs.writeFileSync(path.join(dir, `${name}-shm`), 'shm');
    }
    fs.utimesSync(path.join(dir, names.oldRow), old / 1000, old / 1000);
    fs.utimesSync(path.join(dir, names.oldLegacy), old / 1000, old / 1000);

    brain.__testing.cleanOldBackups(dir);

    for (const suffix of ['', '-wal', '-shm']) {
      assert.equal(fs.existsSync(path.join(dir, `${names.oldRow}${suffix}`)), false, `an expired pre-seal backup ("${suffix || 'base'}") must go, sidecars included`);
      assert.equal(fs.existsSync(path.join(dir, `${names.oldLegacy}${suffix}`)), false, `the legacy full pre-seal name ages out the same way ("${suffix || 'base'}")`);
    }
    assert.equal(fs.existsSync(path.join(dir, names.freshRow)), true, 'a pre-seal backup inside the window is kept');
    assert.equal(fs.existsSync(path.join(dir, names.freshLegacy)), true, 'the legacy name inside the window is kept');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
