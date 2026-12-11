'use strict';

// Read-only LEASE PROOF over the EXISTING geometry snapshot only (never a stateful
// streaming/resume selector): is this session the owner of its current socket generation with a
// prior ACCEPTED measurement matching the committed grid? Deliberately does NOT read the current
// disposition -- it is the retained prior-accepted lease proof both the strict current-owner check
// and the pending-intent check build on. A default geometry runtime (access 'owner',
// ownerGeneration 0, acceptedMeasurement null) is NOT this proof.
function _terminalContentFrameOwnerProof(s) {
  if (!s || !s.term) return false;
  const snapshot = _sessionGeometrySnapshot(s);
  if (snapshot.access !== 'owner') return false;
  if (!(Number(snapshot.ownerGeneration || 0) > 0)) return false;
  const currentSocketGeneration = Number(state._socketGeneration || 0);
  if (!(currentSocketGeneration > 0)) return false;
  if (Number(snapshot.socketGeneration || 0) !== currentSocketGeneration) return false;
  const accepted = snapshot.acceptedMeasurement;
  if (!accepted) return false;
  if (Number(accepted.socketGeneration || 0) !== Number(snapshot.socketGeneration || 0)) return false;
  if (Number(accepted.ownerGeneration || 0) !== Number(snapshot.ownerGeneration || 0)) return false;
  if (!(Number(accepted.measurementId || 0) > 0)) return false;
  const committed = snapshot.committedGrid || {};
  if (!(Number(committed.cols || 0) > 0) || !(Number(committed.rows || 0) > 0)) return false;
  if (Number(accepted.cols || 0) !== Number(committed.cols || 0)) return false;
  if (Number(accepted.rows || 0) !== Number(committed.rows || 0)) return false;
  return true;
}

// STRICT current accepted owner. This is the ONLY predicate that authorizes actuation (a local
// fit / RAF reflow); every fit path keeps requiring it, so a pending/default/void owner never fits.
function _terminalContentFrameOwnerCurrent(s) {
  if (!_terminalContentFrameOwnerProof(s)) return false;
  return s._geometryClaimDispositionV2 === 'accepted';
}

// MAY-WAIT intent predicate: separates RETAINING a parsed owner intent (bounded metadata + the
// existing correction fence) from AUTHORITY TO FIT. It is true for a strict current accepted owner,
// OR for a genuine in-flight claim on a retained prior-accepted lease: disposition 'pending',
// runtime pending true, an actual awaiting claim with a positive measurementId whose
// expectedOwnerGeneration matches the current positive ownerGeneration, and a runtime measurement
// matching that awaiting measurementId on the current socket. It never fabricates accepted state
// and never authorizes a resize by itself -- the fit still blocks on awaiting/queued/pending and
// still requires the strict accepted owner after the matcher ACK.
function _terminalContentFrameIntentMayWait(s) {
  if (_terminalContentFrameOwnerCurrent(s)) return true;
  if (!_terminalContentFrameOwnerProof(s)) return false;
  if (s._geometryClaimDispositionV2 !== 'pending') return false;
  const snapshot = _sessionGeometrySnapshot(s);
  if (snapshot.pending !== true) return false;
  const awaiting = s._terminalGeometryClaimAwaitingV2;
  if (!awaiting || !(Number(awaiting.measurementId || 0) > 0)) return false;
  const ownerGeneration = Number(snapshot.ownerGeneration || 0);
  if (!(ownerGeneration > 0) || Number(awaiting.expectedOwnerGeneration || 0) !== ownerGeneration) return false;
  const measurement = snapshot.measurement;
  if (!measurement) return false;
  if (Number(measurement.measurementId || 0) !== Number(awaiting.measurementId || 0)) return false;
  if (Number(measurement.socketGeneration || 0) !== Number(state._socketGeneration || 0)) return false;
  return true;
}

// The queued-claim record. Hysteresis is a deferred decision over this exact fit/CAS proof, so the
// record keeps the correlation owner alive for the server's bounded timer. `dueAt` is the server's
// replay due time when the ack carries one (it does not today, so 0 -- the ack-deadline watchdog
// then falls back to its send-time bound).
function _queuedTerminalGeometryClaimRecordV2(msg) {
  return {
    measurementId: Number(msg.measurementId || 0),
    expectedOwnerGeneration: Number(msg.expectedOwnerGeneration || 0),
    reason: String(msg.reason || 'interaction-hysteresis-queued'),
    dueAt: Math.max(0, Number(msg.dueAt) || 0),
  };
}

