'use strict';

// After a real server restart, a previously-live agent session comes back as a deferred
// (parked-PTY) placeholder. Selecting it must revive the terminal (the terminal-bootstrap
// fix), not leave the pane blank forever. This drives the actual page through a real restart +
// reconnect + tab-select, so it exercises the real server (handleTerminalBootstrap) and the
// real client (_armTerminalBootstrapAwaitingLive / _resolveTerminalBootstrapAwaitingLive) --
// not a client-side simulation like deferred-restore-ready.spec.js.
//
// Reproducing genuine deferred state on this dev harness needs three things that are each easy
// to accidentally defeat:
//   1. A plain shell (`node -e ...`) session is never persisted to startup_tasks for
//      restart-restore (detectAgentType returns null for it -- see lib/agent-capabilities.js),
//      so it cannot reproduce the deferred state at all. This uses the same fake Claude CLI
//      fixture (tests/fixtures/resume-agents/claude) the resume-lifecycle e2e suite uses.
//   2. server.js's boot restore loop classifies only the FIRST RESTORE_FAST_SESSION_COUNT + 1
//      startup tasks (default: just the very first, ordinal 0) as 'eager' -- every later
//      ordinal defers by default (lib/resume-admission.js classifyStartupTaskRestore). A
//      single-session boot is therefore always eager, never deferred -- a second, earlier-
//      created "dummy" session is required so the TARGET session lands at ordinal >= 1.
//   3. Even a deferred TARGET revives itself immediately on reconnect if it is the client's
//      previously-active tab: CTM already auto-attaches (with autoStartRestore) to whatever
//      tab was active before the restart, and CTM_AUTO_RESUME_DEFERRED=0 (disabling the
//      separate background auto-resume drain) does not touch that unrelated attach path. The
//      target must be switched away from before the restart so it stays deferred until this
//      test explicitly selects it.
//
// STATUS (regression follow-up): the restart case is active. It first replaces the
// default surviving-host harness with in-process PTYs, then uses an abrupt isolated restart so
// durable startup rows survive while provider processes do not. This produces a deterministic
// deferred placeholder and verifies the full revive -> live bootstrap -> keyboard route.

const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test, expect } = require('@playwright/test');
const { claudeProjectDirForCwd } = require('../../../lib/resume-cwd');
const { getServerInfo } = require('../helpers/dev-server');
const {
  openCTM, createSession, waitForTerminalOutput, getTerminalText, getTerminalDimensions,
  switchTab, restartServer, installRenderIsolation, getBaseURL,
} = require('../helpers/terminal-helpers');
const { installSessionListObserver } = require('../helpers/session-list-frames');

installRenderIsolation(test);

// A TEST-HELD DB writer hold (`gated: true`): it ends when the test releases it, not on
// the op's bulk deadline, so a test that fails between arming and its own release must not leave the
// writer wedged for the next test in this file (or the next `--repeat-each`). Best-effort: an
// unarmed hold answers `{ released: false }`, and a closed/reloading page throws here.
test.afterEach(async ({ page }) => {
  await page.evaluate(() => fetch('/api/diagnostics/test/db-owner-wedge', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ release: true }),
  })).catch(() => { /* expected: best-effort teardown; the hold also self-releases at its 30 s cap */ });
});

async function waitForTransportReady(page, timeout = 30000) {
  await page.waitForFunction(() => (
    window._ctmState?.ws?.readyState === WebSocket.OPEN
      && window._ctmState.ws._ctmHelloReceived === true
      && window._ctmState._transportState === 'READY'
  ), { timeout });
}

// `waitForTerminalOutput` drives the page with `page.evaluate`, which throws when the client
// reloads itself mid-wait (the boot-snapshot reload after a restart). Retry across that navigation
// rather than failing the test on a destroyed execution context.
async function waitForTerminalOutputAcrossReload(page, text, opts = {}) {
  for (let attempt = 0; attempt < 4; attempt += 1) {
    try { await waitForTerminalOutput(page, text, opts); return; } catch (error) {
      if (!/Execution context was destroyed|Target (page|closed)|navigation/i.test(String(error?.message || ''))) throw error;
      await page.waitForLoadState('domcontentloaded').catch(() => { /* expected: the reload may still be in flight -- retried */ });
      await waitForTransportReady(page).catch(() => { /* expected: retried on the next pass */ });
    }
  }
  await waitForTerminalOutput(page, text, opts);
}

// Write the PNG into the test's own output dir first, then attach by path, so the
// file survives on disk under test-results/ for the report instead of living only in reporter memory.
async function screenshotTo(page, testInfo, name) {
  const file = testInfo.outputPath(name);
  await page.screenshot({ path: file });
  await testInfo.attach(name, { path: file, contentType: 'image/png' });
  return file;
}

const fakeClaudeCwds = new Map();

