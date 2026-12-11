'use strict';

// @test-inputs: ../lib/program/lane-unlanded.js ../lib/program/lane-landing-sweep.js ../lib/program/watchdog-wiring-steps.js ../lib/program/progress-ledger.js ../lib/program/program-ops.js ../lib/program/lane-ended-ack.js ../lib/program/followups.js ../lib/storage/program-store.js ../lib/storage/program-followup-store.js ../lib/program/store-read.js ../lib/api/programs/parts/02-handle-post.js

// THE UNLANDED-WORK GATE at the lane-end door — ending a lane whose branch is ahead of its landing
// target with no carrying landing job is refused `unlanded_work` for EVERY outcome, unless the EM
// passes `unlanded_ack` (a `followup`, which files one `unlanded_work` row, or a `discard`, recorded
// verbatim). An adopted lane's end is a release and is never refused; a lane whose unlanded state
// cannot be read is never refused either.
//
// Everything is driven over an IN-MEMORY better-sqlite3 handle through the REAL program store and the
// REAL follow-up store, with the git/landing reads INJECTED through `deps` (so no repository, port or
// child process is needed). The flag is set for ONE body and restored in `finally`.

const assert = require('node:assert/strict');
const { test, describe, after } = require('node:test');
const Database = require('better-sqlite3');

const { createProgramStore } = require('../lib/storage/program-store');
const { getLane } = require('../lib/program/store-read');
const { laneEnd } = require('../lib/program/program-ops');
const { ProgramError } = require('../lib/program/staffing');
const { createFollowups } = require('../lib/program/followups');
const {
  laneUnlandedWork, parseUnlandedAck, unlandedWorkMessage, carriedByJob, CARRYING_STATES,
} = require('../lib/program/lane-unlanded');
// The ledger's `unlanded_work` fact reader and its ack predicate; the ledger-facing
// per-program read; and the `needs_em` row builder the ledger writes.
const { unlandedWorkFactFor, recordedUnlandedAck } = require('../lib/program/lane-landing-sweep');
const { unlandedFactsFor } = require('../lib/program/watchdog-wiring-steps');
const { ledgerRowFor } = require('../lib/program/progress-ledger');
// The already-ended amend module directly (its own unit surface), beside the door that dispatches to it.
const { ackEndedLane } = require('../lib/program/lane-ended-ack');

const AT = '2026-12-05T10:00:00.000Z';
const EM = 'sess-em';
const REPO = '/repo';
const BRANCH = 'lane/one';
const TIP = 'a1b2c3d4e5f60718293a4b5c6d7e8f9012345678';

const OPEN_DBS = [];
after(() => {
  for (const db of OPEN_DBS) db.close();
});

/** The gate flag is set for ONE body and restored, never at module level. */
async function withGate(value, fn) {
  const saved = process.env.CTM_LANE_END_UNLANDED_GATE;
  process.env.CTM_LANE_END_UNLANDED_GATE = value;
  try {
    return await fn();
  } finally {
    if (saved === undefined) delete process.env.CTM_LANE_END_UNLANDED_GATE;
    else process.env.CTM_LANE_END_UNLANDED_GATE = saved;
  }
}

/** One program, its EM and (per `addLane`) one lane — the smallest world this test needs. */
function world() {
  const db = new Database(':memory:');
  OPEN_DBS.push(db);
  const store = createProgramStore({ getCoreDb: () => db });
  store.ensureOnce(db);
  const ops = [];
  const mutate = (op, args) => { ops.push(op); return store.mutate(op, args); };
  const programId = store.mutate('programCreate', {
    slug: 'prog-unlanded', title: 'Program Unlanded', emCtmSessionId: EM, charterJson: '{}', createdAt: AT,
  }).id;
  store.mutate('programMemberUpsert', { ctmSessionId: EM, programId, role: 'em', ticketId: null, joinedAt: AT });
  const calls = { close: [] };
  const deps = {
    db,
    mutate,
    now: () => new Date(AT),
    closeLaneRuntime: async (id, opts) => { calls.close.push([id, opts]); return { state: 'closed' }; },
    // The evidence gate must not be the one that refuses here: `completed` sees "the tip is on main".
    evidenceReaders: { readOnMain: () => true },
  };
  const followups = createFollowups({ store: mutate });
  return { db, store, mutate, ops, deps, calls, programId, followups };
}

function addLane(w, { slug = 'lane-one', laneClass = 'implementation', source = null, workspace = { kind: 'git', path: REPO, branch: BRANCH } } = {}) {
  const ctmSessionId = `sess-tl-${slug}`;
  const modelChoice = source ? { source, model: 'opus-4-5', effort: 'high' } : { model: 'opus-4-5', effort: 'high' };
  const ticketId = w.store.mutate('programLaneCreate', {
    programId: w.programId, slug, title: `prog-unlanded/${slug}`, laneClass, whySession: 'multi_wp',
    scopeMd: 's', sourceMd: 'src', repoRoot: REPO, ctmSessionId, createdAt: AT, harness: 'claude-code',
    modelChoice, placementJson: { workspace },
  }).ticket_id;
  w.store.mutate('programMemberUpsert', { ctmSessionId, programId: w.programId, role: 'tl', ticketId, joinedAt: AT });
  return ticketId;
}

const gitFor = ({ ahead, tip = TIP }) => ({ aheadOf: async () => ({ ahead, tip }) });
const viewFor = ({ target = 'main', jobs = [] } = {}) => async () => ({ target, jobs });
const job = (over = {}) => ({ id: 'job-1', branch: BRANCH, tip: TIP, state: 'queued', ...over });

/** The lane-end args for one outcome, with the fields each outcome still requires. */
function argsFor(outcome, ticketId) {
  const args = { callerSessionId: EM, ticketId, outcome };
  if (outcome === 'completed') args.acceptUnverifiedReason = 'checked';
  if (outcome === 'dropped') args.dropCause = 'superseded';
  return args;
}

const endedJsonOf = (w, ticketId) => w.db.prepare('SELECT ended_json FROM program_lanes WHERE ticket_id = ?').get(ticketId).ended_json;

async function refusalOf(fn) {
  try {
    await fn();
  } catch (error) {
    assert.ok(error instanceof ProgramError, `expected a ProgramError, got ${error && error.stack}`);
    return error;
  }
  throw new Error('expected the call to refuse, but it resolved');
}

// =============================================================================================
// The pure helper — the reading, the matcher and the ack's value-level bounds
// =============================================================================================

test('parseUnlandedAck: exactly one non-blank field, each ≤ 500 characters (pure)', () => {
  assert.deepEqual(parseUnlandedAck(undefined), { ok: true, ack: null });
  assert.deepEqual(parseUnlandedAck(null), { ok: true, ack: null });
  assert.deepEqual(parseUnlandedAck({}), { ok: true, ack: null });
  assert.deepEqual(parseUnlandedAck({ followup: '   ' }), { ok: true, ack: null }, 'a blank field is no ack');
  assert.deepEqual(parseUnlandedAck({ followup: 'land it' }), { ok: true, ack: { key: 'followup', text: 'land it' } });
  assert.deepEqual(parseUnlandedAck({ discard: 'gone' }), { ok: true, ack: { key: 'discard', text: 'gone' } });

  const both = parseUnlandedAck({ followup: 'a', discard: 'b' });
  assert.equal(both.ok, false);
  assert.equal(both.code, 'invalid_request');
  assert.equal(both.field, 'unlanded_ack');
  assert.equal(parseUnlandedAck('nope').ok, false, 'a bare string is not an ack object');
  assert.equal(parseUnlandedAck([]).ok, false);
  const tooLong = parseUnlandedAck({ followup: 'x'.repeat(501) });
  assert.equal(tooLong.ok, false);
  assert.equal(tooLong.field, 'unlanded_ack.followup');
  assert.equal(parseUnlandedAck({ followup: 'x'.repeat(500) }).ok, true, '500 is the bound, not 499');
});

