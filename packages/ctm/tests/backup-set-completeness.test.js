'use strict';

// A SIGKILL skips every in-process discard path, so the ON-DISK state alone has to decide
// whether a backup SET is whole. This file covers the directory-only completeness verdict and the
// retention / daily-scheduler behaviour built on it:
//   T1/T2  a killed-set shape — a corrupt set never takes a keep-N slot, and is
//          removed WHOLE once ANY set with a later key exists, complete or incomplete (the NEWEST set
//          is kept while incomplete: it may be the run in progress);
//   T3     an incomplete set never costs a complete set its slot;
//   T7     with no complete set at all, every incomplete set but the newest is removed;
//   T4     the two structural incompleteness rules (no base; a `-journal`/`-wal` sidecar) and the
//          WARNING-only missing-domain report (a domain that is live NOW but absent from the set is
//          reported in `missingDomains`, never a reason, never a deletion);
//   T5     listBackups/listBackupsAsync report `complete`;
//   T6     a killed/partial set no longer suppresses the daily retry (in-flight guard + the durable
//          2-starts-per-UTC-day policy the ledger closes the day with);
//   T8..T12 the data-loss fix: a set is judged by its own files, so a pre-telemetry or
//          pre-split set survives retention (T8, T10), a killed set is still removed (T9, T11, T12),
//          and T11 replays a mixed complete/killed directory.
//   T13    boot recovery: a `running` row left by another pid discards that run's WHOLE set (the
//          `-journal` member is the kill proof) and nothing else — a leftover `.db.gz` would read as
//          COMPLETE and cancel the retry;
//   T14    an `abandoned` row from another pid is recovered once (recoveredAt), a second boot no-ops.
//
// UNIT tier: temp BACKUP_DIR only — never ~/.memda/data, never ports 3456/3457. The clock is
// injected through _setBackupTestSeams; the runner is a fake S._backupRunner.

const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const S = require('../db/state');
const backup = require('../db/parts/16-create-backup');
const backupRetention = require('@memda/shared/backup-retention');
const { sweepExpiredBackupArtifacts } = require('../lib/backup-set-completeness');
const { getDailyBackupLedger } = require('../lib/daily-backup-ledger');
const { computeCoreBackupHealth, DEFAULT_OVERDUE_MS } = require('../lib/backup-overdue');

const DOMAIN_SIBLINGS = [['core', 'core.db'], ['telemetry', 'telemetry.db']];

let root = '';
let backupDir = '';

before(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-backup-completeness-'));
  backupDir = path.join(root, 'backups');
  fs.mkdirSync(backupDir, { recursive: true });
  S.BACKUP_DIR = backupDir;
  S.BACKUP_DOMAIN_FILENAMES = DOMAIN_SIBLINGS;
  S.backupRetention = backupRetention;
  S.BACKUP_RETENTION_DAYS = backupRetention.DEFAULT_BACKUP_RETENTION_DAYS;
  S._backupRunnerStats = { skippedNoRunner: 0, lastSkipReason: '', lastSkipAt: 0 };
});

after(() => {
  backup._setBackupTestSeams(); // restore the real clock/statfs/gzip verdict
  backup._resetDailyBackupState();
  if (S.backupIntervalId) { clearInterval(S.backupIntervalId); S.backupIntervalId = null; }
  S.BACKUP_DIR = '';
  S.BACKUP_DOMAIN_FILENAMES = [];
  S.BACKUP_RETENTION_DAYS = backupRetention.DEFAULT_BACKUP_RETENTION_DAYS;
  S._backupRunner = null;
  S.db = null;
  S.currentDbPath = undefined;
  if (root) fs.rmSync(root, { recursive: true, force: true });
});

beforeEach(() => {
  for (const name of fs.readdirSync(backupDir)) fs.rmSync(path.join(backupDir, name), { recursive: true, force: true });
  backup._resetDailyBackupState();
  backup._setBackupTestSeams();
  S._backupRunner = null;
});

// Four sample daily-backup stamps.
const S24 = '2026-01-02T00-00-00-daily';
const S25 = '2026-01-03T00-00-00-daily';
const S26 = '2026-01-04T00-00-00-daily';
const S27 = '2026-01-05T00-00-00-daily';
const S27B = '2026-01-05T03-00-00-daily';

// `<stamp>` ('2026-01-02T00-00-00-daily') -> the UTC Date it names.
function stampMtime(stamp) {
  return new Date(`${stamp.slice(0, 10)}T${stamp.slice(11, 13)}:${stamp.slice(14, 16)}:${stamp.slice(17, 19)}.000Z`);
}

function plant(name, mtime = null) {
  const full = path.join(backupDir, name);
  fs.writeFileSync(full, `${name}\n`);
  if (mtime) fs.utimesSync(full, mtime, mtime);
  return full;
}

// A COMPLETE set: a task-manager base (.db.gz) + a sidecar-free core member.
function plantComplete(stamp) {
  plant(`task-manager-${stamp}.db.gz`, stampMtime(stamp));
  plant(`core-${stamp}.db`, stampMtime(stamp));
}

