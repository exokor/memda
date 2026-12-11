'use strict';

// rankRoutesForIdentity — the ranked filter
// that turns "every map row for this identity" into a chosen route, plus the
// audit trail (excluded[]) and the offer list (offers[]) a delegating lead
// may name explicitly. Pure: it takes rows + lookup closures, never touches
// DB/HTTP itself. model-catalog.js's routeRank,
// brain/models.js's _modelProviderRouteRank and packages/shared/storage/pg-backend.js's
// pgModelProviderRouteRank all call `policyRankFor` (the policy stage)
// instead of re-implementing the direct/portkey/auto arithmetic three times.

const { upstreamApisForRow, servableAgents } = require('./worker-route');

const ROUTABLE_STATUSES = new Set(['grammar', 'proposed', 'confirmed']);
// Exclusion reasons that justify an auto failover from direct to gateway routes.
const FAILOVER_REASONS = new Set(['circuit_open', 'throttled']);

// The shared policy stage. `policy` is one of 'auto'|'direct'|'portkey'
// (anything else normalises to 'auto'); `isGateway` is true for a Portkey
// route, false for a direct-to-vendor route; `circuitOpen` is this ROW's own
// circuit state (only meaningful to callers ranking a single row in
// isolation — see the class comment above and the legacy call sites,
// which never pass it and therefore see EXACTLY today's `auto ≡ direct`
// arithmetic, unchanged). rankRoutesForIdentity itself never calls this with
// circuitOpen:true — an open-circuit route never reaches the sort stage, it
// is dropped into excluded[] first; the auto-failover REASON string is
// derived afterwards from excluded[], not from this comparator.
function policyRankFor(policy, { isGateway = false, circuitOpen = false } = {}) {
  const p = policy === 'direct' || policy === 'portkey' ? policy : 'auto';
  if (p === 'direct') return isGateway ? 10 : 0;
  if (p === 'portkey') return isGateway ? 0 : 10;
  // auto: identical to 'direct' today ("auto ≡ direct") unless the
  // caller tells us this row's OWN circuit is open, in which case a healthy
  // gateway row outranks it.
  if (circuitOpen) return isGateway ? 5 : 15;
  return isGateway ? 10 : 0;
}

function catalogRouteRank(route = {}) {
  return route.is_catalog || route.source === 'portkey_catalog' || route.verification_status === 'catalog' ? 5 : 0;
}

function normalizePolicy(policy) {
  return policy === 'direct' || policy === 'portkey' ? policy : 'auto';
}

function agentUpstreamApis(agent) {
  // Mirrors servableAgents' own forward mapping (worker-route.js) run in
  // reverse: which upstream_apis satisfy THIS agent.
  return agent === 'codex'
    ? ['openai-responses', 'openai-chat']
    : ['anthropic-messages', 'openai-chat'];
}

function isServableForAgent(servable, agent) {
  if (!Array.isArray(servable) || !servable.length) return false;
  const need = agentUpstreamApis(agent);
  return servable.some((api) => need.includes(api));
}

function isGatewayRow(row) {
  // A gateway-synced row (source 'portkey', or a caller-set connection_kind)
  // is a gateway route whatever its base_url (company-hosted gateways do not
  // use a portkey.ai URL).
  if (row && (row.source === 'portkey' || row.connection_kind === 'portkey')) return true;
  try {
    const { isPortkeyRouteRow } = require('./portkey');
    // Never reads custom_headers -- base_url alone is the only signal
    // available from the identity projection's non-secret columns.
    return isPortkeyRouteRow({ base_url: row.base_url || '' });
  } catch {
    return false;
  }
}

function revisionRank(rowRevision, phraseRevision) {
  if (!phraseRevision) return 0; // no named revision: this stage doesn't discriminate (the "else newest" rule is a resolver-level note, not this sort stage)
  return rowRevision === phraseRevision ? 0 : 1;
}

const TYPE_ALIASES = Object.freeze({
  vertex: 'vertex-ai', vertexai: 'vertex-ai',
  fireworks: 'fireworks-ai',
  aws: 'bedrock', 'aws-bedrock': 'bedrock',
  'z.ai': 'zai',
});
const GATEWAY_WORDS = new Set(['portkey', 'gateway']);
const DIRECT_WORD = 'direct';
const PIN_TIERS = ['route_id', 'gateway', 'provider_type', 'route_tokens'];

const lc = (v) => String(v == null ? '' : v).toLowerCase();
const pinTokens = (v) => lc(v).split(/[-_.]+/).filter(Boolean);

/**
 * matchRoutePin(word, rows) -> { tier, rows }. First tier with >= 1 matching
 * row wins; tiers are never unioned. '' / null -> no pin, rows unchanged.
 */
