'use strict';

// the browser proof that a PENDING program grant can be approved from the two surfaces the owner
// actually uses -- the desktop top-bar owner-ask popover and the phone home inbox at /m/ -- and that a
// browser WITHOUT the owner credential is told so, in one line, with a way to fix it.
//
// What is REAL here:
//   * the served client code is read off disk from the same `public/` tree the app boots from:
//     `public/js/core/owner-ask-grant-card.js` (the slot mount + the refused line), `grant-card.js`
//     (the card, its Approve/Deny buttons and `decideGrant`), `owner-asks-cards.js` (the slot markup),
//     `owner-asks-inbox.js` (the pill + the panel) and `public/m/owner-asks.js` (the phone view);
//   * the routes are the real `lib/api/programs.js` and `lib/api/owner-asks.js`, registered through
//     `lib/api-router.js#dispatchApi`, over a real in-memory program store (`lib/storage/program-store.js`
//     + `lib/program/grants.js`) seeded through the store's own mutations;
//   * the owner credential is the REAL one: a `ctm_device_tokens` row of kind `desktop-browser` paired
//     via this instance, handed to Chromium as the HttpOnly `ctm_owner_device` cookie, resolved on the
//     request path by the real `lib/desktop-owner-priming.js#primeOwnerDeviceRow` and judged by the real
//     `lib/program/owner-auth.js#ownerAuthOf` branch (e). The phone is the real branch (b) -- a
//     non-loopback `device-token` caller.
//
// What is stubbed: the auth WALL that normally fills `req.ctmAuth`, and nothing else. `dispatchApi`
// performs no auth of its own (the handlers read `req.ctmAuth`), so the stub host synthesizes it per
// request -- exactly the seam the neighbouring `owner-ask-browser-allow.test.js` uses for its decider.
// No route is intercepted: every request lands on the real handler and its real response is read back.
//
// NOTHING here skips when the code is stale: a missing selector, a non-`active` row or a missing refused
// line fails the run. The one skip is a genuinely absent Chromium.
//
// Ports come from the scheduler lease (tests/helpers/server-fixture.js#pickPort); 3456/3457 are never
// touched. Every wait is `waitFor`-bounded by this file's hang guard, never a sleep.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const Database = require('better-sqlite3');

const { waitFor, hangGuardMsFor } = require('../../../tools/wait-for');
const { pickPort } = require('../tests/helpers/server-fixture');
const { readFrontendSource } = require('../bin/frontend-source');
const { hasClassicEntryMarker } = require('../lib/classic-script-asset');
const { createProgramStore } = require('../lib/storage/program-store');
const grantsModule = require('../lib/program/grants');
const programsApi = require('../lib/api/programs');
const desktopPairing = require('../lib/desktop-pairing');
const mobileAuthStore = require('../lib/mobile-auth-desktop-store');
const priming = require('../lib/desktop-owner-priming');

const HANG_GUARD_MS = hangGuardMsFor(__filename);
const CTM_ROOT = path.join(__dirname, '..');
const PUBLIC_DIR = path.join(CTM_ROOT, 'public');

// --- the seed's identities -----------------------------------------------------------------------
const MACHINE = 'dev-owner-host';
const MACHINE_NAME = 'dev-owner-host';
// The instance this box paired the desktop browser through. `ownerAuthOf` branch (e) admits only a row
// whose `paired_via_instance_id` is THIS box's own instance id.
const SELF = 'instance-grant-card-self';
const EM = 'sess-em-grant-card';
const EM_TITLE = 'example-program';
const TL = 'sess-tl-grant-card';
const SHA_A = 'a'.repeat(40);
const SHA_B = 'b'.repeat(40);
const SHA_C = 'c'.repeat(40);
const SHA_D = 'd'.repeat(40);
const GIT_REMOTE = 'git@github.com:owner/repo.git';
const GIT_REF = 'refs/heads/main';
const OWNER_COOKIE = 'ctm_owner_device';
// The exact neutral refusal sentence.
const REFUSED_TEXT = 'Approve this on your phone or type your go in the session.';

function gitTarget(sha) {
  return { remote_url: GIT_REMOTE, ref: GIT_REF, sha };
}

// --- browser discovery (the ONE allowed skip: chromium is genuinely absent) -----------------------
// A hermetic test child runs under a fake $HOME (tools/lib-test-env.js), so playwright's browser cache --
// resolved from $HOME -- is empty even though the host has chromium. Resolve the real cache the way the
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

