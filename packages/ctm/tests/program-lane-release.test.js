'use strict';

// @test-inputs: ../lib/program/lane-close.js ../lib/program/program-ops.js ../lib/program/watchdog-lane-steps.js ../lib/program/program-close.js ../lib/program/store-read.js ../lib/storage/program-store.js ../lib/migrations/v64-program-store.js ../server/parts/39-handle-kill.js ../server/parts/26-record-lifecycle.js

//
//   Problem     an ADOPTED lane that the EM ended (`ended_json` set, `ctm_session_id` still bound)
//               stayed closeable forever, once per watchdog tick, regardless of who resumed it, so
//               the same session could be closed repeatedly.
//   `laneEnd` on an adopted lane (any of the four outcomes) never calls the closer, writes
//               `ended.release.cause === 'adopted_end'`, deletes the membership row, returns
//               `session.state === 'released'`; a SPAWNED lane is unchanged (still closes)
//   `releaseLane` writes `ended.release.cause === 'lane_release'`
//   `closeStep` on a released lane returns null without reading liveness and without calling
//               the closer
//   `closeLaneRuntime` with a `ticketId` whose FRESH row is released (or un-ended) returns
//               `{state:'released'}` and closes nothing — even when the caller's lane object says
//               ended + owned (a stale tick list)
//   `isClosedProgramLane` returns false for a released row, and the program-close cascade
//               (`program-close.js#programOfEm`) excludes released lanes from `rule.lanes`
//   Two consecutive real closes of one lane leave `close.count === 2` and `close.at` = the
//               second tick (a close that happened is never "the same as last time")
//
// Tier: unit. A real `lib/storage/program-store.js` over an in-memory better-sqlite3 handle (the
// sibling idiom of tests/program-ops.test.js, tests/program-lane-close.test.js and
// tests/program-lane-close-runtime.test.js), a recording fake closer, no port, no child process, no
// `require('../db')`, and no test of the primary instance.

const assert = require('node:assert/strict');
const test = require('node:test');
const Database = require('better-sqlite3');

const { createProgramStore } = require('../lib/storage/program-store');
const { laneEnd, releaseLane } = require('../lib/program/program-ops');
const { getLane, getMember, listLanes } = require('../lib/program/store-read');
const programClose = require('../lib/program/program-close');
const { createLaneCloseSteps } = require('../lib/program/watchdog-lane-steps');
const {
  laneOwnsSession, isAdoptedLane, RELEASE_CAUSES, isClosedProgramLane,
  laneCloseOutcomeChanged, recordLaneCloseOutcomeIfChanged,
  closeLaneSession, LANE_CLOSE_GRACE_MS,
} = require('../lib/program/lane-close');

const S = require('../server/state');
const phandleKill = require('../server/parts/39-handle-kill');
const apiInstance = require('../server/parts/48-api-instance');
const getHeadless = require('../server/parts/08-get-headless');
const wsOutbound = require('../server/parts/01-ws-outbound');
const heartbeatToken = require('../server/parts/46-heartbeat-token');
const waitState = require('../server/parts/30-wait-state');
const fireResume = require('../server/parts/33-fire-resume');

