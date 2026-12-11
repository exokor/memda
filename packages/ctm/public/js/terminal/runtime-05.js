'use strict';

function _sendTerminalRestoreRequest(id, type, extra) {
  const s = state.sessions.get(id);
  if ((type === 'reflow' || type === 'reconcile') && _stateSyncRouteOwnsRecovery(s)) {
    return _requestStateSyncAuthoritativeRecovery(s, id, type, extra);
  }
  if (type === 'reflow' && _isResumeStillLoading(s)) return false;
  const payload = terminalRestoreRequestExtra(id, extra);
  _markTerminalRestoreRequest(s, type, payload);
  const clientRestoreSeq = Number(s && s._terminalRestoreRequestSeq) || undefined;
  if ((type === 'attach' || type === 'snapshot' || type === 'reflow')
      && id && (state.activeTab === id || isSessionVisibleInSplit(id))) {
    payload.autoStartRestore = true;
    payload.focused = true;
  }
  send({ ...payload, type, id, clientRestoreSeq });
  if ((type === 'attach' || type === 'snapshot' || type === 'reflow')
      && s && s.term && _sessionVisibleForTerminalRestore(id)) {
    _scheduleStateSyncVisibleScrollbackHealth(s, id, 'restore-request-' + type, 2500);
  }
  return true;
}

function _clearDeferredSecondarySnapshot(s) {
  if (!s) return false;
  const hadDeferred = !!s._secondarySnapshotDeferred;
  s._secondarySnapshotDeferred = null;
  s._secondarySnapshotDeferredForActiveInputAt = 0;
  return hadDeferred;
}

function _clearSecondarySnapshotRecovery(s) {
  if (!s) return false;
  const hadPending = !!s._secondarySnapshotRecovery;
  clearTimeout(s._secondarySnapshotRecoveryTimer);
  s._secondarySnapshotRecoveryTimer = null;
  s._secondarySnapshotRecovery = null;
  _clearDeferredSecondarySnapshot(s);
  return hadPending;
}

function _armSecondarySnapshotRecovery(s, id, msg) {
  if (!s || !id) return false;
  const socketGeneration = Math.max(0, Number(msg?.socketGeneration || 0));
  if (!(socketGeneration > 0) || socketGeneration !== Number(state._socketGeneration || 0)) return false;
  _clearStateSyncAuthoritativeRecovery(s);
  _clearSecondarySnapshotRecovery(s);
  const pending = {
    dirtyGeneration: Math.max(0, Number(msg?.dirtyGeneration || 0)),
    socketGeneration,
    cols: Number(s.term?.cols || 0),
    rows: Number(s.term?.rows || 0),
    armedAt: Date.now(),
    attempt: 0,
  };
  s._secondarySnapshotRecovery = pending;
  const scheduleRetry = () => {
    s._secondarySnapshotRecoveryTimer = setTimeout(() => {
      s._secondarySnapshotRecoveryTimer = null;
      if (s._secondarySnapshotRecovery !== pending || s._viewerRole !== 'secondary') return;
      pending.attempt += 1;
      send({
        type: 'secondary-snapshot-retry', id, dirtyGeneration: pending.dirtyGeneration,
        socketGeneration: pending.socketGeneration, attempt: pending.attempt,
      });
      if (pending.attempt < SECONDARY_SNAPSHOT_RECOVERY_MAX_RETRIES) return scheduleRetry();
      send({
        type: 'client-diag', id, event: 'secondary-snapshot-recovery-pending',
        details: { ageMs: Math.max(0, Date.now() - pending.armedAt), attempts: pending.attempt },
      });
    }, SECONDARY_SNAPSHOT_RECOVERY_RETRY_MS);
  };
  scheduleRetry();
  return true;
}

function _deferSecondarySnapshotForActiveInput(s, id, msg) {
  const pending = s?._secondarySnapshotRecovery;
  const socketGeneration = Number(msg?.socketGeneration || 0);
  if (!pending || !id || s._viewerRole !== 'secondary'
      || socketGeneration !== Number(pending.socketGeneration || 0)
      || socketGeneration !== Number(state._socketGeneration || 0)
      || Number(msg?.dirtyGeneration || 0) < Number(pending.dirtyGeneration || 0)) return false;
  const current = s._secondarySnapshotDeferred;
  if (!current || Number(msg.dirtyGeneration || 0) >= Number(current.dirtyGeneration || 0)) {
    s._secondarySnapshotDeferred = {
      dirtyGeneration: Number(msg.dirtyGeneration || 0), socketGeneration, message: { ...msg },
    };
  }
  s._secondarySnapshotDeferredForActiveInputAt = Date.now();
  _scheduleInputSettleRecheck(s, id);
  return true;
}