// --- the harness pages (served, never written to disk) --------------------------------------------
// Desktop: the top-bar pill + panel, exactly the modules index.html loads, in index.html's own order --
// including `grant-failure-text.js` and `grant-card.js` BEFORE `owner-ask-grant-card.js`, whose
// module-eval captures `renderGrantCards`/`bindGrantCards`/`grantCardsUrlFor` off the page globals.

const DESKTOP_HARNESS_PATH = '/__owner-ask-grant-card-desktop-harness.html';
const DESKTOP_HARNESS_HTML = `<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8"><title>grant card popover harness</title>
<link rel="stylesheet" href="/css/app.css"></head>
<body>
<div id="topbar"><div id="pending-grant-pill"></div></div>
<div id="toast-container"></div>
<script src="/js/core/01-util.js"></script>
<script src="/js/core/frame-slot.js"></script>
<script src="/js/core/02-toast.js"></script>
<script src="/js/core/owner-asks-outcome.js"></script>
<script src="/js/core/owner-asks-cards.js"></script>
<script src="/js/core/grant-failure-text.js"></script>
<script src="/js/core/grant-card-util.js"></script>
<script src="/js/core/grant-card.js"></script>
<script src="/js/core/owner-ask-grant-card.js"></script>
<script src="/js/core/owner-asks-seen.js"></script>
<script src="/js/core/owner-asks-inbox.js"></script>
<script>
window.__harness = {
  refresh: function () { return window.CtmOwnerAsks.refresh(); },
  merged: function () { return window.CtmOwnerAsks.currentMerged(); },
  pillText: function () {
    var pill = document.querySelector('[data-owner-ask-pill]');
    return pill ? pill.textContent : null;
  },
  rowIds: function () {
    return Array.prototype.map.call(document.querySelectorAll('[data-owner-ask-item]'),
      function (node) { return node.getAttribute('data-owner-ask-item'); });
  },
  panelOpen: function () {
    var panel = document.getElementById('owner-ask-inbox');
    return !!panel && panel.hidden !== true;
  },
  refusals: function () {
    return Array.prototype.map.call(document.querySelectorAll('[data-owner-ask-refused-line]'), function (node) {
      var link = node.querySelector('[data-owner-ask-refused-link], .owner-ask-refused-link');
      var dim = node.querySelector('[data-owner-ask-refused-dismiss]');
      return {
        item: (function (n) { var p = n; while (p && !(p.getAttribute && p.getAttribute('data-owner-ask-item'))) p = p.parentNode; return p ? p.getAttribute('data-owner-ask-item') : null; })(node),
        text: node.textContent,
        href: link ? link.getAttribute('href') : null,
        dismiss: !!dim,
      };
    });
  },
  dismissedKeys: function () {
    try { return JSON.parse(window.localStorage.getItem('ctm.grantRefusedLine.dismissed') || '[]'); } catch (e) { return []; }
  },
  grantStates: function () {
    return Array.prototype.map.call(document.querySelectorAll('[data-owner-ask-grant-slot]'), function (node) {
      return {
        session: node.getAttribute('data-session'),
        grantId: node.getAttribute('data-grant-id'),
        state: node.getAttribute('data-owner-ask-grant-state'),
        hidden: node.hidden === true,
        html: node.innerHTML,
      };
    });
  },
  cardIds: function () {
    return Array.prototype.map.call(document.querySelectorAll('[data-grant-card]'),
      function (node) { return node.getAttribute('data-grant-id'); });
  },
};
</script>
</body></html>`;

