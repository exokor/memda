// @ts-check

// Rendering fixtures for Memda sessions deliver history through the production
// request/reply contract: the client admits a reply only when it carries the identity of
// a pending history request (request id, cycle, generations, cursor). A bare
// `MemdaSession.handleHistory({ id, messages })` is rejected while the activation request
// is pending, so the transcript never renders. `window.__admitMemdaHistory(payload)` opens
// (or reuses) the pending operation for the payload's lane and stamps its identity on the
// reply before handing it to the client. An explicit `historyRequestId` is never reopened,
// so stale-reply scenarios stay stale.
//
// Call once per test page, before `openCTM`. Rows still need the current row identity
// (`uuid`, plus `parentUuid` for a reply) -- the client builds its conversation tree from it.
async function installMemdaHistoryAdmission(page) {
  await page.addInitScript(() => {
    window.__admitMemdaHistory = (payload) => {
      const session = window._ctmState.sessions.get(payload.id);
      const ws = session && session.memdaState;
      if (!ws) throw new Error('Memda fixture session is not mounted');
      const mode = String(payload.mode || 'replace');
      const lane = mode === 'prepend' ? 'older'
        : (mode === 'newer' || mode === 'append' ? 'newer' : 'history');
      let requestId = Number(payload.historyRequestId || 0);
      const controller = ws.historyOperationController;
      let operation = requestId > 0 ? controller.operation(requestId) : null;
      if (!requestId) {
        operation = controller.operation(controller.diagnostics().activeRequestByLane[lane]);
      }
      if (!requestId && (!operation || operation.status !== 'pending')) {
        operation = controller.dispatch({
          mode,
          lane,
          transport: 'websocket',
          timelineIdentity: ws.historyLifecycle?.key?.timelineIdentity || null,
          cursor: payload.before || payload.afterCursor || payload.around || null,
          requestedGeneration: Number(ws._historyProjectionEpoch || 0),
          requestedOrderingGeneration: Number(ws._historyOrderingEpoch || 0),
          newCycle: mode === 'replace' || mode === 'around',
          timeoutMs: 0,
        }).operation;
      }
      const stamped = { ...payload, historyRequestId: requestId, mode };
      if (operation && operation.status === 'pending') {
        stamped.historyRequestId = operation.requestId;
        stamped.historyContractVersion = operation.contractVersion;
        stamped.historyCycleId = operation.cycleId;
        stamped.historyMode = operation.mode;
        stamped.requestedGeneration = operation.requestedGeneration;
        stamped.requestedOrderingGeneration = operation.requestedOrderingGeneration;
        stamped.requestedCursor = operation.cursor;
        ws.historyRequestSeq = operation.requestId;
        ws.historyRequestId = operation.requestId;
      }
      window.MemdaSession.handleHistory(stamped);
    };
  });
}

// A synthetic session exists only in the browser: the real server would answer its
// `memda-history-request` with `not_memda_session` and replace the injected transcript with a
// history-error state. Call once per test page, before `openCTM`, in fixtures that mount sessions
// the server does not know. Never use it in a spec that drives a real fake-Memda session.
async function swallowMemdaHistoryRequests(page) {
  await page.addInitScript(() => {
    const send = WebSocket.prototype.send;
    WebSocket.prototype.send = function sendWithoutMemdaHistoryRequests(payload) {
      try {
        if (JSON.parse(String(payload)).type === 'memda-history-request') return undefined;
      } catch { /* expected: not every frame is JSON */ }
      return send.call(this, payload);
    };
  });
}

