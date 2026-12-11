'use strict';

// The ACTUAL driver over the owner's
// completed linear history journal (lib/storage/population-history-store.js).
//
// THE THREE SHAPES OF ONE TICK
//   leaf  — upload THIS box's OWN origin ONCE to the assignment's primary (the cursor it must start
//           from is the primary's ACKed scalar, never this box's own cursor), then at most
//           MAX_PAGES_PER_TICK pages of <=100 entries and ~1 MiB of ACTUAL encoded bytes.
//   primary — seed ONE bounded page (the raw-file job that rode beside it is gone), then feed the ONE aggregate fanout:
//           the runtime's bulk replica recipients plus the EXPLICIT offline extras, re-checked for
//           admission at every dispatch.
//   never — elect, promote, migrate a home, enumerate a roster over the network, loop an env peer list,
//           or start a timer of its own.
//
// OWNER CALLS ARE AWAITED. `db.populationHistoryMutate` is reached through the asynchronous DB owner
// proxy, so every call — status, seed, captureOwn, ownPage, fanoutPage, applyUpload, applyReplica —
// is awaited and a rejected promise becomes a NAMED refusal. No call site assumes a synchronous return.
//
// SNAPSHOT IS PURE. `snapshot()` reads the status this driver CACHED during its last tick; it
// performs no owner action, no RPC and no clock read of its own. An unknown value is `null`, never a
// fabricated 0.
//
// SINGLE FLIGHT + FENCES. `tick()` shares one in-flight promise; `start()`/`stop()` move a stopped
// fence; `configure()` invalidates every old proof by moving the epoch, and each guard re-reads the live
// context (digest, pool, admission, ACK) so a stopped or reconfigured driver can never dial.

const dataNative = require('./population-data-native');
const transportModule = require('./population-history-transport');
// The transcript-file copy is
// REMOVED. This driver no longer requires lib/sync-transcript-file.js — no manifest is journaled, no
// chunk page is pushed, and the box's own capability set no longer advertises `transcript_manifest_v1`.

const HISTORY_PATH = transportModule.HISTORY_PATH;
const PAGE_LIMIT = 100;
// The SWITCH budget. A recipient that is the target of a local coordinator switch is the
// one box whose backlog the owner is waiting on, so its feed gets 5× the pages per tick — the
// ordinary 100 × 4 per tick is a ~1 h floor for a 45k-row journal. The ~1 MiB encoded
// budget per page is unchanged (MAX_PAGE_BYTES below is still what `bestFit` truncates to), and so is
// the admission/cursor/ACK protocol.
// The per-page LIMIT stays at the store's MAX_PAGE (100): `fanoutPage` refuses any limit above it
// (`history_page_too_large`, population-history-store.js requirePageLimit), and a receiver checks
// the same cap on every page it applies, so a 500-row page stalled a recipient on EVERY tick. The wider
// budget is the page COUNT: 20 × 100 = 2,000 rows per tick.
const PAGE_LIMIT_SWITCH = 100;
const MAX_PAGES_SWITCH = 20;
const MAX_PAGE_BYTES = 1024 * 1024;
const MAX_HTTP_BODY_BYTES = transportModule.MAX_HTTP_BODY_BYTES;
const MAX_PAGES_PER_TICK = 4;
// The switch phases whose target keeps the larger budget, and how long a `done` switch keeps it
// (the first hour after the role moves, while the new coordinator is still catching up).
const SWITCH_TARGET_PHASES = Object.freeze(['copying', 'ready', 'fenced']);
const SWITCH_BUDGET_AFTER_MS = 3600000;
const ORDINARY_BUDGET = Object.freeze({ limit: PAGE_LIMIT, pages: MAX_PAGES_PER_TICK });
const SWITCH_BUDGET = Object.freeze({ limit: PAGE_LIMIT_SWITCH, pages: MAX_PAGES_SWITCH });
// Backlog earns bandwidth. A replica
// recipient whose backlog (`sourceThrough − cursor`) EXCEEDS this many entries gets SWITCH_BUDGET until
// it is at or below it. The ordinary budget moves ≤400 entries/tick, so 2,000 is ≈5 ticks; the switch
// budget is already production-proven, and only the page COUNT changes here — MAX_PAGE_BYTES and the
// transport's HTTP body cap are untouched.
const HISTORY_BACKLOG_WIDE_ENTRIES = 2000;
const PRIMARY_ROLE_STATES = Object.freeze(['promoting', 'ready', 'degraded']);
const MAX_ID = /^\S{1,160}$/;
const OFFLINE_MODE = 'offline';
// THIS build's readers tolerate a
// journal with HOLES, so a pool may compact only when every member advertises this. It is a
// version STATEMENT about the reader AND a wire switch: a page carries its `afterSeq` echo ONLY to a
// peer whose last cursor answer advertised this capability, because an OLD receiver's ENVELOPE_FIELDS
// is closed and would refuse the extra key with 400 `population_history_request_invalid` (mixed
// versions). A peer nobody has heard from is treated as old, so exactly today's body goes out.
//
// Removed `transcript_manifest_v1` from this set: no code ships a transcript file,
// chunk or manifest between machines any more, so the capability is no longer advertised.
// The literal lives in a require-free leaf module so the compaction rule (required by
// db/init/02.js) can share it WITHOUT closing a dependency-lint cycle back through this file.
const { GAPS_CAPABILITY } = require('./storage/population-history-capabilities');
const OWN_CAPABILITIES = Object.freeze([GAPS_CAPABILITY]);
// The node-local setting this driver persists the EFFECTIVE pool capability set under. Kept as a local
// literal (the writer); the ONE reader left is the compaction gate in
// server/parts/47-refresh-session.js, which imports it from lib/sync-transcript-file.js.
const POOL_CAPABILITIES_SETTING = 'population_pool_capabilities';
const MAX_CAPABILITY_LEN = 64;
// The bound on the named-reason ledger `snapshot().counts.reasons` publishes. Same
// bound and eviction rule as the data producer's `_reason` (lib/population-data.js#REASON_LIMIT):
// oldest entry evicted first, so a long-lived driver can never grow this.
const REASON_LIMIT = 12;
// The prefix every history reason carries, so the ledger is self-describing on the wire.
const SKIP_PREFIX = 'population_history_skipped:';
// The scalar fields of a per-recipient tick result the last-tick summary keeps. An explicit
// ALLOW-LIST: a future field that carries a payload/entry can never leak into the snapshot.
const RESULT_FIELDS = Object.freeze([
  'recipientId', 'ok', 'skipped', 'code', 'phase', 'cursor', 'sentPages', 'entriesSent',
  'checkpoint', 'seedDone', 'hitCap',
  // The bounded identity of a refused
  // entry, off the peer's refusal body — ids and safe integers only (see `boundedRefusalDetail`).
  'detail',
]);

// The closed, bounded shape a refusal detail may carry — the SAME six keys lib/api/population-history.js
// (receiver) and lib/storage/population-history-store.js (owner) emit. Never a payload, never a row.
const DETAIL_KEYS = Object.freeze([
  'check', 'sourceInstanceId', 'sourceSeq', 'fanoutSeq', 'expectedSeq', 'actualSeq',
]);

/** Keep only present, bounded values (absent keys omitted); `null` when the peer named nothing. */
function boundedRefusalDetail(raw) {
  const out = {};
  if (!raw || typeof raw !== 'object') return null;
  for (const key of DETAIL_KEYS) {
    const value = raw[key];
    if (typeof value === 'string') {
      if (value.length > 0 && value.length <= 160) out[key] = value;
    } else if (Number.isSafeInteger(value) && value >= 0) {
      out[key] = value;
    }
  }
  return Object.keys(out).length ? out : null;
}

/**
 * The bounded detail a failed send carries. `outcome.detail` is the transport's own bounded copy;
 * `outcome.json.detail` is the peer's refusal BODY (a 2xx-shaped result object), read defensively so the
 * driver keeps working whichever the transport surfaces. Never a payload.
 */
function refusalDetailOf(outcome) {
  if (!outcome || typeof outcome !== 'object') return null;
  return boundedRefusalDetail(outcome.detail)
    || boundedRefusalDetail(outcome.json && outcome.json.detail);
}

