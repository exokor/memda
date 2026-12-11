'use strict';

// The pivot rule. Once the target process has SERVED a successful turn the switch is never
// compensated (no source recovery), and an effort difference on a model-confirmed turn is APPLIED at
// the effort that ran -- `failed{effort_mismatch}` no longer exists.
//
// Harness: the createLeadModelSwitch unit shape of tests/lead-switch-history-mode.test.js
// (`controllerHarness`), extended with a COUNTING `recoverSource` fake and a target owner whose
// four-core tuple the post-relaunch observations must match.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const { createLeadModelSwitch } = require('../lib/lead-model-switch');

const SESSION = 's1';
const SOURCE_THREAD = 'thread-source';
const TARGET_THREAD = 'thread-target';
const TARGET_GENERATION = 2;

function controller({ agent = 'claude', model = 'claude-opus-5-5', idle = true,
  efforts = { values: ['low', 'medium', 'high', 'xhigh'], model_default: 'medium' },
  parkResult = { ok: true }, recoverResult = { ok: true } } = {}) {
  const state = { idle, parkResult, recoverResult };
  const calls = {
    park: [], restore: [], recovery: [], effortPlans: [], diagnostics: [], journal: [], broadcasts: [],
  };
  // The injected timers the controller arms its bounded idle re-check on, captured so a test
  // can fire them with fake time (a status edge is NOT the only way a queued request may fire).
  const timers = [];
  const info = {
    type: 'pty', agent, modelId: model, resumeId: SOURCE_THREAD, providerThreadId: TARGET_THREAD,
    processGeneration: TARGET_GENERATION, routeId: null, profileFingerprint: null, factsRevision: null,
    live: true, launchEnvironment: { state: 'captured', values: {} },
  };
  const owner = { ctmSessionId: SESSION, agentType: agent, providerSessionId: SOURCE_THREAD, processGeneration: 1 };
  const svc = createLeadModelSwitch({
    getSessionInfo: (id) => (id === SESSION ? info : null),
    isIdle: async () => state.idle === true,
    captureActionContext: (id) => (id === SESSION ? { owner, isCurrent: () => true } : null),
    readModelIntent: async () => ({ revision: 0, intent: null }),
    park: async (id) => { calls.park.push(id); return state.parkResult; },
    restore: async (id) => { calls.restore.push(id); return true; },
    // The counting recovery fake: 1d2 all assert on this length.
    recoverSource: async (input) => {
      calls.recovery.push(input);
      return typeof state.recoverResult === 'function' ? state.recoverResult(input) : state.recoverResult;
    },
    effortsFor: async () => efforts,
    getStoredEffort: () => null,
    persistEffort: () => {},
    getLeadRoute: () => null,
    persistLeadRoute: () => {},
    resolveLeadRoute: async () => ({ ok: false, reason: 'proxy_unconfigured' }),
    beginTransition: async ({ transitionId, sessionId, source, target }) => ({
      ok: true,
      transition: {
        transitionId, revision: 0, state: 'queued',
        sourceGeneration: source.processGeneration, targetGeneration: source.processGeneration + 1,
        sourceRecipeId: `${transitionId}:source`,
        sourceRecipe: { id: `${transitionId}:source`, sessionId, providerThreadId: source.providerThreadId,
          harness: 'claude-code', processGeneration: source.processGeneration },
        targetRecipeId: `${transitionId}:target`,
        targetRecipe: { id: `${transitionId}:target`, sessionId, providerThreadId: target.providerThreadId || source.providerThreadId,
          harness: 'claude-code', processGeneration: source.processGeneration + 1, wireModelId: target.modelId || null },
      },
    }),
    advanceTransition: async (input) => {
      calls.journal.push(input.state);
      return { changed: true, transition: { revision: input.expectedRevision + 1 } };
    },
    // The effort plan the switch would PERSIST is handed to the commit seam: recording it is how the
    // tests read "what effort was stored" without a database.
    commitTransition: async ({ effortPlan }) => { calls.effortPlans.push(effortPlan); return { committed: true }; },
    broadcast: (message) => calls.broadcasts.push(message),
    diagnostic: (id, kind, detail) => calls.diagnostics.push([id, kind, detail]),
    now: () => 1000,
    newId: () => crypto.randomUUID(),
    setTimeoutFn: (fn, ms) => { const timer = { fn, ms }; timers.push(timer); return timer; },
    clearTimeoutFn: (timer) => { timer.cleared = true; },
    relaunchDeadlineMs: 1000,
  });
  // A post-relaunch observation of the TARGET owner's exact four-core tuple: none of these may be
  // dropped, because observe() checks that each field is present AND equal.
  const turn = (extra = {}) => ({
    model: 'claude-opus-5-5', source: 'transcript:turn',
    observedAtMs: h.relaunchedAt() + 5,
    processGeneration: TARGET_GENERATION, providerThreadId: TARGET_THREAD,
    routeId: null, profileFingerprint: null, factsRevision: null, turnId: 'turn-1',
    ...extra,
  });
  const h = {
    svc, calls, state, info, turn, timers,
    relaunchedAt: () => Number(svc.get(SESSION).relaunched_at),
    body: (extra = {}) => ({ client_request_id: 'c1', expected_owner: owner, expected_intent_revision: 0, scope: 'session', ...extra }),
    settle: async (sessionId = SESSION) => { await svc.settled(sessionId); },
  };
  return h;
}

