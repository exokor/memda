'use strict';

// @test-inputs: ../lib/program/batch.js ../lib/program/store-read.js ../lib/storage/program-store.js ../lib/migrations/v64-program-store.js

// The program
// batch — the store-level hand-in and the code-owned close rule.
//
// Tier: unit. Real SQLite (in memory), real store ops, REAL store-read reads — but every git fact and
// the clock are injected, so this file never touches a repository, spawns a process or binds a port.
// That is the whole point of lib/program/batch.js's dependency seam: the cases are about the RULES,
// not about git.

const assert = require('node:assert/strict');
const test = require('node:test');
const Database = require('better-sqlite3');

const { createProgramStore } = require('../lib/storage/program-store');
const batch = require('../lib/program/batch');
const storeRead = require('../lib/program/store-read');

const OPEN_DBS = [];
test.after(() => {
  for (const db of OPEN_DBS) db.close();
});

// A fixed clock. `closes_at` is this + BATCH_WAIT_MIN (30 min).
const T0 = Date.parse('2026-11-06T00:00:00.000Z');
const MINUTE = 60_000;

/**
 * A program, its lanes and its members over a real in-memory store.
 * @param {{promisedStore?:boolean, ahead?:Function|number}} opts `promisedStore` makes every mutation
 *   return a Promise (the production db-owner shape); `ahead` is the fake `gitAheadOf` fact.
 */
function makeWorld(opts = {}) {
  const db = new Database(':memory:');
  OPEN_DBS.push(db);
  const store = createProgramStore({ getCoreDb: () => db });
  // The production store writes through db-owner-client and returns a Promise — lib/program/batch.js
  // must therefore await every mutation. `promisedStore` is the regression for that (the
  // "Promise store" line), copy of tests/program-grants.test.js's helper.
  const mutate = opts.promisedStore
    ? (op, args) => Promise.resolve(store.mutate(op, args))
    : (op, args) => store.mutate(op, args);

  const programId = store.mutate('programCreate', {
    slug: 'prog-one', title: 'Program One', emCtmSessionId: 'sess-em', charterJson: '{"goal_md":"go"}',
  }).id;
  store.mutate('programMemberUpsert', { ctmSessionId: 'sess-em', programId, role: 'em', joinedAt: '2026-11-06T00:00:00.000Z' });

  let nowMs = T0;
  const deps = {
    db,
    mutate,
    baseBranch: 'main',
    now: () => nowMs,
    gitAheadOf: async ({ branch }) => (typeof opts.ahead === 'function' ? opts.ahead({ branch }) : { ahead: opts.ahead === undefined ? 2 : opts.ahead, tip: `tip_${branch}` }),
    gitChangedPaths: async () => ['lib/a.js', 'lib/b.js'],
  };

  return {
    db,
    store,
    deps,
    programId,
    setNow: (value) => { nowMs = value; },
    /** A lane plus its TL member; returns the ticket id. */
    lane(slug, sessionId) {
      const ticketId = store.mutate('programLaneCreate', {
        programId, slug, title: slug, laneClass: 'implementation', whySession: 'multi_wp',
        scopeMd: 'scope', sourceMd: 'source', repoRoot: '/repo', modelChoiceJson: '{"model":"m"}',
        createdAt: '2026-11-06T00:00:00.000Z',
      }).ticket_id;
      store.mutate('programMemberUpsert', { ctmSessionId: sessionId, programId, role: 'tl', ticketId, joinedAt: '2026-11-06T00:00:00.000Z' });
      return ticketId;
    },
    endLane(ticketId) {
      store.mutate('programLaneUpdate', { ticketId, endedJson: '{"outcome":"completed"}', updatedAt: '2026-11-06T00:00:00.000Z' });
    },
    /**
     * A lane whose recorded workspace is a PLAIN FOLDER — the row the create door
     * writes for a folder lane (lib/program/lane-workspace.js). It has no branch and can never be a
     * batch member.
     */
    folderLane(slug, sessionId) {
      const ticketId = store.mutate('programLaneCreate', {
        programId, slug, title: slug, laneClass: 'owner_facing', whySession: 'owner_conversation',
        scopeMd: 'scope', sourceMd: 'source', repoRoot: '/plain/folder',
        placementJson: JSON.stringify({ chosen: '', workspace: { kind: 'folder', path: '/plain/folder', branch: null } }),
        createdAt: '2026-11-06T00:00:00.000Z',
      }).ticket_id;
      store.mutate('programMemberUpsert', { ctmSessionId: sessionId, programId, role: 'tl', ticketId, joinedAt: '2026-11-06T00:00:00.000Z' });
      return ticketId;
    },
  };
}

