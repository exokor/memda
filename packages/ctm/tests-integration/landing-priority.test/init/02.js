'use strict';
const S = require('../state');
const pmkTmp = require('../parts/01-mk-tmp');
const assert = require('node:assert');
const path = require('path');



S.describe('high never preempts', () => {
  S.test('neither verb writes a stop request for high', async () => {
    const world = pmkTmp.mkPreemptWorld();
    const runId = '0000000004run';
    const qId = '0000000005que';
    pmkTmp.writeJobFile(world, pmkTmp.heldJob(world, runId));
    pmkTmp.writeJobFile(world, pmkTmp.heldJob(world, qId, { state: 'queued' }));
    S.queue.writeQueue(pmkTmp.landingDir(world), [runId, qId]);
    pmkTmp.writeLiveLease(world, { jobId: runId, caps: ['stop'] });

    const bumped = pmkTmp.payloadOf(pmkTmp.landSync(world, world.repo, ['priority', qId, 'high', '--reason', 'red', '--json']));
    assert.strictEqual(bumped.priority, 'high');
    assert.strictEqual(bumped.preempt, null, 'only urgent has a preempt outcome');
    assert.ok(!pmkTmp.jobById(world, runId).stopRequest, 'land priority high writes no stop request');

    pmkTmp.makeBranch(world.repo, 'h1', { 'h1.txt': 'h1\n' });
    const wtH = pmkTmp.addWorktree(world.repo, path.join(world.dir, 'wt-h1'), 'h1');
    const submitted = await pmkTmp.landAsync(world, wtH, ['submit', '--json', '--priority', 'high', '--reason', 'red']);
    assert.strictEqual(submitted.code, 0, submitted.err);
    assert.strictEqual(pmkTmp.payloadOf(submitted).preempt, null);
    assert.ok(!pmkTmp.jobById(world, runId).stopRequest, 'a fresh high submit writes no stop request');
    assert.deepStrictEqual(pmkTmp.queueOrder(world), [runId, bumped.jobId, pmkTmp.payloadOf(submitted).jobId]);
  });
});

S.describe('a preempt that arrives after the gate PASSed is ignored', () => {
  S.test('the request is cleared and A lands', async () => {
    const world = pmkTmp.mkWorld();
    const wt = pmkTmp.addJobs(world, ['late']);
    // The hook holds the runner between checkpoint 3 and checkpoint 4 for long enough to write the
    // request from outside: the window, observed rather than guessed at.
    const submit = await pmkTmp.landAsync(world, wt.late, ['submit', '--json'], { LAND_TEST_PAUSE_BEFORE_LAND_MS: '5000' });
    assert.strictEqual(submit.code, 0, submit.err);
    const id = pmkTmp.payloadOf(submit).jobId;

    await pmkTmp.waitUntil(() => {
      const job = pmkTmp.jobById(world, id);
      return job && job.verdict === 'PASS' ? job : null;
    }, 60000, 'the gate verdict to be recorded on the job');
    assert.ok(!S.TERMINAL.includes(pmkTmp.jobById(world, id).state), 'the runner must still hold the job when the request lands');
    S.queue.requestStop(pmkTmp.landingDir(world), id, {
      kind: 'preempt',
      by: { session: null, pid: process.pid, cwd: world.repo },
      reason: 'the gate is already done',
      forJob: 'late-arrival',
    });

    const final = await pmkTmp.waitTerminal(world, id);
    assert.strictEqual(final.state, 'landed', `a preempt after a PASS must not requeue: ${JSON.stringify(final)}`);
    assert.ok(!final.stopRequest, 'the moot request is cleared');
    assert.notStrictEqual(pmkTmp.runOk(world.repo, ['rev-parse', 'main']).trim(), world.base, 'the job landed its train');
    assert.strictEqual(pmkTmp.metricLines(world).filter((entry) => entry.reason === 'preempted').length, 0, 'the job was never preempted');
    await pmkTmp.waitNoRunner(world);
  });
});

