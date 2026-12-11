'use strict';

// Binds the lead-model switch state machine (lib/lead-model-switch.js) to the running server.
// server.js passes the handful of functions this needs (session lookup, parkSession, the
// deferred-restore starter, the status verdict helpers) and gets back the service; all logic
// lives here and in the lib files so server.js only grows by the wiring call.
//
// What each real dependency is:
//   isIdle   - the server's own interrupt-safe verdict, the same one /api/restart/ctm uses to
//              decide a restart would interrupt a session (lib/restart-guard.js
//              summarizeRestartGuard over _standupLiveStatusForSession +
//              _restartGuardBlocksWaitingForInput: running/busy, or a blocking approval/choice
//              wait), AND the provider detector's "actively generating" read of the live
//              viewport (_providerActivelyGenerating). A hosted PTY gets no survival exemption
//              here: relaunching it WOULD interrupt it.
//   park     - parkSession(id, { manual: true, reason: 'model' }).
//   restore  - _startDeferredRestoreSession(placeholder, { launchModelOverride, ... }): the
//              one-shot override rides these options only (see lib/launch-model-override.js).
//   status   - statusHooks._bus 'verdict' (each ledger transition) re-checks a queued request. Not
//              'statechange': the bus dedups unknown→idle (both map to idle), so a lead that settles
//              from unknown to idle would never wake a request queued while it booted.
//   options  - service.options(sessionId): the Lead tab rows (lib/lead-model-options.js), read from
//              Memda's coding catalog (requestMemdaData) and `codex app-server model/list`.

const { createLeadModelSwitch } = require('./lead-model-switch');
const { writeCodexDefaultModel, writeCodexDefaultEffort, listCodexModels } = require('./codex-default-model');
const { createLeadModelOptions, claudeEfforts } = require('./lead-model-options');
const { createOpencodeLaunchModel } = require('./opencode-launch-model');
const { createDshLaunchModel } = require('./acp/dsh-launch-model');
const opencodeCli = require('./opencode-cli');
const { requestMemdaAllPages } = require('./memda-paged-read');
const { modelsMatch } = require('./lead-model-switch');
// ONE home for the native-lead-model rule: the staffing write/read path asks the SAME predicate,
// so a routed native pick can no longer be stored by one writer and refused by the other.
const { isNativeLeadModel } = require('./native-lead-model');
const leadModelObserver = require('./lead-model-observer');
const { ADAPTER_VERSION } = require('./harness-model-profile');
// The control-adapter id written into the source/target recipes is the one table constant.
const { CODEX_CONTROL_ADAPTER } = require('./codex-harness-qualification');
const { summarizeRestartGuard } = require('./restart-guard');
// The session-type read in getSessionInfo asks the shared family predicate instead
// of spelling the brand literal itself. The `{ type: 'memda', ... }` value it returns is unchanged.
const { familyEquals } = require('@memda/shared/brand-family');
const { getLeadRouteReadiness } = require('./session-create/proxy-route-readiness');
// The routed
// switch proves the pair can generate BEFORE the session is parked.
const { createLeadRoutePreflight } = require('./lead-route-preflight');
const { workerCapabilityForModel } = require('./model-proxy/routes');
const { effectiveOutputCap } = require('./model-proxy/output-cap');
const { modelExecutionRecipeMetadata } = require('./model-execution-recipe-metadata');
const { capturePrivateSourceEnvironment, attachPrivateSourceRecoveryEnvironment } = require('./lead-model-restore-reconciliation');
const { createLeadModelTransitionRuntime } = require('./lead-model-transition-runtime');
// The ONE wire mapping. An OpenCode lead (and its routed workers) speaks the claude wire, so
// route servability and the harness profile are asked of 'claude' -- never of 'opencode'.
const { leadWireAgent } = require('./lead-wire-agent');
// The Lead tab's AUTO commitment — the ONE engine picks the route. The
// resolution lives in its own module (so `createLeadModelSwitchRuntime` keeps its own-line budget) and
// wraps exactly one call site: `service.request` below, the single public entry every agent's
// controller is reached through. That wraps FIRST, before the target plan is prepared and before
// `model_id` becomes the launch's CLI `--model` — the pair has to be settled first (an identity id is
// neither a route nor a wire model), and `get`/`cancel` keep their exact synchronous contract.
const { withLeadAutoChoice } = require('./lead-model-auto-choice');
const {
  readSessionModelActionIntent, projectSessionModelConflictContext, sameCoreOwner, coreOwnerTuple,
} = require('./session-model-action-preconditions');
const { validateRecipe } = require('./lead-model-transition-store');
// The ONE history-mode module. The planner's pre-park thread check and the
// restore receipt call the SAME clause, and the recipes carry the SAME mode the controller resolved.
const { resolveSourceHistoryMode, recipeHistoryMode, sourceModelOrigin, claudeSessionIdArg,
  targetThreadClause } = require('./lead-switch-history-mode');
const { freshEvidenceInputs, freshRelaunchArgs } = require('./park-fresh-relaunch');
// The ONE versioned proxy-filter receipt this launch path stamps onto its own recipe.
const { CODEX_HISTORICAL_TOOLS_FILTER_RECEIPT } = require('./model-proxy/historical-tool-declarations');
const { validateSessionModelIntentRequest } = require('./session-model-intent-contract');
const { canonicalJson } = require('@memda/shared/coding-model-deployment');
const { findCatalogRoute } = require('./coding-catalog-route');
const path = require('node:path');

// Every routed refusal names its reason AND carries its own sentence. The generic "The
// target route is unavailable." sent the user to a route that was healthy while the real code
// (`model_not_in_catalog`) was in neither the stored request nor the log.
const ROUTE_REFUSAL_MESSAGES = Object.freeze({
  native_model: 'This model runs natively; pick it from the CLI rows.',
  proxy_unconfigured: 'The local model proxy is not configured.',
  catalog_unavailable: 'The model catalog could not be read.',
  model_not_in_catalog: 'This route does not list this model in the model catalog.',
  model_metadata_unavailable: 'The route has no model metadata for this model.',
  model_context_unknown: 'The route does not report this model’s context window.',
  model_profile_unavailable: 'The CLI model profile for this route could not be prepared.',
  route_invalid: 'The target route is unavailable.',
});

// The ONE non-ok shape: a specific reason, and a message that is the branch's own text, that
// reason's copy, or the route_invalid copy — never empty.
// `reason` is an
// error-supplied code, so the OWN-property test is mandatory — a bare index answers `constructor`,
// `__proto__` or `toString` with an Object.prototype member (a function) instead of copy.
function refusal(reason, message) {
  return { ok: false, reason, message: String(message || '').slice(0, 200)
    || (Object.hasOwn(ROUTE_REFUSAL_MESSAGES, reason) ? ROUTE_REFUSAL_MESSAGES[reason] : ROUTE_REFUSAL_MESSAGES.route_invalid) };
}

// The native-lead predicate now lives in lib/native-lead-model.js — the ONE home both this runtime
// and the staffing write/read path ask (a routed native pick used to be storable there and refused here).

/*
 * The durable claim reply is only accepted as queued authority when it is the ACTUAL row for
 * this transition, session and generation pair, carrying its own decoded recipes. Anything else --
 * a bare `{ok:true}`, a foreign transition, a mismatched generation, a missing recipe -- is refused
 * rather than wrapped as success from the payload the caller sent.
 */
function acceptClaimRow(row, expected) {
  if (!row || typeof row !== 'object' || Array.isArray(row)) return null;
  const transitionId = String(row.transition_id || row.transitionId || '');
  const ctmSessionId = String(row.ctm_session_id || row.ctmSessionId || '');
  const revision = row.revision;
  const sourceGeneration = row.source_generation ?? row.sourceGeneration;
  const targetGeneration = row.target_generation ?? row.targetGeneration;
  const sourceRecipe = row.source_recipe || row.sourceRecipe || null;
  const targetRecipe = row.target_recipe || row.targetRecipe || null;
  const sourceRecipeId = String(row.source_recipe_id || row.sourceRecipeId || '');
  const targetRecipeId = String(row.target_recipe_id || row.targetRecipeId || '');
  // The EXACT envelope: this transition, this session, the real initial queued revision and both
  // generations. Nothing here is synthesized from the payload we sent.
  if (transitionId !== String(expected.transitionId)) return null;
  if (ctmSessionId !== String(expected.sessionId)) return null;
  if (revision !== 0) return null;
  if (row.state !== 'queued') return null;
  if (!Number.isSafeInteger(sourceGeneration) || sourceGeneration !== expected.sourceGeneration) return null;
  if (!Number.isSafeInteger(targetGeneration) || targetGeneration !== expected.targetGeneration) return null;
  // The row's OWN ID columns must name the exact recipes we submitted.
  if (sourceRecipeId !== String(expected.sourceRecipe?.id || '') || targetRecipeId !== String(expected.targetRecipe?.id || '')) return null;
  // Both decoded documents must be complete accepted recipes AND identical to the submitted ones.
  let sourceDecoded; let targetDecoded;
  try {
    sourceDecoded = validateRecipe(sourceRecipe, expected.sessionId, expected.sourceGeneration, 'sourceRecipe');
    targetDecoded = validateRecipe(targetRecipe, expected.sessionId, expected.targetGeneration, 'targetRecipe');
  } catch { return null; }
  if (canonicalJson(sourceDecoded) !== canonicalJson(expected.sourceRecipe)) return null;
  if (canonicalJson(targetDecoded) !== canonicalJson(expected.targetRecipe)) return null;
  // The immutable request (with its approval) must round-trip the accepted contract unchanged.
  let request = null;
  try { request = validateSessionModelIntentRequest(row.request ?? row.request_json); } catch { return null; }
  if (!request || !request.approval) return null;
  if (canonicalJson(request) !== canonicalJson(expected.request)) return null;
  const approval = request.approval;
  if (approval.sourceOwner.ctmSessionId !== String(expected.sessionId)
      || String(approval.sourceOwner.providerSessionId) !== String(sourceDecoded.providerThreadId)
      || approval.sourceOwner.processGeneration !== sourceGeneration
      || approval.sourceOwner.agentType !== expected.agentType) return null;
  // The row's own profile fingerprint column must agree EXACTLY with the submitted target profile
  // fingerprint -- including the native null. A missing/foreign value is never read as `null`.
  // The row must carry its OWN fingerprint column (never derived from the recipe), and its value must
  // equal the submitted target fingerprint EXACTLY -- an explicit native null included. A missing
  // column, or a present-but-undefined one, is refused rather than read as null.
  const expectedFingerprint = expected.targetRecipe?.profileFingerprint ?? null;
  const hasFingerprintColumn = Object.hasOwn(row, 'profile_fingerprint') || Object.hasOwn(row, 'profileFingerprint');
  const rowFingerprint = Object.hasOwn(row, 'profile_fingerprint') ? row.profile_fingerprint : row.profileFingerprint;
  if (!hasFingerprintColumn || rowFingerprint !== expectedFingerprint) return null;
  return {
    transitionId, revision, state: 'queued', sourceGeneration, targetGeneration,
    sourceRecipeId, sourceRecipe: sourceDecoded, targetRecipeId, targetRecipe: targetDecoded,
    request,
    profileFingerprint: row.profile_fingerprint ?? row.profileFingerprint ?? null,
  };
}

