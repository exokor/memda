'use strict';

// tools/landing-census.js is a
// READ-ONLY report. These tests drive it against a small fixture landing dir built here in a temp
// dir, so every field is pinned to an exact number without reading the integrator's own landing
// dir, and a before/after snapshot proves the run wrote nothing.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { describe, it, after, before } = require('node:test');

const census = require('../tools/landing-census');

const SINCE = '2026-01-01T00:00:00.000Z';
const UNTIL = '2026-01-01T06:00:00.000Z';
const DNF = 'did not finish — landing'; // U+2014, the runner's own spelling.
// The boundary its window fixture straddles.
const WSINCE = '2026-03-01T00:00:00.000Z';
const WUNTIL = '2026-03-02T00:00:00.000Z';

const tmpDirs = [];
after(() => { for (const dir of tmpDirs) fs.rmSync(dir, { recursive: true, force: true }); });

function tempDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'landing-census-'));
  tmpDirs.push(dir);
  return dir;
}

// --- fixture --------------------------------------------------------------------------------------

function job(over) {
  return Object.assign({ contract: 1, timestamps: { queued: SINCE } }, over);
}

function writeJson(dir, name, value) {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, name), JSON.stringify(value, null, 1));
}

// Every job below is queued at SINCE (inside the window) unless stated. Four land, one cancels, one
// fails, five stay queued with open holds.
function buildFixture() {
  const dir = tempDir();
  const jobs = path.join(dir, 'jobs');
  fs.mkdirSync(jobs, { recursive: true });
  const write = (j) => writeJson(jobs, `${j.id}.json`, j);

 // Three landed jobs and a fourth landed job that also carries an untraceable hold row.
  write(job({
    id: 'job-land-1',
    state: 'landed',
    timestamps: { queued: SINCE, started: '2026-01-01T00:00:20.000Z', gated: '2026-01-01T00:02:00.000Z', landed: '2026-01-01T00:03:00.000Z' },
    tipHistory: [{ tip: 'a', replacedAt: '2026-01-01T00:30:00.000Z' }, { tip: 'b', replacedAt: '2026-01-01T00:45:00.000Z' }],
  }));
  write(job({
    id: 'job-land-2',
    state: 'landed',
    timestamps: { queued: SINCE, started: '2026-01-01T00:01:00.000Z', gated: '2026-01-01T00:04:00.000Z', landed: '2026-01-01T00:06:00.000Z' },
  }));
  write(job({
    id: 'job-land-3',
    state: 'landed',
    timestamps: { queued: SINCE, started: '2026-01-01T00:02:00.000Z', gated: '2026-01-01T00:03:00.000Z', landed: '2026-01-01T00:10:00.000Z' },
  }));
 // Landed, and its closed hold's wake names one untraceable row.
  write(job({
    id: 'job-untrace-2',
    state: 'landed',
    timestamps: { queued: SINCE, started: '2026-01-01T00:00:10.000Z', gated: '2026-01-01T00:00:30.000Z', landed: '2026-01-01T00:01:00.000Z' },
    holdHistory: [{
      reason: 'gate_failed',
      since: '2026-01-01T00:00:00.000Z',
      released_at: '2026-01-01T00:30:00.000Z',
      escalate: { why: 'submitter_not_local', at: '2026-01-01T00:00:00.000Z' },
      attributed: { wake: 'ejected: quarantined by (not found in this branch history)' },
    }],
  }));

 // Canceled with a closed conflict hold.
  write(job({
    id: 'job-cancel-1',
    state: 'canceled',
    timestamps: { queued: SINCE, canceled: '2026-01-01T02:00:00.000Z' },
    holdHistory: [{
      reason: 'conflict',
      since: '2026-01-01T00:30:00.000Z',
      released_at: '2026-01-01T01:30:00.000Z',
      escalate: { why: 'submitter_absent', at: '2026-01-01T00:30:00.000Z' },
    }],
  }));

 // Failed with an open-shaped hold: it ends at the terminal timestamp, not at NOW.
  write(job({
    id: 'job-fail-1',
    state: 'failed',
    timestamps: { queued: SINCE, failed: '2026-01-01T01:00:00.000Z' },
    hold: { reason: 'gate_failed', since: '2026-01-01T00:30:00.000Z', escalate: { why: 'submitter_not_local' } },
  }));

 // Queued, parked 5 h on a gate_failed hold with nothing after it -> idle.
  write(job({
    id: 'job-queued-1',
    state: 'queued',
    hold: { reason: 'gate_failed', since: '2026-01-01T01:00:00.000Z', escalate: { why: 'submitter_not_local' } },
  }));
 // Queued with a hold, but a retip AFTER the hold began -> not idle.
  write(job({
    id: 'job-queued-2',
    state: 'queued',
    hold: { reason: 'gate_failed', since: '2026-01-01T01:00:00.000Z', escalate: { why: 'submitter_absent' } },
    tipHistory: [{ tip: 'z', replacedAt: '2026-01-01T03:00:00.000Z' }],
  }));
 // Queued with an open hold younger than 2 h -> not idle.
  write(job({
    id: 'job-queued-3',
    state: 'queued',
    hold: { reason: 'quarantine_release_unvalidated', since: '2026-01-01T05:30:00.000Z', escalate: { why: 'submitter_absent' } },
  }));
 // Queued with an attention raise after the hold began -> not idle.
  write(job({
    id: 'job-queued-4',
    state: 'queued',
    hold: { reason: 'gate_failed', since: '2026-01-01T00:00:00.000Z', escalate: { why: 'submitter_not_local' } },
    attention: { raised_at: '2026-01-01T03:00:00.000Z' },
  }));
 // Queued, parked 6 h, and its job-level wake names the untraceable row TWICE; no escalate -> "(none)".
  write(job({
    id: 'job-untrace-1',
    state: 'queued',
    hold: { reason: 'quarantine_release_unvalidated', since: '2026-01-01T00:00:00.000Z' },
    attributed: {
      wake: 'QUARANTINE RELEASE REFUSED\n  quarantined by (not found in this branch history)\n  quarantined by (not found in this branch history)',
    },
  }));

 // A job with no `queued` timestamp is never in the window.
  write(job({ id: 'job-noqueued-1', state: 'queued', timestamps: {} }));

 // Non-JSON and malformed files must be skipped, not thrown on.
  fs.writeFileSync(path.join(jobs, 'README.txt'), 'not a job\n');
  fs.writeFileSync(path.join(jobs, 'broken.json'), '{ this is not json');
 // A well-formed JSON document that is not a job object (here `null`) has no fields to read and is
 // skipped like the malformed ones — it must not add a window job nor make a reader throw.
  fs.writeFileSync(path.join(jobs, 'null.json'), 'null');

 // Metrics: three verify rows, one preemption, one torn line, one unrelated event.
  const metrics = path.join(dir, 'metrics');
  fs.mkdirSync(metrics, { recursive: true });
  fs.writeFileSync(path.join(metrics, '2026-01-01.jsonl'), [
    '{"contract":2,"event":"verify","verdict":"PASS","seconds":120,"advanced":true,"at":"2026-01-01T01:00:00.000Z"}',
    '{"contract":2,"event":"verify","verdict":"FAIL","seconds":60,"advanced":false,"at":"2026-01-01T02:00:00.000Z"}',
    '{"contract":2,"event":"verify","verdict":"FAIL","seconds":180,"advanced":false,"at":"2026-01-01T03:00:00.000Z"}',
    '{"contract":2,"event":"verify_preempted","at":"2026-01-01T04:00:00.000Z"}',
    '{ torn line',
    'null',
    '[1,2,3]',
    '17',
    '{"contract":2,"event":"queue_depth","at":"2026-01-01T05:00:00.000Z"}',
    '',
  ].join('\n'));

  // Logs: four distinct unlinted trains from the runner log (one line repeated), and three broker
  // "admission expired" lines across two per-train lint logs. The brief lists runner-*.log; design
  // Measures `expiredLines` across ALL logs, where the per-train lint transcript writes them,
  // so the fixture pins the sum. Two of the trains use the runner's `train-<ulid>` spelling, so an
  // id pattern that stops at "-" is caught here.
  //
  // Every row below is dated by the job its id names (the DNF train id, or the log file's own
  // `<jobid>.log`/`train-<jobid>.log` name) — all inside SINCE..UNTIL, so the windowed counts equal
  // the unwindowed ones and the fixture keeps exercising the earlier numbers.
  const logs = path.join(dir, 'logs');
  fs.mkdirSync(logs, { recursive: true });
  fs.writeFileSync(path.join(logs, 'runner-2026-01-01T00-00-00-000Z-100.log'), [
    `land: train job-land-1: land-first: ctm-lint, memda-lint ${DNF}; the verifier covers it`,
    `land: train job-land-2: land-first: oss-lint ${DNF}; the verifier covers it`,
    `land: train job-land-1: land-first: ctm-lint ${DNF}; the verifier covers it`,
    `land: train train-job-land-3: land-first: [object Object] ${DNF}; the verifier covers it`,
    `land: train train-job-untrace-2: land-first: [object Object] ${DNF}; the verifier covers it`,
    'some unrelated runner chatter',
  ].join('\n'));
  fs.writeFileSync(path.join(logs, 'job-land-1.log'), [
    '[lint-parallel] waiting for a host slot (role admission-lint; capacity 15)',
    '[lint-parallel] admission expired after 120s: usedCpu 19/15, rows 16',
    '[lint-parallel] admission expired after 45s: usedCpu 15/15, rows 14',
    '',
  ].join('\n'));
  fs.writeFileSync(path.join(logs, 'train-job-land-2.log'), [
    '[lint-parallel] admission expired after 120s: usedCpu 19/15, rows 17',
    '',
  ].join('\n'));
  fs.writeFileSync(path.join(logs, 'runner-notes.txt'), 'admission expired after 9s (not a .log file)\n');

  return dir;
}

