'use strict';
// Playwright helpers for interacting with CTM terminals in the browser.

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const Database = require('better-sqlite3');
const { resolveTableDbPath } = require('../../../lib/domain-db-paths');
const { expect } = require('@playwright/test');
const devServer = require('./dev-server');
const { getServerInfo, freshServerForFile } = devServer;

// The spec file this worker is currently isolated for (set by installRenderIsolation's
// beforeAll). restartServer stamps it into the port file so an env override made by
// restartServer({ env }) lives until the file ends and never longer.
let _currentFileKey = null;
// The runner object of the current worker (installRenderIsolation's own `test` argument). Kept so the
// restartServer wrapper below can extend the RUNNING test/hook's deadline -- see below.
let _currentTest = null;
// A 'same' restart's worst case (stop + reap + a full boot,
// 131 500 ms at the default budget) is larger than Playwright's per-test 60 s, so a correct restart could
// be killed by its CALLER's deadline. The callee's deadline must fit inside the caller's: extend the
// running test/hook timeout by the harness's own restart budget BEFORE the restart stops anything. A
// timeout of 0 means "no limit" (Playwright's own sentinel) and is left alone -- an extension must never
// invent a limit. Playwright gives each test and each hook run its own timeout slot, so the extension is
// scoped to the runnable that asked for it and repeated restarts in one file never compound it.
const restartServer = (options = {}) => {
  if (_currentTest) {
    const info = _currentTest.info();
    if (info.timeout > 0) info.setTimeout(info.timeout + devServer.restartServerBudgetMs());
  }
  return devServer.restartServer({ fileKey: _currentFileKey, ...options });
};
const SESSION_CREATE_TIMEOUT_MS = Math.max(
  15_000,
  Number(process.env.CTM_RENDER_SESSION_CREATE_TIMEOUT_MS || 60_000),
);

function getBaseURL() {
  const { port } = getServerInfo();
  return `http://127.0.0.1:${port}`;
}

function getWSURL() {
  const { port } = getServerInfo();
  return `ws://127.0.0.1:${port}`;
}

/**
 * Navigate to CTM and wait for WebSocket connection.
 */
async function openCTM(page, opts = {}) {
  const hash = typeof opts.hash === 'string' && opts.hash
    ? `#${opts.hash.replace(/^#/, '')}`
    : '';
  // Always enter via /index.html: a bare `/` 302s to /index.html#setup while needsSetup()
  // is true (lib/api/static.js:39, tools/setup.js:115), which hides #tabbar on the Setup panel.
  const entryPath = '/index.html';
  await page.goto(getBaseURL() + entryPath + hash, { waitUntil: 'domcontentloaded' });
  // Wait for the WebSocket connection indicator. No inner timeout: bounded
  // only by the calling test's own hang guard.
  await page.waitForFunction(() => {
    return window._ctmState && window._ctmState.ws && window._ctmState.ws.readyState === 1;
  });
  // Wait for CTM's restore orchestrator to finish its first session-list pass.
  // A plain "WebSocket open" is too early: server-ready may still activate the
  // saved overview/session after the test creates a local fixture, stealing
  // focus from composer/picker assertions.
  await page.waitForFunction(() => {
    return window._ctmState &&
      window._ctmState._serverReady === true &&
      // Published 0.9.33 has serverReady but predates this optional current
      // restore marker. Treat only an explicit false as still in progress.
      window._ctmState._serverReadyOrchestrated !== false;
  });
  await page.evaluate(() => {
    if (!window.__ctmOriginalShowCodingAgentHookSetupDialog && typeof showCodingAgentHookSetupDialog === 'function') {
      window.__ctmOriginalShowCodingAgentHookSetupDialog = showCodingAgentHookSetupDialog;
    }
    showCodingAgentHookSetupDialog = async function() {};
    if (typeof closeCodingAgentHookSetupDialog === 'function') closeCodingAgentHookSetupDialog();
  });
  // closeCodingAgentHookSetupDialog() above is synchronous (models-tab.js), so the
  // overlay's class change has already applied by the time evaluate() resolves --
  // this only needs one paint to land before callers start asserting on the DOM,
  // an event (two animation frames), not a private clock.
  await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
}

/**
 * Create a session running a custom command.
 * Returns the session ID from the server's 'created' response.
 */
async function createSession(page, cmd, args = [], opts = {}) {
  // Track sessions per page so killTrackedSessions(page) can clean them up
  // in afterEach. Without this, the dev server accumulates leaked PTY children
  // (server.js:5238 ws.on('close') only detaches clients, never kills PTYs by
  // design — sessions persist tmux-style across browser refreshes), and macOS
  // jetsam SIGKILLs the dev server after ~17 tests of accumulation.
  if (!page._ctmTrackedSessions) page._ctmTrackedSessions = [];
  // The production delete API intentionally accepts UUID session ids only.
  // Use the same contract here so afterEach can remove durable rows instead of
  // silently accumulating hundreds of undeletable `test-*` sessions.
  const requestedId = opts.id || crypto.randomUUID();
  const sessionId = await page.evaluate(async ({ id, cmd, args, agentType, cols, rows, cwd, env, createTimeoutMs }) => {
    return new Promise((resolve, reject) => {
      const timeout = setTimeout(() => reject(new Error('createSession timeout')), createTimeoutMs);

      function onMessage(ev) {
        try {
          const msg = JSON.parse(ev.data);
          if (msg.type === 'created' && (!id || msg.id === id)) {
            clearTimeout(timeout);
            window._ctmState.ws.removeEventListener('message', onMessage);
            resolve(msg.id);
          } else if (msg.type === 'error' && (!msg.id || msg.id === id)) {
            clearTimeout(timeout);
            window._ctmState.ws.removeEventListener('message', onMessage);
            reject(new Error(`createSession failed: ${msg.code || 'error'}: ${msg.message || ''}`));
          }
        } catch {}
      }
      window._ctmState.ws.addEventListener('message', onMessage);

      window._ctmState.ws.send(JSON.stringify({
        type: 'create',
        id,
        cmd,
        args,
        agentType,
        cwd,
        env,
        cols: cols || 120,
        rows: rows || 30,
      }));
    });
  }, {
    id: requestedId,
    cmd,
    args,
    agentType: opts.agentType,
    cols: opts.cols,
    rows: opts.rows,
    cwd: opts.cwd,
    env: opts.env,
    createTimeoutMs: SESSION_CREATE_TIMEOUT_MS,
  });

  // Wait for the xterm.js Terminal to be initialized in state.
  // onCreated runs asynchronously after the WS message — give it time to
  // call createTerminal + activateTab before we start checking.
  await page.waitForFunction((sid) => {
    const s = window._ctmState && window._ctmState.sessions.get(sid);
    return s && s.term && document.querySelector(`[id="term-${sid}"] .xterm-screen`);
  }, sessionId, { timeout: SESSION_CREATE_TIMEOUT_MS, polling: 250 });

  // A custom PTY fixture can have its own application-level readiness marker.
  // Keep that marker inside the session-creation lifecycle so tests do not
  // start product assertions merely because the xterm shell was mounted.
  if (opts.readyText) {
    await waitForTerminalOutput(page, String(opts.readyText), {
      sessionId,
      timeout: SESSION_CREATE_TIMEOUT_MS,
      // Strengthened: a fixture's readiness marker must mean the client PARSED it, not
      // merely queued/received it. A mid-replay mirror satisfies a queue-only wait and then
      // races every assertion that follows (see `requireParsed` in the probe below).
      requireParsed: true,
    });
  }

  // Wait for the client to actually activate this session as the active tab,
  // not a fixed settle sleep. A client-created session (not a restore
  // announcement) unconditionally calls activateTab(id) on the 'created' ack
  // (public/index.html:19697, and the sessions-list-race branch at :19591) --
  // but that activation lands asynchronously, so under host load a fixed
  // sleep is not long enough to guarantee state.activeTab === sid by the time
  // callers (e.g. sendInput/switchTab-less call sites) assume it. No inner
  // timeout: bounded only by the calling test's own hang guard.
  await page.waitForFunction((sid) => window._ctmState?.activeTab === sid, sessionId);

  // Register for afterEach cleanup. Done after waitForFunction so partial
  // failures (timeout) don't leave a phantom sid in the registry.
  page._ctmTrackedSessions.push(sessionId);

  return sessionId;
}

