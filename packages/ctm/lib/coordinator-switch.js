'use strict';

// The pure planning core of a coordinator switch.
//
// This module DECIDES; it never acts. No I/O, no timers, no requires. The reconciler
// (lib/coordinator-switch-reconciler.js) re-reads observed facts on each 15 s tick,
// calls `planNextStep(op, facts)` and performs the single returned action. Every action is
// idempotent by construction — an assignment is keyed on `authorityId === op.switchId`, so the
// store's digest replay makes a re-apply a no-op, and the claim and the fence are keyed on the
// switch id — so a crash or a sleep between any two steps resumes from the durable row plus the
// facts, never from memory.
//
// `fenced` is the pivot: before it nothing but the backup slot has moved, so cancelling is
// clean; after it the switch only rolls forward.

// = MAX_PAGE_ENTRIES in lib/population-data-native.js:40 — one page is 500 changes, and "done
// copying" means at most one page left per domain.
const COPY_DONE_THRESHOLD = 500;
// A takeover is offered only after two owner-channel probes fail, 30 s apart.
const TAKEOVER_PROBE_GAP_MS = 30000;
// The card reads "Take over as coordinator" once the coordinator's row health has been
// non-reachable for 10 min (40 missed 15 s sweeps).
const TAKEOVER_HINT_AFTER_MS = 600000;

const KINDS = Object.freeze(['switch', 'takeover', 'initial', 'backup']);
const PHASES = Object.freeze(['preparing', 'copying', 'ready', 'fenced', 'done', 'cancelled']);

// The union transition table. Kind restrictions (a phase reachable only for some kinds) live
// in KIND_TRANSITIONS below; `canAdvance` applies both.
const SWITCH_TRANSITIONS = Object.freeze({
  preparing: Object.freeze(['copying', 'fenced', 'cancelled']), // 'fenced' only for kind takeover|initial
  copying: Object.freeze(['ready', 'cancelled', 'done']),       // 'done' only for kind backup
  ready: Object.freeze(['fenced', 'copying', 'cancelled']),
  fenced: Object.freeze(['done']),
  done: Object.freeze([]),
  cancelled: Object.freeze([]),
});

// The same table restricted to each kind's real path:
//   switch   = preparing→copying→ready→fenced→done   (+ cancelled out of preparing/copying/ready)
//   takeover = preparing→fenced→done
//   initial  = preparing→fenced→done
//   backup   = copying→done (a backup op is CREATED in phase 'copying')
const KIND_TRANSITIONS = Object.freeze({
  switch: Object.freeze({
    preparing: Object.freeze(['copying', 'cancelled']),
    copying: Object.freeze(['ready', 'cancelled']),
    ready: Object.freeze(['fenced', 'copying', 'cancelled']),
    fenced: Object.freeze(['done']),
    done: Object.freeze([]),
    cancelled: Object.freeze([]),
  }),
  takeover: Object.freeze({
    preparing: Object.freeze(['fenced']),
    copying: Object.freeze([]),
    ready: Object.freeze([]),
    fenced: Object.freeze(['done']),
    done: Object.freeze([]),
    cancelled: Object.freeze([]),
  }),
  initial: Object.freeze({
    preparing: Object.freeze(['fenced']),
    copying: Object.freeze([]),
    ready: Object.freeze([]),
    fenced: Object.freeze(['done']),
    done: Object.freeze([]),
    cancelled: Object.freeze([]),
  }),
  backup: Object.freeze({
    preparing: Object.freeze([]),
    copying: Object.freeze(['done']),
    ready: Object.freeze([]),
    fenced: Object.freeze([]),
    done: Object.freeze([]),
    cancelled: Object.freeze([]),
  }),
});

const KIND_PHASES = Object.freeze({
  switch: PHASES,
  takeover: Object.freeze(['preparing', 'fenced', 'done']),
  initial: Object.freeze(['preparing', 'fenced', 'done']),
  backup: Object.freeze(['copying', 'done']),
});

const RESPONSIBILITY_NAMES = Object.freeze(['memory-home', 'fleet-updates']);

// --- small normalizers ----------------------------------------------------------
// A sequence/clock value that is not a non-negative integer is treated as 0 — never NaN.
function countOf(value) {
  return Number.isInteger(value) && value >= 0 ? value : 0;
}

function membersOf(facts) {
  return facts && Array.isArray(facts.members) ? facts.members : [];
}

function memberOf(facts, instanceId) {
  return membersOf(facts).find((m) => m && m.instanceId === instanceId) || null;
}

/** A member's applied assignment revision; a missing/unreadable value counts as 0, never NaN. */
function heldRevisionOf(member) {
  if (!member) return 0;
  const raw = member.heldRevision;
  return raw === null || raw === undefined ? 0 : countOf(raw);
}

function reachableIn(facts, instanceId) {
  const member = memberOf(facts, instanceId);
  return Boolean(member && member.reachable === true);
}

/**
 * Fan-out order for one assignment: **the machine the assignment NAMES AS PRIMARY
 * (`coordinatorIds[0]`) goes first**, then the target, then the old primary, then the rest of the
 * list in list order, then every remaining member sorted by instanceId.
 *
 * This matters while a copy is being laid down (`copying`): the list is still `[old, target]`, so old
 * must apply `R+1` before the target does — otherwise the target speaks to old at a revision old does
 * not hold yet, which is exactly the proof the old primary uses to step down. A backup op's
 * copy list is `[priorIds[0], target]`, and the restored list in `cancelled` is `priorIds` (old
 * primary first), so both follow the same rule. When the assignment names the target as primary —
 * `fenced`/`done` (`[T, old]`), takeover/initial (`[T]`) — the target is first and the old primary
 * follows, which is the pre-existing order.
 *
 * The invariant this buys, checked after every applied action: no reachable member is ever
 * ahead of the reachable primary it names.
 */