// ---------------------------------------------------------------------------------------------
// A Claude switch {opus, xhigh} whose first post-relaunch turn ran at `medium`
// settles `applied` at MEDIUM. Nothing is failed and nothing is rolled back.
// ---------------------------------------------------------------------------------------------
test('an effort difference on a confirmed turn is applied at the effort that ran', async () => {
  const h = controller();
  const result = await h.svc.request(SESSION, h.body({ model_id: 'opus', effort: 'xhigh' }));
  assert.equal(result.ok, true, JSON.stringify(result));
  await h.settle();
  assert.equal(h.svc.get(SESSION).state, 'awaiting_turn');
  await h.svc.observe(SESSION, h.turn({ effort: 'medium' }));
  await h.settle();
  const req = h.svc.get(SESSION);
  assert.equal(req.state, 'applied', JSON.stringify(req));
  assert.equal(req.reason, null, 'an effort difference is not a failure reason');
  assert.equal(req.observed_model, 'claude-opus-5-5');
  assert.equal(req.observed_effort, 'medium');
  assert.deepEqual(h.calls.effortPlans, [{ action: 'set', value: 'medium' }],
    'the effort that RAN is what the switch persists');
  assert.equal(req.detail, 'confirmed by the first turn after the restart; ran at medium effort (changed in the session), not xhigh',
    'the settled detail names both levels');
  assert.match(req.detail, /medium/);
  assert.match(req.detail, /xhigh/);
  assert.deepEqual(h.calls.recovery, [], 'a confirmed turn never restores the source');
});

// An effort that agrees (or was never reported) keeps the settled detail exactly as it was, so
// adds nothing to the ordinary path.
test('a matching or unreported effort keeps the plain confirmed detail', async () => {
  const agreed = controller();
  await agreed.svc.request(SESSION, agreed.body({ model_id: 'opus', effort: 'xhigh' }));
  await agreed.settle();
  await agreed.svc.observe(SESSION, agreed.turn({ effort: 'xhigh' }));
  await agreed.settle();
  assert.equal(agreed.svc.get(SESSION).detail, 'confirmed by the first turn after the restart');
  assert.deepEqual(agreed.calls.effortPlans, [{ launch: 'xhigh', action: 'set', value: 'xhigh' }],
    'an effort that agrees leaves the request\'s own plan untouched');

  const silent = controller();
  await silent.svc.request(SESSION, silent.body({ model_id: 'opus', effort: 'xhigh' }));
  await silent.settle();
  await silent.svc.observe(SESSION, silent.turn({ effort: null }));
  await silent.settle();
  assert.equal(silent.svc.get(SESSION).state, 'applied', 'an unconfirmable effort settles on the model');
  assert.equal(silent.svc.get(SESSION).detail, 'confirmed by the first turn after the restart');
});

