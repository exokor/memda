'use strict';

// The EM-owed-wait predicate.
// Every fixture here is SYNTHETIC: invented slugs, session ids and report text. No real session,
// report or transcript is used (rul_0123abcd0123abcd).

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  emOwedWait, emOwedWaitAddressed, emOwedStageChange, emOwedWaitSince, emOwedWaitEnabled, EM_OWED_DUE_MS,
} = require('../lib/program/em-owed-wait');

const LANE = { ticketId: 'tk-lane-alpha', ctmSessionId: 'sess-lane-alpha', slug: 'lane-alpha' };

/** A synthetic newest-first report list built from [{state, waitingOn, at}] */
function reports(list) {
  return list.map((r, i) => ({
    id: 100 - i, ticketId: LANE.ticketId, ctmSessionId: LANE.ctmSessionId,
    state: r.state, summary: r.summary === undefined ? `synthetic report ${i}` : r.summary,
    waitingOn: r.waitingOn === undefined ? null : r.waitingOn, at: r.at || `2026-01-01T00:0${i}:00.000Z`,
  }));
}

test('an external wait is EM-owed', () => {
  const rows = reports([{ state: 'waiting', waitingOn: { kind: 'external', url: 'https://example.invalid/x', check: 'example-box-1 resumed' }, at: '2026-01-01T00:00:00.000Z' }]);
  const wait = emOwedWait(LANE, rows, {});
  assert.equal(wait.kind, 'external');
  assert.deepEqual(wait.waiting_on, { kind: 'external', url: 'https://example.invalid/x', check: 'example-box-1 resumed' });
  assert.equal(wait.since, '2026-01-01T00:00:00.000Z');
});

test('a worker wait is owed only when the lane does NOT own the worker', () => {
  const rows = reports([{ state: 'waiting', waitingOn: { kind: 'worker', ctm_session_id: 'sess-worker-1' } }]);
  // foreign parent
  assert.equal(emOwedWait(LANE, rows, { workerParentOf: () => 'sess-someone-else' }).kind, 'worker');
  // own parent -> not owed
  assert.equal(emOwedWait(LANE, rows, { workerParentOf: () => LANE.ctmSessionId }), null);
  // unknown worker (no row / no parent) -> owed: CTM cannot prove the lane owns it
  assert.equal(emOwedWait(LANE, rows, { workerParentOf: () => null }).kind, 'worker');
  // no reader at all -> owed (same "cannot prove" reading)
  assert.equal(emOwedWait(LANE, rows, {}).kind, 'worker');
});

test('landing_job / lane / timer / owner waits are NOT EM-owed', () => {
  for (const waitingOn of [
    { kind: 'landing_job', id: 'job-1' },
    { kind: 'lane', ticket_id: 'tk-other' },
    { kind: 'timer', until: '2026-01-01T01:00:00.000Z' },
    { kind: 'owner', question: 'ship it?' },
  ]) {
    assert.equal(emOwedWait(LANE, reports([{ state: 'waiting', waitingOn }]), {}), null,
      `${waitingOn.kind} must not be EM-owed`);
  }
});

test('since is the EARLIEST report of the newest unbroken same-kind waiting run', () => {
  const rows = reports([
    { state: 'waiting', waitingOn: { kind: 'external', url: 'u', check: 'c' }, at: '2026-01-01T00:03:00.000Z' },
    { state: 'waiting', waitingOn: { kind: 'external', url: 'u', check: 'c' }, at: '2026-01-01T00:02:00.000Z' },
    { state: 'waiting', waitingOn: { kind: 'external', url: 'u', check: 'c' }, at: '2026-01-01T00:01:00.000Z' },
    { state: 'progress', waitingOn: null, at: '2026-01-01T00:00:00.000Z' },
  ]);
  assert.equal(emOwedWait(LANE, rows, {}).since, '2026-01-01T00:01:00.000Z');
  // a different-kind waiting report ends the run: the newer run stamps from there
  const mixed = reports([
    { state: 'waiting', waitingOn: { kind: 'external', url: 'u', check: 'c' }, at: '2026-01-01T00:03:00.000Z' },
    { state: 'waiting', waitingOn: { kind: 'em', question_id: 'q-1' }, at: '2026-01-01T00:02:00.000Z' },
    { state: 'waiting', waitingOn: { kind: 'external', url: 'u', check: 'c' }, at: '2026-01-01T00:01:00.000Z' },
  ]);
  assert.equal(emOwedWait(LANE, mixed, {}).since, '2026-01-01T00:03:00.000Z');
});