function orderedMemberIds(op, facts, assignment) {
  const ids = [];
  const push = (id) => {
    if (typeof id === 'string' && id && !ids.includes(id)) ids.push(id);
  };
  const list = Array.isArray(assignment.coordinatorIds) ? assignment.coordinatorIds : [];
  push(list[0]); // the machine this assignment names as primary — it must hold the revision first
  push(op.targetId); // the machine the op is about — it never lags the list it is moving to
  push(op.oldPrimaryId); // the machine stepping down — it stops being primary in the same step
  for (const id of list) push(id); // the rest of the list, in list order
  const rest = membersOf(facts)
    .map((m) => (m ? m.instanceId : null))
    .filter((id) => typeof id === 'string')
    .sort();
  for (const id of rest) push(id);
  return ids;
}

/** `orderedMemberIds` for the assignment `which` ∈ 'copy'|'final'|'cancel'. */
function fanOutOrder(op, facts, which) {
  return orderedMemberIds(op, facts, assignmentFor(op, which));
}

/** The machines the op is DEFINED by: its target, and its old primary when it has one. */
function principalIdsOf(op) {
  const out = [];
  for (const id of [op && op.targetId, op && op.oldPrimaryId]) {
    if (typeof id === 'string' && id && !out.includes(id)) out.push(id);
  }
  return out;
}

/** `facts.owedMembers`: the ids a ROW recorded as its own switch's member set (see `owedMembersOf`). */
function owedIdsOf(facts) {
  const raw = facts ? facts.owedMembers : null;
  return Array.isArray(raw) ? raw.filter((id) => typeof id === 'string' && id) : [];
}

/**
 * Every member the
 * fan-out OWES, as member records — a member the op owes is never dropped from its own convergence
 * list merely because this tick's facts did not name it. Three sources, deduped by instanceId:
 *
 *   • `facts.members` — the members this tick gathered facts for (reachable and unreachable alike; an
 *     unreachable member's record is `heldRevision 0`, never an omission);
 *   • the op's own PRINCIPALS (`targetId`, `oldPrimaryId`) — the two machines the switch is OF, which
 *     a bare fact list can never be authoritative about;
 *   • `facts.owedMembers` — the member set the ROW itself recorded when the switch ran (the reconciler
 *     publishes it), so a member that has since fallen out of one box's pool file keeps being owed the
 *     final assignment instead of silently disappearing from the op.
 *
 * A machine with no facts record counts as `heldRevision 0` — never-applied — which is what makes it
 * PENDING rather than invisible. That omission is exactly what the investigation measured: a switch that reached
 * `done` with an empty `pendingMembers` while a member still held the old assignment.
 */
function owedMembersOf(op, facts) {
  const out = [];
  const seen = new Set();
  const push = (member) => {
    if (!member || typeof member !== 'object') return;
    const instanceId = member.instanceId;
    if (typeof instanceId !== 'string' || !instanceId || seen.has(instanceId)) return;
    seen.add(instanceId);
    out.push(member);
  };
  for (const member of membersOf(facts)) push(member);
  for (const id of [...principalIdsOf(op), ...owedIdsOf(facts)]) {
    if (seen.has(id)) continue;
    seen.add(id);
    out.push({
      instanceId: id,
      reachable: false,
      heldRevision: 0,
      appliedPrimary: null,
      responsibilities: {},
      rehome: null,
    });
  }
  return out;
}

/** First ordered member that is reachable and has not applied `revision` yet. */
function firstMemberNeeding(op, facts, revision, order) {
  for (const id of order) {
    const member = memberOf(facts, id);
    if (!member || member.reachable !== true) continue;
    if (heldRevisionOf(member) < revision) return id;
  }
  return null;
}

// --- actions --------------------------------------------------------------------

function wait(reason) {
  return { action: 'wait', reason };
}

function advance(toPhase) {
  return { action: 'advance', toPhase };
}

function claimTargetAction(op) {
  return { action: 'claimTarget', args: { targetId: op.targetId, switchId: op.switchId } };
}

function enableTargetHubAction(op) {
  return { action: 'enableTargetHub', args: { targetId: op.targetId } };
}

function applyAssignmentAction(op, instanceId, which) {
  return { action: 'applyAssignment', args: { instanceId, assignment: assignmentFor(op, which) } };
}

function fenceSourceAction(op, instanceId, newRevision) {
  return {
    action: 'fenceSource',
    args: { instanceId, switchId: op.switchId, targetId: op.targetId, newRevision },
  };
}

function rehomeAction(instanceId, homeInstanceId, revision, role) {
  return { action: 'rehome', args: { instanceId, homeInstanceId, revision, role } };
}

function moveResponsibilityAction(instanceId, name, assigneeInstanceId, assignmentRevision) {
  return {
    action: 'moveResponsibility',
    args: { instanceId, name, assigneeInstanceId, assignmentRevision },
  };
}

function releaseClaimAction(op) {
  return { action: 'releaseClaim', args: { targetId: op.targetId, switchId: op.switchId } };
}

// --- revisions and assignments ---------------------------------------------------

/**
 * R = op.baseRevision. `copy`/`final`/`cancel` are null where the kind never writes that step.
 * switch: copy R+1, final R+2, cancel R+2. takeover: copy null, final R+1, cancel R+1.
 * initial: copy null, final R+1 (= 1 when R = 0). backup: copy R+1 (also the final), cancel null.
 */
function revisionsOf(op) {
  const r = countOf(op.baseRevision);
  switch (op.kind) {
    case 'switch':
      return { copy: r + 1, final: r + 2, cancel: r + 2 };
    case 'takeover':
      return { copy: null, final: r + 1, cancel: r + 1 };
    case 'initial':
      return { copy: null, final: r + 1, cancel: null };
    case 'backup':
      return { copy: r + 1, final: r + 1, cancel: null };
    default:
      throw new TypeError(`revisionsOf: unknown kind '${op.kind}'`);
  }
}

