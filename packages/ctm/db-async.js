'use strict';

/*
 * Async data-access seam over db.js — Phase 0 of the SQLite→Postgres migration
 * (see the migration plan).
 *
 * Goal: give every db.js operation a stable Promise-returning contract so call
 * sites `await` the data layer instead of calling synchronous better-sqlite3
 * directly. Today every wrapper simply awaits the existing sync function, so the
 * behavior is provably identical and the change is fully reversible. The payoff
 * is realized later, with NO further call-site churn:
 *   - heavy ops can be re-pointed at the existing worker-offload paths
 *     (read-pool / db-owner-worker) by registering an override; and
 *   - the eventual Postgres implementation swaps the bodies here.
 *
 * Decoupling: this module must NOT require ./server (that would be circular).
 * server.js injects its already-constructed offload clients via
 * configure({ overrides }). Until an op is explicitly opted in, the seam is a
 * pure passthrough — so adopting it on a call site never changes behavior.
 */

const dbModule = require('./db');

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
  return asyncDb;
}

// Reserved keys that must never be shadowed by a db.js export of the same name.
const asyncDb = { configure, _overrides };
const RESERVED = new Set(Object.keys(asyncDb));

for (const [name, value] of Object.entries(dbModule)) {
  if (RESERVED.has(name)) {
    // Extremely unlikely, but fail loud rather than silently dropping the wrapper.
    throw new Error(`[db-async] db.js export "${name}" collides with a reserved seam key`);
  }
  if (typeof value !== 'function') {
    // Constants & live getters (BACKUP_DIR, DEFAULT_IMAGES_DIR, getDbPath, ...).
    // Mirror as a live getter so callers always read the current db.js value
    // (BACKUP_DIR et al. can be reassigned after setBackupDir()).
    Object.defineProperty(asyncDb, name, { enumerable: true, get: () => dbModule[name] });
    continue;
  }
  asyncDb[name] = async (...args) => {
    const override = _overrides.get(name);
    if (override) return override(...args);
    return dbModule[name](...args);
  };
}

module.exports = asyncDb;
