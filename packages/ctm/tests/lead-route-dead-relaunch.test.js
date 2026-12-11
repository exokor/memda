'use strict';
// @test-inputs: ../lib/lead-route-dead-relaunch.js

// the dead-lead relaunch pass. No server, no fixture, no temp dir — the module is pure decision logic
// whose every seam is injected, so these tests pin the decision table itself.

const path = require('node:path');
const { test } = require('node:test');
const assert = require('node:assert/strict');

const { extractFunctionSource, readLogicalSource } = require('./helpers/source-slice');

const {
  runLeadRouteDeadRelaunchPass,
  REASON,
  MAX_ATTEMPTS,
} = require('../lib/lead-route-dead-relaunch');

/** A harness whose gate/park/start verdicts are scripted per call, recording every interaction. */
function harness({ sessions = [], gateVerdicts = [true], parkVerdicts = [true], startResults = [true], placeholders = {}, maxAttempts } = {}) {
  const calls = { gate: [], park: [], start: [], diagnostics: [] };
  const take = (queue, fallback) => (index) => (index < queue.length ? queue[index] : queue[queue.length - 1] ?? fallback);
  const gateAt = take(gateVerdicts, true);
  const parkAt = take(parkVerdicts, true);
  const startAt = take(startResults, true);
  const ctx = {
    attempts: new Map(),
    ...(maxAttempts === undefined ? {} : { maxAttempts }),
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
    run: () => runLeadRouteDeadRelaunchPass({ ...ctx, sessions }),
    diagnosticsOf: (kind) => calls.diagnostics.filter((row) => row.kind === kind),
  };
}

/** The one shape the rule flags: a live, idle, non-worker Claude lead with a refused proxy owner. */
function flaggedLead(overrides = {}) {
  return {
    id: 'lead-1',
    agentRole: 'lead',
    ptyProcess: { pid: 4242 },
    _leadRouteAdoptFailed: { at: 1, stage: 'proxy', reason: 'admin_rejected', cause: 'lead_token_revoked' },
    ...overrides,
  };
}

// The happy path

test('a flagged idle session is parked once with the relaunch reason and started once', async () => {
  const h = harness({ sessions: [flaggedLead()], placeholders: { 'lead-1': { id: 'lead-1', _restoreDeferred: true } } });
  const summary = await h.run();

  assert.deepEqual(h.calls.park, [{ id: 'lead-1', opts: { manual: true, relaunch: true, reason: REASON } }]);
  assert.equal(REASON, 'lead-route-adopt-failed', 'the park reason is the expected one');
  assert.deepEqual(h.calls.start, ['lead-1'], 'started exactly once');
  assert.deepEqual(h.diagnosticsOf('lead-route-relaunch').map((row) => row.fields), [{ attempt: 1, started: true }]);
  assert.equal(h.diagnosticsOf('lead-route-relaunch-deferred').length, 0);
  assert.equal(h.diagnosticsOf('lead-route-relaunch-gave-up').length, 0);
  assert.deepEqual(summary, { checked: 1, relaunched: 1, deferred: 0, gaveUp: 0 });
  assert.deepEqual(h.ctx.attempts.get('lead-1'), { count: 1, gaveUp: false }, 'one attempt spent');
});

test('the fresh session object the relaunch published carries no flag, so it is never a candidate again', async () => {
  const h = harness({ sessions: [flaggedLead()] });
  await h.run();
  // The relaunch replaced the session object: same id, no flag — a new process, a new owner.
  h.sessions.length = 0;
  h.sessions.push({ id: 'lead-1', agentRole: 'lead', ptyProcess: { pid: 4242 } });
  const summary = await h.run();
  assert.deepEqual(summary, { checked: 0, relaunched: 0, deferred: 0, gaveUp: 0 });
  assert.equal(h.calls.park.length, 1, 'no second park');
  assert.deepEqual(h.ctx.attempts.get('lead-1'), { count: 1, gaveUp: false }, 'the id is still live, so its entry stays');
});

test('an id that leaves the session map loses its attempt entry', async () => {
  const h = harness({ sessions: [flaggedLead()], startResults: [false] });
  await h.run();
  assert.equal(h.ctx.attempts.get('lead-1').count, 1);
  h.sessions.length = 0; // the session closed (or its success replaced the id entirely)
  const summary = await h.run();
  assert.deepEqual(summary, { checked: 0, relaunched: 0, deferred: 0, gaveUp: 0 });
  assert.equal(h.ctx.attempts.size, 0, 'a closed session is never enumerated again');
});

