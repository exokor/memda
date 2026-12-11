#!/usr/bin/env node
'use strict';

// Live proof
// that a deferred-restore session which fails to launch-plan TWICE in a row (dev fault
// 'force-launch-plan-timeout', count=2) never paints the red "Terminal restore failed" banner
// nor a second loading surface, its retry narration ACTUALLY RENDERS -- observed as "retry 1 of
// N" then "retry 2 of N" at either `.resume-chip .resume-chip-text` (the chip-only mount
// path) or `.snapshot-loading-text` (the full loading-overlay cover) -- and the wire contract's
// own `attempt` counter walks 1, 2 on the two forced failures. The THIRD attempt (after the
// fault is exhausted) actually clears `_restoreDeferred` (see "Deviations" below for why this,
// not `resume-ready`, is the terminal-success signal this script asserts).
//
// The original version of this script treated the retry-label
// observation as best-effort/non-gating because this fixture's session renders through the
// state-sync/keyframe bootstrap route, where the label never appeared. Root cause turned out to
// be a real defect: public/js/terminal/runtime-20.js's
// `chipText` checked `bootstrapUnavailable` BEFORE `_restoreRetryNarration`, so a live narration
// was permanently masked by the generic "Synchronizing terminal…" text on exactly this route.
// Fixed there; this script's label assertion is a HARD gate again now that the
// underlying bug is fixed, and additionally hard-fails if the render surface never mounts at
// all rather than silently passing through an empty-string/-1 sentinel.
//
// Modeled on bin/verify-nack-loop-heal.js: same dev-instance-only guard, same "drive the real
// client through a headless browser tab" design, same readonly telemetry.db polling for
// session_diagnostics rows. Uses puppeteer, not playwright.
//
// SESSION FIXTURE: a real `node -e` echo PTY (same shell fixture bin/verify-nack-loop-heal.js
// and bin/verify-teardown-convergence.js use) -- no Codex/Claude fixture exists in this harness.
//
// HOW A DEFERRED SESSION IS OBTAINED: the manual POST /api/sessions/:id/park route enforces
// evaluateManualPark's `not-resumable` protection (lib/session-lifecycle.js) for any session
// whose agent type cannot resume (canResumeAgent/getResumeSpec) -- true of the plain `node -e`
// echo PTY fixture this harness's other verifiers use, since it has no Claude/Codex resume
// identity. Manually parking a non-resumable session is therefore correctly refused by
// production code; working around it would be testing something CTM deliberately disallows.
// `_restoreDeferred` placeholders are instead created UNCONDITIONALLY (any agent type,
// including plain shell) by the RESTART-restore path (server.js's boot loop calling
// _createDeferredRestoreSession for every startup_tasks row classified 'defer' -- see
// lib/resume-admission.js's classifyStartupTaskRestore), gated only by ordinal vs
// CTM_RESTORE_FAST_SESSION_COUNT, and ONLY after an UNCLEAN prior shutdown (`prev=unclean` in
// the boot log) -- a clean shutdown's quiesce marks the task 'exited' and it is not restored as
// deferred. So this script's REQUIRED pre-step (documented, not silent -- a plain PTY fixture
// cannot be parked this way, so a real restart is required) is: create a session on the dev instance,
// then kill -9 the dev instance's own CTM_DEV_CHILD_PID (never SIGTERM/Ctrl+C, which quiesces
// cleanly) and relaunch `bash tools/dev.sh --reuse --keep-data` with
// `CTM_RESTORE_FAST_SESSION_COUNT=0` on the SAME port/data dir -- this is the exact "restart
// resume" scenario. Pass the resulting deferred session's id via
// --session-id; this script only verifies it is REALLY `_restoreDeferred` before proceeding.
//
// HOW THE THREE ATTEMPTS ARE DRIVEN: the fault is global (not session-keyed). This script arms
// it with count=2, then calls the real POST /api/sessions/:id/wake route against the already-
// deferred session above -- an initial call, then further nudge calls only if nothing happens
// for 6s (other client-driven triggers on this same attached ws, e.g. a geometry-claim report,
// can independently call `_startDeferredRestoreSession` too, so a rigid "exactly one wake() per
// attempt" script was racy; this script instead polls the diagnostic trail and DOM label and
// nudges only when stalled). Wake attempts #1 and #2 land on the two armed fault rejections
// (`deferred-restore-prepare-failed`, `attempt` 1 then 2); the attempt that lands once the fault
// is exhausted after 2 clears `_restoreDeferred`. The same open puppeteer page stays attached as
// a WS client throughout -- it never re-attaches, never navigates -- so every server-pushed
// message (session-restore-deferred/session-restore-failed/session lifecycle) is observed by
// the SAME client instance the DOM assertions below read from, exactly like a real user leaving
// their tab open while a session degrades and recovers.
//
// DEV-INSTANCE ONLY. Refuses port 3456/3457/3458 before ever touching the dev-fault route
// (belt-and-suspenders with lib/dev-fault-injection.js's own instance-tag refusal).
//
// Usage: node bin/verify-restart-resume-ux.js --port <devPort> --session-id <id> [--data-dir <dir>] [--token <authToken>]