// The session runtime reset deleted
// `_terminalActivationV2State` / `window.TerminalActivationController` — nothing
// in public/ writes either any more, so the old poll below read `undefined` and
// its `if (!activation || !phases) return true;` fallback passed VACUOUSLY.
// The live equivalent of "activation settled" is the resume-state reducer
// (public/js/resume-state.js, called as `_resumeStateForSession(s)`) reaching a
// settled `.state`.
async function terminalActivationState(page, sessionId) {
  return page.evaluate((sid) => {
    const s = window._ctmState?.sessions?.get(sid);
    if (!s) return null;
    const rs = typeof _resumeStateForSession === 'function' ? _resumeStateForSession(s) : null;
    if (!rs) return null;
    // `terminalInputEnabled`
    // keeps its name here so specs reading this helper field keep working, but it is now the
    // transport-only ownership decision (_terminalInputOwnershipForSession.rawTerminalInputEnabled
    // -- the same predicate that writes xterm's disableStdin), not the retired resume-attempt
    // lease. `frameSeq` had no live source (it was the retired lease's monotonic ack counter)
    // and is dropped.
    const ownership = typeof _terminalInputOwnershipForSession === 'function'
      ? _terminalInputOwnershipForSession(s, rs)
      : null;
    return {
      state: rs.state,
      generation: Number(rs.generation || 0),
      terminalInputEnabled: ownership?.rawTerminalInputEnabled === true,
      blockerCode: String(s._terminalInputOwnership?.blockerCode || rs.blockerCode || ''),
      detail: rs.detail || null,
      claimDisposition: s._geometryClaimDispositionV2 || '',
      claimReason: s._geometryClaimReasonV2 || '',
      role: s._viewerRole || 'primary',
    };
  }, sessionId);
}

// Settled = the reducer has reached a state the UI treats as "done resolving,
// nothing pending" (resume-state.js:482-513 deriveResumeState): LIVE (input
// admitted), AWAITING_USER (a provider prompt is actionable), DEGRADED (input
// admitted past the hard ceiling), ERROR (preflight/spawn failed), or IDLE (no
// resume ever started — e.g. a freshly-created fixture session with no output
// yet). IDLE is included on top of the LIVE/AWAITING_USER/DEGRADED/ERROR
// set because resume-state.js's `inputEnabled` (composer readiness -- this comment used
// to cite the now-retired `terminalInputEnabled` field, which had the identical grouping)
// groups IDLE with LIVE/STREAMING/STALLED for the non-resume branch — i.e. the
// reducer itself treats IDLE as input-ready, matching the old activation-V2 READY.
// The raw transport ownership decision this helper's `terminalInputEnabled` now
// reads does not consult `state`/IDLE at all — it is transport-only by design
// — so this settled-state list is still the composer-readiness contract,
// not a description of the raw ownership predicate. Confirmed live: a
// no-output `setInterval(()=>{},60000)` fixture session (deferred-restore-ready.spec.js
// "Claude startup warnings...") never becomes `live` (nothing painted, never resumed)
// yet was previously admitted instantly by the deleted vacuous-pass poll — without
// IDLE here it now times out for a real reason that isn't a real defect. SPAWNING/
// PREVIEW/STREAMING/SLOW/STALLED are still resolving and must not satisfy the wait.
const TERMINAL_ACTIVATION_SETTLED_STATES = ['live', 'awaiting_user', 'degraded', 'error', 'idle'];

async function waitForTerminalActivationSettled(page, sessionId, opts = {}) {
  // opts.afterSequence is accepted for call-site compatibility (synthetic-cc-tab-switch.spec.js
  // passes a pre-switch checkpoint to avoid reading a STALE settled flag left over from
  // before the switch) but is now a no-op: its only implementation, `_terminalActivationSeq`,
  // is incremented exclusively by `_markTerminalActivationRestoreScheduled`
  // (public/js/terminal/runtime-13.js:1034), which the runtime reset left with
  // zero live callers — the counter never advances, so honoring this check would make every
  // call with `afterSequence` set wait the full timeout and fail, unconditionally, regardless
  // of real state (synthetic-cc-tab-switch's switch-storm test would time out here on an
  // otherwise-fully-settled, fully-painted session). The staleness class this guarded against
  // doesn't exist for `_resumeStateForSession`: unlike the old `_terminalActivationV2State`
  // object (an imperative flag that could persist across a switch until explicitly
  // transitioned), the reducer is pure and recomputes fresh from live signals on every call —
  // there is no stale flag to be defended against.
  //
  // No vacuous pass: if the reducer never reaches a settled state, this throws
  // Playwright's TimeoutError instead of quietly returning true.
  await page.waitForFunction(({ sid, settled }) => {
    const s = window._ctmState?.sessions?.get(sid);
    if (!s?.term) return false;
    if (typeof _terminalActivationRestoreScheduled === 'function' && _terminalActivationRestoreScheduled(s, sid)) return false;
    if (s._activationSettleFitTimer) return false;
    const rs = typeof _resumeStateForSession === 'function' ? _resumeStateForSession(s) : null;
    return !!rs && settled.includes(rs.state);
  }, { sid: sessionId, settled: TERMINAL_ACTIVATION_SETTLED_STATES });
  await page.evaluate(() => new Promise(resolve => {
    requestAnimationFrame(() => requestAnimationFrame(resolve));
  }));
}

/**
 * Kill every session this page's test left live on the dev server, then wait until the server's
 * own session list no longer carries them (the deferred headless-worker retirement included), and
 * delete their durable rows so later pages do not restore hundreds of prior test sessions.
 *
 * Teardown talks to the server over its OWN socket from the Node side, never through the page:
 * a spec may own the page's socket outright (`page.routeWebSocket`, a `ws.send` stub that records
 * without forwarding, a paused `page.clock`), and a teardown probe that went through it waited
 * forever for a reply the server never got. Every wait below ends on a server fact or on this
 * socket's own close event -- an unauthenticated (fixture) token is refused and closes it -- and
 * the calling test's timeout is the only bound. Idempotent; a gone page has nothing to clean.
 */
