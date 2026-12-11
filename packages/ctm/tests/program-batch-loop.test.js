'use strict';

// @test-inputs: ../lib/program/batch-loop.js ../lib/program/batch-integrate.js ../lib/program/batch-verdict.js ../lib/program/batch.js ../lib/program/watchdog.js ../lib/program/store-read.js ../lib/storage/program-store.js ../lib/migrations/v64-program-store.js ../../../tools/check-isolated-commit.js ../../../tools/check-isolated-commit/

// THE PROGRAM BATCH LOOP — the code that closes the circle the earlier batch work left open: a
// `closed` batch is INTEGRATED, its one gate's verdict is HANDLED (a PASS is the ONE urgent landing
// submit), and a submitted landing job's terminal state comes back onto the batch row and its members.
//
// Tier: unit. Real SQLite (in memory) and the real store/read halves, the REAL integrator and the real
// verdict handler, but every git, gate, landing-queue and process step is a fake — no repository, no
// process, no port. The `CTM_PROGRAM_BATCH_GATE` stamp is asserted where it matters: on the dep set the
// loop builds per batch, which is the env every git call of that batch's commit is made with
// (lib/program/batch-integrate.js#productionIntegrationDeps captures it once, per batch).
//
// The DETACHED/single-flight half of the contract (the tick returns immediately, a second tick starts
// no second loop, a rejection is REPORTed) is tests/program-watchdog.test.js's: it is the watchdog's
// tick that owns the enqueueing decision, so it is asserted there.

const assert = require('node:assert/strict');
const test = require('node:test');
const Database = require('better-sqlite3');

const { createProgramStore } = require('../lib/storage/program-store');
const batch = require('../lib/program/batch');
const batchLoop = require('../lib/program/batch-loop');
const integrate = require('../lib/program/batch-integrate');
const storeRead = require('../lib/program/store-read');
// The REAL isolated-commit rule for the fake integration deps (a test is not in the npm payload; production
// asks the integrated tree's own script through `--classify-json`).
const isolatedCommitRule = require('../../../tools/check-isolated-commit');

const OPEN_DBS = [];
test.after(() => {
  for (const db of OPEN_DBS) db.close();
});

const T0 = Date.parse('2026-11-06T00:00:00.000Z');
const MINUTE = 60_000;

function tick() {
  return new Promise((resolve) => setImmediate(resolve));
}

/** The same world tests/program-batch{,-verdict}.test.js build: real store, fake git facts. */
function makeWorld() {
  const db = new Database(':memory:');
  OPEN_DBS.push(db);
  const store = createProgramStore({ getCoreDb: () => db });
  const programId = store.mutate('programCreate', {
    slug: 'prog-one', title: 'Program One', emCtmSessionId: 'sess-em', charterJson: '{"goal_md":"go"}',
  }).id;
  store.mutate('programMemberUpsert', { ctmSessionId: 'sess-em', programId, role: 'em', joinedAt: new Date(T0).toISOString() });

  const pathsByBranch = new Map();
  let nowMs = T0;
  return {
    db,
    store,
    programId,
    setNow: (value) => { nowMs = value; },
    deps: {
      db,
      mutate: (op, args) => store.mutate(op, args),
      now: () => nowMs,
      baseBranch: 'main',
      gitAheadOf: async ({ branch }) => ({ ahead: 2, tip: `tip_${branch}` }),
      gitChangedPaths: async ({ branch }) => pathsByBranch.get(String(branch)) || [],
    },
    lane(slug, paths = []) {
      const ticketId = store.mutate('programLaneCreate', {
        programId, slug, title: slug, laneClass: 'implementation', whySession: 'multi_wp',
        scopeMd: 'scope', sourceMd: 'source', repoRoot: '/repo', ctmSessionId: `sess-${slug}`,
        modelChoiceJson: '{"model":"m"}', createdAt: new Date(T0).toISOString(),
      }).ticket_id;
      store.mutate('programMemberUpsert', { ctmSessionId: `sess-${slug}`, programId, role: 'tl', ticketId, joinedAt: new Date(T0).toISOString() });
      pathsByBranch.set(`super-agent/${ticketId}`, paths);
      return ticketId;
    },
  };
}

