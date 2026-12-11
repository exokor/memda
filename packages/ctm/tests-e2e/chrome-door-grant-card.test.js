'use strict';

// The owner UX of the chrome door, driven in a
// REAL Chromium against the REAL client modules and the REAL hub-bridge routes.
//
// What is real here:
//   * the served client code is `public/js/machine-pool-hub-bridge.js`, `public/js/machine-pool-shared.js`
//     and their siblings, read off disk and served over http from the same `public/` tree the app
//     boots from — the card markup, its delegated binder and its request body are the shipping ones;
//   * the routes are `lib/api/hub-bridge.js` registered through `lib/api-router.js`, so the card's
//     POST lands on the real handler, which writes the real `lib/hub-bridge-access.js` grant store;
//   * the refusal is produced by the real `lib/chrome-door/executor.js` + `lib/chrome-door/policy.js`.
//
// What is stubbed, and why: the Chrome HOST. `chrome-devtools-mcp` (and the owner's Chrome) is
// replaced by a stub MCP client through the executor's own injected `mcp` seam, and this machine's
// enablement verdict is injected through the route module's `chromeStatus` seam. Nothing here
// starts a browser, opens a CDP socket or reads a Chrome profile — the tests are about the CARD and
// the ROW, not about Chrome.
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

const MACHINE = 'dev-chrome-host';
const SESSION = 'owner-session-1';
const PAGE_ID = 2;
const DRIFTED_ORIGIN = 'https://cms.example';
const DRIFTED_URL = `${DRIFTED_ORIGIN}/import`;
// The two widths the card's layout is asserted at — a narrow desktop panel and a phone.
const CARD_WIDE_PX = 760;
const CARD_NARROW_PX = 390;
// …and the full desktop panel the redesign is reviewed at.
const CARD_DESKTOP_PX = 1280;
// The title must fit a real sentence, not one character per line.
const TITLE_MIN_PX = 200;
const EDGE_EPSILON = 1;
// The gutter every control keeps inside the viewport at panel width.
const EDGE_GUTTER_PX = 8;
// The identity the card must be able to show (a real title, a real lead, a real box).
const FIXTURE_TITLE = 'Fix login test';
const FIXTURE_LEAD_TITLE = 'Chrome door fixture';
const FIXTURE_LEAD_SESSION = 'lead-session';
const FIXTURE_MACHINE_NAME = 'example-box';
// Where the card's renderings are written.
const SCREENSHOT_DIR = path.join(CTM_ROOT, '..', '.scratch', 'card-renders');

/**
 * The geometry contract of the browser grant card at one viewport width.
 *
 *   * the title spans a real line (wider than TITLE_MIN_PX), so it can never be one character wide;
 *   * every action button (Allow / Deny / Cancel) lies fully inside the CARD's box AND inside the
 *     viewport — the first cut pushed Allow/Deny past the card's right edge;
 *   * the card never overflows horizontally (`scrollWidth <= clientWidth`), which is what a flex row
 *     that refuses to wrap looks like.
 */
function assertLayoutSane(layout, label) {
  assert.ok(layout, `${label}: the card rendered`);
  assert.ok(layout.title, `${label}: the card carries a title line`);
  assert.ok(layout.title.width > TITLE_MIN_PX, `${label}: the title is ${layout.title.width}px wide (must exceed ${TITLE_MIN_PX}px)`);
  assert.ok(layout.buttons.length >= 2, `${label}: both actions rendered (${layout.buttons.length})`);
  for (const button of layout.buttons) {
    assert.ok(button.width > 0, `${label}: ${button.action} has a non-zero box`);
    assert.ok(
      button.left >= layout.card.left - EDGE_EPSILON && button.right <= layout.card.right + EDGE_EPSILON,
      `${label}: ${button.action} [${button.left.toFixed(1)}..${button.right.toFixed(1)}] is inside the card [${layout.card.left.toFixed(1)}..${layout.card.right.toFixed(1)}]`,
    );
    assert.ok(
      button.left >= -EDGE_EPSILON && button.right <= layout.viewport.width + EDGE_EPSILON,
      `${label}: ${button.action} [${button.left.toFixed(1)}..${button.right.toFixed(1)}] is inside the viewport (${layout.viewport.width})`,
    );
  }
  assert.ok(
    layout.scrollWidth <= layout.clientWidth,
    `${label}: the card overflows horizontally (scrollWidth ${layout.scrollWidth} > clientWidth ${layout.clientWidth})`,
  );
}

/**
 * EVERY control
 * the card shows — including the ones inside the "More options" disclosure — keeps a real gutter inside
 * the viewport. A control that reaches the edge is a control the thumb cannot reliably press.
 */
function assertControlsInside(layout, label) {
  assert.ok(layout && layout.controls, `${label}: the card reported its controls`);
  assert.ok(layout.controls.length >= 4, `${label}: the card rendered its controls (${layout.controls.length})`);
  for (const control of layout.controls) {
    assert.ok(control.width > 0, `${label}: "${control.label}" has a non-zero box`);
    assert.ok(
      control.left >= EDGE_GUTTER_PX - EDGE_EPSILON && control.right <= layout.viewport.width - EDGE_GUTTER_PX + EDGE_EPSILON,
      `${label}: "${control.label}" [${control.left.toFixed(1)}..${control.right.toFixed(1)}] does not keep the ${EDGE_GUTTER_PX}px gutter of the ${layout.viewport.width}px viewport`,
    );
    // …and the origin row's own "+ Add origin" — the control flush with the panel — keeps
    // that same gutter INSIDE the card, not merely inside the viewport.
    if (control.label === '+ Add origin') {
      assert.ok(
        control.right <= layout.card.right - EDGE_GUTTER_PX + EDGE_EPSILON,
        `${label}: "+ Add origin" [${control.left.toFixed(1)}..${control.right.toFixed(1)}] is flush with the card's right edge ${layout.card.right.toFixed(1)} (needs ${EDGE_GUTTER_PX}px)`,
      );
    }
  }
}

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

function makeStubMcp() {
  const state = { pages: [{ pageId: PAGE_ID, title: 'Cart', url: 'https://shop.example/cart' }], nextId: 3 };
  return {
    state,
    async listTools() {
      return [{ name: 'navigate_page', description: '', inputSchema: { type: 'object' } }];
    },
    async callToolRaw(_server, tool, args) {
      if (tool === 'list_pages') {
        const text = state.pages.map((page) => `${page.pageId}: ${page.title} (${page.url})`).join('\n');
        return { content: [{ type: 'text', text: `## Pages\n${text}` }] };
      }
      if (tool === 'new_page') {
        const id = state.nextId++;
        state.pages = state.pages.concat([{ pageId: id, title: 'New', url: String((args && args.url) || DRIFTED_URL), selected: true }]);
        const text = state.pages.map((page) => `${page.pageId}: ${page.title} (${page.url})${page.selected ? ' [selected]' : ''}`).join('\n');
        return { content: [{ type: 'text', text: `## Pages\n${text}` }] };
      }
      return { content: [{ type: 'text', text: 'ok' }] };
    },
  };
}