S.describe('land priority on a runner without the stop capability is refused', () => {
  S.test('land priority urgent reports runner_cannot_stop and still sorts the job first', () => {
    const world = pmkTmp.mkPreemptWorld();
    const runId = '0000000006run';
    const earlier = '0000000007old';
    const bumpedId = '0000000008new';
    pmkTmp.writeJobFile(world, pmkTmp.heldJob(world, runId));
    pmkTmp.writeJobFile(world, pmkTmp.heldJob(world, earlier, { state: 'queued' }));
    pmkTmp.writeJobFile(world, pmkTmp.heldJob(world, bumpedId, { state: 'queued' }));
    S.queue.writeQueue(pmkTmp.landingDir(world), [runId, earlier, bumpedId]);
    // Live, but no `caps`: a runner spawned from an older `land.js` would land the job anyway.
    pmkTmp.writeLiveLease(world, { jobId: runId });

    const payload = pmkTmp.payloadOf(pmkTmp.landSync(world, world.repo, ['priority', bumpedId, 'urgent', '--reason', 'red', '--json']));
    assert.strictEqual(payload.preempt, 'runner_cannot_stop');
    assert.strictEqual(payload.changed, true);
    assert.strictEqual(payload.position, 2, 'the bump still takes effect in the order');
    assert.deepStrictEqual(pmkTmp.queueOrder(world), [runId, bumpedId, earlier]);
    assert.ok(!pmkTmp.jobById(world, runId).stopRequest, 'a capability refusal writes no stop request');
  });
});

S.describe('urgent on the running job itself never preempts itself', () => {
  S.test('the running job is excluded from the search and carries no stop request', () => {
    const world = pmkTmp.mkPreemptWorld();
    const runId = '0000000009self';
    pmkTmp.writeJobFile(world, pmkTmp.heldJob(world, runId));
    S.queue.writeQueue(pmkTmp.landingDir(world), [runId]);
    pmkTmp.writeLiveLease(world, { jobId: runId, caps: ['stop'] });

    const payload = pmkTmp.payloadOf(pmkTmp.landSync(world, world.repo, ['priority', runId, 'urgent', '--reason', 'me', '--json']));
    assert.strictEqual(payload.changed, true);
    assert.strictEqual(payload.preempt, 'not_running', 'the only candidate is the job being bumped');

    const job = pmkTmp.jobById(world, runId);
    assert.strictEqual(job.state, 'in_progress');
    assert.strictEqual(job.priority, 'urgent');
    assert.ok(!job.stopRequest, 'a job never stops itself');
  });
});

S.describe('land priority names the job it stops', () => {
  S.test('the human line carries "; stopping job <running>" only when a request was written', () => {
    const world = pmkTmp.mkPreemptWorld();
    const runId = '0000000010run';
    const qId = '0000000011que';
    pmkTmp.writeJobFile(world, pmkTmp.heldJob(world, runId));
    pmkTmp.writeJobFile(world, pmkTmp.heldJob(world, qId, { state: 'queued' }));
    S.queue.writeQueue(pmkTmp.landingDir(world), [runId, qId]);
    pmkTmp.writeLiveLease(world, { jobId: runId, caps: ['stop'] });

    const human = pmkTmp.landSync(world, world.repo, ['priority', qId, 'urgent', '--reason', 'red target']);
    assert.strictEqual(human.status, 0, human.stderr);
    assert.strictEqual(
      human.stdout.trim(),
      `job ${qId} priority urgent (was normal), position 2 of 2; stopping job ${runId}`,
    );
    assert.strictEqual(pmkTmp.jobById(world, runId).stopRequest.kind, 'preempt');
    assert.strictEqual(pmkTmp.jobById(world, runId).stopRequest.forJob, qId);

    // A second bump that writes nothing prints no suffix at all.
    const refused = pmkTmp.landSync(world, world.repo, ['priority', qId, 'high', '--reason', 'never mind']);
    assert.strictEqual(refused.status, 0, refused.stderr);
    assert.strictEqual(refused.stdout.trim(), `job ${qId} priority high (was urgent), position 2 of 2`);
  });
});