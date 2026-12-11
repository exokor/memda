'use strict';
//
// THE CONTRACT. A landing job held on a conflict is not a dead end and not a human's problem-by-default:
// the queue ATTEMPTS the resolution itself, in the doc's own order, and ONLY what it cannot decide
// becomes a request or an escalation (`attemptConflictResolve`):
//
//   It merges cleanly against the imported tip → the resolve lands through the EXISTING validator as
//         a `kind:"resolve"` job ("resolve-cli"), no session involved;
//   Every conflicting path is owned by a `landing.regenerate[]`/`refresh[]` entry → the EXISTING
//         regenerate path, reached through the SAME coverage rule the submit precheck uses — this module
//         must not grow a second, drifting notion of "owned";
//   Otherwise EXACTLY ONE `conflict` fix request, which the existing planner already picks up;
//   And only after `LAND_CONFLICT_FIX_ATTEMPTS` failed attempts does the job escalate instead of
//         re-attempting silently;
//   And nothing here ever throws out of the pass — a failure is a verdict, so one job cannot block
//         the queue.
//
// WHAT THIS FILE OWNS. The resolver's own decision table, with its git/submit/regenerate collaborators
// INJECTED (`deps`): no repository, no child process, no session, no runner, no port. The one real
// collaborator used is the fix-request channel itself (`lib/landing/fix-request.js`) on a scratch root,
// because the claim is about the FILE that exists afterwards, not about a stub's return value.
//
// Tier: unit.

const { test, describe, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  attemptConflictResolve, conflictPathsOf, conflictEscalateMs, conflictFixAttempts,
  // The outcome record and its metric row.
  recordConflictOutcome, conflictOutcomeForVerdict, conflictAttemptOf,
  CONFLICT_OUTCOMES, CONFLICT_METRIC_CONTRACT, CONFLICT_METRIC_EVENT,
  DEFAULT_ESCALATE_MS, DEFAULT_FIX_ATTEMPTS,
} = require('../lib/landing/conflict-resolve');
const { heldConflictOf } = require('../lib/landing/queue-holds');
// The two writers the record rides — the queue's own job/metric store, and the admission cancel
// site that owns the cancel path (`stopRequest.kind === 'cancel'` on an in-progress member).
const queue = require('../lib/landing/queue');
const admissionStop = require('../lib/landing/admission-stop');
// The state contract a job file on disk must carry (`readJob` refuses anything else).
const state = require('../lib/landing/state');
const fixRequest = require('../lib/landing/fix-request');
const train = require('../lib/landing/train');
const resolveCli = require('../lib/landing/resolve-cli');
const { planFixer } = require('../lib/landing-fix-sessions');
// The real repository, through the shared fixture (the spawn lives there, so this file stays unit-tier).
const { makeRepoTracker } = require('./helpers/git-repo-fixture');

// --- the scratch store --------------------------------------------------------------------------

const ROOTS = [];
after(() => {
  for (const root of ROOTS) fs.rmSync(root, { recursive: true, force: true });
});

function store(prefix = 'resolve-') {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  ROOTS.push(root);
  return root;
}

/** The resolver's ctx — `common` is given so no test reaches git for a repository it does not have. */
function ctxFor(root) {
  return { root, cwd: '/tmp/repo', common: '/tmp/repo/.git', top: '/tmp/repo' };
}

const TIP = 'a'.repeat(40);
const BASE = 'c'.repeat(40);
const TREE = 'd'.repeat(40);
const COMMIT = 'e'.repeat(40);

/** A held job exactly as it is written: `hold.paths` is what collided, `firstSince` the age. */
function heldJob({ id = 'j-4', paths = ['src/a.js'], holdOverrides = {}, jobOverrides = {} } = {}) {
  return {
    contract: 'landing-job/1',
    id,
    repo: '/tmp/repo',
    branch: 'feat/conflict',
    target: 'main',
    tip: TIP,
    base: BASE,
    state: 'queued',
    hold: {
      reason: 'conflict',
      attention_id: null,
      since: '2026-11-19T00:00:00.000Z',
      firstSince: '2026-11-19T00:00:00.000Z',
      by: 'preview',
      paths,
      base: BASE,
      escalate: null,
      escalated: false,
      ...holdOverrides,
    },
    ...jobOverrides,
  };
}

/** The empty policy: nothing is decidable, so the merge is the only automatic answer. */
const NO_POLICY = { regenerate: [], refresh: [] };

// --- A clean merge resolves and lands as `kind:"resolve"`, with no session ------------------

