'use strict';

// The Setup -> "Mac permissions" tab, driven
// in a REAL Chromium against the REAL client module (`public/js/setup-mac-permissions.js`) and the REAL
// `public/js/setup.js` tab machinery.
//
// What is real here:
//   * the served client code is read off disk from the same `public/` tree the app boots from -- the
//     row markup, its buttons and the polling state machine are the shipping ones;
//   * the tab switch is the real `SETUP.showTab` -> `_setSetupActiveTab` -> `MacPermissions.onSetupTabChange`
//     path, so "hiding the tab stops polling" is the shipping wiring, not a harness copy.
//
// What is stubbed, and why: the SERVER. Every `/api/permissions**` request is intercepted with
// Playwright `page.route` and answered from a mutable in-test snapshot, so the probes never touch a
// real TCC database and the platform/tier/status can be flipped per case. Ports come from the
// scheduler lease (`tests/helpers/server-fixture.js#pickPort`); 3456/3457 are never touched. Every wait
// is `waitFor`-bounded by this file's hang guard, never a sleep.
//
// The copy strings themselves are pinned by tests/mac-permissions-copy.test.js; this file
// drives the behaviour (the dismiss flow and the no-auto-open case).

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');

const { waitFor, hangGuardMsFor } = require('../../../tools/wait-for');
const { pickPort } = require('../tests/helpers/server-fixture');
const { PERMISSION_IDS } = require('@memda/shared/macos-permissions');

const HANG_GUARD_MS = hangGuardMsFor(__filename);
const CTM_ROOT = path.join(__dirname, '..');
const PUBLIC_DIR = path.join(CTM_ROOT, 'public');

// The bounded flip: 3 s, with the poll cadence overridden well below it.
const FLIP_BUDGET_MS = 3000;
const FAST_POLL_MS = 200;

// --- browser discovery (the ONE allowed skip: chromium is genuinely absent) -----------------------
// Same rule as tests-e2e/chrome-door-grant-card.test.js: a hermetic test child runs under a fake $HOME
// (tools/lib-test-env.js), so playwright's browser cache -- resolved from $HOME -- is empty even
// though the host has chromium. Resolve the real cache and export it BEFORE the first require.
function ensureBrowserCache() {
  if (process.env.PLAYWRIGHT_BROWSERS_PATH) return;
  let home = process.env.CTM_TEST_REAL_HOME;
  if (!home) { try { home = os.userInfo().homedir; } catch { home = ''; } }
  if (!home) return;
  const candidate = process.platform === 'darwin' ? path.join(home, 'Library', 'Caches', 'ms-playwright')
    : process.platform === 'win32' ? path.join(home, 'AppData', 'Local', 'ms-playwright')
      : path.join(home, '.cache', 'ms-playwright');
  if (fs.existsSync(candidate)) process.env.PLAYWRIGHT_BROWSERS_PATH = candidate;
}

function chromiumMissingReason() {
  ensureBrowserCache();
  let playwright;
  try { playwright = require('playwright'); } catch (err) { return `require('playwright') threw: ${err.message}`; }
  try {
    const exe = playwright.chromium.executablePath();
    return fs.existsSync(exe) ? null : `chromium executable missing: ${exe}`;
  } catch (err) {
    return `executablePath() threw: ${err.message}`;
  }
}

const MISSING = chromiumMissingReason();

// --- the harness page (served, never written to disk) --------------------------------------------
// It carries the SHIPPING module plus the real setup.js tab machinery, and deliberately does NOT
// declare the tab or the section: public/index.html is size-frozen, so the module builds both at
// mount (a probe below asserts that, and that it never duplicates them). It does supply the neighbours
// the module anchors to -- the Access tab and the Advanced section.