// An INCOMPLETE set: a base + core member killed mid VACUUM INTO leaves a `-journal` sidecar.
function plantCorrupt(stamp) {
  plant(`task-manager-${stamp}.db.gz`, stampMtime(stamp));
  plant(`core-${stamp}.db`, stampMtime(stamp));
  plant(`core-${stamp}.db-journal`, stampMtime(stamp));
}

// A COMPLETE set that also carries every named domain member (telemetry is live in most tests).
function plantFullComplete(stamp, domains = ['core', 'telemetry']) {
  plant(`task-manager-${stamp}.db.gz`, stampMtime(stamp));
  for (const domain of domains) plant(`${domain}-${stamp}.db`, stampMtime(stamp));
}

function listDir() {
  return fs.readdirSync(backupDir).sort();
}

// Drive the REAL sweep with an EXPLICIT live-domain list: the unit fixture has no open db, so the
// db-backed pruneBackupDirSync() would pass `[]` and could never exercise the missing-domain path.
// Returns the names it removed (and the lines it logged) so a test can prove nothing was deleted.
function sweepWith(liveDomains, retentionDays) {
  const names = fs.readdirSync(backupDir);
  const artifacts = backup._artifactsFromNames(names);
  const removed = [];
  const logs = [];
  sweepExpiredBackupArtifacts({
    artifacts, retentionDays, sidecarNames: names, liveDomains,
    selectExpired: (rows, days) => backupRetention.selectExpiredBackups(rows, days),
    // Mirrors the product's `_rmBackupArtifact`: an artifact goes with its sqlite sidecars.
    removeArtifact: (p) => {
      for (const suffix of ['', '-journal', '-wal', '-shm']) fs.rmSync(`${p}${suffix}`, { force: true });
      removed.push(path.basename(p));
    },
    log: (line) => logs.push(line),
  });
  return { removed, logs };
}

// A runner the test can hold open: `entered` settles the moment the scheduler reaches the runner
// (a causal barrier — no polling, no timer), `release` lets the run settle when the test is done.
function gatedRunner() {
  let entered;
  let release;
  const enteredP = new Promise((r) => { entered = r; });
  const runP = new Promise((r) => { release = r; });
  return { enteredP, release, runner: () => { entered(); return runP; } };
}

test('T1: a killed-set shape — a corrupt set takes no retention slot and is removed whole', () => {
  // The oldest set was killed mid VACUUM INTO (journal), the newest too; the two middle sets are the
  // legacy raw-core shape (no journal, quick_check passed, only the gzip died) and are VALID.
  plantCorrupt(S24);
  plantComplete(S25);
  plantComplete(S26);
  plantCorrupt(S27);

  const errors = [];
  const origError = console.error;
  console.error = (...a) => errors.push(a.join(' '));
  let report;
  try {
    report = backup.pruneBackupDirSync(3);
  } finally {
    console.error = origError;
  }

  // The oldest set is removed entirely — base, core member and the journal — because a set with a
  // later key exists. Only the NEWEST set may be a run in progress, so no other test is needed here.
  assert.deepEqual(report.removed.sort(), [
    'core-2026-01-02T00-00-00-daily.db',
    'task-manager-2026-01-02T00-00-00-daily.db.gz',
  ]);
  assert.equal(fs.existsSync(path.join(backupDir, `core-${S24}.db-journal`)), false, 'the sidecar goes with the set');
  assert.ok(errors.some((l) => l === `[db] retention removed incomplete backup set ${S24}: core-${S24}.db-journal`),
    `one line names the removed incomplete set; saw: ${JSON.stringify(errors)}`);

  // The newest set may be the run in progress, so it is KEPT whole.
  assert.deepEqual(listDir(), [
    `core-${S25}.db`, `core-${S26}.db`, `core-${S27}.db`, `core-${S27}.db-journal`,
    `task-manager-${S25}.db.gz`, `task-manager-${S26}.db.gz`, `task-manager-${S27}.db.gz`,
  ]);
});

test('T2: once a complete set exists later, the corrupt newest set is removed too', () => {
  plantCorrupt(S24);
  plantComplete(S25);
  plantComplete(S26);
  plantCorrupt(S27);
  plantComplete(S27B); // a complete run landed after the killed one

  const report = backup.pruneBackupDirSync(3);

  assert.deepEqual(report.removed.sort(), [
    `core-${S24}.db`,
    `core-${S27}.db`,
    `task-manager-${S24}.db.gz`,
    `task-manager-${S27}.db.gz`,
  ]);
  // The window keeps the three complete days.
  assert.deepEqual(listDir(), [
    `core-${S25}.db`, `core-${S26}.db`, `core-${S27B}.db`,
    `task-manager-${S25}.db.gz`, `task-manager-${S26}.db.gz`, `task-manager-${S27B}.db.gz`,
  ]);
});

