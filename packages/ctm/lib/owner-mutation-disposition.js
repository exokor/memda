'use strict';

const { createFailureRollup } = require('./db-owner-failure-rollup');

// Dependency-injected DB helpers are used by both the DB-owner worker (where
// mutations are synchronous) and the primary process (where the explicit owner
// client returns a Promise). Preserve their synchronous projection contract
// while making the primary-process persistence disposition explicit.
function isPromiseLike(value) {
  return !!value && typeof value.then === 'function';
}

// Highest fan-in
// unrated site — this fires for every dispatchOwnerMutation caller
// across 8+ modules, so during a mass-rejection drain it is a major share of
// the per-failure log storm. Roll it up instead of an unrated console.error
// per call.
const _detachedMutationRollup = createFailureRollup({ prefix: '[db-owner]' });

function _logOwnerMutationError(label, error) {
  _detachedMutationRollup.record(label, error?.code || error?.message || error);
}

// The module-scoped rollup above is deliberately long-lived (one buffer per process, 1000 ms
// window, unref'd timer). That is right in production, but it means a test file that injects
// owner failures leaves a buffered line that the timer emits ~1 s later — into whatever test is
// running then. In a unit bundle that can be another file with `process.stderr.write` patched
// (landing-rewake-watch.test.js's `runMain`), which turns a passing stderr assertion red. The
// file that produced the failures drains them itself, so the line is emitted inside that file.
function flushOwnerMutationRollup() {
  _detachedMutationRollup.flush();
}

function callOwnerMutation(db, action, args = [], label = action) {
  if (!db || typeof db[action] !== 'function') return null;
  return db[action](...args);
}

function observeOwnerMutation(result, label = 'mutation') {
  if (isPromiseLike(result)) {
    Promise.resolve(result).catch((error) => _logOwnerMutationError(`detached ${label}`, error));
  }
  return result;
}

function dispatchOwnerMutation(db, action, args = [], label = action) {
  const result = callOwnerMutation(db, action, args, label);
  return observeOwnerMutation(result, label);
}

function chainOwnerMutation(result, next, label = 'mutation chain') {
  if (!isPromiseLike(result)) return next(result);
  return observeOwnerMutation(Promise.resolve(result).then(next), label);
}

module.exports = {
  callOwnerMutation,
  chainOwnerMutation,
  dispatchOwnerMutation,
  flushOwnerMutationRollup,
  isPromiseLike,
  observeOwnerMutation,
};