function openServerProbe(token) {
  return new Promise((resolve) => {
    let ws;
    try { ws = new WebSocket(`${getWSURL()}?token=${encodeURIComponent(token)}`); }
    catch { /* expected: no socket means nothing to clean through it */ resolve(null); return; }
    const waiters = new Set();
    let ended = false;
    function end() {
      if (ended) return;
      ended = true;
      for (const waiter of waiters) waiter(null);
      waiters.clear();
      resolve(null);
    }
    ws.addEventListener('close', end);
    ws.addEventListener('error', end);
    ws.addEventListener('message', (ev) => {
      let msg;
      try { msg = JSON.parse(String(ev.data)); } catch { /* expected: a non-JSON frame is not a reply */ return; }
      if (msg && msg.type === 'sessions' && Array.isArray(msg.sessions)) {
        const rows = msg.sessions.filter((s) => s && s.id);
        for (const waiter of waiters) waiter(rows);
        waiters.clear();
      }
    });
    ws.addEventListener('open', () => resolve({
      // The server-authoritative list (every session it knows, not just this page's subscriptions);
      // null when the socket ended first.
      list() {
        if (ended) return Promise.resolve(null);
        return new Promise((resolveList) => {
          waiters.add(resolveList);
          ws.send(JSON.stringify({ type: 'list' }));
        });
      },
      kill(id) { if (!ended) ws.send(JSON.stringify({ type: 'kill', id })); },
      close() { ended = true; try { ws.close(); } catch { /* expected: already closing */ } },
    }));
  });
}

async function killTrackedSessions(page) {
  const trackedIds = Array.from(new Set(page._ctmTrackedSessions || [])).filter(Boolean);
  page._ctmTrackedSessions = [];
  let token = null;
  try { token = await page.evaluate(() => (window._ctmState ? String(window._ctmState.token || '') : null)); }
  catch { /* expected: the page is gone; afterEach is best-effort */ }
  if (token === null) return;
  const probe = await openServerProbe(token);
  if (!probe) return;
  try {
    const rows = await probe.list();
    if (!rows) return;
    const liveById = new Map(rows.map((s) => [s.id, s]));
    for (const id of trackedIds) {
      if (!liveById.has(id)) liveById.set(id, { id, status: 'exited' });
    }
    const allSids = Array.from(liveById.keys());
    const killSids = Array.from(liveById.values())
      .filter((s) => !['exited', 'stopped', 'failed'].includes(String(s.status || '').toLowerCase()))
      .map((s) => s.id);
    for (const id of killSids) probe.kill(id);
    // The server broadcasts `exit` before its deferred headless-worker retirement, so the proof
    // that the next test gets a drained pool is the list itself no longer carrying the session.
    // Each poll is one list round-trip; `intervals` is the polling cadence, not a verdict.
    if (killSids.length > 0) {
      const killed = new Set(killSids);
      await expect.poll(async () => {
        const live = await probe.list();
        return live === null ? 0 : live.filter((s) => killed.has(s.id)).length;
      }, { timeout: 0, intervals: [100] }).toBe(0);
    }
    if (allSids.length > 0) {
      await Promise.allSettled(allSids.map((id) => fetch(
        `${getBaseURL()}/api/session?id=${encodeURIComponent(id)}&token=${encodeURIComponent(token)}`,
        { method: 'DELETE' },
      )));
    }
    if (process.env.CTM_TEST_DEBUG_CLEANUP) {
      console.log('[cleanup]', JSON.stringify({ found: allSids.length, killed: killSids.length }));
    }
  } finally {
    probe.close();
  }
}

/**
 * Pause server-owned terminal restores while a rendering test intentionally
 * owns xterm's buffer. Direct buffer fixtures otherwise race a delayed
 * snapshot/state-sync keyframe and end up asserting the runner's READY frame.
 */
async function pauseAuthoritativeTerminalFrames(page) {
  await page.evaluate(() => {
    window.__ctmRenderTestAuthoritativeFramesPaused = true;
    if (!window.__ctmRenderTestOriginalOnSnapshot && typeof onSnapshot === 'function') {
      window.__ctmRenderTestOriginalOnSnapshot = onSnapshot;
      onSnapshot = function(msg) {
        if (window.__ctmRenderTestAuthoritativeFramesPaused) return;
        return window.__ctmRenderTestOriginalOnSnapshot(msg);
      };
    }
    if (!window.__ctmRenderTestOriginalOnStateSyncFrame && typeof onStateSyncFrame === 'function') {
      window.__ctmRenderTestOriginalOnStateSyncFrame = onStateSyncFrame;
      onStateSyncFrame = function(msg) {
        if (window.__ctmRenderTestAuthoritativeFramesPaused) return;
        return window.__ctmRenderTestOriginalOnStateSyncFrame(msg);
      };
    }
  });
}

async function resumeAuthoritativeTerminalFrames(page) {
  await page.evaluate(() => {
    window.__ctmRenderTestAuthoritativeFramesPaused = false;
    if (window.__ctmRenderTestOriginalOnSnapshot) {
      onSnapshot = window.__ctmRenderTestOriginalOnSnapshot;
      delete window.__ctmRenderTestOriginalOnSnapshot;
    }
    if (window.__ctmRenderTestOriginalOnStateSyncFrame) {
      onStateSyncFrame = window.__ctmRenderTestOriginalOnStateSyncFrame;
      delete window.__ctmRenderTestOriginalOnStateSyncFrame;
    }
  });
}

/**
 * Install per-file render isolation. Specs call this once at module top, BEFORE any
 * test.describe / test.beforeAll / test.use / test (hooks run in registration order, so
 * the fresh server must exist before a spec's own beforeAll):
 *
 *   const { test } = require('@playwright/test');
 *   const { installRenderIsolation } = require('./terminal-helpers');
 *   installRenderIsolation(test);
 *
 * beforeAll: guarantees a CTM server + fake Memda spawned for THIS spec file on a fresh data
 * dir with the base env (freshServerForFile) -- server-side state (ui_* prefs, saved providers,
 * restartServer env overrides, a stopped fake Memda, leftover sessions) can no longer leak
 * between files.
 *
 * afterEach: kills every session created via createSession() during the test. Without this, the
 * dev server accumulates leaked PTY children + xterm.js worker memory and macOS jetsam
 * SIGKILLs it mid-suite.
 */
// Measured over 104 fresh servers in one push gate: p50 7.4 s, p90 9.2 s, max 29 s.
const SLOW_BOOT_WARN_MS = 15000;

// Pair-health instrumentation: on the FIRST failed case of a spec file, record whether the
// fake Memda and CTM still answer, so a shard that fails 85-119 cases at once can be told apart
// (pair died vs. cases failing on a live pair). Observation only; never throws into the test.
const _pairHealth = { written: new Set(), cases: new Map() };

async function _httpAlive(port, pathname, timeoutMs = 3000, fetchImpl = fetch) {
  if (!Number.isInteger(Number(port))) return false;
  try {
    const response = await fetchImpl(`http://127.0.0.1:${port}${pathname}`, { signal: AbortSignal.timeout(timeoutMs) });
    return response.status < 500;
  } catch { /* expected: refused/timeout is the "dead" observation itself */ return false; }
}

async function probePairHealth(info, { fetchImpl = fetch, groupState = devServer._processGroupState } = {}) {
  const pgid = info?.fakeMemda?.pgid;
  let pgidState = 'unknown';
  try { if (typeof groupState === 'function' && pgid) pgidState = String(groupState(pgid)); } catch { /* expected: state stays unknown */ }
  const [memdaAlive, ctmAlive] = await Promise.all([
    _httpAlive(info?.memdaPort, '/health', 3000, fetchImpl),
    _httpAlive(info?.port, '/api/health', 3000, fetchImpl),
  ]);
  return { fakeMemda: { alive: memdaAlive, pgidState }, ctm: { alive: ctmAlive } };
}

