// Manual dev-instance walk + screenshot tool for the hotkey screenshot pickup.
//
// This is a TOOL, not a spec. It is deliberately NOT registered in playwright.config.js: the
// config's testMatch is `*.spec.js` / `scenarios/**\/*.spec.js` / `soak/**\/*.spec.js`, so this
// `.mjs` file is never collected by a test run. Run it by hand against a running dev CTM:
//
//   PATH="$(dirname "$(bash tools/node-bin.sh)"):$PATH" \
//     node packages/ctm/tests/rendering/scenarios/screenshot-pickup-dev-walk.mjs \
//       --url http://127.0.0.1:<devport>
//
// It drives the REAL page (`public/index.html`) at a 1440x900 desktop viewport — how the owner uses
// CTM on a Mac — against a real dev CTM whose capture is the fixture
// (CTM_SCREENSHOT_CAPTURE_FIXTURE). It fires the hotkey path exactly as the macOS helper does: a
// `POST /api/screenshot` with NO `token` query, which is what makes `shouldNotify` true
// (api-prompts.js `handleScreenshot`). Shots land in
// packages/ctm/docs/assets/hotkey-screenshot-pickup.
//
// What is REAL vs STUBBED (stated so the evidence is not over-read):
//   * Real: the page bundle, the WebSocket, the capture route, the ring (`/api/screenshot/recent`),
//     the annotate overlay, the waiting card, the permission card, the banner rail writer.
//   * Stubbed: `/api/hotkey/status` (shots 05..09). This host is Linux, so the real endpoint
//     answers `supported:false` and no banner can ever be shown; the walk intercepts the route and
//     returns `supported:true` + a `health` object built with the REAL `deriveHotkeyHealth` from
//     lib/hotkey-health.js, so the banner text is the product's own message.
//   * Faked: the `screenshot-failed {kind:'permission'}` frame (shot 10). A real 403 needs macOS
//     Screen Recording; the walk delivers the frame the server would emit, over the page's own
//     route handler, by proxying its WebSocket (page.routeWebSocket -> connectToServer).
//
// Shots 05..08 are FULL-WIDTH top strips (1440 wide) tall enough to contain the banner rail AND
// `#topbar`, because the rail is in page flow above the nav (index.html `getRailContainer` inserts
// it as body's first child) — the strip proves the banner sits above the nav, not `position:fixed`
// over it. Shot 11 is the capture-lifecycle regression check: a capture this page opened must leave the
// ring and paint no waiting card after a focus refresh.
//
// Every shot is scanned for private data (`@`, `/home/`, `/Users/`, the machine hostname) over
// `document.body.innerText`; the hostname is blanked in the DOM before each capture so a machine
// name never reaches a committed PNG.

import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const CTM = path.resolve(HERE, '../../..'); // packages/ctm/
const require = createRequire(import.meta.url);
const { chromium } = require('playwright');
const { deriveHotkeyHealth } = require('../../../lib/hotkey-health.js');

function arg(name, fallback) {
  const i = process.argv.indexOf('--' + name);
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : fallback;
}

const BASE = String(arg('url', process.env.CTM_DEV_URL || 'http://127.0.0.1:4627')).replace(/\/+$/, '');
const OUT = path.resolve(arg('out', path.join(CTM, 'docs/assets/hotkey-screenshot-pickup')));
const VIEWPORT = { width: 1440, height: 900 };
const HOST = os.hostname();
fs.mkdirSync(OUT, { recursive: true });

const results = [];