// Phone: served under /m/ (the real phone app path), loading the real phone module LAST, after the same
// core modules public/m/index.html loads. The view is installed with the page's own `request`, which is
// what app.js hands it -- so the grant read/decide ride the phone's authenticated fetch.
const PHONE_HARNESS_PATH = '/m/__owner-ask-grant-card-harness.html';
const PHONE_HARNESS_HTML = `<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8"><title>phone owner-ask harness</title>
<meta name="viewport" content="width=device-width, initial-scale=1">
<link rel="stylesheet" href="/m/app.css"></head>
<body>
<div id="owner-asks-host"></div>
<script src="/js/core/01-util.js"></script>
<script src="/js/core/grant-failure-text.js"></script>
<script src="/js/core/grant-card-util.js"></script>
<script src="/js/core/grant-card.js"></script>
<script src="/js/core/owner-asks-outcome.js"></script>
<script src="/js/core/owner-asks-cards.js"></script>
<script src="/js/core/owner-ask-grant-card.js"></script>
<script src="/js/core/owner-asks-seen.js"></script>
<script src="/js/core/owner-asks-inbox.js"></script>
<script src="/m/owner-asks.js"></script>
<script>
// The phone's own authenticated fetch (app.js's api()): the parsed payload on success, a thrown
// {status, body} on a refusal -- the shape the core card's decideGrant and requestFetch read.
function phoneRequest(path, options) {
  var opts = options || {};
  var headers = { Accept: 'application/json', 'x-ctm-owner-mode': 'phone' };
  if (opts.body !== undefined && opts.body !== null) headers['Content-Type'] = 'application/json';
  return fetch(path, {
    method: opts.method || 'GET',
    headers: headers,
    body: opts.body === undefined || opts.body === null ? undefined : JSON.stringify(opts.body),
  }).then(function (res) {
    return res.text().then(function (text) {
      var body = null;
      try { body = text ? JSON.parse(text) : null; } catch (e) { body = null; }
      if (!res.ok) {
        var error = new Error('http_' + res.status);
        error.status = res.status;
        error.body = body;
        throw error;
      }
      return body;
    });
  });
}
window.__phone = window.CtmPhoneOwnerAsks.install({
  request: phoneRequest,
  container: document.getElementById('owner-asks-host'),
});
window.__phoneHarness = {
  refresh: function () { return window.__phone.refresh(); },
  expanded: function () {
    var list = document.querySelector('[data-owner-ask-phone-list]');
    return !!list && list.hidden !== true;
  },
  pillText: function () {
    var pill = document.querySelector('[data-owner-ask-pill]');
    return pill ? pill.textContent : null;
  },
  cardIds: function () {
    return Array.prototype.map.call(document.querySelectorAll('[data-grant-card]'),
      function (node) { return node.getAttribute('data-grant-id'); });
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

// The bytes the browser must execute for one public/ asset. A classic split entry (e.g.
// `/js/core/grant-card.js`) is a 3-line `@split-classic-entry` descriptor on disk; its real program
// lives on the parts, so it is served ASSEMBLED (readFrontendSource — the same logical read the unit
// fixtures use) exactly as production's static layer serves it. Every ordinary asset is byte-for-byte.
function staticAssetBody(file) {
  const bytes = fs.readFileSync(file);
  return hasClassicEntryMarker(bytes) ? Buffer.from(readFrontendSource(file)) : bytes;
}

/**
 * The `req.ctmAuth` the auth wall would have built. Desktop: a loopback page -- worth nothing on its
 * own, which is the point (the COOKIE is the credential, branch (e)). Phone: a non-loopback
 * `device-token` caller (branch (b)).
 */
function ownerAuthForRequest(req) {
  const mode = String((req.headers || {})['x-ctm-owner-mode'] || '');
  if (mode === 'phone') {
    return { authenticated: true, isLoopback: false, source: 'device-token', deviceId: 'phone-grant-card', device: { kind: 'phone' } };
  }
  return { authenticated: true, isLoopback: true, source: 'loopback' };
}

/**
 * A REAL http server serving the real `public/` tree with the real program-grant and owner-ask routes
 * mounted (`lib/api/programs.js`, `lib/api/owner-asks.js` -> lib/api-router.js), and the real
 * desktop-credential priming step on the owner-asserted grant rows.
 */
async function startStubHost({ outbox, db } = {}) {
  const ownerAskApi = require('../lib/api/owner-asks');
  const { dispatchApi } = require('../lib/api-router');

  ownerAskApi._resetForTests();
  ownerAskApi.configure({
    hub: null, // no remote sets in this test: the machine's own frame IS the merged view
    outbox: outbox,
    sendJsonResponse: null,
    readJsonRequestBody: null,
    decider: () => ({ ok: false, error: 'no_decider' }),
  });
  ownerAskApi.register();

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    req.ctmAuth = ownerAuthForRequest(req);
    // The real pre-step `lib/remote-session-forward.js#_serveLocal` runs before the four owner-asserted
    // grant rows reach `ownerAuthOf`. It attaches `req.ctmOwnerDevice` only for a covered credential.
    if (url.pathname.startsWith('/api/programs/grants/')) {
      try {
        await priming.primeOwnerDeviceRow(req, { db: db, dbModule: {}, isOwnerAssertedRoute: () => true });
      } catch (error) {
        // REPORT: a priming fault is a real fault; the gate then refuses exactly as it would with no row.
        // eslint-disable-next-line no-console
        console.error('[grant-card-browser] priming failed:', (error && error.message) || error);
      }
    }
    if (url.pathname === DESKTOP_HARNESS_PATH) {
      res.writeHead(200, { 'Content-Type': MIME['.html'] });
      res.end(DESKTOP_HARNESS_HTML);
      return;
    }
    if (url.pathname === PHONE_HARNESS_PATH) {
      res.writeHead(200, { 'Content-Type': MIME['.html'] });
      res.end(PHONE_HARNESS_HTML);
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
    // The real public/ tree (the client code ships from here). A classic split entry is served as its
    // assembled program (staticAssetBody); everything else byte for byte.
    const rel = String(url.pathname).replace(/^\/+/, '');
    const file = path.join(PUBLIC_DIR, rel);
    if (!file.startsWith(PUBLIC_DIR) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) {
      res.writeHead(404, { 'Content-Type': 'text/plain' });
      res.end('not found');
      return;
    }
    res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream' });
    res.end(staticAssetBody(file));
  });

  const { port, server: probe } = await pickPort();
  if (probe) await new Promise((resolve) => probe.close(resolve));
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', resolve);
  });
  return { port, url: `http://127.0.0.1:${port}`, close: () => new Promise((resolve) => server.close(resolve)) };
}

