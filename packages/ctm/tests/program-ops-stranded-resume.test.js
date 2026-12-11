'use strict';

// @test-inputs: ../lib/program/program-ops.js ../lib/program/lane-stranded-relaunch.js ../lib/program/lane-close.js ../lib/program/lane-resume-core.js ../lib/program/lane-outcome.js ../lib/program/watchdog.js ../lib/program/watchdog-lane-steps.js ../lib/program/store-read.js ../lib/program/report.js ../lib/storage/program-store.js ../lib/migrations/v64-program-store.js ../lib/api/programs.js ../lib/api/programs/

// Stranded-credential leads: `program_lane_resume` on a LIVE lane whose lead
// lost its proxy credential at restore. The cases were moved out of tests/program-ops.test.js (that file
// is at its 1500-line cap) with their harness; they exercise the SAME `laneResume` door and the SAME
// injected `relaunchDeadLead` seam as before, plus a tiny unit test of the mapper module itself
// (lib/program/lane-stranded-relaunch.js), which program-ops.js now requires.
//
// Tier: unit. No port, no child process, no process.env write. Real lib/storage/program-store.js over an
// in-memory better-sqlite3 handle; the relauncher is injected as a spy.

const assert = require('node:assert/strict');
const test = require('node:test');
const { describe } = require('node:test');
const Database = require('better-sqlite3');

const { createProgramStore } = require('../lib/storage/program-store');
const { startProgram, laneResume } = require('../lib/program/program-ops');
const { relaunchStrandedLead } = require('../lib/program/lane-stranded-relaunch');
// Moved here from files of their own (the test-file-count ratchet refuses a new file): the resume
// delivery half and the reopened-lane refusal half.
const { createLaneCloseSteps } = require('../lib/program/watchdog');
const { recordLaneOutcome } = require('../lib/program/lane-outcome');
const { recordReport } = require('../lib/program/report');
const { getLane, latestReports } = require('../lib/program/store-read');
const { LANE_READY_CLOSE_MS } = require('../lib/program/lane-close');

const OPEN_DBS = [];
test.after(() => {
  for (const db of OPEN_DBS) db.close();
});

function openStore() {
  const db = new Database(':memory:');
  OPEN_DBS.push(db);
  const store = createProgramStore({ getCoreDb: () => db });
  // Production creates the program tables at boot (migration v64); a bare :memory: handle needs the
  // ensure first because the ops READ membership before they write.
  store.ensureOnce(db);
  return { db, store };
}

// A store, the raw handle, and the deps bundle every op needs. `opened` lets a test hand in its own
// already-opened {db, store} — the promise-store regression below wraps that same store.
function harness(extra = {}, opened = null) {
  const { db, store } = opened || openStore();
  const calls = { renamed: [] };
  const deps = {
    db,
    mutate: store.mutate,
    staffingDeps: { getSetting: () => null, listModelOptions: () => [] },
    now: () => new Date('2026-11-06T00:00:00.000Z'),
    renameSession: async (args) => { calls.renamed.push(args); return { renamed: true }; },
    ...extra,
  };
  return { db, store, deps, calls };
}

/** A program whose EM is `sess-em`, plus one lane. Options drive the refusals below. */
async function programWithLane(deps, options = {}) {
  const started = await startProgram({ callerSessionId: 'sess-em', title: 'prog-one' }, deps);
  const lane = deps.mutate('programLaneCreate', {
    programId: started.program_id, slug: 'lane-one', title: 'prog-one/lane-one', laneClass: 'implementation',
    whySession: 'multi_wp', scopeMd: 's', sourceMd: 'src', repoRoot: '/repo',
    ctmSessionId: options.ctmSessionId === undefined ? 'sess-tl' : options.ctmSessionId,
    machineId: options.machineId || '',
    createdAt: '2026-11-06T00:00:00.000Z',
  });
  return { started, lane };
}