const HARNESS_PATH = '/__mac-perms-harness.html';
const HARNESS_HTML = `<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8"><title>mac permissions harness</title>
<!-- The REAL stylesheets, so the contract test can read computed styles off the shipping rules
     (app.css defines the CSS variables mac-permissions.css consumes). -->
<link rel="stylesheet" href="/css/app.css">
<link rel="stylesheet" href="/css/setup.css">
<link rel="stylesheet" href="/css/mac-permissions.css">
</head>
<body>
<div id="setup-panel" style="display:none;">
  <div class="setup-tab-bar">
    <button class="setup-tab active" data-tab="integrations">Integrations</button>
    <button class="setup-tab" data-tab="access">Access</button>
    <button class="setup-tab" data-tab="backups">Backups</button>
  </div>
  <div class="setup-section" id="setup-section-integrations"></div>
  <div class="setup-section" id="setup-section-access" style="display:none;"></div>
  <div class="setup-section" id="setup-section-advanced" style="display:none;"></div>
</div>
<script src="/js/setup.js"></script>
<script src="/js/setup-mac-permissions.js"></script>
</body></html>`;

// --- the stub host --------------------------------------------------------------------------------

const MIME = { '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.html': 'text/html; charset=utf-8', '.json': 'application/json; charset=utf-8', '.svg': 'image/svg+xml' };

async function startStubHost() {
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    if (url.pathname === HARNESS_PATH) {
      res.writeHead(200, { 'Content-Type': MIME['.html'] });
      res.end(HARNESS_HTML);
      return;
    }
    const rel = String(url.pathname).replace(/^\/+/, '');
    const file = path.join(PUBLIC_DIR, rel);
    if (!file.startsWith(PUBLIC_DIR) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) {
      res.writeHead(404, { 'Content-Type': 'text/plain' });
      res.end('not found');
      return;
    }
    res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream' });
    res.end(fs.readFileSync(file));
  });
  const { port, server: probe } = await pickPort();
  if (probe) await new Promise((resolve) => probe.close(resolve));
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', resolve);
  });
  return { port, url: `http://127.0.0.1:${port}`, close: () => new Promise((resolve) => server.close(resolve)) };
}

// --- the mutable stub snapshot --------------------------------------------------------------------

function makeRow(id, extra) {
  return Object.assign({
    id, label: id, status: 'granted', required: false, canRequest: true,
    unlocks: '', guidance: '', paneUrls: [], evidence: {}, checkedAt: '2026-12-05T00:00:00.000Z',
  }, extra || {});
}

/** A darwin snapshot whose required set is fda (+ screen when `screenRequired`). */
function makeStub(overrides) {
  const rows = [
    makeRow('fda', { label: 'Full Disk Access', status: 'denied', required: true, canRequest: false }),
    makeRow('screen', { label: 'Screen Recording', status: 'granted', required: true, canRequest: true }),
    makeRow('automation_messages', { label: 'Automation → Messages', status: 'granted' }),
    makeRow('automation_calendar', { label: 'Automation → Calendar', status: 'granted' }),
    makeRow('automation_reminders', { label: 'Automation → Reminders', status: 'granted' }),
    makeRow('calendars', { label: 'Calendars', status: 'granted' }),
    makeRow('notifications', { label: 'Notifications', status: 'granted' }),
  ];
  return Object.assign({
    platform: 'darwin',
    identity: { kind: 'bundle', clientId: 'com.memda.app', teamId: 'ABCDE12345', path: '/Applications/Memda.app', tier: 1, fingerprint: 'fp-1' },
    tier: 1,
    rows,
    losses: [],
    legacyClients: [],
  }, overrides || {});
}

function snapshotFor(stub, id) {
  if (!id) return stub;
  const row = stub.rows.find((r) => r.id === id);
  return Object.assign({}, stub, { rows: row ? [row] : [] });
}

// --- the page factory -----------------------------------------------------------------------------

let host = null;
let browser = null;

test.before(async () => { host = await startStubHost(); });

test.after(async () => {
  if (browser) await browser.close().catch(() => { /* expected: a failed run may already be closed */ });
  if (host) await host.close();
});