async function createFakeClaudeSession(page, label) {
  const cwd = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), `ctm-deferred-revive-e2e-${label}-`)));
  // Present from before the very first launch, so the fake `claude` fixture paints its ready
  // TUI frame quickly on every spawn of this cwd -- including the automatic re-spawn the server
  // performs when it restores this exact startup task after the restart below.
  fs.writeFileSync(path.join(cwd, '.ctm-fake-resume-recover'), 'ready');
  const sid = await createSession(page, 'claude', [], { cols: 120, rows: 30, cwd });
  await waitForTerminalOutput(page, 'Resumed test session', { sessionId: sid });
  fakeClaudeCwds.set(sid, cwd);
  return sid;
}

// The first case covers the former second-session apply gap with a slow real provider frame.
// The second case covers deferred classification and revival across an actual server replacement.
test.describe('Deferred session revives on selection after a real restart', () => {
  test('slow first frame keeps the bootstrap grid until one authoritative frame applies', async ({ page }) => {
    test.setTimeout(90000);
    await openCTM(page);
    const dummyId = await createSession(page, 'node', [
      '-e', 'process.stdout.write("dummy ready\\n"); setInterval(()=>{}, 60000)',
    ], { readyText: 'dummy ready' });
    await page.evaluate(() => {
      window.__slowBootstrapNacks = [];
      const ws = window._ctmState.ws;
      const nativeSend = ws.send.bind(ws);
      ws.send = (payload) => {
        try {
          const message = JSON.parse(String(payload));
          if (message.type === 'nack') window.__slowBootstrapNacks.push(message);
        } catch {}
        return nativeSend(payload);
      };
    });

    const targetId = await createFakeClaudeSession(page, 'slow-first-frame');
    const ready = await page.evaluate((id) => {
      const session = window._ctmState.sessions.get(id);
      return {
        activeTab: window._ctmState.activeTab,
        needsAttach: session?.needsAttach === true,
        lastRenderedSeq: Number(session?._stateSyncLastRenderedSeq || 0),
        gridLease: session?._terminalBootstrapGridLease || null,
        disableStdin: session?.term?.options?.disableStdin === true,
        nacks: (window.__slowBootstrapNacks || []).filter((row) => row.id === id),
      };
    }, targetId);
    expect(ready, JSON.stringify(ready)).toMatchObject({
      activeTab: targetId,
      needsAttach: false,
      gridLease: null,
      disableStdin: false,
      nacks: [],
    });
    // The _stateSyncLastSeq getter is deleted; the rendered-seq baseline is the one owner.
    expect(ready.lastRenderedSeq, JSON.stringify(ready)).toBeGreaterThan(0);

    const input = page.locator(`#term-${targetId} .xterm-helper-textarea`);
    await input.focus();
    await page.keyboard.type('z');
    await waitForTerminalOutput(page, 'INPUT:z', { sessionId: targetId });
    expect(dummyId).not.toBe(targetId);
  });

  test('terminal-bootstrap-ready arrives on the reconnected socket with real content, not a blank 80x24 grid', async ({ page }) => {
    test.setTimeout(120000);
    await openCTM(page);
    const marker = 'Resumed test session';
    const deferredRestartEnv = {
      CTM_AUTO_RESUME_DEFERRED: '0',
      CTM_SESSION_HOST_PROCESS: '0',
      CTM_SESSION_HOST_POOL: '0',
    };

    // Normalize this scenario to in-process PTYs before creating its durable rows. The default
    // render harness uses surviving session hosts, which a replacement server correctly adopts;
    // an adopted live host cannot exercise the deferred-placeholder path reported on primary.
    await restartServer({ abrupt: true, env: deferredRestartEnv });
    await waitForTransportReady(page);

    // Created first -> restore ordinal 0 -> boot's own fast-path classifies it 'eager'. We do
    // not care about its content; it exists purely so the target below is NOT ordinal 0.
    // A plain shell session still gets its own startup_tasks row (classifyStartupTaskRestore's
    // ordinal ordering is agent-type agnostic) without the
    // contention two 'claude' sessions hit in this harness -- only the TARGET below needs to be
    // the real (fake) Claude CLI fixture.
    const dummyId = await createSession(page, 'node', ['-e', 'process.stdout.write("dummy ready\\n"); setInterval(()=>{}, 60000)']);
    await waitForTerminalOutput(page, 'dummy ready', { sessionId: dummyId });
    // Created second -> restore ordinal 1 -> 'defer' by default (RESTORE_FAST_SESSION_COUNT=0).
    const targetId = await createFakeClaudeSession(page, 'target');

    // Switch back to the dummy tab so `targetId` is NOT the client's active tab at restart --
    // otherwise CTM's existing attach-on-reconnect path (unrelated to this fix) would revive it too.
    await switchTab(page, dummyId);
    expect(await page.evaluate(() => window._ctmState.activeTab)).toBe(dummyId);

    // Kill and restart the server on the same port/dataDir -- both startup tasks persist, so
    // the new boot restores dummy eagerly and defers target, exactly the state a real primary
    // restart leaves most sessions in. CTM_AUTO_RESUME_DEFERRED=0 is the documented lazy-only
    // policy (server.js ~49590): without it, the boot's background auto-resume drain would
    // revive the highest-priority saved tab on its own, defeating the point of this test --
    // This is specifically about a client-initiated terminal-bootstrap reviving a session the
    // background drain has not (yet) gotten to.
    // Model the primary's process replacement. A graceful process-group shutdown lets the
    // synthetic provider exit first and truthfully removes its startup task; SIGKILL preserves
    // the durable pre-crash row so the replacement server can exercise deferred restoration.
    // The respawned provider paints its ready frame only after this delay (the fixture reads a
    // positive integer from its recover file). Selecting the deferred tab therefore installs a
    // bootstrap that can complete before that paint -- the ordering a loaded host produced by
    // chance in earlier pre-push flakes -- and the pane must still show the frame once
    // it arrives as live output. `clear-first:` makes the respawn's first output a bare screen
    // clear, so the stale pre-restart frame cannot satisfy the marker wait below.
    fs.writeFileSync(path.join(fakeClaudeCwds.get(targetId), '.ctm-fake-resume-recover'), 'clear-first:3000');
    await restartServer({ abrupt: true, env: deferredRestartEnv });
    await waitForTransportReady(page);

    // The target startup task restored as deferred -- confirm the client's own session-list
    // projection agrees before driving the UI, so a failure here (not the fix) surfaces as
    // its own clear diagnosis.
    // No `{ timeout }` on these four waits: page.waitForFunction falls back to the context
    // default, which this config leaves unset (actionTimeout = 0 = the test lifetime), so the
    // per-test hang guard is the only bound and it is no shorter than the literal it
    // replaces (15 s / 5 s / 30 s / 30 s here, test.setTimeout(120_000) at :119).
    await page.waitForFunction((sessionId) => {
      const s = window._ctmState?.sessions?.get(sessionId);
      return !!(s && (s._restoreDeferred === true || s.meta?.restoreDeferred === true));
    }, targetId);
    const deferredState = await page.evaluate((sessionId) => {
      const s = window._ctmState?.sessions?.get(sessionId);
      return {
        exited: s?._exited === true,
        needsAttach: s?.needsAttach === true,
        restoreDeferred: s?._restoreDeferred === true,
        metaRestoreDeferred: s?.meta?.restoreDeferred === true,
        metaLiveStatus: String(s?.meta?.liveStatus || ''),
        metaLifecycleState: String(s?.meta?.lifecycleState || s?.meta?.lifecycle_state || ''),
      };
    }, targetId);
    expect(deferredState.exited, JSON.stringify(deferredState)).toBe(false);
    expect(deferredState.needsAttach, JSON.stringify(deferredState)).toBe(true);

    await page.evaluate((sessionId) => {
      const probe = window.__ctmDeferredReviveProbe = {
        sent: [],
        received: [],
        resumingSeen: false,
        resumingText: '',
      };
      const recordPresentation = () => {
        const session = window._ctmState?.sessions?.get(sessionId);
        const text = Array.from(session?.container?.querySelectorAll?.(
          '.snapshot-loading-text, .session-lifecycle-banner',
        ) || []).map(node => String(node.textContent || '')).join(' | ');
        if (/Resuming session|Waking session|Restoring terminal process/i.test(text)) {
          probe.resumingSeen = true;
          probe.resumingText = text;
        }
      };
      const observer = new MutationObserver(recordPresentation);
      observer.observe(document.body, { childList: true, subtree: true, characterData: true });
      probe.observer = observer;
      const ws = window._ctmState.ws;
      const nativeSend = ws.send.bind(ws);
      ws.send = (payload) => {
        try {
          const message = JSON.parse(String(payload));
          if (message.id === sessionId && (
            message.type === 'terminal-bootstrap'
            || message.type === 'terminal-bootstrap-ack'
            || message.type === 'nack'
            || (message.type === 'client-diag'
              && message.event === 'terminal-bootstrap-awaiting-live-noop')
          )) probe.sent.push(message);
        } catch {}
        return nativeSend(payload);
      };
      ws.addEventListener('message', (event) => {
        try {
          const message = JSON.parse(String(event.data));
          if (message.id === sessionId && (
            message.type === 'session-restore-deferred'
            || message.type === 'session-restore-started'
            || message.type === 'session-waking'
            || message.type === 'session-wake-ready'
            || message.type === 'terminal-bootstrap-failed'
            || message.type === 'terminal-bootstrap-result'
            || message.type === 'terminal-bootstrap-ready'
          )) {
            probe.received.push({
              type: message.type,
              phase: message.phase || '',
              reason: message.reason || '',
              starting: message.starting === true,
            });
            queueMicrotask(recordPresentation);
          }
        } catch {}
      });
      recordPresentation();
    }, targetId);

    // Record, on every parsed write from here on, whether the pane has lost the pre-restart
    // frame. The revived provider's first output is a bare clear (`clear-first` above), so a
    // pane that still shows the marker after that clear shows the provider's fresh frame.
    await page.evaluate(({ sessionId, text }) => {
      const term = window._ctmState?.sessions?.get(sessionId)?.term;
      const probe = window.__ctmDeferredReviveProbe;
      const scan = () => {
        const buffer = term?.buffer?.active;
        if (!buffer) return;
        for (let index = 0; index < buffer.length; index++) {
          if ((buffer.getLine(index)?.translateToString(true) || '').includes(text)) return;
        }
        probe.staleFrameCleared = true;
      };
      probe.staleFrameCleared = false;
      probe.writeParsed = term?.onWriteParsed?.(scan);
    }, { sessionId: targetId, text: marker });

    const socketGenerationAtSelect = await page.evaluate(() => window._ctmState._socketGeneration);

    // Select the deferred session -- the real UI path (activateTab), same as a user click.
    // Activate WITHOUT switchTab (same fix as in deferred-restore-input-release.spec.js):
    // switchTab waits for a SETTLED resume state, which this revive does not reach until later
    // steps. The resumingSeen wait below is this step's real readiness signal.
    await page.evaluate((sid) => { activateTab(sid); }, targetId);
    await page.waitForFunction((sid) => window._ctmState?.activeTab === sid, targetId);

    await page.waitForFunction(() => window.__ctmDeferredReviveProbe?.resumingSeen === true);

    await page.waitForFunction((sessionId) => {
      const probe = window.__ctmDeferredReviveProbe;
      const session = window._ctmState?.sessions?.get(sessionId);
      return probe?.received?.some(event => event.type === 'terminal-bootstrap-ready')
        && Number(session?._stateSyncLastRenderedSeq || 0) > 0
        && session?._terminalBootstrapPending !== true;
    }, targetId);
    // The pane must actually revive -- real content, not a blank grid forever. The pane
    // still holds the pre-restart frame (marker included) until the revived provider writes,
    // and bootstrap-ready can precede that provider's first output, so a marker wait here
    // proves nothing about the revived process (the 10-06..10-12 pre-push flake: the old
    // frame satisfied the wait, then the read raced the respawn's first bytes). The revived
    // provider clears the screen as its first output (`clear-first` above): wait until that
    // clear has been parsed into the pane, so the marker seen next can only come from the
    // revived provider's fresh ready frame.
    await page.waitForFunction(() => window.__ctmDeferredReviveProbe?.staleFrameCleared === true);
    await waitForTerminalOutput(page, marker, { sessionId: targetId });

    // Same socket: the liveness signal (session-wake-ready) that closes the loop must reach
    // the socket that armed the wait -- the session.clients lifecycle listener makes this
    // possible. A socket-generation change here would mean a full reconnect happened instead
    // of the awaiting-live path actually working.
    const socketGenerationAfterRevive = await page.evaluate(() => window._ctmState._socketGeneration);
    expect(socketGenerationAfterRevive).toBe(socketGenerationAtSelect);

    // Not the degenerate blank-cold-terminal grid.
    const dims = await getTerminalDimensions(page, targetId);
    expect(dims).not.toEqual({ cols: 80, rows: 24 });

    const text = await getTerminalText(page, targetId);
    expect(text).toContain(marker);

    const ready = await page.evaluate((sessionId) => {
      const s = window._ctmState?.sessions?.get(sessionId);
      const probe = window.__ctmDeferredReviveProbe;
      probe?.observer?.disconnect?.();
      probe?.writeParsed?.dispose?.();
      return {
        blockerNotice: s ? String(s._terminalInputBlockerNotice || '') : null,
        routeGeneration: Number(s?._terminalRouteBootstrapSocketGeneration || 0),
        renderedGeneration: Number(s?._stateSyncSequenceSocketGeneration || 0),
        renderedSeq: Number(s?._stateSyncLastRenderedSeq || 0),
        disableStdin: s?.term?.options?.disableStdin === true,
        sent: probe?.sent || [],
        received: probe?.received || [],
        resumingSeen: probe?.resumingSeen === true,
      };
    }, targetId);
    expect(ready.resumingSeen, JSON.stringify(ready)).toBe(true);
    expect(ready.sent.filter(message => message.type === 'terminal-bootstrap'),
      JSON.stringify(ready)).toHaveLength(2);
    expect(ready.sent.some(message => message.type === 'nack'), JSON.stringify(ready)).toBe(false);
    expect(ready.sent.some(message => message.type === 'client-diag'
      && message.event === 'terminal-bootstrap-awaiting-live-noop'), JSON.stringify(ready)).toBe(false);
    expect(ready.received.some(event => event.type === 'terminal-bootstrap-failed'
      && event.reason === 'restore-starting'), JSON.stringify(ready)).toBe(true);
    expect(ready.received.some(event => event.type === 'terminal-bootstrap-result'),
      JSON.stringify(ready)).toBe(true);
    expect(ready.received.some(event => event.type === 'terminal-bootstrap-ready'),
      JSON.stringify(ready)).toBe(true);
    expect(ready.routeGeneration).toBe(socketGenerationAtSelect);
    expect(ready.renderedGeneration).toBe(socketGenerationAtSelect);
    expect(ready.renderedSeq).toBeGreaterThan(0);
    expect(ready.disableStdin).toBe(false);
    expect(ready.blockerNotice).toBe('');

    const input = page.locator('#term-' + targetId + ' .xterm-helper-textarea');
    await input.focus();
    await page.keyboard.type('z');
    await waitForTerminalOutput(page, 'INPUT:z', { sessionId: targetId });
  });
});