function _onTerminalGeometryClaimAckV2(msg) {
  const s = state.sessions.get(String(msg?.id || ''));
  if (!s) return false;
  const awaiting = s._terminalGeometryClaimAwaitingV2;
  const verdict = window.TerminalGeometryClaimAck.evaluateGeometryClaimAck({
    awaiting,
    msg,
    currentSocketGeneration: state._socketGeneration,
  });
  if (verdict.action === 'ignore') return false;
  if (verdict.action === 'reset') return _onTerminalGeometryClaimAckResetV2(s, msg, verdict);
  if (msg.disposition === 'queued') {
    // Hysteresis is a deferred decision over this exact fit/CAS proof. Keep the
    // correlation owner alive so the server's bounded timer can deliver the
    // terminal accepted/refused ACK without the client opening a parallel claim.
    s._terminalGeometryClaimQueuedV2 = _queuedTerminalGeometryClaimRecordV2(msg);
    s._sessionGeometryRuntime?.setQueued(true);
    // A correction fit has already resized the local xterm to the proposed
    // grid, but a queued ACK proves the PTY is still on the incumbent grid.
    // Roll the presentation back immediately (tests/geometry-queued-rollback.test.js): the rollback is presentation only
    // and records no measurement, so the queued claim's proof stays the ledger's current proof and
    // the server's bounded replay can commit it. Recording here replaced that proof (single-slot
    // ledger), and the replay was rejected `measurement-stale` -- the widening never committed.
    const committedCols = Number(msg.committedGrid?.cols || 0);
    const committedRows = Number(msg.committedGrid?.rows || 0);
    if (s._terminalGeometryPendingResizeV2 && committedCols > 0 && committedRows > 0) {
      _applyTerminalActivationGrid(s, { cols: committedCols, rows: committedRows }, undefined, { recordMeasurement: false });
    }
    _syncTerminalInputOwnership(s, _resumeStateForSession(s));
    return false;
  }
  const reclaimSettleFit = s._geometryReclaimSettleFitV2;
  const acceptedReclaimSettleFit = verdict.accepted
    && reclaimSettleFit
    && Number(reclaimSettleFit.socketGeneration || 0) === Number(state._socketGeneration || 0)
    && Number(reclaimSettleFit.socketGeneration || 0) === Number(msg.socketGeneration || 0)
    && Number(reclaimSettleFit.measurementId || 0) > 0
    && Number(reclaimSettleFit.measurementId || 0) === Number(awaiting?.measurementId || 0)
    && Number(reclaimSettleFit.measurementId || 0) === Number(msg.measurementId || 0)
    && String(reclaimSettleFit.claimKey || '') === String(awaiting?.claimKey || '');
  // Ignore/reset paths returned above, so only this exact accepted reclaim proof
  // is consumed; stale or newer ACKs cannot schedule its settle fit.
  if (acceptedReclaimSettleFit) {
    s._geometryReclaimSettleFitV2 = null;
    s._geometryReclaimOnVisible = false;
    s._geometryReclaimOnVisibleSince = 0;
  }
  const promotedFromReadOnly = _sessionGeometrySnapshot(s).access === 'read-only';
  s._terminalGeometryClaimAwaitingV2 = null;
  s._terminalGeometryClaimQueuedV2 = null;
  s._sessionGeometryRuntime?.setPending(false);
  s._sessionGeometryRuntime?.setQueued(false);
  s._terminalGeometryClaimSentAtV2 = 0;
  _sessionGeometryRuntimeFor(s)?.setOwnerGeneration(msg.ownerGeneration);
  s._geometryClaimDispositionV2 = String(msg.disposition || 'rejected');
  s._geometryClaimReasonV2 = String(msg.reason || 'claim-invalid');

  s._sessionGeometryRuntime?.setLease({
    socketGeneration: Number(msg.socketGeneration || state._socketGeneration || 0),
    ownerGeneration: Number(msg.ownerGeneration || 0),
    committedGrid: msg.committedGrid,
  });
  if (verdict.accepted) {
    // `awaiting` is the matcher-validated ACK correlation. A snapshot is a
    // clone, and the current local measurement is refreshed before each resize,
    // so neither can itself prove acceptance.
    _sessionGeometryRuntimeFor(s)?.setAcceptedMeasurement({
      socketGeneration: Number(state._socketGeneration || 0),
      ownerGeneration: Number(msg.ownerGeneration || 0),
      measurementId: Number(awaiting?.measurementId || 0),
      cols: Number(msg.committedGrid?.cols || 0),
      rows: Number(msg.committedGrid?.rows || 0),
    });
  }
  // Stamp the socket generation this grid was
  // committed under so a hide-then-show hot reuse can require it still matches the LIVE
  // socket generation, even in the (currently theoretical) case a reconnect fails to void
  // the belief through _voidGeometryLeaseBelief's server-revoked/manifest-ack paths first.
  s._geometryClaimSocketGenerationV2 = Number(msg.socketGeneration || 0);
  // Re-stamp with the LIVE client socket
  // generation (not the server-echoed msg.socketGeneration above) whenever the disposition just
  // became 'accepted'/'retained' -- this is the report-site fence's source of truth for "did a
  // reconnect happen since this belief was formed". Reuses the field the comment above
  // already introduced (previously written but never read) instead of adding a second field for
  // the same fact.
  if (s._geometryClaimDispositionV2 === 'accepted' || s._geometryClaimDispositionV2 === 'retained') {
    s._geometryClaimSocketGenerationV2 = Number(state._socketGeneration || 0);
  }
  s._terminalReadOnlyActivationGrantV2 = null;
  // A hot reuse's revalidate
  // ping has exactly one silent outcome — 'revalidate-refreshed'. ANY other answer means
  // the claim fell through to real arbitration (lease expired past the server grace, a
  // measurement landed between reveal and send, another owner appeared) and may have
  // minted a new ownerGeneration/measurementId with NO activation in flight — the exact
  // lease-vs-record incoherence that can wedge input. Treat that as evidence
  // and reconcile through a fresh server-truth activation. 'live-owner-retained' is
  // excluded here because its own branch below already re-drives.
  const revalidateFellThrough = s._terminalGeometryRevalidatePendingV2 === true;
  if (revalidateFellThrough) s._terminalGeometryRevalidatePendingV2 = false;
  if (revalidateFellThrough
      && msg.reason !== 'revalidate-refreshed'
      && msg.reason !== 'live-owner-retained'
      && _sessionGeometrySnapshot(s).access === 'owner') {
    _sendTerminalResizeIfChanged(s, s._id || String(msg.id || ''), 'geometry-revalidate-fallthrough');
  }
  if (verdict.accepted) {
    s._terminalGeometryClaimCasRetryV2 = 0;
    // The server just committed the lease to
    // THIS socket, so `access` is 'owner' now. The revoke handler writes 'read-only' and
    // onViewerRole only rewrites access when the ROLE changes -- a sole viewer whose role
    // stays 'primary' across revoke+reclaim would otherwise stay 'read-only' for the rest
    // of the socket generation, and _fitTerminalPreservingViewport refuses to fit read-only.
    if (promotedFromReadOnly) _sessionGeometryRuntimeFor(s)?.setAccess('owner');
    const pendingResize = s._terminalGeometryPendingResizeV2;
    s._terminalGeometryPendingResizeV2 = null;
    // The claim is no longer "out" once accepted -- clear
    // the claim-sent grid so a later reassert at this grid (after a server-side divergence)
    // is not suppressed forever by _reassertAlreadyClaimed.
    s._lastGeometryClaimSentCols = 0;
    s._lastGeometryClaimSentRows = 0;
    s._lastGeometryClaimSentAt = 0;
    const ownerGridCorrection = !promotedFromReadOnly
      && pendingResize?.opts?.activationGridCorrection === true;
    if (ownerGridCorrection) {
      const committedCols = Number(msg.committedGrid?.cols || 0);
      const committedRows = Number(msg.committedGrid?.rows || 0);
      if (committedCols > 0 && committedRows > 0) {
        _applyTerminalActivationGrid(s, { cols: committedCols, rows: committedRows });
      }
    }
    if (promotedFromReadOnly || ownerGridCorrection || acceptedReclaimSettleFit) {
      // The previous READY transaction was a read authority over somebody
      // else's lease, or over the owner's previous grid. Start a new owner
      // activation; never reinterpret that old READY record as write/input
      // authority merely because the role or measured grid changed.
      _sendTerminalResizeIfChanged(
        s,
        s._id || String(msg.id || ''),
        promotedFromReadOnly ? 'viewer-role-primary' : 'owner-grid-correction',
      );
      // Promotion authorizes the existing guarded settle path to remeasure the visible pane.
      // The immediately preceding resize can be a same-as-last no-op (the incumbent 44-row
      // grid), so it cannot by itself converge a previously read-only terminal to its live fit.
      // This scheduler retains every input/composer/output/render-controller hold; it is not a
      // naked resize or an authority bypass.
      if (promotedFromReadOnly || acceptedReclaimSettleFit) _scheduleTerminalActivationSettleFit(s, s._id || String(msg.id || ''));
    }
    // The silent ACK-after-final-render handoff. A
    // content keyframe whose parse completed while this claim was pending had its correction
    // refused by the queue (awaiting/queued) and is still an ALREADY-ARMED intent on
    // _terminalGeometryCorrectionTarget. Re-driving it through the existing queue now -- after the
    // matcher accepted, cleared awaiting/queued and recorded ownership/acceptance above -- is what
    // turns the 0-fit pending case into exactly 1 fit with NO further render. This never creates
    // or re-arms an intent: a bootstrap/hot-fit target has no isCurrent predicate and is skipped,
    // and a refused/queued/reset/foreign ACK never reaches this accepted branch.
    const armedContentIntent = s._terminalGeometryCorrectionTarget;
    if (armedContentIntent && typeof armedContentIntent.isCurrent === 'function' && document.hidden !== true) {
      _queueTerminalActivationGridCorrection(s, s._id || String(msg.id || ''), 'terminal-activation-render-correction');
    }
    if (!promotedFromReadOnly && !ownerGridCorrection && !acceptedReclaimSettleFit
        && pendingResize && pendingResize.id === String(msg.id || '')) {
      _sendTerminalResizeIfChanged(s, pendingResize.id, pendingResize.reason, pendingResize.opts);
    }
  } else if (msg.disposition === 'retained' && msg.reason === 'live-owner-retained') {
    // Evidence-driven repair. A hidden hot session
    // keeps believing _sessionGeometrySnapshot(s).access === 'owner' across the hide.
    // If the fire-and-forget revalidate this belief triggered comes back
    // live-owner-retained, the server just proved another client is now the real owner.
    // Recording only a read-only grant here (below) would leave the role belief stuck on
    // 'owner' while the grant says otherwise. Request a fresh server-truth activation so
    // the normal protocol resolves the role, instead of leaving the optimistic paint
    // uncorrected.
    if (_sessionGeometrySnapshot(s).access === 'owner') {
      _sendTerminalResizeIfChanged(s, s._id || String(msg.id || ''), 'geometry-authority-lost-on-revalidate');
    }
    const cols = Math.floor(Number(msg.committedGrid?.cols) || 0);
    const rows = Math.floor(Number(msg.committedGrid?.rows) || 0);
    const ownerGeneration = Math.max(0, Number(msg.ownerGeneration) || 0);
    if (cols > 0 && rows > 0 && ownerGeneration > 0) {
      // This grant authorizes only a read transaction over the incumbent owner's
      // exact PTY generation/grid. It is deliberately separate from the accepted
      // measurement used by resize, so a secondary can render without acquiring
      // geometry or input mutation authority.
      s._terminalReadOnlyActivationGrantV2 = {
        socketGeneration: Number(msg.socketGeneration || 0),
        ownerGeneration,
        cols,
        rows,
      };
      // Storing the grant alone left `access` stuck
      // at whatever onViewerRole last wrote ('pending' for a secondary) -- this is the
      // one write that settles it to 'read-only' so waitForReadOnlyReady stops timing out.
      _sessionGeometryRuntimeFor(s)?.setAccess('read-only');
      // Storing the grant does not
      // by itself move s.term. The evidence (5/5 runs) showed this viewer's
      // own local fit races ahead of this ack and lands the term at its OWN viewport fit before
      // this branch runs; without an explicit re-adopt here, the term stays wrong for ~2s until
      // an unrelated periodic content-v2 keyframe happens to correct it (or, in the worst
      // case, never does within a test's assertion window). Re-adopting the grant grid
      // through the same chokepoint _applyTerminalActivationGrid uses both fixes the visible
      // grid deterministically and registers/refreshes the measurement ledger so the claim this
      // viewer sends describes its REAL grid, not the stale pre-role own-fit.
      if (typeof _applyTerminalActivationGrid === 'function') {
        _applyTerminalActivationGrid(s, { cols, rows });
      }
    }
    s._terminalGeometryPendingResizeV2 = null;
    // This claim was retained, so the grid it asserted never reached the
    // wire and must stop counting as "already claimed" (_reassertAlreadyClaimed) -- otherwise
    // the reassert that would retry it is suppressed forever.
    s._lastGeometryClaimSentCols = 0;
    s._lastGeometryClaimSentRows = 0;
    s._lastGeometryClaimSentAt = 0;
    s._terminalGeometryClaimSentKeyV2 = null; // finished and ungranted: the next keystroke re-asks
  } else if (verdict.shouldCasRetry
      && Number(s._terminalGeometryClaimCasRetryV2 || 0) < 2
      && document.visibilityState === 'visible'
      && (state.activeTab === s._id || isSessionVisibleInSplit(s._id))) {
    // Re-claim reads the CURRENT measurement (via _currentTerminalGeometryMeasurementV2
    // inside _sendTerminalGeometryClaimV2), not the superseded one this ack was for.
    s._terminalGeometryClaimCasRetryV2 = Number(s._terminalGeometryClaimCasRetryV2 || 0) + 1;
    _sendTerminalGeometryClaimV2(
      s,
      s._id || String(msg.id || ''),
      s._terminalGeometryClaimIntentV2 || 'activation',
    );
  } else {
    // A retained/rejected claim has no resize authority. Discard work bound to
    // that proof rather than replaying stale geometry after a later claim.
    s._terminalGeometryPendingResizeV2 = null;
    // Same as the retained branch above -- a rejected claim's grid never
    // reached the wire, so it must not keep suppressing its own reassert retry.
    s._lastGeometryClaimSentCols = 0;
    s._lastGeometryClaimSentRows = 0;
    s._lastGeometryClaimSentAt = 0;
    // Every rejection short of the CAS-retry/live-owner-retained branches above
    // carries fresh teach fields but had no path back to a new attempt -- the frozen
    // proof (unchanged context => same measurementId) plus the claimSentKey dedupe (~5525)
    // combined to make the client unable to self-advance. Invalidate the proof and clear
    // the dedupe key so the NEXT fit mints a measurementId strictly above what the server just
    // taught, instead of re-freezing the same rejected tuple forever.
    if (msg.disposition === 'rejected' && true) {
      if (s._terminalMeasurementLedger) {
        s._terminalMeasurementLedger.invalidate();
        s._terminalMeasurementLedger.seedMeasurementLedger({
          leaseMeasurementId: Math.max(0, Number(msg.leaseMeasurementId) || 0),
          ownerGeneration: Math.max(0, Number(msg.ownerGeneration) || 0),
          socketGeneration: Number(msg.socketGeneration || state._socketGeneration || 0),
        });
      }
      s._terminalGeometryClaimSentKeyV2 = null;
    } else if (msg.disposition === 'retained') {
      s._terminalGeometryClaimSentKeyV2 = null; // finished and ungranted: the next keystroke re-asks
    }
  }
  return verdict.accepted === true;
}

