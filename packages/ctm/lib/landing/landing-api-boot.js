'use strict';

// Landing routes: the `S.landingApi.configure({...})` options, moved out of server/init/13.js — a
// file main keeps at its file-size cap, so the branch's additions had to live in a sibling module
// rather than inline. `probeLanding` is the tracking runtime's single-flight cache, shared with the
// sweep; every other entry is the same boot-scope surface the composition root already passed.

const { createLandingPublicationGuard } = require('../program/landing-publication-guard');

/**
 * Build the landing API's `configure()` options from the boot scope.
 *
 * `publicationHoldGuard`
 * is the program publication-hold guard — the authoritative decision for POST /api/landing/submit.
 * Built HERE, in the composition root, on purpose: lib/api/landing.js keeps NO static edge to the guard
 * (or to the hold-route module), so the many tests that load only landing.js pay nothing for it, and the
 * guard reads the program store through this process's own db module.
 *
 * @param {{S:object, handleMemda:{readJsonRequestBody:Function, sendJsonResponse:Function},
 *   pactiveSession:object}} deps the boot scope the options read
 * @returns {object} the options `S.landingApi.configure(...)` takes
 */
function landingApiConfigureOptions({ S, handleMemda, pactiveSession }) {
  return {
    probeLanding: ({ repo, sessions }) => S._workspaceTrackingRuntime.probeLanding({ repo, sessions }),
    liveSessions: () => pactiveSession._listableSessions().map(s => S._workspaceTrackingRuntime.describeSession(s)).filter(Boolean),
    sessionById: (id) => S.getSession(id),
    worktreePathForSession: (session) => session?.worktree_path || session?.cwd || null,
    readJsonRequestBody: handleMemda.readJsonRequestBody,
    sendJsonResponse: handleMemda.sendJsonResponse,
    onRunnerError: (error) => console.warn(`[landing] runner spawn failed: ${error?.message || error}`),
    cachedLandingForSession: (id) => { const s = S.getSession(id); return s ? { repo: S._workspaceTrackingRuntime.describeSession(s)?.repo || null, view: S._workspaceTrackingRuntime.landingView(s) } : null; },
    publicationHoldGuard: createLandingPublicationGuard({ dbModule: S.dbModule }),
  };
}

module.exports = { landingApiConfigureOptions };
