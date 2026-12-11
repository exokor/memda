'use strict';

// The coordinator-switch RECONCILER.
//
// WHAT IT IS. The orchestrator's driver. It rides the EXISTING 15 s hosted-sync tick
// (lib/hosted-sync-worker.js, one call per `_sweepMachines` pass) and advances the ONE active
// orchestrator switch row by AT MOST ONE step:
//
//   1. read the active orchestrator rows (the store's `switchRead`);
//   2. gather observed facts from EVERY pool member over the owner channel (`switchFacts`);
//   3. ask the PURE planner (lib/coordinator-switch.js#planNextStep) for the next step;
//   4. perform exactly that one step;
//   5. record the outcome (lastStep / lastError / progress samples / wait reason) in the row.
//
// IDEMPOTENT + CRASH-SAFE BY CONSTRUCTION. Nothing is remembered between ticks except the
// durable row: every step is re-derived from the row plus the freshly gathered facts, and every
// write is idempotent — an assignment is keyed on `authorityId === switchId` (the store's digest
// replay makes a re-apply a no-op), and the claim and the fence are keyed on the switch id. A crash,
// a restart or a sleep between any two steps therefore resumes correctly.
//
// IT NEVER THROWS. A transport failure, a business refusal or a malformed answer is REPORTed (logged
// once per distinct code) and recorded in the row's `details.lastError`; the next tick re-reads and
// retries. A single-flight guard makes a second concurrent call return `{ran:false, reason:'busy'}`.
//
// THIS MODULE DECIDES NOTHING. Which step comes next, which revision, which member — all of that is
// lib/coordinator-switch.js. This file is the I/O half: read facts, call the named owner-channel
// route, write the row.
//
// THE ONE CALL SHAPE. Every member is reached through `forward(instanceId,
// routeName, body)` → `{ok, status, payload}` — remote members over
// lib/api/hub-role.js#forwardOwnerRoute (the verified owner channel), and THIS machine through
// `_localOwnerRoute` below. The self path exists because `forwardOwnerRoute` deliberately REFUSES a
// `self` channel (lib/api/hub-role.js:505-508: "A `self` channel is NOT a forward"), while the
// orchestrator is normally one of the pool members. `_localOwnerRoute` runs the SAME route surface
// `lib/api/hub-role.js#routeOwnerRequestInner` runs for self (`localCall`): for the hub-role and
// population verbs it calls the same facades those `localCall` closures call, and for the
// coordinator-switch verbs it calls the SAME exported handlers the HTTP routes run
// (lib/api/coordinator-switch.js) with a synthetic loopback owner request. No policy is re-derived
// here and no other module is edited.

const planner = require('./coordinator-switch');

// packages/agent/lib/derivation-home.js caches the derived-work placement for 60 s
// (CACHE_TTL_MS). The reconciler therefore waits this long between "old primary is a member" and
// "target is the home", so there is never more than one home — and never two.
const DERIVATION_CACHE_WAIT_MS = 65000;

// The closed set of scalar refusal fields this module republishes from a local facade error. It
// mirrors lib/api/hub-role.js#SAFE_ERROR_FIELDS: an internal message, a stack or an arbitrary
// property is never carried into the row.
const SAFE_ERROR_FIELDS = Object.freeze([
  'field', 'reason', 'name', 'expectedRevision', 'currentRevision', 'appliedPrimary', 'heldRevision',
]);
// The vector domains a facts answer and a progress reading are REPORTED in, and the complete set of
// rows the fence snapshot records.
const VECTOR_DOMAINS = Object.freeze(['brain', 'conversation', 'history']);
// The domains the drain WAITS for. The fence snapshot is still taken over every domain (it
// is a record of what the old primary held), but coverage — the one thing that holds `fenced` back —
// is only ever asked about the domains the new coordinator must serve IMMEDIATELY: memory has no
// fallback, while a history read is owner-routed and reaches the new coordinator through the ordinary
// fan-out after the pivot. So a history vector that is still behind never blocks `done`.
const COVERAGE_DOMAINS = Object.freeze(['brain', 'conversation']);

// --- small pure helpers -------------------------------------------------------------------------

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

/** A non-negative safe integer, or `fallback` — never NaN, never a string. */
function safeInt(value, fallback = 0) {
  return Number.isSafeInteger(value) && value >= 0 ? value : fallback;
}

function safeIdList(value, max = 2) {
  if (!Array.isArray(value)) return [];
  return value.filter((id) => typeof id === 'string' && id).slice(0, max);
}

function messageOf(error) {
  return String((error && error.message) || error || '').slice(0, 200);
}

function hasKeys(value) {
  return isPlainObject(value) && Object.keys(value).length > 0;
}

/** Only the entries of `patch` that actually CHANGE the stored details — a no-op tick writes nothing. */
function pickChanged(stored, patch) {
  const base = isPlainObject(stored) ? stored : {};
  const out = {};
  for (const [key, value] of Object.entries(patch || {})) {
    const before = base[key];
    if (value === null && before === null) continue;
    if (isPlainObject(value) || Array.isArray(value)) {
      if (JSON.stringify(before) === JSON.stringify(value)) continue;
    } else if (before === value) {
      continue;
    }
    out[key] = value;
  }
  return out;
}

/**
 * ONE progress sample per copying tick — `total` (every domain), `gatingTotal` (the
 * domains that gate the pivot) and `history` (the backfill's own count). The planner's `etaOf` measures
 * its rate on `gatingTotal`, and the view's `historyEta` on `history`, so a stalled copy is visible as
 * a FLAT window instead of a stale two-point derivative. A domain that could not be read is
 * `null` — an unknown reading is never a number here.
 */
function sampleFor(progress, at) {
  const domains = (progress && (progress.domains || progress)) || {};
  const remainingOf = (name) => {
    const entry = domains[name];
    if (typeof entry === 'number') return entry;
    return entry && typeof entry.remaining === 'number' ? entry.remaining : null;
  };
  const brain = remainingOf('brain');
  const conversation = remainingOf('conversation');
  return {
    at,
    total: typeof (progress && progress.total) === 'number' ? progress.total : null,
    gatingTotal: brain === null || conversation === null ? null : brain + conversation,
    history: remainingOf('history'),
  };
}

/** The sticky problem record — `since` survives the retries of the SAME code, `lastSeen` moves. */
function nextProblemOf(details, failure, at) {
  const existing = isPlainObject(details.lastProblem) ? details.lastProblem : null;
  const code = String((failure && failure.code) || 'orchestrator_step_failed');
  const since = existing && String(existing.code) === code && Number.isFinite(existing.since) ? existing.since : at;
  return { code, message: messageOf(failure && failure.message), since, lastSeen: at };
}

/**
 * The clearing condition: did THIS tick see less left to copy than the row's last recorded sample?
 * Only a forwarding copy clears a problem — a tick that merely did not fail (because the same action
 * has not been re-tried yet) leaves it standing.
 */
function progressMoved(op, progress) {
  const details = isPlainObject(op && op.details) ? op.details : {};
  const samples = (Array.isArray(details.samples) ? details.samples : []).filter(isPlainObject);
  const last = samples.length ? samples[samples.length - 1] : null;
  const before = last ? last.total : null;
  const now = progress ? progress.total : null;
  return typeof before === 'number' && typeof now === 'number' && now < before;
}

/** The convergence list a row last recorded (the reconciler's own `details.pendingMembers`). */
function pendingOf(row) {
  const details = isPlainObject(row && row.details) ? row.details : {};
  return Array.isArray(details.pendingMembers)
    ? details.pendingMembers.filter((id) => typeof id === 'string' && id)
    : [];
}

/**
 * The member set a row recorded for
 * its OWN switch (`details.switchMembers`).
 *
 * WHY THE ROW HOLDS A MEMBER LIST AT ALL. The dial list (`_defaultMembers`) is this box's pool file —
 * per-box state a membership push REPLACES (`machine-pool.setMembers`). A roster that moves
 * under a running switch would therefore shrink the very set the op is responsible for: the member
 * would stop being dialled, would never reach `pendingMembers`, and the op would settle `done` while
 * that machine still held the old assignment. Recording the set in the durable row is what makes the
 * responsibility outlive one box's pool file — the same "decide nothing in memory" rule the rest of
 * this module follows.
 */
function recordedMembersOf(row) {
  const details = isPlainObject(row && row.details) ? row.details : {};
  return Array.isArray(details.switchMembers)
    ? details.switchMembers.filter((id) => typeof id === 'string' && id)
    : [];
}

/** The op's own record of a member the op could not reach; its `code` is the planner-facing name. */
const UNREACHED_PROBLEM_CODE = 'machine_unreachable';

/**
 * The members a row's OWN durable record says it could not reach. This is the second,
 * independent proof that a finished op still owes a machine — `pendingMembers` is the first — so a
 * row that lost its pending list (an older row, a partial write) is still reconciled instead of being
 * treated as settled for ever.
 */
