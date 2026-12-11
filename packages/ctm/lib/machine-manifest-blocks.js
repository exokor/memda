'use strict';

// The box manifest's block readers — the hub's ONE read of the three fixed shapes a box publishes
// about itself: its minted instance id, its `executionHost` settings/identity block, and its
// `build` stamp. They are pure functions of the manifest body (no module state, no clock, no
// network), which is why they live on their own: lib/machine-registry.js is at its size ceiling
// (lint/file-size.config.json's maxFileLines) and keeps only the one-line destructure at its top.
//
// Display fields NEVER come from the roster — the manifest is the authority, and
// this is the one place the probe sweep reads them.
//
// The reach mark is read
// here too. Keeping ONE spelling of the token (lib/member-dial-candidates.js, a pure LEAF) is what
// makes a manifest read here and a dial-list decision there impossible to drift apart.
const { normalizeReachMark } = require('./member-dial-candidates');

function _string(value, max = 1000) {
  return String(value == null ? '' : value).trim().slice(0, max);
}

// The manifest's instance id, from the same three shapes server.js's golive probe accepts
// (server.js:13009): {manifest:{instanceId}}, {instance:{…}} and a bare manifest body.
function manifestInstanceId(body) {
  const manifest = (body && (body.manifest || body.instance)) || body || {};
  return _string(
    manifest.instanceId || manifest.instance_id || manifest.id
    || (body && (body.instanceId || body.instance_id)) || '',
    160,
  );
}

/**
 * The machine-owned settings and host identity, read off the manifest's
 * `executionHost` block. Display fields NEVER come from the roster — the manifest is the
 * authority, and this is the one place the sweep reads them.
 *
 * The block also carries the box's REACH MARK, additively and
 * only when the box published the one value this build implements. `reach: 'link-only'` says the box
 * hosts no inbound address, so a reader must not dial the pins it still holds
 * (lib/member-dial-candidates.js `linkOnlyRow`). A box that publishes nothing, or anything else,
 * reads back exactly the six-field block it always did.
 */
function manifestHostBlock(body) {
  const manifest = (body && (body.manifest || body.instance)) || body || {};
  const host = manifest.executionHost || manifest.execution_host || {};
  const reach = normalizeReachMark(host.reach);
  return {
    displayName: _string(host.displayName || host.display_name || host.hostLabel || host.hostname || '', 160),
    favorite: host.favorite === true || host.favorite === 1,
    hidden: host.hidden === true || host.hidden === 1,
    os: _string(host.os || host.platform || '', 40),
    arch: _string(host.arch || '', 40),
    hostname: _string(host.hostname || '', 160),
    ...(reach ? { reach } : {}),
  };
}

/**
 * The manifest's `build` block — the box's own version truth (`lib/instance-manifest.js`
 * publishes `{ version, sha, builtAt, release }`). Each field is bounded; a manifest without the
 * block (an older box) reads as three empty strings, never undefined, so a reader can tell "no
 * build published" from "never probed" (`null`).
 */
function manifestBuildBlock(body) {
  const manifest = (body && (body.manifest || body.instance)) || body || {};
  const build = manifest.build || {};
  return {
    sha: _string(build.sha, 64),
    version: _string(build.version, 64),
    release: _string(build.release, 64),
  };
}

