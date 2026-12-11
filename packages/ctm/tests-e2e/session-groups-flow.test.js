'use strict';

// (session-groups): the session-groups flow
// driven through the REAL served client in a REAL Chromium against a REAL booted CTM.
// every group this flow uses is created by the REAL drag gesture (the collection route
// `POST /api/session-groups` -- no trailing slash; the trailing-slash 404 that recorded is fixed in
// public/js/core/session-group-gesture-actions.js and pinned by tests/session-group-gesture.test.js).
// The API-seed workaround step is gone, and the Undo step exercises the toast's CREATE branch.
// What is real here:
// * the server is this worktree's own `server.js`, booted on a scheduler-leased port with a
// mkdtemp'd data dir by tests/helpers/server-fixture.js (`startServer`) — the same convention
// every other tests-e2e/*.test.js uses. Ports 3456/3457 are never touched (the fixture refuses
// a primary pair outright), and nothing here restarts or reads the owner's live workbench.
// * the page is the shipping `/index.html` (and the phone's `/m/`), so the rendered markup, the
// inline handlers and the client modules are the shipping ones; the drag gesture is the real
// `public/js/list-reorder-drag.js` controller armed by `public/js/session-pin-order-ui.js`
// (pointer events + the 450 ms `into` dwell), and every write lands on the real HTTP API.
// * the sessions are ordinary cheap `bash -c 'sleep 3600'` shell PTYs created over the page's own
// authenticated WebSocket (`{type:'create'}`) — no model credentials are needed for any of them.
// What is stubbed: nothing. This is a browser check, not a unit test.
// Screenshots for every step go to a harness screenshot directory (gitignored);
// the run prints one PASS/FAIL line per step and a summary table at the end.
// A step that fails is REPORTED and the run continues, and the run exits red at the end naming every
// failed step. Wait deadlines are the wait helper's own hang guard (`tools/wait-for.js#hangGuardMsFor`),
// never a short literal -- see tools/test-timing-lint.js.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { waitFor, hangGuardMsFor } = require('../../../tools/wait-for');
const { startServer } = require('../tests/helpers/server-fixture');
// The phone-group helpers (the disclosure-state diagnostic and the group expander) live in their own
// module -- the split the file-size lint prescribes. They take this file's hang guard as a parameter.
const { expandPhoneGroupHolding, phoneDisclosureReport } = require('./helpers/session-groups-phone');
const { assertBootSurvivesHeldBootRead } = require('./helpers/boot-read-resilience');

const HANG_GUARD_MS = hangGuardMsFor(__filename);
const CTM_ROOT = path.join(__dirname, '..');
// A scratch artifact dir under the OS temp root, never committed.
const SHOT_DIR = path.join(os.tmpdir(), 'ctm-session-groups-shots');
const PHONE_VIEWPORT = { width: 390, height: 844 };
const DESKTOP_VIEWPORT = { width: 1440, height: 900 };
// the gesture's own dwell, from public/js/list-reorder-drag.js#DEFAULT_DWELL_MS.
const DWELL_MS = 450;

// --- browser discovery (the ONE allowed skip: chromium is genuinely absent) -----------------------
// Same rule as tests-e2e/chrome-door-grant-card.test.js: a hermetic test child runs under a fake
// $HOME (tools/lib-test-env.js), so playwright's browser cache — resolved from $HOME — is empty even
// though the host has chromium. Resolve the real cache the way the OS user record does and export it
// BEFORE the first require('playwright').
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

// --- the step recorder ----------------------------------------------------------------------------
// One line per step in the console, one screenshot per step on disk, and a summary at the end. A
// thrown step is recorded as FAIL with its message and does not stop the ones after it.
class Steps {
  constructor(log) {
    this.log = log;
    this.results = [];
    this.n = 0;
  }

  async run(name, fn) {
    this.n += 1;
    const slug = String(this.n).padStart(2, '0');
    const file = path.join(SHOT_DIR, `${slug}-${name.replace(/[^a-z0-9]+/gi, '-').replace(/^-|-$/g, '').toLowerCase()}.png`);
    const record = { n: this.n, name, ok: false, detail: '', shot: file };
    try {
      record.detail = String(await fn() || '');
      record.ok = true;
    } catch (err) {
      record.detail = (err && err.message) ? String(err.message) : String(err);
      record.error = err;
    }
    try {
      if (!fs.existsSync(SHOT_DIR)) fs.mkdirSync(SHOT_DIR, { recursive: true });
      await this.page.screenshot({ path: file, fullPage: false });
    } catch (err) {
      record.detail += ` [screenshot failed: ${err && err.message}]`;
    }
    this.results.push(record);
    this.log(`${record.ok ? 'PASS' : 'FAIL'} step ${slug} ${name}: ${record.detail}`);
    return record;
  }

  summary() {
    const lines = ['', '=== session-groups flow — step results ==='];
    for (const r of this.results) {
      lines.push(`${r.ok ? 'PASS' : 'FAIL'}  ${String(r.n).padStart(2, '0')}  ${r.name}`);
      lines.push(`      ${r.detail}`);
      lines.push(`      shot: ${path.relative(CTM_ROOT, r.shot)}`);
    }
    const failed = this.results.filter((r) => !r.ok);
    lines.push(`=== ${this.results.length - failed.length}/${this.results.length} steps passed; ${failed.length} failed ===`);
    return lines.join('\n');
  }
}

// --- page helpers --------------------------------------------------------------------------------

async function waitForWs(page) {
  await page.waitForFunction(
    () => window._ctmState && window._ctmState.ws && window._ctmState.ws.readyState === 1
      && window._ctmState._sessionsListDone,
    null, { timeout: HANG_GUARD_MS },
  );
  // An OPEN socket is not yet a usable one: the server refuses `create` (terminal_protocol_incompatible)
  // until it has read this socket's `client-info`. public/index.html#beginTerminalHandshake sends
  // `client-info` then `list` on the same socket, so the list barrier resolving means client-info was read.
  await page.evaluate((guardMs) => Promise.race([
    window._ctmState._sessionsListDone,
    new Promise((_, reject) => setTimeout(() => reject(new Error('sessions list barrier timed out')), guardMs)),
  ]), HANG_GUARD_MS);
}

/** Create one cheap shell PTY through the page's own authenticated socket. Returns its session id. */
function createShellSession(page, label, cwd) {
  return page.evaluate(({ label, cwd, guardMs }) => new Promise((resolve, reject) => {
    // The hang guard owns this deadline: a 20 s cap failed the first create on a loaded host.
    // Frame types seen while waiting, so a timeout names what the server DID send.
    const seenTypes = new Set();
    const timer = setTimeout(() => reject(new Error(`create timed out for ${label} (frames seen: ${[...seenTypes].join(',') || 'none'})`)), guardMs);
    const onMessage = (ev) => {
      let msg = null;
      try { msg = JSON.parse(ev.data); } catch { return; }
      seenTypes.add(String(msg.type));
      if (msg.type === 'error') {
        clearTimeout(timer);
        window._ctmState.ws.removeEventListener('message', onMessage);
        reject(new Error(`create refused for ${label}: ${msg.code || ''} ${msg.message || ''}`));
        return;
      }
      if (msg.type !== 'created') return;
      clearTimeout(timer);
      window._ctmState.ws.removeEventListener('message', onMessage);
      resolve(msg.id);
    };
    window._ctmState.ws.addEventListener('message', onMessage);
    window._ctmState.ws.send(JSON.stringify({
      type: 'create', label, cmd: 'bash', args: ['-c', 'sleep 3600'], cwd, cols: 80, rows: 24,
    }));
  }), { label, cwd, guardMs: HANG_GUARD_MS });
}

function apiGet(page, pathname) {
  return page.evaluate(async (p) => {
    const token = encodeURIComponent((window._ctmState && window._ctmState.token) || '');
    const res = await fetch(`${p}?token=${token}`);
    return { status: res.status, body: await res.json().catch(() => null) };
  }, pathname);
}

// the API seed writers (`apiWrite`, `headLabel`) are gone -- every group in this flow is created
// by the real drag, and the only reads left are `apiGet`/`groupById`/`groupIds`.

async function groupById(page, groupId) {
  const { body } = await apiGet(page, '/api/session-groups');
  const groups = (body && Array.isArray(body.groups)) ? body.groups : [];
  return groups.find((g) => g && g.id === groupId) || null;
}

async function domGroupMemberIds(page, groupId) {
  return page.evaluate((gid) => {
    const out = [];
    document.querySelectorAll('#session-list .session-item[data-session-id]').forEach((el) => {
      const row = window._ctmState.sessions.get(el.getAttribute('data-session-id'));
      const group = row && row.meta && row.meta.group;
      if (group && String(group.id) === gid) out.push(el.getAttribute('data-session-id'));
    });
    return out;
  }, groupId);
}

/**
 * The box a gesture needs, WAITED FOR rather than read once.
 *
 * `locator.boundingBox()` resolves the selector to a DOM node and then measures THAT node with a
 * second call (`DOM.getBoxModel` on its objectId -- playwright-core lib/server/dom.js#boundingBox and
 * chromium/crPage.js#_getBoundingBox, where a failed call is swallowed and becomes `null`). The
 * Active list is reconciled non-destructively but a row whose rendered HTML changed is replaced
 * (`public/index.html#_patchKeyedSessionList` `container.replaceChild(fresh, node)`), so a read that
 * straddles a data frame measures a node the app has just detached and comes back `null` for a row
 * that is present, visible and laid out -- the "missing box" flake. Wait for the state the gesture needs -- a non-null box
 * -- and let the locator resolve the row that is current at that moment.
 */
function boxOf(locator, what) {
  return waitFor(() => locator.boundingBox(), { label: `${what} has a layout box` });
}

/**
 * A viewport change the PAGE has taken in, WAITED FOR rather than assumed.
 *
 * `page.setViewportSize()` resolves when the metrics override has been sent, not when the renderer has
 * re-laid-out: measured immediately after it returns, the page still reports the OLD viewport (an rAF
 * trace of this very step caught one frame at `innerHeight=900` with `--app-height:900px` right after
 * the resize to 220, then 220 from the next frame on). A row click issued inside that window makes
 * Playwright's two halves disagree -- its scroll-into-view is a renderer-side no-op because the old,
 * tall viewport still contains the row (`DOM.scrollIntoViewIfNeeded`, chromium/crPage.js#_scrollRectIntoViewIfNeeded,
 * reports "done" either way), while its clickable-point measurement intersects the row's quads with the
 * page's CURRENT `innerWidth/innerHeight` (lib/server/dom.js#_clickablePoint) -- now 220 px, so the
 * intersection is empty: `error:notinviewport`, which `force:true` turns into a non-recoverable throw
 * ("Element is outside of the viewport", dom.js#_retryAction) with no retry. Wait for the page's own
 * viewport: `--app-height` is that same `window.innerHeight`, re-pinned by the app's resize handler
 * (`public/index.html#syncAppHeight`), so this also proves the app saw the resize before we interact.
 */
function settleViewport(page, size) {
  return page.waitForFunction((h) => window.innerHeight === h
    && getComputedStyle(document.documentElement).getPropertyValue('--app-height').trim() === `${h}px`,
  size.height, { timeout: HANG_GUARD_MS });
}

/**
 * drag: pointer down on the source row's label, move to the target block's MIDDLE band
 * (list-reorder-drag.js#computeSlot with `into`), hold past the 450 ms dwell, release.
 * Returns whether the target block was armed (`.group-drop-target`) at release time.
 */
