'use strict';

// The `createTerminal`
// Escape guard used to swallow Escape with NO beacon whenever any rendered `.modal` (or other
// CTM overlay) owned it -- report-only wrapper around the SAME predicate (`_ctmOverlayOwnsEscape`,
// which itself defers to `_ctmOverlayElementIsVisible` -- no second visibility test is invented
// here). `s` may be omitted (matches `_ctmOverlayOwnsEscape`'s own optional-session contract);
// `doc` defaults to the real `document` and is only ever overridden by tests. Registered as a
// client-session field (`_terminalEscapeClaimedDiagAt`) via tools/register-stabilization-surfaces.js.
function _terminalEscapeClaimedByOverlay(s, doc) {
  const d = doc || (typeof document !== 'undefined' ? document : null);
  if (!_ctmOverlayOwnsEscape(d)) return false;
  const now = Date.now();
  if (s) {
    if (now - Number(s._terminalEscapeClaimedDiagAt || 0) < 10000) return true;
    s._terminalEscapeClaimedDiagAt = now;
  }
  let modalId = '';
  let hadFocus = false;
  if (d && typeof d.getElementsByClassName === 'function') {
    const modals = d.getElementsByClassName('modal');
    let modalEl = null;
    for (let i = 0; i < modals.length; i++) {
      const el = modals[i];
      if (el.classList && el.classList.contains('hidden')) continue;
      if (_ctmOverlayElementIsVisible(el)) { modalEl = el; break; }
    }
    if (modalEl) {
      modalId = modalEl.id
        || (typeof modalEl.closest === 'function' ? (modalEl.closest('.modal-overlay')?.id || '') : '');
      const active = d.activeElement;
      hadFocus = !!(active && typeof modalEl.contains === 'function' && modalEl.contains(active));
    }
  }
  if (typeof send === 'function') {
    send({
      type: 'client-diag', id: (s && s._id) || '', event: 'terminal-escape-claimed-by-overlay',
      details: { modalId, hadFocus },
    });
  }
  return true;
}

function _syncTerminalInputOwnership(s, resumeState) {
  if (!s || !s.term || !s.term.options) return false;
  const prior = s._terminalInputOwnership || null;
  const ownership = _terminalInputOwnershipForSession(s, resumeState);
  const enabled = ownership.rawTerminalInputEnabled === true;
  s._terminalInputOwnership = ownership;
  s.term.options.disableStdin = !enabled;
  if (s.container?.dataset) {
    s.container.dataset.terminalInput = enabled ? 'ready' : 'locked';
    s.container.dataset.terminalInputBlocker = String(ownership.blockerCode || '');
  }
  if (enabled) {
    s._terminalInputBlockerNotice = '';
    s._terminalInputLockedSince = 0;
  } else if (!Number(s._terminalInputLockedSince || 0)) {
    s._terminalInputLockedSince = Date.now();
  }
  if (!enabled) _ensureReadinessHonestyMonitor();
  // Remember that input has legitimately worked on THIS socket generation. That marker is what
  // lets a later re-activation be treated as a re-establishment rather than a cold start, so a
  // layout twitch cannot revoke typing. Scoped to the socket generation on purpose: a new socket is
  // new authority and has to earn the grant again.
  if (enabled) s._terminalInputEverGrantedSocketV2 = Number(state._socketGeneration || 0);
  // Capture the authority snapshot at the INSTANT input closes. Waiting for the next slow tick is
  // how the interesting state gets overwritten before anyone looks at it. Edge-triggered on
  // purpose: this one is a point-in-time snapshot, not a watchdog.
  if (!enabled && prior?.rawTerminalInputEnabled === true) {
    _reportTerminalAuthority(s, Date.now(), true);
  }
  // This is the actual
  // false->true edge writer of `disableStdin`. `_observeResumeInputEdges`'s only other call
  // site (session-commands.js _resumeStateForSession) fires only when a resume-state publish
  // happens to run at the same moment; an ownership flip driven by a bare
  // `_syncTerminalInputOwnership(s)` call (or a resume-state publish this function was not
  // reached through) would otherwise never observe the edge, so the metric hooks it here too.
  // Reuses the `resumeState` argument and the `ownership`/`enabled` already computed above --
  // NOT a recursive `_resumeStateForSession(s)` re-fetch: that recursed back into this same
  // function (this function is `_resumeStateForSession`'s own first call), and empirically
  // (triaged against a real deferred-restore render harness) the deep synchronous reentrancy
  // silently dropped the beacon's `fetch()` before it ever reached the network -- a real,
  // reproduced defect, not a theoretical one. `_observeResumeInputEdges` no-ops safely when
  // `resumeState` is null (its own `!rs` guard), which is fine: a bare `_syncTerminalInputOwnership(s)`
  // call (the block-revoke site) only ever fires this branch on a false->true edge, and a
  // block transition goes the other way. The `_resumeInputMetricT0 !== t0` guard inside
  // `_observeResumeInputEdges` keeps this at most one report per resume even when both call
  // sites fire for the same edge.
  if (enabled && prior?.rawTerminalInputEnabled !== true
      && typeof _observeResumeInputEdges === 'function') {
    try {
      _observeResumeInputEdges(s, resumeState, null);
    } catch (_) {
      /* expected: resume metric observation is best-effort and must never block ownership sync */
    }
  }
  if ((prior?.rawTerminalInputEnabled === true) !== enabled) {
    const beacon = {
      previousReady: prior?.rawTerminalInputEnabled === true,
      newReady: enabled,
      evidence: String(ownership.blockerCode || (enabled ? 'transport-ready' : 'activation-pending')),
      socketGeneration: Number(state._socketGeneration || 0),
      renderedFrameGeneration: Number(s._stateSyncLastRenderedSeq || 0),
      // Additive telemetry field —
      // a geometry/lease disagreement is surfaced here, never as an input blocker.
      renderDegraded: ownership.renderDegraded === true,
    };
    if (state.ws?.readyState === 1) {
      try {
        send({ type: 'client-diag', id: s.id || s._id || '', event: 'terminal-input-readiness-changed', details: beacon });
      } catch (_) {
        /* expected: readiness telemetry is best-effort and must never block the input projection */
      }
    } else {
      // The socket
      // isn't usable yet -- queue this flip (one slot, latest wins) instead of dropping it, and
      // flush it with its ORIGINAL `at` once the socket becomes usable again (see
      // _flushTerminalReadinessBeaconQueue below, called from the hello-accepted path).
      s._terminalReadinessBeaconPending = { at: Date.now(), ...beacon };
    }
  }
  return enabled;
}

// Flushes every session's queued readiness-flip beacon (see the queueing branch above) once the
// socket is usable again. Follows the same per-session-loop shape as
// _flushDeferredCodexComposerMaintenance (runtime-03.js) -- both run at hello-accepted.
function _flushTerminalReadinessBeaconQueue() {
  if (state.ws?.readyState !== 1) return;
  for (const [, s] of state.sessions) {
    const pending = s?._terminalReadinessBeaconPending;
    if (!pending) continue;
    s._terminalReadinessBeaconPending = null;
    try {
      send({ type: 'client-diag', id: s.id || s._id || '', event: 'terminal-input-readiness-changed', details: pending });
    } catch (_) {
      /* expected: readiness telemetry is best-effort and must never block hello-accepted flush */
    }
  }
}
function _retryTerminalBootstrapFromUi(s) {
  const id = _resumeClientSessionId(s);
  if (!id || !s?.term || s._exited === true) return false;
  _clearTerminalBootstrapAttempt(s, id, 'manual-retry', {
    resetRetry: true, syncInput: false,
  });
  s.needsAttach = true;
  s._needsAuthoritativeSnapshot = true;
  const began = _requestTerminalBootstrap(s, id);
  if (!began) {
    s._terminalBootstrapRetryable = true;
    s._terminalBootstrapFailureReason = 'manual-retry-unavailable';
    _syncTerminalInputOwnership(s, _resumeStateForSession(s));
  }
  return began;
}

