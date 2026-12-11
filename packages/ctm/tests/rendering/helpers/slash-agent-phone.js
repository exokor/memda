'use strict';
// Harness helper: a render-lane CTM pair
// whose PATH `claude` is tests/fixtures/slash-command-agent/claude, plus the phone shell (/m/) at
// 390x844 sitting on a live session of it.
//
// Why this helper restarts the pair instead of trusting the boot: dev-server.js publishes
// tests/fixtures/resume-agents/claude as `claude` unless CTM_RENDER_CLAUDE_FIXTURE names another
// source file, and its _renderEnv() reads that variable PER BOOT in the test WORKER process.
// Specs cannot arm the variable before the pair boots -- tools/render-spec-lint.js requires
// installRenderIsolation(test) to be the first registration, so the pair is always born on the
// default fixture -- so every caller pays exactly one restart here. "Published as `claude`" is then
// verified against the bytes actually copied into the pair's fakeBin rather than assumed (a wrong
// TUI published under that name would make a passing spec meaningless).
//
// Nothing here touches a product path: it is dev-server.js + terminal-helpers.js + the fixture.

const fs = require('node:fs');
const path = require('node:path');
const { resolveRepoRootByBinDir, binDirName } = require('@memda/shared/repo-root');
const { projectDirs } = require('../../../../../tools/lib-repo-layout');
const { waitFor } = require('../../../../../tools/wait-for');
const devServer = require('./dev-server');
const { createSession: createSessionOnPage } = require('./terminal-helpers');

const ROOT = resolveRepoRootByBinDir(__dirname);
const CTM_DIR = path.join(ROOT, projectDirs(ROOT).ctm);
const SLASH_AGENT_FIXTURE = path.join(CTM_DIR, 'tests', 'fixtures', 'slash-command-agent', 'claude');

// The lane's evidence dir (tools root, gitignored `.lane/`). Screenshots and side-cars are
// written here, never into the repo tree and never committed.
const PHONE_EVIDENCE_DIR = path.join(ROOT, '.lane', 'evidence', 'wp6');

const PHONE_VIEWPORT = Object.freeze({ width: 390, height: 844 });
// The fixture's idle-composer footer; the server's own state detectors use the same literal
// (workers/state-detectors/claude-code.js CLAUDE_IDLE_FOOTER_LINE_RE).
const READY_MARKER = '? for shortcuts';
const STEP_TIMEOUT_MS = Math.max(15_000, Number(process.env.CTM_SLASH_PHONE_STEP_TIMEOUT_MS || 60_000));

/** `<dataDir>/home/<bin dir>/claude` -- the path _renderEnv() copies the published fixture to. */
function publishedClaudePath() {
  const { dataDir } = devServer.getServerInfo();
  return path.join(dataDir, 'home', binDirName(ROOT, { root: ROOT }), 'claude');
}

/** True when the pair's published `claude` is this fixture, byte for byte. */
function publishedIsSlashAgent() {
  try {
    return fs.readFileSync(publishedClaudePath()).equals(fs.readFileSync(SLASH_AGENT_FIXTURE));
  } catch { /* expected: no pair booted yet, or no fakeBin */ return false; }
}

/**
 * Guarantee a dev pair that runs the slash-command fixture as `claude`.
 * @param {{file: string}} testInfo the runner's `test.info()` (its `file` keeps restartServer's
 *   fileKey identical to installRenderIsolation's, so the override lives exactly one spec file)
 * @param {{page?: import('@playwright/test').Page}} [options] `page` = the spec's desktop page
 *   fixture; createSession() drives the server's real WS `create` path through it.
 * @returns {Promise<{url: string, dataDir: string, fixturePath: string, restarted: boolean,
 *   createSession: (o: {cwd: string, env?: object, args?: string[], readyText?: string}) => Promise<string>,
 *   stop: () => void}>}
 */
async function startSlashAgentDevServer(testInfo, options = {}) {
  const previous = process.env.CTM_RENDER_CLAUDE_FIXTURE;
  process.env.CTM_RENDER_CLAUDE_FIXTURE = SLASH_AGENT_FIXTURE;
  const fileKey = (testInfo && testInfo.file) || __filename;
  let restarted = false;
  try {
    if (!publishedIsSlashAgent()) {
      await devServer.restartServer({ fileKey });
      restarted = true;
      if (!publishedIsSlashAgent()) {
        throw new Error(`slash-agent-phone: ${SLASH_AGENT_FIXTURE} is not what the pair published as \`claude\``);
      }
    }
  } catch (error) {
    if (previous === undefined) delete process.env.CTM_RENDER_CLAUDE_FIXTURE;
    else process.env.CTM_RENDER_CLAUDE_FIXTURE = previous;
    throw error;
  }
  const { port, dataDir } = devServer.getServerInfo();
  return {
    url: `http://127.0.0.1:${port}`,
    dataDir,
    fixturePath: SLASH_AGENT_FIXTURE,
    restarted,
    /** Create a session running the fixture, through the server's own WS `create` frame. */
    async createSession({ cwd, env = {}, args = [], readyText = READY_MARKER } = {}) {
      const page = options.page;
      if (!page) {
        throw new Error('slash-agent-phone: createSession needs the spec\'s desktop page -- pass { page } to startSlashAgentDevServer');
      }
      return createSessionOnPage(page, 'claude', args, { cwd, env, readyText });
    },
    /** Restore the ambient variable: `workers: 1` reuses this process for later spec files. */
    stop() {
      if (previous === undefined) delete process.env.CTM_RENDER_CLAUDE_FIXTURE;
      else process.env.CTM_RENDER_CLAUDE_FIXTURE = previous;
    },
  };
}

