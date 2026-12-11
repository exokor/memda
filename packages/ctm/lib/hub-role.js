'use strict';

// The hub role FACADE — the process-wide cache in front of lib/storage/hub-role-store.js, the
// one place that normalizes a preflight, an intent hash and the revision CAS a caller must win, and
// the boundary that restores a business status when the DB-owner RPC has dropped it.
//
// WHAT THIS MODULE IS NOT. No runtime reconciler, no election, no trust
// grant, no fleet update, no database copy, no memory-home change, no PTY, no listener. Promotion is
// a saved CONFIGURATION plus a PENDING operation; the only states a commit may mint are `promoting`
// and `draining`.
//
// NO SQL HERE. Every read and write goes through `db.hubRoleStoreMutate(op, args)` — the single closed
// owner action db.js binds (the programStoreMutate pattern) — so the serving thread holds no handle.
// An owner-RPC failure arrives as a plain serialized error, so `BUSINESS_STATUS` restores the HTTP
// status from the business code (the owner worker is NOT changed).
//
// POPULATION IS POOL-WIDE, NOT PER MACHINE. The verified assignment
// ({authorityId, revision, coordinatorIds}) comes from the injected `effects` provider (which
// distributes it centrally), is validated strictly, keeps its PRIMARY/STANDBY ORDER, and — when the
// provider also supplies a verified roster — is re-planned with lib/fleet-population-policy.js. A
// caller-supplied list must match that assignment EXACTLY (same ids, same order), and no list is ever
// truncated 3→2. Without an assignment, an enabled role is saved SETUP-REQUIRED and admits no ambient
// population: this node is never elected a root because someone enabled it.

const crypto = require('node:crypto');
const { planPopulation } = require('./fleet-population-policy');
// The ONE strict reader/validator of the two closed responsibilities, shared with the memory
// and fleet route fences so the facade, the routes and the sender cannot drift apart.
const replicaAuthority = require('./replica-authority');

const CAPABILITIES = Object.freeze(['hub-role-v1', 'catalog-interest-v1']);
const HISTORY_MODES = Object.freeze(['existing', 'on-demand', 'offline']);
// Rule: a preview lasts as long as a human reads the dialog (10 min), NOT 30 s. Freshness is
// enforced by the effects-signature check (see the `effectSignature` comparison below) and the revision
// CAS; this TTL only bounds the in-memory `_preflights` map, so a longer window never admits a stale
// commit — it admits a human-paced one.
const PREFLIGHT_TTL_MS = 600_000;
const PREFLIGHT_LIMIT = 64;
const REQUEST_ID_MAX = 200;
const MAX_COORDINATORS = 2;
// The request id is the idempotency key and it also travels in a URL path (the owner dashboard
// orchestrator forwards it), so ONE opaque shape is enforced in both places.
const SAFE_ID_RE = /^[A-Za-z0-9_.:-]{1,200}$/;
const MAX_ID_LENGTH = 160;

// The business code -> HTTP status map. It lives HERE (and in lib/api/hub-role.js) so a code that
// crossed the owner RPC without its status still answers 400/403/404/409 instead of 500.
const BUSINESS_STATUS = Object.freeze({
  role_invalid: 400,
  request_id_reused: 400,
  request_too_large: 413,
  not_owner: 403,
  owner_channel_required: 403,
  owner_channel_route_invalid: 400,
  operation_not_found: 404,
  machine_unknown: 404,
  role_revision_conflict: 409,
  preflight_stale: 409,
  coordinator_assignment_required: 409,
  last_known_hub_ack_required: 409,
  migration_required: 409,
  capability_missing: 409,
  machine_identity_mismatch: 409,
  // The switch-driven responsibility MOVE refused — the assignee the caller
  // named is not the applied primary of the assignment this machine holds (or is behind it). The
  // store op (lib/storage/hub-role-store.js responsibilityMove) raises it with the two facts a
  // reconciler needs, `appliedPrimary` and `heldRevision`.
  responsibility_move_refused: 409,
  machine_unreachable: 503,
  role_unavailable: 503,
});

const UNCONFIGURED = Object.freeze({
  configured: false, enabled: false, revision: 0, historyMode: 'existing',
  coordinatorIds: [], state: 'unconfigured', updatedAt: 0,
});

function statusForCode(code) {
  return BUSINESS_STATUS[String(code || '')] || 0;
}

function roleError(code, message, status, extra = {}) {
  const error = new Error(message);
  error.name = 'HubRoleError';
  error.code = code;
  error.status = status || statusForCode(code) || 500;
  Object.assign(error, extra);
  return error;
}

/** Restore a business status the owner RPC dropped (never changes the code or the message). */
function withStatus(error) {
  if (error && !Number.isFinite(Number(error.status))) {
    const restored = statusForCode(error.code);
    if (restored) error.status = restored;
  }
  return error;
}

