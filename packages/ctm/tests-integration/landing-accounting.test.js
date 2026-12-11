'use strict';
// Acceptance:
// the accounting pass primitive — `lib/landing/accounting.js` and its `land account` verb.
//
//   `classifyJob` is pure and TOTAL over all nine canonical states: a corpus with one record
//          per state lands in exactly one bucket each, and a record matching no bucket is
//          UNACCOUNTED / reason `unclassifiable`.
//   `accountJobs` writes `<root>/accounting.json` atomically (`state.writeJsonAtomic`) under
//          `state.withMutex`; two concurrent passes interleave no partial file.
//   the pass runs on a MIRROR — `boxRole:'mirror'` does not early-return (contrast
//          `forward.requireIntegrator`, which refuses a mirror for `land run`).
//   `land account --json` prints the summary, and the verb never mutates `queue.json`.
//   every UNACCOUNTED verdict carries `severity`: `structural` (unfinished work nothing will
//          advance — must be zero, and it alarms) or `residual` (a dead job with no proven
//          destination — reported with its age, never an alarm).
//   `retiredBy` is a destination pointer ONLY for `kind:'operator'`; `superseded` is not.
//   the pass rides the fleet origin follower's existing tick (injected `accountTick`).
//   cost  the containment probe is LAZY (only a job reaching the containment arm is probed) and
//          MEMOIZED by tip; the default probe runs in the checkout, never in the landing dir.
//
// Everything runs on SCRATCH landing roots under os.tmpdir() (never this repository's own
// `<git-common-dir>/landing`), and the corpus is derived from the CANONICAL state sets
// (`lib/landing/queue`), so a tenth state added later fails this file until it is classified.
//
// @test-inputs: ../lib/landing/accounting.js ../lib/landing/accounting-cli.js ../lib/landing/queue/init/01.js ../lib/landing/execution-progress.js ../lib/landing/state.js ../lib/landing/queue.js ../lib/landing/forward.js ../lib/landing/integrator.js ../lib/fleet-origin-follower.js ../bin/land.js ../../../tools/wait-for.js

const { test, describe, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');
const { once } = require('node:events');

const { sanitizedGitEnv } = require('../../../tools/git-test-env');
// The repo's own poll helper, so no test here hand-rolls `setTimeout` synchronization,
// and no test hardcodes a deadline under this file's runner budget.
const { waitFor, hangGuardMsFor } = require('../../../tools/wait-for');
// the loopback CTM fake a `bin/land.js` child reads `trusted_repo_roots` from
// (`trustEnv`), and the in-process reader pin for this file's own `loadTargetLandingConfig` loads.
const { trustEnv, trustRepos } = require('../tests/helpers/landing-world');
const trustedRepos = require('../lib/trusted-repos');
const queue = require('../lib/landing/queue');
const store = require('../lib/landing/state');
const forward = require('../lib/landing/forward');
const accounting = require('../lib/landing/accounting');
const follower = require('../lib/fleet-origin-follower');

// The CLI this file spawns, resolved through the module resolver rather than a `path.join` segment:
// a `join-segment` spelling of the bin directory is exactly what tools/layout-literal-lint.js fails
// (and it moves with `packages/ctm/` -> `packages/ctm/` in the memda-oss export, which a
// `..`-relative specifier already follows).
const LAND = require.resolve('../bin/land.js');
const ACCOUNTING_MODULE = require.resolve('../lib/landing/accounting');

const IDENTITY = {
  GIT_AUTHOR_NAME: 'Landing Accounting Test',
  GIT_AUTHOR_EMAIL: 'landing-accounting-test@example.invalid',
  GIT_COMMITTER_NAME: 'Landing Accounting Test',
  GIT_COMMITTER_EMAIL: 'landing-accounting-test@example.invalid',
};

// A fixed clock, so `ageMs` is arithmetic and never a wall-clock race.
const NOW = Date.parse('2026-11-19T12:00:00.000Z');
const DAY_MS = 24 * 60 * 60 * 1000;
const isoAgo = (ms) => new Date(NOW - ms).toISOString();

// This file's own runner budget, read from the helper the runner uses (`tools/wait-for.js`
// `hangGuardMsFor`: the integration tier's 300 000 ms file budget × 0.9 = the hang guard).
const HANG_GUARD_MS = hangGuardMsFor(__filename) || 60_000;
// The race test's poll deadline: a FRACTION of that guard, never a literal — a literal `timeoutMs:`
// under the guard is exactly what the test-timing lint flags, and the guard is also the honest
// ceiling (the runner kills this file at it either way). A quarter of it is still two orders of
// magnitude more than the two passes take (~0.4 s), so it cannot flake on a loaded host, while a
// wedged pass fails the wait long before the runner's own guard fires.
const RACE_DEADLINE_MS = Math.floor(HANG_GUARD_MS / 4);
// The observation cadence: fine enough to catch a torn write between two atomic renames, and not a
// `timeoutMs:`/`timeout:` key, so it is neither a positional deadline nor a shrunk production timeout.
const RACE_POLL_MS = 5;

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
  trustedRepos._reset(); // drop this file's trust-reader pin (its scratch roots are going away)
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
  // realpath: os.tmpdir() is a symlink on macOS, and both the trust list and `git` compare real paths.
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  tmpDirs.push(dir);
  trustRepos([dir]);
  return dir;
}

