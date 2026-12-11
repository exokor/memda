// @ts-check

const { test, expect } = require('@playwright/test');
const { fulfillPagedCodingCatalog } = require('../helpers/paged-registry');
const { openCTM, installRenderIsolation } = require('../helpers/terminal-helpers');
const { swallowMemdaHistoryRequests } = require('../helpers/memda-history');
installRenderIsolation(test);
const TINY_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAFgwJ/l1Y7qQAAAABJRU5ErkJggg==',
  'base64',
);

// Runs one Queue Builder focus assertion; on failure appends the in-page focus
// trace (window.__qpFocusTrace, installed by the Queue Builder test) to the error.
async function withQpFocusTrace(page, label, fn) {
  try {
    await fn();
  } catch (error) {
    const diag = await page.evaluate(() => ({
      active: document.activeElement && (document.activeElement.id || document.activeElement.tagName),
      hasFocus: document.hasFocus(),
      editConnected: !!document.getElementById('qp-edit-input')?.isConnected,
      panelOpen: !!window._ctmState?.queuePanelOpen,
      trace: window.__qpFocusTrace || [],
    }));
    error.message += `\nQueue Builder focus trace (${label}): ${JSON.stringify(diag)}`;
    throw error;
  }
}

async function mountSyntheticMemdaSession(page, sessionId, label = 'Memda Composer') {
  await page.evaluate(({ id, label }) => {
    const state = window._ctmState;
    const container = document.createElement('div');
    container.className = 'memda-session';
    container.id = 'memda-session-' + id;
    document.getElementById('terminal-area').appendChild(container);
    state.sessions.set(id, {
      meta: {
        label,
        cwd: '/tmp/memda-composer',
        type: 'memda',
        agentType: 'memda',
        model_id: 'fake-composer-model',
        model_provider: 'fake',
      },
      container,
      memdaState: null,
    });
    if (Array.isArray(state.tabOrder) && !state.tabOrder.includes(id)) state.tabOrder.push(id);
    window.MemdaSession.renderSession(id);
    window.activateTab(id);
    state.activeTab = id;
    container.classList.add('active');
    container.querySelector('.memda-input')?.focus();
    window.__deliverOwnedMemdaHistory = (payload) => {
      const ws = state.sessions.get(payload.id)?.memdaState;
      const controller = ws?.historyOperationController;
      if (!controller) throw new Error('Memda history controller is unavailable');
      const mode = String(payload.mode || 'replace');
      const lane = mode === 'prepend' ? 'older'
        : (mode === 'newer' || mode === 'append' ? 'newer' : 'history');
      let operation = controller.operation(payload.historyRequestId);
      if (!operation || operation.status !== 'pending') {
        operation = controller.operation(controller.diagnostics().activeRequestByLane[lane]);
      }
      if (!operation || operation.status !== 'pending') {
        operation = controller.dispatch({
          mode, lane, transport: 'websocket', timeoutMs: 0,
          newCycle: mode === 'replace' || mode === 'around',
          requestedGeneration: Number(ws._historyProjectionEpoch || 0),
          requestedOrderingGeneration: Number(ws._historyOrderingEpoch || 0),
          cursor: payload.before || payload.afterCursor || payload.around || null,
        }).operation;
      }
      window.MemdaSession.handleHistory({
        ...payload,
        historyRequestId: operation.requestId,
        historyContractVersion: operation.contractVersion,
        historyCycleId: operation.cycleId,
        historyMode: operation.mode,
        requestedGeneration: operation.requestedGeneration,
        requestedOrderingGeneration: operation.requestedOrderingGeneration,
        requestedCursor: operation.cursor,
      });
    };
  }, { id: sessionId, label });
}

// The prompt outbox is Root-private: root-private-state-runtime.js creates it over
// CTMRootPrivateAccess.storageFor(lease) with the logical key prefix 'promptOutbox.',
// so the old `ctm.promptOutbox.<id>` localStorage key is no longer written. Durable
// outbox state must be read through the scoped adapter (capture() -> isCurrent() ->
// storageFor(lease)) using the logical key.
async function readScopedPromptOutbox(page, sessionId) {
  return page.evaluate((id) => {
    const access = window.CTMRootPrivateAccess;
    const lease = access?.capture?.();
    if (!access || !lease || access.isCurrent(lease) !== true) throw new Error('no current Root lease for promptOutbox read');
    const raw = access.storageFor(lease).getItem('promptOutbox.' + id);
    return raw ? JSON.parse(raw) : null;
  }, sessionId);
}

// A WebSocket that is merely OPEN is not a usable Root: the private scope is
// re-prepared asynchronously after a reload, so wait for a lease that both the
// client and the server accept as current before touching scoped storage.
async function waitForVerifiedRoot(page) {
  await expect.poll(async () => page.evaluate(async () => {
    if (window.__ctmBootReady !== true) return false;
    const access = window.CTMRootPrivateAccess;
    const lease = access?.capture?.();
    if (!lease || access.isCurrent(lease) !== true) return false;
    try { return await access.verifyCurrent(lease) === true && access.isCurrent(lease) === true; }
    catch { return false; }
  }), { message: 'Root private scope must be re-verified current' }).toBe(true);
}

