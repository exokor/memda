// @ts-check

const { test, expect } = require('@playwright/test');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Database = require('better-sqlite3');
const mobileAuthStore = require('../../../lib/mobile-auth-store');
const { startServer } = require('../../helpers/server-fixture');
const { getBaseURL, openCTM, installRenderIsolation } = require('../helpers/terminal-helpers');
const { networkPayload, routeSetupBase } = require('../helpers/setup-route-base');
installRenderIsolation(test);

// Every top-level Access item is a closed <details class="setup-access-card">
// keyed by data-access-card. A closed card hides its whole body, so any assertion
// that touches card content must open the card first.
async function openAccessCard(page, key) {
  const card = page.locator(`#setup-section-access details[data-access-card="${key}"]`);
  if (!(await card.evaluate((el) => el.open))) await card.locator(':scope > summary').click();
  await expect(card).toHaveJSProperty('open', true);
}

// The method tiles are gone; opening a method's card is now how a method is selected
// `method` keeps its historical name ('microsoft' | 'memda' | 'tailscale'); the
// relay's card is the plugin row, whose data-access-card key is 'relay'.
const ACCESS_CARD_KEY_FOR_METHOD = { microsoft: 'microsoft', memda: 'relay', tailscale: 'tailscale' };

async function clickAccessMethod(page, method) {
  await openAccessCard(page, ACCESS_CARD_KEY_FOR_METHOD[method] || method);
}

// The relay is a plugin method — core renders no relay card of its own (nothing
// registered → no row). A spec that wants the relay on the page declares the descriptor the relay
// plugin registers (plugins/relay/src/access.js: id 'relay', label 'Memda Relay', order 40) in
// the mock's `access`. `relayRow` is that plugin row's card, keyed "pluginId:id".
function relayAccessRow(status = { state: 'not_enrolled' }) {
  return { pluginId: 'relay', id: 'relay', label: 'Memda Relay', order: 40, status, actions: [] };
}

const relayRow = (page) => page.locator('#setup-access-methods [data-row-key="relay:relay"]');

// The shared route base only serves
// GET/DELETE for /api/auth/devices — the scope PATCH (the write this feature builds UI for) did
// not exist when it was written. Register the writer HERE (Playwright matches the most
// recently registered route first) so a reload reflects the server's post-PATCH state.
async function installDeviceScopeWriter(page, seedDevices) {
  const state = seedDevices.map((device) => JSON.parse(JSON.stringify(device)));
  let patchRequests = 0;
  let lastPatchPayload = null;
  let failNextPatch = false;
  await page.route('**/api/auth/devices/*', async (route) => {
    if (route.request().method() !== 'PATCH') { await route.fallback(); return; }
    patchRequests += 1;
    lastPatchPayload = JSON.parse(route.request().postData() || '{}');
    if (failNextPatch) {
      failNextPatch = false;
      await route.fulfill({
        status: 500,
        contentType: 'application/json',
        body: JSON.stringify({ ok: false, error: 'device_update_failed' }),
      });
      return;
    }
    const id = decodeURIComponent(new URL(route.request().url()).pathname.split('/').pop());
    const device = state.find((entry) => entry.id === id);
    if (device && Array.isArray(lastPatchPayload.scopes)) device.scopes = lastPatchPayload.scopes.slice();
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ ok: true, device }),
    });
  });
  await page.route('**/api/auth/devices', async (route) => {
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ ok: true, devices: state }),
    });
  });
  return {
    requests: () => patchRequests,
    lastPayload: () => lastPatchPayload,
    failNext: () => { failNextPatch = true; },
  };
}

function seededPhoneDevice(overrides = {}) {
  return {
    id: 'device_scope_1',
    label: 'Owner iPhone',
    scopes: ['read', 'respond'],
    authorization_status: 'authorized',
    connection_status: 'connected',
    connected_now: true,
    device_hint: 'iPhone Safari',
    credential_origins: ['https://ctm.example.com'],
    duplicate_count: 1,
    last_used_at: Date.now(),
    ...overrides,
  };
}

test.describe('Setup Google Workspace auth health', () => {
  test('connected services render cached account data while fresh health is still loading', async ({ page }) => {
    test.setTimeout(60000);
    const cachedPayload = {
      accounts: [
        {
          email: 'cached@example.com',
          type: 'google',
          accountKind: 'personal',
          accountLabel: 'Personal',
          tokenValid: true,
          reauthRequired: false,
          apis: { gmail: true, calendar: true },
          connectedServices: ['gmail', 'calendar'],
        },
      ],
      slack: { connected: false },
      macosNative: { available: false },
      hasClientSecret: true,
    };
    let releaseFull;
    const fullPayload = new Promise((resolve) => {
      releaseFull = () => resolve({
        accounts: [
          {
            email: 'fresh@example.com',
            type: 'google',
            accountKind: 'work',
            accountLabel: 'Work',
            tokenValid: true,
            reauthRequired: false,
            apis: { gmail: true, calendar: true, drive: true },
            connectedServices: ['gmail', 'calendar', 'drive'],
          },
        ],
        slack: { connected: false },
        macosNative: { available: false },
        hasClientSecret: true,
      });
    });
    await routeSetupBase(page, {
      gwsAccounts: async () => fullPayload,
    });

    await openCTM(page);
    // The services cache is read through the verified Root private access runtime
    // (setup-private-services-lifetime.js readConnectedCache -> context.access.storageFor(lease)),
    // i.e. only the scoped `ctm.private.v1.<hash>.` localStorage namespace. Seeding the raw
    // sessionStorage key never supplies it, so seed through that same access facade instead, after
    // verifying the captured lease; the read-back then proves this page's scoped key and continuity
    // really hold the cached account (and that the reload below recomputes the same namespace).
    const seededCache = await page.evaluate(async (payload) => {
      const access = window.CTMRootPrivateAccess;
      const lease = typeof access?.capture === 'function' ? access.capture() : null;
      if (!lease || typeof access.verifyCurrent !== 'function') return { ok: false, reason: 'no-lease' };
      let verified = false;
      try { verified = await access.verifyCurrent(lease) === true; } catch { verified = false; }
      if (!verified || access.isCurrent(lease) !== true) return { ok: false, reason: 'lease-not-current' };
      let storage;
      try { storage = access.storageFor(lease); } catch (error) { return { ok: false, reason: String(error?.message || error) }; }
      if (!storage) return { ok: false, reason: 'no-scoped-storage' };
      storage.setItem('ctm-setup-connected-services-v1', JSON.stringify({ savedAt: Date.now(), data: payload }));
      const readBack = JSON.parse(storage.getItem('ctm-setup-connected-services-v1') || 'null');
      return {
        ok: true,
        leaseCurrent: access.isCurrent(lease) === true,
        roundTripEmail: String(readBack?.data?.accounts?.[0]?.email || ''),
        roundTripSavedAt: Number.isFinite(readBack?.savedAt) && readBack.savedAt > 0,
      };
    }, cachedPayload);
    expect(seededCache).toEqual({
      ok: true, leaseCurrent: true, roundTripEmail: 'cached@example.com', roundTripSavedAt: true,
    });
    // bare `/` 302s to /index.html#setup while needsSetup() is true (lib/api/static.js:39), which replaces the hash; enter via /index.html.
    await page.goto(`${getBaseURL()}/index.html#setup&tab=integrations`);
    await page.waitForSelector('#setup-panel.active');

    await expect(page.locator('#setup-svc-accounts-list')).toContainText('cached@example.com');
    await expect(page.locator('#setup-svc-accounts-list [data-setup-cache-state="refreshing"]')).toContainText('Refreshing service health');

    releaseFull();
    await expect(page.locator('#setup-svc-accounts-list')).toContainText('fresh@example.com');
    await expect(page.locator('#setup-svc-accounts-list [data-setup-cache-state="refreshing"]')).toHaveCount(0);
  });

  test('connected services use fast summary data before full Google API health returns', async ({ page }) => {
    test.setTimeout(60000);
    let releaseFull;
    const fullPayload = new Promise((resolve) => {
      releaseFull = () => resolve({
        accounts: [
          {
            email: 'owner@example.com',
            type: 'google',
            accountKind: 'work',
            accountLabel: 'Work',
            tokenValid: true,
            reauthRequired: false,
            apiHealthPending: false,
            apis: { gmail: true, calendar: true, drive: true },
            connectedServices: ['gmail', 'calendar', 'drive'],
          },
        ],
        slack: { connected: false },
        macosNative: { available: false },
        hasClientSecret: true,
      });
    });
    await routeSetupBase(page, {
      gwsAccounts: async (_count, route) => {
        const url = new URL(route.request().url());
        if (url.searchParams.get('summary') === '1') {
          return {
            accounts: [
              {
                email: 'owner@example.com',
                type: 'google',
                accountKind: 'work',
                accountLabel: 'Work',
                tokenValid: true,
                reauthRequired: false,
                apiHealthPending: true,
                apis: {},
                connectedServices: [],
              },
            ],
            slack: { connected: false },
            macosNative: { available: false },
            hasClientSecret: true,
            summaryOnly: true,
          };
        }
        return fullPayload;
      },
    });

    await openCTM(page);
    await page.goto(`${getBaseURL()}/index.html#setup&tab=integrations`);
    await page.waitForSelector('#setup-panel.active');

    await expect(page.locator('#setup-svc-accounts-list')).toContainText('owner@example.com');
    await expect(page.locator('#setup-svc-accounts-list')).toContainText('Checking services');
    await expect(page.locator('#setup-svc-matrix')).toContainText('Checking Google');

    releaseFull();
    await expect(page.locator('#setup-svc-matrix')).toContainText('Google: Work');
    await expect(page.locator('#setup-svc-accounts-list [data-setup-cache-state="refreshing"]')).toHaveCount(0);
  });

  test('setup integrations refresh clears stale Google reauth banner after OAuth returns', async ({ page }) => {
    test.setTimeout(60000);
    let healthy = false;
    const routes = await routeSetupBase(page, {
      gwsAccounts: () => ({
        accounts: [
          {
            email: 'owner@example.com',
            type: 'google',
            accountKind: 'personal',
            accountLabel: 'Personal',
            profileId: 'system',
            profileLabel: 'Generic gws',
            tokenValid: healthy,
            reauthRequired: !healthy,
            authIssue: healthy ? null : 'Google says the saved refresh token expired or was revoked.',
            apis: healthy ? { gmail: true, calendar: true, drive: true } : {},
            connectedServices: healthy ? ['gmail', 'calendar', 'drive'] : [],
          },
        ],
        slack: { connected: false },
        macosNative: { available: false },
        hasClientSecret: true,
      }),
    });

    await openCTM(page);
    await page.goto(`${getBaseURL()}/index.html#setup&tab=integrations`);
    await page.waitForSelector('#setup-panel.active');
    await expect(page.locator('#setup-section-integrations')).toBeVisible();
    await expect(page.locator('#setup-gws-reauth-alert')).toBeVisible();
    await expect(page.locator('#setup-gws-reauth-alert')).toContainText('owner@example.com');

    healthy = true;
    await page.evaluate(() => window.dispatchEvent(new Event('pageshow')));
    await expect.poll(() => routes.gwsAccountsRequests()).toBeGreaterThanOrEqual(2);
    await expect(page.locator('#setup-gws-reauth-alert')).toHaveCount(0);
    await expect(page.locator('#setup-svc-accounts-list')).toContainText('owner@example.com');
  });
});