let _deps = {
  db: null,
  selfInstanceId: null,
  now: () => Date.now(),
  randomUUID: () => crypto.randomUUID(),
  onChanged: null,
  effects: null,
};
let _cache = { ...UNCONFIGURED, coordinatorIds: [] };
let _preflights = new Map();
/**
 * Restart recovery: the CURRENT durable operation — the row
 * the role's own revision names — as last READ. It is the runtime's resume point after a restart
 * (never an in-memory preflight), and it is deliberately NOT part of the public manifest: the copied
 * getter `currentHubRoleOperation()` is the only way out, keeping actor ids, preflight ids and
 * request hashes off the manifest/ETag path.
 */
let _operation = null;
/**
 * The two responsibility rows (`memory-home`, `fleet-updates`) as last READ, keyed by the closed
 * name. They are target-owned configuration that does NOT follow the hub role, so they live in their own
 * cache: a role read/write never derives them, and an unread/refused/malformed source reads as "no
 * assignment" rather than as some other machine's configuration.
 */
let _responsibilities = replicaAuthority.readResponsibilities(null);

function configure(deps = {}) {
  _deps = {
    db: deps.db || null,
    // A lazy accessor is accepted on purpose: the boot wiring registers this facade BEFORE the
    // instance identity is minted, so the id must be resolved per call, never stringified once.
    selfInstanceId: deps.selfInstanceId === undefined ? null : deps.selfInstanceId,
    now: typeof deps.now === 'function' ? deps.now : () => Date.now(),
    randomUUID: typeof deps.randomUUID === 'function' ? deps.randomUUID : () => crypto.randomUUID(),
    onChanged: typeof deps.onChanged === 'function' ? deps.onChanged : null,
    effects: deps.effects === undefined ? null : deps.effects,
  };
}

function _resetForTests() {
  _cache = { ...UNCONFIGURED, coordinatorIds: [] };
  _preflights = new Map();
  _operation = null;
  _responsibilities = replicaAuthority.readResponsibilities(null);
  _deps = { db: null, selfInstanceId: null, now: () => Date.now(), randomUUID: () => crypto.randomUUID(), onChanged: null, effects: null };
}

/** The ONE target identity: resolved per call from the configured accessor (string or function). */
function selfInstanceId() {
  const raw = _deps.selfInstanceId;
  let value = raw;
  if (typeof raw === 'function') {
    try { value = raw(); } catch { value = ''; } // expected: an unminted identity reads as empty
  }
  return value == null ? '' : String(value);
}

function _store() {
  const db = _deps.db;
  if (!db || typeof db.hubRoleStoreMutate !== 'function') {
    throw roleError('role_unavailable', 'the hub-role store is not available', 503, {});
  }
  return db;
}

async function _storeCall(op, args) {
  try {
    return await _store().hubRoleStoreMutate(op, args);
  } catch (error) {
    throw withStatus(error);
  }
}

/**
 * The coordinator-switch store ops, reached through the SAME `_storeCall` seam as the
 * role ops — no second owner action, no SQL here, no new boot wiring. The op name is a CLOSED set:
 * this door starts, advances and reads a switch row and nothing else, so a caller cannot reach an
 * unrelated store op by naming it.
 */
const SWITCH_STORE_OPS = Object.freeze(['switchStart', 'switchAdvance', 'switchRead']);

async function switchStoreCall(op, args) {
  const name = String(op === undefined || op === null ? '' : op);
  if (!SWITCH_STORE_OPS.includes(name)) {
    throw roleError('role_invalid', `unknown switch op: ${name}`, 400, { field: 'op' });
  }
  return _storeCall(name, args);
}

// --- reads --------------------------------------------------------------------------------------

function _applyRole(role) {
  if (!role) {
    _cache = { ...UNCONFIGURED };
    return _cache;
  }
  _cache = {
    configured: role.enabled !== null && role.enabled !== undefined,
    enabled: role.enabled === true,
    revision: Number(role.revision) || 0,
    historyMode: HISTORY_MODES.includes(String(role.historyMode)) ? String(role.historyMode) : 'existing',
    coordinatorIds: Array.isArray(role.coordinatorIds) ? role.coordinatorIds.map((id) => String(id)).slice(0, MAX_COORDINATORS) : [],
    state: String(role.state || 'unconfigured'),
    updatedAt: Number(role.updatedAt) || 0,
  };
  return _cache;
}

/**
 * Adopt the CURRENT operation view (or nothing). A malformed view reads as "no operation" — never as
 * a guessed state — and the caller can only ever receive a COPY.
 */
