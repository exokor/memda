'use strict';

// The Lead tab's AUTO commitment — the ONE engine resolves the route.
//
// The choice is `{ identity_id, route: 'auto' | <registry_id> }`. An `auto` commitment names an
// IDENTITY and lets the engine pick the route at switch time, exactly like today's delegate default;
// a registry id is an explicit pin. The engine is Memda's `resolveModelChoice` behind
// `POST /api/models/choice/resolve`, asked over the SAME loopback + CTM-runtime-bearer client
// the Lead options/catalog reads use (`deps.requestMemdaData`) — CTM links no Memda module and keeps
// no second routing table. The `lead:<agent>` purpose decides the ranker options, so an open
// circuit on the preferred route yields the next ranked route instead of a refusal.
//
// The engine's answer is then treated EXACTLY like an explicitly pinned route: `withLeadAutoChoice`
// writes the pair it names into the request body as today's `{ model_id, route_id }`, and every
// existing gate — the owner/intent preconditions, the target plan, `readiness.resolveRoute`
// (servability for the wire this lead dials), catalog membership, deployment metadata, the pre-park
// probe and the `session_lead_route` write — runs on the engine's choice, unchanged. The pin path is
// the ONLY path; it is just chosen for us.
//
// The rewrite happens at the ONE public request entry, BEFORE the strict body normalizer and before
// the target plan, because the pair has to be settled before `model_id` is used as the launch's CLI
// `--model` override — an identity id is neither a route nor a wire model. `get`/`cancel` never come
// through here.
//
// A refusal keeps today's user-facing words ("the refusal vocabulary does not change"): the
// engine's refusal code names the reason, and the sentence is the one that reason ALREADY has in the
// lead switch's own copy, handed in as `deps.refusals` — this module never requires
// lib/lead-model-switch-runtime.js back (that edge would be a dependency cycle, and the switch's
// vocabulary stays owned by the switch). An unreachable engine is a REFUSAL, never a silent native
// fallback — the session must not be restarted on a model nobody picked.
//
// This module was extracted out of lib/lead-model-switch-runtime.js so that file's
// `createLeadModelSwitchRuntime` keeps its own-line budget (lint/file-size.config.json); behaviour is
// unchanged and the switch's public surface is untouched.

const { leadWireAgent } = require('./lead-wire-agent');

// `auto` is the ONE sentinel meaning "the engine picks the route"; it rides the existing
// route-id grammar (lib/session-model-action-preconditions.js ROUTE_ID_RE), so a DTO that already
// sends `route_id` needs no new public key for it.
const LEAD_AUTO_ROUTE = 'auto';

// The engine's refusal codes -> the KEY each one already uses in the switch's ROUTE_REFUSAL_MESSAGES
// (its existing copy, never new wording). An unmapped code still refuses, with its own reason and
// `route_invalid`'s copy. `identity_required` is this seam's own reason for a body naming no identity.
const AUTO_REFUSAL_MESSAGES = Object.freeze({
  identity_unknown: 'model_not_in_catalog',
  route_unavailable: 'route_invalid',
  pin_not_servable: 'route_invalid',
  unknown_purpose: 'route_invalid',
  catalog_unavailable: 'catalog_unavailable',
  route_invalid: 'route_invalid',
  identity_required: 'route_invalid',
});

// The sentence for one refusal reason, read out of the copy the caller handed in (`deps.refusals`).
function autoRefusalMessage(refusals, reason) {
  const copy = refusals && typeof refusals === 'object' ? refusals : {};
  const key = Object.hasOwn(AUTO_REFUSAL_MESSAGES, reason) ? AUTO_REFUSAL_MESSAGES[reason] : 'route_invalid';
  return copy[key];
}

// The refusal shape the switch's own HTTP entry uses (`refuse(400, code, extra)`), so an auto refusal
// is indistinguishable in shape from every other route refusal.
function autoRefusal(refusals, reason) {
  return { ok: false, status: 400, code: 'lead_route_invalid', reason, message: autoRefusalMessage(refusals, reason) };
}

/**
 * Ask the ONE engine which route serves `identityId` for THIS lead's wire under the
 * `lead:<agent>` purpose.
 *
 * @param {{requestMemdaData:Function, recordSessionDiagnostic:Function, refusals:object}} deps
 * @param {string} agent the lead's own agent id ('claude' | 'codex' | 'opencode' | 'dsh')
 * @param {{identity_id?:string, route?:string}} choice the requested choice (an absent route means 'auto')
 * @param {string} sessionId
 * @returns {Promise<{ok:true, routeId:string, model:string}|{ok:false, reason:string, message:string}>}
 */
