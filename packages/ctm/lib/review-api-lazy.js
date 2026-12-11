'use strict';

// api-reviews.js is NOT required at boot.
// It is inert until configured, so its boot-time setters are queued in this launcher and applied the
// first time one of its `S.*` entry points is read.
//
// This module exists (rather than living in server/init/12.js) because init/12.js is at its
// 1500-line ceiling; the launcher, its three getters and the path gate are ~55 lines.
//
// `handleReviewApi` needs more than a plain getter: server/parts/11-authorize-ws.js:990 reads it on
// EVERY authorized API request that `handlePromptApi` does not answer (probe: the fixture's own
// `GET /api/services/status` readiness poll loads the module at ~2.7 s into boot). So the getter
// returns a path-gated wrapper: only a path api-reviews can serve (`/api/reviews*`,
// `/api/review-comments/*` — api-reviews.js's own literals plus lib/review-owner-route.js
// REVIEW_ROUTE_TABLE, whose rows all live under `/api/review`) loads the module. Any other path
// answers `false`, exactly as the module's own walk did, and api-reviews stays out of require.cache
// until the review surface is actually used. `checkForChanges` is read only inside the 30 s review
// sweep (server/init/12.js), so it never fires during boot.

/**
 * Install the lazy api-reviews accessors on the server state object.
 *
 * @param {object} S the server state (`server/state.js`)
 * @param {{runCtm: object, loadCursor: object, scheduleRecent: object}} deps the boot modules whose
 *        helpers api-reviews is wired to (read at first use, never at install time)
 */
function installLazyReviewApi(S, { runCtm, loadCursor, scheduleRecent } = {}) {
  let apiReviews = null;
  const apiReviewsModule = () => {
    if (apiReviews) return apiReviews;
    const mod = require('../api-reviews');
    mod.setGitReadRunner((op, payload) => op === 'resolveFileReference'
      ? runCtm._runFileResolverWorkerOp(payload, { timeoutMs: 3000 })
      : runCtm._runWorktreeWorkerOp(op, payload, { timeoutMs: 60_000 }));
    mod.setSessionIdentityReader(loadCursor._loadCompactSessionIdentityOffThread);
    // The printed-path
    // evidence read — bounded (4 needles / 8 rows), off the main loop on the same interactive read
    // pool the compact identity read uses. Fail closed: a pool wedge returns [] and the grant
    // degrades to the explained `not-printed` refusal rather than a main-loop scan.
    mod.setSessionTextMentionReader((sessionId, needles) => scheduleRecent._offthreadRead({
      breaker: S._cursorReadPoolBreaker,
      op: 'findSessionTextMentions',
      payload: { dbPath: S.dbModule.getDbPath(), sessionId, needles },
      timeoutMs: 3000,
      onSuccess: res => Array.isArray(res?.texts) ? res.texts : [],
      onFail: () => [],
    }));
    mod.setReviewRegistry(S._reviewRepoRegistry);
    mod._getTrackedProjects = async () => S._reviewRepoRegistry.snapshot();
    apiReviews = mod;
    return mod;
  };
  Object.defineProperty(S, 'apiReviews', { get: apiReviewsModule, configurable: true });
  // api-reviews' entire route space, as a prefix (superset of every literal path in api-reviews.js +
  // lib/review-sources-api.js and every REVIEW_ROUTE_TABLE row). See the module header above.
  const REVIEW_PATH_PREFIX = /^\/api\/review/;
  let lazyReviewDispatch = null;
  Object.defineProperty(S, 'handleReviewApi', {
    get: () => {
      if (lazyReviewDispatch) return lazyReviewDispatch;
      lazyReviewDispatch = async function _lazyReviewDispatch(req, res, url) {
        const pathname = String((url && url.pathname) || '');
        if (!REVIEW_PATH_PREFIX.test(pathname)) return false;
        return apiReviewsModule().handleReviewApi(req, res, url);
      };
      return lazyReviewDispatch;
    },
    configurable: true,
  });
  Object.defineProperty(S, 'checkForChanges', { get: () => apiReviewsModule().checkForChanges, configurable: true });
}

module.exports = { installLazyReviewApi };
