'use strict';
// @test-inputs: ../../../public/js/setup.js ../../../public/js/setup-github-accounts.js ../../../public/js/setup-github-lifetime.js

const { test, expect } = require('@playwright/test');
const { getBaseURL, installRenderIsolation } = require('../helpers/terminal-helpers');
installRenderIsolation(test);
const manifestFixtureReads = new WeakMap();
// The Memda bridge prefix is stable HTTP protocol, not a layout spelling; compose the suffixes.
const MEMDA_API = '/api/memda';

// The GitHub card loads from the same Settings panel. These default fixtures keep it away
// from the real owner API when a GWS case opens the panel; the LOCAL machine id is read from the
// real manifest so the fixture can never invent a mismatched identity. Individual GitHub cases
// register their own routes afterwards, which take precedence.
async function stubGitHubServices(page) {
  const manifest = await page.request.get(`${getBaseURL()}/api/instance/manifest`);
  const manifestBody = manifest.ok() ? await manifest.json() : {};
  const instanceId = manifestBody?.identity?.instanceId || manifestBody?.instanceId || '';
  await page.route(url => url.pathname.startsWith('/api/memda/github/'), route => route.fulfill({
    status: 200, contentType: 'application/json', body: JSON.stringify({}),
  }));
  await page.route(url => url.pathname === '/api/machines', route => route.fulfill({
    status: 200,
    contentType: 'application/json',
    body: JSON.stringify({ machines: [{ instanceId, displayName: 'This computer', health: 'ok' }] }),
  }));
  await page.route(url => url.pathname === '/api/memda/github/accounts', route => route.fulfill({
    status: 200,
    contentType: 'application/json',
    body: JSON.stringify(githubListBody(instanceId)),
  }));
  return instanceId;
}

function githubListBody(machineId, extra = {}) {
  return {
    machineId,
    revision: 1,
    nativeGh: { version: '2.103.3', qualified: true },
    accounts: [],
    bindings: { machine: null, projects: {} },
    candidates: [],
    checkedAt: '2026-11-09T00:00:00.000Z',
    ...extra,
  };
}

async function stubShellServices(page) {
  const instanceId = await stubGitHubServices(page);
  await page.route('**/api/models/health**', route => route.fulfill({
    status: 200, contentType: 'application/json', body: JSON.stringify({ providers: {} }),
  }));
  await page.route('**/api/setup/embeddings', route => route.fulfill({
    status: 200,
    contentType: 'application/json',
    body: JSON.stringify({ providers: [], setup: { status: 'off' } }),
  }));
  await page.route(url => url.hostname === 'localhost' && url.pathname === '/api/memda/health', route => route.fulfill({
    status: 200,
    headers: { 'Access-Control-Allow-Origin': '*', 'Content-Type': 'application/json' },
    body: JSON.stringify({ alerts: [], summary: null }),
  }));
  await page.route(url => url.pathname === '/api/memda/alerts', route => route.fulfill({
    status: 200, contentType: 'application/json', body: JSON.stringify({ alerts: [], summary: null }),
  }));
  await page.route('**/api/memda/mcp/integrations', route => route.fulfill({
    status: 200, contentType: 'application/json', body: JSON.stringify({ data: [], memdaPort: 4121 }),
  }));
  await page.route(url => url.pathname === '/api/memda/prompt-purge/legacy-migration', route => route.fulfill({
    status: 200, contentType: 'application/json', body: JSON.stringify({}),
  }));
  await page.route('**/api/memda/gws/accounts/stream', route => route.fulfill({
    status: 200, contentType: 'text/event-stream', body: ': fixture stream\n\n',
  }));
  return instanceId;
}

async function openSetupFromNav(page) {
  await page.goto(`${getBaseURL()}/index.html#setup`, { waitUntil: 'domcontentloaded' });
  await expect.poll(() => page.evaluate(async () => {
    const access = window.CTMRootPrivateAccess;
    const lease = access?.capture?.();
    return window.__ctmBootReady === true && Boolean(lease) && await access.verifyCurrent(lease);
  })).toBe(true);
  await page.locator('button[data-nav="setup"]').click();
  await expect(page.locator('#setup-panel')).toHaveClass(/active/);
  await expect(page.locator('#topbar-nav .nav-pill[data-nav="setup"]')).toHaveClass(/active/);
  expect(manifestFixtureReads.get(page)?.() || 0).toBeGreaterThan(0);
}

test.describe('Settings Google account reauth alert', () => {
  test.afterEach(async ({ page }) => {
    await page.unrouteAll({ behavior: 'wait' });
  });

  test.beforeEach(async ({ page }) => {
    const response = await page.request.get(`${getBaseURL()}/api/instance/manifest`);
    expect(response.ok()).toBe(true);
    const manifest = await response.json();
    const actualInstanceId = manifest?.identity?.instanceId || manifest?.instanceId;
    expect(typeof actualInstanceId).toBe('string');
    expect(actualInstanceId.length).toBeGreaterThan(0);
    let fixtureReads = 0;
    manifestFixtureReads.set(page, () => fixtureReads);
    await page.route(url => url.pathname === '/api/instance/manifest', route => {
      fixtureReads += 1;
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          ok: true,
          instanceId: actualInstanceId,
          identity: { instanceId: actualInstanceId },
          cloneDetected: false,
        }),
      });
    });
    // The private scope proves itself through ONE atomic /api/auth/identity read,
    // so the fixture instance must ride that read too. The real server answers the auth half
    // (asked without If-None-Match so it never returns a bodyless 304); the manifest half is the
    // fixture, and the read counts toward the same "the scope used the fixture" witness.
    await page.route(url => url.pathname === '/api/auth/identity', async route => {
      fixtureReads += 1;
      const headers = { ...route.request().headers() };
      delete headers['if-none-match'];
      const real = await route.fetch({ headers });
      if (!real.ok()) return route.fulfill({ response: real });
      const body = await real.json();
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          ...body,
          manifest: { ok: true, instanceId: actualInstanceId, identity: { instanceId: actualInstanceId }, cloneDetected: false },
        }),
      });
    });
  });

  test('shows paused Google accounts and reuses the reconnect flow', async ({ page }) => {
    let reauthBody = null;
    let accountHealthy = false;
    let pollServedResolve;
    let healthRefreshServedResolve;
    const pollServed = new Promise(resolve => { pollServedResolve = resolve; });
    const healthRefreshServed = new Promise(resolve => { healthRefreshServedResolve = resolve; });
    await page.addInitScript(() => sessionStorage.clear());
    await stubShellServices(page);

    await page.route('**/api/memda/gws/accounts/reauth', async (route) => {
      reauthBody = JSON.parse(route.request().postData() || '{}');
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ ok: true, flowId: 'test-flow' }),
      });
    });
    await page.route(/\/api\/memda\/gws\/accounts(?:\?.*)?$/, async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          accounts: [{
            email: 'user@example.com',
            accountKind: 'personal',
            profileId: 'system',
            profileLabel: 'Generic gws',
            tokenValid: accountHealthy,
            reauthRequired: !accountHealthy,
            authIssue: accountHealthy ? null : 'Credentials expired',
            apis: accountHealthy
              ? { gmail: true, drive: true, calendar: true }
              : { gmail: false, drive: false, calendar: false },
            lastSync: null,
          }],
          profiles: [],
          detectedConfig: {},
          slack: { connected: false },
          macosNative: { available: false },
        }),
      });
      const url = new URL(route.request().url());
      if (accountHealthy && url.searchParams.get('summary') !== '1') healthRefreshServedResolve();
    });
    await page.route('**/api/memda/gws/accounts/poll/test-flow', async (route) => {
      accountHealthy = true;
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ status: 'complete', email: 'user@example.com', profileId: 'system' }),
      });
      pollServedResolve();
    });

    // bare `/` 302s to /index.html#setup while needsSetup() is true (lib/api/static.js:39), which replaces the hash; enter via /index.html.
    await openSetupFromNav(page);

    const alert = page.locator('[data-gws-reauth-alert="true"]');
    await expect(alert).toBeVisible();
    await expect(alert).toContainText('Google account needs reconnection');
    await expect(alert).toContainText('user@example.com');
    await expect(alert).toContainText('Credentials expired');

    await alert.getByRole('button', { name: 'Reconnect' }).click();
    await expect.poll(() => reauthBody).toEqual({
      email: 'user@example.com',
      profileId: 'system',
    });
    await pollServed;
    await healthRefreshServed;
    await expect(alert).toBeHidden();
  });

  test('shows reconnect in progress while Google OAuth is pending', async ({ page }) => {
    await page.addInitScript(() => sessionStorage.clear());
    await stubShellServices(page);

    await page.route('**/api/memda/gws/accounts/reauth', async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ ok: true, flowId: 'pending-flow' }),
      });
    });
    await page.route('**/api/memda/gws/accounts', async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          accounts: [{
            email: 'pending@example.com',
            accountKind: 'personal',
            profileId: 'system',
            profileLabel: 'Generic gws',
            tokenValid: false,
            reauthRequired: true,
            authIssue: 'Credentials expired',
            apis: {},
            lastSync: null,
          }],
          profiles: [],
          detectedConfig: {},
          slack: { connected: false },
          macosNative: { available: false },
        }),
      });
    });
    await page.route(url => url.pathname === '/api/memda/gws/accounts' && url.searchParams.get('summary') === '1', route => route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        accounts: [{
          email: 'pending@example.com',
          accountKind: 'personal',
          profileId: 'system',
          profileLabel: 'Generic gws',
          tokenValid: false,
          reauthRequired: true,
          authIssue: 'Credentials expired',
          apis: {},
          lastSync: null,
        }],
        profiles: [],
        detectedConfig: {},
        slack: { connected: false },
        macosNative: { available: false },
      }),
    }));
    await page.route('**/api/memda/gws/accounts/poll/pending-flow', async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          flowId: 'pending-flow',
          provider: 'google',
          status: 'pending',
          terminal: false,
          email: 'pending@example.com',
          profileId: 'system',
          userMessage: 'Waiting for Google sign-in to finish for pending@example.com.',
        }),
      });
    });

    await openSetupFromNav(page);

    const alert = page.locator('[data-gws-reauth-alert="true"]');
    await expect(alert).toBeVisible();
    await alert.getByRole('button', { name: 'Reconnect' }).click();
    await expect(alert).toContainText('Google account reconnect in progress');
    await expect(alert).toContainText('Waiting for Google sign-in to finish');
    await expect(alert.getByRole('button', { name: 'Waiting…' })).toBeDisabled();
  });

  test('shows actionable reconnect failure when Google OAuth errors', async ({ page }) => {
    let pollServedResolve;
    let healthRefreshServedResolve;
    let terminalPollServed = false;
    const pollServed = new Promise(resolve => { pollServedResolve = resolve; });
    const healthRefreshServed = new Promise(resolve => { healthRefreshServedResolve = resolve; });
    await page.addInitScript(() => sessionStorage.clear());
    await stubShellServices(page);

    await page.route('**/api/memda/gws/accounts/reauth', async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ ok: true, flowId: 'failed-flow' }),
      });
    });
    await page.route('**/api/memda/gws/accounts', async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          accounts: [{
            email: 'failed@example.com',
            accountKind: 'personal',
            profileId: 'system',
            profileLabel: 'Generic gws',
            tokenValid: false,
            reauthRequired: true,
            authIssue: 'Credentials expired',
            apis: {},
            lastSync: null,
          }],
          profiles: [],
          detectedConfig: {},
          slack: { connected: false },
          macosNative: { available: false },
        }),
      });
      if (terminalPollServed) healthRefreshServedResolve();
    });
    await page.route(url => url.pathname === '/api/memda/gws/accounts' && url.searchParams.get('summary') === '1', route => route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ accounts: [], profiles: [], detectedConfig: {}, slack: { connected: false }, macosNative: { available: false } }),
    }));
    await page.route('**/api/memda/gws/accounts/poll/failed-flow', async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          flowId: 'failed-flow',
          provider: 'google',
          status: 'error',
          terminal: true,
          retryable: true,
          accountHealthy: false,
          email: 'failed@example.com',
          profileId: 'system',
          error: 'OAuth flow timed out after 10 minutes',
          userMessage: 'Google reconnect did not finish after 10 minutes. Try reconnecting again.',
        }),
      });
      terminalPollServed = true;
      pollServedResolve();
    });

    await openSetupFromNav(page);

    const alert = page.locator('[data-gws-reauth-alert="true"]');
    await expect(alert).toBeVisible();
    await alert.getByRole('button', { name: 'Reconnect' }).click();
    await pollServed;
    await healthRefreshServed;
    await expect(alert).toContainText('Google reconnect failed');
    await expect(alert).toContainText('Try reconnecting again');
    await expect(alert.getByRole('button', { name: 'Reconnect' })).toBeEnabled();
  });
});