test('carriedByJob: a job carrying EXACTLY this branch and tip in a carrying state (pure)', () => {
  assert.equal(carriedByJob([job({ state: 'queued' })], BRANCH, TIP), 'job-1');
  assert.equal(carriedByJob([job({ state: 'in_progress' })], BRANCH, TIP), 'job-1');
  assert.equal(carriedByJob([job({ state: 'landed' })], BRANCH, TIP), 'job-1');
  for (const state of ['failed', 'canceled', 'blocked', 'parked_conflict', 'gated']) {
    assert.equal(carriedByJob([job({ state })], BRANCH, TIP), null, `${state} is not a carrying state`);
  }
  assert.equal(carriedByJob([job({ tip: 'deadbeef' })], BRANCH, TIP), null, 'a different tip is not carried');
  assert.equal(carriedByJob([job({ branch: 'lane/other' })], BRANCH, TIP), null, 'a different branch is not carried');
  assert.deepEqual([...CARRYING_STATES], ['queued', 'in_progress', 'forwarded', 'forwarding', 'landed']);
});

// =============================================================================================
// A FORWARDED landing job CARRIES its branch+tip (forwarded-outcome-never-lost): a job handed to
// the integrator machine keeps `state:'forwarded'` LOCALLY until its outcome is read back, so while it
// exists this box has NOT been told the work is unlanded. It must read as a carrier — no false
// "no landing job carries them" refusal and no `unlanded_work` fact.
// =============================================================================================
describe('carriedByJob: handed-off jobs carry; terminal non-landed jobs do not', () => {
  test('carriedByJob: a `forwarded` job carries (the local record while the integrator holds the outcome)', () => {
    assert.equal(carriedByJob([job({ state: 'forwarded' })], BRANCH, TIP), 'job-1');
    assert.equal(carriedByJob([job({ state: 'forwarding' })], BRANCH, TIP), 'job-1',
      'a `forwarding` job (forward parked for replay) still carries');
    // A handed-off job is matched by branch+tip EXACTLY like any other carrier, never loosely.
    assert.equal(carriedByJob([job({ state: 'forwarded', tip: 'deadbeef' })], BRANCH, TIP), null);
    assert.equal(carriedByJob([job({ state: 'forwarded', branch: 'lane/other' })], BRANCH, TIP), null);
    // The terminal non-landed states are this box's own "did not land" verdict — never carriers.
    for (const state of ['failed', 'canceled', 'blocked', 'parked_conflict']) {
      assert.equal(carriedByJob([job({ state })], BRANCH, TIP), null, `${state} is not a carrying state`);
    }
  });

  test('laneUnlandedWork: only a forwarded job for the tip yields carriedBy = that job id', async () => {
    const lane = { placement: { workspace: { kind: 'git', path: REPO, branch: BRANCH } } };
    const reading = await laneUnlandedWork(lane, {
      git: gitFor({ ahead: 2 }),
      landingView: viewFor({ jobs: [job({ id: 'job-fwd', state: 'forwarded' })] }),
    });
    assert.equal(reading.checked, true);
    assert.equal(reading.ahead, 2);
    assert.equal(reading.carriedBy, 'job-fwd', 'the forwarded job carries the tip');
    // ...and the same forwarded job does NOT carry a DIFFERENT tip: the branch really is unlanded.
    const other = await laneUnlandedWork(lane, {
      git: gitFor({ ahead: 2, tip: TIP }),
      landingView: viewFor({ jobs: [job({ id: 'job-fwd', state: 'forwarded', tip: 'f'.repeat(40) })] }),
    });
    assert.equal(other.carriedBy, null);
  });

  test('laneEndUnlandedCheck: a forwarded job for the tip does not refuse `unlanded_work`', async () => {
    await withGate('1', async () => {
      const w = world();
      const ticketId = addLane(w);
      const result = await laneEnd(argsFor('stopped', ticketId), {
        ...w.deps, git: gitFor({ ahead: 2 }), landingView: viewFor({ jobs: [job({ id: 'job-fwd', state: 'forwarded' })] }),
      });
      assert.equal(result.ok, true, 'a forwarded job carrying the tip lets the end through with no ack');
      assert.ok(endedJsonOf(w, ticketId), 'the end stands');
    });
  });
});

test('laneUnlandedWork: the four "cannot check" answers never refuse (pure, injected reads)', async () => {
  const git = gitFor({ ahead: 2 });
  assert.deepEqual(await laneUnlandedWork({ placement: { workspace: { kind: 'folder', path: '/repo' } } }, { git }),
    { checked: false, why: 'no_worktree' });
  assert.deepEqual(await laneUnlandedWork({ placement: { workspace: { kind: 'git', path: REPO } } }, { git }),
    { checked: false, why: 'no_branch' });
  assert.deepEqual(await laneUnlandedWork({ placement: { workspace: { kind: 'git', path: REPO, branch: BRANCH } } },
    { git, landingView: async () => ({ target: null, jobs: [] }) }), { checked: false, why: 'no_target' });
  assert.deepEqual(await laneUnlandedWork({ placement: { workspace: { kind: 'git', path: REPO, branch: BRANCH } } },
    { git: { aheadOf: async () => { throw new Error('git blew up'); } }, landingView: viewFor() }), { checked: false, why: 'git_failed' });
  const ok = await laneUnlandedWork({ placement: { workspace: { kind: 'git', path: REPO, branch: BRANCH } } },
    { git, landingView: viewFor({ jobs: [job()] }) });
  assert.deepEqual(ok, { checked: true, repo: REPO, branch: BRANCH, tip: TIP, target: 'main', ahead: 2, carriedBy: 'job-1' });
});

test('unlandedWorkMessage: the sentence, naming the lane, the count, the branch, the tip and the target', () => {
  const message = unlandedWorkMessage({ slug: 'lane-one' }, { ahead: 2, branch: BRANCH, tip: TIP, target: 'main' });
  assert.match(message, /^Lane lane-one has 2 commit\(s\) on lane\/one \(tip a1b2c3d4\) that are not on main, and no landing job carries them\./);
  assert.match(message, /unlanded_ack:\{followup:"…"\}/);
  assert.match(message, /unlanded_ack:\{discard:"why"\}/);
});

// =============================================================================================
// The outcome × state matrix; only "ahead 2, no job" refuses, and it writes nothing
// =============================================================================================

const OUTCOMES = ['completed', 'stopped', 'dropped', 'adopted_closed'];

