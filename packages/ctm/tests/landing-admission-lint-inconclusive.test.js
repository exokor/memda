'use strict';
// The gate's exit 3 is
// INCONCLUSIVE — a host/infrastructure abort that judged NO test (an admission slot wait that expired,
// a degraded FSEvents; `tools/lint-parallel.js` sources it from `tools/test-slot-broker/init/03.js`,
// converged on `gate.js:887-897`). An ADMISSION LINT phase that exits 3 must therefore be `inconclusive`
// — a requeue — and never a failure (an ejection).
//
// The regression (job 01m0000000000000000): both lint chains exited 3 with `[lint-parallel] admission
// expired after 120s`, `merge-first.js#mergedTreeLints` read `status !== 0` as a failure, and the queue
// held the job "HELD … it introduced lint … (phase ctm-lint)" without a single lint having run.

const { test, describe, after, afterEach } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

const mergeFirst = require('../lib/landing/merge-first');
const triage = require('../lib/landing/triage');
const { projectDirs } = require('../../../tools/lib-repo-layout');
const { createWorldRegistry } = require('./helpers/landing-world');

const CTM = projectDirs().ctm;

const { mkTmp, initRepo, runOk, cleanup, killChildren } = createWorldRegistry();

afterEach(async () => {
  await killChildren();
});

after(async () => {
  await cleanup();
});

// A repository whose `<ctm>/lint/lint-chain.json` exists, so `lintChain` carries exactly one phase
// (`ctm-lint`). The chain is never really spawned: the runner is stubbed per case.
function chainWorld() {
  const repo = mkTmp('landing-admit-inconclusive-');
  initRepo(repo);
  fs.mkdirSync(path.join(repo, CTM, 'lint'), { recursive: true });
  fs.writeFileSync(path.join(repo, CTM, 'lint', 'lint-chain.json'), '{}\n');
  runOk(repo, ['add', '-A']);
  runOk(repo, ['commit', '-qm', 'base']);
  return repo;
}

// Run `fn` with the shared lint runner stubbed to return `run` for every phase of the chain, and restore
// the real one afterwards (nothing left behind for the next file in the process).
async function withLintRun(run, fn) {
  const original = triage.rerunLintsInWorktree;
  triage.rerunLintsInWorktree = async (workdir, opts) => ({
    runs: new Map(opts.lints.map((entry) => [triage.runKey(entry), run])),
    logPath: null,
    seconds: 1,
    aborted: false,
  });
  try {
    return await fn();
  } finally {
    triage.rerunLintsInWorktree = original;
  }
}

// `commit: null` makes the tree unresolvable, so the cache is neither read nor written and the run is
// the ONLY input.
function lintOnce(repo) {
  return mergeFirst.mergedTreeLints({
    workdir: repo,
    config: {},
    root: path.join(repo, '.git', 'landing'),
    jobId: 'admit-inconclusive',
    commit: null,
    trainsRoot: path.join(repo, '.git', 'landing', 'trains'),
    signal: new AbortController().signal,
  });
}

describe('an admission lint phase that exits INCONCLUSIVE (rc 3) judged nobody', () => {
  test('a run exiting 3 is inconclusive, never a failure', async () => {
    const repo = chainWorld();
    const res = await withLintRun({
      status: 3,
      output: '[lint-parallel] admission expired after 120s: usedCpu 7/15, rows 4 (0 of this worktree), lock misses 0, tenant-cap deferrals 0, last: no-slot\n',
      timedOut: false,
      error: null,
    }, () => lintOnce(repo));

    assert.deepStrictEqual(res.failures, [], 'an INCONCLUSIVE run names no lint failure');
    assert.deepStrictEqual(res.inconclusive, ['ctm-lint'], 'it names the phase that judged nobody');
    assert.strictEqual(res.ran, true);
    assert.strictEqual(res.timedOut, false, 'exit 3 is not the timeout path — the run itself said INCONCLUSIVE');
  });

  test('a run exiting 1 is still an introduced failure', async () => {
    const repo = chainWorld();
    const res = await withLintRun({
      status: 1,
      output: '[lint-parallel] FAIL node ../bin/lint-parallel.js --config lint/lint-chain.json\n  - a.js: 12 exceeds ceiling 10\n',
      timedOut: false,
      error: null,
    }, () => lintOnce(repo));

    assert.strictEqual(res.failures.length, 1, 'a real lint failure is still a failure');
    assert.strictEqual(res.failures[0].phase, 'ctm-lint');
    assert.deepStrictEqual(res.inconclusive, []);
  });

  test('a run that timed out is inconclusive and not a failure (unchanged)', async () => {
    const repo = chainWorld();
    const res = await withLintRun({ status: null, output: '', timedOut: true, error: null }, () => lintOnce(repo));

    assert.deepStrictEqual(res.failures, []);
    assert.deepStrictEqual(res.inconclusive, ['ctm-lint']);
  });
});

describe('the exit-code contract is stated once', () => {
  test('isInconclusiveStatus names exactly rc 3, nothing else', () => {
    assert.strictEqual(triage.INCONCLUSIVE_STATUS, 3);
    assert.strictEqual(triage.isInconclusiveStatus(3), true);
    for (const other of [0, 1, 2, 4, 127, 255, null, undefined, '3', NaN]) {
      assert.strictEqual(triage.isInconclusiveStatus(other), false, `rc ${String(other)} is not INCONCLUSIVE`);
    }
    assert.strictEqual(require('../lib/landing/lint-cache').isInconclusiveStatus, triage.isInconclusiveStatus,
      'the cache re-exports the ONE predicate');
  });

  test('classifyLintFailures reads a status-3 cached/rerun phase as inconclusive, never as the train’s own', () => {
    const identity = { kind: 'lint', phase: 'ctm-lint', key: 'node x.js', project: CTM, detail: ['a.js: 1 exceeds 0'] };
    assert.strictEqual(triage.lintReplayClassification(identity, { status: 3, output: '', timedOut: false, error: null }), 'inconclusive');
  });
});
