'use strict';

// Measure in a REAL browser: after a BOX CTM restart, does the hub page's terminal for a box
// session render again WITHOUT a click/Retry? And does a FRESH hub-created box session render at all?
//
// THE LIVE FAILURE (2026-11-21). With the REAL hub page
// open in Chromium, after the BOX CTM restarted on the same data dir/port:
//   * the session's terminal container showed "⚠ Synchronizing terminal…";
//   * `.xterm-rows` stayed EMPTY for 3.5 min;
//   * then chip `.resume-chip.rs-chip-degraded` read "Session is parked — press Resume";
//   * pressing Retry (a client `terminal-bootstrap` frame — public/js/terminal/runtime-20.js ~:415-424
//     -> runtime-13.js ~:142-157 -> terminal-bootstrap-client.js ~:186-205) made it render immediately.
// A brand-new hub-created box session was also blank before any restart.
//
// tests-integration/remote-machine-box-restart-wake.test.js drove the SAME two-instance fixture
// with a RAW WebSocket "browser" and PASSED 3/3 — the box revives the viewed session and terminal
// frames reach the socket within ~3-4 s. So the transport reconverges; the live failure is CLIENT-side.
//
// HYPOTHESIS TO TEST (INFERENCE): the client latches on the box's relayed
// `session-restore-deferred{starting:false}` (public/index.html onSessionRestoreDeferred ->
// `_clearTerminalBootstrapAttempt` ~:19490) and never re-sends its own `terminal-bootstrap`, so the
// frames the hub relays are not painted while the route is considered unproven. The raw-socket test
// cannot see any of that; this test drives the real served client in headless Chromium and records
// every frame the page sends/receives for the sessions under test.
//
// The fresh case: a FRESH box session created through the hub page renders its marker in `.xterm-rows`
//               with no click/Retry.
// The restart case: with that session rendered, the BOX CTM is restarted (same data dir/port). The page
//               must show the session live again within RESTART_DEADLINE_MS with NO page action,
//               then a typed string must be echoed back. The restart has TWO legitimate shapes and the
//               box chooses: it re-spawns the command (the page must then paint a marker pid it never
//               saw), or — pty-survival — its PTY host survived the restart and this boot ADOPTS the
//               live process (server/parts/47-refresh-session.js:284 terminates hosts with
//               `intent: 'restart'` precisely so they linger), where the SAME pid + the same bytes ARE
//               the live session and the typed echo is the liveness proof (see adoptedSurvivingHosts).
//
// Fixture: two real CTM instances on scheduler-leased ports (tests/helpers/server-fixture.js), the box
// registered on the hub by the REAL route (POST /api/machines), box sessions created through the hub
// page's OWN authenticated WebSocket. Ports 3456/3457 are never touched; nothing here restarts or reads
// the owner's live workbench. This file MEASURES; it edits no production behaviour.
//
// Renderer note (declared harness choice): the test reads `.xterm-rows`, the DOM renderer's own row
// container — which is exactly the surface the live failure was observed on. The client only promotes a
// terminal to WebGL when a HARDWARE context is available (`_canUseHardwareTerminalWebgl`,
// public/js/terminal/runtime-02.js:714); headless SwiftShader is software, so the DOM renderer is active
// and `.xterm-rows` exists. The test asserts the container is present (and records `_rendererMode`) so a
// renderer change can never silently turn this measurement into a no-op.
//
// Appends ONE more case to this file: two
// REAL LAN-enabled CTM servers (the loopback-LAN preload from tests/helpers/lan-loopback-preload.js —
// the same one tests-integration/lan-first-pair.test.js runs) driven by TWO real browser pages. On
// machine B the page opens Machines and clicks "Join a pool", which mints an offer whose 12-symbol join
// code and `Address: https://…` line the dialog paints; on machine A the page clicks "+ Add machine",
// types that code + address into `#machine-join-code`/`#machine-join-url` and clicks "Add machine".
// The case asserts A's Machines page lists B, that A's stored row for B carries a canonical
// `lanTls.fingerprint`, and that B's still-open Join dialog flips to "✓ Joined the pool" on its 2 s
// pool-status poll. The case starts and stops its OWN two children (the file-level hub/box above are a
// NON-LAN pair and are never reused) and touches nothing else.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Database = require('better-sqlite3');

const { waitFor, hangGuardMsFor } = require('../../../tools/wait-for');
const { startServer, pickPortNumber } = require('../tests/helpers/server-fixture');
// The LAN-over-loopback child preload shared with tests-integration/lan-first-pair.test.js
// (the same one implementation, never a second copy — see the helper's header).
const { writeLanLoopbackPreload } = require('../tests/helpers/lan-loopback-preload');
const {
  HUB_TAG, BOX_TAG, hostEnv, api, readInstanceId,
} = require('../tests/helpers/remote-pair');

const HANG_GUARD_MS = hangGuardMsFor(__filename);
const DESKTOP_VIEWPORT = { width: 1440, height: 900 };
// The line every box PTY prints before it echoes stdin: the visible proof of a rendered terminal. The
// PTY's own pid rides along (`$$`, captured before `exec cat` replaces the shell) so a repaint after a
// restart is DISTINGUISHABLE from a stale pre-restart buffer — the new spawn prints a new pid, and the
// DOM check can then require a pid it never saw before (a bare "non-empty" check cannot).
const MARKER = 'WP0B_MARKER';
const MARKER_RE = /WP0B_MARKER pid=(\d+)/g;
// The frames that are PROOF the page is synced with the box for one session — a running PTY's own
// output/snapshot/keyframe, never a recovery/refusal frame. This is the same evidence
// tests-integration/remote-machine-box-restart-wake.test.js uses to call a session "live again"
// (its LIVE_PROOF_TYPES), and it is what the ADOPT path of the restart case requires in place of a new pid.
const LIVE_PROOF_TYPES = new Set(['frame', 'frame-v2', 'snapshot', 'keyframe', 'terminal-bootstrap']);
// The fresh case's bound: a fresh session goes create -> spawn -> attach -> base/snapshot on a loopback pair;
// 30 s is ~10x the ~3 s measured for the SAME path over the same fixture (justified, not a guess).
const FRESH_DEADLINE_MS = 30_000;
// The restart case's bound is 60 s: the live failure went un-recovered for ~3.5 min, so 60 s
// is generous relative to the ~3-4 s reconvergence measured and is still far under the failure.
const RESTART_DEADLINE_MS = 60_000;
const CREATE_TIMEOUT_MS = 30_000;
const SAMPLE_MS = 1_000;
const TRAIL_CAP = 800;
// A unique token typed after the restart: its echo is the only proof the session is genuinely live
// (a stale pre-restart buffer could otherwise satisfy a bare "non-empty" check).
const TYPED = 'wp0b-echo';

// --- browser discovery (the ONE allowed skip: chromium is genuinely absent) -----------------------
// Same rule as tests-e2e/terminal-clean-copy.test.js: a hermetic test child runs under a fake $HOME so
// playwright's browser cache — resolved from $HOME — is empty even though the host has chromium.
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

// --- fixture -------------------------------------------------------------------------------------

let tmpRoot = '';
let hubDir = '';
let boxDir = '';
let hub = null;
let box = null;
let hubInstanceId = '';
let boxInstanceId = '';

function boxLogTail(n = 3000) {
  try { return box && box.getLog ? box.getLog().slice(-n) : '(no box)'; } catch { return '(box log unavailable)'; }
}

