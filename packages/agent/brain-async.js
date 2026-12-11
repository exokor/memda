'use strict';

/*
 * Async data-access seam over brain.js — the Memda counterpart of CTM's
 * db-async.js (Postgres migration Phase 0). See
 * packages/ctm/docs/postgres-storage-abstraction.html.
 *
 * Goal: give every brain.js operation a stable Promise-returning contract so
 * call sites `await` the data layer instead of calling synchronous
 * better-sqlite3 directly. Today every wrapper simply awaits the existing sync
 * function, so behavior is provably identical and the change is fully
 * reversible. The payoff is realized later, with NO further call-site churn:
 *   - heavy ops can be re-pointed at an offload path by registering an override; and
 *   - the eventual Postgres / shadow backend swaps the bodies via configure().
 *
 * Decoupling: this module must NOT require any server entrypoint (that would be
 * circular). The daemon injects its constructed backend via configure({ overrides }).
 * Until an op is explicitly opted in, the seam is a pure passthrough — so
 * adopting it on a call site never changes behavior.
 *
 * Lifecycle note: brain.js exposes initDb()/closeDb()/setDaemonOwned() and an
 * event emitter (on/off/once). These are wrapped like any other export, but
 * lifecycle/event call sites should keep calling `brain` directly — only data
 * operations route through this seam.
 */

const brainModule = require('./brain');

// op-name -> async (...args) => result. Populated by configure() to route a
// specific operation off-thread now, or at Postgres post-migration. Empty by
// default: the seam is a pure passthrough until a single op opts in.
const _overrides = new Map();

function configure({ overrides } = {}) {
  if (overrides && typeof overrides === 'object') {
    for (const [name, fn] of Object.entries(overrides)) {
      if (typeof fn === 'function') _overrides.set(name, fn);
      else _overrides.delete(name); // pass null/false to clear an override
    }
  }
  return asyncBrain;
}

// Reserved keys that must never be shadowed by a brain.js export of the same name.
const asyncBrain = { configure, _overrides };
const RESERVED = new Set(Object.keys(asyncBrain));

for (const [name, value] of Object.entries(brainModule)) {
  if (RESERVED.has(name)) {
    // Extremely unlikely, but fail loud rather than silently dropping the wrapper.
    throw new Error(`[brain-async] brain.js export "${name}" collides with a reserved seam key`);
  }
  if (typeof value !== 'function') {
    // Constants & live getters. Mirror as a live getter so callers always read
    // the current brain.js value (paths/flags can be reassigned at runtime).
    Object.defineProperty(asyncBrain, name, { enumerable: true, get: () => brainModule[name] });
    continue;
  }
  asyncBrain[name] = async (...args) => {
    const override = _overrides.get(name);
    if (override) return override(...args);
    return brainModule[name](...args);
  };
}

module.exports = asyncBrain;
