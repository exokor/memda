'use strict';

// Extracted out of
// mcp-server.js's memda_delegate_implementation handler (file-size ratchet, no behavior change):
// Memda, not CTM, is the ONE writer of the final delegate route/model pair.
// A caller can give neither, either, or both of {route, model}; this module
// turns whatever was given into a concrete {route, model} pair (or a
// fail-closed error) against a caller-supplied route listing -- never a raw
// CTM POST with a guessed pair. No brain, no http, no fs.

const { resolveWorkerModel, getEligibleRoutes } = require('./worker-model-resolver');
const { foldDelegateLadder } = require('./delegate-vendor-default');
// The built-in OAuth passthrough route name
// Owned by the route listing so the two can never drift; the
// resolver below serves any Claude model on it, mirroring CTM's `resolvedModel = model || DEFAULT_MODEL`.
const { ANTHROPIC_OAUTH_ROUTE } = require('./worker-routes-result');
// The identity grammar decides whether a phrase is an Anthropic (`anthropic/...`) identity --
// its maker is `anthropic` for both `claude-opus-5-5` and a spaced `claude opus 5.5`.
const { parsePhrase } = require('./model-id-grammar');
// The dsh bottom rung ('inherit-lead') is the only rung whose VALUE is a lookup, not a pair;
// its one resolver lives beside the lead projection it reads. No cycle: delegate-lead-prefs.js
// requires only ../brain/delegate-model-prefs-store and ./native-delegate-selection.
const { resolveInheritLead } = require('./delegate-lead-prefs');
// The one retry-time wording -- route-rank owns it, the
// delegate args error sentence reuses it. No cycle: route-rank requires
// nothing from this module.
const { retryPhrase } = require('./route-rank');
// The pure decision record this resolver attaches to every
// routed resolution. No sampler, no picker -- the champion is the folded ladder pair.
const { decideRouteRecord } = require('./delegate-router');
// The measured launch rung -- validated job input, the one active-rule read and the
// incumbent check. Pure: the caller injects the store read, so this file keeps its "no brain, no
// http, no fs" property for every call that carries no routing_job. `measuredRungForLaunch` is the
// SHARED resolution the HTTP read also uses (nothing here re-implements the fold or the incumbent check).
const { routingJobOf, measuredRungForLaunch } = require('./measured-rung');

const MAX_ELIGIBLE_ROUTES = 5;

// The exact-id shortcut is ONLY safe when the caller ALSO
// named `route` -- a caller who gave `model` alone (no `route`) must go through
// resolveWorkerModel()'s step (a') so its agent/routable eligibility filter and
// the default-route-or-model_ambiguous rule apply. Without a `route`, an
// exact id present on several eligible routes (e.g. the same model_id enabled on
// 5 provider rows) must NOT silently pick the first one it finds.
function isExactModelOnRoute(model, routes, route) {
  if (!route) return false;
  const list = Array.isArray(routes) ? routes : [];
  const row = list.find((r) => r && r.route === route);
  return Boolean(row && Array.isArray(row.models) && row.models.includes(model));
}

// The one origin-refusal sentence tail, shared by the stored-pick
// and default-rung branches so both read identically -- the route IS configured; this machine
// just cannot dial its origin -- and both name the origin and when it was probed.
function originRefusalClause(ex) {
  const origin = ex.origin || 'unknown';
  const checked = ex.checked_at ? `, checked ${ex.checked_at}` : '';
  return `cannot be reached from this machine (origin ${origin}${checked}) -- name a route this machine can reach, or pick one in the model picker`;
}