/**
 * Did the box's CURRENT boot adopt a PTY host that SURVIVED the restart, instead of re-spawning its
 * sessions? Read from the box's own boot line `[restore] adopted N/M hosted sessions in Xms before the
 * restore preamble` (server/parts/57-pid-command.js:334, fed by `_reconcileSurvivingHostsForRestore` ->
 * `classifyStartupTaskRestore` 'adopt', lib/resume-admission.js:695) — the LAST occurrence in the log,
 * i.e. the boot after the restart (the first boot has no startup tasks and logs no line at all).
 *
 * WHY THIS MATTERS TO THE ACCEPTANCE CHECK: adoption reattaches to the surviving process, so the command is NOT
 * re-run and the SAME `$$` pid re-appears — the same pid AND the same screen bytes are the correct,
 * live outcome on that path. It is not a stale buffer: pty-survival is deliberate (a SIGTERM shutdown
 * terminates the host with `intent: 'restart'`, "hosts linger through SIGTERM",
 * server/parts/47-refresh-session.js:284), so a box CTM restart legitimately keeps its sessions
 * running. A pid check alone cannot tell those two apart, which is why the restart case accepts the same pid
 * only on an adopting boot and makes the typed-input round trip the liveness proof there.
 */
function adoptedSurvivingHosts() {
  // The fixture's log buffer is unbounded (server-fixture.js `let log = ''`), so a deliberately generous
  // tail keeps the boot line in view for any realistic run (the box emits ~20 KB/minute here).
  const log = String(boxLogTail(2_000_000) || '');
  const matches = [...log.matchAll(/\[restore\] adopted (\d+)\/(\d+) hosted sessions/g)];
  const last = matches[matches.length - 1];
  return last ? { adopted: Number(last[1]), alive: Number(last[2]) } : { adopted: 0, alive: 0 };
}

// A deliberately wide default: the fixture keeps each server's log in an UNBOUNDED string, and a
// post-restart failure is diagnosed from what the hub said BEFORE the tail (the viewer-link line falls
// outside a 3 KB tail on a busy boot). Call sites that only want the last few lines pass their own n.
function hubLogTail(n = 400_000) {
  try { return hub && hub.getLog ? hub.getLog().slice(-n) : '(no hub)'; } catch { return '(hub log unavailable)'; }
}

// --- POST-RESTART RELAY EVIDENCE (diagnosis of "the box is up but the page never re-syncs") ---------
// The byte offset captured just before the box is restarted brackets "box restart -> deadline" exactly,
// with no clock correlation between the page and either server's own ISO stamps. The hub is the SAME
// process across the restart, so its slice IS the post-restart window; the box is a NEW process, so its
// whole log already is that window (see the call site). Read-only; this file edits no product behaviour.
let hubLogMark = 0;
function hubLogSince(mark) {
  try { const s = String(hub && hub.getLog ? hub.getLog() : ''); return s.length > mark ? s.slice(mark) : ''; } catch { return ''; }
}
// The vocabulary a post-restart failure is diagnosed with: the viewed id, the hub's machine-link
// lifecycle, the viewer/relay plumbing, the geometry/attach refusals, and the box's restore lines.
// Bounded (TAIL) so a chatty boot cannot bury the terminal output.
const RELAY_EVIDENCE_RE = /wp0b-box|\[machine-link\]|viewer-link|relay|session-not-found|geometry|attach|restore/i;
const RELAY_EVIDENCE_CAP = 250;
function relayLogLines(text) {
  const lines = String(text || '').split('\n').filter((line) => RELAY_EVIDENCE_RE.test(line));
  const shown = lines.slice(-RELAY_EVIDENCE_CAP);
  const head = lines.length > shown.length ? `  … (+${lines.length - shown.length} earlier matching lines suppressed)\n` : '';
  return head + (shown.length ? shown.map((line) => `  ${line.trim()}`).join('\n') : '  (no matching lines)');
}

/** Read-only probe of a host's OWN session list — answers "is the viewed id in this host's map". */
async function probeSessionList(server, label, viewedId) {
  try {
    const res = await api(server, 'GET', '/api/recent-sessions?limit=50');
    const text = String(res.text || '');
    return { label, status: res.status, viewedIdPresent: text.includes(viewedId), bytes: text.length };
  } catch (error) { return { label, error: String((error && error.message) || error).slice(0, 200) }; }
}

// The restart primitive (same shape as the wake test, with the roles swapped): stop the BOX, boot the SAME data
// dir on the SAME port. A clean SIGTERM leaves the box's startup_tasks rows 'running', so the next boot
// restores them — deferred for every ordinal past CTM_RESTORE_FAST_SESSION_COUNT (default 0) — UNLESS
// the box's PTY host outlived the stop, in which case the next boot ADOPTS that live host and re-runs
// nothing at all (see adoptedSurvivingHosts for which of the two restart-case paths this run is on).
async function restartBox() {
  const port = box.port;
  await box.stop();
  box = await startServer({ dataDir: boxDir, env: hostEnv(BOX_TAG), port, readyTimeoutMs: HANG_GUARD_MS });
  return box;
}

// The box's deterministic PTY: print the marker (with the shell's own pid — see MARKER_RE), then echo
// stdin (`exec cat` keeps the session alive without forking, so `$$` stays this spawn's pid).
function boxCreateFrame(id, label) {
  return {
    type: 'create',
    id,
    machine: boxInstanceId,
    label,
    cmd: 'bash',
    args: ['-c', `printf '%s pid=%s\\n' '${MARKER}' "$$"; exec cat`],
    cwd: '/tmp',
    cols: 100,
    rows: 30,
  };
}

/** Every distinct PTY pid whose marker line is currently PAINTED in `text` (order of appearance). */
function paintedPids(text) {
  const found = [];
  for (const match of String(text || '').matchAll(MARKER_RE)) if (!found.includes(match[1])) found.push(match[1]);
  return found;
}

// --- page-side helpers ---------------------------------------------------------------------------

/** Create a session ON THE BOX through the hub page's own authenticated WebSocket. */
function createBoxSessionViaPage(page, frame) {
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
        clearTimeout(timer);
        ws.removeEventListener('message', onMessage);
        reject(new Error(`create refused for ${f.id}: ${msg.code || ''} ${msg.message || ''}`));
        return;
      }
      if (msg.type !== 'created' || msg.id !== f.id) return;
      clearTimeout(timer);
      ws.removeEventListener('message', onMessage);
      resolve({ id: msg.id, machine: msg.machine || '', label: msg.label || '' });
    }
    ws.addEventListener('message', onMessage);
    ws.send(JSON.stringify(f));
  }), { frame, timeoutMs: CREATE_TIMEOUT_MS });
}

/**
 * The page's own boot progress, read straight off the live page — the fields a STALLED boot leaves
 * behind (no socket, no barrier, the boot-error overlay, the owner-auth banner, the buffered boot
 * errors). Diagnostic only: it never decides readiness, it is only attached to a readiness failure so
 * the next stall names the step it stopped at instead of surfacing as a bare Playwright timeout.
 */
