'use strict';
const S = require('../state');
const pmkTmp = require('../parts/01-mk-tmp');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');


// Acceptance — the landing queue is priority-sorted, not FIFO, proved through the
// "Ordering matrix" / "Idempotent bump" / "Contract compatibility" /
// "concurrent bump storm" cases.
//
// Everything runs on SCRATCH repositories under os.tmpdir() with their own identity and with the
// host's global/system git config switched off. The gate is the shared
// `fixtures/landing/gate-sentinel.sh` (it records what it was asked to do and blocks only while the
// test says so), never this repository's own suite. Cases that need real lease/process semantics
// drive `node bin/land.js` as CHILD PROCESSES and coordinate through files in the sentinel directory,
// so ordering is asserted while a job is genuinely `in_progress` — never by sleeping.
//
// Every child that runs the `land` CLI takes its NODE_OPTIONS from
// tests/helpers/detached-fixture-env.js. `land submit` starts its runner DETACHED, and
// tests/env-guard.js reads a re-parented child as an orphan (exit 75 before it does any work), which
// would leave every job queued forever.

{ const __split_t = require('node:test'); S.test = __split_t.test; S.describe = __split_t.describe; S.after = __split_t.after; S.afterEach = __split_t.afterEach; }




{ const __split_t = require('child_process'); S.spawn = __split_t.spawn; S.spawnSync = __split_t.spawnSync; }

{ const __split_t = require('../../../../../tools/git-test-env'); S.sanitizedGitEnv = __split_t.sanitizedGitEnv; }
S.queue = require('../../../lib/landing/queue');
S.state = require('../../../lib/landing/state');
S.gate = require('../../../lib/landing/gate');
{ const __split_t = require('../../../tests/helpers/detached-fixture-env'); S.detachedFixtureNodeOptions = __split_t.detachedFixtureNodeOptions; }
// The trust fixture — the loopback CTM fake the `bin/land.js` children read
// `trusted_repo_roots` from, plus the in-process reader pin for this file's own loads.
{ const __split_t = require('../../../tests/helpers/landing-world'); S.trustEnv = __split_t.trustEnv; S.trustRepos = __split_t.trustRepos; }
S.trustedRepos = require('../../../lib/trusted-repos');

S.CTM_ROOT = path.join(S.__dirname, '..');
S.LAND = path.join(S.CTM_ROOT, 'bin', 'land.js');
S.SENTINEL = path.join(S.__dirname, 'fixtures', 'landing', 'gate-sentinel.sh');

S.IDENTITY = {
  GIT_AUTHOR_NAME: 'Landing Priority Test',
  GIT_AUTHOR_EMAIL: 'landing-priority-test@example.com',
  GIT_COMMITTER_NAME: 'Landing Priority Test',
  GIT_COMMITTER_EMAIL: 'landing-priority-test@example.com',
};

S.TERMINAL = ['landed', 'failed', 'blocked', 'canceled'];

S.tmpDirs = [];
S.children = new Set();

S.afterEach(() => {
  for (const child of S.children) {
    try {
      child.kill('SIGKILL');
    } catch (error) {
      /* expected: the child exited between the snapshot and the kill */
    }
  }
  S.children.clear();
});