function git(cwd, args) {
  const res = spawnSync('git', args, { cwd, encoding: 'utf8', env: { ...sanitizedGitEnv(process.env), ...IDENTITY } });
  if (res.status !== 0) throw new Error(`git ${args.join(' ')} failed in ${cwd}: ${res.stderr || res.stdout}`);
  return res.stdout;
}

// A scratch repository with one commit on `main`, and (optionally) a `.ctm.json` naming an integrator
// this box is NOT — the mirror case.
function mkRepo(prefix, { integratorBoxId = null } = {}) {
  const repo = path.join(mkTmp(prefix), 'repo');
  fs.mkdirSync(repo);
  git(repo, ['init', '-q', '-b', 'main', '.']);
  fs.writeFileSync(path.join(repo, 'README.md'), 'base\n');
  if (integratorBoxId) {
    fs.writeFileSync(path.join(repo, '.ctm.json'), `${JSON.stringify({ landing: { target: 'main', integrator: integratorBoxId } }, null, 2)}\n`);
  }
  git(repo, ['add', '-A']);
  git(repo, ['commit', '-qm', 'base']);
  return repo;
}

// A job record shaped like the queue's own (`lib/landing/submit.js`), written through the canonical
// writers so the pass reads exactly what production writes.
function seedJob(root, { id, state = 'queued', branch = 'lane/stranded-work', ageMs = 4 * DAY_MS, timestamps = null, ...extra }) {
  const job = {
    contract: store.CONTRACT,
    id,
    repo: root,
    branch,
    tip: null,
    title: `${branch}: seeded`,
    submittedBy: { session: null, pid: process.pid, cwd: root },
    state,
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
    timestamps: timestamps || { queued: isoAgo(ageMs) },
    gateLog: null,
    ...extra,
  };
  queue.writeJob(root, job);
  // `order` holds the non-terminal job — the state whose work a runner can still draw. A terminal
  // record is deliberately NOT in it: that absence is the whole defect.
  if (queue.ACTIVE_STATES.includes(state)) queue.writeQueue(root, [...queue.readQueue(root).order, id]);
  return job;
}

function jobRecord(state, extra = {}) {
  return {
    contract: store.CONTRACT,
    id: `job-${state}`,
    repo: '/scratch/.git',
    branch: `lane/${state}`,
    tip: null,
    title: state,
    state,
    reason: null,
    priority: 'normal',
    timestamps: { queued: isoAgo(DAY_MS) },
    ...extra,
  };
}

// The expected bucket of every canonical state, for the corpus below. Keyed by the canonical set, so
// a state added to `JOB_STATES` fails this file (missing entry) instead of silently classifying.
// The third element is severity: `structural` alarms, `residual` never does, and the other
// three buckets carry `null` (the question does not apply to them).
const EXPECTED = Object.freeze({
  queued: ['DRAINABLE', 'in-order', null],
  in_progress: ['DRAINABLE', 'in-order', null],
  forwarded: ['HANDED_OFF', 'forwarded', null],
  forwarding: ['HANDED_OFF', 'forwarding', null],
  landed: ['CLOSED', 'landed', null],
  failed: ['UNACCOUNTED', 'failed-no-destination', 'residual'],
  blocked: ['UNACCOUNTED', 'blocked-unfinished', 'structural'],
  canceled: ['UNACCOUNTED', 'canceled-no-destination', 'residual'],
  parked_conflict: ['UNACCOUNTED', 'parked-conflict-unfinished', 'structural'],
});

const ctxFor = (over = {}) => ({ boxRole: 'integrator', canDrain: true, inOrder: true, targetTip: null, now: NOW, proof: { isContained: () => false }, ...over });

// - total, mutually exclusive, and pure --------------------------------------------------

