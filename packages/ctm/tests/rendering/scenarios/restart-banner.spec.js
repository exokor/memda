'use strict';

// single-owner #restart-banner — one header element for every
// restart/reload fact (Memda code-stale, Memda schema-ahead, CTM
// backend-restart-required, CTM reload-required, terminal protocol
// mismatch), driven by RestartBannerPolicy.decideRestartBanner(). Seeded via
// page.route on /api/services/status, the same injected-state pattern
// models-gateways.spec.js uses — a pure render check, no live Memda daemon
// involved. See restart-banner-consolidation.

const { test, expect } = require('@playwright/test');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { getBaseURL, openCTM, restartServer, installRenderIsolation } = require('../helpers/terminal-helpers');
const { getServerInfo } = require('../helpers/dev-server');
installRenderIsolation(test);

function baseServicesStatus(memdaExtra = {}) {
  return {
    ctm: { running: true, pid: 1234, uptime: 100, started_at: new Date().toISOString() },
    memda: {
      running: true,
      pid: 5678,
      uptime: 200,
      started_at: new Date().toISOString(),
      code: null,
      schema: null,
      ...memdaExtra,
    },
    golden_signals: null,
    global_banner: null,
    restart_gate: { ctm: { allowed: true, blockers: [] }, memda: { allowed: true, blockers: [] }, last_restart: null }, // an allowing gate
  };
}

async function seedServicesStatus(page, body) {
  await page.route('**/api/services/status**', async (route) => {
    await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(body) });
  });
}