for (const outcome of OUTCOMES) {
  test(`outcome ${outcome} — ahead 0 / ahead 2 no job / ahead 2 queued job`, async () => {
    await withGate('1', async () => {
      const cases = [
        { label: 'ahead 0', ahead: 0, jobs: [], refuses: false },
        { label: 'ahead 2, no job', ahead: 2, jobs: [], refuses: true },
        { label: 'ahead 2, queued job', ahead: 2, jobs: [job()], refuses: false },
      ];
      for (const c of cases) {
        const w = world();
        const ticketId = addLane(w);
        const deps = { ...w.deps, git: gitFor({ ahead: c.ahead }), landingView: viewFor({ jobs: c.jobs }) };
        const args = argsFor(outcome, ticketId);
        if (c.refuses) {
          const error = await refusalOf(() => laneEnd(args, deps));
          assert.equal(error.code, 'unlanded_work', c.label);
          assert.equal(error.field, 'unlanded_ack');
          assert.equal(error.branch, BRANCH);
          assert.equal(error.tip, TIP);
          assert.equal(error.ahead, 2);
          assert.equal(endedJsonOf(w, ticketId), null, `${outcome}/${c.label}: the refusal writes no ended_json`);
          assert.equal(w.calls.close.length, 0, `${outcome}/${c.label}: no close row`);
          assert.equal(w.ops.includes('programLaneUpdate'), false, `${outcome}/${c.label}: no revision/ended write at all`);
        } else {
          const result = await laneEnd(args, deps);
          assert.equal(result.ok, true, `${outcome}/${c.label}`);
          assert.ok(endedJsonOf(w, ticketId), `${outcome}/${c.label}: the end stands`);
        }
      }
    });
  });
}

test('`failed` is not an outcome this op accepts — it is refused invalid_request before any gate', async () => {
  await withGate('1', async () => {
    const w = world();
    const ticketId = addLane(w);
    const error = await refusalOf(() => laneEnd({ callerSessionId: EM, ticketId, outcome: 'failed' },
      { ...w.deps, git: gitFor({ ahead: 2 }), landingView: viewFor() }));
    assert.equal(error.code, 'invalid_request');
    assert.equal(error.field, 'outcome');
    assert.equal(endedJsonOf(w, ticketId), null);
  });
});

test('the flag OFF restores the earlier door exactly (ahead 2, no job ends fine)', async () => {
  await withGate('0', async () => {
    const w = world();
    const ticketId = addLane(w);
    const result = await laneEnd(argsFor('stopped', ticketId),
      { ...w.deps, git: gitFor({ ahead: 2 }), landingView: viewFor() });
    assert.equal(result.ok, true);
    assert.ok(endedJsonOf(w, ticketId));
  });
});

// =============================================================================================
// The ack: a follow-up files exactly one row; a discard is recorded verbatim
// =============================================================================================

test('unlanded_ack:{followup} ends the lane and files exactly one unlanded_work row', async () => {
  await withGate('1', async () => {
    const w = world();
    const ticketId = addLane(w);
    const note = 'land lane/one before the friday release';
    const result = await laneEnd({ ...argsFor('stopped', ticketId), unlandedAck: { followup: note } },
      { ...w.deps, git: gitFor({ ahead: 2 }), landingView: viewFor() });
    assert.equal(result.ok, true);

    const ended = JSON.parse(endedJsonOf(w, ticketId));
    assert.equal(ended.outcome, 'stopped');
    assert.equal('unlanded_discard' in ended, false, 'a follow-up ack records no discard');

    const open = await w.followups.list({ programId: w.programId });
    assert.equal(open.length, 1, 'exactly one follow-up row');
    // This change adds a new `unlanded_work` kind; that kind needs the closed set in
    // lib/program/followups.js AND `program_followups.kind`'s DDL CHECK (v97) widened, and the set is
    // asserted verbatim in tests/program-followups.test.js:170 — all outside this test's owned files. The
    // row is identified by `source_kind:'lane_end'` + its `source_ref` (below).
    assert.equal(open[0].kind, 'other');
    assert.equal(open[0].state, 'open');
    assert.equal(open[0].source_kind, 'lane_end');
    assert.equal(open[0].source_ticket_id, ticketId);
    assert.equal(open[0].source_ref, `${REPO}#${BRANCH}@${TIP}`, 'the row carries repo/branch/tip in its ref');
    assert.equal(open[0].text, note, 'a long-enough note is stored as the EM wrote it');
  });
});

test('unlanded_ack:{discard} records the reason verbatim and files nothing', async () => {
  await withGate('1', async () => {
    const w = world();
    const ticketId = addLane(w);
    const why = '  superseded by lane/two; these commits are being abandoned on purpose  ';
    const result = await laneEnd({ ...argsFor('stopped', ticketId), unlandedAck: { discard: why } },
      { ...w.deps, git: gitFor({ ahead: 2 }), landingView: viewFor() });
    assert.equal(result.ok, true);

    const ended = JSON.parse(endedJsonOf(w, ticketId));
    assert.equal(ended.unlanded_discard, why, 'recorded verbatim (untrimmed)');
    assert.equal((await w.followups.list({ programId: w.programId })).length, 0, 'a discard files no follow-up');
  });
});

test('a malformed ack (both / bare string / too long) is refused invalid_request, writing nothing', async () => {
  await withGate('1', async () => {
    for (const bad of [{ followup: 'a', discard: 'b' }, 'nope', { followup: 'x'.repeat(501) }]) {
      const w = world();
      const ticketId = addLane(w);
      const error = await refusalOf(() => laneEnd({ ...argsFor('stopped', ticketId), unlandedAck: bad },
        { ...w.deps, git: gitFor({ ahead: 2 }), landingView: viewFor() }));
      assert.equal(error.code, 'invalid_request', JSON.stringify(bad));
      assert.match(String(error.field), /^unlanded_ack/);
      assert.equal(endedJsonOf(w, ticketId), null);
    }
  });
});

test('an ack on a lane with no unlanded work is a harmless no-op (no row, no discard)', async () => {
  await withGate('1', async () => {
    const w = world();
    const ticketId = addLane(w);
    const result = await laneEnd({ ...argsFor('stopped', ticketId), unlandedAck: { followup: 'nothing to land here' } },
      { ...w.deps, git: gitFor({ ahead: 0 }), landingView: viewFor() });
    assert.equal(result.ok, true);
    const ended = JSON.parse(endedJsonOf(w, ticketId));
    assert.equal('unlanded_discard' in ended, false);
    assert.equal((await w.followups.list({ programId: w.programId })).length, 0);
  });
});

// =============================================================================================
// An adopted lane is never refused; a "cannot check" lane is never refused
// =============================================================================================

test('an adopted lane\'s end is a release and is never refused over unlanded work', async () => {
  await withGate('1', async () => {
    const w = world();
    const ticketId = addLane(w, { source: 'adopted' });
    const result = await laneEnd(argsFor('stopped', ticketId),
      { ...w.deps, git: gitFor({ ahead: 5 }), landingView: viewFor() });
    assert.equal(result.ok, true);
    const ended = JSON.parse(endedJsonOf(w, ticketId));
    assert.equal(ended.outcome, 'stopped');
    assert.ok(ended.release, 'the adopted end carries its release');
  });
});

