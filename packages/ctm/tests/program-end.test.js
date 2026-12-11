'use strict';

// @test-inputs: ../lib/program/program-ops.js ../lib/program/store-read.js ../lib/program/events.js ../lib/program/watch.js ../lib/program/grants.js ../lib/program/escalation.js ../lib/storage/program-store.js ../lib/migrations/v66-program-peer.js ../lib/api/programs.js ../lib/api/programs/ ../lib/db-domain-tables.js ../lib/program/events/

// A program can END — the op, its refusals, its releases and its two races.
//
//   endProgram on a 0-lane program writes state='ended' + ended_at + ended_json
//   An open lane refuses lanes_open (409, with the lane list) and writes NOTHING; after
//          program_lane_end the same call succeeds
//   A TL is not_em, a stranger is not_member, bad outcome / empty reason / >500-char reason
//          are invalid_request, and no caller identity is caller_unresolved
//   A second call is already_ended:true with ZERO store writes
//   The program's pending events become target_gone/program_ended; another program's are
//          untouched
//   Two live watches are both removed, with two program.unwatch notices enqueued after them
//   A pending/active grant is revoked with result_json.revoked_by='program_end'
//   Every program_members row of the program is gone; the stamp map no longer has the EM; the
//          same session can program_start again (a new id)
//   emTargetFor is null for an ended program: onWatchdogAlert / onRulingChanged return []
//   POST /api/programs/mine/end is 200 / 409 / 403 / 404 per the ops map, and the ensure-only
//          `programs.ended_json` column is added to an old database and is a no-op the second time
//   No EM-addressed producer writes a row for an ended program
//   20 concurrent calls → exactly ONE set of writes (under races)
//
// Tier: unit. Real lib/storage/program-store.js over an in-memory better-sqlite3 handle, injected
// clock, no port, no child process, no process.env write, no require('../db'), no lib/api-router.

const assert = require('node:assert/strict');
const test = require('node:test');
const Database = require('better-sqlite3');

const { createProgramStore } = require('../lib/storage/program-store');
const { endProgram, startProgram, laneEnd } = require('../lib/program/program-ops');
const { createGrants } = require('../lib/program/grants');
const { createEventRouter } = require('../lib/program/events');
const { applyReportBoundary } = require('../lib/program/escalation');
const { getLane, getMember, getProgram, listLanes } = require('../lib/program/store-read');
const { invalidateProgramCache, programFieldFor } = require('../lib/program/payload-program');
const { ensureProgramPeerSchema } = require('../lib/migrations/v66-program-peer');
const programsApi = require('../lib/api/programs');

const OPEN_DBS = [];
test.after(() => {
  for (const db of OPEN_DBS) db.close();
});

// This file tests the close mechanics, not the evidence gate.
let savedLaneEndGate;
test.before(() => {
  savedLaneEndGate = process.env.CTM_PROGRAM_LANE_END_GATE;
  process.env.CTM_PROGRAM_LANE_END_GATE = '0';
});
test.after(() => {
  if (savedLaneEndGate === undefined) delete process.env.CTM_PROGRAM_LANE_END_GATE;
  else process.env.CTM_PROGRAM_LANE_END_GATE = savedLaneEndGate;
});

const EM = 'sess-em';
const TL = 'sess-tl';
const T1 = '2026-11-10T00:00:00.000Z';

function openStore() {
  const db = new Database(':memory:');
  OPEN_DBS.push(db);
  const store = createProgramStore({ getCoreDb: () => db });
  // Production builds the program tables at boot (v64 + v66); a bare :memory: handle needs the same
  // ensure first, because the ops READ membership before they write anything.
  store.ensureOnce(db);
  return { db, store };
}

/**
 * One program with the EM as its member, plus the deps every op needs. `grants` is the REAL
 * lib/program/grants.js over the same store, so the release is measured through the grants module's own rule.
 */
