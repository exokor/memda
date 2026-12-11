// @ts-check
'use strict';

// The Conv
// composer's layout pinning, narrow-screen wrap, PTY isolation and focus rule.
//
// Most cases drive the REAL client globals (`createConversationView` / `createViewToggle` /
// `setSessionView` / `CTMConvComposer`) against a synthetic `.term-container`, the harness
// scenarios/conversation-reprime.spec.js uses, so nothing here needs a provider login or a real CLI.
// The live block at the bottom is the exception: it runs a REAL CTM session on the harness's own dev
// server whose PATH `claude` is `tests/fixtures/resume-agents/claude`, and takes the durable outbox
// through an offline->online round trip against it.

const { test, expect } = require('@playwright/test');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { openCTM, createSession, waitForTerminalOutput, installRenderIsolation } = require('./helpers/terminal-helpers');
const { getServerInfo } = require('./helpers/dev-server');
const { claudeProjectDirForCwd } = require('../../lib/resume-cwd');
installRenderIsolation(test);

/**
 * A Claude session (cli.available && conv.available ⇒ eligible) inside a synthetic `.term-container`
 * carrying the view toggle, the xterm placeholder and the conversation view, switched to Conv.
 */
async function mountComposerSession(page, sessionId, { width, height }) {
  await page.evaluate(({ sessionId, width, height }) => {
    const area = document.getElementById('terminal-area');
    const container = document.createElement('div');
    container.className = 'term-container active';
    container.dataset.sessionId = sessionId;
    container.style.cssText = `display:flex;flex-direction:column;width:${width}px;height:${height}px;position:relative;`;

    window._ctmState.sessions.set(sessionId, {
      id: sessionId,
      container,
      meta: { cmd: 'claude' },
      term: { focus() {} },
    });

    const toolbar = document.createElement('div');
    toolbar.className = 'session-toolbar';
    toolbar.appendChild(createViewToggle(sessionId));

    const xterm = document.createElement('div');
    xterm.className = 'xterm';
    xterm.textContent = 'Terminal placeholder';
    xterm.style.cssText = 'display:block;flex:1;';

    const conv = createConversationView(sessionId);
    container.appendChild(toolbar);
    container.appendChild(xterm);
    container.appendChild(conv);
    area.appendChild(container);

    setSessionView(sessionId, 'conversation', { focus: false });
  }, { sessionId, width, height });
}

function composerIn(page, sessionId, selector) {
  return page.evaluate(({ sessionId, selector }) => {
    const container = document.querySelector(`.term-container[data-session-id="${sessionId}"]`);
    return container ? !!container.querySelector(selector) : false;
  }, { sessionId, selector });
}

