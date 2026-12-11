'use strict';

// The process-wide CACHE in front of the singleton `population_assignment` row —
// the one place an owner-pinned `{poolId, authorityId, revision, coordinatorIds}` assignment is
// validated, persisted and published to the (future) runtime.
//
// WHAT THIS MODULE IS NOT. No runtime interests, leases, polls, catalog, data copy, election,
// quorum, signing or ready-state transition — nothing in this file starts work on its own, and this
// module deliberately does NOT wire any fanout. It persists a constant configuration and hands out
// copied snapshots. `authorityId` is the owner's pinned configuration LABEL, never a consensus
// proof; the existing shared pool credential remains the only symmetric trust boundary.
//
// NO SQL HERE. Every read and write goes through `db.hubRoleStoreMutate('populationRead'|
// 'populationSet', …)` — the single closed owner action db.js already binds (`hubRoleStoreMutate`)
// — so the serving thread never holds a handle and no new db.js action is introduced. An owner-RPC
// failure arrives as a plain serialized error, so `withStatus` restores the HTTP status from the
// business code exactly as lib/hub-role.js does.
//
// BOUNDED BY CONSTRUCTION. The assignment carries at most MAX_POPULATION_COORDINATORS roots,
// so publishing it is a constant-size operation independent of the roster size; nothing here reads
// or enumerates the fleet.

const {
  MAX_POPULATION_COORDINATORS,
  BUSINESS_STATUS,
  statusForCode,
  withStatus,
  validateAssignment,
  assignmentDigest,
  copyAssignment,
} = require('./population-contract');
// The durable machine-id alias graph, so a
// coordinator id the owner pinned BEFORE a re-mint still resolves to the machine that carries it now.
// A leaf (it requires only ./env-flags), so this closes no lib/** cycle.
const continuity = require('./machine-identity-continuity');

/** The honest unconfigured answer: setup-required, admitting no ambient population. */
function unconfigured() {
  return { configured: false, revision: 0, assignment: null, digest: null, updatedAt: 0 };
}

let _deps = {
  db: null,
  selfInstanceId: null,
  poolId: null,
  now: () => Date.now(),
  onChanged: null,
  afterChanged: null,
  knownMachineIds: null,
};
let _cache = unconfigured();
// Is the cache's value the result of an ACTUAL, completed
// owner read — or is it only the unconfigured DEFAULT because nothing was ever read (or the read
// failed)? `false` by construction, so a caller that must distinguish "the owner says there is no
// assignment" from "we could not ask" fails closed until a read really succeeded.
let _known = false;

function _defaultDeps() {
  return {
    db: null,
    selfInstanceId: null,
    poolId: null,
    now: () => Date.now(),
    onChanged: null,
    afterChanged: null,
    knownMachineIds: null,
  };
}

/**
 * `poolId`/`selfInstanceId`/`knownMachineIds` all accept a lazy accessor on purpose: server/init/13.js
 * registers this facade BEFORE the pool file and the instance identity have been read, so every value
 * must be resolved per call rather than stringified once at boot.
 */
function configure(deps = {}) {
  // A NEW db dependency has not been read yet: the knowledge flag is invalidated ONLY by that
  // change, never by a re-configure that passes the same (or no) store — otherwise every boot-ladder
  // re-configure would forget a read that already happened.
  if (deps && typeof deps === 'object' && Object.prototype.hasOwnProperty.call(deps, 'db') && deps.db !== _deps.db) {
    _known = false;
  }
  _deps = { ..._deps, ...deps, now: typeof deps.now === 'function' ? deps.now : _deps.now };
}

function _resetForTests() {
  _deps = _defaultDeps();
  _cache = unconfigured();
  _known = false;
}

function _resolve(raw, fallback) {
  let value = raw;
  if (typeof raw === 'function') {
    try { value = raw(); } catch { value = fallback; } // expected: an unreadable accessor is "unknown"
  }
  return value == null ? fallback : value;
}

/** The ONE target identity, resolved per call (string or accessor). */
function selfInstanceId() {
  return String(_resolve(_deps.selfInstanceId, ''));
}

/** The pool this machine actually holds right now — '' when it has no pool (never a created one). */
function activePoolId() {
  return String(_resolve(_deps.poolId, ''));
}

/**
 * The ids this machine may name as roots: its OWN id plus every verified registered ENABLED machine
 * id the composition closure supplies. A list that throws or is malformed contributes nothing — the
 * self id is the only unconditional entry, never a fleet-wide fallback.
 */
function knownIds() {
  const raw = _resolve(_deps.knownMachineIds, []);
  const ids = new Set();
  const self = selfInstanceId();
  if (self) ids.add(self);
  if (Array.isArray(raw)) for (const id of raw) if (typeof id === 'string' && id) ids.add(id);
  return ids;
}

/**
 * Adopt a store view (or nothing): anything malformed reads as UNAVAILABLE configuration. Returns
 * whether the view was a VALID configured one, so a caller can record knowledge of an ACTUAL read
 * without ever marking a malformed view "known".
 */
