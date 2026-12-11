// @ts-check
//
// Visual confirmation of the chat-attachment provider-switch dialog.
//
// When a user sends a chat message with an image attachment but the
// active Memda provider lacks vision capability, the backend returns
// 412 MODEL_CAPABILITY_MISSING with a list of providers that DO support
// vision. The frontend then surfaces a window.confirm() dialog so the
// user can switch providers for the turn. On confirm, the same body
// re-POSTs with `allowAutoModelSwitch: true` and the chosen provider.
//
// This test uses Playwright's page.route() to intercept the chat fetch
// at the network layer (more reliable than monkey-patching window.fetch)
// and verify the FRONTEND dialog flow. Backend behavior (resolver, 412
// shape, re-submit) is covered in:
//   packages/agent/tests/chat-capability-resolver.test.js
//   packages/agent/tests/chat-attachments-gap.test.js

const { test, expect } = require('@playwright/test');
const { openCTM, installRenderIsolation } = require('../helpers/terminal-helpers');
installRenderIsolation(test);

const TINY_PNG_DATA_URL =
  'data:image/png;base64,' +
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==';

/**
 * Inject a fake image attachment into the Memda composer's pending
 * attachments queue by synthesizing an input change event on the file
 * picker. Drives the same code path as a real user picking a file.
 */
async function attachImage(page) {
  await page.evaluate((dataUrl) => {
    const input = /** @type {HTMLInputElement} */ (document.getElementById('md-file-input'));
    if (!input) throw new Error('md-file-input not in DOM');
    const bytes = atob(dataUrl.split(',')[1]);
    const u8 = new Uint8Array(bytes.length);
    for (let i = 0; i < bytes.length; i++) u8[i] = bytes.charCodeAt(i);
    const file = new File([u8], 'red-pixel.png', { type: 'image/png' });
    const dt = new DataTransfer();
    dt.items.add(file);
    input.files = dt.files;
    input.dispatchEvent(new Event('change', { bubbles: true }));
  }, TINY_PNG_DATA_URL);
  // Sending is refused until the upload finishes, and only a ready image renders a thumbnail.
  // No explicit deadline: page actions fall back to the page default (use.actionTimeout is
  // unset, playwright.config.js:46-57), bounded by the test's own timeout.
  await page.waitForSelector('#md-attach-preview .md-attach-thumb');
}

