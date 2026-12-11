// @ts-check
const { test, expect } = require('@playwright/test');
const Database = require('better-sqlite3');
const path = require('path');
const {
  openCTM, createSession, waitForTerminalOutput,
  switchTab, getTerminalText, getTerminalDimensions,
  collectConsoleErrors, checkBottomRowClipping, installRenderIsolation } = require('../helpers/terminal-helpers');
const { getServerInfo } = require('../helpers/dev-server');
const { waitForQpDraftSettled } = require('../helpers/queue-panel-helpers');

const MOCK_DIR = path.join(__dirname, '..', 'helpers', 'mock-programs');

installRenderIsolation(test);

async function clickQueueSendAsCodingAgent(page, sessionId, agentType = 'codex') {
  await page.waitForFunction((id) => {
    if (typeof qpDraftLoading === 'undefined' || qpDraftLoading) return false;
    if (typeof qpCurrentSession === 'undefined' || qpCurrentSession !== id) return false;
    const sendButton = document.getElementById('qp-send-btn');
    return Array.isArray(qpItems) &&
      qpItems.some(item => item && qpItemIsPending(item)) &&
      !!sendButton && !sendButton.disabled;
  }, sessionId);
  await page.evaluate(({ id, type }) => {
    const session = window._ctmState.sessions.get(id);
    session.type = type;
    session.agentType = type;
    session.meta = { ...(session.meta || {}), type, agentType: type };
    document.getElementById('qp-send-btn').click();
  }, { id: sessionId, type: agentType });
}

async function enableCodingAgentWorkflowRouting(page) {
  await page.evaluate(() => {
    window.CTM_ENABLE_CODING_AGENT_WORKFLOW_ROUTING = true;
  });
}

// ---------------------------------------------------------------------------
// Browser cases for the
// tray/queue recovery surfaces. The fixture below wraps `window.send` narrowly: the FIRST
// `submit-prompt` frame carrying exactly QUEUE_RECOVERY_PROMPT is captured (it never reaches the
// server) and answered with a verdict delivered to the SAME two consumers the WS dispatcher calls
// for a `submit-prompt-status` frame (public/index.html, the `submit-prompt-status` case:
// CTMPromptSubmission.handleStatus + qpReconcileSubmissionMessage). Every later frame delegates to
// the original `window.send`, so the terminal bytes these tests read come from the real server and
// a real PTY. The injected refusal is a UI fixture, NOT evidence that any historical refusal had
// this cause — the coordinator's own tests own the server's own receipt semantics.
// ---------------------------------------------------------------------------
const QUEUE_RECOVERY_LINES = Object.freeze([
  'queue recovery first line',
  'queue recovery second line',
]);
// interactive-echo.js prints one OUTPUT line per newline, so a multiline prompt is asserted per
// line (never as one payload behind a single OUTPUT prefix) plus an exact count of OUTPUT lines.
const QUEUE_RECOVERY_PROMPT = QUEUE_RECOVERY_LINES.join('\n');

// The server's own wording (lib/root-prompt-flow.js RESEND_MESSAGE / REVIEW_MESSAGE) for the
// two verdicts a scoped delivery read can produce: `resend` is certified no-effect, `review` is
// uncertainty and needs the user's explicit confirmation.
const RECOVERY_RESEND_VERDICT = Object.freeze({
  status: 'needs_attention', code: 'root_job_unresolved', reason: 'root_job_unresolved',
  retryable: false, recoveryAction: 'resend',
  message: 'Your prompt is saved and was not sent. Choose Resend to try again.',
});
const RECOVERY_REVIEW_VERDICT = Object.freeze({
  status: 'blocked', code: 'root_job_unresolved', reason: 'root_job_unresolved',
  retryable: false, recoveryAction: 'review',
  message: 'CTM could not safely confirm this desktop delivery. Review the submission before resending.',
});

async function installQueueRecoveryFixture(page, failure) {
  await page.evaluate(({ prompt, failure }) => {
    const fixture = {
      frames: [],
      injected: 0,
      failure,
      origSend: window.send,
    };
    fixture.deliverStatusFrame = (frame) => {
      window.CTMPromptSubmission?.handleStatus(frame);
      qpReconcileSubmissionMessage(frame);
    };
    window.__qrFixture = fixture;
    window.send = function queueRecoverySend(frame) {
      if (frame && frame.type === 'submit-prompt') {
        const captured = {
          id: String(frame.id || ''),
          clientMessageId: String(frame.clientMessageId || ''),
          data: String(frame.data || ''),
          source: String(frame.source || ''),
        };
        fixture.frames.push(captured);
        if (fixture.injected === 0 && captured.data === prompt) {
          fixture.injected = 1;
          fixture.injectedFrame = captured;
          // The refusal this frame would have been answered with. It is delivered through the
          // dispatcher's own two consumers, not through a manager method the UI never uses.
          fixture.deliverStatusFrame({
            type: 'submit-prompt-status',
            id: captured.id,
            clientMessageId: captured.clientMessageId,
            status: failure.status,
            code: failure.code,
            reason: failure.reason,
            signal: '',
            source: captured.source,
            retryable: failure.retryable === true,
            recoveryAction: failure.recoveryAction,
            message: failure.message,
            observedAt: Date.now(),
          });
          // Accepted for transport, never reported as a transport failure: the injected verdict IS
          // the outcome under test, and a false return would settle the record with
          // reason 'transport_unavailable' instead.
          return true;
        }
      }
      return fixture.origSend.apply(window, arguments);
    };
  }, { prompt: QUEUE_RECOVERY_PROMPT, failure });
}

async function queueRecoveryFrames(page) {
  return page.evaluate(() => (window.__qrFixture?.frames || []).map(frame => ({ ...frame })));
}

// A click's handler is async (draft verify -> transport -> refusal), so the captured frame is
// waited for rather than read in the same turn as the click. Exactly ONE frame may exist at this
// point: the refusal is the only thing the fixture let through.
async function waitForFirstQueueRecoveryFrame(page) {
  await expect.poll(async () => (await queueRecoveryFrames(page)).length).toBe(1);
  return (await queueRecoveryFrames(page))[0];
}

async function restoreQueueRecoverySend(page) {
  await page.evaluate(() => {
    if (window.__qrFixture?.origSend) window.send = window.__qrFixture.origSend;
    delete window.__qrFixture;
  });
}

async function readQueueItems(page) {
  return page.evaluate(() => (Array.isArray(qpItems) ? qpItems : []).map(item => ({
    id: String(item.id || ''),
    text: String(item.text || ''),
    status: String(item.status || 'pending').toLowerCase(),
    clientMessageId: String(item._submissionClientMessageId || ''),
    recoveryAction: item.lastAttempt ? String(item.lastAttempt.recoveryAction || '') : '',
    recoveryReason: item.lastAttempt ? String(item.lastAttempt.reason || '') : '',
    forceResend: item._forceResend === true,
  })));
}

// The item's post-send state is written after the server's own reply frame lands — strictly later
// than the terminal echo the caller used as its barrier — so it is waited for instead of sampled.
async function waitForQueueItemSettled(page, { status, clientMessageId, forceResend }) {
  await expect.poll(async () => {
    const items = await readQueueItems(page);
    if (items.length !== 1) return `count:${items.length}`;
    return `${items[0].status}|${items[0].clientMessageId}|${items[0].forceResend}`;
  }).toBe(`${status}|${clientMessageId}|${forceResend}`);
}

async function countTerminalLines(page, sessionId, needle) {
  return page.evaluate(({ sid, needle: text }) => {
    const session = window._ctmState.sessions.get(sid);
    if (!session || !session.term) return 0;
    const buf = session.term.buffer.active;
    let count = 0;
    for (let i = 0; i < buf.length; i++) {
      const line = buf.getLine(i);
      if (line && line.translateToString(true).includes(text)) count += 1;
    }
    return count;
  }, { sid: sessionId, needle });
}

// Only graphics-backend messages are environment noise. Resource failures and uncaught page
// exceptions remain failures; the fake service implements the boot health/alerts reads.
const RECOVERY_CONSOLE_NOISE = /GL_|WebGL|SwiftShader|ANGLE/;
function unexpectedConsoleErrors(errors) {
  const real = errors.filter(entry => (entry.type === 'error' || entry.type === 'pageerror') && !RECOVERY_CONSOLE_NOISE.test(entry.text));
  if (real.length > 0) console.log('queue recovery console errors:', JSON.stringify(real.slice(0, 5)));
  return real;
}

// Opens the queue builder on `sessionId` and adds the multiline prompt through the real controls,
// so every recovery case starts from the same user-visible state.
async function seedQueueRecoveryItem(page, sessionId) {
  await page.evaluate(() => toggleQueuePanel());
  await expect(page.locator('#queue-panel')).toBeVisible();
  await page.locator('#qp-session-select').selectOption(sessionId);
  await waitForQpDraftSettled(page, sessionId);
  await expect(page.locator('#qp-count')).toHaveText('0 items');
  await page.locator('#qp-inline-input').fill(QUEUE_RECOVERY_PROMPT);
  await page.locator('#qp-bottom button', { hasText: '+ Add' }).click();
  await expect(page.locator('#qp-items-list .qp-item[data-qp-status="pending"]')).toHaveCount(1);
}