/**
 * Open the phone shell on `sessionId`'s detail view and record its `terminal-tail` frames.
 * The frames are read off the real socket (`page.on('websocket')`), not off a mock, so a spec
 * asserts on what the server actually sent.
 *
 * Pass `relayDelayMs` to model a slow RELAY — the phone saw frames late while
 * the real screen repainted under them, so its fingerprint was stale when Close arrived. The delay is
 * a `page.routeWebSocket` proxy over the phone's one socket (`ws://<host>/?caps=sessions-poke`), which
 * holds EVERY server→phone frame for that many ms; the phone's own sends pass straight through.
 * `routeWebSocket` mocks `WebSocket` in the page, so `page.on('websocket')` no longer fires for it —
 * this helper then feeds `tailFrames`/`subscribeFrames` from the proxy instead, so the waits and the
 * app still see the SAME frames. The proxy's engagement is reported on `page.__ctmSlashPhone.relay`.
 */
async function openPhone(browser, url, sessionId, options = {}) {
  const context = await browser.newContext({
    viewport: { ...PHONE_VIEWPORT, ...(options.viewport || {}) },
    isMobile: true,
    hasTouch: true,
    deviceScaleFactor: options.deviceScaleFactor || 2,
    ...(options.contextOptions || {}),
  });
  const tailFrames = [];
  const subscribeFrames = [];
  const restarts = [];
  // The browser-side answer to every phone outbox POST (`POST /api/remote/messages`), recorded
  // off the real socket so a spec can assert on what the SERVER answered (its `outcome`),
  // not only on what the card drew. `requestType` is the envelope's own `message.type`.
  const remoteResults = [];
  // Relay-delay stats. `delayMs > 0` means the phone's one socket is proxied and
  // every server→phone frame is held that long; `intercepted`/`framesForwarded` prove the proxy
  // actually engaged (a spec asserts them, so a silently-unmatched route cannot pass as "delayed").
  const relay = {
    delayMs: Number(options.relayDelayMs) > 0 ? Number(options.relayDelayMs) : 0,
    intercepted: false,
    sockets: 0,
    framesForwarded: 0,
  };

  /** A phone-wire frame is JSON text (or a Buffer of it); anything else is not a wire message. */
  const parseWire = (raw) => {
    try { return JSON.parse(typeof raw === 'string' ? raw : raw.toString('utf8')); } catch { /* expected: a non-JSON/binary frame is not a wire message */ return null; }
  };
  /** Record one server→phone frame (the phone's own view of the session). */
  const recordIncoming = (message) => {
    if (!message) return;
    if (message.type === 'terminal-tail' && message.id === sessionId) {
      tailFrames.push({ seq: message.seq, text: String(message.text || ''), at: Date.now() });
    } else if (message.type === 'restarting' && message.id === sessionId) {
      // CTM decided the provider died ("crashed (exit 0)"). Recorded, never swallowed.
      restarts.push({ at: Date.now(), exitCode: message.exitCode, signal: message.signal });
    }
  };
  /** Record one phone→server frame the spec watches (`subscribe-terminal-tail`). */
  const recordOutgoing = (message) => {
    if (!message || message.type !== 'subscribe-terminal-tail') return;
    subscribeFrames.push({ sessionId: String(message.sessionId || ''), screen: message.screen === true, at: Date.now() });
  };

  const page = await context.newPage();
  page.on('response', async (response) => {
    if (!response.url().includes('/api/remote/messages')) return;
    let requestType = '';
    try { requestType = String(response.request().postDataJSON()?.message?.type || ''); } catch { /* expected: a non-JSON request body */ }
    let payload = null;
    try { payload = await response.json(); } catch { /* expected: a non-JSON response body */ }
    remoteResults.push({ at: Date.now(), status: response.status(), requestType, payload });
  });
  if (relay.delayMs > 0) {
    // PROXY the phone's one session socket (app.js:5577 `ws://<host>/?caps=sessions-poke`) and
    // hold EVERY server→phone frame for `relay.delayMs`. The phone's own sends pass straight through.
    // `routeWebSocket` mocks `WebSocket` in the page, so `page.on('websocket')` no longer fires for it;
    // this proxy is then the ONE recorder, keeping `tailFrames` in step with what the app itself gets.
    await page.routeWebSocket((wsUrl) => wsUrl.pathname === '/', (ws) => {
      relay.intercepted = true;
      relay.sockets += 1;
      const server = ws.connectToServer();
      ws.onMessage((raw) => { recordOutgoing(parseWire(raw)); server.send(raw); });
      server.onMessage((raw) => {
        relay.framesForwarded += 1;
        setTimeout(() => { recordIncoming(parseWire(raw)); ws.send(raw); }, relay.delayMs);
      });
    });
  } else {
    page.on('websocket', (socket) => {
      socket.on('framereceived', (frame) => recordIncoming(parseWire(frame.payload)));
      // The phone's OWN `subscribe-terminal-tail` frames, so a spec can prove
      // the detail view carries no `screen: true` opt-in outside a slash window (and never a headless read).
      socket.on('framesent', (frame) => recordOutgoing(parseWire(frame.payload)));
    });
  }
  page.__ctmSlashPhone = { sessionId, tailFrames, subscribeFrames, restarts, remoteResults, relay };

  await page.goto(`${url}/m/`, { waitUntil: 'domcontentloaded' });
  // The page only publishes its test surface on loopback (public/m/app.js), which is where the
  // render pair lives; waiting for it also waits for the module to have booted.
  await page.waitForFunction(() => !!window.__CTM_MOBILE_TEST__, null, { timeout: STEP_TIMEOUT_MS });
  // Loopback is trusted: no auth mocking is needed for the private (verified) state.
  await page.waitForFunction(
    () => window.__CTM_MOBILE_TEST__.privateStateSnapshot().ready === true,
    null,
    { timeout: STEP_TIMEOUT_MS },
  );
  await page.evaluate((id) => window.__CTM_MOBILE_TEST__.openDetail(id), sessionId);
  await page.waitForFunction(
    () => document.getElementById('detail-view')?.classList.contains('active') === true,
    null,
    { timeout: STEP_TIMEOUT_MS },
  );
  return page;
}