// A gate refusal defers

test('a flagged session with a draft is not parked; the deferral carries the protection', async () => {
  const h = harness({ sessions: [flaggedLead()], gateVerdicts: [{ ok: false, protections: ['draft'] }] });
  const summary = await h.run();

  assert.equal(h.calls.park.length, 0, 'a draft is never force-parked');
  assert.equal(h.calls.start.length, 0);
  assert.deepEqual(h.diagnosticsOf('lead-route-relaunch-deferred').map((row) => row.fields), [{ protections: ['draft'] }]);
  assert.equal(h.diagnosticsOf('lead-route-relaunch').length, 0, 'no relaunch row');
  assert.deepEqual(summary, { checked: 1, relaunched: 0, deferred: 1, gaveUp: 0 });
  assert.equal(h.ctx.attempts.size, 0, 'a deferral never consumes the two-attempt budget');
});

test('a refused park is a deferral too, named by its code — and no attempt is counted', async () => {
  const h = harness({ sessions: [flaggedLead()], parkVerdicts: [{ ok: false, code: 'session_protected' }] });
  const summary = await h.run();

  assert.equal(h.calls.start.length, 0);
  assert.deepEqual(h.diagnosticsOf('lead-route-relaunch-deferred').map((row) => row.fields),
    [{ protections: ['park-refused:session_protected'] }]);
  assert.deepEqual(summary, { checked: 1, relaunched: 0, deferred: 1, gaveUp: 0 });
  assert.equal(h.ctx.attempts.size, 0, 'a refused park is not an attempt');
});

test('a park refusal with no code is still named', async () => {
  const h = harness({ sessions: [flaggedLead()], parkVerdicts: [{ ok: false }] });
  await h.run();
  assert.deepEqual(h.diagnosticsOf('lead-route-relaunch-deferred').map((row) => row.fields),
    [{ protections: ['park-refused:unknown'] }]);
});

// The attempt budget

test('after two failed starts the third pass gives up once and parks nothing; the fourth is silent', async () => {
  const h = harness({ sessions: [flaggedLead()], startResults: [false, false] });

  const first = await h.run();
  assert.deepEqual(first, { checked: 1, relaunched: 0, deferred: 1, gaveUp: 0 });
  const second = await h.run();
  assert.deepEqual(second, { checked: 1, relaunched: 0, deferred: 1, gaveUp: 0 });
  assert.deepEqual(h.diagnosticsOf('lead-route-relaunch').map((row) => row.fields),
    [{ attempt: 1, started: false }, { attempt: 2, started: false }], 'two attempts, one per park');

  const third = await h.run();
  assert.deepEqual(third, { checked: 1, relaunched: 0, deferred: 0, gaveUp: 1 });
  assert.equal(h.calls.park.length, 2, 'a third pass never parks');
  assert.deepEqual(h.diagnosticsOf('lead-route-relaunch-gave-up').map((row) => row.fields), [{ attempts: MAX_ATTEMPTS }]);
  assert.equal(MAX_ATTEMPTS, 2);
  assert.equal(h.sessions[0]._leadRouteAdoptFailed !== undefined, true, 'the flag is kept; only a real relaunch clears it');

  const fourth = await h.run();
  assert.deepEqual(fourth, { checked: 1, relaunched: 0, deferred: 0, gaveUp: 0 }, 'the give-up row is written once');
  assert.equal(h.diagnosticsOf('lead-route-relaunch-gave-up').length, 1);
  assert.equal(h.calls.park.length, 2);
  assert.equal(h.calls.start.length, 2);
});

test('maxAttempts is injectable', async () => {
  const h = harness({ sessions: [flaggedLead()], startResults: [true], maxAttempts: 1 });
  await h.run();
  const second = await h.run();
  assert.deepEqual(second, { checked: 1, relaunched: 0, deferred: 0, gaveUp: 1 });
  assert.deepEqual(h.diagnosticsOf('lead-route-relaunch-gave-up').map((row) => row.fields), [{ attempts: 1 }]);
});

test('a seeded numeric entry counts against the budget', async () => {
  const h = harness({ sessions: [flaggedLead()], startResults: [true] });
  h.ctx.attempts.set('lead-1', 2);
  const summary = await h.run();
  assert.deepEqual(summary, { checked: 1, relaunched: 0, deferred: 0, gaveUp: 1 });
  assert.equal(h.calls.park.length, 0);
});

