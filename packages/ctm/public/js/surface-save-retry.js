'use strict';
// The quiet-retry policy for a
// `session-surface-preference` save. The page calls the module-level request()/onReply(); that
// singleton resolves `send`/`toast`/timers from the page globals. A Node unit test builds its own
// instance through createSurfaceSaveRetry() with injected deps and fake timers.
//
// A refusal is transient when it is `machine_unreachable`, `surface_preference_failed`, or no
//     reply inside the timeout window; every other code is lasting.
// A transient refusal is re-sent quietly, up to three times (2 s, 8 s, 30 s); no toast while a
//     retry is pending.
// A newer toggle for the same session cancels the pending one (last writer wins); a success
//     reply clears it.
// A lasting refusal, or a transient one that exhausts its retries, shows ONE warning toast.

(function initSurfaceSaveRetry(root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) root.CtmSurfaceSaveRetry = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function createSurfaceSaveRetryModule() {
  'use strict';

  // The page globals (`send`, `toast`) live on globalThis; the factory's own scope has no `root`.
  const root = typeof globalThis !== 'undefined' ? globalThis : null;

  // Three retries, at 2 s, 8 s and 30 s. The length is the retry cap.
  const SURFACE_SAVE_RETRY_DELAYS_MS = [2000, 8000, 30000];
  // A reply that never arrives inside this window counts as transient `no_reply`.
  const SURFACE_SAVE_REPLY_TIMEOUT_MS = 10000;
  // The codes a retry can succeed on — never retried is a lasting refusal.
  const SURFACE_SAVE_TRANSIENT_CODES = new Set(['machine_unreachable', 'surface_preference_failed', 'no_reply']);
  // One toast per session, folding repeats (the same key + rate limit the earlier handler used).
  const SURFACE_SAVE_TOAST_TYPE = 'warning';
  const SURFACE_SAVE_TOAST_RATE_LIMIT_MS = 30000;

  // The four known codes get their exact sentence; a lasting code we do not know
  // keeps the generic sentence so the refusal is still surfaced, never dropped.
  function surfaceSaveFailureText(code, message, machineName) {
    if (code === 'unsupported_session_surface') return 'That surface is not available for this session.';
    if (code === 'session_not_found') return 'Term/Conv choice not saved: this session no longer exists.';
    if (code === 'surface_preference_failed') {
      const detail = String(message == null ? '' : message).trim();
      if (!detail) return 'Could not save the session surface.';
      return 'Term/Conv choice not saved: ' + detail + '. Switch again to retry.';
    }
    if (code === 'machine_unreachable' || code === 'no_reply') {
      const name = String(machineName == null ? '' : machineName).trim() || 'its machine';
      return 'Term/Conv choice not saved: ' + name + ' did not answer. This session will open in its '
        + 'previous view next time; switch again once ' + name + ' is back.';
    }
    return 'Could not save the session surface.';
  }

  function createSurfaceSaveRetry(deps) {
    deps = deps && typeof deps === 'object' ? deps : {};
    const send = typeof deps.send === 'function' ? deps.send : function defaultSend(message) {
      if (root && typeof root.send === 'function') root.send(message);
    };
    const showToast = typeof deps.toast === 'function' ? deps.toast : function defaultToast(text, opts) {
      if (root && typeof root.toast === 'function') root.toast(text, opts);
    };
    const setTimer = typeof deps.setTimeout === 'function' ? deps.setTimeout : function defaultSetTimeout(fn, ms) {
      return setTimeout(fn, ms);
    };
    const clearTimer = typeof deps.clearTimeout === 'function' ? deps.clearTimeout : function defaultClearTimeout(handle) {
      clearTimeout(handle);
    };
    const pending = new Map();

    function toastRefusal(id, refusal) {
      showToast(surfaceSaveFailureText(String(refusal.code == null ? '' : refusal.code), refusal.message, refusal.machineName), {
        type: SURFACE_SAVE_TOAST_TYPE,
        key: 'surface-pref:' + id,
        rateLimitMs: SURFACE_SAVE_TOAST_RATE_LIMIT_MS,
      });
    }

    function cancel(entry) {
      if (entry.replyTimer != null) { clearTimer(entry.replyTimer); entry.replyTimer = null; }
      if (entry.retryTimer != null) { clearTimer(entry.retryTimer); entry.retryTimer = null; }
    }

    function deliver(entry) {
      send(entry.message);
      entry.replyTimer = setTimer(function onReplyTimeout() {
        entry.replyTimer = null;
        refuse(entry, { id: entry.id, ok: false, code: 'no_reply' });
      }, SURFACE_SAVE_REPLY_TIMEOUT_MS);
    }

    // Schedule the next quiet re-send, or (when the retries are spent) the one lasting toast.
    function refuse(entry, refusal) {
      const code = String(refusal.code == null ? '' : refusal.code);
      if (SURFACE_SAVE_TRANSIENT_CODES.has(code) && entry.attempt < SURFACE_SAVE_RETRY_DELAYS_MS.length) {
        const delay = SURFACE_SAVE_RETRY_DELAYS_MS[entry.attempt];
        entry.attempt += 1;
        const replyName = String(refusal.machineName == null ? '' : refusal.machineName).trim();
        if (replyName) entry.machineName = replyName;
        entry.retryTimer = setTimer(function onRetryTimer() {
          entry.retryTimer = null;
          if (pending.get(entry.id) !== entry) return; // A newer toggle replaced this entry
          deliver(entry);
        }, delay);
        return 'retrying';
      }
      pending.delete(entry.id);
      toastRefusal(entry.id, { code, message: refusal.message, machineName: entry.machineName });
      return 'toasted';
    }

    // A newer toggle supersedes the pending one — cancel both timers and replace the entry.
    function request(message, machineName) {
      if (!message || message.id == null) return null;
      const id = String(message.id);
      const previous = pending.get(id);
      if (previous) cancel(previous);
      const entry = {
        id,
        message,
        machineName: String(machineName == null ? '' : machineName).trim(),
        attempt: 0,
        replyTimer: null,
        retryTimer: null,
      };
      pending.set(id, entry);
      deliver(entry);
      return entry;
    }

    // A reply for an id with no pending entry (a stale one) is surfaced for its code, never retried.
    function onReply(msg) {
      if (!msg || msg.id == null) return 'ignored';
      const id = String(msg.id);
      const entry = pending.get(id);
      if (!entry) {
        if (msg.ok === false) { toastRefusal(id, msg); return 'toasted'; }
        return 'orphan';
      }
      if (entry.replyTimer != null) { clearTimer(entry.replyTimer); entry.replyTimer = null; }
      // Today's handler treats every reply that is not an explicit `ok:false` as success; keep that
      // (an `ok`-less frame is a success, never a refusal), so only `ok:false` reaches refuse().
      if (msg.ok !== false) { pending.delete(id); return 'success'; }
      return refuse(entry, msg);
    }

    function pendingCount() { return pending.size; }

    return { request, onReply, pendingCount };
  }

  let defaultInstance = null;
  function defaultRetry() {
    if (!defaultInstance) defaultInstance = createSurfaceSaveRetry();
    return defaultInstance;
  }

  return {
    createSurfaceSaveRetry,
    request(message, machineName) { return defaultRetry().request(message, machineName); },
    onReply(msg) { return defaultRetry().onReply(msg); },
    pendingCount() { return defaultRetry().pendingCount(); },
    surfaceSaveFailureText,
    SURFACE_SAVE_RETRY_DELAYS_MS,
    SURFACE_SAVE_REPLY_TIMEOUT_MS,
    SURFACE_SAVE_TRANSIENT_CODES,
  };
});