async function handin(world, ticketId) {
  return batch.handin({
    callerSessionId: `sess-${storeRead.getLane(world.db, ticketId).slug}`,
    ticketId,
    branch: `super-agent/${ticketId}`,
    precheck: { command: 'bash tools/test-gate.sh --fast --changed', verdict: 'PASS', receipt_path: '/tmp/receipt.json' },
  }, world.deps);
}

function batchIdOf(world) {
  const row = storeRead.latestBatch(world.db, world.programId);
  assert.ok(row, 'a batch exists');
  return row.id;
}

/** One closed batch with one member per `slugs` entry (the state the close rule leaves behind). */
async function closedBatch(world, slugs) {
  const tickets = [];
  for (const [index, slug] of slugs.entries()) {
    world.setNow(T0 + index * MINUTE);
    tickets.push(world.lane(slug, [`packages/ctm/lib/${slug}.js`]));
  }
  for (const ticket of tickets) await handin(world, ticket);
  const id = batchIdOf(world);
  await world.deps.mutate('programBatchSetState', {
    id, state: 'closed', closedReason: 'size', updatedAt: new Date(T0).toISOString(),
  });
  return { id, tickets };
}

function memberRow(world, batchId, ticketId) {
  return world.db.prepare('SELECT * FROM program_batch_members WHERE batch_id = ? AND ticket_id = ?')
    .get(String(batchId), String(ticketId));
}

/**
 * The integration dep FACTORY the loop asks per batch (the production shape): it receives the batch id,
 * the row and the env the loop built, so the fake catches the `CTM_PROGRAM_BATCH_GATE` stamp AND the
 * concurrency of the loop in one place. Concurrency is measured on the worktree's lifetime, which is
 * the integration's own span.
 */
function integrationFactory(world, records, opts = {}) {
  return (batchId, batchRow, env) => ({
    db: world.db,
    mutate: world.deps.mutate,
    now: world.deps.now,
    baseBranch: 'main',
    repoRoot: '/repo',
    generators: [],
    async createIntegrationWorktree() {
      records.inFlight += 1;
      records.maxInFlight = Math.max(records.maxInFlight, records.inFlight);
      await tick();
      return { dir: `/tmp/wt/land-batch-${batchId}`, baseSha: 'base0' };
    },
    async mergeMember() { return { ok: true }; },
    async abortMerge() {},
    async resetWorktreeToBase() {},
    async changedFiles() { return [`packages/ctm/lib/${batchId}.js`]; },
    async classifyIsolated({ files }) { return integrate.splitIsolatedChanges(files, isolatedCommitRule); },
    async runGenerator() { return { ok: true, code: 0, stdout: '', stderr: '' }; },
    async commit({ files, message }) {
      // The commit of THIS batch runs under an env carrying its own id, so
      // tools/pre-commit-hook.sh takes the machine gate slot for it.
      records.commits.push({ batchId, env, files, message });
      await tick();
      if (opts.refuseCommitFor === batchId) throw new Error('the batch commit hook refused');
      return { sha: `sha-${batchId}` };
    },
    async removeWorktree() {
      records.inFlight -= 1;
    },
  });
}

/** The verdict dep factory (again per batch), with the ONE landing submit recorded rather than run. */
function verdictFactory(world, records) {
  return (batchId, batchRow, env) => ({
    db: world.db,
    mutate: world.deps.mutate,
    now: world.deps.now,
    router: { async enqueue(event) { records.events.push(event); } },
    async submitLanding(args) {
      records.submits.push({ batchId, env, ...args });
      return { job_id: `job-${records.submits.length}` };
    },
  });
}

