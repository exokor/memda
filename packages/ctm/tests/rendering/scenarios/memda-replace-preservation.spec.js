// @ts-check

// A just-sent user prompt AND a run-interrupted terminal card used to vanish from the Web tab
// within minutes of a replace-mode history reply that was bigger-but-older than what was already
// rendered. This spec drives the real client code paths (handleUser / handleProgress / handleHistory)
// through window.MemdaSession, mirroring the mountSyntheticSession pattern used by
// memda-hidden-turn.spec.js, to prove:
//   (a) a bigger-but-older replace page never regresses the rendered tail — the live
//       user prompt and terminal card survive.
//   (b) a prompt-outbox ghost survives a replace lacking its echo and retires (with no
//       duplicate rendering) once the durable echo lands.
// Restart+reload gated: this exercises public/js/memda-session.js and
// public/js/prompt-outbox.js directly through the dev harness — no claim is made about
// primary (3456) behavior until a restart + browser reload happens there.

const { test, expect } = require('@playwright/test');
const { openCTM, installRenderIsolation } = require('../helpers/terminal-helpers');
installRenderIsolation(test);

async function mountSyntheticSession(page, sessionId) {
  await page.evaluate((id) => {
    const state = window._ctmState;
    const container = document.createElement('div');
    container.className = 'memda-session active';
    container.id = 'memda-session-' + id;
    document.getElementById('terminal-area').appendChild(container);
    state.sessions.set(id, {
      id,
      meta: {
        label: 'Replace preservation',
        cwd: '/tmp/memda-replace-preservation',
        type: 'memda',
        agentType: 'memda',
      },
      container,
      memdaState: null,
    });
    if (Array.isArray(state.tabOrder) && !state.tabOrder.includes(id)) state.tabOrder.push(id);
    state.activeTab = id;
    window.MemdaSession.renderSession(id);
  }, sessionId);
}

for (const superseded of [false, true]) {
  test(`HTTP history fallback ${superseded ? 'cannot settle a newer request through echoed headers' : 'commits its own healthy reply'}`, async ({ page }, testInfo) => {
    await openCTM(page);
    const id = `memda-http-closure-${superseded ? 'stale' : 'healthy'}`;
    await mountSyntheticSession(page, id);
    let heldRoute;
    let announceHeld;
    const held = new Promise((resolve) => { announceHeld = resolve; });
    await page.route('**/api/session/messages?**', (route) => {
      if (new URL(route.request().url()).searchParams.get('id') !== id) return route.continue();
      heldRoute = route;
      announceHeld();
    });
    await page.evaluate((sessionId) => {
      const state = window._ctmState;
      const send = state.ws.send.bind(state.ws);
      window.__httpClosureRequests = [];
      state.ws.send = (payload) => {
        const message = JSON.parse(String(payload));
        if (message.id === sessionId && message.type === 'memda-history-request') {
          window.__httpClosureRequests.push(message);
          return;
        }
        return send(payload);
      };
      const api = window.MemdaSession;
      api.requestHistory(sessionId, 'closure-baseline', { force: true, watermark: false });
      const baseline = window.__httpClosureRequests.at(-1);
      api.handleHistory({
        ...baseline, type: 'memda-history', requestedCursor: baseline.historyCursor,
        messages: [{ role: 'user', content: 'LAST GOOD CLOSURE VIEW', historyRowUuid: 'closure-baseline' }], total: 1,
      });
      api.requestHistory(sessionId, 'closure-fallback', { force: true, watermark: false });
      const failed = window.__httpClosureRequests.at(-1);
      api.handleHistory({
        ...failed, type: 'memda-history', requestedCursor: failed.historyCursor,
        messages: [], degraded: true, degradedReason: 'meta_unavailable',
      });
    }, id);
    await held;
    const fallbackId = Number(new URL(heldRoute.request().url()).searchParams.get('historyRequestId'));
    const expected = await page.evaluate(({ sessionId, oldRequestId, replace }) => {
      const api = window.MemdaSession;
      if (replace) api.requestHistory(sessionId, 'closure-newer', { force: true, watermark: false });
      const ws = api.getState(sessionId);
      const owner = ws.historyOperationController;
      const operation = replace ? owner.operation(ws.historyRequestId) : owner.operation(oldRequestId);
      ws._historyFallbackFailures = 1;
      const progress = { phase: 'closure-progress', processed: 7 };
      ws.historyLifecycle.importProgress = progress;
      return { operation, oldStatus: owner.operation(oldRequestId).status, progress };
    }, { sessionId: id, oldRequestId: fallbackId, replace: superseded });
    expect(expected.oldStatus).toBe(superseded ? 'superseded' : 'pending');
    const operation = expected.operation;
    await heldRoute.fulfill({
      status: 200,
      contentType: 'application/json',
      headers: {
        'X-CTM-History-Request-Id': String(operation.requestId),
        'X-CTM-History-Contract-Version': String(operation.contractVersion),
        'X-CTM-History-Cycle-Id': String(operation.cycleId),
        'X-CTM-History-Mode': operation.mode,
        'X-CTM-History-Cursor': encodeURIComponent(operation.cursor || ''),
        'X-CTM-History-Requested-Generation': String(operation.requestedGeneration || 0),
        'X-CTM-History-Requested-Ordering-Generation': String(operation.requestedOrderingGeneration || 0),
      },
      body: JSON.stringify({
        messages: [{ role: 'user', content: 'HTTP CLOSURE RESPONSE', historyRowUuid: 'closure-response' }],
        total: 1, has_more: false,
        importProgress: { phase: 'reply-progress', processed: 99 },
        projection: { valid: true, epoch: 17, orderingEpoch: 6, status: 'healthy' },
      }),
    });
    await page.waitForFunction((sessionId) => window.MemdaSession.getState(sessionId)._historyFallbackInFlight === false, id);
    const observed = await page.evaluate(({ sessionId, requestId }) => {
      const ws = window.MemdaSession.getState(sessionId);
      return {
        status: ws.historyOperationController.operation(requestId).status,
        rows: ws.messages.map((row) => row.historyRowUuid),
        failures: ws._historyFallbackFailures,
        progress: ws.historyLifecycle.importProgress,
        projection: Number(ws._historyProjectionEpoch || 0),
      };
    }, { sessionId: id, requestId: operation.requestId });
    expect(observed.status).toBe(superseded ? 'pending' : 'succeeded');
    expect(observed.rows).toContain(superseded ? 'closure-baseline' : 'closure-response');
    expect(observed.failures).toBe(superseded ? 1 : 0);
    expect(observed.projection).toBe(superseded ? 0 : 17);
    expect(observed.progress).toEqual(superseded ? expected.progress : { phase: 'reply-progress', processed: 99 });
    const messages = page.locator(`#memda-messages-${id}`);
    await expect(messages).toContainText(superseded ? 'LAST GOOD CLOSURE VIEW' : 'HTTP CLOSURE RESPONSE');
    if (superseded) await expect(messages).not.toContainText('HTTP CLOSURE RESPONSE');
    await testInfo.attach('http-history-closure-view', { body: await messages.screenshot(), contentType: 'image/png' });
  });
}

for (const refreshShell of [false, true]) {
  test(`healthy HTTP history survives ${refreshShell ? 'actual session-list shell hydration' : 'an unchanged session shell'}`, async ({ page }) => {
    await openCTM(page);
    const id = `memda-shell-http-${refreshShell ? 'refresh' : 'control'}`;
    await mountSyntheticSession(page, id);
    let heldRoute;
    let announceHeld;
    const held = new Promise((resolve) => { announceHeld = resolve; });
    await page.route('**/api/session/messages?**', (route) => {
      if (new URL(route.request().url()).searchParams.get('id') !== id) return route.continue();
      heldRoute = route;
      announceHeld();
    });
    try {
      await page.evaluate((sessionId) => {
        const state = window._ctmState;
        const socket = state.ws;
        const originalSend = socket.send;
        socket.send = (payload) => {
          const message = JSON.parse(String(payload));
          if (message.id === sessionId && message.type === 'memda-history-request') return;
          return originalSend.call(socket, payload);
        };
        window.__restoreShellHttpSocket = () => { socket.send = originalSend; };
        const api = window.MemdaSession;
        api.requestHistory(sessionId, 'shell-http-fallback', { force: true, watermark: false });
        const ws = api.getState(sessionId);
        const operation = ws.historyOperationController.operation(ws.historyRequestId);
        api.handleHistory({
          id: sessionId, historyRequestId: operation.requestId,
          historyContractVersion: operation.contractVersion, historyCycleId: operation.cycleId,
          historyMode: operation.mode, requestedCursor: operation.cursor,
          requestedGeneration: operation.requestedGeneration,
          requestedOrderingGeneration: operation.requestedOrderingGeneration,
          mode: operation.mode, messages: [], degraded: true, degradedReason: 'meta_unavailable',
        });
      }, id);
      await held;
      const params = new URL(heldRoute.request().url()).searchParams;
      const requestId = Number(params.get('historyRequestId'));
      const audit = await page.evaluate(({ sessionId, refresh, pendingId }) => {
        const state = window._ctmState;
        const before = state.sessions.get(sessionId);
        const ws = before.memdaState;
        const controller = ws.historyOperationController;
        const after = refresh
          ? window._ensureMemdaSessionClientShape(sessionId, { ...before.meta, label: 'Hydrated presentation shell' })
          : before;
        return { shellChanged: before !== after, stateRetained: after.memdaState === ws,
          controllerRetained: after.memdaState.historyOperationController === controller,
          operation: controller.operation(pendingId).status, inflight: ws._historyFallbackInFlight };
      }, { sessionId: id, refresh: refreshShell, pendingId: requestId });
      expect(audit).toEqual({ shellChanged: refreshShell, stateRetained: true, controllerRetained: true,
        operation: 'pending', inflight: true });
      await heldRoute.fulfill({
        status: 200, contentType: 'application/json',
        headers: {
          'X-CTM-History-Request-Id': params.get('historyRequestId'),
          'X-CTM-History-Contract-Version': params.get('historyContractVersion'),
          'X-CTM-History-Cycle-Id': params.get('historyCycleId'),
          'X-CTM-History-Mode': params.get('historyMode'),
          'X-CTM-History-Cursor': encodeURIComponent(params.get('historyCursor') || ''),
          'X-CTM-History-Requested-Generation': params.get('requestedGeneration'),
          'X-CTM-History-Requested-Ordering-Generation': params.get('requestedOrderingGeneration'),
        },
        body: JSON.stringify({ messages: [{ role: 'user', content: 'HEALTHY RETAINED OWNER', historyRowUuid: 'shell-http-row' }],
          total: 1, has_more: false }),
      });
      await expect.poll(() => page.evaluate(({ sessionId, pendingId }) => (
        window.MemdaSession.getState(sessionId).historyOperationController.operation(pendingId).status
      ), { sessionId: id, pendingId: requestId })).toBe('succeeded');
      const stateAfter = await page.evaluate((sessionId) => {
        const ws = window.MemdaSession.getState(sessionId);
        return { loaded: ws.historyStatus, inflight: ws._historyFallbackInFlight,
          failures: ws._historyFallbackFailures, rows: ws.messages.map((row) => row.historyRowUuid) };
      }, id);
      expect(stateAfter).toEqual({ loaded: 'loaded', inflight: false, failures: 0, rows: ['shell-http-row'] });
      await expect(page.locator(`#memda-messages-${id}`)).toContainText('HEALTHY RETAINED OWNER');
    } finally {
      if (!page.isClosed()) await page.evaluate(() => window.__restoreShellHttpSocket?.());
    }
  });
}

