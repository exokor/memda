'use strict';

const { test, expect } = require('@playwright/test');
const fs = require('node:fs');
const path = require('node:path');
const {
  createSession,
  installRenderIsolation,
  makeCodexTmpDir,
  openCTM,
  sendInput,
  switchTab,
  waitForTerminalOutput,
} = require('../helpers/terminal-helpers');

installRenderIsolation(test);

function writeInputProbe(resultFile) {
  const dir = makeCodexTmpDir('recovered-prompt-lock');
  const runner = path.join(dir, 'codex-recovered-prompt-input-probe.js');
  const source = [
    '#!/usr/bin/env node',
    "'use strict';",
    "const fs = require('node:fs');",
    `const resultFile = ${JSON.stringify(resultFile)};`,
    "if (process.stdin.isTTY) process.stdin.setRawMode(true);",
    'process.stdin.resume();',
    "process.stdout.write('RECOVERED_PROMPT_INPUT_PROBE_READY\\r\\n');",
    "process.stdin.on('data', data => {",
    "  const hex = Buffer.from(data).toString('hex');",
    "  fs.writeFileSync(resultFile, 'RECEIVED:' + hex);",
    "  process.stdout.write('RECEIVED:' + hex + '\\r\\n');",
    '});',
    'setInterval(() => {}, 60_000);',
  ].join('\n');
  fs.writeFileSync(runner, source, 'utf8');
  fs.chmodSync(runner, 0o755);
  return { dir, runner };
}