function _applyOperation(operation) {
  if (!operation || typeof operation !== 'object' || Array.isArray(operation)) {
    _operation = null;
    return _operation;
  }
  _operation = {
    requestId: String(operation.requestId || ''),
    actorPrincipalId: String(operation.actorPrincipalId || ''),
    requestSha256: String(operation.requestSha256 || ''),
    preflightId: String(operation.preflightId || ''),
    targetInstanceId: String(operation.targetInstanceId || ''),
    expectedRevision: Number(operation.expectedRevision) || 0,
    resultingRevision: Number(operation.resultingRevision) || 0,
    desiredEnabled: operation.desiredEnabled === true,
    desiredHistoryMode: String(operation.desiredHistoryMode || 'existing'),
    coordinatorIds: Array.isArray(operation.coordinatorIds) ? operation.coordinatorIds.map((id) => String(id)) : [],
    state: String(operation.state || ''),
    details: operation.details && typeof operation.details === 'object' ? { ...operation.details } : {},
    createdAt: Number(operation.createdAt) || 0,
    updatedAt: Number(operation.updatedAt) || 0,
  };
  return _operation;
}

/**
 * The INTERNAL, copied view of the durable operation the role revision currently names, or `null`.
 * Synchronous, no DB, no I/O — the cache is refreshed by `load()`, by a commit and by an advance.
 */
function currentHubRoleOperation() {
  return _operation ? { ..._operation, coordinatorIds: [..._operation.coordinatorIds], details: { ..._operation.details } } : null;
}

/** Adopt responsibility rows from any source; anything malformed reads as "no assignment". */
function _applyResponsibilities(source) {
  _responsibilities = replicaAuthority.copyResponsibilities(replicaAuthority.readResponsibilities(source === undefined ? null : source));
  return _responsibilities;
}

function _applyResponsibility(name, row) {
  if (replicaAuthority.isClosedResponsibilityName(name)) {
    _responsibilities[name] = replicaAuthority.normalizeResponsibilityRow(name, row);
  }
  return _responsibilities[name] || null;
}

/**
 * The synchronous, allocation-only view of the two responsibilities (each a copied row or
 * `null`). It performs NO store read: the cache is refreshed by `load()`, by an explicit owner
 * responsibility read/set, and cleared by `_resetForTests()`. A caller can never mutate the cache
 * through what it was handed.
 */
function currentMachineResponsibilities() {
  return replicaAuthority.copyResponsibilities(_responsibilities);
}

/** The manifest/ETag read: synchronous, allocation-free, no DB, no secrets. */
function currentHubRole() {
  return { ..._cache, coordinatorIds: [..._cache.coordinatorIds], capabilities: [...CAPABILITIES] };
}

async function _ownerReadRole() {
  const result = await _storeCall('read', {});
  return result ? result.role : null;
}

/** Boot read (owner-routed). A missing table/row keeps the unconfigured default — never throws. */
async function load() {
  // A reload invalidates every in-memory preflight: an id minted before a restart is stale, never
  // replayed (the OPERATION record, not the preflight, is what makes a retry idempotent).
  _preflights = new Map();
  // Clear BOTH caches FIRST — a failed/absent read must leave the unconfigured default, never the
  // role and authority of a configuration this process happened to read before (a reload is the boot
  // truth, not an amendment to the old one).
  _cache = { ...UNCONFIGURED, coordinatorIds: [] };
  _operation = null;
  _responsibilities = replicaAuthority.readResponsibilities(null);
  if (!_deps.db || typeof _deps.db.hubRoleStoreMutate !== 'function') return currentHubRole();
  try {
    const result = await _storeCall('read', {});
    _applyRole(result ? result.role : null);
    // The CURRENT operation rides the SAME read — a restart resumes the durable promoting /
    // degraded / draining operation instead of replaying a preflight it no longer holds.
    _applyOperation(result ? result.operation : null);
    if (result) _applyResponsibilities(result.responsibilities);
  } catch {
    // expected: pre-migration / pre-boot handle has no hub_role row — the default is the truth
  }
  return currentHubRole();
}

// --- effects ------------------------------------------------------------------------------------

/**
 * A count is KNOWN only when it is a real, finite, non-negative integer. A numeric string, a
 * NaN/Infinity, a float or a negative is `null` — never coerced into a plausible-looking number
 * (an UNKNOWN sample never reads as a known zero).
 */
function _strictCount(value) {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 ? value : null;
}

