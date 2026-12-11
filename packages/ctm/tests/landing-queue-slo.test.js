'use strict';
// Acceptance: the seeded-store SLO keys.
//
// `land stats --json` must expose timeToGreen, fenceStale, phaseCpu, discarded and queueDepth (plus
// the fastPath split) as top-level keys, and every one of them must be NON-NULL on a seeded
// fixture store.
//
// The assertion here is deliberately `!== null` and NOT truthy: a reader that silently returns null
// makes the SLO invisible, and an invisible SLO is the failure mode this file exists to catch. That
// is why the empty-store case below asserts the KEY is non-null while its VALUES are allowed to be
// null/0 — "nobody measured this" is a legitimate state, "the report has no such key" is not.
//
// The verb is driven IN-PROCESS (bin/land.js's own flag parser feeding lib/landing/stats.js's
// command, read through its `write` seam) — the same code path the binary runs, with no child
// process, so this file stays in the unit tier (tools/classify-test-tier.js `uses-child-process`).

const { test, describe, before, after } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const stats = require('../lib/landing/stats');
const queue = require('../lib/landing/queue');
const land = require('../bin/land.js');
const fenceStatus = require('../lib/landing/fence-status');
const readModels = require('../lib/landing/queue-read-models');
const state = require('../lib/landing/state');
const executionProgress = require('../lib/landing/execution-progress');
// Required through the queue's own split part (the same module instance `lib/landing/queue.js`
// loaded, so `S` is initialized) — the facade re-exports the queue's verbs, not this enum.
const mainRed = require('../lib/landing/queue/parts/02-main-red');

// The keys this package adds, in a fixed order. Kept as ONE list so a
// rename can never leave half the file asserting the old spelling. The `queueDepthByHour`
// (the per-hour time axis over the same depth samples) is appended by the same rule — it is one more
// top-level key `land stats --json` must always publish, and never as `null`.
const SLO_KEYS = ['timeToGreen', 'fenceStale', 'phaseCpu', 'discarded', 'queueDepth', 'fastPath', 'queueDepthByHour'];

const SINCE = '2026-11-10T00:00:00.000Z';
const DAY = '2026-11-10';

const tmpDirs = [];

// A throwaway repository whose `<git-common-dir>` is `<tmp>/.git`. Written by hand (HEAD + objects +
// refs is all `git rev-parse --git-common-dir` needs) so no `git init` child process is spawned.
function makeRepo(name) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `${name}-`));
  tmpDirs.push(dir);
  fs.mkdirSync(path.join(dir, '.git', 'objects'), { recursive: true });
  fs.mkdirSync(path.join(dir, '.git', 'refs', 'heads'), { recursive: true });
  fs.writeFileSync(path.join(dir, '.git', 'HEAD'), 'ref: refs/heads/main\n');
  return dir;
}

function landingRoot(repo) {
  return path.join(repo, '.git', 'landing');
}

function writeMetrics(root, rows) {
  const dir = path.join(root, 'metrics');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, `${DAY}.jsonl`), rows.map((row) => JSON.stringify(row)).join('\n') + '\n');
}

// bin/land.js's own parser + lib/landing/stats.js's command, with no child process.
//
// The same defect fixed in land-stats.test.js: `cmdStats` resolves the
// broker's grant log from `grantLogDir`, and falls back to `defaultGrantLogDir()` when the seam is
// `undefined` — the HOST's LIVE `<brokerDir>/grant-log`, whose day files can hold a huge number of
// rows. Every call here therefore
// names its own directory through the seam: by default one that does not exist, which
// `tools/test-broker-context.js#readGrantLog` reads as "no log" (`slots: null`) and never as an error.
// A case that genuinely needs grant-log rows passes a real directory.
async function runStats(cwd, argv, { grantLogDir = path.join(cwd, '.no-grant-log') } = {}) {
  const opts = land.parseArgs(argv, land.FLAG_SPECS.stats);
  const chunks = [];
  const status = await stats.cmdStats(opts, cwd, {
    write: (chunk) => chunks.push(String(chunk)),
    grantLogDir,
  });
  return { status, stdout: chunks.join('') };
}

function jsonReport(res) {
  assert.strictEqual(res.status, 0, `land stats exited ${res.status}: ${res.stdout}`);
  return JSON.parse(res.stdout);
}

