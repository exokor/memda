'use strict';

// The
// AUTOMATIC MAIN MACHINE — the server step that names the single enabled hub as the population
// coordinator when the OWNER's own request forms a pool or promotes this machine, and no population
// assignment exists yet.
//
// WHAT THIS MODULE IS NOT. No timer, no boot hook, no sweep, no peer call, no election of any kind
// (background election is deliberately excluded). It runs ONLY when an
// owner-authenticated request handler calls it with THAT request's ownerContext, and it never
// overwrites an existing assignment or an existing responsibility row. The main machine is the
// owner's own click, never a process that woke up on its own.
//
// WHY IT CANNOT WIDEN AUTHORITY. Every write it performs goes through the EXISTING owner facades —
// `lib/population-configuration.js#setPopulationConfiguration` and
// `lib/hub-role.js#setMachineResponsibility` — both of which independently require
// `ownerContext.isOwner === true`. The module also refuses a non-owner context itself
// (`state: 'not_owner'`), so a caller that forgot its own gate cannot turn this into a write path.
//
// ORDER (each step is a single early return and NO write happens before its step):
//   disabled → no_pool → already_set → needs_choice → the assignment write → the per-member forward
//   → the hub's own empty memory-home / fleet-updates rows → the MainMachineResult.
//
// LOCAL ONLY. The responsibility rows are filled ONLY when the chosen
// main machine IS this machine; when another member is chosen they read `skipped` and NO
// responsibility write happens. That is deliberate: a responsibility row lives in this box's own
// store, so writing `memory-home`/`fleet-updates` = <another machine> here would record a local claim
// nobody asked for (and memory-home is sticky, so it would be hard to undo). The other
// machine's own rows are its own business — whether a remote fill needs a route is left open, and this
// module adds none.
//
// @returns {Promise<MainMachineResult>}
//   { state: 'assigned'|'already_set'|'needs_choice'|'disabled'|'no_pool'|'not_owner'|'failed',
//     mainMachineId?: string, forwarded?: [{ targetInstanceId, ok, code }],
//     responsibilities?: { 'memory-home': 'assigned'|'already_set'|'failed'|'skipped', 'fleet-updates': … } }

const { autoMainMachineEnabled } = require('./auto-main-machine-flag');

// The two responsibility rows filled on the hub ITSELF (there is no owner-channel route for a
// remote responsibility; whether a box needs its own row is left open — this module adds none).
const RESPONSIBILITY_NAMES = Object.freeze(['memory-home', 'fleet-updates']);
// The `reason` vocabulary, closed here so a typo cannot silently become a new call class.
const REASONS = Object.freeze(['pool_create', 'adopt', 'finish', 'promote']);
// The error codes the responsibility write treats as "already set — leave it". Memory-home
// is sticky (lib/storage/hub-role-store.js), so an existing row arrives as `migration_required`; a
// stale revision is the same "somebody already decided" answer.
const ALREADY_SET_CODES = Object.freeze(['migration_required', 'role_revision_conflict']);

let _deps = _defaultDeps();

function _defaultDeps() {
  return {
    population: null,
    hubRole: null,
    // The ids of OTHER machines (never self) that are configured + enabled hubs AND known to this box
    // (enabled registry rows). Self is deliberately NOT included — the rule decides whether self
    // counts, and only it knows the `reason`.
    enabledHubIds: () => [],
    // This machine's OWN hub role enabled bit (lib/hub-role.js currentHubRole().enabled).
    selfHubEnabled: () => false,
    // The pool's member ids (self may be included; the forward step excludes self).
    poolMemberIds: () => [],
    // lib/api/hub-role.js#forwardOwnerRoute: resolve the target's own owner channel, pin its identity
    // via a manifest probe, then forward ONE closed route. Shared with the HTTP orchestrator so this
    // module never re-derives (or diverges from) the owner-channel rule.
    forwardOwnerRoute: null,
    now: () => Date.now(),
  };
}

function configure(deps = {}) {
  _deps = { ..._deps, ...deps };
}

function _resetForTests() {
  _deps = _defaultDeps();
}

