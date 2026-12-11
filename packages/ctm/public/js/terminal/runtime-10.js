'use strict';

function _latestCodexNativeComposerActivityAt(s) {
  if (!s) return 0;
  return Math.max(
    Number(s._lastTerminalInputAt || 0),
    Number(s._lastInputAt || 0),
    Number(s._lastTerminalWriteAt || 0),
    Number(s.writer && s.writer._lastInputAt || 0),
    Number(s.writer && s.writer._lastTerminalWriteAt || 0)
  );
}

function _latestCodexNativeComposerInputAt(s) {
  if (!s) return 0;
  return Math.max(
    Number(s._lastTerminalInputAt || 0),
    Number(s._lastInputAt || 0),
    Number(s.writer && s.writer._lastInputAt || 0)
  );
}

function _codexNativeComposerRecentInput(s, now) {
  const inputAt = _latestCodexNativeComposerInputAt(s);
  return !!(inputAt && (Number(now || Date.now()) - inputAt) <= CODEX_NATIVE_VISIBLE_PROMPT_PRIME_MS + 250);
}

function _codexNativeComposerEditingActive(s) {
  return !!(s &&
    _clientAgentTypeForSession(s) === 'codex' &&
    Date.now() < Number(s._codexNativeComposerEditingUntil || 0));
}

function _scheduleCodexNativeComposerCursorRepair(s, reason, delayMs) {
  if (!s || !s.term || _clientAgentTypeForSession(s) !== 'codex') return false;
  if (!_codexComposerInputActive(s) || !_activeTerminalHasFocus(s)) return false;
  if (_codexNativeComposerProviderNavigationActive(s) && !_codexNativeComposerVisibleSkillPicker(s)) return false;
  const startedAt = Date.now();
  const firstDelay = Number.isFinite(delayMs)
    ? Math.max(0, Number(delayMs))
    : CODEX_NATIVE_COMPOSER_CURSOR_REPAIR_DELAY_MS;
  const retryDelay = 35;
  const run = () => {
    s._codexNativeComposerCursorRepairTimer = null;
    if (!s || !s.term || _clientAgentTypeForSession(s) !== 'codex') return;
    if (!_codexComposerInputActive(s) || !_activeTerminalHasFocus(s)) return;
    if (_codexNativeComposerProviderNavigationActive(s) && !_codexNativeComposerVisibleSkillPicker(s)) return;
    const elapsedMs = Date.now() - startedAt;
    if (_terminalWriteOrSyncActive(s)) {
      if (elapsedMs < CODEX_NATIVE_COMPOSER_CURSOR_REPAIR_WATCHDOG_MS) {
        s._codexNativeComposerCursorRepairTimer = setTimeout(run, retryDelay);
      }
      return;
    }
    const inputAt = _latestCodexNativeComposerInputAt(s);
    if (inputAt) {
      const inputQuietFor = Date.now() - inputAt;
      if (inputQuietFor < CODEX_NATIVE_COMPOSER_CURSOR_REPAIR_INPUT_QUIET_MS) {
        if (elapsedMs < CODEX_NATIVE_COMPOSER_CURSOR_REPAIR_WATCHDOG_MS) {
          s._codexNativeComposerCursorRepairTimer = setTimeout(
            run,
            Math.max(retryDelay, CODEX_NATIVE_COMPOSER_CURSOR_REPAIR_INPUT_QUIET_MS - inputQuietFor)
          );
        }
        return;
      }
    }
    s._codexNativeComposerCursorRepairReason = reason || 'codex-native-composer-cursor';
    if (_repairCodexNativeComposerCursor(s, {
      allowFocused: true,
      requireDetachedRows: true,
      reason: s._codexNativeComposerCursorRepairReason,
    })) {
      _requestHelperTextareaAlign(s);
    } else if (Date.now() - startedAt < CODEX_NATIVE_COMPOSER_CURSOR_REPAIR_WATCHDOG_MS) {
      s._codexNativeComposerCursorRepairTimer = setTimeout(run, CODEX_NATIVE_COMPOSER_CURSOR_REPAIR_RETRY_MS);
    }
  };
  clearTimeout(s._codexNativeComposerCursorRepairTimer);
  s._codexNativeComposerCursorRepairTimer = setTimeout(run, firstDelay);
  return true;
}

function _cancelCodexDeferredForcePaint(s) {
  if (!s || !s._codexDeferredForcePaintTimer) return;
  clearTimeout(s._codexDeferredForcePaintTimer);
  s._codexDeferredForcePaintTimer = null;
}

function _scheduleCodexDeferredForcePaint(s, opts) {
  if (!s || !s.term) return false;
  clearTimeout(s._codexDeferredForcePaintTimer);
  s._codexDeferredForcePaintTimer = setTimeout(() => {
    s._codexDeferredForcePaintTimer = null;
    if (!s || !s.term) return;
    if (_codexNativeComposerLayoutHoldActive(s)) {
      _scheduleCodexDeferredForcePaint(s, opts || {});
      return;
    }
    _requestTerminalForcePaint(s, opts || {});
  }, CODEX_NATIVE_COMPOSER_MAINTENANCE_SETTLE_MS);
  return true;
}

function _maybeScrollCodexNativeComposerToSemanticBottom(s, reason) {
  if (!s || !s.term || !s.writer) return false;
  if (_clientAgentTypeForSession(s) !== 'codex') return false;
  if (_codexNativeComposerLayoutHoldActive(s)) return false;
  if (_codexComposerInputActive(s) && _activeTerminalHasFocus(s)) return false;
  if (!s.writer.followMode || s.writer._userScrollLocked || s.writer._chunking) return false;
  const buf = s.term.buffer && s.term.buffer.active;
  if (!buf) return false;
  const baseY = Number(buf.baseY || 0);
  const viewportY = Number(buf.viewportY || 0);
  const target = _terminalFollowViewportTarget(s);
  if (!Number.isFinite(target) || target >= baseY) return false;
  if (Math.abs(viewportY - target) <= 1) return false;
  try {
    s._codexNativeSemanticBottomScrollReason = reason || 'input';
    _scrollTerminalToFollowBottom(s);
    return true;
  } catch {
    return false;
  }
}

function _requestTerminalForcePaint(s, opts) {
  if (!s || !s.term) return false;
  if (_terminalProviderViewportMutationBlocked(s)) {
    if (_codexNativeComposerLayoutHoldActive(s)) {
      _scheduleCodexDeferredForcePaint(s, opts || {});
    } else if (_terminalInputDisplayHoldActive(s)) {
      _scheduleTerminalInputDeferredForcePaint(s, opts || {});
    } else if (_claudeTuiResizeHoldActive(s)) {
      clearTimeout(s._claudeDeferredForcePaintTimer);
      s._claudeDeferredForcePaintTimer = setTimeout(() => {
        s._claudeDeferredForcePaintTimer = null;
        _requestTerminalForcePaint(s, opts || {});
      }, CLAUDE_TUI_DEFERRED_FIT_RETRY_MS);
    }
    _requestHelperTextareaAlign(s);
    return false;
  }
  _forceTerminalPaint(s, opts || {});
  return true;
}

function _codexComposerWriterOrBurstActive(s) {
  const writer = s?.writer;
  const writerActive = !!(
    writer
    && (writer.scheduled || writer._chunking || writer._userScrollLocked || writer.queue)
  );
  const lastOutputAt = Math.max(
    Number(s?._lastAgentOutputAt || 0),
    Number(s?._lastOutputAt || 0),
  );
  return writerActive || (!!lastOutputAt && Date.now() - lastOutputAt < CODEX_COMPOSER_ACTIVE_BURST_MS);
}

