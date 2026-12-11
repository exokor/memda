'use strict';

// The hub-role LIFECYCLE controller — the ONE runtime that turns a DURABLE role operation
// (`promoting` / `degraded` / `draining`, persisted in `hub_role_operations`) into its next durable
// state, and the ONE place that publishes the narrow, UI-safe readiness snapshot.
//
// WHAT THIS MODULE IS NOT. No timer, no listener, no network, no DB handle, no election, no roster
// enumeration, no data copy, no PTY, no session stop, no `closeLink`. `createHubRoleLifecycle(deps)`
// takes every dependency as a function, so the controller is a pure state machine over OBSERVED
// facts: the hosted sync worker's EXISTING cadence calls `reconcileOnce()` (lib/hosted-sync-worker.js
// `_sweepMachines`, injection from server/parts/47-refresh-session.js), and the role facade's own
// `onChanged` asks for a COALESCED follow-up pass — never a second timer, never a per-machine loop.
//
// RESTART RECOVERY IS A READ, NOT MEMORY. The operation to resume is read back from the store (the
// facade's `currentHubRoleOperation()`, populated by `load()` through the store's EXISTING `read`
// op), never from an in-memory preflight — so a restart resumes the CURRENT `promoting` / `degraded`
// / `draining` operation without minting a second intent or bumping a revision.
//
// READINESS IS HONEST AND CLOSED. An enabled, non-terminal operation is READY only when every proof
// is true:
//   * the owner-pinned population assignment is CONFIGURED and matches the live runtime context
//     (same pool, same assignment digest) — `setup_required` otherwise;
//   * admission is ready (`runtime.snapshot().admissionReady`) — admission is ADMISSION ONLY, never
//     a data or catalog claim — `coordinator_unreachable` otherwise;
//   * catalog readiness: a ROOT requires a healthy CURRENT control baseline from each of its
//     ADMITTED sources (`remote-machine-link.hasHealthyCatalog`; an EMPTY list is a complete
//     answer), a NON-root access hub requires the primary's verified ACK as directory availability
//     — `catalog_pending` otherwise, and an UNWIRED link reader is `false`, never assumed good;
//   * data readiness is an EXPLICIT injected `readDataReadiness()` answer — a missing/unreadable
//     provider is `data_setup_required`, NEVER a generic `true` and never inferred from a local row
//     or the deployment role.
// A `promoting` operation whose proofs are not all true advances ONCE to `degraded` with the closed
// reason; an already-`degraded` operation is NOT churned (there is no durable `degraded -> degraded`
// edge — the observed reason lives in `snapshot()` only); `degraded -> ready` happens only when every
// proof is true. A COMPLETED (`ready`) operation stays terminal: a later health regression is
// reported as an OBSERVED state in `snapshot()` and never reopens or mutates the operation.
//
// DEMOTION RELEASES AMBIENT WORK ONLY. For a disabled (`draining`) operation the controller releases
// ONLY the mesh's own ambient holds (`releaseAmbient`, i.e. `mesh.reconcile()` — a disabled role
// admits nobody, so the desired set is naturally empty) and then takes FRESH observations: active
// viewer references, bridge/catalog users, pending requests, coordinator blockers and the
// effects-unknown flag. It stays `draining` while ANY of those is non-zero or unknown, and advances
// to `box` (same request id, same resulting revision) only when the observation is known-zero and
// this box holds no population assignment. It never force-closes a link, never touches
// `socketGeneration`, never stops a local PTY and never reassigns a responsibility.
//
// FENCES. `stop()` and a configuration/new-operation change are fenced BEFORE and AFTER every await:
// a pass pinned to generation G can neither start nor adopt an advance once the generation moved, and
// a pass whose operation/role revision changed under it reports `operation_superseded` /
// `hub_role_configuration_changed` instead of committing a stale step. `reconcileOnce()` is
// SINGLE-FLIGHT: concurrent callers (the cadence, `onChanged`) share one pass, with at most one
// coalesced follow-up.