// _onTerminalApplyGapReactivation deleted -- its only
// caller was the 'terminal-reactivate-required' dispatch case (index.html), which is deleted
// because grep confirms zero senders anywhere in server.js/lib/.

function _terminalHelloCompatible(msg) {
  const info = normalizeAppVersionInfo(msg && msg.appVersion) || {};
  return Number(msg && msg.terminalProtocol || info.terminalProtocol || 0) === TERMINAL_PROTOCOL_EPOCH
    && !!info.assetEpoch;
}

// Consumed
// once at script-parse time (before any session object exists), so the drafts saved by the
// reload this same module triggers are available the moment createTerminal recreates each
// session a few messages later. One-shot: consumeStaleReloadDrafts already cleared storage.
const _pendingStaleReloadDrafts = (function () {
  try {
    return window.ClientUpdateAdvisory?.consumeStaleReloadDrafts?.(window.sessionStorage) || {};
  } catch (_) {
    return {}; // expected: an inaccessible sessionStorage just means nothing to restore
  }
})();

// Applies a pending draft for one just-created session, if any. Safe to
// call for every session creation site -- a no-op when there is nothing pending for `id`.
function _applyPendingStaleReloadDraft(id, s) {
  const text = id ? _pendingStaleReloadDrafts[id] : null;
  if (!text || !s) return false;
  delete _pendingStaleReloadDrafts[id];
  _terminalInputDraftState(s).text = text;
  return true;
}

// The current
// session's in-progress terminal composer drafts, as [id, text] pairs -- consumed only by
// ClientUpdateAdvisory.planClientReload before a reload, so an unsent message is not
// silently lost when the server forces this tab back onto current assets.
function _staleReloadSessionDraftEntries() {
  const entries = [];
  for (const [id, s] of state.sessions) {
    if (!_terminalInputDraftHasContent(s)) continue;
    entries.push([id, _terminalInputDraftState(s)?.text || '']);
  }
  return entries;
}

// The ONE
// other explicit, budgeted reload path alongside index.html's reloadForInstalledUpdate --
// see tests/reduced-graphics-removal.test.js and tests/session-runtime-simplification-
// ratchet.test.js's named allowlists for this exact function. NOT a render/graphics
// recovery reload: gated entirely by the server's action:'reload' advisory (armed only for
// asset-epoch-mismatch, never protocol incompatibility) and ClientUpdateAdvisory's
// once-per-diskEpoch guard -- never by any render/paint/ack signal. Isolated in its own
// named function, body-only, so this is the sole call site the ratchet needs to name.
function _reloadForStaleClientBuild() {
  window.location.reload();
}

function onClientUpdateAvailable(msg) {
  const currentEpoch = String(msg?.currentEpoch || '').trim().slice(0, 128);
  const diskEpoch = String(msg?.diskEpoch || '').trim().slice(0, 128);
  if (!currentEpoch || !diskEpoch || currentEpoch === diskEpoch) return false;
  state.appRuntime.clientUpdateDiskEpoch = diskEpoch;
  requestInstalledUpdateReload({
    server: msg?.appVersion || state.appRuntime.latest || state.appRuntime.loaded || null,
    reason: 'client-update-available',
    source: 'server-advisory',
    rebroadcast: false,
  });
  // Only when the server armed the reload-then-close grace (msg.action === 'reload') --
  // this is a build-identity close, not render recovery, so it never fires on any render/paint/
  // ack signal, only on this exact advisory.
  try {
    window.ClientUpdateAdvisory?.planClientReload?.({
      msg,
      storage: window.sessionStorage,
      sessionDrafts: _staleReloadSessionDraftEntries(),
      reload: _reloadForStaleClientBuild,
    });
  } catch (_) {
    /* expected: the reload plan is best-effort UX on top of the banner above -- a failure
       here must never block the advisory this function already recorded */
  }
  return true;
}

// The delivery-degraded keyframe heal is deleted -- inferring the
// server needs a nudge from its own degraded-transport advisory and asking for a keyframe
// unprompted is exactly the heal-loop class this change removes. The advisory still marks the
// session degraded for downstream status/telemetry (runtime-13.js, index.html).
function _onTerminalFrameDeliveryDegraded(msg) {
  const s = state.sessions.get(String(msg?.id || ''));
  if (!s) return;
  s._stateSyncContentDegraded = true;
}

function onTerminalProtocolIncompatible(msg) {
  state.restartBanner.ctm.protocolIncompatible = true;
  // sticky -- a backend restart pending is only ever cleared by the restart itself (page reload);
  // a later message that omits the flag must not downgrade the banner copy
  state.restartBanner.ctm.backendRestartRequired = state.restartBanner.ctm.backendRestartRequired || !!(msg && msg.backendRestartRequired);
  renderRestartBanner();
}

function _probeWebglBundleId() {
  let bundle = 'none';
  try {
    for (const script of Array.from(document.scripts || [])) {
      const src = String(script.getAttribute('src') || script.src || '');
      if (src.includes('addon-webgl')) { bundle = src; break; }
    }
  } catch (_) {}
  let tag = '';
  try {
    if (typeof WebglAddon !== 'undefined' && WebglAddon.__ctmBundleTag) tag = String(WebglAddon.__ctmBundleTag);
  } catch (_) {}
  return tag ? `${bundle}#tag=${tag.slice(0, 80)}` : bundle;
}

function normalizeSnapshotScrollbackRows(value, fallback = DEFAULT_SNAPSHOT_SCROLLBACK_ROWS) {
  if (value == null || value === '') return normalizeSnapshotScrollbackRows(fallback, DEFAULT_SNAPSHOT_SCROLLBACK_ROWS);
  const n = Number(value);
  if (!Number.isFinite(n)) return normalizeSnapshotScrollbackRows(fallback, DEFAULT_SNAPSHOT_SCROLLBACK_ROWS);
  return Math.max(0, Math.min(MAX_SNAPSHOT_SCROLLBACK_ROWS, Math.floor(n)));
}

function setSessionSnapshotScrollbackRows(id, rows) {
  if (!id) return DEFAULT_SNAPSHOT_SCROLLBACK_ROWS;
  const normalized = normalizeSnapshotScrollbackRows(rows);
  const next = { ...(state.sessionScrollbackRows || {}) };
  if (normalized === DEFAULT_SNAPSHOT_SCROLLBACK_ROWS) delete next[id];
  else next[id] = normalized;
  state.sessionScrollbackRows = next;
  const s = state.sessions.get(id);
  if (s) {
    s._cachedSnapshot = null;
    s._cachedSnapshotCols = 0;
    s._cachedSnapshotRows = 0;
    s._cachedSnapshotScrollbackRows = null;
    s._cachedSnapshotInterim = false;
    s._cachedSnapshotDirty = true;
    // Raise the live xterm.js terminal's scrollback immediately when the user picks a
    // higher value. Never lower it live here -- that would trim rows the user may be
    // reading; a lower value only takes effect on the next reseed/activation.
    if (s.term && s.term.options && Number(s.term.options.scrollback || 0) < normalized) {
      s.term.options.scrollback = normalized;
    }
  }
  savePref('session_scrollback_rows', next);
  return normalized;
}