const OPEN_DBS = [];
const SAVED_ENV = new Map();
test.after(() => {
  for (const db of OPEN_DBS) db.close();
  for (const [key, value] of SAVED_ENV) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

// Another design owns the evidence gate; this file is about the release verb,
// so the fourth outcome (`adopted_closed`) is reachable here and `completed` is not refused for evidence.
test.before(() => {
  SAVED_ENV.set('CTM_PROGRAM_LANE_END_GATE', process.env.CTM_PROGRAM_LANE_END_GATE);
  process.env.CTM_PROGRAM_LANE_END_GATE = '1';
});

const EM = 'sess-em';
const T0 = Date.parse('2026-11-18T10:00:00.000Z');
const MIN = 60_000;
const iso = (ms) => new Date(ms).toISOString();

// --- fixtures -------------------------------------------------------------------------------------

/** One active program with an EM member, over the REAL program store on an in-memory handle. */
function world() {
  const db = new Database(':memory:');
  OPEN_DBS.push(db);
  const store = createProgramStore({ getCoreDb: () => db });
  store.ensureOnce(db);
  const mutate = (op, args) => store.mutate(op, args);
  const programId = mutate('programCreate', {
    slug: 'prog-release', title: 'prog-release', emCtmSessionId: EM,
    charterJson: '{"goal_md":"go","max_lanes":8}', createdAt: iso(T0),
  }).id;
  mutate('programMemberUpsert', { ctmSessionId: EM, programId, role: 'em', ticketId: null, joinedAt: iso(T0) });
  return { db, store, mutate, programId };
}

/**
 * One lane row written with the REAL store, plus its membership row — exactly what the adopt path
 * writes. `adopted` stamps the `model_choice` the adopt path stamps (lib/program/lane-model.js:98);
 * anything else is a lane CTM spawned itself.
 */
function addLane(w, { slug, ctmSessionId = `sess-${slug}`, adopted = false, ended = null, machineId = '' }) {
  const ticketId = w.mutate('programLaneCreate', {
    programId: w.programId, slug, title: slug, laneClass: 'implementation',
    whySession: adopted ? 'owner_conversation' : 'multi_wp',
    scopeMd: 'scope', sourceMd: 'source', repoRoot: '/repo', ctmSessionId, machineId,
    modelChoiceJson: JSON.stringify(adopted
      ? { source: 'adopted', reason: 'adopted_session' }
      : { source: 'rule', reason: 'tl_staffing_default' }),
    createdAt: iso(T0),
  }).ticket_id;
  w.mutate('programMemberUpsert', { ctmSessionId, programId: w.programId, role: 'tl', ticketId, joinedAt: iso(T0) });
  if (ended) w.mutate('programLaneUpdate', { ticketId, endedJson: JSON.stringify(ended), updatedAt: iso(T0) });
  return ticketId;
}

/** The deps `laneEnd` / `releaseLane` take; `calls` records every closer call the op must NOT make. */
function opsDeps(w, calls = []) {
  return {
    db: w.db,
    mutate: w.mutate,
    now: () => new Date(T0),
    closeLaneRuntime: async (id, opts) => { calls.push({ id, opts }); return { state: 'closed' }; },
  };
}

const released = (cause = 'adopted_end') => ({ at: iso(T0), by: 'em', cause });

// --- the pure predicates ------------------------------------------------------------------

test('`laneOwnsSession` is false only for an ended record that states a release', () => {
  const open = { ticketId: 'lane_a', ended: null };
  const endedOwned = { ticketId: 'lane_b', ended: { at: iso(T0), by: 'em', outcome: 'dropped' } };
  const endedReleased = { ticketId: 'lane_c', ended: { at: iso(T0), by: 'em', outcome: 'dropped', release: { at: iso(T0), by: 'em', cause: 'lane_release' } } };

  assert.equal(laneOwnsSession(open), true, 'an open lane owns its session');
  assert.equal(laneOwnsSession(endedOwned), true, 'an ended-but-unreleased lane still owns it (the follow-through closes these)');
  assert.equal(laneOwnsSession(endedReleased), false, 'a released lane does not');
  // The raw `program_lanes` row shape the closer re-reads, and the fail-safe direction.
  assert.equal(laneOwnsSession({ ended_json: JSON.stringify(endedReleased.ended) }), false);
  assert.equal(laneOwnsSession({ ended_json: JSON.stringify(endedOwned.ended) }), true);
  assert.equal(laneOwnsSession({ ended_json: null }), true, 'no ended record: an open lane, never an invented release');
  assert.equal(laneOwnsSession({ ended_json: '{not json' }), true, 'an unreadable record never releases a lane');
  assert.equal(laneOwnsSession(null), true);
  assert.equal(laneOwnsSession(undefined), true);
});

test('`isAdoptedLane` reads the one mark — `model_choice.source === "adopted"`', () => {
  assert.equal(isAdoptedLane({ modelChoice: { source: 'adopted' } }), true);
  assert.equal(isAdoptedLane({ model_choice_json: '{"source":"adopted"}' }), true, 'the raw column shape');
  assert.equal(isAdoptedLane({ modelChoice: { source: 'rule' } }), false);
  assert.equal(isAdoptedLane({ modelChoice: null }), false);
  assert.equal(isAdoptedLane({ model_choice_json: '{}' }), false);
  assert.equal(isAdoptedLane({}), false, 'an unreadable choice is never a licence to skip a close');
  assert.equal(isAdoptedLane(null), false);
  assert.deepEqual([...RELEASE_CAUSES], ['adopted_end', 'lane_release', 'owner_resume', 'owner_input', 'backfill_adopted']);
  assert.equal(Object.isFrozen(RELEASE_CAUSES), true);
});

// --- Ending an ADOPTED lane releases its session ----------------------------------------------

test('laneEnd on an ADOPTED lane releases it — any outcome, no closer call, member row gone', async () => {
  for (const outcome of ['completed', 'dropped', 'stopped', 'adopted_closed']) {
    const w = world();
    const ticketId = addLane(w, { slug: `lane-${outcome}`, ctmSessionId: `sess-${outcome}`, adopted: true });
    const calls = [];

    const result = await laneEnd({
      callerSessionId: EM, ticketId, outcome, reason: 'move the tests session out of the program (it keeps running)',
      acceptUnverifiedReason: 'adopted for the record; nothing here to check',
    }, opsDeps(w, calls));

    assert.deepEqual(result, { ok: true, session: { state: 'released' } }, `${outcome}: the door answers released`);
    assert.deepEqual(calls, [], `${outcome}: the closer is never asked to close an adopted lane's session`);
    const lane = getLane(w.db, ticketId);
    assert.equal(lane.ended.release.cause, 'adopted_end', `${outcome}: the release is recorded`);
    assert.equal(lane.ended.release.by, 'em');
    assert.equal(lane.ended.release.at, lane.ended.at, 'one timestamp: the release rides the ended record');
    assert.equal(lane.ended.outcome, outcome, `${outcome}: the EM's own outcome is kept verbatim`);
    assert.equal(lane.ctmSessionId, `sess-${outcome}`, 'the binding column is NOT cleared');
    assert.equal(getMember(w.db, `sess-${outcome}`), null, `${outcome}: the membership row is gone`);
  }
});

test('a SPAWNED lane is unchanged — it still closes through the owner close and records the verdict', async () => {
  const w = world();
  const ticketId = addLane(w, { slug: 'lane-spawned', ctmSessionId: 'sess-spawned', adopted: false });
  const calls = [];

  const result = await laneEnd({ callerSessionId: EM, ticketId, outcome: 'dropped', reason: 'work is over' }, opsDeps(w, calls));

  assert.deepEqual(result, { ok: true, session: { state: 'closed' } });
  assert.equal(calls.length, 1, 'a spawned lane is still closed (owner ruling 2026-11-15)');
  assert.equal(calls[0].id, 'sess-spawned');
  assert.equal(calls[0].opts.ticketId, ticketId, 'the ticket rides to the closer so it can re-read the row');
  const lane = getLane(w.db, ticketId);
  assert.equal(lane.ended.release, undefined, 'a spawned lane is not released');
  assert.equal(lane.ended.close.state, 'closed', 'and its close verdict is recorded');
  assert.equal(getMember(w.db, 'sess-spawned').ticketId, ticketId, 'its membership row stays');
});

// --- REGRESSION: the watchdog's SYNTHETIC lanes must not forward their ticket ------------------------

test('regression: a SYNTHETIC lane forwards NO ticket, so its orphan member is still closed', async () => {
  // The exact shape lib/program/watchdog.js#unboundTlMembers builds: no `program_lanes` row, a
  // `member:<session>` ticket, and `synthetic:true`. Forwarding that ticket would make the closer's
  // fresh row-read find nothing and answer `released` — permanently un-closing every orphan TL member.
  const lane = {
    ticketId: 'member:abc', slug: 'member', ctmSessionId: 'abc', machineId: '',
    ended: { at: iso(T0), by: 'ctm', reason: 'unbound_member' }, synthetic: true,
  };
  const calls = [];
  const deps = { closeLaneRuntime: async (id, opts) => { calls.push({ id, opts }); return { state: 'closed' }; } };

  const result = await closeLaneSession(lane, deps, { now: T0 });

  assert.deepEqual(result, { state: 'closed' }, 'the orphan member closes through the runtime');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].id, 'abc');
  assert.deepEqual(calls[0].opts, { now: T0, endedAtMs: T0 },
    'no ticketId rides along for a synthetic lane (the re-read is skipped); the lane end is still forwarded');
  // Guard the guard: the SAME lane without the synthetic flag DOES carry the ticket, so this test pins the
  // flag as the discriminator, not an accident of shape.
  const realCalls = [];
  await closeLaneSession({ ...lane, synthetic: false }, { closeLaneRuntime: async (id, opts) => { realCalls.push({ id, opts }); return { state: 'closed' }; } }, { now: T0 });
  assert.deepEqual(realCalls[0].opts, { now: T0, ticketId: 'member:abc', endedAtMs: T0 },
    'a non-synthetic lane still sends its ticket (and its end)');
});

