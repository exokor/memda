(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.TerminalWriteOutcome = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  function normalize(status, generation) {
    const value = String(status || 'canceled');
    return {
      status: value === 'complete' ? 'parsed' : value === 'timeout' ? 'timed_out' : value,
      generation: Math.max(0, Number(generation) || 0),
    };
  }

  function shouldApply(outcome, liveGeneration) {
    const row = outcome || {};
    return row.status === 'parsed'
      && Number(row.generation || 0) === Number(liveGeneration || 0);
  }

  function timeoutDecision(generation) {
    return {
      nextGeneration: Math.max(0, Number(generation) || 0) + 1,
      requiresAuthoritativeRecovery: true,
      stopChunkSequence: true,
    };
  }

  // The client abandoned writes of generation N and needs the
  // authoritative viewport back -- a fact only the client knows, not an inference about
  // the server.
  function applyTimeout(session, source, writeGeneration, requestKeyframe, armWatchdog) {
    if (!session?.writer) return false;
    const liveGeneration = Math.max(1, Number(session.writer._writeGeneration || 0));
    if (liveGeneration !== Number(writeGeneration || 0)) return false;
    const decision = timeoutDecision(writeGeneration);
    session.writer._writeGeneration = decision.nextGeneration;
    session._terminalPresentationRuntime?.startGeneration?.(decision.nextGeneration);
    session._terminalWriteTimedOutAt = Date.now();
    session._terminalWriteTimedOutSource = String(source || 'terminal-write').slice(0, 80);
    session._needsAuthoritativeSnapshot = decision.requiresAuthoritativeRecovery === true;
    const id = session._id || session.id || '';
    if (id) {
      requestKeyframe(id, { reason: 'terminal-write-timeout' });
      armWatchdog(id, session);
    }
    return true;
  }

  function statusApplies(status, writeGeneration, liveGeneration) {
    return shouldApply(normalize(status, writeGeneration), liveGeneration);
  }

  function settleDirectWrite(status, onDone, onSettled, onError, source) {
    if (status === 'complete') { if (onDone) onDone(); return; }
    try { if (onSettled) onSettled(status); }
    catch (error) { if (onError) onError(error, { source, status }); }
  }

  return { normalize, shouldApply, timeoutDecision, applyTimeout, statusApplies, settleDirectWrite };
});