describe('a cleanly mergeable conflict is resolved by the queue itself', () => {
  test('the DEFAULT submit path IS the existing validator (resolve-cli.submitResolve), and the record it builds is kind:"resolve"', async () => {
    const root = store();
    const job = heldJob();
    const calls = [];
    // The default path is what production uses, so it is the one worth proving: `attemptConflictResolve`
    // requires `./resolve-cli` lazily and calls `submitResolve` — the SAME function a hand-made
    // `land resolve` uses. Stub it for the call, restore it in `finally`, and assert the record
    // shape through the validator's own record builder.
    const original = resolveCli.submitResolve;
    resolveCli.submitResolve = (ctx, heldJobArg, options) => {
      const record = resolveCli.resolveJobRecord(ctx, heldJobArg, options);
      if (options.gateLane) record.gateLane = options.gateLane;
      calls.push({ ctx, job: heldJobArg, options, record });
      return { record };
    };
    let result;
    try {
      result = await attemptConflictResolve(ctxFor(root), job, {
        target: 'main',
        deps: {
          config: NO_POLICY,
          // The oracle: the runner's own `mergeTree`, injected here so the test needs no repository.
          tryMerge: ({ tip, target }) => {
            assert.equal(tip, TIP, 'the merge is against the job\'s OWN imported tip');
            assert.equal(target, 'main');
            return { ok: true, commit: COMMIT };
          },
        },
      });
    } finally {
      resolveCli.submitResolve = original;
    }

    assert.deepEqual(result, { ok: true, kind: 'merge', commit: COMMIT });
    assert.equal(calls.length, 1, 'exactly one submission — the resolve is not re-submitted');
    const { options, record } = calls[0];
    assert.equal(options.tip, COMMIT, 'the submitted tip IS the merge commit');
    assert.equal(options.branch, 'feat/conflict');
    assert.equal(options.gateLane, 'fast', 'a resolved conflict is re-gated by the FAST lane');
    assert.equal(record.kind, 'resolve', 'it lands as the existing validator\'s resolve');
    assert.equal(record.resolves, job.id, 'and it names the job it resolves');
    assert.equal(record.state, 'queued');
    assert.equal(record.tip, COMMIT);
    // "no session involved": nothing was spawned and no fix request was written — the queue answered.
    assert.equal(fs.existsSync(path.join(root, 'fix-requests')), false);
  });

  test('a merge that does NOT come back clean is never submitted (nothing is resolved on a conflict)', async () => {
    const root = store();
    let submitted = 0;
    const result = await attemptConflictResolve(ctxFor(root), heldJob(), {
      deps: {
        config: NO_POLICY,
        tryMerge: () => ({ ok: false, conflicts: ['src/a.js'] }),
        submit: () => { submitted += 1; return { record: {} }; },
      },
    });
    assert.equal(result.ok, false);
    assert.equal(result.kind, 'fixer', 'an undecidable conflict falls through to a fix request');
    assert.equal(submitted, 0, 'a dirty merge never produces a resolve commit');
  });
});

// --- The decidable class takes the EXISTING regenerate path ---------------------------------

describe('a fully-owned conflict takes the existing regenerate path', () => {
  test('every path owned by a regenerate[] entry → `regenerateTrain` is built with the SHARED matcher\'s entries', async () => {
    const root = store();
    const config = {
      regenerate: [{ id: 'regen-src', paths: ['src/**'], cmd: 'make regen' }],
      refresh: [],
    };
    const job = heldJob({ paths: ['src/a.js'] });
    let seenEntries = null;
    const result = await attemptConflictResolve(ctxFor(root), job, {
      deps: {
        config,
        tryMerge: () => ({ ok: false, conflicts: ['src/a.js'] }),
        regenerate: ({ entries, conflicts, base }) => {
          seenEntries = entries;
          assert.deepEqual(conflicts, ['src/a.js']);
          assert.equal(base, BASE, 'the regeneration is built on the job\'s own base');
          return { commit: COMMIT, tree: TREE };
        },
        submit: (ctx, heldJobArg, options) => ({ record: resolveCli.resolveJobRecord(ctx, heldJobArg, options) }),
      },
    });

    assert.equal(result.ok, true);
    assert.equal(result.kind, 'regenerate');
    assert.deepEqual(result.entries, seenEntries);
    // THE point of the criterion: the entries are the shared rule's own output, so the resolver cannot have grown a
    // second coverage notion that drifts from the runner's.
    assert.deepEqual(seenEntries, train.matchingRegenerateEntries(config, ['src/a.js']));
    assert.equal(seenEntries.length, 1);
    assert.equal(seenEntries[0].id, 'regen-src');
    assert.equal(result.entries[0].id, 'regen-src');
  });

  test('a refresh[]-only policy is decidable too (the same coverage rule the submit precheck uses)', async () => {
    const root = store();
    const config = { regenerate: [], refresh: [{ id: 'refresh-all', paths: ['**'], cmd: 'make refresh' }] };
    const result = await attemptConflictResolve(ctxFor(root), heldJob({ paths: ['docs/readme.md'] }), {
      deps: {
        config,
        tryMerge: () => ({ ok: false, conflicts: ['docs/readme.md'] }),
        regenerate: () => ({ commit: COMMIT, tree: TREE }),
        submit: () => ({ record: {} }),
      },
    });
    assert.equal(result.kind, 'regenerate');
    assert.equal(result.entries[0].id, 'refresh-all');
  });

  test('one UNOWNED path is not decidable — the coverage rule is what decides, and it says no', async () => {
    const root = store();
    const config = { regenerate: [{ id: 'regen-src', paths: ['src/**'], cmd: 'make regen' }], refresh: [] };
    const result = await attemptConflictResolve(ctxFor(root), heldJob({ paths: ['README.md'] }), {
      deps: {
        config,
        tryMerge: () => ({ ok: false, conflicts: ['README.md'] }),
        regenerate: () => { throw new Error('must not regenerate an unowned path'); },
      },
    });
    assert.equal(result.ok, false);
    assert.equal(result.kind, 'fixer');
  });
});

