'use strict';

// The defect this module closes. A slow or retryable identity check was reported to the phone as
// `private_scope_changed` ("Private phone data is paused…"), the detail transcript read painted a
// bare red div over the cached rows and NOTHING ever re-read the session. The phone was fine; the
// check was slow.
//
// This module owns the three pieces app.js cannot grow (public/m/app.js is line-frozen):
//   privateVerifyUnavailableError() — the transient OPERATION failure an identity check that
//        got no answer (or a retryable server answer) throws, never `private_scope_changed`.
//   createDetailRetry() — the ONE re-run a transient transcript failure is allowed: on the next
//        scope-ready notify, or after max(retryAfterMs, 2000) ms capped at 30 s, whichever is first,
//        and only while the same session is open. A second transient failure stops retrying.
//   detailNoticeHtml() / prependDetailNotice() — every error the detail view paints over
//        existing rows goes through CTMSessionUnreachable.renderNotice (never a second renderer), and
//        an identity pause gets the "Check again" control and its exact copy.
//
// It is DOM-light glue, loaded the way every /m/ module is (public/m/index.html, public/m/sw.js,
// server/init/12.js's MOBILE asset epoch), and it calls CTMSessionUnreachable at CALL time so a page
// that lacks that global still renders nothing rather than throwing.

