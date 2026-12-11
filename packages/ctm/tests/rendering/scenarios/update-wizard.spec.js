// @ts-check
const { test, expect } = require('@playwright/test');
const { openCTM, createSession, installRenderIsolation, waitForTerminalOutput } = require('../helpers/terminal-helpers');

installRenderIsolation(test);

test.describe('CTM update prompt', () => {
  test.beforeEach(async ({ page }) => {
    await openCTM(page);
    await page.evaluate(() => {
      localStorage.removeItem('update_dismissed_version');
      sessionStorage.removeItem('update_wizard_snoozed_version');
      document.getElementById('update-banner').style.display = 'none';
      document.getElementById('update-wizard').classList.add('hidden');
    });
  });

  test('shows a modal wizard for a new available version and respects later/skip', async ({ page }) => {
    const result = await page.evaluate(() => {
      window.__updateTelemetryCalls = [];
      window.__updateWizardOriginalFetch = window.fetch;
      window.fetch = (url, opts = {}) => {
        if (String(url).includes('/api/updates/telemetry')) {
          try { window.__updateTelemetryCalls.push(JSON.parse(opts.body || '{}')); } catch {}
          return Promise.resolve(new Response(JSON.stringify({ ok: true }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          }));
        }
        return window.__updateWizardOriginalFetch(url, opts);
      };

      showUpdateBanner('0.9.11', '9.9.9');
      const banner = document.getElementById('update-banner');
      const wizard = document.getElementById('update-wizard');
      const opened = {
        bannerVisible: banner.style.display === 'flex',
        wizardVisible: !wizard.classList.contains('hidden'),
        current: document.getElementById('update-current-version').textContent,
        latest: document.getElementById('update-latest-version').textContent,
      };

      snoozeUpdateWizard();
      showUpdateBanner('0.9.11', '9.9.9');
      const later = {
        bannerVisible: banner.style.display === 'flex',
        wizardVisible: !wizard.classList.contains('hidden'),
        snoozed: sessionStorage.getItem('update_wizard_snoozed_version'),
      };

      showUpdateBanner('0.9.11', '9.9.10');
      dismissUpdate('wizard');
      showUpdateBanner('0.9.11', '9.9.10');
      const skipped = {
        bannerVisible: banner.style.display === 'flex',
        wizardVisible: !wizard.classList.contains('hidden'),
        dismissed: localStorage.getItem('update_dismissed_version'),
      };

      const telemetry = window.__updateTelemetryCalls.slice();
      window.fetch = window.__updateWizardOriginalFetch;
      delete window.__updateWizardOriginalFetch;
      delete window.__updateTelemetryCalls;

      return { opened, later, skipped, telemetry };
    });

    expect(result).toEqual({
      opened: {
        bannerVisible: true,
        wizardVisible: true,
        current: 'v0.9.11',
        latest: 'v9.9.9',
      },
      later: {
        bannerVisible: true,
        wizardVisible: false,
        snoozed: '9.9.9',
      },
      skipped: {
        bannerVisible: false,
        wizardVisible: false,
        dismissed: '9.9.10',
      },
      telemetry: [
        { event: 'prompt_shown', currentVersion: '0.9.11', latestVersion: '9.9.9', surface: 'banner' },
        { event: 'prompt_shown', currentVersion: '0.9.11', latestVersion: '9.9.9', surface: 'wizard' },
        { event: 'action', currentVersion: '0.9.11', latestVersion: '9.9.9', action: 'later', surface: 'wizard' },
        { event: 'prompt_shown', currentVersion: '0.9.11', latestVersion: '9.9.10', surface: 'banner' },
        { event: 'prompt_shown', currentVersion: '0.9.11', latestVersion: '9.9.10', surface: 'wizard' },
        { event: 'action', currentVersion: '0.9.11', latestVersion: '9.9.10', action: 'skip', surface: 'wizard' },
      ],
    });
  });

  test('shows a compact topbar update affordance for stale versions', async ({ page }) => {
    const dismissedState = await page.evaluate(() => {
      showUpdateBanner('0.9.11', '9.9.9');
      dismissUpdate('banner');
      const badge = document.getElementById('app-version-label');
      const tag = badge && badge.querySelector('.app-version-update-tag');
      const current = badge && badge.querySelector('.app-version-current');
      return {
        currentText: current ? current.textContent : '',
        tagText: tag ? tag.textContent : '',
        hasUpdateClass: !!badge && badge.classList.contains('update-available'),
        tagVisible: !!tag && !tag.hidden,
        title: badge ? badge.title : '',
        bannerVisible: document.getElementById('update-banner').style.display === 'flex',
        wizardVisible: !document.getElementById('update-wizard').classList.contains('hidden'),
      };
    });

    expect(dismissedState).toEqual({
      currentText: 'v0.9.11',
      tagText: 'Update',
      hasUpdateClass: true,
      tagVisible: true,
      title: 'Installed CTM / Memda bundle version: create-memda v0.9.11; update available: v9.9.9. Click to upgrade.',
      bannerVisible: false,
      wizardVisible: false,
    });

    await page.click('#app-version-label');
    await expect(page.locator('#update-wizard')).toBeVisible();
    await expect(page.locator('#update-current-version')).toHaveText('v0.9.11');
    await expect(page.locator('#update-latest-version')).toHaveText('v9.9.9');

    const upToDateState = await page.evaluate(() => {
      setAppVersion('9.9.9', { latestVersion: '9.9.9' });
      const badge = document.getElementById('app-version-label');
      const tag = badge && badge.querySelector('.app-version-update-tag');
      const current = badge && badge.querySelector('.app-version-current');
      return {
        currentText: current ? current.textContent : '',
        tagText: tag ? tag.textContent : '',
        hasUpdateClass: !!badge && badge.classList.contains('update-available'),
        tagVisible: !!tag && !tag.hidden,
      };
    });

    expect(upToDateState).toEqual({
      currentText: 'v9.9.9',
      tagText: 'Update',
      hasUpdateClass: false,
      tagVisible: false,
    });
  });

  test('upgrade button calls the existing apply endpoint and hides prompts without skipping the version', async ({ page }) => {
    await page.evaluate(() => {
      window.__updateWizardOriginalFetch = window.fetch;
      window.fetch = (url, opts) => {
        if (String(url).includes('/api/updates/apply')) {
          return Promise.resolve(new Response(JSON.stringify({ status: 'updating', from: '0.9.11', to: '9.9.10' }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          }));
        }
        return window.__updateWizardOriginalFetch(url, opts);
      };
      showUpdateBanner('0.9.11', '9.9.10');
    });

    await page.click('#update-wizard-apply-btn');
    await page.waitForFunction(() => {
      const banner = document.getElementById('update-banner');
      const wizard = document.getElementById('update-wizard');
      return banner.style.display === 'none' &&
        wizard.classList.contains('hidden') &&
        document.getElementById('update-apply-btn').disabled;
    });

    const result = await page.evaluate(() => ({
      bannerVisible: document.getElementById('update-banner').style.display === 'flex',
      wizardVisible: !document.getElementById('update-wizard').classList.contains('hidden'),
      dismissed: localStorage.getItem('update_dismissed_version'),
      applying: document.getElementById('update-apply-btn').disabled,
    }));

    await page.evaluate(() => {
      if (window.__updateWizardOriginalFetch) {
        window.fetch = window.__updateWizardOriginalFetch;
        delete window.__updateWizardOriginalFetch;
      }
    });

    expect(result).toEqual({
      bannerVisible: false,
      wizardVisible: false,
      dismissed: null,
      applying: true,
    });
  });

  test('does not steal keyboard focus from an active terminal', async ({ page }) => {
    test.setTimeout(60000);

    const sessionId = await createSession(page, 'node', ['-e', `
      process.stdout.write('READY> ');
      process.stdin.setRawMode(true);
      process.stdin.resume();
      let seen = '';
      process.stdin.on('data', d => {
        seen += d.toString('utf8');
        process.stdout.write('ECHO:' + seen + '\\nREADY> ');
      });
    `]);
    await waitForTerminalOutput(page, 'READY>', { sessionId });

    await page.evaluate((sid) => {
      const s = window._ctmState.sessions.get(sid);
      if (s && s.term) s.term.focus();
    }, sessionId);
    await page.waitForFunction(() => !!document.activeElement?.closest?.('.xterm'));

    await page.evaluate(() => {
      showUpdateWizard('0.9.11', '9.9.11');
    });
    // Barrier for the focus verdict below, not the 100 ms this replaces: with the terminal
    // focused, showUpdateWizard returns BEFORE revealing the wizard or queueing its deferred focus
    // step (public/index.html:3460 `shouldPreserveFocusForUpdatePrompt()`, true because
    // document.activeElement is inside .xterm) -- there is no wizard-visible state to wait for,
    // and the point of the test is that focus did not move. Two animation frames run after every
    // task the call queued, and the poll below is itself the verdict (it retries, so a stolen
    // focus cannot escape it).
    await page.evaluate(() => new Promise((resolve) => {
      requestAnimationFrame(() => requestAnimationFrame(resolve));
    }));

    await expect.poll(async () => page.evaluate(() => ({
      activeId: document.activeElement && document.activeElement.id,
      terminalFocused: !!document.activeElement?.closest?.('.xterm'),
    }))).toEqual({
      activeId: '',
      terminalFocused: true,
    });

    await page.keyboard.type('after');
    await waitForTerminalOutput(page, 'ECHO:after', { sessionId });
  });

  test('installed-shell version snapshots preserve package update affordance', async ({ page }) => {
    await page.evaluate(() => {
      window._ctmState.appRuntime.loaded = null;
      showUpdateBanner('0.9.22', '9.9.9');
      applyAppVersionSnapshot({
        version: '0.9.22',
        buildId: 'same-installed-build',
        product: 'create-memda',
        assets: { desktop: 'same-installed-shell' },
      });
    });

    await expect.poll(async () => page.evaluate(() => {
      const badge = document.getElementById('app-version-label');
      const current = badge?.querySelector?.('.app-version-current')?.textContent || '';
      const tag = badge?.querySelector?.('.app-version-update-tag');
      return {
        current,
        hasUpdateClass: !!badge?.classList?.contains('update-available'),
        tagVisible: !!tag && !tag.hidden,
        title: badge?.title || '',
      };
    })).toEqual({
      current: 'v0.9.22',
      hasUpdateClass: true,
      tagVisible: true,
      title: 'Installed CTM / Memda bundle version: create-memda v0.9.22; update available: v9.9.9. Click to upgrade.',
    });
  });

  test('the initial app-version load shows the reload banner without stealing active terminal focus', async ({ page }) => {
    test.setTimeout(60000);

    const sessionId = await createSession(page, 'node', ['-e', `
      process.stdout.write('READY> ');
      process.stdin.setRawMode(true);
      process.stdin.resume();
      process.stdin.on('data', d => process.stdout.write('ECHO:' + d.toString('utf8') + '\\nREADY> '));
    `]);
    await waitForTerminalOutput(page, 'READY>', { sessionId });

    await page.route('**/api/app/version*', async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          version: '0.9.22',
          buildId: 'poll-focused-new-build',
          product: 'create-memda',
          assets: { desktop: 'poll-focused-new-shell' },
        }),
      });
    });

    await page.evaluate((sid) => {
      const s = window._ctmState.sessions.get(sid);
      if (s?.term) s.term.focus();
      window.__ctmReloadRequests = [];
      window.__ctmAppReload = (detail) => window.__ctmReloadRequests.push(detail);
      window._ctmState.appRuntime.loaded = {
        version: '0.9.22',
        buildId: 'poll-focused-old-build',
        product: 'create-memda',
        assets: { desktop: 'poll-focused-old-shell' },
      };
    }, sessionId);

    await page.waitForFunction(() => !!document.activeElement?.closest?.('.xterm'));
    await page.evaluate(() => loadAppVersion());

    await expect(page.locator('#restart-banner')).toBeVisible();
    await expect.poll(async () => page.evaluate(() => ({
      reloads: window.__ctmReloadRequests.length,
      terminalFocused: !!document.activeElement?.closest?.('.xterm'),
      text: document.getElementById('restart-banner-msg')?.textContent || '',
    }))).toEqual({
      reloads: 0,
      terminalFocused: true,
      text: 'New CTM interface installed — reload to use it',
    });
  });

  test('ignores same-version server build refresh when desktop shell is unchanged', async ({ page }) => {
    test.setTimeout(60000);

    const sessionId = await createSession(page, 'node', ['-e', `
      process.stdout.write('READY> ');
      process.stdin.setRawMode(true);
      process.stdin.resume();
      process.stdin.on('data', d => process.stdout.write('ECHO:' + d.toString('utf8') + '\\nREADY> '));
    `]);
    await waitForTerminalOutput(page, 'READY>', { sessionId });
    await page.evaluate((sid) => {
      const s = window._ctmState.sessions.get(sid);
      if (s?.term) s.term.focus();
      window.__ctmReloadRequests = [];
      window.__ctmAppReload = (detail) => window.__ctmReloadRequests.push(detail);
      window._ctmState.appRuntime.loaded = { version: '0.9.22', buildId: 'desktop-old-build', product: 'create-memda' };
      handleServerHello({
        clientId: 'same-version-client',
        appVersion: { version: '0.9.22', buildId: 'desktop-new-build', product: 'create-memda' },
      });
    }, sessionId);

    await expect.poll(async () => page.evaluate(() => ({
      reloads: window.__ctmReloadRequests.length,
      bannerActive: document.getElementById('restart-banner')?.classList.contains('active') || false,
    }))).toEqual({ reloads: 0, bannerActive: false });
  });

  test('static asset advisory never auto-reloads when the tab becomes hidden', async ({ page }) => {
    await page.evaluate(() => {
      window.__ctmReloadRequests = [];
      window.__ctmAppReload = (detail) => window.__ctmReloadRequests.push(detail);
      window.__ctmTestVisibilityState = 'visible';
      Object.defineProperty(document, 'visibilityState', {
        configurable: true,
        get: () => window.__ctmTestVisibilityState,
      });
      Object.defineProperty(document, 'hidden', {
        configurable: true,
        get: () => window.__ctmTestVisibilityState === 'hidden',
      });
      onClientUpdateAvailable({
        type: 'client-update-available',
        currentEpoch: 'boot-epoch',
        diskEpoch: 'disk-epoch',
        backendRestartRequired: false,
      });
    });
    await expect(page.locator('#restart-banner')).toBeVisible();

    await page.evaluate(() => {
      window.__ctmTestVisibilityState = 'hidden';
      document.dispatchEvent(new Event('visibilitychange'));
    });
    // Proving an ABSENCE (a hidden tab never auto-reloads) needs a causal barrier, not a delay:
    // the visibilitychange handler runs synchronously and two animation frames run after
    // every task and microtask it queued, so a reload it started would have been recorded in
    // window.__ctmReloadRequests before the assert below. The 3.5 s this replaces waited on a
    // production reload-adoption timer that no longer exists (grep: requestInstalledUpdateReload
    // only records state; the sole reload call sites are the banner button and the server-armed
    // planClientReload, neither of which this advisory takes).
    await page.evaluate(() => new Promise((resolve) => {
      requestAnimationFrame(() => requestAnimationFrame(resolve));
    }));

    await expect.poll(async () => page.evaluate(() => ({
      reloads: window.__ctmReloadRequests.length,
      bannerActive: document.getElementById('restart-banner').classList.contains('active'),
    }))).toEqual({
      reloads: 0,
      bannerActive: true,
    });
  });
});
