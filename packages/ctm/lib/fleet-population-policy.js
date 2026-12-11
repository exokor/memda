'use strict';

// Multi-hub population policy: the PURE allocation/eligibility planner that decides which
// peers a node is ALLOWED to talk to for ambient population work, in a pool where every machine may
// be labelled a hub.
//
// THIS IS AN ELIGIBILITY PLAN, NOT A LIVE-CONNECTION PROMISE. Nothing here opens a socket, picks a
// peer at run time, or asserts that a target is reachable; a caller reads the arrays and then applies
// its own dispatch-time filters. There is no election, no quorum, no health probe and no re-election:
// the assignment is CONFIGURATION (primary first, then optional standby), and liveness never rewrites
// it. The runtime that consumes this plan is a separate, later change.
//
// The constraint (fan-out must stay O(n), never O(n^2)) is met by keeping every array
// below CONSTANT or LEAF-CONSTANT, never fleet-wide:
//
//   * controlTargets   — ambient control/roster links, held ONLY by a node that the assignment names
//                        as a coordinator, and ONLY towards peers the owner EXPLICITLY admitted
//                        (`admittedPeerIds`). A coordinator never fans out to the whole enabled
//                        roster just because that roster happens to be in its registry: admission is
//                        CONSENT, so the fleet-wide ceiling stays 2*(N-1) instead of N*(N-1).
//   * interestTargets  — every node renews a constant-size interest to the assigned roots (minus
//                        self): at most 2 renewal legs per node, for EVERY node including leaves.
//   * ownUploadTargets — a node that is not the primary uploads its own locally-originated rows to
//                        exactly one place (the primary), once: one leg per non-primary node fleet-wide, no re-export.
//   * replicaTargets   — only the primary maintains a shared full replica, and only towards the ONE
//                        assigned standby, and only when the owner explicitly admitted that standby.
//                        No other enabled hub, and no implied offline extra: this planner holds no
//                        consent row of its own, so it never invents a replica target.
//   * directoryTargets — the assigned roots (minus self) as DEMAND-RPC destinations: a node asks a
//                        root when it needs something. Demand, never polling, so it adds no ambience.
//
// `admittedPeerIds` ABSENT MEANS EMPTY — it never means "all members". A wiring bug that forgets the
// admission list must fail towards ZERO ambient work, not towards the legacy full mesh.
//
// Pure and total: no db, no clock, no IO, no env. Inputs are never mutated and the returned arrays
// are copies, so a caller cannot corrupt the plan it was handed.

// The fixed protocol bound. Two coordinators cover a primary + a hot standby; a third would be
// a different protocol (different convergence arguments) and is refused, not clamped.
const MAX_POPULATION_COORDINATORS = 2;

// The reasons a plan is refused. `ok:false` always carries one of these and NO targets at all — a
// caller must never read a partial plan out of a refusal.
const PLAN_REASONS = Object.freeze({
  SELF_IDENTITY_REQUIRED: 'self_identity_required',
  ASSIGNMENT_REQUIRED: 'population_assignment_required',
  COORDINATOR_LIMIT: 'population_coordinator_limit',
  COORDINATOR_UNKNOWN: 'population_coordinator_unknown',
});

function _id(value) {
  if (typeof value !== 'string') return null;
  const id = value.trim();
  return id.length ? id : null;
}

// An EXPLICIT opt-out only: an absent/undefined `enabled` means "not disabled" (the roster's own
// default), so a row that simply lacks the column is never silently dropped from the fleet.
function _explicitlyDisabled(member) {
  const enabled = member && member.enabled;
  return enabled === false || enabled === 0 || enabled === '0' || enabled === 'false';
}

function _refused(reason) {
  return {
    ok: false,
    reason,
    coordinatorIds: [],
    isCoordinator: false,
    isPrimaryCoordinator: false,
    controlTargets: [],
    interestTargets: [],
    ownUploadTargets: [],
    replicaTargets: [],
    directoryTargets: [],
  };
}

/**
 * planPopulation({ selfInstanceId, members = [], coordinatorIds = [], admittedPeerIds = [] }) -> plan
 *
 *   members          [{ instanceId, enabled?, health? }] — the raw roster; `enabled === false|0` rows
 *                    are excluded, and `health` is IGNORED here (it is a dispatch concern).
 *   coordinatorIds   the configured assignment, primary first then standby (1 or 2 distinct ids, each
 *                    either in the enabled roster or equal to self).
 *   admittedPeerIds  the EXPLICIT admission/consent list: the peers whose rows this node is willing
 *                    to serve ambient work for. Unknown, explicitly-disabled and unlisted ids are
 *                    filtered out. Absent/empty means NO ambient targets (never "all members").
 *
 * Returns `{ ok, reason, coordinatorIds, isCoordinator, isPrimaryCoordinator, controlTargets,
 * interestTargets, ownUploadTargets, replicaTargets, directoryTargets }`. On `ok:false` every target
 * list is empty.
 *
 * A non-array `members`/`coordinatorIds`/`admittedPeerIds` is a wiring bug, so it throws (TypeError)
 * instead of being silently coerced into an empty fleet.
 */
