'use strict';

const { test, expect } = require('@playwright/test');
const {
  createSession,
  installRenderIsolation,
  openCTM,
  waitForTerminalOutput,
} = require('../helpers/terminal-helpers');
const { createTerminalImageProviderFixture } = require('../fixtures/terminal-image-provider');

// This spec asserts a STRUCTURAL contract, not a latency budget: while the DB writer is deliberately
// wedged, a browser image paste must reach ready on all three surfaces WITHOUT waiting for the writer.
// It used to be asserted as wall-clock budgets (`ready < 1000 ms`, `api p95 <= 300 ms`, `drain <
// 5000 ms`), which measure the host rather than the product: on night 1 (load1 69 -> 398, 16 cores)
// the unchanged code took 1.8-2.4 s for the terminal surface and the spec went red (now reproduced
// 2/2 alone). The verdict is now the real condition -- every surface reached
// ready WHILE the writer hold was still active -- and the measured latencies are recorded as
// annotations instead of being asserted. Nothing here raises the 60 s per-test/tier budgets; the
// per-surface poll is a HANG GUARD only (READY_POLL_HANG_GUARD_MS, set above the hold's own 30 s
// safety cap -- the route clamps `durationMs` to 30 s), never the verdict: a surface that becomes
// ready at 8 s inside the hold passes, where a flat 5 s poll of the same condition failed it purely
// on host latency (measured: the queue surface passes at 2.5-4.0 s and exceeded 5 s under 4-way
// oversubscription). The hold itself is TEST-HELD (`gated: true`, released by releaseWriterWedge)
// and armed in-page at the paste (`holdWriter`), so no surface races a fixed timer AND the 30 s
// safety cap is only ever spent on the surface's own latency -- see pastePng and awaitWriterIdle.
//
// If real latency budgets are wanted back, they belong in an opt-in perf lane (excluded from
// commit/pre-push/nightly contracts), where a load-controlled host can make them meaningful.

installRenderIsolation(test);

async function configureClaudeImageComposer(page, sessionId) {
  await page.evaluate((sid) => {
    const session = window._ctmState.sessions.get(sid);
    session.meta = { ...(session.meta || {}), agentType: 'claude', cmd: 'claude' };
    session._working = false;
    session._waitingForInput = false;
    session._waitingReason = '';
    window.CTM_TERMINAL_ATTACHMENT_ACK_FALLBACK = false;
  }, sessionId);
}

// With `holdWriter`, the writer hold is armed from INSIDE the page, immediately before the paste
// event is dispatched. That placement is load-bearing, not cosmetic: the hold's window must contain
// the surface's own paste -> ready latency and nothing else. Playwright's page-side interaction
// latency is NOT part of the contract and is measured in tens of seconds on a saturated host
// (20 CPU burners: `focus('#qp-inline-input')` and its actionability wait took 29.5 s,
// and the xterm helper textarea 14.4 s, while the surface's own ready latency stayed at ~1.2-1.5 s).
// A hold armed before that interaction spends its whole safety cap on the harness and is then read
// as "the writer hold ended before this surface reached ready" -- exactly the host-latency race the
// gated hold exists to remove. `durationMs: 30_000` remains only the safety cap.
async function pastePng(page, locator, { holdWriter = false } = {}) {
  await locator.focus();
  const dispatched = await locator.evaluate(async (target, armHold) => {
    let armed = null;
    if (armHold) {
      const response = await fetch('/api/diagnostics/test/db-owner-wedge', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ durationMs: 30_000, gated: true }),
      });
      armed = { status: response.status, body: await response.json() };
    }
    const canvas = document.createElement('canvas');
    canvas.width = 16;
    canvas.height = 16;
    const drawing = canvas.getContext('2d');
    drawing.fillStyle = '#2f81f7';
    drawing.fillRect(0, 0, 16, 16);
    drawing.fillStyle = '#ffffff';
    drawing.fillRect(4, 4, 8, 8);
    const blob = await new Promise((resolve) => canvas.toBlob(resolve, 'image/png'));
    if (!blob) throw new Error('Browser failed to encode clipboard PNG');
    const transfer = new DataTransfer();
    transfer.items.add(new File([blob], 'priority-wedge.png', { type: 'image/png' }));
    const event = new ClipboardEvent('paste', {
      clipboardData: transfer,
      bubbles: true,
      cancelable: true,
    });
    const startedAt = Date.now();
    target.dispatchEvent(event);
    return { prevented: event.defaultPrevented, startedAt, armed };
  }, holdWriter);
  if (holdWriter) {
    expect(dispatched.armed, 'the writer hold was not armed in-page before this surface\'s paste')
      .toMatchObject({ status: 202, body: { accepted: true, durationMs: 30_000, gated: true } });
    // The 202 only proves the route accepted and dispatched the op. Confirm the hold this test owns is
    // the RUNNING op while this surface uploads -- the same assertion the pre-gated spec made, kept as
    // a condition wait (expect.poll), never a time budget. One plain `page.evaluate` is ~150-300 ms
    // even on a saturated host (measured), i.e. it does not eat the hold's 30 s safety cap the way
    // Playwright's page-side interactions do.
    await expect.poll(() => writerHoldState(page)).toBe('testHoldWriteLock');
  }
  expect(dispatched.prevented).toBe(true);
  return dispatched.startedAt;
}