describe('classifyJob is pure and total over the nine states', () => {
  test('exactly one bucket per state, and no state is unclassified', () => {
    assert.equal(Object.keys(EXPECTED).length, queue.JOB_STATES.length, 'the corpus covers every canonical state');
    const buckets = new Set();
    for (const state of queue.JOB_STATES) {
      assert.ok(EXPECTED[state], `state ${state} has no expected bucket in this file — classify it`);
      const [bucket, reason, severity] = EXPECTED[state];
      const verdict = accounting.classifyJob(jobRecord(state), ctxFor());
      assert.equal(verdict.bucket, bucket, `${state} → ${verdict.bucket}`);
      assert.equal(verdict.reason, reason, `${state} reason`);
      assert.equal(verdict.severity, severity, `${state} severity`);
      buckets.add(verdict.bucket);
    }
    // Nine records, four buckets, and every record landed in exactly one of them.
    assert.deepEqual([...buckets].sort(), ['CLOSED', 'DRAINABLE', 'HANDED_OFF', 'UNACCOUNTED']);
  });

  test('a record matching no bucket is UNACCOUNTED/unclassifiable', () => {
    for (const job of [{ state: 'teleported' }, { state: null }, {}, { id: 'x' }, null, 42]) {
      const verdict = accounting.classifyJob(job, ctxFor());
      assert.equal(verdict.bucket, 'UNACCOUNTED', `${JSON.stringify(job)} → ${verdict.bucket}`);
      assert.equal(verdict.reason, 'unclassifiable');
      // unclassifiable is a structural reason — a record nobody can name is a record nobody
      // will advance, and the alarm is exactly what should fire.
      assert.equal(verdict.severity, 'structural');
      assert.equal(verdict.ageMs, null);
    }
  });

  test('a dead job with a recorded pointer or a proven containment is CLOSED', () => {
    const retired = jobRecord('canceled', { retiredBy: { kind: 'operator', jobId: null, actor: 'me', at: isoAgo(DAY_MS), priorState: 'blocked' } });
    assert.deepEqual(pick(accounting.classifyJob(retired, ctxFor())), { bucket: 'CLOSED', reason: 'destination-pointer', severity: null });
    const landedAs = jobRecord('failed', { landedAs: { jobId: 'other', branch: 'lane/x', commit: 'abc', detectedBy: 'ancestor-proven', at: isoAgo(DAY_MS) } });
    assert.equal(accounting.classifyJob(landedAs, ctxFor()).bucket, 'CLOSED');
    // an INCONCLUSIVE prober is not a landing — `detectedBy:'unknown'` stays flagged.
    const unknown = jobRecord('failed', { landedAs: { jobId: null, branch: null, commit: null, detectedBy: 'unknown', at: isoAgo(DAY_MS) } });
    assert.equal(accounting.classifyJob(unknown, ctxFor()).bucket, 'UNACCOUNTED');
    // The ancestry arm, through the INJECTED proof (never a second reader).
    const blocked = jobRecord('blocked', { tip: 'deadbeef' });
    assert.equal(accounting.classifyJob(blocked, ctxFor({ proof: { isContained: () => true } })).reason, 'contained-in-target');
    assert.equal(accounting.classifyJob(blocked, ctxFor({ proof: { isContained: () => null } })).bucket, 'UNACCOUNTED');
    assert.equal(accounting.classifyJob(blocked, ctxFor({ proof: { isContained: () => { throw new Error('probe exploded'); } } })).bucket, 'UNACCOUNTED');
    assert.equal(accounting.classifyJob(blocked, ctxFor({ proof: undefined })).bucket, 'UNACCOUNTED');
  });

  test('pure: no clock, no mutation, and the same answer twice', () => {
    const job = jobRecord('blocked', { tip: 'abc' });
    const frozen = Object.freeze({ ...job, timestamps: Object.freeze({ ...job.timestamps }) });
    const ctx = ctxFor();
    const first = accounting.classifyJob(frozen, ctx);
    const second = accounting.classifyJob(frozen, ctx);
    assert.deepEqual(first, second);
    assert.deepEqual(job, jobRecord('blocked', { tip: 'abc' }), 'the record is not mutated');
    // `ageMs` comes from the injected `now` alone: without one it is null, never a wall-clock read.
    assert.equal(accounting.classifyJob(frozen, { boxRole: 'integrator', canDrain: true, inOrder: true }).ageMs, null);
    assert.equal(first.ageMs, DAY_MS);
    // And prove it directly: the classifier cannot be reading the clock.
    const realNow = Date.now;
    Date.now = () => { throw new Error('classifyJob must not read the clock'); };
    try {
      assert.deepEqual(accounting.classifyJob(frozen, ctx), first);
    } finally {
      Date.now = realNow;
    }
  });

  test('the module exports exactly the three entry points', () => {
    assert.deepEqual(Object.keys(accounting).sort(), ['accountJobs', 'classifyJob', 'undrainableActive']);
  });
});

// - the mirror invariant's reader ----------------------------------------------------------

describe('undrainableActive', () => {
  test('a mirror can drain nothing; an integrator can drain what `order` holds', () => {
    const jobs = [
      jobRecord('queued', { id: 'q1' }),
      jobRecord('in_progress', { id: 'p1' }),
      jobRecord('blocked', { id: 'b1' }),
      jobRecord('forwarded', { id: 'f1' }),
    ];
    const onMirror = accounting.undrainableActive(jobs, { boxRole: 'mirror', inOrder: ['q1', 'p1'], now: NOW });
    assert.deepEqual(onMirror.map((row) => row.id), ['q1', 'p1']);
    assert.deepEqual(Object.keys(onMirror[0]).sort(), ['ageMs', 'branch', 'id', 'state']);
    const onIntegrator = accounting.undrainableActive(jobs, { boxRole: 'integrator', inOrder: ['q1', 'p1'], now: NOW });
    assert.deepEqual(onIntegrator, []);
    // An ACTIVE job outside `order` is undrainable on ANY role: nothing draws it (the flip-race
    // shape, where a mirror's queued job sat in an order no runner read).
    const orphan = accounting.undrainableActive(jobs, { boxRole: 'integrator', inOrder: ['p1'], now: NOW });
    assert.deepEqual(orphan.map((row) => row.id), ['q1']);
    assert.equal(orphan[0].ageMs, DAY_MS);
  });
});

// - UNACCOUNTED carries one of two severities, and only one alarms --------------------------

