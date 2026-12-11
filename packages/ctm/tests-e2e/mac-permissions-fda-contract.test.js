'use strict';

// The browser contract for the redesigned Mac-permissions tab. Where tests-e2e/mac-permissions-wizard.test.js drives
// the tab's behaviour and flow, this file pins the three things only a real browser can prove:
//
//   The row reads as a card (1px border, >=8px radius, >=12px padding) and the status chip is a
//           real pill, with the rules coming from the SHIPPING stylesheets (the harness links app.css +
//           setup.css + mac-permissions.css, so getComputedStyle reads the deployed cascade).
//   The FDA row's primary button POSTs /api/permissions/fda/open, "Show in Finder" POSTs
//           /api/permissions/fda/reveal, and "Copy path" puts the shown path on the clipboard.
//   A hidden->visible or focus change restarts the poll immediately (no waiting for the next
//           interval), and a burst of those events leaves exactly ONE live timer.
//
// The server is stubbed with Playwright page.route, exactly as the wizard test does; ports come from the
// scheduler lease (tests/helpers/server-fixture.js#pickPort) and 3456/3457 are never touched.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');

const { waitFor, hangGuardMsFor } = require('../../../tools/wait-for');
const { pickPort } = require('../tests/helpers/server-fixture');

const HANG_GUARD_MS = hangGuardMsFor(__filename);
const CTM_ROOT = path.join(__dirname, '..');
const PUBLIC_DIR = path.join(CTM_ROOT, 'public');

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

const HARNESS_PATH = '/__mac-perms-contract.html';
// The shipping stylesheets, so computed-style assertions read the real cascade.
const HARNESS_HTML = `<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8"><title>mac permissions contract</title>
<link rel="stylesheet" href="/css/app.css">
<link rel="stylesheet" href="/css/setup.css">
<link rel="stylesheet" href="/css/mac-permissions.css">
</head>
<body>
<div id="setup-panel" style="display:none;">
  <div class="setup-tab-bar">
    <button class="setup-tab active" data-tab="integrations">Integrations</button>
    <button class="setup-tab" data-tab="access">Access</button>
  </div>
  <div class="setup-section" id="setup-section-integrations"></div>
  <div class="setup-section" id="setup-section-access" style="display:none;"></div>
  <div class="setup-section" id="setup-section-advanced" style="display:none;"></div>
</div>
<script src="/js/setup.js"></script>
<script src="/js/setup-mac-permissions.js"></script>
</body></html>`;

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

function makeRow(id, extra) {
  return Object.assign({
    id, label: id, status: 'granted', required: false, canRequest: true,
    unlocks: '', guidance: '', paneUrls: [], evidence: {}, checkedAt: '2026-12-05T00:00:00.000Z',
  }, extra || {});
}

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

let host = null;
let browser = null;

test.before(async () => { host = await startStubHost(); });

test.after(async () => {
  if (browser) await browser.close().catch(() => { /* expected: a failed run may already be closed */ });
  if (host) await host.close();
});

async function openHarness(t, { stub, init, postHandler } = {}) {
  const context = await browser.newContext();
  if (init) await context.addInitScript(init);
  const page = await context.newPage();
  const posts = [];
  const dialogs = [];
  page.on('dialog', (dialog) => { dialogs.push(dialog.message()); dialog.dismiss().catch(() => { /* expected: a dismissing dialog is already gone */ }); });
  await page.route('**/api/permissions**', async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    if (request.method() === 'POST') {
      posts.push(`${request.method()} ${url.pathname}`);
      if (postHandler) return postHandler(route, url);
      return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ok: true, opened: [], target: '/Applications/Memda.app', code: 0 }) });
    }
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
  if (!browser) browser = await require('playwright').chromium.launch({ headless: true });
  return browser;
}

const fdaRow = (page) => page.locator('[data-perm-id="fda"]');
const fdaChip = (page) => page.locator('[data-perm-id="fda"] [data-perm-status]');

// --- The card + chip + path read from the real stylesheets ---------------------------------