test('T3: an incomplete set never costs a complete set its retention slot', () => {
  plantComplete(S25);
  plantComplete(S26);
  plantComplete(S27);
  // Two newer incomplete days sit on top of the window; they must not push a complete set out.
  plantCorrupt('2026-01-06T00-00-00-daily');
  plantCorrupt('2026-01-07T00-00-00-daily');

  const report = backup.pruneBackupDirSync(3);

  // The older incomplete set is superseded (a later key exists) and goes whole; the newest is
  // kept. Neither costs a complete set its slot: all three complete days survive.
  assert.deepEqual(report.removed.sort(), [
    'core-2026-01-06T00-00-00-daily.db',
    'task-manager-2026-01-06T00-00-00-daily.db.gz',
  ], 'no complete set is pruned because of the incomplete ones');
  assert.deepEqual(listDir(), [
    `core-${S25}.db`, `core-${S26}.db`, `core-${S27}.db`,
    'core-2026-01-07T00-00-00-daily.db', 'core-2026-01-07T00-00-00-daily.db-journal',
    `task-manager-${S25}.db.gz`, `task-manager-${S26}.db.gz`, `task-manager-${S27}.db.gz`,
    'task-manager-2026-01-07T00-00-00-daily.db.gz',
  ]);
});

test('T7: with no complete set at all, every incomplete set but the newest is removed', () => {
  // Three killed runs, none of them complete. The newest may be a run still in progress, so it is
  // kept; it is also the ONLY set the "no task-manager base" / sidecar rules could ever spare, so
  // without this test the older two would pile up forever.
  plantCorrupt('2026-01-05T06-00-00-daily');
  plantCorrupt('2026-01-05T12-00-00-daily');
  plantCorrupt('2026-01-05T18-00-00-daily');

  const report = backup.pruneBackupDirSync(3);

  assert.deepEqual(report.removed.sort(), [
    'core-2026-01-05T06-00-00-daily.db',
    'core-2026-01-05T12-00-00-daily.db',
    'task-manager-2026-01-05T06-00-00-daily.db.gz',
    'task-manager-2026-01-05T12-00-00-daily.db.gz',
  ]);
  assert.deepEqual(listDir(), [
    'core-2026-01-05T18-00-00-daily.db',
    'core-2026-01-05T18-00-00-daily.db-journal',
    'task-manager-2026-01-05T18-00-00-daily.db.gz',
  ], 'only the newest incomplete set survives');
});

test('T4: only positive kill evidence makes a set incomplete; a missing live domain is a warning', () => {
  plant(`task-manager-${S26}.db.gz`);
  plant(`core-${S26}.db`);
  const names = fs.readdirSync(backupDir);
  const artifacts = backup._artifactsFromNames(names);

  // liveDomains says telemetry lives here, but the set has no telemetry member. That is NOT evidence
  // of a kill (this rule once deleted good pre-telemetry backups whole), so the set stays
  // COMPLETE and the gap is only reported.
  const missingDomain = backup._classifyBackupSets(artifacts, names, ['core', 'telemetry']);
  assert.equal(missingDomain.length, 1);
  assert.equal(missingDomain[0].complete, true);
  assert.deepEqual(missingDomain[0].reasons, []);
  assert.deepEqual(missingDomain[0].missingDomains, ['telemetry']);

  // Only the domains that actually exist live are reported as missing.
  assert.deepEqual(backup._classifyBackupSets(artifacts, names, ['core'])[0].missingDomains, []);
  assert.deepEqual(backup._classifyBackupSets(artifacts, names, [])[0].missingDomains, []);
  assert.equal(backup._classifyBackupSets(artifacts, names, [])[0].complete, true);

  // (a) a sidecar on any member makes the set incomplete even with every domain present.
  const withSidecar = backup._classifyBackupSets(artifacts, [...names, `core-${S26}.db-wal`], ['core']);
  assert.equal(withSidecar[0].complete, false);
  assert.ok(withSidecar[0].reasons.includes(`core-${S26}.db-wal`));

  // (b) no task-manager base member -> incomplete.
  plant('core-2026-01-06T00-00-00-daily.db');
  const names2 = fs.readdirSync(backupDir);
  const baseLess = backup._classifyBackupSets(backup._artifactsFromNames(names2), names2, [])
    .find((s) => s.key === '2026-01-06T00-00-00-daily');
  assert.equal(baseLess.complete, false);
  assert.ok(baseLess.reasons.includes('no task-manager base member'));
});

test('T5: listBackups/listBackupsAsync report `complete` and keep every existing field', async () => {
  plantComplete(S26);   // complete
  plantCorrupt(S27);    // incomplete (journal sidecar)

  const sync = backup.listBackups();
  assert.deepEqual(sync.map((b) => b.name), [`task-manager-${S27}.db.gz`, `task-manager-${S26}.db.gz`]);
  assert.equal(sync.find((b) => b.name.includes('01-04')).complete, true);
  assert.equal(sync.find((b) => b.name.includes('01-05')).complete, false);
  for (const b of sync) {
    assert.equal(typeof b.size, 'number');
    assert.equal(typeof b.compressed, 'boolean');
    assert.equal(typeof b.createdAt, 'string');
    assert.ok('hasImages' in b && 'imagesFile' in b && Array.isArray(b.domainFiles));
  }

  const asyncRows = await backup.listBackupsAsync();
  assert.deepEqual(asyncRows.map((b) => b.name), [`task-manager-${S27}.db.gz`, `task-manager-${S26}.db.gz`]);
  assert.equal(asyncRows.find((b) => b.name.includes('01-04')).complete, true);
  assert.equal(asyncRows.find((b) => b.name.includes('01-05')).complete, false);
  assert.deepEqual(asyncRows.map((b) => b.complete), sync.map((b) => b.complete),
    'the sync and async listers agree on completeness');
});