/** Type `text` into the phone's composer and tap Send (the composer is a contenteditable). */
async function sendPhoneComposer(page, text) {
  await page.locator('#detail-input').click();
  await page.keyboard.type(text);
  await page.locator('#detail-send').click();
}

/**
 * Open the phone's send menu (the widget a long press on Send opens) and tap "Send Esc", the
 * phone's own control for writing ESC to the session's terminal.
 *
 * Keyboard path, not a synthetic long press: public/m/app.js `handleSendButtonKeydown` opens the
 * menu for ArrowUp/ContextMenu on `#detail-send`, and `showSendMenu({ focus: true })` moves focus
 * onto its first item; `sendEscapeToSession` then queues `session.cancel_stream` for the active
 * session and hides the menu itself (public/m/app.js:12262).
 */
async function sendPhoneEscape(page) {
  const send = page.locator('#detail-send');
  await send.focus();
  await send.press('ArrowUp');
  const menu = page.locator('#send-menu');
  const escOption = page.locator('#send-esc-option');
  await escOption.waitFor({ state: 'visible', timeout: STEP_TIMEOUT_MS });
  await escOption.click();
  // sendEscapeToSession() hides the menu first thing, so this is a cheap barrier before the tail
  // frame wait below -- it proves the tap reached the handler.
  await menu.waitFor({ state: 'hidden', timeout: STEP_TIMEOUT_MS });
}

/** Wait until a `terminal-tail` frame for the phone page's session contains `text`. */
async function waitForPhoneTailText(page, text, { timeout = STEP_TIMEOUT_MS } = {}) {
  const state = page.__ctmSlashPhone;
  if (!state) throw new Error('slash-agent-phone: waitForPhoneTailText needs a page from openPhone()');
  const label = `terminal-tail frame containing ${JSON.stringify(text)}`;
  try {
    return await waitFor(() => state.tailFrames.find((frame) => frame.text.includes(text)), {
      timeoutMs: timeout,
      label,
    });
  } catch (error) {
    const tails = state.tailFrames.slice(-3).map((frame) => `seq=${frame.seq} ${JSON.stringify(frame.text.slice(-120))}`);
    throw new Error(`slash-agent-phone: no ${label} in ${timeout} ms (${state.tailFrames.length} frames; last: ${tails.join(' | ') || 'none'})`, { cause: error });
  }
}

/**
 * The client-side liveness the desktop page holds for a session: `_processExited` is set from the
 * server's own `exit`/`restarting` frames (public/js/... `_ctmState.sessions`), so it is the exact
 * "crashed" verdict S8 was about, without depending on any API scope.
 */
async function desktopSessionState(page, sessionId) {
  return page.evaluate((id) => {
    const session = window._ctmState && window._ctmState.sessions.get(id);
    if (!session) return { gone: true };
    return {
      gone: false,
      exited: session._processExited === true,
      exitCode: session._exitCode === undefined ? null : session._exitCode,
      restoreDeferred: session._restoreDeferred === true,
    };
  }, sessionId);
}

/**
 * The server's own liveness verdict for the session, read from the phone page (same origin, so the
 * request carries whatever auth the page has). `restoreDeferred` is the state a crash left the
 * session in.
 *
 * This reads the standup card with `?force=1` -- the route's own cache bypass -- instead of
 * the plain (materialized-snapshot) read the first version used. The plain read is served from a
 * cache a WebSocket-created session never dirties, so it can legitimately answer 200 without the
 * session; `?force=1` rebuilds from live state once and returns the same card. There is no
 * per-session HTTP read that reports these two facts (no `GET /api/sessions/<id>` route exists;
 * `/api/stream/status` and `/api/recent-sessions` were checked and carry neither), and
 * `_sessionPayload`'s `restoreDeferred` is a DIFFERENT computation (`!!s._restoreDeferred`, without
 * the `&& !terminalLive` the card applies), so the card stays the only source of the pair.
 */
async function phoneSessionLiveness(page, sessionId) {
  return page.evaluate(async (id) => {
    // `?force=1` is the route's own cache bypass (`server/parts/19-mark-server.js:911-913`
    // -> `_refreshStandupMaterializedSnapshot({force:true})`, :800-830). The plain read is served
    // from the materialized snapshot (`_standupSnapshotForRequest`, :854-888), which a
    // WebSocket-created session never dirties, so the first plain read can legitimately return 200
    // with the session absent -- one cache-bypassing request, no wait and no poll.
    const response = await fetch('/api/sessions/standup?force=1', {
      headers: { accept: 'application/json', 'cache-control': 'no-cache' },
    });
    if (!response.ok) return { ok: false, found: false, status: response.status, sessionStatus: '' };
    const body = await response.json();
    const found = (body.sessions || []).find((session) => session.id === id || session.ctmSessionId === id);
    if (!found) {
      return {
        ok: false,
        found: false,
        status: response.status,
        sessionStatus: '',
        snapshotSource: String(body.snapshotSource || ''),
        rowCount: (body.sessions || []).length,
      };
    }
    return {
      ok: true,
      found: true,
      status: response.status,
      // The same two facts, computed the same way the row itself computes them:
      // `terminalLive` = `remoteTerminal._isLiveTerminalSession(session)`
      // (server/parts/13-remote-terminal.js:920-922) and `restoreDeferred` =
      // `!!session._restoreDeferred && !terminalLive` (server/parts/19-mark-server.js:675-676).
      terminalLive: found.terminalLive === true || found.activeCtmSession === true,
      restoreDeferred: found.restoreDeferred === true || found.restore_deferred === true,
      sessionStatus: found.status || '',
    };
  }, sessionId);
}

