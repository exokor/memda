'use strict';

// Pure resolver: turns a spoken model/route phrase ("glm 5.2", "zai-default",
// "GLM-5.2") into a concrete { route, model } pair against a caller-supplied
// set of worker routes (buildWorkerRoutesResult().routes shape) and, optionally,
// the models registry — the exact
// rule table this module implements. No brain, no http, no fs — callers own
// fetching ctx.routes / ctx.registryModels / ctx.default.

const { canonicalModelId } = require('./model-catalog');
const { parsePhrase } = require('./model-id-grammar');
const { rankRoutesForIdentity } = require('./route-rank');
const { isDecideOnlyModel } = require('./decide-only');

const TOKEN_SPLIT_RE = /[\s\-._()[\]]+/;

function normalizePhrase(value) {
  return String(value ?? '').trim();
}

function tokenize(value) {
  return String(value ?? '')
    .toLowerCase()
    .split(TOKEN_SPLIT_RE)
    .filter(Boolean);
}

function isString(value) {
  return typeof value === 'string';
}

// Eligible = routable !== false AND agents includes the requesting agent AND
// `models` is a proper string array. Anything else is silently skipped —
// the resolver never throws on a malformed route row.
function getEligibleRoutes(routes, agent) {
  const list = Array.isArray(routes) ? routes : [];
  const out = [];
  for (const row of list) {
    try {
      if (!row || typeof row !== 'object') continue;
      if (row.routable === false) continue;
      if (!Array.isArray(row.agents) || !row.agents.includes(agent)) continue;
      if (!Array.isArray(row.models) || !row.models.every(isString)) continue;
      if (!isString(row.route)) continue;
      out.push(row);
    } catch (err) {
      /* HANDLE: malformed route row is skipped, resolver never throws */
      continue;
    }
  }
  return out;
}

function dedupeKey(candidate) {
  return `${candidate.route}\u0000${candidate.model}`;
}

function toAmbiguousCandidate(candidate) {
  const out = { route: candidate.route, model: candidate.model };
  if (candidate.display_name) out.display_name = candidate.display_name;
  return out;
}

// Collapse a step's raw candidate list into the resolver's final verdict:
// exactly one survivor -> ok; several survivors that all name the SAME model
// on different routes -> resolved by ctx.default when it names one of those
// routes; anything else -> model_ambiguous (sorted, capped at 8).
function finalize(rawCandidates, ctx) {
  const seen = new Map();
  for (const candidate of rawCandidates) {
    const key = dedupeKey(candidate);
    if (!seen.has(key)) seen.set(key, candidate);
  }
  const deduped = [...seen.values()];

  if (deduped.length === 1) {
    const only = deduped[0];
    return { ok: true, route: only.route, model: only.model, matched_by: only.matched_by };
  }

  const models = new Set(deduped.map(c => c.model));
  if (models.size === 1 && ctx && ctx.default && ctx.default.route) {
    const picked = deduped.find(c => c.route === ctx.default.route);
    if (picked) {
      return { ok: true, route: picked.route, model: picked.model, matched_by: picked.matched_by };
    }
  }

  const sorted = [...deduped].sort((a, b) => {
    if (a.route !== b.route) return a.route < b.route ? -1 : 1;
    if (a.model !== b.model) return a.model < b.model ? -1 : 1;
    return 0;
  });
  return { ok: false, code: 'model_ambiguous', candidates: sorted.slice(0, 8).map(toAmbiguousCandidate) };
}

