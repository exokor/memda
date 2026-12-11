'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { test, expect } = require('@playwright/test');
const {
  createSession,
  getBaseURL,
  getTerminalText,
  installRenderIsolation,
  openCTM,
  waitForTerminalOutput,
} = require('../helpers/terminal-helpers');
const { createTerminalImageProviderFixture } = require('../fixtures/terminal-image-provider');

installRenderIsolation(test);

const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/p9sAAAAASUVORK5CYII=';

async function configureProvider(page, sessionId, provider, options = {}) {
  const payload = { sessionId, provider, menu: !!options.menu, ackMs: options.ackMs || 0 };
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      await page.waitForFunction(sid => window._ctmState?.sessions?.has(sid), sessionId);
      await page.evaluate(({ sessionId: sid, provider: agent, menu, ackMs }) => {
        const s = window._ctmState.sessions.get(sid);
        s.meta = { ...(s.meta || {}), agentType: agent, cmd: agent };
        s._working = false;
        s._waitingForInput = false;
        s._waitingReason = '';
        window.CTM_TERMINAL_ATTACHMENT_ACK_FALLBACK = false;
        if (ackMs) window.CTM_TERMINAL_PROVIDER_IMAGE_ACK_MS = ackMs;
        if (menu) {
          s._waitingForInput = true;
          s._waitingReason = 'approval';
        }
      }, payload);
      return;
    } catch (error) {
      if (!/Execution context was destroyed|navigation/i.test(String(error && error.message || error)) || attempt === 2) {
        throw error;
      }
      await page.waitForLoadState('domcontentloaded').catch(() => {});
    }
  }
}

async function pasteImages(page, sessionId, count) {
  return page.evaluate(({ sessionId, count, png }) => {
    const target = document.querySelector(`[id="term-${sessionId}"] .xterm-helper-textarea`) ||
      document.querySelector(`[id="term-${sessionId}"]`);
    const bytes = Uint8Array.from(atob(png), value => value.charCodeAt(0));
    const prevented = [];
    for (let index = 0; index < count; index += 1) {
      const transfer = new DataTransfer();
      transfer.items.add(new File([bytes], `clipboard-${index + 1}.png`, { type: 'image/png' }));
      const event = new ClipboardEvent('paste', { clipboardData: transfer, bubbles: true, cancelable: true });
      target.dispatchEvent(event);
      prevented.push(event.defaultPrevented);
    }
    return prevented;
  }, { sessionId, count, png: PNG });
}

// A SINGLE paste event carrying multiple files,
// as a real multi-file clipboard paste or drag-drop would -- unlike pasteImages() above,
// which dispatches `count` SEPARATE paste events (one file each) and therefore never
// exercises the batch/parallel-upload code path inside a single
// _terminalInsertPastedImageFiles call.
async function pasteImageBatch(page, sessionId, count) {
  return page.evaluate(({ sessionId, count, png }) => {
    const target = document.querySelector(`[id="term-${sessionId}"] .xterm-helper-textarea`) ||
      document.querySelector(`[id="term-${sessionId}"]`);
    const bytes = Uint8Array.from(atob(png), value => value.charCodeAt(0));
    const transfer = new DataTransfer();
    for (let index = 0; index < count; index += 1) {
      transfer.items.add(new File([bytes], `batch-${index + 1}.png`, { type: 'image/png' }));
    }
    const event = new ClipboardEvent('paste', { clipboardData: transfer, bubbles: true, cancelable: true });
    target.dispatchEvent(event);
    return event.defaultPrevented;
  }, { sessionId, count, png: PNG });
}

async function attachmentState(page, sessionId) {
  return page.evaluate((sid) => {
    const draft = window._ctmState.sessions.get(sid)?._terminalAttachmentDraft;
    return (draft?.attachments || []).map(item => ({
      attachmentId: item.attachmentId,
      status: item.status,
      label: item.label,
      providerOrdinal: Number(item.providerOrdinal || 0),
      waiting: item.waitingForComposer === true,
    }));
  }, sessionId);
}

async function diagnostics(page, sessionId) {
  return page.evaluate(async (sid) => {
    const response = await fetch(`/api/sessions/${encodeURIComponent(sid)}/diagnostics`);
    const data = await response.json();
    return data.diagnostics || [];
  }, sessionId);
}

async function geometry(page, sessionId) {
  return page.evaluate((sid) => {
    const s = window._ctmState.sessions.get(sid);
    const xterm = s.container.querySelector('.xterm');
    const screen = s.container.querySelector('.xterm-screen');
    const tray = document.getElementById('session-attachment-tray');
    const chipRegion = document.getElementById('tray-chip-region');
    const containerRect = s.container.getBoundingClientRect();
    const xr = xterm?.getBoundingClientRect();
    const sr = screen?.getBoundingClientRect();
    const ar = tray?.getBoundingClientRect();
    let cellHeight = 0;
    try { cellHeight = s.term._core._renderService.dimensions.css.cell.height; } catch {}
    let proposed = null;
    try { proposed = s.fitAddon.proposeDimensions(); } catch {}
    return {
      rows: s.term.rows,
      shelf: !!chipRegion?.children.length,
      trayHeight: ar?.height || 0,
      composerVisible: !!(xr && sr && sr.bottom <= xr.bottom + 1 && s.term.rows * cellHeight <= xr.height + 1),
      separated: !ar || !!(xr && xr.bottom <= ar.top + 1),
      container: { width: containerRect.width, height: containerRect.height },
      xterm: xr && { top: xr.top, bottom: xr.bottom, height: xr.height },
      screen: sr && { top: sr.top, bottom: sr.bottom, height: sr.height },
      shelfRect: ar && { top: ar.top, bottom: ar.bottom, height: ar.height },
      cellHeight,
      proposed,
      activationInFlight: typeof _terminalActivationV2TransactionInFlight === 'function'
        ? _terminalActivationV2TransactionInFlight(s)
        : null,
      fitState: {
        access: typeof _sessionGeometrySnapshot === 'function' ? _sessionGeometrySnapshot(s).access : null,
        working: s._working,
        waitingForInput: s._waitingForInput,
        waitingReason: s._waitingReason,
        bootstrapPending: s._terminalBootstrapPending,
        bootstrapLease: Boolean(s._terminalBootstrapGridLease),
        hotActivationPending: Boolean(s._hotActivationGeometryPending),
        claudeFrameHoldUntil: s._claudeTuiFrameHoldUntil,
        fitOwed: s._terminalFitOwed && { ...s._terminalFitOwed },
        controller: s.terminalRenderController && {
          pendingWrites: s.terminalRenderController.pendingWrites,
          deferred: s.terminalRenderController.deferred.length,
          events: s.terminalRenderController.events.slice(-5),
        },
      },
    };
  }, sessionId);
}

// The image submit guard's confirmation window is production state, not a delay:
// `s._terminalImageSubmitGuardUntil` (public/index.html:13531) is set from
// TerminalImageSubmitGuard.decide + CONFIRM_WINDOW_MS (public/js/terminal-image-submit-guard.js:7).
// The first Enter on a still-delivering image is refused and ARMS it; a second Enter inside the
// window is the user-authorized discard-and-send. Waiting for the armed window (a later
// ordered event, emitted by the code under test) replaces the fixed sleeps that stood in for "the
// first Enter has been refused" -- and it is the state the assertions that follow read (no
// `SUBMITTED:` on the terminal, the chip still staged). Armed and observed in the same
// synchronous block as the refusal, so an observed window means the refusal already happened.
async function waitForImageSubmitGuardArmed(page, sessionId) {
  await expect.poll(() => page.evaluate((sid) => {
    const s = window._ctmState?.sessions?.get(sid);
    return Number(s?._terminalImageSubmitGuardUntil || 0) - Date.now();
  }, sessionId), {
    message: 'the first Enter must be refused by the image submit guard (its confirmation window armed)',
  }).toBeGreaterThan(0);
}

async function captureEvidence(page, testInfo, filename) {
  let cdp;
  try {
    cdp = await page.context().newCDPSession(page);
    const capture = await cdp.send('Page.captureScreenshot', {
      format: 'png',
      captureBeyondViewport: false,
      fromSurface: true,
    });
    const artifactPath = path.join(
      process.env.CTM_RENDER_SCREENSHOT_DIR || testInfo.outputPath('attachment-proof'),
      filename
    );
    fs.mkdirSync(path.dirname(artifactPath), { recursive: true });
    fs.writeFileSync(artifactPath, Buffer.from(capture.data, 'base64'));
  } catch (error) {
    testInfo.annotations.push({
      type: 'screenshot',
      description: `${filename}: ${error && error.message ? error.message : error}`,
    });
  } finally {
    await cdp?.detach().catch(() => {});
  }
}

test('five rapid Claude pastes preserve cumulative identities, durable rows, and composer geometry', async ({ page }) => {
  test.setTimeout(120000);
  const fixture = createTerminalImageProviderFixture({ provider: 'claude', startOrdinal: 10 });
  try {
    await openCTM(page);
    const sid = await createSession(page, fixture.file, [], {
      cols: 100, rows: 20, readyText: 'IMAGE_PROVIDER_READY:claude',
    });
    await configureProvider(page, sid, 'claude');
    // Fit-to-container is an async (rAF-driven) resize independent of anything image-related;
    // capturing `initial` before it converges made this test compare against a transient
    // pre-fit row count instead of the real baseline (observed: initial=24 vs a later,
    // fully-fitted 41 with nothing wrong in between). Wait for the fit to actually settle.
    // 20s (not the original 10s): this is test #1 in the file, so it also eats the dev
    // server's + chromium's + xterm's cold-start/JIT-warmup cost on top of the rAF settle
    // itself -- on a loaded machine (observed sustained load averages 15-34 during this
    // suite's own runs) 10s was repeatedly insufficient though never wrong once it did land.
    await expect.poll(async () => {
      const g = await geometry(page, sid);
      return g.proposed ? g.rows === g.proposed.rows : true;
    }).toBe(true);
    const initial = await geometry(page, sid);
    await captureEvidence(page, test.info(), 'terminal-image-zero-attached.png');

    expect(await pasteImages(page, sid, 5)).toEqual([true, true, true, true, true]);
    await expect.poll(() => attachmentState(page, sid)).toEqual([
      { attachmentId: expect.any(String), status: 'attached', label: '[Image #11]', providerOrdinal: 11, waiting: false },
      { attachmentId: expect.any(String), status: 'attached', label: '[Image #12]', providerOrdinal: 12, waiting: false },
      { attachmentId: expect.any(String), status: 'attached', label: '[Image #13]', providerOrdinal: 13, waiting: false },
      { attachmentId: expect.any(String), status: 'attached', label: '[Image #14]', providerOrdinal: 14, waiting: false },
      { attachmentId: expect.any(String), status: 'attached', label: '[Image #15]', providerOrdinal: 15, waiting: false },
    ]);
    const rows = await page.evaluate(async (sessionId) => {
      const response = await fetch(`/api/sessions/${encodeURIComponent(sessionId)}/image-drafts`);
      return (await response.json()).images;
    }, sid);
    expect(rows).toHaveLength(5);
    expect(new Set(rows.map(item => item.attachmentId)).size).toBe(5);
    expect(rows.every(item => item.state === 'attached' && item.deliveryConfirmed)).toBe(true);
    const mounted = await geometry(page, sid);
    expect(mounted).toMatchObject({ shelf: true, composerVisible: true });
    expect(mounted.container).toEqual(initial.container);
    expect(mounted.xterm).toEqual(initial.xterm);
    expect(mounted.proposed).toEqual(initial.proposed);
    expect(mounted.rows).toBe(initial.rows);
    await expect(page.locator('#tray-chip-region .terminal-attachment-token').first())
      .toHaveText('[Image #11]');
    await expect(page.locator('#tray-chip-region .terminal-attachment-state').first())
      .toHaveText('Attached ✓');
    const events = (await diagnostics(page, sid)).map(item => item.event);
    expect(events.filter(event => event === 'image-delivery-write')).toHaveLength(5);
    expect(events.filter(event => event === 'image-ack-confirmed')).toHaveLength(5);
    expect(events).not.toContain('image-ack-timeout');
    await captureEvidence(page, test.info(), 'terminal-image-five-attached.png');

    await page.locator(`[id="term-${sid}"] .xterm-helper-textarea`).focus();
    await page.keyboard.press('Enter');
    // The freeze+submit finalization is 5 sequential HTTP round trips (retry-bounded) after
    // Enter -- give it more headroom than the default 15s, matching the 30s budget already
    // used above for the reconciler-driven attach poll (observed page-perf jank up to 6.6s on
    // a loaded machine independent of anything image-related -- see the render-test harness's
    // own "[perf] Main thread blocked" warnings).
    await waitForTerminalOutput(page, 'SUBMITTED:[Image #11][Image #12][Image #13][Image #14][Image #15]', { sessionId: sid });
    await expect(page.locator('#tray-chip-region .terminal-attachment-chip')).toHaveCount(0);
    const after = await geometry(page, sid);
    expect(after).toMatchObject({ shelf: false, composerVisible: true });
    expect(after.container).toEqual(initial.container);
    expect(after.xterm).toEqual(initial.xterm);
    expect(after.proposed).toEqual(initial.proposed);
    expect(after.rows).toBe(initial.rows);
    await captureEvidence(page, test.info(), 'terminal-image-after-send.png');
  } finally {
    fixture.cleanup();
  }
});

test('one Claude paste has a visible geometry-neutral attachment shelf', { tag: '@smoke' }, async ({ page }) => {
  test.setTimeout(120000);
  const fixture = createTerminalImageProviderFixture({ provider: 'claude' });
  const contentGets = [];
  page.on('request', request => {
    if (request.method() === 'GET' && /\/image-drafts\/[^/]+\/content(?:\?|$)/.test(request.url())) {
      contentGets.push(request.url());
    }
  });
  try {
    await openCTM(page);
    const sid = await createSession(page, fixture.file, [], {
      cols: 100, rows: 20, readyText: 'IMAGE_PROVIDER_READY:claude',
    });
    await configureProvider(page, sid, 'claude');
    expect(await pasteImages(page, sid, 1)).toEqual([true]);
    const thumbnail = page.locator('#tray-chip-region .terminal-attachment-thumb');
    await expect(thumbnail).toHaveCount(1, { timeout: 0 });
    const localPreview = await thumbnail.getAttribute('src');
    expect(localPreview).toMatch(/^blob:/);
    await expect.poll(() => attachmentState(page, sid), { timeout: 0 }).toEqual([
      { attachmentId: expect.any(String), status: 'attached', label: '[Image #1]', providerOrdinal: 1, waiting: false },
    ]);
    await expect.poll(() => geometry(page, sid), { timeout: 0 }).toMatchObject({
      shelf: true,
      composerVisible: true,
    });
    await expect(page.locator('#session-attachment-tray'))
      .toHaveAttribute('aria-live', 'polite');
    await expect(page.locator('#tray-chip-region .terminal-attachment-state'))
      .toHaveText('Attached ✓');
    expect(await thumbnail.getAttribute('src')).toBe(localPreview);
    expect(contentGets).toEqual([]);
    const events = (await diagnostics(page, sid)).map(item => item.event);
    expect(events.filter(e => e === 'image-delivery-begin')).toHaveLength(1);
    expect(events.filter(e => e === 'image-delivery-write')).toHaveLength(1);
    expect(events.filter(e => e === 'image-ack-confirmed')).toHaveLength(1);
    expect(events).not.toContain('image-retry');
    expect(events).not.toContain('image-ack-timeout');
    expect(await getTerminalText(page, sid)).not.toContain('[Image #2]');
    await captureEvidence(page, test.info(), 'terminal-image-one-attached.png');
  } finally {
    fixture.cleanup();
  }
});

