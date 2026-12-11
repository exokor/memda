// @ts-check

// FIX #5 — "stick to bottom only if already near bottom" (Claude/ChatGPT behavior).
// The Memda conversation view used to yank to the bottom whenever a turn finished
// (running→idle) or on any streaming/status update, even when the user had scrolled
// up to read. scrollToBottom now honors a captured near-bottom state: streaming/status
// renders respect the scroll position, while explicit user actions (sending a new
// message) always scroll to the bottom.

const { test, expect } = require('@playwright/test');
const { fulfillPagedCodingCatalog } = require('../helpers/paged-registry');
const { mountScrollableMemdaSession } = require('../helpers/memda-history');
const { openCTM, installRenderIsolation } = require('../helpers/terminal-helpers');
installRenderIsolation(test);

const areaMetrics = (page, sessionId) => page.evaluate((id) => {
  const a = document.getElementById('memda-messages-' + id);
  return { top: a.scrollTop, height: a.scrollHeight, client: a.clientHeight };
}, sessionId);

// Wait for a render to settle, without a private clock: `memdaRenderState` reaches its terminal
// value when the message render is done (`finalizeMessageRender`, memda-session.js:5976, which sets
// `memdaRenderState = 'complete'` at :5982), and a follow-bottom scroll is a queued animation frame
// (`scrollToBottom`, memda-session.js:20092 -> `requestOwnerFrame`, core/frame-slot.js:8, one or two
// frames). Two animation frames after the render's terminal state
// is therefore the ordered event every pending scroll has run by, which is what a fixed delay used
// to approximate.
async function settleMemdaRender(page, sessionId) {
  await page.waitForFunction((id) => {
    const area = document.getElementById('memda-messages-' + id);
    return !!area && area.dataset.memdaRenderState === 'complete';
  }, sessionId);
  await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
}

