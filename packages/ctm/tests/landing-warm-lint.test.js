'use strict';
// Acceptance: the warm path PRECOMPUTES the admission lint of the next draw's predicted train tree,
// one draw deep, on background broker capacity only.
//
// NO CHILD PROCESS RUNS IN THIS FILE. The producer (`mergeFirst.mergedTreeLints`), the chain and the
// tree-keyed cache reads are injected, so every case drives the orchestration `warm-lint.js` owns — which
// tree it picks, whether it asks the cache first, what it hands the producer, and how it yields — and
// nothing else. The last describe block drives the real `warm.sweep` over a scratch repository (the
// spawn lives in tests/helpers/git-repo-fixture.js, so this file stays unit-tier).

const { test, describe, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const lintCache = require('../lib/landing/lint-cache');
const queue = require('../lib/landing/queue');
const state = require('../lib/landing/state');
const warm = require('../lib/landing/warm');
const warmLint = require('../lib/landing/warm-lint');
const { makeRepoTracker } = require('./helpers/git-repo-fixture');
const { hangGuardMsFor, waitFor } = require('../../../tools/wait-for');

const tracker = makeRepoTracker();
const stores = [];

after(() => {
  tracker.cleanup();
  for (const root of stores) fs.rmSync(root, { recursive: true, force: true });
});

function store() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'landing-warm-lint-'));
  stores.push(root);
  state.ensureDirs(root);
  return root;
}

// `ctx.root` is only ever a cache-read key here: nothing in this module writes.
const CTX = { root: '/landing-store', cwd: '/repo' };
const WORKDIR = '/repo';
const TRAINS_ROOT = '/trains';
const ENTRIES = Object.freeze([{ phase: 'ctm-lint', dir: '.', cmd: 'node tools/lint-parallel.js' }]);

// One call's arguments. `trainsRoot` is always given: the real caller (`warm.sweepOnce`) already has it,
// and passing it keeps a case off the `git common-dir` fallback.
function call(over = {}) {
  return { trainsRoot: TRAINS_ROOT, ...over };
}

// A prediction row `warm.predict` writes: `tree`/`train` are the two keys the precompute reads, and a
// skipped row carries neither.
function prediction(jobId, { train = `train-${jobId}`, tree = `tree-${jobId}`, skipped = null } = {}) {
  return { jobId, base: 'base', tree: skipped ? null : tree, train: skipped ? null : train, skipped };
}

function skippedPrediction(jobId, reason) {
  return { jobId, base: null, tree: null, train: null, skipped: reason };
}

// The tree-keyed cache reads, with the REAL `coversChain` rule (the one admission applies) and an
// injected digest/record, so a case never needs a chain on disk.
function cacheReads({ record = null, calls = [] } = {}) {
  return {
    ...lintCache,
    chainDigest: async () => 'digest',
    readLintCache: (root, tree, digest) => {
      calls.push({ root, tree, digest });
      return record;
    },
  };
}

function cachedRecord(status) {
  return { phases: { 'ctm-lint': { status, identities: status === 0 ? [] : ['identity'] } } };
}

// A producer spy: the shape `mergeFirst.mergedTreeLints` returns, recorded rather than run.
function producer(result, calls) {
  return async (args) => {
    calls.push(args);
    return result;
  };
}

const liveRun = (over = {}) => ({ ran: true, cached: false, failures: [], inconclusive: [], aborted: false, seconds: 7, ...over });

function baseDeps(over = {}) {
  return { env: {}, lintChain: async () => ENTRIES, lintCache: cacheReads(), ...over };
}

// A deferred producer, for the in-flight (yield / single flight) cases.
function deferredProducer(calls) {
  let release = null;
  const promise = new Promise((resolve) => { release = resolve; });
  return {
    call: async (args) => { calls.push(args); return promise; },
    release: (value) => release(value),
  };
}

// ================================================================================================
// nextDrawTree — the LAST job of the next draw
// ================================================================================================

