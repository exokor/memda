// @ts-check
'use strict';

const { test, expect } = require('@playwright/test');
const path = require('node:path');
const {
  getBaseURL,
  openCTM,
  createSession,
  waitForTerminalOutput,
  installRenderIsolation,
} = require('../helpers/terminal-helpers');

installRenderIsolation(test);

const EXPECTED_QUEUE_DRAFT_503_CONSOLE_ERROR = 'Failed to load resource: the server responded with a status of 503 (Service Unavailable)';
const QUEUE_IMAGE_PREPARATION_TEST = 'actual queue image upload drops retired A normalization and uploads the current B image';
const browserDiagnostics = new WeakMap();

function safeBrowserErrorText(value) {
  return String(value || '').replace(/([?&]token=)[^&\s]+/gi, '$1[redacted]');
}

// The night-1 red reported only
// "expected true, received false" per field; the message now carries the whole received object.
// Messages only -- no wait, timeout or control flow is touched.
const boundedJson = (value, limit = 2000) => {
  const text = JSON.stringify(value);
  return text.length > limit ? `${text.slice(0, limit)}... [truncated ${text.length - limit} chars]` : text;
};

function collectBrowserDiagnostics(page) {
  const diagnostics = { pageErrors: [], consoleErrors: [], expectedQueueDraft503: [], allowQueueDraft503: false,
    primaryBlocked: [], externalBlocked: [] };
  page.on('pageerror', error => diagnostics.pageErrors.push(safeBrowserErrorText(error.message)));
  page.on('console', message => {
    if (message.type() !== 'error') return;
    const text = message.text();
    if (diagnostics.allowQueueDraft503 && text === EXPECTED_QUEUE_DRAFT_503_CONSOLE_ERROR) {
      diagnostics.expectedQueueDraft503.push('deliberate queue-draft fixture 503');
      return;
    }
    diagnostics.consoleErrors.push(safeBrowserErrorText(text));
  });
  browserDiagnostics.set(page, diagnostics);
  return diagnostics;
}

function assertNoUnexpectedBrowserErrors(page) {
  const diagnostics = browserDiagnostics.get(page);
  expect(diagnostics, 'browser error collection was installed before page navigation').toBeTruthy();
  expect({ pageErrors: diagnostics.pageErrors, consoleErrors: diagnostics.consoleErrors }).toEqual({
    pageErrors: [], consoleErrors: [],
  });
}