// Who is never a candidate

test('unflagged sessions, workers and sessions without a pty process are never parked', async () => {
  const h = harness({
    sessions: [
      { id: 'plain', agentRole: 'lead', ptyProcess: { pid: 1 } },
      flaggedLead({ id: 'worker-1', agentRole: 'worker' }),
      flaggedLead({ id: 'deferred-1', ptyProcess: null }),
      flaggedLead({ id: 'lead-2' }),
    ],
    placeholders: { 'lead-2': { id: 'lead-2', _restoreDeferred: true } },
  });
  const summary = await h.run();

  assert.deepEqual(h.calls.park.map((call) => call.id), ['lead-2']);
  assert.deepEqual(h.calls.gate, ['lead-2'], 'the gate is not even asked about a non-candidate');
  assert.deepEqual(summary, { checked: 1, relaunched: 1, deferred: 0, gaveUp: 0 });
  assert.deepEqual(h.diagnosticsOf('lead-route-relaunch').map((row) => row.id), ['lead-2']);
});

test('no id, no candidate', async () => {
  const h = harness({ sessions: [flaggedLead({ id: '' }), null] });
  const summary = await h.run();
  assert.deepEqual(summary, { checked: 0, relaunched: 0, deferred: 0, gaveUp: 0 });
  assert.equal(h.calls.gate.length, 0);
});

// ---------------------------------------------------------------- the start preconditions

test('a placeholder that is not deferred (or already waking) is not started, but the attempt counts', async () => {
  const notDeferred = harness({ sessions: [flaggedLead()], placeholders: { 'lead-1': { id: 'lead-1' } } });
  const first = await notDeferred.run();
  assert.equal(notDeferred.calls.start.length, 0, 'a session that already woke is not started again');
  assert.deepEqual(notDeferred.diagnosticsOf('lead-route-relaunch').map((row) => row.fields), [{ attempt: 1, started: false }]);
  assert.deepEqual(first, { checked: 1, relaunched: 0, deferred: 1, gaveUp: 0 });

  const waking = harness({ sessions: [flaggedLead()], placeholders: { 'lead-1': { id: 'lead-1', _restoreDeferred: true, _activationStartPromise: Promise.resolve() } } });
  await waking.run();
  assert.equal(waking.calls.start.length, 0, 'a wake already in flight would dedupe the start');
  assert.equal(waking.ctx.attempts.get('lead-1').count, 1, 'the attempt still counts');
});

// ---------------------------------------------------------------- error isolation

test('one throwing session never stops the pass when a reportError sink is wired', async () => {
  const h = harness({ sessions: [flaggedLead(), flaggedLead({ id: 'lead-2' })] });
  const reported = [];
  h.ctx.gate = (session) => {
    if (session.id === 'lead-1') throw new Error('gate exploded');
    return Promise.resolve({ ok: true, protections: [] });
  };
  h.ctx.reportError = (id, error) => reported.push({ id, message: error.message });
  const summary = await runLeadRouteDeadRelaunchPass({ ...h.ctx, sessions: h.sessions });

  assert.deepEqual(reported, [{ id: 'lead-1', message: 'gate exploded' }]);
  assert.deepEqual(summary, { checked: 2, relaunched: 1, deferred: 0, gaveUp: 0 });
  assert.deepEqual(h.calls.park.map((call) => call.id), ['lead-2']);
});

test('without a sink the error is rethrown, never swallowed', async () => {
  await assert.rejects(
    () => runLeadRouteDeadRelaunchPass({
      sessions: [flaggedLead()],
      gate: () => { throw new Error('gate exploded'); },
      park: async () => ({ ok: true }),
      getSession: () => ({ id: 'lead-1', _restoreDeferred: true }),
      start: async () => true,
      recordDiagnostic: () => {},
      attempts: new Map(),
    }),
    /gate exploded/,
  );
});

// ---------------------------------------------------------------- empty input

test('an empty or missing session list is a no-op', async () => {
  assert.deepEqual(await runLeadRouteDeadRelaunchPass({ sessions: [] }), { checked: 0, relaunched: 0, deferred: 0, gaveUp: 0 });
  assert.deepEqual(await runLeadRouteDeadRelaunchPass({}), { checked: 0, relaunched: 0, deferred: 0, gaveUp: 0 });
  assert.deepEqual(await runLeadRouteDeadRelaunchPass(), { checked: 0, relaunched: 0, deferred: 0, gaveUp: 0 });
});