function _applyView(view) {
  if (!view || typeof view !== 'object' || Array.isArray(view)) {
    _cache = unconfigured();
    return false;
  }
  let assignment = null;
  try { assignment = validateAssignment(view.assignment); } catch { assignment = null; } // expected: a malformed view is no assignment
  const revision = Number(view.revision);
  if (!assignment || !Number.isSafeInteger(revision) || revision < 1) {
    _cache = unconfigured();
    return false;
  }
  // The view's AUTHORITY
  // digest — the identity of the assignment as the authority wrote it — is carried through verbatim so
  // a reader never re-hashes the (possibly re-keyed) working list. A view without a well-formed digest
  // (an older caller) caches `null`, and a reader falls back to its own computation.
  const digest = typeof view.digest === 'string' && view.digest ? view.digest : null;
  _cache = {
    configured: true,
    revision,
    assignment: copyAssignment(assignment),
    digest,
    updatedAt: Number.isFinite(Number(view.updatedAt)) ? Math.trunc(Number(view.updatedAt)) : 0,
  };
  return true;
}

function _apply(view) {
  _applyView(view);
  return _cache;
}

/**
 * Resolve every coordinator id in an assignment through the durable alias graph, so an owner
 * pin that still names a machine's OLD id (a re-mint the owner's pinned row never followed) is read
 * as the id that machine carries NOW. Order and dedupe are preserved: the PRIMARY (`[0]`) stays
 * first, and two raw ids that canonicalize to the same machine collapse to one entry — the wire
 * contract (`validateAssignment`) requires the list to be DISTINCT 1..MAX, so the canonical view must
 * stay valid. Pure and allocation-only, exactly like `copyAssignment`: no store read, no I/O.
 */
function canonicalCoordinatorIds(ids) {
  if (!Array.isArray(ids)) return ids;
  const out = [];
  for (const raw of ids) {
    const start = String(raw == null ? '' : raw);
    let canonical = start;
    try {
      canonical = String(continuity.canonicalMachineId(start));
    } catch {
      // expected: an unreadable alias graph leaves the id exactly as the owner pinned it — the
      // honest no-alias answer, never a guessed successor.
      canonical = start;
    }
    if (canonical && !out.includes(canonical)) out.push(canonical);
  }
  return out;
}

/** The canonicalized copy of an assignment, or `null` — the read-time view every consumer sees. */
function canonicalAssignment(assignment) {
  const copy = copyAssignment(assignment);
  if (!copy) return null;
  copy.coordinatorIds = canonicalCoordinatorIds(copy.coordinatorIds);
  return copy;
}

/**
 * The synchronous, allocation-only view. It performs NO store read and NO I/O: the cache is
 * refreshed by `load()`, by an explicit owner set, and cleared by `_resetForTests()`. A caller can
 * never mutate the cache through what it was handed.
 *
 * The published `coordinatorIds` are canonicalized through the proven alias graph, so EVERY
 * consumer that reads `currentPopulationConfiguration().assignment.coordinatorIds` (hub-bridge-box,
 * phone-origin-follow, pool-origin-admission, pool-uplink-boot, peer-direct-rows, population-
 * directory, population-roster-sync, population-runtime, auto-main-machine) resolves a stale id to
 * the machine that carries it now, from this ONE seam. The cache itself still holds the owner's raw
 * pin; canonicalization is a READ-TIME projection, never a rewrite of what the owner stored.
 */
function currentPopulationConfiguration() {
  return {
    configured: _cache.configured === true,
    revision: Number(_cache.revision) || 0,
    assignment: canonicalAssignment(_cache.assignment),
    // The AUTHORITY digest the store view carried, or null when the last read did not
    // produce one — a reader then falls back to hashing the assignment it was handed.
    digest: typeof _cache.digest === 'string' && _cache.digest ? _cache.digest : null,
    updatedAt: Number(_cache.updatedAt) || 0,
  };
}

/**
 * Did an ACTUAL owner read complete? A pure, allocation-only
 * cached boolean — no store read, no IO. `false` means "not known yet / the read failed", which is
 * how a caller (lib/population-legacy-guard.js) tells a genuine owner-declared absence from an
 * unreadable one without adding a field to the existing exact wire shape.
 */
function configurationStateKnown() {
  return _known === true;
}

function _store() {
  const db = _deps.db;
  if (!db || typeof db.hubRoleStoreMutate !== 'function') {
    const error = new Error('the hub-role store is not available');
    error.name = 'PopulationConfigurationError';
    error.code = 'population_unavailable';
    error.status = 503;
    throw error;
  }
  return db;
}

/**
 * Boot read (owner-routed). The cache is cleared FIRST and a failed/absent read leaves the
 * unconfigured default: the boot read is the truth, never an amendment to whatever an earlier read
 * happened to leave behind. Never throws.
 *
 * The KNOWN flag is cleared with the cache and is set ONLY by an answer the owner
 * really produced — its own `population` property null (a genuine "no assignment"), or a valid view. A
 * missing store, a throwing/refused read, a malformed reply and a present-but-invalid view all leave
 * the state UNKNOWN, so a caller never reads "we could not ask" as "the owner says there is none".
 */