// The
// hub role a REMOTE box publishes about itself, read off its manifest's additive `hub` block.
//
// WHAT THIS IS FOR. The deployment `role`/`primary` fields already exist and mean something else
// (primary/mirror/edge/client); the hub block is the target-owned role, so a reader must never
// reinterpret the old field. This is the bounded reader for the new one.
//
// FAIL-CLOSED BOUNDS. A block that is present but malformed — an unknown state, a negative or
// fractional revision, a non-boolean enabled, an unknown history mode, or more than two coordinators
// (The fixed population bound) — reads as `state: 'unknown'` with `enabled: false` and no
// coordinators, i.e. NOT READY. Capability names are filtered to the two this build understands, so
// an unknown string can never be echoed through as if it were negotiated.
//
// `null` means "this box published no hub block at all" (an older/unconfigured peer), which is a
// different, equally honest answer from "published an invalid one".
const HUB_BLOCK_STATES = Object.freeze(['unconfigured', 'promoting', 'ready', 'degraded', 'draining', 'box', 'failed']);
const HUB_BLOCK_HISTORY_MODES = Object.freeze(['existing', 'on-demand', 'offline']);
const HUB_BLOCK_CAPABILITIES = Object.freeze(['hub-role-v1', 'catalog-interest-v1']);
const HUB_BLOCK_MAX_COORDINATORS = 2;

// The two ADDITIVE, OPTIONAL observation fields of the same block — the
// RUNTIME observation (`observed`) and the data producer's readiness (`data`). Both are bounded here
// for the writer (lib/instance-manifest.js#normalizeHubRoleBlock) and the reader alike, so a peer can
// never smuggle an unbounded string, an actor, an operation id, a request id or an origin vector into
// a UI through them. A field that is PRESENT but unknown/malformed reads as the honest not-ready
// object; a field that is ABSENT is not emitted at all (the exact legacy block shape). A block this
// build cannot read AT ALL (an unknown state, a bad revision, a bad coordinator list) publishes
// neither field: the whole block already reads not-ready, and deriving an observation from a block we
// refused would be a claim about a box we could not understand.
const HUB_OBSERVED_STATES = Object.freeze([...HUB_BLOCK_STATES, 'unknown']);
const HUB_DATA_MODES = Object.freeze(['unconfigured', 'primary', 'nonprimary', 'invalid', 'unknown']);
const HUB_REASON_MAX = 64;
const HUB_COORDINATOR_ID_MAX = 160;

// The
// phone-origin FLEET FACT — the coordinator's phone-URL verdict, published inside its `hub` block and
// read by every hub. Bounded HERE for the writer (lib/instance-manifest.js#normalizeHubRoleBlock) and
// the reader (manifestHubBlock) alike, so one implementation serves both and the two can never drift.
//
// The fact only ever says WHERE the phone URL is held and WHY it is not (`held`, `claiming`, `claimed`,
// `blocked`, `not_coordinator`); its `reason` is a bounded token, never free text — a relay that
// printed something else into its `code` field must not be able to put arbitrary words on every
// machine's Machines card. A value this build cannot read is DROPPED (the key is simply absent), never
// guessed, and an unreadable `checkedAt` drops the whole fact rather than leaving a verdict whose age
// no reader can judge.
const PHONE_ORIGIN_STATE_MAX = 40;
const PHONE_ORIGIN_SLUG_MAX = 64;
const PHONE_ORIGIN_HOST_MAX = 255;
const PHONE_ORIGIN_REASON_MAX = 64;
const PHONE_ORIGIN_MACHINE_ID_MAX = 160;

// The
// phone-URL READINESS fleet fact — every machine's OWN answer to "can this box hold the phone URL?"
// (`{ready, reason}`: relay client enrolled, tunnel connected), published inside its `hub` block and
// read by every hub. Bounded HERE for the writer (lib/instance-manifest.js#normalizeHubRoleBlock) and
// the reader (manifestHubBlock) alike, so a published fact and a peer's read of it cannot drift. Its
// `reason` uses the same bounded-token reader as the phone-origin fact; a value this build cannot read
// is DROPPED (the key is simply absent), never guessed.

/** A bounded reason token (`setup_required`, `per_node_verified`, …): never free text, never a path. */
function _hubReason(value) {
  if (typeof value !== 'string') return null;
  if (!value || value.length > HUB_REASON_MAX) return null;
  return /^[a-z0-9][a-z0-9_-]*$/.test(value) ? value : null;
}