/*
 * The lead-model switch's
 * TARGET PREPARATION -- reserve exactly ONE generation above the source lifetime's durable floor,
 * plan the target launch on that reserved generation, and refuse a "successful" target plan
 * whenever the source lifetime moved (or the caller aborted) while it was awaiting. Entry into the
 * intended stage is the proof; elapsed time never is.
 *
 * Dependency-injected factory, exactly like createLeadModelSwitchRuntime below: the logic lives
 * here and the caller owns the wiring object, so nothing is looked up by name at module load and
 * requiring this module stays inert. The injected callbacks run only when the returned function is
 * invoked.
 *
 * `process.env` is read INSIDE the returned function (invocation time), never here: the target plan
 * env is a snapshot of the process environment as it stands when the switch happens, matching the
 * behaviour of the server-local function this replaced.
 */
function createLeadTransitionTargetPlanner(deps = {}) {
  const {
    getSession, detectAgentType, extractResumeTarget,
    codingSessionGenerationRuntime, runReadPoolOp, dbModule,
    cacheSessionOwnershipProjection, sessionMcpProfileSetting, launchPlanWarmInputs,
    coordinator, noteLaunchPlanReadinessGeneration,
    serverConfig, codexPaths, agentCliCacheFile, memdaPort, sessionTranscriptTrashRoot,
    modelStateRuntime = null,
  } = deps;

  // The canonical model owner of a source lifetime: the SAME injected runtime the serving paths use,
  // never a generic launch counter. A lifetime with no explicit canonical owner has NO authority.
  function canonicalOwner(session) {
    if (!modelStateRuntime || typeof modelStateRuntime.publicFields !== 'function') return null;
    const fields = modelStateRuntime.publicFields(session);
    const owner = fields && fields.model_owner ? fields.model_owner : null;
    return owner ? coreOwnerTuple(owner) : null;
  }
  // The generic physical launch counters are a reservation floor and an unchanged-lifetime fence.
  // They are captured INDIVIDUALLY (a larger lifecycle counter must not mask a launch-counter move)
  // and are NEVER model authority.
  function safeCounter(value) { return Number.isSafeInteger(value) && value >= 0 ? value : null; }

  // The exact phase-aware physical identity of a source lifetime: the session object, its PTY adapter
  // (or the exact deferred placeholder), the raw execution recipe, the deferred flag and the command,
  // plus each physical counter separately.
  function capturePhysicalIdentity(session) {
    return {
      session,
      adapter: session.ptyProcess ? session.ptyProcess : (session._restoreDeferred === true ? session : null),
      recipe: session._modelExecutionRecipe || null,
      deferred: session._restoreDeferred === true,
      cmd: String(session.cmd || ''),
      launchPlanGeneration: safeCounter(session._launchPlanGeneration),
      terminalLifecycleCounter: safeCounter(session._terminalLifecycleCounter),
    };
  }

  function physicalIdentityHolds(captured, expectedOwner) {
    const current = getSession(captured.sessionId);
    if (!current || current !== captured.session) return false;
    if ((current.ptyProcess ? current.ptyProcess : (current._restoreDeferred === true ? current : null)) !== captured.adapter) return false;
    if ((current._modelExecutionRecipe || null) !== captured.recipe) return false;
    if ((current._restoreDeferred === true) !== captured.deferred) return false;
    if (String(current.cmd || '') !== captured.cmd) return false;
    if (safeCounter(current._launchPlanGeneration) !== captured.launchPlanGeneration) return false;
    if (safeCounter(current._terminalLifecycleCounter) !== captured.terminalLifecycleCounter) return false;
    return sameCoreOwner(canonicalOwner(current), expectedOwner);
  }

  return async function prepareLeadTransitionTargetPlan({ sessionId, source, target, signal } = {}) {
    const session = getSession(String(sessionId || ''));
    if (!session) return { ok: false, reason: 'session_not_found' };
    const task = session._restoreTask || session;
    const cmd = task.cmd || session.cmd || '';
    const args = Array.isArray(task.args) ? task.args : (Array.isArray(session.args) ? session.args : []);
    const cwd = task.cwd || session.cwd || '';
    const agentType = detectAgentType(cmd);
    const resume = extractResumeTarget(agentType, args);
    // A Claude target
    // launch must name the canonical SOURCE thread -- never an old startup/parent selector still
    // sitting in the recorded argv -- so the canonical owner's own provider thread is what the
    // metadata read is keyed by, and the private spec field below is what the launch-plan worker
    // classifies/normalizes against. Both are derived ONLY here, after the canonical source proof
    // below; no client/API caller and no ordinary create/restore caller sets either.
    const canonicalThreadId = String(source?.providerThreadId || '');
    // The canonical SOURCE proof: the injected model runtime's owner must name THIS session, agent and
    // provider thread at exactly the submitted generation — generation 0 included. A missing owner is
    // refused here, BEFORE any reservation, metadata read or plan.
    const sourceOwner = canonicalOwner(session);
    const sourceGeneration = source?.processGeneration;
    if (!sourceOwner || !Number.isSafeInteger(sourceGeneration) || sourceGeneration < 0
        || sourceOwner.processGeneration !== sourceGeneration
        || String(sourceOwner.ctmSessionId) !== String(sessionId)
        || sourceOwner.agentType !== agentType
        || String(sourceOwner.providerSessionId) !== String(source?.providerThreadId || '')) {
      return { ok: false, reason: 'lead_source_generation_changed' };
    }
    // The physical identity (all counters separate) plus the canonical source are captured BEFORE
    // the first await and rechecked after every await.
    const identity = capturePhysicalIdentity(session);
    identity.sessionId = sessionId;
    const identityGone = () => signal?.aborted || !physicalIdentityHolds(identity, sourceOwner);
    const floor = Math.max(sourceGeneration, identity.launchPlanGeneration ?? 0, identity.terminalLifecycleCounter ?? 0);
    const reserved = codingSessionGenerationRuntime.revalidateReservation(await codingSessionGenerationRuntime.reserveSessionGeneration(sessionId, floor));
    if (!reserved.ok) return { ok: false, reason: 'lead_target_generation_unavailable' };
    if (identityGone()) return { ok: false, reason: 'lead_source_generation_changed' };
    const generation = reserved.generation;
    const launchMetadata = await runReadPoolOp('readLaunchMetadata', {
      dbPath: dbModule.getDbPath(), baseDbPath: dbModule.getDbPath(), sessionId,
      resumeId: agentType === 'claude' ? canonicalThreadId : (resume?.sessionId || ''),
      telemetryReason: 'lead-transition-target-preflight',
    }, { timeoutMs: 10_000, signal });
    if (identityGone()) return { ok: false, reason: 'lead_source_generation_changed' };
    cacheSessionOwnershipProjection(sessionId, launchMetadata?.resolved || launchMetadata || null);
    const mcpProfile = sessionMcpProfileSetting(task);
    // Only Codex gathers warm-plan inputs. A Claude model-target preparation opts out of that cache
    // entirely, because its key (transcript freshness, cwd, codex config, CLI stamp) cannot describe
    // the same-thread resume operation below -- and a value that is computed only to be discarded
    // would still cost the read.
    const warmPlanInputs = agentType === 'codex'
      ? await launchPlanWarmInputs({ agentType, cwd, launchMetadata, mcpProfile })
      : null;
    if (identityGone()) return { ok: false, reason: 'lead_source_generation_changed' };
    const capturedLaunch = session._modelTransitionLaunchContext || {};
    const launchHomeDir = session._launchEnvOverrides?.HOME || capturedLaunch.homeDir || serverConfig.HOME;
    const launchCodexHome = session._launchEnvOverrides?.CODEX_HOME || capturedLaunch.codexHome
      || codexPaths.codexHome(launchHomeDir);
    const launchTmpDir = session._launchEnvOverrides?.TMPDIR || capturedLaunch.tmpDir || null;
    const targetPlanEnv = { ...process.env, ...(session._launchEnvOverrides || {}) };
    if (typeof launchHomeDir === 'string' && path.isAbsolute(launchHomeDir)) targetPlanEnv.HOME = launchHomeDir;
    if (typeof launchCodexHome === 'string' && path.isAbsolute(launchCodexHome)) targetPlanEnv.CODEX_HOME = launchCodexHome;
    if (typeof launchTmpDir === 'string' && path.isAbsolute(launchTmpDir)) targetPlanEnv.TMPDIR = launchTmpDir;
    const result = await coordinator.prepare(sessionId, generation, {
      cmd, args, cwd, modelId: target?.modelId,
      env: targetPlanEnv,
      homeDir: launchHomeDir, cliCacheFile: agentCliCacheFile, codexHome: launchCodexHome,
      codexTransportGuard: serverConfig.CTM_CODEX_MCP_TRANSPORT_GUARD !== '0', memdaPort,
      isRestore: true, launchMetadata, mcpProfile,
      warmPlanInputs,
      lane: 'interactive',
      transcriptTrashRoot: sessionTranscriptTrashRoot,
      // PRIVATE internal argument (never persisted, never published, never accepted from a client):
      // the canonical source thread the produced plan must resume. Only this planner sets it.
      ...(agentType === 'claude' ? { claudeResumeThreadId: canonicalThreadId } : {}),
    });
    if (identityGone()) return { ok: false, reason: 'lead_source_generation_changed' };
    if (!result?.plan || Number(result.plan.generation) !== generation) return { ok: false, reason: 'lead_target_plan_unavailable' };
    // The produced plan must still name the canonical thread in its argv AND in its resume
    // metadata, and the two must AGREE about whether there is a resume target at all.
    // `resolveResumeAlias` may re-resolve a Claude resume id out of the metadata row, so a plan that
    // ends up on ANOTHER thread is refused here -- before the controller ever parks the source. Both
    // absent is the legitimate native no-history fresh launch; exactly one absent is an inconsistent
    // plan (an argv the launcher will act on that the metadata denies, or the reverse).
    if (agentType === 'claude') {
      // Same-harness guard: project config's applyToSpec may substitute the live Claude `cmd`, so a
      // plan for ANOTHER harness (or a plan that does not name its harness at all) is refused here
      // rather than being accepted as this planner's fresh/both-absent result.
      if (result.plan.agentType !== 'claude') return { ok: false, reason: 'lead_target_harness_changed' };
      const planArgs = Array.isArray(result.plan.args) ? result.plan.args : [];
      const argvResume = extractResumeTarget('claude', planArgs);
      const argvId = argvResume ? String(argvResume.sessionId || '') : '';
      const metadataId = String(result.plan.resume?.sessionId || '');
      if (!!argvId !== !!metadataId) return { ok: false, reason: 'lead_target_resume_inconsistent' };
      if (argvId && (argvId !== canonicalThreadId || metadataId !== canonicalThreadId)) {
        return { ok: false, reason: 'lead_target_resume_changed' };
      }
    }
    // The SAME thread clause the restore receipt will run, evaluated here so a plan the
    // receipt would refuse is never allowed to park the source. The recipe pair this planner's
    // transition will be written with is exactly (source thread, resolved mode), so the clause is
    // asked of that pair. A 'present' source REQUIRES the plan to resume its own thread -- a
    // both-absent plan under 'present' is the drift this refuses (the never-prompted source is
    // declared 'none' by the controller instead); a 'none' source requires a plan with no resume
    // target at all.
    const historyMode = recipeHistoryMode(source);
    if (!targetThreadClause({ source: { historyMode }, target: { historyMode, providerThreadId: canonicalThreadId },
      launchPlan: result.plan })) {
      return { ok: false, reason: 'lead_target_resume_inconsistent' };
    }
    noteLaunchPlanReadinessGeneration(result.plan);
    return { ok: true, generation, launchPlan: result.plan, sourceGeneration };
  };

}

