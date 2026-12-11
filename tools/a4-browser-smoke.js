#!/usr/bin/env node
'use strict';

// A4 browser smoke (docs/contributing/split-files.md, frontend recipe; `browser` step of
// tools/a4-verify.sh). Loads the desktop dashboard and the phone PWA of a THROWAWAY instance in
// headless Chrome and fails on anything a split of a browser file can break:
//   - an uncaught page error, or a console error that names a link / load failure
//     (module-link, ReferenceError, "is not defined", SyntaxError, a failed same-origin script);
//   - a same-origin <script> that answered >= 400 or never loaded;
//   - missing key UI (#topbar / #app-main, the globals the split entries expose);
//   - a Memda session view (split js/memda-session.js) that does not render a synthetic session's
//     prompt, answer and composer visibly, or logs a link / load error while doing it;
//   - the phone shell not working OFFLINE from the service worker (proves every section script
//     of a split m/ entry is in the precache list).
// Other console errors (no network, no auth, CDN) are printed as notes, not failures.
//
//   node tools/a4-browser-smoke.js --base http://127.0.0.1:7480 [--expect-global Name ...] [--shots DIR]
//
// Chrome: $CTM_PLAYWRIGHT_EXECUTABLE_PATH, else Playwright's own Chromium, else the installed
// Google Chrome (channel "chrome").

const fs = require('node:fs');
const path = require('node:path');

function opt(args, name, fallback = null) {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : fallback;
}

const FATAL_CONSOLE = /module-link|@a4-|ReferenceError|is not defined|SyntaxError|Unexpected token|Failed to load resource.*\.(?:js|css)|not loaded/i;

async function launch(chromium) {
  const exe = process.env.CTM_PLAYWRIGHT_EXECUTABLE_PATH;
  if (exe) return chromium.launch({ headless: true, executablePath: exe });
  try {
    const own = chromium.executablePath();
    if (own && fs.existsSync(own)) return chromium.launch({ headless: true });
  } catch (error) { void error; /* expected: Playwright has no bundled browser here */ }
  return chromium.launch({ headless: true, channel: 'chrome' });
}

async function visit(context, base, url, { name, expectSelectors, expectGlobals, shots }) {
  const page = await context.newPage();
  const fatal = [];
  const notes = [];
  const scripts = new Map(); // url -> status
  const origin = new URL(base).origin;
  page.on('pageerror', (error) => fatal.push(`pageerror: ${error.message.split('\n')[0]}`));
  page.on('console', (msg) => {
    if (msg.type() !== 'error') return;
    const text = msg.text().split('\n')[0];
    (FATAL_CONSOLE.test(text) ? fatal : notes).push(`console.error: ${text}`);
  });
  page.on('response', (res) => {
    const u = res.url();
    if (u.startsWith(origin) && ['script', 'stylesheet'].includes(res.request().resourceType())) scripts.set(u.split('?')[0], res.status());
  });
  page.on('requestfailed', (req) => {
    const u = req.url();
    if (u.startsWith(origin) && ['script', 'stylesheet'].includes(req.resourceType())) fatal.push(`script request failed: ${u} (${req.failure() && req.failure().errorText})`);
  });
  const res = await page.goto(url, { waitUntil: 'load', timeout: 60000 });
  if (!res || res.status() >= 400) fatal.push(`${url} answered ${res ? res.status() : 'nothing'}`);
  // the page's generated A4 asset lines (section scripts + link runtime)
  const html = res ? await res.text().catch(() => '') : '';
  // (<script src> lines of split JS entries and <link href> lines of split CSS entries)
  const a4Assets = new Set([...html.matchAll(/(?:src|href)="([^"?]+)[^"]*">(?:<\/script>)?<!-- @a4-asset/g)].map(m => new URL(m[1], url).pathname));
  await page.waitForTimeout(2500);
  for (const [u, status] of scripts) if (status >= 400) fatal.push(`script ${u} answered ${status}`);
  const loaded = new Set([...scripts.keys()].map(u => new URL(u).pathname));
  for (const a of a4Assets) if (!loaded.has(a)) fatal.push(`A4 asset ${a} is in the page but was never loaded`);
  for (const sel of expectSelectors) {
    const n = await page.locator(sel).count();
    if (!n) fatal.push(`missing key UI ${sel}`);
  }
  for (const g of expectGlobals) {
    const t = await page.evaluate((x) => typeof globalThis[x], g);
    if (t === 'undefined') fatal.push(`global ${g} is undefined`);
  }
  if (shots) await page.screenshot({ path: path.join(shots, `${name}.png`) });
  return { page, fatal, notes, scripts: scripts.size, a4Assets };
}

const MEMDA_SMOKE_ID = 'a4-smoke-memda';
const MEMDA_SMOKE_TEXT = { user: 'A4 smoke: render this Memda session', answer: 'A4 smoke answer rendered by the split memda-session.js' };