function _subscribeTerminalWriterFlushCompletion(s, callback) {
  if (!s?.writer || typeof callback !== 'function') return function() {};
  if (!(s.writer._flushCompletionSubscribers instanceof Set)) {
    s.writer._flushCompletionSubscribers = new Set();
  }
  s.writer._flushCompletionSubscribers.add(callback);
  return () => s.writer?._flushCompletionSubscribers?.delete(callback);
}

function _notifyTerminalWriterFlushCompletion(s, reason) {
  const subscribers = s?.writer?._flushCompletionSubscribers;
  if (!(subscribers instanceof Set) || subscribers.size === 0) return false;
  s.writer._flushCompletionSubscribers = new Set();
  for (const callback of subscribers) {
    try { callback(reason || 'complete'); }
    catch (error) { console.warn('[terminal-writer] flush subscriber failed:', error); }
  }
  return true;
}

function _deferCodexWriterMaintenance(s, stateKey, retry, reason, isActive) {
  if (!s?.writer || !stateKey || typeof retry !== 'function') return false;
  if (typeof isActive !== 'function' || !isActive(s)) return false;
  const previous = s[stateKey];
  if (previous?.cancel) previous.cancel();
  let settled = false;
  let timer = null;
  let unsubscribe = function() {};
  const resume = () => {
    if (settled) return;
    settled = true;
    if (timer) clearTimeout(timer);
    unsubscribe();
    if (s[stateKey] === deferral) s[stateKey] = null;
    retry(reason || 'writer-flush');
  };
  const deferral = {
    cancel() {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      unsubscribe();
    },
  };
  unsubscribe = _subscribeTerminalWriterFlushCompletion(s, resume);
  timer = setTimeout(resume, CODEX_COMPOSER_WRITER_RETRY_MIN_MS);
  s[stateKey] = deferral;
  return true;
}

function _deferCodexComposerMaintenanceForWriter(s, retry, reason) {
  return _deferCodexWriterMaintenance(
    s,
    '_codexComposerWriterMaintenanceDeferral',
    retry,
    reason,
    _codexComposerWriterOrBurstActive,
  );
}

function _codexBackgroundReconcileWriterActive(s) {
  const writer = s?.writer;
  return !!(writer && (writer._chunking || writer.scheduled || writer.queue));
}

function _deferCodexBackgroundReconcileForWriter(s, stateKey, retry, reason) {
  return _deferCodexWriterMaintenance(
    s,
    stateKey,
    retry,
    reason,
    _codexBackgroundReconcileWriterActive,
  );
}

function _scheduleCodexNativeComposerMaintenance(s, reason, delayMs) {
  if (!s || !s.term || _clientAgentTypeForSession(s) !== 'codex') return false;
  if (_codexSyntheticMaintenanceBlocked(s, 'codex-native-composer-maintenance',
    '_codexNativeComposerMaintenanceBlockedReason')) return true;
  if (window.__ctmAwayWakeActive) {
    s._codexNativeComposerMaintenanceDeferredReason = reason || 'away-wake';
    return true;
  }
  if (_codexNativeComposerProviderNavigationActive(s) && !_codexNativeComposerVisibleSkillPicker(s)) {
    _requestHelperTextareaAlign(s);
    return true;
  }
  if (!_codexComposerInputActive(s) || !_activeTerminalHasFocus(s)) {
    if (_codexNativeComposerDraftActive(s)) {
      _requestHelperTextareaAlign(s);
      return true;
    }
    return false;
  }
  const writerBusy = !!(s.writer && (s.writer.scheduled || s.writer._chunking || s.writer._userScrollLocked));
  if (
    writerBusy
    || (_streamChromeCoalesceEnabled() && _codexComposerWriterOrBurstActive(s))
  ) {
    if (!_streamChromeCoalesceEnabled()) return true;
    return _deferCodexComposerMaintenanceForWriter(
      s,
      () => _scheduleCodexNativeComposerMaintenance(s, 'writer-ready:' + (reason || 'input')),
      reason,
    );
  }
  _maybeScrollCodexNativeComposerToSemanticBottom(s, reason || 'composer-maintenance');
  clearTimeout(s._codexNativeComposerMaintenanceTimer);
  s._codexNativeComposerMaintenanceReason = reason || 'input';
  const waitMs = Number.isFinite(delayMs) ? Math.max(0, Number(delayMs)) : CODEX_NATIVE_COMPOSER_MAINTENANCE_SETTLE_MS;
  s._codexNativeComposerMaintenanceTimer = setTimeout(() => {
    s._codexNativeComposerMaintenanceTimer = null;
    if (!s || !s.term || _clientAgentTypeForSession(s) !== 'codex') return;
    if (_codexSyntheticMaintenanceBlocked(
      s,
      'codex-native-composer-maintenance',
      '_codexNativeComposerMaintenanceBlockedReason',
    )) return;
    if (_codexNativeComposerProviderNavigationActive(s) && !_codexNativeComposerVisibleSkillPicker(s)) return;
    if (!_codexComposerInputActive(s) || !_activeTerminalHasFocus(s)) return;
    const writerStillBusy = !!(s.writer && (s.writer.scheduled || s.writer._chunking || s.writer._userScrollLocked));
    if (
      writerStillBusy
      || (_streamChromeCoalesceEnabled() && _codexComposerWriterOrBurstActive(s))
    ) {
      if (!_streamChromeCoalesceEnabled()) {
        _scheduleCodexNativeComposerMaintenance(s, 'retry:' + (reason || 'input'));
        return;
      }
      _deferCodexComposerMaintenanceForWriter(
        s,
        () => _scheduleCodexNativeComposerMaintenance(s, 'writer-ready:' + (reason || 'input')),
        reason,
      );
      return;
    }
    const lastActivityAt = _latestCodexNativeComposerActivityAt(s);
    const quietFor = lastActivityAt ? Date.now() - lastActivityAt : CODEX_NATIVE_COMPOSER_MAINTENANCE_SETTLE_MS;
    if (quietFor < CODEX_NATIVE_COMPOSER_MAINTENANCE_SETTLE_MS) {
      _scheduleCodexNativeComposerMaintenance(
        s,
        'quiet-retry:' + (reason || 'input'),
        Math.max(25, CODEX_NATIVE_COMPOSER_MAINTENANCE_SETTLE_MS - quietFor)
      );
      return;
    }
    if (_repairCodexNativeComposerCursor(s)) {
      _requestHelperTextareaAlign(s);
      return;
    }
    const inputAt = _latestCodexNativeComposerInputAt(s);
    const inputQuietFor = inputAt ? Date.now() - inputAt : CODEX_NATIVE_COMPOSER_CURSOR_REPAIR_SETTLE_MS;
    if (inputQuietFor < CODEX_NATIVE_COMPOSER_CURSOR_REPAIR_SETTLE_MS) {
      _scheduleCodexNativeComposerMaintenance(
        s,
        'input-repair-settle:' + (reason || 'input'),
        Math.max(25, CODEX_NATIVE_COMPOSER_CURSOR_REPAIR_SETTLE_MS - inputQuietFor)
      );
      return;
    }
    _maybeScrollCodexNativeComposerToSemanticBottom(s, reason || s._codexNativeComposerMaintenanceReason || 'composer-maintenance');
    if (_codexNativeComposerInputActive(s)) {
      _repairCodexNativeComposerCursor(s, {
        allowFocused: true,
        reason: reason || s._codexNativeComposerMaintenanceReason || 'composer-maintenance',
      });
    }
    _requestHelperTextareaAlign(s);
  }, waitMs);
  return true;
}