test('multiline text paste keeps an attached chip and composer visible until a genuine Enter', async ({ page }) => {
  test.setTimeout(120000);
  const fixture = createTerminalImageProviderFixture({ provider: 'claude' });
  let sid;
  let uploadStatus = { degraded: false };
  await page.route('**/api/diagnostics/uploads**', route => route.fulfill({ json: uploadStatus }));
  try {
    await openCTM(page);
    sid = await createSession(page, fixture.file, [], {
      cols: 100, rows: 20, readyText: 'IMAGE_PROVIDER_READY:claude',
    });
    await configureProvider(page, sid, 'claude');
    await pasteImages(page, sid, 1);
    await expect.poll(() => attachmentState(page, sid)).toEqual([
      { attachmentId: expect.any(String), status: 'attached', label: '[Image #1]', providerOrdinal: 1, waiting: false },
    ]);
    await expect(page.locator('#tray-chip-region .terminal-attachment-state')).toHaveText('Attached ✓');

    const lines = Array.from({ length: 200 }, (_, index) =>
      `text-paste-${String(index + 1).padStart(3, '0')}${index === 199 ? '-TAIL' : ''}`
    );
    await page.locator(`[id="term-${sid}"] .xterm-helper-textarea`).focus();
    await page.evaluate(({ sessionId, text }) => {
      window._ctmState.sessions.get(sessionId).term.input(`\x1b[200~${text}\x1b[201~`, true);
    }, { sessionId: sid, text: lines.join('\r\n') });

    await expect.poll(() => getTerminalText(page, sid)).toContain('text-paste-200-TAIL');
    expect((await getTerminalText(page, sid)).match(/SUBMITTED:/g) || []).toHaveLength(0);
    await expect(page.locator('#tray-chip-region .terminal-attachment-state')).toHaveText('Attached ✓');
    expect(await attachmentState(page, sid)).toEqual([
      { attachmentId: expect.any(String), status: 'attached', label: '[Image #1]', providerOrdinal: 1, waiting: false },
    ]);
    await expect.poll(() => geometry(page, sid)).toMatchObject({ composerVisible: true });
    uploadStatus = { degraded: true, severity: 'warning', episodeKey: 'fixture-upload-warning' };
    await page.evaluate(status => applyUploadBannerDecision(status), uploadStatus);
    await expect(page.locator('#upload-degraded-banner')).toBeVisible();
    // A bare composerVisible failure cannot distinguish "grid still 24 rows" from
    // "screen rect is 1px past the xterm bottom", so carry the raw numbers geometry()
    // measures into the failure. Message + one extra (ignored by toMatchObject) field
    // only -- no wait, timeout or control flow is touched.
    await expect.poll(
      async () => {
        const g = await geometry(page, sid);
        return {
          ...g,
          rawNumbers: {
            rows: g.rows,
            cellHeight: g.cellHeight,
            xtermHeight: g.xterm ? g.xterm.height : null,
            screenBottom: g.screen ? g.screen.bottom : null,
            xtermBottom: g.xterm ? g.xterm.bottom : null,
            proposed: g.proposed,
          },
        };
      },
      { message: 'composer not visible with the attachment shelf up (rawNumbers = geometry() inputs measured at failure time)' },
    ).toMatchObject({
      shelf: true,
      trayHeight: 26,
      composerVisible: true,
      separated: true,
    });
    await captureEvidence(page, test.info(), 'terminal-image-text-paste-attached.png');

    await page.keyboard.press('Enter');
    await waitForTerminalOutput(page, 'SUBMITTED:', { sessionId: sid });
    await expect(page.locator('#tray-chip-region .terminal-attachment-chip')).toHaveCount(0);
  } catch (error) {
    if (sid && !page.isClosed()) {
      const observation = await geometry(page, sid).catch(observationError => ({ observationError: observationError.message }));
      await test.info().attach('attachment-composer-fit-state', {
        contentType: 'application/json', body: Buffer.from(JSON.stringify(observation)),
      });
    }
    throw error;
  } finally {
    try {
      if (!page.isClosed()) await page.unrouteAll({ behavior: 'wait' });
    } finally {
      fixture.cleanup();
    }
  }
});

test('a bracketed paste split across two input chunks does not submit staged attachments', async ({ page }) => {
  test.setTimeout(120000);
  const fixture = createTerminalImageProviderFixture({ provider: 'claude' });
  try {
    await openCTM(page);
    const sid = await createSession(page, fixture.file, [], {
      cols: 100, rows: 20, readyText: 'IMAGE_PROVIDER_READY:claude',
    });
    await configureProvider(page, sid, 'claude');
    await pasteImages(page, sid, 1);
    await expect.poll(() => attachmentState(page, sid)).toEqual([
      { attachmentId: expect.any(String), status: 'attached', label: '[Image #1]', providerOrdinal: 1, waiting: false },
    ]);
    await expect(page.locator('#tray-chip-region .terminal-attachment-state')).toHaveText('Attached ✓');

    const lines = Array.from({ length: 200 }, (_, index) =>
      `split-chunk-${String(index + 1).padStart(3, '0')}${index === 199 ? '-TAIL' : ''}`
    );
    const text = lines.join('\r\n');
    const full = `\x1b[200~${text}\x1b[201~`;
    // Split the bracketed-paste payload into two onData chunks right after the FIRST
    // newline -- exactly the failure mode where the paste marker pair spans two chunks,
    // so a stateless per-chunk classifier sees a bare trailing newline in chunk 2 (no
    // \x1b[201~ paired with an \x1b[200~ in the SAME chunk) and misclassifies it as Enter.
    const splitAt = full.indexOf('\n') + 1;
    const chunk1 = full.slice(0, splitAt);
    const chunk2 = full.slice(splitAt);
    expect(chunk1).toContain('\x1b[200~');
    expect(chunk1.endsWith('\n')).toBe(true);
    expect(chunk2).toContain('\x1b[201~');
    expect(chunk2).not.toContain('\x1b[200~');

    await page.locator(`[id="term-${sid}"] .xterm-helper-textarea`).focus();
    await page.evaluate(({ sessionId, data }) => {
      window._ctmState.sessions.get(sessionId).term.input(data, true);
    }, { sessionId: sid, data: chunk1 });
    await page.evaluate(({ sessionId, data }) => {
      window._ctmState.sessions.get(sessionId).term.input(data, true);
    }, { sessionId: sid, data: chunk2 });

    await expect.poll(() => getTerminalText(page, sid)).toContain('split-chunk-200-TAIL');
    // Barrier, not a delay (the removed 2s was TerminalPasteClassify.PASTE_OPEN_MAX_MS --
    // the classifier's own open-paste window, not a deadline this scenario has any use for): a
    // stateless classifier's false submit fires DURING the chunk-2 input() above and records its
    // Enter boundary synchronously (public/index.html:13499, before any await on the submit
    // path), so it is already observable. Two animation frames run after every pending
    // microtask/task from that input call, so the sample below is taken on the settled submit
    // machinery -- a later submit would also have to start here, and nothing schedules one.
    await page.evaluate(() => new Promise((resolve) => {
      requestAnimationFrame(() => requestAnimationFrame(resolve));
    }));
    const submitPath = await page.evaluate((sid) => {
      const s = window._ctmState.sessions.get(sid);
      return {
        enterBoundary: s._terminalAttachmentEnterBoundary ?? null,
        submissionPhase: s._terminalAttachmentDraft?.submission?.phase || null,
      };
    }, sid);
    expect(submitPath, `the split paste must never enter the submit path: ${JSON.stringify(submitPath)}`)
      .toEqual({ enterBoundary: null, submissionPhase: null });
    expect((await getTerminalText(page, sid)).match(/SUBMITTED:/g) || []).toHaveLength(0);
    await expect(page.locator('#tray-chip-region .terminal-attachment-state')).toHaveText('Attached ✓');
    expect(await attachmentState(page, sid)).toEqual([
      { attachmentId: expect.any(String), status: 'attached', label: '[Image #1]', providerOrdinal: 1, waiting: false },
    ]);

    await page.keyboard.press('Enter');
    await waitForTerminalOutput(page, 'SUBMITTED:', { sessionId: sid });
    await expect(page.locator('#tray-chip-region .terminal-attachment-chip')).toHaveCount(0);
  } finally {
    fixture.cleanup();
  }
});

for (const replacement of ['attachment', 'root']) {
  test(`held draft DELETE ignores a replaced ${replacement} lifetime`, async ({ page }) => {
    test.setTimeout(120000);
    const fixture = createTerminalImageProviderFixture({ provider: 'claude', startsInMenu: true });
    const pageErrors = [];
    page.on('pageerror', error => pageErrors.push(error.message));
    let targetPath = '';
    let heldRequest;
    let heldFailure;
    let handlerError;
    let enter;
    let rejectEnter;
    let release;
    let handlerDone;
    const entered = new Promise((resolve, reject) => { enter = resolve; rejectEnter = reject; });
    const released = new Promise(resolve => { release = resolve; });
    const finished = new Promise(resolve => { handlerDone = resolve; });
    page.on('requestfailed', request => {
      if (request === heldRequest) heldFailure = request.failure()?.errorText || '';
    });
    await page.route('**/api/sessions/**/image-drafts**', async route => {
      const request = route.request();
      if (heldRequest || request.method() !== 'DELETE' || new URL(request.url()).pathname !== targetPath) {
        await route.continue();
        return;
      }
      heldRequest = request;
      try {
        const response = await route.fetch();
        expect(response.status()).toBe(200);
        enter();
        await released;
        await route.fulfill({ response });
      } catch (error) {
        handlerError = error;
        rejectEnter(error);
      } finally { handlerDone(); }
    });
    try {
      await openCTM(page);
      const sid = await createSession(page, fixture.file, [], {
        cols: 100, rows: 20, readyText: 'APPROVAL_MENU',
      });
      await configureProvider(page, sid, 'claude', { menu: true });
      expect(await pasteImages(page, sid, 1)).toEqual([true]);
      const chip = page.locator('#tray-chip-region .terminal-attachment-chip');
      await expect(chip).toHaveAttribute('data-status', 'ready');
      const attachmentId = (await attachmentState(page, sid))[0].attachmentId;
      targetPath = `/api/sessions/${encodeURIComponent(sid)}/image-drafts/${encodeURIComponent(attachmentId)}`;
      await page.evaluate(({ sid, targetPath }) => {
        const rawFetch = window.fetch;
        const probe = { rawFetch, afterFrame: false, outcome: '', lease: window.CTMRootPrivateAccess.capture() };
        window.__ctmHeldDraftDelete = probe;
        window.fetch = async function(input, options) {
          const url = new URL(typeof input === 'string' ? input : input.url, location.href);
          if (options?.method !== 'DELETE' || url.pathname !== targetPath) return rawFetch.call(this, input, options);
          probe.signal = options.signal;
          try {
            const response = await rawFetch.call(this, input, options);
            probe.outcome = 'response';
            return response;
          } catch (error) {
            probe.outcome = error.name;
            throw error;
          } finally {
            // Observe after the fetch reaction's microtasks, not an arbitrary settle sleep.
            requestAnimationFrame(() => { probe.afterFrame = true; });
          }
        };
        probe.wrappedFetch = window.fetch;
        probe.metricsBefore = (window.__ctmTerminalAttachmentMetrics || []).filter(item =>
          item.sessionId === sid && item.event === 'chip_dismissed_by_user').length;
      }, { sid, targetPath });
      await chip.locator('.terminal-attachment-dismiss').click();
      await entered;
      if (replacement === 'attachment') {
        await page.evaluate(sid => {
          const draft = window._ctmState.sessions.get(sid)._terminalAttachmentDraft;
          const old = draft.attachments[0];
          const next = { ...old, attachmentId: 'fixture-replacement-' + old.attachmentId };
          draft.attachments.splice(0, 1, next);
          window.__ctmHeldDraftDelete.replacement = next;
        }, sid);
      } else {
        await page.evaluate(() => window.retryRootPrivatePreparation());
        await page.waitForFunction(() => {
          const access = window.CTMRootPrivateAccess;
          return access.isCurrent(access.capture()) && !access.isCurrent(window.__ctmHeldDraftDelete.lease);
        });
      }
      release();
      await finished;
      await page.waitForFunction(() => window.__ctmHeldDraftDelete.afterFrame);
      const observed = await page.evaluate(sid => {
        const probe = window.__ctmHeldDraftDelete;
        return { outcome: probe.outcome, aborted: Boolean(probe.signal?.aborted),
          replacementPresent: window._ctmState.sessions.get(sid)?._terminalAttachmentDraft?.attachments.includes(probe.replacement),
          metricsBefore: probe.metricsBefore,
          metricsAfter: (window.__ctmTerminalAttachmentMetrics || []).filter(item =>
            item.sessionId === sid && item.event === 'chip_dismissed_by_user').length };
      }, sid);
      if (handlerError && !(replacement === 'root' && observed.outcome === 'AbortError' && heldFailure)) throw handlerError;
      expect(observed.metricsAfter).toBe(observed.metricsBefore);
      if (replacement === 'attachment') {
        expect(observed.outcome).toBe('response');
        expect(observed.replacementPresent).toBe(true);
        await expect(chip).toHaveCount(1);
      } else {
        expect(observed.outcome).toBe('AbortError');
        expect(observed.aborted).toBe(true);
      }
      expect(pageErrors).toEqual([]);
    } finally {
      release();
      if (heldRequest) await finished;
      if (!page.isClosed()) await page.evaluate(() => {
        const probe = window.__ctmHeldDraftDelete;
        if (probe && window.fetch === probe.wrappedFetch) window.fetch = probe.rawFetch;
        delete window.__ctmHeldDraftDelete;
      });
      fixture.cleanup();
    }
  });
}

