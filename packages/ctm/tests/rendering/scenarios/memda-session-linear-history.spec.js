// @ts-check

const { test, expect } = require('@playwright/test');
const path = require('node:path');
const { fulfillPagedCodingCatalog } = require('../helpers/paged-registry');
const { openCTM, installRenderIsolation } = require('../helpers/terminal-helpers');
installRenderIsolation(test);

function projection(sessionId) {
  return {
    session: { id: `chat-${sessionId}`, title: 'Linear history' },
    turns: [
      {
        id: 'turn-1',
        prompt: 'First prompt',
        source_message_id: 'user-1',
        created_at: '2026-07-14T16:00:00.000Z',
        attempts: [{
          id: 'attempt-1', attempt_no: 1, status: 'completed', response: 'First answer',
          source_message_id: 'assistant-1', model_id: 'model-a', provider: 'anthropic',
          created_at: '2026-07-14T16:00:01.000Z',
        }],
      },
      {
        id: 'turn-2',
        parent_turn_id: 'turn-1',
        prompt: 'Second prompt',
        source_message_id: 'user-2',
        created_at: '2026-07-14T16:01:00.000Z',
        attempts: [
          {
            id: 'attempt-2a', attempt_no: 1, status: 'failed', error: 'Provider timeout',
            response: 'Partial answer', source_message_id: 'assistant-2a', model_id: 'model-a',
            provider: 'anthropic', created_at: '2026-07-14T16:01:01.000Z',
          },
          {
            id: 'attempt-2b', attempt_no: 2, status: 'completed', response: 'Second answer',
            source_message_id: 'assistant-2b', model_id: 'model-b', provider: 'openai',
            created_at: '2026-07-14T16:01:02.000Z',
          },
        ],
      },
      {
        id: 'turn-3',
        parent_turn_id: 'turn-2',
        prompt: 'Third prompt stays visible',
        source_message_id: 'user-3',
        created_at: '2026-07-14T16:02:00.000Z',
        attempts: [{
          id: 'attempt-3', attempt_no: 1, status: 'completed', response: 'Third answer',
          source_message_id: 'assistant-3', model_id: 'model-b', provider: 'openai',
          created_at: '2026-07-14T16:02:01.000Z',
        }],
      },
    ],
  };
}

