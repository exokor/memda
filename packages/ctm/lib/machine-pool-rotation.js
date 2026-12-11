'use strict';

// The rotation WINDOW, as
// pure functions over lib/machine-pool.js's state object.
//
// WHY IT IS ITS OWN FILE. The pool core owns the file, the I/O and the secret; this module owns only
// the arithmetic of "who are we waiting for, and until when". It lives beside the
// core (like lib/machine-registry-rotation.js beside lib/machine-registry.js) because the core's factory
// had no room left for it under tools/function-size-lint.js's budget: the function-size metric counts a
// factory's own lines, so a behaviour-preserving move of this logic out of `createMachinePool` is what
// brings it back under 200 own-lines. Behaviour is identical, module by module — every function here is
// a verbatim lift of the same-named helper the core used to hold, and the core now calls it directly.
//
// LEAF, like the core: node built-ins are not even needed, so this file requires nothing at all. That
// matters — lib/auth-context.js (which calls the core's noteAck on the synchronous inbound auth path) is
// on lib/**'s critical path, and dependency-lint's cycle ceiling there is 0.
//
// THE TWO WINDOWS. The old design dropped the old secret after a flat ten minutes, which stranded a laptop that was
// asleep when a machine was removed: it woke up holding a secret nobody accepted and had to be re-paired
// by hand. The window is now ACKNOWLEDGEMENT-driven instead — every member present at the rotation
// is a WAITER (`normalizeAcks`/`waitingIds`) until it proves it holds the new secret, capped at
// `ROTATION_MAX_WINDOW_MS` so a departed member cannot hold the pool open forever. `windowMs` keeps
// the ten minutes for the two cases where there is nobody to wait for, and for the whole flag-off
// world. Reading the pool FILE, and every write to it, stays in lib/machine-pool.js.

// A rotation keeps the OLD secret accepted inbound for ten minutes. This exact value is kept
// as the window whenever there is nobody to wait for, and as the whole window when CTM_POOL_EASY is off.
const ROTATION_GRACE_MS = 600_000;
// The ceiling on the wait-for-members window — seven days. It bounds the live-forever risk
// of an acknowledgement-based window: a member that is gone for good is waited for at most this long,
// and the pool reports `rotation_window_expired` when the wait runs out (lib/pool-status.js).
const ROTATION_MAX_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;

/** A generation is a positive integer; anything else reads as "this machine never rotated" (0). */
function generationOf(value) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
}

/** `{[instanceId]: generation}` — a non-object reads as "nobody has acked yet". */
function normalizeAcks(value) {
  const out = {};
  if (!value || typeof value !== 'object' || Array.isArray(value)) return out;
  for (const [id, generation] of Object.entries(value)) {
    const key = String(id == null ? '' : id).trim();
    if (key) out[key] = generationOf(generation);
  }
  return out;
}

/** The rotation window's end (ms epoch), or 0 when no previous secret is held. */
function windowEnd(state) {
  if (!state || !state.previous) return 0;
  return Number(state.previousValidUntil) || Number(state.previous.until) || 0;
}

/**
 * The members present at the last rotation that have NOT yet proved they hold the CURRENT
 * secret. A machine that joined after the rotation is not in the map at all — it is not waited for,
 * which is what keeps a rotation from being reopened by every new pairing.
 */
function waitingIds(state) {
  const generation = generationOf(state && state.secretGeneration);
  if (!generation) return [];
  const acks = normalizeAcks(state && state.ackedGeneration);
  return Object.keys(acks).filter((id) => acks[id] < generation).sort();
}

/**
 * The window's length. The long window exists to WAIT FOR MEMBERS, so it is used only when
 * there is at least one waiter; with none (a pool of one removing its only member, the removed machine
 * being exactly the one that must not keep a usable secret) the ten minutes still apply. Flag off: the
 * window, unconditionally.
 */
function windowMs(waiters, easy) {
  if (!easy) return ROTATION_GRACE_MS;
  return waiters > 0 ? ROTATION_MAX_WINDOW_MS : ROTATION_GRACE_MS;
}

/**
 * Inbound predicate: may the PREVIOUS secret still be accepted at all? Time is the outer
 * bound; the inner one is the wait — a rotation that is WAITING is over the moment nobody is left to
 * wait for (the core drops `previous` in `ackState` then, and this re-check keeps a state written by
 * hand, or by an older build, honest). A rotation with no waiter recorded is purely time-based.
 * The TOKEN comparison stays in the core, next to the constant-time comparator it owns.
 */
function verifyPrevious(state, { now, easy } = {}) {
  if (!state || !state.previous) return false;
  if (!(now < windowEnd(state))) return false;
  if (easy && Object.keys(normalizeAcks(state.ackedGeneration)).length > 0 && waitingIds(state).length === 0) return false;
  return true;
}

/**
 * "this is the secret you kept for me" — the PREVIOUS secret, inside its window. The
 * window here is the TIME one only: GET /api/pool/rotation exists so a member that missed the push can
 * catch up, and a member that has not acked is exactly the caller we want to answer.
 */
function previousInWindow(state, { now } = {}) {
  if (!state || !state.previous) return false;
  return now < windowEnd(state);
}

function normalizeRoster(value) {
  const roster = value && typeof value === 'object' ? value : {};
  return {
    revision: Number(roster.revision) || 0,
    updatedAt: Number(roster.updatedAt) || 0,
    by: String(roster.by || ''),
  };
}

