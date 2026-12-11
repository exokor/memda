'use strict';

// The caller-attribution gate for a caller CTM did not start (`ext:<harness>:<id>`).
//
// Both halves live here — the BOX half (the mirror re-verifies the caller at send time and vouches
// for it on the wire) and the HUB half (the serving machine attributes a vouched ext caller to the
// machine the LINK named, and never looks the string up) — so lib/hub-bridge-box.js and
// lib/hub-bridge.js each call ONE pure helper instead of carrying the branch inline. The constants
// (the id shape, the ONE op family an ext caller may run, the per-frame vouch) live ONLY in
// lib/landing/ext-caller.js: this module imports them, so a second literal can never drift,
// and ext-caller.js requires only leaf modules, so this edge closes no cycle.

const { EXT_CALLER_OPS, EXT_CALLER_ATTEST, isExtCallerId } = require('./landing/ext-caller');

/**
 * The box-side gate, consulted ONCE per call — on THIS machine, the
 * only one that can see the caller's process.
 *   (a) an op outside the ONE op family is refused WITHOUT consulting the verifier;
 *   (b) the injected `verify` dep re-runs the verifier: a missing dep or a non-ok verdict is the
 *       same refusal (fail closed — an unverifiable caller is never vouched for);
 *   (c) a verified caller is vouched for with EXT_CALLER_ATTEST, which the caller then stamps on
 *       every frame/peer body it sends.
 * A caller whose id is NOT the ext shape (every CTM-started session, a uuid) gets `{ext:false}`
 * SYNCHRONOUSLY — the box's own `call()` sends such a call synchronously and the uuid path must stay
 * byte-for-byte today's, so no promise is minted on it.
 *
 * @param {{callerSessionId?:string, op?:string, callerLead?:object, verify?:Function}} input
 * @returns {{ext:false}
 *   | Promise<{ext:true, ok:true, callerAttest:string}
 *   | {ext:true, ok:false, refusal:{ok:false, error:{code:string, message:string, failed?:string}}}>}
 */
function gateBoxExtCaller({ callerSessionId, op, callerLead, verify }) {
  if (!isExtCallerId(callerSessionId)) return { ext: false };
  return _gateExtCallerClaim({ callerSessionId, op, callerLead, verify });
}

/** The async half: only an `ext:` claim ever reaches here. */
async function _gateExtCallerClaim({ callerSessionId, op, callerLead, verify }) {
  if (!EXT_CALLER_OPS.includes(String(op || ''))) {
    return {
      ext: true,
      ok: false,
      refusal: {
        ok: false,
        error: {
          code: 'caller_session_not_on_machine',
          message: `op ${op} is not permitted for a caller CTM did not start (allowed: ${EXT_CALLER_OPS.join(', ')})`,
        },
      },
    };
  }
  const verdict = typeof verify === 'function' ? await verify({ id: callerSessionId, callerLead }) : null;
  if (!verdict || verdict.ok !== true) {
    return {
      ext: true,
      ok: false,
      refusal: {
        ok: false,
        error: {
          code: 'caller_session_not_on_machine',
          message: `session ${callerSessionId} could not be verified on this machine`,
          ...(verdict && verdict.failed ? { failed: String(verdict.failed) } : {}),
        },
      },
    };
  }
  return { ext: true, ok: true, callerAttest: EXT_CALLER_ATTEST };
}

/**
 * The hub-side gate, used on BOTH branches of
 * `handleRequest` — the attested peer/relay branch and the catalog branch.
 *   `null`                       — not an ext caller: the caller continues to today's code;
 *   `{ok:true}`                  — an ext caller admitted on this lane;
 *   `{ok:false, code, message}`  — refused, by name.
 * The hub NEVER looks up, verifies or trusts the ext string by itself. Off the attested
 * lane it accepts only what a verified mirror's own CTM stamped (`frame.callerAttest`), and only on a
 * link that named a machine — a raw ext string, a hand-set CTM_SESSION_ID, or a forged vouch on a
 * machine-less link is refused. On the attested lane the LINK already proved the machine, so
 * attribution is taken from the link and only the op family is enforced (on every lane).
 *
 * @param {{callerSessionId?:string, op?:string, machineInstanceId?:string,
 *   frame?:{callerAttest?:string}, attested?:boolean}} input
 * @returns {null | {ok:true} | {ok:false, code:string, message:string}}
 */
function gateHubExtCaller({ callerSessionId, op, machineInstanceId, frame, attested }) {
  if (!isExtCallerId(callerSessionId)) return null;
  if (attested) {
    if (!EXT_CALLER_OPS.includes(String(op || ''))) {
      return { ok: false, code: 'caller_session_not_on_machine', message: `session ${callerSessionId} may run only ${EXT_CALLER_OPS.join(', ')}; refused op ${op}` };
    }
    return { ok: true };
  }
  if (!machineInstanceId || !EXT_CALLER_OPS.includes(String(op || '')) || (frame && frame.callerAttest) !== EXT_CALLER_ATTEST) {
    return { ok: false, code: 'caller_session_not_on_machine', message: `ext caller ${callerSessionId} needs ${EXT_CALLER_ATTEST} from machine ${machineInstanceId || '(unknown)'} for ${op}` };
  }
  return { ok: true };
}

module.exports = { gateBoxExtCaller, gateHubExtCaller };