function unreachedRecordIdsOf(row) {
  const details = isPlainObject(row && row.details) ? row.details : {};
  const problem = isPlainObject(details.lastProblem) ? details.lastProblem : null;
  if (!problem || String(problem.code) !== UNREACHED_PROBLEM_CODE) return [];
  const ids = Array.isArray(problem.memberIds) ? problem.memberIds : [problem.memberId];
  return ids.filter((id) => typeof id === 'string' && id);
}

/**
 * The sticky problem record for the members the op OWES and could not reach.
 * Naming the member is the point: the owner must see "Problem: no answer from ctm-member-3456" and
 * never a silent `done`.
 *
 * THE RECORD IS DELIBERATELY IDEMPOTENT while the same member set is missing: an unchanged record
 * compares equal in `pickChanged`, so a member that stays away for hours costs ONE row write, not one
 * per sweep — the "a repeating wait performs no store write" rule holds for this wait too. `since` is
 * therefore the instant this reading last CHANGED, which is the number the owner reads.
 */
function nextUnreachedProblemOf(details, memberIds, at) {
  const existing = isPlainObject(details && details.lastProblem) ? details.lastProblem : null;
  const ids = memberIds.slice();
  if (existing && String(existing.code) === UNREACHED_PROBLEM_CODE
    && Array.isArray(existing.memberIds) && existing.memberIds.length === ids.length
    && existing.memberIds.every((id, index) => id === ids[index])) {
    return existing;
  }
  return {
    code: UNREACHED_PROBLEM_CODE,
    memberId: String(ids[0] || ''),
    memberIds: ids,
    message: `no answer from ${ids.join(', ')}`,
    since: at,
    lastSeen: at,
  };
}

/** True when the STORED problem is the unreached-member record (never cleared by progress moving). */
function isUnreachedProblem(details) {
  const problem = isPlainObject(details && details.lastProblem) ? details.lastProblem : null;
  return Boolean(problem) && String(problem.code) === UNREACHED_PROBLEM_CODE;
}

/**
 * The tick at which a CANCELLED row's rollback finished, or 0 while it still owes work. It is
 * written once (`runTick`'s wait-`complete` patch) and is what stops the terminal-row fallback from
 * re-reading a settled cancel on every sweep.
 */
function cancelSettledAt(row) {
  const details = isPlainObject(row && row.details) ? row.details : {};
  return safeInt(details.cancelSettledAt, 0);
}

/**
 * Did the WHOLE op answer this tick? True only when every member the tick gathered
 * facts for answered reachable AND the op's target was one of them.
 *
 * WHY THIS EXISTS. `planCancelled` (lib/coordinator-switch.js) is deliberately forgiving: it SKIPS an
 * unreachable member (`if (!member || member.reachable !== true) continue;`) and releases the claim
 * only when `reachableIn(facts, op.targetId)`. So a cancel whose target — or a member still holding
 * the copy off the prior list — is asleep this tick ALSO reads `{action:'wait', reason:'complete'}`,
 * having neither rolled that member back nor released the claim. Stamping that as settlement would
 * strand the target's claim (wedging every later switch to that machine) and leave the
 * member on the `[old, target]` list — with no reconciler left to fix either, because a cancelled row
 * is terminal and this fallback is the only thing that ever looks at it again. All-reachable is
 * therefore the proof that `complete` was computed over the whole op and not over the reachable
 * subset; anything less is simply not settled yet, and the row keeps being reconciled.
 */
function opFullyAnswered(answers, targetId) {
  const list = Array.isArray(answers) ? answers : [];
  return list.length > 0
    && list.every((answer) => isPlainObject(answer) && answer.reachable === true)
    && list.some((answer) => String(answer.instanceId) === String(targetId));
}

// --- fact normalization (the facts route's answer → the planner's facts) --------------------------

/** The role object the planner reads; carried VERBATIM apart from the two fields it requires. */
function normalizeRole(role) {
  if (!isPlainObject(role)) return null;
  return { ...role, enabled: role.enabled === true, state: String(role.state || 'unconfigured') };
}

function normalizeResponsibilities(value) {
  const source = isPlainObject(value) ? value : {};
  return {
    'memory-home': typeof source['memory-home'] === 'string' ? source['memory-home'] : null,
    'fleet-updates': typeof source['fleet-updates'] === 'string' ? source['fleet-updates'] : null,
  };
}

/** The Memda membership marker, or null — the planner's `rehomeIs` reads role/homeInstanceId/homeRevision. */
function normalizeRehome(marker) {
  if (!isPlainObject(marker)) return null;
  const role = typeof marker.role === 'string' && marker.role ? marker.role : null;
  const homeInstanceId = typeof marker.homeInstanceId === 'string' && marker.homeInstanceId ? marker.homeInstanceId : null;
  if (!role && !homeInstanceId) return null;
  return { role, homeInstanceId, homeRevision: safeInt(marker.homeRevision, 0) };
}

/**
 * `nativeIds.brain` — the machine's Memda BRAIN instance id (`memda-<host>-<hash>`), or null.
 *
 * ID NAMESPACES. Everything on the CTM side — the store, the API, the pool, the planner —
 * speaks CTM instance ids (`dev-0000`). The Memda side speaks its own brain instance ids, and
 * packages/agent/brain/brain-sync-v2.js#rehome is strict about it: a `home` marker is only accepted by the
 * machine whose OWN brain id is the one named (`resolveRehomeRole`: `home === localId`, otherwise a
 * coded 400 `BRAIN_REHOME_INVALID`). The reconciler is the ONE place that knows both, so it is the
 * one place that translates — see `buildPlannerFacts` (markers read back: brain → CTM) and
 * `executeStep`'s `rehome` (the outgoing call: CTM → brain).
 */
function brainIdOfFacts(facts) {
  const nativeIds = facts && isPlainObject(facts.nativeIds) ? facts.nativeIds : null;
  const brain = nativeIds ? nativeIds.brain : null;
  return typeof brain === 'string' && brain ? brain : null;
}

function normalizeClaim(claim) {
  if (!isPlainObject(claim)) return null;
  const switchId = typeof claim.switchId === 'string' ? claim.switchId : '';
  return switchId ? { switchId } : null;
}

function normalizeFence(fence) {
  if (!isPlainObject(fence)) return null;
  const switchId = typeof fence.switchId === 'string' ? fence.switchId : '';
  if (!switchId) return null;
  return {
    switchId,
    targetId: typeof fence.targetId === 'string' ? fence.targetId : '',
    finalRevision: Number.isSafeInteger(fence.finalRevision) ? fence.finalRevision : null,
    reason: typeof fence.reason === 'string' && fence.reason ? fence.reason : 'switch',
  };
}

/** A `{origin: seq}` map with only non-negative safe integers — an unreadable entry is DROPPED. */
function vectorMap(value) {
  const out = {};
  if (!isPlainObject(value)) return out;
  for (const key of Object.keys(value).sort()) {
    if (typeof key === 'string' && key && Number.isSafeInteger(value[key]) && value[key] >= 0) out[key] = value[key];
  }
  return out;
}

/** The three domains of a facts answer's `vectors`, verbatim (the fence snapshot is compared to these). */
function vectorsOf(facts) {
  const source = isPlainObject(facts && facts.vectors) ? facts.vectors : {};
  return {
    brain: vectorMap(source.brain),
    conversation: vectorMap(source.conversation),
    history: vectorMap(source.history),
  };
}

/**
 * The OLD PRIMARY's (SOURCE's) vectors — `vectorsOf` with a domain REPLACED by what the
 * facts answer publishes as `shippable.<domain>`, when it publishes one.
 *
 * The two roles are measured by different readings. At a top hole (a row re-stamped off the seq its
 * first origin still counts) `shippable[origin] < vectors[origin]`, so a snapshot taken from `vectors`
 * records a seq no row can be served from and the target never reaches it — a rerun once waited
 * `draining` forever on exactly that. The TARGET keeps `vectorsOf`: its `vectors` is monotone (raised
 * only by entries it APPLIED), so it reaches the source's shippable max once that row has arrived, and
 * a post-fence re-stamp on the target can never drop it back below a snapshot it already met.
 *
 * A facts answer with no `shippable` (an older CTM, or a store with no such reading) is
 * `vectorsOf(facts)` verbatim.
 */
function sourceVectorsOf(facts) {
  const base = vectorsOf(facts);
  const shippable = isPlainObject(facts && facts.shippable) ? facts.shippable : null;
  if (!shippable) return base;
  const out = {};
  for (const domain of VECTOR_DOMAINS) {
    out[domain] = isPlainObject(shippable[domain]) ? vectorMap(shippable[domain]) : base[domain];
  }
  return out;
}

