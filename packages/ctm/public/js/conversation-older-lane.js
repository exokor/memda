(function (root, factory) {
  const loading = root?.CTMConversationLoading
    || (typeof module === 'object' && module.exports ? require('./conversation-loading-state') : null);
  const api = factory(loading);
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) root.CTMConversationOlderLane = api;
})(typeof window !== 'undefined' ? window : globalThis, function (loading) {
  'use strict';

  // Older-history lane.
  //
  //   createOlderHistoryLane({ sessionId, controller, chrome, sentinel, placeholder, root, ... }) → {
  //     state: 'idle' | 'loading' | 'failed' | 'end',
  //     request(): Promise<{applied:true} | {end:true} | {failed:true, reason, retryable, retryAfterMs}>,
  //     retry(), recheck(), snapshot(), dispose(),
  //   }
  //
  // The lane is never silent. Every outcome of a page request is one of applied / end / failed;
  // a failure shows the retry row in the chrome and (unless the reason is not retryable)
  // auto-retries on the shared prime ladder with no give-up. The only dedupe is "a request for
  // this cursor is already in flight": there is no last-requested-cursor memory, so a rejected
  // page can always be asked for again. The sentinel intersection is RETAINED, and recheck()
  // consumes it after every applied page, so a page too small to push the sentinel out of the
  // runway immediately asks for the next one.
  //
  // The sentinel/placeholder nodes are created by the caller (stream-view.js) as the first two
  // children of `.conversation-turn-list`; the chrome (a sibling ABOVE the scroller) hosts
  // the retry row.

  const REQUEST_TIMEOUT_MS = 20000;
  // The single runway constant: start loading when the sentinel is 600 px above the viewport.
  const ROOT_MARGIN = '600px 0px 0px 0px';
  const FAILURE_MESSAGE = 'Older history could not be loaded — Retry';
  const NEWER_FAILURE_MESSAGE = 'Newer history could not be loaded — Retry';
  const NEWER_ROOT_MARGIN = '0px 0px 1200px 0px';
  const DEFAULT_TRANSIENT_RETRY_MS = 750;

  function bannerClass(direction) {
    return direction === 'newer' ? 'conversation-newer-failed-banner' : 'conversation-older-failed-banner';
  }

  function defaultRenderBanner(chrome, { message, onRetry, direction }) {
    if (!chrome || typeof document === 'undefined') return;
    const cls = bannerClass(direction);
    let banner = typeof chrome.querySelector === 'function'
      ? chrome.querySelector(`.${cls}`)
      : null;
    if (!banner) {
      banner = document.createElement('div');
      banner.className = cls;
      chrome.appendChild(banner);
    }
    banner.textContent = '';
    const text = document.createElement('span');
    text.className = 'conversation-older-failed-message';
    text.textContent = message;
    const retryButton = document.createElement('button');
    retryButton.type = 'button';
    retryButton.className = 'conversation-older-failed-retry';
    retryButton.textContent = 'Retry';
    retryButton.addEventListener('click', () => onRetry?.());
    banner.appendChild(text);
    banner.appendChild(retryButton);
    banner.hidden = false;
  }

  // Hiding is not enough: `.conversation-chrome:empty { display: none }` only applies when the
  // chrome has NO children, so a merely-hidden banner leaves a permanent strip above the scroller.
  function defaultClearBanner(chrome, direction) {
    if (!chrome || typeof chrome.querySelector !== 'function') return;
    const banner = chrome.querySelector(`.${bannerClass(direction)}`);
    if (!banner) return;
    if (typeof banner.remove === 'function') banner.remove();
    else if (typeof chrome.removeChild === 'function') chrome.removeChild(banner);
  }

  function failed(reason, retryable = true, retryAfterMs = 0) {
    return { failed: true, reason: String(reason || 'error'), retryable: retryable !== false,
      retryAfterMs: Math.max(0, Number(retryAfterMs) || 0) };
  }

  // A thrown/rejected page load (transport) -> a typed failure.
  function classifyError(error) {
    const code = String(error?.code || '');
    const statusCode = Number(error?.status ?? error?.statusCode);
    if (error?.name === 'AbortError' || code === 'CTM_ABORTED') return failed('aborted', true, 0);
    if (code === 'CTM_CONVERSATION_STALE_CURSOR' || statusCode === 409) return failed('range-invalidated', false, 0);
    if (statusCode === 503 || code === 'CTM_CONVERSATION_DEFERRED' || code === 'CTM_CONVERSATION_HISTORY_DEFERRED') {
      const ms = Number(error?.retryAfterMs);
      return failed('transient', true, Number.isFinite(ms) ? ms : DEFAULT_TRANSIENT_RETRY_MS);
    }
    if (error?.timeout === true || code === 'CTM_TIMEOUT' || code === 'CTM_CONVERSATION_HISTORY_TIMEOUT') {
      return failed('timeout', true, 0);
    }
    return failed('error', true, 0);
  }

  // The loader's typed result -> exactly one of applied / end / failed. Anything else (a bare
  // `false`, an untyped rejection) is a failure, never a silent idle.
  function normalizeResult(result) {
    if (result && result.applied === true) return { applied: true };
    if (result && result.end === true) return { end: true };
    if (result && result.failed === true) {
      return failed(result.reason, result.retryable, result.retryAfterMs);
    }
    return failed('unknown-result', true, 0);
  }

  function createOlderHistoryLane(options = {}) {
    const sessionId = String(options.sessionId || '').trim();
    const controller = options.controller || null;
    const chrome = options.chrome || null;
    const sentinel = options.sentinel || null;
    const placeholder = options.placeholder || null;
    // The SAME machinery serves both edges: only the cursor, the "more?" verdict, the sentinel
    // geometry and the copy differ.
    const direction = options.direction === 'newer' ? 'newer' : 'older';
    const newer = direction === 'newer';
    const rootMargin = options.rootMargin || (newer ? NEWER_ROOT_MARGIN : ROOT_MARGIN);
    const failureMessage = newer ? NEWER_FAILURE_MESSAGE : FAILURE_MESSAGE;
    const edgeCursor = () => {
      const read = newer ? controller?.newestCursor : controller?.oldestCursor;
      return typeof read === 'function' ? read.call(controller) : null;
    };
    const hasMore = () => {
      const read = newer ? controller?.hasNewer : controller?.hasOlder;
      return typeof read !== 'function' || read.call(controller);
    };
    const setTimer = typeof options.setTimer === 'function'
      ? options.setTimer
      : (typeof setTimeout === 'function' ? setTimeout : null);
    const clearTimer = typeof options.clearTimer === 'function'
      ? options.clearTimer
      : (typeof clearTimeout === 'function' ? clearTimeout : null);
    const createIntersectionObserver = typeof options.createIntersectionObserver === 'function'
      ? options.createIntersectionObserver
      : (typeof IntersectionObserver === 'function'
        ? (callback, observerOptions) => new IntersectionObserver(callback, observerOptions)
        : null);
    const renderBanner = typeof options.renderBanner === 'function' ? options.renderBanner : defaultRenderBanner;
    const clearBanner = typeof options.clearBanner === 'function' ? options.clearBanner : defaultClearBanner;
    const onStateChange = typeof options.onStateChange === 'function' ? options.onStateChange : null;

    let state = 'idle';
    let reason = null;
    let cursor = null;
    let runId = 0;
    let inflight = null;
    let attempt = 0;
    let disposed = false;
    let observer = null;
    let autoRetryTimer = null;
    // The last observed sentinel intersection. It is RETAINED (never burned by a request) and
    // consumed by recheck(); geometry, when measurable, is the authority over a stale `true`.
    let lastIntersecting = false;
    // A paused lane (surface hidden / suspended / tab closed) neither retries nor requests.
    let paused = false;

    function announce() {
      onStateChange?.({ status: state, state, cursor, reason, attempt });
    }

    function setState(next, nextReason = null) {
      state = next;
      reason = nextReason;
      if (placeholder) placeholder.hidden = next !== 'loading';
      if (next !== 'failed') clearBanner(chrome, direction);
      announce();
    }

    function disarmAutoRetry() {
      if (autoRetryTimer != null && clearTimer) clearTimer(autoRetryTimer);
      autoRetryTimer = null;
    }

    function withTimeout(promise) {
      if (!setTimer) return promise;
      let handle = null;
      const timeoutPromise = new Promise((_, reject) => {
        handle = setTimer(() => {
          const timeoutError = new Error('conversation older-page request timed out');
          timeoutError.timeout = true;
          reject(timeoutError);
        }, REQUEST_TIMEOUT_MS);
      });
      const settle = () => { if (handle != null && clearTimer) clearTimer(handle); };
      return Promise.race([promise, timeoutPromise]).then(
        (value) => { settle(); return value; },
        (error) => { settle(); throw error; },
      );
    }

    function setFailed(result) {
      setState('failed', result.reason);
      renderBanner(chrome, { message: failureMessage, direction, onRetry: () => { void retry(); } });
      if (result.retryable && setTimer && !paused) {
        const delay = loading.retryLadderDelay(attempt, result.retryAfterMs);
        attempt += 1;
        disarmAutoRetry();
        autoRetryTimer = setTimer(() => {
          autoRetryTimer = null;
          if (disposed || paused || state !== 'failed') return;
          void retry();
        }, delay);
        autoRetryTimer?.unref?.();
      }
    }

    function settle(result) {
      if (result.applied) {
        attempt = 0;
        setState(hasMore() ? 'idle' : 'end');
        recheck();
        return result;
      }
      if (result.end) {
        attempt = 0;
        setState('end');
        return result;
      }
      // Aborted (surface hidden / superseded): not a failure the reader should see. Return to
      // idle with the intersection retained; recheck() on resume issues the request again.
      if (result.reason === 'aborted') {
        setState('idle');
        return result;
      }
      setFailed(result);
      return result;
    }

    function run(nextCursor, runOptions = {}) {
      disarmAutoRetry();
      runId += 1;
      const myRun = runId;
      cursor = nextCursor;
      setState('loading');
      let taskPromise;
      try {
        taskPromise = Promise.resolve(controller.requestPage(direction, {
          cursor: nextCursor,
          direction,
          // A timed-out page is still parked in the controller's lane for this cursor; a retry
          // after a timeout must displace it or it is deduped straight back onto the hung request.
          ...(runOptions.replace ? { replace: true } : {}),
        }));
      } catch (syncError) {
        taskPromise = Promise.reject(syncError);
      }
      const promise = withTimeout(taskPromise)
        .then(normalizeResult, classifyError)
        .then((result) => {
          if (disposed || myRun !== runId) return result;
          return settle(result);
        });
      inflight = { cursor: nextCursor, promise };
      promise.then(() => { if (inflight && inflight.promise === promise) inflight = null; });
      return promise;
    }

    function request(requestOptions = {}) {
      if (disposed) return Promise.resolve(failed('disposed', false, 0));
      if (!controller || typeof controller.requestPage !== 'function') return Promise.resolve(failed('no-controller', false, 0));
      const nextCursor = edgeCursor();
      if (inflight && inflight.cursor === nextCursor) return inflight.promise;
      if (paused) return Promise.resolve({ applied: false, skipped: 'paused' });
      if (!hasMore()) {
        if (state !== 'end') setState('end');
        return Promise.resolve({ end: true });
      }
      if (state === 'end') setState('idle');
      // No resident turn to page from yet: the prime has not landed. Its own applied page
      // calls recheck(), so there is nothing to ask for and nothing to show.
      if (!nextCursor) return Promise.resolve({ applied: false, skipped: 'no-cursor' });
      return run(nextCursor, requestOptions);
    }

    function retry() {
      if (disposed || state !== 'failed') return Promise.resolve({ applied: false, skipped: 'not-failed' });
      disarmAutoRetry();
      return request({ replace: reason === 'timeout' });
    }

    // The top component of the observer's rootMargin, in px: the runway an on-demand geometry
    // check asks about, exactly as the observer does.
    function rootMarginTopPx() {
      const parsed = Number.parseFloat(String(rootMargin).trim().split(/\s+/)[0] || '0px');
      return Number.isFinite(parsed) ? parsed : 0;
    }

    function rootMarginBottomPx() {
      const parsed = Number.parseFloat(String(rootMargin).trim().split(/\s+/)[2] || '0px');
      return Number.isFinite(parsed) ? parsed : 0;
    }

    // true/false when the sentinel's CURRENT position can be measured, null when there is no
    // layout (unit-test fakes): then the recorded observer state is trusted.
    function measureSentinelWithinRootMargin() {
      if (typeof sentinel?.getBoundingClientRect !== 'function') return null;
      const rootEl = options.root || null;
      if (rootEl && typeof rootEl.getBoundingClientRect !== 'function') return null;
      const rect = sentinel.getBoundingClientRect();
      const bounds = rootEl
        ? rootEl.getBoundingClientRect()
        : { top: 0, bottom: typeof window !== 'undefined' ? window.innerHeight : 0 };
      if (!rect || !bounds) return null;
      if (newer) return rect.top <= bounds.bottom + rootMarginBottomPx() && rect.bottom >= bounds.top;
      return rect.bottom >= bounds.top - rootMarginTopPx() && rect.top <= bounds.bottom;
    }

    // True once the observer has reported at least once (only then is the live geometry authoritative).
    let observed = false;
    // Called by the projection after EVERY applied page and when the surface is shown again.
    // Consumes the retained intersection: a sentinel still inside the runway asks for the next page.
    function recheck() {
      if (disposed || paused || state === 'loading' || state === 'failed') return;
      // The live geometry outranks the recorded flag when it can be measured: the observer only
      // reports TRANSITIONS, so a sentinel that entered the runway while the prime was still landing
      // (and was then judged out of it) would otherwise never be asked about again.
      const within = observed ? measureSentinelWithinRootMargin() : null;
      lastIntersecting = within === null ? lastIntersecting : within;
      if (!lastIntersecting) return;
      void request();
    }

    function handleIntersection(entries) {
      if (disposed) return;
      observed = true;
      lastIntersecting = (entries || []).some(entry => entry?.isIntersecting);
      if (lastIntersecting) recheck();
    }

    if (sentinel && createIntersectionObserver) {
      observer = createIntersectionObserver(handleIntersection, {
        root: options.root || null,
        rootMargin,
        threshold: 0,
      });
      observer.observe?.(sentinel);
    }

    // Hidden / suspended surface: stop the retry ladder (the failed banner stays; nothing polls).
    function pause() {
      if (disposed || paused) return;
      paused = true;
      disarmAutoRetry();
    }

    // Shown again: a failed lane retries now, anything else re-consumes the retained intersection.
    function resume() {
      if (disposed || !paused) return;
      paused = false;
      if (state === 'failed') void retry();
      else recheck();
    }

    function dispose() {
      if (disposed) return;
      disposed = true;
      disarmAutoRetry();
      observer?.disconnect?.();
      observer = null;
    }

    return {
      sessionId,
      get state() { return state; },
      snapshot: () => ({ status: state, state, cursor, reason, attempt }),
      direction,
      get paused() { return paused; },
      request,
      retry,
      recheck,
      pause,
      resume,
      dispose,
    };
  }

  return { createOlderHistoryLane, FAILURE_MESSAGE, NEWER_FAILURE_MESSAGE, ROOT_MARGIN, NEWER_ROOT_MARGIN };
});