// --- Exactly one `conflict` fix request, and the existing planner picks it up ---------------

describe('an undecidable conflict writes exactly ONE `conflict` fix request', () => {
  test('two attempts write ONE request (idempotent by (kind, units)), and planFixer already schedules it', async () => {
    const root = store();
    const job = heldJob({ paths: ['README.md', 'docs/x.md'] });
    const deps = { config: NO_POLICY, tryMerge: () => ({ ok: false, conflicts: ['README.md', 'docs/x.md'] }) };

    const first = await attemptConflictResolve(ctxFor(root), job, { deps });
    const second = await attemptConflictResolve(ctxFor(root), job, { deps });

    assert.equal(first.ok, false);
    assert.equal(first.kind, 'fixer');
    assert.equal(second.kind, 'fixer');
    assert.equal(second.request.id, first.request.id, 'the second attempt finds the SAME request, not a second one');

    const requests = await fixRequest.readFixRequests(root);
    assert.equal(requests.length, 1, 'exactly one request exists on disk');
    assert.equal(requests[0].kind, 'conflict');
    assert.deepEqual(requests[0].units, ['README.md', 'docs/x.md']);
    assert.equal(requests[0].culpritJobId, job.id);
    assert.equal(requests[0].reason, 'landing:conflict');
    assert.equal(fixRequest.REQUEST_KINDS.includes('conflict'), true, 'the enum value the resolver added');

    // The second half: the EXISTING fixer picks it up with no change — the planner was never taught
    // about `conflict` and does not need to be.
    const plan = planFixer(requests, { liveFixer: null, spawnsToday: 0 });
    assert.deepEqual(plan.spawn, { cluster: [first.request.id] });
  });

  test('CTM_LANDING_CONFLICT_FIX=0 writes nothing and escalates instead (the switch is the write half)', async () => {
    const root = store();
    const previous = process.env.CTM_LANDING_CONFLICT_FIX;
    process.env.CTM_LANDING_CONFLICT_FIX = '0';
    try {
      const result = await attemptConflictResolve(ctxFor(root), heldJob({ paths: ['README.md'] }), {
        deps: { config: NO_POLICY, tryMerge: () => ({ ok: false, conflicts: ['README.md'] }) },
      });
      assert.deepEqual(result, { ok: false, kind: 'escalate', why: 'fix_disabled' });
      assert.equal(fs.existsSync(path.join(root, 'fix-requests')), false);
    } finally {
      if (previous === undefined) delete process.env.CTM_LANDING_CONFLICT_FIX;
      else process.env.CTM_LANDING_CONFLICT_FIX = previous;
    }
  });
});

// --- The attempt is BOUNDED -----------------------------------------------------------------

describe('after LAND_CONFLICT_FIX_ATTEMPTS the job escalates', () => {
  test('the bound is a verdict, decided BEFORE any merge is attempted', async () => {
    const root = store();
    let merged = 0;
    const result = await attemptConflictResolve(ctxFor(root), heldJob(), {
      deps: {
        config: NO_POLICY,
        failedAttempts: () => DEFAULT_FIX_ATTEMPTS,
        tryMerge: () => { merged += 1; return { ok: true, commit: COMMIT }; },
      },
    });
    assert.deepEqual(result, { ok: false, kind: 'escalate', why: 'fix_attempts_exhausted' });
    assert.equal(merged, 0, 'an exhausted job is not re-attempted silently');
  });

  test('the bound is read through the preset file too: two failed attempts on the real request escalate', async () => {
    const root = store();
    const job = heldJob({ paths: ['README.md'] });
    const deps = { config: NO_POLICY, tryMerge: () => ({ ok: false, conflicts: ['README.md'] }) };
    const first = await attemptConflictResolve(ctxFor(root), job, { deps });
    assert.equal(first.kind, 'fixer');
    // The fixer's own bookkeeping (lib/landing-fix-sessions.js records these through fix-request.js).
    for (let attempt = 1; attempt <= DEFAULT_FIX_ATTEMPTS; attempt += 1) {
      await fixRequest.recordAttempt(root, first.request.id, { outcome: 'failed', attempt, why: 'gate' });
    }
    const exhausted = await attemptConflictResolve(ctxFor(root), job, { deps });
    assert.deepEqual(exhausted, { ok: false, kind: 'escalate', why: 'fix_attempts_exhausted' });
  });

  test('the two knobs read their documented defaults and honour an operator override', () => {
    assert.equal(DEFAULT_ESCALATE_MS, 2 * 60 * 60 * 1000);
    assert.equal(DEFAULT_FIX_ATTEMPTS, 2);
    assert.equal(conflictEscalateMs(), DEFAULT_ESCALATE_MS);
    assert.equal(conflictFixAttempts(), DEFAULT_FIX_ATTEMPTS);
    const prevEscalate = process.env.LAND_CONFLICT_ESCALATE_MS;
    const prevFix = process.env.LAND_CONFLICT_FIX_ATTEMPTS;
    process.env.LAND_CONFLICT_ESCALATE_MS = '60000';
    process.env.LAND_CONFLICT_FIX_ATTEMPTS = '5';
    try {
      assert.equal(conflictEscalateMs(), 60_000);
      assert.equal(conflictFixAttempts(), 5);
    } finally {
      if (prevEscalate === undefined) delete process.env.LAND_CONFLICT_ESCALATE_MS;
      else process.env.LAND_CONFLICT_ESCALATE_MS = prevEscalate;
      if (prevFix === undefined) delete process.env.LAND_CONFLICT_FIX_ATTEMPTS;
      else process.env.LAND_CONFLICT_FIX_ATTEMPTS = prevFix;
    }
  });
});