// --- a LIVE lane whose lead is stranded (stranded-credential leads) -----------------------------
//
// A lane whose LEAD kept a live process but lost its proxy credential at restore (the liveness verdict
// carries `credential_lost`, from session._leadRouteAdoptFailed) 401s on every model request until a
// NEW process mints a fresh owner. `program_lane_resume` must NOT answer `{state:'live'}` — it runs the
// ONE dead-lead relaunch for that session (the injected `relaunchDeadLead`) and answers
// `{state:'relaunched', reason:'credential_lost'}`, or a typed refusal carrying the gate's protections.

test('a live STRANDED lane is relaunched, never answered live', async () => {
  const calls = [];
  const stranded = { state: 'live', credential_lost: { reason: 'admin_rejected', at: 1234 }, parked_at: null, park_reason: null };
  const { deps } = harness({
    laneLiveness: (id) => { calls.push(['liveness', id]); return stranded; },
    relaunchDeadLead: async (id) => { calls.push(['relaunch', id]); return { ok: true, summary: { relaunched: 1 } }; },
    wakeSession: async () => { calls.push(['wake']); return true; },
  });
  const { lane } = await programWithLane(deps);

  const result = await laneResume({ callerSessionId: 'sess-em', ticketId: lane.ticket_id }, deps);

  assert.equal(result.ok, true);
  assert.equal(result.state, 'relaunched');
  assert.equal(result.reason, 'credential_lost');
  assert.deepEqual(result.liveness, stranded);
  assert.deepEqual(calls, [['liveness', 'sess-tl'], ['relaunch', 'sess-tl']],
    'one liveness read and ONE relaunch — the wake primitive is never touched');
});

test('a live lane WITHOUT the flag still answers live and never calls the relauncher', async () => {
  const calls = [];
  const { deps } = harness({
    laneLiveness: (id) => { calls.push(['liveness', id]); return { state: 'live', parked_at: null, park_reason: null }; },
    relaunchDeadLead: async () => { calls.push(['relaunch']); return { ok: true }; },
  });
  const { lane } = await programWithLane(deps);

  const result = await laneResume({ callerSessionId: 'sess-em', ticketId: lane.ticket_id }, deps);
  assert.equal(result.state, 'live');
  assert.deepEqual(calls, [['liveness', 'sess-tl']], 'an unflagged live lane never relaunches');
});

test('a deferred relaunch is refused resume_relaunch_deferred, carrying the gate protections', async () => {
  const { deps } = harness({
    laneLiveness: () => ({ state: 'live', credential_lost: { reason: 'admin_rejected', at: 1 } }),
    relaunchDeadLead: async () => ({ ok: false, code: 'resume_relaunch_deferred', protections: ['draft', 'foreground'] }),
  });
  const { lane } = await programWithLane(deps);

  await assert.rejects(
    () => laneResume({ callerSessionId: 'sess-em', ticketId: lane.ticket_id }, deps),
    (error) => {
      assert.equal(error.code, 'resume_relaunch_deferred');
      assert.equal(error.ticket_id, lane.ticket_id);
      assert.deepEqual(error.protections, ['draft', 'foreground']);
      return true;
    },
  );
});

test('a stranded lane with no relauncher wired, or a throwing one, is refused resume_launch_failed', async () => {
  const unwired = harness({ laneLiveness: () => ({ state: 'live', credential_lost: { reason: 'r', at: 1 } }) });
  const first = await programWithLane(unwired.deps);
  await assert.rejects(
    () => laneResume({ callerSessionId: 'sess-em', ticketId: first.lane.ticket_id }, unwired.deps),
    (error) => error.code === 'resume_launch_failed' && error.reason === 'relaunch_unwired',
  );

  const threw = harness({
    laneLiveness: () => ({ state: 'live', credential_lost: { reason: 'r', at: 1 } }),
    relaunchDeadLead: async () => { throw Object.assign(new Error('admission refused'), { code: 'relaunch_capacity' }); },
  });
  const second = await programWithLane(threw.deps);
  await assert.rejects(
    () => laneResume({ callerSessionId: 'sess-em', ticketId: second.lane.ticket_id }, threw.deps),
    (error) => error.code === 'resume_launch_failed' && error.reason === 'threw' && error.error === 'relaunch_capacity',
  );
});