test('a lane.message at/after since addresses the wait', () => {
  const wait = emOwedWait(LANE, reports([{ state: 'waiting', waitingOn: { kind: 'external', url: 'u', check: 'c' }, at: '2026-01-01T00:00:00.000Z' }]), {});
  assert.equal(emOwedWaitAddressed(LANE, wait, { laneMessageSince: () => true }), true);
  assert.equal(emOwedWaitAddressed(LANE, wait, { laneMessageSince: () => false }), false);
});

test('a settled question addresses an em wait (and only an em wait)', () => {
  const emWait = emOwedWait(LANE, reports([{ state: 'waiting', waitingOn: { kind: 'em', question_id: 'q-7' } }]), {});
  assert.equal(emOwedWaitAddressed(LANE, emWait, { questionSettled: () => true }), true);
  assert.equal(emOwedWaitAddressed(LANE, emWait, { questionSettled: () => false }), false);
  // an em wait is not addressed by a lane message reader alone
  assert.equal(emOwedWaitAddressed(LANE, emWait, { laneMessageSince: () => false }), false);
});

test('UNLISTED 1: the newest report must be `waiting` — a newer progress report ends the wait', () => {
  const rows = reports([
    { state: 'progress', at: '2026-01-01T00:05:00.000Z' },
    { state: 'waiting', waitingOn: { kind: 'external', url: 'u', check: 'c' }, at: '2026-01-01T00:00:00.000Z' },
  ]);
  assert.equal(emOwedWait(LANE, rows, {}), null);
  assert.equal(emOwedWait(LANE, [], {}), null);
  assert.equal(emOwedWait(null, rows, {}), null);
});

test('UNLISTED 2: an unrecognized waiting kind is not EM-owed, and a malformed waiting_on never throws', () => {
  assert.equal(emOwedWait(LANE, reports([{ state: 'waiting', waitingOn: { kind: 'nonsense' } }]), {}), null);
  assert.equal(emOwedWait(LANE, reports([{ state: 'waiting', waitingOn: null }]), {}), null);
  assert.equal(emOwedWait(LANE, reports([{ state: 'waiting' }]), {}), null);
});

test('UNLISTED 3: emOwedWaitSince is the 5-minute due test', () => {
  const wait = { since: '2026-01-01T00:00:00.000Z' };
  assert.equal(emOwedWaitSince(wait, Date.parse('2026-01-01T00:04:59.000Z')), null);
  assert.equal(emOwedWaitSince(wait, Date.parse('2026-01-01T00:05:00.000Z')), '2026-01-01T00:00:00.000Z');
  assert.equal(emOwedWaitSince({ since: null }, 0), null);
  assert.equal(EM_OWED_DUE_MS, 5 * 60e3);
});

test('helper: emOwedStageChange fires at a transition and never for a same-kind re-report', () => {
  const rows = reports([{ state: 'waiting', waitingOn: { kind: 'external', url: 'u', check: 'c' }, at: '2026-01-01T00:00:00.000Z' }]);
  const changed = emOwedStageChange({ before: { stage: 'working' }, after: { stage: 'waiting' }, lane: LANE, reports: rows, env: {} });
  assert.equal(changed.reason, 'em_owed/external');
  assert.deepEqual(changed.em_owed, { kind: 'external', since: '2026-01-01T00:00:00.000Z' });
  // previous stage was a waiting of the SAME kind -> no transition
  assert.equal(emOwedStageChange({ before: { stage: 'waiting', waiting_on: { kind: 'external' } }, after: { stage: 'waiting' }, lane: LANE, reports: rows, env: {} }), null);
  // a FOREIGN worker wait is a new transition
  const workerRows = reports([{ state: 'waiting', waitingOn: { kind: 'worker', ctm_session_id: 'sess-w' }, at: '2026-01-01T00:00:00.000Z' }]);
  assert.equal(emOwedStageChange({ before: { stage: 'working' }, after: { stage: 'waiting' }, lane: LANE, reports: workerRows, workerParentOf: () => 'sess-other', env: {} }).reason, 'em_owed/worker');
  // not a waiting stage at all
  assert.equal(emOwedStageChange({ before: { stage: 'working' }, after: { stage: 'working' }, lane: LANE, reports: rows, env: {} }), null);
});

test("no-double-wake: a `em` wait produces NO em_owed change (lane.question already pushes it)", () => {
  // A report that files a blocking question is pushed to the EM by `routeLaneQuestion`
  // (lib/api/programs/parts/02-handle-post.js) — its comment pins "no double wake". So the em_owed
  // producer must stay silent for kind 'em', whatever the previous stage was.
  const emRows = reports([{ state: 'waiting', waitingOn: { kind: 'em', question_id: 'q-1' }, at: '2026-01-01T00:00:00.000Z' }]);
  assert.equal(emOwedWait(LANE, emRows, {}).kind, 'em', 'the predicate still reads the wait (the Stop list and the ledger need it)');
  assert.equal(emOwedStageChange({ before: { stage: 'working' }, after: { stage: 'waiting' }, lane: LANE, reports: emRows, env: {} }), null);
  assert.equal(emOwedStageChange({ before: { stage: 'waiting', waiting_on: { kind: 'external' } }, after: { stage: 'waiting' }, lane: LANE, reports: emRows, env: {} }), null);
});

