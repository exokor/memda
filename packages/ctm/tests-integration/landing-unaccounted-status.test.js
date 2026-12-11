'use strict';
// Acceptance cases for the STRANDED-WORK COUNT: it is visible on every box,
// and it alarms.
//
//   `land status --json` on every box carries `unaccounted[]` with `ageMs` AND `severity` per
//          row, and it is NOT subject to `STATUS_WINDOW_MS` (24 h) nor capped at `STATUS_LIMIT` (50) —
//          a 16-day-old job appears.
//   The human `land status` prints `unaccounted: N structural (oldest Xd), M residual`, like the
//          existing `parked` line.
//   The alarm fires on `severity:'structural'` — on a mirror AND on the integrator — and names
//          the box. It does NOT fire on `residual` rows however many: the MEASURED shape (102 `failed`
//          + 180 `canceled`, no pointers) alarms ZERO times, while a single `blocked` job alarms once.
//   A box whose `order` is non-empty with no live runner alarms (`runner/` empty).
//
// The two rules this turns on, asserted here rather than trusted: `severity` is an ATTRIBUTE of a row,
// not a fifth bucket (`counts.unaccounted` stays the classifier's number), and only `structural`
// alarms. Everything runs on SCRATCH repositories under os.tmpdir() (never this repository's own
// `<git-common-dir>/landing`), and the states are the CANONICAL ones (`lib/landing/queue`), so a tenth
// state added later still fails this file until the census classifies it.
//
// Integration tier: this file spawns `bin/land.js` (`child_process`).
//
// @test-inputs: ../lib/landing/queue-read-models.js ../lib/landing/accounting-cli.js ../lib/landing/accounting.js ../lib/landing/unaccounted-alarm.js ../lib/landing/queue.js ../lib/landing/queue/init/01.js ../lib/landing/queue/parts/02-main-red.js ../lib/landing/state.js ../lib/landing/lease.js ../lib/landing/config.js ../lib/landing/integrator.js ../lib/landing/git.js ../lib/landing-fix-sessions.js ../lib/api/fleet.js ../lib/env-flags.js ../../../tools/lib-env-flags-core.js ../bin/land.js