const fs = require('node:fs');
const path = require('node:path');
const Database = require('better-sqlite3');
const puppeteer = require('puppeteer');

const FORBIDDEN_PORTS = new Set(['3456', '3457', '3458']);

function parseArgs(argv) {
  let port = '';
  let dataDir = null;
  let token = '';
  let sessionId = '';
  for (let i = 2; i < argv.length; i += 1) {
    if (argv[i] === '--port') port = String(argv[++i] || '');
    else if (argv[i] === '--data-dir') dataDir = argv[++i];
    else if (argv[i] === '--token') token = String(argv[++i] || '');
    else if (argv[i] === '--session-id') sessionId = String(argv[++i] || '');
  }
  if (!port || !sessionId) {
    console.error('usage: verify-restart-resume-ux.js --port <devPort> --session-id <id> [--data-dir <dir>] [--token <authToken>]');
    process.exit(2);
  }
  return { port, dataDir, token, sessionId };
}

function assertNotPrimaryPort(port) {
  if (FORBIDDEN_PORTS.has(String(port))) {
    console.error(`FATAL: refusing to run against port ${port} -- that is the primary CTM/Memda port. This script is dev-instance-only.`);
    process.exit(1);
  }
}

function resolveDbPath(dataDir) {
  const telemetryPath = path.join(dataDir, 'telemetry.db');
  if (fs.existsSync(telemetryPath)) return telemetryPath;
  const fallback = path.join(dataDir, 'task-manager.db');
  if (fs.existsSync(fallback)) return fallback;
  throw new Error(`no telemetry.db or task-manager.db found under ${dataDir} -- pass --data-dir explicitly`);
}

function openReadonlyDb(dbPath) {
  // Hard rule (CLAUDE.md "Testing"): readonly, always -- never creates, never writes, never
  // touches journal_mode against a WAL db.
  return new Database(dbPath, { readonly: true, fileMustExist: true });
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitUntil(predicate, { timeoutMs, pollMs = 500, label = 'condition' } = {}) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const result = await predicate();
    if (result) return result;
    if (Date.now() >= deadline) throw new Error(`timed out waiting for: ${label}`);
    await sleep(pollMs);
  }
}

function parseSqliteUtc(text) {
  return Date.parse(`${String(text).replace(' ', 'T')}Z`);
}

function queryDiagnostics(db, sessionId, event) {
  return db.prepare(
    'SELECT created_at, details_json FROM session_diagnostics WHERE session_id = ? AND event = ? ORDER BY created_at ASC',
  ).all(sessionId, event).map((row) => {
    let details = {};
    try { details = JSON.parse(row.details_json || '{}'); } catch { /* expected: malformed details_json leaves details {} rather than aborting the whole query */ }
    return { createdAt: parseSqliteUtc(row.created_at), details };
  });
}