/** A source the facts route could not read marks its own fields unavailable (`unavailable: ['vectors.brain', …]`). */
function vectorsAvailable(facts) {
  const unavailable = facts && facts.unavailable;
  if (!Array.isArray(unavailable)) return true;
  return !unavailable.some((field) => typeof field === 'string' && field.startsWith('vectors'));
}

/**
 * WHICH domains one facts answer could not read, as `vectors.<domain>` (or a bare domain),
 * in the planner's deterministic order. The planner turns the first of these into the copying wait
 * reason `vectors_unavailable:<domain>` — an unreadable domain is never evidence of a finished copy.
 */
function unavailableDomainsOf(facts) {
  const named = new Set();
  const unavailable = facts && facts.unavailable;
  if (Array.isArray(unavailable)) {
    for (const field of unavailable) {
      if (typeof field !== 'string') continue;
      const name = field.startsWith('vectors.') ? field.slice('vectors.'.length) : field;
      if (VECTOR_DOMAINS.includes(name)) named.add(name);
    }
  }
  return VECTOR_DOMAINS.filter((domain) => named.has(domain));
}

/**
 * The copy progress with the domains that COULD be read. A domain either side could not read is
 * recorded as `{remaining: null, unavailable: true}` and left out of `total` — never counted as done —
 * and the whole set is published as `progress.unavailable`, which is what keeps the planner waiting.
 * `null` only when neither machine answered at all.
 */
function progressFor(op, oldFacts, targetFacts) {
  if (!oldFacts || !targetFacts) return { progress: null, unavailable: [] };
  const named = new Set([...unavailableDomainsOf(oldFacts), ...unavailableDomainsOf(targetFacts)]);
  const unavailable = VECTOR_DOMAINS.filter((domain) => named.has(domain));
  const oldVectors = sourceVectorsOf(oldFacts);
  const targetVectors = vectorsOf(targetFacts);
  const full = planner.progressOf(oldVectors, targetVectors, {
    journalLast: oldVectors.history[op.oldPrimaryId] === undefined ? null : oldVectors.history[op.oldPrimaryId],
    replicaThrough: targetVectors.history[op.oldPrimaryId] === undefined ? null : targetVectors.history[op.oldPrimaryId],
  });
  const domains = {};
  let total = 0;
  for (const domain of VECTOR_DOMAINS) {
    if (unavailable.includes(domain)) {
      domains[domain] = { remaining: null, unavailable: true };
      continue;
    }
    domains[domain] = full.domains[domain];
    const remaining = full.domains[domain] && full.domains[domain].remaining;
    if (typeof remaining === 'number' && Number.isFinite(remaining) && remaining > 0) total += remaining;
  }
  return { progress: { domains, total, unavailable }, unavailable };
}

/** A machine's own admission list (`admittedPeerIds`) — the feed's `admitted(standby)` set. */
function admittedIdsOf(facts) {
  return facts && Array.isArray(facts.admittedPeerIds)
    ? facts.admittedPeerIds.filter((id) => typeof id === 'string' && id).slice(0, 32)
    : [];
}

/**
 * The
 * PHONE-AUTH PARITY READING the planner gates `copying`/`ready` on.
 *
 * Unlike the three vector domains this is a COUNT, not a per-origin watermark: the facts route
 * publishes `phoneAuth = { count }` — lib/phone-auth-replica.js#phoneAuthParityCount, i.e. the
 * non-revoked device rows plus the credential rows this machine holds — and the parity is
 * `max(0, source − target)`. The copy itself is a STEP (`copyPhoneAuth`), not a feed, so a positive
 * parity is what makes the planner ISSUE that step and what then holds the phase.
 *
 * ADDITIVE, with one deliberate exception (the same rule lib/coordinator-switch.js#phoneAuthBehind
 * documents): a facts answer that publishes NO `phoneAuth` object at all is not a gate — an older
 * CTM's answer leaves the switch behaving exactly as it did before this domain existed — while a
 * reading that was PUBLISHED but could not be read (`{count: null, unavailable: true}`) IS a gate,
 * because unknown-is-never-done holds here too.
 */
function phoneAuthProgressFor(oldFacts, targetFacts) {
  const published = (facts) => {
    const phoneAuth = facts && facts.phoneAuth;
    return Boolean(phoneAuth) && typeof phoneAuth === 'object' && !Array.isArray(phoneAuth)
      && (typeof phoneAuth.count === 'number' || phoneAuth.unavailable === true);
  };
  if (!published(oldFacts) || !published(targetFacts)) return null;
  const countOf = (facts) => {
    const value = facts.phoneAuth.count;
    return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? Math.floor(value) : null;
  };
  const source = countOf(oldFacts);
  const target = countOf(targetFacts);
  if (source === null || target === null) {
    return { remaining: null, source, target, unavailable: true };
  }
  return { remaining: Math.max(0, source - target), source, target, unavailable: false };
}

/**
 * The drain check: after the fence no other machine's rows can reach the old
 * primary (its own assignment still names it until R+2, and every peer holding R+2 is redirected),
 * so `fenceSnapshot` — recorded the tick the fence was observed — IS the complete set of rows the
 * target must hold. Covered means the target's vector is at or past that snapshot for EVERY origin of
 * EVERY domain. The old primary's own later rows are NOT part of this: it re-uploads them as a leaf
 * after it applies the final assignment.
 * The snapshot is the SOURCE's SHIPPABLE high-water (`sourceVectorsOf`), while the target is
 * compared by its MONOTONE received vector, so a post-fence re-stamp on the target can never make it
 * lose coverage it already met.
 *
 * The comparison runs over `COVERAGE_DOMAINS` — brain and conversation only. History is a
 * BACKFILL domain, so a target still behind on history is COVERED for the purpose of the pivot
 * (Vitess: copy, then cut over on what the new primary must answer for).
 */
function coverageOf(snapshot, targetVectors) {
  if (!isPlainObject(snapshot)) return null;
  const target = isPlainObject(targetVectors) ? targetVectors : {};
  for (const domain of COVERAGE_DOMAINS) {
    const wanted = isPlainObject(snapshot[domain]) ? snapshot[domain] : {};
    const held = isPlainObject(target[domain]) ? target[domain] : {};
    for (const origin of Object.keys(wanted)) {
      if (safeInt(held[origin], 0) < wanted[origin]) return { covered: false };
    }
  }
  return { covered: true };
}

// --- production defaults (lazy: this module is required on the hosted-sync tick path) ------------

function _defaultStore(op, args) {
  return require('./hub-role').switchStoreCall(op, args);
}

function _defaultSelfInstanceId() {
  try { return String(require('./hub-role').selfInstanceId() || ''); } catch { return ''; }
}

/**
 * Every pool member id INCLUDING this machine, de-duplicated, self first.
 *
 * REUSED ENUMERATION: `machine-pool.getMachinePool().members()` — the EXACT accessor
 * server/init/13.js:475-479 injects as `poolMemberIds` for lib/auto-main-machine.js's member fan-out
 * (lib/auto-main-machine.js:106-109 `_memberIds`, looped at :164-172). That loop EXCLUDES self
 * because it forwards a follower write; the reconciler must include self, because the orchestrator is
 * an ordinary member of its own pool, so self is prepended here.
 */
function _defaultMembers() {
  const self = _defaultSelfInstanceId();
  let raw = [];
  try { raw = require('./machine-pool').getMachinePool().members() || []; } catch { raw = []; /* expected: no pool file reads as no members */ }
  const out = [];
  for (const id of [self, ...(Array.isArray(raw) ? raw : [])]) {
    if (typeof id === 'string' && id && !out.includes(id)) out.push(id);
  }
  return out;
}

function _defaultEnabled() {
  try { return require('./coordinator-switch-flag').coordinatorSwitchEnabled() === true; } catch { return false; }
}

// --- the SELF owner channel ---------------------------------------------------------------------

/**
 * The phone-auth PORT through which
 * the SELF half of the copy runs. `exportPhoneAuth()` returns a bundle, `importPhoneAuth(bundle)`
 * returns `{inserted, updated, revoked}`; both are bound to this machine's db handle by the BOOT
 * wiring (lib/api/phone-auth.js#bootPhoneAuth), never here.
 *
 * WHY IT IS INJECTED AND NOT REQUIRED. A lexical `require('../db')` on this path closes the module
 * cycle db/parts/02-quick-check -> lib/api/hub-role -> lib/api/coordinator-switch ->
 * lib/coordinator-switch-reconciler -> lib/hosted-sync-worker -> db/parts/01-sync-outbox -> db.js,
 * and lint/dependency-rules.json holds cycles at 0. This module is loaded on the 15 s hosted-sync
 * tick path, so it must stay free of the db blob entirely — the same reason `_defaultStore` and
 * `_defaultMembers` above reach their process singletons through `require` calls that stay inside
 * lib/. An UNWIRED port REFUSES with `phone_auth_not_wired` rather than answering an empty bundle:
 * a silent success here would read as "this machine holds no phone sign-in" and let the pivot through.
 */