function world({ extraLanes = 0, watches = [], pendingEvents = 0, withGrants = true } = {}) {
  const { db, store } = openStore();
  const mutate = store.mutate;
  const programId = mutate('programCreate', {
    title: 'prog-end', emCtmSessionId: EM, charterJson: '{"goal_md":"go"}', createdAt: T1,
  }).id;
  mutate('programMemberUpsert', { ctmSessionId: EM, programId, role: 'em', ticketId: null, joinedAt: T1 });
  const tickets = [];
  for (let index = 0; index < extraLanes; index += 1) {
    tickets.push(mutate('programLaneCreate', {
      programId, slug: `lane-${index + 1}`, title: `lane-${index + 1}`, laneClass: 'implementation',
      whySession: 'multi_wp', ctmSessionId: `sess-tl-${index + 1}`, createdAt: T1,
    }).ticket_id);
  }
  for (const target of watches) {
    mutate('programWatchAdd', { programId, ctmSessionId: target, ownerQuote: `see ${target}`, addedAt: T1 });
  }
  for (let index = 0; index < pendingEvents; index += 1) {
    mutate('programEventEnqueue', {
      programId, targetCtmSessionId: EM, kind: 'lane.stage', payloadJson: '{"n":1}', nextRetryAtMs: 1, createdAtMs: 1,
    });
  }
  const deps = {
    db,
    mutate,
    now: () => new Date(T1),
    staffingDeps: { getSetting: () => null, listModelOptions: () => [] },
    grants: withGrants
      ? createGrants({ store: mutate, db: () => db, now: () => Date.parse(T1) })
      : null,
  };
  return { db, store, deps, programId, tickets };
}

/** Every program_events row of a program, oldest first. */
function eventsOf(db, programId) {
  return db.prepare('SELECT * FROM program_events WHERE program_id = ? ORDER BY id ASC').all(programId);
}


test('the EM of a 0-lane program ends it — state, ended_at and ended_json are written', async () => {
  const { db, deps, programId } = world();

  const result = await endProgram({ callerSessionId: EM, outcome: 'completed', reason: 'done' }, deps);

  assert.equal(result.ok, true);
  assert.equal(result.already_ended, false);
  assert.equal(result.program_id, programId);
  assert.deepEqual(result.ended, { at: T1, by: 'em', outcome: 'completed', reason: 'done' });
  assert.deepEqual(result.released.errors, [], 'a clean end reports no release failure');

  const row = db.prepare('SELECT state, ended_at, ended_json FROM programs WHERE id = ?').get(programId);
  assert.equal(row.state, 'ended');
  assert.equal(row.ended_at, T1);
  assert.deepEqual(JSON.parse(row.ended_json), { at: T1, by: 'em', outcome: 'completed', reason: 'done' });
  const record = getProgram(db, programId);
  assert.equal(record.state, 'ended');
  assert.equal(record.endedRecord.outcome, 'completed', 'store-read exposes the resolution as endedRecord');

  const dropped = await (async () => {
    const other = world();
    return endProgram({ callerSessionId: EM, outcome: 'dropped', reason: 'owner dropped it' }, other.deps)
      .then(() => getProgram(other.db, other.programId));
  })();
  assert.equal(dropped.endedRecord.outcome, 'dropped');
  assert.equal(dropped.endedRecord.reason, 'owner dropped it');
});


test('one open lane refuses lanes_open (with the lane list) and writes nothing; after lane_end the end succeeds', async () => {
  const { db, store, deps, programId, tickets } = world({ extraLanes: 1, pendingEvents: 2 });

  await assert.rejects(
    () => endProgram({ callerSessionId: EM, outcome: 'completed', reason: 'done' }, deps),
    (error) => {
      assert.equal(error.code, 'lanes_open');
      assert.deepEqual(error.lanes, [{ ticket_id: tickets[0], slug: 'lane-1' }]);
      return true;
    },
  );
  const row = db.prepare('SELECT state, ended_json FROM programs WHERE id = ?').get(programId);
  assert.equal(row.state, 'active', 'the refused call left the row alone');
  assert.equal(row.ended_json, null);
  assert.equal(eventsOf(db, programId).filter((event) => event.state === 'target_gone').length, 0,
    'and released nothing (the release runs only after the row is the truth)');

  await laneEnd({ callerSessionId: EM, ticketId: tickets[0], outcome: 'completed', reason: 'done' }, deps);
  const again = await endProgram({ callerSessionId: EM, outcome: 'completed', reason: 'all lanes ended' }, deps);
  assert.equal(again.already_ended, false);
  assert.equal(store.mutate('programUpdate', { id: programId, fromStates: ['active'], state: 'active' }).changes, 0,
    'no path puts an ended program back to active');
});


