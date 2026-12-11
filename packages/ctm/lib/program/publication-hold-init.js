'use strict';

// The program publication-hold
// route registration (GET/POST /api/programs/:id/publication-hold), moved out of server/init/13.js — a
// file main keeps at its file-size cap, so the branch's additions had to live in a sibling module rather
// than inline. api-router.js only DISPATCHES: a module under lib/api/ is not registered on its own, and
// tools/generate-route-golden.js#buildTable() requires every lib/api/*.js and calls register() itself — so
// this call plus that one must stay idempotent (program-publication-hold.js guards against double
// registration through listRegisteredRoutes()). Registered at the SAME point in the boot order as before,
// beside the landing routes.

/**
 * Register the program publication-hold routes on the shared api-router, beside the landing routes. The
 * api module is parked on `S` (the same place the other clusters keep theirs) so a caller can reach it.
 *
 * @param {{S:object, handleMemda:{readJsonRequestBody:Function, sendJsonResponse:Function}}} ctx
 * @returns {object} the api module (its `.register()` is idempotent)
 */
function registerRoutes({ S, handleMemda } = {}) {
  S.programPublicationHoldApi = require('../api/program-publication-hold');
  S.programPublicationHoldApi.configure({
    dbModule: S.dbModule,
    readJsonRequestBody: handleMemda.readJsonRequestBody,
    sendJsonResponse: handleMemda.sendJsonResponse,
  });
  S.programPublicationHoldApi.register();
  return S.programPublicationHoldApi;
}

module.exports = { registerRoutes };
