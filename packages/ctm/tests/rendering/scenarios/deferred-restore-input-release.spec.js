'use strict';

// The proving
// spec for the live contract -- "whether terminal bytes are admitted, and whether the
// UI says they are, is decided by exactly one predicate per side ... over the transport
// facts. No field of the resume attempt (terminalInput*, ...) may be read by any admission
// or readiness computation." This drives a REAL deferred restore (the same fixture
// mechanism the retired RED harness used, preserved below) and checks the live contract at
// the exact moment this contract calls out: right after a
// deferred restore's ready file is released.
//
// Retargeted from the standalone RED harness this repo previously kept for the same
// flow (the session runtime reset deleted the release
// dispatcher `_promoteTerminalLiveFrameAck` while the reducer's TERMINAL_LIVE_ACK branch
// survived -- see tests/resume-event-dispatch-coverage.test.js). That harness's old
// "RELEASE" assertion (`terminalInputEnabled === true`) asserted a field the redesign deletes
// entirely -- it is deleted here, not weakened. The replacement is stricter about the live
// contract:
//   (1) the wire resume projection for the target session carries NEITHER
//       terminalInputGateRequired NOR terminalInput -- RED today, both keys present.
//   (2) _terminalInputOwnershipForSession(s, resumeState).rawTerminalInputEnabled === true
//       once the route is live -- GREEN today: raw admission never depended on the
//       lease, only on transport facts, so this doesn't wait on the lease at all.
//   (3) s.term.options.disableStdin === false once (2) holds -- GREEN today, same reason.
//   (4) a typed probe reaches the fixture's real PTY (via CTM_FAKE_RESUME_INPUT_FILE) --
//       GREEN today; input plumbing was never gated by the lease either.
//   (5) exactly one ctm_resume_time_to_input client-diag row with unlockSource:'transport' for
//       the target session in this run's window -- RED today. The metric (amended)
//       re-keys to fire on the raw rawTerminalInputEnabled edge
//       and reuses the metric's EXISTING allowlisted `unlockSource` field
//       (lib/resume-client-metrics.js:62-65 UNLOCK_SOURCES) rather than adding a new field --
//       this change adds the value 'transport' to that allowlist. Today the metric only ever fires on
//       the lease-gated `terminalInputEnabled` edge (public/js/terminal/runtime-15.js
//       _observeResumeInputEdges), which never flips true on this real flow, so the row never
//       exists at all -- and even on the OLD lease unlock path, 'terminal-live-frame-ack' was
//       never in UNLOCK_SOURCES, so it always sanitized down to 'unreported' anyway, one more
//       reason the metric could never observe its own failure.
// (1) and (5) are asserted with expect.soft so a single run reports BOTH RED assertions (and
// the three GREEN ones) instead of aborting at the first failure -- required to observe the
// full red/green pattern in one pass.
//
// Fixture mechanism (unchanged from the RED harness): per-session `env` passed at
// `createSession` time cannot reach the deferred respawn -- `_startDeferredRestoreSessionNow`'s
// launch plan always builds `env: { ...process.env }` (server.js:57259), i.e. the SERVER
// PROCESS's own env, not anything carried on the startup-task row. The only lever that
// survives is the server's own env, set via `restartServer({ env })` (same mechanism
// deferred-session-revive.spec.js uses to normalize CTM_SESSION_HOST_PROCESS/_POOL for this
// harness) -- so CTM_FAKE_RESUME_MODE/_READY_FILE/_INPUT_FILE are set on BOTH `restartServer`
// calls below, and therefore apply to every `claude` fixture spawn for this server's whole
// lifetime (both the dummy-ordinal-avoiding initial spawn and the later deferred respawn).
const { test, expect } = require('@playwright/test');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { claudeProjectDirForCwd } = require('../../../lib/resume-cwd');
const { getServerInfo } = require('../helpers/dev-server');
const {
  openCTM,
  createSession,
  waitForTerminalOutput,
  switchTab,
  restartServer,
  installRenderIsolation,
  getBaseURL,
} = require('../helpers/terminal-helpers');

installRenderIsolation(test);

async function waitForTransportReady(page, timeout = 30000) {
  await page.waitForFunction(() => (
    window._ctmState?.ws?.readyState === WebSocket.OPEN
      && window._ctmState.ws._ctmHelloReceived === true
      && window._ctmState._transportState === 'READY'
  ), { timeout });
}