/**
 * The phone card's own state, read from the page (`window.CTMPromptCard.__state()`).
 * @returns {Promise<{open: boolean, sessionId: string, reason: string, closeState: string|null}>}
 */
async function phoneCardState(page) {
  return page.evaluate(() => {
    const card = window.CTMPromptCard;
    if (!card || typeof card.__state !== 'function') return { open: false, sessionId: '', reason: '', closeState: null };
    const state = card.__state() || {};
    return {
      open: state.open === true,
      sessionId: String(state.sessionId || ''),
      reason: String(state.reason || ''),
      closeState: state.closeState == null ? null : String(state.closeState),
    };
  });
}

/** Is the slim "the terminal is showing a screen" banner on screen? */
async function phoneBannerVisible(page) {
  return page.evaluate(() => {
    const el = document.getElementById('phone-screen-banner');
    return !!el && el.hidden !== true;
  });
}

/** Tap the banner's own Open action. */
async function tapBannerOpen(page) {
  await page.locator('#phone-screen-banner-open').click();
}

/**
 * The `screen` flag of every `subscribe-terminal-tail` frame the phone has
 * sent for `sessionId`, in order. A phone that never armed a slash window must send none with `true`
 * (so the server never does a headless screen read for it and its frames stay byte-identical).
 */
async function phoneSubscribeScreens(page, sessionId) {
  const state = page.__ctmSlashPhone;
  if (!state) throw new Error('slash-agent-phone: phoneSubscribeScreens needs a page from openPhone()');
  const id = String(sessionId || state.sessionId || '');
  return (state.subscribeFrames || []).filter((frame) => frame.sessionId === id).map((frame) => frame.screen);
}

/**
 * Open the phone's send menu (ArrowUp on Send, exactly as sendPhoneEscape does) and tap
 * the item with `id` (for example `send-show-terminal-option`).
 */
async function tapSendMenuItem(page, id) {
  const send = page.locator('#detail-send');
  await send.focus();
  await send.press('ArrowUp');
  const menu = page.locator('#send-menu');
  const item = page.locator(`#${id}`);
  await item.waitFor({ state: 'visible', timeout: STEP_TIMEOUT_MS });
  await item.click();
  await menu.waitFor({ state: 'hidden', timeout: STEP_TIMEOUT_MS });
}

/**
 * The outbox answer's outcome record. The card itself reads `response.result.result ||
 * response.result` (public/m/prompt-card.js `onOutboxResult`), and the HTTP envelope is the command
 * runtime's `stampRemoteOutcome` output — so the object carrying `outcome` sits at `result`, at
 * `result.result`, or (a bare denial) at the top level. Dig all three; never guess the nesting.
 */
function remoteOutcomeOf(payload) {
  const candidates = [payload && payload.result && payload.result.result, payload && payload.result, payload];
  for (const candidate of candidates) {
    if (candidate && typeof candidate === 'object' && typeof candidate.outcome === 'string') return candidate;
  }
  return null;
}

/**
 * Wait for the SERVER's own answer to a phone outbox POST. Returns the outcome object
 * (`{ ok, delivered, outcome, input_effect, effect, keys, ... }`). `requestType` filters on the
 * envelope's `message.type` (e.g. `session.screen_keys`); pass '' to accept any.
 *
 * `from` skips the first `from` MATCHING posts, so a caller that has already consumed n answers for a
 * type (e.g. a second Close on the same page) waits for the next one instead of re-reading the old
 * one — a wait that returns a stale entry would assert nothing about the tap it just made.
 */
async function waitForRemoteOutcome(page, requestType, { timeout = STEP_TIMEOUT_MS, from = 0 } = {}) {
  const state = page.__ctmSlashPhone;
  if (!state) throw new Error('slash-agent-phone: waitForRemoteOutcome needs a page from openPhone()');
  const want = String(requestType || '');
  const skip = Number(from) || 0;
  const label = `server outcome #${skip + 1} for ${want || 'any remote POST'}`;
  try {
    return await waitFor(() => {
      let seen = 0;
      for (const entry of state.remoteResults) {
        if (want && entry.requestType !== want) continue;
        seen += 1;
        if (seen <= skip) continue;
        const outcome = remoteOutcomeOf(entry.payload);
        if (outcome) return outcome;
      }
      return null;
    }, { timeoutMs: timeout, label });
  } catch (error) {
    const seen = state.remoteResults.map((entry) => `${entry.requestType || '?'} -> ${JSON.stringify(entry.payload).slice(0, 120)}`);
    throw new Error(`slash-agent-phone: no ${label} in ${timeout} ms (${state.remoteResults.length} remote POST(s); ${seen.join(' | ') || 'none'})`, { cause: error });
  }
}