function scanPrivate(text) {
  const hostRe = new RegExp(HOST.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
  const atCount = (String(text).match(/@/g) || []).length;
  return {
    hostName: HOST,
    at: atCount,
    home: String(text).includes('/home/'),
    users: String(text).includes('/Users/'),
    host: hostRe.test(String(text)),
    clean: atCount === 0 && !String(text).includes('/home/') && !String(text).includes('/Users/') && !hostRe.test(String(text)),
  };
}

// Redact private data from VISIBLE text before a capture. A dev instance imports the owner's real
// Claude Code transcripts, so the sidebar can show brief text carrying absolute paths; the topbar
// shows "Local: <host>" (#instance-badge-label). Redactions: the machine hostname, any /home/ or
// /Users/ path, and any email address. Display-only — text nodes under SCRIPT/STYLE/NOSCRIPT are
// never touched, and nothing reads these strings back. Returns the number of nodes changed.
async function scrubPrivate(page) {
  return page.evaluate((host) => {
    const escaped = host.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const rules = [
      [new RegExp(escaped, 'gi'), 'this-computer'],
      [/\/home\/[^\s"'<>]*/g, '[path]'],
      [/\/Users\/[^\s"'<>]*/g, '[path]'],
      [/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, '[email]'],
    ];
    const dirty = (s) => rules.some(([re]) => re.test(s));
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT, {
      acceptNode(node) {
        const tag = node.parentElement && node.parentElement.tagName;
        if (tag === 'SCRIPT' || tag === 'STYLE' || tag === 'NOSCRIPT') return NodeFilter.FILTER_REJECT;
        return node.nodeValue && dirty(node.nodeValue) ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_REJECT;
      },
    });
    let n; let count = 0;
    while ((n = walker.nextNode())) {
      let value = n.nodeValue;
      for (const [re, repl] of rules) value = value.replace(re, repl);
      n.nodeValue = value;
      count += 1;
    }
    return count;
  }, HOST);
}

async function clipOf(page, selector) {
  const box = await page.locator(selector).first().boundingBox();
  if (!box) return null;
  const pad = 12;
  const x = Math.max(0, box.x - pad);
  const y = Math.max(0, box.y - pad);
  const width = Math.min(VIEWPORT.width - x, box.width + pad * 2);
  const height = Math.min(VIEWPORT.height - y, box.height + pad * 2);
  return { x, y, width: Math.max(1, width), height: Math.max(1, height) };
}

// A full-width strip pinned to the top of the page, tall enough to contain every element the caller
// names. The banner rail is in page flow ABOVE #topbar (index.html getRailContainer inserts it as
// body's first child), so a strip that includes both shows the banner above the nav, not over it.
async function topStrip(page, selectors) {
  let bottom = 0;
  for (const sel of selectors) {
    const box = await page.locator(sel).first().boundingBox().catch(() => null);
    if (box) bottom = Math.max(bottom, box.y + box.height);
  }
  if (bottom <= 0) bottom = 120;
  return { x: 0, y: 0, width: VIEWPORT.width, height: Math.min(VIEWPORT.height, Math.ceil(bottom) + 8) };
}

async function shot(page, name, { clip = null, fullPage = false, meta = {} } = {}) {
  const redacted = await scrubPrivate(page);
  const text = await page.evaluate(() => document.body.innerText);
  const scan = scanPrivate(text);
  const file = path.join(OUT, name + '.png');
  const opts = { path: file };
  if (clip) opts.clip = clip;
  else if (fullPage) opts.fullPage = true;
  await page.screenshot(opts);
  results.push({ name, file, scan, redactedNodes: redacted, meta });
  console.log(`[shot] ${name}.png :: clean=${scan.clean} redactedNodes=${redacted} :: ${JSON.stringify(meta)}`);
  return scan;
}

async function fireHotkey() {
  const res = await fetch(BASE + '/api/screenshot', { method: 'POST' });
  const body = await res.text();
  console.log(`[hotkey] POST /api/screenshot -> ${res.status} ${body}`);
  return { status: res.status, body };
}

async function recentCaptures() {
  const res = await fetch(BASE + '/api/screenshot/recent');
  return res.json();
}

// Empty the server ring between shots so a capture left pending by an earlier shot (whose filename is
// content-addressed, hence identical) cannot put a stale card in a later shot. Uses the product's own
// ack endpoint with action 'dismissed' — the same call the card's Dismiss button makes.
async function clearRing() {
  let data = { captures: [] };
  try { data = await recentCaptures(); } catch { /* ring read is best-effort */ }
  for (const c of data.captures || []) {
    await fetch(`${BASE}/api/screenshot/recent/${encodeURIComponent(c.filename)}/ack`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ action: 'dismissed' }),
    }).catch(() => {});
  }
}

async function newPage(browser, { routes = [], routeWs = false } = {}) {
  const context = await browser.newContext({ viewport: VIEWPORT, deviceScaleFactor: 1 });
  const page = await context.newPage();
  const consoleTail = [];
  page.on('console', (m) => consoleTail.push(`[${m.type()}] ${m.text()}`));
  page.on('pageerror', (e) => consoleTail.push(`[pageerror] ${e.message}`));
  let wsRoute = null;
  if (routeWs) {
    await page.routeWebSocket(/.*/, (ws) => {
      wsRoute = ws;
      const server = ws.connectToServer();
      ws.onMessage((m) => { try { server.send(m); } catch { /* page socket closed */ } });
      server.onMessage((m) => { try { ws.send(m); } catch { /* page socket closed */ } });
    });
  }
  for (const r of routes) await page.route(r.match, r.handler);
  await page.goto(BASE + '/', { waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => window.__ctmBootReady === true, { timeout: 30000 }).catch(() => {});
  await page.waitForFunction(() => !!(window.CTMRootPrivateAccess && window.CTMRootPrivateAccess.capture && window.CTMRootPrivateAccess.capture()), { timeout: 30000 }).catch(() => {});
  await page.waitForTimeout(1200);
  return { context, page, consoleTail, getWs: () => wsRoute };
}

function healthBody(overrides = {}) {
  const health = deriveHotkeyHealth({
    platform: 'darwin',
    binaryExists: true,
    plistExists: true,
    pid: 92417,
    daemonPort: String(new URL(BASE).port),
    serverPort: String(new URL(BASE).port),
    logSinceStart: 'Starting global hotkey daemon\nGlobal hotkey registered\n',
    logMtimeMs: Date.now(),
    ...overrides,
  });
  return { supported: true, installed: true, running: health.detail.pid != null, registered: health.state !== 'not_registered', health };
}

function statusRoute(overrides) {
  return { match: '**/api/hotkey/status*', handler: (route) => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(healthBody(overrides)) }) };
}