test('T6: a partial set for today does not suppress the retry; one run in flight; 2 starts/day closes the day', async () => {
  // A dedicated ledger dir so this test's daily attempts never leak into another test's (the ledger is
  // a process singleton whose path resolves through S.currentDbPath at every call).
  const ledDir = path.join(root, 'ledger-t6');
  fs.mkdirSync(ledDir, { recursive: true });
  S.currentDbPath = path.join(ledDir, 'core.db');
  fs.rmSync(path.join(ledDir, 'daily-backup-ledger.json'), { force: true });
  const ledger = getDailyBackupLedger();
  const dayMs = new Date('2026-01-05T05:00:00.000Z').getTime();
  const DAY = () => new Date(dayMs);

  backup._setBackupTestSeams({ now: DAY });
  S.db = { fake: true }; // truthy: the tick only gates on presence
  backup._resetDailyBackupState();

  // A fake runner that writes the SAME durable `daily` row the production runner writes — the policy
  // binds through the ledger, not process memory, so a reboot cannot re-arm it.
  let calls = 0;
  let outcome = 'complete';
  // Named so step (3) can swap in its gated runner and step (4) can put this one back.
  const ledgerRunner = async () => {
    calls += 1;
    const startedAt = dayMs + calls * 1000;
    await ledger.startAttempt({
      ts: `2026-01-05T05-0${calls}-00`, tag: '-daily', label: 'daily', pid: process.pid,
      startedAt, deadlineAt: startedAt + 60_000, budgetMs: 60_000, sourceSetBytes: 0, status: 'running',
    });
    await ledger.settleAttempt(startedAt, { status: outcome, endedAt: startedAt + 500 });
    return { ok: outcome === 'complete' };
  };
  S._backupRunner = ledgerRunner;

  // (1) an INCOMPLETE set for today -> the runner IS called (a killed run no longer
  // suppresses the whole day).
  plantCorrupt(S27);
  await backup._dailyBackupTick();
  assert.equal(calls, 1, 'a partial set for today must not count as today\'s backup');

  // (2) a COMPLETE set for today -> the runner is NOT called.
  backup._resetDailyBackupState();
  fs.rmSync(path.join(backupDir, `core-${S27}.db-journal`), { force: true });
  calls = 0;
  await backup._dailyBackupTick();
  assert.equal(calls, 0, 'a complete set for today means no new run');

  // (3) while a run started by a tick has not settled, a second tick does nothing.
  backup._resetDailyBackupState();
  plant(`core-${S27}.db-journal`, stampMtime(S27)); // partial again -> a run is wanted
  calls = 0;
  const gate = gatedRunner();
  S._backupRunner = () => { calls += 1; return gate.runner(); };
  const first = backup._dailyBackupTick();
  await gate.enteredP;              // causal barrier: the run is demonstrably in flight
  await backup._dailyBackupTick();  // in flight: no-op
  assert.equal(calls, 1, 'an in-flight run is never started twice');
  gate.release({ ok: true });
  await first;

  // (4) the cap: two starts in one UTC day, and the ledger closes the day (a third tick starts nothing).
  // A fresh ledger dir + a fresh in-memory state, so the runs here own the day.
  const capDir = path.join(root, 'ledger-t6-cap');
  fs.mkdirSync(capDir, { recursive: true });
  S.currentDbPath = path.join(capDir, 'core.db');
  fs.rmSync(path.join(capDir, 'daily-backup-ledger.json'), { force: true });
  backup._resetDailyBackupState();
  calls = 0;
  outcome = 'complete';
  S._backupRunner = ledgerRunner; // step (3) left its gated runner installed
  await backup._dailyBackupTick();
  await backup._dailyBackupTick();
  assert.equal(calls, 2, 'the second start of the day is allowed');
  const capped = [];
  const origError = console.error;
  console.error = (...a) => capped.push(a.join(' '));
  try {
    await backup._dailyBackupTick();
  } finally {
    console.error = origError;
  }
  assert.equal(calls, 2, 'a 3rd start on the same UTC day is not made');
  assert.ok(capped.includes('[backup] daily: day closed after complete (2 attempts); next try 2026-01-06'),
    `the closure is logged once; saw: ${JSON.stringify(capped)}`);
});