// Every key is PRESENT and NON-NULL. The value is deliberately not inspected here.
function assertKeysPresent(report, label) {
  for (const key of SLO_KEYS) {
    assert.ok(Object.prototype.hasOwnProperty.call(report, key), `${label}: the report is missing the ${key} key`);
    assert.notStrictEqual(report[key], null, `${label}: ${key} is null — the SLO would be invisible`);
    assert.strictEqual(typeof report[key], 'object', `${label}: ${key} must be an object`);
  }
}

after(() => {
  for (const dir of tmpDirs) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch (error) {
      /* expected: a temp dir the OS already reclaimed — cleanup is best-effort, never a test result */
    }
  }
});

describe('the five SLO keys on a seeded store', () => {
  test('every key is present and non-null, and its values come from the store', async () => {
    const repo = makeRepo('landing-queue-slo');
    const root = landingRoot(repo);
    fs.mkdirSync(root, { recursive: true });

    // --- the metrics rows: a discarded gate result, two depth samples and three
    // verifier runs split by the fast path ---
    writeMetrics(root, [
      { contract: 2, event: 'gate_discarded', jobId: 'job-1', runId: 'run-1', reason: 'superseded', gateSeconds: 1800, at: `${DAY}T10:00:00.000Z` },
      { contract: 2, event: 'queue_depth', open: 3, oldestOpenAgeSeconds: 600, at: `${DAY}T10:05:00.000Z` },
      { contract: 2, event: 'queue_depth', open: 5, oldestOpenAgeSeconds: 900, at: `${DAY}T10:10:00.000Z` },
      { contract: 2, event: 'verify', tip: 'tip-1', verdict: 'FAIL', seconds: 80, failFast: true, fence: 'hold', at: `${DAY}T10:15:00.000Z` },
      { contract: 2, event: 'verify', tip: 'tip-2', verdict: 'PASS', seconds: 0, fence: 'advance_cached', at: `${DAY}T10:20:00.000Z` },
      { contract: 2, event: 'verify', tip: 'tip-3', verdict: 'PASS', seconds: 700, fence: 'advance', at: `${DAY}T10:25:00.000Z` },
    ]);

    // --- the fence observation, through its own writer: V unchanged behind a moved tip, held
    // for a named reason, so `since` starts and `unchanged` counts ---
    fenceStatus.noteFenceObservation(root, {
      validated: 'v0001', tip: 'tip-1', verdict: 'FAIL', identities: [], advanced: false,
      holdReason: 'new_failure', now: Date.parse(`${DAY}T09:00:00.000Z`),
    });

    // --- one CLOSED main-red episode: first seen at 09:00, proved green 90 minutes later.
    // Written through the ledger's own producers, so the on-disk shape is the production one. ---
    queue.recordMainRed(root, { file: 'tests/example.test.js', firstSeen: `${DAY}T09:00:00.000Z` });
    await queue.closeMainRed(root, { file: 'tests/example.test.js', at: `${DAY}T10:30:00.000Z`, closedBy: 'verifier' });

    const report = jsonReport(await runStats(repo, ['--json', '--since', SINCE]));
    assertKeysPresent(report, 'seeded store');

    // The 90-minute episode, and only the CLOSED one — an open red has no duration yet.
    assert.deepStrictEqual(report.timeToGreen, { p50: 90, p90: 90, max: 90, n: 1 });

    // The hold the last run recorded, with the clock V's first sighting started.
    assert.strictEqual(report.fenceStale.unchanged, 1);
    assert.strictEqual(report.fenceStale.holdReason, 'new_failure');
    assert.ok(Number.isFinite(report.fenceStale.sinceSeconds) && report.fenceStale.sinceSeconds > 0,
      `sinceSeconds must be a measured age, got ${report.fenceStale.sinceSeconds}`);

    // One discarded run, and the gate hours it burned (1800 s = 0.5 h).
    assert.deepStrictEqual(report.discarded, { count: 1, gateHours: 0.5 });

    // `oldestOpenAgeSeconds` is the NEWEST sample's own value (900, not 600 — that is the read,
    // not a re-derivation), and p50/p90 are the nearest-rank over both samples.
    assert.strictEqual(report.queueDepth.oldestOpenAgeSeconds, 900);
    assert.ok(Number.isFinite(report.queueDepth.p50) && Number.isFinite(report.queueDepth.p90));

    // Both samples fall in the 10:00 hour, so there is ONE bucket whose max/last age is
    // the newest sample's own 900 s. Same store, same rows, one more view of them.
    assert.deepStrictEqual(report.queueDepthByHour, [
      { hour: Math.floor(Date.parse(`${DAY}T10:00:00.000Z`) / 3600000), hourStart: `${DAY}T10:00:00.000Z`, n: 2, maxOpen: 5, maxOldestOpenAgeSeconds: 900, lastOldestOpenAgeSeconds: 900 },
    ]);

    // The fast path is reported SEPARATELY from the memo replays — that split is the whole point.
    assert.strictEqual(report.fastPath.runs, 3);
    assert.strictEqual(report.fastPath.fastRuns, 2); // 80 s and 0 s are both under 100 s
    assert.strictEqual(report.fastPath.failFastRuns, 1);
    assert.strictEqual(report.fastPath.memoReplays, 1);
    assert.strictEqual(report.fastPath.unmeasured, 0);
  });

  test('an EMPTY store still publishes every key — never null, values allowed to be unknown', async () => {
    // The failure mode is a reader that returns null when the store was merely empty. A repository
    // whose runner has not restarted yet has no `queue_depth` rows at all; the report must still
    // carry the key, with a null value, so a consumer can tell "no sample" from "no such metric".
    const repo = makeRepo('landing-queue-slo-empty');
    fs.mkdirSync(landingRoot(repo), { recursive: true });

    const report = jsonReport(await runStats(repo, ['--json', '--since', SINCE]));
    assertKeysPresent(report, 'empty store');

    assert.deepStrictEqual(report.timeToGreen, { p50: null, p90: null, max: null, n: 0 });
    assert.deepStrictEqual(report.discarded, { count: 0, gateHours: 0 });
    assert.deepStrictEqual(report.queueDepth, { oldestOpenAgeSeconds: null, p50: null, p90: null });
    // An empty store samples NO hour, so the list is empty — it is never `null`, and no hour is
    // invented to fill it.
    assert.deepStrictEqual(report.queueDepthByHour, []);
    assert.deepStrictEqual(report.phaseCpu, {});
    assert.strictEqual(report.fastPath.runs, 0);
    assert.strictEqual(report.fastPath.fastPathShare, null);
  });
});