test.describe('Conv composer layout and keys', () => {
  test.beforeEach(async ({ page }) => {
    await openCTM(page);
    // A fresh dev instance lands on the Setup nav panel, which overlays #terminal-area.
    await page.evaluate(() => navTo('sessions', { skipPersist: true, skipHash: true }));
  });

  for (const viewport of [{ width: 1568, height: 900 }, { width: 1440, height: 900 }]) {
    test(`one .conv-composer docks to the pane's bottom edge (±1px) at ${viewport.width}x${viewport.height}`, async ({ page }) => {
      await page.setViewportSize(viewport);
      const sessionId = `cc-layout-${viewport.width}`;
      await mountComposerSession(page, sessionId, viewport);

      const box = await page.evaluate((sessionId) => {
        const container = document.querySelector(`.term-container[data-session-id="${sessionId}"]`);
        const composer = container.querySelector(':scope > .conv-composer');
        const conv = container.querySelector('.conversation-view');
        const turnList = conv.querySelector('.conversation-turn-list') || conv;
        const lastChild = turnList.lastElementChild;
        return {
          composerCount: container.querySelectorAll(':scope > .conv-composer').length,
          containerBottom: container.getBoundingClientRect().bottom,
          composerBottom: composer.getBoundingClientRect().bottom,
          composerTop: composer.getBoundingClientRect().top,
          convBottom: conv.getBoundingClientRect().bottom,
          lastTurnBottom: lastChild ? lastChild.getBoundingClientRect().bottom : null,
        };
      }, sessionId);

      expect(box.composerCount).toBe(1);
      // The composer is the last flex row — its bottom edge is the pane's, ±1px.
      expect(Math.abs(box.containerBottom - box.composerBottom)).toBeLessThanOrEqual(1);
      // The history is fully above the composer; nothing covers a turn.
      expect(box.convBottom).toBeLessThanOrEqual(box.composerTop + 1);
      if (box.lastTurnBottom !== null) expect(box.lastTurnBottom).toBeLessThanOrEqual(box.composerTop + 1);
    });
  }

  test('at 700px wide the actions row wraps and nothing scrolls horizontally', async ({ page }) => {
    await page.setViewportSize({ width: 700, height: 900 });
    const sessionId = 'cc-narrow';
    await mountComposerSession(page, sessionId, { width: 700, height: 900 });

    const result = await page.evaluate((sessionId) => {
      const container = document.querySelector(`.term-container[data-session-id="${sessionId}"]`);
      const actions = container.querySelector('.conv-composer .agent-ui-composer-actions');
      return {
        flexWrap: getComputedStyle(actions).flexWrap,
        scrollWidth: document.documentElement.scrollWidth,
        clientWidth: document.documentElement.clientWidth,
        composerWidth: container.querySelector('.conv-composer').getBoundingClientRect().width,
        paneWidth: container.getBoundingClientRect().width,
      };
    }, sessionId);

    expect(result.flexWrap).toBe('wrap');
    expect(result.composerWidth).toBeLessThanOrEqual(result.paneWidth + 1);
    expect(result.scrollWidth).toBeLessThanOrEqual(result.clientWidth + 1);
  });

  test('a key typed in the composer sends no PTY input frame on the WS', async ({ page }) => {
    const sessionId = 'cc-keys';
    await mountComposerSession(page, sessionId, { width: 1440, height: 900 });

    const frames = await page.evaluate((sessionId) => {
      const container = document.querySelector(`.term-container[data-session-id="${sessionId}"]`);
      const input = container.querySelector('.conv-composer .agent-ui-composer-input');
      const ws = window._ctmState.ws;
      const sent = [];
      const originalSend = ws.send.bind(ws);
      ws.send = (data) => { try { sent.push(JSON.parse(data)); } catch { sent.push({ raw: String(data) }); } return originalSend(data); };
      input.focus();
      for (const key of ['1', 'a', '?', ' ']) {
        input.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }));
      }
      ws.send = originalSend;
      return sent.filter((frame) => frame && (frame.type === 'input' || frame.type === 'write' || frame.type === 'stdin')).length;
    }, sessionId);

    expect(frames).toBe(0);
  });

  test('page load does not focus the composer; a Conv toggle click does', async ({ page }) => {
    const sessionId = 'cc-focus';
    await mountComposerSession(page, sessionId, { width: 1440, height: 900 });

    const focusedOnMount = await page.evaluate(() => !!document.activeElement
      && document.activeElement.classList.contains('agent-ui-composer-input'));
    expect(focusedOnMount).toBe(false);

    await page.evaluate((sessionId) => {
      const container = document.querySelector(`.term-container[data-session-id="${sessionId}"]`);
      setSessionView(sessionId, 'terminal');
      container.querySelector('.toggle-conversation').click();
    }, sessionId);

    expect(await composerIn(page, sessionId, '.conv-composer')).toBe(true);
    const focusedAfterClick = await page.evaluate(() => !!document.activeElement
      && document.activeElement.classList.contains('agent-ui-composer-input'));
    expect(focusedAfterClick).toBe(true);
  });

  test('pasting an image into the composer attaches it through the shelf and sends no PTY frame', async ({ page }) => {
    const sessionId = 'cc-paste';
    await mountComposerSession(page, sessionId, { width: 1440, height: 900 });

    await page.evaluate((sessionId) => {
      const container = document.querySelector(`.term-container[data-session-id="${sessionId}"]`);
      const input = container.querySelector('.conv-composer .agent-ui-composer-input');
      // The composer's onFiles path runs CTM's own CTMImage/CTMUploader; stub them so the paste is
      // deterministic and never depends on the image store.
      window.CTMImage = { normalizeForProvider: async (file, opts) => ({ blob: file, filename: opts.filename, mimeType: 'image/png' }) };
      window.CTMUploader = { upload: async () => ({ id: 'img-1', filename: 'pasted.png', path: '/data/images/pasted.png' }) };
      const ws = window._ctmState.ws;
      window.__ccPasteSent = [];
      window.__ccPasteRestoreSend = ws.send.bind(ws);
      ws.send = (data) => { try { window.__ccPasteSent.push(JSON.parse(data)); } catch { window.__ccPasteSent.push({ raw: String(data) }); } return window.__ccPasteRestoreSend(data); };
      const file = new File([new Uint8Array([0x89, 0x50, 0x4e, 0x47])], 'shot.png', { type: 'image/png' });
      const dt = new DataTransfer();
      dt.items.add(file);
      const event = new Event('paste', { bubbles: true, cancelable: true });
      Object.defineProperty(event, 'clipboardData', { value: dt });
      window.__ccPasteEvent = event;
      input.focus();
      input.dispatchEvent(event);
    }, sessionId);

    // Causal barrier: the attach title is rewritten once the composer's async onFiles chain settles.
    await expect(page.locator(`.term-container[data-session-id="${sessionId}"] .conv-composer .agent-ui-composer-actions .agent-ui-composer-attach`))
      .toHaveAttribute('title', 'Attach images (1 attached)');

    const result = await page.evaluate(() => {
      const sent = window.__ccPasteSent;
      window._ctmState.ws.send = window.__ccPasteRestoreSend;
      return {
        defaultPrevented: window.__ccPasteEvent.defaultPrevented,
        ptyFrames: sent.filter((frame) => frame && (frame.type === 'input' || frame.type === 'write' || frame.type === 'stdin')).length,
      };
    });

    expect(result.defaultPrevented).toBe(true);
    expect(result.ptyFrames).toBe(0);
  });

  // The pasted image
  // is a chip in the composer's SHELF, ready once the 201 lands, carrying a thumbnail and a labelled
  // remove button — and removing it revokes the object URL so the shelf is empty again.
  test('a pasted image renders a ready chip with a thumbnail and a labelled remove button', async ({ page }) => {
    const sessionId = 'cc-paste-chip';
    await mountComposerSession(page, sessionId, { width: 1440, height: 900 });

    await page.evaluate((sessionId) => {
      const container = document.querySelector(`.term-container[data-session-id="${sessionId}"]`);
      const input = container.querySelector('.conv-composer .agent-ui-composer-input');
      window.CTMImage = { normalizeForProvider: async (file, opts) => ({ blob: file, filename: opts.filename, mimeType: 'image/png' }) };
      window.CTMUploader = { upload: async () => ({ id: 'chip-img-1', filename: 'pasted.png', path: '/data/images/pasted.png' }) };
      // The chip's local preview is an object URL; record every create/revoke so the test can prove the
      // preview URL the composer minted is the one it revokes on remove.
      window.__ccCreated = [];
      window.__ccRevoked = [];
      const realCreate = URL.createObjectURL.bind(URL);
      const realRevoke = URL.revokeObjectURL.bind(URL);
      URL.createObjectURL = (blob) => { const value = realCreate(blob); window.__ccCreated.push(String(value)); return value; };
      URL.revokeObjectURL = (value) => { window.__ccRevoked.push(String(value)); return realRevoke(value); };
      const file = new File([new Uint8Array([0x89, 0x50, 0x4e, 0x47])], 'shot.png', { type: 'image/png' });
      const dt = new DataTransfer();
      dt.items.add(file);
      const event = new Event('paste', { bubbles: true, cancelable: true });
      Object.defineProperty(event, 'clipboardData', { value: dt });
      input.focus();
      input.dispatchEvent(event);
    }, sessionId);

    const container = page.locator(`.term-container[data-session-id="${sessionId}"]`);
    const shelf = container.locator('.conv-composer .agent-ui-composer-shelf');
    const chip = shelf.locator('.conv-composer-chip');
    const attach = container.locator('.conv-composer .agent-ui-composer-actions .agent-ui-composer-attach');

    await expect(chip).toHaveCount(1);
    await expect(chip).toHaveAttribute('data-status', 'ready');
    await expect(shelf).not.toHaveAttribute('hidden', '');
    await expect(chip.locator('.conv-composer-chip-thumb')).toHaveAttribute('src', /^\/api\/images\/file\//);
    await expect(chip.locator('.conv-composer-chip-status')).toHaveText('Ready');
    await expect(chip.locator('.conv-composer-chip-remove')).toHaveAttribute('aria-label', 'Remove Image #1');
    await expect(attach).toHaveAttribute('title', 'Attach images (1 attached)');

    // The × empties the shelf, deletes the label from the text, and KEEPS the preview object URL: the
    // image is only detached, so an undo can restore it. The URL is freed when the pool drops it.
    const previewUrl = await page.evaluate(() => window.__ccCreated[0]);
    expect(previewUrl).toMatch(/^blob:/);
    await chip.locator('.conv-composer-chip-remove').click();
    await expect(chip).toHaveCount(0);
    await expect(attach).toHaveAttribute('title', 'Attach images');
    const inputValue = await page.evaluate((sid) => document
      .querySelector(`.term-container[data-session-id="${sid}"] .conv-composer .agent-ui-composer-input`).value, sessionId);
    expect(inputValue).not.toContain('[Image #1]');
    const revoked = await page.evaluate(() => window.__ccRevoked);
    expect(revoked).not.toContain(previewUrl);
  });

  // A file drag lights the composer's drop target and cancels dragover (required
  // for the drop to fire); the drop lands a chip through the SAME onFiles path the paste uses. A drag
  // that carries no files is left completely alone.
  test('a dragged image shows the drop target and lands a chip; a text drag is not intercepted', async ({ page }) => {
    const sessionId = 'cc-drop-chip';
    await mountComposerSession(page, sessionId, { width: 1440, height: 900 });

    const result = await page.evaluate((sessionId) => {
      const container = document.querySelector(`.term-container[data-session-id="${sessionId}"]`);
      const root = container.querySelector('.conv-composer.agent-ui-composer');
      window.CTMImage = { normalizeForProvider: async (file, opts) => ({ blob: file, filename: opts.filename, mimeType: 'image/png' }) };
      window.CTMUploader = { upload: async () => ({ id: 'drop-img-1', filename: 'dropped.png', path: '/data/images/dropped.png' }) };

      const file = new File([new Uint8Array([0x89, 0x50, 0x4e, 0x47])], 'drop.png', { type: 'image/png' });
      const dt = new DataTransfer();
      dt.items.add(file);

      const over = new DragEvent('dragover', { bubbles: true, cancelable: true, dataTransfer: dt });
      root.dispatchEvent(over);
      const overPrevented = over.defaultPrevented;
      const litWhileOver = root.classList.contains('is-drop-target');

      const leave = new DragEvent('dragleave', { bubbles: true, cancelable: true, dataTransfer: dt });
      root.dispatchEvent(leave);
      const litAfterLeave = root.classList.contains('is-drop-target');

      const drop = new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: dt });
      root.dispatchEvent(drop);
      const dropPrevented = drop.defaultPrevented;

      // A drag with no files must be invisible to the composer: no cancel, no drop-target class.
      const textDt = new DataTransfer();
      textDt.setData('text/plain', 'hello');
      const textOver = new DragEvent('dragover', { bubbles: true, cancelable: true, dataTransfer: textDt });
      root.dispatchEvent(textOver);
      const textPrevented = textOver.defaultPrevented;
      const litForText = root.classList.contains('is-drop-target');

      return { overPrevented, litWhileOver, litAfterLeave, dropPrevented, textPrevented, litForText };
    }, sessionId);

    expect(result.overPrevented).toBe(true);
    expect(result.litWhileOver).toBe(true);
    expect(result.litAfterLeave).toBe(false);
    expect(result.dropPrevented).toBe(true);
    expect(result.textPrevented).toBe(false);
    expect(result.litForText).toBe(false);

    const container = page.locator(`.term-container[data-session-id="${sessionId}"]`);
    const chip = container.locator('.conv-composer .agent-ui-composer-shelf .conv-composer-chip');
    await expect(chip).toHaveCount(1);
    await expect(chip).toHaveAttribute('data-status', 'ready');
    await expect(container.locator('.conv-composer .agent-ui-composer-actions .agent-ui-composer-attach'))
      .toHaveAttribute('title', 'Attach images (1 attached)');
  });

  // The inline label: a paste inserts one `[Image #N]` token at the caret as ordinary text, the chip
  // follows the token wherever the owner moves it, Backspace deletes the whole token at once, and Send
  // carries the text exactly as typed plus the attachments in token order.
  test('an inline label is inserted at the caret, moves with the text, and sends the text as typed', async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    const sessionId = 'cc-inline';
    await mountComposerSession(page, sessionId, { width: 1440, height: 900 });

    await page.evaluate((sessionId) => {
      const container = document.querySelector(`.term-container[data-session-id="${sessionId}"]`);
      const input = container.querySelector('.conv-composer .agent-ui-composer-input');
      window.__ccSent = [];
      window.submitPrompt = (id, text, options) => {
        window.__ccSent.push({ id, text, options });
        return Promise.resolve({ ok: true, status: 'sent' });
      };
      window.CTMImage = { normalizeForProvider: async (file, opts) => ({ blob: file, filename: opts.filename, mimeType: 'image/png' }) };
      let uploaded = 0;
      window.CTMUploader = {
        upload: async () => {
          uploaded += 1;
          return { id: 'inline-' + uploaded, filename: 'inline-' + uploaded + '.png', path: '/data/images/inline-' + uploaded + '.png' };
        },
      };
      window.__ccPaste = () => {
        const file = new File([new Uint8Array([0x89, 0x50, 0x4e, 0x47])], 'shot.png', { type: 'image/png' });
        const dt = new DataTransfer();
        dt.items.add(file);
        const event = new Event('paste', { bubbles: true, cancelable: true });
        Object.defineProperty(event, 'clipboardData', { value: dt });
        input.dispatchEvent(event);
      };
      input.focus();
      input.value = 'hello world';
      input.setSelectionRange(5, 5);
      input.dispatchEvent(new Event('input', { bubbles: true }));
    }, sessionId);

    const container = page.locator(`.term-container[data-session-id="${sessionId}"]`);
    const input = container.locator('.conv-composer .agent-ui-composer-input');
    const chip = container.locator('.conv-composer .agent-ui-composer-shelf .conv-composer-chip');
    const chipLabels = container.locator('.conv-composer .agent-ui-composer-shelf .conv-composer-chip-label');

    // 1. The label lands exactly at the caret, as text, with one chip captioned by it.
    await page.evaluate(() => window.__ccPaste());
    await expect(chip).toHaveCount(1);
    await expect(input).toHaveValue('hello [Image #1] world');
    await expect(chipLabels).toHaveText(['[Image #1]']);
    await expect(chip).toHaveAttribute('aria-label', 'Image #1, ready');
    await expect(chip.locator('.conv-composer-chip-remove')).toHaveAttribute('aria-label', 'Remove Image #1');

    // 2. A second paste numbers itself #2 — the counter never reuses a number.
    await page.evaluate(() => {
      const el = document.querySelector('.conv-composer .agent-ui-composer-input');
      el.setSelectionRange(el.value.length, el.value.length);
      window.__ccPaste();
    });
    await expect(chip).toHaveCount(2);
    await expect(input).toHaveValue('hello [Image #1] world [Image #2] ');
    await expect(chipLabels).toHaveText(['[Image #1]', '[Image #2]']);

    // 3. The owner reorders the text by hand: the chips follow token order, not insertion order.
    await page.evaluate(() => {
      const el = document.querySelector('.conv-composer .agent-ui-composer-input');
      el.value = 'A [Image #2] B [Image #1]';
      el.setSelectionRange(el.value.length, el.value.length);
      el.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await expect(chipLabels).toHaveText(['[Image #2]', '[Image #1]']);

    // 4. Send carries the text as typed and the attachments in token order — no label is prepended.
    await page.evaluate(() => {
      const el = document.querySelector('.conv-composer .agent-ui-composer-input');
      el.focus();
      el.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
    });
    await expect.poll(() => page.evaluate(() => window.__ccSent.length)).toBe(1);
    const sent = await page.evaluate(() => window.__ccSent[0]);
    expect(sent.text).toBe('A [Image #2] B [Image #1]');
    expect(sent.options.attachments.map((attachment) => attachment.label)).toEqual(['[Image #2]', '[Image #1]']);
    await expect(chip).toHaveCount(0);
    await expect(input).toHaveValue('');

    // 5. Backspace immediately after the closing bracket deletes the whole token in one press.
    await page.evaluate(() => window.__ccPaste());
    await expect(input).toHaveValue('[Image #1] ');
    await expect(chip).toHaveCount(1);
    await page.evaluate(() => {
      const el = document.querySelector('.conv-composer .agent-ui-composer-input');
      el.setSelectionRange(10, 10);
      el.dispatchEvent(new KeyboardEvent('keydown', { key: 'Backspace', bubbles: true, cancelable: true }));
    });
    await expect(input).toHaveValue(' ');
    await expect(chip).toHaveCount(0);
  });
});