/** One hub/blocker entry: a record, or the bare id string the manifest readers also accept. */
function _isEffectEntry(value) {
  if (typeof value === 'string') return value.length > 0;
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

/**
 * The bounded effect snapshot a caller may be shown. A count that is not a finite
 * non-negative integer reads as 0 and marks the sample UNKNOWN, and anything this box does not KNOW
 * is `effectsUnknown: true` — never a known-safe alternative. The population assignment is only
 * accepted fully valid: a non-empty authority, a positive safe-integer revision and 1..2 DISTINCT
 * bounded ids in PRIMARY-then-STANDBY order. When the provider also supplies a verified roster,
 * lib/fleet-population-policy.js re-plans the assignment against it (the same planner that bounds the
 * fleet) — a plan refusal means no verified assignment, never a partial one.
 */
function effectsSnapshot() {
  const raw = typeof _deps.effects === 'function' ? _deps.effects() : _deps.effects;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return {
      activeViewers: 0, pendingRequests: 0, alternateHubs: [], coordinatorBlockers: [],
      effectsUnknown: true, populationAssignment: null,
    };
  }
  const count = (value) => (Number.isFinite(Number(value)) ? Math.max(0, Math.trunc(Number(value))) : 0);
  const viewers = _strictCount(raw.activeViewers);
  const pending = _strictCount(raw.pendingRequests);
  const hubs = Array.isArray(raw.alternateHubs) && raw.alternateHubs.every(_isEffectEntry) ? raw.alternateHubs : null;
  const blockers = Array.isArray(raw.coordinatorBlockers) && raw.coordinatorBlockers.every(_isEffectEntry)
    ? raw.coordinatorBlockers
    : null;
  // An INCOMPLETE or MALFORMED sample is `effectsUnknown: true`: the counts still RENDER as 0 (a UI
  // needs a number) but that 0 is never proof, and the provider must say `effectsUnknown: false`
  // explicitly — a forgotten flag cannot silently become "known".
  //
  // A count that is NOT a finite non-negative integer stays `null` — it is never
  // coalesced to a plausible-looking 0. The presenter renders `null` as "unknown" (its own rule
  // "unknown is not zero"), and the preflight and the commit both run THIS function, so the effect
  // signature the commit compares is computed from the same values either way.
  const effectsUnknown = raw.effectsUnknown !== false
    || viewers === null || pending === null || hubs === null || blockers === null;
  return {
    activeViewers: viewers,
    pendingRequests: pending,
    alternateHubs: (hubs || []).slice(0, 32).map((hub) => ({
      instanceId: String((hub && hub.instanceId) || '').slice(0, 160),
      label: String((hub && hub.label) || '').slice(0, 160),
    })),
    coordinatorBlockers: (blockers || []).slice(0, 32).map((row) => ({
      name: String((row && row.name) || '').slice(0, 64),
      assigneeInstanceId: String((row && row.assigneeInstanceId) || '').slice(0, 160),
      revision: count(row && row.revision),
    })),
    effectsUnknown,
    populationAssignment: _verifiedAssignment(raw),
  };
}

function _verifiedAssignment(raw) {
  const source = raw.populationAssignment;
  if (!source || typeof source !== 'object' || Array.isArray(source)) return null;
  // EVERY field is validated on its ORIGINAL value, before any normalization: a string that is too
  // long, or not a string at all, is a refusal — never trimmed or sliced into another identity that
  // might then "match" a request.
  if (typeof source.authorityId !== 'string') return null;
  const authorityId = source.authorityId;
  if (!authorityId || authorityId.length > MAX_ID_LENGTH) return null;
  if (typeof source.revision !== 'number' || !Number.isSafeInteger(source.revision) || source.revision <= 0) return null;
  const revision = source.revision;
  if (!Array.isArray(source.coordinatorIds)) return null;
  const ids = source.coordinatorIds;
  const idsValid = ids.length >= 1 && ids.length <= MAX_COORDINATORS
    && ids.every((id) => typeof id === 'string' && id.length >= 1 && id.length <= MAX_ID_LENGTH)
    && new Set(ids).size === ids.length;
  if (!idsValid) return null;
  const roster = Array.isArray(raw.roster) ? raw.roster : null;
  if (roster) {
    // The planner is the fleet's own bound: it refuses an unknown/over-limit assignment outright.
    const plan = planPopulation({ members: roster, coordinatorIds: ids, selfInstanceId: selfInstanceId() });
    if (!plan || plan.ok !== true) return null;
  }
  return { authorityId, revision, coordinatorIds: [...ids], rosterVerified: !!roster };
}

function _publicEffects(effects) {
  return {
    activeViewers: effects.activeViewers,
    pendingRequests: effects.pendingRequests,
    alternateHubs: effects.alternateHubs,
    coordinatorBlockers: effects.coordinatorBlockers,
    effectsUnknown: effects.effectsUnknown,
  };
}

