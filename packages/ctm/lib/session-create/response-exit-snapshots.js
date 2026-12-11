'use strict';
// The EXIT SNAPSHOT helpers of the session-create response
// runtime — the approval-transition clean-snapshot scheduler, the pending-for-exit predicate and the
// two pre-exit snapshots — moved verbatim out of lib/session-create/response.js. A FACTORY: the only
// thing these close over is the injected `runtime`, passed in explicitly.

function createExitSnapshots(runtime) {

  function _clearApprovalTransitionSnapshotTimer() {
      if (runtime.session._approvalTransitionSnapshotTimer) {
        clearTimeout(runtime.session._approvalTransitionSnapshotTimer);
        runtime.session._approvalTransitionSnapshotTimer = null;
      }
    }

  function _approvalTransitionSnapshotPendingForExit() {
      const deliveredAt = Number(runtime.session._approvalTransitionSnapshotDeliveredAt || 0);
      const recentlyDelivered = deliveredAt > 0 && Date.now() - deliveredAt < 2000;
      return !!(
        runtime.session._approvalTransitionDirty
        || runtime.session._approvalTransitionUntil
        || runtime.session._approvalTransitionSnapshotTimer
        || runtime.session._approvalTransitionSnapshotInFlight
        || runtime.session._approvalTransitionExitPending
        || recentlyDelivered
      );
    }

  function _scheduleApprovalTransitionCleanSnapshot(opts = {}) {
      runtime.session._approvalTransitionDirty = true;
      // A continuous TUI stream must not slide this deadline forever. The first
      // suppressed batch owns the bounded transition+settle timer; later batches
      // only mark the same authoritative snapshot dirty.
      if (runtime.session._approvalTransitionSnapshotTimer) return;

      const settleMs = Number.isFinite(opts.settleMs)
        ? Math.max(0, opts.settleMs)
        : runtime.APPROVAL_TRANSITION_SNAPSHOT_SETTLE_MS;
      const transitionUntil = Number(runtime.session._approvalTransitionUntil || 0);
      const baseDelay = opts.immediate ? 0 : Math.max(0, transitionUntil - Date.now());
      runtime.session._approvalTransitionSnapshotTimer = setTimeout(() => {
        runtime.session._approvalTransitionSnapshotTimer = null;
        if (!runtime.sessionRegistry.has(runtime.id)) return;
        if (!runtime.session._approvalTransitionDirty && !runtime.session._approvalTransitionUntil) return;
        runtime.session._approvalTransitionSnapshotInFlight = true;
        runtime._sendCleanSnapshot(runtime.id, () => {
          runtime.session._approvalTransitionSnapshotInFlight = false;
          runtime.session._approvalTransitionSnapshotDeliveredAt = Date.now();
          // Exit owns the final authoritative repaint once it observes any
          // approval transition. Keep the latch intact until that repaint lands.
          if (runtime.session._approvalTransitionExitPending) return;
          runtime.session._approvalTransitionUntil = null;
          runtime.session._approvalTransitionDirty = false;
        }, { restoreSource: 'clean-snapshot', reason: 'approval-transition' });
      }, baseDelay + settleMs);
      if (runtime.session._approvalTransitionSnapshotTimer && typeof runtime.session._approvalTransitionSnapshotTimer.unref === 'function') {
        runtime.session._approvalTransitionSnapshotTimer.unref();
      }
    }

  function _sendApprovalTransitionSnapshotBeforeExit(onDone, opts = {}) {
      if (!_approvalTransitionSnapshotPendingForExit()) {
        if (onDone) onDone();
        return;
      }
      runtime.session._approvalTransitionExitPending = true;
      _clearApprovalTransitionSnapshotTimer();
      runtime.session._approvalTransitionUntil = null;
      runtime.session._approvalTransitionDirty = false;
      runtime._sendCleanSnapshot(runtime.id, () => {
        runtime.session._approvalTransitionSnapshotInFlight = false;
        runtime.session._approvalTransitionSnapshotDeliveredAt = 0;
        runtime.session._approvalTransitionExitPending = false;
        if (!onDone) return;
        // The snapshot and exit payload share one WebSocket. If exit follows in
        // the same server turn, the browser can switch to Overview before its
        // terminal writer paints the final approval result. Give that queued
        // snapshot one short paint window before retiring the live session.
        const paintTimer = setTimeout(onDone, 250);
        if (paintTimer && typeof paintTimer.unref === 'function') paintTimer.unref();
      }, {
        restoreSource: 'approval-transition-before-exit',
        reason: 'approval-transition-before-exit',
        timeoutMs: 7000,
        queueWaitTimeoutMs: 5000,
        exitCode: opts.exitCode,
        signal: opts.signal,
      });
    }

  function _sendFinalCleanSnapshotBeforeExit(onDone, opts = {}) {
      const finalAgentType = runtime.detectAgentType(runtime.session.cmd || '');
      if (finalAgentType !== 'codex' && finalAgentType !== 'claude') {
        if (onDone) onDone();
        return;
      }
      const hasLiveClient = (runtime.session.clients || []).some((client) => client && client.readyState === 1);
      if (!hasLiveClient) {
        if (onDone) onDone();
        return;
      }

      // If the final Codex burst crossed the output budget, raw bytes may have
      // been intentionally suppressed while a delayed repair snapshot was armed.
      // Exit must turn that delayed recovery into a hard barrier before the
      // headless terminal is destroyed, otherwise the visible terminal can miss
      // the final "What changed / Verified" summary.
      if (runtime._outputBudgetResetTimer) {
        clearTimeout(runtime._outputBudgetResetTimer);
        runtime._outputBudgetResetTimer = null;
      }
      runtime._outputBudgetUsed = 0;
      runtime._budgetSnapshotPending = false;
      runtime._budgetSerializeRequested = false;
      runtime._budgetSnapshotPendingSince = 0;
      runtime._budgetDirtyNotified = false;
      runtime._postSnapshotBuffer = '';
      runtime._releaseSupersededCodexComposerSemanticHold();
      runtime._sendCleanSnapshot(runtime.id, onDone, {
        restoreSource: finalAgentType === 'codex' ? 'codex-final-exit' : 'claude-final-exit',
        reason: finalAgentType === 'codex' ? 'codex-final-exit' : 'claude-final-exit',
        timeoutMs: 12000,
        queueWaitTimeoutMs: 10000,
        exitCode: opts.exitCode,
        signal: opts.signal,
      });
    }
  return {
    clearApprovalTransitionSnapshotTimer: _clearApprovalTransitionSnapshotTimer,
    approvalTransitionSnapshotPendingForExit: _approvalTransitionSnapshotPendingForExit,
    scheduleApprovalTransitionCleanSnapshot: _scheduleApprovalTransitionCleanSnapshot,
    sendApprovalTransitionSnapshotBeforeExit: _sendApprovalTransitionSnapshotBeforeExit,
    sendFinalCleanSnapshotBeforeExit: _sendFinalCleanSnapshotBeforeExit,
  };
}

module.exports = { createExitSnapshots };