/**
 * A fresh context (so localStorage is isolated), the route stub over the mutable `stub`, and the
 * harness loaded. `init` may set test-only poll overrides before the page's own scripts run.
 */
async function openHarness(t, { stub, init, autoOpen = true, postHandler, getHandler } = {}) {
  const context = await browser.newContext();
  if (!autoOpen) {
    await context.addInitScript(() => { try { localStorage.setItem('ctm_mac_perm_autoopen_v1', '1'); } catch { /* ignore */ } });
  }
  if (init) await context.addInitScript(init);
  const page = await context.newPage();
  const posts = [];
  const dialogs = [];
  // Probe: an alert() anywhere is a failure -- modal dialogs are forbidden for an inline error.
  page.on('dialog', (dialog) => { dialogs.push(dialog.message()); dialog.dismiss().catch(() => { /* expected: a dismissing dialog is already gone */ }); });
  await page.route('**/api/permissions**', async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    if (request.method() === 'POST') {
      posts.push(`${request.method()} ${url.pathname}`);
      if (postHandler) return postHandler(route, url);
      const isOpen = /\/open$/.test(url.pathname);
      return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(isOpen ? { ok: true, opened: [] } : { ok: true, status: 'granted' }) });
    }
    if (getHandler) return getHandler(route, url);
    return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(snapshotFor(stub, url.searchParams.get('id'))) });
  });
  t.after(async () => { await context.close().catch(() => { /* expected: context close races a failed nav */ }); });
  await page.goto(`${host.url}${HARNESS_PATH}`, { waitUntil: 'load', timeout: HANG_GUARD_MS });
  return { page, posts, dialogs, context };
}

function skipMissing(t) {
  if (MISSING) { t.skip(`playwright chromium unavailable — ${MISSING}`); return true; }
  return false;
}

async function ensureBrowser() {
  // `browser` must hold the resolved Browser, never the launch() Promise: a Promise has no
  // newContext()/close(), and an orphaned Chromium keeps the runner process alive past the file.
  if (!browser) browser = await require('playwright').chromium.launch({ headless: true });
  return browser;
}

const fdaRow = (page) => page.locator('[data-perm-id="fda"]');
const fdaChip = (page) => page.locator('[data-perm-id="fda"] [data-perm-status]');

// --- Exactly the required rows render, and a poll flips fda green -----------------

test('Required rows render, and a stub fda->granted flips the row On within 3 s without a reload', async (t) => {
  if (skipMissing(t)) return;
  await ensureBrowser();
  const stub = makeStub();
  const { page } = await openHarness(t, {
    stub,
    autoOpen: true,
    init: () => { window.__macPermsPollIntervalMs = 200; },
  });

  await fdaRow(page).waitFor({ state: 'visible', timeout: HANG_GUARD_MS });

  // Every rendered row id is a registry id.
  const renderedIds = await page.$$eval('[data-perm-id]', (els) => els.map((el) => el.getAttribute('data-perm-id')));
  assert.ok(renderedIds.length > 0, 'the tab rendered rows');
  for (const id of renderedIds) assert.ok(PERMISSION_IDS.includes(id), `${id} is a registry id`);

  // Exactly the required rows are in the required group (fda + screen).
  const requiredIds = await page.$$eval('[data-perm-required] [data-perm-id]', (els) => els.map((el) => el.getAttribute('data-perm-id')).sort());
  assert.deepEqual(requiredIds, ['fda', 'screen']);
  assert.equal(await fdaChip(page).textContent(), 'Off', 'a denied row reads Off');

  // The screenshot capture row renders (required) and its sentence is the copy.
  const screenDesc = await page.locator('[data-perm-id="screen"] .mac-perm-row-desc').textContent();
  assert.match(screenDesc, /Cmd-Shift-S screenshot/);

  // Flip the stub; the polling chain must update the row in place.
  const started = Date.now();
  const fda = stub.rows.find((r) => r.id === 'fda');
  fda.status = 'granted';
  await waitFor(async () => (await fdaChip(page).textContent()) === 'On', { timeoutMs: HANG_GUARD_MS, label: 'fda chip turns On' });
  assert.ok(Date.now() - started < FLIP_BUDGET_MS, `the flip landed within ${FLIP_BUDGET_MS}ms`);
});

