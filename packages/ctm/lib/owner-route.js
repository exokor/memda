'use strict';

// The ROUTING helper — where a question, an approval card or a notification should be
// delivered, given where the owner is.
//
// THE PROBLEM. Every delivery site today (`lib/mobile-notification-dispatcher.js`,
// `lib/idle-notify.js`, `lib/desktop-notify.js`) pushes to whatever machine happens to be running the
// dispatcher. Nothing reorders a delivery so the surface the owner is actually looking at is served
// FIRST. The extreme case: the owner is typing on one machine while an agent asks a question on
// another.
//
// "first, never only" (XMPP RFC 6121 section 5 — most-available resource first, fall back to all).
// Presence is a HINT with a freshness value. It may only REORDER, and defer a low/normal
// phone push by at most DELAYED_PUSH_MS. It never blocks, refuses or drops a delivery:
//
//   * Every target the caller would deliver to today is present in the result, unchanged, in the same
//     relative order (the returned set ⊇ currentTargets). A stale, absent or disabled presence view
//     returns currentTargets EXACTLY as given, order included.
//   * When an owner surface is ACTIVE (state `active` or `idle`, confidence ≠ `stale`), its host
//     machine's card/desktop target is moved first and marked `first:true` (added if the caller had no
//     target on that machine). When that surface is a web/tablet page, every phone push is ordered
//     LAST — but kept, so a push the owner has not seen still arrives.
//
// PURE, BY CONSTRUCTION (the same DI rule lib/owner-presence.js follows): no timers, no I/O, no
// requires at all. All time and all state arrive as arguments, so a test drives every case with a
// literal object.
//
// Note: `lib/program/owner-auth.js#ownerAuthOf` (Sec-Fetch-* headers) is NOT a presence signal
// and is never consulted here — those headers are forgeable a-la-carte (the click-header memory
// note). Presence comes only from `lib/owner-presence.js`.

// Deferral rule: a low/normal phone push is not sent immediately while the owner is
// actively on a desktop; it is re-checked this much later and sent only if the item is still unseen.
const DELAYED_PUSH_MS = 120000;

// Target channels. `card` and `desktop` are the same host's two local presentations; `push` is a
// phone/tablet push subscription. Kept as a closed set so a caller can filter the returned list to
// what it can actually deliver without re-deriving the vocabulary.
const TARGET_CHANNELS = Object.freeze(['card', 'push', 'desktop']);

// The surface kinds whose host machine owns the "owner is looking here" card/desktop target.
const DESKTOP_SURFACE_KINDS = Object.freeze(['web', 'tablet']);

// The states a surface may be in and still count as "the owner is here" for ORDERING:
// "active or idle". The deferral is stricter — see `isActiveSurface`.
const ROUTING_STATES = Object.freeze(['active', 'idle']);

function isTargetChannel(channel) {
  return TARGET_CHANNELS.includes(channel);
}

function isDesktopChannel(channel) {
  return channel === 'card' || channel === 'desktop';
}

/** A delivery target with every field coerced to its wire shape; never throws on a partial object. */
function normalizeTarget(target) {
  const t = target && typeof target === 'object' ? target : {};
  return {
    machine: t.machine == null ? '' : String(t.machine),
    surfaceId: t.surfaceId == null ? null : String(t.surfaceId),
    channel: isTargetChannel(t.channel) ? t.channel : 'push',
    first: t.first === true,
    reason: t.reason == null ? '' : String(t.reason),
  };
}

/** A copy of `currentTargets` in its own order, field values preserved. */
function copyTargets(currentTargets) {
  if (!Array.isArray(currentTargets)) return [];
  return currentTargets.map((t) => (t && typeof t === 'object' ? { ...t } : normalizeTarget(t)));
}

/**
 * The owner surface a presence view is "active on", or null when presence can reorder nothing.
 *
 * Returns null for every fail-closed case: no view, an explicitly disabled view (`{disabled:true}` —
 * what the runtime projects when `CTM_OWNER_PRESENCE` is off), no `active` row, a `stale` confidence,
 * a surface kind this module does not route for, or a row missing its machine/surface identity. A
 * caller that cannot learn where the owner is behaves exactly as today.
 *
 * @param {object|null|undefined} presenceView the shape lib/owner-presence.js#view() returns
 * @returns {{machine:string, surfaceId:string|null, kind:string, state:string, confidence:string}|null}
 */
function activeSurfaceOf(presenceView) {
  if (!presenceView || typeof presenceView !== 'object') return null;
  if (presenceView.disabled === true) return null;
  const activeRow = presenceView.active;
  if (!activeRow || typeof activeRow !== 'object') return null;
  if (activeRow.confidence === 'stale') return null;
  const surface = activeRow.surface;
  const machine = activeRow.machine;
  if (!surface || typeof surface !== 'object') return null;
  if (!machine || typeof machine !== 'object') return null;
  if (typeof machine.instanceId !== 'string' || !machine.instanceId) return null;
  if (typeof surface.kind !== 'string' || !surface.kind) return null;
  const allowed = DESKTOP_SURFACE_KINDS.includes(surface.kind) || surface.kind === 'phone';
  if (!allowed) return null;
  return {
    machine: machine.instanceId,
    surfaceId: surface.surfaceId == null ? null : String(surface.surfaceId),
    kind: surface.kind,
    state: typeof activeRow.state === 'string' ? activeRow.state : '',
    confidence: typeof activeRow.confidence === 'string' ? activeRow.confidence : '',
  };
}

