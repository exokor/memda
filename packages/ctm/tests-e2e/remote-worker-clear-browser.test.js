'use strict';

// Prove remote "Clear N finished" in a REAL headless browser against two throwaway CTM instances
// (a hub and a box). All names/ids here are synthetic placeholders.
//
// Scenario 1 — remote clear succeeds:
//   Three terminal worker sessions live on the BOX (created through the box's OWN page WebSocket
//   with `agentRole: 'worker'`; each command writes its report file and exits, which classifies as
//   `report_ready` and stamps the in-memory `_workerTerminalAt`). The HUB page renders their worker
//   group with a "Clear N finished" button. One click posts `POST /api/sessions/workers/retire` to
//   the hub; the hub forwards to the box; the finished workers disappear and the box's worker rows
//   get `hidden_at`. The link reads "Clearing…" while the request runs.
//
// Scenario 2 — unreachable box gives ONE plain-words toast:
//   With the box child stopped, clicking "Clear N finished" twice quickly yields exactly ONE toast;
//   it names the machine, says nothing was cleared, and carries no bare status code such as "(503)".
//
// The fixture drives direct hub->box hops only; it has no tunnel or "via" hop to exercise.
//
// Ports 3456/3457 are never touched — the fixture leases its own ports.
//
// Renderer/measurement note: it drives the real served client in software-rendered headless Chromium.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Database = require('better-sqlite3');

const { waitFor, hangGuardMsFor } = require('../../../tools/wait-for');
const { startServer } = require('../tests/helpers/server-fixture');
const { HUB_TAG, BOX_TAG, hostEnv, api, readInstanceId } = require('../tests/helpers/remote-pair');

const HANG_GUARD_MS = hangGuardMsFor(__filename);
// The walk writes PNGs only when a shot directory is named. `WALK_SHOT_DIR` is the walk's own knob;
// `CTM_TEST_WALK_SHOT_DIR` is the same knob under the runner's child-env allow-list (`CTM_TEST_*` is
// the one prefix tools/test-fixture.js#explicitBaseEnv carries through to the test process).
const SHOT_DIR = process.env.WALK_SHOT_DIR || process.env.CTM_TEST_WALK_SHOT_DIR || '';
const VIEWPORT = { width: 1440, height: 900 };
const CREATE_TIMEOUT_MS = 30_000;
const BOX_NAME = 'Example Box';
// How long the hub's forward is held open, so "Clearing…" lasts long enough to read, scroll to and
// photograph (three PNGs and a nav-to-Sessions happen inside it). The hold is a reading aid only:
// every assertion about the request is unchanged by its length.
const RETIRE_HOLD_MS = 4000;
// The worker group renders in the sidebar's Active Sessions tree, next to the machine's own rows.
const TOAST_SEL = '#toast-container .toast';

// Synthetic session ids (UUID shape, required by the worker status reader).
const W1 = '11111111-1111-4111-8111-111111111111';
const W2 = '22222222-2222-4222-8222-222222222222';
const W3 = '33333333-3333-4333-8333-333333333333';
const LIVE = '44444444-4444-4444-8444-444444444444';
const W5 = '55555555-5555-4555-8555-555555555555';
const W6 = '66666666-6666-4666-8666-666666666666';

let tmpRoot = '';
let hubDir = '';
let boxDir = '';
let hub = null;
let box = null;
let boxInstanceId = '';

function boxLogTail(n = 4000) {
  try { return box && box.getLog ? box.getLog().slice(-n) : '(no box)'; } catch { return '(box log unavailable)'; }
}
function hubLogTail(n = 200000) {
  try { return hub && hub.getLog ? hub.getLog().slice(-n) : '(no hub)'; } catch { return '(hub log unavailable)'; }
}

// --- browser discovery (the ONE allowed skip: chromium is genuinely absent) -----------------------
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

// --- the box's worker rows (seeded at runtime through the schema the box itself created) ----------
// `worker_sessions` is a CORE-domain table; with the domain split ON (the default) it physically
// lives in <dataDir>/core.db. The runtime create path makes the CTM session; this only provides the
// worker row `markWorkerTerminal` writes through (it returns early when there is no row).
function boxDbFile() {
  const core = path.join(boxDir, 'core.db');
  return fs.existsSync(core) ? core : path.join(boxDir, 'task-manager.db');
}
function seedWorkerRow(workerId, parentId = '') {
  const db = new Database(boxDbFile(), { timeout: 5000 });
  try {
    db.prepare(`INSERT OR REPLACE INTO worker_sessions
      (ctm_session_id, parent_ctm_session_id, parent_input, agent, route_alias, model, report_path,
       created_at, terminal_at, terminal_status, failure_json, consumed_at, acknowledged_at, hidden_at,
       launch_json, runtime_json, generation, hide_at)
      VALUES (?, ?, '', 'claude', 'worker', '', ?, ?, '', '', '', '', '', '', '{}', '{}', 1, '')`)
      .run(workerId, parentId, path.join(boxDir, 'worker-reports', `${workerId}.md`), new Date().toISOString());
  } finally { try { db.close(); } catch { /* expected: closed exactly once */ } }
}
function readWorkerRow(workerId) {
  // Not `readonly`: the live box process holds this WAL database open, and a read-only handle cannot
  // recover the write-ahead log. A plain read connection is WAL-safe beside the box's own.
  const db = new Database(boxDbFile(), { timeout: 5000 });
  try { return db.prepare('SELECT * FROM worker_sessions WHERE ctm_session_id = ?').get(workerId) || null; }
  finally { try { db.close(); } catch { /* expected */ } }
}