test('fixture owner A reauth poll cannot toast or reload after owner B prepares', async ({ page }, testInfo) => {
  // Auth, owner/session, WebSocket ticket, Google accounts, and OAuth flows below are controlled fixture values.
  // The browser never contacts Microsoft, Google, or a real GWS mutation endpoint.
  const browserDiagnostics = { consoleErrors: [], pageErrors: [], resourceFailures: [], failedRequests: [] };
  page.on('console', message => {
    if (message.type() === 'error') browserDiagnostics.consoleErrors.push(message.text());
  });
  page.on('pageerror', error => browserDiagnostics.pageErrors.push(error.message));
  page.on('response', response => {
    if (response.status() >= 400) {
      const url = new URL(response.url());
      browserDiagnostics.resourceFailures.push({ url: url.origin + url.pathname, status: response.status() });
    }
  });
  page.on('requestfailed', request => {
    const url = new URL(request.url());
    browserDiagnostics.failedRequests.push({
      url: url.origin + url.pathname,
      failure: request.failure()?.errorText || 'unknown',
    });
  });
  let ownerSessionId = 'fixture-gws-browser-owner-A';
  let ownerGeneration = 71;
  let accountBHealthy = false;
  const reauthRequests = [];
  let pollARequests = 0;
  let pollBRequests = 0;
  let connectedReads = 0;

  await page.addInitScript(() => {
    const effects = { renders: 0, toasts: [], privateCacheWrites: 0 };
    window.__setupPrivateEffects = effects;
    let exportedLifetimeApi = null;
    Object.defineProperty(window, 'CTMSetupPrivateServicesLifetime', {
      configurable: true,
      get() { return exportedLifetimeApi; },
      set(actualApi) {
        exportedLifetimeApi = {
          create(deps) {
            return actualApi.create({
              ...deps,
              getEventSource: () => null,
              renderConnectedServices: (...args) => {
                effects.renders += 1;
                return deps.renderConnectedServices(...args);
              },
              setupToast: (...args) => {
                effects.toasts.push(args);
                return deps.setupToast(...args);
              },
            });
          },
        };
      },
    });
    const originalSetItem = Storage.prototype.setItem;
    Storage.prototype.setItem = function trackGwsFixtureCache(key, value) {
      const textKey = String(key);
      if (textKey === 'ctm-setup-connected-services-v1' || textKey === 'ctm-gws-auth-flows'
        || textKey.includes('ctm-setup-connected-services-v1') || textKey.includes('ctm-gws-auth-flows')) {
        effects.privateCacheWrites += 1;
      }
      return originalSetItem.call(this, key, value);
    };
    sessionStorage.clear();

    const rawFetch = window.fetch.bind(window);
    let releasePollBody;
    let enterPollBody;
    window.__fixturePollAJson = { entered: false, done: false, error: '' };
    window.__fixturePollABodyEntered = new Promise(resolve => { enterPollBody = resolve; });
    window.__releaseFixturePollABody = () => releasePollBody?.();
    window.fetch = async (input, init) => {
      const response = await rawFetch(input, init);
      const url = new URL(typeof input === 'string' ? input : input.url, window.location.origin);
      if (url.pathname !== '/api/memda/gws/accounts/poll/fixture-gws-flow-A') return response;
      const nativeJson = response.json.bind(response);
      response.json = async () => {
        window.__fixturePollAJson.entered = true;
        enterPollBody();
        await new Promise(resolve => { releasePollBody = resolve; });
        try { return await nativeJson(); }
        catch (error) { window.__fixturePollAJson.error = String(error?.name || error); throw error; }
        finally { window.__fixturePollAJson.done = true; }
      };
      return response;
    };
  });

  const manifestResponse = await page.request.get(`${getBaseURL()}/api/instance/manifest`);
  expect(manifestResponse.ok()).toBe(true);
  const manifest = await manifestResponse.json();
  const actualInstanceId = manifest?.identity?.instanceId || manifest?.instanceId;
  expect(typeof actualInstanceId).toBe('string');
  expect(actualInstanceId.length).toBeGreaterThan(0);
  let manifestReads = 0;
  manifestFixtureReads.set(page, () => manifestReads);
  await page.route(url => url.pathname === '/api/instance/manifest', route => {
    manifestReads += 1;
    return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({
      ok: true, cloneDetected: false, instanceId: actualInstanceId,
      identity: { instanceId: actualInstanceId },
    }) });
  });

  await page.route('**/api/auth/owner/status', route => route.fulfill({ status: 200,
    contentType: 'application/json', body: JSON.stringify({ configured: true, enabled: true, loginAvailable: true, state: 'bound' }) }));
  await page.route('**/api/auth/me', route => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ auth: {
    authenticated: true, source: 'microsoft-owner-session', isLoopback: false, principal: { kind: 'owner' },
    ownerSessionId, ownerGeneration, ownerExpiresAt: 1900000000000, ownerIdleExpiresAt: 1899999900000,
  } }) }));
  await page.route('**/api/auth/owner/session', route => route.fulfill({ status: 200, contentType: 'application/json',
    body: JSON.stringify({ csrfToken: 'fixture-gws-csrf', sessionId: ownerSessionId,
      expiresAt: 1900000000000, idleExpiresAt: 1899999900000 }) }));
  await page.route('**/api/auth/ws-ticket', route => route.fulfill({ status: 200,
    contentType: 'application/json', body: JSON.stringify({ ticket: 'fixture-gws-ws-ticket' }) }));
  await page.route('**/api/auth/owner/activity', route => route.fulfill({ status: 204, body: '' }));
  await page.route('**/api/instance/manifest', route => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({
    ok: true, cloneDetected: false, instanceId: 'fixture-gws-instance', identity: { instanceId: 'fixture-gws-instance' },
  }) }));
  // The private scope reads auth + manifest in ONE atomic request, so the owner
  // flip this test performs has to be visible on that read too.
  await page.route('**/api/auth/identity', route => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ok: true, auth: {
    authenticated: true, source: 'microsoft-owner-session', isLoopback: false, principal: { kind: 'owner' },
    ownerSessionId, ownerGeneration, ownerExpiresAt: 1900000000000, ownerIdleExpiresAt: 1899999900000,
  }, manifest: {
    ok: true, cloneDetected: false, instanceId: 'fixture-gws-instance', identity: { instanceId: 'fixture-gws-instance' },
  } }) }));
  await page.route('**/api/recent-sessions**', route => route.fulfill({ status: 200,
    contentType: 'application/json', body: JSON.stringify({ sessions: [] }) }));
  await page.route('**/api/diagnostics/client-health/ping', route => route.fulfill({ status: 200,
    contentType: 'application/json', body: JSON.stringify({ serverNow: Date.now() }) }));
  await page.route('**/api/diagnostics/client-health', route => route.fulfill({ status: 204, body: '' }));
  await page.routeWebSocket(/.*/, socket => { socket.onMessage(() => {}); });
  // Hermetic page-shell dependencies follow the explicit route stubs used by the queue UI fixtures.
  await page.route('**/api/models/health**', route => route.fulfill({
    status: 200, contentType: 'application/json', body: JSON.stringify({ providers: {} }),
  }));
  await page.route(url => url.hostname === 'localhost' && url.pathname === '/api/memda/health', route => route.fulfill({
    status: 200,
    headers: { 'Access-Control-Allow-Origin': '*', 'Content-Type': 'application/json' },
    body: JSON.stringify({ alerts: [], summary: null }),
  }));
  await page.route(url => url.pathname === '/api/memda/alerts', route => route.fulfill({
    status: 200, contentType: 'application/json', body: JSON.stringify({ alerts: [], summary: null }),
  }));
  await page.route('**/api/memda/mcp/integrations', route => route.fulfill({
    status: 200, contentType: 'application/json', body: JSON.stringify({ data: [], memdaPort: 4121 }),
  }));
  await page.route(url => url.pathname === '/api/memda/prompt-purge/legacy-migration', route => route.fulfill({
    status: 200, contentType: 'application/json', body: JSON.stringify({}),
  }));
  await page.route('**/api/memda/gws/accounts**', async route => {
    const request = route.request();
    const url = new URL(request.url());
    if (url.pathname === '/api/memda/gws/accounts/reauth') {
      const payload = JSON.parse(request.postData() || '{}');
      reauthRequests.push({
        payload,
        csrf: request.headers()['x-ctm-csrf'],
      });
      return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({
        ok: true, flowId: ownerSessionId === 'fixture-gws-browser-owner-A' ? 'fixture-gws-flow-A' : 'fixture-gws-flow-B',
      }) });
    }
    if (url.pathname === '/api/memda/gws/accounts/poll/fixture-gws-flow-A') {
      pollARequests += 1;
      return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({
        flowId: 'fixture-gws-flow-A', provider: 'google', status: 'complete', email: 'fixture-a@example.test',
      }) });
    }
    if (url.pathname === '/api/memda/gws/accounts/poll/fixture-gws-flow-B') {
      pollBRequests += 1;
      accountBHealthy = true;
      return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({
        flowId: 'fixture-gws-flow-B', provider: 'google', status: 'complete', email: 'fixture-b@example.test',
      }) });
    }
    if (url.pathname === '/api/memda/gws/accounts/stream') {
      return route.fulfill({ status: 200, contentType: 'text/event-stream', body: ': fixture stream\n\n' });
    }
    if (url.pathname === '/api/memda/gws/accounts' && url.searchParams.get('summary') === '1') {
      return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({
        accounts: [], profiles: [], detectedConfig: {}, slack: { connected: false }, macosNative: { available: false },
      }) });
    }
    if (url.pathname === '/api/memda/gws/accounts') {
      connectedReads += 1;
      const isB = ownerSessionId === 'fixture-gws-browser-owner-B';
      const email = isB ? 'fixture-b@example.test' : 'fixture-a@example.test';
      const healthy = isB && accountBHealthy;
      const account = {
        email,
        accountKind: 'personal',
        profileId: isB ? 'fixture-profile-B' : 'fixture-profile-A',
        profileLabel: 'Fixture Google source',
        tokenValid: healthy,
        reauthRequired: !healthy,
        authIssue: healthy ? null : 'Fixture credentials expired',
        apis: healthy ? { gmail: true, drive: true, calendar: true } : { gmail: false, drive: false, calendar: false },
        lastSync: null,
      };
      return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({
        accounts: [account], profiles: [], detectedConfig: {}, slack: { connected: false }, macosNative: { available: false },
      }) });
    }
    return route.fulfill({ status: 404, contentType: 'application/json', body: JSON.stringify({ error: 'fixture route not found' }) });
  });
  await stubShellServices(page);

  await page.goto(`${getBaseURL()}/index.html#setup`, { waitUntil: 'domcontentloaded' });
  await expect.poll(() => page.evaluate(() => window.__ctmBootReady === true
    && Boolean(window.CTMRootPrivateAccess?.capture?.()))).toBe(true);
  await page.locator('button[data-nav="setup"]').click();
  await expect(page.locator('#setup-panel')).toHaveClass(/active/);
  await expect(page.locator('#topbar-nav .nav-pill[data-nav="setup"]')).toHaveClass(/active/);
  const alert = page.locator('[data-gws-reauth-alert="true"]');
  await expect(alert).toBeVisible();
  await expect(alert).toContainText('fixture-a@example.test');
  const leaseA = await page.evaluate(() => {
    window.__fixtureGwsLeaseA = window.CTMRootPrivateAccess.capture();
    return Boolean(window.__fixtureGwsLeaseA);
  });
  expect(leaseA).toBe(true);
  await page.evaluate(() => {
    window.__setupPrivateEffects.renders = 0;
    window.__setupPrivateEffects.toasts.length = 0;
    window.__setupPrivateEffects.privateCacheWrites = 0;
  });

  await alert.getByRole('button', { name: 'Reconnect' }).click();
  await expect.poll(() => reauthRequests.length).toBe(1);
  expect(reauthRequests[0]).toEqual({
    payload: { email: 'fixture-a@example.test', profileId: 'fixture-profile-A' },
    csrf: 'fixture-gws-csrf',
  });
  await expect.poll(() => pollARequests).toBe(1);
  await expect.poll(() => page.evaluate(() => window.__fixturePollAJson.entered)).toBe(true);

  ownerSessionId = 'fixture-gws-browser-owner-B';
  ownerGeneration = 72;
  expect(await page.evaluate(async () => window.CTMRootPrivateAccess.verifyCurrent(window.__fixtureGwsLeaseA))).toBe(false);
  await page.evaluate(() => window.retryRootPrivatePreparation());
  await expect.poll(() => page.evaluate(() => window.__ctmBootReady === true
    && Boolean(window.CTMRootPrivateAccess?.capture?.()))).toBe(true);
  await page.evaluate(() => window.SETUP.init());
  await expect.poll(() => connectedReads).toBeGreaterThan(0);
  const alertB = page.locator('[data-gws-reauth-alert="true"]');
  await expect(alertB).toContainText('fixture-b@example.test');
  const buttonB = alertB.getByRole('button', { name: 'Reconnect' });
  await expect(buttonB).toBeEnabled();
  const beforeARelease = await page.evaluate(() => ({
    effects: {
      renders: window.__setupPrivateEffects.renders,
      toasts: window.__setupPrivateEffects.toasts.slice(),
      privateCacheWrites: window.__setupPrivateEffects.privateCacheWrites,
    },
    button: { disabled: document.querySelector('[data-gws-reauth-alert="true"] button.google-reauth-button')?.disabled,
      text: document.querySelector('[data-gws-reauth-alert="true"] button.google-reauth-button')?.textContent },
  }));
  const connectedReadsBeforeARelease = connectedReads;
  await page.evaluate(() => window.__releaseFixturePollABody());
  await expect.poll(() => page.evaluate(() => window.__fixturePollAJson.done)).toBe(true);
  expect(await page.evaluate(() => ({
    renders: window.__setupPrivateEffects.renders,
    toasts: window.__setupPrivateEffects.toasts,
    privateCacheWrites: window.__setupPrivateEffects.privateCacheWrites,
  }))).toEqual(beforeARelease.effects);
  expect(await page.evaluate(() => ({
    disabled: document.querySelector('[data-gws-reauth-alert="true"] button.google-reauth-button')?.disabled,
    text: document.querySelector('[data-gws-reauth-alert="true"] button.google-reauth-button')?.textContent,
  }))).toEqual(beforeARelease.button);
  expect(connectedReads).toBe(connectedReadsBeforeARelease, 'A poll completion does not reload B services');
  expect(pollARequests).toBe(1, 'retirement cancels owner A poll requests');

  await buttonB.click();
  await expect.poll(() => reauthRequests.length).toBe(2);
  await expect.poll(() => pollBRequests).toBe(1);
  await expect(alertB).toBeHidden();
  expect(accountBHealthy).toBe(true);

  const positiveDom = await page.locator('#setup-svc-accounts-list').innerText();
  expect(positiveDom).toContain('fixture-b@example.test');
  const evidence = {
    controlledFixtureOnly: true,
    ownerBAccountVisible: positiveDom.includes('fixture-b@example.test'),
    ownerBReauthRequests: reauthRequests.length,
    ownerBPollRequests: pollBRequests,
    ownerAPollRequestsAfterRetirement: pollARequests,
    runtimeDiagnostics: browserDiagnostics,
  };
  await testInfo.attach('fixture-gws-owner-b-positive-dom.json', {
    body: JSON.stringify({ text: positiveDom, evidence }, null, 2),
    contentType: 'application/json',
  });
  const screenshotPath = testInfo.outputPath('fixture-gws-owner-b-positive.png');
  await page.screenshot({ path: screenshotPath, fullPage: true });
  await testInfo.attach('fixture-gws-owner-b-positive.png', { path: screenshotPath, contentType: 'image/png' });
  expect(browserDiagnostics.pageErrors, 'unexpected browser page errors').toEqual([]);
  expect(browserDiagnostics.consoleErrors, 'unexpected browser console errors').toEqual([]);
  expect(browserDiagnostics.resourceFailures, 'unexpected HTTP resource failures').toEqual([]);
});