S.after(() => {
  for (const dir of S.tmpDirs) {
    // A killed runner leaves its gate shell looping; it recorded its own pid for exactly this.
    const sentinelDir = path.join(dir, 'sentinel');
    for (const pid of pmkTmp.readSentinel({ sentinelDir }, 'gate-pids.txt').split('\n').filter(Boolean)) {
      try {
        process.kill(Number(pid), 'SIGKILL');
      } catch (error) {
        /* expected: the gate already exited — nothing to clean up */
      }
    }
    // `maxRetries` covers the case the sentinel pids do not: a runner that is a moment away from
    // finishing its own worktree cleanup in the directory being removed.
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
  S.tmpDirs.length = 0;
  // Drop this file's trust reader pin (the scratch roots it trusted no longer exist).
  S.trustedRepos._reset();
});

// --- "Ordering matrix" as a pure function ------------------------------------------------------

S.describe('ordering matrix — sortOrder is pure', () => {
  // The publish dimension is part of the matrix, not a
  // separate case — publish-ness, priority rank and arrival all decide the same `queued` run.
  S.test('144 permutations of 2 levels x 2 insertion orders x running/queued x publish/lane', () => {
    const A = '0000000001a';
    const B = '0000000002b';
    let cases = 0;
    for (const levelA of S.queue.PRIORITIES) {
      for (const levelB of S.queue.PRIORITIES) {
        for (const insertion of [[A, B], [B, A]]) {
          for (const runningA of [false, true]) {
            for (const kindA of ['lane', 'sync']) {
              for (const kindB of ['lane', 'sync']) {
                cases += 1;
                const jobsById = {
                  [A]: {
                    id: A,
                    state: runningA ? 'in_progress' : 'queued',
                    priority: levelA,
                    ...(kindA === 'sync' ? { kind: 'sync' } : {}),
                  },
                  [B]: { id: B, state: 'queued', priority: levelB, ...(kindB === 'sync' ? { kind: 'sync' } : {}) },
                };
                // Independent expectation: the in_progress ids first in their existing relative order,
                // then the publish jobs (kind 'sync') ahead of every lane job — B's id is NEWER than
                // A's, so arrival alone would always put A first — then rank descending, then id
                // ascending.
                const running = insertion.filter((id) => jobsById[id].state === 'in_progress');
                const rest = insertion.filter((id) => jobsById[id].state === 'queued')
                  .slice()
                  .sort((left, right) => {
                    const byPublish = (jobsById[right].kind === 'sync' ? 1 : 0)
                      - (jobsById[left].kind === 'sync' ? 1 : 0);
                    if (byPublish !== 0) return byPublish;
                    const byRank = S.queue.priorityRank(jobsById[right]) - S.queue.priorityRank(jobsById[left]);
                    return byRank !== 0 ? byRank : (left < right ? -1 : 1);
                  });
                const expected = [...running, ...rest];
                assert.deepStrictEqual(
                  S.queue.sortOrder(insertion, jobsById),
                  expected,
                  `sortOrder(${JSON.stringify(insertion)}) with ${levelA}/${levelB} runningA=${runningA} kindA=${kindA} kindB=${kindB}`,
                );
                // A terminal job is not in the queue at all, and an unknown id is dropped.
                assert.deepStrictEqual(S.queue.sortOrder([A, 'nope'], { [A]: jobsById[A] }), [A]);
                assert.deepStrictEqual(S.queue.sortOrder([A], { [A]: { id: A, state: 'landed' } }), []);
              }
            }
          }
        }
      }
    }
    assert.strictEqual(cases, 144, 'the matrix is 3 x 3 x 2 x 2 x 2 x 2 = 144 permutations');
  });

  // The publish-starvation regression, at the pure boundary: a publish job enqueued AFTER the land that
  // produced it has the NEWEST id, so arrival order alone always lets the next lane batch (and its
  // whole bisection ladder) run first.
  S.test('a newer queued publish job sorts ahead of every older lane job, and never ahead of a running one', () => {
    const lane = (id, priority) => ({ id, state: 'queued', priority });
    const publish = (id, priority) => ({ id, state: 'queued', priority, kind: 'sync' });
    const ids = ['0000000001a', '0000000002b', '0000000003c', '0000000009z'];
    const jobsById = {
      '0000000001a': publish('0000000001a', 'normal'),
      '0000000002b': lane('0000000002b', 'normal'),
      '0000000003c': lane('0000000003c', 'high'),
      '0000000009z': lane('0000000009z', 'urgent'),
    };
    // Ahead of normal, high AND urgent lane jobs, even though its id is the oldest here.
    assert.deepStrictEqual(S.queue.sortOrder(ids, jobsById),
      ['0000000001a', '0000000009z', '0000000003c', '0000000002b']);
    // An `in_progress` id is still first: a running job is not preempted by a queued publish.
    jobsById['0000000009z'] = { ...jobsById['0000000009z'], state: 'in_progress' };
    assert.deepStrictEqual(S.queue.sortOrder(ids, jobsById),
      ['0000000009z', '0000000001a', '0000000003c', '0000000002b']);
  });

  S.test('two publish jobs keep priority-then-arrival among themselves', () => {
    const jobsById = {
      '0000000001a': { id: '0000000001a', state: 'queued', priority: 'normal', kind: 'sync' },
      '0000000002b': { id: '0000000002b', state: 'queued', priority: 'urgent', kind: 'sync' },
      '0000000003c': { id: '0000000003c', state: 'queued', priority: 'urgent', kind: 'sync' },
      '0000000004d': { id: '0000000004d', state: 'queued', priority: 'urgent' },
    };
    assert.deepStrictEqual(S.queue.sortOrder(Object.keys(jobsById), jobsById),
      ['0000000002b', '0000000003c', '0000000001a', '0000000004d']);
  });

  S.test('a queue with no publish job is ordered exactly as before the rule (byte-identical)', () => {
    // Three lane jobs, inserted newest-first: arrival ascending inside a level, levels descending.
    const jobsById = {
      '0000000001a': { id: '0000000001a', state: 'queued', priority: 'normal' },
      '0000000002b': { id: '0000000002b', state: 'queued', priority: 'high' },
      '0000000003c': { id: '0000000003c', state: 'queued', priority: 'high' },
      '0000000004d': { id: '0000000004d', state: 'queued', priority: 'urgent' },
    };
    assert.deepStrictEqual(S.queue.sortOrder(Object.keys(jobsById).reverse(), jobsById),
      ['0000000004d', '0000000002b', '0000000003c', '0000000001a']);
    // A legacy record with an unknown `kind` is a lane job, never a publish job.
    assert.deepStrictEqual(S.queue.sortOrder(['0000000002b', '0000000001a'], {
      '0000000001a': { id: '0000000001a', state: 'queued', kind: 'other' },
      '0000000002b': { id: '0000000002b', state: 'queued' },
    }), ['0000000001a', '0000000002b']);
  });

  S.test('all-normal is FIFO, and an all-normal queue keeps arrival order however it is inserted', () => {
    const ids = ['0000000001a', '0000000002b', '0000000003c'];
    const jobsById = {};
    for (const id of ids) jobsById[id] = { id, state: 'queued', priority: 'normal' };
    assert.deepStrictEqual(S.queue.sortOrder(ids, jobsById), ids);
    assert.deepStrictEqual(S.queue.sortOrder([...ids].reverse(), jobsById), ids);
    // A missing or unknown level is normal, never an error and never a float to the top.
    const legacy = { '0000000001a': { id: '0000000001a', state: 'queued' }, '0000000002b': { id: '0000000002b', state: 'queued', priority: 'low' } };
    assert.deepStrictEqual(S.queue.sortOrder(['0000000002b', '0000000001a'], legacy), ['0000000001a', '0000000002b']);
    assert.strictEqual(S.queue.priorityOf(legacy['0000000002b']), 'normal');
  });
});

// --- ----------------------------------------------------------------------

S.describe('ordering while a gate is held', () => {
  S.test('high jumps the queued normals, urgent jumps high, and a second high keeps arrival order', async () => {
    const world = pmkTmp.mkWorld();
    const wt = pmkTmp.addJobs(world, ['n1', 'n2', 'h1', 'u1', 'h2']);
    fs.writeFileSync(pmkTmp.sentinelPath(world, 'hold'), '');
    fs.writeFileSync(pmkTmp.sentinelPath(world, 'release-count'), '0\n');

    // n1 wins the lease and its gate blocks, so every later submit is a producer (`runner: other`)
    // and the queue is observable in a stable state.
    const n1 = await pmkTmp.submit(world, wt, 'n1');
    await pmkTmp.waitUntil(() => pmkTmp.gateCount(world) >= 1, 60000, 'the first gate to start');
    assert.strictEqual(pmkTmp.jobById(world, n1.jobId).state, 'in_progress');

    const n2 = await pmkTmp.submit(world, wt, 'n2');
    // The running job stays first, then the bumped job, then the earlier normal job.
    assert.deepStrictEqual(pmkTmp.queueOrder(world), [n1.jobId, n2.jobId]);

    const h1 = await pmkTmp.submit(world, wt, 'h1', ['--priority', 'high', '--reason', 'red target']);
    assert.strictEqual(h1.priority, 'high');
    assert.strictEqual(h1.preempt, null, 'high never preempts; only urgent has a preempt field');
    assert.deepStrictEqual(pmkTmp.queueOrder(world), [n1.jobId, h1.jobId, n2.jobId]);
    assert.strictEqual(h1.position, 2);

    // The human row shows the level, the JSON job carries the summary fields.
    const human = pmkTmp.landSync(world, wt.h1, ['status']);
    assert.strictEqual(human.status, 0, human.stderr);
    const row = human.stdout.split('\n').find((line) => line.includes(h1.jobId));
    assert.ok(row, `expected a status row for ${h1.jobId}: ${human.stdout}`);
    assert.match(row, /\[high\]/);
    assert.ok(!row.includes('[normal]'), 'a normal job carries no tag at all');

    const statusJson = pmkTmp.payloadOf(pmkTmp.landSync(world, wt.h1, ['status', '--json']));
    const summary = statusJson.jobs.find((job) => job.id === h1.jobId);
    assert.strictEqual(summary.priority, 'high');
    assert.strictEqual(summary.priorityReason, 'red target');
    assert.strictEqual(summary.preemptions, 0);
    assert.strictEqual(summary.stopRequest, null);
    const normalSummary = statusJson.jobs.find((job) => job.id === n2.jobId);
    assert.strictEqual(normalSummary.priority, 'normal');
    assert.strictEqual(normalSummary.priorityReason, null);

    // Urgent sorts above high, and a SECOND high stays behind the first (FIFO within a level).
    const u1 = await pmkTmp.submit(world, wt, 'u1', ['--priority', 'urgent', '--reason', 'stop the gate']);
    assert.deepStrictEqual(pmkTmp.queueOrder(world), [n1.jobId, u1.jobId, h1.jobId, n2.jobId]);
    const h2 = await pmkTmp.submit(world, wt, 'h2', ['--priority', 'high', '--reason', 'also needed']);
    assert.deepStrictEqual(pmkTmp.queueOrder(world), [n1.jobId, u1.jobId, h1.jobId, h2.jobId, n2.jobId]);

    pmkTmp.releaseGates(world);
    const all = await pmkTmp.waitAllTerminal(world);
    await pmkTmp.waitNoRunner(world);
    assert.strictEqual(all.length, 5);
    for (const job of all) assert.strictEqual(job.state, 'landed', `${job.id}: ${JSON.stringify(job)}`);
    // The order the jobs started in is the order the sorted queue promised.
    const started = pmkTmp.metricLines(world).filter((line) => line.to === 'in_progress').map((line) => line.jobId);
    assert.deepStrictEqual(started, [n1.jobId, u1.jobId, h1.jobId, h2.jobId, n2.jobId]);
  });
});

// --- --------------------------------------------------------------------------------------

S.describe('usage errors for the priority flags', () => {
  S.test('a missing or unknown level and an over-long reason are exit 2, and no job is created', () => {
    const world = pmkTmp.mkWorld();
    pmkTmp.makeBranch(world.repo, 'b1', { 'b1.txt': 'b1\n' });

    const missingReason = pmkTmp.landSync(world, world.repo, ['submit', '--branch', 'b1', '--priority', 'high']);
    assert.strictEqual(missingReason.status, 2);
    assert.match(missingReason.stderr, /--reason is required for high and urgent/);

    const unknown = pmkTmp.landSync(world, world.repo, ['submit', '--branch', 'b1', '--priority', 'bogus', '--reason', 'x']);
    assert.strictEqual(unknown.status, 2);
    assert.match(unknown.stderr, /--priority must be one of normal, high, urgent/);

    const tooLong = pmkTmp.landSync(world, world.repo, ['submit', '--branch', 'b1', '--priority', 'high', '--reason', 'x'.repeat(201)]);
    assert.strictEqual(tooLong.status, 2);
    assert.match(tooLong.stderr, /--reason is at most 200 characters/);

    // Exactly 200 characters is allowed (the bound is inclusive).
    const atBound = pmkTmp.landSync(world, world.repo, ['priority', 'no-such-job', 'high', '--reason', 'x'.repeat(200)]);
    assert.strictEqual(atBound.status, 1, 'the reason passes validation; the job lookup is what refuses');
    assert.match(atBound.stderr, /job_not_found/);

    assert.deepStrictEqual(pmkTmp.jobs(world), [], 'a usage error never writes a job');
  });
});

// --- --------------------------------------------------------------------------------------

S.describe('re-submitting the same branch@tip bumps the existing job', () => {
  S.test('the same jobId moves ahead of earlier normals, with one history entry and one metric', async () => {
    const world = pmkTmp.mkWorld();
    const wt = pmkTmp.addJobs(world, ['n1', 'n2', 'n3']);
    fs.writeFileSync(pmkTmp.sentinelPath(world, 'hold'), '');
    fs.writeFileSync(pmkTmp.sentinelPath(world, 'release-count'), '0\n');

    const n1 = await pmkTmp.submit(world, wt, 'n1');
    await pmkTmp.waitUntil(() => pmkTmp.gateCount(world) >= 1, 60000, 'the first gate to start');
    const n2 = await pmkTmp.submit(world, wt, 'n2');
    const n3 = await pmkTmp.submit(world, wt, 'n3');
    assert.deepStrictEqual(pmkTmp.queueOrder(world), [n1.jobId, n2.jobId, n3.jobId]);

    const bumped = await pmkTmp.submit(world, wt, 'n3', ['--priority', 'high', '--reason', 'r']);
    assert.strictEqual(bumped.jobId, n3.jobId, 'the idempotent submit returns the SAME job');
    assert.strictEqual(bumped.position, 2, 'the bump moved it ahead of an earlier normal job');
    assert.deepStrictEqual(pmkTmp.queueOrder(world), [n1.jobId, n3.jobId, n2.jobId]);

    const job = pmkTmp.jobById(world, n3.jobId);
    assert.strictEqual(job.priority, 'high');
    assert.strictEqual(job.priorityHistory.length, 1);
    const entry = job.priorityHistory[0];
    assert.strictEqual(entry.from, 'normal');
    assert.strictEqual(entry.to, 'high');
    assert.strictEqual(entry.via, 'submit');
    assert.strictEqual(entry.reason, 'r');
    assert.strictEqual(typeof entry.at, 'string');
    assert.deepStrictEqual(Object.keys(entry.by).sort(), ['cwd', 'pid', 'session']);

    // Exactly ONE metrics line, and it carries priorityFrom/priorityTo rather than from/to.
    const priorityMetrics = pmkTmp.metricLines(world).filter((line) => line.event === 'priority');
    assert.strictEqual(priorityMetrics.length, 1);
    assert.strictEqual(priorityMetrics[0].jobId, n3.jobId);
    assert.strictEqual(priorityMetrics[0].priorityFrom, 'normal');
    assert.strictEqual(priorityMetrics[0].priorityTo, 'high');
    assert.strictEqual(priorityMetrics[0].reason, 'r');
    assert.ok(!('from' in priorityMetrics[0]) && !('to' in priorityMetrics[0]), 'a state-transition reader must skip this line');

    // A re-submit WITHOUT --priority keeps the level it already has — and, because the payload
    // reports the level the job HOLDS (never the parsed flag's `normal` default), the caller is told
    // `high` rather than the default it never asked for.
    const again = await pmkTmp.submit(world, wt, 'n3');
    assert.strictEqual(again.jobId, n3.jobId);
    assert.strictEqual(again.priority, 'high', 'a plain re-submit reports the job\'s actual level');
    assert.strictEqual(pmkTmp.jobById(world, n3.jobId).priority, 'high');
    assert.strictEqual(pmkTmp.jobById(world, n3.jobId).priorityHistory.length, 1, 'a no-op writes no history');

    // The human line carries the same level in its `[level]` tag.
    const humanAgain = await pmkTmp.landAsync(world, wt.n3, ['submit']);
    assert.strictEqual(humanAgain.code, 0, humanAgain.err);
    assert.match(humanAgain.out, /\[high\]/, `a plain re-submit's line must tag high: ${humanAgain.out}`);

    pmkTmp.releaseGates(world);
    await pmkTmp.waitAllTerminal(world);
    await pmkTmp.waitNoRunner(world);
  });
});

// --- --------------------------------------------------------------------------------------

S.describe('land priority demotes, no-ops, and refuses a terminal job', () => {
  S.test('normal on a high job moves it behind older normals; the same level is changed:false; terminal is exit 1', async () => {
    const world = pmkTmp.mkWorld();
    const wt = pmkTmp.addJobs(world, ['n1', 'n2', 'h1']);
    fs.writeFileSync(pmkTmp.sentinelPath(world, 'hold'), '');
    fs.writeFileSync(pmkTmp.sentinelPath(world, 'release-count'), '0\n');

    const n1 = await pmkTmp.submit(world, wt, 'n1');
    await pmkTmp.waitUntil(() => pmkTmp.gateCount(world) >= 1, 60000, 'the first gate to start');
    const n2 = await pmkTmp.submit(world, wt, 'n2');
    const h1 = await pmkTmp.submit(world, wt, 'h1', ['--priority', 'high', '--reason', 'x']);
    assert.deepStrictEqual(pmkTmp.queueOrder(world), [n1.jobId, h1.jobId, n2.jobId]);

    const demoted = pmkTmp.payloadOf(pmkTmp.landSync(world, wt.h1, ['priority', h1.jobId, 'normal', '--json']));
    assert.strictEqual(demoted.changed, true);
    assert.strictEqual(demoted.priority, 'normal');
    assert.strictEqual(demoted.position, 3, 'behind the earlier normal job');
    assert.deepStrictEqual(pmkTmp.queueOrder(world), [n1.jobId, n2.jobId, h1.jobId]);

    const history = pmkTmp.jobById(world, h1.jobId).priorityHistory;
    assert.strictEqual(history.length, 2, 'the demotion is one more entry than the submit wrote');
    assert.deepStrictEqual({ from: history[1].from, to: history[1].to, via: history[1].via }, { from: 'high', to: 'normal', via: 'priority' });
    const metricsBefore = pmkTmp.metricLines(world).filter((line) => line.event === 'priority').length;

    // The same level again: `changed:false`, no history, no metric.
    const human = pmkTmp.landSync(world, wt.h1, ['priority', h1.jobId, 'normal']);
    assert.strictEqual(human.status, 0);
    assert.strictEqual(human.stdout.trim(), `job ${h1.jobId} already normal`);
    assert.strictEqual(pmkTmp.jobById(world, h1.jobId).priorityHistory.length, 2, 'a no-op adds no history');
    assert.strictEqual(pmkTmp.metricLines(world).filter((line) => line.event === 'priority').length, metricsBefore, 'a no-op adds no metric');

    pmkTmp.releaseGates(world);
    await pmkTmp.waitAllTerminal(world);
    await pmkTmp.waitNoRunner(world);

    const terminal = pmkTmp.landSync(world, world.repo, ['priority', n1.jobId, 'high', '--reason', 'y']);
    assert.strictEqual(terminal.status, 1);
    assert.match(terminal.stderr, /job_terminal/);
  });
});

// --- --------------------------------------------------------------------------------------

S.describe('takeNextJob heals a hand-written order', () => {
  S.test('an unsorted queue.json takes the highest-ranked oldest queued job and rewrites order sorted', () => {
    const world = pmkTmp.mkWorld();
    const jobsDir = path.join(pmkTmp.landingDir(world), 'jobs');
    fs.mkdirSync(jobsDir, { recursive: true });
    const mkJob = (id, priority, state) => ({
      contract: 1,
      id,
      branch: id,
      tip: world.base,
      title: id,
      submittedBy: { session: null, pid: 1, cwd: world.repo },
      state,
      priority,
      priorityHistory: [],
      preemptions: 0,
      timestamps: { queued: '2026-10-01T00:00:00.000Z' },
    });
    // Arrival order (id ascending) is a, b, c; the hand edit scrambled it.
    fs.writeFileSync(path.join(jobsDir, 'a.json'), JSON.stringify(mkJob('a', 'normal', 'queued')));
    fs.writeFileSync(path.join(jobsDir, 'b.json'), JSON.stringify(mkJob('b', 'high', 'queued')));
    fs.writeFileSync(path.join(jobsDir, 'c.json'), JSON.stringify(mkJob('c', 'normal', 'queued')));
    fs.writeFileSync(path.join(pmkTmp.landingDir(world), 'queue.json'), `${JSON.stringify({ contract: 1, order: ['c', 'b', 'a'] })}\n`);

    const taken = S.queue.takeNextJob(pmkTmp.landingDir(world));
    assert.strictEqual(taken.id, 'b', 'the highest-ranked queued job wins, not the file order');
    assert.strictEqual(taken.state, 'in_progress');
    assert.deepStrictEqual(pmkTmp.queueOrder(world), ['b', 'a', 'c']);
    assert.deepStrictEqual(Object.keys(JSON.parse(fs.readFileSync(path.join(pmkTmp.landingDir(world), 'queue.json'), 'utf8'))).sort(), ['contract', 'order']);
  });
});

// --- --------------------------------------------------------------------------------------

S.describe('contract compatibility', () => {
  S.test('new fields read under contract 1, and a job without them reads as normal', () => {
    const world = pmkTmp.mkWorld();
    const jobsDir = path.join(pmkTmp.landingDir(world), 'jobs');
    fs.mkdirSync(jobsDir, { recursive: true });
    const withFields = {
      contract: 1,
      id: 'new-job',
      branch: 'b',
      tip: world.base,
      title: 'new',
      state: 'queued',
      priority: 'urgent',
      priorityHistory: [{ from: 'normal', to: 'urgent', reason: 'r', via: 'priority', at: '2026-10-01T00:00:00.000Z', by: { session: null, pid: 1, cwd: '/x' } }],
      preemptions: 0,
    };
    const legacy = { contract: 1, id: 'old-job', branch: 'b', tip: world.base, title: 'old', state: 'queued' };
    fs.writeFileSync(path.join(jobsDir, 'new-job.json'), JSON.stringify(withFields));
    fs.writeFileSync(path.join(jobsDir, 'old-job.json'), JSON.stringify(legacy));

    assert.strictEqual(S.state.CONTRACT, 1, 'the state contract must not move');
    const read = S.queue.readJob(pmkTmp.landingDir(world), 'new-job');
    assert.strictEqual(read.priority, 'urgent');
    assert.strictEqual(read.priorityHistory.length, 1);
    assert.strictEqual(S.queue.priorityOf(read), 'urgent');
    assert.strictEqual(S.queue.priorityRank(read), 2);

    const old = S.queue.readJob(pmkTmp.landingDir(world), 'old-job');
    assert.strictEqual(S.queue.priorityOf(old), 'normal');
    const summary = S.queue.jobSummary(old);
    assert.strictEqual(summary.priority, 'normal');
    assert.strictEqual(summary.priorityReason, null);
    assert.strictEqual(summary.preemptions, 0);
    assert.strictEqual(summary.stopRequest, null);
    // The new fields are additive: every field the old reader knew is still there.
    for (const key of ['id', 'branch', 'tip', 'title', 'state', 'reason', 'verdict', 'submittedBy', 'timestamps', 'gateLog']) {
      assert.ok(key in summary, `jobSummary lost ${key}`);
    }
  });
});

// --- --------------------------------------------------------------------------------

S.describe('the doctor line measures the revisit trigger', () => {
  S.test('a normal job that waited > 180 min behind a higher-ranked start is counted', () => {
    const world = pmkTmp.mkWorld();
    const jobsDir = path.join(pmkTmp.landingDir(world), 'jobs');
    fs.mkdirSync(jobsDir, { recursive: true });
    const now = Date.now();
    const iso = (ms) => new Date(ms).toISOString();
    const write = (id, priority, queuedMs, startedMs) => {
      fs.writeFileSync(path.join(jobsDir, `${id}.json`), JSON.stringify({
        contract: 1,
        id,
        branch: id,
        tip: world.base,
        title: id,
        state: startedMs === null ? 'queued' : 'landed',
        priority,
        priorityHistory: [],
        preemptions: 0,
        timestamps: startedMs === null
          ? { queued: iso(queuedMs) }
          : { queued: iso(queuedMs), started: iso(startedMs) },
      }));
    };
    const HOUR = 60 * 60 * 1000;
    // starved: 4 h wait, and a higher-ranked job started inside the window.
    write('starved', 'normal', now - 6 * HOUR, now - 2 * HOUR);
    write('bumped', 'high', now - 5 * HOUR, now - 3 * HOUR);
    // waited 4 h, but nothing higher-ranked ran inside ITS window ([now-12h, now-8h]).
    write('quiet', 'normal', now - 12 * HOUR, now - 8 * HOUR);
    // a short wait is not starvation, even with a higher-ranked job overtaking it.
    write('quick', 'normal', now - 3 * HOUR, now - 3 * HOUR + 2 * 60 * 1000);
    write('quick-higher', 'urgent', now - 3 * HOUR, now - 3 * HOUR + 60 * 1000);

    assert.strictEqual(S.queue.priorityStarvationCount(pmkTmp.landingDir(world)), 1);
    // The window is a parameter, not a constant: 15 days of history does not resurrect anything and
    // a 6 h threshold still counts the 4 h wait.
    assert.strictEqual(S.queue.priorityStarvationCount(pmkTmp.landingDir(world), { days: 1, thresholdMinutes: 60 }), 1);
  });

  S.test('land doctor prints the line and stays exit 0', () => {
    const world = pmkTmp.mkWorld();
    const result = pmkTmp.landSync(world, world.repo, ['doctor']);
    assert.strictEqual(result.status, 0, result.stderr);
    assert.match(result.stdout, /^priority: 0 normal job\(s\) waited > 180 min behind a higher-ranked job \(14 days\)$/m);
  });
});

// --- "concurrent bump storm" ----------------------------------------------------------------

S.describe('meta-test — concurrent bump storm', () => {
  S.test('20 bumpers against a draining queue keep history and metrics in step and the take order honest', async () => {
    const world = pmkTmp.mkWorld();
    const COUNT = 10;
    const names = [];
    for (let index = 1; index <= COUNT; index += 1) names.push(`j${String(index).padStart(2, '0')}`);
    const wt = pmkTmp.addJobs(world, names);

    // Hold every gate so the runner cannot finish before the bumpers are in flight; the gates
    // themselves still `exit 0`.
    fs.writeFileSync(pmkTmp.sentinelPath(world, 'hold'), '');
    fs.writeFileSync(pmkTmp.sentinelPath(world, 'release-count'), '0\n');

    const samples = [];
    const sampler = setInterval(() => {
      try {
        samples.push(pmkTmp.queueOrder(world));
      } catch (error) {
        /* expected: the first sample can land before queue.json exists */
      }
    }, 50);
    sampler.unref();

    let firstPayload = null;
    for (const name of names) {
      // eslint-disable-next-line no-await-in-loop
      const payload = await pmkTmp.submit(world, wt, name);
      if (!firstPayload) firstPayload = payload;
    }
    assert.strictEqual(pmkTmp.jobs(world).length, COUNT);

    // 20 children, random job, random level, all at once — while the runner is blocked in gate 1.
    const bumpers = [];
    for (let index = 0; index < 20; index += 1) {
      const target = pmkTmp.jobs(world)[index % COUNT].id;
      const level = S.queue.PRIORITIES[index % S.queue.PRIORITIES.length];
      const args = ['priority', target, level];
      if (level !== 'normal') args.push('--reason', `storm ${index}`);
      bumpers.push(pmkTmp.landAsync(world, world.repo, args));
    }
    await pmkTmp.delay(500);
    pmkTmp.releaseGates(world);
    const results = await Promise.all(bumpers);
    for (const result of results) {
      assert.ok(result.code === 0 || result.code === 1, `a bumper must not crash: code=${result.code} err=${result.err}`);
    }

    const all = await pmkTmp.waitAllTerminal(world);
    clearInterval(sampler);
    await pmkTmp.waitNoRunner(world);
    assert.strictEqual(all.length, COUNT);

    // Every job reached a terminal state exactly once.
    const metrics = pmkTmp.metricLines(world);
    for (const job of all) {
      const terminalCount = metrics.filter((line) => line.jobId === job.id && S.TERMINAL.includes(line.to)).length;
      assert.strictEqual(terminalCount, 1, `${job.id} must have exactly one terminal transition`);
      // Each recorded history entry has exactly one metrics line, and vice versa.
      const priorityCount = metrics.filter((line) => line.event === 'priority' && line.jobId === job.id).length;
      assert.strictEqual(priorityCount, (job.priorityHistory || []).length, `${job.id}: history and metrics must match`);
    }

    // The order was never seen with a duplicate id, or naming a job that never existed.
    const known = new Set(all.map((job) => job.id));
    assert.ok(samples.length > 0, 'the sampler observed the queue at least once');
    for (const sample of samples) {
      assert.strictEqual(new Set(sample).size, sample.length, `duplicate id in ${JSON.stringify(sample)}`);
      for (const id of sample) assert.ok(known.has(id), `${id} is not a job of this queue`);
    }

    // "the drain order respects the final rank at each take". The runner takes the head of the
    // sorted queue, so at the instant job J was taken, every job K that was already queued either
    // ranked below J or (same rank) arrived after it. Both the queue and the take times are recorded;
    // a bump at the very same millisecond as the take is left out of the comparison rather than
    // guessed at.
    const takeTime = {};
    for (const line of metrics.filter((entry) => entry.to === 'in_progress')) takeTime[line.jobId] = Date.parse(line.at);
    const rankAt = (job, at) => {
      let level = 'normal';
      for (const entry of job.priorityHistory || []) {
        const when = Date.parse(entry.at);
        if (Number.isFinite(when) && when < at) level = entry.to;
      }
      return S.queue.PRIORITIES.indexOf(level);
    };
    for (const job of all) {
      const takenAt = takeTime[job.id];
      if (!Number.isFinite(takenAt)) continue;
      const queuedAt = Date.parse(job.timestamps.queued);
      const rankJ = rankAt(job, takenAt);
      for (const other of all) {
        if (other.id === job.id) continue;
        const otherQueued = Date.parse(other.timestamps.queued);
        const otherTaken = takeTime[other.id];
        const wasQueuedAtTake = otherQueued < takenAt && !(Number.isFinite(otherTaken) && otherTaken <= takenAt);
        if (!wasQueuedAtTake) continue;
        const rankK = rankAt(other, takenAt);
        const ahead = rankK < rankJ || (rankK === rankJ && other.id > job.id);
        assert.ok(ahead, `${job.id} was taken at ${takenAt} ahead of ${other.id} (rank ${rankK} vs ${rankJ})`);
      }
    }
  });
});

// --- "Cancel regression" ------------------------------------------------------
//
// `land cancel --force` on an `in_progress` job wrote a terminal state and returned, while the
// gate kept running — and on PASS the job was landed anyway. The gate here is a REAL `sleep 30`
// (never the sentinel's poll loop), so the runner has a genuine process group it must kill, and the
// gate records its own `ps -o pgid= $$` so the test can prove the WHOLE group is gone with
// `kill(-pgid, 0)` throwing ESRCH — not just `/bin/sh`.

// The gate: records the process group it runs in, then blocks for real and exits 0 (a PASS).
S.STOP_GATE = [
  '#!/bin/sh',
  'set -u',
  'dir=${LAND_SENTINEL_DIR:?stop-gate: LAND_SENTINEL_DIR is required}',
  'mkdir -p "$dir"',
  'printf "%s\\n" "$$" >> "$dir/gate-pids.txt"',
  'printf "%s\\n" "$(ps -o pgid= $$ | tr -d " ")" > "$dir/gate-pgid"',
  'printf "started job=%s train=%s\\n" "$LAND_JOB" "$LAND_TRAIN" >> "$dir/stop-gate.log"',
  'sleep 30',
  'printf "finished\\n" >> "$dir/stop-gate.log"',
  'exit 0',
].join('\n');

S.describe('cancel --force stops a running gate and never lands', () => {
  S.test('cancel during a passing gate ends canceled (reason stopped), kills the group, leaves no verdict', async () => {
    const world = pmkTmp.mkStopWorld();
    pmkTmp.makeBranch(world.repo, 'b1', { 'b1.txt': 'b1\n' });
    const wt1 = pmkTmp.addWorktree(world.repo, path.join(world.dir, 'wt-b1'), 'b1');

    const submit = await pmkTmp.landAsync(world, wt1, ['submit', '--json']);
    assert.strictEqual(submit.code, 0, submit.err);
    const jobId = pmkTmp.payloadOf(submit).jobId;

    // The gate is genuinely running — it has recorded its own process group — before we cancel.
    await pmkTmp.waitUntil(() => pmkTmp.readSentinel(world, 'gate-pgid').trim() !== '', 60000, 'the gate to start');
    const pgid = Number(pmkTmp.readSentinel(world, 'gate-pgid').trim());
    assert.ok(Number.isFinite(pgid) && pgid > 0, `the gate recorded its pgid, got ${JSON.stringify(pmkTmp.readSentinel(world, 'gate-pgid'))}`);

    // Exit 0 is the time bound: the verb waits at most CANCEL_WAIT_MS for the runner to settle the
    // job and exits 75 when it has not, so no wall-clock assertion is needed here.
    const cancel = await pmkTmp.landAsync(world, wt1, ['cancel', jobId, '--force']);
    assert.strictEqual(cancel.code, 0, `cancel must exit 0, got ${cancel.code}: ${cancel.out} ${cancel.err}`);
    assert.match(cancel.out, new RegExp(`job ${jobId} canceled`));

    const job = pmkTmp.jobById(world, jobId);
    assert.strictEqual(job.state, 'canceled', `the job must be canceled, not ${job.state}`);
    assert.strictEqual(job.reason, 'stopped');
    assert.strictEqual(pmkTmp.runOk(world.repo, ['rev-parse', 'main']).trim(), world.base, 'the target ref never moved');

    // The whole gate process group is gone ...
    await pmkTmp.waitUntil(() => !pmkTmp.groupAlive(pgid), 25000, `gate process group ${pgid} to be killed`);
    assert.strictEqual(pmkTmp.groupAlive(pgid), false, 'the whole process group was signalled, not just /bin/sh');
    // ... the train worktree is removed ...
    await pmkTmp.waitUntil(
      () => !fs.existsSync(path.join(world.repo, '.worktrees', `land-${jobId}`)),
      15000,
      'the train worktree to be removed',
    );
    // ... and no verdict was recorded for the train tree (a stopped gate is not a verdict).
    const tree = pmkTmp.jobById(world, jobId).tree;
    assert.ok(tree, 'the job record carries the train tree it gated');
    assert.strictEqual(fs.existsSync(S.gate.verdictFile(pmkTmp.landingDir(world), tree)), false, 'a stopped gate records no verdict');
  });
});

S.describe('a live runner without the stop capability is refused', () => {
  S.test('cancel --force exits 1 runner_cannot_stop and leaves the job untouched', () => {
    const world = pmkTmp.mkStopWorld();
    const id = 'aaa0000001caps';
    const rootDir = pmkTmp.writeHeldJob(world, id);
    // Live (this test process is the pid) but WITHOUT `caps`: a runner that predates the stop
    // primitive and would land the job anyway.
    pmkTmp.writeLease(world, {
      contract: 1,
      pid: process.pid,
      startedAt: S.queue.nowIso(),
      heartbeatAt: S.queue.nowIso(),
      token: 'old-runner-token',
      jobId: id,
      host: os.hostname(),
    });

    const result = pmkTmp.landSync(world, world.repo, ['cancel', id, '--force']);
    assert.strictEqual(result.status, 1, `expected exit 1, got ${result.status}: out=${result.stdout} err=${result.stderr}`);
    assert.match(result.stderr, /runner_cannot_stop/);

    const after = S.queue.readJob(rootDir, id);
    assert.strictEqual(after.state, 'in_progress', 'a refused cancel never writes a state');
    assert.strictEqual(after.stopRequest, null, 'a refused cancel writes no stop request');
  });
});

S.describe('a dead lease cancels the job directly', () => {
  S.test('cancel --force finishes canceled immediately when no runner is alive', () => {
    const world = pmkTmp.mkStopWorld();
    const id = 'aaa0000002dead';
    const rootDir = pmkTmp.writeHeldJob(world, id);
    pmkTmp.writeLease(world, {
      contract: 1,
      pid: pmkTmp.reapedPid(),
      startedAt: S.queue.nowIso(),
      heartbeatAt: S.queue.nowIso(),
      token: 'dead-runner-token',
      jobId: id,
      host: os.hostname(),
    });

    const result = pmkTmp.landSync(world, world.repo, ['cancel', id, '--force']);
    assert.strictEqual(result.status, 0, `expected exit 0, got ${result.status}: out=${result.stdout} err=${result.stderr}`);
    assert.match(result.stdout, new RegExp(`job ${id} canceled`));

    const after = S.queue.readJob(rootDir, id);
    assert.strictEqual(after.state, 'canceled');
  });
});

// --- A cancel reaches a running regenerate entry ------------------------------------------

// The regenerate entry: records that it started, then blocks for real.
S.REGEN_SLEEP = [
  '#!/bin/sh',
  'set -u',
  'dir=${LAND_SENTINEL_DIR:?regen: LAND_SENTINEL_DIR is required}',
  'mkdir -p "$dir"',
  'printf "%s\\n" "$$" >> "$dir/gate-pids.txt"',
  'printf "started\\n" >> "$dir/regen.log"',
  'sleep 30',
  'printf "regenerated\\n" > gen/INDEX.txt',
].join('\n');

S.describe('a cancel stops a running regenerate entry', () => {
  S.test('a cancel while the regenerate entry sleeps ends the job canceled', async () => {
    const world = pmkTmp.mkStopWorld({ regenerate: S.REGEN_SLEEP });
    // The conflict the regenerate entry owns: the branch and `main` both change gen/INDEX.txt.
    pmkTmp.makeBranch(world.repo, 'regen', { 'gen/INDEX.txt': 'branch-value\n' }, 'regen: branch value');
    const wt = pmkTmp.addWorktree(world.repo, path.join(world.dir, 'wt-regen'), 'regen');
    // `main` moves forward here, and THAT is the tip the cancel must leave untouched.
    const mainTip = pmkTmp.commitFile(world.repo, 'gen/INDEX.txt', 'main-value\n', 'main: main value');

    const submit = await pmkTmp.landAsync(world, wt, ['submit', '--json']);
    assert.strictEqual(submit.code, 0, submit.err);
    const jobId = pmkTmp.payloadOf(submit).jobId;

    await pmkTmp.waitUntil(() => pmkTmp.readSentinel(world, 'regen.log').includes('started'), 60000, 'the regenerate entry to start');

    const cancel = await pmkTmp.landAsync(world, wt, ['cancel', jobId, '--force']);
    assert.strictEqual(cancel.code, 0, `cancel must exit 0, got ${cancel.code}: ${cancel.err}`);
    assert.match(cancel.out, new RegExp(`job ${jobId} canceled`));

    const job = pmkTmp.jobById(world, jobId);
    assert.strictEqual(job.state, 'canceled', `the job must be canceled, not ${job.state}`);
    assert.strictEqual(job.reason, 'stopped');
    assert.strictEqual(pmkTmp.runOk(world.repo, ['rev-parse', 'main']).trim(), mainTip, 'the target ref never moved');
  });
});

// --- Urgent preemption ---------------------
//
// Preemption needs a REAL blocked gate: the runner reads the job's stop request on its 10 s
// heartbeat, so a preempt test has to hold a gate open long enough for a tick to land. The
// gate below records its own process group — the witness that the WHOLE group was signalled —
// and then blocks until the test writes `release`, so nothing here sleeps on a wall clock it cannot
// watch.

S.PREEMPT_GATE = [
  '#!/bin/sh',
  'set -u',
  'dir=${LAND_SENTINEL_DIR:?preempt-gate: LAND_SENTINEL_DIR is required}',
  'mkdir -p "$dir"',
  'n=$(cat "$dir/gate-count" 2>/dev/null || echo 0)',
  'case "$n" in "" | *[!0-9]*) n=0 ;; esac',
  'n=$((n + 1))',
  'printf "%s\\n" "$n" > "$dir/gate-count"',
  'printf "%s\\n" "$$" >> "$dir/gate-pids.txt"',
  'printf "%s\\n" "$(ps -o pgid= $$ | tr -d " ")" >> "$dir/gate-pgids.txt"',
  'printf "job=%s gate=%s\\n" "$LAND_JOB" "$n" >> "$dir/gates.log"',
  'i=0',
  'while [ ! -e "$dir/release" ]; do i=$((i + 1)); [ "$i" -gt 2400 ] && break; sleep 0.05; done',
  'printf "done job=%s\\n" "$LAND_JOB" >> "$dir/gates.log"',
  'exit 0',
].join('\n');

S.describe('urgent stops a running lower-priority gate, once', () => {
  // The one scenario both cases drive. A wins the lease and its gate blocks; an urgent U is then
  // submitted, which writes A's stop request and makes the runner kill A's gate process group. Every
  // assertion up to the release is about the STOP itself and is identical either way — the window only
  // decides how many trains the remaining work costs (see the two cases below).
  async function preemptScenario(env = {}) {
    const world = pmkTmp.mkPreemptWorld();
    pmkTmp.makeBranch(world.repo, 'a1', { 'a1.txt': 'a1\n' });
    pmkTmp.makeBranch(world.repo, 'u1', { 'u1.txt': 'u1\n' });
    const wtA = pmkTmp.addWorktree(world.repo, path.join(world.dir, 'wt-a1'), 'a1');
    const wtU = pmkTmp.addWorktree(world.repo, path.join(world.dir, 'wt-u1'), 'u1');

    // A wins the lease and its gate blocks, so the queue is observable while A is genuinely running.
    const a = await pmkTmp.landAsync(world, wtA, ['submit', '--json'], env);
    assert.strictEqual(a.code, 0, a.err);
    const aId = pmkTmp.payloadOf(a).jobId;
    await pmkTmp.waitUntil(() => pmkTmp.jobById(world, aId).state === 'in_progress', 60000, 'A to start');
    const aPgid = await pmkTmp.waitUntil(() => pmkTmp.gatePgids(world)[0] || null, 60000, "A's gate to record its process group");
    assert.ok(Number.isFinite(aPgid) && aPgid > 0, `A's gate recorded its pgid, got ${JSON.stringify(pmkTmp.readSentinel(world, 'gate-pgids'))}`);

    // The human line of the fresh urgent submit names the job it is stopping.
    const u = await pmkTmp.landAsync(world, wtU, ['submit', '--priority', 'urgent', '--reason', 'red target'], env);
    assert.strictEqual(u.code, 0, u.err);
    const line = u.out.split('\n').map((value) => value.trim()).filter(Boolean).pop();
    assert.match(line, /^job [0-9a-z]+ queued at position \d+ of \d+ \[urgent\] \(runner: other\)/, line);
    assert.ok(line.endsWith(`; stopping job ${aId}`), `the submit line must name the stopped job: ${line}`);
    const uId = line.split(' ')[1];

    // Within 25 s A is back in the queue with its preemption recorded, and U is the runner's job.
    const requeued = await pmkTmp.waitUntil(() => {
      const job = pmkTmp.jobById(world, aId);
      return job && job.state === 'queued' ? job : null;
    }, 25000, 'A to be requeued by the preempt');
    assert.strictEqual(requeued.preemptions, 1);
    assert.deepStrictEqual(Object.keys(requeued.preemptedBy).sort(), ['at', 'jobId']);
    assert.strictEqual(requeued.preemptedBy.jobId, uId);
    assert.ok(!requeued.stopRequest, 'the request is consumed by the requeue');
    await pmkTmp.waitUntil(() => pmkTmp.jobById(world, uId).state === 'in_progress', 60000, 'U to start');
    assert.deepStrictEqual(pmkTmp.queueOrder(world), [uId, aId], 'U is the head, A waits at its own level');

    // The whole gate process group of the stopped run is gone.
    await pmkTmp.waitUntil(() => !pmkTmp.groupAlive(aPgid), 25000, `A's gate process group ${aPgid} to be killed`);
    assert.strictEqual(pmkTmp.groupAlive(aPgid), false, 'the whole process group was signalled, not just /bin/sh');

    // Everything after this passes immediately.
    fs.writeFileSync(pmkTmp.sentinelPath(world, 'release'), '');
    const all = await pmkTmp.waitAllTerminal(world);
    await pmkTmp.waitNoRunner(world);
    assert.strictEqual(all.length, 2);
    assert.strictEqual(pmkTmp.jobById(world, uId).state, 'landed');
    assert.strictEqual(pmkTmp.jobById(world, aId).state, 'landed');

    // Exactly one metrics line records the transition, in the `runner_reaped` shape.
    const preempted = pmkTmp.metricLines(world).filter((entry) => entry.jobId === aId && entry.from === 'in_progress' && entry.to === 'queued');
    assert.strictEqual(preempted.length, 1, JSON.stringify(pmkTmp.metricLines(world).filter((entry) => entry.jobId === aId)));
    assert.strictEqual(preempted[0].reason, 'preempted');
    assert.strictEqual(preempted[0].seconds, null);
    assert.strictEqual(preempted[0].gateSeconds, null);

    return { world, aId, uId, gates: pmkTmp.readSentinel(world, 'gates.log').split('\n').filter(Boolean) };
  }

  S.test('A’s first gate is preempted, and the pair lands: the window fills, so one gate lands both', async () => {
    const { world, aId, uId, gates } = await preemptScenario();

    // (fill): A is requeued while U is the runnable head, so `effectiveWindow` fills the next
    // train to the two of them and ONE gate covers both. The OUTCOME is the point: A's own
    // run was killed mid-gate (its one `job=<A>` line was never released — no `done` row), and both jobs
    // still land, with the urgent one no later than the job it stopped.
    const aRuns = gates.filter((entry) => entry.startsWith(`job=${aId} `));
    assert.strictEqual(aRuns.length, 1, `A is gated once, as half of the pair — saw ${JSON.stringify(gates)}`);
    assert.ok(!gates.includes(`done job=${aId}`), 'the preempted run never reached its own `done` row');
    const uLanded = Date.parse(pmkTmp.jobById(world, uId).timestamps.landed);
    const aLanded = Date.parse(pmkTmp.jobById(world, aId).timestamps.landed);
    assert.ok(Number.isFinite(uLanded) && Number.isFinite(aLanded), 'both jobs record a landing time');
    assert.ok(
      uLanded <= aLanded,
      `the urgent job must land no later than the job it stopped (U ${new Date(uLanded).toISOString()}, A ${new Date(aLanded).toISOString()})`);
  });

  S.test('LAND_FILL_WINDOW=0 (the pre-fill window) keeps the old shape: A is gated twice', async () => {
    const { world, aId, uId, gates } = await preemptScenario({ LAND_FILL_WINDOW: '0' });

    // Without the fill the next train is the persisted window (1 here): U is taken alone and A runs
    // again afterwards, so A is gated twice — once before the preempt and once after it.
    const aRuns = gates.filter((entry) => entry.startsWith(`job=${aId} `));
    assert.strictEqual(aRuns.length, 2, `A must have been gated twice, saw ${JSON.stringify(aRuns)}`);
    assert.ok(gates.includes(`done job=${aId}`), 'its second run finished normally');
    const uLanded = Date.parse(pmkTmp.jobById(world, uId).timestamps.landed);
    const aLanded = Date.parse(pmkTmp.jobById(world, aId).timestamps.landed);
    assert.ok(uLanded <= aLanded, 'and the urgent job still landed no later than A');
  });
});

S.describe('a job is preempted at most once', () => {
  S.test('a second urgent while A gates again reports already_preempted and stops nothing', async () => {
    const world = pmkTmp.mkPreemptWorld();
    const runId = '0000000001run';
    const aId = '0000000002aa2';
    // A is gating AGAIN: its first run was already preempted once, so no second one is allowed.
    pmkTmp.writeJobFile(world, pmkTmp.heldJob(world, runId, { preemptions: 1, preemptedBy: { jobId: 'earlier-job', at: S.queue.nowIso() } }));
    pmkTmp.writeJobFile(world, pmkTmp.heldJob(world, aId, { state: 'queued' }));
    S.queue.writeQueue(pmkTmp.landingDir(world), [runId, aId]);
    pmkTmp.writeLiveLease(world, { jobId: runId, caps: ['stop'] });
    pmkTmp.makeBranch(world.repo, 'u2', { 'u2.txt': 'u2\n' });
    const wtU = pmkTmp.addWorktree(world.repo, path.join(world.dir, 'wt-u2'), 'u2');

    const u2 = await pmkTmp.landAsync(world, wtU, ['submit', '--json', '--priority', 'urgent', '--reason', 'again']);
    assert.strictEqual(u2.code, 0, u2.err);
    const payload = pmkTmp.payloadOf(u2);
    assert.strictEqual(payload.preempt, 'already_preempted');
    assert.strictEqual(payload.position, 2, 'U2 is next, behind the running job');

    const running = pmkTmp.jobById(world, runId);
    assert.strictEqual(running.state, 'in_progress', 'a refused preempt never touches the running job');
    assert.ok(!running.stopRequest, 'no stop request is written for a second preemption');
    assert.strictEqual(running.preemptions, 1, 'the count that refuses it is the one it already has');
    assert.deepStrictEqual(pmkTmp.queueOrder(world), [runId, payload.jobId, aId], 'U2 is next; the already-preempted job keeps its place');
  });
});

S.describe('urgent never stops urgent', () => {
  S.test('an urgent submit while an urgent job gates reports not_lower', async () => {
    const world = pmkTmp.mkPreemptWorld();
    const runId = '0000000003urg';
    pmkTmp.writeJobFile(world, pmkTmp.heldJob(world, runId, { priority: 'urgent' }));
    S.queue.writeQueue(pmkTmp.landingDir(world), [runId]);
    pmkTmp.writeLiveLease(world, { jobId: runId, caps: ['stop'] });
    pmkTmp.makeBranch(world.repo, 'u3', { 'u3.txt': 'u3\n' });
    const wtU = pmkTmp.addWorktree(world.repo, path.join(world.dir, 'wt-u3'), 'u3');

    const result = await pmkTmp.landAsync(world, wtU, ['submit', '--json', '--priority', 'urgent', '--reason', 'same level']);
    assert.strictEqual(result.code, 0, result.err);
    assert.strictEqual(pmkTmp.payloadOf(result).preempt, 'not_lower');
    assert.ok(!pmkTmp.jobById(world, runId).stopRequest, 'urgent on urgent writes no request');
  });
});