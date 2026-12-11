'use strict';

const { viewerKey } = require('./aggregate-state');

const FENCED_DISCONNECT_CODES = new Set(['stale-socket-generation', 'viewer-disconnected']);

function includeAttachmentDiagnosticRow({
  viewerCount = 0,
  legacySubscriberCount = 0,
  runtimeSubscriberCount = 0,
} = {}) {
  return Number(viewerCount) > 0
    || Number(legacySubscriberCount) > 0
    || Number(runtimeSubscriberCount) > 0;
}

function targetAttachmentProjection(state, targetKey, expectedConnected = null) {
  const viewer = Object.values(state?.viewers || {}).find(row => row.viewerKey === targetKey);
  const rows = [];
  if (viewer) {
    rows.push({
      viewerKey: viewer.viewerKey,
      socketGeneration: viewer.socketGeneration,
      connected: expectedConnected === null ? viewer.connected === true : expectedConnected === true,
    });
  } else if (expectedConnected === true) {
    const at = targetKey.lastIndexOf('@');
    rows.push({
      viewerKey: targetKey,
      socketGeneration: Number(targetKey.slice(at + 1)) || 0,
      connected: true,
    });
  }
  return { session: {}, viewers: rows };
}

function createSessionAttachmentRegistry({ registry } = {}) {
  if (!registry
      || typeof registry.dispatchSync !== 'function'
      || typeof registry.preview !== 'function'
      || typeof registry.projection !== 'function'
      || typeof registry.snapshot !== 'function'
      || typeof registry.remove !== 'function'
      || typeof registry.diagnostics !== 'function') {
    throw new Error('SessionAttachmentRegistry requires the synchronous aggregate registry');
  }
  const observedBySession = new Map();
  let observations = 0;
  let connected = 0;
  let disconnected = 0;
  let duplicates = 0;
  let fenced = 0;
  let rejected = 0;
  let failures = 0;

  function observedSet(sessionId) {
    let set = observedBySession.get(sessionId);
    if (!set) {
      set = new Set();
      observedBySession.set(sessionId, set);
    }
    return set;
  }

  function forgetObserved(sessionId, key, set) {
    if (!set) return;
    set.delete(key);
    if (!set.size && observedBySession.get(sessionId) === set) {
      observedBySession.delete(sessionId);
    }
  }

  function settledNoop(reason) {
    return Object.freeze({ status: 'noop', reason });
  }

  function canConnect(input = {}) {
    try {
      const receipt = registry.preview(String(input.sessionId || ''), {
        type: 'viewer-connected',
        clientId: String(input.clientId || ''),
        socketGeneration: input.socketGeneration,
      });
      return receipt?.status !== 'rejected';
    } catch {
      /* HANDLE: preview threw -- treat as refused so the caller does not optimistically connect */
      return false;
    }
  }

  function observe(kind, input = {}) {
    const sessionId = String(input.sessionId || '');
    const clientId = String(input.clientId || '');
    const socketGeneration = input.socketGeneration;
    const key = viewerKey(clientId, socketGeneration);
    const expectedConnected = kind === 'connected';
    let set = observedBySession.get(sessionId);
    if (expectedConnected) {
      set = set || observedSet(sessionId);
      if (set.has(key)) {
        duplicates += 1;
        return settledNoop('duplicate-connect');
      }
      set.add(key);
      connected += 1;
    } else {
      if (!set || !set.delete(key)) return settledNoop('unobserved-disconnect');
      if (!set.size) observedBySession.delete(sessionId);
      disconnected += 1;
    }
    observations += 1;

    const type = expectedConnected ? 'viewer-connected' : 'viewer-disconnected';
    try {
      const receipt = registry.dispatchSync(sessionId, { type, clientId, socketGeneration });
      const violation = receipt?.violations?.[0]?.code || '';
      if (receipt?.status === 'rejected') {
        if (!expectedConnected && FENCED_DISCONNECT_CODES.has(violation)) {
          fenced += 1;
          return Object.freeze({ status: 'fenced', violation });
        }
        rejected += 1;
        if (expectedConnected) forgetObserved(sessionId, key, set);
      }
      return receipt;
    } catch {
      /* REPORT: aggregate dispatch threw -- caller keeps its prior attachment truth, observation count reflects the failure */
      failures += 1;
      if (expectedConnected) forgetObserved(sessionId, key, set);
      return Object.freeze({ status: 'failed' });
    }
  }

  function observeConnected(input) {
    return observe('connected', input);
  }

  function observeDisconnected(input) {
    return observe('disconnected', input);
  }

  function retireSession(sessionId) {
    const id = String(sessionId || '');
    if (!id) return false;
    observedBySession.delete(id);
    return registry.remove(id);
  }

  function isAttached(sessionId, client) {
    // O(1): read the raw aggregate state's viewers map (keyed by clientId) instead of
    // building/sorting the full frozen projection per lookup. `registry.snapshot` is a
    // hard constructor requirement (checked above), never an optional fast path.
    const targetKey = viewerKey(client?.clientId, client?.socketGeneration);
    const clientId = String(client?.clientId || '');
    const viewer = registry.snapshot(sessionId)?.viewers?.[clientId];
    return viewer?.viewerKey === targetKey && viewer?.connected === true;
  }

  function attachedSessionIds(client, options = {}) {
    const targetKey = viewerKey(client?.clientId, client?.socketGeneration);
    const limit = Math.max(1, Math.min(256, Number(options.limit) || 256));
    const ids = [];
    for (const [sessionId, observed] of observedBySession) {
      if (!observed.has(targetKey) || !isAttached(sessionId, client)) continue;
      ids.push(sessionId);
      if (ids.length >= limit) break;
    }
    return Object.freeze(ids);
  }

  function status() {
    return Object.freeze({
      schemaVersion: 1,
      authority: 'aggregate',
      observations,
      connected,
      disconnected,
      duplicates,
      fenced,
      rejected,
      failures,
      observedSessions: observedBySession.size,
    });
  }

  function diagnostics(sessionId) {
    const runtime = registry.diagnostics(sessionId);
    return Object.freeze({ ...runtime, attachmentAuthority: status() });
  }

  return Object.freeze({
    diagnostics,
    observeConnected,
    observeDisconnected,
    retireSession,
    status,
    includeDiagnosticRow: includeAttachmentDiagnosticRow,
    attachedSessionIds,
    canConnect,
    isAttached,
  });
}

module.exports = {
  createSessionAttachmentRegistry,
  includeAttachmentDiagnosticRow,
  targetAttachmentProjection,
};
