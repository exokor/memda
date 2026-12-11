// @ts-check

const { test, expect } = require('@playwright/test');
const { fulfillPagedCodingCatalog } = require('../helpers/paged-registry');
const { openCTM, installRenderIsolation } = require('../helpers/terminal-helpers');
const { installMemdaHistoryAdmission, swallowMemdaHistoryRequests } = require('../helpers/memda-history');
installRenderIsolation(test);

test.describe('Memda durable permission history', () => {
  test.beforeEach(async ({ page }) => {
    await installMemdaHistoryAdmission(page);
    await swallowMemdaHistoryRequests(page);
    await page.route('**/api/models/coding-catalog**', async (route) => {
      await fulfillPagedCodingCatalog(route, { source: 'catalog', models: [], providers: [], counts: {} });
    });
    await page.route('**/api/memda/chat/branches**', async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ data: { head_uuid: '' } }),
      });
    });
    await openCTM(page);
  });

  test('an expired historical permission is disabled and no longer appears active', async ({ page }) => {
    const sessionId = 'memda-expired-permission';
    await page.evaluate((id) => {
      const state = window._ctmState;
      const container = document.createElement('div');
      container.className = 'memda-session';
      container.id = 'memda-session-' + id;
      document.getElementById('terminal-area').appendChild(container);
      state.sessions.set(id, {
        meta: {
          label: 'Memda Permission History',
          cwd: '/tmp/memda-permission-history',
          type: 'memda',
          agentType: 'memda',
          chatSessionId: 'chat-' + id,
        },
        container,
        memdaState: null,
      });
      state.tabOrder.push(id);
      window.MemdaSession.renderSession(id);
      window.activateTab(id);
      window.MemdaSession.markHistoryLoading(id, 'permission-history-fixture');
      window.__admitMemdaHistory({
        id,
        messages: [{
          role: 'assistant',
          content: 'Permission required: run_shell',
          uuid: 'permission-history-expired',
          historyRowUuid: 'permission-history-expired',
          timestamp: '2026-07-11T23:46:55.389Z',
          metadata: {
            permission: {
              permId: 'perm_orphan',
              tool: 'run_shell',
              command: 'node check.js',
              reason: 'Requires approval',
              status: 'expired',
              decision: '',
              source: 'newer-turn',
            },
          },
        }],
      });
    }, sessionId);

    const card = page.locator('#memda-perm-perm_orphan');
    await expect(card).toHaveClass(/memda-perm-audit/);
    await expect(card).toContainText('Approval expired');
    await expect(card.locator('button')).toHaveCount(0);
  });

  test('a current approval is actionable only in compact WORK and absent from response history', async ({ page }) => {
    const sessionId = 'memda-current-permission-owner';
    const permId = 'perm_current_owner';
    const command = `python3 -c "print('fixture')"`;
    await page.evaluate(({ id, permissionId, shellCommand }) => {
      const state = window._ctmState;
      const container = document.createElement('div');
      container.className = 'memda-session';
      container.id = 'memda-session-' + id;
      document.getElementById('terminal-area').appendChild(container);
      state.sessions.set(id, {
        meta: {
          label: 'Memda Current Permission', cwd: '/tmp/memda-current-permission',
          type: 'memda', agentType: 'memda', chatSessionId: 'chat-' + id,
        },
        container,
        memdaState: null,
      });
      state.tabOrder.push(id);
      window.MemdaSession.renderSession(id);
      window.activateTab(id);
      const ws = window.MemdaSession.getState(id);
      ws.isGenerating = true;
      window.MemdaSession.handleWorkState({
        id,
        state: {
          active: [{
            kind: 'tool', name: 'run_shell', status: 'awaiting_permission',
            summary: 'Awaiting approval: ' + shellCommand,
            metadata: {
              permId: permissionId, approvalOptions: ['allow_once', 'deny'],
              state: 'awaiting_user', stateRevision: 1,
            },
          }, { kind: 'turn', status: 'running', summary: 'Memda coding turn' }],
          recent: [],
          counts: { awaitingPermission: 1, running: 1 },
        },
      });
      window.MemdaSession.markHistoryLoading(id, 'permission-current-fixture');
      window.__admitMemdaHistory({
        id,
        historyRequestId: ws.historyRequestId,
        messages: [{
          role: 'user', content: 'Inspect the fixture', uuid: 'prompt-current-owner',
          timestamp: '2026-08-10T20:00:00.000Z',
        }, {
          role: 'assistant', content: 'Permission required: run_shell',
          uuid: 'permission-current-owner', parentUuid: 'prompt-current-owner',
          timestamp: '2026-08-10T20:00:01.000Z',
          metadata: { permission: {
            schemaVersion: 2, status: 'pending', permId: permissionId,
            tool: 'run_shell', command: shellCommand,
            approvalOptions: ['allow_once', 'deny'],
          } },
        }],
      });
    }, { id: sessionId, permissionId: permId, shellCommand: command });

    await expect(page.locator(`#memda-perm-${permId}`)).toHaveCount(0);
    await expect(page.locator(`#memda-session-${sessionId} .memda-workbar-perm-btn`)).toHaveText(['Allow once', 'Deny']);
    await expect(page.locator(`#memda-session-${sessionId} .memda-turn-response-meta`)).toHaveText('Waiting…');
    const visibleOccurrences = await page.locator(`#memda-session-${sessionId}`).evaluate((root, expected) => {
      return (root.innerText.match(new RegExp(expected.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'g')) || []).length;
    }, command);
    expect(visibleOccurrences).toBe(1);
  });

  test('schema-v2 degraded permission stays actionable without offering standing authority', async ({ page }) => {
    const sessionId = 'memda-degraded-permission';
    await page.evaluate((id) => {
      const state = window._ctmState;
      const container = document.createElement('div');
      container.className = 'memda-session';
      container.id = 'memda-session-' + id;
      document.getElementById('terminal-area').appendChild(container);
      state.sessions.set(id, {
        meta: {
          label: 'Memda Degraded Permission',
          cwd: '/tmp/memda-degraded-permission',
          type: 'memda',
          agentType: 'memda',
          chatSessionId: 'chat-' + id,
        },
        container,
        memdaState: null,
      });
      state.tabOrder.push(id);
      window.MemdaSession.renderSession(id);
      window.activateTab(id);
      window.MemdaSession.getState(id).isGenerating = true;
      window.MemdaSession.markHistoryLoading(id, 'permission-history-fixture');
      window.__admitMemdaHistory({
        id,
        messages: [{
          role: 'assistant',
          content: 'Permission required: run_shell',
          uuid: 'permission-history-degraded',
          historyRowUuid: 'permission-history-degraded',
          timestamp: '2026-08-09T20:00:00.000Z',
          metadata: {
            permission: {
              schemaVersion: 2,
              permId: 'perm_degraded',
              toolCallId: 'tool-degraded',
              permissionContextId: 'context-degraded',
              turnId: 'turn-degraded',
              tool: 'run_shell',
              command: 'npm test',
              reason: 'CTM permission verifier unavailable',
              risk: 'Memda policy',
              degraded: true,
              degradedReason: 'bridge_unreachable',
              approvalOptions: ['allow_once', 'deny'],
              status: 'pending',
            },
          },
        }],
      });
    }, sessionId);

    const card = page.locator('#memda-perm-perm_degraded');
    await expect(card).toBeVisible();
    await expect(card).toContainText('Permission Required');
    await expect(card).toContainText('Degraded policy check');
    await expect(card).toContainText('Policy service degraded: bridge_unreachable');
    await expect(card.locator('.memda-perm-actions button')).toHaveCount(2);
    await expect(card.locator('.memda-perm-actions button')).toHaveText(['Allow once', 'Deny']);
    await expect(card).not.toContainText('Always in project');
    await expect(card).not.toContainText('Always for me');
  });

  test('schema-v2 history recovers actions from its canonical intent', async ({ page }) => {
    const sessionId = 'memda-intent-permission';
    await page.evaluate((id) => {
      const state = window._ctmState;
      const container = document.createElement('div');
      container.className = 'memda-session';
      container.id = 'memda-session-' + id;
      document.getElementById('terminal-area').appendChild(container);
      state.sessions.set(id, {
        meta: {
          label: 'Memda Intent Permission', cwd: '/tmp/memda-intent-permission',
          type: 'memda', agentType: 'memda', chatSessionId: 'chat-' + id,
        },
        container,
        memdaState: null,
      });
      state.tabOrder.push(id);
      window.MemdaSession.renderSession(id);
      window.activateTab(id);
      window.MemdaSession.getState(id).isGenerating = true;
      window.MemdaSession.markHistoryLoading(id, 'permission-intent-fixture');
      window.__admitMemdaHistory({
        id,
        messages: [{
          role: 'assistant', content: 'Permission required: run_shell',
          uuid: 'permission-history-intent',
          historyRowUuid: 'permission-history-intent', timestamp: '2026-08-10T20:00:00.000Z',
          metadata: { permission: {
            schemaVersion: 2, permId: 'perm_intent', tool: 'run_shell', command: 'custom-command',
            reason: 'Requires approval', approvalOptions: [], status: 'pending',
            intent: { approvalOptions: ['allow_once', 'deny'] },
          } },
        }],
      });
    }, sessionId);

    const card = page.locator('#memda-perm-perm_intent');
    await expect(card).toBeVisible();
    await expect(card.locator('.memda-perm-actions button')).toHaveText(['Allow once', 'Deny']);
    await expect(card).not.toContainText('Protocol error');
  });

  test('schema-v2 reply carries immutable identity and never renders forwarding as approved', async ({ page }) => {
    const sessionId = 'memda-v2-permission';
    let permissionRequest = null;
    await page.route('**/api/sessions/**/permissions/**/resolutions', async (route) => {
      permissionRequest = route.request().postDataJSON();
      await route.fulfill({
        status: 202,
        contentType: 'application/json',
        body: JSON.stringify({
          ok: true, status: 202, state: 'forwarding', code: 'permission_forward_pending',
          requestId: 'perm_v2', resolutionId: permissionRequest.resolutionId,
          action: permissionRequest.action, retryable: true,
        }),
      });
    });
    const intent = {
      intentHash: 'intent-v2',
      revision: 1,
      permissionContextId: 'context-v2',
      ctmSessionId: sessionId,
      memdaSessionId: 'memda-v2',
      turnId: 'turn-v2',
      toolCallId: 'tool-v2',
      actionHash: 'action-v2',
      planHash: 'plan-v2',
    };
    await page.evaluate(({ id, permissionIntent }) => {
      const state = window._ctmState;
      const container = document.createElement('div');
      container.className = 'memda-session';
      container.id = 'memda-session-' + id;
      document.getElementById('terminal-area').appendChild(container);
      state.sessions.set(id, {
        meta: {
          label: 'Memda V2 Permission', cwd: '/tmp/memda-v2-permission',
          type: 'memda', agentType: 'memda', chatSessionId: 'chat-' + id,
        },
        container,
        memdaState: null,
      });
      state.tabOrder.push(id);
      window.MemdaSession.renderSession(id);
      window.activateTab(id);
      window.MemdaSession.getState(id).isGenerating = true;
      window.MemdaSession.markHistoryLoading(id, 'permission-v2-fixture');
      window.__admitMemdaHistory({
        id,
        messages: [{
          role: 'assistant', content: 'Permission required: run_shell',
          uuid: 'permission-history-v2',
          historyRowUuid: 'permission-history-v2', timestamp: '2026-08-09T20:00:00.000Z',
          metadata: { permission: {
            schemaVersion: 2, permId: 'perm_v2', tool: 'run_shell', command: 'npm test',
            reason: 'Requires approval', approvalOptions: ['allow_once', 'deny'],
            status: 'pending', intent: permissionIntent,
          } },
        }],
      });
      window.__permissionFrames = [];
      // Record the page's outbound frames WITHOUT swallowing them (the repo idiom, e.g.
      // geometry-forced-ack-loop.spec.js:16-17): `killTrackedSessions`' teardown probe in
      // helpers/terminal-helpers.js asks the server for its session list over this same socket, so a
      // send stub that never forwards would leave the afterEach waiting on a reply that can never
      // arrive until the test timeout.
      const originalSend = state.ws.send.bind(state.ws);
      state.ws.send = (frame) => {
        window.__permissionFrames.push(JSON.parse(frame));
        return originalSend(frame);
      };
    }, { id: sessionId, permissionIntent: intent });

    const card = page.locator('#memda-perm-perm_v2');
    await page.setViewportSize({ width: 390, height: 844 });
    await card.scrollIntoViewIfNeeded();
    await expect(page.locator('#memda-composer-persist-' + sessionId)).toBeVisible();
    const controlsFit = await card.locator('.memda-perm-actions button').evaluateAll((buttons) => buttons.every((button) => {
      const rect = button.getBoundingClientRect();
      return rect.left >= 0 && rect.right <= window.innerWidth && rect.width > 0 && rect.height > 0;
    }));
    expect(controlsFit).toBe(true);
    await page.setViewportSize({ width: 1440, height: 1000 });
    await card.getByRole('button', { name: 'Allow once' }).click();
    await expect(card).toHaveAttribute('data-status', 'resolving');
    await expect(card).not.toHaveClass(/resolved/);

    await expect.poll(() => permissionRequest).not.toBeNull();
    expect(permissionRequest.resolutionId).toBeTruthy();
    expect(permissionRequest.schemaVersion).toBe(3);
    expect(permissionRequest.ctmViewSessionId).toBe(sessionId);
    expect(permissionRequest.expectedStateRevision).toBe(1);
    expect(permissionRequest.expected).toBeUndefined();
    expect(permissionRequest.command).toBeUndefined();
    expect(permissionRequest.action).toBe('allow_once');
    expect(await page.evaluate(() => window.__permissionFrames.filter((frame) => (
      frame?.type === 'memda-permission-reply' || frame?.type === 'memda-permission-resolution'
    )).length)).toBe(0);

    await page.evaluate(() => window.MemdaSession.handlePermissionAck({
      permId: 'perm_v2', status: 'forwarding', decision: 'allow_once',
    }));
    await expect(card).toHaveAttribute('data-pending', 'Applying approval…');
    await expect(card).not.toHaveClass(/resolved/);
    // The forwarding ack above is applied synchronously by handlePermissionAck
    // (public/js/memda-session.js:13291-13297 sets perm-pending/data-pending for the 'forwarding'
    // status and leaves the buttons alone -- it is the click that left them `pending`), and nothing
    // in this verdict reads the gap the old 1.1 s sleep opened, so poll the control's own
    // non-actionable state instead.
    await expect(card.getByRole('button', { name: 'Allow once' })).toBeDisabled();

    await page.evaluate(() => window.MemdaSession.handlePermissionAck({
      permId: 'perm_v2', status: 'stale', decision: 'allow_once',
    }));
    await expect(card).toHaveClass(/perm-expired/);
    await expect(card).toHaveAttribute('data-resolved', 'Approval request changed — Continue run to retry.');
  });
});