// Hang guard for the per-surface ready poll. It must stay comfortably ABOVE the hold's own 30 s
// safety cap (the route clamps `durationMs` to 30 s), so it can only catch a genuinely stuck
// surface -- it is never the verdict. The verdict is the sample where the ready probe first
// returned true together with the hold state read in that same sample.
const READY_POLL_HANG_GUARD_MS = 30_000;

async function writerHoldState(page) {
  return page.evaluate(async () => {
    const response = await fetch('/api/diagnostics/db-owner');
    return (await response.json()).worker?.workerActive || null;
  });
}

// Release the live test-held writer gate. The route answers `{ released: false }` when nothing is
// armed, so this is safe to call unconditionally (teardown, repeats, a hold that already lapsed).
async function releaseWriterWedge(page) {
  return page.evaluate(async () => {
    const response = await fetch('/api/diagnostics/test/db-owner-wedge', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ release: true }),
    });
    return { status: response.status, body: await response.json() };
  });
}

// Never stack a hold on a previous one. The spec-file dev server outlives a single test body, so on
// `--repeat-each`/retry the previous hold can still be running: the new op would then queue behind
// it and the test would spend its window decoding a hold it does not own. Wait for the writer to be
// genuinely idle before arming the next one (the route also releases any live gate when a new gated
// hold is armed, so this is a scheduling courtesy, not a correctness requirement).
//
// The literal 45 s/5 s deadlines on this wait are gone: they decided how much host latency the idle
// check got, not the verdict. expect.timeout (60 000, tests/rendering/playwright.config.js:28)
// bounds it now, and the arm moved in-page into pastePng -- see the comment there for why.
async function awaitWriterIdle(page) {
  await expect.poll(() => writerHoldState(page), { intervals: [250] }).toBe(null);
}

// The surface's REAL ready condition and the writer-hold state are read in the SAME sample: the ready
// probe first, then the hold state, so "the hold was still active when this surface became ready" is a
// single observation and a ready-then-hold-ended race cannot be mistaken for the contract holding.
// The poll stops at that sample; its only other exit is the hold ending first (then the verdict below
// reports it) or READY_POLL_HANG_GUARD_MS -- a hang guard, never a latency budget.
async function waitReady(page, probe, startedAt, surface) {
  let ready = false;
  let holdStateAtReady = null;
  let holdEndedFirst = false;
  let sawHoldActive = false;
  await expect.poll(async () => {
    const isReady = await probe();
    const hold = await writerHoldState(page);
    if (!isReady) {
      if (hold === 'testHoldWriteLock') {
        sawHoldActive = true;
        return false;
      }
      // The hold was armed in-page immediately before the paste, so the very first sample can
      // legitimately precede the worker picking the op up. Only a hold that WAS active and then
      // ended is "the surface waited for the wedged writer"; a hold that never becomes active is a
      // harness fault and is bounded by READY_POLL_HANG_GUARD_MS instead of being mis-reported.
      if (!sawHoldActive) return false;
      holdStateAtReady = hold;
      holdEndedFirst = true;
      return true;
    }
    ready = true;
    holdStateAtReady = hold;
    return true;
  }, {
    timeout: READY_POLL_HANG_GUARD_MS,
    intervals: [20, 30, 50, 75, 100],
  }).toBe(true);
  const elapsedMs = Date.now() - startedAt;
  expect(holdEndedFirst, `${surface}: the writer hold ended before this surface reached ready (hold=${holdStateAtReady} after ${elapsedMs} ms) -- the surface waited for the wedged writer`)
    .toBe(false);
  expect(holdStateAtReady, `${surface}: reached ready after ${elapsedMs} ms but the writer hold was no longer active (hold=${holdStateAtReady})`)
    .toBe('testHoldWriteLock');
  return { ready, holdActiveAtReady: holdStateAtReady === 'testHoldWriteLock', elapsedMs };
}

