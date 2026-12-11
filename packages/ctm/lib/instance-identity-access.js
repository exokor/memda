'use strict';

// The identity primitive.
//
// The bug this replaces: server.js used to snapshot `dbModule.getCurrentHostedInstanceId()`
// into a module-scope `const` hundreds of lines before `dbModule.initDb()` ran. With no DB
// open, db.js's lenient `_currentHostedInstanceId()` throws internally (getDb() -> "Database
// not initialized. Call initDb() first.") and its own try/catch swallows that and returns
// `_defaultHostedInstanceId()` — a hostname/port-derived token (`ctm-<host>-<port>`) that is
// indistinguishable from a real instance id but is NOT this process's identity. The real
// identity is minted later (server.js's boot-time `dbModule.getOrCreateInstanceIdentity()`
// call) and can differ (clone-detected mints gain a `-<6hex>` suffix) — from that point the
// stale module-scope snapshot silently disagreed with reality for the rest of the process's
// life, which is how every session ended up misclassified as owned by a foreign instance.
//
// This module is the replacement: a lazy, memoized accessor that derives the identity AT MOST
// ONCE per process, strictly after the DB is open, and THROWS instead of ever falling back to a
// plausible-looking default. Callers that only want to observe/log (never gate a decision on a
// possibly-stale value) may pass `{ required: false }` to get `null` instead of a throw.
//
// Memoization deliberately reuses db.js's own `hostedIdentitySnapshot` memo (see db.js's
// `getOrCreateInstanceIdentity`) rather than building a second independent cache with its own
// invalidation rules — this module derives via `dbModule.getCurrentHostedInstanceIdStrict()`
// (which itself calls the SAME memoized `getOrCreateInstanceIdentity()`), caches the *result* in
// this module's own tiny memo so repeat calls never re-enter db.js at all, and that memo is
// invalidated from the exact same three reset sites that already null db.js's
// hostedIdentitySnapshot (initDb, connectDb, closeDb — see db.js's
// `_invalidateInstanceIdentityAccessMemo`). This is what keeps identity derivation to at most
// one real derivation per process in steady state even though hundreds of ownership
// decisions per second call `getInstanceIdentity()`.

let _memo = null; // { instanceId, lineage: Set<string>, source, establishedAt } | null
let _derivationCount = 0; // steady-state guard — see isolated test coverage.

class IdentityNotReadyError extends Error {
  constructor(message) {
    super(message || 'Instance identity is not ready: the database has not been initialized yet.');
    this.name = 'IdentityNotReadyError';
    this.code = 'IDENTITY_NOT_READY';
  }
}

// Lazy require — see lib/dal.js, lib/feedback-store.js, lib/approval-ai-refinement.js for the
// same pattern (avoids Node's circular-require partial-exports pitfall if this module is
// ever required from inside db.js's own load).
//
// Db.js used to ALSO `require('./lib/instance-identity-access')`
// lazily (from its own _invalidateInstanceIdentityAccessMemo, to call
// invalidateInstanceIdentity()) — a static two-node cycle once db.js entered
// dependency-lint's cycleScope, even though both requires were lazy (a text scan sees both
// require() calls regardless of timing). registerInstanceIdentityInvalidator() inverts that
// direction: this module registers ITS invalidator with db.js (the first time it actually
// needs db.js, right here) instead of db.js reaching back into this module, leaving db.js's
// side a plain registered-callback call with the exact same "not registered yet == nothing
// to invalidate" semantics the old try/catch had.
let _registeredWithDb = false;
function _dbModule() {
  const mod = require('../db');
  if (!_registeredWithDb) {
    _registeredWithDb = true;
    if (typeof mod.registerInstanceIdentityInvalidator === 'function') {
      mod.registerInstanceIdentityInvalidator(invalidateInstanceIdentity);
    }
  }
  return mod;
}

/** True once the DB is open and the boot mint has completed (i.e. a call would not throw). */
function isIdentityReady() {
  if (_memo) return true;
  try {
    _deriveNow();
    return true;
  } catch {
    return false;
  }
}