function terminalRestoreRequestExtra(id, extra) {
  const out = {
    ...(extra || {}),
    scrollback: getSessionSnapshotScrollbackRows(id),
  };
  if (typeof out.terminalDimsMeasured !== 'boolean') {
    out.terminalDimsMeasured = _terminalRestoreDimsAreMeasured(id, out);
  }
  if (typeof out.gridSource !== 'string') {
    out.gridSource = terminalGridProvenance(id && state.sessions && state.sessions.get(id));
  }
  return out;
}

function terminalGridProvenance(s) {
  if (!s || !s.term) return 'default';
  if (s._terminalDimsRestored) return 'restored';
  if (s._terminalDimsInherited) return 'inherited';
  return s._terminalDimsMeasured ? 'measured' : 'default';
}

function _terminalRestoreDimsAreMeasured(id, extra) {
  const s = id && state.sessions && state.sessions.get(id);
  if (!s || !s.term || !s._terminalDimsMeasured) return false;
  const cols = Number(extra?.cols || 0);
  const rows = Number(extra?.rows || 0);
  if (!(cols > 0) || !(rows > 0)) return false;
  return cols === Number(s.term.cols || 0) && rows === Number(s.term.rows || 0);
}

function cachedSnapshotScrollbackMatchesSession(s, id) {
  if (!s || !s._cachedSnapshot || s._cachedSnapshotInterim) return false;
  if (s._cachedSnapshotScrollbackRows == null) return false;
  const cached = Number(s._cachedSnapshotScrollbackRows);
  if (!Number.isFinite(cached)) return false;
  return normalizeSnapshotScrollbackRows(cached) === getSessionSnapshotScrollbackRows(id);
}

function _terminalRestorePhases() {
  return (typeof TerminalRestoreState !== 'undefined' && TerminalRestoreState.PHASES) || {
    IDLE: 'idle',
    HOT_VISIBLE: 'hot-visible',
    ATTACH_REQUESTED: 'attach-requested',
    INTERIM_PAINTED: 'interim-painted',
    SNAPSHOT_REQUESTED: 'snapshot-requested',
    SNAPSHOT_WRITING: 'snapshot-writing',
    PAINT_SETTLING: 'paint-settling',
    READY: 'ready',
    DEGRADED: 'degraded',
  };
}

function _createTerminalViewState(seed) {
  if (typeof TerminalRestoreState !== 'undefined' && TerminalRestoreState.createViewState) {
    return TerminalRestoreState.createViewState(seed || {});
  }
  const phases = _terminalRestorePhases();
  return {
    viewEpoch: 0,
    contentEpoch: 0,
    layoutEpoch: 0,
    rendererEpoch: 0,
    attachEpoch: 0,
    restoreEpoch: 0,
    visibility: 'hidden',
    phase: phases.IDLE,
    blockers: [],
    lastReadyAt: 0,
    lastPaintSettledAt: 0,
    lastReadyTuple: null,
    ...(seed || {}),
  };
}

function _terminalEpochTuple(v) {
  if (typeof TerminalRestoreState !== 'undefined' && TerminalRestoreState.epochTuple) {
    return TerminalRestoreState.epochTuple(v || {});
  }
  return {
    contentEpoch: Number(v?.contentEpoch || 0),
    layoutEpoch: Number(v?.layoutEpoch || 0),
    rendererEpoch: Number(v?.rendererEpoch || 0),
    attachEpoch: Number(v?.attachEpoch || 0),
    restoreEpoch: Number(v?.restoreEpoch || 0),
  };
}

function _terminalEpochTuplesEqual(a, b) {
  if (typeof TerminalRestoreState !== 'undefined' && TerminalRestoreState.tuplesEqual) {
    return TerminalRestoreState.tuplesEqual(a, b);
  }
  if (!a || !b) return false;
  return ['contentEpoch', 'layoutEpoch', 'rendererEpoch', 'attachEpoch', 'restoreEpoch']
    .every((key) => Number(a[key] || 0) === Number(b[key] || 0));
}

function _bumpTerminalViewEpoch(s, key, reason) {
  const v = _sessionViewState(s);
  if (!v || !key) return v;
  v[key] = Number(v[key] || 0) + 1;
  v.viewEpoch = Number(v.viewEpoch || 0) + 1;
  v.lastDirtyAt = Date.now();
  v.lastDirtyReason = reason || key;
  v.blockers = Array.isArray(v.blockers) ? v.blockers : [];
  return v;
}

function _setTerminalViewPhase(s, phase, reason) {
  const v = _sessionViewState(s);
  if (!v) return null;
  v.phase = phase;
  v.phaseReason = reason || phase;
  v.phaseAt = Date.now();
  return v;
}

// Read-only probe of the renderer's CSS cell size ("7.5x18"), so diagnostics can name the metric a
// grid was fitted against. Never writes; '' when the renderer is not attached.
function _terminalCellMetricKey(s) {
  try {
    const cell = s.term._core._renderService.dimensions.css.cell;
    return cell.width > 0 && cell.height > 0 ? cell.width + 'x' + cell.height : '';
  } catch { /* expected: renderer not attached yet (terminal not opened, or disposed) */ return ''; }
}

function _markTerminalRendererChanged(s, reason) {
  const v = _bumpTerminalViewEpoch(s, 'rendererEpoch', reason || 'renderer');
  if (v) _setTerminalViewPhase(s, _terminalRestorePhases().PAINT_SETTLING, reason || 'renderer');
  // Renderer/DPI/WebGL change = situation changed; re-validate on the next switch.
  _requestFitIfCellMetricChanged(s);
}

// One-time page beacon when the cell-metric patch did not align every DOM renderer.
let _cellMetricPatchBeaconSent = false;

// One frame later: xterm publishes the new renderer's dimensions inside setRenderer/handleResize,
// and this keeps the pane refit out of the swap's own call stack. The first observation is a
// baseline, not a change; a hidden terminal only records the key (re-evaluated on switch-in).
function _requestFitIfCellMetricChanged(s) {
  if (!s || !s.term || !s._id) return;
  if (!_cellMetricPatchBeaconSent) {
    _cellMetricPatchBeaconSent = true;
    const status = window.XtermCtmPatches?.cellMetricPatchStatus?.();
    if (!status || status.failed > 0 || status.installed === false) {
      _recordTerminalGridClientDiagnostic(s, s._id, 'cell-metric-patch-unavailable', status || { installed: false, aligned: 0, failed: 0 });
    }
  }
  requestOwnerFrame(s, '_cellMetricFitRaf', function fitIfCellMetricChanged() {
    if (!s.term) return;
    const key = _terminalCellMetricKey(s);
    if (!key || key === s._terminalCellMetricLastKey) return;
    const first = !s._terminalCellMetricLastKey;
    s._terminalCellMetricLastKey = key;
    if (first) return;
    if (state.activeTab !== s._id && !isSessionVisibleInSplit(s._id)) return;
    _scheduleTerminalPaneRefit(s, s._id, 'cell-metric-changed');
  });
}

function _markTerminalLayoutChanged(s, reason) {
  const v = _bumpTerminalViewEpoch(s, 'layoutEpoch', reason || 'layout');
  if (v) _setTerminalViewPhase(s, _terminalRestorePhases().PAINT_SETTLING, reason || 'layout');
  // Layout/dims change (fit, resize, geometry) = situation changed; re-validate.
  // Stamp the moment the client's OWN
  // grid last changed, for frame-skew-paint's `sinceLocalGridChangeMs`. This is already the converged call site
  // for "local layout changed" — reached by the unsuppressed xterm 'resize' event (any term.resize
  // xterm itself observes), by _fitTerminalWithBaseline (the chokepoint _fitTerminalPreservingViewport
  // and its other callers funnel through), and by _syncCodexActiveComposerGeometry's direct
  // term.resize() (the codex attachment-shelf geometry path).
  if (s) s._lastLocalTermGridChangeAt = Date.now();
  if (s && typeof _noteTerminalWidthDrop === 'function') _noteTerminalWidthDrop(s, reason);
}

function _markTerminalContentChanged(s, reason) {
  const v = _bumpTerminalViewEpoch(s, 'contentEpoch', reason || 'content');
  if (v) _setTerminalViewPhase(s, _terminalRestorePhases().PAINT_SETTLING, reason || 'content');
  // Content changed = the previously validated render frame is no longer authoritative.
}

function _updateTerminalVisibilityState(id, reason) {
  const s = state.sessions.get(id);
  if (!s) return null;
  const v = _sessionViewState(s, id);
  const next = _sessionVisibility(id);
  if (v.visibility !== next) {
    const previous = v.visibility;
    v.visibility = next;
    v.visibilityAt = Date.now();
    v.visibilityReason = reason || 'visibility';
    v.visibilityEpoch = Number(v.visibilityEpoch || 0) + 1;
    if (s._terminalMeasurementLedger) s._terminalMeasurementLedger.invalidate();
    _sessionGeometryRuntimeFor(s)?.setMeasurement(null);
    if (previous === 'hidden' && next !== 'hidden') {
      _armTerminalViewReadyBackstop(s, _terminalViewReadyBlockers(s));
    }
  }
  return v;
}