// The command a terminal worker runs: write its report under <dataDir>/worker-reports/<id>.md, then
// exit. `getWorkerStatus` classifies a present report + a dead process as `report_ready` (terminal).
function terminalCmd(workerId) {
  const report = path.join(boxDir, 'worker-reports', `${workerId}.md`);
  return ['-c', `mkdir -p "${path.join(boxDir, 'worker-reports')}" && printf 'synthetic report for %s\\n' '${workerId}' > "${report}" && sleep 0.3 && exit 0`];
}

// --- page-side helpers ---------------------------------------------------------------------------
function readPageBoot(page) {
  return page.evaluate(() => {
    const s = window._ctmState || null;
    const ws = s && s.ws;
    return { hasState: !!s, wsReadyState: ws ? ws.readyState : null, sessionsListDone: s ? typeof s._sessionsListDone : 'no-state' };
  }).catch((error) => ({ evalError: String(error && error.message) }));
}
async function waitForPageReady(page) {
  await page.waitForFunction(
    () => { const s = window._ctmState; return !!(s && s.ws && s.ws.readyState === 1 && s._sessionsListDone); },
    null,
    { timeout: HANG_GUARD_MS, polling: 100 },
  ).catch(async (error) => { throw new Error(`${error.message}\npage boot state: ${JSON.stringify(await readPageBoot(page))}`, { cause: error }); });
}
/** Create a session on the page's own authenticated WebSocket. */
function createSessionViaPage(page, frame) {
  return page.evaluate(({ frame: f, timeoutMs }) => new Promise((resolve, reject) => {
    const ws = window._ctmState && window._ctmState.ws;
    if (!ws || ws.readyState !== 1) { reject(new Error('the page WebSocket is not open')); return; }
    const seen = new Set();
    const timer = setTimeout(() => {
      ws.removeEventListener('message', onMessage);
      reject(new Error(`create timed out for ${f.id} (frame types seen: ${[...seen].join(',') || 'none'})`));
    }, timeoutMs);
    function onMessage(ev) {
      let msg = null;
      try { msg = JSON.parse(ev.data); } catch { return; /* expected: non-JSON lanes are not relay frames */ }
      seen.add(String(msg.type));
      if (msg.type === 'error' || msg.type === 'terminal-protocol-incompatible') {
        clearTimeout(timer); ws.removeEventListener('message', onMessage);
        reject(new Error(`create refused for ${f.id}: ${msg.code || ''} ${msg.message || ''}`));
        return;
      }
      if (msg.type !== 'created' || msg.id !== f.id) return;
      clearTimeout(timer); ws.removeEventListener('message', onMessage);
      resolve({ id: msg.id, machine: msg.machine || '' });
    }
    ws.addEventListener('message', onMessage);
    ws.send(JSON.stringify(f));
  }), { frame, timeoutMs: CREATE_TIMEOUT_MS });
}
function boxWorkerFrame(id, label) {
  return { type: 'create', id, label, cmd: 'bash', args: terminalCmd(id), cwd: '/tmp', cols: 100, rows: 30, agentRole: 'worker' };
}
function boxLiveFrame(id, label) {
  return { type: 'create', id, label, cmd: 'bash', args: ['-c', 'exec cat'], cwd: '/tmp', cols: 100, rows: 30, agentRole: 'worker' };
}
/** The page's own view of the worker rows: meta.agentRole / meta.workerTerminal for each id. */
function readWorkerMeta(page, ids) {
  return page.evaluate((list) => {
    const out = {};
    for (const id of list) {
      const s = window._ctmState && window._ctmState.sessions && window._ctmState.sessions.get(id);
      out[id] = s ? { agentRole: s.meta && (s.meta.agentRole || s.meta.agent_role) || '', workerTerminal: s.meta && s.meta.workerTerminal === true, machine: s.meta && s.meta.machine || '' } : null;
    }
    return out;
  }, ids);
}
const CLEAR_BTN = '.worker-clear[data-worker-clear="__leadless__"]';
function readClearButton(page) {
  return page.evaluate((sel) => {
    const b = document.querySelector(sel);
    if (!b) return null;
    return { text: String(b.textContent || '').trim(), label: b.dataset.clearLabel || '', clearing: b.classList.contains('is-clearing'), busy: b.getAttribute('aria-busy') || '' };
  }, CLEAR_BTN);
}
function clickClearButton(page) {
  // `.click()` runs the inline onclick synchronously, so the returned text is the post-click state
  // (retireWorkers flips the label to "Clearing…" before its first await).
  return page.evaluate((sel) => {
    const b = document.querySelector(sel);
    if (!b) throw new Error('clear button not found');
    b.click();
    return { afterClickText: String(b.textContent || '').trim(), clearing: b.classList.contains('is-clearing') };
  }, CLEAR_BTN);
}
function readToasts(page) {
  return page.evaluate(() => Array.from(document.querySelectorAll('#toast-container .toast')).map((el) => {
    const msg = el.querySelector('.toast-msg');
    return { text: String((msg ? msg.textContent : el.textContent) || '').trim(), cls: String(el.className || '') };
  }));
}
/**
 * The hub's OWN `{type:'list'}` reply, read straight off the page socket — the server payload BEFORE the
 * client tree touches it. Diagnostic only (it never decides the verdict): it separates "the hub never
 * put the box rows in the payload" from "the payload had them and the client dropped them".
 */