/** The phone composer's status line (`#composer-status`), trimmed. */
async function phoneComposerStatus(page) {
  return page.evaluate(() => String(document.getElementById('composer-status')?.innerText || '').trim());
}

/**
 * The card's VISIBLE body this instant. `stateTextVisible`/`stateText` are the one
 * sentence block; `gridVisible`/`gridText` are the terminal pane; `paneVisible` is whether the pane
 * is on screen. Visibility is `offsetParent` — a `hidden` node is never a body.
 */
async function phoneCardBody(page) {
  return page.evaluate(() => {
    const visible = (node) => !!node && node.hidden !== true && node.offsetParent !== null;
    const stateText = document.querySelector('#prompt-card .prompt-state-text');
    const grid = document.querySelector('#prompt-card .screen-grid');
    const pane = document.querySelector('#prompt-card .prompt-terminal');
    return {
      stateTextVisible: visible(stateText),
      stateText: String((stateText && stateText.innerText) || '').trim(),
      gridVisible: visible(grid),
      gridText: String((grid && grid.innerText) || '').trim(),
      paneVisible: visible(pane),
    };
  });
}

/** Has ANY tail frame for this page's session contained `text`? (For a NEGATIVE check — that
 *  a phrase never arrived — poll-free: the caller waits for a positive barrier first.) */
async function phoneTailContains(page, text) {
  const state = page.__ctmSlashPhone;
  if (!state) throw new Error('slash-agent-phone: phoneTailContains needs a page from openPhone()');
  return state.tailFrames.some((frame) => frame.text.includes(text));
}

/**
 * Save a phone-viewport screenshot as evidence under the tools root's `.lane/evidence/f3/`
 * (gitignored; never committed). Returns the absolute path written.
 */
async function saveEvidenceShot(page, filename) {
  const dir = path.join(ROOT, '.lane', 'evidence', 'f3');
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, String(filename));
  await page.screenshot({ path: file });
  return file;
}

/**
 * The relay-delay stats for a page opened with `openPhone(…, { relayDelayMs })`.
 * `{ delayMs, intercepted, sockets, framesForwarded }` — a spec asserts `intercepted` and a non-zero
 * `framesForwarded` so a route that silently failed to match cannot pass as "delayed".
 */
function phoneRelay(page) {
  const state = page.__ctmSlashPhone;
  if (!state) throw new Error('slash-agent-phone: phoneRelay needs a page from openPhone()');
  return state.relay;
}

// ── Acceptance walk ────────────────

/** mkdir -p the lane evidence dir (gitignored). Returns its absolute path. */
function ensureEvidenceDir() {
  fs.mkdirSync(PHONE_EVIDENCE_DIR, { recursive: true });
  return PHONE_EVIDENCE_DIR;
}

/** Write a 390x844 screenshot of `page` into the lane evidence dir; returns the path. */
async function capturePhoneScreenshot(page, name) {
  ensureEvidenceDir();
  const file = path.join(PHONE_EVIDENCE_DIR, String(name));
  await page.screenshot({ path: file });
  return file;
}

/** Write a small JSON/text side-car (latency, tap-storm split) into the evidence dir. */
function writeEvidenceFile(name, contents) {
  ensureEvidenceDir();
  const file = path.join(PHONE_EVIDENCE_DIR, String(name));
  fs.writeFileSync(file, String(contents));
  return file;
}

/**
 * This session's delivery receipts, read the phone's own way — the authenticated
 * `GET /api/remote/submissions` the detail view already polls (`public/m/app.js` loadRemoteSubmissions),
 * reached through the page's own `window.__CTM_MOBILE_TEST__.api` seam. Each row is the server's
 * submission record, so `status === 'accepted_by_terminal'` is the terminal-accepted receipt itself.
 */
async function phoneSubmissions(page, sessionId, { limit = 30 } = {}) {
  return page.evaluate(async ({ id, n }) => {
    const data = await window.__CTM_MOBILE_TEST__.api(`/api/remote/submissions?session_id=${encodeURIComponent(id)}&limit=${n}`);
    return Array.isArray(data && data.submissions) ? data.submissions.map((row) => ({
      message_id: String(row.message_id || ''),
      status: String(row.status || ''),
      reason: String((row.result && row.result.reason) || ''),
      preview: String(row.text_preview || ''),
    })) : [];
  }, { id: String(sessionId), n: limit });
}

/**
 * The in-page tap-to-feedback probe, installed on the card's own OPTION LIST (the
 * "a tap on an option marks the row pending at once (client, same frame)").
 *
 * Why the option list and not the key bar: the fixture's `/model` picker draws its selection ONLY as
 * `ESC[7m` inverse video — its text and its cursor are byte-identical on every repaint — and CTM's tail
 * frame is emitted only when the plain text/rows change or `screen.fingerprint` + cursor change
 * (`server/parts/28-terminal-tail.js`; `lib/terminal-fingerprint.js` hashes row STRINGS only and
 * `_normalizeTerminalTailRows` strips ANSI). So a key-bar `↓` moves the fixture's selection without the
 * phone ever receiving a frame: the styled pane cannot repaint it. A ROW TAP does repaint — twice — and
 * both are measured here:
 *   * `pendingMs` — click -> the card's own repaint that marks the tapped row `.pending` (same
 *     frame, client-only): the tap-to-feedback quantity, "the first card repaint that shows the new highlighted
 *     row";
 *   * `settleMs`  — click -> the first frame-driven repaint (the pane grid's text changes): the round
 *     trip ("settle on the next frame whose fingerprint differs").
 *
 * Nothing polls: a capture-phase click listener on the option list stamps `performance.now()`, and a
 * MutationObserver on `#prompt-card` (whose `.screen-grid` and `.prompt-options` nodes are refilled in
 * place, never replaced) is the wake.
 *
 * RE-ARMABLE: hiding the card and re-opening it builds a FRESH `#prompt-card` root (the reset
 * card's DOM state on open), which silently detaches both the observer and the delegated listener. This
 * installer is therefore idempotent and safe to call again — it keeps the accumulated `taps`, replaces the
 * observer, and attaches the listener only once per live `.prompt-options` node (a `WeakSet` on `window`).
 */