function _defaults() {
  return {
    db: null,
    owner: null,
    transport: null,
    fetchImpl: null,
    peerHeadersFor: null,
    selfInstanceId: null,
    storageBrand: null,
    runtime: null,
    configuration: null,
    hubRole: null,
    machineRegistry: null,
    now: null,
    // `(recipientId) => boolean` (or a promise of one) — is this recipient the target of a
    // LOCAL coordinator switch right now? Injected so a test never needs a database; the production
    // default reads the durable switch row through the same store accessor the reconciler uses.
    isSwitchTarget: null,
  };
}

/**
 * The production predicate: the target of a LOCAL coordinator switch that is still copying, or that
 * finished less than an hour ago. It reads the durable orchestrator row through the ONE store accessor
 * (`lib/hub-role.js#switchStoreCall` — the same seam lib/coordinator-switch-reconciler.js reads), and
 * anything unreadable — no store, no row, a refused RPC — is simply "not a switch target", never an
 * error the feed would have to report: the larger budget is an optimisation, and a failure to prove it
 * must never fail a tick.
 */
async function localSwitchTarget(instanceId) {
  const id = String(instanceId || '');
  if (!id) return false;
  try {
    const read = await require('./hub-role').switchStoreCall('switchRead', { role: 'orchestrator' });
    const rows = read && Array.isArray(read.rows) ? read.rows : [];
    const now = Date.now();
    return rows.some((row) => row && String(row.targetId) === id
      && (SWITCH_TARGET_PHASES.includes(String(row.phase))
        || (String(row.phase) === 'done' && now - Number(row.updatedAt) < SWITCH_BUDGET_AFTER_MS)));
  } catch {
    return false; // expected: no store / no switch row reads as "not a switch target"
  }
}

/**
 * The page budget for ONE recipient this tick. A coordinator-switch target, OR
 * a recipient whose `backlog` (sourceThrough − cursor, computed by the replica loop before its first
 * page) EXCEEDS HISTORY_BACKLOG_WIDE_ENTRIES, gets the wider SWITCH_BUDGET; everybody else gets the
 * ordinary one. The predicate is awaited (an injected test double may be synchronous) and a predicate
 * that THROWS is the ordinary budget, never a wider one.
 */
async function budgetFor(d, recipientId, backlog = 0) {
  if (Number.isSafeInteger(backlog) && backlog > HISTORY_BACKLOG_WIDE_ENTRIES) return SWITCH_BUDGET;
  try {
    const predicate = typeof d.isSwitchTarget === 'function' ? d.isSwitchTarget : localSwitchTarget;
    return (await predicate(String(recipientId))) === true ? SWITCH_BUDGET : ORDINARY_BUDGET;
  } catch {
    return ORDINARY_BUDGET; // expected: an unreadable switch row never widens a budget
  }
}

/** Await ONE owner op, turning a rejection into a NAMED refusal. Never a bare throw at a call site. */
async function callOwner(owner, op, args) {
  if (typeof owner !== 'function') return { ok: false, code: 'history_owner_unavailable' };
  try {
    const result = await owner(op, args);
    return result && typeof result === 'object' ? result : { ok: false, code: 'history_owner_invalid' };
  } catch (error) {
    return { ok: false, code: String((error && error.code) || 'history_owner_refused') };
  }
}

function _call(fn, args, fallback) {
  if (typeof fn !== 'function') return fallback;
  try {
    const value = fn(...args);
    return value === undefined || value === null ? fallback : value;
  } catch {
    return fallback;
  }
}

function safeSeq(value) {
  return Number.isSafeInteger(value) && value >= 0 ? value : null;
}

/** Bounded, de-duped, sorted capability list off a wire value (array or JSON string); never a payload. */
function capabilityList(value) {
  let list = value;
  if (typeof list === 'string') {
    try { list = JSON.parse(list); } catch { return []; } // expected: a non-JSON string advertises nothing
  }
  if (!Array.isArray(list)) return [];
  const out = new Set();
  for (const cap of list) {
    if (typeof cap === 'string' && cap.length > 0 && cap.length <= MAX_CAPABILITY_LEN) out.add(cap);
  }
  return [...out].sort();
}

/**
 * Persist the EFFECTIVE pool capability set where the producer can read it, ONLY when it
 * changes. The key is node-local (`NODE_LOCAL_SETTING_KEYS`), so it never rides the settings sync. A
 * missing db or a refusing write is a silent no-op — the producer then reads "no capabilities" and
 * keeps the inline chunk path (the safe, mixed-version behaviour).
 */
function persistPoolCapabilities(d, caps) {
  const db = d && d.db;
  if (!db || typeof db.setSetting !== 'function' || typeof db.getSetting !== 'function') return;
  const next = JSON.stringify(capabilityList(caps));
  let prev = null;
  try {
    prev = JSON.stringify(capabilityList(db.getSetting(POOL_CAPABILITIES_SETTING, [])));
  } catch {
    return; // expected: an unreadable setting never blocks the write path
  }
  if (prev === next) return;
  try {
    // setSetting is an owner mutation (a promise where the main thread routes it to the owner):
    // settle a refusal quietly, exactly like a synchronous throw below.
    Promise.resolve(db.setSetting(POOL_CAPABILITIES_SETTING, JSON.parse(next)))
      .catch(() => { /* expected: the capability set is a cache; a failed write never fails a tick */ });
  } catch { /* expected: the capability set is a cache; a failed write never fails a tick */ }
}

/**
 * Remember what ONE peer's cursor answer advertised (bounded: ids + capability strings).
 * Module scope, parameterised by the caller's `peerCapabilities` map so the factory-owned state stays
 * inside the factory while this pure write lives with the other wire-shaped helpers.
 */
function recordPeerCapabilities(peerCapabilities, peerId, caps) {
  const id = String(peerId || '');
  if (!MAX_ID.test(id)) return;
  peerCapabilities.set(id, capabilityList(caps));
}

/**
 * The EFFECTIVE pool capability set this box would publish. THIS box's own
 * capabilities are known directly; every OTHER roster member must have been HEARD FROM (its cursor
 * answer recorded) or the intersection is EMPTY — a member nobody has heard from is exactly the
 * mixed-version case that must not be acted on. Module scope: it reads only `d` and the map passed in.
 * `ownCapabilities` defaults to this build's advertised set (empty until wired) and is an injection seam
 * for tests only — the driver itself never passes anything else.
 */
function poolCapabilitiesFor(peerCapabilities, d, ownCapabilities = OWN_CAPABILITIES) {
  const token = contextToken(d);
  if (!token.configured || !token.self) return [];
  const own = capabilityList(ownCapabilities);
  const current = assignment(d);
  const currentAssignment = current && current.assignment && typeof current.assignment === 'object'
    ? current.assignment
    : current;
  const roster = currentAssignment && Array.isArray(currentAssignment.coordinatorIds)
    ? currentAssignment.coordinatorIds.map((id) => String(id)).filter((id) => MAX_ID.test(id))
    : [];
  if (!roster.length) return own.slice();
  let intersection = null;
  for (const member of roster) {
    const caps = member === token.self
      ? own.slice()
      : (peerCapabilities.has(member) ? [...peerCapabilities.get(member)] : null);
    if (caps === null) return []; // one unheard-from roster member empties the set
    intersection = intersection === null ? new Set(caps) : new Set([...intersection].filter((cap) => caps.includes(cap)));
  }
  return intersection ? [...intersection].sort() : [];
}

/**
 * May we put a gap page (`afterSeq`) on the wire to THIS peer? Only when its last cursor
 * answer advertised `history_gaps_v1` — an OLD receiver's closed `ENVELOPE_FIELDS` refuses the extra
 * key, and an unheard-from peer is treated as old so exactly today's body goes out.
 */
function peerToleratesGaps(peerCapabilities, peerId) {
  const caps = peerCapabilities.get(String(peerId || ''));
  return Array.isArray(caps) && caps.includes(GAPS_CAPABILITY);
}

/** A per-recipient result with ONLY the scalar allow-listed fields — never a payload or an entry. */
function trimResult(entry) {
  const out = {};
  for (const field of RESULT_FIELDS) {
    if (entry && entry[field] !== undefined) out[field] = entry[field];
  }
  return out;
}

function nowMs(d) {
  const value = Number(_call(d.now, [], Date.now()));
  return Number.isFinite(value) ? value : Date.now();
}