async function dragInto(page, srcId, targetSelector, holdMs = DWELL_MS + 250) {
  // A re-render between the box read and the pointer move (a resumed row re-appearing, a group head
  // moving) shifts the rects and the pointer can land off the band. That is a test-harness flake, not a
  // product decision, so the gesture is attempted twice and the LAST verdict is reported -- if the
  // gesture is genuinely refused (canStart/acceptsInto) the retry reports the same armed=false.
  const attempt = async () => {
    const src = page.locator(`#session-list .session-item[data-session-id="${srcId}"] .label`).first();
    const dst = page.locator(targetSelector).first();
    const sb = await boxOf(src, `the drag source row for ${srcId}`);
    const db = await boxOf(dst, `the drop target ${targetSelector}`);
    await page.mouse.move(sb.x + sb.width / 2, sb.y + sb.height / 2);
    await page.mouse.down();
    // Several steps so the 4 px activation threshold is crossed and updateSlot() re-reads the rects.
    await page.mouse.move(db.x + Math.min(12, db.width / 2), db.y + db.height / 2, { steps: 8 });
    await page.waitForTimeout(holdMs);
    const armed = await page.evaluate((sel) => {
      const el = document.querySelector(sel);
      return !!(el && el.classList.contains('group-drop-target'));
    }, targetSelector);
    await page.mouse.up();
    await page.waitForTimeout(600);
    return armed;
  };
  const first = await attempt();
  if (first) return true;
  await page.waitForTimeout(400);
  return attempt();
}

/** Every group id the server currently holds. Used to name the group a real drag just created. */
async function groupIds(page) {
  const { body } = await apiGet(page, '/api/session-groups');
  return ((body && Array.isArray(body.groups)) ? body.groups : []).map((g) => g && g.id).filter(Boolean);
}

/**
 * The real drag-create. Drags `srcId` onto `dstId`'s plain row and returns the id of the group
 * the drag created (diffed from the server's own group list, so nothing is assumed about ids).
 */
async function dragCreateOntoRow(page, srcId, dstId) {
  const before = await groupIds(page);
  const armed = await dragInto(page, srcId, `#session-list .session-group[data-session-id="${dstId}"]`);
  const after = await groupIds(page);
  return { armed: armed, id: after.find((id) => !before.includes(id)) || null, before: before, after: after };
}

/** Is this Recent row starred (it draws its own ★ as a draggable handle)? */
async function recentRowStarred(page, id) {
  return await page.evaluate((sid) => {
    const row = document.querySelector(`#recent-session-list .recent-item[data-session-id="${sid}"]`);
    return !!(row && row.classList.contains('pinned') && row.querySelector('.pin-icon[draggable="true"]'));
  }, id);
}

/**
 * Star a RECENT row the way the UI does -- right-click the row (its own `oncontextmenu`
 * calls public/js/core/session-group-menu.js#openRecentRowMenu) and click that menu's FIRST item,
 * "Star" (`recentItemsHtml` -> `toggleStar` -> the page's own `togglePinSession` -> POST
 * /api/session/star + ui_pinned_sessions). The Active row's pin button cannot do this: it is a
 * different flag (the lifecycle pin, POST /api/sessions/<id>/pin -- public/js/session-pin.js). The menu
 * is closed through the module's own entry point afterwards so it is never left sitting over the ★ the
 * ★-drag aims at. Returns whether the row is starred.
 */
async function starRecentRow(page, id) {
  const row = page.locator(`#recent-session-list .recent-item[data-session-id="${id}"]`).first();
  const star = page.locator('#session-group-context-menu .ctx-item').first();
  // No separate scrollIntoViewIfNeeded: the Recent list repaints on every data frame
  // (renderRecentSessions assigns innerHTML), and a row replaced mid-scroll makes that call throw
  // "Element is not attached to the DOM". The click scrolls the row into view itself and re-resolves
  // the locator when the row is replaced.
  await row.click({ button: 'right', timeout: HANG_GUARD_MS });
  await star.waitFor({ state: 'visible', timeout: HANG_GUARD_MS });
  await star.click({ timeout: HANG_GUARD_MS });
  await page.evaluate(() => {
    const api = window.CTMSessionGroupMenu;
    if (api && typeof api.closeMenus === 'function') api.closeMenus();
  });
  // The list repaints under the gesture, so "did it take?" is read off the LIVE row a bounded number of
  // times -- a work counter, never a shorter wait deadline, and never a sleep as a verdict:
  // the caller's own assertion is what decides.
  for (let poll = 0; poll < 10; poll += 1) {
    if (await recentRowStarred(page, id)) return true;
    await page.waitForTimeout(200);
  }
  return false;
}

/**
 * In the browser: drag one starred row's ★ onto another's ★ -- the native HTML5 pin
 * reorder, whose handlers now live on the ★ itself. Returns the pin order the page persisted
 * (`PUT /api/settings {ui_pinned_sessions}`, captured by this file), or null when the gesture persisted
 * nothing (a repaint can drop a native drag; the caller retries it).
 */
async function dragStarOnto(page, srcId, dstId, puts) {
  const before = puts.length;
  const src = page.locator(`#recent-session-list .recent-item[data-session-id="${srcId}"] .pin-icon`).first();
  const dst = page.locator(`#recent-session-list .recent-item[data-session-id="${dstId}"] .pin-icon`).first();
  await dst.scrollIntoViewIfNeeded({ timeout: HANG_GUARD_MS }).catch(() => { /* expected: the list repainted under the scroll */ });
  await src.dragTo(dst, { timeout: HANG_GUARD_MS });
  // Same work-counter rule as `starRecentRow`: the write is synchronous inside the drop handler, so this
  // only has to let the request leave the browser.
  for (let poll = 0; poll < 10; poll += 1) {
    if (puts.length > before) return puts[puts.length - 1];
    await page.waitForTimeout(200);
  }
  return null;
}

/**
 * The RECENT list's own row-body group drag (public/js/core/recent-group-drag.js). The
 * press lands on the source row's TITLE -- never its ★, which is the pin-reorder handle and is in
 * `ignoreSelector` -- then crosses the 4 px threshold into the target row's MIDDLE band and holds past
 * the 450 ms dwell. The move's X is the row's horizontal middle so the pointer is over the row BODY, not
 * over the ★ at its left edge. Returns whether the target row was armed at release time.
 */
async function dragRecentInto(page, srcId, dstId, holdMs = DWELL_MS + 250) {
  const dstSel = `#recent-session-list .recent-item[data-session-id="${dstId}"]`;
  const srcSel = `#recent-session-list .recent-item[data-session-id="${srcId}"] .recent-msg-text`;
  // The Recent list is repainted by EVERY data frame (public/index.html#renderRecentSessions assigns
  // `innerHTML`), so a node resolved before the gesture can be detached by the next action, and a
  // repaint mid-gesture moves the rows under a stationary pointer. Neither is a product decision, so --
  // exactly like `dragInto` above -- the gesture is attempted twice and the LAST verdict is reported.
  const attempt = async () => {
    try {
      const src = page.locator(srcSel).first();
      const dst = page.locator(dstSel).first();
      await dst.scrollIntoViewIfNeeded({ timeout: HANG_GUARD_MS });
      const sb = await src.boundingBox();
      const db = await dst.boundingBox();
      if (!sb || !db) return false;
      await page.mouse.move(sb.x + sb.width / 2, sb.y + sb.height / 2);
      await page.mouse.down();
      // Several steps so the 4 px activation threshold is crossed and updateSlot() re-reads the rects.
      await page.mouse.move(db.x + db.width / 2, db.y + db.height / 2, { steps: 8 });
      // Hold until the dwell has armed the target -- the band is recomputed from LIVE layout on every
      // repaint (the controller's own refresh()) -- and release only once armed, because an unarmed
      // release is not a drop. A genuinely refused target never arms, so this runs to its deadline and
      // reports armed=false.
      const deadline = Date.now() + holdMs + 1200;
      let armed = false;
      for (;;) {
        armed = await page.evaluate((sel) => {
          const el = document.querySelector(sel);
          return !!(el && el.classList.contains('group-drop-target'));
        }, dstSel);
        if (armed || Date.now() >= deadline) break;
        await page.waitForTimeout(100);
      }
      await page.mouse.up();
      await page.waitForTimeout(600);
      return armed;
    } catch {
      // expected: the list repainted under the gesture (a detached node); the second attempt re-resolves
      await page.mouse.up().catch(() => { /* expected: nothing is held down when the gesture never started */ });
      return false;
    }
  };
  const first = await attempt();
  if (first) return true;
  await page.waitForTimeout(400);
  return attempt();
}

// --- the test ------------------------------------------------------------------------------------