/**
 * The preflight/commit effect signature. The ASSIGNMENT is ALWAYS part of it: a reassignment between
 * the two steps is a changed preview for either intent and must be refused, not silently applied.
 *
 * The coordinator blocker list participates ONLY for a DEMOTION (`enabled === false`). A blocker is a
 * demotion constraint — it can never block the act of promoting — so a memory-home / fleet-updates
 * blocker that appears or moves between a promotion's preflight and its commit is not a changed
 * preview. A demotion keeps comparing it (its own preflight refuses on a live blocker), and every
 * other live effect field is retained for both intents.
 */
function effectSignature(effects, enabled) {
  const signature = {
    activeViewers: effects.activeViewers,
    pendingRequests: effects.pendingRequests,
    alternateHubs: effects.alternateHubs,
    effectsUnknown: effects.effectsUnknown,
  };
  if (enabled !== true) signature.coordinatorBlockers = effects.coordinatorBlockers;
  return JSON.stringify({ ...signature, populationAssignment: effects.populationAssignment || null });
}

// --- preflight ----------------------------------------------------------------------------------

function normalizePreflightInput(input = {}) {
  if (typeof input.enabled !== 'boolean') {
    throw roleError('role_invalid', 'enabled must be a boolean', 400, { field: 'enabled' });
  }
  const enabled = input.enabled;
  const historyMode = input.historyMode === undefined || input.historyMode === null
    ? (enabled ? 'on-demand' : 'existing')
    : String(input.historyMode);
  if (!HISTORY_MODES.includes(historyMode)) {
    throw roleError('role_invalid', `unknown historyMode: ${historyMode}`, 400, { field: 'historyMode' });
  }
  const expectedRevision = Number(input.expectedRevision);
  if (!Number.isInteger(expectedRevision) || expectedRevision < 0) {
    throw roleError('role_invalid', 'expectedRevision must be a non-negative integer', 400, { field: 'expectedRevision' });
  }
  let coordinatorIds = [];
  if (input.coordinatorIds !== undefined && input.coordinatorIds !== null) {
    if (!Array.isArray(input.coordinatorIds)) {
      throw roleError('role_invalid', 'coordinatorIds must be an array', 400, { field: 'coordinatorIds' });
    }
    // Never truncated and never coerced: a 3-id list is REFUSED, not narrowed to the first two, and
    // a non-string entry is refused rather than stringified into an id that happens to match.
    coordinatorIds = [...input.coordinatorIds];
    if (coordinatorIds.length < 1 || coordinatorIds.length > MAX_COORDINATORS
      || coordinatorIds.some((id) => typeof id !== 'string' || !id || id.length > MAX_ID_LENGTH)
      || new Set(coordinatorIds).size !== coordinatorIds.length) {
      throw roleError('role_invalid', `coordinatorIds must be 1..${MAX_COORDINATORS} unique non-empty ids`, 400, { field: 'coordinatorIds' });
    }
  }
  return {
    enabled,
    historyMode,
    coordinatorIds,
    expectedRevision,
    acknowledgeLocalOnly: input.acknowledgeLocalOnly === true,
  };
}

// ORDER IS THE PROTOCOL (primary, then standby): the hash preserves the caller's order.
function requestHashOf(intent) {
  return crypto.createHash('sha256').update(JSON.stringify({
    enabled: intent.enabled,
    historyMode: intent.historyMode,
    coordinatorIds: [...intent.coordinatorIds],
    expectedRevision: intent.expectedRevision,
  })).digest('hex');
}

function _prunePreflights() {
  if (_preflights.size <= PREFLIGHT_LIMIT) return;
  const overflow = _preflights.size - PREFLIGHT_LIMIT;
  let removed = 0;
  for (const key of _preflights.keys()) {
    if (removed >= overflow) break;
    _preflights.delete(key); // oldest first: a Map preserves insertion order
    removed += 1;
  }
}