// ---------------------------------------------------------------------------------------------
// (+): another model on a SERVED turn is still reported, but CTM keeps the session.
// ---------------------------------------------------------------------------------------------
test('a different model on a served turn fails model_mismatch and never recovers', async () => {
  const h = controller();
  await h.svc.request(SESSION, h.body({ model_id: 'opus' }));
  await h.settle();
  await h.svc.observe(SESSION, h.turn({ model: 'claude-sonnet-5-5' }));
  await h.settle();
  const req = h.svc.get(SESSION);
  assert.equal(req.state, 'failed');
  assert.equal(req.reason, 'model_mismatch');
  assert.equal(req.phase, 'failed', 'no recovering phase is emitted');
  assert.match(req.detail, /CTM keeps it/);
  assert.equal(req.detail, 'The session is running claude-sonnet-5-5; CTM keeps it.', JSON.stringify(req.detail));
  assert.equal(req.observed_model, 'claude-sonnet-5-5');
  assert.equal(h.calls.recovery.length, 0, 'the target served a turn, so the source is never restored');
  assert.ok(h.calls.diagnostics.some(([id, kind]) => id === SESSION && kind === 'lead-transition-recovery-skipped-target-served'),
    'the pivot skipped the recovery explicitly');
});

// ---------------------------------------------------------------------------------------------
// A target that never served a turn is unchanged -- a permanent refusal still restores the
// captured source exactly once.
// ---------------------------------------------------------------------------------------------
test('a permanent API refusal on the first turn still recovers the source once', async () => {
  const h = controller();
  await h.svc.request(SESSION, h.body({ model_id: 'opus' }));
  await h.settle();
  await h.svc.observe(SESSION, h.turn({ outcome: 'failed', apiErrorStatus: 400 }));
  await h.settle();
  const req = h.svc.get(SESSION);
  assert.equal(req.state, 'failed');
  assert.equal(req.reason, 'turn_failed');
  assert.match(req.detail, /The captured source provider was restored/);
  assert.equal(h.calls.recovery.length, 1, 'a refused first turn is not a served target');
});

// ---------------------------------------------------------------------------------------------
// Recovery is deferred by a busy park, and then the target serves a successful turn.
// The next idle edge must not touch recoverSource again.
//
// Construction: a `turn_failed` failure is the only reachable way into the
// deferred state, and observe() ignores every observation once the request is `failed`, so
// `targetServed` can never flip true AFTER the deferral. The flag is therefore set through the
// OBSERVE path BEFORE the failure (an ignored successful turn -- the pivot is "the target served a
// turn", not "the turn settled"). The control case below shows the deferral + idle-edge retry still
// firing when the target never served, so the 0 is not vacuous.
// ---------------------------------------------------------------------------------------------
test('a served target is never recovered, not at failure and not at the idle edge', async () => {
  const deferred = { ok: false, reason: 'session_protected', protections: ['running'] };

  // CONTROL: the same failure with targetServed still false defers, and the idle edge does re-run it.
  const control = controller({ recoverResult: deferred });
  await control.svc.request(SESSION, control.body({ model_id: 'opus' }));
  await control.settle();
  await control.svc.observe(SESSION, control.turn({ outcome: 'failed', apiErrorStatus: 400 }));
  await control.settle();
  assert.equal(control.calls.recovery.length, 1, 'the refused recovery ran once');
  assert.match(control.svc.get(SESSION).detail, /restored once the session is idle/);
  assert.equal(control.svc.hasPendingSwitch(SESSION), true, 'a deferred recovery is a pending switch');
  await control.svc.notifyStatus(SESSION);
  await control.settle();
  assert.equal(control.calls.recovery.length, 2, 'the deferred recovery does re-run at the idle edge');

  // PIVOT: the target served a turn first, so the failure recovers nothing at all.
  const h = controller({ recoverResult: deferred });
  await h.svc.request(SESSION, h.body({ model_id: 'opus' }));
  await h.settle();
  const served = await h.svc.observe(SESSION, h.turn({ model: '' }));
  assert.deepEqual(served, { settled: false, ignored: 'no_model' }, 'the proof of a served turn needs no settle');
  assert.equal(h.svc.get(SESSION).state, 'awaiting_turn');
  await h.svc.observe(SESSION, h.turn({ outcome: 'failed', apiErrorStatus: 400 }));
  await h.settle();
  assert.equal(h.svc.get(SESSION).state, 'failed');
  assert.equal(h.calls.recovery.length, 0, 'a served target is never compensated');
  assert.ok(h.calls.diagnostics.some(([, kind]) => kind === 'lead-transition-recovery-skipped-target-served'));
  await h.svc.notifyStatus(SESSION);
  await h.settle();
  assert.equal(h.calls.recovery.length, 0, 'the next idle edge recovers nothing either');
});