test('session-groups flow (drag, rename, pin, close, Recent, resume, Undo, phone)', async (t) => {
  const missing = chromiumMissingReason();
  if (missing) { t.skip(`playwright chromium unavailable — ${missing}`); return; }

  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'session-groups'));
  const cwds = [];
  let server = null;
  let browser = null;
  const steps = new Steps((line) => console.log(line));

  t.after(async () => {
    if (browser) await browser.close().catch(() => { /* expected: a failed run may already be closed */ });
    if (server) await server.stop().catch(() => { /* expected: stop() is idempotent */ });
    fs.rmSync(dataDir, { recursive: true, force: true });
    for (const dir of cwds) fs.rmSync(dir, { recursive: true, force: true });
  });

  server = await startServer({ dataDir });
  const playwright = require('playwright');
  browser = await playwright.chromium.launch({ headless: true });
  const page = await browser.newPage({ viewport: DESKTOP_VIEWPORT });
  steps.page = page;
  const consoleErrors = [];
  page.on('console', (m) => { if (m.type() === 'error') consoleErrors.push(m.text()); });
  page.on('pageerror', (e) => consoleErrors.push('pageerror: ' + String(e && e.message)));
  // Every group write, so a failing step can quote its request/response verbatim.
  const apiCalls = [];
  page.on('response', async (res) => {
    const url = res.url();
    if (!url.includes('/api/session-groups')) return;
    let body = '';
    try { body = (await res.text()).slice(0, 300); } catch { /* expected: a failed read has no body to quote */ }
    apiCalls.push({ status: res.status(), method: res.request().method(), url: url.split('?')[0], body });
    // A 2xx group write is expected noise; a refusal is the evidence a failing step quotes.
    if (res.status() >= 400) console.log(`    [api-refused] ${res.request().method()} ${url.split('?')[0]} -> ${res.status()} ${body}`);
  });
  // the ★ pin reorder persists through `savePinnedSessions` -> PUT /api/settings
  // {ui_pinned_sessions: [...]} (public/index.html#savePrefs). The pref's ORDER is the only place the
  // manual pin order is observable (the Recent sort is "newest", where stars are decoration), so the
  // bodies are captured and the ★ step asserts the order it actually sent.
  const pinnedPrefPuts = [];
  page.on('request', (req) => {
    if (req.method() !== 'PUT' || !req.url().includes('/api/settings')) return;
    let body = null;
    try { body = JSON.parse(req.postData() || 'null'); } catch { /* expected: a non-JSON body is not a pref write */ }
    if (body && Array.isArray(body.ui_pinned_sessions)) pinnedPrefPuts.push(body.ui_pinned_sessions);
  });

  await page.goto(server.url, { waitUntil: 'domcontentloaded', timeout: HANG_GUARD_MS });
  await waitForWs(page);

  // Six cheap shell sessions, each in its own dir so no cwd-conflict toast pollutes the run.
  const mkCwd = (name) => { const d = path.join(os.tmpdir(), `sg-${name}-${process.pid}`); fs.mkdirSync(d, { recursive: true }); cwds.push(d); return d; };
  const A = await createShellSession(page, 'SG A', mkCwd('a'));
  const B = await createShellSession(page, 'SG B', mkCwd('b'));
  const C = await createShellSession(page, 'SG C', mkCwd('c'));
  const D = await createShellSession(page, 'SG D', mkCwd('d'));
  const E = await createShellSession(page, 'SG E', mkCwd('e'));
  const F = await createShellSession(page, 'SG F', mkCwd('f'));
  await page.waitForFunction(
    (ids) => ids.every((id) => document.querySelector(`#session-list .session-item[data-session-id="${id}"]`)),
    [A, B, C, D, E, F], { timeout: HANG_GUARD_MS },
  );
  console.log(`[setup] sessions ${JSON.stringify({ A, B, C, D, E, F })}`);

  const groupSel = (gid) => `#session-list .session-group[data-group-id="${gid}"]`;

  // ── step 1: drag A onto B (middle band, past the 450 ms dwell) ─────────────────────────────
  let g1 = null;
  await steps.run('drag-a-onto-b-creates-group-in-rename-mode', async () => {
    const created = await dragCreateOntoRow(page, A, B);
    const heads = await page.evaluate(() => Array.from(document.querySelectorAll('#session-list .group-head[data-group-id]')).map((h) => h.getAttribute('data-group-id')));
    if (!created.id) {
      const calls = apiCalls.filter((c) => c.method === 'POST').map((c) => `${c.method} ${c.url} -> ${c.status} ${c.body}`);
      throw new Error(`no group was created by the drag (armed=${created.armed}, heads=${JSON.stringify(heads)}); POST /api/session-groups calls: ${JSON.stringify(calls)}`);
    }
    g1 = await groupById(page, created.id);
    assert.equal(g1.name, 'SG B', `the group is named after the target (got ${JSON.stringify(g1.name)})`);
    await waitFor(() => page.evaluate(() => !!document.querySelector('#session-list .group-name-input')),
      { label: 'the new head opened its rename editor' });
    const editing = await page.evaluate(() => {
      const input = document.querySelector('#session-list .group-name-input');
      return input ? { value: input.value, focused: document.activeElement === input } : null;
    });
    assert.ok(editing, 'the created head renders the rename editor');
    return `group ${g1.id} "${g1.name}" with ${g1.members.length} members, rename editor value=${JSON.stringify(editing.value)} focused=${editing.focused}`;
  });

  // ── step 2: rename via the editor + Enter ──────────────────────────────────────────────────
  await steps.run('rename-group-by-typing-and-enter', async () => {
    await page.evaluate((gid) => window.startGroupNameEdit(gid, { selectAll: true }), g1.id);
    const input = page.locator('#session-list .group-name-input').first();
    await input.waitFor({ state: 'visible' });
    await input.fill('Team Alpha');
    // The rename is applied OPTIMISTICALLY: session-group-actions.js#_writeGroup stamps the page's own
    // model and re-renders BEFORE its PUT resolves, so the model read below already shows 'Team Alpha'
    // while the server can still be holding the old name. Waiting only on the model therefore does not
    // order the subsequent GET after the write -- under load the GET can be answered first, so the client
    // shows the new name while GET /api/session-groups still returns the old one. Wait on the write
    // ITSELF -- armed BEFORE Enter, so its response can never be
    // missed -- and assert that PUT, which the server answers only after the store update resolves.
    const renamed = page.waitForResponse((res) => res.request().method() === 'PUT'
      && res.url().includes(`/api/session-groups/${encodeURIComponent(g1.id)}`), { timeout: HANG_GUARD_MS });
    await input.press('Enter');
    const res = await renamed;
    assert.equal(res.status(), 200, `the rename PUT succeeded (got ${res.status()})`);
    const putBody = await res.json().catch(() => null);
    assert.equal(putBody && putBody.group && putBody.group.name, 'Team Alpha',
      `the rename PUT stored the new name (got ${JSON.stringify(putBody && putBody.group && putBody.group.name)})`);
    await waitFor(async () => (await page.evaluate((gid) => {
      const g = window.CTMSessionGroupActions.groupModel(gid);
      return g ? g.name : null;
    }, g1.id)) === 'Team Alpha', { label: 'group rename' });
    const server = await groupById(page, g1.id);
    assert.equal(server.name, 'Team Alpha', `the server kept the new name (got ${JSON.stringify(server && server.name)})`);
    return `renamed to "${server.name}" (PUT /api/session-groups/${g1.id})`;
  });

  // ── step 3: drag C into the group ─────────────────────────────────────────────────────────
  await steps.run('drag-c-into-the-group', async () => {
    const armed = await dragInto(page, C, groupSel(g1.id));
    await waitFor(async () => (await domGroupMemberIds(page, g1.id)).includes(C), { label: 'C joined the group' });
    const g = await groupById(page, g1.id);
    assert.equal(g.members.length, 3, `the group holds 3 members (got ${g.members.length})`);
    return `armed=${armed}; group now has ${g.members.length} members (C joined via drag → POST /api/session-groups/${g1.id}/members)`;
  });

  // ── step 4: pin the group ─────────────────────────────────────────────────────────────────
  await steps.run('pin-the-group', async () => {
    await page.locator(`${groupSel(g1.id)} [data-group-pin]`).first().click();
    await waitFor(async () => {
      const g = await groupById(page, g1.id);
      return !!(g && g.pinned === true);
    }, { label: 'group pinned' });
    const pressed = await page.locator(`${groupSel(g1.id)} [data-group-pin]`).first().getAttribute('aria-pressed');
    return `group pinned (aria-pressed=${pressed}); PUT /api/session-groups/${g1.id} {pinned:true}`;
  });

  // ── step 5: close the group (confirm "close") ─────────────────────────────────────────────
  await steps.run('close-group-with-running-member-confirm', async () => {
    await page.locator(`${groupSel(g1.id)} [data-group-close]`).first().click();
    const dialog = page.locator('.program-close-dialog');
    await dialog.waitFor({ state: 'visible' });
    const title = ((await dialog.locator('.program-close-title').textContent()) || '').trim();
    const primaryLabel = ((await dialog.locator('.program-close-primary').textContent()) || '').trim();
    // with the client's own running set empty the close is sent unconfirmed, and the server's 409
    // `group_members_running` re-asks once with ITS list -- so answer every re-ask, exactly as the owner
    // would, instead of assuming one click ends it.
    let asked = 0;
    for (let i = 0; i < 4; i += 1) {
      if (!(await dialog.count())) break;
      asked += 1;
      await dialog.locator('.program-close-primary').click();
      await page.waitForTimeout(700);
    }
    // "A group appears in Active iff at least one member is live". The close kills every local live
    // member (the group row itself lives on -- it is the Recent record, and resuming a member brings it
    // back), so the observable end state is "the head left the Active list and none of its members is an
    // active row" -- NOT "the group vanished from GET /api/session-groups".
    await waitFor(async () => await page.evaluate((gid) => {
      return !document.querySelector(`#session-list .group-head[data-group-id="${gid}"]`);
    }, g1.id), { label: 'the group left the Active list' }).catch(async (err) => {
      const state = await page.evaluate((gid) => ({
        dialogs: document.querySelectorAll('.program-close-dialog').length,
        dialogTitle: (document.querySelector('.program-close-title') || {}).textContent || null,
        activeRows: Array.from(document.querySelectorAll('#session-list .session-item[data-session-id]')).map((e) => e.getAttribute('data-session-id')),
        heads: Array.from(document.querySelectorAll('#session-list .group-head[data-group-id]')).map((e) => e.getAttribute('data-group-id')),
      }), g1.id);
      throw new Error(`${err.message}; dialogs=${state.dialogs} title=${JSON.stringify(state.dialogTitle)} activeRows=${JSON.stringify(state.activeRows)} heads=${JSON.stringify(state.heads)} api=${JSON.stringify(apiCalls.filter((c) => /close/.test(c.url)))}`);
    });
    const stillActive = await domGroupMemberIds(page, g1.id);
    if (stillActive.length) throw new Error(`the group head is gone but ${stillActive.length} of its members are still active rows: ${JSON.stringify(stillActive)}`);
    const closeCalls = apiCalls.filter((c) => /\/close$/.test(c.url)).map((c) => `${c.method} ${c.url} -> ${c.status} ${c.body}`);
    return `dialog "${title}" → clicked "${primaryLabel}" ${asked}x; the group left Active; close calls: ${JSON.stringify(closeCalls)}`;
  });

  // ── step 6: the group appears in Recent ───────────────────────────────────────────────────
  await steps.run('group-appears-in-recent', async () => {
    await waitFor(async () => await page.evaluate((gid) => {
      const det = document.querySelector(`#recent-session-list .recent-group[data-group-id="${gid}"]`);
      return !!(det && det.querySelector('.recent-group-name'));
    }, g1.id), { label: 'recent group' });
    const info = await page.evaluate((gid) => {
      const det = document.querySelector(`#recent-session-list .recent-group[data-group-id="${gid}"]`);
      const rows = Array.from(det.querySelectorAll('.recent-item[data-session-id]')).map((r) => r.getAttribute('data-session-id'));
      return { name: det.querySelector('.recent-group-name').textContent.trim(), open: det.open, rows };
    }, g1.id);
    assert.equal(info.name, 'Team Alpha', `the Recent group keeps the name (got ${JSON.stringify(info.name)})`);
    assert.ok(info.rows.length >= 1, `the Recent group holds its closed members (got ${info.rows.length})`);
    return `<details class="recent-group" data-group-id="${g1.id}> name="${info.name}" open=${info.open} rows=${JSON.stringify(info.rows)}`;
  });

  // ── step 7: resume one member from Recent ─────────────────────────────────────────────────
  await steps.run('resume-a-member-from-recent', async () => {
    const recentRowId = await page.evaluate((gid) => {
      const det = document.querySelector(`#recent-session-list .recent-group[data-group-id="${gid}"]`);
      const row = det && det.querySelector('.recent-item[data-session-id]');
      return row ? row.getAttribute('data-session-id') : null;
    }, g1.id);
    if (!recentRowId) throw new Error('the Recent group has no member row to resume');
    await page.locator(`#recent-session-list .recent-item[data-session-id="${recentRowId}"]`).first().click();
    const resume = page.getByRole('button', { name: 'Resume' }).first();
    await resume.waitFor({ state: 'visible' });
    await resume.click();
    await waitFor(async () => {
      const members = await domGroupMemberIds(page, g1.id);
      return members.includes(recentRowId);
    }, { label: 'resumed member back in Active' });
    return `resumed ${recentRowId} → the group is back in Active with it `;
  });

  // ── step 8: a fresh group + Undo on the toast ─────────────────────────────────────────────
  await steps.run('fresh-group-undo-on-toast', async () => {
    // The step is to create a FRESH group by drag and press Undo. The real drag-create is the
    // writer now (step 01 proved the collection route), so the toast's create branch and its dissolving
    // Undo are exercised end to end -- no join-branch stand-in.
    const created = await dragCreateOntoRow(page, E, D);
    if (!created.id) {
      throw new Error(`the drag did not create a fresh group (armed=${created.armed}); POST calls: ${JSON.stringify(apiCalls.filter((c) => c.method === 'POST').map((c) => `${c.method} ${c.url} -> ${c.status}`))}`);
    }
    const fresh = created.id;
    const freshGroup = await groupById(page, fresh);
    assert.ok(freshGroup, `the fresh group is on the server (${fresh})`);
    assert.equal(freshGroup.members.length, 2, `the fresh group holds both dragged rows (got ${freshGroup.members.length})`);
    const toast = page.locator('#toast-container [data-toast-key="session-group-undo"]').first();
    await toast.waitFor({ state: 'visible' });
    const text = ((await toast.textContent()) || '').trim();
    await toast.click();
    await waitFor(async () => !(await groupIds(page)).includes(fresh), { label: 'Undo dissolved the created group' });
    await waitFor(async () => await page.evaluate((ids) => ids.every((id) => {
      const row = window._ctmState.sessions.get(id);
      return !(row && row.meta && row.meta.group);
    }), [D, E]), { label: 'both rows left the group' });
    return `drag-created ${fresh} (${freshGroup.members.length} members) → toast "${text.replace(/\s+/g, ' ').slice(0, 80)}" → Undo dissolved it (D and E ungrouped) (armed=${created.armed})`;
  });

  // ── a pinned session dragged into a group ────────────────────────────────────────────────
  await steps.run('pinned-session-dragged-into-group', async () => {
    // The group is created by the real drag too (no API seed anywhere in this flow): drag D onto E.
    const created = await dragCreateOntoRow(page, D, E);
    if (!created.id) throw new Error(`the drag did not create the group to pin (armed=${created.armed})`);
    const g2 = created.id;
    const g2Created = await groupById(page, g2);
    assert.equal(g2Created.members.length, 2, `the drag-created group holds both rows (got ${g2Created.members.length})`);
    // Pin F on its own row first.
    await page.locator(`#session-list .session-item[data-session-id="${F}"] [data-session-pin]`).first().click();
    await waitFor(async () => await page.evaluate((id) => {
      const s = window._ctmState.sessions.get(id);
      return !!(s && s.meta && (s.meta.lifecyclePinned || s.meta.lifecycle_pinned));
    }, F), { label: 'F pinned' });
    const pinBeforeDrag = await page.locator(`#session-list .session-item[data-session-id="${F}"] [data-session-pin]`).count();
    assert.ok(pinBeforeDrag >= 1, `F's own row draws its pin control before the drag (got ${pinBeforeDrag})`);
    // Now drag the pinned F into the group.
    await dragInto(page, F, groupSel(g2));
    await waitFor(async () => {
      const g = await groupById(page, g2);
      return !!(g && g.pinned === true && g.members.some((m) => m.ctmSessionId === F));
    }, { label: 'g2 pinned with F inside' });
    const g = await groupById(page, g2);
    const pinAfterDrag = await page.locator(`#session-list .session-item[data-session-id="${F}"] [data-session-pin]`).count();
    assert.equal(pinAfterDrag, 0, `F's row draws no pin button once it is a member (got ${pinAfterDrag})`);
    return `drag-created ${g2}; F pinned before the drag (pin buttons=${pinBeforeDrag}) → group ${g2} pinned=${g.pinned} with F inside, F's row pin buttons=${pinAfterDrag}`;
  });

  // ── a RECENT row is a group-drag source, and the ★ still reorders the pins ─────────
  // Two FRESH sessions, so nothing here can move the groups the steps above own: they are live, so they
  // are drawn in Recent as plain unstarred root rows, and the drag is a real `page.mouse` gesture on the
  // Recent list -- the very path public/js/core/recent-group-drag.js added.
  await steps.run('recent-row-body-drag-creates-a-group-in-recent', async () => {
    const G = await createShellSession(page, 'SG G', mkCwd('g'));
    const H = await createShellSession(page, 'SG H', mkCwd('h'));
    await waitFor(async () => await page.evaluate((ids) => ids.every((id) => {
      const row = document.querySelector(`#recent-session-list .recent-item[data-session-id="${id}"]`);
      return !!(row && !row.classList.contains('pinned') && !row.hasAttribute('data-group-id'));
    }), [G, H]), { label: 'both rows are drawn in Recent as unstarred root rows' });

    const before = await groupIds(page);
    const armed = await dragRecentInto(page, G, H);
    const after = await groupIds(page);
    const fresh = after.find((id) => !before.includes(id)) || null;
    if (!fresh) {
      const posts = apiCalls.filter((c) => c.method === 'POST').map((c) => `${c.url} -> ${c.status} ${c.body}`);
      throw new Error(`dragging the Recent row ${G} onto ${H} created nothing (armed=${armed}, before=${JSON.stringify(before)}, after=${JSON.stringify(after)}); POST calls: ${JSON.stringify(posts)}`);
    }
    assert.ok(armed, 'the target Recent row carried.group-drop-target at release (the dwell armed it)');
    const g = await groupById(page, fresh);
    const members = (g.members || []).map((m) => m.ctmSessionId).sort();
    assert.deepEqual(members, [G, H].sort(), `the group holds both Recent rows (got ${JSON.stringify(members)})`);
    const posted = apiCalls.filter((c) => c.method === 'POST' && /\/api\/session-groups$/.test(c.url));
    assert.ok(posted.length >= 1, 'the Recent drag POSTed the create');
    assert.ok(posted.every((c) => c.status >= 200 && c.status < 300),
      `the create was accepted (got ${JSON.stringify(posted.map((c) => c.status))})`);

    // The Recent list draws the group it just created, with both rows inside it.
    await waitFor(async () => await page.evaluate((gid) => {
      const det = document.querySelector(`#recent-session-list .recent-group[data-group-id="${gid}"]`);
      return !!(det && det.querySelectorAll('.recent-item[data-session-id]').length >= 2);
    }, fresh), { label: 'the Recent list draws the new group' });
    const drawn = await page.evaluate((gid) => {
      const det = document.querySelector(`#recent-session-list .recent-group[data-group-id="${gid}"]`);
      return {
        rows: Array.from(det.querySelectorAll('.recent-item[data-session-id]')).map((r) => r.getAttribute('data-session-id')),
        summary: !!det.querySelector('summary'),
        open: det.open,
      };
    }, fresh);
    return `Recent ${G} → ${H}: armed=${armed}, created ${fresh} (${JSON.stringify(drawn.rows)}), POST /api/session-groups -> ${posted.map((c) => c.status).join(',')}, drawn in Recent (summary=${drawn.summary}, open=${drawn.open})`;
  });

  // ── the ★ is still the pin-reorder handle, and it never arms the group drag ──
  // moved the row's native HTML5 drag attributes OFF the row and ONTO its `★` span, so the reorder
  // is driven from the ★ of a STARRED row -- and a press on a starred row's BODY is the group drag's,
  // never this one. Two FRESH sessions keep this step independent of the group the step above created
  // (a group member row is not a plain Recent root, and its ★ drag reads the same pin pref); they are
  // starred through the Recent row's own right-click menu ("Star" -> the page's `togglePinSession` ->
  // POST /api/session/star). The Active row's pin button would NOT do it: that is a different flag
  // (the lifecycle pin, POST /api/sessions/<id>/pin -- public/js/session-pin.js).
  await steps.run('recent-star-still-reorders-the-pin-list', async () => {
    const I = await createShellSession(page, 'SG I', mkCwd('i'));
    const J = await createShellSession(page, 'SG J', mkCwd('j'));
    await waitFor(async () => await page.evaluate((ids) => ids.every((id) => {
      const row = document.querySelector(`#recent-session-list .recent-item[data-session-id="${id}"]`);
      return !!(row && !row.classList.contains('pinned') && !row.hasAttribute('data-group-id'));
    }), [I, J]), { label: 'both fresh rows are drawn in Recent as unstarred roots' });

    // Star I first, then J: `togglePinSession` APPENDS, so the pin order ends `[..., I, J]` and the ★
    // drag of I onto J must land I directly AFTER J (`pinDrop` splices I out and back in at J's index).
    for (const id of [I, J]) {
      assert.ok(await starRecentRow(page, id),
        `${id}'s Recent row is starred, with a draggable ★ (right-click → "Star")`);
    }
    // The page's own pin order is the "before" evidence: `pinnedSessionIds` is a top-level binding of
    // public/index.html, read here (never written) so the assertion below can name the transition.
    const pinnedBefore = await page.evaluate(() => (typeof pinnedSessionIds === 'undefined' ? null : pinnedSessionIds.slice()));
    assert.ok(Array.isArray(pinnedBefore) && pinnedBefore.indexOf(I) + 1 === pinnedBefore.indexOf(J),
      `precondition: ${I} is starred directly before ${J} (page pin order ${JSON.stringify(pinnedBefore)})`);

    const groupsBefore = await groupIds(page);
    // The pin handlers live on the ★ itself now, so the ★ is what must be dropped ON. The list
    // repaints under the gesture, so it is attempted twice (the same idiom `dragInto` uses).
    let saved = await dragStarOnto(page, I, J, pinnedPrefPuts);
    if (!saved) saved = await dragStarOnto(page, I, J, pinnedPrefPuts);
    assert.ok(Array.isArray(saved), `dragging ${I}'s ★ onto ${J}'s ★ persisted a pin order (PUT /api/settings {ui_pinned_sessions})`);
    const iI = saved.indexOf(I);
    const iJ = saved.indexOf(J);
    assert.ok(iI >= 0 && iJ >= 0, `both starred rows are in the saved order (${JSON.stringify(saved)})`);
    assert.equal(iI, iJ + 1, `dragging ${I}'s ★ onto ${J} put ${I} directly after it (got ${JSON.stringify(saved)})`);
    const armedAfter = await page.evaluate(() => document.querySelectorAll('#recent-session-list .group-drop-target').length);
    assert.equal(armedAfter, 0, 'the ★ gesture never armed a group target (.pin-icon is ignored)');
    assert.deepEqual(await groupIds(page), groupsBefore, 'and it created no group');
    return `★ drag ${I} → ${J}: pin order ${JSON.stringify(pinnedBefore)} → ${JSON.stringify(saved)} (${I} now at ${iI}, ${J} at ${iJ}); no group created, no row armed`;
  });

  // ── Phone: /m/ at 390x844, Home shows the group head, row ⋯ sheet ────────────────────────
  // `Steps.run` takes its screenshot of `steps.page` AFTER `fn()` resolves, so the
  // phone page must outlive the callback — closing it inside a `finally` captured the desktop list.
  // The page is opened here, handed to the recorder for the shot, and closed once the step is over.
  let phone = null;
  await steps.run('phone-home-shows-group-and-row-sheet', async () => {
    phone = await browser.newPage({ viewport: PHONE_VIEWPORT });
    steps.page = phone;
    // Every phone console error, page error and failed/refused request, so the readiness gate below
    // names WHY it gave up rather than only quoting the Home's text (the failure text left the
    // cause unknown, which is why it was reported as "no wait-shape can fix this").
    const phoneProblems = [];
    phone.on('console', (m) => { if (m.type() === 'error') phoneProblems.push(`console: ${m.text()}`); });
    phone.on('pageerror', (e) => phoneProblems.push(`pageerror: ${String(e && e.message)}`));
    phone.on('requestfailed', (r) => phoneProblems.push(`requestfailed ${r.method()} ${r.url().split('?')[0]} ${r.failure() ? r.failure().errorText : ''}`));
    phone.on('response', (r) => { if (r.status() >= 400) phoneProblems.push(`http ${r.status()} ${r.request().method()} ${r.url().split('?')[0]}`); });
    await phone.goto(`${server.url}/m/`, { waitUntil: 'domcontentloaded', timeout: HANG_GUARD_MS });
    // The readiness condition is the very thing this step asserts: the phone Home's group head
    // (`<details class="phone-group" data-group-id>` inside `#status-content`). The fixed
    // `waitForTimeout(4000)` this replaces reported an app that was still connecting ("Syncing") as a missing head; the bound is the file's own hang guard, never a literal deadline.
    // The app's `privateStateSnapshot().ready` is deliberately NOT part of the condition: it is only
    // the private LEASE attaching -- a state boot passes through early and can retire again -- so a
    // gate that requires it can outlive the very head the step needs.
    const groupHeadSel = '#status-content [data-group-id]';
    let gateFailure = null;
    try {
      await phone.waitForFunction((sel) => !!document.querySelector(sel), groupHeadSel, { timeout: HANG_GUARD_MS });
    } catch (err) {
      gateFailure = err; // RETHROW below: the failure carries the phone's own console/network evidence
    }
    const state = await phone.evaluate(() => {
      const snap = window.__CTM_MOBILE_TEST__ && window.__CTM_MOBILE_TEST__.privateStateSnapshot ? window.__CTM_MOBILE_TEST__.privateStateSnapshot() : null;
      return {
        ready: !!(snap && snap.ready),
        sessions: snap ? (snap.sessionCount || (Array.isArray(snap.sessions) ? snap.sessions.length : null)) : null,
        groupHeads: Array.from(document.querySelectorAll('#status-content [data-group-id], #status-content .group-head, #status-content [data-group-close]')).map((e) => ({ tag: e.tagName, cls: e.className, id: e.getAttribute('data-group-id') })),
        text: (document.body.innerText || '').slice(0, 300),
      };
    });
    const bodyText = state.text.replace(/\s+/g, ' ');
    if (gateFailure) {
      throw new Error(`${groupHeadSel} never appeared within the hang guard: ${gateFailure.message}; the phone Home says: ${bodyText}; phone console/network: ${JSON.stringify(phoneProblems.slice(-10))}`);
    }
    const g2Head = await phone.evaluate((sel) => {
      const el = document.querySelector(sel);
      return el ? { cls: el.className, text: (el.textContent || '').trim().slice(0, 60) } : null;
    }, groupHeadSel);
    if (!g2Head) throw new Error(`no group head on the phone Home (phone says: ${bodyText}; phone console/network: ${JSON.stringify(phoneProblems.slice(-10))})`);
    // Group heads stay collapsed by default, so the head drawn above is a
    // COLLAPSED `<details class="phone-group">` and its member rows have no layout yet. The row's ⋯
    // control is only reachable after the user opens the group, so this step does exactly that -- a real
    // click on the head's own `<summary>`, the gesture the page's capturing `toggle` listener records.
    const dotsSel = '[data-phone-session-more]';
    const opened = await expandPhoneGroupHolding(phone, dotsSel, HANG_GUARD_MS);
    // The row's OWN sheet, addressed the way the phone addresses it. `data-phone-session-more` is an
    // ATTRIBUTE on the row `<article>` itself (public/m/session-row.js) -- a phone row carries at most
    // one action plus (when ungrouped) its pin, and never a ⋯ button -- and the door that reads it opens
    // the per-session sheet on a LONG PRESS (public/m/session-groups.js#_installDoor: `contextmenu`, or
    // a ~500 ms pointer hold ending in a click it swallows). The previous union selector's `.first()` was
    // satisfied by the first `button` inside ANY `[data-open-session]` row -- in a group that is the
    // row's pin or its Wake button -- and a Wake button inside a `<details class="phone-program">` that
    // is still closed has no layout at all, so Playwright spent the whole hang guard on an invisible node
    // (`element is not visible`). Scope to the row inside the group this
    // step just opened, press it the way the door listens, and WAIT for the sheet the door's own handler
    // unhides instead of sleeping a fixed 800 ms over it.
    // The id the helper clicked, so the row (and a failure below) is the same group the helper opened.
    const openedGroupId = (opened.match(/grp_[0-9a-f]+/) || [null])[0];
    const groupScope = openedGroupId ? `[data-group-id=${JSON.stringify(openedGroupId)}]` : '[open]';
    const row = phone.locator(`#status-content details.phone-group${groupScope} ${dotsSel}`).first();
    try {
      await row.waitFor({ state: 'attached', timeout: HANG_GUARD_MS });
    } catch (err) {
      throw new Error(`no ${dotsSel} row inside the phone group this step just opened: ${err.message}; state=${await phoneDisclosureReport('no-row-in-the-open-group', phone, openedGroupId)}`);
    }
    // `.session-main` is the row's text column: a press there can never land on the row's action or pin
    // (`button`/`a`), which `_doorRow` refuses, so the press is the one the row's own door claims.
    const rowTitle = ((await row.locator('.session-title').first().textContent()) || '').trim();
    assert.ok(rowTitle, `the phone group step 12 opened holds a row whose title is empty (${dotsSel})`);
    await row.locator('.session-main').first().click({ button: 'right', timeout: HANG_GUARD_MS });
    // The door's own handler (`public/m/session-groups.js#showSheet`) unhides `#phone-group-sheet` only
    // after `openSessionSheet` found this row's card, so the wait IS the assertion that the sheet the
    // press asked for is up -- a fixed sleep would have read whatever was on screen 800 ms later.
    try {
      await phone.waitForFunction((id) => {
        const el = document.getElementById(id);
        return !!el && el.hidden === false;
      }, 'phone-group-sheet', { timeout: HANG_GUARD_MS });
    } catch (err) {
      throw new Error(`the row sheet never opened: ${err.message}; state=${await phoneDisclosureReport('row-sheet-never-opened', phone, openedGroupId)}`);
    }
    const sheet = await phone.evaluate(() => {
      const visible = Array.from(document.querySelectorAll('[role="dialog"], .sheet, .mobile-sheet, .action-sheet, #detail-view')).filter((e) => e.offsetParent !== null);
      const title = document.getElementById('phone-group-sheet-title');
      const body = visible.map((e) => (e.textContent || '').trim().replace(/\s+/g, ' ').slice(0, 160)).join(' | ');
      return `title=${JSON.stringify(title ? (title.textContent || '').trim() : '(none)')} ${body || 'sheet opened with no readable text'}`;
    });
    if (phoneProblems.length) console.log('    [phone console/network]', JSON.stringify(phoneProblems.slice(0, 8)));
    return `phone Home group head: ${JSON.stringify(g2Head)}; ${opened}; row sheet: ${sheet} (pressed row ${JSON.stringify(rowTitle)}); ready=${state.ready} sessions=${state.sessions} phone-problems=${phoneProblems.length}`;
  });
  // The screenshot is on disk by now (Steps.run shot `steps.page` == the phone page): close it and
  // put the recorder back on the desktop page for anything that runs after this step.
  if (phone) await phone.close().catch(() => { /* expected: already closed */ });
  steps.page = page;

  console.log(steps.summary());
  if (consoleErrors.length) console.log(`[desktop console errors] ${JSON.stringify(consoleErrors.slice(0, 10))}`);

  const failed = steps.results.filter((r) => !r.ok);
  assert.deepEqual(
    failed.map((r) => `${r.n} ${r.name}: ${r.detail}`), [],
    `${failed.length} step(s) failed — see the summary above and the shots dir`,
  );
});