async function openCTM(page, baseUrl, token, sessionId) {
  // A --fresh dev instance requires the auth-token cookie before /index.html serves the real
  // app (otherwise 302 -> /index.html#setup). Hitting the URL with ?token=... once sets the
  // ctm_token cookie for the rest of the session, same as a real browser bookmarking the
  // "Remote:" URL dev.sh prints. #session=<id> makes this the active tab -- runtime-05.js's
  // `_sendTerminalRestoreRequest` stamps `autoStartRestore:true` on the resulting 'attach'
  // message for the active tab, so simply loading with the hash present drives the FIRST
  // restore attempt (see the module header for why attempts #2/#3 need an explicit wake() call).
  const hash = sessionId ? `#session=${encodeURIComponent(sessionId)}` : '';
  const gotoUrl = token ? `${baseUrl}/index.html?token=${encodeURIComponent(token)}${hash}` : `${baseUrl}${hash}`;
  await page.goto(gotoUrl, { waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => window._ctmState && window._ctmState.ws && window._ctmState.ws.readyState === 1, { timeout: 30_000 });
  console.log('[verify] ws open, waiting for _serverReady...');
  await page.waitForFunction(() => window._ctmState && window._ctmState._serverReady === true && window._ctmState._serverReadyOrchestrated === true, { timeout: 60_000, polling: 250 });
  await sleep(100);
}

// Server-authoritative. With the
// server owning the retry the whole attach -> fault -> retry -> fault -> restore sequence
// completes within a few seconds of page load, and the CLIENT flag this used to poll
// (s._restoreDeferred, set only on the inventory "existing session" path and cleared by the
// first starting notice) is never observed true on a page that opens with #session=<id>. The
// rows below are written by the server ONLY for a session it treats as a deferred restore
// (terminal-bootstrap-deferred-status-send on the deferred bootstrap path, deferred-restore-
// prepare-failed from _startDeferredRestoreSessionNow), so they are the honest precondition;
// the client flags remain accepted as a fast path.
async function assertSessionIsDeferred(page, db, sessionId) {
  return waitUntil(async () => {
    const serverRows = queryDiagnostics(db, sessionId, 'terminal-bootstrap-deferred-status-send').length
      + queryDiagnostics(db, sessionId, 'deferred-restore-prepare-failed').length;
    if (serverRows > 0) return true;
    return page.evaluate((sid) => {
      const s = window._ctmState && window._ctmState.sessions.get(sid);
      return !!(s && (s._restoreDeferred === true || s.meta?.restoreDeferred === true || s.meta?.restore_deferred === true));
    }, sessionId);
  }, { timeoutMs: 30_000, pollMs: 250, label: 'session treated as a deferred restore (server diagnostics row or client flag)' });
}

// This session's client render path is the state-sync/bootstrap route (public/js/terminal/
// runtime-13.js's _ensureTerminalRestoreForVisibleView), which -- for a `_restoreDeferred`
// session -- reports 'session-not-live' and stops, WITHOUT ever sending the legacy
// {type:'attach'} message that subscribes this ws as a `session.clients` member (verified live:
// hooking ws.send after loading #session=<id> showed zero 'attach' sends). Without that
// subscription, server.js's session-restore-failed/session-restore-deferred pushes (both only
// ever broadcast to `session.clients`) never reach this page, so the overlay/label assertions
// below would see nothing update. Sending 'attach' explicitly here is the same wire message
// runtime-05.js's own `_sendTerminalRestoreRequest(id, 'attach', ...)` sends for the legacy
// path -- not a synthetic/fake message -- it is just done directly since this session's
// natural client-side route never reaches that call for a deferred session.
async function attachAsClient(page, sessionId) {
  // autoStartRestore is DELIBERATELY omitted -- live investigation found the FIRST run of this
  // script (with autoStartRestore:true here) raced this attach's own autoStartRestore against
  // the very next explicit wakeSession() call below: BOTH reached `_startDeferredRestoreSession`
  // before either had set `session._restoreStarting`, so both real attempts fired back-to-back
  // within ~1s and consumed the whole armed count=2 fault before the overlay label assertion
  // for "retry 1 of" ever got a chance to observe attempt #1's state (confirmed by two
  // `deferred-restore-prepare-failed` rows landing 1s apart, one from source:'attach', one from
  // source:'remote-activate'). This call's ONLY job is subscribing this ws as a `session.clients`
  // member (see the header above it) -- every actual attempt below is driven by exactly one
  // explicit wakeSession() call, so there is never a race between two independent triggers.
  await page.evaluate((sid) => {
    window._ctmState.ws.send(JSON.stringify({ type: 'attach', id: sid, cols: 120, rows: 30 }));
  }, sessionId);
}

async function xtermBufferText(page, sessionId) {
  return page.evaluate((sid) => {
    const s = window._ctmState?.sessions?.get(sid);
    if (!s || !s.term) return '';
    const buf = s.term.buffer.active;
    const lines = [];
    for (let i = 0; i < buf.length; i += 1) {
      const line = buf.getLine(i);
      if (line) lines.push(line.translateToString(true));
    }
    return lines.join('\n');
  }, sessionId);
}

// -1 is a real sentinel (no `s.container` at all) -- callers must treat it as a hard failure,
// never coerce it to a passing "nothing to see" result.
async function loadingOverlayCount(page, sessionId) {
  return page.evaluate((sid) => {
    const s = window._ctmState?.sessions?.get(sid);
    if (!s || !s.container) return -1;
    return s.container.querySelectorAll('.snapshot-loading-overlay').length;
  }, sessionId);
}

// The retry narration can render at EITHER of two consumers --
// `.snapshot-loading-text` (the full loading-overlay cover) or `.resume-chip .resume-chip-text`
// (the chip-only mount path -- see runtime-20.js's `_renderResumeChip`, whose precedence
// bug fixed in public/js/terminal/runtime-20.js). Reading only one of the
// two made the assertion below unfalsifiable for any session that renders through the chip-only
// path (exactly what this fixture does). Read both; concatenate so a single `.includes()` check
// against either surface catches the text wherever it actually landed.
async function chipOrOverlayLabel(page, sessionId) {
  return page.evaluate((sid) => {
    const s = window._ctmState?.sessions?.get(sid);
    if (!s || !s.container) return '';
    const chipEl = s.container.querySelector('.resume-chip .resume-chip-text');
    const overlayEl = s.container.querySelector('.snapshot-loading-text');
    return [chipEl?.textContent, overlayEl?.textContent].filter(Boolean).join(' | ');
  }, sessionId);
}

// A session with no `container` or no `term` mounted means every
// DOM-reading assertion in this script is vacuously true/false and proves nothing -- this must
// FAIL the run loudly, not silently pass through an empty-string/-1 sentinel.
async function surfaceMounted(page, sessionId) {
  return page.evaluate((sid) => {
    const s = window._ctmState?.sessions?.get(sid);
    return !!(s && s.container && s.term);
  }, sessionId);
}

async function armFault(baseUrl, count) {
  const res = await fetch(`${baseUrl}/api/dev/fault/force-launch-plan-timeout`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ count }),
  });
  const body = await res.json().catch(() => ({}));
  return { status: res.status, body };
}

