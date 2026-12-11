'use strict';

// The ACTUAL bounded population runtime — the leaf-initiated interest/admission
// protocol that keeps background population work linear in N, plus the production transport that
// carries it.
//
// WHAT THIS MODULE IS NOT. No election, no quorum, no roster fanout, no catalog, no vector, no
// copy, no mesh, no role/responsibility migration and no per-device asymmetric proof. The existing
// SHARED POOL CREDENTIAL remains the only symmetric trust boundary: an admission is a
// bounded liveness fact ("this authenticated pool member renewed its interest"), never an
// authorization grant and never a claim about which box is "primary". Consuming the admitted ids
// (probe/catalog/legacy-outbox gating) is a LATER chunk and is deliberately not wired here.
//
// THE SHAPE OF THE BOUND. One owner-pinned assignment names at most two population
// coordinators. Every machine renews a constant-size interest to `roots - self` (0, 1 or 2 network
// calls per round), and a coordinator admits only the authenticated registered members whose
// interest carries ITS OWN current assignment digest. A stable assignment therefore permits at most
// 2(N-1) directed control links and 2(N-1) admissions, independent of how many machines are
// promoted to access hub, and with no per-peer retry loop: a round starts at most once per
// ROUND_INTERVAL_MS of MONOTONIC time, whatever happens in it and whatever an owner edits.
//
// THREE INVARIANTS THIS FILE OWNS.
//   1. FAIL CLOSED. No configuration, invalid configuration, a pool id that is not the pool this
//      machine actually holds, `allowAmbient()` false, or ANY dependency that is missing or throws
//      means ZERO network calls and ZERO admissions. There is no trust-all fallback and no roster
//      fallback: an interest is only ever sent to a root the pinned assignment names, and a source
//      is only ever admitted because IT sent one.
//   2. CONSTANT BODY. The wire body is exactly `{v:1, assignmentDigest, targetInstanceId}` — no
//      URL, roster, vector, catalog, actor or payload. The lease is the fixed server constant
//      (90,000 ms); no caller-supplied time or TTL is ever read.
//   3. MONOTONIC TIME. Rate budget, leases and expiry all read `now()` (monotonic). A wall-clock
//      jump can neither prolong a lease nor bypass the rate bound, and no client timestamp is
//      trusted because none is on the wire.

const {
  MAX_POPULATION_COORDINATORS,
  validateAssignment,
  assignmentDigest,
  storedAssignmentDigest,
} = require('./population-contract');
const { createPeerTrafficAccounting } = require('./peer-traffic-accounting');
// The ONE spelling of the revision header, shared with the data/history transports so an
// interest and a page can never disagree about the name.
const { HEADER_REVISION } = require('./population-data-policy');
// The interest round dials a machine ROW URL (`http://<name>.localhost:<port>` for an
// SSH-forwarded row) — a name that listens on this host's 127.0.0.1 but does not resolve on macOS
// (measured ENOTFOUND). Same rewrite as the three other choke points; pure leaf, no cycle.
const { loopbackDialUrl } = require('./loopback-dial');
// The LINK
// transport. A box cannot dial its hub (the hub dials boxes), so an interest bound for the hub this
// box holds a hub-bridge CONTROL link to travels over that link instead of a URL dial. The helpers
// live in a module that requires NOTHING (its handles are installed at load — see the bottom of this
// file and lib/population-readthrough.js), so this module's own require graph is unchanged.
const populationLink = require('./hub-bridge-population-ops');

const INTEREST_VERSION = 1;
// The globally rate-bounded round start (a stable assignment never renews faster than this).
const ROUND_INTERVAL_MS = 30000;
// The FIXED server lease. Not a caller time, not a TTL, not configurable per request.
const LEASE_MS = 90000;
const MAX_TARGETS = MAX_POPULATION_COORDINATORS;
const MAX_ID_LENGTH = 160;
// Non-empty, at most MAX_ID_LENGTH, no whitespace at all — the id shape lib/population-contract.js
// enforces, applied here to a source id that arrives from the wire.
const ID_RE = /^\S{1,160}$/;
const REQUEST_MAX_BYTES = 1024;
const RESPONSE_MAX_BYTES = 4096;
const TRANSPORT_DEADLINE_MS = 15000;
// (the interest-relay fix): the TRANSPORT-CLASS refusals of the
// DIRECT dial — the ones that prove nothing reached the target, so the same interest may still be
// carried one hop through the linked hub (`relay.population.interest`). A typed answer from a peer
// (any `population_*` code the receiver named) is deliberately NOT here: it is FINAL.
const RELAY_FALLBACK_CODES = Object.freeze([
  'population_transport_failed',
  'population_transport_unavailable',
  'population_target_invalid',
]);
// Retained CURRENT, unexpired ACKs (monotonic `expiresAt`), for `admissionReady` and diagnostics.
// The bound is the protocol bound, never N.
const MAX_ACKS = 2;
// Last attempt outcomes kept for diagnostics. Bounded, ids and codes only — never a URL or a stack.
const MAX_ATTEMPT_LOG = 8;
// A hard ceiling on the admission map, on top of "registered sources only". Defensive, not a
// protocol number: the registry check already bounds the map.
const MAX_ADMISSIONS = 1024;
const INTEREST_PATH = '/api/population/interest';
// The CLOSED allowlist of hub-role states in which this machine coordinates.
// It is an allowlist on purpose: `draining`, `box`, `failed`, `unconfigured` AND every state this
// file has never heard of refuse, so a future/typoed role state fails closed rather than silently
// admitting the fleet. "promoting" admits because promotion has already reconciled interests.
const COORDINATOR_STATES = Object.freeze(['promoting', 'ready', 'degraded']);
// The one digest shape this protocol speaks: SHA-256 hex (what lib/population-contract.js produces).
const DIGEST_RE = /^[0-9a-f]{64}$/;
// The one REVISION shape — the canonical decimal of a positive safe integer. The same rule
// lib/population-data-policy.js applies, so an interest and a data page never disagree about it.
const REVISION_RE = /^[1-9][0-9]*$/;

// The business code -> HTTP status map for this family. A refusal is NAMED: the handler maps the
// code straight to a status and never republishes an internal message.
const BUSINESS_STATUS = Object.freeze({
  population_peer_required: 401,
  population_source_invalid: 400,
  population_source_self: 400,
  population_source_unknown: 403,
  population_interest_invalid: 400,
  population_revision_invalid: 400,
  population_assignment_mismatch: 409,
  // The two revision-fencing answers a receiver sends (same names lib/population-contract.js
  // declares). They are repeated here because `statusForCode` reads THIS table only.
  population_moved: 409,
  population_assignment_newer: 409,
  population_setup_required: 409,
  population_role_unavailable: 409,
  population_ambient_disabled: 409,
  population_capacity_reached: 503,
  population_request_invalid: 400,
  population_request_too_large: 413,
  population_target_invalid: 502,
  population_transport_failed: 502,
  population_transport_unavailable: 503,
  population_redirect_refused: 502,
  population_response_invalid: 502,
  population_response_too_large: 502,
  population_interest_refused: 502,
  population_cancelled: 409,
  population_ack_expired: 409,
  population_clock_unavailable: 503,
  population_deadline_exceeded: 504,
});

function statusForCode(code) {
  return BUSINESS_STATUS[String(code || '')] || 0;
}

function refusal(code, extra) {
  const out = { ok: false, code: String(code), status: statusForCode(code) || 500 };
  if (extra) Object.assign(out, extra);
  return out;
}

/**
 * A CLOSED attempt/reason code for diagnostics. Anything a transport or a peer invents that is not in
 * this file's own vocabulary is flattened to the generic transport failure, so a snapshot can never
 * echo an attacker-controlled string (a URL, a token, a stack fragment) back to a reader.
 */
function safeAttemptCode(code, ok) {
  if (ok === true) return 'ok';
  const value = String(code || '');
  if (value === 'population_configuration_changed') return value;
  return Object.prototype.hasOwnProperty.call(BUSINESS_STATUS, value) ? value : 'population_transport_failed';
}