// --- releaseLane writes the release ----------------------------------------------------------

test('releaseLane records `release {by:"em", cause:"lane_release"}` in the same ended record', async () => {
  const w = world();
  const ticketId = addLane(w, { slug: 'lane-released', ctmSessionId: 'sess-released', adopted: true });

  assert.deepEqual(await releaseLane({ callerSessionId: EM, ticketId, reason: 'owner wants it back' }, opsDeps(w)), { released: true });

  const lane = getLane(w.db, ticketId);
  assert.equal(lane.ended.outcome, 'dropped');
  assert.equal(lane.ended.reason, 'owner wants it back');
  assert.equal(lane.ended.release.cause, 'lane_release');
  assert.equal(lane.ended.release.by, 'em');
  assert.equal(lane.ended.release.at, lane.ended.at);
  assert.equal(laneOwnsSession(lane), false, 'the row now says this lane does not own its session');
  assert.equal(getMember(w.db, 'sess-released'), null);
});

// --- closeStep over the real step factory ---------------------------------------------

/** The real lane-close steps over the real store, with recording fakes for the two closers. */
function laneSteps(w, over = {}) {
  const calls = [];
  const liveness = [];
  const steps = createLaneCloseSteps({
    store: (op, args) => w.mutate(op, args),
    db: w.db,
    closeLaneSession: async () => { calls.push('session'); return { state: 'closed' }; },
    closeLaneRuntime: async () => { calls.push('runtime'); return { state: 'closed' }; },
    laneLiveness: (sessionId) => { liveness.push(sessionId); return { state: 'live' }; },
    log: { info: () => {}, error: () => {} },
    ...over,
  });
  return { steps, calls, liveness };
}

