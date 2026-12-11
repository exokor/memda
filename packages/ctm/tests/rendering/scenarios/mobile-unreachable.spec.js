// @ts-check
//
// The incident this pins: with the box's relay tunnel down, the relay edge closes the TCP
// connection with no HTTP response, so fetch('/api/auth/me') rejects with a TypeError and no
// `.status`. The phone rendered that as an AUTH claim ("CTM is reconnecting this phone…") over a
// "Retry identity check" button that repainted nothing. Here the identity read is refused at the
// transport level (`route.abort('connectionrefused')`) and the page must say what is actually true
// — "Can't reach <host>" — with a Try again button that shows its work and always lands on an
// outcome. The real auth-retry copy stays byte-identical for a server that DOES answer.
//
// Harness: same shape as mobile-cross-box-review.spec.js (390x844, the harness's own dev CTM on a
// leased port, mocked auth/WS + SW disabled). Never the primary instance.
const { test, expect } = require('@playwright/test');
const { getBaseURL, installRenderIsolation } = require('../helpers/terminal-helpers');
installRenderIsolation(test);

async function json(route, body, status = 200) {
  await route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });
}

const AUTH = { authenticated: true, isLoopback: false, deviceId: 'device_phone', tokenLabel: 'Owner iPhone', scopes: ['read', 'respond', 'create'], stepUpFresh: true, source: 'device-token' };

/**
 * Boots the phone shell. `unreachable: true` refuses the identity read the way the relay edge refuses
 * an offline tenant (TCP close, no HTTP response at all); `retryAuthCode` answers a real 503 retry
 * code instead. `authDelayMs` keeps the refused read pending long enough to observe the checking state.
 */
async function boot(page, options = {}) {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.addInitScript(() => {
    window.__CTM_MOBILE_TEST_DISABLE_SW = true;
    window.__CTM_MOBILE_TEST_DISABLE_WS = true;
  });
  await page.route('**/api/**', (route) => json(route, {}));
  await page.route('**/api/auth/me', async (route) => {
    if (options.authDelayMs) await new Promise((resolve) => setTimeout(resolve, options.authDelayMs));
    if (options.unreachable) return route.abort('connectionrefused');
    if (options.retryAuthCode) {
      return json(route, { error: 'unauthorized', auth_error: options.retryAuthCode, retryable: true }, 503);
    }
    return json(route, { auth: AUTH });
  });
  await page.route('**/api/instance/manifest', (route) => json(route, { ok: true, instanceId: 'ctm_test', identity: { instanceId: 'ctm_test' } }));
  await page.goto(`${getBaseURL()}/m/`, { waitUntil: 'domcontentloaded' });
}

const retryButton = (page) => page.locator('#status-content [data-private-scope-retry]').first();
const statusText = (page) => page.locator('#status-body');

test.describe('Mobile reachability notice (an unreachable host is not an auth problem)', () => {
  test('a transport failure says "Can\'t reach <host>" and never claims an auth problem', async ({ page }) => {
    await boot(page, { unreachable: true });
    const notice = statusText(page);
    await expect(notice).toContainText("Can't reach");
    await expect(notice).toContainText(`Can't reach ${new URL(getBaseURL()).host}`);
    await expect(notice).toContainText('This computer or its relay connection is offline.');
    await expect(notice).not.toContainText('reconnecting this phone');
    await expect(notice).not.toContainText('Retry identity check');
    // Before any explicit check there is no last-check line, and the button is live.
    await expect(notice).not.toContainText('Last check');
    await expect(retryButton(page)).toHaveText('Try again');
    await expect(retryButton(page)).toBeEnabled();
  });

  test('Try again shows a disabled Checking… then a Last check line, and re-stamps on the next click', async ({ page }) => {
    await boot(page, { unreachable: true, authDelayMs: 700 });
    const notice = statusText(page);
    await expect(notice).toContainText("Can't reach");

    await retryButton(page).click();
    // The checking state is painted BEFORE the await, so the phone never looks idle mid-check.
    await expect(retryButton(page)).toHaveText('Checking…');
    await expect(retryButton(page)).toBeDisabled();
    await expect(retryButton(page)).toHaveAttribute('aria-busy', 'true');

    // …and the outcome always lands, even though the check failed.
    await expect(notice).toContainText('Last check');
    await expect(notice).toContainText('no answer');
    await expect(retryButton(page)).toHaveText('Try again');
    await expect(retryButton(page)).toBeEnabled();
    // A second click runs a second check: the button cycles through Checking… again and the outcome
    // lands again (a causal barrier on the state itself, never a wall-clock delay).
    await retryButton(page).click();
    await expect(retryButton(page)).toHaveText('Checking…');
    await expect(retryButton(page)).toHaveText('Try again');
    await expect(notice).toContainText('Last check');
  });

  test('a server that answers a real retry code keeps today\'s auth-recovery copy exactly', async ({ page }) => {
    await boot(page, { retryAuthCode: 'device_token_lookup_failed' });
    const notice = statusText(page);
    await expect(notice).toContainText('CTM is reconnecting this phone.');
    await expect(notice).toContainText('Your pairing is kept, and CTM will retry automatically.');
    await expect(retryButton(page)).toHaveText('Retry identity check');
    await expect(notice).not.toContainText("Can't reach");
    await expect(notice).not.toContainText('Try again');
  });
});