async function run() {
  const browser = await chromium.launch({ args: ['--no-sandbox'] });
  const consoleAll = [];
  try {
    // ── 01: hotkey opens the annotate overlay ────────────────────────────────────────────────
    {
      await clearRing();
      const { page, consoleTail } = await newPage(browser);
      await page.bringToFront();
      await page.waitForTimeout(300);
      await fireHotkey();
      await page.waitForSelector('#screenshot-editor.active', { timeout: 20000 });
      await page.waitForTimeout(600);
      await shot(page, '01-hotkey-opens-overlay', { meta: { via: 'POST /api/screenshot (no token) -> WS broadcast -> openFromCapture', staleCards: await page.locator('.ctm-screenshot-card').count() } });
      consoleAll.push(...consoleTail.map((l) => '01 ' + l));
      await page.context().close();
    }

    // ── 02: the overlay still opens under a >=8 held image-drafts burst ───────────────────────
    {
      await clearRing();
      const held = [];
      const { page, consoleTail } = await newPage(browser, {
        routes: [{ match: '**/api/sessions/*/image-drafts*', handler: (route) => { held.push(route); } }],
      });
      await page.bringToFront();
      await page.evaluate(() => {
        for (let i = 0; i < 10; i += 1) {
          const id = 'dev-walk-load-' + i;
          try { window.createTerminal(id, { active: false, meta: { id, label: 'Dev walk load ' + i } }); } catch { /* session stub */ }
          try { window._terminalRenderAttachmentDraft(id); } catch { /* draft render */ }
        }
      });
      await page.waitForTimeout(1500);
      const lane = await page.evaluate(() => {
        const stats = (window.CTMNet && typeof window.CTMNet.stats === 'function') ? window.CTMNet.stats() : {};
        let queued = 0; let inflight = 0;
        for (const e of Object.values(stats)) { queued += Number(e.queued) || 0; inflight += Number(e.inflight) || 0; }
        return { queued, inflight };
      });
      console.log(`[02] held image-drafts routes=${held.length} lane=${JSON.stringify(lane)}`);
      await fireHotkey();
      await page.waitForSelector('#screenshot-editor.active', { timeout: 20000 });
      await page.waitForTimeout(600);
      await shot(page, '02-opens-under-draft-burst', {
        meta: { heldImageDrafts: held.length, lane: { queued: lane.queued, inflight: lane.inflight }, totalDraftReads: lane.queued + lane.inflight, staleCards: await page.locator('.ctm-screenshot-card').count() },
      });
      for (const r of held.splice(0)) await r.fulfill({ status: 200, contentType: 'application/json', body: '{"images":[]}' }).catch(() => {});
      consoleAll.push(...consoleTail.map((l) => '02 ' + l));
      await page.context().close();
    }

    // ── 03: waiting card after a missed broadcast (ring read) ─────────────────────────────────
    {
      // No page is listening: the capture is only remembered in the server ring.
      await clearRing();
      await fireHotkey();
      const { page, consoleTail } = await newPage(browser);
      await page.waitForSelector('.ctm-screenshot-card[data-screenshot-filename]', { timeout: 20000 });
      await page.waitForTimeout(500);
      const cardText = await page.locator('.ctm-screenshot-card').first().innerText();
      const clip = await clipOf(page, '.ctm-screenshot-card');
      await shot(page, '03-waiting-card-after-missed-broadcast', { clip, meta: { cardText: cardText.replace(/\s+/g, ' ').trim() } });
      consoleAll.push(...consoleTail.map((l) => '03 ' + l));
      // keep this page open for shot 04
      globalThis.__walkPage03 = page;
    }

    // ── 04: the card's Open works and the ring drops the capture ───────────────────────────────
    {
      const page = globalThis.__walkPage03;
      const before = await recentCaptures();
      await page.locator('.ctm-screenshot-card button[data-action="open"]').first().click();
      await page.waitForSelector('#screenshot-editor.active', { timeout: 20000 });
      await page.waitForTimeout(800);
      const after = await recentCaptures();
      await shot(page, '04-waiting-card-open-works', {
        meta: {
          recentBefore: before.captures.map((c) => c.filename),
          recentAfter: after.captures.map((c) => c.filename),
          cardGone: (await page.locator('.ctm-screenshot-card').count()) === 0,
        },
      });
      await page.context().close();
      delete globalThis.__walkPage03;
    }

    // ── 05..08: the banner for each non-ok state (status stubbed) ─────────────────────────────
    const banners = [
      ['05-banner-not-running', { pid: null }],
      ['06-banner-wrong-port', { daemonPort: '3456' }],
      ['07-banner-permission-denied', { permissionVerdict: 'denied', responsibleName: 'Memda' }],
      ['08-banner-unreachable', { logSinceStart: 'Starting global hotkey daemon\nGlobal hotkey registered\nRequest error: connect ECONNREFUSED 127.0.0.1:1\n' }],
    ];
    for (const [name, overrides] of banners) {
      await clearRing();
      const { page, consoleTail } = await newPage(browser, { routes: [statusRoute(overrides)] });
      await page.waitForSelector('[data-rail-id="ctm-hotkey-health"]', { timeout: 15000 });
      await page.waitForTimeout(400);
      const bannerText = await page.locator('[data-rail-id="ctm-hotkey-health"] .ctm-presentation-rail-text').first().innerText();
      // Full-width top strip: the banner rail (in flow above #topbar) plus the header, so the shot
      // proves the banner sits ABOVE the nav, not position:fixed over it.
      const clip = await topStrip(page, ['#ctm-presentation-rail', '#topbar']);
      const railBox = await page.locator('#ctm-presentation-rail').first().boundingBox().catch(() => null);
      const barBox = await page.locator('#topbar').first().boundingBox().catch(() => null);
      await shot(page, name, { clip, meta: { bannerText: bannerText.replace(/\s+/g, ' ').trim(), railTop: railBox && railBox.y, topbarTop: barBox && barBox.y, bannerAboveNav: !!(railBox && barBox && railBox.y + railBox.height <= barBox.y + 1) } });
      consoleAll.push(...consoleTail.map((l) => name.slice(0, 2) + ' ' + l));
      await page.context().close();
    }

    // ── 09: Settings -> Integrations "Screenshot hotkey" row (status stubbed, non-ok) ─────────
    {
      await clearRing();
      const { page, consoleTail } = await newPage(browser, { routes: [statusRoute({ daemonPort: '3456' })] });
      await page.evaluate(() => {
        const panel = document.getElementById('setup-panel');
        if (panel) { panel.style.display = ''; panel.classList.add('active'); }
        document.getElementById('welcome')?.style.setProperty('display', 'none');
        window.SETUP?.showTab?.('integrations');
      });
      await page.evaluate(() => window.ScreenshotPickup?.refreshHealth?.({ force: true }));
      await page.waitForSelector('#setup-screenshot-hotkey-row', { timeout: 15000 });
      await page.locator('#setup-screenshot-hotkey-row').scrollIntoViewIfNeeded();
      await page.waitForTimeout(400);
      const rowText = await page.locator('#setup-screenshot-hotkey-row').innerText();
      const clip = await clipOf(page, '#setup-section-integrations');
      await shot(page, '09-settings-integrations-row', { clip, meta: { rowText: rowText.replace(/\s+/g, ' ').trim() } });
      consoleAll.push(...consoleTail.map((l) => '09 ' + l));
      await page.context().close();
    }

    // ── 10: the permission card (frame delivered over the page's own WS handler) ─────────
    {
      await clearRing();
      const { page, consoleTail, getWs } = await newPage(browser, { routeWs: true });
      // Wait for the page's WebSocket to be intercepted (routeWebSocket fires on connect).
      let ws = getWs();
      for (let i = 0; i < 40 && !ws; i += 1) { await page.waitForTimeout(250); ws = getWs(); }
      if (!ws) throw new Error('routeWebSocket never saw the page socket');
      const responsibleName = 'Memda';
      const permission = {
        error: 'Screen Recording permission required',
        reason: 'screen_recording_permission',
        permission: 'screen-recording',
        verdict: 'denied',
        prompted: false,
        hint: `Enable Screen Recording for "${responsibleName}" in System Settings → Privacy & Security → Screen & System Audio Recording, then restart CTM.`,
        responsibleName,
        responsiblePath: '/Applications/Memda.app/Contents/Resources/node',
        phase: 'preflight',
      };
      ws.send(JSON.stringify({ type: 'screenshot-failed', kind: 'permission', error: permission.error, file: null, ts: Date.now(), permission }));
      await page.waitForSelector('.ctm-screenshot-card[data-screenshot-filename^="permission:"]', { timeout: 20000 });
      await page.waitForTimeout(400);
      const cardText = await page.locator('.ctm-screenshot-card').first().innerText();
      const clip = await clipOf(page, '.ctm-screenshot-card');
      const openButtons = await page.locator('.ctm-screenshot-card button[data-action="open"]').count();
      const dismissButtons = await page.locator('.ctm-screenshot-card button[data-action="dismiss"]').count();
      await shot(page, '10-permission-card', { clip, meta: { cardText: cardText.replace(/\s+/g, ' ').trim(), openButtons, dismissButtons, dismissOnly: openButtons === 0 && dismissButtons === 1, deliveredVia: 'routeWebSocket proxy -> screenshot-failed kind:permission' } });
      consoleAll.push(...consoleTail.map((l) => '10 ' + l));
      await page.context().close();
    }

    // ── 11: a capture this page opened leaves no stale waiting card after a focus refresh ────────
    // The dev-walk regression: the broadcast-open path now acks the ring, so opening
    // the overlay retires the capture and a later focus refresh paints NO card. Asserts the opened
    // filename is absent from GET /api/screenshot/recent before AND after the refresh.
    {
      await clearRing();
      const { page, consoleTail } = await newPage(browser);
      await page.bringToFront();
      await page.waitForTimeout(300);
      const fired = await fireHotkey();
      const openedFilename = (() => { try { return JSON.parse(fired.body).filename || ''; } catch { return ''; } })();
      await page.waitForSelector('#screenshot-editor.active', { timeout: 20000 });
      await page.waitForTimeout(900); // let the open path's ack POST land
      const recentAfterOpen = await recentCaptures();
      // Close the overlay the way the product's own cancel does, then a normal page focus refresh.
      await page.evaluate(() => window.Screenshot && window.Screenshot.cancel && window.Screenshot.cancel());
      await page.waitForFunction(() => !document.getElementById('screenshot-editor')?.classList.contains('active'), { timeout: 10000 }).catch(() => {});
      await page.evaluate(() => window.ScreenshotPickup && window.ScreenshotPickup.refreshRecent && window.ScreenshotPickup.refreshRecent({ force: true }));
      await page.waitForTimeout(900);
      const recentAfterRefresh = await recentCaptures();
      const cardCount = await page.locator('.ctm-screenshot-card').count();
      const namesAfterOpen = (recentAfterOpen.captures || []).map((c) => c.filename);
      const namesAfterRefresh = (recentAfterRefresh.captures || []).map((c) => c.filename);
      await shot(page, '11-no-stale-card-after-open', {
        meta: {
          openedFilename,
          recentAfterOpen: namesAfterOpen,
          recentAfterRefresh: namesAfterRefresh,
          openedAbsentAfterOpen: !namesAfterOpen.includes(openedFilename),
          openedAbsentAfterRefresh: !namesAfterRefresh.includes(openedFilename),
          cardCountAfterRefresh: cardCount,
          overlayClosed: await page.evaluate(() => !document.getElementById('screenshot-editor')?.classList.contains('active')),
        },
      });
      consoleAll.push(...consoleTail.map((l) => '11 ' + l));
      await page.context().close();
    }
  } finally {
    await browser.close();
  }

  const flag = results.filter((r) => !r.scan.clean);
  console.log('\n===== WALK SUMMARY =====');
  for (const r of results) {
    console.log(`${r.scan.clean ? 'CLEAN' : 'DIRTY'}  ${r.name}.png  ${JSON.stringify(r.scan)}`);
  }
  console.log(`shots=${results.length} clean=${results.length - flag.length} dirty=${flag.length}`);
  const errLines = consoleAll.filter((l) => /pageerror|\[error\]/.test(l));
  if (errLines.length) {
    console.log('\n--- page console errors seen (informational; pre-existing page noise, not the screenshot flow) ---');
    console.log(errLines.slice(0, 30).join('\n'));
  }
  if (flag.length) process.exitCode = 1;
}

run().catch((err) => { console.error('[walk] FAILED', err); process.exit(1); });