function planPopulation(input = {}) {
  const options = input || {};
  const members = options.members === undefined ? [] : options.members;
  const coordinatorIds = options.coordinatorIds === undefined ? [] : options.coordinatorIds;
  const admittedPeerIds = options.admittedPeerIds === undefined ? [] : options.admittedPeerIds;
  if (!Array.isArray(members)) throw new TypeError('planPopulation: members must be an array');
  if (!Array.isArray(coordinatorIds)) throw new TypeError('planPopulation: coordinatorIds must be an array');
  if (!Array.isArray(admittedPeerIds)) throw new TypeError('planPopulation: admittedPeerIds must be an array');

  const self = _id(options.selfInstanceId);
  if (!self) return _refused(PLAN_REASONS.SELF_IDENTITY_REQUIRED);

  // Normalize the enabled roster: unique nonempty ids, input order, explicitly disabled rows out.
  const roster = [];
  const inRoster = new Set();
  for (const member of members) {
    const id = _id(member && member.instanceId);
    if (!id || inRoster.has(id) || _explicitlyDisabled(member)) continue;
    inRoster.add(id);
    roster.push(id);
  }

  // Normalize the assignment, preserving its order: that order IS the protocol (primary, standby).
  const assigned = [];
  const assignedSeen = new Set();
  for (const raw of coordinatorIds) {
    const id = _id(raw);
    if (!id || assignedSeen.has(id)) continue;
    assignedSeen.add(id);
    assigned.push(id);
  }
  if (assigned.length === 0) return _refused(PLAN_REASONS.ASSIGNMENT_REQUIRED);
  if (assigned.length > MAX_POPULATION_COORDINATORS) return _refused(PLAN_REASONS.COORDINATOR_LIMIT);
  for (const id of assigned) {
    if (id !== self && !inRoster.has(id)) return _refused(PLAN_REASONS.COORDINATOR_UNKNOWN);
  }

  // Normalize the admission list to a set of ids; a stale/unknown/duplicate entry is simply not an
  // admission (it is filtered below against the KNOWN ENABLED roster), never a refusal.
  const admitted = new Set();
  for (const raw of admittedPeerIds) {
    const id = _id(raw);
    if (id) admitted.add(id);
  }
  // Consent ∧ known ∧ enabled ∧ not self. Sorted so the plan is deterministic and diff-stable.
  const admittedOthers = roster.filter((id) => id !== self && admitted.has(id)).sort();

  const isCoordinator = assigned.includes(self);
  const isPrimaryCoordinator = assigned[0] === self;
  const rootsExcludingSelf = assigned.filter((id) => id !== self).sort();
  // The ONE standby (if the assignment names a second, distinct root) and whether the owner admitted
  // it. Assignment validation already proved it is a known enabled member; admission is the extra
  // consent gate, and the planner never implies one it was not handed.
  const standby = assigned.length > 1 ? assigned[1] : null;
  const standbyAdmitted = !!standby && standby !== self && admitted.has(standby);

  return {
    ok: true,
    reason: null,
    coordinatorIds: assigned.slice(),
    isCoordinator,
    isPrimaryCoordinator,
    // Ambient control links: only a coordinator holds them, and only towards admitted known-enabled
    // peers. A non-coordinator holds none, whatever its registry contains.
    controlTargets: isCoordinator ? admittedOthers.slice() : [],
    // Leaf interest renewal to the assigned roots, for EVERY node (constant size, at most 2).
    interestTargets: rootsExcludingSelf,
    // Own locally-originated rows go to the primary once — unless self IS the primary.
    ownUploadTargets: isPrimaryCoordinator ? [] : [assigned[0]],
    // The single shared full replica: primary -> admitted standby, never a second enabled hub.
    replicaTargets: isPrimaryCoordinator && standbyAdmitted ? [standby] : [],
    // Demand-RPC directory: the assigned roots, never polling, never push.
    directoryTargets: rootsExcludingSelf.slice(),
  };
}

module.exports = { MAX_POPULATION_COORDINATORS, planPopulation, PLAN_REASONS };
