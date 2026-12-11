'use strict';

// The program-lane FK fix (`launchLaneSession`): the DURABLE owner rows a
// lead launch needs — `session_lead_token` (migration v46: the live proxy token, so a CTM restart that
// adopts this session can re-register it) and `session_lead_route` (migration v45: the gateway route
// the lead runs on). BOTH declare `ctm_session_id ... REFERENCES ctm_sessions(id) ON DELETE CASCADE`
// (migrations/v46-session-lead-token.js, migrations/v45-session-lead-route.js).
//
// WHY THE WRITE IS NOT ALWAYS AT PREPARE TIME: a BRAND-NEW session has NO `ctm_sessions` row until its
// create path's own transaction inserts one, and that happens AFTER the PTY spawn
// (lib/session-create/subagent-launch-preparation.js). So for a non-restore CREATE neither row can
// be written by the prepare step — the FK makes it impossible, not merely early. The prepare step keeps
// the token live in memory (the PTY-exit revoke is unaffected), hands the exact payload back privately
// (non-enumerable, so no spread copy, JSON round-trip or diagnostic dump can carry a live lead token),
// and the CREATE TRANSACTION writes it after `upsertSession`, on its own core handle, so the rows commit
// and roll back with the session they belong to. This is the identical rule the NATIVE carrier already
// applies to its own `ownerRow` (`deferOwnerRowToSessionCreate`).
//
// ONE writer for the two deferred shapes (writeDeferredOwnerRows), because both travel the create
// transaction's SAME `leadTokenRow` argument path:
//   * a ROUTED lead's pair — `{ tokenRow, routeRow }` from `routedOwnerRows` below — writes BOTH rows:
//     the exact union the prepare-time `recordLeadRouteLaunchOwnership` used to write.
//   * a NATIVE lead's bare `session_lead_token` row writes the token row alone: its `session_lead_route`
//     row is the `@subagent-pick` bookkeeping the native adoption path owns, never this one.

// The tag that separates the routed PAIR from a bare token row inside that shared argument. A bare
// native row never carries it (its own fields are the token row's), so the dispatch is exact.
// The writer and the tag live in the create transaction (db.js closure ceiling); this module re-exports them.
const { ROUTED_OWNER_ROWS_KIND, writeDeferredOwnerRows } = require('../storage/session-create-transaction');

/**
 * The ONE condition under which a lead launch must DEFER its owner rows to the create transaction: only
 * a genuinely NEW session lacks its `ctm_sessions` row at preparation time, so only a non-restore create
 * defers. A restore/resume/relaunch (the parent row already exists) keeps writing at prepare time.
 * Shared by the routed carrier (provider-process/parts/01-read-codex.js) and the native one
 * (subagent-launch-preparation.js) so the two can never drift.
 * @param {{ _isRestore?: boolean }} msg
 * @returns {boolean}
 */
function defersOwnerRowsToSessionCreate(msg) {
  return !(msg && msg._isRestore);
}

/**
 * PURE: the routed lead's owner rows — the exact rows `session_lead_token` and `session_lead_route`
 * need, in the payload the create transaction writes. Field names are the stores' own (`set` takes
 * camelCase), and the values are exactly what the prepare-time writers used to persist.
 * @param {{ sessionId:string, agent:'claude'|'codex', routeId:string, alias:string, model:string,
 *           display?:string, contextWindow?:number|null, token:string, bindings:Array<object>,
 *           profileFingerprint:string, factsRevision:string, processGeneration:number,
 *           providerThreadId?:string|null }} input
 * @returns {{ kind:string, tokenRow:object, routeRow:object }}
 */
function routedOwnerRows({ sessionId, agent, routeId, alias, model, display, contextWindow = null, token, bindings, profileFingerprint, factsRevision, processGeneration, providerThreadId = null }) {
  return {
    kind: ROUTED_OWNER_ROWS_KIND,
    tokenRow: {
      ctmSessionId: sessionId, agent, routeId, alias, model, token, bindings,
      profileFingerprint, factsRevision, processGeneration, transitionId: null, providerThreadId,
    },
    routeRow: {
      ctmSessionId: sessionId, agent, routeId, model, display: display || model, contextWindow,
      profileFingerprint, factsRevision, processGeneration, transitionId: null,
    },
  };
}

