'use strict';
//@provides: CTMOwnerPresenceBeat
//
// The client half of
// owner presence — a low-rate "I am here" beat so the machine the owner is actually typing on can say
// so. It sends ONE frame, `{type:'presence-beat', reason, at}`:
//
//   * `input`   — a trusted pointerdown/keydown/input, throttled to one beat per 15 s (the model's
//                 INPUT_BUCKET_MS). Skipped while the page is hidden, so a background tab never
//                 claims the owner.
//   * `visible` / `hidden` — a `visibilitychange`, sent immediately (an edge, not a rate), and again
//                 on `pageshow` / `online` / a reconnected socket: a page that just came back must
//                 re-declare what it looks like, because the server's surface may have aged out.
//
// The server STAMPS receipt time and ignores `at` for ordering, so a client clock can never
// reorder a surface. Presence is advisory: nothing here blocks, retries or delays anything, and a
// missing sender is a silent no-op (which is why loading this on a page with no socket is harmless).
//
// The guard shape (isTrusted-only, hidden-skipping, throttled) is the one
// public/js/desktop-auth-bootstrap.js already uses for its activity ping.

(function () {
  if (typeof window === 'undefined' || typeof document === 'undefined') return;

  var BEAT_THROTTLE_MS = 15000;
  var ACTIVITY_EVENTS = ['pointerdown', 'keydown', 'input'];
  var installed = false;
  var lastSentAt = 0;
  var lastSocket = null;
  var activityHandler = null;

  // The live desktop socket, if this page has one. The app builds a NEW WebSocket on every reconnect
  // (`state.ws = ws` in public/index.html's connect()), so an identity comparison notices the swap
  // with no polling timer — which is what a "the server may have forgotten me" beat needs.
  function currentSocket() {
    var desktopState = window._ctmState;
    if (desktopState && desktopState.ws) return desktopState.ws;
    return window._ws || null;
  }

  function reportFailure(error) {
    if (window.ClientErrors && typeof window.ClientErrors.report === 'function') {
      window.ClientErrors.report('owner-presence-beat', error);
    }
  }

  // The app's EXISTING ws send path, discovered per send so a socket that connects later still
  // carries the beat. Desktop exposes a hoisted `send()` and its state object; the phone page
  // exposes its own sender. A page with none of them simply reports nothing.
  function resolveSender() {
    if (typeof window.send === 'function') {
      return function (frame) { window.send(frame); };
    }
    var desktopState = window._ctmState;
    if (desktopState && desktopState.ws && desktopState.ws.readyState === 1) {
      return function (frame) { desktopState.ws.send(JSON.stringify(frame)); };
    }
    var mobile = window.__CTM_MOBILE_TEST__;
    if (mobile && typeof mobile.sendWs === 'function') {
      return function (frame) {
        Promise.resolve(mobile.sendWs(frame)).catch(function (error) { reportFailure(error); });
      };
    }
    return null;
  }

  function pageHidden() {
    return document.visibilityState === 'hidden' || document.hidden === true;
  }

  function emit(reason) {
    var sender = resolveSender();
    if (!sender) return;
    try {
      sender({ type: 'presence-beat', reason: reason, at: Date.now() });
    } catch (error) {
      reportFailure(error);
    }
  }

  function beat(reason, force) {
    if (reason === 'input' && pageHidden()) return;
    var elapsed = Date.now() - lastSentAt; // measured BEFORE checkReconnect may spend the window
    checkReconnect();
    // Leading edge only: the first trusted event of a window is reported, the rest of the window is
    // dropped. There is deliberately NO trailing timer — a suppressed keystroke is at most one window
    // (15 s) older than reality in the model, which is far inside ACTIVE_MS, and a client-side timer
    // would be an unregistered recovery-timer surface for no benefit.
    if (!force && elapsed < BEAT_THROTTLE_MS) return;
    lastSentAt = Date.now();
    emit(reason);
  }

  /** One unthrottled visibility beat describing the page as it is right now. */
  function reassertVisibility() {
    lastSentAt = Date.now();
    emit(pageHidden() ? 'hidden' : 'visible');
  }

  // A replaced socket means this page reconnected and the server may have applied GRACE_MS since the
  // last beat, so re-declare visibility. Runs on every beat (cheap identity compare) and on
  // pageshow/online — never on a timer.
  function checkReconnect() {
    var socket = currentSocket();
    if (!socket || socket === lastSocket) return false;
    var first = lastSocket === null;
    lastSocket = socket;
    if (!first) reassertVisibility();
    return !first;
  }

  function onActivity(event) {
    // isTrusted only: a synthetic event is never owner input, and a hidden page never counts.
    if (!event || event.isTrusted !== true) return;
    beat('input', false);
  }

  function onVisibilityChange() {
    beat(pageHidden() ? 'hidden' : 'visible', true);
  }

  /** pageshow (a restored/BFCache page) and online (network recovery) both mean "re-declare me". */
  function onLifecycle() {
    lastSocket = currentSocket();
    reassertVisibility();
  }

  function install(send) {
    if (installed) return false;
    installed = true;
    if (typeof send === 'function') {
      window.CTMOwnerPresenceBeat.send = send;
    }
    activityHandler = onActivity;
    for (var i = 0; i < ACTIVITY_EVENTS.length; i += 1) {
      document.addEventListener(ACTIVITY_EVENTS[i], activityHandler, { passive: true });
    }
    document.addEventListener('visibilitychange', onVisibilityChange);
    window.addEventListener('pageshow', onLifecycle);
    window.addEventListener('online', onLifecycle);
    // One immediate beat so this surface's visibility is known without waiting for an edge.
    beat(pageHidden() ? 'hidden' : 'visible', true);
    lastSocket = currentSocket();
    return true;
  }

  function uninstall() {
    if (!installed) return false;
    installed = false;
    if (activityHandler) {
      for (var i = 0; i < ACTIVITY_EVENTS.length; i += 1) {
        document.removeEventListener(ACTIVITY_EVENTS[i], activityHandler);
      }
    }
    document.removeEventListener('visibilitychange', onVisibilityChange);
    window.removeEventListener('pageshow', onLifecycle);
    window.removeEventListener('online', onLifecycle);
    activityHandler = null;
    lastSocket = null;
    return true;
  }

  window.CTMOwnerPresenceBeat = {
    install: install,
    uninstall: uninstall,
    beat: beat,
    resolveSender: resolveSender,
    currentSocket: currentSocket,
    BEAT_THROTTLE_MS: BEAT_THROTTLE_MS,
  };

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', function () { install(); });
  } else {
    install();
  }
}());