// Renders a resolver failure ({ok:false, code, candidates?|tried?})
// as a structured, readable tool error -- route ids and model ids only, never a
// provider name or credential. The caller throws this so handleMcpMessage's generic
// tools/call catch (mcp-server.js's `case 'tools/call'`) renders it `isError:true`
// with the JSON body as the error text, instead of a plain "Error: <message>" string.
// route_unavailable joins model_unknown/
// model_ambiguous -- an identity known from the phrase, but every one of its
// routes was excluded (circuit open, throttled, not servable, or an unnamed
// variant/gateway). The excluded[]/offers[] detail travels with the error so
// the lead can see WHY and, if it chooses to, name an offer explicitly.
function delegateArgsError(code, payload) {
  const safe = payload && typeof payload === 'object' ? payload : {};
  let detail;
  if (code === 'model_ambiguous') {
    const count = Array.isArray(safe.identities) ? safe.identities.length : (Array.isArray(safe.candidates) ? safe.candidates.length : 0);
    detail = `Model phrase matched ${count} ${Array.isArray(safe.identities) ? 'identity' : 'route/model'} candidates -- pass a more specific route or model id`;
  } else if (code === 'route_unavailable') {
    detail = `Model identity ${safe.identity_id || ''} has no healthy route right now -- see excluded[] for why, or name one of offers[] explicitly`;
  } else if (code === 'default_route_not_servable') {
    const route = safe.default && safe.default.route ? safe.default.route : '';
    // A route_unavailable cause means the stored default route id is not in the
    // worker route feed at all (gone/not configured or carrying no enabled
    // models) -- say that, not "cannot serve agent X" (which reads as a
    // serve-time refusal of a route that exists).
    // An ORIGIN refusal is a third, different truth --
    // the route IS configured and served, this machine just cannot dial its
    // origin -- so it gets its own sentence rather than the "not in the feed" one.
    const ex = Array.isArray(safe.excluded) ? safe.excluded[0] : null;
    const originClause = ex && ex.reason === 'origin_unreachable' ? originRefusalClause(ex) : null;
    detail = originClause
      ? `The default route ${route} ${originClause}`
      : safe.cause === 'route_unavailable'
        ? `The default route ${route} is unavailable right now (not in the worker route feed: no enabled models or not configured) -- name one of eligible[] as route/model`
        : `The default route ${route} cannot serve agent ${safe.agent || ''} -- name one of eligible[] as route/model`;
  } else if (code === 'delegate_pref_unresolvable') {
    const pref = safe.pref || {};
    // The stored pick hit the health gate -- the sentence
    // says WHY (open circuit / throttled) and WHEN (retry time), then points
    // at the picker or an explicit model in the call. Same cause code as a
    // gone route, so every existing consumer's `cause === 'route_unavailable'`
    // branch already renders it.
    const ex = Array.isArray(safe.excluded) ? safe.excluded[0] : null;
    if (safe.cause === 'route_unavailable' && pref.route_id && ex && (ex.reason === 'circuit_open' || ex.reason === 'throttled')) {
      detail = `The stored ${safe.source || ''} delegate route "${pref.route_id}" ${ex.reason === 'throttled' ? 'is throttled' : 'has an open circuit'} (${retryPhrase(ex.retry_after_ms)}) -- wait, pick another route in the model picker, or name a model in the call`;
    } else if (safe.cause === 'route_unavailable' && pref.route_id && ex && ex.reason === 'origin_unreachable') {
      // The route IS configured -- this machine cannot dial
      // its origin. The "no longer configured" sentence below would be a lie here, and
      // the lead needs to know WHICH origin and when it was probed.
      detail = `The stored ${safe.source || ''} delegate route "${pref.route_id}" ${originRefusalClause(ex)}`;
    } else if (safe.cause === 'route_unavailable' && pref.route_id) {
      // A gone pref route_id names the route, not a model phrase -- the sentence
      // points at the picker where that id was written, never at a re-resolved model.
      detail = `The stored ${safe.source || ''} delegate route "${pref.route_id}" is no longer configured -- pick another route in the model picker, or name a model in the call`;
    } else {
      detail = `The stored ${safe.source || ''} delegate model "${pref.model || ''}" cannot be used (${safe.cause || 'unresolved'}) -- pick another delegate model, or name a model in the call`;
    }
  } else if (code === 'native_delegate_harness_mismatch') {
    // A dsh lead with nothing stored
    // inherits its OWN live routed pair -- and when that pair cannot be read there is nothing to
    // launch: no model is substituted, no vendor rung is borrowed. The sentence is the
    // native-selection module's own (DSH_ROUTED_ONLY_NEXT_STEP), so both dsh refusals read alike.
    detail = safe.next_step || 'Name route/model (or route alone) to run an explicitly routed claude/codex worker.';
  } else {
    detail = 'Model phrase matched no eligible route or registry model for this agent';
  }
  const body = { error: code, detail };
  if (Array.isArray(safe.candidates)) body.candidates = safe.candidates;
  if (Array.isArray(safe.identities)) body.identities = safe.identities;
  if (Array.isArray(safe.suggestions)) body.suggestions = safe.suggestions;
  if (Array.isArray(safe.tried)) body.tried = safe.tried;
  if (safe.identity_id) body.identity_id = safe.identity_id;
  if (safe.source) body.source = safe.source;
  if (code === 'delegate_pref_unresolvable') {
    body.cause = safe.cause;
    body.pref = safe.pref;
  }
  if (code === 'native_delegate_harness_mismatch') {
    // The same three fields the native-selection refusal carries (native-delegate-selection.js
    // nativeSelectionRefusalError), so a caller branching on the code sees one shape either way.
    if (typeof safe.reason === 'string') body.reason = safe.reason;
    if (typeof safe.configured_agent === 'string') body.configured_agent = safe.configured_agent;
    if (typeof safe.next_step === 'string') body.next_step = safe.next_step;
  }
  if (Array.isArray(safe.excluded)) body.excluded = safe.excluded;
  if (Array.isArray(safe.offers)) body.offers = safe.offers;
  if (code === 'default_route_not_servable') {
    body.agent = safe.agent;
    body.default = safe.default;
    body.eligible = Array.isArray(safe.eligible) ? safe.eligible : [];
    // The resolver's cause ('route_unavailable' when the stored default route
    // id is not in the feed) travels with the error so a caller can branch on
    // it -- only ever a non-empty string, never a null/undefined key.
    if (typeof safe.cause === 'string' && safe.cause) body.cause = safe.cause;
  }
  return new Error(JSON.stringify(body));
}