test('rejected history metadata cannot erase the admitted import banner', async ({ page }) => {
  await openCTM(page);
  const id = 'memda-import-admission-owner';
  await mountSyntheticSession(page, id);
  await page.evaluate((sessionId) => {
    const socket = window._ctmState.ws;
    const originalSend = socket.send;
    socket.send = (payload) => {
      const message = JSON.parse(String(payload));
      if (message.id === sessionId && message.type === 'memda-history-request') return;
      return originalSend.call(socket, payload);
    };
    try {
      const api = window.MemdaSession;
      api.requestHistory(sessionId, 'import-admission-seed', { force: true, watermark: false });
      const ws = api.getState(sessionId);
      const operation = ws.historyOperationController.operation(ws.historyRequestId);
      const reply = {
        id: sessionId, historyRequestId: operation.requestId,
        historyContractVersion: operation.contractVersion, historyCycleId: operation.cycleId,
        historyMode: operation.mode, requestedCursor: operation.cursor,
        requestedGeneration: operation.requestedGeneration,
        requestedOrderingGeneration: operation.requestedOrderingGeneration,
        mode: 'replace', total: 1,
        messages: [{ role: 'user', content: 'ADMITTED IMPORT ROW', historyRowUuid: 'import-admission-row' }],
      };
      api.handleHistory({ ...reply, importProgress: { state: 'importing', ingestedBytes: 1048576, totalBytes: 8388608 } });
      if (ws.historyOperationController.operation(operation.requestId).status !== 'succeeded') {
        throw new Error('import baseline must be admitted');
      }
      api.requestHistory(sessionId, 'import-admission-pending', { force: true, watermark: false });
      const pending = ws.historyOperationController.operation(ws.historyRequestId);
      window.__importAdmissionFixture = {
        reply: { ...reply, historyRequestId: pending.requestId,
          historyContractVersion: pending.contractVersion, historyCycleId: pending.cycleId,
          historyMode: pending.mode, requestedCursor: pending.cursor,
          requestedGeneration: pending.requestedGeneration,
          requestedOrderingGeneration: pending.requestedOrderingGeneration },
        requestId: pending.requestId,
      };
    } finally {
      socket.send = originalSend;
    }
  }, id);
  const banner = page.locator(`#memda-messages-${id} .memda-history-content-status`);
  await expect(banner).toContainText('History import incomplete — 1.0 of 8.0 MB imported.');
  for (const suppliesProgress of [true, false]) {
    const observed = await page.evaluate(({ sessionId, supplies }) => {
      const fixture = window.__importAdmissionFixture;
      const invalid = { ...fixture.reply, historyRequestId: fixture.requestId + 100 };
      if (supplies) invalid.importProgress = { state: 'active', ingestedBytes: 8388608, totalBytes: 8388608 };
      window.MemdaSession.handleHistory(invalid);
      const ws = window.MemdaSession.getState(sessionId);
      return { progress: ws.historyLifecycle.importProgress,
        operation: ws.historyOperationController.operation(fixture.requestId).status,
        rows: ws.messages.map((row) => row.historyRowUuid) };
    }, { sessionId: id, supplies: suppliesProgress });
    expect(observed.progress).toEqual({ state: 'importing', ingestedBytes: 1048576, totalBytes: 8388608 });
    expect(observed.operation).toBe('pending');
    expect(observed.rows).toEqual(['import-admission-row']);
    await expect(banner).toContainText('History import incomplete — 1.0 of 8.0 MB imported.');
  }
  const status = await page.evaluate((sessionId) => {
    const fixture = window.__importAdmissionFixture;
    window.MemdaSession.handleHistory({ ...fixture.reply,
      importProgress: { state: 'active', ingestedBytes: 8388608, totalBytes: 8388608 } });
    return window.MemdaSession.getState(sessionId).historyOperationController.operation(fixture.requestId).status;
  }, id);
  expect(status).toBe('succeeded');
  await expect(banner).toHaveCount(0);
  await expect(page.locator(`#memda-messages-${id}`)).toContainText('ADMITTED IMPORT ROW');
});

for (const ownerChange of ['unchanged', 'hydrated', 'replaced']) {
  test(`captured repair deadline respects its actual ${ownerChange} owner`, async ({ page }) => {
    await openCTM(page);
    const id = `memda-queued-repair-${ownerChange}`;
    await mountSyntheticSession(page, id);
    try {
      await page.evaluate((sessionId) => {
        const api = window.MemdaSession;
        const state = window._ctmState;
        const socket = state.ws;
        const originalSend = socket.send;
        socket.send = (payload) => {
          const message = JSON.parse(String(payload));
          if (message.id === sessionId && message.type === 'memda-history-reproject') return;
          return originalSend.call(socket, payload);
        };
        window.__restoreQueuedRepairSocket = () => { socket.send = originalSend; };
        api.handleUser({ id: sessionId, content: 'OWNED REPAIR ROW', messageUuid: 'queued-repair-row' });
        const ws = api.getState(sessionId);
        const nativeSetTimeout = window.setTimeout;
        const captured = new Map();
        window.setTimeout = function(callback, delay, ...args) {
          const handle = nativeSetTimeout.call(window, callback, delay, ...args);
          captured.set(handle, { delay, invoke: () => callback(...args) });
          return handle;
        };
        try {
          if (!api._requestHistoryReprojectionForTest(ws, 'queued-repair-owner')) throw new Error('repair request was not dispatched');
          const operation = ws._historyRepairRegistry.requestsById.get(ws._historyReprojectRequestId);
          const entry = ws._requestDeadlines[operation.deadlineKey];
          const timer = captured.get(entry.timer);
          if (!timer || timer.delay !== 30_000 || operation.status !== 'pending') throw new Error('actual repair deadline was not captured');
          window.__queuedRepairProbe = { ws, controller: ws.historyOperationController,
            operation, entry, timer, key: operation.deadlineKey };
        } finally {
          window.setTimeout = nativeSetTimeout;
        }
      }, id);
      if (ownerChange === 'replaced') {
        await page.evaluate((sessionId) => {
          const state = window._ctmState;
          const previous = state.sessions.get(sessionId);
          window.MemdaSession.disposeSession(sessionId, 'queued-repair-replacement');
          previous.container.remove();
          state.sessions.delete(sessionId);
        }, id);
        await mountSyntheticSession(page, id);
        await page.evaluate((sessionId) => {
          const api = window.MemdaSession;
          api.handleUser({ id: sessionId, content: 'REPLACEMENT HEALTHY ROW', messageUuid: 'queued-replacement-row' });
          if (!api._requestHistoryReprojectionForTest(api.getState(sessionId), 'replacement-repair-owner')) {
            throw new Error('replacement repair request was not dispatched');
          }
        }, id);
      } else if (ownerChange === 'hydrated') {
        const hydrated = await page.evaluate((sessionId) => {
          const before = window._ctmState.sessions.get(sessionId);
          const after = window._ensureMemdaSessionClientShape(sessionId, { ...before.meta, label: 'Queued repair hydration' });
          return { shellChanged: before !== after, stateRetained: after.memdaState === before.memdaState,
            controllerRetained: after.memdaState.historyOperationController === before.memdaState.historyOperationController };
        }, id);
        expect(hydrated).toEqual({ shellChanged: true, stateRetained: true, controllerRetained: true });
      }
      const observed = await page.evaluate(({ sessionId, replaced }) => {
        const api = window.MemdaSession;
        const ws = api.getState(sessionId);
        const probe = window.__queuedRepairProbe;
        const operation = ws._historyRepairRegistry.requestsById.get(ws._historyReprojectRequestId);
        const entry = ws._requestDeadlines[operation.deadlineKey];
        if ((ws !== probe.ws) !== replaced || (ws.historyOperationController !== probe.controller) !== replaced) {
          throw new Error('the requested actual private owner boundary was not established');
        }
        if (operation.requestId !== probe.operation.requestId || operation.deadlineKey !== probe.key || operation.status !== 'pending') {
          throw new Error('the registered repair identity/slot precondition was not established');
        }
        const snapshot = () => JSON.stringify({
          messages: ws.messages, pending: ws._historyReprojectPending,
          error: ws.historyIntegrityError, repairState: ws.historyRepairState,
          repairWarning: ws.historyRepairWarning, activeRepair: ws._historyRepairRegistry.activeRequestId,
          operations: Array.from(ws._historyRepairRegistry.requestsById.values()),
          deadlines: ws._requestDeadlines,
        });
        const before = snapshot();
        // Deliver the actual callback directly to qualify owner/slot admission without a wall wait.
        // Native clearTimeout suppresses cleared timer tasks; this is not a claim that it does not.
        window.clearTimeout(probe.entry.timer);
        probe.timer.invoke();
        return { status: operation.status, pending: ws._historyReprojectPending,
          exactEntryRetained: ws._requestDeadlines[operation.deadlineKey] === entry,
          exactTimerRetained: ws._requestDeadlines[operation.deadlineKey]?.timer === entry.timer,
          untouched: snapshot() === before, deadlineRemoved: !ws._requestDeadlines[operation.deadlineKey],
          timedOutCopy: /timed out/i.test(ws.historyIntegrityError || '') };
      }, { sessionId: id, replaced: ownerChange === 'replaced' });
      if (ownerChange === 'replaced') {
        expect(observed).toMatchObject({ status: 'pending', pending: true, exactEntryRetained: true,
          exactTimerRetained: true, untouched: true, deadlineRemoved: false, timedOutCopy: false });
        await expect(page.locator(`#memda-messages-${id}`)).toContainText('REPLACEMENT HEALTHY ROW');
      } else {
        expect(observed).toMatchObject({ status: 'timed_out', pending: false, deadlineRemoved: true, timedOutCopy: true });
        await expect(page.locator(`#memda-messages-${id}`)).toContainText('OWNED REPAIR ROW');
      }
    } finally {
      if (!page.isClosed()) await page.evaluate(() => window.__restoreQueuedRepairSocket?.());
    }
  });
}