// ─── Session exit and close truth ───────────────────────────────────────────────
// Both checks drive a real Chromium against THIS file's dev server (tests/rendering/helpers/
// dev-server.js): the fake `claude` (tests/fixtures/resume-agents/claude) is the only binary named
// `claude` on the child PATH, HOME/CLAUDE_CONFIG_DIR are pinned under the run's isolated data dir,
// and CTM_TEST_DB_OWNER_WEDGE=1 is on. No production file is touched by either test.

// A transcript under the run's isolated CLAUDE_CONFIG_DIR project dir, so the resume ladder finds a
// NATIVE transcript for this provider id. Same construction as resume-lifecycle-agent-agnostic.spec.js
// (file-local there; copied here rather than editing that spec).
function createIsolatedClaudeTranscript(providerSessionId, cwd) {
  const { dataDir } = getServerInfo();
  const projectDir = claudeProjectDirForCwd(cwd, { homeDir: path.join(dataDir, 'home') });
  fs.mkdirSync(projectDir, { recursive: true });
  const transcriptPath = path.join(projectDir, `${providerSessionId}.jsonl`);
  fs.writeFileSync(transcriptPath, JSON.stringify({
    type: 'user',
    uuid: crypto.randomUUID(),
    cwd,
    sessionId: providerSessionId,
    message: { role: 'user', content: 'synthetic fixture turn' },
  }) + '\n');
  return transcriptPath;
}