function probeHubList(page, ids) {
  return page.evaluate(({ wanted, timeoutMs }) => new Promise((resolve, reject) => {
    const ws = window._ctmState && window._ctmState.ws;
    if (!ws || ws.readyState !== 1) { reject(new Error('the page WebSocket is not open')); return; }
    const timer = setTimeout(() => { ws.removeEventListener('message', onMessage); reject(new Error('no sessions reply within the probe window')); }, timeoutMs);
    function onMessage(ev) {
      let msg = null;
      try { msg = JSON.parse(ev.data); } catch { return; /* expected: non-JSON lanes are not list frames */ }
      if (msg.type === 'sessions-delta') return; // the resolved list-pass frame is 'sessions'
      if (msg.type !== 'sessions') return;
      clearTimeout(timer); ws.removeEventListener('message', onMessage);
      const rows = Array.isArray(msg.sessions) ? msg.sessions : [];
      const byId = {};
      for (const row of rows) if (wanted.includes(row.id)) byId[row.id] = { agentRole: row.agentRole || row.agent_role || '', workerTerminal: row.workerTerminal === true, machine: row.machine || '', machineName: row.machineName || '' };
      resolve({
        totalRows: rows.length,
        machinesPending: msg.machinesPending,
        complete: msg.complete,
        remoteRowCount: rows.filter((row) => row.machine).length,
        wanted: byId,
        clientMapIds: Array.from((window._ctmState.sessions || new Map()).keys()),
      });
    }
    ws.addEventListener('message', onMessage);
    ws.send(JSON.stringify({ type: 'list' }));
  }), { wanted: ids, timeoutMs: hangGuardMsFor(__filename) });
}
/**
 * Bring the worker group on screen before a shot. The dashboard boots on the "#setup" view with the
 * sidebar collapsed, and the worker group lives in the sidebar's Active Sessions tree — so a shot
 * taken as-is shows the Setup page and no button. Switch to Sessions, un-collapse the sidebar, put
 * the group in the middle of the viewport, then let the frame settle.
 */
async function showWorkerGroup(page, selector) {
  await page.evaluate((sel) => {
    try { if (typeof window.navTo === 'function') window.navTo('sessions'); } catch { /* expected: a shell-less page still gets its shot */ }
    const sidebar = document.getElementById('sidebar');
    if (sidebar) sidebar.classList.remove('collapsed');
    const el = document.querySelector(sel);
    if (el && typeof el.scrollIntoView === 'function') el.scrollIntoView({ block: 'center', inline: 'nearest' });
  }, selector).catch(() => { /* expected: a page mid-navigation still gets its shot */ });
  await page.waitForTimeout(300);
}
/**
 * What is actually painted where the selector points: geometry, the top-most element at its centre
 * (so a covering panel is visible in the transcript, not only in the pixels) and the sidebar width.
 * Diagnostic only — it never decides the verdict.
 */