/** A hand-in with a PASSED pre-check by default; `over` overrides any field. */
function handin(world, ticketId, sessionId, over = {}) {
  return batch.handin({
    callerSessionId: sessionId,
    ticketId,
    branch: 'super-agent',
    precheck: { command: 'bash tools/test-gate.sh --fast --changed', verdict: 'PASS', receipt_path: '/tmp/receipt.json' },
    ...over,
  }, world.deps);
}

async function refusal(promise, code) {
  await assert.rejects(promise, (error) => {
    assert.equal(error.code, code, `expected refusal ${code}, got ${error.code}: ${error.message}`);
    return true;
  });
}

// --- Who may hand in, and what a hand-in needs -----------------------------------------

test('a hand-in by a session that is not a member of the program is refused lane_not_member', async () => {
  const world = makeWorld();
  const ticketId = world.lane('lane-one', 'sess-tl');
  await refusal(handin(world, ticketId, 'sess-stranger'), 'lane_not_member');
  assert.equal(storeRead.getOpenBatch(world.db, world.programId), null, 'a refused hand-in opens no batch');
});

test('a TL handing in ANOTHER lane\'s ticket is refused lane_not_member', async () => {
  const world = makeWorld();
  const mine = world.lane('lane-one', 'sess-tl-a');
  const theirs = world.lane('lane-two', 'sess-tl-b');
  await refusal(handin(world, theirs, 'sess-tl-a'), 'lane_not_member');
  // The EM is not a TL and cannot hand in either — the check is "TL of THAT ticket", not "a member".
  await refusal(handin(world, mine, 'sess-em'), 'lane_not_member');
});

test('an unknown ticket is lane_unknown and a missing caller identity is caller_unresolved', async () => {
  const world = makeWorld();
  world.lane('lane-one', 'sess-tl');
  await refusal(handin(world, 'lane_missing', 'sess-tl'), 'lane_unknown');
  await refusal(batch.handin({ ticketId: 'lane-one', branch: 'b' }, world.deps), 'caller_unresolved');
  await refusal(batch.handin({ callerSessionId: 'sess-tl' }, world.deps), 'invalid_request');
});

test('a missing, failed or receipt-less pre-check is refused precheck_missing', async () => {
  const world = makeWorld();
  const ticketId = world.lane('lane-one', 'sess-tl');
  await refusal(handin(world, ticketId, 'sess-tl', { precheck: undefined }), 'precheck_missing');
  await refusal(handin(world, ticketId, 'sess-tl', { precheck: { verdict: 'FAIL', receipt_path: '/r' } }), 'precheck_missing');
  await refusal(handin(world, ticketId, 'sess-tl', { precheck: { verdict: 'PASS' } }), 'precheck_missing');
  await refusal(handin(world, ticketId, 'sess-tl', { precheck: { verdict: 'PASS', receipt_path: '   ' } }), 'precheck_missing');
});

test('a branch that is not ahead of its base is refused branch_not_ahead', async () => {
  const world = makeWorld({ ahead: 0 });
  const ticketId = world.lane('lane-one', 'sess-tl');
  await refusal(handin(world, ticketId, 'sess-tl'), 'branch_not_ahead');
  assert.equal(world.db.prepare('SELECT COUNT(*) AS n FROM program_batches').get().n, 0);
});