// A landing dir whose unlinted / expired / verify rows straddle the WSINCE..WUNTIL boundary,
// plus rows with no determinable time at all. DNF rows carry a line stamp when they must be dated
// without a job; the rest are dated by their train's job (or their log file's job). See the comments
// on the rows below for which source each one exercises.
function buildWindowFixture() {
  const dir = tempDir();
  const jobs = path.join(dir, 'jobs');
  fs.mkdirSync(jobs, { recursive: true });
  const write = (j) => writeJson(jobs, `${j.id}.json`, j);
  write({ contract: 1, id: 'w-in', state: 'landed', timestamps: { queued: '2026-03-01T01:00:00.000Z', landed: '2026-03-01T02:00:00.000Z' } });
  write({ contract: 1, id: 'w-before', state: 'landed', timestamps: { queued: '2026-02-20T01:00:00.000Z', landed: '2026-02-20T02:00:00.000Z' } });
  write({ contract: 1, id: 'w-after', state: 'canceled', timestamps: { queued: '2026-03-05T01:00:00.000Z', canceled: '2026-03-05T02:00:00.000Z' } });

  const logs = path.join(dir, 'logs');
  fs.mkdirSync(logs, { recursive: true });
  fs.writeFileSync(path.join(logs, 'runner-2026-03-01T00-00-00-000Z-1.log'), [
    `2026-03-01T01:30:00.000Z land: train w-stamped-in: land-first: ctm-lint ${DNF}; the verifier covers it`,
    `land: train w-before: land-first: ctm-lint ${DNF}; the verifier covers it`,
    `land: train train-w-after: land-first: ctm-lint ${DNF}; the verifier covers it`,
    `land: train w-untimed: land-first: ctm-lint ${DNF}; the verifier covers it`,
    `2026-03-05T09:00:00.000Z land: train w-stamped-late: land-first: ctm-lint ${DNF}; the verifier covers it`,
  ].join('\n'));
  // An expired row dates from its log file's job; `warm-lint-…` names no job, so it is untimed.
  fs.writeFileSync(path.join(logs, 'w-in.log'), '[lint-parallel] admission expired after 120s: usedCpu 19/15, rows 16\n');
  fs.writeFileSync(path.join(logs, 'w-before.log'), '[lint-parallel] admission expired after 45s: usedCpu 15/15, rows 14\n');
  fs.writeFileSync(path.join(logs, 'warm-lint-deadbeef.log'), '[lint-parallel] admission expired after 9s: usedCpu 1/15, rows 1\n');

  const metrics = path.join(dir, 'metrics');
  fs.mkdirSync(metrics, { recursive: true });
  fs.writeFileSync(path.join(metrics, '2026-03.jsonl'), [
    '{"contract":2,"event":"verify","verdict":"PASS","seconds":120,"advanced":true,"at":"2026-03-01T05:00:00.000Z"}',
    '{"contract":2,"event":"verify","verdict":"FAIL","seconds":60,"advanced":false,"at":"2026-03-01T06:00:00.000Z"}',
    '{"contract":2,"event":"verify","verdict":"FAIL","seconds":180,"advanced":false,"at":"2026-02-15T05:00:00.000Z"}',
    '{"contract":2,"event":"verify","verdict":"PASS","seconds":10,"advanced":true,"at":"2026-03-10T05:00:00.000Z"}',
    '{"contract":2,"event":"verify","verdict":"PASS","seconds":10,"advanced":false}',
    '',
  ].join('\n'));

  return dir;
}