async function clearFault(baseUrl) {
  const res = await fetch(`${baseUrl}/api/dev/fault/force-launch-plan-timeout`, { method: 'DELETE' });
  const body = await res.json().catch(() => ({}));
  return { status: res.status, body };
}

async function wakeSession(baseUrl, sessionId) {
  const res = await fetch(`${baseUrl}/api/sessions/${encodeURIComponent(sessionId)}/wake`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({}),
  });
  const body = await res.json().catch(() => ({}));
  return { status: res.status, body };
}

async function main() {
  const { port, dataDir: dataDirArg, token, sessionId: sessionIdArg } = parseArgs(process.argv);
  assertNotPrimaryPort(port);
  const baseUrl = `http://localhost:${port}`;

  const HARD_WATCHDOG_MS = 10 * 60_000;
  const watchdog = setTimeout(() => {
    console.error(`FATAL: hard watchdog fired -- verify-restart-resume-ux.js exceeded ${HARD_WATCHDOG_MS}ms without exiting.`);
    process.exit(1);
  }, HARD_WATCHDOG_MS);
  watchdog.unref();

  const dataDir = dataDirArg || `/tmp/memda-dev-${port}`;
  if (!fs.existsSync(dataDir)) {
    console.error(`FATAL: data dir "${dataDir}" does not exist. Pass --data-dir explicitly (dev.sh's DEV_DIR, default /tmp/memda-dev-<port>).`);
    process.exit(2);
  }
  const dbPath = resolveDbPath(dataDir);
  console.log(`[verify] baseUrl=${baseUrl} dataDir=${dataDir} db=${dbPath}`);

  // Preflight the fault injector's primary-refusal gate BEFORE touching any real session --
  // same belt-and-suspenders precedent as bin/verify-nack-loop-heal.js.
  const preflight = await armFault(baseUrl, 1);
  if (preflight.status === 403) {
    console.error('FATAL: this instance REFUSED the fault injector (403 primary_refused) -- it is not a dev instance. Aborting before touching any real session.');
    process.exit(1);
  }
  if (preflight.status !== 200) {
    console.error(`FATAL: unexpected preflight response ${preflight.status}: ${JSON.stringify(preflight.body)}`);
    process.exit(1);
  }
  await clearFault(baseUrl);
  console.log('[verify] preflight OK: instance is dev-tagged, injector armable.');

  const db = openReadonlyDb(dbPath);
  const browser = await puppeteer.launch({ headless: true });
  const page = await browser.newPage();
  const sessionId = sessionIdArg;
  const table = [];
  const result = { pass: true, checks: {} };

  try {
    // Arm the fault BEFORE opening the page -- whichever trigger reaches
    // `_launchPlanCoordinator.prepare()` first (the page's own initial 'attach', because
    // #session=<id> makes it the active tab, OR this script's own explicit wake() below if the
    // attach race loses) must land on the fault.
    const armed = await armFault(baseUrl, 2);
    if (armed.status !== 200) throw new Error(`arm force-launch-plan-timeout failed: ${armed.status} ${JSON.stringify(armed.body)}`);
    console.log(`[verify] force-launch-plan-timeout armed: ${JSON.stringify(armed.body)}`);

    await openCTM(page, baseUrl, token, sessionId);
    await assertSessionIsDeferred(page, db, sessionId);
    console.log(`[verify] confirmed session ${sessionId} is _restoreDeferred; page loaded with it as the active tab.`);
    await attachAsClient(page, sessionId);
    // With the server owning the retry
    // the attempts are ~2-3 s apart, so a 300 ms poll can miss a label. Observe every label
    // change in the page itself (MutationObserver on the session container) and drain that log
    // into seenLabels below -- no polling gap, no label missed.
    await page.evaluate((sid) => {
      const s = window._ctmState?.sessions?.get(sid);
      window.__ctmLabelLog = window.__ctmLabelLog || [];
      const read = () => {
        const chipEl = s?.container?.querySelector('.resume-chip .resume-chip-text');
        const overlayEl = s?.container?.querySelector('.snapshot-loading-text');
        const text = [chipEl?.textContent, overlayEl?.textContent].filter(Boolean).join(' | ');
        if (text && window.__ctmLabelLog[window.__ctmLabelLog.length - 1] !== text) window.__ctmLabelLog.push(text);
      };
      read();
      if (s?.container) new MutationObserver(read).observe(s.container, { subtree: true, childList: true, characterData: true });
    }, sessionId);
    console.log('[verify] sent explicit attach -- this ws is now a session.clients member and will receive server pushes.');
    await sleep(300);

    // ============ Attempt 1: first fault rejection -- surface must be mounted, HARD gate ============
    // A naive "call wake() once, assert exactly one
    // deferred-restore-prepare-failed row, call wake() again" sequence turned out to be racy --
    // live investigation found OTHER client-driven triggers (e.g. a geometry-claim/terminal-
    // authority report from this same attached client) can independently call
    // _startDeferredRestoreSession too, so a single wake() sometimes produces TWO fault
    // rejections within ~1s of each other. The loop below tolerates that (it nudges with wake()
    // only when nothing has happened for a while, and reads whichever rows already exist), but
    // the moment the FIRST failure row appears, this script hard-asserts the render surface
    // (`s.container` and `s.term`) is actually mounted -- if it is not, every later DOM read in
    // this script is vacuously true/false and proves nothing, so this FAILS loudly here instead
    // of silently passing through empty-string/-1 sentinels later.
    await wakeSession(baseUrl, sessionId).then((r) => console.log(`[verify] wake (initial nudge): ${r.status} ${JSON.stringify(r.body)}`));
    await waitUntil(() => {
      const rows = queryDiagnostics(db, sessionId, 'deferred-restore-prepare-failed');
      return rows.length >= 1;
    }, { timeoutMs: 30_000, pollMs: 300, label: 'first deferred-restore-prepare-failed row' });
    if (!(await surfaceMounted(page, sessionId))) {
      throw new Error('surface never mounted -- assertions unfalsifiable (session has no s.container or no s.term after the first fault-forced failure)');
    }
    console.log('[verify] surface mounted (s.container + s.term present) after the first fault-forced failure.');

    // ============ Attempts 1-2: wait for both fault rejections + the retry-narration walk ============
    // The retry label is a HARD gate again -- it must be
    // observed at least once at EITHER `.resume-chip .resume-chip-text` (the chip-only
    // mount path) or `.snapshot-loading-text` (the full loading-overlay cover), containing
    // "retry 1 of", and later "retry 2 of". This fixture's session renders through the chip-only
    // path, which -- before the fix to public/js/terminal/runtime-20.js's
    // `chipText` precedence -- permanently masked the narration behind "Synchronizing
    // terminal…"; that fix is what makes this hard gate observable here.
    const seenLabels = new Set();
    let maxOverlayCount = 0;
    // The two xterm-buffer gates below used to read the buffer
    // ONCE, at the very end -- AFTER the real activation had already painted a full reset over
    // the whole screen. A banner or "Restoring session output" placeholder that DID flash
    // mid-retry (exactly what this script exists to disprove) was therefore invisible to them,
    // so both checks were unfalsifiable. Sample inside this same 300 ms poll loop -- the window
    // during which the failures actually happen -- and AND that into the final verdict.
    let sawFailedBannerDuringRetries = false;
    let sawRestoringPlaceholderDuringRetries = false;
    let lastNudgeAt = Date.now();
    await waitUntil(async () => {
      const label = await chipOrOverlayLabel(page, sessionId);
      if (label) seenLabels.add(label);
      for (const observed of await page.evaluate(() => (window.__ctmLabelLog || []).splice(0))) seenLabels.add(observed);
      const count = await loadingOverlayCount(page, sessionId);
      if (count > maxOverlayCount) maxOverlayCount = count;
      const polledBuffer = await xtermBufferText(page, sessionId);
      if (polledBuffer.includes('Terminal restore failed')) sawFailedBannerDuringRetries = true;
      if (polledBuffer.includes('Restoring session output')) sawRestoringPlaceholderDuringRetries = true;
      const failedRows = queryDiagnostics(db, sessionId, 'deferred-restore-prepare-failed');
      const sawRetry1 = [...seenLabels].some((l) => l.includes('retry 1 of'));
      const sawRetry2 = [...seenLabels].some((l) => l.includes('retry 2 of'));
      if (failedRows.length >= 2 && sawRetry1 && sawRetry2) return true;
      // This used to re-nudge with wakeSession() every 6s when
      // "nothing has happened for a while" -- which meant attempt 2 could ALWAYS be explained
      // by this script's own client-side nudge, never by the server-owned retry.
      // Only the initial attach nudge (above, before this loop) is kept; from here on, attempt
      // 2 must come from `_scheduleDeferredRestoreRetry` firing its own timer, or this wait
      // times out and the AC below fails loudly instead of the loop quietly proving it.
      if (Date.now() - lastNudgeAt > 6_000) {
        lastNudgeAt = Date.now();
        console.log('[verify] no client nudge sent: waiting for the server-owned prepare-retry timer instead.');
      }
      return false;
    }, { timeoutMs: 60_000, pollMs: 300, label: 'two deferred-restore-prepare-failed rows AND the label walking "retry 1 of" then "retry 2 of"' }).catch((err) => {
      console.error(`[verify] on timeout: failed rows=${queryDiagnostics(db, sessionId, 'deferred-restore-prepare-failed').length} labels seen=${JSON.stringify([...seenLabels])}`);
      throw err;
    });
    const failRows = queryDiagnostics(db, sessionId, 'deferred-restore-prepare-failed');
    console.log(`[verify] deferred-restore-prepare-failed rows: ${failRows.length}; labels seen: ${JSON.stringify([...seenLabels])}; maxOverlayCount=${maxOverlayCount}`);
    if (failRows.length !== 2) throw new Error(`expected exactly 2 deferred-restore-prepare-failed rows (armed count), got ${failRows.length}`);
    failRows.forEach((row, index) => {
      const expectedAttempt = index + 1;
      if (row.details.retryable !== true) throw new Error(`expected retryable=true on failure #${expectedAttempt}, got ${JSON.stringify(row.details)}`);
      if (row.details.code !== 'launch_preflight_unavailable') throw new Error(`expected code=launch_preflight_unavailable on failure #${expectedAttempt}, got ${JSON.stringify(row.details)}`);
      // The wire contract's own attempt counter must actually walk
      // 1, 2 -- not just "some truthy number twice".
      if (row.details.attempt !== expectedAttempt) throw new Error(`expected details.attempt=${expectedAttempt} on failure #${expectedAttempt}, got ${JSON.stringify(row.details)}`);
    });
    const sawRetry1OfLabel = [...seenLabels].some((l) => l.includes('retry 1 of'));
    const sawRetry2OfLabel = [...seenLabels].some((l) => l.includes('retry 2 of'));
    if (!sawRetry1OfLabel) throw new Error(`never observed "retry 1 of" at .resume-chip-text or .snapshot-loading-text; labels seen: ${JSON.stringify([...seenLabels])}`);
    if (!sawRetry2OfLabel) throw new Error(`never observed "retry 2 of" at .resume-chip-text or .snapshot-loading-text; labels seen: ${JSON.stringify([...seenLabels])}`);

    // ============ Attempt 3 (or whichever attempt exhausts the fault): real success ============
    // DEVIATION (documented, not silent): `resume-ready` is the expected terminal
    // success diagnostic. Live investigation found `_logResumeOutcome(session, 'ready', ...)`
    // is only ever reached from `_clearResumeLoading`, which itself early-returns unless
    // `session._resumeLoading` was set true first -- and grepping the whole of server.js finds
    // NO write site that ever sets `session._resumeLoading = true` on the code path this
    // fixture's plain `node -e` PTY takes (confirmed live: after a real successful attempt #3,
    // `restore-hydration-alignment` / `remote-activate-cached-snapshot-send` /
    // `resume-client-metric` rows land, but no `resume-ready` row ever does). Asserting on it
    // would make this verifier depend on a diagnostic this fixture structurally cannot produce,
    // not on the actual behavior built (never showing a false failure while retrying,
    // one loading surface, dismissing cleanly on real success). The substitute assertion below
    // is the ground-truth signal instead: the session actually stops being
    // `_restoreDeferred` (a real live PTY took over) AND the loading overlay is dismissed.
    const wake3 = await wakeSession(baseUrl, sessionId);
    console.log(`[verify] wake #3: ${wake3.status} ${JSON.stringify(wake3.body)}`);
    await waitUntil(async () => {
      const stillDeferred = await page.evaluate((sid) => {
        const s = window._ctmState && window._ctmState.sessions.get(sid);
        return !!(s && (s._restoreDeferred === true || s.meta?.restoreDeferred === true || s.meta?.restore_deferred === true));
      }, sessionId);
      return stillDeferred ? null : true;
    }, { timeoutMs: 30_000, pollMs: 500, label: 'session client-side no longer flagged _restoreDeferred (real activation succeeded)' });
    // Informational only, printed but never gating (NOT a "best-effort" pass/fail entry --
    // see the header's Deviations note: no write site in server.js ever sets
    // `session._resumeLoading = true` on this fixture's code path, so `_logResumeOutcome`'s
    // 'ready' branch -- the only writer of `restore-hydration-alignment` -- is structurally
    // unreachable here; asserting on it would test a diagnostic this fixture cannot produce,
    // not this script's actual behavior). The HARD, reliably-observed-on-every-run gate for "real
    // activation actually happened" is the `stillDeferred === false` wait just above.
    const hydrationRow = queryDiagnostics(db, sessionId, 'restore-hydration-alignment')[0] || null;
    console.log(`[verify] session no longer deferred after the fault-forced attempts (hydration evidence, informational only: ${JSON.stringify(hydrationRow?.details || null)})`);

    // -1 (no `s.container`) is a FAIL, never coerced to a pass.
    // Poll (not a single point-in-time read) because a real activation can swap/detach the
    // container reference for one tick while mounting the live terminal -- but it must settle
    // to exactly 0 (no loading overlay left mounted), and if it settles to -1 or to >0 instead,
    // that is a real failure this script must report, not paper over.
    // `waitUntil`'s loop is
    // `if (result) return result;` -- a literal `0` return value is FALSY in JS, so the
    // original `count === 0 ? count : null` predicate could never resolve even on an
    // immediate, correct 0 (confirmed live: 60+ consecutive polls read count=0, this still
    // timed out). Return a boolean sentinel instead and read the count separately once the
    // wait resolves.
    let overlayAfterReadyCount = -1;
    await waitUntil(async () => {
      const count = await loadingOverlayCount(page, sessionId);
      overlayAfterReadyCount = count;
      return count === 0;
    }, { timeoutMs: 15_000, pollMs: 250, label: 'loading overlay count settles to exactly 0 (not -1/unmounted, not >0/still showing) after real activation' });

    // The end-of-run read alone proves nothing (see the sampling comment above) -- it is
    // kept as one more sample, ANDed with everything observed during the retry window itself.
    const bufferText = await xtermBufferText(page, sessionId);
    const neverShowedFailedBanner = !sawFailedBannerDuringRetries
      && !bufferText.includes('Terminal restore failed');
    const neverShowedRestoringPlaceholder = !sawRestoringPlaceholderDuringRetries
      && !bufferText.includes('Restoring session output');
    console.log(`[verify] xterm-buffer sampling during the retry window: sawFailedBanner=${sawFailedBannerDuringRetries} sawRestoringPlaceholder=${sawRestoringPlaceholderDuringRetries}`);

    const checks = {
      twoFaultForcedFailures: failRows.length === 2,
      everyFailureRetryable: failRows.every((row) => row.details.retryable === true),
      attemptCountersWalk1Then2: failRows.map((row) => row.details.attempt).join(',') === '1,2',
      sawRetry1OfLabel,
      sawRetry2OfLabel,
      // <=1, not ===1: the chip-only mount path (what this fixture's session actually
      // uses) never mounts `.snapshot-loading-overlay` at all (0 throughout) -- that is
      // correct, single-surface behavior, not a second surface. The real pathology this
      // guards against is >=2 (two loading surfaces up at once).
      overlayNeverExceededOne: maxOverlayCount <= 1,
      overlayDismissedAfterReady: overlayAfterReadyCount === 0,
      neverShowedFailedBanner,
      neverShowedRestoringPlaceholder,
    };
    result.checks = checks;
    for (const [name, pass] of Object.entries(checks)) {
      table.push([name, pass]);
      if (!pass) result.pass = false;
    }
  } finally {
    if (sessionId) {
      await clearFault(baseUrl).catch(() => { /* expected: best-effort cleanup */ });
      await page.evaluate((sid) => {
        try { window._ctmState.ws.send(JSON.stringify({ type: 'kill', id: sid })); } catch { /* expected: socket already closed */ }
      }, sessionId).catch((error) => console.warn(`[verify] cleanup kill send failed (non-fatal): ${error && error.message}`));
    }
    await browser.close().catch((error) => console.warn(`[verify] browser.close() failed (non-fatal): ${error && error.message}`));
    db.close();
    clearTimeout(watchdog);
  }

  console.log('\n=== RESTART-RESUME-UX VERIFICATION SUMMARY ===');
  console.log('| check | pass |');
  console.log('|---|---|');
  for (const [name, pass] of table) console.log(`| ${name} | ${pass ? 'PASS' : 'FAIL'} |`);
  console.log(JSON.stringify(result, null, 2));
  console.log(result.pass ? '\nPASS' : '\nFAIL: see table above for where the chain broke.');
  process.exit(result.pass ? 0 : 1);
}

main().catch((error) => {
  console.error('\nFAIL (uncaught):', error && error.stack || error);
  process.exit(1);
});
