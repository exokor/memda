'use strict';
// @test-inputs: ../lib/lead-policy-drift-relaunch.js ../lib/lead-session-policy.js ../server/parts/27-state-sync.js

// The policy-drift relaunch pass. No server, no fixture, no temp dir — the module is pure decision logic
// whose every seam is injected, so these tests pin the decision table itself and the
// two wiring contracts a copy-paste regression would break.

const path = require('node:path');
const { test } = require('node:test');
const assert = require('node:assert/strict');

const { extractFunctionSource, readLogicalSource } = require('./helpers/source-slice');

const { computePolicyDrift, policyDriftRelaunchEnabled } = require('../lib/lead-session-policy');
const {
  runLeadPolicyDriftPass,
  REASON,
  MAX_ATTEMPTS,
  IDLE_FLOOR_MS,
  RECENT_ACTIVITY,
  ACTIVITY_UNKNOWN,
} = require('../lib/lead-policy-drift-relaunch');

// ---------------------------------------------------------------- the truth table, one row each

test('row 1: an unreadable ("unknown") applied policy is never drift', () => {
  assert.deepEqual(computePolicyDrift({ applied: 'unknown', expected: { window: 600000, mcpBackgroundMs: 600000 } }),
    { drift: false, case: 'unknown-applied' });
});

test('row 2: an unrecorded policy is never drift', () => {
  assert.deepEqual(computePolicyDrift({ applied: undefined, expected: { window: 600000, mcpBackgroundMs: 600000 } }),
    { drift: false, case: 'unrecorded' });
  assert.deepEqual(computePolicyDrift({ expected: { window: 600000, mcpBackgroundMs: 600000 } }),
    { drift: false, case: 'unrecorded' });
});

test('row 3: an owner-set value is never drift', () => {
  assert.deepEqual(
    computePolicyDrift({ applied: { window: 250000, mcpBackgroundMs: 120000, source: 'owner-env' }, expected: { window: 600000, mcpBackgroundMs: 600000 } }),
    { drift: false, case: 'owner-env' });
});

test('row 4: a pre-policy process (window null) drifts as no-policy', () => {
  assert.deepEqual(
    computePolicyDrift({ applied: { window: null, mcpBackgroundMs: 600000, source: 'lead' }, expected: { window: 600000, mcpBackgroundMs: 600000 } }),
    { drift: true, case: 'no-policy' });
});

test('row 5: a stale window drifts, and is checked before the background threshold', () => {
  assert.deepEqual(
    computePolicyDrift({ applied: { window: 600000, mcpBackgroundMs: 120000, source: 'lead' }, expected: { window: 400000, mcpBackgroundMs: 600000 } }),
    { drift: true, case: 'stale-window' });
});

test('row 6: a stale MCP background threshold drifts as stale-background', () => {
  assert.deepEqual(
    computePolicyDrift({ applied: { window: 600000, mcpBackgroundMs: 120000, source: 'lead' }, expected: { window: 600000, mcpBackgroundMs: 600000 } }),
    { drift: true, case: 'stale-background' });
});

test('row 7: a matching policy does not drift', () => {
  assert.deepEqual(
    computePolicyDrift({ applied: { window: 600000, mcpBackgroundMs: 600000, source: 'lead' }, expected: { window: 600000, mcpBackgroundMs: 600000 } }),
    { drift: false, case: 'none' });
  // The lane-window flag off: both sides are null, which is a match, not a no-policy drift.
  assert.deepEqual(
    computePolicyDrift({ applied: { window: null, mcpBackgroundMs: 600000, source: 'mark' }, expected: { window: null, mcpBackgroundMs: 600000 } }),
    { drift: false, case: 'none' });
});

// ---------------------------------------------------------------- the flag

test('the relaunch is ON unless CTM_POLICY_DRIFT_RELAUNCH is the literal 0', () => {
  assert.equal(policyDriftRelaunchEnabled({}), true, 'unset defaults ON');
  assert.equal(policyDriftRelaunchEnabled({ CTM_POLICY_DRIFT_RELAUNCH: '0' }), false);
  assert.equal(policyDriftRelaunchEnabled({ CTM_POLICY_DRIFT_RELAUNCH: '1' }), true);
  assert.equal(policyDriftRelaunchEnabled({ CTM_POLICY_DRIFT_RELAUNCH: '' }), true);
});

// ---------------------------------------------------------------- the pass harness

/** A fixed clock the idle-floor tests can reason about (any large epoch ms). */
const NOW = 1_700_000_000_000;
/** The harness default: a session whose last model call was 10 minutes ago — idle under the 5-min floor. */
const IDLE_LONG_AGO = NOW - 600_000;