// One train whose DNF line appears twice — first with no line stamp (so it dates from its
// job, before the window), then with a stamp inside the window. The more exact source, the stamp,
// must win, or the train would be lost from its real window.
function buildDupTrainFixture() {
  const dir = tempDir();
  const jobs = path.join(dir, 'jobs');
  fs.mkdirSync(jobs, { recursive: true });
  writeJson(jobs, 'd-dup.json', { contract: 1, id: 'd-dup', state: 'landed', timestamps: { queued: '2026-02-01T00:00:00.000Z', landed: '2026-02-01T01:00:00.000Z' } });
  const logs = path.join(dir, 'logs');
  fs.mkdirSync(logs, { recursive: true });
  fs.writeFileSync(path.join(logs, 'runner-2026-03-01T00-00-00-000Z-1.log'), [
    `land: train d-dup: land-first: ctm-lint ${DNF}; the verifier covers it`,
    `2026-03-01T02:00:00.000Z land: train d-dup: land-first: ctm-lint ${DNF}; the verifier covers it`,
  ].join('\n'));
  return dir;
}

function snapshotTree(dir) {
  const rows = [];
  const walk = (current) => {
    for (const entry of fs.readdirSync(current, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) walk(full);
      else rows.push({ rel: path.relative(dir, full), mtimeMs: fs.statSync(full).mtimeMs, content: fs.readFileSync(full, 'utf8') });
    }
  };
  walk(dir);
  return rows;
}