/**
 * The assignment written for `which` ∈ 'copy'|'final'|'cancel'.
 * `authorityId === op.switchId` always: it is stable across retries, so the digest the store keys
 * its replay on is identical for every re-apply of the same step.
 * Throws TypeError for a combination that kind never writes (e.g. 'copy' on a takeover).
 */
function assignmentFor(op, which) {
  const rev = revisionsOf(op);
  const prior = Array.isArray(op.priorIds) ? op.priorIds.slice() : [];
  const out = {
    poolId: op.poolId,
    authorityId: op.switchId,
    revision: 0,
    coordinatorIds: [],
  };
  switch (op.kind) {
    case 'switch':
      if (which === 'copy') {
        out.revision = rev.copy;
        out.coordinatorIds = [op.oldPrimaryId, op.targetId];
        return out;
      }
      if (which === 'final') {
        out.revision = rev.final;
        out.coordinatorIds = [op.targetId, op.oldPrimaryId];
        return out;
      }
      if (which === 'cancel') {
        out.revision = rev.cancel;
        out.coordinatorIds = prior;
        return out;
      }
      break;
    case 'takeover':
    case 'initial':
      if (which === 'final') {
        out.revision = rev.final;
        out.coordinatorIds = [op.targetId];
        return out;
      }
      break;
    case 'backup':
      if (which === 'copy' || which === 'final') {
        out.revision = rev.final;
        out.coordinatorIds = [prior.length ? prior[0] : null, op.targetId];
        return out;
      }
      break;
    default:
      break;
  }
  throw new TypeError(`assignmentFor: '${which}' is not a valid step for kind '${op.kind}'`);
}

// --- the plan --------------------------------------------------------------------

/**
 * Exactly ONE next step. Rules are evaluated in the order written; the FIRST unmet rule
 * wins. Members that are unreachable are skipped (they become pending) except where noted.
 */
function planNextStep(op, facts) {
  if (!op || typeof op !== 'object') throw new TypeError('planNextStep: op is required');
  const table = KIND_TRANSITIONS[op.kind];
  if (!table) throw new TypeError(`planNextStep: unknown kind '${op.kind}'`);
  if (!KIND_PHASES[op.kind].includes(op.phase)) {
    throw new TypeError(`planNextStep: kind '${op.kind}' never enters phase '${op.phase}'`);
  }
  const f = facts || {};
  switch (op.phase) {
    case 'preparing':
      return planPreparing(op, f);
    case 'copying':
      return planCopying(op, f);
    case 'ready':
      return planReady(op, f);
    case 'fenced':
      return planFenced(op, f);
    case 'done':
      return planDone(op, f);
    default:
      return planCancelled(op, f);
  }
}

// preparing (switch|takeover|initial) — write the target claim, then ensure the target's hub
// role is enabled, then move on. No assignment is written here for a takeover/initial op.
function planPreparing(op, facts) {
  if (!reachableIn(facts, op.targetId)) return wait('target_unreachable');
  const claim = facts.targetClaim;
  if (!claim || claim.switchId !== op.switchId) return claimTargetAction(op);
  const role = facts.targetRole;
  if (!role || role.enabled !== true) return enableTargetHubAction(op);
  // A switch that finds the target already carrying a marker which names somebody
  // ELSE as home would inherit that foreign home the moment it became the primary — the copy revision
  // is where the target's own home claim is written, so it is written HERE: after the hub role is on
  // and before the copy starts. A marker that is absent (nothing has ever synced to this node) or
  // that already names the outgoing primary needs no repair. `rehome` is the only writer allowed to
  // replace a recorded home and it is monotone on `homeRevision`, so this step is idempotent.
  if (op.kind === 'switch') {
    const target = memberOf(facts, op.targetId);
    const marker = target ? target.rehome : null;
    if (marker && marker.homeInstanceId !== op.oldPrimaryId) {
      return rehomeAction(op.targetId, op.oldPrimaryId, revisionsOf(op).copy, 'member');
    }
  }
  return advance(op.kind === 'switch' ? 'copying' : 'fenced');
}

// The domains the PIVOT is gated on. MEMORY is the one the new coordinator must hold
// before the role moves, because a memory read has no fallback at all (lib/population-readthrough.js
// serves it from the coordinator's own brain), while a HISTORY read is owner-routed and falls back to a
// replica (lib/session-context-locator.js) — so history can be copied AFTER the switch. `history` stays
// a reported domain (progressOf, the wait reason, the view's `steps`) and is never gated on.
//
// `phoneAuth`
// joins them. The phone URL lands on the coordinator, so the coordinator must already hold the pool's
// phone sign-in (device-token hashes, passkey public keys, push subscriptions — lib/phone-auth-replica.js)
// or every paired phone is signed out the moment the name moves. Unlike the other two it is NOT a
// vector domain: its reading is a COUNT parity (`devices + credentials` on the old primary vs the
// target), published by the reconciler as `facts.phoneAuth`, and the copy itself is a STEP
// (`copyPhoneAuth`: export on the old primary, import on the target) rather than a push feed — which
// is why `planCopying` issues that step and `phoneAuthBehind` below is what holds `copying`/`ready`.
const GATING_DOMAINS = Object.freeze(['brain', 'conversation', 'phoneAuth']);
// The domain the new coordinator backfills from the old primary once it is the coordinator.
const BACKFILL_DOMAINS = Object.freeze(['history']);
// The domains a copy is measured in, in the deterministic order a wait reason names them.
const COPY_DOMAINS = Object.freeze([...GATING_DOMAINS, ...BACKFILL_DOMAINS]);

/** The domain a `vectors.<domain>` field name — or a bare domain — names, or null for anything else. */
function copyDomainOf(field) {
  if (typeof field !== 'string' || !field) return null;
  const name = field.startsWith('vectors.') ? field.slice('vectors.'.length) : field;
  return COPY_DOMAINS.includes(name) ? name : null;
}

