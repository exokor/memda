'use strict';

// The ONE function that turns a stored choice — `{ identity_id, route: 'auto' |
// <registry_id> }` — plus a purpose into a concrete `{ route, model }`, by calling
// `rankRoutesForIdentity` (llm/route-rank.js). Nothing here re-implements the ranker: the
// purpose table below is the only thing this module adds, and it decides the ranker's own
// options ("Purpose decides actions, not the widget").
//
// The same module also owns the two halves of the catalog extension — `catalogPurpose`
// (parse + validate the `purpose` query parameter) and `applyCatalogPurpose` (annotate every
// catalog item with its `choice` block, computed by the same ranker through the same ctx
// builder the delegate path uses: llm/identity-rank-inputs.js). Keeping them here rather than
// in http/model-admin.js is deliberate: that file is line-frozen
// (lint/file-size.config.json frozenFunctions), so the purpose logic needs one home that is
// not the frozen dispatcher.

const { rankRoutesForIdentity } = require('./route-rank');

// The purpose table, verbatim. `agent` is the WIRE agent the ranker filters servability
// against ('claude' | 'codex' | 'dsh'; the ranker itself folds everything that is not 'codex'
// onto 'claude'). `requireServable: true` keeps the delegated-worker servable/base_url
// exclusion on for the purposes that launch a worker harness; `false` is for in-process
// callers (CTM/Memda role completions) where a direct row without a base_url uses its
// adapter's default endpoint.
const LEAD_DELEGATE_OPTS = Object.freeze({ agent: 'claude', requireServable: true });
const IN_PROCESS_OPTS = Object.freeze({ agent: 'claude', requireServable: false });

// lead:opencode speaks the claude wire (the lead's own harness is OpenCode; the WORKER harness
// the route must serve is claude-code) — the same fold CTM's lib/lead-wire-agent.js applies.
const PURPOSE_OPTS = Object.freeze({
  'lead:claude': Object.freeze({ agent: 'claude', requireServable: true }),
  'lead:codex': Object.freeze({ agent: 'codex', requireServable: true }),
  'lead:opencode': LEAD_DELEGATE_OPTS,
  'delegate:claude': LEAD_DELEGATE_OPTS,
  'delegate:codex': Object.freeze({ agent: 'codex', requireServable: true }),
  'delegate:dsh': Object.freeze({ agent: 'dsh', requireServable: true }),
  'role:chat': IN_PROCESS_OPTS,
  'role:coding': IN_PROCESS_OPTS,
  'role:background': IN_PROCESS_OPTS,
  // The judge role's
  // purpose, so purposeForDefaultTask('judge') resolves the judge row's 'auto' choice through the
  // ranker with the same in-process options as the other roles.
  'role:judge': IN_PROCESS_OPTS,
  identity_check: IN_PROCESS_OPTS,
  memda_chat: IN_PROCESS_OPTS,
  routing_arm: IN_PROCESS_OPTS,
});

// `task:<task>` is a whole family, always in-process: any non-empty task name resolves
// to IN_PROCESS_OPTS. A bare `task:` is not a purpose (403/400, never a silent default).
const TASK_PURPOSE_PREFIX = 'task:';

// The purpose ids a caller may name; a test that adds a new purpose without a row here must
// fail (400 unknown_purpose).
function listPurposes() {
  return [...Object.keys(PURPOSE_OPTS), 'task:<task>'].sort();
}

function isKnownPurpose(purpose) {
  if (typeof purpose !== 'string' || !purpose) return false;
  if (Object.prototype.hasOwnProperty.call(PURPOSE_OPTS, purpose)) return true;
  return purpose.startsWith(TASK_PURPOSE_PREFIX) && purpose.length > TASK_PURPOSE_PREFIX.length;
}

// The ranker options a purpose resolves to, or null for an unknown purpose.
function rankOptionsForPurpose(purpose) {
  if (!isKnownPurpose(purpose)) return null;
  const row = PURPOSE_OPTS[purpose];
  if (row) return { ...row };
  return { ...IN_PROCESS_OPTS };
}