// --- Isolation — the resolver never throws out of the pass ----------------------------------

describe('a resolve that fails does not throw, and cannot block the queue', () => {
  test('a throwing merge oracle comes back as ONE escalation verdict', async () => {
    const root = store();
    const result = await attemptConflictResolve(ctxFor(root), heldJob(), {
      deps: { config: NO_POLICY, tryMerge: () => { throw new Error('boom'); } },
    });
    assert.equal(result.ok, false);
    assert.equal(result.kind, 'escalate');
    assert.equal(result.why, 'resolve_error:boom');
  });

  test('a throwing submission, a throwing config read and a throwing submit do not reject either', async () => {
    const root = store();
    const throwingSubmit = await attemptConflictResolve(ctxFor(root), heldJob(), {
      deps: {
        config: NO_POLICY,
        tryMerge: () => ({ ok: true, commit: COMMIT }),
        submit: () => { throw new Error('submit-failed'); },
      },
    });
    assert.equal(throwingSubmit.kind, 'escalate');
    assert.equal(throwingSubmit.why, 'resolve_error:submit-failed');

    // A job whose `repo` is not a repository at all: the config read throws inside, and the answer is
    // still a verdict (a fixer request), never an exception out of the pass.
    const noRepo = await attemptConflictResolve({ root, cwd: null }, heldJob({ paths: ['README.md'] }), {
      deps: { loadConfig: () => { throw new Error('not_a_repo'); }, tryMerge: () => ({ ok: false, conflicts: ['README.md'] }) },
    });
    assert.equal(noRepo.kind, 'fixer');

    // ... and a job that cannot even be written about is a verdict too: the write throws, the caller
    // gets an escalation, and the NEXT job's attempt is untouched.
    const unwritable = await attemptConflictResolve(ctxFor(root), heldJob({ paths: ['README.md'] }), {
      deps: {
        config: NO_POLICY,
        tryMerge: () => ({ ok: false, conflicts: ['README.md'] }),
        writeFixRequest: () => { throw new Error('disk-full'); },
      },
    });
    assert.equal(unwritable.kind, 'escalate');
    assert.equal(unwritable.why, 'resolve_error:disk-full');

    // Isolation is per-JOB: the very next attempt over the same root still answers normally.
    const next = await attemptConflictResolve(ctxFor(root), heldJob({ id: 'j-4-next', paths: ['README.md'] }), {
      deps: { config: NO_POLICY, tryMerge: () => ({ ok: false, conflicts: ['README.md'] }) },
    });
    assert.equal(next.kind, 'fixer');
  });
});

// --- the hold is what starts the resolution --------------------------------------------------------