/**
 * The SOURCE history-mode resolver the switch asks BEFORE it claims a transition.
 * It composes the SAME inputs park already injects (`prepareLifecycleTranscript` + the off-thread
 * resume ladder), so the switch and park can never disagree about whether a source has history. The
 * composition lives here; server.js only supplies the two inputs.
 */
function createSourceHistoryModeResolver({ getSession, detectAgentType, lifecycleResumeTarget, prepareLifecycleTranscript, resolveRung } = {}) {
  return async function resolveSourceHistoryModeForSession(sessionId) {
    try {
      const session = getSession(String(sessionId || ''));
      if (!session) return 'present';
      const agentType = detectAgentType(String(session.cmd || ''));
      const resumeId = lifecycleResumeTarget(session, agentType) || '';
      const prepared = typeof prepareLifecycleTranscript === 'function' ? await prepareLifecycleTranscript(session) : null;
      const { resumeEvidence, jsonlPath } = freshEvidenceInputs({ agentType,
        transcript: prepared?.transcript || null, codexRolloutPath: prepared?.codexRolloutPath || '' });
      return await resolveSourceHistoryMode({ agentType, ctmSessionId: String(sessionId), jsonlPath, resumeId, resumeEvidence, resolveRung });
    } catch {
      // HANDLE: a missing session, an unreadable transcript or a failed ladder read is never
      // evidence that the conversation is gone, so the switch keeps today's 'present' path.
      return 'present';
    }
  };
}