// CTM's POST /api/sessions/delegate
// 503 route_throttled body carries reason/retry_after_ms/until/recent_throttles/route (worker-
// admission.js's admit() result, DelegateError.extra in CTM's delegate-
// worker.js) -- the skill templates tell the lead to report these, but the generic
// tools/call catch in mcp-server.js only ever renders `err.message` as plain text, dropping
// everything else on `err.body`. Same rendering idiom as delegateArgsError above (a
// structured JSON body as the Error's message, so handleMcpMessage's existing catch-all
// turns it into `isError:true` text the lead can JSON.parse): the caller
// (mcp-server.js's memda_delegate_implementation) catches the CTM error and rethrows
// through this instead of letting the bare `<code>: <detail>` message escape alone.
function routeThrottledError(body) {
  const safe = body && typeof body === 'object' ? body : {};
  const out = {
    error: 'route_throttled',
    detail: safe.detail || 'route is held (throttled or quota)',
    reason: ['recent_429s', 'provider_retry_after', 'quota_held'].includes(safe.reason) ? safe.reason : 'unknown',
    retry_after_ms: typeof safe.retry_after_ms === 'number' ? safe.retry_after_ms : null,
    until: typeof safe.until === 'string' ? safe.until : null,
    recent_throttles: Number.isInteger(safe.recent_throttles) ? safe.recent_throttles : 0,
    route: typeof safe.route === 'string' ? safe.route : '',
  };
  return new Error(JSON.stringify(out));
}

// CTM's
// proxy_unready / route_registry_unavailable 503 now carries a `hold` episode (DelegateError.extra
// -> lib/api/sessions.js's spread), and it is the ONE thing that turns a refusal into a wait: the
// delegate skill tells the lead to `memda_worker_wait({route: hold.route})` while `fallback_now`
// is false, then fall back to the native lane. Same rendering idiom as routeThrottledError (a
// structured JSON body as the Error's message, so mcp-server.js's catch-all renders `isError:true`
// text the lead can JSON.parse). Every hold field is validated one by one; anything invalid
// (a wrong type, an unknown reason, a missing field) becomes null rather than being dropped, so
// the parsed object always has the full shape.
function proxyHoldError(code, body) {
  const safe = body && typeof body === 'object' ? body : {};
  const raw = safe.hold && typeof safe.hold === 'object' ? safe.hold : {};
  const hold = {
    route: typeof raw.route === 'string' ? raw.route : null,
    reason: ['port_held', 'proxy_down', 'registry_unavailable', 'proxy_unready'].includes(raw.reason) ? raw.reason : null,
    since: typeof raw.since === 'string' ? raw.since : null,
    held_ms: typeof raw.held_ms === 'number' ? raw.held_ms : null,
    fallback_after_ms: typeof raw.fallback_after_ms === 'number' ? raw.fallback_after_ms : null,
    fallback_at: typeof raw.fallback_at === 'string' ? raw.fallback_at : null,
    fallback_now: typeof raw.fallback_now === 'boolean' ? raw.fallback_now : null,
    detail: typeof raw.detail === 'string' ? raw.detail : null,
  };
  return new Error(JSON.stringify({ error: code, detail: typeof safe.detail === 'string' ? safe.detail : '', hold }));
}

// A brief refused before any worker exists (brief_references_missing_paths /
// brief_placeholder_unknown) -- relay the code plus missing[]/placeholders[] from the CTM body.
function briefRefusalError(err) {
  const b = err && err.body && typeof err.body === 'object' ? err.body : {};
  const out = { error: err.code, detail: String(b.detail || err.detail || '') };
  if (Array.isArray(b.missing)) out.missing = b.missing;
  if (Array.isArray(b.placeholders)) out.placeholders = b.placeholders;
  return Object.assign(new Error(JSON.stringify(out)), { code: err.code, missing: out.missing, placeholders: out.placeholders });
}

// The ONE health gate for every routed
// resolution. Returns null when the route may launch, else the excluded[] row
// for it -- the same {registry_id, reason, retry_after_ms} shape the identity
// tier's rankRoutesForIdentity already emits for the phrase lane, so the
// /delegate skill renders both identically. A circuit answered open with a DUE
// probe passes (the delegation IS the half-open trial; the MCP handler reserves
// the probe once the launch is underway). A missing/null identityCtx (brain
// unavailable -- the existing best-effort contract at mcp-server.js:349-353)
// means no gate, never a throw.
function routeHealthRefusal(route, model, identityCtx) {
  if (!identityCtx) return null;
  const circuit = typeof identityCtx.circuitFor === 'function' ? identityCtx.circuitFor(route, model) : null;
  if (circuit && circuit.open && circuit.probe_due !== true) {
    return { registry_id: route, reason: 'circuit_open', retry_after_ms: circuit.retry_after_ms ?? null };
  }
  const admission = typeof identityCtx.admissionFor === 'function' ? identityCtx.admissionFor(route) : null;
  if (admission && admission.throttled) {
    return { registry_id: route, reason: 'throttled', retry_after_ms: admission.retry_after_ms ?? null };
  }
  return null;
}

