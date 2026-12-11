'use strict';

// The daemon-side half of the coordinated owner shutdown.
//
// A forked Brain owner receives SIGTERM/SIGINT directly whenever the supervisor
// stops the daemon (`kill <pgid>` reaches every process in the group). It must
// NOT act on that signal itself — the parent is still draining and still needs
// the owner for writes — so the worker forwards ONE bounded
// `{ type: 'shutdown-request', signal }` frame and the daemon runs its existing
// shutdown path.
//
// This module is the tiny deferred dispatcher that frame lands in. It exists
// because the owner client is CONSTRUCTED long before agent.js defines its
// `shutdown` function (the client must be ready before the first journal write),
// so the callback the client holds cannot close over the handler yet: it routes
// into this dispatcher and `install()` replays a request that arrived during
// boot. Coalescing is one-shot — a second signal never produces a second
// delivery — and only the two literal signal names are accepted, so no
// arbitrary string can be turned into a shutdown authority.
//
// The dispatcher must also CONTAIN the handler it calls: the daemon's shutdown is
// async, and a rejection escaping a bare `handler(signal)` would surface as an
// unhandled rejection on the owner-client IPC message pump. Delivery therefore
// goes through the SAME `createOwnerShutdownHandler` policy the client-side
// receiver uses — sync throw and async rejection both report one fixed line and
// close the real owner client once — rather than a second containment rule.

const SHUTDOWN_SIGNAL_NAMES = Object.freeze(['SIGTERM', 'SIGINT']);
const SHUTDOWN_SIGNALS = new Set(SHUTDOWN_SIGNAL_NAMES);

/** Accepts only the two literal process signals the owner forwards; else null. */
function normalizeShutdownSignal(signal) {
  return typeof signal === 'string' && SHUTDOWN_SIGNALS.has(signal) ? signal : null;
}

/**
 * One-shot deferred dispatcher: `dispatch(signal)` delivers to the installed
 * handler, or holds the FIRST accepted signal until `install(handler)` runs.
 * Delivery is contained (see the header): a handler that throws synchronously or
 * returns a REJECTING promise closes `closeOwnerClient` once and is otherwise
 * swallowed. No timers, no retries, no queue beyond that one held signal.
 *
 * @param {{closeOwnerClient?: () => unknown, logger?: object}} [options]
 */
function createShutdownRequestDispatcher({ closeOwnerClient, logger = console } = {}) {
  let held = null;
  let delivered = false;
  // The installed handler is reached THROUGH the shared containment policy, so
  // there is exactly one place that decides what "the handler failed" means.
  const target = {
    onShutdownRequest: null, // replaced by install()
    logger,
    close: () => {
      try { return typeof closeOwnerClient === 'function' ? closeOwnerClient() : undefined; }
      catch { return undefined; }
    },
  };
  const deliverContained = createOwnerShutdownHandler(target);
  return {
    /** @returns {boolean} true when the signal was accepted (delivered or held). */
    dispatch(signal) {
      const normalized = normalizeShutdownSignal(signal);
      if (!normalized || delivered) return false;
      if (typeof target.onShutdownRequest !== 'function') {
        if (held == null) held = normalized;
        return true;
      }
      delivered = true;
      deliverContained(normalized);
      return true;
    },
    /** Installs the real handler and replays at most one held signal. */
    install(fn) {
      if (typeof fn !== 'function') return false;
      target.onShutdownRequest = fn;
      if (held != null && !delivered) {
        delivered = true;
        const signal = held;
        held = null;
        deliverContained(signal);
      }
      held = null;
      return true;
    },
    get pending() { return held; },
    get delivered() { return delivered; },
  };
}

/**
 * The client-side receiver for one live owner generation: normalizes the signal,
 * coalesces repeats, invokes `client.onShutdownRequest`, and — with no callback, or
 * when the callback throws / returns a rejecting promise — gracefully closes the
 * client instead. The failure is contained here so a broken handler can never crash
 * the parent's IPC message pump, and it is reported with a FIXED line (never the
 * handler's exception text).
 *
 * @returns {(signal: unknown) => boolean} true when this call was the accepted one.
 */
function createOwnerShutdownHandler(client) {
  let requested = false;
  const reportFailure = () => {
    try { client.logger?.error?.('[memda-brain-worker] owner shutdown-request handler failed; closing the owner client instead'); }
    catch { /* expected: the diagnostic is best-effort; the close below is what keeps a broken handler from hanging the owner */ }
  };
  const closeGracefully = () => {
    try { Promise.resolve(client.close()).catch(() => { /* expected: a failed graceful close is already reflected in the client's own status */ }); }
    catch { /* expected: close() throwing synchronously is the same failed-close case */ }
  };
  return function handleOwnerShutdownRequest(signal) {
    const normalized = normalizeShutdownSignal(signal);
    if (!normalized || requested) return false;
    requested = true;
    const callback = client.onShutdownRequest;
    if (typeof callback !== 'function') { closeGracefully(); return true; }
    try {
      const outcome = callback(normalized);
      if (outcome && typeof outcome.then === 'function') {
        outcome.then(undefined, () => { reportFailure(); closeGracefully(); });
      }
    } catch {
      reportFailure();
      closeGracefully();
    }
    return true;
  };
}

module.exports = {
  SHUTDOWN_SIGNAL_NAMES,
  normalizeShutdownSignal,
  createShutdownRequestDispatcher,
  createOwnerShutdownHandler,
};