test('actual OAuth client save from owner A cannot clear or reenable the same form for owner B', async ({ page }, testInfo) => {
  const diagnostics = { pageErrors: [], consoleErrors: [], primaryBlocked: [], externalBlocked: [] };
  page.on('pageerror', error => diagnostics.pageErrors.push(error.message));
  page.on('console', message => { if (message.type() === 'error') diagnostics.consoleErrors.push(message.text()); });

  await page.route('**/*', async route => {
    const url = new URL(route.request().url());
    if (url.port === '3456' || url.port === '3457') {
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
    route.connectToServer();
  });

  const manifestResponse = await page.request.get(`${getBaseURL()}/api/instance/manifest`);
  expect(manifestResponse.ok()).toBe(true);
  const manifest = await manifestResponse.json();
  const actualInstanceId = manifest?.identity?.instanceId || manifest?.instanceId;
  expect(typeof actualInstanceId).toBe('string');
  expect(actualInstanceId.length).toBeGreaterThan(0);
  let manifestReads = 0;
  manifestFixtureReads.set(page, () => manifestReads);
  await page.route(url => url.pathname === '/api/instance/manifest', route => {
    manifestReads += 1;
    return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({
      ok: true, cloneDetected: false, instanceId: actualInstanceId,
      identity: { instanceId: actualInstanceId },
    }) });
  });

  let owner = 'A';
  const profilePosts = [];
  let connectedReads = 0;
  const secretA = '{"installed":{"client_id":"fixture-owner-a","client_secret":' + '"fixture-only-a"}}';
  const secretB = '{"installed":{"client_id":"fixture-owner-b","client_secret":' + '"fixture-only-b"}}';
  await page.addInitScript(() => {
    sessionStorage.clear();
    const nativeJson = Response.prototype.json;
    window.__fixtureOAuthAJson = { entered: false, done: false };
    window.__releaseFixtureOAuthAJson = () => {};
    Response.prototype.json = function heldOAuthSaveBody(...args) {
      if (this.headers.get('x-fixture-oauth-save-owner') !== 'A') return nativeJson.apply(this, args);
      window.__fixtureOAuthAJson.entered = true;
      return new Promise((resolve, reject) => {
        window.__releaseFixtureOAuthAJson = () => nativeJson.apply(this, args).then(resolve, reject)
          .finally(() => { window.__fixtureOAuthAJson.done = true; });
      });
    };

    const renderDiagnostics = window.__fixtureOAuthRenderDiagnostics = {
      renderCalls: 0, renderRecords: [], snapshotCalls: 0, controlSnapshots: [], loadCalls: 0, wrapped: false,
    };
    const identityIds = new WeakMap();
    let nextIdentityId = 0;
    const controlIds = ['setup-gws-client-save-btn', 'setup-gws-client-label',
      'setup-gws-client-domains', 'setup-gws-client-json'];
    function rootLeaseSnapshot() {
      const access = window.CTMRootPrivateAccess;
      const lease = access?.capture?.() || null;
      const identity = lease?.identity || lease;
      let identityId = '';
      if (identity && (typeof identity === 'object' || typeof identity === 'function')) {
        if (!identityIds.has(identity)) identityIds.set(identity, `lease-${++nextIdentityId}`);
        identityId = identityIds.get(identity);
      } else if (identity != null) identityId = String(identity);
      return { identityId, current: Boolean(lease && access?.isCurrent?.(lease)) };
    }
    window.__captureFixtureOAuthControls = (label, options = {}) => {
      renderDiagnostics.snapshotCalls += 1;
      const nodes = controlIds.map(id => document.getElementById(id));
      const baseline = window.__fixtureOAuthOriginalControls || null;
      const lengths = nodes.map((node, index) => {
        if (!node) return null;
        return index === 0 ? String(node.textContent || '').length : String(node.value || '').length;
      });
      const saveA = window.__fixtureOAuthSaveAState || null;
      const snapshot = {
        label,
        root: rootLeaseSnapshot(),
        formPresent: Boolean(document.getElementById('setup-gws-oauth-client-form')),
        formSameAsBaseline: baseline ? document.getElementById('setup-gws-oauth-client-form') === window.__fixtureOAuthOriginalFormNode : null,
        controlsPresent: nodes.map(Boolean),
        controlsSameAsBaseline: baseline ? nodes.map((node, index) => node === baseline[index]) : null,
        lengths,
        buttonDisabled: nodes[0]?.disabled ?? null,
        saveASettledFalse: Boolean(saveA?.settled && saveA.returnedFalse),
      };
      if (options.record !== false && renderDiagnostics.controlSnapshots.length < 8) {
        renderDiagnostics.controlSnapshots.push(snapshot);
      }
      return snapshot;
    };
    window.__trackFixtureOAuthSavePromise = (owner, promise) => {
      const state = { settled: false, returnedFalse: false, rejected: false };
      window[`__fixtureOAuthSave${owner}State`] = state;
      Promise.resolve(promise).then(value => {
        state.settled = true;
        state.returnedFalse = value === false;
      }, () => {
        state.settled = true;
        state.rejected = true;
      });
      return state;
    };
    let exportedLifetimeApi = null;
    Object.defineProperty(window, 'CTMSetupPrivateServicesLifetime', {
      configurable: true,
      get() { return exportedLifetimeApi; },
      set(actualApi) {
        exportedLifetimeApi = {
          ...actualApi,
          create(deps) {
            renderDiagnostics.wrapped = true;
            const lifetime = actualApi.create({
              ...deps,
              renderConnectedServices: (...args) => {
                renderDiagnostics.renderCalls += 1;
                const callNumber = renderDiagnostics.renderCalls;
                const beforeNodes = controlIds.map(id => document.getElementById(id));
                const before = window.__captureFixtureOAuthControls(`render-${callNumber}-before`, { record: false });
                try { return deps.renderConnectedServices(...args); }
                finally {
                  const afterNodes = controlIds.map(id => document.getElementById(id));
                  const after = window.__captureFixtureOAuthControls(`render-${callNumber}-after`, { record: false });
                  const record = {
                    callNumber,
                    leaseBefore: before.root,
                    leaseAfter: after.root,
                    formSameAsBaselineBefore: before.formSameAsBaseline,
                    formSameAsBaselineAfter: after.formSameAsBaseline,
                    controlsSameAsBaselineBefore: before.controlsSameAsBaseline,
                    controlsSameAsBaselineAfter: after.controlsSameAsBaseline,
                    controlsSameAcrossRender: beforeNodes.map((node, index) => node === afterNodes[index]),
                    lengthsBefore: before.lengths,
                    lengthsAfter: after.lengths,
                    saveASettledFalse: after.saveASettledFalse,
                  };
                  if (renderDiagnostics.renderRecords.length < 8) renderDiagnostics.renderRecords.push(record);
                }
              },
            });
            return {
              ...lifetime,
              loadConnectedServices(...args) {
                renderDiagnostics.loadCalls += 1;
                const promise = lifetime.loadConnectedServices(...args);
                window.__fixtureOAuthLatestConnectedLoad = promise;
                return promise;
              },
            };
          },
        };
      },
    });
  });

  await page.route('**/api/auth/owner/status', route => route.fulfill({ status: 200,
    contentType: 'application/json', body: JSON.stringify({ configured: true, enabled: true, loginAvailable: true, state: 'bound' }) }));
  await page.route('**/api/auth/me', route => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ auth: {
    authenticated: true, source: 'microsoft-owner-session', isLoopback: false, principal: { kind: 'owner' },
    ownerSessionId: `fixture-oauth-save-owner-${owner}`, ownerGeneration: owner === 'A' ? 821 : 822,
    ownerExpiresAt: 1900000000000, ownerIdleExpiresAt: 1899999900000,
  } }) }));
  // The private scope reads auth + manifest in ONE atomic request, so the owner
  // flip this test performs has to be visible on that read too.
  await page.route('**/api/auth/identity', route => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ok: true, auth: {
    authenticated: true, source: 'microsoft-owner-session', isLoopback: false, principal: { kind: 'owner' },
    ownerSessionId: `fixture-oauth-save-owner-${owner}`, ownerGeneration: owner === 'A' ? 821 : 822,
    ownerExpiresAt: 1900000000000, ownerIdleExpiresAt: 1899999900000,
  }, manifest: {
    ok: true, cloneDetected: false, instanceId: 'fixture-oauth-save-instance',
    identity: { instanceId: 'fixture-oauth-save-instance' },
  } }) }));
  await page.route('**/api/auth/owner/session', route => route.fulfill({ status: 200, contentType: 'application/json',
    body: JSON.stringify({ csrfToken: 'fixture-oauth-save-csrf', sessionId: `fixture-oauth-save-owner-${owner}`,
      expiresAt: 1900000000000, idleExpiresAt: 1899999900000 }) }));
  await page.route('**/api/auth/ws-ticket', route => route.fulfill({ status: 200,
    contentType: 'application/json', body: JSON.stringify({ ticket: 'fixture-oauth-save-ws-ticket' }) }));
  await page.route('**/api/auth/owner/activity', route => route.fulfill({ status: 204, body: '' }));
  await page.route('**/api/recent-sessions**', route => route.fulfill({ status: 200,
    contentType: 'application/json', body: JSON.stringify({ sessions: [] }) }));
  await page.route('**/api/diagnostics/client-health/ping', route => route.fulfill({ status: 200,
    contentType: 'application/json', body: JSON.stringify({ serverNow: Date.now() }) }));
  await page.route('**/api/diagnostics/client-health', route => route.fulfill({ status: 204, body: '' }));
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
  await page.route('**/api/memda/gws/profiles/add', async route => {
    const payload = JSON.parse(route.request().postData() || '{}');
    profilePosts.push({ owner, method: route.request().method(), path: new URL(route.request().url()).pathname, payload });
    await route.fulfill({ status: 200, contentType: 'application/json',
      headers: { 'x-fixture-oauth-save-owner': owner },
      body: JSON.stringify({ profile: { id: `fixture-profile-${owner}`, label: payload.label } }),
    });
  });
  await page.route('**/api/memda/gws/accounts**', async route => {
    const url = new URL(route.request().url());
    if (url.pathname === '/api/memda/gws/accounts/stream') {
      await route.fulfill({ status: 200, contentType: 'text/event-stream', body: ': fixture stream\n\n' });
      return;
    }
    if (url.pathname === '/api/memda/gws/accounts') {
      connectedReads += 1;
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({
        accounts: [], profiles: [], detectedConfig: {}, slack: { connected: false }, macosNative: { available: false },
      }) });
      return;
    }
    await route.fulfill({ status: 404, contentType: 'application/json', body: JSON.stringify({ error: 'fixture route not found' }) });
  });
  await stubShellServices(page);

  let saveAPromiseCaptured = false;
  let saveBPromiseCaptured = false;
  const awaitLatestConnectedLoad = async () => {
    await expect.poll(() => page.evaluate(() => typeof window.__fixtureOAuthLatestConnectedLoad?.then === 'function')).toBe(true);
    await page.evaluate(async () => {
      let current;
      do {
        current = window.__fixtureOAuthLatestConnectedLoad;
        await current;
      } while (current !== window.__fixtureOAuthLatestConnectedLoad);
    });
  };
  try {
    await openSetupFromNav(page);
    await expect.poll(() => page.evaluate(() => window.__fixtureOAuthRenderDiagnostics?.wrapped === true)).toBe(true);
    await awaitLatestConnectedLoad();
    const form = page.locator('#setup-gws-oauth-client-form');
    await expect(form).toBeAttached();
    await form.evaluate(node => { node.open = true; });
    await page.locator('#setup-gws-client-label').fill('Fixture owner A OAuth');
    await page.locator('#setup-gws-client-domains').fill('example.test');
    await page.locator('#setup-gws-client-json').fill(secretA);
    await page.evaluate(() => {
      const button = document.getElementById('setup-gws-client-save-btn');
      const actualHandler = button.onclick;
      window.__fixtureOAuthActualButtonHandler = actualHandler;
      window.__fixtureOAuthOriginalFormNode = document.getElementById('setup-gws-oauth-client-form');
      window.__fixtureOAuthOriginalControls = ['setup-gws-client-save-btn', 'setup-gws-client-label',
        'setup-gws-client-domains', 'setup-gws-client-json'].map(id => document.getElementById(id));
      window.__captureFixtureOAuthControls('before-click-A');
      button.onclick = function captureOriginalSavePromise(event) {
        const result = actualHandler.call(this, event);
        window.__fixtureOAuthSaveA = result;
        window.__trackFixtureOAuthSavePromise('A', result);
        window.__captureFixtureOAuthControls('after-save-statement-A');
        return result;
      };
      button.click();
    });
    saveAPromiseCaptured = true;
    await expect.poll(() => profilePosts.length).toBe(1);
    expect(profilePosts[0]).toEqual({ owner: 'A', method: 'POST', path: MEMDA_API + '/gws/profiles/add', payload: {
      label: 'Fixture owner A OAuth', clientSecretJson: secretA, suggestedDomains: ['example.test'],
    } });
    await expect.poll(() => page.evaluate(() => typeof window.__fixtureOAuthSaveA?.then === 'function')).toBe(true);
    await expect.poll(() => page.evaluate(() => window.__fixtureOAuthAJson.entered)).toBe(true);

    const sameNodes = await page.evaluate(() => {
      window.__fixtureOAuthFormNodesA = ['setup-gws-client-save-btn', 'setup-gws-client-label',
        'setup-gws-client-domains', 'setup-gws-client-json'].map(id => document.getElementById(id));
      window.__fixtureOAuthToastTexts = [];
      const container = document.getElementById('toast-container');
      window.__fixtureOAuthToastObserver = new MutationObserver(records => {
        for (const record of records) for (const node of record.addedNodes) {
          if (node.nodeType === Node.ELEMENT_NODE && node.classList?.contains('toast')) {
            window.__fixtureOAuthToastTexts.push(node.textContent || '');
          }
        }
      });
      if (container) window.__fixtureOAuthToastObserver.observe(container, { childList: true });
      return window.__fixtureOAuthFormNodesA.every(Boolean);
    });
    expect(sameNodes).toBe(true);

    owner = 'B';
    const connectedReadsBeforeB = connectedReads;
    // The `owner = 'B'` flip above is itself a product-visible transition.
    // The page's private-state scope re-verifies the active lease against /api/auth/me
    // (private-state-scope.js runVerification, :312-357) and now reads a different owner
    // principal (fixture-oauth-save-owner-B / ownerGeneration 822) than the one the live lease
    // was minted with (owner A / 821), so the signature comparison fails and rejectFor() retires
    // the lease. Retirement runs the setup lifetime's view disposer
    // (setup-private-services-lifetime.js retire() :117-145) -> deps.clearView(view) ->
    // setup.js clearView() :1182-1189 `container.replaceChildren()` -- which empties
    // #setup-svc-accounts-list and detaches this form.
    //
    // That retirement lands asynchronously, on whichever in-flight verify() is reading
    // /api/auth/me when the flip happens, and at no fixed point relative to this
    // test. So the form this step needs is taken from the reference the test already owns (it
    // captured that exact node before the owner-A click and asserts the DOM held it); it is never
    // re-derived with getElementById, which can legitimately return null once the flipped owner
    // principal has been observed. remove() is a no-op when the product's own retirement won the
    // race -- the same end state either way.
    await page.evaluate(async () => {
      const form = window.__fixtureOAuthOriginalFormNode;
      const nodesA = window.__fixtureOAuthFormNodesA || [];
      // The node identity is the test's own invariant, not something to re-derive: `form` must be
      // the very form that held the owner-A controls captured at __fixtureOAuthFormNodesA.
      if (!form || nodesA.length !== 4 || !nodesA.every(node => node && form.contains(node))) {
        const list = document.getElementById('setup-svc-accounts-list');
        throw new Error(`owner-A form node is not the owner-A form before the owner-B remount: ${JSON.stringify({
          capturedNode: Boolean(form),
          capturedControls: nodesA.map(node => Boolean(node)),
          controlsInsideCapturedNode: nodesA.map(node => Boolean(node && form && form.contains(node))),
          formPresent: Boolean(document.getElementById('setup-gws-oauth-client-form')),
          svcAccountsChildElementCount: list ? list.childElementCount : null,
          svcAccountsText: list ? list.textContent.slice(0, 120) : null,
          originalControlConnected: nodesA.map(node => Boolean(node && node.isConnected)),
          toastTexts: (window.__fixtureOAuthToastTexts || []).slice(-3),
        })}`);
      }
      window.__fixtureOAuthOriginalForm = form;
      // Already detached when the flip's lease rejection retired owner A's view first.
      if (form.isConnected) form.remove();
      await window.retryRootPrivatePreparation();
      window.SETUP.init();
    });
    await expect.poll(() => page.evaluate(() => window.__ctmBootReady === true
      && Boolean(window.CTMRootPrivateAccess?.capture?.()))).toBe(true);
    await awaitLatestConnectedLoad();
    await expect.poll(() => connectedReads).toBeGreaterThan(connectedReadsBeforeB);
    await expect(page.locator('#setup-svc-accounts-list')).toContainText('No services connected yet.');
    await page.evaluate(() => {
      const replacement = document.getElementById('setup-gws-oauth-client-form');
      replacement.replaceWith(window.__fixtureOAuthOriginalForm);
      const ids = ['setup-gws-client-save-btn', 'setup-gws-client-label', 'setup-gws-client-domains', 'setup-gws-client-json'];
      window.__fixtureOAuthLeaseB = window.CTMRootPrivateAccess.capture();
      document.getElementById('setup-gws-client-label').value = 'Fixture owner B OAuth';
      document.getElementById('setup-gws-client-domains').value = 'b.example.test';
      document.getElementById('setup-gws-client-json').value = '{"installed":{"client_id":"fixture-b-staged","client_secret":' + '"fixture-b-staged-only"}}';
      const button = document.getElementById('setup-gws-client-save-btn');
      button.disabled = true;
      button.textContent = 'Owner B control marker';
    });
    const connectedReadsBeforeARelease = connectedReads;
    const bBeforeARelease = await page.evaluate(() => ({
      sameNodes: ['setup-gws-client-save-btn', 'setup-gws-client-label', 'setup-gws-client-domains', 'setup-gws-client-json']
        .every((id, index) => document.getElementById(id) === window.__fixtureOAuthFormNodesA[index]),
      leaseCurrent: window.CTMRootPrivateAccess.isCurrent(window.__fixtureOAuthLeaseB),
      secret: document.getElementById('setup-gws-client-json').value,
      disabled: document.getElementById('setup-gws-client-save-btn').disabled,
      buttonText: document.getElementById('setup-gws-client-save-btn').textContent,
      toasts: window.__fixtureOAuthToastTexts.slice(),
    }));
    expect(bBeforeARelease).toEqual({
      sameNodes: true, leaseCurrent: true,
      secret: '{"installed":{"client_id":"fixture-b-staged","client_secret":' + '"fixture-b-staged-only"}}',
      disabled: true, buttonText: 'Owner B control marker', toasts: [],
    });

    await page.evaluate(() => window.__releaseFixtureOAuthAJson());
    expect(await page.evaluate(async () => await window.__fixtureOAuthSaveA)).toBe(false);
    await page.evaluate(() => window.__captureFixtureOAuthControls('after-save-promise-A'));
    await expect.poll(() => page.evaluate(() => window.__fixtureOAuthAJson.done)).toBe(true);
    expect(await page.evaluate(() => ({
      sameNodes: ['setup-gws-client-save-btn', 'setup-gws-client-label', 'setup-gws-client-domains', 'setup-gws-client-json']
        .every((id, index) => document.getElementById(id) === window.__fixtureOAuthFormNodesA[index]),
      secret: document.getElementById('setup-gws-client-json').value,
      disabled: document.getElementById('setup-gws-client-save-btn').disabled,
      buttonText: document.getElementById('setup-gws-client-save-btn').textContent,
      toasts: window.__fixtureOAuthToastTexts.slice(),
    }))).toEqual({
      sameNodes: true,
      secret: '{"installed":{"client_id":"fixture-b-staged","client_secret":' + '"fixture-b-staged-only"}}',
      disabled: true, buttonText: 'Owner B control marker', toasts: [],
    });
    expect(connectedReads).toBe(connectedReadsBeforeARelease, 'owner A completion cannot reload owner B services');

    await page.evaluate(() => {
      const button = document.getElementById('setup-gws-client-save-btn');
      button.disabled = false;
      button.textContent = 'Save OAuth client';
      button.onclick = function captureCurrentSavePromise(event) {
        const result = window.__fixtureOAuthActualButtonHandler.call(this, event);
        window.__fixtureOAuthSaveB = result;
        window.__trackFixtureOAuthSavePromise('B', result);
        window.__captureFixtureOAuthControls('after-save-statement-B');
        return result;
      };
      window.__captureFixtureOAuthControls('before-click-B');
      button.click();
    });
    saveBPromiseCaptured = true;
    await expect.poll(() => profilePosts.length).toBe(2);
    expect(profilePosts[1]).toEqual({ owner: 'B', method: 'POST', path: MEMDA_API + '/gws/profiles/add', payload: {
      label: 'Fixture owner B OAuth', clientSecretJson: '{"installed":{"client_id":"fixture-b-staged","client_secret":' + '"fixture-b-staged-only"}}',
      suggestedDomains: ['b.example.test'],
    } });
    expect(await page.evaluate(async () => await window.__fixtureOAuthSaveB)).toBe(true);
    await page.evaluate(() => window.__captureFixtureOAuthControls('after-save-promise-B'));
    await expect.poll(() => connectedReads).toBeGreaterThan(connectedReadsBeforeARelease);
    await expect(page.locator('#setup-gws-client-json')).toHaveValue('');
    await expect(page.locator('#setup-gws-client-save-btn')).toBeEnabled();
    await expect(page.locator('#setup-gws-client-save-btn')).toHaveText('Save OAuth client');
    expect(diagnostics.primaryBlocked).toEqual([]);
    expect(diagnostics.externalBlocked).toEqual([]);
    expect(diagnostics.pageErrors).toEqual([]);
    expect(diagnostics.consoleErrors).toEqual([]);
    expect(profilePosts).toHaveLength(2);
    const screenshotPath = testInfo.outputPath('fixture-oauth-client-owner-b-positive.png');
    await page.screenshot({ path: screenshotPath, fullPage: true });
    await testInfo.attach('fixture-oauth-client-owner-b-positive.png', { path: screenshotPath, contentType: 'image/png' });
  } finally {
    if (!page.isClosed()) {
      await page.evaluate(async ({ releaseA, releaseB }) => {
        window.__releaseFixtureOAuthAJson?.();
        if (releaseA && window.__fixtureOAuthSaveA) await window.__fixtureOAuthSaveA;
        if (releaseB && window.__fixtureOAuthSaveB) await window.__fixtureOAuthSaveB;
        window.__fixtureOAuthToastObserver?.disconnect();
      }, { releaseA: saveAPromiseCaptured, releaseB: saveBPromiseCaptured });
      await testInfo.attach('fixture-oauth-render-diagnostics.json', {
        body: await page.evaluate(() => JSON.stringify(window.__fixtureOAuthRenderDiagnostics || {}, null, 2)),
        contentType: 'application/json',
      });
    }
  }
});