function _scheduleInputFollowMaintenance(s) {
  if (!s || !s.term || !s.writer) return false;
  if (_scheduleCodexNativeComposerMaintenance(s, 'input-follow')) return true;
  if (_terminalInputOwnsViewport(s)) return true;
  if (s.writer.scheduled || s.writer._chunking || s.writer._userScrollLocked) return false;
  if (s._inputFollowMaintenanceScheduled) return true;
  const now = Date.now();
  const last = Number(s._lastInputFollowMaintenanceAt || 0);
  if (last && now - last < INPUT_FOLLOW_MAINTENANCE_INTERVAL_MS) return false;
  s._inputFollowMaintenanceScheduled = true;
  requestAnimationFrame(() => {
    s._inputFollowMaintenanceScheduled = false;
    if (!s || !s.term || !s.writer) return;
    const sid = s._id;
    if (sid && state.activeTab !== sid && !isSessionVisibleInSplit(sid)) return;
    if (_terminalInputOwnsViewport(s)) return;
    if (s.writer.scheduled || s.writer._chunking || s.writer._userScrollLocked) return;
    s._lastInputFollowMaintenanceAt = Date.now();
    _maybeEnsureScrolledToBottom(s, 'input-follow');
  });
  return true;
}

function _terminalProviderImageSubmitHoldDelay(s, data) {
  if (!s) return 0;
  const agentType = _clientAgentTypeForSession(s);
  if (agentType !== 'codex' && agentType !== 'claude') return 0;
  if ((s._terminalPasteBoundary && s._terminalPasteBoundary.isOpen()) || !window.TerminalPasteClassify.containsSubmitNewline(data)) return 0;
  const until = Number(s._terminalProviderImagePasteHoldUntil || 0);
  if (!until) return 0;
  return Math.max(0, until - Date.now());
}

function _cancelPendingTerminalActivationForInput(s) {
  if (!s) return;
  clearTimeout(s._scrollBottomGuard);
  clearTimeout(s._activationSettleFitTimer);
  s._scrollBottomGuard = null;
  s._activationSettleFitTimer = null;
}

function _admitTerminalProviderInput(id, data) {
  const session = state.sessions.get(id);
  if (!session) {
    return { accepted: false, reason: 'session-missing', session: null, resumeState: null };
  }
  const resumeState = _resumeStateForSession(session);
  // Admission is a just-in-time authority check. The cached projection only drives UI state;
  // it can be stale for a frame while a terminal activation or state-sync gap is changing.
  let ownership = _terminalInputOwnershipForSession(session, resumeState);
  // Inside an unannounced drop's 1 s grace the shared policy's verdict is the
  // route-pending HOLD, not the transport refusal -- the keystroke is buffered by
  // `_holdTerminalBootstrapInput` below and flushed in order once the route is proven again. The
  // transport facts are the ones index.html stamps on `state`; a planned restart never qualifies
  // (its grace is over the instant it starts), so its refusal is exactly as before.
  if (ownership.rawTerminalInputEnabled !== true && ownership.blockerCode === 'socket_disconnected') {
    const decide = window.CtmTerminalInputPolicy?.decideTerminalInput;
    const verdict = typeof decide === 'function' ? decide({
      socketReady: false, helloAccepted: false,
      transportReason: state._transportReason,
      graceUntil: Number(state._transportGraceUntil || 0),
      now: Date.now(),
    }) : null;
    if (verdict?.hold === true) {
      ownership = { ...ownership, rawTerminalInputEnabled: true, hold: true, blockerCode: null };
    }
  }
  session._terminalInputOwnership = ownership;
  // Generation is metadata for the server's authoritative fence, never a local admission
  // condition. Beyond-inventory: the
  // "resume stamp as its cold fallback" this comment described read the retired resume-attempt
  // lease object (the field it read was deleted); the server stopped sending that
  // object on the wire already, so the fallback below was already dead in
  // practice. The live session stamp is the sole source now.
  const processGeneration = Number(session._terminalProcessGeneration || 0);
  const resumeGeneration = Number(
    session._terminalResumeGeneration || resumeState?.generation || 0,
  );
  if (ownership.rawTerminalInputEnabled !== true) {
    return {
      accepted: false,
      reason: String(ownership.blockerCode || 'activation_pending'),
      channel: 'terminal',
      session,
      resumeState,
      ownership,
      processGeneration,
    };
  }
  return {
    accepted: true,
    reason: 'terminal-lease-granted',
    channel: 'terminal',
    session,
    resumeState,
    ownership,
    processGeneration,
    resumeGeneration,
  };
}

// A route-pending input hold: a keystroke for a LIVE session whose bootstrap result has not
// landed yet on the current socket generation is HELD here -- bounded by both a byte cap and a
// deadline -- and flushed through the normal path once the result proves the route, instead of being
// swallowed by the input gate (which is what `disableStdin` did for every keystroke until the
// bootstrap resolved). Bytes past the cap, or still held when the deadline fires, are dropped with
// ONE refusal note; a failed / not-live bootstrap result drops them the same way.
const TERMINAL_BOOTSTRAP_HELD_INPUT_MAX_BYTES = 4096;
const TERMINAL_BOOTSTRAP_HELD_INPUT_MAX_MS = 3000;

function _clearTerminalBootstrapHeldInputTimer(s) {
  if (s && s._terminalBootstrapHeldInputTimer) {
    clearTimeout(s._terminalBootstrapHeldInputTimer);
    s._terminalBootstrapHeldInputTimer = null;
  }
}

// Drop whatever is held WITHOUT sending it. A falsy `reason` is the silent clear (socket close); a
// truthy one is the refusal note kind and fires exactly one `_noteTerminalInputRefused`.
//
// The route-pending hold and the transport grace share this ONE
// buffer, but they do not share a lifetime. `index.html`'s `ws.onclose` clears the buffer on every
// refused reconnect -- correct for a route-pending attempt, whose socket close voids the attempt, but
// wrong during an unannounced drop's grace, where the reconnect ladder retries several times inside the
// single second the grace promises to hold. That silent clear emptied the buffer the overlay was about to
// count, so the text said "nothing was sent" instead of naming the keystrokes the reader lost. The two
// legitimate callers in THIS file therefore pass `{ force: true }`: the failed/overflow-attempt drop and
// the post-grace expiry, both of which mean the bytes are genuinely dead. A no-force clear is skipped
// while a connection-lost grace is running and resumes the instant it lapses, so a plain
// `_clearTerminalBootstrapHeldInput(s)` outside such a grace (the route-pending case) is unchanged.
// Only the no-force call is skipped, so `index.html` needs no edit -- its call site passes no options.
function _clearTerminalBootstrapHeldInput(s, reason, opts) {
  if (!s) return false;
  if (!(opts && opts.force === true)
      && typeof state !== 'undefined' && state
      && state._transportReason === 'connection-lost'
      && Date.now() < Number(state._transportGraceUntil || 0)) {
    // The timer stays armed on purpose: the byte cap / 3 s deadline is still the buffer's backstop.
    return false;
  }
  _clearTerminalBootstrapHeldInputTimer(s);
  const held = typeof s._terminalBootstrapHeldInput === 'string' ? s._terminalBootstrapHeldInput : '';
  s._terminalBootstrapHeldInput = '';
  if (!held || !reason) return false;
  if (typeof _noteTerminalInputRefused === 'function') _noteTerminalInputRefused(s, String(reason));
  return true;
}

// A genuinely dead attempt never leaves bytes behind, so this drop is `force`d past the grace: the
// server said the session is not live (or the attempt deadline fired), which outranks the hold.
function _dropTerminalBootstrapHeldInput(s, reason) {
  return _clearTerminalBootstrapHeldInput(s, reason || 'route_pending_failed', { force: true });
}

// A route-pending input hold: a failed / not-live result (or its 12 s attempt deadline) never
// proves the route on this socket generation, so the held keystrokes are dropped with ONE refusal
// note. index.html's `_clearTerminalBootstrapAttempt` is the single clear choke point and calls this
// guarded, so it covers the server's `session-not-live` reply and the local deadline alike. Only
// these four reasons drop -- a `ready`/`manual-retry`/`socket-closed` clear leaves the buffer alone.
function _dropTerminalBootstrapHeldInputForReason(s, reason) {
  if (reason === 'session-not-live' || reason === 'session-exited'
      || reason === 'restore-blocked' || reason === 'deadline') {
    return _dropTerminalBootstrapHeldInput(s, 'route_pending_failed');
  }
  return false;
}

