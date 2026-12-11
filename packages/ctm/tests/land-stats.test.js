'use strict';
// Acceptance: the landing scorecard.
//
// Fixture: `fixtures/landing-metrics/stats-fixture.jsonl` is a small metrics file in the
// scorecard's input shape, window `2020-01-01T09:00:31.521Z .. 2020-01-01T18:35:23.966Z`, filtered to
// the events the scorecard reads (`event:'batch'`, `event:'retipped'`, state-transition rows) — 125 rows.
// Every identifier is a neutral string (`job-001`, `batch-001`, `session-001`, `tip-001`). It carries
// no email, hostname or home path, and the first test below asserts that.
//
// The expected counts below were computed by an independent Python oracle over the fixture that
// implements the "Method" paragraph from scratch (not by calling lib/landing/stats.js), so the
// assertions cross-check the implementation rather than echo it.
//
// The `--json` schema asserted here is the one documented in lib/landing/stats.js's header comment.

const { test, describe, before, after } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { rangeFixture } = require('./helpers/loose-git-objects');
const stats = require('../lib/landing/stats');
const queue = require('../lib/landing/queue');
const land = require('../bin/land.js');

const FIXTURE = path.join(__dirname, 'fixtures', 'landing-metrics', 'stats-fixture.jsonl');
const FIXTURE_SINCE = '2020-01-01T00:00:00.000Z';

const tmpDirs = [];

function loadFixture() {
  return fs.readFileSync(FIXTURE, 'utf8').split('\n').filter((line) => line.trim()).map((line) => JSON.parse(line));
}

// A throwaway repository whose `<git-common-dir>/landing/metrics/` holds `rows`. The `.git` is
// written by hand (HEAD + objects + refs is all `git rev-parse --git-common-dir` needs), because a
// `git init` child process would reclassify this file out of the unit tier
// (tools/classify-test-tier.js `uses-child-process`).
function makeRepo(rows, name = 'land-stats') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `${name}-`));
  tmpDirs.push(dir);
  fs.mkdirSync(path.join(dir, '.git', 'objects'), { recursive: true });
  fs.mkdirSync(path.join(dir, '.git', 'refs', 'heads'), { recursive: true });
  fs.writeFileSync(path.join(dir, '.git', 'HEAD'), 'ref: refs/heads/main\n');
  const metrics = path.join(dir, '.git', 'landing', 'metrics');
  fs.mkdirSync(metrics, { recursive: true });
  fs.writeFileSync(
    path.join(metrics, '2026-11-10.jsonl'),
    rows.map((row) => JSON.stringify(row)).join('\n') + '\n',
  );
  return dir;
}

// The landing root `makeRepo` wrote (`<repo>/.git/landing`) -- exactly what `state.landingDir` resolves
// for it through git, without spawning git.
function fixtureRoot(repo) {
  return path.join(repo, '.git', 'landing');
}

// The CLI, in-process: bin/land.js's own flag spec and parser feed lib/landing/stats.js's command,
// and the report is read through the command's `write` seam. Same code path the binary runs, no
// child process — so the verb's exit codes and output are unit-testable.
async function runStats(cwd, argv, env = {}) {
  const opts = land.parseArgs(argv, land.FLAG_SPECS.stats);
  const chunks = [];
  const saved = process.env.LAND_MAX_UNCHANGED_STARTS;
  if (Object.prototype.hasOwnProperty.call(env, 'LAND_MAX_UNCHANGED_STARTS')) {
    process.env.LAND_MAX_UNCHANGED_STARTS = env.LAND_MAX_UNCHANGED_STARTS;
  }
  try {
    // The broker's grant log lives on the HOST (`<brokerDir>/grant-log`), and on a busy box
    // its day files are tens of MB — a report read WITHOUT this seam slurps ~200 MB through
    // `readGrantLog` and costs ~1.5 s per call, which is what pushed this file to the 60 s unit-tier
    // budget (and so to `TIER TIMEOUT` / `EXIT-HANG` under load). Every call here names its own
    // non-existent directory, exactly as `runStatsAt` below does: the verb then reads "no log"
    // (`slots: null`) instead of whatever broker happens to be running on this host. The unseamed
    // resolution is still exercised by the `cmdStats never throws when the broker directory
    // cannot be resolved` case, which pins `CTM_TEST_HOST_TMPDIR` and passes no seam.
    // The landing root is handed in too: unseamed, each temp repo costs a `git rev-parse` child, a fork
    // of the ~1 GB test process -- ~1 s per repo on a loaded verifier, the EXIT-HANG budget overrun.
    const status = await stats.cmdStats(opts, cwd, {
      write: (chunk) => chunks.push(String(chunk)),
      grantLogDir: path.join(cwd, '.no-grant-log'),
      root: fixtureRoot(cwd),
    });
    return { status, stdout: chunks.join('') };
  } finally {
    if (saved === undefined) delete process.env.LAND_MAX_UNCHANGED_STARTS;
    else process.env.LAND_MAX_UNCHANGED_STARTS = saved;
  }
}

// bin/land.js's own entry point, in-process, for the paths that write to stderr (the usage error
// and its exit code) — the caller keeps the cwd so `landingDir(cwd)` resolves against a temp repo.
// Only stderr is captured: the test runner writes its report to stdout, so capturing stdout across an
// `await` would swallow reporter frames.
async function runMain(argv, cwd = null) {
  const err = [];
  const realErr = process.stderr.write;
  const realCwd = process.cwd();
  process.stderr.write = (chunk) => { err.push(String(chunk)); return true; };
  try {
    if (cwd) process.chdir(cwd);
    const status = await land.main(argv);
    return { status, stderr: err.join('') };
  } finally {
    process.chdir(realCwd);
    process.stderr.write = realErr;
  }
}

after(() => {
  for (const dir of tmpDirs) fs.rmSync(dir, { recursive: true, force: true });
});