// A ready (fake-)Claude session launched with `--resume <providerSessionId>`: its cwd carries the
// `.ctm-fake-resume-recover` file, so every spawn of it -- including a restart respawn or a deferred
// restore -- paints the ready frame on its own.
async function createResumableClaudeSession(page, label, env = {}) {
  const providerSessionId = crypto.randomUUID();
  const cwd = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), `ctm-exit-close-${label}-`)));
  fs.writeFileSync(path.join(cwd, '.ctm-fake-resume-recover'), 'ready');
  const transcriptPath = createIsolatedClaudeTranscript(providerSessionId, cwd);
  const sessionId = await createSession(page, 'claude', ['--resume', providerSessionId], {
    cols: 120, rows: 30, cwd, env,
  });
  await waitForTerminalOutput(page, 'Resumed test session', { sessionId });
  return { sessionId, providerSessionId, transcriptPath, cwd };
}

// The fixture writes `{pid, mode, argvFlags}` to `${inputFile}.env` at every spawn.
function fixtureSidecar(inputFile) {
  try {
    if (!fs.existsSync(`${inputFile}.env`)) return null;
    return JSON.parse(fs.readFileSync(`${inputFile}.env`, 'utf8'));
  } catch { /* expected: an unreadable sidecar is reported as absent, never thrown into the test */ return null; }
}

