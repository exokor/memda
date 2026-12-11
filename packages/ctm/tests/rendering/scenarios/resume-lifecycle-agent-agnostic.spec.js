'use strict';

const { test, expect } = require('@playwright/test');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { claudeProjectDirForCwd } = require('../../../lib/resume-cwd');
const Database = require('better-sqlite3');
const { getServerInfo, restartServer } = require('../helpers/dev-server');
const {
  openCTM,
  createSession,
  getBaseURL,
  getTerminalText,
  waitForTerminalOutput,
  installRenderIsolation,
} = require('../helpers/terminal-helpers');
const { installSessionListObserver } = require('../helpers/session-list-frames');

installRenderIsolation(test);

// dev-server.js:220-224 pins CTM_RESUME_FIRSTBYTE_MS to 600000ms for the whole shared render
// server so sibling tests that hold a resume unready for their whole body are never killed by
// the production 25s default under CI host slowness. `restartServer({ env })` (used the same
// way by scenarios/deferred-session-revive.spec.js) merges over that base env for exactly one
// test's server lifetime, which lets the "silent provider watchdog" test below observe the
// real watchdog firing path in bounded wall-clock time instead of waiting out the 600s-1,200,000ms
// deadline the shared default requires.
async function waitForTransportReady(page, timeout = 30000) {
  await page.waitForFunction(() => (
    window._ctmState?.ws?.readyState === WebSocket.OPEN
      && window._ctmState.ws._ctmHelloReceived === true
      && window._ctmState._transportState === 'READY'
  ), { timeout });
}

function createClaudeTranscript(providerSessionId, cwd, bytes = 0) {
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
  if (bytes > 0) fs.truncateSync(transcriptPath, bytes);
  return transcriptPath;
}

async function createClaudeResume(page, options = {}) {
  const providerSessionId = crypto.randomUUID();
  const cwd = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-resume-e2e-')));
  const transcriptPath = createClaudeTranscript(providerSessionId, cwd, options.transcriptBytes);
  const sessionId = await createSession(page, 'claude', ['--resume', providerSessionId], {
    cols: 120,
    rows: 30,
    cwd,
    env: options.env || {},
  });
  return { sessionId, providerSessionId, transcriptPath, cwd };
}

// Write the PNG into the test's own output dir first, then attach by path, so the
// file survives on disk under test-results/ for the report instead of living only in reporter memory.
async function screenshotTo(page, testInfo, name) {
  const file = testInfo.outputPath(name);
  await page.screenshot({ path: file });
  await testInfo.attach(name, { path: file, contentType: 'image/png' });
  return file;
}

// A missing fixture input file or an invisible `.resume-option-strip` cannot say whether the fake
// Claude fixture ever ran, or ran with different flags. The fixture writes a `<inputFile>.env`
// sidecar ({pid, mode, argvFlags}); read it (bounded) and say so explicitly when it is absent.
// Diagnostics only -- no wait, timeout or control flow is changed.
const bounded = (value, limit = 2000) => {
  const text = String(value);
  return text.length > limit ? `${text.slice(0, limit)}... [truncated ${text.length - limit} chars]` : text;
};

function fixtureInputState(inputFile) {
  try {
    if (!fs.existsSync(inputFile)) return '<missing: fixture never wrote it>';
    return bounded(fs.readFileSync(inputFile, 'utf8'));
  } catch (error) {
    return `<unreadable: ${error && error.code ? error.code : String(error)}>`;
  }
}

function fixtureEnvSidecar(inputFile) {
  const sidecar = `${inputFile}.env`;
  try {
    if (!fs.existsSync(sidecar)) return 'no .env sidecar: fixture never ran';
    return bounded(fs.readFileSync(sidecar, 'utf8'));
  } catch (error) {
    return `no .env sidecar: fixture never ran (sidecar read failed: ${error && error.code ? error.code : String(error)})`;
  }
}

function resumeFixtureDiagnostics(inputFile) {
  return `inputFile=${bounded(inputFile)} content=${fixtureInputState(inputFile)} sidecar=${fixtureEnvSidecar(inputFile)}`;
}

async function resumeGeneration(page, sessionId) {
  return page.evaluate((sid) => {
    const session = window._ctmState.sessions.get(sid);
    return session?.resume?.generation || session?.meta?.resume?.generation || 0;
  }, sessionId);
}

async function captureResumeReviewScreenshot(page, testInfo, name) {
  const reviewDir = String(process.env.CTM_RESUME_REVIEW_SCREENSHOTS_DIR || '');
  if (reviewDir) fs.mkdirSync(reviewDir, { recursive: true });
  await page.screenshot({
    path: reviewDir ? path.join(reviewDir, name) : testInfo.outputPath(name),
  });
}

// ── The store-rebuild variant ──────────
// "Resume from stored history" can launch a replacement agent under the SAME CTM id while a
// durable cover-over-content row carries only gates=[], so the cover must be cleared explicitly.
// The same-socket route above clears the cover; this variant drives sessions re-projection during
// the replacement and reads the cover-truth instrumentation (`_coverTruthSnapshot`,
// `s._lastOverlayDismiss`) so the result can name H-A (storeLifecycle null/'active' with an overlay
// still in the DOM), H-B ('resume-blocked') or H-C (no dismissal ran). No dismissal timer and no
// view-key reset, and the variant is NEVER adjusted to pass or to fail: a reproduction is reported,
// not hidden.
//
// The store-rebuild variant of this path was DELETED: on this
// build it always stops without a store button -- `Retry now` on an exit-loop card replays the
// deferred restore, the fixture exits again, the server re-marks the SAME `resume_exit_loop` block,
// no store action is offered for a non-missing code, and the ladder answers rung=`fresh` with an
// empty store for a harness session -- so the store route is unreachable from an exit-loop card. The
// finding is recorded in prose, not in a permanently skipped test.

// One read of everything an investigation needs: the mounted cover, the client's restore flags,
// the cover-truth snapshot (store lifecycle, container count, last dismissal) and the container count.
async function readCoverTruth(page, sessionId) {
  return page.evaluate((sid) => {
    const s = window._ctmState?.sessions?.get(sid);
    const overlays = Array.from(s?.container?.querySelectorAll('.snapshot-loading-overlay') || []);
    let coverTruth = null;
    try {
      coverTruth = typeof _coverTruthSnapshot === 'function' ? _coverTruthSnapshot(s) : '<_coverTruthSnapshot missing>';
    } catch (error) {
      coverTruth = '<_coverTruthSnapshot threw: ' + String((error && error.message) || error) + '>';
    }
    return {
      visible: overlays.some((node) => {
        const bounds = node.getBoundingClientRect();
        const style = getComputedStyle(node);
        return style.display !== 'none'
          && style.visibility !== 'hidden'
          && bounds.width > 0
          && bounds.height > 0;
      }),
      count: overlays.length,
      dismissBlocked: !!_resumeStateForSession(s)?.dismissBlocked,
      text: overlays.map((node) => node.textContent || '').join('\n'),
      coverTruth,
      lastDismiss: s?._lastOverlayDismiss || null,
      termContainers: (() => {
        try { return document.querySelectorAll(`.term-container[data-session-id="${CSS.escape(String(sid))}"]`).length; } catch { return -1; }
      })(),
      restoreFlags: {
        resumeLoading: s?.resumeLoading === true,
        _restoreDeferred: s?._restoreDeferred === true,
        _restoreResuming: s?._restoreResuming === true,
        _restoreStarting: s?._restoreStarting === true,
      },
      activeTab: String(window._ctmState?.activeTab || ''),
    };
  }, sessionId);
}

// The pass-through probe on the SAME socket object the production send() uses (public/index.html:5476):
// every outbound view/create/geometry frame and inbound created/geometry/resume frame in order, plus
// the last server `sessions` frames, which this variant re-delivers to the client's real handler.
async function installReplacementProbe(page, sessionId) {
  await page.evaluate((sid) => {
    const ws = window._ctmState.ws;
    window.__replacementWire = { at: Date.now(), sessionId: sid, sends: [], receives: [], sessionsFrames: [] };
    if (!ws.__ctmReplacementProbeInstalled) {
      ws.__ctmReplacementProbeInstalled = true;
      const originalSend = ws.send.bind(ws);
      ws.send = (data) => {
        try {
          const message = JSON.parse(typeof data === 'string' ? data : '');
          if (message && ['view', 'create', 'terminal-geometry-claim-v2'].includes(message.type)) {
            window.__replacementWire.sends.push({
              at: Date.now(),
              type: message.type,
              id: message.id || '',
              ids: Array.isArray(message.ids) ? message.ids : null,
              activeId: message.activeId || '',
              reason: message.reason || '',
              intent: message.intent || '',
            });
          }
        } catch { /* expected: non-JSON frames are not part of this probe */ }
        return originalSend(data);
      };
      ws.addEventListener('message', (event) => {
        try {
          const message = JSON.parse(event.data);
          if (message && ['created', 'view', 'terminal-geometry-claim-ack-v2', 'resume-state', 'resume-input-ready'].includes(message.type)) {
            window.__replacementWire.receives.push({
              at: Date.now(),
              type: message.type,
              id: message.id || '',
              reason: message.reason || '',
              disposition: message.disposition || '',
              phase: message.resume?.phase || '',
              generation: Number(message.resume?.generation || 0),
            });
          }
        } catch { /* expected: non-JSON frames are not part of this probe */ }
      });
      // The whole frame, so the variant can hand the client's
      // real onSessionsList a message shaped exactly like the server's own (bounded to the last few).
      // After the page's first full list the row travels inside a `sessions-delta`, so the frames are
      // read through the client's own delta reconstruction — which is also what keeps the "truthful"
      // replay frame the server's CURRENT row instead of the stale first list.
      window.__ctmSessionListObserver.onFrame((message) => {
        const wire = window.__replacementWire;
        if (!wire || !Array.isArray(wire.sessionsFrames)) return;
        wire.sessionsFrames.push({ at: Date.now(), msg: message });
        if (wire.sessionsFrames.length > 4) wire.sessionsFrames.shift();
      });
    }
  }, sessionId);
}

