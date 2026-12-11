'use strict';
const { getUsageContext } = require('../../llm/usage-accounting');

async function createToolCatalogRuntime({
  capabilities,
  emitProgress,
  events,
  getTurns,
  interactiveRun,
  llm,
  model,
  modelId,
  onProgress,
  opts = {},
  originalCwd,
  prompt,
  promptCapabilities,
  promptCapabilityHints,
  provider,
  requestedTools,
  resolvedCwd,
  runtimeMode,
  screenshotsTaken,
  sid,
  timeout,
  transcript,
  withExternalAbort,
  dependencies = {},
}) {
  const {
    AgentCatalog,
    CodingMiddleware,
    PermissionService,
    QuestionManager,
    ToolRegistry,
    WAIT_FOR_REPLY,
    boolFlag,
    buildBlockedToolExecution,
    createCompactionService,
    createOracleTool,
    getLocalTools,
    maybePrewarmLocalOllama,
    onRulesError = () => {},
    registerBuiltinMiddleware,
    runAgentLoop,
    screenshotTrackerHook,
  } = dependencies;

  const middleware = opts.middleware || (() => {
    const instance = new CodingMiddleware();
    registerBuiltinMiddleware(instance, {
      cwd: originalCwd,
      provider: llm?.type,
      model: modelId,
      claudeMd: opts.claudeMd,
      mode: opts.mode,
      taskEnv: opts.env,
      benchmark: opts.benchmark,
      promptCapabilities,
    });
    return instance;
  })();
  middleware.use('tool.after', screenshotTrackerHook(screenshotsTaken));

  const permissionService = opts.permissionService || new PermissionService({
    events,
    timeoutMs: opts.permissionTimeoutMs ?? (interactiveRun ? WAIT_FOR_REPLY : undefined),
    headlessPolicy: opts.headlessPolicy
      || (opts.benchmark
        ? (boolFlag('MEMDA_BENCH_PERMISSION_RULES', true) ? 'rules' : 'allow')
        : 'reject'),
  });
  const resolveNoProgressGuard = async (call, guardBlock, step = 0) => {
    if (!guardBlock || guardBlock.verdict !== 'ask') return buildBlockedToolExecution(call, guardBlock);
    const headless = Boolean(opts.headless || opts.benchmark);
    if (headless || !permissionService?.ask) {
      return buildBlockedToolExecution(call, { ...guardBlock, verdict: 'block', blocked: true });
    }
    const pattern = guardBlock.name || '*';
    const fingerprint = guardBlock.signatureHash || '';
    try {
      const always = permissionService.rulesStore?.findAlways?.({
        projectRoot: resolvedCwd,
        permission: 'doom_loop',
        pattern,
        tool: 'doom_loop',
        fingerprint,
      });
      if (always) return null;
    } catch (error) {
      onRulesError(error);
    }
    emitProgress({
      phase: opts.mode || 'executing',
      step,
      message: `No-progress guard asking to continue repeated ${pattern}`,
      detail: { tool: pattern, target: guardBlock.target, repeatCount: guardBlock.repeatCount },
    });
    const reply = await withExternalAbort(permissionService.ask({
      sessionId: sid,
      permission: 'doom_loop',
      pattern,
      patterns: [pattern],
      tool: 'doom_loop',
      fingerprint,
      metadata: {
        projectRoot: resolvedCwd,
        originalTool: pattern,
        target: guardBlock.target || '',
        reason: guardBlock.message || '',
        riskLevel: 'medium',
      },
      timeoutMs: opts.permissionTimeoutMs,
    }));
    if (reply.decision === 'allow') return null;
    return buildBlockedToolExecution(call, {
      ...guardBlock,
      verdict: 'block',
      blocked: true,
      message: `No-progress guard denied repeated ${pattern}: ${reply.reason || reply.message || reply.decision}`,
    });
  };

  const agentCatalog = opts.agentCatalog || new AgentCatalog({ projectRoot: resolvedCwd });
  await withExternalAbort(maybePrewarmLocalOllama({ provider: llm, model: modelId, opts, emitProgress }));
  const defaultTaskRunner = async ({ prompt: childPrompt, agent, taskId, ctx }) => {
    const usageContext = getUsageContext() || {};
    const childDepth = Number(ctx?.taskDepth || ctx?.agentDepth || opts.taskDepth || 0) + 1;
    const childTools = agentCatalog.toolsForAgent(requestedTools, agent, { isChild: true, depth: childDepth });
    const childResult = await runAgentLoop(childPrompt, {
      cwd: ctx.cwd || resolvedCwd,
      timeoutMs: agent.timeoutMs || agent.timeout_ms || opts.subtaskTimeoutMs || Math.min(timeout, 300000),
      maxTurns: agent.maxSteps || agent.max_steps || opts.childMaxTurns || Math.min(getTurns(), 10),
      provider,
      model: agent.model || model,
      thinking: opts.thinking,
      reasoningEffort: opts.reasoningEffort,
      options: opts.options,
      tools: childTools,
      mode: agent.mode || opts.mode,
      taskDepth: childDepth,
      onProgress,
      transcript,
      events,
      permissionService,
      interactive: opts.interactive,
      headless: opts.headless,
      benchmark: opts.benchmark,
      headlessPolicy: opts.headlessPolicy,
      runSessionId: taskId,
      originPromptId: usageContext.origin_prompt_id || null,
      parentAgentRunId: usageContext.agent_run_id || null,
      chatSessionId: usageContext.session_id || null,
      enableTaskTool: false,
      brain: opts.brain || null,
      mcpClient: capabilities.mcpClient,
      skillRunner: capabilities.skillRunner,
      promptCapabilityHints,
      promptCapabilities,
    });
    return {
      success: childResult.success,
      output: childResult.output,
      stderr: childResult.stderr,
      exitCode: childResult.exitCode,
      sessionId: childResult.sessionId,
      usage: childResult.usage,
    };
  };

  const oracleConsult = opts.oracleConsult || (
    boolFlag('MEMDA_CODING_ORACLE', true) && typeof llm.chat === 'function'
      ? async ({ question = '', files = [] } = {}) => {
        const fileText = files.map((file) => `File: ${file.path}\n${file.content}`).join('\n\n');
        const response = await llm.chat({
          model: modelId,
          maxTokens: 2048,
          system: 'You are a no-tools senior code reviewer. Give concise, concrete advice. Do not claim you changed files.',
          messages: [{
            role: 'user',
            content: `Question:\n${question}\n\nRelevant files:\n${fileText || '(none provided)'}`,
          }],
          tools: [],
          promptCache: true,
        });
        return response.content || response.text || '';
      }
      : null
  );
  const toolRegistry = opts.toolRegistry || new ToolRegistry({
    builtinTools: requestedTools,
    middleware,
    localTools: getLocalTools(),
    mcpClient: capabilities.mcpClient,
    skillRunner: capabilities.skillRunner,
    agentCatalog,
    taskRunner: opts.taskRunner || defaultTaskRunner,
    brain: opts.brain || null,
    transcript,
    projectRoot: resolvedCwd,
    enableTaskTool: runtimeMode.canDelegate && opts.enableTaskTool !== false,
    oracleTool: opts.oracleTool || (oracleConsult ? createOracleTool({ consult: oracleConsult, cwd: resolvedCwd }) : null),
  });
  const questionManager = opts.questionManager || new QuestionManager(events);
  const compactionService = createCompactionService(llm, modelId, opts);

  return Object.freeze({
    agentCatalog,
    compactionService,
    middleware,
    permissionService,
    questionManager,
    resolveNoProgressGuard,
    toolRegistry,
  });
}

module.exports = { createToolCatalogRuntime };