/** A harness whose gate/park/start verdicts are scripted per call, recording every interaction.
 * `lastActivityAt` is a function `(session) => ms|null`; the default is "idle 10 minutes", so only the
 * fix-round tests have to think about the 5-minute model-call floor. */
function harness({
  sessions = [], applied = {}, expected = {}, relaunchEnabled = false,
  gateVerdicts = [true], parkVerdicts = [true], startResults = [true],
  placeholders = {}, closedLanes = [], bundlePending = [], maxAttempts,
  lastActivityAt = () => IDLE_LONG_AGO, idleFloorMs, now = () => NOW,
} = {}) {
  const calls = { gate: [], park: [], start: [], diagnostics: [] };
  const take = (queue, fallback) => (index) => (index < queue.length ? queue[index] : queue[queue.length - 1] ?? fallback);
  const gateAt = take(gateVerdicts, true);
  const parkAt = take(parkVerdicts, true);
  const startAt = take(startResults, true);
  const closed = new Set(closedLanes);
  const pending = new Set(bundlePending);
  const ctx = {
    attempts: new Map(),
    relaunchEnabled,
    lastActivityAt,
    now,
    ...(maxAttempts === undefined ? {} : { maxAttempts }),
    ...(idleFloorMs === undefined ? {} : { idleFloorMs }),
    isWorker: (session) => session.agentRole === 'worker',
    agentOf: (session) => session.agentType,
    hasLiveProcess: (session) => !!(session.ptyProcess && session.pid),
    applied: (id) => applied[id],
    expected: (id) => expected[id],
    isClosedLane: (id) => closed.has(id),
    bundleDriftPending: (id) => pending.has(id),
    gate(session) {
      calls.gate.push(session.id);
      const verdict = gateAt(calls.gate.length - 1);
      return Promise.resolve(verdict === true ? { ok: true, protections: [] } : verdict);
    },
    park(id, opts) {
      calls.park.push({ id, opts });
      const verdict = parkAt(calls.park.length - 1);
      return Promise.resolve(verdict === true ? { ok: true } : verdict);
    },
    getSession(id) {
      return Object.prototype.hasOwnProperty.call(placeholders, id)
        ? placeholders[id]
        : { id, _restoreDeferred: true };
    },
    start(placeholder) {
      calls.start.push(placeholder.id);
      return Promise.resolve(startAt(calls.start.length - 1));
    },
    recordDiagnostic(id, kind, fields) {
      calls.diagnostics.push({ id, kind, fields });
    },
  };
  return {
    ctx,
    calls,
    sessions,
    run: () => runLeadPolicyDriftPass({ ...ctx, sessions }),
    diagnosticsOf: (kind) => calls.diagnostics.filter((row) => row.kind === kind),
  };
}

/** A live, idle, non-worker Claude lead. */
function lead(id, overrides = {}) {
  return { id, agentRole: 'lead', agentType: 'claude', ptyProcess: { pid: 4242 }, pid: 4242, ...overrides };
}

const EXPECTED_LEAD = { window: 400000, mcpBackgroundMs: 600000 };
const EXPECTED_LANE = { window: 400000, mcpBackgroundMs: 600000 };

/** S1..S9 exactly as the acceptance criteria name them: two drifted, and seven that are not candidates. */
function acSessions() {
  return {
    sessions: [
      lead('S1'), lead('S2'), lead('S3'), lead('S4', { agentRole: 'worker' }),
      lead('S5'), lead('S6'), lead('S7'), lead('S8'), lead('S9'),
    ],
    applied: {
      S1: { window: null, mcpBackgroundMs: 600000, source: 'lead' },        // pre-policy
      S2: { window: 600000, mcpBackgroundMs: 600000, source: 'mark' },      // lane that should be 400000
      S3: { window: 400000, mcpBackgroundMs: 600000, source: 'lead' },      // current
      S4: { window: null, mcpBackgroundMs: 600000, source: 'lead' },        // worker (never consulted)
      S5: 'unknown',                                                        // unreadable
      // S6 intentionally has no entry: unrecorded
      S7: { window: 250000, mcpBackgroundMs: 120000, source: 'owner-env' }, // owner-set
      S8: { window: 600000, mcpBackgroundMs: 600000, source: 'mark' },      // drifted, ended lane
      S9: { window: 600000, mcpBackgroundMs: 600000, source: 'mark' },      // drifted, bundle pass owns it
    },
    expected: {
      S1: EXPECTED_LEAD, S2: EXPECTED_LANE, S3: EXPECTED_LEAD, S4: EXPECTED_LEAD,
      S5: EXPECTED_LEAD, S6: EXPECTED_LEAD, S7: EXPECTED_LEAD, S8: EXPECTED_LANE, S9: EXPECTED_LANE,
    },
    closedLanes: ['S8'],
    bundlePending: ['S9'],
  };
}