// ==================================================================================================
// Two things the flow above could not see:
// (a) An unpinned root could not be DRAGGED at all. The root cause is in list-reorder-drag.js: while
// a group drag runs, the 40 px edge auto-scroll moves rows under a STATIONARY pointer, so the hit test
// names a different band every frame, `applyInto` restarts the 450 ms dwell each time, and a row sitting
// in the bottom band -- where a long pinned tail pushes the unpinned rows down -- can never be grouped with. (b)
// The menu's "Group with >" was an inert greyed section label over a flat, 12-item list.
// Its own server and its own six sessions, so nothing here can move the flow above. Every group below is
// created by a real gesture -- the drag, or the menu's own single-pointer picker -- never by an API seed.
// ==================================================================================================
test('an unpinned root drags into a group, a pinned one does too, and the ONE "Group with…" opens a picker over every candidate', async (t) => {
  const missing = chromiumMissingReason();
  if (missing) { t.skip(`playwright chromium unavailable — ${missing}`); return; }

  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'session-groups'));
  const cwds = [];
  let server = null;
  let browser = null;
  const steps = new Steps((line) => console.log(line));

  t.after(async () => {
    if (browser) await browser.close().catch(() => { /* expected: a failed run may already be closed */ });
    if (server) await server.stop().catch(() => { /* expected: stop() is idempotent */ });
    fs.rmSync(dataDir, { recursive: true, force: true });
    for (const dir of cwds) fs.rmSync(dir, { recursive: true, force: true });
  });

  server = await startServer({ dataDir });
  const playwright = require('playwright');
  browser = await playwright.chromium.launch({ headless: true });
  const page = await browser.newPage({ viewport: DESKTOP_VIEWPORT });
  steps.page = page;
  // a step that hangs must still say what the page did. A console error or an uncaught page error
  // is the only witness when a menu item is clicked and the picker it opens never appears.
  const pageProblems = [];
  page.on('console', (m) => { if (m.type() === 'error') pageProblems.push(`console: ${m.text()}`); });
  page.on('pageerror', (e) => pageProblems.push(`pageerror: ${String(e && e.message)}`));
  // Every group write, so a failing step quotes its request/response verbatim (POST evidence).
  const groupWrites = [];
  page.on('response', (res) => {
    const url = res.url();
    if (!url.includes('/api/session-groups')) return;
    groupWrites.push({ status: res.status(), method: res.request().method(), url: new URL(url).pathname });
  });

  await page.goto(server.url, { waitUntil: 'domcontentloaded', timeout: HANG_GUARD_MS });
  await waitForWs(page);

  const mkCwd = (name) => { const d = path.join(os.tmpdir(), `sg-${name}-${process.pid}`); fs.mkdirSync(d, { recursive: true }); cwds.push(d); return d; };
  const A = await createShellSession(page, 'A', mkCwd('a'));
  const B = await createShellSession(page, 'B', mkCwd('b'));
  const C = await createShellSession(page, 'C', mkCwd('c'));
  const D = await createShellSession(page, 'D', mkCwd('d'));
  const E = await createShellSession(page, 'E', mkCwd('e'));
  const F = await createShellSession(page, 'F', mkCwd('f'));
  await page.waitForFunction(
    (ids) => ids.every((id) => document.querySelector(`#session-list .session-item[data-session-id="${id}"]`)),
    [A, B, C, D, E, F], { timeout: HANG_GUARD_MS },
  );
  console.log(`[setup] sessions ${JSON.stringify({ A, B, C, D, E, F })}`);

  // ── a PINNED root dragged onto an UNPINNED one ────────────────────────────────────────────
  await steps.run('pinned-root-drags-onto-an-unpinned-root', async () => {
    await page.locator(`#session-list .session-item[data-session-id="${E}"] [data-session-pin]`).first().click();
    await waitFor(async () => await page.evaluate((id) => {
      const s = window._ctmState.sessions.get(id);
      return !!(s && s.meta && (s.meta.lifecyclePinned || s.meta.lifecycle_pinned));
    }, E), { label: 'the source row is pinned' });
    const created = await dragCreateOntoRow(page, E, A);
    if (!created.id) {
      throw new Error(`dragging the PINNED root ${E} onto the unpinned ${A} created nothing (armed=${created.armed}); writes: ${JSON.stringify(groupWrites)}`);
    }
    const g = await groupById(page, created.id);
    const members = g.members.map((m) => m.ctmSessionId).sort();
    assert.deepEqual(members, [A, E].sort(), `the group holds both rows (got ${JSON.stringify(members)})`);
    const posted = groupWrites.filter((w) => w.method === 'POST' && w.url === '/api/session-groups');
    assert.ok(posted.length >= 1, 'the drag POSTed the create');
    assert.ok(posted.every((w) => w.status >= 200 && w.status < 300), `the create was accepted (got ${JSON.stringify(posted.map((w) => w.status))})`);
    await page.locator('#toast-container [data-toast-key="session-group-undo"]').first().waitFor({ state: 'visible' });
    return `pinned ${E} → ${A} created ${g.id} (${JSON.stringify(members)}); POST /api/session-groups -> ${posted.map((w) => w.status).join(',')}; head rendered, Undo toast visible`;
  });

  // ── the single-pointer path -- ONE enabled item, in a menu that fits the viewport ───
  await steps.run('right-click-shows-one-enabled-group-item-inside-the-viewport', async () => {
    await page.locator(`#session-list .session-item[data-session-id="${C}"]`).first().click({ button: 'right' });
    const menu = page.locator('#tab-context-menu');
    await menu.waitFor({ state: 'visible', timeout: HANG_GUARD_MS });
    assert.equal(await menu.locator('[data-sg-picker]').count(), 0, 'the first attempt`s bespoke picker markup is gone');
    assert.equal(await menu.locator('.ctx-picker, .ctx-picker-list, .ctx-picker-search').count(), 0, 'and so is its listbox');
    assert.equal(await menu.locator('[data-sg-open="group"]').count(), 1, 'exactly ONE "Group with…" item, not a section of rows');
    const item = menu.locator('[data-sg-open="group"]').first();
    await item.waitFor({ state: 'visible', timeout: HANG_GUARD_MS });
    const text = ((await item.textContent()) || '').trim();
    assert.ok(text.startsWith('Group with'), `the item reads "Group with…" (got ${JSON.stringify(text)})`);
    assert.equal(await item.getAttribute('aria-disabled'), null, 'it is not a disabled label');
    const pointer = await item.evaluate((el) => ({ events: getComputedStyle(el).pointerEvents, aria: el.getAttribute('aria-disabled') }));
    assert.notEqual(pointer.events, 'none', 'an enabled item answers the pointer');
    assert.equal(pointer.aria, null, 'and carries no aria-disabled');
    // Enabled means hit-testable: the point at its own centre resolves to the item, not to something over it.
    const box = await boxOf(item, 'the "Group with…" item');
    const hit = await page.evaluate(({ x, y }) => {
      const el = document.elementFromPoint(x, y);
      return !!(el && el.closest('[data-sg-open="group"]'));
    }, { x: box.x + box.width / 2, y: box.y + box.height / 2 });
    assert.ok(hit, 'the item answers a pointer at its own centre (enabled, not greyed)');
    const geo = await menu.evaluate((el) => ({
      top: el.getBoundingClientRect().top, bottom: el.getBoundingClientRect().bottom,
      vh: window.innerHeight, overflowY: getComputedStyle(el).overflowY,
    }));
    assert.ok(geo.top >= 4, `the menu starts inside the viewport (top=${geo.top})`);
    assert.ok(geo.bottom <= geo.vh, `the menu never extends past the bottom (bottom=${geo.bottom}, vh=${geo.vh})`);
    assert.equal(geo.overflowY, 'auto', 'the menu scrolls inside itself');
    return `menu top=${geo.top} bottom=${geo.bottom}/${geo.vh} overflow-y=${geo.overflowY}; ONE enabled "Group with…" item (hit-testable, no aria-disabled)`;
  });

  // ── the item opens the REAL CtmModelPicker, over every candidate ──────────────────────────
  await steps.run('the-picker-opens-on-the-row-over-every-candidate-and-filters-by-typing', async () => {
    await page.locator('#tab-context-menu [data-sg-open="group"]').first().click();
    const picker = page.locator('.memda-model-popover.ctm-model-picker');
    try {
      await picker.waitFor({ state: 'visible', timeout: HANG_GUARD_MS });
    } catch (err) {
      // Diagnose the hang: was the item gone, was the module's open() even reached, did the click die?
      const probe = await page.evaluate(() => ({
        menuOpen: !!document.getElementById('tab-context-menu'),
        itemPresent: !!document.querySelector('#tab-context-menu [data-sg-open="group"]'),
        pickerInDom: !!document.querySelector('.memda-model-popover'),
        pickerIsOpen: !!(window.CtmModelPicker && window.CtmModelPicker.isOpen()),
        menuModule: typeof window.CTMSessionGroupMenu,
        actionsModule: typeof window.CTMSessionGroupActions,
        openFn: typeof (window.CTMSessionGroupMenu && window.CTMSessionGroupMenu.openGroupPicker),
        menuOuter: (document.getElementById('tab-context-menu') || {}).outerHTML || null,
      }));
      throw new Error(`${err.message}; probe=${JSON.stringify(probe)}; pageProblems=${JSON.stringify(pageProblems.slice(0, 6))}`);
    }
    assert.equal(await page.locator('#tab-context-menu').count(), 0, 'the page menu closes when the picker opens');
    const focused = await page.evaluate(() => document.activeElement === document.querySelector('.memda-model-popover .memda-model-search'));
    assert.ok(focused, 'APG: the combobox input is focused on open');

    const rowLabels = () => page.evaluate(() => Array.from(
      document.querySelectorAll('.memda-model-popover .memda-model-list .memda-model-row .memda-model-row-main'),
    ).map((e) => (e.textContent || '').trim()));
    await waitFor(async () => (await rowLabels()).length === 3, { label: 'the three candidates are listed' });
    const listed = await rowLabels();
    assert.deepEqual(listed.slice().sort(), ['B', 'D', 'F'],
      `every groupable session and nothing else -- the source and the grouped members are not candidates (got ${JSON.stringify(listed)})`);
    const tabs = await page.evaluate(() => Array.from(document.querySelectorAll('.memda-model-popover .ctm-model-picker-tab'))
      .map((e) => (e.textContent || '').trim()));
    assert.deepEqual(tabs, ['Group with', 'Add to group'], `both tabs, the group one first (got ${JSON.stringify(tabs)})`);

    await page.locator('.memda-model-popover .memda-model-search').fill('B');
    await waitFor(async () => JSON.stringify(await rowLabels()) === JSON.stringify(['B']), { label: 'typing filters the list to one row' });
    return `picker listed ${JSON.stringify(listed)} (source and members excluded), tabs=${JSON.stringify(tabs)}, filter " B" → [" B"]`;
  });

  // ── Enter applies the highlighted row, through the write path the drag uses ───────────────
  await steps.run('picking-a-row-creates-the-group-and-closes-the-picker-and-both-menus', async () => {
    const before = await groupIds(page);
    await page.locator('.memda-model-popover .memda-model-search').press('Enter');
    await waitFor(async () => (await groupIds(page)).length === before.length + 1, { label: 'the picker created the group' });
    const after = await groupIds(page);
    const fresh = after.find((id) => !before.includes(id));
    const g = await groupById(page, fresh);
    const members = g.members.map((m) => m.ctmSessionId).sort();
    assert.deepEqual(members, [B, C].sort(), `the picker sent the source and the picked row (got ${JSON.stringify(members)})`);
    const posted = groupWrites.filter((w) => w.method === 'POST' && w.url === '/api/session-groups');
    assert.ok(posted.length >= 1, 'the picker POSTed the create');
    assert.ok(posted.every((w) => w.status >= 200 && w.status < 300), `the create was accepted (got ${JSON.stringify(posted.map((w) => w.status))})`);
    assert.equal(await page.locator('.memda-model-popover').count(), 0, 'the picker closed on {ok}');
    assert.equal(await page.locator('#tab-context-menu').count(), 0, 'the page menu is closed');
    assert.equal(await page.locator('#session-group-context-menu').count(), 0, 'and the module`s own menu is gone too');
    const head = await page.locator(`#session-list [data-group-id="${fresh}"]`).count();
    assert.ok(head >= 1, 'the new group head is rendered');
    return `Enter on the filtered row created ${fresh} (${JSON.stringify(members)}) through POST /api/session-groups -> ${posted.map((w) => w.status).join(',')}; picker + both menus closed`;
  });

  // ── a menu taller than the window -- top ≥ 4, bottom ≤ innerHeight, and it scrolls ────────
  await steps.run('a-menu-taller-than-the-window-parks-inside-the-viewport-and-scrolls', async () => {
    const SMALL_VIEWPORT = { width: 1000, height: 220 };
    await page.setViewportSize(SMALL_VIEWPORT);
    await settleViewport(page, SMALL_VIEWPORT);
    try {
      await page.locator(`#session-list .session-item[data-session-id="${D}"]`).first().click({ button: 'right', force: true });
      const menu = page.locator('#tab-context-menu');
      await menu.waitFor({ state: 'visible', timeout: HANG_GUARD_MS });
      const geo = await menu.evaluate((el) => {
        const r = el.getBoundingClientRect();
        return {
          top: r.top, bottom: r.bottom, vh: window.innerHeight,
          overflowY: getComputedStyle(el).overflowY, maxHeight: getComputedStyle(el).maxHeight,
          scrollHeight: el.scrollHeight, clientHeight: el.clientHeight,
        };
      });
      assert.ok(geo.scrollHeight > geo.clientHeight,
        `the items outgrow the box (scrollHeight=${geo.scrollHeight}, clientHeight=${geo.clientHeight}, maxHeight=${geo.maxHeight})`);
      assert.equal(geo.overflowY, 'auto', 'and it scrolls inside itself');
      assert.ok(geo.top >= 4, `the top clamp parks it at 4 px, never off the top (top=${geo.top})`);
      assert.ok(geo.bottom <= geo.vh, `and it never extends past the bottom (bottom=${geo.bottom}, vh=${geo.vh})`);
      const reached = await menu.evaluate((el) => { el.scrollTop = el.scrollHeight; return el.scrollTop; });
      assert.ok(reached > 0, 'the items below the fold are reachable by scrolling the menu itself');
      return `viewport ${geo.vh} px: top=${geo.top} bottom=${geo.bottom}, max-height=${geo.maxHeight}, overflow-y=${geo.overflowY}, scrollHeight=${geo.scrollHeight} > clientHeight=${geo.clientHeight}`;
    } finally {
      await page.setViewportSize(DESKTOP_VIEWPORT);
      // Expected: on an already-failing run the page may never settle back to the desktop viewport;
      // the step's own error is the verdict, and the next steps re-assert their own geometry.
      await settleViewport(page, DESKTOP_VIEWPORT).catch(() => { /* expected: see above */ });
    }
  });

  // ── an UNPINNED root dragged onto another UNPINNED root ───────────────────────────────────
  await steps.run('unpinned-root-drags-onto-an-unpinned-root', async () => {
    const created = await dragCreateOntoRow(page, D, F);
    if (!created.id) {
      throw new Error(`dragging the unpinned root ${D} onto the unpinned ${F} created nothing (armed=${created.armed}); writes: ${JSON.stringify(groupWrites)}`);
    }
    const g = await groupById(page, created.id);
    const members = g.members.map((m) => m.ctmSessionId).sort();
    assert.deepEqual(members, [D, F].sort(), `the group holds both unpinned rows (got ${JSON.stringify(members)})`);
    await page.locator('#toast-container [data-toast-key="session-group-undo"]').first().waitFor({ state: 'visible' });
    return `unpinned ${D} → unpinned ${F} created ${g.id} (${JSON.stringify(members)}); head + Undo toast (POST /api/session-groups writes: ${JSON.stringify(groupWrites.filter((w) => w.method === 'POST').map((w) => w.status))})`;
  });

  console.log(steps.summary());
  if (pageProblems.length) console.log(`[desktop console/page errors] ${JSON.stringify(pageProblems.slice(0, 10))}`);
  const failed = steps.results.filter((r) => !r.ok);
  assert.deepEqual(
    failed.map((r) => `${r.n} ${r.name}: ${r.detail}`), [],
    ` fix: ${failed.length} step(s) failed — see the summary above and the shots dir`,
  );
});