test.describe('Tab switching and queue panel', () => {
  test.beforeEach(async ({ page }) => {
    await openCTM(page);
  });

  test('rapid tab switching between 3 sessions preserves content', async ({ page }) => {
    test.setTimeout(120000);

    // Create 3 sessions with distinct content
    const s1 = await createSession(page, 'node', ['-e',
      'process.stdout.write("===SESSION_ONE===\\n"); setInterval(()=>{},60000)']);
    await waitForTerminalOutput(page, '===SESSION_ONE===');

    const s2 = await createSession(page, 'node', ['-e',
      'process.stdout.write("===SESSION_TWO===\\n"); setInterval(()=>{},60000)']);
    await waitForTerminalOutput(page, '===SESSION_TWO===');

    const s3 = await createSession(page, 'node', ['-e',
      'process.stdout.write("===SESSION_THREE===\\n"); setInterval(()=>{},60000)']);
    await waitForTerminalOutput(page, '===SESSION_THREE===');

    // Rapid switching: cycle through tabs 3 times
    for (let cycle = 0; cycle < 3; cycle++) {
      await switchTab(page, s1);
      await waitForTerminalOutput(page, '===SESSION_ONE===', { sessionId: s1 });
      const t1 = await getTerminalText(page, s1);
      expect(t1).toContain('===SESSION_ONE===');

      await switchTab(page, s2);
      await waitForTerminalOutput(page, '===SESSION_TWO===', { sessionId: s2 });
      const t2 = await getTerminalText(page, s2);
      expect(t2).toContain('===SESSION_TWO===');

      await switchTab(page, s3);
      await waitForTerminalOutput(page, '===SESSION_THREE===', { sessionId: s3 });
      const t3 = await getTerminalText(page, s3);
      expect(t3).toContain('===SESSION_THREE===');
    }

    // Take informational screenshot
    try {
      await page.screenshot({ path: test.info().outputPath('rapid-tab-switch.png') });
    } catch { /* informational only */ }
  });

  test('recent session tabs stay hot across back-and-forth switches', async ({ page }) => {
    test.setTimeout(90000);

    const s1 = await createSession(page, 'node', ['-e',
      'process.stdout.write("===HOT_TAB_A===\\n"); setInterval(()=>{},60000)']);
    await waitForTerminalOutput(page, '===HOT_TAB_A===', { sessionId: s1 });

    const s2 = await createSession(page, 'node', ['-e',
      'process.stdout.write("===HOT_TAB_B===\\n"); setInterval(()=>{},60000)']);
    await waitForTerminalOutput(page, '===HOT_TAB_B===', { sessionId: s2 });

    const parked = await page.evaluate((sid) => {
      const s = window._ctmState.sessions.get(sid);
      return {
        hasTerm: !!s?.term,
        needsTerminal: !!s?.needsTerminal,
        hasXtermDom: !!s?.container?.querySelector('.xterm'),
      };
    }, s1);
    expect(parked).toEqual({ hasTerm: true, needsTerminal: false, hasXtermDom: true });

    await page.evaluate((sid) => activateTab(sid), s1);
    const immediate = await page.evaluate((sid) => {
      const s = window._ctmState.sessions.get(sid);
      const lines = [];
      if (s?.term) {
        const buf = s.term.buffer.active;
        for (let i = 0; i < buf.length; i++) {
          const line = buf.getLine(i);
          if (line) lines.push(line.translateToString(true));
        }
      }
      return {
        active: window._ctmState.activeTab === sid,
        hasTerm: !!s?.term,
        needsTerminal: !!s?.needsTerminal,
        hasOverlay: !!s?.container?.querySelector('.snapshot-loading-overlay'),
        text: lines.join('\n'),
      };
    }, s1);
    expect(immediate.active).toBe(true);
    expect(immediate.hasTerm).toBe(true);
    expect(immediate.needsTerminal).toBe(false);
    expect(immediate.hasOverlay).toBe(false);
    expect(immediate.text).toContain('===HOT_TAB_A===');
  });

  test('live tabs retain buffers while inactive renderer resources are released', async ({ page }) => {
    test.setTimeout(120000);

    const sids = [];
    for (let i = 0; i < 4; i++) {
      const label = `===HOT_PRUNE_${i}===`;
      const sid = await createSession(page, 'node', ['-e',
        `process.stdout.write("${label}\\n"); setInterval(()=>{},60000)`]);
      await waitForTerminalOutput(page, label, { sessionId: sid });
      sids.push(sid);
    }

    const cacheState = await page.evaluate((ids) => {
      window.__hotCacheTermRefs = Object.fromEntries(ids.map((sid) => [
        sid, window._ctmState.sessions.get(sid)?.term || null,
      ]));
      return ids.map((sid) => {
        const s = window._ctmState.sessions.get(sid);
        return {
          id: sid,
          hasTerm: !!s?.term,
          hasXtermDom: !!s?.container?.querySelector('.xterm'),
          needsTerminal: !!s?.needsTerminal,
          hasWebgl: !!s?._webglAddon,
        };
      });
    }, sids);

    expect(cacheState.every((entry) => entry.hasTerm && entry.hasXtermDom && !entry.needsTerminal), JSON.stringify(cacheState)).toBe(true);
    expect(cacheState.filter((entry) => entry.id !== sids[3]).every((entry) => !entry.hasWebgl), JSON.stringify(cacheState)).toBe(true);

    await switchTab(page, sids[0]);
    await waitForTerminalOutput(page, '===HOT_PRUNE_0===', { sessionId: sids[0] });
    const retained = await getTerminalText(page, sids[0]);
    const sameTerminal = await page.evaluate((sid) => (
      window._ctmState.sessions.get(sid)?.term === window.__hotCacheTermRefs?.[sid]
    ), sids[0]);
    expect(retained).toContain('===HOT_PRUNE_0===');
    expect(sameTerminal).toBe(true);
  });

  test('switching to running vs idle sessions both show content', async ({ page }) => {
    test.setTimeout(90000);

    // Running session: active counter
    const running = await createSession(page, 'node', [path.join(MOCK_DIR, 'long-counter.js')]);
    await waitForTerminalOutput(page, 'long-counter started');
    // "A few counts appeared" is the counter's own second line: wait for that line instead of
    // sampling the buffer after a fixed delay.
    await waitForTerminalOutput(page, 'COUNT:2');

    // Idle session: printed once, then waiting
    const idle = await createSession(page, 'node', ['-e',
      'process.stdout.write("===IDLE_SESSION===\\nWaiting for input...\\n"); process.stdin.resume()']);
    await waitForTerminalOutput(page, '===IDLE_SESSION===');

    // Switch to running
    await switchTab(page, running);
    await waitForTerminalOutput(page, 'COUNT:', { sessionId: running });
    const runText = await getTerminalText(page, running);
    expect(runText).toContain('COUNT:');

    // Switch to idle
    await switchTab(page, idle);
    await waitForTerminalOutput(page, '===IDLE_SESSION===', { sessionId: idle });
    const idleText = await getTerminalText(page, idle);
    expect(idleText).toContain('===IDLE_SESSION===');

    // Switch back to running — new counts should have arrived. Wait for the count the assertion
    // below reads (`maxCount > 3`) instead of reading the buffer after a fixed delay.
    await switchTab(page, running);
    await waitForTerminalOutput(page, 'COUNT:4', { sessionId: running });
    const runText2 = await getTerminalText(page, running);
    expect(runText2).toContain('COUNT:');
    // Verify counter progressed (not stuck at same value)
    const counts = runText2.match(/COUNT:(\d+)/g) || [];
    expect(counts.length).toBeGreaterThan(1);

    try {
      await page.screenshot({ path: test.info().outputPath('running-vs-idle.png') });
    } catch { /* informational */ }
  });

  test('tab switch shows content without blank flash (snapshot restore)', async ({ page }) => {
    test.setTimeout(90000);

    // Create session with lots of output
    const s1 = await createSession(page, 'node', [path.join(MOCK_DIR, 'ansi-grid.js')]);
    await waitForTerminalOutput(page, '===GRID_COMPLETE===');

    // Create second session
    const s2 = await createSession(page, 'node', ['-e',
      'process.stdout.write("===FILLER===\\n"); setInterval(()=>{},60000)']);
    await waitForTerminalOutput(page, '===FILLER===');

    // Switch back to s1 and measure how quickly content appears
    await switchTab(page, s1);

    // Check for content availability — should have cached snapshot
    const hasContent = await page.waitForFunction((sid) => {
      const s = window._ctmState?.sessions.get(sid);
      if (!s || !s.term) return false;
      const buf = s.term.buffer.active;
      for (let i = 0; i < buf.length; i++) {
        const line = buf.getLine(i);
        if (line && line.translateToString(true).includes('GRID')) return true;
      }
      return false;
    }, s1);
    expect(hasContent).toBeTruthy();

    // Also verify dimensions are sane
    const dims = await getTerminalDimensions(page, s1);
    expect(dims.cols).toBeGreaterThan(0);
    expect(dims.rows).toBeGreaterThan(0);
  });

  test('open and close queue panel does not break terminal', async ({ page }) => {
    test.setTimeout(90000);

    const s1 = await createSession(page, 'node', ['-e',
      'process.stdout.write("===QUEUE_TEST===\\n"); setInterval(()=>{},60000)']);
    await waitForTerminalOutput(page, '===QUEUE_TEST===');

    // Record dimensions before queue
    const dimsBefore = await getTerminalDimensions(page, s1);
    expect(dimsBefore.cols).toBeGreaterThan(0);

    // Open queue panel. The toggle defers its re-fit to the next frame (fitActiveTerminal), so
    // wait for the grid the checks below read to have reflowed, not for a fixed second.
    await page.evaluate(() => toggleQueuePanel());
    await page.waitForFunction(({ sid, beforeCols }) => {
      const panel = document.getElementById('queue-panel');
      const s = window._ctmState.sessions.get(sid);
      return panel?.style.display === 'flex' && !!s?.term && s.term.cols > 0 && s.term.cols < beforeCols;
    }, { sid: s1, beforeCols: dimsBefore.cols });

    // Terminal should still be visible and have content
    const textDuringQueue = await getTerminalText(page, s1);
    expect(textDuringQueue).toContain('===QUEUE_TEST===');

    // Terminal should have reflowed (smaller cols because queue takes space)
    const dimsDuringQueue = await getTerminalDimensions(page, s1);
    expect(dimsDuringQueue.cols).toBeGreaterThan(0);

    // Close queue panel: wait for the panel to be hidden (the fit back to the full width is the
    // poll below).
    await page.evaluate(() => toggleQueuePanel());
    await page.waitForFunction(() => document.getElementById('queue-panel')?.style.display === 'none');

    // Terminal should still have content
    const textAfterQueue = await getTerminalText(page, s1);
    expect(textAfterQueue).toContain('===QUEUE_TEST===');

    // Dimensions should return to original (or close)
    // The widen back is an owed fit settled by the output-quiet guard / correction loop
    // (bounded: TERMINAL_FIT_OWED_IDLE_MAX_HOLD_MS = 5 s), not synchronously with the panel close, so
    // poll the grid back to its pre-queue width instead of sampling once at +1 s.
    await expect.poll(
      async () => (await getTerminalDimensions(page, s1)).cols,
      { message: 'grid returns to its pre-queue width after the panel closes' },
    ).toBeGreaterThanOrEqual(dimsBefore.cols - 2);

    try {
      await page.screenshot({ path: test.info().outputPath('queue-toggle.png') });
    } catch { /* informational */ }
  });

  test('toggle queue while switching tabs preserves both panels', async ({ page }) => {
    test.setTimeout(120000);

    const s1 = await createSession(page, 'node', ['-e',
      'process.stdout.write("===TAB_QUEUE_A===\\n"); setInterval(()=>{},60000)']);
    await waitForTerminalOutput(page, '===TAB_QUEUE_A===');

    const s2 = await createSession(page, 'node', ['-e',
      'process.stdout.write("===TAB_QUEUE_B===\\n"); setInterval(()=>{},60000)']);
    await waitForTerminalOutput(page, '===TAB_QUEUE_B===');

    // Open queue while on s2 — wait for the panel's own open state, not a fixed delay.
    await page.evaluate(() => toggleQueuePanel());
    await page.waitForFunction(() => document.getElementById('queue-panel')?.style.display === 'flex');

    // Switch to s1 with queue open
    await switchTab(page, s1);
    await waitForTerminalOutput(page, '===TAB_QUEUE_A===', { sessionId: s1 });

    // Queue panel should still be visible
    const queueVisible = await page.evaluate(() => {
      return document.getElementById('queue-panel').style.display === 'flex';
    });
    expect(queueVisible).toBe(true);

    // Terminal should have content
    const t1 = await getTerminalText(page, s1);
    expect(t1).toContain('===TAB_QUEUE_A===');

    // Switch back to s2
    await switchTab(page, s2);
    await waitForTerminalOutput(page, '===TAB_QUEUE_B===', { sessionId: s2 });
    const t2 = await getTerminalText(page, s2);
    expect(t2).toContain('===TAB_QUEUE_B===');

    // Close queue — the terminal text read below is content the close must not disturb.
    await page.evaluate(() => toggleQueuePanel());
    await page.waitForFunction(() => document.getElementById('queue-panel')?.style.display === 'none');

    // Content still intact
    const t2after = await getTerminalText(page, s2);
    expect(t2after).toContain('===TAB_QUEUE_B===');
  });

  test('queue builder drafts stay scoped to the explicitly selected target session', async ({ page }) => {
    test.setTimeout(120000);

    const target = await createSession(page, 'node', ['-e',
      'process.stdout.write("===QUEUE_TARGET_MODELS===\\n"); setInterval(()=>{},60000)']);
    await waitForTerminalOutput(page, '===QUEUE_TARGET_MODELS===', { sessionId: target });

    const other = await createSession(page, 'node', ['-e',
      'process.stdout.write("===QUEUE_TARGET_MEMDA===\\n"); setInterval(()=>{},60000)']);
    await waitForTerminalOutput(page, '===QUEUE_TARGET_MEMDA===', { sessionId: other });

    await page.evaluate(() => toggleQueuePanel());
    await expect(page.locator('#queue-panel')).toBeVisible();

    await page.locator('#qp-session-select').selectOption(target);
    await waitForQpDraftSettled(page, target);
    await expect(page.locator('#qp-count')).toHaveText('0 items');

    const targetPrompt = 'models-session scoped queue prompt';
    await page.locator('#qp-inline-input').fill(targetPrompt);
    await page.locator('#qp-bottom button', { hasText: '+ Add' }).click();
    await expect(page.locator('#qp-items-list')).toContainText(targetPrompt);

    await switchTab(page, other);
    await expect.poll(() => page.locator('#qp-session-select').inputValue()).toBe(target);
    await expect(page.locator('#qp-items-list')).toContainText(targetPrompt);

    await page.locator('#qp-session-select').selectOption(other);
    await waitForQpDraftSettled(page, other);
    await expect(page.locator('#qp-count')).toHaveText('0 items');
    await expect(page.locator('#qp-items-list')).not.toContainText(targetPrompt);

    const otherPrompt = 'memda-session scoped queue prompt';
    await page.locator('#qp-inline-input').fill(otherPrompt);
    await page.locator('#qp-bottom button', { hasText: '+ Add' }).click();
    await expect(page.locator('#qp-items-list')).toContainText(otherPrompt);
    await expect(page.locator('#qp-items-list')).not.toContainText(targetPrompt);

    // The panel renders an added item immediately; the draft PUT lands later
    // (async, 503-retry on a busy server). Wait for the persisted state of BOTH
    // sessions instead of reading the server the instant the UI repaints.
    const loadDrafts = () => page.evaluate(async ({ target, other }) => {
      const token = window._ctmState.token;
      async function load(id) {
        const res = await fetch(`/api/queue-draft/${encodeURIComponent(id)}?token=${token}`);
        return res.json();
      }
      return { target: await load(target), other: await load(other) };
    }, { target, other });
    const texts = (draft) => (draft.items || []).map((item) => item.text);
    await expect.poll(async () => {
      const d = await loadDrafts();
      return texts(d.target).includes(targetPrompt) && texts(d.other).includes(otherPrompt);
    }).toBe(true);
    const drafts = await loadDrafts();
    expect(drafts.target.items.map((item) => item.text)).toContain(targetPrompt);
    expect(drafts.target.items.map((item) => item.text)).not.toContain(otherPrompt);
    expect(drafts.other.items.map((item) => item.text)).toContain(otherPrompt);
    expect(drafts.other.items.map((item) => item.text)).not.toContain(targetPrompt);
  });

  test('queue builder can move a pending item into the sent group without sending it', async ({ page }) => {
    test.setTimeout(90000);

    const sessionId = await createSession(page, 'node', ['-e',
      'process.stdout.write("===QUEUE_MARK_SENT_TARGET===\\n"); setInterval(()=>{},60000)']);
    await waitForTerminalOutput(page, '===QUEUE_MARK_SENT_TARGET===', { sessionId });

    await page.evaluate(() => toggleQueuePanel());
    await expect(page.locator('#queue-panel')).toBeVisible();
    await page.locator('#qp-session-select').selectOption(sessionId);
    await waitForQpDraftSettled(page, sessionId);
    await expect(page.locator('#qp-count')).toHaveText('0 items');
    await expect(page.locator('#qp-send-btn')).toBeDisabled();
    await expect(page.locator('#qp-send-wrap')).toHaveAttribute('title', 'Add a prompt before sending.');

    const prompt = 'mark this queue prompt as already handled without sending';
    await page.locator('#qp-inline-input').fill(prompt);
    await page.locator('#qp-bottom button', { hasText: '+ Add' }).click();
    await expect(page.locator('#qp-items-list .qp-item[data-qp-status="pending"]')).toHaveCount(1);
    await expect(page.locator('#qp-send-btn')).toBeEnabled();
    await expect(page.locator('#qp-send-wrap')).toHaveAttribute('title', '');

    await page.locator('#qp-items-list [data-qp-action="mark-sent"]').click();
    await expect(page.locator('#qp-count')).toHaveText('1 item (1 sent)');
    await expect(page.locator('#qp-items-list .qp-item[data-qp-status="sent"]')).toHaveCount(1);
    await expect(page.locator('#qp-items-list [data-qp-action="mark-sent"]')).toHaveCount(0);
    await expect(page.locator('#qp-send-btn')).toBeDisabled();
    await expect(page.locator('#qp-send-wrap')).toHaveAttribute('title', 'No pending queue items to send. Add a new prompt or re-send an item from the sent group.');

    await expect.poll(async () => page.evaluate(async (sid) => {
      const token = window._ctmState.token;
      const res = await fetch(`/api/queue-draft/${encodeURIComponent(sid)}`, { headers: { Authorization: `Bearer ${token}` } });
      const draft = await res.json();
      return draft.items?.[0]?.status || '';
    }, sessionId)).toBe('sent');

    const terminalText = await getTerminalText(page, sessionId);
    expect(terminalText).toContain('===QUEUE_MARK_SENT_TARGET===');
    expect(terminalText).not.toContain(prompt);
  });

  test('queue builder skips workflow matching for coding agents by default', async ({ page }) => {
    test.setTimeout(90000);
    let matchRequests = 0;
    await page.route('**/api/sessions/*/workflow-match', route => {
      matchRequests += 1;
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          action: 'auto', matched: true, workflowId: 'wf_fix', workflowName: 'Quick fix',
          confidence: 0.95, source: 'keyword', decisionId: 'disabled-policy',
        }),
      });
    });

    const sessionId = await createSession(page, 'node', [path.join(MOCK_DIR, 'interactive-echo.js')]);
    await waitForTerminalOutput(page, '===ECHO_READY===', { sessionId });
    await page.evaluate(() => toggleQueuePanel());
    await page.locator('#qp-session-select').selectOption(sessionId);
    // Bare `qpDraftLoading === false` only proves the global flag is down at
    // that instant: a later draft response for this session still replaces
    // qpItems and drops the `+ Add` item below. Use the per-session settled
    // wait so the add lands after this session's own draft load.
    await waitForQpDraftSettled(page, sessionId);
    const prompt = 'send directly without coding-agent workflow enrichment';
    await page.locator('#qp-inline-input').fill(prompt);
    await page.locator('#qp-bottom button', { hasText: '+ Add' }).click();
    await clickQueueSendAsCodingAgent(page, sessionId);

    await waitForTerminalOutput(page, 'OUTPUT: ' + prompt, { sessionId });
    expect(matchRequests).toBe(0);
    await expect(page.locator('#qp-items-list .qp-item[data-qp-status="sent"]')).toHaveCount(1);
  });

  test('queue builder confirms a workflow suggestion and routes it without PTY injection when opted in', async ({ page }) => {
    test.setTimeout(90000);
    let routedBody = null;
    await page.route('**/api/sessions/*/workflow-match', route => route.fulfill({
      status: 200, contentType: 'application/json', body: JSON.stringify({
        action: 'suggest', matched: true, workflowId: 'wf_fix', workflowName: 'Quick fix',
        confidence: 0.82, source: 'embedding', resolutions: [], decisionId: 'decision-1',
      }),
    }));
    await page.route('**/api/sessions/*/workflow-route', async route => {
      routedBody = route.request().postDataJSON();
      // The client retains the routed snapshot with
      // applyQueueStateSnapshot/syncQpItemsFromQueueState, both of which no-op
      // unless queue.sessionId equals the panel's current session. Echo the
      // request's own target id back instead of a placeholder so the routed
      // queue stays coherent with revision/items.
      const targetSessionId = decodeURIComponent(new URL(route.request().url()).pathname.split('/')[3] || '');
      return route.fulfill({ status: 202, contentType: 'application/json', body: JSON.stringify({
        action: 'queued', queue: { sessionId: targetSessionId, status: 'running', mode: 'auto', currentIndex: 0,
          revision: 1, items: [{ id: routedBody.queueItemId, title: 'Workflow: Quick fix', text: routedBody.prompt,
            type: 'inline', status: 'sending', metadata: { origin: 'ctm-workflow-router' } }] },
      }) });
    });

    const sessionId = await createSession(page, 'node', ['-e',
      'process.stdout.write("===WORKFLOW_ROUTE_TARGET===\\n"); setInterval(()=>{},60000)']);
    await waitForTerminalOutput(page, '===WORKFLOW_ROUTE_TARGET===', { sessionId });
    await page.evaluate(() => toggleQueuePanel());
    await page.locator('#qp-session-select').selectOption(sessionId);
    // Bare `qpDraftLoading === false` only proves the global flag is down at
    // that instant: a later draft response for this session still replaces
    // qpItems and drops the `+ Add` item below. Use the per-session settled
    // wait so the add lands after this session's own draft load.
    await waitForQpDraftSettled(page, sessionId);
    await enableCodingAgentWorkflowRouting(page);
    const prompt = 'fix the workflow-routed flaky test';
    await page.locator('#qp-inline-input').fill(prompt);
    await page.locator('#qp-bottom button', { hasText: '+ Add' }).click();
    await clickQueueSendAsCodingAgent(page, sessionId);
    const dialog = page.locator('dialog[open]');
    await expect(dialog).toContainText('Quick fix');
    await expect(dialog).toContainText('82% confidence');
    await dialog.getByRole('button', { name: 'Run workflow' }).click();
    await expect.poll(() => routedBody && routedBody.workflowId).toBe('wf_fix');
    expect(routedBody.confirmed).toBe(true);

    const terminalText = await getTerminalText(page, sessionId);
    expect(terminalText).not.toContain(prompt);
  });

  test('queue builder sends normally when optional workflow matching is unavailable', async ({ page }) => {
    test.setTimeout(90000);
    let matchRequests = 0;
    await page.route('**/api/sessions/*/workflow-match', route => {
      matchRequests += 1;
      return route.fulfill({
        status: 503,
        contentType: 'application/json',
        body: JSON.stringify({ error: 'Cancelled' }),
      });
    });

    const sessionId = await createSession(page, 'node', [path.join(MOCK_DIR, 'interactive-echo.js')]);
    await waitForTerminalOutput(page, '===ECHO_READY===', { sessionId });
    await page.evaluate(() => toggleQueuePanel());
    await page.locator('#qp-session-select').selectOption(sessionId);
    // Bare `qpDraftLoading === false` only proves the global flag is down at
    // that instant: a later draft response for this session still replaces
    // qpItems and drops the `+ Add` item below. Use the per-session settled
    // wait so the add lands after this session's own draft load.
    await waitForQpDraftSettled(page, sessionId);
    await enableCodingAgentWorkflowRouting(page);
    const prompt = 'send this prompt even when workflow matching is unavailable';
    await page.locator('#qp-inline-input').fill(prompt);
    await page.locator('#qp-bottom button', { hasText: '+ Add' }).click();
    await clickQueueSendAsCodingAgent(page, sessionId);

    await expect.poll(() => matchRequests).toBe(1);
    await waitForTerminalOutput(page, 'OUTPUT: ' + prompt, { sessionId });
    await expect(page.locator('#qp-items-list .qp-item[data-qp-status="sent"]')).toHaveCount(1);
  });

  test('queue builder does not fall back to PTY after workflow routing has been selected', async ({ page }) => {
    test.setTimeout(90000);
    let matchRequests = 0;
    let routeRequests = 0;
    await page.route('**/api/sessions/*/workflow-match', route => {
      matchRequests += 1;
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          action: 'auto', matched: true, workflowId: 'wf_fix', workflowName: 'Quick fix',
          confidence: 0.95, source: 'keyword', decisionId: 'decision-route-failure',
        }),
      });
    });
    await page.route('**/api/sessions/*/workflow-route', route => {
      routeRequests += 1;
      return route.fulfill({
        status: 503,
        contentType: 'application/json',
        body: JSON.stringify({ error: 'Workflow owner unavailable' }),
      });
    });

    const sessionId = await createSession(page, 'node', [path.join(MOCK_DIR, 'interactive-echo.js')]);
    await waitForTerminalOutput(page, '===ECHO_READY===', { sessionId });
    await page.evaluate(() => toggleQueuePanel());
    await page.locator('#qp-session-select').selectOption(sessionId);
    // Bare `qpDraftLoading === false` only proves the global flag is down at
    // that instant: a later draft response for this session still replaces
    // qpItems and drops the `+ Add` item below. Use the per-session settled
    // wait so the add lands after this session's own draft load.
    await waitForQpDraftSettled(page, sessionId);
    await enableCodingAgentWorkflowRouting(page);
    const prompt = 'do not duplicate a selected workflow through the terminal';
    await page.locator('#qp-inline-input').fill(prompt);
    await page.locator('#qp-bottom button', { hasText: '+ Add' }).click();
    await clickQueueSendAsCodingAgent(page, sessionId);

    await expect.poll(() => matchRequests).toBe(1);
    await expect.poll(() => routeRequests).toBe(1);
    // The shared cwd of the harness's node sessions can raise the unrelated "Another session is
    // editing files in this directory" toast beside this one; address this toast by its own text.
    await expect(page.locator('#toast-container .toast-msg', { hasText: 'Prompt not sent: Workflow owner unavailable' })).toHaveCount(1);
    await expect(page.locator('#qp-items-list .qp-item[data-qp-status="pending"]')).toHaveCount(1);
    await expect.poll(() => getTerminalText(page, sessionId)).not.toContain(prompt);
  });

  test('queue builder send next moves the delivered item into the sent group', async ({ page }) => {
    test.setTimeout(90000);

    const sessionId = await createSession(page, 'node', [path.join(MOCK_DIR, 'interactive-echo.js')]);
    await waitForTerminalOutput(page, '===ECHO_READY===', { sessionId });

    await page.evaluate(() => toggleQueuePanel());
    await expect(page.locator('#queue-panel')).toBeVisible();
    await page.locator('#qp-session-select').selectOption(sessionId);
    // Mutating before this session's async draft load settles would let the
    // load clear/replace qpItems right after the add below.
    await waitForQpDraftSettled(page, sessionId);
    await expect(page.locator('#qp-count')).toHaveText('0 items');

    const prompt = 'queue builder delivered prompt moves to sent group';
    await page.locator('#qp-inline-input').fill(prompt);
    await page.locator('#qp-bottom button', { hasText: '+ Add' }).click();
    await expect(page.locator('#qp-items-list .qp-item[data-qp-status="pending"]')).toHaveCount(1);
    await expect(page.locator('#qp-send-btn')).toHaveText('Send Next');

    await page.locator('#qp-send-btn').click();
    await waitForTerminalOutput(page, 'OUTPUT: ' + prompt, { sessionId });

    // renderQpItems() appends a freshness suffix to #qp-count (public/index.html:38528):
    // ' · refreshing' while an accepted-draft reconciliation is still in flight. That
    // suffix is independent of sent state, so pin the exact sent prefix and explicitly
    // sanction only the refreshing suffix — a degraded ' · saved view' or a stuck
    // ' · send already in progress' still fails.
    await expect(page.locator('#qp-count')).toHaveText(/^1 item \(1 sent\)(?: · refreshing)?$/);
    await expect(page.locator('#qp-items-list .qp-item[data-qp-status="pending"]')).toHaveCount(0);
    await expect(page.locator('#qp-items-list .qp-item[data-qp-status="sent"]')).toHaveCount(1);
    await expect(page.locator('#qp-send-btn')).toBeDisabled();

    await expect.poll(async () => page.evaluate(async (sid) => {
      const token = window._ctmState.token;
      const res = await fetch(`/api/queue-draft/${encodeURIComponent(sid)}`, { headers: { Authorization: `Bearer ${token}` } });
      const draft = await res.json();
      return draft.items?.[0]?.status || '';
    }, sessionId)).toBe('sent');
  });

  test('queue builder reconciles stale accepted draft from completed durable queue', async ({ page }) => {
    test.setTimeout(90000);

    const sessionId = await createSession(page, 'node', ['-e',
      'process.stdout.write("===STALE_QUEUE_LEDGER===\\n"); setInterval(()=>{},60000)']);
    await waitForTerminalOutput(page, '===STALE_QUEUE_LEDGER===', { sessionId });

    const queueItems = [
      { id: 'stale-ledger-a', type: 'inline', promptId: null, title: 'image fix', text: '[Image #1] fix the alignment and add a pic', images: [], status: 'sent' },
      { id: 'stale-ledger-b', type: 'inline', promptId: null, title: 'continue', text: 'continue', images: [], status: 'sent' },
    ];
    const staleDraftItems = [
      { ...queueItems[0], status: 'sending', statusUpdatedAt: Date.now() - 20000 },
      { ...queueItems[1], status: 'queued', statusUpdatedAt: Date.now() - 20000 },
    ];

    await page.evaluate(async ({ sid, items }) => {
      const token = window._ctmState.token;
      const res = await fetch(`/api/queue-draft/${encodeURIComponent(sid)}?token=${token}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ items, mode: 'manual', savedAt: Date.now() - 20000 }),
      });
      if (!res.ok) throw new Error('failed to seed queue draft');
    }, { sid: sessionId, items: staleDraftItems });

    // Prompt queues are in the core domain after the schema split. Seed the live
    // server's actual durable store, rather than the retired base-db copy.
    const dbPath = path.join(getServerInfo().dataDir, 'core.db');
    const ctmDb = new Database(dbPath);
    try {
      ctmDb.prepare(`
        INSERT INTO prompt_queues (ctm_session_id, mode, status, current_index, idle_timeout_ms, items, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, datetime('now'))
        ON CONFLICT(ctm_session_id) DO UPDATE SET
          mode = excluded.mode,
          status = excluded.status,
          current_index = excluded.current_index,
          idle_timeout_ms = excluded.idle_timeout_ms,
          items = excluded.items,
          updated_at = excluded.updated_at
      `).run(sessionId, 'manual', 'done', 1, 10000, JSON.stringify(queueItems));
    } finally {
      ctmDb.close();
    }

    await page.evaluate(() => {
      if (!window._ctmState.queuePanelOpen) toggleQueuePanel();
    });
    await expect(page.locator('#queue-panel')).toBeVisible();
    await page.locator('#qp-session-select').selectOption(sessionId);
    // No explicit reload here: the seeds above broadcast a `data-changed`/`queue-draft`
    // echo carrying this session's id, and the echo is keyed on the session it names
    // (not on the panel select), so the panel-open / select paths revalidate the draft
    // it marked stale. This test is the render-level proof.
    // Barrier 1: this session's async draft load has settled (loadQpDraftForSession,
    // public/index.html:37404) — the idiom the rest of this file uses.
    await waitForQpDraftSettled(page, sessionId);

    // Barrier 2, and the actual defect: the panel does NOT stop at the draft fetch.
    // loadQpDraftForSession paints the draft snapshot and then re-reads the durable queue
    // (syncQpDraftWithServerQueue, public/index.html:37465 -> GET /api/queues/<sid>, :37548),
    // and only that read rewrites the stale 'sending'/'queued' draft statuses to 'sent'
    // (syncQpItemsFromQueueState, :38829). Until it lands, #qp-count legitimately renders the
    // un-reconciled "2 items (2 queued)" — exactly what the night run saw: "Loading draft..." for
    // 6 polls (~3.9 s, the draft read itself), then "2 items (2 queued)" until Playwright's 5 s
    // default expect verdict expired, ~1 s before the reconciliation could land. Reproduced
    // deterministically by delaying the two reads 3.0 s / 2.5 s (route.continue + timer): same
    // failure text, "Loading draft..." ×7 then "2 items (2 queued)" ×2 at the 5 s verdict, and
    // with this barrier in place the same latency passes. So wait on the settled value with no
    // deadline of its own — for Playwright the per-test timeout is the hang guard — and then
    // pin it. Polling is interval-based on purpose: the default rAF polling is the host's frame
    // rate (see the rAF-polling finding in active-sidebar-divider.spec.js), which is the one clock a loaded
    // host cannot keep.
    await page.waitForFunction((id) => {
      const el = document.getElementById('qp-count');
      if (!el || typeof qpCurrentSession === 'undefined' || qpCurrentSession !== id) return false;
      return /^2 items \(2 sent\)$/.test(el.textContent || '');
    }, sessionId, { polling: 100 });

    await expect(page.locator('#qp-count')).toHaveText('2 items (2 sent)');
    await expect(page.locator('#qp-items-list .qp-item[data-qp-status="sent"]')).toHaveCount(2);
    await expect(page.locator('#qp-items-list .qp-item[data-qp-status="sending"]')).toHaveCount(0);
    await expect(page.locator('#qp-items-list .qp-item[data-qp-status="queued"]')).toHaveCount(0);
    await expect(page.locator('#qp-send-btn')).toBeDisabled();

    // The reconciled statuses are persisted by a debounced save (qpScheduleAgentDraftSave,
    // public/index.html:38856), so this read-back is a second async chain behind the first. Its
    // verdict was a fixed 8 s — shorter than this test's own 90 s hang guard — so bound it by the
    // hang guard instead.
    await expect.poll(async () => page.evaluate(async (sid) => {
      const token = window._ctmState.token;
      const res = await fetch(`/api/queue-draft/${encodeURIComponent(sid)}`, { headers: { Authorization: `Bearer ${token}` } });
      const draft = await res.json();
      return (draft.items || []).map(i => i.status).join(',');
    }, sessionId), { timeout: test.info().timeout }).toBe('sent,sent');
  });

  test('queue builder reconcile read arms no client timeout, so a slow durable-queue read still reconciles', async ({ page }) => {
    test.setTimeout(90000);

    const sessionId = await createSession(page, 'node', ['-e',
      'process.stdout.write("===SLOW_QUEUE_READ===\\n"); setInterval(()=>{},60000)']);
    await waitForTerminalOutput(page, '===SLOW_QUEUE_READ===', { sessionId });

    const queueItems = [
      { id: 'slow-read-a', type: 'inline', promptId: null, title: 'image fix', text: '[Image #1] fix the alignment and add a pic', images: [], status: 'sent' },
      { id: 'slow-read-b', type: 'inline', promptId: null, title: 'continue', text: 'continue', images: [], status: 'sent' },
    ];
    const staleDraftItems = [
      { ...queueItems[0], status: 'sending', statusUpdatedAt: Date.now() - 20000 },
      { ...queueItems[1], status: 'queued', statusUpdatedAt: Date.now() - 20000 },
    ];

    await page.evaluate(async ({ sid, items }) => {
      const token = window._ctmState.token;
      const res = await fetch(`/api/queue-draft/${encodeURIComponent(sid)}?token=${token}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ items, mode: 'manual', savedAt: Date.now() - 20000 }),
      });
      if (!res.ok) throw new Error('failed to seed queue draft');
    }, { sid: sessionId, items: staleDraftItems });

    // Prompt queues are in the core domain after the schema split. Seed the live
    // server's actual durable store, rather than the retired base-db copy.
    const dbPath = path.join(getServerInfo().dataDir, 'core.db');
    const ctmDb = new Database(dbPath);
    try {
      ctmDb.prepare(`
        INSERT INTO prompt_queues (ctm_session_id, mode, status, current_index, idle_timeout_ms, items, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, datetime('now'))
        ON CONFLICT(ctm_session_id) DO UPDATE SET
          mode = excluded.mode,
          status = excluded.status,
          current_index = excluded.current_index,
          idle_timeout_ms = excluded.idle_timeout_ms,
          items = excluded.items,
          updated_at = excluded.updated_at
      `).run(sessionId, 'manual', 'done', 1, 10000, JSON.stringify(queueItems));
    } finally {
      ctmDb.close();
    }

    await page.evaluate(() => {
      if (!window._ctmState.queuePanelOpen) toggleQueuePanel();
    });
    await expect(page.locator('#queue-panel')).toBeVisible();
    await page.locator('#qp-session-select').selectOption(sessionId);
    // The durable-queue read used to carry AbortSignal.timeout(4000) with nothing retrying
    // after the abort, so a read slower than 4 s left the stale draft un-reconciled (measured: a
    // 4.5 s delay hung 3/3). Clock-free proof: record every AbortSignal.timeout armed from
    // syncQpDraftWithServerQueue itself, hold the GET (a peer that has not answered yet), assert none was
    // armed once the request is on the wire, then release it and require the reconcile.
    await page.evaluate(() => {
      window.__qpReconcileTimeouts = [];
      const original = AbortSignal.timeout.bind(AbortSignal);
      AbortSignal.timeout = (ms) => {
        // Frame 0 is "Error", frame 1 this wrapper, frame 2 the direct caller. Async frames further
        // down also name syncQpDraftWithServerQueue (its awaited verify/retry reads), so match only
        // a timeout the reconcile function itself arms.
        const caller = (new Error().stack || '').split('\n')[2] || '';
        if (/\bsyncQpDraftWithServerQueue\b/.test(caller)) window.__qpReconcileTimeouts.push(ms);
        return original(ms);
      };
    });
    const queueReadPattern = new RegExp('/api/queues/' + encodeURIComponent(sessionId) + '(\\?|$)');
    let releaseQueueRead;
    const queueReadHeld = new Promise((resolve) => { releaseQueueRead = resolve; });
    await page.route(queueReadPattern, async (route) => {
      if (route.request().method() === 'GET') await queueReadHeld;
      try { await route.continue(); } catch { /* expected: the page navigated or closed before continue */ }
    });
    const queueReadSent = page.waitForRequest((req) => req.method() === 'GET' && queueReadPattern.test(req.url()));
    // The new session became the active tab before the seeds above, and the client loads the
    // active session's draft on activation -- so that load can read the empty pre-seed draft
    // and run its one durable-queue reconcile against nothing, after which neither the panel
    // open nor this selectOption reloads (the session is already qpCurrentSession). Load the
    // seeded draft explicitly, the call a session switch makes, so the scenario under test is
    // "a stale accepted draft loads" rather than a race with the activation load.
    // Start the load without awaiting it: it awaits the held GET, which is released only below.
    await page.evaluate((id) => { void loadQpDraftForSession(id); }, sessionId);
    await queueReadSent;
    expect(await page.evaluate(() => window.__qpReconcileTimeouts)).toEqual([]);
    releaseQueueRead();
    // Barrier 1: this session's async draft load has settled (loadQpDraftForSession,
    // public/index.html:37404) — the idiom the rest of this file uses.
    await waitForQpDraftSettled(page, sessionId);

    // Barrier 2, and the actual defect: the panel does NOT stop at the draft fetch.
    // loadQpDraftForSession paints the draft snapshot and then re-reads the durable queue
    // (syncQpDraftWithServerQueue, public/index.html:37465 -> GET /api/queues/<sid>, :37548),
    // and only that read rewrites the stale 'sending'/'queued' draft statuses to 'sent'
    // (syncQpItemsFromQueueState, :38829). Until it lands, #qp-count legitimately renders the
    // un-reconciled "2 items (2 queued)" — exactly what the night run saw: "Loading draft..." for
    // 6 polls (~3.9 s, the draft read itself), then "2 items (2 queued)" until Playwright's 5 s
    // default expect verdict expired, ~1 s before the reconciliation could land. Reproduced
    // deterministically by delaying the two reads 3.0 s / 2.5 s (route.continue + timer): same
    // failure text, "Loading draft..." ×7 then "2 items (2 queued)" ×2 at the 5 s verdict, and
    // with this barrier in place the same latency passes. So wait on the settled value with no
    // deadline of its own — for Playwright the per-test timeout is the hang guard — and then
    // pin it. Polling is interval-based on purpose: the default rAF polling is the host's frame
    // rate (see the rAF-polling finding in active-sidebar-divider.spec.js), which is the one clock a loaded
    // host cannot keep.
    await page.waitForFunction((id) => {
      const el = document.getElementById('qp-count');
      if (!el || typeof qpCurrentSession === 'undefined' || qpCurrentSession !== id) return false;
      return /^2 items \(2 sent\)$/.test(el.textContent || '');
    }, sessionId, { polling: 100 });

    await expect(page.locator('#qp-count')).toHaveText('2 items (2 sent)');
    await expect(page.locator('#qp-items-list .qp-item[data-qp-status="sent"]')).toHaveCount(2);
    await expect(page.locator('#qp-items-list .qp-item[data-qp-status="sending"]')).toHaveCount(0);
    await expect(page.locator('#qp-items-list .qp-item[data-qp-status="queued"]')).toHaveCount(0);
    await expect(page.locator('#qp-send-btn')).toBeDisabled();

    // The reconciled statuses are persisted by a debounced save (qpScheduleAgentDraftSave,
    // public/index.html:38856), so this read-back is a second async chain behind the first. Its
    // verdict was a fixed 8 s — shorter than this test's own 90 s hang guard — so bound it by the
    // hang guard instead.
    await expect.poll(async () => page.evaluate(async (sid) => {
      const token = window._ctmState.token;
      const res = await fetch(`/api/queue-draft/${encodeURIComponent(sid)}`, { headers: { Authorization: `Bearer ${token}` } });
      const draft = await res.json();
      return (draft.items || []).map(i => i.status).join(',');
    }, sessionId), { timeout: test.info().timeout }).toBe('sent,sent');
  });

  test('queue builder persists sent state when a sibling item has a failed attachment', async ({ page }) => {
    // Regression: a single item with an unready (failed/uploading) attachment made
    // saveQpDraft() bail out via its global qpFirstUnreadyAttachment guard, so a
    // freshly-sent item showed as "sent" in the live UI but was never persisted —
    // after a restart it reloaded from the draft as pending ("came out as next
    // message again"). Status persistence must not be coupled to a sibling's
    // attachment readiness.
    test.setTimeout(90000);

    const sessionId = await createSession(page, 'node', ['-e',
      'process.stdout.write("===QUEUE_FAILED_ATTACH===\\n"); setInterval(()=>{},60000)']);
    await waitForTerminalOutput(page, '===QUEUE_FAILED_ATTACH===', { sessionId });

    await page.evaluate(() => toggleQueuePanel());
    await expect(page.locator('#queue-panel')).toBeVisible();
    await page.locator('#qp-session-select').selectOption(sessionId);
    // Let this session's draft load settle before seeding items: the async load
    // replaces qpItems, so a mutation issued while it is in flight is lost.
    await waitForQpDraftSettled(page, sessionId);
    await expect(page.locator('#qp-count')).toHaveText('0 items');

    // Item A — the one we mark sent. It has no attachment of its own.
    const promptA = 'sent state must survive a sibling failed attachment';
    await page.locator('#qp-inline-input').fill(promptA);
    await page.locator('#qp-bottom button', { hasText: '+ Add' }).click();
    await expect(page.locator('#qp-items-list .qp-item[data-qp-status="pending"]')).toHaveCount(1);

    // Item B — reproduce the state a real paste leaves when the upload to
    // /api/mobile/attachments/upload fails: an image stuck at uploadStatus:'failed'.
    // This previously poisoned every subsequent saveQpDraft for the session.
    await page.evaluate(() => {
      qpItems.push({
        id: qpCreateItemId(), type: 'inline', promptId: null,
        title: 'item with failed image', text: 'item with failed image',
        status: 'pending', statusUpdatedAt: Date.now(),
        images: [{ label: '[Image #1]', filename: 'broken.png', uploadStatus: 'failed', uploadError: 'mock failure' }],
      });
      renderQpItems();
    });
    await expect(page.locator('#qp-items-list .qp-item')).toHaveCount(2);

    // Mark item A sent through the real control (first pending row is item A).
    await page.locator('#qp-items-list .qp-item[data-qp-status="pending"] [data-qp-action="mark-sent"]').first().click();
    await expect(page.locator('#qp-items-list .qp-item[data-qp-status="sent"]')).toHaveCount(1);

    // The sent state must be persisted to the draft (what a restart reloads from).
    await expect.poll(async () => page.evaluate(async (sid) => {
      const token = window._ctmState.token;
      const res = await fetch(`/api/queue-draft/${encodeURIComponent(sid)}`, { headers: { Authorization: `Bearer ${token}` } });
      const draft = await res.json();
      const item = (draft.items || []).find((i) => i.text === 'sent state must survive a sibling failed attachment');
      return item ? item.status : 'MISSING';
    }, sessionId)).toBe('sent');
  });

  test('session list re-render reuses unchanged rows (no hover flash)', async ({ page }) => {
    // Regression: in "by activity" sort mode renderSessionList fires on every agent
    // output frame, and the old path did `list.textContent = '' + insertAdjacentHTML`
    // — destroying and recreating EVERY row ~10x/sec. The row under the cursor was
    // torn down and rebuilt, so its :hover state blinked (the session name under the
    // cursor flashed). The fix reconciles by key and only rebuilds rows
    // whose HTML actually changed, leaving unchanged rows' DOM nodes (and :hover)
    // intact. We assert node identity survives a re-render by tagging a node with a
    // JS property that only persists if the SAME element is reused.
    test.setTimeout(90000);

    const sessionId = await createSession(page, 'node', ['-e',
      'process.stdout.write("===FLASH_PROBE===\\n"); setInterval(()=>{},60000)']);
    await waitForTerminalOutput(page, '===FLASH_PROBE===', { sessionId });

    // Force "by activity" sort (the mode that re-renders on every output frame) and
    // make sure the row exists.
    await page.evaluate(() => setActiveSort('by_activity'));
    const row = page.locator(`#session-list .session-item[data-session-id="${sessionId}"]`);
    await expect(row).toHaveCount(1);

    // Tag the live DOM node with a property the renderer never sets (a recreated
    // node would not carry it) and drive the exact operation the streaming path
    // triggers: a forced re-render, eight times to mirror the ~10x/sec churn that
    // caused the visible blink. Tag and re-render share ONE evaluate with no
    // await between them; a separate round trip let the row's own content (age label,
    // badge) change legitimately on a loaded host, so the first render rebuilt it.
    const probe = await page.evaluate((sid) => {
      const sel = `#session-list .session-item[data-session-id="${sid}"]`;
      // Warm-up: bring the DOM in step with current state (a status flip since the
      // last render is a legitimate rebuild), then tag, all synchronously.
      renderSessionList(true);
      const tagged = document.querySelector(sel);
      tagged.__flashProbe = 'KEEP';
      const htmlBefore = tagged.outerHTML;
      for (let i = 0; i < 8; i++) renderSessionList(true);
      const el = document.querySelector(sel);
      return { survived: !!(el && el.__flashProbe === 'KEEP'), htmlBefore, htmlAfter: el ? el.outerHTML : null };
    }, sessionId);
    expect(
      probe.survived,
      probe.htmlBefore === probe.htmlAfter
        ? 'row node was recreated although its HTML did not change'
        : `row HTML changed across the renders:\nBEFORE: ${probe.htmlBefore}\nAFTER: ${probe.htmlAfter}`,
    ).toBe(true);

    // Sanity: the row is still present and correctly bound after the reconcile.
    await expect(row).toHaveCount(1);
  });

  test('queue builder ignores stale draft loads after rapid target changes', async ({ page }) => {
    test.setTimeout(120000);

    const target = await createSession(page, 'node', ['-e',
      'process.stdout.write("===QUEUE_STALE_TARGET===\\n"); setInterval(()=>{},60000)']);
    await waitForTerminalOutput(page, '===QUEUE_STALE_TARGET===', { sessionId: target });

    const other = await createSession(page, 'node', ['-e',
      'process.stdout.write("===QUEUE_STALE_OTHER===\\n"); setInterval(()=>{},60000)']);
    await waitForTerminalOutput(page, '===QUEUE_STALE_OTHER===', { sessionId: other });

    // Gate the target session's draft response behind a manually-released
    // promise (instead of a fixed delay) so the test can deterministically
    // switch away to `other` BEFORE the target's response lands, then release
    // it on its own terms and prove the now-stale response gets ignored.
    let releaseTargetDraft = null;
    await page.route((routeUrl) => routeUrl.pathname.startsWith('/api/queue-draft/'), async (route) => {
      const request = route.request();
      const sid = decodeURIComponent(new URL(request.url()).pathname.split('/').pop() || '');
      if (request.method() === 'GET') {
        if (sid === target) await new Promise((resolve) => { releaseTargetDraft = resolve; });
        const body = sid === target
          ? { mode: 'manual', items: [{ type: 'inline', title: 'stale', text: 'stale target draft', status: 'pending' }] }
          : { mode: 'manual', items: [] };
        await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(body) });
        return;
      }
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ok: true }) });
    });

    await page.evaluate(() => toggleQueuePanel());
    await expect(page.locator('#queue-panel')).toBeVisible();

    await page.locator('#qp-session-select').selectOption(target);
    await expect(page.locator('#qp-items-list')).toContainText('Loading this session queue');
    // The loading label is painted when loadQpDraftForSession raises qpDraftLoading,
    // which happens BEFORE the load issues its owner-verification request and the
    // gated GET. Prove the target's request is actually held in flight before
    // switching away: switching earlier leaves no held request to release, so the
    // stale-response proof below would be vacuous.
    await expect.poll(() => typeof releaseTargetDraft === 'function').toBe(true);
    await page.locator('#qp-session-select').selectOption(other);
    // Release the held target response only once the *other* session has fully
    // settled (it is the current target, not loading, and its own load landed).
    // A bare inputValue check can pass while other is still loading, which would
    // let target's stale response land mid-load instead of after it.
    await waitForQpDraftSettled(page, other);
    await expect(page.locator('#qp-count')).toHaveText('0 items');

    releaseTargetDraft();
    releaseTargetDraft = null;

    await expect.poll(() => page.locator('#qp-session-select').inputValue()).toBe(other);
    await expect(page.locator('#qp-items-list')).not.toContainText('stale target draft');
    await expect(page.locator('#qp-count')).toHaveText('0 items');
  });

  test('switch to special panel and back preserves terminal', async ({ page }) => {
    test.setTimeout(90000);

    const s1 = await createSession(page, 'node', ['-e',
      'process.stdout.write("===PANEL_TEST===\\n"); setInterval(()=>{},60000)']);
    await waitForTerminalOutput(page, '===PANEL_TEST===');

    // Switch to rules panel — wait for the surface switch the assertion below reads.
    await page.evaluate(() => activateTab('rules'));
    await page.waitForFunction(() => window._ctmState.activeTab === 'rules'
      && !!document.getElementById('rules-panel')?.classList.contains('active'));

    // Verify rules panel is active
    const rulesActive = await page.evaluate(() => {
      return document.getElementById('rules-panel').classList.contains('active');
    });
    expect(rulesActive).toBe(true);

    // Switch back to session
    await switchTab(page, s1);
    await waitForTerminalOutput(page, '===PANEL_TEST===', { sessionId: s1 });
    const text = await getTerminalText(page, s1);
    expect(text).toContain('===PANEL_TEST===');

    // Dimensions should be valid
    const dims = await getTerminalDimensions(page, s1);
    expect(dims.cols).toBeGreaterThan(0);
    expect(dims.rows).toBeGreaterThan(0);
  });

  test('switch between special panels without creating sessions', async ({ page }) => {
    test.setTimeout(60000);

    const errors = collectConsoleErrors(page);

    // Switch between several special panels rapidly. Each switch is an ordered event: wait for
    // the panel it activated instead of spacing the switches with a delay.
    const panels = ['rules', 'insights', 'permissions'];
    const waitForPanelActive = (panel) => page.waitForFunction((p) => window._ctmState.activeTab === p
      && !!document.getElementById(`${p}-panel`)?.classList.contains('active'), panel);
    for (const panel of panels) {
      await page.evaluate((p) => activateTab(p), panel);
      await waitForPanelActive(panel);
    }

    // Go back through them
    for (const panel of panels.reverse()) {
      await page.evaluate((p) => activateTab(p), panel);
      await waitForPanelActive(panel);
    }

    // Filter out expected noise: WebGL warnings and 404s from dev server missing data
    const realErrors = errors.filter(e =>
      e.type === 'error' &&
      !e.text.includes('GL_') &&
      !e.text.includes('WebGL') &&
      !e.text.includes('SwiftShader') &&
      !e.text.includes('ANGLE') &&
      !e.text.includes('Failed to load resource') &&
      !e.text.includes('404')
    );

    if (realErrors.length > 0) {
      console.log('Console errors during panel switch:', JSON.stringify(realErrors.slice(0, 5)));
    }
    expect(realErrors.length).toBe(0);
  });

  test('bottom row is not clipped after tab switch', async ({ page }) => {
    test.setTimeout(90000);

    const s1 = await createSession(page, 'node', [path.join(MOCK_DIR, 'ansi-grid.js')]);
    await waitForTerminalOutput(page, '===GRID_COMPLETE===');

    const s2 = await createSession(page, 'node', ['-e',
      'process.stdout.write("===DUMMY===\\n"); setInterval(()=>{},60000)']);
    await waitForTerminalOutput(page, '===DUMMY===');

    // Switch back to s1. The switch's geometry correction (fit + row reconciliation) is an
    // event: wait for the pane box the check below measures to stop moving, instead of sampling
    // it after a fixed 2 s.
    await switchTab(page, s1);
    await page.waitForFunction((sid) => {
      const s = window._ctmState.sessions.get(sid);
      const xtermEl = document.querySelector(`[id="term-${sid}"] .xterm`);
      const screenEl = document.querySelector(`[id="term-${sid}"] .xterm-screen`);
      if (!s?.term || !xtermEl || !screenEl || s._terminalFitOwed) return false;
      const signature = [
        Math.round(xtermEl.getBoundingClientRect().height),
        Math.round(screenEl.getBoundingClientRect().height),
        s.term.cols,
        s.term.rows,
      ].join(':');
      const settled = window.__bottomRowProbeSignature === signature;
      window.__bottomRowProbeSignature = signature;
      return settled;
    }, s1, { polling: 100 });

    const clip = await checkBottomRowClipping(page, s1);
    expect(clip).toBeTruthy();
    expect(clip.isClipped).toBe(false);
    // Overflow should be 0 or at most 1px (subpixel rounding)
    expect(clip.overflow).toBeLessThanOrEqual(1);
  });

  test('no console errors from queue open/close cycles', async ({ page }) => {
    test.setTimeout(90000);

    const s1 = await createSession(page, 'node', ['-e',
      'process.stdout.write("===QC_TEST===\\n"); setInterval(()=>{},60000)']);
    await waitForTerminalOutput(page, '===QC_TEST===');

    const errors = collectConsoleErrors(page);
    // Opening the queue panel reads GET /api/models/health, which the hermetic harness
    // (no real Memda) answers 503; the same harness also 503s
    // GET /api/memda/prompt-purge/legacy-migration. The browser logs one generic "Failed to load
    // resource" console error per such response, so excuse exactly as many generic 503 console
    // errors as there were 503 responses on these two paths. Anything else stays a failure.
    const EXCUSED_503_PATHS = ['/api/models/health', '/api/memda/prompt-purge/legacy-migration'];
    const failedResponses = [];
    let excused503Responses = 0;
    page.on('response', (res) => {
      const pathname = new URL(res.url()).pathname;
      if (res.status() >= 400) failedResponses.push(`${res.status()} ${res.request().method()} ${pathname}`);
      if (res.status() === 503 && EXCUSED_503_PATHS.includes(pathname)) excused503Responses += 1;
    });

    // Rapidly toggle queue 5 times. Each open starts the panel's own async work (the prompt-list
    // load): wait for the panel state and that load instead of spacing the toggles with a delay.
    for (let i = 0; i < 5; i++) {
      const opened = await page.evaluate(() => {
        toggleQueuePanel();
        return window._ctmState.queuePanelOpen === true;
      });
      await page.waitForFunction((expectOpen) => {
        const panel = document.getElementById('queue-panel');
        if (!panel || (panel.style.display === 'flex') !== expectOpen) return false;
        return !expectOpen || (qpPromptsInFlight === null && (qpPromptsLoaded || qpPromptsLoadFailed));
      }, opened);
    }

    // Filter noise
    let excused503 = excused503Responses;
    const realErrors = errors.filter(e =>
      e.type === 'error' &&
      !e.text.includes('GL_') &&
      !e.text.includes('WebGL') &&
      !e.text.includes('SwiftShader') &&
      !e.text.includes('ANGLE')
    ).filter((e) => {
      if (excused503 > 0 && /^Failed to load resource: the server responded with a status of 503/.test(e.text)) {
        excused503 -= 1;
        return false;
      }
      return true;
    });

    if (realErrors.length > 0) {
      console.log('Queue toggle errors:', JSON.stringify(realErrors.slice(0, 5)), 'failed responses:', JSON.stringify(failedResponses));
    }
    expect(realErrors.length).toBe(0);
  });

  test('tab switch during active output does not lose data', async ({ page }) => {
    test.setTimeout(120000);

    // Session with continuous output
    const counter = await createSession(page, 'node', [path.join(MOCK_DIR, 'long-counter.js')]);
    await waitForTerminalOutput(page, 'long-counter started');
    await waitForTerminalOutput(page, 'COUNT:1');

    // Create idle session
    const idle = await createSession(page, 'node', ['-e',
      'process.stdout.write("===IDLE===\\n"); process.stdin.resume()']);
    await waitForTerminalOutput(page, '===IDLE===');

    // Switch away, then back. A hidden session emits NO frames ("not viewed =>
    // ZERO frames"; see state-sync-bg-throttle.spec.js), so nothing is observable on the client
    // while the counter's tab is away — the counts produced in that window reach the terminal
    // with the keyframe the tab gets on regaining view. Trigger that later ordered event (return
    // to the tab) and wait for the buffer state the assertions below read (barrier), instead
    // of sampling the buffer after fixed delays.
    await switchTab(page, idle);
    await switchTab(page, counter);
    await waitForTerminalOutput(page, 'COUNT:4', { sessionId: counter });

    // Verify we have recent counts (output wasn't lost during tab-away)
    const text = await getTerminalText(page, counter);
    const counts = (text.match(/COUNT:(\d+)/g) || []).map(m => parseInt(m.split(':')[1]));
    expect(counts.length).toBeGreaterThan(2);

    // Counts should include values > 3 (proving output continued while away)
    const maxCount = Math.max(...counts);
    expect(maxCount).toBeGreaterThan(3);
  });
});