function _terminalWebglRolloutEnabled() {
  // The steward bounds active contexts, but renderer swaps still need a refit,
  // buffer reconciliation and the authoritative snapshot transaction.
  // Keep those invariants intact when changing this rollout path.
  return typeof window !== 'undefined'
    && window.CTM_WEBGL_STEWARD !== false
    && window.CTM_TERMINAL_WEBGL !== false
    && !!_terminalWebglSteward;
}

function _hasHardwareTerminalWebgl() {
  if (typeof _terminalHardwareWebglAvailable === 'boolean') return _terminalHardwareWebglAvailable;
  let gl = null;
  try {
    const canvas = document.createElement('canvas');
    gl = canvas.getContext('webgl2') || canvas.getContext('webgl');
    if (!gl) return (_terminalHardwareWebglAvailable = false);
    const extension = gl.getExtension('WEBGL_debug_renderer_info');
    const renderer = extension
      ? gl.getParameter(extension.UNMASKED_RENDERER_WEBGL)
      : gl.getParameter(gl.RENDERER);
    const software = window.WebGLSteward
      && typeof window.WebGLSteward.isSoftwareWebglRenderer === 'function'
      && window.WebGLSteward.isSoftwareWebglRenderer(renderer);
    // Rendering scenarios run Chrome's SwiftShader deliberately. This is a server-injected
    // boot fact plus a per-test opt-in; normal product pages never promote software WebGL.
    const renderTestOverride = window.__CTM_RENDER_TEST__ === true
      && window.__CTM_RENDER_TEST_ALLOW_SOFTWARE_WEBGL__ === true;
    _terminalHardwareWebglAvailable = !software || renderTestOverride;
  } catch (_) {
    // Preserve the existing capability fallback when privacy controls hide the
    // renderer string; addon creation still has its own guarded failure path.
    _terminalHardwareWebglAvailable = true;
  } finally {
    // Capability probing must not consume one of Chromium's bounded WebGL contexts.
    try { gl?.getExtension('WEBGL_lose_context')?.loseContext(); } catch (_) {}
  }
  return _terminalHardwareWebglAvailable;
}

function _canUseHardwareTerminalWebgl() {
  return _terminalWebglRolloutEnabled()
    && _hasHardwareTerminalWebgl()
    && typeof WebglAddon !== 'undefined'
    && typeof WebglAddon.WebglAddon === 'function';
}

function _terminalRendererMode(id, visibleSessionIds) {
  let mode;
  if (window.ClientHealthCore && typeof window.ClientHealthCore.rendererModeForSession === 'function') {
    mode = window.ClientHealthCore.rendererModeForSession(id, state.activeTab, visibleSessionIds);
  } else {
    mode = id === state.activeTab ? 'webgl' : (visibleSessionIds.has(id) ? 'canvas' : 'parked');
  }
  // A terminal on canvas probation (2 context losses within 10 min) stays on
  // canvas for the rest of the incident TTL, even though it would otherwise be the active tab
  // and eligible for webgl — unbounded retries here re-trigger the steward's own eviction
  // cascade. Flag-gated so CTM_RENDERER_LADDER='0' is byte-identical to before.
  if (mode === 'webgl' && true
      && _terminalWebglSteward && _terminalWebglSteward.isOnProbation(id)) {
    return 'canvas';
  }
  return mode === 'webgl' && !_canUseHardwareTerminalWebgl() ? 'canvas' : mode;
}

function _disposeTerminalWebgl(s) {
  if (!s) return false;
  s._webglLoadToken = Number(s._webglLoadToken || 0) + 1;
  s._webglLoadPending = false;
  clearTimeout(s._webglLoadRetryTimer);
  s._webglLoadRetryTimer = null;
  const released = _terminalWebglSteward && s._id
    ? _terminalWebglSteward.release(s._id)
    : false;
  if (!released && !s._webglAddon) return false;
  if (!released) {
    try { s._webglAddon.dispose(); } catch {
      /* expected: dispose() can throw if the WebGL context is already lost/torn down; the
         reference is nulled out on the next line either way, so the addon is discarded
         regardless of whether dispose() itself completed cleanly. */
    }
  }
  s._webglAddon = null;
  return true;
}

function _releaseWarmTerminalRenderer(s, reason) {
  if (!s || !s.term || s._exited) return false;
  if (!_disposeTerminalWebgl(s)) return false;
  s._rendererMode = 'canvas';
  _markTerminalRendererChanged(s, `renderer-canvas:${reason || 'warm'}`);
  return true;
}

function _ensureTerminalWebgl(s, reason, options) {
  const replace = !!(options && options.replace);
  // Honour canvas probation here too, not just in _terminalRendererMode — this
  // is the other caller that can acquire a WebGL context (activation, manual reflow, force-paint
  // reset). Flag-gated to match _terminalRendererMode's gate.
  const onProbation = !!(s && true
    && _terminalWebglSteward && _terminalWebglSteward.isOnProbation(s._id));
  const canOwnWebgl = !!(s && s._loadWebgl && s._id === state.activeTab
    && _canUseHardwareTerminalWebgl() && !onProbation);
  if (!canOwnWebgl) {
    if (_disposeTerminalWebgl(s)) {
      if (s) s._rendererMode = 'canvas';
      _markTerminalRendererChanged(s, `renderer-canvas:${reason || 'policy'}`);
    }
    return false;
  }
  if (s._webglAddon && !replace) {
    _terminalWebglSteward.focus(s._id, () => null);
    return true;
  }
  if (s._webglAddon) _disposeTerminalWebgl(s);
  try {
    const holder = _terminalWebglSteward.focus(s._id, () => {
      const addon = s._loadWebgl();
      if (!addon) return null;
      return {
        addon,
        dispose() {
          try { addon.dispose(); } catch {
            /* expected: same as _disposeTerminalWebgl — dispose() failing on an
               already-torn context doesn't block the reference cleanup / renderer-mode
               fallback below it. */
          }
          const wasCurrent = s._webglAddon === addon;
          if (wasCurrent) s._webglAddon = null;
          if (s._rendererMode !== 'parked') s._rendererMode = 'canvas';
          // Marks whenever this addon was still current. This is the only mark for a steward LRU
          // eviction; an explicit _disposeTerminalWebgl / contextLost path also marks from its
          // caller (a harmless duplicate: the epoch bumps twice, the refit is coalesced). A
          // superseded addon does not mark.
          if (wasCurrent) _markTerminalRendererChanged(s, 'renderer-canvas:steward-dispose');
        },
      };
    });
    s._webglAddon = holder?.addon || null;
    if (s._webglAddon) {
      s._rendererMode = 'webgl';
      clearTimeout(s._focusedNoWebglTimer);
      s._focusedNoWebglTimer = null;
      s._focusedNoWebglReported = false;
      _markTerminalRendererChanged(s, `renderer-webgl:${reason || 'visibility'}`);
      return true;
    }
  } catch {
    /* expected: WebGL addon load/focus can fail (context creation, driver issue); the lines
       below already fall back to canvas mode and null out the addon, matching the same
       fallback the !canOwnWebgl branch above takes. */
  }
  s._webglAddon = null;
  s._rendererMode = 'canvas';
  return false;
}

function _activationRendererSwapPending(s) {
  return !!(s && s._loadWebgl && s._webglAddon === null && _canUseHardwareTerminalWebgl());
}

function _activationRendererSwapCause(s) {
  if (s && s._rendererContextLostPending) {
    s._rendererContextLostPending = false;
    return 'context-loss';
  }
  return 'renderer-swap';
}

function _scheduleTerminalWebglUpgrade(s, reason) {
  if (!s || !s.term || !s._loadWebgl || s._webglAddon || s._webglLoadPending) return false;
  if (s._id !== state.activeTab || !_canUseHardwareTerminalWebgl()) return false;
  // No upgrade is scheduled for a terminal on canvas probation.
  if (true && _terminalWebglSteward
      && _terminalWebglSteward.isOnProbation(s._id)) return false;
  clearTimeout(s._webglLoadRetryTimer);
  s._webglLoadRetryTimer = null;
  if (!s._webglDeferStartedAt) s._webglDeferStartedAt = Date.now();
  s._webglLoadPending = true;
  const token = Number(s._webglLoadToken || 0) + 1;
  s._webglLoadToken = token;
  const run = () => {
    if (!s.term || s._webglLoadToken !== token) return;
    const writerIdle = _terminalWriterIdleForSyncRepair(s);
    const inputAgeMs = _terminalRecentInputAgeMs(s);
    const inputPending = typeof ctmInputPending === 'function' && ctmInputPending();
    const shouldDefer = window.WebGLSteward
      && typeof window.WebGLSteward.shouldDeferWebglUpgrade === 'function'
      ? window.WebGLSteward.shouldDeferWebglUpgrade({
        inputPending,
        inputAgeMs,
        writerIdle,
        inputQuietMs: TERMINAL_INTERACTIVE_CHUNK_INPUT_WINDOW_MS,
        deferStartedAt: s._webglDeferStartedAt,
        now: Date.now(),
      })
      : inputPending || !writerIdle
        || inputAgeMs <= TERMINAL_INTERACTIVE_CHUNK_INPUT_WINDOW_MS;
    if (shouldDefer) {
      s._webglLoadPending = false;
      s._webglLoadRetryTimer = setTimeout(() => {
        s._webglLoadRetryTimer = null;
        _scheduleTerminalWebglUpgrade(s, `${reason || 'visibility'}-idle-retry`);
      }, 200);
      return;
    }
    s._webglLoadPending = false;
    s._webglDeferStartedAt = 0;
    if (s._id !== state.activeTab || !_canUseHardwareTerminalWebgl()) return;
    if (_ensureTerminalWebgl(s, reason || 'visibility')) {
      _queueTerminalActivationGridCorrection(s, s._id, 'terminal-activation-renderer-upgrade');
    }
  };
  if (typeof requestIdleCallback === 'function') {
    requestIdleCallback(run, { timeout: 500 });
  } else {
    setTimeout(run, 0);
  }
  return true;
}