test('T13: boot recovery discards the whole killed run\'s set, never anything else', async () => {
  const ledDir = path.join(root, 'ledger-t13');
  fs.mkdirSync(ledDir, { recursive: true });
  S.currentDbPath = path.join(ledDir, 'core.db');
  fs.rmSync(path.join(ledDir, 'daily-backup-ledger.json'), { force: true });
  const ledger = getDailyBackupLedger();
  backup._setBackupTestSeams({ now: () => new Date('2026-01-05T06:00:00.000Z') });
  S.db = { fake: true };
  backup._resetDailyBackupState();

  const KILLED = '2026-01-05T00-00-00';
  const OTHER = '2026-01-04T00-00-00';
  const COMPLETE = '2026-01-03T00-00-00';
  // The killed run's WHOLE set goes: `core`'s `-journal` is positive kill evidence, so the base and
  // the telemetry member are discarded with it (a lone base `.gz` reads as COMPLETE to
  // lib/backup-set-completeness.js, so the scheduler thought "today already ran" and cancelled the retry).
  const killed = [
    `core-${KILLED}-daily.db`,
    `core-${KILLED}-daily.db-journal`,
    `telemetry-${KILLED}-daily.db`,
    `task-manager-${KILLED}-daily.db.gz`,
  ];
  const survivors = [
    `core-${OTHER}-daily.db`,              // a DIFFERENT ts, not named by the ledger -> untouched
    `core-${OTHER}-daily.db-journal`,
    `core-${COMPLETE}-daily.db`,           // a complete older set -> untouched
    `task-manager-${COMPLETE}-daily.db.gz`,
  ];
  for (const name of [...killed, ...survivors]) plant(name);

  // A row left `running` by ANOTHER pid is the proof the process died mid-run.
  await ledger.startAttempt({
    ts: KILLED, tag: '-daily', label: 'daily', pid: 12345,
    startedAt: new Date(`${KILLED.slice(0, 10)}T${KILLED.slice(11, 13)}:${KILLED.slice(14, 16)}:${KILLED.slice(17, 19)}.000Z`).getTime(),
    deadlineAt: Date.now() + 60_000, budgetMs: 60_000, sourceSetBytes: 0, status: 'running',
  });

  const errors = [];
  const origError = console.error;
  console.error = (...a) => errors.push(a.join(' '));
  try {
    await backup._dailyBackupTick();
  } finally {
    console.error = origError;
  }

  for (const name of killed) assert.equal(fs.existsSync(path.join(backupDir, name)), false, `boot recovery must remove ${name}`);
  for (const name of survivors) {
    const full = path.join(backupDir, name);
    assert.equal(fs.existsSync(full), true, `boot recovery must not touch ${name}`);
    assert.equal(fs.readFileSync(full, 'utf8'), `${name}\n`, `${name} is byte-identical`);
  }

  const stored = await ledger.readStored();
  assert.equal(stored.attempts[0].status, 'killed', 'the killed row is marked in the durable ledger');
  assert.equal(typeof stored.attempts[0].endedAt, 'number');
  assert.equal(typeof stored.attempts[0].recoveredAt, 'number', 'the row is stamped recoveredAt');
  assert.ok(errors.includes(`[backup] abort: daily run ${KILLED}-daily (pid 12345) was killed mid-run; removing its partial set`),
    `the kill is announced; saw ${JSON.stringify(errors)}`);
  const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  for (const name of killed) {
    assert.ok(errors.some((l) => new RegExp(`^\\[backup\\] removed killed partial ${esc(name)} \\(\\d+ bytes\\)$`).test(l)),
      `each removed member is logged with its size; saw ${JSON.stringify(errors)}`);
  }
});

test('T14: an abandoned run from another pid is recovered once; a second boot does nothing', async () => {
  const ledDir = path.join(root, 'ledger-t14');
  fs.mkdirSync(ledDir, { recursive: true });
  S.currentDbPath = path.join(ledDir, 'core.db');
  fs.rmSync(path.join(ledDir, 'daily-backup-ledger.json'), { force: true });
  const ledger = getDailyBackupLedger();
  backup._setBackupTestSeams({ now: () => new Date('2026-01-06T06:00:00.000Z') });
  S.db = { fake: true };
  backup._resetDailyBackupState();

  const AB = '2026-01-06T00-00-00';
  const set = [
    `core-${AB}-daily.db`,
    `core-${AB}-daily.db-journal`,
    `task-manager-${AB}-daily.db.gz`,
  ];
  const startedAt = new Date('2026-01-06T00:00:00.000Z').getTime();
  // A run the restart guard recorded `abandoned` before teardown, under ANOTHER pid, with no
  // recoveredAt: the old recovery pass (which looked only at `running`) never cleaned its partial.
  await ledger.startAttempt({ ts: AB, tag: '-daily', label: 'daily', pid: 999, startedAt, deadlineAt: startedAt + 60_000, budgetMs: 60_000, sourceSetBytes: 0, status: 'running' });
  await ledger.settleAttempt(startedAt, { status: 'abandoned', endedAt: startedAt + 30_000, ts: AB, tag: '-daily', reason: 'restart wait bound' });

  const boot = async () => {
    const errors = [];
    const origError = console.error;
    console.error = (...a) => errors.push(a.join(' '));
    try { await backup._dailyBackupTick(); } finally { console.error = origError; }
    return errors;
  };

  for (const name of set) plant(name);
  const first = await boot();
  for (const name of set) assert.equal(fs.existsSync(path.join(backupDir, name)), false, `boot 1 must discard ${name}`);
  const stored1 = await ledger.readStored();
  assert.equal(stored1.attempts[0].status, 'abandoned', 'an abandoned row keeps its status');
  assert.equal(typeof stored1.attempts[0].recoveredAt, 'number', 'the row is stamped recoveredAt');
  assert.ok(first.includes(`[backup] abort: daily run ${AB}-daily (pid 999) was abandoned; removing its partial set`),
    `the recovery is announced; saw ${JSON.stringify(first)}`);

  // A SECOND boot in a fresh process: the files are back, but the row is already recovered -> nothing.
  for (const name of set) plant(name);
  backup._resetDailyBackupState();
  const second = await boot();
  for (const name of set) assert.equal(fs.existsSync(path.join(backupDir, name)), true, `boot 2 must leave ${name} alone`);
  assert.equal(second.some((l) => l.includes('removed killed partial')), false, 'boot 2 removes nothing');
  const stored2 = await ledger.readStored();
  assert.equal(stored2.attempts.length, 1, 'no new attempt rows');
  assert.equal(typeof stored2.attempts[0].recoveredAt, 'number');
});