// --- the world: a real program store, EM/TL membership, real grants ------------------------------

/** `tests/grant-card.01.test.js#makeDbModule` -- the seam `lib/api/programs.js#configure` reads. */
function makeDbModule(w) {
  return {
    db: w.db,
    dbFor: () => w.db,
    getDomainDb: () => w.db,
    programStoreMutate: (op, args) => w.mutate(op, args),
    getSetting: (_key, def) => def,
    setSetting: () => {},
    flushWal: () => {},
  };
}

function makeWorld() {
  const db = new Database(':memory:');
  const store = createProgramStore({ getCoreDb: () => db });
  const mutate = (op, args) => store.mutate(op, args);
  const programId = mutate('programCreate', {
    slug: 'prog', title: 'Program', emCtmSessionId: EM, charterJson: '{"goal_md":"go"}',
    createdAt: '2026-11-05T00:00:00.000Z',
  }).id;
  const ticketId = mutate('programLaneCreate', {
    programId, slug: 'lane', title: 'Lane', laneClass: 'implementation', whySession: 'multi_wp',
    scopeMd: 'scope', sourceMd: 'source', repoRoot: '/repo', ctmSessionId: TL,
    createdAt: '2026-11-05T00:00:00.000Z',
  }).ticket_id;
  mutate('programMemberUpsert', {
    ctmSessionId: TL, programId, role: 'tl', ticketId, joinedAt: '2026-11-05T00:00:00.000Z',
  });
  mutate('programMemberUpsert', {
    ctmSessionId: EM, programId, role: 'em', ticketId: null, joinedAt: '2026-11-05T00:00:00.000Z',
  });
  const grants = grantsModule.createGrants({ store: mutate, db, now: () => Date.now() });
  return { db, store, mutate, grants, programId, ticketId };
}

/** One FRESH pending git_push grant, so every acceptance test is order-independent. */
async function seedGrant(w, sha) {
  const created = await w.grants.requestGrant({
    programId: w.programId,
    emSessionId: EM,
    granteeSessionId: TL,
    action: 'git_push',
    target: gitTarget(sha),
    quote: 'push memda-oss deadbeef',
    ttlMs: 3_600_000,
  });
  assert.equal(created.state, 'pending', `the seed grant is pending: ${JSON.stringify(created)}`);
  return created.id;
}

/** The grant row as the DB holds it -- the authoritative check (never the DOM alone). */
function grantRow(w, id) {
  const row = w.db.prepare('SELECT * FROM program_grants WHERE id = ?').get(String(id));
  assert.ok(row, `the grant row ${id} exists`);
  return {
    state: row.state,
    attestation: row.attestation_json ? JSON.parse(row.attestation_json) : null,
    requestedBy: row.requested_by,
  };
}

/** A raw API call, so the check is the ROUTE's answer rather than the page's rendering of it. */
function apiGet(url, cookie) {
  return new Promise((resolve, reject) => {
    const headers = { Accept: 'application/json' };
    if (cookie) headers.Cookie = `${OWNER_COOKIE}=${cookie}`;
    const req = http.request(url, { method: 'GET', headers }, (res) => {
      let body = '';
      res.on('data', (chunk) => { body += chunk; });
      res.on('end', () => {
        let parsed = null;
        try { parsed = body ? JSON.parse(body) : null; } catch { parsed = null; }
        resolve({ status: res.statusCode, body: parsed });
      });
    });
    req.on('error', reject);
    req.end();
  });
}

