'use strict';

// The TYPED `peer_restarting` refusal a hub_* call returns when the machine it was trying to reach has
// an OPEN planned-restart hold (lib/machine-planned-restart.js `holdFor`).
//
//   Every refusal site that names a target machine checks the hold AT THE MOMENT IT REFUSES.
//        With an open hold the call answers `code: 'peer_restarting'` instead of the
//        untyped `hub_unreachable`; WITHOUT one the caller returns its existing refusal byte for byte
//        (this module answers `null` and changes nothing).
//   `outcome` says whether the request left this machine: `'not_sent'` for a pre-wire refusal,
//        `'unknown'` when it was in flight (a socket close or the deadline — the command MAY have run).
//   `retryAfterMs` is a fixed hint (PEER_RESTART_RETRY_AFTER_MS = 5000); `graceEndsAt` is the
//        hold's own hard bound (`hold.at + PLANNED_RESTART_GRACE_MS`, imported — never re-spelled).
//
// SYNCHRONOUS, no DB writes: it reads the in-memory hold and one read-only name lookup, and any fault
// inside it answers `null` (the caller keeps today's refusal), so a refusal path can never be broken by
// a registry problem. It lives on its own (like lib/machine-health-transitions.js) so
// lib/hub-bridge-box.js — near its size ceiling — keeps only a one-line call site per refusal.

const { holdFor: defaultHoldFor, PLANNED_RESTART_GRACE_MS } = require('./machine-planned-restart');
// The ONE label policy. A refusal
// names the machine the way the Machines page does — never `name || id`. The module is synchronous and
// total (it never throws), which is what a refusal path needs.
const { machineOwnerName } = require('./machine-owner-label');

/** The fixed retry hint every `peer_restarting` refusal carries (an agent looks again in ~5 s). */
const PEER_RESTART_RETRY_AFTER_MS = 5000;

/** An ISO-8601 stamp for the message, or `''` for an unusable value — never throws. */
function _iso(ms) {
  const value = Number(ms);
  if (!Number.isFinite(value)) return '';
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? '' : date.toISOString();
}

/**
 * A held machine's display name through the ONE label policy
 * (`lib/machine-owner-label.js` `machineOwnerName`, the same reader `machineNameFor` delegates to). A
 * name is a COURTESY on a refusal, never a reason to fail one: a missing row, an unreadable registry or
 * a nameless row all answer the policy's fixed word (`another machine`), never the id.
 */
function _defaultDisplayNameFor(instanceId) {
  const id = String(instanceId == null ? '' : instanceId);
  if (!id) return '';
  return machineOwnerName(id);
}

/** The exact message template. */
function _message(name, at, outcome, retryAfterMs, graceEndsAt) {
  return `${name} is restarting its CTM (planned restart announced ${_iso(at)}); `
    + (outcome === 'unknown'
      ? 'the request was in flight when it went down and may or may not have run; '
      : 'the request was not sent; ')
    + `try again in about ${Math.round(retryAfterMs / 1000)} s (the restart grace ends ${_iso(graceEndsAt)})`;
}

/**
 * The typed `peer_restarting` refusal for `targetInstanceId` when it has an OPEN hold, or
 * `null` when it has none — the caller then returns its existing refusal, byte for byte.
 *
 * The grace bound is re-checked ONLY when the caller supplies its clock (`deps.now`): an expiry
 * timer that fired late (a blocked event loop — the restart storm this lane serves) then cannot leave a
 * stale "restarting" verdict. A caller with no clock is trusted to have obtained the hold from
 * `holdFor`, which already drops an expired hold itself.
 *
 * @param {string} targetInstanceId the machine the refusing site was trying to reach
 * @param {'not_sent'|'unknown'} outcome: did the request leave this machine?
 * @param {{holdFor?: Function, displayNameFor?: Function, now?: Function}} [deps]
 * @returns {null | {ok: false, error: {code: 'peer_restarting', message: string,
 *   machine: {instanceId: string, displayName: string}, restartingSince: number, graceEndsAt: number,
 *   retryAfterMs: number, outcome: 'not_sent'|'unknown', source: string}}}
 */
function restartingRefusal(targetInstanceId, outcome, deps = {}) {
  try {
    const id = String(targetInstanceId == null ? '' : targetInstanceId).trim();
    if (!id) return null;
    const holdFor = typeof deps.holdFor === 'function' ? deps.holdFor : defaultHoldFor;
    const hold = holdFor(id);
    if (!hold || typeof hold !== 'object') return null;
    const at = Number(hold.at);
    if (!Number.isFinite(at)) return null;
    const graceEndsAt = at + PLANNED_RESTART_GRACE_MS;
    if (typeof deps.now === 'function') {
      const now = Number(deps.now());
      // Past the grace the evidence has lapsed — an honest `hub_unreachable` again, never a stale
      // "restarting" the hold's own expiry timer was too late to clear.
      if (Number.isFinite(now) && now >= graceEndsAt) return null;
    }
    const verdict = outcome === 'unknown' ? 'unknown' : 'not_sent';
    const retryAfterMs = PEER_RESTART_RETRY_AFTER_MS;
    let displayName = machineOwnerName(id);
    try {
      const nameFor = typeof deps.displayNameFor === 'function' ? deps.displayNameFor : _defaultDisplayNameFor;
      displayName = String(nameFor(id) || '') || displayName;
    } catch {
      /* expected: a name-lookup fault is "no name", never a failed refusal — `displayName` already holds
         the policy's fixed word, so the sentence never carries an id */
    }
    return {
      ok: false,
      error: {
        code: 'peer_restarting',
        message: _message(displayName, at, verdict, retryAfterMs, graceEndsAt),
        machine: { instanceId: id, displayName },
        restartingSince: at,
        graceEndsAt,
        retryAfterMs,
        outcome: verdict,
        source: String(hold.source || ''),
      },
    };
  } catch {
    return null; /* expected: any fault here is "no typed refusal" — the caller keeps today's refusal */
  }
}

module.exports = { restartingRefusal, PEER_RESTART_RETRY_AFTER_MS };