// ---------------------------------------------------------------------------------------------
// The user picked another model IN the session. That is the user's own pick on
// the live target, so the switch reports it and CTM keeps it.
// ---------------------------------------------------------------------------------------------
test('an in-session model pick fails native_selection_changed and never recovers', async () => {
  const h = controller();
  await h.svc.request(SESSION, h.body({ model_id: 'opus' }));
  await h.settle();
  const result = h.svc.observeSelection(SESSION, {
    source: 'hook:PostModelSwitch', value: 'claude-sonnet-5-5', observedAtMs: h.relaunchedAt() + 5,
  });
  assert.deepEqual(result, { settled: true, state: 'failed' });
  await h.settle();
  const req = h.svc.get(SESSION);
  assert.equal(req.state, 'failed');
  assert.equal(req.reason, 'native_selection_changed');
  assert.equal(req.detail, 'The session was switched to claude-sonnet-5-5 in the session; CTM keeps it.');
  assert.match(req.detail, /CTM keeps it/);
  assert.equal(h.calls.recovery.length, 0);
});

// ---------------------------------------------------------------------------------------------
// The one "is a switch in flight?" query its reconciler reads.
// ---------------------------------------------------------------------------------------------
test('hasPendingSwitch is true for every pending state and false once settled', async () => {
  const h = controller({ idle: false });
  assert.equal(typeof h.svc.hasPendingSwitch, 'function');
  assert.equal(h.svc.hasPendingSwitch(SESSION), false, 'no request at all');
  assert.equal(h.svc.hasPendingSwitch('unknown-session'), false);
  await h.svc.request(SESSION, h.body({ model_id: 'opus' }));
  await h.settle();
  assert.equal(h.svc.get(SESSION).state, 'queued');
  assert.equal(h.svc.hasPendingSwitch(SESSION), true, 'queued counts');

  h.state.idle = true;
  await h.svc.notifyStatus(SESSION);
  await h.settle();
  assert.equal(h.svc.get(SESSION).state, 'awaiting_turn');
  assert.equal(h.svc.hasPendingSwitch(SESSION), true, 'awaiting_turn counts');

  await h.svc.observe(SESSION, h.turn());
  await h.settle();
  assert.equal(h.svc.get(SESSION).state, 'applied');
  assert.equal(h.svc.hasPendingSwitch(SESSION), false, 'applied is not pending');
});

// ---------------------------------------------------------------------------------------------
// One refusal by `isIdle` must NOT leave a queued request queued
// forever: a request accepted mid-turn is refused by isIdle (`running` guard + the `generating`
// viewport heuristic), so it must be re-checked rather than lost across a restart.
// ---------------------------------------------------------------------------------------------
test('a queued request refused while busy fires on the armed re-check once the session is idle', async () => {
  const h = controller({ idle: false });
  await h.svc.request(SESSION, h.body({ model_id: 'opus' }));
  await h.settle();
  assert.equal(h.svc.get(SESSION).state, 'queued', 'a busy session just waits');

  const recheck = h.timers.filter((t) => !t.cleared && t.ms === 15_000);
  assert.equal(recheck.length, 1, 'exactly one bounded re-check is armed on refusal');

  // NO status edge arrives. The armed re-check is what fires the switch.
  h.state.idle = true;
  recheck[0].fn();
  await h.settle();
  assert.equal(h.svc.get(SESSION).state, 'awaiting_turn', 'the armed re-check fired the switch');
  assert.equal(h.calls.park.length, 1);
});