// ==================================================================================================
// The drag gesture, on a list long enough to
// scroll. The first attempt suppressed the edge auto-scroll whenever the pointer was over an accepted
// row; a narrow per-row pitch left scroll strips too thin, so a tail sitting at the bottom fold
// (behind a long pinned tail) could not be reached at all. split the two rules:
// the list scrolls from anywhere in the 40 px zone, and a scroll frame that MOVES the list suspends the
// dwell. This step drives that exact sequence with real pointer events: press a root, park in the
// bottom zone, let the list scroll, come back up onto a row the scroll brought into view, hold past the
// dwell, release -> POST /api/session-groups (2xx), the head appears and the Undo toast is offered.
// The Active list draws only ACTIVE_LIST_VISIBLE_LIMIT (6) unpinned roots while collapsed, so the step
// first presses the list's own "Show N more" control -- one ordinary user gesture; nothing is poked from
// the test. Its own server and its own 32 sessions, so nothing here can move the flows above.
// ==================================================================================================
test('a root dragged through the bottom scroll zone groups with a row below the fold', async (t) => {
  const missing = chromiumMissingReason();
  if (missing) { t.skip(`playwright chromium unavailable — ${missing}`); return; }

  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'scroll-zone'));
  const cwds = [];
  const SESSION_COUNT = 32; // "≥30 sessions so the Active list scrolls"
  let server = null;
  let browser = null;
  const steps = new Steps((line) => console.log(line));
  const groupWrites = [];

  t.after(async () => {
    if (browser) await browser.close().catch(() => { /* expected: a failed run may already be closed */ });
    if (server) await server.stop().catch(() => { /* expected: stop() is idempotent */ });
    fs.rmSync(dataDir, { recursive: true, force: true });
    for (const dir of cwds) fs.rmSync(dir, { recursive: true, force: true });
  });

  server = await startServer({ dataDir });
  const playwright = require('playwright');
  browser = await playwright.chromium.launch({ headless: true });
  const page = await browser.newPage({ viewport: DESKTOP_VIEWPORT });
  steps.page = page;
  page.on('response', (res) => {
    const url = res.url();
    if (!url.includes('/api/session-groups')) return;
    groupWrites.push({ status: res.status(), method: res.request().method(), url: new URL(url).pathname });
  });

  await page.goto(server.url, { waitUntil: 'domcontentloaded', timeout: HANG_GUARD_MS });
  await waitForWs(page);

  const ids = [];
  for (let i = 0; i < SESSION_COUNT; i += 1) {
    const dir = path.join(os.tmpdir(), `sg-scroll-${i}-${process.pid}`);
    fs.mkdirSync(dir, { recursive: true });
    cwds.push(dir);
    ids.push(await createShellSession(page, ` ${String(i).padStart(2, '0')}`, dir));
  }
  await waitFor(async () => await page.evaluate((n) => window._ctmState.sessions.size >= n, SESSION_COUNT),
    { label: `${SESSION_COUNT} sessions registered` });
  console.log(`[setup] ${SESSION_COUNT} sessions created`);

  await steps.run('expand-the-active-list-so-every-root-is-drawn', async () => {
    const collapsed = await page.locator('#session-list .session-item[data-session-id]').count();
    const more = page.locator('#session-list .active-list-more').first();
    if (await more.count()) await more.click({ timeout: HANG_GUARD_MS });
    await waitFor(async () => (await page.locator('#session-list .session-item[data-session-id]').count()) >= SESSION_COUNT,
      { label: 'every root is drawn' });
    const box = await page.locator('#session-list').evaluate((el) => ({
      scrollHeight: el.scrollHeight, clientHeight: el.clientHeight, top: el.getBoundingClientRect().top,
      bottom: el.getBoundingClientRect().bottom, innerHeight: window.innerHeight,
    }));
    assert.ok(box.scrollHeight > box.clientHeight, `the Active list really scrolls (scrollHeight=${box.scrollHeight}, clientHeight=${box.clientHeight})`);
    assert.ok(box.bottom - 20 <= box.innerHeight, `the list's bottom 40 px are on screen to park in (bottom=${box.bottom}, innerHeight=${box.innerHeight})`);
    return `rows drawn ${collapsed} → ${SESSION_COUNT}; #session-list ${box.scrollHeight}/${box.clientHeight} px, bottom=${box.bottom}`;
  });

  let scrolledBy = 0;
  let armedId = null;
  await steps.run('drag-a-root-into-the-bottom-zone-then-onto-a-row-below-the-fold', async () => {
    const list = page.locator('#session-list');
    const lb = await boxOf(list, 'the Active list');
    const srcId = await page.evaluate(() => {
      const el = document.querySelector('#session-list .session-item[data-session-id]');
      return el ? el.getAttribute('data-session-id') : null;
    });
    assert.ok(srcId, 'the list draws a root row to drag');
    const src = page.locator(`#session-list .session-item[data-session-id="${srcId}"] .label`).first();
    // boxOf, not a raw read: a data frame landing between the resolve and the measure comes back null for
    // a row that is present and laid out (the "missing box" flake boxOf exists for), and the raw `sb.x`
    // then throws `Cannot read properties of null (reading 'x')` -- this step's recurring failure.
    const sb = await boxOf(src, `the drag source row for ${srcId}`);
    assert.ok(sb.width > 0 && sb.height > 0,
      `the drag source row ${srcId} is laid out (${sb.width}x${sb.height})`);
    await page.mouse.move(sb.x + sb.width / 2, sb.y + sb.height / 2);
    await page.mouse.down();
    // Cross the 4 px activation threshold inside the source row before leaving it.
    await page.mouse.move(sb.x + sb.width / 2 + 24, sb.y + sb.height / 2 + 16, { steps: 6 });
    // park inside the list's bottom 40 px. Whatever row is under the pointer, the list scrolls.
    await page.mouse.move(lb.x + lb.width / 2, lb.y + lb.height - 20, { steps: 10 });
    await waitFor(async () => (await list.evaluate((el) => el.scrollTop)) > 200,
      { label: 'the bottom zone auto-scrolled the list' });
    scrolledBy = await list.evaluate((el) => el.scrollTop);
    // leave the zone. The scroll stops with the pointer, and only now is a rect read an answer about
    // a list that is NOT moving -- aiming while the frames still run would name a row that has already
    // moved on by the time the gesture lands.
    await page.mouse.move(lb.x + lb.width / 2, lb.y + 60, { steps: 10 });
    const settledAt = await list.evaluate((el) => el.scrollTop);
    // A block the scroll brought into view, read from the SETTLED list. The rects come from the drag
    // controller's own hit-test items (`.session-group` blocks, public/js/session-pin-order-ui.js#groupItems)
    // -- the same rects computeSlot splits into bands -- so "its middle" is the band the rule names.
    const goal = await page.evaluate(({ top, bottom, src }) => {
      const api = window.CTMActivePinOrder && window.CTMActivePinOrder.groupDrag;
      const items = (api && api.items ? api.items() : []).filter((it) => it && it.rect && it.key !== src);
      for (const it of items) {
        const cy = it.rect.top + (it.rect.bottom - it.rect.top) / 2;
        if (cy > top + 40 && cy < bottom - 80) {
          return { id: it.key, x: it.rect.left + it.rect.width / 2, y: cy, top: it.rect.top, bottom: it.rect.bottom };
        }
      }
      return null;
    }, { top: lb.y, bottom: lb.y + lb.height, src: srcId });
    assert.ok(goal, 'a row below the fold is visible to aim at');
    await page.mouse.move(goal.x, goal.y, { steps: 8 });
    await page.waitForTimeout(DWELL_MS + 150); // 600 ms: the 450 ms dwell has expired
    const aimed = await page.evaluate(({ x, y }) => {
      const under = document.elementFromPoint(x, y);
      const block = under && under.closest ? under.closest('#session-list .session-group') : null;
      const marked = Array.from(document.querySelectorAll('#session-list .group-drop-target'))
        .map((el) => el.getAttribute('data-session-id') || el.getAttribute('data-group-id'));
      const api = window.CTMActivePinOrder && window.CTMActivePinOrder.groupDrag;
      return {
        marked: marked,
        under: block ? (block.getAttribute('data-session-id') || block.getAttribute('data-group-id')) : null,
        active: !!(api && api.active && api.active()),
      };
    }, goal);
    assert.ok(aimed.marked.length === 1 && aimed.marked[0] === goal.id,
      `exactly one block is armed after the dwell (aimed at ${goal.id}, armed=${JSON.stringify(aimed.marked)}, under the pointer=${aimed.under}, block ${goal.top}..${goal.bottom}, y=${goal.y}, drag active=${aimed.active})`);
    armedId = aimed.marked[0];
    assert.strictEqual(await list.evaluate((el) => el.scrollTop), settledAt,
      'the list stopped moving the moment the pointer left the zone');
    await page.mouse.up();
    await waitFor(async () => (await groupIds(page)).length > 0, { label: 'the drag created a group' });
    const fresh = (await groupIds(page))[0];
    const g = await groupById(page, fresh);
    const posted = groupWrites.filter((w) => w.method === 'POST' && w.url === '/api/session-groups');
    assert.ok(posted.length >= 1, 'the drag POSTed the create');
    assert.ok(posted.every((w) => w.status >= 200 && w.status < 300),
      `the create was accepted (got ${JSON.stringify(posted.map((w) => w.status))})`);
    assert.deepEqual((g.members || []).map((m) => m.ctmSessionId).sort(), [srcId, armedId].sort(),
      `the group holds the dragged row and the row it landed on (got ${JSON.stringify((g.members || []).map((m) => m.ctmSessionId))})`);
    await page.locator(`#session-list [data-group-id="${fresh}"]`).first().waitFor({ state: 'visible', timeout: HANG_GUARD_MS });
    await page.locator('#toast-container [data-toast-key="session-group-undo"]').first().waitFor({ state: 'visible', timeout: HANG_GUARD_MS });
    return `scrolled ${scrolledBy} px → settled → aimed at ${armedId} → release → ${fresh}; POST /api/session-groups → ${posted.map((w) => w.status).join(',')}; head + Undo toast`;
  });

  console.log(steps.summary());
  const failed = steps.results.filter((r) => !r.ok);
  assert.deepEqual(
    failed.map((r) => `${r.n} ${r.name}: ${r.detail}`), [],
    `${failed.length} step(s) failed — see the summary above and the shots dir`,
  );
});