async function installCanonicalRoutes(page, sessionId, options = {}) {
  const serverProjection = options.sharedProjection || projection(sessionId);
  await page.evaluate(({ id, data }) => {
    window.__linearProjection = data;
    window.__linearRequests = [];
    window.__linearGets = [];
    window.__linearSent = [];
    window.__linearSessionId = id;
  }, { id: sessionId, data: serverProjection });

  await page.route(`**/api/memda/conversations/chat-${sessionId}**`, async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    const suffix = url.pathname.slice(url.pathname.indexOf(`/conversations/chat-${sessionId}`)
      + `/conversations/chat-${sessionId}`.length);
    if (request.method() === 'GET') {
      await page.evaluate((entry) => window.__linearGets.push(entry), suffix);
    }
    if (request.method() === 'GET' && suffix.endsWith('/purge-readiness')) {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        headers: { 'Cache-Control': 'no-store' },
        body: JSON.stringify({ ready: true, absent: false, reasons: [] }),
      });
      return;
    }
    if (request.method() === 'GET'
        && (suffix === '/context' || suffix === '/context-generations')
        && Number(options.diagnosticsFailures || 0) > 0) {
      options.diagnosticsFailures -= 1;
      await route.fulfill({
        status: 503,
        contentType: 'application/json',
        body: JSON.stringify({ error: 'diagnostics temporarily unavailable' }),
      });
      return;
    }
    if (request.method() === 'POST') {
      const body = request.postDataJSON();
      await page.evaluate((entry) => window.__linearRequests.push(entry), { suffix, method: request.method(), body });
      if (suffix.endsWith('/purge-intents')) {
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          headers: { ETag: '"generation-1"', 'Cache-Control': 'no-store' },
          body: JSON.stringify({
            intentId: 'linear-purge-intent',
            impact: { versions: 1, responses: 2, laterTurns: 1, attachments: 0 },
          }),
        });
        return;
      }
      if (suffix === '/fork') {
        await route.fulfill({
          status: 201,
          contentType: 'application/json',
          body: JSON.stringify({ data: {
            id: 'chat-linear-child', ctmSessionId: 'linear-child', chatSessionId: 'chat-linear-child',
            cwd: '/tmp/linear-child', title: 'Linear child',
            replacementSourceMessageId: body.replacement_source_message_id || '',
          } }),
        });
        return;
      }
    }
    if (request.method() === 'DELETE' && /\/prompts\/[^/]+$/.test(suffix)) {
      await page.evaluate((entry) => window.__linearRequests.push(entry), {
        suffix,
        method: request.method(),
        body: request.postData(),
        headers: request.headers(),
      });
      if (options.deleteGate) await options.deleteGate;
      if (options.deleteFailure) {
        await route.fulfill({
          status: 503,
          contentType: 'application/json',
          body: JSON.stringify({
            code: 'backup_versions_unverified',
            error: 'Backup reset is temporarily blocked',
            remediation: ['backup_versions_unverified'],
            retryable: true,
          }),
        });
        return;
      }
      const sourceId = decodeURIComponent(suffix.split('/').at(-1));
      const selectedIndex = serverProjection.turns
        .findIndex((item) => item.source_message_id === sourceId);
      if (selectedIndex >= 0) serverProjection.turns.splice(selectedIndex);
      await page.evaluate((selectedSourceId) => {
        const selectedIndex = window.__linearProjection.turns
          .findIndex((item) => item.source_message_id === selectedSourceId);
        if (selectedIndex >= 0) window.__linearProjection.turns.splice(selectedIndex);
      }, sourceId);
      await route.fulfill({ status: 204, body: '' });
      return;
    }

    if (options.rawOnly && suffix === '') {
      await route.fulfill({ status: 404, contentType: 'application/json', body: JSON.stringify({ error: 'not materialized' }) });
      return;
    }

    let data;
    if (suffix === '/activity') {
      data = [{
        id: 'event-1', event_type: 'turn_deleted', entity_type: 'turn', entity_id: 'turn-2',
        created_at: '2026-07-14T16:03:00.000Z',
      }];
    } else if (suffix === '/context') {
      data = [{
        id: 'snapshot-1', attempt_id: 'attempt-2b', context_generation: 2,
        token_count: 42000, context_window: 200000, token_source: 'exact',
        model_registry_id: 'openai:model-b', provider_request_ref: 'request-42',
        messages: [{ role: 'user', content: 'Second prompt' }],
        created_at: '2026-07-14T16:01:01.000Z',
      }];
    } else if (suffix === '/context-generations') {
      data = [{
        id: 'generation-1', generation: 2, reason: 'automatic', summary: 'Earlier work',
        token_count: 12000, messages: [{ role: 'system', content: 'Earlier work' }],
        created_at: '2026-07-14T16:00:30.000Z',
      }];
    } else if (suffix === '/lineage') {
      data = {
        session: { id: `chat-${sessionId}`, title: 'Linear history' },
        parent: { id: 'chat-parent', title: 'Parent session' },
        children: [{ id: 'chat-child', title: 'Child session' }],
      };
    } else {
      data = serverProjection;
    }
    await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ data }) });
  });
}