function readOnScreen(page, selector) {
  return page.evaluate((sel) => {
    const setup = document.getElementById('setup-panel');
    const sidebar = document.getElementById('sidebar');
    const el = document.querySelector(sel);
    if (!el) return { found: false, setupDisplay: setup ? getComputedStyle(setup).display : 'MISSING', sidebarWidth: sidebar ? Math.round(sidebar.getBoundingClientRect().width) : null };
    const cs = getComputedStyle(el);
    const r = el.getBoundingClientRect();
    const top = document.elementFromPoint(Math.round(r.x + r.width / 2), Math.round(r.y + r.height / 2));
    return {
      found: true,
      text: String(el.textContent || '').trim(),
      rect: [Math.round(r.x), Math.round(r.y), Math.round(r.width), Math.round(r.height)],
      inViewport: r.width > 0 && r.height > 0 && r.top >= 0 && r.left >= 0 && r.bottom <= window.innerHeight && r.right <= window.innerWidth,
      topmost: top ? `${top.tagName.toLowerCase()}.${String(top.className || '').split(' ')[0]}` : null,
      topmostIsSelfOrChild: !!top && (top === el || el.contains(top)),
      display: cs.display,
      visibility: cs.visibility,
      opacity: cs.opacity,
      // A `pointer-events: none` host (the toast stack) is painted but transparent to a hit test, so
      // `topmost` names what is UNDER it — which is why the toast reports the terminal.
      pointerEvents: cs.pointerEvents,
      zIndex: cs.zIndex,
      setupDisplay: setup ? getComputedStyle(setup).display : 'MISSING',
      sidebarWidth: sidebar ? Math.round(sidebar.getBoundingClientRect().width) : null,
    };
  }, selector);
}
/**
 * Four PNGs per moment: the viewport, the whole page, a clip of the element itself, and — when the
 * element sits in one — a clip of its `.worker-toggle` group row (arrow + label + button together).
 * Only the viewport file is the one the report names; the rest are for a reader who wants the group
 * alone, without the surrounding page.
 */
async function shot(page, name, selector = CLEAR_BTN) {
  if (!SHOT_DIR) return null;
  fs.mkdirSync(SHOT_DIR, { recursive: true });
  await showWorkerGroup(page, selector);
  const file = path.join(SHOT_DIR, name);
  await page.screenshot({ path: file });
  const full = path.join(SHOT_DIR, name.replace(/\.png$/, '-full.png'));
  await page.screenshot({ path: full, fullPage: true });
  let clip = null;
  const el = page.locator(selector).first();
  if (await el.count()) {
    clip = path.join(SHOT_DIR, name.replace(/\.png$/, '-clip.png'));
    await el.screenshot({ path: clip }).catch(() => { clip = null; /* expected: the row can vanish between the count and the clip */ });
  }
  let toggle = null;
  const row = page.locator('.worker-toggle', { has: page.locator(selector) }).first();
  if (await row.count()) {
    toggle = path.join(SHOT_DIR, name.replace(/\.png$/, '-toggle.png'));
    await row.screenshot({ path: toggle }).catch(() => { toggle = null; /* expected: a re-render can replace the row between the count and the clip */ });
  }
  return { file, full, clip, toggle };
}
/**
 * A fresh browser context per scenario, carrying the ONE init script the dashboard needs: its
 * first-run macOS-permissions nudge fetches `/api/permissions` once per context, and the fixture's
 * request-zone guard flags that read. The wizard test's own idiom pins the "already seen" flag before
 * any page script runs. The context is closed from the test's own cleanup.
 */
async function newContext(browser, t) {
  const context = await browser.newContext({ viewport: VIEWPORT });
  await context.addInitScript(() => {
    try { localStorage.setItem('ctm_mac_perm_autoopen_v1', '1'); } catch { /* expected: storage may be unavailable in a bare context */ }
  });
  // Belt and braces: the nudge's snapshot GET is the one read the fixture's request-zone guard
  // flags, so the same endpoint is answered in-test from the current process. Both the flag above
  // and this route are no-ops for the clear behaviour under test.
  await context.route('**/api/permissions*', (route) => route.fulfill({
    status: 200,
    contentType: 'application/json',
    body: JSON.stringify({ platform: process.platform, rows: [] }),
  }));
  t.after(async () => { try { await context.close(); } catch { /* expected: close() is idempotent */ } });
  return context;
}
/**
 * Hold the hub's retire POST open for `holdMs` and record every body the page puts on the wire. The
 * hold keeps "Clearing…" on screen long enough to read (and to screenshot) instead of racing the box's
 * answer; the record is what proves a single click sent exactly one request.
 */
async function holdRetirePost(page, holdMs) {
  const posts = [];
  await page.route('**/api/sessions/workers/retire', async (route) => {
    posts.push(String(route.request().postData() || ''));
    await new Promise((resolve) => setTimeout(resolve, holdMs));
    await route.continue();
  });
  return posts;
}