test.describe('Settings GitHub connected account card', () => {
  test.afterEach(async ({ page }) => {
    await page.unrouteAll({ behavior: 'wait' });
  });

  test.beforeEach(async ({ page }) => {
    const response = await page.request.get(`${getBaseURL()}/api/instance/manifest`);
    expect(response.ok()).toBe(true);
    const manifest = await response.json();
    const instanceId = manifest?.identity?.instanceId || manifest?.instanceId;
    expect(typeof instanceId).toBe('string');
    expect(instanceId.length).toBeGreaterThan(0);
    const identity = { instanceId, displayName: 'This computer' };
    await page.route(url => url.pathname === '/api/instance/manifest', route => route.fulfill({
      status: 200, contentType: 'application/json',
      body: JSON.stringify({ ok: true, instanceId, identity, cloneDetected: false }),
    }));
    // The private scope proves itself through ONE atomic /api/auth/identity read, so
    // the fixture instance has to ride that read too (asked without If-None-Match).
    await page.route(url => url.pathname === '/api/auth/identity', async route => {
      const headers = { ...route.request().headers() };
      delete headers['if-none-match'];
      const real = await route.fetch({ headers });
      if (!real.ok()) return route.fulfill({ response: real });
      return route.fulfill({
        status: 200, contentType: 'application/json',
        body: JSON.stringify({ ...(await real.json()), manifest: { ok: true, instanceId, identity, cloneDetected: false } }),
      });
    });
    await page.addInitScript(() => { try { sessionStorage.clear(); } catch { /* privacy mode */ } });
  });

  function githubAccount(machineId, login) {
    return {
      accountId: 'fixture-account-' + login,
      provider: 'github',
      host: 'github.com',
      login,
      enabled: true,
      connected: true,
      configured: true,
      machineId,
      profileId: 'fixture-profile-' + login,
      verifiedAt: '2026-11-09T00:05:00.000Z',
      checkedAt: '2026-11-09T00:05:00.000Z',
      lastApiOutcome: 'ok',
      storage: 'keyring',
      status: { api: 'ok', cli: 'configured', mcp: 'unknown' },
    };
  }

  // A causal barrier for the render pipeline: two animation frames, never a sleep.
  function nextPaintFrames(page) {
    return page.evaluate(() => new Promise(resolve => {
      if (typeof requestAnimationFrame !== 'function') { resolve(); return; }
      requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
    }));
  }

  // Sampled from the BROWSER's clock: the production poll deadline is createdAt + 10 minutes.
  function browserNow(page) {
    return page.evaluate(() => new Date().toISOString());
  }

  async function githubRoutes(page, instanceId, state) {
    const json = (route, status, body) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });
    // An AWAITED route.fulfill is the causal signal that a held answer was really delivered.
    const listFulfilled = [];
    await page.route(url => url.pathname === '/api/machines', route => json(route, 200, { machines: [
      { instanceId, displayName: 'This computer', health: 'ok' },
      { instanceId: state.peerId, displayName: 'Fixture peer', health: 'ok' },
    ] }));
    await page.route(url => url.pathname === MEMDA_API + '/github/accounts/connect', async route => {
      state.connects += 1;
      if (state.holdConnect) await state.holdConnectPromise;
      return json(route, 200, {
        flowId: state.flowId,
        machineId: instanceId,
        provider: 'github',
        status: 'pending',
        terminal: false,
        revision: 1,
        presentationAvailable: true,
        presentation: { text: state.promptText, links: ['https://github.com/login/device'], truncated: false },
        // The hang guard compares this against the browser clock: state the flow's real start.
        createdAt: state.createdAt || new Date().toISOString(),
      });
    });
    await page.route(url => url.pathname === MEMDA_API + '/github/flows/' + state.flowId, route => json(route, 200,
      state.terminal
        ? { flowId: state.flowId, machineId: instanceId, provider: 'github', status: 'complete', terminal: true, revision: 2, accountId: 'fixture-account-fixture-login' }
        : {
          flowId: state.flowId, machineId: instanceId, provider: 'github', status: 'pending', terminal: false, revision: 1,
          presentationAvailable: true,
          presentation: { text: state.promptText, links: ['https://github.com/login/device'], truncated: false },
        }));
    await page.route(url => url.pathname === MEMDA_API + '/github/accounts', async route => {
      const machine = new URL(route.request().url()).searchParams.get('machine');
      state.listReads.push(machine);
      if (state.holdList === machine) await state.holdListPromise;
      if (state.failList === machine) {
        await json(route, 503, { error: { code: 'network_unavailable', message: 'fixture' }, machineId: machine, revision: null });
      } else {
        await json(route, 200, state.listBody(machine));
      }
      listFulfilled.push(machine);
    });
    return { listFulfilled };
  }

  async function openGitHubSetup(page) {
    await page.goto(`${getBaseURL()}/index.html#setup`, { waitUntil: 'domcontentloaded' });
    await expect.poll(() => page.evaluate(async () => {
      const access = window.CTMRootPrivateAccess;
      const lease = access?.capture?.();
      return window.__ctmBootReady === true && Boolean(lease) && await access.verifyCurrent(lease);
    })).toBe(true);
    await page.locator('button[data-nav="setup"]').click();
    await expect(page.locator('#setup-panel')).toHaveClass(/active/);
    await expect(page.locator('#setup-github-connect')).toBeVisible();
  }

  test('a real Connect click shows the manual device prompt, then the completion refreshes the list', async ({ page }, testInfo) => {
    const instanceId = await stubShellServices(page);
    // HTML-shaped prompt text: it must be published with textContent, never parsed.
    const promptText = 'Enter code ABCD-1234 at <b>github.com/login/device</b> <img src=x onerror="window.__ghInjected=1"> <scr' + 'ipt>window.__ghInjected=2</scr' + 'ipt>';
    const state = {
      peerId: 'fixture-peer-machine-2',
      flowId: 'fixture-connect-flow',
      promptText,
      terminal: false,
      connects: 0,
      listReads: [],
      listBody: (machine) => githubListBody(machine, state.terminal
        ? { revision: 2, accounts: [githubAccount(machine, 'fixture-login')], bindings: { machine: 'fixture-account-fixture-login', projects: {} } }
        : {
          revision: 1,
          candidates: [{ nativeProfileId: 'fixture-native-profile', login: 'fixture-login', host: 'github.com', source: 'native' }],
        }),
    };
    await githubRoutes(page, instanceId, state);
    const mutations = { adopt: [], bindings: [] };
    await page.route(url => url.pathname === MEMDA_API + '/github/accounts/adopt', route => {
      mutations.adopt.push(JSON.parse(route.request().postData() || '{}'));
      return route.fulfill({
        status: 200, contentType: 'application/json',
        body: JSON.stringify({ account: githubAccount(instanceId, 'fixture-login'), machineId: instanceId }),
      });
    });
    await page.route(url => url.pathname === MEMDA_API + '/github/bindings', route => {
      mutations.bindings.push(JSON.parse(route.request().postData() || '{}'));
      return route.fulfill({
        status: 200, contentType: 'application/json',
        body: JSON.stringify(githubListBody(instanceId, { revision: 3, accounts: [githubAccount(instanceId, 'fixture-login')], bindings: { machine: 'fixture-account-fixture-login', projects: {} } })),
      });
    });

    await openGitHubSetup(page);
    await expect(page.locator('#setup-github-machine')).toHaveValue(instanceId);

    // A real Adopt click issues the exact request.
    await page.locator('#setup-github-accounts [data-github-control="adopt"]').click();
    await expect.poll(() => mutations.adopt.length).toBe(1);
    expect(mutations.adopt[0]).toEqual({
      nativeProfileId: 'fixture-native-profile', login: 'fixture-login', expectedRevision: 1,
    });

    // A real Connect click starts the flow and publishes the server's prompt as TEXT.
    // The fixture owns the clock: the flow starts at the browser's current date, never a past one.
    state.createdAt = await browserNow(page);
    await page.locator('#setup-github-connect').click();
    await expect.poll(() => state.connects).toBe(1);
    const prompt = page.locator('#setup-github-prompt pre');
    await expect(prompt).toHaveText(promptText);
    expect(await page.locator('#setup-github-prompt img').count()).toBe(0, 'prompt HTML is never parsed');
    const deviceLink = page.locator('#setup-github-prompt a');
    await expect(deviceLink).toHaveAttribute('href', 'https://github.com/login/device');
    await expect(deviceLink).toHaveAttribute('rel', 'noopener noreferrer');
    expect(await page.evaluate(() => window.__ghInjected)).toBeUndefined();

    const readsBeforeCompletion = state.listReads.length;
    state.terminal = true;   // the NEXT poll reports the terminal completion
    await expect.poll(() => state.listReads.length).toBeGreaterThan(readsBeforeCompletion);
    await expect(page.locator('[data-github-account]')).toHaveCount(1);
    await expect(page.locator('[data-github-account] .integration-name')).toHaveText('fixture-login');
    await expect(page.locator('[data-github-account] .integration-pill', { hasText: 'default' })).toHaveCount(1);
    // API ok + CLI configured + MCP unknown must read as PARTIAL, never as a single green state.
    await expect(page.locator('[data-github-account] .integration-pill', { hasText: 'partially available' })).toHaveCount(1);
    await expect(page.locator('[data-github-account]')).toContainText('MCP tools: unknown');
    await expect(page.locator('#setup-github-prompt pre')).toHaveCount(0);

    // A real Make-default click is accepted on the freshly completed list.
    await expect(page.locator('[data-github-account] [data-github-control="make-default"]')).toBeEnabled();
    await page.locator('[data-github-account] [data-github-control="make-default"]').click();
    await expect.poll(() => mutations.bindings.length).toBe(1);
    expect(mutations.bindings[0]).toEqual({
      scope: 'machine', scopeKey: null, accountId: 'fixture-account-fixture-login', expectedRevision: 2,
    });
    const githubShotPath = testInfo.outputPath('github-connected-account.png');
    await page.screenshot({ path: githubShotPath });
    await testInfo.attach('github-connected-account.png', { path: githubShotPath, contentType: 'image/png' });

    const leaked = await page.evaluate((code) => {
      const found = [];
      for (const store of ['localStorage', 'sessionStorage']) {
        try {
          for (let i = 0; i < window[store].length; i += 1) {
            const key = window[store].key(i);
            if ((window[store].getItem(key) || '').includes(code)) found.push(store + ':' + key);
          }
        } catch { /* privacy mode */ }
      }
      if (window.location.href.includes('ABCD-1234')) found.push('url');
      return found;
    }, promptText);
    expect(leaked).toEqual([]);
  });

  test('a held machine-A answer cannot reach the view after a real machine switch', async ({ page }) => {
    const instanceId = await stubShellServices(page);
    let releaseA = null;
    const heldA = new Promise(resolve => { releaseA = resolve; });
    const state = {
      peerId: 'fixture-peer-machine-2',
      flowId: 'unused-flow',
      promptText: 'unused',
      terminal: false,
      connects: 0,
      listReads: [],
      holdList: instanceId,
      holdListPromise: heldA,
      failList: null,
      listBody: (machine) => githubListBody(machine, {
        revision: 5,
        accounts: [githubAccount(machine, machine === instanceId ? 'fixture-login-a' : 'fixture-login-b')],
      }),
    };
    const routes = await githubRoutes(page, instanceId, state);

    await openGitHubSetup(page);
    await expect.poll(() => state.listReads.length).toBeGreaterThan(0);
    expect(state.listReads[0]).toBe(instanceId, 'the card starts on this computer');

    // Capture the LIVE select, then let a newer render replace it.
    await page.evaluate(() => { window.__ghDetachedSelect = document.getElementById('setup-github-machine'); });
    state.holdList = null;
    releaseA();
    await expect.poll(() => routes.listFulfilled.includes(instanceId)).toBe(true);
    await expect(page.locator('[data-github-account] .integration-name')).toHaveText('fixture-login-a');
    await nextPaintFrames(page);
    await page.locator('#setup-github-machine').selectOption(state.peerId);
    await expect(page.locator('[data-github-account] .integration-name')).toHaveText('fixture-login-b');
    const readsAfterSwitch = state.listReads.length;

    // The detached old select cannot switch anything.
    await page.evaluate((peer) => {
      const select = window.__ghDetachedSelect;
      select.value = peer;
      select.dispatchEvent(new Event('change', { bubbles: true }));
    }, instanceId);
    await nextPaintFrames(page);
    expect(state.listReads.length).toBe(readsAfterSwitch, 'a detached select issues no request');
    await expect(page.locator('[data-github-account] .integration-name')).toHaveText('fixture-login-b');
    expect(await page.locator('[data-github-account]').innerText()).not.toContain('fixture-login-a');

    // A failed load keeps the selected machine, shows the actionable error and invents no accounts.
    state.failList = state.peerId;
    await page.locator('#setup-github-refresh').click();
    await expect(page.locator('#setup-github-error')).toContainText('This computer could not reach GitHub');
    await expect(page.locator('#setup-github-machine')).toHaveValue(state.peerId);
    expect(await page.locator('[data-github-account]').count()).toBe(0, 'a failed load empties the roster');
  });

  test('owner replacement empties the private GitHub view and a late A answer cannot restore it', async ({ page }) => {
    const instanceId = await stubShellServices(page);
    let ownerSessionId = 'fixture-gh-browser-owner-A';
    let ownerGeneration = 91;
    const state = {
      peerId: 'fixture-peer-machine-2',
      flowId: 'unused-flow',
      promptText: 'unused',
      terminal: false,
      connects: 0,
      listReads: [],
      listBody: (machine) => githubListBody(machine, { revision: 4, accounts: [githubAccount(machine, 'fixture-login-a')] }),
    };
    await githubRoutes(page, instanceId, state);
    const auth = () => ({
      authenticated: true, source: 'microsoft-owner-session', isLoopback: false, principal: { kind: 'owner' },
      ownerSessionId, ownerGeneration, ownerExpiresAt: 1900000000000, ownerIdleExpiresAt: 1899999900000,
    });
    // The owner flip rides the SAME atomic identity read the private scope uses.
    await page.route(url => url.pathname === '/api/auth/identity', route => route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        ok: true,
        auth: auth(),
        manifest: { ok: true, instanceId, identity: { instanceId, displayName: 'This computer' }, cloneDetected: false },
      }),
    }));
    await page.route('**/api/auth/me', route => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ auth: auth() }) }));

    await openGitHubSetup(page);
    await expect(page.locator('[data-github-account] .integration-name')).toHaveText('fixture-login-a');
    await expect(page.locator('#setup-github-project-key')).toBeVisible();
    const leaseA = await page.evaluate(() => {
      window.__ghLeaseA = window.CTMRootPrivateAccess.capture();
      return Boolean(window.__ghLeaseA);
    });
    expect(leaseA).toBe(true);

    // Owner A's Connect POST is held: its RESPONSE is the late answer that must never land.
    state.holdConnect = true;
    state.holdConnectPromise = new Promise(resolve => { state.releaseConnect = resolve; });
    await page.locator('#setup-github-connect').click();
    await expect.poll(() => state.connects).toBe(1);

    // Any later list read is held too, so the post-retirement view stays observable.
    state.holdList = instanceId;
    state.holdListPromise = new Promise(resolve => { state.releaseList = resolve; });

    ownerSessionId = 'fixture-gh-browser-owner-B';
    ownerGeneration = 92;
    expect(await page.evaluate(async () => window.CTMRootPrivateAccess.verifyCurrent(window.__ghLeaseA))).toBe(false);
    await page.evaluate(() => window.retryRootPrivatePreparation());
    await expect.poll(() => page.evaluate(() => window.__ctmBootReady === true
      && Boolean(window.CTMRootPrivateAccess?.capture?.()))).toBe(true);

    const privateViewIsEmpty = async () => ({
      accounts: await page.locator('[data-github-account]').count(),
      prompts: await page.locator('#setup-github-prompt pre').count(),
      project: await page.locator('#setup-github-project-key').count()
        ? await page.locator('#setup-github-project-key').inputValue() : '',
      text: await page.locator('#setup-github-accounts').innerText(),
    });

    // Immediately after retirement none of owner A's private state is on screen.
    const afterRetirement = await privateViewIsEmpty();
    expect(afterRetirement.accounts).toBe(0);
    expect(afterRetirement.prompts).toBe(0);
    expect(afterRetirement.project).toBe('');
    expect(afterRetirement.text).not.toContain('fixture-login-a');

    // Owner A's held answer lands after its lease ended: it must not restore any of it.
    state.releaseConnect();
    await nextPaintFrames(page);
    await nextPaintFrames(page);
    const afterLateAnswer = await privateViewIsEmpty();
    expect(afterLateAnswer.accounts).toBe(0);
    expect(afterLateAnswer.prompts).toBe(0);
    expect(afterLateAnswer.text).not.toContain('fixture-login-a');
    state.releaseList();
  });
});