async function preflightHubRole(input, ownerContext = {}) {
  // A preflight is an OWNER read: no principal, no preview.
  if (!ownerContext || ownerContext.isOwner !== true) {
    throw roleError('not_owner', 'only the target owner may preview a role change', 403, {});
  }
  const intent = normalizePreflightInput(input);

  // The revision is checked HERE, against the owner's own row — not only at commit.
  const current = await _ownerReadRole();
  const currentRevision = current ? current.revision : 0;
  if (currentRevision !== intent.expectedRevision) {
    throw roleError('role_revision_conflict', `role revision is ${currentRevision}, expected ${intent.expectedRevision}`, 409, {
      expectedRevision: intent.expectedRevision, currentRevision,
    });
  }
  // The demotion constraints below apply ONLY when this change actually DISABLES a hub. A request
  // that merely edits history (or any other field) while the target stays a box carries
  // `enabled:false` too — the stored role already was `enabled:false` (or unconfigured), so nothing
  // is being disabled and neither the coordinator nor the last-known-hub rule has anything to guard.
  const disablesHub = intent.enabled === false && !!current && current.enabled === true;

  const effects = effectsSnapshot();
  const assignment = effects.populationAssignment;
  const targetInstanceId = String(ownerContext.targetInstanceId || selfInstanceId() || '');

  // A coordinator blocker is a DEMOTION constraint ONLY. A
  // target that currently holds the memory home (or is the update writer, or is an assigned
  // population root) blocks DISABLING that target — the owner must explicitly reassign first — but it
  // can never block a PROMOTION, which is exactly the act that makes the box able to serve.
  if (disablesHub && effects.coordinatorBlockers.length) {
    throw roleError('coordinator_assignment_required', 'an independent coordinator responsibility blocks this change', 409, {
      coordinatorBlockers: effects.coordinatorBlockers,
    });
  }
  // A caller-supplied list is accepted only as an EXACT, ORDERED match of a verified assignment.
  if (intent.coordinatorIds.length) {
    const matches = !!assignment
      && assignment.coordinatorIds.length === intent.coordinatorIds.length
      && assignment.coordinatorIds.every((id, index) => id === intent.coordinatorIds[index]);
    if (!matches) {
      throw roleError('coordinator_assignment_required', 'no verified pool-wide population assignment matches these coordinatorIds', 409, {
        coordinatorIds: intent.coordinatorIds,
      });
    }
  }
  if (disablesHub && effects.alternateHubs.length === 0 && intent.acknowledgeLocalOnly !== true) {
    throw roleError('last_known_hub_ack_required', 'disabling the last known hub needs acknowledgeLocalOnly', 409, {});
  }

  const resolvedCoordinatorIds = intent.coordinatorIds.length
    ? [...intent.coordinatorIds]
    : (assignment ? [...assignment.coordinatorIds] : []);
  const setupRequired = intent.enabled && !assignment;

  const now = Number(_deps.now()) || 0;
  const preflightId = String(_deps.randomUUID());
  const record = {
    preflightId,
    principalId: String(ownerContext.principalId || ''),
    targetInstanceId,
    requestHash: requestHashOf(intent),
    expectedRevision: intent.expectedRevision,
    effectSignature: effectSignature(effects, intent.enabled),
    intent,
    coordinatorIds: resolvedCoordinatorIds,
    setupRequired,
    channel: ownerContext.channel || { kind: 'self', targetInstanceId },
    createdAt: now,
    expiresAt: now + PREFLIGHT_TTL_MS,
  };
  _preflights.set(preflightId, record);
  _prunePreflights();

  return {
    ok: true,
    preflightId,
    requestHash: record.requestHash,
    expiresAt: record.expiresAt,
    setupRequired,
    channel: record.channel,
    effects: _publicEffects(effects),
    role: currentHubRole(),
  };
}

// --- commit -------------------------------------------------------------------------------------

function _requireOwner(ownerContext) {
  if (!ownerContext || ownerContext.isOwner !== true) {
    throw roleError('not_owner', 'only the target owner may change its role', 403, {});
  }
  const principalId = String(ownerContext.principalId || '');
  if (!principalId) throw roleError('not_owner', 'an owner principal id is required', 403, {});
  return principalId;
}