function isPlainObject(value) {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

/** Call an injected dependency; a missing or THROWING dep reads as its fail-closed fallback. */
function _invoke(deps, name, args, fallback) {
  const fn = deps ? deps[name] : null;
  if (typeof fn !== 'function') return fallback;
  try { return fn(...args); } catch { return fallback; }
}

function _defaultDeps() {
  return {
    configuration: () => ({ configured: false, revision: 0, assignment: null, updatedAt: 0 }),
    selfInstanceId: () => '',
    poolId: () => '',
    role: () => ({ configured: false, enabled: false, state: 'unconfigured', revision: 0 }),
    machineRow: () => null,
    allowAmbient: () => false,
    now: () => performance.now(),
    wallNow: () => Date.now(),
    sendInterest: async () => refusal('population_transport_unavailable'),
    setIntervalFn: (fn, ms) => setInterval(fn, ms),
    clearIntervalFn: (handle) => clearInterval(handle),
    onAdmissionsChanged: null,
    // Called once when this machine learns from a peer that it has been superseded.
    onSuperseded: null,
    // The
    // member's roster sync rides THIS 30 s round — one optional hook, called once per round, so the
    // design adds no timer of its own. Absent by default (a harness, or a build without the sync).
    rosterTick: null,
  };
}

/** Keep only own, defined keys — a `null` dep is a missing dep (fail closed), not an override. */
function _normalizeDeps(input) {
  const out = {};
  if (!isPlainObject(input)) return out;
  for (const key of Object.keys(input)) {
    if (input[key] !== undefined) out[key] = input[key];
  }
  return out;
}

/** A machine row is a source/target only when it is the row we asked for and is enabled. */
function rowIsEnabled(row, instanceId) {
  if (!isPlainObject(row)) return false;
  if (String(row.instanceId || '') !== String(instanceId)) return false;
  return row.enabled !== false && Number(row.enabled) !== 0;
}

/**
 * The ONE ambient context — resolved per call, never cached:
 *   {assignment, digest, self, roots}
 * or `null` when the machine must do ZERO ambient work (unconfigured, invalid assignment, a pool id
 * that is not the pool this machine actually holds, allowAmbient() false, or no self identity).
 */
function readAmbientContext(deps) {
  const config = _invoke(deps, 'configuration', [], null);
  if (!isPlainObject(config) || config.configured !== true) return null;
  let assignment = null;
  try { assignment = validateAssignment(config.assignment); } catch { return null; } // expected: malformed reads as setup-required
  const pool = String(_invoke(deps, 'poolId', [], '') || '');
  if (!pool || pool !== assignment.poolId) return null; // a pool this machine does not hold is not a population
  // `self` is read BEFORE the ambient gate so an `allowAmbient` that needs to reason about this
  // machine's identity gets the SAME `{assignment, self}` the gate in server/init/13.js checks
  // (A dev instance may opt into a dev-only population, and that decision needs both).
  const self = String(_invoke(deps, 'selfInstanceId', [], '') || '');
  if (_invoke(deps, 'allowAmbient', [{ assignment, self }], false) !== true) return null;
  if (!ID_RE.test(self)) return null;
  // The configuration view's AUTHORITY digest — over the ids a local re-key
  // never touches — else today's hash of the assignment it was handed.
  return { assignment, digest: storedAssignmentDigest(config), self, roots: [...assignment.coordinatorIds] };
}

function _roleAllowsCoordinator(deps) {
  const role = _invoke(deps, 'role', [], null);
  if (!isPlainObject(role) || role.enabled !== true) return false;
  // An unreadable/missing/unknown state is NOT a coordinating state (allowlist, never a denylist).
  return COORDINATOR_STATES.includes(String(role.state || ''));
}

/* ------------------------------------------------------------------------------------------------
 * THE ACTIVE FENCE.
 *
 * A machine handing the population to another one holds an ACTIVE `role:'source'` row — the fence.
 * It is the one fact that changes what this process answers: an OWN-ORIGIN request is told to move,
 * and a coordinator that a peer says has been superseded stops coordinating altogether.
 *
 * WHY THIS STATE IS MODULE-LEVEL. Two readers need the SAME answer with no await in between: the
 * receiver's classification (lib/population-data-receiver.js resolves `fence` per call and otherwise
 * falls back to this module's `currentFence()`), and the runtime's own admission readers below. A
 * per-instance copy would let a receiver and the runtime disagree inside one process.
 *
 * IT IS A CACHE, NEVER AN AUTHORITY. `refreshFence()` re-reads the durable row and the durable row is
 * what a restart trusts; nothing here invents, elects or adopts an assignment.
 * ---------------------------------------------------------------------------------------------- */

let _fence = null;
let _staleSeen = null;

/** The cached fence view `{switchId, targetId, finalRevision, reason}`, or null. Always a COPY. */
function currentFence() {
  return _fence ? { ..._fence } : null;
}

/** Set the cache immediately. Used by step-down now, and by the reconciler. */
function setFence(view) {
  _fence = isPlainObject(view) ? { ...view } : null;
  return currentFence();
}

/**
 * The cache value for ONE stored switch row. A `source` row IS a fence, so an empty reason
 * reads as `'switch'` — only an explicit `'superseded'` says the machine has stepped down.
 */
function fenceFromRow(row) {
  if (!isPlainObject(row)) return null;
  return {
    switchId: String(row.switchId || ''),
    targetId: String(row.targetId || ''),
    finalRevision: Number.isSafeInteger(row.finalRevision) ? row.finalRevision : null,
    reason: String(row.reason || '') || 'switch',
  };
}

/**
 * Does the ACTIVE fence already cover a peer's `population_moved` naming
 * `primaryInstanceId` at `assignmentRevision`? True only for a PLANNED (`'switch'`) fence whose target
 * IS that name and whose final revision is at or above the reply's — i.e. this machine is already
 * moving to exactly that box at exactly that revision, so the reply is not news.
 *
 * A `'superseded'` fence is never coverage (that machine has already stopped serving), and a fence
 * naming a DIFFERENT target or carrying a LOWER final revision is not coverage either: both fall
 * through to the step-down in `noteRefusal`.
 */
function _plannedFenceCovers(primaryInstanceId, assignmentRevision) {
  if (!_fence || _fence.reason === 'superseded') return false;
  if (String(_fence.targetId || '') !== primaryInstanceId) return false;
  const finalRevision = Number(_fence.finalRevision);
  return Number.isSafeInteger(finalRevision) && finalRevision >= assignmentRevision;
}

/**
 * The coordinator context: the ambient context PLUS "this machine really is an enabled, non-draining
 * coordinator of that assignment". Anything less admits nobody.
 *
 * A machine holding a `'superseded'` fence is NOT a coordinator — it admits nobody and feeds
 * no replica until it applies the newer assignment. A `'switch'` fence deliberately does NOT null the
 * context: the outgoing primary keeps its outbound feed (and its replica senders) until the
 * orchestrator has seen coverage.
 */
function readCoordinatorContext(deps) {
  if (_fence && _fence.reason === 'superseded') return null;
  const ctx = readAmbientContext(deps);
  if (!ctx || !ctx.roots.includes(ctx.self)) return null;
  if (!_roleAllowsCoordinator(deps)) return null;
  return ctx;
}

/** Verify one ACK on its ORIGINAL types: v, identity, digest and the FIXED lease. */
function verifyAck(outcome, targetId, digest) {
  if (!isPlainObject(outcome)) return null;
  const ack = isPlainObject(outcome.ack) ? outcome.ack : outcome;
  if (outcome.ok !== true) return null;
  if (ack.ok !== true || ack.v !== INTEREST_VERSION) return null;
  if (typeof ack.instanceId !== 'string' || ack.instanceId !== String(targetId)) return null;
  if (typeof ack.assignmentDigest !== 'string' || ack.assignmentDigest !== String(digest)) return null;
  if (ack.leaseMs !== LEASE_MS) return null;
  return { instanceId: ack.instanceId, assignmentDigest: ack.assignmentDigest, leaseMs: ack.leaseMs };
}

/**
 * The small DI runtime. Everything it needs arrives as a function; nothing in this file imports the
 * DB, the hub-role cache or the manifest (composition injects them, so a lib dependency cycle stays
 * closed and a lib module never reaches back into server state).
 */
function createPopulationRuntime(initialDeps = {}) {
  let deps = { ..._defaultDeps(), ..._normalizeDeps(initialDeps) };
  // Renewal/rate state lives HERE, in the closure: `configure()` merges deps and never replaces the
  // runtime, so a configuration edit cannot reset the round budget.
  let lastRoundStartedAt = null;
  let roundInFlight = null;
  // The CANCELLATION EPOCH: bumped by stop() only. It is deliberately NOT the rate budget — a
  // restart must never refund a round, and a cancelled round must never adopt the answer it was
  // already awaiting.
  let generation = 0;
  let running = false;
  let timer = null;
  const admissions = new Map(); // peerId -> { expiresAt, assignmentDigest }
  const acks = new Map(); // targetId -> { instanceId, assignmentDigest, leaseMs, observedAt }
  let attempts = [];

  const _dep = (name, args, fallback) => _invoke(deps, name, args, fallback);

  function _now() {
    const value = Number(_dep('now', [], NaN));
    return Number.isFinite(value) ? value : null;
  }

  function _wall() {
    const value = Number(_dep('wallNow', [], NaN));
    return Number.isFinite(value) ? Math.trunc(value) : 0;
  }

  function _notify(ids) {
    const listener = deps.onAdmissionsChanged;
    if (typeof listener !== 'function') return;
    // Read the map DIRECTLY, never through admittedPeerIds() — an observer notification must not
    // re-enter the sweep that is already in progress.
    const current = Array.isArray(ids) ? [...ids] : [...admissions.keys()].sort();
    try { listener(current); } catch { /* expected: a listener failure never fails the protocol */ }
  }

  /**
   * The last recorded attempt at THIS target,
   * or null. The attempt log is short (MAX_ATTEMPT_LOG) and append-ordered, so a backwards scan is the
   * whole lookup — the streak below reads it rather than keeping a second per-target map.
   */
  function _lastAttemptFor(targetId) {
    for (let index = attempts.length - 1; index >= 0; index -= 1) {
      if (attempts[index].targetId === targetId) return attempts[index];
    }
    return null;
  }

  function _recordAttempt(targetId, ok, code) {
    const id = String(targetId || '');
    const succeeded = ok === true;
    // The per-target STREAK a coordinator lane has failed to reach this box — 0 on an ok, and the
    // previous entry's own streak + 1 on a failure (a target never seen before starts at 1). It is what
    // the Machines card reads to say the row is reachable yet its coordinator sync is not working; it
    // never changes the entry's other fields or the round's verdict.
    const previous = _lastAttemptFor(id);
    // An entry without the field (none is written today) counts as a streak of 0 — never NaN.
    const priorFailures = previous && Number.isFinite(previous.consecutiveFailures) ? previous.consecutiveFailures : 0;
    attempts.push({
      targetId: id,
      ok: succeeded,
      code: safeAttemptCode(code, succeeded),
      consecutiveFailures: succeeded ? 0 : priorFailures + 1,
      at: _wall(),
    });
    if (attempts.length > MAX_ATTEMPT_LOG) attempts = attempts.slice(-MAX_ATTEMPT_LOG);
  }

  /** Keep only admissions that are unexpired, still registered, and on the CURRENT digest. */
  function _sweepAdmissions(ctx) {
    const before = admissions.size;
    if (!ctx) {
      admissions.clear();
      if (before) _notify([]);
      return [];
    }
    const now = _now();
    const ids = [];
    for (const [peerId, entry] of admissions) {
      const stale = now === null
        || entry.assignmentDigest !== ctx.digest
        || entry.expiresAt <= now
        || !rowIsEnabled(_dep('machineRow', [peerId], null), peerId);
      if (stale) admissions.delete(peerId);
      else ids.push(peerId);
    }
    if (admissions.size !== before) _notify(ids);
    return ids.sort();
  }

  /**
   * Drop every ACK that is no longer a live observation: the assignment moved, the lease the server
   * granted has RUN OUT on the monotonic clock, or the target is no longer a registered enabled row
   * (a root that went down or was disabled cannot stay "acknowledged" forever). Returns the surviving
   * target ids, sorted — a copy.
   */
  function _sweepAcks(ctx) {
    const now = _now();
    for (const [targetId, ack] of acks) {
      const stale = !ctx || now === null
        || ack.assignmentDigest !== ctx.digest
        || ack.expiresAt <= now
        || !rowIsEnabled(_dep('machineRow', [targetId], null), targetId);
      if (stale) acks.delete(targetId);
    }
    return [...acks.keys()].sort();
  }

  /**
   * Adopt one verified ACK, or return the NAMED reason it was refused (`null` = adopted).
   *
   * THE LEASE IS ANCHORED AT THE REQUEST, NOT AT THE ANSWER. The root starts its 90 s interest lease
   * when the request reaches it, so a slow response can only mean the local observation is OLDER than
   * 90 s — never newer. `expiresAt` is therefore `sentAt (the monotonic instant the request left this
   * machine) + LEASE_MS`, and an ACK that arrives at or after that instant is refused: a 15 s response
   * can never buy a 105 s acknowledgement. `observedAt` is a WALL stamp for the reader only — no
   * wall-clock value ever decides adoption or expiry.
   */
  function _adoptAck(ack, sentAt, pinnedGeneration) {
    if (pinnedGeneration !== generation) return 'population_cancelled'; // the stop fence, re-checked here
    if (typeof sentAt !== 'number' || !Number.isFinite(sentAt)) return 'population_clock_unavailable';
    const now = _now();
    if (now === null) return 'population_clock_unavailable';
    const expiresAt = sentAt + ack.leaseMs;
    if (now >= expiresAt) return 'population_ack_expired';
    // A late ACK for an assignment this machine no longer holds is DISCARDED, never adopted.
    const current = readAmbientContext(deps);
    if (!current || current.digest !== ack.assignmentDigest) return 'population_configuration_changed';
    acks.set(ack.instanceId, {
      instanceId: ack.instanceId,
      assignmentDigest: ack.assignmentDigest,
      leaseMs: ack.leaseMs,
      expiresAt,
      observedAt: _wall(),
    });
    while (acks.size > MAX_ACKS) acks.delete(acks.keys().next().value);
    return null;
  }

  /**
   * `admissionReady` is NOT "the fleet is ready" and NOT "catalogs/data are ready" (a LATER
   * lifecycle controller owns the real role/readiness transition). It is exactly: this machine holds
   * a CURRENT verified, UNEXPIRED acknowledgement from every root it must renew to, and — when this
   * machine is itself one of those roots — its own role currently allows coordinating. An
   * unreachable root has no ACK, so it can never be reported ready.
   */
  function _admissionReady(ambient, liveAckTargets) {
    if (!ambient) return false;
    const peers = ambient.roots.filter((id) => id !== ambient.self);
    if (!peers.every((id) => liveAckTargets.includes(id))) return false;
    if (ambient.roots.includes(ambient.self)) return _roleAllowsCoordinator(deps);
    return true;
  }

  function admittedPeerIds() {
    return _sweepAdmissions(readCoordinatorContext(deps));
  }

  /**
   * The O(1) per-target admission predicate a send-time caller uses.
   * It reads ONE map entry against the CURRENT coordinator context — it never enumerates the map —
   * and applies exactly the guards `_sweepAdmissions` applies (current digest, unexpired monotonic
   * lease, still a registered enabled source). A non-coordinator, a missing/expired entry or a
   * disabled/vanished source is false, and this call MUTATES NOTHING: a live revocation check must
   * never be the thing that prunes the map under another caller's feet.
   */
  function isAdmittedPeer(peerId) {
    const id = typeof peerId === 'string' ? peerId : '';
    if (!ID_RE.test(id)) return false;
    const entry = admissions.get(id);
    if (!entry) return false;
    const ctx = readCoordinatorContext(deps);
    if (!ctx) return false;
    const now = _now();
    if (now === null) return false;
    if (entry.assignmentDigest !== ctx.digest || entry.expiresAt <= now) return false;
    return rowIsEnabled(_dep('machineRow', [id], null), id);
  }

  /**
   * The BULK-replica recipients — at most ONE standby, or `[]`.
   *
   * The bulk engines (the brain/conversation feed round, the legacy outbox loop) are the ones that
   * must not fan out to every admitted leaf, so this is DELIBERATELY narrower than
   * `admittedPeerIds()`: this machine must be the assignment's PRIMARY coordinator
   * (`self === roots[0]`), and its one standby (`roots[1]`) must be CURRENTLY admitted right now.
   * No standby, not the primary, or a standby whose interest lapsed all read `[]`.
   *
   * INTERIM: this gates the old bulk engines to primary→standby only. A later change must subsequently
   * implement the own-origin leaf upload and the ONE shared standby feed — this file does not
   * pretend either exists today.
   */
  function bulkReplicaPeerIds() {
    const ctx = readCoordinatorContext(deps);
    if (!ctx) return [];
    if (ctx.self !== ctx.roots[0]) return [];
    const standby = ctx.roots[1];
    if (!standby) return [];
    return isAdmittedPeer(standby) ? [standby] : [];
  }

  function isBulkReplicaPeer(peerId) {
    const id = typeof peerId === 'string' ? peerId : '';
    if (!id) return false;
    return bulkReplicaPeerIds().includes(id);
  }

  function snapshot() {
    const ambient = readAmbientContext(deps);
    const coordinator = readCoordinatorContext(deps);
    const admittedIds = _sweepAdmissions(coordinator);
    const ackTargets = _sweepAcks(ambient);
    return {
      // `configured` is CONFIGURATION ONLY (a valid assignment for the pool this box holds). It is
      // deliberately not called "ready": see `admissionReady` below.
      configured: !!ambient,
      coordinator: !!coordinator,
      admissionReady: _admissionReady(ambient, ackTargets),
      revision: ambient ? ambient.assignment.revision : 0,
      assignmentDigest: ambient ? ambient.digest : null,
      roots: ambient ? [...ambient.roots] : [],
      self: ambient ? ambient.self : '',
      admittedCount: admittedIds.length,
      admittedPeerIds: admittedIds,
      acknowledgedTargets: ackTargets,
      acknowledgements: ackTargets.map((targetId) => ({ ...acks.get(targetId) })),
      lastRoundStartedAt,
      // The active fence this machine holds (or null) and the last stale reply a peer gave us.
      fence: currentFence(),
      staleSeen: _staleSeen ? { ..._staleSeen } : null,
      lastAttempts: attempts.map((entry) => ({ ...entry })),
      limits: {
        roundIntervalMs: ROUND_INTERVAL_MS,
        leaseMs: LEASE_MS,
        maxTargets: MAX_TARGETS,
        maxIdLength: MAX_ID_LENGTH,
        requestMaxBytes: REQUEST_MAX_BYTES,
        responseMaxBytes: RESPONSE_MAX_BYTES,
        transportDeadlineMs: TRANSPORT_DEADLINE_MS,
        version: INTEREST_VERSION,
      },
    };
  }

  /**
   * A coordinator admitting one authenticated source. The peer id comes from the HTTP auth context
   * (`req.ctmAuth.peerInstanceId`) — never from the body, a header or a query parameter — and the
   * body is checked on its ORIGINAL types. Every refusal happens BEFORE the admission map is
   * touched, so a refused interest cannot enroll, extend or evict anything.
   *
   * `options.assignmentRevision` is the caller's RAW `X-CTM-Population-Revision` header. It is
   * judged BEFORE the digest, with exactly the policy's rules — absent/empty is a legacy caller, a
   * malformed value is refused, and a lower/higher revision is answered `population_moved` /
   * `population_assignment_newer`. While a `'switch'` fence is active, every peer but the fence's
   * TARGET is answered `population_moved`; the target stays admitted on purpose, because
   * `bulkReplicaPeerIds()` must keep feeding it until the orchestrator has seen coverage.
   */
  function acceptInterest(peerId, body, options) {
    if (typeof peerId !== 'string' || !ID_RE.test(peerId)) return refusal('population_source_invalid');
    const ctx = readAmbientContext(deps);
    if (!ctx || !ctx.roots.includes(ctx.self)) return refusal('population_setup_required');
    if (!_roleAllowsCoordinator(deps)) return refusal('population_role_unavailable');

    if (peerId === ctx.self) return refusal('population_source_self');
    const row = _dep('machineRow', [peerId], null);
    if (!rowIsEnabled(row, peerId)) return refusal('population_source_unknown');

    if (!isPlainObject(body)) return refusal('population_interest_invalid');
    const keys = Object.keys(body);
    if (keys.length !== 3 || !keys.includes('v') || !keys.includes('assignmentDigest') || !keys.includes('targetInstanceId')) {
      return refusal('population_interest_invalid');
    }
    if (body.v !== INTEREST_VERSION) return refusal('population_interest_invalid');
    if (typeof body.targetInstanceId !== 'string' || body.targetInstanceId !== ctx.self) return refusal('population_interest_invalid');

    // The assignment revision, before any digest — the same three rules the
    // data policy applies, on the interest's own header.
    const opts = isPlainObject(options) ? options : {};
    const rawRevision = opts.assignmentRevision;
    if (rawRevision !== undefined && rawRevision !== null && rawRevision !== '') {
      if (typeof rawRevision !== 'string' || !REVISION_RE.test(rawRevision)) return refusal('population_revision_invalid');
      const wantedRevision = Number(rawRevision);
      if (!Number.isSafeInteger(wantedRevision) || wantedRevision < 1) return refusal('population_revision_invalid');
      if (wantedRevision < ctx.assignment.revision) {
        return refusal('population_moved', {
          primaryInstanceId: ctx.roots[0], assignmentRevision: ctx.assignment.revision,
        });
      }
      if (wantedRevision > ctx.assignment.revision) {
        return refusal('population_assignment_newer', { assignmentRevision: ctx.assignment.revision });
      }
    }

    // The active switch fence. EVERY peer but the target is told to move; the
    // target passes through to the ordinary admission below, so the drain keeps its feed.
    const fence = currentFence();
    if (fence && fence.reason === 'switch' && peerId !== fence.targetId) {
      return refusal('population_moved', {
        primaryInstanceId: fence.targetId, assignmentRevision: fence.finalRevision,
      });
    }

    if (typeof body.assignmentDigest !== 'string' || body.assignmentDigest !== ctx.digest) return refusal('population_assignment_mismatch');

    const now = _now();
    if (now === null) return refusal('population_setup_required');
    // Only a VALID interest reaches here, so the capacity decision is made against the LIVE map:
    // stale entries (expired lease, moved digest, disabled/missing source) are pruned first, so they
    // can never make a legitimate new source read as `population_capacity_reached`. An invalid
    // request still returns above this line, so it never mutates the map.
    _sweepAdmissions(ctx);
    if (!admissions.has(peerId) && admissions.size >= MAX_ADMISSIONS) return refusal('population_capacity_reached');
    // Replace the same peer's lease; there is no per-renewal history to grow.
    admissions.set(peerId, { expiresAt: now + LEASE_MS, assignmentDigest: ctx.digest });
    _notify();
    return {
      ok: true,
      ack: { ok: true, v: INTEREST_VERSION, instanceId: ctx.self, assignmentDigest: ctx.digest, leaseMs: LEASE_MS },
    };
  }

  /**
   * Re-read the ACTIVE fence from the durable switch store. Called at the
   * START of every renewal round, BEFORE any send, so a switch that just started on this machine is
   * honoured by the very next round. Any error KEEPS THE PREVIOUS VALUE: a store hiccup must never
   * silently un-fence a machine that is mid-switch.
   */
  async function refreshFence() {
    try {
      const hubRole = require('./hub-role');
      if (!hubRole || typeof hubRole.switchStoreCall !== 'function') return currentFence();
      const result = await hubRole.switchStoreCall('switchRead', { role: 'source', active: true });
      const rows = result && Array.isArray(result.rows) ? result.rows : [];
      _fence = fenceFromRow(rows[0]); // newest active source row, or null
      return currentFence();
    } catch {
      return currentFence(); // expected: an unreadable switch store keeps the previous fence
    }
  }

  /** Tell the optional listener (wrapped: a listener throw is REPORTED, never rethrown). */
  function _reportSuperseded(view) {
    const listener = deps.onSuperseded;
    if (typeof listener !== 'function') return;
    try { listener({ ...view }); } catch (error) {
      console.error('[population] onSuperseded listener failed:', (error && error.message) || error);
    }
  }

  /**
   * Record what a PEER answered. A `population_moved` that names SOMEONE ELSE,
   * while this machine is the primary (`roots[0]`) of its own current assignment, is the proof that a
   * newer assignment exists which this machine must stop serving: it writes its own `superseded`
   * `source` row — the fence — through the hub-role facade, caches it and tells the optional
   * listener. Every other refusal (including a `population_moved` naming THIS machine, a reply already
   * covered by this machine's own ACTIVE planned fence — see `_plannedFenceCovers` — and
   * any `population_assignment_newer`) only records `staleSeen`.
   *
   * NEVER ADOPTS AN ASSIGNMENT. Adopting one is an owner action, not a reply's side effect.
   * Never rejects: the caller is a protocol path that must not fail because a note failed.
   */
  async function noteRefusal(input) {
    const data = isPlainObject(input) ? input : {};
    const code = String(data.code || '');
    const assignmentRevision = Number.isSafeInteger(data.assignmentRevision) ? data.assignmentRevision : null;
    const primaryInstanceId = typeof data.primaryInstanceId === 'string' ? data.primaryInstanceId : '';
    const from = typeof data.from === 'string' ? data.from : '';
    const at = _wall();
    _staleSeen = { code, assignmentRevision, primaryInstanceId, from, at };
    const staleSeen = () => ({ ..._staleSeen });

    if (code !== 'population_moved') return { ok: true, steppedDown: false, staleSeen: staleSeen() };
    // A `superseded:<revision>` switch id must be a real id, and step (4c) of the policy is the only
    // place a revision can come from — a malformed one is recorded and stops here.
    if (assignmentRevision === null || assignmentRevision < 1) {
      return { ok: true, steppedDown: false, staleSeen: staleSeen() };
    }
    const ctx = readCoordinatorContext(deps);
    // "I am the primary of my OWN current assignment" — a superseded fence already reads as no
    // context, which is exactly why a repeat reply cannot step down twice.
    if (!ctx || ctx.self !== ctx.roots[0]) return { ok: true, steppedDown: false, staleSeen: staleSeen() };
    if (!primaryInstanceId || primaryInstanceId === ctx.self) {
      return { ok: true, steppedDown: false, staleSeen: staleSeen() };
    }
    // A PLANNED switch's own active fence already covers this refusal. When this
    // machine was fenced BY a switch it is still conducting, a peer's `population_moved` naming that
    // fence's target at (or below) the fence's final revision is not news: the machine is already
    // moving to exactly that box at exactly that revision.
    //
    // WHY THIS MATTERS. Writing a `superseded` source row here would publish a
    // SECOND, newer active row; `switchRead` orders active rows `created_at DESC`, so the planner
    // (`lib/coordinator-switch.js` `planFenced`, which requires `facts.sourceFence.switchId ===
    // op.switchId`) would never see its own switchId again, re-issue `fenceSource` on every tick and
    // never reach the final fan-out to the remaining machines — a deadlock.
    //
    // WHY THE CACHED `_fence` IS THE RIGHT SOURCE HERE. `readCoordinatorContext` ABOVE already decided
    // on this same view, so refreshing it here would let two decisions inside one call disagree. The
    // cache is kept current by the very route that writes the durable row
    // (`lib/api/coordinator-switch.js#handleFence` → `setFence`) and by `refreshFence()` at the start
    // of every interest round; and because the ONLY writer of `superseded` rows is this function
    // (which refreshes the cache in the same call), the cache can never present a live planned fence
    // beside a durable `superseded` row. A stale/null cache can therefore only FAIL TO SUPPRESS —
    // i.e. it reproduces the pre-fix step-down below, never a wrong suppression.
    //
    // WHY THE COORDINATOR CONTEXT MUST STAY NON-NULL FOR A `'switch'` FENCE: the outgoing primary
    // keeps feeding its drain (its outbound replica senders) until the orchestrator has seen coverage.
    // That deliberate choice in `readCoordinatorContext` is exactly why a machine can reach this line
    // at all — its own planned fence, not a peer's reply, is the authority on where the population is
    // going.
    if (_plannedFenceCovers(primaryInstanceId, assignmentRevision)) {
      return { ok: true, steppedDown: false, staleSeen: staleSeen(), coveredBy: _fence.switchId };
    }
    const view = {
      switchId: `superseded:${assignmentRevision}`,
      targetId: primaryInstanceId,
      finalRevision: assignmentRevision,
      reason: 'superseded',
    };
    let stored = true;
    try {
      const hubRole = require('./hub-role');
      if (!hubRole || typeof hubRole.switchStoreCall !== 'function') {
        stored = false;
      } else {
        await hubRole.switchStoreCall('switchStart', {
          switchId: view.switchId,
          role: 'source',
          kind: 'switch',
          poolId: ctx.assignment.poolId,
          orchestratorId: ctx.self,
          oldPrimaryId: ctx.self,
          targetId: primaryInstanceId,
          priorIds: [...ctx.roots],
          baseRevision: Number(ctx.assignment.revision) || 0,
          finalRevision: assignmentRevision,
          phase: 'fenced',
          reason: 'superseded',
          details: { from, at },
          at,
        });
      }
    } catch (error) {
      // A failed WRITE is not a failed decision: the machine has already learned it may not keep
      // serving, so the fence cache is set below either way. Reported, never rethrown.
      stored = false;
      console.error('[population] step-down fence write failed:', (error && error.message) || error);
    }
    setFence(view);
    _reportSuperseded(view);
    return { ok: stored, steppedDown: true, fence: currentFence(), staleSeen: staleSeen() };
  }

  async function _runRound(ctx, pinnedGeneration) {
    const targets = ctx.roots.filter((id) => id !== ctx.self).slice(0, MAX_TARGETS);
    const results = [];
    for (const targetId of targets) {
      // (1) CANCELLED BEFORE THE SEND: a stop() that landed while we were between targets must not
      // open a new one.
      if (generation !== pinnedGeneration) {
        _recordAttempt(targetId, false, 'population_cancelled');
        results.push({ targetId, ok: false, code: 'population_cancelled' });
        break;
      }
      // Re-read the CURRENT snapshot before EVERY send: a configuration edit mid-round aborts the
      // remainder (and is never answered by pulling in a third, replacement target).
      const current = readAmbientContext(deps);
      if (!current || current.digest !== ctx.digest) {
        _recordAttempt(targetId, false, 'population_configuration_changed');
        results.push({ targetId, ok: false, code: 'population_configuration_changed' });
        break;
      }
      if (!rowIsEnabled(_dep('machineRow', [targetId], null), targetId)) {
        _recordAttempt(targetId, false, 'population_target_invalid');
        results.push({ targetId, ok: false, code: 'population_target_invalid' });
        continue; // a missing/disabled registered target is SKIPPED, never replaced
      }
      // The body is a constant: this machine's pinned digest and the ONE target id. No URL, no
      // roster, no vector, no catalog, no actor, no payload.
      const body = { v: INTEREST_VERSION, assignmentDigest: ctx.digest, targetInstanceId: targetId };
      // The lease starts HERE — the monotonic instant the request is handed to the transport. A
      // missing/invalid clock is a fail-closed refusal, never "now" and never a wall-clock value.
      const sentAt = _now();
      if (sentAt === null) {
        _recordAttempt(targetId, false, 'population_clock_unavailable');
        results.push({ targetId, ok: false, code: 'population_clock_unavailable' });
        break;
      }
      let outcome;
      // The round's own revision rides alongside the constant body — the transport turns it
      // into the `X-CTM-Population-Revision` header and never invents one of its own.
      try {
        outcome = await _dep('sendInterest', [
          targetId, body, { assignmentRevision: String(ctx.assignment.revision) },
        ], refusal('population_transport_unavailable'));
      } catch { outcome = refusal('population_transport_failed'); } // a throwing transport is a failure, never a crash
      // (1b) A peer that answers "the population moved" (or that the receiver is
      // older) is the ONE place a primary learns a newer assignment exists. The note is taken BEFORE
      // the ACK is judged, and before the cancellation re-check, because it is a fact about the peer's
      // answer either way; it never adopts an assignment.
      const peerCode = String((outcome && outcome.code) || '');
      if (peerCode === 'population_moved' || peerCode === 'population_assignment_newer') {
        const moved = isPlainObject(outcome.movedTo) ? outcome.movedTo : {};
        await noteRefusal({
          code: peerCode,
          primaryInstanceId: typeof moved.primaryInstanceId === 'string' ? moved.primaryInstanceId : '',
          assignmentRevision: Number.isSafeInteger(moved.assignmentRevision)
            ? moved.assignmentRevision
            : (Number.isSafeInteger(outcome.newerRevision) ? outcome.newerRevision : null),
          from: targetId,
        });
      }
      // (2) CANCELLED WHILE THE ANSWER WAS IN FLIGHT: the round we started is gone, so the ACK it was
      // waiting for must NOT be adopted (no late refill of the acknowledgement set) and no further
      // target may be dialled.
      if (generation !== pinnedGeneration) {
        _recordAttempt(targetId, false, 'population_cancelled');
        results.push({ targetId, ok: false, code: 'population_cancelled' });
        break;
      }
      const ack = verifyAck(outcome, targetId, ctx.digest);
      // `_adoptAck` owns the lease question (anchored at `sentAt`); when there is no ACK at all, the
      // transport's own named code is what we report.
      const refusalCode = ack
        ? _adoptAck(ack, sentAt, pinnedGeneration)
        : safeAttemptCode((outcome && outcome.code) || 'population_response_invalid', false);
      if (refusalCode === null) {
        _recordAttempt(targetId, true, 'ok');
        results.push({ targetId, ok: true, code: 'ok' });
        continue;
      }
      const code = safeAttemptCode(refusalCode, false);
      _recordAttempt(targetId, false, code);
      results.push({ targetId, ok: false, code });
      if (code === 'population_cancelled') break; // a cancelled round dials nothing else
    }
    return { ok: true, roundStartedAt: lastRoundStartedAt, digest: ctx.digest, targets: targets.map((id) => String(id)), results };
  }

  /**
   * One single-flight round, started at most once per ROUND_INTERVAL_MS of MONOTONIC time. The
   * budget is consumed the moment a round actually starts, so a failure (and a configuration edit)
   * cannot buy an extra attempt. A concurrent caller JOINS the in-flight round.
   */
  function tick() {
    if (roundInFlight) return roundInFlight;
    const ctx = readAmbientContext(deps);
    if (!ctx) return Promise.resolve({ ok: false, declined: 'not_configured' });
    const started = _now();
    if (started === null) return Promise.resolve({ ok: false, declined: 'not_configured' });
    if (lastRoundStartedAt !== null && started - lastRoundStartedAt < ROUND_INTERVAL_MS) {
      return Promise.resolve({ ok: false, declined: 'rate_limited' });
    }
    lastRoundStartedAt = started;
    // The generation is pinned for the whole round: stop() (or a later start()) bumps it, and every
    // send/adoption below re-checks it.
    const pinnedGeneration = generation;
    const run = (async () => {
      try {
        // The fence is refreshed at the START of the round, before any send, so a switch that
        // started on this machine is honoured by the very next round rather than the one after.
        await refreshFence();
        const round = await _runRound(ctx, pinnedGeneration);
        // The roster sync rides the SAME round, AFTER it — an interest
        // never waits on a directory read, and this module starts no timer of its own. A missing hook
        // is a no-op; a refused/failed sync is REPORTED, never thrown into (or out of) the round.
        const synced = _dep('rosterTick', [], null);
        if (synced && typeof synced.then === 'function') {
          try {
            await synced;
          } catch (error) {
            console.error('[population] roster sync failed:', (error && error.message) || error);
          }
        }
        return round;
      } finally { roundInFlight = null; }
    })();
    roundInFlight = run;
    return run;
  }

  function start() {
    if (running) return;
    running = true;
    timer = _dep('setIntervalFn', [() => { void tick(); }, ROUND_INTERVAL_MS], null);
    if (timer && typeof timer.unref === 'function') timer.unref();
    // An immediate boot round is safe by construction: an unready machine has no ambient context, so
    // this is a no-op that consumes no rate budget. "No work before boot readiness" is a property of
    // the context, not of the caller's timing.
    void tick();
  }

  /**
   * Stop: clear the timer and every admission/ACK, and BUMP THE CANCELLATION EPOCH so any round still
   * in flight (its `sendInterest` awaited right now) can neither adopt the answer it was waiting for
   * nor dial another target. The ROUND BUDGET IS DELIBERATELY NOT RESET — a restart loop must not
   * become a renewal loop — and the epoch is a separate counter from that budget, so neither a
   * `stop()` nor a following `start()` ever refunds a round.
   */
  function stop() {
    running = false;
    generation += 1;
    if (timer !== null) {
      _dep('clearIntervalFn', [timer], null);
      timer = null;
    }
    admissions.clear();
    acks.clear();
  }

  function configure(next = {}) {
    // Merge — never replace — so the object identity (and the rate budget above) survives churn.
    deps = { ...deps, ..._normalizeDeps(next) };
  }

  return {
    configure, tick, acceptInterest, admittedPeerIds, isAdmittedPeer, bulkReplicaPeerIds, isBulkReplicaPeer,
    snapshot, start, stop, isRunning: () => running,
    // (the active fence): the same module-level cache the policy-side readers use, reached
    // through the runtime so a caller needs exactly one handle.
    currentFence, setFence, refreshFence, noteRefusal,
    staleSeen: () => (_staleSeen ? { ..._staleSeen } : null),
  };
}

// ------------------------------------------------------------------------------------------------
// The shared selector resolution every ambient SENDER uses.
//
// Presence is the whole contract: an OMITTED selector (`undefined`/`null`) keeps the
// caller's existing standalone explicit-demand/diagnostic behaviour; ANYTHING present — including
// `[]` — is a scope, and `[]` NEVER means "all". A live getter is resolved per call and must return
// an array: a malformed, throwing or non-array answer reads as NONE (zero targets), never as
// unrestricted. Every entry is validated against the SAME id rule the runtime, the interest receiver
// and lib/population-contract.js use (`ID_RE`) and must ALREADY be a valid target id: trimming or
// truncating a padded/overlong entry would silently re-point the request at a DIFFERENT target the
// caller never named, so such an entry is DROPPED, never canonicalized. The optional predicate is
// applied LAST, per id, so a caller can re-check a live admission right before dispatch. This
// function is pure — it mutates nothing and returns a fresh array.
// ------------------------------------------------------------------------------------------------
function resolveAmbientTargetIds(selector, isAdmittedTarget) {
  if (selector === undefined || selector === null) return null; // omitted: caller keeps explicit demand
  let value = selector;
  if (typeof selector === 'function') {
    try { value = selector(); } catch { return []; } // a throwing getter is NONE, never unrestricted
  }
  if (!Array.isArray(value)) return [];
  const out = [];
  for (const raw of value) {
    // STRICT, ORIGINAL value only: `' box-1 '` and a 200-char id are NOT targets — dropping them is
    // the fail-closed answer, because trimming/slicing would dial an id the caller never supplied.
    if (typeof raw !== 'string' || !ID_RE.test(raw)) continue;
    if (out.includes(raw)) continue;
    out.push(raw);
  }
  if (typeof isAdmittedTarget !== 'function') return out;
  return out.filter((id) => {
    try { return isAdmittedTarget(id) === true; } catch { return false; }
  });
}

/**
 * One id's admission check: only an explicit `true` admits. A THROWING predicate reads as NOT
 * admitted (fail-closed), but an OMITTED one reads as ADMITTED **by design** — the caller's selector
 * is then the whole scope (the direct-diagnostic/explicit-demand contract), which is not the same
 * question as "is this peer in the live population?".
 */
function isAmbientTargetAllowed(id, isAdmittedTarget) {
  if (typeof isAdmittedTarget !== 'function') return true; // omitted => the selector IS the scope (explicit demand)
  try { return isAdmittedTarget(id) === true; } catch { return false; }
}

// ------------------------------------------------------------------------------------------------
// The production transport. It owns NO policy: the runtime decides WHO to call and WHAT the constant
// body is; this function only guarantees the FIXED request shape and the byte/deadline bounds.
// ------------------------------------------------------------------------------------------------

/**
 * A registered row's URL, reduced to `origin + INTEREST_PATH`. A row URL is an ORIGIN, never a
 * prefix to append to: userinfo, query, fragment AND any non-root path are refused outright (silently
 * re-rooting a row's path would turn this into a generic "POST anywhere the row names" primitive).
 */
function resolveInterestUrl(row, instanceId) {
  if (!rowIsEnabled(row, instanceId)) return null;
  const raw = String(row.url || '');
  if (!raw) return null;
  let parsed = null;
  try { parsed = new URL(raw); } catch { return null; } // expected: an unparseable row URL is not dialable
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
  if (parsed.username || parsed.password) return null; // never send the shared credential to a URL with userinfo
  if (parsed.search || parsed.hash) return null;
  if (parsed.pathname !== '/' && parsed.pathname !== '') return null; // an origin only — no root path, no base path
  return `${parsed.origin}${INTEREST_PATH}`;
}

/**
 * The ONE request body this protocol sends, validated on its ORIGINAL values before anything leaves
 * the process: exactly the three constant fields, `v === 1`, a SHA-256-hex digest, and a target that
 * IS the id we were asked to dial. (The receiver applies the same checks independently — this is the
 * sender's own fence, not a substitute for the receiver's.)
 */
function validateInterestBody(constantBody, targetId) {
  if (!isPlainObject(constantBody)) return false;
  const keys = Object.keys(constantBody);
  if (keys.length !== 3 || !keys.includes('v') || !keys.includes('assignmentDigest') || !keys.includes('targetInstanceId')) return false;
  if (constantBody.v !== INTEREST_VERSION) return false;
  if (typeof constantBody.targetInstanceId !== 'string' || constantBody.targetInstanceId !== targetId) return false;
  return typeof constantBody.assignmentDigest === 'string' && DIGEST_RE.test(constantBody.assignmentDigest);
}

function _classifyFetchError(error) {
  const code = String((error && (error.code || (error.cause && error.cause.code))) || '');
  const message = String((error && error.message) || '');
  if (code === 'ERR_INVALID_REDIRECT' || code === 'ERR_TOO_MANY_REDIRECTS' || /redirect/i.test(message)) {
    return 'population_redirect_refused';
  }
  return 'population_transport_failed';
}

async function cancelBody(body) {
  try {
    if (typeof body.cancel === 'function') await body.cancel();
    else if (typeof body.destroy === 'function') body.destroy();
  } catch { /* expected: a body that is already gone needs no cancelling */ }
}

/** Bounded stream read: the cap is enforced WHILE streaming, and the body is cancelled on breach. */
async function readCappedBody(response, limit) {
  const body = response && response.body;
  if (!body) return { ok: true, text: '', bytes: 0 };
  const chunks = [];
  let size = 0;
  try {
    for await (const chunk of body) {
      const buffer = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : Buffer.from(chunk);
      size += buffer.length;
      if (size > limit) {
        await cancelBody(body);
        return { ok: false, code: 'population_response_too_large', bytes: size };
      }
      chunks.push(buffer);
    }
  } catch {
    return { ok: false, code: 'population_response_invalid', bytes: size };
  }
  return { ok: true, text: Buffer.concat(chunks).toString('utf8'), bytes: size };
}

/**
 * createInterestTransport({machineRow, peerHeadersFor, selfInstanceId, fetch, accounting, now,
 * wallNow, setTimeoutFn, clearTimeoutFn}) returns `{sendInterest(targetId, constantBody, options)}`.
 *
 * The caller supplies only a TARGET ID, the constant body and the assignment revision it
 * believes is pinned; the path, the method, the headers and the limits are fixed HERE, so a caller can
 * never turn this into a generic credential-relay or a URL-fetching primitive. `accounting` is an
 * existing lib/peer-traffic-accounting.js instance (domain `control`, kind `checkpoint`) and covers
 * application JSON bytes only — not TLS framing.
 *
 * TWO LANES, ONE BODY (the interest-relay fix). (1) The linked hub is served over the CONTROL
 * link this box already holds. (2) Every other target keeps the DIRECT dial first and, on a
 * transport-class refusal with a linked hub available, is reached as `relay.population.interest` one
 * hop through that hub. The body is the same three constant fields on both lanes, and no lane can be
 * asked for anything but the target id the caller named.
 */
function createInterestTransport(options = {}) {
  const deps = {
    machineRow: () => null,
    peerHeadersFor: () => ({}),
    selfInstanceId: () => '',
    fetch: typeof fetch === 'function' ? fetch : null,
    // The box-side hub-bridge link client (lib/hub-bridge-box.js by default, resolved
    // lazily by lib/hub-bridge-population-ops.js). Injected here only so a test never opens a socket.
    linkClient: null,
    accounting: null,
    now: () => performance.now(),
    wallNow: () => Date.now(),
    setTimeoutFn: (fn, ms) => setTimeout(fn, ms),
    clearTimeoutFn: (handle) => clearTimeout(handle),
    ..._normalizeDeps(options),
  };

  function _account(peerId, direction, jsonBytes) {
    const accounting = deps.accounting;
    if (!accounting || typeof accounting.note !== 'function') return;
    try {
      accounting.note({ peerId, domain: 'control', direction, jsonBytes, frames: 1, kind: 'checkpoint' });
    } catch { /* expected: a refused counter note never fails the request */ }
  }

  /**
   * Interpret ONE link verdict as an interest outcome. The linked-hub lane and the RELAYED lane answer
   * with the same verdict shape (lib/hub-bridge-population-ops.js resolves the hub-bridge `call()`
   * result verbatim), so both read it HERE — one contract, never two.
   *
   * `{done:false}` is returned for exactly the verdicts that prove the frame was refused BEFORE
   * dispatch (LINK_PRE_DISPATCH_CODES), i.e. nothing ran on the hub and the caller may still keep its
   * pre-existing fallback. Everything else — an ACK, a typed refusal from `acceptInterest`, or a
   * post-dispatch transport code — is FINAL: an interest is never renewed twice in one round.
   */
  function _readLinkAnswer(verdict, id, sentBytes) {
    if (verdict.ok === true) {
      const result = isPlainObject(verdict.result) ? verdict.result : null;
      let replyBytes = 0;
      try {
        replyBytes = Buffer.byteLength(JSON.stringify(result === null ? null : result), 'utf8');
      } catch {
        replyBytes = 0; // expected: an unserialisable answer still counts as the request's bytes only
      }
      _account(id, 'sent', sentBytes);
      _account(id, 'received', replyBytes);
      if (result && result.ok === true && isPlainObject(result.ack)) return { done: true, outcome: { ok: true, ack: result.ack } };
      // The peer ran the interest and refused it (a typed code from `acceptInterest`, returned
      // verbatim by the op). That answer is FINAL — an interest is never renewed twice in one round.
      if (result && typeof result.code === 'string' && result.code) return { done: true, outcome: refusal(result.code) };
      return { done: true, outcome: refusal('population_response_invalid') };
    }
    if (populationLink.linkCallAccepted(verdict)) {
      return { done: true, outcome: refusal(safeAttemptCode(populationLink.linkVerdictCode(verdict), false)) };
    }
    return { done: false, outcome: null };
  }

  /**
   * The DIRECT dial: the pre-existing lane, unchanged. A registered row URL reduced to an origin, one
   * bounded POST of the constant body, one capped read, the fixed status/code mapping — and a
   * TRANSPORT-class refusal when nothing answered there (see RELAY_FALLBACK_CODES).
   */
  async function _dialDirect(id, payload, options) {
    const url = resolveInterestUrl(_invoke(deps, 'machineRow', [id], null), id);
    if (!url) return refusal('population_target_invalid');

    const fetchImpl = deps.fetch;
    if (typeof fetchImpl !== 'function') return refusal('population_transport_failed');
    const peerHeaders = _invoke(deps, 'peerHeadersFor', [id], null);
    // The interest carries the SAME revision header the data transport does, so a
    // receiver can fence an interest exactly as it fences a page. It is sent only when the caller
    // supplied a canonical positive-integer revision — a legacy caller sends no header at all.
    const opts = isPlainObject(options) ? options : {};
    const revision = typeof opts.assignmentRevision === 'string' && REVISION_RE.test(opts.assignmentRevision)
      ? opts.assignmentRevision
      : '';
    const headers = {
      'content-type': 'application/json',
      ...(isPlainObject(peerHeaders) ? peerHeaders : {}),
      ...(revision ? { [HEADER_REVISION]: revision } : {}),
    };

    let controller = null;
    let timedOut = false;
    let timerHandle = null;
    if (typeof AbortController === 'function') {
      controller = new AbortController();
      timerHandle = _invoke(deps, 'setTimeoutFn', [
        () => { timedOut = true; try { controller.abort(); } catch { /* expected: an already-aborted signal */ } },
        TRANSPORT_DEADLINE_MS,
      ], null);
    }
    // The deadline covers the WHOLE exchange — response headers AND the body — and the timer is not
    // cleared until the body has been read or cancelled (see the `finally` below).
    try {
      // Dial a <name>.localhost forward row on loopback (lib/loopback-dial.js)
      const response = await fetchImpl(loopbackDialUrl(url), {
        method: 'POST',
        headers,
        body: payload,
        // 'error' means a redirect is REFUSED, so the shared credential can never be replayed to a
        // Location a peer chose. One attempt only: no retry loop lives here or in the runtime.
        redirect: 'error',
        ...(controller ? { signal: controller.signal } : {}),
      });
      _account(id, 'sent', payload.length);
      const read = await readCappedBody(response, RESPONSE_MAX_BYTES);
      _account(id, 'received', read.bytes);
      // The deadline is checked BEFORE the read result is mapped: an abort that surfaced inside the
      // body read (readCappedBody reports `population_response_invalid` for any throw, including
      // AbortError) is still a DEADLINE, never a malformed answer.
      if (timedOut) return refusal('population_deadline_exceeded');
      if (!read.ok) return refusal(read.code);
      const status = Number(response && response.status) || 0;
      let parsed = null;
      try { parsed = read.text ? JSON.parse(read.text) : null; } catch { parsed = null; }
      if (parsed === null) return refusal('population_response_invalid');
      if (status !== 200 || parsed.ok !== true) return refusal(String(parsed.code || 'population_interest_refused'));
      return { ok: true, ack: parsed };
    } catch (error) {
      if (timedOut) return refusal('population_deadline_exceeded');
      return refusal(_classifyFetchError(error));
    } finally {
      if (timerHandle !== null) _invoke(deps, 'clearTimeoutFn', [timerHandle], null);
    }
  }

  async function sendInterest(targetId, constantBody, options) {
    const id = String(targetId || '');
    // The PHYSICAL cap first: the body is serialized and measured before any semantic check, so an
    // oversize body is `population_request_too_large` (413) whether or not its fields are also wrong.
    let payload;
    try { payload = Buffer.from(JSON.stringify(constantBody === undefined ? null : constantBody), 'utf8'); }
    catch { return refusal('population_request_invalid'); }
    if (payload.length > REQUEST_MAX_BYTES) return refusal('population_request_too_large');

    // Then the SENDER's own fence: the body must be exactly the constant this protocol defines, and its
    // target must be the id we were asked to dial. Everything below — the strict shape check, the row
    // URL resolution and the header build — still happens BEFORE any network call.
    if (!validateInterestBody(constantBody, id)) return refusal('population_request_invalid');

    // LINK FIRST. When the target IS the hub this box holds a hub-bridge
    // CONTROL link to — the same choice the box-side client makes for `session.search`, so the two
    // lanes can never name two different hubs — the constant body travels over that link as
    // `population.interest`, and the hub runs its own `acceptInterest` on the identity the link
    // authenticated. A box never needs an inbound route to the hub for this.
    const linkedHub = populationLink.isLinkedHub(id, deps);
    if (linkedHub) {
      const verdict = await populationLink.callLinkedHub(populationLink.INTEREST_OP, constantBody, id, TRANSPORT_DEADLINE_MS, deps);
      const answer = _readLinkAnswer(verdict, id, payload.length);
      if (answer.done) return answer.outcome;
      // The hub never ran it (an older hub answering `op_unknown`, a full/busy hub, a refused frame):
      // fall through to the pre-existing URL dial below, so a mixed-version pool keeps working.
    }

    const direct = await _dialDirect(id, payload, options);
    // (the interest-relay fix): THE SECOND LANE.
    // A root that is NOT the linked hub was dialled at its raw row URL — and for a root this box can
    // reach only THROUGH the hub, that row is the HUB's ssh forward, served on the hub and nowhere
    // here (observed: a loopback connection refusal classified `population_transport_failed`, every
    // 30 s, forever, so a coordinator switch stalled at `members_reaching_target` because the target
    // never admitted this machine). On a TRANSPORT-class refusal — nothing answered and nothing ran, so
    // nothing can be sent twice — the SAME constant body goes out as `relay.population.interest`, one
    // hop through the hub this box holds a CONTROL link to; the hub runs the inner op on the resolved
    // target with the ORIGINAL caller's machine id, so the target admits the MEMBER, never the hub.
    // Any other answer is FINAL and is reported as it stands.
    if (direct.ok === true || !RELAY_FALLBACK_CODES.includes(String(direct.code || ''))) return direct;
    // The linked hub IS the target: its `population.interest` link lane was already tried above, and
    // relaying to it would be a second hop to the same machine.
    if (linkedHub) return direct;
    const relayed = await populationLink.callRelayed(populationLink.INTEREST_OP, constantBody, id, TRANSPORT_DEADLINE_MS, deps);
    const relayAnswer = _readLinkAnswer(relayed, id, payload.length);
    // A relay frame the hub refused BEFORE dispatch proves nothing ran, so the direct dial's own
    // refusal is the honest answer; every other verdict is the outcome.
    return relayAnswer.done ? relayAnswer.outcome : direct;
  }

  return { sendInterest };
}

// ------------------------------------------------------------------------------------------------
// ONE stable production runtime behind configure()/delegated methods: composition injects every
// dependency once at boot, and a later configure() merges rather than replaces the runtime.
// ------------------------------------------------------------------------------------------------

let _runtime = createPopulationRuntime();

function configure(deps) { _runtime.configure(deps); }
function tick() { return _runtime.tick(); }
function acceptInterest(peerId, body, options) { return _runtime.acceptInterest(peerId, body, options); }
function admittedPeerIds() { return _runtime.admittedPeerIds(); }
function isAdmittedPeer(peerId) { return _runtime.isAdmittedPeer(peerId); }
function bulkReplicaPeerIds() { return _runtime.bulkReplicaPeerIds(); }
function isBulkReplicaPeer(peerId) { return _runtime.isBulkReplicaPeer(peerId); }
function snapshot() { return _runtime.snapshot(); }
function start() { return _runtime.start(); }
function stop() { return _runtime.stop(); }
function isRunning() { return _runtime.isRunning(); }
function refreshFence() { return _runtime.refreshFence(); }
function noteRefusal(input) { return _runtime.noteRefusal(input); }
function staleSeen() { return _runtime.staleSeen(); }
/** Test-only: a FRESH runtime (a real reset of the rate budget, unlike `configure`). */
function _resetForTests() {
  _runtime = createPopulationRuntime();
  _fence = null;
  _staleSeen = null;
}

module.exports = {
  createPopulationRuntime,
  createInterestTransport,
  readAmbientContext,
  readCoordinatorContext,
  verifyAck,
  resolveInterestUrl,
  validateInterestBody,
  configure,
  tick,
  acceptInterest,
  admittedPeerIds,
  isAdmittedPeer,
  bulkReplicaPeerIds,
  isBulkReplicaPeer,
  resolveAmbientTargetIds,
  isAmbientTargetAllowed,
  snapshot,
  start,
  stop,
  isRunning,
  // The active fence, reachable synchronously (the receiver's classification reads it with no
  // await) and by the producers that learn from a peer's refusal.
  currentFence,
  setFence,
  refreshFence,
  noteRefusal,
  staleSeen,
  _resetForTests,
  INTEREST_VERSION,
  ROUND_INTERVAL_MS,
  LEASE_MS,
  MAX_TARGETS,
  MAX_ID_LENGTH,
  REQUEST_MAX_BYTES,
  RESPONSE_MAX_BYTES,
  TRANSPORT_DEADLINE_MS,
  INTEREST_PATH,
  COORDINATOR_STATES,
  BUSINESS_STATUS,
  statusForCode,
  createPeerTrafficAccounting,
};

/* ------------------------------------------------------------------------------------------------
 * Install this runtime into the (dependency-free) link module, so the hub's
 * `population.interest` op serves THIS process's admission path. Installed here rather than at the
 * composition site so the lane keeps requiring nothing from the population cluster.
 * ---------------------------------------------------------------------------------------------- */
require('./hub-bridge-population-ops').configureProviders({ runtime: module.exports });

