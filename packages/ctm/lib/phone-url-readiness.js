'use strict';

//
// CAN THIS MACHINE HOLD THE PHONE URL? One question, asked before a switch or a takeover moves the
// coordinator, and answered from a fact every machine publishes about ITSELF:
//
//   { ready: boolean, reason: null | 'relay_disabled' | 'relay_not_enrolled' | 'tunnel_not_connected', checkedAt }
//
// This is why this exists. The owner can already fail over by hand (`switch` + `acknowledgeLoss` on the
// standby), and the new coordinator's follow tick then claims the phone name — but ONLY if that machine
// is enrolled in the relay. The current standby is not (no relay client state at either known path), so today
// a hand failover moves the coordinator and SILENTLY LEAVES THE PHONE NAME ON THE DEAD BOX: the switch
// reports done and nothing warned before the fence. This module is that warning: it is the ONE builder
// of the readiness verdict, published as `phoneOriginReadiness` through the SAME manifest `hub` block
// that already carries `phoneOrigin`, so every hub can read the standby's answer as
// `row.hub.phoneOriginReadiness` and the switch preflight can refuse BEFORE the fence.
//
// REUSE, NEVER RE-DERIVE. "Is this machine enrolled?" is the follow's OWN test
// (lib/phone-origin-follow.js#_enrolled, exported for this) — the same predicate its `_run` uses to
// answer `blocked/relay_not_enrolled` — so the readiness fact and the follow's verdict cannot drift.
// The policy it reads is the one the follow last read (`activePhoneOriginPolicy`), so no file read
// happens here and the manifest path stays sync.
//
// THE TUNNEL. The rule names two inputs: "relay client enrolled, tunnel connected". The relay
// client's CONNECTED state is not readable in memory today — the live state lives in the relay
// process (its own `state.json`, read through the plugin CLI over a spawned child) and the follow only
// ever asks the relay over that child, never caches a connection flag. So this module reports `ready`
// from ENROLLMENT ALONE and accepts an explicit `tunnelConnected` (a caller that HAS the flag, and the
// tests) that, when it is `false`, downgrades the verdict to `tunnel_not_connected`. No production
// caller supplies it yet — that is the honest answer, and it is why this note exists.
//
// FORWARD COMPATIBILITY (not built yet): the same readiness fact will gain fields (certificate
// pre-held for the phone name, phone sign-in mirrored). Both the normalizer
// (lib/machine-manifest-blocks.js#normalizePhoneUrlReadiness) and the client renderer
// (public/js/phone-url-readiness-view.js) are written to IGNORE fields they do not know, so a later change adds
// to the fact without reworking either.

const REASON_RELAY_DISABLED = 'relay_disabled';
const REASON_RELAY_NOT_ENROLLED = 'relay_not_enrolled';
const REASON_TUNNEL_NOT_CONNECTED = 'tunnel_not_connected';
// The advice the PREFLIGHT gives when the target published no readability fact at all — an older build
// that predates this field. Missing is UNKNOWN, never READY ("counts as unknown, not ready").
const REASON_UNKNOWN = 'unknown';

/** A wall-clock instant as canonical ISO, or `null` for a non-positive/unreadable one. */
function _stamp(nowMs) {
  const ms = Number(nowMs);
  return Number.isFinite(ms) && ms > 0 ? new Date(ms).toISOString() : null;
}

/**
 * This machine's phone-URL readiness verdict: `{ready, reason, checkedAt}`. PURE and TOTAL — it reads
 * nothing and never throws, so the manifest builder can call it on any code path.
 *
 * `flagEnabled === false` (the follow feature is switched off, so nothing would ever claim the alias)
 * is `relay_disabled`; a policy that is not `enabled: true` — INCLUDING the `undefined` of "no tick has
 * read one yet" — is `relay_not_enrolled` (fail-closed: an unread policy is never a guessed `ready`);
 * an EXPLICIT `tunnelConnected === false` is `tunnel_not_connected`; anything else is `ready: true`.
 *
 * `input.standbyTakeover` is the OPTIONAL `{enabled, state}` takeover pair: when the caller
 * supplies a readable one the verdict carries it under the same key, and when it does not (an older
 * caller) the key is ABSENT — the fact gains a field without changing the verdict's base shape.
 *
 * @param {{ policy?: object|null, tunnelConnected?: boolean|null, flagEnabled?: boolean|null,
 *           now?: number, standbyTakeover?: object|null }} input
 * @returns {{ ready: boolean, reason: string|null, checkedAt: string|null, standbyTakeover?: object }}
 */