test('not_em for a TL, not_member for a stranger, invalid_request for the args, caller_unresolved without an identity', async () => {
  const { deps } = world();
  const w = world({ extraLanes: 1 });
  w.store.mutate('programMemberUpsert', {
    ctmSessionId: TL, programId: w.programId, role: 'tl', ticketId: w.tickets[0], joinedAt: T1,
  });

  await assert.rejects(
    () => endProgram({ callerSessionId: TL, outcome: 'completed', reason: 'done' }, w.deps),
    (error) => error.code === 'not_em',
  );
  await assert.rejects(
    () => endProgram({ callerSessionId: 'sess-stranger', outcome: 'completed', reason: 'done' }, deps),
    (error) => error.code === 'not_member',
  );
  const badOutcome = await endProgram({ callerSessionId: EM, outcome: 'stopped', reason: 'done' }, deps).catch((error) => error);
  assert.equal(badOutcome.code, 'invalid_request');
  assert.equal(badOutcome.field, 'outcome');
  assert.equal((await endProgram({ callerSessionId: EM, outcome: 'completed', reason: '   ' }, deps).catch((e) => e)).code, 'invalid_request');
  assert.equal((await endProgram({ callerSessionId: EM, outcome: 'completed', reason: 'x'.repeat(501) }, deps).catch((e) => e)).code, 'invalid_request');
  assert.equal((await endProgram({ outcome: 'completed', reason: 'done' }, deps).catch((e) => e)).code, 'caller_unresolved');
});


test('a second call is already_ended:true and performs ZERO store writes', async () => {
  const { db, deps, programId } = world({ watches: ['sess-w1'], pendingEvents: 1 });
  await endProgram({ callerSessionId: EM, outcome: 'completed', reason: 'done' }, deps);

  const writes = [];
  const spy = { ...deps, mutate: (op, args) => { writes.push(op); return deps.mutate(op, args); } };
  const second = await endProgram({ callerSessionId: EM, outcome: 'completed', reason: 'done' }, spy);

  assert.equal(second.ok, true);
  assert.equal(second.already_ended, true);
  assert.equal(second.ended.outcome, 'completed', 'the recorded resolution comes back');
  assert.deepEqual(writes, [], 'not one store op ran');
  assert.equal(eventsOf(db, programId).filter((event) => event.kind === 'program.unwatch').length, 1,
    'and no second unwatch notice was written');
});


test('the program pending events settle target_gone/program_ended; another program keeps its own', async () => {
  const { db, deps, programId } = world({ pendingEvents: 2 });
  const other = world({ pendingEvents: 1 });

  await endProgram({ callerSessionId: EM, outcome: 'completed', reason: 'done' }, deps);

  const rows = eventsOf(db, programId);
  assert.equal(rows.length, 2);
  for (const row of rows) {
    assert.equal(row.state, 'target_gone');
    assert.equal(row.last_error, 'program_ended');
    assert.equal(row.lease_owner, null);
    assert.equal(row.delivered_at_ms, null, 'a cancelled row was never delivered');
  }
  const untouched = eventsOf(other.db, other.programId);
  assert.equal(untouched.length, 1);
  assert.equal(untouched[0].state, 'pending');
  assert.equal(untouched[0].last_error, null);
});


test('two live watches are removed and each gets ONE program.unwatch notice, written after the sweep', async () => {
  const { db, deps, programId } = world({ watches: ['sess-w1', 'sess-w2'], pendingEvents: 1 });

  const result = await endProgram({ callerSessionId: EM, outcome: 'completed', reason: 'done' }, deps);

  assert.equal(result.released.watches_removed, 2);
  assert.equal(result.released.events_cancelled, 1);
  const live = db.prepare('SELECT COUNT(*) AS n FROM program_watches WHERE program_id = ? AND removed_at IS NULL').get(programId).n;
  assert.equal(live, 0, 'no live watch is left behind');
  const notices = db.prepare("SELECT * FROM program_events WHERE program_id = ? AND kind = 'program.unwatch' ORDER BY id ASC").all(programId);
  assert.deepEqual(notices.map((row) => row.target_ctm_session_id), ['sess-w1', 'sess-w2']);
  for (const notice of notices) {
    assert.equal(notice.state, 'pending', 'the notice is written AFTER the pending sweep, so it survives');
    assert.equal(notice.last_error, null);
    const payload = JSON.parse(notice.payload_json);
    assert.equal(payload.program_id, programId);
    assert.equal(payload.program_label, 'prog-end');
  }
});