function matchRoutePin(word, rows) {
  const list = Array.isArray(rows) ? rows : [];
  const w = word == null ? '' : String(word).trim().toLowerCase();
  if (!w) return { tier: null, rows: list };
  const tiers = [
    ['route_id', () => list.filter((r) => lc(r.registry_id) === w || lc(r.provider_id) === w)],
    ['gateway', () => {
      if (GATEWAY_WORDS.has(w)) return list.filter((r) => isGatewayRow(r));
      if (w === DIRECT_WORD) return list.filter((r) => !isGatewayRow(r));
      return [];
    }],
    ['provider_type', () => {
      const t = TYPE_ALIASES[w] || w;
      return list.filter((r) => lc(r.provider_type) === t);
    }],
    ['route_tokens', () => {
      const want = pinTokens(w);
      if (!want.length) return [];
      return list.filter((r) => { const have = new Set(pinTokens(r.provider_id)); return want.every((t) => have.has(t)); });
    }],
  ];
  for (const [tier, run] of tiers) {
    const hit = run();
    if (hit.length) return { tier, rows: hit };
  }
  return { tier: null, rows: [] };
}

function makeRowComparator({ pin, policy, phraseRevision }) {
  return (a, b) => {
    const aPinned = pin === a.registry_id ? 0 : 1;
    const bPinned = pin === b.registry_id ? 0 : 1;
    if (aPinned !== bPinned) return aPinned - bPinned;

    const aPolicy = policyRankFor(policy, { isGateway: a._isGateway });
    const bPolicy = policyRankFor(policy, { isGateway: b._isGateway });
    if (aPolicy !== bPolicy) return aPolicy - bPolicy;

    const aRev = revisionRank(a.revision, phraseRevision);
    const bRev = revisionRank(b.revision, phraseRevision);
    if (aRev !== bRev) return aRev - bRev;

    const aCred = a._hasCredential ? 0 : 1;
    const bCred = b._hasCredential ? 0 : 1;
    if (aCred !== bCred) return aCred - bCred;

    const aVar = a.variant ? 1 : 0;
    const bVar = b.variant ? 1 : 0;
    if (aVar !== bVar) return aVar - bVar;

    // Among otherwise-equal routes, no region first, then `global.`, then every
    // other region (ordered by the later registry_id stage). No home-geography
    // preference: the source Region is not modelled, so `us.` gets no
    // special rank.
    const regionRank = (r) => (!r.region ? 0 : (r.region === 'global' ? 1 : 2));
    const aRegionRank = regionRank(a);
    const bRegionRank = regionRank(b);
    if (aRegionRank !== bRegionRank) return aRegionRank - bRegionRank;

    const aCat = catalogRouteRank(a);
    const bCat = catalogRouteRank(b);
    if (aCat !== bCat) return aCat - bCat;

    const aName = String(a.provider_name || a.provider_id || '');
    const bName = String(b.provider_name || b.provider_id || '');
    if (aName !== bName) return aName < bName ? -1 : 1;

    return String(a.registry_id).localeCompare(String(b.registry_id));
  };
}

// One retry-time wording for every health refusal -- route-rank's offer notes
// and worker-delegate-args's delegate_pref_unresolvable sentences share it, so
// a lead reading either surface sees the same clock. null / non-finite -> the
// honest "unknown" (a quota-held hold with no reset time), never a made-up 0.
function retryPhrase(ms) {
  if (ms == null || !Number.isFinite(ms) || ms < 0) return 'retry time unknown';
  if (ms < 60000) return `retry in ${Math.ceil(ms / 1000)} s`;
  return `retry in ${Math.ceil(ms / 60000)} min`;
}

// The offer note tells the truth -- nothing overrides an open
// circuit by naming the route, so the note carries the retry time instead of
// promising an override that no longer exists.
function offerNoteFor(reason, retryAfterMs) {
  if (reason === 'variant') return 'variant route, not chosen unless named';
  if (reason === 'circuit_open') return retryAfterMs != null ? `circuit open, ${retryPhrase(retryAfterMs)}` : 'circuit open';
  if (reason === 'policy_offer_only') return 'available under the current route policy only if named explicitly';
  return '';
}