/* ----------------------------------------------------------------------------------------------
 * Context: the live getters every guard re-reads. Every one of them is PURE with respect to the
 * factory — it takes the dependency record `d` as an argument and reads only that — so they live at
 * module scope, shared by every driver instance, and read the CURRENT `deps` through the same `d` the
 * caller holds. Nothing here closes over an epoch, a proof or an in-flight tick.
 * -------------------------------------------------------------------------------------------- */

function runtime(d) {
  if (d.runtime && typeof d.runtime.snapshot === 'function') return d.runtime;
  try {
    return require('./population-runtime');
  } catch {
    return null;
  }
}

function runtimeSnapshot(d) {
  const snapshot = _call(runtime(d) && runtime(d).snapshot, [], null);
  return snapshot && typeof snapshot === 'object' ? snapshot : null;
}

function configuration(d) {
  if (d.configuration && typeof d.configuration === 'object') return d.configuration;
  try {
    return require('./population-configuration');
  } catch {
    return null;
  }
}

function assignment(d) {
  const config = configuration(d);
  const current = _call(config && config.currentPopulationConfiguration, [], null);
  return current && typeof current === 'object' ? current : null;
}

/**
 * The CACHED registry rows this box last read. The ACTUAL `lib/machine-registry.listMachines(deps)`
 * answers `{ machines, hubNetworkSuspect }` — a bare ARRAY is only the legacy/injected DI shape — and
 * it reads the control-safe `db.listMachineRows()` cache, so the driver hands it the db it already
 * holds. Reading only `machines` is what keeps this from silently dialling NOTHING.
 */
function machineRowsOf(d) {
  const registry = d.machineRegistry || (() => {
    try { return require('./machine-registry'); } catch { return null; }
  })();
  if (!registry || typeof registry.listMachines !== 'function') return [];
  const rows = _call(registry.listMachines, [{ db: d.db }], []);
  if (Array.isArray(rows)) return rows;
  if (rows && typeof rows === 'object' && Array.isArray(rows.machines)) return rows.machines;
  return [];
}

function rowFor(d, instanceId) {
  const rows = machineRowsOf(d);
  return rows.find((row) => String((row && row.instanceId) || '') === String(instanceId || '')) || null;
}

function isAdmitted(d, instanceId) {
  return _call(runtime(d) && runtime(d).isAdmittedPeer, [instanceId], false) === true;
}

function selfIdOf(d) {
  if (typeof d.selfInstanceId === 'function') return String(_call(d.selfInstanceId, [], '') || '');
  if (typeof d.selfInstanceId === 'string' && d.selfInstanceId) return d.selfInstanceId;
  try {
    return String(require('./instance-identity-access').getCachedInstanceId() || '');
  } catch {
    return '';
  }
}

/**
 * One hub role out of a candidate source. The boot injects the hub-role FACADE (`S.hubRoleStore`),
 * which carries `currentHubRole()` — NOT a role object — so a facade is RESOLVED here every time and
 * a throwing/unreadable one reads as "no role" (fail closed), never as the stale copy another tick
 * happened to read. An explicitly injected role OBJECT (tests, diagnostics) is read as itself.
 */
function roleFromCandidate(candidate) {
  if (!candidate || typeof candidate !== 'object') return null;
  if (typeof candidate.currentHubRole !== 'function') return candidate;
  try {
    const role = candidate.currentHubRole();
    return role && typeof role === 'object' ? role : null;
  } catch {
    return null;
  }
}

function hubRoleOf(d) {
  const injected = d.hubRole;
  // An INJECTED source is the only source: if it cannot answer, the answer is "no role" (fail closed),
  // never a fall-through to some other copy of the role.
  if (injected !== undefined && injected !== null) {
    return roleFromCandidate(typeof injected === 'function' ? _call(injected, [], null) : injected);
  }
  try {
    return roleFromCandidate(require('./hub-role'));
  } catch {
    return null;
  }
}

function ownerFn(d) {
  if (typeof d.owner === 'function') return d.owner;
  const db = d.db;
  if (!db || typeof db.populationHistoryMutate !== 'function') return null;
  return (op, args) => db.populationHistoryMutate(op, args);
}

/**
 * The pinned context of one tick. `digest` comes from the RUNTIME snapshot when it has one, else from
 * the configuration — and the CURRENT digest is handed to the transport, never a stale `deps` copy.
 */
function contextToken(d) {
  const current = assignment(d);
  const snapshot = runtimeSnapshot(d);
  const role = hubRoleOf(d);
  const self = selfIdOf(d);
  const currentAssignment = current && current.assignment && typeof current.assignment === 'object'
    ? current.assignment
    : current;
  const poolId = String((currentAssignment && currentAssignment.poolId) || _call(configuration(d) && configuration(d).activePoolId, [], '') || '');
  const digest = String((snapshot && snapshot.assignmentDigest) || (current && current.digest) || '');
  const configured = !!current && !!self && !!poolId;
  return {
    configured,
    poolId,
    digest,
    // The SAME pinned assignment's revision, threaded beside the digest to the transport so a
    // stale upload is answered with a usable "moved" reply. 0 means "no assignment yet".
    revision: Number.isSafeInteger(snapshot && snapshot.revision) ? snapshot.revision : 0,
    self,
    roleEnabled: Number(role && role.enabled) === 1,
    roleState: String((role && role.state) || ''),
    historyMode: String((role && role.historyMode) || ''),
  };
}

/**
 * Hand a peer's revision-fencing answer to the runtime. Awaited only so a caller's
 * ordering is deterministic; a note failure never changes what the tick returns.
 */
async function noteRefusal(d, outcome, from) {
  const code = String((outcome && outcome.code) || '');
  if (code !== 'population_moved' && code !== 'population_assignment_newer') return null;
  const rt = runtime(d);
  if (!rt || typeof rt.noteRefusal !== 'function') return null;
  const moved = outcome.movedTo && typeof outcome.movedTo === 'object' ? outcome.movedTo : {};
  const revision = Number.isSafeInteger(moved.assignmentRevision)
    ? moved.assignmentRevision
    : (Number.isSafeInteger(outcome.newerRevision) ? outcome.newerRevision : null);
  try {
    return await rt.noteRefusal({
      code,
      primaryInstanceId: typeof moved.primaryInstanceId === 'string' ? moved.primaryInstanceId : '',
      assignmentRevision: revision,
      from,
    });
  } catch {
    return null; // expected: a note failure never fails the tick
  }
}

