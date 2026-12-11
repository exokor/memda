'use strict';

const { createSamplingResultFromLegacy } = require('./sampling-result');
const samplingResults = new WeakMap();

function getSamplingResult(legacyResult) {
  return legacyResult && typeof legacyResult === 'object' ? samplingResults.get(legacyResult) || null : null;
}

class SamplingService {
  constructor({ sampler, currentInputQueueRevision = null } = {}) {
    if (typeof sampler !== 'function') throw new TypeError('SamplingService requires sampler');
    this.sampler = sampler;
    this.currentInputQueueRevision = typeof currentInputQueueRevision === 'function'
      ? currentInputQueueRevision
      : null;
  }

  async sample(stepContext, request = {}, engineContext = {}) {
    if (!stepContext?.stepId) throw new TypeError('SamplingService requires StepContext');
    const currentRevision = this.currentInputQueueRevision?.();
    if (Number.isSafeInteger(currentRevision) && currentRevision !== stepContext.inputQueueRevision) {
      const error = new Error(`StepContext input revision ${stepContext.inputQueueRevision} is stale; current revision is ${currentRevision}`);
      error.code = 'MEMDA_STEP_CONTEXT_STALE';
      throw error;
    }
    const legacyResult = await this.sampler({
      ...request,
      signal: request.signal || stepContext.abortSignal || null,
    }, engineContext);
    const result = createSamplingResultFromLegacy(legacyResult, {
      stepId: stepContext.stepId,
      budgetSnapshot: stepContext.budgetSnapshot,
    });
    if (legacyResult && typeof legacyResult === 'object') samplingResults.set(legacyResult, result);
    return Object.freeze({
      legacyResult,
      result,
      stepContext,
    });
  }
}

module.exports = { SamplingService, getSamplingResult };