test.describe('Memda session composer', () => {
  test.beforeEach(async ({ page }) => {
    await page.route('**/api/models/coding-catalog**', async (route) => {
      await fulfillPagedCodingCatalog(route, { source: 'catalog', models: [], providers: [], counts: { models: 0, providers: 0, configured_routes: 0, live: 0 } });
    });
    await page.route('**/api/images/upload**', async (route) => {
      await route.fulfill({
        status: 201,
        contentType: 'application/json',
        body: JSON.stringify({
          id: 123,
          filename: 'memda-paste-test.png',
          path: '/tmp/memda-paste-test.png',
        }),
      });
    });
    await page.route('**/api/images/file/memda-paste-test.png**', async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'image/png',
        body: TINY_PNG,
      });
    });
    await page.route('**/api/memda/coding/commands**', async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          data: [
            { name: '/compact', description: 'Compact older conversation context.' },
            { name: '/help', description: 'List coding-session commands.' },
          ],
        }),
      });
    });
    await swallowMemdaHistoryRequests(page); await openCTM(page);
  });

  test('discovers coding commands and Escape dismisses the picker without sending', async ({ page }) => {
    const sessionId = 'memda-command-picker-ui';
    await page.evaluate(() => {
      window.__memdaCommandPickerSent = [];
      const state = window._ctmState;
      const originalSend = state.ws.send.bind(state.ws);
      state.ws.send = (payload) => {
        try {
          const msg = JSON.parse(String(payload));
          if (msg.type === 'memda-message') {
            window.__memdaCommandPickerSent.push(msg);
            return;
          }
        } catch {}
        return originalSend(payload);
      };
    });
    await mountSyntheticMemdaSession(page, sessionId, 'Memda Command Picker');

    const input = page.locator(`#memda-session-${sessionId} .memda-input`);
    const picker = page.locator(`#memda-command-picker-${sessionId}`);
    await input.fill('/');
    await expect(picker).toBeVisible();
    await expect(picker.locator('.memda-command-picker-item')).toHaveCount(2);
    await expect(picker).toContainText('/compact');
    await expect(picker).toContainText('/help');

    await input.press('Escape');
    await expect(picker).toBeHidden();
    await expect(input).toHaveValue('/');
    await expect.poll(() => page.evaluate(() => window.__memdaCommandPickerSent.length)).toBe(0);
  });

  test('renders one interrupted status across the activity card and composer banner', async ({ page }) => {
    const sessionId = 'memda-inline-failed-turn-ui';
    await page.evaluate(() => {
      window.__memdaFailedTurnSent = [];
      const state = window._ctmState;
      const originalSend = state.ws.send.bind(state.ws);
      state.ws.send = (payload) => {
        try {
          const msg = JSON.parse(String(payload));
          if (msg.type === 'memda-message') {
            window.__memdaFailedTurnSent.push(msg);
            return;
          }
        } catch {}
        return originalSend(payload);
      };
    });
    await mountSyntheticMemdaSession(page, sessionId, 'Memda Failed Turn');
    await page.evaluate((id) => {
      window.__deliverOwnedMemdaHistory({
        id,
        historyRequestId: 1,
        total: 2,
        messages: [
          { role: 'user', content: 'finish this task', uuid: 'failed-turn-prompt', historyRowUuid: 'failed-turn-prompt', timestamp: '2026-07-29T10:00:00Z' },
          {
            role: 'system',
            liveActivity: true,
            uuid: 'failed-turn-activity', historyRowUuid: 'failed-turn-activity',
            timestamp: '2026-07-29T10:00:01Z',
            metadata: {
              terminal: {
                status: 'interrupted_infra',
                reason: 'internal_guard',
                source: 'internal',
                turnId: 'failed-turn-1',
              },
            },
          },
        ],
      });
    }, sessionId);

    const banner = page.locator(`#memda-interrupted-banner-${sessionId}`);
    const composer = page.locator(`#memda-session-${sessionId} .memda-composer-shell`);
    const activityTitle = page.locator(`#memda-session-${sessionId} .memda-live-activity-title`);
    await expect(banner).toBeVisible();
    await expect(activityTitle).toContainText('Run interrupted');
    await expect(banner).toContainText('Run interrupted');
    await expect(banner.getByRole('button', { name: 'Continue interrupted Memda run' })).toHaveText('Continue run');
    expect(await banner.evaluate((node, composerNode) => (
      !!(node.compareDocumentPosition(composerNode) & Node.DOCUMENT_POSITION_FOLLOWING)
    ), await composer.elementHandle())).toBe(true);

    await banner.getByRole('button', { name: 'Continue interrupted Memda run' }).click();
    await expect.poll(() => page.evaluate(() => window.__memdaFailedTurnSent.length)).toBe(1);
    await expect.poll(() => page.evaluate(() => window.__memdaFailedTurnSent[0])).toMatchObject({
      type: 'memda-message',
      id: sessionId,
      text: 'continue',
      resumeOfTurnId: 'failed-turn-1',
    });

    await page.evaluate((id) => {
      window.__deliverOwnedMemdaHistory({
        id,
        historyRequestId: 2,
        total: 4,
        messages: [
          { role: 'user', content: 'finish this task', uuid: 'failed-turn-prompt', historyRowUuid: 'failed-turn-prompt', timestamp: '2026-07-29T10:00:00Z' },
          {
            role: 'system',
            liveActivity: true,
            uuid: 'failed-turn-activity', historyRowUuid: 'failed-turn-activity',
            timestamp: '2026-07-29T10:00:01Z',
            metadata: {
              terminal: {
                status: 'failed',
                reason: 'internal_guard',
                source: 'internal',
                turnId: 'failed-turn-1',
              },
            },
          },
          { role: 'user', content: 'run full npm test', uuid: 'newer-prompt', historyRowUuid: 'newer-prompt', timestamp: '2026-08-11T15:43:11Z' },
          { role: 'assistant', content: 'I will run the suite now.', uuid: 'newer-response', historyRowUuid: 'newer-response', timestamp: '2026-08-11T15:43:12Z' },
        ],
      });
    }, sessionId);

    await expect(banner).toBeHidden();

    await page.evaluate((id) => {
      window.__deliverOwnedMemdaHistory({
        id,
        historyRequestId: 3,
        total: 2,
        messages: [
          { role: 'user', content: 'finish this task', uuid: 'failed-turn-prompt', historyRowUuid: 'failed-turn-prompt', timestamp: '2026-07-29T10:00:00Z' },
          {
            role: 'system',
            liveActivity: true,
            uuid: 'failed-turn-activity', historyRowUuid: 'failed-turn-activity',
            timestamp: '2026-07-29T10:00:01Z',
            metadata: {
              terminal: {
                status: 'failed',
                reason: 'internal_guard',
                source: 'internal',
                turnId: 'failed-turn-1',
              },
            },
          },
        ],
      });
    }, sessionId);

    await expect(banner).toBeHidden();
  });

  test('hides historical continue actions while a newer run is active', async ({ page }) => {
    const sessionId = 'memda-historical-continue-running-ui';
    await mountSyntheticMemdaSession(page, sessionId, 'Memda Historical Continue');
    await page.evaluate((id) => {
      window.__deliverOwnedMemdaHistory({
        id,
        historyRequestId: 1,
        total: 2,
        messages: [
          { role: 'user', content: 'finish the old task', uuid: 'old-turn-prompt', historyRowUuid: 'old-turn-prompt', timestamp: '2026-07-29T10:00:00Z' },
          {
            role: 'system',
            liveActivity: true,
            uuid: 'old-turn-activity', historyRowUuid: 'old-turn-activity',
            timestamp: '2026-07-29T10:00:01Z',
            metadata: {
              terminal: {
                status: 'failed',
                reason: 'internal_guard',
                source: 'internal',
                turnId: 'old-turn-1',
              },
            },
          },
        ],
      });
    }, sessionId);

    const historicalActions = page.locator(`#memda-session-${sessionId} .memda-terminal-actions`);
    const continueRun = historicalActions.getByRole('button', { name: 'Continue run' });
    const composerBanner = page.locator(`#memda-interrupted-banner-${sessionId}`);
    await expect(continueRun).toBeVisible();
    await expect(composerBanner).toBeVisible();
    await expect(historicalActions.locator('.memda-terminal-details')).toBeVisible();

    await page.evaluate((id) => {
      window.MemdaSession.handleWorkState({
        id,
        state: {
          active: [{ id: 'new-turn-1', kind: 'turn', status: 'running', summary: 'Working on the newer request' }],
          recent: [],
          counts: { running: 1 },
        },
      });
    }, sessionId);

    await expect(continueRun).toBeHidden();
    await expect(composerBanner).toBeHidden();
    await expect(historicalActions.locator('.memda-terminal-details')).toBeVisible();

    await page.evaluate((id) => {
      window.MemdaSession.handleWorkState({
        id,
        state: { active: [], recent: [], counts: { running: 0 } },
      });
    }, sessionId);

    await expect(continueRun).toBeVisible();
    await expect(composerBanner).toBeVisible();
  });

  test('keeps transient projection staleness renderable without a terminal repair face', async ({ page }) => {
    const sessionId = 'memda-history-revalidating-ui';
    await mountSyntheticMemdaSession(page, sessionId, 'Memda History Revalidation');
    const messages = [
      { role: 'user', content: 'prompt', uuid: 'u1', displayParentUuid: '', historyIndex: 0 },
      { role: 'assistant', content: 'answer', uuid: 'a1', displayParentUuid: 'u1', historyIndex: 1 },
    ];

    for (const historyRequestId of [1, 2]) {
      await page.evaluate(({ id, requestId, messages }) => {
        window.__deliverOwnedMemdaHistory({
          id,
          historyRequestId: requestId,
          total: 2,
          messages,
          projection: {
            revalidating: true,
            status: 'invalid_transient',
            staleReason: 'row_count_mismatch',
          },
        });
      }, { id: sessionId, requestId: historyRequestId, messages });
    }

    const area = page.locator(`#memda-messages-${sessionId}`);
    await expect(area).toContainText('prompt');
    await expect(area).toContainText('answer');
    await expect(area).not.toContainText('Rebuilding conversation history');
    await expect(area).not.toContainText("Couldn't rebuild the conversation view");
  });

  test('reprojects once before showing an actionable structural history repair failure', async ({ page }) => {
    const sessionId = 'memda-history-reproject-ui';
    await page.evaluate(() => {
      window.__memdaHistoryReprojects = [];
      const state = window._ctmState;
      const originalSend = state.ws.send.bind(state.ws);
      state.ws.send = (payload) => {
        try {
          const msg = JSON.parse(String(payload));
          if (msg.type === 'memda-history-reproject') {
            window.__memdaHistoryReprojects.push(msg);
            return;
          }
        } catch {}
        return originalSend(payload);
      };
    });
    await mountSyntheticMemdaSession(page, sessionId, 'Memda History Repair');
    const messages = [
      { role: 'user', content: 'prompt', uuid: 'u1', displayParentUuid: '', historyIndex: 0 },
      { role: 'assistant', content: 'answer', uuid: 'a1', displayParentUuid: 'u1', historyIndex: 1 },
    ];

    await page.evaluate(({ id, messages }) => {
      window.__deliverOwnedMemdaHistory({
        id,
        historyRequestId: 1,
        total: 2,
        messages,
        projection: {
          valid: false,
          status: 'invalid_structural',
          error: 'dangling_display_parent',
        },
      });
    }, { id: sessionId, messages });
    await expect(page.locator(`#memda-messages-${sessionId}`)).toContainText('Rebuilding conversation history');
    await expect.poll(() => page.evaluate(() => window.__memdaHistoryReprojects.length)).toBe(1);

    await page.evaluate((id) => {
      window.MemdaSession.handleHistoryReprojectResult({
        id,
        requestId: 1,
        status: 'failed',
        error: 'dangling_display_parent',
      });
    }, sessionId);
    const repairBanner = page.locator(`#memda-messages-${sessionId} .memda-history-integrity-banner`);
    await expect(repairBanner).toContainText("Some events couldn't be linked into the conversation tree");
    await expect(repairBanner).toContainText('showing the full log instead');
    await expect(repairBanner.getByRole('button', { name: 'Retry' })).toBeVisible();
    await expect(repairBanner.getByRole('button', { name: 'Details' })).toBeVisible();

    await repairBanner.getByRole('button', { name: 'Retry' }).click();
    await expect.poll(() => page.evaluate(() => window.__memdaHistoryReprojects.length)).toBe(2);
    await expect(page.locator(`#memda-messages-${sessionId}`)).toContainText('Rebuilding conversation history');
  });

  test('hydrates session history through Memda request lane instead of terminal attach', async ({ page }) => {
    const sessionId = 'memda-history-hydration-ui';
    await page.evaluate(() => {
      window.__memdaHydrationSent = [];
      const state = window._ctmState;
      const originalSend = state.ws.send.bind(state.ws);
      state.ws.send = (payload) => {
        try {
          const msg = JSON.parse(String(payload));
          if (msg.type === 'memda-history-request' || msg.type === 'attach') {
            window.__memdaHydrationSent.push(msg);
            return;
          }
        } catch {}
        return originalSend(payload);
      };
    });

    await mountSyntheticMemdaSession(page, sessionId, 'Memda History Hydration');

    await expect.poll(async () => page.evaluate(() => window.__memdaHydrationSent.length)).toBe(1);
    let sent = await page.evaluate(() => window.__memdaHydrationSent);
    expect(sent[0].type).toBe('memda-history-request');
    expect(sent[0].id).toBe(sessionId);
    expect(sent.some((msg) => msg.type === 'attach')).toBe(false);

    await page.evaluate((id) => {
      const s = window._ctmState.sessions.get(id);
      const ws = s && s.memdaState;
      ws.messages = [];
      ws.messageCount = 0;
      window.MemdaSession.requestHistory(id, 'test-retry', { force: true, noCache: true });
    }, sessionId);

    await expect.poll(async () => page.evaluate(() => window.__memdaHydrationSent.length)).toBe(2);
    sent = await page.evaluate(() => window.__memdaHydrationSent);
    expect(sent[1].type).toBe('memda-history-request');
    expect(sent[1].historyRequestId).toBeGreaterThan(sent[0].historyRequestId);
    expect(sent.some((msg) => msg.type === 'attach')).toBe(false);
  });

  test('keeps Queue Builder edit focus and draft during Memda refresh', async ({ page }) => {
    const sessionId = 'memda-queue-edit-focus';
    await page.route(`**/api/queue-draft/${sessionId}**`, async (route) => {
      if (route.request().method() === 'PUT') {
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({ ok: true }),
        });
        return;
      }
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          mode: 'manual',
          items: [{
            id: 'queue-edit-1',
            type: 'inline',
            title: 'review this session',
            text: 'review this session',
            status: 'pending',
            statusUpdatedAt: Date.now(),
            images: [],
          }],
        }),
      });
    });
    await page.route(`**/api/queues/${sessionId}**`, async (route) => {
      await route.fulfill({
        status: 404,
        contentType: 'application/json',
        body: JSON.stringify({ error: 'not found' }),
      });
    });

    await mountSyntheticMemdaSession(page, sessionId, 'Memda Queue Edit Focus');
    await page.evaluate(() => {
      if (!window._ctmState.queuePanelOpen) window.toggleQueuePanel();
    });
    await expect(page.locator('#qp-items-list .qp-item')).toHaveCount(1);

    await page.evaluate(() => {
      const trace = window.__qpFocusTrace = [];
      const t0 = performance.now();
      const activeNow = () => {
        const a = document.activeElement;
        return a && (a.id || a.tagName);
      };
      const push = (entry) => {
        if (trace.length < 60) trace.push(Object.assign({ t: Math.round(performance.now() - t0), active: activeNow() }, entry));
      };
      const describe = (el) => (el && el.nodeType === 1 ? { id: el.id, tag: el.tagName } : { id: '', tag: el ? String(el.nodeName) : '' });
      const stackOf = () => String(new Error().stack).split('\n').slice(2, 10)
        .map((l) => l.trim().replace(/https?:\/\/[^/]+/, '')).join(' | ');
      const onFocusEvent = (e) => {
        const target = describe(e.target);
        const related = e.relatedTarget ? describe(e.relatedTarget) : null;
        push({
          ev: e.type,
          id: target.id,
          tag: target.tag,
          cls: String((e.target && e.target.className) || '').slice(0, 60),
          related: related && (related.id || related.tag),
          connected: !!(e.target && e.target.isConnected),
        });
      };
      document.addEventListener('focusin', onFocusEvent, true);
      document.addEventListener('focusout', onFocusEvent, true);
      const origFocus = HTMLElement.prototype.focus;
      const origBlur = HTMLElement.prototype.blur;
      HTMLElement.prototype.focus = function () {
        const entry = Object.assign({ ev: 'focus()' }, describe(this), { stack: stackOf() });
        if (this.id === 'qp-inline-input') {
          const panel = document.getElementById('queue-panel');
          entry.panelHadPrevActive = !!(panel && panel.contains(document.activeElement));
        }
        push(entry);
        return origFocus.apply(this, arguments);
      };
      HTMLElement.prototype.blur = function () {
        push(Object.assign({ ev: 'blur()' }, describe(this), { stack: stackOf() }));
        return origBlur.apply(this, arguments);
      };
      const observer = new MutationObserver((records) => {
        for (const record of records) {
          for (const node of record.removedNodes) {
            if (node.nodeType === 1 && (node.id === 'qp-edit-input' || (node.querySelector && node.querySelector('#qp-edit-input')))) {
              push({ ev: 'removed' });
            }
          }
        }
      });
      observer.observe(document.documentElement, { childList: true, subtree: true });
      window.__qpFocusRestore = () => {
        HTMLElement.prototype.focus = origFocus;
        HTMLElement.prototype.blur = origBlur;
        document.removeEventListener('focusin', onFocusEvent, true);
        document.removeEventListener('focusout', onFocusEvent, true);
        observer.disconnect();
      };
    });
    try {
      await page.evaluate(() => window.startQpEdit(0));
      const edit = page.locator('#qp-edit-input');
      await withQpFocusTrace(page, 'after startQpEdit', () => expect(edit).toBeFocused());
      await edit.fill('edited queued prompt while Memda refreshes');
      await edit.evaluate((el) => el.setSelectionRange(13, 13));

      await page.evaluate((id) => window.MemdaSession.renderSession(id), sessionId);

      await withQpFocusTrace(page, 'after renderSession', () => expect(edit).toBeFocused());
      await expect(edit).toHaveValue('edited queued prompt while Memda refreshes');
      await withQpFocusTrace(page, 'final selection poll', () => expect.poll(() => page.evaluate(() => ({
        activeId: document.activeElement && document.activeElement.id,
        selectionStart: document.activeElement && document.activeElement.selectionStart,
      }))).toEqual({ activeId: 'qp-edit-input', selectionStart: 13 }));
    } finally {
      await page.evaluate(() => { if (window.__qpFocusRestore) window.__qpFocusRestore(); }).catch(() => { /* expected: page may already be closed */ });
    }
  });

  test('renders a durable Memda transcript tail in order', async ({ page }) => {
    const sessionId = 'memda-stale-branch-durable-tail';
    await mountSyntheticMemdaSession(page, sessionId, 'Memda Stale Branch');

    await page.evaluate((id) => {
      const branchHistory = [
        { role: 'user', content: 'Older prompt', uuid: 'durable-tail-prompt-1', historyRowUuid: 'durable-tail-prompt-1', timestamp: '2026-06-08T01:00:00.000Z' },
        { role: 'assistant', content: 'Older answer', uuid: 'durable-tail-answer-1', historyRowUuid: 'durable-tail-answer-1', timestamp: '2026-06-08T01:01:00.000Z' },
      ];
      window.__deliverOwnedMemdaHistory({
        id,
        messages: branchHistory.concat([
          {
            role: 'user',
            content: '[Image #1] adjust the spacing and drop a picture into the empty slot',
            uuid: 'durable-tail-prompt-2', historyRowUuid: 'durable-tail-prompt-2',
            timestamp: '2026-06-08T01:23:30.000Z',
            attachments: [{ type: 'image', label: '[Image #1]', filename: 'queue.png' }],
          },
          {
            role: 'assistant',
            content: 'I looked at the spacing and adjusted it.',
            uuid: 'durable-tail-answer-2', historyRowUuid: 'durable-tail-answer-2',
            timestamp: '2026-06-08T01:27:35.000Z',
          },
        ]),
      });
    }, sessionId);

    const messages = page.locator(`#memda-messages-${sessionId}`);
    await expect(messages).toContainText('[Image #1] adjust the spacing and drop a picture into the empty slot');
    await expect(messages).toContainText('I looked at the spacing and adjusted it.');
    await expect.poll(async () => page.evaluate((id) => {
      return window.MemdaSession.getState(id).messages.map((msg) => msg.content);
    }, sessionId)).toEqual([
      'Older prompt',
      'Older answer',
      '[Image #1] adjust the spacing and drop a picture into the empty slot',
      'I looked at the spacing and adjusted it.',
    ]);

    const input = page.locator(`#memda-session-${sessionId} .memda-input`);
    await input.press('ArrowUp');
    await expect(input).toHaveValue('[Image #1] adjust the spacing and drop a picture into the empty slot');
    await expect(page.locator(`#memda-attachments-${sessionId} .memda-attachment-thumb`)).toHaveCount(1);
    await expect(page.locator(`#memda-attachments-${sessionId} .memda-attachment-token`)).toHaveText('[Image #1]');
    await expect(page.locator(`#memda-attachments-${sessionId} img`)).toHaveAttribute('src', /\/api\/images\/file\/queue\.png/);
  });

  test('groups Memda responses under prompts and toggles them from existing prompt nav', async ({ page }) => {
    const sessionId = 'memda-prompt-grouped-responses';
    await mountSyntheticMemdaSession(page, sessionId, 'Memda Prompt Grouping');

    await page.evaluate((id) => {
      window.__deliverOwnedMemdaHistory({
        id,
        messages: [
          { role: 'user', content: 'First prompt', uuid: 'grouped-prompt-1', historyRowUuid: 'grouped-prompt-1', timestamp: '2026-06-08T01:00:00.000Z' },
          { role: 'assistant', content: 'First response', uuid: 'grouped-answer-1', parentUuid: 'grouped-prompt-1', historyRowUuid: 'grouped-answer-1', timestamp: '2026-06-08T01:01:00.000Z' },
          {
            role: 'assistant',
            liveActivity: true,
            uuid: 'grouped-activity-1', parentUuid: 'grouped-answer-1', historyRowUuid: 'grouped-activity-1',
            toolCalls: [{ name: 'run_shell', status: 'done', summary: 'checked files' }],
            timestamp: '2026-06-08T01:02:00.000Z',
          },
          { role: 'user', content: 'Second prompt', uuid: 'grouped-prompt-2', parentUuid: 'grouped-activity-1', historyRowUuid: 'grouped-prompt-2', timestamp: '2026-06-08T01:03:00.000Z' },
          { role: 'assistant', content: 'Second response', uuid: 'grouped-answer-2', parentUuid: 'grouped-prompt-2', historyRowUuid: 'grouped-answer-2', timestamp: '2026-06-08T01:04:00.000Z' },
        ],
      });
    }, sessionId);

    await expect.poll(async () => page.evaluate((id) => {
      return window.MemdaSession.getState(id).messages.filter((msg) => msg.liveActivity).length;
    }, sessionId)).toBe(1);

    const messages = page.locator(`#memda-messages-${sessionId}`);
    await expect(messages.locator('.memda-turn')).toHaveCount(2);
    await expect(messages.locator('.memda-turn').nth(0)).toContainText('First prompt');
    await expect(messages.locator('.memda-turn').nth(0)).toContainText('First response');
    await expect(messages.locator('.memda-turn').nth(0).locator('.memda-live-activity')).toHaveCount(1);
    await expect(messages.locator('.memda-turn').nth(1)).toContainText('Second prompt');
    await expect(messages.locator('.memda-turn').nth(1)).toContainText('Second response');

    const nav = page.locator(`#memda-prompt-nav-${sessionId}`);
    await expect(nav).toBeVisible();
    const toggle = nav.locator('[data-role="responses-toggle"]');
    await expect(toggle).toHaveText('Collapse');
    await expect(nav.locator('.prompt-nav-badge')).toHaveCount(0);
    // Only the newest prompt auto-opens by default — the older
    // prompt starts collapsed until the user expands it or the bulk toggle
    // below forces an explicit state on every prompt.
    await expect(messages.locator('.memda-turn-responses[open]')).toHaveCount(1);
    await expect(messages.locator('.memda-turn').nth(1).locator('.memda-turn-responses[open]')).toHaveCount(1);

    await toggle.click();
    await expect(toggle).toHaveText('Expand');
    await expect(messages.locator('.memda-turn-responses[open]')).toHaveCount(0);
    await expect(messages.locator('.memda-final-answer-card').first()).not.toBeVisible();

    await toggle.click();
    await expect(toggle).toHaveText('Collapse');
    await expect(messages.locator('.memda-turn-responses[open]')).toHaveCount(2);
    await expect(messages.locator('.memda-final-answer-card').first()).toBeVisible();
  });

  // (Removed: the "snapshot watermark" that suppressed a durable tail older
  // than a saved branch snapshot. Tree-only delete re-points the head pointer, so an
  // abandoned tail is simply off the active path — covered by the branching spec's
  // delete + reload-after-edit tests.)

  test('Escape can stop an active Memda run from anywhere in the desktop session after confirmation', async ({ page }) => {
    const sessionId = 'memda-global-escape-cancel-ui';
    await page.evaluate(() => {
      window.__memdaSent = [];
      const state = window._ctmState;
      const originalSend = state.ws.send.bind(state.ws);
      state.ws.send = (payload) => {
        try {
          const msg = JSON.parse(String(payload));
          if (msg.type === 'memda-cancel') {
            window.__memdaSent.push(msg);
            return;
          }
        } catch {}
        return originalSend(payload);
      };
    });
    await mountSyntheticMemdaSession(page, sessionId, 'Memda Global Escape');
    await page.evaluate((id) => {
      const ws = window.MemdaSession.getState(id);
      ws.isGenerating = true;
      ws.messages = [
        { role: 'user', content: 'run a long coding task', timestamp: Date.now() - 1000 },
        { role: 'assistant', content: 'Working...', timestamp: Date.now() },
      ];
      window.MemdaSession.renderSession(id);
      document.querySelector(`#memda-messages-${CSS.escape(id)}`)?.focus();
    }, sessionId);

    const dialogs = [];
    page.once('dialog', async (dialog) => {
      dialogs.push(dialog.message());
      await dialog.accept();
    });
    await page.keyboard.press('Escape');

    expect(dialogs).toEqual(['Stop the current Memda run?']);
    await expect.poll(async () => page.evaluate(() => window.__memdaSent)).toEqual([
      { type: 'memda-cancel', id: sessionId },
    ]);
  });

  test('Escape confirmation can be dismissed without cancelling the Memda run', async ({ page }) => {
    const sessionId = 'memda-global-escape-dismiss-ui';
    await page.evaluate(() => {
      window.__memdaSent = [];
      const state = window._ctmState;
      const originalSend = state.ws.send.bind(state.ws);
      state.ws.send = (payload) => {
        try {
          const msg = JSON.parse(String(payload));
          if (msg.type === 'memda-cancel') {
            window.__memdaSent.push(msg);
            return;
          }
        } catch {}
        return originalSend(payload);
      };
    });
    await mountSyntheticMemdaSession(page, sessionId, 'Memda Escape Dismiss');
    await page.evaluate((id) => {
      const ws = window.MemdaSession.getState(id);
      ws.isGenerating = true;
      document.querySelector(`#memda-messages-${CSS.escape(id)}`)?.focus();
    }, sessionId);

    page.once('dialog', async (dialog) => {
      await dialog.dismiss();
    });
    await page.keyboard.press('Escape');

    await expect.poll(async () => page.evaluate(() => window.__memdaSent.length)).toBe(0);
  });

  test('focuses the prompt, accepts pasted images, opens previews, and recalls sent prompts', async ({ page }) => {
    const sessionId = 'memda-composer-ui';
    await page.evaluate((id) => {
      window.__memdaSent = [];
      const state = window._ctmState;
      const originalSend = state.ws.send.bind(state.ws);
      state.ws.send = (payload) => {
        try {
          const msg = JSON.parse(String(payload));
          if (msg.type === 'memda-message' || msg.type === 'memda-cancel') {
            window.__memdaSent.push(msg);
            return;
          }
        } catch {}
        return originalSend(payload);
      };

      const container = document.createElement('div');
      container.className = 'memda-session';
      container.id = 'memda-session-' + id;
      document.getElementById('terminal-area').appendChild(container);
      state.sessions.set(id, {
        meta: {
          label: 'Memda Composer',
          cwd: '/tmp/memda-composer',
          type: 'memda',
          agentType: 'memda',
          model_id: 'fake-composer-model',
          model_provider: 'fake',
        },
        container,
        memdaState: null,
      });
      if (Array.isArray(state.tabOrder) && !state.tabOrder.includes(id)) state.tabOrder.push(id);
      window.MemdaSession.renderSession(id);
      window.activateTab(id);
      state.activeTab = id;
      container.classList.add('active');
      container.querySelector('.memda-input')?.focus();
    }, sessionId);

    const input = page.locator(`#memda-session-${sessionId} .memda-input`);
    await expect(input).toBeFocused();

    await input.evaluate((el) => {
      const file = new File([
        Uint8Array.from([137, 80, 78, 71, 13, 10, 26, 10]),
      ], 'clipboard.png', { type: 'image/png' });
      const dt = new DataTransfer();
      dt.items.add(file);
      el.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }));
    });
    const composerThumb = page.locator(`#memda-attachments-${sessionId} .memda-attachment-thumb`);
    await expect(composerThumb).toHaveCount(1);
    await expect(page.locator(`#memda-attachments-${sessionId} .memda-attachment-token`)).toHaveText('[Image #1]');
    await expect(input).toHaveValue('[Image #1] ');
    // Measuring and clicking act on the uploaded thumb: until the upload result is
    // swapped in there is no image URL to measure or preview.
    await expect(composerThumb.locator('img')).toHaveAttribute('src', /\/api\/images\/file\//);
    const composerMetrics = await composerThumb.evaluate((el) => {
      const img = el.querySelector('img');
      const rect = el.getBoundingClientRect();
      return {
        height: rect.height,
        objectFit: img ? getComputedStyle(img).objectFit : '',
        stripClass: el.closest('.memda-attachment-strip')?.className || '',
      };
    });
    expect(composerMetrics.stripClass).toContain('composer');
    expect(composerMetrics.height).toBeLessThanOrEqual(70);
    expect(composerMetrics.objectFit).toBe('cover');
    await composerThumb.click();
    await expect(page.locator('.memda-image-viewer img')).toBeVisible();
    await page.locator('.memda-image-viewer').click({ position: { x: 5, y: 5 } });
    await expect(page.locator('.memda-image-viewer')).toHaveCount(0);
    await expect(input).toBeFocused();

    await input.fill('first prompt with screenshot');
    await input.press('Enter');
    await expect.poll(async () => page.evaluate(() => window.__memdaSent.length)).toBe(1);
    await expect.poll(async () => page.evaluate(() => window.__memdaSent[0].text)).toContain('[Image #1]');
    await expect.poll(async () => page.evaluate(() => window.__memdaSent[0].text)).not.toContain('/tmp/memda-paste-test.png');
    // Attachments travel as uploaded-file references (path/url), never as inline image bytes.
    await expect.poll(async () => page.evaluate(() => window.__memdaSent[0].attachments?.[0]?.path || '')).toBe('/tmp/memda-paste-test.png');
    expect(await page.evaluate(() => window.__memdaSent[0].attachments[0].data || '')).toBe('');
    const sentThumb = page.locator(`#memda-messages-${sessionId} .memda-msg .memda-attachment-thumb`);
    await expect(sentThumb).toHaveCount(1);
    const sentMetrics = await sentThumb.evaluate((el) => {
      const img = el.querySelector('img');
      const rect = el.getBoundingClientRect();
      return {
        height: rect.height,
        objectFit: img ? getComputedStyle(img).objectFit : '',
        stripClass: el.closest('.memda-attachment-strip')?.className || '',
        label: el.getAttribute('data-label') || '',
      };
    });
    expect(sentMetrics.stripClass).toContain('message');
    expect(sentMetrics.height).toBeGreaterThanOrEqual(140);
    expect(sentMetrics.objectFit).toBe('contain');
    expect(sentMetrics.label).toBe('[Image #1]');
    await expect(page.locator(`#memda-attachments-${sessionId} .memda-attachment-thumb`)).toHaveCount(0);

    await page.evaluate((id) => {
      window.MemdaSession.handleResponse({ id, content: 'first done', model: 'fake-composer-model' });
    }, sessionId);
    await expect(input).toBeFocused();

    await input.fill('second prompt');
    await input.press('Enter');
    await expect.poll(async () => page.evaluate(() => window.__memdaSent.length)).toBe(2);
    await page.evaluate((id) => {
      window.MemdaSession.handleResponse({ id, content: 'second done', model: 'fake-composer-model' });
    }, sessionId);
    await expect(input).toBeFocused();

    await input.press('ArrowUp');
    await expect(input).toHaveValue('second prompt');
    await expect(page.locator(`#memda-attachments-${sessionId} .memda-attachment-thumb`)).toHaveCount(0);
    await input.press('ArrowUp');
    await expect(input).toHaveValue('first prompt with screenshot [Image #1]');
    await expect(page.locator(`#memda-attachments-${sessionId} .memda-attachment-thumb`)).toHaveCount(1);
    await expect(page.locator(`#memda-attachments-${sessionId} .memda-attachment-token`)).toHaveText('[Image #1]');
    await input.press('ArrowDown');
    await expect(input).toHaveValue('second prompt');
    await expect(page.locator(`#memda-attachments-${sessionId} .memda-attachment-thumb`)).toHaveCount(0);
    await input.press('ArrowDown');
    await expect(input).toHaveValue('');
    await expect(page.locator(`#memda-attachments-${sessionId} .memda-attachment-thumb`)).toHaveCount(0);

    await input.press('ArrowUp');
    await expect(input).toHaveValue('second prompt');
    await input.press('ArrowUp');
    await expect(input).toHaveValue('first prompt with screenshot [Image #1]');
    await expect(page.locator(`#memda-attachments-${sessionId} .memda-attachment-thumb`)).toHaveCount(1);
    await input.press('Enter');
    await expect.poll(async () => page.evaluate(() => window.__memdaSent.length)).toBe(3);
    await expect.poll(async () => page.evaluate(() => window.__memdaSent[2].text)).toContain('[Image #1]');
    await expect.poll(async () => page.evaluate(() => window.__memdaSent[2].attachments?.[0]?.filename || '')).toBe('memda-paste-test.png');
    await expect.poll(async () => page.evaluate(() => window.__memdaSent[2].attachments?.[0]?.url || '')).toContain('/api/images/file/memda-paste-test.png');
  });

  test('keeps a pasted thumb pending until the upload result carries its image URL', async ({ page }) => {
    const sessionId = 'memda-composer-held-upload';
    await mountSyntheticMemdaSession(page, sessionId, 'Memda Held Upload');

    // Hold the upload between the transport's own `ready` emit and the result the
    // attachment swaps in — the window in which a thumb used to turn ready with no url.
    await page.evaluate(() => {
      const realUpload = window.CTMUploader.upload.bind(window.CTMUploader);
      window.__releaseUpload = null;
      window.CTMUploader.upload = async (input) => {
        const result = await realUpload(input);
        await new Promise((resolve) => { window.__releaseUpload = resolve; });
        return result;
      };
    });

    const input = page.locator(`#memda-session-${sessionId} .memda-input`);
    await input.evaluate((el) => {
      const file = new File([
        Uint8Array.from([137, 80, 78, 71, 13, 10, 26, 10]),
      ], 'clipboard.png', { type: 'image/png' });
      const dt = new DataTransfer();
      dt.items.add(file);
      el.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }));
    });

    const strip = page.locator(`#memda-attachments-${sessionId}`);
    await expect(strip.locator('.memda-attachment-thumb')).toHaveCount(1);
    await expect.poll(async () => page.evaluate(() => typeof window.__releaseUpload)).toBe('function');
    // Transport ready is not attachment ready: the thumb must still be the pending
    // variant, and no readied thumb may exist without an image URL.
    await expect(strip.locator('.memda-attachment-thumb--pending')).toHaveCount(1);
    await expect(strip.locator('.memda-attachment-thumb img[src=""]')).toHaveCount(0);

    await page.evaluate(() => window.__releaseUpload());
    await expect(strip.locator('.memda-attachment-thumb--pending')).toHaveCount(0);
    await expect(strip.locator('.memda-attachment-thumb img')).toHaveAttribute('src', /\/api\/images\/file\//);
    await strip.locator('.memda-attachment-thumb').click();
    await expect(page.locator('.memda-image-viewer img')).toBeVisible();
  });

  test('recalls pasted image history after real upload storage', async ({ page }) => {
    await page.unroute('**/api/images/upload**');
    await page.unroute('**/api/images/file/memda-paste-test.png**');

    const sessionId = 'memda-composer-real-image-history';
    await page.evaluate((id) => {
      window.__memdaSent = [];
      const state = window._ctmState;
      const originalSend = state.ws.send.bind(state.ws);
      state.ws.send = (payload) => {
        try {
          const msg = JSON.parse(String(payload));
          if (msg.type === 'memda-message' || msg.type === 'memda-cancel') {
            window.__memdaSent.push(msg);
            return;
          }
        } catch {}
        return originalSend(payload);
      };
    }, sessionId);
    await mountSyntheticMemdaSession(page, sessionId, 'Memda Real Image History');

    const input = page.locator(`#memda-session-${sessionId} .memda-input`);
    await input.evaluate((el, bytes) => {
      const file = new File([Uint8Array.from(bytes)], 'real-history.png', { type: 'image/png' });
      const dt = new DataTransfer();
      dt.items.add(file);
      el.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }));
    }, Array.from(TINY_PNG));

    await expect(page.locator(`#memda-attachments-${sessionId} .memda-attachment-thumb`)).toHaveCount(1);
    await expect(page.locator(`#memda-attachments-${sessionId} img`)).toHaveAttribute('src', /\/api\/images\/file\//);

    await input.fill('real upload screenshot');
    await input.press('Enter');
    await expect.poll(async () => page.evaluate(() => window.__memdaSent.length)).toBe(1);
    const firstAttachment = await page.evaluate(() => window.__memdaSent[0].attachments?.[0]);
    expect(firstAttachment.filename).toMatch(/\.png$/);
    expect(firstAttachment.url).toContain('/api/images/file/');
    expect(firstAttachment.path).toBeTruthy();
    expect(firstAttachment.data || '').toBe('');

    await page.evaluate((id) => {
      window.MemdaSession.handleResponse({ id, content: 'stored image done', model: 'fake-composer-model' });
    }, sessionId);

    await input.press('ArrowUp');
    await expect(input).toHaveValue('real upload screenshot [Image #1]');
    await expect(page.locator(`#memda-attachments-${sessionId} .memda-attachment-thumb`)).toHaveCount(1);
    await expect(page.locator(`#memda-attachments-${sessionId} img`)).toHaveAttribute('src', /\/api\/images\/file\//);

    await input.press('Enter');
    await expect.poll(async () => page.evaluate(() => window.__memdaSent.length)).toBe(2);
    const resentAttachment = await page.evaluate(() => window.__memdaSent[1].attachments?.[0]);
    expect(resentAttachment.filename).toBe(firstAttachment.filename);
    expect(resentAttachment.url).toBe(firstAttachment.url);
    expect(resentAttachment.path).toBe(firstAttachment.path);
  });

  test('recalls prompt history only from hard composer boundaries', async ({ page }) => {
    const sessionId = 'memda-composer-history-boundaries';
    await mountSyntheticMemdaSession(page, sessionId, 'Memda History Boundaries');
    await page.evaluate((id) => {
      const ws = window._ctmState.sessions.get(id)?.memdaState;
      ws.inputHistory = ['previous prompt'];
      ws.inputHistoryIdx = -1;
      ws.inputDraft = '';
    }, sessionId);

    const input = page.locator(`#memda-session-${sessionId} .memda-input`);
    await expect(input).toBeFocused();

    await input.fill('current draft');
    await input.evaluate((el) => {
      el.focus();
      el.setSelectionRange(7, 7);
    });
    await input.press('ArrowUp');
    await expect(input).toHaveValue('current draft');
    await expect.poll(async () => page.evaluate((id) => window._ctmState.sessions.get(id)?.memdaState?.inputHistoryIdx, sessionId)).toBe(-1);

    await input.evaluate((el) => {
      el.focus();
      el.setSelectionRange(0, 0);
    });
    await input.press('ArrowUp');
    await expect(input).toHaveValue('current draft');
    await expect.poll(async () => page.evaluate((id) => window._ctmState.sessions.get(id)?.memdaState?.inputHistoryIdx, sessionId)).toBe(-1);

    await input.fill('');
    await input.press('ArrowUp');
    await expect(input).toHaveValue('previous prompt');
    await expect.poll(async () => page.evaluate((id) => window._ctmState.sessions.get(id)?.memdaState?.inputHistoryIdx, sessionId)).toBe(0);

    await input.evaluate((el) => {
      el.focus();
      el.setSelectionRange(5, 5);
    });
    await input.press('ArrowDown');
    await expect(input).toHaveValue('previous prompt');
    await expect.poll(async () => page.evaluate((id) => window._ctmState.sessions.get(id)?.memdaState?.inputHistoryIdx, sessionId)).toBe(0);

    await input.evaluate((el) => {
      el.focus();
      el.setSelectionRange(el.value.length, el.value.length);
    });
    await input.press('ArrowDown');
    await expect(input).toHaveValue('');

    await input.fill('line one\nline two\nline three');
    await input.evaluate((el) => {
      const pos = el.value.indexOf('line two') + 5;
      el.focus();
      el.setSelectionRange(pos, pos);
    });
    await input.press('ArrowUp');
    await expect(input).toHaveValue('line one\nline two\nline three');
    await input.press('ArrowDown');
    await expect(input).toHaveValue('line one\nline two\nline three');
  });

  test('preserves unsent draft across rerender, model switch, arrows, and Delete at end', async ({ page }) => {
    await page.unroute('**/api/models/coding-catalog**');
    await page.route('**/api/models/coding-catalog**', async (route) => {
      await fulfillPagedCodingCatalog(route, {
          source: 'catalog',
          models: [
            {
              catalog_id: 'deepseek|deepseek-v4-pro',
              model_id: 'deepseek-v4-pro',
              display_name: 'DeepSeek V4 Pro',
              provider_type: 'deepseek',
              provider_name: 'DeepSeek',
              capabilities: ['coding'],
              coding_capable: true,
              live_available: true,
            },
            {
              catalog_id: 'anthropic|claude-sonnet-4-6',
              model_id: 'claude-sonnet-4-6',
              display_name: 'Claude Sonnet 4.6',
              provider_type: 'anthropic',
              provider_name: 'Anthropic',
              capabilities: ['coding'],
              coding_capable: true,
              live_available: true,
            },
          ],
          providers: [],
          counts: { models: 2, providers: 2, configured_routes: 2, live: 2 },
        });
    });

    const sessionId = 'memda-composer-draft-preserve';
    await mountSyntheticMemdaSession(page, sessionId, 'Memda Draft Preserve');
    await page.evaluate((id) => {
      window.MemdaSession.invalidateModelCache();
      window.__memdaModelChanges = [];
      const state = window._ctmState;
      const originalSend = state.ws.send.bind(state.ws);
      state.ws.send = (payload) => {
        try {
          const msg = JSON.parse(String(payload));
          if (msg.type === 'model-change') {
            window.__memdaModelChanges.push(msg);
            // The server's per-request verdict (Apply waits on it).
            setTimeout(() => window.MemdaSession.handleModelChangeResult({ type: 'model-change-result', id: msg.id, client_request_id: msg.client_request_id, ok: true }), 0);
            return;
          }
        } catch {}
        return originalSend(payload);
      };
      const ws = state.sessions.get(id)?.memdaState;
      ws.inputHistory = ['older prompt'];
      ws.inputHistoryIdx = -1;
    }, sessionId);

    const input = page.locator(`#memda-session-${sessionId} .memda-input`);
    await expect(input).toBeFocused();
    await page.keyboard.type('keep this draft');

    await page.evaluate((id) => window.MemdaSession.renderSession(id), sessionId);
    await expect(input).toHaveValue('keep this draft');

    await input.evaluate((el) => {
      el.focus();
      el.setSelectionRange(el.value.length, el.value.length);
    });
    await input.press('ArrowUp');
    await expect(input).toHaveValue('keep this draft');
    await input.press('ArrowDown');
    await expect(input).toHaveValue('keep this draft');

    await input.press('Delete');
    await page.evaluate((id) => window.MemdaSession.renderSession(id), sessionId);
    await expect(input).toHaveValue('keep this draft');

    await page.locator(`.memda-model-picker-btn[data-session-id="${sessionId}"]`).first().click();
    await expect(page.locator('.memda-model-popover')).toBeVisible();
    await page.locator('.memda-model-row', { hasText: 'Claude Sonnet 4.6' }).first().click();
    // A row click only edits the picker draft; Apply commits the model change.
    await page.locator('.memda-model-apply').click();
    // The picker closes (and returns focus to the composer) only after the server's ok verdict is applied.
    await expect(page.locator('.memda-model-popover')).toHaveCount(0);
    await expect(input).toHaveValue('keep this draft');
    await expect(input).toBeFocused();
    await expect.poll(async () => page.evaluate(() => window.__memdaModelChanges.length)).toBe(1);
    await expect.poll(async () => page.evaluate(() => window.__memdaModelChanges[0]?.model_id)).toBe('claude-sonnet-4-6');
  });

  test('keeps the composer editable while Memda is thinking', async ({ page }) => {
    const sessionId = 'memda-composer-draft-during-thinking';
    const queueRequests = [];
    await page.route('**/api/queues**', async (route) => {
      const req = route.request();
      if (req.method() !== 'POST' || !req.url().includes('/api/queues')) {
        await route.continue();
        return;
      }
      const body = req.postDataJSON();
      queueRequests.push(body);
      await route.fulfill({
        status: 201,
        contentType: 'application/json',
        body: JSON.stringify({
          sessionId,
          mode: 'auto',
          status: 'running',
          currentIndex: -1,
          items: [{
            id: 'queued-1',
            type: 'inline',
            title: 'next prompt while waiting',
            text: 'next prompt while waiting',
            status: 'pending',
          }],
          waitingCode: 'memda_busy',
          waitingMessage: 'Queued until Memda finishes the current turn.',
        }),
      });
    });
    await page.evaluate((id) => {
      window.__memdaSent = [];
      const state = window._ctmState;
      const originalSend = state.ws.send.bind(state.ws);
      state.ws.send = (payload) => {
        try {
          const msg = JSON.parse(String(payload));
          if (msg.type === 'memda-message' || msg.type === 'memda-cancel') {
            window.__memdaSent.push(msg);
            return;
          }
        } catch {}
        return originalSend(payload);
      };

      const container = document.createElement('div');
      container.className = 'memda-session';
      container.id = 'memda-session-' + id;
      document.getElementById('terminal-area').appendChild(container);
      state.sessions.set(id, {
        meta: {
          label: 'Memda Draft While Thinking',
          cwd: '/tmp/memda-composer',
          type: 'memda',
          agentType: 'memda',
          model_id: 'fake-composer-model',
          model_provider: 'fake',
        },
        container,
        memdaState: null,
      });
      if (Array.isArray(state.tabOrder) && !state.tabOrder.includes(id)) state.tabOrder.push(id);
      window.MemdaSession.renderSession(id);
      window.activateTab(id);
      state.activeTab = id;
      container.classList.add('active');
      container.querySelector('.memda-input')?.focus();
    }, sessionId);

    const input = page.locator(`#memda-session-${sessionId} .memda-input`);
    const attach = page.locator(`#memda-session-${sessionId} .memda-attach-btn`);
    const sendBtn = page.locator(`#memda-session-${sessionId} .memda-send-btn`);
    await expect(input).toBeFocused();

    await input.fill('first prompt');
    await input.press('Enter');
    await expect.poll(async () => page.evaluate(() => window.__memdaSent.length)).toBe(1);
    await expect(input).toBeEnabled();
    await expect(attach).toBeEnabled();
    await expect(sendBtn).toHaveAttribute('aria-label', 'Stop Memda');
    await expect(input).toBeFocused();
    await expect(input).toHaveValue('');

    await page.keyboard.type('next prompt while waiting');
    await expect(input).toHaveValue('next prompt while waiting');

    await input.press('Enter');
    await expect.poll(async () => page.evaluate(() => window.__memdaSent.length)).toBe(1);
    await expect.poll(async () => queueRequests.length).toBe(1);
    await expect.poll(async () => queueRequests[0]?.append).toBe(true);
    await expect.poll(async () => queueRequests[0]?.autoStart).toBe(true);
    expect(queueRequests[0]?.items?.[0]?.text).toBe('next prompt while waiting');
    await expect(input).toHaveValue('');
    await expect(page.locator(`#memda-queue-preview-${sessionId} .memda-queue-status`)).toBeVisible();
    await expect(page.locator(`#memda-queue-preview-${sessionId}`)).toContainText('Queued until Memda finishes the current turn.');

    await page.evaluate((id) => {
      window.MemdaSession.handleResponse({ id, content: 'first done', model: 'fake-composer-model' });
    }, sessionId);
    await expect(input).toBeEnabled();
    await expect(sendBtn).toHaveAttribute('aria-label', 'Send message');
    await expect(input).toBeFocused();
    await expect(input).toHaveValue('');

    await page.evaluate((id) => {
      window.MemdaSession.handleQueueState({
        sessionId: id,
        mode: 'auto',
        status: 'done',
        currentIndex: 0,
        items: [{
          id: 'queued-1',
          type: 'inline',
          title: 'next prompt while waiting',
          text: 'next prompt while waiting',
          status: 'sent',
        }],
      });
    }, sessionId);
    await expect(page.locator(`#memda-queue-preview-${sessionId} .memda-queue-status`)).toHaveCount(0);
    await expect(page.locator(`#memda-pending-${sessionId} .memda-msg-pending`)).toHaveCount(0);
  });

  test('preserves the exact focused composer through 100 progress and work-state events', async ({ page }) => {
    const sessionId = 'memda-composer-node-identity-storm';
    await mountSyntheticMemdaSession(page, sessionId, 'Memda Composer Identity');
    const input = page.locator(`#memda-session-${sessionId} .memda-input`);
    await input.fill('persistent composer draft');
    await input.evaluate((node) => {
      node.focus();
      node.setSelectionRange(3, 13);
      window.__memdaComposerIdentity = node;
    });

    const result = await page.evaluate((id) => {
      const before = window.__memdaComposerIdentity;
      for (let index = 0; index < 100; index += 1) {
        window.MemdaSession.handleProgress({
          id,
          event: {
            type: 'turn_state',
            state: 'working',
            label: `Working ${index}`,
            timestamp: Date.now(),
          },
        });
        window.MemdaSession.handleWorkState({
          id,
          state: {
            active: [{ id: 'turn-1', kind: 'turn', status: 'running', summary: `Step ${index}` }],
            recent: [],
            counts: { running: 1 },
          },
        });
      }
      const after = document.querySelector(`#memda-session-${id} .memda-input`);
      return {
        sameNode: before === after,
        value: after && after.value,
        selectionStart: after && after.selectionStart,
        selectionEnd: after && after.selectionEnd,
        focused: document.activeElement === after,
      };
    }, sessionId);

    expect(result).toEqual({
      sameNode: true,
      value: 'persistent composer draft',
      selectionStart: 3,
      selectionEnd: 13,
      focused: true,
    });
  });

  test('typing from the session body behaves like a focused text box', async ({ page }) => {
    const sessionId = 'memda-composer-body-typing';
    await page.evaluate((id) => {
      window.__memdaSent = [];
      const state = window._ctmState;
      const originalSend = state.ws.send.bind(state.ws);
      state.ws.send = (payload) => {
        try {
          const msg = JSON.parse(String(payload));
          if (msg.type === 'memda-message' || msg.type === 'memda-cancel') {
            window.__memdaSent.push(msg);
            return;
          }
        } catch {}
        return originalSend(payload);
      };

      const container = document.createElement('div');
      container.className = 'memda-session';
      container.id = 'memda-session-' + id;
      document.getElementById('terminal-area').appendChild(container);
      state.sessions.set(id, {
        meta: {
          label: 'Memda Body Typing',
          cwd: '/tmp/memda-composer',
          type: 'memda',
          agentType: 'memda',
          model_id: 'fake-composer-model',
          model_provider: 'fake',
        },
        container,
        memdaState: null,
      });
      if (Array.isArray(state.tabOrder) && !state.tabOrder.includes(id)) state.tabOrder.push(id);
      window.MemdaSession.renderSession(id);
      window.activateTab(id);
      state.activeTab = id;
      container.classList.add('active');
      container.querySelector('.memda-input')?.focus();
    }, sessionId);

    const root = page.locator(`#memda-session-${sessionId}`);
    const messages = root.locator('.memda-messages');
    const input = root.locator('.memda-input');
    await expect(input).toBeFocused();

    await input.evaluate((el) => el.blur());
    await messages.click({ position: { x: 40, y: 40 } });
    await page.keyboard.type('hello');
    await expect(input).toHaveValue('hello');
    await expect(input).toBeFocused();

    await input.evaluate((el) => el.blur());
    await messages.click({ position: { x: 40, y: 40 } });
    await page.keyboard.press('Backspace');
    await expect(input).toHaveValue('hell');

    await input.evaluate((el) => el.blur());
    await messages.click({ position: { x: 40, y: 40 } });
    await page.keyboard.press('Shift+Enter');
    await expect(input).toHaveValue('hell\n');

    await messages.evaluate((el) => {
      const dt = new DataTransfer();
      dt.setData('text/plain', 'pasted text');
      el.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }));
    });
    await expect(input).toHaveValue('hell\npasted text');

    await input.evaluate((el) => el.blur());
    await messages.click({ position: { x: 40, y: 40 } });
    await page.keyboard.press('Enter');
    await expect.poll(async () => page.evaluate(() => window.__memdaSent.length)).toBe(1);
    await expect.poll(async () => page.evaluate(() => window.__memdaSent[0].text)).toBe('hell\npasted text');
    await expect(input).toHaveValue('');
  });

  test('accepts macOS Ctrl+V clipboard image shortcut', async ({ page }) => {
    const sessionId = 'memda-composer-ctrl-v-image';
    await page.addInitScript(() => {
      try { Object.defineProperty(navigator, 'userAgentData', { configurable: true, get: () => ({ platform: 'macOS' }) }); } catch (_) { /* expected: a host without the UA-CH getter still resolves through platform */ }
      Object.defineProperty(navigator, 'platform', { configurable: true, value: 'MacIntel' });
    });
    await openCTM(page); // reload under the pinned mac client: clientOs() memoises per env and reads userAgentData.platform first
    await page.evaluate((id) => {
      const state = window._ctmState;
      const container = document.createElement('div');
      container.className = 'memda-session';
      container.id = 'memda-session-' + id;
      document.getElementById('terminal-area').appendChild(container);
      state.sessions.set(id, {
        meta: {
          label: 'Memda Composer',
          cwd: '/tmp/memda-composer',
          type: 'memda',
          agentType: 'memda',
          model_id: 'fake-composer-model',
          model_provider: 'fake',
        },
        container,
        memdaState: null,
      });
      if (Array.isArray(state.tabOrder) && !state.tabOrder.includes(id)) state.tabOrder.push(id);
      window.MemdaSession.renderSession(id);
      window.activateTab(id);
      state.activeTab = id;
      container.classList.add('active');
      container.querySelector('.memda-input')?.focus();

      const imageBytes = Uint8Array.from([137, 80, 78, 71, 13, 10, 26, 10]);
      Object.defineProperty(navigator, 'clipboard', {
        configurable: true,
        value: {
          read: async () => [{
            types: ['image/png'],
            getType: async (type) => new Blob([imageBytes], { type }),
          }],
          readText: async () => '',
        },
      });
    }, sessionId);

    const input = page.locator(`#memda-session-${sessionId} .memda-input`);
    await expect(input).toBeFocused();
    await input.press('Control+V');

    const composerThumb = page.locator(`#memda-attachments-${sessionId} .memda-attachment-thumb`);
    await expect(composerThumb).toHaveCount(1);
    await expect(page.locator(`#memda-attachments-${sessionId} .memda-attachment-token`)).toHaveText('[Image #1]');
    await expect(input).toHaveValue('[Image #1] ');
  });

  test('auto-grows multiline drafts and offers markdown editing controls', async ({ page }) => {
    const sessionId = 'memda-composer-grow-markdown';
    await page.evaluate(() => localStorage.setItem('ctm.memda.composerHeightPx', '44'));
    await mountSyntheticMemdaSession(page, sessionId, 'Memda Markdown Composer');

    const root = page.locator(`#memda-session-${sessionId}`);
    const input = root.locator('.memda-input');
    await expect(input).toBeFocused();

    const initialHeight = await input.evaluate((el) => el.getBoundingClientRect().height);
    const longPrompt = [
      '$demo-skill sketch the landing page',
      'It is the Lantern Demo site.',
      'We use it to show product highlights.',
      'It helps visitors understand the demo.',
      'Please make the design excellent and accessible.',
    ].join('\n');
    await input.fill(longPrompt);

    await expect.poll(async () => input.evaluate((el) => el.getBoundingClientRect().height)).toBeGreaterThan(initialHeight + 30);
    await expect.poll(async () => input.evaluate((el) => Math.ceil(el.clientHeight - el.scrollHeight))).toBeGreaterThanOrEqual(-2);

    await input.fill('format this\nsecond line');
    await input.evaluate((el) => {
      el.focus();
      el.setSelectionRange(0, 6);
    });
    await root.locator('.memda-md-btn[data-md-action="bold"]').click();
    await expect(input).toHaveValue('**format** this\nsecond line');

    await input.evaluate((el) => {
      const start = el.value.indexOf('second');
      el.focus();
      el.setSelectionRange(start, el.value.length);
    });
    await root.locator('.memda-md-btn[data-md-action="bullet"]').click();
    await expect(input).toHaveValue('**format** this\n- second line');

    await root.locator('.memda-md-btn[data-md-action="preview"]').click();
    await expect(root.locator('.memda-md-preview')).toBeVisible();
    await expect(root.locator('.memda-md-preview strong')).toHaveText('format');
    await expect(input).toBeFocused();
  });

  test('resizes the composer from the divider and persists the preferred height', async ({ page }) => {
    await page.evaluate(() => localStorage.removeItem('ctm.memda.composerHeightPx'));
    const sessionId = 'memda-composer-resize-divider';
    await mountSyntheticMemdaSession(page, sessionId, 'Memda Resizable Composer');

    const root = page.locator(`#memda-session-${sessionId}`);
    const input = root.locator('.memda-input');
    const handle = root.locator('.memda-composer-resize');
    await expect(handle).toHaveAttribute('role', 'separator');
    await expect(handle).toHaveAttribute('aria-orientation', 'horizontal');
    await expect(handle).toHaveAttribute('aria-controls', `memda-input-${sessionId}`);

    const initialHeight = await input.evaluate((el) => el.getBoundingClientRect().height);
    const handleBox = await handle.boundingBox();
    expect(handleBox).toBeTruthy();
    await page.mouse.move(handleBox.x + handleBox.width / 2, handleBox.y + handleBox.height / 2);
    await page.mouse.down();
    await page.mouse.move(handleBox.x + handleBox.width / 2, handleBox.y - 120);
    await page.mouse.up();

    await expect.poll(async () => input.evaluate((el) => el.getBoundingClientRect().height)).toBeGreaterThan(initialHeight + 80);
    const draggedHeight = await input.evaluate((el) => el.getBoundingClientRect().height);
    await expect.poll(async () => page.evaluate(() => Number(localStorage.getItem('ctm.memda.composerHeightPx') || 0))).toBeGreaterThan(initialHeight + 80);
    await expect.poll(async () => handle.evaluate((el) => Number(el.getAttribute('aria-valuenow') || 0))).toBeGreaterThan(initialHeight + 80);

    const persistedSessionId = 'memda-composer-resize-persisted';
    await mountSyntheticMemdaSession(page, persistedSessionId, 'Memda Persisted Composer');
    const persistedRoot = page.locator(`#memda-session-${persistedSessionId}`);
    const persistedInput = persistedRoot.locator('.memda-input');
    const persistedHandle = persistedRoot.locator('.memda-composer-resize');
    await expect.poll(async () => persistedInput.evaluate((el) => el.getBoundingClientRect().height)).toBeGreaterThan(initialHeight + 80);

    await persistedHandle.press('ArrowDown');
    await expect.poll(async () => persistedInput.evaluate((el) => el.getBoundingClientRect().height)).toBeLessThan(draggedHeight);

    await persistedHandle.press('Enter');
    await expect.poll(async () => persistedInput.evaluate((el) => el.getBoundingClientRect().height)).toBeLessThanOrEqual(initialHeight + 4);
    await expect.poll(async () => page.evaluate(() => localStorage.getItem('ctm.memda.composerHeightPx'))).toBe(null);
  });

  test('removes trailing markdown separator rails from a sent prompt while thinking', async ({ page }) => {
    const sessionId = 'memda-real-trailing-separator-rails';
    await mountSyntheticMemdaSession(page, sessionId, 'Memda Real Separator Rails');

    await page.evaluate(() => {
      window.__memdaSent = [];
      const state = window._ctmState;
      const originalSend = state.ws.send.bind(state.ws);
      state.ws.send = (payload) => {
        try {
          const msg = JSON.parse(String(payload));
          if (msg.type === 'memda-message' || msg.type === 'memda-cancel') {
            window.__memdaSent.push(msg);
            return;
          }
        } catch {}
        return originalSend(payload);
      };
    });

    const prompt = [
      '$demo-skill improve the layout. Use $ux-designer to keep it consistent',
      '',
      '1. save the draft as a markdown file under docs.',
      '2. build the demo locally first so I can preview it.',
      '3. use the Lantern Demo site for the preview',
      '4. go ahead and outline the sections. we can refine it later',
      '',
      '---',
      '---',
      '---',
      '---',
      '---',
      '---',
    ].join('\n');

    const root = page.locator(`#memda-session-${sessionId}`);
    const input = root.locator('.memda-input');
    await input.fill(prompt);
    await input.press('Enter');
    await expect.poll(async () => page.evaluate(() => window.__memdaSent.length)).toBe(1);

    await page.evaluate((id) => {
      window.MemdaSession.handleProgress({ id, event: { type: 'thinking' } });
    }, sessionId);

    const userBody = root.locator('.memda-msg[data-memda-role="user"] .memda-msg-body');
    await expect(userBody).toContainText('go ahead and outline the sections');
    await expect(root.locator('.memda-live-activity')).toBeVisible();
    await expect(userBody.locator('hr')).toHaveCount(0);
  });

  test('cleans up raw markdown separator rails while thinking', async ({ page }) => {
    const sessionId = 'memda-markdown-separator-rails';
    await mountSyntheticMemdaSession(page, sessionId, 'Memda Separator Rails');

    await page.evaluate((id) => {
      window.MemdaSession.handleResponse({
        id,
        content: '---\n---\n---\n---',
        model: 'fake-composer-model',
      });
      window.MemdaSession.handleProgress({ id, event: { type: 'thinking' } });
    }, sessionId);

    const root = page.locator(`#memda-session-${sessionId}`);
    await expect(root.locator('.memda-live-activity')).toBeVisible();
    await expect(root.locator('.memda-msg-body hr')).toHaveCount(0);

    await page.evaluate((id) => {
      const messages = document.getElementById('memda-messages-' + id);
      messages.innerHTML = '';
      window.MemdaSession.handleResponse({
        id,
        content: 'Before\n\n---\n---\n---\n\nAfter',
        model: 'fake-composer-model',
      });
    }, sessionId);

    await expect(root.locator('.memda-msg-body hr')).toHaveCount(0);
    const assistantBody = root.locator('.memda-turn-answer .memda-msg-body').last();
    await expect(assistantBody).toContainText('Before');
    await expect(assistantBody).toContainText('After');
  });

  test('removes redundant section separators before markdown headings', async ({ page }) => {
    const sessionId = 'memda-heading-separator-rails';
    await mountSyntheticMemdaSession(page, sessionId, 'Memda Heading Separator Rails');

    await page.evaluate((id) => {
      window.MemdaSession.handleResponse({
        id,
        content: [
          'Audit complete.',
          '',
          '---',
          '',
          '# Lantern Demo site — UX Audit',
          '',
          'The heading already marks the section change.',
          '',
          '---',
          '',
          '## Critical Issues',
          '',
          'Fix the largest problems first.',
          '',
          'Before',
          '',
          '---',
          '',
          'After',
        ].join('\n'),
        model: 'fake-composer-model',
      });
    }, sessionId);

    const body = page.locator(`#memda-session-${sessionId} .memda-turn-answer .memda-msg-body`).last();
    await expect(body.locator('h1')).toContainText('Lantern Demo site');
    await expect(body.locator('h2')).toContainText('Critical Issues');
    await expect(body.locator('hr')).toHaveCount(0);
    await expect(body).toContainText('Before');
    await expect(body).toContainText('After');
  });

  test('strips raw DSML tool-control markup from rendered assistant text', async ({ page }) => {
    const sessionId = 'memda-raw-dsml-rendering';
    await mountSyntheticMemdaSession(page, sessionId, 'Memda Raw DSML Rendering');

    await page.evaluate((id) => {
      window.MemdaSession.handleResponse({
        id,
        content: [
          'Design doc saved. Now let me inventory all images.',
          '',
          '< | | DSML | | tool_calls>',
          '< | | DSML | | invoke name="run_shell">',
          "< | | DSML | | parameter name=\"command\" string=\"true\">python3 << 'PYEOF'",
          '# Inventory all demo assets, categorize for the gallery',
          'print("ok")',
          'PYEOF</ | | DSML | | parameter>',
          '</ | | DSML | | invoke>',
          '</ | | DSML | | tool_calls>',
        ].join('\n'),
        model: 'fake-composer-model',
        toolCalls: [{ name: 'run_shell', status: 'done', summary: 'Completed shell' }],
      });
    }, sessionId);

    const body = page.locator(`#memda-session-${sessionId} .memda-turn-answer .memda-msg-body`).last();
    await expect(body).toContainText('Design doc saved');
    await expect(body).not.toContainText('DSML');
    await expect(body).not.toContainText('invoke name');
    await expect(body).not.toContainText('Inventory all demo assets');
    await expect(body.locator('h1')).toHaveCount(0);

    await page.evaluate((id) => {
      const messages = document.getElementById('memda-messages-' + id);
      messages.innerHTML = '';
      window.MemdaSession.handleResponse({
        id,
        content: 'Canonical marker first.\n\n<｜DSML｜tool_calls>\n<｜DSML｜invoke name="run_shell">\n<｜DSML｜parameter name="command" string="true">echo ok</｜DSML｜parameter>\n</｜DSML｜invoke>\n</｜DSML｜tool_calls>',
        model: 'fake-composer-model',
      });
    }, sessionId);

    await expect(body).toContainText('Canonical marker first');
    await expect(body).not.toContainText('DSML');
    await expect(body).not.toContainText('echo ok');
  });

  test('refreshes active Memda chat when a phone transcript append arrives', async ({ page }) => {
    const sessionId = 'memda-phone-live-refresh';
    await page.evaluate((id) => {
      window.__memdaHistoryRequests = [];
      const state = window._ctmState;
      const originalSend = state.ws.send.bind(state.ws);
      state.ws.send = (payload) => {
        try {
          const msg = JSON.parse(String(payload));
          if ((msg.type === 'memda-history-request' || msg.type === 'attach') && msg.id === id) {
            window.__memdaHistoryRequests.push(msg);
            return;
          }
        } catch {}
        return originalSend(payload);
      };

      const container = document.createElement('div');
      container.className = 'memda-session';
      container.id = 'memda-session-' + id;
      document.getElementById('terminal-area').appendChild(container);
      state.sessions.set(id, {
        meta: {
          label: 'Memda Phone Refresh',
          cwd: '/tmp/memda-phone-refresh',
          type: 'memda',
          agentType: 'memda',
          model_id: 'fake-composer-model',
          model_provider: 'fake',
        },
        container,
        memdaState: null,
        _memdaHistoryRequested: true,
      });
      if (Array.isArray(state.tabOrder) && !state.tabOrder.includes(id)) state.tabOrder.push(id);
      window.MemdaSession.renderSession(id);
      window.activateTab(id);
      state.activeTab = id;
      container.classList.add('active');
      container.querySelector('.memda-input')?.focus();
      window.__deliverPhoneHistory = (payload) => {
        const ws = state.sessions.get(id)?.memdaState;
        const controller = ws?.historyOperationController;
        const requestId = controller?.diagnostics().activeRequestByLane.history;
        const operation = controller?.operation(requestId);
        if (!operation || operation.status !== 'pending') {
          throw new Error('missing pending history operation');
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
      window.__memdaHistoryRequests = [];
      window.__deliverPhoneHistory({
        messages: [
          { role: 'user', content: 'Older prompt', uuid: 'phone-prompt-1', historyRowUuid: 'phone-prompt-1', timestamp: '2026-05-16T19:00:00Z' },
          { role: 'assistant', content: 'Older answer', uuid: 'phone-answer-1', historyRowUuid: 'phone-answer-1', timestamp: '2026-05-16T19:00:01Z' },
        ],
      });
    }, sessionId);

    const input = page.locator(`#memda-session-${sessionId} .memda-input`);
    await input.fill('desktop draft while phone replies');

    await page.evaluate((id) => {
      window.MemdaSession.handleTranscriptAppend({
        type: 'memda-transcript-append',
        id,
        recordType: 'user',
        timestamp: '2026-05-16T20:10:15.000Z',
      });
    }, sessionId);

    await expect.poll(() => page.evaluate(() => window.__memdaHistoryRequests.length), {
      message: 'phone-origin transcript append should request/replay active Memda history',
    }).toBe(1);
    await expect.poll(() => page.evaluate(() => window.__memdaHistoryRequests[0]?.type)).toBe('memda-history-request');
    await expect.poll(() => page.evaluate(() => window.__memdaHistoryRequests[0]?.reason)).toBe('memda-transcript-append:user');

    await page.evaluate((id) => {
      window.__deliverPhoneHistory({
        messages: [
          { role: 'user', content: 'Older prompt', uuid: 'phone-prompt-1', historyRowUuid: 'phone-prompt-1', timestamp: '2026-05-16T19:00:00Z' },
          { role: 'assistant', content: 'Older answer', uuid: 'phone-answer-1', historyRowUuid: 'phone-answer-1', timestamp: '2026-05-16T19:00:01Z' },
          { role: 'user', content: 'Example prompt two', uuid: 'phone-prompt-2', historyRowUuid: 'phone-prompt-2', timestamp: '2026-05-16T20:10:15.000Z' },
          { role: 'assistant', content: 'Example reply two', uuid: 'phone-answer-2', historyRowUuid: 'phone-answer-2', timestamp: '2026-05-16T20:10:19.000Z', model: 'deepseek-v4-pro' },
        ],
      });
    }, sessionId);

    await expect(page.locator(`#memda-messages-${sessionId}`)).toContainText('Example prompt two');
    await expect(page.locator(`#memda-messages-${sessionId}`)).toContainText('Example reply two');
    await expect(input).toHaveValue('desktop draft while phone replies');

    await page.evaluate((id) => {
      window.__memdaHistoryRequests = [];
      window.MemdaSession.handleUser({ id, content: 'Already delivered live', timestamp: Date.now() });
      window.MemdaSession.handleTranscriptAppend({
        type: 'memda-transcript-append',
        id,
        recordType: 'user',
        timestamp: new Date().toISOString(),
      });
    }, sessionId);
    // Structural proof of "no replayed history was requested": the only branch that can
    // issue a memda-history-request arms the debounce timer in scheduleTranscriptAttach
    // (public/js/memda-session.js:14171), while the live-delivered early return
    // (recentlyDeliveredLiveRole, public/js/memda-session.js:18700) never reaches it.
    // Assert the timer is unarmed — the causal barrier for the verdict — instead of
    // sleeping out the debounce window.
    await expect.poll(() => page.evaluate((id) => window.MemdaSession.getState(id)?._transcriptAttachTimer == null, sessionId)).toBe(true);
    await expect.poll(() => page.evaluate(() => window.__memdaHistoryRequests.length)).toBe(0);
  });

  test('rehydrates a durable pending prompt and keeps recovery actions on its bubble', async ({ page }) => {
    const sessionId = 'memda-durable-outbox-ui';
    const clientMessageId = 'umsg-browser-reload';
    const outboxLogicalKey = 'promptOutbox.' + sessionId;
    const unscopedOutboxKey = 'ctm.' + outboxLogicalKey;

    await waitForVerifiedRoot(page);
    await page.evaluate(({ id, messageId, logicalKey }) => {
      const access = window.CTMRootPrivateAccess;
      const lease = access.capture();
      if (!lease || access.isCurrent(lease) !== true) throw new Error('no current Root lease for promptOutbox cleanup');
      // Cleanup goes through the scoped adapter too: the scoped key is the only
      // physical key the active outbox writes.
      access.storageFor(lease).removeItem(logicalKey);
      window.CTMPromptOutbox.append(id, 'keep this prompt through reload', [], {
        clientMessageId: messageId,
      });
    }, { id: sessionId, messageId: clientMessageId, logicalKey: outboxLogicalKey });
    await mountSyntheticMemdaSession(page, sessionId, 'Memda Durable Outbox');

    let bubble = page.locator(`#memda-messages-${sessionId} [data-memda-message-index="0"]`);
    await expect(bubble).toContainText('keep this prompt through reload');
    await expect(bubble.locator('.memda-outbox-state')).toHaveText('Pending');

    await page.reload();
    await waitForVerifiedRoot(page);
    await mountSyntheticMemdaSession(page, sessionId, 'Memda Durable Outbox');
    bubble = page.locator(`#memda-messages-${sessionId} [data-memda-message-index="0"]`);
    await expect(bubble).toContainText('keep this prompt through reload');
    await expect(bubble.locator('.memda-outbox-state')).toHaveText('Pending');

    // An unanswered send is 'unconfirmed' (history check, no recovery actions); only a
    // non-retryable failure is a final 'Not sent' whose recovery actions appear.
    await page.evaluate(({ id, messageId }) => {
      window.CTMPromptOutbox.markUnconfirmed(id, messageId, 'ack_deadline');
    }, { id: sessionId, messageId: clientMessageId });
    await expect(bubble.locator('.memda-outbox-state')).toHaveText('Unconfirmed — checking history');
    await expect(bubble.getByRole('button', { name: 'Retry' })).toHaveCount(0);
    await page.evaluate(({ id, messageId }) => {
      window.CTMPromptOutbox.fail(id, messageId, 'owner_mismatch', false);
      window.CTMPromptOutbox.reconcile(id, new Set());
    }, { id: sessionId, messageId: clientMessageId });
    await expect(bubble.locator('.memda-outbox-state')).toHaveText('Not sent: owner_mismatch');
    await expect(bubble.getByRole('button', { name: 'Retry' })).toBeVisible();
    await expect(bubble.getByRole('button', { name: 'Restore' })).toBeVisible();
    await expect(page.locator(`#memda-session-${sessionId} .memda-input`)).toHaveValue('keep this prompt through reload');

    // Ack no longer deletes the entry outright — the server keeps no prompt
    // text, so the WS echo is the only remaining durable copy of it. The entry becomes
    // an 'acked-pending-echo' ghost: still rendered as a normal sent bubble (no
    // pending/failed badge), still in scoped storage, until the durable echo's identity
    // is proven present in the rendered store.
    const ackAccepted = await page.evaluate(({ id, messageId }) => {
      return window.CTMPromptOutbox.ack(id, messageId, {
        status: 'sent',
        signal: 'durable_row',
        reason: 'durable_user_message_appended',
      });
    }, { id: sessionId, messageId: clientMessageId });
    expect(ackAccepted).toBe(true);
    await expect(bubble.locator('.memda-outbox-state')).toHaveCount(0);
    await expect(bubble).toContainText('keep this prompt through reload');
    const ghostRows = await readScopedPromptOutbox(page, sessionId);
    expect(Array.isArray(ghostRows)).toBe(true);
    expect(ghostRows).toHaveLength(1);
    expect(ghostRows[0].clientMessageId).toBe(clientMessageId);
    expect(ghostRows[0].state).toBe('acked-pending-echo');
    // The obsolete unscoped key is never written by the scoped outbox.
    expect(await page.evaluate((key) => window.localStorage.getItem(key), unscopedOutboxKey)).toBeNull();

    // The durable echo lands (handleUser's normal path) — same identity as the ghost, and
    // it triggers reconcileOutboxAgainstHistory internally, which retires the ghost/entry
    // now that the echo's identity is present in the rendered store, and the
    // upsert-by-uuid path collapses the ghost and echo into one bubble, never two.
    await page.evaluate(({ id, messageId }) => {
      window.MemdaSession.handleUser({
        id, content: 'keep this prompt through reload', messageUuid: messageId, timestamp: Date.now(),
      });
    }, { id: sessionId, messageId: clientMessageId });
    await expect.poll(() => readScopedPromptOutbox(page, sessionId)).toBeNull();
    expect(await page.evaluate((key) => window.localStorage.getItem(key), unscopedOutboxKey)).toBeNull();
    await expect(page.locator(`#memda-messages-${sessionId} [data-memda-message-index]`))
      .toHaveCount(1);
    bubble = page.locator(`#memda-messages-${sessionId} [data-memda-message-index="0"]`);
    await expect(bubble).toContainText('keep this prompt through reload');
  });

  test('a deferred Memda activation focus never steals focus from a field the user focused afterwards', async ({ page }) => {
    const sessionId = 'memda-deferred-focus-yields';
    // Both deferred focuses belong to the PAGE's clock: the activation composer focus is a
    // requestAnimationFrame (public/index.html:17509 via public/js/core/frame-slot.js) and the
    // queue panel's inline-input focus is a 50 ms one-shot (public/index.html:37200). Run the page
    // on Playwright's mock clock, freeze it, then advance past both — the panel timer fires because
    // its own delay elapsed, not because a sleep was long enough, and no unrelated timer can
    // interleave while the focus verdict is taken.
    await page.clock.install();
    await page.clock.pauseAt(Date.now() + 1000);
    let scheduled;
    let result;
    try {
      scheduled = await page.evaluate((id) => {
        const state = window._ctmState;
        const container = document.createElement('div');
        container.className = 'memda-session';
        container.id = 'memda-session-' + id;
        document.getElementById('terminal-area').appendChild(container);
        state.sessions.set(id, {
          meta: { label: 'Memda Deferred Focus', cwd: '/tmp/memda-composer', type: 'memda', agentType: 'memda', model_id: 'fake-composer-model', model_provider: 'fake' },
          container,
          memdaState: null,
        });
        if (Array.isArray(state.tabOrder) && !state.tabOrder.includes(id)) state.tabOrder.push(id);
        window.MemdaSession.renderSession(id);
        // activateTab schedules the deferred composer focus (requestAnimationFrame).
        window.activateTab(id);
        state.activeTab = id;
        container.classList.add('active');
        // Opening the queue panel schedules its own deferred inline-input focus (50 ms timer).
        if (!state.queuePanelOpen) window.toggleQueuePanel();
        // The user then focuses another editable field, after both deferred focuses were scheduled.
        const mine = document.createElement('input');
        mine.id = 'user-chosen-field';
        mine.type = 'text';
        document.body.appendChild(mine);
        mine.focus();
        const s = state.sessions.get(id);
        // Positive control: the activation focus frame is really pending (frame-slot.js:21 parks the
        // rAF id on the session), so the advance below exercises the deferred focus rather than a
        // scenario that never scheduled one.
        return { focusRafPending: !!s._memdaFocusRaf };
      }, sessionId);
      // Fire the activation frame and then the panel's 50 ms one-shot.
      await page.clock.runFor(120);
      result = await page.evaluate((id) => {
        const active = document.activeElement;
        const s = window._ctmState.sessions.get(id);
        return {
          activeId: active && (active.id || active.className || active.tagName),
          mineFocused: active === document.getElementById('user-chosen-field'),
          focusRafSettled: !s._memdaFocusRaf,
        };
      }, sessionId);
    } finally {
      await page.clock.resume().catch(() => { /* page already gone: nothing left to release */ });
    }
    expect(scheduled.focusRafPending).toBe(true); // the deferred activation focus was scheduled...
    expect(result.focusRafSettled).toBe(true);    // ...and ran; neither deferred focus stole the field
    expect(result).toEqual({ activeId: 'user-chosen-field', mineFocused: true, focusRafSettled: true });
  });
});