test.describe('Queue draft chronic-failure policy', () => {
  test.beforeEach(async ({ page }, testInfo) => {
    const isQueueImagePreparationCase = testInfo.title === QUEUE_IMAGE_PREPARATION_TEST;
    collectBrowserDiagnostics(page);
    const diagnostics = browserDiagnostics.get(page);
    await page.route('**/*', async route => {
      const url = new URL(route.request().url());
      if (url.port === '3456' || url.port === '3457') {
        if (url.pathname === '/api/memda/health') {
          await route.fulfill({ status: 200, headers: { 'Access-Control-Allow-Origin': '*', 'Content-Type': 'application/json' },
            body: JSON.stringify({ alerts: [], summary: null }) });
          return;
        }
        if (url.pathname === '/api/memda/alerts') {
          await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ alerts: [], summary: null }) });
          return;
        }
        diagnostics.primaryBlocked.push(`${url.port}:${url.pathname}`);
        await route.abort('blockedbyclient');
        return;
      }
      if (!['localhost', '127.0.0.1'].includes(url.hostname)) {
        diagnostics.externalBlocked.push(url.hostname);
        await route.abort('blockedbyclient');
        return;
      }
      await route.fallback();
    });
    await page.routeWebSocket(/.*/, async route => {
      const url = new URL(route.url());
      if (url.port === '3456' || url.port === '3457') {
        diagnostics.primaryBlocked.push(`${url.port}:${url.pathname}`);
        await route.close({ code: 1008, reason: 'live primary is out of scope' });
        return;
      }
      if (!['localhost', '127.0.0.1'].includes(url.hostname)) {
        diagnostics.externalBlocked.push(url.hostname);
        await route.close({ code: 1008, reason: 'external services are out of scope' });
        return;
      }
      route.connectToServer();
    });
    await page.route(url => url.hostname === 'localhost' && url.pathname === '/api/memda/health', route => route.fulfill({
      status: 200, headers: { 'Access-Control-Allow-Origin': '*', 'Content-Type': 'application/json' },
      body: JSON.stringify({ alerts: [], summary: null }),
    }));
    await page.route(url => url.pathname === '/api/memda/alerts', route => route.fulfill({
      status: 200, contentType: 'application/json', body: JSON.stringify({ alerts: [], summary: null }),
    }));
    await page.route(url => url.pathname === '/api/memda/prompt-purge/legacy-migration', route => route.fulfill({
      status: 200, contentType: 'application/json', body: JSON.stringify({}),
    }));
    await page.route(url => url.pathname === '/api/memda/gws/accounts', route => route.fulfill({
      status: 200, contentType: 'application/json', body: JSON.stringify({ macosNative: { messages: { dbPresent: false, fullDiskAccess: false } } }),
    }));
    await page.route(url => url.pathname === '/api/models/health', route => route.fulfill({
      status: 200, contentType: 'application/json', body: JSON.stringify({ hasHealthyProvider: true, routingNotice: null }),
    }));
    if (!isQueueImagePreparationCase) await openCTM(page);
  });

  test('keeps last-good data, suppresses toast storms, scopes invalidation, and heals', async ({ page }) => {
    test.setTimeout(90_000);

    const sessionId = await createSession(page, 'node', [
      '-e',
      'process.stdout.write("===QUEUE_DRAFT_RESILIENCE===\\n"); setInterval(()=>{},60000)',
    ]);
    const secondSessionId = await createSession(page, 'node', [
      '-e',
      'process.stdout.write("===QUEUE_DRAFT_RESILIENCE_B===\\n"); setInterval(()=>{},60000)',
    ]);
    const thirdSessionId = await createSession(page, 'node', [
      '-e',
      'process.stdout.write("===QUEUE_DRAFT_RESILIENCE_C===\\n"); setInterval(()=>{},60000)',
    ]);
    await waitForTerminalOutput(page, '===QUEUE_DRAFT_RESILIENCE===', { sessionId });

    let failing = false;
    const diagnostics = browserDiagnostics.get(page);
    let draftGets = 0;
    await page.route((url) => url.pathname.startsWith('/api/queue-draft/'), async (route) => {
      const request = route.request();
      if (request.method() !== 'GET') {
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({ ok: true }),
        });
        return;
      }
      draftGets += 1;
      if (failing) {
        await route.fulfill({
          status: 503,
          headers: { 'Retry-After': '0' },
          contentType: 'application/json',
          body: JSON.stringify({ error: 'fixture unavailable' }),
        });
        return;
      }
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          mode: 'manual',
          items: [{
            id: 'saved-item',
            type: 'inline',
            title: 'Last-good draft',
            text: 'Last-good draft',
            status: 'pending',
            images: [],
          }],
        }),
      });
    });

    await page.evaluate(() => toggleQueuePanel());
    await expect(page.locator('#queue-panel')).toBeVisible();
    await page.locator('#qp-session-select').selectOption(sessionId);
    await page.evaluate((sid) => loadQpDraftForSession(sid), sessionId);
    await expect(page.locator('#qp-items-list')).toContainText('Last-good draft');

    await page.evaluate(() => {
      window.__queueDraftToastCreations = 0;
      window.__queueDraftToastObserver = new MutationObserver((records) => {
        for (const record of records) {
          for (const node of record.addedNodes) {
            if (node instanceof HTMLElement && node.dataset.toastKey === 'queue-draft-load') {
              window.__queueDraftToastCreations += 1;
            }
          }
        }
      });
      window.__queueDraftToastObserver.observe(document.getElementById('toast-container'), { childList: true });
    });
    failing = true;
    diagnostics.allowQueueDraft503 = true;
    const failedLoad = page.evaluate((sid) => loadQpDraftForSession(sid), sessionId);
    await expect(page.locator('#qp-items-list')).toContainText('Last-good draft');
    await expect(page.locator('#qp-count')).toContainText('refreshing');
    await failedLoad;

    await expect(page.locator('#qp-items-list')).toContainText('Last-good draft');
    await expect(page.locator('#qp-count')).toContainText('saved view');
    await expect(page.locator('#qp-degraded')).toBeVisible();
    await expect(page.locator('#qp-degraded')).toContainText('Queue draft unavailable');
    await expect(page.locator('#toast-container .toast[data-toast-key="queue-draft-load"]')).toHaveCount(1);

    for (const targetSessionId of [secondSessionId, thirdSessionId]) {
      await page.evaluate(async (sid) => {
        document.getElementById('qp-session-select').value = sid;
        await loadQpDraftForSession(sid);
      }, targetSessionId);
    }
    expect(await page.evaluate(() => window.__queueDraftToastCreations)).toBe(1);
    expect(await page.locator('#toast-container .toast[data-toast-key="queue-draft-load"]').count()).toBeLessThanOrEqual(1);

    const beforeForeignInvalidation = draftGets;
    const revalidateTimersBefore = await page.evaluate(() => [...qpDraftRevalidateTimers.keys()]);
    await page.evaluate(() => onDataChanged({
      type: 'data-changed',
      resource: 'queue-draft',
      method: 'PUT',
      id: 'another-session',
    }));
    // barrier: onDataChanged's own-session branch is the only path that arms the
    // revalidate coalescer, and it does so off the synchronous call. Order after its
    // microtasks (two animation frames) and read the coalescer + fetch counter the
    // former fixed delay stood in for.
    await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    expect(await page.evaluate(() => [...qpDraftRevalidateTimers.keys()]),
      'a foreign queue-draft change must not arm a revalidate for this session').toEqual(revalidateTimersBefore);
    expect(draftGets).toBe(beforeForeignInvalidation);

    failing = false;
    diagnostics.allowQueueDraft503 = false;
    await page.evaluate(async (sid) => {
      document.getElementById('qp-session-select').value = sid;
      await loadQpDraftForSession(sid);
    }, sessionId);
    await expect(page.locator('#qp-degraded')).toBeHidden();
    await expect(page.locator('#toast-container .toast[data-toast-key="queue-draft-load"]')).toHaveCount(0);
    await expect(page.locator('#qp-items-list')).toContainText('Last-good draft');
    assertNoUnexpectedBrowserErrors(page);

    // The read-only mirror feature is removed rather than repaired, so no ro-mirror toast exists to assert.
  });

  test('full page suppresses retired-owner queue draft sync and queued save', async ({ page }, testInfo) => {
    test.setTimeout(90_000);
    let owner = 'A';
    const puts = [];
    let heldQueueBody = true;
    await page.route('**/api/auth/me', route => route.fulfill({
      status: 200, contentType: 'application/json',
      body: JSON.stringify({ auth: { authenticated: true, source: 'microsoft-owner-session', isLoopback: false,
        principal: { kind: 'owner' }, ownerSessionId: `queue-draft-browser-${owner}`, ownerGeneration: owner === 'A' ? 1 : 2 } }),
    }));
    await page.route('**/api/instance/manifest', route => route.fulfill({
      status: 200, contentType: 'application/json', body: JSON.stringify({
        ok: true, instanceId: 'queue-draft-owner-browser',
        identity: { instanceId: 'queue-draft-owner-browser' },
      }),
    }));
    // The private scope reads auth + manifest in ONE atomic request, so the
    // owner flip this test performs has to be visible on that read too.
    await page.route('**/api/auth/identity', route => route.fulfill({
      status: 200, contentType: 'application/json', body: JSON.stringify({ ok: true, auth: {
        authenticated: true, source: 'microsoft-owner-session', isLoopback: false,
        principal: { kind: 'owner' }, ownerSessionId: `queue-draft-browser-${owner}`, ownerGeneration: owner === 'A' ? 1 : 2,
      }, manifest: {
        ok: true, instanceId: 'queue-draft-owner-browser',
        identity: { instanceId: 'queue-draft-owner-browser' },
      } }),
    }));
    await page.route(url => url.pathname.startsWith('/api/queues/'), route => route.fulfill({
      status: 200, contentType: 'application/json',
      headers: heldQueueBody ? { 'x-queue-draft-held-body': 'yes' } : {},
      body: JSON.stringify({ sessionId: 'queue-draft-same-id', status: 'running', items: [] }),
    }));
    await page.route(url => url.pathname === '/api/queue-draft/queue-draft-same-id', async route => {
      if (route.request().method() === 'PUT') {
        puts.push({ url: route.request().url(), body: route.request().postDataJSON() });
        await route.fulfill({ status: 204 });
        return;
      }
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({
        mode: 'manual', items: [{ id: 'B-item', type: 'inline', title: 'B', text: 'B draft', status: 'pending', images: [] }],
      }) });
    });

    await page.evaluate(async () => {
      const nativeJson = Response.prototype.json;
      Response.prototype.json = function heldQueueResponseJson(...args) {
        if (this.headers.get('x-queue-draft-held-body') === 'yes') {
          window.__queueDraftBodyEntered = true;
          return new Promise((resolve, reject) => {
            window.__releaseQueueDraftBody = () => nativeJson.apply(this, args).then(resolve, reject);
          });
        }
        return nativeJson.apply(this, args);
      };
      _rootPrivateRuntime.invalidate();
      await _rootPrivateRuntime.prepare();
      const sid = 'queue-draft-same-id';
      const resident = { id: sid, meta: { label: 'Queue draft fixture' } };
      state.sessions.set(sid, resident);
      state.token = 'token-A';
      qpCurrentSession = sid;
      qpDraftLoadSeq = 44;
      qpDraftLoading = false;
      qpItems = [{ id: 'A-item', type: 'inline', title: 'A', text: 'A draft', status: 'pending', statusUpdatedAt: 1, images: [] }];
      const owner = qpDraftLifetime.capture(sid, 44, { viewScoped: false });
      qpDraftLoadState.set(sid, { generation: 1, _qpOwnerIdentity: owner.identity, lastGoodItems: [], lastGoodMode: 'manual', lastGoodAt: 0 });
      let releaseSave;
      const prior = new Promise(resolve => { releaseSave = resolve; });
      qpDraftSaveChains.set(sid, { identity: owner.identity, promise: prior });
      window.__releaseQueueDraftSaveGate = releaseSave;
      window.__queueDraftEffects = { apply: 0, sync: 0, render: 0 };
      window.__trackingQueueDraftSync = true;
      const apply = applyQueueStateSnapshot;
      applyQueueStateSnapshot = data => { if (window.__trackingQueueDraftSync && data?.sessionId === sid) window.__queueDraftEffects.apply += 1; return apply(data); };
      const sync = syncQpItemsFromQueueState;
      syncQpItemsFromQueueState = data => { if (window.__trackingQueueDraftSync && data?.sessionId === sid) window.__queueDraftEffects.sync += 1; return sync(data); };
      const render = renderQueueBar;
      renderQueueBar = (...args) => { if (window.__trackingQueueDraftSync) window.__queueDraftEffects.render += 1; return render(...args); };
      window.__queueDraftSyncPromise = syncQpDraftWithServerQueue(sid, 44);
      window.__queueDraftSavePromise = saveQpDraft();
    });
    await page.waitForFunction(() => window.__queueDraftBodyEntered === true);
    await page.waitForFunction(() => qpDraftSavePendingCounts.get('queue-draft-same-id')?.count === 1);

    owner = 'B';
    await page.evaluate(async () => {
      _rootPrivateRuntime.invalidate();
      await _rootPrivateRuntime.prepare();
      const sid = 'queue-draft-same-id';
      state.sessions.set(sid, { id: sid, meta: { label: 'Queue draft fixture' } });
      state.token = 'token-B';
    });
    await page.evaluate(() => {
      window.__releaseQueueDraftBody();
      window.__releaseQueueDraftSaveGate();
    });
    expect(await page.evaluate(async () => {
      const syncResult = await window.__queueDraftSyncPromise;
      const saveResult = await window.__queueDraftSavePromise;
      window.__trackingQueueDraftSync = false;
      return [syncResult, saveResult, window.__queueDraftEffects];
    })).toEqual([false, false, { apply: 0, sync: 0, render: 0 }]);
    expect(puts).toEqual([]);

    heldQueueBody = false;
    await page.evaluate(async () => {
      document.getElementById('queue-panel').style.display = 'flex';
      document.getElementById('queue-panel-resize').style.display = 'block';
      state.queuePanelOpen = true;
      await loadQpDraftForSession('queue-draft-same-id');
      qpItems[0].text = 'B current draft';
      qpItems[0].title = 'B current draft';
      renderQpItems();
      await saveQpDraft();
    });
    expect(puts).toHaveLength(1);
    expect(new URL(puts[0].url).searchParams.get('token')).toBe('token-B');
    expect(puts[0].body.items[0].text).toBe('B current draft');
    await expect(page.locator('#qp-items-list')).toContainText('B current draft');
    const screenshotPath = process.env.CTM_RENDER_OUTPUT_DIR
      ? path.join(process.env.CTM_RENDER_OUTPUT_DIR, 'queue-draft-current-B.png')
      : testInfo.outputPath('queue-draft-current-B.png');
    await page.screenshot({ path: screenshotPath, fullPage: true });
    await testInfo.attach('queue-draft-current-B-positive.png', {
      path: screenshotPath, contentType: 'image/png',
    });
    assertNoUnexpectedBrowserErrors(page);
  });

  test('full page prompt picker keeps a held A result out of same-id B and accepts the current B selection', async ({ page }, testInfo) => {
    test.setTimeout(90_000);
    let owner = 'A';
    const puts = [];
    await page.route('**/api/auth/me', route => route.fulfill({
      status: 200, contentType: 'application/json',
      body: JSON.stringify({ auth: { authenticated: true, source: 'microsoft-owner-session', isLoopback: false,
        principal: { kind: 'owner' }, ownerSessionId: `queue-picker-browser-${owner}`, ownerGeneration: owner === 'A' ? 1 : 2 } }),
    }));
    await page.route('**/api/instance/manifest', route => route.fulfill({
      status: 200, contentType: 'application/json', body: JSON.stringify({
        ok: true, instanceId: 'queue-picker-owner-browser',
        identity: { instanceId: 'queue-picker-owner-browser' },
      }),
    }));
    // The private scope reads auth + manifest in ONE atomic request, so the
    // owner flip this test performs has to be visible on that read too.
    await page.route('**/api/auth/identity', route => route.fulfill({
      status: 200, contentType: 'application/json', body: JSON.stringify({ ok: true, auth: {
        authenticated: true, source: 'microsoft-owner-session', isLoopback: false,
        principal: { kind: 'owner' }, ownerSessionId: `queue-picker-browser-${owner}`, ownerGeneration: owner === 'A' ? 1 : 2,
      }, manifest: {
        ok: true, instanceId: 'queue-picker-owner-browser',
        identity: { instanceId: 'queue-picker-owner-browser' },
      } }),
    }));
    await page.route(url => url.pathname.startsWith('/api/prompts/'), route => {
      const promptId = new URL(route.request().url()).pathname.split('/').pop();
      const prompt = promptId === '41'
        ? { title: 'A private prompt', content: 'A private prompt body', images: [] }
        : { title: 'B current prompt', content: 'B current prompt body', images: [] };
      return route.fulfill({
        status: promptId === '41' || promptId === '92' ? 200 : 404,
        contentType: 'application/json',
        headers: promptId === '41' ? { 'x-queue-picker-held-body': 'yes' } : {},
        body: JSON.stringify(prompt),
      });
    });
    await page.route(url => url.pathname === '/api/queue-draft/queue-picker-same-id', async route => {
      if (route.request().method() === 'PUT') {
        puts.push({ url: route.request().url(), body: route.request().postDataJSON() });
        await route.fulfill({ status: 204 });
        return;
      }
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ mode: 'manual', items: [] }) });
    });

    await page.evaluate(async () => {
      const nativeJson = Response.prototype.json;
      Response.prototype.json = function heldQueuePickerResponseJson(...args) {
        if (this.headers.get('x-queue-picker-held-body') === 'yes') {
          window.__queuePickerBodyEntered = true;
          let bodyRead;
          return new Promise((resolve, reject) => {
            window.__releaseQueuePickerBody = () => {
              if (!bodyRead) bodyRead = nativeJson.apply(this, args).then(resolve, reject);
              return bodyRead;
            };
          });
        }
        return nativeJson.apply(this, args);
      };
      await _rootPrivateRuntime.invalidate();
      await _rootPrivateRuntime.prepare();
      const sessionId = 'queue-picker-same-id';
      state.sessions.set(sessionId, { id: sessionId, meta: { label: 'A prompt fixture' } });
      state.token = 'token-A';
      qpCurrentSession = sessionId;
      qpDraftLoadSeq = 41;
      qpDraftLoading = false;
      qpMode = 'manual';
      qpItems = [{ id: 'A-item', type: 'inline', title: 'A draft', text: 'A private draft', status: 'pending', images: [] }];
      const picker = document.getElementById('qp-prompt-select');
      picker.innerHTML = '<option value="41">A prompt</option><option value="92">B prompt</option>';
      picker.value = '41';
      const ownerA = qpDraftLifetime.capture(sessionId, qpDraftLoadSeq);
      ownerA.items = qpItems;
      qpDraftLoadState.set(sessionId, { generation: 1, _qpOwnerIdentity: ownerA.identity,
        lastGoodItems: [], lastGoodMode: 'manual', lastGoodAt: 0 });
      qpDraftLifetime.finish(ownerA);
      const panel = document.getElementById('queue-panel');
      panel.style.display = 'flex';
      document.getElementById('queue-panel-resize').style.display = 'block';
      state.queuePanelOpen = true;
      window.__originalQueuePickerSave = saveQpDraft;
      window.__originalQueuePickerRender = renderQpItems;
      window.__queuePickerEffects = { saves: 0, renders: 0 };
      saveQpDraft = owner => {
        window.__queuePickerEffects.saves += 1;
        return window.__originalQueuePickerSave(owner);
      };
      renderQpItems = (...args) => {
        window.__queuePickerEffects.renders += 1;
        return window.__originalQueuePickerRender(...args);
      };
      window.__queuePickerAHandlerPromise = addSelectedPromptToQp();
    });
    await page.waitForFunction(() => window.__queuePickerBodyEntered === true);

    owner = 'B';
    await page.evaluate(async () => {
      await _rootPrivateRuntime.invalidate();
      await _rootPrivateRuntime.prepare();
      const sessionId = 'queue-picker-same-id';
      state.sessions.set(sessionId, { id: sessionId, meta: { label: 'B prompt fixture' } });
      state.token = 'token-B';
      qpCurrentSession = sessionId;
      qpDraftLoadSeq = 42;
      qpDraftLoading = false;
      qpMode = 'manual';
      qpItems = [{ id: 'B-item', type: 'inline', title: 'B draft', text: 'B current draft', status: 'pending', images: [] }];
      const picker = document.getElementById('qp-prompt-select');
      picker.innerHTML = '<option value="41">A prompt</option><option value="92">B prompt</option>';
      picker.value = '92';
      const ownerB = qpDraftLifetime.capture(sessionId, qpDraftLoadSeq);
      ownerB.items = qpItems;
      qpDraftLoadState.set(sessionId, { generation: 1, _qpOwnerIdentity: ownerB.identity,
        lastGoodItems: [], lastGoodMode: 'manual', lastGoodAt: 0 });
      qpDraftLifetime.finish(ownerB);
      window.__originalQueuePickerRender();
      window.__queuePickerEffects = { saves: 0, renders: 0 };
    });

    const aResult = await page.evaluate(async () => {
      window.__releaseQueuePickerBody();
      return await window.__queuePickerAHandlerPromise;
    });
    expect(aResult).toBe(false);
    expect(await page.evaluate(() => ({
      items: qpItems.map(item => ({ id: item.id, title: item.title, text: item.text })),
      selected: document.getElementById('qp-prompt-select').value,
      effects: window.__queuePickerEffects,
      cache: qpDraftLoadState.get('queue-picker-same-id')?.lastGoodItems,
    }))).toEqual({
      items: [{ id: 'B-item', title: 'B draft', text: 'B current draft' }],
      selected: '92', effects: { saves: 0, renders: 0 }, cache: [],
    });
    expect(puts).toEqual([]);

    const bResult = await page.evaluate(async () => {
      document.getElementById('qp-prompt-select').value = '92';
      return await addSelectedPromptToQp();
    });
    expect(bResult).toBe(true);
    expect(puts).toHaveLength(1);
    expect(new URL(puts[0].url).searchParams.get('token')).toBe('token-B');
    expect(puts[0].body.items.some(item => item.promptId === 92 && item.text === 'B current prompt body')).toBe(true);
    await expect(page.locator('#qp-items-list')).toContainText('B current prompt');
    assertNoUnexpectedBrowserErrors(page);
    const screenshotPath = process.env.CTM_RENDER_OUTPUT_DIR
      ? path.join(process.env.CTM_RENDER_OUTPUT_DIR, 'queue-picker-current-B.png')
      : testInfo.outputPath('queue-picker-current-B.png');
    await page.screenshot({ path: screenshotPath, fullPage: true });
    await testInfo.attach('queue-picker-current-B-positive.png', { path: screenshotPath, contentType: 'image/png' });
    await page.evaluate(() => _rootPrivateRuntime.invalidate());
  });

  test('a genuine retired A disposer cannot dispose or clear an aliased B draft resource', async ({ page }) => {
    let owner = 'A';
    await page.route('**/api/auth/me', route => route.fulfill({
      status: 200, contentType: 'application/json',
      body: JSON.stringify({ auth: { authenticated: true, source: 'microsoft-owner-session', isLoopback: false,
        principal: { kind: 'owner' }, ownerSessionId: `queue-draft-alias-${owner}`, ownerGeneration: owner === 'A' ? 1 : 2 } }),
    }));
    await page.route('**/api/instance/manifest', route => route.fulfill({
      status: 200, contentType: 'application/json', body: JSON.stringify({
        ok: true, instanceId: 'queue-draft-alias-browser', identity: { instanceId: 'queue-draft-alias-browser' },
      }),
    }));
    // The private scope reads auth + manifest in ONE atomic request, so the
    // owner flip this test performs has to be visible on that read too.
    await page.route('**/api/auth/identity', route => route.fulfill({
      status: 200, contentType: 'application/json', body: JSON.stringify({ ok: true, auth: {
        authenticated: true, source: 'microsoft-owner-session', isLoopback: false,
        principal: { kind: 'owner' }, ownerSessionId: `queue-draft-alias-${owner}`, ownerGeneration: owner === 'A' ? 1 : 2,
      }, manifest: {
        ok: true, instanceId: 'queue-draft-alias-browser', identity: { instanceId: 'queue-draft-alias-browser' },
      } }),
    }));
    await page.evaluate(async () => {
      const sid = 'queue-draft-alias-same-id';
      const runtime = window.CTMRootPrivateStateRuntime.createRootPrivateStateRuntime({
        window, desktopAccess: window.DesktopOwnerAccess, scopeApi: window.CTMPrivateStateScope,
      });
      const lease = await runtime.prepare();
      window.__queueDraftAliasRuntimeA = runtime;
      window.CTMRootPrivateAccess = runtime.createAccessFacade();
      state.sessions.set(sid, { id: sid, owner: 'A' });
      qpCurrentSession = sid;
      qpDraftLoadSeq = 75;
      window.__queueDraftAliasAbortCount = 0;
      qpItems = [{ id: 'shared-item', text: 'shared', title: 'shared', status: 'pending', images: [{
        _uploadAbortController: { abort() { window.__queueDraftAliasAbortCount += 1; } },
      }] }];
      const context = qpDraftLifetime.capture(sid, 75, { viewScoped: false });
      context.items = qpItems;
      window.__queueDraftAliasContextA = context;
      qpDraftLoadState.set(sid, { generation: 1, _qpOwnerIdentity: context.identity, lastGoodItems: ['A-cache'] });
      window.__queueDraftAliasLeaseA = lease;
    });
    owner = 'B';
    await page.evaluate(async () => {
      const sid = 'queue-draft-alias-same-id';
      const runtime = window.CTMRootPrivateStateRuntime.createRootPrivateStateRuntime({
        window, desktopAccess: window.DesktopOwnerAccess, scopeApi: window.CTMPrivateStateScope,
      });
      const lease = await runtime.prepare();
      window.__queueDraftAliasRuntimeB = runtime;
      window.CTMRootPrivateAccess = runtime.createAccessFacade();
      state.sessions.set(sid, { id: sid, owner: 'B' });
      window.__queueDraftAliasSharedItems = qpItems;
      const context = qpDraftLifetime.capture(sid, 75, { viewScoped: false });
      context.items = qpItems;
      window.__queueDraftAliasContextB = context;
      qpDraftLoadState.set(sid, { generation: 2, _qpOwnerIdentity: context.identity, lastGoodItems: ['B-cache'] });
      window.__queueDraftAliasLeaseB = lease;
    });
    await page.evaluate(() => window.__queueDraftAliasRuntimeA.invalidate());
    const aliasState = await page.evaluate(() => ({
      sameResidentItems: qpItems === window.__queueDraftAliasSharedItems,
      abortCount: window.__queueDraftAliasAbortCount,
      cache: qpDraftLoadState.get('queue-draft-alias-same-id')?.lastGoodItems,
      bLeaseCurrent: window.CTMRootPrivateAccess.isCurrent(window.__queueDraftAliasLeaseB),
    }));
    expect(aliasState, `aliased B draft resource after A.invalidate(): ${boundedJson(aliasState)}`)
      .toEqual({ sameResidentItems: true, abortCount: 0, cache: ['B-cache'], bLeaseCurrent: true });
    assertNoUnexpectedBrowserErrors(page);
    await page.evaluate(() => window.__queueDraftAliasRuntimeB.invalidate());
  });

  test('a current revalidation timer survives its caller finishing during verification and reloads the current draft', async ({ page }, testInfo) => {
    test.setTimeout(60_000);
    let holdNextAuthRead = false;
    let notifyAuthRead;
    let releaseAuthRead;
    const authReadEntered = new Promise(resolve => { notifyAuthRead = resolve; });
    const authReadGate = new Promise(resolve => { releaseAuthRead = resolve; });
    let draftGets = 0;
    let draftText = 'Current B draft before revalidation';
    await page.route('**/api/auth/me', async route => {
      if (holdNextAuthRead) {
        holdNextAuthRead = false;
        notifyAuthRead();
        await authReadGate;
      }
      await route.fulfill({
        status: 200, contentType: 'application/json',
        body: JSON.stringify({ auth: { authenticated: true, source: 'microsoft-owner-session', isLoopback: false,
          principal: { kind: 'owner' }, ownerSessionId: 'queue-revalidate-current-owner', ownerGeneration: 1 } }),
      });
    });
    await page.route('**/api/instance/manifest', route => route.fulfill({
      status: 200, contentType: 'application/json', body: JSON.stringify({
        ok: true, instanceId: 'queue-revalidate-current-instance',
        identity: { instanceId: 'queue-revalidate-current-instance' },
      }),
    }));
    // The private scope reads auth + manifest in ONE atomic request; this
    // test holds that read (it used to hold the bracketing /api/auth/me read).
    await page.route('**/api/auth/identity', async route => {
      if (holdNextAuthRead) {
        holdNextAuthRead = false;
        notifyAuthRead();
        await authReadGate;
      }
      await route.fulfill({
        status: 200, contentType: 'application/json',
        body: JSON.stringify({ ok: true, auth: { authenticated: true, source: 'microsoft-owner-session', isLoopback: false,
          principal: { kind: 'owner' }, ownerSessionId: 'queue-revalidate-current-owner', ownerGeneration: 1 },
        manifest: { ok: true, instanceId: 'queue-revalidate-current-instance',
          identity: { instanceId: 'queue-revalidate-current-instance' } } }),
      });
    });

    const sessionId = 'queue-revalidate-current-session';
    await page.route(url => url.pathname === `/api/queue-draft/${sessionId}`, async route => {
      if (route.request().method() !== 'GET') {
        await route.fulfill({ status: 204 });
        return;
      }
      draftGets += 1;
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({
        mode: 'manual', items: [{ id: 'current-item', type: 'inline', title: draftText,
          text: draftText, status: 'pending', images: [] }],
      }) });
    });
    await page.route(url => url.pathname === `/api/queues/${sessionId}`, route => route.fulfill({ status: 204 }));
    await page.evaluate(async sid => {
      await _rootPrivateRuntime.invalidate();
      await _rootPrivateRuntime.prepare();
      state.sessions.set(sid, { id: sid, meta: { label: 'Queue revalidation fixture' } });
      state.token = 'token-B';
      qpCurrentSession = sid;
      qpDraftLoadSeq = 0;
      qpItems = [];
      qpMode = 'manual';
      const panel = document.getElementById('queue-panel');
      panel.style.display = 'flex';
      document.getElementById('queue-panel-resize').style.display = 'block';
      state.queuePanelOpen = true;
      const select = document.getElementById('qp-session-select');
      select.innerHTML = `<option value="${sid}">Current queue fixture</option>`;
      select.value = sid;
      await loadQpDraftForSession(sid);
    }, sessionId);
    await expect(page.locator('#queue-panel')).toBeVisible();
    await expect(page.locator('#qp-items-list')).toContainText('Current B draft before revalidation');
    const initialGets = draftGets;

    holdNextAuthRead = true;
    await page.evaluate(() => {
      const sid = qpCurrentSession;
      const parent = qpDraftLifetime.capture(sid, qpDraftLoadSeq);
      qpDraftLoadState.get(sid).stale = true;
      window.__queueRevalidationParent = parent;
      window.__queueRevalidationPromise = qpScheduleDraftRevalidate(sid, 'browser-current-handoff', parent);
      qpDraftLifetime.finish(parent);
    });
    await authReadEntered;
    const heldSnapshot = await page.evaluate(() => {
      const sid = qpCurrentSession;
      const timer = qpDraftRevalidateTimers.get(sid);
      return {
        parentFinished: window.__queueRevalidationParent.finished,
        timerExists: !!timer,
        loading: qpDraftLoading,
        visibleText: document.getElementById('qp-items-list').innerText,
        cachedText: qpDraftLoadState.get(sid)?.lastGoodItems?.[0]?.text,
      };
    });
    expect(heldSnapshot).toEqual({
      parentFinished: true,
      timerExists: false,
      loading: false,
      visibleText: expect.stringContaining('Current B draft before revalidation'),
      cachedText: 'Current B draft before revalidation',
    });

    draftText = 'Current B draft after revalidation';
    releaseAuthRead();
    expect(await page.evaluate(() => window.__queueRevalidationPromise)).toBe(true);
    expect(await page.evaluate(() => {
      const timer = qpDraftRevalidateTimers.get(qpCurrentSession);
      return { timerExists: !!timer, timerCurrent: !!timer && qpDraftLifetime.current(timer) };
    })).toEqual({ timerExists: true, timerCurrent: true });
    await page.waitForResponse(response => response.url().includes(`/api/queue-draft/${sessionId}`)
      && response.request().method() === 'GET' && draftGets > initialGets);
    await expect(page.locator('#qp-items-list')).toContainText('Current B draft after revalidation');
    const refreshedState = await page.evaluate(sid => ({
      timerPresent: qpDraftRevalidateTimers.has(sid),
      cacheText: qpDraftLoadState.get(sid)?.lastGoodItems?.[0]?.text,
      currentSession: qpCurrentSession,
      loadError: qpDraftLoadError,
    }), sessionId);
    expect({ ...refreshedState, gets: draftGets }).toEqual({
      gets: initialGets + 1,
      timerPresent: false,
      cacheText: 'Current B draft after revalidation',
      currentSession: sessionId,
      loadError: '',
    });
    assertNoUnexpectedBrowserErrors(page);
    const screenshotPath = process.env.CTM_RENDER_OUTPUT_DIR
      ? path.join(process.env.CTM_RENDER_OUTPUT_DIR, 'queue-revalidation-current-positive.png')
      : testInfo.outputPath('queue-revalidation-current-positive.png');
    await page.screenshot({ path: screenshotPath, fullPage: true });
    await testInfo.attach('queue-revalidation-current-positive.png', {
      path: screenshotPath, contentType: 'image/png',
    });
    await page.evaluate(() => _rootPrivateRuntime.invalidate());
  });

  test(QUEUE_IMAGE_PREPARATION_TEST, async ({ page }, testInfo) => {
    test.setTimeout(90_000);
    const sessionId = 'queue-image-owner-same-session';
    let owner = 'A';
    const uploadPosts = [];
    const draftWrites = [];
    let fixtureImageBytes = null;
    const diagnostics = browserDiagnostics.get(page);
    const appOrigin = new URL(getBaseURL()).origin;

    await page.route('**/api/auth/me', route => route.fulfill({
      status: 200, contentType: 'application/json', body: JSON.stringify({ auth: {
        authenticated: true, source: 'microsoft-owner-session', isLoopback: false,
        principal: { kind: 'owner' }, ownerSessionId: `queue-image-owner-${owner}`, ownerGeneration: owner === 'A' ? 811 : 812,
        ownerExpiresAt: 1900000000000, ownerIdleExpiresAt: 1899999900000,
      } }),
    }));
    await page.route('**/api/auth/owner/status', route => route.fulfill({ status: 200,
      contentType: 'application/json', body: JSON.stringify({ configured: true, enabled: true, loginAvailable: true, state: 'bound' }) }));
    await page.route('**/api/auth/owner/session', route => route.fulfill({ status: 200, contentType: 'application/json',
      body: JSON.stringify({ csrfToken: `queue-image-csrf-${owner}`, sessionId: `queue-image-owner-${owner}`,
        expiresAt: 1900000000000, idleExpiresAt: 1899999900000 }) }));
    await page.route('**/api/auth/ws-ticket', route => route.fulfill({ status: 200,
      contentType: 'application/json', body: JSON.stringify({ ticket: 'queue-image-ws-ticket' }) }));
    await page.route('**/api/auth/owner/activity', route => route.fulfill({ status: 204, body: '' }));
    await page.route('**/api/instance/manifest', route => route.fulfill({
      status: 200, contentType: 'application/json', body: JSON.stringify({
        ok: true, instanceId: 'queue-image-browser-instance',
        identity: { instanceId: 'queue-image-browser-instance' },
      }),
    }));
    // The private scope reads auth + manifest in ONE atomic request, so the
    // owner flip this test performs has to be visible on that read too.
    await page.route('**/api/auth/identity', route => route.fulfill({
      status: 200, contentType: 'application/json', body: JSON.stringify({ ok: true, auth: {
        authenticated: true, source: 'microsoft-owner-session', isLoopback: false,
        principal: { kind: 'owner' }, ownerSessionId: `queue-image-owner-${owner}`, ownerGeneration: owner === 'A' ? 811 : 812,
        ownerExpiresAt: 1900000000000, ownerIdleExpiresAt: 1899999900000,
      }, manifest: {
        ok: true, instanceId: 'queue-image-browser-instance',
        identity: { instanceId: 'queue-image-browser-instance' },
      } }),
    }));
    await page.routeWebSocket(/.*/, route => {
      const url = new URL(route.url());
      if (url.port === '3456' || url.port === '3457') {
        diagnostics.primaryBlocked.push(`${url.port}:${url.pathname}`);
        route.close({ code: 1008, reason: 'live primary is out of scope' });
        return;
      }
      if (!['localhost', '127.0.0.1'].includes(url.hostname)) {
        diagnostics.externalBlocked.push(url.hostname);
        route.close({ code: 1008, reason: 'external services are out of scope' });
        return;
      }
      route.onMessage(() => {});
    });
    await page.route(url => url.origin === appOrigin && url.pathname === '/api/mobile/attachments/upload', async route => {
      const request = route.request();
      if (owner === 'B') fixtureImageBytes = request.postDataBuffer();
      uploadPosts.push({ method: request.method(), path: new URL(request.url()).pathname,
        token: new URL(request.url()).searchParams.get('token'), csrf: request.headers()['x-ctm-csrf'], owner });
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({
        id: `fixture-image-${owner}`, filename: `fixture-${owner.toLowerCase()}.png`, path: '',
      }) });
    });
    await page.route(url => url.origin === appOrigin && url.pathname === '/api/images/file/fixture-b.png', async route => {
      if (route.request().method() !== 'GET' || !fixtureImageBytes) {
        await route.fulfill({ status: 404, body: '' });
        return;
      }
      await route.fulfill({ status: 200, contentType: 'image/png', body: fixtureImageBytes });
    });
    await page.route(url => url.origin === appOrigin && url.pathname === `/api/queue-draft/${sessionId}`, async route => {
      if (route.request().method() === 'PUT') {
        draftWrites.push(route.request().postDataJSON());
        await route.fulfill({ status: 204, body: '' });
        return;
      }
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ mode: 'manual', items: [] }) });
    });

    // beforeEach skips its legacy boot only for this case; all egress guards and routes are
    // already installed, so this owner-A boot is the first page navigation.
    await page.goto(`${appOrigin}/index.html`, { waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => window.__ctmBootReady === true
      && Boolean(window.CTMRootPrivateAccess?.capture?.()));
    const ownerAPreparation = await page.evaluate(async () => {
      const result = await window.retryRootPrivatePreparation();
      const transport = window.DesktopOwnerAccess.getDiagnosticTransport();
      return { result, ownerActive: window.DesktopOwnerAccess.isOwnerActive(), csrf: transport?.headers?.['X-CTM-CSRF'] || '' };
    });
    expect(ownerAPreparation).toEqual({ result: { ok: true }, ownerActive: true, csrf: 'queue-image-csrf-A' });
    await page.evaluate(() => {
      window.__queueImageActualNormalize = window.CTMImage.normalizeForProvider;
      window.__queueImageNormalizeEntered = false;
      window.__releaseQueueImageNormalize = null;
      window.CTMImage.normalizeForProvider = async function fixtureHeldNormalization(blob, options) {
        if (window.__queueImageNormalizeEntered) return window.__queueImageActualNormalize.call(this, blob, options);
        window.__queueImageNormalizeEntered = true;
        await new Promise(resolve => { window.__releaseQueueImageNormalize = resolve; });
        return window.__queueImageActualNormalize.call(this, blob, options);
      };
      window.__queueImageActualResolve = qpResolveImageUpload;
      qpResolveImageUpload = (...args) => {
        const promise = window.__queueImageActualResolve(...args);
        if (!window.__queueImageUploadA) window.__queueImageUploadA = promise;
        else window.__queueImageUploadB = promise;
        return promise;
      };
    });

    try {
      await page.evaluate(async sid => {
        state.sessions.set(sid, { id: sid, meta: { label: 'Image owner A' } });
        qpCurrentSession = sid;
        qpDraftLoadSeq = 811;
        qpItems = [];
        qpInlineImages.splice(0);
        document.getElementById('queue-panel').style.display = 'flex';
        document.getElementById('queue-panel-resize').style.display = 'block';
        state.queuePanelOpen = true;
        const select = document.getElementById('qp-session-select');
        select.innerHTML = `<option value="${sid}">Image owner fixture</option>`;
        select.value = sid;
        await loadQpDraftForSession(sid);
        const saveOwner = qpDraftLifetime.capture(sid, qpDraftLoadSeq);
        const canSave = qpDraftCanSave(sid, saveOwner);
        qpDraftLifetime.finish(saveOwner);
        if (!canSave) throw new Error('owner A draft did not load into the actual saveable state');
        window.__queueImageLeaseA = window.CTMRootPrivateAccess.capture();
        const canvas = document.createElement('canvas');
        canvas.width = 2;
        canvas.height = 2;
        canvas.getContext('2d').fillRect(0, 0, 2, 2);
        const blob = await new Promise(resolve => canvas.toBlob(resolve, 'image/png'));
        window.__queueImageA = qpAttachPendingImageToTarget(document.getElementById('qp-inline-input'), blob, 'a.png', 'inline');
      }, sessionId);
      await page.waitForFunction(() => window.__queueImageNormalizeEntered === true);
      expect(uploadPosts).toEqual([]);

      owner = 'B';
      await page.evaluate(async sid => {
        // retryBootstrap refreshes both DesktopOwnerAccess and the private Root lease.
        const result = await window.retryRootPrivatePreparation();
        if (!result?.ok || !window.DesktopOwnerAccess.isOwnerActive()) throw new Error('owner B desktop preparation failed');
        state.sessions.set(sid, { id: sid, meta: { label: 'Image owner B' } });
        qpCurrentSession = sid;
        qpDraftLoadSeq = 812;
        qpItems = [];
        qpInlineImages.splice(0);
        document.getElementById('qp-inline-input').value = '';
        const select = document.getElementById('qp-session-select');
        select.innerHTML = `<option value="${sid}">Image owner fixture</option>`;
        select.value = sid;
        await loadQpDraftForSession(sid);
        const saveOwner = qpDraftLifetime.capture(sid, qpDraftLoadSeq);
        const canSave = qpDraftCanSave(sid, saveOwner);
        qpDraftLifetime.finish(saveOwner);
        if (!canSave) throw new Error('owner B draft did not load into the actual saveable state');
        window.__queueImageLeaseB = window.CTMRootPrivateAccess.capture();
      }, sessionId);
      expect(await page.evaluate(() => ({
        ownerActive: window.DesktopOwnerAccess.isOwnerActive(),
        csrf: window.DesktopOwnerAccess.getDiagnosticTransport()?.headers?.['X-CTM-CSRF'] || '',
        leaseCurrent: window.CTMRootPrivateAccess.isCurrent(window.__queueImageLeaseB),
      }))).toEqual({ ownerActive: true, csrf: 'queue-image-csrf-B', leaseCurrent: true });
      await page.evaluate(() => window.__releaseQueueImageNormalize());
      expect(await page.evaluate(async () => await window.__queueImageUploadA)).toBe(false);
      expect(uploadPosts).toEqual([]);
      expect(await page.evaluate(() => ({
        inlineImages: qpInlineImages.length,
        queueItems: qpItems.length,
        oldLeaseCurrent: window.CTMRootPrivateAccess.isCurrent(window.__queueImageLeaseA),
      }))).toEqual({ inlineImages: 0, queueItems: 0, oldLeaseCurrent: false });

      await page.evaluate(async () => {
        const canvas = document.createElement('canvas');
        canvas.width = 2;
        canvas.height = 2;
        const context = canvas.getContext('2d');
        context.fillStyle = '#345678';
        context.fillRect(0, 0, 2, 2);
        const blob = await new Promise(resolve => canvas.toBlob(resolve, 'image/png'));
        window.__queueImageB = qpAttachPendingImageToTarget(document.getElementById('qp-inline-input'), blob, 'b.png', 'inline');
      });
      await expect.poll(() => uploadPosts.length).toBe(1);
      expect(uploadPosts).toEqual([{ method: 'POST', path: '/api/mobile/attachments/upload', token: null,
        csrf: 'queue-image-csrf-B', owner: 'B' }]);
      expect(await page.evaluate(async () => await window.__queueImageUploadB)).toBe(true);
      await expect.poll(() => draftWrites.length).toBe(1);
      expect(await page.evaluate(() => ({
        status: window.__queueImageB.status,
        filename: window.__queueImageB.filename,
        inCurrentCollection: qpInlineImages.includes(window.__queueImageB),
        bLeaseCurrent: window.CTMRootPrivateAccess.isCurrent(window.__queueImageLeaseB),
      }))).toEqual({ status: 'ready', filename: 'fixture-b.png', inCurrentCollection: true, bLeaseCurrent: true });
      await expect(page.locator('#qp-inline-image-previews img')).toHaveJSProperty('complete', true);
      expect(await page.locator('#qp-inline-image-previews img').evaluate(image => image.naturalWidth)).toBeGreaterThan(0);
      expect(diagnostics.primaryBlocked).toEqual([]);
      expect(diagnostics.externalBlocked).toEqual([]);
      assertNoUnexpectedBrowserErrors(page);
      const screenshotPath = process.env.CTM_RENDER_OUTPUT_DIR
        ? path.join(process.env.CTM_RENDER_OUTPUT_DIR, 'queue-image-current-B.png')
        : testInfo.outputPath('queue-image-current-B.png');
      await page.screenshot({ path: screenshotPath, fullPage: true });
      await testInfo.attach('queue-image-current-B.png', { path: screenshotPath, contentType: 'image/png' });
    } finally {
      if (!page.isClosed()) {
        await page.evaluate(async () => {
          window.__releaseQueueImageNormalize?.();
          if (window.__queueImageUploadA) await window.__queueImageUploadA;
          if (window.__queueImageUploadB) await window.__queueImageUploadB;
          if (window.__queueImageActualNormalize) window.CTMImage.normalizeForProvider = window.__queueImageActualNormalize;
          if (window.__queueImageActualResolve) qpResolveImageUpload = window.__queueImageActualResolve;
          await _rootPrivateRuntime.invalidate();
        });
      }
    }
  });

  test('the actual Queue Send Next handler cannot publish a held A advance into same-id B and B can still advance', async ({ page }, testInfo) => {
    test.setTimeout(90_000);
    const sessionId = 'queue-action-synthetic-session';
    let owner = 'A';
    let ownerGeneration = 901;
    const diagnostics = browserDiagnostics.get(page);
    const queueReads = [];
    const advancePosts = [];
    const rootQueuePosts = [];

    // Egress guards were installed before this file's first page navigation.
    const appOrigin = new URL(page.url()).origin;

    await page.route('**/api/auth/me', route => route.fulfill({
      status: 200, contentType: 'application/json', body: JSON.stringify({ auth: {
        authenticated: true, source: 'microsoft-owner-session', isLoopback: false,
        principal: { kind: 'owner' }, ownerSessionId: `queue-action-owner-${owner}`,
        ownerGeneration, ownerExpiresAt: 1900000000000, ownerIdleExpiresAt: 1899999900000,
      } }),
    }));
    await page.route('**/api/instance/manifest', route => route.fulfill({
      status: 200, contentType: 'application/json', body: JSON.stringify({
        ok: true, instanceId: 'queue-action-browser-instance',
        identity: { instanceId: 'queue-action-browser-instance' },
      }),
    }));
    // The private scope reads auth + manifest in ONE atomic request, so the
    // owner flip this test performs has to be visible on that read too.
    await page.route('**/api/auth/identity', route => route.fulfill({
      status: 200, contentType: 'application/json', body: JSON.stringify({ ok: true, auth: {
        authenticated: true, source: 'microsoft-owner-session', isLoopback: false,
        principal: { kind: 'owner' }, ownerSessionId: `queue-action-owner-${owner}`,
        ownerGeneration, ownerExpiresAt: 1900000000000, ownerIdleExpiresAt: 1899999900000,
      }, manifest: {
        ok: true, instanceId: 'queue-action-browser-instance',
        identity: { instanceId: 'queue-action-browser-instance' },
      } }),
    }));
    await page.route(url => url.origin === appOrigin && url.pathname === `/api/queues/${sessionId}`, async route => {
      if (route.request().method() !== 'GET') {
        rootQueuePosts.push(route.request().method());
        await route.fulfill({ status: 409, contentType: 'application/json', body: JSON.stringify({ error: 'unexpected root queue write' }) });
        return;
      }
      queueReads.push(owner);
      const revision = owner === 'A' ? 10 : 20;
      const itemId = owner === 'A' ? 'queue-item-A' : 'queue-item-B';
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({
        sessionId, revision, updatedAt: revision, mode: 'auto', status: 'running', currentIndex: 0,
        items: [{ id: itemId, status: 'queued', statusUpdatedAt: revision }],
      }) });
    });
    await page.route(url => url.origin === appOrigin && url.pathname === `/api/queues/${sessionId}/next`, async route => {
      advancePosts.push(owner);
      if (owner === 'A') {
        await route.fulfill({
          status: 200, contentType: 'application/json', headers: { 'x-queue-action-held-body': 'yes' },
          body: JSON.stringify({ sessionId, revision: 11, updatedAt: 11, mode: 'auto', status: 'running',
            currentIndex: 0, items: [{ id: 'queue-item-A', status: 'sending', statusUpdatedAt: 11 }] }),
        });
        return;
      }
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({
        sessionId, revision: 21, updatedAt: 21, mode: 'auto', status: 'running', currentIndex: 0,
        items: [{ id: 'queue-item-B', status: 'sending', statusUpdatedAt: 21 }],
      }) });
    });
    await page.route(url => url.origin === appOrigin && url.pathname === `/api/queues`, route => {
      rootQueuePosts.push(route.request().method());
      return route.fulfill({ status: 409, contentType: 'application/json', body: JSON.stringify({ error: 'unexpected root queue write' }) });
    });
    await page.route(url => url.origin === appOrigin && url.pathname === `/api/queue-draft/${sessionId}`, route => {
      if (route.request().method() === 'PUT') {
        return route.fulfill({ status: 204, body: '' });
      }
      return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ mode: 'auto', items: [] }) });
    });

    await openCTM(page);
    await page.evaluate(() => {
      const nativeJson = Response.prototype.json;
      Response.prototype.json = function heldQueueActionBody(...args) {
        if (this.headers.get('x-queue-action-held-body') === 'yes') {
          window.__queueActionBodyEntered = true;
          return new Promise((resolve, reject) => {
            window.__releaseQueueActionBody = () => nativeJson.apply(this, args).then(resolve, reject);
          });
        }
        return nativeJson.apply(this, args);
      };
      const send = sendQueueFromPanel;
      sendQueueFromPanel = (...args) => {
        const pending = send(...args);
        window.__queueActionSendPromise = pending;
        return pending;
      };
      window.__queueActionEffects = { itemRenders: 0, queueRenders: 0, toasts: 0 };
      window.__trackQueueActionEffects = true;
      const renderItems = renderQpItems;
      renderQpItems = (...args) => {
        if (window.__trackQueueActionEffects) window.__queueActionEffects.itemRenders += 1;
        return renderItems(...args);
      };
      const renderQueue = renderQueueBar;
      renderQueueBar = (...args) => {
        if (window.__trackQueueActionEffects) window.__queueActionEffects.queueRenders += 1;
        return renderQueue(...args);
      };
      const showToast = toast;
      toast = (...args) => {
        if (window.__trackQueueActionEffects) window.__queueActionEffects.toasts += 1;
        return showToast(...args);
      };
    });

    await page.evaluate(async sid => {
      await _rootPrivateRuntime.invalidate();
      await _rootPrivateRuntime.prepare();
      const resident = { id: sid, meta: { label: 'Queue action UI fixture', type: 'terminal', agentType: 'codex' } };
      state.sessions.set(sid, resident);
      state.activeTab = sid;
      state.token = 'queue-token-a';
      qpCurrentSession = sid;
      qpDraftLoadSeq = 91;
      qpDraftLoading = false;
      qpDraftLoadError = '';
      qpMode = 'manual';
      qpItems = [{ id: 'queue-item-A', type: 'inline', title: 'A accepted item', text: 'A accepted item',
        status: 'queued', statusUpdatedAt: 10, images: [] }];
      queueState = { sessionId: sid, revision: 9, updatedAt: 9, mode: 'auto', status: 'running', currentIndex: 0,
        items: [{ id: 'queue-item-A', status: 'queued', statusUpdatedAt: 10 }] };
      const select = document.getElementById('qp-session-select');
      select.innerHTML = `<option value="${sid}">Queue action UI fixture</option>`;
      select.value = sid;
      document.getElementById('queue-panel').style.display = 'flex';
      document.getElementById('queue-panel-resize').style.display = 'block';
      state.queuePanelOpen = true;
      renderQpItems();
      renderQueueBar(true);
      window.__queueActionLeaseA = window.CTMRootPrivateAccess.capture();
    }, sessionId);
    await expect(page.locator('#queue-panel')).toBeVisible();
    await expect(page.locator('#qp-items-list')).toContainText('A accepted item');
    await expect(page.locator('#qp-send-btn')).toBeEnabled();

    try {
      await page.locator('#qp-send-btn').click();
      await page.waitForFunction(() => window.__queueActionBodyEntered === true);
      expect(advancePosts).toEqual(['A']);

      owner = 'B';
      ownerGeneration += 1;
      await page.evaluate(async sid => {
        await _rootPrivateRuntime.invalidate();
        await _rootPrivateRuntime.prepare();
        const resident = { id: sid, meta: { label: 'B current queue', type: 'terminal', agentType: 'codex' } };
        state.sessions.set(sid, resident);
        state.activeTab = sid;
        state.token = 'queue-token-b';
        qpCurrentSession = sid;
        qpDraftLoadSeq = 92;
        qpDraftLoading = false;
        qpDraftLoadError = '';
        qpMode = 'manual';
        qpItems = [{ id: 'queue-item-B', type: 'inline', title: 'B current item', text: 'B current item',
          status: 'queued', statusUpdatedAt: 20, images: [] }];
        queueState = { sessionId: sid, revision: 20, updatedAt: 20, mode: 'auto', status: 'running', currentIndex: 0,
          items: [{ id: 'queue-item-B', status: 'queued', statusUpdatedAt: 20 }] };
        const select = document.getElementById('qp-session-select');
        select.value = sid;
        renderQpItems();
        renderQueueBar(true);
        window.__queueActionEffects = { itemRenders: 0, queueRenders: 0, toasts: 0 };
        window.__queueActionBLease = window.CTMRootPrivateAccess.capture();
      }, sessionId);
      await expect(page.locator('#qp-items-list')).toContainText('B current item');
      const beforeARelease = await page.evaluate(() => ({
        revision: queueState.revision,
        rows: qpItems.map(item => ({ title: item.title, status: item.status, statusUpdatedAt: item.statusUpdatedAt })),
        button: { text: document.getElementById('qp-send-btn').textContent, disabled: document.getElementById('qp-send-btn').disabled },
        effects: { ...window.__queueActionEffects },
        oldLeaseCurrent: window.CTMRootPrivateAccess.isCurrent(window.__queueActionLeaseA),
      }));
      expect(beforeARelease).toEqual({
        revision: 20,
        rows: [{ title: 'B current item', status: 'queued', statusUpdatedAt: 20 }],
        button: { text: 'Send Next', disabled: false },
        effects: { itemRenders: 0, queueRenders: 0, toasts: 0 },
        oldLeaseCurrent: false,
      });

      const afterA = await page.evaluate(async () => {
        window.__releaseQueueActionBody();
        await window.__queueActionSendPromise;
        return {
          revision: queueState.revision,
          rows: qpItems.map(item => ({ title: item.title, status: item.status, statusUpdatedAt: item.statusUpdatedAt })),
          button: { text: document.getElementById('qp-send-btn').textContent, disabled: document.getElementById('qp-send-btn').disabled },
          effects: { ...window.__queueActionEffects },
          oldLeaseCurrent: window.CTMRootPrivateAccess.isCurrent(window.__queueActionLeaseA),
          bLeaseCurrent: window.CTMRootPrivateAccess.isCurrent(window.__queueActionBLease),
        };
      });
      expect(afterA).toEqual({
        ...beforeARelease,
        bLeaseCurrent: true,
      });
      expect(advancePosts).toEqual(['A']);
      expect(rootQueuePosts).toEqual([]);

      await page.locator('#qp-send-btn').click();
      await page.waitForFunction(() => queueState.revision === 21 && qpItems[0]?.status === 'sending');
      await expect(page.locator('#qp-items-list')).toContainText('B current item');
      expect(advancePosts).toEqual(['A', 'B']);
      expect(queueReads).toEqual(['A', 'B']);
      expect(rootQueuePosts).toEqual([]);
      expect(diagnostics.primaryBlocked).toEqual([]);
      expect(diagnostics.externalBlocked).toEqual([]);
      assertNoUnexpectedBrowserErrors(page);

      const screenshotPath = process.env.CTM_RENDER_OUTPUT_DIR
        ? path.join(process.env.CTM_RENDER_OUTPUT_DIR, 'queue-action-current-B.png')
        : testInfo.outputPath('queue-action-current-B.png');
      await page.screenshot({ path: screenshotPath, fullPage: true });
      await testInfo.attach('queue-action-current-B.png', { path: screenshotPath, contentType: 'image/png' });
    } finally {
      if (!page.isClosed()) {
        await page.evaluate(async () => {
          window.__releaseQueueActionBody?.();
          if (window.__queueActionSendPromise) await window.__queueActionSendPromise;
          await _rootPrivateRuntime.invalidate();
        });
      }
    }
  });
});