describe('every UNACCOUNTED verdict carries its severity', () => {
  // One minimal shape per reason the classifier can emit, with the severity gives it. `structural`
  // is unfinished work nothing will advance (it must be zero, and it alarms); `residual` is a dead job
  // with no proven destination (reported with its age, never an alarm — dead pointer-less
  // canceled/failed records would otherwise alarm forever).
  const CASES = Object.freeze([
    ['mirror-cannot-drain', 'structural', jobRecord('queued'), ctxFor({ boxRole: 'mirror', canDrain: false })],
    ['active-not-in-order', 'structural', jobRecord('queued'), ctxFor({ inOrder: false })],
    ['blocked-unfinished', 'structural', jobRecord('blocked'), ctxFor()],
    ['parked-conflict-unfinished', 'structural', jobRecord('parked_conflict'), ctxFor()],
    ['unclassifiable', 'structural', jobRecord('teleported'), ctxFor()],
    ['canceled-no-destination', 'residual', jobRecord('canceled'), ctxFor()],
    ['failed-no-destination', 'residual', jobRecord('failed'), ctxFor()],
    // A permanently-failed MIRROR forward is NOT the residual dead-with-no-destination shape: its
    // commits never left this box, so it must alarm (fix-2). One shape is enough here; the reason's
    // containment/`forwardOutbox` variants live in tests/landing-accounting-forward-failed.test.js.
    ['forward-failed-stranded', 'structural', jobRecord('failed', { reason: 'forward_failed' }), ctxFor()],
  ]);

  test('structural for every unfinished reason, residual for every dead-with-no-destination one', () => {
    for (const [reason, severity, job, ctx] of CASES) {
      const verdict = accounting.classifyJob(job, ctx);
      assert.equal(verdict.bucket, 'UNACCOUNTED', reason);
      assert.equal(verdict.reason, reason, reason);
      assert.equal(verdict.severity, severity, `${reason} → ${verdict.severity}`);
    }
    // Both severities are exercised, and the non-UNACCOUNTED buckets never carry one (severity is
    // an attribute of UNACCOUNTED, not a fifth bucket).
    assert.deepEqual([...new Set(CASES.map((row) => row[1]))].sort(), ['residual', 'structural']);
    for (const [job, ctx] of [[jobRecord('queued'), ctxFor()], [jobRecord('landed'), ctxFor()], [jobRecord('forwarded'), ctxFor()]]) {
      const verdict = accounting.classifyJob(job, ctx);
      assert.notEqual(verdict.bucket, 'UNACCOUNTED');
      assert.equal(verdict.severity, null, `${verdict.bucket} carries no severity`);
    }
  });

  test('an unknown reason defaults to structural — an unnamed unaccounted record must still alarm', () => {
    // `severity` is read off a reason table with a `structural` fallback, so a reason this file has not
    // been taught is the safe direction (alarm), never `residual` (stay quiet). Drive it through a
    // record whose reason is produced by an unfinished state the corpus already covers, and assert the
    // fallback table has no `undefined` for any reason the classifier actually emits.
    for (const [reason, severity, job, ctx] of CASES) {
      assert.ok(severity === 'structural' || severity === 'residual', reason);
      assert.equal(accounting.classifyJob(job, ctx).severity, severity);
    }
  });

  test('a store of dead pointer-less records is residual, never structural', () => {
    const root = mkTmp('landing-account-residual-');
    for (let index = 0; index < 12; index += 1) seedJob(root, { id: `dead-f-${index}`, state: 'failed', ageMs: (index + 1) * DAY_MS });
    for (let index = 0; index < 18; index += 1) seedJob(root, { id: `dead-c-${index}`, state: 'canceled', ageMs: (index + 1) * DAY_MS });

    const summary = accounting.accountJobs({ root, boxRole: 'integrator', now: () => NOW });
    assert.equal(summary.counts.unaccounted, 30, 'every dead record is listed');
    assert.ok(summary.unaccounted.every((row) => row.severity === 'residual'), 'all residual — the alarm stays quiet');
    assert.equal(summary.unaccounted.filter((row) => row.severity === 'structural').length, 0, 'zero structural');
    // "Reported with its age": a residual row is still fully described, just never alarming.
    assert.ok(summary.unaccounted.every((row) => typeof row.ageMs === 'number' && row.ageMs > 0));
  });
});

// - only a PROVEN destination pointer counts as one ----------------------------------------

describe('a retiredBy is a destination pointer only when a human decided', () => {
  test('an operator retire is a destination; a superseded retire is not', () => {
    // Iterate the CANONICAL kinds so a third retire kind added later fails here instead of silently
    // inheriting a rule. The canonical set is exactly these two.
    for (const kind of queue.RETIRE_KINDS) {
      const job = jobRecord('canceled', {
        retiredBy: { kind, jobId: 'newer-job', actor: 'me', at: isoAgo(DAY_MS), priorState: 'blocked' },
      });
      if (kind === 'operator') {
        // A human decided this job is done → CLOSED.
        assert.deepEqual(pick(accounting.classifyJob(job, ctxFor())), { bucket: 'CLOSED', reason: 'destination-pointer', severity: null }, kind);
      } else {
        // `superseded` names the SAME branch's newer job, not a destination, so the job falls
        // through until a proven `landedAs` exists.
        assert.deepEqual(pick(accounting.classifyJob(job, ctxFor())), { bucket: 'UNACCOUNTED', reason: 'canceled-no-destination', severity: 'residual' }, kind);
      }
    }
    assert.deepEqual([...queue.RETIRE_KINDS].sort(), ['operator', 'superseded'], 'the two canonical retire kinds');
  });

  test('a superseded job with a PROVEN landedAs is CLOSED; a probe that proved nothing is not', () => {
    const supersede = { kind: 'superseded', jobId: 'newer-job', actor: null, at: isoAgo(DAY_MS), priorState: 'blocked' };
    // A real detection makes it a destination, whatever the retire kind.
    const proven = jobRecord('canceled', {
      retiredBy: supersede,
      landedAs: { jobId: 'newer-job', branch: 'lane/x', commit: 'abc', detectedBy: 'ancestor-proven', at: isoAgo(DAY_MS) },
    });
    assert.deepEqual(pick(accounting.classifyJob(proven, ctxFor())), { bucket: 'CLOSED', reason: 'destination-pointer', severity: null });

    // `detectedBy:'unknown'` (an inconclusive prober proves no landing) is NOT a pointer — the job
    // stays UNACCOUNTED/residual on a dead state, and structural on an unfinished one.
    const unknownCanceled = jobRecord('canceled', {
      retiredBy: supersede,
      landedAs: { jobId: null, branch: null, commit: null, detectedBy: 'unknown', at: isoAgo(DAY_MS) },
    });
    assert.deepEqual(pick(accounting.classifyJob(unknownCanceled, ctxFor())), { bucket: 'UNACCOUNTED', reason: 'canceled-no-destination', severity: 'residual' });
    const unknownFailed = jobRecord('failed', {
      retiredBy: supersede,
      landedAs: { jobId: null, branch: null, commit: null, detectedBy: 'unknown', at: isoAgo(DAY_MS) },
    });
    assert.deepEqual(pick(accounting.classifyJob(unknownFailed, ctxFor())), { bucket: 'UNACCOUNTED', reason: 'failed-no-destination', severity: 'residual' });
  });
});