function _safeCall(fn, fallback) {
  try {
    const value = typeof fn === 'function' ? fn() : fn;
    return value === undefined ? fallback : value;
  } catch {
    return fallback; // expected: an unreadable view contributes nothing (never a fabricated hub)
  }
}

/**
 * The enabled hub ids among self + the machines this box knows.
 *   self counts when this box's own hub role is enabled, OR the request is a promotion, OR (for the
 *   pool-forming reasons) NO other machine is an enabled hub — the machine the owner acted on becomes
 *   the main machine by default (invest in the default), while an existing hub keeps the job.
 * Returns the ids in [self,...others] order, de-duplicated and self-excluded from `others`.
 */
function _enabledHubs(self, reason) {
  const raw = _safeCall(_deps.enabledHubIds, []);
  const others = [...new Set((Array.isArray(raw) ? raw : []).map((id) => String(id || '')).filter((id) => id && id !== self))];
  const selfEnabled = _safeCall(_deps.selfHubEnabled, false) === true;
  const selfCounts = selfEnabled || reason === 'promote' || (reason !== 'promote' && others.length === 0);
  const hubs = [];
  if (selfCounts && self) hubs.push(self);
  for (const id of others) if (!hubs.includes(id)) hubs.push(id);
  return hubs;
}

function _memberIds(self) {
  const raw = _safeCall(_deps.poolMemberIds, []);
  return [...new Set((Array.isArray(raw) ? raw : []).map((id) => String(id || '')).filter((id) => id && id !== self))];
}

/**
 * Called ONLY from owner-authenticated request handlers, with that request's ownerContext.
 * Never from a timer, boot, sweep or peer call.
 */
async function ensureAutomaticMainMachine(ownerContext, { reason } = {}) {
  try {
    if (!autoMainMachineEnabled()) return { state: 'disabled' };
    if (!ownerContext || ownerContext.isOwner !== true || !String(ownerContext.principalId || '')) {
      // Same authority boundary as the two facades below: an owner principal, never a body field.
      return { state: 'not_owner' };
    }
    const pop = _deps.population;
    if (!pop || typeof pop.setPopulationConfiguration !== 'function') return { state: 'failed', code: 'population_unavailable' };
    const poolId = String(_safeCall(() => pop.activePoolId(), '') || '');
    if (!poolId) return { state: 'no_pool' };
    const current = _safeCall(() => pop.currentPopulationConfiguration(), null);
    if (current && current.configured === true) {
      // NEVER overwrite: an assignment the owner (or an earlier automatic pass) already wrote stands.
      return { state: 'already_set', mainMachineId: _firstCoordinator(current.assignment) };
    }
    const self = String(_safeCall(() => pop.selfInstanceId(), '') || '');
    const hubs = _enabledHubs(self, REASONS.includes(reason) ? reason : '');
    if (hubs.length !== 1) {
      // Two enabled hubs make the choice real, and zero (impossible
      // here — self counts for a non-promote reason) is still not one. No write either way.
      return { state: 'needs_choice', hubIds: hubs };
    }
    const hub = hubs[0];
    const assignment = { poolId, authorityId: self, revision: 1, coordinatorIds: [hub] };
    // The shape lib/population-contract.js#validateAssignment demands is exactly this one: a
    // non-empty whitespace-free poolId/authorityId, a POSITIVE safe-integer revision, and 1..2
    // DISTINCT ids. No adaptation is needed.
    if (typeof pop.validateAssignment === 'function') {
      try {
        pop.validateAssignment(assignment);
      } catch (error) {
        return { state: 'failed', code: String((error && error.code) || 'population_invalid') };
      }
    }
    try {
      await pop.setPopulationConfiguration({ assignment, expectedRevision: 0 }, ownerContext);
    } catch (error) {
      // A concurrent owner write moved the revision under us: that is exactly "somebody already
      // decided" — report it as such rather than as a failure the caller must act on.
      if (String((error && error.code) || '') === 'population_revision_conflict') {
        return { state: 'already_set', mainMachineId: hub };
      }
      throw error;
    }

    // Forward the SAME constant assignment to every OTHER pool member, SEQUENTIALLY (a member
    // without an owner channel reports `owner_channel_required` and is never fatal).
    const forwarded = [];
    for (const memberId of _memberIds(self)) {
      const result = await _forward(memberId, { assignment, expectedRevision: 0 });
      forwarded.push({
        targetInstanceId: memberId,
        ok: result.ok === true,
        code: result.ok === true ? 'ok' : String(result.code || 'machine_unreachable'),
        ...(result.settingsUrl ? { settingsUrl: result.settingsUrl } : {}),
      });
    }

    // LOCAL only: fill the hub's OWN rows — and the rows this box may write
    // are THIS machine's. When the chosen main machine is ANOTHER member, its rows are its own
    // business (there is no owner-channel route for a responsibility), and writing a local row
    // that points at a remote machine would record a claim nobody asked for; memory-home is
    // sticky, so it would also be hard to undo. Reported as `skipped`, never as a write.
    // For the self case: `migration_required` (sticky memory-home) and a stale revision both mean
    // "already set — leave it"; anything else on that row is `failed`.
    const responsibilities = {};
    for (const name of RESPONSIBILITY_NAMES) {
      responsibilities[name] = hub === self ? await _fillResponsibility(name, self, ownerContext) : 'skipped';
    }

    return { state: 'assigned', mainMachineId: hub, forwarded, responsibilities };
  } catch (error) {
    // The caller's own action (create/adopt/promote/finish) must NEVER fail because of this step.
    return { state: 'failed', code: String((error && error.code) || 'auto_main_machine_failed') };
  }
}