// The second input to the health gate -- the box's OWN origin verdict for the stored
// pick's route. Only an explicit `unreachable`/`no_server` refuses; `unknown`, a missing row, or no
// availability at all is "no gate" (the delegation may still fail later as upstream_unready, which
// is the earlier behaviour). Explicit `model`/`route` arguments never pass through here.
function originReachabilityRefusal(route, availability) {
  const row = availability && Array.isArray(availability.routes) ? availability.routes.find((r) => r && r.id === route) : null;
  if (!row || (row.reach !== 'unreachable' && row.reach !== 'no_server')) return null;
  return { registry_id: route, reason: 'origin_unreachable', origin: row.origin || null, reach: row.reach, checked_at: availability.checkedAt || null };
}

// Is the CHAMPION -- the pair
// the folded ladder (`resolveDelegateArgs`' own `champion`) names -- servable right now? CTM's gate
// needs the answer for the one basis a lead cannot author: an override that is the champion's own
// remedy. PURE: it decides from the same `identityCtx` the resolver's health gate reads, plus a
// caller-supplied `nativeRefused` (the lead's own pin verdict, which only the native-selection guard
// can answer). A routed champion with a non-null `routeHealthRefusal` is unservable; a NATIVE champion
// (no route at all) is unservable exactly when the lead's pin refuses it. The third arm -- the
// champion harness CLI absent on this box -- is a CTM-side readiness fact and is NOT claimed here.
// @param {{champion?:{route?:string|null,model?:string|null}, identityCtx?:object|null, nativeRefused?:boolean}} input
// @returns {boolean}
function championServable({ champion, identityCtx, nativeRefused } = {}) {
  const champ = champion && typeof champion === 'object' ? champion : {};
  const route = typeof champ.route === 'string' ? champ.route.trim() : '';
  if (!route) return nativeRefused !== true;
  const model = typeof champ.model === 'string' ? champ.model : '';
  return routeHealthRefusal(route, model, identityCtx) === null;
}

// CTM refused an unbased override with 409 `override_unbased`. Relay its code, message
// and champion -- the same idiom as `briefRefusalError` -- so the lead reads WHY and what to do next
// (omit model/route, or ask) instead of a bare `code: detail` string.
function overrideUnbasedError(err) {
  const body = err && err.body && typeof err.body === 'object' ? err.body : {};
  const champion = body.champion && typeof body.champion === 'object'
    ? { route: typeof body.champion.route === 'string' ? body.champion.route : '', model: typeof body.champion.model === 'string' ? body.champion.model : '' }
    : null;
  const out = { error: 'override_unbased', message: String(body.message || err && err.detail || '') };
  if (champion) out.champion = champion;
  return Object.assign(new Error(JSON.stringify(out)), { code: 'override_unbased', champion });
}

// One offer per ROUTE (never one per model), at most MAX_ELIGIBLE_ROUTES, ordered so a lead
// can pick from the top: keyed before keyless, direct providers before gateway integration rows,
// then route id. A route has no per-route default model (only the per-agent default delegate
// pref names one, and it is the route we are here because it cannot serve), so an offer carries
// `model: ''` plus up to 3 of the route's own model ids for the lead to choose from.
// With an identityCtx the gate runs here too -- an offer is
// text the lead may name back, and a sick offer would round-trip to the same
// refusal. With no ctx the function behaves exactly as before.
function eligibleRouteOffers(listing, agent, identityCtx = null) {
  const seen = new Set();
  const rows = getEligibleRoutes(listing.routes, agent).filter((row) => {
    if (seen.has(row.route) || row.models.length === 0) return false;
    seen.add(row.route);
    return true;
  }).filter((row) => routeHealthRefusal(row.route, row.model || (row.models && row.models[0]) || '', identityCtx) === null)
    // An offer the box's own origin probe calls unreachable is not an
    // offer -- naming it back would round-trip to the same refusal.
    .filter((row) => originReachabilityRefusal(row.route, identityCtx && identityCtx.availability) === null);
  const keyed = (row) => row.has_credential !== false;
  const rank = (row) => (keyed(row) ? 0 : 2) + (row.gateway === true ? 1 : 0);
  rows.sort((a, b) => rank(a) - rank(b) || (a.route < b.route ? -1 : a.route > b.route ? 1 : 0));
  const defaultRoute = listing.default && listing.default.route;
  return rows.slice(0, MAX_ELIGIBLE_ROUTES).map((row) => {
    const configured = row.route === defaultRoute && listing.default.model;
    const why = [`serves ${agent}`, keyed(row) ? 'has a key' : 'no key', row.gateway === true ? 'gateway' : 'direct'];
    const out = { route: row.route, model: configured || '', identity_id: row.identity_id || null };
    if (!configured) {
      out.models = row.models.slice(0, 3);
      why.push('no default model on this route');
    }
    return { ...out, reason: why.join('; ') };
  });
}