// ---------------------------------------------------------------- detect and record, park nothing

test('with the relaunch off, exactly S1 and S2 drift, nothing is parked, and a second pass is silent', async () => {
  const h = harness({ ...acSessions(), relaunchEnabled: false });
  const summary = await h.run();

  assert.equal(REASON, 'lead-policy-drift', 'the park reason is the one the policy names');
  assert.equal(MAX_ATTEMPTS, 2);
  assert.deepEqual(summary, { checked: 8, drifted: 2, relaunched: 0, deferred: 0, skipped: 3, gaveUp: 0 });
  assert.equal(h.calls.park.length, 0, 'detection only — the relaunch switch is off');
  assert.equal(h.calls.start.length, 0);
  assert.equal(h.calls.gate.length, 0, 'the gate is not even asked when the relaunch is off');
  assert.deepEqual(h.diagnosticsOf('lead-policy-drift').map((row) => row.id), ['S1', 'S2', 'S9'],
    'S3 current, S4 worker, S5 unknown, S6 unrecorded, S7 owner-env do not drift; S9 drifts but is the bundle pass\'s to relaunch');
  assert.deepEqual(h.diagnosticsOf('lead-policy-drift').map((row) => row.fields), [
    { case: 'no-policy', applied_window: null, expected_window: 400000 },
    { case: 'stale-window', applied_window: 600000, expected_window: 400000 },
    { case: 'stale-window', applied_window: 600000, expected_window: 400000 },
  ]);
  assert.deepEqual(h.diagnosticsOf('lead-policy-drift-skipped'), [
    { id: 'S5', kind: 'lead-policy-drift-skipped', fields: { reason: 'unknown-applied' } },
    { id: 'S8', kind: 'lead-policy-drift-skipped', fields: { reason: 'ended-lane' } },
  ], 'the unreadable policy and the ended lane are each named once, and neither is relaunched');

  const before = h.calls.diagnostics.length;
  const second = await h.run();
  assert.equal(h.calls.diagnostics.length, before, 'a 30 s sweep never spams the same drift row');
  assert.deepEqual(second, summary, 'and the summary is unchanged');
});

// ---------------------------------------------------------------- the relaunch

test('with the relaunch on, S1 and S2 are parked and started; S8 and S9 never are', async () => {
  const h = harness({ ...acSessions(), relaunchEnabled: true });
  const summary = await h.run();

  assert.deepEqual(h.calls.park, [
    { id: 'S1', opts: { manual: true, relaunch: true, reason: REASON } },
    { id: 'S2', opts: { manual: true, relaunch: true, reason: REASON } },
  ]);
  assert.deepEqual(h.calls.start, ['S1', 'S2']);
  assert.deepEqual(h.diagnosticsOf('lead-policy-relaunch').map((row) => ({ id: row.id, fields: row.fields })), [
    { id: 'S1', fields: { attempt: 1, started: true } },
    { id: 'S2', fields: { attempt: 1, started: true } },
  ]);
  assert.deepEqual(summary, { checked: 8, drifted: 2, relaunched: 2, deferred: 0, skipped: 3, gaveUp: 0 });
  assert.equal(h.ctx.attempts.get('S1').count, 1);
  assert.equal(h.ctx.attempts.get('S2').count, 1);
});

test('a gate refusal defers without spending an attempt', async () => {
  const h = harness({
    ...acSessions(),
    relaunchEnabled: true,
    gateVerdicts: [true, { ok: false, protections: ['draft'] }],
  });
  const summary = await h.run();

  assert.deepEqual(h.calls.park.map((call) => call.id), ['S1'], 'a draft is never force-parked');
  assert.deepEqual(h.calls.start, ['S1']);
  assert.deepEqual(h.diagnosticsOf('lead-policy-relaunch-deferred').map((row) => ({ id: row.id, fields: row.fields })),
    [{ id: 'S2', fields: { protections: ['draft'] } }]);
  assert.equal(h.ctx.attempts.get('S2').count, 0, 'a deferral never consumes the two-attempt budget');
  assert.equal(h.ctx.attempts.get('S1').count, 1);
  assert.deepEqual(summary, { checked: 8, drifted: 2, relaunched: 1, deferred: 1, skipped: 3, gaveUp: 0 });
});

test('a refusal is recorded once per distinct protections, not once per sweep', async () => {
  const h = harness({
    ...acSessions(),
    relaunchEnabled: true,
    gateVerdicts: [{ ok: false, protections: ['draft'] }],
  });
  await h.run();
  await h.run();
  assert.equal(h.diagnosticsOf('lead-policy-relaunch-deferred').length, 2, 'one row per session, not per sweep');
  assert.equal(h.ctx.attempts.get('S1').count, 0);
});

