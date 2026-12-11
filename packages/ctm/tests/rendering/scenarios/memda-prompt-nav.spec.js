// @ts-check

const { test, expect } = require('@playwright/test');
const { fulfillPagedCodingCatalog } = require('../helpers/paged-registry');
const { openCTM, installRenderIsolation } = require('../helpers/terminal-helpers');
installRenderIsolation(test);

test.describe('Memda prompt navigation', () => {
  test.beforeEach(async ({ page }) => {
    await page.route('**/api/models/coding-catalog**', async (route) => {
      await fulfillPagedCodingCatalog(route, { source: 'catalog', models: [], providers: [], counts: { models: 0, providers: 0, configured_routes: 0, live: 0 } });
    });
    await openCTM(page);
  });

  test('navigates user prompts in Memda chat sessions', async ({ page }) => {
    const sessionId = 'memda-prompt-nav-ui';
    await page.evaluate((id) => {
      const state = window._ctmState;
      const container = document.createElement('div');
      container.className = 'memda-session';
      container.id = 'memda-session-' + id;
      document.getElementById('terminal-area').appendChild(container);

      const longText = Array(16).fill('assistant detail line').join('\n');
      state.sessions.set(id, {
        meta: {
          label: 'Memda Prompt Nav',
          cwd: '/tmp/memda-prompt-nav',
          type: 'memda',
          agentType: 'memda',
        },
        container,
        memdaState: {
          messages: [
            { role: 'user', content: 'First Memda prompt', timestamp: Date.now() - 4000 },
            { role: 'assistant', content: longText, timestamp: Date.now() - 3000 },
            { role: 'user', content: 'Second Memda prompt', timestamp: Date.now() - 2000 },
            { role: 'assistant', content: longText, timestamp: Date.now() - 1000 },
          ],
          isGenerating: false,
          totalCost: 0,
          totalTokens: 0,
          messageCount: 4,
          selectedModel: '',
          selectedModelLabel: '',
          selectedModelProvider: '',
          _currentAssistant: null,
          _modelHydrated: true,
          _modelManual: false,
          promptNavIdx: -1,
        },
      });
      if (Array.isArray(state.tabOrder) && !state.tabOrder.includes(id)) state.tabOrder.push(id);
      window.MemdaSession.renderSession(id);
      window.activateTab(id);

      const area = document.getElementById('memda-messages-' + id);
      area.style.flex = '0 0 140px';
      area.style.height = '140px';
      area.scrollTop = 0;
    }, sessionId);

    await expect(page.locator(`#memda-msg-badge-${sessionId}`)).toHaveCount(0);
    await expect(page.locator(`#memda-prompt-nav-${sessionId} [data-dir="prev"]`)).toBeEnabled();

    // Prev from "no prompt selected" lands on the newest prompt.
    await page.locator(`#memda-prompt-nav-${sessionId} [data-dir="prev"]`).click();
    await expect.poll(async () => page.evaluate((id) => {
      return window.MemdaSession.getState(id).promptNavIdx;
    }, sessionId)).toBe(1);
    await expect.poll(async () => page.evaluate((id) => {
      return document.getElementById('memda-messages-' + id).scrollTop;
    }, sessionId)).toBeGreaterThan(0);

    await page.locator(`#memda-prompt-nav-${sessionId} [data-dir="prev"]`).click();
    await expect.poll(async () => page.evaluate((id) => {
      return window.MemdaSession.getState(id).promptNavIdx;
    }, sessionId)).toBe(0);
  });

  test('uses durable prompt entries when the current Memda history window has no prompts', async ({ page }) => {
    const sessionId = 'memda-prompt-nav-windowed-ui';
    await page.evaluate((id) => {
      window.__memdaPromptNavSent = [];
      const state = window._ctmState;
      state.ws.send = (payload) => {
        try { window.__memdaPromptNavSent.push(JSON.parse(String(payload))); } catch (_) {}
      };

      const container = document.createElement('div');
      container.className = 'memda-session';
      container.id = 'memda-session-' + id;
      document.getElementById('terminal-area').appendChild(container);

      state.sessions.set(id, {
        meta: {
          label: 'Memda Windowed Prompt Nav',
          cwd: '/tmp/memda-prompt-nav-windowed',
          type: 'memda',
          agentType: 'memda',
        },
        container,
        memdaState: {
          messages: [],
          isGenerating: false,
          totalCost: 0,
          totalTokens: 0,
          messageCount: 0,
          selectedModel: '',
          selectedModelLabel: '',
          selectedModelProvider: '',
          _currentAssistant: null,
          _modelHydrated: true,
          _modelManual: false,
          promptNavIdx: -1,
        },
      });
      if (Array.isArray(state.tabOrder) && !state.tabOrder.includes(id)) state.tabOrder.push(id);
      window.MemdaSession.renderSession(id);
      window.activateTab(id);

      window.__deliverPromptNavHistory = (payload) => {
        const ws = state.sessions.get(id)?.memdaState;
        const controller = ws?.historyOperationController;
        const lane = payload.mode === 'prepend' ? 'older'
          : (payload.mode === 'newer' || payload.mode === 'append' ? 'newer' : 'history');
        const requestId = controller?.diagnostics().activeRequestByLane[lane];
        const operation = controller?.operation(requestId);
        if (!operation || operation.status !== 'pending') {
          throw new Error(`missing pending ${lane} history operation`);
        }
        window.MemdaSession.handleHistory({
          ...payload,
          id,
          historyRequestId: operation.requestId,
          historyContractVersion: operation.contractVersion,
          historyCycleId: operation.cycleId,
          historyMode: operation.mode,
          requestedGeneration: operation.requestedGeneration,
          requestedOrderingGeneration: operation.requestedOrderingGeneration,
          requestedCursor: operation.cursor,
        });
      };

      window.__deliverPromptNavHistory({
        total: 200,
        offset: 0,
        hasMore: true,
        mode: 'replace',
        promptCount: 3,
        promptEntries: [
          { historyIndex: 20, historyRowUuid: 'prompt-20', content: 'First durable prompt', timestamp: '2026-07-06T01:00:00.000Z' },
          { historyIndex: 140, historyRowUuid: 'prompt-140', content: 'Second durable prompt', timestamp: '2026-07-06T02:00:00.000Z' },
          { historyIndex: 180, historyRowUuid: 'prompt-180', content: 'Third durable prompt', timestamp: '2026-07-06T03:00:00.000Z' },
        ],
        messages: [
          { role: 'system', content: 'Memda activity log for this prompt.', liveActivity: true, uuid: 'activity-198', historyRowUuid: 'activity-198', historyIndex: 198, timestamp: '2026-07-06T03:05:00.000Z' },
          { role: 'assistant', content: 'Latest answer', uuid: 'answer-199', historyRowUuid: 'answer-199', historyIndex: 199, timestamp: '2026-07-06T03:06:00.000Z' },
        ],
      });
    }, sessionId);

    await expect(page.locator(`#memda-msg-badge-${sessionId}`)).toHaveCount(0);
    // The window holds only the tail rows; they are grouped under the durable prompt that owns
    // them (promptEntries), not under a synthetic "before the first prompt" setup turn.
    await expect(page.locator(`#memda-messages-${sessionId}`)).toContainText('Third durable prompt');
    await expect(page.locator(`#memda-messages-${sessionId}`)).not.toContainText('Session activity before the first prompt');

    // Stepping back from the second prompt targets the oldest durable prompt, which is
    // outside the loaded window, so the nav asks the server for a window around it.
    await page.evaluate((id) => { window.MemdaSession.getState(id).promptNavIdx = 1; }, sessionId);
    await page.locator(`#memda-prompt-nav-${sessionId} [data-dir="prev"]`).click();
    const sent = await page.evaluate(() => window.__memdaPromptNavSent.find((message) => (
      message.reason === 'memda-history-prompt-jump'
    )));
    expect(sent).toMatchObject({
      type: 'memda-history-request',
      id: sessionId,
      reason: 'memda-history-prompt-jump',
      mode: 'around',
      around: 'prompt-20',
    });

    await page.evaluate(() => {
      window.__deliverPromptNavHistory({
        total: 200,
        offset: 120,
        hasMore: true,
        mode: 'around',
        promptCount: 3,
        promptEntries: [
          { historyIndex: 20, historyRowUuid: 'prompt-20', content: 'First durable prompt', timestamp: '2026-07-06T01:00:00.000Z' },
          { historyIndex: 140, historyRowUuid: 'prompt-140', content: 'Second durable prompt', timestamp: '2026-07-06T02:00:00.000Z' },
          { historyIndex: 180, historyRowUuid: 'prompt-180', content: 'Third durable prompt', timestamp: '2026-07-06T03:00:00.000Z' },
        ],
        messages: [
          { role: 'user', content: 'First durable prompt', uuid: 'prompt-20', historyRowUuid: 'prompt-20', historyIndex: 20, timestamp: '2026-07-06T01:00:00.000Z' },
          { role: 'assistant', content: 'First answer', uuid: 'answer-21', historyRowUuid: 'answer-21', historyIndex: 21, timestamp: '2026-07-06T01:01:00.000Z' },
        ],
      });
    }, sessionId);

    await expect.poll(async () => page.evaluate((id) => {
      return window.MemdaSession.getState(id).promptNavIdx;
    }, sessionId)).toBe(0);
  });
});