// --- Clicking Open Full Disk Access issues exactly one POST --------------------------------

test('Clicking "Open Full Disk Access" issues exactly one POST /api/permissions/fda/open', async (t) => {
  if (skipMissing(t)) return;
  await ensureBrowser();
  const stub = makeStub();
  const { page, posts } = await openHarness(t, { stub });
  await fdaRow(page).waitFor({ state: 'visible', timeout: HANG_GUARD_MS });

  await page.locator('[data-perm-id="fda"] [data-perm-action="open"]').click();
  await waitFor(() => posts.length >= 1, { timeoutMs: HANG_GUARD_MS, label: 'one open POST' });
  assert.deepEqual(posts, ['POST /api/permissions/fda/open']);
});

// --- Hiding the tab stops polling -----------------------------------------------------------

test('Switching away from the tab stops polling with stoppedReason hidden', async (t) => {
  if (skipMissing(t)) return;
  await ensureBrowser();
  const stub = makeStub();
  const { page } = await openHarness(t, { stub });
  await fdaRow(page).waitFor({ state: 'visible', timeout: HANG_GUARD_MS });

  await waitFor(async () => (await page.evaluate(() => window.__macPermsPollState().active)) === true, { timeoutMs: HANG_GUARD_MS, label: 'polling active' });
  // The real tab switch: SETUP.showTab -> _setSetupActiveTab -> MacPermissions.onSetupTabChange.
  await page.evaluate(() => window.SETUP.showTab('access'));
  const state = await page.evaluate(() => window.__macPermsPollState());
  assert.equal(state.active, false);
  assert.equal(state.stoppedReason, 'hidden');
});

test('The 10-minute cap is honoured (test override) with stoppedReason timeout', async (t) => {
  if (skipMissing(t)) return;
  await ensureBrowser();
  const stub = makeStub();
  const { page } = await openHarness(t, {
    stub,
    init: () => { window.__macPermsPollIntervalMs = 100; window.__macPermsPollMaxMs = 200; },
  });
  await fdaRow(page).waitFor({ state: 'visible', timeout: HANG_GUARD_MS });

  await waitFor(async () => {
    const state = await page.evaluate(() => window.__macPermsPollState());
    return state.active === false && state.stoppedReason === 'timeout';
  }, { timeoutMs: HANG_GUARD_MS, label: 'poll stops on the cap' });
});

// --- Dismiss: a banner loss renders, Dismiss hides it, a reload keeps it hidden -------------------

test('a banner loss renders, Dismiss hides it, and a reload keeps it hidden', async (t) => {
  if (skipMissing(t)) return;
  await ensureBrowser();
  const stub = makeStub({
    losses: [{ permissionId: 'fda', cause: 'cutover', dismissKey: 'perm-loss:fda:fp-1', banner: true }],
  });
  const { page } = await openHarness(t, { stub });
  const notice = page.locator('[data-perm-loss="perm-loss:fda:fp-1"]');
  await notice.waitFor({ state: 'visible', timeout: HANG_GUARD_MS });
  assert.match(await notice.textContent(), /Turn it on once in Full Disk Access/);

  await notice.locator('button').click();
  await waitFor(async () => !(await notice.isVisible()), { timeoutMs: HANG_GUARD_MS, label: 'notice dismissed' });

  // Reload: the auto-open flag is now set, so re-open explicitly and confirm the notice stays gone.
  await page.reload({ waitUntil: 'load', timeout: HANG_GUARD_MS });
  await page.evaluate(() => window.openMacPermissions());
  await fdaRow(page).waitFor({ state: 'visible', timeout: HANG_GUARD_MS });
  assert.equal(await page.locator('[data-perm-loss="perm-loss:fda:fp-1"]').count(), 0, 'a dismissed loss never shows again');
});

