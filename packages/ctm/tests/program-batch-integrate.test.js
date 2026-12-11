'use strict';

// @test-inputs: ../lib/program/batch-integrate.js ../lib/program/batch.js ../lib/program/store-read.js ../lib/storage/program-store.js ../lib/migrations/v64-program-store.js ../../../tools/check-isolated-commit.js ../../../tools/check-isolated-commit/

// The program BATCH INTEGRATOR's ordering and state machine.
//
// Tier: unit. Real SQLite (in memory) and the real store/read halves, but EVERY integration step is a
// fake — no repository, no process, no port. The real-git half is
// tests-integration/program-batch-integrate.test.js, which spawns git on purpose.

const assert = require('node:assert/strict');
const test = require('node:test');
const path = require('node:path');
const os = require('node:os');
const fs = require('node:fs');
const Database = require('better-sqlite3');

const { createProgramStore } = require('../lib/storage/program-store');
const batch = require('../lib/program/batch');
const integrate = require('../lib/program/batch-integrate');
const storeRead = require('../lib/program/store-read');
// The trust list `.ctm.json#program.regenerate` is gated by. Pinned per test through
// the module's own `configure` seam (`lib/trusted-repos.js`), so no test depends on a real setting.
const trustedRepos = require('../lib/trusted-repos');
// The CTM workspace directory (from the layout table): the
// fixtures below name repository-relative files, so the directory is resolved, never spelled.
const { projectDirs } = require('../../../tools/lib-repo-layout');
const CTM_DIR = projectDirs().ctm;
// The REAL split rule. Tests are not in the npm payload, so they may load the repo-root script (and
// production may not — that is what `deps.classifyIsolated` and `--classify-json` are for).
const g6 = require('../../../tools/check-isolated-commit');

/** `deps.classifyIsolated`, exactly as production computes it: the real rule over the given list. */
function classifyWithRealRule(files) {
  return integrate.splitIsolatedChanges(files, g6);
}

const OPEN_DBS = [];
const TEMP_DIRS = [];
test.after(() => {
  for (const db of OPEN_DBS) db.close();
  for (const dir of TEMP_DIRS) fs.rmSync(dir, { recursive: true, force: true });
});

// The trust settings, pinned per test. Enforcement starts ON with an EMPTY list — the
// one state where the gate refuses — so a test that wants an integration to run generators must
// `trust()` its repo, and a test that wants the pre-trust-gate behaviour turns `setEnforce(false)`.
let trustedDirs = [];
let enforceFlag = true;
test.beforeEach(() => {
  trustedDirs = [];
  enforceFlag = true;
  trustedRepos.configure({
    getSetting: (key, fallback) => {
      if (key === trustedRepos.ENFORCE_KEY) return enforceFlag;
      if (key === trustedRepos.SETTING_KEY) return trustedDirs;
      return fallback;
    },
  });
});
test.afterEach(() => {
  trustedRepos._reset();
});
function trust(...dirs) {
  trustedDirs = [...trustedDirs, ...dirs.map((dir) => fs.realpathSync(dir))];
}

const T0 = Date.parse('2026-11-06T00:00:00.000Z');
const MINUTE = 60_000;