test.describe('Setup phone access', () => {
  test('phone access cards use a single-column full-width layout with readable control copy', async ({ page }) => {
    test.setTimeout(60000);
    await page.setViewportSize({ width: 1180, height: 820 });
    await routeSetupBase(page);

    await openCTM(page);
    await page.goto(`${getBaseURL()}/index.html#setup&tab=access`);
    await page.waitForSelector('#setup-panel.active');
    await page.evaluate(() => window.applyThemePreference && window.applyThemePreference('light', { saveLocal: false }));
    await page.waitForSelector('html[data-theme="light"]');
    await expect(page.locator('#setup-section-access')).toBeVisible();

    // The 3-up tile grid became one column of closed option cards, so the
    // layout facts to pin are: a single flex column, every card as wide as its list,
    // and a summary row tall enough to read (the old test asserted grid columns and a
    // >=120px tile min-height, which the deleted tile grid owned).
    const metrics = await page.locator('#setup-section-access').evaluate((section) => {
      const inner = document.querySelector('#setup-panel .setup-inner');
      const cardLists = Array.from(section.querySelectorAll('.setup-access-cards'));
      const cards = Array.from(section.querySelectorAll('.setup-access-card')).filter((card) => !card.hidden);
      const listStyle = cardLists.length ? getComputedStyle(cardLists[0]) : null;
      const cardWidths = cards.map((card) => card.getBoundingClientRect().width);
      const listWidths = cardLists.map((list) => list.getBoundingClientRect().width);
      const summaryHeights = cards
        .map((card) => card.querySelector(':scope > summary'))
        .filter(Boolean)
        .map((summary) => summary.getBoundingClientRect().height);
      const keepAwake = section.querySelector('#setup-ms-keep-awake-label');
      const availability = section.querySelector('#setup-ms-availability-status');
      const keepStyle = keepAwake ? getComputedStyle(keepAwake) : null;
      const availabilityStyle = availability ? getComputedStyle(availability) : null;
      return {
        innerWidth: inner ? inner.getBoundingClientRect().width : 0,
        flexDirection: listStyle ? listStyle.flexDirection : '',
        cardCount: cards.length,
        listWidth: listWidths.length ? Math.min(...listWidths) : 0,
        minCardWidth: cardWidths.length ? Math.min(...cardWidths) : 0,
        minSummaryHeight: summaryHeights.length ? Math.min(...summaryHeights) : 0,
        keepAwakeTextTransform: keepStyle ? keepStyle.textTransform : '',
        keepAwakeLetterSpacing: keepStyle ? keepStyle.letterSpacing : '',
        availabilityFontSize: availabilityStyle ? parseFloat(availabilityStyle.fontSize) : 0,
      };
    });

    expect(metrics.innerWidth, JSON.stringify(metrics)).toBeGreaterThanOrEqual(720);
    expect(metrics.flexDirection, JSON.stringify(metrics)).toBe('column');
    expect(metrics.cardCount, JSON.stringify(metrics)).toBeGreaterThanOrEqual(6);
    expect(metrics.minCardWidth, JSON.stringify(metrics)).toBeGreaterThanOrEqual(metrics.listWidth - 2);
    expect(metrics.minSummaryHeight, JSON.stringify(metrics)).toBeGreaterThanOrEqual(40);
    expect(metrics.keepAwakeTextTransform, JSON.stringify(metrics)).toBe('none');
    expect(['0px', 'normal']).toContain(metrics.keepAwakeLetterSpacing);
    expect(metrics.availabilityFontSize, JSON.stringify(metrics)).toBeLessThanOrEqual(12);
  });

  test('phone pairing label is a persisted setup preference after reload', async ({ page }) => {
    test.setTimeout(60000);
    const setupRoutes = await routeSetupBase(page, {
      settings: { ui_setup_device_label: "Owner's iPhone" },
    });

    await openCTM(page);
    await page.goto(`${getBaseURL()}/index.html#setup&tab=access`);
    await page.waitForSelector('#setup-panel.active');
    await openAccessCard(page, 'phones');
    await expect(page.locator('#setup-device-label')).toHaveValue("Owner's iPhone");

    await page.locator('#setup-device-label').fill("Owner's Travel iPhone");
    await expect.poll(() => setupRoutes.settings().ui_setup_device_label).toBe("Owner's Travel iPhone");

    await page.reload({ waitUntil: 'domcontentloaded' });
    await page.goto(`${getBaseURL()}/index.html#setup&tab=access`);
    await page.waitForSelector('#setup-panel.active');
    await openAccessCard(page, 'phones');
    await expect(page.locator('#setup-device-label')).toHaveValue("Owner's Travel iPhone");

    await page.locator('#setup-device-pair-btn').click();
    await expect.poll(() => setupRoutes.deviceClaimRequests()).toBe(1);
    expect(setupRoutes.lastDeviceClaimPayload()).toMatchObject({
      label: "Owner's Travel iPhone",
      origin: 'https://ctmtest-3456.usw2.devtunnels.ms',
    });
  });

  test('phone pairing permissions are a persisted setup preference after reload', async ({ page }) => {
    test.setTimeout(60000);
    const setupRoutes = await routeSetupBase(page, {
      settings: { ui_setup_device_label: "Owner's iPhone" },
    });

    await openCTM(page);
    await page.goto(`${getBaseURL()}/index.html#setup&tab=access`);
    await page.waitForSelector('#setup-panel.active');
    await openAccessCard(page, 'phones');

    await expect(page.locator('#setup-device-card [data-device-scope="read"]')).toBeChecked();
    await expect(page.locator('#setup-device-card [data-device-scope="respond"]')).toBeChecked();
    await expect(page.locator('#setup-device-card [data-device-scope="create"]')).not.toBeChecked();
    await expect(page.locator('#setup-device-card [data-device-scope="admin"]')).not.toBeChecked();

    await page.locator('#setup-device-card [data-device-scope="create"]').check();
    await page.locator('#setup-device-card [data-device-scope="admin"]').check();
    await expect.poll(() => setupRoutes.settings().ui_setup_device_scopes).toEqual(['read', 'respond', 'create', 'admin']);
    await expect(page.locator('#setup-device-scope-status')).toContainText('CTM will remember this after restart');

    await page.reload({ waitUntil: 'domcontentloaded' });
    await page.goto(`${getBaseURL()}/index.html#setup&tab=access`);
    await page.waitForSelector('#setup-panel.active');
    await openAccessCard(page, 'phones');
    await expect(page.locator('#setup-device-card [data-device-scope="read"]')).toBeChecked();
    await expect(page.locator('#setup-device-card [data-device-scope="respond"]')).toBeChecked();
    await expect(page.locator('#setup-device-card [data-device-scope="create"]')).toBeChecked();
    await expect(page.locator('#setup-device-card [data-device-scope="admin"]')).toBeChecked();

    await page.locator('#setup-device-pair-btn').click();
    await expect.poll(() => setupRoutes.deviceClaimRequests()).toBe(1);
    expect(setupRoutes.lastDeviceClaimPayload()).toMatchObject({
      label: "Owner's iPhone",
      origin: 'https://ctmtest-3456.usw2.devtunnels.ms',
      scopes: ['read', 'respond', 'create', 'admin'],
    });
  });

  test('focused phone label input still adopts the persisted setup preference on reload', async ({ page }) => {
    test.setTimeout(60000);
    await routeSetupBase(page, {
      settings: { ui_setup_device_label: "Owner's iPhone" },
      settingsDelayMs: 700,
      setupStatusDelayMs: 700,
    });

    await openCTM(page);
    await page.goto(`${getBaseURL()}/index.html#setup&tab=access`);
    await page.waitForSelector('#setup-panel.active');
    await openAccessCard(page, 'phones');
    const label = page.locator('#setup-device-label');
    await label.focus();
    await expect(label).toHaveValue("Owner's iPhone");
  });

  test('removed phone connections disappear from active setup lists', async ({ page }) => {
    test.setTimeout(60000);
    const now = Date.now();
    const activeDevice = {
      id: 'device_active',
      label: "Owner's iPhone",
      scopes: ['read', 'respond'],
      authorization_status: 'authorized',
      connection_status: 'connected',
      connected_now: true,
      device_hint: 'iPhone Safari',
      credential_origins: ['https://ctm.example.com'],
      duplicate_count: 1,
      last_used_at: now,
    };
    const removedDevice = {
      id: 'device_removed',
      label: 'Old Phone Pairing',
      scopes: ['read', 'respond'],
      authorization_status: 'revoked',
      connection_status: 'revoked',
      connected_now: false,
      device_hint: 'iPhone Safari',
      credential_origins: ['https://old.example.com'],
      duplicate_count: 1,
      last_used_at: now - 86400000,
      revoked_at: now - 3600000,
    };
    const setupRoutes = await routeSetupBase(page, {
      authDevices: [activeDevice, removedDevice],
      remoteDevices: [activeDevice, removedDevice],
    });

    await openCTM(page);
    await page.goto(`${getBaseURL()}/index.html#setup&tab=access`);
    await page.waitForSelector('#setup-panel.active');
    await openAccessCard(page, 'phones');

    await expect(page.locator('#setup-device-list .setup-device-row')).toHaveCount(1);
    await expect(page.locator('#setup-device-list [data-device-label-input]')).toHaveValue("Owner's iPhone");
    await expect(page.locator('#setup-device-list')).not.toContainText('Old Phone Pairing');
    await expect(page.locator('#setup-device-list [data-device-remove="device_active"]')).toHaveText('Remove');
    await expect(page.locator('#setup-device-list')).toContainText('1 removed connection is hidden.');

    page.once('dialog', async (dialog) => dialog.accept());
    await page.locator('[data-device-remove="device_active"]').click();
    await expect.poll(() => setupRoutes.deviceDeleteRequests()).toBe(1);
    await expect(page.locator('#setup-device-list .setup-device-row')).toHaveCount(0);
    await expect(page.locator('#setup-device-list')).toContainText('No active paired phones yet.');
    await expect(page.locator('#setup-device-list')).toContainText('2 removed connections are hidden.');

  });

  test('setup can keep one phone pairing and revoke active duplicates', async ({ page }) => {
    test.setTimeout(60000);
    const now = Date.now();
    const setupRoutes = await routeSetupBase(page, {
      authDevices: [
        {
          id: 'device_new',
          label: "Owner's iPhone",
          scopes: ['read', 'respond'],
          authorization_status: 'authorized',
          connection_status: 'connected',
          connected_now: true,
          device_hint: 'iPhone Safari',
          credential_origins: ['https://ctm.example.com'],
          duplicate_group_id: 'grp_phone',
          duplicate_count: 2,
          last_used_at: now,
        },
        {
          id: 'device_old',
          label: "Owner's iPhone",
          scopes: ['read', 'respond'],
          authorization_status: 'authorized',
          connection_status: 'offline',
          connected_now: false,
          device_hint: 'iPhone Safari',
          credential_origins: ['https://ctm.example.com'],
          duplicate_group_id: 'grp_phone',
          duplicate_count: 2,
          duplicate_of: 'device_new',
          superseded_by: 'device_new',
          last_used_at: now - 3600000,
        },
      ],
      remoteDevices: [],
    });

    await openCTM(page);
    await page.goto(`${getBaseURL()}/index.html#setup&tab=access`);
    await page.waitForSelector('#setup-panel.active');
    await openAccessCard(page, 'phones');

    await expect(page.locator('#setup-device-list .setup-device-row')).toHaveCount(2);
    await expect(page.locator('#setup-device-list')).toContainText('2 similar pairings');
    await expect(page.locator('[data-device-keep-duplicates="device_new"]')).toHaveText('Keep newest');

    page.once('dialog', async (dialog) => dialog.accept());
    await page.locator('[data-device-keep-duplicates="device_new"]').click();
    await expect.poll(() => setupRoutes.duplicateRevokeRequests()).toBe(1);
    await expect(page.locator('#setup-device-list .setup-device-row')).toHaveCount(1);
    await expect(page.locator('#setup-device-list')).toContainText('1 removed connection is hidden.');
  });

  test('Microsoft Pair Phone uses the active managed tunnel origin instead of a stale restored field', async ({ page }) => {
    test.setTimeout(60000);
    const setupRoutes = await routeSetupBase(page);

    await openCTM(page);
    await page.goto(`${getBaseURL()}/index.html#setup&tab=access`);
    await page.waitForSelector('#setup-panel.active');
    await page.locator('.setup-tab[data-tab="access"]').click();
    await expect(page.locator('#setup-section-access')).toBeVisible();

    await openAccessCard(page, 'microsoft');
    await expect(page.locator('#setup-method-microsoft-inuse')).toBeVisible();
    await openAccessCard(page, 'phones');
    await expect(page.locator('#setup-device-origin')).toHaveValue('https://ctmtest-3456.usw2.devtunnels.ms');

    await page.locator('#setup-device-origin').fill('https://old-tunnel-3456.usw2.devtunnels.ms');
    await page.locator('#setup-device-pair-btn').click();

    await expect.poll(() => setupRoutes.deviceClaimRequests()).toBe(1);
    expect(setupRoutes.lastDeviceClaimPayload()).toMatchObject({
      origin: 'https://ctmtest-3456.usw2.devtunnels.ms',
      scopes: ['read', 'respond'],
    });
    await expect(page.locator('#setup-device-claim-url')).toContainText('https://ctmtest-3456.usw2.devtunnels.ms/m/claim?claim=claim_123');
    await expect(page.locator('#setup-device-scope-status')).toContainText('Visible QR: Owner iPhone with Read, Respond');
  });

  // The canonical-origin recommendation is removed: Microsoft selection now uses only the
  // verified (health) origin, so a configured canonical origin is not offered as the phone URL.
  test('default phone pairing prefers the verified tunnel origin; a canonical origin is not recommended', async ({ page }) => {
    test.setTimeout(60000);
    const stableOrigin = 'https://ctm.example.com';
    const tunnelOrigin = 'https://ctmtest-3456.usw2.devtunnels.ms';
    const setupRoutes = await routeSetupBase(page, {
      network: {
        canonical_origin: {
          ok: true,
          origin: stableOrigin,
          source: 'canonical_env',
          stable: true,
          current_origin: tunnelOrigin,
          warnings: ['current_origin_differs_from_canonical'],
        },
      },
    });

    await openCTM(page);
    await page.goto(`${getBaseURL()}/index.html#setup&tab=access`);
    await page.waitForSelector('#setup-panel.active');
    await page.locator('.setup-tab[data-tab="access"]').click();
    await expect(page.locator('#setup-section-access')).toBeVisible();

    await openAccessCard(page, 'microsoft');
    await expect(page.locator('#setup-method-microsoft-inuse')).toBeVisible();
    await openAccessCard(page, 'phones');
    await expect(page.locator('#setup-phone-best-label')).toHaveText('Microsoft tunnel URL');
    await expect(page.locator('#setup-phone-best-url')).toHaveText(`${tunnelOrigin}/m/`);
    await expect(page.locator('#setup-phone-guidance-title')).toHaveText('Phone setup: Microsoft tunnel');
    await expect(page.locator('#setup-device-origin')).toHaveValue(tunnelOrigin);

    await page.locator('#setup-device-pair-btn').click();

    await expect.poll(() => setupRoutes.deviceClaimRequests()).toBe(1);
    expect(setupRoutes.lastDeviceClaimPayload()).toMatchObject({
      origin: tunnelOrigin,
      scopes: ['read', 'respond'],
    });
    await expect(page.locator('#setup-device-claim-url')).toContainText(`${tunnelOrigin}/m/claim?claim=claim_123`);
  });

  test('Pair Phone waits instead of generating a QR for an unverified Microsoft origin', async ({ page }) => {
    test.setTimeout(60000);
    const setupRoutes = await routeSetupBase(page, {
      connectionHealth: {
        ok: true,
        recommended: null,
        recommended_origin: '',
        pairable_origins: [],
        methods: [
          { method: 'microsoft', state: 'warning', detail: 'The public phone path is still being verified.', origin: 'https://ctmtest-3456.usw2.devtunnels.ms', pairable: false },
          { method: 'memda', state: 'not_configured', detail: '', origin: '', pairable: false },
          { method: 'tailscale', state: 'not_configured', detail: '', origin: '', pairable: false },
        ],
        transitions: [],
      },
    });

    await openCTM(page);
    await page.goto(`${getBaseURL()}/index.html#setup&tab=access`);
    await page.locator('.setup-tab[data-tab="access"]').click();
    await expect(page.locator('#setup-section-access')).toBeVisible();
    await clickAccessMethod(page, 'microsoft');
    await openAccessCard(page, 'phones');
    // The button is disabled until the origin is verified, so the UI cannot click through.
    await expect(page.locator('#setup-device-pair-btn')).toBeDisabled();
    await expect(page.locator('#setup-device-pair-btn')).toHaveText('Connection Not Ready');
    expect(setupRoutes.deviceClaimRequests()).toBe(0);
    // The createDeviceClaim guard is still covered by invoking the action directly.
    await page.evaluate(() => window.SETUP.createDeviceClaim());
    await expect(page.locator('#setup-device-err')).toContainText('still being verified');
    expect(setupRoutes.deviceClaimRequests()).toBe(0);
    await expect(page.locator('#setup-device-claim')).toBeHidden();
  });

  test('a visible QR is invalidated when its verified origin loses eligibility', async ({ page }) => {
    test.setTimeout(60000);
    const origin = 'https://ctmtest-3456.usw2.devtunnels.ms';
    const health = {
      ok: true,
      eligibility_revision: 'healthy-v1',
      recommended: 'microsoft',
      recommended_origin: origin,
      pairable_origins: [origin],
      methods: [{ method: 'microsoft', state: 'ok', detail: 'Connected.', origin, pairable: true }],
      transitions: [],
    };
    const setupRoutes = await routeSetupBase(page, { connectionHealth: health });

    await openCTM(page);
    await page.goto(`${getBaseURL()}/index.html#setup&tab=access`);
    await page.locator('.setup-tab[data-tab="access"]').click();
    await openAccessCard(page, 'phones');
    await page.locator('#setup-device-pair-btn').click();
    await expect.poll(() => setupRoutes.deviceClaimRequests()).toBe(1);
    await expect(page.locator('#setup-device-claim')).toBeVisible();

    health.eligibility_revision = 'broken-v2';
    health.recommended = null;
    health.recommended_origin = '';
    health.pairable_origins = [];
    health.methods = [{ method: 'microsoft', state: 'offline', detail: 'Tunnel offline.', origin, pairable: false }];
    await page.evaluate(() => window.SETUP.loadConnectionHealth());

    await expect(page.locator('#setup-device-claim')).toBeHidden();
    await expect(page.locator('#setup-device-scope-status')).toContainText('no longer healthy');
  });

  test('observed GitHub Dev Tunnels account corrects a stale Microsoft provider choice', async ({ page }) => {
    test.setTimeout(60000);
    await page.addInitScript(() => localStorage.setItem('ctm-ms-login-provider', 'microsoft'));
    await routeSetupBase(page, {
      network: {
        microsoft_dev_tunnel: {
          ...networkPayload().microsoft_dev_tunnel,
          login_provider: 'github',
          signed_in: true,
        },
      },
    });

    await openCTM(page);
    await page.goto(`${getBaseURL()}/index.html#setup&tab=access`);
    await page.locator('.setup-tab[data-tab="access"]').click();
    await expect(page.locator('#setup-section-access')).toBeVisible();

    await expect(page.locator('#setup-ms-provider-github')).toHaveAttribute('aria-pressed', 'true');
    await expect(page.locator('#setup-ms-provider-microsoft')).toHaveAttribute('aria-pressed', 'false');
  });

  test('setup deep link opens Access tab with Tailscale-only bind choices on phone viewport', async ({ page }) => {
    test.setTimeout(60000);
    await page.setViewportSize({ width: 390, height: 844 });
    // The relay is a plugin method, so this machine's page carries its row only when the
    // descriptor is registered — the flow below declares it, as a repo checkout with the
    // relay plugin does. `relay` rides beside it: core still returns that payload section for 30
    // days (RELAY_ALIAS_SUNSET), and it is what marks the relay client not connected.
    const setupRoutes = await routeSetupBase(page, {
      network: { relay: { configured: false, available: true }, access: [relayAccessRow()] },
    });
    await page.addInitScript(() => {
      window.__ctmCopiedText = '';
      Object.defineProperty(navigator, 'clipboard', {
        configurable: true,
        value: {
          writeText: async (text) => {
            window.__ctmCopiedText = String(text || '');
          },
        },
      });
    });

    await openCTM(page);
    await page.goto(`${getBaseURL()}/index.html#setup&tab=access`);
    await page.waitForSelector('#setup-panel.active');

    await expect(page.locator('.setup-tab.active')).toHaveText('Access');
    await expect(page.locator('#setup-section-access')).toBeVisible();
    await openAccessCard(page, 'network');
    await expect(page.locator('#setup-ctm-host')).toHaveValue('100.64.0.1');
    await expect(page.locator('#setup-ctm-host option')).toHaveText([
      '127.0.0.1 - localhost only',
      '100.64.0.1 - Tailscale (utun0)',
    ]);
    await expect(page.locator('#setup-ctm-host option[value="0.0.0.0"]')).toHaveCount(0);
    await expect(page.locator('#setup-network-status')).toContainText('HTTPS on 100.64.0.1:3456');
    await openAccessCard(page, 'microsoft');
    await expect(page.locator('#setup-method-microsoft-badge')).toHaveText('Ready');
    await expect(page.locator('#setup-method-microsoft-inuse')).toBeVisible();
    await expect(page.locator('#setup-microsoft-details')).toHaveJSProperty('open', true);
    await expect(page.locator('#setup-ms-setup')).toHaveText('Ready');
    await expect(page.locator('#setup-ms-setup')).toBeDisabled();
    await expect(page.locator('#setup-ms-login')).toHaveCount(0);
    await expect(page.locator('#setup-ms-start')).toHaveCount(0);
    await expect(page.locator('#setup-ms-ready-links')).toBeVisible();
    await expect(page.locator('#setup-ms-availability-status')).toContainText('Available while this Mac is awake');
    await expect(page.locator('#setup-ms-availability-note')).toContainText('Default mode recovers after wake');
    await expect(page.locator('#setup-ms-keep-awake')).toBeEnabled();
    await expect(page.locator('#setup-ms-keep-awake')).not.toBeChecked();
    await expect(page.locator('#setup-ms-recover')).toBeEnabled();
    await expect(page.locator('#setup-ms-advanced')).toHaveJSProperty('open', false);
    await expect(page.locator('#setup-ms-traffic-details')).toHaveJSProperty('open', false);
    await expect(page.locator('#setup-ms-mobile-url')).toHaveText('https://ctmtest-3456.usw2.devtunnels.ms/m/');
    await expect(page.locator('#setup-ms-inspect-url')).toHaveText('https://ctmtest-3456-inspect.usw2.devtunnels.ms/');
    await expect(page.locator('#setup-ms-traffic')).toContainText('GET /m/');
    await expect(page.locator('#setup-phone-guidance-title')).toHaveText('Phone setup: Microsoft tunnel');
    await expect(page.locator('#setup-phone-guidance-body')).toContainText('Open the Microsoft tunnel URL');
    await expect(page.locator('#setup-phone-guidance-body')).toContainText('The phone URL reaches CTM directly');
    await expect(page.locator('#setup-ms-private-warning')).toBeHidden();
    await expect(page.locator('#setup-ms-mode-ctm')).toHaveAttribute('aria-pressed', 'true');
    await expect(page.locator('#setup-ms-security-note')).toContainText('CTM-authenticated mode creates a connect-only anonymous Dev Tunnel rule');
    await expect(page.locator('#setup-ms-security-note')).toContainText('passkey step-up');
    await expect(page.locator('#setup-ms-connectivity')).toBeVisible();
    await expect(page.locator('#setup-ms-connectivity-status')).toContainText('Run this when the phone cannot load');
    await page.locator('#setup-ms-probe').click();
    await expect.poll(() => setupRoutes.microsoftProbeRequests()).toBe(1);
    await expect(page.locator('#setup-ms-connectivity-status')).toContainText('CTM is reachable through the tunnel');
    await expect(page.locator('#setup-ms-connectivity-note')).toContainText('Mac-side check reached CTM');
    await openAccessCard(page, 'phones');
    await expect(page.locator('#setup-phone-best-label')).toHaveText('Microsoft tunnel URL');
    await expect(page.locator('#setup-phone-best-url')).toHaveText('https://ctmtest-3456.usw2.devtunnels.ms/m/');
    await expect(page.locator('#setup-phone-best-copy')).toBeVisible();
    await expect(page.locator('#setup-phone-best-copy')).toBeEnabled();
    await expect(page.locator('#setup-phone-best-copy')).toHaveAttribute('data-copy-value', 'https://ctmtest-3456.usw2.devtunnels.ms/m/');
    await page.locator('#setup-phone-best-copy').click();
    await expect(page.locator('#setup-phone-best-copy-label')).toHaveText('Copied');
    await expect.poll(() => page.evaluate(() => window.__ctmCopiedText)).toBe('https://ctmtest-3456.usw2.devtunnels.ms/m/');
    await expect(page.locator('#setup-device-origin')).toHaveValue('https://ctmtest-3456.usw2.devtunnels.ms');
    await expect(page.locator('#setup-device-pair-btn')).toBeEnabled();
    await expect(page.locator('#setup-device-pair-btn')).toHaveText('Pair Phone');
    await expect(page.locator('#setup-method-microsoft-inuse')).toBeVisible();
    // The relay's own core card is gone, and the plugin row carries in its status line
    // what the removed badge said — a relay this machine can run, not enrolled yet.
    await expect(relayRow(page).locator('[data-field="label"]')).toHaveText('Memda Relay');
    await expect(relayRow(page).locator('[data-field="state"]')).toHaveText('not enrolled');

    await clickAccessMethod(page, 'memda');
    // Opening the plugin row is what selects the relay method for pairing.
    await expect(page.locator('#setup-access-methods')).toBeVisible();
    await expect(relayRow(page)).toHaveJSProperty('open', true);
    await expect(page.locator('#setup-phone-guidance-title')).toHaveText('Phone setup: Memda Relay');
    await expect(page.locator('#setup-phone-guidance-body')).toContainText('not enrolled in a Memda Relay');
    await expect(page.locator('#setup-phone-best-label')).toHaveText('Memda Relay status');
    await expect(page.locator('#setup-phone-best-url')).toHaveText('Relay not connected');
    await expect(page.locator('#setup-phone-best-copy')).toBeDisabled();
    await expect(page.locator('#setup-phone-best-copy')).toHaveAttribute('data-copy-value', '');
    await expect(page.locator('#setup-device-origin')).toHaveValue('');
    await expect(page.locator('#setup-device-origin')).toBeDisabled();
    await expect(page.locator('#setup-device-pair-btn')).toBeDisabled();
    await expect(page.locator('#setup-device-pair-btn')).toHaveText('Relay Not Connected');
    await expect(page.locator('#setup-device-claim')).toBeHidden();

    await clickAccessMethod(page, 'tailscale');
    await expect(page.locator('#setup-method-tailscale-inuse')).toBeVisible();
    await expect(page.locator('#setup-method-microsoft-inuse')).toBeHidden();
    // Opening the Tailscale card selects it without closing another card — the relay
    // plugin row opened above is still open.
    await expect(relayRow(page)).toHaveJSProperty('open', true);
    await expect(page.locator('#setup-method-tailscale-badge')).toHaveText('Ready');
    await expect(page.locator('#setup-tailscale-phone-prereq')).toContainText('Install the Tailscale app on your phone');
    await expect(page.locator('#setup-tailscale-phone-prereq')).toContainText('sign in to the same tailnet');
    await expect(page.locator('#setup-tailscale-phone-prereq')).toContainText('VPN connected');
    await expect(page.locator('#setup-tailscale-managed-note')).toContainText('Some managed tailnets only allow approved devices');
    await expect(page.locator('#setup-tailscale-managed-note')).toContainText('use Microsoft tunnel');
    await expect(page.locator('#setup-tailscale-mobile-url')).toContainText('https://example-host.tail0000.ts.net:3456/m/');
    await expect(page.locator('#setup-tailscale-command')).toContainText('tailscale cert --cert-file /tmp/ctm.crt');
    await expect(page.locator('#setup-tailscale-apply')).toHaveText('Ready');
    await expect(page.locator('#setup-tailscale-apply')).toBeDisabled();
    await expect(page.locator('#setup-phone-guidance-title')).toHaveText('Phone setup: Tailscale');
    await expect(page.locator('#setup-phone-guidance-body')).toContainText('Install the Tailscale app on your phone');
    await expect(page.locator('#setup-phone-best-label')).toHaveText('Recommended Tailscale URL');
    await expect(page.locator('#setup-phone-best-url')).toHaveText('https://example-host.tail0000.ts.net:3456/m/');
    await expect(page.locator('#setup-phone-best-copy')).toBeEnabled();
    await expect(page.locator('#setup-phone-best-copy')).toHaveAttribute('data-copy-value', 'https://example-host.tail0000.ts.net:3456/m/');
    await expect(page.locator('#setup-device-origin')).toHaveValue('https://example-host.tail0000.ts.net:3456');
    await expect(page.locator('#setup-device-pair-btn')).toBeEnabled();
    await expect(page.locator('#setup-device-pair-btn')).toHaveText('Pair Phone');

    await expect(page.locator('#setup-device-card')).toBeVisible();

    await clickAccessMethod(page, 'tailscale');
    await expect(page.locator('#setup-method-tailscale-inuse')).toBeVisible();
    await expect(page.locator('#setup-phone-best-url')).toHaveText('https://example-host.tail0000.ts.net:3456/m/');
    await expect(page.locator('#setup-device-origin')).toHaveValue('https://example-host.tail0000.ts.net:3456');
    await expect(page.locator('#setup-device-list [data-device-label-input]').first()).toHaveValue('Owner iPhone');
    await expect(page.locator('#setup-device-list')).toContainText('Connected now');
    await expect(page.locator('#setup-device-list')).toContainText('iPhone Safari');
    await expect(page.locator('#setup-device-list')).toContainText('Likely duplicate of a newer pairing');
    page.once('dialog', async (dialog) => dialog.accept());
    await page.locator('[data-device-remove="device_old"]').click();
    await expect.poll(() => setupRoutes.deviceDeleteRequests()).toBe(1);

    const geometry = await page.locator('#setup-section-access').evaluate((el) => {
      const rect = el.getBoundingClientRect();
      return { left: rect.left, right: rect.right, viewport: window.innerWidth, scrollWidth: el.scrollWidth, clientWidth: el.clientWidth };
    });
    expect(geometry.left).toBeGreaterThanOrEqual(0);
    expect(geometry.right).toBeLessThanOrEqual(geometry.viewport + 1);
    expect(geometry.scrollWidth).toBeLessThanOrEqual(geometry.clientWidth + 1);
  });

  test('Microsoft tunnel warns on stale anonymous access and resets to private', async ({ page }) => {
    const staleAccess = {
      mode: 'private_microsoft',
      status: 'stale_anonymous',
      anonymous_connect: true,
      stale_anonymous_access: true,
      needs_private_reset: true,
      port: 3456,
      checked_at: '2026-05-10T12:00:00.000Z',
    };
    const staleMicrosoft = networkPayload().microsoft_dev_tunnel;
    staleMicrosoft.managed_tunnel.access = staleAccess;
    staleMicrosoft.access = staleAccess;
    // A default `state: 'ok'` Microsoft health record, which the badge prefers over the Reset
    // fallback, is added. A stale-anonymous tunnel has no verified health yet, so this scenario
    // supplies a not_configured record (maps to no health badge) and keeps the Reset/Ready fallback.
    const setupRoutes = await routeSetupBase(page, {
      network: { microsoft_dev_tunnel: staleMicrosoft },
      connectionHealth: {
        ok: true,
        recommended: null,
        recommended_origin: '',
        pairable_origins: [],
        methods: [
          { method: 'microsoft', state: 'not_configured', detail: '', origin: '', pairable: false },
          { method: 'memda', state: 'not_configured', detail: '', origin: '', pairable: false },
          { method: 'tailscale', state: 'not_configured', detail: '', origin: '', pairable: false },
        ],
        transitions: [],
      },
    });

    await openCTM(page);
    await page.goto(`${getBaseURL()}/index.html#setup&tab=access`);
    await page.waitForSelector('#setup-panel.active');
    await page.locator('.setup-tab[data-tab="access"]').click();
    await expect(page.locator('#setup-section-access')).toBeVisible();

    await expect(page.locator('#setup-method-microsoft-badge')).toHaveText('Reset');
    await openAccessCard(page, 'microsoft');
    await expect(page.locator('#setup-ms-panel-status')).toHaveText('Reset to private');
    await expect(page.locator('#setup-ms-private-warning')).toBeVisible();
    await expect(page.locator('#setup-ms-private-warning')).toContainText('Anonymous tunnel access is still enabled');
    await expect(page.locator('#setup-ms-security-note')).toContainText('Anonymous Dev Tunnel connect access is detected');

    await page.locator('#setup-ms-reset-private').click();
    await expect.poll(() => setupRoutes.microsoftResetPrivateRequests()).toBe(1);
    await expect(page.locator('#setup-ms-private-warning')).toBeHidden();
    await expect(page.locator('#setup-method-microsoft-badge')).toHaveText('Ready');
    await expect(page.locator('#setup-ms-security-note')).toContainText('Private Microsoft tunnel is running');
    await expect(page.locator('#setup-ms-action-status')).toContainText('Anonymous access removed');
  });

  test('Microsoft tunnel setup uses one automated action for install, sign-in, tunnel, and QR', async ({ page }) => {
    test.setTimeout(60000);
    const setupRoutes = await routeSetupBase(page, {
      network: {
        microsoft_dev_tunnel: {
          installed: false,
          available: false,
          signed_in: false,
          account: null,
          error_code: 'devtunnel_cli_missing',
          error: 'Microsoft devtunnel CLI is not installed or not on PATH.',
          commands: {
            install: { display: 'brew install --cask devtunnel' },
            login: { display: 'devtunnel user login' },
            host_temporary: { display: 'devtunnel host -p 3456 --protocol http --expiration 30d' },
          },
          managed_tunnel: { configured: false, running: false },
          traffic: { entries: [] },
        },
      },
    });

    await openCTM(page);
    await page.goto(`${getBaseURL()}/index.html#setup&tab=access`);
    await page.waitForSelector('#setup-section-access');

    await openAccessCard(page, 'microsoft');
    await expect(page.locator('#setup-method-microsoft-inuse')).toBeVisible();
    await expect(page.locator('#setup-ms-summary')).toContainText('CTM can install Microsoft Dev Tunnels');
    await expect(page.locator('#setup-ms-setup')).toHaveText('Set Up');
    await expect(page.locator('#setup-ms-ready-links')).toBeHidden();
    await expect(page.locator('#setup-ms-advanced')).toHaveJSProperty('open', false);
    await expect(page.locator('#setup-ms-traffic-details')).toHaveJSProperty('open', false);
    await expect(page.locator('#setup-ms-login')).toHaveCount(0);
    await expect(page.locator('#setup-ms-start')).toHaveCount(0);
    await expect(page.locator('#setup-ms-step-install')).toHaveClass(/active/);
    await expect(page.locator('#setup-ms-step-login')).toHaveClass(/pending/);

    // Default provider is now Microsoft; this flow exercises the GitHub device login.
    await page.evaluate(() => window.SETUP.setMicrosoftLoginProvider('github'));
    const installRequest = page.waitForRequest((request) => request.url().includes('/api/setup/network/microsoft-dev-tunnel/install'));
    const loginRequest = page.waitForRequest((request) => request.url().includes('/api/setup/network/microsoft-dev-tunnel/login'));
    const startRequest = page.waitForRequest((request) => request.url().includes('/api/setup/network/microsoft-dev-tunnel/start'));
    await page.locator('#setup-ms-setup').click();
    await installRequest;
    await loginRequest;
    await startRequest;

    await expect.poll(() => setupRoutes.microsoftInstallRequests()).toBe(1);
    await expect.poll(() => setupRoutes.microsoftLoginRequests()).toBe(1);
    await expect.poll(() => setupRoutes.microsoftStartRequests()).toBe(1);
    await expect.poll(() => setupRoutes.deviceClaimRequests()).toBe(1);
    await expect.poll(() => setupRoutes.microsoftProgressRequests()).toBeGreaterThan(0);
    expect(setupRoutes.lastMicrosoftLoginPayload()).toMatchObject({ device_code: true, provider: 'github' });
    await expect(page.locator('#setup-ms-progress')).toBeVisible();
    await expect(page.locator('#setup-ms-progress-log')).toContainText('Installing Microsoft Dev Tunnels');
    await expect(page.locator('#setup-ms-progress-log')).toContainText('Browse to https://github.com/login/device');
    await expect(page.locator('#setup-ms-login-note')).toContainText('Nothing will be sent to your phone');
    await expect(page.locator('#setup-ms-login-url')).toHaveAttribute('href', 'https://github.com/login/device');
    await expect(page.locator('#setup-ms-login-url')).toHaveText('Open GitHub code page');
    await expect(page.locator('#setup-ms-login-code')).toHaveText('TEST-CODE');
    await expect(page.locator('#setup-ms-setup')).toHaveText('Ready');
    await expect(page.locator('#setup-ms-login-fallback')).toBeHidden();
    await expect(page.locator('#setup-ms-login-copy')).toBeHidden();
    await expect(page.locator('#setup-ms-ready-links')).toBeVisible();
    await expect(page.locator('#setup-ms-availability-status')).toContainText('Available while this Mac is awake');
    await expect(page.locator('#setup-ms-mobile-url')).toHaveText('https://ctmtest-3456.usw2.devtunnels.ms/m/');
    await openAccessCard(page, 'phones');
    await expect(page.locator('#setup-device-origin')).toHaveValue('https://ctmtest-3456.usw2.devtunnels.ms');
    await expect(page.locator('#setup-device-claim-url')).toContainText('https://ctmtest-3456.usw2.devtunnels.ms/m/claim?claim=claim_123');
    await expect(page.locator('#setup-device-scope-status')).toContainText('Visible QR: Owner iPhone with Read, Respond');

    await page.locator('#setup-device-card [data-device-scope="create"]').check();
    await expect.poll(() => setupRoutes.deviceClaimPatchRequests()).toBe(1);
    expect(setupRoutes.lastDeviceClaimPatchPayload()).toMatchObject({ scopes: ['read', 'respond', 'create'] });
    await expect(page.locator('#setup-device-scope-status')).toContainText('Updated this QR to Owner iPhone with Read, Respond, Create');
    await expect(page.locator('#setup-device-scope-status')).toContainText('refresh the same claim URL');
    await expect(page.locator('#setup-device-claim-url')).toContainText('https://ctmtest-3456.usw2.devtunnels.ms/m/claim?claim=claim_123');

    await page.locator('#setup-device-card [data-device-scope="admin"]').check();
    await expect.poll(() => setupRoutes.deviceClaimPatchRequests()).toBe(2);
    expect(setupRoutes.lastDeviceClaimPatchPayload()).toMatchObject({ scopes: ['read', 'respond', 'create', 'admin'] });
    await expect(page.locator('#setup-device-scope-status')).toContainText('Updated this QR to Owner iPhone with Read, Respond, Create, Admin');
    await expect(page.locator('#setup-device-card [data-device-scope="read"]')).toBeChecked();
    await expect(page.locator('#setup-device-card [data-device-scope="respond"]')).toBeChecked();
    await expect(page.locator('#setup-device-card [data-device-scope="create"]')).toBeChecked();

    const keepAwakeRequest = page.waitForRequest((request) => request.url().includes('/api/setup/network/microsoft-dev-tunnel/keep-awake'));
    await page.locator('#setup-ms-keep-awake').check();
    await keepAwakeRequest;
    await expect.poll(() => setupRoutes.microsoftKeepAwakeRequests()).toBe(1);
    await expect(page.locator('#setup-ms-availability-status')).toContainText('Keeping this Mac awake');
    await expect(page.locator('#setup-ms-panel-status')).toHaveText('Ready, kept awake');
  });

  test('Microsoft device-code sign-in warns the localhost browser error is expected', async ({ page }) => {
    test.setTimeout(60000);
    await routeSetupBase(page);
    await openCTM(page);
    await page.goto(`${getBaseURL()}/index.html#setup&tab=access`);
    await page.waitForSelector('#setup-section-access');
    await openAccessCard(page, 'microsoft');

    // Microsoft device-code sign-in still running → warn about the harmless
    // "localhost can't be reached" / response_type bounce at the end of the flow.
    await page.evaluate(() => {
      window.SETUP._renderMicrosoftProgress({
        install: { configured: true, running: false, exit_code: 0, finished_at: '2026-05-10T12:00:00.000Z' },
        login: {
          configured: true,
          running: true,
          provider: 'microsoft',
          provider_label: 'Microsoft',
          login_url: 'https://login.microsoft.com/device',
          device_code: 'TEST-CODE',
          tail: 'To sign in, open https://login.microsoft.com/device and enter the code TEST-CODE',
        },
      });
    });
    await expect(page.locator('#setup-ms-login-localhost-note')).toBeVisible();
    await expect(page.locator('#setup-ms-login-localhost-note')).toContainText("localhost can’t be reached");
    await expect(page.locator('#setup-ms-login-localhost-note')).toContainText('response_type');

    // GitHub device-code shows a plain success page → no localhost warning.
    await page.evaluate(() => {
      window.SETUP._renderMicrosoftProgress({
        install: { configured: true, running: false, exit_code: 0, finished_at: '2026-05-10T12:00:00.000Z' },
        login: {
          configured: true,
          running: true,
          provider: 'github',
          provider_label: 'GitHub',
          login_url: 'https://github.com/login/device',
          device_code: 'WXYZ-1234',
          tail: 'Browse to https://github.com/login/device and enter the code WXYZ-1234',
        },
      });
    });
    await expect(page.locator('#setup-ms-login-localhost-note')).toBeHidden();

    // Once signed in, the warning is gone.
    await page.evaluate(() => {
      window.SETUP._renderMicrosoftProgress({
        install: { configured: true, running: false, exit_code: 0, finished_at: '2026-05-10T12:00:00.000Z' },
        login: {
          configured: true,
          running: false,
          signed_in: true,
          provider: 'microsoft',
          provider_label: 'Microsoft',
          device_code: 'TEST-CODE',
          finished_at: '2026-05-10T12:00:05.000Z',
          exit_code: 0,
        },
      });
    });
    await expect(page.locator('#setup-ms-login-localhost-note')).toBeHidden();
  });

  test('Microsoft tunnel account can be signed out and restarted with GitHub device login', async ({ page }) => {
    test.setTimeout(60000);
    const setupRoutes = await routeSetupBase(page);

    await openCTM(page);
    await page.goto(`${getBaseURL()}/index.html#setup&tab=access`);
    await page.waitForSelector('#setup-section-access');
    await openAccessCard(page, 'microsoft');

    await expect(page.locator('#setup-ms-account')).toContainText('Signed in as owner@example.com');
    await expect(page.locator('#setup-ms-switch-login')).toBeVisible();

    // Default provider is now Microsoft; this scenario covers restarting on GitHub.
    await page.evaluate(() => window.SETUP.setMicrosoftLoginProvider('github'));
    const logoutRequest = page.waitForRequest((request) => request.url().includes('/api/setup/network/microsoft-dev-tunnel/logout'));
    const loginRequest = page.waitForRequest((request) => request.url().includes('/api/setup/network/microsoft-dev-tunnel/login'));
    await page.locator('#setup-ms-switch-login').click();
    await logoutRequest;
    await loginRequest;

    await expect.poll(() => setupRoutes.microsoftLogoutRequests()).toBe(1);
    await expect.poll(() => setupRoutes.microsoftLoginRequests()).toBe(1);
    expect(setupRoutes.lastMicrosoftLoginPayload()).toMatchObject({ device_code: true, provider: 'github' });
    await expect(page.locator('#setup-ms-progress-log')).toContainText('Browse to https://github.com/login/device');
    await expect(page.locator('#setup-ms-login-url')).toHaveText('Open GitHub code page');
    // "Use Different Account" always starts a fresh (force_new) sign-in → NEW1-CODE.
    await expect(page.locator('#setup-ms-login-code')).toHaveText('NEW1-CODE');
    await expect(page.locator('#setup-ms-action-status')).toContainText('GitHub sign-in started');
  });

  test('Microsoft tunnel sign-in code can be regenerated after it expires', async ({ page }) => {
    test.setTimeout(60000);
    const signedOut = networkPayload().microsoft_dev_tunnel;
    signedOut.signed_in = false;
    signedOut.account = null;
    signedOut.managed_tunnel = { configured: false, desired_running: false, running: false };
    const setupRoutes = await routeSetupBase(page, {
      network: { microsoft_dev_tunnel: signedOut },
      microsoftLoginProgress: {
        configured: true,
        running: false,
        provider: 'github',
        provider_label: 'GitHub',
        command: 'devtunnel user login -g -d',
        login_url: 'https://github.com/login/device',
        device_code: 'OLD-CODE',
        tail: 'Browse to https://github.com/login/device and enter the code: OLD-CODE\nVerification code expired before contacting the server',
        error_code: 'device_code_expired',
        error: 'Dev Tunnels sign-in code expired. Start sign-in again and use the newest code shown by CTM.',
        exit_code: 1,
        finished_at: '2026-05-10T12:00:01.000Z',
      },
    });

    await openCTM(page);
    await page.goto(`${getBaseURL()}/index.html#setup&tab=access`);
    await page.waitForSelector('#setup-section-access');
    await openAccessCard(page, 'microsoft');

    await expect(page.locator('#setup-ms-progress')).toBeVisible();
    await expect(page.locator('#setup-ms-progress-state')).toHaveText('Sign-in failed');
    await expect(page.locator('#setup-ms-login-code')).toHaveText('OLD-CODE');
    await expect(page.locator('#setup-ms-login-regenerate')).toBeVisible();

    // Default provider is now Microsoft; this scenario regenerates a GitHub code.
    await page.evaluate(() => window.SETUP.setMicrosoftLoginProvider('github'));
    const loginRequest = page.waitForRequest((request) => {
      if (!request.url().includes('/api/setup/network/microsoft-dev-tunnel/login')) return false;
      return JSON.parse(request.postData() || '{}').force_new === true;
    });
    await page.locator('#setup-ms-login-regenerate').click();
    await loginRequest;

    await expect.poll(() => setupRoutes.microsoftLoginRequests()).toBe(1);
    expect(setupRoutes.lastMicrosoftLoginPayload()).toMatchObject({ device_code: true, provider: 'github', force_new: true });
    await expect(page.locator('#setup-ms-login-code')).toHaveText('NEW1-CODE');
    await expect(page.locator('#setup-ms-progress-log')).toContainText('NEW1-CODE');
    await expect(page.locator('#setup-ms-action-status')).toContainText('New GitHub sign-in code generated');
  });

  test('Microsoft tunnel sign-in can be checked after the device login process finishes', async ({ page }) => {
    test.setTimeout(60000);
    const signedOut = networkPayload().microsoft_dev_tunnel;
    signedOut.signed_in = false;
    signedOut.available = false;
    signedOut.account = null;
    signedOut.managed_tunnel = { configured: false, desired_running: false, running: false };
    const setupRoutes = await routeSetupBase(page, {
      network: { microsoft_dev_tunnel: signedOut },
      microsoftLoginProgress: {
        configured: true,
        running: false,
        provider: 'github',
        provider_label: 'GitHub',
        command: 'devtunnel user login -g -d',
        login_url: 'https://github.com/login/device',
        device_code: 'DONE-CODE',
        tail: 'Browse to https://github.com/login/device and enter the code: DONE-CODE\nLogged in as ExampleUser using GitHub.',
        exit_code: 0,
        finished_at: '2026-05-10T12:00:01.000Z',
        login_checked_at: new Date(Date.now() + 60_000).toISOString(),
      },
    });

    await openCTM(page);
    await page.goto(`${getBaseURL()}/index.html#setup&tab=access`);
    await page.waitForSelector('#setup-section-access');
    await openAccessCard(page, 'microsoft');

    await expect(page.locator('#setup-ms-progress-state')).toHaveText('Sign-in process finished');
    await expect(page.locator('#setup-ms-login-check')).toBeVisible();

    const checkRequest = page.waitForRequest((request) => request.url().includes('/api/setup/network/microsoft-dev-tunnel/login/check'));
    await page.locator('#setup-ms-login-check').click();
    await checkRequest;

    await expect.poll(() => setupRoutes.microsoftLoginCheckRequests()).toBe(1);
    await expect(page.locator('#setup-ms-account')).toContainText('Signed in as owner@example.com');
    await expect(page.locator('#setup-ms-step-login')).toHaveClass(/done/);
    await expect(page.locator('#setup-ms-setup')).toHaveText('Start Tunnel');
    await expect(page.locator('#setup-ms-login-fallback')).toBeHidden();
  });

  test('Microsoft availability panel surfaces stale tunnel recovery', async ({ page }) => {
    test.setTimeout(60000);
    const origin = 'https://ctmtest-3456.usw2.devtunnels.ms';
    const setupRoutes = await routeSetupBase(page, {
      network: {
        microsoft_dev_tunnel: {
          installed: true,
          available: true,
          signed_in: true,
          account: { display: 'owner@example.com' },
          version: 'Microsoft Dev Tunnel 1.0.0',
          origin,
          mobile_url: `${origin}/m/`,
          inspect_url: 'https://ctmtest-3456-inspect.usw2.devtunnels.ms/',
          tunnel_id: 'ctmtest',
          commands: {
            install: { display: 'brew install --cask devtunnel' },
            login: { display: 'devtunnel user login' },
            host_temporary: { display: 'devtunnel host -p 3456 --protocol http --expiration 30d' },
          },
          managed_tunnel: {
            configured: true,
            desired_running: true,
            running: false,
            pid_running: false,
            tunnel_id: 'ctmtest',
            origin,
            mobile_url: `${origin}/m/`,
            inspect_url: 'https://ctmtest-3456-inspect.usw2.devtunnels.ms/',
            watchdog_error: 'Tunnel recovery failed. Start the tunnel again.',
          },
          keep_awake: {
            configured: false,
            enabled: false,
            running: false,
            supported: true,
          },
          traffic: { entries: [] },
        },
      },
    });

    await openCTM(page);
    await page.goto(`${getBaseURL()}/index.html#setup&tab=access`);
    await page.waitForSelector('#setup-section-access');
    await openAccessCard(page, 'microsoft');

    await expect(page.locator('#setup-ms-panel-status')).toHaveText('Ready to start');
    await expect(page.locator('#setup-ms-availability-status')).toContainText('Tunnel recovery failed');
    await expect(page.locator('#setup-ms-recover')).toBeEnabled();

    const recoverRequest = page.waitForRequest((request) => request.url().includes('/api/setup/network/microsoft-dev-tunnel/recover'));
    await page.locator('#setup-ms-recover').click();
    await recoverRequest;
    await expect.poll(() => setupRoutes.microsoftRecoverRequests()).toBe(1);
    await expect(page.locator('#setup-ms-availability-status')).toContainText('Available while this Mac is awake');
    await expect(page.locator('#setup-ms-availability-note')).toContainText('Last tunnel recovery');
  });

  test('Tailscale pairing origin prefers configured remote origin over localhost setup origin', async ({ page }) => {
    test.setTimeout(60000);
    await routeSetupBase(page, {
      network: {
        current_origin: 'http://127.0.0.1:3456',
        cloudflare_access: {
          enabled: false,
          configured: false,
          hosts: [],
          team_domain: '',
          aud: '',
          allowed_emails: [],
          jwks_url: '',
        },
      },
    });

    await openCTM(page);
    await page.goto(`${getBaseURL()}/index.html#setup&tab=access`);
    await page.locator('.setup-tab[data-tab="access"]').click();
    await expect(page.locator('#setup-section-access')).toBeVisible();

    await clickAccessMethod(page, 'tailscale');
    await expect(page.locator('#setup-method-tailscale-inuse')).toBeVisible();
    await openAccessCard(page, 'phones');
    await expect(page.locator('#setup-device-origin')).toHaveValue('https://example-host.tail0000.ts.net:3456');
  });

  test('Settings remembers Access tab, then saves restored access configuration with Save & Restart', async ({ page }) => {
    test.setTimeout(60000);
    const setupRoutes = await routeSetupBase(page);
    page.on('dialog', async (dialog) => {
      expect(dialog.message()).toContain('save these network settings');
      await dialog.accept();
    });

    await openCTM(page);
    await page.goto(`${getBaseURL()}/index.html#setup&tab=access`);
    await page.waitForSelector('#setup-section-access');

    await clickAccessMethod(page, 'tailscale');
    await openAccessCard(page, 'network');
    await page.locator('#setup-tls-cert').fill('/tmp/saved-ctm.crt');
    await page.locator('#setup-tls-key').fill('/tmp/saved-ctm.key');
    await page.locator('#setup-allowed-origins').fill('https://saved.example.test, https://phone.example.test');
    await expect(page.locator('.setup-tab.active')).toHaveText('Access');
    await expect(page.locator('#setup-method-tailscale-inuse')).toBeVisible();

    await page.evaluate(() => {
      window.navTo('rules', { skipHash: true });
    });
    await page.waitForSelector('#rules-panel.active');

    await page.evaluate(() => {
      window.navTo('setup', { skipHash: true });
    });
    await page.waitForSelector('#setup-panel.active');

    await expect(page.locator('.setup-tab.active')).toHaveText('Access');
    await expect(page.locator('#setup-section-access')).toBeVisible();
    await expect(page.locator('#setup-method-tailscale-inuse')).toBeVisible();
    await expect(page.locator('#setup-tailscale-details')).toHaveJSProperty('open', true);
    await expect(page.locator('#setup-network-advanced')).toHaveJSProperty('open', true);
    await expect(page.locator('#setup-tls-cert')).toHaveValue('/tmp/saved-ctm.crt');
    await expect(page.locator('#setup-tls-key')).toHaveValue('/tmp/saved-ctm.key');
    await expect(page.locator('#setup-allowed-origins')).toHaveValue('https://saved.example.test, https://phone.example.test');

    await page.locator('#setup-network-save').click();
    await expect.poll(() => setupRoutes.networkSaveRequests()).toBe(1);
    expect(setupRoutes.lastNetworkSavePayload()).toMatchObject({
      host: '100.64.0.1',
      tls_cert: '/tmp/saved-ctm.crt',
      tls_key: '/tmp/saved-ctm.key',
      allowed_origins: 'https://saved.example.test, https://phone.example.test',
      restart: true,
    });

    await page.evaluate(() => window.SETUP.loadNetworkSettings());
    await expect(page.locator('#setup-tls-cert')).toHaveValue('/tmp/saved-ctm.crt');
    await expect(page.locator('#setup-tls-key')).toHaveValue('/tmp/saved-ctm.key');
    await expect(page.locator('#setup-allowed-origins')).toHaveValue('https://saved.example.test, https://phone.example.test');
  });

  test('an Access draft survives a network-settings load slower than the restore window', async ({ page }) => {
    test.setTimeout(60000);
    await page.clock.install();
    await routeSetupBase(page);

    await openCTM(page);
    await page.goto(`${getBaseURL()}/index.html#setup&tab=access`);
    await page.waitForSelector('#setup-section-access');

    await clickAccessMethod(page, 'tailscale');
    await openAccessCard(page, 'network');
    await page.locator('#setup-tls-cert').fill('/tmp/draft-ctm.crt');
    await page.locator('#setup-tls-key').fill('/tmp/draft-ctm.key');
    await page.locator('#setup-allowed-origins').fill('https://draft.example.test');

    await page.evaluate(() => { window.navTo('rules', { skipHash: true }); });
    await page.waitForSelector('#rules-panel.active');

    // Hold the NEXT network-settings request until the test releases it.
    let releaseNetwork;
    const gate = new Promise((resolve) => { releaseNetwork = resolve; });
    let heldRequest;
    let networkRequests = 0;
    const held = new Promise((resolve) => { heldRequest = resolve; });
    await page.route('**/api/setup/network', async (route) => {
      networkRequests += 1;
      heldRequest();
      await gate;
      await route.fallback();
    });

    try {
      await page.evaluate(() => { window.navTo('setup', { skipHash: true }); });
      await page.waitForSelector('#setup-panel.active');
      await held;

      // Move past the old 500 ms restore window while the load is still pending.
      await page.clock.runFor(1000);
      await expect(page.locator('#setup-tls-cert')).toHaveValue('/tmp/draft-ctm.crt');
      await expect(page.locator('#setup-tls-key')).toHaveValue('/tmp/draft-ctm.key');
      await expect(page.locator('#setup-allowed-origins')).toHaveValue('https://draft.example.test');

      const networkResponse = page.waitForResponse((res) => res.url().includes('/api/setup/network') && !res.url().includes('/api/setup/network/'));
      releaseNetwork();
      await networkResponse;

      await expect(page.locator('#setup-tls-cert')).toHaveValue('/tmp/draft-ctm.crt');
      await expect(page.locator('#setup-tls-key')).toHaveValue('/tmp/draft-ctm.key');
      await expect(page.locator('#setup-allowed-origins')).toHaveValue('https://draft.example.test');
      const requestsBeforeRetirement = networkRequests;
      expect(await page.evaluate(() => {
        window.SETUP.cleanup();
        return window.SETUP.loadNetworkSettings();
      })).toBeNull();
      expect(networkRequests).toBe(requestsBeforeRetirement);
      await expect(page.locator('#setup-tls-cert')).toHaveValue('/tmp/draft-ctm.crt');
    } finally {
      releaseNetwork();
    }
  });

  test('Memda Relay not enrolled refuses to generate any pairing claim', async ({ page }) => {
    test.setTimeout(60000);
    // The relay's card is the plugin row, so the descriptor is registered here with
    // the status an unenrolled machine reports.
    const setupRoutes = await routeSetupBase(page, {
      network: { relay: { configured: false, available: true }, access: [relayAccessRow()] },
    });

    await openCTM(page);
    await page.goto(`${getBaseURL()}/index.html#setup&tab=access`);
    await page.waitForSelector('#setup-section-access');

    await clickAccessMethod(page, 'memda');
    // The plugin row is the relay's card now, and opening it selected the relay method;
    // with the relay not enrolled the pairing surface itself stays refused.
    await expect(relayRow(page)).toHaveJSProperty('open', true);
    await expect(relayRow(page).locator('[data-field="state"]')).toHaveText('not enrolled');
    await openAccessCard(page, 'phones');
    await expect(page.locator('#setup-device-origin')).toHaveValue('');
    await expect(page.locator('#setup-device-origin')).toBeDisabled();
    await expect(page.locator('#setup-device-pair-btn')).toBeDisabled();
    await expect(page.locator('#setup-device-pair-btn')).toHaveText('Relay Not Connected');
    await expect(page.locator('#setup-device-claim')).toBeHidden();
    expect(setupRoutes.remoteClaimRequests()).toBe(0);
    expect(setupRoutes.deviceClaimRequests()).toBe(0);
    expect(setupRoutes.tailscaleAutoRequests()).toBe(0);
  });

  test('Memda Relay connected pairs a phone with a direct claim on the relay origin', async ({ page }) => {
    test.setTimeout(60000);
    const relay = { configured: true, available: true, hostname: 'box-b.relay.example.test', connected: true, cert_not_after: '2027-01-31T00:00:00.000Z', usage: null };
    // The relay's card is the plugin row, so the descriptor is registered here with
    // the status an enrolled, connected relay reports (plugins/relay/src/access.js).
    const setupRoutes = await routeSetupBase(page, {
      remoteConnected: true,
      network: {
        relay,
        access: [relayAccessRow({ state: 'enrolled', host: 'box-b.relay.example.test', cert: '2027-01-31T00:00:00.000Z', usage: null, connected: true })],
      },
    });

    await openCTM(page);
    await page.goto(`${getBaseURL()}/index.html#setup&tab=access`);
    await page.waitForSelector('#setup-section-access');

    await clickAccessMethod(page, 'memda');
    // The plugin row carries the relay's own state; the pairing surface below is what shows the
    // relay is the selected method.
    await expect(relayRow(page)).toHaveJSProperty('open', true);
    await expect(relayRow(page).locator('[data-field="state"]')).toHaveText('enrolled');
    await expect(relayRow(page).locator('[data-field="host"]')).toContainText('box-b.relay.example.test');
    await openAccessCard(page, 'phones');
    await expect(page.locator('#setup-device-pair-btn')).toBeEnabled();
    await expect(page.locator('#setup-device-pair-btn')).toHaveText('Pair with Memda Relay');
    const claimRequest = page.waitForRequest((request) => request.url().includes('/api/auth/device-claims'));
    await page.locator('#setup-device-pair-btn').click();
    const request = await claimRequest;
    expect(JSON.parse(request.postData() || '{}')).toMatchObject({
      label: 'Owner iPhone',
      scopes: ['read', 'respond'],
      origin: 'https://box-b.relay.example.test',
    });
    await expect(page.locator('#setup-device-claim')).toBeVisible();
    expect(setupRoutes.remoteClaimRequests()).toBe(0);
    expect(setupRoutes.deviceClaimRequests()).toBe(1);
    expect(setupRoutes.tailscaleAutoRequests()).toBe(0);
  });

  test('one-click Tailscale setup fills network fields and schedules restart', async ({ page }) => {
    test.setTimeout(60000);
    const setupRoutes = await routeSetupBase(page, { ready: false });
    const dialogs = [];
    page.on('dialog', async (dialog) => {
      dialogs.push(dialog.message());
      if (dialogs.length === 1) await dialog.dismiss();
      else await dialog.accept();
    });

    await openCTM(page);
    await page.goto(`${getBaseURL()}/index.html#setup&tab=access`);
    await page.waitForSelector('#setup-section-access');

    await clickAccessMethod(page, 'tailscale');
    await expect(page.locator('#setup-tailscale-details')).toHaveJSProperty('open', true);
    await expect(page.locator('#setup-tailscale-apply')).toHaveText('Set Up');
    await page.locator('#setup-tailscale-apply').click();
    // The dismissed confirm is the ordered barrier: applyTailscaleSetup() returns without a
    // request as soon as window.confirm() is false, so the count is read after that event, not a delay.
    await expect.poll(() => dialogs.length).toBe(1);
    expect(setupRoutes.tailscaleAutoRequests()).toBe(0);
    expect(dialogs[0]).toContain('restart CTM');

    const autoRequest = page.waitForRequest((request) => request.url().includes('/api/setup/network/tailscale-auto'));
    await page.locator('#setup-tailscale-apply').click();
    const request = await autoRequest;
    expect(JSON.parse(request.postData() || '{}')).toMatchObject({ generate_cert: true, restart: true });

    await openAccessCard(page, 'network');
    await expect(page.locator('#setup-tls-cert')).toHaveValue('/tmp/ctm.crt');
    await expect(page.locator('#setup-tls-key')).toHaveValue('/tmp/ctm.key');
    await expect(page.locator('#setup-allowed-origins')).toHaveValue('https://example-host.tail0000.ts.net:3456');
    await openAccessCard(page, 'phones');
    await expect(page.locator('#setup-device-origin')).toHaveValue('https://example-host.tail0000.ts.net:3456');
    await expect(page.locator('#setup-network-status')).toContainText('Tailscale settings saved');
    await page.evaluate(() => window.SETUP.loadNetworkSettings());
    await expect(page.locator('#setup-tailscale-apply')).toHaveText('Ready');
    await expect(page.locator('#setup-tailscale-apply')).toBeDisabled();
  });

  // ---- render coverage for the option-card layout ----

  const openAccessCardKeys = (page) => page.$$eval(
    '#setup-section-access details.setup-access-card',
    (cards) => cards.filter((card) => card.open).map((card) => card.getAttribute('data-access-card')),
  );

  test('collapsed Access tab fits the viewport with no visible controls', async ({ page }) => {
    test.setTimeout(60000);
    await page.setViewportSize({ width: 1280, height: 900 });
    await routeSetupBase(page);
    await openCTM(page);
    await page.goto(`${getBaseURL()}/index.html#setup&tab=access`);
    await page.waitForSelector('#setup-panel.active');
    await expect(page.locator('#setup-section-access')).toBeVisible();

    const cards = page.locator('#setup-section-access details.setup-access-card');
    // Six core cards (microsoft, tailscale, phones, owner, golive, network) plus the Network
    // proxy card (setup-egress.js, data-access-card="egress", mounted beside the network card — it is
    // a closed option card like the rest, so it adds no visible controls). The relay's card is not
    // core markup any more — it appears only when a plugin registers an `access` row, and the
    // default mock registers none.
    await expect(cards).toHaveCount(7);
    for (let i = 0; i < 7; i += 1) await expect(cards.nth(i)).toHaveJSProperty('open', false);
    expect(await openAccessCardKeys(page)).toEqual([]);

    const metrics = await page.locator('#setup-section-access').evaluate((section) => {
      const controls = Array.from(section.querySelectorAll('button, input, select'));
      // A closed <details> still lays out its content box in Chromium (offsetParent is
      // non-null inside it), so visibility must come from checkVisibility().
      return {
        total: controls.length,
        visible: controls.filter((el) => el.checkVisibility()).length,
        scrollHeight: section.scrollHeight,
      };
    });
    expect(metrics.total, JSON.stringify(metrics)).toBeGreaterThan(0);
    expect(metrics.visible, JSON.stringify(metrics)).toBe(0);
    expect(metrics.scrollHeight, JSON.stringify(metrics)).toBeLessThanOrEqual(900);
  });

  test('opening a method card selects it without closing the others', async ({ page }) => {
    test.setTimeout(60000);
    await routeSetupBase(page);
    await openCTM(page);
    await page.goto(`${getBaseURL()}/index.html#setup&tab=access`);
    await page.waitForSelector('#setup-panel.active');

    await expect(page.locator('#setup-method-microsoft-inuse')).toBeVisible();
    await openAccessCard(page, 'tailscale');
    await expect(page.locator('#setup-method-tailscale-inuse')).toBeVisible();
    await expect(page.locator('#setup-method-microsoft-inuse')).toBeHidden();
    await expect(page.locator('#setup-microsoft-details')).toHaveJSProperty('open', false);
    await expect(page.locator('#setup-tailscale-details')).toHaveJSProperty('open', true);

    await openAccessCard(page, 'microsoft');
    await expect(page.locator('#setup-microsoft-details')).toHaveJSProperty('open', true);
    await expect(page.locator('#setup-tailscale-details')).toHaveJSProperty('open', true);
    expect(await openAccessCardKeys(page)).toEqual(['microsoft', 'tailscale']);
  });

  test('a card summary is keyboard operable', async ({ page }) => {
    test.setTimeout(60000);
    await routeSetupBase(page);
    await openCTM(page);
    await page.goto(`${getBaseURL()}/index.html#setup&tab=access`);
    await page.waitForSelector('#setup-panel.active');

    const phonesCard = page.locator('#setup-device-card');
    await page.locator('#setup-device-card > summary').focus();
    await page.keyboard.press('Enter');
    await expect(phonesCard).toHaveJSProperty('open', true);
    await page.keyboard.press('Space');
    await expect(phonesCard).toHaveJSProperty('open', false);
  });

  test('a card deep link opens only that card, on a fresh page load', async ({ page }) => {
    test.setTimeout(60000);
    await routeSetupBase(page);
    await openCTM(page);

    await page.goto(`${getBaseURL()}/index.html#setup&tab=access&card=phones`);
    await page.reload({ waitUntil: 'domcontentloaded' });
    await page.waitForSelector('#setup-panel.active');
    await expect(page.locator('#setup-device-card')).toHaveJSProperty('open', true);
    expect(await openAccessCardKeys(page)).toEqual(['phones']);

    await page.goto(`${getBaseURL()}/index.html#setup&tab=access&card=bogus`);
    await page.reload({ waitUntil: 'domcontentloaded' });
    await page.waitForSelector('#setup-panel.active');
    expect(await openAccessCardKeys(page)).toEqual([]);
  });

  test('a plugin access card is private by presence', async ({ page }) => {
    test.setTimeout(60000);
    // The relay is a plugin: core draws its card only from the `access` rows the payload carries.
    const network = { access: [] };
    await routeSetupBase(page, { network });
    await openCTM(page);
    await page.goto(`${getBaseURL()}/index.html#setup&tab=access`);
    await page.waitForSelector('#setup-panel.active');

    const relayCard = page.locator('#setup-section-access details[data-access-card="relay"]');
    await expect(relayCard).toHaveCount(0);
    await expect(page.locator('#setup-access-methods')).toBeHidden();

    network.access = [{ pluginId: 'relay', id: 'relay', label: 'Relay', order: 40, status: { state: 'not_enrolled' }, actions: [] }];
    await page.evaluate(() => window.SETUP.loadNetworkSettings());
    await expect(relayCard).toBeVisible();
    await relayCard.locator(':scope > summary').click();
    await expect(relayCard).toHaveJSProperty('open', true);
  });

  test('the card column does not overflow a phone-width viewport', async ({ page }) => {
    test.setTimeout(60000);
    await page.setViewportSize({ width: 390, height: 844 });
    // The relay's card is private by presence (now the plugin's `access` row), so register it
    // and measure all eight cards (six core + the Network proxy card + the relay) rather than the
    // seven the default mock leaves visible.
    await routeSetupBase(page, { network: { access: [relayAccessRow()] } });
    await openCTM(page);
    await page.goto(`${getBaseURL()}/index.html#setup&tab=access`);
    await page.waitForSelector('#setup-panel.active');
    await expect(page.locator('#setup-section-access')).toBeVisible();

    const measure = () => page.locator('#setup-section-access').evaluate((section) => {
      // The app top bar overflows at this width already; only the Access section is in scope.
      const limit = document.documentElement.clientWidth;
      // Two exclusions, both narrow: content inside a closed card paints nothing
      // (checkVisibility(); offsetParent is non-null inside a closed <details> in
      // Chromium), and a long command line is clipped by its own `overflow-x: auto`
      // scrollport — such a box cannot widen the page, it scrolls inside itself.
      const insideScrollport = (el) => {
        for (let node = el.parentElement; node && node !== section; node = node.parentElement) {
          const overflowX = getComputedStyle(node).overflowX;
          if (overflowX === 'auto' || overflowX === 'scroll' || overflowX === 'hidden' || overflowX === 'clip') return true;
        }
        return false;
      };
      const offenders = [];
      section.querySelectorAll('*').forEach((el) => {
        if (!el.checkVisibility() || insideScrollport(el)) return;
        const rect = el.getBoundingClientRect();
        if (rect.width > 0 && rect.right > limit + 1) {
          offenders.push({ tag: el.tagName.toLowerCase(), id: el.id, right: Math.round(rect.right) });
        }
      });
      return {
        limit,
        scrollOverflow: section.scrollWidth - section.clientWidth,
        offenders: offenders.slice(0, 5),
      };
    });

    const collapsed = await measure();
    expect(collapsed.offenders, JSON.stringify(collapsed)).toEqual([]);
    expect(collapsed.scrollOverflow, JSON.stringify(collapsed)).toBeLessThanOrEqual(0);

    // Opening a card must not push the page wider either.
    for (const key of ['microsoft', 'tailscale', 'relay', 'phones', 'owner', 'golive', 'network', 'egress']) {
      await openAccessCard(page, key);
    }
    const expanded = await measure();
    expect(expanded.offenders, JSON.stringify(expanded)).toEqual([]);
    expect(expanded.scrollOverflow, JSON.stringify(expanded)).toBeLessThanOrEqual(0);
  });

  test('repeated network re-renders never move cards or the pairing pill', async ({ page }) => {
    test.setTimeout(60000);
    await routeSetupBase(page);
    await openCTM(page);
    await page.goto(`${getBaseURL()}/index.html#setup&tab=access`);
    await page.waitForSelector('#setup-panel.active');

    await openAccessCard(page, 'tailscale');
    expect(await openAccessCardKeys(page)).toEqual(['tailscale']);

    await page.evaluate(async () => {
      for (let i = 0; i < 5; i += 1) await window.SETUP.loadNetworkSettings();
    });

    expect(await openAccessCardKeys(page)).toEqual(['tailscale']);
    await expect(page.locator('#setup-method-tailscale-inuse')).toBeVisible();
    await expect(page.locator('#setup-method-microsoft-inuse')).toBeHidden();
  });
});