async function mountSession(page, sessionId, options = {}) {
  await page.evaluate((id) => {
    const state = window._ctmState;
    window.__linearSurfacePrefs = [];
    const originalSend = state.ws.send.bind(state.ws);
    if (!state.ws.__linearWrapped) {
      state.ws.send = (payload) => {
        try {
          const message = JSON.parse(String(payload));
          if (message.type === 'memda-message' || message.type === 'memda-cancel') {
            window.__linearSent.push(message);
            return;
          }
          if (message.type === 'memda-history-request') {
            const messages = window.__linearProjection.turns.flatMap((turn) => {
              const attempt = turn.attempts.find((item) => item.status === 'completed') || turn.attempts.at(-1);
              return [
                {
                  role: 'user', content: turn.prompt, uuid: turn.source_message_id,
                  timestamp: Date.parse(turn.created_at) || Date.now(),
                },
                ...(attempt ? [{
                  role: 'assistant', content: attempt.response, uuid: attempt.source_message_id,
                  timestamp: Date.parse(attempt.created_at) || Date.now(),
                }] : []),
              ];
            });
            setTimeout(() => window.MemdaSession.handleHistory({
              id,
              messages,
              historyRequestId: message.historyRequestId,
            }), 0);
            return;
          }
          if (message.type === 'session-surface-preference') {
            window.__linearSurfacePrefs.push(message);
            return;
          }
        } catch {}
        return originalSend(payload);
      };
      state.ws.__linearWrapped = true;
    }
    const container = document.createElement('div');
    container.className = 'memda-session';
    container.id = `memda-session-${id}`;
    document.getElementById('terminal-area').appendChild(container);
    state.sessions.set(id, {
      meta: {
        label: 'Memda linear history', cwd: '/tmp/linear-history', type: 'memda', agentType: 'memda',
        chatSessionId: `chat-${id}`, model_id: 'model-b', model_provider: 'openai',
      },
      container,
      memdaState: null,
    });
    if (!state.tabOrder.includes(id)) state.tabOrder.push(id);
    window.MemdaSession.renderSession(id);
    window.activateTab(id);
    window.MemdaSession.handleHistory({
      id,
      messages: [
        { role: 'user', content: 'First prompt', uuid: 'user-1', timestamp: Date.now() - 6000 },
        { role: 'assistant', content: 'First answer', uuid: 'assistant-1', timestamp: Date.now() - 5000 },
        { role: 'user', content: 'Second prompt', uuid: 'user-2', timestamp: Date.now() - 4000 },
        { role: 'assistant', content: 'Second answer', uuid: 'assistant-2b', timestamp: Date.now() - 3000 },
        { role: 'user', content: 'Third prompt stays visible', uuid: 'user-3', timestamp: Date.now() - 2000 },
        { role: 'assistant', content: 'Third answer', uuid: 'assistant-3', timestamp: Date.now() - 1000 },
      ],
    });
  }, sessionId);
  await expect.poll(async () => page.evaluate(({ id, canonical }) => {
    const item = window._ctmState.sessions.get(id);
    return Boolean(item && item.memdaState && (canonical
      ? item.memdaState._canonicalProjectionLoaded
      : !item.memdaState._canonicalProjectionLoading));
  }, { id: sessionId, canonical: options.canonical !== false })).toBe(true);
}