// The ownership helper
// `_terminalInputOwnershipForSession` (public/js/terminal/runtime-12.js:1044) retired the dead client-side
// `projectInputOwnership` and the input-lock blocker it produced (public/js/resume-state.js,
// removed in this change) -- that dead lock never gated raw bytes in the live client, only in this
// spec's own fixture. The live gate decides purely from
// {socketReady, helloAccepted, routeLive, ptyAlive, readOnly}; it has no concept of a
// state-sync-gap or a recovered-prompt-rescue fact at all. This spec is re-targeted onto the
// live contract: an unverified recovered approval prompt shows the recovery dialog (no
// Allow once / Deny -- only Retry sync / Reload session / Stop session) via the still-live
// `provider_prompt_unverified` reason code and rescue/attention wiring, while raw terminal
// input is proven NOT held behind it once the route is live.
test.describe('recovered provider prompt input ownership', () => {
  test('an unverified recovered approval prompt shows the recovery dialog without Allow/Deny and does NOT hold raw input (the state_sync_gap lock was retired)', async ({ page }) => {
    test.setTimeout(60_000);
    await openCTM(page);

    const resultFile = path.join(
      makeCodexTmpDir('recovered-prompt-result'),
      'received.txt',
    );
    const probe = writeInputProbe(resultFile);
    try {
      const sessionId = await createSession(page, probe.runner, []);
      await switchTab(page, sessionId);
      // No deadline: waitForTerminalOutput's own default is 0 = the test lifetime
      // (tests/rendering/helpers/terminal-helpers.js:688), no shorter than the 15 s literal it
      // replaces; this test's guard is the only bound.
      await waitForTerminalOutput(page, 'RECOVERED_PROMPT_INPUT_PROBE_READY', {
        sessionId,
      });

      // Test-harness race: the server's own approval-attention-runtime
      // (lib/approval-attention-runtime.js, seq from lib/approval-attention-state.js)
      // may have already advanced session._approvalAttentionSeq past 0 by the time
      // this fixture runs (real session, real socket). onApprovalAttention
      // (approvals-ui.js:541) drops any frame with seq <= currentSeq, so a
      // hardcoded seq: 1 can be silently dropped and produce no chip. Read the
      // live seq/toolbar/attention state immediately before injecting so the
      // fixture always advances the seq, and capture it again after so a failure
      // reports the actual cause instead of just "not found".
      const preInject = await page.evaluate((sid) => {
        const session = window._ctmState.sessions.get(sid);
        return {
          approvalAttentionSeq: session ? session._approvalAttentionSeq : undefined,
          hasToolbar: !!(session?.container?.querySelector('.session-toolbar')
            || document.querySelector(`.session-toolbar[data-session-id="${sid}"]`)),
          approvalAttention: session ? session._approvalAttention : undefined,
        };
      }, sessionId);

      const postInject = await page.evaluate((sid) => {
        const session = window._ctmState.sessions.get(sid);
        onRecoveredPromptRescue({
          type: 'recovered-prompt-rescue',
          id: sid,
          rescue: {
            schemaVersion: 1,
            state: 'LOCKED_UNVERIFIED',
            reasonCode: 'provider_prompt_unverified',
            source: 'recovered_prompt_rescue',
            evidenceSource: '',
            providerId: 'codex',
            promptKind: 'approval.network_access',
            interactionId: null,
            promptId: 'candidate-only',
            resumeGeneration: 7,
            processGeneration: 3,
            activationEpoch: 12,
            outputGeneration: 41,
            recoveredFrameSeq: 1842,
            observedAtMs: Date.now(),
            expiresAtMs: 0,
            options: [
              { optionId: 'once', labelCode: 'approve_once', shortcut: 'y' },
              { optionId: 'deny', labelCode: 'deny', shortcut: 'escape' },
            ],
          },
        });
        // Advance strictly past whatever seq the real server-driven
        // approval-attention-runtime already delivered to this session, instead
        // of a hardcoded seq: 1 that a live session can already be past.
        const nextSeq = Number(session?._approvalAttentionSeq || 0) + 1;
        const delivered = onApprovalAttention({
          type: 'approval-attention',
          id: sid,
          seq: nextSeq,
          state: {
            kind: 'recovered',
            state: 'waiting',
            actionSurface: 'recovery',
            label: 'Recovered Codex approval prompt',
            requestId: `shadow:${sid}:candidate-only`,
            reasonCode: 'provider_prompt_unverified',
            actionable: false,
          },
        });
        return {
          delivered,
          nextSeq,
          hasToolbar: !!(session?.container?.querySelector('.session-toolbar')
            || document.querySelector(`.session-toolbar[data-session-id="${sid}"]`)),
          approvalAttention: session ? session._approvalAttention : undefined,
        };
      }, sessionId);

      const chip = page.locator(`.session-intervention-chip[data-session-id="${sessionId}"]`);
      await expect(chip, `preInject=${JSON.stringify(preInject)} postInject=${JSON.stringify(postInject)}`).toBeVisible();
      await chip.getByRole('button', { name: /Recovery:/ }).click();
      const dialog = page.locator('.session-recovery-dialog');
      await expect(dialog).toBeVisible();
      await expect(dialog).toContainText('has not matched this recovered prompt to the live session');
      await expect(dialog.getByRole('button', { name: 'Allow once' })).toHaveCount(0);
      await expect(dialog.getByRole('button', { name: 'Deny' })).toHaveCount(0);
      await expect(dialog.getByRole('button', { name: 'Retry sync' })).toBeVisible();
      await expect(dialog.getByRole('button', { name: 'Reload session' })).toBeVisible();
      await expect(dialog.getByRole('button', { name: 'Stop session' })).toBeVisible();

      // Counter-case: once the route is live, raw terminal input follows the live gate --
      // NOT the rescue/attention state above -- and promptActionEnabled stays false because
      // the recovered prompt is still unverified.
      await expect.poll(async () => page.evaluate((sid) => {
        const session = window._ctmState.sessions.get(sid);
        return _terminalInputOwnershipForSession(session, _resumeStateForSession(session));
      }, sessionId)).toMatchObject({
        rawTerminalInputEnabled: true,
        promptActionEnabled: false,
        blockerCode: null,
      });

      // The gate is open (assertion above) and the send is admitted, so the byte reaching the PTY
      // probe is the structural proof that no input lock holds it -- read with no deadline: the
      // poll falls back to expect.timeout (60 000, tests/rendering/playwright.config.js) and this
      // test's guard is the only bound.
      expect(await sendInput(page, 'x')).toBe(true);
      await expect.poll(() => (fs.existsSync(resultFile) ? fs.readFileSync(resultFile, 'utf8') : ''))
        .toBe('RECEIVED:78');

      expect(await page.evaluate((sid) => {
        const session = window._ctmState.sessions.get(sid);
        return {
          buffered: session._terminalInputQueue || session._heldTerminalInput || null,
        };
      }, sessionId)).toEqual({ buffered: null });
    } finally {
      fs.rmSync(probe.dir, { recursive: true, force: true });
      fs.rmSync(path.dirname(resultFile), { recursive: true, force: true });
    }
  });
});