async function setHubRole(input = {}, ownerContext = {}) {
  const actor = _requireOwner(ownerContext);
  const requestId = String(input.requestId || '');
  // One opaque shape, enforced identically here and in getHubRoleOperation: the id is also part of a
  // forwarded URL path, so a caller cannot smuggle a path or a separator through it.
  if (!SAFE_ID_RE.test(requestId) || requestId.length > REQUEST_ID_MAX) {
    throw roleError('role_invalid', `requestId must match ${SAFE_ID_RE} and be at most ${REQUEST_ID_MAX} chars`, 400, { field: 'requestId' });
  }
  const preflightId = String(input.preflightId || '');
  const expectedRevision = Number(input.expectedRevision);
  if (!Number.isInteger(expectedRevision) || expectedRevision < 0) {
    throw roleError('role_invalid', 'expectedRevision must be a non-negative integer', 400, { field: 'expectedRevision' });
  }

  // (1) FIRST: an operation this target already recorded REPLAYS — the same actor + preflight id +
  // expected revision still resolves to the original operation after a restart or a preflight expiry,
  // and never mints a second effect.
  const existing = await _storeCall('operation', { requestId });
  if (existing && existing.operation) {
    const op = existing.operation;
    if (op.actorPrincipalId !== actor) {
      throw roleError('request_id_reused', 'this request id belongs to another actor', 400, { requestId });
    }
    if (op.preflightId !== preflightId || op.expectedRevision !== expectedRevision) {
      throw roleError('role_revision_conflict', 'this request id was recorded with different intent', 409, { requestId });
    }
    _applyOperation(op);
    return { ok: true, replayed: true, operation: op, role: currentHubRole() };
  }

  // (2) THEN: the owner's own revision, before any live-preflight requirement — a NEW request that
  // names a revision the target has already moved past is a revision conflict, not a stale preflight.
  const current = await _ownerReadRole();
  const currentRevision = current ? current.revision : 0;
  if (currentRevision !== expectedRevision) {
    throw roleError('role_revision_conflict', `role revision is ${currentRevision}, expected ${expectedRevision}`, 409, {
      expectedRevision, currentRevision, requestId,
    });
  }

  // (3) THEN: the live preflight, which is authoritative for the intent it normalized.
  const record = _preflights.get(preflightId);
  const now = Number(_deps.now()) || 0;
  if (!record || now > record.expiresAt) {
    throw roleError('preflight_stale', 'this preflight is not live (expired, consumed or pre-restart)', 409, { preflightId });
  }
  if (record.principalId !== actor) {
    throw roleError('not_owner', 'this preflight belongs to another principal', 403, { preflightId });
  }
  const effectsNow = effectsSnapshot();
  if (effectSignature(effectsNow, record.intent.enabled) !== record.effectSignature) {
    throw roleError('preflight_stale', 'the machine effects (or the population assignment) changed since this preflight', 409, { preflightId });
  }

  const result = await _storeCall('commit', {
    requestId,
    preflightId,
    actorPrincipalId: actor,
    requestSha256: record.requestHash,
    targetInstanceId: record.targetInstanceId,
    expectedRevision,
    enabled: record.intent.enabled,
    historyMode: record.intent.historyMode,
    coordinatorIds: record.coordinatorIds,
    at: now,
    details: {
      setupRequired: record.setupRequired === true,
      // A saved configuration with no verified assignment admits NO ambient population (the runtime
      // distributes the assignment). A report — never a fallback to "this node is the root".
      runtimePopulation: record.setupRequired ? 'setup-required' : 'assigned',
      acknowledgeLocalOnly: record.intent.acknowledgeLocalOnly === true,
    },
  });
  _preflights.delete(preflightId);
  _applyRole(result && result.role);
  _applyOperation(result && result.operation);
  if (_deps.onChanged) {
    try { _deps.onChanged(currentHubRole()); } catch { /* expected: a listener failure never fails the write */ }
  }
  return { ok: true, replayed: false, operation: result.operation, role: currentHubRole() };
}

/** The owner read behind GET /api/hub-role/operations/:requestId. A miss is `null`, never a throw. */
async function getHubRoleOperation(requestId, ownerContext = {}) {
  _requireOwner(ownerContext);
  const id = String(requestId || '');
  if (!SAFE_ID_RE.test(id)) {
    throw roleError('role_invalid', 'requestId must match the opaque id shape', 400, { field: 'requestId' });
  }
  const result = await _storeCall('operation', { requestId: id });
  return result && result.operation ? { ok: true, operation: result.operation } : null;
}

/** The future reconciler seam: the closed, monotonic advance. No runtime caller yet. */
async function advanceHubRoleOperation(input = {}, ownerContext = {}) {
  _requireOwner(ownerContext);
  const result = await _storeCall('advance', {
    requestId: String(input.requestId || ''),
    expectedRevision: Number(input.expectedRevision),
    state: String(input.state || ''),
    details: input.details && typeof input.details === 'object' ? input.details : {},
    at: Number(_deps.now()) || 0,
  });
  _applyRole(result && result.role);
  _applyOperation(result && result.operation);
  if (_deps.onChanged) {
    try { _deps.onChanged(currentHubRole()); } catch { /* expected: a listener failure never fails the write */ }
  }
  return { ok: true, operation: result.operation, role: currentHubRole() };
}

// --- responsibilities ----------------------------------------------------------------------

async function readMachineResponsibility(name, ownerContext = {}) {
  _requireOwner(ownerContext);
  const result = await _storeCall('responsibilityRead', { name: String(name || '') });
  const row = result ? result.responsibility : null;
  const cached = _applyResponsibility(String(name || ''), row);
  // A COPY: the caller must not be able to mutate what the next reader (the fences) sees.
  return cached ? { ...cached } : null;
}

