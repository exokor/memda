'use strict';

// How long
// a bootstrap wait with nothing in flight may keep narrating before the chip resolves. NN/g: the UI
// must have changed by ~10 s.
const TERMINAL_BOOTSTRAP_CHIP_RESOLVE_MS = 10_000;

// `bootstrapUnavailable` (runtime-20.js _renderResumeChip) is a pure latch on
// _terminalBootstrapPending / _terminalBootstrapRetryable, cleared only by a server reply or by
// leaving the view -- never by a clock. The ladder re-arms only on a state-change trigger it
// may never receive (the session is deferred, the box is simply gone, the wake was refused), and a
// mid-ladder latch (retryCount < budget) never reaches the exhausted chip text either, so such a
// view sat on "⚠ Synchronizing terminal…" indefinitely. This is the resolving state that closes it.
//
// Returns the terminal, reason-bearing text once a latch has outlived the budget with nothing left
// that can clear itself, and '' while the wait is still legitimate. A wait IS still legitimate --
// and keeps narrating exactly as today -- while anything is in flight or scheduled: a request
// awaiting its reply (whose own 12 s attempt deadline bounds it), the next rung of the ladder
// (`_terminalBootstrapRetryTimer`), or a deferred revival's own bounded 60 s wake wait
// (`_terminalBootstrapAwaitingLive`, which names 'restore-timeout' itself). A box the hub already
// knows is restarting and an exhausted budget likewise keep their own existing copy.
//
// Read-only apart from its own module-scoped resolve clock: no timer, no wire, no telemetry, no
// new session field, and the attempt itself is never cleared -- a late server reply still wins. The
// chip's own 1 s ticker (runtime-20.js) re-renders while the latch holds, so the verdict lands a
// tick after the budget. `now` is a parameter only so a test can drive it with no clock. The clock
// is a WeakMap keyed by the session object, not a field on it: nothing else reads it, it dies with
// the session, and it is not a stabilization surface the ownership registry would have to carry.
const _terminalBootstrapChipResolveSince = new WeakMap();

// Follow-up (deferred wake that FAILED): the 60 s awaiting-live wait above is only legitimate
// while the box is genuinely coming back. Once the session's own lifecycle says the wake REVERTED --
// the placeholder is 'deferred'/'parked'/'degraded' again, and the server has stamped its own
// `wakeFailure` verdict -- nothing will ever send the `session-wake-ready` that wait is bound to
// (public/index.html _resolveTerminalBootstrapAwaitingLive), so a wait in that state narrates
// "Synchronizing terminal…" with no bound and never clears. The predicate lives in the chip module
// (terminal-bootstrap-client.js terminalBootstrapWakeReverted) so it is unit-testable on its own;
// this reads it through the same window global terminalBootstrapChipState already comes from. A
// missing module, or a session with no `meta`, keeps today's behavior.
function _terminalBootstrapWakeReverted(s) {
  const api = typeof window !== 'undefined' && window ? window.TerminalBootstrapClient : null;
  return !!(api && typeof api.terminalBootstrapWakeReverted === 'function'
    && api.terminalBootstrapWakeReverted(s && s.meta));
}

function _terminalBootstrapChipResolvedText(s, now) {
  if (!s || typeof s !== 'object') return '';
  const latched = s._terminalBootstrapPending === true || s._terminalBootstrapRetryable === true;
  const inFlight = s._terminalBootstrapPending === true
    || s._terminalBootstrapRetryTimer != null
    || (s._terminalBootstrapAwaitingLive != null && !_terminalBootstrapWakeReverted(s));
  const chipState = typeof window !== 'undefined' && window.TerminalBootstrapClient
    ? window.TerminalBootstrapClient.terminalBootstrapChipState({
      retryable: s._terminalBootstrapRetryable === true,
      retryCount: s._terminalBootstrapRetryCount,
      budget: window.TERMINAL_BOOTSTRAP_RETRY_BUDGET, sessionId: s._id,
    })
    : null;
  if (!latched || inFlight || (chipState && (chipState.restarting || chipState.exhausted))) {
    _terminalBootstrapChipResolveSince.delete(s);
    return '';
  }
  const at = typeof now === 'number' && Number.isFinite(now) ? now : Date.now();
  const since = _terminalBootstrapChipResolveSince.get(s);
  if (!(since > 0)) {
    _terminalBootstrapChipResolveSince.set(s, at);
    return '';
  }
  return at - since >= TERMINAL_BOOTSTRAP_CHIP_RESOLVE_MS ? _terminalBootstrapChipStallText(s) : '';
}