// --- no auto-open for unavailable-only rows --------------------------------------------------------

test('unavailable-only rows never auto-open the panel', async (t) => {
  if (skipMissing(t)) return;
  await ensureBrowser();
  const stub = makeStub();
  stub.rows.find((r) => r.id === 'fda').status = 'unavailable';
  stub.rows.find((r) => r.id === 'screen').status = 'unknown';
  const { page } = await openHarness(t, { stub });

  // The first-run nudge runs after boot and writes its flag once it has decided.
  await waitFor(async () => (await page.evaluate(() => localStorage.getItem('ctm_mac_perm_autoopen_v1'))) === '1', { timeoutMs: HANG_GUARD_MS, label: 'auto-open decision made' });
  const panelActive = await page.evaluate(() => document.getElementById('setup-panel').classList.contains('active'));
  assert.equal(panelActive, false, 'the panel stayed closed');
  const sectionShown = await page.evaluate(() => document.getElementById('setup-section-macperms').style.display);
  assert.notEqual(sectionShown, '', 'the mac-permissions section stayed hidden');
  assert.equal(await page.evaluate(() => window.__macPermsPollState().active), false);
});

// --- probe 1: a non-darwin platform creates no tab and stays closed -------------------------------

test('probe: a non-darwin snapshot creates no tab/section and never auto-opens', async (t) => {
  if (skipMissing(t)) return;
  await ensureBrowser();
  const stub = makeStub({ platform: 'linux' });
  const { page } = await openHarness(t, { stub });
  // The auto-open path deliberately does nothing off darwin; mount directly to read the creation gate.
  await page.evaluate(() => window.MacPermissions.mount(window));
  assert.equal(await page.evaluate(() => !!document.getElementById('setup-tab-macperms')), false, 'no tab is created off darwin');
  assert.equal(await page.evaluate(() => !!document.getElementById('setup-section-macperms')), false, 'no section is created off darwin');
  assert.equal(await page.evaluate(() => window.__macPermsPollState().active), false);
});

// --- probe 5: the module builds the tab/section on darwin, in place, without duplicates -----------

test('probe: the module creates the tab after Access and the section before Advanced, idempotently', async (t) => {
  if (skipMissing(t)) return;
  await ensureBrowser();
  const stub = makeStub();
  const { page } = await openHarness(t, { stub });
  await fdaRow(page).waitFor({ state: 'visible', timeout: HANG_GUARD_MS });

  const layout = await page.evaluate(() => ({
    tabs: Array.from(document.querySelectorAll('#setup-panel .setup-tab')).map((t) => t.dataset.tab),
    sections: Array.from(document.querySelectorAll('#setup-panel .setup-section')).map((s) => s.id),
  }));
  assert.deepEqual(layout.tabs, ['integrations', 'access', 'macperms', 'backups'], 'the tab sits right after Access');
  assert.ok(layout.sections.indexOf('setup-section-macperms') !== -1, 'the section was created');
  assert.ok(layout.sections.indexOf('setup-section-macperms') < layout.sections.indexOf('setup-section-advanced'), 'the section sits before Advanced');

  // A second mount must not duplicate either node.
  await page.evaluate(async () => { await window.MacPermissions.mount(window); await window.MacPermissions.mount(window); });
  const counts = await page.evaluate(() => ({
    tabs: document.querySelectorAll('#setup-panel [data-tab="macperms"]').length,
    sections: document.querySelectorAll('#setup-panel #setup-section-macperms').length,
  }));
  assert.equal(counts.tabs, 1, 'exactly one tab button');
  assert.equal(counts.sections, 1, 'exactly one section');
});