test('terminal history disposal cancels registered repair clocks without losing the retained view or draft', async ({ page }) => {
  // Install before navigation/timer creation. This exercises the browser's installed
  // clock and real registration/cancellation paths, not native elapsed-time or BFCache.
  await page.clock.install();
  await openCTM(page);
  const id = 'memda-terminal-retirement';
  await mountSyntheticSession(page, id);
  try {
    await page.evaluate((sessionId) => {
      const api = window.MemdaSession;
      const socket = window._ctmState.ws;
      const originalSend = socket.send;
      const requests = [];
      socket.send = (payload) => {
        const message = JSON.parse(String(payload));
        if (message.id === sessionId && ['memda-history-request', 'memda-history-reproject'].includes(message.type)) {
          requests.push(message);
          return;
        }
        return originalSend.call(socket, payload);
      };
      window.__restoreTerminalRetirementSocket = () => { socket.send = originalSend; };
      api.handleUser({ id: sessionId, content: 'RETAINED TERMINAL VIEW', messageUuid: 'terminal-retirement-row' });
      const ws = api.getState(sessionId);
      if (!api._requestHistoryReprojectionForTest(ws, 'retirement-banner')) throw new Error('first repair not registered');
      api.handleHistoryReprojectResult({ id: sessionId, requestId: ws._historyReprojectRequestId, status: 'deferred' });
      if (!ws._historyRepairTimer || !ws._historyAutoRetryTimer) throw new Error('deferred repair did not register escalation and auto retry');
      if (!api._requestHistoryReprojectionForTest(ws, 'retirement-pending')) throw new Error('second repair not registered');
      const operation = ws._historyRepairRegistry.requestsById.get(ws._historyReprojectRequestId);
      if (operation.status !== 'pending' || !ws._requestDeadlines[operation.deadlineKey]) throw new Error('actual pending repair deadline missing');
      window.__terminalRetirement = { ws, controller: ws.historyOperationController, operation, requests };
    }, id);
    await page.locator(`#memda-input-${id}`).fill('KEEP THIS UNSENT DRAFT');
    const disposed = await page.evaluate((sessionId) => {
      const api = window.MemdaSession;
      const probe = window.__terminalRetirement;
      const ws = probe.ws;
      const snapshot = () => JSON.stringify({
        messages: ws.messages, repairStatus: probe.operation.status,
        pending: ws._historyReprojectPending, repairState: ws.historyRepairState,
        repairWarning: ws.historyRepairWarning, integrityError: ws.historyIntegrityError,
        activeRepair: ws._historyRepairRegistry.activeRequestId,
        deadlines: Object.keys(ws._requestDeadlines), auto: ws._historyAutoRetryTimer || 0,
        banner: ws._historyRepairTimer || 0, attempts: ws._historyAutoRetryAttempts || 0,
        requests: probe.requests.length,
      });
      const result = api.disposeSession(sessionId, 'browser-terminal-retirement');
      probe.afterDispose = snapshot();
      probe.snapshot = snapshot;
      return { result, retired: probe.controller.diagnostics().disposed,
        ownerRetained: api.getState(sessionId) === ws && ws.historyOperationController === probe.controller,
        repairStatus: probe.operation.status, pending: ws._historyReprojectPending,
        deadlines: Object.keys(ws._requestDeadlines).length,
        auto: ws._historyAutoRetryTimer || 0, banner: ws._historyRepairTimer || 0 };
    }, id);
    await page.clock.fastForward(31_000);
    const afterClock = await page.evaluate(() => {
      const probe = window.__terminalRetirement;
      const unchanged = probe.snapshot() === probe.afterDispose;
      const sentBefore = probe.requests.length;
      const repairAccepted = window.MemdaSession._requestHistoryReprojectionForTest(probe.ws, 'retired-new-repair');
      return { unchanged, repairAccepted, sendsUnchanged: probe.requests.length === sentBefore };
    });
    expect(disposed).toEqual({ result: true, retired: true, ownerRetained: true,
      repairStatus: 'cancelled', pending: false, deadlines: 0, auto: 0, banner: 0 });
    expect(afterClock).toEqual({ unchanged: true, repairAccepted: false, sendsUnchanged: true });
    await expect(page.locator(`#memda-messages-${id}`)).toContainText('RETAINED TERMINAL VIEW');
    await expect(page.locator(`#memda-input-${id}`)).toHaveValue('KEEP THIS UNSENT DRAFT');
  } finally {
    if (!page.isClosed()) await page.evaluate(() => window.__restoreTerminalRetirementSocket?.());
  }
});

test('private-root invalidation retires actual history owners before clearing their session keys', async ({ page }) => {
  const pageErrors = [];
  const retirementErrors = [];
  page.on('pageerror', error => pageErrors.push(error.message));
  page.on('console', message => {
    if (message.type() === 'error' && /\[private-state\] retirement incomplete/.test(message.text())) {
      retirementErrors.push(message.text());
    }
  });
  await openCTM(page);
  const id = 'example-session-retirement';
  await mountSyntheticSession(page, id);
  const observed = await page.evaluate((sessionId) => {
    const api = window.MemdaSession;
    const state = window._ctmState;
    const lease = _rootPrivateRuntime.capture();
    if (!lease || !_rootPrivateRuntime.isCurrent(lease)) throw new Error('actual app root lease is not prepared');
    const socket = state.ws;
    const originalSend = socket.send;
    socket.send = (payload) => {
      const message = JSON.parse(String(payload));
      if (message.id === sessionId && ['memda-history-request', 'memda-history-reproject'].includes(message.type)) return;
      return originalSend.call(socket, payload);
    };
    try {
      api.handleUser({ id: sessionId, content: 'PRIVATE ROOT RETIREMENT ROW', messageUuid: 'private-root-retirement-row' });
      const ws = api.getState(sessionId);
      if (!api.requestHistory(sessionId, 'private-root-pending', { force: true, watermark: false })) {
        throw new Error('actual normal history operation was not dispatched');
      }
      const controller = ws.historyOperationController;
      const normal = controller.operation(ws.historyRequestId);
      if (normal?.status !== 'pending' || controller.diagnostics().deadlineCount !== 1) {
        throw new Error('actual normal operation/deadline is not pending');
      }
      if (!api._requestHistoryReprojectionForTest(ws, 'private-root-pending-repair')) {
        throw new Error('actual repair operation was not dispatched');
      }
      const repair = ws._historyRepairRegistry.requestsById.get(ws._historyReprojectRequestId);
      const deadline = ws._requestDeadlines[repair.deadlineKey];
      if (repair.status !== 'pending' || !deadline) throw new Error('actual repair deadline is not pending');
      let closes = 0;
      api._setExternalInteractionClientForTest(sessionId, { close() { closes += 1; } });
      const facade = state.sessions.get(sessionId);
      // Match the real onCreated carrier, which has no id/_id fields. The Map key
      // is the actual owner authority, not a presentation-carrier convention.
      delete facade.id;
      delete facade._id;
      const noFacadeId = !Object.hasOwn(facade, 'id') && !Object.hasOwn(facade, '_id');
      const messages = ws.messages;
      const scopedKey = _rootPrivateRuntime.key('rootRetirementStorageSentinel', lease);
      const scopedBytes = 'RETAIN SCOPED BYTES WITHOUT REVIVING OLD AUTHORITY';
      localStorage.setItem(scopedKey, scopedBytes);

      // Real app runtime and served rootResources binding, not a replacement
      // adapter or a synthetic logout/cryptographic-auth result.
      _rootPrivateRuntime.invalidate();

      return { noFacadeId, oldLeaseDenied: !_rootPrivateRuntime.isCurrent(lease),
        controllerDisposed: controller.diagnostics().disposed,
        pendingOperations: controller.pendingOperations().length,
        controllerDeadlines: controller.diagnostics().deadlineCount,
        repairStatus: repair.status, repairPending: ws._historyReprojectPending,
        repairDeadlineReleased: !ws._requestDeadlines[repair.deadlineKey],
        externalCloses: closes, sessionRemoved: !state.sessions.has(sessionId),
        activeTab: state.activeTab, privateDomRemoved: !document.getElementById('memda-session-' + sessionId),
        scopedBytesRetained: localStorage.getItem(scopedKey) === scopedBytes,
        capturedDataUnchanged: ws.messages === messages };
    } finally {
      socket.send = originalSend;
    }
  }, id);
  expect(observed).toEqual({ noFacadeId: true, oldLeaseDenied: true, controllerDisposed: true,
    pendingOperations: 0, controllerDeadlines: 0, repairStatus: 'cancelled', repairPending: false,
    repairDeadlineReleased: true, externalCloses: 1, sessionRemoved: true, activeTab: '',
    privateDomRemoved: true, scopedBytesRetained: true, capturedDataUnchanged: true });
  expect(retirementErrors).toEqual([]);
  expect(pageErrors).toEqual([]);
});

test.describe('Memda replace-mode history preserves the live tail', () => {
  test('a bigger-but-older replace page never regresses the rendered tail', async ({ page }) => {
    test.setTimeout(60000);
    await openCTM(page);
    const sessionId = 'memda-replace-preservation-tail';
    await mountSyntheticSession(page, sessionId);

    const admissionAudit = await page.evaluate((id) => {
      const socket = window._ctmState.ws;
      const originalSend = socket.send;
      socket.send = (payload) => {
        const message = JSON.parse(String(payload));
        if (message.id === id && message.type === 'memda-history-request') return;
        return originalSend.call(socket, payload);
      };
      try {
        const api = window.MemdaSession;
        const T0 = Date.parse('2026-08-18T10:00:00.000Z');
        const T1 = Date.parse('2026-08-18T10:05:00.000Z');
        const T2 = Date.parse('2026-08-18T10:06:00.000Z');

        // Establish generation 1 with an authoritative replace page. The FIRST replace can
        // never trigger the destructive reset (currentGeneration starts at 0), so this just
        // seeds a baseline to advance past.
        const baselineRequested = api.requestHistory(id, 'replace-tail-baseline', { force: true, watermark: false });
        const controller = api.getState(id).historyOperationController;
        const baseline = controller.operation(api.getState(id).historyRequestId);
        const baselineAdmittedBefore = controller.diagnostics().counters.admitted;
        api.handleHistory({
          id,
          historyRequestId: baseline.requestId,
          historyContractVersion: baseline.contractVersion,
          historyCycleId: baseline.cycleId,
          historyMode: baseline.mode,
          requestedCursor: baseline.cursor,
          requestedGeneration: baseline.requestedGeneration,
          requestedOrderingGeneration: baseline.requestedOrderingGeneration,
          mode: 'replace',
          total: 1,
          messages: [
            { role: 'assistant', content: 'Older turn.', uuid: 'assistant-0', timestamp: T0 },
          ],
          coverage: {
            authoritative: true, complete: false, generation: 1, orderingGeneration: 1,
            olderCursor: null, newerCursor: null, gaps: [],
          },
        });
        const baselineAudit = {
          requested: baselineRequested, before: baseline.status, mode: baseline.mode, transport: baseline.transport,
          after: controller.operation(baseline.requestId).status,
          admitted: controller.diagnostics().counters.admitted - baselineAdmittedBefore,
        };

        // A live user prompt lands durably via handleUser's normal path into the lifecycle store.
        api.handleUser({ id, content: 'Keep going', messageUuid: 'user-1', timestamp: T1 });

        // The turn is interrupted — a durable terminal card enters via appendStoppedTurnActivity,
        // reached through the real 'cancelled' progress-event branch of handleProgress.
        const ws = api.getState(id);
        ws.isGenerating = true;
        ws._currentAssistant = { toolCalls: [{ name: 'bash', status: 'working' }] };
        api.handleProgress({ id, event: { type: 'cancelled', timestamp: T2 } });

        // A stale, non-authoritative refetch: bigger (5 rows) but strictly OLDER than the live
        // user prompt/terminal card above, carrying a HIGHER generation (2 > 1) — the exact
        // shape that used to wipe the canonical store via resetHistoryProjectionInPlace.
        const stalePage = [0, 1, 2, 3, 4].map((i) => ({
          role: i % 2 === 0 ? 'user' : 'assistant',
          content: 'Stale row ' + i,
          uuid: 'stale-' + i,
          timestamp: T0 - (5 - i) * 1000,
        }));
        const replacementRequested = api.requestHistory(id, 'replace-tail-stale-page', { force: true, watermark: false });
        const replacement = controller.operation(api.getState(id).historyRequestId);
        const replacementAdmittedBefore = controller.diagnostics().counters.admitted;
        api.handleHistory({
          id,
          historyRequestId: replacement.requestId,
          historyContractVersion: replacement.contractVersion,
          historyCycleId: replacement.cycleId,
          historyMode: replacement.mode,
          requestedCursor: replacement.cursor,
          requestedGeneration: replacement.requestedGeneration,
          requestedOrderingGeneration: replacement.requestedOrderingGeneration,
          mode: 'replace',
          total: 5,
          messages: stalePage,
          coverage: {
            authoritative: true, complete: false, generation: 2, orderingGeneration: 1,
            olderCursor: null, newerCursor: null, gaps: [],
          },
        });
        return {
          baseline: baselineAudit,
          replacement: {
            requested: replacementRequested, before: replacement.status, mode: replacement.mode, transport: replacement.transport,
            after: controller.operation(replacement.requestId).status,
            admitted: controller.diagnostics().counters.admitted - replacementAdmittedBefore,
          },
        };
      } finally {
        socket.send = originalSend;
      }
    }, sessionId);
    expect(admissionAudit.baseline).toEqual({
      requested: true, before: 'pending', mode: 'replace', transport: 'websocket', after: 'succeeded', admitted: 1,
    });
    expect(admissionAudit.replacement).toEqual({
      requested: true, before: 'pending', mode: 'replace', transport: 'websocket', after: 'succeeded', admitted: 1,
    });

    const after = await page.evaluate((id) => window.MemdaSession.getState(id).messages.map((m) => ({
      uuid: m.uuid,
      role: m.role,
      timestamp: Number(m.timestamp) || 0,
      liveActivity: m.liveActivity === true,
    })), sessionId);

    const uuids = after.map((m) => m.uuid);
    expect(uuids).toContain('user-1');
    expect(uuids.some((u) => String(u || '').indexOf('turn_terminal:user-1') === 0)).toBe(true);

    const maxTimestamp = after.reduce((max, m) => Math.max(max, m.timestamp), 0);
    expect(maxTimestamp).toBeGreaterThanOrEqual(Date.parse('2026-08-18T10:06:00.000Z'));

    await expect(page.locator(`#memda-messages-${sessionId}`)).toContainText('Keep going');
  });
});