test('T8: a set missing a domain that is live NOW is complete and is never deleted', () => {
  // A past data-loss shape: base .gz + a core member, taken before telemetry split in. telemetry.db
  // exists live now, but the set has no telemetry member — that must not cost it anything.
  plant(`task-manager-${S25}.db.gz`, stampMtime(S25));
  plant(`core-${S25}.db`, stampMtime(S25));
  plantFullComplete(S26); // a later, fully-membered set

  const names = fs.readdirSync(backupDir);
  const s25 = backup._classifyBackupSets(backup._artifactsFromNames(names), names, ['core', 'telemetry'])
    .find((s) => s.key === S25);
  assert.equal(s25.complete, true, 'a missing live domain is not a kill signal');
  assert.deepEqual(s25.reasons, []);
  assert.deepEqual(s25.missingDomains, ['telemetry'], 'the gap is still reported for an operator');

  const { removed } = sweepWith(['core', 'telemetry'], 30);
  assert.deepEqual(removed, [], 'a generous retention must not touch it');
  assert.ok(fs.existsSync(path.join(backupDir, `task-manager-${S25}.db.gz`)), 'the backup file survives');
  assert.ok(fs.existsSync(path.join(backupDir, `core-${S25}.db`)));
});

test('T9: a core -journal sidecar makes the set incomplete and it is removed once a later set exists', () => {
  plant(`task-manager-${S25}.db.gz`, stampMtime(S25));
  plant(`core-${S25}.db`, stampMtime(S25));
  plant(`core-${S25}.db-journal`, stampMtime(S25));
  plantFullComplete(S26);

  const names = fs.readdirSync(backupDir);
  const s25 = backup._classifyBackupSets(backup._artifactsFromNames(names), names, ['core', 'telemetry'])
    .find((s) => s.key === S25);
  assert.equal(s25.complete, false);
  assert.ok(s25.reasons.includes(`core-${S25}.db-journal`), JSON.stringify(s25.reasons));

  const { removed } = sweepWith(['core', 'telemetry'], 30);
  assert.deepEqual(removed.sort(), [`core-${S25}.db`, `task-manager-${S25}.db.gz`], 'a killed set goes whole');
});

test('T10: a pre-split set (base only, no sidecar) is complete and is never deleted', () => {
  // The legacy shape every install had before the domain split: one task-manager base, no members.
  plant(`task-manager-${S25}.db.gz`, stampMtime(S25));
  plantFullComplete(S26);

  const names = fs.readdirSync(backupDir);
  const s25 = backup._classifyBackupSets(backup._artifactsFromNames(names), names, ['core', 'telemetry'])
    .find((s) => s.key === S25);
  assert.equal(s25.complete, true);
  assert.deepEqual(s25.reasons, []);
  assert.deepEqual(s25.missingDomains, ['core', 'telemetry']);

  const { removed } = sweepWith(['core', 'telemetry'], 30);
  assert.deepEqual(removed, [], 'the pre-split backup is not removed');
  assert.ok(fs.existsSync(path.join(backupDir, `task-manager-${S25}.db.gz`)));
  // The db-backed sweep (liveDomains = [] here) agrees.
  assert.deepEqual(backup.pruneBackupDirSync(30).removed, []);
  assert.ok(fs.existsSync(path.join(backupDir, `task-manager-${S25}.db.gz`)));
});