(function initMobileTranscriptRetry(root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) root.CTMMobileTranscriptRetry = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function createTranscriptRetryModule() {
  'use strict';

  // The one code an identity VERIFY that did not answer throws while the lease is still current.
  const PRIVATE_VERIFY_UNAVAILABLE_CODE = 'private_verify_unavailable';
  const PRIVATE_VERIFY_UNAVAILABLE_MESSAGE = 'Checking this phone with CTM…';

  // The exact copy and control a genuine identity pause shows in the detail view.
  const IDENTITY_PAUSED_COPY = "CTM couldn't confirm this phone, so private data is paused. Tap Check again.";
  const IDENTITY_PAUSED_LABEL = 'Check again';
  const IDENTITY_PAUSED_ATTRIBUTE = 'data-private-scope-retry';

  // The codes that mean "the lease this read was issued under is no longer current, or a read
  // proved a different principal/instance" — the only errors that render the identity notice.
  const IDENTITY_PAUSED_CODES = new Set([
    'private_scope_changed',
    'instance_changed',
    'identity_mismatch',
    'private_scope_identity_unavailable',
    'private_scope_principal_unavailable',
  ]);

  // Bounds for the single re-run.
  const RETRY_MIN_MS = 2000;
  const RETRY_MAX_MS = 30000;
  const MAX_TIMER_MS = 2 ** 31 - 1;

  function privateVerifyUnavailableError() {
    return Object.assign(new Error(PRIVATE_VERIFY_UNAVAILABLE_MESSAGE), {
      code: PRIVATE_VERIFY_UNAVAILABLE_CODE,
      status: 0,
      transientAuth: true,
      retryable: true,
    });
  }

  function errorCode(err) {
    return String((err && (err.code || err.auth_error)) || '').trim();
  }

  /** True for an error that means the phone/identity genuinely moved, never a transient miss. */
  function isIdentityPausedError(err) {
    return IDENTITY_PAUSED_CODES.has(errorCode(err));
  }

  /** The re-run delay: the server's Retry-After when it named one, else 2 s, never over 30 s. */
  function retryDelayMs(err) {
    const raw = Number(err && err.retryAfterMs);
    const value = Number.isFinite(raw) && raw > 0 ? raw : RETRY_MIN_MS;
    return Math.min(RETRY_MAX_MS, Math.max(RETRY_MIN_MS, value));
  }

  /**
   * The detail notice's HTML, or '' when CTMSessionUnreachable is not on this page. An identity
   * pause gets the identity copy + its own control; every other error keeps its own message and the
   * existing `data-detail-retry-messages` Retry.
   */
  function detailNoticeHtml(err, esc) {
    const unreachable = typeof globalThis !== 'undefined' ? globalThis.CTMSessionUnreachable : null;
    if (!unreachable || typeof unreachable.renderNotice !== 'function') return '';
    const identityPaused = isIdentityPausedError(err);
    const timedOut = !!err && (err.name === 'AbortError' || err.name === 'TimeoutError');
    const message = timedOut ? 'Conversation loading timed out.'
      : identityPaused ? IDENTITY_PAUSED_COPY
        : (err && err.message) || 'Could not load conversation.';
    return unreachable.renderNotice({
      refusal: typeof unreachable.noticeOf === 'function' ? unreachable.noticeOf(err) : null,
      error: message,
      action: identityPaused ? { attribute: IDENTITY_PAUSED_ATTRIBUTE, label: IDENTITY_PAUSED_LABEL } : null,
      // The dismiss key: keyed on the pause kind, under the detail notice's own id.
      dismissId: 'detail-notice',
      dismissKey: identityPaused ? 'private_scope_changed' : String((err && (err.code || err.name)) || 'error'),
      esc,
    });
  }

  /**
   * Over existing rows: exactly ONE notice in the box. A repeat failure removes the previous
   * notice first, so a retry can never stack banners. Returns true when a notice was inserted.
   */
  function prependDetailNotice(box, err, esc) {
    if (!box || typeof box.insertAdjacentHTML !== 'function') return false;
    const html = detailNoticeHtml(err, esc);
    if (!html) return false;
    if (typeof box.querySelectorAll === 'function') {
      for (const stale of box.querySelectorAll('[data-detail-notice]')) stale.remove();
    }
    box.insertAdjacentHTML('afterbegin', html);
    if (box.firstElementChild && box.firstElementChild.dataset) box.firstElementChild.dataset.detailNotice = '1';
    return true;
  }

  // The blocked-page verdicts that are NOT a genuine pause — the phone is merely waiting
  // for a machine that is coming back (`restarting`) or for the network (`unreachable`), and the
  // 'Retrying' flavour of `paused` is the same wait. Everything else (identity_changed, signed_out,
  // not_paired, locked, an unnamed `paused`) needs the owner's one tap.
  const TRANSIENT_PAUSE_KINDS = new Set(['restarting', 'unreachable', 'relay_refused']); // relay_refused: the relay edge refused this phone; it clears by itself, so keep retrying

  /** True when a blocked-page verdict means "the owner must act", never "wait a moment". */
  function isGenuinePauseVerdict(verdict) {
    if (!verdict || typeof verdict !== 'object') return false;
    const kind = String(verdict.kind || '');
    if (!kind || TRANSIENT_PAUSE_KINDS.has(kind)) return false;
    if (kind === 'paused') return String(verdict.chip || '') !== 'Retrying';
    return true;
  }

  /** The notice this module owns in a box: the one `prependDetailNotice` marks. */
  function clearDetailNotice(box) {
    if (!box || typeof box.querySelectorAll !== 'function') return false;
    let removed = false;
    for (const stale of box.querySelectorAll('[data-detail-notice]')) { stale.remove(); removed = true; }
    return removed;
  }

  /**
   * The detail view's own pause notice.
   *
   * A genuine pause (the lease really retired, or the identity moved) tears the private surfaces down
   * and `loadMessagesOnce`'s catch returns before it can paint anything, so the open detail view used to
   * keep its rows and say nothing. `sync()` is called from the one place the scope's readiness is
   * rendered: while the detail view is open and the verdict needs the owner, it puts ONE identity notice at
   * the top of the timeline (with the `data-private-scope-retry` "Check again" control the existing
   * handler already answers); when the pause ends it removes that notice and asks for the transcript
   * re-read. It never stacks a second notice and never removes one it did not add.
   *
   * @param {{ getBox?: () => any, esc?: Function, isDetailOpen?: () => boolean, getVerdict?: () => any,
   *           rerun?: () => unknown }} options
   */
  function createDetailPauseSync(options = {}) {
    const esc = typeof options.esc === 'function' ? options.esc : null;
    const getBox = typeof options.getBox === 'function' ? options.getBox : () => null;
    const isDetailOpen = typeof options.isDetailOpen === 'function' ? options.isDetailOpen : () => false;
    const getVerdict = typeof options.getVerdict === 'function' ? options.getVerdict : () => null;
    const rerun = typeof options.rerun === 'function' ? options.rerun : () => {};
    let showing = false;
    function sync() {
      const box = isDetailOpen() ? getBox() : null;
      if (!box || typeof box.insertAdjacentHTML !== 'function') { if (!isDetailOpen()) showing = false; return false; }
      if (isGenuinePauseVerdict(getVerdict())) {
        if (showing && box.querySelector('[data-detail-notice]')) return true; // already up: never a duplicate
        showing = prependDetailNotice(box, { code: 'private_scope_changed' }, esc);
        return showing;
      }
      if (!showing) return false;
      showing = false;
      clearDetailNotice(box);
      try { rerun(); } catch { /* expected: the recovery re-read is fire-and-forget; its own read path owns the outcome */ }
      return false;
    }
    return { sync, isShowing: () => showing };
  }

  /**
   * The ONE re-run a failed detail read may register.
   *
   * `noteFailure(sessionId, err)` records the failure and answers:
   *   'retry'  — the first transient failure for this session: one re-run is now armed;
   *   'notice' — a non-transient failure, a second transient failure, or a closed session: render the
   *              notice, never a third read.
   * A later `wake()` (the scope's own ready notify) runs the pending re-run at once; the armed timer
   * is the bound. Either path fires at most once per armed failure.
   *
   * @param {{ run?: (info: {sessionId: string}) => unknown, isSessionOpen?: (sessionId: string) => boolean,
   *           isTransient?: (err: unknown) => boolean, setTimeout?: Function, clearTimeout?: Function }} options
   */
  function createDetailRetry(options = {}) {
    const scheduleTimer = typeof options.setTimeout === 'function' ? options.setTimeout : setTimeout;
    const cancelTimer = typeof options.clearTimeout === 'function' ? options.clearTimeout : clearTimeout;
    const run = typeof options.run === 'function' ? options.run : () => {};
    const isSessionOpen = typeof options.isSessionOpen === 'function' ? options.isSessionOpen : () => true;
    const isTransient = typeof options.isTransient === 'function' ? options.isTransient : () => false;
    let pending = null;
    const failures = new Map();

    function cancel() {
      if (pending && pending.timer != null) cancelTimer(pending.timer);
      pending = null;
    }
    function clear(sessionId) {
      if (sessionId === undefined) failures.clear();
      else failures.delete(sessionId);
    }
    function fire(sessionId) {
      if (!isSessionOpen(sessionId)) { failures.delete(sessionId); return false; }
      try { run({ sessionId }); } catch { /* expected: the re-run is fire-and-forget; its own read path owns the outcome and the notice */ }
      return true;
    }
    function noteFailure(sessionId, err) {
      const count = (failures.get(sessionId) || 0) + 1;
      cancel();
      if (!isTransient(err) || count > 1 || !isSessionOpen(sessionId)) {
        // A non-transient failure, a second transient failure, or a session the owner already left:
        // no re-run is armed, and the next fresh failure for this session may retry again.
        failures.delete(sessionId);
        return 'notice';
      }
      failures.set(sessionId, count);
      const record = { sessionId, timer: null };
      pending = record;
      record.timer = scheduleTimer(() => {
        if (pending !== record) return;
        pending = null;
        fire(sessionId);
      }, Math.min(MAX_TIMER_MS, retryDelayMs(err)));
      return 'retry';
    }
    function wake(sessionId) {
      const record = pending;
      if (!record) return false;
      if (sessionId !== undefined && record.sessionId !== sessionId) return false;
      cancel();
      return fire(record.sessionId);
    }
    return {
      noteFailure,
      wake,
      cancel,
      clear,
      isPending: () => !!pending,
      pendingSessionId: () => (pending ? pending.sessionId : null),
    };
  }

  return {
    PRIVATE_VERIFY_UNAVAILABLE_CODE,
    PRIVATE_VERIFY_UNAVAILABLE_MESSAGE,
    IDENTITY_PAUSED_COPY,
    IDENTITY_PAUSED_LABEL,
    IDENTITY_PAUSED_ATTRIBUTE,
    IDENTITY_PAUSED_CODES,
    RETRY_MIN_MS,
    RETRY_MAX_MS,
    privateVerifyUnavailableError,
    isIdentityPausedError,
    retryDelayMs,
    detailNoticeHtml,
    prependDetailNotice,
    createDetailRetry,
    TRANSIENT_PAUSE_KINDS,
    isGenuinePauseVerdict,
    clearDetailNotice,
    createDetailPauseSync,
  };
});