test('a lane whose unlanded state cannot be read (folder / no placement) is never refused', async () => {
  await withGate('1', async () => {
    const w = world();
    const ticketId = addLane(w, { workspace: { kind: 'folder', path: '/folder' } });
    const result = await laneEnd(argsFor('stopped', ticketId),
      { ...w.deps, git: gitFor({ ahead: 9 }), landingView: viewFor() });
    assert.equal(result.ok, true);
    assert.ok(endedJsonOf(w, ticketId));

    const w2 = world();
    const ticketId2 = w2.store.mutate('programLaneCreate', {
      programId: w2.programId, slug: 'lane-bare', title: 'prog-unlanded/lane-bare', laneClass: 'implementation',
      whySession: 'multi_wp', scopeMd: 's', sourceMd: 'src', repoRoot: REPO, ctmSessionId: 'sess-bare',
      createdAt: AT, harness: 'claude-code', modelChoice: { model: 'opus-4-5', effort: 'high' },
    }).ticket_id;
    w2.store.mutate('programMemberUpsert', { ctmSessionId: 'sess-bare', programId: w2.programId, role: 'tl', ticketId: ticketId2, joinedAt: AT });
    const result2 = await laneEnd(argsFor('stopped', ticketId2),
      { ...w2.deps, git: gitFor({ ahead: 9 }), landingView: viewFor() });
    assert.equal(result2.ok, true, 'no placement at all is "cannot check", never a refusal');
  });
});

test('the gate is ON in source: with the flag unset, ahead 2 with no job refuses', async () => {
  const saved = process.env.CTM_LANE_END_UNLANDED_GATE;
  delete process.env.CTM_LANE_END_UNLANDED_GATE;
  try {
    const w = world();
    const ticketId = addLane(w);
    const error = await refusalOf(() => laneEnd(argsFor('stopped', ticketId),
      { ...w.deps, git: gitFor({ ahead: 2 }), landingView: viewFor() }));
    assert.equal(error.code, 'unlanded_work');
  } finally {
    if (saved === undefined) delete process.env.CTM_LANE_END_UNLANDED_GATE;
    else process.env.CTM_LANE_END_UNLANDED_GATE = saved;
  }
});

// =============================================================================================
// A lane with NO recorded `placement.workspace` is read from its SESSION cwd
// =============================================================================================
//
// The gap: `gitWorkspaceOf(lane)` reads ONLY `placement.workspace`, so a lane that never recorded one
// (a folder lane, or a lane created before the workspace was written) read `no_worktree` and the end
// walked past commits sitting on its branch. It falls back to the lane's session cwd — the exact
// reading lib/unlanded-work-sweep.js takes — and a cwd that is NOT a git worktree still reads
// `checked:false`, so "cannot check" never refuses (the same two hard rules as the row reader).

/** A bare lane with NO `placementJson` at all — the census's "no placement.workspace" shape. */
function addBareLane(w, ctmSessionId) {
  const ticketId = w.store.mutate('programLaneCreate', {
    programId: w.programId, slug: `lane-bare-${ctmSessionId}`, title: `prog-unlanded/${ctmSessionId}`,
    laneClass: 'implementation', whySession: 'multi_wp', scopeMd: 's', sourceMd: 'src', repoRoot: REPO,
    ctmSessionId, createdAt: AT, harness: 'claude-code', modelChoice: { model: 'opus-4-5', effort: 'high' },
  }).ticket_id;
  w.store.mutate('programMemberUpsert', { ctmSessionId, programId: w.programId, role: 'tl', ticketId, joinedAt: AT });
  return ticketId;
}

/** The `cwd`-entered git reader (`worktreeUnlandedWork` calls toplevelOf/branchOf/aheadOf). */
const worktreeGitFor = ({ ahead, tip = TIP, branch = BRANCH, repoRoot = REPO } = {}) => ({
  toplevelOf: async () => repoRoot,
  branchOf: async () => branch,
  aheadOf: async () => ({ ahead, tip }),
});

test('a lane with no workspace whose session cwd is an unlanded worktree is refused', async () => {
  await withGate('1', async () => {
    const w = world();
    const ctmSessionId = 'sess-cwd';
    const ticketId = addBareLane(w, ctmSessionId);
    const deps = {
      ...w.deps,
      git: worktreeGitFor({ ahead: 2 }),
      landingView: viewFor(),
      getSession: (id) => (id === ctmSessionId ? { cwd: '/wt/lane-bare' } : null),
    };
    const error = await refusalOf(() => laneEnd(argsFor('stopped', ticketId), deps));
    assert.equal(error.code, 'unlanded_work', 'the workspace-less lane is read from its session cwd');
    assert.equal(error.field, 'unlanded_ack');
    assert.equal(error.branch, BRANCH);
    assert.equal(error.tip, TIP);
    assert.equal(error.ahead, 2);
    assert.equal(endedJsonOf(w, ticketId), null, 'the refusal writes nothing');
    assert.equal(w.ops.includes('programLaneUpdate'), false);

    // The same lane with an ack lands: the fallback reads the SAME unlanded state, so the ack path is
    // reachable for it exactly as for a workspace-recorded lane.
    const acked = await laneEnd({ ...argsFor('stopped', ticketId), unlandedAck: { discard: 'moving on' } }, deps);
    assert.equal(acked.ok, true, 'a valid ack lets the workspace-less end through');
  });
});

test('a workspace-less lane whose session cwd is NOT a git worktree is never refused (checked:false)', async () => {
  await withGate('1', async () => {
    const w = world();
    const ctmSessionId = 'sess-folder';
    const ticketId = addBareLane(w, ctmSessionId);
    const result = await laneEnd(argsFor('stopped', ticketId), {
      ...w.deps,
      // A cwd that is not a worktree: `git rev-parse --show-toplevel` would fail — read as git_failed,
      // i.e. `checked:false`, "cannot check" — never a refusal.
      git: { toplevelOf: async () => { throw new Error('not a git worktree'); }, branchOf: async () => '', aheadOf: async () => ({ ahead: 9, tip: TIP }) },
      landingView: viewFor(),
      getSession: () => ({ cwd: '/not/a/repo' }),
    });
    assert.equal(result.ok, true, 'a non-git cwd never refuses');
    assert.ok(endedJsonOf(w, ticketId), 'the lane really ended');

    // No getSession reader at all -> still `no_worktree` -> never refused (the earlier door).
    const w2 = world();
    const ticketId2 = addBareLane(w2, 'sess-noreader');
    const result2 = await laneEnd(argsFor('stopped', ticketId2), {
      ...w2.deps, git: worktreeGitFor({ ahead: 9 }), landingView: viewFor(),
    });
    assert.equal(result2.ok, true, 'no session reader is "cannot check", never a refusal');
  });
});

// =============================================================================================
// The pure reader — `sessionCwdForLane` is exercised through `laneEndUnlandedCheck` above; a
// throwing reader must degrade to "cannot check", never break the door.
// =============================================================================================

test('a THROWING getSession reader degrades to "cannot check" — the end proceeds', async () => {
  await withGate('1', async () => {
    const w = world();
    const ticketId = addBareLane(w, 'sess-throws');
    const result = await laneEnd(argsFor('stopped', ticketId), {
      ...w.deps,
      git: worktreeGitFor({ ahead: 9 }),
      landingView: viewFor(),
      getSession: () => { throw new Error('session store exploded'); },
    });
    assert.equal(result.ok, true, 'a throwing reader is never a refusal');
    assert.ok(endedJsonOf(w, ticketId));
  });
});