describe('nextDrawTree — the draw is linted as ONE train', () => {
  test('window 3 with every prediction unskipped names the third job’s train', () => {
    const rows = [prediction('j1'), prediction('j2'), prediction('j3')];
    assert.equal(warmLint.nextDrawTree(rows, 3), rows[2]);
  });

  test('a conflict at index 1 names the last unskipped prediction before it', () => {
    const rows = [prediction('j1'), skippedPrediction('j2', 'conflict'), skippedPrediction('j3', 'behind_skipped')];
    assert.equal(warmLint.nextDrawTree(rows, 3), rows[0]);
  });

  test('a conflict at the head, an empty list and a missing list all name nothing', () => {
    assert.equal(warmLint.nextDrawTree([skippedPrediction('j1', 'held'), prediction('j2')], 3), null);
    assert.equal(warmLint.nextDrawTree([], 3), null);
    assert.equal(warmLint.nextDrawTree(null, 3), null);
  });

  test('a window narrower than the queue stops at the window, and a wider one at the queue', () => {
    const rows = [prediction('j1'), prediction('j2'), prediction('j3')];
    assert.equal(warmLint.nextDrawTree(rows, 2), rows[1]);
    assert.equal(warmLint.nextDrawTree(rows.slice(0, 1), 3), rows[0]);
  });
});

// ================================================================================================
// warmLintOnce — cache first, producer once, flag, yield
// ================================================================================================

describe('warmLintOnce — never lint a tree the cache already covers', () => {
  test('a covered tree is a cache read, not a lint', async () => {
    const calls = [];
    const reads = [];
    const result = await warmLint.warmLintOnce(CTX, WORKDIR, {}, call({
      predictions: [prediction('j1')],
      window: 1,
      deps: baseDeps({ lintCache: cacheReads({ record: cachedRecord(0), calls: reads }), mergedTreeLints: producer(liveRun(), calls) }),
    }));
    assert.deepEqual(calls, [], 'a covered tree spawns nothing');
    assert.equal(reads.length, 1);
    assert.equal(reads[0].tree, 'tree-j1');
    assert.equal(reads[0].root, CTX.root);
    assert.equal(result.cached, true);
    assert.equal(result.verdict, 'PASS');
    assert.equal(result.seconds, 0);
    assert.equal(result.jobId, 'j1');
  });

  test('a covered RED tree reports FAIL without re-running it', async () => {
    const calls = [];
    const result = await warmLint.warmLintOnce(CTX, WORKDIR, {}, call({
      predictions: [prediction('j1')],
      window: 1,
      deps: baseDeps({ lintCache: cacheReads({ record: cachedRecord(1) }), mergedTreeLints: producer(liveRun(), calls) }),
    }));
    assert.deepEqual(calls, []);
    assert.equal(result.cached, true);
    assert.equal(result.verdict, 'FAIL');
  });
});