// ==================================================================================================
// The spring-loaded "Show N more". 8 pinned + 6 unpinned roots,
// the Active list COLLAPSED: a real `page.mouse` drag of a pinned root onto the collapsed disclosure is
// HELD until 450 ms dwell fires -- `setActiveListExpanded(true, {persist:false})` -- which draws the
// hidden roots; the gesture then moves onto one of those newly revealed rows, holds again, and releases
// -> POST /api/session-groups (2xx) and the group is drawn. Its own server and its own 14 sessions, so
// nothing here can move the flows above.
// In the browser: the disclosure sits at the bottom of a scrollable list, so the pointer parks in
// the 40 px bottom zone and the list auto-scrolls; the dwell is suspended while the list MOVES and starts
// once it reaches its end (exactly which is why the hold is a bounded poll, never a fixed sleep).
// ==================================================================================================

/** The ids of the Active rows currently drawn (the collapsed list draws only a subset). */
const visibleActiveRowIds = (page) => page.evaluate(() => Array.from(
  document.querySelectorAll('#session-list .session-item[data-session-id]'),
).map((el) => el.getAttribute('data-session-id')));

/** Bounded poll for a boolean page predicate, in 100 ms ticks (a work counter, never a sleep-as-verdict). */
async function pollUntil(page, predicate, ticks, arg) {
  for (let poll = 0; poll < ticks; poll += 1) {
    if (await page.evaluate(predicate, arg)) return true;
    await page.waitForTimeout(100);
  }
  return false;
}