describe('the trimmed fixture gives exact counts', () => {
  let rows;
  before(() => { rows = loadFixture(); });

  test('the fixture is ≤ 200 rows and carries no email, hostname or home path', () => {
    assert.ok(rows.length <= 200, `fixture has ${rows.length} rows`);
    const text = fs.readFileSync(FIXTURE, 'utf8');
    assert.doesNotMatch(text, /\/Users\/|\/home\//, 'fixture must not carry a home path');
    assert.doesNotMatch(text, /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/, 'fixture must not carry an email');
    // The host's own hostname and login are read at runtime, so the test names neither.
    for (const token of [os.hostname().split('.')[0], os.userInfo().username]) {
      if (token && token.length >= 3) assert.ok(!text.toLowerCase().includes(token.toLowerCase()), 'fixture must not carry this host\'s hostname or login');
    }
  });

  test('batches / gateHours / passRate are the expected numbers for this window', () => {
    const report = stats.summarize(rows, { files: 1 });
    assert.deepStrictEqual(report.batches, { fail: 11, inconclusive: 0, pass: 2, total: 13, passRate: 0.153846 });
    assert.deepStrictEqual(report.gateHours, { fail: 5.6475, pass: 1.0144 });
  });

  test('bystanders are landed jobs with ≥ 2 starts and no retip row', () => {
    const report = stats.summarize(rows, { files: 1 });
    assert.deepStrictEqual(report.bystanders, { count: 5, extraStarts: 21 });
  });

  test('startsPerLanded p50/p90/max and maxUnchangedStarts', () => {
    const report = stats.summarize(rows, { files: 1 });
    assert.deepStrictEqual(report.startsPerLanded, { n: 5, p50: 5, p90: 6, max: 6 });
    assert.strictEqual(report.maxUnchangedStarts, 7);
  });

  test('submitToLanded p50/p90 in minutes', () => {
    const report = stats.summarize(rows, { files: 1 });
    assert.deepStrictEqual(report.submitToLanded, { n: 5, p50: 361.507, p90: 574.779 });
  });

  test('bisectReasons over FAIL rows, and the FAIL rows with no bisectReason', () => {
    const report = stats.summarize(rows, { files: 1 });
    assert.deepStrictEqual(report.bisectReasons, { ambiguous: 7, no_failing_files: 2, none: 2 });
    assert.deepStrictEqual(report.oq3, { regate_no_fail_fast: 2 });
  });

  test('a batch is ONE row — the report never multiplies by members', () => {
    const report = stats.summarize(rows, { files: 1 });
    const members = rows.filter((row) => row.event === 'batch').reduce((sum, row) => sum + row.members.length, 0);
    assert.ok(members > report.batches.total * 3, `fixture should carry a wide train (${members} member-slots)`);
    assert.strictEqual(report.batches.total, 13);
  });
});

describe('the `--json` schema', () => {
  test('--json emits the documented top-level schema', async () => {
    const repo = makeRepo(loadFixture());
    const res = await runStats(repo, ['--json', '--since', FIXTURE_SINCE]);
    assert.strictEqual(res.status, 0, res.stdout);
    const report = JSON.parse(res.stdout);
    assert.deepStrictEqual(Object.keys(report).sort(), [
      // The counters the newer checks read, and the two refusal ledgers; the SUITE FAILS if
      // `intersectionFallbacks` is absent. Later additions: admissionLint, slotHours, verify and windows;
      // the six SLO keys below; and `queueDepthByHour`, the per-hour oldest-open-job age — this list is
      // exhaustive, so a new top-level key MUST be added here in the same change.
      'admissionLint', 'attributionBaseRed', 'attributionExhausted', 'batches', 'bisectReasons', 'broadTriggers',
      'bystanders', 'cache', 'check', 'discarded', 'efficiency', 'fastPath', 'fenceStale', 'gateFirstReasons', 'gateHours',
      'intersectionFallbacks', 'maxUnchangedStarts', 'memberFailure', 'oq3', 'phaseCpu', 'proofRefusals', 'queueDepth', 'queueDepthByHour', 'refusalPaths',
      'routes', 'slotHours', 'slots', 'speculationHitRate', 'staleRunnerTakes', 'staleRunnerTakesMeasured', 'startsPerLanded',
      'status', 'submitToLanded', 'timeToGreen', 'unchangedStartsCapped', 'verify', 'window', 'windows',
    ]);
    // The three named fields exist on the fixture window. The fixture is a
    // capture from before those counters existed, so they read 0; `intersectionFallbacks` is a pre-existing gate
    // field the fixture does exercise. The claim is the KEY'S PRESENCE — which is what the schema
    // list above asserts by name — and this pins the reader to a number.
    assert.strictEqual(report.attributionExhausted, 0);
    assert.strictEqual(report.attributionBaseRed, 0);
    assert.ok(Number.isInteger(report.intersectionFallbacks) && report.intersectionFallbacks >= 0, 'the suite fails if this key is absent');
    assert.ok(Number.isInteger(report.staleRunnerTakes), 'the key must carry a number');
    assert.strictEqual(report.status, 'ok');
    assert.deepStrictEqual(Object.keys(report.window).sort(), ['files', 'first', 'last', 'rows', 'since', 'unreadable', 'until']);
    assert.deepStrictEqual(Object.keys(report.batches).sort(), ['fail', 'inconclusive', 'pass', 'passRate', 'total']);
    assert.deepStrictEqual(Object.keys(report.gateHours).sort(), ['fail', 'pass']);
    assert.deepStrictEqual(Object.keys(report.bystanders).sort(), ['count', 'extraStarts']);
    assert.deepStrictEqual(Object.keys(report.startsPerLanded).sort(), ['max', 'n', 'p50', 'p90']);
    assert.deepStrictEqual(Object.keys(report.submitToLanded).sort(), ['n', 'p50', 'p90']);
    // The measured member failure rate and the train width it implies.
    assert.deepStrictEqual(Object.keys(report.memberFailure).sort(), ['kStar', 'n', 'pMember']);
    assert.strictEqual(report.window.rows, 125);
    assert.strictEqual(report.window.files, 1);
    assert.strictEqual(report.window.unreadable, 0);
    assert.strictEqual(report.batches.passRate, 0.153846);
    assert.strictEqual(report.check, null, '`check` is null unless --check was asked for');
    // The fixture's window has no gate selection record and no refusal row, so both
    // ledgers are present-and-empty — a measurement, never a missing section.
    assert.deepStrictEqual(report.broadTriggers, []);
    assert.deepStrictEqual(report.refusalPaths, []);
  });

  test('--json --check carries the check object with cap, floor, ok and reasons', async () => {
    const repo = makeRepo(loadFixture());
    const res = await runStats(repo, ['--json', '--check', '--since', FIXTURE_SINCE]);
    assert.strictEqual(res.status, 1, res.stdout);
    const report = JSON.parse(res.stdout);
    assert.strictEqual(report.check.cap, 3);
    assert.strictEqual(report.check.passRateFloor, 0.5);
    assert.strictEqual(report.check.ok, false);
    assert.deepStrictEqual(report.check.reasons, ['passRate 15.4% < 50%', 'maxUnchangedStarts 7 > 3']);
  });
});

describe('the definitions the scorecard fixes', () => {
  test('a retip opens a new run: 2 starts, retip, 1 start → maxUnchangedStarts 2, not 3', () => {
    const rows = [
      { contract: 1, jobId: 'job-a', from: null, to: 'queued', at: '2026-11-10T00:00:00.000Z' },
      { contract: 1, jobId: 'job-a', from: 'queued', to: 'in_progress', at: '2026-11-10T00:01:00.000Z' },
      { contract: 1, jobId: 'job-a', from: 'in_progress', to: 'queued', at: '2026-11-10T00:02:00.000Z' },
      { contract: 1, jobId: 'job-a', from: 'queued', to: 'in_progress', at: '2026-11-10T00:03:00.000Z' },
      { contract: 2, event: 'retipped', jobId: 'job-a', from: 'tip-a', to: 'tip-b', at: '2026-11-10T00:04:00.000Z' },
      { contract: 1, jobId: 'job-a', from: 'queued', to: 'in_progress', at: '2026-11-10T00:05:00.000Z' },
      { contract: 1, jobId: 'job-a', from: 'in_progress', to: 'landed', at: '2026-11-10T00:06:00.000Z' },
    ];
    const report = stats.summarize(rows);
    assert.strictEqual(report.maxUnchangedStarts, 2);
    assert.strictEqual(report.startsPerLanded.n, 1);
    assert.strictEqual(report.startsPerLanded.max, 3, 'startsPerLanded counts every start, across tips');
  });

  test('a retipped job is never a bystander, however many times it started', () => {
    const rows = [
      { contract: 1, jobId: 'job-a', from: null, to: 'queued', at: '2026-11-10T00:00:00.000Z' },
      { contract: 1, jobId: 'job-a', from: 'queued', to: 'in_progress', at: '2026-11-10T00:01:00.000Z' },
      { contract: 1, jobId: 'job-a', from: 'in_progress', to: 'queued', at: '2026-11-10T00:02:00.000Z' },
      { contract: 1, jobId: 'job-a', from: 'queued', to: 'in_progress', at: '2026-11-10T00:03:00.000Z' },
      { contract: 2, event: 'retipped', jobId: 'job-a', from: 'tip-a', to: 'tip-b', at: '2026-11-10T00:04:00.000Z' },
      { contract: 1, jobId: 'job-a', from: 'in_progress', to: 'landed', at: '2026-11-10T00:05:00.000Z' },
    ];
    const report = stats.summarize(rows);
    assert.deepStrictEqual(report.bystanders, { count: 0, extraStarts: 0 });
  });

  test('INCONCLUSIVE batches are counted, and never fold into fail or pass', () => {
    const rows = [
      { contract: 2, event: 'batch', batchId: 'batch-1', members: ['job-a'], verdict: 'PASS', gateSeconds: 60, at: '2026-11-10T00:00:00.000Z' },
      { contract: 2, event: 'batch', batchId: 'batch-2', members: ['job-a'], verdict: 'FAIL', reason: 'gate_failed', gateSeconds: 30, at: '2026-11-10T00:01:00.000Z' },
      { contract: 2, event: 'batch', batchId: 'batch-3', members: ['job-a'], verdict: 'INCONCLUSIVE', reason: 'no_identities', gateSeconds: 10, at: '2026-11-10T00:02:00.000Z' },
    ];
    const report = stats.summarize(rows);
    assert.deepStrictEqual(report.batches, { fail: 1, inconclusive: 1, pass: 1, total: 3, passRate: 0.333333 });
    assert.deepStrictEqual(report.gateHours, { fail: 0.0083, pass: 0.0167 });
  });

  test('a torn metrics line is counted as unreadable, never fatal, and never hides the rows behind it', async () => {
    const repo = makeRepo([]);
    const file = path.join(repo, '.git', 'landing', 'metrics', '2026-11-10.jsonl');
    const good = JSON.stringify({ contract: 2, event: 'batch', batchId: 'batch-1', members: ['job-a'], verdict: 'PASS', gateSeconds: 60, at: '2026-11-10T00:00:00.000Z' });
    fs.writeFileSync(file, `${good}\n{"contract":2,"event":"bat`);
    const read = await stats.readMetrics(path.join(repo, '.git', 'landing'));
    assert.strictEqual(read.rows.length, 1);
    assert.strictEqual(read.unreadable, 1);
    assert.strictEqual(stats.summarize(read.rows, { files: read.files, unreadable: read.unreadable }).batches.pass, 1);
  });

  test('percentile is nearest-rank: sorted[min(n − 1, floor(p × n))]', () => {
    assert.strictEqual(stats.percentile([1, 2, 3, 4, 5], 0.5), 3);
    assert.strictEqual(stats.percentile([1, 2, 3, 4, 5], 0.9), 5);
    assert.strictEqual(stats.percentile([5, 4, 3, 2, 1], 0.9), 5);
    assert.strictEqual(stats.percentile([], 0.5), null);
  });
});

describe('`--check` exit codes', () => {
  test('no metric row in the window → `no data`, exit 0, and no faked rate', async () => {
    const repo = makeRepo(loadFixture());
    const res = await runStats(repo, ['--check', '--since', '2040-01-01T00:00:00.000Z']);
    assert.strictEqual(res.status, 0, res.stdout);
    assert.match(res.stdout, /no data/);
    assert.doesNotMatch(res.stdout, /passRate \d/);
    const json = await runStats(repo, ['--check', '--json', '--since', '2040-01-01T00:00:00.000Z']);
    assert.strictEqual(json.status, 0);
    const report = JSON.parse(json.stdout);
    assert.strictEqual(report.status, 'no data');
    assert.strictEqual(report.batches.passRate, null);
    assert.deepStrictEqual(report.check.reasons, ['no data']);
    assert.strictEqual(report.check.ok, true);
  });

  test('a 24 h pass rate below the floor → exit 1', async () => {
    const repo = makeRepo(loadFixture());
    const res = await runStats(repo, ['--check', '--since', FIXTURE_SINCE], { LAND_MAX_UNCHANGED_STARTS: '99' });
    assert.strictEqual(res.status, 1, res.stdout);
    assert.match(res.stdout, /passRate 15.4% < 50%/);
    assert.doesNotMatch(res.stdout, /maxUnchangedStarts \d+ > 99/);
  });

  test('more unchanged starts than the cap → exit 1, even at a 100% pass rate', async () => {
    const rows = [
      { contract: 2, event: 'batch', batchId: 'batch-1', members: ['job-a'], verdict: 'PASS', gateSeconds: 60, at: '2026-11-10T00:00:00.000Z' },
      { contract: 1, jobId: 'job-a', from: null, to: 'queued', at: '2026-11-10T00:01:00.000Z' },
      ...[0, 1, 2, 3].flatMap((n) => ([
        { contract: 1, jobId: 'job-a', from: 'queued', to: 'in_progress', at: `2026-11-10T00:0${2 + n}:00.000Z` },
        { contract: 1, jobId: 'job-a', from: 'in_progress', to: 'queued', at: `2026-11-10T00:0${2 + n}:30.000Z` },
      ])),
    ];
    const repo = makeRepo(rows, 'land-stats-cap');
    const res = await runStats(repo, ['--check', '--json', '--since', FIXTURE_SINCE]);
    assert.strictEqual(res.status, 1, res.stdout);
    const report = JSON.parse(res.stdout);
    assert.strictEqual(report.batches.passRate, 1);
    assert.strictEqual(report.maxUnchangedStarts, 4);
    assert.deepStrictEqual(report.check.reasons, ['maxUnchangedStarts 4 > 3']);
  });

  test('the cap is LAND_MAX_UNCHANGED_STARTS, and a green window exits 0', async () => {
    const rows = [
      { contract: 2, event: 'batch', batchId: 'batch-1', members: ['job-a'], verdict: 'PASS', gateSeconds: 60, at: '2026-11-10T00:00:00.000Z' },
      { contract: 1, jobId: 'job-a', from: null, to: 'queued', at: '2026-11-10T00:01:00.000Z' },
      { contract: 1, jobId: 'job-a', from: 'queued', to: 'in_progress', at: '2026-11-10T00:02:00.000Z' },
      { contract: 1, jobId: 'job-a', from: 'in_progress', to: 'landed', at: '2026-11-10T00:03:00.000Z' },
    ];
    const repo = makeRepo(rows, 'land-stats-green');
    const green = await runStats(repo, ['--check', '--since', FIXTURE_SINCE]);
    assert.strictEqual(green.status, 0, green.stdout);
    assert.match(green.stdout, /check {10}ok/);
    // The same window with the cap lowered below its one start is a FAIL, which proves the env knob
    // is the one the module names rather than a second, private constant.
    const capped = await runStats(repo, ['--check', '--since', FIXTURE_SINCE], { LAND_MAX_UNCHANGED_STARTS: '0' });
    assert.strictEqual(capped.status, 1, capped.stdout);
    assert.match(capped.stdout, /maxUnchangedStarts 1 > 0/);
  });

  test('an unparseable --since is a usage error (exit 2), never a silent full-history read', async () => {
    const repo = makeRepo(loadFixture());
    // The command raises it...
    await assert.rejects(
      () => runStats(repo, ['--since', 'yesterday-ish']),
      (error) => {
        assert.strictEqual(error.code, 'usage');
        assert.match(error.message, /--since must be an ISO timestamp/);
        return true;
      },
    );
    // ...and bin/land.js turns it into the CLI's usage exit code (2) with the USAGE block, not a
    // bare stack trace. Safe to run in-process: `parseSince` throws before any metrics read.
    const res = await runMain(['stats', '--since', 'yesterday-ish']);
    assert.strictEqual(res.status, 2);
    assert.match(res.stderr, /--since must be an ISO timestamp/);
    assert.match(res.stderr, /usage: land <command> \[options\]/);
  });

  test('the verb is wired into bin/land.js (usage row, flag spec, exit code)', async () => {
    assert.ok(land.USAGE.split('\n').includes('  land stats [--since <ISO>] [--json] [--check]'), land.USAGE);
    assert.deepStrictEqual(land.FLAG_SPECS.stats, { bool: ['json', 'check'], value: ['since'] });
    // The flags land.js parses are the ones the command reads: `runStats` feeds this repo through
    // exactly that parser, so the JSON report below comes out of the real wiring.
    const repo = makeRepo(loadFixture());
    const res = await runStats(repo, ['--json', '--check', '--since', FIXTURE_SINCE], { LAND_MAX_UNCHANGED_STARTS: '99' });
    assert.strictEqual(res.status, 1);
    assert.strictEqual(JSON.parse(res.stdout).window.rows, 125);
  });

  test('a plain stats run with the whole history prints one line per section', async () => {
    const repo = makeRepo(loadFixture());
    const res = await runStats(repo, []);
    assert.strictEqual(res.status, 0, res.stdout);
    const lines = res.stdout.trim().split('\n');
    assert.strictEqual(lines.length, 23); // + gateFirstReasons, proofRefusals, routes, broadTriggers, refusalPaths, cache, efficiency, attribution, intersectionFallbacks, slotHours/windows/admissionLint/verify
    assert.match(lines[0], /^landing stats 2020-01-01T09:00:31\.521Z\.\.2020-01-01T18:35:23\.966Z \(125 rows from 1 file\(s\)\)$/);
    assert.match(lines[1], /^batches {8}fail 11 {2}inconclusive 0 {2}pass 2 {2}passRate 15\.4% \(13 total\)$/);
    assert.match(lines[2], /^gateHours {6}fail 5\.6475 {2}pass 1\.0144$/);
    assert.match(lines[3], /^slotHours {6}pass 1\.0144 {2}fail 5\.6475 {2}other 0 {2}total 6\.6619$/);
    assert.match(lines[4], /^bystanders {5}count 5 {2}extraStarts 21$/);
    assert.match(lines[5], /^startsPerLanded n 5 {2}p50 5 {2}p90 6 {2}max 6$/);
    assert.match(lines[6], /^maxUnchangedStarts 7$/);
    assert.match(lines[7], /^submitToLanded n 5 {2}p50 361\.507m {2}p90 574\.779m$/);
    // The window line is the report's own window, so its `until` is the
    // reader's clock — the line's shape is what is asserted here (the pinned-clock test is above).
    assert.match(lines[8], /^windows {8}\.\.\d{4}-\d{2}-\d{2}T[\d:.]+Z {2}n 20 {2}landed 5 {2}open 12 {2}failed 2 {2}canceled 1 {2}p50 \d/);
    assert.match(lines[9], /^bisectReasons {2}ambiguous 7 {2}no_failing_files 2 {2}none 2$/);
    assert.match(lines[10], /^oq3 {12}regate_no_fail_fast 2$/);
    // 7 member outcomes (5 landed, 2 failed — the canceled row is not an outcome) → p 28.6%,
    // and `n/a` for kStar because seven outcomes are below the ten-outcome floor.
    assert.match(lines.find((l) => l.startsWith('memberFailure')) || '', /^memberFailure {2}n 7 {2}pMember 28\.6% {2}kStar n\/a$/);
    // The three wait-attribution sections each print one line.
    for (const name of ['gateFirstReasons', 'proofRefusals', 'routes']) {
      assert.ok(lines.some((l) => l.startsWith(name)), `${name} line missing:\n${res.stdout}`);
    }
    // The two ledgers print one line each, and an empty window says so.
    assert.match(lines.find((l) => l.startsWith('broadTriggers')) || '', /^broadTriggers {2}\(none\)$/);
    assert.match(lines.find((l) => l.startsWith('refusalPaths')) || '', /^refusalPaths {3}\(none\)$/);
    // The four new sections each print one line, on an old-shape fixture.
    for (const name of ['windows', 'slotHours', 'admissionLint', 'verify']) {
      assert.ok(lines.some((l) => l.startsWith(name)), `${name} line missing:\n${res.stdout}`);
    }
  });

  test('the report reads the fixture\'s member outcomes (5 landed, 2 failed, 1 canceled)', () => {
    const rows = loadFixture();
    const report = stats.summarize(rows, { files: 1 });
    assert.deepStrictEqual(report.memberFailure, { n: 7, pMember: 0.285714, kStar: null });
    // The fixture's 13 batch rows are not outcomes: a batch is one gate, not one member result.
    assert.strictEqual(report.batches.total, 13);
    // The same reader the runner calls, over the same rows, at the default ceiling: below the
    // ten-outcome floor the ceiling is not applied at all…
    assert.strictEqual(stats.kStarCeiling(rows, 8), null);
    // …and a set that clears the floor does apply one (9 landed + 1 failed = p 0.1 → k* = 4).
    const outcomes = [
      ...Array.from({ length: 9 }, (_, i) => ({
        contract: 1, jobId: `job-l${i}`, from: 'in_progress', to: 'landed', at: `2026-11-11T00:0${i}:00.000Z`,
      })),
      { contract: 1, jobId: 'job-f', from: 'in_progress', to: 'failed', at: '2026-11-11T00:09:30.000Z' },
    ];
    assert.strictEqual(stats.kStarCeiling(outcomes, 8), 4);
  });
});

// ==================================================================================================
// The new scorecard fields and the checks that consume them
// ==================================================================================================
//
// Every case here is built from the rows the WRITERS already leave behind (the shapes in stats.js's
// header), so the reader is asserted against the write path rather than against itself.

describe('the new counters read the writers’ own rows', () => {
  test('attributionExhausted / attributionBaseRed count the batch rows by `bisectReason`', () => {
    const rows = [
      { contract: 2, event: 'batch', batchId: 'b1', members: ['j'], verdict: 'FAIL', bisectReason: 'attribution_exhausted', gateSeconds: 10, at: '2026-11-11T01:00:00.000Z' },
      { contract: 2, event: 'batch', batchId: 'b2', members: ['j'], verdict: 'FAIL', bisectReason: 'base_red', gateSeconds: 10, at: '2026-11-11T02:00:00.000Z' },
      // The older `land_base_red` promotion carries no `bisectReason`: it is the base-rerun route, not
      // the attribution elimination, and the scorecard must not conflate the two.
      { contract: 2, event: 'batch', batchId: 'b3', members: ['j'], verdict: 'FAIL', reason: 'landed_base_red', baseRed: ['tests/x.test.js'], gateSeconds: 10, at: '2026-11-11T03:00:00.000Z' },
      // A second halving of the ordinary kind is neither.
      { contract: 2, event: 'batch', batchId: 'b4', members: ['j'], verdict: 'FAIL', bisectReason: 'ambiguous', gateSeconds: 10, at: '2026-11-11T04:00:00.000Z' },
    ];
    const report = stats.summarize(rows, { files: 1 });
    assert.strictEqual(report.attributionExhausted, 1);
    assert.strictEqual(report.attributionBaseRed, 1);
    assert.deepStrictEqual(report.bisectReasons, { ambiguous: 1, attribution_exhausted: 1, base_red: 1, none: 1 });
  });

  test('staleRunnerTakes counts take rows whose runner code was behind main', () => {
    const rows = [
      // A take that recorded a stale revision, one that recorded a current one, and one from a runner
      // that predates the field entirely (a record with no field at all).
      { contract: 1, jobId: 'j1', from: 'queued', to: 'in_progress', at: '2026-11-11T01:00:00.000Z', runnerCodeRev: 'old', runnerCodeStale: true },
      { contract: 1, jobId: 'j1', from: 'in_progress', to: 'queued', at: '2026-11-11T01:01:00.000Z' },
      { contract: 1, jobId: 'j1', from: 'queued', to: 'in_progress', at: '2026-11-11T02:00:00.000Z', runnerCodeRev: 'new', runnerCodeStale: false },
      { contract: 1, jobId: 'j1', from: 'in_progress', to: 'landed', at: '2026-11-11T03:00:00.000Z' },
    ];
    const report = stats.summarize(rows, { files: 1 });
    assert.strictEqual(report.staleRunnerTakes, 1);
    assert.strictEqual(report.staleRunnerTakesMeasured, true, 'at least one take row carried the field');
    // A window whose take rows carry NO runner-code field is UNMEASURED, not clean — 0 either way, said
    // out loud, so `--check` never reads "nothing recorded" as "nothing stale".
    const legacy = stats.summarize([{ contract: 1, jobId: 'j1', from: 'queued', to: 'in_progress', at: '2026-11-11T01:00:00.000Z' }], { files: 1 });
    assert.strictEqual(legacy.staleRunnerTakes, 0);
    assert.strictEqual(legacy.staleRunnerTakesMeasured, false);
  });

  test('unchangedStartsCapped counts the start cap firing (event:starts_capped)', () => {
    const rows = [
      { event: 'starts_capped', jobId: 'j1', tip: 'tip-a', starts: 3, max: 3, reason: 'retry_exhausted', at: '2026-11-12T22:17:21.000Z' },
      { event: 'starts_capped', jobId: 'j2', tip: 'tip-b', starts: 3, max: 3, reason: 'retry_exhausted', at: '2026-11-12T22:18:21.000Z' },
    ];
    assert.strictEqual(stats.summarize(rows, { files: 1 }).unchangedStartsCapped, 2);
    // The cap firing is EXPECTED — the check fails only on a start count ABOVE the cap, never on this count.
    const report = stats.summarize([
      ...rows,
      { contract: 2, event: 'batch', batchId: 'b1', members: ['j1'], verdict: 'PASS', gateSeconds: 60, at: '2026-11-12T23:00:00.000Z' },
      { contract: 1, jobId: 'j1', from: null, to: 'queued', at: '2026-11-12T22:16:00.000Z' },
      { contract: 1, jobId: 'j1', from: 'queued', to: 'in_progress', at: '2026-11-12T22:16:30.000Z' },
      { contract: 1, jobId: 'j1', from: 'in_progress', to: 'landed', at: '2026-11-12T23:00:00.000Z' },
    ], { files: 1 });
    assert.strictEqual(report.unchangedStartsCapped, 2);
    const check = stats.checkReport(report);
    assert.strictEqual(check.ok, true, check.reasons.join(' ; '));
    assert.deepStrictEqual(check.reasons, []);
  });

  test('intersectionFallbacks counts the gate rows whose intersection fell back', () => {
    const rows = [
      { contract: 2, event: 'batch', batchId: 'b1', members: ['j'], verdict: 'FAIL', gateSeconds: 1, at: '2026-11-11T01:00:00.000Z', gate: { intersection: { shadow: true, mode: 'fallback', reason: 'chain_broken', sizes: null } } },
      { contract: 2, event: 'batch', batchId: 'b2', members: ['j'], verdict: 'PASS', gateSeconds: 1, at: '2026-11-11T02:00:00.000Z', gate: { intersection: { shadow: true, mode: 'fallback', reason: 'no_base_proof' } } },
      // A measured intersection (mode 'merge-delta') is not a fallback, and a row with no telemetry is
      // no claim at all — neither is counted.
      { contract: 2, event: 'batch', batchId: 'b3', members: ['j'], verdict: 'PASS', gateSeconds: 1, at: '2026-11-11T03:00:00.000Z', gate: { intersection: { shadow: true, mode: 'merge-delta', sizes: { fromBase: 10, intersection: 3 } } } },
      { contract: 2, event: 'batch', batchId: 'b4', members: ['j'], verdict: 'PASS', gateSeconds: 1, at: '2026-11-11T04:00:00.000Z' },
    ];
    const report = stats.summarize(rows, { files: 1 });
    assert.strictEqual(report.intersectionFallbacks, 2);
    assert.ok(Object.prototype.hasOwnProperty.call(report, 'intersectionFallbacks'), 'the key must exist even at 0');
    assert.strictEqual(stats.summarize([], { files: 0 }).intersectionFallbacks, 0);
  });

  test('speculationHitRate is 1 − extraStarts/landed, and null with no landed job', () => {
    // Two landed jobs, three extra starts between them (starts 2 and 3): 1 − 3/2 = −0.5.
    const rows = [
      { contract: 1, jobId: 'j1', from: null, to: 'queued', at: '2026-11-11T00:00:00.000Z' },
      { contract: 1, jobId: 'j1', from: 'queued', to: 'in_progress', at: '2026-11-11T00:01:00.000Z' },
      { contract: 1, jobId: 'j1', from: 'in_progress', to: 'queued', at: '2026-11-11T00:02:00.000Z' },
      { contract: 1, jobId: 'j1', from: 'queued', to: 'in_progress', at: '2026-11-11T00:03:00.000Z' },
      { contract: 1, jobId: 'j1', from: 'in_progress', to: 'landed', at: '2026-11-11T00:04:00.000Z' },
      { contract: 1, jobId: 'j2', from: null, to: 'queued', at: '2026-11-11T01:00:00.000Z' },
      { contract: 1, jobId: 'j2', from: 'queued', to: 'in_progress', at: '2026-11-11T01:01:00.000Z' },
      { contract: 1, jobId: 'j2', from: 'in_progress', to: 'queued', at: '2026-11-11T01:02:00.000Z' },
      { contract: 1, jobId: 'j2', from: 'queued', to: 'in_progress', at: '2026-11-11T01:03:00.000Z' },
      { contract: 1, jobId: 'j2', from: 'in_progress', to: 'queued', at: '2026-11-11T01:04:00.000Z' },
      { contract: 1, jobId: 'j2', from: 'queued', to: 'in_progress', at: '2026-11-11T01:05:00.000Z' },
      { contract: 1, jobId: 'j2', from: 'in_progress', to: 'landed', at: '2026-11-11T01:06:00.000Z' },
    ];
    const report = stats.summarize(rows, { files: 1 });
    assert.deepStrictEqual(report.bystanders, { count: 2, extraStarts: 3 });
    assert.strictEqual(report.speculationHitRate, -0.5);
    assert.strictEqual(stats.summarize([], { files: 0 }).speculationHitRate, null, 'no landed job is `null`, never 0');
  });
});

describe('the `--check` predicates', () => {
  const green = (extra = []) => [
    { contract: 2, event: 'batch', batchId: 'b1', members: ['j1'], verdict: 'PASS', gateSeconds: 60, at: '2026-11-11T00:00:00.000Z' },
    { contract: 1, jobId: 'j1', from: null, to: 'queued', at: '2026-11-11T00:01:00.000Z' },
    { contract: 1, jobId: 'j1', from: 'queued', to: 'in_progress', at: '2026-11-11T00:02:00.000Z', runnerCodeRev: 'rev-a', runnerCodeStale: false },
    { contract: 1, jobId: 'j1', from: 'in_progress', to: 'landed', at: '2026-11-11T00:03:00.000Z' },
    ...extra,
  ];

  test('attributionExhausted > 0 fails the check', () => {
    const report = stats.summarize(green([
      { contract: 2, event: 'batch', batchId: 'b2', members: ['j1'], verdict: 'FAIL', bisectReason: 'attribution_exhausted', gateSeconds: 60, at: '2026-11-11T00:04:00.000Z' },
    ]), { files: 1 });
    const check = stats.checkReport(report);
    assert.strictEqual(check.ok, false);
    assert.deepStrictEqual(check.reasons, ['attributionExhausted 1 > 0']);
    // A base_red settling is NOT a failure: landing main's debt is the healthy direction.
    const settled = stats.checkReport(stats.summarize(green([
      { contract: 2, event: 'batch', batchId: 'b3', members: ['j1'], verdict: 'FAIL', bisectReason: 'base_red', gateSeconds: 60, at: '2026-11-11T00:04:00.000Z' },
    ]), { files: 1 }));
    assert.strictEqual(settled.ok, true, settled.reasons.join(' ; '));
  });

  test('staleRunnerTakes > 0 fails the check, and an unmeasured window does not', () => {
    const stale = stats.checkReport(stats.summarize(green([
      { contract: 1, jobId: 'j1', from: 'in_progress', to: 'queued', at: '2026-11-11T00:04:00.000Z' },
      { contract: 1, jobId: 'j1', from: 'queued', to: 'in_progress', at: '2026-11-11T00:05:00.000Z', runnerCodeRev: 'old', runnerCodeStale: true },
    ]), { files: 1 }));
    assert.strictEqual(stale.ok, false);
    assert.deepStrictEqual(stale.reasons, ['staleRunnerTakes 1 > 0']);
    // A window from before the take rows recorded anything is UNMEASURED: reported, not failed on (the
    // "failure mode when stale" rule — "0 because nothing was recorded" is not a clean bill of health, and it is not
    // an alarm either).
    const unmeasured = stats.summarize([
      { contract: 2, event: 'batch', batchId: 'b1', members: ['j1'], verdict: 'PASS', gateSeconds: 60, at: '2026-11-11T00:00:00.000Z' },
      { contract: 1, jobId: 'j1', from: null, to: 'queued', at: '2026-11-11T00:01:00.000Z' },
      { contract: 1, jobId: 'j1', from: 'queued', to: 'in_progress', at: '2026-11-11T00:02:00.000Z' },
      { contract: 1, jobId: 'j1', from: 'in_progress', to: 'landed', at: '2026-11-11T00:03:00.000Z' },
    ], { files: 1 });
    assert.strictEqual(unmeasured.staleRunnerTakesMeasured, false);
    assert.strictEqual(stats.checkReport(unmeasured).ok, true);
  });

  test('speculationHitRate fails only when the depth is opted in AND the rate is under the bar', () => {
    // Two landed jobs, two extra starts between them (j1 1 start, j2 3): 1 − 2/2 = 0, far below
    // Mergify's 0.8 bar.
    const rows = green([
      { contract: 1, jobId: 'j2', from: null, to: 'queued', at: '2026-11-11T01:00:00.000Z' },
      { contract: 1, jobId: 'j2', from: 'queued', to: 'in_progress', at: '2026-11-11T01:01:00.000Z' },
      { contract: 1, jobId: 'j2', from: 'in_progress', to: 'queued', at: '2026-11-11T01:02:00.000Z' },
      { contract: 1, jobId: 'j2', from: 'queued', to: 'in_progress', at: '2026-11-11T01:03:00.000Z' },
      { contract: 1, jobId: 'j2', from: 'in_progress', to: 'queued', at: '2026-11-11T01:04:00.000Z' },
      { contract: 1, jobId: 'j2', from: 'queued', to: 'in_progress', at: '2026-11-11T01:05:00.000Z' },
      { contract: 1, jobId: 'j2', from: 'in_progress', to: 'landed', at: '2026-11-11T01:06:00.000Z' },
    ]);
    const report = stats.summarize(rows, { files: 1 });
    assert.strictEqual(report.speculationHitRate, 0);
    // Depth 0 — the default — never fails on it.
    assert.strictEqual(stats.checkReport(report, { depth: 0 }).ok, true);
    // Opted in, the bar bites.
    const optedIn = stats.checkReport(report, { depth: 2, minHit: 0.8 });
    assert.strictEqual(optedIn.ok, false);
    assert.deepStrictEqual(optedIn.reasons, ['speculationHitRate 0 < 0.8']);
    // The flags are read the way the rest of the module reads them: from the environment, defaulting off.
    assert.strictEqual(stats.speculativeDepth({}), 0);
    assert.strictEqual(stats.speculativeDepth({ LAND_SPECULATIVE_DEPTH: '4' }), 4);
    assert.strictEqual(stats.speculationMinHit({}), stats.DEFAULT_SPECULATION_MIN_HIT);
    assert.strictEqual(stats.DEFAULT_SPECULATION_MIN_HIT, 0.8);
  });
});

// The scorecard also answers WHY the window's gates went broad and WHAT its
// refused submits refused on. `broadTriggers` reads the gate's own `--selection-out` records
// (`<landing root>/logs/<trainId>.selection.json`, written by lib/landing/gate.js) and
// `refusalPaths` reads this window's `conflict_at_submit` refusal rows.
describe('broad triggers and refusal paths', () => {
  // A repo whose `<git-common-dir>/landing/` holds BOTH the metrics stream and the gate selection
  // records, exactly as a real landing root does.
  function makeRepoWithSelections(rows, records, name = 'land-stats-selection') {
    const dir = makeRepo(rows, name);
    const logs = path.join(dir, '.git', 'landing', 'logs');
    fs.mkdirSync(logs, { recursive: true });
    for (const [id, record] of Object.entries(records)) {
      fs.writeFileSync(path.join(logs, `${id}.selection.json`), `${JSON.stringify(record)}\n`);
    }
    return dir;
  }

  test('a refusal row that names paths is counted; one that does not contributes nothing', () => {
    const rows = [
      { contract: 2, event: 'refused', reason: 'conflict_at_submit', session: 's1', branch: 'b1', at: '2026-11-13T00:00:00.000Z',
        paths: ['src/alpha.js', 'src/beta.js'], uncovered: ['src/beta.js'] },
      { contract: 2, event: 'refused', reason: 'conflict_at_submit', session: 's2', branch: 'b2', at: '2026-11-13T00:01:00.000Z',
        paths: ['src/alpha.js'], uncovered: [] },
      // A row from before paths were recorded: the same reason, no `paths` at all. It must not crash and must not count.
      { contract: 2, event: 'refused', reason: 'conflict_at_submit', session: 's3', branch: 'b3', at: '2026-11-13T00:02:00.000Z' },
      // A different refusal reason carries no paths by design.
      { contract: 2, event: 'refused', reason: 'tip_not_descendant', session: 's4', branch: 'b4', at: '2026-11-13T00:03:00.000Z' },
      // A duplicate path inside ONE row counts once for that refusal.
      { contract: 2, event: 'refused', reason: 'conflict_at_submit', session: 's5', branch: 'b5', at: '2026-11-13T00:04:00.000Z',
        paths: ['src/alpha.js', 'src/alpha.js'] },
    ];
    assert.deepStrictEqual(stats.refusalPaths(rows), [
      { path: 'src/alpha.js', count: 3 },
      { path: 'src/beta.js', count: 1 },
    ]);
    // And it is reachable through the report the verb prints.
    assert.deepStrictEqual(stats.summarize(rows).refusalPaths, stats.refusalPaths(rows));
  });

  test('recordRefusal writes paths/uncovered only when the caller passes them', () => {
    const repo = makeRepo([], 'land-stats-refusal');
    const root = path.join(repo, '.git', 'landing');
    queue.recordRefusal(root, {
      reason: 'conflict_at_submit', session: 's1', branch: 'b1',
      paths: ['src/alpha.js'], uncovered: ['src/alpha.js'],
    });
    // No `paths` argument at all: the row stays exactly what the earlier writer produced.
    queue.recordRefusal(root, { reason: 'tip_not_descendant', session: 's2', branch: 'b2' });
    const metricsDir = path.join(root, 'metrics');
    const written = fs.readdirSync(metricsDir).filter((name) => name.endsWith('.jsonl')).flatMap((name) =>
      fs.readFileSync(path.join(metricsDir, name), 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line)));
    assert.strictEqual(written.length, 2);
    assert.deepStrictEqual(written[0].paths, ['src/alpha.js']);
    assert.deepStrictEqual(written[0].uncovered, ['src/alpha.js']);
    assert.ok(!('paths' in written[1]) && !('uncovered' in written[1]),
      `a path-less refusal keeps the byte-identical row: ${JSON.stringify(written[1])}`);
    // …and the same row is what the scorecard reads back.
    return stats.readMetrics(root).then((read) => {
      assert.deepStrictEqual(stats.refusalPaths(read.rows), [{ path: 'src/alpha.js', count: 1 }]);
    });
  });

  test('broadTriggers counts GATES per file, with the rules that named it', () => {
    const records = [
      // One gate broad by the planner AND by class — the file is named twice inside ONE record but
      // counts ONCE for that gate.
      { contract: 1, mode: 'broad', broadRules: [
        { rule: 'planner:gate-infrastructure', file: 'tools/test-plan.js' },
        { rule: 'class:infra', file: 'tools/test-plan.js' },
      ] },
      { contract: 1, mode: 'broad', broadRules: [{ rule: 'planner:gate-infrastructure', file: 'tools/test-plan.js' }] },
      { contract: 1, mode: 'broad', broadRules: [{ rule: 'class:other', file: 'notes/a.txt' }] },
      // An earlier record: no broadRules field at all. It contributes nothing.
      { contract: 1, mode: 'broad', broadReasons: ['shell'] },
      // A planner rule that named NO file: not a "broad-trigger file".
      { contract: 1, mode: 'broad', broadRules: [{ rule: 'planner:declared-sites-invalid', file: null }] },
    ];
    assert.deepStrictEqual(stats.broadTriggers(records), [
      { file: 'tools/test-plan.js', count: 2, rules: ['class:infra', 'planner:gate-infrastructure'] },
      { file: 'notes/a.txt', count: 1, rules: ['class:other'] },
    ]);
    // Top ten, ties broken on the path so a report is reproducible.
    const many = Array.from({ length: 12 }, (_, i) => ({
      contract: 1, mode: 'broad', broadRules: [{ rule: 'class:other', file: `notes/f${String(i).padStart(2, '0')}.txt` }],
    }));
    const top = stats.broadTriggers(many);
    assert.strictEqual(top.length, stats.TOP_BROAD_TRIGGERS);
    assert.deepStrictEqual(top.map((row) => row.file), many.slice(0, 10).map((r) => r.broadRules[0].file));
    assert.deepStrictEqual(stats.broadTriggers(undefined), []);
  });

  test('the verb reads the window\'s selection records, and the window bounds them', async () => {
    const rows = [{ contract: 2, event: 'batch', batchId: 'batch-1', members: ['job-a'], verdict: 'PASS', gateSeconds: 60, at: '2026-11-13T00:00:00.000Z' }];
    const repo = makeRepoWithSelections(rows, {
      'train-1': { contract: 1, mode: 'broad', broadRules: [{ rule: 'planner:gate-infrastructure', file: 'tools/test-plan.js' }] },
      'train-2': { contract: 1, mode: 'narrow', broadRules: [] },
    });
    // A record written a moment ago is IN the window: an unstamped record is dated by its own write
    // time, and there only the LOWER bound is applied, exactly as `cmdStats` windows the metric rows
    // on `at`. (An upper bound against a `Date.now()` captured microseconds earlier silently dropped
    // records — a file's mtime can land ahead of the reader's clock on this host; the whole point of
    // the record is that the gate that just ran is counted.)
    const report = JSON.parse((await runStats(repo, ['--json'])).stdout);
    assert.deepStrictEqual(report.broadTriggers, [
      { file: 'tools/test-plan.js', count: 1, rules: ['planner:gate-infrastructure'] },
    ], 'a narrow record and an empty broadRules both contribute nothing');

    // A `--since` in the future is an empty window: the records are excluded by their own write
    // time, exactly as the metric rows are excluded by their `at`.
    const empty = JSON.parse((await runStats(repo, ['--json', '--since', '2030-01-01T00:00:00.000Z'])).stdout);
    assert.strictEqual(empty.status, 'no data');
    assert.deepStrictEqual(empty.broadTriggers, []);

    // A directory that is not a selection record (or is torn) is skipped, never fatal.
    fs.writeFileSync(path.join(repo, '.git', 'landing', 'logs', 'train-3.selection.json'), '{"contract":1,');
    fs.writeFileSync(path.join(repo, '.git', 'landing', 'logs', 'train-4.log'), 'not json');
    const again = JSON.parse((await runStats(repo, ['--json'])).stdout);
    assert.deepStrictEqual(again.broadTriggers, report.broadTriggers);
  });

  test('the record\'s own `at` is the window — an out-of-window record is excluded', async () => {
    const rows = [{ contract: 2, event: 'batch', batchId: 'batch-1', members: ['job-a'], verdict: 'PASS', gateSeconds: 60, at: '2026-11-13T00:00:00.000Z' }];
    const repo = makeRepoWithSelections(rows, {
      // Inside the window: the only one of the four that is counted on the first read.
      'train-in': { contract: 1, at: '2026-11-13T00:00:00.000Z', mode: 'broad', broadRules: [{ rule: 'class:other', file: 'notes/in.txt' }] },
      // AFTER `until` (the report is read long before 2030): excluded by the upper bound, which the
      // record's own `at` makes safe to apply — unlike the mtime fallback below.
      'train-future': { contract: 1, at: '2030-01-01T00:00:00.000Z', mode: 'broad', broadRules: [{ rule: 'class:other', file: 'notes/future.txt' }] },
      // BEFORE `since`: excluded by the lower bound.
      'train-past': { contract: 1, at: '2026-01-01T00:00:00.000Z', mode: 'broad', broadRules: [{ rule: 'class:other', file: 'notes/past.txt' }] },
      // No `at` at all (an earlier record): dated by its own — fresh — write time, so it is inside.
      'train-unstamped': { contract: 1, mode: 'broad', broadRules: [{ rule: 'class:other', file: 'notes/unstamped.txt' }] },
    });
    const report = JSON.parse((await runStats(repo, ['--json', '--since', '2026-10-01T00:00:00.000Z'])).stdout);
    assert.deepStrictEqual(report.broadTriggers.map((row) => row.file), ['notes/in.txt', 'notes/unstamped.txt']);

    // An unreadable `at` is the same as no `at`: the file's write time dates it, so it too is inside.
    fs.writeFileSync(
      path.join(repo, '.git', 'landing', 'logs', 'train-bogus.selection.json'),
      `${JSON.stringify({ contract: 1, at: 'not-a-date', mode: 'broad', broadRules: [{ rule: 'class:other', file: 'notes/bogus.txt' }] })}\n`,
    );
    const again = JSON.parse((await runStats(repo, ['--json', '--since', '2026-10-01T00:00:00.000Z'])).stdout);
    assert.deepStrictEqual(again.broadTriggers.map((row) => row.file), ['notes/bogus.txt', 'notes/in.txt', 'notes/unstamped.txt']);
  });

  test('a record written microseconds before the read is counted (no clock-skew window)', async () => {
    // The regression this pins: an upper bound of `Date.now()` at report time dropped records whose
    // mtime landed a millisecond or two AHEAD of the reader's clock.
    const rows = [{ contract: 2, event: 'batch', batchId: 'batch-1', members: ['job-a'], verdict: 'PASS', gateSeconds: 60, at: '2026-11-13T00:00:00.000Z' }];
    for (let attempt = 0; attempt < 25; attempt += 1) {
      const repo = makeRepoWithSelections(rows, {
        'train-1': { contract: 1, mode: 'broad', broadRules: [{ rule: 'class:other', file: 'notes/a.txt' }] },
      }, `land-stats-skew-${attempt}`);
      const report = JSON.parse((await runStats(repo, ['--json'])).stdout);
      assert.strictEqual(report.broadTriggers.length, 1, `attempt ${attempt} lost the record it had just written`);
    }
  });

  test('the text report names the file, its gate count and the rules', async () => {
    const rows = [
      { contract: 2, event: 'batch', batchId: 'batch-1', members: ['job-a'], verdict: 'PASS', gateSeconds: 60, at: '2026-11-13T00:00:00.000Z' },
      { contract: 2, event: 'refused', reason: 'conflict_at_submit', session: 's1', branch: 'b1', at: '2026-11-13T00:01:00.000Z',
        paths: ['src/alpha.js'], uncovered: ['src/alpha.js'] },
    ];
    const repo = makeRepoWithSelections(rows, {
      'train-1': { contract: 1, mode: 'broad', broadRules: [{ rule: 'class:other', file: 'notes/a.txt' }] },
    });
    const res = await runStats(repo, []);
    assert.match(res.stdout, /^broadTriggers {2}notes\/a\.txt n=1 \[class:other\]$/m);
    assert.match(res.stdout, /^refusalPaths {3}src\/alpha\.js n=1$/m);
  });
});