test.describe('single-owner restart/reload header banner', () => {
  test('schema ahead of code names both versions and its action fires the attributed restart fetch', { tag: '@smoke' }, async ({ page }) => {
    await seedServicesStatus(page, baseServicesStatus({
      code: { bootSha: 'a'.repeat(40), headSha: 'a'.repeat(40), stale: false },
      schema: { version: 63, targetVersion: 62, ahead: true },
    }));
    await openCTM(page);
    await page.evaluate(() => pollServiceStatus());

    const banner = page.locator('#restart-banner');
    await expect(banner).toBeVisible();
    await expect(page.locator('#restart-banner-msg')).toHaveText('Memda schema ahead of code (db 63 > code 62)');

    // The menu item reuses the SAME restart fetch the services-menu Restart button
    // uses (svcAction('memda','restart')) — intercept it so it never reaches
    // any server, and confirm() the browser dialog the button triggers.
    let restartCalled = false;
    await page.route('**/api/restart/memda**', async (route) => {
      restartCalled = true;
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ok: true, message: 'Memda restarting...' }) });
    });
    page.once('dialog', (dialog) => dialog.accept());
    await banner.locator('#restart-banner-restart-caret').click();
    await expect(banner.locator('#restart-banner-restart-memda')).toBeVisible();
    await banner.locator('#restart-banner-restart-memda').click();
    await expect.poll(() => restartCalled).toBe(true);
    // The item closes the menu before acting.
    await expect(banner.locator('#restart-banner-restart-menu')).toBeHidden();
  });

  test('code stale names both short shas', { tag: '@smoke' }, async ({ page }) => {
    const bootSha = '1111111111111111111111111111111111111111';
    const headSha = '2222222222222222222222222222222222222222';
    await seedServicesStatus(page, baseServicesStatus({
      code: { bootSha, headSha, stale: true },
      schema: { version: 63, targetVersion: 63, ahead: false },
    }));
    await openCTM(page);
    await page.evaluate(() => pollServiceStatus());

    const banner = page.locator('#restart-banner');
    await expect(banner).toBeVisible();
    await expect(page.locator('#restart-banner-msg')).toHaveText('Memda code 1111111 → 2222222');
  });

  test('healthy code/schema hides the banner', { tag: '@smoke' }, async ({ page }) => {
    await seedServicesStatus(page, baseServicesStatus({
      code: { bootSha: 'a'.repeat(40), headSha: 'a'.repeat(40), stale: false },
      schema: { version: 63, targetVersion: 63, ahead: false },
    }));
    await openCTM(page);
    await page.evaluate(() => pollServiceStatus());

    await expect(page.locator('#restart-banner')).toBeHidden();
  });

  test('code-stale + backend-restart-required combine into one banner with the restart group', { tag: '@smoke' }, async ({ page }) => {
    const bootSha = '1111111111111111111111111111111111111111';
    const headSha = '2222222222222222222222222222222222222222';
    await seedServicesStatus(page, baseServicesStatus({
      code: { bootSha, headSha, stale: true },
      schema: { version: 63, targetVersion: 63, ahead: false },
    }));
    await openCTM(page);
    await page.evaluate(() => {
      requestInstalledUpdateReload({
        server: { ...(_ctmState.appRuntime.loaded || {}), buildId: 'bbbbbbbbb', backendRestartRequired: true },
        reason: 'backend-restart-required',
      });
      pollServiceStatus();
    });

    await expect(page.locator('#memda-restart-banner, #app-reload-banner')).toHaveCount(0);
    const banner = page.locator('#restart-banner');
    await expect(banner).toBeVisible();
    await expect(page.locator('#restart-banner-msg')).toHaveText('Memda code 1111111 → 2222222 · CTM backend restart required');
    await expect(page.locator('#restart-banner-memda')).toHaveCount(0);
    await expect(page.locator('#restart-banner-reload')).toBeHidden();
    // ONE split-button group: default "Restart" + caret; the menu holds the two scoped restarts.
    await expect(page.locator('#restart-banner-restart')).toBeVisible();
    await expect(page.locator('#restart-banner-restart')).toHaveText('Restart');
    await expect(page.locator('#restart-banner-restart-caret')).toBeVisible();
    await expect(page.locator('#restart-banner-restart-menu')).toBeHidden();
    await expect(page.locator('#restart-banner-dismiss')).toBeVisible();

    await page.locator('#restart-banner-restart-caret').click();
    await expect(page.locator('#restart-banner-restart-menu')).toBeVisible();
    await expect(page.locator('#restart-banner-restart-ctm')).toHaveText('Restart CTM');
    await expect(page.locator('#restart-banner-restart-memda')).toHaveText('Restart Memda');
    await expect(page.locator('#restart-banner-restart-caret')).toHaveAttribute('aria-expanded', 'true');

    // A mousedown anywhere outside the group closes it; the banner itself stays.
    await page.locator('#restart-banner-msg').click();
    await expect(page.locator('#restart-banner-restart-menu')).toBeHidden();
    await expect(page.locator('#restart-banner-restart-caret')).toHaveAttribute('aria-expanded', 'false');
    await expect(banner).toBeVisible();
  });

  test('banner never wraps and stays within a single header row at two viewport sizes', { tag: '@smoke' }, async ({ page }) => {
    const bootSha = '1111111111111111111111111111111111111111';
    const headSha = '2222222222222222222222222222222222222222';
    await seedServicesStatus(page, baseServicesStatus({
      code: { bootSha, headSha, stale: true },
      schema: { version: 63, targetVersion: 63, ahead: false },
    }));
    await openCTM(page);
    await page.evaluate(() => {
      requestInstalledUpdateReload({
        server: { ...(_ctmState.appRuntime.loaded || {}), buildId: 'bbbbbbbbb', backendRestartRequired: true },
        reason: 'backend-restart-required',
      });
      pollServiceStatus();
    });
    await expect(page.locator('#restart-banner')).toBeVisible();

    for (const size of [{ width: 1280, height: 800 }, { width: 800, height: 600 }]) {
      await page.setViewportSize(size);
      const metrics = await page.locator('#restart-banner').evaluate((el) => ({
        offsetHeight: el.offsetHeight,
        scrollHeight: el.scrollHeight,
        clientHeight: el.clientHeight,
      }));
      expect(metrics.offsetHeight).toBeLessThanOrEqual(34);
      expect(metrics.scrollHeight).toBe(metrics.clientHeight);
    }
  });

  test('dismiss is per-fingerprint and UI-only (never writes state.appRuntime)', { tag: '@smoke' }, async ({ page }) => {
    const bootSha = '1111111111111111111111111111111111111111';
    const headSha = '2222222222222222222222222222222222222222';
    await seedServicesStatus(page, baseServicesStatus({
      code: { bootSha, headSha, stale: true },
      schema: { version: 63, targetVersion: 63, ahead: false },
    }));
    await openCTM(page);
    await page.evaluate(() => {
      requestInstalledUpdateReload({
        server: { ...(_ctmState.appRuntime.loaded || {}), buildId: 'bbbbbbbbb', backendRestartRequired: true },
        reason: 'backend-restart-required',
      });
      pollServiceStatus();
    });
    await expect(page.locator('#restart-banner')).toBeVisible();

    await page.locator('#restart-banner-dismiss').click();
    await expect(page.locator('#restart-banner')).toBeHidden();
    const reloadRequiredStillTrue = await page.evaluate(() => window._ctmState.appRuntime.reloadRequired);
    expect(reloadRequiredStillTrue).toBe(true);

    const [dismissedKey, fingerprint] = await page.evaluate(() => [
      localStorage.getItem('ctm.restartBannerDismissed'),
      document.getElementById('restart-banner').dataset.fingerprint,
    ]);
    expect(dismissedKey).toBe(fingerprint);

    await page.evaluate(() => pollServiceStatus());
    await expect(page.locator('#restart-banner')).toBeHidden();

    const newHeadSha = '3'.repeat(40);
    await seedServicesStatus(page, baseServicesStatus({
      code: { bootSha, headSha: newHeadSha, stale: true },
      schema: { version: 63, targetVersion: 63, ahead: false },
    }));
    await page.evaluate(() => pollServiceStatus());
    await expect(page.locator('#restart-banner')).toBeVisible();
  });

  test('terminal protocol mismatch is blocking and cannot be dismissed', { tag: '@smoke' }, async ({ page }) => {
    await seedServicesStatus(page, baseServicesStatus());
    await openCTM(page);

    await page.evaluate(() => onTerminalProtocolIncompatible({ backendRestartRequired: false }));
    await expect(page.locator('#restart-banner')).toBeVisible();
    await expect(page.locator('#restart-banner-msg')).toHaveText('Terminal protocol mismatch — reload required');
    await expect(page.locator('#restart-banner-dismiss')).toBeHidden();
    // Blocking: a server restart cannot fix this tab's own stale JS, so the restart group
    // yields to a plain Reload that routes through reloadForInstalledUpdate('banner').
    await expect(page.locator('#restart-banner-restart-group')).toBeHidden();
    await expect(page.locator('#restart-banner-reload')).toBeVisible();
    await page.evaluate(() => { window.__ctmAppReload = (d) => { window.__reloadCalled = d; }; });
    await page.locator('#restart-banner-reload').click();
    expect(await page.evaluate(() => window.__reloadCalled && window.__reloadCalled.source)).toBe('banner');

    await page.evaluate(() => {
      const fingerprint = document.getElementById('restart-banner').dataset.fingerprint;
      localStorage.setItem('ctm.restartBannerDismissed', fingerprint);
      renderRestartBanner();
    });
    await expect(page.locator('#restart-banner')).toBeVisible();
  });

  test('default "Restart" routes through restartAll → the attributed /api/restart/ctm fetch', { tag: '@smoke' }, async ({ page }) => {
    await seedServicesStatus(page, baseServicesStatus());
    await openCTM(page);
    // A reload-only fact (interface installed, no backend change) still gets the same
    // group: a CTM restart reloads every tab, so it subsumes the former "Reload now".
    await page.evaluate(() => {
      requestInstalledUpdateReload({
        server: { ...(_ctmState.appRuntime.loaded || {}), buildId: 'bbbbbbbbb' },
        reason: 'app-updated',
      });
    });
    await expect(page.locator('#restart-banner-msg')).toHaveText('New CTM interface installed — reload to use it');
    await expect(page.locator('#restart-banner-restart')).toBeVisible();

    let restartUrl = null;
    // restartAll restarts Memda first, then CTM. The render server's Memda is a fake
    // that never answers a real restart, so the Memda leg is stubbed as well (and asserted).
    let memdaRestartUrl = null;
    await page.route('**/api/restart/memda**', async (route) => {
      memdaRestartUrl = route.request().url();
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ok: true }) });
    });
    await page.route('**/api/restart/ctm**', async (route) => {
      restartUrl = route.request().url();
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ok: true }) });
    });
    page.once('dialog', (dialog) => {
      expect(dialog.message()).toBe('Restart CTM server and Memda?');
      dialog.accept();
    });
    await page.locator('#restart-banner-restart').click();
    await expect.poll(() => restartUrl).not.toBeNull();
    expect(restartUrl).toContain('clientId=');
    expect(memdaRestartUrl).toContain('clientId=');
  });

  // The services-panel "Restart All" button
  // keeps the gate's confirmed override.
  // The change touches ONLY the CTM row beside it: the CTM row is now ALWAYS the plain "Restart" (its
  // blockers ride a warning line). While the gate refuses, "Restart All" reads "Restart All anyway…",
  // asks first with the policy's sentence, and its CTM leg carries the gate's ONE waiver
  // (abandon_backup=true; the removed unvalidated-boot waiver is replaced by the restart itself),
  // never force. A plain, enabled "Restart All" is never offered.
  test('services-panel "Restart All" follows the gate — "Restart All anyway…" sends the one waiver', { tag: '@smoke' }, async ({ page }) => {
    const body = baseServicesStatus();
    body.restart_gate = {
      ctm: { allowed: false, blockers: [{ code: 'backup_in_progress', deadline_at: '2026-11-29T21:30:00Z' }] },
      memda: { allowed: true, blockers: [] },
      last_restart: null,
    };
    await seedServicesStatus(page, body);
    await openCTM(page);
    await page.evaluate(() => { pollServiceStatus(); toggleAppMenu(); });

    // The CTM row is ALWAYS the plain "Restart"; its blockers are a warning
    // line (#svc-ctm-restart-note), never a gate. Only "Restart All" keeps the confirmed-override label.
    await expect(page.locator('#app-menu')).toBeVisible();
    await expect(page.locator('#svc-ctm-restart')).toHaveText('Restart');
    await expect(page.locator('#svc-restart-all')).toHaveText('Restart All anyway…');
    await expect(page.locator('#svc-ctm-restart-note')).toBeVisible();

    let ctmUrl = null;
    let memdaUrl = null;
    await page.route('**/api/restart/memda**', async (route) => {
      memdaUrl = route.request().url();
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ok: true }) });
    });
    await page.route('**/api/restart/ctm**', async (route) => {
      ctmUrl = route.request().url();
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ok: true }) });
    });
    page.once('dialog', (dialog) => {
      expect(dialog.message()).toBe('This stops the running backup. Restart CTM and Memda now?');
      dialog.accept();
    });
    await page.locator('#svc-restart-all').click();
    await expect.poll(() => ctmUrl).not.toBeNull();
    expect(memdaUrl).toContain('clientId=');
    expect(ctmUrl).toContain('clientId=');
    expect(ctmUrl).toContain('abandon_backup=true');
    expect(ctmUrl).not.toContain('force=true');
    expect(ctmUrl).not.toContain('allow_unvalidated');
  });

  // backendRestartRequired is sticky (index.html requestInstalledUpdateReload +
  // runtime-02.js onTerminalProtocolIncompatible are its two writers): a later message
  // that omits the flag must never downgrade a pending backend restart already recorded.
  test('a later protocol-mismatch message never downgrades a pending backend-restart segment', { tag: '@smoke' }, async ({ page }) => {
    await seedServicesStatus(page, baseServicesStatus());
    await openCTM(page);
    await page.evaluate(() => {
      requestInstalledUpdateReload({
        server: { ...(window._ctmState.appRuntime.loaded || {}), buildId: 'bbbbbbbbb', backendRestartRequired: true },
      });
      onTerminalProtocolIncompatible({ backendRestartRequired: false });
    });
    await expect(page.locator('#restart-banner-msg')).toHaveText(
      'CTM backend restart required · Terminal protocol mismatch — reload required'
    );
    await expect(page.locator('#restart-banner-dismiss')).toBeHidden();
  });
});