async function resolveLeadAutoChoice(deps, agent, choice, sessionId) {
  const { requestMemdaData, recordSessionDiagnostic, refusals } = deps || {};
  const identityId = typeof choice?.identity_id === 'string' ? choice.identity_id.trim() : '';
  if (!identityId) return { ok: false, reason: 'identity_required', message: autoRefusalMessage(refusals, 'identity_required') };
  const pinned = typeof choice.route === 'string' ? choice.route.trim() : '';
  let answer = null;
  try {
    answer = await requestMemdaData('/api/models/choice/resolve', {
      method: 'POST',
      // `route: 'auto'` unless the choice named a registry id: the engine refuses
      // a pin whose row did not survive (`pin_not_servable`) rather than swapping it.
      body: { purpose: `lead:${leadWireAgent(agent)}`, identity_id: identityId, route: pinned || LEAD_AUTO_ROUTE },
    }, 8000);
  } catch (error) {
    // REPORT: an unreachable engine is a REFUSAL, never a silent native fallback -- the session must
    // not be restarted on a model nobody picked. The diagnostic carries the transport truth.
    recordSessionDiagnostic(sessionId, 'lead-auto-resolve-failed', {
      message: String(error && error.message || error).slice(0, 200),
      http_status: Number.isSafeInteger(error?.status) ? error.status : null,
    });
    return { ok: false, reason: 'catalog_unavailable', message: autoRefusalMessage(refusals, 'catalog_unavailable') };
  }
  // A resolver refusal arrives as a 200 `{ ok:false, code, excluded, offers }`; anything that
  // is not an explicit success is refused with its own code.
  if (!answer || answer.ok !== true) {
    const reason = typeof answer?.code === 'string' && answer.code ? answer.code : 'route_invalid';
    return { ok: false, reason, message: autoRefusalMessage(refusals, reason) };
  }
  const routeId = typeof answer.route === 'string' ? answer.route.trim() : '';
  const model = typeof answer.model === 'string' ? answer.model.trim() : '';
  // A success without a concrete pair is not an answer: refuse rather than pin an empty route.
  if (!routeId || !model) return { ok: false, reason: 'route_invalid', message: autoRefusalMessage(refusals, 'route_invalid') };
  // The engine's own reason (`route-rank.js`: `auto-failover-from:<provider_id>`,
  // `chosen.reason`) is recorded here, so WHY the lead left its preferred route is diagnosable from
  // ctm.log even though the public DTO has no field for it.
  recordSessionDiagnostic(sessionId, 'lead-auto-route-chosen', {
    identity_id: identityId, route_id: routeId, model,
    registry_id: typeof answer.registry_id === 'string' ? answer.registry_id : null,
    reason: typeof answer.chosen?.reason === 'string' ? answer.chosen.reason : '',
  });
  return { ok: true, routeId, model };
}

/**
 * Wrap the Lead switch's ONE public request entry. A body carrying an `identity_id` is resolved
 * through the engine and handed on as today's explicit `{ model_id, route_id }` pin; every other body
 * passes through untouched, byte for byte.
 *
 * @param {Function} dispatch the switch's own `request(sessionId, body)`
 * @param {{requestMemdaData:Function, getSessionInfo:Function, recordSessionDiagnostic:Function,
 *   refusals:object}} deps `refusals` is the switch's own ROUTE_REFUSAL_MESSAGES
 * @returns {Function} the wrapped `request(sessionId, body)`
 */
function withLeadAutoChoice(dispatch, deps) {
  const { getSessionInfo } = deps || {};
  return async (sessionId, body) => {
    if (!body || typeof body !== 'object' || Array.isArray(body) || !Object.hasOwn(body, 'identity_id')) {
      return dispatch(sessionId, body);
    }
    const info = typeof getSessionInfo === 'function' ? getSessionInfo(String(sessionId || '')) : null;
    // An unseen session is the request layer's own refusal (or its native rows); never resolve a route
    // for a session this runtime cannot read.
    if (!info) return dispatch(sessionId, body);
    const resolved = await resolveLeadAutoChoice(deps, info.agent, body, sessionId);
    if (!resolved.ok) {
      process.stderr.write(`[lead-model] auto route refused session=${String(sessionId).slice(0, 8)} reason=${resolved.reason}\n`);
      return autoRefusal(deps && deps.refusals, resolved.reason);
    }
    const { identity_id, ...rest } = body; // eslint-disable-line no-unused-vars
    return dispatch(sessionId, { ...rest, model_id: resolved.model, route_id: resolved.routeId });
  };
}

module.exports = {
  withLeadAutoChoice,
  resolveLeadAutoChoice,
  autoRefusal,
  autoRefusalMessage,
  LEAD_AUTO_ROUTE,
  AUTO_REFUSAL_MESSAGES,
};