describe('the hold is what starts the resolution (queue-holds.js#heldConflictOf)', () => {
  test('the reader names the paths, the age and the base of a live conflict hold — and nothing else', () => {
    const job = heldJob({ paths: ['a.txt', 'b.txt'] });
    const held = heldConflictOf(job);
    assert.equal(held.reason, 'conflict');
    assert.equal(held.jobId, 'j-4');
    assert.deepEqual(held.paths, ['a.txt', 'b.txt']);
    assert.equal(held.firstSince, '2026-11-19T00:00:00.000Z');
    assert.equal(held.base, BASE);
    // The resolver reads its paths through it, so the writer and the resolver cannot disagree.
    assert.deepEqual(conflictPathsOf(job), ['a.txt', 'b.txt']);

    assert.equal(heldConflictOf({ id: 'x', hold: { reason: 'gate_failed' } }), null);
    assert.equal(heldConflictOf({ id: 'x' }), null);
    assert.equal(heldConflictOf(null), null);
    // A parked job's hold moved to `holdHistory`: that is a terminal outcome, not a resolution owed.
    assert.equal(heldConflictOf({ id: 'x', holdHistory: [{ reason: 'conflict', how: 'target_moved' }] }), null);
  });

  test('a job that reached the resolver another way still yields paths (submit-time / preview fallbacks)', () => {
    assert.deepEqual(conflictPathsOf({ id: 'x', conflictPaths: ['p.txt'] }), ['p.txt']);
    assert.deepEqual(conflictPathsOf({ id: 'x', conflictPreview: { paths: ['q.txt'] } }), ['q.txt']);
    assert.deepEqual(conflictPathsOf({ id: 'x' }), []);
  });
});

// --- On a REAL repository: the merge really happens, with the runner's own oracle ------------------

describe('on a real repository: the clean merge is a real merge, and the queue still lands it', () => {
  const tracker = makeRepoTracker();
  after(() => tracker.cleanup());

  test('the resolver merges the job\'s tip with the CURRENT target tip and hands the merge commit to the validator', async () => {
    const root = store();
    const repo = tracker.make({ branch: 'main' });
    // The branch the job was submitted from, with a change that does NOT touch main's later commit.
    repo.git('checkout', '-q', '-b', 'feat/x');
    fs.writeFileSync(path.join(repo.dir, 'feature.txt'), 'feature\n');
    repo.git('add', 'feature.txt');
    repo.git('commit', '-q', '-m', 'feat: add feature');
    const jobTip = repo.git('rev-parse', 'HEAD').trim();
    // ... and the target moves on while the job waits — the imported tip is now behind main.
    repo.git('checkout', '-q', 'main');
    fs.writeFileSync(path.join(repo.dir, 'readme.txt'), 'fixture\nmain moved on\n');
    repo.git('add', 'readme.txt');
    repo.git('commit', '-q', '-m', 'main: move on');
    const mainTip = repo.git('rev-parse', 'main').trim();
    assert.notEqual(jobTip, mainTip, 'the job is genuinely behind the target');

    const job = heldJob({ paths: ['feature.txt'], jobOverrides: { repo: repo.dir, branch: 'feat/x', tip: jobTip } });
    const calls = [];
    const original = resolveCli.submitResolve;
    resolveCli.submitResolve = (ctx, heldJobArg, options) => {
      const record = resolveCli.resolveJobRecord(ctx, heldJobArg, options);
      if (options.gateLane) record.gateLane = options.gateLane;
      calls.push({ ctx, options, record });
      return { record };
    };
    let result;
    try {
      result = await attemptConflictResolve(
        { root, cwd: repo.dir, common: path.join(repo.dir, '.git'), top: repo.dir },
        job,
        { target: 'main', deps: { config: NO_POLICY } }, // no tryMerge: the REAL mergeTree/commitTree
      );
    } finally {
      resolveCli.submitResolve = original;
    }

    assert.equal(result.ok, true);
    assert.equal(result.kind, 'merge');
    // A real commit object, with exactly the two sides the merge was made of as its parents.
    assert.equal(repo.git('cat-file', '-t', result.commit).trim(), 'commit');
    assert.deepEqual(
      repo.git('rev-list', '--parents', '-n', '1', result.commit).trim().split(/\s+/).slice(1),
      [jobTip, mainTip],
    );
    assert.equal(calls.length, 1);
    assert.equal(calls[0].options.tip, result.commit);
    assert.equal(calls[0].options.gateLane, 'fast');
    assert.equal(calls[0].record.kind, 'resolve');
    assert.equal(calls[0].record.resolves, job.id);
    // The other half: the sweep does NOT land anything itself — `main` has not moved. The resolve is
    // submitted as a job and lands through the queue, which is the only landing path there is.
    assert.equal(repo.git('rev-parse', 'main').trim(), mainTip, 'the resolver never moves the target');
    assert.equal(fs.existsSync(path.join(root, 'fix-requests')), false, 'and never opens a fixer session');
  });
});

// --- The OUTCOME of every attempt, on the record and in one metric row -----------------
//
// The instrumentation needed: 12 conflict attempts, 7 canceled / 2 failed / 1 landed / 2
// still queued, and `{ at, tip }` alone cannot say which is which. These tests pin the WRITE — every
// exit path of the pass annotates the job and appends exactly one `conflict_attempt` row — and the
// CANCEL hook at the admission site that owns it.

const ATTEMPT_AT = '2026-12-05T00:00:00.000Z'; // the write-once attempt clock (`at`)
const OUTCOME_AT = '2026-12-05T00:00:05.000Z'; // the recorded instant (`outcomeAt`) — 5 s later