// Counts the case and, on the first failure of `fileKey`, writes pair-health.json into the case's
// output dir. Returns the written path or null.
async function recordPairHealthOnFailure(testInfo, { getInfo = getServerInfo, probe = probePairHealth } = {}) {
  const fileKey = testInfo.file;
  const caseIndex = (_pairHealth.cases.get(fileKey) || 0) + 1;
  _pairHealth.cases.set(fileKey, caseIndex);
  if (testInfo.status === testInfo.expectedStatus || _pairHealth.written.has(fileKey)) return null;
  _pairHealth.written.add(fileKey);
  try {
    const health = await probe(getInfo());
    const target = testInfo.outputPath('pair-health.json');
    fs.writeFileSync(target, JSON.stringify({ ...health, caseIndex, title: testInfo.title, file: path.relative(process.cwd(), fileKey) }));
    return target;
  } catch (error) {
    console.warn(`[render-test] pair-health probe failed: ${error?.message || error}`);
    return null;
  }
}

// ---------------------------------------------------------------------------
// Shared-browser liveness watchdog (nightly, bins 0004/0006/0010/0011).
//
// The render suite shares ONE worker-scoped browser across every test in a worker (config
// `workers: 1`; the built-in `browser` fixture, node_modules/playwright/lib/index.js:91). On
// this host that Chromium periodically stops answering CDP once a test's page has been torn
// down. With `DEBUG=pw:protocol` the previous test's `Target.disposeBrowserContext` is
// acknowledged (`RECV {"id":564,"result":{}}`), the next test's `Target.createBrowserContext`
// is sent and is NEVER answered (+70 ms, then nothing for the whole per-test timeout), and the
// process is still alive afterwards (state `S`, idle in `poll`, unresponsive to the graceful
// close, force killed after ~30 s). Playwright can only report that as
// `Test timeout of 60000ms exceeded while running "beforeEach" hook` at
// terminal-helpers.js:494 plus the misleading `TypeError: Cannot read properties of null
// (reading 'newPage')` from its own `page` fixture -- the `context` fixture never resolved, so
// `page` was built against a null context. 60 s per occurrence, and no cause in the report.
//
// The harness cannot replace that fixture: fixture pools are immutable copies (`test.extend()`
// returns a new TestTypeImpl, lib/common/testType.js:265) and the specs call
// `installRenderIsolation(test)` with the module-level `test` object, ignoring the return
// value. So this takes the other remedy -- probe the shared browser before
// each test, fail fast naming the cause, and release a browser that is provably gone so the
// rest of the test cannot sit on a dead pipe until the per-test timeout. After a failure the
// runner restarts the worker (lib/runner/dispatcher.js:111 `worker.stop(true)`), so the
// remaining tests get a fresh browser and the run continues.
const BROWSER_PROBE_TIMEOUT_MS = 15000;
let _lastFinishedTest = null;

// The launched browser is a child of the worker process; /proc names its pid on Linux and
// nothing elsewhere (the message then omits it).
function browserProcessPid() {
  try {
    const children = fs.readFileSync(`/proc/${process.pid}/task/${process.pid}/children`, 'utf8').trim().split(/\s+/).filter(Boolean);
    for (const pid of children) {
      const comm = fs.readFileSync(`/proc/${pid}/comm`, 'utf8').trim();
      if (/chrome|chromium|headless_shell/i.test(comm)) return Number(pid);
    }
  } catch { /* expected: /proc is unavailable (non-Linux) or the browser already exited */ }
  return null;
}

// One side-effect-free CDP round trip on a browser-scoped session: it creates no context and
// no page, so it is safe to run between tests. Resolves, never rejects; an abandoned probe on
// a wedged browser has its rejection swallowed so it cannot surface as an unhandled rejection
// at test end.
async function probeBrowserOnce(browser, timeoutMs) {
  let timer = null;
  const probe = (async () => {
    const session = await browser.newBrowserCDPSession();
    try { await session.send('Browser.getVersion'); }
    finally { session.detach().catch(() => { /* expected: detach on a wedged/closed browser */ }); }
  })();
  probe.catch(() => { /* expected: abandoned probe on a wedged browser */ });
  const timeout = new Promise((resolve) => { timer = setTimeout(() => resolve(false), timeoutMs); });
  try { return await Promise.race([probe.then(() => true, () => false), timeout]); }
  finally { clearTimeout(timer); }
}

// A loaded host can delay one round trip, so a single silent probe is not a verdict: only a
// browser that is still silent on a second, independent session counts as lost. Worst case is
// 2 x BROWSER_PROBE_TIMEOUT_MS, still inside the 60 s per-test timeout that this replaces.
async function probeBrowserLiveness(browser, timeoutMs = BROWSER_PROBE_TIMEOUT_MS) {
  if (!browser || typeof browser.isConnected !== 'function') return { ok: true, detail: 'no browser object' };
  if (!browser.isConnected()) return { ok: false, detail: 'the browser connection is already closed' };
  if (typeof browser.newBrowserCDPSession !== 'function') return { ok: true, detail: 'browser CDP sessions unsupported' };
  if (await probeBrowserOnce(browser, timeoutMs)) return { ok: true, detail: 'Browser.getVersion answered' };
  if (await probeBrowserOnce(browser, timeoutMs)) return { ok: true, detail: 'Browser.getVersion answered on the second probe' };
  return { ok: false, detail: `no reply to Browser.getVersion in two ${timeoutMs} ms probes` };
}

// A browser that is silent on the CDP pipe never finishes Playwright's graceful close either (the
// failure log shows `<gracefully close start>` then `<kill>` ~30 s later), so it is already a dead
// process that happens to hold an open pipe. Releasing it here is what makes the *rest* of the test
// fail fast: the fixture creation still pending (the next `beforeEach`'s `page`) fails on the closed
// connection at once instead of sitting on the pipe until the per-test timeout, and the runner's
// worker restart then launches a fresh browser for the remaining tests.
function releaseUnresponsiveBrowser(pid) {
  if (!pid) return false;
  try {
    process.kill(pid, 'SIGKILL');
    return true;
  } catch { /* expected: the browser exited between the probe and the release */ }
  return false;
}

function browserLostError(browserName, detail) {
  const pid = browserProcessPid();
  const released = releaseUnresponsiveBrowser(pid);
  return new Error(
    `[render-harness] the shared ${browserName} browser stopped answering CDP before this test: ${detail}` +
    `${pid ? ` (browser pid ${pid})` : ''}; worker pid ${process.pid}` +
    `${_lastFinishedTest ? `, last finished test ${JSON.stringify(_lastFinishedTest)}` : ''}. ` +
    'The process is alive but unresponsive, so Playwright\'s own `context`/`page` fixtures can never ' +
    'resolve: without this check the test burns the whole per-test timeout and then fails with the ' +
    'misleading "TypeError: Cannot read properties of null (reading \'newPage\')". Failing here names the ' +
    'real cause' +
    (released
      ? `, and the unresponsive browser process (pid ${pid}) has been released so the remaining fixture ` +
        'creation fails at once instead of hanging to the per-test timeout; the runner restarts the ' +
        'worker (lib/runner/dispatcher.js:111), which launches a fresh browser for the remaining tests.'
      : '; the runner restarts the worker for the remaining tests, which get a fresh browser.')
  );
}