describe('phaseCpu is read from the selection records', () => {
  test('sloKeys aggregates a mixed selection store without NaN', () => {
    // The pure seam, driven directly so the aggregate is pinned exactly — the CLI above proves the
    // wiring, this pins the arithmetic (including a legacy scalar beside the new twin record).
    const keys = readModels.sloKeys({
      selectionRecords: [
        { phases: { tests: { verdict: 'PASS', seconds: 12.5, cpu: 1.5 } } },
        { phases: { tests: 10 } }, // a legacy scalar: wall SECONDS, CPU never recorded
        { phases: { lint: { wall: 3, cpu: 0.25 } } },
      ],
      now: Date.parse(`${DAY}T12:00:00.000Z`),
    });
    assert.deepStrictEqual(keys.phaseCpu, {
      lint: { wallMs: 3000, cpuMs: 250, n: 1 },
      tests: { wallMs: 22500, cpuMs: 1500, n: 2 },
    });
    assert.ok(!JSON.stringify(keys.phaseCpu).includes('null') || keys.phaseCpu.tests.cpuMs === 1500,
      'a measured CPU must survive the aggregate');
  });

  test('a phase nobody measured reports cpuMs null, never 0', () => {
    const keys = readModels.sloKeys({ selectionRecords: [{ phases: { tests: { verdict: 'PASS', seconds: 4, cpu: null } } }] });
    assert.strictEqual(keys.phaseCpu.tests.wallMs, 4000);
    assert.strictEqual(keys.phaseCpu.tests.cpuMs, null, 'null means "not recorded"; 0 would mean "free"');
  });
});

// --- the discarded-run record --------------------------------------------------------
// The discarded-run record, and how its counter reconciles with the startsPerLanded proxy.
//
// The reader side was already exercised above; this block is the WRITER: every reason comes
// out of a real queue transition (no test-only entry point), every row has the one record shape, the
// execution record says so itself, and an unmeasured wall is `null` rather than `0`.

function scratch(prefix) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(root);
  state.ensureDirs(root);
  return root;
}

function metricRows(root) {
  const dir = queue.metricsDir(root);
  if (!fs.existsSync(dir)) return [];
  const out = [];
  for (const name of fs.readdirSync(dir).sort()) {
    for (const line of fs.readFileSync(path.join(dir, name), 'utf8').split('\n').filter(Boolean)) {
      out.push(JSON.parse(line));
    }
  }
  return out;
}