const { test, describe, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const { sanitizedGitEnv } = require('../../../tools/git-test-env');
const queue = require('../lib/landing/queue');
const store = require('../lib/landing/state');
const lease = require('../lib/landing/lease');
const readModels = require('../lib/landing/queue-read-models');
const accountingCli = require('../lib/landing/accounting-cli');
const unaccountedAlarm = require('../lib/landing/unaccounted-alarm');
// The arming seam: the alarm is armed by `lib/api/fleet.js`'s configure, through the module's
// own `armUnaccountedAlarm`, on the DEV-INSTANCE half of `lib/landing-fix-sessions.js#fixTickArmable`
// (no role argument) — never the integrator gate.
const fleetApi = require('../lib/api/fleet');
const { fixTickArmable } = require('../lib/landing-fix-sessions');

// The CLI this file spawns, resolved through the module resolver rather than a `path.join` segment: a
// `join-segment` spelling of the bin directory is exactly what tools/layout-literal-lint.js fails.
const LAND = require.resolve('../bin/land.js');

const IDENTITY = {
  GIT_AUTHOR_NAME: 'Landing Unaccounted Test',
  GIT_AUTHOR_EMAIL: 'landing-unaccounted-test@example.invalid',
  GIT_COMMITTER_NAME: 'Landing Unaccounted Test',
  GIT_COMMITTER_EMAIL: 'landing-unaccounted-test@example.invalid',
};

const DAY_MS = 24 * 60 * 60 * 1000;
const HOUR_MS = 60 * 60 * 1000;
// A FIXED clock for every pure assertion, so an age is an exact number and never a wall-clock race.
const NOW = Date.parse('2026-11-19T12:00:00.000Z');
const isoAgo = (ms) => new Date(NOW - ms).toISOString();
// The measured field: 102 `failed` + 180 `canceled`, none of them carrying a destination pointer.
const FAILED_ROWS = 102;
const CANCELED_ROWS = 180;
const MEASURED_RESIDUAL = FAILED_ROWS + CANCELED_ROWS;
// The oldest record measured on a mirror: a `blocked` job 16.4 days old.
const STRANDED_AGE_MS = 16 * DAY_MS;

const tmpDirs = [];
let prevGitEnv = null;

before(() => {
  prevGitEnv = {
    GIT_CONFIG_NOSYSTEM: process.env.GIT_CONFIG_NOSYSTEM,
    GIT_CONFIG_GLOBAL: process.env.GIT_CONFIG_GLOBAL,
  };
  process.env.GIT_CONFIG_NOSYSTEM = '1';
  process.env.GIT_CONFIG_GLOBAL = '/dev/null';
});

after(() => {
  for (const [key, value] of Object.entries(prevGitEnv || {})) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  for (const dir of tmpDirs) {
    try {
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    } catch (error) {
      void error; /* REPORT: a leftover scratch dir under os.tmpdir() is not a test failure */
    }
  }
});

// --- fixtures ------------------------------------------------------------------------------------

function mkTmp(prefix) {
  // realpath: os.tmpdir() is a symlink on macOS, and `git` compares real paths.
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  tmpDirs.push(dir);
  return dir;
}

function git(cwd, args) {
  const res = spawnSync('git', args, { cwd, encoding: 'utf8', env: { ...sanitizedGitEnv(process.env), ...IDENTITY } });
  if (res.status !== 0) throw new Error(`git ${args.join(' ')} failed in ${cwd}: ${res.stderr || res.stdout}`);
  return res.stdout;
}

// A scratch repository with one commit on `main`. No `.ctm.json`: the landing policy then defaults to
// `main` and the box has no integrator configured, so it IS the integrator.
function mkRepo(prefix) {
  const repo = path.join(mkTmp(prefix), 'repo');
  fs.mkdirSync(repo);
  git(repo, ['init', '-q', '-b', 'main', '.']);
  fs.writeFileSync(path.join(repo, 'README.md'), 'base\n');
  git(repo, ['add', '-A']);
  git(repo, ['commit', '-qm', 'base']);
  return repo;
}

// A mirror: `.ctm.json#landing.integrator` names ANOTHER box, and this clone has no local
// `landing.boxId` — `lib/landing/integrator.js#role`'s "a box with no boxId while an integrator is
// configured is a mirror" (the shape in which stranded jobs were first seen).
function mkMirrorRepo(prefix) {
  const repo = mkRepo(prefix);
  fs.writeFileSync(path.join(repo, '.ctm.json'), `${JSON.stringify({ landing: { integrator: 'other-box' } }, null, 2)}\n`);
  return repo;
}

// A job record shaped like the queue's own (`lib/landing/submit.js`), written through the canonical
// writers so the census reads exactly what production writes. An ACTIVE record is put into `order`
// (that is the state a runner draws from); a terminal one is deliberately NOT.
function seedJob(root, { id, state, branch, ageMs = STRANDED_AGE_MS, ...extra }) {
  const job = {
    contract: store.CONTRACT,
    id,
    repo: root,
    branch,
    tip: null,
    title: `${branch}: seeded`,
    submittedBy: { session: null, pid: process.pid, cwd: root },
    state,
    reason: state === 'blocked' ? 'target_moving' : null,
    priority: 'normal',
    priorityHistory: [],
    preemptions: 0,
    base: null,
    train: null,
    tree: null,
    verdict: null,
    conflictPaths: [],
    conflictPreview: null,
    overlapWithTarget: [],
    policySource: 'refs/heads/main',
    runnerPid: null,
    timestamps: { queued: isoAgo(ageMs), gated: isoAgo(ageMs) },
    gateLog: null,
    ...extra,
  };
  queue.writeJob(root, job);
  if (queue.ACTIVE_STATES.includes(state)) queue.writeQueue(root, [...queue.readQueue(root).order, id]);
  return job;
}

// The measured field, byte for byte: 102 `failed` + 180 `canceled`, no pointers, no `order` entry.
function seedMeasuredShape(root) {
  for (let index = 1; index <= FAILED_ROWS; index += 1) seedJob(root, { id: `res-failed-${index}`, state: 'failed', branch: `lane/failed-${index}`, ageMs: 18.9 * DAY_MS });
  for (let index = 1; index <= CANCELED_ROWS; index += 1) seedJob(root, { id: `res-canceled-${index}`, state: 'canceled', branch: `lane/canceled-${index}`, ageMs: 19 * DAY_MS });
}

// Run the verb the box-local beat spawns (`lib/fleet-origin-follower.js#accountArgv`), which is what
// WRITES the census `land status` renders.
function landAccount(repo) {
  const run = spawnSync(process.execPath, [LAND, 'account', '--json'], {
    cwd: repo,
    encoding: 'utf8',
    env: { ...sanitizedGitEnv(process.env), ...IDENTITY },
  });
  assert.equal(run.status, 0, `land account --json exited ${run.status}: ${run.stderr}`);
  return JSON.parse(run.stdout);
}

function landStatus(repo, args = []) {
  const run = spawnSync(process.execPath, [LAND, 'status', ...args], {
    cwd: repo,
    encoding: 'utf8',
    env: { ...sanitizedGitEnv(process.env), ...IDENTITY },
  });
  assert.equal(run.status, 0, `land status ${args.join(' ')} exited ${run.status}: ${run.stderr}`);
  return { text: run.stdout, json: args.includes('--json') ? JSON.parse(run.stdout) : null };
}

// How many entries `<root>/runner/` holds — the "runner/ empty", read through the lease module's
// own path so the test cannot disagree with the alarm about where a lease lives. A missing directory is
// zero entries, never a throw.
function runnerEntries(root) {
  const dir = lease.runnerDir(root);
  return fs.existsSync(dir) ? fs.readdirSync(dir).length : 0;
}

// An alarm tick wired to a counting notifier — the ONLY thing a caller can observe, so "alarms zero
// times" and "alarms once" are numbers, not impressions.
function alarmProbe({ root, role, box }) {
  const seen = [];
  const tick = unaccountedAlarm.createUnaccountedAlarmTick({
    root,
    role,
    box,
    notify: (payload) => seen.push(payload),
    // A logger that swallows nothing: a REPORT line would mean the whole tick body threw.
    logger: { warn: (line) => seen.push({ report: line }) },
  });
  return { tick, seen, alarms: () => seen.filter((row) => row && row.category === 'landing_unaccounted') };
}

// --- `unaccounted[]` with ageMs + severity, never windowed, never capped ------------------

describe('`land status --json` carries the uncapped, unwindowed `unaccounted[]`', () => {
  test('the measured field plus one stranded job: 283 rows beside an EMPTY `jobs[]`', () => {
    const repo = mkRepo('landing-unaccounted-json-');
    const root = store.landingDir(repo);
    seedMeasuredShape(root);
    seedJob(root, { id: 'stranded-blocked', state: 'blocked', branch: 'lane/stranded' });
    landAccount(repo);

    const { json } = landStatus(repo, ['--json']);

    // The window and the cap are REAL, and they are the silent-drop mechanism: the terminal
    // `jobs[]` selection shows nothing at all for this store.
    assert.equal(readModels.STATUS_WINDOW_MS, DAY_MS, 'the window this list must NOT be subject to');
    assert.equal(readModels.STATUS_LIMIT, 50, 'the cap this list must NOT be subject to');
    assert.equal(json.jobs.length, 0, '`jobs[]` drops every terminal row past 24 h — the defect');
    // ... while the side list carries them all: over the cap, and including a 16-day-old job.
    assert.equal(json.unaccounted.length, MEASURED_RESIDUAL + 1, 'uncapped: one row per unaccounted record');
    assert.equal(json.unaccounted.length > readModels.STATUS_LIMIT, true, 'more rows than the cap allows');

    const stranded = json.unaccounted.find((row) => row.id === 'stranded-blocked');
    assert.ok(stranded, 'the 16-day-old job appears');
    assert.equal(stranded.severity, 'structural', 'unfinished work, and this is the severity that alarms');
    assert.equal(stranded.reason, 'blocked-unfinished');
    assert.equal(typeof stranded.ageMs, 'number', 'every row carries its age');
    // The attribute, not a fifth bucket: the classifier's own count is untouched by the split.
    assert.equal(json.accounting.counts.unaccounted, MEASURED_RESIDUAL + 1);
    assert.equal(json.accounting.boxRole, 'integrator');
    assert.equal(typeof json.accounting.at, 'number');

    // Every row carries both fields — a severity and an age — and exactly two severities exist.
    assert.deepEqual(
      [...new Set(json.unaccounted.map((row) => row.severity))].sort(),
      ['residual', 'structural'],
    );
    assert.equal(json.unaccounted.every((row) => row.severity === 'structural' || row.severity === 'residual'), true);
    assert.equal(json.unaccounted.every((row) => typeof row.ageMs === 'number'), true);
  });

  test('a 16-day-old record reports ageMs as an EXACT number of milliseconds (the row is not stored)', () => {
    const repo = mkRepo('landing-unaccounted-age-');
    const root = store.landingDir(repo);
    seedJob(root, { id: 'stranded-blocked', state: 'blocked', branch: 'lane/stranded', ageMs: STRANDED_AGE_MS });
    landAccount(repo);

    // The reader is PURE over the census and the caller's clock (the rule: the age is recomputed on
    // every read, never stored), so the same census read twice at different clocks gives two ages.
    const rows = readModels.unaccountedRows(store.readJsonSafe(path.join(root, 'accounting.json')), { now: NOW });
    assert.equal(rows.length, 1);
    assert.equal(rows[0].id, 'stranded-blocked');
    assert.equal(rows[0].ageMs, STRANDED_AGE_MS);
    assert.equal(rows[0].firstSeenAt, new Date(NOW - STRANDED_AGE_MS).toISOString());
    assert.equal(readModels.unaccountedRows(store.readJsonSafe(path.join(root, 'accounting.json')), { now: NOW + HOUR_MS })[0].ageMs, STRANDED_AGE_MS + HOUR_MS);
  });

  test('a box with no census at all still answers: zero rows, `accounting: null`, no store created', () => {
    const repo = mkRepo('landing-unaccounted-nocensus-');
    const root = store.landingDir(repo);
    fs.mkdirSync(root, { recursive: true });

    const status = accountingCli.unaccountedStatus(root, NOW);

    assert.equal(status.present, false);
    assert.equal(status.rows.length, 0);
    assert.equal(status.accounting, null);
    // A read never creates the artifact it reports on.
    assert.equal(fs.existsSync(path.join(root, 'accounting.json')), false);
  });
});

// --- The human line ----------------------------------------------------------------------

describe('the human `land status` prints the `unaccounted:` line', () => {
  test('`unaccounted: N structural (oldest Xd), M residual`, exactly', () => {
    const repo = mkRepo('landing-unaccounted-line-');
    const root = store.landingDir(repo);
    seedMeasuredShape(root);
    seedJob(root, { id: 'stranded-blocked', state: 'blocked', branch: 'lane/stranded' });
    landAccount(repo);

    // Exact, with an injected clock: the line is deterministic and its shape is pinned character for
    // character, in the same `parked: N` family the reader already knows.
    const lines = accountingCli.unaccountedLines(accountingCli.unaccountedStatus(root, NOW), NOW);
    assert.equal(lines[0], 'unaccounted: 1 structural (oldest 16d 0h), 282 residual');
    assert.deepEqual(lines, [
      'unaccounted: 1 structural (oldest 16d 0h), 282 residual',
      '  stranded-blocked blocked lane/stranded blocked-unfinished 16d 0h',
    ]);

    // ... and the verb really prints it (the real clock is not NOW, so the age digits are matched, not
    // compared — the COUNT and the shape are the assertion).
    const { text } = landStatus(repo);
    assert.match(text, /^unaccounted: 1 structural \(oldest \d+d \d+h\), 282 residual$/m);
    assert.match(text, /^ {2}stranded-blocked blocked lane\/stranded blocked-unfinished \d+d \d+h$/m);
    // The parked line it is modelled on is still printed beside it.
    assert.match(text, /^parked: 0$/m);
  });

  test('the count line still prints on a box with no census (and says so, once)', () => {
    const repo = mkRepo('landing-unaccounted-line-none-');
    const root = store.landingDir(repo);
    fs.mkdirSync(root, { recursive: true });

    const lines = accountingCli.unaccountedLines(accountingCli.unaccountedStatus(root, NOW), NOW);

    assert.deepEqual(lines, [
      'unaccounted: 0 structural (oldest none), 0 residual',
      '  (no accounting.json — the census pass has not run on this box)',
    ]);
  });
});

// --- Only `structural` alarms, and it names the box --------------------------------------

describe('the alarm fires on `structural` only', () => {
  test('the MEASURED shape (102 failed + 180 canceled, no pointers) alarms ZERO times', () => {
    const repo = mkRepo('landing-unaccounted-residual-');
    const root = store.landingDir(repo);
    seedMeasuredShape(root);
    // The residual rows are what the census calls them: listed, never alarming.
    const census = landAccount(repo);
    assert.equal(census.counts.unaccounted, MEASURED_RESIDUAL, 'all 282 are unaccounted ...');
    assert.equal(census.unaccounted.filter((row) => row.severity === 'structural').length, 0, '... and none is structural');
    assert.equal(census.unaccounted.filter((row) => row.severity === 'residual').length, MEASURED_RESIDUAL);

    const probe = alarmProbe({ root, role: 'integrator', box: 'box-integrator' });
    // Three ticks — the timer fires five times an interval, so a residual-only box must stay silent
    // however often it is asked.
    probe.tick.tickOnce(NOW);
    probe.tick.tickOnce(NOW + HOUR_MS);
    probe.tick.tickOnce(NOW + 2 * HOUR_MS);

    assert.equal(probe.alarms().length, 0, 'an alarm on residual rows would fire for ever and be ignored');
    assert.deepEqual(probe.seen, [], 'nothing was pushed and nothing was REPORTed');
  });

  test('ONE `blocked` job alarms once, names the box, and re-fires only after the interval', () => {
    const repo = mkRepo('landing-unaccounted-structural-');
    const root = store.landingDir(repo);
    seedJob(root, { id: 'stranded-blocked', state: 'blocked', branch: 'lane/stranded' });
    landAccount(repo);

    const probe = alarmProbe({ root, role: 'integrator', box: 'box-integrator' });
    const first = probe.tick.tickOnce(NOW);

    assert.ok(first, 'a structural row must alarm on the first tick');
    assert.equal(first.category, 'landing_unaccounted');
    assert.equal(first.severity, 'high');
    assert.equal(first.box, 'box-integrator', 'the alarm NAMES the box');
    assert.equal(first.role, 'integrator');
    assert.deepEqual(first.reasons, ['structural-unaccounted']);
    assert.equal(first.structural, 1);
    assert.equal(first.residual, 0);
    assert.deepEqual(first.structuralIds, ['stranded-blocked']);
    assert.equal(first.oldestAgeMs, STRANDED_AGE_MS);
    assert.equal(probe.alarms().length, 1, 'exactly one push');

    // Inside the interval a re-tick is deduped: an alarm nobody acted on is re-raised on the INTERVAL,
    // not on every tick (one push an hour, not one push every five minutes).
    assert.equal(probe.tick.tickOnce(NOW + HOUR_MS - 1), null, 'deduped inside the interval');
    assert.equal(probe.alarms().length, 1);
    const again = probe.tick.tickOnce(NOW + unaccountedAlarm.UNACCOUNTED_ALARM_INTERVAL_MS + 1);
    assert.ok(again, 're-fires after the interval');
    assert.equal(probe.alarms().length, 2);
  });

  test('a MIRROR alarms too — the box the stranded jobs were found on', () => {
    const repo = mkMirrorRepo('landing-unaccounted-mirror-');
    const root = store.landingDir(repo);
    // An ACTIVE job on a mirror: this box cannot drain it, which the census calls structural.
    seedJob(root, { id: 'mirror-orphan', state: 'queued', branch: 'lane/orphan' });
    const census = landAccount(repo);
    assert.equal(census.boxRole, 'mirror', 'the scratch repo is a mirror');
    assert.deepEqual(census.unaccounted.map((row) => [row.id, row.reason, row.severity]), [['mirror-orphan', 'mirror-cannot-drain', 'structural']]);

    const probe = alarmProbe({ root, role: 'mirror', box: 'box-mirror' });
    const first = probe.tick.tickOnce(NOW);

    assert.ok(first, 'the alarm is NOT integrator-gated');
    assert.equal(first.box, 'box-mirror');
    assert.equal(first.role, 'mirror');
    assert.equal(first.reasons.includes('structural-unaccounted'), true);
    assert.equal(probe.alarms().length, 1);
  });

  test('the decision is PURE over its facts: residual-only is silent at any size, one structural is not', () => {
    const residualOnly = { structural: 0, residual: 100000, structuralIds: [], oldestStructuralAgeMs: null, orderDepth: 0, runnerLive: false, role: 'mirror', box: 'box-mirror' };
    assert.equal(unaccountedAlarm.unaccountedAlarm(residualOnly), null);
    assert.equal(unaccountedAlarm.unaccountedAlarm({ ...residualOnly, structural: 1, structuralIds: ['a'] }).reasons.includes('structural-unaccounted'), true);
  });
});

// --- `order` non-empty with no live runner ------------------------------------------------

describe('a non-empty `order` with no live runner alarms (`runner/` empty)', () => {
  test('a runnable job nothing draws: alarm names the box, and a live lease silences it', () => {
    const repo = mkRepo('landing-unaccounted-runner-');
    const root = store.landingDir(repo);
    // ACTIVE and in `order` — DRAINABLE on an integrator, so it is NOT in `unaccounted[]` at all: this
    // alarm is about the RUNNER, and nothing else could report it.
    seedJob(root, { id: 'waiting-job', state: 'queued', branch: 'lane/waiting' });
    const census = landAccount(repo);
    assert.equal(census.counts.unaccounted, 0, 'a queued job in `order` is drainable here, not unaccounted');
    assert.equal(runnerEntries(root), 0, '`runner/` is empty');

    const facts = unaccountedAlarm.readUnaccountedFacts(root, NOW);
    assert.equal(facts.orderDepth, 1);
    assert.equal(facts.runnerLive, false);

    const silent = alarmProbe({ root, role: 'integrator', box: 'box-integrator' });
    const alarm = silent.tick.tickOnce(NOW);

    assert.ok(alarm, 'work in `order` and nothing drawing it must alarm');
    assert.deepEqual(alarm.reasons, ['order-without-runner']);
    assert.equal(alarm.box, 'box-integrator');
    assert.equal(alarm.orderDepth, 1);
    assert.equal(alarm.runnerLive, false);
    assert.equal(alarm.structural, 0, 'the runner condition is its own reason, not a structural row');

    // NEGATIVE CONTROL: the same store with a LIVE runner lease is silent — the alarm measures the
    // runner's own verdict, so a draining box never pushes.
    const held = lease.claim(root, { jobId: null, host: 'box-integrator' });
    assert.ok(held, 'the scratch runner took the lease');
    try {
      assert.equal(unaccountedAlarm.readUnaccountedFacts(root, NOW).runnerLive, true);
      const live = alarmProbe({ root, role: 'integrator', box: 'box-integrator' });
      assert.equal(live.tick.tickOnce(NOW), null, 'a live runner silences the alarm');
      assert.deepEqual(live.seen, []);
    } finally {
      assert.equal(lease.release(root, held.token), true, 'the scratch runner released the lease');
    }
    assert.equal(unaccountedAlarm.readUnaccountedFacts(root, NOW).runnerLive, false);
  });
});

// --- the arming seam: every box, integrator or mirror ----------------------------------

describe('the arming seam — armed on every box, not inside the integrator gate', () => {
  test('the gate is fixTickArmable WITHOUT a box role: only a non-writer instance skips it, a mirror does not', () => {
    const saved = process.env.CTM_INSTANCE_TAG;
    try {
      // The integrator gate the fixer and fence ticks use, spelled with the role it is handed there.
      assert.equal(fixTickArmable(undefined, { role: { role: 'mirror' }, instanceRole: 'primary' }), false, 'a mirror fails THAT gate');
      assert.equal(fixTickArmable(undefined, { role: { role: 'integrator' }, instanceRole: 'primary' }), true);
      process.env.CTM_INSTANCE_TAG = 'primary';
      assert.equal(fixTickArmable(undefined, { instanceRole: 'primary' }), true, 'with no role argument a real (writer) box arms it — mirror or not');
      // ... and a dev instance (which shares the primary's landing root) is the ONE box that skips it.
      assert.equal(fixTickArmable('dev-1', { instanceRole: 'primary' }), false);
      assert.equal(fixTickArmable('', { instanceRole: 'primary' }), true, 'an unset tag is a real box, not a dev instance');
      // A non-writer INSTANCE role skips it too (a test-booted server shares the primary's root).
      assert.equal(fixTickArmable(undefined, { instanceRole: 'test' }), false);
    } finally {
      if (saved === undefined) delete process.env.CTM_INSTANCE_TAG;
      else process.env.CTM_INSTANCE_TAG = saved;
    }
  });

  test('lib/api/fleet.js arms it OUTSIDE (before) the integrator gate, and stops the old tick first', () => {
    const source = fs.readFileSync(path.join(__dirname, '..', 'lib', 'api', 'fleet.js'), 'utf8');
    const gate = source.indexOf('fixTickArmable(undefined, { role: boxRole, instanceRole: resolvedInstanceRole })');
    const arm = source.indexOf('armUnaccountedAlarm({ repoRoot, boxRole, effects: resolverEffects, instanceRole: resolvedInstanceRole })');
    assert.ok(gate > 0, 'the integrator gate is spelled in configure()');
    assert.ok(arm > 0, 'the stranded-work alarm is armed by name');
    assert.ok(arm < gate, 'and it is armed BEFORE that gate — armed on every box');
    // The construction, the period flag and the notifier live in the same module, so the arming call is
    // the only place that decides, and a re-configure stops the previous tick before it arms another.
    assert.ok(source.includes('createUnaccountedAlarmTick({'), 'the tick is constructed from the alarm module');
    assert.ok(source.includes('landingState.landingDir(repoRoot)'), 'against the same landing root the census writes');
    assert.ok(source.includes('buildUnaccountedAlarmNotifier('), 'and delivered through the phone/desktop seam');
    assert.strictEqual(source.match(/_unaccountedAlarmTick\.stop\(\)/g).length, 1, 'stopped exactly once');
    assert.ok(source.indexOf('stopArmableTicks();') < arm, 'the stop runs at the top of configure(), before the arm');
  });

  test('armUnaccountedAlarm arms on a real box, names the box in the push, and skips a dev instance', () => {
    const repo = mkRepo('landing-unaccounted-arm-');
    const root = store.landingDir(repo);
    seedJob(root, { id: 'stranded-blocked', state: 'blocked', branch: 'lane/stranded' });
    landAccount(repo);
    const pushed = [];
    const savedTag = process.env.CTM_INSTANCE_TAG;
    const savedLog = console.log;
    try {
      process.env.CTM_INSTANCE_TAG = 'primary';
      // A MIRROR role, deliberately: this is the box the stranded jobs were found on, and the tick must
      // still be armed there (the whole point). `instanceRole` names a real writer box, since
      // a plain node --test process resolves `test` and would (correctly) arm nothing.
      const tick = fleetApi.armUnaccountedAlarm({
        repoRoot: repo,
        boxRole: { role: 'mirror', boxId: 'box-mirror' },
        effects: { notifyCodeRed: (payload) => { pushed.push(payload); } },
        instanceRole: 'primary',
      });
      assert.ok(tick, 'a real box arms the tick');
      try {
        const alarm = tick.tickOnce(NOW);
        assert.ok(alarm, 'the structural row the census wrote is raised on the first tick');
        assert.equal(alarm.box, 'box-mirror', 'the payload NAMES the box');
        assert.equal(alarm.role, 'mirror');
        assert.equal(pushed.length, 1, 'exactly one push');
        assert.match(pushed[0].id, /^landing-unaccounted:box-mirror:/);
        assert.match(pushed[0].privatePreview, /box-mirror/);
        assert.match(pushed[0].privatePreview, /1 structural/);
        assert.match(pushed[0].privatePreview, /land status/);
      } finally {
        assert.equal(tick.stop(), true, 'and the test stops its own timer');
      }
      // A dev instance shares the primary's landing root, so it arms nothing at all — either half of the
      // gate refuses it: the dev tag, and the non-writer `dev` instance role.
      process.env.CTM_INSTANCE_TAG = 'dev-1';
      console.log = () => {}; /* the skip is REPORTed on stdout; TAP must not see it */
      assert.equal(
        fleetApi.armUnaccountedAlarm({ repoRoot: repo, boxRole: { role: 'integrator', boxId: 'box-a' }, effects: {}, instanceRole: 'dev' }),
        null,
        'a dev instance is the one box that arms nothing',
      );
      assert.equal(
        fleetApi.armUnaccountedAlarm({ repoRoot: repo, boxRole: { role: 'integrator', boxId: 'box-a' }, effects: {}, instanceRole: 'test' }),
        null,
        'a test-booted server arms nothing either',
      );
    } finally {
      console.log = savedLog;
      if (savedTag === undefined) delete process.env.CTM_INSTANCE_TAG;
      else process.env.CTM_INSTANCE_TAG = savedTag;
    }
  });

  test('unaccountedAlarmSummary names the box and keeps the structural count apart from residual', () => {
    const line = fleetApi.unaccountedAlarmSummary({
      box: 'box-mirror', role: 'mirror', reasons: ['structural-unaccounted'],
      structural: 1, residual: 282, oldestAgeMs: 16 * DAY_MS, orderDepth: 0, runnerLive: false, structuralIds: ['a', 'b'],
    });
    assert.match(line, /box box-mirror \(mirror\)/);
    assert.match(line, /1 structural, oldest 16d, 282 residual/);
    assert.match(line, /\[a, b\]/);
    assert.match(line, /re-run: land status$/);
    // A residual-only box never reaches this line (the decision returns null), and the summary says
    // "unnamed" rather than dropping the box clause when no id was resolved.
    assert.match(fleetApi.unaccountedAlarmSummary({ reasons: ['order-without-runner'], orderDepth: 1 }), /box unnamed \(integrator\)/);
  });
});

// --- a fixture-booted server arms no landing writer -----------------------------------------
//
// The stale-worktree re-mint: a CTM server booted by a TEST had repoRoot = the checkout itself, so its
// `<git common dir>/landing` was the REAL shared store and it re-minted real `quarantine_fix` requests
// from its own stale ledger. `configure` now resolves the INSTANCE role ONCE and refuses every landing
// writer on a non-writer role. These cases drive `configure` against a SCRATCH repo and observe the one
// side effect that is a timer — the fixer tick's `setInterval` — so nothing real is started or written.
describe('configure arms landing writers only on a writer instance', () => {
  test('a `test`-role instance arms no landing writer and writes no landing state', () => {
    const repo = mkRepo('landing-writer-r1-');
    const landingRoot = store.landingDir(repo);
    const calls = [];
    const realSetInterval = global.setInterval;
    const savedReaper = process.env.CTM_ONEOFF_REAPER;
    try {
      process.env.CTM_ONEOFF_REAPER = '0'; // keep the reaper (and its ledger build) out of this observation
      global.setInterval = (fn, ms) => { calls.push(ms); return { unref() {} }; };
      fleetApi.configure({ repoRoot: repo, dataDir: '', instanceRole: 'test', resolverEffects: {} });
      assert.deepEqual(calls, [], 'a test instance arms NO landing timer');
      assert.equal(fs.existsSync(landingRoot), false, 'and writes no `<common>/landing` state');
    } finally {
      global.setInterval = realSetInterval;
      if (savedReaper === undefined) delete process.env.CTM_ONEOFF_REAPER; else process.env.CTM_ONEOFF_REAPER = savedReaper;
      fleetApi.configure({ repoRoot: repo, dataDir: '', instanceRole: 'test', resolverEffects: null });
    }
  });

  test('a `primary`-role instance on the same scratch repo DOES arm the fixer tick', () => {
    const repo = mkRepo('landing-writer-r2-');
    const landingRoot = store.landingDir(repo);
    const calls = [];
    const realSetInterval = global.setInterval;
    const savedReaper = process.env.CTM_ONEOFF_REAPER;
    try {
      process.env.CTM_ONEOFF_REAPER = '0';
      global.setInterval = (fn, ms) => { calls.push(ms); return { unref() {} }; };
      fleetApi.configure({ repoRoot: repo, dataDir: '', instanceRole: 'primary', resolverEffects: {} });
      assert.ok(calls.includes(30000), 'the fixer tick (30 s) is armed on a real instance');
      // The writer path's ONE write is the recovery seams' own empty `<landing>/logs` dir
      // (`fenceRecoveryLaunch` → `ensureLogsDir`); arming alone mints no queue, job or fix-request
      // state (that is the tick's job at run time, never configure's).
      assert.deepEqual(fs.readdirSync(landingRoot), ['logs'], 'arming writes only the recovery log dir');
    } finally {
      global.setInterval = realSetInterval;
      if (savedReaper === undefined) delete process.env.CTM_ONEOFF_REAPER; else process.env.CTM_ONEOFF_REAPER = savedReaper;
      fleetApi.configure({ repoRoot: repo, dataDir: '', instanceRole: 'test', resolverEffects: null });
    }
  });
});

// --- the timer itself ---------------------------------------------------------------------------

describe('the alarm timer', () => {
  test('start() is idempotent, unrefs, and stop() clears it', () => {
    const repo = mkRepo('landing-unaccounted-timer-');
    const root = store.landingDir(repo);
    const tick = unaccountedAlarm.createUnaccountedAlarmTick({ root, role: 'integrator', box: 'box-integrator' });

    const timer = tick.start();
    assert.ok(timer, 'the timer armed');
    assert.equal(typeof timer.unref, 'function');
    assert.equal(tick.start(), timer, 'a second start() never arms a second interval');
    assert.equal(tick.stop(), true);
    assert.equal(tick.stop(), false, 'the second stop is a no-op');
  });
});