test('closeStep on a RELEASED lane answers null — no liveness read, no closer, no write', async () => {
  const w = world();
  const ticketId = addLane(w, {
    slug: 'lane-released', ctmSessionId: 'sess-released',
    ended: { at: iso(T0), by: 'em', outcome: 'dropped', release: released('lane_release') },
  });
  const before = w.db.prepare('SELECT ended_json FROM program_lanes WHERE ticket_id = ?').get(ticketId).ended_json;
  const { steps, calls, liveness } = laneSteps(w);
  steps.beginTick();

  const outcome = await steps.closeStep(getLane(w.db, ticketId), T0 + 11 * MIN);

  assert.equal(outcome, null, 'a released lane is not this step\'s to close');
  assert.deepEqual(calls, [], 'the closer is never reached');
  assert.deepEqual(liveness, [], 'and liveness is never read — the predicate is asked first');
  assert.equal(w.db.prepare('SELECT ended_json FROM program_lanes WHERE ticket_id = ?').get(ticketId).ended_json, before,
    'nothing is written: the release is already the record');
  assert.ok(LANE_CLOSE_GRACE_MS < 11 * MIN, 'the lane would otherwise have been eligible');
});

test('a still-owned ended lane IS closed by the same step (the guard does not disable closes)', async () => {
  const w = world();
  const ticketId = addLane(w, { slug: 'lane-owned', ctmSessionId: 'sess-owned', ended: { at: iso(T0), by: 'em', outcome: 'dropped' } });
  const { steps, calls, liveness } = laneSteps(w);
  steps.beginTick();

  assert.equal(await steps.closeStep(getLane(w.db, ticketId), T0 + 11 * MIN), 'closed');
  assert.deepEqual(calls, ['session']);
  assert.deepEqual(liveness, ['sess-owned']);
  assert.equal(getLane(w.db, ticketId).ended.close.state, 'closed');
});

