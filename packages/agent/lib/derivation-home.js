'use strict';

// WHERE derived work runs.
//
// After replication every machine holds the same brain rows. A producer whose INPUT is
// replicated rows would then run N times and mint N different rows (e.g.
// `skills/skill-executor.js` minting `skill-${skill.id}-${Date.now()}-${count}`), so
// single-homes *derived* production on the "derivation home": the Memda whose CTM does
// not report `role:'box'`. Host-local ingest keeps running wherever the data lives; only
// the derived step is gated.
//
// The role fact comes from CTM (`memory/hub-bridge-client.js:fetchStatus` ->
// `GET /api/hub-bridge/status` -> `{ role, hubs, poolMembers }`), which answers null when
// CTM is unreachable. Three placements:
//
//   role 'box'            -> { home: false, reason: 'box' }           (a box skips derived work)
//   null / no string role -> { home: false, reason: 'role_unknown' }  (skip, never guess)
//   any other role        -> { home: true,  reason: 'not_box' }       (hub, standalone installs)
//
// The answer is cached for CACHE_TTL_MS in BOTH directions: a probe per scheduler tick per
// producer would be a CTM round-trip storm, and a negative answer must not flap back to
// "home" mid-run. Tests never hit a real CTM — `resolvePlacement({ fetchStatus })` is the seam.

const hubBridgeClient = require('../memory/hub-bridge-client');

const CACHE_TTL_MS = 60 * 1000;

const REASON_NOT_BOX = 'not_box';
const REASON_BOX = 'box';
const REASON_ROLE_UNKNOWN = 'role_unknown';
const REASON_MEMBER = 'member';
// The two marker roles that now decide on their own, beside `member`. A
// marker that says `home` is the strongest possible statement that derived work runs HERE, and
// `paused` (a home being moved away) means this node must not mint derived rows at all.
const REASON_HOME_MARKER = 'home_marker';
const REASON_PAUSED = 'paused';

// `{ at, value }` — one process-wide memo (positive AND negative), reset by
// `_resetPlacementCacheForTests()`.
let _cache = null;

function _classify(status) {
  if (status == null || typeof status !== 'object') {
    return { home: false, role: null, reason: REASON_ROLE_UNKNOWN };
  }
  const role = status.role;
  // A missing key, an explicit null, and an empty string all mean "CTM did not tell us its
  // role" — skip derived work for that run rather than guess (fail closed).
  if (typeof role !== 'string' || role === '') {
    return { home: false, role: null, reason: REASON_ROLE_UNKNOWN };
  }
  if (role === 'box') return { home: false, role, reason: REASON_BOX };
  return { home: true, role, reason: REASON_NOT_BOX };
}

/**
 * Resolve where this Memda sits. Never throws: an unreachable CTM is the named
 * `role_unknown`, not a crash.
 *
 * @param {Object} [opts]
 * @param {Object} [opts.env=process.env]                 env handed to the CTM client
 * @param {Function} [opts.fetchStatus]                   test seam (defaults to the hub-bridge client)
 * @param {Function|number} [opts.now=Date.now]           clock (injectable for the cache TTL)
 * @returns {Promise<{home: boolean, role: string|null, reason: string}>}
 */
// The durable membership marker (brain/brain-sync-v2.js markMembership): a Memda a home has synced
// is a member. Read locally, before any network: CTM's role:'box' is only reported while a hub link is
// open (packages/ctm/lib/hub-bridge-box.js:186), so it cannot be the only signal.
function _defaultReadMembership() {
  try {
    const brain = require('../brain');
    const db = typeof brain.getDb === 'function' ? brain.getDb() : null;
    if (!db) return null;
    return require('../brain/brain-sync-membership').readMembership(db);
  } catch {
    return null; // HANDLE: no brain handle in this process yet — fall through to the CTM role
  }
}

