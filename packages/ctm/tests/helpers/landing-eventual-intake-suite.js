'use strict';
// Intake acceptance suite, registered statically by
// tests-integration/landing-queue-abuse.test.js so it runs in the same integration tier and process.
// Real scratch Git repositories, real queue records, real trains.
//
// `integrateReady` is async, so every case here is async and awaits every call, and every refusal is
// captured through `captureAsync`/`codeOfAsync` — a synchronous `capture` would only ever see an
// unawaited promise. The transaction entry points are bound to the fixture deps (production defaults
// would refuse in a scratch repo: there is no proof-backed pin there), which is exactly what the
// controller does in production wiring — with one module substituted, never a weakened validation.
//
// Coordination is causal only: awaited promises, injected wrappers, file state — no sleeps and no
// elapsed-time assertions, and no production ref or state is ever touched.

const { describe, test, after } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');

const {
  mkEventualWorld, cleanupWorlds, intakeCtx, addIntakeJob, queueOrder, jobOrderOf, metricEvents,
  readJob, control, progress, deps, emptyTip, git, runGit, queue, state, eventual, publicationStore,
  runtimePin, journal, transaction, captureAsync, codeOfAsync, moverSpy, fixtureTransaction,
} = require('./landing-eventual-world');
const controller = require('../../lib/landing/eventual-controller');
const selector = require('../../lib/landing/batch-selector');

// Every case runs through the fixture-bound transaction; a case may pass its own via extra.transaction,
// or layer overrides (a mover, a fault) through extra.transactionExtra.
function runIntake(world, options = {}, extra = {}) {
  const { transaction: injected, transactionExtra, ...rest } = extra;
  return controller.integrateReady(intakeCtx(world), options, {
    ...deps(world, rest),
    transaction: injected || fixtureTransaction(world, transactionExtra || {}),
  });
}

// `git` is the real library (`./landing-eventual-world` exports it as such); `runGit` is the
// scratch-repo command wrapper.
const isAncestor = (world, ancestor, descendant) => git.isAncestor(world.repo, ancestor, descendant);
const parentsOf = (world, oid) => runGit(world.repo, ['rev-list', '--parents', '-n', '1', oid]).split(' ').slice(1);
const mainRef = (world) => runGit(world.repo, ['rev-parse', 'main']);