function discardRows(root) {
  return metricRows(root).filter((row) => row.event === 'gate_discarded');
}

// One job record shaped like the runner's own. `execution` — when given — is a gate invocation
// `{ id, startedAt, finishedAt, state }`: it is written through the PRODUCTION execution writer and
// mirrored onto the job as `gateExecution`, which is exactly what `gate.js#recordExecutionOnJobs`
// leaves behind once a run returns.
function seedJob(root, { id, state: jobState = 'queued', execution = null, extra = {} }) {
  let summary = null;
  if (execution) {
    const started = executionProgress.depsOf({ nowMs: execution.startedAt, uuid: () => execution.id });
    const record = executionProgress.createExecution({ root, trainId: `train-${id}`, memberIds: [id] }, started);
    executionProgress.finalizeExecution(
      record,
      { state: execution.state || 'finished' },
      executionProgress.depsOf({ nowMs: execution.finishedAt }),
    );
    summary = executionProgress.summaryOf(executionProgress.readExecution(root, execution.id));
  }
  queue.enqueue(root, {
    contract: state.CONTRACT,
    id,
    repo: root,
    branch: 'main',
    tip: 'a'.repeat(40),
    title: `${id}: fixture`,
    kind: null,
    submittedBy: { session: null, pid: process.pid, cwd: '/' },
    state: jobState,
    reason: null,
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
    timestamps: { queued: queue.nowIso() },
    gateLog: null,
    gateExecution: summary,
    ...extra,
  });
  return queue.readJob(root, id);
}

// One completed run of 600 s, the fixture wall every case below is measured against.
const RUN = { id: 'run-600', startedAt: 1700000000000, finishedAt: 1700000600000, state: 'finished' };
const ROW_KEYS = ['at', 'contract', 'event', 'gateSeconds', 'jobId', 'reason', 'runId'];