let _phoneAuthPort = { exportPhoneAuth: null, importPhoneAuth: null };

/** Wire the phone-auth port (production: lib/api/phone-auth.js#bootPhoneAuth). Untouched keys stay. */
function configure(deps = {}) {
  if (deps && typeof deps === 'object' && deps.phoneAuthPort && typeof deps.phoneAuthPort === 'object') {
    _phoneAuthPort = { ..._phoneAuthPort, ...deps.phoneAuthPort };
  }
  return _phoneAuthPort;
}

/** One SELF phone-auth call, in the owner channel's `{ok, status, payload}` answer shape. */
function _selfPhoneAuth(name, body) {
  const fn = name === 'phoneAuthExport' ? _phoneAuthPort.exportPhoneAuth : _phoneAuthPort.importPhoneAuth;
  if (typeof fn !== 'function') {
    return { ok: false, status: 500, payload: { ok: false, code: 'phone_auth_not_wired' } };
  }
  try {
    if (name === 'phoneAuthExport') {
      return { ok: true, status: 200, payload: { ok: true, bundle: fn() } };
    }
    const result = fn((body && body.bundle) || body);
    return { ok: true, status: 200, payload: { ok: true, ...(result || {}) } };
  } catch (error) {
    return _refusalFromError(error);
  }
}

/** The owner context the local (`self`) route surface runs with — the same shape `ownerContextFor` mints. */
function _localOwnerContext() {
  return {
    principalId: 'owner-local',
    isOwner: true,
    channel: { kind: 'self', targetInstanceId: _defaultSelfInstanceId() },
  };
}

/** A synthetic loopback request: the participant handlers read `req.ctmAuth` and their body stream. */
function _syntheticRequest(body) {
  const { EventEmitter } = require('node:events');
  const req = new EventEmitter();
  req.ctmAuth = { authenticated: true, isLoopback: true, source: 'local', principalId: 'owner-local' };
  req.headers = {};
  req.method = 'POST';
  req.url = '';
  req.on('error', () => {}); // a rejected synthetic stream is reported by the handler, never fatal
  process.nextTick(() => {
    if (body !== undefined && body !== null) req.emit('data', Buffer.from(JSON.stringify(body), 'utf8'));
    req.emit('end');
  });
  return req;
}

/**
 * Run ONE participant handler (lib/api/coordinator-switch.js) locally and answer in the owner
 * channel's `{ok, status, payload}` shape. The handler is the SAME function the HTTP route runs; the
 * synthetic request only carries what it reads (a loopback owner principal and a JSON body).
 */
function _callParticipantHandler(handlerName, params, body) {
  let handler = null;
  try { handler = require('./api/coordinator-switch')[handlerName]; } catch { handler = null; }
  if (typeof handler !== 'function') {
    return Promise.resolve({ ok: false, status: 500, payload: { ok: false, code: 'orchestrator_local_call_unavailable' } });
  }
  return new Promise((resolve) => {
    let settled = false;
    const done = (value) => { if (!settled) { settled = true; resolve(value); } };
    const res = {
      statusCode: 200,
      headersSent: false,
      writableEnded: false,
      writeHead(status) { this.statusCode = safeInt(Number(status), 200) || 200; this.headersSent = true; return this; },
      end(text) {
        this.writableEnded = true;
        let json = null;
        try { json = JSON.parse(String(text === undefined || text === null ? '' : text)); } catch { json = null; /* expected: a non-JSON local answer is reported as such */ }
        if (json === null) {
          done({ ok: false, status: 502, payload: { ok: false, code: 'owner_channel_bad_response' } });
          return;
        }
        done({ ok: this.statusCode >= 200 && this.statusCode < 300, status: this.statusCode, payload: json });
      },
    };
    try {
      Promise.resolve(handler(_syntheticRequest(body), res, null, params)).catch((error) => {
        done({ ok: false, status: 500, payload: { ok: false, code: 'orchestrator_local_call_failed', reason: messageOf(error) } });
      });
    } catch (error) {
      done({ ok: false, status: 500, payload: { ok: false, code: 'orchestrator_local_call_failed', reason: messageOf(error) } });
    }
  });
}

/** The `/api/coordinator-switch/claim/:switchId` params the local call needs (only the release uses one). */
function _localParamsFor(routeName, body) {
  if (routeName === 'switchClaimRelease') return [null, String((body && body.switchId) || '')];
  return [null];
}

/**
 * Run ONE lib/api/hub-role.js route handler through the REAL router with a synthetic loopback owner
 * request, answering in the owner channel's `{ok, status, payload}` shape.
 *
 * The "id A is now B" verb is the one
 * owner-channel route whose HTTP handler is NOT a thin facade — lib/api/hub-role.js
 * `handleMachineIdentitySuccessor` composes the row writer (`machine-successor.rekeyMachineRow`) with
 * the durable alias (`recordAlias`) and the collision policy. The self half therefore runs the SAME
 * handler the HTTP route runs rather than re-deriving that policy here (the handler is not exported, and
 * the file's own rule is "no other module is edited"); lib/api-router.js is a leaf, required lazily so
 * this module's static graph is unchanged.
 */
function _callHubRoleRoute(method, pathname, body) {
  return new Promise((resolve) => {
    let settled = false;
    const done = (value) => { if (!settled) { settled = true; resolve(value); } };
    const req = _syntheticRequest(body);
    req.method = method;
    req.url = pathname;
    const res = {
      statusCode: 200,
      headersSent: false,
      writableEnded: false,
      writeHead(status) { this.statusCode = safeInt(Number(status), 200) || 200; this.headersSent = true; return this; },
      end(text) {
        this.writableEnded = true;
        let json = null;
        try { json = JSON.parse(String(text === undefined || text === null ? '' : text)); } catch { json = null; /* expected: a non-JSON local answer is reported as such */ }
        if (json === null) {
          done({ ok: false, status: 502, payload: { ok: false, code: 'owner_channel_bad_response' } });
          return;
        }
        done({ ok: this.statusCode >= 200 && this.statusCode < 300, status: this.statusCode, payload: json });
      },
    };
    let dispatch = null;
    try { dispatch = require('./api-router').dispatchApi; } catch { dispatch = null; }
    if (typeof dispatch !== 'function') {
      done({ ok: false, status: 500, payload: { ok: false, code: 'orchestrator_local_call_unavailable' } });
      return;
    }
    try {
      Promise.resolve(dispatch(req, res, new URL(`http://localhost${pathname}`), { perfTracker: null }))
        // No route registered ⇒ nothing wrote a response — report it, never hang on a promise the
        // handler would have resolved.
        .then((handled) => {
          if (handled !== true) done({ ok: false, status: 500, payload: { ok: false, code: 'orchestrator_local_call_unavailable' } });
        })
        .catch((error) => done({ ok: false, status: 500, payload: { ok: false, code: 'orchestrator_local_call_failed', reason: messageOf(error) } }));
    } catch (error) {
      done({ ok: false, status: 500, payload: { ok: false, code: 'orchestrator_local_call_failed', reason: messageOf(error) } });
    }
  });
}

/** Map a facade error (HubRoleError / PopulationError / TypeError) onto the owner channel's answer shape. */
function _refusalFromError(error) {
  const code = String((error && error.code) || 'orchestrator_local_call_failed');
  const status = Number(error && error.status);
  const payload = { ok: false, code };
  for (const field of SAFE_ERROR_FIELDS) {
    const value = error && error[field];
    if (value === undefined || value === null) continue;
    if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') payload[field] = value;
  }
  return { ok: false, status: Number.isInteger(status) && status >= 400 && status <= 599 ? status : 500, payload };
}

/**
 * THIS machine's own owner channel: the self half of lib/api/hub-role.js#routeOwnerRequestInner.
 * Same route vocabulary, same `{ok, status, payload}` answer as `forwardOwnerRoute`.
 */
