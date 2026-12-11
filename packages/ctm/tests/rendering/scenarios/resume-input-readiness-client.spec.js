'use strict';

const { test, expect } = require('@playwright/test');
const Database = require('better-sqlite3');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { claudeProjectDirForCwd } = require('../../../lib/resume-cwd');
const { getServerInfo } = require('../helpers/dev-server');
const {
  openCTM,
  createSession,
  installRenderIsolation,
  waitForTerminalOutput,
  getTerminalText,
  waitForTerminalInputAdmission,
} = require('../helpers/terminal-helpers');

installRenderIsolation(test);

// This investigation
// comment described a now-fully-retired lease (arm/release, RESUME_EVENT.TERMINAL_LIVE_ACK,
// terminalInputGateRequired/terminalInputEnabled wire keys) and is superseded by the doc; the
// live contract asserted below is: no `terminalInputGateRequired` key on the wire, and raw input
// is admitted transport-only via `_terminalInputOwnershipForSession` (see the comment at
// the assertion site below).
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
  const cwd = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-resume-wp2-')));
  createClaudeTranscript(providerSessionId, cwd, options.transcriptBytes);
  const sessionId = await createSession(page, 'claude', ['--resume', providerSessionId], {
    cols: 120,
    rows: 30,
    cwd,
    env: options.env || {},
  });
  return { sessionId, cwd };
}