/**
 * Tier order: route_id -> model_id -> registry_id ->
 * identity -> display_name when the caller supplies ctx.identityRows (every
 * MCP caller does); route_id -> model_id -> registry_id -> family ->
 * display_name (the legacy order, unchanged) when it does not. The identity
 * tier REPLACES the family tier for callers that wire identity data -- it
 * is never a last-resort fallback tried only after family/display_name miss.
 *
 * @param {string} phrase   spoken model or route phrase: "glm 5.2", "zai-default", "gpt-5.6-terra", "GLM-5.2"
 * @param {object} ctx
 * @param {Array}  ctx.routes   rows shaped like buildWorkerRoutesResult().routes:
 *                              { route, model, models: string[], agents: ('claude'|'codex')[], routable?: boolean, type?: string, note? }
 * @param {Array}  [ctx.registryModels]  rows { id, provider_id, model_id, display_name, enabled } (GET /api/models/registry shape)
 * @param {Array}  [ctx.identityRows]  listIdentityMapProjectionRows() shape; presence switches on the identity tier and switches off the legacy family tier
 * @param {{route:string, model:string}} [ctx.default]   buildWorkerRoutesResult().default
 * @param {'claude'|'codex'} [ctx.agent='claude']
 * @param {string} [ctx.routeId]  the delegate `route` argument; a qualifier inside the phrase wins
 * @returns {{ok:true, route, model, matched_by:'route_id'|'model_id'|'registry_id'|'identity'|'family'|'display_name'}
 *        | {ok:false, code:'model_unknown', tried:string[]}
 *        | {ok:false, code:'model_ambiguous', candidates:Array<{route, model, display_name?}>}
 *        | {ok:false, code:'model_ambiguous', identities:Array<{identity_id, display_name, route_count}>}
 *        | {ok:false, code:'route_unavailable', identity_id, excluded, offers}}
 */
function resolveWorkerModel(phrase, ctx) {
  const safeCtx = ctx && typeof ctx === 'object' ? ctx : {};
  const agent = safeCtx.agent === 'codex' ? 'codex' : 'claude';
  const phraseValue = normalizePhrase(phrase);
  if (!phraseValue) return { ok: false, code: 'model_unknown', tried: [] };

  const routes = getEligibleRoutes(safeCtx.routes, agent);
  const registryModels = Array.isArray(safeCtx.registryModels) ? safeCtx.registryModels : [];
  const routeById = new Map(routes.map(row => [row.route, row]));

  const tried = [];

  // (a) route id — exact match against an eligible row's `route`.
  tried.push('route_id');
  for (const row of routes) {
    if (row.route === phraseValue) {
      const model = row.model || row.models[0];
      if (!model) return { ok: false, code: 'model_unknown', tried: ['route_id'] };
      return { ok: true, route: row.route, model, matched_by: 'route_id' };
    }
  }

  // (a') exact model id — case-sensitive membership in an eligible row's `models`.
  tried.push('model_id');
  let candidates = [];
  for (const row of routes) {
    if (row.models.includes(phraseValue)) {
      candidates.push({ route: row.route, model: phraseValue, matched_by: 'model_id' });
    }
  }
  if (candidates.length) return finalize(candidates, safeCtx);

  // (a'') registry id — exact `id` match, enabled, provider_id is an eligible route.
  tried.push('registry_id');
  for (const reg of registryModels) {
    try {
      if (!reg || typeof reg !== 'object') continue;
      if (reg.id !== phraseValue) continue;
      if (reg.enabled === false) continue;
      if (!routeById.has(reg.provider_id)) continue;
      candidates.push({ route: reg.provider_id, model: reg.model_id, matched_by: 'registry_id' });
    } catch (err) {
      /* HANDLE: malformed registry row is skipped, resolver never throws */
      continue;
    }
  }
  if (candidates.length) return finalize(candidates, safeCtx);

  // The tier order is now route_id -> model_id ->
  // registry_id -> identity -> display_name for any caller that supplies
  // identity data; the legacy family tier (canonicalModelId equality, with
  // its "ambiguous unless on default route" semantics) is skipped entirely
  // for those callers. mcp-server.js always wires ctx.identityRows, so
  // `glm 5.2` etc. resolve identity-first in production, not just in a
  // fixture that happens to leave routes/registryModels empty. A caller
  // that supplies no identity data (non-MCP / not-yet-migrated
  // callers) sees the ORIGINAL family tier, byte-for-byte unchanged.
  const hasIdentityData = Array.isArray(safeCtx.identityRows) && safeCtx.identityRows.length > 0;
  let identityFallthroughSuggestions = null;

  if (hasIdentityData) {
    tried.push('identity');
    const identityResult = resolveIdentityTier(phraseValue, safeCtx, agent);
    if (identityResult && identityResult.fallthrough) {
      // Ruling: zero identity matches -- fall through to display_name,
      // carrying the family suggestions in case that also misses.
      identityFallthroughSuggestions = identityResult.suggestions || null;
    } else if (identityResult) {
      return identityResult;
    }
  } else {
    // (b) family — canonicalModelId(phrase) === canonicalModelId(model), lower-cased.
    tried.push('family');
    for (const row of routes) {
      for (const model of row.models) {
        try {
          const phraseCanon = String(canonicalModelId(phraseValue, row.type || '')).toLowerCase();
          const modelCanon = String(canonicalModelId(model, row.type || '')).toLowerCase();
          if (phraseCanon === modelCanon) {
            candidates.push({ route: row.route, model, matched_by: 'family' });
          }
        } catch (err) {
          /* HANDLE: canonicalModelId failure skips this candidate, resolver never throws */
          continue;
        }
      }
    }
    if (candidates.length) return finalize(candidates, safeCtx);
  }

  // (c) display name — every phrase token is a whole token of display_name or model_id.
  tried.push('display_name');
  const phraseTokens = tokenize(phraseValue);
  if (phraseTokens.length) {
    for (const reg of registryModels) {
      try {
        if (!reg || typeof reg !== 'object') continue;
        if (reg.enabled === false) continue;
        const row = routeById.get(reg.provider_id);
        if (!row || !row.models.includes(reg.model_id)) continue;
        const nameTokens = tokenize(reg.display_name);
        const idTokens = tokenize(reg.model_id);
        const matchesName = phraseTokens.every(token => nameTokens.includes(token));
        const matchesId = phraseTokens.every(token => idTokens.includes(token));
        if (matchesName || matchesId) {
          candidates.push({
            route: reg.provider_id,
            model: reg.model_id,
            display_name: reg.display_name,
            matched_by: 'display_name',
          });
        }
      } catch (err) {
        /* HANDLE: malformed registry row is skipped, resolver never throws */
        continue;
      }
    }
  }
  if (candidates.length) return finalize(candidates, safeCtx);

  // Ruling: zero identity matches AND no display_name match -- now, and
  // only now, report model_unknown, carrying the identity tier's family
  // suggestions if it had any.
  if (identityFallthroughSuggestions) {
    return { ok: false, code: 'model_unknown', tried, suggestions: identityFallthroughSuggestions };
  }
  return { ok: false, code: 'model_unknown', tried };
}

