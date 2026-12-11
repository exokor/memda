'use strict';

const { test, expect } = require('@playwright/test');
const { getBaseURL, openCTM, installRenderIsolation } = require('../helpers/terminal-helpers');
installRenderIsolation(test);

async function installPromptRoutes(page, state) {
  await page.route(/\/api\/folders(?:\?.*)?$/, (route) => route.fulfill({
    status: 200,
    contentType: 'application/json',
    body: '[]',
  }));
  await page.route(/\/api\/prompts\/7001(?:\?.*)?$/, async (route) => {
    if (route.request().method() === 'PUT') {
      state.savedBodies.push(JSON.parse(route.request().postData() || '{}'));
      if (!state.acceptSaves) {
        return route.fulfill({
          status: 500,
          contentType: 'application/json',
          body: JSON.stringify({ error: 'write unavailable' }),
        });
      }
      return route.fulfill({ status: 200, contentType: 'application/json', body: '{}' });
    }
    return route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        id: 7001,
        title: 'Editable Prompt',
        content: 'This prompt has enough content to request similar history.',
        content_html: '<p>This prompt has enough content to request similar history.</p>',
        tags: '[]',
        updated_at: new Date().toISOString(),
      }),
    });
  });
  await page.route(/\/api\/prompts(?:\?.*)?$/, (route) => route.fulfill({
    status: 200,
    contentType: 'application/json',
    body: JSON.stringify([{
      id: 7001,
      title: 'Editable Prompt',
      content: 'This prompt has enough content to request similar history.',
      updated_at: new Date().toISOString(),
    }]),
  }));
  await page.route(/\/api\/similar\?.*$/, (route) => route.fulfill({
    status: 200,
    contentType: 'application/json',
    body: JSON.stringify({
      results: [{
        text: 'A useful similar prompt from history',
        type: 'history',
        at: new Date().toISOString(),
      }],
    }),
  }));
  await page.route(/\/api\/prompt-context(?:\?.*)?$/, (route) => route.fulfill({
    status: 200,
    contentType: 'application/json',
    body: '{}',
  }));
  const boundedReads = [
    [/\/api\/memda\/prompt-purge\/legacy-migration(?:\?.*)?$/, { complete: true, impact: { families: 0, ambiguousItems: 0 } }],
    [/\/api\/models\/health(?:\?.*)?$/, { providers: {} }],
    [/\/api\/memda\/gws\/accounts(?:\?.*)?$/, { accounts: [] }],
    [/\/api\/memda\/alerts(?:\?.*)?$/, { alerts: [], summary: null }],
  ];
  for (const [pattern, body] of boundedReads) {
    await page.route(pattern, (route) => {
      if (route.request().method() !== 'GET') return route.fallback();
      return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(body) });
    });
  }
}