test.describe('Memda prompt-outbox ghost survives ack until its echo is durable', () => {
  test('a ghost survives a replace lacking its echo and retires without duplicate rendering once it lands', async ({ page }) => {
    test.setTimeout(60000);
    await openCTM(page);
    const sessionId = 'memda-replace-preservation-ghost';
    const clientMessageId = 'umsg-replace-preservation-ghost';

    expect(await page.evaluate((id) => window.CTMPromptOutbox.list(id), sessionId)).toEqual([]);
    const appendedMessageId = await page.evaluate(({ id, messageId }) => {
      return window.CTMPromptOutbox.append(
        id, 'ghost survives the gap', [], { clientMessageId: messageId },
      ).clientMessageId;
    }, { id: sessionId, messageId: clientMessageId });
    expect(appendedMessageId).toBe(clientMessageId);
    expect(await page.evaluate(
      (id) => window.localStorage.getItem('ctm.promptOutbox.' + id), sessionId,
    )).toBeNull();

    await mountSyntheticSession(page, sessionId);

    // Durable ack (server confirmed the row exists) — the ghost must NOT be deleted, only
    // transitioned to 'acked-pending-echo' and rendered as a normal sent bubble.
    await page.evaluate(({ id, messageId }) => {
      window.CTMPromptOutbox.ack(id, messageId, {
        status: 'sent', signal: 'durable_row', reason: 'durable_user_message_appended',
      });
    }, { id: sessionId, messageId: clientMessageId });

    const bubble = page.locator(`#memda-messages-${sessionId} [data-memda-message-index="0"]`);
    await expect(bubble).toContainText('ghost survives the gap');
    await expect(bubble.locator('.memda-outbox-state')).toHaveCount(0);
    await expect.poll(
      () => page.evaluate((id) => window.CTMPromptOutbox.list(id).map((entry) => ({
        clientMessageId: entry.clientMessageId, state: entry.state,
      })), sessionId),
    ).toEqual([{ clientMessageId, state: 'acked-pending-echo' }]);
    expect(await page.evaluate(
      (id) => window.localStorage.getItem('ctm.promptOutbox.' + id), sessionId,
    )).toBeNull();

    // A replace-mode history reply that does NOT contain the echo yet must not retire the
    // ghost.
    const admissionAudit = await page.evaluate((id) => {
      const socket = window._ctmState.ws;
      const originalSend = socket.send;
      socket.send = (payload) => {
        const message = JSON.parse(String(payload));
        if (message.id === id && message.type === 'memda-history-request') return;
        return originalSend.call(socket, payload);
      };
      try {
        const api = window.MemdaSession;
        const requested = api.requestHistory(id, 'replace-ghost-without-echo', { force: true, watermark: false });
        const controller = api.getState(id).historyOperationController;
        const operation = controller.operation(api.getState(id).historyRequestId);
        const admittedBefore = controller.diagnostics().counters.admitted;
        api.handleHistory({
          id,
          historyRequestId: operation.requestId,
          historyContractVersion: operation.contractVersion,
          historyCycleId: operation.cycleId,
          historyMode: operation.mode,
          requestedCursor: operation.cursor,
          requestedGeneration: operation.requestedGeneration,
          requestedOrderingGeneration: operation.requestedOrderingGeneration,
          mode: 'replace',
          total: 0,
          messages: [],
          coverage: {
            authoritative: true, complete: false, generation: 1, orderingGeneration: 1,
            olderCursor: null, newerCursor: null, gaps: [],
          },
        });
        return {
          requested, before: operation.status, mode: operation.mode, transport: operation.transport,
          after: controller.operation(operation.requestId).status,
          admitted: controller.diagnostics().counters.admitted - admittedBefore,
        };
      } finally {
        socket.send = originalSend;
      }
    }, sessionId);
    expect(admissionAudit).toEqual({
      requested: true, before: 'pending', mode: 'replace', transport: 'websocket', after: 'succeeded', admitted: 1,
    });
    await expect.poll(
      () => page.evaluate((id) => window.CTMPromptOutbox.list(id).map((entry) => ({
        clientMessageId: entry.clientMessageId, state: entry.state,
      })), sessionId),
    ).toEqual([{ clientMessageId, state: 'acked-pending-echo' }]);
    await expect(bubble).toContainText('ghost survives the gap');

    // The durable echo lands via the real handleUser path (which internally calls
    // reconcileOutboxAgainstHistory) — the ghost retires, and the upsert-by-uuid identity
    // match means the echo and ghost collapse into ONE bubble, never two.
    await page.evaluate(({ id, messageId }) => {
      window.MemdaSession.handleUser({
        id, content: 'ghost survives the gap', messageUuid: messageId, timestamp: Date.now(),
      });
    }, { id: sessionId, messageId: clientMessageId });

    await expect.poll(
      () => page.evaluate((id) => window.CTMPromptOutbox.list(id), sessionId),
    ).toEqual([]);
    await expect(page.locator(`#memda-messages-${sessionId} [data-memda-message-index]`)).toHaveCount(1);
    await expect(bubble).toContainText('ghost survives the gap');
  });
});

