// @ts-check

const { test, expect } = require('@playwright/test');
const { openCTM, installRenderIsolation } = require('../helpers/terminal-helpers');
installRenderIsolation(test);

async function mountSyntheticSession(page, sessionId) {
  await page.evaluate((id) => {
    const state = window._ctmState;
    window.__memdaHiddenHistoryRequests = [];
    window.__resolveMemdaHiddenHistory = null;
    const originalSend = state.ws.send.bind(state.ws);
    state.ws.send = (payload) => {
      try {
        const message = JSON.parse(String(payload));
        if (message.type === 'memda-history-request') {
          window.__memdaHiddenHistoryRequests.push(message);
          window.__resolveMemdaHiddenHistory = () => {
            window.MemdaSession.handleHistory({
              id,
              historyRequestId: message.historyRequestId,
              mode: message.mode,
              total: 3,
              projectionLagBytes: 0,
              projectionLagSeconds: 0,
              messages: [
                {
                  role: 'user',
                  content: 'Run the hidden-tab task',
                  uuid: 'hidden-user',
                  timestamp: '2026-07-30T10:00:00.000Z',
                },
                {
                  role: 'assistant',
                  content: 'Durable catch-up reached the final result.',
                  uuid: 'hidden-answer',
                  parentUuid: 'hidden-user',
                  timestamp: '2026-07-30T10:01:00.000Z',
                },
                {
                  role: 'system',
                  liveActivity: true,
                  uuid: 'hidden-terminal',
                  timestamp: '2026-07-30T10:01:01.000Z',
                  metadata: {
                    terminal: {
                      status: 'completed',
                      reason: 'answer_delivered',
                      source: 'provider',
                      turnId: 'hidden-turn',
                    },
                  },
                },
              ],
            });
          };
          return;
        }
      } catch {}
      return originalSend(payload);
    };

    const container = document.createElement('div');
    container.className = 'memda-session active';
    container.id = 'memda-session-' + id;
    document.getElementById('terminal-area').appendChild(container);
    state.sessions.set(id, {
      id,
      meta: {
        label: 'Hidden Memda turn',
        cwd: '/tmp/memda-hidden',
        type: 'memda',
        agentType: 'memda',
      },
      container,
      memdaState: null,
    });
    if (Array.isArray(state.tabOrder) && !state.tabOrder.includes(id)) state.tabOrder.push(id);
    state.activeTab = id;
    window.MemdaSession.renderSession(id);
    window.MemdaSession._setGeneratingForTest(id, true);
    const ws = window.MemdaSession.getState(id);
    ws._lastAppliedEventAt = Date.now() - 90_000;
    Object.defineProperty(document, 'visibilityState', {
      configurable: true,
      get: () => 'hidden',
    });
  }, sessionId);
}

test.describe('Memda hidden turn recovery', () => {
  test('a 90s silent turn refetches durable history and hidden failure remains visible', async ({ page }) => {
    await openCTM(page);
    const sessionId = 'memda-hidden-turn';
    await mountSyntheticSession(page, sessionId);

    await expect.poll(
      () => page.evaluate(() => window.__memdaHiddenHistoryRequests.length),
    ).toBeGreaterThan(0);

    const workbar = page.locator(
      `#memda-workbar-${sessionId} .memda-workbar:visible, `
      + `#memda-inline-workbar-${sessionId} .memda-workbar:visible`,
    );
    await expect(workbar.first()).toContainText('resyncing');

    await page.evaluate(() => {
      window.__resolveMemdaHiddenHistory();
      Object.defineProperty(document, 'visibilityState', {
        configurable: true,
        get: () => 'visible',
      });
      document.dispatchEvent(new Event('visibilitychange'));
    });
    // The catch-up is proven by the durable content itself (the assertion below), not by how
    // many milliseconds the refetch took after the visibilitychange -- the elapsed-time bound that
    // stood here (`Date.now() - refocusedAt < 5_000`) was a wall-clock verdict, since removed.
    await expect(page.locator(`#memda-session-${sessionId}`))
      .toContainText('Durable catch-up reached the final result.');

    await page.evaluate((id) => {
      Object.defineProperty(document, 'visibilityState', {
        configurable: true,
        get: () => 'hidden',
      });
      window.MemdaSession._setGeneratingForTest(id, true);
      window.MemdaSession.handleError({
        id,
        error: 'The hidden turn failed in the provider.',
        terminal: {
          status: 'failed',
          reason: 'provider_error',
          source: 'provider',
          turnId: 'hidden-failed-turn',
        },
      });
      Object.defineProperty(document, 'visibilityState', {
        configurable: true,
        get: () => 'visible',
      });
      document.dispatchEvent(new Event('visibilitychange'));
    }, sessionId);
    await expect(page.locator(`#memda-session-${sessionId} .memda-error-notice`))
      .toContainText('hidden turn failed');

    // Regression: the terminal failure notice is session STATE, so a later
    // full re-render re-derives it. renderSession is exactly the rebuild that
    // presentHistoryUnavailable runs on a history timeout under load (the nightly
    // failure mode); before the fix the notice was a DOM-only orphan and this render
    // dropped it, leaving the run failed with no failure text on screen.
    await page.evaluate((id) => { window.MemdaSession.renderSession(id); }, sessionId);
    await expect(page.locator(`#memda-session-${sessionId} .memda-error-notice`))
      .toContainText('hidden turn failed');
  });
});