function _deriveNow() {
  const dbModule = _dbModule();
  // getCurrentHostedInstanceIdStrict() never swallows: it propagates db.js's own
  // "Database not initialized" (or any other boot-order failure) instead of falling back to a
  // hostname-derived default. That propagation is the entire point of this module existing.
  const instanceId = dbModule.getCurrentHostedInstanceIdStrict();
  const lineageArray = dbModule.getOwnerLineageComponent
    ? (dbModule.getOwnerLineageComponent(instanceId) || [instanceId])
    : [instanceId];
  const identityState = typeof dbModule.getHostedIdentityState === 'function'
    ? dbModule.getHostedIdentityState()
    : null;
  _derivationCount += 1;
  _memo = {
    instanceId,
    lineage: new Set(lineageArray),
    source: identityState?.cloneDetected ? 'clone_detected' : (identityState ? 'existing' : 'unknown'),
    establishedAt: Date.now(),
  };
  return _memo;
}

/**
 * Memoized identity accessor. Derives ONCE, on first call, only after the DB is open.
 * @param {object}  [opts]
 * @param {boolean} [opts.required=true]  true  -> throw IdentityNotReadyError before readiness
 *                                        false -> return null (diagnostics/logging only)
 * @returns {{ instanceId: string, lineage: Set<string>, source: string,
 *             establishedAt: number } | null}
 * @throws {IdentityNotReadyError} when required and the DB is not yet initialized.
 *         NEVER returns a hostname-derived default.
 */
function getInstanceIdentity(opts = {}) {
  const required = opts.required !== false;
  if (_memo) return { ..._memo, lineage: _memo.lineage };
  try {
    const identity = _deriveNow();
    return { ...identity, lineage: identity.lineage };
  } catch (err) {
    if (!required) return null;
    if (err instanceof IdentityNotReadyError) throw err;
    throw new IdentityNotReadyError(
      `Instance identity is not ready: database is not initialized yet (${err?.message || err}).`,
    );
  }
}

/** Return only an identity already primed by the boot path; never derive or fall back. */
function getCachedInstanceId() {
  return typeof _memo?.instanceId === 'string' && _memo.instanceId ? _memo.instanceId : null;
}

/** Invalidate the memo. Called ONLY from db.js's initDb/connectDb/closeDb. Re-derivation is lazy. */
function invalidateInstanceIdentity(reason) {
  _memo = null;
  void reason; // kept for call-site self-documentation / future diagnostics, not logged by default
}

/**
 * Throws if any cached copy disagrees with the authority. Called once, right after the boot
 * mint (server.js, immediately after dbModule.getOrCreateInstanceIdentity()).
 * @param {object} params
 * @param {string} params.authoritativeId - the id the boot mint / restamp just wrote.
 * @param {Array<{ name: string, value: string }>} [params.caches] - any other cached copies
 *        (e.g. a future module-scope binding) to cross-check against the authority.
 */
function assertIdentitySeam({ authoritativeId, caches = [] } = {}) {
  const authoritative = String(authoritativeId || '').trim();
  if (!authoritative) {
    throw new Error('[instance-identity-access] assertIdentitySeam: authoritativeId is required');
  }
  const accessorId = getInstanceIdentity({ required: true }).instanceId;
  if (accessorId !== authoritative) {
    throw new Error(
      `[instance-identity-access] boot-seam mismatch: accessor derived "${accessorId}" but the `
      + `authoritative boot mint wrote "${authoritative}" — identity drifted between the mint and `
      + 'the first accessor read. This must never happen.',
    );
  }
  for (const cache of caches) {
    const cachedValue = String(cache?.value || '').trim();
    if (cachedValue && cachedValue !== authoritative) {
      throw new Error(
        `[instance-identity-access] boot-seam mismatch: cache "${cache?.name || '(unnamed)'}" holds `
        + `"${cachedValue}" but the authoritative boot mint wrote "${authoritative}".`,
      );
    }
  }
  return true;
}

// Test-only introspection — not part of the documented surface, used by
// tests/instance-identity-boot-order.test.js to assert that invariant (at most one real derivation per
// process in steady state).
function _debugDerivationCount() {
  return _derivationCount;
}

module.exports = {
  getCachedInstanceId,
  getInstanceIdentity,
  isIdentityReady,
  invalidateInstanceIdentity,
  assertIdentitySeam,
  IdentityNotReadyError,
  _debugDerivationCount,
};
