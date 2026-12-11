'use strict';

const MAX_CANDIDATES = 25;

function invalidSelection(message) {
  const error = new Error(message);
  error.code = 'CTM_ANALYSIS_SCHEDULED_SELECTION_INVALID';
  return error;
}

async function orchestrateScheduledAnalysisTick(options = {}) {
  if (typeof options.loadSelection !== 'function') {
    throw invalidSelection('scheduled analysis selection loader is unavailable');
  }
  const selection = await options.loadSelection();
  if (selection?.deferred) {
    return {
      deferred: true,
      reason: String(selection.reason || 'worker-unavailable'),
    };
  }
  const candidates = selection?.candidates;
  const artifact = selection?.sessionInventoryArtifact;
  if (!Array.isArray(candidates) || candidates.length > MAX_CANDIDATES
      || !artifact || artifact.complete !== true
      || typeof artifact.path !== 'string'
      || Number(artifact.generation) !== Number(selection?.generation)) {
    throw invalidSelection('scheduled analysis worker result is not bounded and complete');
  }
  if (typeof options.deleteStale !== 'function'
      || typeof options.analyzeCandidates !== 'function') {
    throw invalidSelection('scheduled analysis application callbacks are unavailable');
  }
  const generationIsCurrent = typeof options.isCurrentGeneration === 'function'
    ? () => options.isCurrentGeneration(selection.generation)
    : () => true;
  const staleGeneration = () => ({ deferred: true, reason: 'stale-generation' });
  if (!generationIsCurrent()) return staleGeneration();
  const staleResult = await options.deleteStale(artifact, selection);
  if (!generationIsCurrent()) return staleGeneration();
  let analysisResult;
  try {
    analysisResult = await options.analyzeCandidates(candidates, selection);
  } catch (error) {
    if (error?.code === 'CTM_ANALYSIS_STALE_GENERATION') return staleGeneration();
    throw error;
  }
  return {
    selection,
    removed: Math.max(0, Number(staleResult?.removed) || 0),
    ...(analysisResult && typeof analysisResult === 'object' ? analysisResult : {}),
  };
}

module.exports = {
  MAX_CANDIDATES,
  orchestrateScheduledAnalysisTick,
};