let world = null;
let host = null;
let outbox = null;
let ownerToken = '';

test.before(async () => {
  world = makeWorld();
  // The box's own identity: `ownerAuthOf` branch (e) admits only a row paired via THIS instance.
  desktopPairing.configure({ selfInstanceId: () => SELF });
  // The owner's desktop browser: a REAL `ctm_device_tokens` row of kind `desktop-browser`, paired via
  // this box. The raw token is what the page carries as the HttpOnly cookie.
  const issued = mobileAuthStore.createDesktopDeviceToken(world.db, {
    label: 'test browser', pairedViaInstanceId: SELF, userAgent: 'grant-card-browser-test',
  });
  ownerToken = issued.token;
  // The pending-grant summary the owner-ask GRANT producer reads (`lib/owner-asks.js#grantAsks`).
  const summary = {
    summary: (sessionId) => (String(sessionId) === EM ? world.grants.listPendingGrants({ emSessionId: EM }) : []),
  };
  outbox = require('../lib/owner-asks').createOwnerAskOutbox({
    selfInstanceId: () => MACHINE,
    selfName: () => MACHINE_NAME,
    sources: {
      grant: () => require('../lib/owner-asks').grantAsks({
        sessions: [{ id: EM, title: EM_TITLE }],
        pendingGrantSummary: summary,
        machine: MACHINE,
        machineName: MACHINE_NAME,
      }),
    },
    controlSockets: () => [],
    send: () => {},
    onChange: null,
  });
  require('../lib/owner-asks').setActiveOutbox(outbox);
  // The real program doors, on the real store (the same call tests/grant-card.01.test.js makes).
  programsApi.configure({ dbModule: makeDbModule(world), grants: world.grants });
  programsApi.register();
  host = await startStubHost({ outbox: outbox, db: world.db });
});

test.after(async () => {
  if (outbox) outbox.stop();
  try { require('../lib/owner-asks').setActiveOutbox(null); } catch { /* expected: the lane may be torn down twice */ }
  if (host) await host.close();
  if (world) world.db.close();
  desktopPairing._resetForTests();
  priming._resetForTests();
  require('../lib/api/owner-asks')._resetForTests();
});

// --- page helpers --------------------------------------------------------------------------------

function itemKey(grantId) {
  return `${MACHINE}/grant:${grantId}`;
}

async function launchBrowser(t, { viewport }) {
  const playwright = require('playwright');
  const browser = await playwright.chromium.launch({ headless: true });
  t.after(async () => { await browser.close().catch(() => { /* expected: a failed run may already be closed */ }); });
  const context = await browser.newContext({ viewport: viewport, deviceScaleFactor: 1 });
  t.after(async () => { await context.close().catch(() => { /* expected: same */ }); });
  return { browser, context };
}

async function openDesktopPage(t, { withOwnerCookie }) {
  const { context } = await launchBrowser(t, { viewport: { width: 900, height: 720 } });
  if (withOwnerCookie) {
    await context.addCookies([{
      name: OWNER_COOKIE, value: ownerToken, url: host.url, httpOnly: true, sameSite: 'Lax',
    }]);
  }
  const page = await context.newPage();
  const pageErrors = [];
  page.on('pageerror', (error) => pageErrors.push(String(error && error.message)));
  await page.goto(`${host.url}${DESKTOP_HARNESS_PATH}`, { waitUntil: 'load', timeout: HANG_GUARD_MS });
  return { page, pageErrors };
}

async function openPhonePage(t) {
  const { context } = await launchBrowser(t, { viewport: { width: 390, height: 844 } });
  const page = await context.newPage();
  const pageErrors = [];
  page.on('pageerror', (error) => pageErrors.push(String(error && error.message)));
  await page.goto(`${host.url}${PHONE_HARNESS_PATH}`, { waitUntil: 'load', timeout: HANG_GUARD_MS });
  return { page, pageErrors };
}