function loopDeps(world, records, over = {}) {
  return {
    db: world.db,
    mutate: world.deps.mutate,
    repoRoot: '/repo',
    integrationDeps: integrationFactory(world, records, over),
    // The router shape the production wiring passes (lib/program/watchdog-wiring.js). One test
    // below deliberately leaves it out to pin the store fallback.
    router: over.router || { async enqueue(event) { records.events.push(event); } },
    ...(over.withVerdict ? { verdictDeps: verdictFactory(world, records) } : {}),
    ...(over.readLandingJob ? { readLandingJob: over.readLandingJob } : {}),
    ...(over.deleteBatchRef ? { deleteBatchRef: over.deleteBatchRef } : {}),
  };
}

function emptyRecords() {
  return { commits: [], submits: [], events: [], inFlight: 0, maxInFlight: 0, deleted: [] };
}

// --- the dependency contract ----------------------------------------------------------------------

test('the loop refuses a missing db, mutate or integrationDeps', async () => {
  await assert.rejects(() => batchLoop.runBatchLoopOnce(T0, {}), /deps\.db is required/);
  await assert.rejects(() => batchLoop.runBatchLoopOnce(T0, { db: {} }), /deps\.mutate is required/);
  await assert.rejects(() => batchLoop.runBatchLoopOnce(T0, { db: {}, mutate: () => {} }), /deps\.integrationDeps is required/);
});

test('batchGateEnv stamps ONE batch id on a copy of the base env', () => {
  const env = batchLoop.batchGateEnv('bat_7', { PATH: '/usr/bin', CTM_PROGRAM_BATCH_GATE: 'stale' });
  assert.equal(env[batchLoop.BATCH_GATE_ENV], 'bat_7');
  assert.equal(env.PATH, '/usr/bin');
  assert.equal(batchLoop.BATCH_GATE_ENV, 'CTM_PROGRAM_BATCH_GATE');
  const base = { PATH: '/usr/bin' };
  batchLoop.batchGateEnv('bat_8', base);
  assert.equal(base.CTM_PROGRAM_BATCH_GATE, undefined, 'never mutates the env it was handed');
});

test('a database that never ran a program loops empty instead of throwing', async () => {
  const db = new Database(':memory:');
  OPEN_DBS.push(db);
  const records = emptyRecords();
  const summary = await batchLoop.runBatchLoopOnce(T0, {
    db, mutate: () => {}, integrationDeps: integrationFactory({ db, deps: {} }, records),
  });
  assert.deepEqual(summary, { integrated: [], landed: [], failed: [], errors: [] });
  assert.equal(records.commits.length, 0);
});

// --- a closed batch is integrated ONCE, with the gate stamp in its commit env -----------------------

test('a closed batch is integrated ONCE, and its commit runs under CTM_PROGRAM_BATCH_GATE=<id>', async () => {
  const world = makeWorld();
  const { id, tickets } = await closedBatch(world, ['lane-a']);
  const records = emptyRecords();

  const summary = await batchLoop.runBatchLoopOnce(T0 + 60 * MINUTE, loopDeps(world, records));

  assert.deepEqual(summary.integrated, [id]);
  assert.deepEqual(summary.errors, []);
  assert.equal(records.commits.length, 1, 'one batch commit for the closed batch');
  assert.equal(records.commits[0].batchId, id);
  assert.equal(records.commits[0].env[batchLoop.BATCH_GATE_ENV], id, 'the machine gate slot is claimed for THIS batch');
  assert.equal(storeRead.getBatch(world.db, id).state, 'gating', 'the integrator left the batch under its own gate');
  assert.equal(memberRow(world, id, tickets[0]).state, 'merged');

  // A second turn integrates nothing: the batch is no longer `closed` (level-triggered, never twice).
  const again = await batchLoop.runBatchLoopOnce(T0 + 61 * MINUTE, loopDeps(world, records));
  assert.deepEqual(again.integrated, []);
  assert.equal(records.commits.length, 1, 'integration is not repeated by the next tick');
});