test('The row is a bordered card and the status chip a real pill, from the shipping CSS', async (t) => {
  if (skipMissing(t)) return;
  await ensureBrowser();
  const stub = makeStub();
  const { page } = await openHarness(t, { stub, init: () => { window.__macPermsPollIntervalMs = 60000; } });
  await fdaRow(page).waitFor({ state: 'visible', timeout: HANG_GUARD_MS });

  const rowStyle = await fdaRow(page).evaluate((el) => {
    const s = getComputedStyle(el);
    return { display: s.display, borderTopWidth: s.borderTopWidth, borderTopStyle: s.borderTopStyle, borderRadius: s.borderRadius, paddingTop: s.paddingTop, paddingLeft: s.paddingLeft, gap: s.rowGap };
  });
  assert.equal(rowStyle.display, 'flex', 'the row is a flex column');
  assert.equal(rowStyle.borderTopWidth, '1px', 'a 1px border');
  assert.equal(rowStyle.borderTopStyle, 'solid');
  assert.ok(parseFloat(rowStyle.borderRadius) >= 8, `radius >= 8px, saw ${rowStyle.borderRadius}`);
  assert.ok(parseFloat(rowStyle.paddingTop) >= 12, `padding >= 12px, saw ${rowStyle.paddingTop}`);
  assert.ok(parseFloat(rowStyle.gap) > 0, 'a row gap');

  const chipStyle = await fdaChip(page).evaluate((el) => {
    const s = getComputedStyle(el);
    return { backgroundColor: s.backgroundColor, borderRadius: s.borderRadius, color: s.color };
  });
  assert.notEqual(chipStyle.backgroundColor, 'rgba(0, 0, 0, 0)', 'the chip has a filled pill background');
  assert.ok(parseFloat(chipStyle.borderRadius) >= 999, `a pill radius, saw ${chipStyle.borderRadius}`);

  const descStyle = await page.locator('[data-perm-id="fda"] .mac-perm-row-desc').evaluate((el) => getComputedStyle(el).color);
  const labelStyle = await page.locator('[data-perm-id="fda"] .mac-perm-row-label').evaluate((el) => getComputedStyle(el).color);
  assert.notEqual(descStyle, labelStyle, 'the description is dimmer than the label');

  const pathStyle = await page.locator('[data-perm-id="fda"] .mac-perm-path').evaluate((el) => {
    const s = getComputedStyle(el);
    return { fontFamily: s.fontFamily, wordBreak: s.wordBreak, backgroundColor: s.backgroundColor };
  });
  assert.match(pathStyle.fontFamily, /mono/i, 'the path is monospace');
  assert.equal(pathStyle.wordBreak, 'break-all', 'a long path wraps');
  assert.notEqual(pathStyle.backgroundColor, 'rgba(0, 0, 0, 0)', 'the path has a code background');
});

test('The ⌘⇧G step list renders as a real list for a path identity', async (t) => {
  if (skipMissing(t)) return;
  await ensureBrowser();
  const stub = makeStub({ identity: { kind: 'path', clientId: '/Users/example/bin/memda', path: '/Users/example/bin/memda', teamId: null, tier: null, fingerprint: 'fp-2' } });
  const { page } = await openHarness(t, { stub, init: () => { window.__macPermsPollIntervalMs = 60000; } });
  await fdaRow(page).waitFor({ state: 'visible', timeout: HANG_GUARD_MS });
  const steps = page.locator('[data-perm-id="fda"] .mac-perm-steps');
  await steps.waitFor({ state: 'visible', timeout: HANG_GUARD_MS });
  assert.equal(await steps.evaluate((el) => getComputedStyle(el).display), 'flex');
  assert.equal(await steps.locator('li').count(), 3);
  assert.equal(await page.locator('[data-perm-id="fda"] .mac-perm-path').textContent(), '/Users/example/bin/memda');
});

// --- The three FDA buttons do exactly their one thing --------------------------------------