/**
 * A job FILE on the scratch root, carrying an OPEN conflict attempt (`{at, tip}`, no `outcome`) — the
 * state `queue-holds/parts/02-queue-owned-2.js#holdJobLocked` stamps before a pass runs. Seeding a real
 * record is what makes the recorder WRITE; a synthetic job with no file on disk is the no-op case below.
 */
function seedAttemptJob(root, { id = 'j-1', jobOverrides = {}, attempt = { at: ATTEMPT_AT, tip: TIP } } = {}) {
  const job = { ...heldJob({ id, jobOverrides: { contract: state.CONTRACT, ...jobOverrides } }), conflictAttempt: attempt };
  queue.writeJob(root, job);
  return queue.readJob(root, id);
}

/** Run one real pass against a seeded record and read back the verdict, the job file and the rows. */
async function passOn(root, deps, opts = {}) {
  const job = seedAttemptJob(root, opts);
  const verdict = await attemptConflictResolve(ctxFor(root), job, { deps });
  return { verdict, job: queue.readJob(root, job.id), rows: conflictMetricRows(root) };
}

/** Every `conflict_attempt` EVENT row the pass appended (the terminal/transition rows are not ours). */
function conflictMetricRows(root) {
  const dir = path.join(root, 'metrics');
  let names;
  try {
    names = fs.readdirSync(dir);
  } catch {
    return []; // expected: no metrics dir at all is a root nothing was appended to
  }
  const rows = [];
  for (const name of names.filter((entry) => entry.endsWith('.jsonl')).sort()) {
    for (const line of fs.readFileSync(path.join(dir, name), 'utf8').split('\n')) {
      if (!line.trim()) continue;
      let row;
      try {
        row = JSON.parse(line);
      } catch {
        continue; // expected: a torn line is not ours to interpret (the store appends whole lines)
      }
      if (row && row.event === CONFLICT_METRIC_EVENT) rows.push(row);
    }
  }
  return rows;
}