// Mount a synthetic Memda session with a tall, scrollable message list. The outbound
// websocket send is stubbed so sending a message doesn't hit a real server.
async function mountScrollableMemdaSession(page, sessionId, messageCount) {
  await page.evaluate(({ id, count }) => {
    window.__memdaSent = [];
    const state = window._ctmState;
    const originalSend = state.ws.send.bind(state.ws);
    state.ws.send = (payload) => {
      try {
        const msg = JSON.parse(String(payload));
        if (msg.type === 'memda-message' || msg.type === 'memda-cancel' || msg.type === 'memda-history-request') {
          window.__memdaSent.push(msg);
          return;
        }
      } catch {}
      return originalSend(payload);
    };

    // Rendering fixtures still travel through the production request/reply contract. Synthetic
    // pages may omit a request id for readability; allocate one and register its exact lane before
    // delivering the reply. Explicit ids are never reopened, so stale-reply scenarios stay stale.
    window.__admitMemdaHistory = (payload) => {
      const session = state.sessions.get(payload.id);
      const ws = session && session.memdaState;
      if (!ws) throw new Error('Memda fixture session is not mounted');
      const mode = String(payload.mode || 'replace');
      const lane = mode === 'prepend' ? 'older'
        : (mode === 'newer' || mode === 'append' ? 'newer' : 'history');
      let requestId = Number(payload.historyRequestId || 0);
      const controller = ws.historyOperationController;
      let operation = requestId > 0 ? controller.operation(requestId) : null;
      if (!requestId) {
        operation = controller.operation(controller.diagnostics().activeRequestByLane[lane]);
      }
      if (!requestId && (!operation || operation.status !== 'pending')) {
        operation = controller.dispatch({
          mode,
          lane,
          transport: 'websocket',
          timelineIdentity: ws.historyLifecycle?.key?.timelineIdentity || null,
          cursor: payload.before || payload.afterCursor || payload.around || null,
          requestedGeneration: Number(ws._historyProjectionEpoch || 0),
          requestedOrderingGeneration: Number(ws._historyOrderingEpoch || 0),
          newCycle: mode === 'replace' || mode === 'around',
          timeoutMs: 0,
        }).operation;
      }
      if (operation && operation.status === 'pending') {
        requestId = operation.requestId;
        ws.historyRequestSeq = operation.requestId;
        ws.historyRequestId = operation.requestId;
        payload.historyContractVersion = operation.contractVersion;
        payload.historyCycleId = operation.cycleId;
        payload.historyMode = operation.mode;
        payload.requestedGeneration = operation.requestedGeneration;
        payload.requestedOrderingGeneration = operation.requestedOrderingGeneration;
        payload.requestedCursor = operation.cursor;
      }
      window.MemdaSession.handleHistory({ ...payload, historyRequestId: requestId, mode });
    };

    const container = document.createElement('div');
    container.className = 'memda-session';
    container.id = 'memda-session-' + id;
    document.getElementById('terminal-area').appendChild(container);
    state.sessions.set(id, {
      meta: { label: 'Memda Scroll', cwd: '/tmp/memda-scroll', type: 'memda', agentType: 'memda', chatSessionId: 'chat-' + id, model_id: 'fake-model', model_provider: 'fake' },
      container, memdaState: null,
    });
    if (Array.isArray(state.tabOrder) && !state.tabOrder.includes(id)) state.tabOrder.push(id);
    window.MemdaSession.renderSession(id);
    window.activateTab(id);

    const messages = [];
    for (let i = 0; i < count; i++) {
      messages.push({
        role: i % 2 === 0 ? 'user' : 'assistant',
        content: 'scroll-line-' + i + ' lorem ipsum dolor sit amet',
        timestamp: i + 1,
        uuid: `seed-${i}`,
        historyRowUuid: `seed-row-${i}`,
        displayParentUuid: i === 0 ? '' : `seed-${i - 1}`,
      });
    }
    // Force the message area to a small fixed height so it is actually scrollable in
    // the headless harness (scrollHeight > clientHeight). Injected as a STYLESHEET rule
    // (not inline on the node) so it survives the message area being rebuilt on a
    // re-render — otherwise an async re-render would un-constrain the area and break the
    // near-bottom math.
    if (!document.getElementById('memda-scroll-test-style')) {
      const style = document.createElement('style');
      style.id = 'memda-scroll-test-style';
      style.textContent = '.memda-messages{height:180px !important;max-height:180px !important;overflow-y:auto !important;}';
      document.head.appendChild(style);
    }

    window.__admitMemdaHistory({ id, messages });
  }, { id: sessionId, count: messageCount });

  await page.waitForFunction((id) => {
    const area = document.getElementById('memda-messages-' + id);
    return area && area.dataset.memdaRenderState === 'complete';
  }, sessionId);
}

module.exports = { installMemdaHistoryAdmission, swallowMemdaHistoryRequests, mountScrollableMemdaSession };