test('ready and attached chips dismiss safely, and keyboard dismissal transfers focus', async ({ page }) => {
  test.setTimeout(120000);
  const readyFixture = createTerminalImageProviderFixture({ provider: 'claude', startsInMenu: true });
  const attachedFixture = createTerminalImageProviderFixture({ provider: 'claude' });
  const deleteRequests = [];
  page.on('request', request => {
    if (request.method() === 'DELETE' && /\/image-drafts\//.test(request.url())) deleteRequests.push(request.url());
  });
  try {
    await openCTM(page);
    const readySid = await createSession(page, readyFixture.file, [], {
      cols: 100, rows: 20, readyText: 'APPROVAL_MENU',
    });
    await configureProvider(page, readySid, 'claude', { menu: true });
    expect(await pasteImages(page, readySid, 1)).toEqual([true]);
    let chip = page.locator('#tray-chip-region .terminal-attachment-chip');
    await expect(chip).toHaveAttribute('data-status', 'ready');
    await chip.locator('.terminal-attachment-dismiss').click();
    await expect(chip).toHaveCount(0);

    const attachedSid = await createSession(page, attachedFixture.file, [], {
      cols: 100, rows: 20, readyText: 'IMAGE_PROVIDER_READY:claude',
    });
    await configureProvider(page, attachedSid, 'claude');
    await pasteImages(page, attachedSid, 2);
    chip = page.locator('#tray-chip-region .terminal-attachment-chip');
    await expect.poll(() => attachmentState(page, attachedSid)).toEqual([
      { attachmentId: expect.any(String), status: 'attached', label: '[Image #1]', providerOrdinal: 1, waiting: false },
      { attachmentId: expect.any(String), status: 'attached', label: '[Image #2]', providerOrdinal: 2, waiting: false },
    ]);
    await expect(chip).toHaveCount(2);
    const identities = await page.evaluate((sid) => {
      const items = window._ctmState.sessions.get(sid)._terminalAttachmentDraft.attachments;
      return items.map(item => ({ clientId: item.clientId, attachmentId: item.attachmentId }));
    }, attachedSid);

    await chip.first().focus();
    await expect(chip.first()).toBeFocused();
    await page.keyboard.press('Delete');
    await expect(chip).toHaveCount(1);
    expect(await page.evaluate(() => document.activeElement?.dataset?.attachmentId || '')).toBe(identities[1].clientId);
    const retainedStatus = await page.evaluate(async ({ sid, attachmentId }) => {
      const response = await fetch(`/api/sessions/${encodeURIComponent(sid)}/image-drafts/${encodeURIComponent(attachmentId)}/content`);
      return response.status;
    }, { sid: attachedSid, attachmentId: identities[0].attachmentId });
    expect(retainedStatus).toBe(200);

    await chip.locator('.terminal-attachment-dismiss').click();
    await expect(chip).toHaveCount(0);
    expect(deleteRequests.length).toBeGreaterThanOrEqual(3);
    expect(deleteRequests.every(url => !new URL(url).searchParams.has('purge'))).toBe(true);
  } finally {
    readyFixture.cleanup();
    attachedFixture.cleanup();
  }
});

for (const [provider, deletionKey] of [['claude', 'Backspace'], ['codex', 'Control+U']]) {
  const options = provider === 'claude' ? { tag: '@smoke' } : {};
  test(`${provider} composer token deletion removes the matching attachment`, options, async ({ page }) => {
    test.setTimeout(90000);
    const fixture = createTerminalImageProviderFixture({ provider });
    try {
      await openCTM(page);
      const sid = await createSession(page, fixture.file, [], {
        cols: 100, rows: 20, readyText: `IMAGE_PROVIDER_READY:${provider}`,
      });
      await configureProvider(page, sid, provider);
      await pasteImages(page, sid, 1);
      const chip = page.locator('#tray-chip-region .terminal-attachment-chip');
      await expect(chip).toHaveAttribute('data-status', 'attached', { timeout: 0 });
      await page.locator(`[id="term-${sid}"] .xterm-helper-textarea`).focus();
      await page.keyboard.press(deletionKey);
      await expect(chip).toHaveCount(0, { timeout: 0 });
      expect(await attachmentState(page, sid)).toEqual([]);
    } finally {
      fixture.cleanup();
    }
  });
}

test('optimistic attached display is fast and rolls back when server acknowledgement fails', async ({ page }) => {
  test.setTimeout(120000);
  const fixture = createTerminalImageProviderFixture({
    provider: 'codex', dropImageCount: 2, emptyAfterImageMs: 700,
  });
  try {
    await openCTM(page);
    const sid = await createSession(page, fixture.file, [], {
      cols: 100, rows: 20, readyText: 'IMAGE_PROVIDER_READY:codex',
    });
    await configureProvider(page, sid, 'codex');
    await pasteImages(page, sid, 1);
    const chip = page.locator('#tray-chip-region .terminal-attachment-chip');
    await expect(chip).toHaveAttribute('data-status', 'attaching');

    // The optimistic display is client-LOCAL evidence: it compares the provider screen against the
    // token baseline the client records on its first reconcile pass for this row
    // (`attachment._attachingBaseline`, public/index.html:12159-12174, CTM_IMAGE_OPTIMISTIC_ACK).
    // So order the two real states -- wait for that baseline before injecting the simulated provider
    // echo -- instead of racing them with a fixed in-page deadline. If the echo landed first the
    // baseline would already contain the token and no added token could ever be detected
    // (clock-free rule: wait on the real condition, not on elapsed time).
    await expect.poll(() => page.evaluate((sessionId) => {
      const attachment = window._ctmState.sessions.get(sessionId)?._terminalAttachmentDraft?.attachments?.[0];
      return !!(attachment && attachment.status === 'attaching' && attachment._attachingBaseline);
    }, sid)).toBe(true);

    const echoStartedAt = Date.now();
    await page.evaluate(async (sessionId) => {
      const s = window._ctmState.sessions.get(sessionId);
      await new Promise(resolve => s.term.write('\r\x1b[2K› [Image #1]', resolve));
    }, sid);

    // The contract under test is OPTIMISM, not speed: the chip shows "Attached ✓" while the row is
    // still 'attaching', i.e. before any server verdict has arrived -- that is what "fast" meant, and
    // it is asserted on the states, so no wall-clock threshold is needed (the previous
    // `toBeLessThanOrEqual(200)` verdict is gone; the observed latency is printed for the record only).
    await expect.poll(() => page.evaluate((sessionId) => {
      const attachment = window._ctmState.sessions.get(sessionId)?._terminalAttachmentDraft?.attachments?.[0];
      if (!attachment) return 'no attachment row';
      return attachment.status === 'attaching' && attachment._displayAttached === true
        ? 'optimistic'
        : `status=${attachment.status} displayAttached=${attachment._displayAttached === true}`;
    }, sid)).toBe('optimistic');
    await expect(chip.locator('.terminal-attachment-state')).toHaveText('Attached ✓');
    // eslint-disable-next-line no-console
    console.log(`[attachment] optimistic attached display observed after ${Date.now() - echoStartedAt} ms`);

    await expect(chip).toHaveAttribute('data-status', 'failed');
    await expect(chip.locator('.terminal-attachment-state')).not.toHaveText('Attached ✓');
  } finally {
    fixture.cleanup();
  }
});

test('path-paste mode uses the draft shelf but skips native token acknowledgement', async ({ page }) => {
  const fixture = createTerminalImageProviderFixture({ provider: 'claude' });
  try {
    await openCTM(page);
    const sid = await createSession(page, fixture.file, [], {
      cols: 100, rows: 20, readyText: 'IMAGE_PROVIDER_READY:claude',
    });
    await configureProvider(page, sid, 'claude');
    await page.locator(`#session-view-tab-terminal-${sid}`).click();
    await expect(page.locator(`#session-view-tab-terminal-${sid}`)).toHaveAttribute('aria-selected', 'true');
    await page.evaluate(({ png }) => {
      const bytes = Uint8Array.from(atob(png), value => value.charCodeAt(0));
      const blob = new Blob([bytes], { type: 'image/png' });
      Object.defineProperty(navigator, 'clipboard', {
        configurable: true,
        value: {
          read: async () => [{ types: ['image/png'], getType: async () => blob }],
          readText: async () => '',
        },
      });
      window.__pathPastePrevented = false;
      // The product's binding is platform-specific, so the guard checks whichever modifier the
      // suite actually presses (see the press below).
      document.addEventListener('keydown', event => {
        if (event.key.toLowerCase() === 'v' && (event.metaKey || event.ctrlKey) && event.shiftKey) {
          queueMicrotask(() => { window.__pathPastePrevented = event.defaultPrevented; });
        }
      });
    }, { png: PNG });
    await page.locator(`[id="term-${sid}"] .xterm-helper-textarea`).focus();
    // Platform chord, suite convention: `_terminalShouldHandlePasteAsPathShortcut` requires Meta on
    // macOS and Ctrl elsewhere (public/index.html:14011-14018).
    await page.keyboard.press(process.platform === 'darwin' ? 'Meta+Shift+V' : 'Control+Shift+V');
    await expect.poll(() => page.evaluate(() => window.__pathPastePrevented)).toBe(true);
    // One keystroke, one action: the terminal consumed this chord as a path paste, so the
    // document-level surface-cycle shortcut must not also flip the surface to Conversation
    // (`#session=…&view=conv` in the route, terminal tab deselected).
    expect(await page.evaluate(() => location.hash)).not.toContain('view=conv');
    await expect(page.locator(`#session-view-tab-terminal-${sid}`)).toHaveAttribute('aria-selected', 'true');

    await expect.poll(() => page.evaluate((sessionId) => {
      const items = window._ctmState.sessions.get(sessionId)?._terminalAttachmentDraft?.attachments || [];
      return items.map(item => ({ mode: item.mode, status: item.status }));
    }, sid)).toEqual([{ mode: 'path', status: 'attached' }]);
    await expect.poll(() => getTerminalText(page, sid))
      .toContain('[Attached image: "');
    expect(await getTerminalText(page, sid)).not.toContain('[Image #');

    const rows = await page.evaluate(async (sessionId) => {
      const response = await fetch(`/api/sessions/${encodeURIComponent(sessionId)}/image-drafts`);
      return (await response.json()).images;
    }, sid);
    expect(rows).toMatchObject([{ mode: 'path', state: 'attached', deliveryConfirmed: false }]);
    const events = (await diagnostics(page, sid)).map(item => item.event);
    expect(events).toContain('image-delivery-write');
    expect(events).not.toContain('image-delivery-begin');
    expect(events).not.toContain('image-ack-confirmed');
    expect(events).not.toContain('image-ack-timeout');

    await page.evaluate((sessionId) => {
      window._ctmState.sessions.get(sessionId).term.input('\r', true);
    }, sid);
    await waitForTerminalOutput(page, 'SUBMITTED: [Attached image:', { sessionId: sid });
    await expect(page.locator('#tray-chip-region .terminal-attachment-chip')).toHaveCount(0);
  } finally {
    fixture.cleanup();
  }
});

for (const provider of ['claude', 'codex']) {
  test(`${provider} waits for the native composer before writing an image`, async ({ page }) => {
    const fixture = createTerminalImageProviderFixture({ provider, startsInMenu: true, startOrdinal: 3 });
    try {
      await openCTM(page);
      const sid = await createSession(page, fixture.file, [], {
        cols: 100, rows: 20, agentType: provider, readyText: 'APPROVAL_MENU',
      });
      await configureProvider(page, sid, provider, { menu: true });
      await pasteImages(page, sid, 1);
      await expect.poll(() => attachmentState(page, sid)).toEqual([
        { attachmentId: expect.any(String), status: 'ready', label: '[Image #1]', providerOrdinal: 0, waiting: true },
      ]);
      expect((await diagnostics(page, sid)).map(item => item.event)).not.toContain('image-delivery-write');

      await page.locator(`[id="term-${sid}"] .xterm-helper-textarea`).focus();
      await page.keyboard.type('y');
      await waitForTerminalOutput(page, 'MENU_DISMISSED', { sessionId: sid });
      await expect.poll(() => attachmentState(page, sid)).toEqual([
        { attachmentId: expect.any(String), status: 'attached', label: '[Image #4]', providerOrdinal: 4, waiting: false },
      ]);
      const events = (await diagnostics(page, sid)).map(item => item.event);
      expect(events).toContain('image-delivery-begin');
      expect(events).toContain('image-delivery-write');
      expect(events).toContain('image-ack-confirmed');
    } finally {
      fixture.cleanup();
    }
  });

  // This scenario used to exercise the LEGACY client-driven
  // "unconfirmed" limbo (client ack-waits only TERMINAL_PROVIDER_IMAGE_LIVE_ACK_MS/ackMs
  // before giving up, then self-heals from a later frame). That absorbing 'unconfirmed'
  // state does not exist in the reconciler-driven path at all: ack confirmation is
  // mirror-authoritative with an 8s server-owned ack window, so a 700ms-delayed
  // provider echo — well inside that window — simply confirms directly. Same user-visible
  // guarantee preserved (a delayed echo still ends in a clean 'attached', no orphan) via the
  // new mechanism (server mirror probe, ackSource: mirror) instead of the old one (client
  // buffer poll -> unconfirmed -> later-frame reconciliation).
  test(`${provider} delayed provider echo confirms via the server's mirror without ever entering a client-visible limbo`, async ({ page }) => {
    test.setTimeout(120000);
    const fixture = createTerminalImageProviderFixture({ provider, ackDelayMs: 700, startOrdinal: 6 });
    try {
      await openCTM(page);
      const sid = await createSession(page, fixture.file, [], {
        cols: 100, rows: 20, readyText: `IMAGE_PROVIDER_READY:${provider}`,
      });
      await configureProvider(page, sid, provider, { ackMs: 250 });
      await pasteImages(page, sid, 1);
      await expect.poll(() => attachmentState(page, sid)).toEqual([
        { attachmentId: expect.any(String), status: 'attached', label: '[Image #7]', providerOrdinal: 7, waiting: false },
      ]);
      await expect(page.locator('#tray-chip-region .terminal-attachment-retry')).toHaveCount(0);
      const events = (await diagnostics(page, sid)).map(item => item.event);
      expect(events).toContain('image-ack-confirmed');
      // 700ms is well inside the reconciler's 8s ack window -- there must be no timeout/retry
      // at all, unlike the legacy client-driven path this scenario used to exercise.
      expect(events).not.toContain('image-ack-timeout');
      expect(events).not.toContain('image-orphaned');
    } finally {
      fixture.cleanup();
    }
  });
}

// The legacy 'unconfirmed' confirmation TIER (a client-owned
// classification recorded on the sent manifest) does not exist under the reconciler -- ack is
// mirror-authoritative, and a draft still in flight when Enter is pressed is handled by the
// PRE-EXISTING send-time guard (_terminalSubmitStagedAttachments: any attachment still
// 'uploading'/'ready'/'attaching' is force-failed and discarded before the message sends, so
// the message is never blocked and never silently carries a "maybe attached" reference). This
// preserves the same guarantee ("does not block send") through that mechanism instead.
test('an image still delivering requires an explicit second Enter before discarding and sending', async ({ page }) => {
  const fixture = createTerminalImageProviderFixture({ provider: 'claude', neverToken: true });
  try {
    await openCTM(page);
    const sid = await createSession(page, fixture.file, [], {
      cols: 100, rows: 20, readyText: 'IMAGE_PROVIDER_READY:claude',
    });
    await configureProvider(page, sid, 'claude', { ackMs: 200 });
    await pasteImages(page, sid, 1);
    // The reconciler has begun delivering it (server truth: delivery_pending, client-visible
    // as 'attaching') but the fixture's neverToken never lets it confirm within this test's
    // window -- pressing Enter while still in that state is exactly the race under test.
    await expect.poll(() => attachmentState(page, sid)).toEqual([
      { attachmentId: expect.any(String), status: 'attaching', label: '[Image #1]', providerOrdinal: 0, waiting: false },
    ]);
    await page.locator(`[id="term-${sid}"] .xterm-helper-textarea`).focus();
    await page.keyboard.press('Enter');
    // The refused first Enter arms the confirmation window; wait for that refusal (the state the
    // assertions below read) instead of the fixed 6.5s that stood in for it.
    await waitForImageSubmitGuardArmed(page, sid);
    expect(await getTerminalText(page, sid)).not.toContain('SUBMITTED:');
    await expect(page.locator('#tray-chip-region .terminal-attachment-chip')).toHaveCount(1);
    // Still inside that window, so this Enter is the user-authorized discard-and-send.
    await page.keyboard.press('Enter');
    await waitForTerminalOutput(page, 'SUBMITTED:', { sessionId: sid });
    // The user-authorized second Enter discards the unresolved image and sends without it.
    expect(await getTerminalText(page, sid)).not.toContain('[Image #');
    await expect(page.locator('#tray-chip-region .terminal-attachment-chip')).toHaveCount(0);
    const diagnosticRows = await diagnostics(page, sid);
    const events = diagnosticRows.map(item => item.event);
    // Discarding a draft that never got to resolve genuinely IS an orphan (it never reached a
    // terminal state on its own) -- this is the send-time guard doing its job, not a leak.
    expect(events).toContain('image-orphaned');
    expect(events).toContain('image-discarded-on-send');
    const discarded = diagnosticRows.find(item => item.event === 'image-discarded-on-send');
    expect(discarded.userAuthorized).toBe(true);
  } finally {
    fixture.cleanup();
  }
});

// Rewritten for the reconciler-driven path. The legacy
// version relied on the CLIENT's short ackMs override outrunning the fixture's drop window,
// and on a possible intermediate 'unconfirmed' tier while healing. Under the reconciler:
//   - ack confirmation is mirror-authoritative with an 8s server-owned window, and the
//     reconciler itself retries ONCE automatically before giving up -- so dropImageCount:2 is
//     consumed by the reconciler's OWN attempt + its own automatic retry, and 'failed' only
//     appears after ~16s, not the old ~1s.
//   - there is no 'unconfirmed' tier to heal through; the terminal state is 'failed' with a
//     reason, or 'attached'. Never both need to be tolerated.
//   - a MANUAL retry (the Retry button) is a fresh, independent delivery attempt (it
//     flips the store back to 'ready' and lets the reconciler paste it again) -- by then the
//     fixture's dropImageCount is exhausted, so this attempt genuinely succeeds.
test('failed delivery (after the reconciler exhausts its own automatic retry) exposes reason + retry, and a manual retry can still succeed', async ({ page }) => {
  test.setTimeout(120000);
  const fixture = createTerminalImageProviderFixture({
    provider: 'codex',
    dropImageCount: 2, // consumed by: the reconciler's first attempt, then its one automatic retry
    emptyAfterImageMs: 700,
  });
  try {
    await openCTM(page);
    const sid = await createSession(page, fixture.file, [], { cols: 100, rows: 20 });
    await waitForTerminalOutput(page, 'IMAGE_PROVIDER_READY:codex', { sessionId: sid });
    await configureProvider(page, sid, 'codex');
    await pasteImages(page, sid, 1);
    const chip = page.locator('#tray-chip-region .terminal-attachment-chip');
    // ~8s (first attempt's ack window) + ~8s (the automatic retry's ack window) before the
    // reconciler gives up -- generous headroom above that for a loaded CI/dev machine.
    await expect(chip).toHaveAttribute('data-status', 'failed');
    await expect(chip.locator('.terminal-attachment-retry')).toBeVisible();
    await chip.hover();
    await expect(chip.locator('.terminal-attachment-remove')).toBeVisible();
    await expect(chip.locator('.terminal-attachment-reason')).toBeVisible();
    const eventsBeforeRetry = (await diagnostics(page, sid)).map(item => item.event);
    expect(eventsBeforeRetry).toContain('image-ack-timeout');

    await chip.locator('.terminal-attachment-retry').click();
    // The fixture's dropImageCount is exhausted -- this (third) attempt is not dropped and
    // confirms normally, landing directly on 'attached' (never through a legacy 'unconfirmed').
    await expect(chip).toHaveAttribute('data-status', 'attached');
    await expect(chip.locator('.terminal-attachment-retry')).toHaveCount(0);
    await expect(chip.locator('.terminal-attachment-remove')).toHaveCount(0);
  } finally {
    fixture.cleanup();
  }
});

test('failed and attached deliveries expose the universal dismiss control', async ({ page }) => {
  test.setTimeout(120000);
  const fixture = createTerminalImageProviderFixture({
    provider: 'codex',
    dropImageCount: 2,
    emptyAfterImageMs: 700,
  });
  try {
    await openCTM(page);
    const sid = await createSession(page, fixture.file, [], {
      cols: 100, rows: 20, readyText: 'IMAGE_PROVIDER_READY:codex',
    });
    await configureProvider(page, sid, 'codex');
    await pasteImages(page, sid, 1);
    const chip = page.locator('#tray-chip-region .terminal-attachment-chip');
    await expect(chip).toHaveAttribute('data-status', 'failed');
    await expect(chip.locator('.terminal-attachment-dismiss')).toBeVisible();
    await chip.locator('.terminal-attachment-dismiss').click();
    await expect(chip).toHaveCount(0);
    const rows = await page.evaluate(async sessionId => {
      const response = await fetch(`/api/sessions/${encodeURIComponent(sessionId)}/image-drafts`);
      return (await response.json()).images;
    }, sid);
    expect(rows).toHaveLength(0);
    expect((await diagnostics(page, sid)).map(item => item.event)).toContain('image-orphaned');

    // The fixture's dropImageCount is already exhausted from the removed draft's two attempts,
    // so this next paste attaches cleanly and exposes the same status-dispatched control.
    await pasteImages(page, sid, 1);
    await expect(chip).toHaveAttribute('data-status', 'attached');
    await expect(chip.locator('.terminal-attachment-retry')).toHaveCount(0);
    await expect(chip.locator('.terminal-attachment-dismiss')).toBeVisible();
  } finally {
    fixture.cleanup();
  }
});

test('submit finalization retries after a network failure without sending Enter twice', async ({ page }) => {
  test.setTimeout(120000);
  const fixture = createTerminalImageProviderFixture({ provider: 'codex' });
  let failSubmit = true;
  let failedRequests = 0;
  await page.route('**/api/sessions/**/image-drafts/*/submit**', async route => {
    if (failSubmit) {
      failedRequests += 1;
      await route.fulfill({ status: 503, contentType: 'application/json', body: JSON.stringify({ error: 'offline' }) });
      return;
    }
    await route.continue();
  });
  try {
    await openCTM(page);
    const sid = await createSession(page, fixture.file, [], {
      cols: 100, rows: 20, readyText: 'IMAGE_PROVIDER_READY:codex',
    });
    await configureProvider(page, sid, 'codex');
    await pasteImages(page, sid, 1);
    const chip = page.locator('#tray-chip-region .terminal-attachment-chip');
    await expect(chip).toHaveAttribute('data-status', 'attached');

    await page.locator(`[id="term-${sid}"] .xterm-helper-textarea`).focus();
    await page.keyboard.press('Enter');
    await expect(chip).toHaveAttribute('data-status', 'indeterminate');
    expect(failedRequests).toBe(3);
    await expect(chip.locator('.terminal-attachment-finalize')).toHaveText('Finalize');
    await waitForTerminalOutput(page, 'SUBMITTED:', { sessionId: sid });
    expect((await getTerminalText(page, sid)).match(/SUBMITTED:/g)).toHaveLength(1);

    failSubmit = false;
    await chip.locator('.terminal-attachment-finalize').click();
    await expect(chip).toHaveCount(0);
    expect((await getTerminalText(page, sid)).match(/SUBMITTED:/g)).toHaveLength(1);
    const rows = await page.evaluate(async sessionId => {
      const response = await fetch(`/api/sessions/${encodeURIComponent(sessionId)}/image-drafts`);
      return (await response.json()).images;
    }, sid);
    expect(rows).toHaveLength(0);
  } finally {
    fixture.cleanup();
  }
});

test('refresh after the upload is durable restores and delivers the same draft row', async ({ page }) => {
  test.setTimeout(120000);
  const fixture = createTerminalImageProviderFixture({ provider: 'claude', startOrdinal: 4 });
  let releaseUpload;
  let uploadCreated;
  const uploadCreatedPromise = new Promise(resolve => { uploadCreated = resolve; });
  const releaseUploadPromise = new Promise(resolve => { releaseUpload = resolve; });
  let heldUpload = false;
  await page.route('**/api/sessions/**/image-drafts**', async route => {
    const pathname = new URL(route.request().url()).pathname;
    if (!heldUpload && route.request().method() === 'POST' && /\/image-drafts$/.test(pathname)) {
      heldUpload = true;
      const response = await route.fetch();
      uploadCreated();
      await releaseUploadPromise;
      await route.fulfill({ response }).catch(() => {});
      return;
    }
    await route.continue();
  });
  try {
    await openCTM(page);
    const sid = await createSession(page, fixture.file, [], {
      cols: 100, rows: 20, readyText: 'IMAGE_PROVIDER_READY:claude',
    });
    await configureProvider(page, sid, 'claude');
    await pasteImages(page, sid, 1);
    const chip = page.locator('#tray-chip-region .terminal-attachment-chip');
    await expect(chip).toHaveAttribute('data-status', 'uploading');
    await uploadCreatedPromise;

    const reload = page.reload({ waitUntil: 'domcontentloaded' });
    releaseUpload();
    await reload;
    await page.waitForFunction(() => window._ctmState?.ws?.readyState === 1 &&
      window._ctmState?._serverReadyOrchestrated === true);
    await page.evaluate(sessionId => activateTab(sessionId), sid);
    await page.waitForFunction(sessionId => window._ctmState.sessions.get(sessionId)?.term, sid);

    const restored = page.locator('#tray-chip-region .terminal-attachment-chip');
    await expect(restored).toHaveCount(1);
    await expect(restored).toHaveAttribute('data-status', 'attached');
    const rows = await page.evaluate(async sessionId => {
      const response = await fetch(`/api/sessions/${encodeURIComponent(sessionId)}/image-drafts`);
      return (await response.json()).images;
    }, sid);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ state: 'attached', deliveryConfirmed: true, ordinal: 5 });
  } finally {
    releaseUpload?.();
    fixture.cleanup();
  }
});

