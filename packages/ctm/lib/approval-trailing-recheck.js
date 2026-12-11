'use strict';

// Owns the one-per-session trailing scan that closes the edge-triggered approval race:
// a valid widget can arrive during verification and then emit no more PTY bytes. This module
// never approves anything itself; it requests a fresh viewport read and reruns the caller's
// detector and gate before emitting the ordinary approval-alert.
function createApprovalTrailingRecheck(deps = {}) {
  const pending = new Map(); // sessionId -> { timer, dueAt }
  const now = deps.now || Date.now;
  const setTimer = deps.setTimer || setTimeout;
  const clearTimer = deps.clearTimer || clearTimeout;

  function cancel(sessionId) {
    const current = pending.get(sessionId);
    if (!current) return false;
    clearTimer(current.timer);
    pending.delete(sessionId);
    return true;
  }

  async function run(sessionId) {
    const entry = deps.getEntry(sessionId);
    if (!entry) return;
    await deps.awaitQueue(sessionId);
    const text = deps.getText(entry);
    const { detected, providerId } = deps.detectApproval(text);
    if (!detected) return;
    const decision = evaluate(sessionId, entry, text, {
      source: 'verify-trailing-edge', providerId, logMiss: true,
    });
    if (!decision.ok) return;
    deps.postAlert({
      type: 'approval-alert', sessionId, providerId, text, source: 'verify-trailing-edge',
    });
  }

  function schedule(sessionId, entry, options = {}) {
    if (!entry || deps.getEntry(sessionId) !== entry) return false;
    const at = now();
    const dueAt = options.immediate === true
      ? at + 1
      : Math.max(at + 1, Number(entry.state.verifyUntil || 0) + 1);
    const prior = pending.get(sessionId);
    if (prior && prior.dueAt <= dueAt) return false;
    if (prior) clearTimer(prior.timer);
    const timer = setTimer(() => {
      const current = pending.get(sessionId);
      if (!current || current.timer !== timer) return;
      pending.delete(sessionId);
      run(sessionId).catch((error) => deps.reportError('approval-trailing-recheck', error));
    }, Math.max(1, dueAt - at));
    if (typeof timer.unref === 'function') timer.unref();
    pending.set(sessionId, { timer, dueAt });
    return true;
  }

  function evaluate(sessionId, entry, text, options = {}) {
    const decision = deps.gateApproval(entry, text);
    if (decision.ok) return decision;
    if (options.logMiss) {
      deps.logGateMiss(sessionId, decision.reason, {
        source: options.source || 'realtime',
        providerId: options.providerId,
        rawDetected: true,
        rawText: text,
      });
    }
    if (decision.reason === 'verify-window') schedule(sessionId, entry);
    return decision;
  }

  function verifyStarted(sessionId, entry, windowMs) {
    entry.state.verifyUntil = now() + (windowMs || 500);
    if (pending.has(sessionId)) schedule(sessionId, entry);
  }

  function verifyEnded(sessionId, entry, failed, cooldownMs) {
    entry.state.verifyUntil = 0;
    if (failed) {
      cancel(sessionId);
      entry.state.cooldownUntil = now() + cooldownMs;
    } else if (pending.has(sessionId)) {
      schedule(sessionId, entry, { immediate: true });
    }
  }

  return { cancel, evaluate, verifyStarted, verifyEnded };
}

module.exports = { createApprovalTrailingRecheck };
