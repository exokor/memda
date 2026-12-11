'use strict';

// A small NEW module for the codex session-store stats/prune cluster -- GET
// /api/codex/session-store, POST /api/codex/session-store/prune. Both
// /api/codex/session-store, POST /api/codex/session-store/prune. Both
// bodies move here VERBATIM (neither had a top-level function name in
// server.js). The `_codexSessionStoreStatsCache`/`CODEX_SESSION_STORE_STATS_TTL_MS`
// state used to live as module-level `let`/`const` in server.js -- grepping
// server.js confirmed both were read/written ONLY inside these two route
// bodies, so the state moves here too rather than being threaded back
// through configure() (which would have needed a getter/setter pair to
// survive server.js's TDZ-safe-but-stale-value hazard for `let` bindings
// reassigned after configure() runs -- see lib/ws/lifecycle.js's
// `_sessionStream` dep for an existing instance of that exact hazard this
// module sidesteps by owning the cache outright).

const { registerApiRoutes } = require('../api-router');
const { intFlag } = require('../env-flags');

let _deps = null;
let _codexSessionStoreStatsCache = null;
// Routed through lib/env-flags.js (not a raw process.env read) -- the
// relocation from server.js is also the opportunity to fix this one's
// routing, since it's the only site that ever read this flag.
const CODEX_SESSION_STORE_STATS_TTL_MS = Math.max(5000, intFlag('CTM_CODEX_SESSION_STORE_STATS_TTL_MS', 60000));

function configure({ computeCodexSessionStoreStats, pruneCodexSession, sendJsonResponse, errorSink, readJsonRequestBody } = {}) {
  _deps = { computeCodexSessionStoreStats, pruneCodexSession, sendJsonResponse, errorSink, readJsonRequestBody };
}

// Verbatim move of the legacy GET /api/codex/session-store inline body.
async function handleCodexSessionStore(req, res, url) {
  try {
    const forceFresh = url.searchParams.get('fresh') === '1';
    const now = Date.now();
    if (!forceFresh && _codexSessionStoreStatsCache
        && (now - _codexSessionStoreStatsCache.computedAt) < CODEX_SESSION_STORE_STATS_TTL_MS) {
      return _deps.sendJsonResponse(res, 200, { ...(_codexSessionStoreStatsCache), cached: true });
    }
    const stats = await _deps.computeCodexSessionStoreStats({ topN: 20 });
    _codexSessionStoreStatsCache = stats;
    return _deps.sendJsonResponse(res, 200, { ...stats, cached: false });
  } catch (error) {
    _deps.errorSink.report('api:codex-session-store', error);
    return _deps.sendJsonResponse(res, 500, { ok: false, error: 'session_store_stats_failed' });
  }
}

// Verbatim move of the legacy POST /api/codex/session-store/prune inline body.
async function handleCodexSessionStorePrune(req, res) {
  try {
    const body = await _deps.readJsonRequestBody(req, { limitBytes: 4096 });
    if (body?.confirm !== true) {
      return _deps.sendJsonResponse(res, 400, {
        ok: false,
        error: 'confirmation_required',
        message: 'Set confirm:true to prune a codex session. Pruning is never automatic.',
      });
    }
    const result = await _deps.pruneCodexSession({ sessionId: body?.sessionId, action: body?.action });
    _codexSessionStoreStatsCache = null; // next GET recomputes after the prune
    return _deps.sendJsonResponse(res, result.ok ? 200 : 422, result);
  } catch (error) {
    _deps.errorSink.report('api:codex-session-store-prune', error);
    return _deps.sendJsonResponse(res, 500, { ok: false, error: 'session_store_prune_failed' });
  }
}

function register() {
  registerApiRoutes('codex-store', [
    { method: 'GET', path: '/api/codex/session-store', handler: (req, res, url) => handleCodexSessionStore(req, res, url) },
    { method: 'POST', path: '/api/codex/session-store/prune', handler: (req, res) => handleCodexSessionStorePrune(req, res) },
  ]);
}

module.exports = { configure, register };