function _reportTerminalWebglState(reason, options = {}) {
  if (!_terminalWebglSteward) return;
  const snapshot = _terminalWebglSteward.getState();
  const signature = `${snapshot.active}:${snapshot.holders}:${snapshot.evictions}:${state.activeTab || ''}`;
  if (signature === _lastTerminalWebglStateSignature && options.force !== true) return;
  _lastTerminalWebglStateSignature = signature;
  if (!state.activeTab) return;
  send({
    type: 'client-diag',
    id: state.activeTab,
    event: 'webgl-state',
    details: {
      active: Number(snapshot.active) || 0,
      holders: Number(snapshot.holders) || 0,
      evictions: Number(snapshot.evictions) || 0,
      reason: String(reason || '').slice(0, 40),
    },
  });
}

function _handleTerminalWebglContextRestored(id) {
  if (false) return;
  if (_terminalWebglSteward) _terminalWebglSteward.noteRestored(id);
  const restoredSession = state.sessions.get(id);
  if (!restoredSession) return;
  _scheduleTerminalWebglUpgrade(restoredSession, 'context-restored');
  _reportTerminalWebglState('context-restored', { force: true });
}

function _armFocusedTerminalNoWebglDiagnostic() {
  for (const [id, s] of state.sessions) {
    if (!s || s.meta?.type === 'memda') continue;
    if (id !== state.activeTab || !s.term) {
      clearTimeout(s._focusedNoWebglTimer);
      s._focusedNoWebglTimer = null;
      s._focusedNoWebglReported = false;
      continue;
    }
    if (s._webglAddon) {
      clearTimeout(s._focusedNoWebglTimer);
      s._focusedNoWebglTimer = null;
      s._focusedNoWebglReported = false;
      continue;
    }
    if (s._focusedNoWebglTimer || s._focusedNoWebglReported) continue;
    s._focusedNoWebglTimer = setTimeout(() => {
      s._focusedNoWebglTimer = null;
      if (state.activeTab !== id || !s.term || s._webglAddon || s._focusedNoWebglReported) return;
      s._focusedNoWebglReported = true;
      send({
        type: 'client-diag',
        id,
        event: 'focused-terminal-no-webgl',
        details: {
          waitedMs: 5000,
          supported: _canUseHardwareTerminalWebgl(),
        },
      });
      if (document.visibilityState === 'visible'
          && state.activeTab === id
          && _canUseHardwareTerminalWebgl()) {
        _reportRenderRecoveryObservation({
          directive: 'rescue',
          reason: 'focused-terminal-no-webgl',
          sessionId: id,
        });
      }
    }, 5000);
  }
}

function _drainPendingTerminalWebglReacquire(reason) {
  if (!_terminalWebglSteward) return [];
  const drained = _terminalWebglSteward.drainPendingReacquire();
  for (const id of drained) {
    const session = state.sessions.get(id);
    if (session && session._webglAddon === null) {
      _scheduleTerminalWebglUpgrade(session, `${reason || 'visibility'}-pending-reacquire`);
    }
  }
  return drained;
}

function _rebalanceTerminalRenderers(reason) {
  const visibleSessionIds = new Set();
  for (const [id] of state.sessions) {
    if (_sessionVisibility(id) !== 'hidden') visibleSessionIds.add(id);
  }
  for (const [id, s] of state.sessions) {
    if (!s || !s.term || s.meta?.type === 'memda') continue;
    const mode = _terminalRendererMode(id, visibleSessionIds);
    s._rendererMode = mode;
    if (mode !== 'webgl') {
      if (_disposeTerminalWebgl(s)) _markTerminalRendererChanged(s, `renderer-${mode}:${reason || 'visibility'}`);
      if (mode === 'parked') {
        clearTimeout(s._focusedNoWebglTimer);
        s._focusedNoWebglTimer = null;
      }
      continue;
    }
    _scheduleTerminalWebglUpgrade(s, reason || 'visibility');
  }
  _reportTerminalWebglState(reason || 'visibility', {
    force: reason === 'visible' || reason === 'rescue',
  });
  _armFocusedTerminalNoWebglDiagnostic();
}

function _updateAllTerminalVisibilityStates(reason) {
  for (const [id] of state.sessions) _updateTerminalVisibilityState(id, reason);
  _rebalanceTerminalRenderers(reason);
}

function _markTerminalRestoreRequest(s, source, extra) {
  if (!s) return 0;
  const now = Date.now();
  const restoreSeq = Number(s._terminalRestoreRequestSeq || 0) + 1;
  s._terminalRestoreRequestSeq = restoreSeq;
  s._snapshotRequestedAt = now;
  s._snapshotRequestSeq = Number(s._terminalMutationSeq || 0);
  s._snapshotRequestStateSyncSeq = Math.max(
    Number(s._stateSyncBaseline?.seq || 0),
    Number(s._stateSyncLastRenderedSeq || 0),
  );
  s._snapshotRequestSource = source || 'snapshot';
  s._snapshotRequestReason = s._snapshotRequestSource;
  if (!s._terminalRestoreRequestsBySeq) s._terminalRestoreRequestsBySeq = Object.create(null);
  s._terminalRestoreRequestsBySeq[restoreSeq] = {
    source: s._snapshotRequestSource,
    at: now,
    stateSyncSeq: s._snapshotRequestStateSyncSeq,
    redraw: extra?.redraw === true,
  };
  for (const key of Object.keys(s._terminalRestoreRequestsBySeq)) {
    const keySeq = Number(key);
    if (Number.isFinite(keySeq) && keySeq < restoreSeq - 20) delete s._terminalRestoreRequestsBySeq[key];
  }
  const v = _sessionViewState(s);
  if (v) {
    const type = source || 'snapshot';
    if (type === 'attach') v.attachEpoch = Number(v.attachEpoch || 0) + 1;
    if (type === 'attach' || type === 'snapshot' || type === 'reflow') {
      v.restoreEpoch = Number(v.restoreEpoch || 0) + 1;
    }
    v.viewEpoch = Number(v.viewEpoch || 0) + 1;
    v.lastRequest = {
      type,
      requestedAt: now,
      cols: Number(extra?.cols || 0),
      rows: Number(extra?.rows || 0),
      scrollback: extra?.scrollback,
      redraw: extra?.redraw === true,
    };
    if (!v.requests) v.requests = {};
    v.requests[type] = v.lastRequest;
    const phases = _terminalRestorePhases();
    const nextPhase = (typeof TerminalRestoreState !== 'undefined' && TerminalRestoreState.requestPhase)
      ? TerminalRestoreState.requestPhase(type)
      : (type === 'attach' ? phases.ATTACH_REQUESTED : phases.SNAPSHOT_REQUESTED);
    if (nextPhase) _setTerminalViewPhase(s, nextPhase, 'restore-request:' + type);
  }
  _terminalRenderMarkDirty(s, 'restore-request:' + s._snapshotRequestSource);
  _maybeDismissRestartOverlay('restore-request');
  return now;
}

function _recordActivationSettleNoop(s, id, source) {
  if (window.CTM_SETTLE_FIT_NOOP === false) return;
  try {
    if (!s || !id) return;
    send({
      type: 'client-diag', id, event: 'activation-settle-noop',
      details: {
        source: String(source || ''),
        switchId: s._switchPaintEpisode ? s._switchPaintEpisode.switchId : undefined,
        cols: s.term ? s.term.cols : 0,
        rows: s.term ? s.term.rows : 0,
      },
    });
  } catch (_) {}
}

function _terminalResizeEmitSite(reason) {
  const value = String(reason || '').toLowerCase();
  if (value.includes('geometry-claim')) return 'claim';
  if (value.includes('state-sync')) return 'state-sync';
  if (value.includes('reconcile')) return 'reconcile';
  if (value.includes('viewer-role')) return 'viewer-role';
  if (value.includes('alternate')) return 'alternate-buffer';
  if (value.includes('composer')) return 'composer';
  if (value.includes('snapshot')) return 'snapshot';
  if (value.includes('activation') || value.includes('activate')) return 'activation';
  if (value.includes('restore')) return 'restore';
  if (value.includes('reconnect')) return 'reconnect';
  if (value.includes('xterm')) return 'xterm';
  if (value.includes('fit')) return 'fit';
  return 'unknown';
}