function _holdTerminalBootstrapInput(s, id, data) {
  if (!s) return false;
  const bytes = typeof data === 'string' ? data : String(data == null ? '' : data);
  if (!bytes) return false;
  const carried = typeof s._terminalBootstrapHeldInput === 'string' ? s._terminalBootstrapHeldInput : '';
  if (carried.length + bytes.length > TERMINAL_BOOTSTRAP_HELD_INPUT_MAX_BYTES) {
    // All-or-nothing: a partial prefix of a keystroke burst would reach the provider out of order,
    // so the whole held buffer is dropped, not just the overflowing tail.
    _clearTerminalBootstrapHeldInputTimer(s);
    s._terminalBootstrapHeldInput = '';
    if (typeof _noteTerminalInputRefused === 'function') _noteTerminalInputRefused(s, 'route_pending_overflow');
    return false;
  }
  s._terminalBootstrapHeldInput = carried + bytes;
  // One timer per session, armed at the FIRST hold so the 3 s deadline is absolute from that byte,
  // not restarted by every subsequent keystroke.
  if (!s._terminalBootstrapHeldInputTimer) {
    // A session on a tiered remote box
    // holds for clamp(2·rto, 3000, 15000); a local or untiered session keeps the 3000 ms constant.
    const remoteHoldMs = Number(typeof window !== 'undefined' && window && window.CTMRelayLinkState
      && typeof window.CTMRelayLinkState.bootstrapHoldMs === 'function' ? window.CTMRelayLinkState.bootstrapHoldMs(s) : 0);
    s._terminalBootstrapHeldInputTimer = setTimeout(() => {
      s._terminalBootstrapHeldInputTimer = null;
      _dropTerminalBootstrapHeldInput(s, 'route_pending_overflow');
    }, remoteHoldMs > 0 ? remoteHoldMs : TERMINAL_BOOTSTRAP_HELD_INPUT_MAX_MS);
  }
  return true;
}

// The 1 s grace of an unannounced drop ended before the route came back. Held
// keystrokes are DISCARDED (never replayed into a screen that may have redrawn while we were away)
// and their character count is returned so the overlay's text can say how many were lost.
function _expireTransportGraceHeldInput() {
  let dropped = 0;
  for (const [, s] of state.sessions) {
    if (!s) continue;
    const held = typeof s._terminalBootstrapHeldInput === 'string' ? s._terminalBootstrapHeldInput : '';
    if (!held) continue;
    // `force`: the grace is OVER at this point, so the bytes are genuinely dead and must never be
    // replayed into a screen that may have redrawn while we were away. Passing it explicitly keeps
    // this the paired opposite of the `ws.onclose` clear that is skipped while the grace still runs.
    _clearTerminalBootstrapHeldInput(s, null, { force: true });
    dropped += held.length;
  }
  return dropped;
}

let _sessionTransportOverlayTimer = null;

// The overlay's DOM half. `public/index.html` is at its frozen line ceiling
// (lint/file-size-freeze.json), so the two applications that carry no source pin -- the label text
// and the repaint timer -- live here beside the grace expiry they are coupled to. The renderer in
// the page decides nothing: it hands over the module's `transportOverlayPresentation` result.
function _applySessionTransportOverlay(view, hidden) {
  const label = document.getElementById('reconnect-msg');
  if (label) label.textContent = hidden ? '' : view.text;
  // A hidden overlay ends its episode: the discarded-character count belongs to the episode that
  // showed it and must not leak into the next one's text.
  if (hidden) state._transportHeldChars = 0;
  clearTimeout(_sessionTransportOverlayTimer);
  _sessionTransportOverlayTimer = view.repaintAt > 0
    ? setTimeout(/* deadline-exempt: grace/floor repaint, a one-shot UI timer -- never a propagated wait budget */ _repaintSessionTransportOverlay, Math.max(0, view.repaintAt - Date.now()))
    : null;
}

// The repaint at the grace end (and the floor release): the drop has outlived its silence, so the
// held keystrokes are expired before the overlay is re-rendered with the count it must report. Once
// per episode (`since` is the episode's identity) -- a later repaint inside the same episode must not
// recompute the count to zero and downgrade a text the reader is already looking at.
function _repaintSessionTransportOverlay() {
  const snapshot = _sessionTransport?.snapshot?.();
  if (snapshot && snapshot.reason === 'connection-lost' && Date.now() >= Number(snapshot.graceUntil || 0)
      && state._transportGraceExpiredFor !== snapshot.since) {
    state._transportGraceExpiredFor = snapshot.since;
    state._transportHeldChars = _expireTransportGraceHeldInput() || 0;
    // The grace has just ended with no reconnect, so the ownership projection
    // the page is still holding is the HOLD verdict (stdin enabled) the drop admitted under. Nothing
    // else re-syncs it on this edge, so without this the project would keep accepting bytes into a
    // transport that is not coming back on the same socket generation. Re-projecting per session
    // re-decides through the shared policy, whose grace has now lapsed -- the refusal returns and
    // `_syncTerminalInputOwnership` disables stdin, exactly as it would have without the hold.
    for (const [, s] of state.sessions) {
      if (s) _syncTerminalInputOwnership(s, _resumeStateForSession(s));
    }
  }
  _renderSessionTransportStatus(snapshot);
}

// Send the held bytes ONCE through the normal input path (order preserved), then clear buffer and
// timer. Called from `_handleTerminalBootstrapResult` once the current-socket route proof is stamped.
function _flushTerminalBootstrapHeldInput(s, id) {
  if (!s) return false;
  const held = typeof s._terminalBootstrapHeldInput === 'string' ? s._terminalBootstrapHeldInput : '';
  _clearTerminalBootstrapHeldInputTimer(s);
  s._terminalBootstrapHeldInput = '';
  if (!held) return false;
  const sessionId = id || s._id || s.id;
  try {
    _forwardTerminalInput(sessionId, held, {});
  } catch (_) {
    /* expected: a flush failure must never break the bootstrap-result path that triggered it */
  }
  return true;
}

// A visible-only reconnect inventory: the predicate index.html's
// `_sendSessionTransportInventory` asks -- a session this client is not watching needs no reconnect
// bootstrap, because a hidden session gets no frames anyway; its row only produced the server's
// `terminal-bootstrap-failed session-not-live` burst. Activation
// still bootstraps: it commits activeTab/split membership BEFORE the bootstrap decision. The split
// probe lives in core/session-selectors.js and is asked only when it exists -- an unavailable probe
// (a sliced-source harness, or a load-order mistake) must never NARROW the inventory: bootstrapping
// a session nobody is watching wastes one frame, while skipping one that IS being watched loses a
// route. The caller guards on `typeof ... === 'function'`, so an unloaded runtime-10 keeps every row.
function _sessionWatchedForInventory(id) {
  return state.activeTab === id
    || typeof isSessionVisibleInSplit !== 'function'
    || isSessionVisibleInSplit(id) === true;
}