// The refusal a pinned path returns when the health gate
// answered no -- the route_unavailable shape the phrase lane already emits,
// with offers[] filtered by the same ctx and the listing row's
// identity_id when it carries one.
function unavailableRoute(route, listing, agent, identityCtx, refusal) {
  const row = listing.routes.find((r) => r.route === route) || {};
  return {
    ok: false,
    code: 'route_unavailable',
    identity_id: row.identity_id || null,
    excluded: [refusal],
    offers: eligibleRouteOffers(listing, agent, identityCtx),
  };
}

// Is this a model the built-in OAuth route may
// run? Only Anthropic/Claude ids: an explicit `claude-*` id, or a phrase the identity grammar
// resolves to the `anthropic` maker (so "claude opus 5.5" counts too). Never a prefix-match on
// another vendor's id, and never a guess -- an unparseable phrase is simply not Anthropic.
function isAnthropicModelId(model) {
  if (typeof model !== 'string' || !model.trim()) return false;
  if (/^claude-/i.test(model.trim())) return true;
  try {
    const parsed = parsePhrase(model);
    return Boolean(parsed && parsed.identity && parsed.identity.maker === 'anthropic');
  } catch (err) {
    /* HANDLE: an unparseable phrase is not an Anthropic model id -- refuse, never throw */
    return false;
  }
}

// The built-in `anthropic-oauth` route launches a Claude worker on the CLI's own login (no
// proxy env), so CTM accepts ANY model on it (`resolvedModel = model || DEFAULT_MODEL`). It is "not
// a model_providers row", so there is no identity map to pin against -- this resolves the pair
// directly: the caller's own Claude model, or the built-in default when none was named. The alias
// row's `agents` still gates the HARNESS (a codex/dsh agent is refused, as today), and a
// non-Anthropic model is refused with the existing route_unavailable shape. A model is never
// substituted silently.
function resolveBuiltInAliasPair(agent, model, listing, identityCtx) {
  const routes = Array.isArray(listing.routes) ? listing.routes : [];
  const row = routes.find((r) => r && r.route === ANTHROPIC_OAUTH_ROUTE);
  const agents = row && Array.isArray(row.agents) && row.agents.length ? row.agents : ['claude'];
  if (!agents.includes(agent)) {
    return unavailableRoute(ANTHROPIC_OAUTH_ROUTE, listing, agent, identityCtx, { registry_id: ANTHROPIC_OAUTH_ROUTE, reason: 'not_servable' });
  }
  if (model && !isAnthropicModelId(model)) {
    return unavailableRoute(ANTHROPIC_OAUTH_ROUTE, listing, agent, identityCtx, { registry_id: ANTHROPIC_OAUTH_ROUTE, reason: 'model_not_anthropic' });
  }
  const resolvedModel = model || (row && (row.model || (row.models && row.models[0]))) || null;
  if (!resolvedModel) {
    return unavailableRoute(ANTHROPIC_OAUTH_ROUTE, listing, agent, identityCtx, { registry_id: ANTHROPIC_OAUTH_ROUTE, reason: 'no_default_model' });
  }
  // The health gate runs on this path too, against the resolved model -- an open,
  // not-due circuit on the alias is still a refusal with the retry time.
  const refusal = routeHealthRefusal(ANTHROPIC_OAUTH_ROUTE, resolvedModel, identityCtx);
  if (refusal) return unavailableRoute(ANTHROPIC_OAUTH_ROUTE, listing, agent, identityCtx, refusal);
  const circuit = identityCtx && typeof identityCtx.circuitFor === 'function' ? identityCtx.circuitFor(ANTHROPIC_OAUTH_ROUTE, resolvedModel) : null;
  const out = { ok: true, route: ANTHROPIC_OAUTH_ROUTE, model: resolvedModel };
  // A DUE probe passed the gate -- this delegation is the half-open trial.
  if (circuit && circuit.open && circuit.probe_due === true) out.probe_due = true;
  return out;
}