// --- fixture -------------------------------------------------------------------------------------
test.before(async () => {
  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-remote-worker-clear-'));
  hubDir = path.join(tmpRoot, 'hub');
  boxDir = path.join(tmpRoot, 'box');
  fs.mkdirSync(hubDir, { recursive: true });
  fs.mkdirSync(boxDir, { recursive: true });

  // The hub must catalog the box inside the test window, so its hosted-sync sweep runs every second
  // instead of the 10-minute quiet default the shared host env sets; each side also advertises the
  // origin the peer dials back on.
  //
  // The BOX boots with the owner-ask lane off (`CTM_OWNER_ASKS=0` never registers its routes at all —
  // tests-integration/owner-asks-three-instance.test.js asserts the 404). Its `GET /api/owner-asks`
  // builds the local frame synchronously through the permissions producer, which reads the
  // `permissions.declined` settings row INSIDE the request zone (lib/api/owner-asks.js ->
  // lib/macos-permissions-service.js#snapshot -> readSyncedDeclines); the shared
  // tests/request-zone-baseline.json names that read only for the relay and WS doors, so a poll landing
  // during this walk fails the fixture at teardown. Every open dashboard page polls that endpoint on its
  // own throttle, at a moment this walk cannot schedule around. The lane has nothing to do with clearing
  // workers, so the walk boots it off instead of leaving the fixture to chance.
  box = await startServer({
    dataDir: boxDir,
    env: (port, url) => ({ ...hostEnv(BOX_TAG), CTM_CANONICAL_PUBLIC_ORIGIN: url, CTM_SYNC_POLL_INTERVAL_MS: '1000', CTM_OWNER_ASKS: '0' }),
    readyTimeoutMs: HANG_GUARD_MS,
  });
  hub = await startServer({
    dataDir: hubDir,
    env: (port, url) => ({ ...hostEnv(HUB_TAG), CTM_CANONICAL_PUBLIC_ORIGIN: url, CTM_SYNC_POLL_INTERVAL_MS: '1000' }),
    readyTimeoutMs: HANG_GUARD_MS,
  });

  boxInstanceId = await readInstanceId(box);
  const hubInstanceId = await readInstanceId(hub);
  assert.notEqual(hubInstanceId, boxInstanceId, 'the two hosts must be distinct machines');

  const registered = await api(hub, 'POST', '/api/machines', { url: box.url, displayName: BOX_NAME });
  assert.equal(registered.status, 200, `POST /api/machines: ${registered.status} ${registered.text.slice(0, 400)}`);
  assert.equal(registered.body.machine.instanceId, boxInstanceId, 'the pin is the box manifest id');
});

test.after(async () => {
  for (const srv of [hub, box]) {
    if (!srv) continue;
    try { await srv.stop(); } catch { /* expected: stop() is idempotent */ }
  }
  hub = null; box = null;
  if (tmpRoot) fs.rmSync(tmpRoot, { recursive: true, force: true });
});