/**
 * The vector domains the observed facts say could not be read, in `COPY_DOMAINS` order so the
 * wait reason is deterministic. The reconciler publishes them as `vectorsUnavailable` from the facts
 * route's own `unavailable: ['vectors.<domain>', …]`; `progress.unavailable` is accepted as well,
 * because the recorded progress is the other place the same fact travels. Both spellings of a field
 * name are honoured (`conversation` and `vectors.conversation`).
 */
function unavailableDomainsOf(facts) {
  const named = new Set();
  const collect = (values) => {
    if (!Array.isArray(values)) return;
    for (const value of values) {
      const domain = copyDomainOf(value);
      if (domain) named.add(domain);
    }
  };
  collect(facts && facts.vectorsUnavailable);
  collect(facts && facts.progress && facts.progress.unavailable);
  return COPY_DOMAINS.filter((domain) => named.has(domain));
}

/**
 * Why a `copying` op is not finished. An unreadable domain is UNKNOWN — never silently "still
 * copying" and never done — so it is NAMED, and the owner can see which source is unreadable instead
 * of watching a copy that never moves. Anything else with more than one page left is plain 'copying'.
 */
function copyWaitReason(facts) {
  const unavailable = unavailableDomainsOf(facts);
  return unavailable.length ? `vectors_unavailable:${unavailable[0]}` : 'copying';
}

/**
 * True when the progress snapshot is missing, a GATING domain is UNREADABLE (unknown is never
 * done), or any gating domain still has more than one page left.
 *
 * `history` is deliberately NOT consulted. It is a BACKFILL domain — reported, copied, and
 * never a reason to hold the role back — so this is what lets the switch reach `ready`, `fenced` and
 * `done` while the backfill is still running.
 */
function copyStillRunningFacts(facts) {
  const progress = facts.progress;
  if (!progress) return true;
  if (unavailableDomainsOf(facts).some((domain) => GATING_DOMAINS.includes(domain))) return true;
  // `phoneAuth` is a GATING domain whose reading is a count parity, not a per-origin
  // watermark, so it is judged by its own fact rather than by `progress.domains[]` — the loop below
  // simply has no entry for it. `phoneAuthBehind` is therefore the gate, and it is also what
  // `planCopying` turns into the `copyPhoneAuth` step.
  if (phoneAuthBehind(facts)) return true;
  const domains = progress.domains || progress;
  for (const name of GATING_DOMAINS) {
    const entry = domains ? domains[name] : null;
    if (entry === null || entry === undefined) continue;
    const remaining = typeof entry === 'number' ? entry : entry.remaining;
    if (typeof remaining === 'number' && Number.isFinite(remaining) && remaining > COPY_DONE_THRESHOLD) {
      return true;
    }
  }
  return false;
}

/**
 * Is the target still SHORT of the old primary's phone-auth rows?
 *
 * The reconciler publishes the parity reading as `facts.phoneAuth = { remaining, unavailable }`, where
 * `remaining = max(0, sourceCount − targetCount)` over the counts lib/phone-auth-replica.js reports
 * (non-revoked device rows + credential rows). Two behaviours are deliberate:
 *
 *   • An ABSENT reading is not a gate. A facts answer from a CTM that publishes no `phoneAuth` at all
 *     (`undefined`) simply has nothing to judge by, so the switch behaves exactly as it did before this
 *     domain existed — the field is ADDITIVE, the same way `shippable.brain` is.
 *   • An UNREADABLE reading (`unavailable: true`) IS a gate. The same rule holds here too: unknown is
 *     never done, so a parity nobody could read holds the pivot rather than waving it through.
 */
function phoneAuthBehind(facts) {
  const phoneAuth = facts ? facts.phoneAuth : null;
  if (!phoneAuth || typeof phoneAuth !== 'object' || Array.isArray(phoneAuth)) return false;
  if (phoneAuth.unavailable === true) return true;
  const remaining = phoneAuth.remaining;
  return typeof remaining === 'number' && Number.isFinite(remaining) && remaining > 0;
}

/**
 * The CLOSED "could not be read" shape — never a fabricated 0, which would read as "no
 * phone sign-in". `phoneAuthBehind` reads it as a gate, so it is spelled here, next to the gate.
 */
function unreadablePhoneAuth() {
  return { count: null, unavailable: true };
}

/**
 * `phoneAuthFacts(readCount)` — the PARITY FACT one machine publishes about itself, or
 * the CLOSED unreadable shape. lib/api/coordinator-switch.js puts the answer on its facts route as
 * `facts.phoneAuth` and `phoneAuthBehind` above gates `copying`/`ready` on it.
 *
 * It takes the reader as an ARGUMENT rather than reaching for db.js: this module is the planner and
 * must stay import-free, exactly like the reconciler taking its port by injection. It never throws —
 * the facts route answers 200 with every other source even when one is down — so a missing reader, a
 * non-finite/negative answer and a throwing reader all publish the unreadable shape, which
 * `phoneAuthBehind` reads as "unknown, so never done".
 *
 * WHY IT LIVES HERE (and not in lib/phone-auth-replica.js, which owns the count it wraps): requiring
 * that module from the facts route dragged the whole phone-auth replica — and the two mobile stores it
 * requires — into packages/ctm/db.js's forward closure (tools/test-reach-lint.js
 * `dbForwardClosure`, the ratchet). This function is pure and this module imports nothing, so
 * the ratchet is satisfied without paying for a dependency the planner never uses.
 */
function phoneAuthFacts(readCount) {
  try {
    const count = typeof readCount === 'function' ? readCount() : null;
    return typeof count === 'number' && Number.isFinite(count) && count >= 0
      ? { count: Math.floor(count) }
      : unreadablePhoneAuth();
  } catch (error) {
    console.error('[coordinator-switch] facts phoneAuth:', (error && error.message) || String(error));
    return unreadablePhoneAuth();
  }
}

/** The copy step — export on the old primary, import on the target (the reconciler's I/O). */
function copyPhoneAuthAction(op) {
  return {
    action: 'copyPhoneAuth',
    args: { instanceId: op.targetId, fromInstanceId: op.oldPrimaryId || null },
  };
}