test('two closed batches integrate sequentially — never two integrations at once', async () => {
  const world = makeWorld();
  const first = await closedBatch(world, ['lane-a']);
  const second = await closedBatch(world, ['lane-b']);
  assert.notEqual(first.id, second.id, 'a hand-in after a close opens a NEW batch');
  const records = emptyRecords();

  const summary = await batchLoop.runBatchLoopOnce(T0 + 120 * MINUTE, loopDeps(world, records));

  assert.deepEqual(summary.integrated, [first.id, second.id], 'oldest hand-in first');
  assert.equal(records.maxInFlight, 1, 'one integration in flight at a time');
  assert.deepEqual(records.commits.map((entry) => entry.batchId), [first.id, second.id]);
  assert.equal(records.commits[0].env[batchLoop.BATCH_GATE_ENV], first.id);
  assert.equal(records.commits[1].env[batchLoop.BATCH_GATE_ENV], second.id);
});

test('a batch the integrator cannot integrate is REPORTed without costing the others their turn', async () => {
  const world = makeWorld();
  const first = await closedBatch(world, ['lane-a']);
  const second = await closedBatch(world, ['lane-b']);
  const records = emptyRecords();
  const originalError = console.error;
  const reported = [];
  console.error = (...args) => { reported.push(args.map(String).join(' ')); };
  try {
    const summary = await batchLoop.runBatchLoopOnce(T0 + 120 * MINUTE, loopDeps(world, records, { refuseCommitFor: first.id }));
    assert.deepEqual(summary.integrated, [second.id], 'the other closed batch still got its turn');
    assert.equal(summary.errors.length, 1);
    assert.equal(summary.errors[0].batch_id, first.id);
    assert.equal(summary.errors[0].stage, 'integrate');
    assert.match(summary.errors[0].message, /hook refused/);
    assert.ok(reported.some((line) => line.includes('batch integration failed')));
  } finally {
    console.error = originalError;
  }
});

// --- the integrator's one verdict is handled (PASS = the ONE landing submit) ------------------------

test('the integrator\'s PASS reaches the verdict handler: exactly ONE urgent submit, batch `landing`', async () => {
  const world = makeWorld();
  const { id } = await closedBatch(world, ['lane-a', 'lane-b']);
  const records = emptyRecords();

  const summary = await batchLoop.runBatchLoopOnce(T0 + 60 * MINUTE, loopDeps(world, records, { withVerdict: true }));

  assert.deepEqual(summary.integrated, [id]);
  assert.equal(records.submits.length, 1, 'exactly one submit per batch');
  assert.equal(records.submits[0].batchId, id);
  assert.equal(records.submits[0].priority, 'urgent');
  assert.equal(records.submits[0].tip, `sha-${id}`, 'the batch commit the integrator just made');
  const row = storeRead.getBatch(world.db, id);
  assert.equal(row.state, 'landing');
  assert.equal(row.landingJobId, 'job-1');
  assert.equal(row.evidence.verdict, 'PASS');
});

// --- the `landed` transition -----------------------------------------------------------------------