function installRenderIsolation(test) {
  // This module never imports @playwright/test itself (specs own that import and pass the object in), so
  // this is the only seam through which restartServer's caller-deadline extension can reach the runner.
  _currentTest = test;
  test.beforeAll(async () => {
    // The hook's deadline is the harness's own boot budget (freshServerBudgetMs), not the per-test
    // timeout: a slow-but-successful boot must not be killed by a 60 s hook limit that names no cause,
    // and a real boot failure surfaces as dev-server's own "did not start within ..." error.
    test.setTimeout(devServer.freshServerBudgetMs());
    const fileKey = test.info().file;
    _currentFileKey = fileKey;
    _pairHealth.cases.delete(fileKey); _pairHealth.written.delete(fileKey);
    const result = await freshServerForFile(fileKey);
    if (!result.reused && result.bootMs > SLOW_BOOT_WARN_MS) console.warn(`[render-test] slow fresh server for ${path.basename(fileKey)}: ${result.bootMs} ms`);
  });
  // Registered BEFORE the coverage hook: Playwright builds a hook's fixtures when the hook
  // starts, so this is the only point in the harness that can still see the shared browser
  // before anything (this file's next hook, or the spec's own body) asks for a `page`, whose
  // fixture would hang for the whole per-test timeout on a browser that stopped answering. When
  // the browser is lost the report releases it, so that pending fixture creation fails at once.
  test.beforeEach(async ({ browser, browserName }) => {
    const health = await probeBrowserLiveness(browser);
    if (!health.ok) throw browserLostError(browserName, health.detail);
  });
  test.beforeEach(async ({ page, browserName }) => { await startClientCoverage(page, browserName); });
  test.afterEach(async ({ page }, testInfo) => {
    // Named in the next test's watchdog message: the test whose teardown left the browser silent.
    _lastFinishedTest = testInfo.title;
    // Probe BEFORE cleanup so the observation is the pair as the failed case left it.
    await recordPairHealthOnFailure(testInfo);
    await collectClientCoverage(page, testInfo.file);
    await killTrackedSessions(page);
  });
}

// per-spec client JS coverage RECORDING (Chromium only; never selects anything). Each case's
// page contributes its script URLs; the file's cumulative distinct list is rewritten to
// <CTM_RENDER_OUTPUT_DIR>/coverage/client/f-<fileSeq>.json as { spec, urls }. Errors never fail a test.
const _coverageUrls = new Map();
async function startClientCoverage(page, browserName) {
  if (!process.env.CTM_RENDER_OUTPUT_DIR || browserName !== 'chromium' || !page?.coverage) return;
  try { await page.coverage.startJSCoverage({ resetOnNavigation: false }); }
  catch (error) { console.warn(`[render-test] coverage: start failed: ${error?.message || error}`); }
}
async function collectClientCoverage(page, specFile) {
  const outDir = process.env.CTM_RENDER_OUTPUT_DIR;
  if (!outDir || !page?.coverage) return;
  try {
    const entries = await page.coverage.stopJSCoverage();
    const urls = _coverageUrls.get(specFile) || new Set();
    for (const entry of entries) if (entry && typeof entry.url === 'string' && entry.url) urls.add(entry.url);
    _coverageUrls.set(specFile, urls);
    const { fileSeq } = getServerInfo();
    const target = path.join(outDir, 'coverage', 'client', `f-${fileSeq}.json`);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, JSON.stringify({ spec: path.relative(process.cwd(), specFile).split(path.sep).join('/'), urls: [...urls].sort() }));
  } catch (error) {
    console.warn(`[render-test] coverage: ${error?.message || error}`);
  }
}

/**
 * Extract visible text from the active terminal's buffer.
 */
async function getTerminalText(page, sessionId) {
  try {
    return await page.evaluate((sid) => {
      const root = window._ctmState;
      if (!root || !root.sessions) return '';
      const id = sid || root.activeTab;
      const s = root.sessions.get(id);
      if (!s || !s.term) return '';
      const buf = s.term.buffer.active;
      const lines = [];
      for (let i = 0; i < buf.length; i++) {
        const line = buf.getLine(i);
        if (line) lines.push(line.translateToString(true));
      }
      return lines.join('\n');
    }, sessionId);
  } catch (error) {
    // Dev-build adoption can replace the document while a Playwright poll is sampling it. That
    // transition means terminal state is temporarily unavailable, not that the CTM page failed.
    if (/Execution context was destroyed|Cannot find context/i.test(String(error?.message || error))) return '';
    throw error;
  }
}

// --- LOGICAL terminal lines -------------------
//
// A long value (`CTM_CWD=<data dir>` under the nightly's run-id path) is wider than the terminal, so
// xterm splits it across PHYSICAL rows. `getTerminalText` joins those rows with '\n' and therefore
// punches a newline through the middle of the path; `getTerminalLogicalText` joins the soft-wrapped
// continuation rows the way a terminal does on copy.

/**
 * One session's active-buffer rows as `{ text, isWrapped }`.
 *
 * Runs in the PAGE: `page.evaluate` serializes this function, so it may reference browser globals
 * (`window._ctmState`) and nothing from this module. Exported so the unit test can hand it a
 * fake `window` + fake buffer instead of a browser.
 */
function readTerminalRows(sid) {
  const root = window._ctmState;
  if (!root || !root.sessions) return [];
  const id = sid || root.activeTab;
  const s = root.sessions.get(id);
  if (!s || !s.term) return [];
  const buf = s.term.buffer.active;
  const rows = [];
  for (let i = 0; i < buf.length; i++) {
    const line = buf.getLine(i);
    if (line) rows.push({ text: line.translateToString(true), isWrapped: line.isWrapped === true });
  }
  return rows;
}

/**
 * Join rows into LOGICAL lines. xterm marks a soft-wrapped continuation row with
 * `IBufferLine.isWrapped === true` (https://xtermjs.org/docs/api/terminal/interfaces/ibufferline/);
 * such a row is part of the line above it, so its text is appended with NO newline. Every other row
 * -- including a blank one -- starts a new logical line. Pure, so the rule is unit-tested over a fake
 * buffer without a browser.
 */
function joinLogicalLines(rows) {
  const lines = [];
  for (const row of rows || []) {
    const text = String(row?.text ?? '');
    // `lines.length > 0` guards a buffer whose first row already reads isWrapped (a trimmed/rotated
    // buffer): there is no previous line to continue, so the row starts one.
    if (row?.isWrapped === true && lines.length > 0) lines[lines.length - 1] += text;
    else lines.push(text);
  }
  return lines.join('\n');
}

/**
 * Soft-wrap-aware sibling of `getTerminalText`: the same visible text, joined into LOGICAL lines.
 * `getTerminalText` keeps returning PHYSICAL rows (unchanged -- specs that assert per-row geometry
 * depend on them); a spec that asserts a value wider than the terminal uses this one.
 */
async function getTerminalLogicalText(page, sessionId) {
  try {
    return joinLogicalLines(await page.evaluate(readTerminalRows, sessionId));
  } catch (error) {
    // Same adoption-window disposition as getTerminalText: the document was replaced mid-poll.
    if (/Execution context was destroyed|Cannot find context/i.test(String(error?.message || error))) return '';
    throw error;
  }
}

/**
 * Get terminal dimensions { cols, rows } for a session.
 */