// ---------------------------------------------------------------- `only` + `onOutcome` (the EM's door)

test('only: the pass works exactly one session and leaves the rest of the list alone', async () => {
  const h = harness({
    sessions: [flaggedLead({ id: 'lead-1' }), flaggedLead({ id: 'lead-2' })],
    placeholders: { 'lead-1': { id: 'lead-1', _restoreDeferred: true }, 'lead-2': { id: 'lead-2', _restoreDeferred: true } },
  });
  const summary = await runLeadRouteDeadRelaunchPass({ ...h.ctx, sessions: h.sessions, only: 'lead-2' });

  assert.deepEqual(h.calls.gate, ['lead-2'], 'only the named session is even gated');
  assert.deepEqual(h.calls.park.map((call) => call.id), ['lead-2']);
  assert.deepEqual(summary, { checked: 1, relaunched: 1, deferred: 0, gaveUp: 0 });
});

test('onOutcome: the per-session sink fires once with the ONE session verdict', async () => {
  const h = harness({ sessions: [flaggedLead()] });
  const outcomes = [];
  await runLeadRouteDeadRelaunchPass({ ...h.ctx, sessions: h.sessions, onOutcome: (id, outcome) => outcomes.push([id, outcome]) });
  assert.deepEqual(outcomes, [['lead-1', { outcome: 'relaunched', started: true }]]);
});

test('onOutcome: a gate deferral reports its protections, and a throwing sink never stops the pass', async () => {
  const deferred = harness({ sessions: [flaggedLead()], gateVerdicts: [{ ok: false, protections: ['draft'] }] });
  const outcomes = [];
  await runLeadRouteDeadRelaunchPass({ ...deferred.ctx, sessions: deferred.sessions, onOutcome: (id, outcome) => outcomes.push([id, outcome]) });
  assert.deepEqual(outcomes, [['lead-1', { outcome: 'deferred', protections: ['draft'] }]]);

  const throwing = harness({ sessions: [flaggedLead()] });
  const summary = await runLeadRouteDeadRelaunchPass({
    ...throwing.ctx, sessions: throwing.sessions, onOutcome: () => { throw new Error('sink exploded'); },
  });
  assert.deepEqual(summary, { checked: 1, relaunched: 1, deferred: 0, gaveUp: 0 }, 'a faulty sink is never the pass\'s problem');
});

// ---------------------------------------------------------------- the wiring (source-pinned)

// No server harness drives the pass (the reconciler is single-flight module state, not a boot seam), so
// pin the two contracts a copy-paste regression would break: ONE gate helper both passes ask, and one
// call site in the sweep guarded by the flag.
const PART_PATH = path.join(__dirname, '..', 'server', 'parts', '27-state-sync.js');
const partSource = readLogicalSource(PART_PATH);
const fnOf = (name) => extractFunctionSource(partSource, name, { sourcePath: PART_PATH }).text;