// --- the harness page (served, never written to disk) --------------------------------------------
// It loads the SHIPPING client modules over http and exposes only the two calls the assertions need:
// render one machine's Access block, and render the Chrome row. The delegated binder under test is
// the module's own (`machineAuditBind` → `machineBrowserBind`).

const HARNESS_PATH = '/__chrome-door-grant-card-harness.html';
const HARNESS_HTML = `<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8"><title>chrome-door grant card harness</title>
<link rel="stylesheet" href="/css/app.css"></head>
<body>
<div id="machines-panel"><div class="machines-page-body" data-harness-body></div></div>
<div id="chrome-host" data-chrome-row-host></div>
<script src="/js/machine-pool-hub-bridge.js"></script>
<script src="/js/machine-pool-shared.js"></script>
<script src="/js/machines-view-model.js"></script>
<script src="/js/machines-card-html.js"></script>
<script>
(function () {
  function request(p, init) {
    var options = { method: (init && init.method) || 'GET', headers: { 'Content-Type': 'application/json' } };
    if (init && init.body !== undefined) options.body = JSON.stringify(init.body);
    // The wire body of every grant POST, kept so the assertions read what the card REALLY sent
    // (a UI control that looks selected but posts something else is exactly the bug this catches).
    if (options.method === 'POST' && String(p).indexOf('/api/hub-bridge/grants') === 0 && init && init.body) {
      window.__posts = (window.__posts || []).concat([{ path: String(p), body: JSON.parse(JSON.stringify(init.body)) }]);
    }
    return fetch(p, options).then(function (res) {
      return res.text().then(function (text) {
        var data = null;
        try { data = text ? JSON.parse(text) : null; } catch (e) { data = null; }
        return { ok: res.ok, status: res.status, data: data };
      });
    });
  }
  function boxOf(node) {
    var r = node.getBoundingClientRect();
    return { left: r.left, right: r.right, top: r.top, bottom: r.bottom, width: r.width, height: r.height };
  }
  window.__harness = {
    request: request,
    bind: function () {
      machineAuditBind(document, {
        request: request,
        onCleared: function () { window.__cleared = (window.__cleared || 0) + 1; },
        onError: function (error) { window.__error = String((error && error.message) || error); },
      });
    },
    renderAccess: function (machineId, data) {
      document.querySelector('[data-harness-body]').innerHTML = machineAccessBlockHtml(machineId, data, { now: 1000000 });
    },
    /**
     * The machine card's own asks region — exactly what the Machines page mounts under the
     * card header, from the SHARED builder (machinesCardAsksRegionHtml), so the markup under test is
     * the shipping markup and not a harness copy of it.
     */
    renderAsks: function (machineId, rows) {
      document.querySelector('[data-harness-body]').innerHTML =
        MACHINES_CARD_HTML.machinesCardAsksRegionHtml(machineId, rows, {});
    },
    /**
     * The WHOLE machine card, in context — the real shell (machinesCardShellHtml),
     * the real view model (status line included) and the real asks region, exactly what the Machines
     * page mounts. The single-machine state keeps the card under test unambiguous.
     */
    renderCard: function (machineId, machine, rows) {
      var row = machine || {};
      var facts = machinesFleetFacts({ machines: [row], accessPending: rows, selfInstanceId: '' }, 1000000);
      document.querySelector('[data-harness-body]').innerHTML = MACHINES_CARD_HTML.machinesCardShellHtml({
        card: machinesVmRowCard(row, facts), machineId: machineId, health: String(row.health || 'reachable'),
        name: String(row.displayName || machineId), ariaLabel: 'Machine name',
        favorite: false, cpuSeries: [], memSeries: [], history: null, store: {},
      }, {
        details: MACHINES_CARD_HTML.machinesCardDetailsHtml(
          row, null, (row.stats && row.stats.sample) || null, MACHINES_CARD_HTML.machinesCardEls(false), 1000000),
      });
    },
    renderChrome: function (payload) {
      machineChromeRowPaint(document.body, payload, {});
    },
    /**
     * The geometry the layout assertions read. Nothing here re-implements layout — it
     * only reports what the browser computed for the card, its title and its two action buttons.
     */
    layout: function (selector) {
      var card = document.querySelector(selector);
      if (!card) return null;
      var title = card.querySelector('.hbb-browser-ask');
      var out = {
        viewport: { width: window.innerWidth, height: window.innerHeight },
        card: boxOf(card),
        scrollWidth: card.scrollWidth,
        clientWidth: card.clientWidth,
        title: title ? boxOf(title) : null,
        buttons: [],
        // EVERY control the card shows — the answers, the duration halves, Deny, the
        // disclosure and (once it is open) "+ Add origin". A control inside a closed <details> has a
        // zero box, so this list is exactly what the owner can reach at this width.
        controls: [],
      };
      var nodes = card.querySelectorAll('[data-hub-bridge="browser-allow"], [data-hub-bridge="deny"], [data-hub-bridge="browser-cancel"]');
      for (var i = 0; i < nodes.length; i += 1) {
        var b = boxOf(nodes[i]);
        b.action = nodes[i].getAttribute('data-hub-bridge');
        out.buttons.push(b);
      }
      var all = card.querySelectorAll('button, summary');
      for (var j = 0; j < all.length; j += 1) {
        var box = boxOf(all[j]);
        if (box.width <= 0) continue;
        box.label = String(all[j].textContent == null ? '' : all[j].textContent).trim().slice(0, 40);
        out.controls.push(box);
      }
      return out;
    },
  };
})();
</script>
</body></html>`;

// --- the PHONE harness ------------------------------------------------------------------------
// The same builders with the phone class/action maps, in its OWN document so `public/m/app.css` and
// `public/css/app.css` never fight over the same `:root` tokens. This is where the phone's own dressing
// — the action row that wraps, Deny as a bordered secondary, 44 px targets — is actually measured.