function createLeadModelSwitchRuntime(host) {
  const {
    getSession, detectAgentType, lifecycleResumeTarget, extractResumeTarget,
    parkSession, startDeferredRestoreSession,
    liveStatusForSession, isWaitingForInput, isBlockingWaitingForInput, waitingReasonForSession,
    providerActivelyGenerating, getHeadlessViewportRead, stripAnsi,
    broadcast, statusBus, recordSessionDiagnostic, requestMemdaData, dbModule,
    prepareLeadProfile, getDataDir, leadRouteDeps,
    // The EXISTING canonical model-state runtime (the one built before this factory) and the
    // EXISTING domain-routed owner dispatcher. Neither is re-derived here.
    modelStateRuntime = null,
    requestOwner = null,
  } = host;
  const historyRuntime = typeof host.runReadPoolOp === 'function' && typeof dbModule?.getDbPath === 'function'
    ? createLeadModelTransitionRuntime({ getSession, dbModule, runReadPoolOp: host.runReadPoolOp, getDataDir,
      codexHome: host.codexHome, homeDir: host.homeDir, proxyPort: host.proxyPort, modelStateRuntime })
    : { prepareHistoryTransition: typeof host.prepareHistoryTransition === 'function'
      ? host.prepareHistoryTransition : async () => ({ ok: false, reason: 'history_runtime_unavailable' }),
    revalidateHistoryBeforePark: typeof host.revalidateHistoryBeforePark === 'function'
      ? host.revalidateHistoryBeforePark : async () => ({ ok: false, reason: 'history_runtime_unavailable' }),
    finalizeHistoryHandoff: typeof host.finalizeHistoryHandoff === 'function'
      ? host.finalizeHistoryHandoff : async () => ({ ok: false, reason: 'history_runtime_unavailable' }) };

  // An INJECTED resolver wins (tests drive the mode directly); otherwise it is composed
  // here from the two park inputs the server already injects. A host with neither keeps the
  // controller's own 'present' default rather than failing the switch.
  const resolveSourceHistoryModeForSession = typeof host.resolveSourceHistoryMode === 'function'
    ? host.resolveSourceHistoryMode
    : createSourceHistoryModeResolver({ getSession, detectAgentType, lifecycleResumeTarget,
      prepareLifecycleTranscript: host.prepareLifecycleTranscript, resolveRung: host.resolveSourceRung });

  // The captured launch argv a source lifetime was started with. `getSessionInfo`
  // already exposes it as `launchContext`; a session with no capture has no argv to read.
  function capturedLaunchArgs(session) {
    const args = session?._modelTransitionLaunchContext?.args;
    return Array.isArray(args) ? args : null;
  }

  // An argv that names a model of its own is never a CLI default. `--model=x` is the same flag
  // as `--model x` for the Claude CLI, so both spellings are matched here (and `-m`).
  function argvNamesModel(args) {
    return args.some((arg) => {
      const text = String(arg);
      return text === '--model' || text === '-m' || text.startsWith('--model=');
    });
  }

  // CTM's own record of an explicit lead-model choice for this session (`session_lead_model`).
  // The read is deliberately three-valued: a missing getter or a THROWN read is 'unknown', never
  // 'absent' — "an unreadable store is not evidence that the conversation is gone" applied to the pin,
  // so an unreadable row can never be read as proof of a CLI default (a pin READ ERROR records
  // modelOrigin 'observed').
  function leadModelPinEvidence(sessionId) {
    if (!dbModule || typeof dbModule.getSessionLeadModel !== 'function') return 'unknown';
    try { return dbModule.getSessionLeadModel(sessionId) ? 'present' : 'absent'; }
    catch { return 'unknown'; } // REPORT: the caller reads 'unknown' as "a pin may exist", not as absence
  }

  function getSessionInfo(sessionId) {
    const session = getSession(sessionId);
    if (!session) return null;
    if (familyEquals(session.type, 'memda')) return { type: 'memda', agent: null, resumeId: '', live: false };
    const agent = detectAgentType(session.cmd || '');
    const deferred = session._restoreDeferred === true;
    let resumeId = lifecycleResumeTarget(session, agent) || '';
    if (!resumeId && deferred) {
      const args = Array.isArray(session._restoreTask?.args) ? session._restoreTask.args : session.args;
      resumeId = extractResumeTarget(agent, Array.isArray(args) ? args : [])?.sessionId || '';
    }
    const actualGeneration = Number.isSafeInteger(session._modelProcessGeneration) && session._modelProcessGeneration > 0
      ? session._modelProcessGeneration : Number(session._launchPlanGeneration || 0);
    const executionRecipe = modelExecutionRecipeMetadata(session._modelExecutionRecipe,
      { sessionId, processGeneration: actualGeneration }).modelExecutionRecipe || null;
    // The projector names WHY an uncapturable environment is uncapturable, so the gate's refusal
    // And the client sentence can say it. 'no_capture' is the only reason 'unknown' can mean.
    const launchEnvironment = session._launchEnvOverridesCaptureState === 'unavailable'
      ? Object.freeze({ state: 'unavailable', values: null, reason: session._launchEnvUnavailableReason || null })
      : session._launchEnvOverridesCaptureState === 'unknown' || !Object.hasOwn(session, '_launchEnvOverrides')
        ? Object.freeze({ state: 'unknown', values: null, reason: 'no_capture' })
        : session._launchEnvOverridesCaptureState === 'captured-empty'
          ? Object.freeze({ state: 'captured', values: Object.freeze({}), reason: null })
          : Object.freeze({ ...capturePrivateSourceEnvironment(session._launchEnvOverrides), reason: null });
    // The source model's ORIGIN, captured where the facts are. True only when every proof of a
    // real model choice is absent: no session model_id, a captured argv that names no `--model`/`-m`
    // (and must exist at all to be evidence), and no readable `session_lead_model` pin row.
    const launchArgs = capturedLaunchArgs(session);
    const cliDefaultModel = (typeof session.model_id !== 'string' || session.model_id === '')
      && launchArgs !== null && !argvNamesModel(launchArgs)
      && leadModelPinEvidence(sessionId) === 'absent';
    return {
      type: session.type || 'pty',
      agent,
      modelId: typeof session.model_id === 'string' ? session.model_id : '',
      cliDefaultModel,
      resumeId,
      processGeneration: executionRecipe?.processGeneration || actualGeneration || 0,
      providerThreadId: executionRecipe?.providerThreadId || resumeId || session.agentSessionId || session._claudeSessionId || session._providerResumeId || '',
      profileFingerprint: executionRecipe?.profileFingerprint || session._leadRouteTokenOwnership?.profileFingerprint || null,
      factsRevision: executionRecipe?.factsRevision || session._leadRouteTokenOwnership?.factsRevision || null,
      routeId: executionRecipe?.routeId || session.lead_route?.route_id
        || (session._leadRouteTokenOwnership?.purpose === 'native-claude-passthrough'
          ? null : session._leadRouteTokenOwnership?.routeId) || null,
      modelExecutionRecipe: executionRecipe,
      modelProvider: session.model_provider || null,
      launchContext: session._modelTransitionLaunchContext || null,
      tokenOwnership: session._leadRouteTokenOwnership || null,
      // Private, bounded, in-memory source launch env for rollback only. Never copied to the
      // journal or public request; absent/oversized captures remain explicit.
      launchEnvironment,
      live: !deferred && !!session.ptyProcess,
    };
  }

  async function isIdle(sessionId, { signal } = {}) {
    const session = getSession(sessionId);
    if (!session) return false;
    if (session._restoreDeferred === true) return true; // parked: nothing is running
    const now = Date.now();
    const guard = summarizeRestartGuard([session], {
      statusForSession: (s) => liveStatusForSession(s, now),
      isWaitingForInput: (s) => isWaitingForInput(s.id, s, now),
      isBlockingWaitingForInput: (s) => isBlockingWaitingForInput(s.id, s, now),
      waitingReasonForSession: (s) => waitingReasonForSession(s.id, s),
      isHostedSession: () => false,
    });
    if (guard.blockingCount > 0) {
      // Record WHY the idle verdict said no, so a stuck queued request is diagnosable.
      try {
        const detail = { by: 'guard', blocking: guard.blockingCount };
        const reasons = guard.blockers.map((b) => b.waitingReason || b.status).filter(Boolean);
        if (reasons.length) detail.reasons = reasons;
        recordSessionDiagnostic(sessionId, 'lead-model-idle-refused', detail);
      } catch { /* expected: a diagnostic sink failure must not change the idle verdict */ }
      return false;
    }
    // A failed viewport read is "no evidence either way" (same as the prompt-submit path), not a refusal.
    let read = null;
    try { read = await getHeadlessViewportRead(sessionId, 700, { signal }); }
    catch (error) { void error; /* expected: a mirror read failure falls back to the status verdict above */ }
    if (read && read.ok && providerActivelyGenerating(session, stripAnsi(String(read.text || '')))) {
      // Record the generating viewport's tail; a session stuck `queued` because this heuristic
      // misread a starting provider leaves no other trace.
      try {
        const lines = stripAnsi(String(read.text || '')).split('\n').map((l) => l.trim()).filter(Boolean);
        const tail = lines.slice(-3).join(' ⏎ ').slice(0, 240);
        recordSessionDiagnostic(sessionId, 'lead-model-idle-refused', { by: 'generating', tail });
      } catch { /* expected: a diagnostic sink failure must not change the idle verdict */ }
      return false;
    }
    return true;
  }

  // Memda's coding-catalog rows: the Lead tab's Anthropic rows AND the routed-lead lookup below
  // (display name + context window). One reader, so both stay the same feed.
  async function loadCatalogItems() {
    return (await requestMemdaAllPages(requestMemdaData, '/api/models/coding-catalog', { listKey: 'models', timeoutMs: 8000 })).items;
  }

  // The canonical model owner of one ACTUAL live session object (or null when the lifetime has no
  // explicit owner). Generation 0 is a real owner; it is never replaced by a launch-plan counter.
  function canonicalSessionOwner(session) {
    if (!modelStateRuntime || typeof modelStateRuntime.publicFields !== 'function') return null;
    const fields = modelStateRuntime.publicFields(session);
    const owner = fields && fields.model_owner ? fields.model_owner : null;
    return owner ? coreOwnerTuple(owner) : null;
  }

  function ownerOrNullMatches(a, b) {
    if (a === null || b === null) return a === b;
    return sameCoreOwner(a, b);
  }

  // The controller's private SOURCE capture. It closes over the ACTUAL session object, the
  // actual PTY adapter (or the exact deferred placeholder), the raw execution-recipe identity, the
  // deferred flag, the command and the canonical publicFields owner; `isCurrent()` rechecks those
  // exact references and tuple. Nothing here is serialized and nothing here is a fallback authority.
  function captureActionContext(sessionId) {
    const id = String(sessionId || '');
    const session = getSession(id);
    if (!session) return null;
    const owner = canonicalSessionOwner(session);
    // The SAME phase-aware identity expression must be used on capture and recheck: an unchanged
    // deferred object with no PTY is identified by the session object itself, never by a null PTY.
    const adapterExpr = (value) => (value.ptyProcess ? value.ptyProcess : (value._restoreDeferred === true ? value : null));
    const adapter = adapterExpr(session);
    const recipe = session._modelExecutionRecipe || null;
    const deferred = session._restoreDeferred === true;
    const cmd = String(session.cmd || '');
    return {
      owner,
      isCurrent: () => {
        const current = getSession(id);
        if (!current || current !== session) return false;
        if (adapterExpr(current) !== adapter) return false;
        if ((current._modelExecutionRecipe || null) !== recipe) return false;
        if ((current._restoreDeferred === true) !== deferred) return false;
        if (String(current.cmd || '') !== cmd) return false;
        return ownerOrNullMatches(canonicalSessionOwner(current), owner);
      },
    };
  }

  // The EXISTING deferred-restore ownership handoff is the ONLY proof that a parked placeholder came
  // from the exact source OBJECT (an equal-field replacement is not). Tuple-only matching is never
  // accepted here, and the caller still enforces the canonical tuple and the restore-claim identity.
  const { matchesDeferredRestoreLaunchOwnership } = require('./deferred-restore-attempt');
  const deferredHandoffProves = (placeholder, sourceSession) => (
    typeof matchesDeferredRestoreLaunchOwnership === 'function'
    && matchesDeferredRestoreLaunchOwnership({ placeholder, sourceSession }) === true);

  // The ONLY durable-intent read path: the injected domain-routed owner op. A runtime without it
  // reports a typed unavailable rather than falling back to a synchronous getter.
  async function readModelIntent(sessionId) {
    if (typeof requestOwner !== 'function') {
      const error = new Error('the session-model intent reader is not configured');
      error.code = 'session_model_intent_unavailable';
      throw error;
    }
    return await requestOwner('getSessionModelIntent', { ctmSessionId: String(sessionId || '') });
  }

  // The ONE preflight, built once per runtime. It reuses the SAME readiness the
  // resolver already reads (`host.leadRouteDeps?.readiness`, else the configured singleton) and the
  // SAME proxy supervisor the launch path uses; `host.leadRouteDeps.preflight` is the test seam.
  // The report is a fire-and-forget health hint for Memda's per-pair circuit — it never changes
  // the switch (REPORT disposition inside the preflight).
  const leadRoutePreflight = typeof host.leadRouteDeps?.preflight === 'function'
    ? host.leadRouteDeps.preflight
    : createLeadRoutePreflight({
      // Production injects no leadRouteDeps and uses the real supervisor. An injected leadRouteDeps
      // (tests) without an `oauthProxySupervisor` probes nothing, so no test can start a real proxy.
      getSupervisor: () => (host.leadRouteDeps ? host.leadRouteDeps.oauthProxySupervisor || null : require('./oauth-proxy-supervisor')),
      getReadiness: () => host.leadRouteDeps?.readiness || getLeadRouteReadiness(),
      report: (body) => requestMemdaData('/api/models/route-health', { method: 'POST', body }, 5000),
      diagnostic: recordSessionDiagnostic,
    });

  // The routed-lead resolver. Every refusal carries a SPECIFIC reason AND a specific
  // sentence (never the generic "The target route is unavailable." that pointed at a healthy route).
  // The service entry below is the ONE refusal-logging seam, so a refused switch is diagnosable from
  // ctm.log as well as from the request's stored detail.
  async function resolveLeadRouteChecked(agent, routeId, modelId, sessionId, { signal } = {}) {
    if (isNativeLeadModel(agent, modelId)) {
      return refusal('native_model', 'Anthropic models run natively; pick it from the Claude rows.');
    }
    if (agent === 'codex') {
      // Codex's own model/list ids run natively too (the CLI would refuse the routed session).
      try {
        const body = (await leadOptions.get(sessionId)).body;
        const rows = Array.isArray(body && body.rows) ? body.rows : [];
        if (rows.some((r) => String(r.value) === String(modelId))) {
          return refusal('native_model', 'This model runs natively on Codex; pick it from the Codex rows.');
        }
      } catch (error) { void error; /* expected: an unreadable options list just means no native-id shortcut */ }
    }
    const readiness = host.leadRouteDeps?.readiness || getLeadRouteReadiness();
    if (!readiness) return refusal('proxy_unconfigured');
    // An OpenCode lead dials the claude wire -- the route must be servable to 'claude', and
    // the harness profile below is the claude-code one. `agent` itself still decides the native
    // shortcut above (isNativeLeadModel, codex's model/list), so Claude/Codex stay byte-identical.
    const wire = leadWireAgent(agent);
    let readinessResult;
    try {
      readinessResult = await readiness.resolveRoute({ route: routeId, model: modelId, agent: wire, signal });
    } catch (err) {
      return refusal(err && err.code ? err.code : 'route_invalid', String(err && err.message || err).slice(0, 200));
    }
    let items;
    try {
      items = await loadCatalogItems();
    } catch (error) {
      return refusal('catalog_unavailable', String(error && error.message || error).slice(0, 200));
    }
    // The pair lives in the item's routes[]; a top-level provider_id / identity model_id is
    // never a match (lib/coding-catalog-route.js).
    const found = findCatalogRoute(items, routeId, modelId);
    if (!found) return refusal('model_not_in_catalog');
    const deployment = readinessResult?.deployment || null;
    if (!deployment || readinessResult.metadataUnavailable) return refusal('model_metadata_unavailable');
    if (!Number.isSafeInteger(deployment.contextTokens) || deployment.contextTokens <= 0) return refusal('model_context_unknown');
    // Prove the pair can generate BEFORE anything touches the session. This runs after
    // every existence/metadata check (so a probe is never spent on a pair that cannot be prepared
    // anyway) and before `prepareLeadProfile`/park. Its refusal already has the
    // `{ ok:false, reason, message }` shape the resolver returns everywhere else.
    // Probe the wire THIS harness will dial. Codex reads the Responses face, Claude (and
    // an OpenCode lead) the Anthropic Messages face; without it the probe would dial its own
    // preferred wire and could refuse a pair the lead's harness runs perfectly well.
    const pre = await leadRoutePreflight({ routeId, modelId, sessionId, signal, face: wire === 'codex' ? 'responses' : 'anthropic' });
    if (pre && pre.refusal) return pre.refusal;
    let preparedProfile;
    try {
      if (typeof prepareLeadProfile !== 'function' || typeof getDataDir !== 'function') return refusal('model_profile_unavailable');
      const session = getSession(sessionId);
      preparedProfile = await prepareLeadProfile({
        deployment, harness: wire === 'codex' ? 'codex-cli' : 'claude-code',
        binaryPath: session?.cmd || '', adapterVersion: ADAPTER_VERSION,
        routeId, providerId: readinessResult.providerId || routeId, wireModelId: modelId,
        artifactRoot: path.join(getDataDir(), 'model-profiles'), signal,
      });
    } catch (error) {
      // The profile's own reason reaches the refusal 1:1 -- "the catalog probe
      // could not run" and "the installed Codex did not read CTM's catalog" are different faults
      // with different fixes, and neither is the generic host-configuration sentence.
      return refusal(['model_context_unknown', 'harness_catalog_probe_failed', 'harness_catalog_probe_unavailable']
        .includes(error?.code) ? error.code : 'model_profile_unavailable', String(error?.message || error).slice(0, 200));
    }
    return {
      ok: true,
      routeId, model: modelId,
      display: found.display,
      contextWindow: deployment.contextTokens,
      deployment,
      metadataRevision: readinessResult.routeMetadataRevision || null,
      profileFingerprint: preparedProfile.fingerprint,
      preparedProfile,
      resolvedRoute: readinessResult,
      // The levels come from the route's own deployment (Memda publishes them per route), for
      // BOTH agents — Codex receives the pick as `-c model_reasoning_effort=<v>`
      // (lib/launch-model-override.js). An empty list means the effort is not adjustable.
      efforts: { values: Array.isArray(deployment.reasoningLevels) ? deployment.reasoningLevels.slice() : [], model_default: null },
    };
  }

  // The ONE park and the ONE restore, defined once. The journaled Claude/Codex machine and the
  // OpenCode launch controller receive these EXACT lambdas: a relaunch has one implementation,
  // so the private restore intent, the one-shot override and the deferred-restore handoff cannot
  // drift between the two controllers.
  const parkForLeadSwitch = (sessionId, opts) => parkSession(sessionId, opts);
  const restoreForLeadSwitch = async (sessionId, opts) => {
    const placeholder = getSession(sessionId);
    // A wake already in flight (or a session that already woke) started WITHOUT the override:
    // starting again would dedupe onto it and lose the flag, so report "not restarted on the
    // requested model" instead of pretending.
    if (!placeholder || placeholder._restoreDeferred !== true || placeholder._activationStartPromise) {
      // Never silent: this refusal is what a raced/stolen wake leaves behind (it used to fail the
      // switch `relaunch_failed` with no diagnostic anywhere). Name WHICH condition
      // failed so the next occurrence is traceable from session_diagnostics alone.
      const reason = !placeholder ? 'lead_switch_no_placeholder'
        : placeholder._restoreDeferred !== true ? 'lead_switch_not_deferred'
        : 'lead_switch_activation_in_flight';
      recordSessionDiagnostic(sessionId, 'deferred-restore-skip', { reason, source: 'lead-model' });
      return false;
    }
    const restoreOptions = {
      // Preserve the controller's trusted private restore intent across this wrapper. The
      // server later normalizes activation priority but uses the original options to forward
      // the non-enumerable transition claim into its exact target-owner authorization boundary.
      source: opts.source === 'lead-model' && opts.leadModelTransition ? 'lead-model' : 'remote-activate',
      clientKind: 'api',
      launchModelOverride: opts.launchModelOverride,
      launchEffortOverride: opts.launchEffortOverride,
      // The routed launch plan rides this ONE restore (an object = routed, null = explicitly
      // native so the stored route row does not re-apply). Absent = the stored row applies.
      ...(Object.hasOwn(opts, 'launchLeadRoute') ? { launchLeadRoute: opts.launchLeadRoute } : {}),
      transitionSignal: opts.signal,
      preparedLaunchPlan: opts.preparedLaunchPlan,
      expectedProviderThreadId: opts.expectedProviderThreadId || null,
      expectedSourceGeneration: opts.expectedSourceGeneration || null,
    };
    if (opts.leadModelTransition) Object.defineProperty(restoreOptions, 'leadModelTransition', {
      value: opts.leadModelTransition, enumerable: false,
    });
    const started = await startDeferredRestoreSession(placeholder, restoreOptions);
    return started === true;
  };

  // A routed lead switch is validated against the SAME readiness the delegate path uses:
  // the route must resolve (exist/enabled/routable/servable) for this agent, and the model must be
  // in Memda's coding catalog (that is where its display name and context window come from).
  // The ONE refusal-logging seam. The specific reason reaches ctm.log, and the message it
  // returns (never generic) is what the caller stores as the request's detail. It is a named lambda
  // because the OpenCode launch adapter is handed the SAME one -- no second resolver.
  const resolveLeadRoute = async (agent, routeId, modelId, sessionId, opts) => {
    const v = await resolveLeadRouteChecked(agent, routeId, modelId, sessionId, opts);
    if (!v.ok) {
      process.stderr.write(`[lead-model] route refused session=${String(sessionId).slice(0, 8)} route=${routeId} model=${modelId} reason=${v.reason}\n`);
    }
    return v;
  };
  // The session_lead_route reader/writer the journaled machine already uses. Named lambdas so
  // the OpenCode launch adapter gets the EXACT same persistence -- one row, one agent encoding.
  const getLeadRoute = (sessionId) => {
    try { return dbModule.getSessionLeadRoute(sessionId); }
    catch (error) { recordSessionDiagnostic(sessionId, 'lead-route-read-failed', { message: String(error && error.message || error).slice(0, 200) }); /* REPORT: treated as no stored route, so a native switch adds no explicit null */ return null; }
  };
  const persistLeadRoute = async (sessionId, agent, route) => {
    if (route) return await dbModule.setSessionLeadRoute({ ctmSessionId: sessionId, agent, routeId: route.routeId, model: route.model, display: route.display, contextWindow: route.contextWindow, profileFingerprint: route.profileFingerprint, factsRevision: route.factsRevision, processGeneration: route.processGeneration, transitionId: route.transitionId });
    return await dbModule.deleteSessionLeadRoute(sessionId);
  };

  const service = createLeadModelSwitch({
    getSessionInfo,
    isIdle,
    captureActionContext,
    readModelIntent,
    park: parkForLeadSwitch,
    restore: restoreForLeadSwitch,
    writeCodexDefault: (model) => writeCodexDefaultModel({ model }),
    writeCodexDefaultEffort: (effort) => writeCodexDefaultEffort({ effort }),
    // The efforts the Lead options row of the target model supports (a Claude model the rows do not
    // list, e.g. the session's own dated id, falls back to the same Claude effort table).
    effortsFor: async (agent, modelId, sessionId) => {
      const body = (await leadOptions.get(sessionId)).body;
      const rows = Array.isArray(body && body.rows) ? body.rows : [];
      const row = rows.find((r) => modelsMatch(agent, r.value, modelId));
      if (row && row.efforts) return row.efforts;
      return agent === 'claude' ? claudeEfforts(String(modelId).replace(/\[[^\]]*\]$/, '').toLowerCase()) : null;
    },
    getStoredEffort: (sessionId) => dbModule.getSessionLeadEffort(sessionId)?.effort || null,
    persistEffort: async (sessionId, agent, effort) => {
      if (effort) return await dbModule.setSessionLeadEffort(sessionId, agent, effort);
      return await dbModule.deleteSessionLeadEffort(sessionId);
    },
    resolveLeadRoute,
    prepareHistory: historyRuntime.prepareHistoryTransition,
    revalidateHistoryBeforePark: historyRuntime.revalidateHistoryBeforePark,
    finalizeHistoryHandoff: historyRuntime.finalizeHistoryHandoff,
    prepareTargetPlan: host.prepareTargetPlan,
    // Resolved ONCE per request, before the claim, and journaled on both recipes.
    resolveSourceHistoryMode: resolveSourceHistoryModeForSession,
    stageTarget: host.stageLeadTarget || (async ({ sessionId, transitionId, journal, expectedRevision, source, targetPlan, route, signal }) => {
      if (!journal || !Number.isSafeInteger(targetPlan?.generation) || !route?.preparedProfile) return { ok: false, reason: 'lead_transition_owner_unavailable' };
      const session = getSession(sessionId);
      if (!session || !source.providerThreadId) return { ok: false, reason: 'provider_thread_unavailable' };
      const result = await require('./session-create/lead-route-launch').prepareLeadRoute({
        sessionId, agent: source.agent, routeId: route.routeId, model: route.model,
        plannedGeneration: targetPlan.generation, transitionId, expectedRevision,
        sourceGeneration: source.processGeneration, providerThreadId: source.providerThreadId,
        binaryPath: session.cmd, artifactRoot: path.join(getDataDir(), 'model-profiles'),
        deployment: route.deployment, metadataRevision: route.metadataRevision,
        resolvedRoute: route.resolvedRoute, preparedProfile: route.preparedProfile, signal,
      }, { ...(leadRouteDeps || {}), profileLoader: async () => route.preparedProfile });
      return result.ok ? { ok: true, preparedLeadRoute: result } : result;
    }),
    getLeadRoute,
    persistLeadRoute,
    beginTransition: async ({ transitionId, sessionId, source, target, targetPlan, request, actionContext = null }) => {
      // A NEW action always needs the durable journal. A runtime whose db module has none
      // refuses the action outright rather than falling back to a direct effort/route write.
      if (typeof dbModule?.beginCodingModelTransition !== 'function') return { ok: false, code: 'lead_transition_unavailable' };
      if (!Number.isSafeInteger(targetPlan?.generation) || targetPlan.generation < 1) return { ok: false, code: 'lead_generation_unavailable' };
      if (!source.providerThreadId) return { ok: false, code: 'provider_thread_unavailable' };
      // A new action ALWAYS carries the ORIGINAL private capture and its `isCurrent` is REQUIRED: a
      // missing/non-function predicate is never an optional permission, and this path has no public
      // or legacy direct-write exception.
      if (!actionContext || typeof actionContext.isCurrent !== 'function') return { ok: false, code: 'model_owner_changed' };
      const captureHolds = () => actionContext.isCurrent() === true;
      // The ORIGINAL private source capture is checked before the profile save and again immediately
      // after it, before the journal write: recapturing a replacement object with the same public
      // tuple would borrow the replacement's authority.
      if (!captureHolds()) return { ok: false, code: 'model_owner_changed' };
      const profile = target.preparedProfile || null;
      if (profile) {
        await dbModule.saveCodingModelProfile({
          fingerprint: profile.fingerprint, harness: source.agent === 'codex' ? 'codex-cli' : 'claude-code',
          cliVersion: profile.cliVersion, adapterVersion: profile.adapterVersion,
          deployment: profile.deployment, artifactPath: profile.catalogPath || null,
          evidenceReceipt: profile.evidenceReceipt,
        });
      }
      if (!captureHolds()) return { ok: false, code: 'model_owner_changed' };
      const harness = source.agent === 'codex' ? 'codex-cli' : 'claude-code';
      const readiness = target.resolvedRoute || null;
      const capability = readiness
        ? workerCapabilityForModel({ workerCapabilities: readiness.workerCapabilities || [] }, target.modelId, harness).capability
        : null;
      const outputReservation = target.routeId && target.deployment
        ? effectiveOutputCap({ capabilityMaxOutput: capability?.max_output_tokens,
          factMaxOutput: readiness?.maxOutputTokensFact ?? target.deployment.maxOutputTokens,
          routeConfiguredMaxOutput: readiness?.routeConfiguredMaxOutput }).cap
        : null;
      const targetProfile = target.preparedProfile || null;
      const sourceRecipeId = `${transitionId}:source`;
      const targetRecipeId = `${transitionId}:target`;
      // ONE mode per transition, resolved by the controller BEFORE this claim and
      // written on BOTH recipes. Absent reads as 'present' (the pre-change behaviour), so only a
      // deliberately resolved 'none' ever takes the resume-less path.
      const historyMode = recipeHistoryMode(source);
      // Beside the mode, the ONE other fact rollback needs — where the source model came
      // from. 'cli-default' is the only spelling that lets a resume-less recovery omit the one-shot
      // model override; everything else is 'observed'.
      const modelOrigin = sourceModelOrigin(source);
      const sourceRecipe = {
        id: sourceRecipeId, sessionId, providerThreadId: source.providerThreadId, harness, historyMode, modelOrigin,
        providerId: source.routeId || source.modelExecutionRecipe?.routeId || source.modelProvider || 'unknown',
        origin: source.routeId ? 'routed-proxy' : (source.agent === 'codex' ? 'native-codex' : 'native-claude'),
        controlAdapterVersion: source.agent === 'codex' ? CODEX_CONTROL_ADAPTER : null,
        programVersion: null, cyberAccessProgram: null,
        routeTransitionId: source.leadRoute?.transition_id || source.leadRoute?.transitionId || null,
        routeId: source.routeId || null,
        wireModelId: source.routeId ? (source.modelId || null) : null,
        sourceModelId: source.routeId ? null : (source.modelId || null),
        processGeneration: source.processGeneration,
        profileFingerprint: source.profileFingerprint || null, factsRevision: source.factsRevision || null,
        sourceEffort: dbModule.getSessionLeadEffort(sessionId)?.effort || null,
        sourceEnvironmentReference: source.launchEnvironment?.state === 'captured'
          ? (Object.keys(source.launchEnvironment.values || {}).length === 0 ? 'captured-empty' : 'private-owner-required')
          : null,
        authReference: source.routeId ? `route:${source.routeId}` : `native-auth:${source.agent}`,
        approvalPolicyReference: 'host:session-policy', compactHash: null,
      };
      const targetRecipe = {
        id: targetRecipeId, sessionId, providerThreadId: source.providerThreadId, harness, historyMode,
        providerId: target.routeId || 'unknown', origin: target.routeId ? 'routed-proxy' : 'unknown',
        // The marker names the Codex app-server conversion adapter. A Claude target -- routed or
        // native -- has no conversion adapter at all, so recording the Codex one there would claim a
        // conversion this operation never performs (same-harness native resume).
        controlAdapterVersion: harness === 'codex-cli' && target.routeId ? CODEX_CONTROL_ADAPTER : null,
        // The versioned historical-tool filter receipt is a claim about THIS launch path
        // only -- a server-built Codex target launched through the local authenticated CTM proxy
        // route. A native/no-route target, a non-Codex target, a source recipe and any client input
        // never carry it (the store validator rejects every value but null or the exact constant).
        historyToolFilterReceipt: harness === 'codex-cli' && target.routeId
          ? CODEX_HISTORICAL_TOOLS_FILTER_RECEIPT : null,
        programVersion: null, cyberAccessProgram: null,
        routeId: target.routeId || null,
        wireModelId: target.routeId ? (target.modelId || null) : null, processGeneration: targetPlan.generation,
        profileFingerprint: target.profileFingerprint || null, factsRevision: target.factsRevision || null,
        authReference: target.routeId ? `route:${target.routeId}` : null,
        approvalPolicyReference: 'host:session-policy', compactHash: null,
        contextTokens: target.deployment?.contextTokens || null,
        usableContextTokens: targetProfile?.effectiveContext || null,
        nativeCompactThresholdTokens: targetProfile?.autoCompactThreshold || null,
        inputTokens: target.deployment?.inputTokens || null,
        plannedRequestOutputTokens: outputReservation,
        outputCapSource: outputReservation === null ? null : effectiveOutputCap({ capabilityMaxOutput: capability?.max_output_tokens,
          factMaxOutput: readiness?.maxOutputTokensFact ?? target.deployment?.maxOutputTokens,
          routeConfiguredMaxOutput: readiness?.routeConfiguredMaxOutput }).source,
      };
      // The ORIGINAL private capture is checked one last time immediately before the owner IPC.
      if (!captureHolds()) return { ok: false, code: 'model_owner_changed' };
      const reply = await dbModule.beginCodingModelTransition({
        transitionId, ctmSessionId: sessionId, sourceGeneration: source.processGeneration,
        targetGeneration: targetPlan.generation, sourceRecipeId, sourceRecipe, targetRecipeId, targetRecipe,
        sourceProfileFingerprint: source.profileFingerprint || null,
        profileFingerprint: target.profileFingerprint || null,
        request,
      });
      // The ACTUAL reply decides. A typed refusal is propagated with its VALIDATED intent context; a
      // positive reply must be a real queued row whose own contents prove this exact transition,
      // session, generations, recipe documents and approval-bearing request. The accepted row is
      // what the caller adopts -- never the payload we sent.
      if (!reply || reply.ok === false) {
        return { ok: false, code: String((reply && (reply.code || reply.reason)) || 'lead_transition_unavailable'),
          ...projectSessionModelConflictContext(reply) };
      }
      const accepted = acceptClaimRow(reply.ok === true ? reply.transition : reply, {
        transitionId, sessionId, sourceGeneration: source.processGeneration, targetGeneration: targetPlan.generation,
        agentType: source.agent, sourceRecipe, targetRecipe, request,
      });
      if (!accepted) return { ok: false, code: 'lead_transition_claim_invalid' };
      return { ok: true, transition: accepted };
    },
    advanceTransition: (transition) => dbModule.advanceCodingModelTransition(transition),
    cleanupStagedTarget: async ({ sessionId, stagedTarget }) => {
      const ownership = stagedTarget?.preparedLeadRoute?.ownership || null;
      if (!ownership) return true;
      return require('./session-create/lead-route-launch').revokeLeadRouteForSessionAsync(
        sessionId, ownership, leadRouteDeps || {});
    },
    recoverSource: host.recoverLeadModelSource || (async ({ sessionId, source, transition, targetStarted, targetOwner }) => {
      let session = getSession(sessionId);
      if (!session) return { ok: false, reason: 'session_not_found' };
      if (source?.launchEnvironment?.state !== 'captured') {
        return { ok: false, reason: 'source_launch_environment_unavailable' };
      }
      // The source generation is a RAW nonnegative safe integer --
      // 0 included. A missing/null/string/unsafe value is refused rather than coerced to 0.
      const sourceGeneration = source?.processGeneration;
      const sourceThreadId = String(source?.providerThreadId || '');
      const sourceContext = source?.launchContext || null;
      if (!Number.isSafeInteger(sourceGeneration) || sourceGeneration < 0 || !sourceThreadId || !sourceContext
          || sourceContext.processGeneration !== sourceGeneration
          || String(sourceContext.providerThreadId || '') !== sourceThreadId
          || !sourceContext.executablePath || !sourceContext.workingDirectory
          || !Array.isArray(sourceContext.args)
          || (source.agent === 'codex' && (!sourceContext.homeDir || !sourceContext.codexHome))) {
        return { ok: false, reason: 'source_launch_context_unavailable' };
      }
      // WHERE this source's model came from decides how it is restored. An empty
      // model_id is only legitimate for a source whose recipe recorded the explicit 'cli-default'
      // origin (nothing was ever chosen, so the original launch argv IS the model); every other empty
      // model stays today's `source_model_unknown` refusal.
      const sourceOrigin = sourceModelOrigin(source);
      if (!source?.modelId && sourceOrigin !== 'cli-default') return { ok: false, reason: 'source_model_unknown' };
      let route = source?.leadRoute || null;
      if (!route) {
        try { route = dbModule.getSessionLeadRoute(sessionId) || null; } catch { route = null; }
      }
      if (source.routeId && (!route
          || String(route.route_id || route.routeId || '') !== String(source.routeId)
          || String(route.model || '') !== String(source.modelId))) {
        return { ok: false, reason: 'source_route_unavailable' };
      }
      const launchLeadRoute = route ? {
        routeId: route.route_id || route.routeId, model: route.model,
        contextWindow: route.context_window || route.contextWindow || null,
        profileFingerprint: route.profile_fingerprint || route.profileFingerprint || null,
        factsRevision: route.facts_revision || route.factsRevision || null,
        providerThreadId: source.providerThreadId,
      } : null;
      // A 'none' source has nothing to resume, so a rollback relaunches the
      // ORIGINAL captured argv instead of forcing `--resume` on a conversation that was never written.
      // The mode is RE-READ here through the same host function, because the user may have
      // typed while the switch was in flight: the moment a transcript exists, today's `--resume`
      // path is the right one again. Any other answer -- including a thrown or non-committal one --
      // keeps that path (an unreadable store is never evidence of absence).
      let freshRelaunch = false;
      if (recipeHistoryMode(source) === 'none') {
        let modeNow = 'present';
        try { modeNow = await resolveSourceHistoryModeForSession(sessionId); }
        catch { modeNow = 'present'; } // HANDLE: a broken re-check is not proof the transcript is gone
        freshRelaunch = modeNow === 'none';
      }
      let recoveryArgs = sourceContext.args;
      if (freshRelaunch) {
        // The fresh argv is the launch args MINUS resume forms (lib/park-fresh-relaunch.js): the
        // captured startup argv names its own thread through `--session-id`, which is exactly the
        // identity this source owns, so no `--resume <thread>` is ever issued for it.
        const fresh = freshRelaunchArgs({ agentType: source.agent,
          storedTask: { cmd: sourceContext.executablePath, args: sourceContext.args },
          sessionCmd: sourceContext.executablePath, sessionId, resumeId: source.providerThreadId });
        if (!fresh) return { ok: false, reason: 'source_launch_context_unavailable' };
        recoveryArgs = fresh.args;
        // Asserted, not assumed: the fresh relaunch must hand the process the SOURCE's own thread. The
        // captured argv normally already carries it from launch; when it does not, it is added here.
        if (source.agent === 'claude') {
          const argvThread = claudeSessionIdArg(recoveryArgs);
          if (!argvThread) recoveryArgs = [...recoveryArgs, '--session-id', source.providerThreadId];
          else if (argvThread !== sourceThreadId) return { ok: false, reason: 'source_launch_context_unavailable' };
        }
      } else if (source.agent === 'codex') {
        const rebound = require('./launch-model-override').ensureCodexResumeTarget(recoveryArgs, source.providerThreadId);
        if (!rebound.ok) return { ok: false, reason: rebound.reason };
        recoveryArgs = rebound.args;
      } else if (source.agent === 'claude') {
        // The SAME normalization for a native Claude source. A captured Claude argv may select its
        // thread through `--resume` OR through an explicit `--session-id` (a fresh identity CTM
        // injected at startup), and it may still carry that launch's own initial positional prompt.
        // The existing pure normalizer produces exactly one canonical `--resume <source thread>`
        // prefix: every permission/settings operand survives, while the selector that named the
        // thread and the one-shot startup prompt do not -- so a rollback resumes the SAME
        // conversation instead of replaying the original task as a new turn.
        const rebound = require('./launch-model-override').ensureClaudeResumeTarget(recoveryArgs, source.providerThreadId);
        if (!rebound.ok) return { ok: false, reason: rebound.reason };
        recoveryArgs = rebound.args;
      }
      const selectedSourceThread = extractResumeTarget(source.agent, recoveryArgs)?.sessionId || '';
      // The fresh branch carries no resume selector AT ALL, so '' is its only acceptable answer; the
      // resume path keeps today's exact-source-thread requirement.
      if (selectedSourceThread !== (freshRelaunch ? '' : sourceThreadId)) {
        return { ok: false, reason: 'source_launch_context_unavailable' };
      }
      const restoreOptions = {
        source: 'remote-activate', clientKind: 'api',
        // A 'cli-default' source's rollback passes NO `launchModelOverride` key at all, so
        // the relaunched process lands on the CLI's own default by construction; every other source
        // keeps today's one-shot override.
        ...(sourceOrigin === 'cli-default' ? {} : { launchModelOverride: source.modelId }),
        ...(typeof source.effort === 'string' ? { launchEffortOverride: source.effort } : {}),
        launchLeadRoute,
        expectedProviderThreadId: source.providerThreadId,
        expectedSourceGeneration: source.processGeneration,
        launchArgsOverride: recoveryArgs,
        launchCmdOverride: sourceContext.executablePath,
        launchCwdOverride: sourceContext.workingDirectory,
        launchHomeDir: sourceContext.homeDir,
        launchCodexHome: sourceContext.codexHome,
        launchEnvironmentOverrides: {
          ...(sourceContext.homeDir ? { HOME: sourceContext.homeDir } : {}),
          ...(sourceContext.codexHome ? { CODEX_HOME: sourceContext.codexHome } : {}),
          ...(sourceContext.tmpDir ? { TMPDIR: sourceContext.tmpDir } : {}),
        },
      };
      if (!attachPrivateSourceRecoveryEnvironment(restoreOptions, { ctmSessionId: sessionId,
            agent: source.agent, modelId: source.modelId, providerThreadId: source.providerThreadId,
            routeId: source.routeId || null, environment: source.launchEnvironment,
            modelOrigin: sourceOrigin, freshRelaunch })) {
        return { ok: false, reason: 'source_launch_environment_unavailable' };
      }
      const currentOwner = () => {
        const currentSession = getSession(sessionId);
        const info = getSessionInfo(sessionId);
        // The SAME injected canonical runtime decides the current owner here -- never the legacy
        // getSessionInfo fallback, whose generation prefers a positive _modelProcessGeneration and
        // would otherwise report a generic launch counter for a canonical 0.
        const canonical = currentSession ? canonicalSessionOwner(currentSession) : null;
        return { currentSession, info,
          generation: canonical ? canonical.processGeneration : null,
          providerThreadId: canonical ? canonical.providerSessionId : '',
        };
      };
      const targetRecipe = transition?.target_recipe || transition?.targetRecipe || null;
      // A supplied started-target receipt must be a RAW positive generation strictly newer than the
      // source; a missing/null/string/zero value is NEVER filled in from the journal.
      const expectedAbandoned = targetStarted ? {
        processGeneration: targetOwner?.processGeneration,
        providerThreadId: String(targetOwner?.providerThreadId || targetRecipe?.providerThreadId || ''),
      } : null;
      if (expectedAbandoned && (!Number.isSafeInteger(expectedAbandoned.processGeneration)
          || expectedAbandoned.processGeneration <= sourceGeneration || !expectedAbandoned.providerThreadId)) {
        return { ok: false, reason: 'recovery_target_owner_unavailable' };
      }
      let owner = currentOwner();
      if (!owner.currentSession) return { ok: false, reason: 'session_not_found' };
      const ownsExpected = expectedAbandoned
        ? expectedAbandoned.processGeneration > 0 && expectedAbandoned.providerThreadId
          && owner.generation === expectedAbandoned.processGeneration
          && owner.providerThreadId === expectedAbandoned.providerThreadId
        : owner.generation === sourceGeneration && owner.providerThreadId === sourceThreadId;
      if (!ownsExpected) return { ok: false, reason: 'recovery_owner_changed' };
      if (!session._restoreDeferred) {
        if (!expectedAbandoned) return { ok: false, reason: 'recovery_target_owner_unavailable' };
        // Capture the EXACT live target object BEFORE the park: the placeholder the park installs may
        // only be adopted when the EXISTING deferred-restore ownership handoff proves it came from
        // this object. An unrelated same-ID/same-tuple replacement has no such private receipt.
        const parkedFrom = session;
        const parked = await parkSession(sessionId, { manual: true, relaunch: true, reason: 'model-transition-source-recovery',
          sourceGeneration: expectedAbandoned.processGeneration });
        if (!parked || (parked.ok !== true && parked.alreadyParked !== true)) {
          return { ok: false, reason: parked?.code || 'source_recovery_park_failed', protections: parked?.protections || [], retryAt: parked?.retryAt ?? null };
        }
        const placeholder = getSession(sessionId);
        if (!placeholder || placeholder._restoreDeferred !== true || placeholder.ptyProcess) {
          return { ok: false, reason: 'recovery_owner_changed_after_park' };
        }
        if (!deferredHandoffProves(placeholder, parkedFrom)) return { ok: false, reason: 'recovery_owner_changed_after_park' };
        session = placeholder;
        owner = currentOwner();
        if (!session || owner.generation !== expectedAbandoned.processGeneration
            || owner.providerThreadId !== expectedAbandoned.providerThreadId) return { ok: false, reason: 'recovery_owner_changed_after_park' };
      }
      if (!session?._restoreDeferred) return { ok: false, reason: 'source_placeholder_unavailable' };
      const started = await startDeferredRestoreSession(session, restoreOptions);
      if (!started) return { ok: false, reason: 'source_recovery_launch_failed' };
      const restored = currentOwner();
      if (!restored.info || restored.providerThreadId !== sourceThreadId
          || restored.info.modelId !== source.modelId || restored.generation <= sourceGeneration) {
        return { ok: false, reason: 'source_recovery_receipt_mismatch' };
      }
      if (source.routeId) {
        const ownership = restored.info.tokenOwnership || restored.currentSession?._leadRouteTokenOwnership || null;
        if (!ownership || ownership.processGeneration !== restored.generation
            || ownership.routeId !== source.routeId || ownership.model !== source.modelId
            || ownership.providerThreadId !== sourceThreadId
            || ownership.profileFingerprint !== restored.info.profileFingerprint
            || ownership.factsRevision !== restored.info.factsRevision) return { ok: false, reason: 'source_recovery_route_receipt_mismatch' };
        const persistedRoute = dbModule.getSessionLeadRoute(sessionId);
        if (!persistedRoute || Number(persistedRoute.process_generation ?? persistedRoute.processGeneration) !== restored.generation
            || (persistedRoute.profile_fingerprint || persistedRoute.profileFingerprint) !== ownership.profileFingerprint
            || (persistedRoute.facts_revision || persistedRoute.factsRevision) !== ownership.factsRevision) {
          return { ok: false, reason: 'source_recovery_route_persist_failed' };
        }
      }
      return { ok: true };
    }),
    commitTransition: async ({ entry, observation, routePlan, effortPlan }) => {
      if (!entry.transition) return { committed: false };
      const owner = entry.targetOwner || {};
      const transition = entry.transition;
      const targetRecipe = transition.targetRecipe || transition.target_recipe || {};
      const sessionId = String(entry.req.ctm_session_id || '');
      const targetGeneration = Number(transition.targetGeneration ?? transition.target_generation);
      const expectedThreadId = String(targetRecipe.providerThreadId || owner.providerThreadId || '');
      const expectedTransitionId = String(transition.transitionId || transition.transition_id || '');
      const capturedSession = getSession(sessionId);
      // The exact ACTUAL target identity: object, PTY adapter (or deferred placeholder), raw recipe,
      // command/deferred state and the SAME canonical runtime owner. A replacement object -- or a
      // replacement adapter/recipe with identical fields -- must not receive the token.
      const targetIdentity = capturedSession ? {
        session: capturedSession,
        adapter: capturedSession.ptyProcess ? capturedSession.ptyProcess
          : (capturedSession._restoreDeferred === true ? capturedSession : null),
        recipe: capturedSession._modelExecutionRecipe || null,
        deferred: capturedSession._restoreDeferred === true,
        cmd: String(capturedSession.cmd || ''),
        owner: canonicalSessionOwner(capturedSession),
      } : null;
      // The captured canonical owner must BE the expected TARGET tuple: an owner still at canonical 0
      // while the physical counter/info/recipe reports the target generation can never commit.
      const expectedTargetOwner = { ctmSessionId: sessionId, agentType: entry.req.agent,
        providerSessionId: expectedThreadId, processGeneration: targetGeneration };
      const targetIdentityHolds = () => {
        if (!targetIdentity) return false;
        if (!sameCoreOwner(targetIdentity.owner, expectedTargetOwner)) return false;
        const current = getSession(sessionId);
        if (!current || current !== targetIdentity.session) return false;
        const currentAdapter = current.ptyProcess ? current.ptyProcess
          : (current._restoreDeferred === true ? current : null);
        if (currentAdapter !== targetIdentity.adapter) return false;
        if ((current._modelExecutionRecipe || null) !== targetIdentity.recipe) return false;
        if ((current._restoreDeferred === true) !== targetIdentity.deferred) return false;
        if (String(current.cmd || '') !== targetIdentity.cmd) return false;
        return sameCoreOwner(canonicalSessionOwner(current), targetIdentity.owner);
      };
      const exactTargetOwner = (session, info) => {
        const recipe = info?.modelExecutionRecipe || session?._modelExecutionRecipe || null;
        const recipeThread = String(recipe?.providerThreadId || '');
        const recipeRoute = recipe?.routeId || null;
        const recipeProfile = recipe?.profileFingerprint || null;
        const recipeFacts = recipe?.factsRevision || null;
        if (!session || session !== capturedSession || !info
            || Number(session._modelProcessGeneration || session._launchPlanGeneration || 0) !== targetGeneration
            || Number(info.processGeneration) !== targetGeneration
            || String(info.providerThreadId || '') !== expectedThreadId
            || recipeThread !== expectedThreadId
            || Number(recipe.processGeneration) !== targetGeneration
            || String(recipe.transitionId || '') !== expectedTransitionId
            || recipeRoute !== (targetRecipe.routeId || null)
            || recipeProfile !== (targetRecipe.profileFingerprint || null)
            || recipeFacts !== (targetRecipe.factsRevision || null)
            || Number(owner.processGeneration) !== targetGeneration
            || String(owner.providerThreadId || '') !== expectedThreadId
            || (owner.routeId || null) !== (targetRecipe.routeId || null)
            || (owner.profileFingerprint || null) !== (targetRecipe.profileFingerprint || null)
            || (owner.factsRevision || null) !== (targetRecipe.factsRevision || null)) return false;
        if (targetRecipe.routeId) {
          const tokenOwner = info.tokenOwnership || session._leadRouteTokenOwnership || null;
          if (!tokenOwner || tokenOwner.staged !== true || tokenOwner.processGeneration !== targetGeneration
              || tokenOwner.transitionId !== expectedTransitionId || tokenOwner.providerThreadId !== expectedThreadId
              || tokenOwner.routeId !== targetRecipe.routeId || tokenOwner.model !== targetRecipe.wireModelId
              || tokenOwner.profileFingerprint !== targetRecipe.profileFingerprint
              || tokenOwner.factsRevision !== targetRecipe.factsRevision) return false;
        }
        return true;
      };
      if (!capturedSession || !targetIdentityHolds() || !exactTargetOwner(capturedSession, getSessionInfo(sessionId))) {
        return { committed: false, reason: 'target_owner_changed_before_commit' };
      }
      const route = routePlan ? {
        agent: entry.req.agent, routeId: routePlan.routeId, model: routePlan.model,
        display: routePlan.display, contextWindow: routePlan.contextWindow,
        factsRevision: owner.factsRevision || routePlan.deployment?.factsRevision || null,
      } : null;
      const input = {
        transitionId: transition.transitionId, expectedRevision: transition.revision,
        expectedGeneration: transition.sourceGeneration, targetGeneration: transition.targetGeneration,
        targetRecipeId: transition.targetRecipeId,
        completedTurnId: observation.turnId, completedThreadId: observation.providerThreadId,
        completedGeneration: observation.processGeneration, completedRouteId: observation.routeId || '',
        completedProfileFingerprint: observation.profileFingerprint || null,
        profileFingerprint: owner.profileFingerprint || null, factsRevision: owner.factsRevision || null,
        checkpoint: entry.historyPreparation?.checkpoint || null,
        ...(route ? { route, promoteStagedToken: !!routePlan.ownership } : { clearRoute: !entry.req.effort_only }),
        ...(effortPlan.action !== 'none' ? { effort: effortPlan.action === 'set' ? effortPlan.value : null, agent: entry.req.agent } : {}),
      };
      const result = await dbModule.commitCodingModelTransition(input);
      if (!result?.committed) return result || { committed: false };
      const currentSession = getSession(sessionId);
      if (!targetIdentityHolds() || !exactTargetOwner(currentSession, getSessionInfo(sessionId))) {
        recordSessionDiagnostic(sessionId, 'lead-transition-commit-projection-stale', {
          transitionId: expectedTransitionId, targetGeneration,
        });
        return { ...result, projection: { state: 'stale-target-owner' } };
      }
      if (result?.committed && routePlan?.ownership) {
        const leadRouteLaunch = require('./session-create/lead-route-launch');
        const ownership = { ...routePlan.ownership, staged: false };
        leadRouteLaunch.activateLeadRouteOwnership(entry.req.ctm_session_id, ownership);
        currentSession._leadRouteTokenOwnership = ownership;
      }
      return result;
    },
    broadcast,
    diagnostic: recordSessionDiagnostic,
  });

  // The never-prompted OpenCode 1.x switch is its own small controller (no owner tuple, no provider
  // thread, no journal). It is handed the SAME park/restore lambdas the journaled machine uses, so a
  // relaunch has one implementation. `opencodeVersion`/`listOpencodeModels` are overridable host DI in
  // the same way `listCodexModels` is (a test never spawns the real CLI).
  const opencodeLaunchModel = createOpencodeLaunchModel({
    getSessionInfo,
    getSession,
    opencodeVersion: typeof host.opencodeVersion === 'function' ? host.opencodeVersion : opencodeCli.opencodeVersion,
    listModels: typeof host.listOpencodeModels === 'function' ? host.listOpencodeModels : opencodeCli.opencodeCatalog,
    // The SAME shared pieces the journaled machine uses -- the one route resolver (which
    // logs refusals) and the one session_lead_route row reader/writer. A routed OpenCode target
    // is validated, persisted and re-adopted exactly like a Claude/Codex one; only the relaunch step
    // differs.
    resolveLeadRoute,
    getLeadRoute,
    persistLeadRoute,
    park: parkForLeadSwitch,
    restore: restoreForLeadSwitch,
    isIdle,
    broadcast,
    diagnostic: recordSessionDiagnostic,
  });

  // The DeepSeek
  // Harness live switch. dsh is an ACP child, so the switch is `session/set_config_option` on the
  // SAME child (one route) or one intentional stop + the existing restore path (another route) — no
  // park/argv machinery and no journal. Its public request shape is OpenCode's byte for byte, so the
  // picker renders both with one code path; `dshRuntime`/`dshSession` are the server's own instances.
  const dshLaunchModel = createDshLaunchModel({
    getSessionInfo,
    getSession,
    dshRuntime: host.dshRuntime,
    dshSession: host.dshSession,
    broadcast,
    diagnostic: recordSessionDiagnostic,
  });

  // Warm the spawn-free OpenCode line (package.json of the resolved binary) at boot, so the
  // synchronous launch path's peekOpencodeLine() already knows whether `--model` is safe to pass.
  if (host.warmOpencodeLine !== false) {
    void opencodeCli.opencodeLine().catch(() => { /* expected: an undetected line keeps today's launch args */ });
  }

  // One owner per agent: an OpenCode tab is answered by the launch controller, a dsh tab by the ACP
  // controller, everything else by the journaled machine, byte-for-byte unchanged.
  const isOpencodeSession = (sessionId) => {
    const info = getSessionInfo(String(sessionId || ''));
    return !!info && info.agent === 'opencode';
  };
  const isDshSession = (sessionId) => {
    const info = getSessionInfo(String(sessionId || ''));
    return !!info && info.agent === 'dsh';
  };
  const routeLeadModelCall = (name) => {
    const base = service[name].bind(service);
    return (sessionId, ...rest) => {
      if (isOpencodeSession(sessionId)) return opencodeLaunchModel[name](sessionId, ...rest);
      if (isDshSession(sessionId)) return dshLaunchModel[name](sessionId, ...rest);
      return base(sessionId, ...rest);
    };
  };
  service.request = withLeadAutoChoice(routeLeadModelCall('request'), { requestMemdaData, getSessionInfo, recordSessionDiagnostic, refusals: ROUTE_REFUSAL_MESSAGES });
  service.get = routeLeadModelCall('get');
  service.cancel = routeLeadModelCall('cancel');

  leadModelObserver.attach({
    wants: (sessionId) => service.wantsObservation(sessionId),
    observe: (sessionId, obs) => {
      const verdict = service.observe(sessionId, obs);
      // OpenCode settles from the session's own `opencode:message` observation fields; the
      // lead-model observer knows only Claude/Codex turn sources, so the controller is told directly.
      opencodeLaunchModel.notifyObservation(sessionId);
      return verdict;
    },
    observeSelection: (sessionId, obs) => service.observeSelection(sessionId, obs),
  });

  statusBus.on('verdict', (ev) => {
    if (ev && ev.sessionId && ev.status !== 'running' && ev.status !== 'stalled') {
      void service.notifyStatus(ev.sessionId);
      // A turn that just ended is when an OpenCode observation lands: settle without waiting for a poll.
      opencodeLaunchModel.notifyObservation(ev.sessionId);
    }
  });

  // The Lead tab's rows (GET /api/sessions/:id/lead-model/options): what this CLI can switch to.
  // The two configured-global readers and the Codex model lister are OPTIONAL trusted DI.
  // Production passes none and gets the real bounded readers and the real CLI lister; a test host that
  // injects them never touches the real home directory or spawns `codex`. Nothing else about this
  // factory changes.
  const leadOptions = createLeadModelOptions({
    getSessionInfo,
    loadCatalog: () => loadCatalogItems(),
    listCodexModels: typeof host.listCodexModels === 'function' ? host.listCodexModels : () => listCodexModels(),
    ...(typeof host.listOpencodeModels === 'function' ? { listOpencodeModels: host.listOpencodeModels } : {}),
    ...(typeof host.readClaudeSettings === 'function' ? { readClaudeSettings: host.readClaudeSettings } : {}),
    ...(typeof host.readCodexConfigToml === 'function' ? { readCodexConfigToml: host.readCodexConfigToml } : {}),
    // A dsh tab's in-route rows and efforts come from its live ACP child's configOptions.
    getDshConfigOptions: (id) => { const live = host.dshRuntime && host.dshRuntime.get(id); return live && Array.isArray(live.configOptions) ? live.configOptions : null; },
  });
  // Memda's registry-changed notify routes here, so the Lead tab never
  // serves a catalog that predates the change. leadOptionsForAgent: the same cached rows, session-free, for GET/PUT /api/models/lead-default.
  service.invalidateLeadOptions = () => leadOptions.invalidate(); service.leadOptionsForAgent = (agent) => leadOptions.getForAgent(agent);
  // Adds the session's stored effort so the picker can preselect it (lead-options is cached per agent,
  // the stored effort is per session, so it is merged here, not cached), plus the session's stored
  // gateway route so the picker can mark the routed row.
  //
  // This runtime owns exactly ONE whole-response retry (attempt 0 -> attempt 1) over the
  // canonical/physical capture, `leadOptions.get` and the async owner-intent read. The private
  // physical context is captured BEFORE any await and re-checked after EVERY await — including a
  // FAILED intent read, before its typed error is published — and the options answer itself must
  // still be the accepted one (`leadOptions.isCurrent`). A first supersession recaptures and redoes
  // everything once; a second is the typed refresh refusal. Nothing here retries a model action, and
  // `leadOptions.get` never retries internally.
  service.options = async (sessionId) => {
    const superseded = () => ({ status: 409, body: { ok: false, code: 'model_options_superseded',
      message: 'The session changed while its options were read. Refresh the picker.' } });
    for (let attempt = 0; ; attempt += 1) {
      // The private physical context is captured BEFORE any await and re-checked after every await.
      const capture = captureActionContext(sessionId);
      const out = await leadOptions.get(sessionId);
      if (out.status !== 200) {
        // The options cache lost its generation (config read or expensive entry): recapture and redo
        // the whole read once. An unsupported/missing session, or any other typed refusal, is
        // published verbatim — a retry never disguises it.
        if (attempt === 0 && out.status === 409 && out.body && out.body.code === 'model_options_superseded') continue;
        return out;
      }
      const stillCurrent = () => (!capture || capture.isCurrent() !== true
        || leadOptions.isCurrent(out) !== true);
      if (stillCurrent()) {
        if (attempt === 0) continue;
        return superseded();
      }
      let stored = null;
      try { stored = dbModule.getSessionLeadEffort(sessionId)?.effort || null; }
      catch (error) { recordSessionDiagnostic(sessionId, 'lead-effort-read-failed', { message: String(error && error.message || error).slice(0, 200) }); /* REPORT: picker shows the model default */ }
      let leadRoute = null;
      try {
        const row = dbModule.getSessionLeadRoute(sessionId);
        if (row) leadRoute = { route_id: row.route_id, model: row.model, display: row.display, context_window: row.context_window };
      } catch (error) { recordSessionDiagnostic(sessionId, 'lead-route-read-failed', { message: String(error && error.message || error).slice(0, 200) }); /* REPORT: picker shows no stored route */ }
      // The durable intent revision is read asynchronously through the injected owner op -- never from
      // a synchronous getter -- and a failed or corrupt read stays a typed refusal.
      const intent = await readSessionModelActionIntent({ sessionId, readModelIntent });
      // Checked AFTER the intent await and BEFORE a failed read is published: a replaced lifetime
      // must not stamp its stale owner onto a typed store error either.
      if (stillCurrent()) {
        if (attempt === 0) continue;
        return superseded();
      }
      if (!intent.ok) return { status: intent.status, body: { ok: false, code: intent.code } };
      const body = { ...out.body, stored_effort: stored, lead_route: leadRoute,
        expected_owner: capture.owner, intent_revision: intent.revision, intent: intent.intent,
        action_state: capture.owner ? 'ready' : 'owner_not_ready' };
      // ONE added field, for an OpenCode tab only. Every existing field stays exactly as
      // it is for Claude/Codex, so no client has to learn a second response shape.
      if (isOpencodeSession(sessionId)) body.opencode = await opencodeLaunchModel.sessionMode(sessionId);
      return { status: out.status, body };
    }
  };

  return service;
}

// `refusal` is exported so its own fallback contract (never an inherited
// Object.prototype member) has a direct unit test; it is the same function every route refusal uses.
module.exports = { createLeadModelSwitchRuntime, createLeadTransitionTargetPlanner, createSourceHistoryModeResolver, ROUTE_REFUSAL_MESSAGES, refusal };