function _terminalKeyProducesProviderInput(event) {
  if (!event || event.type !== 'keydown') return false;
  if (event.metaKey || event.ctrlKey || event.altKey) return false;
  const key = String(event.key || '');
  return event.isComposing === true
    || key.length === 1
    || ['Backspace', 'Delete', 'Enter', 'Tab'].includes(key);
}

function _refuseResumeControlInput(s, data) {
  const kind = _resumeInputRefusalKind(data);
  const message = kind === 'escape'
    ? 'Esc not sent · terminal is still resuming'
    : kind === 'ctrl-c'
      ? 'Ctrl-C not sent · terminal is still resuming'
      : 'Key not sent · terminal is still resuming';
  const now = Date.now();
  if (now - Number(s?._resumeRefuseToastAt || 0) >= 5000) {
    if (s) s._resumeRefuseToastAt = now;
    toast(message, {
      type: 'info',
      key: `resume-input-refused:${s?.id || s?._id || ''}`,
      sessionId: s?.id || s?._id || '',
    });
  }
  return true;
}

// The generic 'route_unavailable' blocker (runtime-12.js's _terminalInputOwnershipForSession) is
// exactly what a deferred-restore surface shows while it waits for terminal-bootstrap to
// revive it — the notice must not read as a bare, unexplained error while that is happening.
const TERMINAL_BOOTSTRAP_FAILURE_REASON_LABELS = {
  'restore-starting': 'Restoring…',
  'restore-timeout': 'Restore timed out — retry',
  'restore-blocked': 'Restore blocked',
  'deadline': 'Terminal sync timed out — retry',
  // The wake refusal's own state, named.
  // A parked session whose Resume was refused (or is still queued) must say so, not show a bare
  // route_unavailable with no hint of what to do.
  'restore-deferred': 'Session is parked — press Resume',
  // The manual retry affordance itself is gone (runtime-13.js _retryTerminalBootstrapFromUi could
  // not even begin a bootstrap): naming the state beats echoing the raw token.
  'manual-retry-unavailable': 'Retry unavailable',
};

// Every reason the server/client can set on `s._terminalBootstrapFailureReason` must be mapped --
// 'restore-starting', 'restore-timeout', 'restore-blocked', 'deadline', 'restore-deferred',
// 'manual-retry-unavailable'. An UNKNOWN reason returns '' so the caller keeps its generic copy
// (The raw token is never shown to a person).
function _terminalBootstrapFailureReasonLabel(s) {
  const reason = String(s?._terminalBootstrapFailureReason || '');
  if (!reason) return '';
  return TERMINAL_BOOTSTRAP_FAILURE_REASON_LABELS[reason] || '';
}

// Every
// silently-refused keystroke must eventually surface, even when the blocker never CHANGES --
// a wedge that holds the SAME blocker for minutes used to toast exactly once and then go
// quiet. Re-arm on this fixed cadence for a persisting blocker, independent of the
// window-beacon cadence below (kept equal on purpose so one config change moves both).
const TERMINAL_INPUT_REFUSED_TOAST_REARM_MS = 10000;
const TERMINAL_INPUT_REFUSED_WINDOW_MS = 10000;

function _terminalInputRefusedToastCopy(s, blocker, errorCode) {
  let copy = {
    // The dead-lock blocker key that
    // used to appear here (retired, never produced by the live
    // _terminalInputOwnershipForSession ladder) is deleted rather than kept unreachable.
    socket_disconnected: 'Input is locked because CTM is disconnected. Nothing was queued.',
    activation_deadline: 'Terminal activation did not finish. Input remains locked to prevent sending keys to stale output.',
    activation_pending: 'Input is locked while CTM verifies the live terminal.',
    // Split out of
    // activation_pending — the lease is stale/ungranted rather than a cold activation deadline
    // in flight. Same copy as before the split so user-visible behavior is unchanged.
    lease_stale: 'Input is locked while CTM verifies the live terminal.',
    // A read-only secondary viewer: another window or device holds the terminal's input lease.
    // CTM is not verifying anything here — typing is a request to take control back, so name
    // the other controller instead of reusing the generic verification sentence above.
    read_only: 'Another window or device is controlling this terminal. Typing here asks to take it over.',
    provider_prompt_unverified: 'This recovered approval prompt is not yet verified. Nothing was sent.',
    // Shown when an overlay
    // entry attempt fails before ever mounting -- the literal `${errorCode}` below is
    // substituted at the bottom of this function, not a real template interpolation here.
    history_entry_failed: 'Older history is not available right now (${errorCode}). The terminal is live.',
    // A wheel over an alternate-screen app whose
    // mouse mode is unknown (or proven off) forwards NOTHING -- it is never turned into an arrow key
    // The alternate buffer has no local scrollback to scroll instead, so the gesture would
    // otherwise vanish in silence; name the state and name the affordances that DO work.
    mouse_mode_unknown: 'Scrolling is off until this app reports its mouse mode. Use PgUp/PgDn or Ctrl+o in Claude.',
  }[blocker] || 'Input is locked while CTM verifies the live terminal.';
  if (blocker === 'route_unavailable') {
    const reasonLabel = _terminalBootstrapFailureReasonLabel(s);
    if (reasonLabel) copy = `Input is locked while CTM verifies the live terminal — ${reasonLabel}`;
  }
  // A locked keystroke names what actually happened. The transport cause is read
  // off the page's transport state (`typeof state` keeps this function loadable in isolation, as
  // the label tests do); with no cause recorded the generic sentence below is exactly as before.
  if (blocker === 'socket_disconnected') {
    const cause = typeof state !== 'undefined' && state ? state._transportReason : null;
    if (cause === 'planned-restart') copy = 'CTM is restarting — input is paused until it is back. Nothing typed now is sent.';
    else if (cause === 'connection-lost') copy = 'The connection to CTM dropped — input is paused while it comes back. Nothing was queued.';
  }
  if (blocker === 'history_entry_failed' && errorCode === 'app-view-covers-all') {
    // The app-view hand-off refuses
    // when the server reports no compact-boundary anchor for this
    // claude session -- there is nothing older than what the app itself is already showing.
    copy = 'Nothing older than what Claude is showing';
  } else if (blocker === 'history_entry_failed') {
    copy = copy.replace('${errorCode}', String(errorCode || 'unknown'));
  }
  return copy;
}

// Bumps the per-blocker/kind 10s window counter and sends exactly one
// `client-diag input-refused` beacon per window per session when the window closes (or
// immediately, if a DIFFERENT reason starts before the prior window's timer fires -- the
// prior window is flushed early rather than merged, so its count is never misattributed to
// the new reason). Not a heal/retry/watchdog: purely a telemetry rollup of what already
// happened; it introduces no new wait on the input path.
function _flushTerminalInputRefusedWindow(s) {
  const win = s && s._terminalInputRefusedWindow;
  if (s) s._terminalInputRefusedWindow = null;
  if (s && s._terminalInputRefusedWindowTimer) {
    clearTimeout(s._terminalInputRefusedWindowTimer);
    s._terminalInputRefusedWindowTimer = null;
  }
  if (!win || win.count <= 0) return;
  try {
    send({
      type: 'client-diag',
      id: s.id || s._id || '',
      event: 'input-refused',
      details: { reason: win.reason, count: win.count, windowMs: TERMINAL_INPUT_REFUSED_WINDOW_MS },
    });
  } catch (_) {
    /* expected: the refusal-window beacon is best-effort and must never interfere with input */
  }
}

