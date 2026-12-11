'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { inspectTransition } = require('./harness-history-transition');
const { createCodexNativeHistoryControl, handoffMessage } = require('./native-history-control');
const { writeSourceHandoff } = require('./codex-source-handoff');
const { effectiveOutputCap } = require('./model-proxy/output-cap');
const { workerCapabilityForModel } = require('./model-proxy/routes');
const { rebindCodexForkLaunchPlan } = require('./launch-model-override');
const codexPaths = require('./codex-paths');
const { _probeVersion } = require('./harness-model-profile');
// The receipt id and the default control-adapter id are qualified-table constants.
const { CODEX_COMPACTION_SCHEMA_RECEIPT, CODEX_CONTROL_ADAPTER } =
  require('./codex-harness-qualification');
// The ONE versioned proxy-filter receipt the planner gates the tool-declaration kind on.
const { CODEX_HISTORICAL_TOOLS_FILTER_RECEIPT } = require('./model-proxy/historical-tool-declarations');
const MAX_PROFILE_CATALOG_BYTES = 1024 * 1024;

// The canonical SOURCE generation is the SAME injected canonical
// model runtime's owner -- never a second resolver over raw session fields -- and an explicit 0 is a
// real generation. The generic launch/lifecycle counters are a SEPARATE physical fence.
function canonicalTupleOf(modelStateRuntime, session) {
  if (!modelStateRuntime || typeof modelStateRuntime.publicFields !== 'function') return null;
  const fields = modelStateRuntime.publicFields(session);
  const owner = fields && fields.model_owner ? fields.model_owner : null;
  return owner ? { ctmSessionId: owner.ctmSessionId, agentType: owner.agentType,
    providerSessionId: owner.providerSessionId, processGeneration: owner.processGeneration } : null;
}

function sameTuple(a, b) {
  return !!a && !!b && a.ctmSessionId === b.ctmSessionId && a.agentType === b.agentType
    && a.providerSessionId === b.providerSessionId && a.processGeneration === b.processGeneration;
}

// The IMMUTABLE phase-aware physical identity: the exact object, its phase-specific adapter (or the
// exact deferred placeholder), the raw recipe reference and each physical counter SEPARATELY. Values
// are captured as locals before an await and compared against the re-read object afterwards, so a
// mutation of one shared object can never be vacuous.
function capturePhaseIdentity(session, { parked = false } = {}) {
  if (!session) return null;
  const adapter = session.ptyProcess ? session.ptyProcess : (session._restoreDeferred === true ? session : null);
  return {
    session,
    adapter,
    recipe: session._modelExecutionRecipe || null,
    launchContext: session._modelTransitionLaunchContext || null,
    deferred: session._restoreDeferred === true,
    cmd: String(session.cmd || ''),
    launchPlanGeneration: Number.isSafeInteger(session._launchPlanGeneration) ? session._launchPlanGeneration : null,
    terminalLifecycleCounter: Number.isSafeInteger(session._terminalLifecycleCounter) ? session._terminalLifecycleCounter : null,
    requiresParked: parked,
  };
}

function phaseIdentityHolds(identity, current) {
  if (!identity || !current || current !== identity.session) return false;
  const adapter = current.ptyProcess ? current.ptyProcess : (current._restoreDeferred === true ? current : null);
  if (adapter !== identity.adapter) return false;
  if ((current._modelExecutionRecipe || null) !== identity.recipe) return false;
  if ((current._modelTransitionLaunchContext || null) !== identity.launchContext) return false;
  if ((current._restoreDeferred === true) !== identity.deferred) return false;
  if (String(current.cmd || '') !== identity.cmd) return false;
  if ((Number.isSafeInteger(current._launchPlanGeneration) ? current._launchPlanGeneration : null) !== identity.launchPlanGeneration) return false;
  if ((Number.isSafeInteger(current._terminalLifecycleCounter) ? current._terminalLifecycleCounter : null) !== identity.terminalLifecycleCounter) return false;
  if (identity.requiresParked && (current._restoreDeferred !== true || current.ptyProcess)) return false;
  return true;
}