test('spring-loading "Show N more" mid-drag reveals a hidden root that can be grouped with', async (t) => {
  const missing = chromiumMissingReason();
  if (missing) { t.skip(`playwright chromium unavailable — ${missing}`); return; }

  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'spring-load'));
  const cwds = [];
  const PINNED = 8, UNPINNED = 6, SESSION_COUNT = PINNED + UNPINNED;
  let server = null, browser = null;
  const steps = new Steps((line) => console.log(line));
  const groupWrites = [];

  t.after(async () => {
    if (browser) await browser.close().catch(() => { /* expected: a failed run may already be closed */ });
    if (server) await server.stop().catch(() => { /* expected: stop() is idempotent */ });
    fs.rmSync(dataDir, { recursive: true, force: true });
    for (const dir of cwds) fs.rmSync(dir, { recursive: true, force: true });
  });

  server = await startServer({ dataDir });
  const playwright = require('playwright');
  browser = await playwright.chromium.launch({ headless: true });
  const page = await browser.newPage({ viewport: DESKTOP_VIEWPORT });
  steps.page = page;
  page.on('response', (res) => {
    const url = res.url();
    if (!url.includes('/api/session-groups')) return;
    groupWrites.push({ status: res.status(), method: res.request().method(), url: new URL(url).pathname });
  });

  await page.goto(server.url, { waitUntil: 'domcontentloaded', timeout: HANG_GUARD_MS });
  await waitForWs(page);

  const mkCwd = (name) => { const d = path.join(os.tmpdir(), `sg-${name}-${process.pid}`); fs.mkdirSync(d, { recursive: true }); cwds.push(d); return d; };
  const ids = [];
  for (let i = 0; i < SESSION_COUNT; i += 1) ids.push(await createShellSession(page, ` ${String(i).padStart(2, '0')}`, mkCwd(`s${i}`)));
  const pinnedIds = ids.slice(0, PINNED);
  // The Active list boots COLLAPSED, and the budget only ever draws the roots the disclosure is hiding
  // behind -- so the rows for those roots do not exist yet. Waiting for all SESSION_COUNT RENDERED rows
  // here can never succeed (that hidden-row behaviour is the very thing under test). Wait on the client's
  // own session map instead, and let the pin step open the list before it must click a row's pin control.
  await waitFor(async () => await page.evaluate((all) => all.every((id) => window._ctmState.sessions.has(id)), ids),
    { label: `${SESSION_COUNT} sessions registered` });
  console.log(`[setup] ${SESSION_COUNT} sessions (${PINNED} to pin, ${UNPINNED} behind the disclosure)`);

  let beforeIds = [];
  let revealedId = null;

  await steps.run('pin-eight-roots-and-collapse-the-active-list', async () => {
    // Open the list first. A collapsed list draws no row at all for a root behind the disclosure, so the
    // pin control the loop below has to click does not exist until the disclosure is open. Opened the way
    // the step opens it: a real click on the disclosure itself.
    const open = page.locator('#session-list > .active-list-more').first();
    if (await open.count()) await open.click({ timeout: HANG_GUARD_MS });
    await waitFor(async () => (await page.locator('#session-list .session-item[data-session-id]').count()) >= SESSION_COUNT,
      { label: 'every root is drawn, so every pin control exists' });

    for (const id of pinnedIds) {
      await page.locator(`#session-list .session-item[data-session-id="${id}"] [data-session-pin]`).first().click({ timeout: HANG_GUARD_MS });
      // The row re-sorts into the Pinned section: wait for the FLAG, never for a positional index.
      await waitFor(async () => await page.evaluate((sid) => {
        const s = window._ctmState.sessions.get(sid);
        return !!(s && s.meta && (s.meta.lifecyclePinned || s.meta.lifecycle_pinned));
      }, id), { label: `session ${id} pinned` });
    }

    // Collapse again -- the state the spring-load is about. The PINNED roots are exempt from the budget
    // but spend it (active-session-tree.js#limitActiveSessionTree: budget = max(0, limit - pinnedRoots)),
    // so with PINNED > ACTIVE_LIST_VISIBLE_LIMIT the un-pinned roots are all behind the disclosure and it
    // is the only thing left that can reach them.
    await page.evaluate(() => { if (typeof window.setActiveListExpanded === 'function') window.setActiveListExpanded(false, { persist: false }); });
    await waitFor(async () => await page.evaluate(
      () => !!document.querySelector('#session-list > .active-list-more[aria-expanded="false"]'),
    ), { label: 'the collapsed disclosure is drawn' });
    beforeIds = await visibleActiveRowIds(page);
    const pinnedShown = await page.evaluate((p) => p.filter((id) => document.querySelector(`#session-list .session-item[data-session-id="${id}"]`)).length, pinnedIds);
    assert.equal(pinnedShown, PINNED, `all ${PINNED} pinned roots stay drawn while collapsed (got ${pinnedShown})`);
    assert.ok(beforeIds.length < SESSION_COUNT, `the collapsed list hides roots behind "Show N more" (drawn ${beforeIds.length} of ${SESSION_COUNT})`);
    return `pinned=${PINNED}; drawn=${beforeIds.length}/${SESSION_COUNT} (hidden=${SESSION_COUNT - beforeIds.length}); disclosure aria-expanded="false"`;
  });

  await steps.run('hold-a-pinned-root-on-show-n-more-until-the-list-expands', async () => {
    const srcId = pinnedIds[0];
    // The gesture is attempted a bounded number of times, the file's own `dragInto` idiom: a repaint
    // between the rect read and the pointer landing shifts the geometry, and a harness flake is not an
    // answer about the product. The LAST failed attempt's evidence is what the assertion reports.
    let expanded = false;
    let diag = 'no attempt ran';
    let attempts = 0;
    let flakeEvidence = '';
    for (let attempt = 1; attempt <= 3 && !expanded; attempt += 1) {
      attempts = attempt;
      const src = page.locator(`#session-list .session-item[data-session-id="${srcId}"] .label`).first();
      const sb = await src.boundingBox();
      assert.ok(sb, `the pinned source row ${srcId} has a box`);
      await page.mouse.move(sb.x + sb.width / 2, sb.y + sb.height / 2);
      await page.mouse.down();
      // Cross the 4 px activation threshold inside the source row, then aim at the disclosure.
      await page.mouse.move(sb.x + sb.width / 2 + 20, sb.y + sb.height / 2 + 12, { steps: 4 });
      // Aim at the disclosure's LIVE rect, never one read before `mouse.down()`. The list re-lays-out the
      // instant the drag activates (the dragged row leaves the flow: the disclosure moves), so a cached box aims the pointer
      // clear of the list -- at the "refreshing" chip below it -- where no item contains the point and the
      // dwell can never start. computeSlot splits the button into a top quarter ("before"), a middle half
      // ("into") and a bottom quarter (the next row's "before"), so the aim is its exact centre. Re-aiming
      // onto the SAME band does not restart the dwell (`applyInto` returns while the candidate is
      // unchanged), so this composes with instead of fighting it. Bounded, never a fixed sleep.
      let aim = null;
      for (let reaim = 0; reaim < 4; reaim += 1) {
        aim = await page.evaluate(() => {
          const el = document.querySelector('#session-list > .active-list-more[aria-expanded="false"]');
          if (!el) return null;
          const r = el.getBoundingClientRect();
          return { x: r.left + r.width / 2, y: r.top + r.height * 0.5 };
        });
        if (!aim) break; // the list already expanded: this attempt is done
        await page.mouse.move(aim.x, aim.y, { steps: 2 });
        await page.waitForTimeout(60);
      }
      // the dwell is suspended while the bottom-zone auto-scroll moves the list, and starts when the
      // list reaches its end. Bounded poll (60 × 100 ms) -- never a fixed sleep as the verdict.
      expanded = await pollUntil(page, () => {
        const el = document.querySelector('#session-list > .active-list-more');
        return !!el && el.getAttribute('aria-expanded') === 'true';
      }, 60);
      if (expanded) break;
      diag = await page.evaluate(({ x, y }) => {
        const api = window.CTMActivePinOrder && window.CTMActivePinOrder.groupDrag;
        const items = (api && api.items ? api.items() : []).map((it) => `${it.key}@${Math.round(it.rect.top)}..${Math.round(it.rect.bottom)}`);
        const under = document.elementFromPoint(x, y);
        const more = document.querySelector('#session-list > .active-list-more');
        const mr = more ? more.getBoundingClientRect() : null;
        return `aim=(${Math.round(x)},${Math.round(y)}) dragActive=${!!(api && api.active && api.active())}`
          + ` under=${under ? (String(under.className) || under.tagName) : 'null'}`
          + ` disclosure=${mr ? `${Math.round(mr.top)}..${Math.round(mr.bottom)} aria=${more.getAttribute('aria-expanded')}` : 'absent'}`
          + ` setter=${typeof window.setActiveListExpanded} items=[${items.join(', ')}]`;
      }, aim || { x: -1, y: -1 });
      if (!flakeEvidence) flakeEvidence = `attempt ${attempt}: ${diag}`;
      await page.mouse.up();
      await page.waitForTimeout(400);
    }
    assert.ok(expanded, `the 450 ms dwell on "Show N more" expanded the list (setActiveListExpanded(true, {persist:false})) -- ${diag}`);
    const afterIds = await visibleActiveRowIds(page);
    revealedId = afterIds.find((id) => !beforeIds.includes(id)) || null;
    assert.ok(revealedId, `the expansion revealed at least one hidden root (drawn ${beforeIds.length} → ${afterIds.length})`);
    return `held on the disclosure → expanded on attempt ${attempts}; drawn ${beforeIds.length} → ${afterIds.length}; first revealed root ${revealedId}`
      + (flakeEvidence ? `; earlier attempt failed: ${flakeEvidence}` : '');
  });

  await steps.run('move-onto-the-revealed-root-and-release-to-create-the-group', async () => {
    assert.ok(revealedId, 'a revealed root is known from the previous step');
    const blockSel = `#session-list .session-group[data-session-id="${revealedId}"]`;
    // Centre the revealed block so the pointer is clear of the 40 px scroll zones: a row under the pointer
    // inside a zone would keep the dwell suspended. A programmatic scroll is not a drag frame.
    await page.evaluate((sel) => { const el = document.querySelector(sel); if (el && el.scrollIntoView) el.scrollIntoView({ block: 'center' }); }, blockSel);
    const block = page.locator(blockSel).first();
    const bb = await block.boundingBox();
    assert.ok(bb, `the revealed root ${revealedId} has a box`);
    await page.mouse.move(bb.x + Math.min(12, bb.width / 2), bb.y + bb.height / 2, { steps: 8 });
    const armed = await pollUntil(page, (sel) => {
      const el = document.querySelector(sel);
      return !!(el && el.classList.contains('group-drop-target'));
    }, 40, blockSel);
    assert.ok(armed, `the revealed root ${revealedId} was armed by the dwell after the expansion`);
    await page.mouse.up();
    await page.waitForTimeout(600);

    await waitFor(async () => (await groupIds(page)).length >= 1, { label: 'the drag created a group' });
    const g = await groupById(page, (await groupIds(page))[0]);
    const members = (g.members || []).map((m) => m.ctmSessionId).sort();
    assert.deepEqual(members, [pinnedIds[0], revealedId].sort(),
      `the group holds the pinned source and the revealed root (got ${JSON.stringify(members)})`);
    const posted = groupWrites.filter((w) => w.method === 'POST' && w.url === '/api/session-groups');
    assert.ok(posted.length >= 1, 'the drag POSTed the create');
    assert.ok(posted.every((w) => w.status >= 200 && w.status < 300),
      `the create was accepted (got ${JSON.stringify(posted.map((w) => w.status))})`);
    await page.locator(`#session-list [data-group-id="${g.id}"]`).first().waitFor({ state: 'visible', timeout: HANG_GUARD_MS });
    return `revealed ${revealedId} armed=${armed} → release → created ${g.id} (${JSON.stringify(members)}); POST /api/session-groups → ${posted.map((w) => w.status).join(',')}; head drawn`;
  });

  console.log(steps.summary());
  const failed = steps.results.filter((r) => !r.ok);
  assert.deepEqual(
    failed.map((r) => `${r.n} ${r.name}: ${r.detail}`), [],
    `${failed.length} step(s) failed — see the summary above and the shots dir`,
  );
});

// a boot read the server accepts but never answers must not park the boot (mechanics in the helper).
test('a boot read the server accepts but never answers does not park the page boot', async (t) => {
  const missing = chromiumMissingReason();
  if (missing) { t.skip(`playwright chromium unavailable — ${missing}`); return; }
  const { held } = await assertBootSurvivesHeldBootRead(t, { startServer, waitForWs, viewport: DESKTOP_VIEWPORT, hangGuardMs: HANG_GUARD_MS });
  assert.ok(held >= 1, `the held boot read was issued and never answered (held ${held})`);
});