test.describe('Memda session scroll-position guard', () => {
  test.beforeEach(async ({ page }) => {
    await page.route('**/api/models/coding-catalog**', async (route) => {
      await fulfillPagedCodingCatalog(route, { source: 'catalog', models: [], providers: [], counts: { models: 0, providers: 0, configured_routes: 0, live: 0 } });
    });
    await page.route('**/api/memda/chat/branches**', async (route) => {
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ data: { head_uuid: '' } }) });
    });
    await openCTM(page);
  });

  test('initial idle history keeps the latest prompt visible above a viewport-tall response', async ({ page }) => {
    const sessionId = 'memda-initial-latest-prompt-anchor';
    await mountScrollableMemdaSession(page, sessionId, 0);

    await page.evaluate((id) => {
      window.__admitMemdaHistory({
        id,
        messages: [
          {
            role: 'user',
            content: 'LATEST PROMPT MUST BE VISIBLE ON OPEN',
            timestamp: 1,
            uuid: 'initial-anchor-user',
            historyRowUuid: 'initial-anchor-user',
          },
          {
            role: 'assistant',
            content: Array.from({ length: 80 }, (_, index) => `long response line ${index}`).join('\n'),
            timestamp: 2,
            uuid: 'initial-anchor-assistant',
            historyRowUuid: 'initial-anchor-assistant',
          },
        ],
      });
    }, sessionId);

    const latestPrompt = page.locator(
      `#memda-messages-${sessionId} .memda-msg[data-memda-role="user"]`,
    ).last();
    await expect(latestPrompt).toContainText('LATEST PROMPT MUST BE VISIBLE ON OPEN');
    await expect(latestPrompt).toBeInViewport();

    const jump = page.locator(`#memda-history-jump-present-${sessionId}`);
    await expect(jump).toBeVisible();
    await expect(jump).toHaveText('Jump to live');
    await jump.click();
    await expect.poll(async () => {
      const metrics = await areaMetrics(page, sessionId);
      return metrics.height - metrics.top - metrics.client;
    }).toBeLessThanOrEqual(1);
  });

  test('a finishing turn does NOT yank to the bottom while the user has scrolled up', async ({ page }) => {
    const sessionId = 'memda-scroll-stay';
    await mountScrollableMemdaSession(page, sessionId, 30);

    // Confirm the area is genuinely scrollable.
    await expect.poll(async () => (await areaMetrics(page, sessionId)).height).toBeGreaterThan(200);

    // Scroll up to the top to simulate the user reading earlier content, then let a turn
    // complete (running→idle) in the SAME step so no async re-render slips between the
    // scroll and handleResponse.
    await page.evaluate((id) => {
      document.getElementById('memda-messages-' + id).scrollTop = 0;
      const ws = window._ctmState.sessions.get(id).memdaState;
      ws.isGenerating = true;
      window.MemdaSession.handleResponse({ id, content: 'COMPLETION-LINE the finished answer', model: 'fake-model', timestamp: 9999 });
    }, sessionId);

    // The new content rendered, but the viewport stayed where the user was reading
    // (near the top) — it did NOT jump to the bottom.
    await settleMemdaRender(page, sessionId);
    const m = await areaMetrics(page, sessionId);
    expect(m.top).toBeLessThan(120);
    expect(m.height - m.top - m.client).toBeGreaterThan(120); // still far from the bottom
  });

  test('manual review exposes Jump to live even when the server has no newer page', async ({ page }) => {
    const sessionId = 'memda-scroll-local-jump-live';
    await mountScrollableMemdaSession(page, sessionId, 30);
    const jump = page.locator(`#memda-history-jump-present-${sessionId}`);
    await expect(jump).toBeHidden();

    await page.evaluate((id) => {
      const area = document.getElementById('memda-messages-' + id);
      area.scrollTop = 0;
      area.dispatchEvent(new Event('scroll'));
    }, sessionId);

    await expect(jump).toBeVisible();
    await expect(jump).toHaveText('Jump to live');
    await jump.click();
    await expect(jump).toBeHidden();
    await expect.poll(async () => {
      const metrics = await areaMetrics(page, sessionId);
      return metrics.height - metrics.top - metrics.client;
    }).toBeLessThanOrEqual(1);
    await expect(page.locator(`#memda-messages-${sessionId} .memda-present-sentinel`)).toHaveCount(1);
    expect(await page.evaluate(() => window.__memdaSent.some((message) => (
      message.reason === 'memda-history-jump-present'
    )))).toBe(false);
  });

  test('Memda session scroll survives an out-of-order content-reset history race', async ({ page }) => {
    const sessionId = 'memda-history-controller-race';
    await mountScrollableMemdaSession(page, sessionId, 30);
    const input = page.locator(`#memda-session-${sessionId} .memda-input`);
    await input.fill('draft survives delayed history');
    await input.evaluate((element) => {
      element.focus();
      element.setSelectionRange(6, 14);
    });

    const before = await page.evaluate((id) => {
      window.__memdaSent = [];
      const area = document.getElementById('memda-messages-' + id);
      area.scrollTop = 220;
      const scrollTop = area.scrollTop;
      window.MemdaSession.requestHistory(id, 'race-before-reset', { force: true, noCache: true });
      const stale = window.__memdaSent.find((message) => message.type === 'memda-history-request');
      window.MemdaSession.handleContentGenerationChanged({ id, reason: 'browser-race-reset' });
      const requests = window.__memdaSent.filter((message) => message.type === 'memda-history-request');
      return { stale, fresh: requests.at(-1), scrollTop };
    }, sessionId);

    expect(before.fresh.historyRequestId).toBeGreaterThan(before.stale.historyRequestId);
    expect(before.fresh.historyCycleId).toBeGreaterThan(before.stale.historyCycleId);

    const evidence = await page.evaluate(({ id, beforeRace }) => {
      const reply = (request, rows) => ({
        type: 'memda-history', id,
        historyRequestId: request.historyRequestId,
        historyContractVersion: request.historyContractVersion,
        historyCycleId: request.historyCycleId,
        historyMode: request.historyMode,
        requestedGeneration: request.requestedGeneration,
        requestedOrderingGeneration: request.requestedOrderingGeneration,
        requestedCursor: request.historyCursor,
        messages: rows,
      });
      window.MemdaSession.handleHistory(reply(beforeRace.stale, [{
        role: 'user', content: 'must stay rejected', uuid: 'stale-race-row',
        historyRowUuid: 'stale-race-row',
      }]));
      const ws = window._ctmState.sessions.get(id).memdaState;
      const afterStale = ws.messages.map((message) => message.historyRowUuid || message.uuid);
      const freshRows = Array.from({ length: 30 }, (_, index) => ({
        role: index % 2 === 0 ? 'user' : 'assistant',
        content: index === 0 ? 'accepted after reset' : `fresh history row ${index}`,
        uuid: index === 0 ? 'fresh-race-row' : `fresh-race-row-${index}`,
        historyRowUuid: index === 0 ? 'fresh-race-row' : `fresh-race-row-${index}`,
        timestamp: index + 1,
      }));
      window.MemdaSession.handleHistory(reply(beforeRace.fresh, freshRows));
      const controller = ws.historyOperationController;
      const diagnostics = controller.diagnostics();
      const composer = document.querySelector(`#memda-session-${id} .memda-input`);
      return {
        sessionId: id,
        controllerInstanceId: diagnostics.instanceId,
        requestIds: [beforeRace.stale.historyRequestId, beforeRace.fresh.historyRequestId],
        cycleIds: [beforeRace.stale.historyCycleId, beforeRace.fresh.historyCycleId],
        contentEpochs: diagnostics.contentEpoch,
        transitions: diagnostics.counters.transitions,
        rejectedReplies: diagnostics.counters.rejectedReplies,
        pendingByLane: diagnostics.pendingByLane,
        deadlineCount: diagnostics.deadlineCount,
        retainedOperationCount: diagnostics.retainedOperationCount,
        projectionTimeline: ws.historyLifecycle.key.timelineIdentity,
        visibleMessageIds: ws.messages.map((message) => message.historyRowUuid || message.uuid),
        staleVisibleMessageIds: afterStale,
        scrollTopBefore: beforeRace.scrollTop,
        composerValuePreserved: composer.value === 'draft survives delayed history'
          && composer.selectionStart === 6 && composer.selectionEnd === 14
          && document.activeElement === composer,
        consoleErrors: [],
      };
    }, { id: sessionId, beforeRace: before });
    await settleMemdaRender(page, sessionId);
    evidence.scrollTopAfter = await page.evaluate((id) => document.getElementById('memda-messages-' + id).scrollTop, sessionId);

    expect(evidence.staleVisibleMessageIds).not.toContain('stale-race-row');
    expect(evidence.visibleMessageIds).toContain('fresh-race-row');
    expect(evidence.rejectedReplies).toBeGreaterThanOrEqual(1);
    expect(evidence.deadlineCount).toBe(0);
    expect(evidence.composerValuePreserved).toBe(true);
    expect(Math.abs(evidence.scrollTopAfter - evidence.scrollTopBefore)).toBeLessThanOrEqual(4);
  });

  test('a finishing turn DOES follow to the bottom when the user was already at the bottom', async ({ page }) => {
    const sessionId = 'memda-scroll-follow';
    await mountScrollableMemdaSession(page, sessionId, 30);
    await expect.poll(async () => (await areaMetrics(page, sessionId)).height).toBeGreaterThan(200);

    // User is pinned to the bottom (reading the live stream), then the turn completes.
    await page.evaluate((id) => {
      const a = document.getElementById('memda-messages-' + id);
      a.scrollTop = a.scrollHeight;
      window.__memdaSent = [];
      const ws = window._ctmState.sessions.get(id).memdaState;
      ws.isGenerating = true;
      window.MemdaSession.handleResponse({ id, content: 'FOLLOW-LINE the finished answer', model: 'fake-model', timestamp: 9999 });
    }, sessionId);

    // It stuck to the bottom so the new reply is visible.
    await expect.poll(async () => {
      const m = await areaMetrics(page, sessionId);
      return m.height - m.top - m.client;
    }).toBeLessThanOrEqual(20);
  });

  test('stopping a turn keeps bottom pinned and does not lazy-load older history', async ({ page }) => {
    const sessionId = 'memda-scroll-stop-bottom';
    await mountScrollableMemdaSession(page, sessionId, 30);
    await expect.poll(async () => (await areaMetrics(page, sessionId)).height).toBeGreaterThan(200);

    await page.evaluate((id) => {
      const a = document.getElementById('memda-messages-' + id);
      a.scrollTop = a.scrollHeight;
      const ws = window._ctmState.sessions.get(id).memdaState;
      ws._histHasOlder = true;
      ws._histOldestOffset = 60;
      ws.isGenerating = true;
      ws._currentAssistant = {
        toolCalls: [
          { id: 'think-1', name: 'think', status: 'working', summary: 'Reviewing files' },
          { id: 'cmd-1', name: 'run_shell', status: 'working', summary: 'npm test' },
        ],
      };
      window.MemdaSession.handleProgress({ id, event: { type: 'cancelled', timestamp: 9999 } });
      document.getElementById('memda-messages-' + id).dispatchEvent(new Event('scroll'));
    }, sessionId);

    await expect.poll(async () => {
      const m = await areaMetrics(page, sessionId);
      return m.height - m.top - m.client;
    }).toBeLessThanOrEqual(20);
    await expect(page.locator('#memda-messages-' + sessionId + ' .memda-live-activity.completed.stopped')).toHaveCount(1);
    const olderHistoryRequests = await page.evaluate(() => window.__memdaSent.filter((msg) => msg.reason === 'memda-history-older'));
    expect(olderHistoryRequests).toEqual([]);
  });

  test('stopping a turn preserves a scrolled-up reading position', async ({ page }) => {
    const sessionId = 'memda-scroll-stop-preserve';
    await mountScrollableMemdaSession(page, sessionId, 30);
    await expect.poll(async () => (await areaMetrics(page, sessionId)).height).toBeGreaterThan(200);

    const before = await page.evaluate((id) => {
      const a = document.getElementById('memda-messages-' + id);
      a.scrollTop = 320;
      window.__memdaSent = [];
      const ws = window._ctmState.sessions.get(id).memdaState;
      ws._histHasOlder = true;
      ws._histOldestOffset = 60;
      ws.isGenerating = true;
      ws._currentAssistant = {
        toolCalls: [
          { id: 'think-1', name: 'think', status: 'working', summary: 'Reviewing files' },
        ],
      };
      const top = a.scrollTop;
      window.MemdaSession.handleProgress({ id, event: { type: 'cancelled', timestamp: 9999 } });
      document.getElementById('memda-messages-' + id).dispatchEvent(new Event('scroll'));
      return top;
    }, sessionId);

    await settleMemdaRender(page, sessionId);
    const after = await areaMetrics(page, sessionId);
    expect(Math.abs(after.top - before)).toBeLessThanOrEqual(24);
    expect(after.height - after.top - after.client).toBeGreaterThan(120);
    const olderHistoryRequests = await page.evaluate(() => window.__memdaSent.filter((msg) => msg.reason === 'memda-history-older'));
    expect(olderHistoryRequests).toEqual([]);
  });

  test('sending a new message ALWAYS scrolls to the bottom, even when scrolled up', async ({ page }) => {
    const sessionId = 'memda-scroll-send';
    await mountScrollableMemdaSession(page, sessionId, 30);
    await expect.poll(async () => (await areaMetrics(page, sessionId)).height).toBeGreaterThan(200);

    // Scroll up first, then send a brand-new prompt (an explicit user action).
    await page.evaluate((id) => {
      document.getElementById('memda-messages-' + id).scrollTop = 0;
      const root = document.getElementById('memda-session-' + id);
      root.querySelector('.memda-input').value = 'a brand new prompt';
      window.MemdaSession.sendMessage(id);
    }, sessionId);

    // The explicit send forces the viewport to the bottom so the user sees their prompt.
    await expect.poll(async () => {
      const m = await areaMetrics(page, sessionId);
      return m.height - m.top - m.client;
    }).toBeLessThanOrEqual(20);
  });

  test('switching back to a Memda session restores its last reading position', async ({ page }) => {
    const sessionId = 'memda-scroll-activate';
    await mountScrollableMemdaSession(page, sessionId, 30);
    await expect.poll(async () => (await areaMetrics(page, sessionId)).height).toBeGreaterThan(200);

    await page.evaluate((id) => {
      const area = document.getElementById('memda-messages-' + id);
      area.scrollTop = 0;
      window.activateTab('prompts');
      window.activateTab(id);
    }, sessionId);

    await expect.poll(async () => (await areaMetrics(page, sessionId)).top).toBeLessThan(40);
  });

  test('older-page prepend preserves the viewport within one pixel and keeps later turn DOM nodes', async ({ page }) => {
    const sessionId = 'memda-scroll-prepend-stable';
    await mountScrollableMemdaSession(page, sessionId, 0);
    await page.evaluate((id) => {
      const makeRow = (index) => ({
        role: index % 2 === 0 ? 'user' : 'assistant',
        content: `durable-${index} ` + 'detail '.repeat(12),
        timestamp: index + 1,
        uuid: `row-${index}`,
        historyRowUuid: `row-${index}`,
        historyIndex: index,
        orderKey: String(index).padStart(6, '0'),
        displayParentUuid: index === 0 ? '' : `row-${index - 1}`,
      });
      const latest = Array.from({ length: 20 }, (_, offset) => makeRow(20 + offset));
      window.__admitMemdaHistory({
        id,
        messages: latest,
        total: 40,
        windowStart: 20,
        windowEnd: 40,
        hasMore: true,
        olderCursor: 'older-page',
        projection: { valid: true, status: 'valid', epoch: 7, orderingEpoch: 2 },
      });
    }, sessionId);
    await page.waitForFunction((id) => document.getElementById('memda-messages-' + id)?.dataset.memdaRenderState === 'complete', sessionId);
    const before = await page.evaluate((id) => {
      const area = document.getElementById('memda-messages-' + id);
      area.scrollTop = Math.min(120, area.scrollHeight - area.clientHeight);
      const input = document.querySelector('#memda-session-' + id + ' .memda-input');
      input.value = 'draft survives pagination';
      input.setSelectionRange(6, 14);
      const turns = area.querySelectorAll('.memda-turn');
      window.__stableTurnNode = turns[1];
      window.MemdaSession._requestOlderHistoryForTest(id);
      const controller = window._ctmState.sessions.get(id).memdaState.historyOperationController;
      return {
        height: area.scrollHeight,
        top: area.scrollTop,
        requestId: controller.diagnostics().activeRequestByLane.older,
      };
    }, sessionId);

    const after = await page.evaluate(({ id, requestId }) => {
      const older = Array.from({ length: 10 }, (_, offset) => {
        const index = 10 + offset;
        return {
          role: index % 2 === 0 ? 'user' : 'assistant',
          content: `durable-${index} ` + 'detail '.repeat(12),
          timestamp: index + 1,
          uuid: `row-${index}`,
          historyRowUuid: `row-${index}`,
          historyIndex: index,
          orderKey: String(index).padStart(6, '0'),
          displayParentUuid: `row-${index - 1}`,
        };
      });
      window.__admitMemdaHistory({
        id,
        historyRequestId: requestId,
        mode: 'prepend',
        messages: older,
        total: 40,
        windowStart: 10,
        windowEnd: 20,
        hasMore: true,
        olderCursor: 'older-page-2',
        projection: { valid: true, status: 'valid', epoch: 7, orderingEpoch: 2 },
      });
      const area = document.getElementById('memda-messages-' + id);
      return {
        height: area.scrollHeight,
        top: area.scrollTop,
        keptLaterTurn: window.__stableTurnNode?.isConnected === true
          && window.__stableTurnNode === area.querySelectorAll('.memda-turn')[6],
        rows: window.MemdaSession.getState(id)._durableHistoryRows.length,
        draft: document.querySelector('#memda-session-' + id + ' .memda-input').value,
        selectionStart: document.querySelector('#memda-session-' + id + ' .memda-input').selectionStart,
        selectionEnd: document.querySelector('#memda-session-' + id + ' .memda-input').selectionEnd,
      };
    }, { id: sessionId, requestId: before.requestId });

    expect(after.rows).toBe(30);
    expect(after.draft).toBe('draft survives pagination');
    expect([after.selectionStart, after.selectionEnd]).toEqual([6, 14]);
    expect(after.keptLaterTurn).toBe(true);
    expect(Math.abs((after.top - before.top) - (after.height - before.height))).toBeLessThanOrEqual(1);
  });

  test('an older window pages newer on scroll and returns to the present in one click', async ({ page }) => {
    const sessionId = 'memda-scroll-return-present';
    await mountScrollableMemdaSession(page, sessionId, 0);
    await page.evaluate((id) => {
      window.__memdaSent = [];
      const row = (index) => ({
        role: index % 2 === 0 ? 'user' : 'assistant',
        content: `message-${index}`,
        timestamp: index + 1,
        uuid: `row-${index}`,
        historyRowUuid: `row-${index}`,
        historyIndex: index,
        orderKey: String(index).padStart(6, '0'),
        displayParentUuid: index === 0 ? '' : `row-${index - 1}`,
      });
      window.__admitMemdaHistory({
        id,
        messages: Array.from({ length: 10 }, (_, offset) => row(30 + offset)),
        total: 40,
        windowStart: 30,
        windowEnd: 40,
        projection: { valid: true, status: 'valid', epoch: 7, orderingEpoch: 2 },
      });
      window.__admitMemdaHistory({
        id,
        mode: 'around',
        messages: Array.from({ length: 10 }, (_, offset) => row(10 + offset)),
        total: 40,
        windowStart: 10,
        windowEnd: 20,
        hasMore: true,
        olderCursor: 'older-cursor',
        hasMoreNewer: true,
        newerCursor: 'newer-cursor',
        projection: { valid: true, status: 'valid', epoch: 7, orderingEpoch: 2 },
      });
    }, sessionId);

    const jump = page.locator(`#memda-session-${sessionId} .memda-history-jump-present`);
    await expect(jump).toBeVisible();
    expect(await page.evaluate((id) => (
      window.MemdaSession.getState(id)._histOldestOffset
    ), sessionId)).toBe(30);
    await page.waitForFunction((id) => (
      window.MemdaSession.getState(id)._suppressOlderHistoryScroll !== true
    ), sessionId);

    await page.evaluate((id) => {
      const area = document.getElementById('memda-messages-' + id);
      area.scrollTop = area.scrollHeight;
      area.dispatchEvent(new Event('scroll'));
    }, sessionId);
    await expect.poll(() => page.evaluate(() => window.__memdaSent.some((message) => (
      message.mode === 'newer' && message.afterCursor === 'newer-cursor'
    )))).toBe(true);

    await jump.click();
    const presentRequest = await page.evaluate(() => window.__memdaSent.find((message) => (
      message.reason === 'memda-history-jump-present'
    )));
    expect(presentRequest).toMatchObject({ mode: 'replace', offset: 0 });

    await page.evaluate(({ id, requestId }) => {
      window.__admitMemdaHistory({
        id,
        historyRequestId: requestId,
        mode: 'replace',
        messages: [{
          role: 'assistant',
          content: 'present answer',
          timestamp: 40,
          uuid: 'row-39',
          historyRowUuid: 'row-39',
          historyIndex: 39,
          orderKey: '000039',
          displayParentUuid: 'row-38',
        }],
        total: 40,
        windowStart: 39,
        windowEnd: 40,
        hasMore: true,
        olderCursor: 'tail-older-cursor',
        hasMoreNewer: false,
        projection: { valid: true, status: 'valid', epoch: 7, orderingEpoch: 2 },
      });
    }, { id: sessionId, requestId: presentRequest.historyRequestId });

    await expect(page.locator(`#memda-session-${sessionId} .memda-history-jump-present`)).toBeHidden();
    expect(await page.evaluate((id) => {
      const ws = window.MemdaSession.getState(id);
      return { hasOlder: ws._histHasOlder, olderCursor: ws._histOlderCursor };
    }, sessionId)).toEqual({ hasOlder: true, olderCursor: 'tail-older-cursor' });
    await expect.poll(async () => {
      const metrics = await areaMetrics(page, sessionId);
      return metrics.height - metrics.top - metrics.client;
    }).toBeLessThanOrEqual(1);
    await expect.poll(async () => {
      return page.evaluate(async () => {
        const response = await fetch('/api/memda/history-repair/metrics');
        const body = await response.json();
        return body?.data?.memda_history_jump_present_click_total || 0;
      });
    }).toBeGreaterThanOrEqual(1);
  });

  test('rehydrate uses a fenced row watermark and appends only newer rows', async ({ page }) => {
    const sessionId = 'memda-watermark-append';
    await mountScrollableMemdaSession(page, sessionId, 0);
    await page.evaluate((id) => {
      window.__admitMemdaHistory({
        id,
        messages: [
          { role: 'user', content: 'known prompt', timestamp: 1, uuid: 'known-1', historyRowUuid: 'row-known-1' },
          { role: 'assistant', content: 'known answer', timestamp: 2, uuid: 'known-2', historyRowUuid: 'row-known-2' },
          {
            role: 'system',
            content: 'Memda runtime: known diagnostic',
            timestamp: 0,
            uuid: 'known-diagnostic',
            historyRowUuid: 'row-known-diagnostic',
          },
        ],
        total: 3,
        projection: { valid: true, status: 'valid', epoch: 7 },
      });
      window.__memdaSent = [];
      window.MemdaSession.handleConversationUpdated({
        ctmSessionId: id,
        rowCount: 4,
        rowMaxTimestamp: '4',
        projectionEpoch: 7,
      });
    }, sessionId);

    await expect.poll(() => page.evaluate(() => window.__memdaSent.length)).toBe(1);
    const request = await page.evaluate(() => window.__memdaSent[0]);
    expect(request).toMatchObject({
      mode: 'append',
      historyWatermark: 'row-known-diagnostic',
      projectionEpoch: 7,
    });

    await page.evaluate((id) => {
      const requestId = window._ctmState.sessions.get(id).memdaState.historyRequestId;
      window.__admitMemdaHistory({
        id,
        mode: 'append',
        historyRequestId: requestId,
        messages: [
          { role: 'assistant', content: 'new answer', timestamp: 3, uuid: 'new-3', historyRowUuid: 'row-new-3' },
        ],
        total: 4,
        promptEntries: [],
        projection: { valid: true, status: 'valid', epoch: 7 },
      });
    }, sessionId);

    await expect(page.locator('#memda-messages-' + sessionId)).toContainText('known prompt');
    await expect(page.locator('#memda-messages-' + sessionId)).toContainText('known answer');
    await expect(page.locator('#memda-messages-' + sessionId)).toContainText('new answer');
    await expect.poll(() => page.evaluate((id) => {
      const ws = window._ctmState.sessions.get(id).memdaState;
      return {
        count: ws.auditMessages.length,
        ids: ws.auditMessages.map((message) => message.historyRowUuid),
        durableCount: ws._durableHistoryRows.length,
        diagnosticCount: ws.diagnosticMessages.length,
      };
    }, sessionId)).toEqual({
      count: 3,
      ids: ['row-known-1', 'row-known-2', 'row-new-3'],
      durableCount: 4,
      diagnosticCount: 1,
    });
  });

  test('partial import keeps the recent island mounted and marks its boundary', async ({ page }) => {
    const sessionId = 'memda-partial-import-recent-island';
    await mountScrollableMemdaSession(page, sessionId, 0);
    const recent = Array.from({ length: 20 }, (_, offset) => {
      const index = 180 + offset;
      return {
        role: offset % 2 === 0 ? 'user' : 'assistant',
        content: index === 198
          ? 'LATEST PROMPT STAYS MOUNTED'
          : (index === 199 ? 'LATEST RESPONSE STAYS MOUNTED' : `recent-import-${index}`),
        timestamp: index + 1,
        uuid: `recent-import-${index}`,
        historyRowUuid: `recent-import-${index}`,
        historyIndex: index,
        displayParentUuid: offset === 0 ? '' : `recent-import-${index - 1}`,
      };
    });
    const older = Array.from({ length: 4 }, (_, index) => ({
      role: index % 2 === 0 ? 'user' : 'assistant',
      content: `older-import-${index}`,
      timestamp: index + 1,
      uuid: `older-import-${index}`,
      historyRowUuid: `older-import-${index}`,
      historyIndex: index,
      displayParentUuid: index === 0 ? '' : `older-import-${index - 1}`,
    }));

    await page.evaluate(({ id, rows }) => {
      window.__admitMemdaHistory({
        id,
        messages: rows,
        total: 200,
        windowStart: 180,
        windowEnd: 200,
        hasMore: true,
        olderCursor: 'before-recent-island',
        importProgress: { state: 'migrating', ingestedBytes: 0, totalBytes: 100_000_000 },
        projection: { valid: true, status: 'valid', epoch: 11, orderingEpoch: 7 },
      });
    }, { id: sessionId, rows: recent });
    await page.waitForFunction((id) => document.getElementById('memda-messages-' + id)?.dataset.memdaRenderState === 'complete', sessionId);

    const anchor = await page.evaluate((id) => {
      const area = document.getElementById('memda-messages-' + id);
      area.scrollTop = Math.max(0, area.scrollHeight - area.clientHeight - 180);
      area.dispatchEvent(new Event('scroll'));
      const node = Array.from(area.querySelectorAll('[data-memda-history-identity]'))
        .find((candidate) => {
          const rect = candidate.getBoundingClientRect();
          const areaRect = area.getBoundingClientRect();
          return rect.bottom > areaRect.top && rect.top < areaRect.bottom;
        });
      return {
        identity: node?.dataset.memdaHistoryIdentity || '',
        offset: node ? node.getBoundingClientRect().top - area.getBoundingClientRect().top : 0,
      };
    }, sessionId);
    expect(anchor.identity).toBeTruthy();

    await page.evaluate(({ id, rows }) => {
      window.__admitMemdaHistory({
        id,
        messages: rows,
        total: 200,
        windowStart: 0,
        windowEnd: 4,
        hasMore: false,
        importProgress: { state: 'migrating', ingestedBytes: 4_096, totalBytes: 100_000_000 },
        projection: { valid: true, status: 'valid', epoch: 11, orderingEpoch: 7 },
      });
    }, { id: sessionId, rows: older });
    await page.waitForFunction((id) => document.getElementById('memda-messages-' + id)?.dataset.memdaRenderState === 'complete', sessionId);

    const messages = page.locator(`#memda-messages-${sessionId}`);
    await expect(messages).toContainText('LATEST PROMPT STAYS MOUNTED');
    await expect(messages).toContainText('LATEST RESPONSE STAYS MOUNTED');
    await expect(messages.locator('.memda-history-content-status')).toContainText('History import incomplete');
    await expect(messages.locator('.memda-history-recent-boundary')).toHaveText('Recent activity');
    const afterOffset = await page.evaluate(({ id, identity }) => {
      const area = document.getElementById('memda-messages-' + id);
      const node = Array.from(area.querySelectorAll('[data-memda-history-identity]'))
        .find((candidate) => candidate.dataset.memdaHistoryIdentity === identity);
      return node ? node.getBoundingClientRect().top - area.getBoundingClientRect().top : Number.POSITIVE_INFINITY;
    }, { id: sessionId, identity: anchor.identity });
    expect(Math.abs(afterOffset - anchor.offset)).toBeLessThanOrEqual(3);
  });

  test('a short Memda conversation rests near the composer', async ({ page }) => {
    const sessionId = 'memda-scroll-short';
    await mountScrollableMemdaSession(page, sessionId, 2);

    await page.evaluate((id) => {
      const style = document.createElement('style');
      style.textContent = '#memda-messages-' + id
        + '{height:420px !important;max-height:420px !important;}';
      document.head.appendChild(style);
    }, sessionId);

    await expect.poll(async () => page.evaluate((id) => {
      const area = document.getElementById('memda-messages-' + id);
      const last = area && area.lastElementChild;
      if (!area || !last) return Number.POSITIVE_INFINITY;
      return area.getBoundingClientRect().bottom - last.getBoundingClientRect().bottom;
    }, sessionId)).toBeLessThanOrEqual(24);
  });

  test('a short newest history page auto-loads older rows when there is no scrollbar to move', async ({ page }) => {
    const sessionId = 'memda-scroll-short-page-fill';
    await mountScrollableMemdaSession(page, sessionId, 0);

    await page.evaluate((id) => {
      const style = document.createElement('style');
      style.textContent = '#memda-messages-' + id
        + '{height:520px !important;max-height:520px !important;}';
      document.head.appendChild(style);
      window.__memdaSent = [];
      window.__admitMemdaHistory({
        id,
        messages: [
          { role: 'user', content: 'newest short prompt', timestamp: 101, uuid: 'short-fill-u2', historyRowUuid: 'short-fill-row-2', displayParentUuid: 'short-fill-a1' },
          { role: 'assistant', content: 'newest short answer', timestamp: 102, uuid: 'short-fill-a2', historyRowUuid: 'short-fill-row-3', displayParentUuid: 'short-fill-u2' },
        ],
        total: 22,
        hasMore: true,
        olderCursor: 'cursor-before-short-page',
        firstMessageIndex: 20,
        lastMessageIndex: 21,
        projection: { valid: true, status: 'valid', version: 6, epoch: 9 },
      });
    }, sessionId);

    await page.waitForFunction((id) => document.getElementById('memda-messages-' + id)?.dataset.memdaRenderState === 'complete', sessionId);
    await page.waitForFunction((id) => window._ctmState.sessions.get(id)?.memdaState?._suppressOlderHistoryScroll !== true, sessionId);
    await expect.poll(() => page.evaluate(() => (
      window.__memdaSent.filter((message) => message.reason === 'memda-history-older').length
    ))).toBe(1);
    const request = await page.evaluate(() => window.__memdaSent.find((message) => message.reason === 'memda-history-older'));
    expect(request.before).toBe('cursor-before-short-page');

    await page.evaluate((id) => {
      const older = Array.from({ length: 20 }, (_, index) => ({
        role: index % 2 === 0 ? 'user' : 'assistant',
        content: (index === 0 ? 'oldest durable prompt' : 'older durable row ' + index) + ' lorem ipsum dolor sit amet',
        timestamp: index + 1,
        uuid: index === 19 ? 'short-fill-a1' : 'short-fill-m' + index,
        historyRowUuid: 'short-fill-row-old-' + index,
        displayParentUuid: index === 0 ? '' : 'short-fill-m' + (index - 1),
      }));
      window.__admitMemdaHistory({
        id,
        mode: 'prepend',
        messages: older,
        total: 22,
        hasMore: false,
        olderCursor: null,
        firstMessageIndex: 0,
        lastMessageIndex: 19,
        projection: { valid: true, status: 'valid', version: 6, epoch: 9 },
      });
    }, sessionId);

    await page.waitForFunction((id) => document.getElementById('memda-messages-' + id)?.dataset.memdaRenderState === 'complete', sessionId);
    await expect(page.locator('#memda-messages-' + sessionId)).toContainText('oldest durable prompt');
    const hydrated = await page.evaluate((id) => {
      const area = document.getElementById('memda-messages-' + id);
      const ws = window._ctmState.sessions.get(id).memdaState;
      return {
        rows: ws.auditMessages.length,
        hasOlder: ws._histHasOlder,
        scrollRange: area.scrollHeight - area.clientHeight,
      };
    }, sessionId);
    expect(hydrated.rows).toBe(22);
    expect(hydrated.hasOlder).toBe(false);
    expect(hydrated.scrollRange).toBeGreaterThan(0);
  });

  test('a live tail page that begins inside a turn keeps the owning prompt and loads older context', async ({ page }) => {
    const sessionId = 'memda-scroll-live-partial-turn';
    await mountScrollableMemdaSession(page, sessionId, 0);

    await page.evaluate((id) => {
      const style = document.createElement('style');
      style.textContent = '#memda-messages-' + id
        + '{height:520px !important;max-height:520px !important;}';
      document.head.appendChild(style);

      const ws = window._ctmState.sessions.get(id).memdaState;
      ws.isGenerating = true;
      ws._histHasOlder = true;
      ws._histOlderCursor = 'cursor-before-live-tail';
      ws._histTotal = 178;
      ws.promptEntries = [
        {
          historyIndex: 140,
          historyRowUuid: 'live-owning-prompt-row',
          content: 'merge to main',
          timestamp: 140,
        },
      ];
      ws.promptCount = 7;
      ws.messages = [{
        role: 'system',
        content: '',
        timestamp: 177,
        uuid: 'live-tail-177',
        historyRowUuid: 'live-tail-row-177',
        historyIndex: 177,
        displayParentUuid: 'live-owning-prompt-row',
        liveActivity: true,
        toolCalls: Array.from({ length: 20 }, (_, index) => ({
          name: 'run_shell', status: 'completed', input: { command: 'step-' + index },
        })),
        metadata: { completed: true },
      }];
      ws.auditMessages = ws.messages.slice();
      ws._durableHistoryRows = ws.messages.slice();
      ws.messageCount = ws.messages.length;
      ws.historyLifecycle.coverage = {
        level: 'tail',
        authoritative: true,
        complete: false,
        generation: 11,
        orderingGeneration: 0,
        lowerBound: null,
        upperBound: null,
        olderCursor: 'cursor-before-live-tail',
        newerCursor: null,
        gaps: [],
      };
      ws.historyLifecycle.freshness = { state: 'fresh', observedAt: Date.now() };
      ws.historyLifecycle.lastError = null;
      window.__memdaSent = [];
      window.MemdaSession.renderSession(id);
    }, sessionId);

    await page.waitForFunction((id) => (
      document.getElementById('memda-messages-' + id)?.dataset.memdaRenderState === 'complete'
    ), sessionId);
    await page.waitForFunction((id) => (
      window._ctmState.sessions.get(id)?.memdaState?._suppressOlderHistoryScroll !== true
    ), sessionId);

    const messages = page.locator('#memda-messages-' + sessionId);
    await expect(messages).toContainText('merge to main');
    await expect(messages).not.toContainText('Session activity before the first prompt');
    await expect.poll(() => page.evaluate((id) => {
      const area = document.getElementById('memda-messages-' + id);
      const firstTurn = area && area.querySelector('.memda-turn');
      if (!area || !firstTurn) return Number.POSITIVE_INFINITY;
      return firstTurn.getBoundingClientRect().top - area.getBoundingClientRect().top;
    }, sessionId)).toBeLessThanOrEqual(80);
    await page.evaluate((id) => {
      const area = document.getElementById('memda-messages-' + id);
      area.scrollTop = 0;
      area.dispatchEvent(new Event('scroll'));
    }, sessionId);
    await expect.poll(() => page.evaluate(() => (
      window.__memdaSent.filter((message) => message.reason === 'memda-history-older').length
    ))).toBe(1);
    const request = await page.evaluate(() => (
      window.__memdaSent.find((message) => message.reason === 'memda-history-older')
    ));
    expect(request.before).toBe('cursor-before-live-tail');

    const previewAnchor = await page.evaluate((id) => {
      const area = document.getElementById('memda-messages-' + id);
      const prompt = area.querySelector('[data-memda-history-identity="live-owning-prompt-row"]');
      return {
        offset: prompt.getBoundingClientRect().top - area.getBoundingClientRect().top,
        identity: prompt.dataset.memdaHistoryIdentity,
      };
    }, sessionId);
    expect(previewAnchor.identity).toBe('live-owning-prompt-row');

    await page.evaluate((id) => {
      const ws = window._ctmState.sessions.get(id).memdaState;
      const olderTurns = [];
      for (let index = 0; index < 8; index++) {
        olderTurns.push({
          role: 'user',
          content: 'older prompt ' + index,
          timestamp: 120 + (index * 2),
          uuid: 'older-prompt-' + index,
          historyRowUuid: 'older-prompt-row-' + index,
          historyIndex: 120 + (index * 2),
        });
        olderTurns.push({
          role: 'assistant',
          content: 'older answer ' + index,
          timestamp: 121 + (index * 2),
          uuid: 'older-answer-' + index,
          historyRowUuid: 'older-answer-row-' + index,
          historyIndex: 121 + (index * 2),
          displayParentUuid: 'older-prompt-' + index,
        });
      }
      const activity = ws.messages[0];
      ws.messages = olderTurns.concat([{
        id: 'live-owning-prompt-row',
        role: 'user',
        content: 'merge to main',
        timestamp: 140,
        uuid: 'live-owning-prompt-row',
        historyRowUuid: 'live-owning-prompt-row',
        historyIndex: 140,
      }, activity]);
      ws.auditMessages = ws.messages.slice();
      ws._durableHistoryRows = ws.messages.slice();
      ws.messageCount = ws.messages.length;
      window.MemdaSession.renderSession(id);
    }, sessionId);
    await page.waitForFunction((id) => (
      document.getElementById('memda-messages-' + id)?.dataset.memdaRenderState === 'complete'
    ), sessionId);

    const hydratedAnchor = await page.evaluate((id) => {
      const area = document.getElementById('memda-messages-' + id);
      const prompts = Array.from(area.querySelectorAll(
        '[data-memda-history-identity="live-owning-prompt-row"]'
      ));
      return {
        count: prompts.length,
        offset: prompts[0].getBoundingClientRect().top - area.getBoundingClientRect().top,
        clientHeight: area.clientHeight,
        setupLabels: area.querySelectorAll('.memda-turn-setup-label').length,
      };
    }, sessionId);
    expect(hydratedAnchor.count).toBe(1);
    expect(hydratedAnchor.setupLabels).toBe(0);
    // The owning prompt remains in view even when the short tail leaves too
    // little content below it to preserve the exact top offset at scroll max.
    expect(hydratedAnchor.offset).toBeGreaterThanOrEqual(0);
    expect(hydratedAnchor.offset).toBeLessThan(hydratedAnchor.clientHeight);
  });

  test('a compatible backend page without lifecycle coverage keeps known messages visible', async ({ page }) => {
    const sessionId = 'memda-scroll-compatible-history-frame';
    await mountScrollableMemdaSession(page, sessionId, 0);

    await page.evaluate((id) => {
      window.__admitMemdaHistory({
        id,
        messages: [
          { role: 'user', content: 'compatible prompt', timestamp: 1, uuid: 'compat-u', historyRowUuid: 'compat-row-u' },
          { role: 'assistant', content: 'compatible answer', timestamp: 2, uuid: 'compat-a', historyRowUuid: 'compat-row-a', displayParentUuid: 'compat-u' },
        ],
        total: 2,
        hasMore: false,
        projection: { valid: true, status: 'valid', version: 6, epoch: 4 },
        // Deliberately no `coverage`, `settled`, or `readiness`: this is the
        // compatible frame sent by the immediately preceding backend version.
      });
    }, sessionId);

    const messages = page.locator('#memda-messages-' + sessionId);
    await expect(messages).toContainText('compatible prompt');
    await expect(messages).toContainText('compatible answer');
    await expect(messages.locator('.memda-history-content-status')).toHaveCount(0);
    await expect(messages.locator('.memda-history-error-state')).toHaveCount(0);
  });

  test('the active Memda toolbar stays in the tab strip with shared UI primitives enabled', async ({ page }) => {
    await page.setViewportSize({ width: 1568, height: 888 });
    const sessionId = 'memda-toolbar-one-row';
    await mountScrollableMemdaSession(page, sessionId, 0);

    await expect.poll(() => page.evaluate((id) => {
      const slot = document.getElementById('tabbar-session-controls');
      const wrapper = document.querySelector('.memda-session-header-shared[data-session-id="' + id + '"]');
      const header = wrapper && wrapper.querySelector('.memda-session-header');
      const activeTab = document.querySelector('.tab.active');
      if (!slot || !header || !wrapper || !activeTab) return null;
      const toolbarRect = wrapper.getBoundingClientRect();
      const tabRect = activeTab.getBoundingClientRect();
      return {
        parentId: wrapper.parentElement && wrapper.parentElement.id,
        sessionId: wrapper.dataset.sessionId || '',
        overlapsTabRow: toolbarRect.top < tabRect.bottom && toolbarRect.bottom > tabRect.top,
      };
    }, sessionId)).toEqual({
      parentId: 'tabbar-session-controls',
      sessionId,
      overlapsTabRow: true,
    });
  });

  test('scroll-up loads three stable cursor pages without duplicates or viewport jumps', async ({ page }) => {
    const sessionId = 'memda-scroll-cursor-pages';
    await mountScrollableMemdaSession(page, sessionId, 0);
    const allMessages = Array.from({ length: 180 }, (_, index) => ({
      role: index % 2 === 0 ? 'user' : 'assistant',
      content: 'paged-history-' + index,
      timestamp: index + 1,
      uuid: 'paged-uuid-' + index,
      historyRowUuid: 'paged-row-' + index,
      displayParentUuid: index === 0 ? '' : 'paged-uuid-' + (index - 1),
      historyIndex: index,
    }));

    await page.evaluate(({ id, messages }) => {
      window.__memdaSent = [];
      window.__admitMemdaHistory({
        id,
        messages: messages.slice(120),
        total: messages.length,
        hasMore: true,
        olderCursor: 'cursor-before-120',
        firstMessageIndex: 120,
        lastMessageIndex: 179,
        projection: { valid: true, status: 'valid', version: 6, epoch: 7 },
      });
    }, { id: sessionId, messages: allMessages });
    await page.waitForFunction((id) => document.getElementById('memda-messages-' + id)?.dataset.memdaRenderState === 'complete', sessionId);
    await page.waitForFunction((id) => window._ctmState.sessions.get(id)?.memdaState?._suppressOlderHistoryScroll !== true, sessionId);

    const beforeFirstPrepend = await page.evaluate((id) => {
      const area = document.getElementById('memda-messages-' + id);
      area.scrollTop = 0;
      area.dispatchEvent(new Event('scroll'));
      const node = area.querySelector('[data-memda-history-identity]');
      return {
        identity: node?.dataset.memdaHistoryIdentity || '',
        offset: node ? node.getBoundingClientRect().top - area.getBoundingClientRect().top : 0,
      };
    }, sessionId);
    expect(beforeFirstPrepend.identity).toBe('paged-uuid-120');
    await expect.poll(() => page.evaluate(() => window.__memdaSent.filter((message) => message.reason === 'memda-history-older').length)).toBe(1);
    const firstRequest = await page.evaluate(() => window.__memdaSent.find((message) => message.reason === 'memda-history-older'));
    expect(firstRequest.before).toBe('cursor-before-120');
    expect(firstRequest.offset).toBeUndefined();

    await page.evaluate(({ id, messages }) => {
      window.__admitMemdaHistory({
        id,
        mode: 'prepend',
        messages: messages.slice(60, 120),
        total: messages.length,
        hasMore: true,
        olderCursor: 'cursor-before-60',
        firstMessageIndex: 60,
        lastMessageIndex: 119,
        projection: { valid: true, status: 'valid', version: 6, epoch: 7 },
      });
      window.MemdaSession.renderSession(id);
      if (window._ctmState.sessions.get(id).memdaState.renderingMessages !== true) {
        throw new Error('fixture did not create a pending 120-row render');
      }
      window.MemdaSession.renderSession(id);
    }, { id: sessionId, messages: allMessages });
    await page.waitForFunction((id) => document.getElementById('memda-messages-' + id)?.dataset.memdaRenderState === 'complete', sessionId);
    await page.waitForFunction((id) => window._ctmState.sessions.get(id)?.memdaState?._suppressOlderHistoryScroll !== true, sessionId);
    const afterFirstPrepend = await page.evaluate(({ id, identity }) => {
      const area = document.getElementById('memda-messages-' + id);
      const node = Array.from(area.querySelectorAll('[data-memda-history-identity]'))
        .find((candidate) => candidate.dataset.memdaHistoryIdentity === identity);
      return node ? node.getBoundingClientRect().top - area.getBoundingClientRect().top : Number.POSITIVE_INFINITY;
    }, { id: sessionId, identity: beforeFirstPrepend.identity });
    expect(Math.abs(afterFirstPrepend - beforeFirstPrepend.offset)).toBeLessThanOrEqual(2);

    await page.evaluate((id) => {
      const area = document.getElementById('memda-messages-' + id);
      area.scrollTop = 0;
      area.dispatchEvent(new Event('scroll'));
    }, sessionId);
    await expect.poll(() => page.evaluate(() => window.__memdaSent.filter((message) => message.reason === 'memda-history-older').length)).toBe(2);
    const secondRequest = await page.evaluate(() => window.__memdaSent.filter((message) => message.reason === 'memda-history-older')[1]);
    expect(secondRequest.before).toBe('cursor-before-60');

    await page.evaluate(({ id, messages }) => {
      // Deliberately retry the page boundary identity. The prepend merge must be
      // idempotent by durable identity and still finish with exactly 180 rows.
      window.__admitMemdaHistory({
        id,
        mode: 'prepend',
        messages: messages.slice(0, 61),
        total: messages.length,
        hasMore: false,
        olderCursor: null,
        firstMessageIndex: 0,
        lastMessageIndex: 59,
        projection: { valid: true, status: 'valid', version: 6, epoch: 7 },
      });
    }, { id: sessionId, messages: allMessages });
    await page.waitForFunction((id) => document.getElementById('memda-messages-' + id)?.dataset.memdaRenderState === 'complete', sessionId);

    const finalState = await page.evaluate((id) => {
      const ws = window._ctmState.sessions.get(id).memdaState;
      const ids = ws.auditMessages.map((message) => message.historyRowUuid || message.uuid || '');
      return {
        count: ids.length,
        unique: new Set(ids).size,
        hasOlder: ws._histHasOlder,
        cursor: ws._histOlderCursor,
        integrityError: ws.historyIntegrityError || '',
      };
    }, sessionId);
    expect(finalState).toEqual({ count: 180, unique: 180, hasOlder: false, cursor: null, integrityError: '' });
  });

  test('a settled render captures a newly chosen reader position', async ({ page }) => {
    const sessionId = 'memda-scroll-settled-intent';
    await mountScrollableMemdaSession(page, sessionId, 90);
    await settleMemdaRender(page, sessionId);
    for (const top of [220, 440]) {
      const before = await page.evaluate(({ id, top }) => {
        const area = document.getElementById('memda-messages-' + id);
        area.scrollTop = top;
        const chosen = area.scrollTop;
        window.MemdaSession.renderSession(id);
        return chosen;
      }, { id: sessionId, top });
      await settleMemdaRender(page, sessionId);
      const after = await areaMetrics(page, sessionId);
      expect(Math.abs(after.top - before)).toBeLessThanOrEqual(4);
    }
  });

  test('a stale older cursor retries once around the oldest loaded identity', async ({ page }) => {
    const sessionId = 'memda-scroll-stale-cursor';
    await mountScrollableMemdaSession(page, sessionId, 0);
    const messages = Array.from({ length: 60 }, (_, index) => ({
      role: index % 2 === 0 ? 'user' : 'assistant',
      content: 'stale-page-' + index,
      timestamp: index + 1,
      uuid: 'stale-uuid-' + index,
      historyRowUuid: 'stale-row-' + index,
      displayParentUuid: index === 0 ? 'not-loaded' : 'stale-uuid-' + (index - 1),
    }));
    await page.evaluate(({ id, rows }) => {
      window.__memdaSent = [];
      window.__admitMemdaHistory({
        id, messages: rows, total: 120, hasMore: true, olderCursor: 'stale-cursor',
        projection: { valid: true, status: 'valid', version: 6, epoch: 3 },
      });
      window.__admitMemdaHistory({
        id, mode: 'prepend', messages: [], total: 121, hasMore: true,
        cursorStale: true, error: 'cursor_stale',
        projection: { valid: true, status: 'valid', version: 6, epoch: 4 },
      });
      window.__admitMemdaHistory({
        id, mode: 'prepend', messages: [], total: 121, hasMore: true,
        cursorStale: true, error: 'cursor_stale',
        projection: { valid: true, status: 'valid', version: 6, epoch: 4 },
      });
    }, { id: sessionId, rows: messages });

    await expect.poll(() => page.evaluate(() => window.__memdaSent.filter((message) => message.reason === 'memda-history-cursor-stale').length)).toBe(1);
    const requests = await page.evaluate(() => window.__memdaSent.filter((message) => message.reason === 'memda-history-cursor-stale'));
    expect(requests[0].mode).toBe('around');
    expect(requests[0].around).toBeTruthy();
  });

  test('tail refresh keeps loaded prompts when the newest page contains only runtime diagnostics', async ({ page }) => {
    const sessionId = 'memda-runtime-diagnostic-tail';
    await mountScrollableMemdaSession(page, sessionId, 0);
    const conversation = [
      { role: 'user', content: 'OLDEST RETAINED PROMPT', timestamp: 1, uuid: 'tail-u1', historyRowUuid: 'tail-row-1', displayParentUuid: '' },
      { role: 'assistant', content: 'oldest retained answer', timestamp: 2, uuid: 'tail-a1', historyRowUuid: 'tail-row-2', displayParentUuid: 'tail-u1' },
      { role: 'user', content: 'LATEST RETAINED PROMPT', timestamp: 3, uuid: 'tail-u2', historyRowUuid: 'tail-row-3', displayParentUuid: 'tail-a1' },
      { role: 'assistant', content: 'LATEST RETAINED ANSWER', timestamp: 4, uuid: 'tail-a2', historyRowUuid: 'tail-row-4', displayParentUuid: 'tail-u2' },
    ];
    const diagnosticTail = Array.from({ length: 4 }, (_, index) => ({
      role: 'system',
      content: 'Memda runtime: Tool failed: diagnostic-' + index,
      timestamp: 0,
      uuid: 'tail-d' + index,
      historyRowUuid: 'tail-row-d' + index,
      displayParentUuid: '',
    }));

    await page.evaluate(({ id, tail }) => {
      window.__admitMemdaHistory({
        id,
        messages: tail,
        total: 8,
        hasMore: true,
        olderCursor: 'before-diagnostics',
        projection: { valid: true, status: 'valid', version: 6, epoch: 10, orderingEpoch: 2 },
      });
    }, { id: sessionId, tail: diagnosticTail });
    await page.evaluate(({ id, rows }) => {
      window.__admitMemdaHistory({
        id,
        mode: 'prepend',
        messages: rows,
        total: 8,
        hasMore: false,
        olderCursor: null,
        projection: { valid: true, status: 'valid', version: 6, epoch: 10, orderingEpoch: 2 },
      });
    }, { id: sessionId, rows: conversation });

    await expect(page.locator('#memda-messages-' + sessionId)).toContainText('OLDEST RETAINED PROMPT');
    await expect(page.locator('#memda-messages-' + sessionId)).toContainText('LATEST RETAINED ANSWER');

    await page.evaluate(({ id, tail }) => {
      window.__admitMemdaHistory({
        id,
        messages: tail,
        total: 8,
        hasMore: true,
        olderCursor: 'before-diagnostics',
        projection: { valid: true, status: 'valid', version: 6, epoch: 10, orderingEpoch: 2 },
      });
    }, { id: sessionId, tail: diagnosticTail });
    await page.waitForFunction((id) => (
      document.getElementById('memda-messages-' + id)?.dataset.memdaRenderState === 'complete'
    ), sessionId);

    const retained = await page.evaluate((id) => {
      const ws = window._ctmState.sessions.get(id).memdaState;
      const area = document.getElementById('memda-messages-' + id);
      area.scrollTop = area.scrollHeight;
      const latest = Array.from(area.querySelectorAll('[data-memda-history-identity]'))
        .find((node) => node.dataset.memdaHistoryIdentity === 'tail-a2');
      const areaRect = area.getBoundingClientRect();
      const latestRect = latest && latest.getBoundingClientRect();
      return {
        durableRows: ws._durableHistoryRows.length,
        auditRows: ws.auditMessages.length,
        prompts: ws.historyCounts && ws.historyCounts.prompts,
        hasOlder: ws._histHasOlder,
        oldestOffset: ws._histOldestOffset,
        latestVisible: !!latestRect && latestRect.bottom > areaRect.top && latestRect.top < areaRect.bottom,
      };
    }, sessionId);
    expect(retained).toEqual({
      // Canonical durable history retains diagnostics for auditability; the conversation
      // projection excludes them while preserving every user/assistant turn.
      durableRows: 8,
      auditRows: 4,
      prompts: 2,
      hasOlder: false,
      oldestOffset: 8,
      latestVisible: true,
    });
    await expect(page.locator('#memda-messages-' + sessionId)).toContainText('OLDEST RETAINED PROMPT');
    await expect(page.locator('#memda-messages-' + sessionId)).toContainText('LATEST RETAINED ANSWER');
  });

  test('disconnected legacy root turns render all prompts instead of only the newest component', async ({ page }) => {
    const sessionId = 'memda-disconnected-legacy-roots';
    await mountScrollableMemdaSession(page, sessionId, 0);
    await page.evaluate((id) => {
      window.__admitMemdaHistory({
        id,
        messages: [
          { role: 'user', content: 'FIRST HISTORICAL PROMPT', timestamp: 1, uuid: 'legacy-u1', historyRowUuid: 'legacy-row-1', displayParentUuid: '' },
          { role: 'assistant', content: 'first historical answer', timestamp: 2, uuid: 'legacy-a1', historyRowUuid: 'legacy-row-2', displayParentUuid: 'legacy-u1' },
          { role: 'user', content: 'SECOND DISCONNECTED PROMPT', timestamp: 3, uuid: 'legacy-u2', historyRowUuid: 'legacy-row-3', displayParentUuid: '' },
          { role: 'assistant', content: 'second answer', timestamp: 4, uuid: 'legacy-a2', historyRowUuid: 'legacy-row-4', displayParentUuid: 'legacy-u2' },
          { role: 'user', content: '/compact', timestamp: 5, uuid: 'legacy-u3', historyRowUuid: 'legacy-row-5', displayParentUuid: 'legacy-a2' },
          { role: 'assistant', content: 'Nothing to compact yet', timestamp: 6, uuid: 'legacy-a3', historyRowUuid: 'legacy-row-6', displayParentUuid: 'legacy-u3' },
        ],
        total: 6,
        hasMore: false,
        olderCursor: null,
        projection: { valid: true, status: 'valid', version: 6, epoch: 9 },
      });
    }, sessionId);

    await page.waitForFunction((id) => document.getElementById('memda-messages-' + id)?.dataset.memdaRenderState === 'complete', sessionId);
    await expect.poll(() => page.evaluate((id) => {
      const ws = window._ctmState.sessions.get(id).memdaState;
      return {
        view: ws.historyView,
        error: ws.historyIntegrityError,
        visible: ws.messages.length,
        audit: ws.auditMessages.map((message) => message.content),
      };
    }, sessionId)).toEqual({
      view: 'branch',
      error: '',
      visible: 6,
      audit: [
        'FIRST HISTORICAL PROMPT',
        'first historical answer',
        'SECOND DISCONNECTED PROMPT',
        'second answer',
        '/compact',
        'Nothing to compact yet',
      ],
    });
    const messages = page.locator('#memda-messages-' + sessionId);
    await expect(messages).toContainText('FIRST HISTORICAL PROMPT');
    await expect(messages).toContainText('SECOND DISCONNECTED PROMPT');
    await expect(messages).toContainText('/compact');
    await expect(messages.locator('.memda-msg[data-memda-role="user"]')).toHaveCount(3);
    await expect(messages.locator('.memda-history-integrity-banner')).toHaveCount(0);
    await expect(messages.locator('.memda-branch-nav')).toHaveCount(0);
    await expect.poll(() => page.evaluate((id) => {
      const ws = window._ctmState.sessions.get(id).memdaState;
      return { view: ws.historyView, error: ws.historyIntegrityError, visible: ws.messages.length };
    }, sessionId)).toEqual({ view: 'branch', error: '', visible: 6 });

    const viewAfterExplicitRender = await page.evaluate((id) => {
      window.MemdaSession.renderSession(id);
      const ws = window._ctmState.sessions.get(id).memdaState;
      return { view: ws.historyView, error: ws.historyIntegrityError, visible: ws.messages.length };
    }, sessionId);
    expect(viewAfterExplicitRender).toEqual({
      view: 'branch',
      error: '',
      visible: 6,
    });
  });

  test('prompt and response timestamp labels include their calendar date', async ({ page }) => {
    const sessionId = 'memda-dated-timestamps';
    await mountScrollableMemdaSession(page, sessionId, 0);
    await page.evaluate((id) => {
      window.__admitMemdaHistory({
        id,
        messages: [
          {
            role: 'user',
            content: 'DATED PROMPT',
            timestamp: '2026-07-11T16:32:45.968Z',
            uuid: 'dated-user',
            historyRowUuid: 'dated-row-user',
            displayParentUuid: '',
          },
          {
            role: 'assistant',
            content: 'DATED RESPONSE',
            timestamp: '2026-07-11T16:33:45.968Z',
            uuid: 'dated-assistant',
            historyRowUuid: 'dated-row-assistant',
            displayParentUuid: 'dated-user',
          },
        ],
        total: 2,
        hasMore: false,
        projection: { valid: true, status: 'valid', version: 6, epoch: 1 },
      });
    }, sessionId);

    const promptTime = page.locator(
      '#memda-messages-' + sessionId + ' .memda-msg[data-memda-role="user"] .memda-msg-time'
    );
    const responseTime = page.locator(
      '#memda-messages-' + sessionId + ' .memda-answer-card-time'
    ).last();
    await expect(promptTime).toContainText('2026');
    await expect(responseTime).toContainText('2026');
    await expect(promptTime).toHaveAttribute('title', '2026-07-11T16:32:45.968Z');
    await expect(responseTime).toHaveAttribute('title', '2026-07-11T16:33:45.968Z');
  });

  test('a paginated malformed tree stays in audit mode and reveals every event', async ({ page }) => {
    const sessionId = 'memda-scroll-integrity-fallback';
    await mountScrollableMemdaSession(page, sessionId, 0);
    await page.evaluate((id) => {
      window.__admitMemdaHistory({
        id,
        messages: [
          { role: 'user', content: 'integrity root', timestamp: 2, uuid: 'integrity-u1', historyRowUuid: 'integrity-row-1', displayParentUuid: '' },
          { role: 'assistant', content: 'integrity answer', timestamp: 3, uuid: 'integrity-a1', historyRowUuid: 'integrity-row-2', displayParentUuid: 'integrity-u1' },
        ],
        total: 3,
        hasMore: true,
        olderCursor: 'integrity-before-tail',
        projection: { valid: false, status: 'source', version: 6, epoch: 0, error: 'dangling_display_parent' },
      });
    }, sessionId);

    await expect(page.locator('#memda-messages-' + sessionId + ' .memda-history-integrity-banner')).toBeVisible();
    await expect(page.locator('#memda-messages-' + sessionId)).toContainText('integrity root');
    await expect(page.locator('#memda-messages-' + sessionId)).toContainText('integrity answer');

    await page.evaluate((id) => {
      window.__admitMemdaHistory({
        id,
        mode: 'prepend',
        messages: [
          { role: 'user', content: 'detached but visible', timestamp: 1, uuid: 'integrity-u0', historyRowUuid: 'integrity-row-0', displayParentUuid: 'missing-parent' },
        ],
        total: 3,
        hasMore: false,
        olderCursor: null,
        projection: { valid: false, status: 'source', version: 6, epoch: 0, error: 'dangling_display_parent' },
      });
    }, sessionId);

    await expect(page.locator('#memda-messages-' + sessionId + ' .memda-history-integrity-banner')).toBeVisible();
    await expect(page.locator('#memda-messages-' + sessionId)).toContainText('detached but visible');
    await expect.poll(() => page.evaluate((id) => (
      window._ctmState.sessions.get(id).memdaState.auditMessages.length
    ), sessionId)).toBe(3);
  });

  test('durable Goal strip stays outside history pagination and ignores a late stale work snapshot', async ({ page }) => {
    const sessionId = 'memda-durable-goal-strip';
    await mountScrollableMemdaSession(page, sessionId, 30);
    const liveGoal = {
      goalId: 'goal-live', sessionId, version: 8, objectiveVersion: 2,
      status: 'active', phase: 'evaluating', objective: 'Keep the live goal visible while older history loads.',
      requirements: { satisfied: 1, total: 2, failed: [{ requirementId: 'tests', text: 'Run render tests', reason: 'verification_failed' }] },
      attempts: [{ number: 2, status: 'finished', stopKind: 'no_tool_answer', objectiveVersion: 2 }],
      attempt: { number: 2, count: 2, status: 'finished', stopKind: 'no_tool_answer' },
      verification: { status: 'failed', reason: 'command_failed', attemptNo: 2 },
      blocker: { code: 'verification_failed', recoveryActions: ['rerun_verification'] },
      updatedAtMs: 800,
    };

    await page.evaluate(({ id, goal }) => {
      window.MemdaSession.handleWorkState({ id, reason: 'live', state: { goal, tasks: [], counts: {} } });
      const area = document.getElementById('memda-messages-' + id);
      area.scrollTop = 0;
      window.__admitMemdaHistory({
        id,
        mode: 'prepend',
        messages: [{ role: 'user', content: 'older paged prompt', timestamp: 0, uuid: 'older-goal-row', historyRowUuid: 'older-goal-row' }],
        total: 31,
        hasMore: false,
      });
      window.MemdaSession.handleWorkState({
        id,
        reason: 'late-history',
        state: { goal: { ...goal, version: 7, status: 'paused', phase: 'idle', objective: 'STALE OBJECTIVE' }, tasks: [], counts: {} },
      });
    }, { id: sessionId, goal: liveGoal });

    const strip = page.locator('#memda-goal-strip-' + sessionId);
    await expect(strip).toBeVisible();
    await expect(strip).toHaveAttribute('data-goal-version', '8');
    await expect(strip).toHaveAttribute('data-goal-status', 'active');
    await expect(strip).toContainText('Evaluating');
    await expect(strip).toContainText('Requirements · 1 of 2');
    await expect(strip).toContainText('Verification · Failed');
    await expect(strip).not.toContainText('STALE OBJECTIVE');
    await expect(page.locator('#memda-messages-' + sessionId)).toContainText('older paged prompt');

    await page.evaluate((id) => window.MemdaSession.setSurfacePreference(id, 'conv'), sessionId);
    await expect(strip).toBeVisible();
    await expect(strip).toHaveAttribute('data-goal-version', '8');
    await expect(page.locator('#memda-surface-panel-conv-' + sessionId)).toBeVisible();
  });
});