function phoneUrlReadiness(input) {
  const source = input && typeof input === 'object' ? input : {};
  const checkedAt = _stamp(source.now);
  const verdict = _readinessVerdict(source, checkedAt);
  const standbyTakeover = _normalizeStandbyTakeover(source.standbyTakeover);
  return standbyTakeover ? { ...verdict, standbyTakeover } : verdict;
}

/** The readiness verdict alone (no takeover pair): the three fail-closed reasons, else ready. */
function _readinessVerdict(source, checkedAt) {
  if (source.flagEnabled === false) return { ready: false, reason: REASON_RELAY_DISABLED, checkedAt };
  const { _enrolled } = require('./phone-origin-follow');
  if (!_enrolled(source.policy)) return { ready: false, reason: REASON_RELAY_NOT_ENROLLED, checkedAt };
  if (source.tunnelConnected === false) return { ready: false, reason: REASON_TUNNEL_NOT_CONNECTED, checkedAt };
  return { ready: true, reason: null, checkedAt };
}

/**
 * The `{enabled, state}` takeover pair, bounded — `null` when absent/unreadable. The SAME
 * reader the manifest normalizer (lib/machine-manifest-blocks.js#_normalizeStandbyTakeover) applies,
 * spelled here so this builder and the published fact keep an identical shape.
 */
function _normalizeStandbyTakeover(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  return {
    enabled: raw.enabled === true,
    state: typeof raw.state === 'string' && raw.state ? raw.state.slice(0, 64) : null,
  };
}

/**
 * THIS machine's readiness fact, as the ONE object the manifest and the self hub publish — or `null`
 * when the follow module is unreadable (a pre-boot/partial build), never a guessed verdict. Every read
 * is of an ALREADY-CACHED singleton (the env flag and the last-read relay policy), so this stays a sync
 * call with no DB read, no I/O and no timer.
 *
 * @param {number} [nowMs] the publishing clock
 * @returns {{ready: boolean, reason: string|null, checkedAt: string|null}|null}
 */
function localPhoneUrlReadiness(nowMs) {
  try {
    const follow = require('./phone-origin-follow');
    const flagEnabled = require('./env-flags').boolFlag(follow.FLAG, true) === true;
    // This machine's OWN standby-takeover verdict (`{enabled, state}` — the takeover flag and
    // the local follow status), read through the ONE guard the auth wall consults, so the card line and
    // the actual refusal cannot drift. An unreadable guard is simply "no takeover verdict".
    let standbyTakeover = null;
    try {
      const guard = require('./auth-rules/standby-guard').standbyTakeover();
      standbyTakeover = { enabled: guard.enabled === true, state: guard.state || null };
    } catch {
      standbyTakeover = null; // expected: an unreadable guard claims no takeover state
    }
    return phoneUrlReadiness({ policy: follow.activePhoneOriginPolicy(), flagEnabled, now: nowMs, standbyTakeover });
  } catch {
    return null; // expected: pre-boot / an unreadable follow module claims nothing about the phone URL
  }
}

/**
 * What the switch/takeover preflight should do about a TARGET's readiness fact: `{ok, reason,
 * needsAck}`. The API file (lib/api/coordinator-switch.js) only CALLS this — the decision lives here so
 * the rule cannot drift from the reason words the client renders.
 *
 * A READY fact passes with no acknowledgement. A NOT-READY fact needs the owner's confirmation and
 * names the reason. A MISSING or unreadable fact (an older target that publishes no readiness at all)
 * is `unknown` and ALSO needs the confirmation — never `ok`, because "we cannot prove it is ready" is
 * exactly the state that must not pass silently.
 *
 * @param {object|null|undefined} targetReadiness the target's published fact
 * @returns {{ ok: boolean, reason: string|null, needsAck: boolean }}
 */
function phoneUrlPreflight(targetReadiness) {
  const fact = targetReadiness && typeof targetReadiness === 'object' && !Array.isArray(targetReadiness)
    ? targetReadiness
    : null;
  if (!fact || typeof fact.ready !== 'boolean') return { ok: false, reason: REASON_UNKNOWN, needsAck: true };
  if (fact.ready === true) return { ok: true, reason: null, needsAck: false };
  const reason = typeof fact.reason === 'string' && fact.reason ? fact.reason : REASON_UNKNOWN;
  return { ok: false, reason, needsAck: true };
}

module.exports = {
  phoneUrlReadiness,
  localPhoneUrlReadiness,
  phoneUrlPreflight,
  REASON_RELAY_DISABLED,
  REASON_RELAY_NOT_ENROLLED,
  REASON_TUNNEL_NOT_CONNECTED,
  REASON_UNKNOWN,
};