/**
 * rankRoutesForIdentity(identityId, rows, opts) -> { chosen, considered, excluded, offers }
 *
 * @param {string} identityId
 * @param {Array}  rows  every enabled model_identity_map projection row (any identity;
 *                        this function filters to `identityId` itself) -- the
 *                        listIdentityMapProjectionRows() shape: registry_id, identity_id,
 *                        kind, variant, revision, region, status, confidence, maker,
 *                        family, version, tier, display_name, model_id, provider_id,
 *                        provider_type, provider_name, base_url, source, verification_status.
 * @param {object} opts
 * @param {'claude'|'codex'} [opts.agent='claude']
 * @param {string} [opts.phraseVariant]   variant named in the phrase ('' = none named)
 * @param {string} [opts.phraseRevision]  revision named in the phrase
 * @param {object} [opts.policyByMaker]   { [maker]: 'auto'|'direct'|'portkey' }
 * @param {object} [opts.prefs]           { [identityId]: registry_id }  (model_identity_route_pref)
 * @param {(providerId:string, modelId:string) => ({open:boolean, retry_after_ms:?number}|null)} [opts.circuitFor]
 * @param {(providerId:string) => ({throttled:boolean, retry_after_ms:?number}|null)} [opts.admissionFor]
 * @param {(providerId:string) => boolean} [opts.hasCredentialFor]
 * @param {boolean} [opts.requireServable=true]  false: skip the delegated-worker servable/base_url exclusion (in-process callers)
 * @param {string|null} [opts.routeId]   an explicit `on <word>` pin, resolved through four tiers (first tier with a
 *   match wins, never unioned): route_id (registry_id/provider_id), gateway ('portkey'/'gateway' = gateway rows,
 *   'direct' = non-gateway rows), provider_type (connector type, aliases such as vertex -> vertex-ai), route_tokens
 *   (every -/_/. token of the word appears in provider_id). A miss returns route_not_found with tried[] and offers.
 */