// A route-pending input hold: the hold branch below is the gate's consumer -- a keystroke
// whose admission says the route is not proven yet on this socket generation is HELD (bounded) rather
// than forwarded onto an unproven route, or swallowed, which is what `disableStdin` did before this
// gate existed. `_holdTerminalBootstrapInput` buffers the bytes and `_handleTerminalBootstrapResult`
// flushes them once the result proves the route; the branch still returns the session, exactly as the
// ordinary forward path does.
function _forwardTerminalInput(id, data, opts) {
  opts = opts || {};
  const s = state.sessions.get(id);
  if (state.activeTab !== id && !isSessionVisibleInSplit(id)) {
    try {
      console.warn('[terminal-input] dropped input for inactive session', id && id.slice ? id.slice(0, 8) : id, 'active=', state.activeTab);
    } catch {}
    return null;
  }
  const admission = opts._terminalAdmission || _admitTerminalProviderInput(id, data);
  if (!admission.accepted) {
    _noteTerminalInputRefused(s, admission.reason);
    if (typeof opts.onTransportDispatch === 'function') opts.onTransportDispatch(false);
    return null;
  }
  if (admission.ownership?.hold === true) { _holdTerminalBootstrapInput(s, id, data); return s; }
  if (s && !opts.bypassProviderImageSubmitHold) {
    const delayMs = _terminalProviderImageSubmitHoldDelay(s, data);
    if (delayMs > 0) {
      clearTimeout(s._terminalProviderImageSubmitHoldTimer);
      s._terminalProviderImageSubmitHoldTimer = setTimeout(() => {
        s._terminalProviderImageSubmitHoldTimer = null;
        // This hold has no beacon at all today -- fire the existing
        // attachment-input-held event so this delay is visible in telemetry, same as every
        // other hold on this path. No UX change: the byte still forwards on the same clock.
        try {
          send({ type: 'client-diag', id, event: 'attachment-input-held', details: { phase: 'submit-hold', delayMs } });
        } catch (_) {
          /* expected: telemetry is best-effort and must never delay the forwarded byte */
        }
        _forwardTerminalInput(id, data, {
          ...opts,
          _terminalAdmission: null,
          bypassProviderImageSubmitHold: true,
        });
      }, delayMs);
      return s;
    }
  }
  const terminalInputEndsDraft = _terminalInputEndsDraft(data);
  const terminalInputEditsDraft = !!(s &&
    !terminalInputEndsDraft &&
    _terminalInputHasDraftEdit(data));
  const isCodexSession = !!(s && _clientAgentTypeForSession(s) === 'codex');
  const codexComposerEndsNow = !!(s &&
    isCodexSession &&
    terminalInputEndsDraft);
  const codexProviderNavigationInput = !!(s &&
    isCodexSession &&
    !codexComposerEndsNow &&
    _terminalInputIsPureCursorNavigation(data));
  const codexInputEditsDraft = !!(s &&
    isCodexSession &&
    !codexComposerEndsNow &&
    _codexComposerEditInputData(data));
  if (s && isCodexSession && codexInputEditsDraft) {
    s._codexNativeComposerSuppressVisiblePrimeAfterSubmit = false;
  }
  const codexNativeComposerDraftPreview = s && isCodexSession ? _terminalInputDraftPreview(s, data) : '';
  const terminalInputDraftPreview = !s
    ? ''
    : (isCodexSession
      ? codexNativeComposerDraftPreview
      : _terminalInputDraftApplyBytes(String(_terminalInputDraftState(s)?.text || ''), data));
  const codexProviderOwnedControlInput = codexProviderNavigationInput;
  const codexComposerWillOwnInput = !!(s &&
    isCodexSession &&
    codexInputEditsDraft);
  const codexComposerMutatesDraftText = !!(s &&
    isCodexSession &&
    _codexComposerInputMutatesDraftText(data));
  if (s && isCodexSession && !codexComposerMutatesDraftText && String(data || '').includes('\t')) {
    _codexNativeComposerCancelSemanticPreview(s, 'completion-control-input');
  }
  const codexNativeComposerBulkInput = !!(s &&
    isCodexSession &&
    !codexComposerEndsNow &&
    _codexComposerBulkInputData(data));
  const codexComposerWillHaveDraftText = !!(s &&
    isCodexSession &&
    !codexComposerEndsNow &&
    codexInputEditsDraft &&
    String(codexNativeComposerDraftPreview || '').length > 0);
  const terminalInputWillHaveDraftText = !!(s &&
    terminalInputEditsDraft &&
    String(terminalInputDraftPreview || '').length > 0);
  const ptyInputData = codexNativeComposerBulkInput
    ? _codexComposerBracketedPastePayload(s, data)
    : data;
  if (s && String(data || '').length) {
    _cancelPendingTerminalActivationForInput(s);
    _cancelTerminalPaintNudge(s, 'terminal-input');
  }
  if (s) {
    const suppressVisiblePrimeDuringForward = !!(isCodexSession && codexComposerWillOwnInput);
    const refocusAfterNativeControl = !!(isCodexSession && !codexComposerEndsNow &&
      (codexProviderNavigationInput || String(data || '').includes('\t')));
    if (suppressVisiblePrimeDuringForward) s._codexNativeComposerForwardingInput = true;
    try {
    const now = Date.now();
    s.writer._lastInputAt = now;
    s._lastTerminalInputAt = now;
    s._lastInputAt = now;
    // Arm a one-shot heal just past the input-hold so a stale frame self-corrects soon after
    // the user stops typing (instead of waiting on the 3s self-check). Coalesces per keystroke.
    if (typeof _scheduleInputSettleRecheck === 'function') _scheduleInputSettleRecheck(s, id);
    if (s.terminalRenderController) {
      s.terminalRenderController.noteProviderInput(data, terminalInputEndsDraft ? 'input-submit' : 'input-edit');
      if (terminalInputEndsDraft) s.terminalRenderController.noteProviderSubmit('input-submit');
      if (isCodexSession && codexInputEditsDraft && codexComposerMutatesDraftText) {
        s.terminalRenderController.noteDraftInput(terminalInputDraftPreview, 'input-edit');
      }
    }
    // Enter with non-empty text is the ONE permitted client optimism ("Sending..." pill,
    // <= 3 s or until the next server row). It is a label, never a verdict.
    if (window.TerminalPasteClassify.containsSubmitNewline(data)
        && (String(_terminalInputDraftState(s)?.text || '').trim()
          || /[^\r\n\x00-\x1f]/.test(window.TerminalPasteClassify.stripBracketedPaste(data)))) {
      markSessionSending(s);
    }
    if (isCodexSession && codexInputEditsDraft) {
      _codexNativeComposerClearProviderNavigation(s, 'forward-input-draft-edit');
    }
    if (isCodexSession && codexInputEditsDraft) {
      _cancelCodexDeferredForcePaint(s);
      _clearCodexComposerEchoSettleTimer(s);
      if (/^codex-composer-(?:reflow|echo-settle)$/.test(String(s._terminalPaintNudgeReason || ''))) {
        _cancelTerminalPaintNudge(s, 'codex-draft-edit');
      }
      if (s._codexNativeComposerCursorRepairTimer) {
        clearTimeout(s._codexNativeComposerCursorRepairTimer);
        s._codexNativeComposerCursorRepairTimer = null;
      }
    }
    if (codexNativeComposerBulkInput) {
      s._codexNativeBulkInputEchoHoldUntil = now + CODEX_NATIVE_BULK_INPUT_ECHO_HOLD_MS;
    }
    if (terminalInputEndsDraft) {
      s._terminalInputEditingUntil = 0;
    } else if (terminalInputEditsDraft) {
      s._terminalInputEditingUntil = terminalInputWillHaveDraftText
        ? now + TERMINAL_ACTIVE_INPUT_HOLD_MS
        : 0;
    }
    if (codexComposerEndsNow) {
      const submittedPrompt = _ctmPromptDraftText(
        _terminalInputDraftSubmittedDisplayText(_terminalInputDraftState(s))
      );
      if (submittedPrompt && opts.feed !== false) {
        _recordLivePromptPreview(id, submittedPrompt);
        if (s.terminalRenderController) s.terminalRenderController.noteSubmittedPrompt(submittedPrompt, 'input-submit');
      }
      _clearCodexNativeComposerState(s, 'forward-input-ended-composer');
      if (id) _terminalSkillHide(id, { force: true });
    } else if (codexComposerWillHaveDraftText || codexComposerWillOwnInput) {
      s._codexNativeComposerEditingUntil = now + CODEX_NATIVE_COMPOSER_MAINTENANCE_SETTLE_MS;
      s._codexNativeComposerPredictedActiveUntil = now + CODEX_NATIVE_COMPOSER_MAINTENANCE_SETTLE_MS;
    }
    const userKeystrokeInput = opts.feed !== false
      && opts.kind !== 'mouse'
      && opts.kind !== 'approval-decision'
      && opts.source !== 'approval-agent';
    if (userKeystrokeInput) {
      s.writer.followMode = true;
      s.writer._userScrollLocked = false;
    }
    // Safety: if queue has data but nothing is draining it (stuck _chunking or
    // missed RAF), force a flush now. This prevents the "input unresponsive after
    // heavy output" bug where echoed keystrokes pile up in the queue invisibly.
    if (s.writer.queue && !s.writer.scheduled && !s.writer._chunking && s.term) {
      _scheduleTerminalWriterQueueFlush(s, id, 'input-forced-flush');
    }
    // Skip scrollToBottom if the RAF batcher is already scheduled —
    // it will handle scrolling, and doing eager follow-bottom work for every
    // keystroke creates a RAF backlog on busy Codex sessions.
    if (!s.writer.scheduled && !codexProviderOwnedControlInput) _scheduleInputFollowMaintenance(s);
    else if (codexProviderOwnedControlInput) _requestHelperTextareaAlign(s);
    if (refocusAfterNativeControl && (state.activeTab === id || isSessionVisibleInSplit(id))) {
      setTimeout(() => focusTerminalIfSafe(id, { force: true }), 0);
    }
    } finally {
      if (suppressVisiblePrimeDuringForward) s._codexNativeComposerForwardingInput = false;
    }
  }
  const transportAccepted = _sendTerminalInputThroughResumeGate(id, ptyInputData, {
    ...opts,
    _terminalAdmission: admission,
  });
  _noteClientInputRecency(s, opts.kind, transportAccepted !== false, Date.now());
  if (typeof opts.onTransportDispatch === 'function') {
    opts.onTransportDispatch(transportAccepted !== false);
  }
  if (s && opts.resolveWaiting !== false && s._waitingForInput && _inputMayResolveWaiting(data, s)) clearWaitingState(id);
  return s;
}