test.describe('resume terminal ownership client', () => {
  test.beforeEach(async ({ page }) => { await openCTM(page); });

  test('fresh cold resume is not input-gated for Claude and refuses nothing it never receives', async ({ page }) => {
    test.setTimeout(60_000);
    const readyFile = path.join(os.tmpdir(), `ctm-wp2-ready-${crypto.randomUUID()}`);
    const inputFile = path.join(os.tmpdir(), `ctm-wp2-input-${crypto.randomUUID()}`);
    const { sessionId, cwd } = await createClaudeResume(page, {
      env: {
        CTM_FAKE_RESUME_MODE: 'slow',
        // The test releases the first provider frame explicitly (not on wall-clock timing).
        CTM_FAKE_RESUME_READY_FILE: readyFile,
        CTM_FAKE_RESUME_INPUT_FILE: inputFile,
      },
    });
    try {
      const chip = page.locator(`#term-${sessionId} .resume-chip`);
      await expect(chip).toBeVisible();

      // The live contract for a fresh non-Codex spawn: no launch transaction ever set
      // `requireCurrentProviderEvidence`, and the Codex-only rollout doesn't cover Claude, so the
      // gate is never raised and input is enabled immediately -- not because anything promoted
      // it, but because nothing required it.
      // The resume-attempt
      // lease's `terminalInputGateRequired`/`terminalInputEnabled` output keys are retired --
      // assert the key is absent from the resume projection, and that the live transport-only
      // ownership decision (the same predicate that writes disableStdin) already admits input.
      const beforeReady = await page.evaluate((sid) => {
        const session = window._ctmState.sessions.get(sid);
        const rs = _resumeStateForSession(session);
        const ownership = _terminalInputOwnershipForSession(session, rs);
        return {
          hasTerminalInputGateRequired: !!rs && Object.prototype.hasOwnProperty.call(rs, 'terminalInputGateRequired'),
          rawTerminalInputEnabled: ownership?.rawTerminalInputEnabled === true,
        };
      }, sessionId);
      expect(beforeReady.hasTerminalInputGateRequired).toBe(false);
      expect(beforeReady.rawTerminalInputEnabled).toBe(true);

      // Release the first provider frame.
      fs.writeFileSync(readyFile, 'ready');
      await expect(chip).toBeHidden();

      // Nothing was auto-sent on the ready edge itself: the fixture only ever writes to
      // inputFile in response to bytes it actually reads from stdin, and this test has not typed
      // anything yet.
      expect(fs.existsSync(inputFile) ? fs.readFileSync(inputFile, 'utf8') : '').toBe('');

      await page.locator(`#term-${sessionId} .xterm-helper-textarea`).focus();
      await page.keyboard.type('fresh accepted input');
      await expect.poll(
        () => (fs.existsSync(inputFile) ? fs.readFileSync(inputFile, 'utf8') : ''),
      ).toContain('fresh accepted input');
      // Reaches the provider exactly once -- CTM never duplicates or replays it.
      const delivered = fs.readFileSync(inputFile, 'utf8');
      expect(delivered.split('fresh accepted input').length - 1).toBe(1);
    } finally {
      fs.rmSync(readyFile, { force: true });
      fs.rmSync(inputFile, { force: true });
      fs.rmSync(cwd, { recursive: true, force: true });
    }
  });

  test('real xterm accepts input throughout a fresh Claude resume and never invents or duplicates it', async ({ page }) => {
    test.setTimeout(60_000);
    const readyFile = path.join(os.tmpdir(), `ctm-wp2-ready-${crypto.randomUUID()}`);
    const inputFile = path.join(os.tmpdir(), `ctm-wp2-input-${crypto.randomUUID()}`);
    const { sessionId, cwd } = await createClaudeResume(page, {
      env: {
        CTM_FAKE_RESUME_MODE: 'slow',
        CTM_FAKE_RESUME_READY_FILE: readyFile,
        CTM_FAKE_RESUME_INPUT_FILE: inputFile,
      },
    });
    try {
      const chip = page.locator(`#term-${sessionId} .resume-chip`);
      await expect(chip).toBeVisible();

      // `disableStdin` is transport-only (`_terminalInputOwnershipForSession`,
      // public/js/terminal/runtime-12.js:1044-1085) and deliberately does not consult the resume
      // gate at all -- it tracks whether this session's route is live on the current socket
      // generation, independent of provider or rollout.
      const disableStdinBefore = await page.evaluate((sid) => (
        window._ctmState.sessions.get(sid)?.term?.options?.disableStdin
      ), sessionId);
      expect(disableStdinBefore).toBe(false);

      fs.writeFileSync(readyFile, 'ready');
      await expect(chip).toBeHidden();
      await expect.poll(() => page.evaluate((sid) => (
        window._ctmState.sessions.get(sid)?.term?.options?.disableStdin
      ), sessionId)).toBe(false);

      await page.locator(`#term-${sessionId} .xterm-helper-textarea`).focus();
      await page.keyboard.type('fresh');
      await expect.poll(
        () => (fs.existsSync(inputFile) ? fs.readFileSync(inputFile, 'utf8') : ''),
      ).toContain('fresh');

      // Never duplicated: the fixture's own input file is the ground truth for what the
      // provider actually received, and it must contain this exact text exactly once.
      const delivered = fs.readFileSync(inputFile, 'utf8');
      expect(delivered.split('fresh').length - 1).toBe(1);

      const buffer = await page.evaluate((sid) => {
        const session = window._ctmState.sessions.get(sid);
        const term = session?.term;
        if (!term) return '';
        return Array.from({ length: term.buffer.active.length }, (_, index) =>
          term.buffer.active.getLine(index)?.translateToString(true) || '').join('\n');
      }, sessionId);
      // The fixture echoes what it receives; the viewport must show it once, not invented twice.
      expect((buffer.match(/INPUT:fresh/g) || []).length).toBeLessThanOrEqual(1);
    } finally {
      fs.rmSync(readyFile, { force: true });
      fs.rmSync(inputFile, { force: true });
      fs.rmSync(cwd, { recursive: true, force: true });
    }
  });

  test('disconnected resume input has no local effects and is never replayed', async ({ page }) => {
    const result = await page.evaluate(() => {
      const id = 'wp2-disconnect-no-replay';
      const session = {
        id,
        _id: id,
        _terminalProcessGeneration: 5,
        // No `terminalInput` --
        // the retired resume-attempt lease field is gone from the wire; this
        // fixture never read it anyway (the assertions below are about socket send calls).
        resume: {
          schemaVersion: 2,
          generation: 12,
          revision: 2,
          phase: 'streaming',
        },
        meta: { id, agentType: 'codex' },
        writer: { queue: '', scheduled: false, _chunking: false },
      };
      session.meta.resume = session.resume;
      state.sessions.set(id, session);
      const previousTab = state.activeTab;
      const previousSocket = state.ws;
      state.activeTab = id;
      // `_sendQueue` was deleted — zero definitions anywhere in
      // public/ (confirmed via grep). Nothing in the live transport ever queued input
      // for later replay: `send()` (public/index.html:5450) is the sole transport point
      // and is a pure pass-through — it either writes to the open socket immediately
      // (readyState===1) or returns false; there is no intermediate buffer to inspect.
      // Re-targeted to the live equivalent of "never replayed": spy directly on the
      // (disconnected) socket's own send method and assert it is never invoked
      const wsSendCalls = [];
      state.ws = { readyState: 3, send: (msg) => { wsSendCalls.push(msg); } };
      const rejected = _forwardTerminalInput(id, 'must-not-replay');
      const afterRejected = {
        rejected: rejected === null,
        wsSendCount: wsSendCalls.length,
        lastInputAt: Number(session._lastInputAt || 0),
        interactionSequence: Number(session._terminalInteractionSequence || 0),
      };
      state.ws = previousSocket;
      state.activeTab = previousTab;
      state.sessions.delete(id);
      return afterRejected;
    });

    expect(result).toEqual({
      rejected: true,
      wsSendCount: 0,
      lastInputAt: 0,
      interactionSequence: 0,
    });
  });
});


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