// The fleet-wide usage-limit chip (public/js/app/usage-limit-chip.js), rendered from the SAME
// pollServiceStatus() cycle as the banners above — one `?machine=` episodes read per REACHABLE box
// (the hub's own health rule), "Resume all" posting {signal:'owner'} to the box that
// owns each episode. Seeded via page.route on /api/machines and /api/usage-limit/episodes, exactly
// like the banner facts above; no live box is touched and no session is resumed.
//
// The route mocks serve exactly what `service.list()` serves: key, providerId,
// providerLabel, accountKey, accountLabel, limitKind, resetsAtMs, resetDisplay, sessions — and NO
// `identityRef`, which the service never discloses.
const USAGE_LIMIT_RESET_MS = Date.UTC(2026, 11, 6, 19, 0, 0);
const USAGE_LIMIT_KEY = 'f'.repeat(64);
// A decoy identity hash: deliberately NOT served anywhere, so the assertions below prove the chip (and
// its panel) never invents one from the data it was given.
const USAGE_LIMIT_REF = 'e'.repeat(64);

test.describe('fleet-wide usage-limit chip', () => {
  test('counts the fleet\'s paused sessions and Resume all posts {signal:"owner"} to the owning box', { tag: '@smoke' }, async ({ page }) => {
    const resumes = [];
    let cleared = false;
    const sessions = [
      { ctmSessionId: 'ctm-synthetic-1', kind: 'coding', ui: 'claude', state: 'paused', skipReason: null },
      { ctmSessionId: 'ctm-synthetic-2', kind: 'coding', ui: 'claude', state: 'paused', skipReason: null },
    ];
    await seedServicesStatus(page, baseServicesStatus());
    await page.route('**/api/machines**', (route) => route.fulfill({
      status: 200,
      contentType: 'application/json',
      // Only a `reachable` box is dialled — `ok` is not a HEALTH_STATES value at all.
      body: JSON.stringify({ machines: [{ instanceId: 'box-two', displayName: 'Box Two', health: 'reachable' }] }),
    }));
    await page.route('**/api/usage-limit/episodes**', async (route) => {
      const url = route.request().url();
      if (/\/resume(\?|$)/.test(url)) {
        resumes.push({ url, body: route.request().postDataJSON() });
        await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ok: true }) });
        return;
      }
      const machine = new URL(url).searchParams.get('machine');
      const episode = machine === 'box-two'
        ? { key: 'd'.repeat(64), providerId: 'codex', providerLabel: 'Codex', accountKey: '2', accountLabel: 'Account 2', limitKind: 'hourly', resetsAtMs: USAGE_LIMIT_RESET_MS, resetDisplay: 'Sun 11:00 AM', sessions: [sessions[0]] }
        : { key: USAGE_LIMIT_KEY, providerId: 'claude', providerLabel: 'Claude Code', accountKey: '1', accountLabel: 'Account 1', limitKind: 'weekly', resetsAtMs: USAGE_LIMIT_RESET_MS, resetDisplay: 'Sun 11:00 AM', sessions };
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ episodes: cleared ? [] : [episode] }),
      });
    });
    await openCTM(page);
    await page.evaluate(() => pollServiceStatus());

    const chip = page.locator('#usage-limit-chip');
    const msg = page.locator('#usage-limit-chip-msg');
    await expect(chip).toBeVisible();
    // The live region rides the MESSAGE span, not the wrapper that also holds the button (nit).
    await expect(msg).toHaveAttribute('role', 'status');
    await expect(msg).toHaveAttribute('aria-live', 'polite');
    await expect(chip).not.toHaveAttribute('role', 'status');
    await expect(msg).toContainText('3 sessions paused on a usage limit');
    await expect(msg).toContainText('Claude Code weekly');
    await expect(msg).toContainText('Codex hourly');
    // The reset time is the VIEWER's own zone, named by its abbreviation (never a raw epoch).
    const zone = await page.evaluate((ms) => new Intl.DateTimeFormat(undefined, { timeZoneName: 'shortGeneric' })
      .formatToParts(new Date(ms)).find((part) => part.type === 'timeZoneName').value, USAGE_LIMIT_RESET_MS);
    await expect(msg).toContainText('resets');
    await expect(msg).toContainText(zone);
    const text = await msg.textContent();
    expect(text).not.toContain(USAGE_LIMIT_REF);
    expect(text).not.toContain('@');
    expect(text).not.toContain(String(USAGE_LIMIT_RESET_MS));

    // Resume all posts {signal:'owner'} to the episode's own box, hub-proxied.
    await page.locator('#usage-limit-chip-resume').click();
    await expect.poll(() => resumes.length).toBe(2);
    for (const call of resumes) {
      expect(call.body).toEqual({ signal: 'owner' });
      expect(call.url).toContain('/resume');
    }
    const peerCall = resumes.find((call) => call.url.includes('machine=box-two'));
    const selfCall = resumes.find((call) => !call.url.includes('machine='));
    expect(peerCall.url).toContain('/episodes/' + 'd'.repeat(64) + '/resume');
    expect(selfCall.url).toContain('/episodes/' + USAGE_LIMIT_KEY + '/resume');

    // The chip disappears when the episode clears: the next cycle reads none.
    await expect.poll(() => page.evaluate(() => window.CTMUsageLimit.state.inFlight)).toBe(false);
    cleared = true;
    await page.evaluate(() => pollServiceStatus());
    await expect(chip).toBeHidden();
    await expect(page.locator('#usage-limit-chip-resume')).toBeHidden();
  });
});