test('a refused park defers and names its code, and is not an attempt', async () => {
  const h = harness({
    ...acSessions(),
    relaunchEnabled: true,
    parkVerdicts: [{ ok: false, code: 'session_protected' }],
  });
  await h.run();
  assert.deepEqual(h.diagnosticsOf('lead-policy-relaunch-deferred').map((row) => row.fields),
    [{ protections: ['park-refused:session_protected'] }, { protections: ['park-refused:session_protected'] }]);
  assert.equal(h.ctx.attempts.get('S1').count, 0, 'a refused park is not an attempt');
});

test('after two failed starts the third pass gives up once for the same expected window', async () => {
  const h = harness({
    sessions: [lead('S1')],
    applied: { S1: { window: null, mcpBackgroundMs: 600000, source: 'lead' } },
    expected: { S1: EXPECTED_LEAD },
    relaunchEnabled: true,
    startResults: [false, false],
  });

  const first = await h.run();
  assert.deepEqual(first, { checked: 1, drifted: 1, relaunched: 0, deferred: 1, skipped: 0, gaveUp: 0 });
  const second = await h.run();
  assert.deepEqual(second, { checked: 1, drifted: 1, relaunched: 0, deferred: 1, skipped: 0, gaveUp: 0 });
  assert.deepEqual(h.diagnosticsOf('lead-policy-relaunch').map((row) => row.fields),
    [{ attempt: 1, started: false }, { attempt: 2, started: false }], 'two attempts, one per park');
  assert.equal(h.diagnosticsOf('lead-policy-drift').length, 1, 'the drift row is once per (id, window)');

  const third = await h.run();
  assert.deepEqual(third, { checked: 1, drifted: 1, relaunched: 0, deferred: 0, skipped: 0, gaveUp: 1 });
  assert.equal(h.calls.park.length, 2, 'a third pass never parks');
  assert.deepEqual(h.diagnosticsOf('lead-policy-drift-gave-up').map((row) => row.fields), [{ attempts: MAX_ATTEMPTS }]);

  const fourth = await h.run();
  assert.deepEqual(fourth, { checked: 1, drifted: 1, relaunched: 0, deferred: 0, skipped: 0, gaveUp: 0 });
  assert.equal(h.diagnosticsOf('lead-policy-drift-gave-up').length, 1, 'the give-up row is written once');
  assert.equal(h.calls.park.length, 2);
});

test('a changed expected window resets the budget and re-records drift', async () => {
  const applied = { S1: { window: 600000, mcpBackgroundMs: 600000, source: 'lead' } };
  const expected = { S1: { window: 400000, mcpBackgroundMs: 600000 } };
  const h = harness({ sessions: [lead('S1')], applied, expected, relaunchEnabled: true, startResults: [false, false] });
  await h.run();
  await h.run();
  await h.run(); // gave up at 400000
  assert.equal(h.diagnosticsOf('lead-policy-drift-gave-up').length, 1);

  expected.S1 = { window: 250000, mcpBackgroundMs: 600000 }; // the default policy moved: fresh budget
  const fourth = await h.run();
  assert.deepEqual(fourth, { checked: 1, drifted: 1, relaunched: 0, deferred: 1, skipped: 0, gaveUp: 0 });
  assert.equal(h.diagnosticsOf('lead-policy-drift').length, 2, 'a new window is a new drift row');
  assert.equal(h.calls.park.length, 3, 'and a fresh park');
});

test('an ended lane and a bundle-pending session are never parked', async () => {
  const h = harness({ ...acSessions(), relaunchEnabled: true });
  await h.run();
  assert.equal(h.calls.park.some((call) => call.id === 'S8' || call.id === 'S9'), false);
});

// ---------------------------------------------------------------- Fix: the 5-minute rule
// A relaunch happens only when a session has made no model call for 5 minutes. The shared gate only requires
// 60 s of output quiet, so the pass applies its own floor on top of an OK gate verdict.

/** One drifted lead whose last model call was `idleMs` ago (null = nothing known). */
function idleLead(idleMs) {
  return harness({
    sessions: [lead('S1')],
    applied: { S1: { window: null, mcpBackgroundMs: 600000, source: 'lead' } },
    expected: { S1: EXPECTED_LEAD },
    relaunchEnabled: true,
    lastActivityAt: () => (idleMs === null ? null : NOW - idleMs),
  });
}