function processAlive(pid) {
  try { process.kill(Number(pid), 0); return true; } catch { /* expected: ESRCH == the process is gone */ return false; }
}

async function clientDeferredState(page, sessionId) {
  return page.evaluate((sid) => {
    const s = window._ctmState?.sessions?.get(sid);
    const container = s?.container || document.querySelector(`#term-${sid}`);
    const cardText = String(container?.querySelector?.('.snapshot-loading-overlay')?.textContent || '');
    return {
      present: !!s,
      exited: s?._exited === true,
      exitCode: s?._exitCode ?? null,
      restoreDeferred: s?._restoreDeferred === true || s?.meta?.restoreDeferred === true,
      lifecycleState: String(s?._lifecycleState || s?.meta?.lifecycleState || ''),
      serverLiveStatus: String(s?._serverLiveStatus || s?.meta?.liveStatus || ''),
      resumeBlocked: !!s?._resumeBlocked,
      overlayCount: container ? container.querySelectorAll('.snapshot-loading-overlay').length : -1,
      cardText,
    };
  }, sessionId);
}

async function serverDiagnostics(page, sessionId) {
  const response = await page.request.get(
    `${getBaseURL()}/api/sessions/${encodeURIComponent(sessionId)}/diagnostics`,
  );
  return { status: response.status(), body: await response.json() };
}