test('Microsoft owner desktop sign-in keeps an unsafe return local and is keyboard operable', async ({ page }) => {
  await page.route('**/api/auth/owner/status', (route) => route.fulfill({
    status: 200,
    contentType: 'application/json',
    body: JSON.stringify({ configured: true, enabled: true, loginAvailable: true, state: 'bound' }),
  }));
  await page.route('**/api/auth/microsoft/start**', (route) => route.fulfill({
    status: 200,
    contentType: 'text/plain',
    body: 'Sign-in request captured by the UI fixture.',
  }));

  await page.goto(`${getBaseURL()}/owner-login.html?return_to=${encodeURIComponent('https://outside.example/steal')}&error=owner_wrong_account`);
  await expect(page.locator('#owner-login-status')).toContainText('not bound as the CTM owner');
  const signIn = page.locator('#owner-sign-in');
  await expect(signIn).toBeEnabled();
  await page.keyboard.press('Tab');
  await expect(page.locator('.brand')).toBeFocused();
  await page.keyboard.press('Tab');
  await expect(signIn).toBeFocused();

  const startRequest = page.waitForRequest((request) => new URL(request.url()).pathname === '/api/auth/microsoft/start');
  await page.keyboard.press('Enter');
  const request = await startRequest;
  const startUrl = new URL(request.url());
  expect(startUrl.searchParams.get('return_to')).toBe('/');
  expect(startUrl.searchParams.has('returnTo')).toBe(false);
  expect(startUrl.searchParams.get('surface')).toBe('desktop');
});

