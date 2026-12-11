// @ts-nocheck
'use strict';

// The offline page assets. On a slow network
// made every cdn.jsdelivr.net tag fail and the desktop page booted without FitAddon: every session-list
// frame threw and the Active Sessions sidebar stayed empty. The libraries are now vendored same-origin,
// so the page must boot with the internet blocked; and when a vendored file itself fails to load (a
// restart window), the vendor boot check must say so with one banner and one ClientErrors record.

const { test, expect } = require('@playwright/test');
const {
  getBaseURL,
  openCTM,
  createSession,
  installRenderIsolation,
} = require('../helpers/terminal-helpers');

installRenderIsolation(test);

const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1']);

/**
 * Route every request: the owner's live CTM ports and every non-localhost host are aborted (the page
 * has no internet); `override(route, url)` may answer a localhost request itself by returning true.
 */
async function blockInternet(page, override = null) {
  const blocked = [];
  await page.route('**/*', async (route) => {
    const url = new URL(route.request().url());
    if (url.port === '3456' || url.port === '3457') {
      blocked.push(`${url.host}${url.pathname}`);
      await route.abort('blockedbyclient');
      return;
    }
    if (!LOCAL_HOSTS.has(url.hostname) && !url.hostname.endsWith('.localhost')) {
      blocked.push(`${url.host}${url.pathname}`);
      await route.abort('internetdisconnected');
      return;
    }
    if (override && await override(route, url)) return;
    await route.fallback();
  });
  return blocked;
}

function collectErrors(page) {
  const errors = { console: [], page: [] };
  page.on('console', (message) => { if (message.type() === 'error') errors.console.push(message.text()); });
  page.on('pageerror', (error) => errors.page.push(String(error && error.message || error)));
  return errors;
}

test.describe('Offline vendor boot', () => {
  test('with the internet blocked the desktop page boots, renders sessions, and shows no vendor banner', async ({ page }) => {
    test.setTimeout(120000);
    const errors = collectErrors(page);
    const blocked = await blockInternet(page);

    await openCTM(page);
    const sessionId = await createSession(page, 'node', ['-e',
      'process.stdout.write("OFFLINE_VENDOR_READY\\n"); setInterval(() => {}, 60000)']);
    await expect(page.locator(`#session-list .session-group[data-session-id="${sessionId}"]`)).toBeVisible();

    const state = await page.evaluate(() => ({
      fit: typeof FitAddon !== 'undefined' && typeof FitAddon.FitAddon === 'function',
      search: typeof SearchAddon !== 'undefined' && typeof SearchAddon.SearchAddon === 'function',
      marked: typeof marked !== 'undefined' && typeof marked.parse === 'function',
      hljs: typeof hljs !== 'undefined' && typeof hljs.highlight === 'function',
      html2canvas: typeof html2canvas === 'function',
      dompurifyVersion: typeof DOMPurify !== 'undefined' ? DOMPurify.version : null,
      dompurifySanitize: typeof DOMPurify !== 'undefined' && typeof DOMPurify.sanitize === 'function',
      vendorCheck: window.__ctmVendorCheck || null,
      loadErrors: window.__ctmVendorLoadErrors || [],
      banner: !!document.getElementById('ctm-vendor-asset-banner'),
      vendorRecords: (window.ClientErrors.snapshot().top || [])
        .filter((row) => row.scope === 'vendor-asset-missing').length,
      vendorScripts: Array.from(document.scripts)
        .map((script) => script.getAttribute('src') || '')
        .filter((src) => src.includes('/js/vendor/')),
    }));
    expect(state.fit).toBe(true);
    expect(state.search).toBe(true);
    expect(state.marked).toBe(true);
    expect(state.hljs).toBe(true);
    expect(state.html2canvas).toBe(true);
    expect(state.dompurifyVersion).toBe('3.4.17');
    expect(state.dompurifySanitize).toBe(true);
    expect(state.vendorCheck).toEqual({ missing: [], loadErrors: [] });
    expect(state.loadErrors).toEqual([]);
    expect(state.banner).toBe(false);
    expect(state.vendorRecords).toBe(0);
    expect(state.vendorScripts.every((src) => src.startsWith('/js/vendor/') || src.startsWith('js/vendor/'))).toBe(true);
    expect(state.vendorScripts.length).toBeGreaterThanOrEqual(7);

    expect(blocked.filter((entry) => entry.startsWith('cdn.jsdelivr.net'))).toEqual([]);
    expect(blocked).toEqual([]);
    expect(errors.console.filter((line) => line.includes('onSessionsList rejected'))).toEqual([]);
    expect(errors.page.filter((line) => /is not defined/.test(line))).toEqual([]);
  });

  test('a vendored addon-fit that 404s shows one banner naming it and one vendor-asset-missing record', async ({ page }) => {
    test.setTimeout(120000);
    collectErrors(page);
    await blockInternet(page, async (route, url) => {
      if (url.pathname !== '/js/vendor/addon-fit-0.11.0.js') return false;
      await route.fulfill({ status: 404, contentType: 'text/plain', body: 'not found' });
      return true;
    });

    await page.goto(`${getBaseURL()}/index.html`, { waitUntil: 'domcontentloaded' });
    const banner = page.locator('#ctm-vendor-asset-banner');
    await expect(banner).toBeVisible();
    await expect(banner).toHaveAttribute('role', 'alert');
    await expect(banner).toContainText('addon-fit');
    await expect(banner.locator('button')).toHaveText('Reload');
    await expect(page.locator('#ctm-vendor-asset-banner')).toHaveCount(1);

    // The sink is tagged after the boot check, so the report lands from its DOMContentLoaded listener.
    await page.waitForFunction(() => window.ClientErrors
      && (window.ClientErrors.snapshot().top || []).some((row) => row.scope === 'vendor-asset-missing'));
    const state = await page.evaluate(() => ({
      loadErrors: window.__ctmVendorLoadErrors || [],
      missing: (window.__ctmVendorCheck || {}).missing || [],
      records: (window.ClientErrors.snapshot().top || [])
        .filter((row) => row.scope === 'vendor-asset-missing')
        .map((row) => ({ scope: row.scope, count: row.count })),
      // A second explicit check stays idempotent: no second record, no second banner.
      again: window.CTMVendorBootCheck.checkVendorLibs().missing,
    }));
    expect(state.loadErrors).toContain('addon-fit');
    expect(state.missing).toEqual(['addon-fit']);
    expect(state.again).toEqual(['addon-fit']);
    expect(state.records).toEqual([{ scope: 'vendor-asset-missing', count: 1 }]);
    await expect(page.locator('#ctm-vendor-asset-banner')).toHaveCount(1);
  });
});