/**
 * Persist a routed lead's owner rows at PREPARE time — the only point at which a session whose
 * `ctm_sessions` row already exists (a restore, or a lead-model switch's staged handoff) may write them.
 * A BRAND-NEW create passes `deferOwnerRowToSessionCreate` and writes NOTHING here: `ownerRows` travels
 * back to the caller for the create transaction instead (see `writeDeferredOwnerRows`).
 *
 * A store throw must never fail the launch — the token is already live in the supervisor, so the launch
 * proceeds and only a later restart's adoption loses the row. Every refusal is a bounded REASON; nothing
 * is interpolated into stderr beyond the message the store itself produced.
 *
 * @param {{ sessionId:string, ownership:object, ownerRows:{tokenRow:object, routeRow:object},
 *           transitionId?:string|null, store:object, deps?:object, revoke:Function,
 *           deferOwnerRowToSessionCreate?:boolean, expectedRevision?:number, sourceGeneration?:number }} ctx
 *   `revoke` is the caller's own token revoke (bound to its supervisor/store), so this module never
 *   needs either.
 * @returns {Promise<{ ok:true } | { ok:false, reason:string }>}
 */
async function persistRoutedOwnerRows(ctx) {
  const { sessionId, ownership, ownerRows, transitionId, store, deps = {}, revoke, deferOwnerRowToSessionCreate = false, expectedRevision, sourceGeneration } = ctx;
  try {
    if (transitionId) {
      // The EXACT staging input this branch has always sent (a lead-model switch's handoff): the token
      // row's fields under the staging store's own names, plus the transition's CAS identity.
      const staged = await store.stageSessionLeadToken({
        ctmSessionId: sessionId, agent: ownerRows.tokenRow.agent, routeId: ownerRows.tokenRow.routeId,
        alias: ownerRows.tokenRow.alias, model: ownerRows.tokenRow.model, token: ownerRows.tokenRow.token,
        bindings: ownerRows.tokenRow.bindings, generation: ownerRows.tokenRow.processGeneration,
        transitionId, expectedRevision, sourceGeneration,
        profileFingerprint: ownerRows.tokenRow.profileFingerprint,
        factsRevision: ownerRows.tokenRow.factsRevision,
        providerThreadId: ownerRows.tokenRow.providerThreadId,
      });
      if (!staged) {
        revoke();
        return { ok: false, reason: 'transition_superseded' };
      }
    } else if (deferOwnerRowToSessionCreate) {
      // A BRAND-NEW session: its `ctm_sessions` row does not exist yet, and BOTH rows' FK needs it.
      // Nothing is written here — the create transaction writes `ownerRows` after `upsertSession`.
    } else if (typeof deps.recordLeadRouteLaunchOwnership === 'function') {
      // The EXACT input this branch has always sent: the routed owner union, written in ONE transaction
      // by the store helper (session_lead_token + session_lead_route).
      const recorded = await deps.recordLeadRouteLaunchOwnership({
        ctmSessionId: sessionId, agent: ownerRows.tokenRow.agent, routeId: ownerRows.tokenRow.routeId,
        alias: ownerRows.tokenRow.alias, model: ownerRows.tokenRow.model, token: ownerRows.tokenRow.token,
        bindings: ownerRows.tokenRow.bindings, profileFingerprint: ownerRows.tokenRow.profileFingerprint,
        factsRevision: ownerRows.tokenRow.factsRevision, processGeneration: ownerRows.tokenRow.processGeneration,
        providerThreadId: ownerRows.tokenRow.providerThreadId, display: ownerRows.routeRow.display,
        contextWindow: ownerRows.routeRow.contextWindow, ownership,
      });
      if (!recorded) {
        revoke();
        return { ok: false, reason: 'route_owner_persist_failed' };
      }
    } else {
      await store.setSessionLeadToken(ownerRows.tokenRow);
    }
  } catch (err) {
    /* REPORT: the token is live and the launch proceeds; only a later restart's adoption loses it. No token in the message. */
    process.stderr.write(`[lead-route] token persist failed session=${sessionId}: ${String(err && err.message || err).slice(0, 200)}\n`);
    revoke();
    return { ok: false, reason: 'token_persist_failed' };
  }
  return { ok: true };
}

/**
 * Write a DEFERRED owner payload from INSIDE the create transaction
 * (lib/storage/session-create-transaction.js), where the `ctm_sessions` row both rows reference already
 * exists. Routes on the payload's tag alone, so the native path (a bare token row) and the routed path
 * (the pair) share the ONE `leadTokenRow` argument.
 *
 * Throws if the payload is a routed pair and the transaction was built without a route store: a silently
 * skipped second row is exactly the bug this module exists to prevent, and the transaction rolls back.
 * @param {{ leadTokenStore:{set:Function}, leadRouteStore:{set:Function} }} deps
 * @param {object} payload
 */
module.exports = {
  ROUTED_OWNER_ROWS_KIND, defersOwnerRowsToSessionCreate, routedOwnerRows, persistRoutedOwnerRows,
  writeDeferredOwnerRows,
};
