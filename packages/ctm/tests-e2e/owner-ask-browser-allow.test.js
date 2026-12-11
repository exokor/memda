'use strict';

// The owner's Allow in the "need you" inbox, clicked in a REAL Chromium against the REAL client
// modules and the REAL owner-ask lane — the browser proof that the incident's no-op is gone.
//
// The incident: the owner opened the header "need you" inbox and clicked Allow on
// "<session> wants to open github.com". CTM showed a yellow "!" toast reading only "Decided", granted
// a browser permission covering NO origin in observe mode, the session's next `new_page` was refused
// `chrome_mode_observe_only`, and no new ask was ever raised.
//
// What is REAL here:
//   * the served client code is `public/js/core/owner-asks-inbox.js` (the inbox, its decide request
//     and its outcome toast) plus `public/js/core/02-toast.js` and its two dependencies — read off
//     disk and served over http from the same `public/` tree the app boots from;
//   * the routes are `lib/api/owner-asks.js` registered through `lib/api-router.js`, so the inbox's
//     POST lands on the real handler, which runs the real `lib/owner-asks-decide.js` against the real
//     producers (`lib/owner-asks.js` `accessAsks`) and the real grant store (`lib/hub-bridge-access.js`);
//   * the refusal that raises the ask is produced by the real `lib/chrome-door/executor.js` +
//     `lib/chrome-door/policy.js`, and the ask row is the store's own `requestPending`.
//
// What is stubbed, and why: the Chrome HOST. `chrome-devtools-mcp` (and the owner's Chrome) is
// replaced by a stub MCP client through the executor's own injected `mcp` seam. Nothing here starts a
// browser-host, opens a CDP socket or reads a Chrome profile — this is about the PILL, the ROW, the
// TOAST and the GRANT.
//
// NOTHING here intercepts a route: `/api/owner-asks*` is served by the real handler and read back off
// the real response (`page.waitForResponse`), never fulfilled from the test.
//
// Ports come from the scheduler lease (tests/helpers/server-fixture.js#pickPort); 3456/3457 are never
// touched. Every wait is `waitFor`-bounded by this file's hang guard, never a sleep.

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
// Capture a proof screenshot of the open inbox after the click.
const REPORT_DIR = process.env.OWNER_ALLOW_SCREENSHOT_DIR || os.tmpdir();
const SCREENSHOT_PATH = path.join(REPORT_DIR, 'owner-allow-toast.png');

const MACHINE = 'dev-chrome-host';
const MACHINE_NAME = 'dev-chrome-host';
// The asking session's own title — what the row and the toast must name ("example-program wants
// to open github.com", "Allowed example-program to use github.com for 1 h").
const SESSION = 'session-example-program-01';
const SESSION_TITLE = 'example-program';
// The legacy row (a box from before the ask carried an origin) gets its own session so the two
// scenarios can never share a grant.
const SESSION_LEGACY = 'session-second-lane-002';
const SESSION_LEGACY_TITLE = 'second lane';
const GITHUB = 'https://github.com';
// The exact outcome sentence (`granted` + the session label + the TTL as the owner says it).
const ALLOW_TOAST = 'Allowed example-program to use github.com for 1 h';
// The legacy sentence (OWNER_ASK_ERROR_TEXT): an origin-less ask names the Machines page.
const NEEDS_CARD_TOAST = 'Choose which sites to allow on the Machines page';

// --- browser discovery (the ONE allowed skip: chromium is genuinely absent) -----------------------
// A hermetic test child runs under a fake $HOME (tools/lib-test-env.js), so playwright's browser cache —
// resolved from $HOME — is empty even though the host has chromium. Resolve the real cache the way the
// OS user record does and export it BEFORE the first require('playwright').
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

// --- the stub chrome-devtools client (the injected `mcp` seam) -----------------------------------
// It records every call it receives, which is how "the SAME door call from step 1 now succeeds"
// is proven on the far side of the seam (the host really was reached).