test('Fix: a session active 4 minutes ago is deferred, not parked, and spends no attempt', async () => {
  const h = idleLead(4 * 60_000);
  const summary = await h.run();

  assert.equal(h.calls.park.length, 0, 'a session active 4 minutes ago is never parked');
  assert.equal(h.calls.start.length, 0);
  assert.equal(h.calls.gate.length, 1, 'the shared gate is still asked first');
  assert.deepEqual(h.diagnosticsOf('lead-policy-relaunch-deferred').map((row) => row.fields),
    [{ protections: [RECENT_ACTIVITY] }]);
  assert.equal(RECENT_ACTIVITY, 'recent-activity-5m');
  assert.equal(h.ctx.attempts.get('S1').count, 0, 'a deferral never spends the two-attempt budget');
  assert.deepEqual(summary, { checked: 1, drifted: 1, relaunched: 0, deferred: 1, skipped: 0, gaveUp: 0 });

  // And the same deferral is recorded once, not once per 30 s sweep.
  await h.run();
  assert.equal(h.diagnosticsOf('lead-policy-relaunch-deferred').length, 1);
});

test('Fix: a session idle 6 minutes is parked and started', async () => {
  const h = idleLead(6 * 60_000);
  const summary = await h.run();

  assert.deepEqual(h.calls.park, [{ id: 'S1', opts: { manual: true, relaunch: true, reason: REASON } }]);
  assert.deepEqual(h.calls.start, ['S1']);
  assert.equal(h.diagnosticsOf('lead-policy-relaunch-deferred').length, 0);
  assert.deepEqual(summary, { checked: 1, drifted: 1, relaunched: 1, deferred: 0, skipped: 0, gaveUp: 0 });
});

test('Fix: the boundary is the 5-minute floor itself', async () => {
  const exactly = idleLead(IDLE_FLOOR_MS);
  await exactly.run();
  assert.deepEqual(exactly.calls.park.map((call) => call.id), ['S1'], 'exactly 5 min is idle enough');
  const justUnder = idleLead(IDLE_FLOOR_MS - 1);
  await justUnder.run();
  assert.equal(justUnder.calls.park.length, 0, 'one ms under the floor still defers');
  assert.equal(IDLE_FLOOR_MS, 300000);
});

test('Fix: an unknown last activity is deferred, never relaunched on ignorance', async () => {
  const h = idleLead(null);
  const summary = await h.run();

  assert.equal(h.calls.park.length, 0, 'nothing known is never a relaunch');
  assert.deepEqual(h.diagnosticsOf('lead-policy-relaunch-deferred').map((row) => row.fields),
    [{ protections: [ACTIVITY_UNKNOWN] }]);
  assert.equal(ACTIVITY_UNKNOWN, 'activity-unknown');
  assert.equal(h.ctx.attempts.get('S1').count, 0);
  assert.deepEqual(summary, { checked: 1, drifted: 1, relaunched: 0, deferred: 1, skipped: 0, gaveUp: 0 });
});

test('Fix: with no lastActivityAt seam at all the pass defers rather than park', async () => {
  const summary = await runLeadPolicyDriftPass({
    sessions: [lead('S1')],
    applied: () => ({ window: null, mcpBackgroundMs: 600000, source: 'lead' }),
    expected: () => EXPECTED_LEAD,
    relaunchEnabled: true,
    gate: async () => ({ ok: true, protections: [] }),
    park: async () => { throw new Error('park must not be called'); },
    getSession: () => ({ id: 'S1', _restoreDeferred: true }),
    start: async () => true,
    recordDiagnostic: () => {},
    attempts: new Map(),
  });
  assert.deepEqual(summary, { checked: 1, drifted: 1, relaunched: 0, deferred: 1, skipped: 0, gaveUp: 0 });
});

test('Fix: idleFloorMs is injectable and the clock comes from ctx.now()', async () => {
  const h = harness({
    sessions: [lead('S1')],
    applied: { S1: { window: null, mcpBackgroundMs: 600000, source: 'lead' } },
    expected: { S1: EXPECTED_LEAD },
    relaunchEnabled: true,
    lastActivityAt: () => NOW - 4 * 60_000,
    idleFloorMs: 3 * 60_000,
  });
  await h.run();
  assert.deepEqual(h.calls.park.map((call) => call.id), ['S1'], 'a 3-minute floor passes a 4-minute-idle session');
});

// ---------------------------------------------------------------- who is never a candidate

test('workers, non-Claude sessions and sessions with no live process are never candidates', async () => {
  const h = harness({
    sessions: [
      lead('lead-1'),
      lead('worker-1', { agentRole: 'worker' }),
      lead('codex-1', { agentType: 'codex' }),
      lead('dead-1', { ptyProcess: null }),
      lead(''),
      null,
    ],
    applied: {
      'lead-1': { window: null, mcpBackgroundMs: 600000, source: 'lead' },
      'worker-1': { window: null, mcpBackgroundMs: 600000, source: 'lead' },
      'codex-1': { window: null, mcpBackgroundMs: 600000, source: 'lead' },
      'dead-1': { window: null, mcpBackgroundMs: 600000, source: 'lead' },
    },
    expected: { 'lead-1': EXPECTED_LEAD, 'worker-1': EXPECTED_LEAD, 'codex-1': EXPECTED_LEAD, 'dead-1': EXPECTED_LEAD },
    relaunchEnabled: true,
  });
  const summary = await h.run();
  assert.deepEqual(summary, { checked: 1, drifted: 1, relaunched: 1, deferred: 0, skipped: 0, gaveUp: 0 });
  assert.deepEqual(h.calls.park.map((call) => call.id), ['lead-1']);
});