test('a request that is never idle settles failed idle_never_observed after the bounded cap', async () => {
  const h = controller({ idle: false });
  await h.svc.request(SESSION, h.body({ model_id: 'opus' }));
  await h.settle();
  assert.equal(h.svc.get(SESSION).state, 'queued');

  let fired = 0;
  while (h.svc.get(SESSION).state === 'queued' && fired < 500) {
    const next = h.timers.filter((t) => !t.cleared && t.ms === 15_000).pop();
    if (!next) break;
    fired += 1;
    next.fn();
    await h.settle();
  }
  const req = h.svc.get(SESSION);
  assert.equal(req.state, 'failed', JSON.stringify(req));
  assert.equal(req.reason, 'idle_never_observed', 'a lost request is visible on the board, never silently queued');
  assert.equal(fired, 40, 'the re-check is bounded (~10 minutes of 15 s attempts)');
});

// ---------------------------------------------------------------------------------------------
// escalation-fix: `awaitSettled` is a REAL terminal subscription (the defect it fixes:
// `settled()` resolves at once for a queued request, so the observation read the WRONG state).
// ---------------------------------------------------------------------------------------------
test('(escalation-fix 4) awaitSettled subscribes to the terminal transition, never resolves while queued', async () => {
  const h = controller({ idle: false });
  assert.equal(typeof h.svc.awaitSettled, 'function');

  const before = h.timers.length;
  // No request at all is not a hang: it reads unknown at once.
  assert.deepEqual(await h.svc.awaitSettled(SESSION), { state: 'unknown' });
  assert.equal(h.timers.length, before, 'the subscription never arms a timer (it cannot keep the process alive)');

  await h.svc.request(SESSION, h.body({ model_id: 'opus' }));
  await h.settle();
  assert.equal(h.svc.get(SESSION).state, 'queued');

  let observed;
  const watcher = h.svc.awaitSettled(SESSION).then((value) => { observed = value; });
  await new Promise((resolve) => setImmediate(resolve));
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(observed, undefined, 'a queued request is not terminal yet');

  // The service later fails the request: the subscription resolves with the terminal state.
  h.state.parkResult = { ok: false, code: 'session_not_resumable', statusCode: 409, protections: ['not-resumable'] };
  h.state.idle = true;
  h.timers.filter((t) => !t.cleared && t.ms > 5_000)[0].fn();
  await h.settle();
  await watcher;
  assert.deepEqual(observed, { state: 'failed', reason: 'relaunch_failed' });

  // An already-terminal request answers at once with its own state.
  assert.deepEqual(await h.svc.awaitSettled(SESSION), { state: 'failed', reason: 'relaunch_failed' });
});

test('(escalation-fix 4) awaitSettled answers a replaced request instead of hanging', async () => {
  const h = controller({ idle: false });
  await h.svc.request(SESSION, h.body({ model_id: 'opus', client_request_id: 'c1' }));
  await h.settle();
  assert.equal(h.svc.get(SESSION).state, 'queued');

  let observed;
  void h.svc.awaitSettled(SESSION).then((value) => { observed = value; });
  // A newer pick replaces the queued request (superseded -> cancelled): the old observation must
  // resolve, never hang on a request the controller no longer holds.
  await h.svc.request(SESSION, h.body({ model_id: 'opus', client_request_id: 'c2' }));
  await h.settle();
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(observed, { state: 'cancelled', reason: 'superseded' });
});

// ---------------------------------------------------------------------------------------------
// (enforcement): the deleted failure reason may not come back.
// ---------------------------------------------------------------------------------------------
test('the controller no longer knows the effort_mismatch reason', () => {
  const file = path.join(__dirname, '..', 'lib', 'lead-model-switch', 'parts', '02-create-lead.js');
  const source = fs.readFileSync(file, 'utf8');
  assert.equal(source.includes('effort_mismatch'), false, 'no effort_mismatch literal may remain');
  assert.equal(source.includes("fail(entry, 'effort_mismatch'"), false);
  // The file-size rule: the pivot helpers live in 03-pivot.js precisely so this file
  // stays at the 1500-line cap.
  assert.ok(source.split('\n').length - 1 <= 1500, 'the controller stays inside the 1500-line cap');
  // The effort note + the pending-switch query are the helper module's job.
  assert.match(source, /require\('\.\/03-pivot'\)/);
});