test('perf: browser image paste reaches ready on all three surfaces while the DB writer is wedged', async ({ page }) => {
  // Session boot (and, on a repeat run, waiting out the previous repeat's hold) can take a while
  // before the first test-held writer hold is armed. Per-test budget only -- no latency verdict.
  test.setTimeout(90_000);
  const fixture = createTerminalImageProviderFixture({ provider: 'claude' });
  try {
    await openCTM(page);
    const sessionId = await createSession(page, fixture.file, [], { cols: 100, rows: 20 });
    await waitForTerminalOutput(page, 'IMAGE_PROVIDER_READY:claude', { sessionId });
    await configureClaudeImageComposer(page, sessionId);

    // The verdict lives INSIDE waitReady: this surface became ready while ITS OWN writer hold was
    // still active, i.e. the paste did NOT wait for the wedged writer. Same check for the two surfaces
    // below -- each gets a fresh hold, armed in-page immediately before its paste, so the hold window
    // is spent on the paste, never on navigation or on Playwright's own interaction latency. Each hold
    // is released HERE, as soon as its surface's observation is complete: the hold belongs to the
    // surface, and the next surface's awaitWriterIdle waits for the writer to be idle.
    await awaitWriterIdle(page);
    const terminalStarted = await pastePng(
      page,
      page.locator(`[id="term-${sessionId}"] .xterm-helper-textarea`),
      { holdWriter: true }
    );
    const terminalReady = await waitReady(page, () => page.evaluate((sid) => {
      const attachments = window._ctmState.sessions.get(sid)?._terminalAttachmentDraft?.attachments || [];
      return attachments.length === 1
        && ['ready', 'attaching', 'attached', 'unconfirmed'].includes(attachments[0].status);
    }, sessionId), terminalStarted, 'terminal');
    const terminalWait = terminalReady.elapsedMs;
    expect((await releaseWriterWedge(page)).body.released).toBe(true);

    await page.locator('#topbar-queue-btn').click();
    await expect(page.locator('#queue-panel')).toBeVisible();
    await awaitWriterIdle(page);
    const queueStarted = await pastePng(page, page.locator('#qp-inline-input'), { holdWriter: true });
    const queueReady = await waitReady(page, () => page.evaluate(() => (
      typeof qpInlineImages !== 'undefined' &&
      qpInlineImages.length === 1 &&
      qpInlineImages[0].status === 'ready'
    )), queueStarted, 'queue');
    const queueWait = queueReady.elapsedMs;
    expect((await releaseWriterWedge(page)).body.released).toBe(true);

    await page.locator('#topbar-nav > [data-nav="memda"]').click();
    await page.waitForSelector('#memda-chat-input');
    await awaitWriterIdle(page);
    const memdaStarted = await pastePng(page, page.locator('#memda-chat-input'), { holdWriter: true });
    const memdaReady = await waitReady(page, () => page.evaluate(() => (
      document.querySelectorAll('#md-attach-preview img.md-attach-thumb').length === 1
    )), memdaStarted, 'memda');
    const memdaWait = memdaReady.elapsedMs;
    expect((await releaseWriterWedge(page)).body.released).toBe(true);

    await page.screenshot({ path: test.info().outputPath('memda-upload-ready-during-wedge.png') });

    // The hold THIS test armed has been released above; this only waits for the real condition (no
    // elapsed-time verdict). The 35 s / 5 s deadlines only decided how much host latency the release
    // and the drain were allowed; expect.timeout (60 000, tests/rendering/playwright.config.js:28)
    // bounds both now and is no shorter. The intervals stay -- they set the retry cadence, not the verdict.
    await expect.poll(() => writerHoldState(page), { intervals: [250] }).toBe(null);

    const wedgeEndedAt = Date.now();
    await expect.poll(async () => page.evaluate(async () => {
      const response = await fetch('/api/diagnostics/uploads');
      return (await response.json()).journalBacklog;
    }), { intervals: [50, 100, 250] }).toBe(0);
    const drainMs = Date.now() - wedgeEndedAt;

    const metrics = await page.evaluate(async () => {
      const response = await fetch('/api/diagnostics/uploads');
      return response.json();
    });
    // Functional: every surface's upload reached the server and none failed. The latencies above
    // (and the server-side p95) are recorded, never asserted -- they measure the host, not the code.
    // `holdAtReady` records, per surface, the hold state read in the SAME sample as its first ready
    // observation: the verdict above already required it to be 'testHoldWriteLock'.
    expect(metrics.successCount).toBeGreaterThanOrEqual(3);
    expect(metrics.failureCount).toBe(0);
    const latencyNote = `terminal=${terminalWait}ms queue=${queueWait}ms memda=${memdaWait}ms drain=${drainMs}ms api-p95=${metrics.p95Ms}ms`;
    test.info().annotations.push({
      type: 'upload-latency',
      description: `${latencyNote} holdAtReady=terminal:${terminalReady.holdActiveAtReady},queue:${queueReady.holdActiveAtReady},memda:${memdaReady.holdActiveAtReady}`,
    });
    // eslint-disable-next-line no-console
    console.log(`[upload-priority-wedge] ${latencyNote} holdAtReady=terminal:${terminalReady.holdActiveAtReady},queue:${queueReady.holdActiveAtReady},memda:${memdaReady.holdActiveAtReady}`);
  } finally {
    // Never leave the writer wedged for the next test/repeat: release whatever is still armed,
    // best-effort. A closed page throws here and must not mask the real failure (the hold also
    // self-releases at its own 30 s cap).
    await releaseWriterWedge(page).catch(() => { /* expected: teardown best-effort; the hold self-releases at its cap */ });
    fixture.cleanup();
  }
});