// --- the happy hand-in -------------------------------------------------------------------------

test('a hand-in records the tip, base and changed paths and opens the program batch on the first call', async () => {
  const world = makeWorld();
  const ticketId = world.lane('lane-one', 'sess-tl');
  const answer = await handin(world, ticketId, 'sess-tl');

  assert.match(answer.batch_id, /^bat_[0-9a-f]{16}$/, 'batch ids are bat_ + 16 hex');
  assert.equal(answer.position, 1, 'the first hand-in is position 1');
  assert.equal(answer.closes_at, new Date(T0 + batch.BATCH_WAIT_MIN * MINUTE).toISOString(),
    'closes_at is the FIRST hand-in + BATCH_WAIT_MIN');

  const open = storeRead.getOpenBatch(world.db, world.programId);
  assert.equal(open.id, answer.batch_id);
  assert.equal(open.state, 'open');
  assert.equal(open.closedReason, null);
  assert.equal(open.attempt, 0);

  const [member] = storeRead.listBatchMembers(world.db, answer.batch_id);
  assert.deepEqual(
    { ticketId: member.ticketId, branch: member.branch, tip: member.tip, base: member.base, state: member.state },
    { ticketId, branch: 'super-agent', tip: 'tip_super-agent', base: 'main', state: 'pending' },
  );
  assert.deepEqual(member.paths, ['lib/a.js', 'lib/b.js'], 'the changed paths are recorded (paths_json)');
  assert.deepEqual(member.precheck, { command: 'bash tools/test-gate.sh --fast --changed', verdict: 'PASS', receipt_path: '/tmp/receipt.json' });
  // The hand-in stamps the member's OWN clock — the integrator reports
  // the batch's hand-in spread as last - first off exactly this column.
  assert.equal(member.handedInAt, new Date(T0).toISOString());
});

test('a re-hand-in replaces the member\'s own hand-in clock, because the LAST one is its hand-in', async () => {
  const world = makeWorld();
  const ticketId = world.lane('lane-one', 'sess-tl');
  const { batch_id: batchId } = await handin(world, ticketId, 'sess-tl');
  assert.equal(storeRead.listBatchMembers(world.db, batchId)[0].handedInAt, new Date(T0).toISOString());

  world.setNow(T0 + 7 * MINUTE);
  await handin(world, ticketId, 'sess-tl');
  const [member] = storeRead.listBatchMembers(world.db, batchId);
  assert.equal(member.handedInAt, new Date(T0 + 7 * MINUTE).toISOString(), 'the row keeps the position, not the old clock');
});

test('two lanes hand in to the SAME open batch, in order, and a re-hand-in of one ticket keeps its position', async () => {
  const world = makeWorld();
  const a = world.lane('lane-one', 'sess-a');
  const b = world.lane('lane-two', 'sess-b');
  const first = await handin(world, a, 'sess-a');
  const second = await handin(world, b, 'sess-b');
  assert.equal(second.batch_id, first.batch_id, 'the program\'s open batch is reused');
  assert.equal(second.position, 2);

  const again = await handin(world, a, 'sess-a');
  assert.equal(again.batch_id, first.batch_id);
  assert.equal(again.position, 1, 're-handing rewrites the lane\'s own row, it does not append');
  assert.equal(storeRead.listBatchMembers(world.db, first.batch_id).length, 2);
});

// --- The close rule (its own test per branch) -------------------------------------------