test('two consecutive real closes leave close.count === 2 and close.at === the second tick', async () => {
  const w = world();
  const ticketId = addLane(w, { slug: 'lane-twice', ctmSessionId: 'sess-twice', ended: { at: iso(T0), by: 'em', outcome: 'dropped' } });
  const { steps } = laneSteps(w);

  steps.beginTick();
  assert.equal(await steps.closeStep(getLane(w.db, ticketId), T0 + 11 * MIN), 'closed');
  const first = getLane(w.db, ticketId).ended.close;
  assert.deepEqual(first, { state: 'closed', at: iso(T0 + 11 * MIN), count: 1 }, 'the first real close is count 1');

  // The anti-flap retry (LANE_CLOSE_RETRY_MS) is 10 min, so the second tick asks again — and the
  // session is (in the world) still there to be closed, exactly as it was on 2026-11-18.
  steps.beginTick();
  assert.equal(await steps.closeStep(getLane(w.db, ticketId), T0 + 22 * MIN), 'closed');
  const second = getLane(w.db, ticketId).ended.close;
  assert.deepEqual(second, { state: 'closed', at: iso(T0 + 22 * MIN), count: 2 },
    'a second close is a NEW fact: it is written, and the count says so');
  assert.equal(laneCloseOutcomeChanged({ close: first }, { state: 'closed' }), true,
    'the predicate itself: a `closed` verdict is never "unchanged"');
});

test('the conditional writer counts a repeat close and the count is the missing evidence', async () => {
  const writes = [];
  const mutate = async (op, args) => { writes.push({ op, args }); };
  const ended = { at: iso(T0), by: 'em', outcome: 'dropped' };

  assert.equal(await recordLaneCloseOutcomeIfChanged(mutate, { ticketId: 'lane_x' }, ended, { state: 'deferred', blockers: ['running'] }, iso(T0)), true);
  const deferred = JSON.parse(writes[0].args.endedJson).close;
  assert.deepEqual(deferred, { state: 'deferred', at: iso(T0), blockers: ['running'] }, 'a non-close verdict has no count');
  // Unchanged deferral: still no write (the rule is what keeps the tick from rewriting forever).
  assert.equal(await recordLaneCloseOutcomeIfChanged(mutate, { ticketId: 'lane_x' }, { ...ended, close: deferred }, { state: 'deferred', blockers: ['running'] }, iso(T0 + MIN)), false);
  assert.equal(writes.length, 1);
  // …but a CLOSE always writes, twice in a row, and the count says how many times.
  const one = { ...ended, close: { state: 'closed', at: iso(T0 + 2 * MIN), count: 1 } };
  assert.equal(await recordLaneCloseOutcomeIfChanged(mutate, { ticketId: 'lane_x' }, { ...ended, close: deferred }, { state: 'closed' }, iso(T0 + 2 * MIN)), true);
  assert.equal(JSON.parse(writes[1].args.endedJson).close.count, 1, 'a close after a deferral restarts the count');
  assert.equal(await recordLaneCloseOutcomeIfChanged(mutate, { ticketId: 'lane_x' }, one, { state: 'closed' }, iso(T0 + 3 * MIN)), true);
  assert.equal(JSON.parse(writes[2].args.endedJson).close.count, 2);
  assert.equal(writes.length, 3);
});

// --- The two other readers of an ended lane ---------------------------------------------------

test('isClosedProgramLane answers false for a RELEASED row (the drift relaunch guard lets it run)', () => {
  const w = world();
  const ended = { at: iso(T0), by: 'em', outcome: 'dropped' };
  const owned = addLane(w, { slug: 'lane-owned', ctmSessionId: 'sess-owned', ended });
  const freed = addLane(w, { slug: 'lane-freed', ctmSessionId: 'sess-freed', ended: { ...ended, release: released('lane_release') } });

  assert.equal(isClosedProgramLane(w.db, 'sess-owned', T0 + 2 * 60 * MIN), true, 'an ended, local, unreleased lane is closed');
  assert.equal(isClosedProgramLane(w.db, 'sess-freed', T0 + 2 * 60 * MIN), false, 'a released lane is not — its session is the owner\'s again');
  assert.equal(getLane(w.db, freed).ctmSessionId, 'sess-freed', 'the binding stays (history: reports, waiters, the board)');
  assert.ok(getLane(w.db, owned).ticketId);
});