// Queue/tray recovery through the real UI. The existing
// 'queue builder send next moves the delivered item into the sent group' case above is the golden
// qualification for the happy path (real server, real PTY) and is deliberately not duplicated here;
// these cases drive the controlled refusal fixture in front of it.
test.describe('Queue delivery recovery', () => {
  const errorsByPage = new WeakMap();
  test.beforeEach(async ({ page }) => {
    const errors = collectConsoleErrors(page);
    page.on('pageerror', error => errors.push({ type: 'pageerror', text: error.message }));
    errorsByPage.set(page, errors);
    await openCTM(page);
  });

  test.afterEach(async ({ page }) => {
    // The wrapped `window.send` must never outlive the case that installed it. The page is usually
    // already gone by now, in which case the wrapper died with it.
    try { await restoreQueueRecoverySend(page); } catch { /* page already closed */ }
  });

  test('queue recovery: explicit Resend sends exactly one fresh attempt after a certified no-effect refusal', async ({ page }) => {
    test.setTimeout(120000);

    const consoleErrors = errorsByPage.get(page);
    const sessionId = await createSession(page, 'node', [path.join(MOCK_DIR, 'interactive-echo.js')]);
    await waitForTerminalOutput(page, '===ECHO_READY===', { sessionId });

    await installQueueRecoveryFixture(page, RECOVERY_RESEND_VERDICT);
    await seedQueueRecoveryItem(page, sessionId);

    await page.locator('#qp-send-btn').click();

    // The refusal was consumed by the fixture: it is the only frame that exists, and it never
    // reached the server.
    const first = await waitForFirstQueueRecoveryFrame(page);
    expect(first.data).toBe(QUEUE_RECOVERY_PROMPT);
    expect(first.source).toBe('queue-panel');

    const refusedRow = page.locator(`#prompt-submission-${first.clientMessageId}`);
    await expect(refusedRow).toBeVisible();
    await expect(refusedRow).toContainText(RECOVERY_RESEND_VERDICT.message);
    // `resend` is an explicit NEW attempt: the same-ID Retry affordance would be unusable here, so
    // the tray must not offer it.
    await expect(refusedRow.locator('button', { hasText: 'Resend' })).toHaveCount(1);
    await expect(refusedRow.locator('button', { hasText: 'Retry' })).toHaveCount(0);

    // The queue item is back to pending with its exact text, and carries what the server granted.
    await expect(page.locator('#qp-items-list .qp-item[data-qp-status="pending"]')).toHaveCount(1);
    await expect(page.locator('#qp-items-list .qp-item div[title]')).toHaveAttribute('title', QUEUE_RECOVERY_PROMPT);
    let items = await readQueueItems(page);
    expect(items).toHaveLength(1);
    expect(items[0].text).toBe(QUEUE_RECOVERY_PROMPT);
    expect(items[0].clientMessageId).toBe(first.clientMessageId);
    expect(items[0].recoveryAction).toBe('resend');
    expect(items[0].recoveryReason).toBe(RECOVERY_RESEND_VERDICT.reason);
    // The panel appends ' · refreshing' while an accepted-draft reconciliation is in flight
    // (public/index.html renderQpItems); that suffix is independent of recovery state, so only it
    // is sanctioned — a degraded ' · saved view' or a stuck ' · send already in progress' fails.
    await expect(page.locator('#qp-count')).toHaveText(/^1 item(?: · refreshing)?$/);

    // A real double click is the gesture the fence guards: exactly ONE replacement may be minted.
    await refusedRow.locator('button', { hasText: 'Resend' }).dblclick();

    await waitForTerminalOutput(page, 'OUTPUT: ' + QUEUE_RECOVERY_LINES[0], { sessionId });
    await waitForTerminalOutput(page, 'OUTPUT: ' + QUEUE_RECOVERY_LINES[1], { sessionId });

    const frames = await queueRecoveryFrames(page);
    expect(frames).toHaveLength(2);
    expect(frames[1].clientMessageId).not.toBe(first.clientMessageId);
    expect(frames[1].id).toBe(first.id);
    expect(frames[1].data).toBe(first.data);
    expect(frames[1].source).toBe(first.source);

    // One OUTPUT line per newline, each delivered once: no duplicate write, nothing extra.
    expect(await countTerminalLines(page, sessionId, 'OUTPUT: ' + QUEUE_RECOVERY_LINES[0])).toBe(1);
    expect(await countTerminalLines(page, sessionId, 'OUTPUT: ' + QUEUE_RECOVERY_LINES[1])).toBe(1);
    expect(await countTerminalLines(page, sessionId, 'OUTPUT: ')).toBe(2);

    // The item adopted the replacement identity and is done; the committed successor retires the
    // tray row of the refused identity.
    await waitForQueueItemSettled(page, {
      status: 'sent', clientMessageId: frames[1].clientMessageId, forceResend: false,
    });
    await expect(page.locator('#qp-items-list .qp-item[data-qp-status="sent"]')).toHaveCount(1);
    await expect(refusedRow).toHaveCount(0);

    // A late frame for the DEAD identity cannot roll the delivered item back.
    await page.evaluate((frame) => window.__qrFixture.deliverStatusFrame(frame), {
      type: 'submit-prompt-status', id: sessionId, clientMessageId: first.clientMessageId,
      status: RECOVERY_RESEND_VERDICT.status, code: RECOVERY_RESEND_VERDICT.code,
      reason: RECOVERY_RESEND_VERDICT.reason, retryable: false,
      recoveryAction: RECOVERY_RESEND_VERDICT.recoveryAction,
      message: RECOVERY_RESEND_VERDICT.message,
    });
    items = await readQueueItems(page);
    expect(items[0].status).toBe('sent');
    expect(items[0].clientMessageId).toBe(frames[1].clientMessageId);
    await expect(page.locator('#qp-items-list .qp-item[data-qp-status="sent"]')).toHaveCount(1);

    expect(unexpectedConsoleErrors(consoleErrors)).toEqual([]);
  });

  test('queue recovery: uncertain review restores the prompt and sends only on explicit confirmation', async ({ page }) => {
    test.setTimeout(120000);

    const consoleErrors = errorsByPage.get(page);
    const sessionId = await createSession(page, 'node', [path.join(MOCK_DIR, 'interactive-echo.js')]);
    await waitForTerminalOutput(page, '===ECHO_READY===', { sessionId });

    await installQueueRecoveryFixture(page, RECOVERY_REVIEW_VERDICT);
    await seedQueueRecoveryItem(page, sessionId);

    await page.locator('#qp-send-btn').click();

    const first = await waitForFirstQueueRecoveryFrame(page);
    const trayRow = page.locator(`#prompt-submission-${first.clientMessageId}`);
    await expect(trayRow).toContainText(RECOVERY_REVIEW_VERDICT.message);
    await expect(trayRow.locator('button', { hasText: 'Review' })).toHaveCount(1);

    await trayRow.screenshot({ path: test.info().outputPath('review-action.png') });
    // Review only REVEALS what was preserved: opening it dispatches nothing.
    await trayRow.locator('button', { hasText: 'Review' }).click();
    const panel = trayRow.locator('[data-ctm-review-panel]');
    await expect(panel).toBeVisible();
    await trayRow.screenshot({ path: test.info().outputPath('review-panel.png') });
    await expect(panel.locator('[data-ctm-review-warning]')).toHaveText(RECOVERY_REVIEW_VERDICT.message);
    expect(await panel.locator('[data-ctm-review-text]').textContent()).toBe(QUEUE_RECOVERY_PROMPT);
    expect(await queueRecoveryFrames(page)).toHaveLength(1);

    // Cancel leaves the item exactly as it was: same identity, same text, nothing sent.
    await panel.locator('button', { hasText: 'Cancel' }).click();
    await expect(trayRow.locator('[data-ctm-review-panel]')).toHaveCount(0);
    expect(await queueRecoveryFrames(page)).toHaveLength(1);
    let items = await readQueueItems(page);
    expect(items).toHaveLength(1);
    expect(items[0].status).toBe('pending');
    expect(items[0].text).toBe(QUEUE_RECOVERY_PROMPT);
    expect(items[0].clientMessageId).toBe(first.clientMessageId);
    expect(items[0].recoveryAction).toBe('review');

    // The notice must leave Send Next reachable; no dismiss workaround.
    await expect.poll(() => page.evaluate(() => {
      const notice = document.getElementById('prompt-submission-tray').getBoundingClientRect();
      const control = document.getElementById('qp-send-btn').getBoundingClientRect();
      return notice.bottom <= control.top;
    })).toBe(true);
    items = await readQueueItems(page);
    expect(items[0].status).toBe('pending');
    expect(items[0].clientMessageId).toBe(first.clientMessageId);
    expect(items[0].recoveryAction).toBe('review');

    await page.locator('#qp-send-btn').click();
    const reopenedRow = page.locator(`#prompt-submission-${first.clientMessageId}`);
    await expect(reopenedRow.locator('[data-ctm-review-panel]')).toBeVisible();
    expect(await reopenedRow.locator('[data-ctm-review-text]').textContent()).toBe(QUEUE_RECOVERY_PROMPT);
    expect(await queueRecoveryFrames(page)).toHaveLength(1);

    // The explicit confirmation is the one gesture that mints the replacement.
    await reopenedRow.locator('[data-ctm-review-panel] button', { hasText: 'Send as new attempt' }).click();

    await waitForTerminalOutput(page, 'OUTPUT: ' + QUEUE_RECOVERY_LINES[0], { sessionId });
    await waitForTerminalOutput(page, 'OUTPUT: ' + QUEUE_RECOVERY_LINES[1], { sessionId });

    const frames = await queueRecoveryFrames(page);
    expect(frames).toHaveLength(2);
    expect(frames[1].clientMessageId).not.toBe(first.clientMessageId);
    expect(frames[1].id).toBe(first.id);
    expect(frames[1].data).toBe(first.data);
    expect(frames[1].source).toBe(first.source);
    expect(await countTerminalLines(page, sessionId, 'OUTPUT: ' + QUEUE_RECOVERY_LINES[0])).toBe(1);
    expect(await countTerminalLines(page, sessionId, 'OUTPUT: ' + QUEUE_RECOVERY_LINES[1])).toBe(1);
    expect(await countTerminalLines(page, sessionId, 'OUTPUT: ')).toBe(2);

    await waitForQueueItemSettled(page, {
      status: 'sent', clientMessageId: frames[1].clientMessageId, forceResend: false,
    });
    await expect(page.locator('#qp-items-list .qp-item[data-qp-status="sent"]')).toHaveCount(1);

    expect(unexpectedConsoleErrors(consoleErrors)).toEqual([]);
  });

  test('queue recovery: Send Next mints the fresh attempt for a resend verdict and mints nothing on its own', async ({ page }) => {
    test.setTimeout(120000);

    const consoleErrors = errorsByPage.get(page);
    const sessionId = await createSession(page, 'node', [path.join(MOCK_DIR, 'interactive-echo.js')]);
    await waitForTerminalOutput(page, '===ECHO_READY===', { sessionId });

    await installQueueRecoveryFixture(page, RECOVERY_RESEND_VERDICT);
    await seedQueueRecoveryItem(page, sessionId);

    await page.locator('#qp-send-btn').click();

    const first = await waitForFirstQueueRecoveryFrame(page);
    const trayRow = page.locator(`#prompt-submission-${first.clientMessageId}`);
    await expect(trayRow).toBeVisible();
    await expect(trayRow.locator('button', { hasText: 'Resend' })).toHaveCount(1);
    await expect(page.locator('#qp-items-list .qp-item div[title]')).toHaveAttribute('title', QUEUE_RECOVERY_PROMPT);

    let items = await readQueueItems(page);
    expect(items[0].status).toBe('pending');
    expect(items[0].clientMessageId).toBe(first.clientMessageId);
    expect(items[0].recoveryAction).toBe('resend');
    expect(items[0].forceResend).toBe(false);

    // Nothing was scheduled by the refusal: the manager's inactivity and attention deadlines are
    // cleared, no successor identity exists, and the item still carries the admitted identity. The
    // timer behaviour itself is owned by the unit tier's fake-clock coverage, so this case never
    // waits on the clock — it holds the same state across a real draft round trip (a later ordered
    // event on the same client/server channel) and then mints only on the explicit gesture.
    const refused = await page.evaluate((id) => {
      const manager = window.CTMPromptSubmission;
      const record = manager?.records?.get(id) || null;
      const successors = [];
      manager?.records?.forEach(candidate => {
        const supersedes = String(candidate?.supersedesClientMessageId || '');
        if (supersedes) successors.push(supersedes);
      });
      return {
        status: String(record?.status || 'absent'),
        timerArmed: !!(record && record.timer),
        attentionTimerArmed: !!(record && record.attentionTimer),
        successors,
      };
    }, first.clientMessageId);
    expect(refused).toEqual({
      status: RECOVERY_RESEND_VERDICT.status, timerArmed: false, attentionTimerArmed: false, successors: [],
    });

    await expect.poll(async () => page.evaluate(async ({ sid, prompt }) => {
      const token = window._ctmState.token;
      const res = await fetch(`/api/queue-draft/${encodeURIComponent(sid)}`, { headers: { Authorization: `Bearer ${token}` } });
      const draft = await res.json();
      const item = (draft.items || []).find(candidate => candidate.text === prompt);
      if (!item) return 'MISSING';
      return `${String(item.status || '')}:${String(item.lastAttempt?.recoveryAction || '')}`;
    }, { sid: sessionId, prompt: QUEUE_RECOVERY_PROMPT })).toBe('pending:resend');
    expect(await queueRecoveryFrames(page)).toHaveLength(1);

    await expect.poll(() => page.evaluate(() => {
      const notice = document.getElementById('prompt-submission-tray').getBoundingClientRect();
      const control = document.getElementById('qp-send-btn').getBoundingClientRect();
      return notice.bottom <= control.top;
    })).toBe(true);
    items = await readQueueItems(page);
    expect(items[0].status).toBe('pending');
    expect(items[0].clientMessageId).toBe(first.clientMessageId);
    expect(items[0].recoveryAction).toBe('resend');

    // The explicit Send Next is what turns the policy into a fresh identity.
    await page.locator('#qp-send-btn').click();

    await waitForTerminalOutput(page, 'OUTPUT: ' + QUEUE_RECOVERY_LINES[0], { sessionId });
    await waitForTerminalOutput(page, 'OUTPUT: ' + QUEUE_RECOVERY_LINES[1], { sessionId });

    const frames = await queueRecoveryFrames(page);
    expect(frames).toHaveLength(2);
    expect(frames[1].clientMessageId).not.toBe(first.clientMessageId);
    expect(frames[1].id).toBe(first.id);
    expect(frames[1].data).toBe(first.data);
    expect(frames[1].source).toBe(first.source);
    expect(await countTerminalLines(page, sessionId, 'OUTPUT: ' + QUEUE_RECOVERY_LINES[0])).toBe(1);
    expect(await countTerminalLines(page, sessionId, 'OUTPUT: ' + QUEUE_RECOVERY_LINES[1])).toBe(1);
    expect(await countTerminalLines(page, sessionId, 'OUTPUT: ')).toBe(2);

    await waitForQueueItemSettled(page, {
      status: 'sent', clientMessageId: frames[1].clientMessageId, forceResend: false,
    });
    await expect(page.locator('#qp-items-list .qp-item[data-qp-status="sent"]')).toHaveCount(1);

    expect(unexpectedConsoleErrors(consoleErrors)).toEqual([]);
  });
});