test('Microsoft owner desktop reports retryable status without redirecting', async ({ page }) => {
  let checks = 0;
  await page.route('**/api/auth/owner/status', async (route) => {
    checks += 1;
    await route.fulfill({
      status: 503,
      contentType: 'application/json',
      body: JSON.stringify({ error: 'owner_auth_unavailable' }),
    });
  });
  await page.goto(`${getBaseURL()}/owner-login.html?code=owner_auth_unavailable`);
  await expect(page.locator('#owner-login-status')).toContainText('temporarily unavailable');
  await expect(page.locator('#owner-sign-in')).toBeDisabled();
  await expect(page.locator('#owner-retry')).toBeVisible();
  await page.locator('#owner-retry').click();
  await expect.poll(() => checks).toBe(2);
  await expect(page).toHaveURL(/owner-login\.html/);
});

test('paired device desktop keeps device recovery separate from owner sign-in', async ({ page, context }, testInfo) => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-device-desktop-'));
  const TEST_ORIGIN = 'http://localhost';
  let server = null;
  let injectedTransient = false;
  let holdSubsequentTickets = false;
  let ticketHeld = false;
  let releaseHeldTicketRequests;
  const heldTicketRequestsReleased = new Promise((resolve) => { releaseHeldTicketRequests = resolve; });
  let ticketRouteInstalled = false;

  try {
    const seedDb = new Database(path.join(dataDir, 'task-manager.db'));
    let claim;
    try {
      claim = mobileAuthStore.createDeviceClaim(seedDb, {
        label: 'Desktop UI regression',
        scopes: ['read'],
        origin: TEST_ORIGIN,
        createdBy: 'ws-auth-ticket-test',
      });
    } finally {
      seedDb.close();
    }

    server = await startServer({
      dataDir,
      env: (port, url) => ({
        CTM_AUTH_TRUST_TEST_REMOTE_HEADER: '1',
        CTM_AUTH_TEST_WEBAUTHN: '1',
        CTM_ALLOWED_ORIGINS: [url, `http://localhost:${port}`, TEST_ORIGIN].join(','),
        CTM_DEPLOYMENT_MODE: 'hosted',
        CTM_EXECUTION_HOST_KIND: 'hosted',
        CTM_HOSTED_PRIMARY: '1',
        CTM_MICROSOFT_TENANT_ID: '',
        CTM_MICROSOFT_CLIENT_ID: '',
        CTM_MICROSOFT_CLIENT_SECRET_FILE: '',
        CTM_CANONICAL_PUBLIC_ORIGIN: '',
        CTM_PUBLIC_ORIGIN: '',
        CTM_DISABLE_UPDATE_CHECKS: '1',
        CTM_DISABLE_MS_TUNNEL_RECOVERY: '1',
        HOME: dataDir,
      }),
    });

    expect(claim?.id).toBeTruthy();
    expect(claim?.secret).toBeTruthy();
    const beginRes = await fetch(`${server.url}/api/auth/claim/begin-passkey`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: TEST_ORIGIN },
      body: JSON.stringify({ claim: claim.id, secret: claim.secret }),
    });
    const beginText = await beginRes.text();
    expect(beginRes.status, 'fixture claim opens the test WebAuthn ceremony').toBe(200);
    const beginPayload = JSON.parse(beginText);
    const finishRes = await fetch(`${server.url}/api/auth/claim/finish`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: TEST_ORIGIN },
      body: JSON.stringify({
        claim: claim.id,
        secret: claim.secret,
        challenge: beginPayload.options.challenge,
        testCredential: {
          id: `cred-device-desktop-${server.port}`,
          counter: 1,
          transports: ['internal'],
        },
      }),
    });
    expect(finishRes.status).toBe(200);
    const finishPayload = await finishRes.json();
    const deviceId = finishPayload.device?.id;
    const cookiePairValue = String(finishRes.headers.get('set-cookie') || '').split(';', 1)[0];
    expect(deviceId).toBeTruthy();
    expect(cookiePairValue).toMatch(/^ctm_token=/);
    const tokenCookie = cookiePairValue.slice('ctm_token='.length);

    const browserOrigin = `http://localhost:${server.port}`;
    await context.addCookies([{
      name: 'ctm_token',
      value: tokenCookie,
      url: `${browserOrigin}/`,
      httpOnly: true,
      sameSite: 'Lax',
      secure: false,
    }]);
    await context.setExtraHTTPHeaders({ 'x-ctm-test-remote': '1' });
    await page.addInitScript(() => {
      const NativeWebSocket = window.WebSocket;
      window.__deviceSocketUrls = [];
      window.WebSocket = new Proxy(NativeWebSocket, {
        construct(target, args, newTarget) {
          window.__deviceSocketUrls.push(String(args[0]));
          return Reflect.construct(target, args, newTarget);
        },
      });
    });

    let ticketRequests = 0;
    const ticketRequestDetails = [];
    await page.route('**/api/auth/ws-ticket', async (route) => {
      const request = route.request();
      if (request.method() !== 'POST') {
        await route.continue();
        return;
      }
      ticketRequests += 1;
      const requestHeaders = request.headers();
      ticketRequestDetails.push({ method: request.method(), csrf: !!requestHeaders['x-ctm-csrf'] });
      if (!injectedTransient && ticketRequests > 1) {
        injectedTransient = true;
        await route.fulfill({
          status: 503,
          contentType: 'application/json',
          body: '{"error":"device_token_lookup_failed"}',
        });
        return;
      }
      if (holdSubsequentTickets && injectedTransient) {
        ticketHeld = true;
        await heldTicketRequestsReleased;
      }
      await route.continue();
    });
    ticketRouteInstalled = true;

    const pageErrors = [];
    page.on('pageerror', (error) => pageErrors.push(error.message));
    await page.goto(`${browserOrigin}/`, { waitUntil: 'domcontentloaded' });
    await expect.poll(() => page.evaluate(() => Boolean(window.DesktopOwnerAccess
      && window.DesktopOwnerAccess.getPrincipalKind() === 'device'
      && window.DesktopOwnerAccess.isOwnerActive() === false
      && typeof state !== 'undefined' && state.ws
      && state.ws.readyState === WebSocket.OPEN
      && state.ws._ctmHelloReceived === true
      && _sessionTransport?.snapshot?.().state === 'READY'))).toBe(true);
    await page.evaluate(() => state._sessionsListDone);

    const initialIdentity = await page.evaluate(async () => {
      const response = await fetch('/api/auth/me');
      return { status: response.status, payload: await response.json() };
    });
    expect(initialIdentity.status).toBe(200);
    expect(initialIdentity.payload.auth.isLoopback).toBe(false);
    expect(initialIdentity.payload.auth.source).toBe('device-token');
    expect(await page.evaluate(() => window.DesktopOwnerAccess.getPrincipalKind())).toBe('device');
    expect(await page.evaluate(() => window.DesktopOwnerAccess.isOwnerActive())).toBe(false);
    await expect(page.locator('#desktop-owner-account')).toBeHidden();
    // The ticket POST is minted by DesktopOwnerAccess.mintTicket() through its captured raw fetch.
    // The fixture's intercepted transport counter is direct evidence of that request.
    const initialWire = await page.evaluate(() => ({ urls: window.__deviceSocketUrls.slice() }));
    expect(initialWire.urls.length).toBeGreaterThanOrEqual(1);
    // The capability rides the upgrade URL (`?caps=sessions-delta`,
    // public/js/desktop-auth-bootstrap.js openWebSocket), so the anchored "bare root URL" regex is
    // replaced by a parse: pathname `/`, no `token` search param, and only `caps` besides.
    expect(initialWire.urls.every((url) => {
      const parsed = new URL(url);
      return parsed.pathname === '/'
        && !parsed.searchParams.has('token')
        && Array.from(parsed.searchParams.keys()).every((key) => key === 'caps');
    }), 'device WebSocket uses the root URL without a token').toBe(true);
    expect(ticketRequests).toBeGreaterThanOrEqual(1);
    expect(ticketRequestDetails.every((item) => item.method === 'POST' && item.csrf === false), 'device ticket requests use POST without owner CSRF').toBe(true);

    const deniedAction = await page.evaluate(async () => {
      const response = await fetch('/api/sessions/not-present/input', {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ text: 'must not be sent' }),
      });
      return { status: response.status, payload: await response.json() };
    });
    expect(deniedAction.status).toBe(403);
    expect(deniedAction.payload.error || deniedAction.payload.code).toBe('insufficient_scope');
    expect(await page.evaluate(() => window.DesktopOwnerAccess.isMutationBlocked())).toBe(false);
    expect(await page.evaluate(async () => (await fetch('/api/auth/me')).status)).toBe(200);

    holdSubsequentTickets = true;
    await page.evaluate(() => { window.__socketBeforeDeviceRetry = state.ws; });
    await page.evaluate(() => state.ws.close(4000, 'device retry regression'));
    await expect.poll(() => injectedTransient).toBe(true);
    const authBanner = page.locator('#desktop-owner-auth-required');
    await expect(authBanner).toHaveCSS('display', 'flex');
    await expect(page.locator('#desktop-owner-auth-message')).toHaveText('CTM could not verify this device yet. Your drafts are kept; retrying the connection.');
    const retryLink = page.locator('#desktop-owner-auth-link');
    await expect(retryLink).toHaveText('Retry connection');
    await expect(retryLink).toHaveAttribute('href', '#');
    await page.screenshot({ path: testInfo.outputPath('paired-device-transient.png'), fullPage: true });

    await retryLink.click();
    await expect.poll(() => ticketHeld).toBe(true);
    holdSubsequentTickets = false;
    releaseHeldTicketRequests();
    await expect.poll(() => page.evaluate(() => Boolean(state.ws
      && state.ws.readyState === WebSocket.OPEN
      && state.ws._ctmHelloReceived === true
      && _sessionTransport?.snapshot?.().state === 'READY'
      && window.DesktopOwnerAccess.isMutationBlocked() === false
      && document.querySelector('#desktop-owner-auth-required')?.style.display === 'none'))).toBe(true);
    await page.evaluate(() => state._sessionsListDone);
    expect(ticketRequests).toBeGreaterThanOrEqual(3);
    expect(await page.evaluate(() => window.DesktopOwnerAccess.getPrincipalKind())).toBe('device');
    expect(await page.evaluate(() => window.__socketBeforeDeviceRetry !== state.ws)).toBe(true);
    expect(ticketRequestDetails.every((item) => item.method === 'POST' && item.csrf === false), 'all device ticket requests omit owner CSRF').toBe(true);

    const revokeRes = await fetch(`${server.url}/api/auth/devices/${encodeURIComponent(deviceId)}`, {
      method: 'DELETE', headers: { origin: TEST_ORIGIN },
    });
    expect(revokeRes.status).toBe(200);
    const revokedIdentity = await page.evaluate(async () => {
      const response = await fetch('/api/auth/me');
      return { status: response.status, payload: await response.json() };
    });
    expect(revokedIdentity.status).toBe(401);
    await expect.poll(() => page.evaluate(() => Boolean(window.DesktopOwnerAccess.isMutationBlocked() === true
      && document.querySelector('#desktop-owner-auth-required')?.style.display === 'flex'
      && document.querySelector('#desktop-owner-auth-message')?.textContent === 'Device access expired or was revoked. Open phone access to pair again; your drafts are kept.'
      && document.querySelector('#desktop-owner-auth-link')?.textContent === 'Repair device access'
      && document.querySelector('#desktop-owner-auth-link')?.getAttribute('href') === '/m/'))).toBe(true);
    await expect.poll(() => page.evaluate(() => Boolean(state.ws?.readyState === WebSocket.CLOSED
      && window.DesktopOwnerAccess.getPrincipalKind() === 'device'
      && window.DesktopOwnerAccess.isMutationBlocked() === true))).toBe(true);
    await expect(page.locator('#reconnect-overlay')).toBeHidden();
    // The transport state settles asynchronously after the ws CLOSED and the auth banner (a one-shot read
    // raced it and saw 'READY'): poll the same condition the assertion below states.
    await expect.poll(() => page.evaluate(() => _sessionTransport?.snapshot?.().state)).not.toBe('READY');
    const terminalTransport = await page.evaluate(() => ({
      state: _sessionTransport?.snapshot?.().state,
      presentation: document.querySelector('#reconnect-overlay')?.dataset.reconnectPresentation,
      label: document.querySelector('#reconnect-msg')?.textContent,
    }));
    expect(terminalTransport.state).not.toBe('READY');
    expect(terminalTransport.presentation).toBe('auth-required');
    expect(terminalTransport.label).toBe('');
    const terminalBlockedTicketCount = ticketRequests;
    const postTerminal = await page.evaluate(async () => ({
      reconnect: await window.DesktopOwnerAccess.prepareReconnect(),
    }));
    expect(postTerminal.reconnect).toEqual({ retry: false, mode: 'device' });
    expect(ticketRequests).toBe(terminalBlockedTicketCount);
    await page.screenshot({ path: testInfo.outputPath('paired-device-terminal.png'), fullPage: true });
    await page.locator('#desktop-owner-auth-link').click();
    await expect(page).toHaveURL(/\/m\/$/);
    expect(pageErrors).toEqual([]);
  } finally {
    releaseHeldTicketRequests();
    try {
      if (ticketRouteInstalled) await page.unrouteAll({ behavior: 'wait' });
    } finally {
      try {
        if (server) await server.stop();
      } finally {
        fs.rmSync(dataDir, { recursive: true, force: true });
      }
    }
  }
});

test('consolidation: root private bootstrap stays paused when owner identity is denied', async ({ page }) => {
  await routeSetupBase(page, {});
  await page.addInitScript(() => {
    const original = {
      getItem: Storage.prototype.getItem,
      setItem: Storage.prototype.setItem,
      removeItem: Storage.prototype.removeItem,
    };
    const privateKey = (key) => /^(ctm\.promptOutbox\.|ctm_recent_sessions_last_good_v1$|ctm_pinned_sessions$|ctm:terminal-attachment-draft:)/u.test(String(key));
    Object.defineProperty(window, '__rootPrivateStorageOps', { value: [], configurable: false });
    for (const [method, operation] of Object.entries(original)) {
      Storage.prototype[method] = function trackedPrivateStorage(key, ...args) {
        if (privateKey(key)) window.__rootPrivateStorageOps.push({ method, key: String(key) });
        return operation.call(this, key, ...args);
      };
    }
    const seed = {
      'ctm_recent_sessions_last_good_v1': '[{"id":"legacy-recent-secret"}]',
      'ctm.promptOutbox.legacy-session': '[{"clientMessageId":"legacy-outbox-secret","text":"private"}]',
      'ctm_pinned_sessions': '["legacy-pinned-secret"]',
      'ctm:terminal-attachment-draft:legacy-instance:legacy-session': '{"secret":"legacy-terminal-draft"}',
      [`ctm.private.v1.${'f'.repeat(64)}.recent_sessions_last_good_v1`]: 'foreign-recent-bytes',
      [`ctm.private.v1.${'f'.repeat(64)}.promptOutbox.foreign-session`]: 'foreign-outbox-bytes',
    };
    for (const [key, value] of Object.entries(seed)) original.setItem.call(localStorage, key, value);
  });
  await page.route('**/api/auth/owner/status', (route) => route.fulfill({
    status: 200,
    contentType: 'application/json',
    body: JSON.stringify({ configured: true, enabled: true, loginAvailable: true, state: 'bound' }),
  }));
  await page.route('**/api/auth/me', (route) => route.fulfill({
    status: 401,
    contentType: 'application/json',
    body: JSON.stringify({ auth: { authenticated: false, source: 'microsoft-owner-session' }, code: 'owner_session_expired', message: 'root-private-provider-error-sentinel' }),
  }));

  await page.goto(`${getBaseURL()}/index.html`);
  await expect.poll(() => page.evaluate(() => window.DesktopOwnerAccess?.isMutationBlocked?.() === true)).toBe(true);
  expect(await page.evaluate(() => ({
    bootReady: window.__ctmBootReady === true,
    privateStorageOps: window.__rootPrivateStorageOps,
    socketPresent: Boolean(state.ws),
    privateSentinelVisible: document.body.textContent.includes('root-private-provider-error-sentinel'),
    foreignRecent: localStorage.getItem(`ctm.private.v1.${'f'.repeat(64)}.recent_sessions_last_good_v1`),
    foreignOutbox: localStorage.getItem(`ctm.private.v1.${'f'.repeat(64)}.promptOutbox.foreign-session`),
  }))).toEqual({
    bootReady: false,
    privateStorageOps: [],
    socketPresent: false,
    privateSentinelVisible: false,
    foreignRecent: 'foreign-recent-bytes',
    foreignOutbox: 'foreign-outbox-bytes',
  });
});

test('consolidation: root draft lifetime keeps retired owner work away from a same-id replacement', async ({ page }) => {
  await routeSetupBase(page, {});
  await page.route('**/api/auth/owner/status', route => route.fulfill({ status: 200, contentType: 'application/json',
    body: JSON.stringify({ configured: true, enabled: true, loginAvailable: true, state: 'bound' }) }));
  await page.route('**/api/auth/me', route => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ auth: {
    authenticated: true, source: 'microsoft-owner-session', isLoopback: false,
    principal: { kind: 'owner' }, ownerSessionId: 'root-draft-browser-owner', ownerGeneration: 41,
    ownerExpiresAt: 1900000000000, ownerIdleExpiresAt: 1899999900000,
  } }) }));
  await page.route('**/api/auth/owner/session', route => route.fulfill({ status: 200, contentType: 'application/json',
    body: JSON.stringify({ csrfToken: 'root-draft-browser-csrf', sessionId: 'root-draft-browser-owner', expiresAt: 1900000000000, idleExpiresAt: 1899999900000 }) }));
  await page.route('**/api/auth/ws-ticket', route => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ticket: 'root-draft-browser-ticket' }) }));
  await page.route('**/api/auth/owner/activity', route => route.fulfill({ status: 204, body: '' }));
  await page.route('**/api/instance/manifest', route => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({
    ok: true, cloneDetected: false, instanceId: 'root-draft-browser-instance', identity: { instanceId: 'root-draft-browser-instance' },
  }) }));
  // The private scope reads auth + manifest in ONE atomic request.
  await page.route('**/api/auth/identity', route => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ok: true, auth: {
    authenticated: true, source: 'microsoft-owner-session', isLoopback: false,
    principal: { kind: 'owner' }, ownerSessionId: 'root-draft-browser-owner', ownerGeneration: 41,
    ownerExpiresAt: 1900000000000, ownerIdleExpiresAt: 1899999900000,
  }, manifest: {
    ok: true, cloneDetected: false, instanceId: 'root-draft-browser-instance', identity: { instanceId: 'root-draft-browser-instance' },
  } }) }));
  await page.route('**/api/diagnostics/client-health/ping', route => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ serverNow: Date.now() }) }));
  await page.route('**/api/diagnostics/client-health', route => route.fulfill({ status: 204, body: '' }));
  await page.routeWebSocket(/.*/, socket => { socket.onMessage(() => {}); });
  await page.addInitScript(() => {
    localStorage.setItem('ctm:terminal-attachment-draft:legacy-instance:same-session', 'legacy-root-draft-bytes');
    localStorage.setItem(`ctm.private.v1.${'f'.repeat(64)}.terminal-attachment-draft.same-session`, 'foreign-root-draft-bytes');
  });
  await page.goto(`${getBaseURL()}/index.html`);
  await expect.poll(() => page.evaluate(() => window.__ctmBootReady === true)).toBe(true);
  const result = await page.evaluate(async () => {
    const runtime = window.CTMRootPrivateStateRuntime.createRootPrivateStateRuntime({
      window, desktopAccess: window.DesktopOwnerAccess, scopeApi: window.CTMPrivateStateScope,
    });
    const sessions = new Map();
    const first = {};
    sessions.set('same-session', first);
    const timerCallbacks = [];
    const lifetime = window.RootDraftLifetime.createRootDraftLifetime({
      access: runtime.createAccessFacade(), sessions,
      setTimeout: callback => { timerCallbacks.push(callback); return 0; }, clearTimeout: () => {},
    });
    await runtime.prepare();
    const contextA = lifetime.createDraft('same-session', first, () => ({ attachments: [] }));
    let aMutations = 0;
    let releaseA;
    const pendingA = lifetime.request(contextA, () => new Promise(resolve => { releaseA = resolve; }));
    lifetime.schedule(contextA, 'recovery', () => { aMutations += 1; }, 1000);
    const second = {};
    sessions.set('same-session', second);
    const contextB = lifetime.createDraft('same-session', second, () => ({ attachments: [] }));
    releaseA({ images: [{ attachmentId: 'A-private-row' }] });
    await pendingA;
    timerCallbacks[0]();
    const bCurrentBeforeRetire = lifetime.current(contextB);
    const bRequest = await lifetime.request(contextB, async () => ({ images: [{ attachmentId: 'B-current-row' }] }));
    if (lifetime.current(contextB)) document.body.dataset.rootDraftCurrentHydration = bRequest.images[0].attachmentId;
    const storage = {
      legacy: localStorage.getItem('ctm:terminal-attachment-draft:legacy-instance:same-session'),
      foreign: localStorage.getItem(`ctm.private.v1.${'f'.repeat(64)}.terminal-attachment-draft.same-session`),
    };
    runtime.invalidate();
    return { aCurrent: lifetime.current(contextA), bCurrentBeforeRetire, aMutations, storage,
      bRendered: document.body.dataset.rootDraftCurrentHydration };
  });
  expect(result).toEqual({
    aCurrent: false, bCurrentBeforeRetire: true, aMutations: 0,
    storage: { legacy: 'legacy-root-draft-bytes', foreign: 'foreign-root-draft-bytes' },
    bRendered: 'B-current-row',
  });
});

