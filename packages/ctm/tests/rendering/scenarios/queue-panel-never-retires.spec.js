// @ts-check
// A Queue Builder send blocked by an ownership state (the agent
// is waiting for the user to answer an approval prompt) must never be
// retired as failed. The item stays in the pending list with a
// `.qp-item-last-attempt` line (never `.qp-item-failed-msg`, which is only
// used by the unrelated manual-PTY-paste branch); once the approval clears,
// "Send Next" retries with the SAME clientMessageId (proven by capturing
// the outgoing `submit-prompt` WS frames, the same technique
// flow-control.spec.js uses for `flow` frames) and the item ends `sent`.
'use strict';

const { test, expect } = require('@playwright/test');
const fs = require('fs');
const path = require('path');
const {
  createSession,
  installRenderIsolation,
  makeCodexTmpDir,
  openCTM,
  sendInput,
  waitForTerminalOutput,
} = require('../helpers/terminal-helpers');
const { stopFakeMemdaServer, ensureFakeMemdaServer } = require('../helpers/dev-server');
const { installSeededRowsRewrite } = require('../helpers/session-row-rewrite');
const { waitForQpDraftSettled } = require('../helpers/queue-panel-helpers');

installRenderIsolation(test);

// Reuses the shape of writeCodexMockRunner (approval-ghost-input.spec.js):
// a codex-style numbered approval widget ("1. Yes, proceed" / "2. No, ...")
// that `workers/state-detectors/codex.js`'s approval-widget scan recognizes,
// stamping session._waitingForInputReason = 'approval'. Placed under a
// claude-free tmp dir with "codex" in the filename so
// `detectAgentType(session.cmd)` resolves to 'codex' -- required for
// `_remoteTerminalRequiresReadyPrompt` to gate delivery on the approval at
// all (a plain shell session is never ownership-gated).
//
// Fidelity: the fake
// TUI paints a REAL Codex composer first -- the `›` prompt row plus the model /
// directory footer line every live Codex draws (`CODEX_FOOTER_LINE_RE`,
// tests/session-status-wait-screen.test.js:244 quotes a real screen) -- and only
// then the approval widget, on the same 6500 ms beat a real session takes to
// reach its first approval. The provider-ready gate refuses a submission into a
// TUI that has not yet been judged to hold a drawn composer
// (`_providerLaunchPendingGeneration`, server/parts/14-record-runtime.js:555),
// and a mock that jumped straight to the widget looked like a process that never
// started: it could never earn the stamp, so EVERY send was held retryably as
// `provider_not_ready` and the approval refusal this spec is about was never
// reached. Both frames carry the footer for the same reason -- a real Codex
// composer row is prompt + footer, and the widget is painted over it.
function writeApprovalMockRunner() {
  const dir = makeCodexTmpDir('never-retires');
  const runner = path.join(dir, `ctm-codex-never-retires-mock-${process.pid}-${Date.now()}.js`);
  const source = [
    "if (process.stdin.isTTY) process.stdin.setRawMode(true);",
    'process.stdin.resume();',
    "function w(s) { process.stdout.write(s); }",
    "w('\\u203a \\r\\n  gpt-5.1-codex high \\u00b7 ~/example\\r\\n  ? for shortcuts\\r\\n');",
    'setTimeout(() => {',
    "  w('\\r\\nWould you like to run the following command?\\r\\n\\r\\n');",
    "  w('  $ echo hi\\r\\n\\r\\n');",
    "  w('\\x1b[36m>\\x1b[0m \\x1b[32m1. Yes, proceed (y)\\x1b[0m\\r\\n');",
    "  w('  2. No, and tell Codex what to do differently (esc)\\r\\n\\r\\n');",
    "  w('===QNR_APPROVAL_READY===\\r\\n');",
    '}, 6500);',
    "process.stdin.on('data', () => {",
    "  w('\\r\\n===QNR_APPROVAL_RECEIVED===\\r\\n');",
    // Real Codex clears the screen when the approval widget is dismissed; without this the detector re-reads the stale widget in the last 10 viewport lines and re-sets approval.
    "  w('\\x1b[2J\\x1b[H');",
    "  setTimeout(() => { w('\\r\\n\\u203a \\r\\n  gpt-5.1-codex high \\u00b7 ~/example\\r\\n  ? for shortcuts\\r\\n===QNR_IDLE===\\r\\n'); }, 100);",
    '});',
    'setInterval(() => {}, 60000);',
  ].join('\n');
  fs.writeFileSync(runner, `#!/usr/bin/env node\n'use strict';\n${source}\n`, 'utf8');
  fs.chmodSync(runner, 0o755);
  return runner;
}