async function installCardRowTapProbe(page) {
  await page.evaluate(() => {
    const prev = window.__wp6RowProbe;
    const probe = {
      taps: prev && Array.isArray(prev.taps) ? prev.taps.slice() : [],
      pending: null,
      clicks: prev ? Number(prev.clicks) || 0 : 0, // diagnostic counters (read by the spec on a miss)
      fires: prev ? Number(prev.fires) || 0 : 0,
    };
    window.__wp6RowProbe = probe;
    const armed = window.__wp6ArmedLists instanceof WeakSet ? window.__wp6ArmedLists : new WeakSet();
    window.__wp6ArmedLists = armed;
    const root = () => document.querySelector('#prompt-card');
    probe.gridText = () => { const g = root() && root().querySelector('.screen-grid'); return g ? String(g.textContent || '') : ''; };
    probe.optionTexts = () => {
      const r = root();
      if (!r) return [];
      return Array.from(r.querySelectorAll('.prompt-option')).map((n) => String(n.textContent || '').trim());
    };
    // `observe()` reads `window.__wp6RowProbe` at FIRE time (never a captured object), so re-arming the
    // probe on a new root never leaves a stale listener writing into an orphaned record.
    probe.observe = () => {
      const r = root();
      if (!r) throw new Error('slash-agent-phone: no #prompt-card to observe');
      if (probe.observer && typeof probe.observer.disconnect === 'function') probe.observer.disconnect();
      probe.observer = new MutationObserver(() => {
        const p = window.__wp6RowProbe && window.__wp6RowProbe.pending;
        const current = root();
        if (!p || !current) return;
        const live = window.__wp6RowProbe;
        live.fires += 1;
        if (p.pendingMs === null) {
          const row = current.querySelectorAll('.prompt-option')[p.index];
          if (row && row.classList.contains('pending')) p.pendingMs = performance.now() - p.t0;
        }
        if (p.settleMs === null && live.gridText() !== p.gridBefore) p.settleMs = performance.now() - p.t0;
        if (p.pendingMs !== null && p.settleMs !== null) {
          live.taps.push({ index: p.index, pendingMs: p.pendingMs, settleMs: p.settleMs });
          live.pending = null;
        }
      });
      probe.observer.observe(r, { childList: true, subtree: true, attributes: true, characterData: true });
      r.setAttribute('data-wp6-probe', '1');
    };
    // Capture phase, delegated on the list container (the `<li>` wrappers are re-created by every
    // render; the `ul.prompt-options` node is not), so `t0` is stamped BEFORE the card's own handler.
    const list = root() && root().querySelector('.prompt-options');
    if (!list) throw new Error('slash-agent-phone: no .prompt-options to arm');
    if (!armed.has(list)) {
      armed.add(list);
      list.addEventListener('click', (event) => {
        const live = window.__wp6RowProbe;
        const r = root();
        const row = event.target && typeof event.target.closest === 'function' ? event.target.closest('.prompt-option') : null;
        if (!live || !r || !row) return;
        const rows = Array.from(r.querySelectorAll('.prompt-option'));
        live.clicks += 1;
        live.pending = {
          t0: performance.now(), index: rows.indexOf(row), gridBefore: live.gridText(), pendingMs: null, settleMs: null,
          // Tap diagnosis: the CLICKED node's own identity, read at click time — is the node the
          // phone tapped still attached, and is it inside the LIVE `#prompt-card` root? (A detached/stale
          // row would still bubble through this delegated list if the list itself were the stale one.)
          connected: row.isConnected === true,
          inLiveRoot: r.contains(row),
          rowCount: rows.length,
          listIsLive: !!(root() && root().querySelector('.prompt-options') === event.currentTarget),
        };
      }, true);
      // Tap diagnosis (bubble phase, so it runs AFTER the card's own handler on the row button):
      // snapshot what the card did with the tap. If the card enqueued a write, `sent.length` grew and
      // `pendingInput` was armed; if it returned early, the state is untouched — which names the guard.
      list.addEventListener('click', (event) => {
        const live = window.__wp6RowProbe;
        if (!live || !live.pending) return;
        const card = window.CTMPromptCard;
        const st = card && typeof card.__state === 'function' ? card.__state() : null;
        live.afterClick = {
          promptState: st && st.prompt ? String(st.prompt.state || '') : null,
          outcomeCode: st && st.prompt ? String(st.prompt.outcomeCode || '') : null,
          pendingOptionId: st && st.prompt ? String(st.prompt.pendingOptionId || '') : null,
          promptKey: st && st.prompt ? String(st.prompt.key || '') : null,
          promptOptions: st && st.prompt && Array.isArray(st.prompt.options) ? st.prompt.options.length : null,
          answerOptionId: st ? (st.answerOptionId == null ? null : String(st.answerOptionId)) : null,
          refusalCode: st ? String(st.refusalCode || '') : null,
          pendingInput: st ? !!st.pendingInput : null,
          sentCount: st && Array.isArray(st.sent) ? st.sent.length : null,
          sentTail: st && Array.isArray(st.sent)
            ? st.sent.slice(-2).map((e) => ({ envelope: String(e.envelope || ''), actionKey: String((e.opts && e.opts.actionKey) || '') }))
            : null,
        };
      });
    }
    probe.observe();
  });
}