/** The same world tests/program-batch.test.js builds: a program, its lanes, its members. */
function makeWorld() {
  const db = new Database(':memory:');
  OPEN_DBS.push(db);
  const store = createProgramStore({ getCoreDb: () => db });
  const programId = store.mutate('programCreate', {
    slug: 'prog-one', title: 'Program One', emCtmSessionId: 'sess-em', charterJson: '{"goal_md":"go"}',
  }).id;
  store.mutate('programMemberUpsert', { ctmSessionId: 'sess-em', programId, role: 'em', joinedAt: new Date(T0).toISOString() });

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
      gitChangedPaths: async () => [`${CTM_DIR}/lib/api/routes.js`],
    },
    /** A lane plus its TL member. */
    lane(slug) {
      const ticketId = store.mutate('programLaneCreate', {
        programId, slug, title: slug, laneClass: 'implementation', whySession: 'multi_wp',
        scopeMd: 'scope', sourceMd: 'source', repoRoot: '/repo', ctmSessionId: `sess-${slug}`,
        modelChoiceJson: '{"model":"m"}', createdAt: new Date(T0).toISOString(),
      }).ticket_id;
      store.mutate('programMemberUpsert', { ctmSessionId: `sess-${slug}`, programId, role: 'tl', ticketId, joinedAt: new Date(T0).toISOString() });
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

/**
 * The fake integration deps: every step is recorded, in order, and every step's answer is scripted.
 * `publishRefFails` makes the ref publication refuse (a `git update-ref` that cannot write).
 * @param {{world:object, outcomes?:object, generators?:string[], generatorResults?:object,
 *   changedFiles?:string[], router?:object, publishRefFails?:boolean}} opts
 */
function makeIntegration(opts) {
  const world = opts.world;
  const calls = [];
  const commits = [];
  const events = [];
  const refs = [];
  const deletedRefs = [];
  const outcomes = opts.outcomes || {};
  const generatorResults = opts.generatorResults || {};
  const generatorCommands = [];
  const deps = {
    db: world.db,
    mutate: world.deps.mutate,
    now: world.deps.now,
    baseBranch: 'main',
    repoRoot: '/repo',
    generatorTimeoutMs: 1000,
    generators: opts.generators === undefined ? [] : opts.generators,
    router: opts.router === undefined ? { enqueue: async (event) => { events.push(event); } } : opts.router,
    async createIntegrationWorktree(args) {
      calls.push(['createWorktree', args]);
      return { dir: '/tmp/wt/land-batch-1', baseSha: 'base0' };
    },
    async mergeMember({ member }) {
      calls.push(['merge', member.ticketId]);
      return outcomes[member.ticketId] || { ok: true };
    },
    async abortMerge() { calls.push(['abortMerge']); },
    async resetWorktreeToBase({ baseSha }) { calls.push(['reset', baseSha]); },
    async changedFiles() { calls.push(['changedFiles']); return opts.changedFiles || [`${CTM_DIR}/lib/api/a.js`]; },
    // As the integrator asks it: the real rule over the file list the (fake) worktree reported.
    async classifyIsolated({ files }) {
      calls.push(['classify', files]);
      if (opts.classifyFails) throw new Error('the classifier exploded');
      return opts.classifyAnswer ? opts.classifyAnswer : classifyWithRealRule(files);
    },
    async runGenerator({ command }) {
      calls.push(['generator', command]);
      generatorCommands.push(command);
      return generatorResults[command] || { ok: true, code: 0, stdout: '', stderr: '' };
    },
    async commit({ files, message }) {
      calls.push(['commit', files]);
      commits.push({ files, message });
      return { sha: `sha${commits.length}` };
    },
    async publishBatchRef(args) {
      calls.push(['publishBatchRef', args]);
      if (opts.publishRefFails) throw new Error('update-ref exploded');
      refs.push(args);
      return { ref: args.ref, sha: args.sha };
    },
    async deleteBatchRef(args) {
      calls.push(['deleteBatchRef', args]);
      deletedRefs.push(args);
      return null;
    },
    async removeWorktree() { calls.push(['removeWorktree']); },
  };
  return { deps, calls, commits, events, generatorCommands, refs, deletedRefs };
}

/** The program's newest batch id, or a failing assertion. */
function batchIdOf(world) {
  const row = storeRead.latestBatch(world.db, world.programId);
  assert.ok(row, 'a batch exists');
  return row.id;
}

/** Three lanes handed in at T0, +5 min and +12 min (so the spread is real, not 0). */
async function threeLaneBatch(world) {
  const tickets = [world.lane('lane-a'), world.lane('lane-b'), world.lane('lane-c')];
  world.setNow(T0);
  await handin(world, tickets[0]);
  world.setNow(T0 + 5 * MINUTE);
  await handin(world, tickets[1]);
  world.setNow(T0 + 12 * MINUTE);
  await handin(world, tickets[2]);
  return { tickets, batchId: batchIdOf(world) };
}

// --- the happy path (in order) ---------------------------------------------------------

test('integrate runs worktree -> merges in hand-in order -> generators -> split commits -> gating', async () => {
  const world = makeWorld();
  const { tickets, batchId } = await threeLaneBatch(world);
  const run = makeIntegration({
    world,
    generators: ['node tools/closure-policy-rebind.js', 'bash tools/regen-golden.sh --changed'],
    changedFiles: [`${CTM_DIR}/lib/api/a.js`, `${CTM_DIR}/lint/route-golden.json`],
  });

  const result = await integrate.integrate(batchId, { worktreeRoot: '/repo' }, run.deps);

  // (a) one fresh worktree from current main, before anything else.
  assert.deepEqual(run.calls[0], ['createWorktree', { repoRoot: '/repo', batchId, base: 'main' }]);
  // (b) the members merge in HAND-IN order, and each is marked merged as it lands.
  assert.deepEqual(run.calls.filter(([name]) => name === 'merge').map(([, ticket]) => ticket), tickets);
  // (c) the collapse happens after the merges and before the generators.
  const order = run.calls.map(([name]) => name);
  assert.ok(order.indexOf('reset') > order.lastIndexOf('merge'), 'the reset follows every merge');
  assert.ok(order.indexOf('generator') > order.indexOf('reset'), 'generators run on the collapsed tree');
  assert.ok(order.indexOf('commit') > order.lastIndexOf('generator'), 'commits follow the generators');
  // (d) every generator ran exactly once, in config order.
  assert.deepEqual(run.generatorCommands, ['node tools/closure-policy-rebind.js', 'bash tools/regen-golden.sh --changed']);
  // (e) ONE batch commit carrying code + its companion golden, then gating.
  assert.equal(run.commits.length, 1, 'a batch with no split files makes exactly one commit');
  assert.deepEqual(run.commits[0].files, [`${CTM_DIR}/lib/api/a.js`, `${CTM_DIR}/lint/route-golden.json`]);
  assert.match(run.commits[0].message, new RegExp(`^program\\(${batchId}\\): integrate 3 lane change`));
  assert.equal(result.state, 'gating');
  assert.equal(result.commit_sha, 'sha1');
  assert.equal(result.followup_sha, null);
  assert.equal(result.base_sha, 'base0');
  // (f) the store row carries the three shas and the evidence.
  const row = storeRead.getBatch(world.db, batchId);
  assert.equal(row.state, 'gating');
  assert.equal(row.baseSha, 'base0');
  assert.equal(row.commitSha, 'sha1');
  assert.equal(row.followupSha, null);
  assert.deepEqual(storeRead.listBatchMembers(world.db, batchId).map((member) => member.state), ['merged', 'merged', 'merged']);
  assert.equal(row.evidence.size, 3);
  assert.equal(row.evidence.generators.length, 2);
  assert.deepEqual(row.evidence.generators.map((receipt) => receipt.ok), [true, true]);
  assert.deepEqual(run.calls.at(-1), ['removeWorktree']);
});

test('handin_spread_ms is last - first hand-in and size is the member count', async () => {
  const world = makeWorld();
  const { tickets, batchId } = await threeLaneBatch(world);
  const run = makeIntegration({ world });

  const result = await integrate.integrate(batchId, { worktreeRoot: '/repo' }, run.deps);

  assert.equal(result.size, 3);
  assert.equal(result.handin_spread_ms, 12 * MINUTE, 'T0 + 12 min - T0');
  const row = storeRead.getBatch(world.db, batchId);
  assert.equal(row.evidence.handin_spread_ms, 12 * MINUTE);
  assert.equal(row.evidence.size, 3);
  assert.deepEqual(row.evidence.members, tickets, 'the evidence names every member of the batch');
  assert.deepEqual(row.evidence.ejected, []);
  // The member's own clock is on the row too (the spread has to come from somewhere).
  const members = storeRead.listBatchMembers(world.db, batchId);
  assert.deepEqual(members.map((member) => member.handedInAt), [
    new Date(T0).toISOString(),
    new Date(T0 + 5 * MINUTE).toISOString(),
    new Date(T0 + 12 * MINUTE).toISOString(),
  ]);
  // And it round-trips through the store's own reader as a plain object.
  assert.equal(typeof row.evidence, 'object');
});

// --- (b) the conflicting member ---------------------------------------------------------------------

test('a conflicting member is ejected with its conflictPreview, its lane is woken, the rest integrate', async () => {
  const world = makeWorld();
  const { tickets, batchId } = await threeLaneBatch(world);
  const preview = { base: 'chain-1', paths: [`${CTM_DIR}/lib/api/shared.js`] };
  const run = makeIntegration({
    world,
    outcomes: { [tickets[1]]: { ok: false, conflictPreview: preview } },
  });

  const result = await integrate.integrate(batchId, { worktreeRoot: '/repo' }, run.deps);

  assert.equal(result.state, 'gating');
  assert.deepEqual(result.ejected, [{ ticket_id: tickets[1], conflict_preview: preview }]);
  // The others merged; the conflicting one was aborted, marked ejected, and did not stop the batch.
  assert.deepEqual(
    storeRead.listBatchMembers(world.db, batchId).map((member) => [member.ticketId, member.state]),
    [[tickets[0], 'merged'], [tickets[1], 'ejected'], [tickets[2], 'merged']],
  );
  assert.deepEqual(run.calls.filter(([name]) => name === 'abortMerge').length, 1);
  assert.ok(run.calls.some(([name]) => name === 'commit'), 'the surviving members still integrate');
  // The member row carries the preview verbatim, and batchStatus surfaces it (the status reader reads this).
  const member = storeRead.listBatchMembers(world.db, batchId)[1];
  assert.deepEqual(JSON.parse(member.ejectReason), preview);
  assert.deepEqual(batch.batchStatus({ programId: world.programId }, { db: world.db }).ejected, [
    { ticket_id: tickets[1], reason: JSON.stringify(preview) },
  ]);
  // Its lane is woken with a `lane.stage`-style event, aimed at the LANE (not the EM).
  assert.equal(run.events.length, 1);
  assert.deepEqual(run.events[0], {
    programId: world.programId,
    target: `sess-${storeRead.getLane(world.db, tickets[1]).slug}`,
    kind: 'lane.stage',
    payload: {
      reason: 'batch_ejected',
      batch_id: batchId,
      slug: storeRead.getLane(world.db, tickets[1]).slug,
      ticket_id: tickets[1],
      lane: storeRead.getLane(world.db, tickets[1]).slug,
      branch: `super-agent/${tickets[1]}`,
      conflict_preview: preview,
    },
  });
  assert.equal(result.size, 3, 'the spread and size count every member of the batch');
});

test('without a router the ejection event is enqueued through the store (programEventEnqueue)', async () => {
  const world = makeWorld();
  const { tickets, batchId } = await threeLaneBatch(world);
  const run = makeIntegration({
    world,
    router: null,
    outcomes: { [tickets[0]]: { ok: false, conflictPreview: { base: 'b', paths: ['x.js'] } } },
  });

  await integrate.integrate(batchId, { worktreeRoot: '/repo' }, run.deps);

  const events = world.db.prepare('SELECT * FROM program_events').all();
  assert.equal(events.length, 1);
  assert.equal(events[0].kind, 'lane.stage');
  assert.equal(events[0].program_id, world.programId);
  assert.equal(JSON.parse(events[0].payload_json).reason, 'batch_ejected');
});

test('every member ejected -> the batch fails closed with all_members_ejected and no commit', async () => {
  const world = makeWorld();
  const { tickets, batchId } = await threeLaneBatch(world);
  const outcomes = {};
  for (const ticket of tickets) outcomes[ticket] = { ok: false, conflictPreview: { base: 'b', paths: ['x.js'] } };
  const run = makeIntegration({ world, outcomes });

  const result = await integrate.integrate(batchId, { worktreeRoot: '/repo' }, run.deps);

  assert.equal(result.state, 'failed');
  assert.equal(result.reason, 'all_members_ejected');
  assert.equal(result.commit_sha, null);
  assert.equal(run.commits.length, 0, 'nothing is committed');
  assert.equal(storeRead.getBatch(world.db, batchId).state, 'failed');
  assert.equal(storeRead.getBatch(world.db, batchId).evidence.ejected.length, 3);
});

// --- (c) generators ---------------------------------------------------------------------------------

test('a failing generator fails the batch closed with the command and its output tail, and commits nothing', async () => {
  const world = makeWorld();
  const { batchId } = await threeLaneBatch(world);
  const failing = 'bash tools/regen-golden.sh --changed';
  const run = makeIntegration({
    world,
    generators: ['node tools/closure-policy-rebind.js', failing],
    generatorResults: { [failing]: { ok: false, code: 1, stdout: 'boom\n', stderr: 'Error: golden mismatch\n' } },
  });

  const result = await integrate.integrate(batchId, { worktreeRoot: '/repo' }, run.deps);

  assert.equal(result.state, 'failed');
  assert.equal(result.reason, 'generator_failed');
  assert.equal(result.generator.command, failing);
  assert.equal(result.generator.code, 1);
  assert.equal(result.generator.tail, 'Error: golden mismatch\n');
  assert.equal(run.commits.length, 0, 'a failed generator makes NO commit');
  const row = storeRead.getBatch(world.db, batchId);
  assert.equal(row.state, 'failed');
  assert.equal(row.closedReason, 'generator_failed');
  assert.equal(row.commitSha, null);
  assert.deepEqual(row.evidence.generators.map((receipt) => receipt.ok), [true, false]);
  assert.equal(row.evidence.reason, 'generator_failed');
  assert.equal(row.evidence.handin_spread_ms, 12 * MINUTE, 'evidence survives a failure');
});

test('a long generator output is trimmed to its tail', () => {
  const long = 'x'.repeat(5000);
  assert.equal(integrate.outputTail(long).length, 2000);
  assert.equal(integrate.outputTail(long).at(-1), 'x');
  assert.equal(integrate.outputTail('short'), 'short');
  assert.equal(integrate.outputTail(null), '');
});

// --- (e) the split ------------------------------------------------------------------------------

test('(unit half): a lint baseline goes in its own follow-up commit, code + companion goldens in the batch commit', async () => {
  const world = makeWorld();
  const { batchId } = await threeLaneBatch(world);
  const run = makeIntegration({
    world,
    changedFiles: [
      `${CTM_DIR}/lib/api/a.js`,
      `${CTM_DIR}/lint/route-golden.json`,
      `${CTM_DIR}/lint/silent-catch-baseline.json`,
      `${CTM_DIR}/tests/quarantine.json`,
    ],
  });

  const result = await integrate.integrate(batchId, { worktreeRoot: '/repo' }, run.deps);

  assert.deepEqual(run.commits.map((commit) => commit.files), [
    [`${CTM_DIR}/lib/api/a.js`, `${CTM_DIR}/lint/route-golden.json`],
    [`${CTM_DIR}/lint/silent-catch-baseline.json`, `${CTM_DIR}/tests/quarantine.json`],
  ]);
  assert.match(run.commits[1].message, /G-6 follow-up/);
  assert.equal(result.commit_sha, 'sha1');
  assert.equal(result.followup_sha, 'sha2');
  assert.equal(storeRead.getBatch(world.db, batchId).followupSha, 'sha2');
  assert.deepEqual(storeRead.getBatch(world.db, batchId).evidence.followup_files, [
    `${CTM_DIR}/lint/silent-catch-baseline.json`, `${CTM_DIR}/tests/quarantine.json`,
  ]);
});

test('splitIsolatedChanges is pure: the split rule arrives as an argument, a missing rule is a TypeError', () => {
  // The real tools/check-isolated-commit.js predicates, injected (the module never loads them itself:
  // lib/program/ ships in the npm payload, the repo-root bin/ tree does not).
  assert.deepEqual(
    classifyWithRealRule([
      `${CTM_DIR}/lib/ws/router.js`,
      `${CTM_DIR}/lint/ws-golden.json`,
      `${CTM_DIR}/lint/route-golden.json`,
      '.private-data-baseline.json',
    ]),
    {
      // ws-golden's source scope includes lib/ws/ -> companion, so it rides the batch commit.
      // route-golden's scope (server.js, lib/api/, lib/api-router.js) is not in the changed set, so it
      // is an isolated golden edit and moves to the follow-up with the root ledger.
      batchFiles: [`${CTM_DIR}/lib/ws/router.js`, `${CTM_DIR}/lint/ws-golden.json`],
      followupFiles: [`${CTM_DIR}/lint/route-golden.json`, '.private-data-baseline.json'],
    },
  );
  assert.deepEqual(classifyWithRealRule([]), { batchFiles: [], followupFiles: [] });
  // Deflake evidence logs are never sensitive, so they ride the batch commit.
  assert.deepEqual(
    classifyWithRealRule([`${CTM_DIR}/tests/.deflake/x.log`]),
    { batchFiles: [`${CTM_DIR}/tests/.deflake/x.log`], followupFiles: [] },
  );
  // An INJECTED rule is the whole input: a hand-made one is honoured verbatim.
  assert.deepEqual(
    integrate.splitIsolatedChanges(['a.js', 'lint/x-baseline.json'], {
      isSensitive: (file) => file.startsWith('lint/'),
      isCompanionGolden: () => false,
    }),
    { batchFiles: ['a.js'], followupFiles: ['lint/x-baseline.json'] },
  );
  for (const broken of [undefined, null, {}, { isSensitive: () => true }]) {
    assert.throws(() => integrate.splitIsolatedChanges([], broken), /injected \{isSensitive, isCompanionGolden\} rule/);
  }
});

test('a failed or malformed split classification fails the batch closed: classify_failed, no commit', async () => {
  const world = makeWorld();
  const { batchId } = await threeLaneBatch(world);
  const run = makeIntegration({ world, classifyFails: true });

  const result = await integrate.integrate(batchId, { worktreeRoot: '/repo' }, run.deps);

  assert.equal(result.state, 'failed');
  assert.equal(result.reason, 'classify_failed');
  assert.equal(run.commits.length, 0, 'a split nobody could compute makes NO commit');
  assert.ok(run.calls.some(([name]) => name === 'removeWorktree'), 'the worktree is still cleaned up');
  const row = storeRead.getBatch(world.db, batchId);
  assert.equal(row.state, 'failed');
  assert.equal(row.closedReason, 'classify_failed');
  assert.match(row.evidence.classify.message, /classifier exploded/);

  // A dep that answers the wrong SHAPE (or drops files) is the same fail-closed answer, and only in
  // the fake's own shape: `failed` is deliberately re-integrable, so this is a real retry.
  const retry = makeIntegration({ world, classifyAnswer: { batchFiles: [], followupFiles: [] } });
  const malformed = await integrate.integrate(batchId, { worktreeRoot: '/repo' }, retry.deps);
  assert.equal(malformed.state, 'failed');
  assert.equal(malformed.reason, 'classify_failed');
  assert.equal(retry.commits.length, 0);
  assert.match(storeRead.getBatch(world.db, batchId).evidence.classify.message, /did not classify every changed file/);
});

test('a batch whose only change is a split ledger fails closed: nothing_to_integrate', async () => {
  const world = makeWorld();
  const { batchId } = await threeLaneBatch(world);
  const run = makeIntegration({ world, changedFiles: [`${CTM_DIR}/tests/quarantine.json`] });

  const result = await integrate.integrate(batchId, { worktreeRoot: '/repo' }, run.deps);

  assert.equal(result.state, 'failed');
  assert.equal(result.reason, 'nothing_to_integrate');
  assert.equal(run.commits.length, 0);
  assert.equal(storeRead.getBatch(world.db, batchId).state, 'failed');
});

// --- The published ref (`program-batch/<id>`) -----------------------------------------------
//
// `land submit` resolves the tip from a REF (`bin/land.js:1056`) and has no `--tip`, while every commit
// above lands on a DETACHED worktree — so the integrator publishes the tip under a local branch of the
// MAIN repo and records it (`batch_ref`). These four tests are the unit half of that seam; the real-git
// half (`git rev-parse program-batch/<id>` in the fixture repo) is tests-integration/.

const SPLIT_FILES = [`${CTM_DIR}/lib/api/a.js`, `${CTM_DIR}/lint/silent-catch-baseline.json`];

test('integrate publishes program-batch/<id> at the batch commit and records batch_ref', async () => {
  const world = makeWorld();
  const { batchId } = await threeLaneBatch(world);
  const run = makeIntegration({ world });

  const result = await integrate.integrate(batchId, { worktreeRoot: '/repo' }, run.deps);

  const ref = `refs/heads/program-batch/${batchId}`;
  assert.deepEqual(run.refs, [{ repoRoot: '/repo', ref, sha: 'sha1' }], 'no follow-up -> the batch commit is the tip');
  assert.equal(result.batch_ref, `program-batch/${batchId}`, 'the SHORT name, what `land submit --branch` takes');
  assert.equal(storeRead.getBatch(world.db, batchId).evidence.batch_ref, `program-batch/${batchId}`);
  assert.deepEqual(run.deletedRefs, [], 'a batch under its gate keeps its ref');
  // Published after the commits it points at, and before the worktree goes away / the verdict is handed over.
  const order = run.calls.map(([name]) => name);
  assert.ok(order.indexOf('publishBatchRef') > order.lastIndexOf('commit'), 'the tip has to exist first');
  assert.ok(order.indexOf('publishBatchRef') < order.indexOf('removeWorktree'));
  // The ref NAME is one definition, shared with the verdict half of the seam.
  assert.equal(integrate.batchRefName(batchId), `program-batch/${batchId}`);
  assert.equal(integrate.batchRefSpec(batchId), ref);
});

test('the published ref is the FOLLOW-UP sha when the batch made one', async () => {
  const world = makeWorld();
  const { batchId } = await threeLaneBatch(world);
  const run = makeIntegration({ world, changedFiles: SPLIT_FILES });

  const result = await integrate.integrate(batchId, { worktreeRoot: '/repo' }, run.deps);

  assert.equal(result.commit_sha, 'sha1');
  assert.equal(result.followup_sha, 'sha2');
  assert.equal(run.refs.length, 1);
  assert.equal(run.refs[0].sha, 'sha2', 'the follow-up sits on top of the batch commit');
});

test('a re-integration of a failed batch MOVES the same ref to the new tip', async () => {
  const world = makeWorld();
  const { batchId } = await threeLaneBatch(world);
  const first = makeIntegration({ world });
  const one = await integrate.integrate(batchId, { worktreeRoot: '/repo' }, first.deps);
  assert.equal(one.batch_ref, `program-batch/${batchId}`);

  // The verdict handler failed the batch (which clears its ref), and a human retries it — `failed` is
  // deliberately NOT one of INTEGRATED_STATES, so this is the supported retry path.
  await world.deps.mutate('programBatchSetState', { id: batchId, state: 'failed', updatedAt: new Date(T0).toISOString() });
  const second = makeIntegration({ world, changedFiles: SPLIT_FILES });
  const two = await integrate.integrate(batchId, { worktreeRoot: '/repo' }, second.deps);

  assert.deepEqual(second.refs, [{
    repoRoot: '/repo', ref: `refs/heads/program-batch/${batchId}`, sha: 'sha2',
  }], 'the SAME ref, at the new tip');
  assert.equal(two.batch_ref, one.batch_ref, 'one batch owns one ref name');
  assert.notEqual(two.followup_sha, one.commit_sha, 'the tip really moved');
});

test('a refused publication fails the batch closed (publish_ref_failed) and clears the ref', async () => {
  const world = makeWorld();
  const { batchId } = await threeLaneBatch(world);
  const run = makeIntegration({ world, publishRefFails: true });

  const result = await integrate.integrate(batchId, { worktreeRoot: '/repo' }, run.deps);

  const ref = `refs/heads/program-batch/${batchId}`;
  assert.equal(result.state, 'failed');
  assert.equal(result.reason, 'publish_ref_failed');
  assert.equal(result.commit_sha, null);
  assert.equal(result.ref, ref);
  assert.match(result.message, /update-ref exploded/);
  const row = storeRead.getBatch(world.db, batchId);
  assert.equal(row.state, 'failed');
  assert.equal(row.closedReason, 'publish_ref_failed');
  assert.equal(row.evidence.reason, 'publish_ref_failed');
  assert.equal(row.evidence.batch_ref, undefined, 'nothing is claimed to be published');
  assert.deepEqual(run.deletedRefs, [{ repoRoot: '/repo', ref }],
    'a refusal clears whatever an EARLIER round published');
  assert.ok(run.calls.some(([name]) => name === 'removeWorktree'), 'the integration worktree is still cleaned up');
});

test('a fail-closed batch that never published a ref spawns no ref git at all', async () => {
  const world = makeWorld();
  const { batchId } = await threeLaneBatch(world);
  const run = makeIntegration({
    world, generators: ['exit 3'], generatorResults: { 'exit 3': { ok: false, code: 3, stdout: '', stderr: '' } },
  });

  const result = await integrate.integrate(batchId, { worktreeRoot: '/repo' }, run.deps);

  assert.equal(result.state, 'failed');
  assert.equal(result.reason, 'generator_failed');
  assert.deepEqual(run.refs, []);
  assert.deepEqual(run.deletedRefs, [], 'no commit happened, so there is no ref to remove');
  assert.equal(storeRead.getBatch(world.db, batchId).evidence.batch_ref, undefined);
});

test('an unexpected failure after integration deletes the ref again (no batch keeps one)', async () => {
  const world = makeWorld();
  const { batchId } = await threeLaneBatch(world);
  const run = makeIntegration({ world });
  await integrate.integrate(batchId, { worktreeRoot: '/repo' }, run.deps);
  assert.equal(run.refs.length, 1);

  await world.deps.mutate('programBatchSetState', { id: batchId, state: 'failed', updatedAt: new Date(T0).toISOString() });
  const retry = makeIntegration({ world });
  const refusingHook = {
    ...retry.deps,
    commit: async () => { throw new Error('pre-commit hook refused'); },
  };

  await assert.rejects(integrate.integrate(batchId, { worktreeRoot: '/repo' }, refusingHook), /pre-commit hook refused/);

  assert.equal(storeRead.getBatch(world.db, batchId).state, 'failed');
  assert.deepEqual(retry.deletedRefs, [{ repoRoot: '/repo', ref: `refs/heads/program-batch/${batchId}` }]);
});

// --- follow-up (i): the re-integration door ----------------------------------------------
//
// `ejectAndRegate`/`bisect` re-integrate a batch the integrator already put in `gating`, which the
// state guard refused — so its rounds were unreachable. `options.reintegrate: true` is the one door,
// passed by exactly one caller (lib/program/batch-verdict.js#productionVerdictDeps). These three tests
// pin the door itself; the verdict suite runs the real rounds through it.

test('(i): a plain second integrate() is still refused — and the flag opens `gating` alone', async () => {
  const world = makeWorld();
  const { tickets, batchId } = await threeLaneBatch(world);
  const first = makeIntegration({ world });
  await integrate.integrate(batchId, { worktreeRoot: '/repo' }, first.deps);
  assert.equal(storeRead.getBatch(world.db, batchId).state, 'gating');

  // No flag: exactly the refusal, before the first git step.
  const plain = makeIntegration({ world });
  await assert.rejects(
    integrate.integrate(batchId, { worktreeRoot: '/repo' }, plain.deps),
    (error) => error.code === 'batch_already_integrated' && error.state === 'gating',
  );
  assert.deepEqual(plain.calls, [], 'refused before any worktree, merge or commit');
  assert.equal(integrate.REINTEGRATABLE_STATE, 'gating');

  // The flag opens `gating` ALONE: every other integrated state stays refused with it set.
  for (const state of ['integrating', 'landing', 'landed']) {
    await world.deps.mutate('programBatchSetState', { id: batchId, state, updatedAt: new Date(T0).toISOString() });
    const blocked = makeIntegration({ world });
    await assert.rejects(
      integrate.integrate(batchId, { worktreeRoot: '/repo', members: [tickets[0]], reintegrate: true }, blocked.deps),
      (error) => error.code === 'batch_already_integrated' && error.state === state,
    );
    assert.deepEqual(blocked.calls, [], `${state} is not re-integrable`);
  }
});

test('(i): reintegrate:true integrates ONLY the given members from `gating` and MOVES the same ref', async () => {
  const world = makeWorld();
  const { tickets, batchId } = await threeLaneBatch(world);
  const first = makeIntegration({ world });
  const one = await integrate.integrate(batchId, { worktreeRoot: '/repo' }, first.deps);
  assert.equal(first.refs[0].sha, 'sha1');

  const round = makeIntegration({ world, changedFiles: SPLIT_FILES });
  const answer = await integrate.integrate(
    batchId, { worktreeRoot: '/repo', members: [tickets[0], tickets[2]], reintegrate: true }, round.deps,
  );

  const ref = `refs/heads/program-batch/${batchId}`;
  assert.equal(answer.state, 'gating', 'the round leaves the batch under its gate');
  assert.equal(answer.size, 2, 'the subset, not the batch');
  assert.equal(answer.followup_sha, 'sha2', 'the round ran the whole integration path on a fresh worktree');
  assert.deepEqual(round.refs, [{ repoRoot: '/repo', ref, sha: 'sha2' }], 'the SAME ref, at the round tip');
  assert.equal(answer.batch_ref, one.batch_ref, 'one batch owns one ref name, for its whole life');
  assert.deepEqual(round.deletedRefs, [], 'a round that reached `gating` keeps its ref');
  assert.match(round.commits[0].message, /integrate 2 lane change\(s\)/);
  assert.ok(!round.commits[0].message.includes(tickets[1]), 'the member left out is not integrated');
  const row = storeRead.getBatch(world.db, batchId);
  assert.equal(row.state, 'gating');
  assert.equal(row.commitSha, 'sha1', 'the round wrote its own commit onto the row');
  assert.equal(row.evidence.reintegrate, true, 'the evidence names the round');
  assert.equal(row.evidence.members_subset, true);
  assert.deepEqual(row.evidence.members, [tickets[0], tickets[2]]);
});

test('(i): a round whose commit hook refuses RETAINS the ref — the caller still owns the batch', async () => {
  const world = makeWorld();
  const { tickets, batchId } = await threeLaneBatch(world);
  const first = makeIntegration({ world });
  await integrate.integrate(batchId, { worktreeRoot: '/repo' }, first.deps);

  const round = makeIntegration({ world });
  const refusingHook = { ...round.deps, commit: async () => { throw new Error('pre-commit hook refused'); } };
  await assert.rejects(
    integrate.integrate(batchId, { worktreeRoot: '/repo', members: [tickets[0]], reintegrate: true }, refusingHook),
    /pre-commit hook refused/,
  );

  // The refused round is the ROUND's FAIL, not the batch's end: batch-verdict.js writes the row after
  // it answers (a re-gate, or another bisect round), so the integrator never removes the ref here.
  assert.equal(storeRead.getBatch(world.db, batchId).state, 'failed');
  assert.deepEqual(round.deletedRefs, []);

  // The same refusal OUTSIDE a round is still the batch's end, and still clears the ref (the same clear).
  const plain = makeIntegration({ world });
  const plainRefusal = { ...plain.deps, commit: async () => { throw new Error('pre-commit hook refused'); } };
  await assert.rejects(
    integrate.integrate(batchId, { worktreeRoot: '/repo' }, plainRefusal),
    /pre-commit hook refused/,
  );
  assert.deepEqual(plain.deletedRefs, [{ repoRoot: '/repo', ref: `refs/heads/program-batch/${batchId}` }]);
});

// --- the state machine's refusals -------------------------------------------------------------------

test('integrate refuses an unknown batch (batch_unknown) and a batch already past the integrator', async () => {
  const world = makeWorld();
  const { batchId } = await threeLaneBatch(world);
  const run = makeIntegration({ world });

  await assert.rejects(integrate.integrate('bat_missing', { worktreeRoot: '/repo' }, run.deps),
    (error) => error.code === 'batch_unknown');
  await integrate.integrate(batchId, { worktreeRoot: '/repo' }, run.deps);
  await assert.rejects(integrate.integrate(batchId, { worktreeRoot: '/repo' }, run.deps),
    (error) => error.code === 'batch_already_integrated');
  await assert.rejects(integrate.integrate('', {}, run.deps), (error) => error.code === 'invalid_request');
  // No git step ran for the refusals.
  assert.equal(run.commits.length, 1);
});

test('integrate refuses an incomplete dependency set before touching the store', async () => {
  const world = makeWorld();
  const run = makeIntegration({ world });
  await assert.rejects(integrate.integrate('bat_x', {}, { ...run.deps, commit: undefined }),
    /deps\.commit is required/);
  await assert.rejects(integrate.integrate('bat_x', {}, { ...run.deps, classifyIsolated: undefined }),
    /deps\.classifyIsolated is required/, 'the batch split is a dependency, not an in-process load');
  await assert.rejects(integrate.integrate('bat_x', {}, { mutate: run.deps.mutate }),
    /deps\.db is required/);
});

test('an empty batch fails closed with no_members and no worktree', async () => {
  const world = makeWorld();
  const emptyId = world.store.mutate('programBatchOpen', {
    programId: world.programId, openedAt: new Date(T0).toISOString(), closesAt: new Date(T0 + 30 * MINUTE).toISOString(),
  }).id;
  const run = makeIntegration({ world });

  const result = await integrate.integrate(emptyId, { worktreeRoot: '/repo' }, run.deps);

  assert.equal(result.state, 'failed');
  assert.equal(result.reason, 'no_members');
  assert.equal(run.calls.length, 0, 'no worktree is created for an empty batch');
  assert.equal(storeRead.getBatch(world.db, emptyId).evidence.handin_spread_ms, null);
});

test('an unexpected git failure marks the batch failed AND rethrows, so it never sticks in `integrating`', async () => {
  const world = makeWorld();
  const { batchId } = await threeLaneBatch(world);
  const run = makeIntegration({ world });
  const broken = { ...run.deps, resetWorktreeToBase: async () => { throw new Error('git reset exploded'); } };

  await assert.rejects(integrate.integrate(batchId, { worktreeRoot: '/repo' }, broken), /git reset exploded/);
  const row = storeRead.getBatch(world.db, batchId);
  assert.equal(row.state, 'failed');
  assert.equal(row.closedReason, 'integrate_failed');
  assert.match(row.evidence.message, /git reset exploded/);
});

// --- the PURE helpers -------------------------------------------------------------------------------

test('handinSpreadMs is last - first in hand-in order and null when a clock is missing', () => {
  assert.equal(integrate.handinSpreadMs([]), null);
  assert.equal(integrate.handinSpreadMs([{ handedInAt: new Date(T0).toISOString() }]), 0);
  assert.equal(integrate.handinSpreadMs([
    { handedInAt: new Date(T0).toISOString() },
    { handedInAt: new Date(T0 + 3 * MINUTE).toISOString() },
  ]), 3 * MINUTE);
  assert.equal(integrate.handinSpreadMs([{ handedInAt: null }, { handedInAt: new Date(T0).toISOString() }]), null);
  assert.equal(integrate.handinSpreadMs([{ handedInAt: new Date(T0).toISOString() }, {}]), null);
});

test('normalizeConflictPreview keeps the queue shape and defaults the base to the integration base', () => {
  assert.deepEqual(integrate.normalizeConflictPreview({ base: 'h', paths: ['a.js', 7] }, 'base0'), { base: 'h', paths: ['a.js', '7'] });
  assert.deepEqual(integrate.normalizeConflictPreview(undefined, 'base0'), { base: 'base0', paths: [] });
  assert.deepEqual(integrate.normalizeConflictPreview({ paths: 'nope' }, null), { base: null, paths: [] });
});

test('normalizeGeneratorList accepts command strings and {run} rows, and drops blanks', () => {
  assert.deepEqual(integrate.normalizeGeneratorList([' a ', { run: 'b' }, null, '', 3]), ['a', 'b']);
  assert.deepEqual(integrate.normalizeGeneratorList(null), []);
});

test('resolveGenerators prefers the injected list, then the reader, then the tree\'s own .ctm.json', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-batch-integrate-'));
  TEMP_DIRS.push(dir);
  fs.writeFileSync(path.join(dir, '.ctm.json'), JSON.stringify({
    program: { regenerate: ['node tools/closure-policy-rebind.js', 'bash tools/regen-golden.sh --changed'] },
  }));
  trust(dir);

  assert.deepEqual(await integrate.resolveGenerators({ generators: ['injected'] }, dir), ['injected']);
  assert.deepEqual(await integrate.resolveGenerators({ readGenerators: async () => ['read'] }, dir), ['read']);
  assert.deepEqual(await integrate.resolveGenerators({}, dir), ['node tools/closure-policy-rebind.js', 'bash tools/regen-golden.sh --changed']);

  const empty = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-batch-integrate-'));
  TEMP_DIRS.push(empty);
  assert.deepEqual(await integrate.resolveGenerators({}, empty), [], 'a tree with no .ctm.json has no generators');

  const bare = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-batch-integrate-'));
  TEMP_DIRS.push(bare);
  fs.writeFileSync(path.join(bare, '.ctm.json'), JSON.stringify({ provider: 'claude-code' }));
  assert.deepEqual(await integrate.resolveGenerators({}, bare), [],
    'a .ctm.json with no program.regenerate runs nothing, so an untrusted repo is not refused for it');

  const brokenDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-batch-integrate-'));
  TEMP_DIRS.push(brokenDir);
  fs.writeFileSync(path.join(brokenDir, '.ctm.json'), '{ not json');
  await assert.rejects(integrate.resolveGenerators({}, brokenDir), (error) => error.code === 'regenerate_config_invalid');
});