/** True when some reachable member other than the target has not been admitted there yet. */
function anyMemberNotAdmitted(op, facts) {
  const admitted = new Set(Array.isArray(facts.admittedOnTarget) ? facts.admittedOnTarget : []);
  for (const member of membersOf(facts)) {
    if (!member || member.instanceId === op.targetId) continue;
    if (member.reachable !== true) continue;
    if (!admitted.has(member.instanceId)) return true;
  }
  return false;
}

/**
 * The OLD primary must have the target in its own `admittedPeerIds`. That is the direction the
 * push feed reads — lib/population-data-native.js:115 `isPrimary && standby && admitted(standby)`, and
 * the history fanout in lib/population-runtime.js — and it is the opposite of `anyMemberNotAdmitted`,
 * which is about the TARGET admitting the other members and keeps its own job at `ready → fenced`.
 * A missing or unreadable list is NOT an admission: like every other unreported fact it reads as
 * empty, so the copy waits instead of advertising movement the feed cannot make.
 */
function targetAdmittedOnOld(op, facts) {
  const admitted = new Set(Array.isArray(facts.admittedOnOld) ? facts.admittedOnOld : []);
  return admitted.has(op.targetId);
}

/**
 * The push feed's precondition on the TARGET itself — its own `memory-home` row must name the
 * OLD PRIMARY, or the receiving half refuses every row (`memory_home_required`,
 * lib/population-data-policy.js:250-255,457-460). The repair is the existing `moveResponsibility`
 * action at the COPY revision, and it is issued only once the target already holds that revision: the
 * store authorises a move against the assignment the machine actually holds
 * (lib/storage/hub-role-store.js#responsibilityMove — assignee === `coordinatorIds[0]`,
 * `heldRevision >= assignmentRevision`), so an earlier move would be a refused step, not a shortcut.
 * The pivot's own move of both responsibilities onto the target (`planFenced`) is unchanged.
 */
function targetMemoryHomeMove(op, facts, copy) {
  const target = memberOf(facts, op.targetId);
  if (!target || heldRevisionOf(target) < copy) return null;
  if ((target.responsibilities || {})['memory-home'] === op.oldPrimaryId) return null;
  return moveResponsibilityAction(op.targetId, 'memory-home', op.oldPrimaryId, copy);
}

// copying (switch|backup) — lay the copy assignment on every member, then check the copy is
// effectively done (≤ 1 page per domain) and that the members have reached the target.
//
// The copy phase IS the existing push feed (lib/population-data.js, lib/population-history.js
// from the old primary), and the rehearsal proved the switch does not establish that feed's
// preconditions by itself. So for a `switch` two checks come FIRST, right after reachability: the
// target's own memory-home must name the old primary, and the old primary must admit the
// target. Both are preconditions OF the feed, so neither waits for the copy to be laid.
function planCopying(op, facts) {
  if (!reachableIn(facts, op.targetId)) return wait('target_unreachable');
  if (op.kind === 'switch' && op.oldPrimaryId && !reachableIn(facts, op.oldPrimaryId)) {
    return wait('old_unreachable');
  }
  const copy = revisionsOf(op).copy;
  // Old primary (or, for a backup op, the unchanged primary priorIds[0]) first: see fanOutOrder.
  const order = fanOutOrder(op, facts, 'copy');
  const needing = firstMemberNeeding(op, facts, copy, order);
  if (needing) return applyAssignmentAction(op, needing, 'copy');
  if (op.kind === 'backup') return advance('done');
  // Run only AFTER the copy assignment reached every reachable member: the target is
  // admitted on the old primary only once it holds the copy revision (its interest round names the old
  // primary then), and the memory-home move is authorised only at that revision. Checked before the
  // fan-out, the admission wait would block the very step that enables the admission.
  if (op.kind === 'switch') {
    const homeMove = targetMemoryHomeMove(op, facts, copy);
    if (homeMove) return homeMove;
    if (!targetAdmittedOnOld(op, facts)) return wait('target_not_admitted_on_old');
  }
  // Phone auth is a GATING domain, and its copy is an explicit STEP rather than a push
  // feed, so the step is issued HERE — one per tick, idempotent on retry (the import is a union) —
  // and `copyStillRunningFacts` below holds the phase until the parity reading says the target caught
  // up. A failed step simply re-issues next tick. `backup` never reaches this line (it advances to
  // `done` above): only a `switch` moves the coordinator, and only a `switch` needs the copy.
  if (phoneAuthBehind(facts)) return copyPhoneAuthAction(op);
  if (copyStillRunningFacts(facts)) return wait(copyWaitReason(facts));
  if (anyMemberNotAdmitted(op, facts)) return wait('members_reaching_target');
  return advance('ready');
}

// ready (switch only) — one tick of hysteresis. ready never waits: anything
// that is not all-clear rolls back to copying, which then re-derives the precise wait reason.
function planReady(op, facts) {
  if (!reachableIn(facts, op.targetId)) return advance('copying');
  if (op.oldPrimaryId && !reachableIn(facts, op.oldPrimaryId)) return advance('copying');
  // A phone-auth parity that has fallen behind again rolls back to `copying`, which
  // re-derives the `copyPhoneAuth` step. ready never waits, so a parity read that arrives a tick late
  // costs one hysteresis tick rather than a fence the target cannot serve.
  if (phoneAuthBehind(facts)) return advance('copying');
  if (copyStillRunningFacts(facts)) return advance('copying');
  if (anyMemberNotAdmitted(op, facts)) return advance('copying');
  return advance('fenced');
}

function rehomeIs(member, role, homeInstanceId, revision) {
  const marker = member ? member.rehome : null;
  return Boolean(marker)
    && marker.role === role
    && marker.homeInstanceId === homeInstanceId
    && typeof marker.homeRevision === 'number'
    && marker.homeRevision >= revision;
}