const MAX_ROOTS = 2;
const MAX_COORDINATORS = 32;
// The runtime's OWN admission bound (lib/population-runtime.js#MAX_ADMISSIONS). The catalog proof
// must cover EVERY admitted source the runtime can hold — the 32-item bound is the PREVIEW bound for
// what a control payload may PUBLISH, never a license to ignore sources 33..1024 and call the box
// ready (that would report ready while an admitted source has no baseline).
const MAX_ADMITTED_SOURCES = 1024;
// The FIXED runtime principal. The controller is the only internal writer and it is never allowed to
// carry a caller-supplied owner body/actor: the step it commits names this constant.
const RUNTIME_PRINCIPAL_ID = 'hub-role-runtime';
// The closed readiness reason vocabulary (the UI switches on these, never on a message).
const READINESS_REASONS = Object.freeze([
  'ready', 'setup_required', 'coordinator_unreachable', 'catalog_pending',
  'data_setup_required', 'data_catching_up',
]);
// The OBSERVED reason vocabulary: the readiness set plus the lifecycle-only states a UI may render.
// It is closed too — an unknown/raw string is never published.
const OBSERVED_REASONS = Object.freeze([...READINESS_REASONS, 'draining', 'terminal', 'role_disabled', 'no_operation']);
// The durable states this controller owns. `ready` / `box` / `failed` are terminal here.
const ACTIVE_STATES = Object.freeze(['promoting', 'degraded', 'draining']);
// The dependency names this factory accepts. Anything else is DROPPED (and reported), so a typo can
// never turn into an accidentally-honoured callback.
const DEP_NAMES = Object.freeze([
  'hubRole', 'population', 'runtime', 'remoteLink', 'mesh',
  'readDataReadiness', 'sampleEffects', 'releaseAmbient',
  'now', 'wallNow', 'onChanged', 'log',
]);

function _asFunction(value) {
  if (typeof value === 'function') return value;
  if (value && typeof value === 'object') return () => value;
  return null;
}

/**
 * Copy the caller's dependencies into a resolved set. Objects are wrapped in an accessor, unknown
 * names are dropped into `unknown`, non-callable values into `invalid` — the diagnostics are COPIES
 * and the controller never mutates what it was handed.
 */
function normalizeDeps(input = {}) {
  const resolved = { unknown: [], invalid: [], missing: [] };
  for (const key of Object.keys(input || {})) {
    if (!DEP_NAMES.includes(key)) { resolved.unknown.push(String(key)); continue; }
    const value = input[key];
    // An EXPLICIT null/undefined/non-callable value CLEARS the dependency (it never silently falls
    // back to the production default): that is what makes "missing dependency fails closed" provable.
    if (value === undefined || value === null) { resolved[key] = null; continue; }
    const fn = _asFunction(value);
    if (!fn) { resolved.invalid.push(String(key)); resolved[key] = null; continue; }
    resolved[key] = fn;
  }
  resolved.unknown.sort();
  resolved.invalid.sort();
  return resolved;
}

/**
 * The production defaults, resolved LAZILY so a test that injects its own deps never loads the
 * runtime/mesh/link modules (the lib dependency-cycle ceiling and the hermetic rule).
 */
function productionDeps() {
  return {
    hubRole: () => require('./hub-role'),
    population: () => require('./population-configuration'),
    runtime: () => require('./population-runtime'),
    remoteLink: () => require('./remote-machine-link'),
    mesh: () => require('./hub-bridge-mesh'),
    releaseAmbient: () => require('./hub-bridge-mesh').reconcile(),
    now: () => Date.now(),
    wallNow: () => Date.now(),
  };
}

function _count(value) {
  const n = Number(value);
  return Number.isFinite(n) ? Math.max(0, Math.trunc(n)) : 0;
}

function _ids(value, limit = MAX_ROOTS) {
  if (!Array.isArray(value)) return [];
  return value.filter((id) => typeof id === 'string' && id).slice(0, limit);
}

/** A KNOWN count: a real finite non-negative integer, else null — never a coerced plausible number. */
function _strictCount(value) {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 ? value : null;
}