// The EM's rule "repo-local config cannot run code unless the repo is trusted":
// `.ctm.json#program.regenerate` is a list of shell commands, so it is gated by the SAME trust module
// the landing lane refuses through — an untrusted repo answers with the trust message and the exact
// loopback command, and NOTHING is spawned; a trusted repo runs the list exactly as before.
test('an untrusted repo\'s program.regenerate is refused with the trust message', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-batch-integrate-'));
  TEMP_DIRS.push(dir);
  fs.writeFileSync(path.join(dir, '.ctm.json'), JSON.stringify({
    program: { regenerate: ['node tools/closure-policy-rebind.js'] },
  }));

  await assert.rejects(
    integrate.resolveGenerators({ repoRoot: dir }, dir),
    (error) => {
      assert.equal(error.code, 'repo_not_trusted');
      assert.ok(error.message.includes(fs.realpathSync(dir)), `the refusal names the repo realpath: ${error.message}`);
      assert.ok(error.message.includes(`/api/admin/settings/${trustedRepos.SETTING_KEY}`), 'the admin route is named');
      assert.ok(error.message.includes(trustedRepos.trustCommand(dir)), 'the exact loopback command is named');
      assert.equal(error.repoRoot, fs.realpathSync(dir));
      assert.equal(error.setting, trustedRepos.SETTING_KEY);
      return true;
    },
  );

  // A repository with a `.ctm.json` but NO command in it is not a trust question — nothing runs.
  const bare = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-batch-integrate-'));
  TEMP_DIRS.push(bare);
  fs.writeFileSync(path.join(bare, '.ctm.json'), JSON.stringify({ program: { regenerate: [] } }));
  assert.deepEqual(await integrate.resolveGenerators({ repoRoot: bare }, bare), []);

  // ...and with enforcement OFF the SAME untrusted repo is not refused at all: contract rule 2 makes
  // the gate a no-op, which is the pre-trust-gate behaviour a CTM that has never written the flag gets.
  enforceFlag = false;
  assert.deepEqual(
    await integrate.resolveGenerators({ repoRoot: dir }, dir),
    ['node tools/closure-policy-rebind.js'],
    'with no enforcement in play the repo-local generator list resolves',
  );
  enforceFlag = true;
});

