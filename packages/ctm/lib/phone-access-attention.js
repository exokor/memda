'use strict';

// The ATTENTION decision — may THIS hub raise the pairing toast (and any
// browser Notification) for a newly seen request?
//
// THE PROBLEM. Every hub renders the passive chip, card and inbox
// item, so a pairing request is never hidden. But today every hub ALSO raises the toast, so the same
// request shouts on machines the owner is not looking at. Presence decides where the ALERT goes,
// and nothing else.
//
//   * raise:true, reason:'active_here'       — the presence active row names THIS machine (a fresh
//                                              surface), so the owner is here: alert.
//   * raise:false, reason:'active_elsewhere' — the owner is active on ANOTHER machine: stay quiet
//                                              here; the passive items still render.
//   * raise:true, reason:'no_fresh_presence' — presence is off / unwired / stale / missing, or names
//                                              an unroutable surface, or the read THREW:
//                                              fall back to today's behaviour and alert everywhere.
//
// PURE, BY CONSTRUCTION (the lib/owner-route.js rule): no timers, no I/O, no requires of stateful
// modules. The presence view arrives as an argument (or a thunk, which this module calls inside a
// try/catch so a throwing read fails toward alerting), and the self identity arrives as a
// string. A test drives every case with a literal object.
//
// The freshness/normalisation rules are NOT re-parsed here: `lib/owner-route.js#activeSurfaceOf` is the
// one place a presence row is turned into {machine, surfaceId, kind, state, confidence}, and it already
// returns null for every "presence can say nothing" case (disabled, no active row, stale, unroutable
// kind, missing machine/surface identity). Reusing it keeps this decision and the delivery ORDER router
// (lib/owner-route.js#ownerRouteTargets) reading the same signal the same way.

const { activeSurfaceOf } = require('./owner-route');

// Plan response additions: attention: { raise, reason }. The three reasons are a closed set — a
// consumer may branch on them, so they are frozen rather than inlined as string literals.
const ATTENTION_REASONS = Object.freeze({
  ACTIVE_HERE: 'active_here',
  ACTIVE_ELSEWHERE: 'active_elsewhere',
  NO_FRESH_PRESENCE: 'no_fresh_presence',
});

// The two live confidence values a presence view puts on a row that is NOT stale
// (lib/owner-presence.js#view(): a local row is 'local', a row heard from another machine is 'fresh';
// 'stale' is the only "presence has aged out" value). Any other value is treated as "not fresh" so an
// unknown confidence falls to the alerting default rather than silently suppressing an alert.
const FRESH_CONFIDENCES = Object.freeze(['fresh', 'local']);

/**
 * May this hub alert for a newly seen pairing request?
 *
 * @param {{presenceView?: object|Function|null, selfInstanceId?: string}} input
 *   presenceView  the shape lib/owner-presence.js#view() returns, OR a thunk returning it (a thunk is
 *                 called here; if it throws, the result raises). null/undefined means presence
 *                 is unwired or the kill switch is off.
 *   selfInstanceId this machine's own instance id (lib/instance-identity-access.js), compared against
 *                 the active row's machine.
 * @returns {{raise:boolean, reason:'active_here'|'active_elsewhere'|'no_fresh_presence'}}
 */
function attentionFor({ presenceView, selfInstanceId } = {}) {
  let view = presenceView;
  try {
    if (typeof view === 'function') view = view();
  } catch {
    // expected: presence is ADVISORY — a read that throws fails toward ALERTING, never toward silence
    // Presence is advisory; it fails toward alerting.
    return { raise: true, reason: ATTENTION_REASONS.NO_FRESH_PRESENCE };
  }
  // activeSurfaceOf folds every "presence can say nothing" case into null (no_fresh_presence):
  // disabled, no active row, stale confidence, an unroutable surface kind, or a row with no machine.
  const surface = activeSurfaceOf(view);
  if (!surface) return { raise: true, reason: ATTENTION_REASONS.NO_FRESH_PRESENCE };
  if (FRESH_CONFIDENCES.indexOf(surface.confidence) === -1) {
    return { raise: true, reason: ATTENTION_REASONS.NO_FRESH_PRESENCE };
  }
  // Without a self identity we cannot prove "this is NOT me" either, so we never suppress: alert.
  const self = typeof selfInstanceId === 'string' ? selfInstanceId : '';
  if (!self) return { raise: true, reason: ATTENTION_REASONS.NO_FRESH_PRESENCE };
  if (surface.machine === self) return { raise: true, reason: ATTENTION_REASONS.ACTIVE_HERE };
  return { raise: false, reason: ATTENTION_REASONS.ACTIVE_ELSEWHERE };
}

module.exports = { attentionFor, ATTENTION_REASONS };
