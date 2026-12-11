'use strict';

const MAX_CANDIDATES = 25;

function _invalidResult(message) {
  const error = new Error(message);
  error.code = 'CTM_ANALYSIS_WORKER_RESULT_INVALID';
  return error;
}

function _boundedCount(value, max = Number.MAX_SAFE_INTEGER) {
  const numeric = Number(value);
  if (!Number.isFinite(numeric) || numeric <= 0) return 0;
  return Math.min(max, Math.trunc(numeric));
}

function summarizeSessionAnalysisShadowComparison(comparison = {}) {
  return {
    status: comparison.status === 'agreement' ? 'agreement' : 'mismatch',
    primaryCount: _boundedCount(comparison.primaryCount, MAX_CANDIDATES),
    referenceCount: _boundedCount(comparison.referenceCount, MAX_CANDIDATES),
    missingFromPrimaryCount: Math.min(
      MAX_CANDIDATES,
      Array.isArray(comparison.missingFromPrimary) ? comparison.missingFromPrimary.length : 0,
    ),
    unexpectedInPrimaryCount: Math.min(
      MAX_CANDIDATES,
      Array.isArray(comparison.unexpectedInPrimary) ? comparison.unexpectedInPrimary.length : 0,
    ),
    referenceParseErrors: _boundedCount(comparison.referenceParseErrors),
  };
}

function normalizeSessionAnalysisWorkerResult(result, options = {}) {
  const shadowOnly = options.mode === 'shadow-only';
  if (!result || typeof result !== 'object') throw _invalidResult('analysis worker returned no result');
  if (Object.prototype.hasOwnProperty.call(result, 'currentSessionIds')) {
    throw _invalidResult('analysis worker returned an unbounded currentSessionIds corpus');
  }
  if (!Array.isArray(result.candidates) || result.candidates.length > MAX_CANDIDATES) {
    throw _invalidResult(`analysis worker candidates exceed ${MAX_CANDIDATES}`);
  }
  const artifact = result.sessionInventoryArtifact;
  if (shadowOnly) {
    if (artifact) throw _invalidResult('shadow-only worker returned an inventory artifact');
    if (!Number.isFinite(Number(result.sessionCount)) || Number(result.sessionCount) < 0) {
      throw _invalidResult('shadow-only worker session count is invalid');
    }
  } else if (!artifact || artifact.complete !== true
      || typeof artifact.path !== 'string'
      || !Number.isFinite(Number(artifact.count))
      || Number(artifact.count) < 0
      || Number(artifact.generation) !== Number(result.generation)) {
    throw _invalidResult('analysis worker complete inventory artifact is missing or inconsistent');
  }
  if (result.shadowComparison) {
    const shadow = result.shadowComparison;
    if (!['agreement', 'mismatch'].includes(shadow.status)
        || !Array.isArray(shadow.missingFromPrimary)
        || !Array.isArray(shadow.unexpectedInPrimary)
        || shadow.missingFromPrimary.length > MAX_CANDIDATES
        || shadow.unexpectedInPrimary.length > MAX_CANDIDATES) {
      throw _invalidResult('analysis worker shadow comparison is invalid');
    }
  }
  if (shadowOnly && !result.shadowComparison) {
    throw _invalidResult('shadow-only worker returned no comparison');
  }
  return result;
}

function createSessionAnalysisWorkerCoordinator(options = {}) {
  const enabled = options.enabled !== false;
  const shadowEnabled = options.shadowEnabled === true;
  const runWorker = options.runWorker;
  const reportError = typeof options.reportError === 'function' ? options.reportError : () => {};
  const onEvent = typeof options.onEvent === 'function' ? options.onEvent : () => {};
  const AbortControllerImpl = options.AbortControllerImpl || AbortController;
  let generation = 0;
  // Generation ownership outlives candidate selection. The same signal is carried
  // through stale-inventory application, LLM work, and the final DB-owner write so
  // accepted input can revoke every remaining side effect from the old generation.
  let generationController = new AbortControllerImpl();

  function recordAcceptedInput() {
    const supersededController = generationController;
    generation += 1;
    generationController = new AbortControllerImpl();
    if (!supersededController.signal.aborted) {
      supersededController.abort(new Error('server accepted newer interactive input'));
    }
    return generation;
  }

  async function load(payload = {}, requestOptions = {}) {
    const shadowOnly = !enabled && shadowEnabled;
    if (!enabled && !shadowOnly) return { deferred: true, reason: 'worker-v2-disabled' };
    if (typeof runWorker !== 'function') {
      const error = _invalidResult('analysis worker runner is unavailable');
      reportError(error, { generation });
      return { deferred: true, reason: error.code };
    }
    const requestGeneration = generation;
    const controller = generationController;
    try {
      const workerPayload = { ...payload, generation: requestGeneration };
      if (shadowOnly) {
        delete workerPayload.inventoryArtifactDir;
        workerPayload.shadow = true;
        workerPayload.includeInventory = false;
      }
      const raw = await runWorker(
        workerPayload,
        { ...requestOptions, signal: controller.signal },
      );
      if (requestGeneration !== generation || Number(raw?.generation) !== requestGeneration) {
        return { deferred: true, reason: 'stale-generation' };
      }
      const normalized = normalizeSessionAnalysisWorkerResult(raw, {
        mode: shadowOnly ? 'shadow-only' : 'primary',
      });
      if (normalized.shadowComparison) {
        onEvent({
          type: 'shadow-comparison',
          generation: requestGeneration,
          comparison: normalized.shadowComparison,
        });
      }
      if (shadowOnly) {
        return {
          deferred: true,
          reason: 'shadow-only',
          shadowComparison: normalized.shadowComparison,
        };
      }
      return normalized;
    } catch (error) {
      const cancelled = error?.name === 'AbortError' || error?.code === 'ABORT_ERR';
      const reason = cancelled
        ? 'candidate-request-cancelled'
        : String(error?.code || error?.message || 'candidate-request-failed');
      if (!cancelled) reportError(error, { generation: requestGeneration });
      return { deferred: true, reason };
    }
  }

  return {
    getGeneration: () => generation,
    isCurrentGeneration: (candidateGeneration) => (
      Number.isSafeInteger(candidateGeneration) && candidateGeneration === generation
    ),
    signalForGeneration: (candidateGeneration) => (
      Number.isSafeInteger(candidateGeneration) && candidateGeneration === generation
        ? generationController.signal
        : null
    ),
    load,
    recordAcceptedInput,
  };
}

module.exports = {
  MAX_CANDIDATES,
  createSessionAnalysisWorkerCoordinator,
  normalizeSessionAnalysisWorkerResult,
  summarizeSessionAnalysisShadowComparison,
};