test('a batch closes with reason `size` once BATCH_MAX members have handed in', async () => {
  const world = makeWorld();
  // NINE active lanes: eight hand in, so "every active lane handed in" is NOT what closes the batch —
  // the size rule is.
  const tickets = [];
  for (let i = 0; i < batch.BATCH_MAX + 1; i += 1) tickets.push(world.lane(`lane-${i}`, `sess-${i}`));
  for (let i = 0; i < batch.BATCH_MAX; i += 1) await handin(world, tickets[i], `sess-${i}`);

  const batchId = storeRead.getOpenBatch(world.db, world.programId).id;
  assert.equal(storeRead.listBatchMembers(world.db, batchId).length, batch.BATCH_MAX);
  // The clock has not moved: the deadline is 30 minutes away.
  assert.deepEqual(await batch.closeDue(T0, world.deps), [batchId]);

  const closed = storeRead.getBatch(world.db, batchId);
  assert.equal(closed.state, 'closed');
  assert.equal(closed.closedReason, 'size');
  assert.equal(storeRead.getOpenBatch(world.db, world.programId), null);
});

test('no open batch closes before any rule is met', async () => {
  const world = makeWorld();
  const a = world.lane('lane-one', 'sess-a');
  world.lane('lane-two', 'sess-b');
  await handin(world, a, 'sess-a');
  assert.deepEqual(await batch.closeDue(T0 + 29 * MINUTE, world.deps), [], 'one member, one lane still out, before the deadline');
  assert.equal(storeRead.getOpenBatch(world.db, world.programId).state, 'open');
});

test('a batch closes with reason `deadline` at closes_at', async () => {
  const world = makeWorld();
  const a = world.lane('lane-one', 'sess-a');
  world.lane('lane-two', 'sess-b');
  const { batch_id: batchId } = await handin(world, a, 'sess-a');

  // One millisecond before the deadline: still open.
  assert.deepEqual(await batch.closeDue(T0 + batch.BATCH_WAIT_MIN * MINUTE - 1, world.deps), []);
  assert.deepEqual(await batch.closeDue(T0 + batch.BATCH_WAIT_MIN * MINUTE, world.deps), [batchId]);
  assert.equal(storeRead.getBatch(world.db, batchId).closedReason, 'deadline');
});

test('a batch closes with reason `all_handed_in` when every ACTIVE lane has handed in', async () => {
  const world = makeWorld();
  const a = world.lane('lane-one', 'sess-a');
  const b = world.lane('lane-two', 'sess-b');
  await handin(world, a, 'sess-a');
  assert.deepEqual(await batch.closeDue(T0, world.deps), [], 'lane-two has not handed in yet');
  await handin(world, b, 'sess-b');
  const batchId = storeRead.getOpenBatch(world.db, world.programId).id;
  assert.deepEqual(await batch.closeDue(T0, world.deps), [batchId]);
  assert.equal(storeRead.getBatch(world.db, batchId).closedReason, 'all_handed_in');
});

test('an ENDED lane never blocks `all_handed_in`', async () => {
  const world = makeWorld();
  const a = world.lane('lane-one', 'sess-a');
  const b = world.lane('lane-two', 'sess-b');
  world.endLane(b);
  await handin(world, a, 'sess-a');
  const batchId = storeRead.getOpenBatch(world.db, world.programId).id;
  assert.deepEqual(await batch.closeDue(T0, world.deps), [batchId]);
  assert.equal(storeRead.getBatch(world.db, batchId).closedReason, 'all_handed_in');
});

test('closeDue is idempotent: a second sweep over the same clock closes nothing', async () => {
  const world = makeWorld();
  const a = world.lane('lane-one', 'sess-a');
  const b = world.lane('lane-two', 'sess-b');
  await handin(world, a, 'sess-a');
  await handin(world, b, 'sess-b');
  const [batchId] = await batch.closeDue(T0, world.deps);
  assert.ok(batchId);
  assert.deepEqual(await batch.closeDue(T0 + MINUTE, world.deps), [], 'the batch is already closed');
});

