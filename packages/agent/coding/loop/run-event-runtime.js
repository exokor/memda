'use strict';

async function createRunEventRuntime({
  agentRunContext,
  deferInteractiveWait,
  emitProgress,
  events,
  llm,
  instructionSessionId,
  messages,
  middleware,
  modelId,
  opts = {},
  permissionService,
  prompt,
  promptCapabilities,
  questionManager,
  releaseRuntimeWorkerPoolLease,
  requestedTools,
  resolvedCwd,
  runtimeMode,
  sid,
  systemPrompt,
  toolRegistry,
  transcript,
  memdaRuntimeProfile,
  withExternalAbort,
  dependencies = {},
}) {
  const {
    EventSpine,
    HookPluginLoader,
    HookRegistry,
    LifecycleHookBus,
    RuntimeEventWriter,
    ToolExecutionController,
    appendPromptManifest,
    bestEffortTelemetry,
    boolFlag,
    buildCodingPromptManifest,
    buildContextSnapshot,
    createUserHooks,
    hookForwarder,
    laneProjection,
    progressProjection,
    registerPostEditMiddleware,
    shutdownPostEditMiddleware,
  } = dependencies;

  const contextSnapshot = buildContextSnapshot({
    sessionId: opts.chatSessionId || opts.session_id || sid,
    branchId: opts.branchId || '',
    forkedFromMessageId: opts.forkedFromMessageId || '',
    headMessageId: opts.currentMessageId || '',
    policy: opts.contextPolicy || 'inherit_parent_context',
    generation: opts.compactionGeneration ?? opts.contextSnapshot?.compactionGeneration ?? 0,
    messages,
    sourceRange: opts.contextSourceRange || opts.contextSnapshot?.sourceRange || null,
    modelRouteId: [llm.type || '', modelId || ''].filter(Boolean).join(':'),
  });
  opts.currentContextSnapshot = contextSnapshot;
  emitProgress({ type: 'context_snapshot', contextSnapshot });
  if (transcript?.appendPart) {
    await transcript.appendPart({
      sessionId: sid,
      cwd: resolvedCwd,
      partType: 'context_snapshot',
      data: contextSnapshot,
    });
  }

  const defaults = {
    sessionId: sid,
    agentSessionId: agentRunContext.agentSessionId || sid,
    cwd: resolvedCwd,
    provider: llm.type || '',
    model: modelId,
    actor: agentRunContext.agentKind || 'memda-coding',
  };
  const runtimeEvents = opts.runtimeEvents || new RuntimeEventWriter({ transcript, events, defaults });
  const eventSpineEnabled = opts.eventSpine !== false && boolFlag('MEMDA_CODING_EVENT_SPINE', true);
  const artifactProvenanceEnabled = boolFlag('MEMDA_ARTIFACT_PROVENANCE_V1', true);
  const eventSpine = opts.eventSpine || (eventSpineEnabled
    ? new EventSpine({ runtimeEvents, events, defaults })
    : null);
  const cleanups = [];
  if (eventSpine) {
    cleanups.push(laneProjection(eventSpine, { transcript, events }));
    cleanups.push(progressProjection(eventSpine, emitProgress));
  }
  const cleanupEventSpine = () => {
    while (cleanups.length) bestEffortTelemetry('coding.event_spine.projection_cleanup', cleanups.pop());
  };

  const promptManifest = opts.promptManifest || buildCodingPromptManifest({
    systemPrompt,
    userTask: prompt,
    provider: llm.type || '',
    model: modelId,
    runtimeMode: runtimeMode.id,
    tools: requestedTools,
    promptCapabilities,
    metadata: {
      sessionId: sid,
      agentKind: agentRunContext.agentKind,
      agentMode: agentRunContext.agentMode,
      runtimeProfile: memdaRuntimeProfile.profileId,
      persistenceProfile: memdaRuntimeProfile.persistenceProfile,
      permissionProfile: memdaRuntimeProfile.permissionProfile,
      outputContract: memdaRuntimeProfile.outputContract,
      mode: opts.mode || '',
    },
  });
  appendPromptManifest(transcript, promptManifest, {
    sessionId: sid,
    cwd: resolvedCwd,
    chatSessionId: opts.chatSessionId || '',
  });
  runtimeEvents.emit({
    type: 'prompt_built',
    payload: {
      promptManifestId: promptManifest.promptManifestId,
      stableHash: promptManifest.stableHash,
      dynamicHash: promptManifest.dynamicHash,
      stableSectionCount: promptManifest.stableSectionCount,
      dynamicSectionCount: promptManifest.dynamicSectionCount,
      tokenEstimate: promptManifest.tokenEstimate,
    },
  });

  const lifecycleHooks = opts.lifecycleHooks || new LifecycleHookBus({
    events,
    middleware,
    runtimeEvents,
    defaults,
  });
  const userHooks = opts.userHooks !== undefined
    ? opts.userHooks
    : createUserHooks({ projectRoot: resolvedCwd, cwd: resolvedCwd });
  const hookRegistryEnabled = opts.hookRegistry !== false && boolFlag('MEMDA_CODING_HOOK_REGISTRY', true);
  const hookRegistry = opts.hookRegistry || (hookRegistryEnabled ? new HookRegistry({ events }) : null);
  if (userHooks) {
    if (hookRegistry && !opts.hookRegistry) hookRegistry.useUserHooks(userHooks);
    emitProgress({
      phase: opts.mode || 'executing',
      step: -1,
      message: `User hooks active (${userHooks.hooks.length})`,
    });
  }
  const hookPluginConfig = opts.hookPluginConfig || opts.pluginHookConfig || {};
  const hookPlugins = opts.hookPlugins || hookPluginConfig.plugins || [];
  if (hookRegistry && !opts.hookRegistry && hookPlugins.length) {
    const hookLoader = opts.hookPluginLoader || new HookPluginLoader({
      projectRoot: resolvedCwd,
      config: hookPluginConfig,
      client: { events, runtimeEvents },
    });
    const loadedHooks = await withExternalAbort(hookLoader.loadInto(hookRegistry, hookPlugins));
    if (loadedHooks.length) {
      emitProgress({
        phase: opts.mode || 'executing',
        step: -1,
        message: `Plugin hooks active (${loadedHooks.length})`,
      });
    }
  }
  if (hookRegistry?.has('session_start')) {
    await withExternalAbort(hookRegistry.run('session_start', {
      sessionId: sid,
      cwd: resolvedCwd,
      mode: opts.mode || 'build',
    }));
  } else if (userHooks) {
    userHooks.runObserved('session_start', { sessionId: sid, cwd: resolvedCwd, mode: opts.mode || 'build' });
  }
  if (eventSpine && hookRegistry && hookForwarder) {
    cleanups.push(hookForwarder(eventSpine, hookRegistry));
  }

  const toolExecutionController = opts.toolExecutionController || new ToolExecutionController({
    toolRegistry,
    middleware,
    permissionService,
    questionManager,
    events,
    lifecycleHooks,
    cwd: resolvedCwd,
    projectRoot: resolvedCwd,
    sessionId: sid,
    instructionSessionId,
    provider: llm.type || '',
    model: modelId,
    mode: opts.mode || '',
    runtimeMode: runtimeMode.id,
    goal: String(prompt || ''),
    headless: Boolean(opts.headless),
    benchmark: Boolean(opts.benchmark),
    userHooks,
    hookRegistry,
    eventSpine,
    deferInteractiveWait,
    continuationResolverRegistry: opts.continuationResolverRegistry || null,
    retryRandom: typeof opts.retryRandom === 'function' ? opts.retryRandom : undefined,
  });

  const postEditMiddleware = registerPostEditMiddleware({ middleware, resolvedCwd });
  let postEditMiddlewareShutdown = false;
  const shutdownPostEditMiddlewareOnce = async () => {
    if (postEditMiddlewareShutdown) return;
    postEditMiddlewareShutdown = true;
    await shutdownPostEditMiddleware(postEditMiddleware);
  };
  const releaseResources = async () => {
    try {
      await shutdownPostEditMiddlewareOnce();
    } finally {
      try {
        cleanupEventSpine();
      } finally {
        await releaseRuntimeWorkerPoolLease();
      }
    }
  };

  return Object.freeze({
    artifactProvenanceEnabled,
    cleanupEventSpine,
    contextSnapshot,
    eventSpine,
    hookRegistry,
    lifecycleHooks,
    llmCtxRef: { current: null },
    promptManifest,
    releaseResources,
    runtimeEvents,
    shutdownPostEditMiddlewareOnce,
    toolExecutionController,
    userHooks,
  });
}

module.exports = { createRunEventRuntime };