async function getTerminalDimensions(page, sessionId) {
  return page.evaluate((sid) => {
    const id = sid || window._ctmState.activeTab;
    const s = window._ctmState.sessions.get(id);
    if (!s || !s.term) return null;
    return { cols: s.term.cols, rows: s.term.rows };
  }, sessionId);
}

/**
 * Screenshot just the terminal screen element (not the whole page).
 *
 * `opts.mask` (optional): locators to
 * mask out of the capture. Every existing call site omits it and is unaffected — Playwright's
 * `screenshot({ mask })` only changes behavior when the array is non-empty.
 */
async function screenshotTerminal(page, sessionId, opts = {}) {
  const sel = sessionId
    ? `[id="term-${sessionId}"] .xterm-screen`
    : '.term-container.active .xterm-screen';
  const el = page.locator(sel);
  return opts.mask ? el.screenshot({ mask: opts.mask }) : el.screenshot();
}

/**
 * Wait for specific text to appear in the terminal output.
 *
 * [DO-NOT-REVERT] Race-safe wait — fixes flaky stale-tab-recovery
 * "real keyboard input: type and see echo" failure.
 *
 * Two-phase wait:
 *   Phase 1: accept buffer evidence or received queue/DOM text.
 *   Phase 2: active terminals require a real matched-buffer observation,
 *            retained across scroll-out only for the same session, terminal,
 *            writer and write/snapshot generations. Queue drain, writer idle,
 *            and timeout/cancellation counters never prove parsing. Hidden
 *            terminals retain received-only semantics without forcing writes.
 */
async function waitForTerminalOutput(page, text, opts = {}) {
  // A caller timeout remains a hang guard (0 inherits the test lifetime), never
  // a performance verdict. Queue/DOM presence means RECEIVED, not parsed.
  const { sessionId, timeout = 0, requireParsed = false } = opts;
  const probeKey = '__ctmOutputWait_' + crypto.randomUUID();
  let failed = false;
  try {
    await page.evaluate(({ text, sid, key, requireParsed }) => {
      const id = sid || window._ctmState?.activeTab;
      const probe = { session: null, term: null, subscription: null, observed: null };
      window[key] = probe;
      const generation = writer => Math.max(1, Number(writer?._writeGeneration || 0));
      const snapshotGeneration = writer => Number(writer?._snapshotGen || 0);
      const pin = session => {
        probe.session = session;
        probe.term = session.term;
        const writer = session.writer;
        const writeGeneration = generation(writer);
        const snapshotGen = snapshotGeneration(writer);
        probe.subscription = session.term.onWriteParsed?.(() => {
          // A late old-parser event cannot credit a replacement/generation.
          if (probe.current() === session && session.writer === writer
            && generation(writer) === writeGeneration && snapshotGeneration(writer) === snapshotGen) {
            probe.scanBuffer();
          }
        });
      };
      probe.current = () => {
        const session = window._ctmState?.sessions?.get(id);
        if (!session?.term) return null;
        if (probe.session && (session !== probe.session || session.term !== probe.term)) {
          // The client replaced the session or terminal (e.g. cold restore): evidence from
          // the dead terminal is never credited; follow the live pair.
          try { probe.subscription?.dispose(); }
          finally {
            probe.subscription = null;
            probe.observed = null;
            probe.session = null;
            probe.term = null;
          }
        }
        if (!probe.session) pin(session);
        return session;
      };
      probe.scanBuffer = () => {
        const session = probe.current();
        const buffer = session?.term.buffer?.active;
        if (!buffer) return false;
        const lines = [];
        for (let index = 0; index < buffer.length; index++) {
          lines.push(buffer.getLine(index)?.translateToString(true) || '');
        }
        const matched = lines.some(line => line.includes(text))
          || lines.join('\n').includes(text) || lines.join('').includes(text);
        if (matched) probe.observed = {
          writer: session.writer,
          writeGeneration: generation(session.writer),
          snapshotGen: snapshotGeneration(session.writer),
        };
        return matched;
      };
      probe.parsed = () => {
        const session = probe.current();
        const observed = probe.observed;
        return !!(session && observed && session.writer === observed.writer
          && generation(session.writer) === observed.writeGeneration
          && snapshotGeneration(session.writer) === observed.snapshotGen);
      };
      probe.received = () => {
        // Scan first: retain truthful parsed evidence before a later screen replaces it.
        if (probe.scanBuffer() || probe.parsed()) return true;
        const session = probe.current();
        if (!session) return false;
        return !!(session.writer?.queue?.includes(text)
          || document.querySelector(`[id="term-${id}"] .xterm-rows`)?.textContent?.includes(text));
      };
      probe.ready = () => {
        if (probe.scanBuffer() || probe.parsed()) {
          // `requireParsed` callers additionally need nothing still queued behind the
          // marker, so "ready" means the mirror has consumed everything up to it.
          return !requireParsed || !probe.current()?.writer?.queue?.length;
        }
        // A strict caller never accepts the received-only parking branch below.
        if (requireParsed) return false;
        // Only proven-hidden queues park; visible split panes also flush/parse.
        // Missing or unknown visibility cannot establish received-only readiness.
        return !!probe.current() && window._ctmState.activeTab !== id
          && typeof isSessionVisibleInSplit === 'function' && isSessionVisibleInSplit(id) === false;
      };
      probe.current(); // Observe parser events before phase 1 can accept a queue.
    }, { text, sid: sessionId, key: probeKey, requireParsed });
    await page.waitForFunction(key => window[key].received(), probeKey, { timeout });
    await page.waitForFunction(key => window[key].ready(), probeKey, { timeout });
  } catch (error) {
    failed = true;
    throw error;
  } finally {
    try {
      await page.evaluate(key => {
        const probe = window[key];
        try { probe?.subscription?.dispose(); }
        finally { delete window[key]; }
      }, probeKey);
    } catch (cleanupError) {
      if (!failed) throw cleanupError;
      console.warn('[terminal-output-wait] cleanup failed after an earlier error:', cleanupError);
    }
  }
}

/**
 * Switch to a different session tab.
 */
async function switchTab(page, sessionId) {
  // Call activateTab directly — avoids click debounce and tabbar rendering issues
  await page.evaluate((sid) => {
    if (typeof activateTab === 'function') activateTab(sid);
  }, sessionId);
  // Wait for tab activation. No inner timeout: bounded only by the calling
  // test's own hang guard.
  await page.waitForFunction((sid) => {
    return window._ctmState && window._ctmState.activeTab === sid;
  }, sessionId);
  // Snapshot restore completion, event-bound: reuse the same resume-state
  // "settled" predicate waitForTerminalActivationSettled already defines
  // above, instead of a fixed 1000ms sleep.
  await waitForTerminalActivationSettled(page, sessionId);
}

/**
 * Wait until the ACTIVE session's own input-admission gate would ACCEPT a byte.
 *
 * `_ctmSendToTerminal` refuses (false) whenever `_admitTerminalProviderInput`
 * (public/js/terminal/runtime-10.js:390-431) declines the just-in-time authority check. That
 * decision is `rawTerminalInputEnabled`, which the client derives from
 * `CtmTerminalInputPolicy.decideTerminalInput` over live transport facts: `routeLive` is
 * "this exact session has received a server-originated state-sync frame on the CURRENT socket
 * generation" (runtime-12.js:1359-1400). `switchTab` proves activation + snapshot restore
 * settled, but says nothing about that frame, so a freshly activated route can legitimately
 * still read `route_unavailable` for a few frames.
 *
 * This polls the SAME predicate the send path evaluates (a read-only probe: the probe passes
 * no text and only writes the session's own cached `_terminalInputOwnership`), so a caller that
 * must not fire a byte into a refusal waits for the gate instead of racing it. It never sends
 * anything and never asserts product behaviour: a gate that never opens still fails the caller's
 * own subsequent assertion.
 */