// Same "durable rows survive, provider does not" normalization deferred-session-revive.spec.js
// uses, plus the fake-Claude fixture's release-gate env. Applied identically on both restarts
// so the fixture behaves the same way across the whole test.
function deferredFixtureEnv(readyFile, inputFile) {
  return {
    CTM_AUTO_RESUME_DEFERRED: '0',
    CTM_SESSION_HOST_PROCESS: '0',
    CTM_SESSION_HOST_POOL: '0',
    CTM_FAKE_RESUME_MODE: 'slow',
    CTM_FAKE_RESUME_READY_FILE: readyFile,
    CTM_FAKE_RESUME_INPUT_FILE: inputFile,
  };
}

function createClaudeTranscript(providerSessionId, cwd) {
  const { dataDir } = getServerInfo();
  const homeDir = path.join(dataDir, 'home');
  const projectDir = claudeProjectDirForCwd(cwd, { homeDir });
  fs.mkdirSync(projectDir, { recursive: true });
  const transcriptPath = path.join(projectDir, `${providerSessionId}.jsonl`);
  fs.writeFileSync(transcriptPath, JSON.stringify({
    type: 'user',
    uuid: crypto.randomUUID(),
    cwd,
    sessionId: providerSessionId,
    message: { role: 'user', content: 'resume lifecycle fixture' },
  }) + '\n');
  return transcriptPath;
}

// Builds the deferred placeholder: dummy session at restore ordinal 0, target `claude --resume`
// session at ordinal 1 (deferred by default), switched away from so it stays deferred across the
// restart below. Returns before the revive -- callers select `targetId` themselves so they can
// install probes/assertions around the exact moment the deferred restore launch transaction
// starts.
async function primeDeferredClaudeResume(page, readyFile, inputFile) {
  const env = deferredFixtureEnv(readyFile, inputFile);
  await restartServer({ env });
  await waitForTransportReady(page);

  // Release immediately: this spawn only needs to exist and paint so its startup-task row is
  // durable; its content is not under test.
  fs.writeFileSync(readyFile, 'ready');
  const dummyId = await createSession(page, 'node', [
    '-e', 'process.stdout.write("dummy ready\\n"); setInterval(()=>{}, 60000)',
  ]);
  await waitForTerminalOutput(page, 'dummy ready', { sessionId: dummyId });

  const providerSessionId = crypto.randomUUID();
  const cwd = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-resume-deferred-')));
  createClaudeTranscript(providerSessionId, cwd);
  const targetId = await createSession(page, 'claude', ['--resume', providerSessionId], {
    cols: 120, rows: 30, cwd,
  });
  await waitForTerminalOutput(page, 'Resumed test session', { sessionId: targetId });

  // Reset the gate for the actual test: the deferred respawn (after the restart below) must
  // block on an explicit release, not inherit the already-written ready file.
  fs.rmSync(readyFile, { force: true });
  fs.writeFileSync(inputFile, '');

  await switchTab(page, dummyId);
  expect(await page.evaluate(() => window._ctmState.activeTab)).toBe(dummyId);

  await restartServer({ abrupt: true, env });
  await waitForTransportReady(page);

  await page.waitForFunction((sessionId) => {
    const s = window._ctmState?.sessions?.get(sessionId);
    return !!(s && (s._restoreDeferred === true || s.meta?.restoreDeferred === true));
  }, targetId);

  return { targetId, cwd };
}