test('The primary button POSTs /api/permissions/fda/open, and Show in Finder POSTs /reveal', async (t) => {
  if (skipMissing(t)) return;
  await ensureBrowser();
  const stub = makeStub();
  const { page, posts, dialogs } = await openHarness(t, { stub, init: () => { window.__macPermsPollIntervalMs = 60000; } });
  await fdaRow(page).waitFor({ state: 'visible', timeout: HANG_GUARD_MS });

  const primary = page.locator('[data-perm-id="fda"] [data-perm-action="open"]');
  assert.equal(await primary.textContent(), 'Open Full Disk Access');
  assert.match(await primary.getAttribute('class'), /setup-btn-primary/, 'the open control is the primary button');
  await primary.click();
  await waitFor(() => posts.includes('POST /api/permissions/fda/open'), { timeoutMs: HANG_GUARD_MS, label: 'open POST' });

  await page.locator('[data-perm-id="fda"] [data-perm-action="reveal"]').click();
  await waitFor(() => posts.includes('POST /api/permissions/fda/reveal'), { timeoutMs: HANG_GUARD_MS, label: 'reveal POST' });

  assert.deepEqual(posts, ['POST /api/permissions/fda/open', 'POST /api/permissions/fda/reveal']);
  assert.deepEqual(dialogs, [], 'no alert() anywhere');
});

test('Copy path writes the shown path to the clipboard and confirms inline', async (t) => {
  if (skipMissing(t)) return;
  await ensureBrowser();
  const stub = makeStub();
  const { page } = await openHarness(t, {
    stub,
    init: () => {
      window.__macPermsPollIntervalMs = 60000;
      window.__copied = null;
      try {
        Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: (text) => { window.__copied = String(text); return Promise.resolve(); } } });
      } catch { /* ignore: a non-configurable clipboard falls back to the ⌘C hint */ }
    },
  });
  await fdaRow(page).waitFor({ state: 'visible', timeout: HANG_GUARD_MS });

  await page.locator('[data-perm-id="fda"] [data-perm-action="copy"]').click();
  await waitFor(async () => (await page.evaluate(() => window.__copied)) === '/Applications/Memda.app', { timeoutMs: HANG_GUARD_MS, label: 'path copied' });
  const inline = page.locator('[data-perm-id="fda"] [data-perm-inline]');
  await waitFor(async () => (await inline.textContent()) === 'Copied', { timeoutMs: HANG_GUARD_MS, label: 'copy confirmation' });
});

// --- Visibility + focus restart the poll, with ONE timer ---------------------------

test('Returning to the tab visible refreshes a just-granted row immediately', async (t) => {
  if (skipMissing(t)) return;
  await ensureBrowser();
  const stub = makeStub();
  const { page } = await openHarness(t, {
    stub,
    init: () => {
      // A poll interval far longer than this test: only a restart can refresh the row.
      window.__macPermsPollIntervalMs = 60000;
      // Record every timer delay the page schedules. The restart's first tick must be 0 ms, never the
      // 60 s interval, so the row flipping to On is causal evidence of an immediate refresh rather than
      // a wall-clock budget.
      window.__scheduledDelays = [];
      const realSetTimeout = window.setTimeout.bind(window);
      window.setTimeout = (fn, ms, ...rest) => { window.__scheduledDelays.push(Number(ms)); return realSetTimeout(fn, ms, ...rest); };
      let visibility = 'visible';
      Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => visibility });
      window.__setVisibility = (value) => { visibility = value; document.dispatchEvent(new Event('visibilitychange')); };
    },
  });
  await fdaRow(page).waitFor({ state: 'visible', timeout: HANG_GUARD_MS });
  assert.equal(await fdaChip(page).textContent(), 'Off');

  // Hide: the poll stops.
  await page.evaluate(() => window.__setVisibility('hidden'));
  assert.equal(await page.evaluate(() => window.__macPermsPollState().stoppedReason), 'hidden');

  // The owner flips the grant in System Settings; coming back must show it at once.
  stub.rows.find((r) => r.id === 'fda').status = 'granted';
  await page.evaluate(() => { window.__scheduledDelays.length = 0; window.__setVisibility('visible'); });
  await waitFor(async () => (await fdaChip(page).textContent()) === 'On', { timeoutMs: HANG_GUARD_MS, label: 'row refreshed on visible' });
  assert.equal(await page.evaluate(() => window.__macPermsPollState().restartReason), 'visible', 'the visible event restarted the poll');
  assert.ok((await page.evaluate(() => window.__scheduledDelays)).includes(0), 'the refresh was immediate (0 ms first tick), not the next 60 s interval');
});