// Production adapter for the history plan and post-park Codex fork. It keeps all launch material
// in memory; only the bounded recipes/checkpoint receipt go through the owner DB API.
function createLeadModelTransitionRuntime(host = {}) {
  const { getSession, dbModule, runReadPoolOp, proxyPort, modelStateRuntime = null,
    // The GENUINE native-config receipt checker. Existing callers omit it and keep the real behavior;
    // a test may inject a wrapper that delegates to it (never an always-true verifier).
    configReceiptMatches = codexConfigReceiptMatches,
    // The measured `--version` of the source executable the fork runs. A test whose executable is
    // not a Codex binary injects the version that binary would report.
    probeSourceProgramVersion = _probeVersion,
    transitionControlAdapterVersion = CODEX_CONTROL_ADAPTER } = host;
  if (typeof getSession !== 'function' || typeof runReadPoolOp !== 'function'
      || typeof dbModule?.getDbPath !== 'function') throw new TypeError('lead history runtime requires session, read-pool, and DB-owner access');

  async function readSource({ sessionId, sourceThreadId, processGeneration, storageRootReceipt, signal }) {
    if (signal?.aborted) return { complete: false, reason: 'transition_cancelled' };
    const validatedStorageRoot = codexPaths.validateCodexSessionsRootReceipt(storageRootReceipt);
    if (!validatedStorageRoot) return { complete: false, reason: 'source_storage_root_unavailable' };
    return runReadPoolOp('readHistoryTransitionSnapshot', {
      dbPath: dbModule.getDbPath(), ctmSessionId: sessionId, sourceThreadId, processGeneration,
      storageRootReceipt: validatedStorageRoot,
    }, { timeoutMs: 30_000, signal });
  }

  async function prepareHistoryTransition(input = {}) {
    const { sessionId, source, target, sourceRecipe, targetRecipe, signal } = input;
    if (signal?.aborted) return refuse('transition_cancelled');
    const session = getSession(sessionId);
    // The SOURCE tuple is proved by the SAME canonical runtime (generation 0 included), with all
    // physical values captured as immutable locals BEFORE the awaits below.
    const sourceTuple = canonicalTupleOf(modelStateRuntime, session);
    const identity = capturePhaseIdentity(session);
    // RAW, full-tuple proof BEFORE the first await: no numeric coercion can turn a missing/null/string
    // source generation into canonical 0, and the canonical tuple must agree on id, agent and thread.
    const sourceGeneration = source?.processGeneration;
    if (!session || !sourceTuple || !Number.isSafeInteger(sourceGeneration) || sourceGeneration < 0
        || sourceTuple.processGeneration !== sourceGeneration
        || sourceTuple.ctmSessionId !== String(sessionId)
        || sourceTuple.agentType !== source?.agent
        || String(sourceTuple.providerSessionId || '') !== String(source?.providerThreadId || '')
        || String(source?.providerThreadId || '') !== String(sourceRecipe?.providerThreadId || '')) return refuse('lead_source_changed');
    const sourceIdentityHolds = () => phaseIdentityHolds(identity, getSession(sessionId))
      && sameTuple(canonicalTupleOf(modelStateRuntime, getSession(sessionId)), sourceTuple);
    const capturedLaunch = session._modelTransitionLaunchContext || null;
    if (capturedLaunch && (capturedLaunch.processGeneration !== sourceGeneration
        || (capturedLaunch.providerThreadId && capturedLaunch.providerThreadId !== source.providerThreadId))) return refuse('source_launch_recipe_changed');
    if (source?.agent !== 'codex') return refuse('source_harness_unsupported');
    const capturedStorageReceipt = capturedLaunch?.nativeStorageRootReceipt;
    const storageRootReceipt = capturedStorageReceipt
      ? codexPaths.validateCodexSessionsRootReceipt(capturedStorageReceipt)
      : codexPaths.codexSessionsRootReceipt({ homeDir: capturedLaunch?.homeDir,
        codexHomePath: capturedLaunch?.codexHome, sessionsDir: capturedLaunch?.nativeStorageRootConfiguredPath });
    if (capturedStorageReceipt && !storageRootReceipt) return refuse('source_storage_root_changed');
    if (!storageRootReceipt) return refuse('source_storage_root_unavailable');
    const snapshot = await readSource({ sessionId, sourceThreadId: source.providerThreadId,
      processGeneration: source.processGeneration, storageRootReceipt, signal });
    if (signal?.aborted) return refuse('transition_cancelled');
    // The immutable pre-await identity is rechecked after EVERY await in this phase.
    if (!sourceIdentityHolds()) return refuse('lead_source_changed');
    if (!snapshot?.complete) return refuse(snapshot?.reason || 'history_scan_incomplete');
    if (snapshot.sourceThreadId !== source.providerThreadId || !snapshot.contentDigest) return refuse('history_identity_unknown');
    if (source.modelId && snapshot.previousSettings?.model && source.modelId !== snapshot.previousSettings.model) return refuse('source_model_changed');
    const routedSource = !!source.modelExecutionRecipe?.routeId;
    if (!routedSource && source.modelProvider && snapshot.previousSettings?.modelProvider !== source.modelProvider) return refuse('source_origin_mismatch');
    if (routedSource && (source.modelExecutionRecipe.routeId !== source.routeId || !source.routeId)) return refuse('source_origin_unknown');
    if (routedSource) {
      let routeRow = null;
      try { routeRow = dbModule.getSessionLeadRoute(sessionId); } catch { return refuse('source_route_owner_unavailable'); }
      if (!routeRow || String(routeRow.route_id || routeRow.routeId || '') !== String(source.routeId)
          || String(routeRow.model || '') !== String(source.modelId || '')) return refuse('source_route_owner_mismatch');
    }
    if (!routedSource && snapshot.previousSettings?.modelProvider !== 'openai') return refuse('source_origin_unsupported');
    if (target?.routeId && !target?.deployment) return refuse('target_profile_unavailable');
    if (!target?.routeId) return refuse('native_target_profile_unavailable');
    const catalogCompaction = await validateTargetCatalogCompactionProfile({
      profile: target.preparedProfile, modelId: target.modelId,
      profileFingerprint: target.profileFingerprint, factsRevision: target.factsRevision,
    });
    if (!catalogCompaction) return refuse('target_compaction_hash_unknown');
    if (!sourceIdentityHolds()) return refuse('lead_source_changed');
    const revalidateTargetProfile = async (profile = target.preparedProfile) => {
      const fresh = await validateTargetCatalogCompactionProfile({ profile, modelId: target.modelId,
        profileFingerprint: target.profileFingerprint, factsRevision: target.factsRevision });
      return fresh && fresh.catalogSha256 === catalogCompaction.catalogSha256
        ? { ok: true } : { ok: false, reason: 'target_compaction_hash_unknown' };
    };

    const capability = workerCapabilityForModel({ workerCapabilities: target.resolvedRoute?.workerCapabilities || [] },
      target.modelId, 'codex-cli').capability;
    const cap = effectiveOutputCap({ capabilityMaxOutput: capability?.max_output_tokens,
      factMaxOutput: target.resolvedRoute?.maxOutputTokensFact ?? target.deployment.maxOutputTokens,
      routeConfiguredMaxOutput: target.resolvedRoute?.routeConfiguredMaxOutput });
    const effectiveTarget = {
      ...targetRecipe,
      providerId: target.deployment.providerId,
      routeId: target.routeId,
      wireModelId: target.deployment.wireModelId || target.modelId,
      profileFingerprint: target.profileFingerprint,
      factsRevision: target.factsRevision || target.deployment.factsRevision,
      origin: 'routed-proxy',
      controlAdapterVersion: transitionControlAdapterVersion,
      // The planner is handed the receipt the DURABLE target recipe carried -- read back
      // from the store on a restart exactly as on the first pass -- and nothing else: any value that
      // is not the one exact constant is normalized to null before the portability gate sees it, so a
      // forged/foreign spelling can never qualify the historical tool-declaration kind. A recipe that
      // never carried the key (a row written before this receipt existed) keeps its exact shape and is
      // therefore treated as having no receipt proof at all, never as an implicit one.
      ...(targetRecipe && Object.hasOwn(targetRecipe, 'historyToolFilterReceipt')
        ? { historyToolFilterReceipt: targetRecipe.historyToolFilterReceipt === CODEX_HISTORICAL_TOOLS_FILTER_RECEIPT
          ? CODEX_HISTORICAL_TOOLS_FILTER_RECEIPT : null }
        : {}),
      // The measured binary's version, never a constant. A null profile already refuses in
      // validateTargetCatalogCompactionProfile before this recipe is built.
      harnessVersion: target.preparedProfile?.cliVersion,
      contextTokens: target.deployment.contextTokens,
      usableContextTokens: target.preparedProfile?.effectiveContext,
      nativeCompactThresholdTokens: target.preparedProfile?.autoCompactThreshold,
      inputTokens: target.deployment.inputTokens,
      plannedRequestOutputTokens: cap.cap,
      outputCapSource: cap.source,
      approvalPolicy: snapshot.previousSettings?.approvalPolicy,
      sandboxPolicy: snapshot.previousSettings?.sandboxPolicy,
      cyberAccessProgram: snapshot.previousSettings?.cyberAccessProgram,
      compactHash: catalogCompaction.compactionHash,
      compactHashStatus: catalogCompaction.compactHashStatus,
      compactHashSchemaReceipt: catalogCompaction.schemaReceipt,
      catalogSha256: catalogCompaction.catalogSha256,
    };
    const effectiveSource = {
      ...sourceRecipe,
      providerId: routedSource ? source.modelExecutionRecipe.routeId : snapshot.previousSettings.modelProvider,
      origin: routedSource ? 'routed-proxy' : 'native-codex',
      controlAdapterVersion: transitionControlAdapterVersion,
      programVersion: snapshot.previousSettings.programVersion,
      cyberAccessProgram: snapshot.previousSettings.cyberAccessProgram,
      approvalPolicy: snapshot.previousSettings.approvalPolicy,
      sandboxPolicy: snapshot.previousSettings.sandboxPolicy,
      // The completed turn context is authoritative. A missing/unsupported effort is null so
      // source recovery preserves the captured argv instead of forcing the UI default.
      sourceEffort: typeof snapshot.previousSettings?.effort === 'string'
        && /^[a-z]{2,12}$/.test(snapshot.previousSettings.effort)
        ? snapshot.previousSettings.effort : null,
    };
    const decision = inspectTransition({ sourceRecipe: effectiveSource, targetRecipe: effectiveTarget, snapshot, signal });
    if (decision.action === 'unsupported') return { ok: false, reason: decision.reason, decision };
    // The ORIGINAL pre-await reference: a same-owner context REPLACEMENT during a profile/config
    // await must not supply new executable/home/args to the control inputs.
    const captured = capturedLaunch || {};
    const sourceLaunch = {
      executablePath: captured.executablePath,
      codexHome: captured.codexHome,
      homeDir: captured.homeDir,
      workingDirectory: captured.workingDirectory,
      tmpDir: captured.tmpDir || null,
    };
    if (![sourceLaunch.executablePath, sourceLaunch.codexHome, sourceLaunch.homeDir, sourceLaunch.workingDirectory]
      .every((value) => typeof value === 'string' && path.isAbsolute(value))) return refuse('source_control_context_unavailable');
    const sourceConfigReceipt = captured.nativeConfigReceipt;
    if (!await configReceiptMatches(sourceLaunch.codexHome, sourceConfigReceipt)) {
      return refuse('source_config_policy_unqualified');
    }
    if (!sourceIdentityHolds()) return refuse('lead_source_changed');
    const revalidateSourceConfig = async () => (await configReceiptMatches(
      sourceLaunch.codexHome, sourceConfigReceipt,
    )) ? { ok: true } : { ok: false, reason: 'source_config_policy_unqualified' };
    try { sourceLaunch.executablePath = await fs.promises.realpath(sourceLaunch.executablePath); }
    catch { return refuse('source_binary_unavailable'); }
    // The fork and the handoff run THIS binary, so its measured version is what the adapter
    // qualifies. The rollout's session_meta cli_version names the binary that CREATED the thread
    // (resumes append none).
    let sourceProgramVersion;
    try { sourceProgramVersion = await probeSourceProgramVersion(sourceLaunch.executablePath, signal); }
    catch { return refuse('source_binary_unavailable'); }
    effectiveSource.programVersion = sourceProgramVersion;
    let policyOverrides;
    try {
      const argvPolicyOverrides = extractCodexPolicyOverrides(captured.args, {
      ...snapshot.previousSettings, modelId: snapshot.previousSettings?.model,
      });
      policyOverrides = applyCapturedNativePolicy(argvPolicyOverrides, snapshot);
    }
    catch (error) { return refuse(error?.code || 'source_policy_override_unqualified'); }
    const targetControlRecipe = {
      harness: 'codex-cli', harnessVersion: target.preparedProfile?.cliVersion, kind: 'routed',
      providerId: effectiveTarget.providerId, providerName: effectiveTarget.providerId,
      proxyPort, alias: target.routeId, authEnvKey: 'CTM_LEAD_TOKEN', modelId: target.modelId,
      catalogPath: target.preparedProfile?.catalogPath || null,
      cyberAccessProgram: snapshot.previousSettings?.cyberAccessProgram,
      approvalPolicy: snapshot.previousSettings?.approvalPolicy,
      sandboxMode: snapshot.previousSettings?.sandboxPolicy?.type,
      sandboxPolicy: snapshot.previousSettings?.sandboxPolicy,
      policyOverrides,
    };
    if (!sourceIdentityHolds()) return refuse('lead_source_changed');
    let nativeControl;
    try {
      nativeControl = createCodexNativeHistoryControl({
        sourceRecipe: { controlAdapterVersion: transitionControlAdapterVersion,
          programVersion: sourceProgramVersion,
          cyberAccessProgram: snapshot.previousSettings.cyberAccessProgram,
          approvalPolicy: snapshot.previousSettings.approvalPolicy,
          sandboxPolicy: snapshot.previousSettings.sandboxPolicy, ...sourceLaunch },
        targetRecipe: targetControlRecipe,
      });
    } catch (error) { return refuse(error?.code || 'native_adapter_unqualified'); }
    // The source model writes the plaintext handoff that will cover its sealed compaction.
    // It runs here -- after the source launch context and config receipt were validated and before
    // anything is parked or staged -- so a refusal costs one GPT turn and no state change.
    let handoff = null;
    if (decision.handoff?.required) {
      const sourceModel = nonempty(snapshot.previousSettings?.model) || nonempty(source.modelId);
      if (!sourceModel) return refuse('source_model_changed');
      await input.onPhase?.('compacting', `Writing a handoff summary with ${sourceModel}`);
      const written = await writeSourceHandoff(sourceLaunch, { sourceThreadId: source.providerThreadId,
        lastTurnId: snapshot.checkpoint.id }, { signal });
      if (!sourceIdentityHolds()) return refuse('lead_source_changed');
      if (!written.ok) return refuse(written.reason);
      const message = handoffMessage({ compactionSha256: decision.handoff.compactionSha256,
        text: written.text, sourceModel });
      handoff = { compactionSha256: decision.handoff.compactionSha256, text: written.text,
        textSha256: crypto.createHash('sha256').update(message.content[0].text).digest('hex'),
        sourceModel };
    }
    return { ok: true, action: 'fork', planAction: decision.action, reason: decision.reason, decision, snapshot,
      sourceRecipe: effectiveSource, targetRecipe: effectiveTarget,
      nativeControl, sourceLaunch, targetControlRecipe, revalidateTargetProfile, revalidateSourceConfig,
      storageRootReceipt, handoff,
      controlPolicy: { approvalPolicy: snapshot.previousSettings.approvalPolicy,
        sandboxPolicy: snapshot.previousSettings.sandboxPolicy,
        cyberAccessProgram: snapshot.previousSettings.cyberAccessProgram } };
  }

  async function finalizeHistoryHandoff(input = {}) {
    const { sessionId, transition, historyPreparation, targetPlan, stagedTarget, source, signal } = input;
    if (signal?.aborted) return refuse('transition_cancelled');
    if (!historyPreparation?.ok || historyPreparation.action !== 'fork') return refuse('history_fork_plan_unavailable');
    const sourceSession = getSession(sessionId);
    if (!sourceSession || sourceSession.ptyProcess || sourceSession._restoreDeferred !== true) return refuse('source_writer_not_parked');
    // Captured as IMMUTABLE locals before the read await; the post-await comparison is against these
    // values plus the object identity, and expects the PARKED phase (no demand for the old PTY).
    const parkedTuple = canonicalTupleOf(modelStateRuntime, sourceSession);
    const parkedIdentity = capturePhaseIdentity(sourceSession, { parked: true });
    // The SAME expected PARKED phase (never the dead live adapter) is rechecked after EVERY await
    // below, immediately before the next side effect and before publication.
    const parkedGone = (value) => !phaseIdentityHolds(parkedIdentity, value)
      || !sameTuple(canonicalTupleOf(modelStateRuntime, value), parkedTuple)
      || !parkedTuple || parkedTuple.processGeneration !== source?.processGeneration
      || parkedTuple.ctmSessionId !== String(sessionId) || parkedTuple.agentType !== source?.agent
      || String(parkedTuple.providerSessionId || '') !== String(source?.providerThreadId || '');
    // The supplied SOURCE tuple is proved against the parked capture BEFORE the first read.
    const sourceGenerationRaw = source?.processGeneration;
    if (!Number.isSafeInteger(sourceGenerationRaw) || sourceGenerationRaw < 0
        || !parkedTuple || parkedTuple.processGeneration !== sourceGenerationRaw
        || String(parkedTuple.ctmSessionId || '') !== String(sessionId)
        || parkedTuple.agentType !== source?.agent
        || String(parkedTuple.providerSessionId || '') !== String(source?.providerThreadId || '')) {
      return refuse('lead_source_changed');
    }
    const afterPark = await readSource({ sessionId, sourceThreadId: source.providerThreadId,
      processGeneration: sourceGenerationRaw, storageRootReceipt: historyPreparation.storageRootReceipt, signal });
    if (signal?.aborted) return refuse('transition_cancelled');
    const parkedAgain = getSession(sessionId);
    if (parkedGone(parkedAgain)) return refuse('source_owner_changed_after_read');
    if (!afterPark?.complete || afterPark.contentDigest !== historyPreparation.snapshot.contentDigest
        || afterPark.generation !== historyPreparation.snapshot.generation) return refuse('source_checkpoint_changed_after_park');
    const preparedLeadRoute = stagedTarget?.preparedLeadRoute;
    const token = preparedLeadRoute?.env?.CTM_LEAD_TOKEN;
    if (!preparedLeadRoute || !token || !Number.isSafeInteger(proxyPort)) return refuse('target_route_control_unavailable');
    const stagedProfile = preparedLeadRoute.profile;
    if (!stagedProfile) return refuse('target_compaction_hash_unknown');
    const sourceConfigCheck = await historyPreparation.revalidateSourceConfig?.();
    if (!sourceConfigCheck?.ok) return refuse(sourceConfigCheck?.reason || 'source_config_policy_unqualified');
    if (parkedGone(getSession(sessionId))) return refuse('source_owner_changed_after_read');
    const stagedProfileCheck = await historyPreparation.revalidateTargetProfile?.(stagedProfile);
    if (!stagedProfileCheck?.ok) return refuse(stagedProfileCheck?.reason || 'target_compaction_hash_unknown');
    if (parkedGone(getSession(sessionId))) return refuse('source_owner_changed_after_read');
    let nativeReceipt;
    try {
      nativeReceipt = await historyPreparation.nativeControl.forkCheckpoint({ sourceThreadId: source.providerThreadId,
        lastTurnId: historyPreparation.snapshot.checkpoint.id,
        sourceGeneration: historyPreparation.snapshot.generation },
      { signal, targetAuthToken: token, handoff: historyPreparation.handoff || undefined });
    } catch (error) { return refuse(error?.code || 'native_history_control_failed'); }
    if (signal?.aborted) return refuse('transition_cancelled');
    if (parkedGone(getSession(sessionId))) return refuse('source_owner_changed_after_read');
    const verified = await runReadPoolOp('verifyHistoryTransitionFork', {
      dbPath: dbModule.getDbPath(), transitionId: transition.transitionId,
      expectedRevision: transition.revision, sessionId,
      sourceThreadId: source.providerThreadId, sourceGeneration: transition.sourceGeneration,
      targetGeneration: transition.targetGeneration, sourceCheckpointId: historyPreparation.snapshot.checkpoint.id,
      sourceContentDigest: historyPreparation.snapshot.contentDigest, targetThreadId: nativeReceipt.targetThreadId,
      storageRootReceipt: historyPreparation.storageRootReceipt,
      // The readback must prove the EXACT handoff that was injected, so the controller hands
      // the reader the two digests it wrote instead of trusting the inject call's own result.
      expectedHandoff: historyPreparation.handoff
        ? { compactionSha256: historyPreparation.handoff.compactionSha256,
          textSha256: historyPreparation.handoff.textSha256 }
        : null,
    }, { timeoutMs: 30_000, signal });
    if (signal?.aborted) return refuse('transition_cancelled');
    if (parkedGone(getSession(sessionId))) return refuse('source_owner_changed_after_read');
    if (!verified?.ok) return refuse(verified?.reason || 'fork_readback_unverified');
    const rebound = rebindCodexForkLaunchPlan({ launchPlan: targetPlan?.launchPlan,
      sourceProviderThreadId: source.providerThreadId, targetProviderThreadId: nativeReceipt.targetThreadId,
      sourceCheckpointId: historyPreparation.snapshot.checkpoint.id, targetSnapshot: verified.targetSnapshot });
    if (!rebound.ok) return refuse(rebound.reason);
    const receiptReference = `codex-fork:${nativeReceipt.targetThreadId}:${verified.receiptDigest.slice(0, 16)}`;
    const fork = await dbModule.recordCodingModelTransitionFork({
      transitionId: transition.transitionId, expectedRevision: transition.revision,
      sourceGeneration: transition.sourceGeneration, targetGeneration: transition.targetGeneration,
      requireStagedToken: true,
      receipt: { sourceCheckpointId: historyPreparation.snapshot.checkpoint.id,
        sourceProviderThreadId: source.providerThreadId, targetProviderThreadId: nativeReceipt.targetThreadId,
        sourceGeneration: transition.sourceGeneration, targetGeneration: transition.targetGeneration,
        profileFingerprint: transition.profileFingerprint, receiptReference },
    });
    if (parkedGone(getSession(sessionId))) return refuse('source_owner_changed_after_read');
    if (!fork?.changed) return refuse('fork_journal_owner_changed');
    const route = { ...preparedLeadRoute, providerThreadId: nativeReceipt.targetThreadId,
      ownership: preparedLeadRoute.ownership ? { ...preparedLeadRoute.ownership, providerThreadId: nativeReceipt.targetThreadId } : null };
    return { ok: true, targetPlan: { ...targetPlan, launchPlan: rebound.launchPlan }, preparedLeadRoute: route,
      nativeReceipt, verified, transition: { ...transition, revision: fork.revision,
        targetRecipe: fork.targetRecipe || transition.targetRecipe } };
  }

  async function revalidateHistoryBeforePark({ sessionId, source, historyPreparation, signal } = {}) {
    if (signal?.aborted) return refuse('transition_cancelled');
    // The PRE-PARK source identity (exact object, adapter, raw recipe and each physical
    // counter) and the supplied source tuple are captured BEFORE the FIRST await and rechecked after
    // every one of them.
    const session = getSession(sessionId);
    const preParkTuple = canonicalTupleOf(modelStateRuntime, session);
    const preParkIdentity = capturePhaseIdentity(session);
    const preParkGone = (value) => !phaseIdentityHolds(preParkIdentity, value)
      || !sameTuple(canonicalTupleOf(modelStateRuntime, value), preParkTuple)
      || !preParkTuple || preParkTuple.processGeneration !== source?.processGeneration
      || preParkTuple.ctmSessionId !== String(sessionId) || preParkTuple.agentType !== source?.agent
      || String(preParkTuple.providerSessionId || '') !== String(source?.providerThreadId || '');
    if (!session || preParkGone(session)
        || String(source?.providerThreadId || '') !== String(historyPreparation?.snapshot?.sourceThreadId || '')) return refuse('lead_source_changed');
    const targetProfileCheck = await historyPreparation?.revalidateTargetProfile?.();
    if (preParkGone(getSession(sessionId))) return refuse('lead_source_changed');
    if (targetProfileCheck && !targetProfileCheck.ok) return refuse(targetProfileCheck.reason || 'target_compaction_hash_unknown');
    const sourceConfigCheck = await historyPreparation?.revalidateSourceConfig?.();
    if (sourceConfigCheck && !sourceConfigCheck.ok) return refuse(sourceConfigCheck.reason || 'source_config_policy_unqualified');
    if (preParkGone(getSession(sessionId))) return refuse('lead_source_changed');
    if (source.modelId && session.model_id && source.modelId !== session.model_id) return refuse('source_model_changed');
    const current = await readSource({ sessionId, sourceThreadId: source.providerThreadId,
      processGeneration: source.processGeneration, storageRootReceipt: historyPreparation.storageRootReceipt, signal });
    if (signal?.aborted) return refuse('transition_cancelled');
    const after = getSession(sessionId);
    const afterThread = String(after?._modelExecutionRecipe?.providerThreadId || after?._providerResumeId
      || after?._claudeSessionId || after?._restoreTask?.resumeSessionId || '');
    if (preParkGone(after)
        || afterThread !== String(source.providerThreadId || '')
        || (source.modelId && after.model_id && source.modelId !== after.model_id)) return refuse('lead_source_changed');
    if (!current?.complete || current.generation !== historyPreparation.snapshot.generation
        || current.contentDigest !== historyPreparation.snapshot.contentDigest
        || current.checkpoint?.id !== historyPreparation.snapshot.checkpoint?.id) return refuse('source_checkpoint_changed_before_park');
    return { ok: true, snapshot: current };
  }

  return Object.freeze({ prepareHistoryTransition, revalidateHistoryBeforePark, finalizeHistoryHandoff });
}