// The reassert loop must end WITHOUT touching the resize dedupe. `_lastResizeSentCols/Rows`
// mean "the grid the server has already been told" and are the input to the `sameAsLast`
// dedupe below; both call paths wrote them from the geometry-claim branch (which sends a CLAIM,
// not a resize) and made the reassert's `force` depend on them. That swallowed every
// UNFORCED resize -- the claim ACK replays the coalesced resize through this same chokepoint
// with the caller's original opts, so `sameAsLast` rejected the replay and no `resize` ever
// reached the wire (the PTY/mirror stayed on the old grid while the browser rendered the new
// one) -- and it inverted the reassert: force was granted exactly when the dedupe would have
// passed anyway and denied exactly when it would have blocked, so a same-dims reassert could
// never repair a stale PTY grid again.
// The claim branch records its own `_lastGeometryClaimSentCols/Rows/At` (cleared
// wherever a pending claim is discarded, so a rejected claim can be retried), the resize
// dedupe fields are written only by a real send, and the reassert asks "is the grid I want to
// assert already out as a claim?" -- if it is, the caller skips the send entirely; if it is
// not, it forces a send anyway, so a forced reassert still reaches the wire.
function _reassertAlreadyClaimed(s, cols, rows) {
  return Number(s?._lastGeometryClaimSentCols || 0) === Number(cols)
    && Number(s?._lastGeometryClaimSentRows || 0) === Number(rows);
}

function _sendTerminalResizeIfChanged(s, id, reason, opts) {
  opts = opts || {};
  if (!s || !s.term || !id) return false;
  const cols = Number(opts.cols || s.term.cols || 0);
  const rows = Number(opts.rows || s.term.rows || 0);
  if (!cols || !rows) return false;
  // A retained terminal becomes measurable before its activation transaction has
  // chosen a stable pane grid. During that interval generic heartbeat/reconcile
  // callbacks must not SIGWINCH the PTY from a transient display:none -> visible
  // measurement. The hot-activation geometry owner releases this lease and sends
  // the one accepted correction with activationGridCorrection=true.
  if (s._hotActivationGeometryPending && opts.activationGridCorrection !== true) {
    const v = _sessionViewState(s, id);
    if (v) v.lastResizeSkipped = { cols, rows, reason: 'hot-activation-geometry-pending', at: Date.now() };
    return false;
  }
  // Never SIGWINCH an agent TUI's PTY while output is in flight: hold the send and
  // re-apply once the stream goes quiet (or a max-hold elapses), so the TUI never
  // re-emits its in-flight message at a new width (duplicate-scrollback bug). force /
  // the deferred re-apply itself are exempt, and plain shell PTYs are never held
  // (_isAgentTuiSession). This is the lowest chokepoint, so it also catches the
  // bypass paths (activation / alt-buffer / hot-reuse) that skip the fit-side hold.
  const hasResizeBaseline = Number(s._lastResizeSentCols || 0) > 0
    && Number(s._lastResizeSentRows || 0) > 0;
  if (!opts.force && !opts._fromDeferredApply && hasResizeBaseline
      && _isAgentTuiSession(s) && _isSessionStreaming(s)) {
    _deferResizeDuringStream(s, id, reason, { cols, rows });
    return false;
  }
  const sameAsLast = Number(s._lastResizeSentCols || 0) === cols && Number(s._lastResizeSentRows || 0) === rows;
  if (sameAsLast && !opts.force) {
    const v = _sessionViewState(s, id);
    if (v) v.lastResizeSkipped = { cols, rows, reason: reason || 'no-op', at: Date.now() };
    return false;
  }
  // Belt-and-suspenders: even if a chrome toggle slips past the layout-overlay fix, never
  // SIGWINCH an agent TUI for a same-width ≤3-row flap NOW (it would re-emit a duplicate
  // scrollback block). But don't drop it either — QUEUE it through StreamResizePolicy: a
  // transient (banner/queue-bar) bounces back within the flapMinHoldMs floor and drops
  // with zero SIGWINCHes, while a PERSISTENT correction applies once. Dropping outright
  // deadlocked a client whose true fit disagreed with a stale PTY grid forever (a PTY
  // whose rows lag the settled fit). force / deferred-apply / fresh-session /
  // real cols+large-delta resizes are exempt (see _isAgentMicroRowsFlapDims).
  if (!opts.force && !opts._fromDeferredApply && _isAgentMicroRowsFlapDims(s, cols, rows)) {
    _recordRowsFlapDiagnostic(s, id, 'micro-flap-suppressed:' + (reason || ''),
      { cols: Number(s._lastResizeSentCols || 0), rows: Number(s._lastResizeSentRows || 0) }, { cols, rows });
    const v = _sessionViewState(s, id);
    if (v) v.lastResizeSkipped = { cols, rows, reason: 'micro-flap-suppressed', at: Date.now() };
    _deferResizeDuringStream(s, id, reason || 'micro-flap', { cols, rows });
    return false;
  }
  if (true) {
    const measurement = _currentTerminalGeometryMeasurementV2(s, id);
    const snapshot = _sessionGeometrySnapshot(s);
    const accepted = snapshot.acceptedMeasurement;
    const acceptedCurrentMeasurement = measurement
      && accepted
      && Number(accepted.socketGeneration) === Number(state._socketGeneration || 0)
      && Number(measurement.socketGeneration) === Number(accepted.socketGeneration)
      && Number(measurement.measurementId) === Number(accepted.measurementId)
      && Number(snapshot.ownerGeneration) === Number(accepted.ownerGeneration)
      && Number(snapshot.committedGrid?.cols) === cols
      && Number(snapshot.committedGrid?.rows) === rows
      && Number(accepted.cols) === cols
      && Number(accepted.rows) === rows
      && Number(measurement.cols) === cols
      && Number(measurement.rows) === rows
      && s._geometryClaimDispositionV2 === 'accepted';
    if (!acceptedCurrentMeasurement) {
      // Coalesce to the newest resize while its exact fit proof acquires a
      // lease. The ACK path re-enters this chokepoint once, with the same
      // policy flags, so v2 clients never downgrade to an unfenced resize.
      s._terminalGeometryPendingResizeV2 = {
        id: String(id),
        reason: reason || 'geometry-claim-pending',
        opts: {
          cols,
          rows,
          force: opts.force === true,
          _fromDeferredApply: opts._fromDeferredApply === true,
          activationGridCorrection: opts.activationGridCorrection === true,
          emitSite: opts.emitSite ? String(opts.emitSite).slice(0, 80) : undefined,
        },
      };
      if (opts.force === true && typeof _recordTerminalFitMeasurement === 'function' && window.TerminalGeometryClaim) {
        // A forced reassert must
        // reach the wire. recordFit returns the same proof for an unchanged grid, so
        // clear the claim dedupe first; the record path creates a missing ledger and
        // re-sends the claim (disposition != accepted).
        s._terminalGeometryClaimSentKeyV2 = null;
        _recordTerminalFitMeasurement(s, id, { cols, rows });
        _sendTerminalGeometryClaimV2(s, id, s._terminalGeometryClaimIntentV2 || 'activation');
      } else {
        _sendTerminalGeometryClaimV2(s, id, s._terminalGeometryClaimIntentV2 || 'activation');
      }
      // Record the grid this CLAIM asserts, in its
      // own fields. This branch sent a claim, not a resize, so it must not touch the
      // resize dedupe's baseline (`_lastResizeSentCols/Rows`) -- the claim ACK replays the
      // coalesced resize through this same chokepoint and would be deduped against a grid
      // that never reached the wire. The reassert senders dedupe on these fields instead
      // (_reassertAlreadyClaimed), which is what ends the every-2s reassert loop.
      s._lastGeometryClaimSentCols = cols;
      s._lastGeometryClaimSentRows = rows;
      s._lastGeometryClaimSentAt = Date.now();
      return false;
    }
    // A newer, authoritative resize supersedes any work that was coalesced
    // while a different measurement was awaiting its claim ACK.
    s._terminalGeometryPendingResizeV2 = null;
  }
  _markClientUiRefreshOutputSuppression(s);
  _recordRowsFlapDiagnostic(s, id, 'resize-send:' + (reason || ''), {
    cols: Number(s._lastResizeSentCols || 0), rows: Number(s._lastResizeSentRows || 0),
  }, { cols, rows });
  s._lastResizeSentCols = cols;
  s._lastResizeSentRows = rows;
  s._lastResizeSentAt = Date.now();
  const emitSite = _terminalResizeEmitSite(opts.emitSite || reason);
  const geometryFence = s._geometryClaimDispositionV2 === 'accepted' && _sessionGeometrySnapshot(s).measurement
      && Number(_sessionGeometrySnapshot(s).measurement.cols) === cols
      && Number(_sessionGeometrySnapshot(s).measurement.rows) === rows ? {
      geometryProtocolVersion: 2,
      socketGeneration: Number(state._socketGeneration || 0),
      ownerGeneration: Number(_sessionGeometrySnapshot(s).ownerGeneration || 0),
      measurementId: Number(_sessionGeometrySnapshot(s).measurement.measurementId || 0),
      layoutEpoch: Number(_sessionGeometrySnapshot(s).measurement.layoutEpoch || 0),
    } : null;
  send(geometryFence ? {
    type: 'resize', id, cols, rows, ...geometryFence, emitSite,
  } : {
    type: 'resize', id, cols, rows,
    gridSource: terminalGridProvenance(s),
    terminalDimsMeasured: _terminalRestoreDimsAreMeasured(id, { cols, rows }),
    emitSite,
  });
  if (terminalGridProvenance(s) === 'measured' && _sessionGeometrySnapshot(s).correctionFence
      && opts.activationGridCorrection === true) {
    _sessionGeometryRuntimeFor(s)?.setCorrectionFence(0);
    s._terminalGeometryCorrectionTarget = null;
  }
  return true;
}