/** The row-tap measurements recorded so far (`[]` until a tap repaints). */
async function readCardRowTapProbe(page) {
  return page.evaluate(() => ({
    taps: ((window.__wp6RowProbe && window.__wp6RowProbe.taps) || []).map((entry) => ({ ...entry })),
    optionTexts: window.__wp6RowProbe ? window.__wp6RowProbe.optionTexts() : [],
    armedRoot: !!document.querySelector('#prompt-card[data-wp6-probe="1"]'),
  }));
}

/** Why a tap produced no record (counters + the in-flight record). */
async function readCardRowTapProbeDiag(page) {
  return page.evaluate(() => {
    const p = window.__wp6RowProbe || {};
    const card = document.querySelector('#prompt-card');
    const grid = card && card.querySelector('.screen-grid');
    return {
      clicks: Number(p.clicks) || 0,
      fires: Number(p.fires) || 0,
      pending: p.pending ? {
        index: p.pending.index, pendingMs: p.pending.pendingMs, settleMs: p.pending.settleMs,
        gridBefore: String(p.pending.gridBefore || '').slice(0, 60),
        connected: p.pending.connected, inLiveRoot: p.pending.inLiveRoot, rowCount: p.pending.rowCount, listIsLive: p.pending.listIsLive,
      } : null,
      // What the card's own handler did with the click (bubble-phase snapshot, taken after it ran).
      afterClick: p.afterClick || null,
      taps: (p.taps || []).length,
      armedRoot: !!card && card.getAttribute('data-wp6-probe') === '1',
      rows: card ? card.querySelectorAll('.prompt-option').length : -1,
      pendingRows: card ? card.querySelectorAll('.prompt-option.pending').length : -1,
      grid: grid ? String(grid.textContent || '').slice(0, 80) : null,
    };
  });
}

/**
 * What the card, its terminal pane and the reflex look like right after a row tap
 * committed `/model`. `screenSeen` is the reflex's own latch — `prompt-card-triggers.js` returns before
 * arming its no-panel settle timer once a real panel has been seen, so `true` here means the
 * reflex never reached this screen (the card hiding is the commit path, not the no-panel close).
 */
async function probeCardAfterCommit(page, sessionId) {
  return page.evaluate((id) => {
    const card = document.getElementById('prompt-card');
    const pane = card && card.querySelector('.prompt-terminal');
    const st = window.CTMPromptCardTriggers.__state();
    const vis = (n) => !!(n && (n.offsetWidth || n.offsetHeight || n.getClientRects().length));
    return {
      cardInDom: !!card, cardRendered: vis(card), cardHiddenAttr: card ? !!card.hidden : null,
      paneRendered: vis(pane), paneHiddenAttr: pane ? !!pane.hidden : null,
      screenSeen: st.screenSeen.get(id) === true, reflexOpenedFor: st.reflexOpenedFor.get(id) || null,
    };
  }, String(sessionId));
}

/** Log {@link probeCardAfterCommit} under the spec's `[wp6]` prefix. */
async function logCardAfterCommit(page, sessionId, label) {
  const probe = await probeCardAfterCommit(page, sessionId);
  console.log(`[wp6] post-commit card probe ${label} ${JSON.stringify(probe)}`);
}

/**
 * Tap diagnostics (phone side): why a row tap produced no probe record. The session's own
 * submissions carry each phone reply's outcome (`status`/`reason`), and the composer/card copy carries
 * the refusal sentence the phone showed, so a refused write is named rather than inferred.
 */
async function logPhoneTapMiss(page, sessionId, label) {
  const submissions = await phoneSubmissions(page, sessionId, { limit: 4 }).catch(() => []);
  const ui = await page.evaluate(() => {
    const card = document.getElementById('prompt-card');
    const st = window.CTMPromptCard.__state();
    return {
      refusalCode: st.refusalCode || '',
      promptState: st.prompt ? String(st.prompt.state || '') : null,
      promptOutcome: st.prompt ? String(st.prompt.outcomeCode || '') : null,
      sentCount: Array.isArray(st.sent) ? st.sent.length : null,
      pendingInput: !!st.pendingInput,
      composer: window.__CTM_MOBILE_TEST__.composerStatusSnapshot(),
      cardHiddenAttr: card ? !!card.hidden : null,
      cardBody: card ? String(card.innerText || '').replace(/\s+/g, ' ').slice(0, 400) : null,
      // Tap diagnosis: the write probe's own record — every envelope the card handed the outbox
      // (empty = the card's own handler returned before `enqueue`), and the outcomes reported back.
      writeProbe: window.__wp6WriteProbe ? {
        total: window.__wp6WriteProbe.all.length,
        tail: window.__wp6WriteProbe.all.slice(-5),
        results: (window.__wp6WriteProbe.results || []).slice(-5),
      } : null,
      // What the CARD itself handed the phone's outbox for the last few taps (the write side), so a tap
      // that never reached the PTY is read off the card's own sent log rather than inferred.
      sentTail: (Array.isArray(st.sent) ? st.sent.slice(-4) : []).map((e) => ({ envelope: String(e.envelope || ''), actionKey: String((e.opts && e.opts.actionKey) || ''), body: JSON.stringify(e.body || {}).slice(0, 220) })),
    };
  }).catch((error) => ({ error: String((error && error.message) || error) }));
  const state = page.__ctmSlashPhone;
  const tails = state ? state.tailFrames.slice(-4).map((f) => ({ seq: f.seq, at: f.at, text: String(f.text || '').slice(-200) })) : null;
  console.log(`[wp6] phone-side tap-miss diag ${label} ${JSON.stringify({ submissions, ui, tails })}`);
}

