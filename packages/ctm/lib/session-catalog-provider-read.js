'use strict';

// The catalog provider of
// one session, read OFF the main thread for apiSessionMessages' conversation-less-provider early
// return (lib/api/session-messages.js `_settledEmptyPageForCatalog`).
//
// Why off-thread: on the main thread this read trips lib/main-db-census.js' request guard
// (CTM_MAIN_DB_REQUEST_FORBIDDEN, REQUEST_MODE 'throw' by default), which the caller's fallthrough
// would turn into a feature that silently never fires in production.
//
// It reuses the existing read-pool op `getSessionIdentitiesCompact` (lib/transcript-read-ops.js),
// which already selects ctm_sessions.provider and the session's agent_sessions rows -- no new
// worker op. It lives here, not in a server/parts file, so the split server's statement map
// (lint/split-plans) is untouched; server/init/14.js wires it into sessionMessagesApi.configure.
//
// The caller falls through to today's source resolution on any failure, so 1500 ms is a fail-fast
// bound: a wedge here must cost one v4 poll, never the page.

const READ_TIMEOUT_MS = 1500;

/**
 * @param {{ runReadPoolOp: (op: string, payload: object, options: object) => Promise<any>,
 *           getDbPath: () => string }} deps
 * @returns {(sessionId: string) => Promise<{ provider: string, agentSessionCount: number }>}
 */
function createSessionCatalogProviderReader({ runReadPoolOp, getDbPath }) {
  if (typeof runReadPoolOp !== 'function') throw new TypeError('runReadPoolOp is required');
  if (typeof getDbPath !== 'function') throw new TypeError('getDbPath is required');
  return async function readSessionCatalogProviderOffThread(sessionId) {
    const id = String(sessionId || '').trim();
    if (!id) return { provider: '', agentSessionCount: 0 };
    const res = await runReadPoolOp('getSessionIdentitiesCompact', {
      dbPath: getDbPath(),
      ids: [id],
    }, {
      requestClass: 'interactive',
      timeoutMs: READ_TIMEOUT_MS,
      telemetryReason: 'session-catalog-provider',
    });
    const identity = res?.identities?.[id] || null;
    return {
      provider: String(identity?.ctmProvider || ''),
      agentSessionCount: Array.isArray(identity?.agentSessionIds) ? identity.agentSessionIds.length : 0,
    };
  };
}

module.exports = { createSessionCatalogProviderReader, READ_TIMEOUT_MS };