function _noteTerminalInputRefusedWindowBeacon(s, reason) {
  if (!s) return;
  const key = String(reason || 'key');
  if (!s._terminalInputRefusedWindow || s._terminalInputRefusedWindow.reason !== key) {
    _flushTerminalInputRefusedWindow(s);
    s._terminalInputRefusedWindow = { reason: key, count: 0 };
    s._terminalInputRefusedWindowTimer = setTimeout(
      () => _flushTerminalInputRefusedWindow(s),
      TERMINAL_INPUT_REFUSED_WINDOW_MS
    );
  }
  s._terminalInputRefusedWindow.count += 1;
}

function _noteTerminalInputRefused(s, kind) {
  if (!s) return false;
  const blocker = String(s._terminalInputOwnership?.blockerCode || kind || 'activation_pending')
    .replaceAll('-', '_');
  const now0 = Date.now();
  if (s._terminalInputBlockerNotice !== blocker) {
    s._terminalInputBlockerNotice = blocker;
    s._terminalInputRefusedToastAt = now0;
    toast(_terminalInputRefusedToastCopy(s, blocker), {
      type: 'info',
      key: `terminal-input-blocker:${s?.id || s?._id || ''}`,
      sessionId: s?.id || s?._id || '',
      duration: 7000,
    });
  } else if (now0 - Number(s._terminalInputRefusedToastAt || 0) >= TERMINAL_INPUT_REFUSED_TOAST_REARM_MS) {
    // The blocker never changed, but refusals are STILL arriving -- re-arm rather than
    // stay silent after the one-time toast above.
    s._terminalInputRefusedToastAt = now0;
    toast(_terminalInputRefusedToastCopy(s, blocker), {
      type: 'info',
      key: `terminal-input-blocker:${s?.id || s?._id || ''}`,
      sessionId: s?.id || s?._id || '',
      duration: 7000,
    });
  }
  _noteTerminalInputRefusedWindowBeacon(s, blocker);
  const now = Date.now();
  s._resumeInputRefusedUntil = now + 1600;
  if (!s._resumeInputRefusedFirstAt) s._resumeInputRefusedFirstAt = now;
  s._resumeInputRefusedLastAt = now;
  s._resumeInputRefusedCount = Math.max(0, Number(s._resumeInputRefusedCount || 0)) + 1;
  s._resumeInputRefusedKinds = Array.from(new Set([
    ...(Array.isArray(s._resumeInputRefusedKinds) ? s._resumeInputRefusedKinds : []),
    String(kind || 'key'),
  ])).slice(-8);
  try { _renderResumeChip(s); } catch (_) {}
  if (!s._resumeInputRefusedTimer) {
    s._resumeInputRefusedTimer = setTimeout(() => {
      s._resumeInputRefusedTimer = null;
      const firstAt = Number(s._resumeInputRefusedFirstAt || Date.now());
      const lastAt = Number(s._resumeInputRefusedLastAt || firstAt);
      _reportResumeBeacon('resume-input-refused', _resumeClientSessionId(s), firstAt, {
        count: Math.max(1, Number(s._resumeInputRefusedCount || 0)),
        inputKinds: Array.isArray(s._resumeInputRefusedKinds) ? s._resumeInputRefusedKinds : [],
        firstAt,
        lastAt,
      }, Math.max(0, lastAt - firstAt));
      s._resumeInputRefusedCount = 0;
      s._resumeInputRefusedKinds = [];
      s._resumeInputRefusedFirstAt = 0;
      s._resumeInputRefusedLastAt = 0;
      try { _renderResumeChip(s); } catch (_) {}
    }, 1650);
  }
  return true;
}

// A history-overlay entry failure (paired with the client-diag
// history-entry-failed beacon) needs its own user-visible toast -- distinct from
// _noteTerminalInputRefused above (a keystroke refusal, not an entry failure) but reusing
// the same TERMINAL_INPUT_REFUSED_TOAST_REARM_MS cadence and a dedicated rearm field so it
// never collides with (or resets) that unrelated blocker's rearm state.
function _noteHistoryEntryFailed(s, errorCode, reasonText) {
  if (!s) return false;
  const now = Date.now();
  if (now - Number(s._historyEntryFailedToastAt || 0) < TERMINAL_INPUT_REFUSED_TOAST_REARM_MS) return false;
  s._historyEntryFailedToastAt = now;
  // Append the server's own refusal cause when the
  // caller has one, so the toast says WHY, not just which classified reason code refused.
  let copy = _terminalInputRefusedToastCopy(s, 'history_entry_failed', errorCode);
  if (reasonText) copy += ` — ${reasonText}`;
  toast(copy, {
    type: 'info',
    key: `history-entry-failed:${s?.id || s?._id || ''}`,
    sessionId: s?.id || s?._id || '',
    duration: 7000,
  });
  return true;
}

// The wheel's fail-closed branch. Same shape as _noteHistoryEntryFailed above
// -- the shared TERMINAL_INPUT_REFUSED_TOAST_REARM_MS cadence (once per 10 s per session) with its
// OWN rearm field, so a refused wheel neither collides with nor resets an unrelated input blocker's
// rearm state. index.html's inline wheel handler calls it directly, exactly as it calls
// _noteTerminalInputRefused -- this file is a plain <script>, so its declarations are globals.
function _noteWheelMouseModeUnknown(s) {
  if (!s) return false;
  const now = Date.now();
  if (now - Number(s._wheelMouseModeUnknownToastAt || 0) < TERMINAL_INPUT_REFUSED_TOAST_REARM_MS) return false;
  s._wheelMouseModeUnknownToastAt = now;
  toast(_terminalInputRefusedToastCopy(s, 'mouse_mode_unknown'), {
    type: 'info',
    key: `wheel-mouse-mode-unknown:${s?.id || s?._id || ''}`,
    sessionId: s?.id || s?._id || '',
    duration: 7000,
  });
  return true;
}

// `send()` returns false when the socket is not open (state transitions between
// admission and the actual write -- narrow, but real). An ADMITTED keystroke must be queued,
// not dropped: this is the same "queue, don't drop" contract the image-lock fix
// established for the attachment hold, applied to the transport write itself. The byte path
// gains no wait -- nothing here delays admission or the write; it only remembers what an
// already-decided send failed to deliver, for one re-admit-and-forward at the next
// hello-accepted (see _flushTerminalInputSendRetryQueue, called from the same index.html
// flush point used for the readiness beacon).
const TERMINAL_INPUT_SEND_RETRY_QUEUE_MAX_BYTES = 256;

function _queueTerminalInputSendRetry(session, data) {
  if (!session) return;
  const str = String(data || '');
  if (!str) return;
  const existing = String(session._terminalInputSendRetryQueue || '');
  const room = TERMINAL_INPUT_SEND_RETRY_QUEUE_MAX_BYTES - existing.length;
  if (room <= 0) {
    const wasAlreadyFull = existing.length >= TERMINAL_INPUT_SEND_RETRY_QUEUE_MAX_BYTES
      && session._terminalInputSendRetryDropped > 0;
    session._terminalInputSendRetryDropped = Number(session._terminalInputSendRetryDropped || 0) + str.length;
    if (!wasAlreadyFull) _reportTerminalInputSendFailedBeacon(session, false);
    return;
  }
  session._terminalInputSendRetryQueue = existing + str.slice(0, room);
  const overflow = Math.max(0, str.length - room);
  if (overflow > 0) {
    session._terminalInputSendRetryDropped = Number(session._terminalInputSendRetryDropped || 0) + overflow;
    _reportTerminalInputSendFailedBeacon(session, false);
  }
}

function _reportTerminalInputSendFailedBeacon(session, flushed) {
  if (!session) return;
  try {
    send({
      type: 'client-diag',
      id: session.id || session._id || '',
      event: 'input-send-failed',
      details: {
        bytes: String(session._terminalInputSendRetryQueue || '').length,
        dropped: Number(session._terminalInputSendRetryDropped || 0),
        flushed: flushed === true,
      },
    });
  } catch (_) {
    /* expected: the send-retry beacon is best-effort and must never interfere with input */
  }
}