function _terminalObserveForwardedInput(id, data, opts) {
  opts = opts || {};
  if (opts.observe === false) return;
  _terminalInputDraftObserve(id, data);
  _terminalSkillObserveInput(id, data);
  const observedSession = state.sessions.get(id);
  if (observedSession &&
      _clientAgentTypeForSession(observedSession) === 'codex' &&
      !_codexInputEndsComposer(data) &&
      _codexComposerInputMutatesDraftText(data)) {
    const draft = _ctmPromptDraftText(_terminalInputDraftState(observedSession)?.text || '');
    if (draft && !_terminalInputDraftHasNativeCommandTrigger(draft)) {
      observedSession.terminalRenderController?.noteDraftInput?.(draft, opts.observeReason || 'input-observed-draft');
    }
    _scheduleCodexDraftScan(observedSession, opts.observeReason || 'input-observed-draft');
  }
}
// Bytes typed while
// Draft.inputLocked() is true are queued (not dropped) up to this cap; anything past the cap,
// and any control-only byte (Escape/Ctrl-C), is dropped and counted instead. Module-level
// const, not env/flag-readable; top-level (not in createTerminal) for the size ratchet.
const ATTACHMENT_INPUT_QUEUE_MAX_BYTES = 2048;

// The accounting extracted out of _terminalHoldAttachmentInput so the SAME held-byte
// bookkeeping (cap, droppedBytes, sinceAt) covers both the lock-phase hold and the
// delivery-phase defer. `phase` ∈ 'delivery' | 'lock'. The old
// single `phase` field with "lock wins" BLINDED the tripwire -- one byte typed during the
// freeze relabelled a whole delivery-phase episode as 'lock' and excluded it from the census.
// The two populations are counted separately now (heldBytes stays their sum) and the reported
// phase is derived at flush time. Top-level (not in createTerminal) for the size ratchet.
function _terminalDeferAttachmentInput(id, s, data, phase) {
  if (!s) return;
  const held = s._terminalAttachmentHeld ||
    (s._terminalAttachmentHeld = { sinceAt: Date.now(), heldBytes: 0, droppedBytes: 0, deliveryBytes: 0, lockBytes: 0, phase });
  held.phase = phase;   // fallback for the reported phase when every byte was dropped at the cap
  const str = String(data || '');
  const room = ATTACHMENT_INPUT_QUEUE_MAX_BYTES - String(s._terminalAttachmentDeferredInput || '').length;
  if (room <= 0) {
    held.droppedBytes += str.length;
  } else {
    const accepted = Math.min(room, str.length);
    s._terminalAttachmentDeferredInput = String(s._terminalAttachmentDeferredInput || '') + str.slice(0, room);
    held.heldBytes += accepted;
    held.droppedBytes += Math.max(0, str.length - room);
    if (phase === 'lock') held.lockBytes = Number(held.lockBytes || 0) + accepted;
    else held.deliveryBytes = Number(held.deliveryBytes || 0) + accepted;
  }
  if (phase !== 'lock') return;
  const shouldNotify = !s._terminalAttachmentLockedToastAt ||
    Date.now() - Number(s._terminalAttachmentLockedToastAt || 0) > 1500;
  if (shouldNotify) {
    s._terminalAttachmentLockedToastAt = Date.now();
    if (typeof toast === 'function') toast('Waiting for the provider to attach the image', { type: 'info', duration: 1600 });
  }
}

function _terminalHoldAttachmentInput(id, s, data) {
  if (!s) return;
  const str = String(data || '');
  const isControlOnly = str === '\x1b' || str === '\x03';
  // Esc/Ctrl-C used to be dropped, silently, during the attachment hold -- the
  // user's one way out of a stalled freeze did nothing. Abort the draft's submission (the
  // same path _terminalHandleAttachmentSubmissionDeadline uses) and forward the byte through
  // the normal path instead. Not a heal: it fires on the user's own keypress, at that exact
  // moment, and changes what the user sees (the byte reaches the PTY) -- it never changes
  // WHEN the freeze itself resolves.
  if (isControlOnly) {
    const held = s._terminalAttachmentHeld || (s._terminalAttachmentHeld = { sinceAt: Date.now(), heldBytes: 0, droppedBytes: 0, phase: 'lock' });
    const draft = s._terminalAttachmentDraft;
    const Draft = window.TerminalAttachmentDraft;
    if (draft && Draft && draft.submission && typeof Draft.abortSubmission === 'function') {
      Draft.abortSubmission(draft, 'user-abort');
    }
    held.abortedByUser = true;
    _terminalFlushAttachmentDeferredInput(id, 'aborted');
    _forwardTerminalInput(id, str, {});
    return;
  }
  _terminalDeferAttachmentInput(id, s, data, 'lock');
}