test.describe('deferred-restore terminal input release (live contract)', () => {
  test.beforeEach(async ({ page }) => { await openCTM(page); });

  test('a real deferred restore admits raw bytes from transport facts alone, with no lease key on the wire', async ({ page }) => {
    test.setTimeout(120_000);
    const readyFile = path.join(os.tmpdir(), `ctm-deferred-release-ready-${crypto.randomUUID()}`);
    const inputFile = path.join(os.tmpdir(), `ctm-deferred-release-input-${crypto.randomUUID()}`);
    const { targetId, cwd } = await primeDeferredClaudeResume(page, readyFile, inputFile);
    try {
      // Select the deferred session -- the real UI path, same as a user click. This drives the
      // server's real _startDeferredRestoreSessionNow launch transaction (server.js:57105).
      // windowStartedAt is captured just BEFORE this click (not at test start; the ring ts is the
      // server's receipt time and the beacon can land within ms of the click, before switchTab returns): the fixture's own
      // setup spawns and briefly activates this same session BEFORE it goes deferred (so its
      // durable startup-task row exists), and that non-deferred spawn can legitimately fire
      // its own ctm_resume_time_to_input row -- unrelated to the deferred-restore release this
      // test is about. Only rows from THIS click's activation are "within the window" for (5).
      const windowStartedAt = Date.now();
      // Activate WITHOUT switchTab: switchTab waits for a SETTLED resume state, and this
      // fixture withholds its first frame until the ready file is written below, so the revive
      // cannot settle before then. Measured: for the first ~50 ms after activation the derived
      // state is still the pre-restart 'live', then the revive's projection arrives and it is
      // slow -> spawning -> preview until the release. switchTab passed only when its first
      // poll won that race; on a loaded host it lost, and the wait for the settle deadlocked
      // against the release that follows it (120 s timeout, proof run 4). The chip assertion
      // below is this step's real readiness signal.
      await page.evaluate((sid) => { activateTab(sid); }, targetId);
      await page.waitForFunction((sid) => window._ctmState?.activeTab === sid, targetId);

      const chip = page.locator(`#term-${targetId} .resume-chip`);
      await expect(chip).toBeVisible();

      // Keys typed before the route is live are refused by the client (index.html:10974),
      // so the pre-release bytes are typed only once raw admission is true. The fixture still
      // withholds the provider frame, so these bytes sit in the PTY ahead of the post-release bytes.
      await expect.poll(() => page.evaluate((sid) => {
        const session = window._ctmState.sessions.get(sid);
        const resumeState = typeof _resumeStateForSession === 'function' ? _resumeStateForSession(session) : null;
        return _terminalInputOwnershipForSession(session, resumeState)?.rawTerminalInputEnabled;
      }, targetId), {
        message: 'raw input is admitted from transport facts (route live) before the provider frame is released',
      }).toBe(true);
      await expect(chip).toBeVisible();

      await page.locator(`#term-${targetId} .xterm-helper-textarea`).focus();
      await page.keyboard.type('refused-pre-release');
      // No settle sleep. The "no bytes reached the fixture yet" check is structural, not
      // timed: the fixture installs its stdin->file appender only inside its release (the
      // `paintReadyFrame()` path, tests/fixtures/resume-agents/claude:821, reached only after
      // the ready file is written at the release below), so at this point the
      // competing event (bytes flushed to `inputFile`) cannot happen on its own -- a one-sided
      // race. The later poll at the end of this test proves the same bytes DO arrive.
      expect(fs.existsSync(inputFile) ? fs.readFileSync(inputFile, 'utf8') : '').toBe('');

      // Release the fixture's provider frame -- the live edge this whole test is about.
      fs.writeFileSync(readyFile, 'ready');
      await expect(chip).toBeHidden();

      // (2) GREEN today: raw admission is transport-only and never depended on the lease.
      await expect.poll(() => page.evaluate((sid) => {
        const session = window._ctmState.sessions.get(sid);
        const resumeState = typeof _resumeStateForSession === 'function' ? _resumeStateForSession(session) : null;
        return _terminalInputOwnershipForSession(session, resumeState)?.rawTerminalInputEnabled;
      }, targetId)).toBe(true);

      // (3) GREEN today: same reason as (2) -- disableStdin follows the same live route facts.
      const disableStdin = await page.evaluate((sid) => {
        const session = window._ctmState.sessions.get(sid);
        return session?.term?.options?.disableStdin;
      }, targetId);
      expect(disableStdin, 'disableStdin must clear once the route is live, independent of the lease').toBe(false);

      // (4) GREEN today: typed bytes reach the fixture's real PTY once raw admission is live.
      await page.keyboard.type('fresh accepted input');
      await expect.poll(
        () => (fs.existsSync(inputFile) ? fs.readFileSync(inputFile, 'utf8') : ''),
      ).toContain('fresh accepted input');
      // Terminal input outcomes are written | refused | dedup only -- there is no 'held' or
      // lease refusal any more, so a keystroke typed while the PTY is alive is WRITTEN. The fixture
      // does not read stdin until the release, so the pre-release bytes reach it in order, ahead of
      // the post-release bytes (nothing is dropped, nothing is reordered).
      expect(fs.readFileSync(inputFile, 'utf8')).toBe('refused-pre-releasefresh accepted input');

      // (1) RED today: the wire projection must carry neither terminalInputGateRequired
      // nor terminalInput. Both keys are still present today (the retired lease authority).
      // expect.soft so this failure does not swallow assertion (5) below in the same run.
      const wireKeys = await page.evaluate((sid) => {
        const session = window._ctmState.sessions.get(sid);
        const resumeState = typeof _resumeStateForSession === 'function' ? _resumeStateForSession(session) : null;
        return {
          hasTerminalInputGateRequired: !!resumeState
            && Object.prototype.hasOwnProperty.call(resumeState, 'terminalInputGateRequired'),
          hasTerminalInput: !!resumeState
            && Object.prototype.hasOwnProperty.call(resumeState, 'terminalInput'),
        };
      }, targetId);
      expect.soft(
        wireKeys.hasTerminalInputGateRequired,
        `the client resume projection must not carry terminalInputGateRequired -- ${JSON.stringify(wireKeys)}`,
      ).toBe(false);
      expect.soft(
        wireKeys.hasTerminalInput,
        `the client resume projection must not carry terminalInput -- ${JSON.stringify(wireKeys)}`,
      ).toBe(false);

      // (5) RED today: exactly one
      // ctm_resume_time_to_input row with unlockSource:'transport' for this session in this
      // run's window -- the metric reuses its EXISTING allowlisted `unlockSource` field
      // (lib/resume-client-metrics.js UNLOCK_SOURCES) rather than a new `source` field
      // this change adds the 'transport' value to that allowlist. Today the metric only fires on the
      // lease-gated terminalInputEnabled edge (runtime-15.js _observeResumeInputEdges), which
      // never flips true on this real flow -- so this row never exists at all (and even the
      // old lease unlock's 'terminal-live-frame-ack' was never allowlisted either, so it always
      // sanitized down to 'unreported' anyway). expect.soft: report this alongside (1) rather
      // than aborting before it runs.
      // The durable session_diagnostics row is written by _diagBatcher through a
      // best-effort db-worker op that is skipped while the db-owner worker is degraded under load,
      // so a DB poll can read 0 for a beacon the server accepted. The live ring served by
      // /api/sessions/:id/diagnostics is the product's own authority, and is what we read.
      const readTransportRows = async () => {
        // page.request carries the page context's auth; a bare fetch would be refused.
        const res = await page.request.get(`${getBaseURL()}/api/sessions/${encodeURIComponent(targetId)}/diagnostics`);
        const body = res.ok() ? await res.json() : { diagnostics: [] };
        const rows = (body.diagnostics || []).filter((e) => e.event === 'resume-client-metric'
          && e.metric === 'ctm_resume_time_to_input' && e.ts >= windowStartedAt);
        return { rows, transport: rows.filter((e) => e.unlockSource === 'transport') };
      };
      await expect.poll(async () => (await readTransportRows()).transport.length, {
        intervals: [250, 500, 1000],
        message: 'waiting for one ctm_resume_time_to_input row with unlockSource:\'transport\'',
      }).toBeGreaterThanOrEqual(1);
      // No settle sleep before the "exactly one" check. A duplicate beacon for the same
      // activation cannot arrive: the client fires ctm_resume_time_to_input only on the
      // `rawTerminalInputEnabled` edge and guards it per activation with
      // `s._resumeInputMetricT0 !== t0` (public/js/terminal/runtime-15.js:43), so at most one
      // report exists per resume (runtime-13.js:87 documents the same guard). The one-sided
      // race is structural, not timed.
      const { rows: metricRows, transport: transportRows } = await readTransportRows();
      expect.soft(
        transportRows.length,
        `expected exactly one ctm_resume_time_to_input row with unlockSource:'transport' for ` +
        `${targetId}, got ${transportRows.length} (all rows for this metric: ${JSON.stringify(metricRows)})`,
      ).toBe(1);
    } finally {
      fs.rmSync(readyFile, { force: true });
      fs.rmSync(inputFile, { force: true });
      fs.rmSync(cwd, { recursive: true, force: true });
    }
  });
});
