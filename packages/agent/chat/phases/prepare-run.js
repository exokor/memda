'use strict';

// Extracted from chat.js: one bounded phase with explicit value/state inputs.
async function prepareChatRunPhase(ctx) {
  const promptStart = Date.now();
  let promptCapabilityContextBlock = '';
  let requestedSkillEvents = [];
  let hasExplicitRequestedSkill = false;
  let workflowSuggestion = null;
  try {
    const promptCapabilities = await ctx._resolveChatPromptCapabilities(ctx.message, ctx.effectiveCwd, { ...ctx.opts, workflowIntent: ctx.intent });
    const missingSkills = ctx._missingRequestedSkills(promptCapabilities.resolution);
    const missingSkillReply = ctx._formatMissingSkillReply(missingSkills);
    if (missingSkillReply) {
      return { earlyResult: await ctx.returnSystemReply(missingSkillReply, {
        provider: 'skill-router',
        model: 'system',
        reason: 'skill_not_found',
      }) };
    }
    if (promptCapabilities.context) promptCapabilityContextBlock = '\n\n' + promptCapabilities.context;
    requestedSkillEvents = ctx._requestedSkillProgressEvents(promptCapabilities.resolution);
    hasExplicitRequestedSkill = (promptCapabilities.resolution?.skills || [])
      .some(skill => skill && (skill.prefix || skill.requestedName));
    const match = promptCapabilities.workflowMatch;
    const launchDecision = match?.matched
      ? await ctx.readApi('resolveWorkflowLaunchDecision', { match })
      : 'none';
    const autoEnter = launchDecision === 'auto'
      && match.workflow?.id !== 'wf_release-deploy'
      && ctx.effectiveCwd;
    if (autoEnter) {
      const started = await require('../../routing/workflow-runtime').runtimeFor().start(match.workflow.id, ctx.message, {
        sessionId: ctx.sessionId,
        trigger: 'auto',
        matchSource: match.source,
        matchConfidence: match.confidence,
        cwd: ctx.effectiveCwd,
        sessionPin: ctx.opts.sessionPin || null,
        pinConsent: ctx.opts.workflowPinConsent || '',
        deliveryRunner: ctx.opts.workflowDeliveryRunner || 'codex',
      });
      const workflowRun = {
        ...started,
        workflowId: match.workflow.id,
        workflowName: match.workflow.name,
        confidence: match.confidence,
        source: match.source,
      };
      const systemReply = await ctx.returnSystemReply(
        `Started ${match.workflow.name}. The workflow card will show each step, model, approval, and delivery state.`,
        {
          provider: 'workflow-router',
          model: 'system',
          reason: 'workflow_started',
          parts: [{
            part_type: 'workflow_run',
            status: 'running',
            title: match.workflow.name,
            summary: `Matched at ${Math.round(match.confidence * 100)}% confidence`,
            data: workflowRun,
            model_projection: `Workflow ${match.workflow.name} started as run ${started.runId}.`,
          }],
        },
      );
      return { earlyResult: { ...systemReply, workflowRun } };
    }
    if (launchDecision === 'suggest' && ctx.effectiveCwd) {
      const { randomUUID } = require('node:crypto');
      workflowSuggestion = {
        workflowId: match.workflow.id,
        workflowName: match.workflow.name,
        confidence: match.confidence,
        source: match.source,
        prompt: ctx.message,
        cwd: ctx.effectiveCwd,
        sessionId: ctx.sessionId,
        decisionId: randomUUID(),
      };
    }
  } catch (err) {
    console.warn('[chat] Prompt capability resolution failed:', err.message);
    return { earlyResult: await ctx.returnSystemReply(ctx._formatSkillResolutionFailureReply(err), {
      provider: 'skill-router',
      model: 'system',
      reason: 'skill_resolution_failed',
    }) };
  }

  const runtimeFrameContextMessages = await (async () => {
    const override = Array.isArray(ctx.opts.contextMessages) && ctx.opts.contextMessages.length
      ? ctx.normalizeContextMessagesForChat(ctx.opts.contextMessages, ctx.message, {
        parentUuid: ctx.opts.parentUuid || null,
        currentMessageId: ctx.opts.clientMessageId || null,
        contextTokenBudget: ctx.opts.contextTokenBudget,
      })
      : [];
    if (override.length > 0) return override;
    try {
      const recentChat = await ctx.readBrain('listChatMessages', [{ session_id: ctx.sessionId }]);
      return ctx.normalizeContextMessagesForChat(
        recentChat.map(ctx.rowToChatMessage),
        ctx.message,
        {
          parentUuid: ctx.opts.parentUuid || null,
          currentMessageId: ctx.opts.clientMessageId || null,
          contextTokenBudget: ctx.opts.contextTokenBudget,
        },
      );
    } catch {
      return ctx.normalizeContextMessagesForChat([], ctx.message);
    }
  })();
  let artifactContext = ctx.buildArtifactContext({
    messages: runtimeFrameContextMessages,
    currentMessage: ctx.message,
  });
  const conversationRuntime = ctx.buildConversationRuntime({
    messages: runtimeFrameContextMessages,
    currentMessage: ctx.message,
    previousFrame: null,
    channel: ctx.channel,
    cwd: ctx.effectiveCwd || ctx.opts.cwd || process.cwd(),
    taskType: ctx.opts.taskType || 'chat',
  });
  const conversationFrameContextBlock = ctx.buildConversationFramePrompt(conversationRuntime.frame);
  if (conversationFrameContextBlock) {
    ctx.recordSessionFrame(conversationRuntime.frame, {
      reason: 'turn_start',
      validators: conversationRuntime.validators,
    });
  }

  let currentLocationSummary = null;
  if (ctx.shouldUseLocationForMessage(ctx.routingMessage, ctx.queryTopics)) {
    currentLocationSummary = await ctx.resolveLocationForMessage(ctx.opts.locationRequest || ctx.opts.req || null, {
      getCurrentLocation: () => ctx.readBrain('getCurrentLocation'),
      setCurrentLocation: (value) => ctx.writeBrain('setCurrentLocation', [value]),
    }, ctx.routingMessage, {
      topics: ctx.queryTopics,
      context: ctx.opts.context,
      allowNetworkLocationInference: ctx.opts.allowNetworkLocationInference === true,
      timeoutMs: ctx.opts.locationInferenceTimeoutMs || 2500,
      log: ctx.opts.logLocationInference !== false,
    });
  }

  if (ctx.isCurrentLocationQuestion(ctx.routingMessage, ctx.queryTopics)) {
    const locationPart = ctx._runtimeLocationPart(currentLocationSummary, { title: 'Current location signal' });
    return { earlyResult: await ctx.returnSystemReply(
      currentLocationSummary?.fresh
        ? ctx._formatCurrentLocationReply(currentLocationSummary, ctx.routingMessage)
        : ctx._formatMissingCurrentLocationReply(ctx.routingMessage),
      {
        provider: 'memda',
        model: 'system',
        reason: currentLocationSummary?.fresh ? 'current_location' : 'current_location_unavailable',
        persistMemory: false,
        parts: [locationPart],
      },
    ) };
  }

  if (ctx.isWeatherQuestion(ctx.routingMessage, ctx.queryTopics)
      && !ctx._hasExplicitWeatherLocation(ctx.routingMessage)
      && ctx.hasUsableRuntimeWeatherLocation(currentLocationSummary)
      && !hasExplicitRequestedSkill) {
    try {
      ctx.onProgress({
        type: 'tool_call',
        tool: 'weather_lookup',
        summary: `Checking weather with ${ctx._locationSourceLabel(currentLocationSummary.source)}...`,
      });
      const runtimeWeather = await ctx.answerWeatherFromRuntimeLocation(currentLocationSummary, ctx.routingMessage, {
        timeoutMs: ctx.opts.weatherLookupTimeoutMs || 5000,
        fetch: ctx.opts.weatherFetch || ctx.opts.fetch,
      });
      ctx.onProgress({
        type: 'tool_done',
        tool: 'weather_lookup',
        summary: 'Weather lookup complete.',
      });
      return { earlyResult: await ctx.returnSystemReply(runtimeWeather.reply, {
        provider: 'memda',
        model: 'weather-runtime',
        reason: 'runtime_weather',
        persistMemory: false,
        parts: [
          ctx._runtimeLocationPart(currentLocationSummary, { title: 'Current location signal' }),
          ctx._weatherToolCallPart(currentLocationSummary),
          ctx._weatherToolResultPart(runtimeWeather.weather),
        ],
      }) };
    } catch (err) {
      console.warn('[chat] Runtime weather lookup failed:', err.message);
      ctx.onProgress({
        type: 'tool_done',
        tool: 'weather_lookup',
        summary: `Weather lookup failed: ${err.message}`,
      });
      return { earlyResult: await ctx.returnSystemReply(ctx._formatWeatherRuntimeFailureReply(err, currentLocationSummary, ctx.routingMessage), {
        provider: 'memda',
        model: 'weather-runtime',
        reason: 'runtime_weather_failed',
        persistMemory: false,
        parts: [
          ctx._runtimeLocationPart(currentLocationSummary, { title: 'Current location signal' }),
          {
            part_type: 'tool_result',
            tool_name: 'weather_lookup',
            status: 'error',
            title: 'Weather lookup failed',
            summary: err?.message || 'Weather lookup failed',
            content: err?.message || '',
            data: { provider: 'open-meteo', error: err?.message || String(err || 'unknown error') },
            model_projection: `weather_lookup failed: ${err?.message || String(err || 'unknown error')}`,
          },
        ],
      }) };
    }
  }

  // Review channel: build a focused code review system prompt
  let reviewContextBlock = '';
  if (ctx.channel === 'review' && ctx.opts.context) {
    const reviewContext = ctx.opts.context;
    reviewContextBlock = '\n\n## Code Review Context\n';
    if (reviewContext.projectPath) reviewContextBlock += `Project: ${reviewContext.projectPath}\n`;
    if (reviewContext.branch) reviewContextBlock += `Branch: ${reviewContext.branch}\n`;
    if (reviewContext.changedFiles) reviewContextBlock += `Changed files: ${reviewContext.changedFiles}\n`;
    if (reviewContext.diffSummary) reviewContextBlock += `Diff summary:\n${reviewContext.diffSummary}\n`;
    if (reviewContext.transcript) reviewContextBlock += `\nRecent session activity:\n${reviewContext.transcript}\n`;
    reviewContextBlock += '\nYou are reviewing code changes. Use read_project_file and search_project tools to browse the codebase. Be specific about file paths and line numbers in your responses.';
  }
  let codeReviewContextBlock = '';
  const codeReviewRequested = ctx.isCodeReviewRequest(ctx.message);
  if (codeReviewRequested && ctx.effectiveCwd) {
    const gitContextStart = Date.now();
    try {
      codeReviewContextBlock = '\n\n' + await ctx.buildCodeReviewContextBlock({
        message: ctx.message,
        cwd: ctx.effectiveCwd,
      });
    } catch (err) {
      codeReviewContextBlock = '\n\n## Code Review Workspace Snapshot\n' +
        `Requested cwd: ${ctx.effectiveCwd}\n` +
        `Git context error: ${err.message}\n\n` +
        'Instruction: report that git context could not be gathered instead of pretending to inspect the diff.';
    } finally {
      ctx.timings.gitContextMs = Date.now() - gitContextStart;
    }
  }

  let workspaceContextBlock = '';
  if (ctx.effectiveCwd) {
    workspaceContextBlock = '\n\n## Current Workspace\n'
      + `Working directory: ${ctx.effectiveCwd}\n`
      + 'When the user refers to this project, current project, codebase, repo, or asks to study/review/summarize code without a path, treat that as this working directory. Do not ask for a project path first; explore it with glob, search_files, grep_files, read_file, read_project_file, or search_project. Ask for a path only if this directory is unavailable or the user explicitly asks for a different project.';
  }

  const currentLocationContext = currentLocationSummary?.fresh ? currentLocationSummary : null;

  if (ctx.providerAvailability.getConfiguredProviders().length > 0 && !ctx.providerAvailability.isAnyProviderAvailable()) {
    const unavailableErr = ctx.unavailableProviderError(ctx.providerAvailability.getConfiguredProviders(), {
      provider: ctx.opts.provider || ctx.getDefaultProviderType(),
      model: ctx.opts.model || null,
    });
    await ctx.writeBrain('recordProviderFailureAlert', [unavailableErr.providerError]);
    throw unavailableErr;
  }
  const systemPromptEnvelope = await ctx.readApi('chatContextEnvelope', {
    message: ctx.message,
    channel: ctx.channel,
    options: {
      sessionId: ctx.sessionId,
      sessionSummary: ctx.existingSession?.summary || null,
      intent: ctx.intent,
      topics: ctx.queryTopics,
      currentLocation: currentLocationContext,
    },
  }, { timeoutMs: 20_000 });
  // The envelope is built in a read-only worker; the recall log is written from here, via the brain owner.
  ctx.runState.injectedKnowledge = Array.isArray(systemPromptEnvelope.knowledge) ? systemPromptEnvelope.knowledge : [];
  // Carry the prompt's provenance into the turn's source list. The tool
  // half is appended below as tool results come back.
  ctx.runState.contextSources = Array.isArray(systemPromptEnvelope.sources)
    ? systemPromptEnvelope.sources.map((s) => ({ ...s }))
    : [];
  // One dedupe/cap authority for both halves of the source list: the prompt
  // entries above seed it, tool results append through this closure (threaded
  // into the execute-tool ctx below as `recordContextSource`).
  {
    const { createSourceRecorder } = require('../../context/context-builder');
    const recorder = createSourceRecorder();
    for (const source of ctx.runState.contextSources) recorder.record(source.type, source.id, source.label, source.via);
    ctx.recordContextSource = (type, id, label, via) => {
      recorder.record(type, id, label, via);
      ctx.runState.contextSources = recorder.list();
    };
  }
  if (ctx.runState.injectedKnowledge.length) await _recordChatKnowledgeRecall(ctx);
  const baseSystemPrompt = systemPromptEnvelope.text + conversationFrameContextBlock + reviewContextBlock + codeReviewContextBlock + workspaceContextBlock + promptCapabilityContextBlock;
  // Hygiene: the loops/*.directives.md opt-in override is deleted — 0
  // .directives.md files ever existed, so
  // augmentSystemPrompt() was always a no-op passthrough here.
  const augmentedSystemPrompt = baseSystemPrompt;
  const memdaCodingScopeReminder = ctx.memdaCodingMode
    ? '\n\n## Memda Coding Scope Reminder\nMatch the phase the user asked for. If the user asks to design, plan, analyze, review, or discuss without asking for changes, deliver that artifact and stop. If the user combines review/analyze/design with improve, polish, enhance, upgrade, fix, build, implement, refactor, code, edit, update, or change, then actually perform the requested change or start the coding agent; do not stop at a review-only answer.'
    : '';
  const codingConversationContinuationBlock = ctx.codingConversationContinuation
    ? '\n\n## Coding Conversation Continuation\nThis is a read-only follow-up inside an existing Memda coding session. Do not start a new coding task and do not claim code changes are required. Use the available context and memory tools only if needed, then produce the updated summary now.'
    : '';
  const artifactEditContractBlock = artifactContext
    ? '\n\n' + ctx.buildArtifactInstruction(artifactContext)
    : '';
  const finalLanguageReminder = ctx.buildResponseLanguagePolicy({
    heading: '## Final Response Language Reminder',
    userMessage: ctx.message,
  });
  const systemPrompt = `${augmentedSystemPrompt}${memdaCodingScopeReminder}${codingConversationContinuationBlock}${artifactEditContractBlock}\n\n${finalLanguageReminder}`;
  const cacheStableSystem = systemPrompt.startsWith(systemPromptEnvelope.stable)
    ? systemPromptEnvelope.stable
    : '';
  ctx.timings.promptBuildMs = Date.now() - promptStart;

  // Expire old sessions occasionally (at most once per hour)
  try {
    if (!ctx.chat._lastExpiry || Date.now() - ctx.chat._lastExpiry > 3600000) {
      const expired = await ctx.writeBrain('expireSessions', [24]);
      if (expired > 0) console.log(`[chat] Expired ${expired} old sessions`);
      ctx.chat._lastExpiry = Date.now();
    }
  } catch (expErr) {
    console.error('[chat] Session expiry check failed:', expErr.message);
  }

  // Use injected provider (for testing), explicit override, or default from env
  const defaultProviderType = ctx.getDefaultProviderType();
  const targetProviderType = ctx.opts.provider || ctx.selectedRoute.provider || defaultProviderType;
  ctx.runState.provider = ctx._clientOverride || null;
  if (!ctx.runState.provider) {
    const routeConfig = ctx.selectedRoute.providerConfig || {};
    const suppliedProviderConfig = { ...routeConfig, ...(ctx.opts.providerConfig || {}) };
    const hasSpecificConfig = !!(
      suppliedProviderConfig.apiKey
      || suppliedProviderConfig.baseUrl
      || suppliedProviderConfig.customHeaders
      || suppliedProviderConfig.authMode
      || suppliedProviderConfig.refreshToken
    );
    if (ctx.opts.providerFactory || targetProviderType !== defaultProviderType || ctx.opts.provider || hasSpecificConfig) {
      const providerConfig = ctx.getProviderRuntimeConfig(targetProviderType, suppliedProviderConfig);
      ctx.runState.provider = ctx._createChatProvider(targetProviderType, providerConfig, ctx.opts);
    } else {
      ctx.runState.provider = ctx.getDefaultClient();
    }
  }
  ctx.runState.provider = ctx.withStablePromptCacheSession(ctx.withProviderMessageGuard(ctx.runState.provider), ctx.sessionId, cacheStableSystem);

  // Engine swap: if using ollama and user prefers MLX, transparently switch
  if (!ctx._clientOverride && (ctx.runState.provider.type === 'ollama' || ctx.opts.provider === 'ollama')) {
    try {
      const localEngine = (await ctx.readApi('brainMetadata', { keys: ['local_engine'] })).local_engine;
      if (localEngine === 'mlx') {
        ctx.runState.provider = ctx._createChatProvider('mlx', {}, ctx.opts);
        ctx.runState.provider = ctx.withStablePromptCacheSession(ctx.withProviderMessageGuard(ctx.runState.provider), ctx.sessionId, cacheStableSystem);
      }
    } catch (e) {
      console.warn('[chat] MLX engine swap failed, staying on Ollama:', e.message);
    }
  }

  ctx.runState.selectedModel = ctx.resolveCompatibleModel(ctx.runState.selectedModel || ctx.getDefaultModelForProvider(targetProviderType), ctx.runState.provider.type || targetProviderType);
  // Resolve both the window AND its provenance (route override / model-
  // facts / floor) once here — every phase downstream reads ctx.chatContextWindow
  // and ctx.chatContextWindowSource off this same resolution.
  const { tokens: chatContextWindow, source: chatContextWindowSource } = ctx.resolveContextWindowWithSource(ctx.runState.provider, {
    ...ctx.opts,
    model: ctx.runState.selectedModel,
    provider: ctx.runState.provider.type || targetProviderType,
  });
  {
    const fallbackRetry = Number.isFinite(Number(ctx.opts._fallbackRetry)) ? Number(ctx.opts._fallbackRetry) : 0;
    ctx.emitActiveModelProgress({
      provider: ctx.runState.provider.type || targetProviderType,
      model: ctx.runState.selectedModel,
      providerId: ctx.selectedRoute.providerId || null,
      registryId: ctx.selectedRoute.registryId || null,
      routeLabel: ctx.selectedRoute.routeLabel || null,
      reason: fallbackRetry > 0 ? 'fallback' : (ctx.opts._reason || (ctx.opts.model ? 'pinned' : 'auto_tier')),
      fallback: fallbackRetry > 0,
      attempt: fallbackRetry + 1,
    });
  }
  const primaryProviderErrorContext = (providerType, model) => {
    const resolvedProvider = providerType || targetProviderType || ctx.getDefaultProviderType();
    const resolvedModel = model || ctx.runState.selectedModel;
    const routeApplies = ctx.selectedRoute
      && (!ctx.selectedRoute.provider || ctx.selectedRoute.provider === resolvedProvider)
      && (!ctx.selectedRoute.model || ctx.selectedRoute.model === resolvedModel);
    return {
      provider: resolvedProvider,
      model: resolvedModel,
      providerId: routeApplies ? (ctx.selectedRoute.providerId || null) : null,
      registryId: routeApplies ? (ctx.selectedRoute.registryId || null) : null,
      routeLabel: routeApplies ? (ctx.selectedRoute.routeLabel || null) : null,
    };
  };

  const codeReviewFastPath = codeReviewRequested
    && ctx.isUsableCodeReviewSnapshot(codeReviewContextBlock)
    && ctx.opts.codeReviewMode !== 'deep';
  const resolveCurrentReasoningOptions = (currentProvider, currentModel) => ctx.resolveReasoningOptions({
    opts: ctx.opts,
    provider: currentProvider,
    model: currentModel,
    codeReviewFastPath,
    memdaCodingMode: ctx.memdaCodingMode,
  });
  const reasoningOptions = resolveCurrentReasoningOptions(ctx.runState.provider, ctx.runState.selectedModel);
  if (codeReviewFastPath) ctx.timings.codeReviewMode = 'fast_snapshot';
  if (reasoningOptions.thinking || reasoningOptions.reasoningEffort) {
    ctx.timings.reasoning = {
      thinking: reasoningOptions.thinking || null,
      reasoningEffort: reasoningOptions.reasoningEffort || null,
    };
  }

  // Per-turn abort controller. Each API call is capped by the remaining
  // per-message budget, with a 2-minute ceiling for long-running intents.
  ctx.runState.controller = new AbortController();
  ctx.runState.timeout = null;
  ctx.runState.messageDeadline = null;
  // Unified with coding mode: chat turns may include tool-result synthesis on
  // slow local providers (e.g. Ollama small models), so use the full coding
  // per-turn ceiling everywhere.
  const MAX_TURN_TIMEOUT_MS = 600000;
  const MIN_TURN_TIMEOUT_MS = 50;
  function resolveTurnTimeoutMs(requestedMs) {
    if (Number.isFinite(requestedMs)) {
      return Math.max(MIN_TURN_TIMEOUT_MS, Math.min(MAX_TURN_TIMEOUT_MS, requestedMs));
    }
    if (!ctx.runState.messageDeadline) return MAX_TURN_TIMEOUT_MS;
    return Math.max(
      MIN_TURN_TIMEOUT_MS,
      Math.min(MAX_TURN_TIMEOUT_MS, ctx.runState.messageDeadline - Date.now()),
    );
  }
  function resetTurnTimeout(requestedMs) {
    if (ctx.runState.timeout) clearTimeout(ctx.runState.timeout);
    ctx.runState.controller = new AbortController();
    if (ctx.opts.abortSignal?.aborted) ctx.runState.controller.abort();
    else if (ctx.opts.abortSignal) {
      ctx.opts.abortSignal.addEventListener('abort', () => ctx.runState.controller.abort(), { once: true });
    }
    ctx.runState.timeout = setTimeout(() => ctx.runState.controller.abort(), resolveTurnTimeoutMs(requestedMs));
  }
  function providerSignalForStep(stepSignal) {
    if (!stepSignal) return ctx.runState.controller.signal;
    if (stepSignal.aborted) return stepSignal;
    if (ctx.runState.controller.signal.aborted) return ctx.runState.controller.signal;
    if (typeof ctx.AbortSignal !== 'undefined' && typeof ctx.AbortSignal.any === 'function') {
      return ctx.AbortSignal.any([stepSignal, ctx.runState.controller.signal]);
    }
    const combined = new AbortController();
    stepSignal.addEventListener('abort', () => combined.abort(stepSignal.reason), { once: true });
    ctx.runState.controller.signal.addEventListener('abort', () => combined.abort(ctx.runState.controller.signal.reason), { once: true });
    return combined.signal;
  }

  // Define internal tools MEMDA can use during chat
  const chatTools = [
    {
      name: 'think',
      description: 'Internal reasoning scratchpad. Use this BEFORE every substantive response to analyze evidence, challenge assumptions, consider counterarguments, and build a nuanced take. The user will NOT see this output — it is purely for your reasoning process. Think like a thoughtful advisor, not a search engine.',
      input_schema: {
        type: 'object',
        properties: {
          reasoning: {
            type: 'string',
            description: 'Your internal analysis: What does the evidence show? What are the counterarguments? What nuance am I missing? Is my conclusion actually supported?'
          }
        },
        required: ['reasoning']
      },
    },
    {
      name: 'list_skills',
      description: 'List available Memda skills with short descriptions. Use before load_skill when you need a workflow or skill instructions.',
      input_schema: { type: 'object', properties: { query: { type: 'string' }, limit: { type: 'number', default: 40 } } },
    },
    {
      name: 'load_skill',
      description: 'Load one Memda skill\'s instructions and metadata without executing it.',
      input_schema: { type: 'object', properties: { name: { type: 'string' }, max_bytes: { type: 'number', default: 60000 } }, required: ['name'] },
    },
    {
      name: 'read_skill_file',
      description: 'Read a referenced file from a loaded Memda skill directory, such as references/*.md.',
      input_schema: { type: 'object', properties: { name: { type: 'string' }, path: { type: 'string' }, max_bytes: { type: 'number', default: 60000 } }, required: ['name', 'path'] },
    },
    {
      name: 'run_skill',
      description: 'Run one Memda skill to fetch data or perform an action. Use list_skills/load_skill first when choosing or interpreting a skill.',
      input_schema: { type: 'object', properties: { skill_name: { type: 'string', description: 'Name of the skill to run' } }, required: ['skill_name'] },
    },
    {
      name: 'ctm_context',
      description: 'Authoritative CTM operational/session-memory lookup for CTM primary, mobile phone URL, /m/, Dev Tunnel, Tailscale, and "CTM session memory" questions. Use this before generic memories for CTM remote-access answers.',
      input_schema: {
        type: 'object',
        properties: {
          query: { type: 'string', description: 'The CTM/mobile/session-memory question to resolve. Defaults to the user message.' },
          limit: { type: 'number', default: 5 },
          force: { type: 'boolean', default: true },
        },
      },
    },
    {
      name: 'ctm_remote_access_status',
      description: 'Read current CTM setup/network status and return active phone URLs and tunnel state. Use for "what URL should my phone use?"',
      input_schema: { type: 'object', properties: {} },
    },
    {
      name: 'ctm_session_search',
      description: 'Search cached CTM coding-session messages. Use for questions that explicitly ask for CTM session memory, prior coding sessions, or remembered CTM operational fixes.',
      input_schema: {
        type: 'object',
        properties: {
          query: { type: 'string', description: 'Search query' },
          limit: { type: 'number', default: 5 },
        },
        required: ['query'],
      },
    },
    {
      name: 'search_memories',
      description: 'Hybrid search (BM25 + semantic vectors) across private/user memory. Use before public web search for remembered context, prior discussions, decisions, preferences, people, projects, tools, or Slack/email/calendar work context. Call MULTIPLE searches in ONE turn to batch them.',
      input_schema: { type: 'object', properties: { query: { type: 'string', description: 'Search query. Finds keyword matches AND semantically similar content.' }, source: { type: 'string', description: 'Filter: slack, ctm, memda-chat' }, limit: { type: 'number', default: 15 } }, required: ['query'] },
    },
    {
      name: 'lookup_person',
      description: 'Get detailed info about a person I know.',
      input_schema: { type: 'object', properties: { name: { type: 'string' } }, required: ['name'] },
    },
    {
      name: 'remember_fact',
      description: 'Store a new fact the user tells me as knowledge.',
      input_schema: { type: 'object', properties: { subject: { type: 'string' }, predicate: { type: 'string' }, object: { type: 'string' }, category: { type: 'string', enum: ['technical', 'preference', 'relationship', 'work', 'personal', 'world', 'decision'] } }, required: ['subject', 'predicate', 'object', 'category'] },
    },
    {
      name: 'mcp_call',
      description: 'Call a tool on an MCP server (e.g., search Slack, send email). Use list_mcp_tools first to see available tools.',
      input_schema: {
        type: 'object',
        properties: {
          server: { type: 'string', description: 'MCP server name' },
          tool: { type: 'string', description: 'Tool name' },
          arguments: { type: 'object', description: 'Tool arguments' },
        },
        required: ['server', 'tool'],
      },
    },
    {
      name: 'list_mcp_tools',
      description: 'List available MCP tools from all connected servers.',
      input_schema: { type: 'object', properties: {} },
    },
    // Direct Slack access (auto-authenticates on first use)
    {
      name: 'pull_slack',
      description: 'Pull Slack messages into MEMDA\'s brain. mode="incremental" (default) only fetches new messages. mode="full" does a complete month-by-month backfill from 2022 to now. Both modes skip duplicates.',
      input_schema: {
        type: 'object',
        properties: {
          mode: { type: 'string', enum: ['incremental', 'full'], description: 'incremental (only new) or full (all history month by month)' },
        },
      },
    },
    {
      name: 'slack_connect',
      description: 'Connect MEMDA to Slack. Opens browser for OAuth login. Only needed if Slack tools fail with auth errors.',
      input_schema: { type: 'object', properties: {} },
    },
    {
      name: 'slack_search',
      description: 'Search Slack messages in real-time. Auto-connects if not authenticated. Use for finding recent conversations, mentions, or topics.',
      input_schema: {
        type: 'object',
        properties: {
          query: { type: 'string', description: 'Search query (supports Slack search syntax: from:user, in:channel, before:date, etc.)' },
        },
        required: ['query'],
      },
    },
    {
      name: 'slack_read_channel',
      description: 'Read recent messages from a Slack channel or DM. Auto-connects if not authenticated.',
      input_schema: {
        type: 'object',
        properties: {
          channel_name: { type: 'string', description: 'Channel name (without #) or user name for DMs' },
          limit: { type: 'number', description: 'Number of messages (default 20)' },
        },
        required: ['channel_name'],
      },
    },
    {
      name: 'slack_send_message',
      description: 'Send a message to a Slack channel or DM. Use only when explicitly asked to send. Auto-connects if not authenticated.',
      input_schema: {
        type: 'object',
        properties: {
          channel_name: { type: 'string', description: 'Channel name (without #) or user name for DMs' },
          message: { type: 'string', description: 'Message text (supports Slack mrkdwn)' },
        },
        required: ['channel_name', 'message'],
      },
    },
    // Direct iMessage access (reads the local Memda brain mirror, never the raw Messages db)
    {
      name: 'imessage_search',
      description: 'Search the Memda brain mirror of iMessage/SMS history (may be up to one ingest tick, ~60s, stale).',
      input_schema: {
        type: 'object',
        properties: {
          query: { type: 'string', description: 'Search text' },
          chat: { type: 'string', description: 'Chat label, chat_guid, or chat_identifier to restrict the search to' },
          participant: { type: 'string', description: 'Restrict to messages involving this handle' },
          since: { type: 'string', description: 'ISO timestamp lower bound' },
          until: { type: 'string', description: 'ISO timestamp upper bound' },
          limit: { type: 'number', description: 'Maximum messages (default 20, max 100)' },
        },
        required: ['query'],
      },
    },
    {
      name: 'imessage_read_chat',
      description: 'Page through one chat\'s iMessage/SMS history from the Memda brain mirror (may be up to one ingest tick, ~60s, stale), oldest-first.',
      input_schema: {
        type: 'object',
        properties: {
          chat: { type: 'string', description: 'Chat label, chat_guid, or chat_identifier' },
          since: { type: 'string', description: 'ISO timestamp lower bound' },
          until: { type: 'string', description: 'ISO timestamp upper bound' },
          limit: { type: 'number', description: 'Maximum messages per page (default 50, max 200)' },
          cursor: { type: 'string', description: 'Opaque pagination cursor from a previous page\'s next_cursor' },
        },
        required: ['chat'],
      },
    },
    // Scheduled work. The task-era tools went with the
    // `tasks` table (migration 97); scheduled work is a job row now.
    {
      name: 'create_job',
      description: 'Create a scheduled job for MEMDA to work on. Jobs run asynchronously — results appear in the Jobs view (and the Inbox when delivery is "inbox"). Use for: research, monitoring, scheduled actions, anything that takes time.',
      input_schema: {
        type: 'object',
        properties: {
          name: { type: 'string', description: 'Short job name' },
          prompt: { type: 'string', description: 'Detailed instructions for what to do' },
          due_at: { type: 'string', description: 'Run once at this ISO datetime. Omit for immediately.' },
          schedule: { type: 'string', description: 'Recurring instead of one-off: "every 2h", "hourly", "daily", "daily at 7am", "weekly Sunday at 8pm"' },
        },
        required: ['name', 'prompt'],
      },
    },
    {
      name: 'start_coding',
      description: 'Start an autonomous coding task. Memda will plan the implementation, execute subtasks via Claude Code, run tests, review code, and commit. Use when the user asks you to build, fix, add, improve, polish, enhance, update, or refactor something in a codebase, app, website, UI, UX, frontend, backend, or other project.',
      input_schema: {
        type: 'object',
        properties: {
          request: { type: 'string', description: 'What to build, fix, or change — the user\'s request in their own words' },
          cwd: { type: 'string', description: 'Project directory path. Defaults to the current workspace.' },
          delivery: { type: 'string', enum: ['commit', 'push', 'pr', 'diff'], description: 'What to do after completion. Default: commit (local only)' },
        },
        required: ['request'],
      },
    },
    {
      name: 'list_jobs',
      description: 'List scheduled jobs with their trigger and last run status.',
      input_schema: {
        type: 'object',
        properties: { enabled: { type: 'boolean', description: 'Only enabled (true) or only disabled (false) jobs. Omit for all.' } },
      },
    },
    // Code review tools — available in review channel for browsing reviewed project
    {
      name: 'read_project_file',
      description: 'Read a file from the project being reviewed. Returns file content with line numbers.',
      input_schema: {
        type: 'object',
        properties: {
          project_path: { type: 'string', description: 'Absolute path to the project root' },
          file_path: { type: 'string', description: 'Relative file path within the project' },
          start_line: { type: 'number', description: 'Start line (1-based). Omit to read from beginning.' },
          end_line: { type: 'number', description: 'End line (1-based). Omit to read entire file.' },
        },
        required: ['project_path', 'file_path'],
      },
    },
    {
      name: 'search_project',
      description: 'Search for text patterns in the project being reviewed. Returns matching lines with file:line format.',
      input_schema: {
        type: 'object',
        properties: {
          project_path: { type: 'string', description: 'Absolute path to the project root' },
          query: { type: 'string', description: 'Text or regex pattern to search for' },
          file_glob: { type: 'string', description: 'Optional glob to filter files (e.g. "*.js", "src/**/*.ts")' },
        },
        required: ['project_path', 'query'],
      },
    },
    // Local machine tools — file ops, shell, macOS automation, calendar, etc.
    ...ctx.LOCAL_TOOL_DEFINITIONS,
  ];

  // Review channel: restrict to review-relevant tools only
  const REVIEW_TOOLS = new Set([
    'think', 'search_memories', 'read_project_file', 'search_project',
  ]);

  // Intent-based tool filtering — fewer tools = fewer wrong choices
  const CONVERSATIONAL_TOOLS = new Set([
    'think',
    'remember_fact',
    'search_memories',
    'list_skills',
    'load_skill',
    'read_skill_file',
    'ctm_context',
    'ctm_remote_access_status',
    'ctm_session_search',
  ]);
  const DIRECT_ACTION_EXCLUDE = new Set([
    'search_memories', 'lookup_person', 'remember_fact', 'think',
    'pull_slack', 'slack_connect', 'slack_search', 'slack_read_channel', 'slack_send_message',
    'imessage_search', 'imessage_read_chat',
    'create_job', 'start_coding', 'list_jobs',
  ]);
  // Background tasks must not send notifications — the task runner handles that.
  // Also block other disruptive tools from autonomous LLM use in background tasks.
  const TASK_CHANNEL_EXCLUDE = new Set(['notification', 'open_url', 'open_app', 'applescript', 'reminder_create']);

  // Topic-based tool exclusion — remove irrelevant tools when topic is unambiguous
  const MAIL_TOOLS = new Set(['mail_messages', 'mail_read', 'mail_search', 'mail_reply']);
  const SLACK_TOOLS = new Set(['slack_search', 'slack_read_channel', 'slack_send_message', 'pull_slack']);
  const CALENDAR_TOOLS = new Set(['calendar_events', 'calendar_create']);
  const TASK_REQUEST_RE = /\b(?:tasks?|todos?|to-dos?|follow[- ]?ups?)\b/i;

  function isCodingActionRequest() {
    return ctx.codingActionRequested;
  }

  function isJobActionRequest() {
    return ctx.queryTopics.includes('tasks') || TASK_REQUEST_RE.test(String(ctx.routingMessage || ''));
  }

  function shouldSuppressCalendarLocationTools() {
    if (!ctx.queryTopics.includes('weather') && !ctx.queryTopics.includes('location')) return false;
    return !ctx._isExplicitCalendarRequest(ctx.routingMessage);
  }

  function filterToolsForIntent(tools, intentType) {
    let filtered = tools;
    const allowedToolNames = new Set(Array.isArray(ctx.opts.allowedTools) ? ctx.opts.allowedTools : []);
    const allowCodingAgent = isCodingActionRequest();
    if (!allowCodingAgent) {
      filtered = filtered.filter(t => t.name !== 'start_coding');
    }
    if (shouldSuppressCalendarLocationTools()) {
      filtered = filtered.filter(t => !CALENDAR_TOOLS.has(t.name));
    }
    if (ctx.channel === 'review') return filtered.filter(t => REVIEW_TOOLS.has(t.name));
    if (intentType === 'conversational') return filtered.filter(t => CONVERSATIONAL_TOOLS.has(t.name));
    if (intentType === 'direct_action') {
      const allowJobTools = isJobActionRequest();
      const allowSlackReadTools = ctx.queryTopics.includes('slack');
      return filtered.filter(t => {
        if (t.name === 'start_coding') return allowCodingAgent;
        if (t.name === 'create_job' || t.name === 'list_jobs') return allowJobTools;
        if (!DIRECT_ACTION_EXCLUDE.has(t.name)) return true;
        if (allowedToolNames.has(t.name)) return true;
        return allowSlackReadTools && (t.name === 'slack_search' || t.name === 'slack_read_channel');
      });
    }

    // knowledge intent: use topic signals to exclude irrelevant tools
    const hasSlack = ctx.queryTopics.includes('slack');
    const hasEmail = ctx.queryTopics.includes('email');
    if (hasSlack && !hasEmail) {
      return filtered.filter(t => !MAIL_TOOLS.has(t.name));
    }
    if (hasEmail && !hasSlack) {
      return filtered.filter(t => !SLACK_TOOLS.has(t.name));
    }
    return filtered;
  }

  const chatToolRegistry = ctx.createMemdaToolRegistry({
    runtimeProfile: ctx.memdaRuntimeProfile,
    builtinTools: chatTools,
    prepareBuiltinArgs: (toolName, args) => ctx.normalizeToolCall({ name: toolName, input: args }).input,
    executeBuiltinTool: (toolName, args, ctx) => executeChatTool(toolName, args, ctx),
    unknownToolHandler: (toolName, args, ctx) => executeChatTool(toolName, args, ctx),
  });
  const chatToolContextBase = ctx.runtimeToolContext(ctx.memdaRuntimeProfile, {
    provider: ctx.runState.usedProvider || targetProviderType,
    model: ctx.runState.selectedModel,
    sessionId: ctx.sessionId,
    cwd: ctx.effectiveCwd || ctx.opts.cwd || process.cwd(),
  });

  for (const event of requestedSkillEvents) ctx.onProgress(event);

  // Execute a chat tool call
  const executeChatToolCtx = {
    ASSISTANT_SAFE_ALLOW_TOOLS: ctx.ASSISTANT_SAFE_ALLOW_TOOLS, chatTools, checkPermission: ctx.checkPermission, classifyAuthInteractiveError: ctx.classifyAuthInteractiveError, codingActionRequested: ctx.codingActionRequested,
    ctmContextClient: ctx.ctmContextClient, ctmOperationalContext: ctx.ctmOperationalContext, effectiveCwd: ctx.effectiveCwd, errorSink: ctx.errorSink, execFileAsync: ctx.execFileAsync,
    executeLocalTool: ctx.executeLocalTool, formatCodingProgress: ctx.formatCodingProgress, fsp: ctx.fsp, getCodingDefaultCwd: ctx.getCodingDefaultCwd, getCodingOrchestrator: ctx.getCodingOrchestrator,
    interactiveChatPermissions: ctx.interactiveChatPermissions, isExternalActionTool: ctx.isExternalActionTool, mergeRuntimeToolContext: ctx.mergeRuntimeToolContext, message: ctx.message, normalizeToolCall: ctx.normalizeToolCall,
    onProgress: ctx.onProgress, opts: ctx.opts, path: ctx.path, readApi: ctx.readApi, readBrain: ctx.readBrain,
    recordContextSource: ctx.recordContextSource,
    resolveProjectPath: ctx.resolveProjectPath, reviewExternalAction: ctx.reviewExternalAction, reviewExternalActionGateway: ctx.reviewExternalActionGateway, routingMessage: ctx.routingMessage, sanitizeQuery: ctx.sanitizeQuery,
    sessionId: ctx.sessionId, slackMcp: ctx.slackMcp, memdaCodingMode: ctx.memdaCodingMode, writeBrain: ctx.writeBrain,
  };
  async function executeChatTool(name, input, executionContext = {}) {
    return ctx.executeChatToolPhase(executeChatToolCtx, name, input, executionContext);
  }


  return { requestedSkillEvents, workflowSuggestion, artifactContext, conversationRuntime, codeReviewContextBlock, currentLocationSummary, systemPrompt, cacheStableSystem, targetProviderType, chatContextWindow, chatContextWindowSource, primaryProviderErrorContext, codeReviewFastPath, resolveCurrentReasoningOptions, MAX_TURN_TIMEOUT_MS, resetTurnTimeout, providerSignalForStep, chatToolRegistry, chatToolContextBase, filterToolsForIntent, TASK_CHANNEL_EXCLUDE };

}

