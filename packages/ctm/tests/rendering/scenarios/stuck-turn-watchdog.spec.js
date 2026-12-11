'use strict';

const { test, expect } = require('@playwright/test');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {
  openCTM,
  getBaseURL,
  createSession,
  waitForTerminalOutput,
  installRenderIsolation,
} = require('../helpers/terminal-helpers');

installRenderIsolation(test);

function fakeClaudePath() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-stall-watchdog-'));
  const target = path.join(dir, 'claude');
  fs.writeFileSync(target, `#!/usr/bin/env node
'use strict';
process.stdin.setEncoding('utf8');
if (process.stdin.isTTY && process.stdin.setRawMode) process.stdin.setRawMode(true);
process.stdin.resume();
let started = false;
let recovered = false;
process.stdin.on('data', (data) => {
  const raw = String(data || '');
  if (started && !recovered && raw.includes('\\x1b')) {
    recovered = true;
    process.stdout.write('\\r\\nRECOVERED\\r\\n> ');
    return;
  }
  if (!started && /[\\r\\n]/.test(raw)) {
    started = true;
    // Model a full-screen TUI moving from its composer into a running turn. Leaving the
    // old "> " prompt in scrollback makes the wait-state detector correctly classify the
    // synthetic terminal as ready for input, which is not the state this watchdog tests.
    process.stdout.write('\\x1b[2J\\x1b[HThinking... esc to interrupt\\r\\n');
    return;
  }
  if (recovered) process.stdout.write('INPUT:' + raw.replace(/[\\x00-\\x1f\\x7f]/g, '') + '\\r\\n> ');
});
process.stdout.write('READY_FOR_START\\r\\n> ');
setInterval(() => {}, 60_000);
`);
  fs.chmodSync(target, 0o755);
  return target;
}

test.describe('stuck-turn watchdog', () => {
  test.beforeEach(async ({ page }) => {
    await openCTM(page);
  });

  test('surfaces a silent live turn and recovers explicitly through Esc without holding input', async ({ page }) => {
    test.setTimeout(100_000);
    const fakeClaude = fakeClaudePath();
    const sessionId = await createSession(page, fakeClaude, [], { readyText: 'READY_FOR_START' });

    await page.evaluate((id) => _terminalForwardObservedInput(id, 'start\r'), sessionId);
    await waitForTerminalOutput(page, 'esc to interrupt', { sessionId });
    await page.evaluate((id) => {
      const session = window._ctmState.sessions.get(id);
      const resume = {
        schemaVersion: 2,
        generation: 71,
        revision: 1,
        phase: 'loading',
        inputReady: false,
      };
      session.resume = resume;
      session.meta.resume = resume;
      session.resumeLoading = true;
      session.meta.resumeLoading = true;
      window.__preHandoffAccepted = _sendTerminalInputThroughResumeGate(id, 'refused follow-up');
    }, sessionId);

    // The hook (authoritative open turn) is delivered AFTER the pre-handoff send: a hook flips the
    // client `_working` flag, and a provider that is already working legitimately accepts input.
    // Only an AUTHORITATIVE open turn can stall. A real Claude CLI opens it with
    // its UserPromptSubmit hook; the fake TUI has no hooks, so deliver the same POST the hook
    // wrapper sends. The Enter above alone is only a probable turn and returns to idle.
    const hookResp = await page.request.post(`${getBaseURL()}/hook/claude/start`, {
      data: { ctm_id: sessionId, hook_event_name: 'UserPromptSubmit', prompt_id: 'stall-p1' },
    });
    expect(hookResp.ok()).toBe(true);

    // STUBBED frame feed that follows the amended stalled-verdict contract until the server half lands: a
    // `stalled` verdict is delivered as a DIRTY row when the verdict moves, and a keepalive
    // (`sessions: []`) arrives every 9 s. Real server frames are dropped so they cannot overwrite the
    // stub. Set CTM_RENDER_REAL_STATUS_FEED=1 to run against the real server feed (needs the server
    // fix: time-driven verdicts evaluated server-side, stalled row marked dirty, 9 s keepalive).
    if (process.env.CTM_RENDER_REAL_STATUS_FEED !== '1') {
      await page.evaluate((id) => {
        const real = onSessionActivity;
        onSessionActivity = function (msg) { return msg && msg.__test ? real.call(this, msg) : undefined; };
        const keepaliveMs = 9000;
        const stalledAfterMs = 5000;
        window.__stubKeepalive = setInterval(() => real({ __test: true, sessions: [] }), keepaliveMs);
        setTimeout(() => {
          const n = Date.now();
          real({ __test: true, sessions: [{
            id, status: 'waiting_input', statusReason: 'stalled:no-agent-evidence', stalled: true,
            verdictAt: n, statusTimestamp: n,
          }] });
        }, stalledAfterMs);
      }, sessionId);
    }

    try {
      // No deadline of its own: `timeout: 0` disables the matcher deadline, so the wait ends on
      // the stalled verdict or on this test's own timeout (`test.setTimeout(100_000)` above), which
      // is the only guard on it.
      await page.waitForFunction((id) => {
        const session = window._ctmState.sessions.get(id);
        return session?._statusRow?.stalled === true
          && getSessionStatus(session).text === 'Stalled';
      }, sessionId, { timeout: 0, polling: 250 });
    } catch (err) {
      const row = await page.evaluate((id) => window._ctmState.sessions.get(id)?._statusRow || null, sessionId);
      throw new Error(`no stalled verdict before the test timeout; last row=${JSON.stringify(row)}; ${err.message}`); // RETHROW: diagnostic context only
    }

    const stalledUi = await page.evaluate((id) => {
      const session = window._ctmState.sessions.get(id);
      renderSessionList(true);
      _showTabContextMenu({ preventDefault() {}, stopPropagation() {}, clientX: 10, clientY: 10 }, id);
      const tag = document.querySelector(`.session-item[data-session-id="${id}"] .status-tag`);
      const contextMenuText = document.getElementById('tab-context-menu')?.textContent || '';
      _hideTabContextMenu();
      return {
        panelCount: session.container.querySelectorAll('.resume-readiness-panel').length,
        tagText: tag?.textContent.trim() || '',
        tagStalled: tag?.classList.contains('stalled') || false,
        preHandoffAccepted: window.__preHandoffAccepted,
        contextMenuText,
      };
    }, sessionId);
    expect(stalledUi.contextMenuText).toContain('Interrupt (send Esc)');
    expect(stalledUi).toMatchObject({
      panelCount: 0,
      tagText: 'Stalled',
      tagStalled: true,
      // Product behaviour today: input admission is transport-only,
      // so a stalled session with a resume-loading fixture ACCEPTS follow-up input.
      preHandoffAccepted: true,
    });

    await page.locator(`[id="term-${sessionId}"] .xterm-screen`).click({ position: { x: 30, y: 30 } });
    await page.keyboard.press('Escape');
    await waitForTerminalOutput(page, 'RECOVERED', { sessionId });

  });
});