/** Refresh the page tick, and make sure the popover is OPEN (idempotent, never a blind toggle). */
async function refreshAndOpenPanel(page) {
  await page.evaluate(() => window.__harness.refresh());
  await waitFor(async () => (await page.evaluate(() => window.__harness.rowIds())).length > 0,
    { timeoutMs: HANG_GUARD_MS, intervalMs: 50, label: 'the owner-ask inbox lists the pending grant' });
  if (!(await page.evaluate(() => window.__harness.panelOpen()))) {
    await page.locator('[data-owner-ask-pill]').click();
  }
  await waitFor(async () => await page.evaluate(() => window.__harness.panelOpen()),
    { timeoutMs: HANG_GUARD_MS, intervalMs: 50, label: 'the owner-ask popover is open' });
}

/** The card for one grant, once the slot has drawn it. */
async function waitForCard(page, grantId) {
  const selector = `[data-grant-card][data-grant-id="${grantId}"]`;
  await waitFor(async () => (await page.evaluate(() => window.__harness.cardIds())).indexOf(grantId) !== -1,
    { timeoutMs: HANG_GUARD_MS, intervalMs: 50, label: `the grant card ${grantId} is drawn` });
  return selector;
}

function statusText(page, grantId) {
  return page.evaluate((id) => {
    var card = document.querySelector('[data-grant-card][data-grant-id="' + id + '"]');
    return card && card.querySelector('[data-grant-status]') ? card.querySelector('[data-grant-status]').textContent : null;
  }, grantId);
}

// =============================================================================================
// -- the desktop popover, with the owner cookie: Approve -> the row is ACTIVE
// =============================================================================================

test('the desktop popover shows the grant card with its target sha, and Approve makes the row active', async (t) => {
  const missing = chromiumMissingReason();
  if (missing) { t.skip(`playwright chromium unavailable — ${missing}`); return; }

  const grantId = await seedGrant(world, SHA_A);
  const { page, pageErrors } = await openDesktopPage(t, { withOwnerCookie: true });

  await refreshAndOpenPanel(page);
  assert.ok((await page.evaluate(() => window.__harness.rowIds())).indexOf(itemKey(grantId)) !== -1,
    'the pending grant is one row of the popover');

  const card = await waitForCard(page, grantId);
  const summary = await page.locator(`${card} [data-grant-summary]`).textContent();
  assert.ok(summary.indexOf(SHA_A.slice(0, 12)) !== -1, `the card names the target sha: ${summary}`);
  assert.ok(summary.indexOf(GIT_REMOTE) !== -1, `the card names the remote: ${summary}`);
  assert.ok(summary.indexOf(GIT_REF) !== -1, `the card names the ref: ${summary}`);
  // The credential really is the cookie: a fresh grant read with it answers 200.
  const withCookie = await apiGet(`${host.url}/api/programs/grants/pending?session=${encodeURIComponent(EM)}`, ownerToken);
  assert.equal(withCookie.status, 200, `the route admits the owner cookie: ${JSON.stringify(withCookie.body)}`);
  assert.ok(withCookie.body.grants.some((row) => row.id === grantId), 'the pending list names the grant');

  const approveResponse = page.waitForResponse(
    (response) => response.url().includes(`/api/programs/grants/${grantId}/approve`) && response.request().method() === 'POST',
    { timeout: HANG_GUARD_MS },
  );
  await page.locator(`${card} [data-grant-decision="approve"]`).click();
  const response = await approveResponse;
  assert.equal(response.status(), 200, 'the approve route answered 200');
  const decided = await response.json();
  assert.equal(decided.state, 'active', `the route reports the new state: ${JSON.stringify(decided)}`);

  // The DB is the authority the DOM cannot fake.
  const row = grantRow(world, grantId);
  assert.equal(row.state, 'active', `the grant row is active, not ${row.state}`);
  assert.ok(row.attestation, 'the row carries an attestation');
  assert.equal(row.attestation.kind, 'owner_click', `the attestation is an owner click: ${JSON.stringify(row.attestation)}`);
  // `ownerAuthOf` branch (e) reports `desktop:<row id>` — proof the click really came down the
  // desktop-LOCAL branch for THIS paired row, not the phone branch or the hub-forward branch.
  assert.ok(typeof row.attestation.client === 'string' && row.attestation.client.indexOf('desktop:') === 0,
    `the click came down the desktop-local branch: ${JSON.stringify(row.attestation.client)}`);
  assert.ok(row.attestation.at, 'the attestation carries a timestamp');
  // NOTE (reported, not asserted): the approve route calls
  // `attestOwnerClick({ id, ownerAuth: { client: auth.client } })` — lib/api/programs/parts/02-handle-post.js
  // — so the two other attestation fields (`session_id`, `row_ref`) are always null on
  // this path. The EM the grant belongs to is on the ROW itself, which is what is checked here.
  assert.equal(row.requestedBy, EM, 'the grant row names the EM that requested it');

  // ...and the route agrees through its own recent list, and no longer offers it as pending.
  const after = await apiGet(`${host.url}/api/programs/grants/pending?session=${encodeURIComponent(EM)}`, ownerToken);
  assert.equal(after.status, 200, 'the pending read still answers 200');
  assert.ok(!after.body.grants.some((g) => g.id === grantId), 'the decided grant left the pending list');
  assert.ok((after.body.recent || []).some((g) => g.id === grantId && g.state === 'active'),
    `the recent list shows it active: ${JSON.stringify(after.body.recent)}`);

  await waitFor(async () => {
    const text = await statusText(page, grantId);
    return typeof text === 'string' && text.indexOf('Approved') !== -1;
  }, { timeoutMs: HANG_GUARD_MS, intervalMs: 25, label: 'the card reports the approval' });

  assert.deepEqual(pageErrors, [], `no page error: ${pageErrors.join(' | ')}`);
});