test('wiring: the drift pass and the dead-lead pass ask the SAME gate helper', () => {
  const drift = fnOf('_runAgentBundleDriftPass');
  const dead = fnOf('_runLeadRouteDeadRelaunchPass');
  assert.ok(drift.includes('_relaunchGateFor(session, now)'), 'the drift pass uses the shared gate');
  assert.ok(dead.includes('_relaunchGateFor(session, Date.now())'), 'the dead-lead pass uses the same one');
  assert.equal(/S\.evaluateDriftRelaunch\(/.test(drift), false, 'the gate body is not inlined in the drift pass');
  assert.equal(/S\.evaluateDriftRelaunch\(/.test(dead), false, 'and not copied into the new pass');
  const gate = fnOf('_relaunchGateFor');
  assert.equal((gate.match(/S\.evaluateDriftRelaunch\(/g) || []).length, 1, 'exactly one gate body exists');
  assert.ok(gate.includes('readComposerDraft'), 'the composer read moved with the gate, not left behind');
});

test('wiring: the sweep fires the pass only when a session is flagged, and never awaits it', () => {
  const sweep = fnOf('_runLifecycleSweep');
  assert.ok(sweep.includes('_leadRouteAdoptFailed'), 'the flag is the trigger');
  assert.ok(sweep.includes("void _reconcileLeadRouteDeadRelaunch({ trigger: 'sweep' })"), 'fire-and-forget, with the sweep trigger');
});

test('wiring: the reconciler reports through the error sink and is single-flight', () => {
  const reconciler = fnOf('_reconcileLeadRouteDeadRelaunch');
  assert.ok(reconciler.includes("S.errorSink.report('lead-route-dead-relaunch'"), 'a failed pass is reported, never unhandled');
  assert.ok(reconciler.includes('_leadDeadRelaunchPromise'), 'single-flight, like _reconcileAgentBundleDrift');
  assert.ok(reconciler.includes('finally('), 'the in-flight promise is cleared');
});

// ---------------------------------------------------------------- the EM's one-session door (behavior)
//
// `relaunchDeadLeadSession` (server/parts/27-state-sync.js) is what `deps.relaunchDeadLead` wires into
// `memda_program_lane_resume`: the SAME pass above, limited to ONE session, but with the two things an
// EXPLICIT request earns — the automatic budget is BYPASSED (an EM that keeps asking after the sweep
// gave up still gets a real attempt) and the call is SINGLE-FLIGHT per session. Both live server-side,
// so this half drives the REAL function over the REAL pass, with the collaborators the drift pass's own
// test stubs (tests/agent-bundle-drift-closed-lane.test.js).

const S = require('../server/state');
const stateSync = require('../server/parts/27-state-sync');
const wsOutbound = require('../server/parts/01-ws-outbound');
const getHeadless = require('../server/parts/08-get-headless');
const recordLifecycle = require('../server/parts/26-record-lifecycle');
const pactiveSession = require('../server/parts/42-active-session');
const startDeferred = require('../server/parts/54-start-deferred');
const { evaluateDriftRelaunch } = require('../lib/agent-bundle/drift');
const { evaluateManualPark, lifecycleConfigFromEnv } = require('../lib/session-lifecycle');

const PATCHED_KEYS = [
  [S, 'sessions'], [S, '_leadDeadAttempts'], [S, '_leadDeadRelaunchSessions'], [S, 'readComposerDraft'],
  [S, 'evaluateDriftRelaunch'], [S, 'evaluateManualPark'], [S, '_lifecycleConfig'], [S, 'getSession'],
  [S, 'errorSink'], [S, 'sessionPark'], [wsOutbound, 'recordSessionDiagnostic'],
  [recordLifecycle, '_sessionLifecycleView'], [recordLifecycle, '_connectedLifecycleClientCount'],
  [pactiveSession, '_listableSessions'], [startDeferred, '_startDeferredRestoreSession'],
  [getHeadless, '_getHeadlessRows'],
];
const ORIGINAL_KEYS = PATCHED_KEYS.map(([owner, key]) => [owner, key, owner[key]]);
let hostParkCalls = [];
let hostStartCalls;

/** A live, idle, flagged Claude lead — the exact shape the door reaches the pass with. */
function strandedLead(id, overrides = {}) {
  return {
    id, agentRole: 'lead', cmd: 'claude', cwd: '/tmp/proj', pid: 4321, ptyProcess: { pid: 4321 },
    liveStatus: 'idle', queueDepth: 0, resumable: true, parkable: true, _restoreDeferred: false,
    _leadRouteAdoptFailed: { at: 1, stage: 'proxy', reason: 'admin_rejected' },
    ...overrides,
  };
}

/** The idle lifecycle view the pass spreads into the gate — nothing that would defer the relaunch. */
function idleView(session, options = {}) {
  const now = Number(options.now) || Date.now();
  return {
    id: session.id, state: 'live', liveStatus: 'idle', hasPendingApproval: false, hasPendingInput: false,
    queueDepth: 0, composerDraft: 'empty', lastClientDisconnectAt: 0, resumable: true, parkable: true,
    pinned: false, isActiveTab: false, isMru: false, hasBackgroundShell: false, isRestoring: false,
    recentNonStatusActivityAt: 0, lastActivatedAt: 0, lastFocusedAt: 0,
    lastMeaningfulActivityAt: Number(session.lastMeaningfulActivityAt || now), lastPtyOutputAt: 0,
    cpuPct: 0, visibilityGraceUntil: 0, createdAt: Number(session.createdAt || now), rssMB: 0,
  };
}

function installDeadLeadHost({ sessions, seededAttempts, evaluate } = {}) {
  hostParkCalls = []; hostStartCalls = [];
  S.sessions = new Map(sessions.map((session) => [session.id, session]));
  S._leadDeadAttempts = seededAttempts instanceof Map ? seededAttempts : new Map();
  S._leadDeadRelaunchSessions = new Map();
  S.readComposerDraft = async () => ({ state: 'empty', reason: null });
  S.evaluateDriftRelaunch = typeof evaluate === 'function' ? evaluate : evaluateDriftRelaunch;
  S.evaluateManualPark = evaluateManualPark;
  S._lifecycleConfig = { ...lifecycleConfigFromEnv({}), driftDeferForeground: false };
  S.getSession = (id) => S.sessions.get(String(id));
  S.errorSink = { report: () => {} };
  S.sessionPark = {
    parkSession: (id, options) => {
      hostParkCalls.push({ id, options });
      const session = S.sessions.get(String(id));
      if (session) session._restoreDeferred = true; // the real park leaves a restartable placeholder
      return Promise.resolve({ ok: true });
    },
  };
  wsOutbound.recordSessionDiagnostic = () => {};
  recordLifecycle._sessionLifecycleView = idleView;
  recordLifecycle._connectedLifecycleClientCount = () => 1;
  pactiveSession._listableSessions = () => Array.from(S.sessions.values());
  startDeferred._startDeferredRestoreSession = async (session) => { hostStartCalls.push(session.id); return true; };
  getHeadless._getHeadlessRows = () => [];
}

test.after(() => {
  for (const [owner, key, value] of ORIGINAL_KEYS) owner[key] = value;
});

test('relaunchDeadLeadSession: parks and starts the ONE named session, under the relaunch reason', async () => {
  installDeadLeadHost({ sessions: [strandedLead('lead-1'), strandedLead('lead-2')] });

  const verdict = await stateSync.relaunchDeadLeadSession('lead-1');

  assert.deepEqual(verdict, { ok: true, summary: { checked: 1, relaunched: 1, deferred: 0, gaveUp: 0 } });
  assert.deepEqual(hostParkCalls, [{ id: 'lead-1', options: { manual: true, relaunch: true, reason: REASON } }]);
  assert.deepEqual(hostStartCalls, ['lead-1'], 'the named session only — lead-2 is left alone');
});

test('relaunchDeadLeadSession: an EXHAUSTED automatic budget is bypassed for the explicit call', async () => {
  installDeadLeadHost({
    sessions: [strandedLead('lead-1')],
    seededAttempts: new Map([['lead-1', { count: MAX_ATTEMPTS, gaveUp: true }]]), // the sweep already gave up
  });

  const verdict = await stateSync.relaunchDeadLeadSession('lead-1');

  assert.equal(verdict.ok, true, 'an EM that keeps asking still gets a real park+start');
  assert.deepEqual(hostParkCalls.map((call) => call.id), ['lead-1']);
  assert.deepEqual(hostStartCalls, ['lead-1']);
  assert.deepEqual(S._leadDeadAttempts.get('lead-1'), { count: 1, gaveUp: false }, 'the stale entry was cleared, then counted once');
});

test('relaunchDeadLeadSession: two calls in flight share the ONE relaunch', async () => {
  installDeadLeadHost({ sessions: [strandedLead('lead-1')] });

  const [first, second] = await Promise.all([
    stateSync.relaunchDeadLeadSession('lead-1'),
    stateSync.relaunchDeadLeadSession('lead-1'),
  ]);

  assert.deepEqual(first, second, 'the second call shares the first promise\'s answer');
  assert.deepEqual(hostParkCalls.map((call) => call.id), ['lead-1'], 'parked exactly once');
  assert.deepEqual(hostStartCalls, ['lead-1'], 'started exactly once');
  assert.equal(S._leadDeadRelaunchSessions.size, 0, 'the in-flight entry is cleared once it settles');
});

test('relaunchDeadLeadSession: a gate deferral is answered resume_relaunch_deferred with its protections', async () => {
  installDeadLeadHost({
    sessions: [strandedLead('lead-1')],
    evaluate: () => ({ ok: false, protections: ['draft'] }),
  });

  const verdict = await stateSync.relaunchDeadLeadSession('lead-1');

  assert.equal(verdict.ok, false);
  assert.equal(verdict.code, 'resume_relaunch_deferred');
  assert.deepEqual(verdict.protections, ['draft']);
  assert.deepEqual(hostParkCalls, [], 'a deferred gate never parks');
});

test('relaunchDeadLeadSession: no id is refused no-session', async () => {
  const verdict = await stateSync.relaunchDeadLeadSession('');
  assert.deepEqual(verdict, { ok: false, code: 'resume_relaunch_deferred', protections: ['no-session'], summary: null });
});