/** The three marker roles, or null for "no marker / a role this module does not know". */
function _markerPlacement(membership) {
  if (!membership || typeof membership !== 'object') return null;
  if (membership.role === 'home') return { home: true, role: 'home', reason: REASON_HOME_MARKER };
  if (membership.role === 'member') return { home: false, role: 'member', reason: REASON_MEMBER };
  if (membership.role === 'paused') return { home: false, role: 'paused', reason: REASON_PAUSED };
  return null;
}

async function resolvePlacement({ env = process.env, fetchStatus, readMembership, now = Date.now } = {}) {
  const clock = typeof now === 'function' ? now : () => now;
  const at = clock();
  if (_cache && (at - _cache.at) < CACHE_TTL_MS) return _cache.value;
  const membership = (typeof readMembership === 'function' ? readMembership : _defaultReadMembership)();
  // The durable marker decides FIRST, on all three of its roles — a `home` marker says
  // derived work is here (even if CTM currently reports role 'box'), a `member` marker says it is
  // elsewhere (today's behaviour), and a `paused` home mints nothing. No marker keeps the CTM probe.
  const marked = _markerPlacement(membership);
  if (marked) {
    _cache = { at, value: marked };
    return marked;
  }

  const fetch = typeof fetchStatus === 'function' ? fetchStatus : hubBridgeClient.fetchStatus;
  let status = null;
  try {
    status = await fetch({ env });
  } catch {
    // REPORT: a thrown probe is exactly the unreachable-CTM case the caller must treat as
    // 'role_unknown' (hub-bridge-client.fetchStatus itself already answers null; this guards
    // an injected seam that throws instead).
    status = null;
  }

  const value = _classify(status);
  _cache = { at, value };
  return value;
}

/** Convenience boolean: is this Memda the derivation home? */
async function isDerivationHome(opts) {
  return (await resolvePlacement(opts)).home;
}

/**
 * The skip record a gated producer returns instead of running. Same shape the loops already
 * use for "did no work" (`{ skipped: true, reason, ... }`) so `onResult` needs no new branch.
 *
 * `transient` is
 * this producer's own statement about WHY nothing ran, and the scheduler schedules on it —
 *
 *   role_unknown -> transient: the placement could not be DETERMINED on this attempt (CTM was
 *                   unreachable / said nothing), so the answer today is worth no more than "ask
 *                   again shortly". lib/scheduler.js is eligible again at
 *                   lastFinishedAt + min(intervalMs, SKIP_RETRY_MS = 10 min), not a whole interval —
 *                   before this, a DAILY job (voice-freshness, voice-feedback) lost 24 h to a single
 *                   CTM restart.
 *   every other reason ('box', 'not_box', 'member', 'home_marker', 'paused') -> not transient:
 *                   these are stable statements about who owns the work, so the job keeps its own
 *                   intervalMs (which is what made such a skip look like a run before).
 *
 * The flag is derived from the reason here — the one place that classifies placements — and never
 * from a job name or a caller's guess.
 */
function placementSkip(name, placement) {
  const reason = (placement && placement.reason) || REASON_ROLE_UNKNOWN;
  return {
    skipped: true,
    reason,
    job: name,
    transient: reason === REASON_ROLE_UNKNOWN,
  };
}

/**
 * Run `fn` only on the derivation home; otherwise answer the skip record. This is the wrapper
 * agent.js puts around a `placement: 'home'` registration's `run`:
 *
 *   run: () => runIfHome('reflect', () => reflect.runOnce())
 */
async function runIfHome(name, fn, opts = {}) {
  const placement = await resolvePlacement(opts);
  if (!placement.home) return placementSkip(name, placement);
  return fn();
}

/** Test seam: clear the 60 s memo (both directions). */
function _resetPlacementCacheForTests() {
  _cache = null;
}

module.exports = {
  resolvePlacement,
  isDerivationHome,
  placementSkip,
  runIfHome,
  _resetPlacementCacheForTests,
  CACHE_TTL_MS,
  REASON_NOT_BOX,
  REASON_BOX,
  REASON_ROLE_UNKNOWN,
  REASON_HOME_MARKER,
  REASON_PAUSED,
  REASON_MEMBER,
};