async function waitForTerminalInputAdmission(page, sessionId, { timeout = 30_000 } = {}) {
  await page.waitForFunction((sid) => {
    const admit = window._admitTerminalProviderInput;
    if (typeof admit !== 'function') return false;
    try { return admit(sid, 'x').accepted === true; } catch { return false; }
  }, sessionId, { timeout });
}

/**
 * Send keystrokes to the active terminal.
 *
 * `window._ctmSendToTerminal` (public/index.html:6312) returns false when there is no
 * active terminal at all, or when the resume gate/forward-observed-input path refuses the
 * write -- i.e. a silent drop. Throwing on false turns that into an immediate, explanatory
 * failure at the send site (identifying the active tab and the intended text length)
 * instead of leaving the caller to time out later waiting for output that was never sent
 * (the root cause of a since-fixed activeTab race in createSession -- see its own comment).
 * Every existing `expect(await sendInput(...)).toBe(true)` call site is unaffected: this
 * still returns true on success.
 *
 * The refusal message also names the blocker code and the transport facts that produced it, so
 * a refusal is attributable from the failure text alone (and callers that legitimately need to
 * wait for the gate have `waitForTerminalInputAdmission` above).
 */
async function sendInput(page, text) {
  const result = await page.evaluate(({ t }) => {
    const active = window._ctmState?.activeTab || null;
    const session = active ? window._ctmState?.sessions?.get(active) : null;
    const ownership = session?._terminalInputOwnership || null;
    return {
      ok: window._ctmSendToTerminal(t),
      activeTab: active,
      blocker: ownership?.blockerCode || null,
      facts: ownership
        ? { routeLive: ownership.routeLive === true, routeConfirmed: ownership.routeConfirmed === true, socketGeneration: Number(ownership.socketGeneration || 0) }
        : null,
    };
  }, { t: text });
  if (result.ok === false) {
    throw new Error(
      `sendInput refused: activeTab=${result.activeTab} textLength=${text.length}`
      + ` blocker=${result.blocker || 'unknown'} facts=${JSON.stringify(result.facts)}`,
    );
  }
  return true;
}

/**
 * Disable cursor blink to stabilize screenshots.
 */
async function disableCursorBlink(page) {
  await page.evaluate(() => {
    for (const [, s] of window._ctmState.sessions) {
      if (s.term) s.term.options.cursorBlink = false;
    }
  });
}

/**
 * Resize the browser viewport and wait for terminal refit.
 */
async function resizeViewport(page, width, height) {
  await page.setViewportSize({ width, height });
  // Anchor on the resize having actually landed in the page's own JS environment
  // (window.innerWidth/innerHeight, which only update once the browser has applied
  // the new viewport and fired its resize event) instead of a fixed debounce sleep.
  // This helper has no sessionId to poll a specific terminal's own refit against;
  // every existing caller already anchors its own follow-on assertion on the
  // terminal-specific effect it cares about (a waitForTerminalOutput/expect.poll on
  // dims or content), so this only needs to prove the resize itself has landed.
  await page.waitForFunction(
    ({ w, h }) => window.innerWidth === w && window.innerHeight === h,
    { w: width, h: height },
  );
}

/**
 * Get console errors/warnings collected during the test.
 */
function collectConsoleErrors(page) {
  const errors = [];
  page.on('console', (msg) => {
    if (msg.type() === 'error' || msg.type() === 'warning') {
      errors.push({ type: msg.type(), text: msg.text() });
    }
  });
  return errors;
}

/**
 * Cell-level validation: read the character and attributes at a specific buffer position.
 * Returns { char, width, fg, bg, bold, italic, dim } or null if position is invalid.
 */
async function getCellAt(page, row, col, sessionId) {
  return page.evaluate(({ row, col, sid }) => {
    const id = sid || window._ctmState.activeTab;
    const s = window._ctmState.sessions.get(id);
    if (!s || !s.term) return null;
    const buf = s.term.buffer.active;
    const line = buf.getLine(row);
    if (!line) return null;
    const cell = line.getCell(col);
    if (!cell) return null;
    return {
      char: cell.getChars(),
      width: cell.getWidth(),
      fg: cell.getFgColor(),
      bg: cell.getBgColor(),
      bold: !!(cell.isBold && cell.isBold()),
      italic: !!(cell.isItalic && cell.isItalic()),
      dim: !!(cell.isDim && cell.isDim()),
    };
  }, { row, col, sid: sessionId });
}

/**
 * Validate column alignment: check that a specific character appears at expected columns
 * across multiple rows. Catches misalignment caused by wide chars or rendering bugs.
 */
async function checkColumnAlignment(page, rows, expectedCol, expectedChar, sessionId) {
  return page.evaluate(({ rows, col, char, sid }) => {
    const id = sid || window._ctmState.activeTab;
    const s = window._ctmState.sessions.get(id);
    if (!s || !s.term) return { ok: false, error: 'no terminal' };
    const buf = s.term.buffer.active;
    const mismatches = [];
    for (const row of rows) {
      const line = buf.getLine(row);
      if (!line) { mismatches.push({ row, error: 'no line' }); continue; }
      const cell = line.getCell(col);
      const actual = cell ? cell.getChars() : '';
      if (actual !== char) {
        mismatches.push({ row, expected: char, actual, col });
      }
    }
    return { ok: mismatches.length === 0, mismatches };
  }, { rows, col: expectedCol, char: expectedChar, sid: sessionId });
}

/**
 * Get the rendered rows and cols after fitAddon, accounting for subpixel issues.
 * Also returns whether the bottom row is clipped (the FitAddon overshoot bug).
 */
async function checkBottomRowClipping(page, sessionId) {
  return page.evaluate((sid) => {
    const id = sid || window._ctmState.activeTab;
    const s = window._ctmState.sessions.get(id);
    if (!s || !s.term) return null;
    const container = document.querySelector(`[id="term-${id}"]`);
    if (!container) return null;
    const xtermEl = container.querySelector('.xterm');
    const screenEl = container.querySelector('.xterm-screen');
    if (!xtermEl || !screenEl) return null;
    const xtermH = xtermEl.getBoundingClientRect().height;
    const screenH = screenEl.getBoundingClientRect().height;
    return {
      cols: s.term.cols,
      rows: s.term.rows,
      xtermHeight: Math.round(xtermH),
      screenHeight: Math.round(screenH),
      isClipped: screenH - xtermH > 1,
      overflow: Math.round(screenH - xtermH),
    };
  }, sessionId);
}

/**
 * Find the row number where a specific text first appears in the terminal buffer.
 * Returns -1 if not found. Useful for locating content to validate cell-level.
 */
async function findRowWithText(page, text, sessionId) {
  return page.evaluate(({ text, sid }) => {
    const id = sid || window._ctmState.activeTab;
    const s = window._ctmState.sessions.get(id);
    if (!s || !s.term) return -1;
    const buf = s.term.buffer.active;
    for (let i = 0; i < buf.length; i++) {
      const line = buf.getLine(i);
      if (line && line.translateToString(true).includes(text)) return i;
    }
    return -1;
  }, { text, sid: sessionId });
}