// A watch bound to another machine
// is withdrawn through ONE program.notice routed by the row's machine, never as a local program.unwatch.
test('program end tells a REMOTE watched session through program.notice to its machine', async () => {
  const { db, deps, programId } = world({ watches: ['sess-local'] });
  deps.mutate('programWatchAdd', { programId, ctmSessionId: 'sess-remote', ownerQuote: 'see sess-remote', addedAt: T1, machineId: 'm-sib' });

  const result = await endProgram({ callerSessionId: EM, outcome: 'completed', reason: 'done' }, deps);

  assert.equal(result.released.watches_removed, 2);
  const rows = eventsOf(db, programId).filter((event) => event.kind === 'program.unwatch' || event.kind === 'program.notice');
  assert.deepEqual(rows.map((row) => [row.kind, row.target_ctm_session_id]), [['program.unwatch', 'sess-local'], ['program.notice', 'sess-remote']]);
  const payload = JSON.parse(rows[1].payload_json);
  assert.equal(payload.machineInstanceId, 'm-sib');
  assert.equal(payload.text, require('../lib/program/events').watchNoticeText('program.unwatch', { program_id: programId, program_label: 'prog-end' }));
});


test('a pending and an active grant are both revoked with result_json.revoked_by=program_end', async () => {
  const { db, store, deps, programId } = world();
  const grantArgs = {
    programId, granteeSessionId: TL, requestedBy: EM, action: 'git_push', targetJson: '{"ref":"refs/heads/main"}',
    quote: 'push it', expiresAt: '2026-11-11T00:00:00.000Z', maxUses: 1, createdAt: T1,
  };
  const pending = store.mutate('programGrantCreate', { ...grantArgs, id: 'g_pending', state: 'pending' });
  const active = store.mutate('programGrantCreate', { ...grantArgs, id: 'g_active', state: 'active' });
  const consumed = store.mutate('programGrantCreate', { ...grantArgs, id: 'g_consumed', state: 'consumed' });

  const result = await endProgram({ callerSessionId: EM, outcome: 'completed', reason: 'charter met' }, deps);

  assert.equal(result.released.grants_revoked, 2);
  for (const id of [pending.id, active.id]) {
    const row = db.prepare('SELECT state, result_json FROM program_grants WHERE id = ?').get(id);
    assert.equal(row.state, 'revoked');
    const payload = JSON.parse(row.result_json);
    assert.equal(payload.revoked_by, 'program_end');
    assert.equal(payload.reason, 'charter met');
  }
  assert.equal(db.prepare('SELECT state FROM program_grants WHERE id = ?').get(consumed.id).state, 'consumed',
    'a consumed grant was already decided and is not reopened');
});

test('a caller with no grants surface still ends the program, and REPORTS the grants it left', async () => {
  const { db, store, deps, programId } = world({ withGrants: false });
  store.mutate('programGrantCreate', {
    id: 'g_orphan', programId, granteeSessionId: TL, requestedBy: EM, action: 'git_push', targetJson: '{}',
    quote: 'go', state: 'active', expiresAt: '2026-11-11T00:00:00.000Z', createdAt: T1,
  });

  const result = await endProgram({ callerSessionId: EM, outcome: 'completed', reason: 'done' }, deps);

  assert.equal(db.prepare('SELECT state FROM programs WHERE id = ?').get(programId).state, 'ended');
  assert.equal(result.released.grants_revoked, 0);
  assert.equal(result.released.errors.length, 1);
  assert.equal(result.released.errors[0].step, 'grants_revoked');
  assert.match(result.released.errors[0].message, /1 open grant\(s\) left behind/);
});


