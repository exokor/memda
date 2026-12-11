'use strict';

// Build the suite fixture with its owner callbacks; each harness keeps its own state.
function createLeadModelSwitchHarness({ createLeadModelSwitch, ownerOfInfo, sameOwnerTuple }) {
  function harness(init = {}) {
    let clock = 10_000;
    let idSeq = 0;
    const nextUuid = () => `6d1f0c8a-0000-4000-8000-${String(++idSeq).padStart(12, '0')}`;
    const calls = { park: [], restore: [], fences: [], recovery: [], broadcast: [], defaults: [], defaultEfforts: [], persisted: [], persistedRoutes: [], commitAttempts: 0, pty: [], journal: [], transitionBegins: 0, diagnostics: [] };
    // The harness records every `diagnostic(id, kind, detail)` the factory emits so a
    // refusal can prove it left exactly one row (a bare default `() => {}` would hide it).
    const diagnostic = (id, kind, detail) => calls.diagnostics.push([id, kind, detail]);
    const state = {
      idle: true,
      efforts: { values: ['low', 'medium', 'high'], model_default: 'medium' },
      stored: null,
      effortDefaultResult: { state: 'written' },
      persistError: null,
      info: { type: 'pty', agent: 'claude', modelId: 'claude-opus-5-5', resumeId: 'resume-1', live: true, pty: { write: (d) => calls.pty.push(d) } },
      parkResult: { ok: true },
      restoreResult: true,
      restoreError: null,
      defaultResult: { state: 'written', filePath: '/home/u/.codex/config.toml' },
      route: null,
      resolveLeadRoute: { ok: false, reason: 'proxy_unconfigured' },
      prepareHistoryResult: { ok: true, checkpoint: 'fixture-checkpoint' },
      persistRouteError: null,
      ...init,
    };
    // The state-machine harness models a normally launched source with a known empty override
    // set unless a test explicitly supplies captured, unknown, or unavailable evidence.
    if (!Object.hasOwn(state.info, 'launchEnvironment')) {
      state.info = { ...state.info, launchEnvironment: { state: 'captured', values: {} } };
    }
    const timers = [];
    const svc = createLeadModelSwitch({
      getSessionInfo: (id) => (id === 's1' ? state.info : null),
      isIdle: async () => (typeof state.idle === 'function' ? state.idle() : state.idle),
      // The two settled conditional-Apply seams. The default private capture derives its
      // canonical owner from the ACTIVE session info (or an explicit ownerRef), and the default
      // durable read is an explicit revision-0/null absence.
      captureActionContext: typeof state.captureActionContext === 'function' ? state.captureActionContext
        : ((id) => {
          if (id !== 's1' || !state.info) return null;
          if (state.ownerRef) { const owner = state.ownerRef.current; return { owner, isCurrent: () => state.ownerRef.current === owner }; }
          const owner = ownerOfInfo(state.info);
          return { owner, isCurrent: () => sameOwnerTuple(ownerOfInfo(state.info), owner) };
        }),
      readModelIntent: typeof state.readModelIntent === 'function'
        ? state.readModelIntent : (async () => ({ revision: 0, intent: null })),
      park: async (id, opts) => { const { signal, revision, sourceGeneration, ...publicOpts } = opts; calls.fences.push({ stage: 'park', signal, revision, sourceGeneration }); calls.park.push({ id, opts: publicOpts }); return typeof state.parkResult === 'function' ? state.parkResult() : state.parkResult; },
      restore: async (id, opts) => {
        const { signal, revision, sourceGeneration, ...publicOpts } = opts;
        calls.fences.push({ stage: 'restore', signal, revision, sourceGeneration });
        calls.restore.push({ id, opts: publicOpts });
        if (state.restoreError) throw state.restoreError;
        return typeof state.restoreResult === 'function' ? state.restoreResult() : state.restoreResult;
      },
      writeCodexDefault: async (model) => { calls.defaults.push(model); return state.defaultResult; },
      writeCodexDefaultEffort: async (effort) => { calls.defaultEfforts.push(effort); return state.effortDefaultResult; },
      effortsFor: async () => state.efforts,
      getStoredEffort: () => state.stored,
      persistEffort: (id, agent, effort) => { if (state.persistError) throw state.persistError; calls.persisted.push([id, agent, effort]); },
      ...(typeof state.prepareTargetPlan === 'function' ? { prepareTargetPlan: state.prepareTargetPlan } : {}),
      ...(typeof state.stageTarget === 'function' ? { stageTarget: state.stageTarget } : {}),
      cleanupStagedTarget: async (input) => {
        calls.stagedCleanup = [...(calls.stagedCleanup || []), input];
        return typeof state.cleanupStagedTarget === 'function' ? state.cleanupStagedTarget(input) : true;
      },
      resolveLeadRoute: async (agent, routeId, modelId, sessionId) => (typeof state.resolveLeadRoute === 'function' ? state.resolveLeadRoute(agent, routeId, modelId, sessionId) : state.resolveLeadRoute),
      // A scenario may supply its OWN converter callback (e.g. one that throws) so a Claude
      // transition proves the converter is never entered, instead of stubbing a successful result.
      prepareHistory: typeof state.prepareHistory === 'function'
        ? state.prepareHistory : (async () => state.prepareHistoryResult),
      ...(typeof state.finalizeHistoryHandoff === 'function'
        ? { finalizeHistoryHandoff: state.finalizeHistoryHandoff } : {}),
      ...(typeof state.revalidateHistoryBeforePark === 'function'
        ? { revalidateHistoryBeforePark: state.revalidateHistoryBeforePark } : {}),
      beginTransition: state.beginTransition || (async ({ transitionId, sessionId, source, target }) => {
        calls.transitionBegins += 1;
        const sourceGeneration = Number(source.processGeneration || 0);
        const targetGeneration = sourceGeneration + 1;
        const targetProfile = target.preparedProfile || null;
        const sourceRecipe = { id: `${transitionId}:source`, sessionId, providerThreadId: source.providerThreadId || 'resume-1', harness: 'claude-code', processGeneration: sourceGeneration, profileFingerprint: source.profileFingerprint || null, routeId: source.routeId || null, wireModelId: source.modelId || null };
        const targetRecipe = { id: `${transitionId}:target`, sessionId, providerThreadId: source.providerThreadId || 'resume-1', harness: 'claude-code', processGeneration: targetGeneration, profileFingerprint: targetProfile?.fingerprint || target.profileFingerprint || null, factsRevision: target.factsRevision || null, routeId: target.routeId, wireModelId: target.modelId };
        return { ok: true, transition: { transitionId, revision: 0, state: 'queued', sourceGeneration, targetGeneration, sourceRecipeId: sourceRecipe.id, sourceRecipe, targetRecipeId: targetRecipe.id, targetRecipe } };
      }),
      advanceTransition: state.advanceTransition || (async (input) => { calls.journal.push(input.state); return { changed: true, transition: { revision: input.expectedRevision + 1 } }; }),
      commitTransition: typeof state.commitTransition === 'function' ? state.commitTransition : async ({ entry, routePlan, effortPlan }) => {
        calls.commitAttempts += 1;
        if (state.commitStarted) state.commitStarted();
        if (state.commitGate) await state.commitGate;
        if (effortPlan.action !== 'none') {
          if (state.persistError) throw state.persistError;
          calls.persisted.push([entry.req.ctm_session_id, entry.req.agent, effortPlan.action === 'set' ? effortPlan.value : null]);
        }
        if (routePlan || !entry.req.effort_only) {
          if (state.persistRouteError) throw state.persistRouteError;
          calls.persistedRoutes.push([entry.req.ctm_session_id, entry.req.agent, routePlan ? {
            routeId: routePlan.routeId, model: routePlan.model, display: routePlan.display,
            contextWindow: routePlan.contextWindow, profileFingerprint: routePlan.profileFingerprint || null,
            factsRevision: routePlan.deployment?.factsRevision || null,
            processGeneration: entry.transition.targetGeneration ?? routePlan.processGeneration ?? null,
            transitionId: entry.transition.transitionId,
          } : null]);
        }
        return { committed: true };
      },
      recoverSource: async (input) => { calls.recovery.push(input); if (state.recoveryGate) await state.recoveryGate; return typeof state.recoverResult === 'function' ? state.recoverResult(input) : { ok: true }; },
      getLeadRoute: () => state.route,
      persistLeadRoute: (id, agent, route) => { if (state.persistRouteError) throw state.persistRouteError; calls.persistedRoutes.push([id, agent, route]); },
      broadcast: (msg) => calls.broadcast.push(msg),
      now: () => { clock += 10; return clock; },
      newId: typeof state.newId === 'function' ? state.newId : () => nextUuid(),
      relaunchDeadlineMs: 1000,
      setTimeoutFn: (fn, ms) => { const timer = { fn, ms }; timers.push(timer); return timer; },
      clearTimeoutFn: (timer) => { timer.cleared = true; },
      diagnostic,
    });
    // Per-harness explicit body builders, closing over THIS harness's own state. Bodies capture a
    // valid owner/revision AT CONSTRUCTION TIME; `svc.request` is never proxied or enriched.
    const pre = (extra = {}) => ({ client_request_id: 'c1',
      expected_owner: ownerOfInfo(state.info), expected_intent_revision: 0, ...extra });
    return { svc, calls, state, timers, now: () => clock, pre,
      pick: (model = 'claude-sonnet-5-2', scope = 'session', extra = {}) => ({
        model_id: model, scope, ...pre(extra) }),
      routedPick: (model = 'deepseek-v4p1-flash', scope = 'session', extra = {}) => ({
        model_id: model, route_id: 'r1', scope, ...pre(extra) }),
    };
  }

  return harness;
}

module.exports = { createLeadModelSwitchHarness };