function createPopulationHistory(options = {}) {
  let deps = { ..._defaults(), ...(options || {}) };
  // The epoch moves for stop() AND configure(): every proof, marker and in-flight guard is scoped to
  // it, so a stop or a reconfiguration immediately falsifies anything derived from the old context.
  let epoch = 0;
  let stopped = true;
  let inFlight = null;
  let cachedStatus = null;
  let proof = null;
  // The LAST actual success stamp + cursors, kept as DIAGNOSTICS only: dropping the live proof (a new
  // tick, stop/configure) must not erase the record of when data was really observed.
  let lastProof = null;
  let note = null;
  // The tick was INVISIBLE from outside the box — fanout rows on the old primary,
  // the old primary, ZERO replicas on the standby, no history log line and `lastResult: null` — so
  // these two records are the driver's own account of what it did and why it did nothing. `reasons`
  // is the bounded named-reason ledger; `lastTick` is the most recent tick's summary. Neither is a
  // control input: nothing below reads them.
  const reasons = [];
  let lastTick = null;
  // What each peer's cursor ANSWER advertised, learned in THIS process. A leaf records the
  // primary's; a primary records every recipient it dialled. The roster intersection below is built
  // from this map, so a member never heard from makes the effective set empty.
  const peerCapabilities = new Map();
  // The lifetime send totals the snapshot publishes beside the ledger (data pages / entries only — a
  // completion checkpoint is a page on the wire but carries no entry, and is counted separately as
  // `counters.checkpoints`).
  const sent = { pages: 0, entries: 0 };
  const counters = {
    ticks: 0, seedPages: 0, ownPagesSent: 0, replicaPagesSent: 0,
    checkpoints: 0, refusals: 0, cursorConflicts: 0,
  };

  /**
   * Record ONE named reason on the bounded ledger, oldest first — the exact `_reason` contract
   * lib/population-data.js already uses (same REASON_LIMIT, same eviction). `extra` may carry the
   * closed facts a particular skip wants to name (never a payload, never a row).
   */
  function _reason(code, extra) {
    reasons.push({ code: `${SKIP_PREFIX}${String(code)}`, at: nowMs(deps), ...(extra && typeof extra === 'object' ? extra : {}) });
    while (reasons.length > REASON_LIMIT) reasons.shift();
  }

  /**
   * Record a refused page WITH the identity the peer named — the same bounded detail lands on
   * the returned result (`upload.history.lastTick.results[i].detail`) and on the reason ledger
   * (`counts.reasons[i].detail`). Returns the detail (or null) so the caller can spread it onto its result.
   */
  function refusalReason(code, recipientId, outcome) {
    const detail = refusalDetailOf(outcome);
    _reason(`${code}:${recipientId}`, detail ? { detail } : undefined);
    return detail;
  }

  /** SPARSE: only the provided fields replace the configured ones, and old proofs are invalidated. */
  function configure(next = {}) {
    if (next && typeof next === 'object') {
      let changed = false;
      for (const key of Object.keys(_defaults())) {
        if (next[key] !== undefined && next[key] !== null) { deps[key] = next[key]; changed = true; }
      }
      if (changed) invalidate();
    }
    return deps;
  }

  function invalidate() {
    epoch += 1;
    proof = null;
    note = null;
    cachedStatus = null;
  }

  function start() {
    stopped = false;
    invalidate();
    return { ok: true, running: true };
  }

  /** Stop invalidates every proof (the epoch bump) and mints none: a restart is not a renewal. */
  function stop() {
    stopped = true;
    invalidate();
    return { ok: true, stopped: true };
  }

  /** True when this tick's context, epoch or stopped fence moved — checked on BOTH sides of an await. */
  function moved(epochAtStart, d, token) {
    if (epochAtStart !== epoch || stopped) return true;
    const after = contextToken(d);
    return !after.configured
      || after.poolId !== token.poolId
      || after.digest !== token.digest
      || after.self !== token.self;
  }

  /**
   * The runtime's CURRENT verified acknowledgement of `peerId`: the snapshot's `acknowledgedTargets`
   * (plain instance-id strings) must be configured, carry THIS digest and include the exact primary.
   */
  function runtimeAckCurrent(d, peerId, digest) {
    const snapshot = runtimeSnapshot(d);
    if (!snapshot || snapshot.configured !== true) return false;
    if (!digest || String(snapshot.assignmentDigest || '') !== String(digest)) return false;
    const targets = Array.isArray(snapshot.acknowledgedTargets) ? snapshot.acknowledgedTargets : [];
    return targets.some((target) => String(target) === String(peerId));
  }

  /** The held pool must be the assignment's own pool: the configuration's ACTIVE pool id. */
  function poolMatches(d, token) {
    const active = String(_call(configuration(d) && configuration(d).activePoolId, [], '') || '');
    return !!active && active === token.poolId;
  }

  function makeTransport(d, token) {
    if (d.transport && typeof d.transport.openExchange === 'function') return d.transport;
    try {
      return transportModule.createHistoryTransport({
        fetchImpl: d.fetchImpl || undefined,
        peerHeadersFor: d.peerHeadersFor || undefined,
        selfInstanceId: selfIdOf(d),
        // The CURRENT tick's digest — a null/empty deps copy would drop the assignment header.
        assignmentDigest: token.digest,
        // The matching revision header, from the SAME pinned token.
        assignmentRevision: token.revision,
        storageBrand: d.storageBrand || undefined,
      });
    } catch {
      return null;
    }
  }

  /** The guard the transport re-checks before the pin AND inside the lease before the fetch. */
  function guardFor(d, token, epochAtStart, peerId, mode) {
    return () => {
      if (moved(epochAtStart, d, token)) return { ok: false, code: 'population_cancelled' };
      const row = rowFor(d, peerId);
      if (!row || row.enabled !== true) return { ok: false, code: 'population_target_invalid' };
      if (mode === 'replica' && !isAdmitted(d, peerId)) return { ok: false, code: 'population_source_unknown' };
      if (mode === 'own-origin' && !runtimeAckCurrent(d, peerId, token.digest)) {
        return { ok: false, code: 'population_ack_expired' };
      }
      return { ok: true };
    };
  }

  /**
   * ONE bounded seed phase page per tick. The second half
   * of this phase: the `nextFileSeed`/`finishFileSeed` raw-file
   * job that shipped a stopped session's provider transcript to a peer, and the strict seeder behind it.
   * No manifest is journaled, no file job is dispatched, and no capability set advertises
   * `transcript_manifest_v1` any more. The store never enqueues a file-seed row either (its `transcripts`
   * feature kind is retired), so this page is all the seed phase is.
   */
  async function seedOnce(d, token, epochAtStart) {
    const owner = ownerFn(d);
    if (!owner) return { ok: false, code: 'history_owner_unavailable' };
    const step = await callOwner(owner, 'seed', { poolId: token.poolId });
    if (!step.ok) return { ok: false, code: step.code };
    counters.seedPages += 1;
    const status = await callOwner(owner, 'status', { poolId: token.poolId });
    if (moved(epochAtStart, d, token)) return { ok: false, code: 'history_context_changed' };
    if (status && status.ok === true) cacheStatus(token, status);
    const done = step.done === true || step.seedDone === true;
    return {
      ok: true,
      phase: String(step.phase || (done ? 'done' : '')),
      done,
      pendingFiles: Number(step.pendingFiles) || 0,
      job: null,
    };
  }

  function cacheStatus(token, status) {
    cachedStatus = {
      poolId: token.poolId,
      digest: token.digest,
      epoch,
      at: nowMs(deps),
      ownThrough: safeSeq(status.ownThrough),
      sourceThrough: safeSeq(status.sourceThrough),
      replicaThrough: safeSeq(status.replicaThrough),
      seedDone: status.seedDone === true,
      pendingFiles: safeSeq(status.pendingFiles),
      selfInstanceId: typeof status.selfInstanceId === 'string' ? status.selfInstanceId : '',
      primaryInstanceId: typeof status.primaryInstanceId === 'string' ? status.primaryInstanceId : '',
    };
  }

  /**
   * Best fit for ONE outbound page: at most `limit` entries and <= maxBytes of ACTUAL encoded bytes,
   * never above the transport's 8 MiB body cap (an indivisible single entry may run ALONE, which is
   * how an oversized-but-dialable record still moves forward instead of being dropped).
   */
  function bestFit(entries, targetInstanceId, op, extra) {
    const list = Array.isArray(entries) ? entries.slice() : [];
    const build = (subset) => transportModule.prepareBody({
      v: 1, op, targetInstanceId, entries: subset, ...(extra || {}),
    });
    const full = build(list);
    if (full.ok && full.bytes <= MAX_PAGE_BYTES) {
      return { ok: true, entries: list, prepared: full.prepared, bytes: full.bytes, truncated: false, oversizedAlone: false };
    }
    // The WHOLE page does not fit — it may even have been REFUSED above the transport's 8 MiB body cap,
    // which is exactly when the fit must drop entries instead of giving up. Take the largest PREFIX that
    // fits by BINARY SEARCH: re-encoding one entry at a time would be gigabytes of JSON for a page of
    // 2 MiB rows. One indivisible entry may run ALONE up to the transport's own cap; if even that single
    // entry is refused (`population_entry_too_large`) the refusal is reported honestly, never dropped.
    let low = 1;
    let high = list.length;
    let best = null;
    while (low <= high) {
      const mid = Math.floor((low + high) / 2);
      const fit = build(list.slice(0, mid));
      if (fit.ok && fit.bytes <= MAX_PAGE_BYTES) { best = { count: mid, fit }; low = mid + 1; } else { high = mid - 1; }
    }
    if (best) {
      return {
        ok: true,
        entries: list.slice(0, best.count),
        prepared: best.fit.prepared,
        bytes: best.fit.bytes,
        truncated: best.count !== list.length,
        oversizedAlone: best.count === 1 && best.fit.bytes > MAX_PAGE_BYTES,
      };
    }
    const single = build(list.slice(0, 1));
    if (!single.ok) return single; // too_large / invalid: reported honestly, nothing dropped by us
    return {
      ok: true,
      entries: list.slice(0, 1),
      prepared: single.prepared,
      bytes: single.bytes,
      truncated: list.length > 1,
      oversizedAlone: true,
    };
  }

  /** A leaf's page envelope: only the closed keys, so the byte count IS what goes on the wire. */
  function uploadFit(entries, targetInstanceId, afterSeq) {
    return bestFit(entries, targetInstanceId, 'upload', { afterSeq });
  }

  /**
   * A primary's page envelope, sized on the FINAL body — `more` and `seedDone` included, so a page that
   * only fits 100 chunk rows of 40 KiB each is SPLIT rather than POSTed above the 1 MiB target.
   * `afterSeq` is the cursor the page was paged FROM: the receiver checks it against its own.
   */
  function replicaFit(entries, targetInstanceId, envelope, forcedMore, afterSeq) {
    const fit = bestFit(entries, targetInstanceId, 'replica', { more: envelope.more, seedDone: envelope.seedDone, afterSeq });
    if (!fit.ok) return fit;
    const more = fit.truncated ? true : forcedMore;
    const built = transportModule.prepareBody({
      v: 1, op: 'replica', targetInstanceId, entries: fit.entries, more, seedDone: envelope.seedDone, afterSeq,
    });
    if (!built.ok) return built;
    return { ...fit, more, prepared: built.prepared, bytes: built.bytes };
  }

  /** The nonprimary half: upload THIS box's own origin ONCE to the exact primary. */
  async function uploadOwnOriginOnce(d, token, epochAtStart, plan, localStatus) {
    const owner = ownerFn(d);
    const transport = makeTransport(d, token);
    const primaryId = String(plan.primary || '');
    if (!owner) return { ok: false, code: 'history_owner_unavailable' };
    if (!transport) return { ok: false, code: 'population_transport_unavailable' };
    if (!runtimeAckCurrent(d, primaryId, token.digest)) return { ok: false, code: 'population_ack_expired' };
    if (!poolMatches(d, token)) return { ok: false, code: 'population_pool_mismatch' };
    const guard = guardFor(d, token, epochAtStart, primaryId, 'own-origin');
    const exchange = await transport.openExchange({
      row: rowFor(d, primaryId), scope: 'own-origin', guard,
    });
    if (!exchange || exchange.ok !== true) {
      if (exchange) await noteRefusal(d, exchange, primaryId);
      return { ok: false, code: (exchange && exchange.code) || 'population_transport_unavailable', phase: 'pin' };
    }
    try {
      const cursorBody = transportModule.prepareBody({ v: 1, op: 'cursor', targetInstanceId: primaryId });
      if (!cursorBody.ok) return { ok: false, code: cursorBody.code, phase: 'cursor' };
      const cursor = await transport.send(exchange, {
        op: 'cursor', prepared: cursorBody.prepared, bytes: cursorBody.bytes, guard,
      });
      if (!cursor.ok) {
        await noteRefusal(d, cursor, primaryId);
        const detail = refusalDetailOf(cursor);
        return { ok: false, code: cursor.code, phase: 'cursor', ...(detail ? { detail } : {}) };
      }
      // A LEAF records what the primary's cursor answer advertised — its own capabilities
      // and the pool-wide intersection the primary computed over the roster it has heard from.
      recordPeerCapabilities(peerCapabilities, primaryId, cursor.json && cursor.json.capabilities);
      persistPoolCapabilities(d, cursor.json && cursor.json.poolCapabilities);
      const ackedThrough = safeSeq(cursor.json && cursor.json.throughSeq);
      if (ackedThrough === null) return { ok: false, code: 'population_response_invalid', phase: 'cursor' };
      const localOwnThrough = safeSeq(localStatus && localStatus.ownThrough);
      // The primary must not ACK a cursor this box's own writer never reached.
      if (localOwnThrough === null || ackedThrough > localOwnThrough) {
        counters.cursorConflicts += 1;
        return { ok: false, code: 'population_cursor_conflict', phase: 'cursor', ackedThrough, localOwnThrough };
      }
      let cursorSeq = ackedThrough;
      let pages = 0;
      let entriesSent = 0;
      let caughtUp = false;
      let morePending = false;
      let sentThrough = ackedThrough;
      while (pages < MAX_PAGES_PER_TICK) {
        if (moved(epochAtStart, d, token)) return { ok: false, code: 'history_context_changed', phase: 'ownPage', sentPages: pages, entriesSent };
        const page = await callOwner(owner, 'ownPage', { poolId: token.poolId, afterSeq: cursorSeq, limit: PAGE_LIMIT });
        if (!page.ok) return { ok: false, code: page.code, phase: 'ownPage', sentPages: pages, entriesSent };
        const entries = Array.isArray(page.entries) ? page.entries : [];
        if (!entries.length) { caughtUp = true; break; }
        // The page carries the cursor it was paged FROM (`ownPage` answered with the
        // same echo) — but ONLY to a primary that advertised `history_gaps_v1`; an old primary's closed
        // envelope would refuse the extra key, so it gets exactly today's body.
        const fit = uploadFit(entries, primaryId, peerToleratesGaps(peerCapabilities, primaryId) ? cursorSeq : undefined);
        if (!fit.ok) return { ok: false, code: fit.code, phase: 'ownPage', sentPages: pages, entriesSent };
        const firstSeq = safeSeq(fit.entries[0].sourceSeq);
        const lastSeq = safeSeq(fit.entries[fit.entries.length - 1].sourceSeq);
        if (firstSeq === null || lastSeq === null) return { ok: false, code: 'population_response_invalid', phase: 'ownPage', sentPages: pages, entriesSent };
        const sentPage = await transport.send(exchange, {
          op: 'upload', prepared: fit.prepared, bytes: fit.bytes, guard,
        });
        if (!sentPage.ok) {
          await noteRefusal(d, sentPage, primaryId);
          const detail = refusalDetailOf(sentPage);
          return { ok: false, code: sentPage.code, phase: 'upload', sentPages: pages, entriesSent, ...(detail ? { detail } : {}) };
        }
        const ack = safeSeq(sentPage.json && sentPage.json.throughSeq);
        // The next cursor is the ACK, it must lie inside [first-1, last SENT], and it can never
        // exceed what this box's own writer holds. Anything else is a conflict, never a clamp.
        if (ack === null || ack < firstSeq - 1 || ack > lastSeq) {
          counters.cursorConflicts += 1;
          return { ok: false, code: 'population_cursor_conflict', phase: 'upload', sentPages: pages + 1, entriesSent: entriesSent + fit.entries.length };
        }
        pages += 1;
        counters.ownPagesSent += 1;
        // The lifetime send totals the snapshot publishes beside the ledger.
        sent.pages += 1;
        sent.entries += fit.entries.length;
        entriesSent += fit.entries.length;
        sentThrough = Math.max(sentThrough, lastSeq);
        // Caught up requires the ACK to cover the last seq SENT, the page to be the journal's last
        // page, and the fit to have carried the WHOLE page (a truncated best fit is not completion).
        if (ack >= lastSeq && page.more !== true && fit.entries.length === entries.length) { caughtUp = true; break; }
        if (ack <= cursorSeq) { morePending = true; break; } // a lagging ACK makes progress, never a loop
        cursorSeq = ack;
      }
      if (pages === MAX_PAGES_PER_TICK) morePending = true;
      if (moved(epochAtStart, d, token)) return { ok: false, code: 'history_context_changed', phase: 'upload', sentPages: pages, entriesSent };
      return {
        ok: true, role: 'leaf', primaryInstanceId: primaryId, cursor: cursorSeq,
        sentPages: pages, entriesSent, sentThrough, caughtUp, morePending,
      };
    } finally {
      if (typeof exchange.close === 'function') exchange.close();
    }
  }

  /** The runtime's RAW bulk replica list (before the explicit extras are merged in). */
  function rawBulkReplicaPeerIds(d) {
    const list = _call(runtime(d) && runtime(d).bulkReplicaPeerIds, [], []);
    return Array.isArray(list) ? list : [];
  }

  /** The primary's recipients: the runtime's bulk replica list (default standby) plus explicit extras. */
  function replicaRecipients(d, plan) {
    const list = rawBulkReplicaPeerIds(d).slice();
    for (const extra of Array.isArray(plan.extraOfflineReplicas) ? plan.extraOfflineReplicas : []) {
      if (!list.includes(extra)) list.push(extra);
    }
    return list.filter((id) => MAX_ID.test(String(id || '')));
  }

  /**
   * The primary half: ONE aggregate fanout feed per recipient, at most MAX_PAGES_PER_TICK pages, every
   * page sized on its FINAL envelope and every ACK validated against what was actually sent.
   */
  async function fanoutOnce(d, token, epochAtStart, plan, localStatus) {
    const owner = ownerFn(d);
    const transport = makeTransport(d, token);
    // Every way this feed can end WITHOUT a result is named on the ledger. The return values are
    // unchanged — the reason is recorded beside them, never instead of them.
    if (!owner) { _reason('history_owner_unavailable'); return [{ recipientId: '', ok: false, code: 'history_owner_unavailable' }]; }
    if (!transport) { _reason('population_transport_unavailable'); return [{ recipientId: '', ok: false, code: 'population_transport_unavailable' }]; }
    const role = hubRoleOf(d);
    if (!role || Number(role.enabled) !== 1 || !PRIMARY_ROLE_STATES.includes(String(role.state || ''))) {
      _reason('population_role_unavailable');
      return [{ recipientId: '', ok: false, code: 'population_role_unavailable' }];
    }
    if (!poolMatches(d, token)) { _reason('population_pool_mismatch'); return [{ recipientId: '', ok: false, code: 'population_pool_mismatch' }]; }
    // `more: false` may only be sent by a box whose LOCAL seed is done; otherwise the receiver is told
    // the feed is still open, so an unobserved leaf is never reported globally complete.
    const seedDone = !!(localStatus && localStatus.seedDone === true);
    // The primary's own journal head, read from the status this tick already cached — the
    // number the replica loop subtracts each recipient's cursor from to size that recipient's budget.
    const sourceThrough = localStatus ? safeSeq(localStatus.sourceThrough) : null;
    const results = [];
    const recipients = replicaRecipients(d, plan);
    // An EMPTY recipient list is a silent `ok:true` that sent nothing — name it, and
    // record the two facts a reader needs to tell "the runtime admitted nobody" from "the plan had no
    // default target".
    if (!recipients.length) {
      _reason('no_recipients', {
        bulkReplicaPeerIds: rawBulkReplicaPeerIds(d).length,
        defaultReplicaTargets: Array.isArray(plan.defaultReplicaTargets) ? [...plan.defaultReplicaTargets] : [],
      });
    }
    for (const recipientId of recipients) {
      if (moved(epochAtStart, d, token)) break;
      results.push(await fanoutTo(d, token, epochAtStart, { owner, transport, recipientId, seedDone, sourceThrough }));
    }
    return results;
  }

  async function fanoutTo(d, token, epochAtStart, { owner, transport, recipientId, seedDone, sourceThrough }) {
    // The admission and the row are re-checked LIVE at every dispatch, not once per tick.
    if (!isAdmitted(d, recipientId)) {
      _reason(`not_admitted:${recipientId}`);
      return { recipientId, ok: true, skipped: 'not_admitted' };
    }
    const row = rowFor(d, recipientId);
    if (!row || row.enabled !== true) {
      _reason(`row_unavailable:${recipientId}`);
      return { recipientId, ok: true, skipped: 'row_unavailable' };
    }
    const guard = guardFor(d, token, epochAtStart, recipientId, 'replica');
    const exchange = await transport.openExchange({ row, scope: 'replica', guard });
    if (!exchange || exchange.ok !== true) {
      if (exchange) await noteRefusal(d, exchange, recipientId);
      _reason(`${(exchange && exchange.code) || 'population_transport_unavailable'}:${recipientId}`);
      return { recipientId, ok: false, code: (exchange && exchange.code) || 'population_transport_unavailable', phase: 'pin' };
    }
    try {
      const cursorBody = transportModule.prepareBody({ v: 1, op: 'cursor', targetInstanceId: recipientId });
      if (!cursorBody.ok) { _reason(`${cursorBody.code}:${recipientId}`); return { recipientId, ok: false, code: cursorBody.code, phase: 'cursor' }; }
      const cursor = await transport.send(exchange, {
        op: 'cursor', prepared: cursorBody.prepared, bytes: cursorBody.bytes, guard,
      });
      if (!cursor.ok) {
        await noteRefusal(d, cursor, recipientId);
        const detail = refusalReason(cursor.code, recipientId, cursor);
        return { recipientId, ok: false, code: cursor.code, phase: 'cursor', ...(detail ? { detail } : {}) };
      }
      // A PRIMARY records what this recipient advertised, then re-persists its own
      // roster intersection (which now includes this member).
      recordPeerCapabilities(peerCapabilities, recipientId, cursor.json && cursor.json.capabilities);
      persistPoolCapabilities(d, poolCapabilitiesFor(peerCapabilities, d));
      // Gate the outbound `afterSeq` on THIS recipient's advertised capability (fixed for
      // the whole tick, so it is read once, right after the cursor answer is recorded).
      const gapsPeer = peerToleratesGaps(peerCapabilities, recipientId);
      const start = safeSeq(cursor.json && cursor.json.throughSeq);
      if (start === null) { _reason(`population_response_invalid:${recipientId}`); return { recipientId, ok: false, code: 'population_response_invalid', phase: 'cursor' }; }
      // The budget is decided HERE — after the peer's cursor is known and before
      // the first page — from data this tick already holds: the primary's own journal head (`sourceThrough`,
      // cached by the seed's status read) minus the recipient's cursor. A negative or unknown head reads as
      // backlog 0. Re-decided at EVERY dispatch, like the admission and the row above, so a switch that
      // starts (or finishes) mid-tick changes the NEXT recipient's budget, never this one's mid-page.
      const backlog = sourceThrough === null ? 0 : sourceThrough - start;
      const budget = await budgetFor(d, recipientId, backlog);
      let cursorSeq = start;
      let pages = 0;
      let entriesSent = 0;
      let checkpoint = false;
      let hitCap = false;
      while (pages < budget.pages) {
        if (moved(epochAtStart, d, token)) {
          _reason(`history_context_changed:${recipientId}`);
          return { recipientId, ok: false, code: 'history_context_changed', sentPages: pages, entriesSent };
        }
        const page = await callOwner(owner, 'fanoutPage', { poolId: token.poolId, afterSeq: cursorSeq, limit: budget.limit });
        if (!page.ok) {
          _reason(`${page.code}:${recipientId}`);
          return { recipientId, ok: false, code: page.code, phase: 'fanoutPage', sentPages: pages, entriesSent };
        }
        const entries = (Array.isArray(page.entries) ? page.entries : []).map((wrapper) => ({
          fanoutSeq: wrapper.fanoutSeq,
          sourceInstanceId: wrapper.sourceInstanceId,
          sourceSeq: wrapper.sourceSeq,
          entry: wrapper.entry,
        }));
        const more = page.more === true || !seedDone;
        if (!entries.length) {
          // An EMPTY page is the completion checkpoint: it lets a restarted receiver regain readiness
          // without re-sending a payload row. It is never sent to cover a page-cap truncation.
          const body = transportModule.prepareBody({
            v: 1, op: 'replica', targetInstanceId: recipientId, entries: [], more, seedDone,
            ...(gapsPeer ? { afterSeq: cursorSeq } : {}),
          });
          if (!body.ok) { _reason(`${body.code}:${recipientId}`); return { recipientId, ok: false, code: body.code, phase: 'checkpoint' }; }
          const sentPage = await transport.send(exchange, {
            op: 'replica', prepared: body.prepared, bytes: body.bytes, guard,
          });
          if (!sentPage.ok) {
            await noteRefusal(d, sentPage, recipientId);
            const detail = refusalReason(sentPage.code, recipientId, sentPage);
            return { recipientId, ok: false, code: sentPage.code, phase: 'checkpoint', ...(detail ? { detail } : {}) };
          }
          const ack = safeSeq(sentPage.json && sentPage.json.throughSeq);
          // Nothing was sent, so the receiver's cursor must be exactly the one we started from.
          if (ack === null || ack !== cursorSeq) {
            counters.cursorConflicts += 1;
            _reason(`population_cursor_conflict:${recipientId}`);
            return { recipientId, ok: false, code: 'population_cursor_conflict', phase: 'checkpoint' };
          }
          checkpoint = true;
          counters.checkpoints += 1;
          // The silent `ok:true` an empty page used to be — name the checkpoint recipient, so a
          // reader can tell "the journal is drained" from "the feed never ran".
          _reason(`empty_page:${recipientId}`);
          if (typeof transport.noteCheckpoint === 'function') transport.noteCheckpoint();
          break;
        }
        const fit = replicaFit(entries, recipientId, { more, seedDone }, more, gapsPeer ? cursorSeq : undefined);
        if (!fit.ok) { _reason(`${fit.code}:${recipientId}`); return { recipientId, ok: false, code: fit.code, phase: 'fanoutPage', sentPages: pages, entriesSent }; }
        const firstSeq = safeSeq(fit.entries[0].fanoutSeq);
        const lastSeq = safeSeq(fit.entries[fit.entries.length - 1].fanoutSeq);
        if (firstSeq === null || lastSeq === null) {
          _reason(`population_response_invalid:${recipientId}`);
          return { recipientId, ok: false, code: 'population_response_invalid', phase: 'fanoutPage', sentPages: pages, entriesSent };
        }
        const sentPage = await transport.send(exchange, {
          op: 'replica', prepared: fit.prepared, bytes: fit.bytes, guard,
        });
        if (!sentPage.ok) {
          await noteRefusal(d, sentPage, recipientId);
          const detail = refusalReason(sentPage.code, recipientId, sentPage);
          return { recipientId, ok: false, code: sentPage.code, phase: 'replica', sentPages: pages, entriesSent, ...(detail ? { detail } : {}) };
        }
        const ack = safeSeq(sentPage.json && sentPage.json.throughSeq);
        // The cursor may only advance to an ACK this page actually earned.
        if (ack === null || ack < firstSeq - 1 || ack > lastSeq) {
          counters.cursorConflicts += 1;
          _reason(`population_cursor_conflict:${recipientId}`);
          return { recipientId, ok: false, code: 'population_cursor_conflict', phase: 'replica', sentPages: pages + 1, entriesSent: entriesSent + fit.entries.length };
        }
        pages += 1;
        entriesSent += fit.entries.length;
        counters.replicaPagesSent += 1;
        // The lifetime send totals the snapshot publishes beside the ledger.
        sent.pages += 1;
        sent.entries += fit.entries.length;
        const ackCovers = ack >= lastSeq;
        cursorSeq = ack;
        // Satisfied only when the ACK covers the last row sent, the FINAL envelope said there is no
        // more, and the page was not truncated to fit the byte target.
        if (ackCovers && fit.more !== true && !fit.truncated) break;
        if (ack <= firstSeq - 1) break; // no forward progress on this channel
      }
      if (pages >= budget.pages) hitCap = true;
      if (moved(epochAtStart, d, token)) {
        _reason(`history_context_changed:${recipientId}`);
        return { recipientId, ok: false, code: 'history_context_changed', sentPages: pages, entriesSent };
      }
      return { recipientId, ok: true, cursor: cursorSeq, sentPages: pages, entriesSent, checkpoint, seedDone, hitCap };
    } finally {
      if (typeof exchange.close === 'function') exchange.close();
    }
  }

  /** The runtime's roots, as this box reads them right now. */
  function rootsOf(d) {
    const snapshot = runtimeSnapshot(d);
    return snapshot && Array.isArray(snapshot.roots) ? snapshot.roots.map((id) => String(id)) : [];
  }

  /**
   * ONE tick, SINGLE FLIGHT: concurrent callers share the same promise, and the stopped fence plus the
   * epoch make a stopped or reconfigured driver refuse rather than dial.
   */
  function tick(overrides = {}) {
    // A COALESCED caller joins the in-flight tick and must NOT drop the proofs again: the tick it
    // joined already dropped its own, and a second drop could race the proof that tick is about to
    // publish. Only a NEW tick drops the PREVIOUS tick's proof — synchronously, before its first await
    // and before any early decline, so a tick that refuses (or fails its seed) can never leave an older
    // `ready: true` standing at the very same digest.
    if (inFlight) return inFlight;
    proof = null;
    const d = configure(overrides);
    const run = (async () => {
      try {
        return await runTick(d);
      } finally {
        inFlight = null;
      }
    })();
    inFlight = run;
    return run;
  }

  async function runTick(d) {
    /**
     * A decline is the other silent `ok:false` — record the named reason AND the last-tick
     * summary, then return the EXACT same object the tick always returned.
     */
    const decline = (code) => {
      counters.refusals += 1;
      _reason(String(code));
      lastTick = { at: nowMs(d), ok: false, role: 'unknown', recipients: [], results: [] };
      return { ok: false, declined: code };
    };
    if (stopped) return decline('stopped');
    const epochAtStart = epoch;
    const token = contextToken(d);
    if (!token.configured) return decline('not_configured');
    const snapshot = runtimeSnapshot(d);
    if (!snapshot || snapshot.configured !== true) return decline('population_setup_required');
    if (!token.digest || String(snapshot.assignmentDigest || '') !== token.digest) return decline('population_digest_mismatch');
    if (!poolMatches(d, token)) return decline('population_pool_mismatch');
    const plan = dataNative.planTargets({
      snapshot,
      rowFor: (id) => rowFor(d, id),
      isAdmitted: (id) => isAdmitted(d, id),
    });
    if (!plan.ok) return decline(String(plan.code || 'population_setup_required'));
    counters.ticks += 1;
    const seed = await seedOnce(d, token, epochAtStart);
    if (moved(epochAtStart, d, token)) return decline('context_changed');
    const localStatus = cachedStatus && cachedStatus.epoch === epoch ? cachedStatus : null;
    const role = plan.role === 'primary' ? 'primary' : 'leaf';
    const result = { ok: true, role, poolId: token.poolId, self: token.self, seed, own: null, replicas: [] };
    if (role === 'primary') result.replicas = await fanoutOnce(d, token, epochAtStart, plan, localStatus);
    else result.own = await uploadOwnOriginOnce(d, token, epochAtStart, plan, localStatus);
    if (moved(epochAtStart, d, token)) return decline('context_changed');
    const failures = [];
    // A FAILED SEED is a failure of the tick like any other: an owner read that refused (`ok:false`), or
    // a raw-file job the driver could not complete, may never be reported as `ok:true` and may never back
    // a readiness proof. `own`/`replica` failures count the same way.
    if (seed && seed.ok !== true) failures.push(String(seed.code || 'history_seed_failed'));
    if (result.own && result.own.ok !== true) failures.push(String(result.own.code || 'own_upload_failed'));
    for (const entry of result.replicas) {
      if (entry && entry.ok !== true) failures.push(String(entry.code || 'replica_feed_failed'));
    }
    if (failures.length) result.ok = false;
    // A proof is recorded ONLY for a tick that completed its work, with a NUMERIC observedAt.
    proof = failures.length ? null : {
      epoch,
      digest: token.digest,
      poolId: token.poolId,
      role,
      observedAt: nowMs(d),
      seedDone: !!(localStatus && localStatus.seedDone === true),
      ownCaughtUp: role === 'primary' ? true : !!(result.own && result.own.caughtUp === true),
      ownThrough: localStatus ? localStatus.ownThrough : null,
      replicaThrough: latestReplicaThrough(result.replicas),
    };
    // The diagnostics a reader may still want after the proof itself is dropped (tick start, a failed
    // tick, stop/configure): WHEN data was last really observed and the cursors that were reached.
    if (proof) lastProof = proof;
    if (failures.length) result.failures = failures;
    // The tick summary a reader could never see (a tick that published nothing at all). One object
    // per tick, the newest wins; `results` is an allow-listed scalar copy of the per-recipient outcomes
    // (never a payload or an entry), and `recipients` names the ids the feed actually attempted. A tick
    // that DECLINEs records its own summary in `decline` above.
    lastTick = {
      at: nowMs(d),
      ok: result.ok === true,
      role,
      recipients: result.replicas.map((entry) => String((entry && entry.recipientId) || '')).filter(Boolean),
      results: result.replicas.map((entry) => trimResult(entry)),
    };
    return result;
  }

  function latestReplicaThrough(replicas) {
    let top = null;
    for (const entry of Array.isArray(replicas) ? replicas : []) {
      if (!entry || entry.ok !== true) continue;
      const cursor = safeSeq(entry.cursor);
      if (cursor === null) continue;
      top = top === null ? cursor : Math.max(top, cursor);
    }
    return top;
  }

  /**
   * The API's replica marker. It is recorded ONLY after a committed page, it is scoped to the CURRENT
   * epoch/digest/pool, and `complete: false` INVALIDATES an earlier completion instead of leaving a
   * stale one standing.
   */
  async function noteReplicaApplied(marker = {}) {
    // EXACT, never optional. A marker is only accepted when it names THIS box's current pool and digest,
    // the assignment's OWN primary (`roots[0]`), a safe non-negative sequence and an explicit boolean —
    // an empty pool/digest, a foreign primary or a missing sequence is REFUSED, and a refusal LEAVES THE
    // LAST GOOD MARKER STANDING (it is never replaced by a half-formed one).
    const primaryInstanceId = typeof marker.primaryInstanceId === 'string' ? marker.primaryInstanceId : '';
    const poolId = typeof marker.poolId === 'string' ? marker.poolId : '';
    const digest = typeof marker.assignmentDigest === 'string' ? marker.assignmentDigest : '';
    const throughSeq = safeSeq(marker.throughSeq);
    if (typeof marker.complete !== 'boolean') return { ok: false, code: 'population_marker_invalid' };
    const token = contextToken(deps);
    if (stopped || !token.configured) return { ok: false, code: 'population_cancelled' };
    if (!poolId || !token.poolId || poolId !== token.poolId) return { ok: false, code: 'population_pool_mismatch' };
    if (!digest || !token.digest || digest !== token.digest) return { ok: false, code: 'population_digest_mismatch' };
    if (!MAX_ID.test(primaryInstanceId)) return { ok: false, code: 'population_target_invalid' };
    const roots = rootsOf(deps);
    if (!roots.length || String(roots[0]) !== primaryInstanceId) return { ok: false, code: 'population_primary_mismatch' };
    if (throughSeq === null) return { ok: false, code: 'population_marker_invalid' };
    note = {
      epoch,
      digest,
      poolId,
      primaryInstanceId,
      throughSeq,
      complete: marker.complete,
      observedAt: nowMs(deps),
    };
    return { ok: true, ...note };
  }

  /**
   * HONEST, PURE status: no owner action, no RPC, no clock read. Values come from the status cached
   * during the last tick (unknown is `null`, never a fabricated 0), and every readiness fact is
   * recomputed against the CURRENT context and epoch, so a stop, a reconfiguration or a moved digest
   * turns `ready` false immediately.
   */
  function snapshot() {
    const d = deps;
    const token = contextToken(d);
    const roots = rootsOf(d);
    const proofFresh = !!proof && !stopped && proof.epoch === epoch
      && proof.digest === token.digest && proof.poolId === token.poolId;
    const status = cachedStatus && cachedStatus.epoch === epoch && cachedStatus.poolId === token.poolId ? cachedStatus : null;
    const noteFresh = !!note && note.epoch === epoch && note.digest === token.digest && note.poolId === token.poolId;
    const isStandby = roots.length > 1 && token.self === roots[1];
    const isOffline = token.historyMode === OFFLINE_MODE;
    const ackCurrent = proofFresh && proof.role === 'leaf' && roots.length
      ? runtimeAckCurrent(d, roots[0], token.digest)
      : null;
    let ready = false;
    if (proofFresh && status && status.seedDone === true) {
      if (proof.role === 'primary') {
        // The primary's own seedDone marks ITS local readiness, never the fleet's completeness.
        ready = true;
      } else if (proof.ownCaughtUp && ackCurrent === true) {
        // An ordinary on-demand leaf needs no replica marker; a standby or an explicit offline replica
        // additionally needs a successful completion checkpoint of its own.
        ready = (isStandby || isOffline) ? noteFresh && note.complete === true : true;
      }
    }
    return {
      ok: true,
      configured: token.configured,
      poolId: token.poolId,
      selfInstanceId: token.self,
      digest: token.digest,
      epoch,
      running: !stopped,
      stopped,
      role: proofFresh ? proof.role : 'unknown',
      standby: isStandby,
      offline: isOffline,
      ready,
      observedAt: proofFresh ? proof.observedAt : null,
      seedDone: status ? status.seedDone : null,
      ownThrough: status ? status.ownThrough : null,
      sourceThrough: status ? status.sourceThrough : null,
      replicaThrough: status ? status.replicaThrough : null,
      pendingFiles: status ? status.pendingFiles : null,
      ackCurrent,
      replicaComplete: noteFresh ? note.complete === true : false,
      noteObservedAt: noteFresh ? note.observedAt : null,
      // DIAGNOSTICS ONLY, never a readiness input: the last ACTUAL success stamp and the cursors it
      // reached, kept across a new tick / stop / configure. `observedAt` above stays the LIVE proof.
      lastSuccessAt: lastProof ? lastProof.observedAt : null,
      lastSuccessDigest: lastProof ? lastProof.digest : null,
      lastOwnThrough: lastProof ? lastProof.ownThrough : null,
      lastReplicaThrough: lastProof ? lastProof.replicaThrough : null,
      counters: { ...counters },
      // The two records that make a silent tick visible, published by
      // `GET /api/population/status` as `history`. `counts.reasons` is the bounded named-reason ledger
      // (at most REASON_LIMIT entries, oldest evicted first — the SAME bound and eviction the data
      // producer applies), `counts.pagesSent`/`counts.entriesSent` are the LIFETIME data-page/entry
      // totals (a completion checkpoint carries no entry and is counted in `counters.checkpoints`), and
      // `lastTick` is the newest tick's own summary — or `null` when no tick has run yet.
      counts: {
        reasons: reasons.map((entry) => ({ ...entry })),
        pagesSent: sent.pages,
        entriesSent: sent.entries,
      },
      lastTick: lastTick ? { ...lastTick, recipients: [...lastTick.recipients], results: lastTick.results.map((entry) => ({ ...entry })) } : null,
    };
  }

  return {
    configure,
    tick,
    start,
    stop,
    snapshot,
    noteReplicaApplied,
    // The driver no longer exposes
    // `enqueueOwnEntry`. Its ONLY caller was the strict per-session transcript-file seeder, which is
    // deleted with the machine-to-machine copy — no caller anywhere in the tree now, and a driver method
    // whose whole purpose was to journal a transcript chunk is exactly what this removes.
    isRunning: () => !stopped,
    // The effective pool capability set the API publishes on a cursor answer.
    poolCapabilities: () => poolCapabilitiesFor(peerCapabilities, deps),
    _resetForTests() {
      deps = _defaults();
      stopped = true;
      inFlight = null;
      lastProof = null;
      // The reason ledger, the last-tick summary and the lifetime send totals are per-instance
      // diagnostics and reset with the rest of the driver's state.
      reasons.length = 0;
      lastTick = null;
      peerCapabilities.clear();
      sent.pages = 0;
      sent.entries = 0;
      invalidate();
      for (const key of Object.keys(counters)) counters[key] = 0;
    },
  };
}