// --- lib/program/lane-stranded-relaunch.js: the mapper on its own ------------------------------------

test('lane-stranded-relaunch: an unwired relauncher answers resume_launch_failed/relaunch_unwired', async () => {
  const verdict = await relaunchStrandedLead({ ctmSessionId: 'sess-tl', ticketId: 'lane_one' }, {});
  assert.equal(verdict.ok, false);
  assert.equal(verdict.code, 'resume_launch_failed');
  assert.equal(verdict.message, 'Relaunching a stranded lead is not wired on this CTM.');
  assert.deepEqual(verdict.fields, { reason: 'relaunch_unwired' });
});

test('lane-stranded-relaunch: an ok verdict starts the relaunch and a deferred one carries the protections', async () => {
  const started = await relaunchStrandedLead(
    { ctmSessionId: 'sess-tl', ticketId: 'lane_one' },
    { relaunchDeadLead: async (id) => { assert.equal(id, 'sess-tl'); return { ok: true }; } },
  );
  assert.deepEqual(started, { ok: true });

  const deferred = await relaunchStrandedLead(
    { ctmSessionId: 'sess-tl', ticketId: 'lane_one' },
    { relaunchDeadLead: async () => ({ ok: false, code: 'resume_relaunch_deferred', protections: ['draft'] }) },
  );
  assert.equal(deferred.ok, false);
  assert.equal(deferred.code, 'resume_relaunch_deferred');
  assert.deepEqual(deferred.fields, { protections: ['draft'] });
});

// ---------------------------------------------------------------------------------------------------
// Two defects one resume exposed, moved here from files of their own (the test-file-count ratchet
// refuses a new *.test.js while both packages sit at their test-file ceiling) as their own describe
// blocks; the requires are merged above and no helper collides with the ones the stranded cases use.
//
// The first: `memda_program_lane_resume({ ticket_id, message })` answered `{state:'relaunched'}` and
// the message never arrived. The declaration/forwarding half is pinned in the agent package
// (packages/agent/tests/program-tools-lane-close.test.js); THIS half pins CTM's: the resume door must
// deliver the caller's `message` through the SAME `lane.message` row `memda_program_lane_message`
// writes, and must report what happened to it (`delivery`) — or say it could not (`send_failed`). A
// resume that carries no message keeps its exact previous answer.
//
// The second: the same lane was RE-ENDED ~28 s / ~23 s after each reopen — the ready-lane auto-close
// step saw a 9-14 h old `ready` report, nothing pending, and closed the lane the EM had just brought
// back. A lane that was reopened AFTER its newest `ready` report no longer has that report as its
// current state, so the step must refuse. The durable, migration-free record of that reopen is the
// lane-outcome ledger row (`program_lane_outcomes.ended_at`, written by every `ended_json` writer and
// NEVER cleared by the reopen — `clearLaneEndedRecord` clears `program_lanes.ended_json` only): an open
// lane whose most recent END is LATER than its newest report was ended and reopened after that report.

const EM = 'sess-em';
const T0 = Date.parse('2026-11-14T12:00:00.000Z');
const MIN = 60_000;
const MESSAGE = 'The relaunch is done; pick up the sweep from the landed tip and report.';

function iso(ms) {
  return new Date(ms).toISOString();
}

/** The in-memory handle and the real program store (OPPOSITE ordering to openStore above, which the
 *  stranded cases need because they read membership before they write). */
function world() {
  const db = new Database(':memory:');
  OPEN_DBS.push(db);
  const store = createProgramStore({ getCoreDb: () => db });
  store.ensureOnce(db);
  return { db, store, mutate: (op, args) => store.mutate(op, args) };
}

function addProgram(w) {
  return w.mutate('programCreate', {
    slug: 'prog-one', title: 'prog-one', emCtmSessionId: EM,
    charterJson: '{"goal_md":"go","max_lanes":8}', createdAt: iso(T0),
  }).id;
}