/** The first reachable, already-converged member whose responsibilities do not name T. */
function firstResponsibilityMove(op, facts, targetId, revision, order) {
  for (const id of order) {
    const member = memberOf(facts, id);
    if (!member || member.reachable !== true) continue;
    if (heldRevisionOf(member) < revision) continue;
    const responsibilities = member.responsibilities || {};
    for (const name of RESPONSIBILITY_NAMES) {
      if (responsibilities[name] !== targetId) {
        return moveResponsibilityAction(id, name, targetId, revision);
      }
    }
  }
  return null;
}

/** The first reachable member other than T whose marker is not "member of T @ ≥ revision". */
function firstMemberRehome(op, facts, targetId, revision, order) {
  for (const id of order) {
    if (id === targetId) continue;
    const member = memberOf(facts, id);
    if (!member || member.reachable !== true) continue;
    if (!rehomeIs(member, 'member', targetId, revision)) {
      return rehomeAction(id, targetId, revision, 'member');
    }
  }
  return null;
}

// fenced (switch|takeover|initial) — the pivot is behind us: fence the old primary, wait for
// the target's vector to cover it, rehome old → member then target → home (never two homes),
// apply the final assignment, move the two responsibilities, rehome the rest, then finish.
function planFenced(op, facts) {
  const target = op.targetId;
  const old = op.oldPrimaryId;
  const F = revisionsOf(op).final;
  if (!reachableIn(facts, target)) return wait('target_unreachable');
  if (op.kind === 'switch') {
    if (!reachableIn(facts, old)) return wait('old_unreachable');
    // The source fence and the drain wait are moot once the old primary already HOLDS the final
    // revision, so both are evaluated only while it does not.
    //
    // Why: the old primary's own `source` row (like the target's `claim` row) is closed by
    // `closeSwitchRows` the moment it applies the assignment the switch was moving to —
    // lib/storage/coordinator-switch-store.js:348-361, run inside the HOST's `populationSet`. So from
    // that moment its facts publish `sourceFence: null`, and re-checking the gate would re-issue
    // `fenceSource` to a machine that is no longer primary, which refuses `switch_not_primary` — for
    // ever, blocking the fan-out, the responsibility moves and `done` behind it (a past
    // deadlock). The gate is already proven by then: this final fan-out only reaches the old primary
    // AFTER the fence matched, coverage held, and the old primary was rehomed to member (the check
    // below, which stays unconditional). Rows it writes later reach the target the ordinary way, as an
    // ordinary member's own upload — see the `coverageOf` comment in lib/coordinator-switch-reconciler.js.
    if (heldRevisionOf(memberOf(facts, old)) < F) {
      const fence = facts.sourceFence;
      if (!fence || fence.switchId !== op.switchId) return fenceSourceAction(op, old, F);
      const coverage = facts.coverage;
      if (!coverage || coverage.covered !== true) return wait('draining');
    }
    if (!rehomeIs(memberOf(facts, old), 'member', target, F)) {
      return rehomeAction(old, target, F, 'member');
    }
  }
  if (!rehomeIs(memberOf(facts, target), 'home', target, F)) {
    return rehomeAction(target, target, F, 'home');
  }
  const order = fanOutOrder(op, facts, 'final');
  const needing = firstMemberNeeding(op, facts, F, order);
  if (needing) return applyAssignmentAction(op, needing, 'final');
  const move = firstResponsibilityMove(op, facts, target, F, order);
  if (move) return move;
  const rehome = firstMemberRehome(op, facts, target, F, order);
  if (rehome) return rehome;
  // T (and, for a switch, O) hold F with both responsibilities and their home markers.
  // The rules above are exhaustive for reachable members, so this is only a safety net.
  const settled = (id) => {
    const member = memberOf(facts, id);
    return heldRevisionOf(member) >= F
      && (member.responsibilities || {})['memory-home'] === target
      && (member.responsibilities || {})['fleet-updates'] === target
      && rehomeIs(member, id === target ? 'home' : 'member', target, F);
  };
  if (settled(target) && (op.kind !== 'switch' || settled(old))) return advance('done');
  return wait('complete');
}

// done — terminal; keep converging members that were asleep (pendingMembers → []).
//
// A `backup` op only changes which machine is the *backup slot* of the pool: the primary stays
// `priorIds[0]`, so the responsibility move and rehome (both of which hand the home to the
// target) do not belong to it at all. For `backup` the done phase converges the assignment — the
// backup list `[priorIds[0], target] @ R+1`, fanned out primary-first — and nothing else:
// memory-home / fleet-updates stay on the primary and no machine's Memda marker is touched.
function planDone(op, facts) {
  const target = op.targetId;
  const F = revisionsOf(op).final;
  const order = fanOutOrder(op, facts, 'final');
  const needing = firstMemberNeeding(op, facts, F, order);
  if (needing) return applyAssignmentAction(op, needing, 'final');
  if (op.kind === 'backup') return wait('complete');
  const move = firstResponsibilityMove(op, facts, target, F, order);
  if (move) return move;
  const rehome = firstMemberRehome(op, facts, target, F, order);
  if (rehome) return rehome;
  return wait('complete');
}

// cancelled (switch only; the API is what moves an op to cancelled) — put every member that had
// received the copy assignment back on the prior list at R+2, then release the target's claim.
function planCancelled(op, facts) {
  const R = countOf(op.baseRevision);
  const cancel = revisionsOf(op).cancel;
  // The restored list names the old primary (priorIds[0]) as primary, so it is rolled back first.
  const order = fanOutOrder(op, facts, 'cancel');
  for (const id of order) {
    const member = memberOf(facts, id);
    if (!member || member.reachable !== true) continue;
    const applied = heldRevisionOf(member);
    if (applied > R && applied < cancel) return applyAssignmentAction(op, id, 'cancel');
  }
  const claim = facts.targetClaim;
  if (claim && claim.switchId === op.switchId && reachableIn(facts, op.targetId)) {
    return releaseClaimAction(op);
  }
  return wait('complete');
}