// The resolved chip's copy names the reason, in the app's own existing
// vocabulary, and never invents one. The failure-reason labels (runtime-13.js) are the mapped,
// person-facing tokens the client can prove; a bare socket tells its own story; with neither, the
// chip says only what is true -- there is no route yet, and the manual Retry is the way out.
function _terminalBootstrapChipStallText(s) {
  const reason = String(s?._terminalBootstrapFailureReason || '');
  if (reason === 'restore-deferred' || s?._restoreDeferred === true) return 'Session is parked — press Resume';
  const label = typeof _terminalBootstrapFailureReasonLabel === 'function'
    ? _terminalBootstrapFailureReasonLabel(s) : '';
  // 'restore-starting' is the transitional reason the awaiting-live wait itself is named with; a
  // REVERTED wake leaves it behind, and by then it is no longer true, so never echo the transitional
  // "Restoring…" for it -- fall through to the copy that says what the box actually is (the parked
  // copy above when the session is deferred, else the honest "no route yet, Retry").
  if (label && !(reason === 'restore-starting' && _terminalBootstrapWakeReverted(s))) return label;
  const offline = typeof state !== 'undefined' && state ? state.ws?.readyState !== 1 : false;
  return offline ? 'CTM is unreachable — Retry when it is back' : 'No terminal route yet — Retry';
}

// Ownership: view departure owns only the current-socket, transitional restore-starting wait.
// It does not alter provider/lifecycle truth or ordinary retry failures, and keeps needsAttach
// cold for the normal focused re-entry bootstrap path.
function _retireDepartedTerminalBootstrapAwaitingLive(previousIds, nextIds) {
  const socketGeneration = Number(state._socketGeneration || 0);
  for (const id of previousIds) {
    if (nextIds.has(id)) continue;
    const s = state.sessions.get(id);
    const awaiting = s?._terminalBootstrapAwaitingLive;
    if (!awaiting || Number(awaiting.socketGeneration || 0) !== socketGeneration
        || s._terminalBootstrapFailureReason !== 'restore-starting') continue;
    if (s._terminalBootstrapAwaitingLiveTimer) clearTimeout(s._terminalBootstrapAwaitingLiveTimer);
    s._terminalBootstrapAwaitingLiveTimer = null;
    s._terminalBootstrapAwaitingLive = null;
    if (typeof window !== 'undefined') window._terminalBootstrapClient?.cancel?.(id);
    s._terminalBootstrapRetryable = false;
    s._terminalBootstrapFailureReason = '';
    s.needsAttach = true;
    _renderResumeChip(s);
  }
}

// Ownership: a bootstrap-failed wire reply is handled exactly once after the main inline
// epoch has initialized its lexical client state. A departed view cancels only its current
// request; committed viewers retain the existing restore-starting and retry behavior.
function _handleTerminalBootstrapFailed(msg) {
  const wire = _terminalBootstrapWireFailed(msg);
  const s = wire && state.sessions.get(wire.id);
  if (!wire || !s || s._terminalBootstrapPending !== true) return;
  if (Number(s._terminalBootstrapSocketGeneration || 0) !== Number(state._socketGeneration || 0)) {
    _clearTerminalBootstrapAttempt(s, wire.id, 'socket-mismatch');
    return;
  }
  if (wire.reason === 'restore-starting') {
    // A reply may arrive after this client successfully declared the session out of view. Do not
    // arm a wake wait whose listener has intentionally been removed with that declaration: cancel
    // only this current request and leave the session cold for normal focused re-entry. This is
    // not a liveness claim and does not alter provider/restore status or unrelated retry errors.
    if (!_lastDeclaredView.ids.has(wire.id)) {
      if (Number(s._terminalBootstrapRequestSocketGeneration || 0) !== Number(state._socketGeneration || 0)) return;
      if (s._terminalBootstrapAttemptTimer) clearTimeout(s._terminalBootstrapAttemptTimer);
      s._terminalBootstrapAttemptTimer = null;
      if (typeof window !== 'undefined') window._terminalBootstrapClient?.cancel?.(wire.id);
      s._terminalBootstrapPending = false;
      s._terminalBootstrapRequestSocketGeneration = 0;
      s._terminalBootstrapRequestProcessGeneration = 0;
      s._terminalBootstrapSocketGeneration = 0;
      s._terminalBootstrapBaseSeq = 0;
      s.needsAttach = true;
      return;
    }
    // A session that already has restore-UI state keeps its _restoreUiStartedAt --
    // the setter itself only stamps on the first active transition, so guard here just
    // to make that "first transition only" contract explicit at this call site too.
    _applyServerRestoreStartingPhase(s);
    if (!s._restoreStarting) _setSessionRestoreUiState(s, true, { starting: true });
    _armTerminalBootstrapAwaitingLive(s, wire.id);
    return;
  }
  // The older one-shot gate (`retryCount < 1`) is gone -- _retryTerminalBootstrapAfterAckFailure
  // now owns the whole budget/backoff ladder itself (including its own give-up clear once the
  // budget is spent), so a server terminal-bootstrap-failed retryable=true (e.g. a post-await-ack
  // 'deadline') gets the full 5-attempt budget here too, not one shot.
  if (wire.retryable === true) {
    _retryTerminalBootstrapAfterAckFailure(s, wire, wire.reason);
    return;
  }
  // Non-retryable is the real give-up -- no further automatic retry/re-request follows.
  _clearTerminalBootstrapAttempt(s, wire.id, wire.reason || 'server-failed', { giveUp: true });
  if (wire.reason === 'session-not-live' || wire.reason === 'session-exited' || wire.reason === 'restore-blocked') {
    _getSessionSurfaceRuntime()?.markLive(wire.id, false);
  }
}
