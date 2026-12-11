/**
 * Wire the model APIs, Memda bridge and lead-model runtime at server boot.
 * Keep the interleaved storage API registration in its original order and read
 * mutable server state through S inside deferred callbacks.
 */
function wireServerApiModelBridge({
  S, handleMemda, getMemda, sessionPayload, wsOutbound, pdbOwner, runCtm, getConversationMigrationControlDir,
  waitState, apiInstance, recordLifecycle, startDeferred, markServer,
  completeRestore, getHeadless, terminalTail,
}) {
  // The /api/models/* route cluster, moved to
  // lib/api/models.js (dispatched via the apiRouter.dispatchApi() call that
  // replaced the four inline checks inside _handleHttpRequest -- see
  // lib/api/models.js's header for the fallthrough-to-Memda-proxy hazard
  // that call guards against).
  S.modelsApi = require('./api/models');
  S.modelsApi.configure({
    handleAvailableAgentsApi: handleMemda.handleAvailableAgentsApi,
    // The per-agent enable switch's write route, beside its read (same
    // 'api' phase, same credential wall -- see lib/api/models.js's route table).
    handleAvailableAgentsEnabledApi: handleMemda.handleAvailableAgentsEnabledApi,
    handleAgentVersionsApi: handleMemda.handleAgentVersionsApi,
    handleModelsHealthApi: getMemda.handleModelsHealthApi,
    handleModelOverviewApi: getMemda.handleModelOverviewApi,
    broadcastDataChanged: sessionPayload.broadcastDataChanged,
    // A Memda registry-changed notify also drops the server-side
    // Lead-options cache. leadModelSwitch is created further below (a const in this same
    // scope), so this is a thunk, resolved at notify time — never at configure time.
    invalidateLeadModelOptions: () => S.leadModelSwitch.invalidateLeadOptions(),
    // The owner default's
    // four real deps. getSetting reads the committed core `settings` snapshot (JSON-parsed values,
    // the same reader lib/api/backup-retention.js is handed below), setSetting writes through the
    // db module (the writer lib/api/admin-settings.js uses), readJsonRequestBody is the server's own
    // JSON body reader, and leadOptionsForAgent is the session-free lead-options read — a thunk
    // because S.leadModelSwitch is created further below in this same scope, resolved at request
    // time, never at configure time.
    getSetting: (key, defaultValue) => S._controlSnapshot.getSetting(key, defaultValue),
    setSetting: (key, value) => S.dbModule.setSetting(key, value),
    leadOptionsForAgent: (agent) => S.leadModelSwitch.leadOptionsForAgent(agent),
    readJsonRequestBody: handleMemda.readJsonRequestBody,
  });
  S.modelsApi.register();
  S.memdaBridgeApi = require('./api/memda-bridge');
  S.conversationMigrationStatus = require('./conversation-storage-migration-status');
  S.subagentPickTable = require('./session-create/subagent-pick-table'); // The CTM-side owner of the proxy's lead-worker pick table (the real deps).
  S.subagentPickTable.configure({
    listLiveLeadSessions: () => [...S.sessions.values()]
      .filter((s) => s && s.agentRole !== 'worker'
        && (s.agentType === 'claude' || s.agentType === 'codex')
        && !s._exited && !s._intentionalKill)
      .map((s) => {
        const processGeneration = Number(s._modelProcessGeneration || 0);
        const recipe = require('./model-execution-recipe-metadata').modelExecutionRecipeMetadata(
          s._modelExecutionRecipe, { sessionId: s.id, processGeneration }).modelExecutionRecipe;
        if (!recipe || recipe.processGeneration !== processGeneration
            || recipe.harness !== (s.agentType === 'codex' ? 'codex-cli' : 'claude-code')) return null;
        return { id: s.id, agent: s.agentType, leadRoute: s.lead_route || null,
          processGeneration: recipe.processGeneration, harness: recipe.harness,
          providerThreadId: recipe.providerThreadId || null };
      }).filter(Boolean),
    resolveSubagentPick: (input) => require('./session-create/subagent-pick').resolveSubagentPick(input, { mirror: S.dbModule.delegatePrefMirror }),
    mirror: S.dbModule.delegatePrefMirror,
    supervisor: S.oauthProxySupervisor,
    readiness: () => require('./session-create/proxy-route-readiness').getLeadRouteReadiness(),
    recordDiagnostic: wsOutbound.recordSessionDiagnostic,
  });
  S.memdaSupervisor.onChildReady(() => require('./session-create/subagent-pick').reconcileMirrorDefaults({ mirror: S.dbModule.delegatePrefMirror, memdaClient: S.memdaClient }).finally(() => S.subagentPickTable.refreshLive()).catch(() => { /* expected: reconcileMirrorDefaults never rejects and refreshLive reports its own failures */ })); // Reconcile on the Memda ready edge, never a launch barrier
  S.memdaBridgeApi.configure({
    handleMemdaOrphansApi: handleMemda.handleMemdaOrphansApi,
    handleMemdaCanonicalRolloutApi: pdbOwner.handleMemdaCanonicalRolloutApi,
    handleLegacyPromptPurgeMigrationApi: handleMemda.handleLegacyPromptPurgeMigrationApi,
    handleMemdaConversationForkApi: handleMemda.handleMemdaConversationForkApi,
    handleMemdaPromptPurgePreflightApi: handleMemda.handleMemdaPromptPurgePreflightApi,
    handleMemdaPromptPurgeReadinessApi: handleMemda.handleMemdaPromptPurgeReadinessApi,
    handleMemdaPromptPurgeDeleteApi: handleMemda.handleMemdaPromptPurgeDeleteApi,
    handleObsoleteMemdaPromptDeleteApi: handleMemda.handleObsoleteMemdaPromptDeleteApi,
    runReadPoolOp: runCtm._runReadPoolOp,
    dbModule: S.dbModule,
    memdaHistoryRepairMetrics: S.memdaHistoryRepairMetrics,
    sendJsonResponse: handleMemda.sendJsonResponse,
    errorSink: S.errorSink,
    now: Date.now,
    getConversationMigrationControlDir,
    runCtmDbWorkerOp: runCtm._runCtmDbWorkerOp,
    getMemdaHistoryMigrationRuntime: () => S._memdaHistoryMigrationRuntime,
    buildConversationMigrationStatus: S.conversationMigrationStatus.buildConversationMigrationStatus,
    readConversationMigrationJournal: S.conversationMigrationStatus.readConversationMigrationJournal,
    memdaClient: S.memdaClient,
    memdaPort: S.MEMDA_PORT,
    getMemdaSupervisorStatus: () => S.memdaSupervisor.getStatus(),
    // Re-push the
    // model-proxy route table whenever a provider is created/updated/deleted through the
    // proxied /api/models/providers[...] path. Best-effort -- a proxy that isn't running yet
    // (the common case until a session actually needs it) rejects with ProxyAdminError, which
    // this swallows.
    // A delegate-model pref write through the proxied /api/models/delegate-prefs[...] path: every open
    // page (desktop and phone) re-reads its delegate chip instead of showing a stale cached answer.
    onDelegatePrefMutation: () => {
      waitState.broadcastToAll({ type: 'delegate-pref-changed' });
      // A delegate-pref write first rebackfills the local mirror's default rungs, then re-resolves every live lead and republishes the pick table.
      require('./session-create/subagent-pick').reconcileMirrorDefaults({ mirror: S.dbModule.delegatePrefMirror, memdaClient: S.memdaClient }).finally(() => S.subagentPickTable.refreshLive()).catch(() => { /* expected: reconcileMirrorDefaults never rejects and refreshLive reports its own failures */ });
    },
    onModelProviderMutation: () => { S.oauthProxySupervisor.pushRoutesNow().catch(() => { /* expected: best-effort route re-push -- a proxy that is not running yet must never surface as a proxied-request failure */ }); },
  });
  S.memdaBridgeApi.register();
  // Backup retention setting
  // GET/PUT /api/storage/backup-retention. `readBody`/`sendJsonResponse` are the server's own
  // helpers; the db proxy is the same public API module api-prompts.js requires.
  S.backupRetentionApi = require('./api/backup-retention');
  S.backupRetentionApi.configure({ db: require('../db-owner-client'), readBody: S.readBody, sendJsonResponse: handleMemda.sendJsonResponse, getSetting: (key, defaultValue) => S._controlSnapshot.getSetting(key, defaultValue) });
  S.backupRetentionApi.register();
  // Stale-wait POST /api/sessions/:id/wait-clear, the audited operator escape hatch for a
  // latched server-side approval wait. Clears only through the existing single clearer; state is
  // read lazily at request time (S._hookApprovalPark / S.idleNotifyState are boot-owned).
  require('./api/session-wait-clear').configure({
    getSession: (id) => S.getSession(id), readJsonRequestBody: handleMemda.readJsonRequestBody, sendJsonResponse: handleMemda.sendJsonResponse,
    isServerWaitingForInput: completeRestore._isServerWaitingForInput, waitingReasonForSession: markServer._standupWaitingReason,
    isBlockingWaitingReason: markServer._standupIsBlockingWaitingReason, hookApprovalPark: { has: (id) => !!S._hookApprovalPark?.has(id) },
    waitStateGet: waitState._waitStateGet, clearWaitCard: waitState._clearWaitCard, clearServerWaitingForInput: completeRestore._clearServerWaitingForInput,
    idleNotifyState: { get: (id) => S.idleNotifyState.get(id) }, recordSessionDiagnostic: wsOutbound.recordSessionDiagnostic, log: (line) => console.log(line),
  }).register();
  // POST
  // /api/programs/lead-policy/cell-moves — Memda's daily routing fold POSTs the whole fold's cell
  // moves; CTM fans each one out as ONE info-only `lead_policy.cell_move` program event to the EM of
  // every program whose ledger holds a row for that (pair_key, cell). `mutate` is the SAME owner surface
  // the report door writes through (lib/program/events-wiring.js#programStoreMutate — one writer, never a
  // second store); the program db read handle is resolved lazily at request time. The runtime bearer is
  // proved IN the handler (lib/api/outcome-facts.js's class), so the route carries no auth-rules row.
  require('./api/lead-policy-cell-moves').configure({
    getCoreDb: () => (typeof S.dbModule.dbFor === 'function' ? S.dbModule.dbFor('programs') : S.dbModule.getDomainDb('core')),
    // The `if (...) return ...;` form — not a ternary — is what
    // tests-integration/main-write-owner-migration.test.js's disposition predicate accepts for an
    // owner-mutation call site: a `?` branch only LOOKS hand-off-safe and stays flagged.
    mutate: (op, args) => {
      if (typeof S.dbModule.programStoreMutate === 'function') return S.dbModule.programStoreMutate(op, args);
      return S.dbModule.runDbOwnerMutationAction('programStoreMutate', [op, args]);
    },
    readJsonRequestBody: handleMemda.readJsonRequestBody,
    sendJsonResponse: handleMemda.sendJsonResponse,
    now: () => Date.now(),
  }).register();

  // The /api/sessions/*, /api/session/*
  // /api/recent-sessions, /api/smart-routing/*, /api/best-of/*, and
  // /api/agent-sessions/* cluster, moved to lib/api/sessions.js -- see that
  // module's header for the three routes (integrity, integrity/fix,
  // relink-audit, repoint) whose FULL body moved rather than dispatching to a
  // server.js function.
  // Lead-model switch: all logic in
  // lib/lead-model-switch*.js; this is only the dependency injection.
  // The target planner keeps this file's callable name while its body lives in the module beside
  // createLeadModelSwitchRuntime; every dependency it reads is injected explicitly here (no name
  // lookup, no lazily resolved global), and the factory itself does nothing until the returned
  // function is invoked.
  { const __split_t = require('./session-model-action-preconditions'); S.matchesSessionModelParkPrecondition = __split_t.matchesSessionModelParkPrecondition; }
  S._prepareLeadTransitionTargetPlan = require('./lead-model-switch-runtime').createLeadTransitionTargetPlanner({
    getSession: S.getSession, detectAgentType: S.detectAgentType, extractResumeTarget: S.extractResumeTarget,
    codingSessionGenerationRuntime: S._codingSessionGenerationRuntime,
    runReadPoolOp: runCtm._runReadPoolOp, dbModule: S.dbModule,
    cacheSessionOwnershipProjection: apiInstance._cacheSessionOwnershipProjection,
    sessionMcpProfileSetting: wsOutbound._sessionMcpProfileSetting,
    launchPlanWarmInputs: pdbOwner._launchPlanWarmInputs,
    coordinator: S._launchPlanCoordinator,
    noteLaunchPlanReadinessGeneration: pdbOwner._noteLaunchPlanReadinessGeneration,
    serverConfig: S.serverConfig, codexPaths: S.codexPaths,
    agentCliCacheFile: S.AGENT_CLI_CACHE_FILE, memdaPort: S.MEMDA_PORT,
    sessionTranscriptTrashRoot: S.SESSION_TRANSCRIPT_TRASH_ROOT,
    modelStateRuntime: S._codingSessionModelRuntime,
  });

  S.leadModelSwitch = require('./lead-model-switch-runtime').createLeadModelSwitchRuntime({
    getSession: S.getSession, detectAgentType: S.detectAgentType, lifecycleResumeTarget: recordLifecycle._lifecycleResumeTarget, extractResumeTarget: S.extractResumeTarget,
    parkSession: S.sessionPark.parkSession, startDeferredRestoreSession: startDeferred._startDeferredRestoreSession,
    liveStatusForSession: markServer._standupLiveStatusForSession, isWaitingForInput: completeRestore._isServerWaitingForInput,
    isBlockingWaitingForInput: markServer._restartGuardBlocksWaitingForInput, waitingReasonForSession: markServer._standupWaitingReason,
    providerActivelyGenerating: waitState._providerActivelyGenerating, getHeadlessViewportRead: getHeadless._getHeadlessViewportRead, stripAnsi: terminalTail.stripAnsi,
    broadcast: waitState.broadcastToAll, statusBus: S.statusHooks._bus, recordSessionDiagnostic: wsOutbound.recordSessionDiagnostic, requestMemdaData: getMemda.requestMemdaData, dbModule: S.dbModule,
    prepareTargetPlan: S._prepareLeadTransitionTargetPlan,
    // The two inputs the source history-mode resolver composes (lib/lead-model-switch-runtime.js
    // createSourceHistoryModeResolver) -- the SAME transcript preparation and off-thread resume ladder
    // park uses below, so the switch and park can never disagree about a source's history.
    prepareLifecycleTranscript: S.sessionPark._prepareLifecycleTranscript,
    resolveSourceRung: (input) => require('./resume-from-store-client').resolveResumeRungOffThread({ ...input, dbPath: S.dbModule.getDbPath(), trashRoot: S.SESSION_TRANSCRIPT_TRASH_ROOT }),
    prepareLeadProfile: require('./harness-model-profile').prepareHarnessModelProfile,
    getDataDir: require('./data-dir').getDataDir,
    runReadPoolOp: (op, payload, options) => runCtm._runReadPoolOp(op, payload, options),
    homeDir: (session) => session?._launchEnvOverrides?.HOME || S.serverConfig.HOME,
    codexHome: (session) => session?._launchEnvOverrides?.CODEX_HOME || S.codexPaths.codexHome(),
    proxyPort: S.oauthProxySupervisor.DEFAULT_PORT,
    modelStateRuntime: S._codingSessionModelRuntime, dshRuntime: S.dshRuntime, dshSession: S.dshSession,
    requestOwner: (op, payload) => runCtm._runCtmDbWorkerOp(op, payload),
  });
}

module.exports = { wireServerApiModelBridge };