// =============================================================================================
// -- a desktop browser WITHOUT the cookie: one refused line, Dismiss, and a reload keeps it hidden
// =============================================================================================

test('without the owner cookie the grant item shows the ONE neutral refused line (no link), and Dismiss sticks across a reload', async (t) => {
  const missing = chromiumMissingReason();
  if (missing) { t.skip(`playwright chromium unavailable — ${missing}`); return; }

  const grantId = await seedGrant(world, SHA_C);
  // The route really refuses this caller (the page is loopback but carries no owner credential).
  const refused = await apiGet(`${host.url}/api/programs/grants/pending?session=${encodeURIComponent(EM)}`, null);
  assert.equal(refused.status, 403, `loopback without the cookie is not owner auth: ${JSON.stringify(refused.body)}`);
  assert.equal(refused.body.code, 'owner_session_required', 'the refusal names the missing credential');

  const { page, pageErrors } = await openDesktopPage(t, { withOwnerCookie: false });
  await refreshAndOpenPanel(page);

  await waitFor(async () => (await page.evaluate(() => window.__harness.refusals())).some((line) => line.item === itemKey(grantId)),
    { timeoutMs: HANG_GUARD_MS, intervalMs: 50, label: 'the refused line is drawn for the grant item' });
  const line = (await page.evaluate(() => window.__harness.refusals())).find((entry) => entry.item === itemKey(grantId));
  assert.ok(line.text.indexOf(REFUSED_TEXT) !== -1, `the line carries the promised copy: ${line.text}`);
  assert.equal(line.href, null, 'the line carries no pairing link');
  assert.equal(line.dismiss, true, 'the line offers Dismiss');

  const item = page.locator(`[data-owner-ask-item="${itemKey(grantId)}"]`);
  await item.locator('[data-owner-ask-refused-dismiss]').click();
  await waitFor(async () => (await page.evaluate(() => window.__harness.refusals())).every((entry) => entry.item !== itemKey(grantId)),
    { timeoutMs: HANG_GUARD_MS, intervalMs: 25, label: 'Dismiss hides the refused line' });
  const stored = await page.evaluate(() => window.__harness.dismissedKeys());
  assert.ok(stored.some((key) => key.indexOf(grantId) !== -1), `the dismissal is remembered: ${JSON.stringify(stored)}`);

  // A RELOAD: fresh module state (the in-memory mirror is gone), the same page storage.
  await page.reload({ waitUntil: 'load', timeout: HANG_GUARD_MS });
  const afterReload = page.waitForResponse(
    (response) => response.url().includes('/api/programs/grants/pending') && response.status() === 403,
    { timeout: HANG_GUARD_MS },
  );
  await refreshAndOpenPanel(page);
  await afterReload; // the read really happened again and was really refused
  await waitFor(async () => (await page.evaluate(() => window.__harness.grantStates()))
    .filter((slot) => slot.grantId === grantId)
    .every((slot) => slot.html === '' && slot.hidden === true),
  { timeoutMs: HANG_GUARD_MS, intervalMs: 25, label: 'the refused line stays dismissed after the reload' });
  assert.equal((await page.evaluate(() => window.__harness.refusals())).some((entry) => entry.item === itemKey(grantId)), false,
    'no refused line is drawn for a dismissed grant after a reload');

  assert.deepEqual(pageErrors, [], `no page error: ${pageErrors.join(' | ')}`);
});