function readPageBoot(page) {
  return page.evaluate(() => {
    const s = window._ctmState || null;
    const ws = s && s.ws;
    const overlay = document.getElementById('boot-error-overlay');
    const banner = document.getElementById('desktop-owner-auth-required');
    const errors = Array.isArray(window.__ctmBootErrors) ? window.__ctmBootErrors : [];
    return {
      hasState: !!s,
      hasWs: !!ws,
      wsReadyState: ws ? ws.readyState : null,
      wsUrl: ws ? ws.url : null,
      sessionsListDone: s ? typeof s._sessionsListDone : 'no-state',
      bootReady: window.__ctmBootReady === true,
      bootErrorOverlay: !!(overlay && overlay.classList.contains('active')),
      bootErrors: errors.slice(-3).map((row) => `${row && row.name}: ${row && row.message}`.slice(0, 200)),
      authBanner: !!(banner && getComputedStyle(banner).display !== 'none'),
    };
  }).catch((error) => ({ evalError: String(error && error.message) }));
}

/**
 * Wait until the page's own socket handshake has completed and its session list barrier resolved.
 *
 * Polled on a TIMER (`polling: 100`), never on Playwright's default `page.waitForFunction` clock.
 * That default clock is `requestAnimationFrame`: `node_modules/playwright-core/lib/server/frames.js`
 * (`waitForFunctionExpression`) calls `injected.utils.builtins.requestAnimationFrame(next)` whenever
 * no numeric `polling` option is given. That in-page loop is the ONLY driver — the enclosing
 * `retryWithProgressAndTimeouts(progress, [100], …)` just awaits its unsettled promise — so a
 * headless renderer whose frame clock is starved (a loaded host) stops re-evaluating an ALREADY-TRUE
 * predicate and the wait consumes its whole 405 s budget (`page.waitForFunction: Timeout 405000ms
 * exceeded.`) with nothing to show for it. The predicate was never the problem; the clock that
 * re-read it was. A numeric `polling` swaps in `setTimeout`, which re-reads the same strict condition
 * (socket OPEN, barrier set) however starved the frame clock is, while `timeout` keeps the wall-clock
 * hang guard exactly as before; a genuine stall still fails, now with the page's own boot state.
 */
async function waitForPageReady(page) {
  await page.waitForFunction(
    () => {
      const s = window._ctmState;
      return !!(s && s.ws && s.ws.readyState === 1 && s._sessionsListDone);
    },
    null,
    // `polling: 100` selects the TIMER clock (see the note above); `timeout` stays the file's hang
    // guard, so the whole gate is still wall-clock bounded exactly as before.
    { timeout: HANG_GUARD_MS, polling: 100 },
  ).catch(async (error) => {
    throw new Error(`${error.message}\npage boot state: ${JSON.stringify(await readPageBoot(page))}`, { cause: error });
  });
  await page.evaluate((guardMs) => Promise.race([
    window._ctmState._sessionsListDone,
    new Promise((_, reject) => setTimeout(() => reject(new Error('sessions list barrier timed out')), guardMs)),
  ]), HANG_GUARD_MS).catch(async (error) => {
    throw new Error(`${error.message}\npage boot state: ${JSON.stringify(await readPageBoot(page))}`, { cause: error });
  });
}

/**
 * Everything the observation needs about the viewed session, read straight off the live DOM: the
 * rendered `.xterm-rows` text (the surface under test), the row count, the resume chip's class/text, and the
 * renderer mode the client selected. `latch` is the CLIENT's OWN recovery state — the fields a fix would
 * have to clear — read from the page's session record so the report can name the latched state directly
 * instead of inferring it from pixels.
 */
function readSessionSurface(page, id) {
  return page.evaluate((sid) => {
    const container = document.getElementById('term-' + sid);
    const session = (window._ctmState && window._ctmState.sessions && window._ctmState.sessions.get(sid)) || null;
    const latch = session ? {
      pending: session._terminalBootstrapPending === true,
      pendingSinceMs: Number(session._terminalBootstrapPendingSince || 0),
      retryCount: Number(session._terminalBootstrapRetryCount || 0),
      // The two fields the client's own rearm gate reads (public/index.html
      // _terminalBootstrapRearmPreconditionsMet): the automatic ladder is refused unless
      // retryable===true AND failureReason is a member of TERMINAL_BOOTSTRAP_REARM_REASONS.
      retryable: session._terminalBootstrapRetryable === true,
      failureReason: String(session._terminalBootstrapFailureReason || ''),
      rearmAtMs: Number(session._terminalBootstrapRearmAt || 0),
      awaitingLive: !!session._terminalBootstrapAwaitingLive,
      lastWriteResult: String(session._terminalBootstrapLastWriteResult || ''),
      bootstrapPhase: (window._terminalBootstrapClient && window._terminalBootstrapClient.snapshot
        && window._terminalBootstrapClient.snapshot(sid) || {}).phase || null,
      restoreDeferred: session._restoreDeferred === true,
      restoreDeferredStarting: session._restoreDeferredStarting === true,
      restoreDeferredReady: session._restoreDeferredReady === true,
      restorePlaceholderActive: session._restorePlaceholderActive === true,
      restoreResuming: session._restoreResuming === true,
      restoreStarting: session._restoreStarting === true,
      needsAuthoritativeSnapshot: session._needsAuthoritativeSnapshot === true,
      needsAttach: session.needsAttach === true,
      exited: session._exited === true,
    } : null;
    if (!container) {
      return {
        found: false,
        active: window._ctmState && window._ctmState.activeTab === sid,
        activeTab: window._ctmState && window._ctmState.activeTab || null,
        rendererMode: session && session._rendererMode || null,
        latch,
      };
    }
    const rows = container.querySelector('.xterm-rows');
    const chip = container.querySelector('.resume-chip');
    // A chip NODE can exist while the stylesheet hides it; the acceptance check is about what the user sees, so the
    // class is recorded verbatim but visibility is recorded too (a hidden degraded chip is not a stuck view).
    const chipStyle = chip ? window.getComputedStyle(chip) : null;
    const lineTexts = rows
      ? Array.prototype.slice.call(rows.children).map((el) => (el.textContent || '').replace(/\s+$/, ''))
      : [];
    const nonEmpty = lineTexts.filter((line) => line.length > 0);
    return {
      found: true,
      hasRows: !!rows,
      rowCount: lineTexts.length,
      nonEmptyRowCount: nonEmpty.length,
      text: nonEmpty.join('\n'),
      chipClass: chip ? String(chip.className) : null,
      chipText: chip ? String(chip.textContent || '').trim().slice(0, 160) : null,
      chipDegraded: !!(chip && chip.classList.contains('rs-chip-degraded')),
      chipVisible: !!(chip && chipStyle && chipStyle.display !== 'none' && chipStyle.visibility !== 'hidden'
        && Number(chipStyle.opacity) > 0 && chip.getBoundingClientRect().height > 0),
      parked: !!(chip && /session is parked/i.test(String(chip.textContent || '')))
        || /session is parked/i.test(String(container.textContent || '')),
      active: window._ctmState && window._ctmState.activeTab === sid,
      activeTab: window._ctmState && window._ctmState.activeTab || null,
      rendererMode: session && session._rendererMode || null,
      latch,
    };
  }, id);
}

// --- the WS frame recorder -----------------------------------------------------------------------

/**
 * Record every frame the page sends/receives for the sessions under test (plus the id-less control
 * frames — hello/list — which explain WHY a session frame did or did not arrive). Terminal payloads are
 * reduced to their LENGTH: the trail is about which frame arrived, not what bytes it carried.
 */
