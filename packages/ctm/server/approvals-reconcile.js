'use strict';
// Hand-split under the file-size cap: the Memda permission
// RECONCILIATION subsystem — recovery paths 1 (orphan reap) and 2 (terminal mirror
// reconcile), the shared expiry-push/clear-on-close flags, the parked-permission clear
// call and the permission-bridge doctor — moved verbatim out of server/approvals.js.
// PURE move: the code below is byte-identical to its former position inside
// `createApprovals`, with every closed-over dependency passed in explicitly.

function createApprovalReconcile(deps) {
  const {
    env = process.env,
    dbModule,
    sessions,
    readRequestControlOffThread,
    isMemdaPermissionTurnLive,
    closeMemdaPermissionsForClosedRun,
    resolveMemdaApprovalLifecycle,
    runtimeApprovals,
    runtimeWorkRegistry,
    completeRuntimeTurnRecord,
    reconcileTerminalMemdaRuntimeApprovalMirrorsLib,
    buildPermissionBridgeDoctor,
    broadcastToSession,
    broadcastRuntimeWorkState,
    memdaClient,
    logger = console,
  } = deps;

  // Every
  // site that terminalizes open approval_decisions rows out from under a live
  // turn (turn-finally, orphan reap, watchdog trip) pushes a truthful
  // memda-permission-ack{status:'expired'} to the browser and asks Memda to
  // release its own in-memory park. Read fresh per call (not cached in a
  // module const) so tests can flip the env var per-case.
  function _memdaPermissionExpiryPushEnabled() {
    return env.CTM_PERMISSION_EXPIRY_PUSH !== '0';
  }
  function _memdaClearOnCloseEnabled() {
    return env.CTM_MEMDA_CLEAR_ON_CLOSE !== '0';
  }
  // Memda-side counterpart of the DB-side expiry above: releases the parked
  // `_sharedPending` Promise (PermissionService.clear()) for this session.
  // Best-effort by construction — closeMemdaPermissionsForClosedRun already
  // swallows a rejection/non-2xx here so an unreachable Memda never breaks
  // CTM's own turn teardown.
  async function _clearMemdaParkedPermissions({ sessionId, reason }) {
    const response = await memdaClient.requestJson('/api/memda/permissions/clear', {
      method: 'POST',
      body: { sessionId, reason },
    });
    if (response?.status !== 200 || !response.json) return { cleared: 0 };
    return { cleared: Number(response.json.cleared || 0) };
  }

  // --- Approval-recovery quintet, recovery path 1 ---
  // (`_memdaPermissionReconcileRunning`, the tick's once-at-a-time guard, stays in
  // server/approvals.js: it belongs to `runMemdaPermissionReconcileTick`, which was not
  // part of this block.)
  async function _reconcileOrphanedMemdaPermissions(now = Date.now()) {
    const graceMs = Math.max(30_000, Number(env.CTM_MEMDA_PERMISSION_ORPHAN_GRACE_MS || 120_000));
    const pending = await readRequestControlOffThread('pendingEscalations', { memdaOnly: true });
    const rows = Array.isArray(pending?.rows) ? pending.rows : [];
    let expired = 0;
    for (const row of rows || []) {
      if (!row.memda_request_id) continue;
      const createdAt = Date.parse(String(row.created_at || '').replace(' ', 'T') + (String(row.created_at || '').includes('Z') ? '' : 'Z'));
      if (!Number.isFinite(createdAt) || now - createdAt < graceMs) continue;
      const session = sessions.get(String(row.session_id || ''));
      if (isMemdaPermissionTurnLive(session, row)) continue;
      // The session object may already be gone by the time the 15s sweep
      // catches an orphan (Memda restart, session cleanup, etc). Broadcast is
      // best-effort by session id: closeMemdaPermissionsForClosedRun only calls
      // `broadcast` when the DB actually returned expired rows, and this
      // wrapper itself no-ops quietly if there is no live session/client to
      // push to — never throws.
      const result = await closeMemdaPermissionsForClosedRun({
        db: dbModule,
        sessionId: row.session_id,
        turnId: row.turn_id,
        requestId: row.memda_request_id,
        terminalReason: 'orphan_reconciled',
        ackReason: 'orphan_reconciled',
        pushEnabled: _memdaPermissionExpiryPushEnabled(),
        clearEnabled: _memdaClearOnCloseEnabled(),
        broadcast: (frame) => {
          const liveSession = sessions.get(String(row.session_id || ''));
          if (!liveSession) return;
          broadcastToSession(liveSession.id, liveSession, frame);
        },
        clearParked: _clearMemdaParkedPermissions,
        report: (phase, error) => logger.warn(`[memda-permission-orphan-reap] ${phase} failed session=${row.session_id}:`, error?.message || error),
      });
      if (result?.rows?.length) {
        await resolveMemdaApprovalLifecycle({
          db: dbModule,
          runtimeApprovals,
          permId: row.memda_request_id,
          sessionId: row.session_id,
          decision: 'expired',
        });
        const runtimeTurnId = String(row.runtime_turn_id || row.turn_id || '');
        if (runtimeTurnId) {
          const retired = runtimeWorkRegistry.retireTurnWithoutHydration({
            sessionId: row.session_id,
            turnId: runtimeTurnId,
            status: 'stopped',
            summary: 'Approval expired because the owning turn ended.',
          });
          await Promise.resolve(retired?.persisted);
          await Promise.resolve(completeRuntimeTurnRecord(dbModule, {
            ctmSessionId: row.session_id,
            turnId: runtimeTurnId,
            status: 'stopped',
            summary: 'Approval expired because the owning turn ended.',
            logger,
          }));
          broadcastRuntimeWorkState(row.session_id, 'permission-orphan-expired', {
            persist: false,
            hydrate: false,
          });
        }
      }
      expired += Number(result?.rows?.length || 0);
    }
    return expired;
  }

  // recovery path 2
  async function _reconcileTerminalMemdaRuntimeApprovalMirrors() {
    return reconcileTerminalMemdaRuntimeApprovalMirrorsLib({
      db: dbModule,
      runtimeApprovals,
      retireTurn: async ({ sessionId, turnId, status, summary }) => {
        const retired = runtimeWorkRegistry.retireTurnWithoutHydration({
          sessionId, turnId, status, summary,
        });
        await Promise.resolve(retired?.persisted);
      },
      completeTurn: (payload) => completeRuntimeTurnRecord(dbModule, {
        ...payload,
        logger,
      }),
      broadcast: (sessionId) => broadcastRuntimeWorkState(
        sessionId,
        'permission-authority-reconciled',
        { persist: false, hydrate: false },
      ),
      report: (detail) => logger.warn(
        `[memda-permission-authority-reconcile] approval=${detail.approvalId} session=${detail.sessionId}: ${detail.error}`,
      ),
    });
  }
  async function _buildPermissionBridgeDoctorWithRuntimeEvidence(now = Date.now()) {
    const pending = await readRequestControlOffThread('pendingEscalations', { memdaOnly: true });
    const rows = Array.isArray(pending?.rows) ? pending.rows : [];
    const graceMs = Math.max(30_000, Number(env.CTM_MEMDA_PERMISSION_ORPHAN_GRACE_MS || 120_000));
    const orphanedPermissions = (rows || []).filter((row) => {
      if (!row.memda_request_id) return false;
      const createdAt = Date.parse(String(row.created_at || '').replace(' ', 'T') + (String(row.created_at || '').includes('Z') ? '' : 'Z'));
      if (!Number.isFinite(createdAt) || now - createdAt < graceMs) return false;
      const session = sessions.get(String(row.session_id || ''));
      return !isMemdaPermissionTurnLive(session, row);
    }).length;
    return buildPermissionBridgeDoctor({ orphanedPermissions });
  }
  return {
    reconcileOrphanedMemdaPermissions: _reconcileOrphanedMemdaPermissions,
    reconcileTerminalMemdaRuntimeApprovalMirrors: _reconcileTerminalMemdaRuntimeApprovalMirrors,
    buildPermissionBridgeDoctorWithRuntimeEvidence: _buildPermissionBridgeDoctorWithRuntimeEvidence,
    memdaPermissionExpiryPushEnabled: _memdaPermissionExpiryPushEnabled,
    memdaClearOnCloseEnabled: _memdaClearOnCloseEnabled,
    clearMemdaParkedPermissions: _clearMemdaParkedPermissions,
  };
}

module.exports = { createApprovalReconcile };