test('the switch is ON in source and OFF only for the exact string 0', () => {
  assert.equal(emOwedWaitEnabled({}), true);
  assert.equal(emOwedWaitEnabled({ CTM_PROGRAM_EM_OWED_WAIT: '1' }), true);
  assert.equal(emOwedWaitEnabled({ CTM_PROGRAM_EM_OWED_WAIT: '0' }), false);
  const rows = reports([{ state: 'waiting', waitingOn: { kind: 'external', url: 'u', check: 'c' } }]);
  assert.equal(emOwedStageChange({ before: { stage: 'working' }, after: { stage: 'waiting' }, lane: LANE, reports: rows, env: { CTM_PROGRAM_EM_OWED_WAIT: '0' } }), null);
});

// --- A `ready` lane is EM-owed until the EM reviews it ---------------------------
// Every fixture here is SYNTHETIC: invented slugs, session ids and report text (rul_0123abcd0123abcd).

test('the newest report `ready` is EM-owed with kind `ready`, since = that report\'s time', () => {
  const rows = reports([
    { state: 'ready', at: '2026-01-01T00:07:00.000Z', summary: 'synthetic hand-in: tip is on main' },
    { state: 'progress', at: '2026-01-01T00:00:00.000Z' },
  ]);
  const wait = emOwedWait(LANE, rows, {});
  assert.equal(wait.kind, 'ready');
  assert.equal(wait.since, '2026-01-01T00:07:00.000Z', 'ages from the ready report itself');
  assert.equal(wait.waiting_on, null, 'a ready lane waits on no named thing');
  assert.equal(wait.summary, 'synthetic hand-in: tip is on main');
});

test('an EM lane.message at/after the ready report addresses it (the same rule as the wait case)', () => {
  const rows = reports([{ state: 'ready', at: '2026-01-01T00:07:00.000Z' }]);
  const wait = emOwedWait(LANE, rows, {});
  const sinceMs = Date.parse('2026-01-01T00:07:00.000Z');
  // A message AT/AFTER the ready report addresses it; one strictly before does not.
  assert.equal(emOwedWaitAddressed(LANE, wait, { laneMessageSince: (id, ms) => id === LANE.ctmSessionId && ms >= sinceMs }), true);
  assert.equal(emOwedWaitAddressed(LANE, wait, { laneMessageSince: () => false }), false);
  // The `em`-only question reader never addresses a ready wait.
  assert.equal(emOwedWaitAddressed(LANE, wait, { questionSettled: () => true }), false);
});

test('an ENDED lane is not owed; a newer non-ready report ends the ready item', () => {
  const rows = reports([{ state: 'ready', at: '2026-01-01T00:07:00.000Z' }]);
  assert.equal(emOwedWait({ ...LANE, ended: true }, rows, {}), null, 'the EM ended the lane — nothing is owed');
  assert.equal(emOwedWait({ ...LANE, ended: false }, rows, {}).kind, 'ready', 'a live lane is owed');
  // A newer report (progress) after the ready: the ready is no longer the newest, so there is no item.
  const superseded = reports([
    { state: 'progress', at: '2026-01-01T00:08:00.000Z' },
    { state: 'ready', at: '2026-01-01T00:07:00.000Z' },
  ]);
  assert.equal(emOwedWait(LANE, superseded, {}), null);
});

test('emOwedStageChange for a transition into person/review returns null (no extra row)', () => {
  const rows = reports([{ state: 'ready', at: '2026-01-01T00:07:00.000Z' }]);
  // The `ready` report's own `lane.stage:person/review` is already a push (events-render#stageChangeEvent),
  // so the em_owed producer must stay silent — a second `em_owed/ready` row would double-wake the EM.
  assert.equal(emOwedStageChange({ before: { stage: 'working' }, after: { stage: 'person', action: 'review' }, lane: LANE, reports: rows, env: {} }), null);
  // Even asked with a `waiting` `after` while the newest report is `ready`, the producer stays silent.
  assert.equal(emOwedStageChange({ before: { stage: 'working' }, after: { stage: 'waiting' }, lane: LANE, reports: rows, env: {} }), null);
  // But the predicate itself still reads the ready (the Stop list and any reader need it).
  assert.equal(emOwedWait(LANE, rows, {}).kind, 'ready');
});