const PHONE_HARNESS_PATH = '/__chrome-door-grant-card-phone.html';
const PHONE_HARNESS_HTML = `<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>chrome-door grant card phone harness</title>
<link rel="stylesheet" href="/m/app.css"></head>
<body>
<div id="phone-machines-card"><div data-harness-body></div></div>
<script src="/js/machine-pool-hub-bridge.js"></script>
<script src="/js/machine-pool-shared.js"></script>
<script src="/js/machines-view-model.js"></script>
<script src="/js/machines-card-html.js"></script>
<script>
(function () {
  function boxOf(node) {
    var r = node.getBoundingClientRect();
    return { left: r.left, right: r.right, top: r.top, bottom: r.bottom, width: r.width, height: r.height };
  }
  window.__harness = {
    renderPhoneCard: function (machineId, machine, rows) {
      var row = machine || {};
      var facts = machinesFleetFacts({ machines: [row], accessPending: rows, selfInstanceId: '' }, 1000000);
      document.querySelector('[data-harness-body]').innerHTML = MACHINES_CARD_HTML.machinesCardShellHtml({
        card: machinesVmRowCard(row, facts), machineId: machineId, health: String(row.health || 'reachable'),
        name: String(row.displayName || machineId), ariaLabel: 'Machine name',
        favorite: false, cpuSeries: [], memSeries: [], history: null, store: {},
        classes: MACHINES_CARD_HTML.MACHINES_CARD_CLASSES_PHONE, acts: MACHINES_CARD_HTML.MACHINES_CARD_ACTS.phone,
      }, {
        details: MACHINES_CARD_HTML.machinesCardDetailsHtml(
          row, null, (row.stats && row.stats.sample) || null, MACHINES_CARD_HTML.machinesCardEls(false), 1000000),
      });
    },
    /** Open the card's ONE disclosure, so the controls inside it have a real box. */
    openMore: function () {
      var more = document.querySelector('[data-browser-ask] details.hbb-browser-more');
      if (more) more.open = true;
      return !!more;
    },
    layout: function (selector) {
      var card = document.querySelector(selector);
      if (!card) return null;
      var title = card.querySelector('.hbb-browser-ask');
      var out = {
        viewport: { width: window.innerWidth, height: window.innerHeight },
        card: boxOf(card), scrollWidth: card.scrollWidth, clientWidth: card.clientWidth,
        title: title ? boxOf(title) : null, buttons: [], controls: [],
      };
      var nodes = card.querySelectorAll('[data-hub-bridge="browser-allow"], [data-hub-bridge="deny"], [data-hub-bridge="browser-cancel"]');
      for (var i = 0; i < nodes.length; i += 1) {
        var b = boxOf(nodes[i]);
        b.action = nodes[i].getAttribute('data-hub-bridge');
        out.buttons.push(b);
      }
      var all = card.querySelectorAll('button, summary');
      for (var j = 0; j < all.length; j += 1) {
        var box = boxOf(all[j]);
        if (box.width <= 0) continue;
        box.label = String(all[j].textContent == null ? '' : all[j].textContent).trim().slice(0, 40);
        out.controls.push(box);
      }
      return out;
    },
    /** The action row's own WRAP: which line each answer landed on, and how tall it is. */
    wrap: function () {
      var actions = document.querySelector('[data-browser-ask] .hbb-browser-actions');
      if (!actions) return null;
      var lines = {};
      var items = [];
      var card = document.querySelector('[data-browser-ask]');
      for (var i = 0; i < actions.children.length; i += 1) {
        var node = actions.children[i];
        var r = boxOf(node);
        var key = String(Math.round(r.top));
        lines[key] = (lines[key] || 0) + 1;
        items.push({ label: String(node.textContent || '').trim().slice(0, 40), top: r.top, height: r.height, left: r.left, right: r.right });
      }
      return { lines: lines, items: items, card: boxOf(card) };
    },
  };
})();
</script>
</body></html>`;

// --- the stub host server ------------------------------------------------------------------------

const MIME = {
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.html': 'text/html; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
};

function readBody(req) {
  return new Promise((resolve) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', () => resolve(''));
  });
}

/**
 * A REAL http server with the real hub-bridge routes mounted, serving the real `public/` tree.
 * `status` is the injected verdict the chrome-status route reads.
 */