/**
 * Validate snapshot restore fidelity: take a snapshot, restore it, and compare buffers.
 * Returns whether the restored content matches the original.
 */
async function validateSnapshotRestore(page, sessionId) {
  // Get current buffer content
  const before = await getTerminalText(page, sessionId);

  // Force a tab switch and back to trigger snapshot restore
  // Create a temporary session to switch to
  // createSession() and switchTab() below already wait for the temp tab's real
  // activation/activeTab/settled signals (see their own comments) -- no need for an
  // extra fixed settle sleep on top of those real waits.
  const tempId = await createSession(page, 'node', ['-e', 'setInterval(()=>{},60000)']);
  await switchTab(page, tempId);
  await switchTab(page, sessionId);

  // Wait for snapshot restore to FULLY complete.
  // onSnapshot calls term.clear() then term.write(data, callback).
  // term.write is async — we must wait for content to appear in the buffer.
  const firstLine = before.split('\n').find(l => l.trim().length > 5) || '';
  const searchText = firstLine.trim().substring(0, 20);
  if (searchText) {
    try {
      // No inner timeout: bounded only by the calling test's own hang guard.
      // If the text never appears, the caller's own test.setTimeout is what ends
      // this wait -- the catch below exists for that TimeoutError path, not a
      // private clock.
      await page.waitForFunction(({ text, sid }) => {
        const id = sid || window._ctmState.activeTab;
        const s = window._ctmState.sessions.get(id);
        if (!s || !s.term) return false;
        const buf = s.term.buffer.active;
        for (let i = 0; i < buf.length; i++) {
          const line = buf.getLine(i);
          if (line && line.translateToString(true).includes(text)) return true;
        }
        return false;
      }, { text: searchText, sid: sessionId });
    } catch {
      // If text never appears, that IS a snapshot restore failure — continue to diff
    }
  }
  // Let the buffer's own paint land (event-bound, two animation frames) before the
  // final read below, rather than a fixed 500ms settle sleep.
  await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));

  const after = await getTerminalText(page, sessionId);

  // Compare (trim trailing whitespace from each line since restore may differ in trailing spaces)
  const beforeLines = before.split('\n').map(l => l.trimEnd());
  const afterLines = after.split('\n').map(l => l.trimEnd());

  const diffs = [];
  const maxLen = Math.max(beforeLines.length, afterLines.length);
  for (let i = 0; i < maxLen; i++) {
    const b = beforeLines[i] || '';
    const a = afterLines[i] || '';
    if (b !== a) {
      diffs.push({ line: i, before: b.substring(0, 80), after: a.substring(0, 80) });
    }
  }

  return {
    ok: diffs.length === 0,
    totalLines: beforeLines.length,
    diffCount: diffs.length,
    diffs: diffs.slice(0, 10), // first 10 diffs
  };
}

// --- Codex tmpdir helpers ---------------------------------------------------
// Agent type is detected from the runner cmd path by `detectAgentType` (server
// lib/agent-capabilities.js) and `_clientDetectAgentType` (client index.html),
// both of which match "claude" BEFORE "codex". In this sandbox `os.tmpdir()`
// resolves under a per-user path whose name contains the substring "claude", so
// any Codex mock runner placed there would be
// misclassified as a Claude session — silently disabling the entire Codex
// final-answer/reconcile/approval/auto-follow pipeline and making the tests fail
// (and look flaky). Place Codex runners under a base path that does NOT contain
// the substring "claude" so detection resolves to "codex" as intended. This is
// purely a test-environment fix; a real `codex` binary path is unaffected.
function codexTmpBase() {
  const candidates = ['/private/tmp', '/tmp', os.tmpdir()];
  for (const c of candidates) {
    try {
      if (!String(c).toLowerCase().includes('claude') && fs.existsSync(c)) return c;
    } catch {}
  }
  // Fail loud: every candidate contained "claude" (or was missing). Returning a
  // claude-tainted path would silently misclassify the session, so refuse.
  throw new Error(
    `codexTmpBase: no claude-free tmp base found among ${JSON.stringify(candidates)}`
  );
}

function makeCodexTmpDir(label) {
  const base = codexTmpBase();
  if (String(base).toLowerCase().includes('claude')) {
    throw new Error(`codex tmp base unexpectedly contains "claude": ${base}`);
  }
  return fs.mkdtempSync(path.join(base, `ctm-cdx-${label}-${process.pid}-`));
}

// Shared helpers for the
// coming unified-scroll specs -- a real wheel gesture over a session's screen element, and
// a read of the client-diag rows it produced (client-diag-handler.js stores every event as
// `client-<event>` in session_diagnostics, per history-top-edge-truth.spec.js:189).
async function wheel(page, sessionId, deltaY, ticks = 1) {
  const box = await page.locator(`[id="term-${sessionId}"] .xterm-screen`).boundingBox();
  if (!box) throw new Error(`wheel: no .xterm-screen for session ${sessionId}`);
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  for (let i = 0; i < ticks; i += 1) {
    await page.mouse.wheel(0, deltaY);
    if (i < ticks - 1) await page.waitForTimeout(16);
  }
}

async function readDiag(sessionId, event, { sinceMs } = {}) {
  const info = getServerInfo();
  const dbPath = resolveTableDbPath('session_diagnostics', path.join(info.dataDir, 'task-manager.db'));
  const db = new Database(dbPath, { readonly: true, fileMustExist: true });
  try {
    // created_at is TEXT (SQLite's UTC datetime('now')), so `sinceMs` (an epoch-ms Date.now())
    // is compared through datetime(?, 'unixepoch') rather than as a raw number.
    const sinceSeconds = (Number(sinceMs) || 0) / 1000;
    return db.prepare(
      'SELECT created_at AS createdAt, details_json FROM session_diagnostics '
      + "WHERE session_id = ? AND event = ? AND created_at > datetime(?, 'unixepoch') ORDER BY created_at ASC",
    ).all(sessionId, `client-${event}`, sinceSeconds).map((row) => {
      let details = {};
      try { details = JSON.parse(row.details_json || '{}'); } catch { /* expected: malformed row skipped as empty */ }
      return { createdAt: row.createdAt, details };
    });
  } finally {
    db.close();
  }
}

module.exports = {
  getBaseURL,
  getWSURL,
  codexTmpBase,
  makeCodexTmpDir,
  openCTM,
  createSession,
  terminalActivationState,
  waitForTerminalActivationSettled,
  getTerminalText,
  getTerminalLogicalText,
  // The join rule and the page-side row reader, exported for the unit test over a fake buffer.
  joinLogicalLines,
  readTerminalRows,
  getTerminalDimensions,
  screenshotTerminal,
  waitForTerminalOutput,
  switchTab,
  sendInput,
  waitForTerminalInputAdmission,
  disableCursorBlink,
  resizeViewport,
  collectConsoleErrors,
  getCellAt,
  checkColumnAlignment,
  checkBottomRowClipping,
  findRowWithText,
  validateSnapshotRestore,
  restartServer,
  killTrackedSessions,
  pauseAuthoritativeTerminalFrames,
  resumeAuthoritativeTerminalFrames,
  installRenderIsolation,
  probePairHealth,
  recordPairHealthOnFailure,
  wheel,
  readDiag,
};