// =============================================================================================
// -- the phone at 390x844: expand the inbox and Approve -> the row is ACTIVE
// =============================================================================================

test('the phone home inbox at 390x844 approves the grant from its own card', async (t) => {
  const missing = chromiumMissingReason();
  if (missing) { t.skip(`playwright chromium unavailable — ${missing}`); return; }

  const grantId = await seedGrant(world, SHA_B);
  const { page, pageErrors } = await openPhonePage(t);

  await waitFor(async () => await page.evaluate(() => window.__phoneHarness.pillText() !== null),
    { timeoutMs: HANG_GUARD_MS, intervalMs: 50, label: 'the phone pill renders' });
  // The phone list is collapsed until the pill is tapped -- an expand, not a second fetch.
  await page.locator('[data-owner-ask-pill]').click();
  await waitFor(async () => await page.evaluate(() => window.__phoneHarness.expanded()),
    { timeoutMs: HANG_GUARD_MS, intervalMs: 50, label: 'the phone inbox expanded' });

  const card = await (async () => {
    await waitFor(async () => (await page.evaluate(() => window.__phoneHarness.cardIds())).indexOf(grantId) !== -1,
      { timeoutMs: HANG_GUARD_MS, intervalMs: 50, label: 'the phone draws the grant card' });
    return `[data-grant-card][data-grant-id="${grantId}"]`;
  })();
  const summary = await page.locator(`${card} [data-grant-summary]`).textContent();
  assert.ok(summary.indexOf(SHA_B.slice(0, 12)) !== -1, `the phone card names the target sha: ${summary}`);

  const approveResponse = page.waitForResponse(
    (response) => response.url().includes(`/api/programs/grants/${grantId}/approve`) && response.request().method() === 'POST',
    { timeout: HANG_GUARD_MS },
  );
  await page.locator(`${card} [data-grant-decision="approve"]`).click();
  const response = await approveResponse;
  assert.equal(response.status(), 200, 'the phone approve answered 200');
  assert.equal((await response.json()).state, 'active', 'the route reports active');

  const row = grantRow(world, grantId);
  assert.equal(row.state, 'active', `the phone approval made the row active, not ${row.state}`);
  assert.equal(row.attestation.kind, 'owner_click', 'the phone click is an owner_click attestation');
  assert.equal(row.attestation.client, 'device', 'the click came down the phone (device) branch');

  await waitFor(async () => (await statusText(page, grantId) || '').indexOf('Approved') !== -1,
    { timeoutMs: HANG_GUARD_MS, intervalMs: 25, label: 'the phone card reports the approval' });

  assert.deepEqual(pageErrors, [], `no page error: ${pageErrors.join(' | ')}`);
});

// =============================================================================================
// -- Deny from the popover: the row is DENIED and the item leaves on the next payload
// =============================================================================================

test('Deny from the popover denies the row, and the item leaves the popover on the next payload', async (t) => {
  const missing = chromiumMissingReason();
  if (missing) { t.skip(`playwright chromium unavailable — ${missing}`); return; }

  const grantId = await seedGrant(world, SHA_D);
  const { page, pageErrors } = await openDesktopPage(t, { withOwnerCookie: true });

  await refreshAndOpenPanel(page);
  const card = await waitForCard(page, grantId);

  const denyResponse = page.waitForResponse(
    (response) => response.url().includes(`/api/programs/grants/${grantId}/deny`) && response.request().method() === 'POST',
    { timeout: HANG_GUARD_MS },
  );
  await page.locator(`${card} [data-grant-decision="deny"]`).click();
  const response = await denyResponse;
  assert.equal(response.status(), 200, 'the deny route answered 200');
  assert.equal((await response.json()).state, 'denied', 'the route reports denied');

  const row = grantRow(world, grantId);
  assert.equal(row.state, 'denied', `the grant row is denied, not ${row.state}`);

  // The next payload no longer names it, so the item leaves the popover.
  await page.evaluate(() => window.__harness.refresh());
  await waitFor(async () => (await page.evaluate(() => window.__harness.rowIds())).indexOf(itemKey(grantId)) === -1,
    { timeoutMs: HANG_GUARD_MS, intervalMs: 50, label: 'the denied item left the popover' });
  assert.equal((await page.evaluate(() => window.__harness.cardIds())).indexOf(grantId), -1,
    'the denied grant card is gone too');

  assert.deepEqual(pageErrors, [], `no page error: ${pageErrors.join(' | ')}`);
});