// A stored `model_defaults` row names a TASK; the purpose its route resolves under is
// `role:<role>` for the three role rows and `task:<task>` for every other task name. ONE
// definition, so PUT /api/models/defaults and resolveRoleModel can never disagree about what a
// stored row means (the same engine behind one function and one purpose table).
function purposeForDefaultTask(taskType) {
  const task = typeof taskType === 'string' ? taskType.trim() : '';
  return PURPOSE_OPTS[`role:${task}`] ? `role:${task}` : `${TASK_PURPOSE_PREFIX}${task}`;
}

function _baseRankOpts(opts, ctx) {
  const safeCtx = ctx && typeof ctx === 'object' ? ctx : {};
  return {
    agent: opts.agent,
    requireServable: opts.requireServable,
    policyByMaker: safeCtx.policyByMaker || {},
    prefs: safeCtx.prefs || {},
    circuitFor: safeCtx.circuitFor,
    admissionFor: safeCtx.admissionFor,
    hasCredentialFor: safeCtx.hasCredentialFor,
  };
}

// `{ ok:false, code:'unknown_purpose' }` is returned (never thrown) so the HTTP layer
// can answer its own 400 without a try/catch around a data error.
function _unknownPurpose() {
  return { ok: false, code: 'unknown_purpose', purposes: listPurposes(), excluded: [], offers: [] };
}

/**
 * resolveModelChoice(choice, purpose, ctx) -> the success/refusal union. Pure.
 *
 *   route 'auto'        -> rankRoutesForIdentity(identity_id, identityRows, opts(purpose)).chosen
 *   route <registry_id> -> the row must exist under identity_id AND be in `considered`;
 *                          anything else is pin_not_servable, NEVER a silent fallback route.
 *
 * @param {{identity_id: string, route: 'auto'|string}} choice
 * @param {string} purpose  a purpose id
 * @param {object} ctx      { identityRows, policyByMaker, prefs, circuitFor, admissionFor, hasCredentialFor }
 */
function resolveModelChoice(choice, purpose, ctx) {
  const opts = rankOptionsForPurpose(purpose);
  if (!opts) return _unknownPurpose();
  const safeCtx = ctx && typeof ctx === 'object' ? ctx : {};
  const identityRows = Array.isArray(safeCtx.identityRows) ? safeCtx.identityRows : [];
  const identityId = choice && typeof choice.identity_id === 'string' ? choice.identity_id.trim() : '';
  if (!identityId) return { ok: false, code: 'identity_unknown', excluded: [], offers: [] };
  const pinnedRoute = choice && typeof choice.route === 'string' ? choice.route.trim() : '';
  const isAuto = !pinnedRoute || pinnedRoute === 'auto';

  // `identity_unknown` is "this brain has no route rows for that identity at all" —
  // distinct from `route_unavailable`, which is a known identity whose routes all failed a gate.
  if (!identityRows.some((row) => row && row.identity_id === identityId)) {
    return { ok: false, code: 'identity_unknown', identity_id: identityId, excluded: [], offers: [] };
  }

  if (isAuto) {
    const ranked = rankRoutesForIdentity(identityId, identityRows, _baseRankOpts(opts, safeCtx));
    if (!ranked.chosen) {
      return { ok: false, code: 'route_unavailable', identity_id: identityId, excluded: ranked.excluded, offers: ranked.offers };
    }
    return {
      ok: true,
      route: ranked.chosen.route,
      model: ranked.chosen.model,
      registry_id: ranked.chosen.registry_id,
      source: 'auto',
      chosen: ranked.chosen,
      excluded: ranked.excluded,
      offers: ranked.offers,
    };
  }

  // An explicit registry-id pin is the ranker's own `routeId` tier (the user named the
  // route), which is exactly how llm/worker-delegate-args.js hands a stored `route` to
  // resolveWorkerModel — so a pin still wins over a maker policy that prefers the other side,
  // and every other gate (servability for THIS purpose, circuit, admission) still applies to it.
  // A pin whose row did not survive is refused — never swapped for whatever the engine would
  // have chosen (a pin is a promise about the route, not a hint).
  const pinnedRow = identityRows.find((row) => row && row.identity_id === identityId && row.registry_id === pinnedRoute) || null;
  if (!pinnedRow) {
    return { ok: false, code: 'pin_not_servable', identity_id: identityId, registry_id: pinnedRoute, excluded: [], offers: [] };
  }
  const ranked = rankRoutesForIdentity(identityId, identityRows, { ..._baseRankOpts(opts, safeCtx), routeId: pinnedRoute });
  const survives = ranked.considered.some((row) => row.registry_id === pinnedRoute);
  if (!survives) {
    return { ok: false, code: 'pin_not_servable', identity_id: identityId, registry_id: pinnedRoute, excluded: ranked.excluded, offers: ranked.offers };
  }
  const chosen = ranked.chosen && ranked.chosen.registry_id === pinnedRoute
    ? ranked.chosen
    : { registry_id: pinnedRoute, route: ranked.considered[0].provider_id, model: ranked.considered[0].model_id, reason: 'pinned' };
  return {
    ok: true,
    route: chosen.route,
    model: chosen.model,
    registry_id: pinnedRoute,
    source: 'pinned',
    chosen,
    excluded: ranked.excluded,
    offers: ranked.offers,
  };
}