test('T11: a mixed directory — only the killed set is removed', () => {
  const A = '2026-01-03T00-00-00-daily';
  const B = '2026-01-04T00-00-00-daily';
  const C = '2026-01-05T00-00-00-daily';
  const D = '2026-01-05T08-00-00-daily';
  plant(`task-manager-${A}.db.gz`, stampMtime(A)); plant(`core-${A}.db`, stampMtime(A));
  plant(`task-manager-${B}.db.gz`, stampMtime(B)); plant(`core-${B}.db`, stampMtime(B));
  // A run killed mid VACUUM INTO: base, core member and a -journal sidecar.
  plant(`task-manager-${C}.db.gz`, stampMtime(C)); plant(`core-${C}.db`, stampMtime(C));
  plant(`core-${C}.db-journal`, stampMtime(C));
  // A newer run still in progress: the core member is on disk, the base is not yet.
  plant(`core-${D}.db`, stampMtime(D)); plant(`core-${D}.db-journal`, stampMtime(D));

  const { removed } = sweepWith(['core', 'telemetry'], 7);

  assert.deepEqual(removed.sort(), [`core-${C}.db`, `task-manager-${C}.db.gz`],
    'only the killed set goes');
  assert.deepEqual(listDir(), [
    `core-${A}.db`, `core-${B}.db`, `core-${D}.db`, `core-${D}.db-journal`,
    `task-manager-${A}.db.gz`, `task-manager-${B}.db.gz`,
  ], 'the two complete days and the newest in-progress set remain');
});

test('T12: a pre-split set WITH a sidecar is still incomplete', () => {
  plant(`task-manager-${S25}.db`, stampMtime(S25));
  plant(`task-manager-${S25}.db-wal`, stampMtime(S25));
  plantFullComplete(S26);

  const names = fs.readdirSync(backupDir);
  const s25 = backup._classifyBackupSets(backup._artifactsFromNames(names), names, ['core', 'telemetry'])
    .find((s) => s.key === S25);
  assert.equal(s25.complete, false, 'a sidecar is positive kill evidence even with no members');
  assert.ok(s25.reasons.includes(`task-manager-${S25}.db-wal`), JSON.stringify(s25.reasons));
  assert.deepEqual(s25.missingDomains, ['core', 'telemetry'], 'the warning is still reported alongside');

  const { removed } = sweepWith(['core', 'telemetry'], 30);
  assert.deepEqual(removed, [`task-manager-${S25}.db`], 'the killed pre-split set is removed whole');
});

// The completeness verdict for ONE set key, from the directory alone — the same call
// `listBackups` makes internally.
function classifyOf(stamp, liveDomains = ['core', 'telemetry']) {
  const names = fs.readdirSync(backupDir);
  return backup._classifyBackupSets(backup._artifactsFromNames(names), names, liveDomains)
    .find((s) => s.key === stamp);
}

// A VACUUM INTO that is killed before it commits strands a
// raw destination `.db` PLUS a ~1024-byte hot rollback journal, and never a `.gz`. That set must be
// judged incomplete. The other side of the
// same rule: a raw `.db` with no sidecar is complete (the set is whole; only the gzip step is owed).
test('T13: a killed VACUUM INTO (raw .db + 1024-byte -journal, no .gz) is incomplete; a bare raw .db is complete', () => {
  const full = plant(`task-manager-${S27}.db`, stampMtime(S27));
  fs.writeFileSync(`${full}-journal`, Buffer.alloc(1024));
  assert.equal(fs.statSync(`${full}-journal`).size, 1024, 'the hot rollback journal is exactly 1024 bytes');

  const killed = classifyOf(S27);
  assert.equal(killed.complete, false, 'a raw .db with a rollback journal is a killed VACUUM INTO');
  assert.ok(killed.reasons.includes(`task-manager-${S27}.db-journal`), JSON.stringify(killed.reasons));

  fs.rmSync(`${full}-journal`, { force: true });
  const bare = classifyOf(S27);
  assert.equal(bare.complete, true, 'a raw .db with NO sidecar is a complete set');
  assert.deepEqual(bare.reasons, []);
});

// The same evidence the sweep already uses — a later set exists and this one is incomplete —
// also takes that set's `-journal`/`-wal`/`-shm` sidecars with it. `removeArtifact` here is a PLAIN
// effect: it deletes exactly the path it is handed and records nothing, so `removed` is the module's
// own return contract (member names only — what pruneBackupDirSync filters on) and a sidecar that
// vanished did so because of the module's rule, not because the caller re-derived the suffix.
function sweepWithSidecarSweep(liveDomains, retentionDays) {
  const names = fs.readdirSync(backupDir);
  const artifacts = backup._artifactsFromNames(names);
  const logs = [];
  const removed = sweepExpiredBackupArtifacts({
    artifacts, retentionDays, sidecarNames: names, liveDomains,
    removeSupersededSidecars: true,
    selectExpired: (rows, days) => backupRetention.selectExpiredBackups(rows, days),
    removeArtifact: (p) => fs.rmSync(p, { force: true }),
    log: (line) => logs.push(line),
  });
  return { removed, logs };
}

