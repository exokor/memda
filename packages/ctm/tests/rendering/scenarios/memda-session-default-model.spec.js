// @ts-check

const { test, expect } = require('@playwright/test');
const { fulfillPagedCodingCatalog } = require('../helpers/paged-registry');
const { openCTM, installRenderIsolation } = require('../helpers/terminal-helpers');
const { TIER_FILE_TIMEOUT_MS } = require('../../../../../tools/lib-test-env.js');
installRenderIsolation(test);

test.describe('Memda session default model', () => {
  // A test that creates a real Memda session must not leave it in the shared server's session
  // list: later specs in the same run would render it next to their synthetic sessions.
  test.afterEach(async ({ page }) => {
    await page.evaluate(() => {
      for (const id of window.__createdMemdaIds || []) {
        window._ctmState.ws.send(JSON.stringify({ type: 'kill', id }));
      }
    }).catch(() => { /* expected: the page is already gone when the test body failed early */ });
  });

  test('restored native Memda sessions render with Memda identity before activation', async ({ page }) => {
    await openCTM(page);

    const result = await page.evaluate(async () => {
      const id = 'deferred-native-memda-sidebar-ui';
      const state = window._ctmState;
      await window.onSessionsList({
        restoring: false,
        sessions: [{
          id,
          type: 'memda',
          session_type: 'memda',
          runtime_type: 'memda',
          label: 'Memda - Skills',
          title: 'Memda - Skills',
          cwd: '/tmp/native-memda-sidebar',
          liveStatus: 'idle',
          restoreDeferred: true,
          nativeMemdaSession: true,
          native_memda_session: true,
          chatSessionId: 'memda-' + id,
        }],
      });
      window.renderSessionList(true);
      const item = document.querySelector(`.session-item[data-session-id="${id}"]`);
      const session = state.sessions.get(id);
      return {
        dataAgent: item?.getAttribute('data-agent') || '',
        icon: !!item?.querySelector('.provider-icon-memda'),
        hasShellIcon: !!item?.querySelector('.provider-icon-shell'),
        metaType: session?.meta?.type || '',
        containerId: session?.container?.id || '',
        hasTerm: !!session?.term,
      };
    });

    expect(result.dataAgent).toBe('memda');
    expect(result.icon).toBe(true);
    expect(result.hasShellIcon).toBe(false);
    expect(result.metaType).toBe('memda');
    expect(result.containerId).toBe('memda-session-deferred-native-memda-sidebar-ui');
    expect(result.hasTerm).toBe(false);
  });

  test('native Memda model picker shows session token summary', async ({ page }) => {
    await openCTM(page);

    const id = 'native-memda-token-badge-ui';
    await page.evaluate(async (sessionId) => {
      const state = window._ctmState;
      const container = document.createElement('div');
      container.className = 'memda-session';
      container.id = 'memda-session-' + sessionId;
      document.getElementById('terminal-area').appendChild(container);
      state.sessions.set(sessionId, {
        _id: sessionId,
        meta: {
          id: sessionId,
          type: 'memda',
          agentType: 'memda',
          label: 'Memda Tokens',
          cwd: '/tmp/memda-token-badge',
          model_id: 'claude-opus-4-8',
          model_provider: 'anthropic',
          tokens: {
            total: 850000,
            cumulativeTotal: 850000,
            totalLabel: '850k',
            label: '98k',
            contextLabel: '98k',
            ctx: 98000,
            window: 100000,
            ctxPct: 98,
            exact: true,
            source: 'memda-ledger',
            routes: [{ route_label: 'anthropic / claude-opus-4-8', calls: 2, total_tokens: 12340 }],
          },
        },
        container,
        memdaState: null,
      });
      window.MemdaSession.renderSession(sessionId);
      if (Array.isArray(state.tabOrder) && !state.tabOrder.includes(sessionId)) state.tabOrder.push(sessionId);
      window.activateTab(sessionId);
      await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    }, id);

    const button = page.locator(`.memda-model-picker-btn[data-session-id="${id}"]`).first();
    await expect(button.locator('.memda-model-picker-label')).toContainText(/opus/i);
    await expect(button.locator('.memda-model-picker-token .model-token-badge')).toContainText('98k · 98%');
    await expect(button.locator('.memda-model-picker-token .model-token-badge')).toHaveClass(/ctx-full/);
    await expect(button).toHaveAttribute('title', /^Claude ·/);
    await expect(button).toHaveAttribute('title', /memda-ledger/);
  });

  test('live Memda usage replaces a stale ledger badge with current context and window percent', async ({ page }) => {
    await openCTM(page);

    const id = 'native-memda-live-token-badge-ui';
    await page.evaluate(async (sessionId) => {
      const state = window._ctmState;
      const container = document.createElement('div');
      container.className = 'memda-session';
      container.id = 'memda-session-' + sessionId;
      document.getElementById('terminal-area').appendChild(container);
      state.sessions.set(sessionId, {
        _id: sessionId,
        meta: {
          id: sessionId,
          type: 'memda',
          agentType: 'memda',
          label: 'Memda Live Tokens',
          cwd: '/tmp/memda-live-token-badge',
          model_id: 'claude-opus-4-8',
          model_provider: 'anthropic',
          tokens: {
            total: 111104,
            cumulativeTotal: 111104,
            label: '111k',
            contextLabel: '111k',
            ctx: 111104,
            window: 0,
            ctxPct: null,
            exact: true,
            source: 'memda-ledger',
          },
        },
        container,
        memdaState: null,
      });
      window.MemdaSession.renderSession(sessionId);
      if (!state.tabOrder.includes(sessionId)) state.tabOrder.push(sessionId);
      window.activateTab(sessionId);
      window.applyMemdaLiveUsage(sessionId, {
        contextTokens: 113100,
        contextMax: 200000,
        contextPct: 57,
        capacityVerified: true,
        windowSource: 'runtime-model-metadata',
        cumulativeTokens: 6500000,
        costUsd: 7.57,
      });
      await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    }, id);

    const button = page.locator(`.memda-model-picker-btn[data-session-id="${id}"]`).first();
    const badge = button.locator('.memda-model-picker-token .model-token-badge');
    await expect(badge).toContainText('113k · 57%');
    await expect(badge).not.toContainText('111k');
    await expect(button).toHaveAttribute('title', /Context: 113,100 tokens/);
    await expect(button).toHaveAttribute('title', /57% of 200k ctx/);
    await expect(button).toHaveAttribute('title', /Lifetime: 6,500,000 tokens/);
    await expect(button).toHaveAttribute('title', /Source: memda-live/);
  });

  test('Memda live token badge suppresses percentage without verified model capacity', async ({ page }) => {
    await openCTM(page);
    const id = 'memda-unknown-capacity-token-badge';
    await page.evaluate(async (sessionId) => {
      const state = window._ctmState;
      const container = document.createElement('div');
      container.className = 'memda-session';
      container.id = 'memda-session-' + sessionId;
      document.getElementById('terminal-area').appendChild(container);
      state.sessions.set(sessionId, { _id: sessionId, meta: { id: sessionId, type: 'memda', model_id: 'claude-opus-4-8' }, container });
      window.MemdaSession.renderSession(sessionId);
      if (!state.tabOrder.includes(sessionId)) state.tabOrder.push(sessionId);
      window.activateTab(sessionId);
      window.applyMemdaLiveUsage(sessionId, {
        contextTokens: 113100,
        contextMax: 200000,
        contextPct: 57,
        capacityVerified: false,
        windowSource: 'unknown',
        cumulativeTokens: 113100,
      });
      await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    }, id);
    const button = page.locator(`.memda-model-picker-btn[data-session-id="${id}"]`).first();
    await expect(button.locator('.model-token-badge')).toContainText('113k');
    await expect(button.locator('.model-token-badge')).not.toContainText('%');
    await expect(button).toHaveAttribute('title', /Context: 113,100 tokens/);
    await expect(button).not.toHaveAttribute('title', /57%/);
  });

  test('expanded runtime drawer explains quiet work without changing the compact bar', async ({ page }) => {
    await openCTM(page);
    const id = 'native-memda-quiet-runtime-ui';
    await page.evaluate(async (sessionId) => {
      const state = window._ctmState;
      const container = document.createElement('div');
      container.className = 'memda-session';
      container.id = 'memda-session-' + sessionId;
      document.getElementById('terminal-area').appendChild(container);
      state.sessions.set(sessionId, {
        _id: sessionId,
        meta: {
          id: sessionId,
          type: 'memda',
          agentType: 'memda',
          label: 'Memda Quiet Runtime',
          cwd: '/tmp/memda-quiet-runtime',
          model_id: 'claude-opus-4-8',
          model_provider: 'anthropic',
        },
        container,
        memdaState: null,
      });
      window.MemdaSession.renderSession(sessionId);
      if (!state.tabOrder.includes(sessionId)) state.tabOrder.push(sessionId);
      window.activateTab(sessionId);
      const ws = window.MemdaSession.getState(sessionId);
      window.MemdaSession._setGeneratingForTest(sessionId, true);
      ws._turnStartedAt = Date.now() - 258_000;
      ws._lastActivityAt = Date.now() - 120_000;
      ws._lastActivityLabel = 'run_shell';
      ws.workDrawerOpen = true;
      window.MemdaSession.handleWorkState({
        id: sessionId,
        state: {
          active: [{ kind: 'turn', status: 'running', summary: 'Running full verification' }],
          recent: [],
          counts: { running: 1, shells: 1 },
        },
      });
      await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    }, id);

    const bar = page.locator(`#memda-session-${id} .memda-workbar`);
    const liveness = bar.locator('.memda-work-drawer-liveness');
    await expect(liveness).toBeVisible();
    await expect(liveness).toContainText('Still running');
    await expect(liveness).toContainText('last activity 2m ago (run_shell)');
    await expect(bar.locator('.memda-workbar-liveness')).toHaveCount(0);
  });

  test('approval work bar keeps the command and all actions in non-overlapping layout', async ({ page }) => {
    await page.setViewportSize({ width: 2000, height: 1000 });
    await openCTM(page);

    const id = 'native-memda-approval-layout-ui';
    await page.evaluate(async (sessionId) => {
      const state = window._ctmState;
      const container = document.createElement('div');
      container.className = 'memda-session';
      container.id = 'memda-session-' + sessionId;
      document.getElementById('terminal-area').appendChild(container);
      state.sessions.set(sessionId, {
        _id: sessionId,
        meta: {
          id: sessionId,
          type: 'memda',
          agentType: 'memda',
          label: 'Memda Approval Layout',
          cwd: '/tmp/memda-approval-layout',
          model_id: 'claude-opus-4-8',
          model_provider: 'anthropic',
        },
        container,
        memdaState: null,
      });
      window.MemdaSession.renderSession(sessionId);
      if (!state.tabOrder.includes(sessionId)) state.tabOrder.push(sessionId);
      window.activateTab(sessionId);
      const ws = window.MemdaSession.getState(sessionId);
      ws.usage = {
        contextTokens: 113100,
        contextMax: 200000,
        contextPct: 57,
        cumulativeTokens: 6500000,
        costUsd: 7.57,
      };
      window.MemdaSession.handleWorkState({
        id: sessionId,
        state: {
          active: [
            {
              kind: 'tool',
              name: 'run_shell',
              status: 'awaiting_permission',
              summary: 'Awaiting approval: cd /Users/example-tester/ws/project/.memda/worktrees/host-a-training && node -e "const { execFileSync } = require(\'child_process\'); execFileSync(\'ssh\', [\'host-a\']);"',
              metadata: { permId: 'perm-layout', command: 'ssh host-a' },
            },
            { kind: 'turn', status: 'running', summary: 'Memda coding turn' },
          ],
          recent: [],
          counts: { awaitingPermission: 1, running: 1 },
        },
      });
      await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    }, id);

    const bar = page.locator(`#memda-session-${id} .memda-workbar`);
    const summary = bar.locator('.memda-workbar-summary');
    const controls = bar.locator('.memda-workbar-controls');
    await expect(controls).toBeVisible();
    // Four permission decisions plus the existing Manage and Stop commands.
    await expect(controls.locator('button')).toHaveCount(6);

    const geometry = await bar.evaluate((root) => {
      const summaryEl = root.querySelector('.memda-workbar-summary');
      const controlsEl = root.querySelector('.memda-workbar-controls');
      const buttons = Array.from(root.querySelectorAll('.memda-workbar-controls button'));
      const rects = buttons.map((button) => button.getBoundingClientRect());
      const overlaps = [];
      for (let i = 0; i < rects.length; i++) {
        for (let j = i + 1; j < rects.length; j++) {
          const a = rects[i];
          const b = rects[j];
          if (a.left < b.right && a.right > b.left && a.top < b.bottom && a.bottom > b.top) {
            overlaps.push([i, j]);
          }
        }
      }
      return {
        height: root.getBoundingClientRect().height,
        lineCenters: Array.from(root.children)
          .filter((child) => !child.classList.contains('memda-work-drawer'))
          .map((child) => {
            const rect = child.getBoundingClientRect();
            return Math.round(rect.top + rect.height / 2);
          }),
        usageRows: root.querySelectorAll('.memda-workbar-usage').length,
        livenessRows: root.querySelectorAll('.memda-workbar-liveness').length,
        summaryRight: summaryEl?.getBoundingClientRect().right || 0,
        controlsLeft: controlsEl?.getBoundingClientRect().left || 0,
        sameRow: Math.abs((summaryEl?.getBoundingClientRect().top || 0) - (controlsEl?.getBoundingClientRect().top || 0)) < 4,
        clippedButtons: buttons.filter((button) => button.scrollWidth > button.clientWidth + 1).map((button) => button.textContent),
        overlaps,
      };
    });
    expect(geometry.overlaps).toEqual([]);
    expect(geometry.clippedButtons).toEqual([]);
    expect(geometry.height).toBeLessThanOrEqual(48);
    expect(Math.max(...geometry.lineCenters) - Math.min(...geometry.lineCenters)).toBeLessThanOrEqual(1);
    expect(geometry.usageRows).toBe(0);
    expect(geometry.livenessRows).toBe(0);
    if (geometry.sameRow) expect(geometry.summaryRight).toBeLessThanOrEqual(geometry.controlsLeft - 8);
    await expect(summary).toHaveCSS('text-overflow', 'ellipsis');
  });

  test('session-list type transition replaces stale terminal restore surface for native Memda', async ({ page }) => {
    await openCTM(page);

    const result = await page.evaluate(async () => {
      const id = 'memda-type-transition-ui';
      const state = window._ctmState;
      const sent = [];
      const originalSend = state.ws.send.bind(state.ws);
      state.ws.send = (payload) => {
        try {
          const msg = JSON.parse(String(payload));
          if (msg.id === id) {
            sent.push({ type: msg.type, id: msg.id, reason: msg.reason || '' });
            return;
          }
        } catch {}
        return originalSend(payload);
      };

      const oldContainer = document.createElement('div');
      oldContainer.className = 'term-container active';
      oldContainer.id = 'term-' + id;
      oldContainer.dataset.sessionId = id;
      oldContainer.innerHTML = '<div class="snapshot-loading-overlay"><span class="snapshot-loading-text">Restoring session...</span></div>';
      document.getElementById('terminal-area').appendChild(oldContainer);
      let disposed = false;
      state.sessions.set(id, {
        _id: id,
        meta: { id, type: 'pty', label: 'Stale terminal Memda', agentType: 'shell' },
        container: oldContainer,
        term: { dispose: () => { disposed = true; } },
        fitAddon: null,
        writer: { queue: '', followMode: true, _userScrollLocked: false },
        needsAttach: true,
      });
      if (Array.isArray(state.tabOrder) && !state.tabOrder.includes(id)) state.tabOrder.push(id);
      state.activeTab = id;
      state._postRestart = true;
      state._serverReady = false;
      const reconnect = document.getElementById('reconnect-overlay');
      if (reconnect) reconnect.classList.add('active');

      await window.onSessionsList({
        restoring: false,
        sessions: [{
          id,
          type: 'memda',
          label: 'Native Memda',
          title: 'Native Memda',
          cwd: '/tmp/native-memda',
          liveStatus: 'idle',
          agentType: 'memda',
          nativeMemdaSession: true,
          agentCapabilities: { structuredTranscript: true, promptNavigation: 'chat', review: true, resume: false, terminalInput: false, terminalControl: false },
        }],
      });
      window.onServerReady();
      await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));

      const memdaRoot = document.getElementById('memda-session-' + id);
      const termRoot = document.getElementById('term-' + id);
      const session = state.sessions.get(id);
      const reconnectActive = !!document.getElementById('reconnect-overlay')?.classList.contains('active');
      state.ws.send = originalSend;
      return {
        disposed,
        hasMemdaRoot: !!memdaRoot,
        hasTermRoot: !!termRoot,
        className: memdaRoot ? memdaRoot.className : '',
        active: !!memdaRoot?.classList.contains('active'),
        snapshotOverlay: !!memdaRoot?.querySelector('.snapshot-loading-overlay'),
        reconnectActive,
        agentType: session && session.meta && session.meta.agentType,
        type: session && session.meta && session.meta.type,
        hasTerm: !!(session && session.term),
        sent,
      };
    });

    expect(result.disposed).toBe(true);
    expect(result.hasMemdaRoot).toBe(true);
    expect(result.hasTermRoot).toBe(false);
    expect(result.className).toContain('memda-session');
    expect(result.active).toBe(true);
    expect(result.snapshotOverlay).toBe(false);
    expect(result.reconnectActive).toBe(false);
    expect(result.type).toBe('memda');
    expect(result.agentType).toBe('memda');
    expect(result.hasTerm).toBe(false);
    // A visible Memda tab has no PTY, so the terminal inventory never covers it: server-ready itself
    // must request its history, once (not zero, not twice).
    expect(result.sent.filter((m) => m.type === 'memda-history-request')).toEqual([
      { type: 'memda-history-request', id: 'memda-type-transition-ui', reason: 'server-ready-attach' },
    ]);
  });

  test('restored Memda session requests history on first activation', async ({ page }) => {
    await openCTM(page);

    const result = await page.evaluate(async () => {
      const id = 'restored-memda-history-ui';
      const state = window._ctmState;
      const sent = [];
      const originalSend = state.ws.send.bind(state.ws);
      state.ws.send = (payload) => {
        try {
          const msg = JSON.parse(String(payload));
          if ((msg.type === 'memda-history-request' || msg.type === 'attach') && msg.id === id) {
            sent.push(msg);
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
          id,
          label: 'Restored Memda',
          cwd: '/tmp/memda-restored-ui',
          type: 'memda',
          model_id: 'fake-restored-model',
          model_provider: 'fake',
        },
        container,
        memdaState: null,
        needsAttach: true,
      });
      if (Array.isArray(state.tabOrder) && !state.tabOrder.includes(id)) state.tabOrder.push(id);

      window.MemdaSession.renderSession(id);
      window.activateTab(id);
      await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));

      const rootBeforeHistory = document.getElementById('memda-session-' + id);
      const beforeHistoryText = rootBeforeHistory ? rootBeforeHistory.innerText : '';
      const loadingVisible = !!rootBeforeHistory?.querySelector('.memda-history-loading-state');
      const emptyVisible = !!rootBeforeHistory?.querySelector('.memda-empty-state');

      const ws = state.sessions.get(id).memdaState;
      const controller = ws.historyOperationController;
      const operation = controller.operation(controller.diagnostics().activeRequestByLane.history);
      window.MemdaSession.handleHistory({
        id,
        historyRequestId: operation.requestId,
        historyContractVersion: operation.contractVersion,
        historyCycleId: operation.cycleId,
        historyMode: operation.mode,
        requestedGeneration: operation.requestedGeneration,
        requestedOrderingGeneration: operation.requestedOrderingGeneration,
        requestedCursor: operation.cursor,
        messages: [
          { role: 'user', content: 'persisted Memda prompt', uuid: 'restored-prompt-1', historyRowUuid: 'restored-prompt-1', created_at: '2026-05-01T12:00:00.000Z' },
          { role: 'assistant', content: 'persisted Memda answer', uuid: 'restored-answer-1', parentUuid: 'restored-prompt-1', historyRowUuid: 'restored-answer-1', model: 'fake-restored-model', created_at: '2026-05-01T12:00:01.000Z' },
        ],
      });

      const session = state.sessions.get(id);
      const root = document.getElementById('memda-session-' + id);
      state.ws.send = originalSend;
      return {
        sent: sent.map((message) => ({
          type: message.type,
          id: message.id,
          reason: message.reason || '',
        })),
        needsAttach: !!session.needsAttach,
        requested: !!session._memdaHistoryRequested,
        loadingVisible,
        emptyVisible,
        beforeHistoryText,
        messageCount: session.memdaState && session.memdaState.messageCount,
        text: root ? root.innerText : '',
      };
    });

    expect(result.sent).toEqual([{ type: 'memda-history-request', id: 'restored-memda-history-ui', reason: 'activate-tab' }]);
    expect(result.needsAttach).toBe(false);
    expect(result.requested).toBe(true);
    expect(result.loadingVisible).toBe(false);
    expect(result.emptyVisible).toBe(false);
    expect(result.beforeHistoryText).not.toContain('Loading conversation history...');
    expect(result.beforeHistoryText).not.toContain('Rehydrating');
    expect(result.beforeHistoryText).not.toContain('replayed after restart');
    expect(result.beforeHistoryText).not.toContain('Try one of these');
    expect(result.messageCount).toBe(2);
    expect(result.text).toContain('persisted Memda prompt');
    expect(result.text).toContain('persisted Memda answer');
    expect(result.text).not.toContain('Loading conversation history...');
  });

  test('history gap repair keeps one polite status, composer focus, and the exact repair cursor', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await openCTM(page);

    const result = await page.evaluate(async () => {
      const id = 'memda-history-gap-repair-ui';
      const state = window._ctmState;
      const sent = [];
      const originalSend = state.ws.send.bind(state.ws);
      state.ws.send = (payload) => {
        try {
          const msg = JSON.parse(String(payload));
          if (msg.id === id && (msg.type === 'memda-history-request' || msg.type === 'client-diag')) {
            sent.push(msg);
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
          id,
          label: 'Memda history repair',
          cwd: '/tmp/memda-history-repair',
          type: 'memda',
          agentType: 'memda',
          model_id: 'fake-model',
          model_provider: 'fake',
        },
        container,
        memdaState: null,
        needsAttach: false,
      });
      if (Array.isArray(state.tabOrder) && !state.tabOrder.includes(id)) state.tabOrder.push(id);
      window.MemdaSession.renderSession(id);
      window.activateTab(id);
      await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));

      const ws = state.sessions.get(id).memdaState;
      const response = {
        id,
        historyRequestId: ws.historyRequestId,
        mode: 'replace',
        messages: [{
          role: 'user',
          content: 'Durable content remains usable during repair',
          uuid: 'history-gap-user',
          historyRowUuid: 'history-gap-row',
          created_at: '2026-08-09T12:00:00.000Z',
        }],
        projection: { valid: true, status: 'valid', epoch: 3, orderingEpoch: 4 },
        coverage: {
          kind: 'latest-turns',
          level: 'gapped',
          complete: false,
          authoritative: false,
          generation: 3,
          orderingGeneration: 4,
          gaps: [{
            reason: 'rows_behind',
            repair: { mode: 'prepend', cursor: 'before-row-42' },
          }],
        },
        settled: false,
        readiness: { reason: 'rows_behind', rowCount: 1 },
      };
      window.MemdaSession.handleHistory(response);

      const messages = document.getElementById('memda-messages-' + id);
      const firstStatus = messages.querySelector('.memda-history-content-status');
      if (!firstStatus) {
        throw new Error('missing history status: ' + JSON.stringify({
          coverage: ws.historyLifecycle && ws.historyLifecycle.coverage,
          historyStatus: ws.historyStatus,
          historyError: ws.historyError,
          pendingLanes: ws.historyOperationController?.diagnostics()?.pendingByLane,
          messageCount: ws.messageCount,
        }));
      }
      firstStatus.dataset.identityProbe = 'preserved';
      const input = container.querySelector('.memda-input');
      input.focus();

      // Reconcile the same canonical envelope again. The status should update
      // in place instead of adding another aria-live announcement.
      window.MemdaSession.handleHistory({ ...response, historyRequestId: ws.historyRequestId });
      const statuses = messages.querySelectorAll('.memda-history-content-status');
      const status = statuses[0];
      const repair = status.querySelector('button');
      repair.click();
      await new Promise((resolve) => requestAnimationFrame(resolve));

      const rect = status.getBoundingClientRect();
      const viewportWidth = document.documentElement.clientWidth;
      const repairRequest = sent.find((msg) => (
        msg.type === 'memda-history-request'
        && msg.reason === 'history-gap-repair'
      ));
      state.ws.send = originalSend;
      return {
        statusCount: statuses.length,
        identityProbe: status.dataset.identityProbe || '',
        role: status.getAttribute('role'),
        ariaLive: status.getAttribute('aria-live'),
        buttonText: repair.textContent,
        focusStayedInComposer: document.activeElement === input,
        withinViewport: rect.left >= 0 && rect.right <= viewportWidth,
        repairRequest: repairRequest && {
          mode: repairRequest.mode,
          before: repairRequest.before,
          projectionEpoch: repairRequest.projectionEpoch,
          orderingEpoch: repairRequest.orderingEpoch,
          noCache: repairRequest.noCache,
        },
      };
    });

    expect(result.statusCount).toBe(1);
    expect(result.identityProbe).toBe('preserved');
    expect(result.role).toBe('status');
    expect(result.ariaLive).toBe('polite');
    expect(result.buttonText).toBe('Retry missing range');
    expect(result.focusStayedInComposer).toBe(true);
    expect(result.withinViewport).toBe(true);
    expect(result.repairRequest).toEqual({
      mode: 'prepend',
      before: 'before-row-42',
      projectionEpoch: 3,
      orderingEpoch: 4,
      noCache: true,
    });
  });

  test('large Memda history render does not block activating a non-Memda session', async ({ page }) => {
    await openCTM(page);

    const result = await page.evaluate(async () => {
      const state = window._ctmState;
      const memdaId = 'memda-heavy-history-ui';
      const codexId = 'codex-can-activate-during-memda-render';
      const terminalArea = document.getElementById('terminal-area');

      const memdaContainer = document.createElement('div');
      memdaContainer.className = 'memda-session';
      memdaContainer.id = 'memda-session-' + memdaId;
      terminalArea.appendChild(memdaContainer);
      state.sessions.set(memdaId, {
        meta: {
          id: memdaId,
          label: 'Heavy Memda',
          cwd: '/tmp/heavy-memda',
          type: 'memda',
          model_id: 'fake-heavy-model',
          model_provider: 'fake',
        },
        container: memdaContainer,
        memdaState: null,
        needsAttach: false,
      });

      const codexContainer = document.createElement('div');
      codexContainer.className = 'term-container';
      codexContainer.id = 'term-' + codexId;
      codexContainer.dataset.sessionId = codexId;
      codexContainer.textContent = 'Codex terminal is usable';
      terminalArea.appendChild(codexContainer);
      state.sessions.set(codexId, {
        _id: codexId,
        meta: { id: codexId, type: 'pty', label: 'Codex target', agentType: 'codex', cwd: '/tmp/codex' },
        container: codexContainer,
        term: null,
        fitAddon: null,
        writer: { queue: '', followMode: true, _userScrollLocked: false },
        needsTerminal: false,
        needsAttach: false,
      });

      for (const id of [memdaId, codexId]) {
        if (Array.isArray(state.tabOrder) && !state.tabOrder.includes(id)) state.tabOrder.push(id);
      }

      state.activeTab = memdaId;
      memdaContainer.classList.add('active');
      window.MemdaSession.renderSession(memdaId);
      const ws = state.sessions.get(memdaId).memdaState;
      const controller = ws.historyOperationController;
      let operation = controller.operation(controller.diagnostics().activeRequestByLane.history);
      if (!operation || operation.status !== 'pending') {
        operation = controller.dispatch({
          mode: 'replace', lane: 'history', transport: 'websocket', timeoutMs: 0,
          requestedGeneration: Number(ws._historyProjectionEpoch || 0),
          requestedOrderingGeneration: Number(ws._historyOrderingEpoch || 0),
        }).operation;
      }

      const messages = Array.from({ length: 180 }, (_, i) => ({
        role: i % 2 === 0 ? 'user' : 'assistant',
        content: `history message ${i}\n\n${'body '.repeat(24)}`,
        uuid: `heavy-history-${i}`,
        parentUuid: i ? `heavy-history-${i - 1}` : '',
        historyRowUuid: `heavy-history-${i}`,
        model: 'fake-heavy-model',
        created_at: new Date(2026, 4, 1, 12, 0, i % 60).toISOString(),
      }));

      const switched = new Promise((resolve) => {
        setTimeout(() => {
          window.activateTab(codexId);
          const root = document.getElementById('memda-messages-' + memdaId);
          resolve({
            activeTab: state.activeTab,
            codexActive: codexContainer.classList.contains('active'),
            renderedBeforeSwitch: root ? root.querySelectorAll('.memda-msg').length : 0,
            renderState: root ? root.dataset.memdaRenderState : '',
          });
        }, 0);
      });

      window.MemdaSession.handleHistory({
        id: memdaId,
        historyRequestId: operation.requestId,
        historyContractVersion: operation.contractVersion,
        historyCycleId: operation.cycleId,
        historyMode: operation.mode,
        requestedGeneration: operation.requestedGeneration,
        requestedOrderingGeneration: operation.requestedOrderingGeneration,
        requestedCursor: operation.cursor,
        messages,
      });
      const duringSwitch = await switched;
      // The render loop parks at a batch boundary once the pane is not visible
      // (`memdaRenderState = 'paused'`, memda-session.js:7442; 'complete' is set at :5982) -- that
      // parked state is what the count
      // below reads. Wait on it (or on a render that already finished) instead of a fixed delay.
      await pageWaitFor(() => {
        const root = document.getElementById('memda-messages-' + memdaId);
        const renderState = root && root.dataset.memdaRenderState;
        return renderState === 'paused' || renderState === 'complete';
      });
      const pausedCount = document.getElementById('memda-messages-' + memdaId)?.querySelectorAll('.memda-msg').length || 0;

      window.activateTab(memdaId);
      await pageWaitFor(() => {
        const root = document.getElementById('memda-messages-' + memdaId);
        const ws = state.sessions.get(memdaId)?.memdaState;
        return root && root.dataset.memdaRenderState === 'complete'
          && ws && ws.messageCount === messages.length;
      });

      const finalRoot = document.getElementById('memda-messages-' + memdaId);
      return {
        ...duringSwitch,
        total: messages.length,
        pausedCount,
        accountedCount: state.sessions.get(memdaId)?.memdaState?.messageCount || 0,
        finalCount: finalRoot ? finalRoot.querySelectorAll('.memda-msg').length : 0,
        finalState: finalRoot ? finalRoot.dataset.memdaRenderState : '',
      };

      // No deadline of its own: the test's own timeout is the hang guard, so the poll cannot
      // turn into a load-dependent verdict.
      function pageWaitFor(predicate) {
        return new Promise((resolve) => {
          const tick = () => {
            if (predicate()) return resolve();
            setTimeout(tick, 16);
          };
          tick();
        });
      }
    });

    expect(result.activeTab).toBe('codex-can-activate-during-memda-render');
    expect(result.codexActive).toBe(true);
    expect(result.renderedBeforeSwitch).toBeGreaterThan(0);
    expect(result.renderedBeforeSwitch).toBeLessThan(result.total);
    expect(result.pausedCount).toBeLessThan(result.total);
    expect(result.accountedCount).toBe(result.total);
    expect(result.finalCount).toBeGreaterThan(0);
    expect(result.finalState).toBe('complete');
  });

  test('runtime attachment state neither creates nor preserves a Memda history loading surface', async ({ page }) => {
    await openCTM(page);

    const result = await page.evaluate(async () => {
      const state = window._ctmState;
      const memdaId = 'memda-stale-loading-surface';
      const codexId = 'codex-target-after-memda-loading';
      const terminalArea = document.getElementById('terminal-area');

      const memdaContainer = document.createElement('div');
      memdaContainer.className = 'memda-session';
      memdaContainer.id = 'memda-session-' + memdaId;
      memdaContainer.dataset.sessionId = memdaId;
      terminalArea.appendChild(memdaContainer);
      state.sessions.set(memdaId, {
        meta: {
          id: memdaId,
          label: 'Stale Memda',
          cwd: '/tmp/memda-stale',
          type: 'memda',
          agentType: 'memda',
          model_id: 'fake-memda-model',
          model_provider: 'fake',
        },
        container: memdaContainer,
        memdaState: null,
        needsAttach: true,
        _memdaHistoryRequested: true,
        _memdaHistoryLoading: true,
        _memdaHistoryLoaded: false,
      });

      const codexContainer = document.createElement('div');
      codexContainer.className = 'term-container';
      codexContainer.id = 'term-' + codexId;
      codexContainer.dataset.sessionId = codexId;
      codexContainer.textContent = 'Codex terminal is usable';
      terminalArea.appendChild(codexContainer);
      state.sessions.set(codexId, {
        _id: codexId,
        meta: { id: codexId, type: 'pty', label: 'Codex target', agentType: 'codex', cwd: '/tmp/codex-target' },
        container: codexContainer,
        term: null,
        fitAddon: null,
        writer: { queue: '', followMode: true, _userScrollLocked: false },
        needsTerminal: false,
        needsAttach: false,
      });

      for (const id of [memdaId, codexId]) {
        if (Array.isArray(state.tabOrder) && !state.tabOrder.includes(id)) state.tabOrder.push(id);
      }

      state.activeTab = memdaId;
      memdaContainer.classList.add('active');
      window.MemdaSession.renderSession(memdaId);
      const loadingBeforeSwitch = !!memdaContainer.querySelector('.memda-history-loading-state');

      window.activateTab(codexId);
      // Simulate the real regression: stale DOM can be re-marked active by a
      // late browser/session refresh. The refresh must reconcile from state,
      // not preserve this stale class.
      memdaContainer.classList.add('active');
      await window.onSessionsList({
        restoring: false,
        sessions: [
          { id: memdaId, type: 'memda', nativeMemdaSession: true, label: 'Stale Memda', cwd: '/tmp/memda-stale' },
          { id: codexId, type: 'pty', label: 'Codex target', agentType: 'codex', cwd: '/tmp/codex-target' },
        ],
      });

      const memdaStyle = getComputedStyle(memdaContainer);
      const codexStyle = getComputedStyle(codexContainer);
      return {
        activeTab: state.activeTab,
        loadingBeforeSwitch,
        memdaActive: memdaContainer.classList.contains('active'),
        memdaDisplay: memdaStyle.display,
        codexActive: codexContainer.classList.contains('active'),
        codexDisplay: codexStyle.display,
        visibleLoadingCards: Array.from(document.querySelectorAll('.memda-history-loading-state'))
          .filter((el) => {
            const root = el.closest('.memda-session');
            return root && getComputedStyle(root).display !== 'none';
          }).length,
      };
    });

    expect(result.activeTab).toBe('codex-target-after-memda-loading');
    expect(result.loadingBeforeSwitch).toBe(false);
    expect(result.memdaActive).toBe(false);
    expect(result.memdaDisplay).toBe('none');
    expect(result.codexActive).toBe(true);
    expect(result.codexDisplay).toBe('flex');
    expect(result.visibleLoadingCards).toBe(0);
  });

  test('Memda coding session hydrates default model and ignores duplicate busy sends', async ({ page }) => {
    test.setTimeout(60000);

    await page.route('**/api/models/coding-catalog**', async (route) => {
      await fulfillPagedCodingCatalog(route, {
          source: 'catalog',
          generated_at: '2026-05-02T12:00:00.000Z',
          providers: [{ id: 'anthropic-default', type: 'anthropic', status: 'not_checked', coding_count: 1 }],
          counts: { models: 1, providers: 1, configured_routes: 1, live: 0 },
          models: [{
            id: 'anthropic|claude-haiku-4-5',
            catalog_id: 'anthropic|claude-haiku-4-5',
            model_id: 'claude-haiku-4-5-20251001',
            display_name: 'Claude Haiku 4.5',
            provider_type: 'anthropic',
            provider_name: 'Anthropic',
            capabilities: ['chat', 'tools'],
            coding_capable: true,
            selectable: true,
            route_mode: 'policy',
            route_policy: 'auto',
            route_provider_id: 'anthropic-default',
            route_connection_kind: 'oauth_proxy',
            availability_state: 'configured',
            source: 'catalog',
            enabled: 1,
          }],
        });
    });

    await openCTM(page);

    const created = await page.evaluate(async (createTimeoutMs) => {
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
        } catch (e) {
          return originalSend(payload);
        }
        return originalSend(payload);
      };

      return new Promise((resolve, reject) => {
        const timeout = setTimeout(() => {
          state.ws.removeEventListener('message', onMessage);
          reject(new Error('Memda create timeout'));
        }, createTimeoutMs);

        function onMessage(ev) {
          try {
            const msg = JSON.parse(ev.data);
            if (msg.type === 'created' && msg.sessionType === 'memda') {
              clearTimeout(timeout);
              state.ws.removeEventListener('message', onMessage);
              (window.__createdMemdaIds = window.__createdMemdaIds || []).push(msg.id);
              resolve({ id: msg.id, model: msg.model_id, provider: msg.model_provider });
            } else if (msg.type === 'error') {
              clearTimeout(timeout);
              state.ws.removeEventListener('message', onMessage);
              reject(new Error(`Memda create failed: ${msg.code || 'error'}: ${msg.message || ''}`));
            }
          } catch (e) {
            clearTimeout(timeout);
            state.ws.removeEventListener('message', onMessage);
            reject(e);
          }
        }

        state.ws.addEventListener('message', onMessage);
        state.ws.send(JSON.stringify({
          type: 'create',
          cmd: 'memda',
          agentType: 'memda',
          cwd: '/tmp',
          label: 'Memda Coding',
          cols: 120,
          rows: 30,
        }));
      });
    }, TIER_FILE_TIMEOUT_MS.e2e);
    const sessionId = created.id;

    expect(created.model).toBeTruthy();
    expect(created.provider).toBeTruthy();

    await page.waitForFunction((id) => {
      return window._ctmState.sessions.has(id) && document.querySelector(`#memda-session-${id} .memda-input`);
    }, sessionId);

    const providerDisplay = {
      anthropic: 'Claude',
      openai: 'OpenAI',
      google: 'Gemini',
      deepseek: 'DeepSeek',
      moonshot: 'Kimi',
      ollama: 'Ollama',
      mlx: 'MLX',
    }[created.provider] || created.provider;
    const createdModelButton = page.locator(`.memda-model-picker-btn[data-session-id="${sessionId}"]`).first();
    await expect(createdModelButton).toHaveAttribute('title', new RegExp(providerDisplay, 'i'));
    await expect(createdModelButton.locator('.memda-model-picker-label')).not.toContainText('auto');

    await page.locator(`#memda-session-${sessionId} .memda-input`).fill('do a code review on local branch');
    await page.locator(`#memda-session-${sessionId} .memda-input`).press('Enter');

    await expect.poll(async () => page.evaluate(() => window.__memdaSent.filter((m) => m.type === 'memda-message').length)).toBe(1);
    await expect.poll(async () => page.evaluate(() => window.__memdaSent[0]?.model)).toBe(created.model);
    await expect.poll(async () => page.evaluate(() => window.__memdaSent[0]?.provider)).toBe(created.provider);

    await page.evaluate((id) => {
      const input = document.querySelector(`#memda-session-${id} .memda-input`);
      input.disabled = false;
      input.value = 'second command while first is still busy';
      window.MemdaSession.sendMessage(id);
    }, sessionId);

    await expect.poll(async () => page.evaluate(() => window.__memdaSent.filter((m) => m.type === 'memda-message').length)).toBe(1);

    const lateSessionId = 'memda-late-model-ui';
    await page.evaluate((id) => {
      const state = window._ctmState;
      const container = document.createElement('div');
      container.className = 'memda-session';
      container.id = 'memda-session-' + id;
      document.getElementById('terminal-area').appendChild(container);
      state.sessions.set(id, {
        meta: {
          label: 'Memda Late Model',
          cwd: '/tmp/memda-coding-ui',
          type: 'memda',
          agentType: 'memda',
        },
        container,
        memdaState: null,
      });
      window.MemdaSession.renderSession(id);
      if (Array.isArray(state.tabOrder) && !state.tabOrder.includes(id)) state.tabOrder.push(id);
      window.activateTab(id);
    }, lateSessionId);
    const lateModelButton = page.locator(`.memda-model-picker-btn[data-session-id="${lateSessionId}"]`).first();
    await expect(lateModelButton.locator('.memda-model-picker-label')).toContainText(/auto/i);

    await page.evaluate((id) => {
      window.MemdaSession.handleModel({
        id,
        model_id: 'claude-haiku-4-5-20251001',
        model_provider: 'anthropic',
      });
    }, lateSessionId);
    await expect(page.locator(`.memda-model-picker-btn[data-session-id="${lateSessionId}"]`).first()).toHaveAttribute('title', /Claude/i);
    await expect(lateModelButton.locator('.memda-model-picker-label')).toContainText(/haiku/i);
  });

  test('model picker uses model catalog instead of stale live-only availability', async ({ page }) => {
    await page.route('**/api/models/coding-catalog**', async (route) => {
      await fulfillPagedCodingCatalog(route, {
          source: 'catalog',
          generated_at: '2026-05-02T12:00:00.000Z',
          providers: [
            { id: 'openai-default', type: 'openai', status: 'available', coding_count: 1 },
            { id: 'deepseek-default', type: 'deepseek', status: 'available', coding_count: 1 },
          ],
          counts: { models: 2, providers: 2, configured_routes: 2, live: 1 },
          models: [
            {
              id: 'openai|gpt-5.5',
              catalog_id: 'openai|gpt-5.5',
              model_id: 'gpt-5.5',
              display_name: 'GPT-5.5',
              provider_type: 'openai',
              provider_name: 'OpenAI',
              capabilities: ['chat', 'tools', 'code'],
              coding_capable: true,
              selectable: true,
              route_mode: 'policy',
              route_provider_id: 'openai-default',
              route_connection_kind: 'codex_cli',
              live_available: true,
              source: 'live+registry',
              enabled: 1,
            },
            {
              id: 'deepseek|deepseek-v4-pro',
              catalog_id: 'deepseek|deepseek-v4-pro',
              model_id: 'deepseek-v4-pro',
              display_name: 'DeepSeek V4 Pro',
              provider_type: 'deepseek',
              provider_name: 'DeepSeek',
              capabilities: ['chat', 'tools', 'reasoning'],
              coding_capable: true,
              selectable: true,
              route_mode: 'policy',
              route_provider_id: 'deepseek-default',
              route_connection_kind: 'direct',
              availability_state: 'configured',
              source: 'catalog',
              enabled: 1,
            },
            {
              id: 'openai|sora-2',
              catalog_id: 'openai|sora-2',
              model_id: 'sora-2',
              display_name: 'Sora 2',
              provider_type: 'openai',
              provider_name: 'OpenAI',
              selectable: false,
              coding_capable: false,
              source: 'catalog',
              enabled: 1,
            },
          ],
        });
    });
    await page.route('**/api/models/registry**', async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          models: [{
            id: 'openai-default:sora-2',
            model_id: 'sora-2',
            display_name: 'Sora 2',
            provider_type: 'openai',
            provider_name: 'OpenAI',
            enabled: 1,
          }],
        }),
      });
    });

    await openCTM(page);

    const sessionId = 'memda-live-model-picker-ui';
    await page.evaluate((id) => {
      const state = window._ctmState;
      const container = document.createElement('div');
      container.className = 'memda-session';
      container.id = 'memda-session-' + id;
      document.getElementById('terminal-area').appendChild(container);
      state.sessions.set(id, {
        meta: {
          label: 'Memda Live Models',
          cwd: '/tmp/memda-live-models',
          type: 'memda',
          agentType: 'memda',
        },
        container,
        memdaState: null,
      });
      if (Array.isArray(state.tabOrder) && !state.tabOrder.includes(id)) state.tabOrder.push(id);
      window.MemdaSession.invalidateModelCache();
      window.MemdaSession.renderSession(id);
      window.activateTab(id);
    }, sessionId);

    await page.locator(`.memda-model-picker-btn[data-session-id="${sessionId}"]`).first().click();
    const popover = page.locator('.memda-model-popover');
    await expect(popover).toContainText('GPT-5.5');
    await expect(popover).toContainText('DeepSeek V4 Pro');
    await expect(popover).toContainText('2 models');
    await expect(popover).toContainText('Live');
    await expect(popover).not.toContainText('Sora');
  });

  test('model picker collapses provider aliases into one searchable model row', async ({ page }) => {
    await page.route('**/api/models/coding-catalog**', async (route) => {
      await fulfillPagedCodingCatalog(route, {
          source: 'catalog',
          generated_at: '2026-06-21T12:00:00.000Z',
          providers: [
            { id: 'anthropic-default', type: 'anthropic', status: 'available', coding_count: 1 },
            { id: 'openrouter-portkey-catalog', type: 'openrouter', status: 'available', coding_count: 1 },
          ],
          counts: { models: 3, providers: 2, configured_routes: 6, live: 1 },
          models: [
            {
              id: 'anthropic|claude-haiku-4-5',
              catalog_id: 'anthropic|claude-haiku-4-5',
              model_id: 'claude-haiku-4-5',
              display_name: 'Claude Haiku 4.5',
              provider_type: 'anthropic',
              provider_name: 'Claude',
              capabilities: ['chat', 'tools', 'code'],
              coding_capable: true,
              selectable: true,
              route_mode: 'policy',
              route_provider_id: 'anthropic-default',
              route_connection_kind: 'direct',
              live_available: true,
              routes: [
                { model_id: 'claude-haiku-4-5', provider_id: 'anthropic-default', provider_name: 'Anthropic', connection_kind: 'direct' },
                { model_id: '@anthropic/claude-haiku-4-5-20251001', provider_id: 'anthropic-portkey-catalog', provider_name: 'Anthropic catalog', connection_kind: 'portkey' },
                { model_id: '@openrouter/anthropic/claude-haiku-4.5', provider_id: 'openrouter-portkey-catalog', provider_name: 'OpenRouter catalog', connection_kind: 'portkey' },
                { model_id: '@bedrock/anthropic.claude-haiku-4-5-20251001-v1:0', provider_id: 'bedrock-portkey-catalog', provider_name: 'Bedrock catalog', connection_kind: 'portkey' },
                { model_id: '@vertex-ai/anthropic/claude-haiku-4-5@20251001', provider_id: 'vertex-portkey-catalog', provider_name: 'Vertex catalog', connection_kind: 'portkey' },
                { model_id: '@azure-ai/anthropic/claude-haiku-4-5-latest', provider_id: 'azure-portkey-catalog', provider_name: 'Azure catalog', connection_kind: 'portkey' },
              ],
              source: 'live+registry',
              enabled: 1,
            },
            {
              id: 'anthropic-portkey-catalog:@anthropic/claude-haiku-4-5-20251001',
              catalog_id: 'anthropic-portkey-catalog:@anthropic/claude-haiku-4-5-20251001',
              model_id: '@anthropic/claude-haiku-4-5-20251001',
              display_name: '@anthropic/claude-haiku-4-5-20251001',
              provider_type: 'anthropic',
              provider_name: 'Claude',
              capabilities: ['chat', 'tools', 'code'],
              coding_capable: true,
              selectable: true,
              route_connection_kind: 'portkey',
              source: 'catalog',
              enabled: 1,
            },
            {
              id: 'anthropic-portkey-catalog:@anthropic/claude-3-5-haiku-latest',
              catalog_id: 'anthropic-portkey-catalog:@anthropic/claude-3-5-haiku-latest',
              model_id: '@anthropic/claude-3-5-haiku-latest',
              display_name: 'Claude 3.5 Haiku',
              provider_type: 'anthropic',
              provider_name: 'Claude',
              capabilities: ['chat', 'tools', 'code'],
              coding_capable: true,
              selectable: true,
              route_connection_kind: 'portkey',
              source: 'catalog',
              enabled: 1,
            },
          ],
        });
    });

    await openCTM(page);

    const sessionId = 'memda-model-alias-dedupe-ui';
    await page.evaluate((id) => {
      const state = window._ctmState;
      const container = document.createElement('div');
      container.className = 'memda-session';
      container.id = 'memda-session-' + id;
      document.getElementById('terminal-area').appendChild(container);
      state.sessions.set(id, {
        meta: {
          label: 'Memda Alias Dedupe',
          cwd: '/tmp/memda-alias-dedupe',
          type: 'memda',
          agentType: 'memda',
        },
        container,
        memdaState: null,
      });
      if (Array.isArray(state.tabOrder) && !state.tabOrder.includes(id)) state.tabOrder.push(id);
      window.MemdaSession.invalidateModelCache();
      window.MemdaSession.renderSession(id);
      window.activateTab(id);
    }, sessionId);

    await page.locator(`.memda-model-picker-btn[data-session-id="${sessionId}"]`).first().click();
    const popover = page.locator('.memda-model-popover');
    await expect(popover.locator('.memda-model-row', { hasText: 'Claude Haiku 4.5' })).toHaveCount(1);
    await expect(popover).toContainText('6 routes');
    await expect(popover.locator('.memda-model-row', { hasText: 'Claude 3.5 Haiku' })).toHaveCount(1);

    await popover.locator('.memda-model-search').fill('openrouter');
    await expect(popover.locator('.memda-model-row', { hasText: 'Claude Haiku 4.5' })).toHaveCount(1);
    await expect(popover).not.toContainText('@openrouter/anthropic');
  });

  // The coding catalog is a paged list. Two one-model pages; the first model has 12 routes
  // (the old server capped route objects at 8), the 12th served by "zeta-gateway".
  function pagedPickerCatalog() {
    const route = (n) => ({ model_id: 'claude-haiku-4-5', provider_id: 'gw-' + n, provider_name: n === 12 ? 'zeta-gateway' : 'gateway ' + n, connection_kind: 'portkey' });
    const row = (id, name, routes) => ({
      id: 'anthropic|' + id, catalog_id: 'anthropic|' + id, model_id: id, display_name: name,
      provider_type: 'anthropic', provider_name: 'Claude', capabilities: ['chat', 'tools', 'code'],
      coding_capable: true, selectable: true, route_mode: 'policy', route_connection_kind: 'direct',
      live_available: true, source: 'live+registry', enabled: 1, route_count: routes.length, routes,
    });
    return {
      source: 'catalog', generated_at: '2026-09-30T12:00:00.000Z', providers: [], counts: { models: 2, providers: 1, configured_routes: 13, live: 2 },
      models: [row('claude-haiku-4-5', 'Claude Haiku 4.5', Array.from({ length: 12 }, (_, i) => route(i + 1))), row('claude-sonnet-4-6', 'Claude Sonnet 4.6', [route(1)])],
    };
  }

  async function mountPickerSession(page, sessionId) {
    await openCTM(page);
    await page.evaluate((id) => {
      const state = window._ctmState;
      const container = document.createElement('div');
      container.className = 'memda-session';
      container.id = 'memda-session-' + id;
      document.getElementById('terminal-area').appendChild(container);
      state.sessions.set(id, { meta: { label: 'Memda Paged Catalog', cwd: '/tmp/memda-paged', type: 'memda', agentType: 'memda' }, container, memdaState: null });
      if (Array.isArray(state.tabOrder) && !state.tabOrder.includes(id)) state.tabOrder.push(id);
      window.MemdaSession.invalidateModelCache();
      window.MemdaSession.renderSession(id);
      window.activateTab(id);
    }, sessionId);
    await page.locator(`.memda-model-picker-btn[data-session-id="${sessionId}"]`).first().click();
  }

  test('model picker lists every page of the coding catalog and finds a route past the eighth', async ({ page }) => {
    const urls = [];
    await page.route('**/api/models/coding-catalog**', async (route) => {
      urls.push(route.request().url());
      await fulfillPagedCodingCatalog(route, pagedPickerCatalog(), { pageSize: 1 });
    });
    await mountPickerSession(page, 'memda-paged-catalog-ui');
    const popover = page.locator('.memda-model-popover');
    await expect(popover.locator('.memda-model-row', { hasText: 'Claude Haiku 4.5' })).toHaveCount(1);
    await expect(popover.locator('.memda-model-row', { hasText: 'Claude Sonnet 4.6' })).toHaveCount(1);
    // (other loaders on the page, e.g. the Models tab, may add walks; the unit tests pin exact counts)
    expect(urls.length).toBeGreaterThanOrEqual(2);
    expect(urls.every((u) => new URL(u).searchParams.has('page_size'))).toBe(true);
    expect(urls.some((u) => new URL(u).searchParams.get('page_token') === 'o1')).toBe(true);
    await popover.locator('.memda-model-search').fill('zeta-gateway');
    await expect(popover.locator('.memda-model-row', { hasText: 'Claude Haiku 4.5' })).toHaveCount(1);
    await expect(popover.locator('.memda-model-row', { hasText: 'Claude Sonnet 4.6' })).toHaveCount(0);
  });

  test('a catalog that changes mid-walk is re-walked once; a second invalid_page_token shows the error state', async ({ page }) => {
    let invalidLeft = 1; // page-token requests answered with invalid_page_token before serving normally
    let requests = 0;
    await page.route('**/api/models/coding-catalog**', async (route) => {
      requests += 1;
      if (new URL(route.request().url()).searchParams.get('page_token') && invalidLeft > 0) {
        invalidLeft -= 1;
        await route.fulfill({ status: 400, contentType: 'application/json', body: JSON.stringify({ error: 'page token is no longer valid', code: 'invalid_page_token' }) });
        return;
      }
      await fulfillPagedCodingCatalog(route, pagedPickerCatalog(), { pageSize: 1 });
    });
    await mountPickerSession(page, 'memda-paged-restart-ui');
    const popover = page.locator('.memda-model-popover');
    await expect(popover.locator('.memda-model-row', { hasText: 'Claude Sonnet 4.6' })).toHaveCount(1);
    expect(requests).toBeGreaterThanOrEqual(4); // page 1, bad page 2, page 1 again, page 2

    invalidLeft = Infinity; // every later page-2 request is invalid: the restart fails too
    requests = 0;
    await popover.getByRole('button', { name: 'Refresh' }).click();
    await expect(popover).toContainText('Could not load model catalog');
    await expect(popover).toContainText('page token is no longer valid');
    expect(requests).toBeGreaterThanOrEqual(4);
  });

  test('model picker falls back to coding-availability when the paged catalog is 404', async ({ page }) => {
    await page.route('**/api/models/coding-catalog**', (route) => route.fulfill({ status: 404, contentType: 'application/json', body: JSON.stringify({ error: 'not_found' }) }));
    await page.route('**/api/models/coding-availability**', (route) => route.fulfill({
      status: 200, contentType: 'application/json', body: JSON.stringify(pagedPickerCatalog()),
    }));
    await mountPickerSession(page, 'memda-paged-fallback-ui');
    const popover = page.locator('.memda-model-popover');
    await expect(popover.locator('.memda-model-row', { hasText: 'Claude Haiku 4.5' })).toHaveCount(1);
    await expect(popover.locator('.memda-model-row', { hasText: 'Claude Sonnet 4.6' })).toHaveCount(1);
  });

  test('manual Kimi selection sends provider-native model id', async ({ page }) => {
    await page.route('**/api/models/coding-catalog**', async (route) => {
      await fulfillPagedCodingCatalog(route, {
          source: 'catalog',
          generated_at: '2026-05-19T12:00:00.000Z',
          providers: [{ id: 'moonshot-default', type: 'moonshot', status: 'not_checked', coding_count: 1 }],
          counts: { models: 1, providers: 1, configured_routes: 1, live: 0 },
          models: [{
            id: 'moonshot|kimi-k2.6',
            catalog_id: 'moonshot|kimi-k2.6',
            provider_id: 'moonshot-default',
            model_id: 'kimi-k2.6',
            display_name: 'Kimi K2.6',
            provider_type: 'moonshot',
            provider_name: 'Kimi',
            capabilities: ['chat', 'tools', 'code'],
            coding_capable: true,
            selectable: true,
            route_mode: 'policy',
            route_policy: 'auto',
            route_provider_id: 'moonshot-default',
            route_connection_kind: 'direct',
            preferred_registry_id: 'moonshot-default:kimi-k2.6',
            availability_state: 'configured',
            reasoning_control: {
              mode: 'binary',
              default_value: null,
              default_label: 'Model default',
              native_default: 'on',
              coding_default_value: 'on',
              coding_default_label: 'Coding default (On)',
              override_supported: true,
              values: [{ value: 'off', label: 'Off' }, { value: 'on', label: 'On' }],
            },
            source: 'catalog',
            enabled: 1,
          }],
        });
    });

    await openCTM(page);

    const sessionId = 'memda-kimi-routing-ui';
    await page.evaluate((id) => {
      window.__memdaSent = [];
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
          if (msg.type === 'memda-message') {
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
          label: 'Memda Kimi Routing',
          cwd: '/tmp/memda-kimi-routing',
          type: 'memda',
          agentType: 'memda',
          model_id: 'kimi-k2.6',
          model_provider: 'moonshot',
          reasoning_effort: 'high',
        },
        container,
        memdaState: null,
      });
      if (Array.isArray(state.tabOrder) && !state.tabOrder.includes(id)) state.tabOrder.push(id);
      window.MemdaSession.invalidateModelCache();
      window.MemdaSession.renderSession(id);
      window.activateTab(id);
    }, sessionId);

    await page.locator(`.memda-model-picker-btn[data-session-id="${sessionId}"]`).first().click();
    await expect(page.locator('.memda-model-popover')).toContainText('Kimi K2.6');
    await expect(page.locator('.memda-model-config-title')).toHaveText('Kimi K2.6');
    await expect(page.locator('.memda-model-effort-choice.selected')).toHaveText('On · coding default');
    const desktopPanes = await page.locator('.memda-model-panes').evaluate((el) => getComputedStyle(el).gridTemplateColumns.split(' ').length);
    expect(desktopPanes).toBe(2);
    await page.locator('.memda-model-row', { hasText: 'Kimi K2.6' }).first().click();
    await expect(page.locator('.memda-model-config-title')).toHaveText('Kimi K2.6');
    await expect(page.locator('.memda-model-effort-choice.selected')).toHaveText('On · coding default');
    await expect.poll(async () => page.evaluate(() => window.__memdaModelChanges.length)).toBe(0);
    await page.locator('.memda-model-effort-choice', { hasText: 'On' }).click();
    await page.setViewportSize({ width: 620, height: 760 });
    const mobileGeometry = await page.locator('.memda-model-popover').evaluate((popover) => {
      const list = popover.querySelector('.memda-model-list').getBoundingClientRect();
      const config = popover.querySelector('.memda-model-config').getBoundingClientRect();
      return {
        configBelowList: config.top >= list.bottom - 1,
        noHorizontalOverflow: popover.scrollWidth <= popover.clientWidth + 1,
      };
    });
    expect(mobileGeometry).toEqual({ configBelowList: true, noHorizontalOverflow: true });
    await page.locator('.memda-model-apply').click();
    // Apply waits for the server's model-change-result verdict; the picker closes only after an ok verdict,
    // so wait for that before anything depends on the applied (pinned) state.
    await expect(page.locator('.memda-model-popover')).toHaveCount(0);
    await expect(page.locator('.memda-model-picker-label').first()).toContainText('K2.6');

    await expect.poll(async () => page.evaluate(() => window.__memdaModelChanges.length)).toBe(1);
    const changed = await page.evaluate(() => window.__memdaModelChanges[0]);
    expect(changed.type).toBe('model-change');
    expect(changed.agent_type).toBe('memda');
    expect(changed.model_id).toBe('kimi-k2.6');
    expect(changed.model_provider).toBe('moonshot');
    expect(changed.model_registry_id).toBe('');
    expect(changed.model_provider_id).toBe('');
    expect(changed.model_route_mode).toBe('policy');
    expect(changed.scope).toBe('session');
    expect(changed.pinned).toBe(true);
    expect(changed.reasoning_effort).toBe('on');

    await page.locator(`#memda-session-${sessionId} .memda-input`).fill('Continue with this model.');
    await page.locator(`#memda-session-${sessionId} .memda-input`).press('Enter');

    await expect.poll(async () => page.evaluate(() => window.__memdaSent.length)).toBe(1);
    const sent = await page.evaluate(() => window.__memdaSent[0]);
    expect(sent.model).toBe('kimi-k2.6');
    expect(sent.provider).toBe('moonshot');
    expect(sent.modelPinned).toBe(true);
    expect(sent.model).not.toContain('moonshot-default:');
  });

  test('restored pinned Memda model remains pinned for the next send', async ({ page }) => {
    await openCTM(page);

    const sessionId = 'memda-restored-pinned-model-ui';
    await page.evaluate((id) => {
      window.__memdaSent = [];
      const state = window._ctmState;
      const originalSend = state.ws.send.bind(state.ws);
      state.ws.send = (payload) => {
        try {
          const msg = JSON.parse(String(payload));
          if (msg.type === 'memda-message') {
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
          label: 'Memda Restored Pinned Model',
          cwd: '/tmp/memda-restored-pinned-model',
          type: 'memda',
          agentType: 'memda',
          model_id: 'kimi-k2.6',
          model_provider: 'moonshot',
          model_registry_id: 'moonshot-default:kimi-k2.6',
          model_pinned: true,
        },
        container,
        memdaState: null,
      });
      if (Array.isArray(state.tabOrder) && !state.tabOrder.includes(id)) state.tabOrder.push(id);
      window.MemdaSession.renderSession(id);
      window.activateTab(id);
    }, sessionId);

    await expect(page.locator(`.memda-model-picker-btn[data-session-id="${sessionId}"]`).first()).toHaveAttribute('title', /Kimi/i);
    await expect(page.locator(`.memda-model-picker-btn[data-session-id="${sessionId}"] .memda-model-picker-label`).first()).toContainText(/k2\.6/i);

    await page.locator(`#memda-session-${sessionId} .memda-input`).fill('Continue with the same session model.');
    await page.locator(`#memda-session-${sessionId} .memda-input`).press('Enter');

    await expect.poll(async () => page.evaluate(() => window.__memdaSent.length)).toBe(1);
    const sent = await page.evaluate(() => window.__memdaSent[0]);
    expect(sent.model).toBe('kimi-k2.6');
    expect(sent.provider).toBe('moonshot');
    expect(sent.modelPinned).toBe(true);
    expect(sent.allowProviderFallback).toBe(false);
  });

  test('restored Anthropic @default alias sends canonical model id', async ({ page }) => {
    await openCTM(page);

    const sessionId = 'memda-restored-anthropic-default-alias-ui';
    await page.evaluate((id) => {
      window.__memdaSent = [];
      const state = window._ctmState;
      const originalSend = state.ws.send.bind(state.ws);
      state.ws.send = (payload) => {
        try {
          const msg = JSON.parse(String(payload));
          if (msg.type === 'memda-message') {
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
          label: 'Memda Anthropic Alias',
          cwd: '/tmp/memda-anthropic-alias',
          type: 'memda',
          agentType: 'memda',
          model_id: 'claude-opus-4-7@default',
          model_provider: 'anthropic',
          model_registry_id: 'anthropic-default:claude-opus-4-7@default',
          model_pinned: true,
        },
        container,
        memdaState: null,
      });
      if (Array.isArray(state.tabOrder) && !state.tabOrder.includes(id)) state.tabOrder.push(id);
      window.MemdaSession.renderSession(id);
      window.activateTab(id);
    }, sessionId);

    await expect(page.locator(`.memda-model-picker-btn[data-session-id="${sessionId}"]`).first()).toHaveAttribute('title', /Claude/i);
    await expect(page.locator(`.memda-model-picker-btn[data-session-id="${sessionId}"] .memda-model-picker-label`).first()).not.toContainText('@default');

    await page.locator(`#memda-session-${sessionId} .memda-input`).fill('test');
    await page.locator(`#memda-session-${sessionId} .memda-input`).press('Enter');

    await expect.poll(async () => page.evaluate(() => window.__memdaSent.length)).toBe(1);
    const sent = await page.evaluate(() => window.__memdaSent[0]);
    expect(sent.model).toBe('claude-opus-4-7');
    expect(sent.provider).toBe('anthropic');
    expect(sent.modelPinned).toBe(true);
    expect(sent.allowProviderFallback).toBe(false);
  });
});