function installFrameRecorder(page) {
  const records = [];
  const t0 = Date.now();
  const push = (dir, payload) => {
    const at = Date.now() - t0;
    let msg = null;
    if (typeof payload === 'string') { try { msg = JSON.parse(payload); } catch { msg = null; } }
    if (!msg || typeof msg !== 'object' || Array.isArray(msg)) {
      records.push({ at, dir, type: '(binary/non-json)', bytes: typeof payload === 'string' ? payload.length : (payload && payload.length) || 0 });
      return;
    }
    if (records.length >= TRAIL_CAP) return;
    const record = { at, dir, type: String(msg.type == null ? '' : msg.type) };
    for (const key of ['id', 'action', 'ok', 'code', 'status', 'starting', 'reason', 'error', 'message', 'restoreSource', 'machine']) {
      if (msg[key] === undefined || msg[key] === null) continue;
      record[key] = typeof msg[key] === 'string' ? msg[key].slice(0, 120) : msg[key];
    }
    if (typeof msg.data === 'string') record.dataLen = msg.data.length;
    if (typeof msg.ansi === 'string') record.ansiLen = msg.ansi.length;
    if (msg.seq !== undefined) record.seq = msg.seq;
    records.push(record);
  };
  page.on('websocket', (ws) => {
    ws.on('framesent', (ev) => push('sent', ev.payload));
    ws.on('framereceived', (ev) => push('recv', ev.payload));
  });
  return { records, t0: () => t0 };
}

/** A compact, timestamped view of every recorded frame for `ids` (plus id-less control frames). */
function frameTrail(records, ids, sinceAt = 0) {
  return records
    .filter((r) => r.at >= sinceAt && (r.id === undefined || ids.includes(r.id)))
    .map((r) => `+${r.at}ms ${r.dir} ${r.type}`
      + `${r.id ? ` id=${String(r.id).slice(-8)}` : ''}`
      + `${r.action ? ` action=${r.action}` : ''}`
      + `${r.ok === undefined ? '' : ` ok=${r.ok}`}`
      + `${r.status ? ` status=${r.status}` : ''}`
      + `${r.code ? ` code=${r.code}` : ''}`
      + `${r.starting === undefined ? '' : ` starting=${r.starting}`}`
      + `${r.reason ? ` reason=${r.reason}` : ''}`
      + `${r.restoreSource ? ` restoreSource=${r.restoreSource}` : ''}`
      + `${r.dataLen === undefined ? '' : ` dataLen=${r.dataLen}`}`
      + `${r.ansiLen === undefined ? '' : ` ansiLen=${r.ansiLen}`}`
      + `${r.error ? ` error=${String(r.error).slice(0, 80)}` : ''}`)
    .join('\n  ');
}

/** The box stdout lines the test correlates, verbatim (each already carries the log's own ISO stamp). */
function restoreLogLines(log) {
  const wanted = [
    /All \d+ session\(s\) restored/, /Restoring \d+ session\(s\)/,
    /Auto-resuming \d+ of \d+ deferred/, /Deferring auto-resume of \d+ deferred session/,
    /deferred PTY restore for/, /\[restore\] adopted \d+\/\d+ hosted sessions/,
    /\[lifecycle\] activate id=/, /\[lifecycle\] wake refused id=/,
  ];
  return String(log || '').split('\n')
    .filter((line) => wanted.some((re) => re.test(line)))
    .map((line) => `  ${line.trim()}`)
    .join('\n');
}

// --- boot / teardown -----------------------------------------------------------------------------

test.before(async () => {
  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-box-restart-browser-'));
  hubDir = path.join(tmpRoot, 'hub');
  boxDir = path.join(tmpRoot, 'box');
  fs.mkdirSync(hubDir, { recursive: true });
  fs.mkdirSync(boxDir, { recursive: true });

  box = await startServer({ dataDir: boxDir, env: hostEnv(BOX_TAG), readyTimeoutMs: HANG_GUARD_MS });
  hub = await startServer({ dataDir: hubDir, env: hostEnv(HUB_TAG), readyTimeoutMs: HANG_GUARD_MS });

  hubInstanceId = await readInstanceId(hub);
  boxInstanceId = await readInstanceId(box);
  assert.notEqual(hubInstanceId, boxInstanceId, 'the two hosts must be distinct machines');

  // Register the box on the hub through the REAL route (the manifest probe IS the identity pin).
  const registered = await api(hub, 'POST', '/api/machines', { url: box.url, displayName: 'Box' });
  assert.equal(registered.status, 200, `POST /api/machines: ${registered.status} ${registered.text.slice(0, 400)}`);
  assert.equal(registered.body.ok, true);
  assert.equal(registered.body.machine.instanceId, boxInstanceId, 'the pin is the box manifest id');
});

test.after(async () => {
  for (const srv of [hub, box]) {
    if (!srv) continue;
    try { await srv.stop(); } catch { /* expected: stop() is idempotent */ }
  }
  hub = null;
  box = null;
  if (tmpRoot) fs.rmSync(tmpRoot, { recursive: true, force: true });
});

// --- the test ------------------------------------------------------------------------------------

