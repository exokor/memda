'use strict';

// The processes that must LEARN about a
// machine-registry write rather than poll for it. lib/machine-registry.js `noteRegistryChanged()` calls
// `notifyRegistryChanged()` after it bumps its revision; lib/hub-bridge-hello-refresh.js is the only
// subscriber today (it re-sends the hub-bridge hello on every open CONTROL link, so a box hears about a
// new member long before its next reconnect). Kept out of machine-registry.js, which sits at its
// file-size cap. Bounded by construction (a Set a process fills at load) and copy-on-notify, so a
// listener that unsubscribes or subscribes inside its own call cannot disturb the pass.

const { createErrorSink } = require('./error-sink');

const errorSink = createErrorSink({ name: 'registry-change-listeners' });
const _listeners = new Set();

/**
 * Subscribe to registry writes. Returns an idempotent unsubscribe (safe to call twice, or in a test's
 * teardown). A non-function is refused with a no-op, never a throw — this is a boot-time seam.
 * @param {() => void} fn
 * @returns {() => void}
 */
function onRegistryChanged(fn) {
  if (typeof fn !== 'function') return () => {};
  _listeners.add(fn);
  let unsubscribed = false;
  return () => {
    if (unsubscribed) return;
    unsubscribed = true;
    _listeners.delete(fn);
  };
}

/** Tell every subscriber. A listener fault is REPORTED and never propagates to the registry write. */
function notifyRegistryChanged() {
  for (const listener of [..._listeners]) {
    try {
      listener();
    } catch (error) {
      // REPORT: the write already happened; one bad subscriber must never fail a registration.
      errorSink.report('registry-change-listener', error);
    }
  }
}

module.exports = { onRegistryChanged, notifyRegistryChanged };