for (const legacy of [false, true]) {
  test(`WebSocket adapter cannot consume a pending ${legacy ? 'legacy' : 'v3'} HTTP history operation`, async ({ page }, testInfo) => {
    await openCTM(page);
    const id = `memda-adapter-owner-${legacy ? 'legacy' : 'v3'}`;
    await mountSyntheticSession(page, id);
    let heldRoute;
    let announceHeld;
    const held = new Promise((resolve) => { announceHeld = resolve; });
    await page.route('**/api/session/messages?**', (route) => {
      if (new URL(route.request().url()).searchParams.get('id') !== id) return route.continue();
      heldRoute = route;
      announceHeld();
    });
    let released = false;
    let operation;
    const releaseHttp = async () => {
      if (released || !heldRoute) return;
      released = true;
      await heldRoute.fulfill({
        status: 200,
        contentType: 'application/json',
        headers: legacy ? {} : {
          'X-CTM-History-Request-Id': String(operation.requestId),
          'X-CTM-History-Contract-Version': String(operation.contractVersion),
          'X-CTM-History-Cycle-Id': String(operation.cycleId),
          'X-CTM-History-Mode': operation.mode,
          'X-CTM-History-Cursor': encodeURIComponent(operation.cursor || ''),
          'X-CTM-History-Requested-Generation': String(operation.requestedGeneration || 0),
          'X-CTM-History-Requested-Ordering-Generation': String(operation.requestedOrderingGeneration || 0),
        },
        body: JSON.stringify({
          messages: [{ role: 'user', content: 'GENUINE HTTP ADAPTER CONTENT', historyRowUuid: 'adapter-http' }],
          total: 1, has_more: false,
          importProgress: { phase: 'genuine-http', processed: 8 },
          projection: { valid: true, epoch: 4, orderingEpoch: 2, status: 'healthy' },
        }),
      });
    };
    try {
      await page.evaluate((sessionId) => {
        const state = window._ctmState;
        const socket = state.ws;
        const originalSend = socket.send;
        window.__historyAdapterProbe = { socket, originalSend, requests: [] };
        socket.send = function(payload) {
          const message = JSON.parse(String(payload));
          if (message.id === sessionId && message.type === 'memda-history-request') {
            window.__historyAdapterProbe.requests.push(message);
            return;
          }
          return originalSend.call(this, payload);
        };
        const api = window.MemdaSession;
        api.requestHistory(sessionId, 'adapter-baseline', { force: true, watermark: false });
        const baseline = window.__historyAdapterProbe.requests.at(-1);
        api.handleHistory({
          ...baseline, type: 'memda-history', requestedCursor: baseline.historyCursor,
          messages: [{ role: 'user', content: 'LAST GOOD ADAPTER VIEW', historyRowUuid: 'adapter-baseline' }], total: 1,
        });
        api.requestHistory(sessionId, 'adapter-fallback', { force: true, watermark: false });
        const failed = window.__historyAdapterProbe.requests.at(-1);
        api.handleHistory({
          ...failed, type: 'memda-history', requestedCursor: failed.historyCursor,
          messages: [], degraded: true, degradedReason: 'meta_unavailable',
        });
      }, id);
      await held;
      operation = await page.evaluate((sessionId) => {
        const ws = window.MemdaSession.getState(sessionId);
        ws.historyLifecycle.importProgress = { phase: 'last-good', processed: 3 };
        const owner = ws.historyOperationController;
        window.__historyAdapterProbe.before = {
          rows: ws.messages.map((row) => row.historyRowUuid),
          coverage: JSON.stringify(ws.historyLifecycle.coverage),
          projection: Number(ws._historyProjectionEpoch || 0),
          deadlineCount: owner.diagnostics().deadlineCount,
          requests: window.__historyAdapterProbe.requests.length,
        };
        return owner.pendingOperations().find((item) => item.transport === 'http');
      }, id);
      expect(operation.transport).toBe('http');
      expect(operation.status).toBe('pending');
      const observed = await page.evaluate(({ sessionId, owner, oldContract }) => {
        const frame = {
          type: 'memda-history', id: sessionId, historyRequestId: owner.requestId,
          mode: owner.mode, source: 'http-fallback', transport: 'http',
          messages: [{ role: 'user', content: 'WRONG WEBSOCKET ADAPTER CONTENT', historyRowUuid: 'adapter-forged' }],
          total: 1, importProgress: { phase: 'unadmitted', processed: 99 },
          projection: { valid: true, epoch: 99, orderingEpoch: 99, status: 'healthy' },
        };
        if (!oldContract) Object.assign(frame, {
          historyContractVersion: owner.contractVersion, historyCycleId: owner.cycleId,
          historyMode: owner.mode, requestedCursor: owner.cursor,
          requestedGeneration: owner.requestedGeneration,
          requestedOrderingGeneration: owner.requestedOrderingGeneration,
        });
        // Synthetic MessageEvent traverses the real current socket's guarded
        // onmessage/dispatcher/shared Memda adapter, not a replacement handler.
        window._ctmState.ws.dispatchEvent(new MessageEvent('message', { data: JSON.stringify(frame) }));
        const ws = window.MemdaSession.getState(sessionId);
        return {
          before: window.__historyAdapterProbe.before,
          status: ws.historyOperationController.operation(owner.requestId).status,
          rows: ws.messages.map((row) => row.historyRowUuid),
          coverage: JSON.stringify(ws.historyLifecycle.coverage),
          projection: Number(ws._historyProjectionEpoch || 0),
          deadlineCount: ws.historyOperationController.diagnostics().deadlineCount,
          requests: window.__historyAdapterProbe.requests.length,
          progress: ws.historyLifecycle.importProgress,
          rejected: window.__CTM_MEMDA_HISTORY_PROTOCOL_EVENTS.some(
            (event) => event.event === 'history_reply_rejected' && event.reason === 'transport_mismatch',
          ),
        };
      }, { sessionId: id, owner: operation, oldContract: legacy });
      expect(observed.status).toBe('pending');
      expect(observed.rows).toEqual(observed.before.rows);
      expect(observed.coverage).toBe(observed.before.coverage);
      expect(observed.projection).toBe(observed.before.projection);
      expect(observed.deadlineCount).toBe(observed.before.deadlineCount);
      expect(observed.requests).toBe(observed.before.requests);
      expect(observed.progress).toEqual({ phase: 'last-good', processed: 3 });
      expect(observed.rejected).toBe(true);
      await expect(page.locator(`#memda-messages-${id}`)).toContainText('LAST GOOD ADAPTER VIEW');
      await expect(page.locator(`#memda-messages-${id}`)).not.toContainText('WRONG WEBSOCKET ADAPTER CONTENT');
      await releaseHttp();
      await page.waitForFunction((sessionId) => window.MemdaSession.getState(sessionId)._historyFallbackInFlight === false, id);
      const actual = await page.evaluate(({ sessionId, requestId }) => {
        const ws = window.MemdaSession.getState(sessionId);
        return {
          status: ws.historyOperationController.operation(requestId).status,
          deadlines: ws.historyOperationController.diagnostics().deadlineCount,
          rows: ws.messages.map((row) => row.historyRowUuid),
          progress: ws.historyLifecycle.importProgress,
        };
      }, { sessionId: id, requestId: operation.requestId });
      expect(actual.status).toBe('succeeded');
      expect(actual.deadlines).toBe(0);
      expect(actual.rows.filter((row) => row === 'adapter-http')).toHaveLength(1);
      expect(actual.rows).not.toContain('adapter-forged');
      expect(actual.progress).toEqual({ phase: 'genuine-http', processed: 8 });
      const messages = page.locator(`#memda-messages-${id}`);
      await expect(messages).toContainText('GENUINE HTTP ADAPTER CONTENT');
      await testInfo.attach('history-adapter-owner', { body: await messages.screenshot(), contentType: 'image/png' });
    } finally {
      await releaseHttp();
      await page.evaluate((sessionId) => {
        const probe = window.__historyAdapterProbe;
        if (probe) probe.socket.send = probe.originalSend;
        window.MemdaSession.disposeSession(sessionId, 'adapter-test-cleanup');
        delete window.__historyAdapterProbe;
      }, id);
    }
  });
}

// ---------------------------------------------------------------------------
// H2 controller-incarnation correlation, served-app proof.
//
// The correlation the client already admits on (session, request id, cycle, mode,
// cursor, generations, transport) RESTARTS with every controller incarnation --
// `createHistoryRegistryState` seeds requestSeq/cycleSeq/currentCycleId at 0 -- so a
// delayed reply from a just-retired controller can carry exactly the numbers the
// recreated owner's pending operation is waiting for. The incarnation half of that
// identity already exists: `historyOperationController.diagnostics().instanceId`
// (public/js/memda-history-operation-controller.js). These cases reuse it and add no
// second id, registry, flag or proof channel.
//
// Every case drives the REAL client seams: the live socket's guarded
// onmessage/dispatcher (`dispatchSharedMemda` -> `MemdaSession.handleHistory`), the
// real reply normalizer (`historyLifecycleEnvelopeFromMessage`) and the real
// `controller.admit`; the HTTP cases hold a real `page.route` fetch through
// `fetchHistoryFallbackHttp`; the last case drives the native dev server itself.
// Nothing here replaces a handler, controller or normalizer, no mock API is
// installed, and every assertion is a stated state/protocol check outside caught
// callbacks.
//
// A synthetic `MessageEvent` on the live socket travels a real dispatcher path but
// is NOT proof of a native delayed server-origin frame -- the HTTP cases hold a real
// held fetch and case 5 exercises the real dev server echo.
// ---------------------------------------------------------------------------