test('consolidation: root model owner A cannot overwrite the same-id model chip after B prepares', async ({ page }) => {
  await routeSetupBase(page, {});
  // A retired owner's completion must never reach the app. Every delegate-prefs read in this scenario
  // comes from the picker's OWN repaint pipeline: the read coordinator reloads the Delegate tab once
  // per background read that lands (private-model-lifetime.js:513-527 notifyOnce -> model-picker.js:633
  // reload -> :597 load -> session-model-picker.js:2218 loadRows -> :2220 api GET), so the read COUNT
  // keeps moving with that pipeline and its snapshot is a race against the browser's dispatch order —
  // it is not a property of the retired owner. Observe the boundary the product actually promises
  // instead: the retired lease refuses the response before its body is parsed
  // (private-model-lifetime.js:263 `if (!current(context)) return paused()`), so "publishes nothing"
  // is observable as "the response carrying A's private choice was never parsed by the app".
  await page.addInitScript(() => {
    const raw = window.fetch.bind(window);
    window.__ctmPrefsReads = [];
    window.fetch = (input, init) => {
      const url = String(typeof input === 'string' ? input : (input && input.url) || '');
      const pending = raw(input, init);
      if (!url.includes('/api/models/delegate-prefs') || !url.includes('ctm_session_id=root-model-session')) return pending;
      const record = { parsed: false, body: '', aborted: false };
      window.__ctmPrefsReads.push(record);
      return pending.then(response => {
        const originalJson = response.json.bind(response);
        response.json = (...args) => { record.parsed = true; return originalJson(...args); };
        // The test's own copy of the answer: it proves WHICH owner's body this response carried
        // without disturbing the app's read of it (a clone shares no consumed state with the original).
        response.clone().json().then(payload => { record.body = String((payload && payload.effective && payload.effective.display) || ''); },
          () => { /* expected: the page may be retired with this response still unread */ });
        return response;
      }, error => { record.aborted = true; throw error; });
    };
  });
  let ownerSessionId = 'root-model-owner-A';
  let ownerGeneration = 61;
  await page.route('**/api/auth/owner/status', route => route.fulfill({ status: 200, contentType: 'application/json',
    body: JSON.stringify({ configured: true, enabled: true, loginAvailable: true, state: 'bound' }) }));
  await page.route('**/api/auth/me', route => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ auth: {
    authenticated: true, source: 'microsoft-owner-session', isLoopback: false,
    principal: { kind: 'owner' }, ownerSessionId, ownerGeneration,
    ownerExpiresAt: 1900000000000, ownerIdleExpiresAt: 1899999900000,
  } }) }));
  await page.route('**/api/auth/owner/session', route => route.fulfill({ status: 200, contentType: 'application/json',
    body: JSON.stringify({ csrfToken: 'root-model-csrf', sessionId: ownerSessionId, expiresAt: 1900000000000, idleExpiresAt: 1899999900000 }) }));
  await page.route('**/api/auth/ws-ticket', route => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ticket: 'root-model-ticket' }) }));
  await page.route('**/api/auth/owner/activity', route => route.fulfill({ status: 204, body: '' }));
  await page.route('**/api/instance/manifest', route => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({
    ok: true, cloneDetected: false, instanceId: 'root-model-instance', identity: { instanceId: 'root-model-instance' },
  }) }));
  // The private scope reads auth + manifest in ONE atomic request.
  await page.route('**/api/auth/identity', route => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ok: true, auth: {
    authenticated: true, source: 'microsoft-owner-session', isLoopback: false,
    principal: { kind: 'owner' }, ownerSessionId, ownerGeneration,
    ownerExpiresAt: 1900000000000, ownerIdleExpiresAt: 1899999900000,
  }, manifest: {
    ok: true, cloneDetected: false, instanceId: 'root-model-instance', identity: { instanceId: 'root-model-instance' },
  } }) }));
  await page.route('**/api/recent-sessions**', route => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ sessions: [] }) }));
  await page.route('**/api/diagnostics/client-health/ping', route => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ serverNow: Date.now() }) }));
  await page.route('**/api/diagnostics/client-health', route => route.fulfill({ status: 204, body: '' }));
  await page.routeWebSocket(/.*/, socket => { socket.onMessage(() => {}); });
  let delegateReads = 0;
  let releaseOwnerA;
  let ownerARequestEntered;
  const ownerAEntered = new Promise(resolve => { ownerARequestEntered = resolve; });
  let ownerARequestSettled;
  const ownerASettled = new Promise(resolve => { ownerARequestSettled = resolve; });
  const ownerAGate = new Promise(resolve => { releaseOwnerA = resolve; });
  await page.route('**/api/models/delegate-prefs**', async route => {
    const url = new URL(route.request().url());
    if (url.searchParams.get('ctm_session_id') !== 'root-model-session') return route.fallback();
    delegateReads += 1;
    if (delegateReads === 1) {
      ownerARequestEntered();
      await ownerAGate;
      try {
        await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({
          effective: { lane: 'native', model: 'sonnet', display: 'A private choice', source: 'session' },
          ladder: [{ rung: 'session', value: { lane: 'native', model: 'sonnet', display: 'A private choice' } }],
        }) });
      } catch (_) { /* the original Root lease may already have aborted this physical request */ }
      ownerARequestSettled();
      return;
    }
    await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({
      effective: { lane: 'native', model: 'sonnet', display: 'B private choice', source: 'session' },
      ladder: [{ rung: 'session', value: { lane: 'native', model: 'sonnet', display: 'B private choice' } }],
    }) });
  });
  await page.route('**/api/sessions/root-model-session/lead-model/options**', route => route.fulfill({
    status: 200, contentType: 'application/json', body: JSON.stringify({ ok: true, agent: 'claude', rows: [
      { value: 'sonnet', label: 'Sonnet', kind: 'alias' },
    ] }),
  }));
  await page.route('**/api/models/coding-catalog**', route => route.fulfill({
    status: 200, contentType: 'application/json', body: JSON.stringify({ items: [], providers: [], next_page_token: '', total_size: 0 }),
  }));
  await page.route('**/api/sessions/root-model-session/lead-model/request**', route => route.fulfill({
    status: 200, contentType: 'application/json', body: JSON.stringify({ request: null }),
  }));

  await page.goto(`${getBaseURL()}/index.html`);
  await expect.poll(() => page.evaluate(() => window.__ctmBootReady === true)).toBe(true);
  const sessionId = 'root-model-session';
  await page.evaluate(sid => {
    state.sessions.set(sid, { id: sid, type: 'pty', agentType: 'claude', meta: {
      agentType: 'claude', model_id: 'claude-opus-5',
    } });
    state.activeTab = sid;
    const control = createSessionModelControl(sid);
    document.body.appendChild(control);
    window.__rootModelControl = control;
    window.CtmSessionModelPicker.open(sid, control.children[0], 'delegate');
  }, sessionId);
  await ownerAEntered;

  const hydrated = await page.evaluate(sid => {
    const previous = state.sessions.get(sid);
    state.sessions.set(sid, { ...previous, status: 'running', statusHydratedAt: '2026-10-10T12:00:00Z',
      meta: { ...previous.meta, agentSessionId: 'root-model-agent-A' } });
    return {
      pickerOpen: Boolean(document.querySelector('.ctm-model-picker')),
      stillCurrent: window.CtmSessionModelPicker.chipModel(sid) !== null,
    };
  }, sessionId);
  expect(hydrated).toEqual({ pickerOpen: true, stillCurrent: true });

  ownerSessionId = 'root-model-owner-B';
  ownerGeneration = 62;
  await page.evaluate(() => window.retryRootPrivatePreparation());
  await expect.poll(() => page.evaluate(() => window.__ctmBootReady === true && Boolean(window.CTMRootPrivateAccess?.capture?.()))).toBe(true);
  await page.evaluate(sid => {
    state.sessions.set(sid, { id: sid, type: 'pty', agentType: 'claude', meta: {
      agentType: 'claude', agentSessionId: 'root-model-agent-B', model_id: 'claude-opus-5',
    } });
    state.activeTab = sid;
    const control = createSessionModelControl(sid);
    document.body.appendChild(control);
    window.__rootModelControl = control;
    window.CtmSessionModelPicker.open(sid, control.children[0], 'delegate');
  }, sessionId);
  await expect.poll(() => page.evaluate(() => window.CtmSessionModelPicker.chipModel('root-model-session')?.delegate.label)).toBe('B private choice');
  expect(delegateReads).toBeGreaterThanOrEqual(2);
  releaseOwnerA();
  await ownerASettled;
  await expect.poll(() => page.evaluate(() => {
    const control = window.__rootModelControl;
    window.CtmSessionModelPicker.syncChip('root-model-session', control.children[0]);
    return control.children[0].title;
  })).toContain('B private choice');
  expect(await page.evaluate(() => window.__rootModelControl.children[0].title)).not.toContain('A private choice');
  const prefsReads = await page.evaluate(() => window.__ctmPrefsReads.map(record => ({ parsed: record.parsed, body: record.body })));
  // A's retired answer either never reaches the page (the retirement aborts the request the context
  // still holds — private-model-lifetime.js:96-108) or reaches it and is refused before the body is
  // parsed (private-model-lifetime.js:263). Both are "publishes nothing"; what must never happen is a
  // PARSED response carrying A's private choice, which is what a completion would need in order to
  // publish a value or schedule the follow-up read this test is about.
  expect(prefsReads.filter(record => record.parsed && record.body === 'A private choice'),
    'a retired A completion is never parsed, so it publishes nothing and causes no follow-up read').toEqual([]);
});

test('consolidation: root prompt tail from retired owner A cannot publish into same-id B session', async ({ page }) => {
  await routeSetupBase(page, {});
  await page.addInitScript(() => {
    const rawFetch = window.fetch.bind(window);
    let releaseBody;
    let enterBody;
    let holdNextBody = true;
    window.__armRootPromptBody = () => {
      holdNextBody = true;
      window.__rootPromptBodyEntered = new Promise(resolve => { enterBody = resolve; });
      window.__releaseRootPromptBody = () => releaseBody?.();
    };
    window.__armRootPromptBody();
    window.__rootPromptFetchCalls = [];
    window.__rootPromptHeldSignals = [];
    window.fetch = async (input, init) => {
      window.__rootPromptFetchCalls.push(String(input));
      const response = await rawFetch(input, init);
      const requestUrl = new URL(typeof input === 'string' ? input : input.url, window.location.origin);
      if (requestUrl.pathname === '/api/session/messages' && holdNextBody) {
        holdNextBody = false;
        window.__rootPromptBodyHeld = true;
        window.__rootPromptHeldSignals.push(init?.signal);
        const originalJson = response.json.bind(response);
        response.json = async () => {
          enterBody();
          await new Promise(resolve => { releaseBody = resolve; });
          return originalJson();
        };
      }
      return response;
    };
  });
  let ownerSessionId = 'root-prompt-owner-A';
  let ownerGeneration = 71;
  let holdChangedOwnerCheck = false;
  let releaseChangedOwnerCheck;
  let changedOwnerCheckEntered;
  let resolveChangedOwnerCheckEntered;
  await page.route('**/api/auth/owner/status', route => route.fulfill({ status: 200, contentType: 'application/json',
    body: JSON.stringify({ configured: true, enabled: true, loginAvailable: true, state: 'bound' }) }));
  await page.route('**/api/auth/me', async route => {
    if (holdChangedOwnerCheck) {
      holdChangedOwnerCheck = false;
      resolveChangedOwnerCheckEntered();
      await new Promise(resolve => { releaseChangedOwnerCheck = resolve; });
    }
    await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ auth: {
      authenticated: true, source: 'microsoft-owner-session', isLoopback: false,
      principal: { kind: 'owner' }, ownerSessionId, ownerGeneration,
      ownerExpiresAt: 1900000000000, ownerIdleExpiresAt: 1899999900000,
    } }) });
  });
  await page.route('**/api/auth/owner/session', route => route.fulfill({ status: 200, contentType: 'application/json',
    body: JSON.stringify({ csrfToken: 'root-prompt-csrf', sessionId: ownerSessionId, expiresAt: 1900000000000, idleExpiresAt: 1899999900000 }) }));
  await page.route('**/api/auth/ws-ticket', route => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ticket: 'root-prompt-ticket' }) }));
  await page.route('**/api/auth/owner/activity', route => route.fulfill({ status: 204, body: '' }));
  await page.route('**/api/instance/manifest', route => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({
    ok: true, cloneDetected: false, instanceId: 'root-prompt-instance', identity: { instanceId: 'root-prompt-instance' },
  }) }));
  // The private scope's post-body owner re-check is this ONE atomic read now, so
  // the changed-owner hold has to gate it (not only the legacy /api/auth/me read).
  await page.route('**/api/auth/identity', async route => {
    if (holdChangedOwnerCheck) {
      holdChangedOwnerCheck = false;
      resolveChangedOwnerCheckEntered();
      await new Promise(resolve => { releaseChangedOwnerCheck = resolve; });
    }
    await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ok: true, auth: {
      authenticated: true, source: 'microsoft-owner-session', isLoopback: false,
      principal: { kind: 'owner' }, ownerSessionId, ownerGeneration,
      ownerExpiresAt: 1900000000000, ownerIdleExpiresAt: 1899999900000,
    }, manifest: {
      ok: true, cloneDetected: false, instanceId: 'root-prompt-instance', identity: { instanceId: 'root-prompt-instance' },
    } }) });
  });
  await page.route('**/api/recent-sessions**', route => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ sessions: [] }) }));
  await page.route('**/api/diagnostics/client-health/ping', route => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ serverNow: Date.now() }) }));
  await page.route('**/api/diagnostics/client-health', route => route.fulfill({ status: 204, body: '' }));
  await page.routeWebSocket(/.*/, socket => { socket.onMessage(() => {}); });
  let messageRequests = 0;
  await page.route('**/api/session/messages**', route => {
    messageRequests += 1;
    return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ messages: [
      { role: 'user', text: 'private prompt from owner A' },
    ] }) });
  });

  await page.goto(`${getBaseURL()}/index.html`);
  await expect.poll(() => page.evaluate(() => window.__ctmBootReady === true && Boolean(window.CTMRootPrivateAccess?.capture?.()))).toBe(true);
  const sessionId = 'root-prompt-same-session';
  await page.evaluate(async sid => {
    const session = { _id: sid, id: sid, type: 'pty', agentType: 'codex', meta: { agentType: 'codex', agentSessionId: 'root-prompt-agent-A' },
      promptPreviews: [], promptLines: [], promptNavIdx: -1, container: document.createElement('div'), promptNavCount: 0 };
    state.sessions.set(sid, session);
    window.__rootPromptSessionA = session;
    const lifetime = _getRootPromptHistoryLifetime();
    const context = lifetime.capture(sid, session);
    window.__rootPromptContextDiagnostic = { context: Boolean(context), verified: context ? await lifetime.verify(context) : false };
    window.__rootPromptTailA = _refreshPromptNavFromConversationTail(sid, { context });
    window.__rootPromptTailA.then(result => { window.__rootPromptTailResult = result; }, error => { window.__rootPromptTailError = String(error?.stack || error); });
    window.__rootPromptTailA.catch(error => { window.__rootPromptTailError = String(error?.stack || error); });
    window.__rootPromptTailSetup = { lookup: _promptNavApiLookup(sid, session), tokenType: typeof state.token,
      token: state.token, access: Boolean(window.CTMRootPrivateAccess?.capture?.()), fetchType: typeof window.fetch };
  }, sessionId);
  await expect.poll(() => page.evaluate(() => Boolean(window.__rootPromptBodyHeld || window.__rootPromptTailError))).toBe(true)
    .catch(async error => {
      const diagnostic = await page.evaluate(() => ({ setup: window.__rootPromptTailSetup, context: window.__rootPromptContextDiagnostic,
        fetches: window.__rootPromptFetchCalls, result: window.__rootPromptTailResult, error: window.__rootPromptTailError || '' }));
      throw new Error(`${error.message}; prompt tail diagnostic: ${JSON.stringify(diagnostic)}`);
    });
  const requestSetup = await page.evaluate(() => window.__rootPromptTailSetup);
  expect(requestSetup.lookup).toBeTruthy();
  expect(requestSetup.access).toBe(true);
  await page.evaluate(() => window.__rootPromptBodyEntered);

  ownerSessionId = 'root-prompt-owner-B';
  ownerGeneration = 72;
  changedOwnerCheckEntered = new Promise(resolve => { resolveChangedOwnerCheckEntered = resolve; });
  holdChangedOwnerCheck = true;
  await page.evaluate(() => window.__releaseRootPromptBody());
  await changedOwnerCheckEntered;
  await page.evaluate(sid => {
    const sessionB = { _id: sid, id: sid, type: 'pty', agentType: 'codex',
      meta: { agentType: 'codex', agentSessionId: 'root-prompt-agent-B' }, promptPreviews: [], promptLines: [], promptNavIdx: -1,
      container: document.createElement('div'), promptNavCount: 0 };
    window.__rootPromptUnpreparedSessionB = sessionB;
    state.sessions.set(sid, sessionB);
  }, sessionId);
  releaseChangedOwnerCheck();
  const unsignaledResult = await page.evaluate(async sid => {
    await window.__rootPromptTailA;
    const sessionA = window.__rootPromptSessionA;
    const sessionB = window.__rootPromptUnpreparedSessionB;
    return {
      accessRetired: !window.CTMRootPrivateAccess?.capture?.(),
      aUnchanged: sessionA.promptPreviews.length === 0 && sessionA.promptLines.length === 0,
      bUnchanged: sessionB.promptPreviews.length === 0 && sessionB.promptLines.length === 0,
      hasPrivateA: JSON.stringify({ sessionA, sessionB }).includes('private prompt from owner A'),
    };
  }, sessionId);
  expect(unsignaledResult).toEqual({ accessRetired: true, aUnchanged: true, bUnchanged: true, hasPrivateA: false });
  expect(messageRequests).toBe(1, 'unsignaled auth change after A body does not dispatch another prompt request');

  await page.evaluate(() => window.retryRootPrivatePreparation());
  await expect.poll(() => page.evaluate(() => window.__ctmBootReady === true && Boolean(window.CTMRootPrivateAccess?.capture?.()))).toBe(true);
  await page.evaluate(sid => {
    state.sessions.set(sid, { _id: sid, id: sid, type: 'pty', agentType: 'codex',
      meta: { agentType: 'codex', agentSessionId: 'root-prompt-agent-B' }, promptPreviews: [], promptLines: [], promptNavIdx: -1,
      container: document.createElement('div'), promptNavCount: 0 });
  }, sessionId);
  const result = await page.evaluate(async sid => {
    await window.__rootPromptTailA;
    const current = state.sessions.get(sid);
    return { ownerBCurrent: Boolean(window.CTMRootPrivateAccess?.capture?.()),
      previews: current.promptPreviews, lines: current.promptLines, hasPrivateA: JSON.stringify(current).includes('private prompt from owner A') };
  }, sessionId);
  expect(result).toEqual({ ownerBCurrent: true, previews: [], lines: [], hasPrivateA: false });
  expect(messageRequests).toBe(1, 'retired A tail completion does not dispatch a second B history request');

  await page.evaluate(sid => {
    const session = state.sessions.get(sid);
    window.__rootPromptSessionB = session;
    window.__armRootPromptBody();
    window.__rootPromptTailB = _refreshPromptNavFromConversationTail(sid);
  }, sessionId);
  await page.evaluate(() => window.__rootPromptBodyEntered);
  await page.evaluate(sid => {
    _disposeSessionClientSurface(window.__rootPromptSessionB);
    state.sessions.set(sid, { _id: sid, id: sid, type: 'pty', agentType: 'codex',
      meta: { agentType: 'codex', agentSessionId: 'root-prompt-agent-C' }, promptPreviews: [], promptLines: [], promptNavIdx: -1,
      container: document.createElement('div') });
  }, sessionId);
  const abortedOnSessionRetirement = await page.evaluate(async () => {
    const signal = window.__rootPromptHeldSignals[1];
    const wasAborted = signal?.aborted;
    window.__releaseRootPromptBody();
    await window.__rootPromptTailB;
    return wasAborted || signal?.aborted;
  });
  expect(abortedOnSessionRetirement).toBe(true);
  expect(await page.evaluate(sid => state.sessions.get(sid).promptPreviews, sessionId)).toEqual([]);
  expect(messageRequests).toBe(2);
});

test('consolidation: root queue actions stay with their prepared owner and resident session', async ({ page }) => {
  await routeSetupBase(page, {});
  await page.addInitScript(() => {
    const rawFetch = window.fetch.bind(window);
    let holdNext = false;
    let releaseBody;
    let enterBody;
    window.__armRootQueueBody = () => {
      holdNext = true;
      window.__rootQueueBodyEntered = new Promise(resolve => { enterBody = resolve; });
      window.__releaseRootQueueBody = () => releaseBody?.();
    };
    window.__armRootQueueBody();
    window.fetch = async (input, init) => {
      const response = await rawFetch(input, init);
      const pathname = new URL(typeof input === 'string' ? input : input.url, window.location.origin).pathname;
      if (pathname.startsWith('/api/queues/') && holdNext) {
        holdNext = false;
        const originalJson = response.json.bind(response);
        response.json = async () => {
          enterBody();
          await new Promise(resolve => { releaseBody = resolve; });
          return originalJson();
        };
      }
      return response;
    };
  });
  let ownerSessionId = 'root-queue-owner-A';
  let ownerGeneration = 81;
  await page.route('**/api/auth/owner/status', route => route.fulfill({ status: 200, contentType: 'application/json',
    body: JSON.stringify({ configured: true, enabled: true, loginAvailable: true, state: 'bound' }) }));
  await page.route('**/api/auth/me', route => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ auth: {
    authenticated: true, source: 'microsoft-owner-session', isLoopback: false,
    principal: { kind: 'owner' }, ownerSessionId, ownerGeneration,
    ownerExpiresAt: 1900000000000, ownerIdleExpiresAt: 1899999900000,
  } }) }));
  await page.route('**/api/auth/owner/session', route => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({
    csrfToken: `root-queue-csrf-${ownerSessionId}`, sessionId: ownerSessionId, expiresAt: 1900000000000, idleExpiresAt: 1899999900000,
  }) }));
  await page.route('**/api/auth/ws-ticket', route => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ticket: 'root-queue-ticket' }) }));
  await page.route('**/api/auth/owner/activity', route => route.fulfill({ status: 204, body: '' }));
  await page.route('**/api/instance/manifest', route => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({
    ok: true, cloneDetected: false, instanceId: 'root-queue-instance', identity: { instanceId: 'root-queue-instance' },
  }) }));
  // The private scope reads auth + manifest in ONE atomic request.
  await page.route('**/api/auth/identity', route => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ok: true, auth: {
    authenticated: true, source: 'microsoft-owner-session', isLoopback: false,
    principal: { kind: 'owner' }, ownerSessionId, ownerGeneration,
    ownerExpiresAt: 1900000000000, ownerIdleExpiresAt: 1899999900000,
  }, manifest: {
    ok: true, cloneDetected: false, instanceId: 'root-queue-instance', identity: { instanceId: 'root-queue-instance' },
  } }) }));
  await page.route('**/api/recent-sessions**', route => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ sessions: [] }) }));
  await page.route('**/api/diagnostics/client-health/ping', route => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ serverNow: Date.now() }) }));
  await page.route('**/api/diagnostics/client-health', route => route.fulfill({ status: 204, body: '' }));
  await page.routeWebSocket(/.*/, socket => { socket.onMessage(() => {}); });
  const queueRequests = [];
  await page.route('**/api/queues/**', async route => {
    const request = route.request();
    queueRequests.push({ path: new URL(request.url()).pathname, body: request.postDataJSON(), csrf: request.headers()['x-ctm-csrf'] });
    const responses = [
      { sessionId: 'root-queue-same-session', revision: 2, status: 'paused', mode: 'manual', items: [] },
      { sessionId: 'root-queue-same-session', revision: 30, status: 'paused', mode: 'manual', items: [] },
      { sessionId: 'root-queue-same-session', revision: 19, status: 'done', mode: 'manual', items: [] },
      { sessionId: 'root-queue-same-session', revision: 21, status: 'running', mode: 'manual', items: [] },
      { sessionId: 'root-queue-same-session', revision: 22, status: 'paused', mode: 'auto', items: [] },
    ];
    await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(responses[queueRequests.length - 1]) });
  });

  await page.goto(`${getBaseURL()}/index.html`);
  await expect.poll(() => page.evaluate(() => window.__ctmBootReady === true && Boolean(window.CTMRootPrivateAccess?.capture?.()))).toBe(true);
  const sessionId = 'root-queue-same-session';
  await page.evaluate(sid => {
    state.activeTab = sid;
    state.sessions.set(sid, { _id: sid, id: sid, type: 'pty', agentType: 'codex', meta: { agentType: 'codex' } });
    window.__rootQueueSessionA = state.sessions.get(sid);
    window.__rootQueueDraftSyncs = 0;
    const originalSync = window.syncQpItemsFromQueueState;
    window.syncQpItemsFromQueueState = (...args) => { window.__rootQueueDraftSyncs += 1; return originalSync(...args); };
    onQueueState({ sessionId: sid, revision: 1, status: 'running', mode: 'manual', currentIndex: 0, items: [{ id: 'a', title: 'A queue row', text: 'A private queue row', status: 'pending' }] });
    renderQueueBar(true);
    window.__rootQueueAAction = queueAction('pause');
  }, sessionId);
  await page.evaluate(() => window.__rootQueueBodyEntered);

  ownerSessionId = 'root-queue-owner-B';
  ownerGeneration = 82;
  await page.evaluate(() => window.retryRootPrivatePreparation());
  await expect.poll(() => page.evaluate(() => window.__ctmBootReady === true && Boolean(window.CTMRootPrivateAccess?.capture?.()))).toBe(true);
  const afterRetirement = await page.evaluate(sid => ({
    queueState: queueState && { sessionId: queueState.sessionId, revision: queueState.revision },
    display: document.getElementById('queue-bar').style.display,
  }), sessionId);
  expect(afterRetirement).toEqual({ queueState: null, display: 'none' });

  await page.evaluate(sid => {
    state.sessions.set(sid, { _id: sid, id: sid, type: 'pty', agentType: 'codex', meta: { agentType: 'codex' } });
    window.__rootQueueSessionB = state.sessions.get(sid);
    onQueueState({ sessionId: sid, revision: 20, status: 'running', mode: 'auto', currentIndex: 0, items: [{ id: 'b', title: 'B queue row', text: 'B private queue row', status: 'pending' }] });
    renderQueueBar(true);
    window.__rootQueueDraftSyncsAfterB = window.__rootQueueDraftSyncs;
    window.__rootQueueBadgeAfterB = document.getElementById('queue-badge').textContent;
  }, sessionId);
  await page.evaluate(() => window.__releaseRootQueueBody());
  const aResult = await page.evaluate(async () => ({
    result: await window.__rootQueueAAction,
    queue: { revision: queueState.revision, status: queueState.status, mode: queueState.mode },
    badge: document.getElementById('queue-badge').textContent,
    draftSyncs: window.__rootQueueDraftSyncs,
  }));
  expect(aResult).toEqual({ result: false, queue: { revision: 20, status: 'running', mode: 'auto' },
    badge: await page.evaluate(() => window.__rootQueueBadgeAfterB), draftSyncs: await page.evaluate(() => window.__rootQueueDraftSyncsAfterB) });

  await page.evaluate(() => {
    window.__armRootQueueBody();
    window.__rootQueueReplacementAction = queueAction('skip');
  });
  await page.evaluate(() => window.__rootQueueBodyEntered);
  await page.evaluate(sid => state.sessions.set(sid, { _id: sid, id: sid, type: 'pty', agentType: 'codex', meta: { agentType: 'codex' } }), sessionId);
  await page.evaluate(() => window.__releaseRootQueueBody());
  const replacedSessionResult = await page.evaluate(async () => ({ result: await window.__rootQueueReplacementAction, revision: queueState.revision }));
  expect(replacedSessionResult).toEqual({ result: false, revision: 20 });

  const lowerRevision = await page.evaluate(async () => ({ result: await queueAction('next'), revision: queueState.revision }));
  expect(lowerRevision).toEqual({ result: false, revision: 20 });
  const currentMode = await page.evaluate(async () => ({ result: await toggleQueueMode(), revision: queueState.revision, mode: queueState.mode }));
  expect(currentMode).toEqual({ result: true, revision: 21, mode: 'manual' });

  await page.evaluate(() => {
    window.__armRootQueueBody();
    window.__rootQueueModeActionB = toggleQueueMode();
  });
  await page.evaluate(() => window.__rootQueueBodyEntered);
  ownerSessionId = 'root-queue-owner-C';
  ownerGeneration = 83;
  await page.evaluate(() => window.retryRootPrivatePreparation());
  await expect.poll(() => page.evaluate(() => window.__ctmBootReady === true && Boolean(window.CTMRootPrivateAccess?.capture?.()))).toBe(true);
  await page.evaluate(sid => {
    state.sessions.set(sid, { _id: sid, id: sid, type: 'pty', agentType: 'codex', meta: { agentType: 'codex' } });
    onQueueState({ sessionId: sid, revision: 40, status: 'running', mode: 'auto', currentIndex: 0, items: [{ id: 'c', title: 'C queue row', text: 'C private queue row', status: 'pending' }] });
    renderQueueBar(true);
    window.__rootQueueDraftSyncsAfterC = window.__rootQueueDraftSyncs;
    window.__rootQueueBadgeAfterC = document.getElementById('queue-badge').textContent;
  }, sessionId);
  await page.evaluate(() => window.__releaseRootQueueBody());
  const modeBResult = await page.evaluate(async () => ({
    result: await window.__rootQueueModeActionB,
    queue: { revision: queueState.revision, status: queueState.status, mode: queueState.mode },
    badge: document.getElementById('queue-badge').textContent,
    draftSyncs: window.__rootQueueDraftSyncs,
  }));
  expect(modeBResult).toEqual({ result: false, queue: { revision: 40, status: 'running', mode: 'auto' },
    badge: await page.evaluate(() => window.__rootQueueBadgeAfterC), draftSyncs: await page.evaluate(() => window.__rootQueueDraftSyncsAfterC) });
  expect(queueRequests).toEqual([
    { path: '/api/queues/root-queue-same-session/pause', body: null, csrf: 'root-queue-csrf-root-queue-owner-A' },
    { path: '/api/queues/root-queue-same-session/skip', body: null, csrf: 'root-queue-csrf-root-queue-owner-B' },
    { path: '/api/queues/root-queue-same-session/next', body: null, csrf: 'root-queue-csrf-root-queue-owner-B' },
    { path: '/api/queues/root-queue-same-session/mode', body: { mode: 'manual' }, csrf: 'root-queue-csrf-root-queue-owner-B' },
    { path: '/api/queues/root-queue-same-session/mode', body: { mode: 'auto' }, csrf: 'root-queue-csrf-root-queue-owner-B' },
  ]);
});