// ============================================================================
// The composer ALWAYS mounts, Send writes to the durable outbox FIRST, a prompt the
// session cannot take yet renders as a queued-prompt row above the composer (Cancel / Send now), the
// slow-link bar steps aside on the Conv surface, and an ended session shows exactly one line while
// the text stays in the composer.
// ============================================================================
test.describe('Conv composer always shows and queues', () => {
  test.beforeEach(async ({ page }) => {
    await openCTM(page);
    await page.evaluate(() => navTo('sessions', { skipPersist: true, skipHash: true }));
  });

  /** Type into the real composer and press Enter; `answer` is what the stubbed transport resolves. */
  async function sendThroughComposer(page, sessionId, text, answer) {
    await page.evaluate(({ sessionId, text, answer }) => {
      window.__ccCalls = [];
      window.submitPrompt = (id, body, options) => {
        window.__ccCalls.push({ id, text: body, options });
        return Promise.resolve(answer);
      };
      const container = document.querySelector(`.term-container[data-session-id="${sessionId}"]`);
      const input = container.querySelector('.conv-composer .agent-ui-composer-input');
      input.value = text;
      input.dispatchEvent(new Event('input', { bubbles: true }));
      input.focus();
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
    }, { sessionId, text, answer });
  }

  test('the slow-link bar steps aside in Conv, and the composer mounts for a session with unknown caps', async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    const sessionId = 'cc-always-mount';
    await mountComposerSession(page, sessionId, { width: 1440, height: 900 });
    const result = await page.evaluate((sessionId) => {
      const container = document.querySelector(`.term-container[data-session-id="${sessionId}"]`);
      // A slow-link bar node is planted in the pane; it must not gate the mount.
      const bar = document.createElement('div');
      bar.className = 'ctm-box-composer';
      bar.hidden = true;
      container.appendChild(bar);
      window.CTMConvComposer.mountForSession(sessionId, container, container.querySelector('.conversation-view'));
      return {
        composers: container.querySelectorAll(':scope > .conv-composer').length,
        boxBars: container.querySelectorAll('.ctm-box-composer').length,
        boxVisible: Array.from(container.querySelectorAll('.ctm-box-composer')).some((node) => !node.hidden),
      };
    }, sessionId);
    expect(result.composers).toBe(1);
    expect(result.boxBars).toBe(1);
    expect(result.boxVisible).toBe(false);
  });

  test('a refused Send renders one queued-prompt row above the composer, badge "Queued"', async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    const sessionId = 'cc-row-refused';
    await mountComposerSession(page, sessionId, { width: 1440, height: 900 });
    await sendThroughComposer(page, sessionId, 'queued while the link is down',
      { ok: false, status: 'needs_attention', reason: 'relay_no_link' });

    const container = page.locator(`.term-container[data-session-id="${sessionId}"]`);
    const row = container.locator('.conv-outbox-row');
    await expect(row).toHaveCount(1);
    await expect(row.locator('.conv-outbox-row-badge')).toHaveText('Queued');
    await expect(row.locator('.conv-outbox-row-text')).toHaveText('queued while the link is down');
    await expect(row.locator('.conv-outbox-row-reason')).toHaveText("Will send when the session's machine is reachable.");
    // The durable row owns the prompt, so the composer is empty.
    await expect(container.locator('.conv-composer .agent-ui-composer-input')).toHaveValue('');
    // The row sits above the composer at the bottom of the transcript.
    const order = await page.evaluate((sessionId) => {
      const pane = document.querySelector(`.term-container[data-session-id="${sessionId}"]`);
      const host = pane.querySelector('.conv-outbox-rows');
      const composer = pane.querySelector(':scope > .conv-composer');
      return host && composer ? Array.from(pane.children).indexOf(host) < Array.from(pane.children).indexOf(composer) : null;
    }, sessionId);
    expect(order).toBe(true);
    // The row's own reason line is the ONE place. The composer outcome line is the error line and
    // must not carry a second copy of a queued prompt's reason.
    const outcome = container.locator('.conv-composer .conv-composer-outcome');
    if (await outcome.count()) await expect(outcome).toHaveText('');
  });

  test('the queued row is theme-aware — it is not a dark block in the light theme', async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    const sessionId = 'cc-row-theme';
    await mountComposerSession(page, sessionId, { width: 1440, height: 900 });
    await sendThroughComposer(page, sessionId, 'theme probe',
      { ok: false, status: 'needs_attention', reason: 'relay_no_link' });
    const row = page.locator(`.term-container[data-session-id="${sessionId}"] .conv-outbox-row`);
    await expect(row).toHaveCount(1);

    const luminance = (rgb) => {
      const [r, g, b] = String(rgb).match(/\d+(\.\d+)?/g).slice(0, 3).map(Number);
      return (0.2126 * r + 0.7152 * g + 0.0722 * b) / 255;
    };
    const measure = async () => row.evaluate((el) => {
      const parse = (value) => {
        const nums = String(value).match(/[\d.]+/g);
        if (!nums) return null;
        return { r: Number(nums[0]), g: Number(nums[1]), b: Number(nums[2]), a: nums.length > 3 ? Number(nums[3]) : 1 };
      };
      // The row's own background is a translucent theme tint in dark mode (`rgba(122, 162, 247, .07)`),
      // so its DECLARED colour is light even though it renders dark. Composite it over the first opaque
      // ancestor background to get the colour the owner actually sees.
      const behind = () => {
        for (let node = el.parentElement; node; node = node.parentElement) {
          const c = parse(getComputedStyle(node).backgroundColor);
          if (c && c.a >= 0.9) return c;
        }
        return { r: 255, g: 255, b: 255, a: 1 };
      };
      const style = getComputedStyle(el);
      const badge = el.querySelector('.conv-outbox-row-badge');
      const under = behind();
      const own = parse(style.backgroundColor) || { r: 255, g: 255, b: 255, a: 1 };
      const blend = (c) => (c.a >= 1 ? c : {
        r: Math.round(c.r * c.a + under.r * (1 - c.a)),
        g: Math.round(c.g * c.a + under.g * (1 - c.a)),
        b: Math.round(c.b * c.a + under.b * (1 - c.a)),
      });
      const shown = blend(own);
      return {
        mode: window.CTMTheme ? window.CTMTheme.currentMode() : 'dark',
        bg: style.backgroundColor,
        bgShown: `rgb(${shown.r}, ${shown.g}, ${shown.b})`,
        fg: style.color,
        badgeBg: badge ? getComputedStyle(badge).backgroundColor : '',
      };
    });

    // The app's own theme applier, not a hand-set attribute.
    await page.evaluate(() => window.CTMTheme.apply('light'));
    const light = await measure();
    expect(light.mode).toBe('light');
    // The defect: `var(--bg-secondary, #222)` resolved to rgb(34, 34, 34) — a dark block in the light theme.
    expect(light.bg).not.toBe('rgb(34, 34, 34)');
    expect(luminance(light.bgShown)).toBeGreaterThan(0.5);
    expect(luminance(light.fg)).toBeLessThan(0.5);

    await page.evaluate(() => window.CTMTheme.apply('dark'));
    const dark = await measure();
    expect(dark.mode).toBe('dark');
    expect(dark.bg).not.toBe('rgb(34, 34, 34)');
    expect(luminance(dark.bgShown)).toBeLessThan(0.5);
    expect(luminance(dark.fg)).toBeGreaterThan(0.5);

    // The themes really differ — a token that resolved to one constant would pass both checks above.
    expect(light.bgShown).not.toBe(dark.bgShown);
    // The badge is the transcript's chip (`--conversation-chip-*`), never a transparent/undefined token.
    expect(light.badgeBg).not.toContain('rgba(0, 0, 0, 0)');
    expect(dark.badgeBg).not.toContain('rgba(0, 0, 0, 0)');
  });

  test('Cancel removes the row and puts the text back into the empty composer', async ({ page }) => {
    // A 1440x900 page with a 760x900 pane: at a 760px VIEWPORT the sidebar overlays #terminal-area and
    // intercepts the click, which is a harness artifact, not the layout under test.
    await page.setViewportSize({ width: 1440, height: 900 });
    const sessionId = 'cc-row-cancel';
    await mountComposerSession(page, sessionId, { width: 760, height: 900 });
    await sendThroughComposer(page, sessionId, 'cancel this one',
      { ok: false, status: 'needs_attention', reason: 'machine_unreachable' });
    const container = page.locator(`.term-container[data-session-id="${sessionId}"]`);
    await expect(container.locator('.conv-outbox-row')).toHaveCount(1);
    await container.locator('.conv-outbox-cancel').click();
    await expect(container.locator('.conv-outbox-row')).toHaveCount(0);
    await expect(container.locator('.conv-composer .agent-ui-composer-input')).toHaveValue('cancel this one');
  });

  test('Send now drains immediately with the same client message id', async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    const sessionId = 'cc-row-send-now';
    await mountComposerSession(page, sessionId, { width: 1440, height: 900 });
    await sendThroughComposer(page, sessionId, 'send me now',
      { ok: false, status: 'needs_attention', reason: 'relay_no_link' });
    const container = page.locator(`.term-container[data-session-id="${sessionId}"]`);
    await expect(container.locator('.conv-outbox-row')).toHaveCount(1);
    const firstId = await page.evaluate(() => window.__ccCalls[0].options.clientMessageId);
    // The link is back: the next attempt is accepted.
    await page.evaluate(() => {
      window.submitPrompt = (id, body, options) => {
        window.__ccCalls.push({ id, text: body, options });
        return Promise.resolve({ ok: true, status: 'sent', signal: 'durable_row' });
      };
    });
    await container.locator('.conv-outbox-send-now').click();
    await expect.poll(() => page.evaluate(() => window.__ccCalls.length)).toBe(2);
    const secondId = await page.evaluate(() => window.__ccCalls[1].options.clientMessageId);
    expect(secondId).toBe(firstId);
  });

  test('the durable echo retires the row — no duplicate row survives', async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    const sessionId = 'cc-row-echo';
    await mountComposerSession(page, sessionId, { width: 1440, height: 900 });
    await sendThroughComposer(page, sessionId, 'echo me',
      { ok: false, status: 'needs_attention', reason: 'relay_no_link' });
    const container = page.locator(`.term-container[data-session-id="${sessionId}"]`);
    await expect(container.locator('.conv-outbox-row')).toHaveCount(1);
    const rowId = await page.evaluate(() => window.__ccCalls[0].options.clientMessageId);
    const acked = await page.evaluate((rowId) => window.CTMPromptOutbox.ack(
      'cc-row-echo', rowId, { status: 'sent', signal: 'durable_row' }), rowId);
    expect(acked).toBe(true);
    await expect(container.locator('.conv-outbox-row')).toHaveCount(0);
    const stored = await page.evaluate(() => window.CTMPromptOutbox.list('cc-row-echo')[0].state);
    expect(stored).toBe('acked-pending-echo');
  });

  test('an ended session shows exactly one line and keeps the text in the composer', async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    const sessionId = 'cc-row-ended';
    await mountComposerSession(page, sessionId, { width: 1440, height: 900 });
    await sendThroughComposer(page, sessionId, 'too late for this one',
      { status: 'failed', reason: 'session_not_live' });
    const container = page.locator(`.term-container[data-session-id="${sessionId}"]`);
    const outcome = container.locator('.conv-composer .conv-composer-outcome');
    await expect(outcome).toHaveText('This session has ended — nothing was sent.');
    await expect(container.locator('.conv-composer .agent-ui-composer-input')).toHaveValue('too late for this one');
    await expect(container.locator('.conv-outbox-row')).toHaveCount(0);
  });

  test('a restore_deferred answer keeps the row waiting (the session will be revived)', async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    const sessionId = 'cc-row-deferred';
    await mountComposerSession(page, sessionId, { width: 1440, height: 900 });
    await sendThroughComposer(page, sessionId, 'coming back later',
      { status: 'failed', reason: 'session_not_live', restore_deferred: true });
    const container = page.locator(`.term-container[data-session-id="${sessionId}"]`);
    await expect(container.locator('.conv-outbox-row')).toHaveCount(1);
    await expect(container.locator('.conv-outbox-row-badge')).toHaveText('Queued');
    await expect(container.locator('.conv-composer .agent-ui-composer-input')).toHaveValue('');
  });
});

