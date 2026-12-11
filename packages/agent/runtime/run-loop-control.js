'use strict';

function createRunLoopControl({ budgetController = null, getTurnIndex, makeDirective }) {
  return {
    continue(result, options = null) {
      const followUp = options && typeof options === 'object' ? { ...options } : { reason: options || null };
      const expectedRevision = followUp.budgetRevision;
      if (expectedRevision != null && budgetController
          && expectedRevision !== budgetController.snapshot().revision) {
        const error = new Error(`stale run budget revision ${expectedRevision}`);
        error.code = 'MEMDA_BUDGET_REVISION_STALE';
        throw error;
      }
      return makeDirective('continue', result, followUp.reason || null, true, {
        followUp: { ...followUp, turnIndex: getTurnIndex() },
      });
    },
    stop(...args) {
      return makeDirective('stop', args[0], args[1] || 'completed', args.length > 0);
    },
  };
}

function continuationDecision(budgetController, directive, { turnIndex, turnLimit } = {}) {
  return budgetController?.decideFollowUp?.({
    required: true,
    reason: directive.followUp?.reason || directive.reason || 'retry',
    turnsRemaining: Math.max(0, Number(turnLimit) - (Number(turnIndex) + 1)),
    remainingWork: directive.followUp?.remainingWork || [],
  }) || null;
}

module.exports = { continuationDecision, createRunLoopControl };