// --- cancel / transitions ---------------------------------------------------------

/** Cancelling is clean only before the pivot. Anything at or past `fenced` rolls forward. */
function cancelCheck(op) {
  const phase = op ? op.phase : null;
  if (phase === 'fenced' || phase === 'done') return { allowed: false, code: 'switch_past_pivot' };
  if (phase === 'cancelled') return { allowed: false, code: 'switch_terminal' };
  if (!op || op.kind !== 'switch') return { allowed: false, code: 'switch_not_cancellable' };
  if (phase === 'preparing' || phase === 'copying' || phase === 'ready') return { allowed: true };
  return { allowed: false, code: 'switch_not_cancellable' };
}

/** True when the kind's own path allows `op.phase → toPhase` (SWITCH_TRANSITIONS + kind rules). */
function canAdvance(op, toPhase) {
  if (!op || typeof op !== 'object') return false;
  const table = KIND_TRANSITIONS[op.kind];
  if (!table) return false;
  const allowed = table[op.phase];
  return Array.isArray(allowed) && allowed.includes(toPhase);
}

// --- progress and ETA -------------------------------------------------------------

function sumDomain(primaryVectors, targetVectors, name) {
  const primary = (primaryVectors && primaryVectors[name]) || {};
  const target = (targetVectors && targetVectors[name]) || {};
  let remaining = 0;
  for (const origin of Object.keys(primary)) {
    remaining += Math.max(0, countOf(primary[origin]) - countOf(target[origin]));
  }
  return remaining;
}

/**
 * Changes left per domain. `remaining_d = Σ_o max(0, primary[o] − (target[o] ?? 0))`;
 * history is `max(0, journalLast − (replicaThrough ?? 0))`, or null when `journalLast` is null
 * (nothing to copy). `total` sums the non-null domains. Never NaN.
 */
function progressOf(primaryVectors, targetVectors, historySeqs) {
  const journalLast = historySeqs ? historySeqs.journalLast : null;
  const historyRemaining = journalLast === null || journalLast === undefined
    ? null
    : Math.max(0, countOf(journalLast) - countOf(historySeqs.replicaThrough));
  const domains = {
    brain: { remaining: sumDomain(primaryVectors, targetVectors, 'brain') },
    conversation: { remaining: sumDomain(primaryVectors, targetVectors, 'conversation') },
    history: { remaining: historyRemaining },
  };
  const total = domains.brain.remaining
    + domains.conversation.remaining
    + (historyRemaining === null ? 0 : historyRemaining);
  return { domains, total };
}

// The samples a row keeps — one per reconcile tick, 12 × 15 s ≈ 3 min of history — and the
// span the rate is measured over. Below that span the view says "estimating…" (gh-ost: no ETA before
// there is enough signal); a two-point derivative is far too noisy to trust.
const SAMPLE_LIMIT = 12;
const ETA_MIN_SPAN_MS = 60000;
// A gating copy that has not come down for this long is STALLED, and says since when.
const STALL_MS = 120000;

/**
 * One sample's reading for `field`, or null. A sample recorded before `gatingTotal` existed falls back
 * to `total` (its only reading then); every other missing/garbage value is UNKNOWN, never 0.
 */
function sampleValueOf(sample, field) {
  if (!sample || typeof sample !== 'object') return null;
  const raw = sample[field] === undefined && field === 'gatingTotal' ? sample.total : sample[field];
  return typeof raw === 'number' && Number.isFinite(raw) && raw >= 0 ? raw : null;
}

/** The samples that carry a usable reading for `field`, in the order given — a bad sample is DROPPED. */
function readableSamplesOf(samples, field) {
  return (Array.isArray(samples) ? samples : [])
    .map((sample) => {
      const value = sampleValueOf(sample, field);
      const at = sample && typeof sample.at === 'number' && Number.isFinite(sample.at) ? sample.at : null;
      return value === null || at === null ? null : { at, value };
    })
    .filter(Boolean);
}

/**
 * The ETA from a WINDOW of samples (`{at, total, gatingTotal, history}`, newest last),
 * never from the last two points (a two-point derivative swings wildly).
 *
 * The rate is measured between the NEWEST sample and the most recent sample that is still at least
 * `minSpanMs` behind it, so the reading is always the freshest window that spans the floor:
 *   rate = (older.value − newest.value) / (newest.at − older.at);   msRemaining = newest.value / rate.
 * (A 12-sample, ~3 min window therefore reports the last ~60 s of movement, not all three minutes.)
 * `null` with fewer than two usable readings, or with a window that is not moving DOWN — a stall is
 * `stallOf`'s answer, never a countdown. `{estimating:true}` while the samples span less than
 * `minSpanMs`. `minSpanMs: 0` reproduces the two-point derivative the legacy `eta` field and the
 * pinned view contract are both written against.
 */
function etaOf(samples, { minSpanMs = ETA_MIN_SPAN_MS, field = 'gatingTotal' } = {}) {
  const usable = readableSamplesOf(samples, field);
  if (usable.length < 2) return null;
  const newest = usable[usable.length - 1];
  const oldest = usable[0];
  const window = newest.at - oldest.at;
  if (!(window > 0)) return null;
  if (!(oldest.value > newest.value)) return null;
  if (window < minSpanMs) return { estimating: true };
  let older = null;
  for (let index = usable.length - 2; index >= 0; index -= 1) {
    if (newest.at - usable[index].at >= minSpanMs) { older = usable[index]; break; }
  }
  if (!older) return { estimating: true };
  const rate = (older.value - newest.value) / (newest.at - older.at);
  if (!(rate > 0)) return null;
  return newest.value <= 0 ? { msRemaining: 0 } : { msRemaining: newest.value / rate };
}

