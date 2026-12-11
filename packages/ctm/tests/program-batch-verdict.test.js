'use strict';

// @test-inputs: ../lib/program/batch-verdict.js ../lib/program/batch-integrate.js ../lib/program/batch.js ../lib/program/store-read.js ../lib/storage/program-store.js ../lib/migrations/v64-program-store.js fixtures/program-batch-selection.json ../../../tools/check-isolated-commit.js ../../../tools/check-isolated-commit/

// What a batch does once its ONE gate
// has spoken.
//
// Tier: unit. Real SQLite (in memory) and the real store/read halves, but EVERY git, gate and landing
// step is a fake — no repository, no process, no port, no queue. The real-git half of the integrator
// is tests-integration/program-batch-integrate.test.js; this file never spawns anything.

const assert = require('node:assert/strict');
const test = require('node:test');
const path = require('node:path');
const fs = require('node:fs');
const Database = require('better-sqlite3');

const { createProgramStore } = require('../lib/storage/program-store');
const batch = require('../lib/program/batch');
const integrate = require('../lib/program/batch-integrate');
const verdict = require('../lib/program/batch-verdict');
const storeRead = require('../lib/program/store-read');
// The REAL isolated-commit rule, injected into the fake integration deps below (production asks the integrated
// tree's own script through `--classify-json`; a test is not in the payload and may load it).
const g6 = require('../../../tools/check-isolated-commit');

const OPEN_DBS = [];
test.after(() => {
  for (const db of OPEN_DBS) db.close();
});

const T0 = Date.parse('2026-11-06T00:00:00.000Z');
const MINUTE = 60_000;

// The CTM project directory's NAME, spelled ONCE and derived from this tree (the OSS
// export moves `packages/ctm/` to `packages/ctm/` and re-points only SOME spellings of it).
// The fixture stores its paths PROJECT-relative; every repo-root path in this file -- the fixture's
// rebuilt rows and the test's own member / failing-file literals alike -- comes from here, so the two
// sides can never be sent apart by a re-point that reaches only one of them.
const PROJECT_DIR = path.basename(path.resolve(__dirname, '..'));

/** `<project dir>/<segments…>`, repo-root relative (the spelling `tools/test-plan.js` emits). */
function projectPath(...segments) {
  return [PROJECT_DIR, ...segments].join('/');
}

/** The fixture's rows with this tree's project-dir prefix put back on `file` and every `via`. */
function withProjectDir(plan) {
  return {
    ...plan,
    dispositions: plan.dispositions.map((row) => ({
      ...row,
      file: projectPath(row.file),
      reasons: (row.reasons || []).map((reason) => (
        typeof reason.via === 'string' ? { ...reason, via: projectPath(reason.via) } : reason
      )),
    })),
  };
}