// Mount a synthetic Memda session in the dashboard (no server session, no provider: the history
// request is answered locally) and check that the view rendered visible content.
async function renderMemdaSession(page) {
  const fatal = [];
  const notes = [];
  let out;
  try {
    out = await page.evaluate(async ({ id, text }) => {
      const state = window._ctmState;
      if (!state || !window.MemdaSession) return { error: 'window._ctmState / MemdaSession missing' };
      if (state.ws && typeof state.ws.send === 'function') {
        const originalSend = state.ws.send.bind(state.ws);
        state.ws.send = (payload) => {
          try {
            const msg = JSON.parse(String(payload));
            if (msg && msg.id === id) return undefined; // the synthetic session never reaches the server
          } catch (error) { void error; /* expected: non-JSON frames pass through */ }
          return originalSend(payload);
        };
      }
      const area = document.getElementById('terminal-area');
      if (!area) return { error: '#terminal-area missing' };
      const container = document.createElement('div');
      container.className = 'memda-session active';
      container.id = 'memda-session-' + id;
      area.appendChild(container);
      state.sessions.set(id, {
        id,
        meta: { label: 'A4 smoke Memda', cwd: '/tmp/a4-smoke-memda', type: 'memda', agentType: 'memda' },
        container,
        memdaState: null,
      });
      if (Array.isArray(state.tabOrder) && !state.tabOrder.includes(id)) state.tabOrder.push(id);
      state.activeTab = id;
      window.MemdaSession.renderSession(id);
      const now = Date.now();
      window.MemdaSession._injectHistoryForTest({
        id,
        messages: [
          { role: 'user', content: text.user, uuid: 'a4-smoke-user', timestamp: now - 1000 },
          { role: 'assistant', content: text.answer, uuid: 'a4-smoke-answer', parentUuid: 'a4-smoke-user', timestamp: now },
        ],
      });
      await new Promise((r) => setTimeout(r, 300));
      const rect = container.getBoundingClientRect();
      const visible = (sel) => {
        const el = container.querySelector(sel);
        if (!el) return false;
        const r = el.getBoundingClientRect();
        return r.width > 0 && r.height > 0 && getComputedStyle(el).visibility !== 'hidden';
      };
      return {
        width: rect.width,
        height: rect.height,
        text: container.innerText || '',
        input: visible('.memda-input'),
        nodes: container.querySelectorAll('*').length,
      };
    }, { id: MEMDA_SMOKE_ID, text: MEMDA_SMOKE_TEXT });
  } catch (error) {
    fatal.push(`Memda session render threw: ${String(error && error.message || error).split('\n')[0]}`);
    return { fatal, notes };
  }
  if (out.error) { fatal.push(`Memda session render: ${out.error}`); return { fatal, notes }; }
  if (!(out.width > 0 && out.height > 0)) fatal.push(`Memda session view has no visible box (${out.width}x${out.height})`);
  if (!out.text.includes(MEMDA_SMOKE_TEXT.user)) fatal.push('Memda session view does not show the user prompt');
  if (!out.text.includes(MEMDA_SMOKE_TEXT.answer)) fatal.push('Memda session view does not show the assistant answer');
  if (!out.input) fatal.push('Memda session view has no visible .memda-input composer');
  notes.push(`rendered ${out.nodes} element(s), ${Math.round(out.width)}x${Math.round(out.height)}`);
  return { fatal, notes };
}