/**
 * When a copy STOPPED moving. `stalledSinceMs` is the instant the plateau began — the
 * newest sample after which the reading never came down again — and it is reported only while there is
 * still something to copy (a drained switch is finished, not stalled) and only once the plateau has
 * lasted at least `stallMs`. `null` on too little signal, or while the copy is still coming down.
 */
function stallOf(samples, now, { stallMs = STALL_MS, field = 'gatingTotal' } = {}) {
  const usable = readableSamplesOf(samples, field);
  if (usable.length < 2) return null;
  const newest = usable[usable.length - 1];
  if (!(newest.value > 0)) return null;
  let since = usable[0].at;
  for (let index = 1; index < usable.length; index += 1) {
    if (usable[index].value < usable[index - 1].value) since = usable[index].at;
  }
  const at = typeof now === 'number' && Number.isFinite(now) ? now : newest.at;
  return at - since >= stallMs ? { stalledSinceMs: since } : null;
}

/**
 * The four steps the view reports, in the order the owner reads them — a PURE
 * projection of the row's phase and the copy's own per-domain counts, with no rule of its own:
 *   1 memory   the brain copy (gating)
 *   2 sessions the conversation copy (gating)
 *   3 switch   the pivot itself
 *   4 history  the backfill — `pending` until the pivot, `background` while it catches up
 * State vocabulary: done | active | waiting | pending | background. `remaining` is the domain's own
 * count, or null when the reading was unavailable — never a fabricated 0.
 */
function stepsOf(op, progress) {
  const phase = String((op && op.phase) || '');
  const domains = (progress && (progress.domains || progress)) || {};
  const remainingOf = (name) => {
    const entry = domains[name];
    if (typeof entry === 'number') return entry;
    return entry && typeof entry.remaining === 'number' ? entry.remaining : null;
  };
  const brain = remainingOf('brain');
  const conversation = remainingOf('conversation');
  const history = remainingOf('history');
  const past = phase === 'fenced' || phase === 'done';
  const copying = phase === 'copying' || phase === 'ready';
  const copyState = (remaining) => {
    if (past || remaining === 0) return 'done';
    if (!copying) return 'pending';
    return remaining === null ? 'waiting' : 'active';
  };
  return [
    { id: 'memory', state: copyState(brain), remaining: brain },
    { id: 'sessions', state: copyState(conversation), remaining: conversation },
    { id: 'switch', state: past ? 'done' : (phase === 'ready' ? 'active' : (copying ? 'waiting' : 'pending')) },
    { id: 'history', state: history === 0 ? 'done' : (past ? 'background' : 'pending'), remaining: history },
  ];
}

/**
 * Members that still owe the final convergence, sorted by instanceId. For the phases where
 * the fan-out is being applied (`fenced`, `done`) a member is pending when its applied revision is
 * below the final revision, either responsibility does not name the target, or its home marker is
 * not the target's; in the earlier phases only the applied revision is considered.
 *
 * A `backup` op is the exception: it never moves a responsibility or a home marker (the primary
 * stays `priorIds[0]`), so for it only the applied-revision clause can ever make a member pending.
 *
 * The list is computed over `owedMembersOf(op, facts)` — the members this tick answered
 * for UNION the op's own principals and the row's recorded member set — so a member the switch owes
 * that did not answer at all counts as `heldRevision 0` and stays pending. Nobody disappears.
 */
function pendingMembersOf(op, facts) {
  const target = op.targetId;
  const F = revisionsOf(op).final;
  const checkConvergence = op.kind !== 'backup' && (op.phase === 'fenced' || op.phase === 'done');
  const pending = [];
  for (const member of owedMembersOf(op, facts)) {
    if (!member || typeof member.instanceId !== 'string') continue;
    let owes = heldRevisionOf(member) < F;
    if (!owes && checkConvergence) {
      const responsibilities = member.responsibilities || {};
      owes = RESPONSIBILITY_NAMES.some((name) => responsibilities[name] !== target)
        || !rehomeIs(member, member.instanceId === target ? 'home' : 'member', target, F);
    }
    if (owes) pending.push(member.instanceId);
  }
  return pending.sort();
}

/**
 * The pending members that did NOT answer this tick — unreachable over the owner channel,
 * or never dialled at all. This is the set the reconciler names in the row's `lastProblem` (code
 * `machine_unreachable`), so a finished op can never look healthy while it still owes a machine: the
 * pending list says WHICH member, and the problem record says WHY. A member that answered and has
 * merely fallen behind is pending but NOT unreached — it is being worked on, not missing.
 */
function unreachedMembersOf(op, facts) {
  return pendingMembersOf(op, facts).filter((id) => !reachableIn(facts, id));
}

module.exports = {
  COPY_DONE_THRESHOLD,
  TAKEOVER_PROBE_GAP_MS,
  TAKEOVER_HINT_AFTER_MS,
  GATING_DOMAINS,
  BACKFILL_DOMAINS,
  SAMPLE_LIMIT,
  ETA_MIN_SPAN_MS,
  STALL_MS,
  KINDS,
  PHASES,
  SWITCH_TRANSITIONS,
  KIND_TRANSITIONS,
  revisionsOf,
  assignmentFor,
  planNextStep,
  cancelCheck,
  canAdvance,
  progressOf,
  etaOf,
  stallOf,
  stepsOf,
  pendingMembersOf,
  // The pending members that produced no answer at all — the set the reconciler names in
  // the row's `lastProblem` (`machine_unreachable`). Exported so the gate test asserts on the rule
  // itself, not only through a tick.
  unreachedMembersOf,
  // The phone-auth parity gate and the step it produces, exported so the gate test can
  // assert on them directly rather than only through a planNextStep fixture. `phoneAuthFacts` /
  // `unreadablePhoneAuth` are the reading's own normalizer, published here (and re-exported by
  // lib/phone-auth-replica.js) so the facts route needs no phone-auth dependency at all.
  phoneAuthBehind,
  copyPhoneAuthAction,
  unreadablePhoneAuth,
  phoneAuthFacts,
};