async function _forward(memberId, body) {
  if (typeof _deps.forwardOwnerRoute !== 'function') return { ok: false, code: 'owner_channel_required' };
  const result = await _deps.forwardOwnerRoute(memberId, 'populationSet', body);
  // lib/api/hub-role.js#forwardOwnerRoute reports the refusal as `{ok:false, status, payload}` and the
  // business code lives in `payload.code` (`owner_channel_required`, `machine_unreachable`,
  // `machine_identity_mismatch`, or the TARGET's own code). Read it from there FIRST — a top-level
  // `code` is only the transport's own answer — so a member with no owner channel is reported as
  // exactly that and never flattened into a generic unreachable.
  const payload = result && result.payload && typeof result.payload === 'object' ? result.payload : null;
  return {
    ok: !!(result && result.ok === true),
    code: (payload && payload.code) || (result && result.code) || null,
    settingsUrl: (payload && payload.settingsUrl) || (result && result.settingsUrl) || '',
  };
}

/**
 * Fill ONE of THIS machine's own rows. Only ever called for the self case (see the caller), with
 * `assignee` = this machine's own instance id; the write goes through the owner facade, which
 * requires an owner principal of its own.
 */
async function _fillResponsibility(name, assignee, ownerContext) {
  try {
    await _deps.hubRole.setMachineResponsibility({ name, assigneeInstanceId: assignee, expectedRevision: 0 }, ownerContext);
    return 'assigned';
  } catch (error) {
    const code = String((error && error.code) || '');
    return ALREADY_SET_CODES.includes(code) ? 'already_set' : 'failed';
  }
}

function _firstCoordinator(assignment) {
  if (!assignment || !Array.isArray(assignment.coordinatorIds)) return '';
  return String(assignment.coordinatorIds[0] || '');
}

function enabledHubIdsFromRuntime(S) {
  try {
    const { machines } = S.machineRegistry.listMachines({ db: S.dbModule });
    return (machines || [])
      .filter((row) => row && row.enabled !== false && row.hub && row.hub.enabled === true)
      .map((row) => String(row.instanceId || ''))
      .filter(Boolean);
  } catch {
    return []; // expected: an unreadable registry contributes no hub (never a fabricated coordinator)
  }
}

module.exports = {
  enabledHubIdsFromRuntime,
  configure,
  ensureAutomaticMainMachine,
  _resetForTests,
  RESPONSIBILITY_NAMES,
  REASONS,
};