function rankRoutesForIdentity(identityId, rows, opts = {}) {
  const agent = opts.agent === 'codex' ? 'codex' : 'claude';
  const phraseVariant = opts.phraseVariant || '';
  const phraseRevision = opts.phraseRevision || '';
  const policyByMaker = opts.policyByMaker || {};
  const prefs = opts.prefs || {};
  const circuitFor = typeof opts.circuitFor === 'function' ? opts.circuitFor : () => null;
  const admissionFor = typeof opts.admissionFor === 'function' ? opts.admissionFor : () => null;
  const hasCredentialFor = typeof opts.hasCredentialFor === 'function' ? opts.hasCredentialFor : () => true;
  const routeId = opts.routeId || null;
  const requireServable = opts.requireServable !== false;

  const candidateRows = (Array.isArray(rows) ? rows : []).filter((r) => r && r.identity_id === identityId);
  const excluded = [];
  const kept = [];
  const routableRows = candidateRows.filter((r) => ROUTABLE_STATUSES.has(r.status)); // rejected/disputed are never routable, silently -- not a "candidate" at all
  const routePin = routeId ? matchRoutePin(routeId, routableRows) : { tier: null, rows: routableRows };
  const pinnedMatched = routePin.tier !== null;
  const pinnedSet = new Set(routePin.rows);

  for (const row of routableRows) {
    if (routeId && !pinnedSet.has(row)) continue; // an explicit pin narrows candidates outright, not via excluded[]

    // requireServable:false (in-process callers): a direct row with no base_url uses its adapter's default endpoint.
    const servable = requireServable ? upstreamApisForRow({ type: row.provider_type, base_url: row.base_url }).upstream_apis : null;
    if (requireServable && !isServableForAgent(servable, agent)) {
      excluded.push({ registry_id: row.registry_id, reason: 'not_servable' });
      continue;
    }

    const rowVariant = row.variant || '';
    // An explicit `on <route-id>` pin is what the user asked for,
    // so a variant row on the pinned route is kept unless the phrase named a
    // DIFFERENT variant.
    if (phraseVariant ? rowVariant !== phraseVariant : (Boolean(rowVariant) && !routeId)) {
      excluded.push({ registry_id: row.registry_id, reason: 'variant' });
      continue;
    }

    const circuit = circuitFor(row.provider_id, row.model_id);
    if (circuit && circuit.open) {
      excluded.push({ registry_id: row.registry_id, reason: 'circuit_open', retry_after_ms: circuit.retry_after_ms ?? null });
      continue;
    }

    const admission = admissionFor(row.provider_id);
    if (admission && admission.throttled) {
      excluded.push({ registry_id: row.registry_id, reason: admission.reason || 'throttled', retry_after_ms: admission.retry_after_ms ?? null });
      continue;
    }

    kept.push({
      ...row,
      _isGateway: isGatewayRow(row),
      _hasCredential: hasCredentialFor(row.provider_id),
    });
  }

  const maker = (candidateRows[0] && candidateRows[0].maker) || '';
  const policy = normalizePolicy(policyByMaker[maker]);
  const pin = prefs[identityId] || null;
  const compareRows = makeRowComparator({ pin, policy, phraseRevision });

  if (routeId && !pinnedMatched) {
    const offers = routableRows
      .filter((r) => !requireServable || isServableForAgent(upstreamApisForRow({ type: r.provider_type, base_url: r.base_url }).upstream_apis, agent))
      .map((r) => ({ ...r, _isGateway: isGatewayRow(r), _hasCredential: hasCredentialFor(r.provider_id) }))
      .sort(compareRows)
      .slice(0, 8)
      .map((r) => ({ route: r.provider_id, model: r.model_id, variant: r.variant || '', note: 'name this route explicitly' }));
    return {
      chosen: null, considered: [],
      excluded: [{ registry_id: routeId, reason: 'route_not_found', tried: PIN_TIERS.slice() }],
      offers,
    };
  }

  // A per-identity user pin outranks the policy stage entirely -- when
  // the pinned registry_id survived filtering, it is the only candidate the
  // policy split below ever sees (pin beats policy, not just the sort
  // within whichever side policy already picked).
  const pinnedRow = pin ? kept.find((r) => r.registry_id === pin) : null;

  let selectable = kept;
  let policyOfferOnly = [];
  let keylessDirect = null;
  if (routeId) {
    // Explicit route pin: every surviving row is on the named route; the
    // maker policy and the stored preference do not apply.
    selectable = kept;
  } else if (pinnedRow) {
    selectable = [pinnedRow];
    policyOfferOnly = kept.filter((r) => r.registry_id !== pin);
  } else if (policy === 'direct') {
    const direct = kept.filter((r) => !r._isGateway);
    policyOfferOnly = kept.filter((r) => r._isGateway);
    selectable = direct;
  } else if (policy === 'portkey') {
    const gateway = kept.filter((r) => r._isGateway);
    policyOfferOnly = kept.filter((r) => !r._isGateway);
    selectable = gateway;
  } else {
    // auto: direct rows first. A surviving direct row with a credential keeps the
    // choice. When every surviving direct row lacks one and a gateway row has one,
    // the gateway wins (the provider ranking weights a missing credential above
    // policy). Otherwise fail over to a gateway row ONLY when no direct
    // row survived AND a direct row was excluded for circuit_open or throttled;
    // direct rows excluded only for other reasons (not_servable, variant) yield no
    // choice and the gateway rows are offered, not chosen.
    const direct = kept.filter((r) => !r._isGateway);
    const gateway = kept.filter((r) => r._isGateway);
    const directExcluded = candidateRows.filter((r) => !isGatewayRow(r) && excluded.some((e) => e.registry_id === r.registry_id && !(phraseVariant && e.reason === 'variant')));
    if (direct.length && (direct.some((r) => r._hasCredential) || !gateway.some((r) => r._hasCredential))) {
      selectable = direct;
      policyOfferOnly = gateway;
    } else if (direct.length) {
      selectable = gateway;
      policyOfferOnly = direct;
      keylessDirect = direct[0];
    } else if (directExcluded.length && !directExcluded.some((r) => excluded.some((e) => e.registry_id === r.registry_id && FAILOVER_REASONS.has(e.reason)))) {
      selectable = [];
      policyOfferOnly = gateway;
    } else {
      selectable = gateway;
    }
  }

  for (const row of policyOfferOnly) {
    excluded.push({ registry_id: row.registry_id, reason: 'policy_offer_only' });
  }

  selectable.sort(compareRows);

  const considered = selectable.map((row) => ({
    registry_id: row.registry_id,
    provider_id: row.provider_id,
    model_id: row.model_id,
    variant: row.variant || '',
    revision: row.revision || '',
  }));

  let chosen = null;
  if (selectable.length) {
    const winner = selectable[0];
    let reason = '';
    if (routeId) {
      reason = routePin.tier === 'route_id' ? 'pinned' : `pinned:${routePin.tier}`;
    } else if (policy === 'auto' && winner._isGateway) {
      const failedDirect = candidateRows.find((r) => !isGatewayRow(r) && excluded.some((e) => e.registry_id === r.registry_id && FAILOVER_REASONS.has(e.reason)));
      if (keylessDirect) reason = `direct-no-credential:${keylessDirect.provider_id}`;
      else reason = failedDirect ? `auto-failover-from:${failedDirect.provider_id}` : '';
    }
    chosen = { registry_id: winner.registry_id, route: winner.provider_id, model: winner.model_id, reason };
  }

  const offerable = excluded.filter((e) => e.reason === 'variant' || e.reason === 'circuit_open' || e.reason === 'policy_offer_only');
  const offers = offerable.map((e) => {
    const row = candidateRows.find((r) => r.registry_id === e.registry_id) || {};
    return {
      route: row.provider_id || null,
      model: row.model_id || null,
      variant: row.variant || '',
      note: offerNoteFor(e.reason, e.retry_after_ms),
    };
  });

  return { chosen, considered, excluded, offers };
}

module.exports = {
  policyRankFor,
  catalogRouteRank,
  rankRoutesForIdentity,
  isServableForAgent,
  agentUpstreamApis,
  ROUTABLE_STATUSES,
  isGatewayRow,
  matchRoutePin,
  PIN_TIERS,
  TYPE_ALIASES,
  retryPhrase,
  offerNoteFor,
};