async function load() {
  _cache = unconfigured();
  _known = false; // the boot read is the truth: nothing is known until it completes
  if (!_deps.db || typeof _deps.db.hubRoleStoreMutate !== 'function') return currentPopulationConfiguration();
  let result = null;
  try {
    result = await _deps.db.hubRoleStoreMutate('populationRead', {});
  } catch {
    // expected: a pre-boot / refused owner handle has no assignment — the default is the truth
    return currentPopulationConfiguration();
  }
  // A malformed reply proves nothing: the value stays the unconfigured default AND the state stays
  // unknown, so a caller can never read a broken read as "the owner says there is no assignment".
  if (!result || typeof result !== 'object' || Array.isArray(result)
    || !Object.prototype.hasOwnProperty.call(result, 'population')) {
    return currentPopulationConfiguration();
  }
  const view = result.population;
  if (view === null) {
    // The owner ACTUALLY answered, and its own property is null: this is a genuine "no assignment".
    _known = true;
    return currentPopulationConfiguration();
  }
  _known = _applyView(view);
  return currentPopulationConfiguration();
}

function _requireOwner(ownerContext) {
  // The SAME authority boundary as lib/hub-role.js: an owner principal, never a peer body field, a
  // header, a query parameter or a shared pool token presented on loopback.
  if (!ownerContext || ownerContext.isOwner !== true || !String(ownerContext.principalId || '')) {
    const error = new Error('only the target owner may configure the population assignment');
    error.name = 'PopulationConfigurationError';
    error.code = 'not_owner';
    error.status = 403;
    throw error;
  }
  return String(ownerContext.principalId);
}

function _refusal(code, message, field) {
  const error = new Error(message);
  error.name = 'PopulationConfigurationError';
  error.code = code;
  error.status = statusForCode(code) || 500;
  if (field) error.field = field;
  return error;
}

/**
 * The owner's explicit configuration write. The caller supplies the SAME pool-wide snapshot for
 * every member — the assignment is a constant, never derived from this box's roster, and nothing is
 * auto-created: no implicit pool, no auto authority, no auto roots.
 */
async function setPopulationConfiguration(input = {}, ownerContext = {}) {
  _requireOwner(ownerContext);
  // The local CAS token is validated on its ORIGINAL type before any owner RPC: coercing here would
  // turn `'0'` or `undefined` into a revision the caller never named.
  const expectedRevision = input.expectedRevision;
  if (typeof expectedRevision !== 'number' || !Number.isSafeInteger(expectedRevision) || expectedRevision < 0) {
    throw _refusal('population_invalid', 'expectedRevision must be a non-negative safe integer', 'expectedRevision');
  }
  const assignment = validateAssignment(input.assignment);

  const poolId = activePoolId();
  if (!poolId) throw _refusal('population_pool_required', 'this machine has no active pool to assign a population for', 'poolId');
  if (poolId !== assignment.poolId) {
    throw _refusal('population_pool_mismatch', `assignment poolId ${assignment.poolId} is not this machine's pool ${poolId}`, 'poolId');
  }
  const known = knownIds();
  for (const id of assignment.coordinatorIds) {
    if (!known.has(id)) {
      throw _refusal('population_coordinator_unknown', `coordinator ${id} is not a registered enabled machine of this pool`, 'coordinatorIds');
    }
  }

  const db = _store();
  let result;
  try {
    result = await db.hubRoleStoreMutate('populationSet', { expectedRevision, assignment, at: Number(_deps.now()) || 0 });
  } catch (error) {
    throw withStatus(error);
  }
  _apply(result ? result.population : null);
  // A successful owner write is itself an answer: this box now KNOWS its configuration state.
  _known = true;
  // A listener is notified ONLY after the cache moved, so an observer always sees the configuration
  // it is being told about (and a refused write notifies nobody).
  if (_deps.onChanged) {
    try { _deps.onChanged(currentPopulationConfiguration()); } catch { /* expected: a listener failure never fails the write */ }
  }
  // relay-follows-coordinator: a second, independent listener (the phone-auth pull kick).
  if (_deps.afterChanged) {
    try { _deps.afterChanged(currentPopulationConfiguration()); } catch { /* expected: a listener failure never fails the write */ }
  }
  return { ...currentPopulationConfiguration(), replayed: !!(result && result.replayed === true) };
}

module.exports = {
  configure,
  load,
  currentPopulationConfiguration,
  // The read-time alias projection, exported so a caller that holds an assignment from another
  // source (a wire body, a test) reaches the SAME canonical view the seam publishes.
  canonicalCoordinatorIds,
  canonicalAssignment,
  configurationStateKnown,
  setPopulationConfiguration,
  selfInstanceId,
  activePoolId,
  assignmentDigest,
  validateAssignment,
  copyAssignment,
  _resetForTests,
  MAX_POPULATION_COORDINATORS,
  BUSINESS_STATUS,
};