test('a landed landing job lands the batch and its LIVE members, deletes the ref and wakes the lanes', async () => {
  const world = makeWorld();
  const { id, tickets } = await closedBatch(world, ['lane-a', 'lane-b']);
  await world.deps.mutate('programBatchSetState', {
    id, state: 'landing', commitSha: 'sha-land', landingJobId: 'job-9', updatedAt: new Date(T0).toISOString(),
  });
  // One member already left the batch (ejected): landing must not rewrite it `landed`.
  await world.deps.mutate('programBatchMemberSetState', { batchId: id, ticketId: tickets[0], state: 'ejected', ejectReason: '{"reason":"gate_failed"}' });
  const records = emptyRecords();
  const deletions = [];
  const deps = loopDeps(world, records, {
    readLandingJob: async (jobId) => ({ id: jobId, state: 'landed', timestamps: { landed: new Date(T0 + 30 * MINUTE).toISOString() } }),
    deleteBatchRef: async (input) => { deletions.push(input); },
  });

  const summary = await batchLoop.runBatchLoopOnce(T0 + 70 * MINUTE, deps);

  assert.deepEqual(summary.landed, [id]);
  assert.deepEqual(summary.failed, []);
  const row = storeRead.getBatch(world.db, id);
  assert.equal(row.state, 'landed');
  assert.equal(row.evidence.landed.job_id, 'job-9');
  assert.equal(row.evidence.landed.state, 'landed');
  assert.equal(memberRow(world, id, tickets[1]).state, 'landed', 'the live member lands with its batch');
  assert.equal(memberRow(world, id, tickets[0]).state, 'ejected', 'a dropped member is never re-claimed');
  // The ref dies with the batch, and the ONE lane wake names the job it is about.
  assert.equal(deletions.length, 1);
  assert.equal(deletions[0].ref, 'refs/heads/program-batch/' + id);
  assert.equal(deletions[0].repoRoot, '/repo');
  assert.equal(records.events.length, 1, 'one wake per landed member — the ejected one is not woken');
  assert.equal(records.events[0].kind, 'lane.stage');
  assert.equal(records.events[0].programId, world.programId);
  assert.equal(records.events[0].payload.reason, 'batch_landed');
  assert.equal(records.events[0].payload.job_id, 'job-9');
  assert.equal(records.events[0].payload.batch_id, id);
  assert.equal(records.events[0].target, `sess-${storeRead.getLane(world.db, tickets[1]).slug}`);
});

test('a FAILED landing job fails the batch with the reason and deletes the ref', async () => {
  const world = makeWorld();
  const { id, tickets } = await closedBatch(world, ['lane-a']);
  await world.deps.mutate('programBatchSetState', {
    id, state: 'landing', commitSha: 'sha-land', landingJobId: 'job-4', updatedAt: new Date(T0).toISOString(),
  });
  const records = emptyRecords();
  const deletions = [];
  const deps = loopDeps(world, records, {
    readLandingJob: async (jobId) => ({ id: jobId, state: 'failed', reason: 'train failed: gate red' }),
    deleteBatchRef: async (input) => { deletions.push(input); },
  });

  const summary = await batchLoop.runBatchLoopOnce(T0 + 70 * MINUTE, deps);

  assert.deepEqual(summary.failed, [id]);
  assert.deepEqual(summary.landed, []);
  const row = storeRead.getBatch(world.db, id);
  assert.equal(row.state, 'failed');
  assert.equal(row.closedReason, 'train failed: gate red');
  assert.equal(row.evidence.verdict_reason, 'landing_failed');
  assert.equal(row.evidence.landing.state, 'failed');
  assert.equal(memberRow(world, id, tickets[0]).state, 'pending', 'a failed batch lands no member');
  assert.equal(deletions.length, 1, 'the published ref goes with the batch');
  assert.equal(records.events.length, 0, 'nothing is woken by a failure');
});

// The batch's terminal set is
// the QUEUE's own, so a job parked on a conflict is a FAILED batch, never a
// landed one and never an invisible one. `rejected` is no longer accepted: it is not a queue job state
// (`init/01.js#JOB_STATES`) but (a) the push-outcome classifier's value in lib/landing/sync.js:157 and
// (b) the `event: 'refused'` METRIC row `recordRefusal` writes for a `duplicate_submitter` refusal —
// never a `state` on a job record.
test('JOB_FAILED_STATES is the canonical terminal set minus `landed` (park in, `rejected` out)', () => {
  const queue = require('../lib/landing/queue');
  assert.deepEqual([...batchLoop.JOB_FAILED_STATES], queue.TERMINAL_STATES.filter((state) => state !== 'landed'));
  assert.equal(batchLoop.JOB_FAILED_STATES.includes('parked_conflict'), true, 'the incident state is terminal');
  assert.equal(batchLoop.JOB_FAILED_STATES.includes('rejected'), false, 'a push outcome, never a job state');
  assert.equal(batchLoop.JOB_FAILED_STATES.includes('landed'), false, '`landed` is the ONE success state');
});