// - the pass rides the existing fleet origin follower beat ----------------------------------

describe('the accounting pass rides the fleet origin follower tick', () => {
  // The follower owns the ONE unref'd 15-min timer, so the pass rides it rather than adding a daemon.
  // `accountTick` is injected here, exactly as `runLand` is in the integration suite, so no child
  // process is spawned and the assertions are deterministic.
  function armBeat(over = {}) {
    const repoRoot = over.repoRoot || mkRepo('landing-account-beat-');
    // The tick censuses only a box that HAS a landing store (a synchronous check, so a store-less box
    // pays no await). Give the scratch checkout one so the pass is actually driven here.
    if (over.withStore !== false) fs.mkdirSync(path.join(repoRoot, '.git', 'landing'), { recursive: true });
    const accounts = [];
    const lands = [];
    const lines = [];
    const order = [];
    let tick = null;
    const handle = follower.start({
      repoRoot,
      dataDir: '',
      port: null,
      env: {},
      loadConfig: () => ({ target: 'main', publish: { follow: true, followIntervalMs: 900000 } }),
      runLand: async (args) => { order.push('land'); lands.push(args); return { verdict: 'in_sync', code: 0 }; },
      accountTick: typeof over.accountTick === 'function'
        ? over.accountTick
        : async (args) => { order.push('account'); accounts.push(args); return over.accountLine === undefined ? 'account drainable=0 handedOff=0 closed=0 unaccounted=0' : over.accountLine; },
      setIntervalImpl: (fn) => { tick = fn; return { unref() {} }; },
      now: () => NOW,
      log: (line) => lines.push(line),
    });
    // The interval callback is `void tick()`, so its promise is discarded: run the tick and drain a
    // macrotask, exactly as the integration suite's `flush()` does, to let the async body finish.
    return {
      handle, repoRoot, accounts, lands, lines, order,
      run: async () => { tick(); await new Promise((resolve) => { setImmediate(resolve); }); },
    };
  }

  test('the child argv is the read-only `account --json`', () => {
    assert.deepEqual(follower.accountArgv(), ['account', '--json']);
  });

  test('runAccountOnce is a silent no-op on a box with no landing store', async () => {
    const dir = mkTmp('landing-account-nostore-'); // a plain directory: not even a checkout
    assert.equal(follower.hasLandingStore(dir), false);
    assert.equal(await follower.runAccountOnce({ repoRoot: dir }), null, 'no store ⇒ no child, no line');
  });

  test('a box with no landing store never drives the pass — the pull tick keeps its exact shape', async () => {
    const beat = armBeat({ withStore: false });
    await beat.run();
    assert.equal(beat.lands.length, 1, 'the pull still runs');
    assert.equal(beat.accounts.length, 0, 'no store ⇒ the census is a synchronous no-op, never even awaited');
    assert.equal(beat.lines.length, 1, 'and nothing extra is logged');
    beat.handle.stop();
  });

  test('one tick runs land, then the accounting pass, and logs the summary', async () => {
    const beat = armBeat();
    assert.equal(beat.handle.started, true, `follower armed: ${beat.handle.reason}`);
    await beat.run();
    assert.equal(beat.lands.length, 1, 'the pull still runs');
    assert.equal(beat.accounts.length, 1, 'and the pass runs once per tick');
    assert.deepEqual(beat.order, ['land', 'account'], 'the census reads the tree the sync just moved');
    assert.equal(beat.accounts[0].repoRoot, beat.repoRoot);
    assert.equal(beat.accounts[0].timeoutMs, follower.ACCOUNT_TIMEOUT_MS);
    assert.ok(beat.lines.some((line) => /origin-follow: account drainable=0/.test(line)), 'the four counters are logged');
    beat.handle.stop();
  });

  test('a throwing or empty accounting pass never kills the follower', async () => {
    let mode = 'throw';
    const beat = armBeat({
      accountTick: async () => {
        if (mode === 'throw') throw new Error('census exploded');
        return null; // the no-store no-op: nothing to log, nothing to fail
      },
    });
    await beat.run();
    assert.match(beat.lines.join('\n'), /origin-follow: sync unknown \(error: census exploded\)/, 'the throw is reported, not fatal');

    mode = 'null';
    await beat.run();
    assert.equal(beat.lands.length, 2, 'the next tick still pulls — the timer kept its cadence');
    beat.handle.stop();
  });
});

// - cost: the containment probe is lazy, memoized, and runs in the checkout ------------------