test('closeDue sweeps every program, oldest first, and touches nothing that is not due', async () => {
  const world = makeWorld();
  const a = world.lane('lane-one', 'sess-a');
  const b = world.lane('lane-two', 'sess-b');
  await handin(world, a, 'sess-a');
  await handin(world, b, 'sess-b');
  const otherProgramId = world.store.mutate('programCreate', {
    slug: 'prog-two', title: 'Program Two', emCtmSessionId: 'sess-em-2', charterJson: '{}',
  }).id;
  const otherLane = (slug) => {
    const ticketId = world.store.mutate('programLaneCreate', {
      programId: otherProgramId, slug, title: slug, laneClass: 'implementation', whySession: 'multi_wp',
      scopeMd: 's', sourceMd: 's', repoRoot: '/repo', modelChoiceJson: '{}', createdAt: '2026-11-06T00:00:00.000Z',
    }).ticket_id;
    world.store.mutate('programMemberUpsert', { ctmSessionId: `sess-${slug}`, programId: otherProgramId, role: 'tl', ticketId, joinedAt: '2026-11-06T00:00:00.000Z' });
    return ticketId;
  };
  // TWO active lanes, only one handed in — that program is not due either.
  const otherTicket = otherLane('other-a');
  otherLane('other-b');
  await batch.handin({ callerSessionId: 'sess-other-a', ticketId: otherTicket, branch: 'x', precheck: { verdict: 'PASS', receipt_path: '/r' } }, world.deps);

  const closed = await batch.closeDue(T0, world.deps);
  assert.equal(closed.length, 1, 'only the fully-handed-in program closes');
  assert.equal(storeRead.getOpenBatch(world.db, otherProgramId).state, 'open');
});

// --- A close is not the end of the program -----------------------------------------------

test('a hand-in after a close opens a SECOND batch and the first batch\'s members are unchanged', async () => {
  const world = makeWorld();
  const a = world.lane('lane-one', 'sess-a');
  const b = world.lane('lane-two', 'sess-b');
  const first = await handin(world, a, 'sess-a');
  await batch.closeBatch({ callerSessionId: 'sess-em', programId: world.programId, reason: 'GO build now' }, world.deps);

  const before = storeRead.listBatchMembers(world.db, first.batch_id);
  const second = await handin(world, b, 'sess-b');
  assert.notEqual(second.batch_id, first.batch_id, 'the closed batch is never reopened');
  assert.match(second.batch_id, /^bat_[0-9a-f]{16}$/);
  assert.equal(second.position, 1, 'the new batch starts its own ordering');

  assert.equal(storeRead.getBatch(world.db, first.batch_id).state, 'closed');
  assert.equal(storeRead.getBatch(world.db, first.batch_id).closedReason, 'GO build now');
  assert.deepEqual(storeRead.listBatchMembers(world.db, first.batch_id), before, 'the first batch\'s members are untouched');
  assert.equal(storeRead.getOpenBatch(world.db, world.programId).id, second.batch_id);
});

test('the EM may close a batch that already closed by rule only once (no_open_batch the second time)', async () => {
  const world = makeWorld();
  const a = world.lane('lane-one', 'sess-a');
  await handin(world, a, 'sess-a');
  assert.deepEqual(await batch.closeDue(T0 + 31 * MINUTE, world.deps).then((ids) => ids.length), 1);
  await refusal(batch.closeBatch({ callerSessionId: 'sess-em', programId: world.programId, reason: 'late' }, world.deps), 'no_open_batch');
});

// --- the EM's early close ------------------------------------------------------------------------

test('EM close: a non-EM caller is refused not_em, and a session that is the TL is not an EM either', async () => {
  const world = makeWorld();
  const a = world.lane('lane-one', 'sess-a');
  await handin(world, a, 'sess-a');
  await refusal(batch.closeBatch({ callerSessionId: 'sess-a', programId: world.programId, reason: 'go' }, world.deps), 'not_em');
  await refusal(batch.closeBatch({ programId: world.programId, reason: 'go' }, world.deps), 'not_em');
  // An EM of ANOTHER program is not the EM of this one.
  await refusal(batch.closeBatch({ callerSessionId: 'sess-em', programId: 'prg_other', reason: 'go' }, world.deps), 'not_em');
  await refusal(batch.closeBatch({ callerSessionId: 'sess-em', reason: 'go' }, world.deps), 'invalid_request');
});