// --- probe 6: clicking the module-created tab drives the real tab switch --------------------------

test('probe: clicking the module-created tab switches to macperms (its own click handler)', async (t) => {
  if (skipMissing(t)) return;
  await ensureBrowser();
  const stub = makeStub();
  const { page } = await openHarness(t, { stub });
  await fdaRow(page).waitFor({ state: 'visible', timeout: HANG_GUARD_MS });

  // Leave the tab, then click the module-built button: only its own handler can bring the panel back.
  await page.evaluate(() => window.SETUP.showTab('access'));
  await waitFor(async () => (await page.evaluate(() => document.getElementById('setup-section-macperms').style.display)) === 'none', { timeoutMs: HANG_GUARD_MS, label: 'left macperms' });
  await page.locator('#setup-tab-macperms').click();
  await waitFor(async () => (await page.evaluate(() => document.getElementById('setup-section-macperms').style.display)) !== 'none', { timeoutMs: HANG_GUARD_MS, label: 'macperms shown after the click' });
});

// --- probe 2: a failed open is shown inline and never as an alert ---------------------------------

test('probe: a refused open renders the server error inline with no dialog', async (t) => {
  if (skipMissing(t)) return;
  await ensureBrowser();
  const stub = makeStub();
  const { page, dialogs } = await openHarness(t, {
    stub,
    postHandler: (route) => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ok: false, error: 'macOS refused to open Full Disk Access.' }) }),
  });
  await fdaRow(page).waitFor({ state: 'visible', timeout: HANG_GUARD_MS });
  await page.locator('[data-perm-id="fda"] [data-perm-action="open"]').click();
  const inline = page.locator('[data-perm-id="fda"] [data-perm-inline]');
  await waitFor(async () => (await inline.textContent()) === 'macOS refused to open Full Disk Access.', { timeoutMs: HANG_GUARD_MS, label: 'inline error' });
  assert.equal(await inline.isVisible(), true);
  assert.deepEqual(dialogs, [], 'no alert() was used');
});

// --- probe 3: a failing snapshot leaves the tab empty and polling off ------------------------------

test('probe: a failing snapshot renders nothing and never starts the poll', async (t) => {
  if (skipMissing(t)) return;
  await ensureBrowser();
  const stub = makeStub();
  const { page } = await openHarness(t, {
    stub,
    getHandler: (route) => route.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ ok: false, error: 'boom' }) }),
  });
  await waitFor(async () => (await page.evaluate(() => localStorage.getItem('ctm_mac_perm_autoopen_v1'))) === '1', { timeoutMs: HANG_GUARD_MS, label: 'boot fetch settled' });
  assert.equal(await page.locator('[data-perm-id]').count(), 0, 'nothing rendered from a failed fetch');
  assert.equal(await page.evaluate(() => window.__macPermsPollState().active), false);
});

// --- probe 4: a loss dismissed in an earlier session never re-renders ------------------------------

test('probe: a loss already dismissed in localStorage never renders', async (t) => {
  if (skipMissing(t)) return;
  await ensureBrowser();
  const stub = makeStub({ losses: [{ permissionId: 'fda', cause: 'cutover', dismissKey: 'perm-loss:fda:fp-1', banner: true }] });
  const { page } = await openHarness(t, {
    stub,
    autoOpen: false,
    init: () => { try { localStorage.setItem('ctm_mac_perm_loss_dismissed_v1', JSON.stringify(['perm-loss:fda:fp-1'])); } catch { /* ignore */ } },
  });
  // openMacPermissions (not mount) so the section is un-hidden; a hidden row would never be "visible".
  await page.evaluate(() => window.openMacPermissions());
  await fdaRow(page).waitFor({ state: 'visible', timeout: HANG_GUARD_MS });
  assert.equal(await page.locator('[data-perm-loss="perm-loss:fda:fp-1"]').count(), 0);
});