// An earlier failure could not
// say WHY the pending item never carried a last-attempt line, so this reads the Queue Builder
// state the render at public/index.html renderQpItems() keys off. Messages only -- no wait,
// timeout or control flow is touched.
const boundedJson = (value, limit = 2000) => {
  const text = JSON.stringify(value);
  return text.length > limit ? `${text.slice(0, limit)}... [truncated ${text.length - limit} chars]` : text;
};

async function queuePanelStateMessage(page, label) {
  const panel = await page.evaluate(() => ({
    qpSessionId: typeof qpCurrentSession === 'undefined' ? null : qpCurrentSession,
    qpItemsLength: Array.isArray(qpItems) ? qpItems.length : null,
    qpDraftLoading: typeof qpDraftLoading === 'undefined' ? null : qpDraftLoading,
    sessionsSize: window._ctmState?.sessions?.size ?? null,
  }));
  return `${label}: ${boundedJson(panel)}`;
}

test.describe('Queue Builder never retires an unsent item', () => {
  test('a send blocked by an approval prompt stays pending, then retries with the SAME clientMessageId once the approval clears', async ({ page }) => {
    test.setTimeout(90000);
    await openCTM(page);

    // Capture outgoing submit-prompt WS frames (re-hook survives any reconnect
    // -- same technique as flow-control.spec.js's `flow` frame capture).
    await page.evaluate(() => {
      window.__qnrSubmitMsgs = [];
      const origSend = WebSocket.prototype.send;
      WebSocket.prototype.send = function queueNeverRetiresHookedSend(data) {
        try {
          const m = JSON.parse(data);
          if (m && m.type === 'submit-prompt') window.__qnrSubmitMsgs.push(m);
        } catch { /* not a JSON control frame */ }
        return origSend.call(this, data);
      };
    });

    const runner = writeApprovalMockRunner();
    const sessionId = await createSession(page, runner, []);
    await waitForTerminalOutput(page, '===QNR_APPROVAL_READY===', { sessionId });

    // The server's idle-notify scan (not the client's terminal render) is
    // what stamps session._waitingForInputReason = 'approval' -- wait for
    // the broadcast the client records on session._waitingReason before
    // sending, or the first send races the scan and goes straight through.
    await page.waitForFunction(
      (sid) => window._ctmState.sessions.get(sid)?._waitingReason === 'approval',
      sessionId,
    );

    await page.evaluate(() => toggleQueuePanel());
    await expect(page.locator('#queue-panel')).toBeVisible();
    await page.locator('#qp-session-select').selectOption(sessionId);
    // '+ Add' is a no-op toast while the selected draft is still loading; wait for that load.
    await waitForQpDraftSettled(page, sessionId);
    await expect(page.locator('#qp-count')).toHaveText('0 items');

    const prompt = 'line one\nline two\nline three';
    await page.locator('#qp-inline-input').fill(prompt);
    await page.locator('#qp-bottom button', { hasText: '+ Add' }).click();
    await expect(page.locator('#qp-items-list .qp-item[data-qp-status="pending"]')).toHaveCount(1);

    // First "Send Next": the agent is waiting on the approval widget, so the
    // ownership blocker refuses delivery. The item must stay pending with a
    // last-attempt line -- never the failed-message class (that class is
    // reserved for the unrelated manual-PTY-paste branch, which this path
    // never takes).
    await page.locator('#qp-send-btn').click();
    await expect(
      page.locator('#qp-items-list .qp-item-last-attempt'),
      await queuePanelStateMessage(page, 'no last-attempt line after a blocked Send Next'),
    ).toHaveCount(1);
    await expect(page.locator('#qp-items-list .qp-item[data-qp-status="pending"]')).toHaveCount(1);
    await expect(page.locator('#qp-items-list .qp-item-failed-msg')).toHaveCount(0);

    await expect.poll(() => page.evaluate(() => window.__qnrSubmitMsgs.length)).toBeGreaterThanOrEqual(1);
    const firstClientMessageId = await page.evaluate(() => window.__qnrSubmitMsgs[0].clientMessageId);
    expect(firstClientMessageId).toBeTruthy();

    // Clear the approval widget: send the approving keystroke, the fake TUI
    // then prints the idle composer.
    await sendInput(page, '1');
    await waitForTerminalOutput(page, '===QNR_IDLE===', { sessionId });

    // Wait for the SERVER's approval flag to clear before the second send (the detector re-reads the stale widget until then).
    await page.waitForFunction(
      (sid) => window._ctmState.sessions.get(sid)?._waitingReason !== 'approval',
      sessionId,
    );

    // The blocked-send toast (prompt-submission-tray) persists with a
    // Retry/Dismiss pair until the user acts on it, and overlaps the send
    // button -- dismiss it so the second click lands on the real control.
    await page.evaluate((id) => window.CTMPromptSubmission.dismiss(id), firstClientMessageId);

    // Second "Send Next": now succeeds, and the SAME submission identity is
    // reused -- Send Next re-scans the SAME item, it does not mint a new one.
    await expect(page.locator('#qp-send-btn')).toBeEnabled();
    await page.locator('#qp-send-btn').click();
    await expect(page.locator('#qp-items-list .qp-item[data-qp-status="sent"]')).toHaveCount(1);

    await expect.poll(() => page.evaluate(() => window.__qnrSubmitMsgs.length)).toBeGreaterThanOrEqual(2);
    const secondClientMessageId = await page.evaluate(
      () => window.__qnrSubmitMsgs[window.__qnrSubmitMsgs.length - 1].clientMessageId,
    );
    expect(secondClientMessageId).toBe(firstClientMessageId);
  });
});