function capture(fn) {
  const out = [];
  const err = [];
  const stdoutWrite = process.stdout.write;
  const stderrWrite = process.stderr.write;
  process.stdout.write = (chunk) => { out.push(String(chunk)); return true; };
  process.stderr.write = (chunk) => { err.push(String(chunk)); return true; };
  try {
    fn();
  } finally {
    process.stdout.write = stdoutWrite;
    process.stderr.write = stderrWrite;
  }
  return { stdout: out.join(''), stderr: err.join('') };
}

let FIXTURE;
let WINDOW_FIXTURE;
let DUP_TRAIN_FIXTURE;
before(() => {
  FIXTURE = buildFixture();
  WINDOW_FIXTURE = buildWindowFixture();
  DUP_TRAIN_FIXTURE = buildDupTrainFixture();
});

// --- the exact report on the fixture ---------------------------------------------------

describe('landing-census: fixture report', () => {
  it('prints every field with the exact expected numbers', () => {
    const report = census.buildCensus({ landingDir: FIXTURE, since: SINCE, until: UNTIL });

    assert.deepEqual(report.window, { since: SINCE, until: UNTIL, jobs: 11 });

    assert.deepEqual(report.latency, {
      n: 4,
      p50: 180,
      p90: 360,
      p99: 360,
      max: 600,
      queueWait: { p50: 20, p90: 60 },
      gate: { p50: 60, p90: 100 },
    });

    assert.deepEqual(report.held.now, {
      queued: 5,
      held: 5,
      byReason: { gate_failed: 3, quarantine_release_unvalidated: 2 },
    });
    assert.deepEqual(report.held.byReason, [
      { reason: 'gate_failed', holds: 5, jobs: 5, hours: 17, medianH: 5, open: 3 },
      { reason: 'quarantine_release_unvalidated', holds: 2, jobs: 2, hours: 6.5, medianH: 3.25, open: 2 },
      { reason: 'conflict', holds: 1, jobs: 1, hours: 1, medianH: 1, open: 0 },
    ]);
    assert.deepEqual(report.held.byEscalate, [
      { why: 'submitter_not_local', holds: 4, jobs: 4, hours: 12 },
      { why: 'submitter_absent', holds: 3, jobs: 3, hours: 6.5 },
      { why: '(none)', holds: 1, jobs: 1, hours: 6 },
    ]);

    assert.deepEqual(report.terminal, { landed: 4, canceled: 1, failed: 1, queued: 5 });
    assert.deepEqual(report.rework, { retips: 3, retipJobs: 2, canceled: 1, verifyPreempted: 1 });

    assert.deepEqual(report.idle, [
      { jobId: 'job-untrace-1', reason: 'quarantine_release_unvalidated', idleH: 6, why: '(none)' },
      { jobId: 'job-queued-1', reason: 'gate_failed', idleH: 5, why: 'submitter_not_local' },
    ]);

    assert.deepEqual(report.untraceableRows, { jobs: 2, rows: 3, hours: 6.5 });
    // With a window every row is dated (all inside SINCE..UNTIL here), so `untimed` is 0.
    assert.deepEqual(report.unlinted, { trains: 4, expiredLines: 3, untimed: 0 });
    assert.deepEqual(report.verifier, { runs: 3, pass: 1, fail: 2, wallH: 0.1, advances: 1, untimed: 0 });
  });

  it('counts distinct unlinted trains from runner logs, and expired lines across logs', () => {
    const report = census.buildCensus({ landingDir: FIXTURE, since: SINCE, until: UNTIL });
    // job-land-1 (repeated), job-land-2, train-job-land-3 and train-job-untrace-2 are four ids; a
    // `[0-9a-z]+` id pattern would merge the two `train-…` ids into one and report 3.
    assert.equal(report.unlinted.trains, 4);
    assert.equal(report.unlinted.expiredLines, 3); // 2 in job-land-1.log, 1 in train-job-land-2.log
  });
});