function addLane(w, programId, { slug, ctmSessionId = `sess-${slug}`, ended = null } = {}) {
  const ticketId = w.mutate('programLaneCreate', {
    programId, slug, title: slug, laneClass: 'implementation', whySession: 'multi_wp',
    scopeMd: 'scope', sourceMd: 'source', repoRoot: '/repo', ctmSessionId, machineId: '',
    createdAt: iso(T0),
  }).ticket_id;
  w.mutate('programMemberUpsert', { ctmSessionId, programId, role: 'tl', ticketId, joinedAt: iso(T0) });
  if (ended) w.mutate('programLaneUpdate', { ticketId, endedJson: JSON.stringify(ended), updatedAt: iso(T0) });
  return ticketId;
}

/** The EM's own membership row — `requireEm` (the real `lane_resume`) reads it. */
function addEm(w, programId) {
  w.mutate('programMemberUpsert', { ctmSessionId: EM, programId, role: 'em', joinedAt: iso(T0) });
}

/** Every `lane.message` row for one target session, newest last — what the drain would deliver. */
function laneMessages(w, target) {
  return w.db.prepare(
    "SELECT payload_json, state FROM program_events WHERE kind = 'lane.message' AND target_ctm_session_id = ? ORDER BY id",
  ).all(String(target)).map((row) => ({ state: row.state, payload: JSON.parse(row.payload_json) }));
}

/** The resume door's deps: the store, a fixed clock and whatever readers the case needs. */
function resumeDeps(w, extra = {}) {
  return {
    db: w.db,
    mutate: w.mutate,
    staffingDeps: { getSetting: () => null, listModelOptions: () => [] },
    now: () => new Date(T0),
    ...extra,
  };
}

describe('the resume door delivers the message it was handed', () => {
  test('lane_resume with a message enqueues exactly one lane.message to the lane session and reports delivery', async () => {
    const w = world();
    const programId = addProgram(w);
    const ticketId = addLane(w, programId, { slug: 'lane-live' });
    addEm(w, programId);

    const result = await laneResume({ callerSessionId: EM, ticketId, message: MESSAGE },
      resumeDeps(w, { laneLiveness: () => ({ state: 'live' }) }));

    assert.equal(result.ok, true);
    assert.equal(result.state, 'live', 'a live lane is still reported live');
    const rows = laneMessages(w, 'sess-lane-live');
    assert.equal(rows.length, 1, 'exactly one lane.message row');
    assert.equal(rows[0].payload.text, MESSAGE, 'and it carries the caller\'s words');
    assert.equal(rows[0].payload.from, EM, 'from the EM that asked');
    assert.deepEqual(result.delivery, { state: 'queued' }, 'the door reports the delivery verdict');
  });

  test('lane_resume that REOPENS an ended lane delivers the message too — and never reports the fresh lane absent', async () => {
    const w = world();
    const programId = addProgram(w);
    const ended = { at: iso(T0 - 60 * MIN), by: 'em', outcome: 'stopped' };
    const ticketId = addLane(w, programId, { slug: 'lane-ended', ended });
    addEm(w, programId);
    // The relaunch is what puts the session back in CTM's map, so the liveness reader answers as the real
    // one does: `absent` until the runtime launch registers it (server/parts/34-api-resume.js#resumeLaneRuntime).
    let live = false;
    const result = await laneResume({ callerSessionId: EM, ticketId, message: MESSAGE },
      resumeDeps(w, {
        laneLiveness: () => (live ? { state: 'live' } : { state: 'absent' }),
        resumeLaneRuntime: async (input) => { live = true; return { ok: true, id: input.ctmSessionId }; },
      }));

    assert.equal(result.state, 'relaunched');
    assert.equal(result.reopened, true);
    assert.equal(getLane(w.db, ticketId).ended, null, 'the reopen cleared the ended record');
    assert.equal(laneMessages(w, 'sess-lane-ended').length, 1, 'exactly one lane.message row');
    assert.deepEqual(result.delivery, { state: 'queued' }, 'a lane just relaunched is not reported lane_absent');
  });

  test('a resume carrying no message keeps its exact previous answer and writes nothing', async () => {
    const w = world();
    const programId = addProgram(w);
    const ticketId = addLane(w, programId, { slug: 'lane-bare' });
    addEm(w, programId);

    for (const args of [{ callerSessionId: EM, ticketId }, { callerSessionId: EM, ticketId, message: '   ' }]) {
      const result = await laneResume(args, resumeDeps(w, { laneLiveness: () => ({ state: 'live' }) }));
      assert.equal(result.ok, true);
      assert.equal(result.state, 'live');
      assert.equal('delivery' in result, false, 'no message, no delivery verdict');
      assert.equal('message_event_id' in result, false);
    }
    assert.deepEqual(laneMessages(w, 'sess-lane-bare'), [], 'nothing was written for either call');
  });

  test('an enqueue that throws is REPORTED as send_failed, never a silent drop', async () => {
    const w = world();
    const programId = addProgram(w);
    const ticketId = addLane(w, programId, { slug: 'lane-fail' });
    addEm(w, programId);
    const deps = resumeDeps(w, {
      laneLiveness: () => ({ state: 'live' }),
      mutate: (op, args) => {
        if (op === 'programEventEnqueue') throw new Error('store is read-only right now');
        return w.mutate(op, args);
      },
    });

    const result = await laneResume({ callerSessionId: EM, ticketId, message: MESSAGE }, deps);

    assert.equal(result.ok, true, 'the resume itself stands');
    assert.equal(result.state, 'live');
    assert.equal(result.delivery.state, 'send_failed', 'the caller is told the message did not go out');
    assert.match(String(result.delivery.error), /read-only/, 'with the reason');
    assert.deepEqual(laneMessages(w, 'sess-lane-fail'), []);
  });
});