test('every membership row goes, the stamp map drops the EM, and the same session starts a new program', async () => {
  const { db, store, deps, programId, tickets } = world({ extraLanes: 1 });
  store.mutate('programMemberUpsert', {
    ctmSessionId: TL, programId, role: 'tl', ticketId: tickets[0], joinedAt: T1,
  });
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM program_members WHERE program_id = ?').get(programId).n, 2);

  // First: an open lane is a refusal, so the lane is closed the normal way (program_lane_end) —
  // and lane_end drops no membership row, so the two rows below are the release's work, not lane_end's.
  await laneEnd({ callerSessionId: EM, ticketId: tickets[0], outcome: 'completed', reason: 'done' }, deps);
  const result = await endProgram({ callerSessionId: EM, outcome: 'completed', reason: 'done' }, deps);

  assert.equal(result.released.members_deleted, 2);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM program_members WHERE program_id = ?').get(programId).n, 0);
  assert.equal(getMember(db, EM), null);
  // The STAMP surface itself: the same query that builds the session-row payload no longer
  // finds either session, so an ended program leaves no PROGRAM badge behind on any row.
  invalidateProgramCache(db);
  assert.equal(programFieldFor(EM, { db }), null, 'the stamp query no longer stamps PROGRAM for the EM');
  assert.equal(programFieldFor(TL, { db }), null);

  const restarted = await startProgram({ callerSessionId: EM, title: 'prog-two' }, deps);
  assert.ok(restarted.program_id);
  assert.notEqual(restarted.program_id, programId, 'a NEW program id, never a revival');
  assert.equal(getMember(db, EM).programId, restarted.program_id);
  assert.equal(listLanes(db, programId).length, 1, 'history is kept (a close is a transition, not a delete)');
});


test('emTargetFor is null for an ended program — onWatchdogAlert and onRulingChanged write nothing', async () => {
  const { db, store, deps, programId, tickets } = world({ extraLanes: 1 });
  const router = createEventRouter({ store: store.mutate, db, now: () => new Date(T1), env: { CTM_WAKE_BUDGET: '0' } });
  assert.equal((await router.onWatchdogAlert({ programId, alert: { type: 'main_diverged' } })).length, 1,
    'while the program is active the EM IS addressed');

  await laneEnd({ callerSessionId: EM, ticketId: tickets[0], outcome: 'completed', reason: 'done' }, deps);
  await endProgram({ callerSessionId: EM, outcome: 'completed', reason: 'done' }, deps);
  const before = eventsOf(db, programId).length;

  assert.deepEqual(await router.onWatchdogAlert({ programId, alert: { type: 'main_diverged' } }), []);
  assert.deepEqual(await router.onRulingChanged({ programId, rulingId: 'rul_1', version: 1 }), []);
  assert.deepEqual(await router.onReport({
    programId, ticketId: null, before: { stage: 'working' }, after: { stage: 'waiting', waiting_on: { kind: 'owner' } },
  }), []);
  assert.equal(eventsOf(db, programId).length, before, 'no row was written for the ended program');
});


test('(meta): no EM-addressed producer writes a row for an ended program', async () => {
  const { db, store, deps, programId, tickets } = world({ extraLanes: 1, pendingEvents: 1 });
  const router = createEventRouter({
    store: store.mutate, db, now: () => new Date(T1), sessionAlive: () => true,
    submit: async () => ({ ok: true }),
  });
  await laneEnd({ callerSessionId: EM, ticketId: tickets[0], outcome: 'completed', reason: 'done' }, deps);
  assert.ok(getLane(db, tickets[0]).ended, 'the lane is closed, so no producer can even gate on a live lane');
  await endProgram({ callerSessionId: EM, outcome: 'completed', reason: 'done' }, deps);
  db.prepare("DELETE FROM program_events").run();

  // The producers that address an EM, driven through their real entry points.
  await router.onReport({
    programId, ticketId: tickets[0], before: { stage: 'working' }, after: { stage: 'waiting', waiting_on: { kind: 'owner' } },
  });
  await router.onRulingChanged({ programId, rulingId: 'rul_1', version: 1 });
  await router.onWatchdogAlert({ programId, alert: { type: 'main_diverged' } });
  // Escalation (lib/program/escalation.js) resolves its own EM target, so it is measured too: its ONE
  // production entry refuses an ENDED LANE before any event, and the ops map guarantees an ended program has
  // no live lane. (A direct escalateAtBoundary call with an ended lane is not a production path.)
  const escalation = await applyReportBoundary({ ticketId: tickets[0] }, {
    ...deps, router, staffingDeps: { getSetting: () => null, listModelOptions: () => [] },
  });
  assert.equal(escalation.reason, 'lane_ended');

  const rows = db.prepare('SELECT kind, target_ctm_session_id FROM program_events').all();
  assert.deepEqual(rows, [], `these producers still wrote for an ended program: ${JSON.stringify(rows)}`);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM program_events WHERE target_ctm_session_id = ?").get(EM).n, 0);
});


