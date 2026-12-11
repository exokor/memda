'use strict';
const S = require('../state');
const assert = require('node:assert/strict');
const FUTURE_UNMEASURED_CODEX_VERSION = '0.999.0';
const INSTALLED_UNMEASURED_CODEX_VERSION = '0.165.0';

// @test-inputs: ../../../lib/lead-model-switch.js ../../../lib/lead-model-request.js ../../../lib/lead-model-switch-runtime.js ../../../lib/lead-model-observer.js ../../../lib/launch-model-override.js ../../../lib/codex-default-model.js



// ---------------------------------------------------------------------------------------------
// Lead-model switch.
// The switch settles ONLY on a post-relaunch turn observation of the
// requested model; this file already owns "what is the session's model, from which source".
// (Added here, not as a new file: tests/ is at its file-count ceiling.)
// ---------------------------------------------------------------------------------------------
S.describe('lead-model switch state machine', () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const { createLeadModelSwitch, modelsMatch, TURN_SOURCES } = require('../../../lib/lead-model-switch');
  const leadModelObserver = require('../../../lib/lead-model-observer');
  const { scanLastTurnContext } = require('../../../lib/codex-turn-context');
  const { createCodingSessionModelRuntime } = require('../../../lib/coding-session-model-runtime');

  S.test('owner snapshot captures the exact Codex provider thread and route profile before reads', () => {
    const session = {
      id: 's-owner', cmd: 'codex', _claudeSessionId: 'stale-thread', _providerResumeId: 'target-thread',
      agentSessionId: 'ctm-session', _modelProcessGeneration: 9,
      _leadRouteTokenOwnership: { profileFingerprint: 'a'.repeat(64), factsRevision: 'b'.repeat(64), routeId: 'route-x' },
    };
    const runtime = createCodingSessionModelRuntime({ getSession: () => session, dbModule: {}, broadcast: () => {} });
    assert.deepEqual(runtime.snapshot(session, 'codex'), {
      ctmSessionId: 's-owner', agentType: 'codex', providerSessionId: 'target-thread', processGeneration: 9,
      profileFingerprint: 'a'.repeat(64), factsRevision: 'b'.repeat(64), routeId: 'route-x',
    });
    session.cmd = 'claude';
    assert.equal(runtime.snapshot(session, 'claude').providerSessionId, 'stale-thread', 'Claude keeps its existing session identity precedence');
  });

  // Fixture plumbing: the ACTIVE harness's live info object, the canonical owner derived from
  // it, deterministic canonical server UUIDs, and the explicit body-builder preconditions. Bodies
  // captured a valid owner/revision AT CONSTRUCTION TIME; svc.request is never proxied or enriched.
  // Each harness keeps its OWN deterministic UUID sequence, so every harness's first accepted action
  // is `...001` regardless of how many harnesses ran before it. There is NO describe-global body
  // state: every harness returns its own `pre`/`pick`/`routedPick` builders.
  const FIRST_REQUEST_ID = '6d1f0c8a-0000-4000-8000-000000000001';
  // A FAITHFUL four-core owner or an explicit null: a session with no provider thread has NO
  // canonical owner (the production runtime's buildOwner refuses an empty provider id), so the
  // fixture never manufactures a malformed tuple for it.
  const ownerOfInfo = (info) => {
    if (!info) return null;
    const providerSessionId = String(info.providerThreadId || info.resumeId || '');
    if (!providerSessionId || !info.agent) return null;
    return {
      ctmSessionId: 's1', agentType: info.agent,
      providerSessionId,
      processGeneration: Number(info.processGeneration ?? info.generation ?? 0),
    };
  };
  const sameOwnerTuple = (a, b) => JSON.stringify(a) === JSON.stringify(b);

  const harness = require('../../helpers/claude-model-truth-harness.js').createLeadModelSwitchHarness({ createLeadModelSwitch, ownerOfInfo, sameOwnerTuple });

  S.test('unknown source environment refuses before transition or park, while explicit unknown stays distinct from known empty', async () => {
    const h = harness({ info: { type: 'pty', agent: 'claude', modelId: 'claude-opus-5-5', resumeId: 'resume-1',
      live: true, launchEnvironment: { state: 'unknown', values: null, reason: 'no_capture' } } });
    const result = await h.svc.request('s1', h.pick());
    assert.equal(result.ok, false);
    assert.equal(result.code, 'lead_switch_unsupported');
    assert.equal(result.reason, 'source_launch_environment_unavailable');
    // The refusal names WHY. An 'unknown' state can only mean the launcher never
    // captured this session; the projector (`getSessionInfo`) says so with 'no_capture', and this
    // harness stubs that projection, so the injected record carries the reason verbatim.
    assert.equal(result.cause, 'no_capture');
    // ... and it leaves exactly one durable row, so "why still" is answerable from data.
    assert.deepEqual(h.calls.diagnostics,
      [['s1', 'lead-model-refused', { reason: 'source_launch_environment_unavailable', cause: 'no_capture' }]]);
    assert.equal(h.calls.transitionBegins, 0);
    assert.equal(h.calls.park.length, 0);

    // An 'unavailable' record carries its own reason through as the cause...
    const credential = harness({ info: { type: 'pty', agent: 'claude', modelId: 'claude-opus-5-5', resumeId: 'resume-1',
      live: true, launchEnvironment: { state: 'unavailable', values: null, reason: 'credential_keys' } } });
    const credentialResult = await credential.svc.request('s1', credential.pick());
    assert.equal(credentialResult.reason, 'source_launch_environment_unavailable');
    assert.equal(credentialResult.cause, 'credential_keys');
    // ... and a parked-and-restored session legitimately has NO reason: the cause stays null (never a
    // synthesized 'no_capture'), so the client falls back to the server's own message.
    const parked = harness({ info: { type: 'pty', agent: 'claude', modelId: 'claude-opus-5-5', resumeId: 'resume-1',
      live: true, launchEnvironment: { state: 'unavailable', values: null, reason: null } } });
    const parkedResult = await parked.svc.request('s1', parked.pick());
    assert.equal(parkedResult.reason, 'source_launch_environment_unavailable');
    assert.equal(parkedResult.cause, null);
  });

  S.test('cancelled journal terminal write completes before a replacement transition claims the session', async () => {
    let releaseCancelled;
    let enteredCancelled;
    const cancelledWriteEntered = new Promise((resolve) => { enteredCancelled = resolve; });
    const cancelledWriteGate = new Promise((resolve) => { releaseCancelled = resolve; });
    let beginCount = 0;
    const journalStates = [];
    const h = harness({
      idle: false,
      beginTransition: async (input) => {
        beginCount += 1;
        return { ok: true, transition: { transitionId: input.transitionId, revision: 0,
          sourceGeneration: 0, targetGeneration: 1, sourceRecipe: {}, targetRecipe: {} } };
      },
      advanceTransition: async (input) => {
        if (input.state === 'cancelled') {
          enteredCancelled();
          await cancelledWriteGate;
        }
        journalStates.push(input.state);
        return { changed: true, transition: { revision: input.expectedRevision + 1 } };
      },
    });
    await h.svc.request('s1', h.pick('claude-sonnet-5-2', 'session', { client_request_id: 'old' }));
    assert.equal(beginCount, 1);
    h.svc.cancel('s1');
    await cancelledWriteEntered;
    const replacement = h.svc.request('s1', h.pick('claude-opus-5-5', 'session', { client_request_id: 'new' }));
    assert.equal(beginCount, 1, 'the replacement waits while the cancelled journal write owns the transition tail');
    releaseCancelled();
    const result = await replacement;
    assert.equal(result.ok, true);
    assert.equal(beginCount, 2);
    assert.ok(journalStates.indexOf('cancelled') < journalStates.lastIndexOf('preparing'));
  });

  S.test('cancellation during begin terminalizes the returned owner before a replacement claim proceeds', async () => {
    let releaseBegin;
    let enteredBegin;
    const beginEntered = new Promise((resolve) => { enteredBegin = resolve; });
    const beginGate = new Promise((resolve) => { releaseBegin = resolve; });
    const h = harness({ resolveLeadRoute: { ok: true, routeId: 'r1', model: 'target', display: 'Target',
      contextWindow: 10000, profileFingerprint: 'f'.repeat(64), factsRevision: 'a'.repeat(64),
      deployment: { providerId: 'p1', factsRevision: 'a'.repeat(64), contextTokens: 10000, maxOutputTokens: 1000 },
      preparedProfile: { fingerprint: 'f'.repeat(64), factsRevision: 'a'.repeat(64) },
      resolvedRoute: { workerCapabilities: [] }, efforts: { values: [], model_default: null } },
      beginTransition: async ({ transitionId, sessionId, source, target }) => {
        enteredBegin();
        await beginGate;
        const sourceGeneration = Number(source.processGeneration || 0);
        const sourceRecipe = { id: `${transitionId}:source`, sessionId, providerThreadId: source.providerThreadId,
          harness: 'claude-code', processGeneration: sourceGeneration, routeId: null, wireModelId: source.modelId };
        const targetRecipe = { id: `${transitionId}:target`, sessionId, providerThreadId: source.providerThreadId,
          harness: 'claude-code', processGeneration: sourceGeneration + 1, routeId: target.routeId, wireModelId: target.modelId };
        return { ok: true, transition: { transitionId, revision: 0, sourceGeneration,
          targetGeneration: sourceGeneration + 1, sourceRecipeId: sourceRecipe.id, sourceRecipe,
          targetRecipeId: targetRecipe.id, targetRecipe } };
      },
    });
    const first = h.svc.request('s1', { model_id: 'target', route_id: 'r1', scope: 'session', ...h.pre() });
    await beginEntered;
    h.svc.cancel('s1');
    releaseBegin();
    const result = await first;
    assert.equal(result.ok, false);
    assert.equal(result.code, 'lead_switch_superseded');
    assert.ok(h.calls.journal.includes('cancelled'), 'returned owner is terminalized after begin completes');
  });

  S.test('a lost advance reply is reconciled by exact transition CAS, terminalized, then a new claim proceeds', async () => {
    const rows = new Map();
    const attempts = [];
    let failPreparingReplies = 2;
    let beginCount = 0;
    const h = harness({
      idle: false,
      beginTransition: async ({ transitionId, sessionId, source }) => {
        beginCount += 1;
        const sourceGeneration = Number(source.processGeneration || 0);
        const sourceRecipe = { id: `${transitionId}:source`, sessionId, providerThreadId: source.providerThreadId || 'resume-1',
          harness: 'claude-code', processGeneration: sourceGeneration };
        const targetRecipe = { id: `${transitionId}:target`, sessionId, providerThreadId: source.providerThreadId || 'resume-1',
          harness: 'claude-code', processGeneration: sourceGeneration + 1 };
        const row = { transition_id: transitionId, ctm_session_id: sessionId, revision: 0,
          source_generation: sourceGeneration, target_generation: sourceGeneration + 1,
          state: 'queued', checkpoint: null, reason: null,
          source_recipe: sourceRecipe, target_recipe: targetRecipe };
        rows.set(transitionId, row);
        return { ok: true, transition: { transitionId, revision: 0, state: 'queued',
          sourceGeneration, targetGeneration: sourceGeneration + 1,
          sourceRecipeId: sourceRecipe.id, sourceRecipe, targetRecipeId: targetRecipe.id, targetRecipe } };
      },
      advanceTransition: async (input) => {
        attempts.push(input.state);
        const row = rows.get(input.transitionId);
        assert.ok(row, 'the exact transition row exists before an advance');
        if (input.state === 'preparing' && failPreparingReplies > 0) {
          failPreparingReplies -= 1;
          throw Object.assign(new Error('owner response lost after dispatch'), { code: 'CTM_DB_OWNER_REQUEST_TIMEOUT' });
        }
        if (row.revision !== input.expectedRevision
            || row.source_generation !== input.expectedGeneration) {
          return { changed: false, transition: { ...row } };
        }
        row.state = input.state;
        row.reason = input.reason ?? null;
        row.checkpoint = input.checkpoint ?? null;
        row.revision += 1;
        if (input.sourceRecipe) row.source_recipe = input.sourceRecipe;
        if (input.targetRecipe) row.target_recipe = input.targetRecipe;
        return { changed: true, transition: { ...row } };
      },
    });

    const failed = await h.svc.request('s1', h.pick());
    assert.equal(failed.ok, false);
    assert.equal(failed.code, 'lead_transition_persist_failed');
    await h.svc.settled('s1');
    const firstRow = rows.values().next().value;
    assert.equal(firstRow.state, 'failed', 'the exact owned row reaches a terminal state after the lost reply');
    assert.equal(firstRow.revision, 2, 'CAS recovery and terminalization each advance the same row once');
    assert.deepEqual(attempts.slice(0, 4), ['preparing', 'preparing', 'preparing', 'failed'],
      'two lost replies leave one exact uncertain preparing edge, then terminalization reconciles it before writing failed');

    const next = await h.svc.request('s1', h.pick('claude-opus-5-5', 'session', { client_request_id: 'c2' }));
    assert.equal(next.ok, true, JSON.stringify(next));
    assert.equal(beginCount, 2, 'a new claim is admitted only after the prior row was terminalized');
    assert.equal(h.svc.get('s1').state, 'queued');
  });

  S.test('a post-commit lost advance reply reconciles the returned owner row without duplicate phase writes', async () => {
    const rows = new Map();
    const attempts = [];
    const committedStates = [];
    let losePreparingReply = true;
    const h = harness({
      idle: false,
      beginTransition: async ({ transitionId, sessionId, source }) => {
        const sourceGeneration = Number(source.processGeneration || 0);
        const sourceRecipe = { id: `${transitionId}:source`, sessionId,
          providerThreadId: source.providerThreadId || 'resume-1', harness: 'claude-code', processGeneration: sourceGeneration };
        const targetRecipe = { id: `${transitionId}:target`, sessionId,
          providerThreadId: source.providerThreadId || 'resume-1', harness: 'claude-code', processGeneration: sourceGeneration + 1 };
        const row = { transition_id: transitionId, ctm_session_id: sessionId, revision: 0,
          source_generation: sourceGeneration, target_generation: sourceGeneration + 1,
          state: 'queued', checkpoint: null, reason: null,
          source_recipe: sourceRecipe, target_recipe: targetRecipe };
        rows.set(transitionId, row);
        return { ok: true, transition: { transitionId, revision: 0, state: 'queued',
          sourceGeneration, targetGeneration: sourceGeneration + 1,
          sourceRecipeId: sourceRecipe.id, sourceRecipe, targetRecipeId: targetRecipe.id, targetRecipe } };
      },
      advanceTransition: async (input) => {
        attempts.push(input.state);
        const row = rows.get(input.transitionId);
        assert.ok(row, 'the exact transition row exists before an advance');
        if (row.revision !== input.expectedRevision || row.source_generation !== input.expectedGeneration) {
          return { changed: false, transition: { ...row } };
        }
        row.state = input.state;
        row.reason = input.reason ?? null;
        row.checkpoint = input.checkpoint ?? null;
        row.revision += 1;
        committedStates.push(input.state);
        if (losePreparingReply && input.state === 'preparing') {
          losePreparingReply = false;
          throw Object.assign(new Error('owner reply lost after commit'), { code: 'CTM_DB_OWNER_REQUEST_TIMEOUT' });
        }
        return { changed: true, transition: { ...row } };
      },
    });

    const result = await h.svc.request('s1', h.pick());
    assert.equal(result.ok, true, JSON.stringify(result));
    await h.svc.settled('s1');
    assert.equal(h.svc.get('s1').state, 'queued');
    assert.deepEqual(attempts.slice(0, 2), ['preparing', 'preparing'],
      'the immediate identical CAS retry reads the authoritative row after the committed reply is lost');
    assert.equal(committedStates.filter((state) => state === 'preparing').length, 1,
      'the phase is committed exactly once');
    assert.equal([...rows.values()][0].state, 'verified', 'the request continues safely from the reconciled owner row');
  });

  S.test('three overlapping picks cannot let a stale waiter overwrite the newest request entry', async () => {
    let releaseFirst;
    let firstEntered;
    const firstBeginEntered = new Promise((resolve) => { firstEntered = resolve; });
    const firstGate = new Promise((resolve) => { releaseFirst = resolve; });
    let beginCount = 0;
    const h = harness({
      resolveLeadRoute: async (_agent, routeId, modelId) => ({ ok: true, routeId, model: modelId,
        display: modelId, contextWindow: 10000, profileFingerprint: 'a'.repeat(64), factsRevision: 'b'.repeat(64),
        deployment: { providerId: routeId, factsRevision: 'b'.repeat(64), contextTokens: 10000, maxOutputTokens: 1000 },
        preparedProfile: { fingerprint: 'a'.repeat(64), factsRevision: 'b'.repeat(64) },
        resolvedRoute: { workerCapabilities: [] }, efforts: { values: [], model_default: null } }),
      beginTransition: async ({ transitionId, sessionId, source, target }) => {
        beginCount += 1;
        if (beginCount === 1) { firstEntered(); await firstGate; }
        const sourceGeneration = Number(source.processGeneration || 0);
        const sourceRecipe = { id: `${transitionId}:source`, sessionId, providerThreadId: source.providerThreadId,
          harness: 'claude-code', processGeneration: sourceGeneration, routeId: source.routeId || null, wireModelId: source.modelId };
        const targetRecipe = { id: `${transitionId}:target`, sessionId, providerThreadId: source.providerThreadId,
          harness: 'claude-code', processGeneration: sourceGeneration + 1, routeId: target.routeId, wireModelId: target.modelId };
        return { ok: true, transition: { transitionId, revision: 0, sourceGeneration,
          targetGeneration: sourceGeneration + 1, sourceRecipeId: sourceRecipe.id, sourceRecipe,
          targetRecipeId: targetRecipe.id, targetRecipe } };
      },
    });
    const first = h.svc.request('s1', { model_id: 'target-a', route_id: 'route-a', scope: 'session', ...h.pre() });
    await firstBeginEntered;
    const second = h.svc.request('s1', { model_id: 'target-b', route_id: 'route-b', scope: 'session', ...h.pre({ client_request_id: 'b' }) });
    const third = h.svc.request('s1', { model_id: 'target-c', route_id: 'route-c', scope: 'session', ...h.pre({ client_request_id: 'c' }) });
    releaseFirst();
    const [firstResult, secondResult, thirdResult] = await Promise.all([first, second, third]);
    await h.svc.settled('s1');
    assert.equal(firstResult.code, 'lead_switch_superseded');
    assert.equal(secondResult.code, 'lead_switch_superseded');
    assert.equal(thirdResult.ok, true);
    assert.equal(h.svc.get('s1').model_id, 'target-c');
    assert.equal(beginCount, 2, 'the stale second request never claims a journal after the newest revision exists');
  });

  S.test('cancellation after staged token commit but before owner reply revokes the exact returned staged owner', async () => {
    let releaseStage;
    let enteredStage;
    const stageEntered = new Promise((resolve) => { enteredStage = resolve; });
    const stageGate = new Promise((resolve) => { releaseStage = resolve; });
    const stagedOwnership = { token: 'ctml_' + 'f'.repeat(32), processGeneration: 1,
      transitionId: FIRST_REQUEST_ID, staged: true, routeId: 'r1', model: 'target', providerThreadId: 'resume-1',
      profileFingerprint: 'a'.repeat(64), factsRevision: 'b'.repeat(64) };
    const h = harness({
      resolveLeadRoute: { ok: true, routeId: 'r1', model: 'target', display: 'Target', contextWindow: 10000,
        profileFingerprint: 'a'.repeat(64), factsRevision: 'b'.repeat(64),
        deployment: { providerId: 'p1', factsRevision: 'b'.repeat(64), contextTokens: 10000, maxOutputTokens: 1000 },
        preparedProfile: { fingerprint: 'a'.repeat(64), factsRevision: 'b'.repeat(64) },
        resolvedRoute: { workerCapabilities: [] }, efforts: { values: [], model_default: null } },
      prepareTargetPlan: async ({ source }) => ({ generation: Number(source.processGeneration || 0) + 1,
        launchPlan: { generation: Number(source.processGeneration || 0) + 1, agentType: 'claude', args: ['--resume', 'resume-1'] } }),
      stageTarget: async () => { enteredStage(); await stageGate; return { ok: true, preparedLeadRoute: { ownership: stagedOwnership } }; },
    });
    const pending = h.svc.request('s1', { model_id: 'target', route_id: 'r1', scope: 'session', ...h.pre() });
    await stageEntered;
    h.svc.cancel('s1');
    releaseStage();
    const result = await pending;
    assert.equal(result.ok, false);
    assert.equal(result.code, 'lead_switch_superseded');
    assert.equal(h.calls.stagedCleanup.length, 1);
    assert.equal(h.calls.stagedCleanup[0].stagedTarget.preparedLeadRoute.ownership.token, stagedOwnership.token);
    assert.equal(h.calls.stagedCleanup[0].stagedTarget.preparedLeadRoute.ownership.processGeneration, stagedOwnership.processGeneration);
  });

  S.test('restart rehydrates only the exact host receipt for an awaiting target and preserves requested effort/scope', async () => {
    const profileFingerprint = 'f'.repeat(64);
    const factsRevision = 'a'.repeat(64);
    const targetThreadId = '01234567-89ab-cdef-0123-456789abcdef';
    const ownership = { token: `ctml_${'e'.repeat(32)}`, processGeneration: 5,
      transitionId: 'transition-restart-1', staged: true, routeId: 'r1', model: 'target-model',
      providerThreadId: targetThreadId, profileFingerprint, factsRevision };
    const h = harness({ info: { type: 'pty', agent: 'codex', modelId: 'target-model', routeId: 'r1',
      providerThreadId: targetThreadId, processGeneration: 5, live: true, tokenOwnership: ownership },
    });
    const transition = { transitionId: 'transition-restart-1', revision: 5, state: 'awaiting_turn',
      sourceGeneration: 4, targetGeneration: 5, targetRecipeId: 'transition-restart-1:target',
      profileFingerprint, sourceRecipe: { id: 'transition-restart-1:source', sessionId: 's1',
        providerThreadId: 'source-thread', harness: 'codex-cli', processGeneration: 4,
        routeId: null, wireModelId: 'gpt-6.1-sol', profileFingerprint: null },
      targetRecipe: { id: 'transition-restart-1:target', sessionId: 's1', providerThreadId: targetThreadId,
        harness: 'codex-cli', processGeneration: 5, routeId: 'r1', wireModelId: 'target-model',
        profileFingerprint, factsRevision, contextTokens: 1000000 },
      request: { modelId: 'target-model', effort: 'high', scope: 'session+default', effortOnly: false },
      checkpoint: JSON.stringify({ id: 'source-turn', kind: 'codex-last-turn', contentDigest: 'b'.repeat(64) }),
    };
    const adopted = h.svc.adoptAwaitingTransition({ sessionId: 's1', transition, actual: {
      sessionId: 's1', processGeneration: 5, providerThreadId: targetThreadId,
      routeId: 'r1', wireModelId: 'target-model', profileFingerprint, factsRevision,
      transitionId: 'transition-restart-1',
    }, routeOwnership: ownership });
    assert.equal(adopted.ok, true);
    assert.equal(h.svc.get('s1').state, 'awaiting_turn');
    assert.equal(h.svc.get('s1').effort, 'high');
    assert.equal(h.svc.get('s1').scope, 'session+default');
    assert.equal(h.svc.wantsObservation('s1'), true);
    assert.equal(h.svc.adoptAwaitingTransition({ sessionId: 's1', transition, actual: {
      sessionId: 's1', processGeneration: 5, providerThreadId: 'source-thread', routeId: 'r1',
      wireModelId: 'target-model', profileFingerprint, factsRevision, transitionId: 'transition-restart-1',
    }, routeOwnership: ownership }).reason, 'transition_host_receipt_mismatch');
  });

  S.test('queued -> relaunching -> awaiting_turn -> applied, one park + one restore carrying the one-shot override', async () => {
    const h = harness();
    const res = await h.svc.request('s1', h.pick());
    assert.equal(res.ok, true);
    assert.equal(res.request.state, 'relaunching');
    await h.svc.settled('s1');
    assert.equal(h.svc.get('s1').state, 'awaiting_turn');
    assert.ok(h.svc.get('s1').relaunched_at > h.svc.get('s1').requested_at);
    assert.equal(h.calls.park.length, 1);
    assert.deepEqual(h.calls.park[0].opts, { manual: true, relaunch: true, reason: 'model', sourceProviderThreadId: 'resume-1' });
    assert.equal(h.calls.restore.length, 1);
    assert.deepEqual(h.calls.restore[0].opts, { launchModelOverride: 'claude-sonnet-5-2', source: 'lead-model' });
    const at = h.svc.get('s1').relaunched_at + 5;
    const out = await h.svc.observe('s1', { model: 'claude-sonnet-5-2', source: 'transcript:turn', observedAtMs: at });
    assert.deepEqual(out, { settled: true, state: 'applied' });
    const req = h.svc.get('s1');
    assert.equal(req.state, 'applied');
    assert.equal(req.reason, null);
    assert.equal(req.observed_model, 'claude-sonnet-5-2');
    assert.equal(req.observed_source, 'transcript:turn');
    assert.ok(req.settled_at > 0);
    assert.deepEqual(h.calls.broadcast.map(({ request }) => ({ state: request.state, phase: request.phase, cancellable: request.cancellable })), [
      { state: 'preparing', phase: 'preparing', cancellable: true },
      { state: 'queued', phase: 'verified', cancellable: true },
      { state: 'relaunching', phase: 'handing_off', cancellable: true },
      { state: 'awaiting_turn', phase: 'awaiting_turn', cancellable: true },
      { state: 'awaiting_turn', phase: 'awaiting_turn', cancellable: false },
      { state: 'applied', phase: 'committed', cancellable: false },
    ], 'public phases and cancellation ownership are emitted through confirmation');
    assert.ok(h.calls.broadcast.every((m) => m.type === 'lead-model-request'));
  });

  S.test('park and restore receive the same captured cancellation revision and source generation', async () => {
    const h = harness({ info: { type: 'pty', agent: 'claude', modelId: 'claude-opus-5-5', resumeId: 'resume-1', processGeneration: 7, live: true } });
    await h.svc.request('s1', h.pick());
    await h.svc.settled('s1');
    assert.deepEqual(h.calls.fences.map(({ stage, revision, sourceGeneration }) => ({ stage, revision, sourceGeneration })), [
      { stage: 'park', revision: 1, sourceGeneration: 7 },
      { stage: 'restore', revision: 1, sourceGeneration: 7 },
    ]);
    assert.equal(h.calls.fences[0].signal, h.calls.fences[1].signal);
    assert.ok(h.calls.fences[0].signal instanceof AbortSignal);
    assert.equal(h.calls.fences[0].signal.aborted, false);
  });

  S.test('a session_not_resumable park refusal fails with the not-resumable sentence', async () => {
    const h = harness({ parkResult: { ok: false, code: 'session_not_resumable' } });
    await h.svc.request('s1', h.pick());
    await h.svc.settled('s1');
    const req = h.svc.get('s1');
    assert.equal(req.state, 'failed');
    assert.equal(req.reason, 'relaunch_failed');
    assert.equal(req.detail, 'This session cannot be restarted because it has no resumable conversation yet.');
    assert.doesNotMatch(req.detail, /session_not_resumable|park_refused/);
    assert.equal(req.park_code, 'session_not_resumable');
    assert.equal(h.calls.restore.length, 0, 'a refused park never restarts');
  });

  S.test('a composer draft refuses the park with a sentence the UI can show verbatim', async () => {
    const h = harness({ parkResult: { ok: false, code: 'session_protected', protections: ['draft'] } });
    await h.svc.request('s1', h.pick());
    await h.svc.settled('s1');
    const req = h.svc.get('s1');
    assert.equal(req.state, 'failed');
    assert.equal(req.reason, 'relaunch_failed');
    assert.equal(req.detail, 'Send or clear the draft in this tab, then try again.');
    assert.doesNotMatch(req.detail, /session_protected|park_refused|\bdraft\)/);
    assert.equal(h.calls.restore.length, 0, 'a refused park never restarts');
    const both = harness({ parkResult: { ok: false, code: 'session_protected', protections: ['draft', 'pinned', 'running'] } });
    await both.svc.request('s1', both.pick());
    await both.svc.settled('s1');
    assert.equal(both.svc.get('s1').detail, 'Send or clear the draft in this tab, then try again. This session is pinned; unpin it to restart.');
    const unknown = harness({ parkResult: { ok: false, code: 'weird_code', protections: [] } });
    await unknown.svc.request('s1', unknown.pick());
    await unknown.svc.settled('s1');
    assert.equal(unknown.svc.get('s1').detail, 'The session could not be restarted right now. Try again in a moment.');
  });

  S.test('failed states are reachable: park refused, restore not started, restore threw, deadline', async () => {
    let h = harness({ parkResult: { ok: false, code: 'session_protected', protections: ['draft'] } });
    await h.svc.request('s1', h.pick());
    await h.svc.settled('s1');
    assert.equal(h.svc.get('s1').state, 'failed');
    assert.equal(h.svc.get('s1').reason, 'relaunch_failed');
    assert.equal(h.svc.get('s1').detail, 'Send or clear the draft in this tab, then try again.', 'a user-facing sentence, not an internal code');
    assert.deepEqual(h.svc.get('s1').protections, ['draft']);
    assert.equal(h.calls.restore.length, 0, 'a refused park never restarts');

    h = harness({ restoreResult: false });
    await h.svc.request('s1', h.pick());
    await h.svc.settled('s1');
    assert.equal(h.svc.get('s1').reason, 'relaunch_failed');

    h = harness({ restoreError: new Error('spawn exploded') });
    await h.svc.request('s1', h.pick());
    await h.svc.settled('s1');
    assert.equal(h.svc.get('s1').reason, 'relaunch_failed');
    assert.equal(h.svc.get('s1').detail, 'The session could not be restarted: spawn exploded The captured source provider was restored.');

    h = harness({ restoreResult: () => new Promise(() => {}) });
    await h.svc.request('s1', h.pick());
    assert.equal(h.timers.length, 1);
    assert.equal(h.timers[0].ms, 1000);
    h.timers[0].fn(); // the relaunch deadline fires while restore never answers
    await h.svc.settled('s1');
    assert.equal(h.svc.get('s1').state, 'failed');
    assert.match(h.svc.get('s1').detail, /did not finish/);
    // The request is already failed: nothing a late step does may move it again.
    assert.equal(h.svc.get('s1').reason, 'relaunch_failed');
  });

  S.test('a switch that failed before the source was parked does not block the next pick as recovery_in_flight', async () => {
    // A restore-protected park was requeued, the retry failed its pre-park history check, and every
    // later pick got 409 lead_switch_recovery_in_flight although nothing had been parked or started.
    const h = harness({ parkResult: { ok: false, code: 'session_protected', protections: ['draft'] } });
    await h.svc.request('s1', h.pick());
    await h.svc.settled('s1');
    assert.equal(h.svc.get('s1').state, 'failed');
    assert.equal(h.calls.restore.length, 0, 'nothing was started, so nothing needs recovery');
    h.state.parkResult = { ok: true };
    const res = await h.svc.request('s1', h.pick('claude-opus-5-5', 'session', { client_request_id: 'c2' }));
    assert.notEqual(res.code, 'lead_switch_recovery_in_flight');
    await h.svc.settled('s1');
    assert.equal(h.svc.get('s1').state, 'awaiting_turn', 'the next pick hands off normally');
  });

  S.test('a parked placeholder is restored without a park; awaiting target rejects a second pick until explicit recovery', async () => {
    const h = harness({ info: { type: 'pty', agent: 'codex', resumeId: 't-1', live: false } });
    await h.svc.request('s1', h.pick('gpt-5.6-terra'));
    await h.svc.settled('s1');
    assert.equal(h.calls.park.length, 0);
    assert.equal(h.calls.restore.length, 1);
    // An uncommitted target owns the provider lifetime until confirmed or explicitly recovered.
    const second = await h.svc.request('s1', h.pick('gpt-5.6-sol', 'session', { client_request_id: 'c2' }));
    assert.equal(second.ok, false);
    assert.equal(second.code, 'lead_switch_recovery_required');
    assert.equal(h.svc.get('s1').state, 'awaiting_turn');
    assert.equal(h.calls.recovery.length, 0, 'a second pick cannot silently capture the uncommitted target as source');
    h.svc.cancel('s1');
    await h.svc.settled('s1');
    assert.equal(h.calls.recovery.length, 1, 'explicit cancellation restores the captured source lifetime');
  });

  S.test('refusals map to the documented codes', async () => {
    const h = harness();
    const cases = [
      // Every row refuses on the TARGET layer, before the canonical capture is read, so a body built
      // once here is still exactly what the caller would submit.
      [{ type: 'memda', agent: null }, h.pick(), 409, 'lead_switch_unsupported', 'memda'],
      [{ type: 'pty', agent: null }, h.pick(), 409, 'lead_switch_unsupported', 'shell'],
      [{ type: 'pty', agent: 'gemini', resumeId: 'g' }, h.pick(), 409, 'lead_switch_unsupported', 'agent_unknown'],
      [{ type: 'pty', agent: 'claude', resumeId: '' }, h.pick(), 409, 'lead_switch_unsupported', 'no_resume_id'],
      [{ type: 'pty', agent: 'claude', resumeId: 'r', live: true }, h.pick('gpt-5.6-terra'), 400, 'lead_model_not_switchable'],
      [{ type: 'pty', agent: 'claude', resumeId: 'r', live: true }, h.pick('claude-sonnet-5-2', 'session+default'), 400, 'lead_default_unsupported'],
      [{ type: 'pty', agent: 'claude', resumeId: 'r', live: true }, h.pick('claude-sonnet-5-2', 'forever'), 400, 'invalid_scope'],
      [{ type: 'pty', agent: 'claude', resumeId: 'r', live: true }, h.pick('--dangerously-skip-permissions'), 400, 'invalid_model_id'],
      [{ type: 'pty', agent: 'claude', resumeId: 'r', live: true }, { scope: 'session', ...h.pre() }, 400, 'invalid_model_id'],
    ];
    for (const [info, body, status, code, reason] of cases) {
      h.state.info = info;
      const res = await h.svc.request('s1', body);
      assert.equal(res.ok, false, code);
      assert.equal(res.status, status, code);
      assert.equal(res.code, code);
      if (reason) assert.equal(res.reason, reason);
    }
    const missing = await h.svc.request('nope', h.pick());
    assert.equal(missing.status, 404);
    assert.equal(h.calls.park.length + h.calls.restore.length, 0, 'no refusal touches the session');
    // Claude aliases are switchable; a Codex lead has no model-id check.
    h.state.info = { type: 'pty', agent: 'claude', resumeId: 'r', live: true,
      launchEnvironment: { state: 'captured', values: {} } };
    assert.equal((await h.svc.request('s1', h.pick('sonnet'))).ok, true);
  });

  // The ONE model-id rule
  // admits the two catalog prefixes the vendors document — Portkey `@slug/model` and the OpenRouter
  // `~vendor/x-latest` alias — and still refuses a leading dash, which is the WHOLE reason the rule
  // exists (an argv operand must never be parsed as an option). The `--dangerously-skip-permissions`
  // row above stays 400 invalid_model_id: this test re-states it here so the pair cannot drift apart.
  S.test('a routed pick whose model id is a @catalog or ~latest id passes validation; a dash-led id is still refused', async () => {
    for (const modelId of ['@modal/deepseek-v4p1-flash', '~deepseek/deepseek-flash-latest']) {
      const h = harness();
      const res = await h.svc.request('s1', h.routedPick(modelId));
      assert.notEqual(res.code, 'invalid_model_id', `${modelId} must reach route resolution: ${JSON.stringify(res)}`);
      // …and it really did reach route resolution: this harness's own resolver is unconfigured, so
      // the ONLY refusal left is the ROUTE one — the model id itself was never the problem.
      assert.equal(res.code, 'lead_route_invalid', modelId);
      assert.equal(res.reason, 'proxy_unconfigured', modelId);
      assert.equal(h.calls.park.length + h.calls.restore.length, 0, 'a route refusal never parks');
      const resolved = [];
      const observer = harness({ resolveLeadRoute: (_agent, _routeId, requestedModel) => { resolved.push(requestedModel);
        return { ok: false, reason: 'route_not_servable' }; } });
      await observer.svc.request('s1', observer.routedPick(modelId));
      assert.deepEqual(resolved, [modelId], 'the @/~ id is what the route resolver is asked to serve');
    }
    // The leading-dash refusal is unchanged, through the same service.
    const dash = harness();
    const refused = await dash.svc.request('s1', dash.routedPick('--dangerously-skip-permissions'));
    assert.equal(refused.ok, false);
    assert.equal(refused.status, 400);
    assert.equal(refused.code, 'invalid_model_id');
    assert.equal((await dash.svc.request('s1', dash.routedPick('-m'))).code, 'invalid_model_id');
    assert.equal((await dash.svc.request('s1', dash.routedPick('-'))).code, 'invalid_model_id');
    assert.equal(dash.calls.park.length + dash.calls.restore.length, 0, 'no refusal touches the session');
  });

  S.test('a live session with no CANONICAL thread cannot start a conditional Apply; a parked one is refused', async () => {
    // DELIBERATE CHANGE: a live lead with no provider thread has no canonical four-core
    // owner, and an unknown physical owner can never authorize a NEW conditional action -- the
    // request refuses owner_not_ready with zero park/restore instead of relaunching fresh. The
    // fresh-relaunch behaviour itself stays covered by tests/park-fresh-relaunch.test.js.
    const live = harness({ info: { type: 'pty', agent: 'claude', modelId: 'claude-opus-5-5', resumeId: '', live: true, pty: { write: () => {} } } });
    const submitted = { model_id: 'claude-sonnet-5-2', scope: 'session', client_request_id: 'c1',
      expected_owner: { ctmSessionId: 's1', agentType: 'claude', providerSessionId: 'any-thread', processGeneration: 0 },
      expected_intent_revision: 0 };
    const accepted = await live.svc.request('s1', submitted);
    assert.equal(accepted.ok, false, JSON.stringify(accepted));
    assert.equal(accepted.status, 409);
    assert.equal(accepted.code, 'owner_not_ready');
    assert.equal(live.calls.park.length + live.calls.restore.length, 0, 'an ownerless source is never parked');

    const parked = harness({ info: { type: 'pty', agent: 'claude', resumeId: '', live: false } });
    // The submitted precondition must be WELL-FORMED even though the actual session has no canonical
    // owner, so this exercises the downstream unsupported/no_resume_id refusal rather than a
    // malformed-precondition refusal.
    const refused = await parked.svc.request('s1', { model_id: 'claude-sonnet-5-2', scope: 'session',
      client_request_id: 'c1',
      expected_owner: { ctmSessionId: 's1', agentType: 'claude', providerSessionId: 'any-thread', processGeneration: 0 },
      expected_intent_revision: 0 });
    assert.equal(refused.ok, false);
    assert.equal(refused.status, 409);
    assert.equal(refused.code, 'lead_switch_unsupported');
    assert.equal(refused.reason, 'no_resume_id');
  });

  S.test('codex session+default writes the default after applied; a failed write keeps applied with default_write_failed', async () => {
    let h = harness({ info: { type: 'pty', agent: 'codex', resumeId: 't', live: true } });
    await h.svc.request('s1', h.pick('gpt-5.6-terra', 'session+default'));
    await h.svc.settled('s1');
    const at = h.svc.get('s1').relaunched_at + 1;
    await h.svc.observe('s1', { model: 'gpt-5.6-terra', source: 'codex:turn-context', observedAtMs: at });
    assert.deepEqual(h.calls.defaults, ['gpt-5.6-terra']);
    assert.equal(h.svc.get('s1').state, 'applied');
    assert.equal(h.svc.get('s1').reason, null);

    h = harness({ info: { type: 'pty', agent: 'codex', resumeId: 't', live: true }, defaultResult: { state: 'failed', error: 'config is read-only' } });
    await h.svc.request('s1', h.pick('gpt-5.6-terra', 'session+default'));
    await h.svc.settled('s1');
    await h.svc.observe('s1', { model: 'gpt-5.6-terra', source: 'codex:turn-context', observedAtMs: h.svc.get('s1').relaunched_at + 1 });
    assert.equal(h.svc.get('s1').state, 'applied', 'the session switch stays applied');
    assert.equal(h.svc.get('s1').reason, 'default_write_failed');
    assert.match(h.svc.get('s1').detail, /config is read-only/);

    // scope 'session' never writes the default; a mismatch never writes it either.
    h = harness({ info: { type: 'pty', agent: 'codex', resumeId: 't', live: true } });
    await h.svc.request('s1', h.pick('gpt-5.6-terra', 'session'));
    await h.svc.settled('s1');
    await h.svc.observe('s1', { model: 'gpt-5.6-terra', source: 'codex:turn-context', observedAtMs: h.svc.get('s1').relaunched_at + 1 });
    assert.deepEqual(h.calls.defaults, []);
  });

  S.test('a lead switch never writes to the PTY (no PTY dependency exists; sources contain no input path)', async () => {
    const h = harness();
    await h.svc.request('s1', h.pick());
    await h.svc.settled('s1');
    await h.svc.observe('s1', { model: 'claude-sonnet-5-2', source: 'transcript:turn', observedAtMs: h.svc.get('s1').relaunched_at + 1 });
    assert.deepEqual(h.calls.pty, [], 'the PTY writer spy saw nothing');
    for (const file of ['lead-model-switch.js', 'lead-model-request.js', 'lead-model-switch-runtime.js', 'lead-model-observer.js', 'launch-model-override.js', 'codex-default-model.js']) {
      const src = (file === 'lead-model-switch.js' ? require('../../helpers/source-slice').readLogicalSource('packages/ctm/lib/lead-model-switch.js') : fs.readFileSync(path.join(S.__dirname, '..', 'lib', file), 'utf8')).replace(/\/\/.*$/gm, ''); // split entry: read the logical source, not the loader
      assert.doesNotMatch(src, /_writeLifecyclePty|\.write\(\s*['"`]\/model|ptyProcess\.write|handleInput|\/model\\r|\/model\\n/, `${file} must not type into a PTY`);
    }
  });

  S.test('busy -> queued (no park), the idle edge fires once, cancel works until relaunching', async () => {
    const h = harness({ idle: false });
    const res = await h.svc.request('s1', h.pick());
    assert.equal(res.request.state, 'queued');
    assert.equal(h.calls.park.length, 0);
    await h.svc.notifyStatus('s1'); // still busy
    assert.equal(h.svc.get('s1').state, 'queued');
    h.state.idle = true;
    await Promise.all([h.svc.notifyStatus('s1'), h.svc.notifyStatus('s1'), h.svc.notifyStatus('s1')]);
    await h.svc.settled('s1');
    assert.equal(h.calls.park.length, 1, 'three simultaneous idle edges still fire once');
    assert.equal(h.calls.restore.length, 1);
    assert.equal(h.svc.get('s1').state, 'awaiting_turn');

    // cancel: queued -> cancelled, and the cancelled request never fires.
    const c = harness({ idle: false });
    await c.svc.request('s1', c.pick());
    const cancelled = c.svc.cancel('s1');
    assert.equal(cancelled.ok, true);
    assert.equal(cancelled.request.state, 'cancelled');
    c.state.idle = true;
    await c.svc.notifyStatus('s1');
    assert.equal(c.calls.park.length, 0);

    // cancel aborts the active revision; a different pick waits for source recovery.
    const r = harness({ restoreResult: () => new Promise(() => {}) });
    await r.svc.request('s1', r.pick());
    assert.equal(r.svc.get('s1').state, 'relaunching');
    const cancelledInFlight = r.svc.cancel('s1');
    assert.equal(cancelledInFlight.ok, true);
    assert.equal(cancelledInFlight.request.state, 'cancelled');
    await r.svc.settled('s1');
    assert.equal(r.timers[0].cleared, true, 'abort ends the relaunch race and clears its deadline timer immediately');
    assert.equal(r.calls.recovery.length, 1, 'a cancelled handoff restores the captured source lifetime');
  });

  S.test('idle edge bursts perform bounded coalesced reads without a self-sustaining microtask drain', async () => {
    let h;
    let reads = 0;
    h = harness({ idle: () => {
      reads += 1;
      void h.svc.notifyStatus('s1');
      return true;
    } });
    const result = await h.svc.request('s1', h.pick());
    assert.equal(result.request.state, 'relaunching');
    await h.svc.settled('s1');
    assert.ok(reads >= 1 && reads <= 2, 'one burst gets one idle read and at most one coalesced follow-up');
    assert.equal(h.calls.park.length, 1);
    assert.equal(h.calls.restore.length, 1);
  });

  S.test('a pick during queued supersedes it; a park refusal that is only "busy" goes back to queued, then fires on the next edge', async () => {
    const h = harness({ idle: false });
    await h.svc.request('s1', h.pick('claude-sonnet-5-2'));
    await h.svc.request('s1', h.pick('claude-opus-5-5', 'session', { client_request_id: 'c2' }));
    assert.equal(h.svc.get('s1').model_id, 'claude-opus-5-5');
    assert.equal(h.calls.broadcast.filter((m) => m.request.reason === 'superseded').length, 1);

    h.state.idle = true;
    h.state.parkResult = { ok: false, code: 'session_protected', protections: ['running'] };
    await h.svc.notifyStatus('s1');
    await h.svc.settled('s1');
    assert.equal(h.svc.get('s1').state, 'queued', 'turned busy between the idle check and the park: back to queued');
    assert.equal(h.calls.restore.length, 0);
    h.state.parkResult = { ok: true };
    await h.svc.notifyStatus('s1');
    await h.svc.settled('s1');
    assert.equal(h.svc.get('s1').state, 'awaiting_turn');
    assert.equal(h.calls.restore.length, 1);
  });

  S.test('transition journal stays verified across a transient park refusal and hands off once on retry', async () => {
    const h = harness({
      parkResult: { ok: false, code: 'session_protected', protections: ['running'] },
      resolveLeadRoute: { ok: true, routeId: 'r1', model: 'target-model', display: 'Target', contextWindow: 10000,
        profileFingerprint: 'f'.repeat(64), factsRevision: 'a'.repeat(64),
        deployment: { providerId: 'p1', factsRevision: 'a'.repeat(64), contextTokens: 10000, maxOutputTokens: 1000 },
        preparedProfile: { fingerprint: 'f'.repeat(64), factsRevision: 'a'.repeat(64) },
        resolvedRoute: { workerCapabilities: [] }, efforts: { values: [], model_default: null } },
    });
    await h.svc.request('s1', { model_id: 'target-model', route_id: 'r1', scope: 'session', ...h.pre() });
    await h.svc.settled('s1');
    assert.equal(h.svc.get('s1').state, 'queued');
    assert.deepEqual(h.calls.journal, ['preparing', 'verified'], 'a refused park cannot commit an irreversible handing_off phase');
    h.state.parkResult = { ok: true };
    await h.svc.notifyStatus('s1');
    await h.svc.settled('s1');
    assert.equal(h.svc.get('s1').state, 'awaiting_turn');
    assert.deepEqual(h.calls.journal, ['preparing', 'verified', 'handing_off', 'awaiting_turn']);
  });

  S.test('a restore-protected park refusal carries a retryAt and the request arms one wake-up timer', async () => {
    const h = harness({ idle: true });
    const T = h.now() + 60_000;
    h.state.parkResult = { ok: false, code: 'session_protected', protections: ['restore'], retryAt: T };
    await h.svc.request('s1', h.pick('claude-sonnet-5-2'));
    await h.svc.settled('s1');
    const queued = h.svc.get('s1');
    assert.equal(queued.state, 'queued', 'a restore protection is transient: the request waits');
    assert.equal(queued.detail, 'Waiting for CTM to finish restoring sessions after startup.');
    assert.equal(h.calls.restore.length, 0, 'the refused park never restarted the session');
    // The retry timer is the one arm the requeue leaves un-cleared (the relaunch deadline cleared its own).
    const pending = h.timers.filter((t) => !t.cleared);
    assert.equal(pending.length, 1, 'exactly one wake-up timer is armed');
    assert.ok(pending[0].ms > 0 && pending[0].ms <= 60_000, 'the timer fires at retryAt - now, never later');
    // No status edge arrives: only the timer can wake the request.
    h.state.parkResult = { ok: true };
    pending[0].fn();
    await h.svc.settled('s1');
    assert.equal(h.svc.get('s1').state, 'awaiting_turn', 'the timer re-ran the idle check and relaunched');
    assert.equal(h.calls.restore.length, 1, 'the session restarted exactly once');
    // A second call to the same callback must not relaunch again.
    pending[0].fn();
    await h.svc.settled('s1');
    assert.equal(h.calls.restore.length, 1, 'a timer fires at most once per arm');
  });

  S.test('a busy-only park refusal with no retryAt arms no timer', async () => {
    const h = harness({ idle: true, parkResult: { ok: false, code: 'session_protected', protections: ['running'] } });
    await h.svc.request('s1', h.pick('claude-sonnet-5-2'));
    await h.svc.settled('s1');
    assert.equal(h.svc.get('s1').state, 'queued');
    assert.equal(h.svc.get('s1').detail, 'Waiting until the session is idle.');
    assert.equal(h.timers.filter((t) => !t.cleared).length, 0, 'no retryAt means no timer');
  });

  S.test('cancel, supersede and a settled request each clear the wake-up timer', async () => {
    // cancel: queued -> cancelled, and the armed timer no longer fires.
    let h = harness({ idle: true, parkResult: { ok: false, code: 'session_protected', protections: ['restore'], retryAt: 70_000 } });
    await h.svc.request('s1', h.pick());
    await h.svc.settled('s1');
    const armed = h.timers.find((t) => !t.cleared && t.ms > 0);
    assert.ok(armed, 'a retry timer is armed');
    assert.equal(h.svc.cancel('s1').request.state, 'cancelled');
    assert.equal(armed.cleared, true, 'cancel clears the wake-up timer');
    h.state.idle = true;
    h.state.parkResult = { ok: true };
    armed.fn(); // even if it did fire, the settled request must not relaunch
    await h.svc.settled('s1');
    assert.equal(h.calls.restore.length, 0, 'a cancelled request never restarts');

    // supersede: a newer pick replaces the queued one and clears its timer.
    h = harness({ idle: true, parkResult: { ok: false, code: 'session_protected', protections: ['restore'], retryAt: 70_000 } });
    await h.svc.request('s1', h.pick('claude-sonnet-5-2'));
    await h.svc.settled('s1');
    const first = h.timers.find((t) => !t.cleared && t.ms > 0);
    assert.ok(first, 'the first request armed a timer');
    h.state.parkResult = { ok: true };
    await h.svc.request('s1', h.pick('claude-opus-5-5', 'session', { client_request_id: 'c2' }));
    await h.svc.settled('s1');
    assert.equal(first.cleared, true, 'supersede clears the replaced request timer');
    assert.equal(h.svc.get('s1').state, 'awaiting_turn');

    // applied: an idle edge relaunches, the observation settles `applied`, the timer is cleared.
    h = harness({ idle: true, parkResult: { ok: false, code: 'session_protected', protections: ['restore'], retryAt: 70_000 } });
    await h.svc.request('s1', h.pick('claude-sonnet-5-2'));
    await h.svc.settled('s1');
    const appliedTimer = h.timers.find((t) => !t.cleared && t.ms > 0);
    h.state.parkResult = { ok: true };
    await h.svc.notifyStatus('s1'); // a status edge wins the race against the timer
    await h.svc.settled('s1');
    await h.svc.observe('s1', { model: 'claude-sonnet-5-2', source: 'transcript:turn', observedAtMs: h.svc.get('s1').relaunched_at + 5 });
    assert.equal(h.svc.get('s1').state, 'applied');
    assert.equal(appliedTimer.cleared, true, 'applied clears the wake-up timer');

    // failed: a refused relaunch after the timer fires settles `failed`; the timer is spent (it
    // disarms itself in its own callback), so a second call is a no-op.
    h = harness({ idle: true, parkResult: { ok: false, code: 'session_protected', protections: ['restore'], retryAt: 70_000 } });
    await h.svc.request('s1', h.pick('claude-sonnet-5-2'));
    await h.svc.settled('s1');
    const failedTimer = h.timers.find((t) => !t.cleared && t.ms > 0);
    h.state.parkResult = { ok: false, code: 'session_protected', protections: ['draft'] };
    failedTimer.fn();
    await h.svc.settled('s1');
    assert.equal(h.svc.get('s1').state, 'failed');
    const parks = h.calls.park.length;
    failedTimer.fn(); // a spent timer fires at most once per arm
    await h.svc.settled('s1');
    assert.equal(h.calls.park.length, parks, 'a spent timer never relaunches again');
  });

  S.test('a busy-only park refusal with no retryAt arms no timer', async () => {
    const h = harness();
    await h.svc.request('s1', h.pick('claude-sonnet-5-2'));
    await h.svc.settled('s1');
    const t0 = h.svc.get('s1').relaunched_at;
    const ignored = [
      { model: 'claude-sonnet-5-2', source: 'hook:PostModelSwitch', observedAtMs: t0 + 100 },
      { model: 'claude-sonnet-5-2', source: 'hook:SessionStart', observedAtMs: t0 + 100 },
      { model: 'claude-sonnet-5-2', source: 'transcript:identity', observedAtMs: t0 + 100 },
      { model: 'claude-sonnet-5-2', source: 'codex:turn-context', observedAtMs: t0 + 100 },
      { model: 'claude-sonnet-5-2', source: 'transcript:turn', observedAtMs: t0 - 1 },
      { model: 'claude-sonnet-5-2', source: 'transcript:turn', observedAtMs: t0 },
      { model: 'claude-sonnet-5-2', source: 'transcript:turn', observedAtMs: NaN },
      { model: '', source: 'transcript:turn', observedAtMs: t0 + 5 },
    ];
    for (const obs of ignored) {
      const out = await h.svc.observe('s1', obs);
      assert.equal(out.settled, false, JSON.stringify(obs));
      assert.equal(h.svc.get('s1').state, 'awaiting_turn');
    }
    assert.equal(h.svc.get('s1').observed_model, null);
    await h.svc.observe('s1', { model: 'claude-sonnet-5-2', source: 'transcript:turn', observedAtMs: t0 + 1 });
    assert.equal(h.svc.get('s1').state, 'applied');
    // after settling, nothing moves it again.
    await h.svc.observe('s1', { model: 'claude-opus-5-5', source: 'transcript:turn', observedAtMs: t0 + 50 });
    assert.equal(h.svc.get('s1').state, 'applied');
    assert.deepEqual(TURN_SOURCES, { claude: 'transcript:turn', codex: 'codex:turn-context' });
  });

  S.test('a different model on the first post-relaunch turn is failed:model_mismatch and kept (never recovered)', async () => {
    let releaseRecovery;
    const h = harness({ recoveryGate: new Promise((resolve) => { releaseRecovery = resolve; }) });
    await h.svc.request('s1', h.pick('claude-sonnet-5-2'));
    await h.svc.settled('s1');
    await h.svc.observe('s1', { model: 'claude-opus-5-5', source: 'transcript:turn', observedAtMs: h.svc.get('s1').relaunched_at + 1 });
    assert.equal(h.svc.get('s1').phase, 'failed');
    assert.equal(h.svc.get('s1').failure_detail, 'The session is running claude-opus-5-5; CTM keeps it.');
    releaseRecovery();
    await h.svc.settled('s1');
    const req = h.svc.get('s1');
    assert.equal(req.state, 'failed');
    assert.equal(req.reason, 'model_mismatch');
    assert.equal(req.observed_model, 'claude-opus-5-5');
    assert.equal(req.detail, 'The session is running claude-opus-5-5; CTM keeps it.');
  });

  S.test('concurrent matching turn confirmations commit once and never downgrade an applied request', async () => {
    let release;
    let markStarted;
    const started = new Promise((resolve) => { markStarted = resolve; });
    const h = harness();
    h.state.commitGate = new Promise((resolve) => { release = resolve; });
    h.state.commitStarted = markStarted;
    await h.svc.request('s1', h.pick('claude-sonnet-5-2'));
    await h.svc.settled('s1');
    const observation = { model: 'claude-sonnet-5-2', source: 'transcript:turn', observedAtMs: h.svc.get('s1').relaunched_at + 1 };
    const first = h.svc.observe('s1', observation);
    await started;
    assert.equal(h.svc.get('s1').cancellable, false);
    assert.equal(h.svc.cancel('s1').code, 'lead_transition_committing');
    const supersedingPick = await h.svc.request('s1', h.pick('claude-opus-5-5', 'session', { client_request_id: 'during-commit' }));
    assert.equal(supersedingPick.code, 'lead_transition_committing');
    assert.equal(h.calls.recovery.length, 0, 'neither cancel nor a new pick starts source recovery while the durable owner commit is active');
    const second = h.svc.observe('s1', { ...observation, observedAtMs: observation.observedAtMs + 1 });
    release();
    assert.deepEqual(await Promise.all([first, second]), [
      { settled: true, state: 'applied' }, { settled: true, state: 'applied', ignored: 'confirmation_already_settled' },
    ]);
    assert.equal(h.calls.commitAttempts, 1);
    assert.equal(h.svc.get('s1').state, 'applied');
  });

  // -------------------------------------------------------------------------------------------
  // A Claude first
  // turn the API REFUSED is a typed FAILED-TURN fact, not silence. Fixture rows are the observed
  // transcript shapes with every id replaced: a refusal carries `isApiErrorMessage:true` and a
  // numeric `apiErrorStatus`; a transient one carries `isApiErrorMessage:true` and no status.
  // -------------------------------------------------------------------------------------------
  S.registerFailedFirstTurnCases({
    assert: assert,
    createClaudeModelTruth: S.registrationGlobals.createClaudeModelTruth,
    fs: fs,
    harness: harness,
    leadModelObserver: leadModelObserver,
    modelAdapters: S.modelAdapters,
    os: S.registrationGlobals.os,
    path: path,
    reduceModelObservation: S.reduceModelObservation,
    test: S.test,
  });

  // A native owner's collector result (lib/coding-session-model-adapters.js): no modelTruth /
  // turnContext, just the typed observations[].
  const nativeObs = (extra) => ({
    ctmSessionId: 's1', agentType: 'claude', providerSessionId: 'resume-1', processGeneration: 0,
    kind: 'completed-turn', value: 'claude-sonnet-5-2', providerId: null, selectionKind: 'concrete',
    effort: null, source: 'transcript:turn', observedAtMs: 1, sourceRevision: 'turn-native-1', outcome: null, ...extra,
  });

  S.test('native observations: turnObservationFrom reads the newest matching completed turn (Claude, no outcome)', () => {
    const { turnObservationFrom } = leadModelObserver;
    const result = { observations: [
      nativeObs({ kind: 'selection', value: 'deepseek-v4p1-flash', source: 'transcript:identity', observedAtMs: 3000 }),
      nativeObs({ value: 'deepseek-v4p1-flash', effort: 'low', observedAtMs: 2000 }),
      nativeObs({ value: 'claude-opus-5-5', observedAtMs: 1000 }),
    ] };
    const obs = turnObservationFrom({ agentType: 'claude' }, result);
    assert.deepEqual(obs, { model: 'deepseek-v4p1-flash', effort: 'low', source: 'transcript:turn', observedAtMs: 2000, processGeneration: 0, providerThreadId: 'resume-1', turnId: 'turn-native-1' });
    assert.equal('outcome' in obs, false, 'a Claude observation never carries an outcome');
  });

  S.test('native observations: turnObservationFrom reads a Codex completed turn and marks it completed', () => {
    const { turnObservationFrom } = leadModelObserver;
    const result = { observations: [
      nativeObs({ agentType: 'codex', source: 'codex:thread-settings', kind: 'resolved', value: 'gpt-5.6-terra', observedAtMs: 1500 }),
      nativeObs({ agentType: 'codex', source: 'codex:turn-context', value: 'gpt-6-luna', effort: 'high', observedAtMs: 4000, outcome: 'completed' }),
    ] };
    assert.deepEqual(turnObservationFrom({ agentType: 'codex' }, result),
      { model: 'gpt-6-luna', effort: 'high', source: 'codex:turn-context', observedAtMs: 4000, outcome: 'completed', error: null, processGeneration: 0, providerThreadId: 'resume-1', turnId: 'turn-native-1' });
    // A bare codex observation (no outcome) still confirms: native only emits completed turns.
    assert.equal(turnObservationFrom({ agentType: 'codex' }, { observations: [nativeObs({ agentType: 'codex', source: 'codex:turn-context', value: 'm', observedAtMs: 9, outcome: null })] }).outcome, 'completed');
  });

  S.test('native observations: no completed turn, a wrong-source turn, or a non-string value give null', () => {
    const { turnObservationFrom } = leadModelObserver;
    assert.equal(turnObservationFrom({ agentType: 'claude' }, { observations: [] }), null, 'no observations');
    assert.equal(turnObservationFrom({ agentType: 'claude' }, { observations: [nativeObs({ kind: 'selection', source: 'transcript:identity' })] }), null, 'no completed-turn');
    assert.equal(turnObservationFrom({ agentType: 'claude' }, { observations: [nativeObs({ source: 'gemini:transcript-turn' })] }), null, 'wrong source for a claude item');
    assert.equal(turnObservationFrom({ agentType: 'codex' }, { observations: [nativeObs({ agentType: 'codex', source: 'transcript:turn' })] }), null, 'wrong source for a codex item');
    assert.equal(turnObservationFrom({ agentType: 'claude' }, { observations: [nativeObs({ value: '' })] }), null, 'empty value');
    assert.equal(turnObservationFrom({ agentType: 'claude' }, { observations: [nativeObs({ observedAtMs: undefined })] }), null, 'no timestamp to settle on');
    assert.equal(turnObservationFrom({ agentType: 'claude' }, { observations: [null] }), null, 'a malformed entry never matches');
  });

  S.test('a native observations result through wrapResolver settles a pending request (native and routed)', async () => {
    const attachTo = (h) => leadModelObserver.attach({ wants: (id) => h.svc.wantsObservation(id), observe: (id, o) => h.svc.observe(id, o) });
    const settle = async (h) => { for (let i = 0; i < 5 && h.svc.get('s1').state === 'awaiting_turn'; i += 1) await new Promise((r) => setImmediate(r)); };
    // native Claude
    let h = harness();
    await h.svc.request('s1', h.pick('claude-sonnet-5-2'));
    await h.svc.settled('s1');
    assert.equal(h.svc.get('s1').state, 'awaiting_turn');
    attachTo(h);
    try {
      const resolver = leadModelObserver.wrapResolver(async () => [
        { id: 's1', observations: [nativeObs({ value: 'claude-sonnet-5-2', observedAtMs: h.svc.get('s1').relaunched_at + 20 })] },
      ]);
      await resolver([{ id: 's1', agentType: 'claude', owner: { providerSessionId: 'resume-1', processGeneration: 0, routeId: null, profileFingerprint: null, factsRevision: null } }]);
      await settle(h);
      assert.equal(h.svc.get('s1').state, 'applied');
      assert.equal(h.svc.get('s1').observed_source, 'transcript:turn');
    } finally { leadModelObserver.attach(null); }
    // routed gateway model
    h = harness({ resolveLeadRoute: { ok: true, display: 'DeepSeek V4.1 Flash', contextWindow: 1000000, deployment: catalogDeployment, efforts: { values: [], model_default: null } } });
    await h.svc.request('s1', h.routedPick());
    await h.svc.settled('s1');
    assert.deepEqual(h.calls.persistedRoutes, [], 'nothing is stored before the first turn confirms');
    attachTo(h);
    try {
      const resolver = leadModelObserver.wrapResolver(async () => [
        { id: 's1', observations: [nativeObs({ value: 'deepseek-v4p1-flash', observedAtMs: h.svc.get('s1').relaunched_at + 20 })] },
      ]);
      await resolver([{ id: 's1', agentType: 'claude', owner: { providerSessionId: 'resume-1', processGeneration: 0, routeId: 'r1', profileFingerprint: null, factsRevision: catalogDeployment.factsRevision } }]);
      await settle(h);
      assert.equal(h.svc.get('s1').state, 'applied');
      assert.deepEqual(h.calls.persistedRoutes, [['s1', 'claude', { routeId: 'r1', model: 'deepseek-v4p1-flash', display: 'DeepSeek V4.1 Flash', contextWindow: 1000000, profileFingerprint: null, factsRevision: catalogDeployment.factsRevision, processGeneration: 1, transitionId: FIRST_REQUEST_ID }]]);
    } finally { leadModelObserver.attach(null); }
  });

  S.test('effort truth: turnObservationFrom forwards the observed effort for both CLIs', () => {
    const { turnObservationFrom } = leadModelObserver;
    assert.equal(turnObservationFrom({ agentType: 'codex' }, { turnContext: { model: 'm', effort: 'high', observedAtMs: 7000, outcome: 'completed', error: null } }).effort, 'high');
    assert.equal(turnObservationFrom({ agentType: 'claude' }, { modelTruth: { lastTurn: 'claude-opus-5-5', effort: 'xhigh', lastTurnAtMs: 5000 } }).effort, 'xhigh');
  });

  S.test('effort truth: codex scan returns the last turn_context effort, null when omitted', () => {
    const line = (payload, ts) => JSON.stringify({ timestamp: ts, type: 'turn_context', payload });
    assert.equal(scanLastTurnContext(line({ model: 'm', effort: 'high', turn_id: 't1' }, '2026-10-09T10:00:00.000Z')).effort, 'high');
    assert.equal(scanLastTurnContext(line({ model: 'm' }, '2026-10-09T10:00:00.000Z')).effort, null);
    assert.equal(scanLastTurnContext([line({ model: 'm', effort: 'low' }, '2026-10-09T10:00:00.000Z'), line({ model: 'm' }, '2026-10-09T10:01:00.000Z')].join('\n')).effort, null, 'the LAST turn wins, an unset effort is not inherited');
  });

  S.test('effort truth: claude assistant-row effort (perTurnEffort fallback) lands in the transcript truth; synthetic rows never count', () => {
    const { getClaudeSessionModelTruth } = require('../../../lib/coding-agent-models');
    const { claudeTruthFields, observeTranscriptTruth, createClaudeModelTruth } = require('../../../lib/claude-model-truth');
    const os = require('os');
    const fsx = require('fs');
    const dir = fsx.mkdtempSync(path.join(os.tmpdir(), 'effort-truth-'));
    try {
      const row = (extra, ts) => JSON.stringify({ type: 'assistant', timestamp: ts, ...extra });
      const file = path.join(dir, 'a.jsonl');
      fsx.writeFileSync(file, [
        row({ message: { model: 'claude-opus-5-5' }, effort: 'xhigh', perTurnEffort: null }, '2026-10-09T10:00:00.000Z'),
        row({ message: { model: '<synthetic>' }, effort: 'low' }, '2026-10-09T10:01:00.000Z'),
      ].join('\n') + '\n');
      let truth = getClaudeSessionModelTruth({ jsonlPath: file });
      assert.equal(truth.lastTurn, 'claude-opus-5-5');
      assert.equal(truth.effort, 'xhigh', 'the synthetic row after it is ignored');
      assert.equal(claudeTruthFields(truth).model_effort, 'xhigh');
      assert.equal(observeTranscriptTruth(createClaudeModelTruth(), 's', truth).effort, 'xhigh');
      fsx.writeFileSync(file, row({ message: { model: 'claude-opus-5-5' }, perTurnEffort: 'max' }, '2026-10-09T10:02:00.000Z') + '\n');
      assert.equal(getClaudeSessionModelTruth({ jsonlPath: file }).effort, 'max');
      fsx.writeFileSync(file, row({ message: { model: 'claude-haiku-4-5' } }, '2026-10-09T10:03:00.000Z') + '\n');
      assert.equal(getClaudeSessionModelTruth({ jsonlPath: file }).effort, null);
      assert.equal(claudeTruthFields(getClaudeSessionModelTruth({ jsonlPath: file })).model_effort, '');
    } finally { fsx.rmSync(dir, { recursive: true, force: true }); }
  });

  S.test('effort: a model + effort pick relaunches with both overrides, confirms on matching effort, and only then stores it', async () => {
    const h = harness();
    const res = await h.svc.request('s1', h.pick('claude-sonnet-5-2', 'session', { effort: 'high' }));
    assert.equal(res.ok, true);
    assert.equal(res.request.effort, 'high');
    await h.svc.settled('s1');
    assert.deepEqual(h.calls.restore[0].opts, { launchModelOverride: 'claude-sonnet-5-2', launchEffortOverride: 'high', source: 'lead-model' });
    assert.deepEqual(h.calls.persisted, [], 'nothing is stored before the first turn confirms');
    const at = h.svc.get('s1').relaunched_at + 5;
    await h.svc.observe('s1', { model: 'claude-sonnet-5-2', effort: 'high', source: 'transcript:turn', observedAtMs: at });
    assert.equal(h.svc.get('s1').state, 'applied');
    assert.equal(h.svc.get('s1').observed_effort, 'high');
    assert.deepEqual(h.calls.persisted, [['s1', 'claude', 'high']]);
  });

  S.test('effort: an effort-only request keeps the current model (no model flag) and confirms on the effort', async () => {
    const h = harness();
    const res = await h.svc.request('s1', { scope: 'session', effort: 'low', ...h.pre() });
    assert.equal(res.ok, true);
    assert.equal(res.request.model_id, 'claude-opus-5-5');
    assert.equal(res.request.effort_only, true);
    await h.svc.settled('s1');
    assert.deepEqual(h.calls.restore[0].opts, { launchEffortOverride: 'low', source: 'lead-model' });
    const at = h.svc.get('s1').relaunched_at + 5;
    await h.svc.observe('s1', { model: 'claude-opus-5-5-20260301', effort: 'low', source: 'transcript:turn', observedAtMs: at });
    assert.equal(h.svc.get('s1').state, 'applied');
    assert.deepEqual(h.calls.persisted, [['s1', 'claude', 'low']]);
  });

  S.test('effort: a first turn at another effort is applied at the effort that ran and stores it; an observation without effort still settles on the model', async () => {
    let h = harness();
    await h.svc.request('s1', h.pick('claude-sonnet-5-2', 'session', { effort: 'high' }));
    await h.svc.settled('s1');
    await h.svc.observe('s1', { model: 'claude-sonnet-5-2', effort: 'low', source: 'transcript:turn', observedAtMs: h.svc.get('s1').relaunched_at + 5 });
    await h.svc.settled('s1');
    assert.equal(h.svc.get('s1').state, 'applied');
    assert.equal(h.svc.get('s1').reason, null);
    assert.equal(h.svc.get('s1').detail, 'confirmed by the first turn after the restart; ran at low effort (changed in the session), not high');
    assert.equal(h.svc.get('s1').observed_effort, 'low');
    assert.deepEqual(h.calls.persisted, [['s1', 'claude', 'low']]);

    h = harness({ info: { type: 'pty', agent: 'codex', modelId: 'gpt-5.6-terra', resumeId: 'r', live: true }, efforts: { values: ['low', 'high'], model_default: 'low' } });
    await h.svc.request('s1', h.pick('gpt-5.6-terra', 'session', { effort: 'high' }));
    await h.svc.settled('s1');
    await h.svc.observe('s1', { model: 'gpt-5.6-terra', effort: 'low', source: 'codex:turn-context', outcome: 'completed', observedAtMs: h.svc.get('s1').relaunched_at + 5 });
    await h.svc.settled('s1');
    assert.equal(h.svc.get('s1').detail, 'confirmed by the first turn after the restart; ran at low effort (changed in the session), not high');

    h = harness();
    await h.svc.request('s1', h.pick('claude-sonnet-5-2', 'session', { effort: 'high' }));
    await h.svc.settled('s1');
    await h.svc.observe('s1', { model: 'claude-sonnet-5-2', effort: null, source: 'transcript:turn', observedAtMs: h.svc.get('s1').relaunched_at + 5 });
    assert.equal(h.svc.get('s1').state, 'applied', 'cannot-confirm-effort settles on the model match');
  });

  S.test('effort: a Default request relaunches with an explicit no-effort, skips the effort check and deletes the stored row on applied', async () => {
    const h = harness({ stored: 'high' });
    await h.svc.request('s1', h.pick('claude-sonnet-5-2', 'session', { effort: '' }));
    await h.svc.settled('s1');
    assert.deepEqual(h.calls.restore[0].opts, { launchModelOverride: 'claude-sonnet-5-2', launchEffortOverride: '', source: 'lead-model' });
    await h.svc.observe('s1', { model: 'claude-sonnet-5-2', effort: 'medium', source: 'transcript:turn', observedAtMs: h.svc.get('s1').relaunched_at + 5 });
    assert.equal(h.svc.get('s1').state, 'applied');
    assert.equal(h.svc.get('s1').effort, null);
    assert.deepEqual(h.calls.persisted, [['s1', 'claude', null]]);
  });

  S.test('effort: a model-only request leaves the stored row alone, unless the new model cannot take it (then no flag and the row is deleted)', async () => {
    let h = harness({ stored: 'high' });
    await h.svc.request('s1', h.pick('claude-sonnet-5-2'));
    await h.svc.settled('s1');
    assert.deepEqual(h.calls.restore[0].opts, { launchModelOverride: 'claude-sonnet-5-2', source: 'lead-model' }, 'the stored row applies at launch, not from the request');
    await h.svc.observe('s1', { model: 'claude-sonnet-5-2', effort: 'high', source: 'transcript:turn', observedAtMs: h.svc.get('s1').relaunched_at + 5 });
    assert.deepEqual(h.calls.persisted, []);

    h = harness({ stored: 'xhigh' });
    await h.svc.request('s1', h.pick('claude-sonnet-5-2'));
    await h.svc.settled('s1');
    assert.deepEqual(h.calls.restore[0].opts, { launchModelOverride: 'claude-sonnet-5-2', launchEffortOverride: '', source: 'lead-model' });
    await h.svc.observe('s1', { model: 'claude-sonnet-5-2', source: 'transcript:turn', observedAtMs: h.svc.get('s1').relaunched_at + 5 });
    assert.deepEqual(h.calls.persisted, [['s1', 'claude', null]]);
  });

  S.test('effort: an unsupported effort is 400 effort_unsupported with a plain sentence; a failed switch stores nothing', async () => {
    let h = harness();
    let res = await h.svc.request('s1', h.pick('claude-sonnet-5-2', 'session', { effort: 'max' }));
    assert.equal(res.ok, false);
    assert.equal(res.status, 400);
    assert.equal(res.code, 'effort_unsupported');
    assert.equal(res.message, 'This model does not support max effort. It supports low, medium, high.');
    res = await h.svc.request('s1', h.pick('claude-sonnet-5-2', 'session', { effort: '--dangerously-skip-permissions', client_request_id: 'c2' }));
    assert.equal(res.code, 'effort_unsupported');
    res = await h.svc.request('s1', h.pick('claude-sonnet-5-2', 'session', { effort: 7, client_request_id: 'c3' }));
    assert.equal(res.code, 'effort_unsupported');
    assert.equal(h.calls.restore.length, 0);
    h = harness({ efforts: { values: [], model_default: null } });
    res = await h.svc.request('s1', h.pick('claude-sonnet-5-2', 'session', { effort: 'low' }));
    assert.equal(res.message, 'This model does not have an adjustable effort.');
    h = harness({ info: { type: 'pty', agent: 'claude', modelId: '', resumeId: 'r', live: true } });
    res = await h.svc.request('s1', { scope: 'session', effort: 'low', ...h.pre() });
    assert.equal(res.code, 'lead_model_unknown');
    h = harness({ restoreResult: false });
    await h.svc.request('s1', h.pick('claude-sonnet-5-2', 'session', { effort: 'high' }));
    await h.svc.settled('s1');
    assert.equal(h.svc.get('s1').state, 'failed');
    assert.deepEqual(h.calls.persisted, []);
  });

  S.test('effort: codex "use and make default" also writes model_reasoning_effort; Default skips it; a failed effort write is default_write_failed', async () => {
    const codexInfo = { type: 'pty', agent: 'codex', modelId: 'gpt-5.6-terra', resumeId: 'r', live: true };
    let h = harness({ info: codexInfo, efforts: { values: ['low', 'high'], model_default: 'low' } });
    await h.svc.request('s1', h.pick('gpt-5.6-terra', 'session+default', { effort: 'high' }));
    await h.svc.settled('s1');
    await h.svc.observe('s1', { model: 'gpt-5.6-terra', effort: 'high', source: 'codex:turn-context', outcome: 'completed', observedAtMs: h.svc.get('s1').relaunched_at + 5 });
    assert.deepEqual(h.calls.defaults, ['gpt-5.6-terra']);
    assert.deepEqual(h.calls.defaultEfforts, ['high']);
    assert.equal(h.svc.get('s1').reason, null);

    h = harness({ info: codexInfo, efforts: { values: ['low', 'high'], model_default: 'low' } });
    await h.svc.request('s1', h.pick('gpt-5.6-terra', 'session+default', { effort: '' }));
    await h.svc.settled('s1');
    await h.svc.observe('s1', { model: 'gpt-5.6-terra', source: 'codex:turn-context', outcome: 'completed', observedAtMs: h.svc.get('s1').relaunched_at + 5 });
    assert.deepEqual(h.calls.defaultEfforts, []);

    h = harness({ info: codexInfo, efforts: { values: ['low', 'high'], model_default: 'low' }, effortDefaultResult: { state: 'failed', reason: 'timeout', error: 'timed out' } });
    await h.svc.request('s1', h.pick('gpt-5.6-terra', 'session+default', { effort: 'high' }));
    await h.svc.settled('s1');
    await h.svc.observe('s1', { model: 'gpt-5.6-terra', effort: 'high', source: 'codex:turn-context', outcome: 'completed', observedAtMs: h.svc.get('s1').relaunched_at + 5 });
    assert.equal(h.svc.get('s1').state, 'applied');
    assert.equal(h.svc.get('s1').reason, 'default_write_failed');
  });

  S.test('a persistence failure never publishes applied', async () => {
    const h = harness({ persistError: new Error('disk full') });
    await h.svc.request('s1', h.pick('claude-sonnet-5-2', 'session', { effort: 'high' }));
    await h.svc.settled('s1');
    await h.svc.observe('s1', { model: 'claude-sonnet-5-2', effort: 'high', source: 'transcript:turn', observedAtMs: h.svc.get('s1').relaunched_at + 5 });
    assert.notEqual(h.svc.get('s1').state, 'applied');
    assert.equal(h.calls.broadcast.some((message) => message.request.state === 'applied'), false);
  });

  S.test('effort: the per-request effort plan is dropped on applied, failed, cancelled and superseded', async () => {
    let h = harness();
    await h.svc.request('s1', h.pick('claude-sonnet-5-2', 'session', { effort: 'high' }));
    await h.svc.settled('s1');
    assert.equal(h.svc._effortPlanCount(), 1, 'kept while awaiting the turn');
    await h.svc.observe('s1', { model: 'claude-sonnet-5-2', effort: 'high', source: 'transcript:turn', observedAtMs: h.svc.get('s1').relaunched_at + 5 });
    assert.deepEqual(h.calls.persisted, [['s1', 'claude', 'high']], 'persisted from the plan read before settling');
    assert.equal(h.svc._effortPlanCount(), 0);
    h = harness({ restoreResult: false });
    await h.svc.request('s1', h.pick('claude-sonnet-5-2', 'session', { effort: 'high' }));
    await h.svc.settled('s1');
    assert.equal(h.svc._effortPlanCount(), 0);
    h = harness({ idle: false });
    await h.svc.request('s1', h.pick('claude-sonnet-5-2', 'session', { effort: 'high' }));
    await h.svc.request('s1', h.pick('claude-sonnet-5-2', 'session', { effort: 'low', client_request_id: 'c2' }));
    assert.equal(h.svc._effortPlanCount(), 1, 'superseded plan dropped');
    h.svc.cancel('s1');
    assert.equal(h.svc._effortPlanCount(), 0);
  });


  const catalogDeployment = {
    version: 1, providerId: 'r1', routeId: 'r1', wireModelId: 'deepseek-v4p1-flash',
    identityId: 'deepseek-v4p1-flash', factsRevision: 'd'.repeat(64), protocol: 'openai-responses',
    contextTokens: 1000000, inputTokens: null, maxOutputTokens: 65536,
    limitsSource: 'deployment-override', sourceKey: 'test-deployment',
    observedAt: '2026-10-13T00:00:00.000Z', inputModalities: ['text'], toolCalling: null,
    reasoningLevels: ['low', 'medium'],
  };
  const catalogMetadataRevision = 'b'.repeat(64);

  S.registerRoutedSwitchCases({
    assert: assert,
    CODEX_COMPACTION_SCHEMA_RECEIPT: S.CODEX_COMPACTION_SCHEMA_RECEIPT,
    FIRST_REQUEST_ID: FIRST_REQUEST_ID,
    FUTURE_UNMEASURED_CODEX_VERSION: FUTURE_UNMEASURED_CODEX_VERSION,
    INSTALLED_UNMEASURED_CODEX_VERSION: INSTALLED_UNMEASURED_CODEX_VERSION,
    LATEST_QUALIFIED_CODEX_VERSION: S.LATEST_QUALIFIED_CODEX_VERSION,
    harness: harness,
    test: S.test,
    catalogDeployment: catalogDeployment,
    catalogMetadataRevision: catalogMetadataRevision,
  });

  // The publisher's five levels are published on an anthropic-messages
  // route, so the SAME validator that refuses `high` on a three-level route must accept `high`
  // and `max` here and still refuse an unlisted level with the publisher's own list. The validator
  // reads the levels the deployment publishes (lead-model-switch.js:649-668) — no client literal.
  S.registerEffortAndObserverCases({
    __dirname: S.__dirname,
    assert: assert,
    fs: fs,
    harness: harness,
    leadModelObserver: leadModelObserver,
    modelsMatch: modelsMatch,
    path: path,
    scanLastTurnContext: scanLastTurnContext,
    test: S.test,
  });

  S.registerCodexLastTurnContextCases({
    afterEach: S.afterEach,
    assert: assert,
    beforeEach: S.beforeEach,
    describe: S.describe,
    fs: fs,
    path: path,
    resolveAgentModelsRead: S.resolveAgentModelsRead,
    test: S.test,
  });

  // -------------------------------------------------------------------------------------------
  // Conditional Apply (root decisions).
  // The settled controller contract adds two PRIVATE dependencies to createLeadModelSwitch --
  // `captureActionContext(sessionId)` -> null | { owner, isCurrent() } (the source fence built from
  // the actual session object/pty adapter/execution recipe plus the canonical four-core owner) and an
  // async `readModelIntent(sessionId)` -> { revision, intent } store boundary plus a strict
  // precondition body. These cases drive the REAL createLeadModelSwitch with that contract and assert
  // PUBLIC behaviour and callbacks only: no copied owner resolver, no database, no module-source test.
  // The production controller does not consume either seam yet, so every new-contract case below is
  // the expected RED for the implementation handoff; the generation-0 and same-request cases are
  // positive controls that must stay green.
  // -------------------------------------------------------------------------------------------
  S.registerConditionalApplyCases({
    assert: assert,
    describe: S.describe,
    harness: harness,
    test: S.test,
  });
});