/** A hub-clock stamp: a positive safe integer, or `null` for "never observed" (never 0-as-known). */
function _hubStamp(value) {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : null;
}

/** The honest unknown: NOT READY, nothing claimed, nothing known. */
function _unknownHubObservation() {
  return { state: 'unknown', ready: false, reason: null, observedAt: null };
}

/** The honest unknown readiness: NOT READY, no mode, no stamp. */
function _unknownHubDataReadiness() {
  return { ready: false, reason: null, mode: 'unknown', observedAt: null };
}

/**
 * The bounded runtime observation — `{state, ready, reason, observedAt}`. `ready` is the
 * OBSERVED readiness and is deliberately INDEPENDENT of the block's own desired `state`: a desired
 * `ready` never masks an observed `degraded` (they are separate fields, and this one is only ever
 * true when the publisher said so).
 */
function normalizeHubObservation(source) {
  if (!source || typeof source !== 'object' || Array.isArray(source)) return _unknownHubObservation();
  return {
    state: typeof source.state === 'string' && HUB_OBSERVED_STATES.includes(source.state) ? source.state : 'unknown',
    ready: source.ready === true,
    reason: _hubReason(source.reason),
    observedAt: _hubStamp(source.observedAt),
  };
}

/**
 * The bounded data readiness — `{ready, reason, mode, observedAt}`. Two accepted sources, one
 * output shape:
 *   * a PEER's already-canonical block (`{ready, reason, mode, observedAt}`);
 *   * the ACTUAL producer snapshot (lib/population-data.js#snapshot), whose `observedAt` is the
 *     getter's wall time and whose `lastResult.observedAt` is the last REAL tick. A producer snapshot
 *     is recognized by its `lastResult` key and is bound to `lastResult.observedAt` (null when it has
 *     never ticked): publishing the getter's wall time would churn the manifest ETag on every read,
 *     which is exactly what the manifest/ETag path must not do.
 */
function normalizeHubDataReadiness(source) {
  if (!source || typeof source !== 'object' || Array.isArray(source)) return _unknownHubDataReadiness();
  const reason = source.readyReason === undefined ? source.reason : source.readyReason;
  let observedAt = null;
  if (Object.prototype.hasOwnProperty.call(source, 'lastResult')) {
    observedAt = source.lastResult ? _hubStamp(source.lastResult.observedAt) : null;
  } else {
    observedAt = _hubStamp(source.observedAt);
  }
  return {
    ready: source.ready === true,
    reason: _hubReason(reason),
    mode: typeof source.mode === 'string' && HUB_DATA_MODES.includes(source.mode) ? source.mode : 'unknown',
    observedAt,
  };
}

/**
 * The phone-origin fleet fact, bounded — `{state, slug, hostname, epoch, reason, checkedAt,
 * machineId}`, or `null` when there is no readable verdict. The ONE normalizer behind both
 * `normalizeHubRoleBlock` (what this box publishes) and `manifestHubBlock` (what a hub reads), so a
 * published fact and a peer's read of it are byte-identical by construction.
 */
function normalizePhoneOriginFact(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const state = typeof raw.state === 'string' ? raw.state.trim().slice(0, PHONE_ORIGIN_STATE_MAX) : '';
  if (!state) return null; // a fact with no state is no verdict
  const hasStamp = raw.checkedAt !== undefined && raw.checkedAt !== null && raw.checkedAt !== '';
  const checkedAt = _phoneOriginStamp(raw.checkedAt);
  // An unreadable stamp drops the WHOLE fact: a reader could not age it, and a verdict of unknowable
  // age is exactly the "held" claim this field exists to qualify.
  if (hasStamp && checkedAt === null) return null;
  return {
    state,
    slug: typeof raw.slug === 'string' && raw.slug ? raw.slug.slice(0, PHONE_ORIGIN_SLUG_MAX) : null,
    hostname: typeof raw.hostname === 'string' && raw.hostname ? raw.hostname.slice(0, PHONE_ORIGIN_HOST_MAX) : null,
    epoch: Number.isInteger(raw.epoch) && raw.epoch >= 0 ? raw.epoch : null,
    reason: _phoneOriginReason(raw.reason),
    checkedAt,
    machineId: _string(raw.machineId, PHONE_ORIGIN_MACHINE_ID_MAX),
    // True when this machine is SERVING the phone URL as the pool
    // standby right now. A boolean and nothing else; absent/unreadable reads false, so an older
    // publisher's fact is unchanged. The four standby STATES (`standby_off`, `standby_waiting`,
    // `standby_held`, `standby_serving`) travel in `state` above, which was already a bounded string.
    servingStandby: raw.servingStandby === true,
  };
}

