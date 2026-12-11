'use strict';

const fs = require('node:fs');
const { operationDir, readOperation, createSurvivingOwnerRecovery } = require('./surviving-owner-recovery');
const { createRecoveryProductionAdapters } = require('./recovery-production-adapters');
const { waitFor } = require('../../../tools/wait-for');

function createSurvivingOwnerBootstrap(options) {
  const { dataDir, log = console.warn, onSkip = () => {} } = options;
  const adapters = createRecoveryProductionAdapters(options);
  const recovery = createSurvivingOwnerRecovery({ dataDir, ...adapters });
  let loaded = false, unresolved = false, failed = false, lastReason = '';
  const loading = (async () => {
    let names;
    try { names = await fs.promises.readdir(operationDir(dataDir)); }
    catch (error) { if (error.code === 'ENOENT') { loaded = true; return; } throw error; }
    for (const name of names.filter((name) => name.endsWith('.json'))) {
      const operation = await readOperation(dataDir, name.slice(0, -5));
      if (operation.stage === 'completed') continue;
      unresolved = true;
    }
    loaded = true;
  })().catch((error) => { failed = true; loaded = true; unresolved = true; log(`[owner-recovery] pending: ${error.message}`); });
  // Registry memberships are repairable hints, not a complete protection set.
  // One pending operation fences the whole boot maintenance wave until proof
  // of completion; running providers and read/view paths remain untouched.
  function protectsSession() { return !loaded || failed || unresolved; }
  function assertAdmission() {
    if (protectsSession()) throw Object.assign(new Error('Session is preserved by pending owner recovery'), { code: 'OWNER_RECOVERY_PENDING', status: 409 });
  }
  // `(id, task)` are accepted for the skip DIAGNOSTIC only -- callers
  // (server.js _startDeferredRestoreSession/_Attempt/Now) have always passed them and were silently
  // ignored. The fence VERDICT is unchanged and never inspects them: it is still exactly
  // "is any owner-recovery operation still pending?".
  function admissionResult(id, task) {
    try { assertAdmission(); return null; }
    catch (error) {
      if (error.code !== 'OWNER_RECOVERY_PENDING') throw error;
      onSkip('OwnerRecoveryFence', id || task?.session_id || '', null);
      return { ok: false, status: 'blocked', code: 'owner_recovery_pending', reason: 'owner_recovery_pending', retryable: true, message: error.message };
    }
  }
  function rejectRequest(ws, request) {
    const denied = admissionResult();
    if (denied && ws?.readyState === 1) options.send?.(ws, { type: 'error', id: request?.id, ...denied });
    return denied;
  }
  // The maintenance wave probes every surviving host. Include a successor
  // published mid-handoff even before the next operation read observes it.
  function protectsHost() { return protectsSession(); }
  function protectsSocket() { return protectsSession(); }
  async function step() {
    await loading;
    if (!unresolved) return { status: 'idle' };
    if (failed) return { status: 'pending', reason: 'operation-unreadable' };
    try {
      const result = await recovery.bootstrap();
      if (result.status === 'completed' || result.status === 'idle') unresolved = false;
      if (result.reason !== lastReason) { lastReason = result.reason; log(`[owner-recovery] ${result.status}: ${result.reason || 'complete'}`); }
      return result;
    } catch (error) {
      if (lastReason !== error.message) { lastReason = error.message; log(`[owner-recovery] pending: ${error.message}`); }
      return { status: 'pending', reason: error.code || 'evidence-unavailable' };
    }
  }
  async function waitForStatus(acceptedStatuses) {
    await loading;
    // A bounded polling turn never grants permission. Waiting for an operator
    // receipt may span turns; storage/host errors leave recipes and hosts intact.
    while (unresolved) {
      try {
        return await waitFor(async () => { const result = await step(); return acceptedStatuses.includes(result.status) ? result : false; }, { timeoutMs: 30_000, intervalMs: 500, label: 'owner recovery evidence' });
      } catch (error) { log(`[owner-recovery] still pending: ${error.message}`); }
    }
    return { status: 'idle' };
  }
  return { ready: loading, beforeRestore: () => waitForStatus(['ready-to-adopt', 'completed', 'idle']), afterAdopt: () => waitForStatus(['completed', 'idle']), assertAdmission, admissionResult, rejectRequest, protectsHost, protectsSocket, protectsSession };
}

module.exports = { createSurvivingOwnerBootstrap };