test('the placeholder preconditions gate the start, and a false start still spends an attempt', async () => {
  const notDeferred = harness({
    sessions: [lead('S1')],
    applied: { S1: { window: null, mcpBackgroundMs: 600000, source: 'lead' } },
    expected: { S1: EXPECTED_LEAD },
    relaunchEnabled: true,
    placeholders: { S1: { id: 'S1' } },
  });
  const first = await notDeferred.run();
  assert.equal(notDeferred.calls.start.length, 0, 'a session that already woke is not started again');
  assert.deepEqual(notDeferred.diagnosticsOf('lead-policy-relaunch').map((row) => row.fields), [{ attempt: 1, started: false }]);
  assert.deepEqual(first, { checked: 1, drifted: 1, relaunched: 0, deferred: 1, skipped: 0, gaveUp: 0 });

  const waking = harness({
    sessions: [lead('S1')],
    applied: { S1: { window: null, mcpBackgroundMs: 600000, source: 'lead' } },
    expected: { S1: EXPECTED_LEAD },
    relaunchEnabled: true,
    placeholders: { S1: { id: 'S1', _restoreDeferred: true, _activationStartPromise: Promise.resolve() } },
  });
  await waking.run();
  assert.equal(waking.calls.start.length, 0, 'a wake already in flight would dedupe the start');
  assert.equal(waking.ctx.attempts.get('S1').count, 1, 'the attempt still counts');
});

test('an id that leaves the session map loses its budget/dedupe entry', async () => {
  const h = harness({
    sessions: [lead('S1')],
    applied: { S1: { window: null, mcpBackgroundMs: 600000, source: 'lead' } },
    expected: { S1: EXPECTED_LEAD },
    relaunchEnabled: true,
  });
  await h.run();
  assert.equal(h.ctx.attempts.size, 1);
  h.sessions.length = 0;
  const summary = await h.run();
  assert.deepEqual(summary, { checked: 0, drifted: 0, relaunched: 0, deferred: 0, skipped: 0, gaveUp: 0 });
  assert.equal(h.ctx.attempts.size, 0, 'a closed session is never enumerated again');
});

// ---------------------------------------------------------------- the drifted lead nobody counted
//
// A lead ADOPTED at a CTM restart keeps
// the window its process was exec'd with for the rest of its life (Claude Code reads its env at
// startup), so an adopted process is exactly the population this pass exists to correct. A drifted
// window must still produce its ONE drift row even while the pass's bundle-drift step-aside holds the
// relaunch: `if (bundleDriftPending(id)) { summary.skipped += 1; continue; }` placed ABOVE the drift
// row would leave the session invisible in the census for as long as the agent-bundle pass owned its
// relaunch (that pass defers behind active-tab / recent-focus / running / background-shell
// protections and re-arms every sweep, so "owned" can last for days). The row is EVIDENCE and the
// step-aside is only about WHO performs the relaunch, so the row is written first and the bundle
// pass keeps the park.

/** An adopted process whose env carried the pre-move default. */
const ADOPTED_600000 = { window: 600000, mcpBackgroundMs: 600000, source: 'adopted-proc', at: NOW - 3_600_000 };

test('an adopted lead the bundle pass owns still gets its ONE drift row, and is not parked here', async () => {
  const h = harness({
    sessions: [lead('S1')],                 // live, non-worker, non-lane Claude lead
    applied: { S1: ADOPTED_600000 },
    expected: { S1: EXPECTED_LEAD },        // the default window moved 600000 -> 400000
    relaunchEnabled: true,
    bundlePending: ['S1'],                  // the bundle pass owns this id right now
  });
  const summary = await h.run();

  assert.deepEqual(h.diagnosticsOf('lead-policy-drift'), [
    { id: 'S1', kind: 'lead-policy-drift', fields: { case: 'stale-window', applied_window: 600000, expected_window: 400000 } },
  ], 'the drift is recorded even when this pass is not the one that relaunches');
  assert.equal(h.calls.gate.length, 0, 'the bundle pass owns the relaunch: this pass never asks the gate');
  assert.equal(h.calls.park.length, 0, 'one relaunch, not two — the bundle park carries the policy too');
  assert.equal(h.calls.start.length, 0);
  assert.deepEqual(summary, { checked: 1, drifted: 0, relaunched: 0, deferred: 0, skipped: 1, gaveUp: 0 },
    'a session this pass steps aside for is skipped: `drifted` counts what this pass will act on');

  await h.run();
  assert.equal(h.diagnosticsOf('lead-policy-drift').length, 1, 'once per (id, expected window), not once per sweep');
});