async function waitForResumeGateState(page, sessionId, state, timeout = 30000) {
  await page.waitForFunction(({ sid, want }) => {
    try {
      const session = window._ctmState?.sessions?.get(sid);
      if (!session || typeof window._resumeStateForSession !== 'function') return false;
      return String(window._resumeStateForSession(session)?.state || '') === want;
    } catch { return false; }
  }, { sid: sessionId, want: state }, { timeout });
}

async function readResumeGateState(page, sessionId) {
  return page.evaluate((sid) => {
    try {
      const session = window._ctmState?.sessions?.get(sid);
      if (!session || typeof window._resumeStateForSession !== 'function') return '';
      return String(window._resumeStateForSession(session)?.state || '');
    } catch { return ''; }
  }, sessionId);
}

function readCodexHookReviewRecords(inputFile) {
  return fs.readFileSync(inputFile, 'utf8').trim().split('\n').filter(Boolean).map((line) => JSON.parse(line));
}

test.describe('Codex hook consent terminal ownership', () => {
  test.beforeEach(async ({ page }) => { await openCTM(page); });
  for (const mode of ['menu', 'menu-after-cwd']) {
    test(`Codex hook review (${mode}): the consent menu awaits the human, and an explicit skip reaches the composer`, async ({ page }, testInfo) => {
      const thread = crypto.randomUUID();
      const cwd = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-codex-hook-review-')));
      const inputFile = path.join(os.tmpdir(), `ctm-codex-hook-review-input-${crypto.randomUUID()}`);
      seedCodexRolloutForCwd(thread, cwd);
      const sessionId = await createSession(page, 'codex', ['resume', thread], {
        cols: 120,
        rows: 30,
        cwd,
        env: {
          CTM_FAKE_CODEX_HOOK_REVIEW_MODE: mode,
          CTM_FAKE_CODEX_HOOK_REVIEW_INPUT_FILE: inputFile,
        },
      });
      try {
        await waitForTerminalOutput(page, 'Hooks need review', { sessionId });

        // OBSERVATION at the moment CTM has classified the menu and published the waiting state. This
        // is the state a human sees; it is not by itself proof that no later write can follow (the
        // automatic answer runs ON that transition), so the zero-automatic-bytes proof is carried by
        // the unit chain's awaited completion (tests/codex-resume-loading-server.test.js) and by
        // the keystroke record asserted below — never by elapsed time.
        await waitForResumeGateState(page, sessionId, 'awaiting_user');
        const prompt = await page.evaluate((sid) => {
          const session = window._ctmState?.sessions?.get(sid);
          return window._resumeStateForSession(session)?.prompt || null;
        }, sessionId);
        expect(prompt?.kind).toBe('hook-trust');
        expect(prompt?.options?.map((option) => option.label)).toEqual([
          'Review hooks', 'Trust all and continue', "Continue without trusting (hooks won't run)",
        ]);
        expect(prompt?.safeAutoAnswer || '').toBe('');
        const typedBeforeHuman = readCodexHookReviewRecords(inputFile)
          .filter((row) => typeof row === 'string').join('');
        expect(typedBeforeHuman, 'CTM typed nothing into the consent menu').toBe('');
        expect(readCodexHookReviewRecords(inputFile).some((row) => row && row.committed),
          'no option was committed').toBe(false);
        await testInfo.attach('codex-hook-review-before-human.json', {
          body: JSON.stringify({
            resumeState: await readResumeGateState(page, sessionId),
            records: readCodexHookReviewRecords(inputFile),
          }, null, 2),
          contentType: 'application/json',
        });
        await page.locator(`#term-${sessionId}`).screenshot({ path: testInfo.outputPath('codex-hook-review-menu.png') });
        await testInfo.attach('codex-hook-review-menu.png', {
          path: testInfo.outputPath('codex-hook-review-menu.png'), contentType: 'image/png',
        });

        const menuText = await getTerminalText(page, sessionId);
        expect(menuText, 'the human keeps every choice').toContain('1. Review hooks');
        expect(menuText).toContain('2. Trust all and continue');
        expect(menuText).toContain("3. Continue without trusting (hooks won't run)");
        expect(menuText, 'the menu is still on screen, unanswered').not.toContain('CODEX_HOOK_REVIEW_READY');

        // A REAL keyboard, driven through the real xterm textarea (not window._ctmSendToTerminal).
        await page.locator(`#term-${sessionId} .xterm-helper-textarea`).focus();

        // Human terminal keystrokes use the existing transport-only ownership contract.
        // This non-option prose does not choose an item in the fake provider.
        await page.keyboard.type('draft text that must not commit anything');
        expect(readCodexHookReviewRecords(inputFile).some((row) => row && row.committed),
          'a draft never commits a consent option').toBe(false);
        expect(await getTerminalText(page, sessionId)).toContain('1. Review hooks');

        // The HUMAN explicitly skips: option 3, "Continue without trusting (hooks won't run)".
        await page.keyboard.type('3');
        await waitForTerminalOutput(page, 'CODEX_HOOK_REVIEW_READY', { sessionId });

        const records = readCodexHookReviewRecords(inputFile);
        expect(records.some((row) => row && row.committed === 3), 'the human committed the skip row').toBe(true);
        const typed = records.filter((row) => typeof row === 'string').join('');
        expect(typed, 'no automatic Enter frame was written into the menu').not.toContain('\r');
        expect(typed, 'no automatic arrow navigation was written into the menu').not.toContain('\x1b[B');

        // The REAL input gate after the human's skip: CTM's own admission predicate accepts provider
        // input again (this is the gate the client uses before every write, not the card's text).
        await waitForTerminalInputAdmission(page, sessionId);
        const admissionAfterSkip = await page.evaluate((sid) => {
          try {
            const result = window._admitTerminalProviderInput(sid, 'x');
            return { accepted: result?.accepted === true, reason: String(result?.reason || '') };
          } catch (error) { return { accepted: false, reason: String(error?.message || error) }; }
        }, sessionId);
        expect(admissionAfterSkip.accepted,
          `the input gate admits provider input after the human skip (${admissionAfterSkip.reason})`).toBe(true);
        // Observed CTM-side resume state, attached as evidence (CTM keeps the resolved card until its
        // own vacate evidence arrives; that policy is outside this change's scope and is not asserted here).
        const gateStateAfterSkip = await readResumeGateState(page, sessionId);

        const afterText = await getTerminalText(page, sessionId);
        expect(afterText).toContain('CODEX_HOOK_REVIEW_READY');
        expect(afterText, 'no hook was trusted and no hook ran').not.toContain('CODEX_HOOK_REVIEW_HOOKS_TRUSTED');
        expect(afterText, 'no review screen was opened on the user\'s behalf').not.toContain('CODEX_HOOK_REVIEW_REVIEW_OPENED');
        await testInfo.attach('codex-hook-review-after-skip.json', {
          body: JSON.stringify({ resumeState: gateStateAfterSkip, admission: admissionAfterSkip, records }, null, 2),
          contentType: 'application/json',
        });
        await page.locator(`#term-${sessionId}`).screenshot({ path: testInfo.outputPath('codex-hook-review-composer.png') });
        await testInfo.attach('codex-hook-review-composer.png', {
          path: testInfo.outputPath('codex-hook-review-composer.png'), contentType: 'image/png',
        });
      } finally {
        fs.rmSync(inputFile, { force: true });
        fs.rmSync(`${inputFile}.env`, { force: true });
        fs.rmSync(cwd, { recursive: true, force: true });
      }
    });
  }
});