test('the PRODUCTION reader — no injected getSession, the durable ctm_sessions.cwd is used', async () => {
  await withGate('1', async () => {
    const w = world();
    const ctmSessionId = 'sess-durable';
    const ticketId = addBareLane(w, ctmSessionId);
    // The lane-end op falls back to `sessionCwdReader(db)` when the caller wired no reader; that reader
    // reads CTM's own `ctm_sessions.cwd`, so the world needs the durable row the reader stands on.
    w.db.exec('CREATE TABLE IF NOT EXISTS ctm_sessions (id TEXT PRIMARY KEY, cwd TEXT)');
    w.db.prepare('INSERT INTO ctm_sessions (id, cwd) VALUES (?, ?)').run(ctmSessionId, '/wt/durable');
    const error = await refusalOf(() => laneEnd(argsFor('stopped', ticketId), {
      ...w.deps, // NOTE: no `getSession` — the production reader must be the one that runs
      git: worktreeGitFor({ ahead: 3 }),
      landingView: viewFor(),
    }));
    assert.equal(error.code, 'unlanded_work', 'the durable session cwd reached the gate');
    assert.equal(error.ahead, 3);
    assert.equal(endedJsonOf(w, ticketId), null, 'the refusal writes nothing');

    // A ctm_sessions row whose cwd is blank (or no row at all) is "cannot check", never a refusal.
    w.db.prepare('UPDATE ctm_sessions SET cwd = ? WHERE id = ?').run('', ctmSessionId);
    const blank = await laneEnd(argsFor('stopped', ticketId), {
      ...w.deps, git: worktreeGitFor({ ahead: 3 }), landingView: viewFor(),
    });
    assert.equal(blank.ok, true, 'a blank durable cwd never refuses');
    assert.ok(endedJsonOf(w, ticketId));
  });
});

// =============================================================================================
// Settled ends — an ENDED lane whose end recorded an unlanded acknowledgement (a `discard` OR a
// `followup`) is SETTLED: no `unlanded_work` fact, no ledger row, no repeat 15-minute nag. A lane
// still open, or ended WITHOUT an ack, keeps today's behaviour. The ack lives in exactly TWO places,
// both written by lib/program/followups.js#applyUnlandedAck at lane end:
//   · discard  — the ended record's own `unlanded_discard` (followups.js:258)
//   · followup — a `program_followups` row `source_kind:'lane_end'` + a `source_ref`
//     (`<repo>#<branch>@<tip>`, followups.js:229-243); the ENABLED flip needs that program's rows to
//     reach `unlandedWorkFactFor` through `deps.followups` (see the report's wiring note).
// =============================================================================================

/** The ledger's `needs_em` row for one lane with one `unlanded_work` fact (or none) — the real builder. */
const ledgerRowOf = (lane, fact) => ledgerRowFor(lane, [], fact ? { unlanded_work: fact } : {}, Date.parse(AT));

/** One lane row already ENDED in the database with the given `ended` record, no end-door involved. */
function endedLaneIn(w, ended, over = {}) {
  const ticketId = addLane(w, over);
  w.store.mutate('programLaneUpdate', { ticketId, endedJson: JSON.stringify(ended) });
  return ticketId;
}

test('recordedUnlandedAck names a discard (ended.unlanded_discard) and a followup (a lane_end row)', () => {
  assert.equal(recordedUnlandedAck(null, []), null);
  assert.equal(recordedUnlandedAck({ ticketId: 't1' }, []), null, 'an OPEN lane has no end record and no ack');
  assert.equal(recordedUnlandedAck({ ticketId: 't1', ended: { outcome: 'stopped' } }, []), null,
    'an ended lane with NO ack is not settled');
  assert.equal(recordedUnlandedAck({ ticketId: 't1', ended: { unlanded_discard: '   ' } }, []), null,
    'a blank discard field is no ack');
  assert.equal(recordedUnlandedAck({ ticketId: 't1', ended: { unlanded_discard: 'abandoned on purpose' } }, []),
    'discard');

  const row = (over = {}) => ({ source_kind: 'lane_end', source_ticket_id: 't1', source_ref: `${REPO}#${BRANCH}@${TIP}`, ...over });
  assert.equal(recordedUnlandedAck({ ticketId: 't1', ended: { outcome: 'stopped' } }, [row()]), 'followup');
  assert.equal(recordedUnlandedAck({ ticketId: 't1', ended: { outcome: 'stopped' } },
    [{ sourceKind: 'lane_end', sourceTicketId: 't1', sourceRef: 'x' }]), 'followup', 'camelCase row shape');
  assert.equal(recordedUnlandedAck({ ticketId: 't1', ended: { outcome: 'stopped' } },
    [row({ source_ref: null })]), null, 'a lane_end row with no source_ref is fileLaneEndNextStep, not the ack');
  assert.equal(recordedUnlandedAck({ ticketId: 't1', ended: { outcome: 'stopped' } },
    [row({ source_ticket_id: 't2' })]), null, 'another lane\'s row is not this lane\'s ack');
  assert.equal(recordedUnlandedAck({ ticketId: 't1', ended: { outcome: 'stopped' } },
    [row({ source_kind: 'em' })]), null, 'a non-lane_end row is not the ack');
  assert.equal(recordedUnlandedAck({ ticketId: 't1', ended: { outcome: 'stopped' } }, null), null,
    'no rows handed in -> no followup reading (never a throw)');
});

test('an ENDED lane whose end recorded unlanded_ack:{discard} is settled — no fact, no needs_em row', async () => {
  await withGate('1', async () => {
    const w = world();
    const ticketId = addLane(w);
    const deps = { ...w.deps, git: gitFor({ ahead: 2 }), landingView: viewFor() };
    const result = await laneEnd({ ...argsFor('stopped', ticketId), unlandedAck: { discard: 'abandoning this branch on purpose' } }, deps);
    assert.equal(result.ok, true);

    const lane = getLane(w.db, ticketId);
    assert.equal(lane.ended.unlanded_discard, 'abandoning this branch on purpose', 'the ack is on the end record');
    assert.equal(await unlandedWorkFactFor(lane, { livenessState: 'absent', stage: { stage: 'ended' }, deps }), null,
      'the ended+discard lane carries NO unlanded_work fact');
    assert.deepEqual(await unlandedFactsFor([lane], { laneLiveness: () => ({ state: 'absent' }), latestReports: () => [], deps }),
      [], 'the ledger-facing read produces no fact either');

    // The ledger row built from that (absent) fact: no reason, so no needs_em and no nag.
    const row = ledgerRowOf(lane, null);
    assert.equal(row.reason, null);
    assert.equal(row.needs_em, false, 'no needs_em for a settled end');
    // ...and the CONTROL: the same lane with the fact the pre-fix reader produced, still nags.
    assert.equal(ledgerRowOf(lane, { branch: BRANCH, tip: TIP, target: 'main', ahead: 2, since: null }).reason, 'unlanded_work');
  });
});