test('the same adopted lead, with no bundle relaunch pending, takes the EXISTING relaunch', async () => {
  const h = harness({
    sessions: [lead('S1')],
    applied: { S1: { window: 600000, mcpBackgroundMs: 600000, source: 'adopted-proc' } },
    expected: { S1: EXPECTED_LEAD },
    relaunchEnabled: true,
  });
  const summary = await h.run();

  assert.equal(h.diagnosticsOf('lead-policy-drift').length, 1);
  assert.deepEqual(h.calls.park, [{ id: 'S1', opts: { manual: true, relaunch: true, reason: REASON } }]);
  assert.deepEqual(h.calls.start, ['S1']);
  assert.deepEqual(summary, { checked: 1, drifted: 1, relaunched: 1, deferred: 0, skipped: 0, gaveUp: 0 });
});

test('an owner-set policy and a worker still produce no row of either kind', async () => {
  const h = harness({
    sessions: [lead('S1'), lead('S2', { agentRole: 'worker' }), lead('S3')],
    applied: {
      S1: { window: 250000, mcpBackgroundMs: 120000, source: 'owner-env' }, // set by hand, not by the drift pass
      S2: { window: 600000, mcpBackgroundMs: 600000, source: 'adopted-proc' },
      S3: 'unknown',
    },
    expected: { S1: EXPECTED_LEAD, S2: EXPECTED_LEAD, S3: EXPECTED_LEAD },
    relaunchEnabled: true,
  });
  const summary = await h.run();

  assert.deepEqual(h.diagnosticsOf('lead-policy-drift').map((row) => row.id), [],
    'owner-env never drifts, and a worker is Memda\'s to resume');
  assert.deepEqual(h.diagnosticsOf('lead-policy-drift-skipped').map((row) => row.id), ['S3'],
    'only the unreadable applied policy is countable here');
  assert.equal(h.calls.park.length, 0);
  assert.deepEqual(summary, { checked: 2, drifted: 0, relaunched: 0, deferred: 0, skipped: 1, gaveUp: 0 });
});

test('an unreadable applied policy is ONE countable skip and never a guessed window', async () => {
  const h = harness({
    sessions: [lead('S1')],
    applied: { S1: 'unknown' },             // macOS: the adopted process's env could not be read
    expected: { S1: EXPECTED_LEAD },
    relaunchEnabled: true,
  });
  const summary = await h.run();

  assert.deepEqual(h.diagnosticsOf('lead-policy-drift-skipped'), [
    { id: 'S1', kind: 'lead-policy-drift-skipped', fields: { reason: 'unknown-applied' } },
  ], 'the gap is countable, and no window is invented to compare against');
  assert.equal(h.diagnosticsOf('lead-policy-drift').length, 0, 'unknown is not drift: no row, no gate, no relaunch');
  assert.equal(h.calls.gate.length, 0);
  assert.equal(h.calls.park.length, 0);
  assert.deepEqual(summary, { checked: 1, drifted: 0, relaunched: 0, deferred: 0, skipped: 1, gaveUp: 0 });

  await h.run();
  assert.equal(h.diagnosticsOf('lead-policy-drift-skipped').length, 1, 'once per session, not once per sweep');

  // The skip is a census fact, not a relaunch decision: the flag does not silence it either.
  const off = harness({
    sessions: [lead('S1')],
    applied: { S1: 'unknown' },
    expected: { S1: EXPECTED_LEAD },
    relaunchEnabled: false,
  });
  await off.run();
  assert.deepEqual(off.diagnosticsOf('lead-policy-drift-skipped').map((row) => row.fields), [{ reason: 'unknown-applied' }]);
});

test('a session with no applied-policy record at all stays silent', async () => {
  const h = harness({
    sessions: [lead('S1')],
    applied: {},                            // never recorded (no spawn site reached it)
    expected: { S1: EXPECTED_LEAD },
    relaunchEnabled: true,
  });
  const summary = await h.run();
  assert.deepEqual(h.calls.diagnostics, [], 'unrecorded is not a gap to report: the spawn sites write the record');
  assert.deepEqual(summary, { checked: 1, drifted: 0, relaunched: 0, deferred: 0, skipped: 0, gaveUp: 0 });
});

// ---------------------------------------------------------------- error isolation