describe('a reopened lane is not auto-closed on its stale ready report', () => {
  /** One `ready` report at `atMs`, with the push target that makes the hand-in checkable. */
  function readyReport(w, ctmSessionId, atMs) {
    return recordReport(
      {
        ctmSessionId, state: 'ready', summary: 'delivered',
        push: { remote_url: 'https://example.test/repo.git', ref: 'refs/heads/lane', sha: 'ca3ad991f56ba65ff9f03b02f7a354e8bca5fae2' },
      },
      { db: w.db, mutate: w.mutate, now: () => new Date(atMs) },
    );
  }

  /**
   * END the lane at `endedAtMs` (the real ended_json writer + the real outcome-ledger writer) and then
   * REOPEN it exactly as the resume door does: `clearLaneEndedRecord` nulls `ended_json` and never
   * touches `program_lane_outcomes`.
   */
  async function endThenReopen(w, ticketId, endedAtMs) {
    w.mutate('programLaneUpdate', {
      ticketId, endedJson: JSON.stringify({ at: iso(endedAtMs), by: 'em', outcome: 'delivered' }), updatedAt: iso(endedAtMs),
    });
    await recordLaneOutcome(ticketId, { db: w.db });
    w.mutate('programLaneUpdate', { ticketId, endedJson: null, updatedAt: iso(endedAtMs) });
  }

  /** The step alone, over the real store — no watchdog tick needed to ask its verdict. */
  function closeStep(w) {
    const writes = [];
    const steps = createLaneCloseSteps({
      db: w.db,
      store: async (op, args) => { writes.push(op); return w.mutate(op, args); },
    });
    return { steps, writes };
  }

  test('a lane reopened after its newest ready report is NOT auto-closed', async () => {
    const w = world();
    const programId = addProgram(w);
    const ticketId = addLane(w, programId, { slug: 'lane-reopened' });
    await readyReport(w, 'sess-lane-reopened', T0);
    // The incident's shape: the report is 10 h old, and the lane was ended + reopened a minute ago.
    const at = T0 + 600 * MIN;
    await endThenReopen(w, ticketId, at - MIN);
    const { steps, writes } = closeStep(w);

    const verdict = await steps.readyCloseStep(getLane(w.db, ticketId), latestReports(w.db, ticketId, 5), at);

    assert.deepEqual(verdict, { ended: false, why: 'reopened' });
    assert.equal(getLane(w.db, ticketId).ended, null, 'the lane is left open');
    assert.deepEqual(writes, [], 'and nothing was written');
    assert.equal(LANE_READY_CLOSE_MS, 30 * MIN, 'the auto-close window is unchanged');
  });

  test('the SAME lane with no reopen is still auto-closed — the control case', async () => {
    const w = world();
    const programId = addProgram(w);
    const ticketId = addLane(w, programId, { slug: 'lane-not-reopened' });
    await readyReport(w, 'sess-lane-not-reopened', T0);
    const { steps, writes } = closeStep(w);

    const verdict = await steps.readyCloseStep(getLane(w.db, ticketId), latestReports(w.db, ticketId, 5), T0 + 600 * MIN);

    assert.equal(verdict.ended, true);
    assert.equal(verdict.why, 'ready_auto_close');
    assert.deepEqual(writes, ['programLaneUpdate'], 'exactly one write, the end itself');
    assert.equal(getLane(w.db, ticketId).ended.reason, 'ready_auto_close');
  });

  test('an end that PREDATES the ready report does not protect the lane — the report came after the reopen', async () => {
    const w = world();
    const programId = addProgram(w);
    const ticketId = addLane(w, programId, { slug: 'lane-old-end' });
    // Ended at T0-120min, then reopened, then reported ready at T0: the report IS the current state.
    await endThenReopen(w, ticketId, T0 - 120 * MIN);
    await readyReport(w, 'sess-lane-old-end', T0);
    const { steps } = closeStep(w);

    const verdict = await steps.readyCloseStep(getLane(w.db, ticketId), latestReports(w.db, ticketId, 5), T0 + 600 * MIN);

    assert.equal(verdict.ended, true, 'a ready report newer than the last end still closes');
    assert.equal(verdict.why, 'ready_auto_close');
  });

  test('a reopened lane inside the 30-minute window keeps the OLD refusal, not the new one', async () => {
    const w = world();
    const programId = addProgram(w);
    const ticketId = addLane(w, programId, { slug: 'lane-window' });
    const at = T0 + 10 * MIN;
    await readyReport(w, 'sess-lane-window', T0);
    await endThenReopen(w, ticketId, at - MIN);
    const { steps } = closeStep(w);

    const verdict = await steps.readyCloseStep(getLane(w.db, ticketId), latestReports(w.db, ticketId, 5), at);

    assert.deepEqual(verdict, { ended: false, why: 'inside_window' }, 'the new clause is LAST, so no older why moved');
  });

  test('a lane whose outcome ledger has no row at all is untouched by the new clause', async () => {
    const w = world();
    const programId = addProgram(w);
    const ticketId = addLane(w, programId, { slug: 'lane-norow' });
    await readyReport(w, 'sess-lane-norow', T0);
    // The ledger is created LAZILY by its first writer, so on a handle nothing has ended the table does not
    // exist at all — the reader's own "cannot answer" case.
    const table = w.db.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'table' AND name = 'program_lane_outcomes'").get().n;
    const { steps } = closeStep(w);

    const verdict = await steps.readyCloseStep(getLane(w.db, ticketId), latestReports(w.db, ticketId, 5), T0 + 31 * MIN);

    assert.equal(table, 0, 'no outcome ledger exists on this handle');
    assert.equal(verdict.ended, true);
    assert.equal(verdict.why, 'ready_auto_close');
  });
});