// Landed members per gate-hour for k=1 vs k≥2 over the trailing 72 h, and the k=1 cap
// that follows when batching measures worse. Fixture metrics live in a throwaway landing root only.
//
// The expected numbers below come from an independent reader over the same rows (`/tmp` oracle run
// outside this file), not from calling the functions under test.
describe('measuredEfficiency and effectiveKCap', () => {
  const NOW = Date.parse('2026-11-12T00:00:00.000Z');
  const HOUR = 3600 * 1000;

  // The reader's `root` is the LANDING directory (`$(git-common-dir)/landing`, `state.landingDir`), the
  // same argument `batch-runner.js` passes `ctx.root` — never the repository or the `.git` directory.
  const landingRoot = (repo) => path.join(repo, '.git', 'landing');

  // `n` batch rows of one size class, all inside the window, all on the same instant.
  function batchRows({ count, members, gateSeconds, verdict = 'PASS', at = new Date(NOW - HOUR).toISOString(), prefix = 'b' }) {
    return Array.from({ length: count }, (_, i) => ({
      contract: 2,
      event: 'batch',
      batchId: `${prefix}-${i}`,
      members: Array.from({ length: members }, (_, m) => `job-${prefix}-${i}-${m}`),
      verdict,
      gateSeconds,
      at,
    }));
  }

  // `n` landed member outcomes, so `measuredKStar` clears its ten-outcome floor and returns a number.
  function landedOutcomes(n, at = new Date(NOW - HOUR).toISOString()) {
    return Array.from({ length: n }, (_, i) => ({
      contract: 1, jobId: `job-out-${i}`, from: 'in_progress', to: 'landed', at,
    }));
  }

  async function withEnv(vars, fn) {
    const saved = new Map(Object.keys(vars).map((key) => [key, process.env[key]]));
    for (const [key, value] of Object.entries(vars)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    try {
      return await fn();
    } finally {
      for (const [key, value] of saved) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
  }

  test('measuredEfficiency reads the fixture\'s batch rows per size class', async () => {
    const repo = makeRepo(loadFixture());
    const eff = await stats.measuredEfficiency(landingRoot(repo), { now: Date.parse('2020-01-02T00:00:00.000Z') });
    // One batch row of one member (k=1), twelve wider ones; landed counts PASS members ONLY.
    assert.deepStrictEqual(eff, {
      k1: { landed: 1, gateHours: 0.7866, perHour: 1.271266, samples: 1 },
      kMulti: { landed: 4, gateHours: 5.8753, perHour: 0.680815, samples: 12 },
    });
  });

  test('only batch rows inside the window are samples, and FAIL rows still pay gate-hours', async () => {
    const rows = [
      ...batchRows({ count: 2, members: 1, gateSeconds: 1800, prefix: 'in' }),
      ...batchRows({ count: 3, members: 1, gateSeconds: 1800, verdict: 'FAIL', prefix: 'inf' }),
      ...batchRows({ count: 4, members: 1, gateSeconds: 1800, at: new Date(NOW - 100 * HOUR).toISOString(), prefix: 'out' }),
    ];
    const repo = makeRepo(rows, 'land-stats-eff-window');
    const eff = await stats.measuredEfficiency(landingRoot(repo), { now: NOW });
    // 2 PASS + 3 FAIL in the window = 5 samples, 5 × 1800 s = 2.5 h; landed is the 2 PASS members.
    assert.deepStrictEqual(eff.k1, { landed: 2, gateHours: 2.5, perHour: 0.8, samples: 5 });
    assert.deepStrictEqual(eff.kMulti, { landed: 0, gateHours: 0, perHour: 0, samples: 0 });
  });

  test('perHour is 0, never a division by zero, when a class spent no gate time', async () => {
    const repo = makeRepo(batchRows({ count: 2, members: 3, gateSeconds: 0, prefix: 'zero' }), 'land-stats-eff-zero');
    const eff = await stats.measuredEfficiency(landingRoot(repo), { now: NOW });
    assert.deepStrictEqual(eff.kMulti, { landed: 6, gateHours: 0, perHour: 0, samples: 2 });
  });

  test('k≥2 landing less per gate-hour, with ≥ 10 samples each, caps k at 1', async () => {
    const rows = [
      ...batchRows({ count: 10, members: 1, gateSeconds: 600, prefix: 'k1' }), // 10 landed / 1.667 h = 6/h
      ...batchRows({ count: 10, members: 4, gateSeconds: 3600, prefix: 'km' }), // 40 landed / 10 h = 4/h
      ...landedOutcomes(10),
    ];
    const repo = makeRepo(rows, 'land-stats-eff-cap');
    const eff = await stats.measuredEfficiency(landingRoot(repo), { now: NOW });
    assert.strictEqual(eff.k1.perHour, 6);
    assert.strictEqual(eff.kMulti.perHour, 4);
    assert.strictEqual(await stats.effectiveKCap(landingRoot(repo), 8, { now: NOW }), 1);
  });

  test('a better k≥2 falls through to measuredKStar, never to the cap', async () => {
    const rows = [
      ...batchRows({ count: 10, members: 1, gateSeconds: 3600, prefix: 'k1' }), // 10 landed / 10 h = 1/h
      ...batchRows({ count: 10, members: 4, gateSeconds: 600, prefix: 'km' }), // 40 landed / 1.667 h = 24/h
      ...landedOutcomes(10),
    ];
    const repo = makeRepo(rows, 'land-stats-eff-ok');
    // Ten landed outcomes and no failure clear the kStar floor: kStar(p=0, 8) = 8.
    assert.strictEqual(await stats.measuredKStar(landingRoot(repo), 8), 8);
    assert.strictEqual(await stats.effectiveKCap(landingRoot(repo), 8, { now: NOW }), 8);
  });

  test('nine samples in one class is one short of the ten-sample floor', async () => {
    const rows = [
      ...batchRows({ count: 9, members: 1, gateSeconds: 600, prefix: 'k1' }),
      ...batchRows({ count: 10, members: 4, gateSeconds: 3600, prefix: 'km' }),
      ...landedOutcomes(10),
    ];
    const repo = makeRepo(rows, 'land-stats-eff-thin');
    assert.strictEqual((await stats.measuredEfficiency(landingRoot(repo), { now: NOW })).k1.samples, 9);
    assert.strictEqual(await stats.effectiveKCap(landingRoot(repo), 8, { now: NOW }), 8);
  });

  test('the cap is decided by the batch rows alone, not by the member-outcome floor', async () => {
    const rows = [
      ...batchRows({ count: 10, members: 1, gateSeconds: 600, prefix: 'k1' }),
      ...batchRows({ count: 10, members: 4, gateSeconds: 3600, prefix: 'km' }),
    ];
    const repo = makeRepo(rows, 'land-stats-eff-nooutcome');
    // No member outcome exists here, so `k*` is not applied at all…
    assert.strictEqual(await stats.measuredKStar(landingRoot(repo), 8), null);
    // …and the cap rule still says "separate": the efficiency comparison reads batch rows, not outcomes.
    assert.strictEqual(await stats.effectiveKCap(landingRoot(repo), 8, { now: NOW }), 1);
  });

  test('LAND_KSTAR_EFFICIENCY_CAP=0 returns today\'s measuredKStar value', async () => {
    const rows = [
      ...batchRows({ count: 10, members: 1, gateSeconds: 600, prefix: 'k1' }),
      ...batchRows({ count: 10, members: 4, gateSeconds: 3600, prefix: 'km' }),
      ...landedOutcomes(10),
    ];
    const repo = makeRepo(rows, 'land-stats-eff-flag0');
    // The same rows DO cap when the flag is unset (ON in source)…
    assert.strictEqual(await withEnv({ LAND_KSTAR_EFFICIENCY_CAP: undefined }, () => stats.effectiveKCap(landingRoot(repo), 8, { now: NOW })), 1);
    // …and the flag at 0 restores exactly what the runner did before the cap existed.
    const off = await withEnv({ LAND_KSTAR_EFFICIENCY_CAP: '0' }, async () => ({
      cap: await stats.effectiveKCap(landingRoot(repo), 8, { now: NOW }),
      measured: await stats.measuredKStar(landingRoot(repo), 8),
    }));
    assert.strictEqual(off.measured, 8);
    assert.strictEqual(off.cap, off.measured);
  });

  test('LAND_KSTAR=0 turns off the k* fallback, and only LAND_KSTAR_EFFICIENCY_CAP turns off the efficiency cap', async () => {
    const worse = makeRepo([
      ...batchRows({ count: 10, members: 1, gateSeconds: 600, prefix: 'k1' }),
      ...batchRows({ count: 10, members: 4, gateSeconds: 3600, prefix: 'km' }),
      ...landedOutcomes(10),
    ], 'land-stats-eff-kstar0');
    const better = makeRepo([
      ...batchRows({ count: 10, members: 1, gateSeconds: 3600, prefix: 'k1' }),
      ...batchRows({ count: 10, members: 4, gateSeconds: 600, prefix: 'km' }),
      ...landedOutcomes(10),
    ], 'land-stats-eff-kstar0b');
    // The cap has its OWN flag: `LAND_KSTAR=0` silences the measured failure rate, and the
    // efficiency comparison — which is a different measurement — still decides between 1 and the
    // (now null) ceiling. This is the order the cap rule specifies, and the line `land stats` prints shows it.
    assert.strictEqual(await withEnv({ LAND_KSTAR: '0' }, () => stats.effectiveKCap(landingRoot(worse), 8, { now: NOW })), 1);
    assert.strictEqual(await withEnv({ LAND_KSTAR: '0' }, () => stats.effectiveKCap(landingRoot(better), 8, { now: NOW })), null);
  });

  test('`land stats` prints the cache and efficiency lines, and their --json fields', async () => {
    const repo = makeRepo(loadFixture());
    const res = await runStats(repo, ['--since', FIXTURE_SINCE]);
    assert.strictEqual(res.status, 0, res.stdout);
    // Cache decisions are summed over the window's batch rows that carry them (2 of 13 here); the
    // hit rate is `hit` over every decision counted.
    assert.match(res.stdout, /^cache {10}hit 8\.8% \(bundle 3148, no-entry 1291, ineligible 493\)$/m);
    // The fixture is below the ten-sample floor in both classes, and its outcomes are below the
    // ten-outcome kStar floor, so the cap is not applied at all.
    assert.match(res.stdout, /^efficiency {5}k=1 1\.271266 landed\/gate-hour \(1\), k>=2 0\.680815 landed\/gate-hour \(12\), cap=n\/a$/m);

    const json = JSON.parse((await runStats(repo, ['--json', '--since', FIXTURE_SINCE])).stdout);
    assert.deepStrictEqual(json.cache, {
      hit: 0.088496, decisions: 6102, bundle: 3148, 'no-entry': 1291, ineligible: 493, rows: 13, withoutDecisions: 11,
    });
    assert.deepStrictEqual(json.efficiency, {
      k1: { landed: 1, gateHours: 0.7866, perHour: 1.271266, samples: 1 },
      kMulti: { landed: 4, gateHours: 5.8753, perHour: 0.680815, samples: 12 },
      cap: null,
    });
  });

  test('a window that would cap prints cap=1 in both the line and the JSON', async () => {
    const rows = [
      ...batchRows({ count: 10, members: 1, gateSeconds: 600, prefix: 'k1' }),
      ...batchRows({ count: 10, members: 4, gateSeconds: 3600, prefix: 'km' }),
      ...landedOutcomes(10),
    ];
    const repo = makeRepo(rows, 'land-stats-eff-line');
    const res = await runStats(repo, ['--since', FIXTURE_SINCE]);
    assert.match(res.stdout, /^efficiency {5}k=1 6 landed\/gate-hour \(10\), k>=2 4 landed\/gate-hour \(10\), cap=1$/m);
    const json = JSON.parse((await runStats(repo, ['--json', '--since', FIXTURE_SINCE])).stdout);
    assert.strictEqual(json.efficiency.cap, 1);
    // No batch row here carries gate telemetry: the line says so with zeros, never an invented rate.
    assert.match(res.stdout, /^cache {10}hit n\/a \(bundle 0, no-entry 0, ineligible 0\)$/m);
    assert.strictEqual(json.cache.hit, null);
    assert.strictEqual(json.cache.withoutDecisions, 20);
  });
});

// Four sections a deadlock window needed and the scorecard did not have. The readers are
// pure over rows (`lib/landing/lint-facts.js` turns an admission pass into its four flat fields), so
// the fixtures are plain metrics rows and the clock is pinned — `until` IS the report's own clock, and
// "aged at until" is only a number if the test owns it.
describe('windows, admissionLint, slotHours, verify', () => {
  const { lintFacts } = require('../lib/landing/lint-facts');

  const NOW = Date.parse('2026-11-14T12:00:00.000Z');
  const at = (minutesAgo) => new Date(NOW - minutesAgo * 60000).toISOString();

  // `cmdStats` with a pinned clock and a hand-built opts object: a REPEATABLE `--window` cannot come out
  // of `parseArgs` today (`FLAG_SPECS.stats` has no `window` row, and a second occurrence overwrites the
  // first), so the option's parsed shape — an array of `{since, until}` bounds — is passed straight in.
  async function runStatsAt(cwd, { flags = ['json'], values = {}, grantLogDir = null } = {}) {
    const chunks = [];
    const status = await stats.cmdStats(
      { flags: new Set(flags), values },
      cwd,
      // The broker's grant log lives on the HOST (`<brokerDir>/grant-log`), not in the
      // fixture repo, so every case here names its own directory: by default one that does not
      // exist, which reads as "no log" (slots: null) and never as this host's live broker.
      { write: (chunk) => chunks.push(String(chunk)), now: NOW, grantLogDir: grantLogDir === null ? path.join(cwd, '.no-grant-log') : grantLogDir, root: fixtureRoot(cwd) },
    );
    return { status, stdout: chunks.join('') };
  }

  function transition(jobId, to, minutesAgo, from = null) {
    return { contract: 1, jobId, from, to, at: at(minutesAgo) };
  }

  // The cohort: 3 landed jobs (ages 1, 2, 3 minutes) and 2 still open (aged 100 and 200 minutes at
  // `until`). Sorted like the metrics stream (`readMetrics` sorts by `at`).
  function windowRows() {
    const rows = [];
    for (const age of [1, 2, 3]) {
      rows.push(transition(`job-landed-${age}`, 'queued', age + 1));
      rows.push(transition(`job-landed-${age}`, 'in_progress', age + 0.5, 'queued'));
      rows.push(transition(`job-landed-${age}`, 'landed', 1, 'in_progress'));
    }
    rows.push(transition('job-open-100', 'queued', 100));
    rows.push(transition('job-open-200', 'queued', 200));
    return rows.sort((a, b) => a.at.localeCompare(b.at));
  }

  function admissionRow(jobId, verdict, fields = {}) {
    return {
      contract: 2, event: 'admission', jobId, tip: `tip-${jobId}`, verdict, reason: null,
      lints: ['ctm-lint'], seconds: 1, at: at(10), ...fields,
    };
  }

  test('windows[0] ages the jobs that never landed — 3 landed (1/2/3 min) + 2 open (100/200 min) → p50 3', async () => {
    const repo = makeRepo(windowRows(), 'land-stats-window');
    const report = JSON.parse((await runStatsAt(repo)).stdout);
    const win = report.windows[0];
    assert.strictEqual(report.windows.length, 1, 'no --window ⇒ exactly ONE window: the report window');
    assert.strictEqual(win.p50, 3);
    assert.strictEqual(win.p90, 200);
    assert.strictEqual(win.n, 5);
    // The counts: all four buckets are always present (a fixed vocabulary), and these two are the
    // fixture's.
    assert.deepStrictEqual({ landed: win.counts.landed, open: win.counts.open }, { landed: 3, open: 2 });
    assert.deepStrictEqual(win.counts, { landed: 3, open: 2, failed: 0, canceled: 0 });
    assert.strictEqual(win.until, new Date(NOW).toISOString(), 'a job is aged to the window\'s own `until`');
    assert.strictEqual(win.since, null, 'no --since ⇒ an open-ended window start');
    // The survivors-only reading (`submitToLanded` = the landed jobs' 1/2/3) is deliberately UNCHANGED:
    // 2 vs 3 is exactly the gap this case exists to expose, and the old key stays as it was.
    assert.strictEqual(report.submitToLanded.p50, 2);
  });

  test('failed and canceled jobs get their own buckets, and are aged to the window too', async () => {
    const rows = [
      transition('job-failed', 'queued', 50),
      transition('job-failed', 'failed', 40, 'queued'),
      transition('job-canceled', 'queued', 30),
      transition('job-canceled', 'canceled', 20, 'queued'),
    ];
    const report = JSON.parse((await runStatsAt(makeRepo(rows, 'land-stats-window-states'))).stdout);
    const win = report.windows[0];
    assert.deepStrictEqual(win.counts, { landed: 0, open: 0, failed: 1, canceled: 1 });
    // Both are aged `submit → until` (50 and 30 minutes), never dropped for being terminal.
    assert.deepStrictEqual([win.p50, win.p90], [50, 50]);
  });

  test('--window sets the cohort: one entry per window, filtered by submit time', async () => {
    const repo = makeRepo(windowRows(), 'land-stats-windows');
    const report = JSON.parse((await runStatsAt(repo, {
      values: { window: `${at(150)}..${new Date(NOW).toISOString()},${at(400)}..${at(150)}` },
    })).stdout);
    assert.strictEqual(report.windows.length, 2);
    // The newest 150 minutes: the 3 landed jobs and the job aged 100 — the one aged 200 is outside.
    assert.deepStrictEqual(report.windows[0].counts, { landed: 3, open: 1, failed: 0, canceled: 0 });
    // The older slice holds exactly the job aged 200.
    assert.deepStrictEqual(report.windows[1].counts, { landed: 0, open: 1, failed: 0, canceled: 0 });
    assert.strictEqual(report.windows[1].p50, 50, 'aged to THAT window\'s until, not to the report\'s');
  });

  test('a malformed --window is a usage error, never a silently different window', async () => {
    const repo = makeRepo(windowRows(), 'land-stats-window-usage');
    await assert.rejects(
      () => runStatsAt(repo, { values: { window: 'yesterday' } }),
      (error) => error.code === 'usage' && /--window must be/.test(error.message),
    );
    await assert.rejects(
      () => runStatsAt(repo, { values: { window: 'not-a-date..2026-11-14T12:00:00.000Z' } }),
      (error) => error.code === 'usage' && /--window bound/.test(error.message),
    );
  });

  test('lintSource cache counts in cacheShare; a row WITHOUT the field is unknown, never a hit', async () => {
    const rows = [
      admissionRow('job-cache', 'ADMITTED', { lintSource: 'cache', lintWallMs: null, lintBoundMs: null, lintTimedOut: false }),
      admissionRow('job-run-hit-bound', 'ADMITTED', { lintSource: 'run', lintWallMs: 600000, lintBoundMs: 600000, lintTimedOut: true }),
      admissionRow('job-run-under-bound', 'EJECTED', { lintSource: 'run', lintWallMs: 120000, lintBoundMs: 600000, lintTimedOut: false }),
      admissionRow('job-unrecorded', 'GATE_FIRST'), // written before the field existed: no lintSource at all
      admissionRow('job-refused', 'REFUSED', { lintSource: 'cache' }), // a REFUSED row never ran the pass
    ];
    const report = JSON.parse((await runStatsAt(makeRepo(rows, 'land-stats-admission'))).stdout);
    assert.deepStrictEqual(report.admissionLint, {
      n: 4,
      cacheShare: 0.333333, // 1 cache hit / 3 rows that recorded a source — the unrecorded row is NOT the denominator
      unknownShare: 0.25, // 1 of 4 rows carries no `lintSource`
      wallP50: 600000, // run rows only: a cache hit spawns nothing, so its wall time is absent, not 0
      wallP90: 600000,
      timedOut: 1,
    });
    // The source counter is the row, not a verdict: a cache hit on an EJECTED row counts the same.
    const ejected = JSON.parse((await runStatsAt(makeRepo([
      admissionRow('job-ejected-cache', 'EJECTED', { lintSource: 'cache' }),
    ], 'land-stats-admission-cache'))).stdout);
    assert.deepStrictEqual([ejected.admissionLint.n, ejected.admissionLint.cacheShare, ejected.admissionLint.unknownShare], [1, 1, 0]);
  });

  test('lintFacts: cache hit, finished run, timed-out run, no lints', () => {
    assert.deepStrictEqual(
      lintFacts({ ran: true, cached: true, digest: 'd', entries: [], failures: [], inconclusive: [], logPath: null, seconds: 0 }),
      { lintSource: 'cache', lintWallMs: null, lintBoundMs: null, lintTimedOut: false },
      'a cache hit spawned nothing: seconds 0 is not an instant run',
    );
    assert.deepStrictEqual(
      lintFacts({ ran: true, cached: false, entries: [], failures: [], inconclusive: [], logPath: 'l', seconds: 12.5, aborted: false, timedOut: false, boundMs: 600000 }),
      { lintSource: 'run', lintWallMs: 12500, lintBoundMs: 600000, lintTimedOut: false },
      'the run path reports the pass\'s own wall time in ms',
    );
    assert.deepStrictEqual(
      lintFacts({ ran: true, cached: false, entries: [], failures: [], inconclusive: ['ctm-lint'], logPath: 'l', seconds: 600.001, aborted: true, timedOut: true, boundMs: 600000 }),
      { lintSource: 'run', lintWallMs: 600001, lintBoundMs: 600000, lintTimedOut: true },
      'a phase killed at the bound is the case the aggregate would otherwise hide',
    );
    const none = { ran: false, entries: [], failures: [], inconclusive: [], logPath: null, seconds: 0, cached: false, digest: null };
    const noneFacts = { lintSource: 'none', lintWallMs: null, lintBoundMs: null, lintTimedOut: false };
    assert.deepStrictEqual(lintFacts(none), noneFacts, 'no chain ran (or land-first skipped it)');
    assert.deepStrictEqual(lintFacts(null), noneFacts, 'a row with no lints object at all reads as none');
    // A caller that measured the wall itself wins over `seconds` — the field is additive.
    assert.strictEqual(lintFacts({ ran: true, cached: false, wallMs: 999, seconds: 1 }).lintWallMs, 999);
  });

  test('writer half: a live admission pass reports its source, wall, bound and kill through lintFacts', async () => {
    // The same seam tests/landing-merge-first.test.js uses: the launcher is stubbed (a real chain is
    // minutes), so what is under test is what `mergedTreeLints` RETURNS — the object `recordAdmission`
    // spreads onto the row.
    const mergeFirst = require('../lib/landing/merge-first');
    const triage = require('../lib/landing/triage');
    const failureIdentity = require('../lib/landing/failure-identity');
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'land-stats-lint-facts-'));
    tmpDirs.push(root);
    // One chain config per project directory the phase table names, so the tree carries a chain.
    for (const dir of new Set(Object.values(failureIdentity.PHASE_PROJECT))) {
      const file = path.join(root, dir, 'lint', 'lint-chain.json');
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, '{}\n');
    }
    const original = triage.rerunLintsInWorktree;
    triage.rerunLintsInWorktree = async (workdir, opts) => ({
      runs: new Map(opts.lints.map((entry) => [triage.runKey(entry), {
        status: entry.phase === 'ctm-lint' ? null : 0,
        timedOut: entry.phase === 'ctm-lint',
        error: null,
        output: '',
      }])),
      logPath: null,
      seconds: 600.5,
      aborted: true,
    });
    try {
      const lints = await mergeFirst.mergedTreeLints({
        workdir: root, config: {}, root: path.join(root, 'landing'), jobId: 'facts', commit: null,
        trainsRoot: path.join(root, 'trains'), signal: new AbortController().signal,
      });
      assert.strictEqual(lints.ran, true, 'the chain ran (no tree oid ⇒ no cache lookup)');
      assert.strictEqual(lints.cached, false);
      assert.deepStrictEqual(lintFacts(lints), {
        lintSource: 'run',
        lintWallMs: 600500, // the launcher's own wall time around the chain, in ms
        lintBoundMs: triage.admissionLintTimeoutMs({}), // 600000 in source
        lintTimedOut: true, // a phase killed at the bound — the record that is survivors-only today
      });
    } finally {
      triage.rerunLintsInWorktree = original;
    }
  });

  test('slotHours: the gate seconds split by outcome — INCONCLUSIVE and unknown verdicts are `other`', () => {
    const rows = [
      { contract: 2, event: 'batch', batchId: 'b1', members: ['j1'], verdict: 'PASS', gateSeconds: 3600, at: at(10) },
      { contract: 2, event: 'batch', batchId: 'b2', members: ['j2'], verdict: 'FAIL', gateSeconds: 1800, at: at(20) },
      { contract: 2, event: 'batch', batchId: 'b3', members: ['j3'], verdict: 'INCONCLUSIVE', gateSeconds: 1800, at: at(30) },
      { contract: 2, event: 'batch', batchId: 'b4', members: ['j4'], verdict: 'STOPPED', gateSeconds: 3600, at: at(40) },
    ];
    const report = stats.summarize(rows, { files: 1 });
    assert.deepStrictEqual(report.slotHours, { pass: 1, fail: 0.5, other: 1.5, total: 3 });
    // The same rows `gateHours` sums — the two lines can never disagree about the gate's own seconds.
    assert.deepStrictEqual(report.gateHours, { fail: 0.5, pass: 1 });
  });

  test('verify: runs, seconds and verdicts, plus the range each row names (through the injected reader)', () => {
    const rows = [
      { contract: 2, event: 'verify', target: 'main', tip: 'tip-1', base: 'base-1', verdict: 'FAIL', seconds: 10800, identities: ['a'], at: at(30) },
      { contract: 2, event: 'verify', target: 'main', tip: 'tip-2', base: 'base-2', verdict: 'FAIL', seconds: 3600, identities: [], at: at(20) },
      { contract: 2, event: 'verify', target: 'main', tip: 'tip-3', base: null, verdict: 'PASS', seconds: 0, at: at(10) },
    ];
    const report = stats.verifyFrom(rows, { rangeOf: (row) => ({ commits: row.base === 'base-1' ? 468 : 172, files: row.base === 'base-1' ? 1035 : 26 }) });
    assert.deepStrictEqual(report, {
      runs: 3,
      seconds: 14400,
      verdicts: { FAIL: 2, PASS: 1 },
      // One sample per row that named a `base`: the PASS row (no base) is absent, never a zero range.
      rangeCommits: { n: 2, p50: 468, max: 468 },
      rangeFiles: { n: 2, p50: 1035, max: 1035 },
    });
    // A reader is REQUIRED: without one the range is null ("nothing was measured"), not `{n: 0}`.
    assert.strictEqual(stats.verifyFrom(rows).rangeCommits, null);
    assert.strictEqual(stats.verifyFrom(rows).rangeFiles, null);
    // And a row that carries no `base`/`tip` is not a sample even when a reader is supplied.
    assert.deepStrictEqual(stats.verifyFrom([rows[2]], { rangeOf: () => ({ commits: 1, files: 1 }) }).rangeCommits, null);
  });

  test('verify: the CLI reads the range with git, and a repository git cannot answer for yields null', async () => {
    const rows = [
      { contract: 2, event: 'verify', target: 'main', tip: 'tip-1', base: 'base-1', verdict: 'FAIL', seconds: 60, identities: [], at: at(30) },
    ];
    const report = JSON.parse((await runStatsAt(makeRepo(rows, 'land-stats-verify'))).stdout);
    assert.strictEqual(report.verify.runs, 1);
    assert.strictEqual(report.verify.seconds, 60);
    // The fixture repo has no such objects: the range is ABSENT, never a fabricated 0-commit range.
    assert.strictEqual(report.verify.rangeCommits, null);
    assert.strictEqual(report.verify.rangeFiles, null);
  });

  test('verifyRange counts commits as a number and files as LINES (a hand-built repo)', () => {
    // `git diff --name-only` prints paths, so parsing its stdout as a number answered `null` for every
    // run — one count parsed as a number, the other coming back `n/a`. The history is hand-built
    // (tests/helpers/loose-git-objects.js), so this checkout's own tip — a tree-identical merge — cannot red it.
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'land-stats-range-'));
    tmpDirs.push(dir);
    const { A, B, C, D } = rangeFixture(dir);
    assert.deepStrictEqual(stats.verifyRange(dir, A, B), { commits: 1, files: 3 });
    assert.deepStrictEqual(stats.verifyRange(dir, A, C), { commits: 2, files: 4 });
    assert.deepStrictEqual(stats.verifyRange(dir, C, D), { commits: 1, files: 0 });
  });

  test('every pre-existing key is byte-for-byte what the earlier release printed', async () => {
    const repo = makeRepo(loadFixture(), 'land-stats-additive');
    const report = JSON.parse((await runStatsAt(repo, { values: { since: FIXTURE_SINCE } })).stdout);
    // The ADDITIVE sections: the earlier report did not have these, so they are excluded from the
    // byte-for-byte comparison below. Later changes add the six
    // SLO keys and `queueDepthByHour`; they are additive
    // in exactly the same sense.
    const ADDITIVE = ['windows', 'admissionLint', 'slotHours', 'verify', 'slots',
      'discarded', 'fastPath', 'fenceStale', 'phaseCpu', 'queueDepth', 'queueDepthByHour', 'timeToGreen'];
    assert.deepStrictEqual(Object.keys(report).filter((key) => ADDITIVE.includes(key)).sort(),
      ['admissionLint', 'discarded', 'fastPath', 'fenceStale', 'phaseCpu', 'queueDepth', 'queueDepthByHour', 'slotHours', 'slots', 'timeToGreen', 'verify', 'windows']);
    // ...and the pre-existing ones, deep-equal to what main printed for this fixture (the numbers the
    // tests above already pin, restated here as ONE object so a change to any of them fails here).
    const legacy = { ...report };
    for (const key of ADDITIVE) delete legacy[key];
    assert.deepStrictEqual(legacy, {
      status: 'ok',
      // The landing-attribution-elimination counters for this fixture.
      attributionBaseRed: 0,
      attributionExhausted: 0,
      intersectionFallbacks: 1,
      speculationHitRate: -3.2,
      staleRunnerTakes: 0,
      staleRunnerTakesMeasured: false,
      unchangedStartsCapped: 0,
      window: {
        since: FIXTURE_SINCE, until: new Date(NOW).toISOString(), rows: 125, files: 1, unreadable: 0,
        first: '2020-01-01T09:00:31.521Z', last: '2020-01-01T18:35:23.966Z',
      },
      batches: { fail: 11, inconclusive: 0, pass: 2, total: 13, passRate: 0.153846 },
      gateHours: { fail: 5.6475, pass: 1.0144 },
      bystanders: { count: 5, extraStarts: 21 },
      startsPerLanded: { n: 5, p50: 5, p90: 6, max: 6 },
      maxUnchangedStarts: 7,
      submitToLanded: { n: 5, p50: 361.507, p90: 574.779 },
      bisectReasons: { ambiguous: 7, no_failing_files: 2, none: 2 },
      oq3: { regate_no_fail_fast: 2 },
      routes: {
        merge_first: { n: 0, totalP50: null, totalP90: null, waitP50: null, waitP90: null, runP50: null, runP90: null },
        proven: { n: 0, totalP50: null, totalP90: null, waitP50: null, waitP90: null, runP50: null, runP90: null },
        'gate:narrow': { n: 0, totalP50: null, totalP90: null, waitP50: null, waitP90: null, runP50: null, runP90: null },
        'gate:broad': { n: 5, totalP50: 361.507, totalP90: 574.779, waitP50: 104.635, waitP90: 190.192, runP50: 256.872, runP90: 384.586 },
        'gate:cached': { n: 0, totalP50: null, totalP90: null, waitP50: null, waitP90: null, runP50: null, runP90: null },
        sync: { n: 0, totalP50: null, totalP90: null, waitP50: null, waitP90: null, runP50: null, runP90: null },
        unchanged: { n: 0, totalP50: null, totalP90: null, waitP50: null, waitP90: null, runP50: null, runP90: null },
        other: { n: 0, totalP50: null, totalP90: null, waitP50: null, waitP90: null, runP50: null, runP90: null },
      },
      gateFirstReasons: {},
      proofRefusals: {},
      broadTriggers: [],
      refusalPaths: [],
      memberFailure: { n: 7, pMember: 0.285714, kStar: null },
      efficiency: {
        k1: { landed: 1, gateHours: 0.7866, perHour: 1.271266, samples: 1 },
        kMulti: { landed: 4, gateHours: 5.8753, perHour: 0.680815, samples: 12 },
        cap: null,
      },
      cache: { hit: 0.088496, decisions: 6102, bundle: 3148, 'no-entry': 1291, ineligible: 493, rows: 13, withoutDecisions: 11 },
      check: null,
    });
  });

  test('the four new sections print one line each', async () => {
    const repo = makeRepo(windowRows(), 'land-stats-lines');
    const res = await runStatsAt(repo, { flags: [] });
    assert.strictEqual(res.status, 0, res.stdout);
    assert.match(res.stdout, /^windows {8}\.\.2026-11-14T12:00:00\.000Z {2}n 5 {2}landed 3 {2}open 2 {2}failed 0 {2}canceled 0 {2}p50 3m {2}p90 200m$/m);
    assert.match(res.stdout, /^slotHours {6}pass 0 {2}fail 0 {2}other 0 {2}total 0$/m);
    assert.match(res.stdout, /^admissionLint {2}n 0 {2}cache n\/a {2}unknown n\/a {2}wall p50 n\/a {2}p90 n\/a {2}timedOut 0$/m);
    assert.match(res.stdout, /^verify {9}runs 0 {2}seconds 0 {2}\(none\) {2}rangeCommits n\/a {2}rangeFiles n\/a$/m);
  });
});