test.describe('Memda chat attachment: capability-mismatch switch dialog', () => {
  test('412 → confirm() with alternatives → accept reissues with allowAutoModelSwitch', async ({ page }) => {
    test.setTimeout(60000);
    await openCTM(page);

    /** @type {string[]} */
    const confirmTexts = [];
    page.on('dialog', async (dialog) => {
      confirmTexts.push(dialog.message());
      await dialog.accept();
    });

    /** @type {Array<any>} */
    const requestedBodies = [];
    let chatCallCount = 0;

    // Network-layer intercept: matches BOTH the dev-CTM port (proxied)
    // AND the direct Memda port (auto-resolved by memda.js).
    await page.route('**/api/memda/chat?**', async (route) => {
      const req = route.request();
      let body = null;
      try { body = JSON.parse(req.postData() || ''); } catch {}
      requestedBodies.push(body);
      chatCallCount++;
      if (chatCallCount === 1) {
        await route.fulfill({
          status: 412,
          contentType: 'application/json',
          body: JSON.stringify({
            error: 'Current provider "ollama" lacks required capability(ies): vision',
            code: 'MODEL_CAPABILITY_MISSING',
            needed: ['vision'],
            missing: ['vision'],
            currentProvider: 'ollama',
            alternatives: [
              { providerType: 'anthropic', providerId: 'anthropic-default', label: 'Anthropic', capabilities: ['vision'] },
            ],
          }),
        });
        return;
      }
      // Second call: minimal SSE-ish body so the chat UI can finalize.
      await route.fulfill({
        status: 200,
        contentType: 'text/event-stream',
        body:
          'data: ' + JSON.stringify({ type: 'thinking', turn: 0 }) + '\n\n' +
          'data: ' + JSON.stringify({ type: 'done', reply: 'I see the image (mocked).' }) + '\n\n',
      });
    });

    // Switch to Memda tab + wait for chat composer to render.
    await page.evaluate(() => { window.location.hash = '#memda'; });
    await page.waitForSelector('#memda-chat-input');

    // Attach + type + send.
    await attachImage(page);
    await page.locator('#memda-chat-input').fill('what is in this picture?');
    await page.evaluate(() => {
      // @ts-ignore — call the public MD namespace directly to skip
      // any keydown-handler wiring drift.
      window.MD._sendChat();
    });

    // Wait for second fetch (poll-style — more robust than waitForFunction
    // when the page doesn't expose the counter on window).
    await expect.poll(() => chatCallCount).toBeGreaterThanOrEqual(2);

    expect(confirmTexts.length).toBeGreaterThanOrEqual(1);
    const dialogText = confirmTexts[0];
    // Sanity checks on the user-facing message: provider, capability,
    // alternative label, and the "for this turn" hint must all surface.
    expect(dialogText).toContain('ollama');
    expect(dialogText).toContain('vision');
    expect(dialogText).toContain('Anthropic');
    expect(dialogText).toContain('for this turn');

    expect(requestedBodies.length).toBeGreaterThanOrEqual(2);
    const firstBody = requestedBodies[0];
    expect(firstBody?.message).toBe('what is in this picture?');
    expect(Array.isArray(firstBody?.attachments)).toBe(true);
    expect(firstBody.attachments[0].type).toBe('image');
    expect(firstBody.allowAutoModelSwitch).toBeFalsy();

    const secondBody = requestedBodies[1];
    expect(secondBody?.allowAutoModelSwitch).toBe(true);
    expect(secondBody?.provider).toBe('anthropic');
    expect(Array.isArray(secondBody?.attachments)).toBe(true);
    expect(secondBody.attachments[0].type).toBe('image');

    await page.screenshot({
      path: test.info().outputPath('memda-attachment-switch-after-accept.png'),
      fullPage: false,
    });
  });

  test('412 → user cancels → no resubmit', async ({ page }) => {
    test.setTimeout(60000);
    await openCTM(page);

    /** @type {string[]} */
    const confirmTexts = [];
    page.on('dialog', async (dialog) => {
      confirmTexts.push(dialog.message());
      await dialog.dismiss();
    });

    /** @type {Array<any>} */
    const requestedBodies = [];
    let chatCallCount = 0;
    await page.route('**/api/memda/chat?**', async (route) => {
      const req = route.request();
      let body = null;
      try { body = JSON.parse(req.postData() || ''); } catch {}
      requestedBodies.push(body);
      chatCallCount++;
      // Always return 412 — if the frontend retries, the count goes up.
      await route.fulfill({
        status: 412,
        contentType: 'application/json',
        body: JSON.stringify({
          error: 'Current provider "ollama" lacks vision',
          code: 'MODEL_CAPABILITY_MISSING',
          needed: ['vision'],
          missing: ['vision'],
          currentProvider: 'ollama',
          alternatives: [
            { providerType: 'anthropic', providerId: 'anthropic-default', label: 'Anthropic', capabilities: ['vision'] },
          ],
        }),
      });
    });

    await page.evaluate(() => { window.location.hash = '#memda'; });
    await page.waitForSelector('#memda-chat-input');
    await attachImage(page);
    await page.locator('#memda-chat-input').fill('see this');
    await page.evaluate(() => {
      // @ts-ignore
      window.MD._sendChat();
    });

    await expect.poll(() => confirmTexts.length).toBeGreaterThanOrEqual(1);

    // Causal barrier instead of a settle sleep: the cancel path only re-renders the
    // composer with an ENABLED send button after the dismiss rejection has run to completion
    // (chat-conversation.js: `chatThinkingState = { isProcessing: false }` → renderChatUI,
    // which emits `#memda-chat-send` without `disabled`). A re-issued POST would already have
    // reached the route handler by then, so the negative assertion below reads a settled state.
    await page.waitForFunction(() => {
      const send = document.getElementById('memda-chat-send');
      return !!send && !send.disabled;
    });
    expect(chatCallCount).toBe(1);
    expect(requestedBodies.length).toBe(1);
  });

  // A late /api/setup/status response re-renders the whole chat (model badge). That render used to
  // rebuild the composer empty: the typed draft and the pending-attachment thumbnail vanished.
  test('late chat re-render keeps the composer draft, focus and pending attachment', async ({ page }) => {
    test.setTimeout(60000);

    /** @type {() => void} */
    let releaseSetupStatus = () => {};
    const held = new Promise((resolve) => { releaseSetupStatus = resolve; });
    await page.route('**/api/setup/status', async (route) => {
      await held;
      await route.continue();
    });
    // Navigate only after the hold is installed: the saved view may restore Memda, whose render
    // fetches /api/setup/status during load.
    await openCTM(page);

    await page.evaluate(() => { window.location.hash = '#memda'; });
    await page.waitForSelector('#memda-chat-input');

    const input = page.locator('#memda-chat-input');
    await input.fill('draft that must survive');
    await attachImage(page);
    // Tag the live composer node: a re-render replaces it, so the tag proves the render happened.
    await page.evaluate(() => {
      // @ts-ignore
      document.getElementById('memda-chat-input').__preRender = true;
    });

    releaseSetupStatus();
    await expect.poll(() => page.evaluate(() => {
      const el = /** @type {any} */ (document.getElementById('memda-chat-input'));
      return !!el && !el.__preRender;
    })).toBe(true);

    await expect(input).toHaveValue('draft that must survive');
    await expect(input).toBeFocused();
    await expect(page.locator('#md-attach-preview .md-attach-thumb')).toBeVisible();
  });
});