// --- read-only ----------------------------------------------------------------------------

describe('landing-census: read-only', () => {
  it('a run leaves the fixture dir byte-identical with unchanged mtimes', () => {
    const before = snapshotTree(FIXTURE);
    census.buildCensus({ landingDir: FIXTURE, since: SINCE, until: UNTIL });
    census.renderJson(census.buildCensus({ landingDir: FIXTURE, since: SINCE, until: UNTIL }));
    capture(() => census.main(['--landing-dir', FIXTURE, '--since', SINCE, '--until', UNTIL, '--json']));
    assert.deepEqual(snapshotTree(FIXTURE), before);
  });
});

// --- args, renderers, CLI -------------------------------------------------------------------------

describe('landing-census: args and renderers', () => {
  it('parseArgs reads --landing-dir, --since, --until and --json', () => {
    assert.deepEqual(census.parseArgs(['--landing-dir', '/tmp/x', '--since', SINCE, '--until', UNTIL, '--json']), {
      landingDir: path.resolve('/tmp/x'), since: SINCE, until: UNTIL, json: true,
    });
    assert.deepEqual(census.parseArgs([]), { landingDir: null, since: null, until: null, json: false });
  });

  it('main --json emits parseable JSON matching buildCensus when --until is given', () => {
    const { stdout } = capture(() => census.main(['--landing-dir', FIXTURE, '--since', SINCE, '--until', UNTIL, '--json']));
    const report = JSON.parse(stdout);
    assert.equal(report.window.jobs, 11);
    assert.equal(report.verifier.runs, 3);
    assert.equal(report.unlinted.trains, 4);
  });

  it('main without --json prints the human table with the same numbers', () => {
    const { stdout } = capture(() => census.main(['--landing-dir', FIXTURE, '--since', SINCE, '--until', UNTIL]));
    assert.match(stdout, /landing-census window: since=.* jobs=11/);
    assert.match(stdout, /latency \(s\): total p50=180 p90=360 p99=360 max=600/);
    assert.match(stdout, /verifier: runs=3 pass=1 fail=2 wallH=0\.1 advances=1/);
    assert.match(stdout, /unlinted: trains=4 expiredLines=3/);
  });

  it('main without --landing-dir reports the usage on stderr and does not throw', () => {
    const { stdout, stderr } = capture(() => census.main([]));
    assert.equal(stdout, '');
    assert.match(stderr, /--landing-dir <dir> is required/);
  });

  it('defaults NOW/until to the newest timestamp seen when --until is omitted', () => {
 // Every job timestamp, hold bound and metric `at` counts: job-queued-3's open hold began at
 // 05:30Z, later than every other stamp (the newest metric `at` is 05:00Z, the newest job
 // terminal 02:00Z), so that is NOW.
    const report = census.buildCensus({ landingDir: FIXTURE, since: SINCE, until: null });
    assert.equal(report.window.until, '2026-01-01T05:30:00.000Z');
  });

  it('an unreadable/absent landing dir yields an empty report, never a throw', () => {
    const report = census.buildCensus({ landingDir: path.join(FIXTURE, 'does-not-exist'), since: SINCE, until: UNTIL });
    assert.equal(report.window.jobs, 0);
    assert.equal(report.latency.n, 0);
    assert.equal(report.latency.p50, null);
    assert.deepEqual(report.unlinted, { trains: 0, expiredLines: 0, untimed: 0 });
  });

  it('skips jsonl rows and job files that parse to a non-object (null/array/number)', () => {
 // The fixture's metrics file carries `null`, `[1,2,3]`, `17` and the jobs dir a `null.json`;
 // the counts below are the same as without them, and nothing threw.
    const report = census.buildCensus({ landingDir: FIXTURE, since: SINCE, until: UNTIL });
    assert.equal(report.window.jobs, 11);
    assert.deepEqual(report.verifier, { runs: 3, pass: 1, fail: 2, wallH: 0.1, advances: 1, untimed: 0 });
    assert.equal(report.rework.verifyPreempted, 1);
  });
});