// The server's own readiness record for the replacement generation, bounded: the same wait the
// same-socket test uses, extracted so both variants read the identical fact.
async function waitForServerResumeReady(page, sessionId, sinceMs, timeout = 60000) {
  let serverReadyAt = 0;
  await expect.poll(async () => {
    const response = await page.request.get(`${getBaseURL()}/api/sessions/${encodeURIComponent(sessionId)}/diagnostics`);
    const body = response.ok() ? await response.json() : {};
    const entries = [...(Array.isArray(body?.diagnostics) ? body.diagnostics : []),
      ...(Array.isArray(body?.durableDiagnostics) ? body.durableDiagnostics : [])];
    const ready = entries.filter((entry) => entry.event === 'resume-ready' && Number(entry.ts || 0) >= sinceMs);
    if (ready.length) serverReadyAt = Math.min(...ready.map((entry) => Number(entry.ts || 0)));
    return ready.length;
  }, { timeout, message: 'the replacement launch never reached resume-ready on the server' }).toBeGreaterThan(0);
  return serverReadyAt;
}

// The diagnostics entries that attribute a replacement to a route.
async function readReplacementDiagnostics(page, sessionId) {
  const response = await page.request.get(`${getBaseURL()}/api/sessions/${encodeURIComponent(sessionId)}/diagnostics`);
  const body = response.ok() ? await response.json() : { status: response.status(), text: await response.text() };
  const entries = [...(Array.isArray(body?.diagnostics) ? body.diagnostics : []),
    ...(Array.isArray(body?.durableDiagnostics) ? body.durableDiagnostics : [])];
  return entries.filter((entry) => /geometry|park|view|readiness|resume-blocked|restore/i
    .test(`${entry.event || ''} ${entry.reason || ''} ${entry.code || ''} ${entry.parkedReason || ''}`));
}

// The three candidate holders, read off the cover-truth snapshot:
// H-B storeLifecycle 'resume-blocked'; H-A storeLifecycle null/'active' with an overlay still in the
// DOM; H-C no dismissal recorded at all. Anything else is reported as a new/unclassified mechanism
// instead of being forced into one of the three.
function coverHypothesis(coverState, lastDismiss) {
  const truth = coverState?.coverTruth;
  const lifecycle = truth && typeof truth === 'object' ? truth.storeLifecycle : null;
  const overlaysInDom = truth && typeof truth === 'object' ? Number(truth.overlaysInDom || 0) : 0;
  if (lifecycle === 'resume-blocked') return 'H-B';
  if (overlaysInDom >= 1 && (lifecycle === null || lifecycle === 'active')) return 'H-A';
  if (!lastDismiss) return 'H-C';
  return 'new-or-unclassified';
}