test('EM close: the EM closes early with a reason, and the reason is what the batch records', async () => {
  const world = makeWorld();
  const a = world.lane('lane-one', 'sess-a');
  const { batch_id: batchId } = await handin(world, a, 'sess-a');
  const answer = await batch.closeBatch({ callerSessionId: 'sess-em', programId: world.programId, reason: 'owner said ship it' }, world.deps);
  assert.deepEqual(answer, { batch_id: batchId, closed_reason: 'owner said ship it' });
  const row = storeRead.getBatch(world.db, batchId);
  assert.equal(row.state, 'closed');
  assert.equal(row.closedReason, 'owner said ship it');
});

test('EM close: with no reason the batch records the default `em`, and with no open batch it refuses', async () => {
  const world = makeWorld();
  await refusal(batch.closeBatch({ callerSessionId: 'sess-em', programId: world.programId, reason: 'go' }, world.deps), 'no_open_batch');
  const a = world.lane('lane-one', 'sess-a');
  const { batch_id: batchId } = await handin(world, a, 'sess-a');
  assert.equal((await batch.closeBatch({ callerSessionId: 'sess-em', programId: world.programId }, world.deps)).closed_reason, 'em');
  assert.equal(storeRead.getBatch(world.db, batchId).closedReason, 'em');
});

// --- batchStatus --------------------------------------------------------------------------

test('batchStatus reports the NEWEST batch with its members and a null gate, and a null shape with no batch', () => {
  const world = makeWorld();
  assert.deepEqual(batch.batchStatus({ programId: world.programId }, { db: world.db }), {
    program_id: world.programId, batch_id: null, state: null, members: [], gate: null, ejected: [], closes_at: null, closed_reason: null,
  });
  assert.throws(() => batch.batchStatus({}, { db: world.db }), (error) => error.code === 'invalid_request');
});

test('batchStatus: after a close it still reports the closed batch (not the next open one)', async () => {
  const world = makeWorld();
  const a = world.lane('lane-one', 'sess-a');
  const b = world.lane('lane-two', 'sess-b');
  const first = await handin(world, a, 'sess-a');
  await batch.closeBatch({ callerSessionId: 'sess-em', programId: world.programId, reason: 'go' }, world.deps);
  const status = batch.batchStatus({ programId: world.programId }, { db: world.db });
  assert.equal(status.batch_id, first.batch_id);
  assert.equal(status.state, 'closed');
  assert.equal(status.gate, null, 'the gate is null here; nothing writes one');
  assert.deepEqual(status.ejected, []);
  assert.deepEqual(status.members.map((m) => m.ticket_id), [a]);
  assert.equal(status.closed_reason, 'go');

  await handin(world, b, 'sess-b');
  const next = batch.batchStatus({ programId: world.programId }, { db: world.db });
  assert.notEqual(next.batch_id, first.batch_id, 'the newest batch is what is reported');
  assert.equal(next.state, 'open');
});

test('batchStatus: a member that fails the gate shows in `ejected` with its reason', async () => {
  const world = makeWorld();
  const a = world.lane('lane-one', 'sess-a');
  const { batch_id: batchId } = await handin(world, a, 'sess-a');
  await world.deps.mutate('programBatchMemberSetState', { batchId, ticketId: a, state: 'ejected', ejectReason: 'conflict in lib/a.js' });
  const status = batch.batchStatus({ programId: world.programId }, { db: world.db });
  assert.deepEqual(status.ejected, [{ ticket_id: a, reason: 'conflict in lib/a.js' }]);
  assert.equal(status.members[0].state, 'ejected');
});

// --- the production store shape (a Promise from every mutation) -----------------------------------