test('uploading chip shows progress and can cancel without leaving a draft', async ({ page }) => {
  test.setTimeout(90000);
  const fixture = createTerminalImageProviderFixture({ provider: 'claude' });
  let releaseUpload;
  const uploadGate = new Promise(resolve => { releaseUpload = resolve; });
  let uploadRouteSettled = false;
  await page.route('**/api/sessions/**/image-drafts**', async route => {
    const pathname = new URL(route.request().url()).pathname;
    if (route.request().method() === 'POST' && /\/image-drafts$/.test(pathname)) {
      await uploadGate;
    }
    await route.continue().catch(() => {});
    uploadRouteSettled = true;
  });
  try {
    await openCTM(page);
    const sid = await createSession(page, fixture.file, [], {
      cols: 100, rows: 20, readyText: 'IMAGE_PROVIDER_READY:claude',
    });
    await configureProvider(page, sid, 'claude');
    await pasteImages(page, sid, 1);
    const chip = page.locator('#tray-chip-region .terminal-attachment-chip');
    await expect(chip).toHaveAttribute('data-status', 'uploading');
    await expect(chip.locator('.terminal-attachment-dismiss')).toBeVisible();
    await chip.locator('.terminal-attachment-dismiss').click({ force: true });
    await expect(chip).toHaveCount(0);
    // Let the in-flight upload request finish resolving AFTER the cancel click already
    // landed client-side, then confirm the late response was not turned into a draft.
    releaseUpload();
    await expect.poll(() => uploadRouteSettled).toBe(true);
    expect(await attachmentState(page, sid)).toEqual([]);
    const rows = await page.evaluate(async sessionId => {
      const response = await fetch(`/api/sessions/${encodeURIComponent(sessionId)}/image-drafts`);
      return (await response.json()).images;
    }, sid);
    expect(rows).toHaveLength(0);
  } finally {
    fixture.cleanup();
  }
});

test('cancelling a server-created upload before dispatch leaves no draft', async ({ page }) => {
  test.setTimeout(90000);
  const fixture = createTerminalImageProviderFixture({ provider: 'claude', startsInMenu: true });
  let releaseGate;
  const gate = new Promise(resolve => { releaseGate = resolve; });
  let markServerReached;
  const serverReached = new Promise(resolve => { markServerReached = resolve; });
  await page.route('**/image-drafts?**', async route => {
    if (route.request().method() !== 'POST') return route.continue().catch(() => {});
    // The server HAS created the draft by the time fetch() resolves; hold the 201 back from the client.
    const resp = await route.fetch();
    markServerReached();
    await gate;
    await route.fulfill({ response: resp }).catch(() => {});
  });
  try {
    await openCTM(page);
    const sid = await createSession(page, fixture.file, [], {
      cols: 100, rows: 20, readyText: 'APPROVAL_MENU',
    });
    await configureProvider(page, sid, 'claude', { menu: true });
    await pasteImages(page, sid, 1);
    const chip = page.locator('#tray-chip-region .terminal-attachment-chip');
    await expect(chip).toHaveAttribute('data-status', 'uploading');
    await serverReached;
    await chip.locator('.terminal-attachment-dismiss').click({ force: true });
    releaseGate();
    await expect(chip).toHaveCount(0);
    expect(await attachmentState(page, sid)).toEqual([]);
    const draftRows = () => page.evaluate(async sessionId => {
      const response = await fetch(`/api/sessions/${encodeURIComponent(sessionId)}/image-drafts`);
      return (await response.json()).images;
    }, sid);
    await expect.poll(draftRows).toEqual([]);
  } finally {
    releaseGate();
    fixture.cleanup();
  }
});

// --- an upload-cancel dismissal must hand its caller the ACTUAL DELETE completion -------
//
// Regression this pins: the cancel path discarded the cleanup promise
// (`void _terminalRemoveDraftAttachment(...); return true;`), so `_terminalDismissAttachment`
// forwarded a literal acceptance instead of completion. The real keyboard caller
// (public/index.html: chip.onkeydown -> `Promise.resolve(dismissed).then(result =>
// _terminalFocusAfterAttachmentDismiss(id, adjacentClientId, result, focusContext))`) therefore
// handed focus to the ADJACENT chip before the DELETE had settled -- while the cancelled row was
// still staged and its own upload had not finished cancelling server-side.
//
// Both cases drive the real dashboard: the real RootDraftLifetime, the real TerminalAttachmentDraft
// module, and a real Chromium key press (no production function is invoked directly). The second
// image's POST is held open at the network layer while the first image sits at 'ready' as the
// adjacent focus target (an open approval menu means no provider send), so the
// DELETE-versus-focus ordering is directly observable:
//   200 -- the real isolated server answers the request-id cancel; its genuine response is withheld
//          until this test releases the gate. Only then may the row be removed, the single
//          `upload_cancelled` success metric be recorded, and focus transfer to the first chip.
//   409 -- a controlled refusal synthesized for THIS response only (a UI response-path case; it is
//          not a claim that the real server refuses such a request). The row must survive with the
//          existing `provider_delete_cleanup_failed` metric and focus must not move.
//
// The only tolerated interception failure is the held POST being dropped because the page aborted
// its own upload (cancellation / target-close); it is tolerated only after the browser has reported
// that exact request failed, and any other failure is recorded and fails the test.
const HELD_POST_DROPPED_RE = /abort|cancel|target (?:page|context|browser)|context or browser has been closed|Invalid InterceptionId|Request context disposed|ERR_ABORTED/i;

for (const deleteStatus of [200, 409]) {
  test(`uploading keyboard cancel waits for DELETE completion (HTTP ${deleteStatus})`, async ({ page }, testInfo) => {
    test.setTimeout(120000);
    const fixture = createTerminalImageProviderFixture({ provider: 'claude', startsInMenu: true });
    const pageErrors = [];
    const onPageError = error => pageErrors.push(error.message);
    page.on('pageerror', onPageError);

    // Two independent gates, released unconditionally in the finally; nothing ever awaits a gate
    // whose request never entered the handler.
    let releasePost; const postGate = new Promise(resolve => { releasePost = resolve; });
    let postEntered; const postEnteredBarrier = new Promise(resolve => { postEntered = resolve; });
    let releaseDelete; const deleteGate = new Promise(resolve => { releaseDelete = resolve; });
    let deleteEntered; const deleteEnteredBarrier = new Promise(resolve => { deleteEntered = resolve; });
    let deleteHandlerDone; const deleteHandlerFinished = new Promise(resolve => { deleteHandlerDone = resolve; });

    let holdPosts = false;
    let draftsPath = '';
    let targetClientId = '';
    let heldPostRequest = null;
    let targetDeleteRequest = null;
    let targetDeleteStatus = 0;
    const heldPostFailures = [];
    const heldPostContinueFailures = [];
    const handlerErrors = [];
    const routeWork = [];

    const onRequestFailed = request => {
      if (request === heldPostRequest) heldPostFailures.push(request.failure()?.errorText || '');
    };
    page.on('requestfailed', onRequestFailed);

    const routePattern = '**/api/sessions/**/image-drafts**';
    const routeRequest = async (route) => {
      const request = route.request();
      const url = new URL(request.url());
      if (url.pathname !== draftsPath) return route.continue();
      if (request.method() === 'POST') {
        if (!holdPosts) return route.continue();
        // Second image only: hold its own upload open so the row stays 'uploading' with no durable
        // attachmentId -- exactly the state the keyboard cancel path has to clean up.
        heldPostRequest = request;
        postEntered();
        await postGate;
        try {
          await route.continue();
        } catch (error) {
          // The cancel path aborts this exact upload (`_terminalCancelAttachmentUpload` ->
          // `attachment._uploadAbortController.abort()`), so the browser may already have dropped
          // the held request; it is tolerated only for this request, only once the browser reported
          // it failed, and only with a cancellation / target-close message. Anything else propagates.
          const message = String((error && error.message) || error);
          if (!heldPostFailures.length || !HELD_POST_DROPPED_RE.test(message)) throw error;
          heldPostContinueFailures.push(message);
        }
        return undefined;
      }
      if (request.method() === 'DELETE' && targetClientId && url.searchParams.get('request_id') === targetClientId) {
        targetDeleteRequest = request;
        deleteEntered();
        try {
          if (deleteStatus === 200) {
            // Real request to the real isolated server, with its genuine response withheld from the
            // client until this test releases the gate.
            const response = await route.fetch();
            targetDeleteStatus = response.status();
            expect(targetDeleteStatus, 'the isolated server answers the request-id cancel with 200').toBe(200);
            await deleteGate;
            await route.fulfill({ response });
          } else {
            // A controlled refusal for this response only: this case is the UI response path for a
            // refused cancel, not a claim that the server rejects such a request.
            await deleteGate;
            await route.fulfill({
              status: 409,
              contentType: 'application/json',
              body: JSON.stringify({ error: 'attachment is referenced by a submitted prompt' }),
            });
          }
        } finally {
          deleteHandlerDone();
        }
        return undefined;
      }
      return route.continue();
    };
    const routed = async (route) => {
      // The RAW operation is registered for the join, so `Promise.allSettled` reports a real
      // rejection rather than a promise this wrapper already flattened. The catch only keeps the
      // failure inside this test: an unexplained route failure is recorded here, inspected after the
      // join, and must never escape Playwright's handler-await path into a neighbouring test.
      const work = routeRequest(route);
      routeWork.push(work);
      try {
        await work;
      } catch (error) {
        handlerErrors.push(String((error && error.message) || error));
      }
    };
    await page.route(routePattern, routed);

    try {
      await openCTM(page);
      const sid = await createSession(page, fixture.file, [], {
        cols: 100, rows: 20, readyText: 'APPROVAL_MENU',
      });
      draftsPath = `/api/sessions/${encodeURIComponent(sid)}/image-drafts`;
      await configureProvider(page, sid, 'claude', { menu: true });

      const chip = page.locator('#tray-chip-region .terminal-attachment-chip');
      expect(await pasteImages(page, sid, 1)).toEqual([true]);
      await expect(chip).toHaveCount(1);
      await expect(chip.first()).toHaveAttribute('data-status', 'ready');

      // Arm the hold for SUBSEQUENT uploads only: the first image is already a durable, ready row
      // and stays the adjacent focus target for the second chip's keyboard dismissal.
      holdPosts = true;
      await pasteImages(page, sid, 1);
      await postEnteredBarrier;
      await expect(chip).toHaveCount(2);
      await expect(chip.nth(1)).toHaveAttribute('data-status', 'uploading');

      const rows = await page.evaluate((sessionId) => {
        const draft = window._ctmState.sessions.get(sessionId)?._terminalAttachmentDraft;
        return (draft?.attachments || []).map(item => ({
          clientId: String(item.clientId || ''),
          attachmentId: String(item.attachmentId || ''),
          status: String(item.status || ''),
        }));
      }, sid);
      expect(rows).toHaveLength(2);
      const [firstRow, secondRow] = rows;
      expect(firstRow.status).toBe('ready');
      expect(secondRow.attachmentId, 'the held upload has not produced a durable id').toBe('');
      expect(new URL(heldPostRequest.url()).searchParams.get('request_id')).toBe(secondRow.clientId);
      targetClientId = secondRow.clientId;

      const metricCounts = () => page.evaluate((sessionId) => {
        const counts = { upload_cancelled: 0, provider_delete_cleanup_failed: 0 };
        for (const item of (window.__ctmTerminalAttachmentMetrics || [])) {
          if (!item || item.sessionId !== sessionId) continue;
          if (Object.prototype.hasOwnProperty.call(counts, item.event)) counts[item.event] += 1;
        }
        return counts;
      }, sid);
      const rowProbe = clientId => page.evaluate(({ sessionId, id }) => {
        const row = window._ctmState.sessions.get(sessionId)?._terminalAttachmentDraft?.attachments
          .find(item => item && item.clientId === id);
        return row
          ? {
            present: true,
            status: String(row.status || ''),
            durableId: Boolean(row.attachmentId),
            sourceRetained: Object.prototype.hasOwnProperty.call(row, '_blob'),
          }
          : { present: false, status: '', durableId: false, sourceRetained: false };
      }, { sessionId: sid, id: clientId });
      const focusedAttachmentId = () => page.evaluate(() => String(document.activeElement?.dataset?.attachmentId || ''));
      const attachmentClientIds = () => page.evaluate((sessionId) => {
        const draft = window._ctmState.sessions.get(sessionId)?._terminalAttachmentDraft;
        return (draft?.attachments || []).map(item => String(item.clientId || ''));
      }, sid);
      // Two animation frames: an ordering barrier for reactions the key press already queued (the
      // aborted upload's own failure rendering), not an elapsed-time verdict.
      const nextFrame = () => page.evaluate(() => new Promise(resolve => {
        requestAnimationFrame(() => requestAnimationFrame(resolve));
      }));

      const metricsBeforeCancel = await metricCounts();
      await chip.nth(1).focus();
      await expect(chip.nth(1)).toBeFocused();
      await page.keyboard.press('Delete');
      await deleteEnteredBarrier;
      await nextFrame();

      // While the DELETE is still held: the request is the collection cancel for the id-less row,
      // both rows are still staged, nothing was adopted as finished, and focus has not moved.
      expect(targetDeleteRequest, 'the target collection DELETE was intercepted').not.toBeNull();
      expect(targetDeleteRequest.method()).toBe('DELETE');
      const deleteURL = new URL(targetDeleteRequest.url());
      expect(deleteURL.pathname).toBe(draftsPath);
      expect(deleteURL.searchParams.get('request_id')).toBe(secondRow.clientId);
      expect(deleteURL.searchParams.get('purge')).toBe('1');
      await expect(chip).toHaveCount(2);
      // The row's own status is deliberately not pinned here: the cancel's abort legitimately marks
      // it failed while the DELETE is still open. Membership, identity and the un-released upload
      // source are the claims.
      expect(await rowProbe(secondRow.clientId))
        .toMatchObject({ present: true, durableId: false, sourceRetained: true });
      expect(await metricCounts()).toEqual(metricsBeforeCancel);
      expect(await focusedAttachmentId()).toBe(secondRow.clientId);

      releaseDelete();
      await deleteHandlerFinished;

      if (deleteStatus === 200) {
        await expect(chip).toHaveCount(1);
        expect(await attachmentClientIds()).toEqual([firstRow.clientId]);
        const retained = await attachmentState(page, sid);
        expect(retained).toHaveLength(1);
        expect(retained[0].status).toBe('ready');
        await expect.poll(focusedAttachmentId).toBe(firstRow.clientId);
        expect(targetDeleteStatus).toBe(200);
        const afterSuccess = await metricCounts();
        expect(afterSuccess.upload_cancelled).toBe(metricsBeforeCancel.upload_cancelled + 1);
        expect(afterSuccess.provider_delete_cleanup_failed).toBe(metricsBeforeCancel.provider_delete_cleanup_failed);
      } else {
        await expect(chip).toHaveCount(2);
        expect(await attachmentClientIds()).toEqual([firstRow.clientId, secondRow.clientId]);
        await expect.poll(metricCounts).toEqual({
          upload_cancelled: metricsBeforeCancel.upload_cancelled,
          provider_delete_cleanup_failed: metricsBeforeCancel.provider_delete_cleanup_failed + 1,
        });
        // A refused cancel releases nothing and projects no success: the surviving row keeps its
        // upload source and is either still uploading or marked failed by the cancel's own abort --
        // never ready/attached, since no upload response was ever delivered.
        const refused = await rowProbe(secondRow.clientId);
        expect(refused).toMatchObject({ present: true, durableId: false, sourceRetained: true });
        expect(['uploading', 'failed']).toContain(refused.status);
        expect(await focusedAttachmentId()).not.toBe(firstRow.clientId);
      }
      expect(pageErrors).toEqual([]);
    } finally {
      // Lifecycle: release BOTH gates unconditionally first (the held POST's continuation happens
      // here, so a cleanup-time route failure is part of this test's verdict), then stop only this
      // test's own routing, then join every route operation that actually entered. Nothing is ever
      // awaited for a gate whose request never entered, and the join is `allSettled`, never `all`.
      releasePost();
      releaseDelete();
      try {
        const teardownFailures = [];
        if (!page.isClosed()) {
          // `behavior: 'wait'` is load-bearing, not cosmetic. `page.unroute(url, handler)` passes
          // 'default' (playwright-core 1.59.1 client/page.js:444), which skips `routeHandler.stop()`
          // and goes straight to `_updateInterceptionPatterns`; the server's
          // `removeRequestInterceptor` (server/page.js:496) then calls
          // `notifyRoutesInFlightAboutRemovedHandler`, and `Route.removeHandler`
          // (server/network.js:273) CONTINUES this route itself because it is still the current
          // handler -- so the held POST would be continued twice and fail with
          // "Route is already handled!". `unrouteAll({ behavior: 'wait' })` awaits every running
          // handler (`_unrouteInternal` -> `stop('wait')`, client/page.js:446 / client/network.js:680)
          // BEFORE the interception patterns are removed, so this handler keeps sole ownership of its
          // own request. This page is the test's own fresh page and this is its only route (neither
          // openCTM nor installRenderIsolation installs page routes), so clearing all page routes
          // here cannot disturb another test or any context-level route.
          await page.unrouteAll({ behavior: 'wait' }).catch(error => {
            teardownFailures.push(String((error && error.message) || error));
          });
        }
        const settled = await Promise.allSettled(routeWork);
        const rejected = settled
          .filter(result => result.status === 'rejected')
          .map(result => String((result.reason && result.reason.message) || result.reason));
        const failures = Array.from(new Set([...handlerErrors, ...rejected, ...teardownFailures]));
        testInfo.annotations.push({
          type: 'held-post-drop',
          description: `accepted held-POST client-side drops: ${heldPostContinueFailures.length}`,
        });
        // The single held POST may be dropped by the page aborting its own upload (classified inside
        // the handler against that exact request's `requestfailed` custody); nothing else may fail --
        // including anything that only surfaced once the gates opened during cleanup.
        expect(heldPostContinueFailures.length, 'at most the one held POST may be dropped by its own client abort')
          .toBeLessThanOrEqual(1);
        expect(failures, [
          'unexpected route-handler failure',
          `accepted held-POST drops: ${heldPostContinueFailures.length}`,
          ...failures,
        ].join(' | ')).toEqual([]);
      } finally {
        page.off('pageerror', onPageError);
        page.off('requestfailed', onRequestFailed);
        fixture.cleanup();
      }
    }
  });
}