describe('integrateReady: selection, real trains and the guarded commit', () => {
  after(cleanupWorlds);

  test('six real branch tips land in ONE ref move, one debt, with no gate', async () => {
    const world = mkEventualWorld();
    const jobs = [];
    for (let index = 1; index <= 6; index += 1) jobs.push(addIntakeJob(world, `j${index}`));
    const mover = moverSpy();
    const result = await runIntake(world, { capacity: 8, batchId: 'b1', intentId: 'i1' }, { transactionExtra: { train: mover.module } });

    assert.strictEqual(result.disposition, 'integrated');
    assert.deepStrictEqual(result.jobIds.slice().sort(), jobs.map((job) => job.id).sort());
    assert.strictEqual(mover.calls.length, 1, 'exactly one guarded ref move');
    assert.strictEqual(mainRef(world), result.oid);
    for (const job of jobs) assert.ok(isAncestor(world, job.tip, result.oid), `${job.id} tip is in the landed train`);
    assert.deepStrictEqual(progress(world).debtBatchIds, ['b1'], 'exactly one debt batch');
    assert.strictEqual(progress(world).integratedOid, result.oid);
    assert.strictEqual(progress(world).pendingThroughOid, result.oid, 'the durable verification wake is the integrated oid');
    for (const job of jobs) {
      const landed = readJob(world, job.id);
      assert.strictEqual(landed.state, 'landed', job.id);
      assert.strictEqual(landed.verdict, null, job.id);
      assert.strictEqual(landed.progress.integration, 'integrated', job.id);
      assert.strictEqual(landed.progress.verification, 'pending', job.id);
    }
    assert.deepStrictEqual(jobOrderOf(world), [], 'the landed jobs left the queue order');
    assert.strictEqual(fs.existsSync(world.gateSentinel), false, 'no gate command ever ran');
    assert.strictEqual(control(world).integration.intentId, null, 'the intent was cleared');
    assert.strictEqual(metricEvents(world, 'selection').length, 1, 'one selection metric row');
  });

  test('a second batch is admitted while an activeCandidateId is held, and never overwrites it', async () => {
    const world = mkEventualWorld();
    const first = addIntakeJob(world, 'j1');
    assert.strictEqual((await runIntake(world, { batchId: 'b1', intentId: 'i1' })).disposition, 'integrated');
    const before = progress(world);
    eventual.replaceProgress(world.root, before.revision, { ...before, revision: before.revision + 1, activeCandidateId: 'cand-1' });

    const second = addIntakeJob(world, 'j2');
    const result = await runIntake(world, { batchId: 'b2', intentId: 'i2' });
    assert.strictEqual(result.disposition, 'integrated');
    assert.ok(isAncestor(world, first.tip, result.oid) && isAncestor(world, second.tip, result.oid));
    assert.strictEqual(progress(world).activeCandidateId, 'cand-1', 'a held candidate is never overwritten');
    assert.deepStrictEqual(progress(world).debtBatchIds, ['b1', 'b2']);
  });

  test('a third batch is refused by the debt limit before any merge work', async () => {
    const world = mkEventualWorld();
    addIntakeJob(world, 'j1');
    assert.strictEqual((await runIntake(world, { batchId: 'b1', intentId: 'i1' })).disposition, 'integrated');
    const before = progress(world);
    const result = await runIntake(world, { batchId: 'b2', intentId: 'i2', maxDebtBatches: 1 });
    assert.deepStrictEqual(
      [result.disposition, result.intentId, result.jobIds, result.oid],
      ['debt_limit', null, [], before.integratedOid],
    );
    assert.strictEqual(progress(world).revision, before.revision, 'no merge work, no progress write');
    assert.strictEqual(control(world).integration.intentId, null);
    assert.strictEqual(metricEvents(world, 'selection').length, 1, 'the refused call recorded no selection');
  });

  test('a conflicting job is deferred while independent jobs are still admitted', async () => {
    const world = mkEventualWorld();
    addIntakeJob(world, 'left', { 'conflict.txt': 'left\n' });
    addIntakeJob(world, 'right', { 'conflict.txt': 'right\n' });
    const solo = addIntakeJob(world, 'solo');
    const result = await runIntake(world, { batchId: 'b1', intentId: 'i1' });

    assert.strictEqual(result.disposition, 'integrated');
    assert.deepStrictEqual(result.jobIds.slice().sort(), ['left', 'solo'], 'the independent job is admitted, the conflicted one is not');
    assert.ok(result.selection.deferred.some((row) => row.id === 'right' && row.reason === 'conflict'), 'the conflict is reported as evidence');
    assert.ok(isAncestor(world, solo.tip, result.oid));
    assert.strictEqual(readJob(world, 'right').state, 'queued', 'the conflicted job stays queued for another round');
  });

  test('a regenerable conflict runs the generator in a task worktree that already has its dependencies', async () => {
    const world = mkEventualWorld();
    const first = addIntakeJob(world, 'gen1', { 'generated/a.txt': 'one\n' });
    const second = addIntakeJob(world, 'gen2', { 'generated/a.txt': 'two\n' });
    const result = await runIntake(world, { batchId: 'b1', intentId: 'i1' });

    assert.strictEqual(result.disposition, 'integrated', 'the generator command exits 7 without .cache/stamp linked in');
    assert.deepStrictEqual(result.jobIds.slice().sort(), ['gen1', 'gen2'], 'both jobs are admitted');
    assert.strictEqual(runGit(world.repo, ['show', `${result.oid}:generated/a.txt`]), 'regenerated', 'the generator owned the conflicted path');
    assert.strictEqual(runGit(world.repo, ['show', `${result.oid}:refresh.txt`]), 'refreshed', 'the refresh pass ran on the final train');
    assert.deepStrictEqual(result.refreshed, ['refresh.txt']);
    const parents = parentsOf(world, result.oid);
    assert.strictEqual(parents.length, 2, 'the refreshed train keeps both parents');
    assert.strictEqual(parents[0], world.base, '...base first');
    assert.ok(isAncestor(world, first.tip, result.oid) && isAncestor(world, second.tip, result.oid));
    assert.ok(isAncestor(world, parents[1], result.oid), '...and the pre-refresh train as a real parent');
    assert.strictEqual(fs.existsSync(world.gateSentinel), false, 'no gate ran');
  });

  test('dependency groups are atomic and ordered; a pin is satisfied only by real ancestry', async () => {
    const world = mkEventualWorld();
    const parent = addIntakeJob(world, 'parent');
    addIntakeJob(world, 'child', {}, { dependsOn: [{ jobId: 'parent', tip: parent.tip }] });
    const later = addIntakeJob(world, 'later', {}, { dependsOn: [{ jobId: 'parent', tip: parent.tip }] });
    // A REAL commit outside the integrated history is the honest unprovable pin: a fabricated 40-hex
    // string is not a Git object at all, so the ancestry probe REFUSES on it (exit 128) instead of
    // answering "not an ancestor".
    const ghost = emptyTip(world, 'ghost');
    const missing = addIntakeJob(world, 'missing', {}, { dependsOn: [{ jobId: 'ghost', tip: ghost }] });
    // capacity 2: the atomic {parent, child} group fills it, so `later` waits even though it is queued.
    const first = await runIntake(world, { capacity: 2, batchId: 'b1', intentId: 'i1' });

    assert.strictEqual(first.disposition, 'integrated');
    assert.deepStrictEqual(first.jobIds.slice().sort(), ['child', 'parent'], 'the dependency group runs whole');
    assert.ok(isAncestor(world, parent.tip, first.oid) && isAncestor(world, readJob(world, 'child').tip, first.oid));
    assert.ok(first.selection.deferred.some((row) => row.id === missing.id), 'an unprovable dependency pin defers its child');
    assert.strictEqual(readJob(world, missing.id).state, 'queued');

    // `parent` is integrated now, so `later`'s pin is satisfied by ANCESTRY: it runs alone, and the
    // already-integrated parent is never selected again.
    assert.ok(isAncestor(world, parent.tip, progress(world).integratedOid));
    const second = await runIntake(world, { capacity: 2, batchId: 'b2', intentId: 'i2' });
    assert.strictEqual(second.disposition, 'integrated');
    assert.deepStrictEqual(second.jobIds, [later.id], 'the satisfied pin keeps its dependency out of the batch');
    assert.ok(isAncestor(world, later.tip, second.oid));
    assert.strictEqual(readJob(world, 'parent').state, 'landed', 'the parent was not re-integrated');
  });

  test('a job mutated between selection and commit refuses with zero ref movement', async () => {
    const world = mkEventualWorld();
    addIntakeJob(world, 'j1');
    const changed = addIntakeJob(world, 'j2');
    const spying = {
      ...selector,
      selectBatchAsync: async (input) => {
        const plan = await selector.selectBatchAsync(input);
        state.writeJsonAtomic(queue.jobFile(world.root, 'j2'), { ...changed, priority: 'urgent', dependsOn: [] });
        return plan;
      },
    };
    const error = await captureAsync(() => runIntake(world, { batchId: 'b1', intentId: 'i1' }, { selector: spying }));
    assert.strictEqual(error && error.code, 'integration_job_snapshot_changed');
    assert.strictEqual(mainRef(world), world.base, 'the ref never moved');
    assert.strictEqual(control(world).integration.intentId, null, 'no intent was written');
    assert.strictEqual(readJob(world, 'j1').state, 'queued', 'no job was projected');
  });

  test('a job enqueued while the train was prepared survives the queue cleanup', async () => {
    const world = mkEventualWorld();
    addIntakeJob(world, 'j1');
    const spying = {
      ...selector,
      selectBatchAsync: async (input) => {
        const plan = await selector.selectBatchAsync(input);
        // A real concurrent submitter: the job did NOT exist when the snapshot was taken.
        addIntakeJob(world, 'late');
        return plan;
      },
    };
    const result = await runIntake(world, { batchId: 'b1', intentId: 'i1' }, { selector: spying });
    assert.strictEqual(result.disposition, 'integrated');
    assert.deepStrictEqual(result.jobIds, ['j1'], 'only the snapshot job was integrated');
    assert.ok(queueOrder(world).includes('late'), 'newly queued work keeps its place');
    assert.strictEqual(readJob(world, 'late').state, 'queued');
  });

  test('a move that then throws is recovered once, by the next call', async () => {
    const world = mkEventualWorld();
    addIntakeJob(world, 'j1');
    const mover = moverSpy({ after: () => { throw new Error('moved, then threw'); } });
    const error = await captureAsync(() => runIntake(world, { batchId: 'b1', intentId: 'i1' }, { transactionExtra: { train: mover.module } }));
    assert.strictEqual(error.message, 'moved, then threw');
    assert.strictEqual(error.disposition, 'committed');
    assert.strictEqual(readJob(world, 'j1').state, 'queued', 'the projection is never claimed from a throw');
    assert.strictEqual(control(world).integration.intentId, 'i1', 'the intent is left for recovery');

    // The next call RECOVERS that intent (completing the projection) and then finds nothing left to
    // select: an empty result is the honest answer, not a second integration.
    const recovered = await runIntake(world, { batchId: 'b2', intentId: 'i2' }, { transactionExtra: { train: mover.module } });
    assert.deepStrictEqual([recovered.disposition, recovered.jobIds], ['empty', []]);
    assert.strictEqual(mover.calls.length, 1, 'recovery never moved the ref a second time');
    assert.strictEqual(readJob(world, 'j1').state, 'landed');
    assert.strictEqual(progress(world).integratedOid, mainRef(world), 'the recovered projection matches the ref the first call moved');
    assert.strictEqual(control(world).integration.intentId, null, 'the recovered intent was cleared');
  });

  test('an old-ref intent is retried on the SAME intent, never re-created', async () => {
    const world = mkEventualWorld();
    const job = addIntakeJob(world, 'j1');
    const never = moverSpy({ before: () => { throw new Error('the move never started'); } });
    // commitIntegration is SYNCHRONOUS and deliberately rethrows after journaling the retry, so the
    // setup captures that throw instead of awaiting a promise that never exists.
    const setup = await captureAsync(() => transaction.commitIntegration(world.ctx, {
      intentId: 'i1', batchId: 'b1', generation: 1, expectedRevision: 1,
      oldOid: world.base, newOid: job.tip, jobPins: [{ jobId: 'j1', tip: job.tip }],
    }, deps(world, { train: never.module })));
    assert.strictEqual(setup.message, 'the move never started', 'the failed mover is what the setup sees');
    assert.strictEqual(setup.disposition, 'retry', 'the ref never moved, so the intent is a retry');
    assert.strictEqual(control(world).integration.intentId, 'i1');
    assert.strictEqual(journal.readIntent(world.root, 'i1').latestOutcome.event.status, 'retry');

    const result = await runIntake(world, { batchId: 'b2', intentId: 'i2' });
    assert.deepStrictEqual([result.disposition, result.retried, result.intentId], ['integrated', true, 'i1']);
    const intent = journal.readIntent(world.root, 'i1');
    assert.strictEqual(intent.intent.sequence, 1, 'the retry reused the original intent record');
    assert.deepStrictEqual(intent.outcomes.map((record) => record.event.status), ['retry', 'committed']);
    assert.strictEqual(journal.readIntent(world.root, 'i2'), null, 'no second intent was created');
    assert.ok(isAncestor(world, job.tip, mainRef(world)));
    assert.strictEqual(readJob(world, 'j1').state, 'landed');
  });

  test('a retry refuses when control, progress or the intent have drifted', async () => {
    const world = mkEventualWorld();
    const job = addIntakeJob(world, 'j1');
    const never = moverSpy({ before: () => { throw new Error('the move never started'); } });
    const setup = await captureAsync(() => transaction.commitIntegration(world.ctx, {
      intentId: 'i1', batchId: 'b1', generation: 1, expectedRevision: 1,
      oldOid: world.base, newOid: job.tip, jobPins: [{ jobId: 'j1', tip: job.tip }],
    }, deps(world, { train: never.module })));
    assert.strictEqual(setup.message, 'the move never started');
    assert.strictEqual(setup.disposition, 'retry');
    const current = progress(world);
    eventual.replaceProgress(world.root, current.revision, { ...current, revision: current.revision + 1, generation: 2 });

    const retry = moverSpy();
    assert.strictEqual(
      await codeOfAsync(() => transaction.retryIntegration(world.ctx, deps(world, { train: retry.module }))),
      'integration_intent_drift',
    );
    assert.strictEqual(retry.calls.length, 0, 'a drifted intent never reaches the mover');
    assert.strictEqual(mainRef(world), world.base);
    assert.strictEqual(control(world).integration.intentId, 'i1', 'the intent is left for a human');
  });

  test('pin, identity and lease failures refuse before anything is mutated', async () => {
    const unproven = mkEventualWorld();
    addIntakeJob(unproven, 'j1');
    const noPin = () => { const error = new Error('no runtime pin is recorded'); error.code = 'runtime_pin_unproven'; throw error; };
    const pinError = await captureAsync(() => runIntake(unproven, { batchId: 'b1', intentId: 'i1' }, { runtimePin: { ...runtimePin, resolveRuntimePin: noPin } }));
    assert.strictEqual(pinError.code, 'runtime_pin_unproven');
    assert.strictEqual(mainRef(unproven), unproven.base);
    assert.strictEqual(control(unproven).integration.intentId, null);

    // A FOLLOWER installation: the control names a different publisher, and the store's identity
    // fields are immutable after enrollment — so the follower is built at initialization, never by
    // mutating the record (which would only prove the store refuses the write).
    const follower = mkEventualWorld({ control: { publisherId: 'other-installation' } });
    addIntakeJob(follower, 'j1');
    assert.strictEqual(await codeOfAsync(() => runIntake(follower, { batchId: 'b1', intentId: 'i1' })), 'publisher_mismatch');
    assert.strictEqual(mainRef(follower), follower.base);
    assert.strictEqual(control(follower).integration.intentId, null);
    assert.strictEqual(control(follower).publisherId, 'other-installation', 'the real store still holds the follower identity');

    const dead = mkEventualWorld();
    addIntakeJob(dead, 'j1');
    const staleCtx = { ...intakeCtx(dead), token: 'not-the-lease' };
    assert.strictEqual(
      await codeOfAsync(() => controller.integrateReady(staleCtx, { batchId: 'b1', intentId: 'i1' }, deps(dead, { transaction: fixtureTransaction(dead) }))),
      'integration_lease_not_held',
    );
    assert.strictEqual(mainRef(dead), dead.base);
    assert.strictEqual(control(dead).integration.intentId, null);
  });

  test('a control-only move between preflight and the snapshot refuses before any preview work', async () => {
    const world = mkEventualWorld();
    addIntakeJob(world, 'j1');
    const mover = moverSpy();
    let previewed = 0;
    const spyingSelector = {
      ...selector,
      selectBatchAsync: async (input) => { previewed += 1; return selector.selectBatchAsync(input); },
    };
    // A concurrent writer lands BETWEEN the preflight identity checks and the snapshot, and it moves
    // ONLY the control record: the snapshot must catch that on its own, before a single preview runs.
    const spyingState = {
      ...state,
      withMutex: (root, fn) => {
        const current = control(world);
        publicationStore.replaceControl(world.root, current.revision, {
          ...current,
          revision: current.revision + 1,
          integration: { ...current.integration, generation: current.integration.generation + 1 },
        });
        return state.withMutex(root, fn);
      },
    };
    const error = await captureAsync(() => runIntake(world, { batchId: 'b1', intentId: 'i1' }, {
      selector: spyingSelector,
      state: spyingState,
      transactionExtra: { train: mover.module },
    }));
    assert.strictEqual(error && error.code, 'integration_snapshot_drift');
    assert.ok(error.drift.includes('control.integration.generation'), `the control field is named (${error.drift.join(', ')})`);
    assert.strictEqual(previewed, 0, 'no selection or preview work was spent');
    assert.strictEqual(mover.calls.length, 0, 'nothing moved');
    assert.strictEqual(mainRef(world), world.base);
    assert.strictEqual(control(world).integration.intentId, null);
  });

  test('the expectedJobs contract requires every pin and compares the union of fields', async () => {
    const world = mkEventualWorld();
    const first = addIntakeJob(world, 'j1');
    const second = addIntakeJob(world, 'j2');
    const pins = [{ jobId: 'j1', tip: first.tip }, { jobId: 'j2', tip: second.tip }];
    const base = {
      intentId: 'i1', batchId: 'b1', generation: 1, expectedRevision: 1,
      oldOid: world.base, newOid: first.tip, jobPins: pins,
    };
    const commit = (request) => transaction.commitIntegration(world.ctx, request, deps(world));
    assert.strictEqual(await codeOfAsync(() => commit({ ...base, expectedJobs: 'nope' })), 'integration_request_invalid');
    assert.strictEqual(await codeOfAsync(() => commit({ ...base, expectedJobs: [{ id: 'j1', tip: world.base }] })), 'integration_request_invalid');
    assert.strictEqual(await codeOfAsync(() => commit({ ...base, expectedJobs: [{ id: 'other', tip: first.tip }] })), 'integration_request_invalid');
    // A SUBSET (and an empty list) is refused: the drift protection must cover every pin.
    assert.strictEqual(await codeOfAsync(() => commit({ ...base, expectedJobs: [] })), 'integration_request_invalid');
    assert.strictEqual(await codeOfAsync(() => commit({ ...base, expectedJobs: [readJob(world, 'j1')] })), 'integration_request_invalid');
    assert.strictEqual(await codeOfAsync(() => commit({ ...base, unknownKey: true })), 'integration_request_invalid');
    assert.strictEqual(mainRef(world), world.base, 'every refusal happened before the move');

    // A field the CURRENT record has and the snapshot lacks is drift, not an escape: the snapshot is
    // the pre-change record, so the concurrent `dependsOn` write below must be caught.
    const snapshot = readJob(world, 'j2');
    state.writeJsonAtomic(queue.jobFile(world.root, 'j2'), { ...snapshot, dependsOn: [] });
    const drift = await captureAsync(() => commit({ ...base, expectedJobs: [readJob(world, 'j1'), snapshot] }));
    assert.strictEqual(drift && drift.code, 'integration_job_snapshot_changed');
    assert.ok(drift.fields.includes('dependsOn'), `the added field is named (${drift.fields.join(', ')})`);
    assert.strictEqual(mainRef(world), world.base);

    // The exact record is accepted (one pin, so the train really contains its tip), and it lands.
    const accepted = await transaction.commitIntegration(world.ctx, {
      ...base, jobPins: [{ jobId: 'j1', tip: first.tip }], expectedJobs: [readJob(world, 'j1')],
    }, deps(world));
    assert.strictEqual(accepted.disposition, 'integrated');
    assert.strictEqual(readJob(world, 'j1').state, 'landed');
  });
});
