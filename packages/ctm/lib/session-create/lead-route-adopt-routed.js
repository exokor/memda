'use strict';

// The ROUTED half of `adoptLeadRouteForSession` — the exact
// binding/route comparison, the already-overwritten row it tolerates and repairs, and the bounded
// refusal reporting every early `null` owes once the durable token row has been read.
//
// WHY IT LIVES HERE (not in lib/session-create/lead-route-launch.js): that file sits exactly AT its
// file-size ceiling (lint/file-size.config.json + file-size-freeze.json), so the launcher can only
// spend a few lines calling in. Nothing here prints a token, a certificate or any caller text: every
// diagnostic is bounded to the session id and a fixed reason token, and the failure object handed to
// the caller is the bounded `{stage, reason, cause}` triple the restore path already understands.
//
// (why tolerance exists): the pre-fix lane-launch post-create write upserted the route row with
// only route+model, overwriting profile_fingerprint / facts_revision / process_generation with NULL.
// The matching token row keeps them. On the restart that deploys the fix, a lead whose route row was
// already overwritten must still be re-registered (its `actual` recipe matches the TOKEN row), so the
// all-null signature is treated as matching and the row is rewritten from the token row afterwards.
//
// (why refusals are reported): a routed lead whose token is not re-registered gets a fatal
// `401 token missing` on its next request — it is dead exactly like a proxy-refused native owner. Each
// refusal therefore reports through `actual.onAdoptFailure` with `stage: 'route'`, which is what
// `markAdoptFailed` (lib/session-create/lead-route-adopt-failure.js) now flags for relaunch.

const { notifyAdoptFailure } = require('./lead-route-adopt-failure');

// One bounded stderr line + one bounded failure object. The reason token is fixed at each call
// site, so no caller text (and never a token) can reach either sink.
function _refuse(sessionId, reason, actual, cause) {
  process.stderr.write(`[lead-route] adopt refused session=${String(sessionId).slice(0, 64)}: ${reason}\n`);
  notifyAdoptFailure(actual, { stage: 'route', reason, cause: cause === undefined ? reason : cause });
  return null;
}

// A missing binding field on the ROUTE row never means "no binding": it is the overwrite signature.
function _null(value) {
  return value === null || value === undefined;
}

function _rowTransitionId(row) {
  return row.transition_id ?? row.transitionId ?? null;
}

// The overwrite signature — same route+model as the token row, no transition on either side, and
// ALL THREE binding fields null. Anything else that disagrees is a genuine mismatch, never tolerated.
function _isOverwriteSignature(activeRoute, row) {
  return !!activeRoute
    && activeRoute.route_id === row.route_id
    && activeRoute.model === row.model
    && _rowTransitionId(activeRoute) === null
    && _rowTransitionId(row) === null
    && _null(activeRoute.profile_fingerprint)
    && _null(activeRoute.facts_revision)
    && _null(activeRoute.process_generation);
}

// The active route row as the token row describes it. `display` and `context_window` are the
// route row's OWN facts (the token row has neither), so they are carried over from the existing row.
function _repairRouteRow({ sessionId, row, activeRoute, store }) {
  try {
    store.setSessionLeadRoute({
      ctmSessionId: sessionId,
      agent: row.agent,
      routeId: row.route_id,
      model: row.model,
      display: activeRoute.display || '',
      contextWindow: activeRoute.context_window ?? null,
      profileFingerprint: row.profile_fingerprint || null,
      factsRevision: row.facts_revision || null,
      processGeneration: Number(row.process_generation ?? row.processGeneration),
      transitionId: null,
    });
  } catch (error) {
    // REPORT: best effort — a failed repair never fails an adopt that already re-registered the token.
    process.stderr.write(`[lead-route] route row repair failed session=${String(sessionId).slice(0, 64)}: ${String(error && error.message || error).slice(0, 160)}\n`);
  }
}

// The route-row comparison. Returns the tolerated row (with `repair` set when it is the overwrite
// signature) or `null` after reporting `active_route_mismatch`.
function _checkActiveRoute({ sessionId, row, actual, store, generation }) {
  if (typeof store.getSessionLeadRoute !== 'function') return _refuse(sessionId, 'active_route_unavailable', actual);
  let activeRoute;
  try {
    activeRoute = store.getSessionLeadRoute(sessionId);
  } catch (error) {
    /* REPORT: a read failure is a ballot with no answer — never treated as a match. */
    return _refuse(sessionId, 'active_route_read_failed', actual);
  }
  const rowTransitionId = _rowTransitionId(row);
  if (!activeRoute || activeRoute.route_id !== row.route_id || activeRoute.model !== row.model
      || _rowTransitionId(activeRoute) !== rowTransitionId) {
    return _refuse(sessionId, 'active_route_mismatch', actual);
  }
  if (Number(activeRoute.process_generation) === generation
      && activeRoute.profile_fingerprint === (row.profile_fingerprint || row.profileFingerprint)
      && activeRoute.facts_revision === (row.facts_revision || row.factsRevision)) {
    return { activeRoute, repair: false, transitionId: rowTransitionId };
  }
  // The pre-fix post-create write's clobber — same route+model, no transition, and all three
  // binding fields null. Tolerated (and repaired below), never refused.
  if (_isOverwriteSignature(activeRoute, row)) {
    return { activeRoute, repair: true, transitionId: rowTransitionId };
  }
  return _refuse(sessionId, 'active_route_mismatch', actual);
}