test.describe('Memda canonical history projections', () => {
  test.describe.configure({ timeout: 120_000 });

  test.beforeEach(async ({ page }) => {
    await page.route('**/api/models/coding-catalog**', (route) => fulfillPagedCodingCatalog(route, { source: 'catalog', models: [], providers: [], counts: {} }));
    await openCTM(page);
  });

  test('renders one ordered conversation with attempts scoped to one response card', async ({ page }) => {
    const sessionId = 'linear-attempts';
    await installCanonicalRoutes(page, sessionId);
    await mountSession(page, sessionId);

    const prompts = page.locator(`#memda-messages-${sessionId} .memda-msg[data-memda-role="user"]`);
    const answers = page.locator(`#memda-messages-${sessionId} .memda-turn-answer`);
    await expect(prompts).toHaveCount(3);
    await expect(answers).toHaveCount(3);
    await expect(page.locator(`#memda-messages-${sessionId} .memda-branch-nav`)).toHaveCount(0);
    const picker = page.locator(`#memda-messages-${sessionId} .memda-attempt-picker`);
    await expect(picker).toHaveCount(1);
    await expect(picker).toHaveValue('attempt-2b');
    await page.locator(`#memda-messages-${sessionId} .memda-turn-responses`).nth(1).locator('summary').click();
    await expect(picker).toBeVisible();
    await picker.selectOption('attempt-2a');
    await expect(page.locator(`#memda-messages-${sessionId}`)).toContainText('Partial answer');
    await expect(page.locator(`#memda-messages-${sessionId}`)).toContainText('First answer');
    await expect(page.locator(`#memda-messages-${sessionId}`)).toContainText('Third answer');
    await expect(prompts).toHaveCount(3);
    await expect(answers).toHaveCount(3);
  });

  test('editing resends a sibling version in the same session and never calls fork', async ({ page }) => {
    const sessionId = 'linear-edit';
    await installCanonicalRoutes(page, sessionId);
    await mountSession(page, sessionId);

    const prompt = page.locator(`#memda-messages-${sessionId} .memda-msg[data-memda-role="user"]`).nth(1);
    await prompt.hover();
    await prompt.getByLabel('Edit and resend prompt').click();
    await expect(page.getByText('Resending creates a new version. Later messages stay available in the version switcher.')).toBeVisible();
    await page.locator(`#memda-session-${sessionId} .memda-edit-input`).fill('Edited second prompt');
    await page.locator(`#memda-session-${sessionId} .memda-edit-actions`).getByText('Send').click();

    await expect(page.locator(`#memda-messages-${sessionId}`)).toContainText('Edited second prompt');
    await expect(page.locator(`#memda-messages-${sessionId}`)).not.toContainText('Third prompt stays visible');
    const sent = await page.evaluate(() => window.__linearSent.at(-1));
    expect(sent).toMatchObject({
      text: 'Edited second prompt',
      branchEdit: true,
      forkedFromMessageId: 'user-2',
      parentUuid: 'assistant-1',
    });
    expect(await page.evaluate(() => window.__linearRequests.filter((entry) => entry.suffix === '/fork'))).toEqual([]);
    expect(await page.evaluate(() => window._ctmState.activeTab)).toBe(sessionId);
    await expect(page.locator(`#memda-session-${sessionId} .memda-edit-card`)).toHaveCount(0);
  });

  test('deleting a prompt hard-purges its dependent family with one action', async ({ page }) => {
    const sessionId = 'linear-delete';
    await installCanonicalRoutes(page, sessionId);
    await mountSession(page, sessionId);
    const prompt = page.locator(`#memda-messages-${sessionId} .memda-msg[data-memda-role="user"]`).nth(1);
    await prompt.hover();
    await prompt.getByLabel('Delete prompt').click();
    const dialog = page.getByRole('alertdialog', { name: 'Delete this prompt everywhere?' });
    await expect(dialog).toHaveAttribute('aria-modal', 'true');
    await expect(dialog).toHaveAttribute('aria-describedby', 'memda-purge-description');
    await expect(dialog.getByRole('button', { name: 'Cancel' })).toBeFocused();
    await expect(dialog).toContainText('Responses: 2');
    await expect(dialog).toContainText('Dependent messages: 1');
    await page.keyboard.press('Tab');
    await expect(dialog.getByRole('button', { name: 'Delete prompt everywhere' })).toBeFocused();
    await page.keyboard.press('Tab');
    await expect(dialog.getByRole('button', { name: 'Cancel' })).toBeFocused();
    await page.keyboard.press('Shift+Tab');
    await expect(dialog.getByRole('button', { name: 'Delete prompt everywhere' })).toBeFocused();
    await dialog.getByRole('button', { name: 'Delete prompt everywhere' }).click();

    await expect(page.locator(`#memda-messages-${sessionId}`)).not.toContainText('Second prompt');
    await expect(page.locator(`#memda-messages-${sessionId}`)).not.toContainText('Second answer');
    await expect(page.locator(`#memda-messages-${sessionId}`)).not.toContainText('Third prompt stays visible');
    await expect(page.locator(`#memda-messages-${sessionId}`)).toContainText('First prompt');
    await expect(page.locator('#memda-prompt-purge-announcer')).toHaveText('Prompt family deleted everywhere.');
    const request = await page.evaluate(() => window.__linearRequests
      .find((entry) => entry.method === 'DELETE'));
    expect(request.body).toBeNull();
    expect(request.headers['if-match']).toBe('"generation-1"');
    expect(request.headers['x-ctm-purge-intent']).toBe('linear-purge-intent');
    expect(request.headers['idempotency-key']).toBeTruthy();
    await page.locator(`#memda-session-${sessionId} .memda-session-inline-activity`).evaluate((node) => { node.open = true; });
    await expect(page.getByRole('button', { name: /Restore/ })).toHaveCount(0);
    await expect(page.getByRole('button', { name: /Erase/ })).toHaveCount(0);
  });

  test('a raw-only prompt delete shows one progress state while hard purge is pending', async ({ page }) => {
    const sessionId = 'linear-raw-delete';
    let releaseDelete;
    const deleteGate = new Promise((resolve) => { releaseDelete = resolve; });
    await installCanonicalRoutes(page, sessionId, { rawOnly: true, deleteGate });
    await mountSession(page, sessionId, { canonical: false });
    const prompt = page.locator(`#memda-messages-${sessionId} .memda-msg[data-memda-role="user"]`).nth(1);
    await prompt.hover();
    await prompt.getByLabel('Delete prompt').click();
    await page.getByRole('alertdialog', { name: 'Delete this prompt everywhere?' })
      .getByRole('button', { name: 'Delete prompt everywhere' }).click();

    const pending = page.locator(`#memda-messages-${sessionId} .memda-prompt-purge-progress`);
    await expect(pending).toHaveCount(1);
    await expect(pending).toHaveText('Deleting everywhere…');
    await expect(pending).toHaveAttribute('role', 'status');
    await expect(pending).toHaveAttribute('aria-atomic', 'true');
    await expect(page.locator('#memda-prompt-purge-announcer')).toHaveText('Deleting prompt family everywhere.');
    await expect.poll(() => page.evaluate(() => window.__linearRequests
      .filter((entry) => entry.method === 'DELETE').length)).toBe(1);
    const request = await page.evaluate(() => window.__linearRequests
      .find((entry) => entry.method === 'DELETE'));
    expect(request.body).toBeNull();

    releaseDelete();
    await expect(page.locator(`#memda-messages-${sessionId}`)).not.toContainText('Second prompt');
    await expect(page.locator(`#memda-messages-${sessionId}`)).toContainText('First prompt');
    await expect.poll(() => page.evaluate(() => window.__linearRequests
      .filter((entry) => entry.method === 'DELETE').length)).toBe(1);
  });

  test('an accepted retryable failure stays hidden and announces the blocked reason', async ({ page }) => {
    const sessionId = 'linear-blocked-delete';
    await installCanonicalRoutes(page, sessionId, { rawOnly: true, deleteFailure: true });
    await mountSession(page, sessionId, { canonical: false });
    const prompt = page.locator(`#memda-messages-${sessionId} .memda-msg[data-memda-role="user"]`).nth(1);
    await prompt.hover();
    await prompt.getByLabel('Delete prompt').click();
    await page.getByRole('alertdialog', { name: 'Delete this prompt everywhere?' })
      .getByRole('button', { name: 'Delete prompt everywhere' }).click();

    const blocked = page.locator(`#memda-messages-${sessionId} .memda-prompt-purge-progress`);
    await expect(blocked).toHaveText('Deletion paused. All backup versions cannot yet be verified absent');
    await expect(blocked).toHaveAttribute('role', 'status');
    await expect(page.locator(`#memda-messages-${sessionId}`)).not.toContainText('Second prompt');
    await expect(page.getByRole('button', { name: /Retry deletion/i })).toHaveCount(0);
    await expect(page.locator('#memda-prompt-purge-announcer')).toHaveText(
      'Prompt deletion paused. All backup versions cannot yet be verified absent. CTM will retry automatically.',
    );
  });

  test('generation change invalidates a stale second tab opened through a hosted client profile', async ({ page, context }) => {
    const sessionId = 'linear-remote-generation';
    const sharedProjection = projection(sessionId);
    await installCanonicalRoutes(page, sessionId, { sharedProjection });
    await mountSession(page, sessionId);

    const remotePage = await context.newPage();
    await remotePage.addInitScript(() => {
      localStorage.setItem('ctm.clientProfiles.v2', JSON.stringify({
        version: 2,
        profiles: [{
          id: 'hosted-test-primary',
          name: 'Hosted test primary',
          endpoint: window.location.origin,
          endpoints: [{ url: window.location.origin, via: 'hosted' }],
          kind: 'hosted',
          role: 'primary',
          expectedInstanceId: 'test-primary',
        }],
      }));
    });
    await remotePage.route('**/api/models/coding-catalog**', (route) => fulfillPagedCodingCatalog(route, { source: 'catalog', models: [], providers: [], counts: {} }));
    await openCTM(remotePage);
    await installCanonicalRoutes(remotePage, sessionId, { sharedProjection });
    await mountSession(remotePage, sessionId);
    await expect(remotePage.locator(`#memda-messages-${sessionId}`)).toContainText('Second prompt');
    expect(await remotePage.evaluate(() => window._activeSavedClientProfile()?.kind)).toBe('hosted');

    const prompt = page.locator(`#memda-messages-${sessionId} .memda-msg[data-memda-role="user"]`).nth(1);
    await prompt.hover();
    await prompt.getByLabel('Delete prompt').click();
    await page.getByRole('alertdialog', { name: 'Delete this prompt everywhere?' })
      .getByRole('button', { name: 'Delete prompt everywhere' }).click();
    await expect(page.locator(`#memda-messages-${sessionId}`)).not.toContainText('Second prompt');

    await remotePage.evaluate(({ id, serverProjection }) => {
      // Keep the rendered tab stale while the next history response comes from
      // the already-purged primary.
      window.__linearProjection = serverProjection;
      window.MemdaSession.handleContentGenerationChanged({
        sessionId: id,
        contentGeneration: 2,
        reason: 'prompt-purged',
      });
    }, { id: sessionId, serverProjection: sharedProjection });
    await expect(remotePage.locator(`#memda-messages-${sessionId}`)).not.toContainText('Second prompt');
    await expect(remotePage.locator(`#memda-messages-${sessionId}`)).not.toContainText('Third prompt stays visible');
    await expect(remotePage.locator(`#memda-messages-${sessionId}`)).toContainText('First prompt');
    await expect(remotePage.locator('#memda-prompt-purge-announcer')).toHaveText('Prompt family deleted everywhere.');
    await remotePage.close();
  });

  test('Activity remains inline in Web', async ({ page }) => {
    const sessionId = 'linear-projections';
    await installCanonicalRoutes(page, sessionId);
    await mountSession(page, sessionId);

    const activity = page.locator(`#memda-session-${sessionId} .memda-session-inline-activity`);
    await expect(activity).toContainText('Activity · 1 event');
    await activity.evaluate((node) => { node.open = true; });
    await expect(activity).toContainText('turn deleted');
    await expect(page.getByRole('tab', { name: 'Web' })).toHaveAttribute('aria-selected', 'true');
    await expect(page.locator(`#memda-messages-${sessionId}`)).toContainText('First prompt');
    await expect(page.locator(`#memda-messages-${sessionId}`)).toContainText('Third prompt stays visible');
  });

  test('Memda keeps Conv review-only while preserving the Web composer draft', async ({ page }) => {
    const sessionId = 'linear-surfaces';
    await installCanonicalRoutes(page, sessionId);
    await mountSession(page, sessionId);

    const root = page.locator(`#memda-session-${sessionId}`);
    const surfaceTabs = page.getByRole('tablist', { name: 'Session surface' });
    const tabs = surfaceTabs.getByRole('tab');
    const webTab = surfaceTabs.getByRole('tab', { name: 'Web' });
    const convTab = surfaceTabs.getByRole('tab', { name: 'Conv' });
    await expect(tabs).toHaveCount(2);
    await expect(tabs).toHaveText(['Web', 'Conv']);
    await expect(webTab).toHaveAttribute('aria-selected', 'true');
    await expect(surfaceTabs.getByRole('tab', { name: 'CLI' })).toHaveCount(0);

    const composer = root.locator(`#memda-input-${sessionId}`);
    await composer.fill('draft survives both surfaces');
    await page.evaluate((id) => {
      window.__linearComposerNode = document.getElementById('memda-input-' + id);
    }, sessionId);
    await convTab.click();
    await expect(convTab).toHaveAttribute('aria-selected', 'true');
    await expect(root.locator(`#memda-surface-panel-conv-${sessionId}`)).toBeVisible();
    await expect(root.locator('.memda-composer-persist')).toBeHidden();
    expect(await page.evaluate((id) => (
      window.__linearComposerNode === document.getElementById('memda-input-' + id)
    ), sessionId)).toBe(true);
    await expect(composer).toHaveValue('draft survives both surfaces');
    await root.locator(`#memda-surface-panel-conv-${sessionId}`).click({ position: { x: 20, y: 20 } });
    await page.keyboard.type('review mode must not type');
    await expect(composer).toHaveValue('draft survives both surfaces');

    await convTab.focus();
    await page.keyboard.press('ArrowLeft');
    await expect(convTab).toHaveAttribute('aria-selected', 'true');
    expect(await page.evaluate(() => document.activeElement?.textContent)).toBe('Web');
    await page.keyboard.press('Enter');
    await expect(webTab).toHaveAttribute('aria-selected', 'true');
    await expect(root.locator(`#memda-surface-panel-web-${sessionId}`)).toBeVisible();
    await expect(root.locator('.memda-composer-persist')).toBeVisible();
    await expect(composer).toHaveValue('draft survives both surfaces');
    await expect.poll(() => page.evaluate(() => window.__linearSurfacePrefs.map((item) => item.surface))).toEqual(['conv', 'web']);
  });

  test('linear history controls fit their 390px session pane without horizontal overflow', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    const sessionId = 'linear-mobile';
    await installCanonicalRoutes(page, sessionId);
    await mountSession(page, sessionId);
    await page.evaluate(() => {
      if (!document.getElementById('sidebar').classList.contains('collapsed')) window.toggleSidebar();
    });
    const picker = page.locator(`#memda-messages-${sessionId} .memda-attempt-picker`);
    if (!await picker.isVisible()) {
      await page.locator(`#memda-messages-${sessionId} .memda-turn-responses`).nth(1).locator('summary').click();
    }
    await expect(picker).toBeVisible();
    const overflow = await page.locator(`#memda-session-${sessionId}`).evaluate((element) => ({
      scrollWidth: element.scrollWidth,
      clientWidth: element.clientWidth,
      offenders: Array.from(element.querySelectorAll('*')).map((candidate) => ({
        tag: candidate.tagName,
        className: candidate.className,
        scrollWidth: candidate.scrollWidth,
        clientWidth: candidate.clientWidth,
      })).filter((candidate) => candidate.scrollWidth > candidate.clientWidth + 1)
        .sort((a, b) => b.scrollWidth - a.scrollWidth).slice(0, 8),
    }));
    expect(overflow.scrollWidth, JSON.stringify(overflow.offenders)).toBeLessThanOrEqual(overflow.clientWidth + 1);
    await page.locator(`#memda-session-${sessionId}`).screenshot({
      path: path.join(test.info().outputDir, 'memda-linear-mobile.png'),
    });
  });
});
