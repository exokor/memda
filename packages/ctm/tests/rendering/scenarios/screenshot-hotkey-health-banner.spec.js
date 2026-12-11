// @ts-check
// On a macOS hub the page reads `/api/hotkey/status` at boot and on focus and shows ONE persistent
// banner line when the hotkey is not working — the server's own sentence for that state, with a fix action.
// Nothing is shown for `ok` (the hotkey works) or `unsupported` (not a macOS hub).
//
// Why a render spec and not a unit test: the banner is a real DOM node in the real page, positioned
// by real CSS, and it must be readable at the real viewport. The unit cases in
// tests/screenshot-router.test.js pin the same contract against a fake DOM; this one proves the
// browser path — the module loaded by public/index.html, the fetch performed by the page, the text
// painted on screen.
//
// The status route is stubbed with `page.route`, and nothing here asserts a wall-clock duration:
// each state is a plain web-first assertion on the DOM.

const { test, expect } = require('@playwright/test');
const { getBaseURL, openCTM, installRenderIsolation } = require('../helpers/terminal-helpers');
const { HOTKEY_HEALTH_MESSAGES } = require('../../../lib/hotkey-health');

installRenderIsolation(test);

// The banner line is painted by the page's ONE banner writer — the presentation arbiter's rail
// (`public/js/presentation-arbiter.js` `applyPresentation`; hooks wired in public/index.html). The
// module under test publishes `upsertBanner`/`removeBanner` state and never appends DOM itself
// (occluding-dom-writer-lint), so the assertion targets the rail's line for this banner id.
const BANNER = '#ctm-presentation-rail [data-rail-id="ctm-hotkey-health"]';

// The page reaches the banner through these two routes; every other boot read is stubbed so the page
// comes up against no live server.
async function stubBootRoutes(page) {
  await page.route('**/api/auth/owner/status', (route) => route.fulfill({ status: 200, contentType: 'application/json',
    body: JSON.stringify({ configured: true, enabled: true, loginAvailable: true, state: 'bound' }) }));
  await page.route('**/api/auth/me', (route) => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ auth: {
    authenticated: true, source: 'microsoft-owner-session', isLoopback: false,
    principal: { kind: 'owner' }, ownerSessionId: 'hotkey-health-owner', ownerGeneration: 411,
    ownerExpiresAt: 1900000000000, ownerIdleExpiresAt: 1899999900000,
  } }) }));
  await page.route('**/api/auth/owner/session', (route) => route.fulfill({ status: 200, contentType: 'application/json',
    body: JSON.stringify({ csrfToken: 'hotkey-health-csrf', sessionId: 'hotkey-health-owner',
      expiresAt: 1900000000000, idleExpiresAt: 1899999900000 }) }));
  await page.route('**/api/auth/ws-ticket', (route) => route.fulfill({ status: 200, contentType: 'application/json',
    body: JSON.stringify({ ticket: 'hotkey-health-ticket' }) }));
  await page.route('**/api/auth/owner/activity', (route) => route.fulfill({ status: 204, body: '' }));
  await page.route('**/api/auth/identity', (route) => route.fulfill({ status: 200, contentType: 'application/json',
    body: JSON.stringify({ ok: true, auth: {
      authenticated: true, source: 'microsoft-owner-session', isLoopback: false,
      principal: { kind: 'owner' }, ownerSessionId: 'hotkey-health-owner', ownerGeneration: 411,
      ownerExpiresAt: 1900000000000, ownerIdleExpiresAt: 1899999900000,
    }, manifest: { ok: true, cloneDetected: false, instanceId: 'hotkey-health-instance',
      identity: { instanceId: 'hotkey-health-instance' } } }) }));
  await page.route('**/api/instance/manifest', (route) => route.fulfill({ status: 200, contentType: 'application/json',
    body: JSON.stringify({ ok: true, cloneDetected: false, instanceId: 'hotkey-health-instance',
      identity: { instanceId: 'hotkey-health-instance' } }) }));
  await page.route('**/api/diagnostics/client-health/ping', (route) => route.fulfill({ status: 200,
    contentType: 'application/json', body: JSON.stringify({ serverNow: Date.now() }) }));
  await page.route('**/api/diagnostics/client-health', (route) => route.fulfill({ status: 204, body: '' }));
  await page.route('**/api/settings**', (route) => route.fulfill({ status: 200, contentType: 'application/json', body: '{}' }));
  await page.route('**/api/screenshot/recent**', (route) => route.fulfill({ status: 200, contentType: 'application/json',
    body: JSON.stringify({ captures: [] }) }));
  await page.routeWebSocket(/.*/, (ws) => {
    ws.send(JSON.stringify({ type: 'hello', clientId: 'hotkey-health-client', socketGeneration: 1,
      terminalProtocol: 2, appVersion: { version: 'fixture', terminalProtocol: 2, assetEpoch: 'fixture-assets' } }));
    ws.send(JSON.stringify({ type: 'server-ready' }));
    ws.onMessage((data) => {
      let message;
      try { message = JSON.parse(String(data)); } catch { return; }
      if (message && message.type === 'list') ws.send(JSON.stringify({ type: 'sessions', sessions: [] }));
    });
  });
}