// The pre-precedence resolver, unchanged except the health gate:
// turns a given {route, model} (either, or both) into a concrete pair against
// the route listing. Returns the resolver's own error shapes.
function resolveRoutedPair(agent, route, model, listing, registryModels, identityCtx) {
  if (model && isExactModelOnRoute(model, listing.routes, route)) {
    // `route` was ALSO given and its own `models` already
    // contains this exact id -- pass through unchanged, no resolver call.
    // The health gate now runs BEFORE the pass-through -- an open,
    // not-due circuit on the pinned pair is a refusal with the retry time.
    const refusal = routeHealthRefusal(route, model, identityCtx);
    if (refusal) return unavailableRoute(route, listing, agent, identityCtx, refusal);
    const circuit = identityCtx && typeof identityCtx.circuitFor === 'function' ? identityCtx.circuitFor(route, model) : null;
    const out = { ok: true, route, model };
    // A DUE probe passed the gate -- this delegation is the half-open
    // trial. Only ever `probe_due: true`; absent otherwise so every existing
    // deepEqual on the ok shape stays byte-identical.
    if (circuit && circuit.open && circuit.probe_due === true) out.probe_due = true;
    return out;
  }

  // The built-in alias serves any Claude model -- handled AFTER the exact-id shortcut
  // above (a pair already on the alias row passes through byte-identically, whatever the harness)
  // and BEFORE the phrase/identity lane (which has no rows for the alias).
  if (route === ANTHROPIC_OAUTH_ROUTE) {
    return resolveBuiltInAliasPair(agent, model, listing, identityCtx);
  }

  if (model) {
    // `model` is a phrase, OR an exact id given WITHOUT a
    // `route` -- both go through resolveWorkerModel() so its agent/routable
    // filter and the default-route-or-model_ambiguous rule apply; never a
    // silent first-match pick across several routes carrying the same id.
    // Restricted to `route` when one was also given (and didn't already match above).
    const candidateRoutes = route ? listing.routes.filter((row) => row.route === route) : listing.routes;
    const resolved = resolveWorkerModel(model, {
      routes: candidateRoutes,
      registryModels,
      default: listing.default,
      agent,
      ...(identityCtx || {}),
      routeId: route || null,
    });
    if (!resolved.ok) return resolved;
    // Pass identity_id/chosen.reason/offers through
    // when the resolver's identity tier produced them (matched_by 'identity');
    // an exact route/model/family/display_name match carries none of these.
    const out = { ok: true, route: resolved.route, model: resolved.model };
    if (resolved.matched_by === 'identity') {
      out.identity_id = resolved.identity_id;
      out.chosen = resolved.chosen;
      out.offers = resolved.offers;
    }
    return out;
  }

  // `route` given alone -- that route's own default model.
  const row = listing.routes.find((x) => x.route === route);
  const routeOnlyModel = row ? (row.model || (row.models && row.models[0]) || '') : '';
  // The health gate runs on the route-only path too, against the
  // row's own default model.
  const refusal = routeHealthRefusal(route, routeOnlyModel, identityCtx);
  if (refusal) return unavailableRoute(route, listing, agent, identityCtx, refusal);
  return { ok: true, route, model: routeOnlyModel };
}

// A stored pick that does not resolve is an error naming its rung -- never a silent fallback to
// the next rung down: the user chose it, so they hear that it no longer works.
function unresolvablePref(effective, cause, detail) {
  return {
    ok: false,
    code: 'delegate_pref_unresolvable',
    source: effective.source,
    cause,
    pref: { lane: effective.lane, model: effective.model, route_id: effective.route_id },
    ...detail,
  };
}

// The effective stored/vendor rung when the call named no route or model.
function resolveFromEffectivePref(effective, agent, listing, registryModels, identityCtx) {
  const { source } = effective;
  // The rung's effort ('' = the model's own default) rides along only when set.
  const effort = effective.effort ? { effort: effective.effort } : {};
  if (effective.lane === 'native') return { ok: true, lane: 'native', model: effective.model, source, ...effort };
  // "Same as lead": Claude spawns with model inherit; Codex spawns without a model.
  if (effective.lane === 'inherit') return { ok: true, lane: 'native', model: agent === 'codex' ? null : 'inherit', source };

  const routeId = effective.route_id || undefined;
  const routeRow = routeId ? listing.routes.find((r) => r.route === routeId) : null;
  if (routeRow && Array.isArray(routeRow.agents) && !routeRow.agents.includes(agent)) {
    if (source === 'default') {
      return {
        ok: false, code: 'default_route_not_servable', source, agent,
        default: { route: routeId, model: effective.model, agents: routeRow.agents },
        eligible: eligibleRouteOffers(listing, agent, identityCtx),
      };
    }
    return unresolvablePref(effective, 'route_not_servable', { agent });
  }
  // A pref route id is an exact provider id written by the picker -- a route that is
  // gone is refused with offers, never re-matched through the phrase pin tiers.
  if (routeId && !routeRow) {
    const offers = eligibleRouteOffers(listing, agent, identityCtx);
    const excluded = [{ registry_id: routeId, reason: 'route_not_found', tried: ['route_id'] }];
    if (source === 'default') {
      return {
        ok: false, code: 'default_route_not_servable', source, agent, cause: 'route_unavailable',
        default: { route: routeId, model: effective.model, agents: [] },
        eligible: offers,
      };
    }
    return unresolvablePref(effective, 'route_unavailable', { excluded, offers });
  }
  // The stored pick's route exists and serves the agent, but this
  // machine's own origin probe says it cannot be reached -- refuse NOW with the same
  // route_unavailable shape (and offers[] filtered by the same verdict), instead of
  // letting CTM die later as a raw 503 upstream_unready, after launch work. The
  // explicit path (resolveRoutedPair with caller-given route/model) never reaches here.
  const originRefusal = originReachabilityRefusal(routeId, identityCtx && identityCtx.availability);
  if (originRefusal) {
    if (source === 'default') {
      return {
        ok: false, code: 'default_route_not_servable', source, agent, cause: 'route_unavailable',
        default: { route: routeId, model: effective.model, agents: [] },
        // Carry the WHY (this machine cannot reach the origin) and the
        // origin itself -- without it the sentence could only say "unavailable right now",
        // and the lead could not tell an unreachable origin from a route gone from the feed.
        excluded: [originRefusal],
        eligible: eligibleRouteOffers(listing, agent, identityCtx),
      };
    }
    return unresolvablePref(effective, 'route_unavailable', { excluded: [originRefusal], offers: eligibleRouteOffers(listing, agent, identityCtx) });
  }
  const resolved = resolveRoutedPair(agent, routeId, effective.model, listing, registryModels, identityCtx);
  if (!resolved.ok) {
    const { ok: _ok, code, ...detail } = resolved;
    return unresolvablePref(effective, code, detail);
  }
  // A routed Codex worker has no effort control.
  return { ...resolved, lane: 'routed', source, ...(agent === 'codex' ? {} : effort) };
}