// Record this turn's knowledge recall, in two places that must not disagree:
//   1. the durable recall LOG, written through the brain owner (`ctx.writeBrain`) — the existing
//      behaviour, unchanged; and
//   2. the per-note EXPOSURE counters,
//      recorded in THIS process.
// (2) has to happen here and not next to the log. The counters live in lib/mcp-usage.js's
// process-local map, which only the 60 s flusher started by agent.js drains; counters recorded inside
// the brain-owner worker — where `writeBrain` runs — would never reach that flusher. It performs no
// write: the counts land later, with the flush. `memoryNoteExposureNotes` resolves each
// injected id's proof through the ONE proof predicate the automatic recall surface uses, so the two
// surfaces cannot disagree about what "stamped" means.
async function _recordChatKnowledgeRecall(ctx) {
  const ids = ctx.runState.injectedKnowledge.map((k) => k.id);
  try {
    await ctx.writeBrain('recordKnowledgeRecall', [ids, { surface: 'chat', sessionId: ctx.sessionId }]);
  } catch (error) { ctx.errorSink.report('chat', 'knowledge-recall-record', error, { count: ids.length }); }
  try {
    const { noteMemoryExposure } = require('../../lib/mcp-usage');
    const { memoryNoteExposureNotes } = require('../../brain/knowledge-search');
    const { getDb } = require('../../lib/brain-events');
    noteMemoryExposure({ surface: 'chat', sessionId: ctx.sessionId, notes: memoryNoteExposureNotes(getDb(), ids) });
  } catch {
    /* expected: telemetry is best-effort — a counting fault never fails a turn whose prompt is already built */
  }
}

module.exports = { prepareChatRunPhase };