/** The fact's reason as a bounded token (`relay_not_enrolled`, …): never free text, never a path. */
function _phoneOriginReason(value) {
  if (typeof value !== 'string') return null;
  if (!value || value.length > PHONE_ORIGIN_REASON_MAX) return null;
  return /^[a-z0-9][a-z0-9_-]*$/.test(value) ? value : null;
}

/** The fact's tick stamp as a canonical ISO string, or `null` when missing/unreadable. */
function _phoneOriginStamp(value) {
  const raw = typeof value === 'string' ? value.trim() : value;
  if (raw === undefined || raw === null || raw === '') return null;
  const ms = typeof raw === 'number' ? raw : Date.parse(String(raw));
  return Number.isFinite(ms) && ms > 0 ? new Date(ms).toISOString() : null;
}

/**
 * The phone-URL readiness fact, bounded — `{ready, reason, checkedAt}`, or `null` when there is
 * no readable verdict. `ready` is a BOOLEAN and nothing else: a missing/non-boolean `ready` is not a
 * verdict at all, and it reads as absent — which the switch preflight treats as `unknown`/needs-ack,
 * never as ready. `reason` is meaningful only when NOT ready (a ready fact reads `reason: null`) and is
 * a bounded token (the same reader `normalizePhoneOriginFact` uses); an unreadable reason keeps the
 * refusal but reads `unknown` rather than dropping the fact. `standbyTakeover` is the ONE extra
 * field this block carries, and only when the publisher sent a readable one; any OTHER extra field is
 * IGNORED, never echoed — the block stays a fixed shape.
 */
function normalizePhoneUrlReadiness(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  if (typeof raw.ready !== 'boolean') return null; // no verdict
  const ready = raw.ready;
  const out = {
    ready,
    reason: ready ? null : (_phoneOriginReason(raw.reason) || 'unknown'),
    checkedAt: _phoneOriginStamp(raw.checkedAt),
  };
  // The standby-takeover verdict travels beside the readiness verdict — so every hub's card
  // can say whether this machine takes the phone URL over automatically — and is ADDITIVE: present
  // exactly when the publisher sent a readable pair, ABSENT (key omitted) otherwise, so an older
  // publisher's fact keeps its exact legacy shape. Bounded and fixed-shape when present.
  const standbyTakeover = _normalizeStandbyTakeover(raw.standbyTakeover);
  if (standbyTakeover) out.standbyTakeover = standbyTakeover;
  return out;
}

/**
 * The `{enabled, state}` standby-takeover pair — bounded, or `null` when unreadable. `enabled`
 * is a BOOLEAN and nothing else; `state` is one of the four standby states (or any other bounded
 * token), sliced to the same length the phone-origin fact uses.
 */
function _normalizeStandbyTakeover(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  return {
    enabled: raw.enabled === true,
    state: typeof raw.state === 'string' && raw.state ? raw.state.slice(0, PHONE_ORIGIN_STATE_MAX) : null,
  };
}

/**
 * The coordinator list, validated on its ORIGINAL values — a non-string, an empty id, one over
 * the bound or one carrying whitespace is a REFUSAL, never trimmed/sliced into another identity that
 * might then "match" something. `null` = no valid list at all (the caller decides what that means).
 */