// The transition checks the tolerated route row may still demand. `true` when there is nothing to
// check (or it checks out); `false` after reporting.
function _checkTransition({ sessionId, row, actual, store, generation, providerThreadId, transitionId }) {
  if (!transitionId) return true;
  if (typeof store.getCodingModelTransition !== 'function') { _refuse(sessionId, 'transition_unavailable', actual); return false; }
  try {
    const transition = store.getCodingModelTransition(transitionId);
    const targetRecipe = transition?.target_recipe || null;
    if (!transition || transition.state !== 'committed' || Number(transition.target_generation) !== generation
        || targetRecipe?.providerThreadId !== providerThreadId || targetRecipe?.routeId !== row.route_id
        || targetRecipe?.wireModelId !== row.model || targetRecipe?.profileFingerprint !== (row.profile_fingerprint || row.profileFingerprint)) {
      _refuse(sessionId, 'transition_mismatch', actual);
      return false;
    }
  } catch (error) {
    /* REPORT: a throwing transition read refuses the adopt, never silently passes it. */
    _refuse(sessionId, 'transition_read_failed', actual);
    return false;
  }
  return true;
}

// The owner eligibility fence, copied from lead-route-launch.js's `_actualOwnerIsCurrent` (kept in
// lock-step on purpose: the `isCurrentOwner` property is deliberately NON-enumerable and a spread copy
// would drop it).
function _ownerIsCurrent(actual) {
  try { return typeof actual?.isCurrentOwner === 'function' && actual.isCurrentOwner() === true; }
  catch { return false; }
}

/**
 * The ROUTED adoption branch of `adoptLeadRouteForSession`. Never rejects; returns `null` on any
 * refusal (reporting it) or `{ result, ownership }` on success, so the caller owns the in-memory
 * registry and the returned projection.
 *
 * @param {{ sessionId:string, row:object, actual:object, supervisor:object, store:object,
 *           revoke:Function }} input
 *   `revoke(ownership)` is the caller's own captured-owner revoke (bound to the same supervisor/store).
 */
async function adoptRoutedLeadRoute({ sessionId, row, actual = {}, supervisor, store, revoke } = {}) {
  if (!Array.isArray(row.bindings) || row.bindings.length < 1
      || !Number.isSafeInteger(row.process_generation ?? row.processGeneration) || Number(row.process_generation ?? row.processGeneration) < 1
      || !/^[a-f0-9]{64}$/.test(String(row.profile_fingerprint || row.profileFingerprint || ''))
      || !/^[a-f0-9]{64}$/.test(String(row.facts_revision || row.factsRevision || ''))
      || !(row.provider_thread_id || row.providerThreadId)) {
    return _refuse(sessionId, 'exact_binding_unavailable', actual);
  }
  const generation = Number(row.process_generation ?? row.processGeneration);
  const providerThreadId = String(row.provider_thread_id || row.providerThreadId);
  if (Number(actual.processGeneration) !== generation || String(actual.providerThreadId || '') !== providerThreadId) {
    return _refuse(sessionId, 'live_recipe_mismatch', actual);
  }
  if (actual.routeId && actual.routeId !== row.route_id || actual.model && actual.model !== row.model) {
    return _refuse(sessionId, 'route_mismatch', actual);
  }
  if (actual.profileFingerprint && actual.profileFingerprint !== (row.profile_fingerprint || row.profileFingerprint)) {
    return _refuse(sessionId, 'profile_mismatch', actual);
  }
  const checked = _checkActiveRoute({ sessionId, row, actual, store, generation });
  if (!checked) return null;
  if (!_checkTransition({ sessionId, row, actual, store, generation, providerThreadId, transitionId: checked.transitionId })) return null;
  let adopted;
  try {
    adopted = await supervisor.adoptLeadToken({
      token: row.token,
      ctmSessionId: sessionId,
      purpose: 'routed-primary', delegateScope: true,
      aliases: [row.alias],
      bindings: row.bindings,
      processGeneration: generation,
      harness: row.bindings[0]?.harness || actual.harness,
      providerThreadId,
      ...((row.transition_id || row.transitionId) ? { transitionId: row.transition_id || row.transitionId } : {}),
    });
  } catch (err) {
    /* REPORT: an adopt throw is a failed adoption, not a boot failure — the session just loses its route. */
    return _refuse(sessionId, 'adopt_threw', actual, String(err && err.code || 'adopt_threw').slice(0, 64));
  }
  if (!adopted || !adopted.ok) {
    return _refuse(sessionId, 'adopt_refused', actual, String((adopted && adopted.reason) || 'adopt_failed').slice(0, 64));
  }
  // The token is live again — rewrite the clobbered route row from the token row's own binding.
  if (checked.repair) _repairRouteRow({ sessionId, row, activeRoute: checked.activeRoute, store });
  const ownership = {
    token: row.token, processGeneration: generation, transitionId: row.transition_id || null, staged: false,
    purpose: 'routed-primary', delegateScope: true, harness: row.bindings[0]?.harness || actual.harness,
    profileFingerprint: row.profile_fingerprint || null, factsRevision: row.facts_revision || null,
    routeId: row.route_id, model: row.model, providerThreadId: row.provider_thread_id || null,
  };
  if (!_ownerIsCurrent(actual)) {
    await revoke(ownership);
    return _refuse(sessionId, 'host_owner_not_current', actual);
  }
  return {
    ownership,
    result: { route_id: row.route_id, model: row.model, ownership, processGeneration: row.process_generation, profileFingerprint: row.profile_fingerprint, factsRevision: row.facts_revision, bindings: row.bindings },
  };
}

module.exports = { adoptRoutedLeadRoute, _isOverwriteSignature };