// ============================================================================
// The delivery proof against a LIVE session.
// The composer, the durable outbox and the server's durable-echo observer all run for real; the
// provider is the repo's own `claude` fixture, extended to append a `type:'user'` record
// to its provider transcript on a submitted prompt line — exactly the record
// lib/remote-submission-durability.js matches to produce the `sent`/`durable_row` frame the client
// row retires on. No provider login and no real CLI are involved.
// ============================================================================
test.describe('Conv composer delivers a queued prompt to a live session', () => {
  // The one-shot proof of the headline behaviour, so it owns a longer per-test budget than the
  // 60 s default: a real PTY launch, a resume, an offline round trip and four screenshots. It is a
  // host-load-sensitive round trip (the render harness boots a real CTM per spec file), so the
  // budget must exceed the sum of the individual polls below on a loaded machine.
  test.setTimeout(300_000);

  /** The exact transcript path the fixture derives on its own (CTM_FAKE_RESUME_TRANSCRIPT_WRITE). */
  function claudeTranscriptPath(providerSessionId, cwd) {
    const { dataDir } = getServerInfo();
    return path.join(claudeProjectDirForCwd(cwd, { homeDir: path.join(dataDir, 'home') }), `${providerSessionId}.jsonl`);
  }

  function writeInitialTranscript(transcriptPath, providerSessionId, cwd) {
    fs.mkdirSync(path.dirname(transcriptPath), { recursive: true });
    // Two records, so the transcript is never a single line: the tail reader drops bytes before the
    // first newline (lib/jsonl-conversation-parser `_parseJsonlTailIntoMessages`).
    fs.writeFileSync(transcriptPath, `${JSON.stringify({
      type: 'user', uuid: crypto.randomUUID(), timestamp: new Date().toISOString(), cwd,
      sessionId: providerSessionId, message: { role: 'user', content: 'fixture seed' },
    })}\n`);
  }

  /**
   * How many times the rendered transcript of `sessionId` shows `text` as a whole leaf turn.
   * -1 = the conversation view is not mounted yet (distinct from 0 = mounted, turn absent), so a
   * `poll` on it will not silently pass on a missing view.
   */
  function turnCountFor(page, sessionId, text) {
    return page.evaluate(({ sid, wanted }) => {
      const container = document.querySelector(`.term-container[data-session-id="${CSS.escape(sid)}"]`);
      const list = container?.querySelector('.conversation-turn-list') || container?.querySelector('.conversation-view');
      if (!list) return -1;
      return Array.from(list.querySelectorAll('*'))
        .filter((el) => el.children.length === 0 && el.textContent.trim() === wanted).length;
    }, { sid: sessionId, wanted: text });
  }

  // Evidence screenshots only when asked for: CTM_CONV_COMPOSER_SHOTS_DIR names the directory. A normal
  // run writes nothing outside the test's own output.
  async function shoot(page, name) {
    const dir = process.env.CTM_CONV_COMPOSER_SHOTS_DIR;
    if (!dir) return;
    fs.mkdirSync(dir, { recursive: true });
    await page.screenshot({ path: path.join(dir, `${name}.png`) });
  }

  /**
   * Sweep-and-throw (brief): the screenshots must carry synthetic data only. Every visible DOM text
   * node is rewritten so the real host name, OS user name and this checkout's path never land in a
   * committed image. Applied right before each capture, so nothing can re-render them afterwards.
   */
  async function sweepIdentities(page) {
    const replacements = [
      [os.hostname(), 'ctm-dev-host'],
      [os.userInfo().username, 'ctm-dev-user'],
      [path.resolve(__dirname, '../../../..'), '/home/example/repo'],
      // The session cwd is a real temp directory (the fixture needs one); its parent is the harness's
      // own scratch root, so it is rewritten too rather than shipped in the image.
      [os.tmpdir(), '/tmp/ctm-demo'],
      [os.homedir(), '/home/example'],
    ].filter(([from]) => from && from.length > 1);
    return page.evaluate((pairs) => {
      const walk = (node) => {
        if (node.nodeType === 3) {
          let text = node.nodeValue;
          for (const [from, to] of pairs) text = text.split(from).join(to);
          if (text !== node.nodeValue) node.nodeValue = text;
          return;
        }
        if (node.nodeType !== 1) return;
        if (node.tagName === 'SCRIPT' || node.tagName === 'STYLE') return;
        for (const child of Array.from(node.childNodes)) walk(child);
      };
      walk(document.body);
      for (const [from, to] of pairs) document.title = document.title.split(from).join(to);
      return document.body.innerText.replace(/\s+/g, ' ').slice(0, 1200);
    }, replacements);
  }

  async function captureSet(page, prefix) {
    const visible = await sweepIdentities(page);
    console.log(`[${prefix} visible text] ${visible}`);
    for (const theme of ['light', 'dark']) {
      await page.evaluate((mode) => window.CTMTheme.apply(mode), theme);
      for (const viewport of [{ width: 1440, height: 900 }, { width: 760, height: 900 }]) {
        await page.setViewportSize(viewport);
        await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
        await shoot(page, `${prefix}-${theme}-${viewport.width}x${viewport.height}`);
      }
    }
    await page.evaluate(() => window.CTMTheme.apply('dark'));
    await page.setViewportSize({ width: 1440, height: 900 });
  }

  test('Send online shows the turn; a Send while offline queues once and auto-delivers on reconnect', async ({ page, context }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    // Every server->client frame, so the delivery proof can quote the exact `submit-prompt-status`
    // frame (and its `signal`) instead of asserting the row retired for an unknown reason.
    const frames = [];
    page.on('websocket', (ws) => ws.on('framereceived', (frame) => {
      try { frames.push(JSON.parse(frame.payload)); } catch { /* expected: non-JSON frames are not the ones under test */ }
    }));
    await openCTM(page);
    // The harness boots a fresh CTM per spec file; its own post-boot work (import workers, managed
    // skills, the read pool) is still running while the page is already usable. A `submit-prompt`
    // sent into that window is admitted but its durable-row observation is starved by load pressure
    // (`[event-delta] pipeline error: DB owner background work deferred by load pressure`), so wait
    // for the socket to be live and its hello received before driving a session.
    await page.waitForFunction(() => window._ctmState?.ws?.readyState === WebSocket.OPEN
      && window._ctmState.ws._ctmHelloReceived === true, { timeout: 0 });
    await page.evaluate(() => navTo('sessions', { skipPersist: true, skipHash: true }));

    const providerSessionId = crypto.randomUUID();
    const cwd = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-composer-cwd-')));
    const transcriptPath = claudeTranscriptPath(providerSessionId, cwd);
    writeInitialTranscript(transcriptPath, providerSessionId, cwd);

    const sessionId = await createSession(page, 'claude', ['--resume', providerSessionId], {
      cols: 120,
      rows: 30,
      cwd,
      env: {
        CTM_FAKE_RESUME_MODE: 'slow',
        CTM_FAKE_RESUME_READY_AFTER_MS: '50',
        // The fixture extension: append the submitted prompt line to the provider transcript
        // at the path a real CLI uses. The fixture derives that path itself from --resume + cwd.
        CTM_FAKE_RESUME_TRANSCRIPT_WRITE: '1',
      },
    });
    // The fixture derives the transcript path itself; assert it agrees with the one CTM will read.
    expect(fs.existsSync(transcriptPath)).toBe(true);

    // Ready = the fixture painted its idle composer. Then switch the real session to Conv.
    await waitForTerminalOutput(page, '? for shortcuts', { sessionId, timeout: 0 });
    await page.evaluate((sid) => {
      const container = document.querySelector(`.term-container[data-session-id="${CSS.escape(sid)}"]`);
      setSessionView(sid, 'conversation', { focus: false, skipTerminalRestore: true });
    }, sessionId);
    const input = page.locator(`.term-container[data-session-id="${sessionId}"] .conv-composer .agent-ui-composer-input`);
    await expect(input).toHaveCount(1, { timeout: 0 });
    // Prove the durable import pipeline is warm before the first live send: the SEED record must be
    // visible in the transcript. Under a loaded host the conversation serve refuses with
    // `canonical_rows_not_ready` until the importer catches up, and a send raced against that is the
    // observation this gate removes.
    await expect.poll(() => turnCountFor(page, sessionId, 'fixture seed'), { timeout: 0 }).toBeGreaterThan(0);

    const send = async (text) => {
      await page.evaluate(({ sessionId, text }) => {
        const container = document.querySelector(`.term-container[data-session-id="${CSS.escape(sessionId)}"]`);
        const el = container.querySelector('.conv-composer .agent-ui-composer-input');
        el.value = text;
        el.dispatchEvent(new Event('input', { bubbles: true }));
        el.focus();
        el.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
      }, { sessionId, text });
    };
    const pane = page.locator(`.term-container[data-session-id="${sessionId}"]`);
    const turnCount = (text) => turnCountFor(page, sessionId, text);

    // ── 1. Online baseline: Send -> the user turn appears, no queued row lingers. ─────────────────
    const onlineText = 'online baseline prompt';
    await send(onlineText);
    await expect.poll(() => turnCount(onlineText), { timeout: 0 }).toBeGreaterThan(0);
    await expect(pane.locator('.conv-outbox-row')).toHaveCount(0);

    // ── 2. Offline: Send -> one "Queued" row. ─────────────────────────────────────────────────────
    const queuedText = 'queued while offline prompt';
    await context.setOffline(true);
    // `setOffline(true)` fails NEW requests but leaves an already-established WebSocket open, and the
    // prompt transport IS the WS (`prompt-submission-client.js` `options.transport(frame)` -> ws.send).
    // Drop the live socket too so the page is genuinely unable to transport; the client's own reconnect
    // loop then keeps failing while the emulated offline lasts.
    await page.evaluate(() => { try { window._ctmState.ws.close(); } catch { /* expected: already closed */ } });
    await expect.poll(() => page.evaluate(() => window._ctmState.ws.readyState), { timeout: 0 })
      .not.toBe(1);
    await send(queuedText);
    await expect(pane.locator('.conv-outbox-row')).toHaveCount(1, { timeout: 0 });
    await expect(pane.locator('.conv-outbox-row-badge')).toHaveText('Queued');
    await expect(pane.locator('.conv-outbox-row-text')).toHaveText(queuedText);
    await captureSet(page, 'queued');
    expect(await turnCount(queuedText)).toBe(0);

    // ── 3. Online: delivered automatically, the turn appears once, the row retires. ──────────────
    await context.setOffline(false);
    await expect.poll(() => turnCount(queuedText), { timeout: 0 }).toBe(1);
    await expect(pane.locator('.conv-outbox-row')).toHaveCount(0, { timeout: 0 });
    // The fixture is the only writer of that record, so exactly one transcript line carries it.
    const transcriptLines = fs.readFileSync(transcriptPath, 'utf8').split('\n').filter(Boolean)
      .filter((line) => line.includes(queuedText));
    expect(transcriptLines).toHaveLength(1);
    // The evidence the brief asks for: the frames that decided the delivery, with their `signal`.
    const statusFrames = frames.filter((f) => f && f.type === 'submit-prompt-status');
    console.log('[frames] submit-prompt-status:', JSON.stringify(statusFrames));
    expect(statusFrames.some((f) => f.status === 'sent' && f.signal === 'durable_row')).toBe(true);
    await captureSet(page, 'delivered');
  });
});