test('consolidation: root private preparation rejects a lease whose owner changes while hashing', async ({ page }) => {
  await routeSetupBase(page, {});
  await page.addInitScript(() => {
    const originalDigest = crypto.subtle.digest.bind(crypto.subtle);
    Object.defineProperty(window, '__rootPrivateStorageOps', { value: [], configurable: false });
    const tracked = (key) => String(key).startsWith('ctm.private.v1.')
      || /^(ctm\.promptOutbox\.|ctm_recent_sessions_last_good_v1$|ctm_pinned_sessions$)/u.test(String(key));
    for (const [method, original] of Object.entries({
      getItem: Storage.prototype.getItem,
      setItem: Storage.prototype.setItem,
      removeItem: Storage.prototype.removeItem,
    })) {
      Storage.prototype[method] = function trackPrivateRootKeys(key, ...args) {
        if (tracked(key)) window.__rootPrivateStorageOps.push({ method, key: String(key) });
        return original.call(this, key, ...args);
      };
    }
    let holdNextDigest = true;
    Object.defineProperty(crypto.subtle, 'digest', {
      configurable: true,
      value(algorithm, data) {
        if (!holdNextDigest) return originalDigest(algorithm, data);
        holdNextDigest = false;
        window.__rootPrivateDigestEntered = true;
        return new Promise((resolve, reject) => {
          window.__releaseRootPrivateDigest = () => originalDigest(algorithm, data).then(resolve, reject);
        });
      },
    });
  });
  let ownerSessionId = 'fixture-owner-a';
  await page.route('**/api/auth/owner/status', (route) => route.fulfill({
    status: 200,
    contentType: 'application/json',
    body: JSON.stringify({ configured: true, enabled: true, loginAvailable: true, state: 'bound' }),
  }));
  await page.route('**/api/auth/me', (route) => route.fulfill({
    status: 200,
    contentType: 'application/json',
    body: JSON.stringify({ auth: {
      authenticated: true, source: 'microsoft-owner-session', isLoopback: false,
      principal: { kind: 'owner' }, ownerSessionId, ownerGeneration: 7,
      ownerExpiresAt: 1900000000000, ownerIdleExpiresAt: 1899999900000,
    } }),
  }));
  await page.route('**/api/auth/owner/session', (route) => route.fulfill({
    status: 200,
    contentType: 'application/json',
    body: JSON.stringify({ csrfToken: 'fixture-csrf', sessionId: ownerSessionId, expiresAt: 1900000000000, idleExpiresAt: 1899999900000 }),
  }));
  await page.route('**/api/auth/ws-ticket', (route) => route.fulfill({
    status: 200, contentType: 'application/json', body: JSON.stringify({ ticket: 'fixture-ws-ticket' }),
  }));
  await page.route('**/api/auth/owner/activity', (route) => route.fulfill({ status: 204, body: '' }));
  await page.route('**/api/instance/manifest', (route) => route.fulfill({
    status: 200,
    contentType: 'application/json',
    body: JSON.stringify({ ok: true, cloneDetected: false, instanceId: 'fixture-instance', identity: { instanceId: 'fixture-instance' } }),
  }));
  // The private scope reads auth + manifest in ONE atomic request.
  await page.route('**/api/auth/identity', (route) => route.fulfill({
    status: 200,
    contentType: 'application/json',
    body: JSON.stringify({ ok: true, auth: {
      authenticated: true, source: 'microsoft-owner-session', isLoopback: false,
      principal: { kind: 'owner' }, ownerSessionId, ownerGeneration: 7,
      ownerExpiresAt: 1900000000000, ownerIdleExpiresAt: 1899999900000,
    }, manifest: { ok: true, cloneDetected: false, instanceId: 'fixture-instance', identity: { instanceId: 'fixture-instance' } } }),
  }));
  await page.route('**/api/recent-sessions**', (route) => route.fulfill({
    status: 200, contentType: 'application/json', body: JSON.stringify({ sessions: [] }),
  }));
  await page.route('**/api/diagnostics/client-health/ping', (route) => route.fulfill({
    status: 200, contentType: 'application/json', body: JSON.stringify({ serverNow: Date.now() }),
  }));
  await page.route('**/api/diagnostics/client-health', (route) => route.fulfill({ status: 204, body: '' }));
  await page.routeWebSocket(/.*/, (socket) => { socket.onMessage(() => {}); });

  await page.goto(`${getBaseURL()}/index.html`);
  await expect.poll(() => page.evaluate(() => window.__rootPrivateDigestEntered === true)).toBe(true);
  ownerSessionId = 'fixture-owner-b';
  await page.evaluate(() => window.__releaseRootPrivateDigest());
  await expect.poll(() => page.evaluate(() => Boolean(
    document.querySelector('#desktop-owner-auth-link')?.textContent === 'Retry private access'
    && window.__ctmBootReady !== true
  ))).toBe(true);
  expect(await page.evaluate(() => ({
    bootReady: window.__ctmBootReady === true,
    privateStorageOps: window.__rootPrivateStorageOps,
  }))).toEqual({ bootReady: false, privateStorageOps: [] });

  await page.locator('#desktop-owner-auth-link').click();
  await expect.poll(() => page.evaluate(() => window.__ctmBootReady === true)).toBe(true);
  expect(await page.evaluate(() => Boolean(window.CTMPromptOutbox && window.CTMPromptSubmission))).toBe(true);
});

test('owner account label renders as text and logout returns to local sign-in', async ({ page }) => {
  // UI-only API fixtures; this scenario does not assert or simulate cryptographic authentication.
  const ownerLabel = 'Owner <img src=x onerror=alert(1)>';
  let ownerSessionId = 'fixture-session-a';
  const socketMessages = [];
  await routeSetupBase(page, {});
  const apiOrder = [];
  const ownerConsoleErrors = [];
  const pageErrors = [];
  let logoutAttempts = 0;
  let apiCountWhenSocketOpened = null;
  page.on('request', (request) => {
    const path = new URL(request.url()).pathname;
    if (['/api/auth/owner/status', '/api/auth/me', '/api/auth/owner/session', '/api/auth/ws-ticket', '/api/settings',
      '/api/diagnostics/client-health/ping', '/api/diagnostics/client-health'].includes(path)) apiOrder.push(path);
  });
  page.on('console', (message) => {
    if (message.type() === 'error' && /owner|auth|desktop-auth|client-health/iu.test(message.text())) ownerConsoleErrors.push(message.text());
  });
  page.on('pageerror', (error) => pageErrors.push(error.message));
  await page.routeWebSocket(/.*/, (socket) => {
    apiCountWhenSocketOpened = apiOrder.length;
    socket.onMessage((data) => socketMessages.push(String(data)));
  });
  await page.route('**/api/auth/owner/status', (route) => route.fulfill({
    status: 200,
    contentType: 'application/json',
    body: JSON.stringify({ configured: true, enabled: true, loginAvailable: true, state: 'bound' }),
  }));
  await page.route('**/api/auth/me', (route) => route.fulfill({
    status: 200,
    contentType: 'application/json',
    body: JSON.stringify({ auth: {
      authenticated: true,
      source: 'microsoft-owner-session',
      isLoopback: false,
      principal: { kind: 'owner' },
      ownerSessionId,
      ownerGeneration: 7,
      ownerExpiresAt: 1900000000000,
      ownerIdleExpiresAt: 1899999900000,
    } }),
  }));
  await page.route('**/api/instance/manifest', (route) => route.fulfill({
    status: 200,
    contentType: 'application/json',
    body: JSON.stringify({ ok: true, cloneDetected: false, instanceId: 'fixture-instance', identity: { instanceId: 'fixture-instance' } }),
  }));
  // The private scope reads auth + manifest in ONE atomic request.
  await page.route('**/api/auth/identity', (route) => route.fulfill({
    status: 200,
    contentType: 'application/json',
    body: JSON.stringify({ ok: true, auth: {
      authenticated: true, source: 'microsoft-owner-session', isLoopback: false,
      principal: { kind: 'owner' }, ownerSessionId, ownerGeneration: 7,
      ownerExpiresAt: 1900000000000, ownerIdleExpiresAt: 1899999900000,
    }, manifest: { ok: true, cloneDetected: false, instanceId: 'fixture-instance', identity: { instanceId: 'fixture-instance' } } }),
  }));
  await page.route('**/api/auth/owner/session', (route) => route.fulfill({
    status: 200,
    contentType: 'application/json',
    body: JSON.stringify({ csrfToken: 'fixture-csrf', sessionId: ownerSessionId, expiresAt: '2030-01-01T00:00:00Z', displayLabel: ownerLabel }),
  }));
  await page.route('**/api/auth/ws-ticket', (route) => route.fulfill({
    status: 200,
    contentType: 'application/json',
    body: JSON.stringify({ ticket: 'fixture-ws-ticket' }),
  }));
  await page.route('**/api/auth/owner/activity', (route) => route.fulfill({ status: 204, body: '' }));
  await page.route('**/api/diagnostics/client-health/ping', (route) => route.fulfill({
    status: 200, contentType: 'application/json', body: JSON.stringify({ serverNow: Date.now() }),
  }));
  await page.route('**/api/diagnostics/client-health', async (route) => {
    await route.fulfill({ status: 204, body: '' });
  });
  await page.route('**/api/auth/microsoft/logout', async (route) => {
    logoutAttempts += 1;
    await route.fulfill({ status: logoutAttempts === 1 ? 503 : 204, body: '' });
  });

  await page.goto(`${getBaseURL()}/index.html`);
  await expect.poll(() => apiOrder.includes('/api/settings')).toBe(true);
  const startupOrder = ['/api/auth/owner/status', '/api/auth/me', '/api/auth/owner/session', '/api/auth/ws-ticket', '/api/settings']
    .map((path) => apiOrder.indexOf(path));
  expect(startupOrder.every((index) => index >= 0)).toBe(true);
  expect(startupOrder).toEqual([...startupOrder].sort((a, b) => a - b));
  expect(apiCountWhenSocketOpened).toBeGreaterThan(apiOrder.indexOf('/api/auth/ws-ticket'));
  await expect.poll(() => apiOrder.includes('/api/diagnostics/client-health/ping')).toBe(true);
  expect(apiOrder.indexOf('/api/diagnostics/client-health/ping')).toBeGreaterThan(apiOrder.indexOf('/api/auth/ws-ticket'));
  const account = page.locator('#desktop-owner-account');
  await expect(account).toBeVisible();
  await expect(account).toContainText(ownerLabel);
  await expect(account.locator('img')).toHaveCount(0);
  expect(await page.evaluate(() => ({
    rawFetchAvailable: typeof window.DesktopOwnerAccess.getRawFetch() === 'function',
    rawFetchIsUnwrapped: window.DesktopOwnerAccess.getRawFetch() !== window.fetch,
    bootReady: window.__ctmBootReady === true,
  }))).toEqual({ rawFetchAvailable: true, rawFetchIsUnwrapped: true, bootReady: true });
  await page.route('**/api/recent-sessions?*', route => route.fulfill({
    status: 503, contentType: 'application/json', body: JSON.stringify({ error: 'catalog unavailable' }),
  }));
  const seededOwnerBytes = await page.evaluate(() => {
    const lease = _rootPrivateRuntime.capture();
    const recent = { sessionId: 'root-private-positive-recent', displayTitle: 'Scoped restored recent', project: '/tmp/scoped', projectEntry: '/tmp/scoped' };
    if (!_rootPrivateRuntime.writeRecentSessionsLastGood(lease, 'ctm_recent_sessions_last_good_v1', [recent])) {
      throw new Error('current root lease did not persist scoped recent cache');
    }
    const row = window.CTMPromptOutbox.append('root-private-positive-outbox', 'scoped outbox restoration sentinel', [], {
      clientMessageId: 'root-private-positive-outbox-cid',
    });
    if (!row) throw new Error('current root outbox did not persist scoped row');
    const storageKey = _rootPrivateRuntime.key('ctm_recent_sessions_last_good_v1', lease);
    return { row, storageKey, recentBytes: localStorage.getItem(storageKey) };
  });
  expect(seededOwnerBytes.storageKey).toContain('ctm.private.v1.');
  await page.evaluate(async () => {
    allRecentSessions = [];
    await window.retryRootPrivatePreparation();
    await loadRecentSessions();
  });
  await expect(page.locator('#recent-session-list')).toContainText('Scoped restored recent');
  expect(await page.evaluate(() => window.CTMPromptOutbox.list('root-private-positive-outbox')[0])).toMatchObject({
    clientMessageId: 'root-private-positive-outbox-cid', text: 'scoped outbox restoration sentinel', state: 'pending',
  });
  expect(await page.evaluate(key => localStorage.getItem(key), seededOwnerBytes.storageKey)).toBe(seededOwnerBytes.recentBytes);
  const healthPostRequest = page.waitForRequest((request) => new URL(request.url()).pathname === '/api/diagnostics/client-health'
    && request.method() === 'POST');
  expect(await page.evaluate(() => window.__ctmClientHealth.flushFinalEnvelope())).toBe(true);
  const healthRequest = await healthPostRequest;
  expect(healthRequest.url()).not.toContain('token=');
  expect(new URL(healthRequest.url()).searchParams.has('token')).toBe(false);
  expect(healthRequest.headers()['x-ctm-csrf']).toBe('fixture-csrf');
  expect(healthRequest.postData() || '').not.toContain('fixture-csrf');

  const ownerABytes = await page.evaluate(() => {
    const sessionId = 'root-private-retired-session';
    const row = window.CTMPromptOutbox.append(sessionId, 'root-private-retirement-sentinel', [], {
      clientMessageId: 'root-private-retirement-cid',
    });
    if (!row) throw new Error('current owner outbox did not persist the seed row');
    const container = document.createElement('div');
    container.className = 'term-container';
    container.dataset.sessionId = sessionId;
    document.getElementById('terminal-area').appendChild(container);
    const split = document.createElement('div');
    split.className = 'split-container';
    document.getElementById('terminal-area').appendChild(split);
    state.sessions.set(sessionId, { id: sessionId, _id: sessionId, meta: { label: 'A private tab label' }, container });
    state.tabOrder = [sessionId, 'review'];
    state.activeTab = 'review';
    state.reviewingSessionId = sessionId;
    state.splitRoot = { type: 'leaf', id: 'pane-a', sessionId };
    state.savedSplitLayout = { type: 'leaf', id: 'pane-saved-a', sessionId };
    state.focusedPaneId = 'pane-saved-a';
    document.getElementById('review-panel').classList.add('active');
    document.getElementById('review-title').textContent = 'A private review title';
    document.getElementById('review-info').textContent = 'A private info';
    document.getElementById('review-actions').textContent = 'A private action';
    const messages = document.getElementById('review-messages');
    messages.dataset.sessionId = sessionId;
    messages.dataset.fetchId = sessionId;
    messages.dataset.reviewState = 'data';
    messages._reviewTurnList = [{ turnId: 'A-private-turn' }];
    messages._reviewCtx = { sessionId };
    messages.textContent = 'A private transcript';
    document.getElementById('review-search-bar').style.display = 'flex';
    document.getElementById('review-search-input').value = 'A private search';
    const originalFetch = window.fetch.bind(window);
    let recentRequests = 0;
    let streamRequests = 0;
    window.fetch = (input, init) => {
      if (String(input).startsWith('/api/recent-sessions?')) {
        recentRequests += 1;
        if (recentRequests === 1) {
          window.__rootRecentBodyHeld = true;
          return Promise.resolve({ ok: true, status: 200,
            json: () => new Promise(resolve => { window.__releaseRootRecentBodyA = resolve; }) });
        }
        return Promise.resolve({ ok: true, status: 200, json: async () => ({ sessions: [
          { sessionId: 'root-private-recent-b', displayTitle: 'B Recent Private Row', project: '/tmp/b', projectEntry: '/tmp/b' },
        ] }) });
      }
      if (String(input) === '/api/stream/status') {
        streamRequests += 1;
        if (streamRequests === 1) {
          window.__rootStreamBodyHeld = true;
          return Promise.resolve({ ok: true, text: () => new Promise(resolve => { window.__releaseRootStreamBodyA = resolve; }) });
        }
        return Promise.resolve({ ok: true, text: async () => JSON.stringify({ sessions: [
          { sessionId, status: 'running', timestamp: 22 },
        ] }) });
      }
      return originalFetch(input, init);
    };
    window.__rootRecentPendingA = loadRecentSessions();
    window.__rootStreamPendingA = refreshStreamStatuses({ force: true, render: false, timeoutMs: 2000 });
    const lease = _rootPrivateRuntime.capture();
    const storageKey = _rootPrivateRuntime.key(`promptOutbox.${sessionId}`, lease);
    return {
      row: window.CTMPromptOutbox.list(sessionId)[0],
      storageKey,
      bytes: localStorage.getItem(storageKey),
    };
  });
  await page.evaluate(() => {
    window.__wakeSendFrames = [];
    const nativeSend = WebSocket.prototype.send;
    WebSocket.prototype.send = function trackWakeSend(data) {
      window.__wakeSendFrames.push(String(data));
      return nativeSend.call(this, data);
    };
    window.__holdRootWakeEpisode = name => {
      const held = { frames: [], timers: [] };
      const nativeRaf = window.requestAnimationFrame;
      const nativeTimeout = window.setTimeout;
      window.requestAnimationFrame = callback => { held.frames.push(callback); return held.frames.length; };
      window.setTimeout = function holdWakeTimeout(callback, delay, ...args) {
        if (delay === 2500) { held.timers.push(callback); return 0; }
        return nativeTimeout.call(window, callback, delay, ...args);
      };
      try { _beginAwayWake(100, `root-private-${name}`); }
      finally {
        window.requestAnimationFrame = nativeRaf;
        window.setTimeout = nativeTimeout;
      }
      window[`__heldRootWake${name}`] = held;
      return { wake: state._wakeState, hasFrame: held.frames.length === 1, hasTimeout: held.timers.length === 1 };
    };
  });
  await expect.poll(() => page.evaluate(() => !state._wakeIdleDrainScheduled
    && (!Array.isArray(state._wakeIdleTasks) || state._wakeIdleTasks.length === 0))).toBe(true);
  const sameLoginWakeIdle = await page.evaluate(async () => {
    const sessionId = 'root-private-retired-session';
    const session = state.sessions.get(sessionId);
    const generation = Number(session._promptAnchorRebuildGeneration || 0) + 1;
    const previews = _promptAnchorPreviews(sessionId, session);
    const scan = {
      cancelled: false, generation, key: _promptAnchorRebuildKey(sessionId, session, previews),
      reason: 'wake-idle-generation-test', previews,
    };
    session._promptAnchorRebuildGeneration = generation;
    session._promptAnchorRebuildState = scan;
    const promptAnchorOwner = _claimPromptAnchorSliceOwner(scan);
    const callbacks = [];
    const frames = [];
    const oldRuns = [];
    const wakeRuns = [];
    const nativeIdle = window.requestIdleCallback;
    const nativeRaf = window.requestAnimationFrame;
    const nativeTimeout = window.setTimeout;
    window.requestIdleCallback = callback => { callbacks.push(callback); return callbacks.length; };
    window.requestAnimationFrame = callback => { frames.push(callback); return frames.length; };
    window.setTimeout = function holdWakeTimeout(callback, delay, ...args) {
      if (delay === 2500) { window.__heldSameLoginWakeTimeout = callback; return 0; }
      return nativeTimeout.call(window, callback, delay, ...args);
    };
    try {
      if (!_enqueuePromptAnchorRebuildSlice(sessionId, session, scan, promptAnchorOwner)) {
        throw new Error('actual prompt-anchor idle producer did not enqueue its current slice');
      }
      const oldDrain = callbacks.shift();
      if (!oldDrain || !state._wakeIdleDrainScheduled) throw new Error('ordinary prompt-anchor work did not schedule its idle drain');
      const generationBeforeWake = state._wakeIdleGeneration;
      _beginAwayWake(100, 'same-login-idle-generation');
      _queueWakeIdleTask(() => wakeRuns.push('paint'));
      const wakeDrain = callbacks.shift();
      const scheduledAfterNewWork = state._wakeIdleDrainScheduled;
      const queuedAfterNewWork = state._wakeIdleTasks.length;
      await oldDrain({ didTimeout: true, timeRemaining: () => 50 });
      const afterOldDrain = {
        scheduled: state._wakeIdleDrainScheduled,
        queued: state._wakeIdleTasks.length,
        oldRuns: oldRuns.slice(),
        promptScanCancelled: scan.cancelled,
      };
      const raf = frames.shift();
      if (!raf) throw new Error('same-login wake did not retain its requested paint callback');
      raf();
      onWakeManifest({
        activeSessionId: state.activeTab, sessions: [], digest: { events: [] },
        sessionListPayload: { sessions: [] },
      });
      const statusStage = state._wakeState?.stage;
      if (wakeDrain) await wakeDrain({ didTimeout: true, timeRemaining: () => 50 });
      return {
        oldDrainScheduled: true,
        generationAdvanced: Number(state._wakeIdleGeneration || 0) > Number(generationBeforeWake || 0),
        newDrainScheduled: scheduledAfterNewWork,
        queuedAfterNewWork,
        afterOldDrain,
        final: {
          stage: state._wakeState?.stage,
          drainScheduled: state._wakeIdleDrainScheduled,
          queued: state._wakeIdleTasks.length,
          wakeActive: window.__ctmAwayWakeActive,
          statusStage,
          wakeRuns,
        },
      };
    } finally {
      window.requestIdleCallback = nativeIdle;
      window.requestAnimationFrame = nativeRaf;
      window.setTimeout = nativeTimeout;
    }
  });
  expect(sameLoginWakeIdle).toMatchObject({
    oldDrainScheduled: true,
    generationAdvanced: true,
    newDrainScheduled: true,
    queuedAfterNewWork: 1,
    afterOldDrain: { scheduled: true, queued: 1, oldRuns: [], promptScanCancelled: true },
    final: { stage: 'WAKE_LAZY', drainScheduled: false, queued: 0, wakeActive: false,
      statusStage: 'WAKE_STATUS', wakeRuns: ['paint'] },
  });
  await page.evaluate(() => { window.__wakeSendFrames = []; });
  const wakeA = await page.evaluate(() => window.__holdRootWakeEpisode('A'));
  expect(wakeA.hasFrame).toBe(true);
  expect(wakeA.hasTimeout).toBe(true);
  await expect.poll(() => page.evaluate(() => window.__rootRecentBodyHeld === true)).toBe(true);
  await expect.poll(() => page.evaluate(() => window.__rootStreamBodyHeld === true)).toBe(true);
  expect(ownerABytes.row).toMatchObject({ clientMessageId: 'root-private-retirement-cid', state: 'pending' });
  expect(ownerABytes.bytes).toContain('root-private-retirement-cid');
  ownerSessionId = 'fixture-session-b';
  await page.evaluate(() => window.retryRootPrivatePreparation());
  await expect.poll(() => page.evaluate(() => window.__ctmBootReady === true
    && state.reviewingSessionId === null && state.splitRoot === null && state.savedSplitLayout === null
    && state.focusedPaneId === null && document.getElementById('review-panel').classList.contains('active') === false)).toBe(true);
  expect(await page.evaluate(() => ({
    wakeState: state._wakeState,
    wakeManifest: state._wakeManifest,
    wakeTimer: state._wakeTimeoutTimer,
    wakeQueue: state._wakeIdleTasks,
    drainScheduled: state._wakeIdleDrainScheduled,
    wakeActive: window.__ctmAwayWakeActive,
  }))).toMatchObject({ wakeState: null, wakeManifest: null, wakeTimer: null, wakeQueue: [], drainScheduled: false, wakeActive: false });
  const wakeB = await page.evaluate(() => window.__holdRootWakeEpisode('B'));
  expect(wakeB.hasFrame).toBe(true);
  expect(wakeB.hasTimeout).toBe(true);
  expect(await page.evaluate(() => {
    const before = state._wakeState;
    const beforeTimer = state._wakeTimeoutTimer;
    const beforeStage = before.stage;
    const beforeFrames = window.__wakeSendFrames.filter(data => JSON.parse(data).type === 'wake-resync').length;
    window.__heldRootWakeA.timers[0]();
    window.__heldRootWakeA.frames[0]();
    return {
      sameWake: state._wakeState === before,
      sameStage: state._wakeState?.stage === beforeStage,
      sameTimer: state._wakeTimeoutTimer === beforeTimer,
      active: window.__ctmAwayWakeActive,
      frames: window.__wakeSendFrames.filter(data => JSON.parse(data).type === 'wake-resync').length - beforeFrames,
    };
  })).toEqual({ sameWake: true, sameStage: true, sameTimer: true, active: true, frames: 0 });
  await page.evaluate(() => window.__heldRootWakeB.frames[0]());
  expect(await page.evaluate(() => window.__wakeSendFrames.map(data => JSON.parse(data).type).filter(type => type === 'wake-resync').length)).toBe(1);
  await page.evaluate(() => window.__heldRootWakeB.timers[0]());
  expect(await page.evaluate(() => ({
    wakeState: state._wakeState,
    wakeTimer: state._wakeTimeoutTimer,
    wakeQueue: state._wakeIdleTasks,
    drainScheduled: state._wakeIdleDrainScheduled,
    wakeActive: window.__ctmAwayWakeActive,
    wakeResyncs: window.__wakeSendFrames.map(data => JSON.parse(data).type).filter(type => type === 'wake-resync').length,
  }))).toMatchObject({
    wakeState: null, wakeTimer: null, wakeQueue: [], drainScheduled: false, wakeActive: false, wakeResyncs: 1,
  });
  await page.evaluate(async () => {
    const sessionId = 'root-private-retired-session';
    state.sessions.set(sessionId, { id: sessionId, _id: sessionId, _streamStatus: 'before-b', meta: {} });
    await loadRecentSessions();
    await refreshStreamStatuses({ force: true, render: false, timeoutMs: 2000 });
  });
  expect(await page.evaluate(() => state.sessions.get('root-private-retired-session')._streamStatus)).toBe('running');
  await page.evaluate(async () => {
    const lease = _rootPrivateRuntime.capture();
    const recentKey = _rootPrivateRuntime.key('ctm_recent_sessions_last_good_v1', lease);
    const recentBytesBeforeLateA = localStorage.getItem(recentKey);
    window.__releaseRootRecentBodyA({ sessions: [
      { sessionId: 'root-private-recent-a', label: 'A PRIVATE RECENT SENTINEL', projectEntry: '/tmp/a' },
    ] });
    await window.__rootRecentPendingA;
    window.__releaseRootStreamBodyA(JSON.stringify({ sessions: [
      { sessionId: 'root-private-retired-session', status: 'idle', timestamp: 11 },
    ] }));
    await window.__rootStreamPendingA;
    window.__recentBytesBeforeLateA = { recentKey, recentBytesBeforeLateA };
  });
  expect(await page.evaluate(() => state.sessions.get('root-private-retired-session')._streamStatus)).toBe('running');
  expect(await page.evaluate(() => document.getElementById('recent-session-list').textContent)).toContain('B Recent Private Row');
  expect(await page.evaluate(() => document.getElementById('recent-session-list').textContent)).not.toContain('A PRIVATE RECENT SENTINEL');
  expect(await page.evaluate(() => localStorage.getItem(window.__recentBytesBeforeLateA.recentKey)))
    .toBe(await page.evaluate(() => window.__recentBytesBeforeLateA.recentBytesBeforeLateA));
  expect(await page.evaluate(storageKey => ({
    tabOrder: state.tabOrder,
    activeTab: state.activeTab,
    reviewTitle: document.getElementById('review-title').textContent,
    reviewInfo: document.getElementById('review-info').textContent,
    reviewActions: document.getElementById('review-actions').textContent,
    reviewMessages: document.getElementById('review-messages').textContent,
    reviewDataset: { ...document.getElementById('review-messages').dataset },
    turnList: document.getElementById('review-messages')._reviewTurnList || null,
    context: document.getElementById('review-messages')._reviewCtx || null,
    searchDisplay: document.getElementById('review-search-bar').style.display,
    searchValue: document.getElementById('review-search-input').value,
    splitDom: document.querySelectorAll('#terminal-area .split-container, #terminal-area .pane-leaf').length,
    outboxRow: window.CTMPromptOutbox.list('root-private-retired-session')[0],
    rootBytes: localStorage.getItem(storageKey),
  }), ownerABytes.storageKey)).toMatchObject({
    tabOrder: [], activeTab: '', reviewTitle: 'Session Review', reviewInfo: '', reviewActions: '',
    reviewMessages: '', reviewDataset: {}, turnList: null, context: null,
    searchDisplay: 'none', searchValue: '', splitDom: 0,
    outboxRow: { clientMessageId: 'root-private-retirement-cid', state: 'unconfirmed', stateReason: 'private_continuity_changed' },
    rootBytes: ownerABytes.bytes,
  });
  expect(socketMessages.join('\n')).not.toContain('root-private-retirement-sentinel');

  const firstLogoutRequest = page.waitForRequest((request) => new URL(request.url()).pathname === '/api/auth/microsoft/logout');
  await account.click();
  await firstLogoutRequest;
  await expect(account).toBeVisible();
  await expect(page.locator('#desktop-owner-auth-required')).toBeVisible();
  await expect(page.locator('#desktop-owner-auth-message')).toContainText('Your owner session is still active');
  await expect(page.locator('#desktop-owner-auth-link')).toHaveText('Retry sign out');
  await expect(page).toHaveURL(/index\.html/);
  const confirmedLogoutRequest = page.waitForRequest((request) => new URL(request.url()).pathname === '/api/auth/microsoft/logout');
  await account.click();
  const request = await confirmedLogoutRequest;
  expect(request.headers()['x-ctm-csrf']).toBe('fixture-csrf');
  await expect(page).toHaveURL(/owner-login\.html\?code=signed_out/);
  expect(ownerConsoleErrors).toEqual([]);
  expect(pageErrors).toEqual([]);
});