// --- the relaunch ARM, reached through the stranded lane ------------------------
//
// A stranded-lead relaunch is a LAUNCH like any other: the lane row is re-stamped for THIS launch (so
// lib/program/lane-launch-failure.js measures the report window from here) and the brief-delivery watch is
// armed over the restarted session — through the SAME helper the closed-lane relaunch uses
// (lib/program/lane-close.js#armRelaunchedLaneBrief), never a second implementation. The relauncher
// restarts the session in place and replays the provider's own resume spec, which carries no prompt, so
// the relaunch prompt rides the idle-only submission door instead.

test('a stranded relaunch re-stamps the lane brief for its OWN launch and arms the delivery watch', async () => {
  const seen = { watched: [], submitted: [] };
  const stranded = { state: 'live', credential_lost: { reason: 'admin_rejected', at: 1234 } };
  const { deps, db } = harness({
    laneLiveness: () => stranded,
    relaunchDeadLead: async () => ({ ok: true }),
    watchBriefDelivery: (args) => { seen.watched.push(args); return undefined; },
    submitPrompt: async (args) => { seen.submitted.push(args); return true; },
  });
  const { lane } = await programWithLane(deps);

  const result = await laneResume({ callerSessionId: 'sess-em', ticketId: lane.ticket_id }, deps);

  assert.equal(result.state, 'relaunched');

  const row = db.prepare('SELECT brief_json FROM program_lanes WHERE ticket_id = ?').get(lane.ticket_id);
  assert.deepEqual(JSON.parse(row.brief_json), {
    state: 'pending',
    at: '2026-11-06T00:00:00.000Z',
    launched_at: '2026-11-06T00:00:00.000Z',
    epoch: 'resume',
    session_id: 'sess-tl',
  });

  assert.equal(seen.watched.length, 1, 'the watch is armed over the restarted session exactly once');
  assert.deepEqual(seen.watched[0], {
    sessionId: 'sess-tl',
    ticketId: lane.ticket_id,
    firstLine: '# Program lane brief',
    startedAt: Date.parse('2026-11-06T00:00:00.000Z'),
    launchedAt: Date.parse('2026-11-06T00:00:00.000Z'),
    epoch: 'resume',
    timeoutMs: undefined,
  });

  assert.equal(seen.submitted.length, 1, 'the prompt is typed into the restarted session, never argv-only');
  assert.equal(seen.submitted[0].sessionId, 'sess-tl');
  assert.ok(seen.submitted[0].text.startsWith('# Program lane brief\n'), 'the prompt opens with the brief first line');
  assert.ok(seen.submitted[0].text.includes(lane.ticket_id), 'and names the ticket');
  assert.equal(seen.submitted[0].clientMessageId, `lane-resume-${lane.ticket_id}-${Date.parse('2026-11-06T00:00:00.000Z')}`);
});