test(`same-socket retired controller reply cannot replace the recreated owner's view`, async ({ page }, testInfo) => {
  await openCTM(page);
  const id = 'memda-incarnation-owner';
  await mountSyntheticSession(page, id);
  const readOwnerState = ({ sessionId, requestId }) => {
    const api = window.MemdaSession;
    const ws = api.getState(sessionId);
    const controller = ws.historyOperationController;
    const probe = window.__incarnationProbe;
    const input = document.getElementById('memda-input-' + sessionId);
    return {
      requestId,
      status: controller.operation(requestId).status,
      rows: ws.messages.map((row) => row.historyRowUuid),
      durable: ws._durableHistoryRows.map((row) => row.historyRowUuid || row.uuid || ''),
      watermark: ws._durableHistoryWatermark,
      coverage: JSON.stringify(ws.historyLifecycle.coverage),
      projection: Number(ws._historyProjectionEpoch || 0),
      progress: ws.historyLifecycle.importProgress,
      historyStatus: ws.historyStatus,
      deadlineCount: controller.diagnostics().deadlineCount,
      deadlines: controller.diagnostics().deadlines,
      requests: probe.requests.length,
      dom: document.getElementById('memda-messages-' + sessionId).innerHTML,
      sameInputNode: probe.inputNode === input,
      sameSocket: probe.socket === window._ctmState.ws,
      draft: input.value,
      selectionStart: input.selectionStart,
      selectionEnd: input.selectionEnd,
      focused: document.activeElement === input,
      forgedRowPresent: ws.messages.some(
        (row) => String(row.content || '').includes('RETIRED INCARNATION CONTENT'),
      ),
      rejections: window.__CTM_MEMDA_HISTORY_PROTOCOL_EVENTS
        .slice(probe.eventsBefore)
        .filter((event) => event.event === 'history_reply_rejected')
        .map((event) => ({ reason: event.reason, requestId: event.requestId })),
    };
  };
  try {
    // --- incarnation A: one admitted baseline, then a genuinely pending A2 -----
    const retired = await page.evaluate((sessionId) => {
      const api = window.MemdaSession;
      const socket = window._ctmState.ws;
      const originalSend = socket.send;
      window.__incarnationProbe = { socket, originalSend, requests: [] };
      socket.send = function(payload) {
        const serialized = String(payload);
        const message = JSON.parse(serialized);
        if (message.id === sessionId && message.type === 'memda-history-request') {
          window.__incarnationProbe.requests.push({ serialized, message });
          return;
        }
        return originalSend.call(this, payload);
      };
      const ws = api.getState(sessionId);
      api.requestHistory(sessionId, 'incarnation-a1', { force: true, watermark: false });
      const a1 = window.__incarnationProbe.requests.at(-1).message;
      const markerA = ws.historyOperationController.diagnostics().instanceId;
      api.handleHistory({
        ...a1, type: 'memda-history', requestedCursor: a1.historyCursor,
        historyControllerInstanceId: markerA, mode: 'replace', total: 1,
        messages: [{ role: 'user', content: 'RETIRED INCARNATION BASELINE', historyRowUuid: 'incarnation-a-baseline' }],
      });
      api.requestHistory(sessionId, 'incarnation-a2', { force: true, watermark: false });
      const a2 = window.__incarnationProbe.requests.at(-1).message;
      return {
        markerA,
        a1Status: ws.historyOperationController.operation(a1.historyRequestId).status,
        a2,
        a2Status: ws.historyOperationController.operation(a2.historyRequestId).status,
      };
    }, id);
    expect(retired.a1Status).toBe('succeeded');
    expect(retired.a2Status).toBe('pending');

    // --- incarnation B: same session shell, memdaState nulled, fresh controller ---
    const recreated = await page.evaluate((sessionId) => {
      const api = window.MemdaSession;
      const state = window._ctmState;
      api.disposeSession(sessionId, 'incarnation-recreated');
      state.sessions.get(sessionId).memdaState = null;
      api.getState(sessionId);
      api.renderSession(sessionId);
      const ws = api.getState(sessionId);
      api.requestHistory(sessionId, 'incarnation-b1', { force: true, watermark: false });
      const b1 = window.__incarnationProbe.requests.at(-1).message;
      const markerB = ws.historyOperationController.diagnostics().instanceId;
      api.handleHistory({
        ...b1, type: 'memda-history', requestedCursor: b1.historyCursor,
        historyControllerInstanceId: markerB, mode: 'replace', total: 1,
        messages: [{ role: 'user', content: 'RECREATED INCARNATION BASELINE', historyRowUuid: 'incarnation-b-baseline' }],
      });
      api.requestHistory(sessionId, 'incarnation-b2', { force: true, watermark: false });
      const b2 = window.__incarnationProbe.requests.at(-1).message;
      return {
        markerB,
        b2,
        b2Status: ws.historyOperationController.operation(b2.historyRequestId).status,
      };
    }, id);
    // The recreated controller reuses the retired one's request/cycle numbers exactly --
    // asserted from the actual serialized frames, never rewritten to manufacture it.
    expect(retired.a2.historyRequestId).toBe(recreated.b2.historyRequestId);
    expect(retired.a2.historyCycleId).toBe(recreated.b2.historyCycleId);
    expect(retired.a2.historyMode).toBe(recreated.b2.historyMode);
    expect(retired.a2.historyCursor).toBe(recreated.b2.historyCursor);
    expect(retired.a2.requestedGeneration).toBe(recreated.b2.requestedGeneration);
    expect(retired.a2.requestedOrderingGeneration).toBe(recreated.b2.requestedOrderingGeneration);
    expect(retired.markerA).not.toBe(recreated.markerB);
    expect(recreated.b2Status).toBe('pending');
    await expect(page.locator(`#memda-messages-${id}`)).toContainText('RECREATED INCARNATION BASELINE');

    // The owner is mid-draft: a refused stale reply must not cost the user the text they
    // actually typed. Last-good progress and a real render come first, then the draft is
    // typed into the live composer node through the page locator (fill + focus) -- never a
    // scripted value -- and the evaluate afterwards only sets the selection range and
    // captures that same node.
    await page.evaluate((sessionId) => {
      const api = window.MemdaSession;
      api.getState(sessionId).historyLifecycle.importProgress = { phase: 'last-good', processed: 3 };
      api.renderSession(sessionId);
    }, id);
    await page.waitForFunction(
      (sessionId) => document.getElementById('memda-messages-' + sessionId)?.dataset.memdaRenderState === 'complete',
      id,
    );
    const draftInput = page.locator(`#memda-input-${id}`);
    await draftInput.fill('KEEP THIS INCARNATION DRAFT');
    await draftInput.focus();
    await draftInput.evaluate((node) => {
      node.setSelectionRange(3, 9);
      window.__incarnationProbe.inputNode = node;
      window.__incarnationProbe.eventsBefore = window.__CTM_MEMDA_HISTORY_PROTOCOL_EVENTS.length;
    });
    const before = await page.evaluate(readOwnerState, { sessionId: id, requestId: recreated.b2.historyRequestId });
    expect(before.status).toBe('pending');
    expect(before.rows).toEqual(['incarnation-b-baseline']);
    expect(before.progress).toEqual({ phase: 'last-good', processed: 3 });
    expect(before.watermark).toBe(1);
    expect(before.draft).toBe('KEEP THIS INCARNATION DRAFT');
    expect([before.selectionStart, before.selectionEnd]).toEqual([3, 9]);
    expect(before.focused).toBe(true);

    const dispatchIncarnationFrame = ({ sessionId, request, marker }) => {
      const probe = window.__incarnationProbe;
      const frame = {
        ...request,
        type: 'memda-history',
        requestedCursor: request.historyCursor,
        historyControllerInstanceId: marker,
        mode: 'replace',
        // A forged server total: an admitted reply would raise the durable high-watermark,
        // so refusal is observable in the watermark and not only in the rows.
        total: 999,
      };
      // A synthetic MessageEvent through the real current socket's guarded
      // onmessage/dispatcher and the client's actual normalizer/admission path --
      // this is not a native delayed server-origin frame.
      probe.socket.dispatchEvent(new MessageEvent('message', { data: JSON.stringify(frame) }));
    };
    const expectInert = (observed, baseline) => {
      // FIRST: the retired incarnation must not be admitted (older builds commit it here).
      expect(observed.status).toBe('pending');
      expect(observed.rows).toEqual(baseline.rows);
      expect(observed.durable).toEqual(baseline.durable);
      expect(observed.watermark).toBe(baseline.watermark);
      expect(observed.coverage).toBe(baseline.coverage);
      expect(observed.projection).toBe(baseline.projection);
      expect(observed.progress).toEqual(baseline.progress);
      expect(observed.historyStatus).toBe(baseline.historyStatus);
      expect(observed.deadlines).toEqual(baseline.deadlines);
      expect(observed.deadlineCount).toBe(baseline.deadlineCount);
      expect(observed.requests).toBe(baseline.requests);
      expect(observed.dom).toBe(baseline.dom);
      expect(observed.sameInputNode).toBe(true);
      expect(observed.sameSocket).toBe(true);
      expect(observed.draft).toBe(baseline.draft);
      expect(observed.selectionStart).toBe(baseline.selectionStart);
      expect(observed.selectionEnd).toBe(baseline.selectionEnd);
      expect(observed.focused).toBe(true);
      expect(observed.forgedRowPresent).toBe(false);
      expect(observed.rejections).toContainEqual({
        reason: 'controller_instance_mismatch',
        requestId: baseline.requestId,
      });
    };

    // The retired A2 frame carries the retired incarnation marker (fed manually from
    // diagnostics -- the outgoing request has no such field yet) plus forged content,
    // projection and progress; nothing about it may reach the recreated owner.
    const stale = await page.evaluate(({ sessionId, request, marker }) => {
      const probe = window.__incarnationProbe;
      const frame = {
        ...request,
        type: 'memda-history',
        requestedCursor: request.historyCursor,
        historyControllerInstanceId: marker,
        mode: 'replace',
        // Forged totals must not raise the recreated owner's durable high-watermark either.
        total: 999,
        messages: [{ role: 'user', content: 'RETIRED INCARNATION CONTENT', historyRowUuid: 'incarnation-a-forged' }],
        importProgress: { phase: 'retired-progress', processed: 99 },
        projection: { valid: true, epoch: 99, orderingEpoch: 99, status: 'healthy' },
      };
      probe.socket.dispatchEvent(new MessageEvent('message', { data: JSON.stringify(frame) }));
      const api = window.MemdaSession;
      const ws = api.getState(sessionId);
      const controller = ws.historyOperationController;
      const input = document.getElementById('memda-input-' + sessionId);
      return {
        requestId: request.historyRequestId,
        status: controller.operation(request.historyRequestId).status,
        rows: ws.messages.map((row) => row.historyRowUuid),
        durable: ws._durableHistoryRows.map((row) => row.historyRowUuid || row.uuid || ''),
        watermark: ws._durableHistoryWatermark,
        coverage: JSON.stringify(ws.historyLifecycle.coverage),
        projection: Number(ws._historyProjectionEpoch || 0),
        progress: ws.historyLifecycle.importProgress,
        historyStatus: ws.historyStatus,
        deadlineCount: controller.diagnostics().deadlineCount,
        deadlines: controller.diagnostics().deadlines,
        requests: probe.requests.length,
        dom: document.getElementById('memda-messages-' + sessionId).innerHTML,
        sameInputNode: probe.inputNode === input,
        sameSocket: probe.socket === window._ctmState.ws,
        draft: input.value,
        selectionStart: input.selectionStart,
        selectionEnd: input.selectionEnd,
        focused: document.activeElement === input,
        forgedRowPresent: ws.messages.some(
          (row) => String(row.content || '').includes('RETIRED INCARNATION CONTENT'),
        ),
        rejections: window.__CTM_MEMDA_HISTORY_PROTOCOL_EVENTS
          .slice(probe.eventsBefore)
          .filter((event) => event.event === 'history_reply_rejected')
          .map((event) => ({ reason: event.reason, requestId: event.requestId })),
      };
    }, { sessionId: id, request: recreated.b2, marker: retired.markerA });
    expectInert(stale, before);
    await expect(page.locator(`#memda-messages-${id}`)).toContainText('RECREATED INCARNATION BASELINE');
    await expect(page.locator(`#memda-messages-${id}`)).not.toContainText('RETIRED INCARNATION CONTENT');

    // An explicit null marker and a numeric-string marker are own reply properties, not
    // omissions: neither may be coerced onto the recreated owner's incarnation.
    for (const marker of [null, String(recreated.markerB)]) {
      await page.evaluate(dispatchIncarnationFrame, { sessionId: id, request: recreated.b2, marker });
      const observed = await page.evaluate(readOwnerState, { sessionId: id, requestId: recreated.b2.historyRequestId });
      expectInert(observed, before);
    }

    // The recreated owner's own incarnation marker still commits its genuine reply once.
    const genuine = await page.evaluate(({ sessionId, request, marker }) => {
      const probe = window.__incarnationProbe;
      const frame = {
        ...request,
        type: 'memda-history',
        requestedCursor: request.historyCursor,
        historyControllerInstanceId: marker,
        mode: 'replace',
        // The genuine owner's own reply raises the high-watermark from its server total.
        total: 2,
        messages: [{ role: 'user', content: 'GENUINE INCARNATION CONTENT', historyRowUuid: 'incarnation-b-genuine' }],
      };
      probe.socket.dispatchEvent(new MessageEvent('message', { data: JSON.stringify(frame) }));
      const ws = window.MemdaSession.getState(sessionId);
      const controller = ws.historyOperationController;
      return {
        status: controller.operation(request.historyRequestId).status,
        deadlineCount: controller.diagnostics().deadlineCount,
        rows: ws.messages.map((row) => row.historyRowUuid),
        watermark: ws._durableHistoryWatermark,
        requests: probe.requests.length,
      };
    }, { sessionId: id, request: recreated.b2, marker: recreated.markerB });
    expect(genuine.status).toBe('succeeded');
    expect(genuine.deadlineCount).toBe(0);
    expect(genuine.watermark).toBe(2);
    expect(genuine.rows.filter((row) => row === 'incarnation-b-genuine')).toHaveLength(1);
    expect(genuine.rows).not.toContain('incarnation-a-forged');
    expect(genuine.requests).toBe(before.requests);
    const view = page.locator(`#memda-messages-${id}`);
    await expect(view).toContainText('GENUINE INCARNATION CONTENT');
    await testInfo.attach('recreated-incarnation-view', { body: await view.screenshot(), contentType: 'image/png' });
  } finally {
    if (!page.isClosed()) {
      await page.evaluate((sessionId) => {
        const probe = window.__incarnationProbe;
        if (probe) probe.socket.send = probe.originalSend;
        window.MemdaSession.disposeSession(sessionId, 'incarnation-test-cleanup');
        delete window.__incarnationProbe;
      }, id);
    }
  }
});