// Flushes every session's queued send-retry bytes (see _queueTerminalInputSendRetry above)
// once the socket is usable again. Same per-session-loop shape as
// _flushTerminalReadinessBeaconQueue -- both run at hello-accepted.
function _flushTerminalInputSendRetryQueue() {
  if (state.ws?.readyState !== 1) return;
  for (const [id, s] of state.sessions) {
    const queued = String(s?._terminalInputSendRetryQueue || '');
    const dropped = Number(s?._terminalInputSendRetryDropped || 0);
    if (!queued && !dropped) continue;
    s._terminalInputSendRetryQueue = '';
    s._terminalInputSendRetryDropped = 0;
    if (queued) _sendTerminalInputThroughResumeGate(id, queued, {});
    try {
      send({
        type: 'client-diag', id: s.id || s._id || '', event: 'input-send-failed',
        details: { bytes: queued.length, dropped, flushed: true },
      });
    } catch (_) {
      /* expected: the send-retry beacon is best-effort and must never interfere with hello-accepted flush */
    }
  }
}

function _sendTerminalInputThroughResumeGate(id, data, options) {
  options = options || {};
  const admission = options._terminalAdmission || _admitTerminalProviderInput(id, data);
  const session = admission.session || state.sessions.get(id);
  const rs = admission.resumeState || (session ? _resumeStateForSession(session) : null);
  if (!admission.accepted) return false;
  // Owner input sent to a session whose row
  // names a remote machine re-anchors that machine's pending-wait chip. This is the desktop's ONE terminal
  // input choke point (every keystroke/paste reaches the wire here as `type: 'input'`); the accepted-send
  // guard above keeps the stamp off a send that never went out. Same machine rule as `tierForSession`.
  const remoteMachine = String((((session && session.meta) || {})).machine || '').trim();
  if (remoteMachine && typeof window !== 'undefined' && window.CTMRelayLinkState?.noteTyped) window.CTMRelayLinkState.noteTyped(remoteMachine);
  const scanMemo = session?._ctmCodexScanMemoStats || {};
  const interactionStartedAt = Number(options.interactionStartedAt || Date.now());
  const interactionId = String(options.interactionId || '') || _newTypingInteractionId();
  const agentType = _clientAgentTypeForSession(session);
  const sent = send({
    type: 'input', id, data,
    inputChannel: 'terminal',
    resumeGeneration: Number(admission.resumeGeneration || rs?.generation || 0),
    // Beyond-inventory: this used to
    // fall back to the retired resume-attempt lease object; `admission.processGeneration`
    // (the live session stamp, see runtime-10.js `_admitTerminalProviderInput`) is the sole
    // remaining source.
    processGeneration: Number(admission.processGeneration || 0),
    scanMemoHits: Math.max(0, Number(scanMemo.hits || 0)),
    scanMemoMisses: Math.max(0, Number(scanMemo.misses || 0)),
    interactionId,
    interactionStartedAt,
    agentType,
  });
  if (sent === false) _queueTerminalInputSendRetry(session, data); else if (typeof window !== 'undefined' && window.CTMTypedPaintRecorder) window.CTMTypedPaintRecorder.noteKeySent(id, interactionId);
  return sent;
}

function _sanitizeResumeDraft(value) {
  if (window.StateSyncClient?.sanitizeTerminalDraft) {
    return window.StateSyncClient.sanitizeTerminalDraft(value);
  }
  return String(value || '')
    .replace(/\x1b\[M[\s\S]{0,3}/g, '')
    .replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '')
    .replace(/\x1b./g, '')
    .replace(/[\x00-\x08\x0a-\x1f]/g, '');
}