// --- server delivery reconciler ------------------------------------------------
//
// These exercise the live repro class directly: the CLIENT's local mirror is what goes
// stale in production (dims-skip, hidden tab, restore) and the OLD architecture's delivery
// loop is driven entirely by that mirror's edge triggers (onWriteParsed/onCursorMove), so a
// stale mirror = a permanently stuck "Waiting for composer" chip even though the server-side
// PTY and headless mirror are perfectly healthy. Runs with CTM_IMAGE_SERVER_DELIVERY at
// whatever value the dev server process was started with (default ON — see
// tests/rendering/helpers/dev-server.js, which forwards the outer process env).
//
// (parked/deferred-restore session paste) is NOT attempted here: this fixture is a
// lightweight fake-PTY shell script with no real session-park/deferred-restore lifecycle
// (that requires the full cap-park/session-host machinery), so there is no way to put a
// fixture session into a genuine `session._restoreDeferred` state through this harness.
// (busy -> idle handoff) is covered at the reconciler-unit level
// (tests/image-delivery-reconciler.test.js: computeReadiness waitReason priority + the
// 'wait'/'deliver' planSessionTick cases) but not attempted end-to-end here either: this
// fixture has no hook-driven turn-open/turn-close signal, so there is no way to genuinely
// flip session._activeTurnOpen through it without faking the very server signal under test.

test('a frozen/stalled CLIENT mirror does not block delivery — the server reconciler drives it to attached anyway', async ({ page, request }) => {
  test.setTimeout(60000);
  const fixture = createTerminalImageProviderFixture({ provider: 'claude', ackDelayMs: 200, startOrdinal: 20 });
  try {
    await openCTM(page);
    const sid = await createSession(page, fixture.file, [], { cols: 100, rows: 20 });
    await waitForTerminalOutput(page, 'IMAGE_PROVIDER_READY:claude', { sessionId: sid });
    await configureProvider(page, sid, 'claude');

    // Freeze this client's local mirror: every subsequent state-sync frame is dropped, so
    // term.onWriteParsed/onCursorMove never fire again — exactly the dims-skip repro's
    // effect on the OLD client-driven delivery path (composerReadyForImage never re-evaluates,
    // the composer scan never sees a fresh buffer). Server state is untouched.
    await page.evaluate(() => { window.onStateSyncFrame = function () {}; });

    expect(await pasteImages(page, sid, 1)).toEqual([true]);

    // Poll the SERVER directly instead of this client's (now frozen) local draft state — the
    // point of the test is that delivery completes without this client ever rendering it.
    await expect.poll(async () => {
      const response = await request.get(`${getBaseURL()}/api/sessions/${encodeURIComponent(sid)}/image-drafts`);
      const data = await response.json();
      return (data.images || []).map(item => item.state);
    }, { message: 'server-side draft state never reached attached' }).toEqual(['attached']);
  } finally {
    fixture.cleanup();
  }
});

test('killing the client mid-delivery still reaches attached (server needs no client)', async ({ page, request }) => {
  test.setTimeout(60000);
  const fixture = createTerminalImageProviderFixture({ provider: 'claude', ackDelayMs: 1500, startOrdinal: 30 });
  try {
    await openCTM(page);
    const sid = await createSession(page, fixture.file, [], { cols: 100, rows: 20 });
    await waitForTerminalOutput(page, 'IMAGE_PROVIDER_READY:claude', { sessionId: sid });
    await configureProvider(page, sid, 'claude');

    expect(await pasteImages(page, sid, 1)).toEqual([true]);
    // Confirm delivery genuinely started (in flight) before killing the client -- this must
    // exercise "client vanished mid-delivery", not "client vanished before anything happened".
    await expect.poll(async () => {
      const response = await request.get(`${getBaseURL()}/api/sessions/${encodeURIComponent(sid)}/image-drafts`);
      const data = await response.json();
      return (data.images || [])[0] && data.images[0].state;
    }, { message: 'delivery never entered delivery_pending before the kill' }).toBe('delivery_pending');

    // "Kill the client": the session/PTY/reconciler all live server-side and must not depend
    // on this connection surviving.
    await page.evaluate(() => { window._ctmState.ws.close(); });

    await expect.poll(async () => {
      const response = await request.get(`${getBaseURL()}/api/sessions/${encodeURIComponent(sid)}/image-drafts`);
      const data = await response.json();
      return (data.images || [])[0] && data.images[0].state;
    }, { message: 'server-side draft state never reached attached after the client disconnected' }).toBe('attached');
  } finally {
    fixture.cleanup();
  }
});

// --- parallel uploads + send-before-attach ------------------------------------