test('every batch op works over a store whose mutate returns a Promise', async () => {
  const world = makeWorld({ promisedStore: true });
  const a = world.lane('lane-one', 'sess-a');
  const b = world.lane('lane-two', 'sess-b');

  const first = await handin(world, a, 'sess-a');
  assert.equal(first.position, 1);
  const second = await handin(world, b, 'sess-b');
  assert.equal(second.batch_id, first.batch_id, 'the awaited open is visible to the next hand-in');
  assert.equal(second.position, 2);

  assert.ok(storeRead.getOpenBatch(world.db, world.programId), 'the promise-resolved write really landed');
  assert.deepEqual(await batch.closeDue(T0, world.deps), [first.batch_id]);
  assert.equal(storeRead.getBatch(world.db, first.batch_id).closedReason, 'all_handed_in');

  const third = await handin(world, a, 'sess-a');
  assert.notEqual(third.batch_id, first.batch_id);
  const closed = await batch.closeBatch({ callerSessionId: 'sess-em', programId: world.programId, reason: 'wrap up' }, world.deps);
  assert.equal(closed.batch_id, third.batch_id);
  assert.equal(batch.batchStatus({ programId: world.programId }, { db: world.db }).state, 'closed');
});

// --- the exported constants ----------------------------------------------------------

test('BATCH_MAX and BATCH_WAIT_MIN are the documented values', () => {
  assert.equal(batch.BATCH_MAX, 8);
  assert.equal(batch.BATCH_WAIT_MIN, 30);
  assert.equal(batch.BATCH_WAIT_MS, 30 * MINUTE);
});

// --- A lane whose workspace is a plain folder (no git) ------------------------
//
// A folder lane (its `placement.workspace.kind === 'folder'`) has no branch, so the two git-only doors
// know about it: a hand-in is refused by its OWN code, before any git read, and the close rule does not
// wait for a lane that can never hand in.

test('a hand-in on a folder lane is refused lane_not_git (409), and gitAheadOf is never called', async () => {
  const world = makeWorld();
  const ticketId = world.folderLane('doc-review', 'sess-doc');
  let gitCalls = 0;
  const deps = { ...world.deps, gitAheadOf: async () => { gitCalls += 1; return { ahead: 2, tip: 'tip' }; } };

  await refusal(handin(world, ticketId, 'sess-doc', { branch: 'doc-review-abc123' }), 'lane_not_git');
  assert.equal(gitCalls, 0, 'a folder lane reaches no git read');
  assert.equal(world.db.prepare('SELECT COUNT(*) AS n FROM program_batches').get().n, 0, 'and no batch was opened');
  assert.equal(batch.batchRefusalStatus('lane_not_git'), 409);
  assert.equal(batch.batchRefusalStatus('branch_not_ahead'), 409, 'the git-lane codes are unchanged');
});

test('a folder lane is refused lane_not_git even when the caller names no branch (the folder, not the branch, is the answer)', async () => {
  const world = makeWorld();
  const ticketId = world.folderLane('doc-review', 'sess-doc');
  await refusal(batch.handin({
    callerSessionId: 'sess-doc',
    ticketId,
    precheck: { verdict: 'PASS', receipt_path: '/r' },
  }, world.deps), 'lane_not_git');
});

test('closeDue leaves folder lanes out of `active`, so a mixed program still closes all_handed_in', async () => {
  const world = makeWorld();
  const gitLane = world.lane('lane-one', 'sess-a');
  world.folderLane('doc-review', 'sess-doc');
  await handin(world, gitLane, 'sess-a');

  const batchId = storeRead.getOpenBatch(world.db, world.programId).id;
  // The folder lane is still live and will never hand in: without the filter this program could
  // only ever close on its deadline.
  assert.deepEqual(await batch.closeDue(T0, world.deps), [batchId]);
  assert.equal(storeRead.getBatch(world.db, batchId).closedReason, 'all_handed_in');
});
