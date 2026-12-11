'use strict';

const { viewerKey } = require('./aggregate-state');
const { explainInputAuthority } = require('./aggregate-obligations');

const HARD_REJECTION_REASONS = new Set([
  'not-owner',
  'hidden',
  'stale-authority-generation',
  'resume_generation_mismatch',
  'process_generation_mismatch',
]);

function wireReason(reason) {
  return String(reason || 'input_authority_pending').replaceAll('-', '_');
}

function createSessionInputAuthority({ registry, recordDiagnostic = () => {} } = {}) {
  if (!registry
      || typeof registry.dispatchSync !== 'function'
      || typeof registry.snapshot !== 'function') {
    throw new Error('SessionInputAuthority requires a synchronous runtime registry');
  }
  let observations = 0;
  let rejected = 0;
  let skipped = 0;

  // A throwing dispatch must never
  // escape to a provider-lifecycle call site (PTY spawn/adopt/exit handlers), and must never
  // leave the caller believing the observation landed.
  function safeDispatch(eventType, run) {
    try {
      return run();
    } catch (error) {
      /* REPORT: aggregate dispatch failed -- provider truth stays stale until the next observation, caller continues */
      return { status: 'rejected', violations: [{ code: 'dispatch-threw', eventType }] };
    }
  }

  function state(sessionId) {
    return registry.snapshot(String(sessionId || ''));
  }

  // The wire launch generation (`_launchPlanGeneration`, per
  // session id, reset to 1 on every relaunch) and this authority's earlier WeakMap fallback
  // (also starting at 1) shared one numeric space in `state.provider.processGeneration`, which
  // the aggregate keys by sessionId and never resets -- a relaunched session's real generation
  // 1 collided with (or fell stale behind) an earlier fallback generation and got rejected
  // forever, pinning `provider.status` at 'exited'. `provider.processGeneration` is now a
  // PRIVATE id this authority owns end to end: 'ready' always advances it by one from whatever
  // the aggregate currently holds, and 'exited' only ever closes out a generation THIS
  // authority itself opened with a 'ready' (never the wire's own generation numbering).
  function observeProvider({ sessionId, status } = {}) {
    observations += 1;
    const snapshot = state(sessionId);
    // The PTY's own onExit already moved the provider to 'exited' --
    // a park site re-dispatching the same exited status afterward is not a new observation
    // and must not count as skipped or emit the misleading no-ready-observed diagnostic.
    if (status === 'exited' && snapshot?.provider?.status === 'exited') {
      return { status: 'noop' };
    }
    const current = Number(snapshot?.provider?.processGeneration || 0);
    const generation = status === 'ready'
      ? current + 1
      : (current > 0 && snapshot?.provider?.status === 'ready' ? current : 0);
    if (!Number.isSafeInteger(generation) || generation <= 0) {
      skipped += 1;
      recordDiagnostic(sessionId, 'terminal-input-authority-skipped', {
        reason: 'no-ready-observed',
        status: String(status || '').slice(0, 32),
      });
      return { status: 'skipped', violations: [{ code: 'no-ready-observed' }] };
    }
    const receipt = safeDispatch('provider-observed', () => registry.dispatchSync(String(sessionId || ''), {
      type: 'provider-observed',
      processGeneration: generation,
      status,
    }));
    if (receipt.status === 'rejected') {
      rejected += 1;
      recordDiagnostic(sessionId, 'terminal-input-authority-rejected', {
        violation: String(receipt.violations?.[0]?.code || 'unknown').slice(0, 64),
        status: String(status || '').slice(0, 32),
      });
    }
    return receipt;
  }

  function enabled(sessionId, client, facts = {}) {
    const snapshot = state(sessionId);
    if (!snapshot) return false;
    const key = viewerKey(client?.clientId, client?.socketGeneration);
    return explainInputAuthority(snapshot, key, facts).length === 0;
  }

  function explain(sessionId, client, facts = {}) {
    const snapshot = state(sessionId);
    if (!snapshot) return ['not-owner'];
    return explainInputAuthority(
      snapshot,
      viewerKey(client?.clientId, client?.socketGeneration),
      facts,
    );
  }

  function admit(sessionId, client, facts = {}) {
    if (facts.inputChannel !== 'terminal') {
      return Object.freeze({
        outcome: 'allowed', allowed: true, reason: 'not_terminal', reasons: [], complete: true,
      });
    }
    const snapshot = state(sessionId);
    const key = viewerKey(client?.clientId, client?.socketGeneration);
    const viewer = snapshot
      ? Object.values(snapshot.viewers || {}).find(row => row.connected && row.viewerKey === key)
      : null;
    if (!viewer) {
      return Object.freeze({
        outcome: 'rejected', allowed: false, reason: 'unknown_viewer',
        reasons: Object.freeze(['unknown-viewer']), complete: false,
      });
    }
    const blocking = explainInputAuthority(snapshot, key, { ...facts, enforceAttempt: true });
    if (blocking.length === 0) {
      return Object.freeze({
        outcome: 'allowed', allowed: true, reason: 'lease_granted',
        reasons: Object.freeze([]), complete: true,
      });
    }
    const hardReason = blocking.find(reason => HARD_REJECTION_REASONS.has(reason));
    const outcome = hardReason ? 'rejected' : 'held';
    return Object.freeze({
      outcome,
      allowed: false,
      reason: wireReason(hardReason || blocking[0]),
      reasons: Object.freeze([...blocking]),
      complete: true,
    });
  }

  function status() {
    return Object.freeze({
      schemaVersion: 1,
      authority: 'aggregate',
      observations,
      rejected,
      skipped,
    });
  }

  function diagnostics(sessionId) {
    const runtime = typeof registry.diagnostics === 'function'
      ? registry.diagnostics(sessionId)
      : { registry: {}, projection: null };
    return Object.freeze({ ...runtime, inputAuthority: status() });
  }

  return Object.freeze({
    admit,
    diagnostics,
    enabled,
    explain,
    observeProvider,
    status,
  });
}

module.exports = { createSessionInputAuthority };