// ---------------------------------------------------------------------------
// The
// owner's restart controls name the DECLARED WORK a restart would interrupt, and only the confirmed
// "Restart anyway (interrupts: …)" sends the `override_inhibitors=<ids>` waiver — never `force`.
// The gate line, both control labels and the confirm question all come from ONE policy call
// (`RestartBannerPolicy.describeRestartGate`), so a label can never disagree with the action it sends.
// ---------------------------------------------------------------------------

const HOLD_INHIBITORS = [
  { id: 'inh_a', scopes: ['ctm'], reason: 'nightly gate', holder: { pid: 4242 }, expires_at: '2026-12-03T21:30:00Z' },
  { id: 'inh_b', scopes: ['ctm'], reason: 'release soak', holder: { pid: 5151 }, expires_at: '2026-12-03T22:00:00Z' },
];
const HOLD_LABEL = 'Restart anyway… (interrupts: nightly gate, release soak)';
const HOLD_ALL_LABEL = 'Restart All anyway… (interrupts: nightly gate, release soak)';
const HOLD_CTM_CONFIRM = 'Restart CTM anyway? This interrupts these declared jobs: nightly gate, release soak.';
const HOLD_ALL_CONFIRM = 'Restart CTM and Memda anyway? This interrupts these declared jobs: nightly gate, release soak.';
const HOLD_WAIVER = 'override_inhibitors=inh_a,inh_b';