test('the program-close cascade excludes released lanes from `rule.lanes`', () => {
  const w = world();
  const openLane = addLane(w, { slug: 'lane-open', ctmSessionId: 'sess-open' });
  addLane(w, { slug: 'lane-freed', ctmSessionId: 'sess-freed', ended: { at: iso(T0), by: 'em', outcome: 'dropped', release: released('lane_release') } });
  const rule = programClose.programOfEm(EM, {
    db: w.db, sessions: { get: () => null }, localInstanceId: 'box-self', liveStatusOf: () => 'running',
  });

  assert.ok(rule, 'the EM is the EM of an active program');
  assert.deepEqual(rule.lanes.map((lane) => lane.id), ['sess-open'], 'only the lane the program still owns can be closed');
  assert.equal(listLanes(w.db, w.programId).length, 2, 'the released row itself is kept — a release is not a delete');
  assert.ok(openLane);
});

// --- The closer re-reads the row at close time -------------------------------------------

const S_KEYS = ['sessions', '_ownerRecovery', 'delegateWorker', 'RESUME_LIFECYCLE_V2_ENABLED', 'agentSessionKernel',
  'sessionDiagnostics', '_killSessionProcess', 'sessionForWorkspaceBinding', 'resolveSessionWorkspaceBinding',
  '_instanceIdentityAccess', 'dbModule', '_deps', 'readComposerDraft', '_statusLedgerVerdict', '_ledgerLiveStatus',
  '_sessionWorkspaceBindingCache', '_sessionWorktreeStatusCache', '_richWorktreesCache', '_richWorktreesInFlight'];
const MODULE_PATCHES = [
  [apiInstance, '_sessionOwnerDecision', () => ({ ok: true, sessionId: 'stub', reason: 'untracked' })],
  [waitState, '_resolveHookApproval', () => {}],
  [fireResume, 'clearSessionResumeBlocked', () => {}],
  [heartbeatToken, 'broadcastSessionList', () => {}],
  [wsOutbound, '_wsSend', () => true],
];

const CLOSE_SID = 'sess-close-me';

/**
 * The real `closeLaneRuntime` over a FAKE session map and the REAL program store: a placeholder session
 * (no `ptyProcess`) takes the short path inside `closeSessionByOwner`, so the only state that matters
 * here is whether the session left the map.
 */
function installCloseWorld(w) {
  const calls = [];
  const saved = new Map(S_KEYS.map((key) => [key, S[key]]));
  const savedPatches = MODULE_PATCHES.map(([mod, key]) => [mod, key, mod[key]]);
  S.sessions = new Map([[CLOSE_SID, { id: CLOSE_SID, type: 'claude', agentRole: 'lead', clients: [] }]]);
  S._ownerRecovery = { rejectRequest: () => null };
  S.delegateWorker = { retireWorkerLater: () => {} };
  S.RESUME_LIFECYCLE_V2_ENABLED = false;
  S.agentSessionKernel = { forgetSession: () => {} };
  S.sessionDiagnostics = { clear: () => {} };
  S._killSessionProcess = () => {};
  S.sessionForWorkspaceBinding = (session) => session;
  S.resolveSessionWorkspaceBinding = () => null;
  S._sessionWorkspaceBindingCache = new Map();
  S._sessionWorktreeStatusCache = new Map();
  S._richWorktreesCache = new Map();
  S._richWorktreesInFlight = new Map();
  S._instanceIdentityAccess = { getCachedInstanceId: () => 'box-self' };
  S._deps = { grants: null };
  S.readComposerDraft = async () => ({ state: 'empty', reason: 'composer-empty', chars: 0, at: 0 });
  S._statusLedgerVerdict = () => ({ status: 'unknown', reason: '' });
  S._ledgerLiveStatus = () => ({ status: '', reason: '', verdict: null });
  S.dbModule = {
    dbFor: () => w.db,
    getDomainDb: () => w.db,
    programStoreMutate: (op, args) => w.mutate(op, args),
    getWorkerSession: () => null,
    listLiveWorkerSessions: () => [],
  };
  for (const [mod, key, value] of MODULE_PATCHES) mod[key] = value;
  const retired = getHeadless._retireStartupTaskForUserClose;
  const destroyed = getHeadless._destroySession;
  getHeadless._retireStartupTaskForUserClose = async (id) => { calls.push(['retire', id]); return { retired: true }; };
  getHeadless._destroySession = async (id) => { calls.push(['destroy', id]); S.sessions.delete(id); };
  return {
    calls,
    restore() {
      for (const key of S_KEYS) {
        if (saved.get(key) === undefined) delete S[key];
        else S[key] = saved.get(key);
      }
      for (const [mod, key, value] of savedPatches) mod[key] = value;
      getHeadless._retireStartupTaskForUserClose = retired;
      getHeadless._destroySession = destroyed;
    },
  };
}