test('T14: a superseded incomplete set takes its -journal/-wal/-shm sidecars with it', () => {
  // S24: killed — a base + core member, with a full sidecar trio beside the core member.
  plant(`task-manager-${S24}.db.gz`, stampMtime(S24));
  plant(`core-${S24}.db`, stampMtime(S24));
  plant(`core-${S24}.db-journal`, stampMtime(S24));
  plant(`core-${S24}.db-wal`, stampMtime(S24));
  plant(`core-${S24}.db-shm`, stampMtime(S24));
  // S25: COMPLETE, carrying a stray -shm of its own (a -shm is not kill evidence). Within retention it
  // must keep every one of its files, that sidecar included — the sweep must never touch a complete set.
  plantComplete(S25);
  plant(`core-${S25}.db-shm`, stampMtime(S25));
  // S26: the NEWEST set, incomplete — it may be the run in progress, so it is never reached at all.
  plantCorrupt(S26);

  const { removed } = sweepWithSidecarSweep(['core', 'telemetry'], 30);

  assert.deepEqual(removed.sort(), [`core-${S24}.db`, `task-manager-${S24}.db.gz`],
    'only members are reported; the sidecars ride along without a name of their own');
  for (const suffix of ['-journal', '-wal', '-shm']) {
    assert.equal(fs.existsSync(path.join(backupDir, `core-${S24}.db${suffix}`)), false,
      `the superseded set's ${suffix} sidecar is gone`);
  }
  assert.ok(fs.existsSync(path.join(backupDir, `core-${S25}.db-shm`)),
    'a COMPLETE set keeps its sidecar — the sweep is never allowed to touch one');
  assert.ok(fs.existsSync(path.join(backupDir, `core-${S26}.db-journal`)),
    'the newest set is never reached, so its sidecar stays');
  assert.ok(fs.existsSync(path.join(backupDir, `task-manager-${S26}.db.gz`)), 'and its members stay too');
});

test('T15: with the sidecar sweep OFF the pure module is today\'s module — a superseded set keeps its sidecars', () => {
  plant(`task-manager-${S24}.db.gz`, stampMtime(S24));
  plant(`core-${S24}.db`, stampMtime(S24));
  plant(`core-${S24}.db-journal`, stampMtime(S24));
  plantFullComplete(S26);
  const names = fs.readdirSync(backupDir);
  const removed = sweepExpiredBackupArtifacts({
    artifacts: backup._artifactsFromNames(names), retentionDays: 30, sidecarNames: names,
    liveDomains: ['core', 'telemetry'],
    // removeSupersededSidecars omitted -> default false (CTM passes CTM_BACKUP_SIDECAR_SWEEP here).
    selectExpired: (rows, days) => backupRetention.selectExpiredBackups(rows, days),
    removeArtifact: (p) => fs.rmSync(p, { force: true }),
  });
  assert.deepEqual(removed.sort(), [`core-${S24}.db`, `task-manager-${S24}.db.gz`]);
  assert.ok(fs.existsSync(path.join(backupDir, `core-${S24}.db-journal`)),
    'flag off: the module removes only the members, leaving the sidecar exactly as before');
});

test('T15: the overdue verdict trusts the SAME on-disk completeness — a killed (journalled) core set keeps it overdue, a whole set clears it', async () => {
  // A day with no successful core backup must raise a visible alert. The verdict
  // (lib/backup-overdue.js) counts a row only when listBackupsAsync() says `complete` — the exact
  // directory-only rule this file pins — so a `-journal` sidecar (the positive proof of a kill) can
  // never be mistaken for a landed core backup and silently clear the alert.
  const now = Date.parse('2026-01-05T12:00:00.000Z');

  // (a) The only set is the killed 00-50-41 one: base + core + the `-journal` the kill left behind.
  plantCorrupt(S27);
  const killedRows = await backup.listBackupsAsync();
  const killedRow = killedRows.find((r) => r.name.includes(S27));
  assert.equal(killedRow.complete, false, 'a journalled set is incomplete — the same verdict the sweep trusts');
  const killed = computeCoreBackupHealth({ backups: killedRows, now });
  assert.equal(killed.core_backup_overdue, true, 'a killed core set does NOT count as a successful core backup');
  assert.equal(killed.last_core_backup_at, null);
  assert.equal(killed.threshold_ms, DEFAULT_OVERDUE_MS);

  // (b) A later, WHOLE set lands — and the verdict clears, reporting that set's mtime.
  plantComplete(S27B);
  const rows = await backup.listBackupsAsync();
  const health = computeCoreBackupHealth({ backups: rows, now });
  assert.equal(health.core_backup_overdue, false, 'a complete core set clears the alert');
  assert.equal(health.last_core_backup_at, stampMtime(S27B).toISOString());
  assert.equal(health.last_core_backup_name, `task-manager-${S27B}.db.gz`);

  // (c) The clock is what re-fires it: 26 h later the same directory is overdue again.
  const later = computeCoreBackupHealth({ backups: rows, now: stampMtime(S27B).getTime() + DEFAULT_OVERDUE_MS + 1 });
  assert.equal(later.core_backup_overdue, true, 'and re-fires once that set ages past 26 h');
});