async function _localOwnerRoute(routeName, body) {
  const name = String(routeName);
  const participant = {
    switchClaim: 'handleClaim',
    switchClaimRelease: 'handleClaimRelease',
    switchFence: 'handleFence',
    switchCapacity: 'handleCapacity',
    switchRehome: 'handleRehome',
    switchFacts: 'handleFacts',
  }[name];
  try {
    if (participant) return await _callParticipantHandler(participant, _localParamsFor(name, body), body);
    if (name === 'populationRead') {
      return { ok: true, status: 200, payload: { ok: true, ...require('./population-configuration').currentPopulationConfiguration() } };
    }
    if (name === 'populationSet') {
      const result = await require('./population-configuration').setPopulationConfiguration(body || {}, _localOwnerContext());
      return { ok: true, status: 200, payload: { ok: true, ...result } };
    }
    if (name === 'rolePreflight') {
      return { ok: true, status: 200, payload: await require('./hub-role').preflightHubRole(body || {}, _localOwnerContext()) };
    }
    if (name === 'roleCommit') {
      const result = await require('./hub-role').setHubRole(body || {}, _localOwnerContext());
      // Deliberately NO ensureAutomaticMainMachine here (unlike the owner's own promote handlers): the
      // switch writes the assignment itself, and an automatic [hub]@1 write would collide with the
      // switch's own revision under the same-pool rule.
      return { ok: true, status: 202, payload: { ok: true, operation: result.operation, role: result.role } };
    }
    if (name === 'manifest') {
      // The reconciler only ever reads the hub block out of it (the target's role revision).
      const role = require('./hub-role').currentHubRole();
      return { ok: true, status: 200, payload: { instanceId: _defaultSelfInstanceId(), hub: { ...role } } };
    }
    // The SELF half of the phone-auth copy — the INJECTED port (see `configure` above),
    // run when the orchestrator IS one of the two machines (the ordinary case: it is a pool member).
    if (name === 'phoneAuthExport' || name === 'phoneAuthImport') return _selfPhoneAuth(name, body);
    // The two responsibility MOVES the memory-home ceremony drives. In a takeover the
    // orchestrator IS the target, so this self half is the only door they go through; it runs the
    // SAME facade lib/api/hub-role.js#handleResponsibilityMove runs (`{...body, name}` →
    // `{ok:true, responsibility}`), which is where the store's own authorisation lives.
    if (name === 'responsibilityMoveHome' || name === 'responsibilityMoveUpdates') {
      const responsibilityName = name === 'responsibilityMoveHome' ? 'memory-home' : 'fleet-updates';
      const result = await require('./hub-role')
        .moveMachineResponsibility({ ...(body || {}), name: responsibilityName }, _localOwnerContext());
      return { ok: true, status: 200, payload: { ok: true, responsibility: result && result.responsibility } };
    }
    // The owner's "id A is now B" verb.
    // Not a facade call — lib/api/hub-role.js#handleMachineIdentitySuccessor composes two writers and
    // its own collision policy — so the self half runs that SAME handler through the REAL router with a
    // synthetic loopback owner request (see `_callHubRoleRoute`). No policy is re-derived here.
    if (name === 'machineIdentitySuccessor') {
      return _callHubRoleRoute('POST', '/api/machine-identity/successor', body);
    }
  } catch (error) {
    return _refusalFromError(error);
  }
  return { ok: false, status: 400, payload: { ok: false, code: 'owner_channel_route_invalid' } };
}

/** The production `forward`: the verified owner channel for a peer, the local route surface for self. */
function _defaultForward(instanceId, routeName, body) {
  const id = String(instanceId || '');
  const self = _defaultSelfInstanceId();
  if (self && id === self) return _localOwnerRoute(routeName, body);
  // `switchClaimRelease` is the one dynamic route: its id rides `options.operationId`, exactly as the
  // HTTP orchestrator passes it (lib/api/hub-role.js#register). The reconciler names it in the body.
  const operationId = String(routeName) === 'switchClaimRelease' ? String((body && body.switchId) || '') : '';
  return require('./api/hub-role').forwardOwnerRoute(id, routeName, body, { operationId });
}

// --- the reconciler -----------------------------------------------------------------------------