test('20 concurrent calls → exactly one set of writes', async () => {
  const { db, store, deps, programId } = world({ watches: ['sess-w1', 'sess-w2'], pendingEvents: 2 });
  // The production shape: every write is a PROMISE (the db-owner worker answers asynchronously).
  const ops = [];
  const promisedDeps = { ...deps, mutate: (op, args) => { ops.push(op); return Promise.resolve(store.mutate(op, args)); } };

  const results = await Promise.all(Array.from({ length: 20 }, () => (
    endProgram({ callerSessionId: EM, outcome: 'completed', reason: 'done' }, promisedDeps)
  )));

  assert.equal(results.filter((result) => result.already_ended === false).length, 1, 'exactly one caller ended it');
  assert.equal(results.filter((result) => result.already_ended === true).length, 19);
  const winner = results.find((result) => result.already_ended === false);
  assert.equal(winner.released.watches_removed, 2);
  assert.equal(winner.released.events_cancelled, 2);
  assert.equal(winner.released.members_deleted, 1);
  assert.deepEqual(winner.released.errors, []);

  const count = (op) => ops.filter((name) => name === op).length;
  assert.equal(count('programMembersDeleteByProgram'), 1, 'the members are deleted once');
  assert.equal(count('programEventsCancelPending'), 1, 'the pending sweep runs once');
  assert.equal(count('programWatchRemove'), 2, 'one remove per watch, never per caller');
  assert.equal(count('programEventEnqueue'), 2, 'one unwatch notice per watch, never per caller');
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM program_watches WHERE program_id = ? AND removed_at IS NULL').get(programId).n, 0);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM programs WHERE id = ? AND state = 'ended'").get(programId).n, 1);
});


test('the ensure-only programs.ended_json column is added to an old database and is a no-op the second time', () => {
  const db = new Database(':memory:');
  OPEN_DBS.push(db);
  // The v64 `programs` table as an OLD database has it: no ended_json (CREATE TABLE IF NOT EXISTS
  // cannot widen it, which is exactly why v66 reconciles the column by name).
  db.exec(`CREATE TABLE programs (
      id TEXT PRIMARY KEY, slug TEXT NOT NULL UNIQUE, title TEXT NOT NULL, em_ctm_session_id TEXT NOT NULL,
      charter_json TEXT NOT NULL, charter_version INTEGER NOT NULL DEFAULT 1, state TEXT NOT NULL,
      created_at TEXT NOT NULL, updated_at TEXT NOT NULL, ended_at TEXT);
    CREATE TABLE program_lanes (ticket_id TEXT PRIMARY KEY, program_id TEXT NOT NULL);
    INSERT INTO programs VALUES ('prg_old','prg_old','Old','sess-em','{}',1,'ended','a','a','a');`);
  const columns = () => db.prepare('PRAGMA table_info(programs)').all().map((column) => column.name);
  assert.equal(columns().includes('ended_json'), false, 'the old database lacks the column');

  ensureProgramPeerSchema({ getDb: () => db });
  assert.equal(columns().includes('ended_json'), true, 'the first ensure adds it');
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM programs').get().n, 1, 'and the row survived the ALTER');

  ensureProgramPeerSchema({ getDb: () => db });
  assert.equal(columns().filter((name) => name === 'ended_json').length, 1, 'the second ensure is a no-op');
});