test('integrate() refuses an untrusted repo before the generator seam and runs it when trusted', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-batch-integrate-'));
  TEMP_DIRS.push(dir);
  fs.writeFileSync(path.join(dir, '.ctm.json'), JSON.stringify({
    program: { regenerate: ['node tools/closure-policy-rebind.js'] },
  }));

  // --- untrusted: the refusal, and ZERO spawns through the module's own generator seam -------------
  const refusedWorld = makeWorld();
  const refusedBatch = await threeLaneBatch(refusedWorld);
  const refused = makeIntegration({ world: refusedWorld });
  delete refused.deps.generators; // force the `.ctm.json` read (the injected list bypasses the gate)
  refused.deps.repoRoot = dir;
  refused.deps.createIntegrationWorktree = async () => ({ dir, baseSha: 'base0' });

  await assert.rejects(
    integrate.integrate(refusedBatch.batchId, {}, refused.deps),
    (error) => error.code === 'repo_not_trusted',
  );
  assert.deepEqual(refused.generatorCommands, [], 'an untrusted repo spawns NO generator');
  assert.deepEqual(refused.commits, [], 'and makes no commit');

  // --- the refusal ends the batch `failed` (retriable), never stuck in `integrating` -----------------
  const refusedRow = storeRead.getBatch(refusedWorld.db, refusedBatch.batchId);
  assert.equal(refusedRow.state, 'failed', 'the trust refusal is a terminal `failed`, not `integrating`');
  assert.equal(refusedRow.closedReason, 'repo_not_trusted', 'the row names the trust code as its reason');
  assert.equal(refusedRow.evidence.reason, 'repo_not_trusted');
  assert.ok(refusedRow.evidence.message.includes(fs.realpathSync(dir)), 'the row carries the trust message');
  assert.match(refusedRow.evidence.message, /is not trusted/);

  // --- a retry AFTER the owner trusts the repo integrates the SAME batch and runs its generators ------
  trust(dir);
  const retried = await integrate.integrate(refusedBatch.batchId, {}, refused.deps);
  assert.equal(retried.state, 'gating', 'a `failed` batch is retriable once the repo is trusted');
  assert.deepEqual(refused.generatorCommands, ['node tools/closure-policy-rebind.js'], 'the retry runs the list');
  assert.equal(storeRead.getBatch(refusedWorld.db, refusedBatch.batchId).state, 'gating');

  // --- trusted: the same batch runs its generator exactly as before --------------------------------
  trust(dir);
  const world = makeWorld();
  const { batchId } = await threeLaneBatch(world);
  const run = makeIntegration({ world });
  delete run.deps.generators;
  run.deps.repoRoot = dir;
  run.deps.createIntegrationWorktree = async () => ({ dir, baseSha: 'base0' });

  const result = await integrate.integrate(batchId, {}, run.deps);
  assert.equal(result.state, 'gating');
  assert.deepEqual(run.generatorCommands, ['node tools/closure-policy-rebind.js'], 'a trusted repo runs the list');
});

test('the timeouts and states are the values the module names', () => {
  assert.equal(integrate.DEFAULT_COMMIT_TIMEOUT_MS, 10_800_000, 'the batch commit hook IS the gate: three hours');
  assert.deepEqual(integrate.INTEGRATED_STATES, ['integrating', 'gating', 'landing', 'landed']);
});
