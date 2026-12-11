'use strict';

const { WORKFLOW_STORE_OPERATIONS } = require('../lib/workflow-store-contract');
const service = require('./workflow-service');

function runWorkflowStoreOperation(brain, operation, payload = {}) {
  if (!WORKFLOW_STORE_OPERATIONS.has(operation)) {
    const error = new Error(`Workflow store operation not allowed: ${operation}`);
    error.code = 'MEMDA_WORKFLOW_STORE_FORBIDDEN';
    throw error;
  }
  switch (operation) {
    case 'startRun':
      return service.startRun(brain, payload.workflowId, payload.options || {});
    case 'getSessionConsent':
      return service.getSessionConsent(brain, payload.sessionId, payload.workflowId);
    case 'createDecision':
      return service.createDecision(brain, payload.input || {});
    case 'decideRun':
      return service.decideRun(brain, payload.runId, payload.type, payload.choice);
    case 'setSessionConsent':
      return service.setSessionConsent(brain, payload.sessionId, payload.workflowId, payload.choice);
    case 'recordNodeRun':
      return service.recordNodeRun(brain, payload.input || {});
    case 'resolvePolicy':
      return service.resolvePolicy(brain, payload.workflow, payload.node, payload.options || {});
    case 'setDeliveryResult':
      return service.setDeliveryResult(brain, payload.runId, payload.result || {});
    case 'recordAttributedSignal':
      return service.recordAttributedSignal(brain, payload.input || {});
    case 'finishRun':
      return service.finishRun(brain, payload.runId, payload.status);
    case 'hasNodeRun': {
      const row = brain.getDb().prepare(`SELECT 1 FROM routing_workflow_node_runs
        WHERE run_id=? AND node_id=? AND attempt=? AND arm_role=?`).get(
        payload.runId,
        payload.nodeId,
        payload.attempt,
        payload.armRole || 'champion',
      );
      return !!row;
    }
    default:
      throw new Error(`Unhandled workflow store operation: ${operation}`);
  }
}

module.exports = { runWorkflowStoreOperation };