function makeStubMcp() {
  const state = { pages: [], nextId: 1, calls: [] };
  return {
    state,
    async listTools() {
      return [{ name: 'new_page', description: '', inputSchema: { type: 'object' } }];
    },
    async callToolRaw(_server, tool, args) {
      state.calls.push({ tool: tool, args: args });
      if (tool === 'list_pages') {
        const text = state.pages.map((page) => `${page.pageId}: ${page.title} (${page.url})`).join('\n');
        return { content: [{ type: 'text', text: `## Pages\n${text}` }] };
      }
      if (tool === 'new_page') {
        const id = state.nextId++;
        const url = String((args && args.url) || GITHUB);
        state.pages = state.pages.concat([{ pageId: id, title: 'New', url: url, selected: true }]);
        const text = state.pages.map((page) => `${page.pageId}: ${page.title} (${page.url})${page.selected ? ' [selected]' : ''}`).join('\n');
        return { content: [{ type: 'text', text: `## Pages\n${text}` }] };
      }
      return { content: [{ type: 'text', text: 'ok' }] };
    },
  };
}

// --- the harness page (served, never written to disk) --------------------------------------------
// It loads the SHIPPING client modules over http and drives the page's own inbox wiring
// (`CtmOwnerAsks.refresh()` / `sync()` — exactly what index.html's 3 s tick calls). The toast is the
// real `public/js/core/02-toast.js`, so the outcome's TYPE is read off the real DOM (its icon class
// and colour), not off a recorded argument list.

const HARNESS_PATH = '/__owner-ask-browser-allow-harness.html';
const HARNESS_HTML = `<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8"><title>owner-ask inbox harness</title>
<link rel="stylesheet" href="/css/app.css"></head>
<body>
<div id="topbar"><div id="pending-grant-pill"></div></div>
<div id="toast-container"></div>
<script src="/js/core/01-util.js"></script>
<script src="/js/core/frame-slot.js"></script>
<script src="/js/core/02-toast.js"></script>
<script src="/js/core/owner-asks-outcome.js"></script>
<script src="/js/core/owner-asks-cards.js"></script>
<script src="/js/core/owner-asks-seen.js"></script>
<script src="/js/core/owner-asks-inbox.js"></script>
<script>
// The page's own Machines navigator (index.html's navTo), recorded instead of navigating.
function navTo(name) { window.__navTo = name; }
window.__harness = {
  // The page tick: read the merged set, then render + mount the pill and its panel.
  refresh: function () { return window.CtmOwnerAsks.refresh(); },
  sync: function () { return window.CtmOwnerAsks.sync(); },
  merged: function () { return window.CtmOwnerAsks.currentMerged(); },
  pillText: function () {
    var pill = document.querySelector('[data-owner-ask-pill]');
    return pill ? pill.textContent : null;
  },
  toggleOpen: function () {
    var pill = document.querySelector('[data-owner-ask-pill]');
    if (pill) pill.click();
    return pill ? pill.getAttribute('aria-expanded') : null;
  },
  rowTitles: function () {
    return Array.prototype.map.call(document.querySelectorAll('[data-owner-ask-item] .owner-ask-title'),
      function (node) { return node.textContent; });
  },
  rowIds: function () {
    return Array.prototype.map.call(document.querySelectorAll('[data-owner-ask-item]'),
      function (node) { return node.getAttribute('data-owner-ask-item'); });
  },
  panelOpen: function () {
    var panel = document.getElementById('owner-ask-inbox');
    return !!panel && panel.hidden !== true;
  },
  toast: function () {
    var el = document.querySelector('.toast[data-toast-kind="owner-ask-outcome"]');
    if (!el) return null;
    var icon = el.querySelector('.toast-icon');
    var msg = el.querySelector('.toast-msg');
    var title = el.querySelector('.toast-title');
    return {
      text: msg ? msg.textContent : null,
      title: title ? title.textContent : null,
      type: icon ? icon.className.replace(/^toast-icon\\s*/, '') : null,
      color: icon ? getComputedStyle(icon).color : null,
      svgPath: icon ? icon.querySelector('svg path').getAttribute('d') : null,
    };
  },
};
</script>
</body></html>`;

// --- the stub host server ------------------------------------------------------------------------

const MIME = {
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.html': 'text/html; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
};

