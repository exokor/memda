'use strict';

function ownerError(code, message, status, details = {}) {
  const error = new Error(message);
  error.code = code;
  error.status = status;
  Object.assign(error, details);
  return error;
}

function isReadOnlyMirror(session) {
  return !!(session && (
    session.readOnlyMirror === true
    || session.read_only_mirror === true
    || session._readOnlyMirror === true
    || session.ownership?.readonly === true
    || session.ownership?.readOnly === true
  ));
}

function createTerminalDraftOwnerResolver(options = {}) {
  const mode = String(options.mode || process.env.CTM_DRAFT_OWNER_ASSERT_MODE || 'projection').trim().toLowerCase();
  const currentInstanceId = typeof options.currentInstanceId === 'function'
    ? options.currentInstanceId
    : () => String(process.env.CTM_INSTANCE_ID || process.env.CTM_INSTANCE_TAG || 'local');
  const getCachedProjection = typeof options.getCachedProjection === 'function'
    ? options.getCachedProjection
    : () => ({ fresh: false, value: null });
  const refreshProjection = typeof options.refreshProjection === 'function'
    ? options.refreshProjection
    : async () => null;
  const getLiveSession = typeof options.getLiveSession === 'function'
    ? options.getLiveSession
    : () => null;
  const assertOwnerSync = typeof options.assertOwnerSync === 'function'
    ? options.assertOwnerSync
    : null;
 // a raw `!==`
  // here 409s a session stamped with a PRIOR instance id that is provably the same host on a
  // flapping fingerprint (see instance_lineage). Defaults to strict equality (`a === b`) for any
  // caller that doesn't know about lineage — server.js wires the real DB-backed
  // dbModule.isSameOwnerLineage here; this stays a real ownership guard either way, just a more
  // permissive one when lineage is available.
  const isSameOwnerLineage = typeof options.isSameOwnerLineage === 'function'
    ? options.isSameOwnerLineage
    : (a, b) => a === b;

  function decide(sessionId, ownership) {
    if (!ownership || typeof ownership !== 'object') return '';
    const local = String(ownership.currentInstanceId || currentInstanceId() || 'local').trim() || 'local';
    const owner = String(ownership.ownerInstanceId || ownership.currentOwnerInstanceId || '').trim();
    if (ownership.readonly === true || ownership.readOnly === true
        || (owner && owner !== local && !isSameOwnerLineage(owner, local))) {
      throw ownerError(
        'CTM_SESSION_OWNER_MISMATCH',
        'Image drafts can only be changed on the session owner',
        409,
        { sessionId, currentInstanceId: local, ownerInstanceId: owner },
      );
    }
    return owner || local;
  }

  return async function assertTerminalDraftOwner(sessionId) {
    const id = String(sessionId || '').trim();
    if (!id) throw ownerError('CTM_DRAFT_SESSION_REQUIRED', 'Session id is required', 400);
    if (mode === 'sync') {
      if (!assertOwnerSync) {
        throw ownerError('CTM_OWNERSHIP_UNAVAILABLE', 'Synchronous ownership fallback is unavailable', 503);
      }
      return assertOwnerSync(id);
    }

    const cached = getCachedProjection(id) || { fresh: false, value: null };
    if (cached.fresh) {
      const decision = decide(id, cached.value);
      if (decision) return decision;
    }

    let refreshError = null;
    try {
      const refreshed = await refreshProjection(id);
      const decision = decide(id, refreshed);
      if (decision) return decision;
    } catch (error) {
      if (error?.code === 'CTM_SESSION_OWNER_MISMATCH') throw error;
      refreshError = error;
    }

    const liveSession = getLiveSession(id);
    if (liveSession && !isReadOnlyMirror(liveSession)) {
      return String(currentInstanceId() || 'local').trim() || 'local';
    }
    throw ownerError(
      'CTM_OWNERSHIP_UNAVAILABLE',
      'Session ownership is temporarily unavailable',
      503,
      { sessionId: id, causeCode: String(refreshError?.code || '') },
    );
  };
}

module.exports = { createTerminalDraftOwnerResolver, isReadOnlyMirror };