test('POST /api/programs/mine/end answers 200 / 400 / 403 / 404 / 409 per the ops refusal map', async () => {
  const route = programsApi.OPS_ROUTES.find((row) => row.path === '/api/programs/mine/end');
  assert.ok(route, 'the exact route row is registered in OPS_ROUTES');
  assert.equal(route.method, 'POST');

  const dbModule = makeDbModule();
  const previous = process.env.CTM_TOKEN;
  process.env.CTM_TOKEN = 'the-token';
  try {
    programsApi.configure({ dbModule, grants: createGrants({ store: dbModule.programStoreMutate, db: () => dbModule.db, now: () => Date.parse(T1) }) });
    const post = async (payload) => {
      const res = responseRecorder();
      await route.handler(jsonReq(payload), res);
      return res;
    };

    // 403: a TL caller (its own program, but not the EM).
    dbModule.programStoreMutate('programMemberUpsert', { ctmSessionId: TL, programId: dbModule.programId, role: 'tl', ticketId: dbModule.ticketId, joinedAt: T1 });
    const denied = await post({ ctm_session_id: TL, outcome: 'completed', reason: 'done' });
    assert.equal(denied.status, 403);
    assert.equal(JSON.parse(denied.body).code, 'not_em');

    // 409: the lane is still open, and the body names it so the EM can end it.
    const open = await post({ ctm_session_id: EM, outcome: 'completed', reason: 'done' });
    assert.equal(open.status, 409);
    const openBody = JSON.parse(open.body);
    assert.equal(openBody.code, 'lanes_open');
    assert.deepEqual(openBody.lanes, [{ ticket_id: dbModule.ticketId, slug: 'lane-one' }]);

    // 404: a caller with no program at all.
    const stranger = await post({ ctm_session_id: 'sess-nobody', outcome: 'completed', reason: 'done' });
    assert.equal(stranger.status, 404);
    assert.equal(JSON.parse(stranger.body).code, 'not_member');

    // 400: the arguments are checked BEFORE the lanes, so a bad outcome is refused as itself.
    const badArgs = await post({ ctm_session_id: EM, outcome: 'stopped', reason: 'done' });
    assert.equal(badArgs.status, 400);
    assert.equal(JSON.parse(badArgs.body).code, 'invalid_request');
    assert.equal(dbModule.db.prepare('SELECT state FROM programs WHERE id = ?').get(dbModule.programId).state, 'active');

    // 200: after the lane ends, the same door ends the program.
    dbModule.programStoreMutate('programLaneUpdate', {
      ticketId: dbModule.ticketId, endedJson: JSON.stringify({ at: T1, by: 'em', outcome: 'completed' }), updatedAt: T1,
    });
    const ended = await post({ ctm_session_id: EM, outcome: 'completed', reason: 'all lanes done' });
    assert.equal(ended.status, 200);
    const body = JSON.parse(ended.body);
    assert.equal(body.ok, true);
    assert.equal(body.already_ended, false);
    assert.equal(dbModule.db.prepare('SELECT state FROM programs WHERE id = ?').get(dbModule.programId).state, 'ended');

    // 401: no runtime bearer, no door (the same rule every other EM door takes), and nothing written.
    const unauthRes = responseRecorder();
    await route.handler(jsonReq({ ctm_session_id: EM, outcome: 'completed', reason: 'x' }, { bearer: null }), unauthRes);
    assert.equal(unauthRes.status, 401);
  } finally {
    if (previous === undefined) delete process.env.CTM_TOKEN;
    else process.env.CTM_TOKEN = previous;
  }
});

// --- the route door's production-shaped deps --------------------------------------------------------

function responseRecorder() {
  return {
    status: 0,
    headers: null,
    body: '',
    writeHead(status, headers) { this.status = status; this.headers = headers; },
    end(body) { this.body = String(body || ''); },
  };
}

function jsonReq(payload, { bearer = 'the-token' } = {}) {
  const { Readable } = require('node:stream');
  const req = Readable.from([Buffer.from(JSON.stringify(payload))]);
  req.method = 'POST';
  req.headers = { 'content-type': 'application/json' };
  if (bearer) req.headers.authorization = `Bearer ${bearer}`;
  return req;
}

/** The db double program-board-route.test.js uses: the program tables on one in-memory handle. */
function makeDbModule() {
  const { db, store } = openStore();
  const programId = store.mutate('programCreate', {
    title: 'prog-route', emCtmSessionId: EM, charterJson: '{}', createdAt: T1,
  }).id;
  store.mutate('programMemberUpsert', { ctmSessionId: EM, programId, role: 'em', ticketId: null, joinedAt: T1 });
  const ticketId = store.mutate('programLaneCreate', {
    programId, slug: 'lane-one', title: 'Lane One', laneClass: 'implementation', whySession: 'multi_wp',
    ctmSessionId: TL, createdAt: T1,
  }).ticket_id;
  return {
    db,
    programId,
    ticketId,
    dbFor: () => db,
    getDomainDb: () => db,
    programStoreMutate: (op, args) => store.mutate(op, args),
    getSetting: (_key, def) => def,
    setSetting: () => {},
    flushWal: () => {},
  };
}