// The single flush site for input
// deferred/held by attachment state. `outcome` ∈ 'flushed' | 'aborted' | 'deadline' | 'indeterminate'.
// `opts.reason` rides onto the beacon; `late` is NOT an opt -- it is derived from the held
// record, so no caller can mislabel it. The visibility guard lives
// HERE, not in the settle, so every drain site inherits it -- the async submit catch and the
// deadline race can both land after a tab switch, where draining would clear the buffer, report
// an outcome as if delivered, and lose the bytes in _forwardTerminalInput's own drop guard.
// Bytes stay parked instead and drain on the next settle once the session is visible again.
function _terminalFlushAttachmentDeferredInput(id, outcome, opts) {
  opts = opts || {};
  const s = state.sessions.get(id);
  if (!s) return false;
  if (state.activeTab !== id && !(typeof isSessionVisibleInSplit === 'function' && isSessionVisibleInSplit(id))) return false;
  const held = s._terminalAttachmentHeld; s._terminalAttachmentHeld = null;
  const deferred = s._terminalAttachmentDeferredInput || '';
  s._terminalAttachmentDeferredInput = '';
  if (deferred) _terminalForwardObservedInput(id, deferred, { resolveWaiting: false });
  if (held && (held.heldBytes + held.droppedBytes > 0 || held.abortedByUser || Date.now() - held.sinceAt >= 1000)) {
    const deliveryBytes = Number(held.deliveryBytes || 0);
    const lockBytes = Number(held.lockBytes || 0);
    const preEnterBytes = Number(held.preEnterBytes || 0);
    send({ type: 'client-diag', id, event: 'attachment-input-held', details: {
      // `phase` now carries the byte population (lock | delivery | mixed), not the
      // submission phase -- which is still emitted, as submissionPhase, for old queries.
      phase: deliveryBytes > 0 && lockBytes > 0 ? 'mixed'
        : lockBytes > 0 ? 'lock'
          : deliveryBytes > 0 ? 'delivery' : String(held.phase || 'delivery'),
      submissionPhase: String(s._terminalAttachmentDraft?.submission?.phase || 'released'),
      heldBytes: held.heldBytes, droppedBytes: held.droppedBytes,
      deliveryBytes, lockBytes, preEnterBytes,
      heldMs: Date.now() - held.sinceAt, outcome: String(outcome || 'flushed'),
      // Esc/Ctrl-C aborted the submission (rather than being dropped) on this flush.
      abortedByUser: held.abortedByUser === true,
      reason: String(opts.reason || ''),
      // Late = bytes typed BEFORE Enter that the settle should already have drained,
      // because the write was already observed when the submission accepted the Enter.
      late: preEnterBytes > 0 && held.writeObservedAtSubmit === true,
    } });
  }
  return !!deferred;
}

// The single settle choke point. Event-driven only (no timers). Drains iff the
// buffer is non-empty AND no submission lock AND no pending provider write. Called from the
// first statement of _terminalRenderAttachmentDraft and after every server-mode draft-state
// transition. An explicit `outcome` ('aborted'|'indeterminate'|'deadline'|
// 'flushed') marks a terminal submission state and ENDS the Enter boundary (the old post-render
// drain sites that carried those labels were dead). While the boundary is set AND a
// submission is in flight (pre-submit wait, submit run, freeze lock) nothing drains -- the Enter
// helper owns the order; a boundary left behind by a throw is stale and is cleared, not honoured.
function _terminalSettleAttachmentDeferredInput(id, reason, outcome) {
  const s = state.sessions.get(id);
  if (!s) return false;
  if (outcome) s._terminalAttachmentEnterBoundary = null;
  if (!s._terminalAttachmentDeferredInput) return false;
  const Draft = window.TerminalAttachmentDraft;
  const draft = s._terminalAttachmentDraft;
  if (typeof s._terminalAttachmentEnterBoundary === 'number') {
    if (s._terminalAttachmentPreSubmitPromise || s._terminalAttachmentSubmitPromise ||
      (draft && Draft && Draft.inputLocked(draft))) return false;
    s._terminalAttachmentEnterBoundary = null;
  }
  // Cheap visibility early return; the authoritative guard is in the flush.
  if (state.activeTab !== id && !(typeof isSessionVisibleInSplit === 'function' && isSessionVisibleInSplit(id))) return false;
  if (draft && Draft && (Draft.inputLocked(draft) || Draft.deliveryPending(draft))) return false;
  return _terminalFlushAttachmentDeferredInput(id, String(outcome || 'flushed'), { reason });
}

function _terminalForwardObservedInput(id, data, opts) {
  const session = _forwardTerminalInput(id, data, opts || {});
  if (session) {
    session._terminalProviderInputSeq = Number(session._terminalProviderInputSeq || 0) + 1;
    _terminalObserveForwardedInput(id, data, opts || {});
  }
  return session;
}

function _flushTerminalWriterQueue(s, opts) {
  opts = opts || {};
  if (!s || !s.term || !s.writer || !s.writer.queue || s.writer.scheduled) return false;
  if (s.writer._chunking) return false;
  const preserveFollow = opts.follow !== false;
  const scheduledSnapshotGen = Number(s.writer._snapshotGen || 0);
  s.writer.scheduled = true;
  _terminalRenderCheckFullyRendered(s, 'flush-writer-queue-scheduled');
  requestAnimationFrame(() => {
    if (!s || !s.writer || Number(s.writer._snapshotGen || 0) !== scheduledSnapshotGen) {
      if (s && s.writer) s.writer.scheduled = false;
      _terminalRenderCheckFullyRendered(s, 'flush-writer-queue-superseded');
      return;
    }
    let batch = s.writer.queue;
    batch = _stripCodexStaleSubmittedPromptRowsFromFrame(s, batch);
    s.writer.queue = '';
    s.writer.scheduled = false;
    if (!batch || !s.term) return;
    const follow = (preserveFollow || !!s.writer.followMode) && _shouldTerminalAutoFollow(s);
    chunkedWrite(s, batch, () => {
      s.writer._queueTruncated = false;
      _installCodexBusyPromptBelowWorkingMask(s, batch);
      _scheduleCodexSubmittedPromptRowReconcileForOutput(s, s._id, batch, 'flush-writer-queue-written');
      if (_isClientCodexSession(s) && _terminalViewportHasCodexBusyStatus(s)) {
        _scheduleCodexSubmittedPromptRowReconcile(s._id, 'flush-writer-queue-busy-viewport', { delayMs: 90 });
      }
      if (follow && s.term) {
        if (!_scheduleCodexNativeComposerMaintenance(s, 'flush-writer-queue')) _maybeEnsureScrolledToBottom(s, 'flush-writer-queue');
      }
      if (_codexNativeComposerLayoutHoldActive(s)) _scheduleCodexNativeComposerMaintenance(s, 'flush-writer-queue-paint');
      else if (_codexNativeComposerQuietActive(s)) _scheduleCodexNativeComposerMaintenance(s, 'flush-writer-queue-paint');
      else if (!_terminalInputDisplayHoldActive(s)) _requestTerminalForcePaint(s);
      else s._terminalForcePaintSuppressedDuringInputAt = Date.now();
      _codexNativeComposerAcknowledgeProviderNavigationOutput(s, batch, 'flush-writer-queue-written');
    }, { source: opts.source || 'flush-writer-queue' });
  });
  return true;
}

function _markTerminalOutputMutation(s, data) {
  if (!s) return 0;
  const now = Date.now();
  s._terminalMutationSeq = Number(s._terminalMutationSeq || 0) + 1;
  _noteSwitchIdentityMutation(s, 'live-output-write');
  s._lastTerminalWriteAt = now;
  if (s._terminalFinalSnapshotProtectedAt) {
    s._terminalFinalSnapshotProtectedClearedAt = now;
    s._terminalFinalSnapshotProtectedAt = 0;
  }
  s._codexTerminalBusyScanCache = null;
  _markTerminalContentChanged(s, 'terminal-output');
  if (s.writer) s.writer._lastTerminalWriteAt = now;
  if (_clientAgentTypeForSession(s) === 'codex' && _isCodexBusyTerminalStatusData(data)) {
    s._lastCodexBusyTerminalWriteAt = now;
    s._lastCodexBusyTerminalWriteSeq = s._terminalMutationSeq;
  }
  return now;
}