async function setMachineResponsibility(input = {}, ownerContext = {}) {
  _requireOwner(ownerContext);
  // Validate the ORIGINAL values before the owner RPC. Coercing here would be worse than useless:
  // `Number(undefined)`/`Number('garbage')` is NaN, the store's toInt fallback turns that into 0, and
  // a 0 revision would create the FIRST assignment out of a request that never named a revision.
  const assignee = input.assigneeInstanceId;
  if (typeof assignee !== 'string' || !assignee || assignee.length > MAX_ID_LENGTH) {
    throw roleError('role_invalid', `assigneeInstanceId must be a non-empty string of at most ${MAX_ID_LENGTH} chars`, 400, { field: 'assigneeInstanceId' });
  }
  const revision = input.expectedRevision;
  if (typeof revision !== 'number' || !Number.isSafeInteger(revision) || revision < 0) {
    throw roleError('role_invalid', 'expectedRevision must be a non-negative safe integer', 400, { field: 'expectedRevision' });
  }
  const result = await _storeCall('responsibilitySet', {
    name: String(input.name || ''),
    assigneeInstanceId: assignee,
    expectedRevision: revision,
    at: Number(_deps.now()) || 0,
  });
  // The cache follows the owner's write, and the existing role listeners are notified with the role
  // object FIRST (the responsibility snapshot rides along as optional metadata).
  _applyResponsibility(String(input.name || ''), result ? result.responsibility : null);
  if (_deps.onChanged) {
    try { _deps.onChanged(currentHubRole(), { responsibilities: currentMachineResponsibilities() }); } catch { /* expected: a listener failure never fails the write */ }
  }
  return { ok: true, responsibility: result.responsibility };
}

/**
 * The SWITCH-DRIVEN memory-home move, owner-only like every other write here.
 * Same shape and same cache discipline as `setMachineResponsibility` above, and the same closed store
 * seam (`responsibilityMove`) — this facade validates nothing the store already validates by TYPE, so
 * a missing/ill-typed field reaches the store's own `role_invalid` (400) instead of being coerced
 * into a value the caller never sent. The authorisation is the store's own invariant, not a caller's
 * say-so: the assignee must BE the applied primary of the assignment this machine holds, at a
 * revision no higher than `assignmentRevision`. Anything else is `responsibility_move_refused` (409)
 * carrying `appliedPrimary` and `heldRevision`.
 */
async function moveMachineResponsibility(input = {}, ownerContext = {}) {
  _requireOwner(ownerContext);
  const name = String(input.name || '');
  const result = await _storeCall('responsibilityMove', {
    name,
    assigneeInstanceId: input.assigneeInstanceId,
    assignmentRevision: input.assignmentRevision,
    at: Number(_deps.now()) || 0,
  });
  // The cache follows the owner's write — exactly as `setMachineResponsibility` does it, so the
  // fences and listeners see the moved row immediately.
  _applyResponsibility(name, result ? result.responsibility : null);
  if (_deps.onChanged) {
    try { _deps.onChanged(currentHubRole(), { responsibilities: currentMachineResponsibilities() }); } catch { /* expected: a listener failure never fails the write */ }
  }
  return { ok: true, responsibility: result.responsibility };
}

/**
 * The same-machine RE-KEY, the
 * closed store op that renames the current-owner pointers still naming a PROVEN prior id. Reached
 * through the SAME `_storeCall` seam as every other write here — no new owner action, no SQL on the
 * serving thread. It is deliberately NOT owner-gated: the proof is carried by the durable alias row,
 * not by a caller's principal, and the op itself refuses anything that is not a proven old→new pair.
 * On a real change the role/responsibility caches are refreshed through the store's own `read`, so the
 * ETag/manifest path stops publishing the dead id immediately.
 */
async function successorRekey(input = {}) {
  const result = await _storeCall('successorRekey', {
    priorId: input.priorId,
    successorId: input.successorId,
    at: Number(_deps.now()) || 0,
  });
  const changed = result && result.changed;
  if (changed && (changed.responsibilities.length > 0 || changed.coordinator || changed.hubRole)) {
    try {
      const fresh = await _storeCall('read', {});
      _applyRole(fresh ? fresh.role : null);
      _applyOperation(fresh ? fresh.operation : null);
      if (fresh) _applyResponsibilities(fresh.responsibilities);
    } catch {
      // expected: the re-key is already DURABLE in the store; a cache refresh fault must not fail it
    }
    if (_deps.onChanged) {
      try { _deps.onChanged(currentHubRole(), { responsibilities: currentMachineResponsibilities() }); } catch { /* expected: a listener failure never fails the write */ }
    }
  }
  return result;
}

module.exports = {
  configure,
  load,
  currentHubRole,
  currentHubRoleOperation,
  preflightHubRole,
  setHubRole,
  getHubRoleOperation,
  advanceHubRoleOperation,
  readMachineResponsibility,
  setMachineResponsibility,
  moveMachineResponsibility,
  successorRekey,
  currentMachineResponsibilities,
  selfInstanceId,
  switchStoreCall,
  SWITCH_STORE_OPS,
  effectsSnapshot,
  effectSignature,
  normalizePreflightInput,
  _resetForTests,
  CAPABILITIES,
  BUSINESS_STATUS,
  PREFLIGHT_TTL_MS,
  PREFLIGHT_LIMIT,
};
