'use strict';

// The DEFERRED owner rows a lead launch hands over instead of writing them at prepare time: a BRAND-NEW
// session has no `ctm_sessions` row until `upsertSession` below writes it, and both `session_lead_token`
// and `session_lead_route` carry an FK to it. `writeDeferredOwnerRows` is their ONE writer and runs
// INSIDE this transaction (after `upsertSession`, on the same core handle), so the rows commit and roll
// back with the session they belong to: a bare token row (the native carrier) or the routed pair built
// by lib/session-create/lead-route-owner-rows.js#routedOwnerRows. It lives HERE, not in that module,
// because db.js loads this file and its forward closure has a ceiling (lint/test-reach-baseline.json).
const ROUTED_OWNER_ROWS_KIND = 'routed-owner-rows';

function writeDeferredOwnerRows(deps, payload) {
  if (!payload || payload.kind !== ROUTED_OWNER_ROWS_KIND) {
    deps.leadTokenStore.set(payload);
    return;
  }
  if (!deps.leadRouteStore || typeof deps.leadRouteStore.set !== 'function') {
    throw new TypeError('session-create-transaction: a routed owner-row payload requires deps.leadRouteStore');
  }
  deps.leadTokenStore.set(payload.tokenRow);
  deps.leadRouteStore.set(payload.routeRow);
}

function createSessionTransaction(deps) {
  return function createSessionWithStartupTask(opts) {
    const { sessionId, label, cmd, args, cwd, model_id, type, chatSessionId,
      sessionData, sessionOpts, workerRow, leadTokenRow, queueOriginCertificate } = opts;
    const db = deps.getCoreDb();
    db.transaction(() => {
      deps.insertStartupTaskRow(db, { sessionId, label, cmd, args, cwd, model_id, type, chatSessionId });
      deps.upsertSession(sessionId, sessionData, { ...(sessionOpts || {}), dbHandle: db });
      if (workerRow) deps.insertWorkerSession(workerRow, db);
      if (leadTokenRow) writeDeferredOwnerRows(deps, leadTokenRow);
      if (queueOriginCertificate) {
        if (queueOriginCertificate.sessionId !== sessionId) {
          throw Object.assign(new Error('Queue origin session differs from its transaction.'), { code: 'queue_origin_unproven' });
        }
        deps.queueOriginStore.insertOnHandle(db, queueOriginCertificate, { workerRow });
      }
    })();
    deps.flushWal();
  };
}

module.exports = { ROUTED_OWNER_ROWS_KIND, writeDeferredOwnerRows, createSessionTransaction };