// --- scenario 1 ----------------------------------------------------------------------------------
test('a box worker group shows "Clear N finished" on the hub page and one click clears it remotely', async (t) => {
  const missing = chromiumMissingReason();
  if (missing) { t.skip(`playwright chromium unavailable — ${missing}`); return; }

  const { chromium } = require('playwright');
  const browser = await chromium.launch({ headless: true });
  t.after(async () => { try { await browser.close(); } catch { /* expected */ } });

  // Open the BOX's own page and create the worker sessions there (a hub-forwarded create strips
  // `agentRole`, so the box page is the only way to make a real worker).
  const boxContext = await newContext(browser, t);
  const boxPage = await boxContext.newPage();
  await boxPage.goto(box.url, { waitUntil: 'domcontentloaded', timeout: HANG_GUARD_MS });
  await waitForPageReady(boxPage);

  for (const [id, label] of [[W1, 'synthetic worker 1'], [W2, 'synthetic worker 2'], [W3, 'synthetic worker 3']]) seedWorkerRow(id);
  seedWorkerRow(LIVE);
  for (const id of [W1, W2, W3]) {
    const created = await createSessionViaPage(boxPage, boxWorkerFrame(id, `synthetic worker ${id.slice(-1)}`));
    assert.equal(created.id, id, `box echoed the created worker id (${JSON.stringify(created)})`);
  }
  const live = await createSessionViaPage(boxPage, boxLiveFrame(LIVE, 'synthetic live worker'));
  assert.equal(live.id, LIVE, 'box echoed the live worker id');

  // The three terminal workers must be stamped `workerTerminal` in the box's own map.
  const stamped = await waitFor(async () => {
    const meta = await readWorkerMeta(boxPage, [W1, W2, W3]);
    return [W1, W2, W3].every((id) => meta[id] && meta[id].workerTerminal === true) ? meta : false;
  }, { label: 'the three box workers are stamped workerTerminal in the box map' });
  t.diagnostic(`box-side worker meta: ${JSON.stringify(stamped)}\nbox log tail:\n${boxLogTail(2000)}`);

  // The HUB page sees them as mirror rows with a "Clear 3 finished" button.
  const hubContext = await newContext(browser, t);
  const hubPage = await hubContext.newPage();
  // Hold the forward open: "Clearing…" is a transient state, so it is caught on the DOM and in a
  // screenshot only if the answer is deliberately late. The same route records the wire.
  const retirePosts = await holdRetirePost(hubPage, RETIRE_HOLD_MS);
  // What the hub actually answered for that one POST (status + body), so a clear that never reaches
  // the box is diagnosable from the transcript instead of only from the missing `hidden_at`.
  const retireAnswers = [];
  hubPage.on('response', (res) => {
    if (!res.url().includes('/api/sessions/workers/retire')) return;
    const entry = { status: res.status(), body: '' };
    retireAnswers.push(entry);
    res.text().then((text) => { entry.body = String(text || '').slice(0, 600); }).catch(() => { /* expected: a body already gone */ });
  });
  await hubPage.goto(hub.url, { waitUntil: 'domcontentloaded', timeout: HANG_GUARD_MS });
  await waitForPageReady(hubPage);

  const probe = await probeHubList(hubPage, [W1, W2, W3, LIVE]).catch((error) => ({ error: String(error && error.message) }));
  t.diagnostic(`hub list probe: ${JSON.stringify(probe)}`);

  let meta = null;
  try {
    meta = await waitFor(async () => {
      const m = await readWorkerMeta(hubPage, [W1, W2, W3, LIVE]);
      return (m[W1] && m[W1].workerTerminal && m[W2] && m[W2].workerTerminal && m[W3] && m[W3].workerTerminal) ? m : false;
    }, { label: 'the three box workers reach the hub page as terminal workers' });
  } catch (error) {
    t.diagnostic(`hub-side worker meta (final): ${JSON.stringify(await readWorkerMeta(hubPage, [W1, W2, W3, LIVE]))}`);
    t.diagnostic(`hub log (remote/catalog/peer lines):\n${hubLogTail().split('\n').filter((l) => /remote-catalog|remote-machine|\[catalog|peer|machine|sessions\]/.test(l)).slice(-40).join('\n')}`);
    throw error;
  }
  t.diagnostic(`hub-side worker meta: ${JSON.stringify(meta)}`);

  const before = await waitFor(() => readClearButton(hubPage), { label: 'the hub page renders the leadless worker clear button' });
  assert.equal(before.text, 'Clear 3 finished', `the clear link reads the pinned copy (got ${JSON.stringify(before)})`);
  const beforeShot = await shot(hubPage, 'scenario1-before-click.png');
  t.diagnostic(`on screen (before click): ${JSON.stringify(await readOnScreen(hubPage, CLEAR_BTN))}`);

  // One click: the label flips to "Clearing…" synchronously, the hub forwards, the box clears.
  const clicked = await clickClearButton(hubPage);
  t.diagnostic(`after click: ${JSON.stringify(clicked)}`);
  assert.equal(clicked.afterClickText, 'Clearing…', `the link reads "Clearing…" while the request runs (got ${JSON.stringify(clicked)})`);
  assert.equal(clicked.clearing, true, `the link carries the is-clearing class while the request runs (got ${JSON.stringify(clicked)})`);
  const clearingShot = await shot(hubPage, 'scenario1-clearing.png');
  t.diagnostic(`on screen (mid-request): ${JSON.stringify(await readOnScreen(hubPage, CLEAR_BTN))}`);
  // Still mid-request (the route holds it for 1.5 s): the pending copy must not have fallen back.
  const midFlight = await readClearButton(hubPage);
  assert.equal(midFlight.text, 'Clearing…', `the link still reads "Clearing…" while the held request is in flight (got ${JSON.stringify(midFlight)})`);

  // Let the held request land, then record what the hub answered and what each side logged.
  await hubPage.waitForTimeout(2500);
  const hubFwd = hubLogTail().split('\n').filter((l) => /\[catalog-forward\]/.test(l)).slice(-4);
  const boxRetire = boxLogTail(200000).split('\n').filter((l) => /workers\/retire|workers-retire|worker-retention|\[peer-request\]/.test(l)).slice(-6);
  t.diagnostic(`retire POST bodies: ${JSON.stringify(retirePosts)}\nhub answers: ${JSON.stringify(retireAnswers)}\nhub forward line(s):\n  ${hubFwd.join('\n  ')}\nbox retire/retention line(s):\n  ${boxRetire.join('\n  ')}`);

  // The box's own worker rows must get `hidden_at` set. The window covers the box's own retry: a hide
  // whose stamp loses the box's SQLite write lock is re-attempted 60 s later ([worker-retention] ...
  // will retry hide in 60s), so a busy box is slow here without being wrong.
  const hidden = await waitFor(() => {
    const rows = [W1, W2, W3].map((id) => readWorkerRow(id));
    return rows.every((r) => r && String(r.hidden_at || '').length > 0) ? rows : false;
  }, { label: `the box sets hidden_at on the cleared worker rows (hub answered ${JSON.stringify(retireAnswers)})` });
  t.diagnostic(`box worker rows after clear: ${JSON.stringify(hidden.map((r) => ({ id: r.ctm_session_id, hidden_at: r.hidden_at, terminal_status: r.terminal_status })))}`);
  // The single click put exactly one retire request on the wire, carrying the three finished ids,
  // and the label came back to its count once the request settled.
  assert.equal(retirePosts.length, 1, `one click sends exactly ONE retire POST (got ${JSON.stringify(retirePosts)})`);
  assert.deepEqual((JSON.parse(retirePosts[0] || '{}').ids || []).slice().sort(), [W1, W2, W3].sort(),
    `the one retire body names the three finished workers (got ${retirePosts[0]})`);
  const settled = await waitFor(async () => {
    const b = await readClearButton(hubPage);
    return !b || b.text !== 'Clearing…' ? (b || { gone: true }) : false;
  }, { label: 'the pending copy clears once the request settles' });
  t.diagnostic(`clear link after settle: ${JSON.stringify(settled)}`);

  // The finished workers are gone from the hub page: nothing is left to clear for them.
  const gone = await waitFor(async () => {
    const b = await readClearButton(hubPage);
    if (!b) return { gone: true, why: 'the clear button is gone' };
    return /^Clear\s+3\b/.test(b.text) ? false : { gone: true, why: `the clear button no longer offers 3 (${b.text})` };
  }, { label: 'the hub page stops offering a clear for the three finished workers' });
  t.diagnostic(`hub page after the remote clear: ${JSON.stringify(gone)}`);

  // The hub answered the forwarded clear with a 200 (a refused forward is a non-2xx; its failed-dial
  // line is the `[catalog-forward] route=workers-retire` diagnostic printed above).
  assert.equal(retireAnswers.length, 1, `the hub answered the one retire POST (got ${JSON.stringify(retireAnswers)})`);
  assert.equal(retireAnswers[0].status, 200, `the hub answered the forwarded retire with 200 (got ${JSON.stringify(retireAnswers[0])})`);
  assert.deepEqual((JSON.parse(retireAnswers[0].body || '{}').retired || []).slice().sort(), [W1, W2, W3].sort(),
    `the hub reports the three workers retired (got ${retireAnswers[0].body})`);

  const afterShot = await shot(hubPage, 'scenario1-after-click.png');
  t.diagnostic(`on screen (after clear): ${JSON.stringify(await readOnScreen(hubPage, CLEAR_BTN))}`);
  t.diagnostic(`screenshots: ${JSON.stringify([beforeShot, clearingShot, afterShot])}`);
  await boxPage.close();
  await hubPage.close();
});