// Moved here from memda-session-real-message.spec.js (frozen at its size ceiling): the queue builder
// must route a session whose ROW carries the native Memda flag through the server queue. The flag is
// seeded on the row at the transport boundary (helpers/session-row-rewrite.js), because
// onSessionsList re-derives meta from every session-list frame and a client-only write does not last.
test.describe('Memda session real message flow', () => {
  test.beforeAll(async () => {
    await stopFakeMemdaServer();
  });

  test.afterAll(async () => {
    await ensureFakeMemdaServer();
  });

  test('queue builder routes native Memda flag sessions through the server queue', async ({ page }) => {
    test.setTimeout(60000);

    // onSessionsList replaces meta from every `sessions` row (`existing.meta = { ...sess }`,
    // public/index.html:24442), so a client-only flag lasts only until the next inventory frame.
    // Seed the row at the transport boundary instead (helpers/session-row-rewrite.js);
    // it must be installed before openCTM(page), hence an empty map filled once the id exists.
    const rowsById = new Map();
    await installSeededRowsRewrite(page, rowsById);
    await openCTM(page);
    const sessionId = await createSession(page, 'node', ['-e', 'process.stdin.resume()']);
    rowsById.set(sessionId, { nativeMemdaSession: true, native_memda_session: true });
    let queuePayload = null;
    let savedDraft = { mode: 'manual', items: [] };
    await page.route('**/api/queue-draft/**', async (route) => {
      if (route.request().method() === 'GET') {
        await route.fulfill({ status: 200, json: savedDraft });
        return;
      }
      savedDraft = route.request().postDataJSON();
      await route.fulfill({ status: 200, json: { ok: true } });
    });
    await page.route('**/api/queues', async (route) => {
      if (route.request().method() !== 'POST') {
        await route.continue();
        return;
      }
      queuePayload = route.request().postDataJSON();
      await route.fulfill({
        status: 201,
        contentType: 'application/json',
        body: JSON.stringify({
          sessionId: queuePayload.sessionId,
          mode: queuePayload.mode || 'manual',
          status: 'running',
          currentIndex: -1,
          items: (queuePayload.items || []).map((item) => ({ ...item, status: 'pending' })),
          idleTimeoutMs: queuePayload.idleTimeoutMs || 10000,
          revision: 1,
          updatedAt: Date.now(),
          waitingCode: 'memda_busy',
          waitingReason: 'memda_busy',
          waitingMessage: 'Queued until Memda finishes the current turn.',
        }),
      });
    });
    await page.route(`**/api/queues/${sessionId}`, async (route) => {
      if (route.request().method() !== 'GET') {
        await route.continue();
        return;
      }
      if (!queuePayload) {
        await route.fulfill({ status: 404, json: { error: 'Queue not found' } });
        return;
      }
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          sessionId,
          mode: 'manual',
          status: 'running',
          currentIndex: -1,
          items: (queuePayload?.items || []).map((item) => ({ ...item, status: 'pending' })),
          idleTimeoutMs: queuePayload?.idleTimeoutMs || 10000,
          revision: 1,
          updatedAt: Date.now(),
          waitingCode: 'memda_busy',
          waitingReason: 'memda_busy',
          waitingMessage: 'Queued until Memda finishes the current turn.',
        }),
      });
    });
    let advanceCalls = 0;
    await page.route(`**/api/queues/${sessionId}/next`, async (route) => {
      advanceCalls += 1;
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          sessionId,
          mode: 'manual',
          status: 'done',
          currentIndex: 0,
          items: (queuePayload.items || []).map((item) => ({ ...item, status: 'sent' })),
          idleTimeoutMs: queuePayload.idleTimeoutMs || 10000,
          revision: 2,
          updatedAt: Date.now(),
          waitingCode: '',
          waitingReason: '',
          waitingMessage: '',
        }),
      });
    });

    await page.evaluate((id) => {
      const state = window._ctmState;
      const originalSend = state.ws.send.bind(state.ws);
      window.__queueBuilderRawTerminalInputs = [];
      state.ws.send = (payload) => {
        try {
          const msg = JSON.parse(payload);
          if (msg && msg.type === 'input') {
            window.__queueBuilderRawTerminalInputs.push(msg);
            return;
          }
        } catch {}
        return originalSend(payload);
      };
      const session = state.sessions.get(id);
      Object.assign(session.meta, { label: 'Native Flag Memda', nativeMemdaSession: true, native_memda_session: true });
      session.needsTerminal = false;
      session.needsAttach = false;
      state.activeTab = id;
      if (!state.tabOrder.includes(id)) state.tabOrder.push(id);
    }, sessionId);

    await page.evaluate(async (id) => {
      const panel = document.getElementById('queue-panel');
      if (panel && getComputedStyle(panel).display === 'none' && typeof toggleQueuePanel === 'function') toggleQueuePanel();
      if (typeof refreshQpSessionList === 'function') refreshQpSessionList({ preferActive: true });
      const sel = document.getElementById('qp-session-select');
      if (sel) sel.value = id;
      if (typeof loadQpDraftForSession === 'function') await loadQpDraftForSession(id);
    }, sessionId);
    await expect(page.locator('#queue-panel')).toBeVisible();
    await page.waitForFunction((id) => qpDraftLoading === false && qpCurrentSession === id, sessionId);

    const prompt = 'flag-only native Memda prompt';
    await page.locator('#qp-inline-input').fill(prompt);
    await page.locator('#qp-bottom button', { hasText: '+ Add' }).click();
    await expect(page.locator('#qp-items-list .qp-item')).toHaveCount(1);

    await expect(page.locator('#qp-send-btn')).toBeEnabled();
    await page.locator('#qp-send-btn').click();
    await expect.poll(() => queuePayload && queuePayload.sessionId).toBe(sessionId);
    expect(queuePayload).toMatchObject({
      sessionId,
      append: true,
      strategy: 'append',
      autoStart: true,
    });
    expect(queuePayload.items[0].text).toBe(prompt);
    await expect.poll(() => page.evaluate(() => window.__queueBuilderRawTerminalInputs.length)).toBe(0);
    await expect(page.locator('#qp-items-list .qp-item')).toHaveAttribute('data-qp-status', 'queued');
    await expect(page.locator('#qp-send-btn')).toHaveText('Send Next');

    await page.locator('#qp-send-btn').click();
    await expect.poll(() => advanceCalls).toBe(1);
    await expect(page.locator('#qp-items-list .qp-item')).toHaveAttribute('data-qp-status', 'sent');
    await expect.poll(() => page.evaluate(() => window.__queueBuilderRawTerminalInputs.length)).toBe(0);
  });
});