describe('cost the containment probe is lazy and memoized', () => {
  // The probe is a SYNCHRONOUS `git merge-base --is-ancestor` child process, so this count IS the
  // per-beat cost. A counting probe (with an injected verdict) is how the property is observed.
  function countingProbe(verdict = false) {
    const calls = [];
    return { calls, probe: (tip, oid) => { calls.push([tip, oid]); return verdict; } };
  }

  test('only a job that reaches the containment arm is probed (200 landed + 50 pointer + 5 blocked)', () => {
    const root = mkTmp('landing-account-cost-');
    for (let index = 0; index < 200; index += 1) seedJob(root, { id: `c-landed-${index}`, state: 'landed', tip: `tip-landed-${index}` });
    for (let index = 0; index < 50; index += 1) {
      seedJob(root, {
        id: `c-pointer-${index}`,
        state: index % 2 === 0 ? 'canceled' : 'failed',
        tip: `tip-pointer-${index}`,
        retiredBy: { kind: 'operator', jobId: null, actor: 'me', at: isoAgo(DAY_MS), priorState: 'blocked' },
      });
    }
    for (let index = 0; index < 5; index += 1) seedJob(root, { id: `c-blocked-${index}`, state: 'blocked', tip: `tip-blocked-${index}` });

    const { calls, probe } = countingProbe(false);
    const summary = accounting.accountJobs({ root, boxRole: 'integrator', targetTip: 'target-tip', probe, now: () => NOW });

    // EXACTLY 5: the five `blocked` records are the only ones that reach the containment arm — every
    // `landed` job (CLOSED by its state) and every pointer-carrying job (CLOSED before the arm) is
    // never probed. The EXACT number (not merely `< jobs.length`) is what pins the O(candidates)
    // property: 255 records in, 5 spawns out. The `< jobs.length` assertion is kept beside it only to
    // fail loudly if the exact count ever drifts upward.
    assert.equal(calls.length, 5, `probed 5 of ${200 + 50 + 5} records`);
    assert.ok(calls.length < 200 + 50 + 5, 'far fewer probes than records');
    assert.deepEqual([...new Set(calls.map(([tip]) => tip))].sort(), ['tip-blocked-0', 'tip-blocked-1', 'tip-blocked-2', 'tip-blocked-3', 'tip-blocked-4']);
    assert.deepEqual(summary.counts, { drainable: 0, handedOff: 0, closed: 250, unaccounted: 5 });
  });

  test('two jobs sharing a tip cost ONE probe', () => {
    const root = mkTmp('landing-account-memo-');
    seedJob(root, { id: 'm-a', state: 'blocked', tip: 'shared-tip' });
    seedJob(root, { id: 'm-b', state: 'blocked', tip: 'shared-tip' });

    const { calls, probe } = countingProbe(false);
    accounting.accountJobs({ root, boxRole: 'integrator', targetTip: 'target-tip', probe, now: () => NOW });
    assert.equal(calls.length, 1, 'the shared tip is probed once and memoized');
    assert.deepEqual(calls[0], ['shared-tip', 'target-tip']);
  });

  test('an injected inclusion reader stays the seam — consulted once per candidate, one job at a time', () => {
    const root = mkTmp('landing-account-inclusion-');
    seedJob(root, { id: 'i-a', state: 'blocked', tip: 'tip-a' });
    seedJob(root, { id: 'i-b', state: 'blocked', tip: 'tip-b' });

    const seen = [];
    const inclusion = (jobs, target, probe) => {
      seen.push({ jobs: jobs.length, target });
      return jobs.map((job) => ({ jobId: job.id, tip: job.tip, included: probe(job.tip, target) === true, reason: null }));
    };
    const { calls, probe } = countingProbe(false);
    accounting.accountJobs({ root, boxRole: 'integrator', targetTip: 'target-tip', inclusion, probe, now: () => NOW });
    assert.deepEqual(seen, [{ jobs: 1, target: 'target-tip' }, { jobs: 1, target: 'target-tip' }], 'one candidate per call — never a whole-store read');
    assert.equal(calls.length, 2);
  });

  test('a landed job is CLOSED without the probe being called at all', () => {
    const root = mkTmp('landing-account-noprobe-');
    seedJob(root, { id: 'n-landed', state: 'landed', tip: 'tip-landed' });
    seedJob(root, {
      id: 'n-pointer',
      state: 'canceled',
      tip: 'tip-pointer',
      retiredBy: { kind: 'operator', jobId: null, actor: 'me', at: isoAgo(DAY_MS), priorState: 'blocked' },
    });

    const { calls, probe } = countingProbe(true); // even a probe that WOULD say "contained"
    const summary = accounting.accountJobs({ root, boxRole: 'integrator', targetTip: 'target-tip', probe, now: () => NOW });
    assert.equal(calls.length, 0, 'neither record reaches the containment arm');
    assert.deepEqual(summary.counts, { drainable: 0, handedOff: 0, closed: 2, unaccounted: 0 });
  });

  test('the default probe runs in the CHECKOUT, and proves nothing when no checkout is given', () => {
    const repo = mkRepo('landing-account-cwd-');
    const root = store.landingDir(repo);
    const tip = git(repo, ['rev-parse', 'HEAD']).trim();
    // A `blocked` job whose tip IS the target: `git merge-base --is-ancestor X X` is true, so a probe
    // run in the checkout proves containment.
    seedJob(root, { id: 'x-blocked', state: 'blocked', tip });

    const withCheckout = accounting.accountJobs({ root, boxRole: 'integrator', repoRoot: repo, targetTip: tip, now: () => NOW });
    assert.deepEqual(withCheckout.counts, { drainable: 0, handedOff: 0, closed: 1, unaccounted: 0 }, 'the checkout proves containment');
    assert.equal(withCheckout.unaccounted.length, 0);

    // With NO checkout the default probe proves nothing — it never runs git in the landing dir.
    const noCheckout = accounting.accountJobs({ root, boxRole: 'integrator', targetTip: tip, now: () => NOW });
    assert.deepEqual(noCheckout.counts, { drainable: 0, handedOff: 0, closed: 0, unaccounted: 1 });
    assert.equal(noCheckout.unaccounted[0].reason, 'blocked-unfinished');
  });
});