/**
 * A REAL http server serving the real `public/` tree with the real owner-ask routes mounted
 * (`lib/api/owner-asks.js` → lib/api-router.js), reading the real outbox and decider.
 */
async function startStubHost({ outbox, decider } = {}) {
  const ownerAskApi = require('../lib/api/owner-asks');
  const { dispatchApi } = require('../lib/api-router');

  ownerAskApi._resetForTests();
  ownerAskApi.configure({
    hub: null, // no remote sets in this test: the machine's own frame IS the merged view
    outbox: outbox,
    sendJsonResponse: null,
    readJsonRequestBody: null,
    decider: decider,
  });
  ownerAskApi.register();

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    if (url.pathname === HARNESS_PATH) {
      res.writeHead(200, { 'Content-Type': MIME['.html'] });
      res.end(HARNESS_HTML);
      return;
    }
    if (url.pathname.startsWith('/api/')) {
      const handled = await dispatchApi(req, res, url);
      if (!handled) {
        res.writeHead(404, { 'Content-Type': MIME['.json'] });
        res.end('{"ok":false,"error":{"code":"not_found"}}');
      }
      return;
    }
    // The real public/ tree, byte for byte (the client code ships from here).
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

// --- the lane (store + producers + decider), the real modules -------------------------------------

const access = require('../lib/hub-bridge-access');
const ownerAsks = require('../lib/owner-asks');
const browserAccessModule = require('../lib/hub-bridge-browser-access');
const { createChromeExecutor } = require('../lib/chrome-door/executor');

// Regression proof: against the pre-fix decide module both tests fail —
// the incident test on the empty observe grant, the legacy-row test on the missing browser_ask_needs_card answer.
const { createOwnerAskDecider } = require('../lib/owner-asks-decide');

let tmpRoot = '';
// A legacy row (a browser ask whose row carries no origin) is fed to the REAL producer —
// `requestPending` refuses an origin-less ask by construction (it needs the refusal's origin), so the
// only way a pre-origin row exists is an older box's store. `tests/owner-asks-allow-effect.test.js`
// shapes it the same way.
let legacyRows = [];
let host = null;
let outbox = null;

function makeDeps(overrides = {}) {
  return {
    dataDir: tmpRoot,
    now: () => Date.now(),
    broadcast: null,
    ...overrides,
  };
}

/** The real producers of `lib/api/owner-asks.js` bootOwnerAsks, with only the `access` source wired. */
function makeSources() {
  return {
    access: () => ownerAsks.accessAsks({
      listPending: () => access.listPending().concat(legacyRows),
      machine: MACHINE,
      machineName: MACHINE_NAME,
    }),
  };
}

/** The decider the boot wiring builds, with the REAL store behind every reader. */
function makeDecider() {
  return createOwnerAskDecider({
    selfInstanceId: () => MACHINE,
    localSnapshot: () => outbox.snapshot(),
    merged: () => null,
    grantGrants: (input) => access.grantGrants(input),
    browserGrantFor: (machineId, sessionId) => access.browserGrantFor(machineId, sessionId),
    tierGrantLive: (machineId, sessionId, tier) => access.tierGrantLive(machineId, sessionId, tier),
    denyPending: (pendingId) => access.denyPending(pendingId),
    // The route's owner gate. The real page is an authenticated loopback browser; the gate is
    // not what this test is about, so it is answered as the page's own client is.
    ownerAuthOf: () => ({ ok: true, client: 'browser:cors' }),
  });
}

/** The real executor over the stub MCP client (the injected seam), with the real grant store. */
function makeExecutor(mcp) {
  return createChromeExecutor({
    mcp: mcp,
    access: access,
    dataDir: tmpRoot,
    isHost: () => true,
  });
}

/** A fresh browser + page on the harness path, with page errors collected for the final assertion. */
async function openHarnessPage(browser, url) {
  const page = await browser.newPage({ viewport: { width: 900, height: 720 } });
  const pageErrors = [];
  page.on('pageerror', (error) => pageErrors.push(String(error && error.message)));
  await page.goto(`${url}${HARNESS_PATH}`, { waitUntil: 'load', timeout: HANG_GUARD_MS });
  return { page, pageErrors };
}

test.before(async () => {
  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-owner-ask-browser-'));
  // The store, its identity resolvers, and the outbox are process singletons (exactly as at boot).
  access._resetForTests();
  access.configure(makeDeps());
  // The row NAMES the session it came from — the door resolves the title through the store's own
  // identity seam, so the sentence ("example-program wants to open github.com") is the real producer's.
  browserAccessModule.configureIdentity({
    selfInstanceId: () => MACHINE,
    selfDisplayName: () => MACHINE_NAME,
    isThisMachine: (id) => String(id) === MACHINE,
    localSessions: () => [
      { id: SESSION, title: SESSION_TITLE },
      { id: SESSION_LEGACY, title: SESSION_LEGACY_TITLE },
    ],
    machineRows: () => [],
  });
  outbox = ownerAsks.createOwnerAskOutbox({
    selfInstanceId: () => MACHINE,
    selfName: () => MACHINE_NAME,
    sources: makeSources(),
    controlSockets: () => [],
    send: () => {},
    onChange: null,
  });
  ownerAsks.setActiveOutbox(outbox);
  host = await startStubHost({ outbox: outbox, decider: makeDecider() });
});

test.after(async () => {
  if (outbox) outbox.stop();
  ownerAsks.setActiveOutbox(null);
  browserAccessModule.configureIdentity(null);
  if (host) await host.close();
  fs.rmSync(tmpRoot, { recursive: true, force: true });
});

// ---------------------------------------------------------------------------------------------
// The incident, end to end in Chromium: the inbox Allow grants the site and says so
// ---------------------------------------------------------------------------------------------

test('a browser ask refused by the door shows one "need you", and Allow in the inbox grants github.com', async (t) => {
  const missing = chromiumMissingReason();
  if (missing) { t.skip(`playwright chromium unavailable — ${missing}`); return; }

  const mcp = makeStubMcp();
  const executor = makeExecutor(mcp);

  // 1. The session calls an act-tier door tool with no grant: refused `chrome_grant_required`, and the
  //    refusal records the real browser ask (the row: origin, op, toolTier, session title).
  const refused = await executor.call({ machineId: MACHINE, callerSessionId: SESSION, tool: 'new_page', args: { url: GITHUB } });
  assert.equal(refused.ok, false, `the grantless call is refused: ${JSON.stringify(refused)}`);
  assert.equal(refused.error.code, 'chrome_grant_required');
  const pending = access.listPending().filter((row) => row.kind === 'browser');
  assert.equal(pending.length, 1, 'the refusal recorded exactly one browser ask');
  assert.equal(pending[0].origin, GITHUB);
  assert.equal(pending[0].op, 'new_page');
  assert.equal(pending[0].toolTier, 'act');
  assert.equal(pending[0].sessionTitle, SESSION_TITLE, 'the row names the asking session');
  const pendingId = pending[0].id;
  assert.equal(mcp.state.calls.filter((call) => call.tool === 'new_page').length, 0, 'the host was never reached for the refused call');

  // 2. The real page, over http, against the real routes.
  const playwright = require('playwright');
  const browser = await playwright.chromium.launch({ headless: true });
  t.after(async () => { await browser.close().catch(() => { /* expected: a failed run may already be closed */ }); });
  const { page, pageErrors } = await openHarnessPage(browser, host.url);

  // 3. The pill shows 1 and the row reads the expected sentence.
  await page.evaluate(() => window.__harness.refresh());
  await waitFor(async () => (await page.evaluate(() => window.__harness.pillText())) === '1 ask',
    { timeoutMs: HANG_GUARD_MS, intervalMs: 50, label: 'the "ask" pill shows 1' });
  await page.locator('[data-owner-ask-pill]').click();
  await waitFor(async () => await page.evaluate(() => window.__harness.panelOpen()),
    { timeoutMs: HANG_GUARD_MS, intervalMs: 50, label: 'the inbox panel opened' });
  assert.deepEqual(await page.evaluate(() => window.__harness.rowTitles()), ['example-program wants to open github.com']);
  assert.deepEqual(await page.evaluate(() => window.__harness.rowIds()), [`${MACHINE}/access:${pendingId}`]);

  // 4. The REAL Allow button, clicked with a real mouse event. No route interception: the request goes
  //    to the real handler and its real response is read back here.
  const decideResponse = page.waitForResponse(
    (response) => response.url().includes('/api/owner-asks/decide') && response.request().method() === 'POST',
    { timeout: HANG_GUARD_MS },
  );
  // An access ask's Allow is a CHOICE — one button per TTL, each carrying its own
  // data-owner-ask-ttl. Click the 1 h option (the primary), which is the span the grant names.
  await page.locator('[data-owner-ask-decision="allow"][data-owner-ask-ttl="3600"]').click();
  const response = await decideResponse;
  assert.equal(response.status(), 200, 'the decide route answered 200');
  const decided = await response.json();
  assert.deepEqual(decided.granted, {
    tier: 'browser', origins: [GITHUB], mode: 'act', developer: false, ttlSec: 3600, sessionId: SESSION,
  }, `the answer names what was granted: ${JSON.stringify(decided)}`);

  // 5. The outcome toast is the real DOM toast: the exact sentence, the success type (green check),
  //    never the yellow "!" of the incident.
  await waitFor(async () => await page.evaluate(() => window.__harness.toast() !== null),
    { timeoutMs: HANG_GUARD_MS, intervalMs: 25, label: 'the outcome toast rendered' });
  const toast = await page.evaluate(() => window.__harness.toast());
  assert.equal(toast.text, ALLOW_TOAST, 'the toast says exactly what happened');
  assert.equal(toast.type, 'success', `the outcome is a success toast, not the yellow "!" (${JSON.stringify(toast)})`);
  assert.equal(toast.color, 'rgb(158, 206, 106)', 'the success icon is green (--green)');
  assert.equal(toast.svgPath, 'M3 8.5L6.5 12L13 4', 'the success check mark, not the warning "!"');

  // The proof screenshot: the page right after the click, with the outcome toast up. Taken here — the
  // first moment the real toast exists — and the DOM facts beside it are recorded, so the picture can
  // be read back without an image viewer.
  fs.mkdirSync(REPORT_DIR, { recursive: true });
  await page.screenshot({ path: SCREENSHOT_PATH });
  assert.ok(fs.existsSync(SCREENSHOT_PATH), `the proof screenshot was written to ${SCREENSHOT_PATH}`);
  t.diagnostic(`screenshot ${SCREENSHOT_PATH}: ${JSON.stringify(await page.evaluate(() => ({
    panelOpen: window.__harness.panelOpen(),
    pill: window.__harness.pillText(),
    rowIds: window.__harness.rowIds(),
    toasts: Array.prototype.map.call(document.querySelectorAll('#toast-container .toast'), (el) => el.querySelector('.toast-msg').textContent),
  })))}`);

  // 6. The row is gone and the pill with it (the ask was answered, and the store really cleared it).
  await waitFor(async () => (await page.evaluate(() => window.__harness.rowIds())).length === 0,
    { timeoutMs: HANG_GUARD_MS, intervalMs: 25, label: 'the answered row left the inbox' });
  assert.equal(await page.evaluate(() => window.__harness.pillText()), null, 'nothing needs the owner any more');
  const frame = await page.evaluate(() => fetch('/api/owner-asks', { headers: { Accept: 'application/json' } })
    .then((res) => res.json())
    .then((body) => ({ at: body.at, asks: body.asks })));
  assert.deepEqual(frame.asks, [], 'the server no longer lists the ask');

  // 7. The store holds the grant the owner's click named — one session, one origin, act, one hour.
  const grant = access.browserGrantFor(MACHINE, SESSION);
  assert.ok(grant, 'the session holds a live browser grant');
  assert.deepEqual(grant.origins, [GITHUB]);
  assert.equal(grant.mode, 'act');
  assert.equal(grant.developer, false);
  assert.equal(access.listPending().filter((row) => row.kind === 'browser').length, 0, 'the ask row is cleared');

  // 8. The SAME door call now passes — the policy allows it and the stub host really receives it.
  const callsBefore = mcp.state.calls.length;
  const retried = await executor.call({ machineId: MACHINE, callerSessionId: SESSION, tool: 'new_page', args: { url: GITHUB } });
  assert.equal(retried.ok, true, `the retried call passes: ${JSON.stringify(retried)}`);
  const reached = mcp.state.calls.slice(callsBefore);
  assert.deepEqual(reached.map((call) => call.tool), ['new_page'], 'the host received the retried call');
  assert.equal(reached[0].args.url, GITHUB);

  assert.deepEqual(pageErrors, [], `no page error: ${pageErrors.join(' | ')}`);
});

// ---------------------------------------------------------------------------------------------
// An origin-less (legacy) browser ask keeps its row and points at the Machines page
// ---------------------------------------------------------------------------------------------

test('a browser ask with no origin keeps its row and offers the Machines page', async (t) => {
  const missing = chromiumMissingReason();
  if (missing) { t.skip(`playwright chromium unavailable — ${missing}`); return; }

  // An OLDER box's row: `kind:'browser'`, tier browser, and no origin at all. It reaches the inbox
  // through the REAL producer (`lib/owner-asks.js` `accessAsks`), so `ref.origin` is genuinely ''.
  legacyRows = [{
    id: 'legacy-browser-ask-1',
    machineId: MACHINE,
    callerSessionId: SESSION_LEGACY,
    tier: 'browser',
    kind: 'browser',
    op: 'mcp.list',
    summary: 'mcp.list',
    at: Date.now(),
  }];
  t.after(() => { legacyRows = []; });

  const playwright = require('playwright');
  const browser = await playwright.chromium.launch({ headless: true });
  t.after(async () => { await browser.close().catch(() => { /* expected: a failed run may already be closed */ }); });
  const { page, pageErrors } = await openHarnessPage(browser, host.url);

  await page.evaluate(() => window.__harness.refresh());
  await waitFor(async () => (await page.evaluate(() => window.__harness.pillText())) === '1 ask',
    { timeoutMs: HANG_GUARD_MS, intervalMs: 50, label: 'the legacy ask raises the pill' });
  await page.locator('[data-owner-ask-pill]').click();
  await waitFor(async () => await page.evaluate(() => window.__harness.panelOpen()),
    { timeoutMs: HANG_GUARD_MS, intervalMs: 50, label: 'the inbox panel opened' });

  const decideResponse = page.waitForResponse(
    (response) => response.url().includes('/api/owner-asks/decide') && response.request().method() === 'POST',
    { timeout: HANG_GUARD_MS },
  );
  // The origin-less ask renders the same TTL choices; click the 1 h option (the refusal is the
  // same whichever span is asked for — the route keys it on the missing origin, not the TTL).
  await page.locator('[data-owner-ask-decision="allow"][data-owner-ask-ttl="3600"]').click();
  const response = await decideResponse;
  assert.equal(response.status(), 400, 'an ask with no origin is refused');
  const body = await response.json();
  assert.equal(body.error, 'browser_ask_origin_missing');

  await waitFor(async () => await page.evaluate(() => window.__harness.toast() !== null),
    { timeoutMs: HANG_GUARD_MS, intervalMs: 25, label: 'the refusal toast rendered' });
  const toast = await page.evaluate(() => window.__harness.toast());
  assert.equal(toast.text, NEEDS_CARD_TOAST, 'the owner is told which page can answer it');
  assert.equal(toast.type, 'error', 'a refusal is not a success toast');
  assert.equal(toast.title, 'Go to Machines', 'the toast carries the next step');

  // The row STAYS open (the owner's Allow was not turned into a deny)…
  assert.deepEqual(await page.evaluate(() => window.__harness.rowIds()), [`${MACHINE}/access:legacy-browser-ask-1`]);
  assert.equal(await page.evaluate(() => window.__harness.panelOpen()), true, 'the inbox is still open on the row');
  // …and nothing was granted.
  assert.equal(access.browserGrantFor(MACHINE, SESSION_LEGACY), null, 'no browser grant was written');
  assert.deepEqual(pageErrors, [], `no page error: ${pageErrors.join(' | ')}`);
});