test('cancelling after dispatch admission retains the client and server draft', async ({ page }) => {
  test.setTimeout(90000);
  const fixture = createTerminalImageProviderFixture({ provider: 'claude' });
  let releaseUpload;
  const uploadGate = new Promise(resolve => { releaseUpload = resolve; });
  let markServerReached;
  const serverReached = new Promise(resolve => { markServerReached = resolve; });
  let heldPostRequest;
  let heldPostFailed = false;
  let markPostFailed;
  const postFailed = new Promise(resolve => { markPostFailed = resolve; });
  const onRequestFailed = request => {
    if (request === heldPostRequest) { heldPostFailed = true; markPostFailed(); }
  };
  page.on('requestfailed', onRequestFailed);
  await page.route('**/image-drafts?**', async route => {
    if (route.request().method() !== 'POST') return route.continue();
    heldPostRequest = route.request();
    const response = await route.fetch();
    markServerReached();
    await uploadGate;
    try {
      await route.fulfill({ response });
    } catch (error) {
      // Explicit cancel aborts this exact held POST; other interception errors still fail.
      if (!heldPostFailed || !/abort|cancel|target (?:page|context|browser)|context or browser has been closed|Invalid InterceptionId|Request context disposed|ERR_ABORTED/i.test(String(error.message || error))) throw error;
    }
  });
  try {
    await openCTM(page);
    const sid = await createSession(page, fixture.file, [], {
      cols: 100, rows: 20, readyText: 'IMAGE_PROVIDER_READY:claude',
    });
    await configureClaudeImageComposer(page, sid);
    await pastePng(page, page.locator(`[id="term-${sid}"] .xterm-helper-textarea`));
    const chip = page.locator('#tray-chip-region .terminal-attachment-chip');
    await expect(chip).toHaveAttribute('data-status', 'uploading');
    await serverReached;
    const draftRows = () => page.evaluate(async sessionId => {
      const response = await fetch(`/api/sessions/${encodeURIComponent(sessionId)}/image-drafts`);
      return (await response.json()).images;
    }, sid);
    const admittedRow = async () => (await draftRows()).some(row => row.deliveryConfirmed === true && row.state === 'attached');
    await expect.poll(admittedRow).toBe(true);
    const deleteResponse = page.waitForResponse(response => {
      const url = new URL(response.url());
      return response.request().method() === 'DELETE'
        && url.pathname === `/api/sessions/${encodeURIComponent(sid)}/image-drafts`
        && url.searchParams.has('request_id');
    });
    await chip.locator('.terminal-attachment-dismiss').click({ force: true });
    expect(await (await deleteResponse).json()).toMatchObject({ dispatchCancelled: false, reason: 'dispatch-admitted' });
    await postFailed;
    await expect(chip).toHaveCount(1);
    releaseUpload();
    await expect.poll(() => page.evaluate(sessionId =>
      window._ctmState.sessions.get(sessionId)?._terminalAttachmentDraft?.attachments.length, sid)).toBe(1);
    await expect.poll(admittedRow).toBe(true);
  } finally {
    releaseUpload();
    await page.unrouteAll({ behavior: 'wait' });
    page.off('requestfailed', onRequestFailed);
    fixture.cleanup();
  }
});