test('HTTP foreign controller marker leaves the pending view and failure accounting unchanged', async ({ page }, testInfo) => {
  await openCTM(page);
  const id = 'memda-http-foreign-incarnation';
  await mountSyntheticSession(page, id);
  const routePattern = '**/api/session/messages?**';
  let heldRoute;
  let announceHeld;
  const held = new Promise((resolve) => { announceHeld = resolve; });
  await page.route(routePattern, (route) => {
    if (new URL(route.request().url()).searchParams.get('id') !== id) return route.continue();
    heldRoute = route;
    announceHeld();
  });
  const readHttpOwnerState = ({ sessionId, requestId }) => {
    const api = window.MemdaSession;
    const ws = api.getState(sessionId);
    const controller = ws.historyOperationController;
    const probe = window.__httpIncarnationProbe;
    const input = document.getElementById('memda-input-' + sessionId);
    return {
      requestId,
      pendingOperation: controller.pendingOperations().find((item) => item.transport === 'http') || null,
      marker: controller.diagnostics().instanceId,
      status: controller.operation(requestId).status,
      failures: ws._historyFallbackFailures,
      rows: ws.messages.map((row) => row.historyRowUuid),
      durable: ws._durableHistoryRows.map((row) => row.historyRowUuid || row.uuid || ''),
      watermark: ws._durableHistoryWatermark,
      coverage: JSON.stringify(ws.historyLifecycle.coverage),
      projection: Number(ws._historyProjectionEpoch || 0),
      progress: ws.historyLifecycle.importProgress,
      historyStatus: ws.historyStatus,
      deadlineCount: controller.diagnostics().deadlineCount,
      deadlines: controller.diagnostics().deadlines,
      requests: probe.requests.length,
      dom: document.getElementById('memda-messages-' + sessionId).innerHTML,
      sameInputNode: probe.inputNode === input,
      draft: input.value,
      selectionStart: input.selectionStart,
      selectionEnd: input.selectionEnd,
      focused: document.activeElement === input,
      forgedRowPresent: ws.messages.some(
        (row) => String(row.content || '').includes('FORGED HTTP INCARNATION CONTENT'),
      ),
    };
  };
  let released = false;
  const releaseHeld = async ({ headers, body }) => {
    if (released || !heldRoute) return;
    released = true;
    await heldRoute.fulfill({
      status: 200, contentType: 'application/json', headers, body: JSON.stringify(body),
    });
  };
  try {
    // A real WS baseline page, then a real degraded reply that arms the genuine HTTP
    // fallback -- the controller is never faked or dispatched directly.
    await page.evaluate((sessionId) => {
      const api = window.MemdaSession;
      const socket = window._ctmState.ws;
      const originalSend = socket.send;
      window.__httpIncarnationProbe = { socket, originalSend, requests: [] };
      socket.send = function(payload) {
        const message = JSON.parse(String(payload));
        if (message.id === sessionId && message.type === 'memda-history-request') {
          window.__httpIncarnationProbe.requests.push(message);
          return;
        }
        return originalSend.call(this, payload);
      };
      api.requestHistory(sessionId, 'http-incarnation-baseline', { force: true, watermark: false });
      const baseline = window.__httpIncarnationProbe.requests.at(-1);
      api.handleHistory({
        ...baseline, type: 'memda-history', requestedCursor: baseline.historyCursor,
        messages: [{ role: 'user', content: 'LAST GOOD HTTP INCARNATION VIEW', historyRowUuid: 'http-incarnation-baseline' }],
        total: 1,
      });
      api.requestHistory(sessionId, 'http-incarnation-fallback', { force: true, watermark: false });
      const degraded = window.__httpIncarnationProbe.requests.at(-1);
      api.handleHistory({
        ...degraded, type: 'memda-history', requestedCursor: degraded.historyCursor,
        messages: [], degraded: true, degradedReason: 'meta_unavailable',
      });
    }, id);
    await held;
    // The fetch is already in flight, so the failure accounting pinned here is what the
    // refused reply below must leave exactly as it found it. The draft is typed into the
    // live composer node through the page locator after the render completes; the evaluate
    // afterwards only sets the selection range and captures that same node.
    const pending = await page.evaluate((sessionId) => {
      const api = window.MemdaSession;
      const ws = api.getState(sessionId);
      ws.historyLifecycle.importProgress = { phase: 'last-good', processed: 3 };
      ws._historyFallbackFailures = 7;
      api.renderSession(sessionId);
      return {
        operation: ws.historyOperationController.pendingOperations().find((item) => item.transport === 'http'),
        marker: ws.historyOperationController.diagnostics().instanceId,
      };
    }, id);
    expect(pending.operation).toBeTruthy();
    expect(pending.operation.transport).toBe('http');
    expect(pending.operation.status).toBe('pending');
    await page.waitForFunction(
      (sessionId) => document.getElementById('memda-messages-' + sessionId)?.dataset.memdaRenderState === 'complete',
      id,
    );
    const draftInput = page.locator(`#memda-input-${id}`);
    await draftInput.fill('KEEP THIS FOREIGN DRAFT');
    await draftInput.focus();
    await draftInput.evaluate((node) => {
      node.setSelectionRange(3, 9);
      window.__httpIncarnationProbe.inputNode = node;
    });
    const before = await page.evaluate(readHttpOwnerState, { sessionId: id, requestId: pending.operation.requestId });
    expect(before.status).toBe('pending');
    expect(before.failures).toBe(7);
    expect(before.rows).toEqual(['http-incarnation-baseline']);
    expect(before.progress).toEqual({ phase: 'last-good', processed: 3 });
    expect(before.watermark).toBe(1);
    expect(before.draft).toBe('KEEP THIS FOREIGN DRAFT');
    expect([before.selectionStart, before.selectionEnd]).toEqual([3, 9]);
    expect(before.focused).toBe(true);

    await releaseHeld({
      headers: {
        'X-CTM-History-Request-Id': String(pending.operation.requestId),
        'X-CTM-History-Contract-Version': String(pending.operation.contractVersion),
        'X-CTM-History-Cycle-Id': String(pending.operation.cycleId),
        'X-CTM-History-Mode': pending.operation.mode,
        'X-CTM-History-Cursor': encodeURIComponent(pending.operation.cursor || ''),
        'X-CTM-History-Requested-Generation': String(pending.operation.requestedGeneration || 0),
        'X-CTM-History-Requested-Ordering-Generation': String(pending.operation.requestedOrderingGeneration || 0),
        // A different incarnation: every pre-existing correlation input still matches.
        'X-CTM-History-Controller-Instance-Id': String(pending.marker + 1000),
      },
      body: {
        messages: [{ role: 'user', content: 'FORGED HTTP INCARNATION CONTENT', historyRowUuid: 'http-incarnation-forged' }],
        // A foreign incarnation's forged server total must not raise this owner's durable
        // high-watermark, so the refusal is observable in the watermark too.
        total: 999, has_more: false,
        importProgress: { phase: 'forged-progress', processed: 99 },
        projection: { valid: true, epoch: 99, orderingEpoch: 99, status: 'healthy' },
      },
    });
    // The owned in-flight cleanup is expected and is not part of the immutable content.
    await page.waitForFunction(
      (sessionId) => window.MemdaSession.getState(sessionId)._historyFallbackInFlight === false, id,
    );
    const after = await page.evaluate(readHttpOwnerState, { sessionId: id, requestId: pending.operation.requestId });
    // FIRST: a foreign incarnation must not settle the pending owner (older builds do).
    expect(after.status).toBe('pending');
    expect(after.failures).toBe(7);
    expect(after.rows).toEqual(before.rows);
    expect(after.durable).toEqual(before.durable);
    expect(after.watermark).toBe(before.watermark);
    expect(after.coverage).toBe(before.coverage);
    expect(after.projection).toBe(before.projection);
    expect(after.progress).toEqual(before.progress);
    expect(after.historyStatus).toBe(before.historyStatus);
    expect(after.deadlines).toEqual(before.deadlines);
    expect(after.deadlineCount).toBe(before.deadlineCount);
    expect(after.requests).toBe(before.requests);
    expect(after.dom).toBe(before.dom);
    expect(after.sameInputNode).toBe(true);
    expect(after.draft).toBe(before.draft);
    expect(after.selectionStart).toBe(before.selectionStart);
    expect(after.selectionEnd).toBe(before.selectionEnd);
    expect(after.focused).toBe(true);
    expect(after.forgedRowPresent).toBe(false);
    // Only now, after the causal inert-response checks above, does this case ask whether
    // the genuine fallback query carried the live owner's own incarnation.
    expect(new URL(heldRoute.request().url()).searchParams.get('historyControllerInstanceId'))
      .toBe(String(before.marker));
    const messages = page.locator(`#memda-messages-${id}`);
    await expect(messages).toContainText('LAST GOOD HTTP INCARNATION VIEW');
    await expect(messages).not.toContainText('FORGED HTTP INCARNATION CONTENT');
    await testInfo.attach('http-foreign-incarnation-view', { body: await messages.screenshot(), contentType: 'image/png' });
  } finally {
    if (!released && heldRoute) await heldRoute.abort('failed');
    await page.unroute(routePattern);
    if (!page.isClosed()) {
      await page.evaluate((sessionId) => {
        const probe = window.__httpIncarnationProbe;
        if (probe) probe.socket.send = probe.originalSend;
        window.MemdaSession.disposeSession(sessionId, 'http-incarnation-test-cleanup');
        delete window.__httpIncarnationProbe;
      }, id);
    }
  }
});