// The REAL selection receipt, copied from `node ../../tools/test-plan.js --root .. --base HEAD
// --mode worktree --json` (see the fixture's `_source`: tools/test-plan.js:577/594/667/704
// are the producer, and the gate's own logs/<id>.selection.json was read and cannot attribute).
const SELECTION = withProjectDir(JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', 'program-batch-selection.json'), 'utf8')));
const ROW = Object.fromEntries(SELECTION.dispositions.map((row) => [row.file, row]));

const TEST_FILE = projectPath('tests', 'program-batch.test.js');
const FALLBACK_ROW = projectPath('tests', 'landing-gate-telemetry.test.js');

/** The same world tests/program-batch{,-integrate}.test.js build, with per-lane changed paths. */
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
    /** A lane (plus its TL member) whose hand-in `paths` are exactly `paths`. */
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

/**
 * A batch mid-gate: `gating`, three shas, members `pending`, in hand-in order.
 * @param {{slug:string, paths:string[]}[]} specs
 */
async function gatingBatch(world, specs) {
  const tickets = [];
  for (const [index, spec] of specs.entries()) {
    world.setNow(T0 + index * MINUTE);
    tickets.push(world.lane(spec.slug, spec.paths));
  }
  for (const ticket of tickets) await handin(world, ticket);
  const batchId = batchIdOf(world);
  await world.deps.mutate('programBatchSetState', {
    id: batchId, state: 'gating', baseSha: 'base0', commitSha: 'sha1', followupSha: null, updatedAt: new Date(T0).toISOString(),
  });
  return { tickets, batchId };
}

/** The injected verdict deps: every step recorded, every answer scripted. */
function makeVerdictDeps(world, opts = {}) {
  const calls = { submit: [], reintegrate: [], gate: [], events: [] };
  const deps = {
    db: world.db,
    mutate: world.deps.mutate,
    now: world.deps.now,
    router: { async enqueue(event) { calls.events.push(event); } },
    async submitLanding(args) {
      calls.submit.push(args);
      return opts.submitResult === undefined ? { job_id: `job-${calls.submit.length}` } : opts.submitResult;
    },
    async reintegrate(batchId, input = {}) {
      calls.reintegrate.push({ batchId, ...input });
      const answer = opts.reintegrateVerdict ? opts.reintegrateVerdict(input) : 'PASS';
      return {
        verdict: answer,
        commit_sha: `reint${calls.reintegrate.length}`,
        failing_files: answer === 'FAIL' ? (opts.reintegrateFailingFiles || []) : [],
      };
    },
  };
  if (opts.gate) {
    deps.gate = async (batchId, input = {}) => {
      calls.gate.push({ batchId, members: input.members });
      const answer = opts.gate(input);
      return typeof answer === 'string' ? { verdict: answer, failing_files: [] } : answer;
    };
  }
  return { deps, calls };
}

function memberRow(world, batchId, ticketId) {
  return storeRead.listBatchMembers(world.db, batchId).find((row) => row.ticketId === ticketId);
}

// --- attribute ----------------------------------------------------------

test('attribute maps a failing test to the ONE member whose paths selected it (the real receipt)', () => {
  const members = [
    { ticketId: 'a', paths: [projectPath('lib', 'api', 'programs.js')] },
    { ticketId: 'b', paths: [projectPath('lib', 'program', 'batch.js')] },
    { ticketId: 'c', paths: [projectPath('lib', 'landing', 'queue.js')] },
  ];
  // The receipt's row for this test names lib/program/batch.js among its `via` paths — and only b
  // touched it.
  assert.deepEqual(verdict.attribute(SELECTION, [TEST_FILE], members), ['b']);
});

test('attribute reads `--explain` rows in all three accepted shapes', () => {
  const members = [{ ticketId: 'b', paths: [projectPath('lib', 'program', 'batch.js')] }];
  const row = ROW[TEST_FILE];
  const plan = { version: 1, dispositions: [row] };
  const tsv = { [TEST_FILE]: row.reasons };
  const asArray = [row];
  for (const shape of [SELECTION, plan, tsv, asArray]) {
    assert.deepEqual(verdict.attribute(shape, [TEST_FILE], members), ['b'], JSON.stringify(Object.keys(shape)));
  }
});

test('attribute implicates every member that selected the failing test (never exactly one for free)', () => {
  const members = [
    { ticketId: 'a', paths: [projectPath('lib', 'program', 'store-read.js')] },
    { ticketId: 'b', paths: [projectPath('lib', 'program', 'batch.js')] },
    { ticketId: 'c', paths: [projectPath('lib', 'api', 'programs.js')] },
  ];
  // Both a and b are in this test's `via` set, so neither is the culprit — the bisect decides.
  assert.deepEqual(verdict.attribute(SELECTION, [TEST_FILE], members), ['a', 'b']);
});

test('attribute implicates the member that changed the TEST itself', () => {
  const members = [{ ticketId: 'b', paths: [TEST_FILE] }];
  assert.deepEqual(verdict.attribute(SELECTION, [TEST_FILE], members), ['b']);
});

test('attribute answers [] (ambiguous) for every shape it cannot attribute', () => {
  const members = [{ ticketId: 'b', paths: [projectPath('lib', 'program', 'batch.js')] }];
  // (1) the GATE's own receipt (tools/test-gate.sh:114 / lib/landing/gate.js:226): counts, not paths.
  const gateReceipt = {
    contract: 1, verdict: 'FAIL', mode: 'changed', planBase: 'HEAD',
    files: { contract: 2, unit: 3, required: 12, covered: 10, missing: 2, selected: 12 },
    phases: [], phaseObligations: [],
  };
  assert.deepEqual(verdict.attribute(gateReceipt, [TEST_FILE], members), []);
  // (2) a failing file the receipt does not name at all.
  assert.deepEqual(verdict.attribute(SELECTION, [projectPath('tests', 'never-planned.test.js')], members), []);
  // (3) a row whose only reason is a fallback (`{fallback, uncertaintyRef}`) carries no path.
  assert.deepEqual(verdict.attribute(SELECTION, [FALLBACK_ROW], members), []);
  // (4) the failing file is in the receipt but no member owns it (a depth-3 lib/ path, nobody's diff).
  assert.deepEqual(verdict.attribute(SELECTION, [projectPath('tests-e2e', 'host-adoption.test.js')],
    [{ ticketId: 'b', paths: [projectPath('lib', 'program', 'batch.js')] }]), []);
  // (5) one unattributable file makes the WHOLE attribution unusable: never a partial guess.
  assert.deepEqual(verdict.attribute(SELECTION, [TEST_FILE, FALLBACK_ROW], members), []);
  // (6) degenerate inputs.
  assert.deepEqual(verdict.attribute(null, [TEST_FILE], members), []);
  assert.deepEqual(verdict.attribute(SELECTION, [], members), []);
  assert.deepEqual(verdict.attribute(SELECTION, [TEST_FILE], []), []);
});

test('attribute matches a lane-relative path to the repo-root path the plan names', () => {
  // A lane's `git diff --name-only` runs inside its own project directory, so its paths can be short.
  const members = [{ ticketId: 'b', paths: ['lib/program/batch.js'] }];
  assert.deepEqual(verdict.attribute(SELECTION, [TEST_FILE], members), ['b']);
  // …but a bare basename matches nothing: that would be a fabrication, not an attribution.
  assert.deepEqual(verdict.attribute(SELECTION, [TEST_FILE], [{ ticketId: 'b', paths: ['batch.js'] }]), []);
});

// --- PASS is a landing, never a second gate -----------------------------------------------

test('PASS makes exactly ONE urgent landing submit and runs NO gate', async () => {
  const world = makeWorld();
  const { batchId } = await gatingBatch(world, [
    { slug: 'lane-a', paths: [projectPath('lib', 'api', 'programs.js')] },
    { slug: 'lane-b', paths: [projectPath('lib', 'program', 'batch.js')] },
  ]);
  const run = makeVerdictDeps(world);

  const decision = await verdict.onGateVerdict(batchId, { verdict: 'PASS' }, run.deps);

  assert.equal(decision.decision, 'submit');
  assert.equal(run.calls.submit.length, 1, 'exactly one landing submit');
  assert.equal(run.calls.submit[0].priority, 'urgent', 'the fast path wants urgent');
  assert.equal(run.calls.submit[0].tip, 'sha1', 'the batch commit is the tip (no follow-up here)');
  assert.equal(run.calls.submit[0].batchId, batchId);
  assert.equal(run.calls.reintegrate.length, 0, 'no second gate');
  assert.equal(run.calls.gate.length, 0, 'no second gate');

  const row = storeRead.getBatch(world.db, batchId);
  assert.equal(row.state, 'landing');
  assert.equal(row.landingJobId, 'job-1');
  assert.equal(row.evidence.verdict, 'PASS');
  assert.equal(row.evidence.landing.tip, 'sha1');
  assert.equal(row.evidence.landing.priority, 'urgent');
});

test('a replayed PASS never spends a SECOND landing submit', async () => {
  const world = makeWorld();
  const { batchId } = await gatingBatch(world, [{ slug: 'lane-a', paths: ['x.js'] }]);
  const run = makeVerdictDeps(world);

  await verdict.onGateVerdict(batchId, { verdict: 'PASS' }, run.deps);
  const again = await verdict.onGateVerdict(batchId, { verdict: 'PASS' }, run.deps);

  assert.equal(run.calls.submit.length, 1, 'exactly one, not two');
  assert.equal(again.decision, 'submit');
  assert.equal(storeRead.getBatch(world.db, batchId).state, 'landing');
});

test('PASS lands the FOLLOW-UP commit when the integrator made one', async () => {
  const world = makeWorld();
  const { batchId } = await gatingBatch(world, [{ slug: 'lane-a', paths: ['x.js'] }]);
  await world.deps.mutate('programBatchSetState', {
    id: batchId, state: 'gating', commitSha: 'sha1', followupSha: 'sha2', updatedAt: new Date(T0).toISOString(),
  });
  const run = makeVerdictDeps(world);

  await verdict.onGateVerdict(batchId, { verdict: 'PASS' }, run.deps);

  assert.equal(run.calls.submit[0].tip, 'sha2', 'the follow-up sits on top of the batch commit');
});

test('a batch that never integrated cannot be landed, and a bad verdict is refused', async () => {
  const world = makeWorld();
  const { batchId } = await gatingBatch(world, [{ slug: 'lane-a', paths: ['x.js'] }]);
  const run = makeVerdictDeps(world);

  await assert.rejects(() => verdict.onGateVerdict('no-such-batch', { verdict: 'PASS' }, run.deps), /Unknown program batch/);
  await assert.rejects(() => verdict.onGateVerdict(batchId, { verdict: 'MAYBE' }, run.deps), /PASS or FAIL/);
  await assert.rejects(() => verdict.onGateVerdict(batchId, {}, {}), /deps.db is required/);
  assert.equal(run.calls.submit.length, 0);
});

// --- One implicated member -> eject it, wake its lane, re-gate the rest ONCE ---------------

test('a test selected only by member B ejects B, wakes B, and re-gates the rest exactly once', async () => {
  const world = makeWorld();
  const { tickets, batchId } = await gatingBatch(world, [
    { slug: 'lane-a', paths: [projectPath('lib', 'api', 'programs.js')] },
    { slug: 'lane-b', paths: [projectPath('lib', 'program', 'batch.js')] },
    { slug: 'lane-c', paths: [projectPath('lib', 'landing', 'queue.js')] },
  ]);
  const [a, b, c] = tickets;
  // The round's verdict is the re-integration commit's own answer, so the scripted
  // round is FAILED here — the eject-and-regate itself is what this test pins. (A PASSED round now
  // lands the batch: see "a PASSED re-gate round lands" below.)
  const run = makeVerdictDeps(world, { gate: () => 'FAIL' });

  const decision = await verdict.onGateVerdict(batchId, {
    verdict: 'FAIL', failingFiles: [TEST_FILE], selection: SELECTION,
  }, run.deps);

  assert.equal(decision.decision, 'eject_and_regate');
  // B is ejected, with its own eject_reason, and nobody else is.
  const ejected = memberRow(world, batchId, b);
  assert.equal(ejected.state, 'ejected');
  assert.deepEqual(JSON.parse(ejected.ejectReason), { reason: 'gate_failed', failingFiles: [TEST_FILE] });
  assert.equal(memberRow(world, batchId, a).state, 'pending');
  assert.equal(memberRow(world, batchId, c).state, 'pending');
  // B's lane is woken with the failing test names (a `lane.stage` program event).
  assert.equal(run.calls.events.length, 1);
  assert.equal(run.calls.events[0].kind, 'lane.stage');
  assert.equal(run.calls.events[0].target, 'sess-lane-b');
  assert.equal(run.calls.events[0].programId, world.programId);
  assert.equal(run.calls.events[0].payload.reason, 'gate_failed');
  assert.deepEqual(run.calls.events[0].payload.failing_files, [TEST_FILE]);
  assert.equal(run.calls.events[0].payload.lane, 'lane-b');
  // Exactly ONE re-gate, over the remaining members, and — because that round FAILED — no landing
  // submit — the batch's ONE submit is spent only by a round that PASSED.
  assert.equal(run.calls.reintegrate.length, 1);
  assert.deepEqual(run.calls.reintegrate[0].members, [a, c]);
  assert.equal(run.calls.reintegrate[0].reason, 'gate_failed');
  assert.equal(run.calls.submit.length, 0);
  // attempt is bumped, and the evidence records the ejection and the round.
  const row = storeRead.getBatch(world.db, batchId);
  assert.equal(row.attempt, 1);
  assert.equal(row.evidence.verdict_reason, 'gate_failed');
  assert.equal(row.evidence.ejections.length, 1);
  assert.equal(row.evidence.ejections[0].ticket_id, b);
  assert.equal(row.evidence.gate_budget.used, 1);
});

// --- A PASSED RE-GATE ROUND LANDS --------------------------------------

test('a PASSED re-gate round after the eject lands the batch — exactly ONE submit', async () => {
  const world = makeWorld();
  const { tickets, batchId } = await gatingBatch(world, [
    { slug: 'lane-a', paths: [projectPath('lib', 'api', 'programs.js')] },
    { slug: 'lane-b', paths: [projectPath('lib', 'program', 'batch.js')] },
    { slug: 'lane-c', paths: [projectPath('lib', 'landing', 'queue.js')] },
  ]);
  const [a, b, c] = tickets;
  // The round PASSES: ejecting B left a remainder the round's own commit proved.
  const run = makeVerdictDeps(world);

  const decision = await verdict.onGateVerdict(batchId, {
    verdict: 'FAIL', failingFiles: [TEST_FILE], selection: SELECTION,
  }, run.deps);

  assert.equal(decision.decision, 'submit', 'a proven remainder lands');
  // Still exactly one re-gate, and still the ONE submit of the batch — with the ROUND's tip.
  assert.equal(run.calls.reintegrate.length, 1);
  assert.deepEqual(run.calls.reintegrate[0].members, [a, c]);
  assert.equal(run.calls.submit.length, 1);
  assert.equal(run.calls.submit[0].batchId, batchId);
  assert.equal(run.calls.submit[0].priority, 'urgent');
  // The tip is the ROUND's commit — the one the integrator wrote on the row (`commit_sha`; its own
  // assertion lives in the real-integrate test below), never the failed round's.
  assert.equal(run.calls.submit[0].tip, 'sha1');
  const row = storeRead.getBatch(world.db, batchId);
  assert.equal(row.state, 'landing');
  assert.equal(row.landingJobId, 'job-1');
  assert.equal(row.evidence.verdict, 'PASS');
  assert.equal(row.evidence.verdict_reason, 'gate_passed');
  assert.equal(row.evidence.landing.job_id, 'job-1');
  // The round's bookkeeping survives the landing write: what the batch spent to get here is not erased.
  assert.equal(row.evidence.gate_budget.used, 1);
  assert.equal(row.evidence.gate_budget.total_reintegrations, 1);
  assert.equal(row.evidence.gate_budget.rounds.length, 1);
  assert.equal(row.evidence.ejections.length, 1);
  assert.equal(row.evidence.ejections[0].ticket_id, b);
  assert.equal(row.evidence.reintegration.verdict, 'PASS');
  // A replayed round verdict never spends a second submit (the idempotency above, reached through the
  // new path: the batch is already `landing`).
  const again = await verdict.onGateVerdict(batchId, { verdict: 'PASS' }, run.deps);
  assert.equal(again.decision, 'submit');
  assert.equal(run.calls.submit.length, 1, 'exactly one submit per batch, replayed or not');
  assert.equal(storeRead.getBatch(world.db, batchId).state, 'landing');
});

test('only ONE eject-and-regate per batch: a second FAIL bisects instead', async () => {
  const world = makeWorld();
  const { tickets, batchId } = await gatingBatch(world, [
    { slug: 'lane-a', paths: [projectPath('lib', 'api', 'programs.js')] },
    { slug: 'lane-b', paths: [projectPath('lib', 'program', 'batch.js')] },
    { slug: 'lane-c', paths: [projectPath('lib', 'landing', 'queue.js')] },
  ]);
  const [a, b, c] = tickets;
  const run = makeVerdictDeps(world, { gate: () => 'FAIL' });

  const first = await verdict.onGateVerdict(batchId, { verdict: 'FAIL', failingFiles: [TEST_FILE], selection: SELECTION }, run.deps);
  assert.equal(first.decision, 'eject_and_regate');
  const second = await verdict.onGateVerdict(batchId, { verdict: 'FAIL', failingFiles: [TEST_FILE], selection: SELECTION }, run.deps);

  assert.equal(second.decision, 'bisect', 'the re-gate failed, so the batch bisects');
  // The eject round reads its verdict through `deps.gate` too (its own re-integration commit
  // IS that round's gate), so rounds and re-integrations line up one-for-one: the eject round,
  // then the bisect round over the remainder of two.
  assert.equal(run.calls.reintegrate.length, 2, 'one re-gate per round');
  assert.equal(run.calls.gate.length, run.calls.reintegrate.length, 'one gate read per round');
  const row = storeRead.getBatch(world.db, batchId);
  assert.equal(row.evidence.ejections.length, 1, 'no second ejection by attribution');
  assert.ok(row.evidence.gate_budget.limit <= Math.ceil(Math.log2(2)), 'the bisect budget is over the remainder');
  // The bisect ends the batch: a failed batch is re-openable by hand, never silently retried.
  const states = [a, b, c].map((ticket) => memberRow(world, batchId, ticket).state);
  assert.equal(states.filter((state) => state === 'ejected').length, 2);
});

test('two members implicated means ambiguous: no ejection, straight to bisect', async () => {
  const world = makeWorld();
  const { tickets, batchId } = await gatingBatch(world, [
    { slug: 'lane-a', paths: [projectPath('lib', 'program', 'store-read.js')] },
    { slug: 'lane-b', paths: [projectPath('lib', 'program', 'batch.js')] },
  ]);
  const [a, b] = tickets;
  const run = makeVerdictDeps(world, { gate: () => 'FAIL' });

  const decision = await verdict.onGateVerdict(batchId, { verdict: 'FAIL', failingFiles: [TEST_FILE], selection: SELECTION }, run.deps);

  assert.equal(decision.decision, 'bisect');
  // The single re-integration here IS the first bisect round, not an eject-and-regate.
  assert.equal(run.calls.reintegrate[0].reason, 'bisect');
  assert.equal(run.calls.reintegrate[0].members.length < 2, true, 'a bisect round gates a PROPER subset');
  assert.equal(memberRow(world, batchId, b).state, 'pending', 'the unchallenged half is not blamed');
});

// --- Bisect, at most ceil(log2 n) further gates -------------------------------------------

test('an ambiguous failure over n = 5 bisects in at most ceil(log2 5) = 3 gates and ejects the culprit', async () => {
  const world = makeWorld();
  const { tickets, batchId } = await gatingBatch(world, [
    { slug: 'lane-a', paths: ['files/a.js'] },
    { slug: 'lane-b', paths: ['files/b.js'] },
    { slug: 'lane-c', paths: ['files/c.js'] },
    { slug: 'lane-d', paths: ['files/d.js'] },
    { slug: 'lane-e', paths: ['files/e.js'] },
  ]);
  const culprit = tickets[0]; // the FIRST member: every halving keeps it, so the budget is fully used
  // A gate that FAILs iff the gated half still contains the culprit — the property a real gate has.
  const run = makeVerdictDeps(world, { gate: (input) => (input.members.includes(culprit) ? 'FAIL' : 'PASS') });

  const decision = await verdict.onGateVerdict(batchId, {
    verdict: 'FAIL', failingFiles: [FALLBACK_ROW], selection: SELECTION,
  }, run.deps);

  assert.equal(decision.decision, 'bisect');
  const row = storeRead.getBatch(world.db, batchId);
  assert.equal(row.evidence.gate_budget.limit, Math.ceil(Math.log2(5)), 'ceil(log2 5) = 3');
  assert.equal(row.evidence.gate_budget.used, 3, 'the worst case spends the whole budget');
  assert.equal(run.calls.reintegrate.length, 3, 'at most ceil(log2 5) = 3 further gates');
  assert.equal(run.calls.gate.length, 3);
  assert.equal(memberRow(world, batchId, culprit).state, 'ejected', 'the planted culprit is ejected');
  assert.equal(row.evidence.ejections.length, 1);
  assert.equal(row.state, 'failed');
  assert.equal(row.closedReason, 'gate_failed');
  // Every round gated a PROPER subset, in halves, and one round at a time.
  assert.deepEqual(run.calls.gate.map((call) => call.members.length), [3, 2, 1]);
});

test('the verdict may come from the re-integration itself (no deps.gate wired)', async () => {
  const world = makeWorld();
  const { tickets, batchId } = await gatingBatch(world, [
    { slug: 'lane-a', paths: ['files/a.js'] },
    { slug: 'lane-b', paths: ['files/b.js'] },
    { slug: 'lane-c', paths: ['files/c.js'] },
  ]);
  const culprit = tickets[1]; // the SECOND member: two halvings reach it
  const run = makeVerdictDeps(world, {
    reintegrateVerdict: (input) => (input.members.includes(culprit) ? 'FAIL' : 'PASS'),
  });

  const decision = await verdict.onGateVerdict(batchId, {
    verdict: 'FAIL', failingFiles: [FALLBACK_ROW], selection: SELECTION,
  }, run.deps);

  assert.equal(decision.decision, 'bisect');
  assert.equal(run.calls.reintegrate.length, 2, 'half, then the remaining half');
  assert.equal(memberRow(world, batchId, culprit).state, 'ejected');
  assert.equal(storeRead.getBatch(world.db, batchId).evidence.gate_budget.used, 2);
});

// --- the production wiring seams (no process is spawned here) --------------------------------------

test('the production wiring refuses a branchless landing submit and a gate with no integration', async () => {
  const world = makeWorld();
  const deps = verdict.productionVerdictDeps({ repoRoot: '/repo', store: { db: world.db, mutate: world.deps.mutate } });

  // `land submit` resolves the tip from a REF, so a branchless submit is a caller bug, not a spawn.
  // The production `submitLanding` always HAS a branch (see the test below), so the guard
  // is proven where it lives: `landSubmit` is the one place that spawns, and it refuses first.
  await assert.rejects(() => verdict.landSubmit({ repoRoot: '/repo' }), /needs the branch/);
  // A split's gate IS its re-integration commit: gating without one is refused, never invented.
  await assert.rejects(() => deps.gate('b1', {}), /re-integration commit/);
  assert.deepEqual(await deps.gate('b1', { integration: { verdict: 'fail', failing_files: ['a.js'] } }),
    { verdict: 'FAIL', failing_files: ['a.js'] });
  // `branchFor` names the ref PER BATCH (one dep set can land any batch) — proven without spawning
  // anything: the lookup runs before the spawn would.
  const perBatch = verdict.productionVerdictDeps({
    repoRoot: '/repo', store: {}, branchFor: (batchId) => { throw new Error(`looked-up:${batchId}`); },
  });
  await assert.rejects(() => perBatch.submitLanding({ batchId: 'b7' }), /looked-up:b7/);
});

// --- The batch ref the PASS submit names ----------------------------------------------------

test('PASS submits with --branch program-batch/<id>, and NO branch comes from the caller', async () => {
  const world = makeWorld();
  const { batchId } = await gatingBatch(world, [{ slug: 'lane-a', paths: ['x.js'] }]);
  const run = makeVerdictDeps(world);

  // The caller hands in a VERDICT and nothing else — no branch, no ref, no tip.
  await verdict.onGateVerdict(batchId, { verdict: 'PASS' }, run.deps);

  // (1) The ONE submit names the branch whose tip is the batch proof: `--branch program-batch/<id>`.
  assert.equal(run.calls.submit.length, 1);
  assert.equal(run.calls.submit[0].branch, `program-batch/${batchId}`);
  assert.equal(run.calls.submit[0].tip, 'sha1');
  // The production deps pass that branch straight to `bin/land.js submit --branch <branch>` (landSubmit
  // is the only spawn, and it takes the value verbatim).

  // (2) Production resolves it from the row: the ref the integrator published (`evidence.batch_ref`),
  // else the name it publishes under — so the landing queue can always resolve the tip.
  const deps = verdict.productionVerdictDeps({ repoRoot: '/repo', store: { db: world.db, mutate: world.deps.mutate } });
  assert.equal(deps.branchFor(batchId), `program-batch/${batchId}`, 'nothing recorded -> the published name');
  assert.equal(verdict.batchBranchFor({ db: world.db }, 'bat_never_integrated'), 'program-batch/bat_never_integrated');
  const row = storeRead.getBatch(world.db, batchId);
  await world.deps.mutate('programBatchSetState', {
    id: batchId,
    state: row.state,
    evidence: { ...row.evidence, batch_ref: 'program-batch/renamed-by-the-publisher' },
    updatedAt: new Date(T0).toISOString(),
  });
  assert.equal(deps.branchFor(batchId), 'program-batch/renamed-by-the-publisher', 'the RECORDED ref wins');
  // …and the ROW-based reading `submitOnPass` uses says the same thing.
  assert.equal(verdict.batchBranchOfRow(storeRead.getBatch(world.db, batchId)), 'program-batch/renamed-by-the-publisher');
  assert.equal(verdict.batchBranchOfRow(undefined), '');
  // One name, one owner: the verdict half asks the integrator for it.
  assert.equal(verdict.batchRefNameOf(batchId), integrate.batchRefName(batchId));
  assert.equal(verdict.batchRefSpecOf(batchId), integrate.batchRefSpec(batchId));
});

test('a batch that ends failed deletes its published ref (refs never accumulate)', async () => {
  const world = makeWorld();
  const { batchId } = await gatingBatch(world, [{ slug: 'lane-a', paths: ['files/a.js'] }]);
  const run = makeVerdictDeps(world);
  run.deps.repoRoot = '/repo'; // productionVerdictDeps sets it; the injected deps above do not
  const deleted = [];
  run.deps.deleteBatchRef = async (args) => { deleted.push(args); return null; };

  // One member implicated, but there is no remainder to re-gate, so the elimination branch ejects it
  // and the batch is `failed`.
  const decision = await verdict.onGateVerdict(batchId, {
    verdict: 'FAIL', failingFiles: [TEST_FILE], selection: SELECTION,
  }, run.deps);

  assert.equal(decision.decision, 'bisect');
  assert.equal(storeRead.getBatch(world.db, batchId).state, 'failed');
  assert.deepEqual(deleted, [{ repoRoot: '/repo', ref: `refs/heads/program-batch/${batchId}` }]);
  assert.equal(verdict.batchRefSpecOf(batchId), `refs/heads/program-batch/${batchId}`);
});

test('a ref removal that itself fails never turns a failed batch into a throw', async () => {
  const world = makeWorld();
  const { batchId } = await gatingBatch(world, [{ slug: 'lane-a', paths: ['files/a.js'] }]);
  const run = makeVerdictDeps(world);
  run.deps.deleteBatchRef = async () => { throw new Error('could not lock ref'); };

  const decision = await verdict.onGateVerdict(batchId, {
    verdict: 'FAIL', failingFiles: [TEST_FILE], selection: SELECTION,
  }, run.deps);

  assert.equal(decision.decision, 'bisect');
  assert.equal(storeRead.getBatch(world.db, batchId).state, 'failed');
});

test('the production deleteBatchRef delegates to the integrator\'s own git step', async () => {
  const calls = [];
  const deps = verdict.productionVerdictDeps({
    repoRoot: '/repo',
    store: {},
    integrationDeps: { deleteBatchRef: async (args) => { calls.push(args); return 'gone'; } },
  });
  assert.equal(await deps.deleteBatchRef({ ref: 'refs/heads/program-batch/bat_1' }), 'gone');
  assert.deepEqual(calls, [{ repoRoot: '/repo', ref: 'refs/heads/program-batch/bat_1' }]);
  // A caller-supplied integration dep set without one: nothing to delegate to, and no invented git call.
  const bare = verdict.productionVerdictDeps({ repoRoot: '/repo', store: {}, integrationDeps: {} });
  assert.equal(await bare.deleteBatchRef({ ref: 'refs/heads/program-batch/bat_1' }), null);
});

// --- The re-integration DOOR --------------------------------------------
//
// The rounds used to be unreachable: `ejectAndRegate`/`bisect` reintegrate a batch that the integrator
// already put in `gating`, and `integrate()` refuses that state. These three tests run the rounds over
// the REAL `integrate()` (fake git deps) through the PRODUCTION wiring, so the flag — and the whole
// path behind it — is what is under test, not a hand-written stand-in.

test('(i): eject-and-regate re-integrates the REMAINDER through the real integrate()', async () => {
  const world = makeWorld();
  const { tickets, batchId } = await gatingBatch(world, [
    { slug: 'lane-a', paths: [projectPath('lib', 'api', 'programs.js')] },
    { slug: 'lane-b', paths: [projectPath('lib', 'program', 'batch.js')] },
    { slug: 'lane-c', paths: [projectPath('lib', 'landing', 'queue.js')] },
  ]);
  const [a, b, c] = tickets;
  const integration = makeIntegration(world);
  const deps = verdict.productionVerdictDeps({
    repoRoot: '/repo',
    store: { db: world.db, mutate: world.deps.mutate },
    integrationDeps: integration.deps,
  });
  // The round PASSES here (the real integrate() committed), so the batch lands the round's own
  // tip — the ONE submit is faked, because a real `land submit` is out of scope for a unit test.
  const submitted = [];
  deps.submitLanding = async (args) => { submitted.push(args); return { job_id: 'job-round-1' }; };

  const decision = await verdict.onGateVerdict(batchId, {
    verdict: 'FAIL', failingFiles: [TEST_FILE], selection: SELECTION,
  }, deps);

  assert.equal(decision.decision, 'submit');
  // B owns the failing test, so B is the one ejected and the round integrates a, c ONLY.
  assert.equal(memberRow(world, batchId, b).state, 'ejected');
  assert.equal(integration.commits.length, 1, 'the round committed (a fresh worktree from current main)');
  const message = integration.commits[0].message;
  assert.match(message, /integrate 2 lane change\(s\)/);
  assert.ok(message.includes(a) && message.includes(c), 'exactly the remainder');
  assert.ok(!message.includes(b), 'never the ejected member');
  // The re-integration left the row on ITS OWN commit, the attempt was bumped, and that commit is the
  // tip the ONE submit names — the round reached past `batch_already_integrated`.
  const row = storeRead.getBatch(world.db, batchId);
  assert.equal(row.state, 'landing');
  assert.equal(row.attempt, 1);
  assert.equal(row.commitSha, 'sha1', 'the round\'s own commit, not the failed round\'s');
  assert.equal(row.evidence.reintegration.verdict, 'PASS');
  assert.equal(row.evidence.reintegration.commit_sha, 'sha1');
  assert.equal(submitted.length, 1);
  assert.equal(submitted[0].tip, 'sha1');
  assert.equal(memberRow(world, batchId, a).state, 'merged');
  assert.equal(memberRow(world, batchId, c).state, 'merged');
});

test('(i): every BISECT round re-integrates its half through the real integrate()', async () => {
  const world = makeWorld();
  const { tickets, batchId } = await gatingBatch(world, [
    { slug: 'lane-a', paths: ['files/a.js'] },
    { slug: 'lane-b', paths: ['files/b.js'] },
    { slug: 'lane-c', paths: ['files/c.js'] },
    { slug: 'lane-d', paths: ['files/d.js'] },
  ]);
  const culprit = tickets[0]; // every halving keeps it, so the budget is fully used
  const integration = makeIntegration(world);
  const deps = verdict.productionVerdictDeps({
    repoRoot: '/repo',
    store: { db: world.db, mutate: world.deps.mutate },
    integrationDeps: integration.deps,
  });
  // A gate that FAILs iff the gated half still holds the culprit — the property a real gate has.
  const gated = [];
  deps.gate = async (id, input = {}) => {
    gated.push(input.members);
    return { verdict: input.members.includes(culprit) ? 'FAIL' : 'PASS', failing_files: [] };
  };

  const decision = await verdict.onGateVerdict(batchId, {
    verdict: 'FAIL', failingFiles: [FALLBACK_ROW], selection: SELECTION,
  }, deps);

  assert.equal(decision.decision, 'bisect');
  assert.equal(integration.commits.length, 2, 'ceil(log2 4) = 2 rounds, each one real integration');
  assert.deepEqual(gated.map((half) => half.length), [2, 1]);
  assert.equal(memberRow(world, batchId, culprit).state, 'ejected');
  const row = storeRead.getBatch(world.db, batchId);
  assert.equal(row.evidence.gate_budget.used, 2);
  assert.equal(row.state, 'failed', 'the batch ends failed — and a failed batch is re-integrable by hand');
});

test('(i): the production reintegrate passes the flag, and a fail-closed round is a FAIL verdict', async () => {
  const world = makeWorld();
  const { tickets, batchId } = await gatingBatch(world, [
    { slug: 'lane-a', paths: ['files/a.js'] },
    { slug: 'lane-b', paths: ['files/b.js'] },
  ]);
  const [a] = tickets;
  const integration = makeIntegration(world);
  const failing = {
    ...integration.deps,
    generators: ['exit 3'],
    async runGenerator() { return { ok: false, code: 3, stdout: '', stderr: 'boom\n' }; },
  };
  const deps = verdict.productionVerdictDeps({
    repoRoot: '/repo',
    store: { db: world.db, mutate: world.deps.mutate },
    integrationDeps: failing,
  });

  // (1) The flag is what makes a `gating` batch reachable at all: without it `integrate` refuses, and
  // the production wiring would rethrow that ProgramError out of the round.
  await assert.rejects(
    integrate.integrate(batchId, { worktreeRoot: '/repo', members: [a] }, failing),
    (error) => error && error.code === 'batch_already_integrated',
  );
  // (2) With it, a round that fails closed is the round's FAIL — never a PASS with a null sha.
  const answer = await deps.reintegrate(batchId, { members: [a], reason: 'bisect' });
  assert.equal(answer.verdict, 'FAIL');
  assert.equal(answer.commit_sha, null);
  assert.deepEqual(answer.failing_files, []);
  assert.equal(answer.reason, 'generator_failed');
  assert.equal(integration.commits.length, 0, 'a fail-closed round commits nothing');
  assert.equal(storeRead.getBatch(world.db, batchId).state, 'failed');
});

test('the decision vocabulary is closed, and a failed batch stays re-integrable', () => {
  assert.deepEqual(verdict.DECISIONS, { SUBMIT: 'submit', EJECT_AND_REGATE: 'eject_and_regate', BISECT: 'bisect', FAILED: 'failed' });
  assert.equal(verdict.LANDING_PRIORITY, 'urgent', 'the fast path wants urgent');
  // A batch this module ends (`flake_suspected`, or a spent bisect budget) is NOT one of the states
  // `integrate` refuses, so a human re-decision can always re-integrate it.
  assert.equal(integrate.INTEGRATED_STATES.includes('failed'), false);
  assert.deepEqual([...verdict.LIVE_MEMBER_STATES], ['pending', 'merged']);
});

// --- the flake rule ------------------------------------------------------------------------------

test('flake: every split passes -> failed/flake_suspected, and NOTHING is quarantined', async () => {
  const world = makeWorld();
  const { tickets, batchId } = await gatingBatch(world, [
    { slug: 'lane-a', paths: ['files/a.js'] },
    { slug: 'lane-b', paths: ['files/b.js'] },
    { slug: 'lane-c', paths: ['files/c.js'] },
  ]);
  const run = makeVerdictDeps(world, { gate: () => 'PASS' });

  const decision = await verdict.onGateVerdict(batchId, {
    verdict: 'FAIL', failingFiles: [TEST_FILE], selection: SELECTION,
  }, run.deps);

  assert.equal(decision.decision, 'failed');
  assert.equal(decision.reason, 'flake_suspected');
  const row = storeRead.getBatch(world.db, batchId);
  assert.equal(row.state, 'failed');
  assert.equal(row.closedReason, 'flake_suspected');
  assert.equal(row.evidence.verdict_reason, 'flake_suspected');
  // The pointer to the deflake rule, with auto_quarantined false: a human decides, with evidence.
  assert.equal(row.evidence.deflake.auto_quarantined, false);
  assert.match(row.evidence.deflake.command, /tools\/deflake\.sh/);
  assert.match(row.evidence.deflake.ledger, /quarantine\.json$/);
  // No member is blamed, nowhere is skipped, and no landing submit happened.
  for (const ticket of tickets) assert.equal(memberRow(world, batchId, ticket).state, 'pending');
  assert.equal(row.evidence.ejections, undefined);
  assert.equal(run.calls.submit.length, 0);
  assert.equal(run.calls.events.length, 0, 'no lane was woken, because no lane was blamed');
  // The point of the rule: an unreadable/absent flake is never turned into a passing gate.
  assert.equal(fs.existsSync(path.join(__dirname, 'quarantine.json')), true, 'the ledger exists, untouched');
});

// --- the hook point: the batch commit's hook IS the verdict ----------------------------------------

/** A fake integration with just the steps `integrate` needs; every step is recorded. */
function makeIntegration(world, opts = {}) {
  const commits = [];
  const deps = {
    db: world.db,
    mutate: world.deps.mutate,
    now: world.deps.now,
    baseBranch: 'main',
    repoRoot: '/repo',
    generators: [],
    async createIntegrationWorktree() { return { dir: '/tmp/wt/land-batch', baseSha: 'base0' }; },
    async mergeMember() { return { ok: true }; },
    async abortMerge() {},
    async resetWorktreeToBase() {},
    async changedFiles() { return [projectPath('lib', 'api', 'a.js')]; },
    // The isolated-commit rule runs through the same injected-rule seam production uses (tests are
    // not in the npm payload, so they may load the repo-root script).
    async classifyIsolated({ files }) {
      return integrate.splitIsolatedChanges(files, g6);
    },
    async runGenerator() { return { ok: true, code: 0, stdout: '', stderr: '' }; },
    async commit({ files, message }) {
      commits.push({ files, message });
      return { sha: `sha${commits.length}` };
    },
    async removeWorktree() {},
  };
  if (opts.onGateVerdict) deps.onGateVerdict = opts.onGateVerdict;
  return { deps, commits };
}

test('the batch commit hook is the ONE gate: integrate hands its PASS to onGateVerdict, which lands the batch', async () => {
  const world = makeWorld();
  world.setNow(T0);
  const a = world.lane('lane-a', [projectPath('lib', 'api', 'a.js')]);
  const b = world.lane('lane-b', [projectPath('lib', 'program', 'batch.js')]);
  await handin(world, a);
  await handin(world, b);
  const batchId = batchIdOf(world);

  const seen = [];
  const run = makeVerdictDeps(world);
  const integration = makeIntegration(world, {
    onGateVerdict: async (input) => {
      seen.push(input);
      // The commit hook PASSED (deps.commit resolved), so this is the batch's one verdict.
      await verdict.onGateVerdict(input.batchId, { verdict: 'PASS' }, run.deps);
    },
  });

  const result = await integrate.integrate(batchId, { worktreeRoot: '/repo' }, integration.deps);

  assert.equal(integration.commits.length, 1, 'one batch commit, whose hook ran once');
  assert.deepEqual(seen, [{ batchId, commitSha: 'sha1', followupSha: null, programId: world.programId }]);
  assert.equal(run.calls.submit.length, 1);
  assert.equal(run.calls.submit[0].tip, 'sha1');
  assert.equal(run.calls.reintegrate.length, 0, 'the PASS path never gates again');
  // The row is `landing`, and the integrator's own answer agrees with the row.
  assert.equal(storeRead.getBatch(world.db, batchId).state, 'landing');
  assert.equal(result.state, 'landing');
  assert.equal(result.commit_sha, 'sha1');
});

test('without the onGateVerdict dep the integrator gates state only, with no verdict handling', async () => {
  const world = makeWorld();
  world.setNow(T0);
  const a = world.lane('lane-a', [projectPath('lib', 'api', 'a.js')]);
  await handin(world, a);
  const batchId = batchIdOf(world);
  const integration = makeIntegration(world);

  const result = await integrate.integrate(batchId, { worktreeRoot: '/repo' }, integration.deps);

  assert.equal(result.state, 'gating');
  assert.equal(storeRead.getBatch(world.db, batchId).state, 'gating');
});

test('a re-integration of a SUBSET gates only those members (the reader takes one half at a time)', async () => {
  const world = makeWorld();
  world.setNow(T0);
  const a = world.lane('lane-a', ['files/a.js']);
  const b = world.lane('lane-b', ['files/b.js']);
  const c = world.lane('lane-c', ['files/c.js']);
  for (const ticket of [a, b, c]) await handin(world, ticket);
  const batchId = batchIdOf(world);
  const integration = makeIntegration(world);

  const result = await integrate.integrate(batchId, { worktreeRoot: '/repo', members: [a, c] }, integration.deps);

  assert.equal(result.size, 2, 'the subset, not the batch');
  assert.equal(result.state, 'gating');
  const row = storeRead.getBatch(world.db, batchId);
  assert.deepEqual(row.evidence.members, [a, c]);
  assert.equal(row.evidence.members_subset, true);
  assert.equal(memberRow(world, batchId, b).state, 'pending', 'b was not in this tree');
  assert.equal(integrate.filterMembers([{ ticketId: a }, { ticketId: b }], [b]).length, 1);
  assert.equal(integrate.filterMembers([{ ticketId: a }, { ticketId: b }], undefined).length, 2);
});