function createReconciler(deps = {}) {
  const d = {
    store: typeof deps.store === 'function' ? deps.store : _defaultStore,
    forward: typeof deps.forward === 'function' ? deps.forward : _defaultForward,
    selfInstanceId: typeof deps.selfInstanceId === 'function' ? deps.selfInstanceId : _defaultSelfInstanceId,
    members: typeof deps.members === 'function' ? deps.members : _defaultMembers,
    now: typeof deps.now === 'function' ? deps.now : () => Date.now(),
    enabled: typeof deps.enabled === 'function' ? deps.enabled : _defaultEnabled,
    log: typeof deps.log === 'function' ? deps.log : (...parts) => console.error('[coordinator-switch-reconciler]', ...parts),
  };

  let inFlight = false;
  let lastSnapshot = null;
  const reportedCodes = new Set();

  function report(code, detail) {
    if (reportedCodes.has(code)) return;
    reportedCodes.add(code);
    try { d.log(`${code}: ${detail}`); } catch { /* expected: a logging failure is never fatal */ }
  }

  function storeCall(op, args) {
    return Promise.resolve().then(() => d.store(op, args));
  }

  function selfId() {
    try { return String(d.selfInstanceId() || ''); } catch { return ''; }
  }

  function nowMs() {
    try { return safeInt(Number(d.now()), Date.now()); } catch { return Date.now(); }
  }

  /** One forwarded owner-channel call, normalized to `{ok, status, payload, code, message}`. */
  async function forwardCall(instanceId, routeName, body) {
    let result = null;
    try {
      result = await d.forward(String(instanceId), routeName, body);
    } catch (error) {
      return { ok: false, status: 503, code: 'machine_unreachable', message: messageOf(error) };
    }
    const payload = isPlainObject(result && result.payload) ? result.payload : null;
    if (result && result.ok === true && payload) {
      return { ok: true, status: Number(result.status) || 200, payload };
    }
    // The refusal's CODE is whatever the answering machine named it. The participant routes and
    // Memda both answer `{ok:false, error:'<code>'}` (lib/api/coordinator-switch.js#handleRehome
    // republishes Memda's own body verbatim), while this module's local facade answers `code`. Read
    // all of them, so a real cause (`BRAIN_REHOME_INVALID`, `brain_rehome_stale`, …) is never
    // flattened into a transport-sounding `machine_unreachable` — only a THROW is unreachable.
    return {
      ok: false,
      status: Number(result && result.status) || 503,
      code: String((payload && (payload.code || payload.error)) || (result && result.code) || 'machine_unreachable'),
      message: messageOf(
        (payload && (payload.reason || payload.message || payload.detail || payload.error))
        || (result && result.code) || 'refused',
      ),
      payload,
    };
  }

  /** Step 6 — enable the target's hub role: one preflight, then the deterministic-id commit. */
  async function enableTargetHub(op, targetFacts) {
    const fromFacts = isPlainObject(targetFacts && targetFacts.role) ? targetFacts.role.revision : null;
    let expectedRevision = safeInt(fromFacts, -1);
    if (expectedRevision < 0) {
      // The facts route publishes `{enabled, state}` and (when the box has one) its role revision. A
      // box that does not, answers the SAME bounded role view the hub-role summary publishes through
      // its manifest (`hub.revision`) — lib/api/hub-role.js:24-27.
      const manifest = await forwardCall(op.targetId, 'manifest', undefined);
      const hub = manifest.ok && isPlainObject(manifest.payload) && isPlainObject(manifest.payload.hub) ? manifest.payload.hub : null;
      expectedRevision = hub ? safeInt(hub.revision, -1) : -1;
    }
    if (expectedRevision < 0) {
      return { ok: false, status: 503, code: 'role_revision_unknown', message: 'the target published no role revision' };
    }
    const preflight = await forwardCall(op.targetId, 'rolePreflight', {
      enabled: true, historyMode: 'existing', expectedRevision,
    });
    if (!preflight.ok) return preflight;
    const preflightId = String((preflight.payload && preflight.payload.preflightId) || '');
    if (!preflightId) return { ok: false, status: 502, code: 'owner_channel_bad_response', message: 'preflight carried no preflightId' };
    // The switch id rides the commit so the target's own handler (lib/api/hub-role.js#handleCommit)
    // can recognise the switch and skip the automatic main-machine promotion. `setHubRole` reads only
    // `requestId`/`preflightId`/`expectedRevision` and ignores extra fields, so this is a pure marker.
    return forwardCall(op.targetId, 'roleCommit', {
      preflightId, requestId: hubRequestIdFor(op), expectedRevision, switchId: op.switchId,
    });
  }

  /** Step 6 — apply one assignment on one member: read the LOCAL CAS revision, then write it. */
  async function applyAssignment(memberId, assignment) {
    const read = await forwardCall(memberId, 'populationRead', {});
    if (!read.ok) return read;
    const expectedRevision = safeInt(read.payload && read.payload.revision, 0);
    return forwardCall(memberId, 'populationSet', { expectedRevision, assignment });
  }

  /** One step's I/O. `advance`/`wait` are handled by the caller (they are store writes, not forwards). */
  async function executeStep(op, step, ctx) {
    const args = isPlainObject(step.args) ? step.args : {};
    switch (step.action) {
      case 'claimTarget':
        return forwardCall(op.targetId, 'switchClaim', {
          switchId: op.switchId,
          orchestratorId: ctx.self,
          kind: op.kind,
          poolId: op.poolId,
          oldPrimaryId: op.oldPrimaryId || null,
          targetId: op.targetId,
          priorIds: safeIdList(op.priorIds),
          baseRevision: safeInt(op.baseRevision, 0),
          finalRevision: planner.revisionsOf(op).final,
        });
      case 'enableTargetHub':
        return enableTargetHub(op, ctx.targetFacts);
      case 'applyAssignment': {
        const memberId = String(args.instanceId || op.targetId);
        const assignment = isPlainObject(args.assignment) ? args.assignment : planner.assignmentFor(op, 'final');
        return applyAssignment(memberId, assignment);
      }
      case 'fenceSource':
        return forwardCall(String(args.instanceId || op.oldPrimaryId || ''), 'switchFence', {
          switchId: op.switchId,
          orchestratorId: ctx.self,
          poolId: op.poolId,
          targetId: op.targetId,
          priorIds: safeIdList(op.priorIds),
          baseRevision: safeInt(op.baseRevision, 0),
          finalRevision: safeInt(args.newRevision, planner.revisionsOf(op).final),
        });
      case 'rehome': {
        // ID TRANSLATION, outgoing half. The planner names the home machine by its CTM
        // instance id; Memda answers a foreign id with a coded 400 and only accepts the home
        // machine's OWN brain instance id, so the CTM id is looked up here. `runTick` has already
        // turned an unknown home into a wait — this is the belt to that braces (no call is ever made
        // with an id Memda cannot honour).
        const homeBrainId = ctx.brainIdOf.get(String(args.homeInstanceId));
        if (!homeBrainId) {
          return {
            ok: false, status: 503, code: 'home_brain_id_unknown',
            message: 'the home machine published no brain instance id this tick',
          };
        }
        return forwardCall(String(args.instanceId || op.targetId), 'switchRehome', {
          homeInstanceId: homeBrainId,
          revision: args.revision,
          role: args.role,
        });
      }
      case 'moveResponsibility': {
        const routeName = String(args.name) === 'memory-home' ? 'responsibilityMoveHome' : 'responsibilityMoveUpdates';
        return forwardCall(String(args.instanceId || op.targetId), routeName, {
          assigneeInstanceId: args.assigneeInstanceId,
          assignmentRevision: args.assignmentRevision,
        });
      }
      case 'releaseClaim':
        return forwardCall(String(args.targetId || op.targetId), 'switchClaimRelease', { switchId: op.switchId });
      case 'copyPhoneAuth': {
        // Export on the OLD PRIMARY, import on the TARGET. Both calls ride the SAME owner
        // channel every other step uses (`forward`), so no second transport and no second credential
        // exists for this domain. A refusal is returned verbatim — the row records the real code and
        // the next tick re-issues the step, which is why an import that arrives twice is harmless
        // (lib/phone-auth-replica.js#importPhoneAuth is a union).
        const from = String(args.fromInstanceId || op.oldPrimaryId || '');
        const to = String(args.instanceId || op.targetId || '');
        if (!from || !to) {
          return { ok: false, status: 500, code: 'orchestrator_step_failed', message: 'copyPhoneAuth needs both machines' };
        }
        if (to === from) {
          // A machine's own bundle unions to nothing: no call, no write, no failure to report.
          return { ok: true, status: 200, payload: { ok: true, inserted: 0, updated: 0, revoked: 0 } };
        }
        const exported = await forwardCall(from, 'phoneAuthExport', undefined);
        if (!exported.ok) return exported;
        const bundle = isPlainObject(exported.payload) && isPlainObject(exported.payload.bundle)
          ? exported.payload.bundle
          : null;
        if (!bundle) {
          return { ok: false, status: 502, code: 'owner_channel_bad_response', message: 'the export carried no bundle' };
        }
        return forwardCall(to, 'phoneAuthImport', { bundle });
      }
      default:
        return { ok: false, status: 500, code: 'orchestrator_step_unknown', message: `unknown action '${step.action}'` };
    }
  }

  /**
   * The machines ONE tick gathers facts from — the LIVE pool members (`d.members()`, the
   * pool file), UNION the op's own principals and the member set the ROW itself recorded
   * (`recordedMembersOf`), deduped, in that order.
   *
   * WHY THE UNION, NOT JUST THE POOL. `d.members()` is per-box state a membership push replaces, so a
   * roster that moves under a running switch would silently SHRINK the set the op is responsible for:
   * the member would stop being dialled, never appear in `facts.members`, never reach
   * `pendingMembers`, and the op would settle `done` while that machine still held the old assignment.
   * Dialling the union instead means such a member keeps answering — or keeps FAILING, which is
   * exactly the pending + `machine_unreachable` the owner must see. The extra cost is one owner-channel
   * call per recorded member per tick, bounded by the switch's own member count.
   *
   * SORTED AND DE-DUPED: the list is recorded in the row (`details.switchMembers`), and a list whose
   * order followed this box's pool file would rewrite the row every time the roster was re-ordered.
   */
  function dialIdsFor(op) {
    const live = (() => {
      try { return Array.isArray(d.members()) ? d.members() : []; } catch { return []; }
    })();
    const ids = [];
    const push = (raw) => {
      const id = typeof raw === 'string' ? raw : '';
      if (id && !ids.includes(id)) ids.push(id);
    };
    for (const raw of live) push(raw);
    push(op && op.targetId);
    push(op && op.oldPrimaryId);
    for (const id of recordedMembersOf(op)) push(id);
    return ids.sort();
  }

  /** Gather the planner's facts from EVERY member, in PARALLEL (each call owns the channel's 30 s budget). */
  async function gatherFacts(ids) {
    const list = Array.isArray(ids) ? ids : dialIdsFor(null);
    const answers = await Promise.all(list.map(async (instanceId) => {
      const result = await forwardCall(instanceId, 'switchFacts', undefined);
      return { instanceId, reachable: result.ok === true, facts: result.ok ? result.payload : null, code: result.code };
    }));
    return answers;
  }

  function buildPlannerFacts(op, answers, at, dialIds) {
    const byId = new Map(answers.map((answer) => [answer.instanceId, answer]));
    const memberOf = (id) => (id ? byId.get(String(id)) || null : null);
    // ID TRANSLATION, inbound half. The planner speaks CTM instance ids — the ids the store,
    // the API and the pool use — while a home marker read back from Memda carries a BRAIN instance
    // id. Both directions are derived from THIS tick's facts: a member with no `nativeIds.brain` (or
    // one that was unreachable) simply has no entry, and `executeStep` then waits instead of calling.
    const brainIdOf = new Map();
    const ctmIdOf = new Map();
    for (const answer of answers) {
      const brain = answer.reachable === true ? brainIdOfFacts(answer.facts) : null;
      if (!brain) continue;
      brainIdOf.set(answer.instanceId, brain);
      ctmIdOf.set(brain, answer.instanceId);
    }
    // A marker's `homeInstanceId` is compared by `planner.rehomeIs` against CTM ids, so a brain id is
    // translated here. An UNKNOWN brain id stays as it is (a home this tick knows nothing about): it
    // then simply fails to match, and the planner re-issues the rehome — correct for a foreign home.
    const rehomeFor = (answer) => {
      const marker = normalizeRehome(answer.reachable && answer.facts ? answer.facts.rehome : null);
      if (!marker || !marker.homeInstanceId) return marker;
      return { ...marker, homeInstanceId: ctmIdOf.get(marker.homeInstanceId) || marker.homeInstanceId };
    };
    const targetAnswer = memberOf(op.targetId);
    const oldAnswer = memberOf(op.oldPrimaryId);
    const targetFacts = targetAnswer && targetAnswer.reachable ? targetAnswer.facts : null;
    const oldFacts = oldAnswer && oldAnswer.reachable ? oldAnswer.facts : null;
    const targetVectors = targetFacts && vectorsAvailable(targetFacts) ? vectorsOf(targetFacts) : null;
    const oldVectors = oldFacts && vectorsAvailable(oldFacts) ? sourceVectorsOf(oldFacts) : null;
    // Progress is computed per domain, so an unreadable domain is NAMED and excluded instead of
    // collapsing the whole reading into `null` (which the planner can only read as "still copying").
    const { progress, unavailable } = progressFor(op, oldFacts, targetFacts);
    const snapshot = isPlainObject(op.details) && isPlainObject(op.details.fenceSnapshot) ? op.details.fenceSnapshot : null;
    const sourceFence = oldFacts ? normalizeFence(oldFacts.sourceFence) : null;
    const fenceMatches = Boolean(sourceFence && sourceFence.switchId === op.switchId);
    const facts = {
      members: answers.map((answer) => ({
        instanceId: answer.instanceId,
        reachable: answer.reachable === true,
        heldRevision: answer.reachable ? safeInt(answer.facts && answer.facts.heldRevision, 0) : 0,
        appliedPrimary: answer.reachable && answer.facts && typeof answer.facts.appliedPrimary === 'string' ? answer.facts.appliedPrimary : null,
        responsibilities: normalizeResponsibilities(answer.reachable && answer.facts ? answer.facts.responsibilities : null),
        rehome: rehomeFor(answer),
      })),
      // The member set this tick is responsible for — the ids it dialled. The planner
      // unions it into its convergence list, so a member that fell out of this box's pool file is still
      // owed the final assignment (`lib/coordinator-switch.js#owedMembersOf`).
      owedMembers: Array.isArray(dialIds) ? dialIds.slice() : null,
      targetClaim: targetFacts ? normalizeClaim(targetFacts.targetClaim) : null,
      targetRole: targetFacts ? normalizeRole(targetFacts.role) : null,
      sourceFence,
      admittedOnTarget: admittedIdsOf(targetFacts),
      // The feed pushes from the OLD primary to the target only while the OLD primary admits the
      // target (`isPrimary && standby && admitted(standby)`, lib/population-data-native.js:115), so the
      // direction that gates `copying` is the old primary's own list.
      admittedOnOld: admittedIdsOf(oldFacts),
      vectorsUnavailable: unavailable.length ? unavailable : null,
      progress,
      coverage: coverageOf(snapshot, targetVectors),
      // The phone-auth parity reading, or null when neither machine published one.
      phoneAuth: phoneAuthProgressFor(oldFacts, targetFacts),
      now: at,
    };
    return {
      facts, progress, targetFacts, oldFacts, targetVectors, snapshot, fenceMatches, brainIdOf, ctmIdOf,
    };
  }

  async function recordOthers(others, at) {
    for (const row of others) {
      try {
        // eslint-disable-next-line no-await-in-loop
        await storeCall('switchAdvance', {
          switchId: String(row.switchId),
          role: 'orchestrator',
          fromPhase: String(row.phase),
          toPhase: String(row.phase),
          at,
          details: { lastError: { code: 'multiple_active', at } },
        });
      } catch (error) {
        report('multiple_active_record_failed', messageOf(error));
      }
    }
  }

  function bookkeeping(op, step, at, patch, failure, progress) {
    const details = isPlainObject(op.details) ? op.details : {};
    const out = { ...patch };
    if (failure) {
      out.lastError = { action: step.action, code: failure.code, message: messageOf(failure.message), at };
      // The SAME failure is also recorded as a problem that STICKS — `lastError` is
      // cleared by the next clean tick (the flash the owner never reads), while `lastProblem` survives
      // until an action succeeds AND the copy has moved.
      out.lastProblem = nextProblemOf(details, failure, at);
      return out;
    }
    if (details.lastError !== null && details.lastError !== undefined) out.lastError = null;
    // The clearing rule, with one exception: a forwarding copy clears an ordinary
    // problem, but an UNREACHED member is cleared only by REACHING it — the tick that sees the member
    // answer sets `patch.lastProblem = null` in `runTick`, and progress moving says nothing about a
    // machine that never replied. (The failure branch above has already returned.)
    if (isPlainObject(details.lastProblem) && !isUnreachedProblem(details) && progressMoved(op, progress)) {
      out.lastProblem = null;
    }
    const lastStep = isPlainObject(details.lastStep) ? details.lastStep : null;
    if (!lastStep || lastStep.action !== step.action) out.lastStep = { action: step.action, at };
    if (step.action === 'rehome' && step.args && step.args.role === 'member'
      && String(step.args.instanceId) === String(op.oldPrimaryId)) {
      out.oldRehomedAt = at;
    }
    return out;
  }

  async function writeDetails(op, details, at, toPhase) {
    return storeCall('switchAdvance', {
      switchId: String(op.switchId),
      role: 'orchestrator',
      fromPhase: String(op.phase),
      toPhase: String(toPhase || op.phase),
      at,
      ...(hasKeys(details) ? { details } : {}),
    });
  }

  async function runTick() {
    const at = nowMs();
    if (d.enabled() !== true) return { ran: false, reason: 'disabled' };
    const read = await storeCall('switchRead', { role: 'orchestrator', active: true });
    let rows = (Array.isArray(read && read.rows) ? read.rows : []).filter(isPlainObject);
    if (!rows.length) {
      // The one case an "active rows only" read cannot express. A switch whose two
      // PRINCIPALS are settled advances to `done` while a straggler member is still asleep
      // (lib/coordinator-switch.js#planFenced's `settled` check covers T and O only), and `done` is a
      // TERMINAL phase for `switchRead({active:true})`. The planner's `done` phase exists precisely to
      // converge those stragglers ("steps 7–9, pendingMembers → []"), so the row must stay
      // reconcilable: fall back to the NEWEST orchestrator row, and only while its recorded
      // convergence list is non-empty. An idle fleet therefore costs ONE extra read, and stops
      // entirely once the last straggler has converged.
      //
      // TWO independent proofs keep a finished op reconcilable, because the pending list
      // alone was not enough — the row an incident left behind carried neither a pending member nor a
      // problem. `pendingOf(row)` is the first; the row's own unreached-member record
      // (`unreachedRecordIdsOf`, written below whenever a member the op owes did not answer) is the
      // second. Either one means the op still owes a machine, so it keeps being ticked until the
      // member answers and the final assignment lands.
      //
      // The OTHER terminal case, and the same read. A cancelled row still owes work the store's
      // `active` read can no longer see: lib/coordinator-switch.js#planCancelled rolls every member
      // that had taken the copy assignment back onto the prior list and then RELEASES the target's
      // claim. So a `cancelled` row is reconciled too — until the planner answers
      // `{action:'wait', reason:'complete'}`, which is stamped as `details.cancelSettledAt` below and
      // ends the fallback for good. A settled `done` row and a settled `cancelled` row both cost
      // exactly this one read and nothing else.
      const all = await storeCall('switchRead', { role: 'orchestrator' });
      const newest = (Array.isArray(all && all.rows) ? all.rows : []).filter(isPlainObject)[0] || null;
      const owingDone = Boolean(newest) && newest.phase === 'done'
        && (pendingOf(newest).length > 0 || unreachedRecordIdsOf(newest).length > 0);
      const owingCancel = Boolean(newest) && newest.phase === 'cancelled' && !cancelSettledAt(newest);
      if (!owingDone && !owingCancel) {
        lastSnapshot = null;
        return { ran: false, reason: 'no_active_switch' };
      }
      rows = [newest];
    }
    rows = rows.slice().sort((a, b) => safeInt(a.createdAt, 0) - safeInt(b.createdAt, 0));
    // At most one switch per pool. More than one ACTIVE row is a store-level impossibility
    // the reconciler still survives: act on the OLDEST and stamp the others so the collision is visible.
    const op = rows[0];
    if (rows.length > 1) await recordOthers(rows.slice(1), at);

    // The machines this tick is responsible for — the live pool UNION this op's own
    // principals and the member set the row already recorded (see `dialIdsFor`).
    const dialIds = dialIdsFor(op);
    const answers = await gatherFacts(dialIds);
    const gathered = buildPlannerFacts(op, answers, at, dialIds);
    const { facts, progress } = gathered;

    // Record the fence snapshot BEFORE coverage is ever evaluated: the tick that first
    // observes the fence writes it (one step per tick), and every later tick compares against it.
    if (op.phase === 'fenced' && op.kind === 'switch' && gathered.fenceMatches && !gathered.snapshot) {
      const fenceSnapshot = gathered.oldFacts ? sourceVectorsOf(gathered.oldFacts) : null;
      if (fenceSnapshot) {
        const step = { action: 'recordFenceSnapshot' };
        await writeDetails(op, { fenceSnapshot }, at);
        lastSnapshot = buildSnapshot({ ...op, details: { ...(op.details || {}), fenceSnapshot } }, step, facts, progress, at);
        return { ran: true, switchId: String(op.switchId), action: step.action, result: { ok: true } };
      }
    }

    let step = planner.planNextStep(op, facts);
    // Never two homes. The target's `home` rehome waits out packages/agent/lib/derivation-home.js's
    // 60 s placement cache whenever the old primary was rehomed to `member` less than 65 s ago.
    if (step.action === 'rehome' && step.args && step.args.role === 'home' && op.kind === 'switch') {
      const oldRehomedAt = safeInt(isPlainObject(op.details) ? op.details.oldRehomedAt : 0, 0);
      if (oldRehomedAt > 0 && at - oldRehomedAt < DERIVATION_CACHE_WAIT_MS) {
        step = { action: 'wait', reason: 'derivation_cache' };
      }
    }
    // ID TRANSLATION, the guard. The planner names the home machine by its CTM id, and the
    // call itself can only be addressed to a machine whose Memda brain instance id this tick knows
    // (`facts.nativeIds.brain` — unreachable machines publish nothing). Waiting is the honest answer:
    // the step is re-derived from scratch next tick, and a rehome is never sent to Memda in CTM ids.
    if (step.action === 'rehome' && !gathered.brainIdOf.get(String((step.args || {}).homeInstanceId))) {
      step = { action: 'wait', reason: 'home_brain_id_unknown' };
    }

    // The details patch this tick: the wait record (only when its reason changed), the cancel's own
    // settlement stamp, and, while copying, the progress samples (only when the copy actually moved).
    const patch = {};
    if (step.action === 'wait') {
      const reason = String(step.reason || 'wait');
      const lastWait = isPlainObject(op.details) && isPlainObject(op.details.lastWait) ? op.details.lastWait : null;
      if (!lastWait || lastWait.reason !== reason) patch.lastWait = { reason, at };
    }
    // A sample EVERY copying tick, not only when the total changes — a copy that stops
    // moving is exactly the case the owner must be able to see (the two-point derivative over a
    // stale pair is what showed "about 839 min" next to "about 7 min"). The window is bounded
    // (`SAMPLE_LIMIT`), so a long copy costs a fixed 12-sample array. Ordinary no-write ticks are
    // unaffected: this is the `copying` phase only, and only while both machines answered.
    if (op.phase === 'copying' && progress) {
      const samples = (isPlainObject(op.details) && Array.isArray(op.details.samples) ? op.details.samples : [])
        .filter(isPlainObject);
      patch.samples = [...samples, sampleFor(progress, at)].slice(-planner.SAMPLE_LIMIT);
      patch.progress = progress;
    }
    // A cancelled row's rollback ends the moment the planner answers `complete` — that answer IS
    // the proof the members are back on the prior list and the target's claim is released. It is
    // stamped ONCE (the fallback above then stops reconciling the row) and, on the tick it happens, it
    // is the tick's only write.
    //
    // …but only while the WHOLE op answered (`opFullyAnswered`): `planCancelled` skips an unreachable
    // member and releases the claim only when the target is reachable, so a partially-gathered tick
    // reads `complete` without having done either. See that helper for what stamping it would strand.
    if (op.phase === 'cancelled' && step.action === 'wait' && String(step.reason) === 'complete'
      && opFullyAnswered(answers, op.targetId)) {
      patch.cancelSettledAt = at;
    }
    // The row carries its own convergence list: the `done` phase keeps converging the members it names
    // (see the straggler read above), so it is recorded — and only rewritten when it really changes.
    // The phase is the one the row will be in AFTER this step, so the tick that advances to `done`
    // already records the list `done` will be reconciled against.
    const owedOp = { ...op, phase: String(step.action === 'advance' ? step.toPhase : op.phase) };
    patch.pendingMembers = planner.pendingMembersOf(owedOp, facts);
    // The switch's OWN member set, recorded in the durable row (see `recordedMembersOf`).
    // It is what keeps the op responsible for a member that a later membership push drops from this
    // box's pool file, and it is only rewritten when the set really moves.
    patch.switchMembers = dialIds.slice();
    // A member the op OWES that did not answer at all is a PROBLEM, not a silent
    // wait — the row names it (`machine_unreachable: <id>`) so the owner and the Machines card can see
    // which machine is missing while the op still says `done`. Cleared the moment every owed member
    // answers (a real step failure still outranks it: `bookkeeping` overwrites the patch on failure).
    const unreached = planner.unreachedMembersOf(owedOp, facts);
    if (unreached.length) {
      patch.lastProblem = nextUnreachedProblemOf(op.details, unreached, at);
      // REPORTed once per process under its own code, so it can never swallow a step failure logged
      // as `machine_unreachable` (the row's own record keeps the planner-facing code either way).
      report('switch_member_unreachable', unreached.join(','));
    } else if (isUnreachedProblem(op.details)) {
      patch.lastProblem = null;
    }

    let failure = null;
    let row = null;
    let toPhase = null;
    if (step.action === 'advance') {
      toPhase = String(step.toPhase);
    } else if (step.action !== 'wait') {
      const outcome = await executeStep(op, step, {
        self: selfId(), targetFacts: gathered.targetFacts, brainIdOf: gathered.brainIdOf,
      });
      if (!outcome.ok) failure = outcome;
    }

    const details = pickChanged(op.details, bookkeeping(op, step, at, patch, failure, progress));
    // A tick with nothing to record writes NOTHING — no phase change and no
    // detail that differs from what the row already holds means no store call at all. This is what
    // keeps a long `draining`/`copying` wait free and makes the row's write count meaningful.
    let persisted = true;
    if (hasKeys(details) || toPhase) {
      persisted = false;
      try {
        const written = await writeDetails(op, details, at, toPhase);
        row = written && written.row ? written.row : null;
        persisted = true;
      } catch (error) {
        // The ROW write failed (a phase conflict, a busy store). REPORT and let the next tick re-derive.
        failure = failure || { ok: false, code: String((error && error.code) || 'switch_row_write_failed'), message: messageOf(error) };
        report(String((error && error.code) || 'switch_row_write_failed'), messageOf(error));
      }
    }

    if (failure) report(String(failure.code || 'orchestrator_step_failed'), messageOf(failure.message));
    // A FAILED write must not be reported as if it had landed: the snapshot then shows the stored row.
    const effective = row || {
      ...op,
      ...(toPhase && persisted ? { phase: toPhase } : {}),
      details: persisted ? { ...(op.details || {}), ...details } : (op.details || {}),
    };
    lastSnapshot = buildSnapshot(effective, step, facts, progress, at);
    return {
      ran: true,
      switchId: String(op.switchId),
      action: step.action,
      result: failure
        ? { ok: false, code: failure.code, status: failure.status }
        : { ok: true },
    };
  }

  function buildSnapshot(op, step, facts, progress, at) {
    const details = isPlainObject(op && op.details) ? op.details : {};
    const stall = planner.stallOf(details.samples, at);
    return {
      switchId: String((op && op.switchId) || ''),
      phase: String((op && op.phase) || ''),
      step,
      progress: progress || details.progress || null,
      // `eta` is the pin-compatible two-point reading (`minSpanMs: 0`); `gatingEta`/`historyEta` are
      // windowed ones — the view prefers those, and an old reader still gets a number.
      eta: planner.etaOf(details.samples, { minSpanMs: 0 }),
      gatingEta: planner.etaOf(details.samples),
      historyEta: planner.etaOf(details.samples, { field: 'history' }),
      stalledSinceMs: stall ? stall.stalledSinceMs : null,
      lastProblem: isPlainObject(details.lastProblem) ? details.lastProblem : null,
      pendingMembers: planner.pendingMembersOf(op, facts),
      lastWait: isPlainObject(details.lastWait) ? details.lastWait : null,
      lastError: isPlainObject(details.lastError) ? details.lastError : null,
      at,
    };
  }

  async function tickOnce() {
    if (inFlight) return { ran: false, reason: 'busy' };
    inFlight = true;
    try {
      return await runTick();
    } catch (error) {
      // REPORT — never throw out of a tick: the sweep that calls this must not fail because of us.
      report(String((error && error.code) || 'coordinator_switch_tick_failed'), messageOf(error));
      return { ran: false, reason: 'error', error: messageOf(error) };
    } finally {
      inFlight = false;
    }
  }

  return { tickOnce, snapshot: () => lastSnapshot };
}