test('a `parked_conflict` landing job fails the batch and deletes the ref — never `landed`', async () => {
  const world = makeWorld();
  const { id, tickets } = await closedBatch(world, ['lane-a']);
  await world.deps.mutate('programBatchSetState', {
    id, state: 'landing', commitSha: 'sha-land', landingJobId: 'job-5', updatedAt: new Date(T0).toISOString(),
  });
  const records = emptyRecords();
  const deletions = [];
  const deps = loopDeps(world, records, {
    // The real shape lib/landing/queue-holds.js#parkConflictHold writes: state, no `reason`, the park's
    // own facts under `parked`.
    readLandingJob: async (jobId) => ({ id: jobId, state: 'parked_conflict', parked: { why: 'conflict_expired', at: new Date(T0).toISOString() } }),
    deleteBatchRef: async (input) => { deletions.push(input); },
  });

  const summary = await batchLoop.runBatchLoopOnce(T0 + 70 * MINUTE, deps);

  assert.deepEqual(summary.failed, [id]);
  assert.deepEqual(summary.landed, [], 'a parked job is never reported as landed');
  const row = storeRead.getBatch(world.db, id);
  assert.equal(row.state, 'failed');
  assert.equal(row.closedReason, 'parked_conflict', 'a park carries no `reason`; the state names itself');
  assert.equal(row.evidence.landing.state, 'parked_conflict');
  assert.equal(memberRow(world, id, tickets[0]).state, 'pending', 'a parked batch lands no member');
  assert.equal(deletions.length, 1, 'the published ref goes with the batch');
  assert.equal(records.events.length, 0, 'nothing is woken by a park');
});

test('a state that is not a queue state (`rejected`) changes nothing — the queue still owns it', async () => {
  const world = makeWorld();
  const { id } = await closedBatch(world, ['lane-a']);
  await world.deps.mutate('programBatchSetState', {
    id, state: 'landing', commitSha: 'sha-land', landingJobId: 'job-5b', updatedAt: new Date(T0).toISOString(),
  });
  const records = emptyRecords();
  const deletions = [];
  const deps = loopDeps(world, records, {
    readLandingJob: async (jobId) => ({ id: jobId, state: 'rejected', reason: 'duplicate_submitter' }),
    deleteBatchRef: async (input) => { deletions.push(input); },
  });

  const summary = await batchLoop.runBatchLoopOnce(T0 + 70 * MINUTE, deps);

  assert.deepEqual(summary, { integrated: [], landed: [], failed: [], errors: [] });
  assert.equal(storeRead.getBatch(world.db, id).state, 'landing', 'an unreadable state is not an outcome');
  assert.equal(deletions.length, 0);
});

test('a job still queued or in flight changes nothing, and the next tick asks again', async () => {
  const world = makeWorld();
  const { id } = await closedBatch(world, ['lane-a']);
  await world.deps.mutate('programBatchSetState', {
    id, state: 'landing', commitSha: 'sha-land', landingJobId: 'job-6', updatedAt: new Date(T0).toISOString(),
  });
  const records = emptyRecords();
  let state = 'started';
  const deps = loopDeps(world, records, {
    readLandingJob: async (jobId) => ({ id: jobId, state }),
    deleteBatchRef: async (input) => { records.deleted.push(input); },
  });

  const first = await batchLoop.runBatchLoopOnce(T0 + 70 * MINUTE, deps);
  assert.deepEqual(first, { integrated: [], landed: [], failed: [], errors: [] });
  assert.equal(storeRead.getBatch(world.db, id).state, 'landing', 'the queue still owns it');
  assert.equal(records.deleted.length, 0);

  state = 'landed';
  const second = await batchLoop.runBatchLoopOnce(T0 + 71 * MINUTE, deps);
  assert.deepEqual(second.landed, [id]);
  assert.equal(records.deleted.length, 1);
});