async function startStubHost({ status, isChromeHost = true } = {}) {
  const access = require('../lib/hub-bridge-access');
  const hubBridgeApi = require('../lib/api/hub-bridge');
  const { dispatchApi } = require('../lib/api-router');

  hubBridgeApi.configure({
    access,
    chromeStatus: () => Promise.resolve(status),
    isChromeHost: () => isChromeHost === true,
  });
  hubBridgeApi.register();

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    if (url.pathname === HARNESS_PATH) {
      res.writeHead(200, { 'Content-Type': MIME['.html'] });
      res.end(HARNESS_HTML);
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
    // The real public/ tree, byte for byte (client code ships from here).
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
  return { port, url: `http://127.0.0.1:${port}`, access, close: () => new Promise((resolve) => server.close(resolve)) };
}

/** The real executor over the stub MCP client (the injected seams), with the real grant store. */
function makeExecutor({ mcp, status = null } = {}) {
  const { createChromeExecutor } = require('../lib/chrome-door/executor');
  return createChromeExecutor({
    mcp: mcp || makeStubMcp(),
    access: require('../lib/hub-bridge-access'),
    dataDir: os.tmpdir(),
    isHost: () => true,
    status: status || undefined,
  });
}

test('a chrome_origin_required refusal shows a grant card, approving it lets the retried call pass, and the Chrome row reads the stub host', async (t) => {
  const missing = chromiumMissingReason();
  if (missing) { t.skip(`playwright chromium unavailable — ${missing}`); return; }

  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'grant-card-'));
  const access = require('../lib/hub-bridge-access');
  access.configure({ dataDir, now: () => Date.now(), broadcast: null });
  access._resetForTests();
  access.configure({ dataDir, now: () => Date.now(), broadcast: null });

  let host = null;
  let browser = null;
  t.after(async () => {
    if (browser) await browser.close().catch(() => { /* expected: a failed run may already be closed */ });
    if (host) await host.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  });

  // The stub verdict: remote debugging is OFF for this machine's Chrome profile.
  host = await startStubHost({
    status: { userEnabled: false, port: null, listening: false, userDataDir: '/tmp/chrome-profile' },
    isChromeHost: true,
  });

  // Step 1: a live browser grant, a page this session OWNS, and a page that then DRIFTED
  // cross-origin (a redirect) — the REAL executor refuses the call, which is what records the ask.
  await access.grantGrants({ machineId: MACHINE, callerSessionId: SESSION, tier: 'browser', ttlSec: 3600, mode: 'act', origins: ['https://shop.example'] });
  const mcp = makeStubMcp();
  const executor = makeExecutor({ mcp });
  const opened = await executor.call({ machineId: MACHINE, callerSessionId: SESSION, tool: 'new_page', args: { url: 'https://shop.example/cart' } });
  assert.equal(opened.ok, true, `the session opens a granted page: ${JSON.stringify(opened)}`);
  const ownedPageId = mcp.state.pages[mcp.state.pages.length - 1].pageId;
  mcp.state.pages[mcp.state.pages.length - 1].url = DRIFTED_URL; // the redirect
  const refused = await executor.call({
    machineId: MACHINE, callerSessionId: SESSION, tool: 'click', args: { pageId: ownedPageId },
  });
  assert.equal(refused.ok, false, 'the drifted origin is refused');
  assert.equal(refused.error.code, 'chrome_origin_required');
  assert.equal(refused.error.origin, DRIFTED_ORIGIN);

  const playwright = require('playwright');
  browser = await playwright.chromium.launch({ headless: true });
  const page = await browser.newPage({ viewport: { width: CARD_WIDE_PX, height: 900 } });
  const consoleErrors = [];
  page.on('pageerror', (error) => consoleErrors.push(String(error && error.message)));
  await page.goto(`${host.url}${HARNESS_PATH}`, { waitUntil: 'load', timeout: HANG_GUARD_MS });

  // The page reads the SAME pending list the Machines banner reads.
  const listed = await page.evaluate(() => window.__harness.request('/api/hub-bridge/grants').then((r) => ({ ok: r.ok, status: r.status, data: r.data, text: JSON.stringify(r.data) })));
  assert.equal(listed.ok, true, `the grants route answered: ${listed.text}`);
  const pending = ((listed.data && listed.data.pending) || []).filter((row) => row.kind === 'browser');
  assert.equal(pending.length, 1, `one browser ask is open: ${listed.text}`);
  assert.equal(pending[0].origin, DRIFTED_ORIGIN);
  assert.equal(pending[0].callerSessionId, SESSION);
  assert.equal(pending[0].agent, undefined, 'this box reports no agent on the ask — the identity line omits it');

  // The fixture carries the identity a REAL box ask carries — the session's title, the
  // lead that dispatched it, the machine it is on — so the card's two text lines are asserted on real
  // words, not on the short id alone. The row keeps the store's own id/origin/tier, so the Allow below
  // still resolves against the real ask.
  const askRow = Object.assign({}, pending[0], {
    sessionTitle: FIXTURE_TITLE, leadTitle: FIXTURE_LEAD_TITLE,
    leadSessionId: FIXTURE_LEAD_SESSION, machineName: FIXTURE_MACHINE_NAME,
  });
  const askRows = [askRow];
  // The machine the ask belongs to, as the Machines page holds it: healthy, so the card's ONE status
  // line is the ask's own line ("1 browser request waiting") and not "Not reachable".
  const machineRow = {
    instanceId: MACHINE, displayName: FIXTURE_MACHINE_NAME, health: 'reachable',
    stats: { sample: { load1: 1.24, cores: 8, diskFreeBytes: 412316860416 } }, os: 'linux', arch: 'arm64',
  };
  const renderCard = (rows) => page.evaluate(({ machineId, row, askRows: list }) => {
    window.__harness.renderCard(machineId, row, list);
  }, { machineId: MACHINE, row: machineRow, askRows: rows });

  // The ask renders INSIDE the machine card, in its own asks region
  // (`data-machine-asks-region`) under the card header and above Details — not inside the Access block,
  // which keeps trust, grants and the log.
  await page.evaluate(() => window.__harness.bind());
  await renderCard(askRows);

  const region = page.locator('[data-machine-asks-region="1"]');
  await region.waitFor({ state: 'visible', timeout: HANG_GUARD_MS });
  assert.equal(await region.getAttribute('data-machine-id'), MACHINE, 'the region names its machine');
  const card = region.locator('[data-browser-ask]');
  await card.waitFor({ state: 'visible', timeout: HANG_GUARD_MS });

  // The whole card is rendered, the asks lead it (above the Details disclosure), and the card's
  // ONE status line counts them.
  const shell = await page.evaluate(() => {
    const cardEl = document.querySelector('.machine-page-card');
    const asks = cardEl.querySelector('[data-machine-asks-region="1"]');
    const details = cardEl.querySelector('details[data-section="details"]');
    const status = cardEl.querySelector('.mpc-status');
    return {
      asksInCard: cardEl.contains(asks),
      asksBeforeDetails: !!(asks && details)
        && (asks.compareDocumentPosition(details) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0,
      status: status ? status.textContent.trim() : null,
    };
  });
  assert.equal(shell.asksInCard, true, 'the asks render inside the machine card');
  assert.equal(shell.asksBeforeDetails, true, 'the asks lead the card — above Details');
  assert.equal(shell.status, '1 browser request waiting', `the card status line counts the ask: ${shell.status}`);

  // The asks region must not be GLUED to the action row: a real gap under
  // "New session here / ☆ Favorite / ⋯", plus the region's own 3 px amber edge, inset and surface tint —
  // every number read from the rendering. The amber is compared against the card's OWN warning text
  // (`--yellow`), so the assertion proves the shared token rather than hard-coding a colour.
  const regionStyle = await page.evaluate(() => {
    const cardEl = document.querySelector('.machine-page-card');
    const actions = cardEl.querySelector('.mpc-actions');
    const asks = cardEl.querySelector('[data-machine-asks-region="1"]');
    const a = actions.getBoundingClientRect();
    const b = asks.getBoundingClientRect();
    const cs = getComputedStyle(asks);
    return {
      gap: b.top - a.bottom,
      borderLeft: cs.borderLeftWidth,
      borderColor: cs.borderLeftColor,
      paddingLeft: parseFloat(cs.paddingLeft),
      background: cs.backgroundColor,
      cardBackground: getComputedStyle(cardEl).backgroundColor,
      warningColor: getComputedStyle(cardEl.querySelector('[data-browser-developer-warning]')).color,
    };
  });
  assert.ok(regionStyle.gap >= 8, `the asks region is separated from the action row (gap ${regionStyle.gap.toFixed(1)}px)`);
  assert.equal(regionStyle.borderLeft, '3px', `the region carries its own 3 px left edge (${regionStyle.borderLeft})`);
  assert.equal(regionStyle.borderColor, regionStyle.warningColor,
    `…in the existing warning/amber token, not a new colour (${regionStyle.borderColor} vs warning ${regionStyle.warningColor})`);
  assert.ok(regionStyle.paddingLeft >= 8, `…with its own inset (${regionStyle.paddingLeft}px)`);
  assert.notEqual(regionStyle.background, regionStyle.cardBackground,
    `…and a surface tint of its own (${regionStyle.background} on the card's ${regionStyle.cardBackground})`);

  // The headline is the sentence — "<title> wants to <verb> <host>" — never an op name.
  const headline = (await card.locator('.hbb-browser-ask').innerText()).replace(/\s+/g, ' ').trim();
  assert.equal(headline, `${FIXTURE_TITLE} wants to click and type on cms.example`, headline);
  // The identity line — machine · worker of <lead> · <short id>.
  const who = (await card.locator('.hbb-browser-who').innerText()).replace(/\s+/g, ' ').trim();
  assert.equal(who, `${FIXTURE_MACHINE_NAME} · worker of ${FIXTURE_LEAD_TITLE} · owner-se`, who);
  // Exactly ONE primary action, and its label names the site.
  assert.equal(await card.locator('[data-hub-bridge="browser-allow"]').count(), 1, 'exactly one primary action');
  assert.equal(await card.locator('[data-hub-bridge="browser-allow"]').innerText(), 'Allow cms.example');
  assert.equal(await card.locator('[data-hub-bridge="deny"]').count(), 1, 'Deny sits beside it');

  // Deny must READ as a button — the same bordered secondary shape as the two
  // duration halves beside it, not bare text — and the answers must keep to ONE line.
  await page.setViewportSize({ width: CARD_DESKTOP_PX, height: 900 });
  const actionRow = await page.evaluate(() => {
    const row = document.querySelector('[data-browser-ask] .hbb-browser-actions');
    const deny = row.querySelector('[data-hub-bridge="deny"]');
    const ttl = row.querySelector('[data-browser-ttl]');
    const d = getComputedStyle(deny);
    const t = getComputedStyle(ttl);
    const children = Array.prototype.map.call(row.children, (node) => {
      const r = node.getBoundingClientRect();
      return { label: String(node.textContent || '').trim().slice(0, 30), top: r.top, bottom: r.bottom, height: r.height, centre: r.top + r.height / 2 };
    });
    return {
      deny: { borderStyle: d.borderTopStyle, borderWidth: parseFloat(d.borderTopWidth), background: d.backgroundColor, radius: d.borderTopLeftRadius },
      ttl: { borderStyle: t.borderTopStyle, borderWidth: parseFloat(t.borderTopWidth), radius: t.borderTopLeftRadius },
      children,
    };
  });
  assert.notEqual(actionRow.deny.borderStyle, 'none', `Deny draws a border (${actionRow.deny.borderStyle})`);
  assert.ok(actionRow.deny.borderWidth >= 1, `Deny's border is a real stroke (${actionRow.deny.borderWidth}px)`);
  assert.equal(actionRow.deny.borderStyle, actionRow.ttl.borderStyle, 'Deny uses the same border style as the duration halves');
  assert.equal(actionRow.deny.radius, actionRow.ttl.radius, `Deny shares the duration halves' corner radius (${actionRow.deny.radius})`);
  assert.ok(
    !/^(transparent|rgba\(0, 0, 0, 0\))$/.test(actionRow.deny.background),
    `Deny has a real background, not bare text (${actionRow.deny.background})`,
  );
  assert.equal(actionRow.children.length, 3, 'the row is Allow, the duration segment and Deny');
  const centres = actionRow.children.map((c) => c.centre);
  assert.ok(
    Math.max(...centres) - Math.min(...centres) <= 1,
    `desktop keeps ONE row at ${CARD_DESKTOP_PX} px: ${JSON.stringify(actionRow.children.map((c) => ({ label: c.label, centre: Math.round(c.centre) })))}`,
  );
  await page.setViewportSize({ width: CARD_WIDE_PX, height: 900 });
  // The duration is a 2-way segment, "1 hour" selected by default.
  assert.deepEqual(await card.locator('[data-browser-ttl]').allInnerTexts(), ['1 hour', '8 hours'], 'the two duration choices');
  assert.equal(await card.locator('[data-browser-ttl]').first().getAttribute('aria-checked'), 'true', '"1 hour" is selected');
  assert.equal(await card.locator('[data-browser-ttl]').nth(1).getAttribute('aria-checked'), 'false', '"8 hours" is not');
  // The selected
  // half must be visibly selected though both halves may otherwise render identically. Read back from getComputedStyle —
  // never from the stylesheet text — and re-read after the click below, where the tint must MOVE to the half the owner picked.
  const ttlStyle = (index) => page.evaluate((i) => {
    const el = document.querySelectorAll('[data-browser-ask] [data-browser-ttl]')[i];
    const cs = getComputedStyle(el);
    return { checked: el.getAttribute('aria-checked'), background: cs.backgroundColor, color: cs.color };
  }, index);
  const checkedStyle = await ttlStyle(0);
  const uncheckedStyle = await ttlStyle(1);
  assert.equal(checkedStyle.checked, 'true', '"1 hour" is the checked half here');
  assert.notEqual(
    checkedStyle.background, uncheckedStyle.background,
    `the checked half must not render like the unchecked one: ${JSON.stringify({ checkedStyle, uncheckedStyle })}`,
  );
  assert.notEqual(
    checkedStyle.color, uncheckedStyle.color,
    `the checked half carries the stronger text colour: ${JSON.stringify({ checkedStyle, uncheckedStyle })}`,
  );

  // …and both guards BITE. Restore the pre-fix declarations (identical halves, a glued
  // region) for the length of one measurement, assert the two contracts really break, then drop the
  // override so the rest of the run sees the shipping stylesheet again.
  const regionGapNow = () => page.evaluate(() => {
    const cardEl = document.querySelector('.machine-page-card');
    return cardEl.querySelector('[data-machine-asks-region="1"]').getBoundingClientRect().top
      - cardEl.querySelector('.mpc-actions').getBoundingClientRect().bottom;
  });
  const preFixTag = await page.addStyleTag({
    content: [
      '.hbb-browser-card .hbb-browser-actions .hbb-seg .hbb-btn { background: var(--bg-lighter) !important; color: var(--fg) !important; }',
      '.mpc-asks { margin-top: 0 !important; border-left: 0 !important; padding-left: 0 !important; background: transparent !important; }',
    ].join('\n'),
  });
  const preFixHalves = [await ttlStyle(0), await ttlStyle(1)];
  assert.equal(preFixHalves[0].background, preFixHalves[1].background,
    `pre-fix, the two duration halves render identically (${JSON.stringify(preFixHalves.map((h) => h.background))})`);
  const preFixGap = await regionGapNow();
  assert.ok(preFixGap < 8, `pre-fix, the region is glued to the action row (gap ${preFixGap.toFixed(1)}px)`);
  await preFixTag.evaluate((node) => node.remove());
  assert.equal((await ttlStyle(0)).background, checkedStyle.background, 'the shipping tint is back after the probe');
  assert.ok((await regionGapNow()) >= 8, 'the shipping region gap is back after the probe');
  // The mode default comes from the ASK's own tier (act → "Read, click and type"), inside More options.
  assert.equal(await card.locator('[data-browser-mode]').inputValue(), 'act', 'mode defaults from the ask’s tier');
  assert.equal(await card.locator('[data-browser-developer]').isChecked(), false, 'developer is OFF by default');

  // The developer warning is hidden until its own checkbox is ticked, and hides again
  // when it is unticked. The warning lives inside More options, so the disclosure is opened first.
  const warning = card.locator('[data-browser-developer-warning]');
  assert.equal(await warning.isVisible(), false, 'the warning starts hidden');
  await card.locator('details.hbb-browser-more > summary').click();
  assert.equal(await warning.isVisible(), false, 'opening More options alone does not reveal it');
  await card.locator('[data-browser-developer]').check();
  await warning.waitFor({ state: 'visible', timeout: HANG_GUARD_MS });
  assert.match(await warning.innerText(), /run scripts/, 'the warning is the developer-mode sentence');
  await card.locator('[data-browser-developer]').uncheck();
  await waitFor(async () => !(await warning.isVisible()), {
    timeoutMs: HANG_GUARD_MS, intervalMs: 25, label: 'the warning hides again when developer is unticked',
  });
  await card.locator('details.hbb-browser-more > summary').click(); // closed again

  // The fallback: the SAME card with a row that has no title and no lead — the headline drops to
  // "session <short id>" and drops "worker of" rather than printing it empty.
  await renderCard([Object.assign({}, askRow, { sessionTitle: '', leadTitle: '', leadSessionId: '' })]);
  const fallbackHeadline = (await page.locator('[data-machine-asks-region] .hbb-browser-ask').innerText()).replace(/\s+/g, ' ').trim();
  assert.equal(fallbackHeadline, 'session owner-se wants to click and type on cms.example', fallbackHeadline);
  const fallbackWho = (await page.locator('[data-machine-asks-region] .hbb-browser-who').innerText()).replace(/\s+/g, ' ').trim();
  assert.equal(fallbackWho, `${FIXTURE_MACHINE_NAME} · owner-se`, fallbackWho);
  await renderCard(askRows);

  // The card in CONTEXT — the whole machine card (header, its status
  // line, the asks region and Details below it) at three widths, with every control inside the panel's
  // gutter. Each file is a real rendering of the shipping public/ tree; nothing is composited.
  fs.mkdirSync(SCREENSHOT_DIR, { recursive: true });
  for (const shot of [
    { width: CARD_DESKTOP_PX, name: 'ctx-1280' },
    { width: CARD_WIDE_PX, name: 'ctx-760' },
    { width: CARD_NARROW_PX, name: 'ctx-390' },
  ]) {
    await page.setViewportSize({ width: shot.width, height: 900 });
    const layout = await page.evaluate(() => window.__harness.layout('[data-browser-ask]'));
    assertLayoutSane(layout, `the browser ask card at ${shot.width} px`);
    assertControlsInside(layout, `the browser ask card at ${shot.width} px`);
    await page.screenshot({ path: path.join(SCREENSHOT_DIR, shot.name + '.png') });
  }

  // …and with More options OPEN at phone width, where the "+ Add origin" row is the control that
  // overran the panel: the disclosure's own controls are measured at the width that showed the fault.
  await page.setViewportSize({ width: CARD_NARROW_PX, height: 900 });
  await card.locator('details.hbb-browser-more > summary').click();
  const openLayout = await page.evaluate(() => window.__harness.layout('[data-browser-ask]'));
  assertControlsInside(openLayout, `the browser ask card at ${CARD_NARROW_PX} px with More options open`);
  assert.ok(openLayout.controls.some((c) => c.label === '+ Add origin'),
    `the origin row's own button is one of the measured controls: ${JSON.stringify(openLayout.controls.map((c) => c.label))}`);
  await card.locator('details.hbb-browser-more > summary').click(); // closed again

  // The second desktop shot: More options expanded and developer mode ticked, so the amber warning is
  // visible in the evidence.
  await page.setViewportSize({ width: CARD_DESKTOP_PX, height: 900 });
  await card.locator('details.hbb-browser-more > summary').click();
  await card.locator('[data-browser-developer]').check();
  await warning.waitFor({ state: 'visible', timeout: HANG_GUARD_MS });
  await page.screenshot({ path: path.join(SCREENSHOT_DIR, 'ctx-1280-more.png') });
  // Back to the default the next assertions read: warning hidden, disclosure closed, box unticked.
  await card.locator('[data-browser-developer]').uncheck();
  await waitFor(async () => !(await warning.isVisible()), {
    timeoutMs: HANG_GUARD_MS, intervalMs: 25, label: 'the warning hides again after the evidence shot',
  });
  await card.locator('details.hbb-browser-more > summary').click();
  assert.equal(await card.locator('[data-browser-developer]').isChecked(), false, 'the card is back to its default');

  // The SAME card with the phone's own class/action maps and the phone's
  // own stylesheet (`public/m/app.css`), in its own document so the two stylesheets never fight over
  // `:root`. This is where the phone contract is measured: the action row wraps cleanly — Allow on line 1
  // on its own, the duration segment and Deny on line 2 — every target is ≥44 px tall, and the origin
  // field shrinks so "+ Add origin" keeps the card's 8 px gutter.
  const phone = await browser.newPage({ viewport: { width: CARD_NARROW_PX, height: 844 } });
  const phoneErrors = [];
  phone.on('pageerror', (error) => phoneErrors.push(String(error && error.message)));
  await phone.goto(`${host.url}${PHONE_HARNESS_PATH}`, { waitUntil: 'load', timeout: HANG_GUARD_MS });
  await phone.evaluate(({ machineId, row, askRows: list }) => window.__harness.renderPhoneCard(machineId, row, list),
    { machineId: MACHINE, row: machineRow, askRows });

  const wrap = await phone.evaluate(() => window.__harness.wrap());
  assert.ok(wrap, 'the phone card rendered its action row');
  const wrapLines = Object.keys(wrap.lines).map(Number).sort((a, b) => a - b);
  assert.equal(wrapLines.length, 2, `the phone row wraps to exactly two lines: ${JSON.stringify(wrap.lines)}`);
  assert.equal(wrap.lines[String(wrapLines[0])], 1, `Allow takes the first line on its own: ${JSON.stringify(wrap.lines)}`);
  assert.equal(wrap.lines[String(wrapLines[1])], 2, `the segment and Deny share the second line: ${JSON.stringify(wrap.lines)}`);
  const firstLine = wrap.items.filter((i) => Math.round(i.top) === wrapLines[0]);
  const secondLine = wrap.items.filter((i) => Math.round(i.top) === wrapLines[1]);
  assert.match(firstLine[0].label, /^Allow /, `line 1 is the primary action: ${JSON.stringify(firstLine.map((i) => i.label))}`);
  assert.ok(secondLine.some((i) => /1 hour/.test(i.label) && /8 hours/.test(i.label)),
    `line 2 keeps the duration segment whole: ${JSON.stringify(secondLine.map((i) => i.label))}`);
  assert.ok(secondLine.some((i) => i.label === 'Deny'), `line 2 carries Deny: ${JSON.stringify(secondLine.map((i) => i.label))}`);
  for (const item of wrap.items) {
    assert.ok(item.height >= 44, `"${item.label}" is a 44 px phone target (${item.height}px)`);
  }
  const phoneLayout = await phone.evaluate(() => window.__harness.layout('[data-browser-ask]'));
  assertLayoutSane(phoneLayout, `the phone browser ask card at ${CARD_NARROW_PX} px`);
  assertControlsInside(phoneLayout, `the phone browser ask card at ${CARD_NARROW_PX} px`);
  // …and with the disclosure open, which is where the origin row — the control the review saw against the
  // panel edge — is actually laid out.
  assert.equal(await phone.evaluate(() => window.__harness.openMore()), true, 'the phone card has its More options disclosure');
  const phoneOpen = await phone.evaluate(() => window.__harness.layout('[data-browser-ask]'));
  assertControlsInside(phoneOpen, `the phone browser ask card at ${CARD_NARROW_PX} px with More options open`);
  assert.ok(phoneOpen.controls.some((c) => c.label === '+ Add origin'),
    `the phone origin row's button is one of the measured controls: ${JSON.stringify(phoneOpen.controls.map((c) => c.label))}`);
  // The SAME visible-selection contract, read from the phone stylesheet's own
  // rendering — the checked half must not look like the unchecked one.
  const phoneTtl = await phone.evaluate(() => Array.prototype.map.call(
    document.querySelectorAll('[data-browser-ask] [data-browser-ttl]'),
    (el) => ({ checked: el.getAttribute('aria-checked'), background: getComputedStyle(el).backgroundColor }),
  ));
  assert.equal(phoneTtl.length, 2, 'the phone card carries the two duration halves');
  assert.equal(phoneTtl[0].checked, 'true', '"1 hour" is the phone default');
  assert.notEqual(phoneTtl[0].background, phoneTtl[1].background,
    `the phone's checked half must not render like the unchecked one: ${JSON.stringify(phoneTtl)}`);
  // The region is separated from the phone action row and carries its own edge.
  const phoneRegion = await phone.evaluate(() => {
    const actions = document.querySelector('.mp-actions');
    const asks = document.querySelector('[data-machine-asks-region="1"]');
    const a = actions.getBoundingClientRect();
    const b = asks.getBoundingClientRect();
    const cs = getComputedStyle(asks);
    return {
      gap: b.top - a.bottom, borderLeft: cs.borderLeftWidth,
      paddingLeft: parseFloat(cs.paddingLeft), background: cs.backgroundColor,
      cardBackground: getComputedStyle(document.querySelector('.mp-card')).backgroundColor,
    };
  });
  assert.ok(phoneRegion.gap >= 8, `the phone asks region is separated from the action row (gap ${phoneRegion.gap.toFixed(1)}px)`);
  assert.equal(phoneRegion.borderLeft, '3px', `the phone region carries its own 3 px left edge (${phoneRegion.borderLeft})`);
  assert.ok(phoneRegion.paddingLeft >= 8, `…with its own inset (${phoneRegion.paddingLeft}px)`);
  assert.notEqual(phoneRegion.background, phoneRegion.cardBackground,
    `…and a surface tint of its own (${phoneRegion.background} on the card's ${phoneRegion.cardBackground})`);
  // …and the wrap assertion BITES: without the full-width primary the three answers stop splitting the
  // way the phone contract requires, so the check above cannot pass on an unstyled row.
  await phone.addStyleTag({ content: '.hbb-browser-card .hbb-browser-actions .hbb-btn.hbb-primary { flex: 0 0 auto !important; }' });
  const collapsed = await phone.evaluate(() => window.__harness.wrap());
  assert.notDeepEqual(collapsed.lines, wrap.lines,
    `the phone wrap must be the rule's doing, not an accident of width: ${JSON.stringify(collapsed.lines)}`);
  assert.deepEqual(phoneErrors, [], `no page error on the phone harness: ${phoneErrors.join(' | ')}`);
  await phone.close();

  // Back to the STORE's own row for every write below: the identity fixture above is display-only —
  // its lead is a session this box has never seen, and the card grants AT the lead, so a POST
  // from it would be the server's `grant_session_unknown`. The row the executor recorded resolves.
  await renderCard(pending);

  // The DEFAULT segment is what gets posted — 1 hour = 3600 s, with the ask's own origin.
  await page.setViewportSize({ width: CARD_WIDE_PX, height: 900 });
  await card.locator('[data-hub-bridge="browser-allow"]').click();
  await waitFor(async () => (await page.evaluate(() => (window.__posts || []).length)) === 1, {
    timeoutMs: HANG_GUARD_MS, intervalMs: 25, label: 'the card posted the grant once',
  });
  let posts = await page.evaluate(() => window.__posts);
  assert.equal(posts[0].body.ttlSec, 3600, `the default duration is posted: ${JSON.stringify(posts[0].body)}`);
  assert.deepEqual(posts[0].body.origins, [DRIFTED_ORIGIN], 'the asked origin is posted');
  assert.equal(posts[0].body.developer, false, 'the card never grants developer unless it was ticked');
  await waitFor(async () => {
    const open = access.browserGrantFor(MACHINE, SESSION);
    return !!(open && open.origins.includes(DRIFTED_ORIGIN));
  }, { timeoutMs: HANG_GUARD_MS, intervalMs: 50, label: 'the card’s approval reached the grant store' });
  // A refused POST surfaces through the binder's own error path, not silently.
  assert.equal(await page.evaluate(() => window.__error || null), null, 'the card’s request did not fault');

  // "8 hours" is posted as 28800 — the segment the owner selected, not the default.
  await renderCard(pending);
  const seg = page.locator('[data-machine-asks-region] [data-browser-ttl]');
  await seg.nth(1).click();
  assert.equal(await seg.nth(1).getAttribute('aria-checked'), 'true', 'the clicked segment is the selected one');
  assert.equal(await seg.first().getAttribute('aria-checked'), 'false', 'exactly one segment is selected');
  // The selected LOOK follows the click — the tint that was on "1 hour"
  // is now on "8 hours", and "1 hour" is back to the unchecked fill.
  const movedStyle = await ttlStyle(1);
  const leftStyle = await ttlStyle(0);
  assert.equal(movedStyle.checked, 'true', '"8 hours" is the checked half after the click');
  assert.notEqual(movedStyle.background, leftStyle.background,
    `the checked half is still the visibly different one: ${JSON.stringify({ movedStyle, leftStyle })}`);
  assert.equal(movedStyle.background, checkedStyle.background,
    `the selection tint moved to the clicked half: ${movedStyle.background} vs ${checkedStyle.background}`);
  assert.equal(leftStyle.background, uncheckedStyle.background,
    `…and left the half that was selected: ${leftStyle.background} vs ${uncheckedStyle.background}`);
  await page.locator('[data-hub-bridge="browser-allow"]').first().click();
  await waitFor(async () => (await page.evaluate(() => (window.__posts || []).length)) === 2, {
    timeoutMs: HANG_GUARD_MS, intervalMs: 25, label: 'the card posted the 8-hour grant',
  });
  posts = await page.evaluate(() => window.__posts);
  assert.equal(posts[1].body.ttlSec, 28800, `the selected duration is posted: ${JSON.stringify(posts[1].body)}`);

  const grant = access.browserGrantFor(MACHINE, SESSION);
  assert.ok(grant.origins.includes(DRIFTED_ORIGIN), `the granted origins: ${JSON.stringify(grant.origins)}`);
  assert.equal(grant.mode, 'act');
  assert.equal(grant.developer, false, 'the card never grants developer unless it was ticked');

  // Step 2: the RETRIED call passes.
  const retried = await executor.call({ machineId: MACHINE, callerSessionId: SESSION, tool: 'click', args: { pageId: ownedPageId } });
  assert.equal(retried.ok, true, `the retried call passes: ${JSON.stringify(retried)}`);
  assert.deepEqual(access.listPending({ machineId: MACHINE }), [], 'approving cleared the pending row');

  // The Chrome row, from the stub host's own verdict.
  await page.evaluate(() => window.__harness.renderChrome({ chromeHost: true, status: { userEnabled: false, port: null, listening: false, userDataDir: '/tmp/chrome-profile' } }));
  const rowText = await page.locator('#chrome-host [data-chrome-row]').innerText();
  assert.match(rowText, /Remote debugging off — open chrome:\/\/inspect\/#remote-debugging and turn it on/, rowText);

  // …and the other two states the same builder renders.
  const onText = await page.evaluate(() => {
    window.__harness.renderChrome({ chromeHost: true, status: { userEnabled: true, port: 9222, listening: true } });
    return document.querySelector('#chrome-host [data-chrome-row]').innerText;
  });
  assert.equal(onText, 'Remote debugging on — port 9222');
  const offText = await page.evaluate(() => {
    window.__harness.renderChrome({ chromeHost: true, status: { userEnabled: true, port: 9222, listening: false } });
    return document.querySelector('#chrome-host [data-chrome-row]').innerText;
  });
  assert.equal(offText, 'Chrome not running');

  // The manual card. "Give a session browser access…" is a text-style link, its
  // Session control is a <select> fed by the REAL `/api/hub-bridge/machine-sessions` route (never a
  // typed id), and both failure modes — an unknown session (server 400) and a bad origin (refused on
  // the card) — are shown inline with nothing stored.
  await page.setViewportSize({ width: CARD_NARROW_PX, height: 900 });
  await page.evaluate((machineId) => {
    window.__harness.renderAccess(machineId, { trust: { default: 'ask', machines: {} }, grants: [], pending: [], now: 1000000 });
    document.querySelector('[data-hub-bridge="browser-add"]').click();
  }, MACHINE);
  const newCard = page.locator('[data-browser-new]');
  await newCard.waitFor({ state: 'visible', timeout: HANG_GUARD_MS });
  const sessionField = newCard.locator('[data-browser-session]');
  assert.equal(await sessionField.evaluate((el) => el.tagName), 'SELECT', 'the session control is a <select>');
  // The picker is filled from the real route: "Loading sessions…" is replaced by the machine's own
  // sessions, or by the honest empty state when it has none.
  await waitFor(async () => !(await sessionField.locator('option').allInnerTexts()).includes('Loading sessions…'), {
    timeoutMs: HANG_GUARD_MS, intervalMs: 25, label: 'the session picker finished loading',
  });
  const sessionOptions = await sessionField.locator('option').allInnerTexts();
  assert.ok(sessionOptions.length >= 1, `the picker offers a state: ${JSON.stringify(sessionOptions)}`);
  const newLayout = await page.evaluate(() => window.__harness.layout('[data-browser-new]'));
  assertLayoutSane(newLayout, `the "Give a session browser access" card at ${CARD_NARROW_PX} px`);
  // The manual card is where the origin row is ALWAYS open — its own "+ Add origin"
  // button keeps the same gutter as every other control at phone width.
  assertControlsInside(newLayout, `the "Give a session browser access" card at ${CARD_NARROW_PX} px`);
  assert.ok(newLayout.controls.some((c) => c.label === '+ Add origin'),
    `the manual card renders its origin button: ${JSON.stringify(newLayout.controls.map((c) => c.label))}`);

  // Case: an UNKNOWN session. The option is injected (the picker itself only offers real sessions), the
  // POST lands on the real handler, and the server's own 400 message is shown inline with nothing stored.
  const grantsBefore = access.listGrants().length;
  const postsBefore = await page.evaluate(() => (window.__posts || []).length);
  await page.evaluate(() => {
    const select = document.querySelector('[data-browser-new] [data-browser-session]');
    const option = document.createElement('option');
    option.value = 'ghost-session-9';
    option.textContent = 'ghost-session-9';
    select.appendChild(option);
    select.value = 'ghost-session-9';
  });
  await newCard.locator('[data-browser-origin]').first().fill(DRIFTED_ORIGIN);
  await newCard.locator('[data-hub-bridge="browser-allow"]').click();
  const inlineError = newCard.locator('[data-browser-error]');
  await waitFor(async () => await inlineError.isVisible(), {
    timeoutMs: HANG_GUARD_MS, intervalMs: 25, label: 'the server’s refusal is shown inline on the card',
  });
  assert.match(await inlineError.innerText(), /names no session of machine/, await inlineError.innerText());
  assert.equal(await page.evaluate(() => (window.__posts || []).length), postsBefore + 1, 'the card did POST the unknown session');
  assert.equal(access.listGrants().length, grantsBefore, 'the refusal stored nothing');

  // Case: a bad origin — a path or query is not an origin. Allow is blocked on the card, so the POST
  // never leaves: no round trip, no stored row, and the reason is inline.
  await page.evaluate(() => { window.__error = null; });
  await newCard.locator('[data-browser-origin]').first().fill(`${DRIFTED_ORIGIN}/import?x=1`);
  await newCard.locator('[data-hub-bridge="browser-allow"]').click();
  await waitFor(async () => /no path or query/.test(await inlineError.innerText()), {
    timeoutMs: HANG_GUARD_MS, intervalMs: 25, label: 'the bad origin is refused on the card',
  });
  assert.equal(await page.evaluate(() => (window.__posts || []).length), postsBefore + 1, 'the bad origin never reached the server');
  assert.equal(access.listGrants().length, grantsBefore, 'the bad origin stored nothing');

  // The guard BITES. Re-create the pre-fix layout — the read/exec ask's ONE flex row, the title
  // shrinking to min-content, `overflow-wrap: anywhere` — and assert the same helper rejects it. This
  // is the failure the review found: without this control the assertions above could pass vacuously.
  await page.addStyleTag({
    content: [
      '.hbb-browser-card { display: flex; flex-direction: row; align-items: center; gap: 8px; }',
      '.hbb-browser-card > .hbb-browser-ask { display: inline; width: auto; flex: 0 1 auto; overflow-wrap: anywhere; }',
      '.hbb-browser-card > .hbb-browser-actions { flex: 0 1 auto; }',
    ].join('\n'),
  });
  const preFix = await page.evaluate(() => window.__harness.layout('[data-browser-new]'));
  assert.throws(
    () => assertLayoutSane(preFix, 'the pre-fix layout'),
    /the pre-fix layout: the title is|the pre-fix layout: the card overflows|the pre-fix layout: browser-(allow|deny) /,
    `the layout guard must reject the pre-fix row layout (title ${preFix.title.width}px, scrollWidth ${preFix.scrollWidth}/${preFix.clientWidth})`,
  );

  assert.deepEqual(consoleErrors, [], `no page error: ${consoleErrors.join(' | ')}`);
});