describe('every exit path records the outcome and ONE metric row', () => {
  test('merge / regenerate / fixer / escalation / failed attempt each map to their outcome', async () => {
    const ownConfig = { regenerate: [{ id: 'regen-src', paths: ['src/**'], cmd: 'make regen' }], refresh: [] };
    const cases = [
      {
        name: 'a clean merge',
        deps: { config: NO_POLICY, tryMerge: () => ({ ok: true, commit: COMMIT }), submit: () => ({ record: {} }) },
        outcome: 'resolved_retip',
      },
      {
        name: 'a regenerated decision',
        deps: {
          config: ownConfig,
          tryMerge: () => ({ ok: false, conflicts: ['src/a.js'] }),
          regenerate: () => ({ commit: COMMIT, tree: TREE }),
          submit: () => ({ record: {} }),
        },
        outcome: 'resolved_retip',
      },
      {
        name: 'the ONE fix request',
        deps: {
          config: NO_POLICY,
          tryMerge: () => ({ ok: false, conflicts: ['src/a.js'] }),
          writeFixRequest: () => ({ id: 'fr-1' }),
        },
        outcome: 'fix_request',
      },
      {
        name: 'the bound (escalate)',
        deps: { config: NO_POLICY, failedAttempts: () => DEFAULT_FIX_ATTEMPTS },
        outcome: 'escalated',
      },
      {
        name: 'an attempt that failed outright',
        deps: { config: NO_POLICY, tryMerge: () => { throw new Error('boom'); } },
        outcome: 'undecidable',
      },
    ];
    for (const { name, deps, outcome } of cases) {
      const root = store();
      const { verdict, job, rows } = await passOn(root, { ...deps, nowIso: () => OUTCOME_AT });
      assert.equal(job.conflictAttempt.outcome, outcome, `${name}: outcome`);
      assert.equal(job.conflictAttempt.outcomeAt, OUTCOME_AT, `${name}: outcomeAt`);
      assert.equal(job.conflictAttempt.at, ATTEMPT_AT, `${name}: the write-once attempt clock is kept`);
      assert.equal(job.conflictAttempt.tip, TIP, `${name}: the tip is kept`);
      assert.equal(job.hold.reason, 'conflict', `${name}: the hold is untouched`);
      assert.equal(job.state, 'queued', `${name}: the record never changes the job state`);
      assert.equal(rows.length, 1, `${name}: exactly one metric row`);
      assert.deepEqual(rows[0], {
        contract: 2, event: 'conflict_attempt', jobId: 'j-1', outcome, seconds: 5, at: OUTCOME_AT,
      }, `${name}: row shape (seconds measured from the attempt clock)`);
      assert.equal(conflictOutcomeForVerdict(verdict), outcome, `${name}: the row agrees with the verdict`);
    }
  });

  test('conflictOutcomeForVerdict is the ONE mapping, and an unknown verdict is `undecidable`, never a skip', () => {
    assert.deepEqual(CONFLICT_OUTCOMES, ['resolved_retip', 'fix_request', 'escalated', 'undecidable', 'canceled']);
    assert.equal(CONFLICT_METRIC_CONTRACT, 2, 'the event row carries the metrics-schema contract');
    assert.equal(CONFLICT_METRIC_EVENT, 'conflict_attempt');
    assert.equal(conflictOutcomeForVerdict({ ok: true, kind: 'merge', commit: COMMIT }), 'resolved_retip');
    assert.equal(conflictOutcomeForVerdict({ ok: true, kind: 'regenerate', entries: [] }), 'resolved_retip');
    assert.equal(conflictOutcomeForVerdict({ ok: false, kind: 'fixer', request: {} }), 'fix_request');
    assert.equal(conflictOutcomeForVerdict({ ok: false, kind: 'escalate', why: 'fix_attempts_exhausted' }), 'escalated');
    assert.equal(conflictOutcomeForVerdict({ ok: false, kind: 'escalate', why: 'fix_disabled' }), 'escalated');
    // A failure that never reached a decision is not an escalation the caller delivered.
    assert.equal(conflictOutcomeForVerdict({ ok: false, kind: 'escalate', why: 'resolve_error:boom' }), 'undecidable');
    for (const nothing of [null, undefined, 'nonsense', 42, {}, { ok: false }]) {
      assert.equal(conflictOutcomeForVerdict(nothing), 'undecidable', `unknown verdict ${JSON.stringify(nothing)}`);
    }
  });

  test('a pass with no record on disk writes nothing and appends no row (synthetic job / unreadable root)', async () => {
    const root = store();
    const result = await attemptConflictResolve(ctxFor(root), heldJob({ id: 'ghost' }), {
      deps: { config: NO_POLICY, tryMerge: () => ({ ok: true, commit: COMMIT }), submit: () => ({ record: {} }), nowIso: () => OUTCOME_AT },
    });
    assert.equal(result.kind, 'merge', 'the pass still returns its verdict');
    assert.equal(fs.existsSync(path.join(root, 'jobs')), false, 'nothing was written for a job with no record');
    assert.equal(conflictMetricRows(root).length, 0, 'and no metric row claims an attempt nobody saw');
  });

  test('recordConflictOutcome refuses an unusable input instead of inventing a row', () => {
    const root = store();
    const job = seedAttemptJob(root);
    assert.equal(recordConflictOutcome(root, job, 'not_an_outcome'), null, 'an outcome outside the enum');
    assert.equal(recordConflictOutcome(null, job, 'canceled'), null, 'no root');
    assert.equal(recordConflictOutcome(root, null, 'canceled'), null, 'no job');
    assert.equal(recordConflictOutcome(root, { id: 'x' }, 'canceled'), null, 'no record under that id');
    assert.equal(recordConflictOutcome(root, { ...job, id: undefined }, 'canceled'), null, 'a job with no id');
    assert.equal(conflictMetricRows(root).length, 0, 'and none of them wrote anything');
    assert.equal(queue.readJob(root, job.id).conflictAttempt.outcome, undefined);
  });

  test('an attempt with no `at` still records the outcome; `seconds` is null, never a fabricated zero', () => {
    const root = store();
    const job = seedAttemptJob(root, { attempt: { tip: TIP } }); // stamped, but no clock
    const written = recordConflictOutcome(root, job, 'fix_request', { nowIso: () => OUTCOME_AT });
    assert.equal(written.conflictAttempt.outcome, 'fix_request');
    assert.equal(written.conflictAttempt.tip, TIP, 'the tip is carried from the job');
    assert.equal(written.conflictAttempt.at, undefined);
    const rows = conflictMetricRows(root);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].seconds, null);
  });

  test('the record is best-effort: a throwing writer never escapes the pass', async () => {
    const root = store();
    const job = seedAttemptJob(root);
    // A writer that throws is telemetry lost — the verdict is computed and returned unchanged.
    assert.doesNotThrow(() => recordConflictOutcome(root, job, 'escalated', { writeJob: () => { throw new Error('disk-full'); } }));
    assert.equal(recordConflictOutcome(root, job, 'escalated', { writeJob: () => { throw new Error('disk-full'); } }), null);
    const verdict = await attemptConflictResolve(ctxFor(root), job, {
      deps: {
        config: NO_POLICY,
        tryMerge: () => ({ ok: true, commit: COMMIT }),
        submit: () => ({ record: {} }),
        writeJob: () => { throw new Error('disk-full'); },
        nowIso: () => OUTCOME_AT,
      },
    });
    assert.deepEqual(verdict, { ok: true, kind: 'merge', commit: COMMIT }, 'the verdict is still returned');
  });

  test('conflictAttemptOf reads only a plain object, and never throws on a malformed record', () => {
    assert.deepEqual(conflictAttemptOf({ conflictAttempt: { at: ATTEMPT_AT, tip: TIP } }), { at: ATTEMPT_AT, tip: TIP });
    for (const bad of [null, undefined, 'x', 42, {}, { conflictAttempt: null }, { conflictAttempt: 'x' }, { conflictAttempt: [1] }]) {
      assert.equal(conflictAttemptOf(bad), null, `malformed ${JSON.stringify(bad)}`);
    }
  });
});