// --- What the LANDING queue actually got from the host slot broker --------------------
//
// The broker appends one row per grant and per release to `<brokerDir>/grant-log/<YYYY-MM-DD>.jsonl`
// (tools/test-slot-broker/init/02.js#_logSlotEvent). `slots` is computed from those rows over the same
// window the rest of the report uses; concurrency is the number of LANDING cpuSlots held at each
// event, and a session row (role null) is not landing work and never counts.
describe('the landing slot section', () => {
  const NOW = Date.parse('2026-11-14T12:00:00.000Z');
  // The broker's grant log lives on the HOST (`<brokerDir>/grant-log`), so every case names its own
  // directory through the `grantLogDir` seam: by default one that does not exist, which reads as "no
  // log" (slots: null) and never as this host's live broker.
  const brokerModule = require('../../../tools/test-slot-broker');
  // `useHostBrokerDir: true` is "NO seam": cmdStats then resolves the broker directory itself (the
  // case that must never throw). Every other call names its own directory, so no case reads this
  // host's live broker.
  async function runStatsAt(cwd, { values = {}, grantLogDir = null, useHostBrokerDir = false } = {}) {
    const chunks = [];
    const options = { write: (chunk) => chunks.push(String(chunk)), now: NOW };
    if (!useHostBrokerDir) {
      options.grantLogDir = grantLogDir === null ? path.join(cwd, '.no-grant-log') : grantLogDir;
      options.root = fixtureRoot(cwd);
    }
    const status = await stats.cmdStats({ flags: new Set(['json']), values }, cwd, options);
    return { status, stdout: chunks.join('') };
  }
  // Every row carries the lease identity the broker writes (`leaseId` = the physical claim's own
  // requestId), so the section can tell an OPEN lease from a closed one.
  const GRANT_ROWS = [
    { at: '2026-11-14T10:00:00.000Z', event: 'grant', role: 'admission-lint', leaseId: 'l-a', tenantId: 't1', runId: 'r1', pid: 1, cpuSlots: 1, waitMs: 100 },
    { at: '2026-11-14T10:00:01.000Z', event: 'grant', role: 'train', leaseId: 'l-a', tenantId: 't1', runId: 'r1', pid: 1, cpuSlots: 1, waitMs: 200 },
    { at: '2026-11-14T10:00:02.000Z', event: 'grant', role: 'verifier', leaseId: 'l-b', tenantId: 't1', runId: 'r1', pid: 1, cpuSlots: 2, waitMs: 300 },
    // A session pre-commit gate holds host slots too, and is NOT landing work: it must not move any
    // of these numbers.
    { at: '2026-11-14T10:00:02.500Z', event: 'grant', role: null, leaseId: 'l-session', tenantId: 't2', runId: 'r2', pid: 2, cpuSlots: 4, waitMs: 5 },
    { at: '2026-11-14T10:00:03.000Z', event: 'release', role: 'verifier', leaseId: 'l-b', tenantId: 't1', runId: 'r1', pid: 1, cpuSlots: 2 },
    { at: '2026-11-14T10:00:04.000Z', event: 'release', role: 'train', leaseId: 'l-a', tenantId: 't1', runId: 'r1', pid: 1, cpuSlots: 1 },
    { at: '2026-11-14T10:00:05.000Z', event: 'release', role: 'admission-lint', leaseId: 'l-a', tenantId: 't1', runId: 'r1', pid: 1, cpuSlots: 1 },
  ];

  test('slotsFrom: concurrency is the landing cpuSlots held at each event, and waitMs is the p90 of the grants', () => {
    const slots = stats.slotsFrom(GRANT_ROWS);
    // Held after each landing event: 1, 2, 4, then 2, 1, 0 -- sorted [0,1,1,2,2,4], nearest-rank p90
    // (index min(n-1, floor(0.9n)) = 5) is 4, and the max is 4.
    assert.strictEqual(slots.landingMaxConcurrent, 4);
    assert.strictEqual(slots.landingP90Concurrent, 4);
    // The waits are [100, 200, 300] ms: nearest-rank p90 (index 2) is 300.
    assert.strictEqual(slots.landingWaitP90Ms, 300);
    assert.strictEqual(slots.samples, 6, 'the session row is not a landing sample');
    assert.strictEqual(slots.since, '2026-11-14T10:00:00.000Z');
  });

  test('slotsFrom: null without a landing row, and the window filter is applied to the rows themselves', () => {
    assert.strictEqual(stats.slotsFrom([]), null);
    assert.strictEqual(stats.slotsFrom(null), null);
    assert.strictEqual(stats.slotsFrom([{ at: '2026-11-14T10:00:00.000Z', event: 'grant', role: null, leaseId: 'l', cpuSlots: 1, waitMs: 1 }]), null,
      'a session grant is not landing work');
    // A row with no lease identity cannot be attributed to a lease and is
    // ignored for concurrency -- a row a pre-leaseId writer left behind is not a measurement.
    assert.strictEqual(stats.slotsFrom([{ at: '2026-11-14T10:00:00.000Z', event: 'grant', role: 'train', cpuSlots: 1, waitMs: 1 }]), null);
    // A window that ends before the first landing row has no landing sample at all.
    assert.strictEqual(stats.slotsFrom(GRANT_ROWS, { since: '2026-11-15T00:00:00.000Z' }), null);
    // From 10:00:02 on: the 2-slot grant, then its three releases -- 4 samples, a peak of 2, and the
    // one wait inside the window (300 ms).
    const windowed = stats.slotsFrom(GRANT_ROWS, { since: '2026-11-14T10:00:02.000Z' });
    assert.strictEqual(windowed.samples, 4, 'only the rows inside the window');
    assert.strictEqual(windowed.landingMaxConcurrent, 2, 'concurrency starts from zero inside the window');
    assert.strictEqual(windowed.landingWaitP90Ms, 300);
  });

  test('readGrantLog: every day file the window can hold, oldest first, torn line counted out', async () => {
    const brokerDir = fs.mkdtempSync(path.join(os.tmpdir(), 'grant-log-'));
    tmpDirs.push(brokerDir);
    const dir = path.join(brokerDir, 'grant-log');
    fs.mkdirSync(dir);
    fs.writeFileSync(path.join(dir, '2026-11-14.jsonl'), GRANT_ROWS.map((row) => JSON.stringify(row)).join('\n') + '\n{"at":"torn');
    fs.writeFileSync(path.join(dir, '2026-11-13.jsonl'), `${JSON.stringify({ at: '2026-11-13T23:00:00.000Z', event: 'grant', role: 'train', leaseId: 'l-old', cpuSlots: 1, waitMs: 1 })}\n`);
    fs.writeFileSync(path.join(dir, 'notes.txt'), 'not a log file\n');
    const rows = await stats.readGrantLog(dir);
    assert.strictEqual(rows.length, GRANT_ROWS.length + 1, 'the torn tail line is dropped, the other day file is read');
    assert.strictEqual(rows[0].at, '2026-11-13T23:00:00.000Z', 'sorted by `at`, so the report window reads forward in time');
    assert.deepStrictEqual(await stats.readGrantLog(path.join(brokerDir, 'absent')), [], 'a broker that has never granted reports no log, never an error');
    assert.deepStrictEqual(await stats.readGrantLog(null), [], 'nor does an unresolvable broker directory');

    // Only the day files the window can hold are read at all.
    const windowed = await stats.readGrantLog(dir, { since: '2026-11-14T00:00:00.000Z' });
    assert.strictEqual(windowed.length, GRANT_ROWS.length, 'the 2026-11-13 file is older than the window and is not read');
    const sameDay = await stats.readGrantLog(dir, { since: '2026-11-13T23:59:59.000Z' });
    assert.strictEqual(sameDay.length, GRANT_ROWS.length + 1, 'a since inside the day keeps that day\'s file');
  });

  test('a REAPED lease stops counting, and an unmatched grant expires at the broker ceiling', () => {
    const reaped = [
      { at: '2026-11-14T11:00:00.000Z', event: 'grant', role: 'train', leaseId: 'A', cpuSlots: 1, waitMs: 10 },
      { at: '2026-11-14T11:00:01.000Z', event: 'grant', role: 'train', leaseId: 'B', cpuSlots: 1, waitMs: 20 },
      // The holder of B died: the broker wrote the release itself.
      { at: '2026-11-14T11:00:02.000Z', event: 'release', role: 'train', leaseId: 'B', cpuSlots: 1, reason: 'reaped' },
      { at: '2026-11-14T11:00:03.000Z', event: 'grant', role: 'train', leaseId: 'C', cpuSlots: 1, waitMs: 30 },
    ];
    const slots = stats.slotsFrom(reaped);
    assert.strictEqual(slots.landingMaxConcurrent, 2, 'B was reaped, so the peak is 2 open leases -- not 3 grants');
    assert.strictEqual(slots.samples, 4);
    // A lease no row ever closed stops counting one broker lease ceiling after its own `at`. The
    // ceiling is the broker's OWN constant, imported by the reader -- this test lays its rows out
    // from it rather than from a number of its own, so a change to the constant moves both.
    const ceiling = brokerModule.DEFAULT_MAX_LEASE_AGE_MS;
    assert.ok(Number.isSafeInteger(ceiling) && ceiling > 0, 'the broker exports its lease ceiling');
    const base = Date.parse('2026-11-14T12:00:00.000Z');
    const stale = ['A', 'B', 'C'].map((leaseId, index) => ({
      at: new Date(base + index * ceiling).toISOString(), event: 'grant', role: 'train', leaseId, cpuSlots: 1, waitMs: 10,
    }));
    // One ceiling apart: each grant is exactly old enough to expire the previous one, so exactly ONE
    // lease is open at every event.
    const expired = stats.slotsFrom(stale);
    assert.strictEqual(expired.landingMaxConcurrent, 1, 'an unmatched grant stops counting at the broker\'s own lease ceiling');
    assert.strictEqual(expired.samples, 3);
    // The SAME rows with a ceiling far above the spacing never expire: this is what makes the line
    // above evidence about the ceiling rather than about the arithmetic.
    assert.strictEqual(stats.slotsFrom(stale, { maxLeaseAge: 10 * ceiling }).landingMaxConcurrent, 3);
  });

  test('cmdStats never throws when the broker directory cannot be resolved', async () => {
    const repo = makeRepo([{ contract: 1, jobId: 'job-s2', from: null, to: 'queued', at: '2026-11-14T09:00:00.000Z' }], 'land-stats-nobroker');
    // The host temp dir the broker derives its directory from is set for THIS case only, and
    // restored below. Without the seam, `cmdStats` resolves the broker dir itself.
    const saved = process.env.CTM_TEST_HOST_TMPDIR;
    const hostTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'host-tmp-'));
    tmpDirs.push(hostTmp);
    try {
      process.env.CTM_TEST_HOST_TMPDIR = hostTmp;
      // (a) no broker has ever written here: slots is null, and nothing throws.
      const empty = await runStatsAt(repo, { useHostBrokerDir: true });
      assert.strictEqual(JSON.parse(empty.stdout).slots, null);
      // (b) the SAME resolution finds a log when there is one, so (a) is "no log", not "no reader".
      const logDir = path.join(hostTmp, 'ctm-memda-test-slots', 'grant-log');
      fs.mkdirSync(logDir, { recursive: true });
      fs.writeFileSync(path.join(logDir, '2026-11-14.jsonl'), `${JSON.stringify({ at: '2026-11-14T09:30:00.000Z', event: 'grant', role: 'train', leaseId: 'l-1', cpuSlots: 1, waitMs: 7 })}\n`);
      const found = await runStatsAt(repo, { useHostBrokerDir: true });
      assert.strictEqual(JSON.parse(found.stdout).slots.landingWaitP90Ms, 7);
      // (c) a broker directory that is a FILE (unreadable) is still "no log", never an error.
      const broken = await runStatsAt(repo, { grantLogDir: path.join(hostTmp, 'not-a-dir') });
      assert.strictEqual(JSON.parse(broken.stdout).slots, null);
    } finally {
      if (saved === undefined) delete process.env.CTM_TEST_HOST_TMPDIR;
      else process.env.CTM_TEST_HOST_TMPDIR = saved;
    }
  });

  test('the CLI report carries slots from the broker grant log, and null when there is no log', async () => {
    // Two jobs, one landed: enough for a report to exist at all -- this case is about `slots`.
    const repo = makeRepo([
      { contract: 1, jobId: 'job-s1', from: null, to: 'queued', at: '2026-11-14T09:00:00.000Z' },
      { contract: 1, jobId: 'job-s1', from: 'queued', to: 'in_progress', at: '2026-11-14T09:01:00.000Z' },
      { contract: 1, jobId: 'job-s1', from: 'in_progress', to: 'landed', at: '2026-11-14T09:05:00.000Z' },
    ], 'land-stats-slots');
    const withoutLog = JSON.parse((await runStatsAt(repo, { grantLogDir: path.join(repo, '.no-grant-log') })).stdout);
    assert.strictEqual(withoutLog.slots, null, 'no grant log on the host ⇒ no fabricated zero');

    const brokerDir = fs.mkdtempSync(path.join(os.tmpdir(), 'stats-slots-'));
    tmpDirs.push(brokerDir);
    fs.mkdirSync(path.join(brokerDir, 'grant-log'));
    fs.writeFileSync(path.join(brokerDir, 'grant-log', '2026-11-14.jsonl'), GRANT_ROWS.map((row) => JSON.stringify(row)).join('\n') + '\n');
    const withLog = JSON.parse((await runStatsAt(repo, { grantLogDir: path.join(brokerDir, 'grant-log'), values: { since: '2026-11-14T00:00:00.000Z' } })).stdout);
    assert.strictEqual(withLog.slots.landingMaxConcurrent, 4);
    assert.strictEqual(withLog.slots.landingWaitP90Ms, 300);
    assert.strictEqual(withLog.slots.samples, 6);
    // And the same window WITHOUT the rows is null, so the section is genuinely window-scoped.
    const outside = JSON.parse((await runStatsAt(repo, { grantLogDir: path.join(brokerDir, 'grant-log'), values: { since: '2026-11-15T00:00:00.000Z' } })).stdout);
    assert.strictEqual(outside.slots, null);
  });
});

// The `root` seam every helper above passes is only sound while it names the SAME directory the verb
// resolves for that repo through git (state.landingDir -> `git rev-parse --git-common-dir`). One git
// child, here, keeps the shortcut honest.
test('fixtureRoot is the landing root state.landingDir resolves for a makeRepo repository', () => {
  const { landingDir } = require('../lib/landing/state');
  const repo = makeRepo([], 'land-stats-root-seam');
  assert.strictEqual(fs.realpathSync(landingDir(repo)), fs.realpathSync(fixtureRoot(repo)));
});