describe('the discarded-run record', () => {
  test('the reason enum is the closed set of four', () => {
    assert.deepStrictEqual([...mainRed.GATE_DISCARD_REASONS],
      ['superseded', 'train_replaced', 'canceled_during_gate', 'retip']);
  });

  test('canceled_during_gate: a stop settled after the gate returned discards its result', () => {
    const root = scratch('canceled');
    seedJob(root, { id: 'j-cancel', state: 'in_progress', execution: RUN });

    // bin/land.js#stopBeforeLanding (checkpoints 3/4) and admission-stop.js#settleStopped both reach
    // this exact write: the run's result is already on the record and the job settles terminal.
    const next = queue.finishJob(root, 'j-cancel', { state: 'canceled', reason: 'stopped' });

    assert.equal(next.gateExecution.discarded, true, 'the execution is marked on the JOB record');
    const rows = discardRows(root);
    assert.equal(rows.length, 1, JSON.stringify(rows));
    assert.deepStrictEqual(Object.keys(rows[0]).sort(), ROW_KEYS);
    assert.equal(rows[0].contract, 2);
    assert.equal(rows[0].jobId, 'j-cancel');
    assert.equal(rows[0].runId, RUN.id);
    assert.equal(rows[0].reason, 'canceled_during_gate');
    assert.equal(rows[0].gateSeconds, 600);
    assert.match(rows[0].at, /^\d{4}-\d{2}-\d{2}T/);

    // The other half: the EXECUTION record itself is distinguishable from a productive one.
    const execution = executionProgress.readExecution(root, RUN.id);
    assert.equal(execution.discarded, true);
    assert.equal(execution.discardReason, 'canceled_during_gate');
    assert.equal(execution.state, 'finished', 'marking a discard never rewrites what the run did');
  });

  test('train_replaced: the target moved under every round, so the approved train never landed', () => {
    const root = scratch('train-replaced');
    seedJob(root, { id: 'j-moved', state: 'in_progress', execution: RUN });

    // bin/land.js:958 — the `cas_lost` retrain loop exhausted its rounds.
    queue.finishJob(root, 'j-moved', { state: 'blocked', reason: 'target_moving' });

    const rows = discardRows(root);
    assert.equal(rows.length, 1, JSON.stringify(rows));
    assert.equal(rows[0].reason, 'train_replaced');
    assert.equal(rows[0].jobId, 'j-moved');
    assert.equal(rows[0].runId, RUN.id);
    assert.equal(rows[0].gateSeconds, 600);
  });

  test('retip: a re-tip of a queued job discards the run recorded against the OLD tip', () => {
    const root = scratch('retip');
    seedJob(root, { id: 'j-retip', execution: RUN });

    // lib/landing/submit.js#resolveOwnJob — the session re-submits and the job is still `queued`.
    const result = queue.retipQueuedJob(root, 'j-retip', { newTip: 'b'.repeat(40), title: 't', conflictPreview: null });

    assert.equal(result.ok, true, JSON.stringify(result));
    assert.equal(result.job.gateExecution.discarded, true);
    const rows = discardRows(root);
    assert.equal(rows.length, 1, JSON.stringify(rows));
    assert.equal(rows[0].reason, 'retip');
    assert.equal(rows[0].gateSeconds, 600);
  });

  test('superseded: a newer job for the branch retires the older one and its run', () => {
    const root = scratch('superseded');
    seedJob(root, { id: 'j-old', state: 'blocked', execution: RUN, extra: { verdict: 'FAIL' } });

    // lib/landing/submit.js:173 / queue-sync-claims.js:143 — a newer job retires every blocked job of
    // the branch (`retiredBy.kind === 'superseded'`).
    const next = queue.retireJob(root, 'j-old', { kind: 'superseded', jobId: 'j-newer' });

    assert.equal(next.retiredBy.kind, 'superseded');
    assert.equal(next.gateExecution.discarded, true);
    const rows = discardRows(root);
    assert.equal(rows.length, 1, JSON.stringify(rows));
    assert.equal(rows[0].reason, 'superseded');
    assert.equal(rows[0].runId, RUN.id);
    assert.equal(rows[0].gateSeconds, 600);
  });

  test('a LANDING is not a discard, a failed gate is its own verdict, and an unrun job writes nothing', () => {
    const root = scratch('negative');
    seedJob(root, { id: 'j-land', state: 'in_progress', execution: RUN });
    seedJob(root, { id: 'j-fail', state: 'in_progress', execution: RUN });
    seedJob(root, { id: 'j-never', state: 'in_progress' });

    queue.finishJob(root, 'j-land', { state: 'landed', reason: null, verdict: 'PASS' });
    queue.finishJob(root, 'j-fail', { state: 'failed', reason: 'gate_failed', verdict: 'FAIL' });
    queue.finishJob(root, 'j-never', { state: 'canceled', reason: 'stopped' });

    assert.deepStrictEqual(discardRows(root), [], 'only a throw-away of a COMPLETED run is a discard');
    // Additive-when-true: a productive run's summary carries no `discarded` key at all.
    assert.equal(queue.readJob(root, 'j-land').gateExecution.discarded, undefined);
    assert.equal(queue.readJob(root, 'j-fail').gateExecution.discarded, undefined);
    assert.equal(queue.readJob(root, 'j-never').gateExecution, null, 'no run, no summary, no row');
  });

  test('an unmeasured wall is null — never 0, which would read as "this run was free"', () => {
    const root = scratch('unmeasured');
    // A summary with no usable boundaries: the record was written by a binary that could not measure
    // the run (or by a clock that moved under it). The row still goes out.
    seedJob(root, {
      id: 'j-null',
      state: 'in_progress',
      extra: { gateExecution: { id: 'run-null', state: 'finished', startedAt: null, finishedAt: null, discarded: false } },
    });

    queue.finishJob(root, 'j-null', { state: 'canceled', reason: 'stopped' });

    const rows = discardRows(root);
    assert.equal(rows.length, 1, JSON.stringify(rows));
    assert.strictEqual(rows[0].gateSeconds, null, 'null is "not measured"; 0 is a measurement');
    assert.notStrictEqual(rows[0].gateSeconds, 0);
    assert.equal(rows[0].runId, 'run-null');

    // …and the reader keeps its promise: an unmeasured discard is COUNTED, and adds nothing to the
    // hours — the count and the wall are two different facts.
    assert.deepStrictEqual(readModels.discardedFrom(rows), { count: 1, gateHours: 0 });
  });

  test('the reader never regresses: discardedFrom picks the writer\'s rows up', () => {
    const root = scratch('reader');
    seedJob(root, { id: 'j-a', execution: RUN });
    seedJob(root, { id: 'j-b', execution: { ...RUN, id: 'run-1200', finishedAt: RUN.startedAt + 1200000 } });
    queue.retipQueuedJob(root, 'j-a', { newTip: 'b'.repeat(40), title: 't', conflictPreview: null });
    queue.retipQueuedJob(root, 'j-b', { newTip: 'c'.repeat(40), title: 't', conflictPreview: null });

    const rows = discardRows(root);
    assert.equal(rows.length, 2, JSON.stringify(rows));
    // 600 s + 1200 s = 1800 s = 0.5 h.
    assert.deepStrictEqual(readModels.discardedFrom(rows), { count: 2, gateHours: 0.5 });
  });

  test('one run is recorded once — a second transition on the same record adds no second row', () => {
    const root = scratch('once');
    seedJob(root, { id: 'j-once', state: 'blocked', execution: RUN });

    queue.retireJob(root, 'j-once', { kind: 'superseded', jobId: 'j-newer' });
    assert.equal(discardRows(root).length, 1);
    // The job is terminal now, so a second retirement is refused — but the point is the MARK on the
    // record: the summary already says `discarded`, so no writer can bill the same run twice.
    assert.equal(queue.readJob(root, 'j-once').gateExecution.discarded, true);
    assert.equal(mainRed.gateDiscardReasonFor(queue.readJob(root, 'j-once'), { state: 'blocked', reason: 'target_moving' }), null);
  });

  test('a reason outside the four is a caller bug, never a silent fifth literal', () => {
    const root = scratch('enum');
    seedJob(root, { id: 'j-enum', state: 'in_progress', execution: RUN });
    assert.throws(
      () => mainRed.recordGateDiscardLocked(root, queue.readJob(root, 'j-enum'), 'reticulated'),
      (error) => error.code === 'gate_discard_reason_invalid' && /not one of/.test(error.message),
    );
    assert.deepStrictEqual(discardRows(root), [], 'a refused reason writes nothing');
  });
});