function _syncCodexActiveComposerGeometry(s, id, reason, opts) {
  opts = opts || {};
  if (!s || !s.term || !s.fitAddon || !id) return false;
  if (_clientAgentTypeForSession(s) !== 'codex') return false;
  if (state.activeTab !== id && !isSessionVisibleInSplit(id)) return false;
  const active = _codexNativeComposerQuietActive(s) || !!(opts.allowPredicted && _activeTerminalHasFocus(s));
  if (!active) return false;

  const now = Date.now();
  const currentCols = Number(s.term.cols || 0);
  const currentRows = Number(s.term.rows || 0);
  const resizeSendPending = currentCols > 0 && currentRows > 0 &&
    (Number(s._lastResizeSentCols || 0) !== currentCols || Number(s._lastResizeSentRows || 0) !== currentRows);
  const debounceMs = Number.isFinite(opts.debounceMs) ? Math.max(0, Number(opts.debounceMs)) : 0;
  if (!opts.force && !resizeSendPending && debounceMs > 0) {
    const checkedAt = Number(s._codexActiveComposerGeometryCheckedAt || 0);
    if (checkedAt && now - checkedAt < debounceMs) return false;
  }
  s._codexActiveComposerGeometryCheckedAt = now;

  let cols = currentCols;
  let rows = currentRows;
  try {
    const proposed = s.fitAddon.proposeDimensions();
    if (proposed && Number(proposed.cols || 0) > 0 && Number(proposed.rows || 0) > 0) {
      cols = Number(proposed.cols);
      rows = Number(proposed.rows);
    }
  } catch {
    // Hidden or not-yet-measured terminals fall back to their current xterm size.
  }
  if (!cols || !rows) return false;

  const resizeNeeded = cols !== currentCols || rows !== currentRows;
  const allowTermResize = opts.allowTermResize === true;
  if (resizeNeeded && !allowTermResize) {
    s._codexActiveComposerDeferredFitAt = now;
    s._codexActiveComposerDeferredFitReason = reason || 'codex-active-composer-geometry';
    s._codexActiveComposerDeferredCols = cols;
    s._codexActiveComposerDeferredRows = rows;
    if (opts.deferFit !== false) {
      _scheduleCodexDeferredFit(s, id, {
        sendResize: true,
        resizeReason: reason || 'codex-active-composer-geometry',
      }, reason || 'codex-active-composer-geometry');
    }
  } else if (resizeNeeded) {
    const wasSuppressed = !!s._suppressResize;
    s._suppressResize = true;
    try {
      const resizeTerm = () => s.term.resize(cols, rows);
      const controller = s.terminalRenderController;
      if (controller && typeof controller.withTerminalMutation === 'function') {
        controller.withTerminalMutation(reason || 'codex-active-composer-geometry', resizeTerm);
      } else {
        resizeTerm();
      }
      _markTerminalLayoutChanged(s, 'codex-active-composer-geometry:' + (reason || 'resize'));
    } catch {
      return false;
    } finally {
      s._suppressResize = wasSuppressed;
    }
  }

  // Report the grid xterm HOLDS after the resize above, never the proposal. The local
  // agent-TUI cols pin refuses a narrower proposal, so `cols`/`rows` are often not what the client
  // ended up with -- and `_sendTerminalResizeIfChanged` puts opts.cols on the wire verbatim, which
  // would tell the server to resize its PTY to a width this client does not hold.
  const heldCols = Number(s.term.cols) || currentCols;
  const heldRows = Number(s.term.rows) || currentRows;
  const sent = _sendTerminalResizeIfChanged(s, id, reason || 'codex-active-composer-geometry', {
    cols: allowTermResize ? heldCols : currentCols,
    rows: allowTermResize ? heldRows : currentRows,
  });
  if (resizeNeeded || sent) {
    s._codexActiveComposerGeometrySyncedAt = now;
    s._codexActiveComposerGeometrySyncReason = reason || 'codex-active-composer-geometry';
    s._codexActiveComposerGeometrySyncedCols = allowTermResize ? heldCols : currentCols;
    s._codexActiveComposerGeometrySyncedRows = allowTermResize ? heldRows : currentRows;
  }
  return !!(resizeNeeded || sent);
}

function _scheduleCodexDeferredFit(s, sessionId, opts, reason) {
  if (!s || !s.term || !s.fitAddon || !sessionId) return false;
  clearTimeout(s._codexDeferredFitTimer);
  s._codexDeferredFitReason = reason || opts?.resizeReason || 'codex-deferred-fit';
  s._codexDeferredFitOpts = { ...(opts || {}) };
  s._codexDeferredFitTimer = setTimeout(() => {
    s._codexDeferredFitTimer = null;
    if (!s || !s.term || !s.fitAddon) return;
    if (state.activeTab !== sessionId && !isSessionVisibleInSplit(sessionId)) return;
    if (_codexNativeComposerLayoutHoldActive(s)) {
      _scheduleCodexDeferredFit(s, sessionId, opts, 'retry:' + (reason || 'codex-deferred-fit'));
      return;
    }
    _fitTerminalPreservingViewport(s, sessionId, opts || {});
  }, CODEX_NATIVE_COMPOSER_MAINTENANCE_SETTLE_MS);
  _scheduleCodexNativeComposerMaintenance(s, reason || 'codex-deferred-fit');
  return true;
}

function _deferCodexNativeComposerFitIfActive(s, sessionId, opts, reason) {
  if (!_codexNativeComposerLayoutHoldActive(s)) return false;
  _syncCodexActiveComposerGeometry(s, sessionId, reason || opts?.resizeReason || 'codex-active-composer-fit', {
    force: true,
    deferFit: false,
  });
  return _scheduleCodexDeferredFit(s, sessionId, opts || {}, reason || opts?.resizeReason || 'codex-active-composer-fit');
}

function _terminalViewReadyBlockers(s) {
  const blockers = [];
  if (!s) return ['missing-session'];
  const id = s._id;
  const visible = id && (state.activeTab === id || isSessionVisibleInSplit(id));
  if (!visible) blockers.push('not-visible');
  if (!s.term) blockers.push('missing-terminal');
  const render = _terminalRenderStateSnapshot(id);
  if (!render || !render.fullyRendered) blockers.push('render-ledger');
  if (render) {
    if (render.pendingWriteCount) blockers.push('writes=' + render.pendingWriteCount);
    if (render.pendingChars) blockers.push('pendingChars=' + render.pendingChars);
    if (render.queuedChars) blockers.push('queuedChars=' + render.queuedChars);
    if (render.scheduled) blockers.push('scheduled');
    if (render.chunking) blockers.push('chunking');
    if (render.snapshotPending) blockers.push('snapshotPending');
    const interimReadable = !!(render.interimPending &&
      s._cachedSnapshotInterim &&
      _sessionViewState(s, id)?.phase === _terminalRestorePhases().INTERIM_PAINTED &&
      _terminalBufferHasMeaningfulContent(s, 80));
    if (render.interimPending && !interimReadable) blockers.push('interimPending');
    if (render.restorePlaceholder) blockers.push('restorePlaceholder');
    if (render.restoreStartupNotice) blockers.push('restoreStartupNotice');
    if (render.needsAuthoritativeSnapshot) blockers.push('needsAuthoritativeSnapshot');
    if (render.lastBlocking) blockers.push(render.lastBlocking);
    const expectedRenderable = Number(render.expectedChars || 0) - Number(render.canceledChars || 0);
    if (expectedRenderable !== Number(render.renderedChars || 0)) blockers.push('charMismatch');
    if (render.lastDirtyAt && (!render.paintSettledAt || render.paintSettledAt < Math.max(render.lastWriteDoneAt || 0, render.lastDirtyAt || 0))) {
      blockers.push('paintPending');
    }
    if (!render.userScrollLocked && Math.abs(Number(render.viewportY || 0) - Number(render.followTarget || 0)) > 1) {
      blockers.push('viewport');
    }
  }
  const resumeState = _resumeStateForSession(s);
  if (resumeState && resumeState.dismissBlocked) blockers.push('resuming');
  return Array.from(new Set(blockers.filter(Boolean)));
}

function _terminalReadinessBackstopExcluded(s) {
  if (!s) return true;
  const rs = _resumeStateForSession(s);
  if (rs?.promptInputEnabled) return true;
  if (s._resumeBlocked) return true;
  return !!s.container?.querySelector('.snapshot-loading-overlay.is-resume-blocked');
}
