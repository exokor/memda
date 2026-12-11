'use strict';
// AN INFRASTRUCTURE FAILURE ON THE TRAIN SIDE HOLDS AND RETRIES THE JOB (start
// refunded) AND RAISES ONE CODE RED PER DISTINCT FAULT; IT NEVER FAILS THE MEMBER.
//
// The observed failure: the runner's refresh step ran `node tools/closure-policy-rebind.js`
// and the log said `/bin/sh: 1: node: not found`. Every one of 8 members ended `failed, reason: null`
// and a person resubmitted all of them. The cases below drive the REAL `bin/land.js` process against
// scratch repositories whose committed `.ctm.json` declares a `landing.refresh` entry that cannot run,
// and pin the fix:
//
//   an entry that exits 127 → the job is HELD (`queued`, `inconclusiveAttempts` 1, `retryNotBefore`
//          set) with its start refunded — never `failed`;
//   the same fault on three jobs → exactly ONE `code_red` fix request, reason
//          `infra:refresh_infra`;
//   an entry that exits 1 (a real generator failure) keeps today's behaviour: `refresh_failed`,
//          terminal;
//   a job already at the inconclusive cap → `failed / infra_exhausted`;
//   `LAND_TRAIN_NEVER_BLOCK=0` → today's `failed / reason null`.
//
// Tier: integration, on scratch repositories under os.tmpdir() with the shared sentinel gate — never
// this repository's own suite, never its `.ctm.json`, never a port.

const { test, describe, after, afterEach } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

const { createWorldRegistry } = require('../tests/helpers/landing-world');
const queue = require('../lib/landing/queue');
const fixRequest = require('../lib/landing/fix-request');

const {
  mkWorld, makeBranch, addWorktree, landAsync, landSync, payloadOf, jobs, jobById, landingDir,
  runOk, metricLines, waitUntil, waitNoRunner, killChildren, cleanup,
} = createWorldRegistry();

afterEach(async () => {
  await killChildren();
});

after(async () => {
  await cleanup();
});

// --- the world -----------------------------------------------------------------------------------

// `mkWorld`'s sentinel-gated repository, plus the one thing these cases are about: a committed
// `landing.refresh` entry whose RUN cannot complete. `run` is the whole entry command — `exit 127`
// (command not found), `exit 126` (permission denied), `exit 1` (a generator that ran and failed) —
// and it is the SAME string on every job, which is what makes one fault one fix request.
function mkInfraWorld(run) {
  const world = mkWorld();
  const file = path.join(world.repo, '.ctm.json');
  const config = JSON.parse(fs.readFileSync(file, 'utf8'));
  config.landing.refresh = [{ paths: ['derived.txt'], run }];
  fs.writeFileSync(file, `${JSON.stringify(config, null, 2)}\n`);
  // A consistent base: at `base` the derived file is what the (broken) generator would have written,
  // so nothing here fails for a reason no case is about.
  fs.writeFileSync(path.join(world.repo, 'derived.txt'), 'derived-base\n');
  runOk(world.repo, ['add', '-A']);
  runOk(world.repo, ['commit', '-qm', 'fixture: a refresh entry that cannot run']);
  world.base = runOk(world.repo, ['rev-parse', 'main']).trim();
  return world;
}

// One member on its own branch, ready to be submitted. Sequential submissions keep every train a
// SINGLETON, which is the path this suite owns (a multi-member batch's gate-first is the other lane's).
function member(world, branch) {
  makeBranch(world.repo, branch, { [`${branch}.txt`]: `${branch}\n` }, `${branch}: work`);
  return addWorktree(world.repo, path.join(world.dir, `wt-${branch}`), branch);
}

async function submit(world, wt, env) {
  const result = await landAsync(world, wt, ['submit', '--json'], env);
  assert.strictEqual(result.code, 0, `${result.out}${result.err}`);
  return payloadOf(result).jobId;
}

// A HELD job is `queued` with a wall-clock `retryNotBefore` and no `hold` — `waitTerminal` (which
// settles on a terminal state or a submitter hold) would time out on it, so the hold is what we wait on.
function waitHeld(world, jobId) {
  return waitUntil(() => {
    const job = jobById(world, jobId);
    return job && job.state === 'queued' && Number.isFinite(job.retryNotBefore) && job.inconclusiveAttempts === 1
      ? job
      : null;
  }, 60000, `job ${jobId} to be held INCONCLUSIVE`);
}

