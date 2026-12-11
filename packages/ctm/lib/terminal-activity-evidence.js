'use strict';

const { EVIDENCE, AGENT_OUTPUT } = require('./session-status-ledger');

function isUiRefreshActivitySource(source) {
  const text = String(source || '').toLowerCase();
  return text.includes('ui-refresh');
}

function shouldRecordProviderBusyStatusEvidence(source) {
  return !isUiRefreshActivitySource(source);
}

function ptyRuntimeActivityDecision({
  activeChunk = false,
  statusOnlyChunk = false,
  busyStatusChunk = false,
  waitingForInput = false,
  suppressedUiRefreshChunk = false,
  suppressedInputEchoChunk = false,
  restoreActivitySuppressed = false,
} = {}) {
  const activityChunk = !!activeChunk
    && !suppressedUiRefreshChunk
    && !suppressedInputEchoChunk
    && !(statusOnlyChunk && waitingForInput && !busyStatusChunk);
  return {
    activityChunk,
    runtimeActivityChunk: activityChunk && !restoreActivitySuppressed,
  };
}

// The ONE classifier for PTY chunks. Pure: decides the ledger kind from
// shape + provenance. The provenance flags are computed by the caller (server feed sites).
//   busy-line shape wins even if viewer-provoked (a live spinner repaint is still agent work);
//   ready-composer shape is a CLOSE candidate only when !viewerProvoked (a repaint of an old prompt
//   is not new evidence); otherwise words with no suppression flag -> 'agent:output' (renews a
//   lease, never opens a turn); everything else -> viewer output.
function classifyPtyChunk({
  detector = null,
  chunk = '',
  stripped = null,
  waitingForInput = false,
  uiRefreshSuppressed = false,
  inputEchoSuppressed = false,
  mouseProvoked = false,
  viewerProvoked = false,
} = {}) {
  const raw = typeof chunk === 'string' ? chunk : '';
  const text = typeof stripped === 'string' ? stripped : raw.replace(/\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, '');
  if (!raw && !text) return { kind: null, agentOutput: false };
  const call = (name, arg) => {
    const fn = detector && detector[name];
    return typeof fn === 'function' ? !!fn.call(detector, arg) : false;
  };
  if (!uiRefreshSuppressed && call('isBusyStatusChunk', raw)) {
    return { kind: EVIDENCE.AGENT_BUSY_LINE, agentOutput: true };
  }
  if (!viewerProvoked && !uiRefreshSuppressed && !mouseProvoked
    && (call('detectReadyComposer', raw) || call('detectTurnFinished', raw))) {
    return { kind: EVIDENCE.AGENT_READY_COMPOSER, agentOutput: false };
  }
  if (!text.trim()) return { kind: null, agentOutput: false };
  const activeChunk = detector && typeof detector.isActiveChunk === 'function'
    ? !!detector.isActiveChunk(raw)
    : text.trim().length > 2;
  const decision = ptyRuntimeActivityDecision({
    activeChunk,
    statusOnlyChunk: call('isStatusOnlyChunk', raw),
    busyStatusChunk: false,
    waitingForInput,
    suppressedUiRefreshChunk: uiRefreshSuppressed,
    suppressedInputEchoChunk: inputEchoSuppressed,
  });
  if (decision.activityChunk && !mouseProvoked && !viewerProvoked) {
    return { kind: AGENT_OUTPUT, agentOutput: true };
  }
  return { kind: EVIDENCE.VIEWER_OUTPUT, agentOutput: false };
}

module.exports = {
  classifyPtyChunk,
  isUiRefreshActivitySource,
  ptyRuntimeActivityDecision,
  shouldRecordProviderBusyStatusEvidence,
};