test.describe('Prompt Editor interaction resilience', () => {
  test('failed autosave retains the newest dirty revision and retries it', async ({ page }) => {
    const state = { acceptSaves: false, savedBodies: [] };
    await page.clock.install({ time: '2026-10-13T00:00:00.000Z' });
    await installPromptRoutes(page, state);
    await openCTM(page, { hash: 'prompts' });
    await page.getByText('Editable Prompt', { exact: true }).first().click();
    await expect(page.locator('#pe-prompt-title-input')).toHaveValue('Editable Prompt');
    await page.clock.pauseAt('2026-10-13T01:00:00.000Z');

    const statusText = () => page.locator('#pe-status-saved').textContent();
    try {
      await page.locator('#pe-prompt-title-input').fill('First unsaved title');
      await page.clock.runFor(1500);
      await expect.poll(statusText, { message: 'the failed autosave reports its retry state' }).toBe('Save failed — will retry');
      expect(await statusText()).not.toMatch(/^Saved /);
      expect(state.savedBodies.map(body => body.title)).toEqual(['First unsaved title']);

      state.acceptSaves = true;
      await page.locator('#pe-prompt-title-input').fill('Newest retained title');
      await page.clock.runFor(1500);
      await expect.poll(statusText, { message: 'the retry saves the newest retained revision' }).toMatch(/^Saved /);
      expect(state.savedBodies.at(-1)?.title).toBe('Newest retained title');
      expect(state.savedBodies.map(body => body.title))
        .toEqual(['First unsaved title', 'Newest retained title']);
    } finally {
      await page.clock.resume();
    }
  });

  test('Sidekick renders returned history entries with a usable index', async ({ page }) => {
    const state = { acceptSaves: true, savedBodies: [] };
    await installPromptRoutes(page, state);
    await openCTM(page, { hash: 'prompts' });
    await page.getByText('Editable Prompt', { exact: true }).first().click();

    const history = page.locator('#pe-sidekick-history');
    await expect(history).toContainText('A useful similar prompt from history');
    await expect(history).toContainText('Use');
    await expect(history).not.toContainText('Error loading suggestions');
  });

  test('failed optimistic favorite update rolls the list state back', async ({ page }) => {
    const state = { acceptSaves: false, savedBodies: [] };
    await installPromptRoutes(page, state);
    await openCTM(page, { hash: 'prompts' });

    const row = page.locator('.prompt-item', { hasText: 'Editable Prompt' });
    await row.locator('.pe-fav-btn').click();
    await expect(page.getByText(/Could not update favorite: write unavailable/)).toBeVisible();
    await expect(page.locator('.prompt-item', { hasText: 'Editable Prompt' }).locator('.pe-fav-btn'))
      .not.toHaveClass(/\bon\b/);
  });

  test('Prompt Editor preferences stay with the prepared owner across retirement', async ({ page }) => {
    let ownerSessionId = 'pe-preference-owner-A';
    let ownerGeneration = 201;
    await page.addInitScript(() => localStorage.setItem('pe_editor_mode', 'rich'));
    await page.route('**/api/auth/owner/status', route => route.fulfill({ status: 200, contentType: 'application/json',
      body: JSON.stringify({ configured: true, enabled: true, loginAvailable: true, state: 'bound' }) }));
    await page.route('**/api/auth/me', route => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ auth: {
      authenticated: true, source: 'microsoft-owner-session', isLoopback: false,
      principal: { kind: 'owner' }, ownerSessionId, ownerGeneration,
      ownerExpiresAt: 1900000000000, ownerIdleExpiresAt: 1899999900000,
    } }) }));
    await page.route('**/api/auth/owner/session', route => route.fulfill({ status: 200, contentType: 'application/json',
      body: JSON.stringify({ csrfToken: 'pe-preference-fixture-csrf', sessionId: ownerSessionId,
        expiresAt: 1900000000000, idleExpiresAt: 1899999900000 }) }));
    await page.route('**/api/auth/ws-ticket', route => route.fulfill({ status: 200, contentType: 'application/json',
      body: JSON.stringify({ ticket: 'pe-preference-fixture-ticket' }) }));
    await page.route('**/api/auth/owner/activity', route => route.fulfill({ status: 204, body: '' }));
    // Do not fabricate an instance identity. The client polls `/api/services/status`
    // (public/index.html:7361) and funnels its live `instance` into updateInstanceBadge, so a
    // synthetic manifest id here fights the render server's real id and trips
    // validateLiveInstanceIdentity() (public/index.html:6473-6491) -> the fixed identity-mismatch
    // banner (public/css/app.css:673) covers the editor toolbar. Read the render server's real
    // manifest and reuse its instanceId on every identity surface, mirroring the sibling test
    // at :916-932.
    const manifestResponse = await page.request.get(`${getBaseURL()}/api/instance/manifest`);
    expect(manifestResponse.ok()).toBe(true);
    const isolatedManifest = await manifestResponse.json();
    const instanceId = isolatedManifest.identity?.instanceId || isolatedManifest.instanceId;
    expect(typeof instanceId).toBe('string');
    expect(instanceId.length).toBeGreaterThan(0);
    const manifestBody = { ok: true, cloneDetected: false, instanceId, identity: { instanceId } };
    await page.route('**/api/instance/manifest', route => route.fulfill({ status: 200, contentType: 'application/json',
      body: JSON.stringify(manifestBody) }));
    // The private scope reads auth + manifest in ONE atomic request, so the
    // lease this test captures re-verifies against the same stubbed principal/instance.
    await page.route('**/api/auth/identity', route => route.fulfill({ status: 200, contentType: 'application/json',
      body: JSON.stringify({ ok: true, auth: {
        authenticated: true, source: 'microsoft-owner-session', isLoopback: false,
        principal: { kind: 'owner' }, ownerSessionId, ownerGeneration,
        ownerExpiresAt: 1900000000000, ownerIdleExpiresAt: 1899999900000,
      }, manifest: manifestBody }) }));
    await page.route('**/api/diagnostics/client-health/ping', route => route.fulfill({ status: 200,
      contentType: 'application/json', body: JSON.stringify({ serverNow: 1900000000000 }) }));
    await page.route('**/api/diagnostics/client-health', route => route.fulfill({ status: 204, body: '' }));
    await page.route('**/api/settings**', route => route.fulfill({ status: 200, contentType: 'application/json', body: '{}' }));
    let socketGeneration = 0;
    await page.routeWebSocket(/.*/, socket => {
      const generation = ++socketGeneration;
      socket.send(JSON.stringify({ type: 'hello', clientId: `pe-preference-client-${generation}`, socketGeneration: generation,
        terminalProtocol: 2, appVersion: { version: 'fixture', terminalProtocol: 2, assetEpoch: 'fixture-assets' } }));
      socket.send(JSON.stringify({ type: 'server-ready' }));
      socket.onMessage(data => {
        let message;
        try { message = JSON.parse(String(data)); } catch { return; }
        if (message.type === 'list') socket.send(JSON.stringify({ type: 'sessions', sessions: [] }));
      });
    });
    await installPromptRoutes(page, { acceptSaves: true, savedBodies: [] });
    await openCTM(page, { hash: 'prompts' });
    await page.waitForFunction(() => window.__ctmBootReady === true
      && window.CTMRootPrivateAccess?.isCurrent(window.CTMRootPrivateAccess.capture()) === true);
    await page.getByText('Editable Prompt', { exact: true }).first().click();
    await expect(page.locator('#pe-mode-md')).toBeVisible();

    await page.locator('#pe-mode-md').focus();
    await page.keyboard.press('Enter');
    await expect(page.locator('#pe-mode-md')).toHaveClass(/active/);
    const ownerA = await page.evaluate(() => {
      const access = window.CTMRootPrivateAccess;
      const lease = access.capture();
      window.__pePreferenceLeaseA = lease;
      return {
        mode: access.storageFor(lease).getItem('pe_editor_mode'),
        legacy: localStorage.getItem('pe_editor_mode'),
      };
    });
    expect(ownerA.mode).toBe('markdown');
    expect(ownerA.legacy).toBe('rich');

    ownerSessionId = 'pe-preference-owner-B';
    ownerGeneration = 202;
    await page.evaluate(() => window.retryRootPrivatePreparation());
    await page.waitForFunction(() => {
      const access = window.CTMRootPrivateAccess;
      const lease = access?.capture();
      return !!lease && access.isCurrent(lease) && !access.isCurrent(window.__pePreferenceLeaseA);
    });
    await page.locator('#pe-mode-rich').click();
    await expect(page.locator('#pe-mode-rich')).toHaveClass(/active/);
    expect(await page.evaluate(() => window.PE.state.editorMode)).toBe('rich');
    expect(await page.evaluate(() => localStorage.getItem('pe_editor_mode'))).toBe('rich');
    expect(await page.evaluate(() => window.CTMRootPrivateAccess.storageFor(
      window.CTMRootPrivateAccess.capture(),
    ).getItem('pe_editor_mode'))).toBeNull();
  });

  test('startup bootstrap B completes while retired A list body is held, then denies A failure', async ({ page }, testInfo) => {
    const pageErrors = [];
    const consoleErrors = [];
    const primaryBlockedPaths = [];
    page.on('pageerror', error => pageErrors.push(error.message));
    page.on('console', message => {
      if (message.type() === 'error') consoleErrors.push(message.text());
    });
    let ownerSessionId = 'pe-bootstrap-owner-A';
    let ownerGeneration = 401;
    await page.route('**/*', async route => {
      const url = new URL(route.request().url());
      if ((url.hostname === 'localhost' || url.hostname === '127.0.0.1')
          && (url.port === '3456' || url.port === '3457')) {
        primaryBlockedPaths.push(url.pathname);
        await route.abort();
        return;
      }
      await route.continue();
    });
    await page.addInitScript(() => {
      const fixture = {
        prompts: [{ id: 7101, title: 'A bootstrap baseline', content: 'A baseline', child_count: 0 }],
        holdNextPrompts: false,
        promptsStarted: false,
        pendingPromptController: null,
        promptsRequests: 0,
        autoTagPosts: 0,
        pendingASettled: false,
      };
      fixture.failHeldPrompts = () => {
        const controller = fixture.pendingPromptController;
        if (!controller) return false;
        fixture.pendingPromptController = null;
        controller.error(new Error('controlled retired A prompt-body failure'));
        return true;
      };
      window.__peBootstrapFixture = fixture;
      const nativeFetch = window.fetch.bind(window);
      window.fetch = async (input, init) => {
        let url;
        try { url = new URL(typeof input === 'string' ? input : input.url, window.location.href); }
        catch { return nativeFetch(input, init); }
        const method = init?.method || 'GET';
        if (url.pathname === '/api/prompts/auto-tag' && method === 'POST') fixture.autoTagPosts += 1;
        if (url.pathname === '/api/prompts' && method === 'GET') {
          fixture.promptsRequests += 1;
          if (fixture.holdNextPrompts) {
            fixture.holdNextPrompts = false;
            let controller;
            const response = new Response(new ReadableStream({
              start(streamController) {
                controller = streamController;
                fixture.pendingPromptController = controller;
              },
            }), { status: 200, headers: { 'content-type': 'application/json' } });
            const readText = response.text.bind(response);
            response.text = () => {
              fixture.promptsStarted = true;
              return readText();
            };
            return response;
          }
          return new Response(JSON.stringify(fixture.prompts), {
            status: 200, headers: { 'content-type': 'application/json' },
          });
        }
        return nativeFetch(input, init);
      };
    });
    await page.route('**/api/auth/owner/status', route => route.fulfill({ status: 200, contentType: 'application/json',
      body: JSON.stringify({ configured: true, enabled: true, loginAvailable: true, state: 'bound' }) }));
    await page.route('**/api/auth/me', route => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ auth: {
      authenticated: true, source: 'microsoft-owner-session', isLoopback: false,
      principal: { kind: 'owner' }, ownerSessionId, ownerGeneration,
      ownerExpiresAt: 1900000000000, ownerIdleExpiresAt: 1899999900000,
    } }) }));
    await page.route('**/api/auth/owner/session', route => route.fulfill({ status: 200, contentType: 'application/json',
      body: JSON.stringify({ csrfToken: 'pe-bootstrap-fixture-csrf', sessionId: ownerSessionId,
        expiresAt: 1900000000000, idleExpiresAt: 1899999900000 }) }));
    await page.route('**/api/auth/ws-ticket', route => route.fulfill({ status: 200, contentType: 'application/json',
      body: JSON.stringify({ ticket: 'pe-bootstrap-fixture-ticket' }) }));
    await page.route('**/api/auth/owner/activity', route => route.fulfill({ status: 204, body: '' }));
    await page.route('**/api/instance/manifest', route => route.fulfill({ status: 200, contentType: 'application/json',
      body: JSON.stringify({ ok: true, cloneDetected: false, instanceId: 'pe-bootstrap-instance',
        identity: { instanceId: 'pe-bootstrap-instance' } }) }));
    // The private scope reads auth + manifest in ONE atomic request, so the
    // lease this test captures re-verifies against the same stubbed principal/instance.
    await page.route('**/api/auth/identity', route => route.fulfill({ status: 200, contentType: 'application/json',
      body: JSON.stringify({ ok: true, auth: {
        authenticated: true, source: 'microsoft-owner-session', isLoopback: false,
        principal: { kind: 'owner' }, ownerSessionId, ownerGeneration,
        ownerExpiresAt: 1900000000000, ownerIdleExpiresAt: 1899999900000,
      }, manifest: { ok: true, cloneDetected: false, instanceId: 'pe-bootstrap-instance',
        identity: { instanceId: 'pe-bootstrap-instance' } } }) }));
    await page.route('**/api/diagnostics/client-health/ping', route => route.fulfill({ status: 200,
      contentType: 'application/json', body: JSON.stringify({ serverNow: 1900000000000 }) }));
    await page.route('**/api/diagnostics/client-health', route => route.fulfill({ status: 204, body: '' }));
    await page.route('**/api/settings**', route => route.fulfill({ status: 200, contentType: 'application/json', body: '{}' }));
    await page.route('**/api/harvest/stats', route => route.fulfill({ status: 200, contentType: 'application/json',
      body: JSON.stringify({ promptCount: 2, patternCount: 0 }) }));
    await page.route('**/api/prompts/pattern-suggestions', route => route.fulfill({ status: 200, contentType: 'application/json',
      body: JSON.stringify({ suggestions: [] }) }));
    await page.route('**/api/prompts/domain-stats', route => route.fulfill({ status: 200, contentType: 'application/json',
      body: JSON.stringify({ domains: {} }) }));
    await page.route('**/api/prompts/auto-tag', route => route.fulfill({ status: 200, contentType: 'application/json', body: '{}' }));
    await page.route(url => url.hostname === 'localhost' && url.pathname === '/api/memda/health', route => route.fulfill({
      status: 200, headers: { 'Access-Control-Allow-Origin': '*', 'Content-Type': 'application/json' },
      body: JSON.stringify({ alerts: [], summary: null }),
    }));
    await page.route(url => url.pathname === '/api/memda/alerts', route => route.fulfill({
      status: 200, contentType: 'application/json', body: JSON.stringify({ alerts: [], summary: null }),
    }));
    await page.routeWebSocket(/.*/, socket => {
      socket.send(JSON.stringify({ type: 'hello', clientId: 'pe-bootstrap-client', socketGeneration: 1,
        terminalProtocol: 2, appVersion: { version: 'fixture', terminalProtocol: 2, assetEpoch: 'fixture-assets' } }));
      socket.send(JSON.stringify({ type: 'server-ready' }));
      socket.onMessage(data => {
        let message;
        try { message = JSON.parse(String(data)); }
        catch { pageErrors.push('fixture websocket parse failed'); return; }
        if (message.type === 'list') socket.send(JSON.stringify({ type: 'sessions', sessions: [] }));
      });
    });
    await installPromptRoutes(page, { acceptSaves: true, savedBodies: [] });
    await openCTM(page, { hash: 'prompts' });
    await page.waitForFunction(() => window.__ctmBootReady === true
      && window.CTMRootPrivateAccess?.isCurrent(window.CTMRootPrivateAccess.capture()) === true);
    await page.evaluate(() => window.PE.ensureLoaded());
    await page.waitForFunction(() => window.PE.isLoaded() === true
      && window.PE.state.prompts.some(prompt => prompt.title === 'A bootstrap baseline'));

    try {
    await page.evaluate(() => {
      const access = window.CTMRootPrivateAccess;
      window.__peBootstrapLeaseA = access.capture();
      window.__peBootstrapFixture.holdNextPrompts = true;
      window.PE.invalidate();
      window.__peBootstrapPendingA = window.PE.ensureLoaded().then(
        value => { window.__peBootstrapFixture.pendingASettled = true; return value; },
        error => { window.__peBootstrapFixture.pendingASettled = true; throw error; },
      );
    });
    await page.waitForFunction(() => window.__peBootstrapFixture.promptsStarted === true
      && window.__peBootstrapFixture.pendingPromptController !== null);

    ownerSessionId = 'pe-bootstrap-owner-B';
    ownerGeneration = 402;
    await page.evaluate(() => {
      window.__peBootstrapFixture.prompts = [{ id: 7102, title: 'B current bootstrap prompt',
        content: 'B current content', child_count: 0 }];
      window.retryRootPrivatePreparation();
    });
    await page.waitForFunction(() => {
      const access = window.CTMRootPrivateAccess;
      const lease = access?.capture();
      return !!lease && access.isCurrent(lease) && !access.isCurrent(window.__peBootstrapLeaseA);
    });
    await page.evaluate(() => {
      window.__peBootstrapPendingB = window.PE.ensureLoaded();
    });
    await page.waitForFunction(() => window.PE.isLoaded() === true
      && window.PE.state.prompts.some(prompt => prompt.title === 'B current bootstrap prompt'));
    expect(await page.evaluate(() => window.__peBootstrapFixture.pendingASettled)).toBe(false);
    expect(await page.evaluate(() => window.__peBootstrapFixture.promptsRequests)).toBeGreaterThanOrEqual(3);
    expect(await page.locator('.prompt-item').filter({ hasText: 'B current bootstrap prompt' }).count()).toBe(1);

      const released = await page.evaluate(() => window.__peBootstrapFixture.failHeldPrompts());
      expect(released).toBe(true);
      await page.evaluate(async () => {
        await window.__peBootstrapPendingA;
        await window.__peBootstrapPendingB;
      });
      await expect(page.locator('.prompt-item').filter({ hasText: 'B current bootstrap prompt' })).toBeVisible();
      await expect(page.locator('.prompt-item').filter({ hasText: 'A bootstrap baseline' })).toHaveCount(0);
      await expect(page.locator('#pe-prompt-list')).not.toContainText('Could not load prompts');
      expect(await page.evaluate(() => window.PE.isLoaded())).toBe(true);
      expect(await page.evaluate(() => window.PE.state.prompts)).toEqual([
        { id: 7102, title: 'B current bootstrap prompt', content: 'B current content', child_count: 0 },
      ]);
      expect(await page.evaluate(() => window.__peBootstrapFixture.autoTagPosts)).toBe(0);
      expect(primaryBlockedPaths).toEqual([]);
      expect(pageErrors).toEqual([]);
      expect(consoleErrors).toEqual([]);
      const screenshotPath = testInfo.outputPath('pe-bootstrap-b-after-retired-a-failure.png');
      await page.screenshot({ path: screenshotPath, fullPage: true });
      await testInfo.attach('pe-bootstrap-b-after-retired-a-failure', {
        path: screenshotPath, contentType: 'image/png',
      });
    } finally {
      await page.evaluate(async () => {
        window.__peBootstrapFixture.failHeldPrompts();
        await window.__peBootstrapPendingA;
        await window.__peBootstrapPendingB;
      });
    }
  });

  test('retired A open body cannot overwrite actual B editor or autosave target', async ({ page }, testInfo) => {
    const pageErrors = [];
    const consoleErrors = [];
    const primaryBlockedPaths = [];
    const externalBlockedHosts = [];
    page.on('pageerror', error => pageErrors.push(error.message));
    page.on('console', message => {
      if (message.type() === 'error') consoleErrors.push(message.text());
    });
    let ownerSessionId = 'pe-editor-owner-A';
    let ownerGeneration = 501;
    await page.route('**/*', async route => {
      const url = new URL(route.request().url());
      if (url.port === '3456' || url.port === '3457') {
        primaryBlockedPaths.push(url.pathname);
        await route.abort('blockedbyclient');
        return;
      }
      if (!['localhost', '127.0.0.1'].includes(url.hostname)) {
        externalBlockedHosts.push(url.hostname);
        await route.abort('blockedbyclient');
        return;
      }
      await route.fallback();
    });
    await page.addInitScript(() => {
      const fixture = {
        prompts: [
          { id: 7001, title: 'A baseline row', content: 'A baseline list body', child_count: 0 },
          { id: 7101, title: 'A target row', content: 'A target list body', child_count: 0 },
        ],
        entities: {
          7001: { id: 7001, title: 'A baseline prompt', content: 'A baseline editor body',
            content_html: '<p>A baseline editor body</p>', tags: '[]', context_type: 'general', child_count: 0 },
          7101: { id: 7101, title: 'A target prompt', content: 'A target editor body',
            content_html: '<p>A target editor body</p>', tags: '[]', context_type: 'general', child_count: 0 },
          7102: { id: 7102, title: 'B current prompt', content: 'B current editor body',
            content_html: '<p>B current editor body</p>', tags: '["B"]', context_type: 'general', child_count: 0 },
        },
        holdOpenA: false,
        openAStarted: false,
        openASettled: false,
        openAError: null,
        pendingOpenAController: null,
        actionRequests: [],
        putRequests: [],
        releaseOpenA(prompt) {
          const controller = this.pendingOpenAController;
          if (!controller) return false;
          this.pendingOpenAController = null;
          try {
            controller.enqueue(new TextEncoder().encode(JSON.stringify(prompt)));
            controller.close();
            return true;
          } catch (_) { return false; }
        },
      };
      window.__peEditorFixture = fixture;
      const nativeFetch = window.fetch.bind(window);
      window.fetch = async (input, init = {}) => {
        let url;
        try { url = new URL(typeof input === 'string' ? input : input.url, window.location.href); }
        catch { return nativeFetch(input, init); }
        const method = String(init.method || 'GET').toUpperCase();
        if (url.pathname === '/api/prompts' && method === 'GET') {
          return new Response(JSON.stringify(fixture.prompts), {
            status: 200, headers: { 'content-type': 'application/json' },
          });
        }
        const match = url.pathname.match(/^\/api\/prompts\/(\d+)$/);
        if (match) {
          const id = Number(match[1]);
          let body = null;
          if (method === 'PUT') {
            try { body = JSON.parse(init.body || '{}'); } catch { body = { parseFailed: true }; }
            fixture.putRequests.push({ id, body });
          }
          fixture.actionRequests.push({ id, method });
          if (method === 'GET' && id === 7101 && fixture.holdOpenA) {
            fixture.holdOpenA = false;
            let controller;
            const response = new Response(new ReadableStream({
              start(streamController) {
                controller = streamController;
                fixture.pendingOpenAController = controller;
              },
            }), { status: 200, headers: { 'content-type': 'application/json' } });
            const readText = response.text.bind(response);
            response.text = () => {
              fixture.openAStarted = true;
              return readText();
            };
            return response;
          }
          if (method === 'GET') {
            const entity = fixture.entities[id];
            return new Response(JSON.stringify(entity || { id, title: 'Unknown prompt', content: '' }), {
              status: 200, headers: { 'content-type': 'application/json' },
            });
          }
          if (method === 'PUT') {
            fixture.entities[id] = { ...fixture.entities[id], ...body };
            return new Response(JSON.stringify({ ok: true }), {
              status: 200, headers: { 'content-type': 'application/json' },
            });
          }
        }
        return nativeFetch(input, init);
      };
    });
    await page.route('**/api/auth/owner/status', route => route.fulfill({ status: 200, contentType: 'application/json',
      body: JSON.stringify({ configured: true, enabled: true, loginAvailable: true, state: 'bound' }) }));
    await page.route('**/api/auth/me', route => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ auth: {
      authenticated: true, source: 'microsoft-owner-session', isLoopback: false,
      principal: { kind: 'owner' }, ownerSessionId, ownerGeneration,
      ownerExpiresAt: 1900000000000, ownerIdleExpiresAt: 1899999900000,
    } }) }));
    await page.route('**/api/auth/owner/session', route => route.fulfill({ status: 200, contentType: 'application/json',
      body: JSON.stringify({ csrfToken: 'pe-editor-fixture-csrf', sessionId: ownerSessionId,
        expiresAt: 1900000000000, idleExpiresAt: 1899999900000 }) }));
    await page.route('**/api/auth/ws-ticket', route => route.fulfill({ status: 200, contentType: 'application/json',
      body: JSON.stringify({ ticket: 'pe-editor-fixture-ticket' }) }));
    await page.route('**/api/auth/owner/activity', route => route.fulfill({ status: 204, body: '' }));
    await page.route('**/api/instance/manifest', route => route.fulfill({ status: 200, contentType: 'application/json',
      body: JSON.stringify({ ok: true, cloneDetected: false, instanceId: 'pe-editor-instance',
        identity: { instanceId: 'pe-editor-instance' } }) }));
    // The private scope reads auth + manifest in ONE atomic request, so the
    // lease this test captures re-verifies against the same stubbed principal/instance.
    await page.route('**/api/auth/identity', route => route.fulfill({ status: 200, contentType: 'application/json',
      body: JSON.stringify({ ok: true, auth: {
        authenticated: true, source: 'microsoft-owner-session', isLoopback: false,
        principal: { kind: 'owner' }, ownerSessionId, ownerGeneration,
        ownerExpiresAt: 1900000000000, ownerIdleExpiresAt: 1899999900000,
      }, manifest: { ok: true, cloneDetected: false, instanceId: 'pe-editor-instance',
        identity: { instanceId: 'pe-editor-instance' } } }) }));
    await page.route('**/api/diagnostics/client-health/ping', route => route.fulfill({ status: 200,
      contentType: 'application/json', body: JSON.stringify({ serverNow: 1900000000000 }) }));
    await page.route('**/api/diagnostics/client-health', route => route.fulfill({ status: 204, body: '' }));
    await page.route('**/api/settings**', route => route.fulfill({ status: 200, contentType: 'application/json', body: '{}' }));
    await page.route('**/api/harvest/stats', route => route.fulfill({ status: 200, contentType: 'application/json',
      body: JSON.stringify({ promptCount: 2, patternCount: 0 }) }));
    await page.route('**/api/prompts/pattern-suggestions', route => route.fulfill({ status: 200,
      contentType: 'application/json', body: JSON.stringify({ suggestions: [] }) }));
    await page.route('**/api/prompts/domain-stats', route => route.fulfill({ status: 200,
      contentType: 'application/json', body: JSON.stringify({ domains: {} }) }));
    await page.route('**/api/prompts/auto-tag', route => route.fulfill({ status: 200,
      contentType: 'application/json', body: '{}' }));
    await page.route('**/api/prompts/*/usage**', route => route.fulfill({ status: 200,
      contentType: 'application/json', body: JSON.stringify({ use_count: 0 }) }));
    await page.route('**/api/prompt-context**', route => route.fulfill({ status: 200,
      contentType: 'application/json', body: '{}' }));
    await page.route(url => url.hostname === 'localhost' && url.pathname === '/api/memda/health', route => route.fulfill({
      status: 200, headers: { 'Access-Control-Allow-Origin': '*', 'Content-Type': 'application/json' },
      body: JSON.stringify({ alerts: [], summary: null }),
    }));
    await page.route(url => url.pathname === '/api/memda/alerts', route => route.fulfill({
      status: 200, contentType: 'application/json', body: JSON.stringify({ alerts: [], summary: null }),
    }));
    await page.routeWebSocket(/.*/, socket => {
      const url = new URL(socket.url());
      if (url.port === '3456' || url.port === '3457') {
        primaryBlockedPaths.push(`${url.port}:${url.pathname}`);
        socket.close({ code: 1008, reason: 'live primary is out of scope' });
        return;
      }
      if (!['localhost', '127.0.0.1'].includes(url.hostname)) {
        externalBlockedHosts.push(url.hostname);
        socket.close({ code: 1008, reason: 'external services are out of scope' });
        return;
      }
      socket.send(JSON.stringify({ type: 'hello', clientId: 'pe-editor-client', socketGeneration: 1,
        terminalProtocol: 2, appVersion: { version: 'fixture', terminalProtocol: 2, assetEpoch: 'fixture-assets' } }));
      socket.send(JSON.stringify({ type: 'server-ready' }));
      socket.onMessage(data => {
        let message;
        try { message = JSON.parse(String(data)); }
        catch { pageErrors.push('fixture websocket parse failed'); return; }
        if (message.type === 'list') socket.send(JSON.stringify({ type: 'sessions', sessions: [] }));
      });
    });
    await installPromptRoutes(page, { acceptSaves: true, savedBodies: [] });
    await openCTM(page, { hash: 'prompts' });
    await page.waitForFunction(() => window.__ctmBootReady === true
      && window.CTMRootPrivateAccess?.isCurrent(window.CTMRootPrivateAccess.capture()) === true);
    await page.evaluate(() => window.PE.ensureLoaded());
    await page.waitForFunction(() => window.PE.isLoaded() === true
      && window.PE.state.prompts.some(prompt => prompt.title === 'A baseline row'));
    const capturedA = await page.evaluate(() => {
      const access = window.CTMRootPrivateAccess;
      const lease = access.capture();
      window.__peEditorLeaseA = lease;
      return !!lease;
    });
    expect(capturedA).toBe(true);
    await page.evaluate(() => window.PE.openPrompt(7001));
    await expect(page.locator('#pe-prompt-title-input')).toHaveValue('A baseline prompt');

    try {
      await page.evaluate(() => {
        const fixture = window.__peEditorFixture;
        fixture.holdOpenA = true;
        window.__peEditorPendingOpenA = window.PE.openPrompt(7101).then(
          value => { fixture.openASettled = true; return value; },
          error => { fixture.openAError = String(error); fixture.openASettled = true; throw error; },
        );
      });
      await page.waitForFunction(() => window.__peEditorFixture.openAStarted === true
        && window.__peEditorFixture.pendingOpenAController !== null);

      ownerSessionId = 'pe-editor-owner-B';
      ownerGeneration = 502;
      await page.evaluate(() => {
        window.__peEditorFixture.prompts = [{ id: 7102, title: 'B current row',
          content: 'B current list body', child_count: 0 }];
        window.retryRootPrivatePreparation();
      });
      await page.waitForFunction(() => {
        const access = window.CTMRootPrivateAccess;
        const lease = access?.capture();
        return !!lease && access.isCurrent(lease) && !access.isCurrent(window.__peEditorLeaseA);
      });
      await page.evaluate(() => window.PE.ensureLoaded());
      await page.waitForFunction(() => window.PE.isLoaded() === true
        && window.PE.state.prompts.some(prompt => prompt.title === 'B current row'));
      await page.evaluate(() => { window.__peEditorPendingOpenB = window.PE.openPrompt(7102); });
      const openedB = await page.evaluate(async () => await window.__peEditorPendingOpenB);
      expect(openedB).toBe(true);
      await expect(page.locator('#pe-prompt-title-input')).toHaveValue('B current prompt');
      await expect(page.locator('#pe-editor')).toContainText('B current editor body');
      expect(await page.evaluate(() => window.PE.getCurrentPromptId())).toBe(7102);
      expect(await page.evaluate(() => window.__peEditorFixture.openASettled)).toBe(false);
      expect(await page.evaluate(() => window.__peEditorFixture.putRequests)).toEqual([]);

      const releasedOpenA = await page.evaluate(() => {
        const fixture = window.__peEditorFixture;
        return fixture.releaseOpenA({ id: 7101, title: 'A stale prompt',
          content: 'A stale editor body', content_html: '<p>A stale editor body</p>',
          tags: '["A-stale"]', context_type: 'general', child_count: 0 });
      });
      expect(releasedOpenA).toBe(true, 'the held A response body is released');
      const staleHandlerResult = await page.evaluate(async () => await window.__peEditorPendingOpenA);
      expect(staleHandlerResult).toBe(false, 'the original A handler settles without publishing after B owns the editor');
      expect(await page.evaluate(() => window.__peEditorFixture.openAError)).toBeNull();
      expect(await page.evaluate(() => window.__peEditorFixture.openASettled)).toBe(true);
      await expect(page.locator('#pe-prompt-title-input')).toHaveValue('B current prompt');
      await expect(page.locator('#pe-editor')).toContainText('B current editor body');
      expect(await page.evaluate(() => window.PE.getCurrentPromptId())).toBe(7102);
      await expect(page.getByText(/Could not open prompt|Could not load prompts/)).toHaveCount(0);

      await page.locator('#pe-prompt-title-input').fill('B edited browser title');
      await page.waitForFunction(() => window.__peEditorFixture.putRequests.some(request => request.id === 7102));
      await expect(page.locator('#pe-status-saved')).toContainText('Saved');
      const savedB = await page.evaluate(() => window.__peEditorFixture.putRequests.filter(request => request.id === 7102));
      expect(savedB).toHaveLength(1);
      expect(savedB[0].body.title).toBe('B edited browser title');
      expect(savedB[0].body.content).toBe('B current editor body');
      expect(await page.evaluate(() => window.__peEditorFixture.putRequests.some(request => request.id === 7101))).toBe(false);
      expect(await page.evaluate(() => window.PE.state.currentPromptId)).toBe(7102);
      expect(await page.evaluate(() => window.PE.state.prompts)).toEqual([
        { id: 7102, title: 'B edited browser title', content: 'B current list body', child_count: 0 },
      ]);
      await expect(page.locator('#pe-prompt-title-input')).toHaveValue('B edited browser title');
      await expect(page.locator('#pe-editor')).toContainText('B current editor body');
      await expect(page.locator('#toast-container')).not.toContainText(/Could not open prompt|Could not load prompts|Save failed/);
      expect(primaryBlockedPaths).toEqual([]);
      expect(externalBlockedHosts).toEqual([]);
      expect(pageErrors).toEqual([]);
      expect(consoleErrors).toEqual([]);
      const screenshotPath = testInfo.outputPath('pe-editor-b-after-retired-a-open-and-save.png');
      await page.screenshot({ path: screenshotPath, fullPage: true });
      await testInfo.attach('pe-editor-b-after-retired-a-open-and-save', {
        path: screenshotPath, contentType: 'image/png',
      });
    } finally {
      const cleanupRelease = await page.evaluate(() => {
        const fixture = window.__peEditorFixture;
        if (!fixture.pendingOpenAController) return { needed: false, released: false };
        return { needed: true, released: fixture.releaseOpenA({
          id: 7101, title: 'Cleanup A prompt', content: '', content_html: '',
        }) };
      });
      expect(!cleanupRelease.needed || cleanupRelease.released).toBe(true,
        'a held A response body is released during teardown');
      await page.evaluate(async () => {
        if (window.__peEditorPendingOpenA) await window.__peEditorPendingOpenA;
        if (window.__peEditorPendingOpenB) await window.__peEditorPendingOpenB;
      });
    }
  });

  test('held Prompt Editor list body cannot replace rows after genuine owner re-preparation', async ({ page }, testInfo) => {
    const pageErrors = [];
    const consoleErrors = [];
    const primaryBlockedPaths = [];
    page.on('pageerror', error => pageErrors.push(error.message));
    page.on('console', message => {
      if (message.type() === 'error') consoleErrors.push(message.text());
    });
    await page.clock.install({ time: '2026-10-13T00:00:00.000Z' });
    let ownerSessionId = 'pe-content-owner-A';
    let ownerGeneration = 301;
    await page.route('**/*', async route => {
      const url = new URL(route.request().url());
      if ((url.hostname === 'localhost' || url.hostname === '127.0.0.1')
          && (url.port === '3456' || url.port === '3457')) {
        primaryBlockedPaths.push(url.pathname);
        await route.abort();
        return;
      }
      await route.continue();
    });
    await page.addInitScript(() => {
      const fixture = {
        prompts: [{ id: 7001, title: 'A initial prompt', content: 'Initial content', child_count: 0 }],
        holdNextPrompts: false,
        promptsStarted: false,
        pendingPromptController: null,
        protocolParseFailures: 0,
      };
      fixture.releasePrompts = rows => {
        const controller = fixture.pendingPromptController;
        if (!controller) return false;
        controller.enqueue(new TextEncoder().encode(JSON.stringify(rows)));
        controller.close();
        fixture.pendingPromptController = null;
        return true;
      };
      window.__peContentFixture = fixture;
      const nativeFetch = window.fetch.bind(window);
      window.fetch = async (input, init) => {
        let url;
        try { url = new URL(typeof input === 'string' ? input : input.url, window.location.href); }
        catch (error) {
          fixture.protocolParseFailures += error instanceof Error ? 1 : 0;
          return nativeFetch(input, init);
        }
        if (url.pathname === '/api/prompts' && (!init || !init.method || init.method === 'GET')) {
          if (fixture.holdNextPrompts) {
            fixture.holdNextPrompts = false;
            let controller;
            const response = new Response(new ReadableStream({
              start(streamController) { controller = streamController; fixture.pendingPromptController = controller; },
            }), { status: 200, headers: { 'content-type': 'application/json' } });
            const readText = response.text.bind(response);
            response.text = () => { fixture.promptsStarted = true; return readText(); };
            return response;
          }
          return new Response(JSON.stringify(fixture.prompts), {
            status: 200, headers: { 'content-type': 'application/json' },
          });
        }
        return nativeFetch(input, init);
      };
    });
    await page.route('**/api/auth/owner/status', route => route.fulfill({ status: 200, contentType: 'application/json',
      body: JSON.stringify({ configured: true, enabled: true, loginAvailable: true, state: 'bound' }) }));
    await page.route('**/api/auth/me', route => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ auth: {
      authenticated: true, source: 'microsoft-owner-session', isLoopback: false,
      principal: { kind: 'owner' }, ownerSessionId, ownerGeneration,
      ownerExpiresAt: 1900000000000, ownerIdleExpiresAt: 1899999900000,
    } }) }));
    await page.route('**/api/auth/owner/session', route => route.fulfill({ status: 200, contentType: 'application/json',
      body: JSON.stringify({ csrfToken: 'pe-content-fixture-csrf', sessionId: ownerSessionId,
        expiresAt: 1900000000000, idleExpiresAt: 1899999900000 }) }));
    await page.route('**/api/auth/ws-ticket', route => route.fulfill({ status: 200, contentType: 'application/json',
      body: JSON.stringify({ ticket: 'pe-content-fixture-ticket' }) }));
    await page.route('**/api/auth/owner/activity', route => route.fulfill({ status: 204, body: '' }));
    await page.route('**/api/instance/manifest', route => route.fulfill({ status: 200, contentType: 'application/json',
      body: JSON.stringify({ ok: true, cloneDetected: false, instanceId: 'pe-content-instance',
        identity: { instanceId: 'pe-content-instance' } }) }));
    // The private scope reads auth + manifest in ONE atomic request, so the
    // lease this test captures re-verifies against the same stubbed principal/instance.
    await page.route('**/api/auth/identity', route => route.fulfill({ status: 200, contentType: 'application/json',
      body: JSON.stringify({ ok: true, auth: {
        authenticated: true, source: 'microsoft-owner-session', isLoopback: false,
        principal: { kind: 'owner' }, ownerSessionId, ownerGeneration,
        ownerExpiresAt: 1900000000000, ownerIdleExpiresAt: 1899999900000,
      }, manifest: { ok: true, cloneDetected: false, instanceId: 'pe-content-instance',
        identity: { instanceId: 'pe-content-instance' } } }) }));
    await page.route('**/api/diagnostics/client-health/ping', route => route.fulfill({ status: 200,
      contentType: 'application/json', body: JSON.stringify({ serverNow: 1900000000000 }) }));
    await page.route('**/api/diagnostics/client-health', route => route.fulfill({ status: 204, body: '' }));
    await page.route('**/api/settings**', route => route.fulfill({ status: 200, contentType: 'application/json', body: '{}' }));
    await page.route(url => url.hostname === 'localhost' && url.pathname === '/api/memda/health', route => route.fulfill({
      status: 200, headers: { 'Access-Control-Allow-Origin': '*', 'Content-Type': 'application/json' },
      body: JSON.stringify({ alerts: [], summary: null }),
    }));
    await page.route(url => url.pathname === '/api/memda/alerts', route => route.fulfill({
      status: 200, contentType: 'application/json', body: JSON.stringify({ alerts: [], summary: null }),
    }));
    await page.routeWebSocket(/.*/, socket => {
      socket.send(JSON.stringify({ type: 'hello', clientId: 'pe-content-client', socketGeneration: 1,
        terminalProtocol: 2, appVersion: { version: 'fixture', terminalProtocol: 2, assetEpoch: 'fixture-assets' } }));
      socket.send(JSON.stringify({ type: 'server-ready' }));
      socket.onMessage(data => {
        let message;
        try { message = JSON.parse(String(data)); }
        catch (error) {
          pageErrors.push(error instanceof Error ? error.name : 'unknown websocket parse failure');
          return;
        }
        if (message.type === 'list') socket.send(JSON.stringify({ type: 'sessions', sessions: [] }));
      });
    });
    await installPromptRoutes(page, { acceptSaves: true, savedBodies: [] });
    await page.route(/\/api\/prompts\/7001(?:\?.*)?$/, route => {
      const isB = ownerSessionId === 'pe-content-owner-B';
      return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({
        id: 7001, title: isB ? 'B editor prompt' : 'A editor prompt',
        content: isB ? 'B editor body' : 'A editor body',
        content_html: isB ? '<p>B editor body</p>' : '<p>A editor body</p>',
        tags: isB ? '["B"]' : '["A"]', child_count: 0,
      }) });
    });
    await openCTM(page, { hash: 'prompts' });
    await page.waitForFunction(() => window.__ctmBootReady === true
      && window.CTMRootPrivateAccess?.isCurrent(window.CTMRootPrivateAccess.capture()) === true);
    await page.getByText('A initial prompt', { exact: true }).first().click();
    await expect(page.locator('#pe-editor-wrapper')).toBeVisible();

    const hasLeaseA = await page.evaluate(() => {
      const access = window.CTMRootPrivateAccess;
      const lease = access.capture();
      window.__peContentLeaseA = lease;
      return !!lease;
    });
    expect(hasLeaseA).toBe(true);
    await page.evaluate(() => {
      const fixture = window.__peContentFixture;
      fixture.holdNextPrompts = true;
      window.__peContentPendingA = window.PE.loadPrompts();
    });
    await page.waitForFunction(() => window.__peContentFixture.promptsStarted === true);
    try {
      await page.clock.pauseAt('2026-10-13T01:00:00.000Z');

      ownerSessionId = 'pe-content-owner-B';
      ownerGeneration = 302;
      await page.evaluate(() => window.retryRootPrivatePreparation());
      await expect.poll(async () => page.evaluate(() => {
        const access = window.CTMRootPrivateAccess;
        const lease = access?.capture();
        return !!lease && access.isCurrent(lease) && !access.isCurrent(window.__peContentLeaseA);
      }), { message: 'the re-preparation issues a NEW current private-access lease' }).toBe(true);
      await page.evaluate(() => {
        window.__peContentFixture.prompts = [{ id: 7001, title: 'B current prompt', content: 'B content', child_count: 0 }];
      });
      await page.evaluate(() => window.PE.loadPrompts());
      await expect(page.locator('.prompt-item').filter({ hasText: 'B current prompt' })).toBeVisible();
      await expect(page.locator('#pe-editor-wrapper')).toBeHidden();
      expect(await page.evaluate(() => window.PE.state.currentPromptId)).toBeNull();
      expect(await page.locator('#pe-prompt-title-input').inputValue()).toBe('');
      await page.evaluate(async () => {
        window.__peContentPendingB = window.PE.openPrompt(7001);
        await window.__peContentPendingB;
      });
      await expect(page.locator('#pe-editor-wrapper')).toBeVisible();
      await expect(page.locator('#pe-prompt-title-input')).toHaveValue('B editor prompt');
      await expect(page.locator('#pe-editor')).toContainText('B editor body');
      expect(await page.evaluate(() => window.PE.getCurrentPromptId())).toBe(7001);
      await page.clock.resume();
      const releasedA = await page.evaluate(() => {
        const fixture = window.__peContentFixture;
        return fixture.releasePrompts([
        { id: 7001, title: 'A stale prompt', content: 'A content', child_count: 0 },
        ]);
      });
      expect(releasedA).toBe(true, 'the held A list body is released');
      await page.evaluate(async () => await window.__peContentPendingA);

      await expect(page.locator('.prompt-item').filter({ hasText: 'B current prompt' })).toBeVisible();
      await expect(page.locator('.prompt-item').filter({ hasText: 'A stale prompt' })).toHaveCount(0);
      await expect(page.locator('#pe-editor-wrapper')).toBeVisible();
      await expect(page.locator('#pe-prompt-title-input')).toHaveValue('B editor prompt');
      await expect(page.locator('#pe-editor')).toContainText('B editor body');
      expect(await page.evaluate(() => window.PE.state.prompts)).toEqual([
        { id: 7001, title: 'B current prompt', content: 'B content', child_count: 0 },
      ]);
      expect(await page.evaluate(() => window.PE.getCurrentPromptId())).toBe(7001);
      expect(primaryBlockedPaths).toEqual([]);
      const screenshotPath = testInfo.outputPath('pe-content-loader-b-after-stale-a.png');
      await page.screenshot({ path: screenshotPath, fullPage: true });
      await testInfo.attach('pe-content-loader-b-after-stale-a', {
        path: screenshotPath, contentType: 'image/png',
      });
      expect(pageErrors).toEqual([]);
      expect(consoleErrors).toEqual([]);
    } finally {
      await page.clock.resume();
      const cleanupRelease = await page.evaluate(() => {
        const fixture = window.__peContentFixture;
        if (!fixture.pendingPromptController) return { needed: false, released: false };
        return { needed: true, released: fixture.releasePrompts([
          { id: 7001, title: 'Cleanup prompt', child_count: 0 },
        ]) };
      });
      expect(!cleanupRelease.needed || cleanupRelease.released).toBe(true,
        'a held A list body is released during teardown');
      await page.evaluate(async () => await window.__peContentPendingA);
    }
  });

  test('actual import completion from owner A leaves owner B backups intact and B can create a backup', async ({ page }, testInfo) => {
    const pageErrors = [];
    const consoleErrors = [];
    const primaryBlockedPaths = [];
    const externalBlockedHosts = [];
    const unexpectedMutations = [];
    page.on('pageerror', error => pageErrors.push(error.message));
    page.on('console', message => {
      if (message.type() === 'error') consoleErrors.push(message.text());
    });

    const manifestResponse = await page.request.get(`${getBaseURL()}/api/instance/manifest`);
    expect(manifestResponse.ok()).toBe(true);
    const isolatedManifest = await manifestResponse.json();
    const instanceId = isolatedManifest.identity?.instanceId || isolatedManifest.instanceId;
    expect(typeof instanceId).toBe('string');
    expect(instanceId.length).toBeGreaterThan(0);

    let ownerSessionId = 'pe-import-backup-owner-A';
    let ownerGeneration = 601;
    let ownerCsrf = 'pe-import-backup-csrf-A';
    await page.route('**/*', async route => {
      const url = new URL(route.request().url());
      if (url.port === '3456' || url.port === '3457') {
        primaryBlockedPaths.push(url.pathname);
        await route.abort('blockedbyclient');
        return;
      }
      if (url.origin !== new URL(getBaseURL()).origin) {
        externalBlockedHosts.push(url.hostname);
        await route.abort('blockedbyclient');
        return;
      }
      const method = route.request().method().toUpperCase();
      const allowedFixtureWrites = new Set([
        'POST /api/auth/owner/activity',
        'POST /api/auth/ws-ticket',
        'POST /api/diagnostics/client-health/ping',
        'POST /api/diagnostics/client-health',
      ]);
      if (!['GET', 'HEAD', 'OPTIONS'].includes(method)
          && !allowedFixtureWrites.has(`${method} ${url.pathname}`)) {
        unexpectedMutations.push(`${method} ${url.pathname}`);
        await route.abort('blockedbyclient');
        return;
      }
      await route.fallback();
    });

    await page.addInitScript(() => {
      const fixture = {
        ownerSessionId: 'pe-import-backup-owner-A',
        ownerGeneration: 601,
        csrf: 'pe-import-backup-csrf-A',
        backups: [{ name: 'fixture-b-existing-manual.db', size: 1024, hasImages: false,
          createdAt: '2026-10-12T12:00:00.000Z' }],
        requests: [],
        importBodyStarted: false,
        pendingImportController: null,
        importPosts: 0,
        backupPosts: 0,
        releaseImport() {
          const controller = this.pendingImportController;
          if (!controller) return false;
          this.pendingImportController = null;
          try {
            controller.enqueue(new TextEncoder().encode(JSON.stringify({ imported: 3 })));
            controller.close();
            return true;
          } catch (_) { return false; }
        },
      };
      window.__peImportBackupFixture = fixture;
      const nativeFetch = window.fetch.bind(window);
      window.fetch = async (input, init = {}) => {
        let url;
        try { url = new URL(typeof input === 'string' ? input : input.url, window.location.href); }
        catch (_) { return nativeFetch(input, init); }
        const method = String(init.method || 'GET').toUpperCase();
        if (url.pathname !== '/api/conversations' && url.pathname !== '/api/conversations/import'
            && url.pathname !== '/api/backups') return nativeFetch(input, init);
        const headers = Object.fromEntries(new Headers(init.headers || {}).entries());
        const request = { method, path: url.pathname, body: typeof init.body === 'string' ? init.body : null,
          headers, ownerSessionId: fixture.ownerSessionId };
        fixture.requests.push(request);
        if (url.pathname === '/api/conversations' && method === 'GET') {
          return new Response('[]', { status: 200, headers: { 'content-type': 'application/json' } });
        }
        if (url.pathname === '/api/conversations/import' && method === 'POST') {
          fixture.importPosts += 1;
          let controller;
          const response = new Response(new ReadableStream({
            start(streamController) { controller = streamController; fixture.pendingImportController = controller; },
          }), { status: 200, headers: { 'content-type': 'application/json' } });
          const readText = response.text.bind(response);
          response.text = () => { fixture.importBodyStarted = true; return readText(); };
          return response;
        }
        if (url.pathname === '/api/backups' && method === 'GET') {
          return new Response(JSON.stringify({ backups: fixture.backups }), {
            status: 200, headers: { 'content-type': 'application/json' },
          });
        }
        if (url.pathname === '/api/backups' && method === 'POST') {
          fixture.backupPosts += 1;
          let body;
          try { body = JSON.parse(init.body || '{}'); } catch (_) { body = { parseFailed: true }; }
          fixture.backups.unshift({ name: `fixture-${body.label}.db`, size: 2048, hasImages: false,
            createdAt: '2026-10-12T12:01:00.000Z' });
          return new Response(JSON.stringify({ backupName: `fixture-${body.label}.db` }), {
            status: 200, headers: { 'content-type': 'application/json' },
          });
        }
        return new Response(JSON.stringify({ error: 'unexpected controlled pane request' }), {
          status: 405, headers: { 'content-type': 'application/json' },
        });
      };
    });

    await page.route('**/api/auth/owner/status', route => route.fulfill({ status: 200,
      contentType: 'application/json', body: JSON.stringify({ configured: true, enabled: true,
        loginAvailable: true, state: 'bound' }) }));
    await page.route('**/api/auth/me', route => route.fulfill({ status: 200,
      contentType: 'application/json', body: JSON.stringify({ auth: {
        authenticated: true, source: 'microsoft-owner-session', isLoopback: false,
        principal: { kind: 'owner' }, ownerSessionId, ownerGeneration,
        ownerExpiresAt: 1900000000000, ownerIdleExpiresAt: 1899999900000,
      } }) }));
    await page.route('**/api/auth/owner/session', route => route.fulfill({ status: 200,
      contentType: 'application/json', body: JSON.stringify({ csrfToken: ownerCsrf,
        sessionId: ownerSessionId, expiresAt: 1900000000000, idleExpiresAt: 1899999900000 }) }));
    await page.route('**/api/auth/ws-ticket', route => route.fulfill({ status: 200,
      contentType: 'application/json', body: JSON.stringify({ ticket: 'pe-import-backup-fixture-ticket' }) }));
    await page.route('**/api/auth/owner/activity', route => route.fulfill({ status: 204, body: '' }));
    await page.route('**/api/instance/manifest', route => route.fulfill({ status: 200,
      contentType: 'application/json', body: JSON.stringify({ ...isolatedManifest, ok: true,
        cloneDetected: false, instanceId, identity: { ...(isolatedManifest.identity || {}), instanceId } }) }));
    // The private scope reads auth + manifest in ONE atomic request, so the
    // lease this test captures re-verifies against the same stubbed principal/instance.
    await page.route('**/api/auth/identity', route => route.fulfill({ status: 200,
      contentType: 'application/json', body: JSON.stringify({ ok: true, auth: {
        authenticated: true, source: 'microsoft-owner-session', isLoopback: false,
        principal: { kind: 'owner' }, ownerSessionId, ownerGeneration,
        ownerExpiresAt: 1900000000000, ownerIdleExpiresAt: 1899999900000,
      }, manifest: { ...isolatedManifest, ok: true,
        cloneDetected: false, instanceId, identity: { ...(isolatedManifest.identity || {}), instanceId } } }) }));
    await page.route('**/api/diagnostics/client-health/ping', route => route.fulfill({ status: 200,
      contentType: 'application/json', body: JSON.stringify({ serverNow: 1900000000000 }) }));
    await page.route('**/api/diagnostics/client-health', route => route.fulfill({ status: 204, body: '' }));
    await page.route('**/api/settings**', route => route.fulfill({ status: 200,
      contentType: 'application/json', body: '{}' }));
    await page.route('**/api/harvest/stats', route => route.fulfill({ status: 200,
      contentType: 'application/json', body: JSON.stringify({ promptCount: 0, patternCount: 0 }) }));
    await page.route('**/api/prompts/pattern-suggestions', route => route.fulfill({ status: 200,
      contentType: 'application/json', body: JSON.stringify({ suggestions: [] }) }));
    await page.route('**/api/prompts/domain-stats', route => route.fulfill({ status: 200,
      contentType: 'application/json', body: JSON.stringify({ domains: { general: 0 } }) }));
    await page.route('**/api/prompts/auto-tag', route => route.fulfill({ status: 200,
      contentType: 'application/json', body: '{}' }));
    await page.route(url => url.hostname === 'localhost' && url.pathname === '/api/memda/health', route => route.fulfill({
      status: 200, headers: { 'Access-Control-Allow-Origin': '*', 'Content-Type': 'application/json' },
      body: JSON.stringify({ alerts: [], summary: null }),
    }));
    await page.route(url => url.pathname === '/api/memda/alerts', route => route.fulfill({
      status: 200, contentType: 'application/json', body: JSON.stringify({ alerts: [], summary: null }),
    }));
    await page.routeWebSocket(/.*/, socket => {
      const url = new URL(socket.url());
      if (url.port === '3456' || url.port === '3457') {
        primaryBlockedPaths.push(`${url.port}:${url.pathname}`);
        socket.close({ code: 1008, reason: 'live primary is out of scope' });
        return;
      }
      if (!['localhost', '127.0.0.1'].includes(url.hostname)) {
        externalBlockedHosts.push(url.hostname);
        socket.close({ code: 1008, reason: 'external services are out of scope' });
        return;
      }
      socket.send(JSON.stringify({ type: 'hello', clientId: 'pe-import-backup-client', socketGeneration: 1,
        terminalProtocol: 2, appVersion: { version: 'fixture', terminalProtocol: 2, assetEpoch: 'fixture-assets' } }));
      socket.send(JSON.stringify({ type: 'server-ready' }));
      socket.onMessage(data => {
        let message;
        try { message = JSON.parse(String(data)); }
        catch (_) { pageErrors.push('fixture websocket parse failed'); return; }
        if (message.type === 'list') socket.send(JSON.stringify({ type: 'sessions', sessions: [] }));
      });
    });
    await installPromptRoutes(page, { acceptSaves: true, savedBodies: [] });
    await openCTM(page, { hash: 'prompts' });
    await expect.poll(async () => page.evaluate(async () => {
      const access = window.CTMRootPrivateAccess;
      const lease = access?.capture();
      return window.__ctmBootReady === true && !!lease && await access.verifyCurrent(lease) === true;
    }), { message: 'the page boots with a verified current private-access lease' }).toBe(true);
    await page.evaluate(() => {
      const api = window.PE;
      window.__peOriginalImport = api.importConversations;
      window.__peOriginalBackup = api.createManualBackup;
      api.importConversations = function (...args) {
        const promise = window.__peOriginalImport.apply(this, args);
        window.__peImportPromise = promise;
        return promise;
      };
      api.createManualBackup = function (...args) {
        const promise = window.__peOriginalBackup.apply(this, args);
        window.__peBackupPromise = promise;
        return promise;
      };
      window.__peLeaseA = window.CTMRootPrivateAccess.capture();
    });
    await page.evaluate(() => window.PE.showView('conversations'));
    await expect(page.locator('#pe-conv-list')).toContainText('No Conversations Imported');
    await page.getByRole('button', { name: 'Import All Sessions' }).click();
    await page.waitForFunction(() => window.__peImportBackupFixture.importBodyStarted === true
      && window.__peImportBackupFixture.pendingImportController !== null
      && window.__peImportPromise instanceof Promise);
    expect(await page.evaluate(async () => window.CTMRootPrivateAccess.verifyCurrent(window.__peLeaseA))).toBe(true);
    expect(await page.evaluate(() => window.__peImportBackupFixture.requests.filter(request =>
      request.method === 'POST' && request.path === '/api/conversations/import'))).toEqual([{
      method: 'POST', path: '/api/conversations/import', body: null,
      headers: expect.objectContaining({ 'x-ctm-csrf': 'pe-import-backup-csrf-A' }),
      ownerSessionId: 'pe-import-backup-owner-A',
    }]);

    ownerSessionId = 'pe-import-backup-owner-B';
    ownerGeneration = 602;
    ownerCsrf = 'pe-import-backup-csrf-B';
    const retryResult = await page.evaluate(async ({ sessionId, generation, csrf }) => {
      const fixture = window.__peImportBackupFixture;
      fixture.ownerSessionId = sessionId;
      fixture.ownerGeneration = generation;
      fixture.csrf = csrf;
      const result = await window.retryRootPrivatePreparation();
      const prefsLoaded = window._ctmState?._prefsLoaded;
      if (prefsLoaded && typeof prefsLoaded.then === 'function') await prefsLoaded;
      return result;
    }, { sessionId: ownerSessionId, generation: ownerGeneration, csrf: ownerCsrf });
    expect(retryResult?.ok).toBe(true);
    await expect.poll(async () => page.evaluate(async () => {
      const access = window.CTMRootPrivateAccess;
      const lease = access?.capture();
      return !!lease && access.isCurrent(lease) && !access.isCurrent(window.__peLeaseA)
        && await access.verifyCurrent(lease) === true;
    }), { message: 'the page holds a verified lease distinct from the retired owner A' }).toBe(true);
    await page.evaluate(() => window.PE.showView('backups'));
    await expect(page.locator('#pe-backup-list')).toContainText('fixture-b-existing-manual');
    await expect(page.locator('#pe-backup-status')).toHaveText('1 backup(s)');
    const backupStateBeforeARelease = await page.evaluate(() => ({
      list: document.getElementById('pe-backup-list').innerHTML,
      status: document.getElementById('pe-backup-status').textContent,
      view: window.PE.state.currentView,
      toasts: document.getElementById('toast-container')?.innerText || '',
      conversationGets: window.__peImportBackupFixture.requests.filter(request =>
        request.method === 'GET' && request.path === '/api/conversations').length,
    }));
    const releasedImportA = await page.evaluate(() => window.__peImportBackupFixture.releaseImport());
    expect(releasedImportA).toBe(true);
    const staleImportResult = await page.evaluate(async () => await window.__peImportPromise);
    expect(staleImportResult).toBe(false);
    const backupStateAfterARelease = await page.evaluate(() => ({
      list: document.getElementById('pe-backup-list').innerHTML,
      status: document.getElementById('pe-backup-status').textContent,
      view: window.PE.state.currentView,
      toasts: document.getElementById('toast-container')?.innerText || '',
      conversationGets: window.__peImportBackupFixture.requests.filter(request =>
        request.method === 'GET' && request.path === '/api/conversations').length,
    }));
    expect(backupStateAfterARelease).toEqual(backupStateBeforeARelease);
    expect(await page.evaluate(() => window.CTMRootPrivateAccess.verifyCurrent(window.CTMRootPrivateAccess.capture()))).toBe(true);

    page.once('dialog', async dialog => {
      expect(dialog.type()).toBe('prompt');
      await dialog.accept('B owner backup');
    });
    await page.getByRole('button', { name: 'Backup Now' }).click();
    await page.waitForFunction(() => window.__peBackupPromise instanceof Promise
      && window.__peImportBackupFixture.backupPosts === 1);
    const positiveBackupResult = await page.evaluate(async () => await window.__peBackupPromise);
    expect(positiveBackupResult).toBe(true);
    await expect(page.locator('#pe-backup-list')).toContainText('fixture-B owner backup');
    await expect(page.locator('#pe-backup-status')).toHaveText('2 backup(s)');
    const requests = await page.evaluate(() => window.__peImportBackupFixture.requests);
    const importPost = requests.find(request => request.method === 'POST' && request.path === '/api/conversations/import');
    const backupPost = requests.find(request => request.method === 'POST' && request.path === '/api/backups');
    expect(importPost.body).toBeNull();
    expect(importPost.headers['x-ctm-csrf']).toBe('pe-import-backup-csrf-A');
    expect(importPost.ownerSessionId).toBe('pe-import-backup-owner-A');
    expect(backupPost.body).toBe(JSON.stringify({ label: 'B owner backup' }));
    expect(backupPost.headers['x-ctm-csrf']).toBe('pe-import-backup-csrf-B');
    expect(backupPost.ownerSessionId).toBe('pe-import-backup-owner-B');
    expect(requests.filter(request => request.method === 'POST' && request.path === '/api/conversations/import')).toHaveLength(1);
    expect(await page.evaluate(() => window.__peImportBackupFixture.importPosts)).toBe(1);
    expect(await page.evaluate(() => window.__peImportBackupFixture.backupPosts)).toBe(1);
    expect(unexpectedMutations).toEqual([]);
    expect(primaryBlockedPaths).toEqual([]);
    expect(externalBlockedHosts).toEqual([]);
    expect(pageErrors).toEqual([]);
    expect(consoleErrors).toEqual([]);
    const screenshotPath = testInfo.outputPath('pe-import-a-retired-b-backup-preserved.png');
    await page.screenshot({ path: screenshotPath, fullPage: true });
    await testInfo.attach('pe-import-a-retired-b-backup-preserved', {
      path: screenshotPath, contentType: 'image/png',
    });
    const injectionName = "task-manager-');window.__peRowInjection=1;//-manual.db";
    await page.evaluate(name => {
      const fixture = window.__peImportBackupFixture;
      fixture.backups.push({ name, size: 1024, hasImages: false, createdAt: '2026-10-12T12:02:00.000Z' });
      window.__peRowInjection = 0;
      const originalDeleteBackup = window.PE.deleteBackupItem;
      window.__peDeleteBackupPromise = null;
      window.PE.deleteBackupItem = function (...args) {
        const promise = originalDeleteBackup.apply(this, args);
        window.__peDeleteBackupPromise = promise;
        return promise;
      };
    }, injectionName);
    await page.evaluate(() => window.PE.showView('backups'));
    await expect(page.locator('#pe-backup-list tbody tr')).toHaveCount(3);
    expect(await page.evaluate(async () => {
      const access = window.CTMRootPrivateAccess;
      const lease = access.capture();
      return !!lease && await access.verifyCurrent(lease) === true;
    })).toBe(true);
    let deleteConfirmation = null;
    page.once('dialog', async dialog => {
      deleteConfirmation = dialog.message();
      await dialog.dismiss();
    });
    await page.locator('#pe-backup-list tbody tr').last().getByRole('button', { name: 'Delete' }).click();
    await page.waitForFunction(() => window.__peDeleteBackupPromise instanceof Promise);
    const declinedDeleteResult = await page.evaluate(async () => await window.__peDeleteBackupPromise);
    expect(declinedDeleteResult).toBe(false);
    expect(await page.evaluate(() => window.__peRowInjection)).toBe(0);
    expect(deleteConfirmation).toContain(injectionName);
    const requestsAfterRowProbe = await page.evaluate(() => window.__peImportBackupFixture.requests);
    expect(requestsAfterRowProbe.some(request => request.method === 'DELETE'
      || request.method === 'POST' && request.path === '/api/backups/restore')).toBe(false);
    expect(await page.evaluate(async () => {
      const access = window.CTMRootPrivateAccess;
      const lease = access.capture();
      return !!lease && await access.verifyCurrent(lease) === true;
    })).toBe(true);
    await page.evaluate(() => _rootPrivateRuntime.invalidate());
    const retiredPaneState = await page.evaluate(() => ({
      rootLease: window.CTMRootPrivateAccess.capture(),
      backupList: document.getElementById('pe-backup-list').innerHTML,
      backupStatus: document.getElementById('pe-backup-status').textContent,
    }));
    expect(retiredPaneState.rootLease).toBeNull();
    expect(retiredPaneState.backupList).toBe('');
    expect(retiredPaneState.backupStatus).toBe('');
    expect(pageErrors).toEqual([]);
    expect(consoleErrors).toEqual([]);
  });
});