test('A window focus event restarts the poll without a visibility change', async (t) => {
  if (skipMissing(t)) return;
  await ensureBrowser();
  const stub = makeStub();
  const { page } = await openHarness(t, {
    stub,
    init: () => {
      window.__macPermsPollIntervalMs = 60000;
      // As above: the focus-driven restart must schedule its first tick at 0 ms, not the 60 s interval.
      window.__scheduledDelays = [];
      const realSetTimeout = window.setTimeout.bind(window);
      window.setTimeout = (fn, ms, ...rest) => { window.__scheduledDelays.push(Number(ms)); return realSetTimeout(fn, ms, ...rest); };
    },
  });
  await fdaRow(page).waitFor({ state: 'visible', timeout: HANG_GUARD_MS });
  assert.equal(await fdaChip(page).textContent(), 'Off');

  stub.rows.find((r) => r.id === 'fda').status = 'granted';
  await page.evaluate(() => { window.__scheduledDelays.length = 0; window.dispatchEvent(new Event('focus')); });
  await waitFor(async () => (await fdaChip(page).textContent()) === 'On', { timeoutMs: HANG_GUARD_MS, label: 'row refreshed on focus' });
  assert.equal(await page.evaluate(() => window.__macPermsPollState().restartReason), 'focus', 'the focus event restarted the poll');
  assert.ok((await page.evaluate(() => window.__scheduledDelays)).includes(0), 'focus refreshed the row immediately (0 ms first tick)');
});

test('A burst of 20 focus/visible events leaves exactly one live timer', async (t) => {
  if (skipMissing(t)) return;
  await ensureBrowser();
  const stub = makeStub();
  const { page } = await openHarness(t, {
    stub,
    init: () => {
      window.__macPermsPollIntervalMs = 60000;
      const live = new Set();
      const originalSet = window.setTimeout.bind(window);
      const originalClear = window.clearTimeout.bind(window);
      window.setTimeout = (fn, ms, ...rest) => {
        const id = originalSet(() => { live.delete(id); fn(); }, ms, ...rest);
        live.add(id);
        return id;
      };
      window.clearTimeout = (id) => { live.delete(id); return originalClear(id); };
      window.__liveTimerCount = () => live.size;
      let visibility = 'visible';
      Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => visibility });
      window.__setVisibility = (value) => { visibility = value; document.dispatchEvent(new Event('visibilitychange')); };
    },
  });
  await fdaRow(page).waitFor({ state: 'visible', timeout: HANG_GUARD_MS });
  await waitFor(async () => (await page.evaluate(() => window.__macPermsPollState().active)) === true, { timeoutMs: HANG_GUARD_MS, label: 'polling active' });

  const live = await page.evaluate(() => {
    for (let i = 0; i < 20; i += 1) {
      window.dispatchEvent(new Event('focus'));
      window.__setVisibility('visible');
    }
    return window.__liveTimerCount();
  });
  assert.equal(live, 1, 'exactly one live timer after the burst');
  assert.equal(await page.evaluate(() => window.__macPermsPollState().active), true);
});

