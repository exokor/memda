'use strict';

// Latest-wins in-flight coalescer. Dedups concurrent dispatches per key while remembering the
// NEWEST trailing request that arrived mid-flight, re-dispatching it once the current run
// settles. Without the trailing slot, an event landing during an in-flight run is silently
// dropped and durable state waits for the next poll sweep — and since the file watcher fires
// exactly while a chatty session's previous import is still running, the drop is the common
// case, not a corner: the trailing append then produces no re-import and the cursor never advances.
function createInflightCoalescer({ dispatch, mergePending }) {
  if (typeof dispatch !== 'function') throw new Error('createInflightCoalescer: dispatch fn required');
  const inFlight = new Set();
  const pending = new Map(); // key → payload of the newest trailing request (latest wins)
  const pendingWaiters = new Map(); // key → result waiters represented by the trailing batch

  function startDispatch(key, payload, waiters = []) {
    inFlight.add(key);
    Promise.resolve()
      .then(() => dispatch(key, payload))
      .then((result) => {
        for (const waiter of waiters) waiter.resolve(result);
      })
      .catch((error) => {
        // Fire-and-forget callers have no waiter. Result-bearing callers must see
        // the dispatch failure instead of a synchronous "accepted" fiction.
        for (const waiter of waiters) waiter.reject(error);
      })
      .finally(() => {
        inFlight.delete(key);
        if (pending.has(key)) {
          const trailing = pending.get(key);
          const trailingWaiters = pendingWaiters.get(key) || [];
          pending.delete(key);
          pendingWaiters.delete(key);
          startDispatch(key, trailing, trailingWaiters);
        }
      });
  }

  function enqueue(key, payload, waiter) {
    if (inFlight.has(key)) {
      const nextPayload = typeof mergePending === 'function'
        ? mergePending(pending.get(key), payload, key)
        : payload;
      pending.set(key, nextPayload);
      if (waiter) {
        const waiters = pendingWaiters.get(key) || [];
        waiters.push(waiter);
        pendingWaiters.set(key, waiters);
      }
      return 'queued';
    }
    startDispatch(key, payload, waiter ? [waiter] : []);
    return 'dispatched';
  }

  function request(key, payload) {
    return enqueue(key, payload, null);
  }

  function requestResult(key, payload) {
    return new Promise((resolve, reject) => {
      enqueue(key, payload, { resolve, reject });
    });
  }

  return {
    request,
    requestResult,
    isInFlight: (key) => inFlight.has(key),
    hasPending: (key) => pending.has(key),
    inFlightCount: () => inFlight.size,
    pendingCount: () => pending.size,
  };
}

module.exports = { createInflightCoalescer };