// --- window ---------------------------------------------------------------------------------------

describe('landing-census: window', () => {
  it('excludes jobs queued before --since', () => {
    const report = census.buildCensus({ landingDir: FIXTURE, since: '2026-01-01T00:00:01.000Z', until: UNTIL });
    assert.equal(report.window.jobs, 0);
  });

  it('excludes jobs queued after --until', () => {
    const report = census.buildCensus({ landingDir: FIXTURE, since: null, until: '2025-12-31T00:00:00.000Z' });
    assert.equal(report.window.jobs, 0);
  });

  it('never counts a job with no queued timestamp', () => {
    const report = census.buildCensus({ landingDir: FIXTURE, since: SINCE, until: UNTIL });
    assert.equal(report.terminal.queued + report.terminal.landed + report.terminal.canceled + report.terminal.failed, 11);
  });
});

// --- The unlinted and verifier lines honour --since/--until ---------------------------------

describe('landing-census: window on the unlinted and verifier lines', () => {
  it('bounds unlinted trains, expired lines and verify rows to the window, and reports untimed rows', () => {
    const report = census.buildCensus({ landingDir: WINDOW_FIXTURE, since: WSINCE, until: WUNTIL });
    // Trains: only `w-stamped-in` (line stamp 03-01T01:30) is inside; `w-before` (job 02-20) and
    // `train-w-after` (job 03-05) and `w-stamped-late` (line stamp 03-05T09:00) are outside;
    // `w-untimed` has no job and no line stamp. Expired: `w-in.log` in, `w-before.log` out,
    // `warm-lint-…` names no job. So two untimed rows in total (one train, one expired line).
    assert.deepEqual(report.unlinted, { trains: 1, expiredLines: 1, untimed: 2 });
    assert.deepEqual(report.verifier, { runs: 2, pass: 1, fail: 1, wallH: 0.05, advances: 1, untimed: 1 });
  });

  it('prints the untimed figure on both human-table lines', () => {
    const { stdout } = capture(() => census.main(['--landing-dir', WINDOW_FIXTURE, '--since', WSINCE, '--until', WUNTIL]));
    assert.match(stdout, /unlinted: trains=1 expiredLines=1 untimed=2/);
    assert.match(stdout, /verifier: runs=2 pass=1 fail=1 wallH=0\.05 advances=1 untimed=1/);
  });

  it('--since alone leaves the upper side open', () => {
    const report = census.buildCensus({ landingDir: WINDOW_FIXTURE, since: WSINCE, until: null });
    // Trains in: `w-stamped-in`, `train-w-after` (job 03-05) and `w-stamped-late` (03-05T09:00);
    // `w-before` is out; `w-untimed` is untimed. Expired in: `w-in.log` only.
    assert.deepEqual(report.unlinted, { trains: 3, expiredLines: 1, untimed: 2 });
    // Verify rows at 03-01T05:00, 03-01T06:00 and 03-10T05:00 are in; 02-15 is out; the no-`at` row is untimed.
    assert.deepEqual(report.verifier, { runs: 3, pass: 2, fail: 1, wallH: 0.053, advances: 2, untimed: 1 });
  });

  it('a line stamp outranks the train job, and a train with no job is untimed', () => {
    const report = census.buildCensus({ landingDir: WINDOW_FIXTURE, since: WSINCE, until: WUNTIL });
    // `w-stamped-late` is stamped outside the window even though its train has no job record;
    // `w-stamped-in` is the only counted train, and `w-untimed` is the only untimed one.
    assert.equal(report.unlinted.trains, 1);
    assert.equal(report.unlinted.untimed, 2);
  });

  it('dates a repeated train once, preferring a line stamp over the train job time', () => {
    const report = census.buildCensus({ landingDir: DUP_TRAIN_FIXTURE, since: WSINCE, until: WUNTIL });
    // The job dates the train 2026-02-01 (before the window); the later line's stamp (03-01T02:00)
    // is the more exact source, so the train is counted once, inside the window.
    assert.deepEqual(report.unlinted, { trains: 1, expiredLines: 0, untimed: 0 });
    // With no window the same train is still one row, not two.
    assert.deepEqual(census.buildCensus({ landingDir: DUP_TRAIN_FIXTURE, since: null, until: null }).unlinted, { trains: 1, expiredLines: 0 });
  });

  it('with no window keeps the earlier totals and adds no untimed key', () => {
    const report = census.buildCensus({ landingDir: WINDOW_FIXTURE, since: null, until: null });
    assert.deepEqual(report.unlinted, { trains: 5, expiredLines: 3 });
    assert.deepEqual(report.verifier, { runs: 5, pass: 3, fail: 2, wallH: 0.106, advances: 2 });
    assert.equal('untimed' in report.unlinted, false);
    assert.equal('untimed' in report.verifier, false);
  });

  it('dates a row by its job when its log file names one (`<jobid>.log` / `train-<jobid>.log`)', () => {
    // The shared fixture names its per-train logs after jobs; the runner log has no job, so its DNF
    // rows fall back to the train id's job — exercised above. Here the helper itself:
    assert.equal(census.jobIdFromLogName('01abc.log'), '01abc');
    assert.equal(census.jobIdFromLogName('train-01abc.log'), '01abc');
    assert.equal(census.jobIdFromLogName('runner-2026-03-01T00-00-00-000Z-1.log'), 'runner-2026-03-01T00-00-00-000Z-1');
  });
});