test('one throwing session never stops the pass when a reportError sink is wired', async () => {
  const h = harness({
    sessions: [lead('S1'), lead('S2')],
    applied: {
      S1: { window: null, mcpBackgroundMs: 600000, source: 'lead' },
      S2: { window: null, mcpBackgroundMs: 600000, source: 'lead' },
    },
    expected: { S1: EXPECTED_LEAD, S2: EXPECTED_LEAD },
    relaunchEnabled: true,
  });
  const reported = [];
  h.ctx.gate = (session) => {
    if (session.id === 'S1') throw new Error('gate exploded');
    return Promise.resolve({ ok: true, protections: [] });
  };
  h.ctx.reportError = (id, error) => reported.push({ id, message: error.message });
  const summary = await runLeadPolicyDriftPass({ ...h.ctx, sessions: h.sessions });

  assert.deepEqual(reported, [{ id: 'S1', message: 'gate exploded' }]);
  assert.deepEqual(summary, { checked: 2, drifted: 2, relaunched: 1, deferred: 0, skipped: 0, gaveUp: 0 });
  assert.deepEqual(h.calls.park.map((call) => call.id), ['S2']);
});

test('without a sink the error is rethrown, never swallowed', async () => {
  await assert.rejects(
    () => runLeadPolicyDriftPass({
      sessions: [lead('S1')],
      applied: () => ({ window: null, mcpBackgroundMs: 600000, source: 'lead' }),
      expected: () => EXPECTED_LEAD,
      relaunchEnabled: true,
      gate: () => { throw new Error('gate exploded'); },
      park: async () => ({ ok: true }),
      getSession: () => ({ id: 'S1', _restoreDeferred: true }),
      start: async () => true,
      recordDiagnostic: () => {},
      attempts: new Map(),
    }),
    /gate exploded/,
  );
});

// ---------------------------------------------------------------- empty input

test('an empty or missing session list is a no-op', async () => {
  const empty = { checked: 0, drifted: 0, relaunched: 0, deferred: 0, skipped: 0, gaveUp: 0 };
  assert.deepEqual(await runLeadPolicyDriftPass({ sessions: [] }), empty);
  assert.deepEqual(await runLeadPolicyDriftPass({}), empty);
  assert.deepEqual(await runLeadPolicyDriftPass(), empty);
});

// ---------------------------------------------------------------- the wiring (source-pinned)

const PART_PATH = path.join(__dirname, '..', 'server', 'parts', '27-state-sync.js');
const partSource = readLogicalSource(PART_PATH);
const fnOf = (name) => extractFunctionSource(partSource, name, { sourcePath: PART_PATH }).text;

test('wiring: _runLifecycleSweep fires the policy pass, throttled to 5 minutes', () => {
  const sweep = fnOf('_runLifecycleSweep');
  assert.ok(sweep.includes("void _reconcileLeadPolicyDrift({ trigger: 'sweep' })"), 'fire-and-forget, with the sweep trigger');
  assert.ok(sweep.includes('S._leadPolicyDriftLastAt'), 'and at most once every 5 minutes');
});

test('wiring: the policy pass asks the SAME shared gate helper — there is no second gate', () => {
  const pass = fnOf('_runLeadPolicyDriftPass');
  assert.ok(pass.includes('_relaunchGateFor(session, Date.now())'), 'the policy pass uses the shared gate');
  assert.equal(/S\.evaluateDriftRelaunch\(/.test(pass), false, 'the gate body is not inlined in the policy pass');
  const gate = fnOf('_relaunchGateFor');
  assert.equal((gate.match(/S\.evaluateDriftRelaunch\(/g) || []).length, 1, 'exactly one gate body exists');
});

test('wiring: the reconciler is single-flight and reports through the error sink', () => {
  const reconciler = fnOf('_reconcileLeadPolicyDrift');
  assert.ok(reconciler.includes("S.errorSink.report('lead-policy-drift'"), 'a failed pass is reported, never unhandled');
  assert.ok(reconciler.includes('_leadPolicyDriftPromise'), 'single-flight, like _reconcileAgentBundleDrift');
  assert.ok(reconciler.includes('finally('), 'the in-flight promise is cleared');
});

// ------------------------------------------------- the stop-compact reader set's pool (source-pinned)

test('wiring: the stop-compact sweep reaches the read pool through the owning module, never bare S', () => {
  const sweep = fnOf('_maybeRunStopCompactSweep');
  // server/state.js is an empty Object.create(null) — nothing ever assigns the read-pool op onto it
  // (server/init/14.js:842 assigns it into the sessions-API config object instead), so a bare-S read
  // silently resolved to undefined. The op must come from 06-run-ctm, as every sibling caller does.
  assert.equal(/S\._runReadPoolOp/.test(sweep), false, 'no bare server-state read-pool property');
  assert.ok(sweep.includes("require('./06-run-ctm')._runReadPoolOp"), 'the owning module supplies the op');
});