function refuse(reason) { return { ok: false, reason }; }
function nonempty(value) { return typeof value === 'string' && value.trim() ? value.trim() : ''; }

function extractCodexPolicyOverrides(argv, expected = {}) {
  if (!Array.isArray(argv)) throw Object.assign(new Error('source launch args unavailable'), { code: 'source_policy_override_unqualified' });
  const allowed = new Set(['approval_policy', 'sandbox_mode', 'sandbox_workspace_write.network_access',
    'sandbox_workspace_write.writable_roots', 'sandbox_workspace_write.allowed_domains']);
  const booleanFlags = new Set(['--skip-git-repo-check', '--json', '--yolo', '--full-auto', '--search',
    '--no-alt-screen', '--help', '--version']);
  const valueFlags = new Set(['--model', '-m']);
  const overrides = {};
  let launchModel = '';
  const parseValue = (raw) => {
    const value = String(raw || '').trim();
    if (!value) throw Object.assign(new Error('empty policy override'), { code: 'source_policy_override_unqualified' });
    try { return JSON.parse(value); } catch (error) {
      if (/^[\[{"']/.test(value) || /[\]}"']$/.test(value)) {
        throw Object.assign(new Error('structured policy override is malformed'), { code: 'source_policy_override_unqualified' });
      }
    }
    if (value === 'true') return true;
    if (value === 'false') return false;
    if (/^['"].*['"]$/.test(value)) return value.slice(1, -1);
    return value;
  };
  const set = (key, raw) => {
    if (!allowed.has(key)) {
      if (/^(?:approval|sandbox|permissions|network|windows_sandbox)(?:[._-]|$)/.test(key)) {
        throw Object.assign(new Error('unqualified source policy override'), { code: 'source_policy_override_unqualified' });
      }
      return;
    }
    overrides[key] = parseValue(raw);
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = String(argv[i]);
    if (arg === 'resume') break;
    if (arg === 'exec') continue;
    if (arg === '--profile' || arg === '-p' || arg.startsWith('--profile=')) {
      throw Object.assign(new Error('source profile selection is not qualified for native control'), { code: 'source_policy_override_unqualified' });
    }
    if (valueFlags.has(arg)) {
      const value = String(argv[++i] || '').trim();
      if (!value || (expected.modelId && value !== expected.modelId)) {
        throw Object.assign(new Error('source model argv disagrees with the captured turn model'), { code: 'source_policy_override_unqualified' });
      }
      launchModel = value;
      continue;
    }
    if (arg.startsWith('--model=')) {
      const value = arg.slice('--model='.length).trim();
      if (!value || (expected.modelId && value !== expected.modelId)) {
        throw Object.assign(new Error('source model argv disagrees with the captured turn model'), { code: 'source_policy_override_unqualified' });
      }
      launchModel = value;
      continue;
    }
    if (booleanFlags.has(arg)) continue;
    if (arg === '--sandbox' || arg === '-s') { set('sandbox_mode', argv[++i]); continue; }
    if (arg === '--ask-for-approval' || arg === '-a') { set('approval_policy', argv[++i]); continue; }
    if (['--cd', '-C', '--add-dir', '--enable', '--disable', '--image'].includes(arg)
        || arg.startsWith('--cd=') || arg.startsWith('--add-dir=')
        || arg.startsWith('--enable=') || arg.startsWith('--disable=') || arg.startsWith('--image=')) {
      throw Object.assign(new Error('source cwd, filesystem, feature, or image launch override is not qualified for native control'), { code: 'source_policy_override_unqualified' });
    }
    if (arg === '-c' || arg === '--config') {
      const setting = String(argv[++i] || '');
      const split = setting.indexOf('=');
      if (split < 1) throw Object.assign(new Error('unparseable source config override'), { code: 'source_policy_override_unqualified' });
      set(setting.slice(0, split).trim(), setting.slice(split + 1));
      continue;
    }
    if (arg.startsWith('--config=')) {
      const setting = arg.slice('--config='.length); const split = setting.indexOf('=');
      if (split < 1) throw Object.assign(new Error('unparseable source config override'), { code: 'source_policy_override_unqualified' });
      set(setting.slice(0, split).trim(), setting.slice(split + 1));
    } else if (arg.startsWith('-c=')) {
      const setting = arg.slice(3); const split = setting.indexOf('=');
      if (split < 1) throw Object.assign(new Error('unparseable source config override'), { code: 'source_policy_override_unqualified' });
      set(setting.slice(0, split).trim(), setting.slice(split + 1));
    } else if (!arg.startsWith('-')) break;
    else {
      throw Object.assign(new Error('unknown source launch option may alter native settings'), { code: 'source_policy_override_unqualified' });
    }
  }
  if (expected.modelId && launchModel && launchModel !== expected.modelId) {
    throw Object.assign(new Error('source model argv disagrees with the captured turn model'), { code: 'source_policy_override_unqualified' });
  }
  const sandbox = expected.sandboxPolicy || {};
  if ((overrides.approval_policy && overrides.approval_policy !== expected.approvalPolicy)
      || (overrides.sandbox_mode && overrides.sandbox_mode !== sandbox.type)
      || (Object.hasOwn(overrides, 'sandbox_workspace_write.network_access')
        && overrides['sandbox_workspace_write.network_access'] !== sandbox.networkAccess)) {
    throw Object.assign(new Error('captured source policy override disagrees with turn settings'), { code: 'source_policy_override_unqualified' });
  }
  for (const [key, expectedHash] of [
    ['sandbox_workspace_write.writable_roots', sandbox.writableRootsRevision],
    ['sandbox_workspace_write.allowed_domains', sandbox.allowedDomainsRevision],
  ]) {
    if (!Object.hasOwn(overrides, key)) continue;
    if (!Array.isArray(overrides[key]) || !expectedHash) {
      throw Object.assign(new Error('captured source policy roots are unavailable in turn settings'), { code: 'source_policy_override_unqualified' });
    }
    const actualHash = crypto.createHash('sha256').update(JSON.stringify([...overrides[key]].sort())).digest('hex');
    if (actualHash !== expectedHash) throw Object.assign(new Error('captured source policy roots disagree with turn settings'), { code: 'source_policy_override_unqualified' });
  }
  return overrides;
}

async function validateTargetCatalogCompactionProfile({ profile, modelId, profileFingerprint, factsRevision } = {}) {
  const absent = profile?.compactionHashStatus === 'known-absent-with-native-schema-receipt'
    && profile.compactionHash === null;
  const present = profile?.compactionHashStatus === 'known-present-with-native-schema-receipt'
    && typeof profile.compactionHash === 'string' && profile.compactionHash.length > 0;
  if (!profile || profile.harness !== 'codex-cli' || !nonempty(profile.cliVersion)
      || profileFingerprint !== profile.fingerprint || factsRevision !== profile.factsRevision
      || (!absent && !present)
      || profile.compactionHashSchemaReceipt !== CODEX_COMPACTION_SCHEMA_RECEIPT
      || !/^[a-f0-9]{64}$/.test(String(profile.catalogSha256 || ''))
      || typeof profile.catalogPath !== 'string' || !path.isAbsolute(profile.catalogPath)) return null;
  let handle;
  try {
    handle = await fs.promises.open(profile.catalogPath,
      fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
    const before = await handle.stat();
    if (!before.isFile() || before.size < 1 || before.size > MAX_PROFILE_CATALOG_BYTES) return null;
    const bytes = await handle.readFile();
    const after = await handle.stat();
    if (after.dev !== before.dev || after.ino !== before.ino || after.size !== before.size
        || after.mtimeMs !== before.mtimeMs || bytes.byteLength !== before.size) return null;
    const sha256 = crypto.createHash('sha256').update(bytes).digest('hex');
    if (sha256 !== profile.catalogSha256) return null;
    const catalog = JSON.parse(bytes.toString('utf8'));
    if (!Array.isArray(catalog.models) || catalog.models.length !== 1) return null;
    const model = catalog.models[0];
    if (!model || model.slug !== modelId) return null;
    if (absent && Object.hasOwn(model, 'comp_hash')) return null;
    if (present && model.comp_hash !== profile.compactionHash) return null;
    return { compactionHash: profile.compactionHash, compactHashStatus: profile.compactionHashStatus,
      schemaReceipt: profile.compactionHashSchemaReceipt, catalogSha256: sha256 };
  } catch { return null; }
  finally {
    if (handle) {
      try { await handle.close(); }
      catch (error) { process.stderr.write(`[lead-transition] target catalog close failed code=${String(error?.code || 'close_failed').slice(0, 64)}\n`); }
    }
  }
}

async function codexConfigReceiptMatches(codexHome, receipt) {
  if (typeof codexHome !== 'string' || !path.isAbsolute(codexHome) || !receipt
      || !['present', 'missing'].includes(receipt.state)
      || (receipt.state === 'present' && !/^[a-f0-9]{64}$/.test(String(receipt.sha256 || '')))
      || (receipt.state === 'missing' && receipt.sha256 !== null)) return false;
  let handle;
  try {
    handle = await fs.promises.open(path.join(codexHome, 'config.toml'),
      fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
    if (receipt.state !== 'present') return false;
    const before = await handle.stat();
    if (!before.isFile() || before.size > 1024 * 1024) return false;
    const bytes = await handle.readFile();
    const after = await handle.stat();
    if (after.dev !== before.dev || after.ino !== before.ino || after.size !== before.size
        || after.mtimeMs !== before.mtimeMs || bytes.byteLength !== before.size) return false;
    return crypto.createHash('sha256').update(bytes).digest('hex') === receipt.sha256;
  } catch (error) {
    return receipt.state === 'missing' && error?.code === 'ENOENT';
  } finally {
    if (handle) {
      try { await handle.close(); }
      catch (error) { process.stderr.write(`[lead-transition] source config close failed code=${String(error?.code || 'close_failed').slice(0, 64)}\n`); }
    }
  }
}

function applyCapturedNativePolicy(argvOverrides, snapshot) {
  const control = snapshot?.nativePolicyControl;
  const expected = snapshot?.previousSettings?.sandboxPolicy;
  if (!control || control.type !== 'workspace-write' || typeof control.networkAccess !== 'boolean'
      || !Array.isArray(control.writableRoots) || control.writableRoots.length > 256
      || control.writableRoots.some((root) => typeof root !== 'string' || !path.isAbsolute(root) || root.length > 2048)
      || typeof control.excludeTmpdirEnvVar !== 'boolean' || typeof control.excludeSlashTmp !== 'boolean'
      || !isRecord(expected) || expected.type !== control.type || expected.networkAccess !== control.networkAccess) {
    throw Object.assign(new Error('source native policy values are not qualified'), { code: 'source_policy_override_unqualified' });
  }
  const rootsDigest = crypto.createHash('sha256').update(JSON.stringify([...control.writableRoots].sort())).digest('hex');
  if (expected.writableRootsRevision ? expected.writableRootsRevision !== rootsDigest : control.writableRoots.length > 0) {
    throw Object.assign(new Error('source writable roots disagree with persisted turn settings'), { code: 'source_policy_override_unqualified' });
  }
  const overrides = { ...argvOverrides,
    'sandbox_workspace_write.network_access': control.networkAccess,
    'sandbox_workspace_write.writable_roots': [...control.writableRoots].sort(),
    'sandbox_workspace_write.exclude_tmpdir_env_var': control.excludeTmpdirEnvVar,
    'sandbox_workspace_write.exclude_slash_tmp': control.excludeSlashTmp,
  };
  if (control.allowedDomains !== null) {
    const domainsDigest = crypto.createHash('sha256').update(JSON.stringify([...control.allowedDomains].sort())).digest('hex');
    if (expected.allowedDomainsRevision ? expected.allowedDomainsRevision !== domainsDigest : control.allowedDomains.length > 0) {
      throw Object.assign(new Error('source allowed domains disagree with persisted turn settings'), { code: 'source_policy_override_unqualified' });
    }
    overrides['sandbox_workspace_write.allowed_domains'] = [...control.allowedDomains].sort();
  } else if (expected.allowedDomainsRevision) {
    throw Object.assign(new Error('source allowed domains are not available for target control'), { code: 'source_policy_override_unqualified' });
  }
  return overrides;
}

function isRecord(value) { return !!value && typeof value === 'object' && !Array.isArray(value); }

module.exports = { createLeadModelTransitionRuntime, extractCodexPolicyOverrides };