test('a landing job that cannot be read is reported and never inferred', async () => {
  const world = makeWorld();
  const { id } = await closedBatch(world, ['lane-a']);
  await world.deps.mutate('programBatchSetState', {
    id, state: 'landing', commitSha: 'sha-land', landingJobId: 'job-7', updatedAt: new Date(T0).toISOString(),
  });
  const records = emptyRecords();
  const originalError = console.error;
  const reported = [];
  console.error = (...args) => { reported.push(args.map(String).join(' ')); };
  try {
    const summary = await batchLoop.runBatchLoopOnce(T0 + 70 * MINUTE, loopDeps(world, records, {
      readLandingJob: async () => { throw new Error('queue file mid-rename'); },
    }));
    assert.deepEqual(summary.landed, []);
    assert.deepEqual(summary.failed, []);
    assert.equal(storeRead.getBatch(world.db, id).state, 'landing');
    assert.ok(reported.some((line) => line.includes('landing job read failed')), 'the read failure is REPORTed');
  } finally {
    console.error = originalError;
  }
});

test('without a landing reader no `landing` batch is ever reconciled (the honest no-op)', async () => {
  const world = makeWorld();
  const { id } = await closedBatch(world, ['lane-a']);
  await world.deps.mutate('programBatchSetState', {
    id, state: 'landing', commitSha: 'sha-land', landingJobId: 'job-8', updatedAt: new Date(T0).toISOString(),
  });
  const records = emptyRecords();
  const summary = await batchLoop.runBatchLoopOnce(T0 + 70 * MINUTE, loopDeps(world, records));
  assert.deepEqual(summary, { integrated: [], landed: [], failed: [], errors: [] });
  assert.equal(storeRead.getBatch(world.db, id).state, 'landing');
  assert.equal(records.events.length, 0);
});

test('the ref owner falls back to the batch\'s own integration deps when no deleteBatchRef is wired', async () => {
  const world = makeWorld();
  const { id } = await closedBatch(world, ['lane-a']);
  await world.deps.mutate('programBatchSetState', {
    id, state: 'landing', commitSha: 'sha-land', landingJobId: 'job-9', updatedAt: new Date(T0).toISOString(),
  });
  const removals = [];
  const records = emptyRecords();
  const factory = integrationFactory(world, records);
  const deps = {
    db: world.db,
    mutate: world.deps.mutate,
    repoRoot: '/repo',
    integrationDeps: (batchId, row, env) => ({ ...factory(batchId, row, env), async deleteBatchRef(input) { removals.push(input); } }),
    readLandingJob: async (jobId) => ({ id: jobId, state: 'landed' }),
  };

  await batchLoop.runBatchLoopOnce(T0 + 70 * MINUTE, deps);

  assert.equal(removals.length, 1, 'the integrator that published the ref removes it');
  assert.equal(removals[0].ref, 'refs/heads/program-batch/' + id);
});

