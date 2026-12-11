'use strict';

(function exposeRootQueueActions(root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) root.CTMRootQueueActions = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function createApi() {
  function createRootQueueActions(dependencies = {}) {
    const access = dependencies.access;
    const sessions = dependencies.sessions;
    const fetcher = dependencies.fetch;
    const applySnapshot = dependencies.applySnapshot;
    const publish = dependencies.publish;
    const getQueueState = dependencies.getQueueState;
    const getToken = dependencies.getToken;

    function sessionIsCurrent(lease, sessionId, session) {
      return access.isCurrent(lease) && sessions.get(sessionId) === session;
    }

    function reportCurrentFailure(lease, sessionId, session, error) {
      if (!sessionIsCurrent(lease, sessionId, session)) return;
      dependencies.onError?.(error);
    }

    async function run(path, body) {
      const lease = access.capture();
      const snapshot = getQueueState();
      const sessionId = String(snapshot?.sessionId || '');
      if (!lease || !sessionId) return false;
      const session = sessions.get(sessionId);
      if (!session) return false;
      const requestBody = typeof body === 'function' ? body(snapshot) : body;
      const token = getToken();
      if (!sessionIsCurrent(lease, sessionId, session)) return false;

      try {
        const verifiedBeforeDispatch = await access.verifyCurrent(lease);
        if (!verifiedBeforeDispatch || !sessionIsCurrent(lease, sessionId, session)) return false;
        const response = await fetcher(`/api/queues/${encodeURIComponent(sessionId)}/${path}`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
          ...(requestBody === undefined ? {} : { body: JSON.stringify(requestBody) }),
        });
        if (!sessionIsCurrent(lease, sessionId, session)) return false;
        if (!response?.ok) {
          reportCurrentFailure(lease, sessionId, session, new Error('Queue action request failed.'));
          return false;
        }
        const data = await response.json();
        if (!sessionIsCurrent(lease, sessionId, session)) return false;
        const verified = await access.verifyCurrent(lease);
        if (!verified || !sessionIsCurrent(lease, sessionId, session)) return false;
        if (data?.sessionId !== sessionId) return false;
        if (!applySnapshot(data)) return false;
        if (!sessionIsCurrent(lease, sessionId, session)) return false;
        publish(data);
        return true;
      } catch (error) {
        reportCurrentFailure(lease, sessionId, session, new Error('Queue action request failed.'));
        return false;
      }
    }

    return Object.freeze({
      queueAction: action => {
        return run(encodeURIComponent(String(action || '')), undefined);
      },
      toggleQueueMode: () => run('mode', queue => ({ mode: queue?.mode === 'auto' ? 'manual' : 'auto' })),
    });
  }

  return Object.freeze({ createRootQueueActions });
});