/** Tap one of the card's detected option rows by index (a real phone tap on the row). */
async function tapCardOptionRow(page, index) {
  await page.locator('#prompt-card .prompt-option').nth(index).click();
}

/**
 * Ground truth: the DESKTOP session's own terminal buffer tail, read without waiting. The
 * phone's tail frames are CTM's own mirror of the PTY; this reads the PTY-side mirror CTM parses, so a
 * tap whose write never reached the terminal is told apart from one whose repaint never reached the phone.
 */
async function readDesktopTerminalTail(page, sessionId) {
  return page.evaluate((id) => {
    const session = window._ctmState && window._ctmState.sessions ? window._ctmState.sessions.get(id) : null;
    const buffer = session && session.term && session.term.buffer ? session.term.buffer.active : null;
    if (!buffer) return { session: !!session, lines: null };
    const lines = [];
    for (let index = 0; index < buffer.length; index += 1) lines.push(String(buffer.getLine(index)?.translateToString(true) || ''));
    const tail = lines.filter((line) => line.trim()).slice(-8);
    return { session: true, lines: tail, queued: (session.writer && Array.isArray(session.writer.queue)) ? session.writer.queue.length : null };
  }, String(sessionId));
}

/**
 * Tap storm: record every `session.screen_keys` write the card hands the phone's
 * outbox AND every outcome the outbox reports back for it. The write side wraps the card's own
 * `enqueue` dep (the same seam the other cases wrap, via `configure()` which MERGES deps); the
 * outcome side wraps the app's `window.CTMPromptCard.onOutboxResult` call, delegating to the real card.
 * The published api is `Object.freeze`d; the override is spread into a fresh object so `[[Set]]` is
 * never asked to shadow an inherited non-writable data property.
 */
async function installCardWriteProbe(page) {
  await page.evaluate(() => {
    // Idempotent: the acceptance walk re-arms its probes after every card re-open, and a second wrap
    // would record each write twice (the seam layers). The recorded writes/results accumulate.
    if (window.__wp6WriteProbe && window.__wp6WriteProbe.installed === true) return;
    const card = window.CTMPromptCard;
    const probe = { installed: true, writes: [], results: [], all: [] };
    window.__wp6WriteProbe = probe;
    const deps = card.__state().deps;
    const originalEnqueue = deps.enqueue;
    card.configure({
      deps: {
        enqueue: (type, body, opts) => {
          // `all` keeps every envelope the card handed the outbox (a row tap writes `session.screen_click`,
          // the key bar `session.screen_keys`), so a tap that produced NO write is told apart from one
          // whose write used a different envelope.
          probe.all.push({ type: String(type || ''), actionKey: String((opts && opts.actionKey) || ''), body: JSON.stringify(body || {}).slice(0, 200) });
          if (type === 'session.screen_keys') {
            probe.writes.push({ keys: Array.isArray(body && body.keys) ? body.keys.map(String) : [], actionKey: String((opts && opts.actionKey) || '') });
          }
          return originalEnqueue(type, body, opts);
        },
      },
    });
    const originalResult = card.onOutboxResult;
    window.CTMPromptCard = Object.freeze({
      ...card,
      onOutboxResult: (entry, response) => {
        const result = (response && response.result) || {};
        const inner = result.result || result;
        probe.results.push({
          actionKey: String((entry && entry.actionKey) || ''),
          type: String((entry && entry.type) || ''),
          ok: !!inner && inner.ok !== false && !inner.error,
          error: String((inner && inner.error) || ''),
        });
        return originalResult.call(card, entry, response);
      },
    });
  });
}

/** The recorded writes and their outcomes. */
async function readCardWriteProbe(page) {
  return page.evaluate(() => ({
    writes: (window.__wp6WriteProbe && window.__wp6WriteProbe.writes) || [],
    results: (window.__wp6WriteProbe && window.__wp6WriteProbe.results) || [],
    all: (window.__wp6WriteProbe && window.__wp6WriteProbe.all) || [],
  }));
}

module.exports = {
  SLASH_AGENT_FIXTURE,
  PHONE_VIEWPORT,
  PHONE_EVIDENCE_DIR,
  READY_MARKER,
  STEP_TIMEOUT_MS,
  startSlashAgentDevServer,
  openPhone,
  sendPhoneComposer,
  sendPhoneEscape,
  waitForPhoneTailText,
  desktopSessionState,
  phoneSessionLiveness,
  phoneCardState,
  phoneBannerVisible,
  tapBannerOpen,
  phoneSubscribeScreens,
  tapSendMenuItem,
  waitForRemoteOutcome,
  remoteOutcomeOf,
  phoneComposerStatus,
  phoneCardBody,
  phoneTailContains,
  saveEvidenceShot,
  phoneRelay,
  ensureEvidenceDir,
  capturePhoneScreenshot,
  writeEvidenceFile,
  phoneSubmissions,
  installCardRowTapProbe,
  readCardRowTapProbe,
  readCardRowTapProbeDiag,
  logCardAfterCommit,
  logPhoneTapMiss,
  tapCardOptionRow,
  readDesktopTerminalTail,
  installCardWriteProbe,
  readCardWriteProbe,
  _publishedClaudePath: publishedClaudePath,
};
