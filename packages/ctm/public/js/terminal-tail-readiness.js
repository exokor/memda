'use strict';

(function initTerminalTailReadiness(root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.TerminalTailReadiness = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function buildTerminalTailReadiness() {
  function whole(value) {
    return Number.isSafeInteger(value) && value >= 0 ? value : 0;
  }

  function syncing(reason, lag = 0) {
    return Object.freeze({ state: 'syncing', reason, sourceLag: whole(lag) });
  }

  function invalidCounter(value) {
    return value != null && (!Number.isSafeInteger(value) || value < 0);
  }

  function deriveTerminalTailReadiness(input = {}) {
    if (['localViewportY', 'localBaseY', 'pendingWrites', 'sourceHwm', 'receivedHwm',
      'appliedHwm', 'paintedHwm'].some((key) => invalidCounter(input[key]))) {
      return syncing('invalid-input');
    }
    const viewport = whole(input.localViewportY);
    const base = whole(input.localBaseY);
    if (base > viewport) {
      return Object.freeze({ state: 'local-scrollback', localRowsBehind: base - viewport });
    }
    const activationPhase = String(input.activationPhase || '');
    if (input.degraded === true
        || activationPhase === 'degraded' || activationPhase === 'cancelled' || activationPhase === 'refused') {
      return Object.freeze({
        state: 'degraded', reason: 'catchup-timeout', retryAllowed: input.retryAllowed === true,
      });
    }
    const source = whole(input.sourceHwm);
    const received = whole(input.receivedHwm);
    const applied = whole(input.appliedHwm);
    const painted = whole(input.paintedHwm);
    let blocked = null;
    if (input.currentGeometryTuple !== true) blocked = syncing('geometry-stale');
    else if (activationPhase !== 'ready') blocked = syncing('activation-pending');
    else if (whole(input.pendingWrites) > 0) blocked = syncing('pending-writes', whole(input.pendingWrites));
    else if (input.applyGap === true) blocked = syncing('apply-gap');
    else if (source > received) blocked = syncing('receive-lag', source - received);
    else if (received > applied) blocked = syncing('apply-lag', received - applied);
    else if (applied > painted) blocked = syncing('paint-lag', applied - painted);
    else if (input.catchupInFlight === true) blocked = syncing('catchup-in-flight');
    if (blocked && input.syncTimedOut === true) {
      return Object.freeze({
        state: 'degraded', reason: 'catchup-timeout', retryAllowed: input.retryAllowed === true,
      });
    }
    if (blocked) return blocked;
    return Object.freeze({ state: 'at-latest' });
  }

  function terminalTailPresentation(readiness = {}) {
    switch (readiness.state) {
      case 'local-scrollback':
        return Object.freeze({
          visible: true, disabled: false, label: 'Jump to bottom', action: 'scroll-local',
          title: 'Show the newest output already loaded in this terminal.',
        });
      case 'syncing':
      case 'degraded':
        return Object.freeze({ visible: false, disabled: true, label: '', action: 'none', title: '' });
      default:
        return Object.freeze({ visible: false, disabled: true, label: '', action: 'none', title: '' });
    }
  }

  return Object.freeze({ deriveTerminalTailReadiness, terminalTailPresentation });
});