/** True when presence says the owner is on a surface this module routes for (active or idle). */
function isRoutingSurface(surface) {
  return !!surface && ROUTING_STATES.includes(surface.state);
}

/** The stricter predicate: the owner is on a web/tablet page RIGHT NOW (state `active` only). */
function isActiveDesktopSurface(surface) {
  return !!surface && surface.state === 'active' && DESKTOP_SURFACE_KINDS.includes(surface.kind);
}

/** True when presence says the owner is on a phone surface this module routes for. */
function isRoutingPhoneSurface(surface) {
  return !!surface && surface.kind === 'phone' && ROUTING_STATES.includes(surface.state);
}

/**
 * Order `currentTargets` so the owner's active surface comes first. PURE.
 *
 * Contract, in order of precedence:
 *   1. Every target in `currentTargets` appears in the result, by (machine, channel, surfaceId), with
 *      its own relative order preserved. Nothing is ever dropped.
 *   2. Stale / absent / disabled presence, or a surface kind/state that carries no routing, returns
 *      `currentTargets` EXACTLY as given (same order, same field values).
 *   3. Active web/tablet surface on machine M: M's card/desktop target is `first:true` and moved to
 *      the front (added with channel `card` when the caller had none on M), and every phone push is
 *      moved to the END — kept, so the delivery the owner has not seen still goes out.
 *   4. Active phone surface: the phone push is moved to the front and marked `first:true`.
 *
 * @param {{kind?:string, severity?:string, presenceView?:object|null, currentTargets?:Array}} input
 * @returns {Array<{machine:string, surfaceId:string|null, channel:'card'|'push'|'desktop', first:boolean, reason:string}>}
 */
function ownerRouteTargets(input = {}) {
  const current = copyTargets(input && input.currentTargets);
  const surface = activeSurfaceOf(input && input.presenceView);
  if (!isRoutingSurface(surface)) return current;
  if (isRoutingPhoneSurface(surface)) return routePhoneFirst(current, surface);
  if (DESKTOP_SURFACE_KINDS.includes(surface.kind)) return routeDesktopFirst(current, surface);
  return current;
}

/** Rule 4: the active phone's push first, `first:true`; a phone push the caller lacked is added. */
function routePhoneFirst(current, surface) {
  const out = current.slice();
  const index = out.findIndex((t) => t.channel === 'push');
  if (index >= 0) {
    const [push] = out.splice(index, 1);
    out.unshift({ ...push, first: true, reason: push.reason || 'active-phone-surface' });
    return out;
  }
  out.unshift({
    machine: surface.machine,
    surfaceId: surface.surfaceId,
    channel: 'push',
    first: true,
    reason: 'active-phone-surface',
  });
  return out;
}

/** Rule 3: M's card/desktop target first; every phone push last (kept). */
function routeDesktopFirst(current, surface) {
  const out = current.slice();
  const desktopIndex = out.findIndex((t) => t.machine === surface.machine && isDesktopChannel(t.channel));
  if (desktopIndex >= 0) {
    const [desktop] = out.splice(desktopIndex, 1);
    out.unshift({ ...desktop, first: true, reason: desktop.reason || 'active-web-surface' });
  } else {
    out.unshift({
      machine: surface.machine,
      surfaceId: surface.surfaceId,
      channel: 'card',
      first: true,
      reason: 'active-web-surface',
    });
  }
  // Phone pushes go last, in their own order, but are NEVER removed.
  const pushes = [];
  const rest = [];
  for (const t of out) (t.channel === 'push' ? pushes : rest).push(t);
  return [...rest, ...pushes];
}

/**
 * Deferral rule — may this push be sent now? PURE.
 *
 * Approvals and `high` severity are ALWAYS sent at once: they are the classes quiet hours never
 * suppress, and an approval card was never gated by presence. A low/normal phone push while
 * the owner is actively on a web/tablet page is DEFERRED by DELAYED_PUSH_MS; when the flag is off
 * (`CTM_PRESENCE_PUSH_SUPPRESS=0`, i.e. `flagOn === false`) there is no deferral at all and today's
 * behaviour is exact.
 *
 * `severity` is the caller's already-normalized value (the dispatcher derives it from
 * `CATEGORY_SEVERITY` — this module never copies that table).
 *
 * @param {{kind?:string, severity?:string, presenceView?:object|null, flagOn?:boolean}} input
 * @returns {{sendNow:boolean, deferMs:number, reason:string}}
 */
function pushDecision(input = {}) {
  const kind = input && input.kind;
  const severity = input && input.severity;
  if (kind === 'approval') return { sendNow: true, deferMs: 0, reason: 'approval' };
  if (severity === 'high') return { sendNow: true, deferMs: 0, reason: 'high-severity' };
  if (input && input.flagOn === false) return { sendNow: true, deferMs: 0, reason: 'flag-off' };
  if (isActiveDesktopSurface(activeSurfaceOf(input && input.presenceView))) {
    return { sendNow: false, deferMs: DELAYED_PUSH_MS, reason: 'owner-active-desktop' };
  }
  return { sendNow: true, deferMs: 0, reason: 'no-active-desktop-surface' };
}

module.exports = {
  ownerRouteTargets,
  pushDecision,
  activeSurfaceOf,
  normalizeTarget,
  DELAYED_PUSH_MS,
  TARGET_CHANNELS,
  DESKTOP_SURFACE_KINDS,
  ROUTING_STATES,
};