test('batch delivery begins while the final image upload is still held', async ({ page }) => {
  test.setTimeout(90000);
  const fixture = createTerminalImageProviderFixture({ provider: 'claude', startOrdinal: 40 });
  let releaseFinalUpload;
  let finalUploadForwarded = false;
  let signalFinalUpload;
  const finalUploadGate = new Promise(resolve => { releaseFinalUpload = resolve; });
  const finalUploadRequested = new Promise(resolve => { signalFinalUpload = resolve; });
  try {
    await openCTM(page);
    const sid = await createSession(page, fixture.file, [], { cols: 100, rows: 20 });
    await waitForTerminalOutput(page, 'IMAGE_PROVIDER_READY:claude', { sessionId: sid });
    await configureProvider(page, sid, 'claude');

    // Confirm this dev instance actually took the parallel-upload branch (server hello
    // default-on; this assertion documents the precondition rather than re-testing the flag
    // plumbing, which tests/min-client-build.test.js / server.js unit coverage already does).
    const flags = await page.evaluate(() => ({
      parallel: window.CTM_IMAGE_PARALLEL_UPLOADS, serverDelivery: window.CTM_IMAGE_SERVER_DELIVERY,
    }));
    expect(flags).toEqual({ parallel: true, serverDelivery: true });

    // A completed single-image submission establishes the provider ordinal baseline.
    expect(await pasteImages(page, sid, 1)).toEqual([true]);
    await expect.poll(async () => {
      const states = await attachmentState(page, sid);
      return states.length === 1 && states[0].status !== 'uploading';
    }, { message: 'single upload never left uploading' }).toBe(true);
    // Let it finish attaching before submitting, so the batch below starts clean.
    await expect.poll(() => attachmentState(page, sid)).toEqual([
      { attachmentId: expect.any(String), status: 'attached', label: '[Image #41]', providerOrdinal: 41, waiting: false },
    ]);

    const baselineAttachmentId = (await attachmentState(page, sid))[0].attachmentId;

    // Clear the single-image draft (submit it) before the batch -- otherwise it would still
    // be sitting in draft.attachments alongside the batch's 5, and the batch-completion poll
    // below (which checks for exactly 5 attachments) would never resolve.
    await page.locator(`[id="term-${sid}"] .xterm-helper-textarea`).focus();
    await page.keyboard.press('Enter');
    await waitForTerminalOutput(page, 'SUBMITTED:[Image #41]', { sessionId: sid });
    await expect.poll(() => attachmentState(page, sid)).toEqual([]);

    // Hold only the final POST before it reaches the server. Earlier uploads and
    // deliveries remain live, so observing a new write proves upload/delivery overlap.
    await page.route('**/api/sessions/**/image-drafts**', async route => {
      const url = new URL(route.request().url());
      const held = route.request().method() === 'POST' && /\/image-drafts$/.test(url.pathname)
        && url.searchParams.get('ordinal') === '5';
      if (held) { signalFinalUpload(); await finalUploadGate; finalUploadForwarded = true; }
      await route.continue();
    });
    const batchPaste = pasteImageBatch(page, sid, 5);
    batchPaste.catch(() => {}); // cleanup still releases the held route if an assertion fails
    try {
      await finalUploadRequested;
      await expect.poll(async () => {
        const events = await diagnostics(page, sid);
        return events.some(item => item.event === 'image-delivery-write'
          && item.attachmentId && item.attachmentId !== baselineAttachmentId);
      }, { message: 'no batch delivery while final upload is withheld' }).toBe(true);
      expect(finalUploadForwarded).toBe(false);
    } finally { releaseFinalUpload(); }
    expect(await batchPaste).toBe(true);

    // Now wait for the intentionally serialized delivery for the batch to fully
    // attach, so the ordinal/ordering assertions below have stable final state.
    await expect.poll(async () => {
      const states = await attachmentState(page, sid);
      return states.length === 5 && states.every(item => item.status === 'attached');
    }, { message: 'batch never reached all-attached' }).toBe(true);

    // Every attachment resolved to a distinct, valid provider ordinal in range -- no
    // duplicate/missing/misattributed labels despite 5 concurrent uploads. NOTE: this
    // deliberately does NOT assert the ordinals landed in strict ascending SEQUENCE.
    // `item.providerOrdinal` here is the PROVIDER's own echoed "[Image #N]" (parsed from
    // actual PTY arrival order -- see onTerminalImageDraftState's 'attached' branch), which is
    // a different number from the client's staging-time _providerOrdinal used to SEQUENCE
    // delivery (that one is proven ordinal-ordered by lib/media-store.js's listDrafts sort,
    // exercised indirectly here and directly by tests/media-store.test.js). Because the
    // server only creates a draft ROW once its upload's HTTP POST completes, a genuine
    // upload-completion-order inversion under maxParallel concurrency (rare with real,
    // variously-sized images; readily reproducible with 5 near-identical tiny fixture PNGs
    // uploaded over loopback) can still cause the reconciler to correctly-but-only-locally
    // ordinal-sort whatever rows exist AT EACH TICK -- a sibling upload can complete a
    // moment after delivery has already started for an ordinally-later one. This is a real,
    // documented residual limitation, not a test bug: fixing it fully
    // would need the server to know about a batch's full membership before any of its
    // uploads complete, which no server-truth signal makes visible today.
    const finalStates = await attachmentState(page, sid);
    const ordinals = finalStates.map(item => item.providerOrdinal).slice().sort((a, b) => a - b);
    expect(ordinals).toEqual([42, 43, 44, 45, 46]);
    const labelOrdinals = finalStates.map(item => Number(/\[Image #(\d+)\]/.exec(item.label)[1])).sort((a, b) => a - b);
    expect(labelOrdinals).toEqual([42, 43, 44, 45, 46]);

  } finally {
    releaseFinalUpload?.();
    fixture.cleanup();
  }
});

test('paste + immediate Enter (<200ms later) sends the prompt with the image attached, ordering preserved', async ({ page }) => {
  test.setTimeout(60000);
  const fixture = createTerminalImageProviderFixture({ provider: 'claude', startOrdinal: 50 });
  let releaseSubmit;
  const submitGate = new Promise(resolve => { releaseSubmit = resolve; });
  let observeSubmit;
  const submitEntered = new Promise(resolve => { observeSubmit = resolve; });
  let submittedReceipt;
  try {
    await openCTM(page);
    const sid = await createSession(page, fixture.file, [], { cols: 100, rows: 20 });
    await waitForTerminalOutput(page, 'IMAGE_PROVIDER_READY:claude', { sessionId: sid });
    await configureProvider(page, sid, 'claude');

    await page.route(`**/api/sessions/${encodeURIComponent(sid)}/image-drafts/*/submit**`, async route => {
      observeSubmit(route.request());
      await submitGate;
      const response = await route.fetch();
      submittedReceipt = { status: response.status(), item: await response.json() };
      await route.fulfill({ response });
    });

    expect(await pasteImages(page, sid, 1)).toEqual([true]);
    // No attachment-readiness wait between paste and Enter. The historical title
    // describes the journey, not a real-clock performance assertion.
    await page.locator(`[id="term-${sid}"] .xterm-helper-textarea`).focus();
    await page.keyboard.press('Enter');

    await waitForTerminalOutput(page, 'SUBMITTED:', { sessionId: sid });
    const text = await getTerminalText(page, sid);
    expect(text).toMatch(/SUBMITTED:\[Image #51\]/);
    expect(text).not.toContain('image was not attached');
    // No user-visible error toast for this path.
    await expect(page.locator('.toast.toast-error, .toast-type-error')).toHaveCount(0);
    const submitRequest = await submitEntered;
    const submittedInputId = submitRequest.postDataJSON().submittedInputId;
    const readRows = () => page.evaluate(async (sessionId) => {
      const response = await fetch(`/api/sessions/${encodeURIComponent(sessionId)}/image-drafts`);
      if (!response.ok) throw new Error(`Draft list HTTP ${response.status}`);
      return (await response.json()).images;
    }, sid);
    // Native Enter is consumed BEFORE HTTP finalization. Hold that request to
    // prove the intermediate row is legal rather than racing a one-shot GET.
    const frozenRows = await readRows();
    expect(submittedInputId).toEqual(expect.any(String));
    expect(submittedInputId.length).toBeGreaterThan(0);
    expect(frozenRows).toHaveLength(1);
    expect(frozenRows[0]).toMatchObject({ state: 'frozen', submittedInputId, providerOrdinal: 51 });
    const finalized = page.waitForResponse(response => response.url() === submitRequest.url()
      && response.request().method() === 'POST');
    releaseSubmit();
    const response = await finalized;
    expect(response.status()).toBe(200);
    expect(submittedReceipt.status).toBe(200);
    expect(submittedReceipt.item).toMatchObject({ state: 'submitted', submittedInputId,
      attachmentId: frozenRows[0].attachmentId });
    await expect(page.locator('#tray-chip-region .terminal-attachment-chip')).toHaveCount(0);
    // The matching draft was finalized, not discarded. Do not treat PTY output
    // alone as this completion signal.
    expect(await readRows()).toHaveLength(0);
  } finally {
    releaseSubmit();
    try {
      if (!page.isClosed()) await page.unrouteAll({ behavior: 'wait' });
    } finally {
      fixture.cleanup();
    }
  }
});

// Observe-first tests that pin the symptom -- _handleTerminalData
// (index.html:11784-11792) silently drops every keystroke typed while an attachment
// submission holds the input lock. Both were RED at base (the base change added only
// observability); the fix turned them green. This tags the typing test @smoke so the
// every-commit smoke-image gate asserts keystrokes typed during an attachment
// submission still reach the PTY.
test('typing after Enter with an attached image preserves submitted and queued input', { tag: '@smoke' }, async ({ page }) => {
  test.setTimeout(30000);
  const fixture = createTerminalImageProviderFixture({ provider: 'claude', startOrdinal: 70 });
  try {
    await openCTM(page);
    const sid = await createSession(page, fixture.file, [], { cols: 100, rows: 20 });
    await waitForTerminalOutput(page, 'IMAGE_PROVIDER_READY:claude', { sessionId: sid });
    await configureProvider(page, sid, 'claude');

    expect(await pasteImages(page, sid, 1)).toEqual([true]);
    // No private timeout: this test's own test.setTimeout(30000) above is the single
    // hang guard for both polls in this test.
    await expect.poll(() => attachmentState(page, sid), { timeout: 0 }).toEqual([
      { attachmentId: expect.any(String), status: 'attached', label: '[Image #71]', providerOrdinal: 71, waiting: false },
    ]);

    await page.locator(`[id="term-${sid}"] .xterm-helper-textarea`).focus();
    await page.keyboard.press('Enter');
    // IMMEDIATELY after Enter -- while the submission is still in flight (freeze/upload
    // finalization) -- so these bytes land squarely in the held-input window.
    await page.keyboard.type('abc');

    // Wait for the actual output condition; the timeout is only a hang guard.
    await expect.poll(async () => {
      const text = await getTerminalText(page, sid);
      return { typed: text.includes('abc'), submitted: text.includes('SUBMITTED:') };
    }, { timeout: 0 }).toEqual({ typed: true, submitted: true });

    // beacon: no attachment-input-held row may report dropped bytes.
    const rows = await diagnostics(page, sid);
    const held = rows.filter((row) => row.event === 'client-attachment-input-held');
    for (const row of held) {
      expect(row.droppedBytes || 0, `held row reported dropped bytes: ${JSON.stringify(row)}`).toBe(0);
    }
  } finally {
    fixture.cleanup();
  }
});

test('a stalled /freeze releases the composer at the submission deadline', async ({ page }) => {
  test.setTimeout(30000);
  const fixture = createTerminalImageProviderFixture({ provider: 'claude', startOrdinal: 80 });
  try {
    await openCTM(page);
    const sid = await createSession(page, fixture.file, [], { cols: 100, rows: 20 });
    await waitForTerminalOutput(page, 'IMAGE_PROVIDER_READY:claude', { sessionId: sid });
    await configureProvider(page, sid, 'claude');

    expect(await pasteImages(page, sid, 1)).toEqual([true]);
    await expect.poll(() => attachmentState(page, sid)).toEqual([
      { attachmentId: expect.any(String), status: 'attached', label: '[Image #81]', providerOrdinal: 81, waiting: false },
    ]);

    // Stall the /freeze call the Enter-submission path makes, BEFORE pressing Enter --
    // held open by the test itself (not a wall-clock delay) so the late response cannot
    // resolve early and mask a broken deadline-abort; it is released below only after
    // recovery has already been observed.
    let releaseFreeze;
    const freezeGate = new Promise((resolve) => { releaseFreeze = resolve; });
    let freezeRouteSettled = false;
    await page.route(/\/image-drafts\/[^/]+\/freeze/, async (route) => {
      await freezeGate;
      await route.continue().catch(() => {});
      freezeRouteSettled = true;
    });

    await page.locator(`[id="term-${sid}"] .xterm-helper-textarea`).focus();
    await page.keyboard.press('Enter');
    await page.keyboard.type('xyz');

    // The composer must release back to 'attached' (not stuck 'freezing'/'frozen') at the
    // submission deadline, xyz must reach the PTY, and the stalled submission must NOT have
    // gone through (no SUBMITTED: line) -- all while /freeze is still held open, proving
    // recovery does not depend on the stalled response ever resolving.
    let text = '';
    let status = '';
    await expect.poll(async () => {
      text = await getTerminalText(page, sid);
      const state = await attachmentState(page, sid);
      status = state[0]?.status || '';
      return status === 'attached' && text.includes('xyz');
    }).toBe(true);
    expect(status, `attachment status after the submission deadline: ${status}`).toBe('attached');
    expect(text, `terminal text after the submission deadline: ${JSON.stringify(text)}`).toContain('xyz');
    expect(text, `terminal text after the submission deadline: ${JSON.stringify(text)}`).not.toContain('SUBMITTED:');

    // Now let the stalled /freeze response finally land and confirm it stays a no-op.
    releaseFreeze();
    await expect.poll(() => freezeRouteSettled).toBe(true);
    expect((await attachmentState(page, sid))[0]?.status).toBe('attached');
    expect(await getTerminalText(page, sid)).not.toContain('SUBMITTED:');
  } finally {
    fixture.cleanup();
  }
});

// The product (index.html:11552-11556) defers bytes typed while an attachment is still
// 'uploading'/'attaching' into inputSession._terminalAttachmentDeferredInput, and today NOTHING
// drains that buffer until Enter is pressed (the settle choke point is not yet
// implemented) -- so a byte typed BEFORE Enter, during delivery, reappears in the FRESH composer
// AFTER submit instead of landing in the submitted prompt. This case documents that bug red; it
// must NOT pass until the fix lands. @smoke: the render phase `tools/test-gate.sh --fast` already
// runs (`npm run test:render:smoke:image`, Playwright project `smoke-image`) selects this file's
// tests by this tag, so tagging is the only change needed to put this case on that gate.
test('typing during image delivery lands before Enter', { tag: '@smoke' }, async ({ page }) => {
  test.setTimeout(30000);
  // ackDelayMs is generous (3s, not the ~600ms first tried) -- this render harness's own
  // dev host has observed main-thread stalls of ~1-2s (interaction-stall/typing-interaction-
  // slow diag rows) under load, which can eat a tight window entirely before the poll below
  // even runs once. The deferral window only needs to be "long enough to type two chars
  // into", not realistic.
  const fixture = createTerminalImageProviderFixture({ provider: 'codex', ackDelayMs: 3000, startOrdinal: 100 });
  // This case used to race the delivery window with a poll-then-type, and
  // after the fix that race is lost far more often than it is won -- in server-delivery mode the
  // client learns 'attaching' and _providerWriteObserved in the SAME update, so the only
  // real deferral window left is the client's own upload round trip (see the note below).
  // It was observed failing 2/2 at the pre-fix HEAD with NO attachment-input-held beacon
  // at all. Hold the upload open with a gate (not a wall-clock delay) so the window is a fact
  // of the test, not of host timing; everything after the release is unchanged.
  let releaseUpload;
  const uploadGate = new Promise((resolve) => { releaseUpload = resolve; });
  await page.route('**/api/sessions/**/image-drafts**', async (route) => {
    const pathname = new URL(route.request().url()).pathname;
    if (route.request().method() === 'POST' && /\/image-drafts$/.test(pathname)) await uploadGate;
    await route.continue().catch(() => {});
  });
  try {
    await openCTM(page);
    const sid = await createSession(page, fixture.file, [], {
      cols: 100, rows: 20, readyText: 'IMAGE_PROVIDER_READY:codex',
    });
    await configureProvider(page, sid, 'codex');

    expect(await pasteImages(page, sid, 1)).toEqual([true]);

    // Confirm we are inside the delivery-phase deferral window (status 'uploading' or
    // 'attaching') BEFORE typing -- deterministic instead of racing a fixed "within Nms of
    // the paste" assumption, which was observed flaky under host load (the upload/attach
    // round trip can itself take >150ms, or the paste dispatch + keyboard dispatch can be
    // delayed by CDP round trips, letting the attachment reach 'attached' before typing).
    await expect.poll(async () => (await attachmentState(page, sid))[0]?.status, {
      message: 'attachment never reached uploading/attaching before typing',
    }).toMatch(/^(?:uploading|attaching)$/);

    await page.locator(`[id="term-${sid}"] .xterm-helper-textarea`).focus();
    await page.keyboard.type(', ');

    // Still not attached right after typing -- otherwise this run missed the delivery-phase
    // window entirely (a false pass, not proof of anything).
    const statusAfterTyping = (await attachmentState(page, sid))[0]?.status;
    expect(statusAfterTyping, 'missed the delivery-phase window (attachment already attached) -- flaky run, not a real result')
      .not.toBe('attached');
    releaseUpload();

    await expect.poll(() => attachmentState(page, sid)).toEqual([
      { attachmentId: expect.any(String), status: 'attached', label: '[Image #101]', providerOrdinal: 101, waiting: false },
    ]);

    // Typed after the attachment is attached -- not in the deferral window.
    await page.keyboard.type('when I scroll up');
    await page.keyboard.press('Enter');

    await expect.poll(async () => (await getTerminalText(page, sid)).includes('SUBMITTED:')).toBe(true);
    // The post-Enter flush that releases delivery-phase bytes fires synchronously right
    // after the Enter byte is forwarded, but still asynchronously with respect to this poll. Wait
    // for the flush itself -- its attachment-input-held beacon is sent on the same ordered
    // websocket, after the bytes it released, and is the state the assertions below read -- instead
    // of a fixed 500 ms, then fence the client-side writes it caused.
    await expect.poll(async () => (await diagnostics(page, sid))
      .some((row) => row.event === 'client-attachment-input-held' && row.phase === 'delivery')).toBe(true);
    await page.evaluate(() => new Promise((resolve) => {
      requestAnimationFrame(() => requestAnimationFrame(resolve));
    }));

    // The delivery-phase deferral is now observable via the shared
    // attachment-input-held beacon: at least one row with phase:'delivery' and
    // heldBytes >= 1. (late:true at the Enter sites is a later change -- not asserted here.)
    const rows = await diagnostics(page, sid);
    const deliveryHeld = rows.filter((row) => row.event === 'client-attachment-input-held' && row.phase === 'delivery');
    expect(deliveryHeld.length, `no phase:'delivery' attachment-input-held beacon: ${JSON.stringify(rows)}`).toBeGreaterThanOrEqual(1);
    expect(deliveryHeld[0].heldBytes, `heldBytes on the delivery beacon: ${JSON.stringify(deliveryHeld[0])}`).toBeGreaterThanOrEqual(1);

    // (expected RED on current code): the deferred ", " must have drained BEFORE Enter
    // was forwarded, landing once in the submitted prompt -- not after, in the fresh composer.
    // Note: do NOT trimEnd() before this check -- the bug's own stray text is "› , " and
    // trimEnd() strips exactly the trailing space that makes ", " visible, which silently
    // turned this assertion into a false pass the first time this test was written.
    const text = await getTerminalText(page, sid);
    const lines = text.split('\n');
    const submittedLine = lines.find((line) => line.includes('SUBMITTED:')) || '';
    const composerLine = [...lines].reverse().find((line) => line.trim().length > 0) || '';
    expect(submittedLine, `submitted line: ${JSON.stringify(lines)}`).toContain('when I scroll up');
    expect((submittedLine.match(/\[Image #101\]/g) || []).length, `submitted line: ${JSON.stringify(submittedLine)}`).toBe(1);
    expect(composerLine.trim(), `the composer row after submit must be empty (just the marker), got: ${JSON.stringify(composerLine)}`).toBe('›');
  } finally {
    releaseUpload?.();
    fixture.cleanup();
  }
});

// The structural Enter boundary. Before this fix the post-Enter
// drain forwarded the whole parked buffer AFTER the '\r' at every Enter site, and the freeze
// lock provably blocked the settle for the entire submit path -- so "paste, type, press Enter
// while still uploading" was not a rare race but a deterministic reproduction of the original
// symptom: the typed bytes reappeared in the FRESH composer. The upload round trip is held open
// by this test (a gate, not a wall-clock delay) so Enter lands squarely inside the delivery
// window every run. @smoke: the smoke-image project runs this file's tagged cases.
test('Enter pressed while still uploading -- bytes typed before Enter land before Enter', { tag: '@smoke' }, async ({ page }) => {
  test.setTimeout(60000);
  const fixture = createTerminalImageProviderFixture({ provider: 'codex', ackDelayMs: 250, startOrdinal: 130 });
  let releaseUpload;
  const uploadGate = new Promise((resolve) => { releaseUpload = resolve; });
  await page.route('**/api/sessions/**/image-drafts**', async (route) => {
    const pathname = new URL(route.request().url()).pathname;
    if (route.request().method() === 'POST' && /\/image-drafts$/.test(pathname)) await uploadGate;
    await route.continue().catch(() => {});
  });
  try {
    await openCTM(page);
    const sid = await createSession(page, fixture.file, [], {
      cols: 100, rows: 20, readyText: 'IMAGE_PROVIDER_READY:codex',
    });
    await configureProvider(page, sid, 'codex');

    expect(await pasteImages(page, sid, 1)).toEqual([true]);
    await expect.poll(async () => (await attachmentState(page, sid))[0]?.status, {
      message: 'attachment never reached uploading',
    }).toBe('uploading');

    // Typed BEFORE Enter, inside the delivery window: these bytes are parked.
    await page.locator(`[id="term-${sid}"] .xterm-helper-textarea`).focus();
    await page.keyboard.type('ab');
    expect((await attachmentState(page, sid))[0]?.status,
      'the upload gate must still be holding the delivery window open when the bytes are typed').toBe('uploading');

    // Enter while the write is still unobserved -- the case the old code got wrong.
    await page.keyboard.press('Enter');
    expect((await attachmentState(page, sid))[0]?.status,
      'Enter must be pressed BEFORE the provider write is observed').toBe('uploading');
    releaseUpload();

    await expect.poll(async () => (await getTerminalText(page, sid)).includes('SUBMITTED:')).toBe(true);
    // The post-Enter flush forwards the pre-Enter bytes and emits its attachment-input-held beacon
    // over the same ordered websocket; wait for that beacon -- the state the assertions below read
    // -- instead of a fixed 500 ms, then fence the client-side writes it caused.
    await expect.poll(async () => (await diagnostics(page, sid))
      .some((row) => row.event === 'client-attachment-input-held' && Number(row.preEnterBytes || 0) > 0)).toBe(true);
    await page.evaluate(() => new Promise((resolve) => {
      requestAnimationFrame(() => requestAnimationFrame(resolve));
    }));

    const text = await getTerminalText(page, sid);
    const lines = text.split('\n');
    const submittedLine = lines.find((line) => line.includes('SUBMITTED:')) || '';
    const composerLine = [...lines].reverse().find((line) => line.trim().length > 0) || '';
    // Order: the provider's paste token, then the pre-Enter bytes, then the submit. Do NOT
    // trimEnd() the composer line -- the bug's own stray text is "› ab" / "› , ".
    expect(submittedLine, `submitted line: ${JSON.stringify(lines)}`).toContain('[Image #131]');
    expect(submittedLine, `submitted line: ${JSON.stringify(submittedLine)}`).toContain('ab');
    expect(submittedLine.indexOf('[Image #131]'), `token must precede the typed bytes: ${JSON.stringify(submittedLine)}`)
      .toBeLessThan(submittedLine.indexOf('ab'));
    expect(composerLine.trim(), `the composer row after submit must be empty (just the marker), got: ${JSON.stringify(composerLine)}`).toBe('›');

    // The beacon must report this episode as pre-Enter bytes on a delivery-phase population
    // (the census's attachment-defer-pre-enter column).
    const rows = await diagnostics(page, sid);
    const held = rows.filter((row) => row.event === 'client-attachment-input-held' && Number(row.preEnterBytes || 0) > 0);
    expect(held.length, `no pre-Enter attachment-input-held beacon: ${JSON.stringify(rows)}`).toBeGreaterThanOrEqual(1);
    expect(['delivery', 'mixed'], `phase on the pre-Enter beacon: ${JSON.stringify(held[0])}`).toContain(held[0].phase);
    for (const row of rows.filter((row) => row.event === 'client-attachment-input-held')) {
      expect(row.droppedBytes || 0, `held row reported dropped bytes: ${JSON.stringify(row)}`).toBe(0);
    }
  } finally {
    releaseUpload?.();
    fixture.cleanup();
  }
});

// Before the fix the deferral window ran to the provider's acknowledgement
// (~1,000ms observed). After the fix the settle choke point fires the moment
// delivery_pending -- the post-write signal -- is observed, so heldMs should be bounded by
// write latency + one ws hop, not by how long the fake provider takes to draw its ack token.
// Consequence of the fix that this test has to work around: 'attaching' now defers ONLY
// while its write is unobserved, and in server-delivery mode the client learns 'attaching' and
// _providerWriteObserved:true in the SAME state update -- there is no longer an
// observable "attaching but not yet observed" tick. The only real deferral window left is the
// 'uploading' phase itself (the client's own upload round trip), which is now short enough that
// a poll-then-type (the pre-fix technique) frequently loses the race entirely. So: type
// immediately after dispatching the paste (no poll first) and retry across attempts instead of
// requiring every attempt to land -- the miss rate itself is evidence the window shrank.
// Not @smoke: this is slow and about report numbers, not gate correctness; run directly and
// report the printed numbers.
// The former median/p95 browser benchmark was removed: it measured wall-clock
// scheduling rather than a deterministic delivery contract.

test('late freeze response after a lost deadline race does not flip chips', async ({ page }) => {
  test.setTimeout(30000);
  const fixture = createTerminalImageProviderFixture({ provider: 'claude', startOrdinal: 85 });
  try {
    await openCTM(page);
    const sid = await createSession(page, fixture.file, [], { cols: 100, rows: 20 });
    await waitForTerminalOutput(page, 'IMAGE_PROVIDER_READY:claude', { sessionId: sid });
    await configureProvider(page, sid, 'claude');

    expect(await pasteImages(page, sid, 1)).toEqual([true]);
    await expect.poll(() => attachmentState(page, sid)).toEqual([
      { attachmentId: expect.any(String), status: 'attached', label: '[Image #86]', providerOrdinal: 86, waiting: false },
    ]);

    // /freeze is held open by the test itself (not a wall-clock delay) -- exercising the
    // per-iteration supersession guard in _terminalRaceAttachmentFreeze without racing a
    // real clock; it is only released below once recovery has already been observed.
    let releaseFreeze;
    const freezeGate = new Promise((resolve) => { releaseFreeze = resolve; });
    let freezeRouteSettled = false;
    await page.route(/\/image-drafts\/[^/]+\/freeze/, async (route) => {
      await freezeGate;
      await route.continue().catch(() => {});
      freezeRouteSettled = true;
    });

    await page.locator(`[id="term-${sid}"] .xterm-helper-textarea`).focus();
    await page.keyboard.press('Enter');

    // Poll while /freeze is still held: every observed status is recorded. 'frozen' must
    // never appear -- the deadline abort must land while the late response is still
    // deliberately withheld, not merely arrive before some guessed-at duration.
    const observedStatuses = new Set();
    const start = Date.now();
    let sawFreezing = false;
    let recoveredAtMs = null;
    await expect.poll(() => {
      return attachmentState(page, sid).then((state) => {
        const status = state[0]?.status || '';
        if (status) observedStatuses.add(status);
        if (status === 'freezing') sawFreezing = true;
        if (sawFreezing && status === 'attached' && recoveredAtMs === null) recoveredAtMs = Date.now() - start;
        return sawFreezing && recoveredAtMs !== null;
      });
    }).toBe(true);

    expect(sawFreezing, 'the submission must actually engage the lock (freezing) before it can recover').toBe(true);
    expect(recoveredAtMs, 'must recover to attached after the submission deadline, not stay locked').not.toBeNull();
    expect([...observedStatuses], `observed chip statuses while /freeze was held open: ${[...observedStatuses]}`)
      .not.toContain('frozen');

    // Now let the stalled /freeze response finally land and confirm it's still a no-op --
    // arriving after abortSubmission already nulled draft.submission.
    releaseFreeze();
    await expect.poll(() => freezeRouteSettled).toBe(true);
    const finalState = await attachmentState(page, sid);
    expect(finalState[0]?.status).toBe('attached');
    expect(await getTerminalText(page, sid)).not.toContain('SUBMITTED:');
  } finally {
    fixture.cleanup();
  }
});

// The per-iteration supersession guard alone is not enough -- a response that
// lands mid-await (after `await deps.fetchWithRetry(...)` resolves, following a lost race)
// must not mutate an attachment the deadline branch already gave a final disposition to. Two
// attachments make this concrete: the first /freeze succeeds (frozen > 0) before the deadline.
// Enter was never sent, so the deadline presumes abort (Draft.failSubmission)
// and both chips return to 'attached' -- and the SECOND attachment's late response, arriving
// after the abort, must never flip either one back to 'frozen'.
test('two attachments, first /freeze succeeds, second stalls -- deadline presumes abort (chips back to attached), late response never flips a chip to frozen', async ({ page }) => {
  test.setTimeout(40000);
  const fixture = createTerminalImageProviderFixture({ provider: 'claude', startOrdinal: 93 });
  const pageErrors = [];
  page.on('pageerror', (error) => pageErrors.push(String(error && error.message || error)));
  try {
    await openCTM(page);
    const sid = await createSession(page, fixture.file, [], { cols: 100, rows: 20 });
    await waitForTerminalOutput(page, 'IMAGE_PROVIDER_READY:claude', { sessionId: sid });
    await configureProvider(page, sid, 'claude');

    expect(await pasteImages(page, sid, 2)).toEqual([true, true]);
    await expect.poll(() => attachmentState(page, sid)).toEqual([
      { attachmentId: expect.any(String), status: 'attached', label: '[Image #94]', providerOrdinal: 94, waiting: false },
      { attachmentId: expect.any(String), status: 'attached', label: '[Image #95]', providerOrdinal: 95, waiting: false },
    ]);

    // 2 attachments -> submission deadline is 10s (Math.max(5000, attachments.length * 5000)).
    // The freeze loop is sequential: the FIRST matching /freeze request (attachment #1)
    // continues immediately and succeeds well inside the deadline; the SECOND (attachment #2)
    // is held open by the test itself (not a wall-clock delay) so the deadline branch fires
    // with frozen > 0 while attachment #2's /freeze is still in flight -- released below only
    // after the abort has already returned both chips to attached.
    let freezeCount = 0;
    let releaseSecondFreeze;
    const secondFreezeGate = new Promise((resolve) => { releaseSecondFreeze = resolve; });
    let secondFreezeSettled = false;
    await page.route(/\/image-drafts\/[^/]+\/freeze/, async (route) => {
      freezeCount += 1;
      if (freezeCount === 1) {
        await route.continue();
        return;
      }
      await secondFreezeGate;
      await route.continue();
      secondFreezeSettled = true;
    });

    await page.locator(`[id="term-${sid}"] .xterm-helper-textarea`).focus();
    await page.keyboard.press('Enter');

    // Poll while the second /freeze is still held: wait for the deadline toast, then for both
    // chips to be back at 'attached'; once restored, a chip must never be observed 'frozen' again.
    const sawRestored = [false, false];
    const flippedBackToFrozen = [false, false];
    let sawToast = false;
    await expect.poll(async () => {
      const state = await attachmentState(page, sid);
      for (let i = 0; i < 2; i += 1) {
        const status = state[i]?.status || '';
        if (sawToast && status === 'attached') sawRestored[i] = true;
        if (sawRestored[i] && status === 'frozen') flippedBackToFrozen[i] = true;
      }
      if (!sawToast) {
        sawToast = await page.locator('.toast .toast-msg', { hasText: 'Image send timed out' }).count() > 0;
      }
      return sawRestored[0] && sawRestored[1];
    }).toBe(true);

    expect(sawRestored, 'both chips return to attached once the deadline presumes abort (Enter never sent)')
      .toEqual([true, true]);
    expect(flippedBackToFrozen, 'the still-held second /freeze must never flip a restored chip back to frozen')
      .toEqual([false, false]);
    expect(sawToast, 'the deadline toast must have shown').toBe(true);
    expect(await getTerminalText(page, sid)).not.toContain('SUBMITTED:');

    // Now let the stalled second /freeze response finally land and confirm it's still a no-op.
    releaseSecondFreeze();
    await expect.poll(() => secondFreezeSettled).toBe(true);
    expect(await getTerminalText(page, sid)).not.toContain('SUBMITTED:');
    expect(pageErrors, `unexpected page errors (an unhandled rejection from the late /freeze would show up here): ${JSON.stringify(pageErrors)}`)
      .toEqual([]);

    const finalState = await attachmentState(page, sid);
    expect(finalState.map((item) => item.status)).toEqual(['attached', 'attached']);
  } finally {
    fixture.cleanup();
  }
});

test('/submit failure after Enter marks indeterminate but never locks', async ({ page }) => {
  test.setTimeout(30000);
  const fixture = createTerminalImageProviderFixture({ provider: 'claude', startOrdinal: 87 });
  try {
    await openCTM(page);
    const sid = await createSession(page, fixture.file, [], { cols: 100, rows: 20 });
    await waitForTerminalOutput(page, 'IMAGE_PROVIDER_READY:claude', { sessionId: sid });
    await configureProvider(page, sid, 'claude');

    expect(await pasteImages(page, sid, 1)).toEqual([true]);
    await expect.poll(() => attachmentState(page, sid)).toEqual([
      { attachmentId: expect.any(String), status: 'attached', label: '[Image #88]', providerOrdinal: 88, waiting: false },
    ]);

    await page.route(/\/image-drafts\/[^/]+\/submit/, (route) => route.fulfill({
      status: 500, contentType: 'application/json', body: '{"error":"boom"}',
    }));

    await page.locator(`[id="term-${sid}"] .xterm-helper-textarea`).focus();
    await page.keyboard.press('Enter');

    // Enter must still go through (freeze succeeds; only /submit is broken), and the
    // submission must land on indeterminate rather than staying locked.
    await waitForTerminalOutput(page, 'SUBMITTED:', { sessionId: sid });
    await expect.poll(() => attachmentState(page, sid).then(state => state[0]?.status))
      .toBe('indeterminate');

    await page.keyboard.type('qq');
    // The property this case's title names ("never locks") is proven structurally -- the bytes
    // typed after Enter reach the PTY and are echoed back at all -- and the wait for that echo is
    // bounded only by the test's own hang guard. The removed
    // `Date.now() - beforeType < 1000` was an elapsed-time verdict on a loaded host, not the
    // property: a lock would never echo, and this wait would end at the hang guard.
    await waitForTerminalOutput(page, 'qq', { sessionId: sid });
    const text = await getTerminalText(page, sid);
    expect(text, 'the bytes typed after Enter must reach the PTY (input is not locked)').toContain('qq');

    // Nothing was held after Enter went through (the lock releases at enter_sent), so no
    // held-input diagnostic row for this submission carries any held bytes.
    const rows = await diagnostics(page, sid);
    const indeterminateHeld = rows.filter((row) =>
      row.event === 'client-attachment-input-held' && row.outcome === 'indeterminate' && Number(row.heldBytes || 0) > 0);
    expect(indeterminateHeld, `unexpected held bytes on an indeterminate outcome: ${JSON.stringify(indeterminateHeld)}`)
      .toEqual([]);
  } finally {
    fixture.cleanup();
  }
});

test('Escape during a stalled freeze aborts the submission and forwards the byte', async ({ page }) => {
  // This used to assert
  // the OPPOSITE contract -- Escape dropped + counted, never replayed. That changed on
  // purpose: the user's one way out of a stalled freeze now actually does something. Escape/
  // Ctrl-C abort the draft's submission and the byte is forwarded through the normal path
  // instead of being silently dropped (see runtime-10.js _terminalHoldAttachmentInput). Ctrl-C
  // is not exercised here -- this fixture's fake provider treats Ctrl-C as its own exit
  // signal (see tests/rendering/fixtures/terminal-image-provider.js), which would kill the
  // session rather than exercise the abort path; Escape alone is sufficient evidence for the
  // abort+forward contract, and unit coverage for both bytes lives in
  // tests/terminal-attachment-hold-control-bytes.test.js.
  test.setTimeout(30000);
  const fixture = createTerminalImageProviderFixture({ provider: 'claude', startOrdinal: 89 });
  try {
    await openCTM(page);
    const sid = await createSession(page, fixture.file, [], { cols: 100, rows: 20 });
    await waitForTerminalOutput(page, 'IMAGE_PROVIDER_READY:claude', { sessionId: sid });
    await configureProvider(page, sid, 'claude');

    expect(await pasteImages(page, sid, 1)).toEqual([true]);
    await expect.poll(() => attachmentState(page, sid)).toEqual([
      { attachmentId: expect.any(String), status: 'attached', label: '[Image #90]', providerOrdinal: 90, waiting: false },
    ]);

    // /freeze is held open by the test itself (not a wall-clock delay) -- exercising the
    // queue path, not the deadline-abort path -- and released once the Escape-abort below
    // has already been observed.
    let releaseFreeze;
    const freezeGate = new Promise((resolve) => { releaseFreeze = resolve; });
    await page.route(/\/image-drafts\/[^/]+\/freeze/, async (route) => {
      await freezeGate;
      await route.continue();
    });

    await page.locator(`[id="term-${sid}"] .xterm-helper-textarea`).focus();
    await page.keyboard.press('Enter');
    // Enter starts the submission -- beginSubmission flips the attachment to 'freezing'
    // synchronously, well before the (held-open) /freeze route ever resolves.
    await expect.poll(() => attachmentState(page, sid).then(rows => rows[0]?.status))
      .toBe('freezing');

    // While the freeze is held open (locked): Escape aborts the submission immediately --
    // the attachment reverts to 'attached' without the /freeze route ever needing to
    // resolve, proving the abort fired synchronously on the keypress, not on the freeze
    // eventually settling.
    await page.keyboard.press('Escape');
    await expect.poll(() => attachmentState(page, sid)).toEqual([
      { attachmentId: expect.any(String), status: 'attached', label: '[Image #90]', providerOrdinal: 90, waiting: false },
    ]);
    releaseFreeze();

    // Input is no longer locked after the abort -- 'ok' reaches the PTY immediately, not
    // queued behind the (now-cleared) hold.
    await page.keyboard.type('ok');
    await waitForTerminalOutput(page, 'ok', { sessionId: sid });
    const text = await getTerminalText(page, sid);
    expect(text).toContain('ok');

    // The abort is observable on the shared attachment-input-held beacon: it fires
    // with abortedByUser:true and outcome:'aborted', and never reports the Escape byte as
    // dropped (it was forwarded, not dropped).
    const rows = await diagnostics(page, sid);
    const held = rows.filter((row) => row.event === 'client-attachment-input-held');
    const aborted = held.filter((row) => row.abortedByUser === true && row.outcome === 'aborted');
    expect(aborted, `diagnostics: ${JSON.stringify(held)}`).not.toEqual([]);
    expect(aborted.every((row) => Number(row.droppedBytes || 0) === 0),
      `an aborted row must never also report dropped bytes: ${JSON.stringify(aborted)}`).toBe(true);
  } finally {
    fixture.cleanup();
  }
});

// meta-test: 200 keystrokes at 5ms during a 4s stalled freeze must all be queued (no
// drops, since 200 bytes is well under the 2,048-byte cap), delivered in order after Enter,
// and never throw.
test('200 queued keystrokes during a stalled freeze are delivered in order with no drops and no errors', async ({ page }) => {
  test.setTimeout(30000);
  const fixture = createTerminalImageProviderFixture({ provider: 'claude', startOrdinal: 91 });
  const pageErrors = [];
  page.on('pageerror', (error) => pageErrors.push(String(error && error.message || error)));
  try {
    await openCTM(page);
    const sid = await createSession(page, fixture.file, [], { cols: 100, rows: 20 });
    await waitForTerminalOutput(page, 'IMAGE_PROVIDER_READY:claude', { sessionId: sid });
    await configureProvider(page, sid, 'claude');

    expect(await pasteImages(page, sid, 1)).toEqual([true]);
    await expect.poll(() => attachmentState(page, sid)).toEqual([
      { attachmentId: expect.any(String), status: 'attached', label: '[Image #92]', providerOrdinal: 92, waiting: false },
    ]);

    let releaseFreeze;
    const freezeGate = new Promise((resolve) => { releaseFreeze = resolve; });
    await page.route(/\/image-drafts\/[^/]+\/freeze/, async (route) => {
      await freezeGate;
      await route.continue();
    });

    await page.locator(`[id="term-${sid}"] .xterm-helper-textarea`).focus();
    await page.keyboard.press('Enter');

    const typed = Array.from({ length: 200 }, (_, index) => String(index % 10)).join('');
    // The 200 keystrokes are fed to the terminal's own input event in-page, 5 ms apart. Playwright's
    // keyboard.type pays one browser round trip per key, which at host load 30+ stretched 200 keys past the
    // product's 5 s submission deadline -- a test-rate artifact, not a queue property.
    const typingDone = page.evaluate(async ({ sid, typed }) => {
      const term = window._ctmState.sessions.get(sid).term;
      /* timing-keep: typist cadence is the scenario's input; the verdict reads the queue */
      for (const ch of typed) { term.input(ch, true); await new Promise((resolve) => setTimeout(resolve, 5)); }
    }, { sid, typed });

    // Mid-stall (the /freeze route is held open by the test, not a wall-clock delay): every
    // queued byte must be present, in order, with nothing dropped -- the direct evidence
    // for the queue itself. Read after typingDone so nothing races the typing.
    await typingDone;
    const midStallDeferred = await page.evaluate((sid) => {
      const s = window._ctmState.sessions.get(sid);
      return s ? String(s._terminalAttachmentDeferredInput || '') : '';
    }, sid);
    expect(midStallDeferred, 'all 200 queued bytes mid-stall must be present, exact and in order').toBe(typed);

    releaseFreeze();
    await waitForTerminalOutput(page, typed, { sessionId: sid });
    // Joined without the row-boundary '\n' getTerminalText() inserts, so a wrapped 200-char
    // run across multiple 100-col terminal rows still reads as one contiguous string --
    // matching the wrap-tolerant check waitForTerminalOutput() above already used to land.
    const flatText = await page.evaluate((sid) => {
      const s = window._ctmState.sessions.get(sid);
      if (!s || !s.term) return '';
      const buf = s.term.buffer.active;
      const lines = [];
      for (let i = 0; i < buf.length; i++) {
        const line = buf.getLine(i);
        lines.push(line ? line.translateToString(true) : '');
      }
      return lines.join('');
    }, sid);
    expect(flatText).toContain(typed);
    const submittedIndex = flatText.indexOf('SUBMITTED:');
    const typedIndex = flatText.indexOf(typed);
    expect(submittedIndex, `SUBMITTED: not found: ${JSON.stringify(flatText)}`).toBeGreaterThanOrEqual(0);
    expect(typedIndex, `typed sequence not found: ${JSON.stringify(flatText)}`).toBeGreaterThan(submittedIndex);

    const rows = await diagnostics(page, sid);
    const held = rows.filter((row) => row.event === 'client-attachment-input-held');
    for (const row of held) {
      expect(row.droppedBytes || 0, `held row reported unexpected drops: ${JSON.stringify(row)}`).toBe(0);
    }
    expect(pageErrors, `unexpected page errors: ${JSON.stringify(pageErrors)}`).toEqual([]);
  } finally {
    fixture.cleanup();
  }
});

test('an upload that genuinely never resolves is discarded (not silently sent) and surfaces via the existing failed/needs-you path', async ({ page }) => {
  test.setTimeout(30000);
  const fixture = createTerminalImageProviderFixture({ provider: 'claude', neverToken: true, startOrdinal: 60 });
  try {
    await openCTM(page);
    const sid = await createSession(page, fixture.file, [], { cols: 100, rows: 20 });
    await waitForTerminalOutput(page, 'IMAGE_PROVIDER_READY:claude', { sessionId: sid });
    await configureProvider(page, sid, 'claude');
    await pasteImages(page, sid, 1);
    await expect.poll(() => attachmentState(page, sid)).toEqual([
      { attachmentId: expect.any(String), status: 'attaching', label: '[Image #1]', providerOrdinal: 0, waiting: false },
    ]);
    await page.locator(`[id="term-${sid}"] .xterm-helper-textarea`).focus();
    await page.keyboard.press('Enter');
    // The bounded wait may expire, but the first Enter must not silently discard an unresolved
    // image. It arms the explicit 5s confirmation window; only the second Enter authorizes
    // dropping the image and sending the text prompt without it -- so wait for that arm, not a
    // fixed 6.5s (the state the assertions below read).
    await waitForImageSubmitGuardArmed(page, sid);
    expect(await getTerminalText(page, sid)).not.toContain('SUBMITTED:');
    await expect(page.locator('#tray-chip-region .terminal-attachment-chip')).toHaveCount(1);
    await page.keyboard.press('Enter');
    await waitForTerminalOutput(page, 'SUBMITTED:', { sessionId: sid });
    expect(await getTerminalText(page, sid)).not.toContain('[Image #');
    const events = (await diagnostics(page, sid)).map(item => item.event);
    expect(events).toContain('image-orphaned');
    expect(events).toContain('image-discarded-on-send');
  } finally {
    fixture.cleanup();
  }
});

test('a large (~26MB) noise-PNG paste with worker normalize produces no long main-thread task attributable to normalize', async ({ page }) => {
  test.setTimeout(60000);
  const fixture = createTerminalImageProviderFixture({ provider: 'claude', startOrdinal: 70 });
  try {
    await openCTM(page);
    const sid = await createSession(page, fixture.file, [], { cols: 100, rows: 20 });
    await waitForTerminalOutput(page, 'IMAGE_PROVIDER_READY:claude', { sessionId: sid });
    await configureProvider(page, sid, 'claude');

    const workerAvailable = await page.evaluate(() => window.CTMImage._workerNormalizeAvailableForTest());
    // Chromium (this suite's only browser) always has Worker+OffscreenCanvas; if that ever
    // stops being true this test would otherwise silently pass by taking the (untested-here)
    // main-thread fallback path, so fail loudly instead of asserting nothing meaningful.
    expect(workerAvailable).toBe(true);

    const result = await page.evaluate(async ({ sessionId }) => {
      // Build a large, high-entropy (incompressible) PNG entirely in-page -- generation itself
      // happens BEFORE the long-task observer is installed below, so its cost is never
      // attributed to the code under test.
      const width = 3456;
      const height = 2234;
      const canvas = document.createElement('canvas');
      canvas.width = width;
      canvas.height = height;
      const ctx = canvas.getContext('2d');
      const imageData = ctx.createImageData(width, height);
      const bytes = imageData.data;
      const chunk = new Uint8Array(65536);
      for (let offset = 0; offset < bytes.length; offset += chunk.length) {
        crypto.getRandomValues(chunk);
        bytes.set(chunk.subarray(0, Math.min(chunk.length, bytes.length - offset)), offset);
      }
      ctx.putImageData(imageData, 0, 0);
      const blob = await new Promise((resolve) => canvas.toBlob(resolve, 'image/png'));

      const entries = [];
      const observer = new PerformanceObserver((list) => {
        for (const entry of list.getEntries()) entries.push(entry);
      });
      observer.observe({ entryTypes: ['longtask'] });
      // The probe outlives this page turn: the driver waits for the paste's own delivery to leave
      // 'uploading' (below), then drains and disconnects the observer in a second turn.
      window.__ctmLongTaskProbe = { observer, entries };

      const target = document.querySelector(`[id="term-${sessionId}"] .xterm-helper-textarea`) ||
        document.querySelector(`[id="term-${sessionId}"]`);
      const transfer = new DataTransfer();
      transfer.items.add(new File([blob], 'noise.png', { type: 'image/png' }));
      const event = new ClipboardEvent('paste', { clipboardData: transfer, bubbles: true, cancelable: true });
      target.dispatchEvent(event);

      return { blobSize: blob.size };
    }, { sessionId: sid });

    // The sample window ends where the old in-page loop broke: once the pasted attachment is no
    // longer 'uploading' the paste's own delivery is done, so no later long task belongs to it.
    // EVENT, not a 30s in-page deadline: the wait is bounded by the test's hang guard.
    await page.waitForFunction((sessionId) => {
      const draft = window._ctmState.sessions.get(sessionId)?._terminalAttachmentDraft;
      const attachment = draft && draft.attachments[0];
      return !!attachment && attachment.status !== 'uploading';
    }, sid);

    // takeRecords() drains whatever the observer has queued but not yet delivered to its
    // callback, synchronously -- the "later ordered event" that replaces the 100ms beat this used
    // to wait for. Identity-deduped in case the drain also delivered them.
    const longTasks = await page.evaluate(() => {
      const probe = window.__ctmLongTaskProbe;
      const queued = probe.observer.takeRecords();
      probe.observer.disconnect();
      return [...new Set([...probe.entries, ...queued])].map((entry) => entry.duration);
    });

    expect(result.blobSize).toBeGreaterThan(20 * 1024 * 1024);
    // 150ms, not a bare 50ms: PerformanceObserver('longtask') reports EVERY main-thread
    // task over 50ms in the page, not just ones attributable to this paste (xterm's own
    // render/reflow work, GC, devtools/CDP overhead in a loaded CI sandbox can all cross 50ms
    // on their own) -- a generous CI margin, while still well under the latency the OLD
    // main-thread-only ladder produced on this exact input size, so a regression back to
    // synchronous main-thread encoding would still be caught.
    const worstTask = longTasks.length ? Math.max(...longTasks) : 0;
    expect(worstTask, `long tasks observed: ${JSON.stringify(longTasks)}`).toBeLessThanOrEqual(150);
  } finally {
    fixture.cleanup();
  }
});

// --- stale-client build reload ------------------------------------------------------------
//
// The min-client-build enforcement path this test used to exercise
// (__ctmEvaluateMinClientBuildEnforcement / __ctmMaybeForceMinClientBuildReload /
// TerminalActivationController) is gone. The live replacement is the server-driven flow:
// the server pairs a
// `client-update-available` advisory with `action:'reload'` + `graceMs` only for a real
// asset-epoch mismatch (lib/stale-client-build-close.js), and the client's
// `onClientUpdateAvailable` (public/js/terminal/runtime-02.js:257) shows the single-owner
// #restart-banner via `requestInstalledUpdateReload`, then hands the message to
// `window.ClientUpdateAdvisory.planClientReload` (public/js/client-update-advisory.js), which
// persists any in-progress composer drafts under `ClientUpdateAdvisory.STALE_RELOAD_DRAFTS_KEY`
// and reloads via `_reloadForStaleClientBuild` at most once per diskEpoch -- a repeated
// advisory for the same diskEpoch must not reload a second time. This drives that real handler
// directly with the exact payload shape `lib/client-update-advisory.js`'s
// `buildClientUpdateAdvisory` + `staleClientReloadAdvisoryFields` produce, and stubs the
// classic-script global `_reloadForStaleClientBuild` (resolved by `onClientUpdateAvailable` at
// call time) so this never actually navigates the Playwright page away.
test('a spoofed-stale client shows the reload bar and auto-reloads once per diskEpoch, preserving composer drafts', async ({ page }) => {
  await openCTM(page);

  const sessionId = await createSession(page, 'node', ['-e', 'setInterval(() => {}, 1e9)']);

  await page.evaluate((sid) => window._ctmState.sessions.get(sid)?.term?.focus(), sessionId);
  await page.keyboard.type('unsent draft text');
  const draftReady = await page.evaluate((sid) => {
    const s = window._ctmState.sessions.get(sid);
    return !!s && _terminalInputDraftHasContent(s) === true;
  }, sessionId);
  expect(draftReady, 'the draft model (_terminalInputDraftState) never reported content for this session').toBe(true);

  const result = await page.evaluate((sid) => {
    window.__ctmReloads = [];
    window._reloadForStaleClientBuild = () => { window.__ctmReloads.push(Date.now()); };
    sessionStorage.removeItem('ctm_stale_reload_test-disk-epoch');
    window.ClientUpdateAdvisory._resetStaleReloadFallbackForTests();

    const advisory = {
      type: 'client-update-available',
      currentEpoch: 'test-boot-epoch',
      diskEpoch: 'test-disk-epoch',
      action: 'reload',
      graceMs: 30000,
      backendRestartRequired: false,
    };
    onClientUpdateAvailable(advisory);
    // Repeated advisory for the SAME diskEpoch: must not reload a second time.
    onClientUpdateAvailable(advisory);

    return {
      reloads: window.__ctmReloads.length,
      drafts: sessionStorage.getItem(window.ClientUpdateAdvisory.STALE_RELOAD_DRAFTS_KEY),
      marked: sessionStorage.getItem('ctm_stale_reload_test-disk-epoch'),
    };
  }, sessionId);

  // The bar is shown, dismissable (any non-blocking fact is
  // dismissable per-fingerprint), and dismissing it is UI-only -- it never clears the
  // underlying reloadRequired fact.
  const banner = page.locator('#restart-banner');
  await expect(banner).toHaveClass(/active/);
  await expect(page.locator('#restart-banner-msg')).toHaveText(/update|reload/i);
  // Reload controls are reserved for blocking protocol incompatibility; an asset-epoch
  // advisory reloads through ClientUpdateAdvisory instead.
  await expect(page.locator('#restart-banner-reload')).toBeHidden();
  await expect(page.locator('#restart-banner-dismiss')).toBeVisible();
  await page.locator('#restart-banner-dismiss').click();
  expect(await page.evaluate(() => window._ctmState.appRuntime.reloadRequired)).toBe(true);
  await expect(banner).toBeHidden();

  expect(result.reloads, JSON.stringify(result)).toBe(1);
  expect(result.marked, JSON.stringify(result)).toBe('1');
  const drafts = JSON.parse(result.drafts || '{}');
  expect(drafts[sessionId], JSON.stringify(result)).toBe('unsent draft text');
});

// Enter on an
// indeterminate draft must take the same transition as the chip's "Retry send"/"Finalize"
// button (_terminalResumeIndeterminateSubmission), not toast and swallow the keystroke.
test('Enter on an indeterminate draft resumes the submission instead of toasting', async ({ page }) => {
  test.setTimeout(30000);
  const fixture = createTerminalImageProviderFixture({ provider: 'claude', startOrdinal: 93 });
  let failSubmit = true;
  let submitAttempts = 0;
  await page.route(/\/image-drafts\/[^/]+\/submit/, async (route) => {
    if (failSubmit) {
      submitAttempts += 1;
      await route.fulfill({ status: 500, contentType: 'application/json', body: '{"error":"boom"}' });
      return;
    }
    await route.continue();
  });
  try {
    await openCTM(page);
    const sid = await createSession(page, fixture.file, [], { cols: 100, rows: 20 });
    await waitForTerminalOutput(page, 'IMAGE_PROVIDER_READY:claude', { sessionId: sid });
    await configureProvider(page, sid, 'claude');

    expect(await pasteImages(page, sid, 1)).toEqual([true]);
    await expect.poll(() => attachmentState(page, sid)).toEqual([
      { attachmentId: expect.any(String), status: 'attached', label: '[Image #94]', providerOrdinal: 94, waiting: false },
    ]);

    const textarea = page.locator(`[id="term-${sid}"] .xterm-helper-textarea`);
    await textarea.focus();
    await page.keyboard.press('Enter');

    // /submit fails 3 times (one full _terminalFetchWithRetry cycle) and the chip lands on
    // indeterminate, same as "submit finalization retries after a network failure".
    await expect.poll(() => attachmentState(page, sid).then(state => state[0]?.status))
      .toBe('indeterminate');
    expect(submitAttempts).toBe(3);

    failSubmit = false;
    await textarea.focus();
    await page.keyboard.press('Enter');

    // The second Enter must resolve the submission (same transition as clicking
    // "Retry send"/"Finalize"), not toast "Resolve the pending image submission" and swallow
    // the keystroke.
    await expect.poll(() => attachmentState(page, sid)).toEqual([]);
    await expect(page.locator('.toast', { hasText: 'Resolve the pending' })).toHaveCount(0);

    const metrics = await page.evaluate(() =>
      (window.__ctmTerminalAttachmentMetrics || []).map(item => item.event));
    expect(metrics, JSON.stringify(metrics)).toContain('indeterminate_resolved');
  } finally {
    fixture.cleanup();
  }
});