/** The commit's idempotency key — DETERMINISTIC in the switch id, so a retry replays the op. */
function hubRequestIdFor(op) {
  const safe = String((op && op.switchId) || '').replace(/[^A-Za-z0-9_.:-]/g, '_').slice(0, 190);
  return `${safe}:hub`;
}

// The module singleton the hosted-sync tick calls (production deps). Built lazily so requiring this
// module costs nothing until the first tick, and so a test can drive `createReconciler` with fakes
// without ever touching the process singletons.
let _singleton = null;

function tickOnce() {
  if (!_singleton) _singleton = createReconciler();
  return _singleton.tickOnce();
}

tickOnce.snapshot = () => (_singleton ? _singleton.snapshot() : null);

module.exports = {
  createReconciler,
  tickOnce,
  // The phone-auth PORT seam — the boot wiring (lib/api/phone-auth.js#bootPhoneAuth)
  // fills it, and no code in this module ever requires db.js (see the port's own comment).
  configure,
  DERIVATION_CACHE_WAIT_MS,
  // The reported vector domains and the domains the DRAIN waits for — exported so the gate
  // test can assert on the constants themselves, not only on the behaviour they drive.
  VECTOR_DOMAINS,
  COVERAGE_DOMAINS,
  // THIS machine's own half of the owner-channel route surface — the table `_defaultForward` runs for
  // `self`, and the one place the memory-home / fleet-updates moves are served locally. Exported
  // so a test can drive the table directly instead of standing a fake in for it: `deps.forward` fakes
  // the FLEET, and there is no way to see the self branch through one.
  localOwnerRoute: _localOwnerRoute,
};