/**
 * The persisted membership set — the instanceIds of the OTHER machines in this pool. It is what
 * makes the outbound credential a PER-TARGET decision: an env-token box that never joined must be
 * dialled with the env bearer, not the pool secret it has never seen. Empty/duplicate entries are
 * dropped; a non-array reads as "no members".
 */
function normalizeMembers(value) {
  if (!Array.isArray(value)) return [];
  return [...new Set(value.map((id) => String(id == null ? '' : id).trim()).filter(Boolean))];
}

/**
 * The state after a rotation — `token` becomes current and the OLD secret becomes
 * `previous`, accepted for as long as the members present at THIS rotation have not proved they hold the
 * new one (capped at ROTATION_MAX_WINDOW_MS), or for the ten minutes when there is nobody to wait for.
 * Every member present is a waiter until lib/auth-context.js records its ack; a machine paired AFTER this
 * point is absent from the map and is not waited for.
 */
function rotateState(state, { token, now, easy } = {}) {
  const old = state && state.token;
  const present = normalizeMembers(state && state.members);
  const ackedGeneration = {};
  if (easy) {
    for (const id of present) {
      ackedGeneration[id] = generationOf(state && state.ackedGeneration && state.ackedGeneration[id]);
    }
  }
  const until = old ? now + windowMs(present.length, easy) : 0;
  return {
    version: 1,
    token,
    previous: old ? { token: old, until } : null,
    previousValidUntil: old ? until : 0,
    secretGeneration: generationOf(state && state.secretGeneration) + 1,
    ackedGeneration,
    roster: normalizeRoster(state && state.roster),
    members: present,
  };
}

/**
 * Receiver side: the sender's new token becomes current; the old one gets the grace so an in-flight
 * push still lands. This side stays on the ten-minute window on purpose: the receiver is not the rotator,
 * so it has no members of its own to wait for — the wait belongs to the machine that performed the
 * rotation, and the receiver learns the outcome through the same push.
 */
function acceptState(state, { token, now, generation } = {}) {
  const old = state && state.token;
  const until = old ? now + ROTATION_GRACE_MS : 0;
  return {
    version: 1,
    token,
    previous: old ? { token: old, until } : null,
    previousValidUntil: old ? until : 0,
    secretGeneration: generationOf(generation) || generationOf(state && state.secretGeneration) + 1,
    ackedGeneration: normalizeAcks(state && state.ackedGeneration),
    roster: normalizeRoster(state && state.roster),
    members: normalizeMembers(state && state.members),
  };
}

/**
 * Pull side: this machine answered a member's GET /api/pool/rotation because its own
 * secret had been rotated out from under it. Adopt what it returned as CURRENT and drop the revoked one —
 * the wait (and its window) belongs to the rotator, and we hold nothing to wait with.
 */
function pullState(state, { token, generation } = {}) {
  return {
    version: 1,
    token,
    previous: null,
    previousValidUntil: 0,
    secretGeneration: Math.max(generationOf(generation), generationOf(state && state.secretGeneration) + 1),
    ackedGeneration: {},
    roster: normalizeRoster(state && state.roster),
    members: normalizeMembers(state && state.members),
  };
}

/**
 * Acknowledgement bookkeeping, called by lib/auth-context.js on every inbound check that was
 * made with the CURRENT secret: this member has proved it holds it. Returns the NEXT state, or null when
 * nothing changed — no id, no rotation here, nobody being waited for, or a repeat ack in a still-open
 * window. The last waiter closes the window early (`previous: null`): the revoked secret
 * stops working the moment every member that mattered has moved on, with no ten-minute tail.
 */
function ackState(state, { instanceId, easy } = {}) {
  const id = String(instanceId == null ? '' : instanceId).trim();
  if (!id || !state || !state.token) return null;
  const generation = generationOf(state.secretGeneration);
  if (!generation) return null; // no rotation has happened here: nothing to acknowledge
  const before = normalizeAcks(state.ackedGeneration);
  if (Object.keys(before).length === 0) return null; // nobody is being waited for (ten-minute window, or none)
  const ackedGeneration = { ...before, [id]: generation };
  const closes = !!easy
    && !!state.previous
    && Object.keys(ackedGeneration).every((key) => ackedGeneration[key] >= generation);
  if (before[id] === generation && !closes) return null; // a repeat ack in an open window is not a change
  return {
    ...state,
    ackedGeneration,
    previous: closes ? null : state.previous,
    previousValidUntil: closes ? 0 : windowEnd(state),
  };
}

/**
 * The rotation block lib/pool-status.js renders, and nothing more — the token is never
 * part of it. `waiting` are the members present at the last rotation that have not yet proved they hold
 * the current secret; `of` is that set and `converged` how many of them have. `expired` is derived HERE,
 * not in lib/pool-status.js, because this is the module the core hands its clock to — the status reader
 * stays clock-free (its harness injects none).
 */
function rotationState(state, { now } = {}) {
  if (!state || !state.token) return null;
  const acks = normalizeAcks(state.ackedGeneration);
  const waiting = waitingIds(state);
  const until = windowEnd(state);
  return {
    generation: generationOf(state.secretGeneration),
    previousValidUntil: until || null,
    converged: Object.keys(acks).length - waiting.length,
    of: Object.keys(acks).length,
    waiting,
    expired: !!until && !(now < until),
  };
}

module.exports = {
  ROTATION_GRACE_MS,
  ROTATION_MAX_WINDOW_MS,
  generationOf,
  normalizeAcks,
  windowEnd,
  waitingIds,
  windowMs,
  verifyPrevious,
  previousInWindow,
  normalizeRoster,
  normalizeMembers,
  rotateState,
  acceptState,
  pullState,
  ackState,
  rotationState,
};
