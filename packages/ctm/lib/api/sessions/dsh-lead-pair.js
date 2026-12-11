'use strict';

// The
// pair a DeepSeek Harness lead delegates on when it has nothing stored.
//
// A dsh lead has NO native lane at all: CTM
// cannot pin the model of dsh's own sub-agent tool, so Memda's bottom delegate rung for a dsh lead
// is `{lane:'inherit-lead'}` -- "run what the LEAD runs". That answer is a property of the LEAD's
// session row, and this module is the ONE place that reads it out into the `route_id`/`model_id`
// pair CTM projects onto `native_subagent_launch` for Memda's parent lookup.
//
// The pair is deliberately NARROW:
//   - `dsh` ONLY. The two fields are the dsh rung's own input; a claude/codex/opencode lead's
//     launch metadata is not this module's business, so any other harness answers `{}`.
//   - both halves or NEITHER. A pair with a blank, overlong or control-character half is no pair:
//     a blank string would read downstream as a real (empty) route, so a half-pair is dropped
//     whole -- Memda then refuses the rung (`lead_route_unknown`) instead of launching nothing.
//   - NEVER the token. `session._dshRoute` is a NON-ENUMERABLE in-memory `{token, alias, model}`
//     (lib/session-create/dsh-session.js, held out of every spread/JSON.stringify on purpose); only
//     `alias` and the model id may leave this module, so a proxy credential can never ride the
//     projection into Memda's process or its telemetry.
//
// The pair's id space: `alias` is the route-table row id `selectDshRoute` picked at create
// (lib/acp/dsh-route-patch.js) out of `oauth-proxy-supervisor.listWorkerRoutes()` -- the same feed
// `/api/models/providers` (Memda's delegate route listing) is built from. Memda therefore
// VALIDATES the pair against the live feed through its ordinary routed path; nothing here is
// trusted as a route.

// The SAME bounded-token rule parts/01-functions.js applies to every other projected field
// (`_boundedLaunchToken`, its one definition): trim, non-empty, at most `max` characters, no
// control characters. Deliberately identical -- the projection must not emit a value Memda's own
// sanitizer (llm/native-delegate-selection.js `_token`) would drop, and vice versa.
const MAX_TOKEN_LENGTH = 200;

function boundedLaunchToken(value, max = MAX_TOKEN_LENGTH) {
  if (typeof value !== 'string') return '';
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > max) return '';
  return /[\u0000-\u001f\u007f]/.test(trimmed) ? '' : trimmed;
}

/**
 * The lead's own live routed pair, for a DeepSeek Harness lead only. PURE.
 * @param {string} agent the session's normalized agent (`normalizeAgentType(session.agentType)`);
 *   anything other than `'dsh'` answers `{}`.
 * @param {object|null} session the live session row
 * @returns {{route_id:string, model_id:string}|{}} both keys or neither -- never
 *   `session._dshRoute.token`. An unreadable/absent route object answers `{}` (never a blank pair).
 */
function dshLeadPair(agent, session) {
  if (agent !== 'dsh' || !session || typeof session !== 'object' || Array.isArray(session)) return {};
  const route = session._dshRoute && typeof session._dshRoute === 'object' ? session._dshRoute : null;
  const routeId = boundedLaunchToken(route && route.alias);
  // The row's own `model_id` is the field every dsh session carries (dsh-session.js); the live
  // route object's `model` is the same deployment and is only read when the row has none.
  const modelId = boundedLaunchToken(session.model_id || (route && route.model));
  return routeId && modelId ? { route_id: routeId, model_id: modelId } : {};
}

module.exports = { dshLeadPair, boundedLaunchToken, MAX_TOKEN_LENGTH };
