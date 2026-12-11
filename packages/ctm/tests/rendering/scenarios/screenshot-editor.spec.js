// @ts-check
const { test, expect } = require('@playwright/test');
const { getBaseURL, openCTM, installRenderIsolation } = require('../helpers/terminal-helpers');
installRenderIsolation(test);

const tinyPng = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/p9sAAAAASUVORK5CYII=',
  'base64',
);

test.describe('Screenshot editor', () => {
  async function mockScreenshotCapture(page, filename = 'screenshot-shortcut-regression.png') {
    let captureCount = 0;
    await page.route('**/api/screenshot**', async (route) => {
      captureCount += 1;
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ ok: true, filename }),
      });
    });
    await page.route(`**/api/images/file/${filename}**`, async (route) => {
      await route.fulfill({ status: 200, contentType: 'image/png', body: tinyPng });
    });
    return () => captureCount;
  }

  test('reopens with the visible tool matching the active drawing tool', async ({ page }) => {
    await page.route('**/api/images/file/screenshot-editor-regression.png**', async (route) => {
      await route.fulfill({ status: 200, contentType: 'image/png', body: tinyPng });
    });

    await openCTM(page);

    await page.evaluate(() => window.Screenshot.openFromCapture({ filename: 'screenshot-editor-regression.png' }));
    const editor = page.locator('#screenshot-editor');
    await expect(editor).toHaveClass(/active/);

    await editor.locator('button[data-tool="rect"]').click();
    await expect(editor.locator('button[data-tool="rect"]')).toHaveClass(/active/);
    await expect(editor.locator('button[data-tool="arrow"]')).not.toHaveClass(/active/);

    await editor.locator('button[data-action="cancel"]').click();
    await expect(editor).not.toHaveClass(/active/);

    await page.evaluate(() => window.Screenshot.openFromCapture({ filename: 'screenshot-editor-regression.png' }));
    await expect(editor).toHaveClass(/active/);
    await expect(editor.locator('button[data-tool="rect"]')).toHaveClass(/active/);
    await expect(editor.locator('button[data-tool="arrow"]')).not.toHaveClass(/active/);
  });

  test('opens an existing image in the original editor and applies a PNG', async ({ page }) => {
    await page.route('**/draft-preview.png**', route => route.fulfill({ status: 200, contentType: 'image/png', body: tinyPng }));
    await openCTM(page);
    await page.evaluate(() => {
      window.__appliedDraftImage = null;
      window.__draftEditorTrigger = document.createElement('button');
      window.__draftEditorTrigger.id = 'draft-editor-trigger';
      document.body.appendChild(window.__draftEditorTrigger);
      window.__draftEditorTrigger.focus();
      window.Screenshot.open({
        source: '/draft-preview.png',
        title: 'Edit [Image #1]',
        applyLabel: 'Apply',
        initialFocus: window.__draftEditorTrigger,
        onApply: async blob => { window.__appliedDraftImage = { type: blob.type, size: blob.size }; },
      });
    });

    const editor = page.locator('#screenshot-editor');
    await expect(editor).toHaveClass(/active/);
    await expect(editor.locator('.ss-toolbar')).toHaveCount(1);
    await expect(editor.locator('.ss-title, .ss-actions, [data-action="redo"]')).toHaveCount(0);
    await editor.locator('[data-action="attach"]').click();
    await expect(editor).not.toHaveClass(/active/);
    await expect.poll(() => page.evaluate(() => window.__appliedDraftImage)).toMatchObject({ type: 'image/png' });
    await expect(page.locator('#draft-editor-trigger')).toBeFocused();
  });

  test('keeps the original single-row screenshot toolbar', async ({ page }) => {
    await page.route('**/toolbar-preview.png**', route => route.fulfill({ status: 200, contentType: 'image/png', body: tinyPng }));
    await openCTM(page);
    await page.evaluate(() => window.Screenshot.open({ source: '/toolbar-preview.png' }));
    const editor = page.locator('#screenshot-editor');
    await expect(editor.locator('.ss-toolbar')).toHaveCount(1);
    await expect(editor.locator('[data-tool="arrow"]')).toContainText('Arrow');
    await expect(editor.locator('[data-action="copy"]')).toBeVisible();
    await expect(editor.locator('[data-action="save"]')).toBeVisible();
    await expect(editor.locator('[data-action="cancel"]')).toContainText('Close');
  });

  test('session toolbar keeps feedback in the global header only', async ({ page }) => {
    await openCTM(page);
    await page.evaluate(() => {
      window.createTerminal('toolbar-feedback-regression', {
        active: true,
        meta: { id: 'toolbar-feedback-regression', label: 'Toolbar feedback regression' },
      });
    });

    const terminal = page.locator('#term-toolbar-feedback-regression');
    await expect(terminal.locator('.session-toolbar')).toBeVisible();
    await expect(terminal.locator('.feedback-session-btn')).toHaveCount(0);
    await expect(terminal.locator('.session-toolbar')).not.toContainText('Feedback');
    await expect(page.locator('#global-feedback-btn')).toBeVisible();
  });

  test('keyboard shortcuts open screenshot capture without stealing plain ctrl+s', async ({ page }) => {
    const captureCount = await mockScreenshotCapture(page);
    await openCTM(page);

    await page.keyboard.press('Control+Shift+S');
    // No deadline: the matcher falls back to the config's expect.timeout (60 000,
    // tests/rendering/playwright.config.js), no shorter than the 5 s literal it replaces.
    await expect(page.locator('#screenshot-editor')).toHaveClass(/active/);
    expect(captureCount()).toBe(1);

    await page.locator('#screenshot-editor [data-action="cancel"]').click();
    await expect(page.locator('#screenshot-editor')).not.toHaveClass(/active/);

    await page.evaluate(() => {
      window.createTerminal('screenshot-shortcut-terminal', {
        active: true,
        meta: { id: 'screenshot-shortcut-terminal', label: 'Screenshot shortcut terminal' },
      });
    });
    await page.locator('#term-screenshot-shortcut-terminal .xterm-screen').click();
    await page.keyboard.press('Control+S');
    await expect(page.locator('#screenshot-editor')).not.toHaveClass(/active/);
    expect(captureCount()).toBe(1);

    await page.keyboard.press('Control+Shift+S');
    await expect(page.locator('#screenshot-editor')).toHaveClass(/active/);
    expect(captureCount()).toBe(2);

    await page.locator('#screenshot-editor [data-action="cancel"]').click();
    await page.evaluate(async () => {
      window.navTo('prompts');
      if (!window.PE.state.currentPromptId) await window.PE.createNewPrompt();
    });
    await page.waitForFunction(() => {
      const editor = document.getElementById('pe-editor');
      return editor && editor.isContentEditable && editor.offsetParent !== null;
    });
    await page.locator('#pe-editor').click();
    await page.keyboard.type('prompt editor text');
    await page.keyboard.press('Control+S');
    await expect(page.locator('#screenshot-editor')).not.toHaveClass(/active/);
    expect(captureCount()).toBe(2);
  });

  test('a retired owner image load cannot open an editor in the replacement lease', async ({ page }) => {
    let ownerSessionId = 'screenshot-owner-A';
    let ownerGeneration = 101;
    await page.route('**/api/auth/owner/status', route => route.fulfill({ status: 200, contentType: 'application/json',
      body: JSON.stringify({ configured: true, enabled: true, loginAvailable: true, state: 'bound' }) }));
    await page.route('**/api/auth/me', route => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ auth: {
      authenticated: true, source: 'microsoft-owner-session', isLoopback: false,
      principal: { kind: 'owner' }, ownerSessionId, ownerGeneration,
      ownerExpiresAt: 1900000000000, ownerIdleExpiresAt: 1899999900000,
    } }) }));
    await page.route('**/api/auth/owner/session', route => route.fulfill({ status: 200, contentType: 'application/json',
      body: JSON.stringify({ csrfToken: 'screenshot-owner-csrf', sessionId: ownerSessionId,
        expiresAt: 1900000000000, idleExpiresAt: 1899999900000 }) }));
    await page.route('**/api/auth/ws-ticket', route => route.fulfill({ status: 200, contentType: 'application/json',
      body: JSON.stringify({ ticket: 'screenshot-owner-ticket' }) }));
    await page.route('**/api/auth/owner/activity', route => route.fulfill({ status: 204, body: '' }));
    await page.route('**/api/instance/manifest', route => route.fulfill({ status: 200, contentType: 'application/json',
      body: JSON.stringify({ ok: true, cloneDetected: false, instanceId: 'screenshot-owner-instance',
        identity: { instanceId: 'screenshot-owner-instance' } }) }));
    // The private scope reads auth + manifest in ONE atomic request, so the owner
    // flip this test performs has to be visible on that read too.
    await page.route('**/api/auth/identity', route => route.fulfill({ status: 200, contentType: 'application/json',
      body: JSON.stringify({ ok: true, auth: {
        authenticated: true, source: 'microsoft-owner-session', isLoopback: false,
        principal: { kind: 'owner' }, ownerSessionId, ownerGeneration,
        ownerExpiresAt: 1900000000000, ownerIdleExpiresAt: 1899999900000,
      }, manifest: { ok: true, cloneDetected: false, instanceId: 'screenshot-owner-instance',
        identity: { instanceId: 'screenshot-owner-instance' } } }) }));
    await page.route('**/api/diagnostics/client-health/ping', route => route.fulfill({ status: 200,
      contentType: 'application/json', body: JSON.stringify({ serverNow: Date.now() }) }));
    await page.route('**/api/diagnostics/client-health', route => route.fulfill({ status: 204, body: '' }));
    await page.route('**/api/settings**', route => route.fulfill({ status: 200, contentType: 'application/json', body: '{}' }));
    let ownerSocketGeneration = 0;
    await page.routeWebSocket(/.*/, socket => {
      const socketGeneration = ++ownerSocketGeneration;
      socket.send(JSON.stringify({ type: 'hello', clientId: `screenshot-owner-client-${socketGeneration}`, socketGeneration,
        terminalProtocol: 2, appVersion: { version: 'fixture', terminalProtocol: 2, assetEpoch: 'fixture-assets' } }));
      socket.send(JSON.stringify({ type: 'server-ready' }));
      socket.onMessage(data => {
        let message;
        try { message = JSON.parse(String(data)); } catch { return; }
        if (message.type === 'list') socket.send(JSON.stringify({ type: 'sessions', sessions: [] }));
      });
    });
    await page.addInitScript(() => {
      const NativeImage = window.Image;
      function TrackedImage(...args) {
        const image = new NativeImage(...args);
        image.addEventListener('load', () => {
          window.__screenshotImageLoadSignals = (window.__screenshotImageLoadSignals || 0) + 1;
        });
        return image;
      }
      TrackedImage.prototype = NativeImage.prototype;
      Object.setPrototypeOf(TrackedImage, NativeImage);
      window.Image = TrackedImage;
    });

    let releaseImage;
    let imageRequestEntered;
    const imageEntered = new Promise(resolve => { imageRequestEntered = resolve; });
    const imageGate = new Promise(resolve => { releaseImage = resolve; });
    let releaseImageB;
    let imageRequestEnteredB;
    const imageEnteredB = new Promise(resolve => { imageRequestEnteredB = resolve; });
    const imageGateB = new Promise(resolve => { releaseImageB = resolve; });
    await page.route('**/api/images/file/screenshot-retired-A.png**', async route => {
      imageRequestEntered();
      await imageGate;
      await route.fulfill({ status: 200, contentType: 'image/png', body: tinyPng });
    });
    await page.route('**/api/images/file/screenshot-current-B.png**', async route => {
      imageRequestEnteredB();
      await imageGateB;
      await route.fulfill({ status: 200, contentType: 'image/svg+xml', body:
        '<svg xmlns="http://www.w3.org/2000/svg" width="320" height="180"><rect width="320" height="180" fill="#172033"/></svg>' });
    });
    let olderRouteImageReads = 0;
    let newerRouteImageReads = 0;
    await page.route('**/api/images/file/route-older.png**', route => {
      olderRouteImageReads += 1;
      return route.fulfill({ status: 200, contentType: 'image/png', body: tinyPng });
    });
    await page.route('**/api/images/file/route-newer.png**', route => {
      newerRouteImageReads += 1;
      return route.fulfill({ status: 200, contentType: 'image/png', body: tinyPng });
    });
    await page.route('**/api/images/file/screenshot-current-C.png**', route => route.fulfill({
      status: 200, contentType: 'image/png', body: tinyPng,
    }));
    await page.route('**/api/images/file/screenshot-attach-C.png**', route => route.fulfill({
      status: 200, contentType: 'image/png', body: tinyPng,
    }));
    await page.route('**/api/images/file/screenshot-current-D.png**', route => route.fulfill({
      status: 200, contentType: 'image/png', body: tinyPng,
    }));
    await page.route('**/api/images/file/screenshot-attach-D.png**', route => route.fulfill({
      status: 200, contentType: 'image/png', body: tinyPng,
    }));
    await page.route('**/api/images/file/screenshot-current-E.png**', route => route.fulfill({
      status: 200, contentType: 'image/png', body: tinyPng,
    }));
    await page.route('**/api/images/file/screenshot-sameid-F.png**', route => route.fulfill({
      status: 200, contentType: 'image/png', body: tinyPng,
    }));
    await page.route('**/api/images/file/screenshot-deferred.png**', route => route.fulfill({
      status: 200, contentType: 'image/png', body: tinyPng,
    }));
    await page.route('**/draft-owner-preview.png**', route => route.fulfill({
      status: 200, contentType: 'image/png', body: tinyPng,
    }));
    let draftPutCount = 0;
    await page.route('**/api/sessions/screenshot-draft-session/image-drafts**', route => {
      if (route.request().method() === 'GET') return route.fulfill({ status: 200, contentType: 'application/json', body: '{"images":[]}' });
      draftPutCount += 1;
      const attachmentId = new URL(route.request().url()).pathname.split('/').pop();
      return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({
        attachmentId, etag: attachmentId === 'draft-server-B' ? '"draft-B2"' : '"draft-A2"',
        previewUrl: '/draft-owner-preview.png',
      }) });
    });
    let screenshotImageReads = 0;
    await page.route('**/api/screenshot**', route => route.fulfill({ status: 200, contentType: 'application/json',
      body: JSON.stringify({ ok: true, filename: 'screenshot-from-start.png' }) }));
    await page.route('**/api/images/file/screenshot-from-start.png**', route => {
      screenshotImageReads += 1;
      return route.fulfill({ status: 200, contentType: 'image/png', body: tinyPng });
    });

    async function createDraftSession(id, clientId, attachmentId, etag) {
      await page.evaluate(({ sessionId, clientId: draftClientId, attachmentId: serverAttachmentId, etag: version }) => {
        window.createTerminal(sessionId, { active: true, meta: { id: sessionId, label: 'Screenshot draft session' } });
        const session = window._ctmState.sessions.get(sessionId) || { meta: { id: sessionId }, type: 'pty' };
        window._ctmState.sessions.set(sessionId, session);
        window._ctmState.activeTab = sessionId;
        if (!window._ctmState.tabOrder.includes(sessionId)) window._ctmState.tabOrder.push(sessionId);
        if (window._ctmState.activeTab !== sessionId) window.activateTab(sessionId);
        session._terminalAttachmentDraft = null;
        window._terminalRenderAttachmentDraft(sessionId);
        const draft = session._terminalAttachmentDraft;
        const attachment = window.TerminalAttachmentDraft.addUploading(draft, { clientId: draftClientId });
        window.TerminalAttachmentDraft.markReady(draft, draftClientId, { attachmentId: serverAttachmentId, etag: version,
          previewUrl: '/draft-owner-preview.png', editable: true });
        window.TerminalAttachmentDraft.beginAttachment(draft, draftClientId);
        window.TerminalAttachmentDraft.markAttached(draft, draftClientId, { attachmentId: serverAttachmentId, etag: version,
          previewUrl: '/draft-owner-preview.png', editable: true });
        window['__attachment_' + draftClientId] = attachment;
        window._terminalRenderAttachmentDraft(sessionId);
      }, { sessionId: id, clientId, attachmentId, etag });
      // The queued current-owner restore has its own legitimate tray render.
      // Finish it before measuring a retired owner's later continuation.
      await page.evaluate(async sessionId => {
        const context = window._ctmState.sessions.get(sessionId)?._terminalAttachmentDraftContext;
        if (!context) throw new Error('draft context was not created');
        await context.restoreOperation;
      }, id);
    }

    await page.goto(`${getBaseURL()}/index.html`, { waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => window.__ctmBootReady === true
      && window.CTMRootPrivateAccess?.isCurrent(window.CTMRootPrivateAccess.capture()) === true);
    await page.evaluate(() => {
      window.__screenshotLeaseA = window.CTMRootPrivateAccess.capture();
      window.__screenshotAOperation = window.Screenshot.openFromCapture({ filename: 'screenshot-retired-A.png' });
    });
    await imageEntered;

    ownerSessionId = 'screenshot-owner-B';
    ownerGeneration = 102;
    await page.evaluate(() => window.retryRootPrivatePreparation());
    await page.waitForFunction(() => {
      const access = window.CTMRootPrivateAccess;
      return access && access.capture() && access.isCurrent(access.capture())
        && !access.isCurrent(window.__screenshotLeaseA);
    });
    await page.evaluate(() => {
      window.__screenshotBSettled = false;
      window.__screenshotBOperation = window.Screenshot.open({ source: '/api/images/file/screenshot-current-B.png' });
      window.__screenshotBOperation.then(() => { window.__screenshotBSettled = true; });
    });
    await imageEnteredB;
    expect(await page.evaluate(async () => {
      const opened = await window.Screenshot.open({ source: '/api/images/file/screenshot-current-B.png' }, window.__screenshotLeaseA);
      await Promise.resolve();
      return {
        staleOpenSucceeded: opened === true,
        pendingBSettled: window.__screenshotBSettled,
        editorActive: document.getElementById('screenshot-editor').classList.contains('active'),
        bLeaseCurrent: window.CTMRootPrivateAccess.isCurrent(window.CTMRootPrivateAccess.capture()),
      };
    })).toEqual({ staleOpenSucceeded: false, pendingBSettled: false, editorActive: false, bLeaseCurrent: true });
    releaseImageB();
    await page.evaluate(async () => {
      await window.__screenshotBOperation;
      window.__screenshotCanvasB = document.querySelector('#screenshot-editor canvas');
      window.__screenshotCanvasB.dataset.lease = 'B';
    });
    await expect(page.locator('#screenshot-editor')).toHaveClass(/active/);
    await page.locator('#screenshot-editor [data-tool="text"]').click();
    await page.locator('#screenshot-editor canvas').click({ position: { x: 40, y: 35 } });
    const annotationInput = page.locator('#screenshot-editor .ss-canvas-wrap input[type="text"]');
    await expect(annotationInput).toBeVisible();
    await annotationInput.click();
    await expect(annotationInput).toBeFocused();
    await page.keyboard.type('B annotation');
    await expect(annotationInput).toHaveValue('B annotation');
    expect(await page.evaluate(() => ({
      inputFocused: document.activeElement === document.querySelector('#screenshot-editor .ss-canvas-wrap input[type="text"]'),
      inputValue: document.querySelector('#screenshot-editor .ss-canvas-wrap input[type="text"]')?.value || '',
    }))).toEqual({ inputFocused: true, inputValue: 'B annotation' });
    expect(await page.evaluate(async () => {
      const openResult = await window.Screenshot.open({ source: '/api/images/file/screenshot-current-C.png' });
      const captureResult = await window.Screenshot.openFromCapture({ filename: 'screenshot-current-C.png' });
      return {
        openResult,
        captureResult,
        canvasBPreserved: window.__screenshotCanvasB?.isConnected === true
          && window.__screenshotCanvasB.dataset.lease === 'B',
        editorActive: document.getElementById('screenshot-editor').classList.contains('active'),
        textInputFocused: document.activeElement === document.querySelector('#screenshot-editor .ss-canvas-wrap input[type="text"]'),
        textInputValue: document.querySelector('#screenshot-editor input[type="text"]')?.value || '',
      };
    })).toEqual({ openResult: false, captureResult: false, canvasBPreserved: true,
      editorActive: true, textInputFocused: true, textInputValue: 'B annotation' });
    await page.locator('#screenshot-editor [data-tool="rect"]').click();
    await expect(page.locator('#screenshot-editor [data-tool="rect"]')).toHaveClass(/active/);
    await page.keyboard.press('Control+z');
    await expect(page.locator('#screenshot-editor')).toHaveClass(/active/);

    releaseImage();
    await page.evaluate(() => window.__screenshotAOperation);
    await page.waitForFunction(() => window.__screenshotImageLoadSignals === 2);
    expect(await page.evaluate(() => ({
      aLeaseCurrent: window.CTMRootPrivateAccess.isCurrent(window.__screenshotLeaseA),
      bLeaseCurrent: window.CTMRootPrivateAccess.isCurrent(window.CTMRootPrivateAccess.capture()),
      editorActive: document.getElementById('screenshot-editor').classList.contains('active'),
      bCanvasPreserved: window.__screenshotCanvasB?.isConnected === true
        && window.__screenshotCanvasB.dataset.lease === 'B',
    }))).toEqual({ aLeaseCurrent: false, bLeaseCurrent: true, editorActive: true, bCanvasPreserved: true });

    await page.evaluate(() => window.Screenshot.cancel());
    await page.evaluate(() => {
      const nativeFetch = window.fetch.bind(window);
      window.fetch = async (...args) => {
        const response = await nativeFetch(...args);
        if (new URL(args[0], location.href).pathname !== '/api/screenshot') return response;
        const nativeJson = response.json.bind(response);
        Object.defineProperty(response, 'json', { configurable: true, value: async () => {
          window.__screenshotJsonEntered = true;
          await new Promise(resolve => { window.__releaseScreenshotJson = resolve; });
          const data = await nativeJson();
          window.__screenshotJsonConsumed = true;
          return data;
        } });
        return response;
      };
      window.__screenshotStartOperation = window.Screenshot.start();
    });
    await page.waitForFunction(() => window.__screenshotJsonEntered === true);
    await page.evaluate(() => { window.__screenshotLeaseB = window.CTMRootPrivateAccess.capture(); });
    ownerSessionId = 'screenshot-owner-C';
    ownerGeneration = 103;
    await page.evaluate(() => window.retryRootPrivatePreparation());
    await page.waitForFunction(() => {
      const access = window.CTMRootPrivateAccess;
      return access?.capture() && access.isCurrent(access.capture()) && !access.isCurrent(window.__screenshotLeaseB);
    });
    await page.evaluate(async () => {
      window.__screenshotCLease = window.CTMRootPrivateAccess.capture();
      await window.Screenshot.open({ source: '/api/images/file/screenshot-current-C.png' });
      window.__screenshotCanvasC = document.querySelector('#screenshot-editor canvas');
      window.__screenshotCanvasC.dataset.lease = 'C';
    });
    await page.evaluate(() => window.__releaseScreenshotJson());
    // The lease rotation retired the
    // operation mid-response, so its fetch was aborted and the stale body is never consumed.
    expect(await page.evaluate(() => window.__screenshotStartOperation)).toBe(false);
    expect(await page.evaluate(() => ({ entered: window.__screenshotJsonEntered === true, consumed: window.__screenshotJsonConsumed === true })))
      .toEqual({ entered: true, consumed: false });
    expect(await page.evaluate(() => ({
      canvasCPreserved: window.__screenshotCanvasC?.isConnected === true
        && window.__screenshotCanvasC.dataset.lease === 'C',
      currentLease: window.CTMRootPrivateAccess.isCurrent(window.CTMRootPrivateAccess.capture()),
    }))).toEqual({ canvasCPreserved: true, currentLease: true });
    expect(screenshotImageReads).toBe(0);

    await page.evaluate(() => window.Screenshot.cancel());
    await page.evaluate(() => {
      const nativeToBlob = HTMLCanvasElement.prototype.toBlob;
      window.__nativeScreenshotToBlob = nativeToBlob;
      HTMLCanvasElement.prototype.toBlob = function(callback, ...args) {
        return nativeToBlob.call(this, blob => {
          window.__releaseScreenshotBlob = () => callback(blob);
          window.__screenshotBlobProduced = true;
        }, ...args);
      };
      window.__screenshotAttachCalled = false;
    });
    expect(await page.evaluate(async () => await window.Screenshot.open({
      source: '/api/images/file/screenshot-attach-C.png', onApply: async () => {
        window.__screenshotAttachCalled = true;
      },
    }))).toBe(true);
    const cAttachButton = page.locator('#screenshot-editor [data-action="attach"]');
    await cAttachButton.click();
    await page.waitForFunction(() => window.__screenshotBlobProduced === true);
    ownerSessionId = 'screenshot-owner-D';
    ownerGeneration = 104;
    await page.evaluate(() => window.retryRootPrivatePreparation());
    await page.waitForFunction(() => {
      const access = window.CTMRootPrivateAccess;
      return access?.capture() && access.isCurrent(access.capture()) && !access.isCurrent(window.__screenshotCLease);
    });
    await page.evaluate(() => window.Screenshot.cancel());
    expect(await page.evaluate(async () => {
      window.__screenshotDLease = window.CTMRootPrivateAccess.capture();
      return await window.Screenshot.open({ source: '/api/images/file/screenshot-current-D.png' });
    })).toBe(true);
    await page.evaluate(async () => {
      window.__screenshotCanvasD = document.querySelector('#screenshot-editor canvas');
      window.__screenshotCanvasD.dataset.lease = 'D';
      window.__releaseScreenshotBlob();
      await Promise.resolve();
    });
    expect(await page.evaluate(() => ({
      staleAttachCallbackCalled: window.__screenshotAttachCalled,
      canvasDPreserved: window.__screenshotCanvasD?.isConnected === true
        && window.__screenshotCanvasD.dataset.lease === 'D',
      editorActive: document.getElementById('screenshot-editor').classList.contains('active'),
    }))).toEqual({ staleAttachCallbackCalled: false, canvasDPreserved: true, editorActive: true });

    await page.evaluate(() => window.Screenshot.cancel());
    expect(await page.evaluate(async () => {
      HTMLCanvasElement.prototype.toBlob = window.__nativeScreenshotToBlob;
      window.__screenshotApplyEntered = false;
      window.__screenshotApplyFinished = false;
      return await window.Screenshot.open({ source: '/api/images/file/screenshot-attach-D.png', onApply: async () => {
        window.__screenshotApplyEntered = true;
        await new Promise(resolve => { window.__releaseScreenshotApply = resolve; });
        window.__screenshotApplyFinished = true;
      } });
    })).toBe(true);
    await page.locator('#screenshot-editor [data-action="attach"]').click();
    await page.waitForFunction(() => window.__screenshotApplyEntered === true);
    ownerSessionId = 'screenshot-owner-E';
    ownerGeneration = 105;
    await page.evaluate(() => window.retryRootPrivatePreparation());
    await page.waitForFunction(() => {
      const access = window.CTMRootPrivateAccess;
      return access?.capture() && access.isCurrent(access.capture()) && !access.isCurrent(window.__screenshotDLease);
    });
    await page.evaluate(async () => {
      window.__screenshotELease = window.CTMRootPrivateAccess.capture();
      await window.Screenshot.open({ source: '/api/images/file/screenshot-current-E.png' });
      window.__screenshotCanvasE = document.querySelector('#screenshot-editor canvas');
      window.__screenshotCanvasE.dataset.lease = 'E';
      window.__releaseScreenshotApply();
      await Promise.resolve();
    });
    await page.waitForFunction(() => window.__screenshotApplyFinished === true);
    expect(await page.evaluate(() => ({
      canvasEPreserved: window.__screenshotCanvasE?.isConnected === true
        && window.__screenshotCanvasE.dataset.lease === 'E',
      editorActive: document.getElementById('screenshot-editor').classList.contains('active'),
      leaseECurrent: window.CTMRootPrivateAccess.isCurrent(window.__screenshotELease),
    }))).toEqual({ canvasEPreserved: true, editorActive: true, leaseECurrent: true });

    const claimState = await page.evaluate(() => {
      const store = _screenshotStore(window.__screenshotELease);
      _screenshotRecordClaim('same-id-across-owner-leases', store);
      return { raw: localStorage.getItem('ctm:screenshotClaims'), scoped: store.getItem('ctm:screenshotClaims') };
    });
    expect(claimState.raw).toBeNull();
    expect(JSON.parse(claimState.scoped)['same-id-across-owner-leases']).toBeTruthy();

    await page.evaluate(() => {
      window.Screenshot.cancel();
      const previousOpen = window.Screenshot.open.bind(window.Screenshot);
      window.Screenshot.open = (options, lease) => {
        if (typeof options?.onApply !== 'function') return previousOpen(options, lease);
        const onApply = options.onApply;
        return previousOpen({ ...options, onApply: (...args) => {
          const operation = onApply(...args);
          window.__draftApplyOperation = operation;
          return operation;
        } }, lease);
      };
      const previousFetch = window.fetch.bind(window);
      window.fetch = async (...args) => {
        const response = await previousFetch(...args);
        if (new URL(args[0], location.href).pathname !== '/api/sessions/screenshot-draft-session/image-drafts/draft-server-A') return response;
        const nativeJson = response.json.bind(response);
        Object.defineProperty(response, 'json', { configurable: true, value: async () => {
          window.__draftResponseJsonEntered = true;
          await new Promise(resolve => { window.__releaseDraftResponseJson = resolve; });
          const value = await nativeJson();
          window.__draftResponseJsonConsumed = true;
          return value;
        } });
        return response;
      };
      window.__draftToastCalls = 0;
      const originalToast = window.toast;
      window.toast = (...args) => { window.__draftToastCalls += 1; return originalToast(...args); };
    });
    await createDraftSession('screenshot-draft-session', 'draft-client-same', 'draft-server-A', '"draft-A1"');
    await page.evaluate(() => {
      window.__draftAttachmentA = window['__attachment_draft-client-same'];
      window.__oldDraftChipA = document.querySelector('#tray-chip-region .terminal-attachment-chip');
    });
    expect(await page.evaluate(() => ({
      activeTab: window._ctmState.activeTab,
      draftCount: window._ctmState.sessions.get('screenshot-draft-session')?._terminalAttachmentDraft?.attachments.length,
      chipCount: document.querySelectorAll('#tray-chip-region .terminal-attachment-chip').length,
      renderer: typeof window._terminalRenderAttachmentDraft,
    }))).toEqual({ activeTab: 'screenshot-draft-session', draftCount: 1, chipCount: 1, renderer: 'function' });
    await page.locator('#tray-chip-region .terminal-attachment-chip').click();
    await expect(page.locator('#screenshot-editor [data-action="attach"]')).toBeVisible();
    await page.locator('#screenshot-editor [data-action="attach"]').click();
    await page.waitForFunction(() => window.__draftResponseJsonEntered === true);
    await page.evaluate(() => {
      if (typeof window.__draftApplyOperation?.then !== 'function') throw new Error('draft apply operation was not captured');
      window.__retiredDraftApplyOperation = window.__draftApplyOperation;
    });
    ownerSessionId = 'screenshot-owner-F';
    ownerGeneration = 106;
    await page.evaluate(() => window.retryRootPrivatePreparation());
    await page.waitForFunction(() => {
      const access = window.CTMRootPrivateAccess;
      return access?.capture() && access.isCurrent(access.capture()) && !access.isCurrent(window.__screenshotELease);
    });
    await page.evaluate(async () => {
      window.__screenshotFLease = window.CTMRootPrivateAccess.capture();
      window.__draftDomMutationCount = 0;
      window.__draftDomObserver = new MutationObserver(records => {
        window.__draftDomMutationCount += records.filter(record => record.type === 'childList').length;
      });
      window.__draftDomObserver.observe(document.getElementById('tray-chip-region'), { childList: true, subtree: true });
    });
    await createDraftSession('screenshot-draft-session', 'draft-client-same', 'draft-server-B', '"draft-B1"');
    await page.evaluate(() => {
      window.__draftAttachmentB = window['__attachment_draft-client-same'];
      window.__draftDomObserver.takeRecords();
      window.__draftDomMutationCount = 0;
    });
    const draftPutCountBeforeOldChip = draftPutCount;
    expect(await page.evaluate(async () => {
      window.__focusBeforeRetiredChip = document.activeElement;
      window.__oldDraftChipA.click();
      await Promise.resolve();
      await Promise.resolve();
      return {
        editorActive: document.getElementById('screenshot-editor').classList.contains('active'),
        bStatus: window.__draftAttachmentB.status,
        bEtag: window.__draftAttachmentB.etag,
        focusUnchanged: document.activeElement === window.__focusBeforeRetiredChip,
        staleRenderCalls: window.__draftDomMutationCount,
      };
    })).toEqual({ editorActive: false, bStatus: 'attached', bEtag: '"draft-B1"', focusUnchanged: true, staleRenderCalls: 0 });
    expect(draftPutCount).toBe(draftPutCountBeforeOldChip);
    await page.evaluate(async () => {
      await window.Screenshot.open({ source: '/api/images/file/screenshot-current-B.png' });
      window.__screenshotCanvasF = document.querySelector('#screenshot-editor canvas');
      window.__screenshotCanvasF.dataset.lease = 'F';
    });
    await page.evaluate(async () => {
      // Measure only the retired operation after the replacement editor is ready.
      window.__draftDomObserver.takeRecords();
      window.__draftDomMutationCount = 0;
      window.__releaseDraftResponseJson();
      await window.__retiredDraftApplyOperation;
    });
    expect(await page.evaluate(() => ({
      responseBodyConsumed: window.__draftResponseJsonConsumed === true,
      retiredDraftStillEditing: window.__draftAttachmentA.status === 'editing',
      bDraftStillAttached: window.__draftAttachmentB.status === 'attached',
      staleRenderCalls: window.__draftDomMutationCount,
      staleToastCalls: window.__draftToastCalls,
      fCanvasPreserved: window.__screenshotCanvasF?.isConnected === true
        && window.__screenshotCanvasF.dataset.lease === 'F',
      editorActive: document.getElementById('screenshot-editor').classList.contains('active'),
    }))).toEqual({ responseBodyConsumed: true, retiredDraftStillEditing: true, bDraftStillAttached: true,
      staleRenderCalls: 0, staleToastCalls: 0, fCanvasPreserved: true, editorActive: true });

    await page.evaluate(() => window.Screenshot.cancel());
    await page.locator('#tray-chip-region .terminal-attachment-chip').click();
    await expect(page.locator('#screenshot-editor [data-action="attach"]')).toBeVisible();
    const currentDraftPut = page.waitForRequest(request => request.method() === 'PUT'
      && new URL(request.url()).pathname.endsWith('/image-drafts/draft-server-B'));
    await page.locator('#screenshot-editor [data-action="attach"]').click();
    const currentDraftRequest = await currentDraftPut;
    expect(currentDraftRequest.headers()['if-match']).toBe('"draft-B1"');
    await expect(page.locator('#screenshot-editor')).not.toHaveClass(/active/);
    expect(await page.evaluate(() => ({ status: window.__draftAttachmentB.status, etag: window.__draftAttachmentB.etag })))
      .toEqual({ status: 'attached', etag: '"draft-B2"' });

    ownerSessionId = 'screenshot-owner-F';
    await page.evaluate(() => onScreenshotCaptured({ id: 'same-id-across-owner-leases', filename: 'screenshot-sameid-F.png' }));
    await expect(page.locator('#screenshot-editor')).toHaveClass(/active/);
    expect(await page.locator('#screenshot-editor canvas').count()).toBe(1);
    await page.evaluate(() => { window.__screenshotFLease = window.CTMRootPrivateAccess.capture(); });

    await page.evaluate(() => {
      window.__nativeDocumentHasFocus = document.hasFocus.bind(document);
      document.hasFocus = () => false;
      window.Screenshot.cancel();
      onScreenshotCaptured({ id: 'deferred-owner-F', filename: 'screenshot-deferred.png' });
    });
    await page.waitForFunction(() => typeof _pendingScreenshotCapture !== 'undefined'
      && _pendingScreenshotCapture?.message?.id === 'deferred-owner-F');
    ownerSessionId = 'screenshot-owner-G';
    ownerGeneration = 107;
    await page.evaluate(() => window.retryRootPrivatePreparation());
    await page.waitForFunction(() => {
      const access = window.CTMRootPrivateAccess;
      return access?.capture() && access.isCurrent(access.capture())
        && !_pendingScreenshotCapture && !access.isCurrent(window.__screenshotFLease);
    });
    await page.evaluate(() => {
      document.hasFocus = window.__nativeDocumentHasFocus;
      window.dispatchEvent(new Event('focus'));
    });
    await expect(page.locator('#screenshot-editor')).not.toHaveClass(/active/);

    await page.evaluate(async () => {
      await window.Screenshot.open({ source: '/api/images/file/screenshot-current-E.png' });
      window.__screenshotGLease = window.CTMRootPrivateAccess.capture();
      const clipboard = navigator.clipboard;
      Object.defineProperty(clipboard, 'write', { configurable: true, value: async items => {
        window.__clipboardItems = items;
        window.__clipboardWriteStarted = true;
        await new Promise(resolve => { window.__releaseClipboardWrite = resolve; });
        window.__clipboardWriteFinished = true;
      } });
      window.__clipboardToastBaseline = window.__draftToastCalls;
    });
    await page.locator('#screenshot-editor [data-action="copy"]').click();
    await page.waitForFunction(() => window.__clipboardWriteStarted === true);
    ownerSessionId = 'screenshot-owner-H';
    ownerGeneration = 108;
    await page.evaluate(() => window.retryRootPrivatePreparation());
    await page.waitForFunction(() => {
      const access = window.CTMRootPrivateAccess;
      return access?.capture() && access.isCurrent(access.capture()) && !access.isCurrent(window.__screenshotGLease);
    });
    await page.evaluate(async () => {
      await window.Screenshot.open({ source: '/api/images/file/screenshot-current-E.png' });
      window.__screenshotCanvasH = document.querySelector('#screenshot-editor canvas');
      window.__screenshotCanvasH.dataset.lease = 'H';
      window.__focusBeforeClipboardRelease = document.activeElement;
      window.__releaseClipboardWrite();
      await Promise.resolve();
      await Promise.resolve();
    });
    await page.waitForFunction(() => window.__clipboardWriteFinished === true);
    expect(await page.evaluate(() => ({
      nativeWriteCompleted: window.__clipboardWriteFinished === true,
      staleToastCalls: window.__draftToastCalls - window.__clipboardToastBaseline,
      canvasHPreserved: window.__screenshotCanvasH?.isConnected === true
        && window.__screenshotCanvasH.dataset.lease === 'H',
      editorActive: document.getElementById('screenshot-editor').classList.contains('active'),
      focusUnchanged: document.activeElement === window.__focusBeforeClipboardRelease,
    }))).toEqual({ nativeWriteCompleted: true, staleToastCalls: 0, canvasHPreserved: true,
      editorActive: true, focusUnchanged: true });

    await page.evaluate(() => {
      window.Screenshot.cancel();
      const ownerAccess = window.DesktopOwnerAccess;
      const originalGetRawFetch = ownerAccess.getRawFetch.bind(ownerAccess);
      ownerAccess.getRawFetch = () => {
        const nativeFetch = originalGetRawFetch();
        return async (...args) => {
          const response = await nativeFetch(...args);
          // Root verification is the one atomic /api/auth/identity read.
          if (!window.__gateNextRootVerifyJson
              || new URL(args[0], location.href).pathname !== '/api/auth/identity') return response;
          window.__gateNextRootVerifyJson = false;
          const nativeJson = response.json.bind(response);
          Object.defineProperty(response, 'json', { configurable: true, value: async () => {
            window.__rootVerifyJsonEntered = true;
            await new Promise(resolve => { window.__releaseRootVerifyJson = resolve; });
            const data = await nativeJson();
            window.__rootVerifyJsonConsumed = true;
            return data;
          } });
          return response;
        };
      };
      window.__gateNextRootVerifyJson = true;
      window.__routeOlderPromise = _routeScreenshotCapture({ id: 'route-older', filename: 'route-older.png' });
    });
    await page.waitForFunction(() => window.__rootVerifyJsonEntered === true);
    await page.evaluate(() => {
      window.__routeNewerPromise = _routeScreenshotCapture({ id: 'route-newer', filename: 'route-newer.png' });
    });
    await page.evaluate(() => window.__releaseRootVerifyJson());
    await page.evaluate(async () => {
      window.__routeOlderResult = await window.__routeOlderPromise;
      window.__routeNewerResult = await window.__routeNewerPromise;
    });
    await expect(page.locator('#screenshot-editor')).toHaveClass(/active/);
    expect(await page.evaluate(() => {
      const store = _screenshotStore(window.CTMRootPrivateAccess.capture());
      const claims = JSON.parse(store.getItem('ctm:screenshotClaims') || '{}');
      return {
        responseBodyConsumed: window.__rootVerifyJsonConsumed === true,
        olderRouteResult: window.__routeOlderResult,
        newerRouteResult: window.__routeNewerResult,
        olderClaimed: Object.hasOwn(claims, 'route-older'),
        newerClaimed: Object.hasOwn(claims, 'route-newer'),
      };
    })).toEqual({ responseBodyConsumed: true, olderRouteResult: false, newerRouteResult: true,
      olderClaimed: false, newerClaimed: true });
    expect(olderRouteImageReads).toBe(0);
    expect(newerRouteImageReads).toBe(1);
  });

  test('cancel during capture drops the pending toast at once', async ({ page }) => {
    let captureEntered;
    const captureRequested = new Promise(resolve => { captureEntered = resolve; });
    await page.route('**/api/screenshot**', () => { captureEntered(); /* never fulfil */ });
    await openCTM(page);
    await page.evaluate(() => { window.__op = window.Screenshot.start(); });
    await captureRequested; // the capture fetch is in flight, so cancel must abort it
    // dismiss adds .hide at once but keeps the node 400 ms for the transition
    const pending = page.locator('.toast[data-toast-key="screenshot-pending"]:not(.hide)');
    await expect(pending).toBeVisible();
    await page.evaluate(() => window.Screenshot.cancel());
    // "at once" is a property of the ABORT path, and start()'s own promise is its causal barrier
    // (index.html:39566): cancel() retires the operation and aborts the capture fetch, and the
    // `finally` on every exit path clears the keyed pending toast. Awaiting that promise therefore
    // proves the dismissal happened without any wall-clock budget -- the 130 s toast duration
    // cannot have fired, and the route above never fulfils, so no reply can have produced it
    // either. It also means any error toast start() would raise is already up.
    expect(await page.evaluate(() => window.__op)).toBe(false);
    await expect(pending).toHaveCount(0);
    expect(await page.locator('.toast[data-toast-key="screenshot-error"]').count()).toBe(0);
  });

  test('a superseding start keeps its own pending toast', async ({ page }) => {
    let captureEntered;
    const captureRequested = new Promise(resolve => { captureEntered = resolve; });
    await page.route('**/api/screenshot**', () => { captureEntered(); /* never fulfil */ });
    await openCTM(page);
    await page.evaluate(() => {
      window.__op1 = window.Screenshot.start();
      window.__op2 = window.Screenshot.start();
    });
    // op2 shows its toast before its capture fetch, and op1 has run its finally once it resolves:
    // from here the count is final, so read it once rather than waiting for it.
    await captureRequested;
    expect(await page.evaluate(() => window.__op1)).toBe(false);
    // dismiss adds .hide at once but keeps the node 400 ms for the transition
    const pending = page.locator('.toast[data-toast-key="screenshot-pending"]:not(.hide)');
    expect(await pending.count()).toBe(1);
    await page.evaluate(() => window.Screenshot.cancel());
    // Same causal barrier as the case above: op2's promise settles only after cancel()'s abort has
    // run its `finally`, which is what clears the keyed pending toast -- no wall-clock budget, and
    // neither the 130 s duration nor a server reply (the route never fulfils) can be the producer.
    expect(await page.evaluate(() => window.__op2)).toBe(false);
    await expect(pending).toHaveCount(0);
  });
});