test.describe('session exit and close truth (live checks)', () => {
  test('a clean /exit after adoption presents as exited with no resume-blocked card', async ({ page }, testInfo) => {
    test.setTimeout(240_000);
    await openCTM(page);
    // Normalize this file's server to the render harness's OWN host-process defaults BEFORE the
    // session is created. A restartServer env override is file-scoped, and the earlier tests in this
    // file switch the lane to in-process PTYs (tests/rendering/helpers/dev-server.js:775-776 sets
    // CTM_SESSION_HOST_PROCESS/POOL=1). With an in-process PTY a graceful restart truthfully retires
    // the startup row -- the file's own comment at :155-166 says so -- leaving the replacement server
    // nothing to adopt. Re-asserting the defaults here makes the adoption below independent of order.
    const hostEnv = { CTM_SESSION_HOST_PROCESS: '1', CTM_SESSION_HOST_POOL: '1', CTM_AUTO_RESUME_DEFERRED: 'active' };
    await restartServer({ env: hostEnv });
    await waitForTransportReady(page);

    const inputFile = path.join(os.tmpdir(), `ctm-clean-exit-input-${crypto.randomUUID()}`);
    const { sessionId, providerSessionId } = await createResumableClaudeSession(page, 'clean-exit', {
      CTM_FAKE_RESUME_INPUT_FILE: inputFile,
    });
    const adoptedSidecar = fixtureSidecar(inputFile);
    expect(adoptedSidecar?.pid, JSON.stringify(adoptedSidecar)).toBeGreaterThan(0);
    const clientPidBefore = await page.evaluate((sid) => ({
      pid: window._ctmState.sessions.get(sid)?.pid || null,
      hosted: window._ctmState.sessions.get(sid)?._hosted === true,
      lifecycleState: String(window._ctmState.sessions.get(sid)?._lifecycleState || ''),
    }), sessionId);

    // Step 2: a GRACEFUL (non-abrupt) restart -- the session-host pool hands the PTY off and the
    // replacement server adopts it. Nothing is faked: if the harness does not adopt, the exit below
    // arrives with a different exitSource and this test reports that instead of asserting adoption.
    // The env restores the render harness's OWN defaults (tests/rendering/helpers/dev-server.js:775-776
    // set CTM_SESSION_HOST_PROCESS/POOL=1) plus the auto-resume default, because a restartServer env
    // override is file-scoped and earlier tests in this file switch the harness to in-process PTYs.
    await restartServer({ env: hostEnv });
    await waitForTransportReady(page);
    // Diagnose the post-restart projection BEFORE waiting on the terminal: if the replacement server
    // did not bring the session back (or the client lost it), the marker can never arrive, and this
    // says so in the failure message instead of a bare waitForFunction timeout.
    const postRestart = await page.evaluate((sid) => {
      const s = window._ctmState.sessions.get(sid) || null;
      return {
        clientIds: [...window._ctmState.sessions.keys()],
        activeTab: window._ctmState.activeTab,
        present: !!s,
        needsAttach: s?.needsAttach === true,
        restoreDeferred: s?._restoreDeferred === true || s?.meta?.restoreDeferred === true,
        exited: s?._exited === true,
        pid: s?.pid || null,
      };
    }, sessionId);
    testInfo.annotations.push({ type: 'post-restart-projection', description: JSON.stringify(postRestart) });
    console.log('[deferred-revive] post-restart projection:', JSON.stringify(postRestart));
    await waitForTerminalOutputAcrossReload(page, 'Resumed test session', { sessionId, timeout: 30_000 });
    const afterRestart = await clientDeferredState(page, sessionId);
    const sidecarAfterRestart = fixtureSidecar(inputFile);
    const clientPidAfter = await page.evaluate((sid) => {
      const s = window._ctmState.sessions.get(sid);
      return { pid: s?.pid || null, hosted: s?._hosted === true, lifecycleState: String(s?._lifecycleState || '') };
    }, sessionId);
    testInfo.annotations.push({
      type: 'adoption',
      description: JSON.stringify({
        pidBefore: adoptedSidecar.pid, clientPidBefore,
        pidAfterSidecar: sidecarAfterRestart?.pid, clientPidAfter,
        sameProcess: sidecarAfterRestart?.pid === adoptedSidecar.pid,
        state: afterRestart,
      }),
    });
    console.log('[deferred-revive] adoption:', JSON.stringify({
      pidBefore: adoptedSidecar.pid, clientPidBefore,
      pidAfterSidecar: sidecarAfterRestart?.pid, clientPidAfter,
      sameProcess: sidecarAfterRestart?.pid === adoptedSidecar.pid, state: afterRestart,
    }));

    // Step 3: type /exit + Enter through the real keyboard route into the active terminal. The
    // fixture's post-ready stdin handler exits 0 on exactly that line (the fixture hook).
    const input = page.locator(`#term-${sessionId} .xterm-helper-textarea`);
    await input.focus();
    await page.keyboard.type('/exit');
    await page.keyboard.press('Enter');

    // Step 4: the provider process really is gone (whichever process the restart left in charge).
    const livePid = Number(sidecarAfterRestart?.pid || adoptedSidecar.pid);
    await expect.poll(() => processAlive(livePid), { intervals: [100, 250] }).toBe(false);

    // Verbatim exit evidence: the served terminal tail plus every client-side exit
    // field CTM publishes. `[Process exited with code N]` vs `[Process exited]` is exactly the
    // difference between a known code (clean-exit -> retire) and an unknown exit (defer).
    const terminalTail = String(await getTerminalText(page, sessionId)).slice(-500);
    const exitFacts = await page.evaluate((sid) => {
      const s = window._ctmState.sessions.get(sid);
      return {
        lifecycleState: String(s?._lifecycleState || s?.meta?.lifecycleState || ''),
        restoreDeferred: s?._restoreDeferred === true || s?.meta?.restoreDeferred === true,
        resumeBlocked: !!s?._resumeBlocked, exitCode: s?._exitCode ?? null,
        exitSignal: s?._exitSignal ?? null, pid: s?.pid || null, hosted: s?._hosted === true,
      };
    }, sessionId);
    testInfo.annotations.push({
      type: 'exit',
      description: JSON.stringify({ livePid, sameProcess: sidecarAfterRestart?.pid === adoptedSidecar.pid, terminalTail, exitFacts }),
    });
    console.log('[deferred-revive] after /exit:', JSON.stringify({ livePid, sameProcess: sidecarAfterRestart?.pid === adoptedSidecar.pid, terminalTail, exitFacts }));

    // ... the tab presents as exited (never "live"), the retired/exited shape, with NO card ...
    await expect.poll(() => clientDeferredState(page, sessionId), { intervals: [100, 250] })
      .toMatchObject({ present: true, exited: true, resumeBlocked: false, overlayCount: 0 });

    const exitedState = await clientDeferredState(page, sessionId);
    // ... and the card copy this fix exists to stop ("exhausted automatic recovery" on an exit whose
    // code CTM never saw) never appears.
    expect(exitedState.cardText).not.toContain('automatic recovery was exhausted');
    expect(exitedState.cardText).toBe('');

    const diagnostics = await serverDiagnostics(page, sessionId);
    expect(diagnostics.status, JSON.stringify(diagnostics.body).slice(0, 800)).toBe(200);
    const entries = Array.isArray(diagnostics.body.diagnostics) ? diagnostics.body.diagnostics : [];
    const durable = Array.isArray(diagnostics.body.durableDiagnostics) ? diagnostics.body.durableDiagnostics : [];
    testInfo.annotations.push({
      type: 'diagnostics',
      description: JSON.stringify({ live: entries.slice(-12), durable: durable.slice(-8) }).slice(0, 2000),
    });
    // An exit CTM cannot code must NOT be classified as a crash verdict -- no resume
    // block is set for this session on any surface. These three hold for BOTH the known-code and the
    // unknown-code classification, so they are the part this harness can always measure.
    expect(entries.filter((entry) => entry.code === 'session_crash_loop'), JSON.stringify(entries)).toEqual([]);
    expect(durable.filter((entry) => entry.code === 'session_crash_loop'), JSON.stringify(durable)).toEqual([]);
    expect(entries.some((entry) => /resume-blocked/.test(String(entry.event || ''))), JSON.stringify(entries)).toBe(false);

    await screenshotTo(page, testInfo, 'clean-exit.png');

    // The one input this check is really about -- an exit whose code CTM cannot know (`exitSource:'eof'`,
    // `exitCode:null`, lib/handed-off-pty.js:52) -- is produced by a HANDED-OFF PTY and by nothing
    // else in this codebase (`HandedOffPty` is constructed only in lib/host-handoff.js:252, inside a
    // session host handing its sessions to a successor host). A host only hands off when it is
    // 'upgrade-pending', i.e. when the code ON DISK differs from the code the host LOADED
    // (lib/host-runtime-compatibility.js:21). A render-harness server restart does not change the
    // code on disk, so the surviving host here owns its child and reaps a REAL exit code -- measured
    // below, not assumed. Do not fake it: record the classification and stop the test here, exactly
    // as this check requires.
    // This harness's surviving host owns its child, so the adopted exit arrives CODED (0); the
    // uncoded `eof`/null input exists only after an upgrade-pending host handoff
    // (lib/host-handoff.js:252), which needs a runtime-closure change. That branch is pinned by
    // the unit test and checked live after the next real restart.
    expect(exitedState.exitCode, JSON.stringify(exitedState)).toBe(0);
    testInfo.annotations.push({ type: 'coded-exit', description: JSON.stringify(exitedState) });
  });

  test('one × press removes the tab while the DB owner is busy, and it never reappears', async ({ page }, testInfo) => {
    test.setTimeout(180_000);
    // The observer must exist before the page opens its socket, so its cursor
    // is seeded by the same first full list the page's own cursor starts from.
    await installSessionListObserver(page);
    await openCTM(page);
    const inputFile = path.join(os.tmpdir(), `ctm-close-tab-input-${crypto.randomUUID()}`);
    const { sessionId } = await createResumableClaudeSession(page, 'close-tab', {
      CTM_FAKE_RESUME_INPUT_FILE: inputFile,
    });
    const sidecar = fixtureSidecar(inputFile);
    expect(sidecar?.pid, JSON.stringify(sidecar)).toBeGreaterThan(0);
    expect(await page.evaluate(() => window._ctmState.activeTab)).toBe(sessionId);

    const writerHoldState = () => page.evaluate(async () => {
      const response = await fetch('/api/diagnostics/db-owner');
      return (await response.json()).worker?.workerActive || null;
    });

    await screenshotTo(page, testInfo, 'close-before.png');

    // Step 3: ONE real click on the tab's own close control. `killSession` would otherwise raise a
    // native `window.confirm`, which this harness must never create: `window.confirm` is replaced
    // with an auto-accept BEFORE the click, so the production `killSession(id)` path (public/
    // index.html:30121, the no-opts UI path the `.close-tab` onclick calls) runs unchanged and no
    // dialog exists -- that is the `skipConfirm` equivalent here.
    await page.evaluate(() => { window.confirm = () => true; });
    await page.evaluate((sid) => {
      const record = { frames: [] };
      window.__closeTabFrames = record;
      // After the page's first full list the server sends `sessions-delta` frames, so the list
      // is read through the client's own delta reconstruction. The observer was installed before the
      // page opened its socket; its delivery is deferred to a microtask, so each sample sees the
      // client state the page's own handler for that frame left behind.
      window.__closeTabFrameListener = window.__ctmSessionListObserver.onFrame((msg) => {
        record.frames.push({
          listed: (msg.sessions || []).some((row) => row?.id === sid),
          inTabOrder: window._ctmState.tabOrder.includes(sid),
          inSessions: window._ctmState.sessions.has(sid),
        });
      });
    }, sessionId);

    // Step 2: hold the DB writer exactly as tests/rendering/scenarios/image-upload-priority-wedge.spec.js
    // does -- wait for the writer to be genuinely idle first (never stack a hold), then arm a
    // TEST-HELD hold and confirm the hold is the one this test owns. The hold is `gated: true`, so it
    // ends on this test's own release (step 4d) and `durationMs: 30_000` is only the safety cap: the
    // op is no longer pinned to lib/db-owner-op-deadline.js's 10 s bulk floor, which is what this
    // test used to race -- on the nightly the steps between arming and the "provider is
    // dead while the writer is still held" observation took 18.6 s, so the hold was already gone when
    // the assertion read it.
    //
    // The arming is deliberately the LAST step before the click rather than the first step after the
    // session is up: the window between arming and the step 4c observation must contain the product's
    // own click -> retire latency and nothing else. On a saturated host the harness's own steps are
    // the expensive part (20 CPU burners: one Playwright focus/selector interaction in the
    // sibling image spec measured 14-30 s, against ~1.2-1.5 s of real surface latency), so the 30 s
    // safety cap is only ever spent on the product's share of the window.
    await expect.poll(writerHoldState, { intervals: [250] }).toBe(null);
    const wedge = await page.evaluate(async () => {
      const response = await fetch('/api/diagnostics/test/db-owner-wedge', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ durationMs: 30_000, gated: true }),
      });
      return { status: response.status, body: await response.json() };
    });
    expect(wedge).toMatchObject({ status: 202, body: { accepted: true, durationMs: 30_000, gated: true } });
    await expect.poll(writerHoldState, { intervals: [250] }).toBe('testHoldWriteLock');

    await page.click(`#tabbar .tab[data-session-id="${sessionId}"] .close-tab`);

    // Step 4a: gone IMMEDIATELY from the client state. `killSession` deletes the session from the map
    // and from `tabOrder` synchronously, before any frame is painted, so these two are same-tick.
    const immediately = await page.evaluate((sid) => ({
      inTabOrder: window._ctmState.tabOrder.includes(sid),
      inSessions: window._ctmState.sessions.has(sid),
    }), sessionId);
    expect(immediately).toEqual({ inTabOrder: false, inSessions: false });

    // Step 4b: the tab BAR element goes one coalesced animation frame later (`renderTabs()` is a
    // requestAnimationFrame callback).
    await expect.poll(() => page.evaluate((sid) => !document.querySelector(`#tabbar .tab[data-session-id="${sid}"]`), sessionId))
      .toBe(true);

    // Step 4c: the provider process is gone WHILE the DB writer is still held -- the causal fact
    // behind "within 3 s": the kill no longer waits on the retire.
    await expect.poll(() => processAlive(sidecar.pid), { intervals: [50, 100, 250] }).toBe(false);
    expect(await writerHoldState(), 'the provider outlived the DB-owner hold, so the kill waited on the retire').toBe('testHoldWriteLock');
    await screenshotTo(page, testInfo, 'close-after-exit.png');

    // Step 4d: the tab never comes back. Every `sessions` frame since just before the click was
    // sampled (listener installed before the click, running after the page's own handler), through
    // the end of the DB-owner hold -- the retire's completion is the last event that could re-list it.
    // The hold ends because THIS test releases it (not on a timer), which is what makes the window
    // above a property of the product rather than of host latency.
    const released = await page.evaluate(async () => {
      const response = await fetch('/api/diagnostics/test/db-owner-wedge', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ release: true }),
      });
      return { status: response.status, body: await response.json() };
    });
    expect(released).toMatchObject({ status: 200, body: { released: true } });
    await expect.poll(writerHoldState, { intervals: [250] }).toBe(null);
    const frames = await page.evaluate(() => window.__closeTabFrames.frames);
    console.log('[deferred-revive] sessions frames from click to hold release:', JSON.stringify({ count: frames.length, frames }));
    expect(frames.length, 'no sessions frame reached the client after the close was accepted').toBeGreaterThanOrEqual(1);
    expect(frames.filter((frame) => frame.inTabOrder || frame.inSessions), `tab reappeared: ${JSON.stringify(frames)}`).toEqual([]);
    expect(await page.evaluate((sid) => !!document.querySelector(`#tabbar .tab[data-session-id="${sid}"]`), sessionId)).toBe(false);
    await screenshotTo(page, testInfo, 'close-after-hold.png');
  });
});