test('a hub-created box session renders, and survives a BOX CTM restart with no page action', async (t) => {
  const missing = chromiumMissingReason();
  if (missing) { t.skip(`playwright chromium unavailable — ${missing}`); return; }

  // Three sessions on the BOX, in this order, so the VIEWED one is the middle:
  //   ordinal 0 (eager at boot) / ordinal 1 (VIEWED — deferred) / ordinal 2 (deferred, the drain's pick).
  // The boot drain auto-resumes at most ONE deferred session, most-recent-first by
  // `lastMeaningfulActivityAt || createdAt` (server/parts/56-create-host.js `_autoResumeDeferredSessions`),
  // so with two deferred sessions the viewed one is NOT the drain's pick — it can only be revived by the
  // hub's own single `wake`, which is the path under measurement. Viewing a session does not change
  // `lastMeaningfulActivityAt` (only input does), and this test types nothing before the restart.
  const ids = ['wp0b-box-eager-0000-0000000001', 'wp0b-box-viewed-0000-000000002', 'wp0b-box-late-0000-0000000003'];
  const viewedId = ids[1];

  const { chromium } = require('playwright');
  const browser = await chromium.launch({ headless: true });
  const page = await browser.newPage({ viewport: DESKTOP_VIEWPORT });
  const pageErrors = [];
  page.on('pageerror', (e) => pageErrors.push('pageerror: ' + String(e && e.message)));
  page.on('console', (m) => { if (m.type() === 'error') pageErrors.push('console: ' + m.text().slice(0, 200)); });
  const recorder = installFrameRecorder(page);
  const samples = [];
  let stopping = false;

  t.after(async () => {
    stopping = true;
    try { await browser.close(); } catch { /* expected: a failed run may already be closed */ }
  });

  await page.goto(hub.url, { waitUntil: 'domcontentloaded', timeout: HANG_GUARD_MS });
  await waitForPageReady(page);

  // --- 1. Three box sessions through the hub page's own socket --------------------------------
  for (const id of ids) {
    const created = await createBoxSessionViaPage(page, boxCreateFrame(id, `Box ${id.slice(-4)}`));
    assert.equal(created.id, id, `the box echoed the created session id (got ${JSON.stringify(created)})`);
  }
  await waitFor(() => page.evaluate((list) => list.every((id) => !!document.querySelector(`#session-list .session-item[data-session-id="${id}"]`)), ids), {
    timeoutMs: FRESH_DEADLINE_MS, label: 'every box session has a row in the hub page',
  }).catch((error) => {
    throw new Error(`${error.message}\nframe trail:\n  ${frameTrail(recorder.records, ids)}\nhub log tail:\n${hubLogTail()}`);
  });

  // --- 2. View the MIDDLE session exactly as the UI does (#session=<id> → activateTab) ---------
  await page.evaluate((sid) => { window.location.hash = `#session=${sid}`; }, viewedId);
  await waitFor(() => page.evaluate((sid) => window._ctmState.activeTab === sid, viewedId), {
    timeoutMs: FRESH_DEADLINE_MS, label: `the viewed session ${viewedId} is the active tab`,
  });

  // 1 Hz sampling of the surface under test, from before the fresh-render proof to the end.
  // `restartAt` is stamped below (when the box is actually restarted); every sample's phase is
  // derived from it, so the trail reads pre/post the restart rather than "everything after the
  // first sample is post".
  let restartAt = null;
  const sampler = setInterval(async () => {
    if (stopping) return;
    try {
      const surface = await readSessionSurface(page, viewedId);
      const at = Date.now() - recorder.t0();
      samples.push({ at, phase: restartAt !== null && at >= restartAt ? 'post' : 'pre', ...surface });
    } catch { /* expected: the page can be mid-navigation/close; the next tick re-reads */ }
  }, SAMPLE_MS);
  if (sampler && typeof sampler.unref === 'function') sampler.unref();
  t.after(() => clearInterval(sampler));

  // --- the fresh case: a FRESH hub-created box session renders its marker with no click/Retry ----
  let fresh = null;
  let freshError = null;
  try {
    fresh = await waitFor(async () => {
      const surface = await readSessionSurface(page, viewedId);
      return surface.hasRows && surface.text.includes(MARKER) ? surface : false;
    }, { timeoutMs: FRESH_DEADLINE_MS, label: `fresh case: ${viewedId} renders "${MARKER}" in .xterm-rows with no click` });
  } catch (error) {
    freshError = error;
  }
  const initialSurface = await readSessionSurface(page, viewedId).catch(() => null);
  if (freshError) {
    throw new Error(`the fresh case FAILED: a FRESH hub-created box session did not render its marker within ${FRESH_DEADLINE_MS}ms.\n`
      + `${freshError.message}\n`
      + `surface: ${JSON.stringify(initialSurface)}\n`
      + `frame trail:\n  ${frameTrail(recorder.records, ids)}\n`
      + `hub log tail:\n${hubLogTail()}\nbox log tail:\n${boxLogTail()}`, { cause: freshError });
  }
  t.diagnostic(`the fresh case PASS: ${viewedId} rendered (rows=${fresh.nonEmptyRowCount}, rendererMode=${fresh.rendererMode}) `
    + `within ${FRESH_DEADLINE_MS}ms of creation, with no click/Retry.`);
  // The pids painted BEFORE the restart. When the restarted box RE-SPAWNS the command, a genuine
  // repaint shows a DIFFERENT one (the new PTY prints its own pid) — which a stale buffer cannot fake.
  // When the box instead ADOPTS a host that survived the restart (see adoptedSurvivingHosts), the same
  // pid is the live session and the restart case falls back to the typed-input round trip below as its proof.
  const freshPids = paintedPids(fresh.text);

  // --- 3. Restart the BOX; the page takes NO action --------------------------------------------
  restartAt = Date.now() - recorder.t0();
  const framesBefore = recorder.records.length;
  hubLogMark = hub && hub.getLog ? hub.getLog().length : 0; // brackets the hub's post-restart window
  await restartBox();
  const bootedAt = Date.now() - recorder.t0();
  t.diagnostic(`restart case: box restarted ${((bootedAt - restartAt) / 1000).toFixed(1)}s after the restart began (page never reloaded).`);
  // "Live proof from the RESTARTED box" must mean exactly that. `restartAt` is stamped BEFORE
  // `await restartBox()` — which stops the old box and boots the new one, ~5 s here — so the frames
  // the OLD box emitted while it was shutting down also carry `at >= restartAt` and would otherwise
  // be counted as proof that the page re-synced with the box that is running now. Only a frame that
  // arrived at/after this boot can be proof of that.
  const liveProofFromRestartedBox = (r) => r.at >= bootedAt && r.dir === 'recv'
    && r.id === viewedId && LIVE_PROOF_TYPES.has(r.type);

  // --- the restart case: the page shows the session live again within the deadline -----------------
  // The claim under test is "the page shows the session live again with NO page action", proven by a paint that only
  // a live route can produce. Two shapes are legitimate, and the box picks between them by itself:
  //   (a) RE-SPAWN (the box has no surviving host: the pre-fix shape): the restore loop re-runs the
  //       command, so a marker pid this page never saw appears — a stale pre-restart buffer cannot fake it;
  //   (b) ADOPT (pty-survival): the PTY host survived the restart (see adoptedSurvivingHosts), the box
  //       reattached to the SAME live process, and the same pid + the same bytes ARE the live session.
  // On (b) a pid check is blind, so that branch requires the page to have received LIVE PROOF from the
  // RESTARTED box for this session (the sibling test's evidence) and then relies on the typed-input
  // round trip that ALWAYS runs next: a frozen pre-restart DOM cannot supply either. So the two branches
  // need the same thing — the page must be genuinely re-synced with the restarted box.
  let adoptedHosts = { adopted: 0, alive: 0 };
  let live = null;
  let liveError = null;
  try {
    live = await waitFor(async () => {
      const surface = await readSessionSurface(page, viewedId);
      if (!surface.hasRows) return false;
      if (surface.chipDegraded || surface.parked) return false;
      if (!surface.text.includes(MARKER)) return false;
      // A NEW paint, not the pre-restart buffer: at least one marker pid never seen before the restart.
      if (paintedPids(surface.text).some((pid) => !freshPids.includes(pid))) return surface;
      // Same pid: legitimate only when this boot ADOPTED a surviving PTY host (path (b) above) AND the
      // page has meanwhile taken live proof from the restarted box for this very session.
      adoptedHosts = adoptedSurvivingHosts();
      if (!(adoptedHosts.adopted > 0)) return false;
      return recorder.records.some(liveProofFromRestartedBox) ? surface : false;
    }, { timeoutMs: RESTART_DEADLINE_MS, intervalMs: 250, label: `restart case: ${viewedId} is live again (fresh paint, or the adopted surviving host's live proof) within ${RESTART_DEADLINE_MS}ms with no page action` });
  } catch (error) {
    liveError = error;
  }

  // The input proof: focus the session's own xterm textarea and type through the real keyboard path.
  let echo = null;
  let echoError = null;
  if (!liveError) {
    try {
      await page.evaluate((sid) => {
        const container = document.getElementById('term-' + sid);
        const ta = container && container.querySelector('.xterm-helper-textarea');
        if (ta) ta.focus();
      }, viewedId);
      await page.keyboard.type(TYPED, { delay: 20 });
      await page.keyboard.press('Enter');
      echo = await waitFor(async () => {
        const surface = await readSessionSurface(page, viewedId);
        return surface.text.includes(TYPED) ? surface : false;
      }, { timeoutMs: FRESH_DEADLINE_MS, intervalMs: 200, label: `restart case: the typed "${TYPED}" is echoed back` });
    } catch (error) {
      echoError = error;
    }
  }

  clearInterval(sampler);
  stopping = true;

  // --- the measurement, on pass AND fail -------------------------------------------------------
  const sampleLine = (s) => `+${s.at}ms phase=${s.phase} rows=${s.nonEmptyRowCount}/${s.rowCount} pids=[${paintedPids(s.text).join(',')}] `
    + `chip=${JSON.stringify(s.chipClass)} visible=${s.chipVisible} chipText=${JSON.stringify(s.chipText)} parked=${s.parked} `
    + `active=${s.active} activeTab=${JSON.stringify(s.activeTab)} renderer=${s.rendererMode} latch=${JSON.stringify(s.latch)}`;
  const postRestart = recorder.records.slice(framesBefore);
  const sentAfterRestart = postRestart.filter((r) => r.dir === 'sent');
  const answerBox = (re) => postRestart.filter((r) => r.dir === 'recv' && re.test(r.type));
  // Per-id bootstrap evidence: WHICH session the page asked to bootstrap, and which one was answered.
  const countBy = (dir, type) => {
    const byId = {};
    for (const r of postRestart) {
      if (r.dir !== dir || r.type !== type) continue;
      const key = r.id ? String(r.id) : '(id-less)';
      byId[key] = (byId[key] || 0) + 1;
    }
    return byId;
  };
  const lastSample = samples[samples.length - 1] || null;
  const finalSurface = await readSessionSurface(page, viewedId).catch(() => null);
  // Re-read the box's own adoption line AT the deadline (not just inside the wait predicate): it is the
  // one fact that says whether "no new pid" means "the surviving host is still the live session" or
  // "the box re-spawned and nothing reached the page".
  adoptedHosts = adoptedSurvivingHosts();
  // (3a diagnosis) Is the viewed id still in each host's OWN session list at the deadline? Two read-only
  // GETs, no product logging. Absent on the BOX => the claim was refused because the box had not yet put
  // the session in its map (a boot-window race); PRESENT on the box yet refused anyway points elsewhere.
  const boxCatalogProbe = await probeSessionList(box, 'box', viewedId);
  const hubCatalogProbe = await probeSessionList(hub, 'hub', viewedId);
  // Which of the restart case's sub-conditions held AT the deadline — so a failure can be attributed to the
  // terminal (not repainted) or the chip (repainted but still degraded/parked) instead of "not live".
  const deadlineVerdict = finalSurface ? {
    hasRows: finalSurface.hasRows,
    markerPainted: finalSurface.text.includes(MARKER),
    freshPaint: paintedPids(finalSurface.text).some((pid) => !freshPids.includes(pid)),
    chipDegraded: finalSurface.chipDegraded,
    chipVisible: finalSurface.chipVisible,
    parked: finalSurface.parked,
    active: finalSurface.active,
    activeTab: finalSurface.activeTab,
    rendererMode: finalSurface.rendererMode,
  } : null;
  const observation =
    `\n--- MEASUREMENT (all values wall-clock, ms since the page loaded) ---\n`
    + `viewed session: ${viewedId}\n`
    + `box restarted at +${restartAt}ms, box booted at +${bootedAt}ms\n`
    + `box boot adoption of a SURVIVING pty host (its own restore line, LAST occurrence): ${JSON.stringify(adoptedHosts)}\n`
    + `fresh case: ${freshError ? `FAIL (${freshError.message})` : `PASS (marker rendered; pre-restart marker pids=[${freshPids.join(',')}])`}\n`
    + `restart case: ${liveError ? `FAIL (${liveError.message})` : `PASS (live again; post-restart marker pids=[${paintedPids(live.text).join(',')}]`
      + `${paintedPids(live.text).some((pid) => !freshPids.includes(pid)) ? '; path=respawn' : `; path=adopted-surviving-host (live proof frames for the viewed id from the RESTARTED box: `
        + `${postRestart.filter(liveProofFromRestartedBox).length}; the input echo below is the end-to-end proof)`}`}\n`
    + `restart case input echo: ${echoError ? `FAIL (${echoError.message})` : (echo ? 'PASS' : 'NOT RUN (the restart case failed first)')}\n`
    + `--- frames the PAGE sent after the restart (per type, then per id for terminal-bootstrap) ---\n`
    + `  sent types: ${sentAfterRestart.length ? JSON.stringify([...new Set(sentAfterRestart.map((r) => r.type))]) : 'none'}\n`
    + `  sent terminal-bootstrap by id: ${JSON.stringify(countBy('sent', 'terminal-bootstrap'))}\n`
    + `  sent terminal-bootstrap-ack by id: ${JSON.stringify(countBy('sent', 'terminal-bootstrap-ack'))}\n`
    + `--- frames the PAGE received after the restart ---\n`
    + `  terminal-bootstrap-result by id: ${JSON.stringify(countBy('recv', 'terminal-bootstrap-result'))}\n`
    + `  frame/frame-v2 by id: ${JSON.stringify(countBy('recv', 'frame'))} / ${JSON.stringify(countBy('recv', 'frame-v2'))}\n`
    + `  snapshot by id: ${JSON.stringify(countBy('recv', 'snapshot'))}\n`
    + `  session-restore-deferred by id: ${JSON.stringify(countBy('recv', 'session-restore-deferred'))}\n`
    + `  session-restore-started by id: ${JSON.stringify(countBy('recv', 'session-restore-started'))}\n`
    + `  viewed-id totals: session-restore-deferred=${answerBox(/^session-restore-deferred$/).length}`
    + ` session-restore-started=${answerBox(/^session-restore-started$/).length}`
    + ` terminal-bootstrap-result=${answerBox(/^terminal-bootstrap-result$/).length}`
    + ` frame/frame-v2=${answerBox(/^frame(-v2)?$/).length}`
    + ` snapshot=${answerBox(/^snapshot$/).length} keyframe=${answerBox(/^keyframe$/).length}\n`
    + `--- restart case sub-conditions at the deadline ---\n`
    + `  ${JSON.stringify(deadlineVerdict)}\n`
    + `--- client latch state (the page's OWN recovery record for ${viewedId}) ---\n`
    + `  at the failure/deadline: ${JSON.stringify(finalSurface && finalSurface.latch)}\n`
    + `  at the last 1 Hz sample: ${JSON.stringify(lastSample && lastSample.latch)}\n`
    + `frame trail after the restart (viewed id + control frames):\n  ${frameTrail(postRestart, [viewedId]) || '(none)'}\n`
    + `surface samples (1 Hz):\n  ${samples.map(sampleLine).join('\n  ') || '(none)'}\n`
    + `box restore/lifecycle log lines:\n${restoreLogLines(boxLogTail(20000)) || '  (none matched)'}\n`
    + `--- host session-list probes at the deadline (read-only GET /api/recent-sessions) ---\n`
    + `  box: ${JSON.stringify(boxCatalogProbe)}\n  hub: ${JSON.stringify(hubCatalogProbe)}\n`
    + `--- post-restart server log window (box restart -> deadline), relay/geometry/restore lines ---\n`
    + `hub (same process; lines after offset ${hubLogMark}):\n${relayLogLines(hubLogSince(hubLogMark))}\n`
    + `box (NEW process this boot; whole log):\n${relayLogLines(boxLogTail(400_000))}\n`
    + `box log tail:\n${boxLogTail(4000)}\nhub log tail:\n${hubLogTail(4000)}\n`
    + `page errors: ${JSON.stringify(pageErrors.slice(0, 10))}`;

  if (liveError) {
    throw new Error(`the restart case FAILED: ${viewedId} was NOT live again within ${RESTART_DEADLINE_MS}ms of the box's restart, with no page action.\n`
      + `(the surface is accepted when it paints a NEW marker pid, or — when this boot ADOPTED a surviving pty host, `
      + `${JSON.stringify(adoptedHosts)} — when it still paints the pre-restart pid AND the page took live proof `
      + `(${[...LIVE_PROOF_TYPES].join('/')}) from the restarted box for this session, in which case the typed-input echo is the end-to-end proof; `
      + `the deadline verdict below names which sub-condition failed)\n`
      + `${liveError.message}\n${observation}`, { cause: liveError });
  }
  if (echoError) {
    throw new Error(`the restart case FAILED at the INPUT step: ${viewedId} rendered again but the typed "${TYPED}" was not echoed.\n`
      + `${echoError.message}\n${observation}`, { cause: echoError });
  }
  t.diagnostic(`restart case PASS: ${viewedId} came back live and echoed "${TYPED}" with no page action.${observation}`);
});

// --- The pool-join browser case -------------------------------------------------------

// The join-code shape the server mints (lib/machine-pairing.js CODE_ALPHABET, no look-alikes): 12
// symbols in fours. Read off B's dialog, typed into A's — the exact value crossing the two pages.
const JOIN_CODE_RE = /^[BCDFGHJKLMNPQRSTVWXZ]{4}-[BCDFGHJKLMNPQRSTVWXZ]{4}-[BCDFGHJKLMNPQRSTVWXZ]{4}$/;
const PIN_RE = /^[0-9a-f]{64}$/;

/**
 * The hub's `machines` row for one instance id, read the way tests-integration/lan-first-pair.test.js
 * `machineRow()` reads it (same SELECT), tolerant of the domain split the way
 * tests/helpers/remote-pair.js `readSessionRow()` is: the row lives in `core.db` once the split has
 * enrolled, `task-manager.db` otherwise. Read-only; both files are tried, and a missing row is null.
 */
function joinPoolMachineRow(dataDir, instanceId) {
  for (const name of ['core.db', 'task-manager.db']) {
    const file = path.join(dataDir, name);
    if (!fs.existsSync(file)) continue;
    let db = null;
    try {
      db = new Database(file, { readonly: true, fileMustExist: true, timeout: 5000 });
      const row = db.prepare('SELECT instance_id, display_name, url, urls_json, lan_tls_json FROM machines WHERE instance_id = ?').get(instanceId);
      if (row) return row;
    } catch {
      // expected: this domain file does not hold `machines` (or is mid-checkpoint) — try the next
    } finally {
      try { if (db) db.close(); } catch { /* expected: already closed */ }
    }
  }
  return null;
}

/**
 * Open one machine's own page and bring its Machines surface up the way the UI does: load the app,
 * then `navTo('machines')` (public/index.html's own router entry the `#machines` hash dispatches to).
 * Resolves once the panel is displayed and its header button row has rendered.
 */
async function openMachinesPanel(page, url) {
  await page.goto(url, { waitUntil: 'domcontentloaded', timeout: HANG_GUARD_MS });
  // `polling: 100` — never Playwright's default `raf` clock (see waitForPageReady's note): a starved
  // frame clock would stall this wait on an already-true predicate.
  await page.waitForFunction(
    () => typeof window.navTo === 'function' && !!document.getElementById('machines-panel'),
    null, { timeout: HANG_GUARD_MS, polling: 100 },
  );
  await page.evaluate(() => window.navTo('machines'));
  await page.waitForSelector('#machines-panel .machines-page-header', { timeout: HANG_GUARD_MS });
  const visible = await page.evaluate(() => {
    const panel = document.getElementById('machines-panel');
    return !!(panel && panel.style.display !== 'none');
  });
  assert.ok(visible, 'the Machines panel is displayed after navTo(machines)');
}

test('a browser joins a pool on one machine and adds it by code + address on the other', async (t) => {
  const missing = chromiumMissingReason();
  if (missing) { t.skip(`playwright chromium unavailable — ${missing}`); return; }

  const caseStartedAt = Date.now();
  // The tmp root is ours and ours alone, created by exact name and removed in t.after. Never a
  // gate/verify dir, never the owner's workbench.
  const joinRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-join-pool-browser-'));
  const hubDir = path.join(joinRoot, 'hub');
  const boxDir = path.join(joinRoot, 'box');
  const hubHome = path.join(joinRoot, 'hub-home');
  const boxHome = path.join(joinRoot, 'box-home');
  for (const dir of [hubDir, boxDir, hubHome, boxHome]) fs.mkdirSync(dir, { recursive: true });
  const preloadPath = writeLanLoopbackPreload(joinRoot, 'join-pool-interfaces.cjs');
  const nodeOptions = `${process.env.NODE_OPTIONS || ''} --require ${preloadPath}`.trim();
  // The box's LAN listener port is leased up front and passed as CTM_LAN_PORT, so nothing here
  // binds a number this file has not been given (the offer's LAN url is exactly this port).
  const boxLanPort = await pickPortNumber();

  let hub = null;
  let box = null;
  let browser = null;
  t.after(async () => {
    try { if (browser) await browser.close(); } catch { /* expected: a failed run may already be closed */ }
    for (const srv of [box, hub]) { try { if (srv) await srv.stop(); } catch { /* expected: stop() is idempotent */ } }
    try { fs.rmSync(joinRoot, { recursive: true, force: true }); } catch { /* expected: best-effort teardown */ }
  });

  // The env the LAN path is proven under (tests-integration/lan-first-pair.test.js): no env peer token
  // (the pool secret the pairing flow mints is the only credential), the LAN port, and a canonical
  // origin so this machine is dialable back. The loopback-LAN preload rides NODE_OPTIONS.
  const lanEnv = (tag, home, lanPort) => (port, url) => ({
    ...hostEnv(tag),
    CTM_INSTANCE_ID: '',
    CTM_SYNC_PEER_TOKEN: '',
    CTM_SYNC_PEER_TOKENS: '',
    HOME: home,
    CTM_CANONICAL_PUBLIC_ORIGIN: url,
    NODE_OPTIONS: nodeOptions,
    ...(lanPort ? { CTM_LAN_PORT: String(lanPort) } : {}),
  });

  hub = await startServer({ dataDir: hubDir, env: lanEnv(HUB_TAG, hubHome), readyTimeoutMs: HANG_GUARD_MS });
  box = await startServer({ dataDir: boxDir, env: lanEnv(BOX_TAG, boxHome, boxLanPort), readyTimeoutMs: HANG_GUARD_MS });

  const hubInstanceId = await readInstanceId(hub);
  const boxInstanceId = await readInstanceId(box);
  assert.notEqual(hubInstanceId, boxInstanceId, 'the two machines must be distinct');

  const { chromium } = require('playwright');
  browser = await chromium.launch({ headless: true });
  const pageA = await browser.newPage({ viewport: DESKTOP_VIEWPORT });
  const pageB = await browser.newPage({ viewport: DESKTOP_VIEWPORT });
  const pageErrors = [];
  const trapPage = (label, page) => {
    page.on('pageerror', (e) => pageErrors.push(`${label} pageerror: ${String(e && e.message)}`));
    page.on('console', (m) => { if (m.type() === 'error') pageErrors.push(`${label} console: ${m.text().slice(0, 200)}`); });
  };
  trapPage('A', pageA);
  trapPage('B', pageB);

  const logTail = (srv) => {
    try { return srv && srv.getLog ? srv.getLog().slice(-3000) : '(no server)'; } catch { return '(log unavailable)'; }
  };
  const diagnostics = () => `\npage errors:\n${pageErrors.length ? pageErrors.slice(0, 10).map((e) => '  ' + e).join('\n') : '  (none)'}`
    + `\nB (box) log tail:\n${logTail(box)}\n\nA (hub) log tail:\n${logTail(hub)}\n`;

  try {
    // --- 1. On B, open Machines and click "Join a pool" -----------------------------------------
    await openMachinesPanel(pageB, box.url).catch((error) => {
      throw new Error(`B: could not open the Machines page — ${error.message}`);
    });
    await pageB.locator('#machines-panel').getByRole('button', { name: 'Join a pool' }).click();

    // The dialog mints an offer and paints the 12-symbol code (the headline) and the `Address:` line
    // (filled from the offer's `lanAddress`) — both DOM conditions, no sleep.
    await pageB.waitForFunction((codeRe) => {
      const value = document.getElementById('machine-code-value');
      const address = document.getElementById('machine-code-address');
      const codeOk = !!value && new RegExp(codeRe).test(String(value.textContent || '').trim());
      const addrOk = !!address && !address.hidden && /^Address:\s*https:\/\//.test(String(address.textContent || '').trim());
      return codeOk && addrOk;
    }, JOIN_CODE_RE.source, { timeout: HANG_GUARD_MS, polling: 100 }).catch(async (error) => {
      const seen = await pageB.evaluate(() => ({
        value: (document.getElementById('machine-code-value') || {}).textContent,
        address: (document.getElementById('machine-code-address') || {}).textContent,
        error: (document.getElementById('machine-code-error') || {}).textContent,
      })).catch(() => null);
      throw new Error(`B's Join dialog did not paint a 12-symbol code + Address line: ${error.message}\n`
        + `dialog state: ${JSON.stringify(seen)}`);
    });

    const joinCode = String(await pageB.locator('#machine-code-value').textContent()).trim();
    const addressLine = String(await pageB.locator('#machine-code-address').textContent()).trim();
    const lanUrl = addressLine.replace(/^Address:\s*/, '');
    assert.match(joinCode, JOIN_CODE_RE, `the painted code is a 12-symbol join code: ${JSON.stringify(joinCode)}`);
    assert.equal(lanUrl, `https://127.0.0.1:${boxLanPort}`, `the painted address is the box's LAN listener: ${JSON.stringify(addressLine)}`);
    t.diagnostic(`step 1: B's Join dialog shows ${joinCode} and ${addressLine}`);

    // --- 2. On A, open Machines, click "+ Add machine", type that code + address, confirm ---------
    await openMachinesPanel(pageA, hub.url).catch((error) => {
      throw new Error(`A: could not open the Machines page — ${error.message}`);
    });
    await pageA.locator('#machines-panel').getByRole('button', { name: '+ Add machine' }).click();
    await pageA.waitForSelector('#machine-add-confirm', { timeout: HANG_GUARD_MS });
    await pageA.fill('#machine-join-code', joinCode);
    await pageA.fill('#machine-join-url', lanUrl);
    // The dialog enables Confirm only for a form the server can redeem (machinesJoinAddRedeem).
    await waitFor(() => pageA.evaluate(() => {
      const confirm = document.getElementById('machine-add-confirm');
      return !!confirm && confirm.disabled === false;
    }), { timeoutMs: HANG_GUARD_MS, label: 'A\'s Add dialog enables "Add machine" for code + address' })
      .catch(async (error) => {
        const seen = await pageA.evaluate(() => ({
          code: (document.getElementById('machine-join-code') || {}).value,
          url: (document.getElementById('machine-join-url') || {}).value,
          preview: (document.getElementById('machine-pair-preview') || {}).textContent,
          error: (document.getElementById('machine-add-error') || {}).textContent,
        })).catch(() => null);
        throw new Error(`A's Add dialog never enabled Confirm: ${error.message}\ndialog state: ${JSON.stringify(seen)}`);
      });
    await pageA.click('#machine-add-confirm');

    // --- 3a. A's Machines page lists B ------------------------------------------------------------
    await waitFor(() => pageA.evaluate((id) => !!document.querySelector(`.machine-page-card[data-machine-id="${id}"]`), boxInstanceId), {
      timeoutMs: HANG_GUARD_MS, label: `A's Machines page lists B (${boxInstanceId})`,
    }).catch(async (error) => {
      const addError = await pageA.evaluate(() => (document.getElementById('machine-add-error') || {}).textContent).catch(() => null);
      throw new Error(`${error.message}\nA's Add dialog error line: ${JSON.stringify(addError)}`);
    });
    t.diagnostic(`step 3a: A's Machines page lists B (${boxInstanceId}).`);

    // --- 3b. A's stored row for B carries lanTls.fingerprint --------------------------------------
    const row = joinPoolMachineRow(hubDir, boxInstanceId);
    assert.ok(row, `A stored a machines row for B (${boxInstanceId})`);
    const lanTls = JSON.parse(row.lan_tls_json || '{}');
    assert.match(String(lanTls.fingerprint || ''), PIN_RE, `A's row for B carries a canonical lanTls.fingerprint: ${row.lan_tls_json}`);
    assert.match(String(lanTls.spki || ''), PIN_RE, `A's row for B carries a canonical lanTls.spki: ${row.lan_tls_json}`);
    t.diagnostic(`step 3b: A's row for B carries lanTls.fingerprint=${lanTls.fingerprint}`);

    // --- 3c. B's still-open Join dialog flips to "✓ Joined the pool" -------------------------------
    const flipAt = Date.now();
    await waitFor(() => pageB.evaluate(() => {
      const joined = document.getElementById('machine-code-joined');
      const value = document.getElementById('machine-code-value');
      return /✓ Joined the pool/.test(String((joined && joined.textContent) || '') + '\n' + String((value && value.textContent) || ''));
    }), { timeoutMs: HANG_GUARD_MS, label: 'B\'s Join dialog flips to "✓ Joined the pool"' })
      .catch(async (error) => {
        const seen = await pageB.evaluate(() => ({
          value: (document.getElementById('machine-code-value') || {}).textContent,
          joined: (document.getElementById('machine-code-joined') || {}).textContent,
        })).catch(() => null);
        throw new Error(`${error.message}\nB dialog state: ${JSON.stringify(seen)}`);
      });
    const flipMs = Date.now() - flipAt;
    t.diagnostic(`step 3c: B's Join dialog flipped to "✓ Joined the pool" ${flipMs}ms after A confirmed (2 s pool-status poll).`);

    t.diagnostic(`PASS: B's page minted ${joinCode} at ${lanUrl}; A's page added it; A lists B with lanTls.fingerprint=${lanTls.fingerprint}; B flipped in ${flipMs}ms. `
      + `case took ${Date.now() - caseStartedAt}ms.`);
  } catch (error) {
    throw new Error(`FAILED: ${error.message}\n${diagnostics()}`, { cause: error });
  }
});