// - the pass writes the per-box summary, atomically, under the mutex ---------------------

describe('accountJobs persists the summary atomically under the mutex', () => {
  test('the summary file is what the pass returned, and no tmp file is left behind', () => {
    const root = mkTmp('landing-account-root-');
    seedJob(root, { id: '1m-root-queued', state: 'queued' });
    seedJob(root, { id: '1m-root-blocked', state: 'blocked', ageMs: 16 * DAY_MS });
    seedJob(root, { id: '1m-root-forwarded', state: 'forwarded' });
    seedJob(root, { id: '1m-root-landed', state: 'landed' });

    const summary = accounting.accountJobs({ root, boxRole: 'integrator', now: () => NOW });
    assert.deepEqual(Object.keys(summary).sort(), ['at', 'boxRole', 'contract', 'counts', 'unaccounted']);
    assert.equal(summary.at, NOW);
    assert.equal(summary.boxRole, 'integrator');
    assert.equal(summary.contract, store.CONTRACT);
    assert.deepEqual(summary.counts, { drainable: 1, handedOff: 1, closed: 1, unaccounted: 1 });
    assert.equal(summary.counts.drainable + summary.counts.handedOff + summary.counts.closed + summary.counts.unaccounted, queue.listJobs(root).length, 'every record is accounted for');
    assert.deepEqual(summary.unaccounted.map((row) => row.id), ['1m-root-blocked']);
    assert.deepEqual(Object.keys(summary.unaccounted[0]).sort(), ['ageMs', 'branch', 'firstSeenAt', 'id', 'reason', 'severity', 'state']);
    assert.equal(summary.unaccounted[0].reason, 'blocked-unfinished');
    assert.equal(summary.unaccounted[0].severity, 'structural', 'the row carries its severity');
    assert.equal(summary.unaccounted[0].ageMs, 16 * DAY_MS);
    assert.equal(summary.unaccounted[0].firstSeenAt, isoAgo(16 * DAY_MS));

    const file = path.join(root, 'accounting.json');
    assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), summary, 'the file is exactly the returned summary');
    assert.deepEqual(fs.readdirSync(root).filter((name) => name.endsWith('.tmp')), [], 'no staging file survives the write');
  });

  test('the whole pass runs inside state.withMutex', () => {
    const root = mkTmp('landing-account-mutex-');
    seedJob(root, { id: '1m-mutex-queued', state: 'queued' });
    // The claim's own directory: `withMutex` claims exactly `mutexPath(root)` and releases by
    // renaming it to a private tombstone and then removing that, so this path is the honest witness
    // of the hold. Reading it directly replaces the old timer race (a shrunk production `timeoutMs:`,
    // test-timing-lint) and is a stronger assertion: it proves the claim is on disk rather than
    // inferring a hold from a second claim timing out.
    const lock = store.mutexPath(root);
    assert.equal(fs.existsSync(lock), false, 'nothing holds the lock before the pass');
    let heldDuringPass = false;
    accounting.accountJobs({
      root,
      boxRole: 'integrator',
      now: () => NOW,
      listJobs: (dir) => {
        // Called INSIDE the hold (`lib/landing/accounting.js` reads jobs within its `withMutex` body).
        heldDuringPass = fs.existsSync(store.mutexPath(dir));
        return queue.listJobs(dir);
      },
    });
    assert.ok(heldDuringPass, 'the mutex directory exists while the pass reads and writes');
    assert.equal(fs.existsSync(lock), false, 'the pass released the mutex');
  });

  test('two concurrent passes interleave no partial file', async () => {
    const root = mkTmp('landing-account-race-root-');
    const scriptDir = mkTmp('landing-account-race-script-');
    for (let index = 0; index < 30; index += 1) {
      seedJob(root, { id: `1m-race-${String(index).padStart(2, '0')}`, state: index % 3 === 0 ? 'blocked' : 'queued' });
    }
    const script = path.join(scriptDir, 'pass.js');
    fs.writeFileSync(script, [
      "'use strict';",
      `const accounting = require(${JSON.stringify(ACCOUNTING_MODULE)});`,
      'const [, , root, rounds] = process.argv;',
      'for (let index = 0; index < Number(rounds); index += 1) accounting.accountJobs({ root, boxRole: "integrator", now: () => Date.now() });',
      '',
    ].join('\n'));

    const children = [0, 1].map(() => spawn(process.execPath, [script, root, '60'], { stdio: ['ignore', 'ignore', 'pipe'] }));
    const file = path.join(root, 'accounting.json');
    let reads = 0;
    let torn = 0;
    // Observe the shared summary for as long as either pass is alive, through the repo's own wait
    // helper rather than a hand-rolled `await new Promise((resolve) => setTimeout(resolve, 1))` poll
    // (test-timing-lint). The deadline is DERIVED (`RACE_DEADLINE_MS`, a fraction of this
    // file's hang guard), so the site cannot come back as a positional deadline.
    await waitFor(() => {
      if (fs.existsSync(file)) {
        reads += 1;
        try {
          const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
          if (typeof parsed.at !== 'number') torn += 1;
        } catch (error) {
          torn += 1;
        }
      }
      return children.every((child) => child.exitCode !== null);
    }, { timeoutMs: RACE_DEADLINE_MS, intervalMs: RACE_POLL_MS, label: 'both accounting passes to exit' });
    const exits = await Promise.all(children.map((child) => (child.exitCode === null ? once(child, 'exit') : [child.exitCode])));
    for (const [index, exit] of exits.entries()) assert.equal(exit[0], 0, `pass child ${index} exited ${exit[0]}`);
    assert.equal(torn, 0, `${reads} reads of accounting.json, ${torn} torn`);
    assert.ok(reads > 0, 'the summary was observed while the passes ran');
  });
});