// A painted "Terminal restore failed" banner (and the older restore placeholder /
// startup notice) is RETRACTABLE -- the arrival of real content supersedes it. Never on message
// text; onSessionRestoreFailed is the only writer of the banner flag, and
// onSessionRestoreStarted/onSessionRestoreDeferred{starting:true} deliberately leave it set so
// the content producer (not those handlers) owns the retraction.
//
// This half -- clearing the flags and dismissing the cover -- is
// the part that ALSO belongs to the state-sync frame-v2 route (see onStateSyncFrame). A v2 frame
// is a protocol-validated full repaint of the screen, so it must retract WITHOUT any RIS
// injection: the frame's own bytes are the reset. Before this split, the v2 branch retracted
// nothing, so `_restoreFailureBannerActive` stayed true and the NEXT raw byte prepended
// TERMINAL_FULL_RESET over an authoritative screen the server had already painted.
// Returns whether anything was actually retracted.
function _retractRestorePlaceholderForAuthoritativeFrame(s) {
  if (!s) return false;
  if (!s._restorePlaceholderActive && !s._restoreStartupNoticeActive && !s._restoreFailureBannerActive) {
    return false;
  }
  s._restorePlaceholderActive = false;
  s._restoreStartupNoticeActive = false;
  s._restoreFailureBannerActive = false;
  try { _dismissLoadingOverlay(s); } catch {}
  try {
    if (s._blankCheckTimer) {
      clearTimeout(s._blankCheckTimer);
      s._blankCheckTimer = null;
    }
  } catch {}
  return true;
}

// The BYTE path's variant: raw output carries no reset of its own, so a retraction here must
// prepend one or the live bytes append under the stale red lines.
function _maybeRecoverClaudeStaleWidthRender(id, reason) {
  const s = state.sessions.get(id);
  if (!s || !s.term) return false;
  // Width arbitration: a SECONDARY viewer must never drive a redraw-reflow — it
  // would SIGWINCH the SHARED PTY to this viewer's width, corrupting the primary
  // and other secondaries. Secondaries are kept correct by server snapshot push.
  if (s._viewerRole === 'secondary') return false;
  if (_clientAgentTypeForSession(s) !== 'claude') return false;
  if (state.activeTab !== id && !isSessionVisibleInSplit(id)) return false;
  if (s.writer && s.writer._userScrollLocked) return false;
  // While the user is actively typing with focus, do NOT take the snapshot-reconcile
  // path below — rewriting the buffer can fight client-side local echo of the keys
  // just typed. The redraw path is STILL allowed: it only runs when the writer is
  // quiescent (below) and the garble has PERSISTED across two sightings ≥1s apart (so
  // a transient typing frame can't trip it), and a SIGWINCH makes Claude itself
  // repaint the composer — INCLUDING the in-progress draft — so a genuinely stuck band
  // self-heals even mid-typing. Previously a blanket return here left the band
  // uncorrectable for as long as the user kept typing on a stale band: every keystroke
  // re-armed the 1500ms recent-input window.
  const typingWithFocus = (_terminalInputDraftHasContent(s) || _terminalRecentUserInputActive(s)) && _activeTerminalHasFocus(s);
  // Don't fight active streaming — only settle a quiescent frame.
  const pendingWrites = !!(s.writer && (s.writer.scheduled || s.writer._chunking || s.writer.queue));
  if (pendingWrites) return false;
  const now = Date.now();
  // Post-resize one-shot: a genuine fit-the-pane narrowing just cleared+redrew the frame.
  // If it's still garbled (the redraw raced the resize), allow ONE recovery THROUGH the
  // 12s steady-state cooldown so it converges in ~1s instead of waiting it out. Keyed on
  // the resize timestamp so each narrowing gets exactly one bypass; the steady-state
  // cooldown is otherwise untouched (non-resize garble still waits the full 12s).
  const postResizeHeal = s._postResizeHealAt && (now - s._postResizeHealAt) < 2500
    && s._postResizeHealFiredFor !== s._postResizeHealAt;
  if (!postResizeHeal && s._claudeStaleWidthRecoveryAt && now - s._claudeStaleWidthRecoveryAt < CLAUDE_STALE_WIDTH_RECOVERY_COOLDOWN_MS) return false;
  if (postResizeHeal) s._postResizeHealFiredFor = s._postResizeHealAt; // consume the one-shot
  // Viewport garble must PERSIST across two sightings before the destructive redraw
  // (the confirm helper arms/resets the shared timestamp). While armed-but-unconfirmed
  // we return without stamping the cooldown so the next self-check tick can confirm.
  const viewportGarble = _confirmClaudePersistentViewportGarble(s, now);
  const viewportGarbleArmed = !!s._claudeViewportGarbleSince;
  // Cooldown is checked above, so the bounded scrollback scan runs at most once per
  // cooldown window. Only consult it when the viewport is clean (viewport garble takes
  // the redraw path regardless) AND the user isn't mid-keystroke — the reconcile path
  // it feeds rewrites the buffer and can fight local echo.
  const scrollbackGarble = !viewportGarbleArmed && !typingWithFocus && _claudeScrollbackHasStrandedRightFragment(s);
  // THIRD garble source: a confirmed-STABLE authoritative divergence — the clean-but-stale
  // composer/frame the narrow stranded-fragment detectors miss. Scoped to `typingWithFocus`
  // ON PURPOSE: that is EXACTLY the gap _maybeReconcile leaves, because for a Claude session it
  // DEFERS the buffer-rewriting reconcile while the composer is focused+edited (local-echo
  // safety). When the user is NOT editing, _maybeReconcile's normal reconcile and the
  // post-typing input-settle re-check already own the heal — firing here too would double-heal.
  // Within that gap the cure is the same draft-preserving SIGWINCH redraw the viewportGarble
  // branch takes (Claude repaints the composer INCLUDING the draft). The dual-fingerprint
  // stability gate (both unchanged across ~1.8s) rejects active-typing churn and the
  // keystroke→echo roundtrip, so it never flashes on a frame the user is still moving.
  let stableDivergeGarble = false;
  if (_stableDivergeHealEnabled() && typingWithFocus && !viewportGarbleArmed && !scrollbackGarble && typeof window !== 'undefined' && window.TerminalReconciler) {
    let stableClientFp = null;
    try { stableClientFp = window.TerminalReconciler.clientFingerprint(s.term); } catch {}
    // Reuse the exact dims gate _maybeReconcile uses: only compare when the server measured
    // its fingerprint at the client's CURRENT dimensions (else a width mismatch is expected).
    const dimsMatch = s._serverFpCols != null && s._serverFpRows != null
      && s.term.cols === s._serverFpCols && s.term.rows === s._serverFpRows;
    const stableVerdict = window.TerminalReconciler.claudeStableDivergeAction({
      now, clientFp: stableClientFp, serverFp: s._serverFp, dimsMatch,
      prev: s._claudeStableDivergeFp, windowMs: CLAUDE_STABLE_DIVERGE_CONFIRM_MS,
    });
    if (stableVerdict.action === 'clear') s._claudeStableDivergeFp = null;
    else if (stableVerdict.action === 'arm') s._claudeStableDivergeFp = { client: stableClientFp, server: s._serverFp, since: stableVerdict.since };
    // 'wait' keeps the memo as-is; 'fire' acts (memo cleared on convergence in _maybeReconcile).
    stableDivergeGarble = stableVerdict.action === 'fire';
  }
  if (!viewportGarble && !scrollbackGarble && !stableDivergeGarble) return false;
  // Report-only, one row per episode. Neither
  // send's bookkeeping is stamped from here any more -- _claudeStaleWidthRecoveryAt (shared
  // with _postResizeReflowPlan's REAL redraw, runtime-07.js; stamping it here would wrongly
  // cooldown-suppress that real redraw), _reconcileInFlightUntil (nothing is in flight; it
  // blacked out probe recording + settle-recheck re-arming for no reason), and
  // _markClientUiRefreshOutputSuppression (nothing to suppress) are all deleted. The confirm
  // gates above (the actual instrument) are untouched.
  return _reportTerminalRenderDivergence(s, id, 'claude-stale-width', reason, {
    viewportGarble: !!viewportGarble, stableDivergeGarble: !!stableDivergeGarble, scrollbackGarble: !!scrollbackGarble,
  });
}