test('an ENDED lane whose end filed a followup ack is settled — the follow-up row stays visible', async () => {
  await withGate('1', async () => {
    const w = world();
    const ticketId = addLane(w);
    const deps = { ...w.deps, git: gitFor({ ahead: 2 }), landingView: viewFor() };
    const note = 'land lane/one before the friday release';
    const result = await laneEnd({ ...argsFor('stopped', ticketId), unlandedAck: { followup: note } }, deps);
    assert.equal(result.ok, true);

    const lane = getLane(w.db, ticketId);
    assert.equal('unlanded_discard' in lane.ended, false, 'a followup ack writes no discard field');
    const open = await w.followups.list({ programId: w.programId });
    assert.equal(open.length, 1, 'the filed follow-up row exists');

    const withRows = { ...deps, followups: open };
    assert.equal(await unlandedWorkFactFor(lane, { livenessState: 'absent', stage: { stage: 'ended' }, deps: withRows }), null,
      'the ended+followup lane carries NO unlanded_work fact once its rows are reachable');
    assert.deepEqual(await unlandedFactsFor([lane], { laneLiveness: () => ({ state: 'absent' }), latestReports: () => [], deps: withRows }),
      [], 'the ledger-facing read produces no fact either');
    // The filed follow-up is untouched: only the needs_em/nag goes away, the row stays shown.
    const still = await w.followups.list({ programId: w.programId });
    assert.equal(still.length, 1);
    assert.equal(still[0].source_kind, 'lane_end');
    assert.equal(still[0].source_ticket_id, ticketId);
    assert.equal(still[0].state, 'open');

    // The rows NOT handed in (production today): the ended lane still reports — the required wiring is
    // one line in lib/program/watchdog-wiring.js (pass `followups` into the tick's `unlandedDeps`).
    const factWithoutRows = await unlandedWorkFactFor(lane, { livenessState: 'absent', stage: { stage: 'ended' }, deps });
    assert.ok(factWithoutRows, 'without the rows the followup ack is invisible — the reported wiring gap');
    assert.equal(ledgerRowOf(lane, factWithoutRows).reason, 'unlanded_work');
  });
});

test('an ENDED lane with NO ack keeps today\'s behaviour — the unlanded_work fact still stands', async () => {
  // The gate is OFF only so the end door lets an ahead-2 lane through with no ack — the shape the
  // running CTM produced before the ack existed. The reader must still report it.
  await withGate('0', async () => {
    const w = world();
    const ticketId = addLane(w);
    const deps = { ...w.deps, git: gitFor({ ahead: 2 }), landingView: viewFor() };
    assert.equal((await laneEnd(argsFor('stopped', ticketId), deps)).ok, true);

    const lane = getLane(w.db, ticketId);
    assert.ok(lane.ended && !('unlanded_discard' in lane.ended));
    const fact = await unlandedWorkFactFor(lane, { livenessState: 'absent', stage: { stage: 'ended' }, deps });
    assert.deepEqual(fact, { branch: BRANCH, tip: TIP, target: 'main', ahead: 2 }, 'ended-without-ack is NOT settled');
    const facts = await unlandedFactsFor([lane], { laneLiveness: () => ({ state: 'absent' }), latestReports: () => [], deps });
    assert.equal(facts.length, 1);
    assert.equal(ledgerRowOf(lane, facts[0].fact).reason, 'unlanded_work');
    assert.equal(ledgerRowOf(lane, facts[0].fact).needs_em, true);
  });
});

test('an OPEN lane is unchanged — ahead 2 with no job still reports', async () => {
  const w = world();
  const ticketId = addLane(w);
  const deps = { ...w.deps, git: gitFor({ ahead: 2 }), landingView: viewFor() };
  const lane = getLane(w.db, ticketId);
  assert.equal(lane.ended, null, 'never ended');
  // Its own filter, untouched by the ack rule: a LIVE session is not reported at all, a non-live one
  // is — and the ack branch never runs for an open lane either way.
  assert.equal(await unlandedWorkFactFor(lane, { livenessState: 'live', stage: { stage: 'working' }, deps }), null,
    'a live open lane is not reported');
  const fact = await unlandedWorkFactFor(lane, { livenessState: 'absent', stage: { stage: 'working' }, deps });
  assert.deepEqual(fact, { branch: BRANCH, tip: TIP, target: 'main', ahead: 2 }, 'an OPEN lane keeps reporting');
  assert.equal(ledgerRowOf(lane, fact).reason, 'unlanded_work');
  // ...and an open lane that is not ahead produces nothing (the pre-existing rule, untouched).
  assert.equal(await unlandedWorkFactFor(lane, { livenessState: 'absent', stage: { stage: 'working' }, deps: { ...deps, git: gitFor({ ahead: 0 }) } }), null);
});

// =============================================================================================
// The ALREADY-ENDED amend door. A lane ended BEFORE the unlanded-work gate existed holds neither
// `ended.unlanded_discard` nor a `lane_end` follow-up row, so lib/program/lane-landing-sweep.js
// #recordedUnlandedAck reads it as UNSETTLED and the program ledger re-nags it every tick forever.
// `laneEnd` now dispatches to lib/program/lane-ended-ack.js#ackEndedLane when the lane is ALREADY ended,
// the caller names NO outcome and passes a non-null `unlanded_ack`: the ended record is AMENDED in place
// (only the ack fields change; every other field is byte-identical, key order preserved) and no session
// is closed, no marker cleared and no ledger outcome row written.
//
// This block shares the module's helpers above (the same in-memory world, `endedLaneIn`, `refusalOf`,
// the ledger row builder). Synthetic ids/reasons only — no real session, repository, branch or person.
// =============================================================================================