function codeRedRecords(world) {
  const dir = fixRequest.fixRequestsDir(landingDir(world));
  let names = [];
  try {
    names = fs.readdirSync(dir).filter((name) => name.endsWith('.json')).sort();
  } catch (error) {
    /* expected: no fix request has been written in this world yet */
    return [];
  }
  return names.map((name) => JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8')));
}

// The switch is restored even if an assertion throws, so one case can never leak it into the next.
async function withEnv(name, value, body) {
  const saved = process.env[name];
  process.env[name] = value;
  try {
    return await body();
  } finally {
    if (saved === undefined) delete process.env[name];
    else process.env[name] = saved;
  }
}

// ==================================================================================================
// A refresh entry that cannot RUN holds the job
// ==================================================================================================

describe('an entry that cannot run holds the job (start refunded), never fails it', () => {
  test('exit 127 → queued, inconclusiveAttempts 1, retryNotBefore set, starts refunded', async () => {
    const world = mkInfraWorld('exit 127');
    const wt = member(world, 'b1');

    const jobId = await submit(world, wt);
    const job = await waitHeld(world, jobId);

    assert.strictEqual(job.state, 'queued', JSON.stringify(job));
    assert.strictEqual(job.reason === null || job.reason === undefined, true, 'a held job carries no failure reason');
    assert.strictEqual(job.inconclusiveAttempts, 1, JSON.stringify(job));
    assert.ok(job.retryNotBefore > Date.now(), 'the hold is a wall-clock one');
    assert.ok(job.retryNotBefore <= Date.now() + queue.INCONCLUSIVE_RETRY_MS + 60000, 'and it is the INCONCLUSIVE hold');
    // The classification reached the record: this is `refresh_infra`, not `refresh_failed`.
    assert.strictEqual(job.error.code, 'refresh_infra', JSON.stringify(job.error));
    // The take spent a start and the hold gives it back — the cap is not charged for a job no
    // gate ever judged.
    assert.strictEqual(job.starts.tip, job.tip);
    assert.strictEqual(job.starts.count, 0, JSON.stringify(job.starts));

    // The target did not move, and the job is still in the queue where its position was.
    assert.strictEqual(runOk(world.repo, ['rev-parse', 'main']).trim(), world.base, 'nothing landed');
    assert.ok(queue.readQueue(landingDir(world)).order.includes(jobId), 'the held job keeps its place');

    // The train-side action is on the metrics stream, with its scope.
    const rows = metricLines(world).filter((line) => line.event === 'never_block');
    assert.strictEqual(rows.length, 1, JSON.stringify(rows));
    assert.strictEqual(rows[0].scope, 'train');
    assert.strictEqual(rows[0].action, 'infra_hold');
    assert.strictEqual(rows[0].code, 'refresh_infra');
  });
});

// ==================================================================================================
// One fault, one code red, however many jobs hit it
// ==================================================================================================

describe('the same fault on three jobs raises exactly ONE code red', () => {
  test('three held jobs → one fix request, reason infra:refresh_infra', async () => {
    const world = mkInfraWorld('exit 127');
    const ids = [];
    // Strictly sequential: each job is HELD (and its runner released the lease) before the next branch
    // exists, so no two are ever drawn together — a multi-member train's gate-first path is the other
    // lane's, and this case is about the singleton. `waitNoRunner` closes the gap a detached runner
    // leaves: a submit that races it is told `runner: 'other'` and its job stays queued.
    for (const branch of ['b1', 'b2', 'b3']) {
      // eslint-disable-next-line no-await-in-loop -- strictly ordered: one member's train at a time
      await waitNoRunner(world);
      const wt = member(world, branch);
      // eslint-disable-next-line no-await-in-loop -- see above
      const id = await submit(world, wt);
      // eslint-disable-next-line no-await-in-loop -- see above
      await waitHeld(world, id);
      ids.push(id);
    }
    for (const id of ids) {
      assert.strictEqual(jobById(world, id).state, 'queued', `${id} is held, not failed`);
    }

    const records = codeRedRecords(world);
    assert.strictEqual(records.length, 1, `exactly one request, got ${JSON.stringify(records.map((r) => r.id))}`);
    assert.strictEqual(records[0].kind, 'code_red');
    assert.strictEqual(records[0].reason, 'infra:refresh_infra');
    assert.strictEqual(records[0].units.length, 1, JSON.stringify(records[0].units));
    assert.strictEqual(records[0].units[0].kind, 'infra');
    assert.strictEqual(records[0].units[0].phase, 'refresh_infra');
    assert.strictEqual(records[0].units[0].file, null);
    assert.strictEqual(records[0].evidence.code, 'refresh_infra');
    assert.strictEqual(records[0].evidence.run, 'exit 127');
    // ...and the write is idempotent: the FIRST job's evidence is what the file holds.
    assert.ok(ids.includes(records[0].evidence.jobId), JSON.stringify(records[0].evidence));
    // One `never_block` row per hold — three actions, one request.
    assert.strictEqual(metricLines(world).filter((line) => line.event === 'never_block').length, 3);

    // A FOURTH job on the same fault adds a hold but no second request.
    await waitNoRunner(world);
    const wt4 = member(world, 'b4');
    await waitHeld(world, await submit(world, wt4));
    assert.strictEqual(codeRedRecords(world).length, 1, 'still exactly one request');
  });
});

// ==================================================================================================
// A generator that RAN and failed keeps today's behaviour
// ==================================================================================================

describe('exit 1 (a real generator failure) is unchanged — refresh_failed, terminal', () => {
  test('the job fails with refresh_failed and raises no code red', async () => {
    const world = mkInfraWorld('exit 1');
    const wt = member(world, 'b1');

    const jobId = await submit(world, wt);
    const job = await waitUntil(() => {
      const candidate = jobById(world, jobId);
      return candidate && candidate.state === 'failed' ? candidate : null;
    }, 60000, `job ${jobId} to fail`);

    assert.strictEqual(job.state, 'failed', JSON.stringify(job));
    assert.strictEqual(job.reason, null, 'today: the terminal write carries no reason');
    assert.strictEqual(job.error.code, 'refresh_failed', JSON.stringify(job.error));
    assert.strictEqual(job.inconclusiveAttempts, undefined, 'nothing was held');
    assert.strictEqual(job.retryNotBefore, undefined);
    assert.deepStrictEqual(codeRedRecords(world), [], 'a real failure is not infrastructure');
    assert.strictEqual(metricLines(world).filter((line) => line.event === 'never_block').length, 0);
  });
});

// ==================================================================================================
// The holds are spent: infra_exhausted, with the code red already out
// ==================================================================================================

describe('a job already at the inconclusive cap fails infra_exhausted', () => {
  test('attempts at the cap → failed/infra_exhausted, never a silent failure', async () => {
    const world = mkInfraWorld('exit 127');
    const tip = makeBranch(world.repo, 'b1', { 'b1.txt': 'b1\n' }, 'b1: work');
    const seeded = queue.enqueue(landingDir(world), {
      contract: 1,
      id: 'job-infra-cap',
      repo: path.join(world.repo, '.git'),
      branch: 'b1',
      tip,
      title: 'b1: work',
      submittedBy: { session: null, pid: process.pid, cwd: world.repo },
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
      // The cap is already spent: the NEXT hold is the one that cannot be taken.
      inconclusiveAttempts: queue.INCONCLUSIVE_MAX_ATTEMPTS,
    });
    assert.ok(seeded, 'the seeded job is enqueued');

    const run = landSync(world, world.repo, ['run', '--once'], {});
    assert.strictEqual(run.status, 0, `${run.stdout}${run.stderr}`);

    const job = jobById(world, 'job-infra-cap');
    assert.strictEqual(job.state, 'failed', JSON.stringify(job));
    assert.strictEqual(job.reason, 'infra_exhausted', JSON.stringify(job));
    assert.strictEqual(job.error.code, 'refresh_infra', JSON.stringify(job.error));
    // The code red is out even though the job finally failed — the fault is the queue's, and it is
    // named once.
    const records = codeRedRecords(world);
    assert.strictEqual(records.length, 1, JSON.stringify(records));
    assert.strictEqual(records[0].reason, 'infra:refresh_infra');
  });
});

// ==================================================================================================
// The switch restores today, byte for byte
// ==================================================================================================

describe('LAND_TRAIN_NEVER_BLOCK=0 restores today\'s failed / reason null', () => {
  test('the same exit 127 world fails the job and holds nothing', async () => {
    await withEnv('LAND_TRAIN_NEVER_BLOCK', '0', async () => {
      const world = mkInfraWorld('exit 127');
      const wt = member(world, 'b1');

      const jobId = await submit(world, wt);
      const job = await waitUntil(() => {
        const candidate = jobById(world, jobId);
        return candidate && candidate.state === 'failed' ? candidate : null;
      }, 60000, `job ${jobId} to fail`);

      assert.strictEqual(job.state, 'failed', JSON.stringify(job));
      assert.strictEqual(job.reason, null, 'today, byte for byte');
      assert.strictEqual(job.error.code, 'refresh_infra', 'the classification itself still reached the record');
      assert.strictEqual(job.inconclusiveAttempts, undefined, 'no hold');
      assert.strictEqual(job.retryNotBefore, undefined);
      assert.deepStrictEqual(codeRedRecords(world), [], 'the switch also silences the code red');
      assert.strictEqual(metricLines(world).filter((line) => line.event === 'never_block').length, 0);
      assert.strictEqual(job.starts.count, 1, 'the take keeps its start — nothing was refunded');
    });
  });
});