// ─── The codex resume-directory contract ──
// The codex RESUME-DIRECTORY contract, exercised end to end through the real render server, a real
// PTY and the isolated fake `codex` fixture (tests/fixtures/resume-agents/claude is published under
// BOTH `claude` and `codex`; no real CLI, no login, no live provider history):
//   (1) CTM must launch `codex resume <thread>` with an explicit working directory. The fixture
//       becomes a ready composer ONLY when -C/--cd is present, so reaching "ready" IS that assertion.
//   (2) Even so, a codex that still paints its modern chooser must finish without a user action:
//       CTM's guarded transient auto-answer commits "Use session directory". Synthetic argv and every
//       keystroke the fixture received are recorded to files; the assertions read those records, so
//       nothing here depends on elapsed time.
//
// The codex resume launch plan resolves the thread through the state DB before the provider starts
// (lib/launch-plan-worker.js:523-530 -> launch_rollout_index_pending / unknown_thread), so the row and
// the rollout it names must be pre-seeded exactly as a real codex writes them. Recipe cloned from
// scenarios/model-selector-focus.spec.js:2002-2022; render isolation pins CODEX_HOME=<dataDir>/home/.codex.
function seedCodexRolloutForCwd(thread, cwd) {
  const { dataDir } = getServerInfo();
  const codexHome = path.join(dataDir, 'home', '.codex');
  const stamp = new Date().toISOString();
  const sessionsDir = path.join(codexHome, 'sessions', stamp.slice(0, 10));
  fs.mkdirSync(sessionsDir, { recursive: true });
  const rollout = path.join(sessionsDir, `rollout-${stamp.slice(0, 19).replace(/:/g, '-')}-${thread}.jsonl`);
  fs.writeFileSync(rollout, `${JSON.stringify({
    type: 'session_meta', timestamp: stamp, payload: { id: thread, cwd },
  })}\n`);
  const db = new Database(path.join(codexHome, 'state_5.sqlite'));
  try {
    db.exec('CREATE TABLE IF NOT EXISTS threads (id TEXT PRIMARY KEY, model TEXT, model_provider TEXT, '
      + 'reasoning_effort TEXT, updated_at_ms INTEGER, name TEXT, title TEXT, rollout_path TEXT)');
    db.prepare('INSERT OR REPLACE INTO threads (id, model, model_provider, reasoning_effort, updated_at_ms, name, title, rollout_path) '
      + 'VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
      .run(String(thread).toLowerCase(), null, 'openai', null, Date.now(), null, null, rollout);
  } finally {
    db.close();
  }
  return rollout;
}

async function createCodexResumeDirectorySession(page, { mode, thread, cwd, argvFile, inputFile }) {
  return createSession(page, 'codex', ['resume', thread], {
    cols: 120,
    rows: 30,
    cwd,
    env: {
      CTM_FAKE_CODEX_RESUME_DIR_MODE: mode,
      CTM_FAKE_CODEX_RESUME_DIR_ARGV_FILE: argvFile,
      CTM_FAKE_CODEX_RESUME_DIR_INPUT_FILE: inputFile,
    },
  });
}

function readCodexResumeDirectoryRecords(inputFile) {
  return fs.readFileSync(inputFile, 'utf8').trim().split('\n').filter(Boolean).map((line) => JSON.parse(line));
}

test.describe('agent-agnostic resume lifecycle', () => {
  // The page-side observer must exist before the page opens its socket, so
  // its cursor is seeded by the same first full list the page's own cursor starts from.
  test.beforeEach(async ({ page }) => { await installSessionListObserver(page); await openCTM(page); });

  test('100 MB raw-frame resume admits input without a size-derived wait', async ({ page }) => {
    // Contract: readiness does not scale with transcript size. The server reads only bounded
    // prefixes of the file (lib/resume-preflight.js, lib/resume-lineage.js) and
    // inputReadinessDecision takes no size input; size only feeds the loading ETA copy.
    // The fake must paint its interactive frame on its own (slow mode, like a real provider):
    // a probe-mode variant paints it only in a SIGWINCH handler, and the client's
    // pane-fit resize can reach the PTY before the fake installs that handler, leaving the
    // session stuck in `loading` until the probe evidence times out.
    test.setTimeout(120_000);
    const { sessionId, cwd } = await createClaudeResume(page, {
      transcriptBytes: 100 * 1024 * 1024,
      env: { CTM_FAKE_RESUME_MODE: 'slow', CTM_FAKE_RESUME_READY_AFTER_MS: '50' },
    });

    // A hung 100 MB resume leaves the session `loading` with no `[resume]` outcome in the server
    // log; the diagnostics ring is the only evidence that survives the reaped fixture dir, so it is
    // attached on failure.
    // `timeout: 0`: no matcher deadline; the 120 s test timeout above is the one hang guard.
    try {
      await expect.poll(() => page.evaluate((sid) => {
        const session = window._ctmState.sessions.get(sid);
        const resume = session?.resume || session?.meta?.resume || {};
        return {
          phase: resume.phase,
          probes: resume.probes,
          probeWinMs: resume.probeWinMs,
          evidenceSrc: resume.evidenceSrc,
          inputEnabled: !!_resumeStateForSession(session)?.inputEnabled,
        };
      }, sessionId), { timeout: 0 }).toMatchObject({
        phase: 'ready',
        probes: 0,
        evidenceSrc: 'optimistic',
        inputEnabled: true,
      });
    } catch (error) {
      try {
        const res = await page.request.get(`${getBaseURL()}/api/sessions/${encodeURIComponent(sessionId)}/diagnostics`);
        const body = res.ok() ? await res.json() : { status: res.status(), text: await res.text() };
        const client = await page.evaluate((sid) => {
          const s = window._ctmState.sessions.get(sid);
          return { resume: s?.resume || null, metaResume: s?.meta?.resume || null, rs: _resumeStateForSession(s) || null, resumeLoading: !!s?._resumeLoading };
        }, sessionId);
        await test.info().attach('resume-diagnostics.json', {
          body: JSON.stringify({ sessionId, client, server: body }, null, 2),
          contentType: 'application/json',
        });
        const entries = [...(Array.isArray(body?.diagnostics) ? body.diagnostics : []), ...(Array.isArray(body?.durableDiagnostics) ? body.durableDiagnostics : [])]
          .filter((e) => /resume|launch/.test(String(e?.event || '')))
          .map((e) => {
            let detail = '';
            if (e.event === 'resume-transition') detail = `:${e.from}->${e.to}`;
            else if (e.source || e.reason) detail = `:${e.source}/${e.reason}`;
            return `${e.event}@${e.ts}${detail}`;
          });
        console.log('[rla] resume events: ' + entries.join(' | '));
      } catch (e) {
        console.log('[rla] attach failed: ' + e.message);
      }
      throw error;
    }
    fs.rmSync(cwd, { recursive: true, force: true });
  });

  test('cursor-addressed resume choice keeps the terminal interactive and hands off safely', async ({ page }, testInfo) => {
    test.setTimeout(180_000);
    const inputFile = path.join(os.tmpdir(), `ctm-resume-choice-input-${crypto.randomUUID()}`);
    const { sessionId } = await createClaudeResume(page, {
      env: {
        CTM_FAKE_RESUME_MODE: 'choice',
        CTM_FAKE_RESUME_CHOICE_DELAY_MS: '500',
        CTM_FAKE_RESUME_CHOICE_FRAME: '1',
        CTM_FAKE_RESUME_INPUT_FILE: inputFile,
      },
    });

    const overlay = page.locator(`#term-${sessionId} .snapshot-loading-overlay`);
    await expect.poll(() => getTerminalText(page, sessionId))
      .toContain('Resume from summary (recommended)');
    await expect(overlay).toBeHidden();
    await page.locator(`#term-${sessionId} .xterm-helper-textarea`).focus();
    await page.keyboard.type('keep this draft');
    await expect.poll(() => fs.readFileSync(inputFile, 'utf8'))
      .toContain('keep this draft');
    await expect(page.locator(`#term-${sessionId} .resume-readiness-banner`)).toHaveCount(0);

    const strip = page.locator(`#term-${sessionId} .resume-option-strip`);
    await expect(strip).toBeVisible();
    await expect(strip).toHaveAttribute('role', 'toolbar');
    await expect(strip.locator('.resume-option-chip')).toHaveCount(3);
    await expect(overlay).toBeHidden();
    await captureResumeReviewScreenshot(page, testInfo, 'resume-structured-wide.png');

    await strip.getByRole('button', { name: 'Resume from summary (recommended)' }).click();

    await expect(page.locator(`#term-${sessionId} .snapshot-loading-overlay`)).toBeHidden();
    await expect.poll(() => getTerminalText(page, sessionId))
      .toContain('Resumed test session');
    await expect.poll(() => fs.readFileSync(inputFile, 'utf8'))
      .toMatch(/keep this draft\r$/);
    await expect.poll(
      () => page.evaluate((sid) => window._ctmState.sessions.get(sid)?.resume?.phase, sessionId),
    ).toBe('ready');
    fs.rmSync(inputFile, { force: true });
    fs.rmSync(`${inputFile}.env`, { force: true });
  });

  test('unstructured prompt keeps the terminal visible and directly interactive', async ({ page }, testInfo) => {
    test.setTimeout(180_000);
    await page.setViewportSize({ width: 720, height: 700 });
    const inputFile = path.join(os.tmpdir(), `ctm-resume-unstructured-input-${crypto.randomUUID()}`);
    const { sessionId } = await createClaudeResume(page, {
      env: {
        CTM_FAKE_RESUME_MODE: 'unstructured',
        CTM_FAKE_RESUME_INPUT_FILE: inputFile,
      },
    });

    const overlay = page.locator(`#term-${sessionId} .snapshot-loading-overlay`);
    await expect.poll(() => getTerminalText(page, sessionId))
      .toContain('Enter to confirm');
    await expect(overlay).toBeHidden();
    await expect(page.locator(`#term-${sessionId} .resume-option-strip`)).toHaveCount(0);
    await page.locator(`#term-${sessionId} .xterm-helper-textarea`).focus();
    await expect(page.locator(`#term-${sessionId} .xterm-helper-textarea`)).toBeFocused();

    await page.keyboard.type('terminal answer');
    await expect.poll(() => fs.readFileSync(inputFile, 'utf8'))
      .toContain('terminal answer');
    await captureResumeReviewScreenshot(page, testInfo, 'resume-unstructured-narrow.png');

    await page.keyboard.press('ArrowDown');
    await expect.poll(() => fs.readFileSync(inputFile, 'utf8')).toContain('\x1b[B');
    await page.keyboard.press('Enter');

    await expect(overlay).toBeHidden();
    fs.rmSync(inputFile, { force: true });
    fs.rmSync(`${inputFile}.env`, { force: true });
  });

  test('an identical choice republishes after a failed process generation', async ({ page }) => {
    test.setTimeout(180_000);
    const inputFile = path.join(os.tmpdir(), `ctm-resume-escape-input-${crypto.randomUUID()}`);
    const { sessionId } = await createClaudeResume(page, {
      env: {
        CTM_FAKE_RESUME_MODE: 'choice',
        CTM_FAKE_RESUME_CHOICE_FRAME: '1',
        CTM_FAKE_RESUME_INPUT_FILE: inputFile,
      },
    });
    const strip = page.locator(`#term-${sessionId} .resume-option-strip`);
    await expect(
      strip,
      `resume option strip never became visible: ${resumeFixtureDiagnostics(inputFile)}`,
    ).toBeVisible();
    const firstGeneration = await resumeGeneration(page, sessionId);
    expect(firstGeneration).toBeGreaterThan(0);

    const attachedPage = await page.context().newPage();
    try {
      await openCTM(attachedPage);
      await expect.poll(() => resumeGeneration(attachedPage, sessionId))
        .toBe(firstGeneration);
      await attachedPage.evaluate((sid) => activateTab(sid), sessionId);
      await expect(attachedPage.locator(`#term-${sessionId} .resume-option-strip`))
        .toBeVisible();
    } finally {
      await attachedPage.close();
    }

    await page.reload();
    await expect(strip).toBeVisible();
    await expect.poll(() => resumeGeneration(page, sessionId)).toBe(firstGeneration);
    await page.evaluate((sid) => {
      window.__resumeLifecycleFrames = [];
      window._ctmState.ws.addEventListener('message', (event) => {
        try {
          const message = JSON.parse(event.data);
          if (message.type === 'resume-state' && message.id === sid) {
            window.__resumeLifecycleFrames.push({
              generation: Number(message.resume?.generation || 0),
              revision: Number(message.resume?.revision || 0),
              phase: String(message.resume?.phase || ''),
            });
          }
        } catch {}
      });
    }, sessionId);

    await page.locator(`#term-${sessionId} .xterm-helper-textarea`).focus();
    await page.keyboard.press('Escape');
    // A keystroke to a live PTY is never subject to a screen-heuristic veto -- Escape goes raw
    // to the PTY (no _resumePromptLastResult), where the fixture's choice prompt exits 42 on \x1b.
    await expect.poll(() => fs.readFileSync(inputFile, 'utf8')).toContain('\x1b');
    await expect.poll(() => resumeGeneration(page, sessionId)).toBeGreaterThan(firstGeneration);
    await expect.poll(() => page.evaluate((sid) => ({
      frames: window.__resumeLifecycleFrames || [],
      applied: window._ctmState.sessions.get(sid)?.resume || null,
    }), sessionId)).toMatchObject({
      applied: { phase: 'awaiting_user' },
    });
    await expect(strip).toBeVisible();
    await expect(strip.locator('.resume-option-chip')).toHaveCount(3);
    await strip.getByRole('button', { name: 'Resume from summary (recommended)' }).click();
    await expect(page.locator(`#term-${sessionId} .snapshot-loading-overlay`)).toBeHidden();
    fs.rmSync(inputFile, { force: true });
    fs.rmSync(`${inputFile}.env`, { force: true });
  });

  test('slow Claude resume refuses pre-handoff input and accepts new input after its live frame', async ({ page }) => {
    test.setTimeout(180_000);
    const readyFile = path.join(os.tmpdir(), `ctm-resume-ready-${crypto.randomUUID()}`);
    const inputFile = path.join(os.tmpdir(), `ctm-resume-input-${crypto.randomUUID()}`);
    const { sessionId } = await createClaudeResume(page, {
      env: {
        CTM_FAKE_RESUME_MODE: 'slow',
        // The test, not wall-clock timing, releases the first provider frame after it has
        // verified the loading/input-refused state.
        CTM_FAKE_RESUME_READY_FILE: readyFile,
        CTM_FAKE_RESUME_INPUT_FILE: inputFile,
      },
    });

    const overlay = page.locator(`#term-${sessionId} .snapshot-loading-overlay`);
    const chip = page.locator(`#term-${sessionId} .resume-chip`);
    await expect(chip).toBeVisible();
    // "waiting for the agent's composer" is dead copy -- 0 hits anywhere under public/
    // (grep -rn "waiting for the agent" public/). `chipTextFor`'s waitingForComposer branch
    // (public/js/resume-state.js:143-157) says "Resuming - input paused", the atomic-handoff copy
    // this test's title refers to. Repoint to the live
    // string.
    await expect(chip).toContainText(/Resuming - input paused/i);
    const readCoverState = () => page.evaluate((sid) => {
      const session = window._ctmState.sessions.get(sid);
      const overlays = Array.from(
        session?.container?.querySelectorAll('.snapshot-loading-overlay') || [],
      );
      return {
        count: overlays.length,
        visible: overlays.some((node) => {
          const bounds = node.getBoundingClientRect();
          const style = getComputedStyle(node);
          return style.display !== 'none'
            && style.visibility !== 'hidden'
            && bounds.width > 0
            && bounds.height > 0;
        }),
        dismissBlocked: !!_resumeStateForSession(session)?.dismissBlocked,
        text: overlays.map((node) => node.textContent || '').join('\n'),
      };
    }, sessionId);
    await expect.poll(async () => {
      const state = await readCoverState();
      return state.visible === state.dismissBlocked;
    }).toBe(true);
    const coverState = await readCoverState();
    expect(coverState.count).toBeLessThanOrEqual(1);
    if (coverState.visible) {
      expect(coverState.text).toContain('Synchronizing session');
    }

    await page.locator(`#term-${sessionId} .xterm-helper-textarea`).focus();
    const coldState = await page.evaluate((sid) => {
      const session = window._ctmState.sessions.get(sid);
      const resumeState = _resumeStateForSession(session);
      const ownership = _terminalInputOwnershipForSession(session, resumeState);
      return {
        inputEnabled: resumeState?.inputEnabled,
        hasTerminalInputEnabledKey: !!resumeState
          && Object.prototype.hasOwnProperty.call(resumeState, 'terminalInputEnabled'),
        rawTerminalInputEnabled: ownership?.rawTerminalInputEnabled === true,
        phase: session?.resume?.phase || '',
        readyFrameAt: Number(session?._claudeTuiReadyFrameAt || 0),
        unlockSource: resumeState?.unlockSource || '',
      };
    }, sessionId);
    expect(['spawning', 'loading']).toContain(coldState.phase);
    // Raw input is NOT gated here. A fresh `claude --resume` spawn (this
    // fixture, not a deferred restore) never sets `requireCurrentProviderEvidence`, and the
    // now-retired Codex-only `CTM_TERMINAL_LIVE_ACK_INPUT` rollout default left Claude out too, so
    // the server-side gate (retired)
    // stayed false end to end (server.js:37692's `_resumeWireProgressFields`; only
    // `_startDeferredRestoreSessionNow`,
    // server.js:57215-57220, ever sets `requireCurrentProviderEvidence`). Same live-contract
    // finding and citations as resume-input-readiness-client.spec.js's header
    // (tests 1/2 re-target). `inputEnabled` (the cover-dismiss/composer gate) is a separate,
    // still-armed mechanism and correctly stays false through this phase.
    // The resume-attempt lease's `terminalInputEnabled` output key is retired --
    // assert it is absent and that the transport-only ownership decision already admits raw
    // input, in place of the old `terminalInputEnabled: true` assertion this test used to make.
    expect(coldState).toMatchObject({
      inputEnabled: false,
      hasTerminalInputEnabledKey: false,
      rawTerminalInputEnabled: true,
      readyFrameAt: 0,
      unlockSource: '',
    });
    await page.keyboard.press('Escape');
    expect(
      fixtureInputState(inputFile),
      `pre-handoff Escape reached the PTY instead of being refused: ${resumeFixtureDiagnostics(inputFile)}`,
    ).toBe('');
    await page.keyboard.type('refused while resuming');
    await expect(page.locator(`#term-${sessionId} .resume-readiness-panel`)).toHaveCount(0);
    expect(await getTerminalText(page, sessionId)).not.toContain('INPUT:refused while resuming');
    expect(fs.existsSync(inputFile)).toBeTruthy();
    expect(
      fixtureInputState(inputFile),
      `pre-handoff typed input reached the PTY instead of being refused: ${resumeFixtureDiagnostics(inputFile)}`,
    ).toBe('');

    fs.writeFileSync(readyFile, 'ready');
    await expect(chip).toBeHidden();
    await expect(overlay).toBeHidden();
    // Read through the transport-only ownership decision, not the retired lease field.
    await expect.poll(() => page.evaluate((sid) => {
      const session = window._ctmState.sessions.get(sid);
      const resumeState = _resumeStateForSession(session);
      return _terminalInputOwnershipForSession(session, resumeState)?.rawTerminalInputEnabled === true;
    }, sessionId)).toBe(true);
    await page.keyboard.type('live after resume');
    await expect.poll(
      () => fs.existsSync(inputFile) ? fs.readFileSync(inputFile, 'utf8') : '',
    ).toContain('live after resume');
    await page.keyboard.press('Escape');
    await expect.poll(
      () => fs.existsSync(inputFile) ? fs.readFileSync(inputFile, 'utf8') : '',
    ).toContain('\x1b');

    const state = await page.evaluate((sid) => {
      const session = window._ctmState.sessions.get(sid);
      return {
        resumeLoading: !!session?.meta?.resumeLoading,
        overlayCount: session?.container?.querySelectorAll('.snapshot-loading-overlay').length || 0,
      };
    }, sessionId);
    expect(state).toEqual({ resumeLoading: false, overlayCount: 0 });
    fs.rmSync(readyFile, { force: true });
    fs.rmSync(inputFile, { force: true });
    fs.rmSync(`${inputFile}.env`, { force: true });
  });

  test('silent provider watchdog exit converges to a deferred input-locked session', async ({ page }) => {
    // This scenario only converges once the server's real first-byte watchdog fires and
    // kills the truly-silent fixture -- there is no other path to resume-blocked/deferred.
    // dev-server.js:220-224 pins `CTM_RESUME_FIRSTBYTE_MS` to 600000ms server-process-wide (one
    // dev server shared by the whole Playwright invocation) so sibling tests in this file that
    // hold a resume unready for their whole body (e.g. "slow Claude resume" above) are never
    // killed by CI host slowness eating the budget. Grepped: `_resumeFirstByteWatchdogMs`/
    // `RESUME_FIRSTBYTE_MS` are read once at module load from `serverConfig.CTM_RESUME_FIRSTBYTE_MS`
    // (server.js:37984-37985, 38767-38768) into the single `_resumeLifecycleCoordinator` -- there
    // is no per-session override; a session's own spawn `env` (`CTM_FAKE_RESUME_MODE`, etc.)
    // reaches only the child PTY process, never server.js's own `process.env`. Waiting out that
    // shared 600s(-1,200,000ms with the one-shot `hasRuntimeProgress` postponement) deadline would
    // make this a very long test for no coverage gain -- the fast-firing watchdog mechanism already
    // has dedicated, fast unit coverage with injected short deadlines
    // (tests/codex-firstbyte-watchdog.test.js, tests/resume-session-coordinator.test.js); this
    // render test's only remaining job is the end-to-end wiring (fixture hang -> real server
    // watchdog -> real client DOM). `restartServer({ env })` (same pattern as
    // scenarios/deferred-session-revive.spec.js's `deferredRestartEnv` restarts) gives THIS one
    // test its own short, real deadline for the duration of its body, then restores the shared
    // 600000ms default in `finally` so later tests in this file (e.g. "slow Claude resume") keep
    // their long budget. 8000ms is short enough to fire the real watchdog
    // path within the test body -- used here as the actual server env.
    test.setTimeout(120_000);
    try {
      await restartServer({ env: { CTM_RESUME_FIRSTBYTE_MS: '8000' } });
      await waitForTransportReady(page);

      const { sessionId, cwd } = await createClaudeResume(page, {
        env: { CTM_FAKE_RESUME_MODE: 'silent-hang' },
      });

      const overlay = page.locator(`#term-${sessionId} .snapshot-loading-overlay`);
      // 8000ms watchdog deadline, doubled for the one-shot hasRuntimeProgress postponement
      // (resume-session-coordinator.js), plus margin for browser/host scheduling.
      await expect(overlay).toContainText('did not respond while resuming');
      await expect.poll(() => page.evaluate((sid) => {
        const session = window._ctmState.sessions.get(sid);
        return {
          blocked: !!session?._resumeBlocked,
          inputDisabled: session?.term?.options?.disableStdin !== false,
        };
      }, sessionId)).toEqual({ blocked: true, inputDisabled: true });

      await expect.poll(async () => {
        const response = await page.request.get(`${getBaseURL()}/api/diagnostics/session-resources`);
        const body = response.ok() ? await response.json() : { sessions: [] };
        const row = (body.sessions || []).find((entry) => entry.id === sessionId);
        return row ? {
          state: row.state,
          procCount: row.procCount,
          routeOwned: row.hostedPty?.routeOwned,
        } : null;
      }).toEqual({ state: 'deferred', procCount: 0, routeOwned: false });
      fs.rmSync(cwd, { recursive: true, force: true });
    } finally {
      await restartServer({ env: { CTM_RESUME_FIRSTBYTE_MS: '600000' } });
      await waitForTransportReady(page);
    }
  });

  test('three exit-before-frame attempts converge without mutating the saved scrollback seed', async ({ page }) => {
    test.setTimeout(180_000);
    const { sessionId, transcriptPath, cwd } = await createClaudeResume(page, {
      env: { CTM_FAKE_RESUME_MODE: 'fail' },
    });

    const overlay = page.locator(`#term-${sessionId} .snapshot-loading-overlay`);
    await expect(overlay).toContainText('exited 3 times');
    await expect(overlay).toContainText('fake resume failed before the TUI became ready');
    await expect(overlay.getByRole('button', { name: 'Retry now' })).toBeVisible();
    await expect(overlay.getByRole('button', { name: 'Start fresh here' })).toBeVisible();
    await expect(overlay.getByRole('button', { name: 'Open Conversation' })).toBeVisible();

    const terminalText = await getTerminalText(page, sessionId);
    expect((terminalText.match(/Permission allow rule/g) || []).length).toBeLessThanOrEqual(1);

    const response = await page.request.get(
      `${getBaseURL()}/api/sessions/${encodeURIComponent(sessionId)}/diagnostics`,
    );
    expect(response.ok()).toBeTruthy();
    const diagnostics = (await response.json()).diagnostics || [];
    const failures = diagnostics.filter((entry) => (
      entry.event === 'resume-attempt' && entry.outcome === 'exit-before-ready'
    ));
    expect(failures.map((entry) => entry.attempt)).toEqual([1, 2, 3]);
    expect(diagnostics.some((entry) => (
      entry.event === 'resume-blocked'
      && entry.code === 'resume_exit_loop'
      && entry.attempts === 3
    ))).toBeTruthy();

    const { dataDir } = getServerInfo();
    const snapshotPath = path.join(dataDir, 'scrollback', `${sessionId}.scrollback.json`);
    if (fs.existsSync(snapshotPath)) {
      const snapshot = fs.readFileSync(snapshotPath, 'utf8');
      expect(snapshot).not.toContain('fake resume failed before the TUI became ready');
      expect(snapshot).not.toContain('Permission allow rule');
    }
    expect(fs.existsSync(transcriptPath)).toBeTruthy();

    await overlay.getByRole('button', { name: 'Open Conversation' }).click();
    await expect(page.locator(
      `.stream-view-btn[data-view="conversation"][data-session-id="${sessionId}"]`,
    )).toHaveAttribute('aria-selected', 'true');

    // Off the terminal NO lifecycle cover exists in the container; the card is the rail line.
    await expect(page.locator(`#term-${sessionId} .snapshot-loading-overlay`)).toHaveCount(0);
    await expect(page.locator(`#term-${sessionId} .session-lifecycle-overlay`)).toHaveCount(0);
    const rail = page.locator(`#term-${sessionId} .session-lifecycle-banner[data-lifecycle-state="resume-blocked"]`);
    await expect(rail).toBeVisible();
    // 'Resume options' (not the Term toggle) brings the card back with the same buttons.
    await rail.getByRole('button', { name: 'Resume options' }).click();
    await expect(overlay).toBeVisible();
    await expect(page.locator(`#term-${sessionId} .session-lifecycle-banner`)).toHaveCount(0);
    await expect(overlay.getByRole('button', { name: 'Retry now' })).toBeVisible();
    const recoverFile = path.join(cwd, '.ctm-fake-resume-recover');
    fs.writeFileSync(recoverFile, 'ready');
    await overlay.getByRole('button', { name: 'Retry now' }).click();
    await expect(overlay).toBeHidden();
    await expect.poll(
      () => getTerminalText(page, sessionId),
    ).toContain('Resumed test session');
    const recovered = await page.evaluate((sid) => {
      const session = window._ctmState.sessions.get(sid);
      return {
        resumeLoading: !!session?.resumeLoading,
        resumeBlocked: !!session?._resumeBlocked,
      };
    }, sessionId);
    expect(recovered).toEqual({ resumeLoading: false, resumeBlocked: false });
    fs.rmSync(recoverFile, { force: true });
  });

  // The same-socket replacement route. When "Resume from stored history" launches a
  // replacement agent under the SAME CTM id on the active tab, the cover must clear once the
  // replacement PTY is ready. This route clears the cover shortly after `resume-ready` and the client
  // sends no `view` after the replacement `created`, while the server never parks a claim
  // `not-visible` -- so this path does not leave a stuck cover; the store-path and
  // sessions-re-projection variants are also
  // covered. Setup: `CTM_FAKE_RESUME_MODE=fail` exhausts the attempt ladder and leaves the
  // resume-blocked card on the ACTIVE tab, then the REAL button body (`_enterResumingFromBlocked`,
  // runtime-20.js) and the REAL replacement launch (`_launchResumedAgentSession`, runtime-21.js) run
  // with a second transcript and no tab switch, click or reload. Evidence: the spec's own log lines.
  test('a replacement launch under the same CTM id clears the cover over a ready PTY', async ({ page }) => {
    test.setTimeout(180_000);
    // The replacement `create` and the client's fit/claim both need a transport that has completed
    // hello; a create sent before that would be a different failure than the one under test.
    await waitForTransportReady(page);
    const inputFile = path.join(os.tmpdir(), `ctm-resume-replacement-input-${crypto.randomUUID()}`);
    const { sessionId, cwd } = await createClaudeResume(page, {
      env: { CTM_FAKE_RESUME_MODE: 'fail', CTM_FAKE_RESUME_INPUT_FILE: inputFile },
    });

    // Step 2: the provider is gone (three exit-before-frame attempts), on the ACTIVE tab, with the
    // blocked card mounted -- the state the resume-blocked flow must recover from.
    const overlay = page.locator(`#term-${sessionId} .snapshot-loading-overlay`);
    await expect(overlay).toContainText('exited 3 times');
    await expect.poll(() => page.evaluate((sid) => {
      const session = window._ctmState.sessions.get(sid);
      return {
        active: window._ctmState.activeTab === sid,
        resumeBlocked: !!session?._resumeBlocked,
      };
    }, sessionId)).toMatchObject({ active: true, resumeBlocked: true });

    // Wire evidence (existing client state + a pass-through wrapper on the SAME socket object the
    // production `send()` uses -- public/index.html:5476): every outbound `view`/`create`/geometry
    // claim after this point, and every inbound `created`/geometry ack, is recorded in order.
    await page.evaluate((sid) => {
      const ws = window._ctmState.ws;
      window.__replacementWire = { at: Date.now(), sessionId: sid, sends: [], receives: [] };
      if (!ws.__ctmReplacementProbeInstalled) {
        ws.__ctmReplacementProbeInstalled = true;
        const originalSend = ws.send.bind(ws);
        ws.send = (data) => {
          try {
            const message = JSON.parse(typeof data === 'string' ? data : '');
            if (message && ['view', 'create', 'terminal-geometry-claim-v2'].includes(message.type)) {
              window.__replacementWire.sends.push({
                at: Date.now(),
                type: message.type,
                id: message.id || '',
                ids: Array.isArray(message.ids) ? message.ids : null,
                activeId: message.activeId || '',
                reason: message.reason || '',
                intent: message.intent || '',
              });
            }
          } catch { /* expected: non-JSON frames are not part of this probe */ }
          return originalSend(data);
        };
        ws.addEventListener('message', (event) => {
          try {
            const message = JSON.parse(event.data);
            if (message && ['created', 'view', 'terminal-geometry-claim-ack-v2', 'resume-state', 'resume-input-ready'].includes(message.type)) {
              window.__replacementWire.receives.push({
                at: Date.now(),
                type: message.type,
                id: message.id || '',
                reason: message.reason || '',
                disposition: message.disposition || '',
                phase: message.resume?.phase || '',
                generation: Number(message.resume?.generation || 0),
              });
            }
          } catch { /* expected: non-JSON frames are not part of this probe */ }
        });
      }
    }, sessionId);

    // Step 3: a second transcript for a fresh provider id, then the real replacement launch on the
    // SAME CTM id, on the same tab. `.ctm-fake-resume-recover` is the fixture's own carrier for
    // "this launch paints a ready frame" (see the file's mode comment at lines 185-201); the twice-
    // failed session's original env (`CTM_FAKE_RESUME_MODE=fail`) never survives a respawn.
    const newProviderId = crypto.randomUUID();
    createClaudeTranscript(newProviderId, cwd);
    fs.writeFileSync(path.join(cwd, '.ctm-fake-resume-recover'), 'ready');

    const launchStartedAt = Date.now();
    await page.evaluate(({ sid, providerId, cwdPath }) => {
      const session = window._ctmState.sessions.get(sid);
      // Exactly what the "Resume from stored history" button does before it launches
      // (runtime-20.js:991-1020 -> _enterResumingFromBlocked): drop the blocked card, mount the
      // resuming cover, then send the replacement `create`.
      _enterResumingFromBlocked(session);
      _launchResumedAgentSession('claude', providerId, cwdPath, 'Replacement launch', sid);
    }, { sid: sessionId, providerId: newProviderId, cwdPath: cwd });

    // Step 4: the server's own readiness record for the replacement generation.
    const readDiagnostics = async () => {
      const response = await page.request.get(`${getBaseURL()}/api/sessions/${encodeURIComponent(sessionId)}/diagnostics`);
      return response.ok() ? response.json() : { status: response.status(), text: await response.text() };
    };
    let serverReadyAt = 0;
    await expect.poll(async () => {
      const body = await readDiagnostics();
      const entries = [...(Array.isArray(body?.diagnostics) ? body.diagnostics : []),
        ...(Array.isArray(body?.durableDiagnostics) ? body.durableDiagnostics : [])];
      const ready = entries.filter((entry) => entry.event === 'resume-ready'
        && Number(entry.ts || 0) >= launchStartedAt);
      if (ready.length) serverReadyAt = Math.min(...ready.map((entry) => Number(entry.ts || 0)));
      return ready.length;
    }, {
      message: 'the replacement launch never reached resume-ready on the server',
    }).toBeGreaterThan(0);
    const readyObservedAt = Date.now();

    const readCoverState = () => page.evaluate((sid) => {
      const session = window._ctmState.sessions.get(sid);
      const overlays = Array.from(
        session?.container?.querySelectorAll('.snapshot-loading-overlay') || [],
      );
      return {
        count: overlays.length,
        visible: overlays.some((node) => {
          const bounds = node.getBoundingClientRect();
          const style = getComputedStyle(node);
          return style.display !== 'none'
            && style.visibility !== 'hidden'
            && bounds.width > 0
            && bounds.height > 0;
        }),
        dismissBlocked: !!_resumeStateForSession(session)?.dismissBlocked,
        text: overlays.map((node) => node.textContent || '').join('\n'),
      };
    }, sessionId);

    // Step 5: after ready the cover must go AND the new resumed text must show. A stuck cover
    // fails at the lane's hang guard; the elapsed ms is recorded as evidence.
    // Both are polled to the same deadline: the terminal's own paint lands a beat after the cover
    // clears (a `created` replacement disposes and rebuilds the surface, and the history seed can
    // still be the visible page for a frame), so one instantaneous sample of `getTerminalText` is
    // a render race, not the contract under test.
    let coverGone = false;
    let coverGoneAt = 0;
    let textSeen = false;
    let textSeenAt = 0;
    let terminalTextSample = '';
    let coverState = await readCoverState();
    let coverPollError = null;
    await expect.poll(async () => {
      coverState = await readCoverState();
      if (!coverGone && coverState.visible === false) { coverGone = true; coverGoneAt = Date.now(); }
      if (!textSeen) {
        terminalTextSample = await getTerminalText(page, sessionId);
        if (terminalTextSample.includes('Resumed test session')) { textSeen = true; textSeenAt = Date.now(); }
      }
      return coverGone && textSeen;
    }, { intervals: [200] }).toBe(true).catch((error) => { coverPollError = error; }); // HANDLE: the evidence assertions below report it

    // Step 6: on failure the message must name the cover state, the client's declared view, and
    // every diagnostics entry mentioning geometry/not-visible/park/view/readiness.
    const diagnosticsBody = await readDiagnostics();
    const diagnosticEntries = [...(Array.isArray(diagnosticsBody?.diagnostics) ? diagnosticsBody.diagnostics : []),
      ...(Array.isArray(diagnosticsBody?.durableDiagnostics) ? diagnosticsBody.durableDiagnostics : [])];
    const relevantDiagnostics = diagnosticEntries.filter((entry) => /geometry|not-visible|park|view|readiness/i
      .test(`${entry.event || ''} ${entry.reason || ''} ${entry.code || ''} ${entry.parkedReason || ''}`));
    const clientView = await page.evaluate((sid) => {
      const session = window._ctmState.sessions.get(sid);
      const declared = window._ctmState._lastDeclaredView;
      return {
        // Bare identifiers, not `window.` properties: both are top-level `let` bindings in
        // public/index.html's classic script (global lexical scope, not global object properties),
        // so `window._lastDeclaredViewKey` reads `undefined`.
        lastDeclaredViewKey: String(_lastDeclaredViewKey),
        lastDeclaredViewKeySocketGeneration: Number(_lastDeclaredViewSocketGeneration),
        socketGeneration: Number(window._ctmState._socketGeneration || 0),
        stateLastDeclaredView: declared
          ? { ids: Array.from(declared.ids || []), activeId: String(declared.activeId || '') }
          : null,
        activeTab: String(window._ctmState.activeTab || ''),
        resumePhase: session?.resume?.phase || '',
        resumeGeneration: Number(session?.resume?.generation || 0),
        resumeBlocked: !!session?._resumeBlocked,
        resumeLoading: !!session?.resumeLoading,
        exited: !!session?._exited,
        terminalText: String(session?.term?.buffer?.active
          ? session.term.buffer.active.getLine(session.term.buffer.active.baseY + 2)?.translateToString(true) || ''
          : ''),
      };
    }, sessionId);
    const wire = await page.evaluate(() => window.__replacementWire || null);
    const evidence = {
      sessionId,
      // As data: did the client re-declare its view after the replacement `created`, and did
      // the server park a claim 'not-visible'?
      viewFramesSentAfterLaunch: (wire?.sends || []).filter((frame) => frame.type === 'view' && frame.at >= launchStartedAt).length,
      geometryClaimParks: relevantDiagnostics.filter((entry) => entry.event === 'terminal-geometry-claim-parked').length,
      launchStartedAt,
      serverReadyAt,
      readyObservedAt,
      coverGone,
      coverGoneAfterReadyMs: coverGone ? coverGoneAt - readyObservedAt : -1,
      textSeen,
      textSeenAfterReadyMs: textSeen ? textSeenAt - readyObservedAt : -1,
      coverState,
      clientView,
      wire,
      diagnostics: relevantDiagnostics,
      geometrySnapshot: diagnosticsBody?.geometry || null,
      terminalTextSample,
    };
    await test.info().attach('replacement-cover-evidence.json', {
      body: JSON.stringify(evidence, null, 2),
      contentType: 'application/json',
    });
    const detail = JSON.stringify(evidence, null, 2);
    // The evidence must survive a PASS too: this directory is pruned on green runs, and the
    // answer to that question is exactly what a green run has to explain.
    console.log(`[resume-lifecycle] coverGone=${coverGone} textSeen=${textSeen} evidence=${detail}`);
    expect(
      coverGone,
      `the resuming cover was still over the terminal ${Date.now() - readyObservedAt}ms after the server `
      + `reported the replacement ready (server resume-ready ts=${serverReadyAt}): ${detail}`,
    ).toBe(true);
    expect(
      textSeen,
      `the replacement terminal never showed the new resumed text after ready${coverPollError ? ' (poll: ' + coverPollError.message.split('\n')[0] + ')' : ''}: ${detail}`,
    ).toBe(true);

    fs.rmSync(inputFile, { force: true });
    fs.rmSync(`${inputFile}.env`, { force: true });
    fs.rmSync(cwd, { recursive: true, force: true });
  });

  // Live browser check of the blocked-card rule:
  // a blocked card must NOT offer the lossy "Resume from stored history" rebuild while the native
  // transcript is still on this machine, and the server must refuse the rebuild with 409
  // native_transcript_available. No production file is changed by this test.
  test('no store button while the native transcript exists, and the server refuses the rebuild', async ({ page }, testInfo) => {
    test.setTimeout(180_000);
    const { sessionId, transcriptPath, cwd } = await createClaudeResume(page, {
      env: { CTM_FAKE_RESUME_MODE: 'fail' },
    });

    // (1) the blocked card, on a session whose transcript IS on disk (the state that refuses a rebuild).
    const overlay = page.locator(`#term-${sessionId} .snapshot-loading-overlay`);
    await expect(overlay).toContainText('exited 3 times');
    expect(fs.existsSync(transcriptPath)).toBe(true);

    // (2) no store button in the card, and the card's own rendered action list is recorded.
    const cardActions = () => page.evaluate((sid) => {
      const container = document.querySelector(`#term-${sid}`);
      const actions = container && container.querySelector('.snapshot-loading-overlay .snapshot-loading-actions');
      const session = window._ctmState.sessions.get(sid);
      const msg = session && session._resumeBlockedMsg;
      return {
        buttons: actions ? Array.from(actions.children).map((b) => b.textContent) : null,
        code: String(msg?.code || ''),
        rung: String(msg?.resumeRung || ''),
        storeTurns: msg?.storeTurns || null,
      };
    }, sessionId);
    const before = await cardActions();
    testInfo.annotations.push({ type: 'resume-card', description: JSON.stringify(before) });
    console.log('[resume-lifecycle] card while the transcript exists:', JSON.stringify(before));
    expect(before.buttons, JSON.stringify(before)).not.toBeNull();
    expect(before.buttons.filter((label) => label === 'Resume from stored history'), JSON.stringify(before))
      .toEqual([]);
    await screenshotTo(page, testInfo, 'resume-no-store-button.png');

    // (3) the server refuses the rebuild. This is the exact request body `_resumeBlockedFromStore`
    // sends (public/js/terminal/runtime-20.js:1002-1006: {ctmSessionId, provider}).
    const projectDir = path.dirname(transcriptPath);
    const listJsonl = () => fs.readdirSync(projectDir).filter((name) => name.endsWith('.jsonl')).sort();
    const jsonlBefore = listJsonl();
    const refusal = await page.evaluate(async (sid) => {
      const response = await fetch('/api/session/resume-from-store', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ctmSessionId: sid, provider: 'claude' }),
      });
      return { status: response.status, body: await response.json().catch(() => ({})) };
    }, sessionId);
    testInfo.annotations.push({ type: 'resume-refusal', description: JSON.stringify(refusal).slice(0, 800) });
    expect(refusal.status, JSON.stringify(refusal)).toBe(409);
    expect(refusal.body.error, JSON.stringify(refusal)).toBe('native_transcript_available');
    expect(listJsonl(), 'the refused rebuild must write no new transcript').toEqual(jsonlBefore);

    // (4) With the native transcript gone, drive the card's own re-probe. This card's code is NOT a
    // missing-transcript code, so `_resumeBlockedActionsFor` (public/js/terminal/runtime-20.js:1057-1087)
    // gives it NO `Check again` button -- its action list is the non-missing short-circuit
    // `[Retry now(primary), Start fresh here, Open Conversation]`. The equivalent action it does offer
    // is `Retry now`, which re-runs the resume ladder and therefore re-probes the native rung; that is
    // what is pressed here. If the store button still does not appear, the card's own inputs
    // (code / rung / storeTurns) are recorded verbatim instead of forcing a button into existence.
    fs.rmSync(transcriptPath, { force: true });
    expect(fs.existsSync(transcriptPath)).toBe(false);
    const retryNow = page.locator(
      `#term-${sessionId} .snapshot-loading-overlay .snapshot-loading-actions button`,
      { hasText: 'Retry now' },
    );
    const pressed = await retryNow.count() > 0;
    if (pressed) {
      await retryNow.first().click();
      // wait for the re-probe to change the card or remove it.
      await expect.poll(() => page.evaluate((sid) => {
        const session = window._ctmState.sessions.get(sid);
        const card = document.querySelector(`#term-${sid} .resume-blocked-overlay, #term-${sid} .snapshot-loading-overlay`);
        return !card || String(session?._resumeBlockedMsg?.code || '') !== 'resume_exit_loop';
      }, sessionId)).toBe(true);
    }
    const after = await cardActions();
    testInfo.annotations.push({
      type: 'resume-card-after-delete',
      description: JSON.stringify({ pressedRetryNow: pressed, ...after }),
    });
    console.log('[resume-lifecycle] card after transcript deleted:', JSON.stringify({ pressedRetryNow: pressed, ...after }));
    await screenshotTo(page, testInfo, 'resume-after-transcript-deleted.png');
    fs.rmSync(cwd, { recursive: true, force: true });
  });

  // Sessions
  // re-projection during the replacement. Every session-list broadcast re-applies the row's
  // restoring/resuming flags (public/index.html:24532-24534) and runs the lifecycle reconcile, so a
  // list that still describes the session as resuming while the replacement is already live is the
  // second writer the store hypothesis never ruled out. Same setup as the same-socket test above; the frames are
  // handed to the client's REAL onSessionsList every 250 ms from the `create` send to 5 s after
  // `resume-ready`, then one unmodified (truthful) frame. No production change.
  test('sessions re-projection during the replacement does not strand the cover', async ({ page }, testInfo) => {
    test.setTimeout(240_000);
    await waitForTransportReady(page);
    const inputFile = path.join(os.tmpdir(), `ctm-resume-reprojection-input-${crypto.randomUUID()}`);
    const { sessionId, cwd } = await createClaudeResume(page, {
      env: { CTM_FAKE_RESUME_MODE: 'fail', CTM_FAKE_RESUME_INPUT_FILE: inputFile },
    });

    const overlay = page.locator(`#term-${sessionId} .snapshot-loading-overlay`);
    await expect(overlay).toContainText('exited 3 times');
    await expect.poll(() => page.evaluate((sid) => {
      const session = window._ctmState.sessions.get(sid);
      return { active: window._ctmState.activeTab === sid, resumeBlocked: !!session?._resumeBlocked };
    }, sessionId)).toMatchObject({ active: true, resumeBlocked: true });

    await installReplacementProbe(page, sessionId);
    // A real server `sessions` frame is the template: ask for one rather than synthesizing a shape.
    // No explicit deadline: the lane's own hang guard (the per-test timeout) owns a never-arriving
    // frame, so no shortened literal is asserted here.
    await page.evaluate(() => { try { window._ctmState.ws.send(JSON.stringify({ type: 'list' })); } catch { /* expected: probe only */ } });
    await expect.poll(() => page.evaluate(() => window.__replacementWire?.sessionsFrames?.length || 0), {
      message: 'no server sessions frame reached the client, so the re-projection could not be shaped',
    }).toBeGreaterThan(0);

    const newProviderId = crypto.randomUUID();
    createClaudeTranscript(newProviderId, cwd);
    fs.writeFileSync(path.join(cwd, '.ctm-fake-resume-recover'), 'ready');
    const termContainersBefore = await page.evaluate((sid) => (
      document.querySelectorAll(`.term-container[data-session-id="${sid}"]`).length
    ), sessionId);

    const launchStartedAt = Date.now();
    await page.evaluate(({ sid, providerId, cwdPath }) => {
      const session = window._ctmState.sessions.get(sid);
      _enterResumingFromBlocked(session);
      _launchResumedAgentSession('claude', providerId, cwdPath, 'Replacement launch', sid);
    }, { sid: sessionId, providerId: newProviderId, cwdPath: cwd });

    // The modified frames: the same server frame, with the row's restoring/resuming flags set -- the
    // field names onSessionsList reads at public/index.html:24532-24534, in both spellings the
    // server's own payload carries. Delivered to the REAL handler, every 250 ms.
    const stormStarted = await page.evaluate((sid) => {
      const wire = window.__replacementWire;
      const frames = (wire && wire.sessionsFrames) || [];
      const latest = frames.length ? frames[frames.length - 1].msg : null;
      window.__resumeReprojection = {
        sid, modified: 0, truthful: 0, errors: [],
        lastModifiedAt: 0, truthfulAt: 0,
        baseFrameAt: frames.length ? frames[frames.length - 1].at : 0,
        hasRow: false,
      };
      if (!latest || typeof window.onSessionsList !== 'function') {
        window.__resumeReprojection.errors.push(latest ? 'onSessionsList-missing' : 'no-sessions-frame');
        return { at: 0, ...window.__resumeReprojection, errors: window.__resumeReprojection.errors.slice() };
      }
      const deliver = (modified) => {
        // Always clone the FRESHEST server frame the probe holds, so the unmodified ("truthful") frame
        // below is the server's CURRENT row, not the one captured when the storm started.
        const freshest = frames.length ? frames[frames.length - 1] : null;
        const frame = JSON.parse(JSON.stringify(freshest ? freshest.msg : latest));
        frame.type = 'sessions';
        const row = (Array.isArray(frame.sessions) ? frame.sessions : []).find((r) => r && r.id === sid);
        if (!row) { window.__resumeReprojection.errors.push('row-missing-for-session'); return; }
        window.__resumeReprojection.hasRow = true;
        if (modified) {
          row.restoreResuming = true; row.restore_resuming = true;
          row.restoreStarting = true; row.restore_starting = true;
          row.restoreStatus = 'resuming'; row.restore_status = 'resuming';
          window.__resumeReprojection.modified += 1;
          window.__resumeReprojection.lastModifiedAt = Date.now();
        } else {
          window.__resumeReprojection.truthful += 1;
          window.__resumeReprojection.truthfulAt = Date.now();
          // What the SERVER's own row says at the end (the truthful frame is the unmodified server
          // frame): if the row still carries a blocked/restoring flag, a stuck cover is server truth
          // rather than the client stranding it, and the reading below must say so.
          const picked = {};
          for (const [key, value] of Object.entries(row)) {
            if (/resume|restore|blocked|starting|resuming|status|exited|lifecycle/i.test(key)) picked[key] = value;
          }
          window.__resumeReprojection.truthRow = picked;
          window.__resumeReprojection.truthFrameAt = freshest ? freshest.at : 0;
          window.__resumeReprojection.truthFrameCount = frames.length;
        }
        try {
          Promise.resolve(window.onSessionsList(frame, { isCurrent: () => true }))
            .catch((error) => window.__resumeReprojection.errors.push(String((error && error.message) || error)));
        } catch (error) {
          window.__resumeReprojection.errors.push(String((error && error.message) || error));
        }
        // Causal trace: what the delivered row said, and what the client's own store then
        // held. The handler reconciles synchronously (public/index.html:24536), so this reads the
        // effect of THIS frame, not of a later tick.
        const client = window._ctmState.sessions.get(sid);
        let clientLifecycle = null;
        try { clientLifecycle = typeof _coverTruthSnapshot === 'function' ? _coverTruthSnapshot(client).storeLifecycle : null; } catch { clientLifecycle = null; }
        window.__resumeReprojection.lastDelivery = {
          modified,
          at: Date.now(),
          rowPhase: row.resume?.phase || '',
          rowResumeBlocked: row.resumeBlocked === true,
          rowLifecycle: row.lifecycleState || row.lifecycle_state || '',
          rowRestoreStatus: row.restoreStatus || row.restore_status || '',
          clientResumeBlocked: client?._resumeBlocked === true,
          clientLifecycle,
          clientRestore: { resuming: client?._restoreResuming === true, starting: client?._restoreStarting === true },
          overlays: (client?.container?.querySelectorAll('.snapshot-loading-overlay') || []).length,
        };
        if (modified && !window.__resumeReprojection.firstModifiedDelivery) window.__resumeReprojection.firstModifiedDelivery = window.__resumeReprojection.lastDelivery;
        // Which delivery flipped the client's store lifecycle / re-mounted the cover (bounded ring), so
        // the re-mark is attributed to a frame rather than to "somewhere during the storm".
        window.__resumeReprojection.transitions = window.__resumeReprojection.transitions || [];
        const prev = window.__resumeReprojection.transitions[window.__resumeReprojection.transitions.length - 1];
        if (!prev || prev.clientLifecycle !== clientLifecycle || prev.overlays !== window.__resumeReprojection.lastDelivery.overlays) {
          if (window.__resumeReprojection.transitions.length < 12) window.__resumeReprojection.transitions.push(window.__resumeReprojection.lastDelivery);
        }
      };
      window.__resumeReprojectionDeliver = deliver;
      deliver(true);
      window.__resumeReprojectionTimer = setInterval(() => deliver(true), 250);
      return { at: Date.now(), modified: window.__resumeReprojection.modified, truthful: 0, errors: window.__resumeReprojection.errors.slice(), lastModifiedAt: 0, truthfulAt: 0, baseFrameAt: window.__resumeReprojection.baseFrameAt, hasRow: window.__resumeReprojection.hasRow };
    }, sessionId);

    const serverReadyAt = await waitForServerResumeReady(page, sessionId, launchStartedAt);
    const readyObservedAt = Date.now();
    // A bounded burst of modified frames AFTER resume-ready (~5 s at the storm's own 250 ms delivery
    // interval, expressed as a WORK COUNT the poll waits on rather than as a wall-clock sleep), then
    // exactly one truthful frame; the assertion deadline starts at that truthful frame. No literal
    // deadline: the lane's hang guard bounds the poll.
    const modifiedAtReady = await page.evaluate(() => window.__resumeReprojection?.modified || 0);
    await expect.poll(
      () => page.evaluate(() => window.__resumeReprojection?.modified || 0),
      { message: 'the modified-frame storm stopped delivering before it re-projected the client' },
    ).toBeGreaterThanOrEqual(modifiedAtReady + 20);
    const stormStopped = await page.evaluate(() => {
      clearInterval(window.__resumeReprojectionTimer);
      window.__resumeReprojectionTimer = null;
      if (typeof window.__resumeReprojectionDeliver === 'function') window.__resumeReprojectionDeliver(false);
      return {
        modified: window.__resumeReprojection.modified,
        truthful: window.__resumeReprojection.truthful,
        errors: window.__resumeReprojection.errors.slice(0, 5),
        lastModifiedAt: window.__resumeReprojection.lastModifiedAt,
        truthfulAt: window.__resumeReprojection.truthfulAt,
        truthRow: window.__resumeReprojection.truthRow || null,
        truthFrameAt: window.__resumeReprojection.truthFrameAt || 0,
        truthFrameCount: window.__resumeReprojection.truthFrameCount ?? 0,
        firstModifiedDelivery: window.__resumeReprojection.firstModifiedDelivery || null,
        lastDelivery: window.__resumeReprojection.lastDelivery || null,
        transitions: (window.__resumeReprojection.transitions || []).map((t) => ({
          at: t.at, modified: t.modified, rowPhase: t.rowPhase, rowBlocked: t.rowResumeBlocked,
          rowLifecycle: t.rowLifecycle, clientLifecycle: t.clientLifecycle, overlays: t.overlays,
        })),
      };
    });

    const deadline = stormStopped.truthfulAt + 10_000;
    let coverGone = false;
    let coverGoneAt = 0;
    let coverState = await readCoverTruth(page, sessionId);
    await expect.poll(async () => {
      coverState = await readCoverTruth(page, sessionId);
      if (coverState.visible === false) { coverGone = true; coverGoneAt = Date.now(); return true; }
      return false;
    }, { timeout: Math.max(0, deadline - Date.now()), intervals: [200] })
      .toBe(true)
      .catch(() => { /* HANDLE: the evidence assertions below report the stuck cover */ });
    const termContainersAfter = coverState.termContainers;

    const evidence = {
      variant: 'reprojection',
      sessionId,
      launchStartedAt,
      serverReadyAt,
      readyObservedAt,
      stormStarted,
      stormStopped,
      coverGone,
      coverGoneAfterTruthfulFrameMs: coverGone ? coverGoneAt - stormStopped.truthfulAt : -1,
      termContainersBefore,
      termContainersAfter,
      // If the server's own row still says blocked, the card is (also) reflecting server truth and the
      // stalled element is not the client alone; the record must say which.
      truthRowStillBlocked: (() => {
        const row = stormStopped.truthRow || {};
        return row.resumeBlocked === true || row.resume_blocked === true
          || /blocked/i.test(String(row.lifecycleState || row.lifecycle_state || ''));
      })(),
      coverState,
      // The replacement agent is live under the cover, if the fixture's ready frame is in the buffer.
      terminalTail: String(await getTerminalText(page, sessionId)).slice(-240),
      ctmStateFlags: coverState.restoreFlags,
      ctmStateActiveTab: coverState.activeTab,
      hypothesis: coverHypothesis(coverState, coverState.lastDismiss),
      wire: await page.evaluate(() => {
        const wire = window.__replacementWire || null;
        if (!wire) return null;
        return { at: wire.at, sends: wire.sends, receives: wire.receives, sessionsFrameCount: wire.sessionsFrames.length };
      }),
      diagnostics: await readReplacementDiagnostics(page, sessionId),
    };
    console.log(`[resume-lifecycle] ${JSON.stringify(evidence)}`);
    await testInfo.attach('reprojection-evidence.json', { body: JSON.stringify(evidence, null, 2), contentType: 'application/json' });
    const detail = JSON.stringify(evidence, null, 2);
    expect(
      coverGone,
      `the resuming cover was still over the terminal ${Date.now() - stormStopped.truthfulAt}ms after the `
      + `last modified sessions frame (resume-ready ts=${serverReadyAt}, ${stormStopped.modified} modified frames); `
      + `reading=${evidence.hypothesis} storeLifecycle=${JSON.stringify(coverState.coverTruth?.storeLifecycle)} `
      + `termContainers=${termContainersAfter} overlaysInDom=${JSON.stringify(coverState.coverTruth?.overlaysInDom)} `
      + `lastDismiss=${JSON.stringify(coverState.lastDismiss)}: ${detail}`,
    ).toBe(true);

    fs.rmSync(inputFile, { force: true });
    fs.rmSync(`${inputFile}.env`, { force: true });
    fs.rmSync(cwd, { recursive: true, force: true });
  });

  test('Codex resume directory: the launch argv carries an explicit --cd and no chooser is painted', async ({ page }) => {
    const thread = crypto.randomUUID();
    const cwd = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-codex-resume-dir-explicit-')));
    const argvFile = path.join(os.tmpdir(), `ctm-codex-resume-dir-argv-${crypto.randomUUID()}`);
    const inputFile = path.join(os.tmpdir(), `ctm-codex-resume-dir-input-${crypto.randomUUID()}`);
    seedCodexRolloutForCwd(thread, cwd);
    const sessionId = await createCodexResumeDirectorySession(page, {
      mode: 'explicit-cd', thread, cwd, argvFile, inputFile,
    });
    try {
      // The fixture paints this frame ONLY when the launch argv carried an explicit directory.
      await waitForTerminalOutput(page, 'CODEX_RESUME_DIR_READY', { sessionId });
      const launch = JSON.parse(fs.readFileSync(argvFile, 'utf8'));
      expect(launch.argv, 'the codex worker subcommand is resumed').toContain('resume');
      expect(launch.argv, 'the resumed thread reaches argv verbatim').toContain(thread);
      expect(launch.explicitCd, 'CTM supplies the resolved directory explicitly (-C/--cd/--cd=)').toBe(cwd);

      const terminal = await getTerminalText(page, sessionId);
      expect(terminal).toContain('CODEX_RESUME_DIR_READY');
      expect(terminal, 'an explicit --cd means codex has nothing to ask').not.toContain('Working directory · resume');
    } finally {
      fs.rmSync(argvFile, { force: true });
      fs.rmSync(inputFile, { force: true });
      fs.rmSync(cwd, { recursive: true, force: true });
    }
  });

  test('Codex resume directory: the modern chooser is auto-answered on the transient session directory row', async ({ page }) => {
    const thread = crypto.randomUUID();
    const cwd = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-codex-resume-dir-chooser-')));
    const argvFile = path.join(os.tmpdir(), `ctm-codex-resume-dir-argv-${crypto.randomUUID()}`);
    const inputFile = path.join(os.tmpdir(), `ctm-codex-resume-dir-input-${crypto.randomUUID()}`);
    seedCodexRolloutForCwd(thread, cwd);
    const sessionId = await createCodexResumeDirectorySession(page, {
      mode: 'chooser', thread, cwd, argvFile, inputFile,
    });
    try {
      // No page.click / no keyboard input anywhere in this test: the completion below is CTM's own
      // guarded auto-answer. The fixture exits 1 (and never paints this frame) if anything commits a
      // durable "Always …" row instead of option 1.
      await waitForTerminalOutput(page, 'CODEX_RESUME_DIR_READY', { sessionId });
      const launch = JSON.parse(fs.readFileSync(argvFile, 'utf8'));
      expect(launch.explicitCd).toBe(cwd);

      const records = readCodexResumeDirectoryRecords(inputFile);
      expect(records.some((row) => row && row.painted === 'chooser'),
        'the fixture really painted the modern four-option chooser').toBe(true);
      const typed = records.filter((row) => typeof row === 'string').join('');
      expect(typed, 'the chooser was committed with a real Enter').toContain('\r');
      expect(typed, 'the transient row is already highlighted, so no navigation is needed').not.toContain('\x1b[B');
      expect(/[34]/.test(typed), 'no durable "Always …" row was ever chosen').toBe(false);
      expect(await getTerminalText(page, sessionId)).toContain('CODEX_RESUME_DIR_READY');
    } finally {
      fs.rmSync(argvFile, { force: true });
      fs.rmSync(inputFile, { force: true });
      fs.rmSync(cwd, { recursive: true, force: true });
    }
  });
});
