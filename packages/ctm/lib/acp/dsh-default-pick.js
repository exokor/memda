'use strict';

//
// A new dsh (DeepSeek Harness) tab created with NO card pick runs the model the USER picked, not a
// vendor literal. Resolution order, first hit wins:
//
//   'card'            the create payload named a route alias and/or a model. Honoured verbatim, exactly
//                     as prepareDshRoute has always honoured it (the DeepSeek-first fallbacks never fire on this rung).
//   'default:dsh'     the user's stored dsh delegate default (Memda `default:dsh`), read from CTM's
//                     local mirror of Memda's ladder.
//   'default:claude'  when `default:dsh` is empty, borrow the user's Claude delegate pick.
//   'default:codex'   ... then the Codex one.
//   'heuristic'       nulls — dsh-route-patch.js's DeepSeek-first default, which stays the
//                     LAST rung and is never removed (an install with no stored picks is unchanged).
//
// There is one real limit and it is kept: pi-ai's Bearer path exists only on its built-in
// anthropic provider, so dsh needs an anthropic-messages route. A pref rung is therefore used ONLY
// when `lane === 'routed'` AND the row names a route that serves anthropic-messages with that exact
// model — the SAME two checks dsh-route-patch.js applies at launch (selectDshRoute + pickDeployment).
// Everything else — a native or inherit lane, a missing/empty (route, model) pair, an unknown or
// disabled route, an openai-*-only route, or a model the route does not serve on anthropic-messages —
// is SKIPPED and the next rung is tried. Never coerced: a pref row is never turned into a different
// route or a different model, and a rung that cannot serve dsh is silent, not a refusal.
//
// The resolver is PURE (no fs, no DB, no network): the caller passes the route feed and the pref rows
// in, so the whole order is unit-testable without a proxy or a Memda read.

const { selectDshRoute, pickDeployment, anthropicDeployments } = require('./dsh-route-patch');

// The stored rungs, in the order above. `key` is the mirror store's agent id (its `default:<agent>` scope);
// `source` is what the caller records on the session row.
const PREF_RUNGS = Object.freeze([
  Object.freeze({ key: 'dsh', source: 'default:dsh' }),
  Object.freeze({ key: 'claude', source: 'default:claude' }),
  Object.freeze({ key: 'codex', source: 'default:codex' }),
]);

function _nonEmptyString(value) {
  return typeof value === 'string' && value ? value : null;
}

// One pref rung -> the (routeAlias, model) pair it can serve dsh on, or null when it cannot. Pure.
function _rungPick(row, routes) {
  if (!row || typeof row !== 'object' || Array.isArray(row)) return null;
  // Only a ROUTED pick is a (route, model) pair dsh can be pointed at. A native pick names a
  // CLI-harness model and an inherit pick names nothing — neither is coerced onto a route.
  if (_nonEmptyString(row.lane) !== 'routed') return null;
  const routeAlias = _nonEmptyString(row.route_id);
  const model = _nonEmptyString(row.model);
  // A routed row without both halves is unusable (Memda refuses to store one): skip, never fill in.
  if (!routeAlias || !model) return null;
  const selected = selectDshRoute(routes, routeAlias);
  if (!selected.ok) return null;
  // The route exists, but this model must be served ON anthropic-messages. `pickDeployment`
  // with an explicit model is an exact match only — no DeepSeek fallback, no deployments[0].
  const deployment = pickDeployment(anthropicDeployments(selected.row), model);
  if (!deployment) return null;
  return { routeAlias, model: deployment.wireModelId };
}

/**
 * What a dsh create with no card pick should run.
 *
 * @param {{ cardRouteAlias?: string|null, cardModel?: string|null,
 *           prefs?: Record<'dsh'|'claude'|'codex', object>|null,
 *           routes?: Array<object>|null }} input
 *   `prefs` maps an agent id to the STORED row the mirror folds for it (`{lane, model, route_id, …}`).
 *   `routes` is the redacted route feed prepareDshRoute will use (oauth-proxy-supervisor
 *   `listWorkerRoutes()`).
 * @returns {{ routeAlias: string|null, model: string|null,
 *             source: 'card'|'default:dsh'|'default:claude'|'default:codex'|'heuristic' }}
 *   `routeAlias`/`model` are what the caller hands prepareDshRoute; both null on the 'heuristic' rung,
 *   where the DeepSeek-first default applies exactly as before this module existed.
 */
function resolveDshDefaultPick({ cardRouteAlias = null, cardModel = null, prefs = null, routes = null } = {}) {
  const alias = _nonEmptyString(cardRouteAlias);
  const model = _nonEmptyString(cardModel);
  // (a) the card is explicit — either half counts, and the other half keeps its existing meaning
  // (an alias alone still lets dsh-route-patch.js pick the route's model at launch).
  if (alias || model) return { routeAlias: alias, model, source: 'card' };
  const rows = prefs && typeof prefs === 'object' && !Array.isArray(prefs) ? prefs : {};
  for (const rung of PREF_RUNGS) {
    const pick = _rungPick(rows[rung.key], routes);
    if (pick) return { routeAlias: pick.routeAlias, model: pick.model, source: rung.source };
  }
  // (e) the last rung: no prefs at all -> dsh-route-patch.js's own DeepSeek-first default.
  return { routeAlias: null, model: null, source: 'heuristic' };
}

/**
 * The three stored per-agent DEFAULT rungs, read from CTM's local mirror of Memda's ladder
 * (`lib/storage/delegate-pref-mirror-store.js#fold` with NO session id answers `default:<agent>` — the
 * same call `lib/program/economy-wiring.js#storedDelegateDefault` makes). The mirror is the read path
 * this change fixes: a local, synchronous, last-known-good copy, so a create never waits on Memda and can
 * never be failed by it.
 *
 * Best-effort by contract: an absent store, an absent row, a row with no `effective` or a throw is
 * "no pref on that rung" — the next rung is tried and, failing all three, the DeepSeek heuristic runs.
 *
 * @param {{fold?: Function}|null} mirror `S.dbModule.delegatePrefMirror`
 * @returns {Record<string, object>} one entry per agent that HAS a stored default row
 */
function readMirrorDefaultPrefs(mirror) {
  const prefs = {};
  if (!mirror || typeof mirror.fold !== 'function') return prefs;
  for (const rung of PREF_RUNGS) {
    let folded = null;
    try {
      folded = mirror.fold({ agent: rung.key });
    } catch {
      /* expected: a torn/absent mirror table (or a not-yet-migrated database) is "no stored default" */
      folded = null;
    }
    const effective = folded && folded.effective;
    if (effective && typeof effective === 'object' && !Array.isArray(effective)) prefs[rung.key] = effective;
  }
  return prefs;
}

module.exports = { resolveDshDefaultPick, readMirrorDefaultPrefs, PREF_RUNGS };
