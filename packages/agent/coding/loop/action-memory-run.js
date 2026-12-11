'use strict';

const { intFlag } = require('../../lib/env-flags');

async function createActionMemoryRun({
  codingIntent,
  emitProgress,
  getModel,
  getProvider,
  opts = {},
  projectInfo,
  prompt,
  resolvedCwd,
  runtimeMode,
  sid,
  toolCallHistory,
  withExternalAbort,
  dependencies = {},
}) {
  const {
    callName,
    createActionMemoryEmbedder,
    createActionMemoryPolicy,
    hasFailedVerificationAttempt,
    hasVerificationEvidence,
    knownFailures,
    logger = console,
    recentShellCommands,
    resolveRepoKey,
    stringifyIntent,
  } = dependencies;
  const policy = createActionMemoryPolicy(opts, { logger });
  const repoKey = resolveRepoKey([opts.actionMemoryRepo, opts.repo], resolvedCwd);
  const modelContext = () => ({
    provider: getProvider()?.type || '',
    modelId: getModel() || '',
    toolFormat: opts.actionMemoryToolFormat || '',
  });
  const contextForCall = (call = {}) => {
    const recentSequence = toolCallHistory.slice(-6).map((item) => callName(item)).filter(Boolean);
    const last = recentSequence[recentSequence.length - 1] || '';
    return {
      sessionId: sid,
      conversationSessionId: opts.chatSessionId || opts.session_id || '',
      sourceMessageId: opts.currentMessageId || opts.clientMessageId || '',
      sourceTurnId: opts.currentTurnId || opts.turnId || '',
      sourceAttemptId: opts.currentAttemptId || opts.attemptId || '',
      contentGeneration: opts.contentGeneration || opts.content_generation || null,
      cwd: resolvedCwd,
      repo: repoKey,
      familyId: opts.actionMemoryFamilyId || opts.workflowFamilyId || runtimeMode.id,
      intent: opts.actionMemoryIntent || stringifyIntent(codingIntent) || opts.mode || runtimeMode.id,
      intendedTool: callName(call),
      taskText: String(prompt || ''),
      sequence: recentSequence.join(' > '),
      lastTool: last,
      recentShellCommands: recentShellCommands(toolCallHistory),
      knownFailures: knownFailures(toolCallHistory),
      verificationStatus: hasFailedVerificationAttempt(toolCallHistory)
        ? 'failed'
        : (hasVerificationEvidence(toolCallHistory) ? 'passed' : ''),
      toolCatalogId: opts.actionMemoryToolCatalogId || `${getProvider()?.type || 'provider'}:${runtimeMode.id}`,
      metadata: {
        mode: opts.mode || '',
        runtimeMode: runtimeMode.id,
        projectType: projectInfo?.type || '',
      },
    };
  };

  let systemPromptSuffix = '';
  if (policy?.mode === 'exemplar' && opts.actionMemoryExemplars !== false) {
    try {
      const embedder = createActionMemoryEmbedder({
        embedder: opts.actionMemoryEmbedder || null,
        timeoutMs: opts.actionMemoryEmbeddingTimeoutMs
          || intFlag('MEMDA_ACTION_MEMORY_EMBEDDING_TIMEOUT_MS', 1500),
        failureThreshold: opts.actionMemoryEmbeddingFailureThreshold
          || intFlag('MEMDA_ACTION_MEMORY_EMBEDDING_FAILURE_THRESHOLD', 2),
        cooldownMs: opts.actionMemoryEmbeddingCooldownMs
          || intFlag('MEMDA_ACTION_MEMORY_EMBEDDING_COOLDOWN_MS', 60_000),
        logger,
      });
      const { text = '' } = await withExternalAbort(policy.retrieveExemplars({
        context: {
          taskText: prompt,
          familyId: opts.workflowFamilyId || opts.familyId,
          repoKey: opts.repoKey,
          intent: stringifyIntent(codingIntent),
        },
        limit: Number(opts.actionMemoryExemplarLimit) || 3,
        embedder,
        auditInjection: true,
        model: modelContext(),
        sessionId: sid,
        prompt,
      }));
      if (text) {
        systemPromptSuffix = `\n\n${text}`;
        emitProgress({
          phase: opts.mode || 'executing',
          step: 0,
          message: 'Injected action-memory exemplars',
          detail: { mode: 'exemplar' },
        });
      } else {
        logger.warn?.('[action-memory] exemplar mode active but no exemplars retrieved (store empty or no match) — retrieval lane is a no-op this run');
      }
    } catch (error) {
      logger.warn?.(`[action-memory] exemplar injection skipped: ${error.message}`);
    }
  }

  const prepareToolCall = policy
    ? async (call) => {
      const evaluated = await policy.evaluateToolCall({
        call,
        context: contextForCall(call),
        model: modelContext(),
        sessionId: sid,
        prompt,
      });
      return {
        call: evaluated.call,
        decision: evaluated.decision,
        candidateCount: evaluated.candidates.length,
      };
    }
    : null;
  const writer = opts._actionMemoryWriterClient;
  const recordToolOutcome = writer
    ? (event) => writer.enqueueToolOutcome({
      ...event,
      context: {
        ...contextForCall({ name: event.tool, input: event.input }),
        ...(event.context || {}),
      },
      model: {
        ...modelContext(),
        ...(event.model || {}),
      },
    })
    : null;

  return Object.freeze({ contextForCall, modelContext, policy, prepareToolCall, recordToolOutcome, systemPromptSuffix });
}

module.exports = { createActionMemoryRun };