async function withCloseWorld(fn) {
  const w = world();
  const world_ = installCloseWorld(w);
  try {
    return await fn(w, world_);
  } finally {
    world_.restore();
  }
}

test('a RELEASED fresh row answers `released` — the stale caller never closes the owner\'s session', async () => {
  await withCloseWorld(async (w, closeWorld) => {
    const ticketId = addLane(w, {
      slug: 'lane-freed', ctmSessionId: CLOSE_SID,
      ended: { at: iso(T0), by: 'em', outcome: 'dropped', release: released('lane_release') },
    });

    const result = await phandleKill.closeLaneRuntime(CLOSE_SID, { now: T0 + 20 * MIN, ticketId });

    assert.deepEqual(result, { state: 'released' });
    assert.equal(S.sessions.has(CLOSE_SID), true, 'the session is still running: nothing was closed');
    assert.deepEqual(closeWorld.calls, [], 'no retire, no destroy');
  });
});

test('an UN-ENDED fresh row (the EM resumed the lane) answers `released` too', async () => {
  await withCloseWorld(async (w, closeWorld) => {
    const ticketId = addLane(w, { slug: 'lane-resumed', ctmSessionId: CLOSE_SID });
    assert.equal(getLane(w.db, ticketId).ended, null);

    const result = await phandleKill.closeLaneRuntime(CLOSE_SID, { now: T0 + 20 * MIN, ticketId });

    assert.deepEqual(result, { state: 'released' });
    assert.equal(S.sessions.has(CLOSE_SID), true);
    assert.deepEqual(closeWorld.calls, []);
  });
});

test('a fresh row that still owns its session is closed as before (the re-check is not a blocker)', async () => {
  await withCloseWorld(async (w, closeWorld) => {
    const ticketId = addLane(w, { slug: 'lane-owned', ctmSessionId: CLOSE_SID, ended: { at: iso(T0), by: 'em', outcome: 'dropped' } });

    const result = await phandleKill.closeLaneRuntime(CLOSE_SID, { now: T0 + 20 * MIN, ticketId });

    assert.deepEqual(result, { state: 'closed' });
    assert.equal(S.sessions.has(CLOSE_SID), false);
    assert.deepEqual(closeWorld.calls, [['retire', CLOSE_SID], ['destroy', CLOSE_SID]]);
  });
});

test('a caller that names no ticket keeps the earlier behaviour exactly', async () => {
  await withCloseWorld(async (w, closeWorld) => {
    addLane(w, {
      slug: 'lane-freed', ctmSessionId: CLOSE_SID,
      ended: { at: iso(T0), by: 'em', outcome: 'dropped', release: released('lane_release') },
    });

    const result = await phandleKill.closeLaneRuntime(CLOSE_SID, { now: T0 + 20 * MIN });

    assert.deepEqual(result, { state: 'closed' }, 'no ticket, no fresh read (earlier callers are unchanged)');
    assert.equal(S.sessions.has(CLOSE_SID), false);
  });
});