/**
 * Attach this resolution's decision record — `route_decision`
 * ({ source, reason, chosen_reason, champion, chosen }) — and make `chosen.reason` start with
 * `champion`/`override`. An identity-tier reason ('pinned', 'pinned:model', …) is moved
 * into the parenthetical, never overwritten. A refusal (ok:false) is not a decision: it is returned
 * untouched, so nothing downstream can read a record for a launch that never happened.
 */
function withRouteDecision(resolved, { champion, explicit, routeReason, rule = null }) {
  if (!resolved || resolved.ok !== true) return resolved;
  const identityReason = resolved.chosen && typeof resolved.chosen.reason === 'string' ? resolved.chosen.reason : '';
  const decision = decideRouteRecord({
    champion,
    chosen: { route: resolved.route, model: resolved.model, reason: identityReason },
    explicit,
    routeReason,
    rule,
  });
  resolved.chosen = { ...(resolved.chosen || {}), reason: decision.chosen_reason };
  resolved.route_decision = decision;
  return resolved;
}

// The launch's OWN `routing_job`, normalised once by the shared rung module. A
// malformed one is IGNORED — `warning` is the `routing_job_warning` the result carries — so a caller
// that mistypes a role can never make a delegate call throw, and a valid one with the flag off
// (`MEMDA_MEASURED_ROUTING=0`) resolves exactly as it did before the rung existed.
function _routingJobOf(args) {
  return routingJobOf(args ? args.routing_job : undefined);
}

/**
 * The measured rung for this launch — the measured VALUE the fold inserts, the
 * DECISION fact the record reports and the warning an ignored `routing_job` earns.
 * Consulted only for a stored-pick launch (a call that names its own route/model never reads a rule),
 * only with the flag on, and only when the caller injected the store read. Delegates to
 * measured-rung.js#measuredRungForLaunch so the resolver and CTM's HTTP read share one path.
 */
function _measuredRungFor({ args, prefs, agent, listing, identityCtx, deps }) {
  return measuredRungForLaunch({
    routingJobRaw: args ? args.routing_job : undefined,
    prefs,
    agent,
    listing,
    listActiveNotes: deps && typeof deps.listActiveNotes === 'function' ? deps.listActiveNotes : null,
    servable: ({ champion }) => championServable({ champion, identityCtx }),
  });
}

/**
 * Precedence: a route/model named in the
 * call > the lead's session pick > the default for its agent > the vendor default. Every success
 * names its rung as `source` ('explicit' | 'session' | 'default' | 'vendor') and its `lane`.
 *
 * `prefs.agent` is the
 * LEAD's own agent (what readLeadDelegatePrefs resolved the parent session row to). It keys the
 * LADDER; `args.agent` stays the worker HARNESS every resolved pair is checked against, so an
 * OpenCode lead's stored default:opencode/session pick still launches a claude-code or codex-cli
 * worker. An absent/unrecognized prefs.agent keeps today's derivation from args.agent exactly.
 *
 * A dsh lead folds `'dsh'` (so its
 * own default:dsh/session rung is read) and its bottom rung is the `'inherit-lead'` lane, which
 * this function resolves to the LEAD's own live routed pair through resolveInheritLead() and then
 * hands to the ordinary routed path -- never a vendor literal, and never a bypass of route
 * validation. An unreadable pair is the refusal `native_delegate_harness_mismatch` /
 * `lead_route_unknown`, so no model is ever substituted.
 * @param {{route?:string, model?:string, agent?:'claude'|'codex'}} args   caller-given delegate args
 * @param {{default:{route,model}, routes:Array}} listing   buildWorkerRoutesResult() shape
 * @param {Array} [registryModels]   GET /api/models/registry rows, forwarded to resolveWorkerModel
 * @param {object} [identityCtx]   resolveWorkerModel's identity-tier ctx
 * @param {{session?:object|null, default?:object|null, agent?:'claude'|'codex'|'opencode'|'dsh',
 *   nativeSubagentLaunch?:object|null}} [prefs]
 *   stored delegate_model_prefs rows (+ the lead agent that keys them, and the lead's own
 *   projection -- `nativeSubagentLaunch`, read only by the dsh inherit-lead rung)
 * @param {{listActiveNotes?:Function}} [deps]   the measured rung's ONE store read,
 *   injected (the caller binds it to its own brain handle) so this module stays brain-free. Absent,
 *   or with no `routing_job` on the call, the rung never fires.
 * @returns {{ok:true, lane:'routed', route, model, source, chosen, route_decision}
 *   | {ok:true, lane:'native', model, source}
 *   | {ok:false, code:'model_unknown'|'model_ambiguous'|'route_unavailable'|'default_route_not_servable'|'delegate_pref_unresolvable'|'native_delegate_harness_mismatch', ...}}
 */