describe('the discard counter reconciles with the startsPerLanded proxy', () => {
  // TOLERANCE, stated rather than tuned:
  //
  //   * On a FIXTURE where every extra start produced exactly one completed, discarded run and every
  //     one of those measured its own wall, the two numbers are EQUAL — tolerance 0 — and that is what
  //     the first case below pins.
  //   * On the LIVE store they are two DIFFERENT measurements and equality is not claimed, because
  //     neither is a subset of the other:
  //       - the proxy is an UPPER bound on the counter: a start that produced no completed gate (a
  //         preempt, a dead-runner reap, a `train_busy` refund) bills no wall, and a run whose
  //         boundaries are unusable contributes `gateSeconds: null` — counted by the proxy, absent
  //         from the counter's sum (the second case below is that shape);
  //       - the counter can EXCEED the proxy, because the proxy is per LANDED job while the
  //         counter also records discards on jobs that never landed.
  //     The reported tolerance is therefore the interval [0, proxy + neverLandedWall]: a number
  //     outside it is a GAP TO REPORT, never a number to tune.
  test('a discarded run per extra start reconciles exactly (tolerance 0)', () => {
    const root = scratch('per-start-reconcile');
    // One job that took two starts: the first was re-tipped away (600 s discarded), the second landed.
    seedJob(root, { id: 'j-1', execution: RUN });
    queue.appendMetric(root, { jobId: 'j-1', from: 'queued', to: 'in_progress', at: queue.nowIso(), seconds: null, gateSeconds: null });
    queue.retipQueuedJob(root, 'j-1', { newTip: 'b'.repeat(40), title: 't', conflictPreview: null });
    queue.appendMetric(root, { jobId: 'j-1', from: 'queued', to: 'in_progress', at: queue.nowIso(), seconds: null, gateSeconds: null });
    queue.finishJob(root, 'j-1', { state: 'landed', reason: null });

    const rows = metricRows(root);
    // The proxy, by its own definition (stats.js: "per landed job, the count of `to:'in_progress'`
    // rows, all of its tips") — the starts BEYOND the first are the re-admissions.
    const landed = new Set(rows.filter((row) => row.to === 'landed').map((row) => row.jobId));
    const startsPerLanded = [...landed].map((id) => rows.filter((row) => row.jobId === id && row.to === 'in_progress').length);
    const proxySeconds = startsPerLanded.reduce((total, starts) => total + (starts - 1) * 600, 0);

    const counterSeconds = discardRows(root).reduce((total, row) => total + (Number(row.gateSeconds) || 0), 0);
    assert.equal(startsPerLanded.length, 1);
    assert.equal(startsPerLanded[0], 2, 'the fixture must actually re-admit the job');
    assert.equal(counterSeconds, 600, 'one discarded run of 600 s');
    assert.equal(counterSeconds, proxySeconds, `counter ${counterSeconds}s vs proxy ${proxySeconds}s`);
  });

  test('an unmeasured run is counted by the counter and contributes no wall — the proxy is the upper bound', () => {
    const root = scratch('unmeasured-proxy');
    // A summary with no usable boundaries — a run this store cannot measure — hand-written, because
    // the production writer always stamps a real clock (that is what `RUN` above records).
    seedJob(root, {
      id: 'j-2',
      extra: { gateExecution: { id: 'run-null', state: 'finished', startedAt: null, finishedAt: null, discarded: false } },
    });
    queue.appendMetric(root, { jobId: 'j-2', from: 'queued', to: 'in_progress', at: queue.nowIso(), seconds: null, gateSeconds: null });
    queue.retipQueuedJob(root, 'j-2', { newTip: 'b'.repeat(40), title: 't', conflictPreview: null });

    const counter = readModels.discardedFrom(discardRows(root));
    assert.equal(counter.count, 1, 'the discard is recorded even though its wall is unknown');
    assert.equal(counter.gateHours, 0, 'an unknown wall adds no hours to the sum');
    assert.strictEqual(discardRows(root)[0].gateSeconds, null, 'the ROW never says 0 — that would be a measurement');
  });
});

