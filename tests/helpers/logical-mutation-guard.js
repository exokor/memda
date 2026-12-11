'use strict';

// Pure, in-process stand-in for the approved native logical mutation guard
// (`tools/test-logical-slot-mutation.js`, `createLogicalMutationGuard`). It is a UNIT
// SEAM, not a production backend: it opens no SQLite database, spawns no child,
// starts no server, writes no file and patches no global. Production keeps its
// native backend as the default; a unit test injects this factory explicitly
// (`mutationGuardFactory`) and never replaces the production default.
//
// Approved pure-seam API:
//   createPureLogicalMutationGuard({ poolDir }) -> guard
//   guard.tryRun(fn)       -> { entered: true, value }            fn ran inside the guard
//                          | { entered: false, reason: 'busy' }   contended/reentrant: fn did NOT run
//                          THROWS code TEST_RESOURCE_ADMISSION_LOGICAL_GUARD_CLOSED once this
//                          handle is terminal (a closed guard never runs fn again)
//   guard.assertCurrent(t) -> t; THROWS code TEST_RESOURCE_ADMISSION_LOGICAL_GUARD_TOKEN for a
//                          forged, stale or other-guard token
//   guard.retryTeardown()  -> { ok, transactionPending, closePending }; never throws
//   guard.close()          -> the same shape; terminal and idempotent
//   guard.snapshot()       -> { active, transactionPending, closePending, closed }; non-mutating
//
// One canonical pool has exactly ONE lock: every handle minted for the same
// resolved poolDir shares it (`POOL_STATES` below), so two owners over one
// marker pool -- the per-issuer guard -- serialize against each other
// instead of each holding a private lock. BUSY therefore means "another guarded
// operation on this pool is in flight", which is the state the guard maps to
// `TEST_RESOURCE_ADMISSION_LOGICAL_MUTATION_BUSY` for a raw borrow and to a
// `false` release result for a successful loan.
//
// Contention is pool-scoped; the observed HANDLE state is not. `snapshot().active`,
// `close()` and `retryTeardown()` describe THIS handle -- the one owned connection
// and its own in-flight callback -- never a foreign handle that happens to hold the
// same pool. An idle handle over a held pool is idle: `active` is false and it can
// close itself without unlocking the holder, which still reports `active` true and
// still refuses its own close. Only `tryRun` contends per pool.
//
// `fn` receives a fresh opaque token valid only for the duration of that call:
// it is minted per call, never reused, and cleared in a `finally`, so a token
// kept past its call (stale), a hand-built imitation (forged) or a token minted
// by another handle is rejected by `assertCurrent`.
//
// Active is not uncertain teardown. A callback legitimately in flight reports
// `snapshot().active === true` with `transactionPending === false` and
// `closePending === false`, and both `retryTeardown()` and `close()` refuse it
// with `{ ok: false, transactionPending: false, closePending: false }`: they
// never claim teardown is pending, and they never run a callback.
//
// Truthful limits of this seam: it has no fallible teardown, so it cannot
// produce the native guard's uncertain `transactionPending` / `closePending`
// (those stay false here; a test that needs uncertain teardown must fault the
// native guard). It stores nothing on disk -- `poolDir` is only a resolved
// in-memory key. And nothing in the repository calls it at this checkpoint:
// at-HEAD production ignores the `mutationGuardFactory` option entirely, so its
// contract becomes load-bearing only when the landing injects it.

const path = require('node:path');

function guardError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

// Resolved canonical pool directory -> the one lock shared by every handle for
// that pool. Module-scoped on purpose: sharing is per pool, not per import.
const POOL_STATES = new Map();

function poolState(poolDir) {
  if (typeof poolDir !== 'string' || poolDir.length === 0) {
    throw new Error('logical mutation guard requires a pool directory');
  }
  const key = path.resolve(poolDir);
  let state = POOL_STATES.get(key);
  if (!state) {
    state = { key, calls: 0, heldBy: null, activeToken: null, transactionPending: false, closePending: false };
    POOL_STATES.set(key, state);
  }
  return state;
}

let handleSequence = 0;

function createPureLogicalMutationGuard({ poolDir } = {}) {
  const state = poolState(poolDir);
  const handleId = `pure-logical-guard-${(handleSequence += 1)}`;
  let terminal = false;

  const drained = () => ({ ok: true, transactionPending: false, closePending: false });
  // A callback in flight is not uncertain teardown: refuse, but claim no pending
  // state. Never thrown -- both callers stay non-throwing.
  const refusedWhileActive = () => ({ ok: false, transactionPending: false, closePending: false });

  function tryRun(callback) {
    if (typeof callback !== 'function') throw new Error('logical mutation guard requires a synchronous callback');
    if (terminal) throw guardError('TEST_RESOURCE_ADMISSION_LOGICAL_GUARD_CLOSED', 'logical mutation guard is closed');
    if (state.heldBy !== null) return { entered: false, reason: 'busy' };
    state.calls += 1;
    const token = Object.freeze({ guard: handleId, pool: state.key, call: state.calls });
    state.heldBy = handleId;
    state.activeToken = token;
    try {
      const value = callback(token);
      if (value && typeof value.then === 'function') {
        throw guardError('TEST_RESOURCE_ADMISSION_LOGICAL_GUARD_ASYNC', 'logical mutation guard callbacks must be synchronous');
      }
      return { entered: true, value };
    } finally {
      state.activeToken = null;
      state.heldBy = null;
    }
  }

  function assertCurrent(token) {
    if (!token || typeof token !== 'object' || token.guard !== handleId || token !== state.activeToken) {
      throw guardError('TEST_RESOURCE_ADMISSION_LOGICAL_GUARD_TOKEN', 'logical mutation guard token is not the current call token');
    }
    return token;
  }

  function snapshot() {
    return { active: state.heldBy === handleId, transactionPending: state.transactionPending, closePending: state.closePending, closed: terminal };
  }

  function retryTeardown() {
    if (state.heldBy === handleId) return refusedWhileActive();
    state.transactionPending = false;
    state.closePending = false;
    return drained();
  }

  function close() {
    if (terminal) return drained();
    if (state.heldBy === handleId) return refusedWhileActive();
    terminal = true;
    state.transactionPending = false;
    state.closePending = false;
    return drained();
  }

  return { poolDir: state.key, tryRun, assertCurrent, retryTeardown, close, snapshot };
}

module.exports = { createPureLogicalMutationGuard };