test('an unwired submission door still relaunches and still stamps the launch', async () => {
  const { deps, db } = harness({
    laneLiveness: () => ({ state: 'live', credential_lost: { reason: 'admin_rejected', at: 1 } }),
    relaunchDeadLead: async () => ({ ok: true }),
    watchBriefDelivery: () => {},
  });
  const { lane } = await programWithLane(deps);

  const result = await laneResume({ callerSessionId: 'sess-em', ticketId: lane.ticket_id }, deps);

  assert.equal(result.ok, true, 'the relaunch already started; a missing prompt door is not a refusal');
  const row = db.prepare('SELECT brief_json FROM program_lanes WHERE ticket_id = ?').get(lane.ticket_id);
  assert.equal(JSON.parse(row.brief_json).launched_at, '2026-11-06T00:00:00.000Z', 'the launch is stamped either way');
});

test('a refused relaunch writes nothing and arms no watch', async () => {
  const seen = { watched: [], submitted: [] };
  const { deps, db } = harness({
    laneLiveness: () => ({ state: 'live', review_lost: { reason: 'admin_rejected', at: 1 } }),
    relaunchDeadLead: async () => ({ ok: false, code: 'resume_relaunch_deferred', protections: ['draft'] }),
    watchBriefDelivery: (args) => { seen.watched.push(args); },
    submitPrompt: async (args) => { seen.submitted.push(args); },
  });
  const { lane } = await programWithLane(deps);

  await assert.rejects(() => laneResume({ callerSessionId: 'sess-em', ticketId: lane.ticket_id }, deps));
  assert.deepEqual(seen.watched, [], 'nothing was armed for a relaunch that never started');
  assert.deepEqual(seen.submitted, []);
  const row = db.prepare('SELECT brief_json FROM program_lanes WHERE ticket_id = ?').get(lane.ticket_id);
  assert.equal(row.brief_json, null, 'and no launch stamp was written');
});