test('without a router the lanes are woken through the store, and a refused enqueue never undoes the landing', async () => {
  const world = makeWorld();
  const { id, tickets } = await closedBatch(world, ['lane-a']);
  await world.deps.mutate('programBatchSetState', {
    id, state: 'landing', commitSha: 'sha-land', landingJobId: 'job-9', updatedAt: new Date(T0).toISOString(),
  });
  const originalError = console.error;
  const reported = [];
  console.error = (...args) => { reported.push(args.map(String).join(' ')); };
  try {
    // No router → `wakeLane` writes the program event through the store; the mutation is refused here,
    // which must be REPORTed and must not roll the batch's `landed` state back.
    const mutate = (op, args) => {
      if (op === 'programEventEnqueue') throw new Error('events table missing');
      return world.deps.mutate(op, args);
    };
    const records = emptyRecords();
    const summary = await batchLoop.runBatchLoopOnce(T0 + 70 * MINUTE, {
      db: world.db,
      mutate,
      repoRoot: '/repo',
      integrationDeps: integrationFactory(world, records),
      readLandingJob: async (jobId) => ({ id: jobId, state: 'landed' }),
    });
    assert.deepEqual(summary.landed, [id]);
    assert.equal(storeRead.getBatch(world.db, id).state, 'landed');
    assert.equal(memberRow(world, id, tickets[0]).state, 'landed');
    assert.ok(reported.some((line) => line.includes('lane wake enqueue failed')));
  } finally {
    console.error = originalError;
  }
});

test('a landing reconcile failure is REPORTed and costs the other `landing` batches nothing', async () => {
  const world = makeWorld();
  const first = await closedBatch(world, ['lane-a']);
  const second = await closedBatch(world, ['lane-b']);
  await world.deps.mutate('programBatchSetState', { id: first.id, state: 'landing', commitSha: 'sha-1', landingJobId: 'job-1', updatedAt: new Date(T0).toISOString() });
  await world.deps.mutate('programBatchSetState', { id: second.id, state: 'landing', commitSha: 'sha-2', landingJobId: 'job-2', updatedAt: new Date(T0).toISOString() });
  const records = emptyRecords();
  const originalError = console.error;
  const reported = [];
  console.error = (...args) => { reported.push(args.map(String).join(' ')); };
  try {
    // The batch's own terminal write refuses for `first` only: the loop must report it and still land
    // the batch whose write it can make.
    const mutate = (op, args) => {
      if (op === 'programBatchSetState' && args.id === first.id) throw new Error('row locked');
      return world.deps.mutate(op, args);
    };
    const summary = await batchLoop.runBatchLoopOnce(T0 + 70 * MINUTE, {
      db: world.db,
      mutate,
      repoRoot: '/repo',
      integrationDeps: integrationFactory(world, records),
      readLandingJob: async (jobId) => ({ id: jobId, state: 'landed' }),
    });
    assert.deepEqual(summary.landed, [second.id]);
    assert.equal(summary.errors.length, 1);
    assert.equal(summary.errors[0].batch_id, first.id);
    assert.equal(summary.errors[0].stage, 'landing');
    assert.equal(storeRead.getBatch(world.db, first.id).state, 'landing', 'nothing was half-written');
    assert.ok(reported.some((line) => line.includes('landing reconcile failed')));
  } finally {
    console.error = originalError;
  }
});

test('a closed batch and a landing batch are handled in the SAME turn, landing first', async () => {
  const world = makeWorld();
  const waiting = await closedBatch(world, ['lane-a']);
  await world.deps.mutate('programBatchSetState', {
    id: waiting.id, state: 'landing', commitSha: 'sha-land', landingJobId: 'job-9', updatedAt: new Date(T0).toISOString(),
  });
  const fresh = await closedBatch(world, ['lane-b']);
  const records = emptyRecords();
  const order = [];
  const deps = loopDeps(world, records, {
    readLandingJob: async (jobId) => { order.push('read-job'); return { id: jobId, state: 'landed' }; },
    deleteBatchRef: async (input) => { order.push('delete-ref:' + input.ref); },
  });

  const summary = await batchLoop.runBatchLoopOnce(T0 + 70 * MINUTE, deps);

  assert.deepEqual(summary.landed, [waiting.id]);
  assert.deepEqual(summary.integrated, [fresh.id]);
  assert.equal(storeRead.getBatch(world.db, waiting.id).state, 'landed');
  assert.equal(storeRead.getBatch(world.db, fresh.id).state, 'gating');
  assert.equal(order[0], 'read-job', 'the cheap queue read comes before the gate');
});