test('A completed row action restarts the poll with a fresh startedAt and reason "action"', async (t) => {
  if (skipMissing(t)) return;
  await ensureBrowser();
  const stub = makeStub();
  const { page } = await openHarness(t, { stub, init: () => { window.__macPermsPollIntervalMs = 60000; } });
  await fdaRow(page).waitFor({ state: 'visible', timeout: HANG_GUARD_MS });
  await waitFor(async () => (await page.evaluate(() => window.__macPermsPollState().active)) === true, { timeoutMs: HANG_GUARD_MS, label: 'polling active' });

  // startPolling clears restartReason; only an action/focus/visible restart sets it again.
  const before = await page.evaluate(() => window.__macPermsPollState());
  assert.equal(before.restartReason, null, 'a fresh start has no restart reason');

  await page.waitForTimeout(25);
  await page.locator('[data-perm-id="fda"] [data-perm-action="reveal"]').click();
  await waitFor(
    async () => (await page.evaluate(() => window.__macPermsPollState().restartReason)) === 'action',
    { timeoutMs: HANG_GUARD_MS, label: 'action-driven restart' },
  );

  const after = await page.evaluate(() => window.__macPermsPollState());
  assert.equal(after.active, true, 'still polling after the action');
  assert.ok(after.startedAt > before.startedAt, `startedAt is fresh (${after.startedAt} > ${before.startedAt})`);
  assert.equal(after.timerArmed, true, 'exactly one timer after the action restart');
});

// --- The launcher-switch card, and the collapsed legacy list ------------------

const LAUNCHER_COMMAND = 'node /Users/example/checkout/packages/installer/bin/create-memda.js service --checkout /Users/example/checkout --port 4567 --build-memda-app';

test('The switch card shows for a path identity, and Dismiss survives a re-render', async (t) => {
  if (skipMissing(t)) return;
  await ensureBrowser();
  const stub = makeStub({
    identity: { kind: 'path', clientId: '/Users/example/bin/node', path: '/Users/example/bin/node', teamId: null, tier: null, fingerprint: 'fp-path' },
    launcherSwitch: { command: LAUNCHER_COMMAND },
  });
  const { page } = await openHarness(t, { stub, init: () => { window.__macPermsPollIntervalMs = 60000; } });

  const card = page.locator('[data-perm-launcher]');
  await card.waitFor({ state: 'visible', timeout: HANG_GUARD_MS });
  assert.equal(await card.locator('.mac-perm-launcher-title').textContent(), "Make macOS show 'Memda' instead of 'node'");
  assert.equal(await card.locator('[data-perm-launcher-command]').textContent(), LAUNCHER_COMMAND);

  await card.locator('[data-perm-action="launcher-dismiss"]').click();
  await waitFor(async () => (await page.locator('[data-perm-launcher]').count()) === 0, { timeoutMs: HANG_GUARD_MS, label: 'card dismissed' });

  // A fresh render from the same server snapshot must not bring it back (the dismissal is per browser).
  await page.evaluate(() => window.MacPermissions.openMacPermissions(window));
  await page.waitForTimeout(50);
  assert.equal(await page.locator('[data-perm-launcher]').count(), 0, 'the dismissal survives a re-render');
});

test('A bundle identity shows no switch card', async (t) => {
  if (skipMissing(t)) return;
  await ensureBrowser();
  const { page } = await openHarness(t, { stub: makeStub(), init: () => { window.__macPermsPollIntervalMs = 60000; } });
  await fdaRow(page).waitFor({ state: 'visible', timeout: HANG_GUARD_MS });
  assert.equal(await page.locator('[data-perm-launcher]').count(), 0, 'a bundle identity offers no switch');
});

test('The legacy node entries collapse into a CLOSED <details> that lists every path', async (t) => {
  if (skipMissing(t)) return;
  await ensureBrowser();
  const legacy = ['/Users/example/.nvm/versions/node/v24.22.0/bin/node', '/usr/local/bin/node'];
  const { page } = await openHarness(t, { stub: makeStub({ legacyClients: legacy }), init: () => { window.__macPermsPollIntervalMs = 60000; } });

  const details = page.locator('[data-perm-legacy]');
  await details.waitFor({ state: 'visible', timeout: HANG_GUARD_MS });
  assert.equal(await details.evaluate((el) => el.open), false, 'closed by default');
  assert.equal(await details.getAttribute('open'), null, 'no open attribute');
  assert.equal(await details.locator('.mac-perm-legacy-path').count(), 2);
  assert.deepEqual(await details.locator('.mac-perm-legacy-path').allTextContents(), legacy);
  assert.equal(await details.locator('.mac-perm-legacy-path').first().isVisible(), false, 'the list stays collapsed until opened');
});
