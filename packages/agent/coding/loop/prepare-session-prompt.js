'use strict';

async function prepareSessionPrompt({
  artifactCapabilities,
  capabilities,
  emitProgress,
  llm,
  modelId,
  opts = {},
  prompt,
  promptCapabilityHints,
  resolvedCwd,
  runtimeMode,
  sid,
  taskFileHints,
  transcript,
  withExternalAbort,
  dependencies = {},
}) {
  const {
    InstructionService,
    buildAgentSystemPrompt,
    detectProject,
    detectRepeatAsk,
    getBrainOwnerClient,
    gitRootFor,
    hasCapability,
    hydrateWorkingSet,
    isFrontendTask,
    loadProjectMemory,
    loadProjectSkills,
    loadRequestedSkillInstructions,
    logger = console,
    onOptionalError = () => {},
    readGoogleAccountRoutingMap,
    readKnowledgeSnapshot,
    readSessionChangedFiles,
    readSessionPlan,
    readSessionUserTurns,
    recordKnowledgeSnapshot,
    recordSessionAnchor,
    recordSessionUserTurn,
    recordSessionWorkspace,
    renderRuntimePromptEnvelope,
    resolvePromptCapabilities,
  } = dependencies;

  let projectInfo = null;
  try {
    projectInfo = detectProject(resolvedCwd);
  } catch (error) {
    logger.warn?.('[coding] Project detection failed:', error.message);
  }

  let projectSkills = [];
  try {
    projectSkills = loadProjectSkills(resolvedCwd);
    if (projectSkills.length > 0) {
      logger.log?.(`[coding] Found ${projectSkills.length} project skill(s) in ${resolvedCwd}/.memda/skills.json`);
    }
  } catch (error) {
    logger.warn?.(`[coding] project-skill discovery failed: ${error?.message || error}`);
  }
  if ((hasCapability(artifactCapabilities, 'frontend_design') || isFrontendTask(taskFileHints, prompt))
      && !projectSkills.some((skill) => skill?.name === 'frontend-design')) {
    projectSkills = [...projectSkills, {
      name: 'frontend-design',
      description: 'Audience-first UI craft: avoid AI design tells (Cormorant+Inter+cream+sage+stat-cards template), image-led for visual portfolios, earn every component, screenshot and self-critique before claiming done. Full discipline in the system prompt.',
    }];
  }

  let promptCapabilities = opts.promptCapabilities || null;
  if (!promptCapabilities) {
    try {
      promptCapabilities = await withExternalAbort(resolvePromptCapabilities({
        prompt,
        cwd: resolvedCwd,
        skillRunner: capabilities.skillRunner,
        mcpClient: capabilities.mcpClient,
      }));
    } catch (error) {
      promptCapabilities = {
        hints: promptCapabilityHints,
        skills: [],
        mcp: {
          servers: promptCapabilityHints.mcpServers || [],
          tools: promptCapabilityHints.mcpTools || [],
        },
        error: error.message,
      };
    }
  }
  promptCapabilities = await withExternalAbort(
    loadRequestedSkillInstructions(promptCapabilities, capabilities.skillRunner),
  );
  if (artifactCapabilities.length && transcript?.appendPart) {
    transcript.appendPart({
      sessionId: sid,
      cwd: resolvedCwd,
      partType: 'capability_routed',
      data: {
        type: 'capability_routed',
        capabilities: artifactCapabilities.map((capability) => ({
          id: capability.id,
          label: capability.label,
          tools: capability.tools,
          requiredArtifacts: capability.requiredArtifacts,
          completionGate: capability.completionGate,
        })),
      },
    });
  }

  let gitRoot = '';
  try {
    gitRoot = (await gitRootFor(resolvedCwd)) || '';
  } catch (error) {
    onOptionalError('git_root', error);
  }
  const groundingSessionKey = opts.chatSessionId || opts.session_id || sid;
  let workingSetBrain = opts.brain || null;
  if (!workingSetBrain) {
    try {
      const facade = await withExternalAbort(hydrateWorkingSet({
        client: opts.brainOwnerClient || getBrainOwnerClient(),
        sessionKey: groundingSessionKey,
        cwd: resolvedCwd,
        root: gitRoot || resolvedCwd,
        prompt,
        timeoutMs: opts.workingSetOwnerTimeoutMs,
      }));
      if (facade) {
        workingSetBrain = facade;
        opts._workingSetOwnerFacade = facade;
      }
    } catch (error) {
      emitProgress({ type: 'working_set_unavailable', message: error?.message || String(error) });
    }
  }

  const instructionSessionId = groundingSessionKey;
  let instructionService = null;
  let extraInstructions = [];
  try {
    instructionService = opts.instructionService || new InstructionService({
      logger: opts.instructionLogger || logger,
    });
    extraInstructions = instructionService.resolveProjectInstructions({
      projectRoot: gitRoot || resolvedCwd,
      cwd: resolvedCwd,
      sessionId: instructionSessionId,
      budgetBytes: opts.projectInstructionBudgetBytes,
    });
  } catch (error) {
    emitProgress({ type: 'project_instructions_unavailable', message: error?.message || String(error) });
  }
  let projectMemory = '';
  try {
    projectMemory = await withExternalAbort(loadProjectMemory({
      sessionId: groundingSessionKey,
      repoKey: opts._journalRepoKey || gitRoot || resolvedCwd,
      client: opts.projectMemoryClient || opts.brainOwnerClient || getBrainOwnerClient(),
    }));
  } catch (error) {
    emitProgress({ type: 'project_memory_unavailable', message: error?.message || String(error) });
  }

  const sessionWorkspaces = recordSessionWorkspace(workingSetBrain, groundingSessionKey, resolvedCwd);
  const sessionAnchor = recordSessionAnchor(workingSetBrain, groundingSessionKey, gitRoot || resolvedCwd);
  const sessionPlan = readSessionPlan(workingSetBrain, groundingSessionKey);
  let repeatAskCount = 0;
  try {
    repeatAskCount = Number(detectRepeatAsk(workingSetBrain, groundingSessionKey, prompt)?.repeatCount) || 0;
  } catch (error) {
    onOptionalError('repeat_ask', error);
  }
  recordSessionUserTurn(workingSetBrain, groundingSessionKey, prompt);
  const sessionUserTurns = readSessionUserTurns(workingSetBrain, groundingSessionKey);
  const sessionChangedFiles = readSessionChangedFiles(workingSetBrain, groundingSessionKey);
  let googleAccountRoutingMap = null;
  try {
    googleAccountRoutingMap = await readGoogleAccountRoutingMap();
  } catch (error) {
    onOptionalError('google_account_routing', error);
  }

  const priorProjectMemorySnapshot = readKnowledgeSnapshot(
    workingSetBrain, groundingSessionKey, 'project-memory',
  );
  const systemPromptEnvelope = buildAgentSystemPrompt({
    resolvedCwd,
    projectInfo: projectInfo?.type !== 'unknown' ? projectInfo : null,
    projectSkills,
    taskFileHints,
    runtimeMode,
    mode: opts.mode,
    provider: llm.type || '',
    model: modelId,
    extraInstructions,
    runtimeContext: {
      memoryToolsAvailable: Boolean(capabilities.mcpClient),
      promptCapabilities,
      artifactCapabilities,
      userTask: prompt,
      codingIntent: opts.codingIntent || null,
      environment: { gitRoot, isGitRepo: Boolean(gitRoot), platform: process.platform },
      sessionWorkspaces,
      sessionAnchor,
      sessionPlan,
      sessionUserTurns,
      sessionChangedFiles,
      repeatAskCount,
      projectMemory,
      googleAccountRoutingMap, githubAccountContext: typeof dependencies.resolveGithubAccountContext === 'function' ? await dependencies.resolveGithubAccountContext(dependencies.readGithubPromptContext, opts, withExternalAbort, onOptionalError) : null,
      knowledgeSnapshots: { projectMemory: priorProjectMemorySnapshot },
    },
    returnEnvelope: true,
  });
  const systemPrompt = renderRuntimePromptEnvelope(systemPromptEnvelope);
  const cacheStableSystem = systemPromptEnvelope.sections
    .find((section) => section.id === 'stable-policy')?.content || '';
  recordKnowledgeSnapshot(
    workingSetBrain,
    groundingSessionKey,
    'project-memory',
    systemPromptEnvelope.metadata?.knowledgeSnapshots?.projectMemory || null,
  );
  const seedMessages = opts._resumeMessages || [{ role: 'user', content: prompt }];
  const messages = typeof structuredClone === 'function'
    ? structuredClone(seedMessages)
    : JSON.parse(JSON.stringify(seedMessages));

  return {
    cacheStableSystem,
    gitRoot,
    groundingSessionKey,
    instructionService,
    instructionSessionId,
    messages,
    projectInfo,
    promptCapabilities,
    repeatAskCount,
    sessionPlan,
    systemPrompt,
    workingSetBrain,
  };
}

module.exports = { prepareSessionPrompt };
