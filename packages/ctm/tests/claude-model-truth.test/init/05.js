'use strict';
const S = require('../state');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const GENERIC_ROUTE_REFUSAL = 'The target route is unavailable.';



S.describe('lead-model switch wiring: server idle verdict, status edges, observer', () => {
  const { createLeadModelSwitchRuntime } = require('../../../lib/lead-model-switch-runtime');
  const { EventEmitter } = require('node:events');
  const leadModelObserver = require('../../../lib/lead-model-observer');

  // The ACTUAL queued store row shape `acceptClaimRow` validates: its own snake_case
  // transition/session/generation/recipe-ID columns, the DECODED source and target recipes, the
  // submitted approval-bearing request and the row's own profile fingerprint column. A positive
  // fixture must reach `queued` through this row, never through a payload echo.
  const queuedClaimRow = (input) => ({
    transition_id: input.transitionId, ctm_session_id: input.ctmSessionId,
    revision: 0, state: 'queued',
    source_generation: input.sourceGeneration, target_generation: input.targetGeneration,
    source_recipe_id: input.sourceRecipe.id, target_recipe_id: input.targetRecipe.id,
    source_recipe: input.sourceRecipe, target_recipe: input.targetRecipe,
    request: input.request, profile_fingerprint: input.profileFingerprint ?? null,
  });

  function runtimeHarness(initial = {}) {
    const bus = new EventEmitter();
    const sessions = new Map();
    const calls = { park: [], wake: [], fences: [], broadcast: [], diagnostics: [], routePreparation: [], transitionBegins: 0,
      // The EXACT claim payload the runtime hands the store, so a recipe field (e.g. the
      // source `modelOrigin`) can be asserted directly instead of through a store echo.
      transitionClaims: [] };
    const live = {
      id: 's1', type: 'pty', cmd: 'claude', ptyProcess: { pid: 1 }, _claudeSessionId: 'resume-1',
      _launchEnvOverrides: {},
      // An explicit canonical model generation, so the REAL injected runtime publishes an
      // exact four-core owner (0 is a real generation).
      _modelProcessGeneration: 0,
      status: 'idle', waiting: false, waitingReason: '', blocking: false, generating: false, ...initial,
    };
    sessions.set('s1', live);
    const dbModule = initial.dbModule || {
      getSessionLeadEffort: () => null, deleteSessionLeadEffort: () => 0, deleteSessionLeadRoute: () => 0, getSessionLeadRoute: () => null,
      saveCodingModelProfile: async () => true,
      beginCodingModelTransition: async (input) => { calls.transitionBegins += 1; calls.transitionClaims.push(input); return queuedClaimRow(input); },
      advanceCodingModelTransition: async (input) => ({ changed: true, transition: { revision: input.expectedRevision + 1 } }),
      commitCodingModelTransition: async (input) => ({ committed: true, revision: input.expectedRevision + 1 }),
      // The `session_lead_model` pin reader the production db module exposes. It is
      // OPTIONAL trusted DI here — a scenario that needs a DEFINITE pin answer supplies one, and every
      // other fixture keeps the pin UNKNOWN, which is never read as proof of a CLI default.
      ...(typeof initial.getSessionLeadModel === 'function' ? { getSessionLeadModel: initial.getSessionLeadModel } : {}),
    };
    // PROPERTY PRESENCE, not truthiness: a test that explicitly supplies `undefined`/`null` for a
    // dependency must receive the ABSENCE it claims to test, not a working default.
    const requestOwner = Object.hasOwn(initial, 'requestOwner')
      ? initial.requestOwner : (async () => ({ revision: 0, intent: null }));
    // ONE canonical runtime instance per harness: the host and the body builder must read the SAME
    // resolver, never two independent instances.
    const modelStateRuntime = Object.hasOwn(initial, 'modelStateRuntime') ? initial.modelStateRuntime
      : S.createCodingSessionModelRuntime({
        getSession: (id) => sessions.get(id),
        requestOwner: (op, payload) => requestOwner(op, payload),
      });
    const rt = createLeadModelSwitchRuntime({
      getSession: (id) => sessions.get(id),
      detectAgentType: (cmd) => (String(cmd).includes('claude') ? 'claude' : (String(cmd).includes('codex') ? 'codex' : null)),
      lifecycleResumeTarget: (s) => s._claudeSessionId || '',
      extractResumeTarget: require('../../../lib/session-history').extractResumeTarget,
      parkSession: async (id, opts) => {
        const { signal, revision, sourceGeneration, ...publicOpts } = opts;
        calls.fences.push({ stage: 'park', signal, revision, sourceGeneration });
        calls.park.push([id, publicOpts]);
        const parkedFrom = sessions.get(id);
        const placeholder = { ...parkedFrom, id, ptyProcess: null,
          args: Array.isArray(parkedFrom.args) ? [...parkedFrom.args] : ['--resume', 'resume-1'],
          _restoreDeferred: true, _launchPlanGeneration: parkedFrom._launchPlanGeneration ?? 0 };
        // The REAL private source->placeholder handoff: recovery's post-park admission requires this
        // exact transfer, so the fixture performs it rather than installing a bare clone.
        const snapshot = initial.captureDeferredRestoreLaunchOwnership
          ? initial.captureDeferredRestoreLaunchOwnership(parkedFrom)
          : require('../../../lib/deferred-restore-attempt').captureDeferredRestoreLaunchOwnership(parkedFrom);
        if (snapshot) {
          require('../../../lib/deferred-restore-attempt').transferDeferredRestoreLaunchOwnership(snapshot, placeholder);
        }
        sessions.set(id, placeholder);
        return { ok: true };
      },
      ...(Object.hasOwn(initial, 'parkSession') ? { parkSession: initial.parkSession } : {}),
      startDeferredRestoreSession: async (placeholder, opts) => {
        const { signal, revision, sourceGeneration, ...publicOpts } = opts;
        calls.fences.push({ stage: 'restore', signal, revision, sourceGeneration }); calls.wake.push([placeholder.id, publicOpts]);
        if (typeof initial.restoreBoundary === 'function') {
          return initial.restoreBoundary(placeholder, opts, { sessions, live, calls });
        }
        if (typeof initial.startDeferredRestoreSession === 'function') {
          return initial.startDeferredRestoreSession(placeholder, opts, { sessions, live, calls });
        }
        const route = opts.launchLeadRoute;
        const preparedLeadRoute = route?.preparedPlan || route?.preparedLeadRoute || null;
        const targetGeneration = Number(opts.preparedLaunchPlan?.generation
          || placeholder._modelProcessGeneration || placeholder._launchPlanGeneration || 0);
        const providerThreadId = String(opts.preparedLaunchPlan?.resume?.providerResumeId
          || opts.preparedLaunchPlan?.resume?.sessionId || placeholder._providerResumeId
          || placeholder._claudeSessionId || '');
        const ownership = preparedLeadRoute?.ownership || null;
        const harness = opts.preparedLaunchPlan?.agentType === 'codex' ? 'codex-cli' : 'claude-code';
        const executionRecipe = {
          version: 1, ctmSessionId: placeholder.id, processGeneration: targetGeneration,
          harness,
          providerThreadId, routeId: route?.routeId || null, wireModelId: route?.model || null,
          profileFingerprint: preparedLeadRoute?.profile?.fingerprint || ownership?.profileFingerprint || null,
          factsRevision: preparedLeadRoute?.profile?.factsRevision || ownership?.factsRevision || null,
          transitionId: opts.leadModelTransition?.transitionId || null,
        };
        sessions.set(placeholder.id, {
          ...placeholder, _restoreDeferred: false, ptyProcess: { pid: 2 }, _claudeSessionId: 'resume-1',
          _modelProcessGeneration: targetGeneration,
          _launchPlanGeneration: targetGeneration,
          _modelExecutionRecipe: executionRecipe,
          _providerResumeId: providerThreadId,
          model_id: opts.launchModelOverride || placeholder.model_id,
          lead_route: route && route !== null ? { route_id: route.routeId, model: route.model } : null,
          _leadRouteTokenOwnership: ownership,
        });
        return true;
      },
      liveStatusForSession: (s) => s.status,
      isWaitingForInput: (_id, s) => s.waiting,
      isBlockingWaitingForInput: (_id, s) => s.blocking,
      waitingReasonForSession: (_id, s) => s.waitingReason,
      providerActivelyGenerating: (s) => s.generating,
      getHeadlessViewportRead: async () => ({ ok: true, text: 'screen' }),
      stripAnsi: (t) => t,
      broadcast: (msg) => calls.broadcast.push(msg),
      statusBus: bus,
      recordSessionDiagnostic: (id, kind, detail) => calls.diagnostics.push([id, kind, detail]),
      dbModule,
      // Conditional Apply: the REAL host factory consumes the existing canonical
      // _codingSessionModelRuntime plus the domain-routed requestOwner seam. An explicitly supplied
      // absence is preserved (property presence), so the missing-dependency negatives really omit it.
      modelStateRuntime,
      requestOwner,
      requestMemdaData: initial.requestMemdaData,
      // The configured-global readers are OPTIONAL trusted DI on this factory. A test
      // host injects async `null` by default so a unit options case can never read the real home
      // directory, and supplies explicit bounded readers when the scenario needs a configured value.
      ...(Object.hasOwn(initial, 'readClaudeSettings')
        ? { readClaudeSettings: initial.readClaudeSettings } : { readClaudeSettings: async () => null }),
      ...(Object.hasOwn(initial, 'readCodexConfigToml')
        ? { readCodexConfigToml: initial.readCodexConfigToml } : { readCodexConfigToml: async () => null }),
      // The Codex model lister is OPTIONAL trusted DI too: a scenario that injects it never spawns the
      // real `codex app-server` (which would read the user's real CODEX_HOME). A harness that omits it
      // keeps production's own lister, exactly as before.
      ...(Object.hasOwn(initial, 'listCodexModels') ? { listCodexModels: initial.listCodexModels } : {}),
      getDataDir: () => '/tmp',
      prepareLeadProfile: initial.prepareLeadProfile || (async ({ deployment }) => ({
        fingerprint: 'f'.repeat(64), factsRevision: deployment.factsRevision, deployment,
        cliVersion: '1.0.0', adapterVersion: 'fixture-v1', catalogPath: null,
        evidenceReceipt: 'fixture-profile', contextEnv: {},
      })),
      leadRouteDeps: {
        readiness: initial.readiness || require('../../../lib/session-create/proxy-route-readiness').getLeadRouteReadiness(),
        supervisor: {
          DEFAULT_PORT: 17891,
          isRunning: () => true,
          registerLeadToken: async (input) => { calls.routePreparation.push(['register', input]); return { ok: true, token: `ctml_${'f'.repeat(32)}` }; },
          revokeLeadToken: async () => { calls.routePreparation.push(['revoke']); return true; },
        },
        store: {
          stageSessionLeadToken: async (input) => { calls.routePreparation.push(['stage', input]); initial.stageTokenCapture?.(input); return 1; },
          clearStagedSessionLeadToken: async () => 1,
        },
      },
      prepareTargetPlan: initial.prepareTargetPlan || (async ({ sessionId, source }) => ({
        ok: true, generation: Number(source.processGeneration || 0) + 1,
        launchPlan: { sessionId, generation: Number(source.processGeneration || 0) + 1 },
      })),
      // The source history-mode resolver is OPTIONAL trusted DI. A harness that supplies one
      // drives the mode directly (the never-prompted source); a harness that does not keeps the
      // controller's own 'present' default, so every pre-existing case is unchanged.
      ...(typeof initial.resolveSourceHistoryMode === 'function'
        ? { resolveSourceHistoryMode: initial.resolveSourceHistoryMode } : {}),
      ...(Object.hasOwn(initial, 'stageLeadTarget') ? { stageLeadTarget: initial.stageLeadTarget } : {}),
      prepareHistoryTransition: initial.prepareHistoryTransition || (async () => ({ ok: true, checkpoint: 'fixture-checkpoint' })),
    });
    // The canonical owner of the ACTUAL mapped session comes from the SAME injected runtime the
    // production path uses -- never a copied resolver -- and is cloned at body-construction time.
    // Bodies are built ONCE per call; rt.request is never proxied or enriched. A session with no
    // canonical owner yields an explicit null (the negative cases rely on it).
    const injectedModelRuntime = modelStateRuntime;
    const ownerOfSession = (session) => {
      const fields = session && typeof injectedModelRuntime?.publicFields === 'function'
        ? injectedModelRuntime.publicFields(session) : null;
      const owner = fields && fields.model_owner ? fields.model_owner : null;
      return owner ? { ctmSessionId: owner.ctmSessionId, agentType: owner.agentType,
        providerSessionId: owner.providerSessionId, processGeneration: owner.processGeneration } : null;
    };
    const body = (extra = {}) => ({ client_request_id: 'c1',
      expected_owner: ownerOfSession(sessions.get('s1')), expected_intent_revision: 0, ...extra });
    return { rt, bus, sessions, live, calls, dbModule, body, modelStateRuntime };
  }

  S.test('a malformed raw source generation refuses recovery before any wake', async () => {
    const threadId = '31234567-89ab-cdef-0123-456789abcdef';
    const cases = [
      ['missing recipe generation', { processGeneration: undefined }],
      ['null recipe generation', { processGeneration: null }],
      ['string recipe generation', { processGeneration: '0' }],
      ['fractional recipe generation', { processGeneration: 1.5 }],
      ['negative recipe generation', { processGeneration: -1 }],
    ];
    for (const [label, over] of cases) {
      const args = ['resume', threadId];
      const h = runtimeHarness({ cmd: 'codex', model_id: 'source-model', model_provider: 'openai', args,
        ptyProcess: null, _restoreDeferred: true, _modelProcessGeneration: 0, _launchPlanGeneration: 12,
        _providerResumeId: threadId,
        _modelExecutionRecipe: { version: 1, ctmSessionId: 's1', processGeneration: 0, harness: 'codex-cli',
          providerThreadId: threadId, routeId: null, wireModelId: null, profileFingerprint: null,
          factsRevision: null, transitionId: null },
        _modelTransitionLaunchContext: { executablePath: '/opt/codex', args, workingDirectory: '/work',
          homeDir: '/tmp/src', codexHome: '/tmp/src/.codex', processGeneration: 0, providerThreadId: threadId },
        _launchEnvOverrides: { OPENAI_API_KEY: 'sk-source-only' } });
      const result = await h.rt.recoverUnownedTransition({ sessionId: 's1', actual: null,
        transition: { source_recipe: { id: 'transition:source', harness: 'codex-cli', providerThreadId: threadId,
          sourceModelId: 'source-model', processGeneration: 0, ...over } } });
      assert.equal(result.ok, false, label);
      assert.equal(h.calls.wake.length, 0, `${label}: no wake`);
      assert.equal(h.calls.park.length, 0, `${label}: no park`);
    }
  });

  S.test('runtime source recovery preserves captured Codex effort argv when history effort is unknown', async () => {
    const runRecovery = async (sourceEffort, generation = 7) => {
      const threadId = '11234567-89ab-cdef-0123-456789abcdef';
      const args = ['--skip-git-repo-check', '-c', 'model_reasoning_effort=xhigh', 'resume', threadId];
      // A canonical source generation of 0 is legitimate and is kept SEPARATE from the independent
      // physical launch counter (12 in the zero case).
      const physical = generation === 0 ? 12 : generation;
      const restored = generation === 0 ? 13 : generation + 1;
      const launchContext = { executablePath: '/opt/codex', args, workingDirectory: '/work',
        homeDir: '/tmp/source-home', codexHome: '/tmp/source-home/.codex', processGeneration: generation,
        providerThreadId: threadId };
      const modelRecipe = { version: 1, ctmSessionId: 's1', processGeneration: generation,
        harness: 'codex-cli', providerThreadId: threadId, routeId: null, wireModelId: null,
        profileFingerprint: null, factsRevision: null, transitionId: null };
      const h = runtimeHarness({ cmd: 'codex', model_id: 'source-model', model_provider: 'openai', args,
        ptyProcess: null, _restoreDeferred: true, _modelProcessGeneration: generation, _launchPlanGeneration: physical,
        // The canonical Codex provider thread is `_providerResumeId` (the runtime's precedence), so the
        // fixture must own the SAME thread its recipe/launch context declares.
        _providerResumeId: threadId,
        _modelExecutionRecipe: modelRecipe, _modelTransitionLaunchContext: launchContext,
        _launchEnvOverrides: { OPENAI_API_KEY: 'sk-source-only', OPENAI_BASE_URL: 'https://source-only.example/v1' },
        startDeferredRestoreSession: async (placeholder, opts, { sessions, calls }) => {
          const { signal, revision, sourceGeneration, ...publicOpts } = opts;
          calls.wake.push([placeholder.id, publicOpts]);
          const { getPrivateSourceRecoveryEnvironment } = require('../../../lib/lead-model-restore-reconciliation');
          calls.privateRecoveryEnvironment = getPrivateSourceRecoveryEnvironment(opts)?.environment || null;
          sessions.set(placeholder.id, { ...placeholder, _restoreDeferred: false, ptyProcess: { pid: 8 },
            _modelProcessGeneration: restored, _launchPlanGeneration: restored,
            _modelExecutionRecipe: { ...modelRecipe, processGeneration: restored }, model_id: 'source-model' });
          return true;
        },
      });
      assert.deepEqual(h.modelStateRuntime.publicFields(h.sessions.get('s1')).model_owner,
        { ctmSessionId: 's1', agentType: 'codex', providerSessionId: threadId, processGeneration: generation },
        'the fixture really owns the canonical source thread BEFORE recovery');
      const result = await h.rt.recoverUnownedTransition({ sessionId: 's1', actual: null,
        transition: { source_recipe: { id: 'transition:source', harness: 'codex-cli',
          providerThreadId: threadId, sourceModelId: 'source-model', processGeneration: generation, sourceEffort } } });
      assert.equal(result.ok, true, JSON.stringify(result));
      return { options: h.calls.wake[0][1], environment: h.calls.privateRecoveryEnvironment };
    };
    const known = await runRecovery('xhigh');
    assert.equal(known.options.launchEffortOverride, 'xhigh', 'a qualified recorded source effort remains explicit');
    assert.equal(known.environment.OPENAI_API_KEY, 'sk-source-only',
      'default source recovery forwards the original private per-session auth capture');
    assert.equal(JSON.stringify(known.options).includes('sk-source-only'), false,
      'source credentials do not appear on enumerable launch options');
    const unknown = await runRecovery(null);
    assert.equal(Object.hasOwn(unknown.options, 'launchEffortOverride'), false,
      'unknown history effort does not inject an empty override that strips captured settings');
    assert.ok(unknown.options.launchArgsOverride.includes('model_reasoning_effort=xhigh'),
      'the original explicit effort flag remains in the source launch recipe');
    // Canonical source 0 with an independent physical counter of 12 recovers with its private env.
    const zero = await runRecovery('xhigh', 0);
    assert.equal(zero.options.launchEffortOverride, 'xhigh');
    assert.equal(zero.environment.OPENAI_API_KEY, 'sk-source-only',
      'canonical source 0 recovers its privately captured environment');
    assert.equal(zero.options.expectedSourceGeneration, 0,
      'the approved source generation stays canonical 0, never the physical 12');
  });

  S.test('cold source recovery binds the original startup recipe and restores only a qualified empty environment', async () => {
    const sourceThreadId = '11234567-89ab-cdef-0123-456789abcdef';
    const targetThreadId = '21234567-89ab-cdef-0123-456789abcdef';
    const sourceModelRecipe = { version: 1, ctmSessionId: 's1', processGeneration: 7,
      harness: 'codex-cli', providerThreadId: sourceThreadId, routeId: null, wireModelId: null,
      profileFingerprint: null, factsRevision: null, transitionId: null };
    const targetModelRecipe = { ...sourceModelRecipe, processGeneration: 8, providerThreadId: targetThreadId };
    const transition = { transition_id: 'transition-cold-source', revision: 5, state: 'handing_off',
      source_generation: 7, target_generation: 8,
      source_recipe: { id: 'transition-cold-source:source', sessionId: 's1', providerThreadId: sourceThreadId,
        harness: 'codex-cli', processGeneration: 7, sourceModelId: 'gpt-5.6-sol',
        sourceEnvironmentReference: 'captured-empty' },
      target_recipe: { id: 'transition-cold-source:target', sessionId: 's1', providerThreadId: targetThreadId,
        harness: 'codex-cli', processGeneration: 8, sourceModelId: null, wireModelId: null } };
    const sourceLaunchContext = { executablePath: '/opt/codex', args: ['--yolo'], workingDirectory: '/work',
      homeDir: '/tmp/source-home', codexHome: '/tmp/source-home/.codex',
      providerThreadId: sourceThreadId, processGeneration: 7 };
    const runColdRecovery = async (sourceEnvironmentReference) => {
      const h = runtimeHarness({ cmd: 'codex', args: ['resume', targetThreadId], model_id: 'target-model',
        _providerResumeId: targetThreadId, _modelProcessGeneration: 8, _launchPlanGeneration: 8,
        _modelExecutionRecipe: targetModelRecipe, _launchEnvOverrides: {},
        startDeferredRestoreSession: async (placeholder, opts, { sessions, calls }) => {
          calls.recoveryLaunchArgs = opts.launchArgsOverride;
          calls.recoveryEnv = require('../../../lib/lead-model-restore-reconciliation')
            .getPrivateSourceRecoveryEnvironment(opts)?.environment;
          sessions.set(placeholder.id, { ...placeholder, _restoreDeferred: false, ptyProcess: { pid: 9 },
            _modelProcessGeneration: 9, _launchPlanGeneration: 9, model_id: 'gpt-5.6-sol',
            _providerResumeId: sourceThreadId,
            _modelExecutionRecipe: { ...sourceModelRecipe, processGeneration: 9 } });
          return true;
        },
      });
      const result = await h.rt.recoverUnownedTransition({ sessionId: 's1', actual: {
        sessionId: 's1', processGeneration: 8, providerThreadId: targetThreadId,
      }, transition: { ...transition, source_recipe: { ...transition.source_recipe, sourceEnvironmentReference } },
      sourceLaunchContext });
      return { h, result };
    };
    const empty = await runColdRecovery('captured-empty');
    assert.equal(empty.result.ok, true, JSON.stringify(empty.result));
    assert.equal(empty.h.calls.park.length, 1, 'the owned target is parked only after source recovery inputs validate');
    assert.ok(empty.h.calls.recoveryLaunchArgs.includes('resume'));
    assert.equal(empty.h.calls.recoveryLaunchArgs.at(-1), sourceThreadId,
      'plain original Codex startup args are rebound to the journal source thread');
    assert.deepEqual(empty.h.calls.recoveryEnv, {}, 'the durable marker reconstructs only a known empty override set');

    const unavailable = await runColdRecovery('private-owner-required');
    assert.equal(unavailable.result.ok, false);
    assert.equal(unavailable.result.reason, 'source_launch_environment_unavailable');
    assert.equal(unavailable.h.calls.park.length, 0, 'unknown private credentials leave the surviving target untouched');
    assert.equal(unavailable.h.calls.wake.length, 0);
  });

  S.test('cold source recovery binds a captured Claude --session-id startup to the canonical resume thread', async () => {
    const sourceThreadId = '5e55b4c0-5e55-4b89-87e5-fabb4a03faa9';
    const targetThreadId = '11111111-2222-4333-8444-555555555555';
    const STARTUP_ARGV = ['--permission-mode', 'plan', '--settings', '/tmp/s.json',
      '--session-id', sourceThreadId, 'fix the failing build'];
    const CANONICAL_ARGS = ['--resume', sourceThreadId, '--permission-mode', 'plan', '--settings', '/tmp/s.json'];
    const sourceModelRecipe = { version: 1, ctmSessionId: 's1', processGeneration: 7,
      harness: 'claude-code', providerThreadId: sourceThreadId, routeId: null, wireModelId: null,
      profileFingerprint: null, factsRevision: null, transitionId: null };
    const targetModelRecipe = { ...sourceModelRecipe, processGeneration: 8, providerThreadId: targetThreadId };
    const transition = { transition_id: 'transition-claude-cold-source', revision: 5, state: 'handing_off',
      source_generation: 7, target_generation: 8, source_recipe: { id: 'transition-claude-cold-source:source',
        sessionId: 's1', providerThreadId: sourceThreadId, harness: 'claude-code', processGeneration: 7,
        sourceModelId: 'claude-opus-5-5', sourceEnvironmentReference: 'captured-empty' },
      target_recipe: { id: 'transition-claude-cold-source:target', sessionId: 's1', providerThreadId: targetThreadId,
        harness: 'claude-code', processGeneration: 8, sourceModelId: null, wireModelId: null } };
    const context = (over = {}) => ({ executablePath: '/opt/claude', workingDirectory: '/work',
      homeDir: '/tmp/source-home', processGeneration: 7, providerThreadId: sourceThreadId,
      args: [...STARTUP_ARGV], ...over });
    const runColdRecovery = async (sourceLaunchContext) => {
      const h = runtimeHarness({ cmd: 'claude', args: ['--resume', targetThreadId], model_id: 'claude-sonnet-5-2',
        _claudeSessionId: targetThreadId, _providerResumeId: targetThreadId,
        _modelProcessGeneration: 8, _launchPlanGeneration: 8,
        _modelExecutionRecipe: targetModelRecipe, _launchEnvOverrides: {},
        startDeferredRestoreSession: async (placeholder, opts, { sessions, calls }) => {
          calls.recoveryLaunchArgs = opts.launchArgsOverride;
          sessions.set(placeholder.id, { ...placeholder, _restoreDeferred: false, ptyProcess: { pid: 9 },
            _modelProcessGeneration: 9, _launchPlanGeneration: 9, model_id: 'claude-opus-5-5',
            _claudeSessionId: sourceThreadId, _providerResumeId: sourceThreadId,
            _modelExecutionRecipe: { ...sourceModelRecipe, processGeneration: 9 } });
          return true;
        },
      });
      const result = await h.rt.recoverUnownedTransition({ sessionId: 's1', actual: {
        sessionId: 's1', processGeneration: 8, providerThreadId: targetThreadId,
      }, transition, sourceLaunchContext });
      return { h, result };
    };
    const bound = await runColdRecovery(context());
    assert.equal(bound.result.ok, true, JSON.stringify(bound.result));
    assert.equal(bound.h.calls.park.length, 1, 'the owned target is parked only after source recovery inputs validate');
    assert.deepEqual(bound.h.calls.recoveryLaunchArgs, CANONICAL_ARGS,
      'the captured startup becomes exactly --resume <source thread>: the prompt never replays and option operands survive');

    const unbound = await runColdRecovery(context({ args: ['--session-id'] }));
    assert.equal(unbound.result.ok, false);
    assert.equal(unbound.result.reason, 'source_launch_context_unavailable');
    assert.equal(unbound.h.calls.park.length, 0, 'an unusable source recipe leaves the surviving target untouched');
    assert.equal(unbound.h.calls.wake.length, 0);
  });

  S.test('adopted awaiting target cancellation uses the journal source context and refuses missing private env before park', async () => {
    const sourceThreadId = '31234567-89ab-cdef-0123-456789abcdef';
    const targetThreadId = '41234567-89ab-cdef-0123-456789abcdef';
    const transitionId = 'transition-adopt-cancel';
    const sourceRecipe = { id: `${transitionId}:source`, sessionId: 's1', providerThreadId: sourceThreadId,
      harness: 'codex-cli', processGeneration: 7, sourceModelId: 'gpt-5.6-sol', sourceEnvironmentReference: 'captured-empty' };
    const targetRecipe = { id: `${transitionId}:target`, sessionId: 's1', providerThreadId: targetThreadId,
      harness: 'codex-cli', processGeneration: 8, routeId: null, wireModelId: null, profileFingerprint: null, factsRevision: null };
    const transition = { transition_id: transitionId, revision: 6, state: 'awaiting_turn',
      source_generation: 7, target_generation: 8, source_recipe: sourceRecipe, target_recipe: targetRecipe,
      request: { modelId: 'gpt-5.6-sol', effort: null, scope: 'session', effortOnly: false } };
    const sourceLaunchContext = { executablePath: '/opt/codex', args: ['--yolo'], workingDirectory: '/work',
      homeDir: '/tmp/source-home', codexHome: '/tmp/source-home/.codex',
      providerThreadId: sourceThreadId, processGeneration: 7 };
    const run = async (sourceEnvironmentReference) => {
      const targetRecipeMetadata = { version: 1, ctmSessionId: 's1', processGeneration: 8,
        harness: 'codex-cli', providerThreadId: targetThreadId, routeId: null, wireModelId: null,
        profileFingerprint: null, factsRevision: null, transitionId };
      const h = runtimeHarness({ cmd: 'codex', args: ['resume', targetThreadId], model_id: 'gpt-5.6-sol',
        _providerResumeId: targetThreadId, _modelProcessGeneration: 8, _launchPlanGeneration: 8,
        _modelExecutionRecipe: targetRecipeMetadata, _launchEnvOverrides: {},
        startDeferredRestoreSession: async (placeholder, opts, { sessions, calls }) => {
          calls.adoptedRecoveryArgs = opts.launchArgsOverride;
          calls.adoptedRecoveryEnvironment = require('../../../lib/lead-model-restore-reconciliation')
            .getPrivateSourceRecoveryEnvironment(opts)?.environment;
          sessions.set(placeholder.id, { ...placeholder, _restoreDeferred: false, ptyProcess: { pid: 10 },
            _modelProcessGeneration: 9, _launchPlanGeneration: 9, model_id: 'gpt-5.6-sol',
            _providerResumeId: sourceThreadId,
            _modelExecutionRecipe: { version: 1, ctmSessionId: 's1', processGeneration: 9,
              harness: 'codex-cli', providerThreadId: sourceThreadId, routeId: null, wireModelId: null,
              profileFingerprint: null, factsRevision: null, transitionId: null } });
          return true;
        },
      });
      const journal = { ...transition, source_recipe: { ...sourceRecipe, sourceEnvironmentReference } };
      const adopted = h.rt.adoptAwaitingTransition({ sessionId: 's1', transition: journal,
        actual: { sessionId: 's1', processGeneration: 8, providerThreadId: targetThreadId,
          routeId: null, wireModelId: null, profileFingerprint: null, factsRevision: null, transitionId },
        sourceLaunchContext });
      assert.equal(adopted.ok, true, JSON.stringify(adopted));
      h.rt.cancel('s1');
      await h.rt.settled('s1');
      return h;
    };
    const empty = await run('captured-empty');
    assert.equal(empty.calls.park.length, 1, 'cancelled adopted candidate recovers to its journal source');
    assert.equal(empty.calls.adoptedRecoveryArgs.at(-1), sourceThreadId);
    assert.deepEqual(empty.calls.adoptedRecoveryEnvironment, {});

    const privateUnavailable = await run('private-owner-required');
    assert.equal(privateUnavailable.calls.park.length, 0,
      'without the original source credential capability, cancelling leaves the adopted target running');
    assert.equal(privateUnavailable.calls.wake.length, 0);
  });

  S.test('idle = the restart-guard verdict AND not actively generating: running, a blocking approval/choice wait, and a generating footer all queue', async () => {
    const queued = async (patch) => {
      const h = runtimeHarness(patch);
      const res = await h.rt.request('s1', h.body({ model_id: 'claude-sonnet-5-2', scope: 'session' }));
      assert.equal(res.request.state, 'queued', JSON.stringify(patch));
      assert.equal(h.calls.park.length, 0);
      return h;
    };
    await queued({ status: 'running' });
    await queued({ status: 'busy' });
    await queued({ status: 'waiting_input', waiting: true, waitingReason: 'approval', blocking: true });
    await queued({ status: 'waiting_input', waiting: true, waitingReason: 'choice', blocking: true });
    await queued({ status: 'idle', generating: true });
    // A plain "waiting for your next message" session (non-blocking wait) is idle.
    const h = runtimeHarness({ status: 'waiting_input', waiting: true, waitingReason: 'input', blocking: false });
    const res = await h.rt.request('s1', h.body({ model_id: 'claude-sonnet-5-2', scope: 'session' }));
    assert.equal(res.request.state, 'relaunching');
    await h.rt.settled('s1');
    assert.equal(h.rt.get('s1').state, 'awaiting_turn');
  });

  S.test('a native session with no canonical provider thread cannot start a conditional Apply', async () => {
    // DELIBERATE CHANGE: a threadless live lead has NO canonical four-core owner, so a
    // conditional Apply refuses owner_not_ready with zero claim/park/wake. The fresh no-thread LAUNCH
    // path is initial-create, never a journal-free Apply exception.
    const h = runtimeHarness({ _modelProcessGeneration: 1, _launchPlanGeneration: 1, _claudeSessionId: '',
      model_id: 'claude-sonnet-5-2', status: 'idle',
      requestMemdaData: async () => ({ models: [], next_page_token: '' }) });
    const submitted = h.body({ model_id: 'claude-opus-5-5', scope: 'session' });
    // A syntactically VALID submitted tuple: the refusal is the missing canonical owner, not a
    // malformed precondition.
    submitted.expected_owner = { ctmSessionId: 's1', agentType: 'claude',
      providerSessionId: 'unbound-thread', processGeneration: 1 };
    const result = await h.rt.request('s1', submitted);
    assert.equal(result.ok, false, JSON.stringify(result));
    assert.equal(result.status, 409);
    assert.equal(result.code, 'owner_not_ready');
    assert.equal(h.calls.transitionBegins, 0, 'no journal claim for an ownerless source');
    assert.equal(h.calls.park.length, 0);
    assert.equal(h.calls.wake.length, 0);
    // Read-only options stay readable for the same session.
    const options = await h.rt.options('s1');
    assert.equal(options.status, 200, JSON.stringify(options));
    assert.equal(options.body.expected_owner, null);
    assert.equal(options.body.action_state, 'owner_not_ready');
  });

  S.test('an idle refusal records why: a guard block by:guard, a generating viewport by:generating with a tail', async () => {
    const guard = runtimeHarness({ status: 'running' });
    const guardRes = await guard.rt.request('s1', guard.body({ model_id: 'claude-sonnet-5-2', scope: 'session' }));
    assert.equal(guardRes.request.state, 'queued');
    const guardDiag = guard.calls.diagnostics.find((d) => d[1] === 'lead-model-idle-refused');
    assert.ok(guardDiag, 'a guard refusal records a diagnostic');
    assert.equal(guardDiag[0], 's1');
    assert.equal(guardDiag[2].by, 'guard');
    assert.equal(guardDiag[2].blocking, 1);

    const generating = runtimeHarness({ status: 'idle', generating: true });
    const genRes = await generating.rt.request('s1', generating.body({ model_id: 'claude-sonnet-5-2', scope: 'session' }));
    assert.equal(genRes.request.state, 'queued');
    const genDiag = generating.calls.diagnostics.find((d) => d[1] === 'lead-model-idle-refused');
    assert.ok(genDiag, 'a viewport refusal records a diagnostic');
    assert.equal(genDiag[2].by, 'generating');
    assert.equal(genDiag[2].tail, 'screen');
  });

  S.test('default recovery launches the original thread, model, effort, and a fresh source route owner after target start failure', async () => {
    const sourceThreadId = '01234567-89ab-cdef-0123-456789abcdef';
    const sourceFingerprint = 'a'.repeat(64);
    const sourceFacts = 'b'.repeat(64);
    const targetFingerprint = 'c'.repeat(64);
    const targetFacts = 'd'.repeat(64);
    const sourceRoute = { ctm_session_id: 's1', agent: 'codex', route_id: 'source-route', model: 'source-model',
      display: 'Source', context_window: 12000, profile_fingerprint: sourceFingerprint,
      facts_revision: sourceFacts, process_generation: 1, transition_id: null };
    const dbModule = {
      getSessionLeadEffort: () => ({ effort: 'medium' }),
      getSessionLeadRoute: () => sourceRoute,
      recordLeadRouteLaunchOwnership: (input) => {
        dbModule.recoveredRoute = { ctmSessionId: input.ctmSessionId, agent: input.agent,
          routeId: input.routeId, model: input.model, processGeneration: input.ownership.processGeneration,
          profileFingerprint: input.ownership.profileFingerprint, factsRevision: input.ownership.factsRevision };
        return true;
      },
      deleteSessionLeadEffort: () => 0, deleteSessionLeadRoute: () => 0,
      saveCodingModelProfile: async () => true,
      beginCodingModelTransition: async (input) => { dbModule.transitionStart = input; return queuedClaimRow(input); },
      advanceCodingModelTransition: async (input) => ({ changed: true, transition: { revision: input.expectedRevision + 1 } }),
      commitCodingModelTransition: async () => ({ committed: true }),
    };
    const targetDeployment = { providerId: 'target-provider', routeId: 'target-route', wireModelId: 'target-model',
      factsRevision: targetFacts, contextTokens: 12000, inputTokens: 10000, maxOutputTokens: 1000 };
    const sourceRecipe = { version: 1, ctmSessionId: 's1', processGeneration: 1, harness: 'codex-cli',
      providerThreadId: sourceThreadId, routeId: 'source-route', wireModelId: 'source-model',
      profileFingerprint: sourceFingerprint, factsRevision: sourceFacts, transitionId: null };
    const h = runtimeHarness({
      cmd: '/opt/codex', agentSessionId: sourceThreadId, _providerResumeId: sourceThreadId,
      _modelProcessGeneration: 1, _launchPlanGeneration: 1, _modelExecutionRecipe: sourceRecipe,
      model_id: 'source-model', model_provider: 'source-provider', lead_route: { route_id: 'source-route', model: 'source-model' },
      _leadRouteTokenOwnership: { token: 'ctml_source', processGeneration: 1, routeId: 'source-route',
        model: 'source-model', profileFingerprint: sourceFingerprint, factsRevision: sourceFacts,
        providerThreadId: sourceThreadId, transitionId: null, staged: false },
      args: ['exec', 'resume', '--skip-git-repo-check', sourceThreadId],
      _modelTransitionLaunchContext: { executablePath: '/opt/codex', args: ['--yolo', '-c', 'sandbox_mode="workspace-write"'],
        workingDirectory: '/tmp/source', homeDir: '/tmp/home', codexHome: '/tmp/home/.codex',
        providerThreadId: sourceThreadId, processGeneration: 1 },
      dbModule,
      // The real identity-grouped shape — the requested pair lives in routes[].
      requestMemdaData: async () => ({ models: [{ model_id: 'target-identity', display_name: 'Target',
        routes: [{ model_id: 'target-model', provider_id: 'target-route' }] }], next_page_token: '' }),
      readiness: { resolveRoute: async () => ({ providerId: 'target-provider', deployment: targetDeployment,
        routeMetadataRevision: targetFacts, maxOutputTokensFact: 1000, routeConfiguredMaxOutput: 1000,
        workerCapabilities: [] }) },
      prepareLeadProfile: async ({ deployment }) => ({ fingerprint: targetFingerprint, factsRevision: deployment.factsRevision,
        deployment, effectiveContext: 9000, autoCompactThreshold: 8500, cliVersion: S.LATEST_QUALIFIED_CODEX_VERSION,
        adapterVersion: S.CODEX_CONTROL_ADAPTER, catalogPath: '/tmp/profile.json', evidenceReceipt: 'profile-proof' }),
      prepareHistoryTransition: async () => ({ ok: true, action: 'reuse', checkpoint: 'source-checkpoint' }),
      stageLeadTarget: async ({ targetPlan, transitionId }) => ({ ok: true, preparedLeadRoute: {
        env: { CTM_LEAD_TOKEN: 'private-target-token' }, routeId: 'target-route', model: 'target-model',
        ownership: { token: `ctml_${'e'.repeat(32)}`, processGeneration: targetPlan.generation,
          transitionId, staged: true, routeId: 'target-route', model: 'target-model',
          providerThreadId: sourceThreadId, profileFingerprint: targetFingerprint, factsRevision: targetFacts },
      } }),
      startDeferredRestoreSession: async (placeholder, opts, { sessions, calls }) => {
        if (opts.launchModelOverride === 'target-model') return false;
        assert.equal(opts.expectedProviderThreadId, sourceThreadId);
        assert.equal(opts.launchModelOverride, 'source-model');
        assert.equal(opts.launchEffortOverride, 'medium');
        assert.deepEqual(opts.launchArgsOverride, ['--yolo', '-c', 'sandbox_mode="workspace-write"', 'resume', sourceThreadId],
          'recovery adds the source thread to captured plain-interactive Codex args');
        assert.equal(opts.launchCwdOverride, '/tmp/source');
        assert.equal(opts.launchHomeDir, '/tmp/home');
        const ownership = { token: 'ctml_recovered', processGeneration: 3, transitionId: null,
          staged: false, routeId: 'source-route', model: 'source-model', providerThreadId: sourceThreadId,
          profileFingerprint: sourceFingerprint, factsRevision: sourceFacts };
        assert.equal(dbModule.recordLeadRouteLaunchOwnership({ ctmSessionId: 's1', agent: 'codex',
          routeId: 'source-route', model: 'source-model', display: 'Source', contextWindow: 12000,
          ownership, bindings: [{ alias: 'source-route', wireModelId: 'source-model', harness: 'codex-cli', metadataRevision: sourceFacts }] }), true);
        sessions.set('s1', { ...placeholder, ptyProcess: { pid: 3 }, _restoreDeferred: false,
          _modelProcessGeneration: 3, _launchPlanGeneration: 3, _providerResumeId: sourceThreadId,
          _modelExecutionRecipe: { ...sourceRecipe, processGeneration: 3 }, model_id: 'source-model',
          _leadRouteTokenOwnership: ownership, lead_route: { route_id: 'source-route', model: 'source-model' } });
        calls.recoveredSourceOwner = ownership;
        return true;
      },
    });
    const result = await h.rt.request('s1', h.body({ model_id: 'target-model', route_id: 'target-route', scope: 'session' }));
    assert.equal(result.request.state, 'relaunching');
    assert.equal(dbModule.transitionStart.targetRecipe.controlAdapterVersion, S.CODEX_CONTROL_ADAPTER,
      'a routed CODEX target keeps the conversion-adapter marker');
    assert.equal(dbModule.transitionStart.targetRecipe.historyToolFilterReceipt, S.CODEX_HISTORICAL_TOOLS_FILTER_RECEIPT,
      'only the server-built routed Codex target claims the authenticated historical-tool filter');
    assert.equal(dbModule.transitionStart.sourceRecipe.historyToolFilterReceipt, undefined,
      'the existing source recipe never inherits the target filter claim');
    await h.rt.settled('s1');
    assert.equal(h.rt.get('s1').state, 'failed');
    const recoveryTrace = JSON.stringify({ request: { state: h.rt.get('s1').state, reason: h.rt.get('s1').reason,
      detail: h.rt.get('s1').detail }, parks: h.calls.park.map(([id, opts]) => ({ id, reason: opts.reason })),
    sourceRecipeEnvironmentReference: dbModule.transitionStart?.sourceRecipe?.sourceEnvironmentReference || null,
    currentOwner: (() => { const current = h.sessions.get('s1'); return current ? {
      generation: current._modelExecutionRecipe?.processGeneration || current._modelProcessGeneration || null,
      providerThreadId: current._modelExecutionRecipe?.providerThreadId || current._providerResumeId || current._claudeSessionId || null,
      restoreDeferred: current._restoreDeferred === true,
      launchEnvironmentCaptureState: current._launchEnvOverridesCaptureState || 'field-present',
      launchContext: current._modelTransitionLaunchContext ? {
        generation: current._modelTransitionLaunchContext.processGeneration || null,
        providerThreadId: current._modelTransitionLaunchContext.providerThreadId || null,
        executablePath: current._modelTransitionLaunchContext.executablePath || null,
        workingDirectory: current._modelTransitionLaunchContext.workingDirectory || null,
        args: current._modelTransitionLaunchContext.args || null,
      } : null,
    } : null; })(),
    attempts: h.calls.wake.map(([, opts]) => ({ model: opts.launchModelOverride || null,
      expectedThread: opts.expectedProviderThreadId || null, cmd: opts.launchCmdOverride || null,
      cwd: opts.launchCwdOverride || null, args: Array.isArray(opts.launchArgsOverride) ? opts.launchArgsOverride : null,
      envKeys: Object.keys(opts.launchEnvironmentOverrides || {}).sort() })),
    diagnostics: h.calls.diagnostics.map(([, kind, detail]) => ({ kind, reason: detail?.reason || null, stage: detail?.stage || null })) });
    const recovery = h.calls.wake.find(([, opts]) => opts.launchModelOverride === 'source-model')?.[1];
    assert.ok(recovery, `default recovery consumed a source restore request after target launch failed: ${recoveryTrace}`);
    assert.equal(recovery.expectedProviderThreadId, sourceThreadId);
    assert.equal(recovery.launchEffortOverride, 'medium');
    assert.equal(dbModule.recoveredRoute.processGeneration, 3);
    assert.equal(dbModule.recoveredRoute.profileFingerprint, sourceFingerprint);
    assert.equal(dbModule.recoveredRoute.factsRevision, sourceFacts);
  });

  // native-same-thread-model-switch (rollback boundary): the REAL runtime recovery must replay a
  // native CLAUDE source the same way it replays Codex. A captured Claude argv may name its thread
  // through an explicit `--session-id` (a fresh identity CTM injected at startup) and may still carry
  // that launch's own positional prompt; recovery normalizes it to ONE canonical `--resume <source
  // thread>` prefix, preserves every permission/settings operand, and never replays the prompt. A
  // missing or mismatched capture fails closed with no park/restore side effect.
  S.test('Claude recovery replays its captured launch as --resume and refuses a missing/mismatched source context', async () => {
    const sourceThreadId = '5e559d05-5e55-49c4-82b9-7117eb40051a';
    const otherThreadId = '11112222-3333-4444-8555-666677778888';
    const settingsPath = '/tmp/ctm-source-settings.json';
    const initialPrompt = 'run the initial task';
    const targetFingerprint = 'c'.repeat(64);
    const targetFacts = 'd'.repeat(64);
    const targetToken = `ctml_${'e'.repeat(32)}`;
    const targetDeployment = { providerId: 'target-provider', routeId: 'target-route', wireModelId: 'target-model',
      factsRevision: targetFacts, contextTokens: 12000, inputTokens: 10000, maxOutputTokens: 1000 };
    const run = async ({ agent, args, launchContext }) => {
      const harness = agent === 'codex' ? 'codex-cli' : 'claude-code';
      const profile = agent === 'codex'
        ? { cliVersion: S.LATEST_QUALIFIED_CODEX_VERSION, adapterVersion: S.CODEX_CONTROL_ADAPTER }
        : { cliVersion: '2.1.310', adapterVersion: 'fixture-v1' };
      const sourceRecipe = { version: 1, ctmSessionId: 's1', processGeneration: 1, harness,
        providerThreadId: sourceThreadId, routeId: null, wireModelId: null, profileFingerprint: null,
        factsRevision: null, transitionId: null };
      const attempts = [];
      const h = runtimeHarness({
        cmd: agent === 'codex' ? '/opt/codex' : '/opt/claude', args,
        agentSessionId: sourceThreadId, _providerResumeId: sourceThreadId, _claudeSessionId: sourceThreadId,
        _modelProcessGeneration: 1, _launchPlanGeneration: 1, _modelExecutionRecipe: sourceRecipe,
        model_id: 'source-model', model_provider: 'source-provider',
        ...(launchContext === null ? {} : { _modelTransitionLaunchContext: launchContext }),
        requestMemdaData: async () => ({ models: [{ model_id: 'target-identity', display_name: 'Target',
          routes: [{ model_id: 'target-model', provider_id: 'target-route' }] }], next_page_token: '' }),
        readiness: { resolveRoute: async () => ({ providerId: 'target-provider', deployment: targetDeployment,
          routeMetadataRevision: targetFacts, maxOutputTokensFact: 1000, routeConfiguredMaxOutput: 1000,
          workerCapabilities: [] }) },
        prepareLeadProfile: async ({ deployment }) => ({ fingerprint: targetFingerprint,
          factsRevision: deployment.factsRevision, deployment, effectiveContext: 9000, autoCompactThreshold: 8500,
          ...profile, catalogPath: '/tmp/profile.json', evidenceReceipt: 'profile-proof' }),
        stageLeadTarget: async ({ targetPlan, transitionId }) => ({ ok: true, preparedLeadRoute: {
          env: { CTM_LEAD_TOKEN: targetToken }, routeId: 'target-route', model: 'target-model',
          ownership: { token: targetToken, processGeneration: targetPlan.generation, transitionId,
            staged: true, routeId: 'target-route', model: 'target-model', providerThreadId: sourceThreadId,
            profileFingerprint: targetFingerprint, factsRevision: targetFacts } } }),
        startDeferredRestoreSession: async (placeholder, opts, { sessions }) => {
          attempts.push(opts);
          // The TARGET launch fails; the recovery attempt names its own source, so it is the only one
          // that runs, and it installs the restored source owner the receipt checks read back.
          if (opts.source !== 'remote-activate') return false;
          sessions.set(placeholder.id, { ...placeholder, ptyProcess: { pid: 9 }, _restoreDeferred: false,
            _modelProcessGeneration: 2, _launchPlanGeneration: 2, _providerResumeId: sourceThreadId,
            _claudeSessionId: sourceThreadId, model_id: 'source-model',
            _modelExecutionRecipe: { ...sourceRecipe, processGeneration: 2 } });
          return true;
        },
      });
      await h.rt.request('s1', h.body({ model_id: 'target-model', route_id: 'target-route', scope: 'session' }));
      await h.rt.settled('s1');
      return { h, attempts, recovery: attempts.find((opts) => opts.source === 'remote-activate') || null };
    };
    const claudeCapture = (over = {}) => ({ executablePath: '/opt/claude',
      args: ['--session-id', sourceThreadId, '--permission-mode', 'acceptEdits', '--settings', settingsPath, initialPrompt],
      workingDirectory: '/tmp/source', homeDir: '/tmp/source-home', codexHome: null,
      nativeStorageRootConfiguredPath: '/tmp/source-home/.claude/projects', nativeStorageRootReceipt: null,
      tmpDir: null, nativeConfigReceipt: null, providerThreadId: sourceThreadId, processGeneration: 1, ...over });

    // (1) The measured production case: a capture that named its thread with `--session-id` recovers to
    // one canonical `--resume <thread>`, keeps its permission/settings operands, and never replays the
    // original positional prompt.
    const sessionIdCase = await run({ agent: 'claude',
      args: ['--session-id', sourceThreadId, '--permission-mode', 'acceptEdits', '--settings', settingsPath, initialPrompt],
      launchContext: claudeCapture() });
    const recovery = sessionIdCase.recovery;
    assert.ok(recovery, `Claude recovery ran after the target launch failed: ${JSON.stringify(sessionIdCase.attempts)}`);
    assert.deepEqual(recovery.launchArgsOverride,
      ['--resume', sourceThreadId, '--permission-mode', 'acceptEdits', '--settings', settingsPath],
      'recovery resumes the canonical source thread and drops the initial prompt');
    assert.equal(recovery.expectedProviderThreadId, sourceThreadId);
    assert.equal(recovery.launchCmdOverride, '/opt/claude');
    assert.equal(recovery.launchCwdOverride, '/tmp/source');
    assert.equal(recovery.launchHomeDir, '/tmp/source-home');
    assert.equal(sessionIdCase.h.calls.park.length, 1, 'the source is parked once and then restored');

    // (2) An original `--resume` launch recovers exactly, with no selector rewrite and no duplication.
    const resumeCase = await run({ agent: 'claude',
      args: ['--resume', sourceThreadId, '--model', 'sonnet'],
      launchContext: claudeCapture({ args: ['--resume', sourceThreadId, '--model', 'sonnet'] }) });
    assert.deepEqual(resumeCase.recovery.launchArgsOverride, ['--resume', sourceThreadId, '--model', 'sonnet'],
      'a valid original --resume source recovers exactly');

    // (3) Codex behavior is unchanged: a plain interactive capture still gets `resume <thread>` appended.
    const codexCase = await run({ agent: 'codex', args: ['--yolo'],
      launchContext: { executablePath: '/opt/codex', args: ['--yolo'], workingDirectory: '/tmp/source',
        homeDir: '/tmp/source-home', codexHome: '/tmp/source-home/.codex', nativeStorageRootConfiguredPath: null,
        nativeStorageRootReceipt: null, tmpDir: null, nativeConfigReceipt: { state: 'unknown' },
        providerThreadId: sourceThreadId, processGeneration: 1 } });
    assert.deepEqual(codexCase.recovery.launchArgsOverride, ['--yolo', 'resume', sourceThreadId],
      'Codex keeps its own resume normalization');

    // (4) Refusals: no capture, a foreign generation, or a foreign thread all fail closed, and the
    // failed switch never reaches a park or a restore attempt of its own.
    const refusals = [
      ['a missing capture', null],
      ['a mismatched generation', claudeCapture({ processGeneration: 0 })],
      ['a mismatched thread', claudeCapture({ providerThreadId: otherThreadId })],
    ];
    for (const [label, launchContext] of refusals) {
      const refused = await run({ agent: 'claude', args: ['--resume', sourceThreadId], launchContext });
      assert.equal(refused.recovery, null, `${label}: no restore was attempted`);
      assert.equal(refused.h.calls.wake.length, 1, `${label}: only the target attempt reached the starter`);
      const diagnostic = refused.h.calls.diagnostics
        .filter(([, kind]) => kind === 'lead-transition-source-recovery-failed');
      assert.equal(diagnostic.length, 1, `${label}: the recovery refusal is recorded`);
      assert.equal(diagnostic[0][2].reason, 'source_launch_context_unavailable', label);
    }
  });

  S.test('a status-bus edge fires the queued request once; the restore is the deferred-restore starter with the one-shot override', async () => {
    const h = runtimeHarness({ status: 'running' });
    await h.rt.request('s1', h.body({ model_id: 'claude-sonnet-5-2', scope: 'session' }));
    h.live.status = 'idle';
    h.bus.emit('verdict', { sessionId: 's1', status: 'running' }); // a running verdict never fires
    h.bus.emit('verdict', { sessionId: 's1', status: 'stalled' }); // nor a stalled one (the turn is still busy)
    await h.rt.settled('s1');
    assert.equal(h.rt.get('s1').state, 'queued');
    assert.equal(h.calls.park.length, 0);
    for (let i = 0; i < 5; i += 1) h.bus.emit('verdict', { sessionId: 's1', status: 'idle' });
    await h.rt.settled('s1');
    assert.equal(h.calls.park.length, 1);
    assert.deepEqual(h.calls.park[0], ['s1', { manual: true, relaunch: true, reason: 'model', sourceProviderThreadId: 'resume-1' }]);
    assert.equal(h.calls.wake.length, 1);
    assert.equal(h.calls.wake[0][1].launchModelOverride, 'claude-sonnet-5-2');
    assert.equal(h.calls.wake[0][1].source, 'lead-model', 'the trusted transition intent survives the runtime wrapper for this journal-owned relaunch');
    assert.equal(h.rt.get('s1').state, 'awaiting_turn');
    assert.ok(h.calls.broadcast.length >= 3 && h.calls.broadcast.every((m) => m.type === 'lead-model-request'));
  });

  // The durable claim is
  // built by the REAL runtime, so this pins its actual payload. A routed CLAUDE target continues its
  // own native transcript, so it has no conversion adapter at all -- recording the Codex
  // app-server adapter there would claim a conversion this change removed. The converter callbacks THROW:
  // entering one fails the test instead of passing through a stubbed success.
  S.test('a routed CLAUDE claim payload records no Codex conversion adapter', async () => {
    const forbidden = () => { throw new Error('the Codex history converter must not run for a Claude source'); };
    const sourceThreadId = '01234567-89ab-cdef-0123-456789abcdef';
    // The staged launch token and the ownership token are the same synthetic value on purpose: an
    // unparseable placeholder here would refuse before the claim this test is about.
    const targetToken = `ctml_${'e'.repeat(32)}`;
    const targetFingerprint = 'c'.repeat(64);
    const targetFacts = 'd'.repeat(64);
    const targetDeployment = { providerId: 'target-provider', routeId: 'target-route', wireModelId: 'target-model',
      factsRevision: targetFacts, contextTokens: 12000, inputTokens: 10000, maxOutputTokens: 1000 };
    const dbModule = {
      getSessionLeadEffort: () => null,
      getSessionLeadRoute: () => null,
      deleteSessionLeadEffort: () => 0, deleteSessionLeadRoute: () => 0,
      saveCodingModelProfile: async () => true,
      recordLeadRouteLaunchOwnership: () => true,
      beginCodingModelTransition: async (input) => { dbModule.transitionStart = input; return queuedClaimRow(input); },
      advanceCodingModelTransition: async (input) => ({ changed: true, transition: { revision: input.expectedRevision + 1 } }),
      commitCodingModelTransition: async () => ({ committed: true }),
    };
    const h = runtimeHarness({
      cmd: '/opt/claude', _claudeSessionId: sourceThreadId, _providerResumeId: sourceThreadId,
      _modelProcessGeneration: 1, _launchPlanGeneration: 1,
      args: ['--resume', sourceThreadId],
      _modelExecutionRecipe: { version: 1, ctmSessionId: 's1', processGeneration: 1, harness: 'claude-code',
        providerThreadId: sourceThreadId, routeId: null, wireModelId: null, profileFingerprint: null,
        factsRevision: null, transitionId: null },
      dbModule,
      prepareHistoryTransition: forbidden,
      requestMemdaData: async () => ({ models: [{ model_id: 'target-identity', display_name: 'Target',
        routes: [{ model_id: 'target-model', provider_id: 'target-route' }] }], next_page_token: '' }),
      readiness: { resolveRoute: async () => ({ providerId: 'target-provider', deployment: targetDeployment,
        routeMetadataRevision: targetFacts, maxOutputTokensFact: 1000, routeConfiguredMaxOutput: 1000,
        workerCapabilities: [] }) },
      prepareLeadProfile: async ({ deployment }) => ({ fingerprint: targetFingerprint,
        factsRevision: deployment.factsRevision, deployment, effectiveContext: 9000, autoCompactThreshold: 8500,
        cliVersion: '2.1.310', adapterVersion: 'fixture-v1', catalogPath: '/tmp/profile.json',
        evidenceReceipt: 'profile-proof' }),
      stageLeadTarget: async ({ targetPlan, transitionId }) => ({ ok: true, preparedLeadRoute: {
        env: { CTM_LEAD_TOKEN: targetToken }, routeId: 'target-route', model: 'target-model',
        ownership: { token: targetToken, processGeneration: targetPlan.generation, transitionId,
          staged: true, routeId: 'target-route', model: 'target-model', providerThreadId: sourceThreadId,
          profileFingerprint: targetFingerprint, factsRevision: targetFacts } } }),
    });
    // The pick must name the catalog's own WIRE model id ('target-model'): asking for an id the
    // catalog does not carry is refused as model_not_in_catalog before any claim is written.
    const result = await h.rt.request('s1',
      h.body({ model_id: 'target-model', route_id: 'target-route', scope: 'session' }));
    const payload = dbModule.transitionStart;
    assert.ok(payload, `the durable claim ran for the routed Claude target: ${JSON.stringify(result)}`);
    assert.equal(payload.targetRecipe.harness, 'claude-code');
    assert.equal(payload.targetRecipe.routeId, 'target-route', 'the target really is a routed target');
    assert.equal(payload.targetRecipe.controlAdapterVersion, null,
      'a routed Claude target records NO Codex conversion adapter');
    assert.equal(payload.targetRecipe.historyToolFilterReceipt, null,
      'a routed non-Codex target has no historical Codex tool-filter receipt');
    assert.equal(payload.sourceRecipe.controlAdapterVersion, null, 'nor does its native Claude source');
    await h.rt.settled('s1');
  });

  S.test('a request queued on a generating footer wakes on ONE idle verdict (unknown→idle emits no statechange)', async () => {
    const h = runtimeHarness({ status: 'idle', generating: true });
    const res = await h.rt.request('s1', h.body({ model_id: 'claude-sonnet-5-2', scope: 'session' }));
    assert.equal(res.request.state, 'queued');
    h.live.generating = false;
    h.bus.emit('verdict', { sessionId: 's1', status: 'idle' });
    await h.rt.settled('s1');
    assert.equal(h.calls.park.length, 1);
    assert.equal(h.rt.get('s1').state, 'awaiting_turn');
  });

  S.test('a statechange event alone no longer wakes a queued request (verdict is the single subscription)', async () => {
    const h = runtimeHarness({ status: 'running' });
    await h.rt.request('s1', h.body({ model_id: 'claude-sonnet-5-2', scope: 'session' }));
    h.live.status = 'idle';
    h.bus.emit('statechange', { sessionId: 's1', oldState: 'busy', newState: 'idle' });
    await h.rt.settled('s1');
    assert.equal(h.rt.get('s1').state, 'queued');
    assert.equal(h.calls.park.length, 0);
  });

  S.test('effort: the restore carries the effort override, the stored row feeds persistence and the options answer (stored_effort)', async () => {
    const rows = new Map([['s1', { effort: 'low' }]]);
    const writes = [];
    let lastSessionId = null;
    const dbModule = {
      getSessionLeadEffort: (id) => rows.get(id) || null,
      setSessionLeadEffort: (id, agent, effort) => { writes.push(['set', id, agent, effort]); rows.set(id, { effort }); },
      deleteSessionLeadEffort: (id) => { writes.push(['delete', id]); rows.delete(id); },
      // A conditional Apply now REQUIRES the durable journal. These seams mirror the actual
      // queued store row (and its atomic effort write) so this positive keeps exercising the real
      // effort readers/writers/restore/observation path it is about.
      saveCodingModelProfile: async () => true,
      getSessionLeadRoute: () => null, setSessionLeadRoute: () => 1, deleteSessionLeadRoute: () => 0,
      beginCodingModelTransition: async (input) => {
        lastSessionId = input.ctmSessionId;
        return { transition_id: input.transitionId, ctm_session_id: input.ctmSessionId, revision: 0, state: 'queued',
          source_generation: input.sourceGeneration, target_generation: input.targetGeneration,
          source_recipe_id: input.sourceRecipe.id, target_recipe_id: input.targetRecipe.id,
          source_recipe: input.sourceRecipe, target_recipe: input.targetRecipe, request: input.request,
          profile_fingerprint: input.profileFingerprint ?? null };
      },
      advanceCodingModelTransition: async (input) => ({ changed: true, transition: { revision: input.expectedRevision + 1 } }),
      commitCodingModelTransition: async (input) => {
        // The counted ATOMIC effort simulation: the confirmed commit is the only writer.
        if (input.effort !== undefined) {
          writes.push(['set', lastSessionId, input.agent, input.effort]);
          rows.set(lastSessionId, { effort: input.effort });
        }
        return { committed: true, revision: input.expectedRevision + 1 };
      },
    };
    const h = runtimeHarness({ dbModule, model_id: 'claude-opus-5-5',
      prepareTargetPlan: async ({ sessionId, source }) => ({ ok: true, generation: Number(source.processGeneration || 0) + 1,
        launchPlan: { sessionId, generation: Number(source.processGeneration || 0) + 1,
          agentType: 'claude', args: ['--resume', 'resume-1'],
          resume: { sessionId: 'resume-1', providerResumeId: 'resume-1' } } }) });
    const res = await h.rt.request('s1', h.body({ scope: 'session', effort: 'high' }));
    assert.equal(res.ok, true, JSON.stringify(res));
    await h.rt.settled('s1');
    assert.equal(h.calls.wake.length, 1);
    assert.equal(h.calls.wake[0][1].launchEffortOverride, 'high');
    assert.equal(h.calls.wake[0][1].launchModelOverride, undefined, 'effort-only: no model flag');
    await h.rt.observe('s1', { model: 'claude-opus-5-5', effort: 'high', source: 'transcript:turn', observedAtMs: h.rt.get('s1').relaunched_at + 5,
      turnId: 'turn-effort-1', processGeneration: 1, providerThreadId: 'resume-1', routeId: null, profileFingerprint: null, factsRevision: null });
    assert.deepEqual(writes, [['set', 's1', 'claude', 'high']]);
    const opts = await h.rt.options('s1');
    assert.equal(opts.status, 200);
    assert.equal(opts.body.stored_effort, 'high');
  });

  S.test('the observer is attached: a turn observation through the wrapped resolver settles the request', async () => {
    const h = runtimeHarness();
    await h.rt.request('s1', h.body({ model_id: 'claude-sonnet-5-2', scope: 'session' }));
    await h.rt.settled('s1');
    const t0 = h.rt.get('s1').relaunched_at;
    const resolver = leadModelObserver.wrapResolver(async () => [
      { id: 's1', modelTruth: { lastTurn: 'claude-sonnet-5-2-20261001', lastTurnId: 'turn-legacy-1', lastTurnAtMs: t0 + 20 } },
    ]);
    await resolver([{ id: 's1', agentType: 'claude', owner: { ctmSessionId: 's1', agentType: 'claude', providerSessionId: 'resume-1', processGeneration: 1, routeId: null, profileFingerprint: null, factsRevision: null } }]);
    await h.rt.settled('s1');
    for (let i = 0; i < 5 && h.rt.get('s1').state === 'awaiting_turn'; i += 1) await new Promise((resolve) => setImmediate(resolve));
    assert.equal(h.rt.get('s1').state, 'applied');
    assert.equal(h.rt.get('s1').observed_source, 'transcript:turn');
    leadModelObserver.attach(null);
  });

  S.test('recovery refuses a parked placeholder that was NOT transferred from the exact captured source', async () => {
    const threadId = '71234567-89ab-cdef-0123-456789abcdef';
    const args = ['resume', threadId];
    const h = runtimeHarness({
      cmd: 'codex', model_id: 'source-model', model_provider: 'openai', args,
      ptyProcess: { pid: 7 }, _modelProcessGeneration: 0, _launchPlanGeneration: 12,
      _providerResumeId: threadId,
      _modelExecutionRecipe: { version: 1, ctmSessionId: 's1', processGeneration: 0, harness: 'codex-cli',
        providerThreadId: threadId, routeId: null, wireModelId: null, profileFingerprint: null,
        factsRevision: null, transitionId: null },
      _modelTransitionLaunchContext: { executablePath: '/opt/codex', args, workingDirectory: '/work',
        homeDir: '/tmp/src', codexHome: '/tmp/src/.codex', processGeneration: 0, providerThreadId: threadId },
      _launchEnvOverrides: { OPENAI_API_KEY: 'sk-source-only' },
      // An UNRELATED equal-field placeholder: same id, same tuple, same fields -- but no private
      // transfer receipt, so it must never receive the captured recovery options.
      parkSession: async (id) => {
        const current = h.sessions.get(id);
        const links = Array.isArray(current.args) ? [...current.args] : args;
        h.sessions.set(id, { ...current, id, ptyProcess: null, _restoreDeferred: true,
          _launchPlanGeneration: current._launchPlanGeneration ?? 0, args: links });
        return { ok: true };
      },
    });
    const result = await h.rt.recoverUnownedTransition({ sessionId: 's1', actual: {
      processGeneration: 13, providerThreadId: threadId },
      transition: { source_recipe: { id: 'transition:source', harness: 'codex-cli',
        providerThreadId: threadId, sourceModelId: 'source-model', processGeneration: 0 } } });
    assert.equal(result.ok, false, JSON.stringify(result));
    assert.equal(h.calls.wake.length, 0, 'an unrelated placeholder is never woken with recovery options');
  });

  S.test('a wake already in flight (it would dedupe and drop the flag) is reported as not restarted, never as success', async () => {
    const h = runtimeHarness();
    h.sessions.get('s1').ptyProcess = null; // already parked: a placeholder
    h.sessions.get('s1')._restoreDeferred = true;
    h.sessions.get('s1').args = ['--resume', 'resume-1'];
    h.sessions.get('s1')._activationStartPromise = Promise.resolve(true);
    await h.rt.request('s1', h.body({ model_id: 'claude-sonnet-5-2', scope: 'session' }));
    await h.rt.settled('s1');
    assert.equal(h.rt.get('s1').state, 'failed');
    assert.equal(h.rt.get('s1').reason, 'relaunch_failed');
    assert.equal(h.calls.wake.length, 0);
    // Never silent: the refusal names WHICH condition failed (an in-flight activation here), so a
    // wake that stole the placeholder is traceable from session_diagnostics alone.
    assert.deepEqual(
      h.calls.diagnostics.filter(([, kind]) => kind === 'deferred-restore-skip'),
      [['s1', 'deferred-restore-skip', { reason: 'lead_switch_activation_in_flight', source: 'lead-model' }]],
    );
  });

  S.test('the switch service exposes ownsParkedSession: true only in the relaunching window', async () => {
    const h = runtimeHarness();
    assert.equal(typeof h.rt.ownsParkedSession, 'function');
    assert.equal(h.rt.ownsParkedSession('s1'), false, 'a session with no request is not owned');
    h.sessions.get('s1').ptyProcess = null; // already parked: a placeholder
    h.sessions.get('s1')._restoreDeferred = true;
    h.sessions.get('s1').args = ['--resume', 'resume-1'];
    await h.rt.request('s1', h.body({ model_id: 'claude-sonnet-5-2', scope: 'session' }));
    assert.equal(h.rt.get('s1').state, 'relaunching', 'the request claimed the relaunching window');
    assert.equal(h.rt.ownsParkedSession('s1'), true, 'while relaunching the switch owns the parked placeholder');
    assert.equal(h.rt.ownsParkedSession('other'), false, 'an unrelated id is never owned');
    await h.rt.settled('s1');
    assert.equal(h.rt.ownsParkedSession('s1'), false, 'once settled the switch no longer owns the placeholder');
  });

  function routedRuntimeHarness(initial = {}) {
    const { setLeadRouteReadiness } = require('../../../lib/session-create/proxy-route-readiness');
    const { authorizeLiveTargetRestore, forwardControllerRestoreClaim } = require('../../../lib/lead-model-restore-reconciliation');
    const runtimeDeployment = {
      version: 1, providerId: 'r1', routeId: 'r1', wireModelId: 'deepseek-v4p1-flash',
      identityId: 'deepseek-v4p1-flash', factsRevision: 'e'.repeat(64), protocol: 'openai-responses',
      contextTokens: 1000000, inputTokens: null, maxOutputTokens: 65536, limitsSource: 'vendor',
      sourceKey: 'test-vendor', observedAt: '2026-10-13T00:00:00.000Z', inputModalities: ['text'],
      toolCalling: null, reasoningLevels: ['low', 'medium'],
    };
    const runtimeMetadataRevision = 'f'.repeat(64);
    // readyRoute: false -> the proxy singleton is unconfigured (null); otherwise configure it.
    if (initial.readyRoute === false) setLeadRouteReadiness(null);
    else setLeadRouteReadiness({
      resolveRoute: initial.resolveRoute || (async () => ({ alias: 'r1', model: 'deepseek-v4p1-flash', deployment: runtimeDeployment, routeMetadataRevision: runtimeMetadataRevision })),
      waitForProxyHealth: async () => true, pushRoutesIfNeeded: async () => true, probeUpstream: async () => true,
    });
    // The default catalog is the REAL identity-grouped shape — one item per identity, the
    // wire model id and its provider only inside `routes[]`, and NO top-level provider_id (0 of
    // 521 live items carry one, so a flat row can no longer reach this match at all). The identity id
    // is deliberately NOT the wire id: matching on it must fail.
    // The shipped fixture's two routes are the portkey-* provider ids; roughly ten existing routed
    // tests here (and their persisted routeWrites) request `r1`/`deepseek-v4p1-flash` and mean exactly
    // that pair, so this default keeps their intent byte-for-byte. The REAL fixture item is driven
    // end-to-end by the first test below.
    const catalog = initial.catalog || [{
      model_id: 'deepseek-v4.1-flash', display_name: 'DeepSeek V4.1 Flash', provider_type: 'deepseek',
      context_window: 1000000,
      routes: [{ model_id: 'deepseek-v4p1-flash', display_name: 'deepseek-v4p1-flash', provider_id: 'r1',
        provider_name: 'modal', connection_kind: 'portkey', source: 'portkey', has_key: true }],
    }];
    // A test may replace the reader outright (catalog_unavailable); the default serves `catalog`.
    const requestMemdaData = initial.requestMemdaData || (async () => ({ models: catalog, next_page_token: '' }));
    const routeRows = new Map();
    if (initial.sourceRoute) routeRows.set('s1', initial.sourceRoute);
    const routeWrites = [];
    const transitionRows = new Map();
    const stagedTokens = new Map();
    const dbModule = {
      getSessionLeadEffort: () => null, setSessionLeadEffort: () => {}, deleteSessionLeadEffort: () => {},
      getSessionLeadRoute: (id) => routeRows.get(id) || null,
      setSessionLeadRoute: (row) => { routeWrites.push(['set', row]); routeRows.set(row.ctmSessionId, { route_id: row.routeId, model: row.model, display: row.display, context_window: row.contextWindow }); return routeRows.get(row.ctmSessionId); },
      deleteSessionLeadRoute: (id) => { routeWrites.push(['delete', id]); routeRows.delete(id); return 1; },
      saveCodingModelProfile: initial.saveCodingModelProfile || (async () => true),
      beginCodingModelTransition: async (input) => {
        const row = queuedClaimRow(input);
        transitionRows.set(input.transitionId, row);
        return row;
      },
      getCodingModelTransition: (transitionId) => transitionRows.get(transitionId) || null,
      getCodingModelTransitionStagedToken: ({ transitionId }) => {
        const staged = stagedTokens.get(transitionId);
        return staged ? { token: staged.token, transition_id: staged.transitionId,
          process_generation: staged.generation, route_id: staged.routeId, alias: staged.alias,
          model: staged.model, provider_thread_id: staged.providerThreadId,
          profile_fingerprint: staged.profileFingerprint, facts_revision: staged.factsRevision } : null;
      },
      advanceCodingModelTransition: async (input) => {
        const row = transitionRows.get(input.transitionId);
        if (row) { row.revision = input.expectedRevision + 1; row.state = input.state; }
        return { changed: true, transition: { revision: input.expectedRevision + 1 } };
      },
      commitCodingModelTransition: async (input) => {
        if (typeof initial.commitCodingModelTransition === 'function') {
          return initial.commitCodingModelTransition(input, { routeWrites, routeRows, transitionRows, stagedTokens });
        }
        if (input.route) {
          const row = { ctmSessionId: 's1', agent: input.route.agent, routeId: input.route.routeId, model: input.route.model, display: input.route.display, contextWindow: input.route.contextWindow, profileFingerprint: input.profileFingerprint, factsRevision: input.factsRevision, processGeneration: input.targetGeneration, transitionId: input.transitionId };
          routeWrites.push(['set', row]);
          routeRows.set('s1', { route_id: row.routeId, model: row.model, display: row.display, context_window: row.contextWindow, profile_fingerprint: row.profileFingerprint, facts_revision: row.factsRevision, process_generation: row.processGeneration, transition_id: row.transitionId });
        } else if (input.clearRoute) { routeWrites.push(['delete', 's1']); routeRows.delete('s1'); }
        return { committed: true, revision: input.expectedRevision + 1 };
      },
    };
    const h = runtimeHarness({ dbModule, requestMemdaData,
      stageTokenCapture: (input) => stagedTokens.set(input.transitionId, input),
      ...(initial.prepareTargetPlan ? { prepareTargetPlan: initial.prepareTargetPlan } : {}),
      ...(typeof initial.resolveSourceHistoryMode === 'function'
        ? { resolveSourceHistoryMode: initial.resolveSourceHistoryMode } : {}),
      ...(initial.prepareHistoryTransition ? { prepareHistoryTransition: initial.prepareHistoryTransition } : {}),
      ...(typeof initial.startDeferredRestoreSession === 'function'
        ? { startDeferredRestoreSession: initial.startDeferredRestoreSession } : {}),
      ...(Object.hasOwn(initial, 'listCodexModels') ? { listCodexModels: initial.listCodexModels } : {}),
      // The profile preparer is trusted DI on the runtime factory too: the trusted DI injects the exact
      // `harness_catalog_probe_*` failures the measured probe raises, without spawning a CLI.
      ...(typeof initial.prepareLeadProfile === 'function' ? { prepareLeadProfile: initial.prepareLeadProfile } : {}),
      ...(initial.restoreBoundary ? { restoreBoundary: async (placeholder, opts, context) => {
        const forwarded = forwardControllerRestoreClaim({ ...opts, source: 'attach' }, opts);
        const transition = dbModule.getCodingModelTransition(opts.leadModelTransition?.transitionId);
        const stagedToken = dbModule.getCodingModelTransitionStagedToken({ transitionId: transition?.transition_id });
        const authorization = authorizeLiveTargetRestore({ transition, options: forwarded,
          launchPlan: opts.preparedLaunchPlan, stagedToken });
        const route = opts.launchLeadRoute, prepared = route?.preparedPlan, ownership = prepared?.ownership;
        const authorizationDebug = { source: opts.source, claimPresent: !!opts.leadModelTransition,
          claimRevision: opts.leadModelTransition?.revision, journalRevision: transition?.revision,
          journalState: transition?.state, sourceGeneration: transition?.source_generation,
          targetGeneration: transition?.target_generation, planGeneration: opts.preparedLaunchPlan?.generation,
          journalId: transition?.transition_id, claimId: opts.leadModelTransition?.transitionId,
          journalCtmId: transition?.ctm_session_id, sourceClaimGeneration: opts.leadModelTransition?.sourceGeneration,
          targetClaimGeneration: opts.leadModelTransition?.targetGeneration,
          recipeThread: transition?.target_recipe?.providerThreadId,
          planThread: opts.preparedLaunchPlan?.resume?.sessionId,
          recipeHarness: transition?.target_recipe?.harness,
          planAgent: opts.preparedLaunchPlan?.agentType,
          recipeGeneration: transition?.target_recipe?.processGeneration,
          overrideModel: opts.launchModelOverride, recipeModel: transition?.target_recipe?.wireModelId,
          forwardedClaimPresent: !!forwarded.leadModelTransition,
          enumerableClaim: Object.keys(forwarded).includes('leadModelTransition'),
          brandCount: Object.getOwnPropertySymbols(forwarded).length,
          routeIdMatch: route?.routeId === transition?.target_recipe?.routeId,
          routeModelMatch: route?.model === transition?.target_recipe?.wireModelId,
          routeTransitionMatch: route?.transitionId === transition?.transition_id,
          routeRevisionMatch: Number(route?.transitionRevision) === Number(transition?.revision),
          routeSourceGeneration: route?.sourceGeneration, routeSourceGenerationMatch: Number(route?.sourceGeneration) === Number(transition?.source_generation),
          routeGenerationMatch: Number(route?.targetGeneration) === Number(transition?.target_generation),
          routeThreadMatch: route?.providerThreadId === transition?.target_recipe?.providerThreadId,
          routeProfileMatch: route?.profileFingerprint === transition?.target_recipe?.profileFingerprint,
          routeFactsMatch: route?.factsRevision === transition?.target_recipe?.factsRevision,
          profileMatch: prepared?.profile?.fingerprint === transition?.target_recipe?.profileFingerprint,
          factsMatch: prepared?.profile?.factsRevision === transition?.target_recipe?.factsRevision,
          ownershipStaged: ownership?.staged === true,
          tokenEnvMatches: ownership?.token === prepared?.env?.[transition?.target_recipe?.harness === 'codex-cli'
            ? 'CTM_LEAD_TOKEN' : 'ANTHROPIC_AUTH_TOKEN'] && stagedToken?.token === ownership?.token,
          stagedOwnerMatch: stagedToken?.transition_id === transition?.transition_id
            && Number(stagedToken?.process_generation) === Number(transition?.target_generation)
            && stagedToken?.provider_thread_id === transition?.target_recipe?.providerThreadId,
          stagedAlias: stagedToken?.alias, stagedRouteId: stagedToken?.route_id,
          stagedModel: stagedToken?.model, stagedFingerprintMatch: stagedToken?.profile_fingerprint === transition?.target_recipe?.profileFingerprint,
          stagedFactsMatch: stagedToken?.facts_revision === transition?.target_recipe?.factsRevision };
        return initial.restoreBoundary(placeholder, opts, { ...context, options: opts, forwarded, transition, stagedToken, authorization, authorizationDebug });
      } } : {}),
      ...initial.session });
    return { ...h, routeWrites, routeRows, setLeadRouteReadiness };
  }

  S.registerRuntimeRouteRefusalCases({
    GENERIC_ROUTE_REFUSAL: GENERIC_ROUTE_REFUSAL,
    ROUTE_REFUSAL_MESSAGES: S.ROUTE_REFUSAL_MESSAGES,
    __dirname: S.__dirname,
    assert: assert,
    fs: fs,
    path: path,
    routedRuntimeHarness: routedRuntimeHarness,
    test: S.test,
  });

  // A routed lead's effort levels come from the deployment Memda published for that
  // route — for BOTH agents. Codex receives the pick as `-c model_reasoning_effort=<v>`, so an empty
  // level list (not the agent) is what makes an effort unadjustable.
  S.registerRuntimeDeploymentCases({
    ROUTE_REFUSAL_MESSAGES: S.ROUTE_REFUSAL_MESSAGES,
    __dirname: S.__dirname,
    assert: assert,
    fs: fs,
    path: path,
    routedRuntimeHarness: routedRuntimeHarness,
    test: S.test,
  });

  S.registerRuntimeCommitCases({
    assert: assert,
    routedRuntimeHarness: routedRuntimeHarness,
    runtimeHarness: runtimeHarness,
    test: S.test,
  });

  // -------------------------------------------------------------------------------------------
  // Conditional Apply through the REAL runtime factory. The settled wiring is: the existing
  // _codingSessionModelRuntime (whose publicFields(session).model_owner is the ONLY canonical owner)
  // and requestOwner:(op,payload) => _runCtmDbWorkerOp(op,payload) are handed to
  // createLeadModelSwitchRuntime, which supplies the private capture fence and the async intent read.
  // These cases execute that real factory with a real createCodingSessionModelRuntime; the new host
  // dependencies are ignored today, so they are the expected RED for the handoff.
  // -------------------------------------------------------------------------------------------
  S.registerRuntimeConditionalApplyCases({
    assert: assert,
    describe: S.describe,
    queuedClaimRow: queuedClaimRow,
    runtimeHarness: runtimeHarness,
    test: S.test,
  });

});