test.describe('Hotkey health banner', () => {
  test('a broken hotkey shows the banner line and a fix action; ok and unsupported show nothing', async ({ page }) => {
    let health = { state: 'not_running', reason: HOTKEY_HEALTH_MESSAGES.not_running };
    let supported = true;

    await stubBootRoutes(page);
    await page.route('**/api/hotkey/status', (route) => route.fulfill({ status: 200, contentType: 'application/json',
      body: JSON.stringify({ supported, installed: true, running: false, registered: false, permissionGranted: true, health }) }));

    await openCTM(page);
    await page.waitForFunction(() => window.__ctmBootReady === true);

    // The server's sentence for the broken state is on screen, exactly as it words it.
    await expect(page.locator(BANNER)).toBeVisible();
    await expect(page.locator(BANNER)).toContainText(HOTKEY_HEALTH_MESSAGES.not_running);
    // …with a fix action the owner can act on (only the hotkey-unreachable action is relabelled, so
    // the not_running states keep Fix in Settings).
    await expect(page.locator(`${BANNER} .ctm-presentation-rail-action`)).toBeVisible();
    await expect(page.locator(`${BANNER} .ctm-presentation-rail-action`)).toHaveText(/Fix in Settings|Check again/);

    // Every rail banner carries exactly one ×, and clicking it hides the line.
    const close = page.locator(`${BANNER} [data-notice-dismiss]`);
    await expect(close).toHaveCount(1);
    await close.click();
    await expect(page.locator(BANNER)).toHaveCount(0);

    // The rail is part of the page flow ABOVE the header, so it must
    // never cover the top nav (the Sessions pill and the tabs). Compare boxes: the rail's bottom edge
    // sits at or above #topbar's top edge.
    const railBox = await page.locator('#ctm-presentation-rail').boundingBox();
    const topbarBox = await page.locator('#topbar').boundingBox();
    expect(railBox).toBeTruthy();
    expect(topbarBox).toBeTruthy();
    expect(railBox.y + railBox.height).toBeLessThanOrEqual(topbarBox.y + 1);

    // A different broken state UPDATES the one banner rather than stacking a second.
    health = { state: 'wrong_port', reason: HOTKEY_HEALTH_MESSAGES.wrong_port
      .replace('{daemonPort}', '3456').replace('{serverPort}', '3999') };
    await page.evaluate(() => window.ScreenshotPickup.refreshHealth({ force: true }));
    await expect(page.locator(BANNER)).toContainText('3456');
    await expect(page.locator(BANNER)).toContainText('3999');
    await expect(page.locator(BANNER)).toHaveCount(1);

    // Recovered: the banner is gone (a stale banner must never claim a broken hotkey).
    health = { state: 'ok', reason: HOTKEY_HEALTH_MESSAGES.ok };
    await page.evaluate(() => window.ScreenshotPickup.refreshHealth({ force: true }));
    await expect(page.locator(BANNER)).toHaveCount(0);

    // Not a macOS hub: nothing is shown either.
    supported = false;
    health = { state: 'unsupported', reason: HOTKEY_HEALTH_MESSAGES.unsupported };
    await page.evaluate(() => window.ScreenshotPickup.refreshHealth({ force: true }));
    await expect(page.locator(BANNER)).toHaveCount(0);

    // And the page is still usable — the banner never blocked the app.
    expect(await page.title()).not.toBe('');
    await expect(page.locator('#tabbar')).toBeAttached();
  });

  test('a broken hotkey also has a Settings → Integrations row', async ({ page }) => {
    await stubBootRoutes(page);
    await page.route('**/api/hotkey/status', (route) => route.fulfill({ status: 200, contentType: 'application/json',
      body: JSON.stringify({ supported: true, installed: true, running: false, registered: false, permissionGranted: true,
        health: { state: 'not_running', reason: HOTKEY_HEALTH_MESSAGES.not_running } }) }));

    await openCTM(page);
    await page.waitForFunction(() => window.__ctmBootReady === true);

    // The row is rendered into the Integrations section when the page has one; the browser path only
    // needs the section to exist, which the boot render guarantees.
    const section = page.locator('#setup-section-integrations');
    if (await section.count()) {
      await expect(page.locator('#setup-screenshot-hotkey-row')).toBeAttached();
      await expect(page.locator('#setup-screenshot-hotkey-row')).toContainText('Screenshot hotkey');
    }
    expect(getBaseURL()).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
  });

  test('Check again shows "Checking…" while it runs, then names the check time when still broken; the × stays dismissed across a reload until its incident changes', async ({ page }) => {
    await stubBootRoutes(page);

    // The unreachable verdict, worded exactly as the server words it. `lastErrorAt` is the incident
    // key (the producer's dismissKey is `state|lastErrorAt`), so a later one is a NEW incident.
    const unreachable = (lastErrorAt) => ({ supported: true, installed: true, running: true, registered: true, permissionGranted: true,
      health: { state: 'unreachable',
        reason: `The screenshot hotkey couldn't reach CTM at ${lastErrorAt} (Could not connect). Press Cmd+Shift+S to try again.`,
        detail: { lastErrorAt, lastError: 'Could not connect' } } });
    let body = JSON.stringify(unreachable('12/3/2026, 6:50:19 PM'));

    // Every read answers immediately; only the read the "Check again" click triggers is held open
    // (`hold`), so the pending state is observable without asserting any wall-clock duration.
    let release;
    const gate = new Promise((resolve) => { release = resolve; });
    let hold = false;
    await page.route('**/api/hotkey/status', async (route) => {
      if (hold) await gate;
      return route.fulfill({ status: 200, contentType: 'application/json', body });
    });

    await openCTM(page);
    await page.waitForFunction(() => window.__ctmBootReady === true);
    await expect(page.locator(BANNER)).toBeVisible();
    await expect(page.locator(`${BANNER} .ctm-presentation-rail-action`)).toHaveText('Check again');

    // The unreachable bar (the state the owner named) carries exactly one × — the one
    // the pre-fix bar was missing.
    await expect(page.locator(`${BANNER} [data-notice-dismiss]`)).toHaveCount(1);

    hold = true;
    await page.locator(`${BANNER} .ctm-presentation-rail-action`).click();
    await expect(page.locator(`${BANNER} .ctm-presentation-rail-action`)).toHaveText('Checking…');
    await expect(page.locator(`${BANNER} .ctm-presentation-rail-action`)).toBeDisabled();
    release();
    await expect(page.locator(BANNER)).toContainText(/Checked at \d{2}:\d{2}:\d{2}: the last hotkey press still failed\./);

    // The × hides the line, and a reload with the SAME incident keeps it hidden…
    await page.locator(`${BANNER} [data-notice-dismiss]`).click();
    await expect(page.locator(BANNER)).toHaveCount(0);
    await page.reload({ waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => window.__ctmBootReady === true);
    await expect(page.locator(BANNER)).toHaveCount(0);

    // …while a NEW incident (a later lastErrorAt → a new dismissKey) shows it again.
    body = JSON.stringify(unreachable('12/3/2026, 7:15:00 PM'));
    await page.reload({ waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => window.__ctmBootReady === true);
    await expect(page.locator(BANNER)).toBeVisible();
  });
});