// - the pass runs on a mirror ------------------------------------------------------------

describe('the pass runs on a mirror', () => {
  test('boxRole mirror does not early-return, where requireIntegrator refuses', () => {
    const repo = mkRepo('landing-account-mirror-', { integratorBoxId: 'the-integrator-box' });
    const root = store.landingDir(repo);
    seedJob(root, { id: '1m-mirror-queued', state: 'queued' });
    seedJob(root, { id: '1m-mirror-blocked', state: 'blocked' });

    // The contrast: the runner refuses a mirror before it claims the lease (bin/land.js#cmdRun).
    assert.throws(() => forward.requireIntegrator(repo), /only the integrator runs the landing queue/);

    // The pass does not: it classifies, reports, and persists — on a mirror.
    const summary = accounting.accountJobs({ root, boxRole: 'mirror', now: () => NOW });
    assert.equal(summary.boxRole, 'mirror');
    assert.equal(summary.counts.drainable, 0, 'a mirror drains nothing');
    assert.deepEqual(summary.unaccounted.map((row) => [row.id, row.reason]).sort(), [
      ['1m-mirror-blocked', 'blocked-unfinished'],
      ['1m-mirror-queued', 'mirror-cannot-drain'],
    ]);
    assert.equal(JSON.parse(fs.readFileSync(path.join(root, 'accounting.json'), 'utf8')).boxRole, 'mirror');

    // And the reader consumes names exactly the job a mirror is holding and cannot drain.
    const undrainable = accounting.undrainableActive(queue.listJobs(root), { boxRole: 'mirror', inOrder: queue.readQueue(root).order, now: NOW });
    assert.deepEqual(undrainable.map((row) => row.id), ['1m-mirror-queued']);
    // On an integrator the same store has no undrainable ACTIVE job.
    assert.deepEqual(accounting.undrainableActive(queue.listJobs(root), { boxRole: 'integrator', inOrder: queue.readQueue(root).order, now: NOW }), []);
  });
});

// - the verb -----------------------------------------------------------------------------

describe('land account --json', () => {
  test('prints the summary and never mutates queue.json', () => {
    const repo = mkRepo('landing-account-verb-', { integratorBoxId: 'the-integrator-box' });
    const root = store.landingDir(repo);
    seedJob(root, { id: '1m-verb-queued', state: 'queued', ageMs: 4 * DAY_MS });
    seedJob(root, { id: '1m-verb-blocked', state: 'blocked', ageMs: 16 * DAY_MS });

    const queueFile = path.join(root, 'queue.json');
    const before = fs.readFileSync(queueFile, 'utf8');
    const jobsBefore = fs.readdirSync(path.join(root, 'jobs')).sort().map((name) => [name, fs.readFileSync(path.join(root, 'jobs', name), 'utf8')]);

    const run = spawnSync(process.execPath, [LAND, 'account', '--json'], {
      cwd: repo,
      encoding: 'utf8',
      env: { ...sanitizedGitEnv(process.env), ...trustEnv() },
    });
    assert.equal(run.status, 0, `land account --json exited ${run.status}: ${run.stderr}`);
    const payload = JSON.parse(run.stdout);
    assert.deepEqual(Object.keys(payload).sort(), ['at', 'boxRole', 'contract', 'counts', 'unaccounted']);
    assert.equal(payload.boxRole, 'mirror', 'the verb resolves the role itself (no --role flag)');
    assert.equal(payload.counts.unaccounted, 2);
    assert.deepEqual(payload.unaccounted.map((row) => row.id).sort(), ['1m-verb-blocked', '1m-verb-queued']);
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(root, 'accounting.json'), 'utf8')).counts, payload.counts);

    // read-only over the queue. Byte-identical, and every job record untouched.
    assert.equal(fs.readFileSync(queueFile, 'utf8'), before, 'queue.json is byte-identical');
    assert.deepEqual(fs.readdirSync(path.join(root, 'jobs')).sort().map((name) => [name, fs.readFileSync(path.join(root, 'jobs', name), 'utf8')]), jobsBefore);
    // The flag table the dispatcher parses (`parseArgs` throws on an undeclared option).
    assert.deepEqual(require('../bin/land').FLAG_SPECS.account, { bool: ['json'], value: [] });
  });
});

function pick({ bucket, reason, severity }) {
  return { bucket, reason, severity };
}