// Evidence: the PNGs the reviewer opens live in the repo's granted evidence
// directory — NOT the per-run test output, which is pruned with the run. Element screenshots (the
// panel / the banner / the phone card) keep the holder line and the button label legible.
const EVIDENCE_DIR = path.join(__dirname, '..', '..', '..', 'docs', 'evidence', 'restart-no-interrupt');
function evidencePath(name) {
  fs.mkdirSync(EVIDENCE_DIR, { recursive: true });
  return path.join(EVIDENCE_DIR, name);
}

/** The `restart_gate` fact of a declared-work hold (`restart_inhibited`). */
function holdGate() {
  return {
    ctm: { allowed: false, blockers: [{ code: 'restart_inhibited', waiver: 'override_inhibitors', inhibitors: HOLD_INHIBITORS }] },
    memda: { allowed: true, blockers: [] },
    last_restart: null,
  };
}

test.describe('the restart controls name the declared work they would interrupt', () => {
  test('the panel names the holders on its warning line, the CTM row stays plain Restart, and "Restart All anyway…" sends the waiver', { tag: '@smoke' }, async ({ page }, testInfo) => {
    const body = baseServicesStatus();
    body.restart_gate = holdGate();
    await seedServicesStatus(page, body);
    await openCTM(page);
    await page.evaluate(() => { pollServiceStatus(); toggleAppMenu(); });
    await expect(page.locator('#app-menu')).toBeVisible();

    // The CTM row is ALWAYS the plain "Restart" — its blockers are ONE warning
    // line beside it, never a gate. Only "Restart All" keeps the gate's confirmed-override label.
    await expect(page.locator('#svc-ctm-restart')).toHaveText('Restart');
    await expect(page.locator('#svc-restart-all')).toHaveText(HOLD_ALL_LABEL);
    // ...and the warning line names the work a press would interrupt (reasons only; the holder detail
    // with pid/until lives on the held 409's banner, not on this pre-press line).
    const note = page.locator('#svc-ctm-restart-note');
    await expect(note).toBeVisible();
    await expect(note).toContainText('Restart will interrupt: nightly gate, release soak.');
    await page.locator('#app-menu').screenshot({ path: evidencePath('ac-6a-desktop-declared-work-hold.png') });

    const urls = {};
    await page.route('**/api/restart/memda**', async (route) => {
      urls.memda = route.request().url();
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ok: true }) });
    });
    await page.route('**/api/restart/ctm**', async (route) => {
      urls.ctm = route.request().url();
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ok: true }) });
    });
    page.once('dialog', (dialog) => {
      expect(dialog.message()).toBe(HOLD_ALL_CONFIRM);
      dialog.accept();
    });
    await page.locator('#svc-restart-all').click();
    await expect.poll(() => urls.ctm || null).not.toBeNull();
    expect(decodeURIComponent(urls.ctm)).toContain(HOLD_WAIVER);
    expect(urls.ctm).not.toContain('force=true');
    // The declared-work waiver is the SAME confirmed one on the Memda step of the pair.
    expect(decodeURIComponent(urls.memda)).toContain(HOLD_WAIVER);
  });

  test('the CTM row sends ONE plain POST — no confirm, no waiver', async ({ page }) => {
    const body = baseServicesStatus();
    body.restart_gate = holdGate();
    await seedServicesStatus(page, body);
    await openCTM(page);
    await page.evaluate(() => { pollServiceStatus(); toggleAppMenu(); });
    // The CTM row is the plain "Restart" even while the gate refuses; the warning line
    // beside it names the work a press would interrupt.
    await expect(page.locator('#svc-ctm-restart')).toHaveText('Restart');
    const note = page.locator('#svc-ctm-restart-note');
    await expect(note).toContainText('Restart will interrupt: nightly gate, release soak.');

    let ctmUrl = null;
    await page.route('**/api/restart/ctm**', async (route) => {
      ctmUrl = route.request().url();
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ok: true }) });
    });
    // One press = ONE plain POST — no confirm stands between the press and the server,
    // and the pre-press gate attaches no waiver (only a held 409's own override does; see the next test).
    const dialogs = [];
    page.on('dialog', (dialog) => { dialogs.push(dialog.message()); dialog.accept(); });
    await page.locator('#svc-ctm-restart').click();
    await expect.poll(() => ctmUrl).not.toBeNull();
    expect(dialogs).toEqual([]);
    expect(decodeURIComponent(ctmUrl)).not.toContain('override_inhibitors');
    expect(ctmUrl).not.toContain('force=true');
    expect(ctmUrl).not.toContain('abandon_backup=true');
  });

  // Third piece: a PLAIN restart that RACES a hold and is refused by the door. The gate fact is a
  // poll behind, so the control was a plain "Restart" — the 409 body is the first the page hears of the
  // hold, and it must be the body's OWN holders that are named, offering the confirmed override. The page
  // never retries blindly (the first POST carries no waiver and no force).
  test('a plain restart refused with 409 shows the body\'s holders and the "Restart anyway…" override', { tag: '@smoke' }, async ({ page }) => {
    await seedServicesStatus(page, baseServicesStatus()); // the gate still says allowed → a plain Restart is offered
    await openCTM(page);
    await page.evaluate(() => { pollServiceStatus(); toggleAppMenu(); });
    await expect(page.locator('#svc-ctm-restart')).toHaveText('Restart');

    const ctmCalls = [];
    await page.route('**/api/restart/ctm**', async (route) => {
      ctmCalls.push(route.request().url());
      await route.fulfill({
        status: 409,
        contentType: 'application/json',
        body: JSON.stringify({
          ok: false,
          error: 'restart_inhibited',
          message: 'Restart held by 2 declared jobs',
          inhibitors: HOLD_INHIBITORS,
          build_change: true,
          restart_id: 'rst-raced',
        }),
      });
    });
    // No confirm stands between the press and the POST — the server decides (a 200
    // restarts; THIS 409 is held on the banner below). The override below asks its OWN question.
    await page.locator('#svc-ctm-restart').click();
    await expect.poll(() => ctmCalls.length).toBeGreaterThan(0);
    // Never a blind retry: the refused POST carried neither waiver nor force.
    expect(ctmCalls[0]).not.toContain('override_inhibitors');
    expect(ctmCalls[0]).not.toContain('force=true');

    // The 409 BODY's holders take over the banner — reason, pid and until — and the override NAMES them.
    const banner = page.locator('#restart-banner');
    await expect(banner).toHaveClass(/active/);
    const msg = page.locator('#restart-banner-msg');
    await expect(msg).toContainText('nightly gate (pid 4242, until ');
    await expect(msg).toContainText('release soak (pid 5151, until ');
    const anyway = page.locator('#restart-banner-restart-anyway');
    await expect(anyway).toBeVisible();
    await expect(anyway).toHaveText(HOLD_LABEL);
    await banner.screenshot({ path: evidencePath('ac-6a-desktop-held-409.png') });

    // Clicking it asks with the policy's own sentence and re-sends with the body's ids — still never force.
    page.once('dialog', (dialog) => {
      expect(dialog.message()).toBe(HOLD_CTM_CONFIRM);
      dialog.accept();
    });
    await anyway.click();
    await expect.poll(() => ctmCalls.length).toBe(2);
    expect(decodeURIComponent(ctmCalls[1])).toContain(HOLD_WAIVER);
    expect(ctmCalls[1]).not.toContain('force=true');
  });

  test('with nothing declared, both controls are the plain Restart exactly as before', async ({ page }) => {
    await seedServicesStatus(page, baseServicesStatus()); // an allowing gate
    await openCTM(page);
    await page.evaluate(() => { pollServiceStatus(); toggleAppMenu(); });
    await expect(page.locator('#app-menu')).toBeVisible();
    await expect(page.locator('#svc-ctm-restart')).toHaveText('Restart');
    await expect(page.locator('#svc-restart-all')).toHaveText('Restart All');
    await expect(page.locator('#svc-ctm-restart-note')).toBeHidden();
  });

  test('the phone (390×844) names the holders, its control stays plain Restart, and the held notice\'s override sends the same waiver', async ({ page }, testInfo) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await page.addInitScript(() => { window.__CTM_MOBILE_TEST_DISABLE_SW = true; });
    // The phone reads the gate from the update-gate refusal's own body — a refusal is still a read.
    await page.route('**/api/instance/update-gate', async (route) => {
      await route.fulfill({
        status: 409,
        contentType: 'application/json',
        body: JSON.stringify({ ok: false, error: 'restart_inhibited', restart_gate: holdGate() }),
      });
    });
    const ctmUrls = [];
    await page.route('**/api/restart/ctm**', async (route) => {
      ctmUrls.push(route.request().url());
      // The FIRST (plain) press is refused by the held door (409 restart_inhibited); its
      // own notice then offers the confirmed override, whose retry carries the waiver the refusal named.
      if (ctmUrls.length === 1) {
        await route.fulfill({
          status: 409,
          contentType: 'application/json',
          body: JSON.stringify({ ok: false, error: 'restart_inhibited', message: 'Restart held by 2 declared jobs', inhibitors: HOLD_INHIBITORS }),
        });
        return;
      }
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ok: true }) });
    });
    await page.goto(`${getBaseURL()}/m/`, { waitUntil: 'domcontentloaded' });
    await page.locator('[data-tab="more"]').click();
    // The phone's control is ALWAYS the plain "Restart"; the gate line
    // beside it names the work a press would interrupt (reasons only).
    await expect(page.locator('#restart-ctm-btn')).toHaveText('Restart');
    const wait = page.locator('.restart-gate-wait');
    await expect(wait).toContainText('Restart will interrupt: nightly gate, release soak.');
    await page.locator('#ctm-restart-card').screenshot({ path: evidencePath('ac-6b-phone-declared-work-hold.png') });

    // One tap = ONE plain POST (no confirm, no waiver), which the held door refuses.
    const dialogs = [];
    page.on('dialog', (dialog) => { dialogs.push(dialog.message()); dialog.accept(); });
    await page.locator('#restart-ctm-btn').click();
    await expect.poll(() => ctmUrls.length).toBe(1);
    expect(dialogs).toEqual([]);
    expect(ctmUrls[0]).not.toContain('override_inhibitors');
    expect(ctmUrls[0]).not.toContain('force=true');

    // The held 409's own notice offers the confirmed override, which sends the ONE waiver it named.
    const anyway = page.locator('#restart-anyway-btn');
    await expect(anyway).toBeVisible();
    await anyway.click();
    await expect.poll(() => ctmUrls.length).toBe(2);
    expect(dialogs).toEqual([HOLD_CTM_CONFIRM]);
    expect(decodeURIComponent(ctmUrls[1])).toContain(HOLD_WAIVER);
    expect(ctmUrls[1]).not.toContain('force=true');
  });

  // The second half — "is ledgered". Nothing here is stubbed: a REAL hold is written into a
  // scratch registry the dev instance was booted with, the REAL `restart_gate` on `/api/services/status`
  // names it, and the panel's control sends ONE plain POST (the CTM row is always a plain
  // "Restart"). The browser's own press IS the owner, so the REAL door admits it unrefusably and
  // records the covering hold it waived on the restart's `requested` ledger row
  // (`request.inhibitorsOverridden`).
  // Last in the file on purpose: the accepted restart is what the dev CTM does next, so nothing after it
  // may expect a live server.
  test('the real dev door admits the owner\'s plain Restart and LEDs the waived hold on the row', async ({ page }) => {
    const info = getServerInfo();
    const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'wp6-inhibitors-'));
    await restartServer({ env: { CTM_RESTART_INHIBITOR_DIR: scratch } });
    const inhibitors = require('../../../lib/restart-inhibitors');
    const hold = inhibitors.acquire({
      scopes: ['restart'], reason: 'wp-6 e2e declared work', holdMs: 10 * 60 * 1000, dir: scratch,
    });
    try {
      await openCTM(page);
      await page.evaluate(() => { pollServiceStatus(); toggleAppMenu(); });
      await expect(page.locator('#app-menu')).toBeVisible();
      // The REAL gate (no route seeding) keeps the CTM row the plain "Restart";
      // its warning line names the holder a press would interrupt.
      await expect(page.locator('#svc-ctm-restart')).toHaveText('Restart');
      const note = page.locator('#svc-ctm-restart-note');
      await expect(note).toContainText('Restart will interrupt: wp-6 e2e declared work.');

      // The plain press is ONE plain POST — no confirm, no waiver. The browser's own
      // press is the owner, so the REAL door admits it and the 200 names the very hold it overrode.
      const dialogs = [];
      page.on('dialog', (dialog) => { dialogs.push(dialog.message()); dialog.accept(); });
      const answered = page.waitForResponse((r) => r.request().method() === 'POST'
        && r.url().includes('/api/restart/ctm'));
      await page.locator('#svc-ctm-restart').click();
      const response = await answered;
      expect(dialogs).toEqual([]);
      const sentUrl = decodeURIComponent(response.url());
      expect(sentUrl).not.toContain('override_inhibitors');
      expect(sentUrl).not.toContain('force=true');
      const sentBody = await response.json();
      expect(sentBody.ok).toBe(true);
      expect(sentBody.owner).toBe(true);
      expect(sentBody.interrupts.inhibitors.map((entry) => entry.id)).toContain(hold.id);

      // The door recorded the waiver on its own `requested` row — the ledger, not the response.
      const rows = fs.readFileSync(path.join(info.dataDir, 'logs', 'restart-ledger.jsonl'), 'utf8')
        .split('\n').filter(Boolean).map((line) => JSON.parse(line));
      const requested = rows.filter((row) => row.stage === 'requested');
      expect(requested.length).toBeGreaterThan(0);
      expect(requested[requested.length - 1].request.inhibitorsOverridden).toEqual([hold.id]);
    } finally {
      inhibitors.release(hold.id, { dir: scratch, force: true });
    }
  });
});