// --- scenario 2 ----------------------------------------------------------------------------------
test('an unreachable box yields exactly one plain-words toast with no status code', async (t) => {
  const missing = chromiumMissingReason();
  if (missing) { t.skip(`playwright chromium unavailable — ${missing}`); return; }

  const { chromium } = require('playwright');
  const browser = await chromium.launch({ headless: true });
  t.after(async () => { try { await browser.close(); } catch { /* expected */ } });

  const boxContext = await newContext(browser, t);
  const boxPage = await boxContext.newPage();
  await boxPage.goto(box.url, { waitUntil: 'domcontentloaded', timeout: HANG_GUARD_MS });
  await waitForPageReady(boxPage);
  for (const id of [W5, W6]) seedWorkerRow(id);
  for (const id of [W5, W6]) await createSessionViaPage(boxPage, boxWorkerFrame(id, `synthetic worker ${id.slice(-1)}`));
  await waitFor(async () => {
    const m = await readWorkerMeta(boxPage, [W5, W6]);
    return [W5, W6].every((id) => m[id] && m[id].workerTerminal === true) ? true : false;
  }, { label: 'the scenario-2 box workers are stamped terminal' }).catch(async (error) => {
    // The stamp is written by the box on its own read pass, so a busy box (its SQLite write lock is
    // taken by its domain-split work) can lag; name what the box's map and log actually show.
    throw new Error(`${error.message}\nscenario-2 box meta: ${JSON.stringify(await readWorkerMeta(boxPage, [W5, W6]))}\nbox log tail:\n${boxLogTail(2000)}`, { cause: error });
  });

  const hubContext = await newContext(browser, t);
  const hubPage = await hubContext.newPage();
  await hubPage.goto(hub.url, { waitUntil: 'domcontentloaded', timeout: HANG_GUARD_MS });
  await waitForPageReady(hubPage);
  const probe = await probeHubList(hubPage, [W5, W6]).catch((error) => ({ error: String(error && error.message) }));
  t.diagnostic(`scenario-2 hub list probe: ${JSON.stringify(probe)}`);
  const hubMachineName = String(((probe.wanted || {})[W5] || {}).machineName || '');
  const btn = await waitFor(() => readClearButton(hubPage), { label: 'the hub page renders the clear button before the box goes down' });
  t.diagnostic(`scenario-2 clear button before stop: ${JSON.stringify(btn)}`);
  const beforeShot = await shot(hubPage, 'scenario2-before-click.png');
  t.diagnostic(`on screen (scenario 2, before click): ${JSON.stringify(await readOnScreen(hubPage, CLEAR_BTN))}`);

  // Count what the page actually puts on the wire: one click makes at most one in-flight request per
  // key, so this says WHICH mechanism kept the toast count at one (the client guard, the server fold,
  // or both) instead of leaving it to be guessed from the toast alone.
  const retireRequests = [];
  hubPage.on('request', (req) => {
    if (req.method() === 'POST' && req.url().includes('/api/sessions/workers/retire')) retireRequests.push(String(req.postData() || ''));
  });

  // Stop the box (the fixture's own stop), then click twice quickly. The click lands well inside the
  // window where the hub still dials a just-stopped box: the reach sweep only marks a machine
  // `unreachable` after a minute of silence, so the request reaches the dial (and its plain-words
  // refusal) instead of the pre-dial health gate.
  await box.stop();
  await hubPage.waitForTimeout(400);

  const doubleClick = await hubPage.evaluate((sel) => {
    const b = document.querySelector(sel);
    if (!b) throw new Error('the clear button vanished before the click');
    b.click(); b.click();
    return { text: String(b.textContent || '').trim(), busy: b.getAttribute('aria-busy') || '' };
  }, CLEAR_BTN);
  t.diagnostic(`scenario-2 double click: ${JSON.stringify(doubleClick)}`);

  const toasts = await waitFor(async () => {
    const list = await readToasts(hubPage);
    return list.length ? list : false;
  }, { label: 'a clear-failure toast appears' });
  t.diagnostic(`toasts: ${JSON.stringify(toasts)}\nhub log tail:\n${hubLogTail(3000)}`);
  await hubPage.waitForTimeout(700);
  const settled = await readToasts(hubPage);
  // The rapid pair produced exactly ONE request: the second click hit the client's in-flight guard.
  assert.equal(retireRequests.length, 1, `two rapid clicks put exactly ONE retire POST on the wire (got ${JSON.stringify(retireRequests)})`);

  // The clear-failure toast is the one that says nothing was cleared; a fold that failed would leave
  // TWO of them, so the count is taken over exactly those (an unrelated machine-health toast must not
  // mask a real duplicate). Every toast on screen is still checked for a bare status code.
  const clearToasts = settled.filter((row) => /nothing was cleared/i.test(row.text));
  assert.equal(clearToasts.length, 1,
    `exactly ONE "nothing was cleared" toast for two rapid clicks (all toasts: ${JSON.stringify(settled)})`);
  const text = clearToasts[0].text;
  // The refusal names the machine the hub itself reports for these rows (its own view, read off the
  // list payload above — the walk never hard-codes a host name).
  assert.ok(hubMachineName, `the hub reports a machine name for the box rows (probe ${JSON.stringify(probe)})`);
  assert.ok(text.includes(hubMachineName), `the toast names the machine "${hubMachineName}" (got ${JSON.stringify(text)})`);
  for (const row of settled) {
    assert.ok(!/\(\s*\d{3}\s*\)/.test(row.text), `no toast carries a bare status code (got ${JSON.stringify(row.text)})`);
  }

  t.diagnostic(`retire request bodies after the double click: ${JSON.stringify(retireRequests)}`);
  // The toast and the button in one frame, taken while the toast is still up (its 6 s life is the
  // reason this shot sits here rather than at the end of the scenario).
  const toastShot = await shot(hubPage, 'scenario2-toast.png', TOAST_SEL);
  t.diagnostic(`on screen (toast): ${JSON.stringify(await readOnScreen(hubPage, TOAST_SEL))}`);
  t.diagnostic(`on screen (scenario 2, button under the toast): ${JSON.stringify(await readOnScreen(hubPage, CLEAR_BTN))}`);

  // The rapid pair is deduped by the in-flight guard, so drive a SECOND settled request as well: the
  // 30 s per-key fold must keep it on the same single toast node, never stack a duplicate.
  let secondRequest = false;
  if (await readClearButton(hubPage)) {
    await clickClearButton(hubPage).catch(() => null);
    secondRequest = await waitFor(() => (retireRequests.length >= 2 ? true : false),
      { label: 'the settled repeat click sends a second retire request' }).catch(() => false);
  }
  await hubPage.waitForTimeout(700);
  const afterSecond = await readToasts(hubPage);
  t.diagnostic(`after the settled repeat click: requests=${retireRequests.length} toasts=${JSON.stringify(afterSecond)}`);
  assert.equal(afterSecond.filter((row) => /nothing was cleared/i.test(row.text)).length, 1,
    `the folded toast is still ONE node after a second request (sent=${secondRequest}, got ${JSON.stringify(afterSecond)})`);

  const afterShot = await shot(hubPage, 'scenario2-after-click.png');
  t.diagnostic(`on screen (scenario 2, after both clicks): ${JSON.stringify(await readOnScreen(hubPage, TOAST_SEL))}`);
  t.diagnostic(`screenshots: ${JSON.stringify([beforeShot, toastShot, afterShot])}`);
  await boxPage.close();
  await hubPage.close();
});
