'use strict';

/**
 * Build one request handler per lead-model controller. Shared maps and callbacks
 * retain their controller-owned identities; the private admission counter has
 * the same lifetime as the returned handler. State-object properties stay live
 * because request reads the original objects at their original call sites.
 */
function createLeadModelRequest({
  S, pstripBrackets, getSessionInfo, diagnostic, entries, publicRequest, isPending, refuse,
  captureActionContext, readModelIntent, requestReuseIsCurrent, beginTransition,
  requestControllers, requestRevisions, newId, settle, getLeadRoute, now, emit,
  resolveSourceHistoryMode, prepareTargetPlan, fail, resolveLeadRoute, effortsFor,
  getStoredEffort, advanceTransition, advanceJournal, prepareHistory, transition,
  stageTarget, cleanupStaged, effortPlans, routePlans, tryFire,
}) {
  // ONE monotonic PRIVATE admission ordinal per factory, captured per valid request and
  // recorded on accepted entries. Its only job is to fence completion reordering: an older request
  // whose async preflight finishes after a newer one was already accepted must not supersede it.
  // It is not persisted, not published and grants no authority.
  let admissionSeq = 0;

  async function request(sessionId, body = {}) {
    const id = String(sessionId || '');
    // Normalizing the ORIGINAL action (and fixing its semantic key) is the FIRST thing that
    // happens, before anything below can abort, supersede, prepare, claim, park or spawn.
    const normalized = S.normalizeSessionModelAction(body);
    if (!normalized.ok) return S.normalizeActionRefusal(normalized);
    const action = normalized.action;
    const actionKey = S.sessionModelActionKey(action);
    const scope = action.scope;
    const clientRequestId = action.clientRequestId;
    const effortProvided = action.effort.present;
    const effort = effortProvided ? action.effort.value : '';
    // A routed request is keyed by (route_id, model). A route with no model is refused here:
    // there is no per-route default model to fall back to, so an effort-only routed pick is invalid.
    let routeId = action.routeId || '';
    let modelId = action.modelId || '';
    if (routeId && !modelId) return refuse(400, 'invalid_model_id', { model_id: modelId });
    if (modelId && !S.isValidOverrideModel(modelId)) return refuse(400, 'invalid_model_id', { model_id: modelId });
    if (!modelId && !effortProvided) return refuse(400, 'invalid_model_id', { model_id: modelId });
    if (!S.SCOPES.includes(scope)) return refuse(400, 'invalid_scope', { scopes: S.SCOPES });

    const info = id ? getSessionInfo(id) : null;
    if (!info) return refuse(404, 'session_not_found');
    const unsupported = pstripBrackets.unsupportedReason(info);
    if (unsupported) return refuse(409, 'lead_switch_unsupported', { reason: unsupported });
    // A gateway model can never become a CLI default (Codex's config.toml must stay runnable
    // by a plain `codex`; Claude has no CTM-writable default). Checked before the native
    // session+default rule so a routed request is refused on BOTH agents.
    if (routeId && scope === 'session+default') {
      return refuse(400, 'lead_default_routed_unsupported', {
        message: `A gateway model can't be your ${info.agent === 'codex' ? 'Codex' : 'Claude Code'} default.`,
      });
    }
    // Effort-only: the target model is the session's current one (relaunched without a model flag).
    const effortOnly = !modelId;
    if (effortOnly) {
      modelId = typeof info.modelId === 'string' ? info.modelId.trim() : '';
      if (!modelId) return refuse(400, 'lead_model_unknown', { message: 'This session has not reported its model yet, so its effort cannot be changed. Pick a model instead.' });
    }
    // `isSwitchableModel` is the NATIVE validator (Claude ids/aliases). A routed model is
    // any catalog model the route serves, validated by resolveLeadRoute below instead.
    if (!routeId && !effortOnly && !pstripBrackets.isSwitchableModel(info.agent, modelId)) return refuse(400, 'lead_model_not_switchable', { model_id: modelId });
    if (scope === 'session+default' && info.agent !== 'codex') return refuse(400, 'lead_default_unsupported', { agent: info.agent });
    if (info.launchEnvironment?.state !== 'captured') {
      try { diagnostic(id, 'lead-model-refused', { reason: 'source_launch_environment_unavailable', cause: info.launchEnvironment?.reason ?? null }); } catch (error) { process.stderr.write(`[lead-transition] diagnostic sink failed code=${String(error?.code || 'sink_failed').slice(0, 64)}\n`); }
      return refuse(409, 'lead_switch_unsupported', { reason: 'source_launch_environment_unavailable', cause: info.launchEnvironment?.reason ?? null, message: 'The source launch environment cannot be recovered safely, so its process was left running.' });
    }

    const existing = entries.get(id);
    // Dedup: the same client request id may only ever name the SAME original semantic action.
    // A different key is refused FIRST -- before any side effect at all, including a committing or
    // recovering phase. A matching key is NOT a currentness proof: the reuse decision is made after
    // the async intent preflight below, against the phase-appropriate lifetime.
    if (existing && existing.req.client_request_id === clientRequestId && existing.actionKey !== actionKey) {
      return refuse(409, 'client_request_conflict');
    }
    if (existing?.confirmationPromise) return refuse(409, 'lead_transition_committing', { request: publicRequest(existing.req) });
    // Only a recovery that is RUNNING blocks a pick. One waiting for idle is superseded by the pick
    // (whose own park waits for idle), and one that ended without restoring the source must not
    // refuse every later pick until a CTM restart.
    if (existing?.recoveryRunning && ['cancelled', 'failed'].includes(existing.req.state)) {
      return refuse(409, 'lead_switch_recovery_in_flight', { request: publicRequest(existing.req) });
    }
    if (existing?.req.state === 'awaiting_turn' && existing.handoffStarted && !existing.recovered) {
      return refuse(409, 'lead_switch_recovery_required', { request: publicRequest(existing.req),
        message: 'The current provider handoff must be confirmed or recovered before another model change can start.' });
    }
    if (isPending(existing)) {
      if (existing.req.state === 'relaunching' && existing.handoffStarted) return refuse(409, 'lead_switch_in_flight', { request: publicRequest(existing.req) });
    }
    // The immutable SOURCE precondition. The serving runtime's private capture is the ONLY
    // canonical owner resolver here; a null owner is an explicit owner_not_ready (never a
    // synthesized generation) and a captured owner that differs from the submitted tuple is drift.
    const captured = typeof captureActionContext === 'function' ? captureActionContext(id) : null;
    if (!captured || !captured.owner) return refuse(409, 'owner_not_ready');
    if (!S.sameCoreOwner(captured.owner, action.expectedOwner)) return refuse(409, 'model_owner_changed');
    // A canonical tuple that names another slot or another harness cannot authorize THIS session,
    // even when the submitted body repeats it.
    if (captured.owner.ctmSessionId !== id || captured.owner.agentType !== info.agent) {
      return refuse(409, 'model_owner_changed');
    }
    // The ORIGINAL private predicate is REQUIRED for every new action: a missing/non-function
    // `isCurrent` is never an optional permission, and this is checked before the intent read, the
    // old-request abort and every other side effect.
    if (typeof captured.isCurrent !== 'function') return refuse(409, 'model_owner_changed');
    // Declared immediately after capture, BEFORE its first use below -- never a temporal dead zone.
    const sourceStillMatches = () => captured.isCurrent() === true;
    const admissionOrdinal = (admissionSeq += 1);
    // The durable intent revision is read ASYNCHRONOUSLY through the injected seam, and the
    // private capture is rechecked around that await. Nothing below this point runs on a refusal.
    const intentCheck = await S.readSessionModelActionIntent({
      sessionId: id, expectedIntentRevision: action.expectedIntentRevision, readModelIntent,
      isCurrent: typeof captured.isCurrent === 'function' ? () => captured.isCurrent() : undefined,
    });
    if (!intentCheck.ok) return S.normalizeActionRefusal(intentCheck);
    // The dedup decision is re-made against the CURRENT entry after the await, so two simultaneous
    // identical requests cannot both reach the journal, and a late preflight from an older request
    // can never supersede a newer one that was already accepted.
    const currentEntry = entries.get(id);
    if (currentEntry && Number(currentEntry.admissionOrdinal || 0) > admissionOrdinal) {
      return refuse(409, 'lead_switch_superseded', { request: publicRequest(currentEntry.req) });
    }
    if (currentEntry && currentEntry.req.client_request_id === clientRequestId) {
      if (currentEntry.actionKey !== actionKey) return refuse(409, 'client_request_conflict');
      if (!requestReuseIsCurrent(currentEntry)) {
        return refuse(409, 'lead_switch_superseded', { request: publicRequest(currentEntry.req) });
      }
      return { ok: true, request: publicRequest(currentEntry.req) };
    }
    // A NEW action requires the existing durable journal. There is no legacy direct-write fallback:
    // without a claim boundary the request is refused before park, restore or any direct write.
    if (typeof beginTransition !== 'function') return refuse(409, 'lead_transition_unavailable');
    requestControllers.get(id)?.abort();
    const requestRevision = (requestRevisions.get(id) || 0) + 1;
    requestRevisions.set(id, requestRevision);
    const requestId = newId();
    const controller = new AbortController();
    requestControllers.set(id, controller);
    const ownsRequest = () => requestRevisions.get(id) === requestRevision && !controller.signal.aborted;
    const superseded = () => refuse(409, 'lead_switch_superseded', { request: publicRequest(entries.get(id)?.req || {}) });
    if (isPending(existing)) settle(existing, 'cancelled', 'superseded', 'replaced by a newer pick');
    for (const [promise, operation] of [
      [existing?.claimPromise, 'claim'], [existing?.stagePromise, 'stage'],
      [existing?.journalTail, 'journal'], [existing?.stagedCleanupPromise, 'staged-cleanup'],
    ]) {
      if (!promise) continue;
      try { await promise; }
      catch (error) {
        diagnostic(id, 'lead-transition-prior-operation-failed', {
          operation, code: String(error?.code || 'operation_failed').slice(0, 64),
        });
        return refuse(409, 'lead_transition_cleanup_unavailable');
      }
    }
    if (existing?.journalUncertain) {
      diagnostic(id, 'lead-transition-journal-outcome-unknown', {
        state: existing.journalUncertain.state,
        code: String(existing.journalUncertain.error?.code || 'journal_outcome_unknown').slice(0, 64),
      });
      return refuse(409, 'lead_transition_cleanup_unavailable');
    }
    if (!ownsRequest()) return superseded();
    // Source barrier: the ORIGINAL private predicate is rechecked after the prior-operation
    // cleanup awaits and before the next source-owned operation.
    if (!sourceStillMatches()) return refuse(409, 'model_owner_changed');
    // For a NEW action the SOURCE identity is the accepted canonical capture, never the
    // legacy getSessionInfo fallback (which prefers a positive _modelProcessGeneration and would
    // turn canonical 0 / physical 12 into 12). Legacy info stays private metadata only.
    const sourceGeneration = captured.owner.processGeneration;
    const sourceThreadId = captured.owner.providerSessionId;
    let sourceLeadRoute = null;
    try { sourceLeadRoute = getLeadRoute(id) || null; }
    catch (error) {
      diagnostic(id, 'lead-transition-source-route-read-failed', { code: String(error?.code || 'route_read_failed').slice(0, 64) });
      return refuse(409, 'source_route_owner_unavailable');
    }
    // The current routed row submits an effort-only body without route_id or model_id.
    // Resolve it back to the captured route so the transition still stages and verifies
    // the exact target profile/token owner for this provider lifetime.
    if (effortOnly && !routeId && sourceLeadRoute) {
      routeId = String(sourceLeadRoute.route_id || sourceLeadRoute.routeId || '');
    }
    // The ORIGINAL private predicate (`sourceStillMatches`, declared right after the capture) is the
    // only source-currentness proof: an object/adapter/recipe replacement with the SAME public tuple
    // is refused, never borrowed. It is phase-aware — callers must not apply it after the source has
    // legitimately been parked.
    let routed = null;
    let supported = null;
    let targetPlan = null;
    let historyPreparation = null;
    const entry = {
      req: {
        id: requestId, ctm_session_id: id, client_request_id: clientRequestId,
        agent: info.agent, model_id: modelId, effort: effort || null, effort_only: effortOnly,
        scope, state: 'preparing', phase: 'preparing', reason: null, detail: '', cancellable: true, requested_at: now(),
        revision: requestRevision, source_generation: sourceGeneration, relaunched_at: null, settled_at: null,
        observed_model: null, observed_effort: null, observed_source: null,
        // The submitted tuple IS the immutable SOURCE owner; no target owner is published until a
        // real started/recovered receipt proves its exact four-field tuple.
        source_owner: S.coreOwnerTuple(action.expectedOwner), target_owner: null,
        expected_intent_revision: action.expectedIntentRevision,
        ...(routeId ? { route_id: routeId } : {}),
      },
      check: null, edgePending: false, retryTimer: null, tail: Promise.resolve(),
      revision: requestRevision, controller, sourceThreadId, sourceStillMatches,
      actionKey, capture: captured, admissionOrdinal,
      sourceInfo: { ...info, processGeneration: sourceGeneration, providerThreadId: sourceThreadId, leadRoute: sourceLeadRoute },
    };
    entries.set(id, entry);
    emit(entry, 'preparing');
    // Resolve the source history mode ONCE, before the plan, the claim and any park; both
    // recipes carry it ('none' = never-prompted source, so a resume-less target is legitimate).
    let historyMode = 'present';
    if (typeof resolveSourceHistoryMode === 'function') {
      try { historyMode = (await resolveSourceHistoryMode(id)) === 'none' ? 'none' : 'present'; }
      catch (error) { // HANDLE: a broken resolver is never evidence the conversation is gone.
        diagnostic(id, 'lead-history-mode-failed', { code: String(error?.code || 'history_mode_failed').slice(0, 64) });
      }
      if (!ownsRequest()) return superseded();
      if (!sourceStillMatches()) return refuse(409, 'model_owner_changed');
    }
    entry.sourceInfo.historyMode = historyMode;
    try {
      targetPlan = await prepareTargetPlan({
        sessionId: id, transitionId: requestId, revision: requestRevision,
        source: { ...info, processGeneration: sourceGeneration, providerThreadId: sourceThreadId, historyMode },
        target: { agent: info.agent, routeId: routeId || null, modelId }, signal: controller.signal,
      });
    } catch (error) {
      if (ownsRequest()) { requestControllers.delete(id); fail(entry, 'lead_target_prepare_failed', String(error?.message || error).slice(0, 200)); }
      return refuse(409, error?.code || 'lead_target_prepare_failed', { message: String(error?.message || error).slice(0, 200) });
    }
    if (!ownsRequest()) return superseded();
    // Source barrier: nothing may consume a prepared target plan for a source that has gone.
    if (!sourceStillMatches()) return refuse(409, 'model_owner_changed');
    if (targetPlan?.ok === false) { requestControllers.delete(id); fail(entry, targetPlan.reason || 'lead_target_prepare_failed', 'The target launch plan could not be prepared.'); return refuse(409, targetPlan.reason || 'lead_target_prepare_failed'); }

    // A routed request is validated against the proxy's own readiness: the route must exist,
    // be enabled, be routable and be servable for this agent, and the model must be in the catalog.
    if (routeId) {
      let v;
      try { v = await resolveLeadRoute(info.agent, routeId, modelId, id, { signal: controller.signal, revision: requestRevision, transitionId: requestId, sourceGeneration, targetGeneration: targetPlan?.generation, targetPlan }); }
      catch (error) { v = { ok: false, reason: 'route_invalid', message: String(error && error.message || error).slice(0, 200) }; }
      if (!ownsRequest()) return superseded();
      if (!sourceStillMatches()) { requestControllers.delete(id); fail(entry, 'model_owner_changed', 'The declared source owner is no longer current.'); return refuse(409, 'model_owner_changed'); }
      if (!ownsRequest()) return superseded();
      if (!v || !v.ok) {
        if (ownsRequest()) { requestControllers.delete(id); fail(entry, 'lead_route_invalid', (v && v.message) || 'The target route is unavailable.'); }
        return refuse(400, 'lead_route_invalid', { reason: (v && v.reason) || 'route_invalid', message: (v && v.message) || '' });
      }
      routed = v;
      entry.req.route_display = routed.display || '';
    }

    // The efforts the target model supports (the Lead options row). Needed to validate a requested
    // effort and to drop a stored effort the new model cannot take. A routed model takes the set
    // resolveLeadRoute returned, never the native effort table.
    if (routeId) {
      supported = routed.efforts || null;
    } else if (effort || !effortProvided) {
      try { supported = await effortsFor(info.agent, modelId, id, { signal: controller.signal, revision: requestRevision }); }
      catch (error) { diagnostic(id, 'lead-effort-options-failed', { message: String(error && error.message || error).slice(0, 200) }); /* REPORT: treated as no supported efforts below */ }
      if (!ownsRequest()) return superseded();
    }
    if (!ownsRequest()) return superseded();
    if (!sourceStillMatches()) { requestControllers.delete(id); fail(entry, 'lead_source_changed', 'The source provider lifetime changed during validation.'); return refuse(409, 'lead_source_changed'); }
    const supportedValues = supported && Array.isArray(supported.values) ? supported.values : [];
    if (effort && (!S.isValidEffort(effort) || !supportedValues.includes(effort))) {
      if (ownsRequest()) { requestControllers.delete(id); fail(entry, 'effort_unsupported', 'The target model does not support the requested effort.'); }
      return refuse(400, 'effort_unsupported', {
        effort,
        model_id: modelId,
        message: supportedValues.length
          ? `This model does not support ${effort} effort. It supports ${supportedValues.join(', ')}.`
          : 'This model does not have an adjustable effort.',
      });
    }
    let stored = null;
    try { stored = getStoredEffort(id) || null; }
    catch (error) { diagnostic(id, 'lead-effort-read-failed', { message: String(error && error.message || error).slice(0, 200) }); /* REPORT: treated as no stored effort */ }
    entry.sourceInfo.effort = stored;
    const storedDropped = !effortProvided && !!stored && !supportedValues.includes(stored);
    const effortPlan = effortProvided
      ? { launch: effort, action: effort ? 'set' : 'delete', value: effort || null }
      : { launch: storedDropped ? '' : undefined, action: storedDropped ? 'delete' : 'none', value: null };

    if (!ownsRequest()) return superseded();
    if (!sourceStillMatches()) { requestControllers.delete(id); fail(entry, 'lead_source_changed', 'The source provider lifetime changed during validation.'); return refuse(409, 'lead_source_changed'); }
    const providerTransition = (!!info.routeId || !!routeId)
      && (String(info.routeId || '') !== routeId || (!!routeId && String(info.modelId || '') !== modelId));

    entry.req.effort = effort || null;
    entry.req.effort_only = effortOnly;
    entry.req.route_display = routed?.display || entry.req.route_display;
    entry.historyPreparation = historyPreparation;
    entry.targetPlan = targetPlan;
    // The immutable approval is frozen AFTER the supported target/effort planning and rides
    // the existing durable claim unchanged. The server's own request id IS the action id; the
    // browser supplies neither approval nor action id.
    let approval;
    try { approval = S.buildSessionModelActionApproval({ action, requestId, effortAction: effortPlan }); }
    catch (error) {
      requestControllers.delete(id);
      fail(entry, 'lead_transition_persist_failed', 'The request could not be approved for a durable claim.');
      return refuse(500, 'lead_transition_persist_failed', { message: String(error?.message || error).slice(0, 200) });
    }
    entry.approval = approval;
    if (typeof beginTransition === 'function' && (providerTransition || !!routeId || !!sourceThreadId)) {
      let begun;
      try {
      const pendingClaim = Promise.resolve(beginTransition({
          transitionId: requestId, revision: requestRevision, sessionId: id, agent: info.agent,
          source: { ...info, processGeneration: sourceGeneration, providerThreadId: sourceThreadId,
            leadRoute: sourceLeadRoute, historyMode },
          target: { agent: info.agent, routeId: routeId || null, modelId, deployment: routed?.deployment || null,
            profileFingerprint: routed?.profileFingerprint || null, factsRevision: routed?.deployment?.factsRevision || null,
            preparedProfile: routed?.preparedProfile || null, resolvedRoute: routed?.resolvedRoute || null },
          approval,
          request: { modelId, effort: effortProvided ? effort : null, scope, effortOnly, approval },
          historyPreparation, targetPlan, signal: controller.signal,
          // The ORIGINAL private capture rides the claim as an INTERNAL argument only: it is never
          // placed in the persisted request, the source recipe, the DB payload or the public reply.
          actionContext: captured,
        })).then(async (claim) => {
          const orphan = claim?.transition || claim;
          // A claim that was inserted while the ORIGINAL source disappeared is cleaned up exactly; it
          // is never adopted under a replacement object that happens to carry the same tuple.
          if ((!ownsRequest() || !sourceStillMatches()) && orphan?.transitionId && typeof advanceTransition === 'function') {
            try { await advanceTransition({ transitionId: orphan.transitionId, expectedRevision: orphan.revision,
              expectedGeneration: orphan.sourceGeneration, state: 'cancelled', reason: 'superseded_during_claim' }); }
            catch (error) { diagnostic(id, 'lead-transition-orphan-claim-cleanup-failed', { message: String(error?.message || error).slice(0, 200) }); }
          }
          return claim;
        });
      entry.claimPromise = pendingClaim;
      begun = await pendingClaim;
      } catch (error) {
        // A typed storage corruption/unavailability exception keeps its own class: it is never
        // flattened into a generic persist failure.
        const typed = error?.code === 'session_model_intent_invalid' || error?.code === 'session_model_intent_unavailable'
          ? error.code : null;
        if (ownsRequest()) requestControllers.delete(id);
        fail(entry, typed || 'lead_transition_persist_failed', String(error?.message || error).slice(0, 200));
        return typed
          ? refuse(typed === 'session_model_intent_invalid' ? 500 : 503, typed)
          : refuse(500, 'lead_transition_persist_failed', { message: String(error?.message || error).slice(0, 200) });
      }
      if (!ownsRequest()) {
        return superseded();
      }
      if (!sourceStillMatches()) return refuse(409, 'model_owner_changed');
      if (!begun || begun.ok === false) {
        requestControllers.delete(id);
        // A typed refusal (the store's own conflict codes) is propagated with its validated intent
        // context; a truthy acknowledgement is never wrapped as an accepted queued claim.
        const code = begun?.code || begun?.reason || 'lead_transition_unavailable';
        // A typed refusal's `{intent_revision,intent}` context is published ONLY after the accepted
        // intent validator accepts the pair; raw reply contents are never echoed.
        const extra = S.projectSessionModelConflictContext(begun);
        fail(entry, code, 'The transition owner could not claim this request.', extra);
        return refuse(409, code, extra);
      }
      entry.transition = begun.transition || begun;
      try {
        await advanceJournal(entry, 'preparing');
        if (!ownsRequest()) {
          try { await entry.journalTail; }
          catch (error) {
            diagnostic(id, 'lead-transition-superseded-journal-failed', { code: String(error?.code || 'journal_failed').slice(0, 64) });
            return refuse(409, 'lead_transition_cleanup_unavailable');
          }
          return superseded();
        }
      } catch (error) {
        requestControllers.delete(id);
        fail(entry, 'lead_transition_persist_failed', String(error?.message || error).slice(0, 200));
        return refuse(500, 'lead_transition_persist_failed', { message: String(error?.message || error).slice(0, 200) });
      }
    }
    if (providerTransition && info.agent !== 'claude' && entry.sourceInfo.historyMode !== 'none') {
      if (!entry.transition) { requestControllers.delete(id); fail(entry, 'lead_transition_owner_unavailable', 'The transition owner is not available.'); return refuse(409, 'lead_transition_owner_unavailable'); }
      try {
        historyPreparation = await prepareHistory({
          transitionId: requestId,
          sessionId: id,
          source: { ...info, processGeneration: sourceGeneration, providerThreadId: sourceThreadId },
          target: { agent: info.agent, routeId: routeId || null, modelId,
            deployment: routed?.deployment || null, profileFingerprint: routed?.profileFingerprint || null,
            factsRevision: routed?.deployment?.factsRevision || null, preparedProfile: routed?.preparedProfile || null,
            resolvedRoute: routed?.resolvedRoute || null },
          targetPlan,
          sourceRecipe: entry.transition.sourceRecipe,
          targetRecipe: entry.transition.targetRecipe,
          preparedProfile: routed?.preparedProfile || targetPlan?.preparedProfile || null,
          signal: controller.signal,
          // The source model is writing the handoff summary, which spends a GPT turn and
          // can take minutes. The journal records the phase (preparing -> compacting -> verified)
          // and the public request carries the bounded detail line the client already renders.
          onPhase: async (phase, detail) => {
            if (phase !== 'compacting' || !ownsRequest()) return;
            await advanceJournal(entry, 'compacting');
            transition(entry, 'preparing', { phase: 'compacting', detail: String(detail).slice(0, 200) });
          },
        });
      } catch (error) { historyPreparation = { ok: false, reason: error?.code || 'history_preparation_failed' }; }
      if (!ownsRequest()) return superseded();
      if (!historyPreparation || historyPreparation.ok !== true) {
        requestControllers.delete(id);
        const reason = historyPreparation?.reason || 'history_preparation_unavailable';
        const message = S.historyPreparationMessage(reason, historyPreparation?.message);
        fail(entry, reason, message);
        return refuse(409, reason, { message });
      }
      entry.historyPreparation = historyPreparation;
      if (historyPreparation.sourceRecipe
          && Object.hasOwn(historyPreparation.sourceRecipe, 'sourceEffort')) {
        entry.sourceInfo.effort = typeof historyPreparation.sourceRecipe.sourceEffort === 'string'
          ? historyPreparation.sourceRecipe.sourceEffort : null;
      }
    }
    if (entry.transition) {
      try {
        await advanceJournal(entry, 'verified', historyPreparation?.snapshot ? {
          checkpoint: JSON.stringify({ kind: historyPreparation.snapshot.checkpoint?.kind || 'codex-last-turn',
            id: historyPreparation.snapshot.checkpoint?.id || '', generation: historyPreparation.snapshot.generation,
            contentDigest: historyPreparation.snapshot.contentDigest }),
          ...(historyPreparation.sourceRecipe ? { sourceRecipe: historyPreparation.sourceRecipe } : {}),
          ...(historyPreparation.targetRecipe ? { targetRecipe: historyPreparation.targetRecipe } : {}),
        } : {});
      } catch (error) {
        requestControllers.delete(id);
        fail(entry, 'lead_transition_persist_failed', String(error?.message || error).slice(0, 200));
        return refuse(500, 'lead_transition_persist_failed', { message: String(error?.message || error).slice(0, 200) });
      }
    }
    let stagedTarget = null;
    if (routeId && targetPlan) {
      try {
        const pendingStage = Promise.resolve(stageTarget({
          sessionId: id, transitionId: requestId, revision: requestRevision,
          journal: entry.transition || null, expectedRevision: entry.transition?.revision,
          source: { ...info, processGeneration: sourceGeneration, providerThreadId: sourceThreadId },
          target: { routeId, modelId, deployment: routed?.deployment || null }, route: routed || null, targetPlan, signal: controller.signal,
        })).then(async (staged) => {
          if (!ownsRequest() && staged?.ok === true) {
            entry.stagedTarget = staged;
            await cleanupStaged(entry);
          }
          return staged;
        });
        entry.stagePromise = pendingStage;
        stagedTarget = await pendingStage;
      } catch (error) { stagedTarget = { ok: false, reason: error?.code || 'lead_target_stage_failed' }; }
      if (!ownsRequest()) {
        return superseded();
      }
      if (!stagedTarget || stagedTarget.ok !== true) {
        requestControllers.delete(id);
        fail(entry, stagedTarget?.reason || 'lead_target_stage_failed', 'The prepared target token could not be staged safely.');
        return refuse(409, stagedTarget?.reason || 'lead_target_stage_failed');
      }
    }
    entry.stagedTarget = stagedTarget;
    requestControllers.delete(id);
    effortPlans.set(entry.req.id, effortPlan);
    // The routed launch plan (kept private like the effort plan): what restore() passes as
    // launchLeadRoute and what `applied` persists to session_lead_route.
    if (routeId) routePlans.set(entry.req.id, {
      routeId, model: modelId,
      contextWindow: routed && routed.contextWindow != null ? routed.contextWindow : null,
      deployment: routed?.deployment || null,
      metadataRevision: routed?.metadataRevision || null,
      profileFingerprint: routed?.profileFingerprint || null,
      processGeneration: routed?.processGeneration || null,
      providerThreadId: info.providerThreadId || info.resumeId || '',
      preparedLeadRoute: stagedTarget?.preparedLeadRoute || null,
      preparedLaunchPlan: targetPlan?.launchPlan || null,
      targetGeneration: targetPlan?.generation || null,
      display: (routed && routed.display) || '',
    });
    transition(entry, 'queued', { phase: 'verified' });
    const claimed = await tryFire(id);
    return { ok: true, request: claimed || publicRequest(entry.req) };
  }

  return request;
}

module.exports = { createLeadModelRequest };