test('consolidation: root private accepted A sessions frames cannot publish or report after B attaches', async ({ page }) => {
  await routeSetupBase(page, {});
  await page.unroute('**/api/settings**');
  let ownerSessionId = 'fixture-sessions-owner-a';
  let settingsReads = 0;
  let releaseFirstSettings;
  const firstSettingsGate = new Promise(resolve => { releaseFirstSettings = resolve; });
  let firstSettingsEntered;
  const firstSettingsRequest = new Promise(resolve => { firstSettingsEntered = resolve; });
  let secondSettingsEntered;
  const secondSettingsRequest = new Promise(resolve => { secondSettingsEntered = resolve; });
  await page.route('**/api/settings**', async route => {
    const requestUrl = new URL(route.request().url());
    if (route.request().method() !== 'GET' || !requestUrl.searchParams.has('prefix')) return route.fallback();
    settingsReads += 1;
    if (settingsReads === 1) {
      firstSettingsEntered();
      await firstSettingsGate;
    } else if (settingsReads === 2) secondSettingsEntered();
    await route.fulfill({ status: 200, contentType: 'application/json', body: '{}' });
  });
  await page.route('**/api/auth/owner/status', route => route.fulfill({
    status: 200, contentType: 'application/json', body: JSON.stringify({ configured: true, enabled: true, loginAvailable: true, state: 'bound' }),
  }));
  await page.route('**/api/auth/me', route => route.fulfill({
    status: 200, contentType: 'application/json', body: JSON.stringify({ auth: {
      authenticated: true, source: 'microsoft-owner-session', isLoopback: false,
      principal: { kind: 'owner' }, ownerSessionId, ownerGeneration: 12,
      ownerExpiresAt: 1900000000000, ownerIdleExpiresAt: 1899999900000,
    } }),
  }));
  await page.route('**/api/instance/manifest', route => route.fulfill({
    status: 200, contentType: 'application/json', body: JSON.stringify({ ok: true, cloneDetected: false,
      instanceId: 'fixture-instance', identity: { instanceId: 'fixture-instance' } }),
  }));
  // The private scope reads auth + manifest in ONE atomic request.
  await page.route('**/api/auth/identity', route => route.fulfill({
    status: 200, contentType: 'application/json', body: JSON.stringify({ ok: true, auth: {
      authenticated: true, source: 'microsoft-owner-session', isLoopback: false,
      principal: { kind: 'owner' }, ownerSessionId, ownerGeneration: 12,
      ownerExpiresAt: 1900000000000, ownerIdleExpiresAt: 1899999900000,
    }, manifest: { ok: true, cloneDetected: false,
      instanceId: 'fixture-instance', identity: { instanceId: 'fixture-instance' } } }),
  }));
  await page.route('**/api/auth/owner/session', route => route.fulfill({
    status: 200, contentType: 'application/json', body: JSON.stringify({ csrfToken: 'fixture-csrf', sessionId: ownerSessionId,
      expiresAt: 1900000000000, idleExpiresAt: 1899999900000 }),
  }));
  await page.route('**/api/auth/ws-ticket', route => route.fulfill({
    status: 200, contentType: 'application/json', body: JSON.stringify({ ticket: 'fixture-ws-ticket' }),
  }));
  await page.route('**/api/auth/owner/activity', route => route.fulfill({ status: 204, body: '' }));
  await page.route('**/api/diagnostics/client-health/ping', route => route.fulfill({
    status: 200, contentType: 'application/json', body: JSON.stringify({ serverNow: Date.now() }),
  }));
  await page.route('**/api/diagnostics/client-health', route => route.fulfill({ status: 204, body: '' }));

  let listCount = 0;
  let allowFirstList;
  const firstListGate = new Promise(resolve => { allowFirstList = resolve; });
  let firstListReceived;
  const firstListRequest = new Promise(resolve => { firstListReceived = resolve; });
  await page.routeWebSocket(/.*/, socket => {
    listCount += 1;
    const generation = listCount;
    socket.send(JSON.stringify({ type: 'hello', clientId: `fixture-client-${generation}`,
      socketGeneration: generation, terminalProtocol: 2,
      appVersion: { version: 'fixture', terminalProtocol: 2, assetEpoch: 'fixture-assets' } }));
    socket.onMessage(async data => {
      let message;
      try { message = JSON.parse(String(data)); } catch { return; }
      if (message.type !== 'list') return;
      if (generation === 1) {
        firstListReceived();
        await firstListGate;
        socket.send(JSON.stringify({ type: 'sessions', sessions: [{ id: 'private-A-session', type: 'pty', label: 'A private session' }] }));
      } else {
        socket.send(JSON.stringify({ type: 'sessions', sessions: [] }));
      }
    });
  });

  const consoleErrors = [];
  page.on('console', message => { if (message.type() === 'error') consoleErrors.push(message.text()); });
  await page.goto(`${getBaseURL()}/index.html`);
  await firstSettingsRequest;
  await firstListRequest;
  await page.evaluate(() => {
    const actual = window.onSessionsList;
    window.onSessionsList = function captureAcceptedRootList(message, options) {
      if (message?.sessions?.some(session => session.id === 'private-A-session')) {
        window.__acceptedRootSessionsA = {
          marker: 'valid-session-list',
          hasLease: !!options?.lease,
          currentAtEntry: options?.isCurrent?.() === true,
        };
      }
      return actual.call(this, message, options);
    };
  });
  allowFirstList();
  await expect.poll(() => page.evaluate(() => Boolean(window.__acceptedRootSessionsA?.hasLease
    && window.__acceptedRootSessionsA?.currentAtEntry))).toBe(true);
  ownerSessionId = 'fixture-sessions-owner-b';
  await page.evaluate(() => window.retryRootPrivatePreparation());
  await expect.poll(() => page.evaluate(() => window.__ctmBootReady === true
    && state.sessions.has('private-A-session') === false)).toBe(true);
  releaseFirstSettings();
  await secondSettingsRequest;
  await expect.poll(() => page.evaluate(() => Boolean(state._sessionsListDone))).toBe(true);
  expect(await page.evaluate(() => ({
    aSessionAttached: state.sessions.has('private-A-session'),
    list: document.getElementById('session-list').textContent,
    recent: document.getElementById('recent-session-list').textContent,
    acceptedMarker: window.__acceptedRootSessionsA?.marker,
  }))).toMatchObject({ aSessionAttached: false, acceptedMarker: 'valid-session-list' });
  expect(consoleErrors.join('\n')).not.toContain('onSessionsList rejected');
});

test('headless Linux host offers explicit Microsoft device-code sign-in', async ({ page }) => {
  test.setTimeout(60000);
  const signedOut = networkPayload().microsoft_dev_tunnel;
  signedOut.available = false;
  signedOut.signed_in = false;
  signedOut.account = null;
  signedOut.origin = '';
  signedOut.mobile_url = '';
  signedOut.managed_tunnel = { configured: false, running: false };
  const setupRoutes = await routeSetupBase(page, {
    microsoftLoginCompletes: false,
    network: { host_platform: 'linux', headless: true, microsoft_dev_tunnel: signedOut },
  });
  await openCTM(page);
  await page.goto(`${getBaseURL()}/index.html#setup&tab=access`);
  await page.waitForSelector('#setup-section-access');
  await openAccessCard(page, 'microsoft');

  const deviceChoice = page.locator('#setup-ms-device-code-choice');
  await expect(deviceChoice).toBeVisible();
  await expect(page.locator('#setup-ms-use-device-code')).not.toBeChecked();
  await page.locator('#setup-ms-use-device-code').check();
  const loginRequest = page.waitForRequest((request) => request.url().includes('/api/setup/network/microsoft-dev-tunnel/login'));
  await page.locator('#setup-ms-setup').click();
  await loginRequest;
  await expect.poll(() => setupRoutes.microsoftLoginRequests()).toBe(1);
  expect(setupRoutes.lastMicrosoftLoginPayload()).toMatchObject({ device_code: true, provider: 'microsoft' });
});

test('local owner candidate selection survives refresh and binds with generation zero', async ({ page }) => {
  test.setTimeout(60000);
  await routeSetupBase(page, {});
  let candidateReads = 0;
  await page.route('**/api/auth/owner/status', (route) => route.fulfill({
    status: 200,
    contentType: 'application/json',
    body: JSON.stringify({ configured: true, enabled: true, loginAvailable: false, state: 'unbound' }),
  }));
  // Use this isolated server's real loopback identity and manifest. The old auth stub
  // omitted the principal fields required to prepare private state before WebSocket boot.
  await page.route('**/api/setup/microsoft-owner/candidates', async (route) => {
    candidateReads += 1;
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        binding: { generation: 0 },
        candidates: [{ candidateId: 'candidate_1', enrollmentId: 'enrollment_1', displayLabel: 'Candidate <b>One</b>', identityFingerprint: 'a'.repeat(64) }],
      }),
    });
  });
  await page.route('**/api/setup/microsoft-owner/bind', async (route) => {
    await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ bound: true, generation: 1 }) });
  });

  await openCTM(page);
  await page.goto(`${getBaseURL()}/index.html#setup&tab=access`);
  await page.waitForSelector('#setup-section-access');
  await openAccessCard(page, 'owner');
  const localCard = page.locator('#setup-owner-access-local');
  await expect(localCard).toBeVisible();
  await expect(page.locator('#setup-owner-enrollment-start')).toBeEnabled();
  const candidate = page.locator('#setup-owner-candidate');
  await candidate.selectOption('candidate_1');
  await expect(candidate).toHaveValue('candidate_1');
  await expect(candidate.locator('option:checked')).toContainText('<b>One</b>');
  await expect(page.locator('#setup-owner-bind')).toBeEnabled();
  const readsBeforeRefresh = candidateReads;
  await page.getByRole('button', { name: 'Refresh candidates' }).click();
  await expect.poll(() => candidateReads).toBeGreaterThan(readsBeforeRefresh);
  await expect(candidate).toHaveValue('candidate_1');
  await expect(page.locator('#setup-owner-bind')).toBeEnabled();

  const bindingRequest = page.waitForRequest((request) => new URL(request.url()).pathname === '/api/setup/microsoft-owner/bind');
  await page.locator('#setup-owner-bind').click();
  const request = await bindingRequest;
  expect(JSON.parse(request.postData() || '{}')).toEqual({ expectedGeneration: 0, enrollmentId: 'enrollment_1', candidateId: 'candidate_1' });
});

test('consolidation: root review paging response cannot publish into the replacement review', async ({ page }) => {
  await routeSetupBase(page, {});
  await page.addInitScript(() => {
    const rawFetch = window.fetch.bind(window);
    let releaseBody;
    let enterBody;
    let held = false;
    window.__armReviewOlderBody = () => {
      held = false;
      window.__reviewOlderBodyEntered = new Promise(resolve => { enterBody = resolve; });
      window.__releaseReviewOlderBody = () => releaseBody?.();
    };
    window.__armReviewOlderBody();
    window.__reviewMessageFetchCount = 0;
    window.fetch = async (input, init) => {
      const requestUrl = new URL(typeof input === 'string' ? input : input.url, window.location.origin);
      if (requestUrl.pathname === '/api/session/messages') window.__reviewMessageFetchCount += 1;
      const response = await rawFetch(input, init);
      const url = requestUrl;
      if (url.pathname === '/api/session/messages' && url.searchParams.has('before') && !held) {
        held = true;
        const originalText = response.text.bind(response);
        response.text = async () => {
          enterBody();
          await new Promise(resolve => { releaseBody = resolve; });
          return originalText();
        };
      }
      return response;
    };
  });
  let olderStatus = 200;
  let overflowRequests = 0;
  await page.route('**/api/session/message-content**', route => {
    overflowRequests += 1;
    return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ message: { text: 'wrapper full content' } }) });
  });
  await page.route('**/api/session/messages**', route => {
    const url = new URL(route.request().url());
    if (url.searchParams.has('entries')) {
      return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ entries: [
        { kind: 'assistant_reasoning', stableKey: 'review-B-expanded', text: 'expanded B reasoning', createdAtMs: 8000 },
      ] }) });
    }
    const id = url.searchParams.get('id');
    const older = url.searchParams.has('before');
    if (older && olderStatus !== 200) {
      return route.fulfill({ status: olderStatus, contentType: 'application/json', body: JSON.stringify({ error: 'held older page failure' }) });
    }
    const turnId = id === 'review-A' ? (older ? 'private-A-older' : 'review-A-new') : (older ? 'review-B-older' : 'review-B-new');
    const ordinal = id === 'review-B' ? (older ? 7 : 8) : (older ? 1 : 2);
    const body = { contractVersion: 4, status: 'ready', generation: 'review-generation',
      turns: [{ turnId, ordinal, kind: 'human', startedAtMs: ordinal * 1000,
        prompt: { stableKey: turnId + ':prompt', text: turnId === 'private-A-older' ? 'private A sentinel' : id + ' prompt', createdAtMs: ordinal * 1000 },
        entries: [{ kind: 'answer', stableKey: turnId + ':answer', text: turnId + ' answer', createdAtMs: ordinal * 1000 + 1 }],
        ...(id === 'review-B' && !older ? { elided: { count: 1, entriesCursor: 'entries-B' } } : {}) }],
      hasOlder: !older, hasNewer: false,
      olderCursor: id === 'review-B' && !older ? 'cursor-B' : id === 'review-A' && !older ? 'cursor-A' : null,
      turnCount: 9, humanTurns: 9, rowHwm: { maxRowId: 9, indexSpace: 'global-item-id' } };
    return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(body) });
  });
  await page.goto(`${getBaseURL()}/index.html`);
  await expect.poll(() => page.evaluate(() => window.__ctmBootReady === true && Boolean(window.CTMRootPrivateAccess?.capture?.()))).toBe(true);
  await page.evaluate(async () => {
    await reviewSession('review-A', 'project-A', 'Review A', { id: 'review-A', agentType: 'claude' }, { background: true });
    window.__reviewOlderPromise = _loadOlderReviewMessages('review-A', 'project-A');
  });
  await page.evaluate(() => window.__reviewOlderBodyEntered);
  await page.evaluate(() => { window.__reviewOldBar = document.querySelector('#review-messages > .review-load-older'); });
  await page.evaluate(async () => {
    await reviewSession('review-B', 'project-B', 'Review B', { id: 'review-B', agentType: 'claude' }, { background: true });
  });
  await expect(page.locator('#review-messages')).toContainText('review-B-new answer');
  await expect(page.locator('#review-messages')).toContainText('Load older turns');
  await page.evaluate(() => document.querySelector('#review-messages .conversation-elided-row')?.click());
  await expect(page.locator('#review-messages')).toContainText('expanded B reasoning');
  await page.evaluate(() => {
    const container = document.getElementById('review-messages');
    const resident = container._reviewTurnList.find(record => record.turnId === 'review-B-new');
    const turn = window.MR.buildTurns([resident], container._reviewCtx)[0];
    const entryIndex = turn._order.findIndex(item => item.type === 'responses');
    const entry = turn._order[entryIndex].record;
    entry.contentOverflow = { sessionId: 'review-B', messageIndex: 42 };
    const card = container.querySelector('.prompt-turn[data-turn-id="review-B-new"]');
    const host = Array.from(window.MR.getPromptTurnBody(card).children)
      .find(child => Number(child.dataset.turnEntry) === entryIndex);
    const options = _reviewOverflowOptions(container);
    window.MR.attachOverflowLoader(host, entry, options.forRecord(entry, host));
    window.__reviewWrapperOverflowButton = host.querySelector('.conversation-overflow-load');
    window.__reviewWrapperOverflowButton.click();
  });
  await expect(page.locator('#review-messages')).toContainText('wrapper full content');
  await page.evaluate(() => window.__releaseReviewOlderBody());
  await page.evaluate(() => window.__reviewOlderPromise);
  const stateAfterLateResponse = await page.evaluate(() => ({
    text: document.getElementById('review-messages').textContent,
    sessionId: document.getElementById('review-messages').dataset.sessionId,
    cursor: document.getElementById('review-messages').dataset.olderCursor,
    hasMore: document.getElementById('review-messages').dataset.hasMore,
    error: Boolean(document.querySelector('#review-messages .review-load-older-error')),
  }));
  expect(stateAfterLateResponse.sessionId).toBe('review-B');
  expect(stateAfterLateResponse.cursor).toBe('cursor-B');
  expect(stateAfterLateResponse.hasMore).toBe('1');
  expect(stateAfterLateResponse.text).toContain('wrapper full content');
  expect(stateAfterLateResponse.text).toContain('expanded B reasoning');
  expect(stateAfterLateResponse.text).not.toContain('private A sentinel');
  expect(stateAfterLateResponse.error).toBe(false);
  const beforeOldBarCallback = await page.evaluate(() => window.__reviewMessageFetchCount);
  await page.evaluate(() => window.__reviewOldBar?.onclick?.());
  expect(await page.evaluate(() => window.__reviewMessageFetchCount)).toBe(beforeOldBarCallback);
  await page.evaluate(() => _loadOlderReviewMessages('review-A', 'project-A'));
  expect(await page.evaluate(() => window.__reviewMessageFetchCount)).toBe(beforeOldBarCallback,
    'a stale A request argument cannot be redirected to B');
  await page.evaluate(() => document.querySelector('#review-messages > .review-load-older').click());
  await expect(page.locator('#review-messages')).toContainText('review-B-older answer');
  await expect.poll(() => page.locator('#review-messages').evaluate(node => node.dataset.hasMore)).toBe('0');
  await expect(page.locator('#review-messages')).not.toContainText('private A sentinel');

  // Reopening the same session under the same root lease is still a new Review view.
  await page.evaluate(() => {
    const container = document.getElementById('review-messages');
    const resident = container._reviewTurnList.find(record => record.turnId === 'review-B-new');
    const turn = window.MR.buildTurns([resident], container._reviewCtx)[0];
    const entryIndex = turn._order.findIndex(item => item.type === 'responses');
    const entry = turn._order[entryIndex].record;
    entry.contentOverflow = { sessionId: 'review-B', messageIndex: 43 };
    const card = container.querySelector('.prompt-turn[data-turn-id="review-B-new"]');
    const host = Array.from(window.MR.getPromptTurnBody(card).children)
      .find(child => Number(child.dataset.turnEntry) === entryIndex);
    const options = _reviewOverflowOptions(container);
    window.MR.attachOverflowLoader(host, entry, options.forRecord(entry, host));
    window.__reviewStaleOverflowButton = host.querySelector('.conversation-overflow-load');
  });
  await page.evaluate(async () => reviewSession('review-B', 'project-B', 'Review B', { id: 'review-B', agentType: 'claude' }, { background: true }));
  const overflowCountBeforeStaleClick = overflowRequests;
  await page.evaluate(() => window.__reviewStaleOverflowButton?.click());
  expect(overflowRequests).toBe(overflowCountBeforeStaleClick,
    'the preserved global overflow wrapper cannot dispatch after same-session replacement');
  olderStatus = 409;
  await page.evaluate(() => {
    window.__armReviewOlderBody();
    window.__review409OldBar = document.querySelector('#review-messages > .review-load-older');
    window.__review409Promise = _loadOlderReviewMessages('review-B', 'project-B');
  });
  await page.evaluate(() => window.__reviewOlderBodyEntered);
  await page.evaluate(async () => reviewSession('review-B', 'project-B', 'Review B reopened', { id: 'review-B', agentType: 'claude' }, { background: true }));
  const requestsAfterSameSidReopen = await page.evaluate(() => window.__reviewMessageFetchCount);
  await page.evaluate(() => window.__releaseReviewOlderBody());
  await page.evaluate(() => window.__review409Promise);
  expect(await page.evaluate(() => window.__reviewMessageFetchCount)).toBe(requestsAfterSameSidReopen,
    'a late 409 from the previous same-session view does not reopen or fetch over the new view');
  const oldBarFetchCount = await page.evaluate(() => window.__reviewMessageFetchCount);
  await page.evaluate(() => window.__review409OldBar?.onclick?.());
  expect(await page.evaluate(() => window.__reviewMessageFetchCount)).toBe(oldBarFetchCount,
    'a detached old-view bar callback cannot start a request');
  await expect(page.locator('#review-title')).toContainText('Review B reopened');

  olderStatus = 500;
  await page.evaluate(async () => reviewSession('review-B', 'project-B', 'Review B error case', { id: 'review-B', agentType: 'claude' }, { background: true }));
  await page.evaluate(() => {
    window.__armReviewOlderBody();
    window.__reviewErrorPromise = _loadOlderReviewMessages('review-B', 'project-B');
  });
  await page.evaluate(() => window.__reviewOlderBodyEntered);
  await page.evaluate(async () => reviewSession('review-B', 'project-B', 'Review B after error', { id: 'review-B', agentType: 'claude' }, { background: true }));
  const requestsAfterErrorReopen = await page.evaluate(() => window.__reviewMessageFetchCount);
  await page.evaluate(() => window.__releaseReviewOlderBody());
  await page.evaluate(() => window.__reviewErrorPromise);
  expect(await page.evaluate(() => window.__reviewMessageFetchCount)).toBe(requestsAfterErrorReopen);
  await expect(page.locator('#review-messages')).not.toContainText('held older page failure');
  await expect(page.locator('#review-messages .review-load-older-error')).toHaveCount(0);

  // Current ordinary failures keep their retry affordance; a detached retry from that same view is inert.
  await page.evaluate(() => {
    window.__armReviewOlderBody();
    window.__currentReviewErrorPromise = _loadOlderReviewMessages('review-B', 'project-B');
  });
  await page.evaluate(() => window.__reviewOlderBodyEntered);
  await page.evaluate(() => window.__releaseReviewOlderBody());
  await page.evaluate(() => window.__currentReviewErrorPromise);
  await expect.poll(() => page.locator('#review-messages .review-load-older-error').count()).toBe(1);
  const beforeOrdinaryRetry = await page.evaluate(() => window.__reviewMessageFetchCount);
  await page.evaluate(() => document.querySelector('#review-messages .ctm-load-error-retry')?.click());
  await expect.poll(() => page.evaluate(() => window.__reviewMessageFetchCount)).toBe(beforeOrdinaryRetry + 1);
  await expect.poll(() => page.locator('#review-messages .review-load-older-error').count()).toBe(1);
  const beforeDetachedRetry = await page.evaluate(() => {
    window.__detachedReviewRetry = document.querySelector('#review-messages .ctm-load-error-retry');
    window.__detachedReviewRetry?.closest('.review-load-older-error')?.remove();
    return window.__reviewMessageFetchCount;
  });
  await page.evaluate(() => window.__detachedReviewRetry?.click());
  expect(await page.evaluate(() => window.__reviewMessageFetchCount)).toBe(beforeDetachedRetry);
});