/** One hub/blocker entry: a record, or the bare id string the readers also accept. */
function _isSampleEntry(value) {
  if (typeof value === 'string') return value.length > 0;
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

/** The honest "I cannot prove zero" sample: numeric 0 for render, `effectsUnknown: true` for the verdict. */
const UNKNOWN_SAMPLE = Object.freeze({
  activeViewers: 0, pendingRequests: 0, alternateHubs: [], coordinatorBlockers: [], effectsUnknown: true,
});

/**
 * Copy ONE provider sample into the closed shape the controller reads, marking it UNKNOWN when any
 * field is missing or malformed. The counts must be strict finite non-negative integers, both arrays
 * must be PRESENT and well-formed, and the provider must say `effectsUnknown: false` explicitly — a
 * missing viewer / pending / blocker list is NOT an empty one, so a safe-looking 0 can never close a
 * drain.
 */
function _copySample(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { ...UNKNOWN_SAMPLE };
  const viewers = _strictCount(raw.activeViewers);
  const pending = _strictCount(raw.pendingRequests);
  const hubs = Array.isArray(raw.alternateHubs) && raw.alternateHubs.every(_isSampleEntry) ? raw.alternateHubs : null;
  const blockers = Array.isArray(raw.coordinatorBlockers) && raw.coordinatorBlockers.every(_isSampleEntry)
    ? raw.coordinatorBlockers
    : null;
  return {
    activeViewers: viewers === null ? 0 : viewers,
    pendingRequests: pending === null ? 0 : pending,
    alternateHubs: _ids(hubs ? hubs.map((hub) => (hub && hub.instanceId) || hub) : [], MAX_COORDINATORS),
    coordinatorBlockers: (blockers || []).slice(0, MAX_COORDINATORS).map((row) => ({
      name: String((row && row.name) || '').slice(0, 64),
      assigneeInstanceId: String((row && row.assigneeInstanceId) || '').slice(0, 160),
      revision: _count(row && row.revision),
    })),
    effectsUnknown: raw.effectsUnknown !== false
      || viewers === null || pending === null || hubs === null || blockers === null,
  };
}

function createHubRoleLifecycle(initialDeps = {}) {
  let deps = { ...productionDeps(), ...normalizeDeps(initialDeps) };
  // The CANCELLATION/CONFIGURATION EPOCH: bumped by stop(). A pass pinned to generation G may not
  // start or adopt an advance once this moved.
  // Bumped by stop() AND by configure(): a pass pinned to an older generation may neither start nor
  // adopt an advance once the controller was reconfigured (the facts it observed are stale).
  let generation = 0;
  let stopped = false;
  let inFlight = null;
  let pendingFollowup = false;
  // The last OBSERVATION (never a durable write). This is what a UI reads between passes.
  let observed = Object.freeze({ state: null, ready: false, reason: 'setup_required', observedAt: 0 });
  let lastCounts = Object.freeze({
    activeViewers: 0, pendingRequests: 0, alternateHubs: 0, coordinatorBlockers: 0, admittedSources: 0,
  });

  function _call(name, fallback) {
    const fn = deps[name];
    if (typeof fn !== 'function') return fallback;
    try {
      const value = fn();
      return value === undefined || value === null ? fallback : value;
    } catch {
      return fallback; // expected: an unreadable dependency is "unknown", never a guess
    }
  }

  function _wallNow() {
    const value = Number(_call('wallNow', 0));
    return Number.isFinite(value) && value > 0 ? value : 0;
  }

  function _facade() {
    const facade = _call('hubRole', null);
    if (!facade || typeof facade !== 'object') return null;
    if (typeof facade.currentHubRole !== 'function') return null;
    return facade;
  }

  function _missingRequired() {
    const missing = [];
    if (!_facade()) missing.push('hubRole');
    if (!_call('population', null)) missing.push('population');
    if (!_call('runtime', null)) missing.push('runtime');
    return missing;
  }

  /** The copied population view (assignment + digest) or null. */
  function _populationView() {
    const facade = _call('population', null);
    if (!facade || typeof facade.currentPopulationConfiguration !== 'function') return null;
    let view = null;
    try { view = facade.currentPopulationConfiguration(); } catch { view = null; }
    if (!view || typeof view !== 'object' || view.configured !== true) return null;
    // The view's AUTHORITY digest when it carries one, else today's hash.
    const digest = require('./population-contract').storedAssignmentDigest(view);
    if (!digest) return null;
    return {
      configured: true,
      revision: _count(view.revision),
      assignment: view.assignment,
      poolId: String((view.assignment && view.assignment.poolId) || ''),
      roots: _ids(view.assignment && view.assignment.coordinatorIds),
      digest,
    };
  }

  /** The copied runtime snapshot, or null when the runtime is missing/unreadable. */
  function _runtimeSnapshot() {
    const runtime = _call('runtime', null);
    if (!runtime || typeof runtime.snapshot !== 'function') return null;
    try {
      const snap = runtime.snapshot();
      return snap && typeof snap === 'object' ? snap : null;
    } catch {
      return null;
    }
  }

  /**
   * The CATALOG proof. A root needs a healthy current control baseline from each ADMITTED source
   * (an empty list is a complete answer); a non-root access hub uses the primary's verified ACK.
   * An unwired/missing link reader reads `false` (the missing wiring is `hasHealthyCatalog`), never "good".
   */
  function _catalogProof(roots, digest, runtimeSnapshot, self) {
    const link = _call('remoteLink', null);
    if (roots.includes(self)) {
      // EVERY admitted source, up to the runtime's own bound — an unhealthy source the 32-item
      // preview bound would have hidden must still block the proof.
      const sources = _ids(runtimeSnapshot.admittedPeerIds, MAX_ADMITTED_SOURCES);
      if (!link || typeof link.hasHealthyCatalog !== 'function') return { ready: false, reason: 'catalog_pending' };
      for (const sourceId of sources) {
        let healthy = false;
        try {
          const target = typeof link.linkFor === 'function' ? link.linkFor(sourceId) : null;
          healthy = link.hasHealthyCatalog(target) === true;
        } catch {
          healthy = false; // expected: a link fault is not a healthy baseline
        }
        if (!healthy) return { ready: false, reason: 'catalog_pending' };
      }
      return { ready: true, reason: 'ready' };
    }
    // Non-root: directory availability is the PRIMARY's verified ACK for THIS assignment digest.
    const primary = String(roots[0] || '');
    const acks = Array.isArray(runtimeSnapshot.acknowledgements) ? runtimeSnapshot.acknowledgements : [];
    const found = acks.some((ack) => ack && String(ack.instanceId) === primary
      && String(ack.assignmentDigest) === String(digest));
    return found ? { ready: true, reason: 'ready' } : { ready: false, reason: 'coordinator_unreachable' };
  }

  /**
   * The DATA proof: an EXPLICIT injected answer, never a fallback. A missing/unreadable/unready
   * provider is closed (`data_setup_required`), a known catch-up is `data_catching_up`.
   */
  function _dataProof() {
    const fn = deps.readDataReadiness;
    if (typeof fn !== 'function') return { ready: false, reason: 'data_setup_required' };
    let value = null;
    try { value = fn(); } catch { value = null; }
    if (!value || typeof value !== 'object' || value.ready !== true) {
      const raw = String((value && value.reason) || '');
      return { ready: false, reason: raw === 'data_catching_up' || raw === 'catching_up' ? 'data_catching_up' : 'data_setup_required' };
    }
    return { ready: true, reason: 'ready' };
  }

  /**
   * Evaluate the readiness proof chain for an ENABLED, non-terminal operation. Every early return is
   * a CLOSED reason; the caller may only advance on `ready === true`.
   */
  function evaluateReadiness() {
    const facade = _facade();
    const self = String((facade && typeof facade.selfInstanceId === 'function' && facade.selfInstanceId()) || '');
    const population = _populationView();
    const runtimeSnapshot = _runtimeSnapshot();
    const counts = { admittedSources: 0 };
    if (!population) return { ready: false, reason: 'setup_required', roots: [], digest: null, counts };
    if (!runtimeSnapshot) return { ready: false, reason: 'setup_required', roots: population.roots, digest: population.digest, counts };
    // The runtime must be configured for THIS assignment, and the assignment must still name the pool
    // this box ACTUALLY holds. A MISSING/empty pool is NOT a match: without a pool there is nothing an
    // assignment can be verified against, so the honest answer is `setup_required` — never "verified".
    const populationFacade = _call('population', null);
    let activePool = '';
    if (populationFacade && typeof populationFacade.activePoolId === 'function') {
      try { activePool = String(populationFacade.activePoolId() || ''); } catch { activePool = ''; }
    }
    if (!activePool
      || activePool !== population.poolId
      || runtimeSnapshot.configured !== true
      || String(runtimeSnapshot.assignmentDigest || '') !== population.digest
      ) {
      return { ready: false, reason: 'setup_required', roots: population.roots, digest: population.digest, counts };
    }
    counts.admittedSources = Array.isArray(runtimeSnapshot.admittedPeerIds) ? runtimeSnapshot.admittedPeerIds.length : 0;
    // ADMISSION is admission only — never a data or catalog claim.
    if (runtimeSnapshot.admissionReady !== true) {
      return { ready: false, reason: 'coordinator_unreachable', roots: population.roots, digest: population.digest, counts };
    }
    const catalog = _catalogProof(population.roots, population.digest, runtimeSnapshot, self);
    if (catalog.ready !== true) {
      return { ready: false, reason: catalog.reason === 'coordinator_unreachable' ? 'coordinator_unreachable' : 'catalog_pending', roots: population.roots, digest: population.digest, counts };
    }
    const data = _dataProof();
    if (data.ready !== true) {
      return { ready: false, reason: data.reason, roots: population.roots, digest: population.digest, counts };
    }
    return { ready: true, reason: 'ready', roots: population.roots, digest: population.digest, counts };
  }

  /**
   * The copied effect sample (never the provider's object). BOTH edges are validated the same way —
   * the injected `sampleEffects` provider AND the facade fallback — so an incomplete sample from
   * either side reads `effectsUnknown: true` instead of a safe-looking zero.
   */
  function sampleEffects() {
    const fn = deps.sampleEffects;
    if (typeof fn === 'function') {
      let raw = null;
      try { raw = fn(); } catch { raw = null; }
      return _copySample(raw);
    }
    // Production fallback: the role facade's own bounded snapshot (the same reader the preflight
    // uses), so no second effect source exists.
    const facade = _facade();
    if (!facade || typeof facade.effectsSnapshot !== 'function') return { ...UNKNOWN_SAMPLE };
    let injected = null;
    try { injected = facade.effectsSnapshot(); } catch { injected = null; }
    return _copySample(injected);
  }

  /**
   * The live link-usage sample: viewer references, BRIDGE purpose holds (never the mesh's own ambient
   * hold) and in-flight catalog users, read from the link module's own registry. EVERY piece is
   * VALIDATED on its original type: a missing reader, a throw, a malformed record or a non-numeric
   * counter is `unknown: true` — a drain never concludes "zero users" from a fault or a zero-filled
   * default (a safe-looking 0 is not proof).
   */
  function sampleLinkUsage() {
    const blind = { unknown: true, viewers: 0, bridgeHolds: 0, catalogUsers: 0 };
    const link = _call('remoteLink', null);
    if (!link || typeof link.listLinks !== 'function' || typeof link.heldPurposes !== 'function') return blind;
    let links = null;
    try { links = link.listLinks(); } catch { links = null; }
    if (!Array.isArray(links)) return blind;
    let viewers = 0;
    let bridgeHolds = 0;
    let catalogUsers = 0;
    for (const row of links) {
      if (!row || typeof row !== 'object' || Array.isArray(row)) return blind; // a malformed record
      if (row.closed === true) continue;
      // A viewer map is REQUIRED on a live record (lib/remote-machine-link.js always builds one): an
      // absent/wrong-shaped one means "cannot prove zero", not "no viewers".
      if (!row.viewers || typeof row.viewers.values !== 'function') return blind;
      for (const set of row.viewers.values()) {
        if (!set || typeof set.size !== 'number' || !Number.isFinite(set.size)) return blind;
        viewers += set.size;
      }
      if (typeof row.catalogUsers !== 'number' || !Number.isFinite(row.catalogUsers) || row.catalogUsers < 0) return blind;
      catalogUsers += Math.trunc(row.catalogUsers);
      let purposes = [];
      try { purposes = link.heldPurposes(row); } catch { return blind; }
      if (!Array.isArray(purposes) || purposes.some((name) => typeof name !== 'string')) return blind;
      if (purposes.includes('bridge')) bridgeHolds += 1;
    }
    return { unknown: false, viewers, bridgeHolds, catalogUsers };
  }

  function recordObservation(state, readiness, extraCounts = {}) {
    observed = Object.freeze({
      state: String(state || ''),
      ready: readiness && readiness.ready === true,
      reason: OBSERVED_REASONS.includes(String(readiness && readiness.reason)) ? String(readiness.reason) : 'setup_required',
      observedAt: _wallNow(),
    });
    lastCounts = Object.freeze({
      activeViewers: _count(extraCounts.activeViewers),
      pendingRequests: _count(extraCounts.pendingRequests),
      alternateHubs: _count(extraCounts.alternateHubs),
      coordinatorBlockers: _count(extraCounts.coordinatorBlockers),
      admittedSources: _count(extraCounts.admittedSources),
    });
    return observed;
  }

  /** The runtime's OWN advance, through the existing closed facade op. Never a body-supplied actor. */
  function advance(facade, requestId, expectedRevision, state, details) {
    return facade.advanceHubRoleOperation(
      { requestId, expectedRevision, state, details },
      { isOwner: true, principalId: RUNTIME_PRINCIPAL_ID, targetInstanceId: String((facade.selfInstanceId && facade.selfInstanceId()) || '') },
    );
  }

  /**
   * The pre/post-await fence: a pass pinned to `pinnedGeneration` may act only while nothing moved.
   * A stop and a reconfigure are DIFFERENT refusals (`lifecycle_stopped` vs `lifecycle_reconfigured`)
   * so the caller can tell "this process is going away" from "my facts were replaced".
   */
  function _fence(pinnedGeneration) {
    if (stopped) return 'lifecycle_stopped';
    if (pinnedGeneration !== generation) return 'lifecycle_reconfigured';
    return null;
  }

  /**
   * Re-read the CURRENT operation/role and report whether the pass is still looking at the same
   * durable state it observed. A newer operation (a fresh commit/advance) or a role revision move
   * supersedes the pass — it must not commit a stale step.
   */
  function _stillCurrent(facade, pinned) {
    const freshRole = facade.currentHubRole();
    if (Number(freshRole && freshRole.revision) !== pinned.roleRevision) {
      return { ok: false, code: 'hub_role_configuration_changed' };
    }
    const freshOperation = typeof facade.currentHubRoleOperation === 'function' ? facade.currentHubRoleOperation() : null;
    if (!freshOperation
      || String(freshOperation.requestId) !== pinned.requestId
      || Number(freshOperation.resultingRevision) !== Number(pinned.expectedRevision)) {
      return { ok: false, code: 'operation_superseded' };
    }
    // The owner-pinned POPULATION assignment is part of the facts the pass observed: an assignment
    // that moved (reassigned roots, a different digest) means the readiness proof it computed is
    // stale, so it must not commit the step it derived from it.
    const freshPopulation = _populationView();
    if (String(freshPopulation ? freshPopulation.digest : '') !== String(pinned.assignmentDigest || '')) {
      return { ok: false, code: 'hub_role_configuration_changed' };
    }
    return { ok: true };
  }

  async function _reconcileEnabled(facade, pinned, pinnedGeneration) {
    const role = facade.currentHubRole();
    const enabled = role && role.enabled === true;
    if (!enabled) {
      // A `promoting`/`degraded` operation on a now-DISABLED role is not ours to advance: the next
      // owner commit owns the transition (there is no `promoting -> draining` edge).
      const stale = _fence(pinnedGeneration);
      if (stale) return { ok: false, code: stale };
      const current = _stillCurrent(facade, pinned);
      if (!current.ok) return { ok: false, code: current.code };
      recordObservation(pinned.state, { ready: false, reason: 'role_disabled' });
      return { ok: true, action: 'none', reason: 'role_disabled', state: pinned.state, observed: observed };
    }
    const readiness = evaluateReadiness();
    // The READINESS GETTERS can stop or reconfigure the controller (or move the durable operation),
    // so the fence runs BEFORE the observation is published: a stale pass never publishes a fresh
    // ready/degraded proof it derived from facts it no longer holds.
    const stale = _fence(pinnedGeneration);
    if (stale) return { ok: false, code: stale };
    const current = _stillCurrent(facade, pinned);
    if (!current.ok) return { ok: false, code: current.code };
    recordObservation(readiness.ready ? 'ready' : 'degraded', readiness, readiness.counts);
    if (readiness.ready !== true) {
      // Advance ONCE out of `promoting` (with the closed reason); a `degraded` operation is NOT
      // churned — there is no durable `degraded -> degraded` edge, so the reason is observation-only.
      if (pinned.state !== 'promoting') {
        return { ok: true, action: 'observed', reason: readiness.reason, state: 'degraded', observed: observed };
      }
      const beforeWrite = _fence(pinnedGeneration);
      if (beforeWrite) return { ok: false, code: beforeWrite };
      const stillCurrent = _stillCurrent(facade, pinned);
      if (!stillCurrent.ok) return { ok: false, code: stillCurrent.code };
      await advance(facade, pinned.requestId, pinned.expectedRevision, 'degraded', {
        reason: readiness.reason, runtime: 'hub-role-lifecycle',
      });
      // The owner write was ISSUED: a fence that trips now reports `advanced: true` and never rolls
      // the durable step back (there is no compensating write in this controller).
      const afterDegrade = _fence(pinnedGeneration);
      if (afterDegrade) return { ok: false, code: afterDegrade, advanced: true };
      return { ok: true, action: 'advance', state: 'degraded', reason: readiness.reason, observed: observed };
    }
    const beforeWrite = _fence(pinnedGeneration);
    if (beforeWrite) return { ok: false, code: beforeWrite };
    const stillCurrent = _stillCurrent(facade, pinned);
    if (!stillCurrent.ok) return { ok: false, code: stillCurrent.code };
    await advance(facade, pinned.requestId, pinned.expectedRevision, 'ready', {
      reason: 'ready', runtime: 'hub-role-lifecycle',
    });
    const afterReady = _fence(pinnedGeneration);
    if (afterReady) return { ok: false, code: afterReady, advanced: true };
    return { ok: true, action: 'advance', state: 'ready', reason: 'ready', observed: observed };
  }

  async function _reconcileDraining(facade, pinned, pinnedGeneration) {
    const role = facade.currentHubRole();
    if (role && role.enabled === true) {
      // Not a demotion any more (a re-promotion committed): the operation is no longer ours.
      return { ok: false, code: 'operation_superseded' };
    }
    // FENCE FIRST: a pass that is ALREADY stale — stopped, reconfigured, or looking at a superseded
    // operation / a moved assignment — must not even ISSUE the ambient release. The getters above can
    // move the world, so the fence runs before the effect and again after its await.
    const beforeRelease = _fence(pinnedGeneration);
    if (beforeRelease) return { ok: false, code: beforeRelease };
    const currentBeforeRelease = _stillCurrent(facade, pinned);
    if (!currentBeforeRelease.ok) return { ok: false, code: currentBeforeRelease.code };
    // (1) Release ONLY this box's AMBIENT holds (a disabled role admits nobody, so the mesh's desired
    // set is naturally empty). A live viewer/catalog/bridge user is never touched here.
    const release = deps.releaseAmbient;
    let releaseResult = null;
    if (typeof release === 'function') {
      try { releaseResult = await release(); } catch { releaseResult = null; }
    }
    const refusal = _fence(pinnedGeneration);
    if (refusal) return { ok: false, code: refusal };
    const current = _stillCurrent(facade, pinned);
    if (!current.ok) return { ok: false, code: current.code };

    // (2) FRESH observations AFTER the release — never a frozen reader count.
    const effects = sampleEffects();
    const usage = sampleLinkUsage();
    const blockers = effects.coordinatorBlockers.length;
    const outstanding = effects.activeViewers + effects.pendingRequests + usage.viewers + usage.bridgeHolds + usage.catalogUsers;
    const unknown = effects.effectsUnknown === true || usage.unknown === true;
    const population = _populationView();
    const runtimeSnapshot = _runtimeSnapshot();
    const self = String((facade.selfInstanceId && facade.selfInstanceId()) || '');
    // "Unassigned": this box holds no population coordinatorship any more — the owner reassigned
    // before the demotion was allowed, and the runtime no longer reports it as coordinating.
    const assigned = !!(population && population.roots.includes(self))
      || !!(runtimeSnapshot && runtimeSnapshot.coordinator === true);
    const counts = {
      activeViewers: effects.activeViewers + usage.viewers,
      pendingRequests: effects.pendingRequests,
      alternateHubs: effects.alternateHubs.length,
      coordinatorBlockers: blockers,
      admittedSources: 0,
    };
    recordObservation('draining', { ready: false, reason: 'draining' }, counts);
    if (unknown || outstanding > 0 || blockers > 0 || assigned) {
      return {
        ok: true,
        action: 'draining',
        reason: unknown ? 'effects_unknown' : (blockers > 0 ? 'coordinator_blocked' : (outstanding > 0 ? 'users_present' : 'population_coordinating')),
        state: 'draining',
        released: releaseResult,
        observed: observed,
      };
    }
    // (3) Known-zero and unassigned: the SAME request id and the SAME resulting revision become `box`.
    await advance(facade, pinned.requestId, pinned.expectedRevision, 'box', {
      reason: 'drained', runtime: 'hub-role-lifecycle',
    });
    const afterBox = _fence(pinnedGeneration);
    if (afterBox) return { ok: false, code: afterBox, advanced: true };
    return { ok: true, action: 'advance', state: 'box', reason: 'drained', released: releaseResult, observed: observed };
  }

  async function _run(pinnedGeneration) {
    const missing = _missingRequired();
    if (missing.length) {
      return { ok: false, code: 'lifecycle_unconfigured', missing, diagnostics: diagnosticsCopy() };
    }
    const facade = _facade();
    const role = facade.currentHubRole();
    const operation = typeof facade.currentHubRoleOperation === 'function' ? facade.currentHubRoleOperation() : null;
    if (!operation || !operation.requestId) {
      const stale = _fence(pinnedGeneration);
      if (stale) return { ok: false, code: stale };
      recordObservation(role && role.enabled === true ? String(role.state || 'unconfigured') : 'unconfigured',
        { ready: false, reason: 'setup_required' });
      return { ok: true, action: 'none', reason: 'no_operation', observed: observed };
    }
    const state = String(operation.state || '');
    if (!ACTIVE_STATES.includes(state)) {
      // TERMINAL (`ready`/`box`/`failed`): the operation is never reopened or mutated. A later
      // readiness regression is reported as an OBSERVED state only.
      const readiness = state === 'ready' ? evaluateReadiness() : { ready: false, reason: 'setup_required' };
      // The readiness getters can stop/reconfigure the controller, so the fence precedes the
      // publication here too — a stopped pass never publishes a fresh degraded observation.
      const stale = _fence(pinnedGeneration);
      if (stale) return { ok: false, code: stale };
      recordObservation(state === 'ready' && !readiness.ready ? 'degraded' : state, readiness, readiness.counts);
      return { ok: true, action: 'none', reason: 'terminal', state, observed: observed };
    }
    const pinned = {
      requestId: String(operation.requestId),
      expectedRevision: Number(operation.resultingRevision),
      roleRevision: Number(role && role.revision),
      // The assignment digest this pass judged readiness against: a reassignment mid-pass
      // (`_stillCurrent`) refuses the step rather than committing a stale proof.
      assignmentDigest: (() => { const p = _populationView(); return p ? p.digest : null; })(),
      state,
    };
    if (state === 'draining') return _reconcileDraining(facade, pinned, pinnedGeneration);
    return _reconcileEnabled(facade, pinned, pinnedGeneration);
  }

  function diagnosticsCopy() {
    return {
      unknown: [...deps.unknown],
      invalid: [...deps.invalid],
      missing: _missingRequired(),
      generation,
      stopped,
      running: !!inFlight,
    };
  }

  /**
   * One SINGLE-FLIGHT pass. Concurrent callers share the in-flight pass; a caller that arrives while
   * one is running asks for AT MOST ONE coalesced follow-up (so an advance whose `onChanged` fires
   * mid-pass is observed once more, and a no-op pass can never spin).
   */
  function reconcileOnce() {
    if (stopped) return Promise.resolve({ ok: false, code: 'lifecycle_stopped', diagnostics: diagnosticsCopy() });
    if (inFlight) {
      pendingFollowup = true;
      return inFlight;
    }
    const pinnedGeneration = generation;
    inFlight = (async () => {
      let result = await _run(pinnedGeneration);
      let passes = 0;
      while (pendingFollowup && !stopped && pinnedGeneration === generation && passes < 1) {
        pendingFollowup = false;
        passes += 1;
        result = await _run(pinnedGeneration);
      }
      return result;
    })().finally(() => {
      inFlight = null;
      pendingFollowup = false;
    });
    return inFlight;
  }

  /** The narrow, UI-safe runtime view. NEVER an operation id, actor, token, content or raw error. */
  function snapshot() {
    const facade = _facade();
    const role = facade ? facade.currentHubRole() : null;
    const operation = facade && typeof facade.currentHubRoleOperation === 'function' ? facade.currentHubRoleOperation() : null;
    const population = _populationView();
    const state = String((operation && operation.state) || (role && role.state) || 'unconfigured');
    return {
      ok: true,
      configured: !!(role && role.configured),
      desired: {
        enabled: !!(role && role.enabled === true),
        revision: _count(role && role.revision),
        historyMode: String((role && role.historyMode) || 'existing'),
      },
      durableOperationState: operation ? state : null,
      observed: { ...observed },
      // The roots come from the CURRENT verified assignment (never the stored intent), so a stale
      // role cache can never pretend new roots.
      configuredRoots: population ? [...population.roots] : [],
      assignmentDigest: population ? population.digest : null,
      localCounts: { ...lastCounts },
      unknown: !facade || observed.state === null,
      running: !stopped,
      generation,
    };
  }

  function configure(nextDeps = {}) {
    const next = normalizeDeps(nextDeps);
    deps = {
      ...deps,
      ...next,
      // Diagnostics ACCUMULATE: a later configure never hides a typo an earlier one reported.
      unknown: [...(Array.isArray(deps.unknown) ? deps.unknown : []), ...next.unknown].sort(),
      invalid: [...(Array.isArray(deps.invalid) ? deps.invalid : []), ...next.invalid].sort(),
    };
    // FENCE THE RECONFIGURATION: the facts a pass already observed came from the OLD deps, so a pass
    // in flight is refused at its next fence (`lifecycle_reconfigured`) instead of committing a step
    // derived from a dependency set that no longer exists.
    generation += 1;
    // The last OBSERVATION was derived from the OLD dependency set, so it is not evidence about the
    // new one: it is invalidated to an HONEST UNKNOWN rather than retained as `ready` and
    // re-attributed to facts this controller never observed.
    observed = Object.freeze({ state: null, ready: false, reason: 'setup_required', observedAt: 0 });
    lastCounts = Object.freeze({
      activeViewers: 0, pendingRequests: 0, alternateHubs: 0, coordinatorBlockers: 0, admittedSources: 0,
    });
    return diagnosticsCopy();
  }

  /** Stop: bump the fence generation and refuse every later pass. No timer, no socket, no link. */
  function stop() {
    stopped = true;
    generation += 1;
    pendingFollowup = false;
    return { ok: true, stopped: true, generation };
  }

  function isRunning() {
    return !stopped;
  }

  return {
    configured: true,
    configure,
    reconcileOnce,
    evaluateReadiness,
    sampleEffects,
    sampleLinkUsage,
    snapshot,
    stop,
    isRunning,
    diagnostics: diagnosticsCopy,
  };
}

// --- the process-wide singleton ------------------------------------------------------------------

let _singleton = createHubRoleLifecycle();

function configure(deps) { return _singleton.configure(deps); }
function reconcileOnce() { return _singleton.reconcileOnce(); }
function snapshot() { return _singleton.snapshot(); }
function stop() { return _singleton.stop(); }
function isRunning() { return _singleton.isRunning(); }
function diagnostics() { return _singleton.diagnostics(); }
function _resetForTests() { _singleton = createHubRoleLifecycle(); }

module.exports = {
  createHubRoleLifecycle,
  normalizeDeps,
  configure,
  reconcileOnce,
  snapshot,
  stop,
  isRunning,
  diagnostics,
  RUNTIME_PRINCIPAL_ID,
  READINESS_REASONS,
  ACTIVE_STATES,
  DEP_NAMES,
  _resetForTests,
};