// --- A cancel while the attempt is OPEN records `canceled` ---------------------------

describe('a job canceled while its attempt is OPEN records the outcome `canceled`', () => {
  function inProgress(root, id, attempt) {
    const job = {
      ...heldJob({
        id,
        jobOverrides: {
          contract: state.CONTRACT,
          state: 'in_progress',
          stopRequest: { kind: 'cancel', by: 'op-1', at: '2026-12-05T00:00:02.000Z' },
        },
      }),
      conflictAttempt: attempt,
    };
    queue.writeJob(root, job);
    return job;
  }

  function cancel(root, id) {
    return admissionStop.settleAdmissionThrow(
      { root }, [{ id }], Object.assign(new Error('stopped'), { code: 'stopped' }), { progress: () => {} },
    );
  }

  test('the admission cancel site writes `canceled`, keeps `at`/`tip`, and appends one row', () => {
    const root = store();
    inProgress(root, 'j-cancel', { at: ATTEMPT_AT, tip: TIP });
    const tick = cancel(root, 'j-cancel');
    assert.deepEqual(tick.jobIds, ['j-cancel']);

    const after = queue.readJob(root, 'j-cancel');
    assert.equal(after.state, 'canceled', 'the cancel itself is unchanged');
    assert.equal(after.reason, 'stopped');
    assert.equal(after.stopRequest, null);
    assert.equal(after.conflictAttempt.outcome, 'canceled');
    assert.equal(after.conflictAttempt.at, ATTEMPT_AT, 'the write-once attempt clock is kept');
    assert.equal(after.conflictAttempt.tip, TIP);

    const rows = conflictMetricRows(root);
    assert.equal(rows.length, 1, 'exactly one conflict_attempt row');
    assert.equal(rows[0].contract, 2);
    assert.equal(rows[0].event, 'conflict_attempt');
    assert.equal(rows[0].jobId, 'j-cancel');
    assert.equal(rows[0].outcome, 'canceled');
    assert.equal(rows[0].at, after.conflictAttempt.outcomeAt, 'the row and the record share one instant');
  });

  test('the guard: an attempt that ALREADY closed is left byte for byte as it stands', () => {
    const root = store();
    const closed = { at: ATTEMPT_AT, tip: TIP, outcome: 'fix_request', outcomeAt: '2026-12-05T00:00:01.000Z' };
    inProgress(root, 'j-closed', closed);
    cancel(root, 'j-closed');

    const after = queue.readJob(root, 'j-closed');
    assert.equal(after.state, 'canceled', 'the cancel still happens');
    assert.deepEqual(after.conflictAttempt, closed, 'the closed attempt is not rewritten');
    assert.equal(conflictMetricRows(root).length, 0, 'and no second row is written');
  });

  test('a cancel of a job with NO attempt at all is a plain cancel — no field, no row', () => {
    const root = store();
    inProgress(root, 'j-noattempt', undefined);
    cancel(root, 'j-noattempt');
    const after = queue.readJob(root, 'j-noattempt');
    assert.equal(after.state, 'canceled');
    assert.equal(after.conflictAttempt, undefined);
    assert.equal(conflictMetricRows(root).length, 0);
  });

  test('the cancel site and recordConflictOutcome agree on the record and row SHAPE (no drift)', () => {
    // The cancel hook writes inline — it must not grow a load edge from admission-stop into the
    // resolver's closure (that pushes tools/test-reach-lint.js's hub ratchet over its ceiling) — while
    // the resolve pass goes through recordConflictOutcome. The two must produce the SAME record and the
    // same row keys, or the census would be reading two different schemas.
    const rootCancel = store();
    inProgress(rootCancel, 'j-shape', { at: ATTEMPT_AT, tip: TIP });
    cancel(rootCancel, 'j-shape');

    const rootResolve = store();
    recordConflictOutcome(rootResolve, seedAttemptJob(rootResolve, { id: 'j-shape' }), 'canceled', { nowIso: () => OUTCOME_AT });

    const withoutVolatile = (attempt) => { const { outcomeAt, ...rest } = attempt; return rest; };
    assert.deepEqual(
      withoutVolatile(queue.readJob(rootCancel, 'j-shape').conflictAttempt),
      withoutVolatile(queue.readJob(rootResolve, 'j-shape').conflictAttempt),
    );
    const cancelRow = conflictMetricRows(rootCancel)[0];
    const resolveRow = conflictMetricRows(rootResolve)[0];
    assert.deepEqual(Object.keys(cancelRow).sort(), Object.keys(resolveRow).sort());
    assert.equal(cancelRow.contract, 2);
    assert.equal(cancelRow.event, 'conflict_attempt');
    assert.equal(cancelRow.outcome, 'canceled');
    assert.equal(resolveRow.outcome, 'canceled');
  });
});