for (const markerPresent of [true, false]) {
  test(`HTTP current controller response commits with a ${markerPresent ? 'matching marker' : 'legacy omitted marker'}`, async ({ page }, testInfo) => {
    await openCTM(page);
    const id = `memda-http-current-${markerPresent ? 'marked' : 'legacy'}`;
    await mountSyntheticSession(page, id);
    const routePattern = '**/api/session/messages?**';
    let heldRoute;
    let announceHeld;
    const held = new Promise((resolve) => { announceHeld = resolve; });
    await page.route(routePattern, (route) => {
      if (new URL(route.request().url()).searchParams.get('id') !== id) return route.continue();
      heldRoute = route;
      announceHeld();
    });
    let released = false;
    const releaseHeld = async ({ headers, body }) => {
      if (released || !heldRoute) return;
      released = true;
      await heldRoute.fulfill({
        status: 200, contentType: 'application/json', headers, body: JSON.stringify(body),
      });
    };
    try {
      await page.evaluate((sessionId) => {
        const api = window.MemdaSession;
        const socket = window._ctmState.ws;
        const originalSend = socket.send;
        window.__httpCurrentProbe = { socket, originalSend, requests: [] };
        socket.send = function(payload) {
          const message = JSON.parse(String(payload));
          if (message.id === sessionId && message.type === 'memda-history-request') {
            window.__httpCurrentProbe.requests.push(message);
            return;
          }
          return originalSend.call(this, payload);
        };
        api.requestHistory(sessionId, 'http-current-baseline', { force: true, watermark: false });
        const baseline = window.__httpCurrentProbe.requests.at(-1);
        api.handleHistory({
          ...baseline, type: 'memda-history', requestedCursor: baseline.historyCursor,
          messages: [{ role: 'user', content: 'LAST GOOD HTTP CURRENT VIEW', historyRowUuid: 'http-current-baseline' }],
          total: 1,
        });
        api.requestHistory(sessionId, 'http-current-fallback', { force: true, watermark: false });
        const degraded = window.__httpCurrentProbe.requests.at(-1);
        api.handleHistory({
          ...degraded, type: 'memda-history', requestedCursor: degraded.historyCursor,
          messages: [], degraded: true, degradedReason: 'meta_unavailable',
        });
      }, id);
      await held;
      const rowUuid = markerPresent ? 'http-current-marked' : 'http-current-legacy';
      const content = markerPresent ? 'HTTP CURRENT MARKED CONTENT' : 'HTTP CURRENT LEGACY CONTENT';
      const pending = await page.evaluate((sessionId) => {
        const api = window.MemdaSession;
        const ws = api.getState(sessionId);
        ws.historyLifecycle.importProgress = { phase: 'last-good', processed: 3 };
        api.renderSession(sessionId);
        const probe = window.__httpCurrentProbe;
        probe.eventsBefore = window.__CTM_MEMDA_HISTORY_PROTOCOL_EVENTS.length;
        const controller = ws.historyOperationController;
        return {
          operation: controller.pendingOperations().find((item) => item.transport === 'http'),
          marker: controller.diagnostics().instanceId,
          watermark: ws._durableHistoryWatermark,
        };
      }, id);
      expect(pending.operation).toBeTruthy();
      expect(pending.operation.transport).toBe('http');
      expect(pending.operation.status).toBe('pending');
      expect(pending.watermark).toBe(1);
      // The genuine fallback query must carry the live owner's own incarnation.
      expect(new URL(heldRoute.request().url()).searchParams.get('historyControllerInstanceId'))
        .toBe(String(pending.marker));
      await releaseHeld({
        headers: {
          'X-CTM-History-Request-Id': String(pending.operation.requestId),
          'X-CTM-History-Contract-Version': String(pending.operation.contractVersion),
          'X-CTM-History-Cycle-Id': String(pending.operation.cycleId),
          'X-CTM-History-Mode': pending.operation.mode,
          'X-CTM-History-Cursor': encodeURIComponent(pending.operation.cursor || ''),
          'X-CTM-History-Requested-Generation': String(pending.operation.requestedGeneration || 0),
          'X-CTM-History-Requested-Ordering-Generation': String(pending.operation.requestedOrderingGeneration || 0),
          // The live owner's incarnation, in canonical numeric text; the legacy control
          // omits the header entirely and stays an UNFENCED compatibility reply -- this
          // case makes no claim that an omitted marker is safe against a controller
          // recreation, only that it is still served today.
          ...(markerPresent ? { 'X-CTM-History-Controller-Instance-Id': String(pending.marker) } : {}),
        },
        body: {
          messages: [{ role: 'user', content, historyRowUuid: rowUuid }],
          // The genuine owner's own reply raises the high-watermark from its server total.
          total: 2, has_more: false,
          importProgress: { phase: 'current-progress', processed: 11 },
          projection: { valid: true, epoch: 12, orderingEpoch: 5, status: 'healthy' },
        },
      });
      await page.waitForFunction(
        (sessionId) => window.MemdaSession.getState(sessionId)._historyFallbackInFlight === false, id,
      );
      const after = await page.evaluate(({ sessionId, requestId }) => {
        const ws = window.MemdaSession.getState(sessionId);
        const controller = ws.historyOperationController;
        return {
          status: controller.operation(requestId).status,
          deadlineCount: controller.diagnostics().deadlineCount,
          failures: ws._historyFallbackFailures,
          rows: ws.messages.map((row) => row.historyRowUuid),
          watermark: ws._durableHistoryWatermark,
          progress: ws.historyLifecycle.importProgress,
          rejections: window.__CTM_MEMDA_HISTORY_PROTOCOL_EVENTS
            .slice(window.__httpCurrentProbe.eventsBefore)
            .filter((event) => event.event === 'history_reply_rejected')
            .map((event) => ({ reason: event.reason, requestId: event.requestId })),
        };
      }, { sessionId: id, requestId: pending.operation.requestId });
      expect(after.status).toBe('succeeded');
      expect(after.deadlineCount).toBe(0);
      expect(after.failures).toBe(0);
      expect(after.rows.filter((row) => row === rowUuid)).toHaveLength(1);
      expect(after.watermark).toBe(2);
      expect(after.progress).toEqual({ phase: 'current-progress', processed: 11 });
      expect(after.rejections).toEqual([]);
      const messages = page.locator(`#memda-messages-${id}`);
      await expect(messages).toContainText(content);
      await testInfo.attach(
        markerPresent ? 'http-current-marked-view' : 'http-current-legacy-view',
        { body: await messages.screenshot(), contentType: 'image/png' },
      );
    } finally {
      if (!released && heldRoute) await heldRoute.abort('failed');
      await page.unroute(routePattern);
      if (!page.isClosed()) {
        await page.evaluate((sessionId) => {
          const probe = window.__httpCurrentProbe;
          if (probe) probe.socket.send = probe.originalSend;
          window.MemdaSession.disposeSession(sessionId, 'http-current-test-cleanup');
          delete window.__httpCurrentProbe;
        }, id);
      }
    }
  });
}

test('native server echoes optional controller correlation on WS errors and HTTP without changing legacy requests', async ({ page }) => {
  await openCTM(page);
  // A well-formed session id the server does not know: the WS error path and the HTTP
  // correlation validator are both reachable without a real backend session, and no
  // provider/model work is involved. No page.route interception in this case -- these
  // are the native dev-server routes, not a stubbed route fulfillment.
  const id = '5e5525af-5e55-4442-8d4c-5904c0f36074';
  await mountSyntheticSession(page, id);
  try {
    const captured = await page.evaluate((sessionId) => {
      const api = window.MemdaSession;
      const socket = window._ctmState.ws;
      const originalSend = socket.send;
      window.__nativeIncarnationProbe = { socket, originalSend, serialized: '' };
      // Swallow ONLY this id's request, to keep the app's own envelope stamping intact.
      socket.send = function(payload) {
        const serialized = String(payload);
        const message = JSON.parse(serialized);
        if (message.id === sessionId && message.type === 'memda-history-request') {
          window.__nativeIncarnationProbe.serialized = serialized;
          return;
        }
        return originalSend.call(this, payload);
      };
      api.requestHistory(sessionId, 'native-incarnation-missing-session', { force: true, watermark: false });
      const ws = api.getState(sessionId);
      return {
        serialized: window.__nativeIncarnationProbe.serialized,
        marker: ws.historyOperationController.diagnostics().instanceId,
      };
    }, id);
    // Discovery guard: the case is meaningless without the app's real serialized request.
    expect(captured.serialized).not.toBe('');
    const frame = JSON.parse(captured.serialized);

    const wsReply = await page.evaluate(({ sessionId, marker }) => new Promise((resolve) => {
      const socket = window._ctmState.ws;
      const probe = window.__nativeIncarnationProbe;
      const request = JSON.parse(probe.serialized);
      // The correlation marker is (over)written here from diagnostics so the old-server
      // RED is causal even if the sender has no such field yet. It is the ONLY change to
      // the captured frame: every other env/correlation value (id, reason, mode,
      // generations, epochs, deadline) stays exactly as the app stamped it. Compare
      // remaining VALUES with the marker dropped from BOTH sides, so a genuine sender that
      // already stamps the field can never make this comparison spuriously false -- this is
      // a value comparison, not a raw-byte guarantee about the whole frame.
      request.historyControllerInstanceId = marker;
      const forwarded = JSON.stringify(request);
      const forwardedRest = JSON.parse(forwarded);
      delete forwardedRest.historyControllerInstanceId;
      const capturedRest = JSON.parse(probe.serialized);
      delete capturedRest.historyControllerInstanceId;
      // A real message listener, registered BEFORE the frame is forwarded, filtered to
      // this id and message type only.
      const listener = (event) => {
        let body = null;
        try { body = JSON.parse(event.data); } catch { return; }
        if (!body || body.id !== sessionId || body.type !== 'memda-history') return;
        socket.removeEventListener('message', listener);
        const hasMarker = Object.prototype.hasOwnProperty.call(body, 'historyControllerInstanceId');
        resolve({
          type: String(body.type),
          id: String(body.id),
          error: typeof body.error === 'string' ? body.error : '',
          hasMarker,
          marker: hasMarker ? body.historyControllerInstanceId : null,
          echoedRequestId: Number(body.historyRequestId || 0),
          unmodifiedValuesPreserved: JSON.stringify(forwardedRest) === JSON.stringify(capturedRest),
        });
      };
      socket.addEventListener('message', listener);
      probe.socket.send = probe.originalSend;
      probe.originalSend.call(probe.socket, forwarded);
    }), { sessionId: id, marker: captured.marker });
    expect(wsReply.type).toBe('memda-history');
    expect(wsReply.id).toBe(id);
    expect(wsReply.unmodifiedValuesPreserved).toBe(true);
    // Native WS error-path echo (NOT successful-history proof): the server cannot serve
    // this session, and its reply still carries the optional correlation value back
    // unchanged.
    expect(wsReply.hasMarker).toBe(true);
    expect(wsReply.marker).toBe(captured.marker);
    expect(wsReply.echoedRequestId).toBe(frame.historyRequestId);
    expect(wsReply.error).toMatch(/session/i);

    // Dispose the client state promptly so no pending recovery for a session the server
    // does not know can escape into later cases.
    await page.evaluate((sessionId) => {
      window.MemdaSession.disposeSession(sessionId, 'native-incarnation-cleanup');
    }, id);

    const httpQuery = (markerValue) => {
      const params = new URLSearchParams({
        id,
        compact: 'conversation',
        limit: '1',
        // The v3 gate plus the required correlation fields, copied from the captured
        // request; historyContractVersion is what makes the route treat it as v3 at all.
        historyContractVersion: String(frame.historyContractVersion),
        historyRequestId: String(frame.historyRequestId),
        historyCycleId: String(frame.historyCycleId),
        historyMode: String(frame.historyMode),
        historyCursor: String(frame.historyCursor == null ? '' : frame.historyCursor),
        requestedGeneration: String(frame.requestedGeneration),
        requestedOrderingGeneration: String(frame.requestedOrderingGeneration),
      });
      if (markerValue !== undefined) params.set('historyControllerInstanceId', String(markerValue));
      return '/api/session/messages?' + params.toString();
    };
    const readHttpContract = (url) => page.evaluate(async (target) => {
      const response = await fetch(target, { cache: 'no-store' });
      let body = null;
      try { body = await response.json(); } catch { body = null; }
      const hasOwnMarker = !!body
        && Object.prototype.hasOwnProperty.call(body, 'historyControllerInstanceId');
      return {
        status: response.status,
        header: response.headers.get('X-CTM-History-Controller-Instance-Id'),
        error: body && typeof body.error === 'string' ? body.error : '',
        hasOwnMarker,
        markerValue: hasOwnMarker ? body.historyControllerInstanceId : '<absent>',
      };
    }, url);

    const marked = await readHttpContract(httpQuery(captured.marker));
    expect(marked.header).toBe(String(captured.marker));

    // Legacy omission stays accepted by the correlation validator (no claim about the
    // content of a session that does not exist, and no claim that an omitted marker is
    // safe against a controller recreation).
    const legacy = await readHttpContract(httpQuery(undefined));
    expect(legacy.header).toBeNull();
    expect(legacy.error).not.toBe('invalid_history_contract');

    // An explicit malformed marker is a request-contract fault, not an omission: the
    // route reports its own null correlation and labels the echo 'invalid'.
    const malformed = await readHttpContract(httpQuery('null'));
    expect(malformed.status).toBe(400);
    expect(malformed.error).toBe('invalid_history_contract');
    expect(malformed.hasOwnMarker).toBe(true);
    expect(malformed.markerValue).toBeNull();
    expect(malformed.header).toBe('invalid');
  } finally {
    if (!page.isClosed()) {
      await page.evaluate((sessionId) => {
        const probe = window.__nativeIncarnationProbe;
        if (probe) probe.socket.send = probe.originalSend;
        window.MemdaSession.disposeSession(sessionId, 'native-incarnation-test-cleanup');
        delete window.__nativeIncarnationProbe;
      }, id);
    }
  }
});