// tokenSetOf(...) / isTokenSubset(...): the token-level match test. Two
// identities can tokenize the SAME family string differently only if their
// raw ids genuinely differ (e.g. 'qwen' vs 'qwen3' are different tokens,
// never conflated) -- this is what lets "kimi k2" match k2 identities and
// never k3, and what lets "qwen" alone find the several distinct `alibaba/
// qwen*` identities (ambiguous) without ever singling out one fine-tune.
function tokenSetOf(...parts) {
  const joined = parts.filter(Boolean).join('-').toLowerCase();
  return new Set(joined.split(/[-_.\s]+/).filter(Boolean));
}

function isTokenSubset(small, big) {
  for (const t of small) {
    if (!big.has(t)) return false;
  }
  return true;
}

// Parses the phrase as a free phrase, finds the
// candidate identities among ctx.identityRows (the listIdentityMapProjectionRows()
// shape), and -- for exactly one candidate -- ranks its routes via
// rankRoutesForIdentity. Returns null (tier not available/no
// phrase-derived identity at all) when the caller supplied no identity data,
// letting the caller fall through to the ordinary model_unknown.
//
// Ruling (binding): the identity tier resolves to ONE
// identity only when every token the phrase supplies (maker?, family,
// version?, tier?) matches exactly one identity. A phrase that omits
// version or tier and matches several identities -> model_ambiguous listing
// them (never pick the newest/first, never a bare family/maker guess). A
// tier-only phrase ("sonnet") matches by tier alone and lists. Zero matches
// -> return {fallthrough:true, suggestions} so the caller runs the legacy
// display_name tier, and only THEN reports model_unknown (with these
// family suggestions attached) if that also misses. The exact-identity_id
// shortcut applies ONLY when the parsed phrase carries a version -- never
// as a shortcut for a bare family/tier phrase, which is exactly the defect
// that let "claude sonnet 4.5" resolve to the bare 'anthropic/claude'
// identity (colliding with Bedrock's dateless claude-v1/v2) and let "qwen"
// resolve to a single Modal fine-tune instead of an ambiguity list.
function resolveIdentityTier(phraseValue, safeCtx, agent) {
  const identityRows = Array.isArray(safeCtx.identityRows) ? safeCtx.identityRows : null;
  if (!identityRows || !identityRows.length) return null;

  let parsed;
  try {
    parsed = parsePhrase(phraseValue);
  } catch (err) {
    /* HANDLE: an unparseable phrase simply has no identity-tier candidate */
    return null;
  }
  const identity = parsed && parsed.identity;
  if (!identity || !identity.family) return null;
  const routeId = parsed.route || safeCtx.routeId || null;

  const byId = new Map();
  for (const row of identityRows) {
    if (!row || !row.identity_id) continue;
    // A decide-only row (typesafe/jev on ANY provider type) is
    // never a worker identity — it has no chat route to delegate to.
    if (isDecideOnlyModel({ providerType: row.provider_type, modelId: row.model_id })) continue;
    let entry = byId.get(row.identity_id);
    if (!entry) {
      entry = {
        identity_id: row.identity_id, display_name: row.display_name || row.identity_id,
        maker: row.maker, family: row.family, version: row.version, tier: row.tier, route_count: 0,
      };
      byId.set(row.identity_id, entry);
    }
    entry.route_count += 1;
  }

  // The exact-identity_id shortcut applies ONLY when the phrase named
  // a version -- a bare family/tier phrase never shortcuts straight to an
  // identity that merely happens to share its (version-less) id.
  let matches;
  if (identity.version && identity.id && byId.has(identity.id)) {
    matches = [byId.get(identity.id)];
  } else {
    const phraseTokens = tokenSetOf(identity.family, identity.tier);
    matches = Array.from(byId.values()).filter((idn) => {
      if (identity.maker && idn.maker !== identity.maker) return false;
      if (identity.version && idn.version !== identity.version) return false;
      const idnTokens = tokenSetOf(idn.family, idn.tier);
      return isTokenSubset(phraseTokens, idnTokens);
    });
  }

  if (!matches.length) {
    const suggestions = Array.from(byId.values())
      .filter((idn) => idn.family === identity.family)
      .sort((a, b) => a.identity_id.localeCompare(b.identity_id))
      .slice(0, 8)
      .map((idn) => ({ identity_id: idn.identity_id, display_name: idn.display_name }));
    // Ruling: zero identity matches falls through to the legacy
    // display_name tier -- this is NOT model_unknown yet.
    return { fallthrough: true, suggestions };
  }

  if (matches.length > 1) {
    const identities = matches
      .sort((a, b) => a.identity_id.localeCompare(b.identity_id))
      .slice(0, 8)
      .map((idn) => ({ identity_id: idn.identity_id, display_name: idn.display_name, route_count: idn.route_count }));
    return { ok: false, code: 'model_ambiguous', identities };
  }

  const identityId = matches[0].identity_id;
  const ranked = rankRoutesForIdentity(identityId, identityRows, {
    agent,
    phraseVariant: parsed.variant || '',
    phraseRevision: parsed.revision || '',
    policyByMaker: safeCtx.policyByMaker || {},
    prefs: safeCtx.prefs || {},
    circuitFor: safeCtx.circuitFor,
    admissionFor: safeCtx.admissionFor,
    hasCredentialFor: safeCtx.hasCredentialFor,
    routeId,
  });

  if (!ranked.chosen) {
    return { ok: false, code: 'route_unavailable', identity_id: identityId, excluded: ranked.excluded, offers: ranked.offers };
  }

  const chosenRow = identityRows.find((r) => r.registry_id === ranked.chosen.registry_id) || {};
  return {
    ok: true,
    route: ranked.chosen.route,
    model: ranked.chosen.model,
    matched_by: 'identity',
    identity_id: identityId,
    revision: chosenRow.revision || '',
    chosen: { registry_id: ranked.chosen.registry_id, reason: ranked.chosen.reason || '' },
    excluded: ranked.excluded,
    offers: ranked.offers,
  };
}

module.exports = { resolveWorkerModel, getEligibleRoutes, _test: { tokenize, normalizePhrase } };