async function main(argv) {
  const args = argv.slice(2);
  const base = (opt(args, '--base') || '').replace(/\/$/, '');
  if (!/^http:\/\/(127\.0\.0\.1|localhost):\d+$/.test(base)) throw new Error('--base http://127.0.0.1:<throwaway port> required');
  const port = Number(new URL(base).port);
  if ((port >= 5000 && port <= 5003) || (port >= 3456 && port <= 3459) || (port >= 6456 && port <= 6459)) throw new Error(`refusing port ${port} (primary / OSS staging)`);
  const expectGlobals = [];
  for (let i = 0; i < args.length; i += 1) if (args[i] === '--expect-global') expectGlobals.push(args[i + 1]);
  const shots = opt(args, '--shots');
  if (shots) fs.mkdirSync(shots, { recursive: true });
  // eslint-disable-next-line global-require
  const { chromium } = require('playwright');
  const browser = await launch(chromium);
  let failed = 0;
  const report = (label, r) => {
    process.stdout.write(`[a4-browser] ${label}: ${r.scripts} same-origin scripts (${r.a4Assets.size} A4 assets), ${r.fatal.length} failure(s), ${r.notes.length} note(s)\n`);
    for (const f of r.fatal) process.stdout.write(`  FAIL ${f}\n`);
    for (const n of r.notes.slice(0, 8)) process.stdout.write(`  note ${n}\n`);
    failed += r.fatal.length;
  };
  try {
    // css mode proof: split stylesheets cascade exactly like the originals (tools/a4-css-equivalence.js)
    const cssOrig = opt(args, '--css-orig') || process.env.A4_CSS_ORIG_DIR;
    if (cssOrig) {
      const { cssEquivalence } = require('./a4-css-equivalence');
      const eq = await cssEquivalence(browser, base, path.resolve(cssOrig), { shots });
      for (const n of eq.notes) process.stdout.write(`  note ${n}\n`);
      for (const f of eq.fatal) process.stdout.write(`  FAIL ${f}\n`);
      failed += eq.fatal.length;
    }
    const desk = await browser.newContext({ viewport: { width: 1400, height: 900 } });
    const desk2 = await browser.newContext({ viewport: { width: 1400, height: 900 } });
    const d = await visit(desk, base, `${base}/`, {
      name: 'dashboard', expectSelectors: ['#topbar'], expectGlobals: ['MemdaSession', 'createTerminal', ...expectGlobals], shots,
    });
    const overlay = await d.page.evaluate(() => {
      const el = document.getElementById('boot-error-overlay');
      return el && getComputedStyle(el).display !== 'none' && el.offsetParent !== null ? el.textContent.trim().slice(0, 200) : null;
    });
    if (overlay) d.fatal.push(`boot error overlay visible: ${overlay}`);
    report('dashboard /', d);
    // Memda session view: render a synthetic session through the split MemdaSession entry (the
    // tests/rendering memda-* scenarios' path: container + state.sessions + renderSession + history)
    const fatalBefore = d.fatal.length;
    const notesBefore = d.notes.length;
    const w = await renderMemdaSession(d.page);
    await d.page.waitForTimeout(500);
    // any console error while the view renders fails it, except a resource the network refused
    const renderErrors = d.notes.slice(notesBefore).filter(n => !/Failed to load resource/.test(n));
    const memda = { fatal: [...d.fatal.slice(fatalBefore), ...renderErrors, ...w.fatal], notes: w.notes, scripts: d.scripts, a4Assets: d.a4Assets };
    if (shots) await d.page.screenshot({ path: path.join(shots, 'memda-session.png') });
    report('dashboard Memda session render', memda);
    await desk.close();

    // standalone prompts page: its script-mode sections + the stylesheet extracted from its inline <style>
    const pp = await visit(desk2, base, `${base}/prompts.html`, {
      name: 'prompts', expectSelectors: ['#toast-container'], expectGlobals: ['createNewFolder', 'loadBackups', 'openHarvestModal'], shots,
    });
    const bg = await pp.page.evaluate(() => getComputedStyle(document.documentElement).getPropertyValue('--bg').trim());
    if (bg !== '#1a1b26') pp.fatal.push(`prompts.html stylesheet not applied (--bg is "${bg}")`);
    report('prompts /prompts.html', pp);
    await desk2.close();

    const phone = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, serviceWorkers: 'allow' });
    // __ctmMobileActiveSessionId is assigned by m/app.js's closure at load: proves the entry ran
    const m = await visit(phone, base, `${base}/m/`, { name: 'mobile', expectSelectors: ['#app-main', '#view-status'], expectGlobals: ['__ctmMobileActiveSessionId'], shots });
    // offline: wait for the service worker to take control, then reload with the network cut
    const controlled = await m.page.evaluate(async () => {
      if (!navigator.serviceWorker) return 'no serviceWorker API';
      const reg = await Promise.race([navigator.serviceWorker.ready, new Promise(r => setTimeout(() => r(null), 20000))]);
      if (!reg) return 'service worker never became ready';
      return 'ready';
    });
    if (controlled !== 'ready') m.fatal.push(`phone shell: ${controlled}`);
    report('mobile /m/', m);
    if (controlled === 'ready') {
      await m.page.waitForTimeout(1500);
      await phone.setOffline(true);
      const off = await visit(phone, base, `${base}/m/`, { name: 'mobile-offline', expectSelectors: ['#app-main', '#view-status'], expectGlobals: [], shots });
      // offline, API calls fail by design: link errors, missing UI and A4 section scripts that are
      // not precached count; other scripts missing from the precache list predate A4 (noted)
      const isA4 = (f) => { const u = /script request failed: (\S+)/.exec(f); return u && m.a4Assets.has(new URL(u[1]).pathname); };
      const hard = (f) => /module-link|not loaded|is not defined|ReferenceError|SyntaxError|missing key UI/.test(f) || isA4(f);
      off.notes.unshift(...off.fatal.filter(f => !hard(f)).map(f => `not precached (pre-existing, not an A4 asset): ${f}`));
      off.fatal = off.fatal.filter(hard);
      process.stdout.write(`[a4-browser] phone page carries ${m.a4Assets.size} A4 asset script(s)\n`);
      report('mobile /m/ offline (service worker)', off);
      await phone.setOffline(false);
    }
    await phone.close();
  } finally {
    await browser.close();
  }
  process.stdout.write(`[a4-browser] ${failed ? `FAILED (${failed})` : 'OK'}\n`);
  return failed ? 1 : 0;
}

if (require.main === module) {
  main(process.argv).then((code) => { process.exitCode = code; }, (error) => {
    process.stderr.write(`[a4-browser] ${error.stack || error.message}\n`);
    process.exitCode = 2;
  });
}

module.exports = { main, FATAL_CONSOLE };