function _isTerminalPromptLine(agentType, text) {
  const line = String(text || '').replace(/\x1b\[[0-9;?]*[a-zA-Z]/g, '');
  if (agentType === 'claude') return /^(?:❯|>)[ \u00a0]\S/.test(line);
  if (agentType === 'gemini') return /^(?:>\s|❯[ \u00a0])\S/.test(line);
  if (agentType === 'codex') return /^(?:›|❯|>)[ \u00a0]\S/.test(line) || /^user\s*[:>]\s+\S/i.test(line);
  return /^(?:❯|>|[$#])[ \u00a0]\S/.test(line);
}

function _terminalPromptMarkerRequiresNeedle(agentType, text) {
  const line = String(text || '').replace(/\x1b\[[0-9;?]*[a-zA-Z]/g, '');
  if (/^>[ \u00a0]\S/.test(line)) return true;
  return agentType === 'codex' && /^user\s*[:>]\s+\S/i.test(line);
}

function _sessionProviderResumeId(s, recentOverride) {
  const meta = s?.meta || {};
  const recent = recentOverride || {};
  return String(
    meta.providerResumeId || meta.provider_resume_id ||
    recent.providerResumeId || recent.provider_resume_id ||
    ''
  ).trim();
}

function _terminalPromptPreviewFromBufferLine(s, lineNo) {
  if (!s || !s.term || !Number.isFinite(lineNo) || lineNo < 0) return '';
  const line = s.term.buffer.active.getLine(lineNo);
  const raw = line ? line.translateToString(true) : '';
  return String(raw || '')
    .replace(/\x1b\[[0-9;?]*[a-zA-Z]/g, '')
    .replace(/^\s*(?:[>›❯$#]|user\s*[:>])\s*/i, '')
    .trim();
}

function _terminalPromptLineMatchesPreview(lineText, preview) {
  const cleanedLine = String(lineText || '')
    .replace(/\x1b\[[0-9;?]*[a-zA-Z]/g, '')
    .replace(/^\s*(?:[>›❯$#]|user\s*[:>])\s*/i, '')
    .trim();
  const needle = window.PromptAnchorCore?.promptNeedle(preview);
  // An empty needle matches nothing. A bare slash command (`/compact`) cleans to '' in promptNeedle, so it used to match EVERY
  // prompt row; PromptAnchorCore.markerMatchesPreview already returns false here -- the two matchers now agree.
  if (!needle?.cleaned) return false;
  if (!cleanedLine) return false;
  return cleanedLine.includes(needle.needle) ||
    (needle.needle.length > needle.short.length && cleanedLine.includes(needle.short));
}

function _terminalPromptPreviewKey(value) {
  return String(value || '')
    .replace(/^\/\S+\s*/, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function _terminalCurrentPromptPreview(id, s) {
  if (!s) return '';
  const sessionPreviews = Array.isArray(s.promptPreviews) ? s.promptPreviews : [];
  const cachePreviews = _promptScanCacheForSession(id, s)?.previews || [];
  const previews = sessionPreviews.length ? sessionPreviews : cachePreviews;
  for (let i = previews.length - 1; i >= 0; i -= 1) {
    const preview = String(previews[i] || '').trim();
    if (preview) return preview;
  }
  if (Array.isArray(s.promptLines)) {
    for (let i = s.promptLines.length - 1; i >= 0; i -= 1) {
      const preview = _terminalPromptPreviewFromBufferLine(s, Number(s.promptLines[i]));
      if (preview) return preview;
    }
  }
  return '';
}

function _terminalCurrentPromptChipLabel(s) {
  try {
    const status = getSessionStatus(s);
    if (status && status.cls === 'running') return 'Current prompt';
  } catch {}
  return 'Latest prompt';
}

function _hideTerminalCurrentPromptChip(s) {
  const chip = s?.container?.querySelector?.('.terminal-current-prompt-chip');
  if (!chip) return;
  chip.classList.remove('visible');
  chip.setAttribute('aria-hidden', 'true');
}

function _ensureTerminalCurrentPromptChip(id, containerOverride) {
  const s = state.sessions.get(id);
  const container = containerOverride || s?.container;
  if (!container || typeof container.querySelector !== 'function') return null;
  let chip = container.querySelector('.terminal-current-prompt-chip');
  if (chip) return chip;
  chip = document.createElement('div');
  chip.className = 'terminal-current-prompt-chip';
  chip.setAttribute('aria-hidden', 'true');
  chip.innerHTML = [
    '<button type="button" class="terminal-current-prompt-primary" data-action="terminal-current-prompt-jump">',
    '  <span class="terminal-current-prompt-label"></span>',
    '  <span class="terminal-current-prompt-pos" hidden></span>',
    '  <span class="terminal-current-prompt-text"></span>',
    '  <span class="terminal-current-prompt-jump">Jump to prompt</span>',
    '</button>',
    '<button type="button" class="terminal-current-prompt-latest" hidden>Latest ⇣</button>',
  ].join('');
  const primary = chip.querySelector('.terminal-current-prompt-primary');
  primary?.addEventListener('click', function(e) {
    e.preventDefault();
    e.stopPropagation();
    _jumpTerminalCurrentPromptChipToPrompt(id);
  });
  const latest = chip.querySelector('.terminal-current-prompt-latest');
  const jumpLatest = (e) => {
    e.preventDefault();
    e.stopPropagation();
    _jumpTerminalCurrentPromptChipToLatest(id);
  };
  latest?.addEventListener('click', jumpLatest);
  container.appendChild(chip);
  return chip;
}

function _terminalCurrentPromptChipShouldShow(id, s, preview) {
  if (!s || !s.term || !s.container || s.meta?.type === 'memda') return false;
  if (window.HistoryPromptHeader && typeof window.HistoryPromptHeader.owns === 'function' && window.HistoryPromptHeader.owns(id)) return false; // The mounted reader owns the prompt line
  if (!preview) return false;
  if (_sessionConversationViewActive(id)) return false;
  const visible = state.activeTab === id || (state.splitRoot && isSessionVisibleInSplit(id)) ||
    s.container.classList.contains('active');
  if (!visible) return false;
  const buf = s.term.buffer && s.term.buffer.active;
  if (!buf || Number(buf.baseY || 0) <= 0) return false;
  return !!(s.writer?._userScrollLocked || !_isAtTerminalFollowBottom(s));
}

function _terminalCurrentPromptChipSelection(id, s) {
  const latestPreview = _terminalCurrentPromptPreview(id, s);
  if (!PROMPT_CHIP_VIEWPORT_ANCHOR) {
    return latestPreview ? {
      mode: 'legacy',
      preview: latestPreview,
      label: _terminalCurrentPromptChipLabel(s),
      target: null,
    } : null;
  }

  const previews = _promptAnchorPreviews(id, s);
  const anchors = _effectivePromptAnchors(id, s, { reason: 'prompt-chip' });
  const registry = s._promptAnchors;
  if (!registry?.scanComplete || anchors.length === 0) {
    return latestPreview ? {
      mode: 'fallback',
      preview: latestPreview,
      label: 'Latest prompt',
      target: null,
    } : null;
  }

  const viewportTop = Number(s.term?.buffer?.active?.viewportY);
  const governing = window.PromptAnchorCore?.selectGoverningPrompt(anchors, viewportTop, {
    hideIfWithinRows: 2,
  });
  if (!governing) return null;
  const previewIdx = Number(governing.previewIdx);
  const preview = String(previews[previewIdx] || '').trim();
  if (!preview) return null;
  const latestIdx = previews.length - 1;
  const isLatest = previewIdx === latestIdx;
  const anchoredMaxIdx = anchors.reduce((max, anchor) => Math.max(max, Number(anchor.previewIdx) || 0), -1);
  const behind = anchoredMaxIdx < latestIdx;
  return {
    mode: 'viewport',
    preview,
    previewIdx,
    total: previews.length,
    label: isLatest ? _terminalCurrentPromptChipLabel(s) : 'Prompt',
    target: { idx: previewIdx, line: governing.line },
    showLatest: !isLatest || behind,
    behind,
  };
}

function _updateTerminalCurrentPromptChip(id) {
  const s = state.sessions.get(id);
  if (!s || !s.container) return;
  const selection = _terminalCurrentPromptChipSelection(id, s);
  const preview = selection?.preview || '';
  const shouldShow = _terminalCurrentPromptChipShouldShow(id, s, preview);
  if (!shouldShow) {
    s._terminalCurrentPromptChipTarget = null;
    _hideTerminalCurrentPromptChip(s);
    return;
  }
  const chip = _ensureTerminalCurrentPromptChip(id);
  if (!chip) return;
  const label = chip.querySelector('.terminal-current-prompt-label');
  const pos = chip.querySelector('.terminal-current-prompt-pos');
  const text = chip.querySelector('.terminal-current-prompt-text');
  const latest = chip.querySelector('.terminal-current-prompt-latest');
  const primary = chip.querySelector('.terminal-current-prompt-primary');
  const labelText = selection.label;
  if (label) label.textContent = labelText;
  if (text) text.textContent = preview;
  if (pos) {
    pos.hidden = selection.mode !== 'viewport';
    pos.textContent = selection.mode === 'viewport'
      ? `Prompt ${selection.previewIdx + 1}/${selection.total}${selection.behind ? ' · view behind' : ''}`
      : '';
  }
  if (latest) {
    latest.hidden = !selection.showLatest;
    latest.setAttribute('aria-label', 'Jump to latest prompt');
  }
  s._terminalCurrentPromptChipTarget = selection.target;
  const promptTitle = labelText + ': ' + preview + '\nClick to jump to this prompt';
  chip.title = promptTitle;
  if (primary) primary.title = promptTitle;
  primary?.setAttribute(
    'aria-label',
    selection.mode === 'viewport'
      ? `Prompt ${selection.previewIdx + 1} of ${selection.total}: ${preview}. Click to jump to this prompt.`
      : `${labelText}: ${preview}. Click to jump to this prompt.`,
  );
  chip.setAttribute('aria-hidden', 'false');
  chip.classList.add('visible');
}

function _latestTerminalCurrentPromptTarget(id, s, opts) {
  opts = opts || {};
  if (!s || !s.term) return { idx: -1, line: -1, unmapped: true };
  const requestedPreview = _terminalCurrentPromptPreview(id, s);
  if (Array.isArray(s.promptLines) && s.promptLines.length) {
    const idx = s.promptLines.length - 1;
    let line = Number(s.promptLines[idx]);
    if (Number.isFinite(line) && line >= 0) return { idx, line };
    const cache = _promptScanCacheForSession(id, s);
    const cachePreviews = Array.isArray(cache?.previews) ? cache.previews : [];
    const cachePreview = cachePreviews.length ? cachePreviews[cachePreviews.length - 1] : '';
    if (!requestedPreview || _terminalPromptPreviewKey(cachePreview) === _terminalPromptPreviewKey(requestedPreview)) {
      _applyPromptCache(id, { force: opts.force === true });
      line = Number(s.promptLines[idx]);
      if (Number.isFinite(line) && line >= 0) return { idx, line };
    }
  }

  const buf = s.term.buffer && s.term.buffer.active;
  if (!buf || typeof buf.getLine !== 'function') return { idx: -1, line: -1, unmapped: true };
  const agentType = _clientAgentTypeForSession(s);
  const preview = requestedPreview || _terminalCurrentPromptPreview(id, s);
  const end = Number(buf.baseY || 0) + Number(buf.cursorY || 0);
  for (let i = end; i >= 0; i -= 1) {
    const row = buf.getLine(i);
    if (!row) continue;
    const text = row.translateToString(true);
    if (!_isTerminalPromptLine(agentType, text)) continue;
    if (!_terminalPromptLineMatchesPreview(text, preview)) continue;
    const existing = Array.isArray(s.promptLines) ? s.promptLines : [];
    return { idx: existing.length ? existing.length - 1 : 0, line: i, fromBuffer: true };
  }
  return { idx: -1, line: -1, unmapped: true };
}

function _jumpTerminalCurrentPromptTarget(id, target, reason) {
  const s = state.sessions.get(id);
  if (!s || !s.term) return;
  if (!Number.isFinite(target.line) || target.line < 0) {
    _scheduleCodexTerminalAffordanceUpdate(s, 'current-prompt-unmapped-click');
    requestAnimationFrame(() => _updateTerminalCurrentPromptChip(id));
    return;
  }
  const mutationReason = reason || 'terminal-current-prompt-jump';
  if (_deferTerminalMutationForRenderController(s, mutationReason, () => {
    _jumpTerminalCurrentPromptTarget(id, target, mutationReason);
  }, { key: mutationReason + ':' + id })) return;

  if (target.fromBuffer) {
    if (!Array.isArray(s.promptLines) || s.promptLines.length === 0) {
      s.promptLines = [target.line];
      s.promptPreviews = [_terminalPromptPreviewFromBufferLine(s, target.line)].filter(Boolean);
      target.idx = 0;
    } else if (target.idx >= 0 && target.idx < s.promptLines.length) {
      s.promptLines[target.idx] = target.line;
    }
  }
  if (target.idx >= 0) s.promptNavIdx = target.idx;
  if (s.writer) {
    s.writer.followMode = false;
    s.writer._userScrollLocked = true;
  }
  s.term.scrollToLine(Math.max(0, target.line - 3));
  _repaintTerminalViewport(s, mutationReason, {
    key: mutationReason + ':' + id,
  });
  promptNavUpdateBadge(id);
  _scheduleCodexTerminalAffordanceUpdate(s, mutationReason);
  if (state.activeTab === id) setTimeout(() => focusTerminalIfSafe(id, { force: true }), 30);
}

function _scheduleCodexTerminalAffordanceUpdate(s, reason) {
  if (!s || !s.container) return;
  if (!(_isClientCodexSession(s) || _isClientClaudeSession(s))) {
    _hideCodexTerminalAffordance(s);
    return;
  }
  if (s._codexAffordanceRaf) return;
  s._codexAffordanceRaf = requestAnimationFrame(() => {
    s._codexAffordanceRaf = 0;
    _updateCodexTerminalAffordance(s, reason || 'raf');
  });
}

function _jumpToCodexLatestPrompt(id) {
  const s = state.sessions.get(id);
  if (!_codexTerminalAffordancesEnabled(s)) return;
  if (Array.isArray(s.promptLines) && s.promptLines.length) {
    _applyPromptCache(id, { force: true });
    const idx = s.promptLines.length - 1;
    const line = Number(s.promptLines[idx]);
    if (line >= 0) {
      if (_deferTerminalMutationForRenderController(s, 'codex-latest-prompt-chip', () => {
        _jumpToCodexLatestPrompt(id);
      }, { key: 'codex-latest-prompt-chip:' + id })) return;
      s.promptNavIdx = idx;
      if (s.writer) {
        s.writer.followMode = false;
        s.writer._userScrollLocked = true;
      }
      s.term.scrollToLine(Math.max(0, line - 3));
      _repaintTerminalViewport(s, 'codex-latest-prompt-chip', {
        key: 'codex-latest-prompt-chip:' + id,
      });
      promptNavUpdateBadge(id);
      _scheduleCodexTerminalAffordanceUpdate(s, 'latest-prompt-click');
      return;
    }
  }
  _scheduleCodexTerminalAffordanceUpdate(s, 'latest-prompt-unmapped-click');
}

function _jumpCodexTerminalToBottom(id) {
  const s = state.sessions.get(id);
  if (!_codexTerminalAffordancesEnabled(s)) return;
  const presentation = _terminalTailPresentationForSession(s);
  s._tailReadiness = presentation.readiness;
  if (presentation.action === 'none') return;
  if (presentation.action !== 'scroll-local') return;
  if (s.writer) {
    s.writer.followMode = true;
    s.writer._userScrollLocked = false;
  }
  _clearStaleTerminalScrollLock(s);
  _scrollTerminalToFollowBottom(s);
  _repaintTerminalViewport(s, 'codex-jump-bottom-chip', {
    key: 'codex-jump-bottom-chip:' + id,
  });
  requestAnimationFrame(() => {
    _scheduleCodexTerminalAffordanceUpdate(s, 'jump-bottom');
    if (!_sessionConversationViewActive(id)) focusTerminalIfSafe(id);
  });
}

function _shouldDeferTerminalRestoreForConversation(id) {
  if (!id || !state.sessions || !state.sessions.has(id)) return false;
  return _sessionConversationViewActive(id);
}

function _ensureTerminalRestoreForVisibleView(id, opts) {
  opts = opts || {};
  const s = id && state.sessions && state.sessions.get(id);
  if (!s || s.meta?.type === 'memda' || !s.term || s._exited) return false;
  if (state.activeTab !== id && !(state.splitRoot && isSessionVisibleInSplit(id))) return false;

  const reason = opts.reason || 'terminal-view-restore';
  // Policies receive facts, not literals. hasLiveSurface reflects whether the
  // surface runtime actually still has this session registered as warm; explicitRecovery
  // is opt-in per caller (only a user-initiated recovery action, e.g. a Retry button,
  // should pass { explicit: true } — the sole current caller, the visible-attach
  // fallback in index.html, is not one).
  // A past defect: `hasReusableHotTerminal: true` was a LITERAL here, so the real
  // gate (index.html _terminalBootstrapRequired returns false whenever that fact is true) could never
  // answer 'bootstrap' from this path. A parked (deferred-PTY) session selected in conversation view
  // and then switched Conv -> Term fell to 'keyframe', which the headless worker answers without
  // starting the deferred restore -- black pane, no bootstrap/attach ever reached the server. The fact
  // is route proof on THIS socket generation, identical to the visible-attach caller in index.html.
  const socketGeneration = Number(state._socketGeneration || 0);
  const hasCurrentRouteProof = Number(s._stateSyncSequenceSocketGeneration || 0) === socketGeneration
    && Number(s._terminalRouteBootstrapSocketGeneration || 0) === socketGeneration
    && Number(s._stateSyncLastReceivedSeq || 0) > 0
    && s._terminalBootstrapPending !== true;
  const action = window.TerminalSurfaceResumePolicy.decideTerminalSurfaceResume({
    hasLiveSurface: !!s.term && !!(_getSessionSurfaceRuntime()?.hasWarm(id)),
    stateSyncCurrent: Number(s._stateSyncSequenceSocketGeneration || 0) === socketGeneration,
    explicitRecovery: opts.explicit === true,
    bootstrapRequired: _terminalBootstrapRequired(s, { hasReusableHotTerminal: hasCurrentRouteProof }),
  });
  if (action === 'none') return true;
  // A caller that KNOWS what it holds passes it; an omitted haveSeq stays the old-client
  // shape ("served as today"), and an explicit 0 is the "no baseline" fact the server dedupes against.
  if (action === 'keyframe') return _requestStateSyncKeyframe(id, { reason, priority: true, ...(Number.isSafeInteger(opts.haveSeq) && opts.haveSeq >= 0 ? { haveSeq: opts.haveSeq } : {}) });
  if (action === 'bootstrap') return _requestTerminalBootstrap(s, id);
  if (!_terminalUserScrollHoldActive(s)) {
    s.writer.followMode = true;
    s.writer._userScrollLocked = false;
  }
  _sendTerminalResizeIfChanged(s, id, reason);

  const messageType = s.needsAttach ? 'attach' : 'snapshot';
  if (messageType === 'attach') s.needsAttach = false;
  _sendTerminalRestoreRequest(id, messageType, {
    cols: s.term.cols || 120,
    rows: s.term.rows || 30,
    allowMismatchedCache: true,
  });
  if (typeof _scheduleStateSyncVisibleScrollbackHealth === 'function') {
    _scheduleStateSyncVisibleScrollbackHealth(s, id, reason + '-scrollback-health', 2500);
  }
  return true;
}

function _markTerminalActivationRestoreScheduled(s, id, source) {
  if (!s) return;
  const now = Date.now();
  s._activationRestoreScheduledAt = now;
  s._activationRestoreScheduledId = id || s._id || '';
  s._activationRestoreScheduledSource = source || 'activation';
  s._terminalActivationSeq = Number(s._terminalActivationSeq || 0) + 1;
  s._activatedAt = now;
  s._reconciledSinceActivation = false;
}

function _clearTerminalActivationRestoreScheduled(s) {
  if (!s) return;
  s._activationRestoreScheduledAt = 0;
  s._activationRestoreScheduledId = '';
  s._activationRestoreScheduledSource = '';
}

function _terminalActivationRestoreScheduled(s, id) {
  if (!s) return false;
  const at = Number(s._activationRestoreScheduledAt || 0);
  if (!at) return false;
  if (id && s._activationRestoreScheduledId && s._activationRestoreScheduledId !== id) return false;
  return Date.now() - at < 8000;
}

function _syncSessionViewModeOnActivation(id) {
  const s = id && state.sessions && state.sessions.get(id);
  if (!s || s.meta?.type === 'memda') return false;
  if (typeof applySessionSurfacePreference === 'function') {
    return applySessionSurfacePreference(id, { source: 'activation', skipTerminalRestore: true });
  }
  if (typeof applyPreferredSessionView === 'function') {
    return applyPreferredSessionView(id, { source: 'activation', skipTerminalRestore: true });
  }
  return false;
}

// conv-view-sticky: a terminal surface can be built AFTER the page's view
// intent was recorded -- a cold/deep-link activation, a reload, or any container recreate. setSessionView
// caches the resolved view (_streamState.activeView) and returns early while no `.term-container` exists,
// so the xterm createTerminal mounted afterwards showed by default while the toggle and the `view=conv`
// hash said Conv. Re-assert the resolved view through the exception-aware resolver (applySessionSurfacePreference)
// so the DOM matches the intent. The frozen exceptions still win -- resume-requires-terminal, the blocked
// default and a session with no 'conv' surface all resolve to terminal -- and none of them loses its page
// intent, because the re-assert never remembers (remember:false) and never clears _streamState.navigationView.
function _reapplyActiveSessionViewAfterBuild(id, built) {
  try {
    if (id && typeof getPreferredSessionView === 'function' && getPreferredSessionView(id) === 'conversation') {
      if (typeof applySessionSurfacePreference === 'function') {
        applySessionSurfacePreference(id, { source: 'surface-build', skipTerminalRestore: true });
      } else if (typeof setSessionView === 'function') {
        setSessionView(id, 'conversation', { remember: false, skipTerminalRestore: true });
      }
    }
  } catch (error) { /* expected: the view re-assert is best-effort and must never break the terminal build */ }
  return built;
}
if (typeof window !== 'undefined') window._reapplyActiveSessionViewAfterBuild = _reapplyActiveSessionViewAfterBuild;

// Cost guard for the activation re-assert above: the page intent is
// re-applied on every activation, but setSessionView is not free -- the conversation branch
// subscribes the stream and re-primes the view, the terminal branch reconciles the lifecycle. The
// old `navIntent !== getPreferredSessionView(id)` test was too weak (it read the cache, so a rebuilt
// pane was skipped); running the sync unconditionally is too strong. Ask the DOM instead: sync when
// the intent and the cache disagree, or when the pane visibly disagrees with the cached view. The
// DOM probe is scoped to the conversation case -- only a surface built after the intent was recorded
// can render the xterm while the cache says Conv. A missing container means "sync" exactly then,
// which is the late-build case _reapplyActiveSessionViewAfterBuild also covers.
//
// Both call sites guard with `navIntent &&`, so an empty page intent never reaches this helper.
function _sessionViewNeedsSync(id, navIntent) {
  try {
    if (!id) return false;
    const cached = typeof getPreferredSessionView === 'function' ? getPreferredSessionView(id) : '';
    if (navIntent !== cached) return true;
    if (cached !== 'conversation') return false;
    if (typeof document === 'undefined' || typeof document.querySelectorAll !== 'function') return true;
    const esc = typeof CSS !== 'undefined' && typeof CSS.escape === 'function' ? CSS.escape(id) : id;
    const containers = document.querySelectorAll(`.term-container[data-session-id="${esc}"]`);
    const container = containers && containers.length ? containers[containers.length - 1] : null;
    if (!container) return true;
    const shown = (el) => !!el && getComputedStyle(el).display !== 'none';
    return shown(container.querySelector('.xterm')) || !shown(container.querySelector('.conversation-view'));
  } catch (error) { /* expected: an unreadable pane must fall back to re-asserting the intent */ }
  return true;
}
if (typeof window !== 'undefined') window._sessionViewNeedsSync = _sessionViewNeedsSync;

function _reportResumeBeacon(metric, sessionId, t0, details, elapsedOverrideMs) {
  try {
    if (!sessionId || !Number.isFinite(t0)) return;
    const clockNow = t0 > 1e11 ? Date.now() : _now();
    const ms = Number.isFinite(elapsedOverrideMs)
      ? Math.max(0, Math.round(elapsedOverrideMs))
      : Math.max(0, Math.round(clockNow - t0));
    fetch('/api/diagnostics/client-health', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ metric, sessionId, ms, ...(details || {}) }),
    }).catch(window.ClientErrors.tail('resume-beacon:' + metric));
  } catch (error) {
    window.ClientErrors.report('resume-beacon:' + metric, error, { sessionId });
  }
}

function _terminalAuthorityJitterMs() {
  if (_terminalAuthorityJitterMsCache != null) return _terminalAuthorityJitterMsCache;
  const clientId = String(state._clientId || '');
  if (!clientId) return 0; // not yet known (pre-hello) -- resolve once it is, don't cache 0.
  let hash = 0;
  for (let i = 0; i < clientId.length; i++) hash = (hash * 31 + clientId.charCodeAt(i)) >>> 0;
  _terminalAuthorityJitterMsCache = hash % 700;
  return _terminalAuthorityJitterMsCache;
}

function _reportTerminalAuthority(s, now, force) {
  const id = s && s._id;
  if (!id || !s.term || state.ws?.readyState !== 1) return;
  const lastAt = Number(s._terminalAuthorityReportAt || 0);
  const jitterMs = _terminalAuthorityJitterMs();
  if (!force && lastAt && now - lastAt < TERMINAL_AUTHORITY_REPORT_MS + jitterMs) return;
  s._terminalAuthorityReportAt = now;
  const ownership = s._terminalInputOwnership || null;
  const lockedSince = _isSessionInputLocked(s) ? Number(s._terminalInputLockedSince || 0) : 0;
  const lockedSinceMs = lockedSince > 0 ? Math.max(0, now - lockedSince) : 0;
  const hidden = document.visibilityState !== 'visible'
    || !(state.activeTab === id || isSessionVisibleInSplit(id));
  try {
    send({
      type: 'client-diag', id, event: 'terminal-authority',
      details: {
        // "Believes it owns the lease" is the claim that matters: a client acting as owner while
        // the server has handed the lease elsewhere — or to nobody — is the wedge signature.
        // Fence: an 'accepted' belief formed under a socket generation that is no longer the
        // live one is exactly the stale-belief-survives-redial defect -- require the
        // generation this claim was accepted under to still match the CURRENT socket. The
        // belief-void on close (_voidConnectionScopedBeliefs) is what protects every other
        // disposition-consuming gate; this fence is scoped to the report only.
        believesOwnsLease: s._geometryClaimDispositionV2 === 'accepted'
          && Number(_sessionGeometrySnapshot(s).ownerGeneration || 0) > 0
          && Number(s._geometryClaimSocketGenerationV2 || 0) === Number(state._socketGeneration || 0),
        ownerGeneration: Number(_sessionGeometrySnapshot(s).ownerGeneration || 0),
        measurementId: Number(_sessionGeometrySnapshot(s).measurement?.measurementId || 0),
        cols: Number(s.term.cols || 0),
        rows: Number(s.term.rows || 0),
        // This is a state-sync rendered-FRAME-SEQUENCE number, never an
        // activation epoch -- the server-side activation registry this used to be compared
        // against was deleted by the runtime reset (server.js:44744 `record = null`), so
        // labelling it `activationEpoch` made the attachment reconciler believe every rendered
        // client was permanently ahead of a truth that no longer exists (rung 1 fence-epoch
        // firing forever). Reported under its own honest name; additive, so any other reader of
        // this report is unaffected.
        renderedSeq: Number(s._stateSyncLastRenderedSeq || 0),
        activationPhase: 'state-sync',
        inputEnabled: ownership ? ownership.rawTerminalInputEnabled === true : true,
        blocker: String(ownership?.blockerCode || ''),
        // Additive route facts so a `blocker=route_unavailable` wedge is
        // attributable from the server log -- which of the two route proofs (state-sync frame
        // receipt vs server-confirmed bootstrap) is missing, under which socket generation,
        // and whether a bootstrap attempt is pending/retryable for this session. The ownership
        // object gained matching fields in runtime-12.js. Telemetry only: the
        // server passes `details` through un-whitelisted (lib/client-diag-handler.js routes
        // 'terminal-authority' straight to `_recordTerminalAuthorityReport`), no policy,
        // ladder, or claim handling reads these. All reads are guarded by the existing
        // try/catch: a throwing projection must never suppress the rest of this probe.
        routeLive: ownership ? ownership.routeLive === true : null,
        routeConfirmed: ownership ? ownership.routeConfirmed === true : null,
        routeBootstrapped: ownership ? ownership.routeBootstrapped === true : null,
        socketGeneration: Number(state._socketGeneration || 0),
        bootstrapAttempt: {
          requestSocketGeneration: Number(s._terminalBootstrapRequestSocketGeneration || 0),
          attemptSocketGeneration: Number(s._terminalBootstrapSocketGeneration || 0),
          routeSocketGeneration: Number(s._terminalRouteBootstrapSocketGeneration || 0),
          pending: !!s._terminalBootstrapAttemptTimer,
          retryable: s._terminalBootstrapRetryable === true,
          failureReason: String(s._terminalBootstrapFailureReason || ''),
          rearmAt: Number(s._terminalBootstrapRearmAt || 0),
          lastRouteRebootstrapAt: Number(s._terminalRouteRebootstrapAt || 0),
        },
        // The reset-ack dedupe key and an in-flight claim are the two
        // client-side facts the server needs visible -- whether a reset-ack while hidden
        // burned the key and whether a claim is outstanding at all.
        resetReclaimKey: s._terminalGeometryResetReclaimKeyV2 || null,
        awaitingClaim: !!s._terminalGeometryClaimAwaitingV2,
        // Follow-up: a
        // read-only secondary viewer is input-locked BY DESIGN with zero divergence -- exactly
        // the lockedWithoutDivergence shape -- so the server needs this bit to avoid treating an
        // open read-only viewer as an actionable wedge. Guarded inside the existing try/catch:
        // a throwing projection must not suppress the rest of this diagnostic probe.
        readOnly: _terminalReadOnlyActivationProjection(s) === true,
        // 0 while enabled; the server already reads this to drive its 15s/60s/180s
        // duration ladder for exactly the hidden-wedge case this change closes.
        lockedSinceMs,
        hidden,
      },
    });
  } catch (_) {
    /* expected: the authority probe is diagnostic and must never interfere with the session */
  }
}

// The Active Sessions identity-helper group below moved here byte-identically from
// public/index.html (lines 25552-25651 at the move) so index.html stays under its 39449-line
// freeze. index.html is a classic script and this file is too, so these stay the same window
// globals for every caller; no identifier was rewritten.
// Group key = a session's working directory with any worktree suffix stripped,
// so a project and its .claude/worktrees/* sessions collapse into one group.
function activeSessionPushIdentity(out, value) {
  const id = String(value || '').trim();
  if (!id || out.includes(id)) return;
  out.push(id);
}

function activeSessionPushIdentityList(out, values) {
  if (Array.isArray(values)) {
    values.forEach(value => activeSessionPushIdentity(out, value));
    return;
  }
  String(values || '').split(',').forEach(value => activeSessionPushIdentity(out, value));
}

function activeSessionPushAgentIdentities(out, agents) {
  if (!Array.isArray(agents)) return;
  for (const agent of agents) {
    activeSessionPushIdentity(out, agent?.agentSessionId || agent?.agent_session_id || agent?.sessionId);
    activeSessionPushIdentity(out, agent?.providerResumeId || agent?.provider_resume_id);
    activeSessionPushIdentity(out, agent?.ctmSessionId || agent?.ctm_session_id);
  }
}

function activeSessionIdentityCandidates(id, s) {
  const ids = [];
  const meta = s?.meta || {};
  for (const candidate of [
    id,
    s?.id,
    s?.sessionId,
    s?.provisionalId,
    s?.ctmSessionId,
    s?.ctm_session_id,
    s?.agentSessionId,
    s?.agent_session_id,
    s?.agentSessionToken,
    s?.agent_session_token,
    s?.claudeSessionId,
    s?.claude_session_id,
    s?.providerResumeId,
    s?.provider_resume_id,
    meta.id,
    meta.sessionId,
    meta.provisionalId,
    meta.ctmSessionId,
    meta.ctm_session_id,
    meta.agentSessionId,
    meta.agent_session_id,
    meta.agentSessionToken,
    meta.agent_session_token,
    meta.sessionToken,
    meta.claudeSessionId,
    meta.claude_session_id,
    meta.providerResumeId,
    meta.provider_resume_id,
  ]) {
    activeSessionPushIdentity(ids, candidate);
  }
  activeSessionPushIdentityList(ids, s?.agentSessionIds || s?.agent_session_ids);
  activeSessionPushIdentityList(ids, s?.providerResumeIds || s?.provider_resume_ids);
  activeSessionPushIdentityList(ids, meta.agentSessionIds || meta.agent_session_ids);
  activeSessionPushIdentityList(ids, meta.providerResumeIds || meta.provider_resume_ids);
  activeSessionPushAgentIdentities(ids, s?.agentSessions || s?.agent_sessions);
  activeSessionPushAgentIdentities(ids, meta.agentSessions || meta.agent_sessions);
  return ids;
}

function activeRecentRowHasIdentity(row, id) {
  if (!row || !id) return false;
  if (typeof recentSessionHasId === 'function') {
    if (recentSessionHasId(row, id)) return true;
  }
  if (typeof SessionSearchUtils !== 'undefined' && SessionSearchUtils.getSearchableSessionIds) {
    if (SessionSearchUtils.getSearchableSessionIds(row).includes(id)) return true;
  }
  const rowIds = [];
  for (const candidate of [
    row.id,
    row.sessionId,
    row.provisionalId,
    row.ctmSessionId,
    row.ctm_session_id,
    row.agentSessionId,
    row.agent_session_id,
    row.agentSessionToken,
    row.agent_session_token,
    row.claudeSessionId,
    row.claude_session_id,
    row.providerResumeId,
    row.provider_resume_id,
  ]) {
    activeSessionPushIdentity(rowIds, candidate);
  }
  activeSessionPushIdentityList(rowIds, row.agentSessionIds || row.agent_session_ids);
  activeSessionPushIdentityList(rowIds, row.providerResumeIds || row.provider_resume_ids);
  activeSessionPushAgentIdentities(rowIds, row.agentSessions || row.agent_sessions);
  return rowIds.includes(id);
}