describe('an already-ended lane: unlanded_ack amends the ended record', () => {
  // The three ended fields the amend appends, in the order they are appended.
  const ACK_KEYS = ['unlanded_discard', 'unlanded_ack_at', 'unlanded_ack_by'];

  test('C1: an ended lane (no ack) reports unlanded_work; a later discard amend clears the fact and needs_em', async () => {
    await withGate('1', async () => {
      const w = world();
      const ticketId = endedLaneIn(w, { at: AT, by: 'em', outcome: 'stopped' });
      const deps = { ...w.deps, git: gitFor({ ahead: 2 }), landingView: viewFor() };

      // BEFORE: the ended lane holds commits with no carrying job and no recorded ack -> a fact, needs_em.
      const before = getLane(w.db, ticketId);
      assert.equal(recordedUnlandedAck(before, []), null, 'no ack recorded yet');
      const factBefore = await unlandedWorkFactFor(before, { livenessState: 'absent', stage: { stage: 'ended' }, deps });
      assert.deepEqual(factBefore, { branch: BRANCH, tip: TIP, target: 'main', ahead: 2 });
      const rowsBefore = await unlandedFactsFor([before], { laneLiveness: () => ({ state: 'absent' }), latestReports: () => [], deps });
      assert.equal(rowsBefore.length, 1, 'the ledger-facing read produces the nagging fact');
      assert.equal(ledgerRowOf(before, rowsBefore[0].fact).reason, 'unlanded_work');
      assert.equal(ledgerRowOf(before, rowsBefore[0].fact).needs_em, true);

      // The amend: no outcome, a non-null ack.
      const result = await laneEnd({ callerSessionId: EM, ticketId, unlandedAck: { discard: 'synthetic: work landed elsewhere' } }, deps);
      assert.equal(result.ok, true);
      assert.equal(result.ended, true);
      assert.equal(result.amended, true);
      assert.equal(result.unlanded_ack, 'discard');

      // AFTER: the ack is recorded on the ended record, the fact is gone, needs_em is false.
      const after = getLane(w.db, ticketId);
      assert.equal(after.ended.unlanded_discard, 'synthetic: work landed elsewhere');
      assert.equal(recordedUnlandedAck(after, []), 'discard');
      assert.equal(await unlandedWorkFactFor(after, { livenessState: 'absent', stage: { stage: 'ended' }, deps }), null,
        'the settled ended lane carries NO unlanded_work fact');
      const rowsAfter = await unlandedFactsFor([after], { laneLiveness: () => ({ state: 'absent' }), latestReports: () => [], deps });
      assert.deepEqual(rowsAfter, [], 'the ledger-facing read produces no fact either');
      const row = ledgerRowOf(after, null);
      assert.equal(row.reason, null);
      assert.equal(row.needs_em, false, 'the board lane no longer needs the EM');

      // Nothing else of the end path ran: no close, no marker, no revision bump.
      assert.equal(w.calls.close.length, 0, 'no session close');
      assert.equal(w.ops.includes('programLaneMemberRevisionBump'), false, 'a local lane bumps no revision');
    });
  });

  // -----------------------------------------------------------------------------------------
  // C2 — the amended ended record is the original plus ONLY the ack fields, key order preserved
  // -----------------------------------------------------------------------------------------

  test('C2: the amended ended_json equals the original plus ONLY the ack keys, original prefix byte-identical', async () => {
    await withGate('1', async () => {
      const w = world();
      // A rich ended record, in a fixed key order, so a re-serialization that reorders keys is caught.
      const original = {
        at: AT, by: 'em', outcome: 'stopped', reason: 'synthetic: stopped early',
        close: { state: 'closed' }, next_step: { followup_id: 'fu_00000000000000a1' },
      };
      const ticketId = endedLaneIn(w, original);
      const deps = { ...w.deps, git: gitFor({ ahead: 3 }), landingView: viewFor() };
      const before = endedJsonOf(w, ticketId);

      await laneEnd({ callerSessionId: EM, ticketId, unlandedAck: { discard: 'synthetic: abandoned on purpose' } }, deps);

      const after = endedJsonOf(w, ticketId);
      // The serialized prefix (original minus the closing brace) is unchanged — key order preserved.
      assert.ok(after.startsWith(before.slice(0, -1)), `the original serialized prefix is unchanged:\n  before ${before}\n  after  ${after}`);
      const parsedBefore = JSON.parse(before);
      const parsedAfter = JSON.parse(after);
      assert.deepEqual(Object.keys(parsedAfter), [...Object.keys(parsedBefore), ...ACK_KEYS],
        'only the ack keys were appended, in a fixed order');
      for (const key of Object.keys(parsedBefore)) {
        assert.deepEqual(parsedAfter[key], parsedBefore[key], `${key} is byte-identical`);
      }
      assert.equal(parsedAfter.unlanded_discard, 'synthetic: abandoned on purpose');
      assert.equal(parsedAfter.unlanded_ack_by, 'em');
      assert.equal(parsedAfter.unlanded_ack_at, AT);
    });
  });

  // -----------------------------------------------------------------------------------------
  // The followup variant — exactly one lane_end row with a source_ref, and the fact settles
  // -----------------------------------------------------------------------------------------

  test('the followup ack files exactly ONE lane_end row with a source_ref, and settles the fact', async () => {
    await withGate('1', async () => {
      const w = world();
      const ticketId = endedLaneIn(w, { at: AT, by: 'em', outcome: 'stopped' });
      const deps = { ...w.deps, git: gitFor({ ahead: 2 }), landingView: viewFor(), followups: w.followups };

      const result = await laneEnd({ callerSessionId: EM, ticketId, unlandedAck: { followup: 'synthetic: land lane/one soon' } }, deps);
      assert.equal(result.ok, true);
      assert.equal(result.amended, true);
      assert.equal(result.unlanded_ack, 'followup');
      assert.match(String(result.followup_id), /^fu_[0-9a-f]{16}$/, 'the response names the filed row');

      const open = await w.followups.list({ programId: w.programId, states: [] });
      assert.equal(open.length, 1, 'exactly one follow-up row');
      assert.equal(open[0].id, result.followup_id);
      assert.equal(open[0].source_kind, 'lane_end');
      assert.equal(open[0].source_ticket_id, ticketId);
      assert.equal(open[0].source_ref, `${REPO}#${BRANCH}@${TIP}`, 'the row carries repo/branch/tip in its ref');

      const after = getLane(w.db, ticketId);
      assert.equal('unlanded_discard' in after.ended, false, 'a followup ack writes no discard field');
      const rows = await unlandedFactsFor([after], {
        laneLiveness: () => ({ state: 'absent' }), latestReports: () => [],
        deps: { ...deps, followups: open },
      });
      assert.deepEqual(rows, [], 'the filed row settles the ended lane');
      assert.equal(recordedUnlandedAck(after, open), 'followup');
    });
  });

  // -----------------------------------------------------------------------------------------
  // Refusals — malformed, blank, adopted, non-EM, and "no outcome, no ack" is unchanged
  // -----------------------------------------------------------------------------------------

  test('a malformed ack is refused with the SAME code/field as the open-lane laneEnd door', async () => {
    await withGate('1', async () => {
      for (const bad of [{ followup: 'a', discard: 'b' }, 'nope', { followup: 'x'.repeat(501) }]) {
        const w = world();
        const ticketId = endedLaneIn(w, { at: AT, by: 'em', outcome: 'stopped' });
        const deps = { ...w.deps, git: gitFor({ ahead: 2 }), landingView: viewFor() };
        const amendError = await refusalOf(() => laneEnd({ callerSessionId: EM, ticketId, unlandedAck: bad }, deps));
        // The identical refusal an OPEN lane's laneEnd gives for the same malformed ack.
        const wOpen = world();
        const openTicket = addLane(wOpen);
        const openError = await refusalOf(() => laneEnd(
          { callerSessionId: EM, ticketId: openTicket, outcome: 'stopped', unlandedAck: bad },
          { ...wOpen.deps, git: gitFor({ ahead: 2 }), landingView: viewFor() },
        ));
        assert.equal(amendError.code, openError.code, JSON.stringify(bad));
        assert.deepEqual(amendError.field, openError.field, JSON.stringify(bad));
        assert.equal(amendError.message, openError.message, JSON.stringify(bad));
        assert.equal(endedJsonOf(w, ticketId), JSON.stringify({ at: AT, by: 'em', outcome: 'stopped' }), 'the refusal writes nothing');
      }
    });
  });

  test('a blank ack (neither field) is refused invalid_request on unlanded_ack — there is nothing to amend', async () => {
    await withGate('1', async () => {
      for (const blank of [{}, { followup: '   ' }, { discard: '' }]) {
        const w = world();
        const ticketId = endedLaneIn(w, { at: AT, by: 'em', outcome: 'stopped' });
        const error = await refusalOf(() => laneEnd(
          { callerSessionId: EM, ticketId, unlandedAck: blank },
          { ...w.deps, git: gitFor({ ahead: 2 }), landingView: viewFor() },
        ));
        assert.equal(error.code, 'invalid_request', JSON.stringify(blank));
        assert.equal(error.field, 'unlanded_ack');
        assert.equal(endedJsonOf(w, ticketId), JSON.stringify({ at: AT, by: 'em', outcome: 'stopped' }), 'nothing written');
      }
    });
  });

  test('an adopted ended lane is refused invalid_request — its end was a release, not a close', async () => {
    await withGate('1', async () => {
      const w = world();
      const ticketId = endedLaneIn(w, { at: AT, by: 'em', outcome: 'stopped', release: { at: AT, by: 'em', cause: 'adopted_end' } }, { source: 'adopted' });
      const error = await refusalOf(() => laneEnd(
        { callerSessionId: EM, ticketId, unlandedAck: { discard: 'synthetic: no' } },
        { ...w.deps, git: gitFor({ ahead: 2 }), landingView: viewFor() },
      ));
      assert.equal(error.code, 'invalid_request');
      assert.equal(error.field, 'unlanded_ack');
      assert.equal(endedJsonOf(w, ticketId).includes('unlanded_discard'), false, 'nothing amended');
    });
  });

  test('a non-EM caller is refused not_em before the amend door is reached', async () => {
    await withGate('1', async () => {
      const w = world();
      const ticketId = endedLaneIn(w, { at: AT, by: 'em', outcome: 'stopped' });
      const error = await refusalOf(() => laneEnd(
        { callerSessionId: 'sess-stranger', ticketId, unlandedAck: { discard: 'synthetic: nope' } },
        { ...w.deps, git: gitFor({ ahead: 2 }), landingView: viewFor() },
      ));
      assert.equal(error.code, 'not_em');
      assert.equal(endedJsonOf(w, ticketId).includes('unlanded_discard'), false);
    });
  });

  test('an ended lane with NO outcome and NO ack keeps today\'s behaviour — the outcome refusal', async () => {
    await withGate('1', async () => {
      const w = world();
      const ticketId = endedLaneIn(w, { at: AT, by: 'em', outcome: 'stopped' });
      const error = await refusalOf(() => laneEnd({ callerSessionId: EM, ticketId },
        { ...w.deps, git: gitFor({ ahead: 2 }), landingView: viewFor() }));
      assert.equal(error.code, 'invalid_request');
      assert.equal(error.field, 'outcome');
    });
  });

  test('an OPEN lane with no outcome (even with an ack) still refuses the missing outcome — unchanged', async () => {
    await withGate('1', async () => {
      const w = world();
      const ticketId = addLane(w);
      const error = await refusalOf(() => laneEnd({ callerSessionId: EM, ticketId, unlandedAck: { discard: 'synthetic: x' } },
        { ...w.deps, git: gitFor({ ahead: 2 }), landingView: viewFor() }));
      assert.equal(error.code, 'invalid_request');
      assert.equal(error.field, 'outcome');
    });
  });

  // -----------------------------------------------------------------------------------------
  // The amend branch is NOT taken when an outcome is given — the old re-end path runs
  // -----------------------------------------------------------------------------------------

  test('an ended lane + an outcome runs the OLD path: no amended flag, no unlanded_ack_at stamp', async () => {
    await withGate('1', async () => {
      const w = world();
      const ticketId = endedLaneIn(w, { at: AT, by: 'em', outcome: 'stopped' });
      const deps = { ...w.deps, git: gitFor({ ahead: 2 }), landingView: viewFor() };
      const result = await laneEnd({ callerSessionId: EM, ticketId, outcome: 'dropped', dropCause: 'superseded', unlandedAck: { discard: 'synthetic: gone' } }, deps);
      assert.equal(result.ok, true);
      assert.equal(result.amended, undefined, 'the amend branch is not taken');
      assert.equal(result.session.state, 'closed', 'the ordinary re-end path ran');
      const ended = JSON.parse(endedJsonOf(w, ticketId));
      assert.equal(ended.outcome, 'dropped', 'the new outcome was written by the ordinary path');
      assert.equal('unlanded_ack_at' in ended, false, 'no amend-only stamp');
      assert.equal(ended.unlanded_discard, 'synthetic: gone', 'the ordinary path recorded the ack on its own record');
    });
  });

  // -----------------------------------------------------------------------------------------
  // Idempotence and "nothing unlanded" — write nothing
  // -----------------------------------------------------------------------------------------

  test('a second amend returns already_recorded and writes nothing', async () => {
    await withGate('1', async () => {
      const w = world();
      const ticketId = endedLaneIn(w, { at: AT, by: 'em', outcome: 'stopped' });
      const deps = { ...w.deps, git: gitFor({ ahead: 2 }), landingView: viewFor() };
      assert.equal((await laneEnd({ callerSessionId: EM, ticketId, unlandedAck: { discard: 'synthetic: first' } }, deps)).unlanded_ack, 'discard');
      const afterFirst = endedJsonOf(w, ticketId);

      const second = await laneEnd({ callerSessionId: EM, ticketId, unlandedAck: { discard: 'synthetic: second' } }, deps);
      assert.deepEqual(second, { ok: true, ended: true, unlanded_ack: 'already_recorded' });
      assert.equal(endedJsonOf(w, ticketId), afterFirst, 'the second amend writes nothing');
    });
  });

  test('an ack on an ended lane with nothing unlanded (ahead 0) is nothing_to_ack, writing nothing', async () => {
    await withGate('1', async () => {
      const w = world();
      const ticketId = endedLaneIn(w, { at: AT, by: 'em', outcome: 'stopped' });
      const deps = { ...w.deps, git: gitFor({ ahead: 0 }), landingView: viewFor() };
      const before = endedJsonOf(w, ticketId);
      const result = await laneEnd({ callerSessionId: EM, ticketId, unlandedAck: { discard: 'synthetic: nothing to settle' } }, deps);
      assert.deepEqual(result, { ok: true, ended: true, unlanded_ack: 'nothing_to_ack' });
      assert.equal(endedJsonOf(w, ticketId), before, 'nothing written');
    });
  });

  test('an ack on an ended lane whose state cannot be read (folder) is nothing_to_ack, writing nothing', async () => {
    await withGate('1', async () => {
      const w = world();
      const ticketId = endedLaneIn(w, { at: AT, by: 'em', outcome: 'stopped' }, { workspace: { kind: 'folder', path: '/folder' } });
      const deps = { ...w.deps, git: gitFor({ ahead: 9 }), landingView: viewFor() };
      const before = endedJsonOf(w, ticketId);
      const result = await laneEnd({ callerSessionId: EM, ticketId, unlandedAck: { discard: 'synthetic: cannot check' } }, deps);
      assert.deepEqual(result, { ok: true, ended: true, unlanded_ack: 'nothing_to_ack' });
      assert.equal(endedJsonOf(w, ticketId), before, 'nothing written');
    });
  });

  // -----------------------------------------------------------------------------------------
  // The module's own unit surface — `ackEndedLane` requires deps.mutate
  // -----------------------------------------------------------------------------------------

  test('ackEndedLane throws a TypeError when deps.mutate is missing', async () => {
    await assert.rejects(
      () => ackEndedLane({ unlandedAck: { discard: 'x' } }, {}, { ended: { outcome: 'stopped' } }, null),
      /deps\.mutate is required/,
    );
  });
});