// ---------------------------------------------------------------------------
// GET /api/models/coding-catalog?purpose=… — parse/validate, then annotate.
// ---------------------------------------------------------------------------

/**
 * catalogPurpose(url) -> { purpose: string|null, error: {error, purposes}|null }.
 * Absent (or empty) `purpose` is the backwards-compatible "no purpose" case: the response is
 * byte-identical to today's ("Absent purpose: response unchanged"). An unknown purpose is
 * a 400 body the caller returns verbatim.
 */
function catalogPurpose(url) {
  const raw = url && url.searchParams && typeof url.searchParams.get === 'function' ? url.searchParams.get('purpose') : null;
  const purpose = typeof raw === 'string' ? raw.trim() : '';
  if (!purpose) return { purpose: null, error: null };
  if (!isKnownPurpose(purpose)) return { purpose: null, error: { error: 'unknown_purpose', purposes: listPurposes() } };
  return { purpose, error: null };
}

// One ranker call per identity per build; the catalog repeats an identity across nothing (one
// item per model identity), but a cache keeps a purpose walk linear even if that changes.
function _choiceFor(identityId, purpose, opts, ctx, cache) {
  if (!identityId) {
    return { purpose, servable: false, chosen: null, excluded: [], offers: [], reason: 'no_identity' };
  }
  let ranked = cache.get(identityId);
  if (!ranked) {
    ranked = rankRoutesForIdentity(identityId, ctx.identityRows, _baseRankOpts(opts, ctx));
    cache.set(identityId, ranked);
  }
  return {
    purpose,
    servable: Boolean(ranked.chosen),
    chosen: ranked.chosen,
    excluded: ranked.excluded,
    offers: ranked.offers,
  };
}

/**
 * applyCatalogPurpose(payload, pc, brainApi) -> the same payload with every item's `choice`
 * block. With no purpose the payload object is returned UNCHANGED (identity of the
 * object, so a purpose-less response stays byte-identical).
 *
 * `pc` is catalogPurpose()'s result. `brainApi` is only read to build the ranker's ctx through
 * the same builder the delegate resolver uses (llm/identity-rank-inputs.js); a null ctx (brain
 * unavailable) leaves every identity semantically unrankable rather than guessing.
 */
function applyCatalogPurpose(payload, pc, brainApi) {
  const purpose = pc && pc.purpose ? pc.purpose : null;
  if (!purpose || !payload || !Array.isArray(payload.models)) return payload;
  const opts = rankOptionsForPurpose(purpose);
  if (!opts) return payload;
  const built = brainApi ? require('./identity-rank-inputs').buildIdentityRankInputs(brainApi) : null;
  const ctx = built || { identityRows: [] };
  const cache = new Map();
  return {
    ...payload,
    models: payload.models.map((item) => ({
      ...item,
      choice: _choiceFor(item && item.identity_id ? item.identity_id : '', purpose, opts, ctx, cache),
    })),
  };
}

module.exports = {
  PURPOSE_OPTS,
  listPurposes,
  isKnownPurpose,
  rankOptionsForPurpose,
  purposeForDefaultTask,
  resolveModelChoice,
  catalogPurpose,
  applyCatalogPurpose,
};
