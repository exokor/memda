'use strict';

const { WORKFLOW_STORE_OPERATIONS } = require('./workflow-store-contract');

function createWorkflowStore({ brain = null, runEmbedded = null, writeBrain = null } = {}) {
  const embedded = brain && process.env.MEMDA_PROCESS_ROLE !== 'memda-daemon';
  const invoke = embedded
    ? async (operation, payload) => {
      if (typeof runEmbedded !== 'function') {
        throw new Error('Embedded workflow store requires runEmbedded');
      }
      return runEmbedded(brain, operation, payload);
    }
    : async (operation, payload) => {
      if (!WORKFLOW_STORE_OPERATIONS.has(operation)) {
        const error = new Error(`Workflow store operation not allowed: ${operation}`);
        error.code = 'MEMDA_WORKFLOW_STORE_FORBIDDEN';
        throw error;
      }
      if (typeof writeBrain !== 'function') {
        throw new Error('Remote workflow store requires writeBrain');
      }
      return writeBrain('workflowStoreOperation', [operation, payload], {
        timeoutMs: 15_000,
      });
    };

  return {
    createDecision: input => invoke('createDecision', { input }),
    decideRun: (runId, type, choice) => invoke('decideRun', { runId, type, choice }),
    finishRun: (runId, status) => invoke('finishRun', { runId, status }),
    getSessionConsent: (sessionId, workflowId) => invoke('getSessionConsent', { sessionId, workflowId }),
    hasNodeRun: input => invoke('hasNodeRun', input),
    recordAttributedSignal: input => invoke('recordAttributedSignal', { input }),
    recordNodeRun: input => invoke('recordNodeRun', { input }),
    resolvePolicy: (workflow, node, options) => invoke('resolvePolicy', { workflow, node, options }),
    setDeliveryResult: (runId, result) => invoke('setDeliveryResult', { runId, result }),
    setSessionConsent: (sessionId, workflowId, choice) => invoke('setSessionConsent', { sessionId, workflowId, choice }),
    startRun: (workflowId, options) => invoke('startRun', { workflowId, options }),
  };
}

module.exports = { OPERATIONS: WORKFLOW_STORE_OPERATIONS, createWorkflowStore };