test('consolidation: root profile switch keeps held probes with their lease and latest click', async ({ page }) => {
  await routeSetupBase(page, {});
  let ownerSessionId = 'root-profile-owner-A';
  let ownerGeneration = 81;
  await page.route('**/api/auth/owner/status', route => route.fulfill({ status: 200, contentType: 'application/json',
    body: JSON.stringify({ configured: true, enabled: true, loginAvailable: true, state: 'bound' }) }));
  await page.route('**/api/auth/me', route => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ auth: {
    authenticated: true, source: 'microsoft-owner-session', isLoopback: false,
    principal: { kind: 'owner' }, ownerSessionId, ownerGeneration,
    ownerExpiresAt: 1900000000000, ownerIdleExpiresAt: 1899999900000,
  } }) }));
  await page.route('**/api/auth/owner/session', route => route.fulfill({ status: 200, contentType: 'application/json',
    body: JSON.stringify({ csrfToken: 'root-profile-csrf', sessionId: ownerSessionId, expiresAt: 1900000000000, idleExpiresAt: 1899999900000 }) }));
  await page.route('**/api/auth/ws-ticket', route => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ticket: 'root-profile-ticket' }) }));
  await page.route('**/api/auth/owner/activity', route => route.fulfill({ status: 204, body: '' }));
  await page.route('**/api/instance/manifest', route => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({
    ok: true, cloneDetected: false, instanceId: 'root-profile-current', identity: { instanceId: 'root-profile-current' },
  }) }));
  // The private scope reads auth + manifest in ONE atomic request.
  await page.route('**/api/auth/identity', route => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ok: true, auth: {
    authenticated: true, source: 'microsoft-owner-session', isLoopback: false,
    principal: { kind: 'owner' }, ownerSessionId, ownerGeneration,
    ownerExpiresAt: 1900000000000, ownerIdleExpiresAt: 1899999900000,
  }, manifest: {
    ok: true, cloneDetected: false, instanceId: 'root-profile-current', identity: { instanceId: 'root-profile-current' },
  } }) }));
  await page.route('**/api/recent-sessions**', route => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ sessions: [] }) }));
  // The readiness menu reads this legacy-purge status through the Root private lease once it is
  // prepared. The render dev server answers 503 for it, and that resource failure is the only
  // console error left in this case; answer with the same safe, complete, zero-impact status the
  // adjacent readiness fixture uses so the deliberate console/pageerror assertions below stay exact.
  await page.route((url) => url.pathname === '/api/memda/prompt-purge/legacy-migration', route => {
    if (route.request().method() !== 'GET') return route.fallback();
    return route.fulfill({ status: 200, contentType: 'application/json',
      body: JSON.stringify({ complete: true, impact: { families: 0, ambiguousItems: 0 } }),
    });
  });
  await page.route('**/api/diagnostics/client-health/ping', route => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ serverNow: Date.now() }) }));
  await page.route('**/api/diagnostics/client-health', route => route.fulfill({ status: 204, body: '' }));
  await page.route('**/api/memda/alerts', route => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ alerts: [] }) }));
  await page.route('**/api/memda/gws/accounts/stream', route => route.fulfill({ status: 200, contentType: 'text/event-stream', body: ': fixture complete\n\n' }));
  // The setup page's GitHub card lists the current machine's connected accounts. The render dev
  // server has no such route, so the request 404s on the page's own
  // origin; answer it with the empty, machine-matched list the client expects (fetchAccounts rejects
  // a body whose machineId is not the one it asked for) so the zero-console-error assertion below
  // stays exact.
  const profilePageOrigin = new URL(getBaseURL()).origin;
  await page.route((url) => url.origin === profilePageOrigin && url.pathname.endsWith('/github/accounts'), route => {
    const machineId = new URL(route.request().url()).searchParams.get('machine') || '';
    return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({
      machineId, revision: 1, nativeGh: null, accounts: [],
      bindings: { machine: null, projects: {} }, candidates: [], checkedAt: '',
    }) });
  });
  await page.routeWebSocket(/.*/, socket => { socket.onMessage(() => {}); });

  const profileAUrl = new URL(getBaseURL());
  profileAUrl.hostname = 'localhost';
  const profileAOrigin = profileAUrl.origin;
  const profileBUrl = new URL(getBaseURL());
  profileBUrl.port = String(Number(profileBUrl.port) + 1);
  const profileBOrigin = profileBUrl.origin;
  const profileWrites = [];
  await page.exposeFunction('__recordRootProfileWrite', value => profileWrites.push(JSON.parse(value)));
  const confirmMessages = [];
  await page.exposeFunction('__recordRootProfileConfirm', value => confirmMessages.push(String(value)));
  const profileAProbeURL = new URL('/api/instance/manifest?profile_probe=1', profileAOrigin).href;
  await page.addInitScript(({ profileAOrigin, profileBOrigin, profileAProbeURL }) => {
    const key = 'ctm.clientProfiles.v2';
    const rawSetItem = Storage.prototype.setItem;
    rawSetItem.call(localStorage, key, JSON.stringify({ version: 2, profiles: [
      { id: 'a', name: 'Profile A', endpoint: profileAOrigin, endpoints: [{ url: profileAOrigin, via: 'manual', lastOkAt: '' }],
        kind: 'hosted', role: 'primary', expectedInstanceId: 'profile-a' },
      { id: 'b', name: 'Profile B', endpoint: profileBOrigin, endpoints: [{ url: profileBOrigin, via: 'manual', lastOkAt: '' }],
        kind: 'hosted', role: 'primary', expectedInstanceId: 'profile-b' },
    ] }));
    Storage.prototype.setItem = function trackedProfileWrite(storageKey, value) {
      if (String(storageKey) === key) window.__recordRootProfileWrite(String(value));
      return rawSetItem.call(this, storageKey, value);
    };
    window.confirm = message => { window.__recordRootProfileConfirm(String(message)); return true; };
    const phase = {
      intercepted: false, headersReached: false, status: null, contentType: '', url: '',
      bodyUsedAtEntry: null, jsonPromisePending: false, nativeJsonCompleted: false, bodyUsedAfterParse: null,
      parsedInstanceId: '', nativeJsonError: '',
    };
    let releaseBody;
    let enterBody;
    const bodyGate = new Promise(resolve => { releaseBody = resolve; });
    window.__rootProfileAJsonEntered = new Promise(resolve => { enterBody = resolve; });
    window.__releaseRootProfileAJson = () => releaseBody();
    window.__rootProfileAJsonPhase = phase;
    const nativeJson = Response.prototype.json;
    Response.prototype.json = async function holdProfileAJson(...args) {
      if (this.url !== profileAProbeURL || phase.intercepted) return nativeJson.apply(this, args);
      phase.intercepted = true;
      phase.headersReached = true;
      phase.status = this.status;
      phase.contentType = this.headers.get('content-type') || '';
      phase.url = this.url;
      phase.bodyUsedAtEntry = this.bodyUsed;
      phase.jsonPromisePending = true;
      enterBody();
      await bodyGate;
      try {
        const parsed = await nativeJson.apply(this, args);
        phase.nativeJsonCompleted = true;
        phase.bodyUsedAfterParse = this.bodyUsed;
        phase.parsedInstanceId = String(parsed && parsed.instanceId || '');
        return parsed;
      } catch (error) {
        phase.nativeJsonError = String(error && error.message || error);
        throw error;
      }
    };
  }, { profileAOrigin, profileBOrigin, profileAProbeURL });

  let profileARequests = 0;
  let releaseClickA;
  let clickAEntered;
  const clickAReady = new Promise(resolve => { clickAEntered = resolve; });
  const clickAGate = new Promise(resolve => { releaseClickA = resolve; });
  let releaseClickB;
  let clickBEntered;
  const clickBReady = new Promise(resolve => { clickBEntered = resolve; });
  const clickBGate = new Promise(resolve => { releaseClickB = resolve; });
  const allowCors = { 'access-control-allow-origin': getBaseURL() };
  await page.route(`${profileAOrigin}/**`, async route => {
    const url = new URL(route.request().url());
    if (url.pathname !== '/api/instance/manifest') return route.fulfill({ status: 200, contentType: 'text/html', body: '<title>Profile A</title>' });
    profileARequests += 1;
    if (profileARequests === 1) {
      await route.fulfill({ status: 200, contentType: 'application/json', headers: allowCors,
        body: JSON.stringify({ ok: true, instanceId: 'profile-a', identity: { instanceId: 'profile-a' }, executionHost: { kind: 'hosted' } }) });
      return;
    }
    clickAEntered();
    await clickAGate;
    await route.fulfill({ status: 200, contentType: 'application/json', headers: allowCors,
      body: JSON.stringify({ ok: true, instanceId: 'profile-a', identity: { instanceId: 'profile-a' }, executionHost: { kind: 'hosted' } }) });
  });
  await page.route(`${profileBOrigin}/**`, async route => {
    const url = new URL(route.request().url());
    if (url.pathname === '/api/memda/health') return route.fulfill({ status: 200, contentType: 'application/json', headers: allowCors, body: JSON.stringify({ ok: true }) });
    if (url.pathname !== '/api/instance/manifest') return route.fulfill({ status: 200, contentType: 'text/html', body: '<title>Profile B destination</title>' });
    clickBEntered();
    await clickBGate;
    await route.fulfill({ status: 200, contentType: 'application/json', headers: allowCors,
      body: JSON.stringify({ ok: true, instanceId: 'profile-b', identity: { instanceId: 'profile-b' }, executionHost: { kind: 'hosted' } }) });
  });
  await page.route('**/api/memda/health', route => route.fulfill({ status: 200, contentType: 'application/json', headers: allowCors, body: JSON.stringify({ ok: true }) }));

  const pageErrors = [];
  const consoleErrors = [];
  page.on('pageerror', error => pageErrors.push(error.message));
  page.on('console', message => { if (message.type() === 'error') consoleErrors.push(message.text()); });
  await page.goto(`${getBaseURL()}/index.html?profile-route=1#setup`);
  await expect.poll(() => page.evaluate(() => window.__ctmBootReady === true && Boolean(window.CTMRootPrivateAccess?.capture?.()))).toBe(true);
  expect(await page.evaluate(() => {
    window.__profileLeaseA = window.CTMRootPrivateAccess.capture();
    return Boolean(window.__profileLeaseA && window.CTMRootPrivateAccess.isCurrent(window.__profileLeaseA));
  })).toBe(true, 'the body-stage request begins under the real prepared Root lease');
  const initialWrites = profileWrites.length;
  await page.evaluate(() => {
    window.__retiredProfileSettled = false;
    window.__retiredProfileError = '';
    window.__retiredProfilePromise = openClientProfile('a');
    window.__retiredProfilePromise.then(() => { window.__retiredProfileSettled = true; }, error => {
      window.__retiredProfileSettled = true;
      window.__retiredProfileError = String(error && error.message || error);
    });
  });
  await page.evaluate(() => window.__rootProfileAJsonEntered);
  const heldResponsePhase = await page.evaluate(() => ({ ...window.__rootProfileAJsonPhase }));
  expect(heldResponsePhase).toMatchObject({
    intercepted: true, headersReached: true, status: 200, contentType: 'application/json',
    bodyUsedAtEntry: false, jsonPromisePending: true, nativeJsonCompleted: false, parsedInstanceId: '', nativeJsonError: '',
  });
  expect(heldResponsePhase.url).toBe(profileAProbeURL);
  expect(new URL(heldResponsePhase.url).searchParams.get('profile_probe')).toBe('1');
  expect(await page.evaluate(() => window.__retiredProfileSettled)).toBe(false, 'the captured handler remains pending after native response headers arrive');
  ownerSessionId = 'root-profile-owner-B';
  ownerGeneration = 82;
  await page.evaluate(() => window.retryRootPrivatePreparation());
  await expect.poll(() => page.evaluate(() => window.__ctmBootReady === true && Boolean(window.CTMRootPrivateAccess?.capture?.()))).toBe(true);
  expect(await page.evaluate(() => {
    const leaseB = window.CTMRootPrivateAccess.capture();
    return { changed: leaseB !== window.__profileLeaseA, retiredA: !window.CTMRootPrivateAccess.isCurrent(window.__profileLeaseA), currentB: window.CTMRootPrivateAccess.isCurrent(leaseB) };
  })).toEqual({ changed: true, retiredA: true, currentB: true });
  expect(profileWrites).toHaveLength(initialWrites, 'A has not saved while its actual response body remains pending');
  expect(await page.evaluate(() => window.__rootProfileAJsonPhase.nativeJsonCompleted)).toBe(false);
  await page.evaluate(() => window.__releaseRootProfileAJson());
  expect(await page.evaluate(() => window.__retiredProfilePromise)).toBe(false);
  expect(await page.evaluate(() => ({ settled: window.__retiredProfileSettled, error: window.__retiredProfileError }))).toEqual({ settled: true, error: '' });
  const parsedResponsePhase = await page.evaluate(() => ({ ...window.__rootProfileAJsonPhase }));
  expect(parsedResponsePhase).toMatchObject({ nativeJsonCompleted: true, bodyUsedAfterParse: true, parsedInstanceId: 'profile-a', nativeJsonError: '' });
  expect(profileWrites).toHaveLength(initialWrites);
  await expect(page).toHaveURL(`${getBaseURL()}/index.html?profile-route=1#setup`);
  expect(confirmMessages).toEqual([]);

  await page.evaluate(() => { window.__profileClickA = openClientProfile('a'); });
  await clickAReady;
  await page.evaluate(() => { window.__profileClickB = openClientProfile('b'); });
  await clickBReady;
  releaseClickA();
  expect(await page.evaluate(() => window.__profileClickA)).toBe(false);
  expect(profileWrites).toHaveLength(initialWrites, 'late A completion cannot save or navigate before B settles');
  releaseClickB();
  await expect(page).toHaveURL(`${profileBOrigin}/index.html?profile-route=1#setup`);
  await expect.poll(() => profileWrites.length).toBe(initialWrites + 1);
  expect(profileWrites.at(-1).profiles.find(profile => profile.id === 'b')).toMatchObject({ expectedInstanceId: 'profile-b', lastInstanceId: 'profile-b' });
  expect(profileWrites.flatMap(value => value.profiles || []).some(profile => profile.lastInstanceId === 'profile-a')).toBe(false);
  expect(await page.evaluate(() => document.title)).toBe('Profile B destination');
  expect(confirmMessages).toEqual([]);
  expect(pageErrors).toEqual([]);
  expect(consoleErrors).toEqual([]);
});

test('consolidation: Root readiness abandons held fixture owner A preflight and preserves current confirmation', async ({ page }) => {
  // Owner/OIDC identity, session, ticket, and purge responses are isolated fixtures; execute is intercepted here and never reaches a purge server.
  await routeSetupBase(page, {});
  let ownerSessionId = 'fixture-readiness-owner-A';
  let ownerGeneration = 91;
  let preflightRequests = 0;
  const intentRequests = [];
  const executeRequests = [];
  await page.route('**/api/auth/owner/status', route => route.fulfill({ status: 200, contentType: 'application/json',
    body: JSON.stringify({ configured: true, enabled: true, loginAvailable: true, state: 'bound' }) }));
  await page.route('**/api/auth/me', route => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ auth: {
    authenticated: true, source: 'microsoft-owner-session', isLoopback: false,
    principal: { kind: 'owner' }, ownerSessionId, ownerGeneration,
    ownerExpiresAt: 1900000000000, ownerIdleExpiresAt: 1899999900000,
  } }) }));
  await page.route('**/api/auth/owner/session', route => route.fulfill({ status: 200, contentType: 'application/json',
    body: JSON.stringify({ csrfToken: 'fixture-readiness-csrf', sessionId: ownerSessionId,
      expiresAt: 1900000000000, idleExpiresAt: 1899999900000 }) }));
  await page.route('**/api/auth/ws-ticket', route => route.fulfill({ status: 200, contentType: 'application/json',
    body: JSON.stringify({ ticket: 'fixture-readiness-ws-ticket' }) }));
  await page.route('**/api/auth/owner/activity', route => route.fulfill({ status: 204, body: '' }));
  await page.route('**/api/instance/manifest', route => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({
    ok: true, cloneDetected: false, instanceId: 'fixture-readiness-instance',
    identity: { instanceId: 'fixture-readiness-instance' },
  }) }));
  // The private scope reads auth + manifest in ONE atomic request.
  await page.route('**/api/auth/identity', route => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ok: true, auth: {
    authenticated: true, source: 'microsoft-owner-session', isLoopback: false,
    principal: { kind: 'owner' }, ownerSessionId, ownerGeneration,
    ownerExpiresAt: 1900000000000, ownerIdleExpiresAt: 1899999900000,
  }, manifest: {
    ok: true, cloneDetected: false, instanceId: 'fixture-readiness-instance',
    identity: { instanceId: 'fixture-readiness-instance' },
  } }) }));
  await page.route('**/api/instance/hosted-readiness**', route => route.fulfill({ status: 200,
    contentType: 'application/json', body: JSON.stringify({ status: 'ready', checks: [], phases: [] }) }));
  await page.route('**/api/instance/workspace-bindings**', route => route.fulfill({ status: 200,
    contentType: 'application/json', body: JSON.stringify({ enabled: false, bindings: [] }) }));
  await page.route('**/api/instance/local-edge/status**', route => route.fulfill({ status: 200,
    contentType: 'application/json', body: JSON.stringify({ status: 'disabled', capabilities: [] }) }));
  await page.route('**/api/instance/security-status**', route => route.fulfill({ status: 200,
    contentType: 'application/json', body: JSON.stringify({ deviceIdentity: { authorizedDeviceCount: 1 } }) }));
  await page.route('**/api/memda/prompt-purge/legacy-migration**', route => {
    if (route.request().method() === 'POST') {
      const requestURL = new URL(route.request().url());
      executeRequests.push({
        path: requestURL.pathname,
        tokenQuery: requestURL.searchParams.get('token'),
        method: route.request().method(),
        intent: route.request().headers()['x-ctm-legacy-purge-intent'],
        csrf: route.request().headers()['x-ctm-csrf'],
      });
      return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ complete: true }) });
    }
    return route.fulfill({ status: 200, contentType: 'application/json',
      body: JSON.stringify({ impact: { families: 1, ambiguousItems: 0 } }) });
  });
  await page.route('**/api/memda/prompt-purge/legacy-migration-intents**', route => {
    preflightRequests += 1;
    const requestURL = new URL(route.request().url());
    intentRequests.push({
      path: requestURL.pathname,
      tokenQuery: requestURL.searchParams.get('token'),
      method: route.request().method(),
      csrf: route.request().headers()['x-ctm-csrf'],
    });
    return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({
      intent: `fixture-intent-${ownerSessionId}`,
      impact: { families: 2, turns: 3, attempts: 5, deletionEvents: 7 },
    }) });
  });
  await page.route('**/api/recent-sessions**', route => route.fulfill({ status: 200,
    contentType: 'application/json', body: JSON.stringify({ sessions: [] }) }));
  await page.route('**/api/diagnostics/client-health/ping', route => route.fulfill({ status: 200,
    contentType: 'application/json', body: JSON.stringify({ serverNow: Date.now() }) }));
  await page.route('**/api/diagnostics/client-health', route => route.fulfill({ status: 204, body: '' }));
  await page.routeWebSocket(/.*/, socket => { socket.onMessage(() => {}); });
  await page.addInitScript(() => {
    const rawFetch = window.fetch.bind(window);
    let releaseBody;
    let enterBody;
    let holdNextPreflight = true;
    window.__readinessBodyEntered = new Promise(resolve => { enterBody = resolve; });
    window.__releaseReadinessBody = () => releaseBody?.();
    window.__readinessBody = { started: 0, parsed: 0, bodyUsedAtEntry: null, error: '' };
    window.fetch = async (input, init) => {
      const response = await rawFetch(input, init);
      const url = new URL(typeof input === 'string' ? input : input.url, window.location.origin);
      if (url.pathname !== '/api/memda/prompt-purge/legacy-migration-intents' || !holdNextPreflight) return response;
      holdNextPreflight = false;
      const nativeJson = response.json.bind(response);
      response.json = async () => {
        window.__readinessBody.started += 1;
        window.__readinessBody.bodyUsedAtEntry = response.bodyUsed;
        enterBody();
        await new Promise(resolve => { releaseBody = resolve; });
        try {
          const value = await nativeJson();
          window.__readinessBody.parsed += 1;
          return value;
        } catch (error) {
          window.__readinessBody.error = String(error?.name || error);
          throw error;
        }
      };
      return response;
    };
  });

  const dialogMessages = [];
  let dialogAction = 'dismiss';
  page.on('dialog', async dialog => {
    dialogMessages.push(dialog.message());
    if (dialogAction === 'accept') await dialog.accept();
    else await dialog.dismiss();
  });
  await page.goto(`${getBaseURL()}/index.html`);
  await expect.poll(() => page.evaluate(() => window.__ctmBootReady === true
    && Boolean(window.CTMRootPrivateAccess?.capture?.()))).toBe(true);
  await page.evaluate(() => {
    const effects = { confirmations: 0, toasts: 0, renders: 0, stateChanges: 0 };
    window.__readinessEffects = effects;
    const readinessApi = window.CTMRootReadinessActions;
    window.CTMRootReadinessActions = {
      create: deps => readinessApi.create({
          ...deps,
          confirm: (...args) => { effects.confirmations += 1; return deps.confirm(...args); },
          toast: (...args) => { effects.toasts += 1; return deps.toast(...args); },
          renderMenu: (...args) => { effects.renders += 1; return deps.renderMenu(...args); },
          publish: (...args) => { effects.stateChanges += 1; return deps.publish(...args); },
          clear: (...args) => { effects.stateChanges += 1; return deps.clear(...args); },
        }),
    };
    _rootReadinessActions = null;
    _currentHostedReadiness = null;
    _currentLegacyPurgeMigration = null;
    _currentWorkspaceBindings = null;
    _currentLocalEdgeStatus = null;
    _currentSecurityStatus = null;
    window.__readinessLeaseA = window.CTMRootPrivateAccess.capture();
    window.__readinessActionA = window.migrateLegacyPromptHistory()
      .then(value => { window.__readinessActionResult = value; }, error => { window.__readinessActionError = String(error); });
  });
  const firstPhase = await Promise.race([
    page.evaluate(() => window.__readinessBodyEntered.then(() => 'body-entered')),
    page.evaluate(() => window.__readinessActionA.then(() => 'action-settled')),
  ]);
  const firstPhaseDiagnostic = await page.evaluate(() => ({
    started: window.__readinessBody.started,
    result: window.__readinessActionResult,
    error: window.__readinessActionError || '',
  }));
  expect(firstPhase, JSON.stringify(firstPhaseDiagnostic)).toBe('body-entered');
  expect(await page.evaluate(() => ({
    started: window.__readinessBody.started,
    bodyUsedAtEntry: window.__readinessBody.bodyUsedAtEntry,
    actionPending: window.__readinessActionResult === undefined,
    leaseCurrent: window.CTMRootPrivateAccess.isCurrent(window.__readinessLeaseA),
  }))).toEqual({ started: 1, bodyUsedAtEntry: false, actionPending: true, leaseCurrent: true });

  ownerSessionId = 'fixture-readiness-owner-B';
  ownerGeneration = 92;
  expect(await page.evaluate(async () => window.CTMRootPrivateAccess.verifyCurrent(window.__readinessLeaseA))).toBe(false);
  await page.evaluate(() => window.retryRootPrivatePreparation());
  await expect.poll(() => page.evaluate(() => window.__ctmBootReady === true
    && Boolean(window.CTMRootPrivateAccess?.capture?.()))).toBe(true);
  expect(await page.evaluate(() => ({
    changedLease: window.CTMRootPrivateAccess.capture() !== window.__readinessLeaseA,
    ownerBCurrent: window.CTMRootPrivateAccess.isCurrent(window.CTMRootPrivateAccess.capture()),
  }))).toEqual({ changedLease: true, ownerBCurrent: true });
  await page.evaluate(() => {
    window.__readinessEffectsBeforeRelease = {
      confirmations: window.__readinessEffects.confirmations,
      toasts: window.__readinessEffects.toasts,
      renders: window.__readinessEffects.renders,
      stateChanges: window.__readinessEffects.stateChanges,
    };
  });
  await page.evaluate(() => window.__releaseReadinessBody());
  await page.evaluate(() => window.__readinessActionA);
  expect(await page.evaluate(() => ({
    result: window.__readinessActionResult,
    error: window.__readinessActionError || '',
    body: window.__readinessBody,
  }))).toMatchObject({
    result: false,
    error: '',
    body: { started: 1, bodyUsedAtEntry: false },
  });
  expect(await page.evaluate(() => ({
    confirmations: window.__readinessEffects.confirmations,
    toasts: window.__readinessEffects.toasts,
    renders: window.__readinessEffects.renders,
    stateChanges: window.__readinessEffects.stateChanges,
  }))).toEqual(await page.evaluate(() => window.__readinessEffectsBeforeRelease));
  expect(executeRequests).toEqual([], 'the fixture intercepted no stale execute request or real purge');
  expect(preflightRequests).toBe(1);

  dialogAction = 'dismiss';
  expect(await page.evaluate(() => window.migrateLegacyPromptHistory())).toBe(false);
  expect(executeRequests).toHaveLength(0, 'current cancellation keeps the explicit confirmation boundary');
  expect(await page.evaluate(() => window.__readinessEffects.confirmations)).toBe(1);

  dialogAction = 'accept';
  expect(await page.evaluate(() => window.migrateLegacyPromptHistory())).toBe(true);
  expect(executeRequests).toEqual([{
    path: '/api/memda/prompt-purge/legacy-migration',
    tokenQuery: null,
    method: 'POST',
    intent: 'fixture-intent-fixture-readiness-owner-B',
    csrf: 'fixture-readiness-csrf',
  }]);
  expect(intentRequests).toHaveLength(3);
  expect(intentRequests.every(request => request.path === '/api/memda/prompt-purge/legacy-migration-intents'
    && request.tokenQuery === null && request.method === 'POST' && request.csrf === 'fixture-readiness-csrf')).toBe(true);
  expect(dialogMessages).toHaveLength(2);
  expect(dialogMessages[0]).toContain('2 prompt family(s), 3 turn(s), 5 response attempt(s), and 7 historical deletion event(s)');
  expect(await page.evaluate(() => ({
    confirmations: window.__readinessEffects.confirmations,
    toasts: window.__readinessEffects.toasts,
    renders: window.__readinessEffects.renders,
    stateChanges: window.__readinessEffects.stateChanges,
  }))).toEqual({ confirmations: 2, toasts: 1, renders: 1, stateChanges: 1 });
});

// The Mac can change an
// existing paired phone's access. Each active row carries Read/Respond/Create/Admin boxes that
// PATCH /api/auth/devices/:id { scopes } (the same write rename already uses) and re-render from
// the reloaded list; the server stays the only writer.
test.describe('Setup phone access — per-device scope editing', () => {
  test('a row shows its scopes and ticking Create PATCHes the union once', async ({ page }) => {
    test.setTimeout(60000);
    const device = seededPhoneDevice();
    await routeSetupBase(page, { authDevices: [device], remoteDevices: [device] });
    const writer = await installDeviceScopeWriter(page, [device]);

    await openCTM(page);
    await page.goto(`${getBaseURL()}/index.html#setup&tab=access`);
    await page.waitForSelector('#setup-panel.active');
    await openAccessCard(page, 'phones');

    await expect(page.locator('#setup-device-list .setup-device-row')).toHaveCount(1);
    const row = page.locator('#setup-device-list .setup-device-row').first();
    await expect(row).toHaveAttribute('data-device-id', 'device_scope_1');
    // The boxes match the token's scopes (read+respond).
    await expect(row.locator('[data-device-row-scope="read"]')).toBeChecked();
    await expect(row.locator('[data-device-row-scope="respond"]')).toBeChecked();
    await expect(row.locator('[data-device-row-scope="create"]')).not.toBeChecked();
    await expect(row.locator('[data-device-row-scope="admin"]')).not.toBeChecked();

    // One PATCH with the union, then the row re-renders from the reloaded list.
    await row.locator('[data-device-row-scope="create"]').check();
    await expect.poll(() => writer.requests()).toBe(1);
    expect(writer.lastPayload()).toEqual({ scopes: ['read', 'respond', 'create'] });
    await expect(row.locator('[data-device-row-scope="read"]')).toBeChecked();
    await expect(row.locator('[data-device-row-scope="respond"]')).toBeChecked();
    await expect(row.locator('[data-device-row-scope="create"]')).toBeChecked();
    await expect(row.locator('[data-device-row-scope="admin"]')).not.toBeChecked();
  });

  test('Admin ticks every scope and sends them; unticking Respond drops only it', async ({ page }) => {
    test.setTimeout(60000);
    const alpha = seededPhoneDevice({ id: 'device_alpha', label: 'Phone Alpha', scopes: ['read', 'respond'] });
    const beta = seededPhoneDevice({ id: 'device_beta', label: 'Phone Beta', scopes: ['read', 'respond', 'create'] });
    await routeSetupBase(page, { authDevices: [alpha, beta], remoteDevices: [alpha, beta] });
    const writer = await installDeviceScopeWriter(page, [alpha, beta]);

    await openCTM(page);
    await page.goto(`${getBaseURL()}/index.html#setup&tab=access`);
    await page.waitForSelector('#setup-panel.active');
    await openAccessCard(page, 'phones');

    const rowAlpha = page.locator('#setup-device-list .setup-device-row[data-device-id="device_alpha"]');
    const rowBeta = page.locator('#setup-device-list .setup-device-row[data-device-id="device_beta"]');

    // Admin implies all four (the pairing card's rule), and all four are sent.
    await rowAlpha.locator('[data-device-row-scope="admin"]').check();
    await expect.poll(() => writer.requests()).toBe(1);
    expect(writer.lastPayload()).toEqual({ scopes: ['read', 'respond', 'create', 'admin'] });
    await expect(rowAlpha.locator('[data-device-row-scope="read"]')).toBeChecked();
    await expect(rowAlpha.locator('[data-device-row-scope="respond"]')).toBeChecked();
    await expect(rowAlpha.locator('[data-device-row-scope="create"]')).toBeChecked();
    await expect(rowAlpha.locator('[data-device-row-scope="admin"]')).toBeChecked();

    // Unticking Respond on a non-admin row sends the list without respond.
    await rowBeta.locator('[data-device-row-scope="respond"]').uncheck();
    await expect.poll(() => writer.requests()).toBe(2);
    expect(writer.lastPayload()).toEqual({ scopes: ['read', 'create'] });
    await expect(rowBeta.locator('[data-device-row-scope="respond"]')).not.toBeChecked();
    await expect(rowBeta.locator('[data-device-row-scope="read"]')).toBeChecked();
    await expect(rowBeta.locator('[data-device-row-scope="create"]')).toBeChecked();
  });

  test('a refused PATCH shows the device error line and the row reverts to server state', async ({ page }) => {
    test.setTimeout(60000);
    const device = seededPhoneDevice({ id: 'device_scope_fail' });
    await routeSetupBase(page, { authDevices: [device], remoteDevices: [device] });
    const writer = await installDeviceScopeWriter(page, [device]);

    await openCTM(page);
    await page.goto(`${getBaseURL()}/index.html#setup&tab=access`);
    await page.waitForSelector('#setup-panel.active');
    await openAccessCard(page, 'phones');

    const row = page.locator('#setup-device-list .setup-device-row').first();
    await expect(row.locator('[data-device-row-scope="create"]')).not.toBeChecked();

    writer.failNext();
    await row.locator('[data-device-row-scope="create"]').check();
    await expect.poll(() => writer.requests()).toBe(1);
    await expect(page.locator('#setup-device-err')).toContainText('device_update_failed');
    // The rejected change is not left on screen: the reloaded list is the server's truth.
    await expect(row.locator('[data-device-row-scope="read"]')).toBeChecked();
    await expect(row.locator('[data-device-row-scope="respond"]')).toBeChecked();
    await expect(row.locator('[data-device-row-scope="create"]')).not.toBeChecked();
    await expect(row.locator('[data-device-row-scope="admin"]')).not.toBeChecked();
  });
});
