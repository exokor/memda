// @ts-check
// The phone shows the SAME update notice the desktop banner does (public/index.html
// showUpdateBanner), from the server's own strictly-newer gate on GET /api/updates/check, and applies
// through the phone's existing passkey step-up (POST /api/updates/apply).
//
// Setup mirrors mobile-status-parity.spec.js: a catch-all /api/** mock plus the routes the phone's
// private scope needs, then the two update routes the notice owns.

const { test, expect } = require('@playwright/test');
const { getBaseURL, installRenderIsolation } = require('../helpers/terminal-helpers');
installRenderIsolation(test);

async function json(route, body, status = 200) {
  await route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });
}

const AUTH = {
  authenticated: true,
  isLoopback: false,
  deviceId: 'device_phone',
  tokenLabel: 'Owner iPhone',
  scopes: ['read', 'respond', 'create'],
  stepUpFresh: false,
  source: 'device-token',
};

async function routeApi(page, options = {}) {
  const state = {
    check: options.check || { updateAvailable: true, currentVersion: '0.10.5', latestVersion: '0.10.6' },
    checkRequests: 0,
    applyRequests: 0,
  };
  await page.addInitScript(() => {
    window.__CTM_MOBILE_TEST_DISABLE_SW = true;
    window.__CTM_MOBILE_TEST_DISABLE_WS = true;
  });
  await page.route('**/api/**', (route) => json(route, {}));
  await page.route('**/api/auth/me', (route) => json(route, { auth: { ...AUTH } }));
  await page.route('**/api/instance/manifest', (route) => json(route, {
    ok: true, instanceId: 'ctm_test', identity: { instanceId: 'ctm_test' },
  }));
  await page.route('**/api/auth/identity', (route) => json(route, {
    ok: true,
    auth: { ...AUTH },
    manifest: { ok: true, instanceId: 'ctm_test', identity: { instanceId: 'ctm_test' } },
  }));
  await page.route('**/api/auth/ws-ticket', (route) => json(route, { ok: true, ticket: 'ticket-phone', expiresAt: Date.now() + 30_000 }));
  await page.route('**/api/sessions/standup**', (route) => json(route, {
    generatedAt: new Date().toISOString(), counts: { total: 0 }, lanes: [], sessions: [],
  }));
  await page.route('**/api/session/prompts**', (route) => json(route, {
    sessionId: 's', source: 'test', prompts: [], count: 0, cacheAvailable: true, cacheFresh: true, stale: false,
  }));
  await page.route('**/api/projects', (route) => json(route, []));
  await page.route('**/api/updates/check', (route) => {
    state.checkRequests += 1;
    return json(route, { ...state.check });
  });
  await page.route('**/api/updates/apply', (route) => {
    state.applyRequests += 1;
    return json(route, { ok: true });
  });
  return state;
}

// The module's install-time check can land before the phone's private scope is verified, so wait for
// readiness and then drive the visibility path: the FIRST visibility-driven re-check is never throttled
// (the 10-minute window only bounds repeats), so this is deterministic, not a race.
async function driveAfterLoad(page) {
  await page.waitForFunction(() => !!window.__CTM_MOBILE_TEST__);
  await expect.poll(() => page.evaluate(() => window.__CTM_MOBILE_TEST__?.privateStateSnapshot?.().ready === true)).toBe(true);
  await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
}

async function openPhone(page, options = {}) {
  await page.setViewportSize({ width: 390, height: 844 });
  const state = await routeApi(page, options);
  await page.goto(`${getBaseURL()}/m/`, { waitUntil: 'domcontentloaded' });
  await driveAfterLoad(page);
  return state;
}

async function reloadPhone(page) {
  await page.reload({ waitUntil: 'domcontentloaded' });
  await driveAfterLoad(page);
}

const notice = (page) => page.locator('#update-notice-host .update-notice');

test.describe('Phone update notice', () => {
  test('the notice renders the server versions it was handed', async ({ page }) => {
    const state = await openPhone(page);
    const el = notice(page);
    await expect(el).toBeVisible();
    await expect(el.locator('.update-notice-text')).toHaveText('Update available: v0.10.5 → v0.10.6');
    await expect(el).toHaveAttribute('role', 'status');
    await expect(el.locator('[data-update-apply]')).toHaveText('Update');
    await expect(el.locator('[data-update-later]')).toHaveText('Later');
    expect(state.checkRequests).toBeGreaterThanOrEqual(1);
    expect(state.applyRequests).toBe(0);
  });

  test('updateAvailable:false renders no notice at all', async ({ page }) => {
    await openPhone(page, { check: { updateAvailable: false, currentVersion: '0.10.5', latestVersion: '0.10.6' } });
    await expect(notice(page)).toHaveCount(0);
    await expect(page.locator('#update-notice-host')).toBeEmpty();
  });

  test('the notice is text, never markup, even when the version string is hostile', async ({ page }) => {
    await openPhone(page, { check: { updateAvailable: true, currentVersion: '0.10.5', latestVersion: '<img src=x onerror=1>' } });
    const el = notice(page);
    await expect(el.locator('.update-notice-text')).toHaveText('Update available: v0.10.5 → v<img src=x onerror=1>');
    await expect(el.locator('img, script, iframe')).toHaveCount(0);
  });

  test('Later hides the notice for that latestVersion only', async ({ page }) => {
    const state = await openPhone(page);
    await notice(page).locator('[data-update-later]').click();
    await expect(notice(page)).toHaveCount(0);
    expect(await page.evaluate(() => localStorage.getItem('ctm.m.updateDismissed'))).toBe('0.10.6');

    // Same latestVersion after a reload: still hidden, and nothing is applied.
    await reloadPhone(page);
    await expect(notice(page)).toHaveCount(0);
    expect(state.applyRequests).toBe(0);

    // A newer release overrides the remembered dismissal.
    state.check = { updateAvailable: true, currentVersion: '0.10.6', latestVersion: '0.10.7' };
    await reloadPhone(page);
    await expect(notice(page).locator('.update-notice-text')).toHaveText('Update available: v0.10.6 → v0.10.7');
  });

  // Step-up was removed: Update is one tap and runs its own POST — no passkey sheet.
  test('Update applies in one tap with no passkey step-up sheet', async ({ page }) => {
    const state = await openPhone(page);
    await notice(page).locator('[data-update-apply]').click();
    await expect(page.locator('#stepup-sheet')).toBeHidden();
    await expect.poll(() => state.applyRequests).toBe(1);
    await expect(notice(page).locator('.update-notice-text')).toHaveText('Updating… CTM restarts when done.');
  });

  test('a throwing localStorage still hides the notice on Later', async ({ page }) => {
    await page.addInitScript(() => {
      const original = Storage.prototype.setItem;
      Storage.prototype.setItem = function setItem(key, value) {
        if (key === 'ctm.m.updateDismissed') throw new Error('QuotaExceededError');
        return original.call(this, key, value);
      };
    });
    await openPhone(page);
    await expect(notice(page)).toBeVisible();
    await notice(page).locator('[data-update-later]').click();
    await expect(notice(page)).toHaveCount(0);
  });
});