// The process-wide singleton the host's own tick loop drives. Constructing it starts nothing: no timer,
// no IO and no context read happens until someone calls `tick()`.
const _singleton = createPopulationHistory();

module.exports = {
  createPopulationHistory,
  configure: (deps) => _singleton.configure(deps),
  tick: (overrides) => _singleton.tick(overrides),
  start: () => _singleton.start(),
  stop: () => _singleton.stop(),
  snapshot: () => _singleton.snapshot(),
  noteReplicaApplied: (marker) => _singleton.noteReplicaApplied(marker),
  isRunning: () => _singleton.isRunning(),
  poolCapabilities: () => _singleton.poolCapabilities(),
  _resetForTests: () => _singleton._resetForTests(),
  // The build's own advertised capability set. Exported so a peer-facing
  // surface (lib/api/population-history.js) can alias it — the wire field and this set can never
  // disagree. 'history_gaps_v1'; the transcript-manifest capability is gone.
  OWN_CAPABILITIES,
  // The SINGLE definition of the gap-tolerance capability name, so the compaction gate
  // (lib/storage/population-history-compaction.js) and this build's advertised set can never drift.
  // `OWN_CAPABILITIES` is built from it above; import THIS, never a second literal.
  GAPS_CAPABILITY,
  // The pure intersection, exported so its branches stay covered by tests: a non-empty own set
  // (now the real one), the injection seam, and the empty/mixed-pool cases.
  poolCapabilitiesFor,
  HISTORY_PATH,
  PAGE_LIMIT,
  MAX_PAGE_BYTES,
  MAX_HTTP_BODY_BYTES,
  MAX_PAGES_PER_TICK,
  HISTORY_BACKLOG_WIDE_ENTRIES,
  PAGE_LIMIT_SWITCH,
  MAX_PAGES_SWITCH,
  PRIMARY_ROLE_STATES,
};
