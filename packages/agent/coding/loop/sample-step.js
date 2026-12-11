'use strict';

const { resolveAgentRunContext } = require('../../runtime/agent-run-context');
const { stableDigest } = require('../../runtime/stable-digest');
const { SamplingService } = require('../../runtime/sampling-service');
const { createStepContext } = require('../../runtime/step-context');

async function sampleCodingStep(ctx, request, engineContext = {}) {
  const turnIndex = Number(engineContext.turnIndex) || 0;
  const runId = String(ctx.opts.runId || ctx.sid);
  const accounting = ctx.turnAccounting();
  const totalTurns = Number(accounting.total);
  const inputQueueRevision = Number(ctx.opts.inputQueue?.revision) || 0;
  const turnsRemaining = Number.isFinite(totalTurns) ? Math.max(0, totalTurns - turnIndex) : null;
  const budgetSnapshot = (ctx.runBudgetController || ctx.opts.runBudgetController)?.snapshot?.({
    turnsRemaining,
    deadlineMs: Number.isFinite(ctx.deadline) ? ctx.deadline : null,
  }) || {
    revision: turnIndex + 1,
    turnsRemaining,
    deadlineMs: Number.isFinite(ctx.deadline) ? ctx.deadline : null,
  };
  const stepContext = createStepContext({
    runId,
    turnId: `${runId}:turn:${turnIndex + 1}`,
    stepId: `${runId}:step:${turnIndex + 1}`,
    stepIndex: turnIndex,
    objectiveContractHash: ctx.opts.objectiveContract?.objectiveHash
      || stableDigest({ runId, mode: ctx.opts.mode || 'build' }),
    agentRunContext: resolveAgentRunContext(ctx.opts),
    promptEnvelope: {
      systemDigest: stableDigest(request.system || ''),
      cacheStableSystemDigest: stableDigest(request.cacheStableSystem || ''),
    },
    promptManifestDigest: stableDigest(ctx.promptManifest || {}),
    conversationSnapshot: {
      messageCount: Array.isArray(request.messages) ? request.messages.length : 0,
      digest: stableDigest(request.messages || []),
    },
    inputQueueRevision,
    workspaceRevision: { digest: stableDigest(ctx.opts.contextSnapshot || { runId }) },
    modelRoute: { provider: ctx.llm.type, model: ctx.modelId },
    toolDefinitionDigest: stableDigest(request.tools || []),
    permissionSnapshot: { profile: ctx.opts.permissionProfile || 'coding-workspace' },
    budgetSnapshot,
    evidenceSnapshot: {
      revision: Number(ctx.completionEvidenceLedger?.revision) || 0,
      entries: Array.isArray(ctx.completionEvidenceLedger?.entries) ? ctx.completionEvidenceLedger.entries.length : 0,
    },
    abortSignal: request.samplingSignal || request.signal || null,
  });
  const service = new SamplingService({
    sampler: (sampleRequest, sampleEngineContext) => ctx.turnEngine.runTurn(sampleRequest, sampleEngineContext),
    currentInputQueueRevision: () => Number(ctx.opts.inputQueue?.revision) || 0,
  });
  const sampled = await service.sample(stepContext, request, engineContext);
  await ctx.opts.turnRecorder?.recordSamplingResult?.(sampled.result);
  if (typeof ctx.opts.onSamplingResult === 'function') await ctx.opts.onSamplingResult(sampled.result, sampled.stepContext);
  return sampled.legacyResult;
}

module.exports = { sampleCodingStep };