describe('warmLintOnce — the producer call', () => {
  test('an uncached tree is linted ONCE, at the predicted train commit, as a background tenant', async () => {
    const calls = [];
    const trainCommit = 'deadbeefcafe1234567890';
    const result = await warmLint.warmLintOnce(CTX, WORKDIR, { target: 'main' }, call({
      predictions: [prediction('j1'), prediction('j2', { train: trainCommit })],
      window: 2,
      deps: baseDeps({ mergedTreeLints: producer(liveRun(), calls) }),
    }));
    assert.equal(calls.length, 1, 'one draw, one lint');
    assert.equal(calls[0].commit, trainCommit, 'the LAST job of the draw, never the head');
    assert.equal(calls[0].jobId, 'warm-lint-deadbeefcafe', 'the job id names the train sha');
    assert.equal(calls[0].root, CTX.root);
    assert.equal(calls[0].config.target, 'main');
    assert.equal(calls[0].trainsRoot, TRAINS_ROOT);
    assert.equal(calls[0].env.CTM_TEST_SLOT_BACKGROUND, '1', 'idle capacity only: a background broker tenant');
    assert.equal(calls[0].signal.aborted, false);
    assert.equal(result.jobId, 'j2');
    assert.equal(result.tree, 'tree-j2');
    assert.equal(result.train, trainCommit);
    assert.equal(result.cached, false);
    assert.equal(result.verdict, 'PASS');
    assert.equal(result.seconds, 7);
  });

  test('no injected producer is a skip, never a require of merge-first (the cycle it would close)', async () => {
    const result = await warmLint.warmLintOnce(CTX, WORKDIR, {}, call({
      predictions: [prediction('j1')],
      window: 1,
      deps: baseDeps({ mergedTreeLints: undefined }),
    }));
    assert.deepEqual(result, { skipped: 'no_producer' });
    const src = fs.readFileSync(require.resolve('../lib/landing/warm-lint'), 'utf8');
    assert.doesNotMatch(src, /require\(['"]\.\/merge-first['"]\)/, 'warm-lint never loads merge-first itself');
    const land = fs.readFileSync(require.resolve('../bin/land.js'), 'utf8');
    assert.match(land, /warm: require\('\.\.\/lib\/landing\/warm-child'\)\.sweepInChild/,
      'the runner hands the sweep to the CHILD, so the pass can never hold its event loop');
    const entry = fs.readFileSync(require.resolve('../bin/land-warm-sweep.js'), 'utf8');
    assert.match(entry, /mergedTreeLints: mergeFirst\.mergedTreeLints/,
      'the child entry injects the admission producer into the sweep deps');
    const mf = fs.readFileSync(require.resolve('../lib/landing/merge-first'), 'utf8');
    assert.match(mf, /async function mergedTreeLints\(\{[^}]*env = null \}\)/, 'mergedTreeLints takes the env');
    assert.doesNotMatch(mf, /^\s*env: null,$/m, 'runLints passes the caller env through, not a hardcoded null');
  });

  test('a run stopped mid-phase is UNFINISHED, never PASS', async () => {
    const result = await warmLint.warmLintOnce(CTX, WORKDIR, {}, call({
      predictions: [prediction('j1')],
      window: 1,
      deps: baseDeps({ mergedTreeLints: producer(liveRun({ ran: false, aborted: true, inconclusive: ['ctm-lint'] }), []) }),
    }));
    assert.equal(result.verdict, 'UNFINISHED');
    assert.equal(result.cached, false);
  });

  test('a draw with no tree, and a tree with no chain, are skipped without a producer call', async () => {
    const calls = [];
    const noTree = await warmLint.warmLintOnce(CTX, WORKDIR, {}, call({
      predictions: [skippedPrediction('j1', 'conflict')],
      window: 1,
      deps: baseDeps({ mergedTreeLints: producer(liveRun(), calls) }),
    }));
    assert.equal(noTree.skipped, 'no_prediction');
    const noChain = await warmLint.warmLintOnce(CTX, WORKDIR, {}, call({
      predictions: [prediction('j1')],
      window: 1,
      deps: baseDeps({ lintChain: async () => [], mergedTreeLints: producer(liveRun(), calls) }),
    }));
    assert.equal(noChain.skipped, 'no_chain');
    assert.deepEqual(calls, []);
  });

  test('LAND_WARM_LINT=0 spawns nothing; the default is ON, read per call', async () => {
    assert.equal(warmLint.warmLintEnabled({}), true, 'default ON');
    assert.equal(warmLint.warmLintEnabled({ LAND_WARM_LINT: '0' }), false);
    const calls = [];
    const result = await warmLint.warmLintOnce(CTX, WORKDIR, {}, call({
      predictions: [prediction('j1')],
      window: 1,
      deps: baseDeps({ env: { LAND_WARM_LINT: '0' }, mergedTreeLints: producer(liveRun(), calls) }),
    }));
    assert.equal(result.skipped, 'disabled');
    assert.deepEqual(calls, []);
  });

  test('a signal aborted before the pass runs no lint and reads no chain', async () => {
    const controller = new AbortController();
    controller.abort();
    const calls = [];
    const chains = [];
    const result = await warmLint.warmLintOnce(CTX, WORKDIR, {}, call({
      predictions: [prediction('j1')],
      window: 1,
      signal: controller.signal,
      deps: baseDeps({
        lintChain: async () => { chains.push(1); return ENTRIES; },
        mergedTreeLints: producer(liveRun(), calls),
      }),
    }));
    assert.equal(result.skipped, 'aborted');
    assert.deepEqual(calls, [], 'no phase is spawned for an aborted pass');
    assert.deepEqual(chains, [], 'not even the chain is resolved');
  });
});

describe('warmLintOnce — one at a time, and it yields', () => {
  test('abortWarmLint aborts the in-flight lint (the runner’s own abort hook)', async () => {
    const calls = [];
    const deferred = deferredProducer(calls);
    const pending = warmLint.warmLintOnce(CTX, WORKDIR, {}, call({
      predictions: [prediction('j1')],
      window: 1,
      deps: baseDeps({ mergedTreeLints: deferred.call }),
    }));
    await waitFor(() => calls.length === 1, { timeoutMs: hangGuardMsFor(__filename), label: 'the warm lint producer call' });
    assert.equal(calls[0].signal.aborted, false);
    warmLint.abortWarmLint();
    assert.equal(calls[0].signal.aborted, true, 'the lint is aborted on the same entry point as the warm run');
    deferred.release(liveRun({ aborted: true, inconclusive: ['ctm-lint'] }));
    const result = await pending;
    assert.equal(result.verdict, 'UNFINISHED', 'a stopped chain stores no verdict for the unfinished phase');
  });

  test('a second call while one is in flight starts nothing', async () => {
    const calls = [];
    const deferred = deferredProducer(calls);
    const pending = warmLint.warmLintOnce(CTX, WORKDIR, {}, call({
      predictions: [prediction('j1')],
      window: 1,
      deps: baseDeps({ mergedTreeLints: deferred.call }),
    }));
    await waitFor(() => calls.length === 1, { timeoutMs: hangGuardMsFor(__filename), label: 'the warm lint producer call' });
    const second = await warmLint.warmLintOnce(CTX, WORKDIR, {}, call({
      predictions: [prediction('j1')],
      window: 1,
      deps: baseDeps({ mergedTreeLints: producer(liveRun(), calls) }),
    }));
    assert.equal(second.skipped, 'in_flight');
    assert.equal(calls.length, 1, 'still exactly one lint in flight');
    deferred.release(liveRun());
    await pending;
  });
});

// ================================================================================================
// warm.js — the sweep records the outcome on the job record
// ================================================================================================

describe('sweep — the precompute rides the warm record', () => {
  // A fixture repository: `main` plus two branches, each one commit ahead — the two queued jobs'
  // tips, so `buildBatchTrain` has real objects to merge.
  function repoWithJobs() {
    const repo = tracker.make({ prefix: 'ctm-warm-lint-repo-' });
    const base = repo.git('rev-parse', 'main').trim();
    const tips = [];
    for (const index of [1, 2]) {
      repo.git('checkout', '-q', '-b', `b${index}`, base);
      fs.writeFileSync(path.join(repo.dir, `job${index}.txt`), `job ${index}\n`);
      repo.git('add', `job${index}.txt`);
      repo.git('commit', '-q', '-m', `job ${index}`);
      tips.push(repo.git('rev-parse', 'HEAD').trim());
    }
    repo.git('checkout', '-q', 'main');
    return { repo, tips };
  }

  function seedJob(root, { id, branch, tip }) {
    queue.enqueue(root, {
      contract: state.CONTRACT,
      id,
      repo: path.join(root, '..'),
      branch,
      tip,
      title: `${branch}: fixture`,
      kind: null,
      submittedBy: { session: 'session-warm-lint', pid: process.pid, cwd: root },
      state: 'queued',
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
    });
  }

  test('the next draw’s last job carries lint { tree, verdict, cached }; the head carries none', async () => {
    const { repo, tips } = repoWithJobs();
    const root = store();
    seedJob(root, { id: 'j1', branch: 'b1', tip: tips[0] });
    seedJob(root, { id: 'j2', branch: 'b2', tip: tips[1] });
    const calls = [];
    const written = await warm.sweep({ root, cwd: repo.dir }, repo.dir, { target: 'main', batch: { max: 8 } }, {
      plan: () => ({ dispositions: [] }),
      decide: () => ({ eligible: true, hit: false }),
      progress: () => {},
      env: {},
      lintChain: async () => ENTRIES,
      lintCache: cacheReads(),
      mergedTreeLints: producer(liveRun(), calls),
    });
    assert.equal(written, 2);
    assert.equal(calls.length, 1, 'one sweep, one precompute');
    const j2 = queue.readJob(root, 'j2');
    assert.deepEqual(j2.warm.lint, { tree: j2.warm.tree, verdict: 'PASS', cached: false });
    assert.equal(calls[0].commit, j2.warm.train, 'the lint ran on the predicted train of the draw’s last job');
    assert.equal(queue.readJob(root, 'j1').warm.lint, undefined, 'the head is inside the draw, not its last member');
  });
});