// --- pure helpers (unlisted shapes) ---------------------------------------------------------------

describe('landing-census: pure helpers', () => {
  it('percentile: empty -> null, single element, and floor(p*(n-1)) nearest-rank', () => {
    assert.equal(census.percentile([], 0.5), null);
    assert.equal(census.percentile([7], 0), 7);
    assert.equal(census.percentile([7], 0.99), 7);
    assert.equal(census.percentile([10, 20, 30, 40], 0.5), 20);
    assert.equal(census.percentile([10, 20, 30, 40], 0.9), 30);
  });

  it('median: averages the middle two for an even count', () => {
    assert.equal(census.median([1]), 1);
    assert.equal(census.median([1, 3]), 2);
    assert.equal(census.median([1, 2, 3, 4]), 2.5);
    assert.equal(census.median([]), null);
  });

  it('terminalTsOf falls back through landed/canceled/failed then canceledBy.at, else null', () => {
    assert.equal(census.terminalTsOf({ state: 'landed', timestamps: { landed: '2026-01-01T00:00:00.000Z' } }), Date.parse('2026-01-01T00:00:00.000Z'));
    assert.equal(census.terminalTsOf({ state: 'failed', timestamps: {}, canceledBy: { at: '2026-01-01T00:00:00.000Z' } }), Date.parse('2026-01-01T00:00:00.000Z'));
    assert.equal(census.terminalTsOf({ state: 'failed', timestamps: {} }), null);
  });

  it('holdInstancesOf: an open hold on a terminal job with no terminal stamp ends at NOW', () => {
    const job = { id: 'x', state: 'failed', timestamps: { queued: SINCE }, hold: { reason: 'gate_failed', since: '2026-01-01T00:30:00.000Z' } };
    const [instance] = census.holdInstancesOf(job, Date.parse(UNTIL));
    assert.equal(instance.open, false);
    assert.equal(instance.hours, 5.5);
  });

  it('holdInstancesOf: a holdHistory entry with no released_at ends at NOW, never at 0', () => {
    const job = { id: 'y', state: 'queued', timestamps: { queued: SINCE }, holdHistory: [{ reason: 'conflict', since: SINCE }] };
    const [instance] = census.holdInstancesOf(job, Date.parse(UNTIL));
    assert.equal(instance.open, false);
    assert.equal(instance.hours, 6);
  });

  it('TRAIN_ID_RE takes the whole id token, including a `train-` prefixed one', () => {
    assert.equal(census.TRAIN_ID_RE.exec('land: train 01aaaabbbbccccdd: land-first: x')[1], '01aaaabbbbccccdd');
    assert.equal(census.TRAIN_ID_RE.exec('land: train train-01aaaabbbbccccdd: land-first: x')[1], 'train-01aaaabbbbccccdd');
    assert.equal(census.TRAIN_ID_RE.exec('no label here'), null);
  });

  it('lineStampMs reads only an ISO stamp at the head of the line', () => {
    assert.equal(census.lineStampMs('2026-12-07T00:29:28.653Z land: train x: y'), Date.parse('2026-12-07T00:29:28.653Z'));
    assert.equal(census.lineStampMs('2026-12-07T00:29:28Z land: train x: y'), Date.parse('2026-12-07T00:29:28Z'));
    assert.equal(census.lineStampMs('land: train x: y'), null);
    assert.equal(census.lineStampMs('[lint-parallel] admission expired after 120s'), null);
  });

  it('jobTimeMs takes the newest of a job timestamps, null when it has none', () => {
    assert.equal(census.jobTimeMs({ timestamps: { queued: SINCE, gated: '2026-01-01T02:00:00.000Z', landed: '2026-01-01T03:00:00.000Z' } }), Date.parse('2026-01-01T03:00:00.000Z'));
    assert.equal(census.jobTimeMs({ timestamps: {} }), null);
    assert.equal(census.jobTimeMs({}), null);
  });

  it('withinWindow is inclusive at both bounds', () => {
    const window = { sinceMs: Date.parse(SINCE), untilMs: Date.parse(UNTIL) };
    assert.equal(census.withinWindow(Date.parse(SINCE), window), true);
    assert.equal(census.withinWindow(Date.parse(UNTIL), window), true);
    assert.equal(census.withinWindow(Date.parse(SINCE) - 1, window), false);
    assert.equal(census.withinWindow(Date.parse(UNTIL) + 1, window), false);
  });

  it('renderJson round-trips the report', () => {
    const report = { window: { since: SINCE, until: UNTIL, jobs: 0 }, latency: {}, held: {}, terminal: {}, rework: {}, idle: [], untraceableRows: {}, unlinted: {}, verifier: {} };
    assert.deepEqual(JSON.parse(census.renderJson(report)), report);
  });
});