function resolveDelegateArgs(args, listing, registryModels, identityCtx, prefs, deps) {
  const agent = args && args.agent === 'codex' ? 'codex' : 'claude';
  // The ladder is the LEAD's; the harness is the WORKER's. An OpenCode lead folds
  // default:opencode (or its own session rung) while the resolved worker harness stays claude/codex.
  // A dsh lead folds ITS own ladder the same way: its bottom rung is 'inherit-lead'.
  const ladderAgent = prefs && (prefs.agent === 'codex' || prefs.agent === 'claude' || prefs.agent === 'opencode' || prefs.agent === 'dsh')
    ? prefs.agent : agent;
  const route = args && args.route;
  const model = args && args.model;
  const routeReason = args && typeof args.route_reason === 'string' ? args.route_reason : '';
  // The measured rung, resolved BEFORE the fold that carries it -- a stored-pick
  // launch only. It is null for every call that names its own route/model and for every call whose
  // routing_job is absent.
  const rung = (!route && !model)
    ? _measuredRungFor({ args, prefs, agent: ladderAgent, listing, identityCtx, deps })
    : { measured: null, rule: null, warning: _routingJobOf(args).warning };
  // The folded ladder pair IS the champion (the stored pick), whether or not the call overrode it.
  // With a measured rung resolved, the fold includes it, so a rule WIN is what the champion names.
  const folded = foldDelegateLadder(prefs, ladderAgent, { measured: rung.measured }).effective;
  // The record's rule fact says whether the rule's rung WON, not merely that it
  // resolved. A session/class pick above it (or the dsh inherit-lead bottom rung) keeps the record on
  // that pick -- `source` stays the actual winner -- while a resolution that lost its own rung reports
  // no skip, because nothing was skipped: the ladder simply preferred a higher rung.
  const rule = rung.rule && rung.rule.applied === true && folded.source !== 'rule'
    ? { key: rung.rule.key, applied: false, skip_reason: null }
    : rung.rule;
  // The ONE rung that is a question rather than a pair -- "run what the LEAD runs", answered
  // from the lead's own projection. Its answer is the champion too, because "the lead's own pair" is
  // exactly the pick that won; there is no second, stored pair being overridden.
  const inherited = folded.lane === 'inherit-lead'
    ? resolveInheritLead({ leadSession: prefs && prefs.nativeSubagentLaunch })
    : null;
  const effective = inherited && inherited.ok ? inherited : folded;
  const champion = { route: effective.route_id || null, model: effective.model || null };

  if (!route && !model) {
    // The refusal is returned BEFORE the listing is consulted: the lead's route is unknown, so there
    // is no pair to validate and no model to offer -- never a fallback to another vendor's rung.
    if (inherited && effective !== inherited) return inherited;
    const resolved = withRouteDecision(
      resolveFromEffectivePref(effective, agent, listing, registryModels, identityCtx),
      { champion, explicit: false, routeReason, rule },
    );
    return _withJobWarning(resolved, rung.warning);
  }
  // A call that named its own route/model never consults the rung: its pair is the caller's, and the
  // champion stays what the FOLD said (unresolved for an unreadable inherit-lead pair), never a pair
  // the lead's own session could not supply.
  const resolved = resolveRoutedPair(agent, route, model, listing, registryModels, identityCtx);
  const withDecision = withRouteDecision(resolved.ok ? { ...resolved, lane: 'routed', source: 'explicit' } : resolved, { champion, explicit: true, routeReason });
  return _withJobWarning(withDecision, rung.warning);
}

// An ignored/malformed `routing_job` is REPORTED on the result rather than thrown, and nothing
// else about the resolution changes. A null warning adds no field at all, so a call without a
// routing_job (or with a valid one) is byte-for-byte today's result.
function _withJobWarning(resolved, warning) {
  if (warning && resolved && typeof resolved === 'object') resolved.routing_job_warning = warning;
  return resolved;
}

module.exports = { resolveDelegateArgs, isExactModelOnRoute, delegateArgsError, routeThrottledError, proxyHoldError, briefRefusalError, originReachabilityRefusal, championServable, overrideUnbasedError };
