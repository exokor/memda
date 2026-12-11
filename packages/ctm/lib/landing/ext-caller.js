'use strict';

// The ONE place CTM names and verifies a caller session CTM did not start.
//
// A Claude or Codex session launched OUTSIDE CTM has no CTM session id, so on a mirror box it
// identifies itself to `land submit` as `ext:<harness>:<provider_id>` (the one scheme, the
// same identity the delegation feature already uses). The process is only visible where it runs
// so the CLI asks THIS box's CTM and decides nothing; the verifier is the
// existing lib/session-create/external-lead.js `verifyExternalLeadEvidence` run against the real
// process table and the live-worker list — this module re-states the shared constants and maps that
// verdict onto the route's vocabulary. `verifyExtCaller` NEVER throws.
//
// The three constants live ONLY here: `EXT_CALLER_ID_RE` (the id shape), `EXT_CALLER_OPS`
// (the one op family an ext caller may run) and `EXT_CALLER_ATTEST` (the per-frame vouch the
// mirror's box bridge stamps on the wire; only CTM code sets it, never a request body).

const path = require('node:path');
const {
  parseExternalLeadId,
  verifyExternalLeadEvidence,
  defaultProc,
} = require('../session-create/external-lead');

// The one shape an ext caller id can take (identical to packages/agent/llm/external-lead-identity.js,
// restated here so CTM never has to reach into memda source).
const EXT_CALLER_ID_RE = /^ext:(claude|codex):[0-9A-Za-z][0-9A-Za-z-]{7,127}$/;
// An ext caller may run exactly this op family, and nothing else.
const EXT_CALLER_OPS = Object.freeze(['landing.forward', 'relay.landing.forward']);
// The vouch the mirror's box bridge sets after a local verify. Never read from a request body.
const EXT_CALLER_ATTEST = 'ext-v1';

/** Is `id` the `ext:<harness>:<id>` shape? */
function isExtCallerId(id) {
  return typeof id === 'string' && EXT_CALLER_ID_RE.test(id);
}

function _unverified(failed) {
  return { ok: false, code: 'caller_unverified', failed };
}

/** The evidence-shape half of the claim: harness, an integer pid > 1 and an absolute cwd. */
function _evidenceShapeOk(lead) {
  return !!(lead
    && typeof lead === 'object'
    && typeof lead.harness === 'string' && lead.harness
    && Number.isInteger(lead.pid) && lead.pid > 1
    && typeof lead.cwd === 'string' && path.isAbsolute(lead.cwd));
}

/**
 * Verify a caller CTM did not start, reusing the delegation verifier verbatim. Never
 * throws: an unreadable read, a malformed claim or a throwing verifier all refuse.
 *   deps: the sessions API dep bag (`getSession`, `dbModule.listLiveWorkerSessions`) — read only
 *          when no `proc` is injected.
 *   id: the caller's `ext:<harness>:<id>` claim.
 *   callerLead: the CLI's process evidence `{ harness, pid, cwd, start_time }`.
 *   proc: an injected proc (tests, or the box bridge's own); defaults to `defaultProc(deps)`.
 * @returns {Promise<{ok:true, id:string, harness:string}
 *   | {ok:false, code:'caller_unverified', failed:string}>} with
 *   failed ∈ id_invalid | evidence_missing | unreadable | platform_unsupported | pid_dead |
 *            uid_mismatch | start_time_unreadable | start_time_mismatch | harness_mismatch |
 *            cwd_mismatch | worker_nesting_refused
 */
async function verifyExtCaller(deps, { id, callerLead, proc } = {}) {
  const parsed = parseExternalLeadId(id);
  if (!parsed) return _unverified('id_invalid');
  if (!_evidenceShapeOk(callerLead)) return _unverified('evidence_missing');
  // The claim's harness must agree with the id's: a disagreement is a bad claim, not a dead process.
  if (callerLead.harness !== parsed.harness) return _unverified('harness_mismatch');
  let evidence;
  try {
    evidence = await verifyExternalLeadEvidence({ id, callerLead, proc: proc || defaultProc(deps) });
  } catch {
    // REPORT via a refusal: the verifier never rejects by contract, so a throw is a bug — and a
    // caller must never be verified on the strength of an unreadable check.
    return _unverified('unreadable');
  }
  if (evidence && evidence.ok === true) return { ok: true, id: String(id), harness: parsed.harness };
  // The verifier's own `failed` when it has one (the five evidence checks), else its `code`
  // (`worker_nesting_refused`).
  return _unverified((evidence && evidence.failed) || (evidence && evidence.code) || 'unreadable');
}

module.exports = { EXT_CALLER_ID_RE, EXT_CALLER_OPS, EXT_CALLER_ATTEST, isExtCallerId, verifyExtCaller };