// --- the oldest-open-job age, reported per hour ------------------------------------
//
// `queueDepth` answers "how deep is the queue" with ONE number and no time axis at all. This is the same
// `event: 'queue_depth'` samples, bucketed by hour — the time axis needed before
// anyone proposes a depth bound (which is a written report, not code).
//
// The THREE STATES are the whole point, and each has its own case below: an hour nobody sampled (absent
// from the result), an hour whose every sample found nothing open (`n > 0`, age `null` — NOT 0), and an
// hour that measured a real waiting job. A reader that collapses the first two reports a null/zero
// everywhere on an idle box, which is exactly how the metric would be silently worthless.

describe('the oldest-open-job age per hour', () => {
  const hourOf = (iso) => Math.floor(Date.parse(iso) / 3600000);
  const depth = (iso, open, age) => ({ contract: 2, event: 'queue_depth', open, oldestOpenAgeSeconds: age, at: iso });

  test('STATE 1 — an hour with no sample is ABSENT; no bucket is ever invented for it', () => {
    assert.deepStrictEqual(readModels.queueDepthByHourFrom([]), [], 'no rows at all is an empty list, never null');
    assert.deepStrictEqual(readModels.queueDepthByHourFrom(undefined), []);
    // Only non-`queue_depth` rows: still no depth sample, so still no bucket.
    assert.deepStrictEqual(readModels.queueDepthByHourFrom([{ contract: 2, event: 'verify', tip: 't', verdict: 'PASS', seconds: 5, at: `${DAY}T10:30:00.000Z` }]), []);
    // A row that cannot be dated belongs to no hour: it is skipped rather than filed under `NaN`.
    assert.deepStrictEqual(readModels.queueDepthByHourFrom([depth('not-a-timestamp', 9, 99999)]), []);
  });

  test('STATE 2 — sampled, nothing open: the bucket exists with n > 0 and a NULL age, never 0', () => {
    const idle = readModels.queueDepthByHourFrom([
      depth(`${DAY}T03:05:00.000Z`, 0, null),
      depth(`${DAY}T03:35:00.000Z`, 0, null),
    ]);
    assert.equal(idle.length, 1, 'the hour WAS sampled — the bucket must be here');
    assert.deepStrictEqual(idle[0], {
      hour: hourOf(`${DAY}T03:00:00.000Z`),
      hourStart: `${DAY}T03:00:00.000Z`,
      n: 2,
      maxOpen: 0,
      maxOldestOpenAgeSeconds: null,
      lastOldestOpenAgeSeconds: null,
    });
    // The distinction the whole reader exists to keep: "no job was waiting" is not "a job waited 0 s".
    assert.notStrictEqual(idle[0].maxOldestOpenAgeSeconds, 0);
    assert.notStrictEqual(idle[0].lastOldestOpenAgeSeconds, 0);
  });

  test('STATE 3 — sampled, a job was open: the real age in seconds, and the per-hour max', () => {
    const busy = readModels.queueDepthByHourFrom([
      depth(`${DAY}T05:10:00.000Z`, 1, 120),
      depth(`${DAY}T05:25:00.000Z`, 3, 900),
      depth(`${DAY}T05:55:00.000Z`, 2, 450),
    ]);
    assert.equal(busy.length, 1);
    assert.equal(busy[0].n, 3);
    assert.equal(busy[0].maxOpen, 3);
    assert.equal(busy[0].maxOldestOpenAgeSeconds, 900, 'the oldest job seen in the hour');
    assert.equal(busy[0].lastOldestOpenAgeSeconds, 450, 'the newest MEASURED sample in the hour');
  });

  test('hours are bucketed one per clock hour, oldest first, and a gap hour stays a gap', () => {
    // Deliberately out of chronological order, and with 11:xx missing entirely: the result is sorted by
    // hour, the missing hour is not filled in with a zero-depth bucket, and "last" within the 10:xx
    // bucket is the NEWEST sample by `at` (10:20's 900 s), not the last array element (10:05's 400 s).
    const byHour = readModels.queueDepthByHourFrom([
      depth(`${DAY}T12:15:00.000Z`, 4, 1200),
      depth(`${DAY}T10:20:00.000Z`, 3, 900),
      depth(`${DAY}T10:05:00.000Z`, 1, 400),
    ]);
    assert.deepStrictEqual(byHour, [
      { hour: hourOf(`${DAY}T10:00:00.000Z`), hourStart: `${DAY}T10:00:00.000Z`, n: 2, maxOpen: 3, maxOldestOpenAgeSeconds: 900, lastOldestOpenAgeSeconds: 900 },
      { hour: hourOf(`${DAY}T12:00:00.000Z`), hourStart: `${DAY}T12:00:00.000Z`, n: 1, maxOpen: 4, maxOldestOpenAgeSeconds: 1200, lastOldestOpenAgeSeconds: 1200 },
    ]);
    assert.ok(!byHour.some((bucket) => bucket.hour === hourOf(`${DAY}T11:00:00.000Z`)),
      'the 11:00 hour was never sampled, so it must not appear');
  });

  test('a later idle sample does not erase the age the hour already measured', () => {
    // The queue drained inside the hour: the last sample found nothing open. `lastOldestOpenAgeSeconds`
    // is the last sample that MEASURED an age (like `queueDepthFrom`, which reads numeric samples
    // only), so the drain is not reported as "no job was ever old".
    const buckets = readModels.queueDepthByHourFrom([
      depth(`${DAY}T06:10:00.000Z`, 2, 300),
      depth(`${DAY}T06:50:00.000Z`, 0, null),
    ]);
    assert.equal(buckets.length, 1);
    assert.equal(buckets[0].n, 2, 'both samples are counted in the hour');
    assert.equal(buckets[0].maxOpen, 2, 'the drain is not an un-measurement of what was measured');
    assert.equal(buckets[0].maxOldestOpenAgeSeconds, 300);
    assert.equal(buckets[0].lastOldestOpenAgeSeconds, 300);
  });

  test('the per-hour buckets reach `land stats --json` as queueDepthByHour', async () => {
    const repo = makeRepo('landing-queue-slo-byhour');
    const root = landingRoot(repo);
    fs.mkdirSync(root, { recursive: true });
    writeMetrics(root, [
      depth(`${DAY}T08:30:00.000Z`, 4, 7200),
      depth(`${DAY}T09:30:00.000Z`, 0, null),
      { contract: 2, event: 'gate_discarded', jobId: 'job-x', runId: 'run-x', reason: 'retip', gateSeconds: 600, at: `${DAY}T09:45:00.000Z` },
    ]);

    const report = jsonReport(await runStats(repo, ['--json', '--since', SINCE]));
    assertKeysPresent(report, 'per-hour seeded store');

    const byHour = report.queueDepthByHour;
    assert.ok(Array.isArray(byHour), `queueDepthByHour must be an array, got ${typeof byHour}`);
    assert.deepStrictEqual(byHour, [
      { hour: hourOf(`${DAY}T08:00:00.000Z`), hourStart: `${DAY}T08:00:00.000Z`, n: 1, maxOpen: 4, maxOldestOpenAgeSeconds: 7200, lastOldestOpenAgeSeconds: 7200 },
      { hour: hourOf(`${DAY}T09:00:00.000Z`), hourStart: `${DAY}T09:00:00.000Z`, n: 1, maxOpen: 0, maxOldestOpenAgeSeconds: null, lastOldestOpenAgeSeconds: null },
    ]);
  });
});
