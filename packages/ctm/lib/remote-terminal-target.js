'use strict';

const attemptOwners = new WeakMap();

// The delivery target's process identity: a PTY session's ptyProcess, or an ACP (DeepSeek Harness)
// session's `_acpProcess` token — set once per child by lib/session-create/dsh-session.js and cleared when
// the child exits — so a replaced or dead ACP child retires the target exactly like a replaced PTY.
function targetProcessOf(session) {
  return session?.ptyProcess || session?._acpProcess || null;
}

function captureRemoteTerminalTarget(sessionId, session, sessionSource, getProcessGeneration) {
  const getSession = typeof sessionSource === 'function' ? sessionSource : id => sessionSource?.get(id);
  const originalSession = session && typeof session === 'object' ? session : null;
  const originalPtyProcess = targetProcessOf(originalSession);
  const originalGeneration = originalSession && typeof getProcessGeneration === 'function'
    ? getProcessGeneration(originalSession)
    : null;
  let targetRetired = false;
  let attemptRetired = false;
  const isCurrent = () => {
    if (targetRetired) return false;
    if (!originalSession || !originalPtyProcess || typeof getSession !== 'function') {
      targetRetired = true;
      return false;
    }
    const current = getSession(sessionId);
    const matches = current === originalSession
      && targetProcessOf(current) === originalPtyProcess
      && typeof getProcessGeneration === 'function'
      && getProcessGeneration(current) === originalGeneration;
    if (!matches) targetRetired = true;
    return matches;
  };
  const isExecutionCurrent = attempt => {
    if (attemptRetired || !isCurrent()) return false;
    if (!attempt || !attempt.ownsInitialSession()) {
      attemptRetired = true;
      return false;
    }
    return true;
  };
  // A pure-read breakdown of the same
  // three identity comparisons `isCurrent` makes, for the observer's stopped diagnostic. It never
  // sets `targetRetired`, so a caller may explain a target and still write to it.
  const explain = () => {
    const current = typeof getSession === 'function' ? getSession(sessionId) : null;
    return Object.freeze({
      session: !!originalSession && current === originalSession,
      process: !!originalPtyProcess && targetProcessOf(current) === originalPtyProcess,
      generation: typeof getProcessGeneration === 'function' && getProcessGeneration(current) === originalGeneration,
    });
  };
  return Object.freeze({
    session: originalSession,
    ptyProcess: originalPtyProcess,
    generation: originalGeneration,
    isCurrent,
    isExecutionCurrent,
    explain,
    wasReplaced: () => targetRetired,
    wasAttemptRetired: () => attemptRetired,
  });
}

function acquireRemoteTerminalAttempt(session) {
  if (!session || typeof session !== 'object') return null;
  const token = Object.freeze({});
  attemptOwners.set(session, token);
  session._remoteTerminalSubmissionInFlight = true;
  return Object.freeze({
    ownsInitialSession: () => attemptOwners.get(session) === token,
    release() {
      if (attemptOwners.get(session) !== token) return false;
      attemptOwners.delete(session);
      session._remoteTerminalSubmissionInFlight = false;
      return true;
    },
  });
}

function terminalTargetReplacedResult(messageId, source, recordOriginalStatus) {
  const message = 'The terminal session changed during delivery. Check the original session before retrying.';
  if (messageId && typeof recordOriginalStatus === 'function') {
    recordOriginalStatus({ reason: 'terminal_target_replaced', retryable: false, message, source });
  }
  return {
    ok: false,
    error: 'terminal_target_replaced',
    reason: 'terminal_target_replaced',
    retryable: false,
    message,
    submission_id: messageId || undefined,
    submission_status: messageId ? 'needs_attention' : undefined,
  };
}

function terminalInputRefusal({ isTerminalTargetCurrent, isTerminalAttemptCurrent } = {}) {
  if (typeof isTerminalTargetCurrent === 'function' && !isTerminalTargetCurrent()) {
    return { durableInputPhase: 'refused', reason: 'terminal_target_replaced' };
  }
  if (typeof isTerminalAttemptCurrent === 'function' && !isTerminalAttemptCurrent()) {
    return { durableInputPhase: 'refused', reason: 'terminal_attempt_replaced' };
  }
  return null;
}

function isTerminalExecutionCurrent(isTerminalTargetCurrent, isTerminalAttemptCurrent) {
  return !terminalInputRefusal({ isTerminalTargetCurrent, isTerminalAttemptCurrent });
}

function guardTargetWrite(isTerminalTargetCurrent, write) {
  return data => {
    if (typeof isTerminalTargetCurrent === 'function' && !isTerminalTargetCurrent()) {
      return { posted: false, inputSeq: 0 };
    }
    return write(data);
  };
}

async function writeRemoteTerminalInput(inputOptions = {}) {
  const { handleInput, request, message, isTerminalTargetCurrent, isTerminalAttemptCurrent, rootWritePermit } = inputOptions;
  const staleReason = () => {
    if (!isTerminalTargetCurrent()) return 'terminal_target_replaced';
    return isTerminalAttemptCurrent && !isTerminalAttemptCurrent() ? 'terminal_attempt_replaced' : '';
  };
  const before = staleReason();
  if (before) return { ok: false, reason: before };
  const handleOptions = {
    authenticatedRemote: true,
    isTerminalTargetCurrent,
    isTerminalAttemptCurrent,
    // CTM's OWN submissions (`automatedSource` from AUTOMATED_SOURCES) must reach
    // lib/terminal-input-prepared.js so they never clear a wait. Always a string, '' for owner input.
    automatedSource: String(inputOptions.automatedSource || ''),
  };
  if (Object.prototype.hasOwnProperty.call(inputOptions, 'rootWritePermit')) {
    handleOptions.rootWritePermit = rootWritePermit;
  }
  const result = await handleInput(request, message, handleOptions);
  const after = staleReason();
  if (after) return { ok: false, reason: after };
  if (result?.durableInputPhase === 'refused') {
    const reason = String(result.reason || '').replace(/^terminal_input_/, '').replace(/-/g, '_');
    return { ok: false, reason };
  }
  return { ok: true };
}

module.exports = {
  acquireRemoteTerminalAttempt,
  captureRemoteTerminalTarget,
  terminalTargetReplacedResult,
  terminalInputRefusal,
  isTerminalExecutionCurrent,
  guardTargetWrite,
  writeRemoteTerminalInput,
};