function _hubCoordinatorIds(raw) {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw) || raw.length > HUB_BLOCK_MAX_COORDINATORS) return null;
  for (const id of raw) {
    if (typeof id !== 'string' || !id || id.length > HUB_COORDINATOR_ID_MAX || /\s/.test(id)) return null;
  }
  if (new Set(raw).size !== raw.length) return null;
  return [...raw];
}

function _unknownHubBlock() {
  return {
    configured: true,
    enabled: false,
    revision: 0,
    state: 'unknown',
    historyMode: 'existing',
    capabilities: [],
    coordinatorIds: [],
  };
}

function manifestHubBlock(body) {
  const manifest = (body && (body.manifest || body.instance)) || body || {};
  const hub = manifest.hub;
  if (!hub || typeof hub !== 'object' || Array.isArray(hub)) return null;

  const revision = hub.revision;
  if (!Number.isInteger(revision) || revision < 0) return _unknownHubBlock();
  if (typeof hub.enabled !== 'boolean') return _unknownHubBlock();
  if (!HUB_BLOCK_STATES.includes(String(hub.state))) return _unknownHubBlock();
  if (hub.historyMode !== undefined && !HUB_BLOCK_HISTORY_MODES.includes(String(hub.historyMode))) return _unknownHubBlock();

  const coordinatorIds = _hubCoordinatorIds(hub.coordinatorIds);
  if (coordinatorIds === null) return _unknownHubBlock();

  const declared = Array.isArray(hub.capabilities) ? hub.capabilities.map((name) => _string(name, 64)) : [];
  const block = {
    // The DESIRED intent the box published. It is never the observed readiness: that is
    // `observed` below, and a desired `state: 'ready'` can never mask an observed `degraded`.
    configured: hub.configured !== false,
    enabled: hub.enabled,
    revision,
    state: String(hub.state),
    historyMode: hub.historyMode === undefined ? 'existing' : String(hub.historyMode),
    capabilities: HUB_BLOCK_CAPABILITIES.filter((name) => declared.includes(name)),
    coordinatorIds,
  };
  // The two additive observation fields are OPTIONAL — PRESENT exactly when the peer published
  // them (absent = the exact legacy block shape), and bounded/honest-unknown when it did.
  if (hub.observed !== undefined) block.observed = normalizeHubObservation(hub.observed);
  if (hub.data !== undefined) block.data = normalizeHubDataReadiness(hub.data);
  // The phone-origin fact, ALSO additive and OPTIONAL — present exactly when the peer published
  // a readable one, and DROPPED (key absent) when it did not. A block we refused above
  // (`_unknownHubBlock`) publishes none: a fact carried by a block we could not read is not evidence.
  if (hub.phoneOrigin !== undefined) {
    const fact = normalizePhoneOriginFact(hub.phoneOrigin);
    if (fact) block.phoneOrigin = fact;
  }
  // This box's phone-URL READINESS, additive and OPTIONAL like the facts above — present exactly
  // when the peer published a readable one, DROPPED (key absent) when it did not. A block we refused
  // above (`_unknownHubBlock`) publishes none: a fact carried by a block we could not read is not
  // evidence, and the preflight then sees `unknown` (needs-ack) rather than a guessed readiness.
  if (hub.phoneOriginReadiness !== undefined) {
    const readiness = normalizePhoneUrlReadiness(hub.phoneOriginReadiness);
    if (readiness) block.phoneOriginReadiness = readiness;
  }
  return block;
}

module.exports = {
  manifestInstanceId,
  manifestHostBlock,
  manifestBuildBlock,
  manifestHubBlock,
  normalizeHubObservation,
  normalizeHubDataReadiness,
  normalizePhoneOriginFact,
  normalizePhoneUrlReadiness,
};
