// @ts-check
'use strict';

// Browser proof for the phone composer's inline image placeholders: a pasted image lands as the
// literal text '[Image #N]' at the caret (never as a block appended at the end), a second paste
// numbers '#2' in place, Backspace removes one whole token, and Send expands every token to
// '[Image #N: "<path>"]' where it sits, with no trailing block.
//
// The shell plumbing (auth, standup, transcript, the private lease) is the shared phone fixture in
// ../helpers/phone-scroll-nav-fixture.js — this spec adds only the two routes the composer itself
// talks to: the phone attachment upload and the remote-message send. Every image is a 4x4 PNG
// generated here from scratch and every path is synthetic; no captured image, session or path is used.
//
// Chromium only: the render config's `browserName: 'chromium'` is the only engine exercised.

const { test, expect } = require('@playwright/test');
const zlib = require('node:zlib');
const { installRenderIsolation } = require('../helpers/terminal-helpers');
const {
  SESSION_CARD, T0, card, json, routePhone, openTranscript,
} = require('../helpers/phone-scroll-nav-fixture');

installRenderIsolation(test);
test.use({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true, deviceScaleFactor: 1 });

// ── a synthetic 4x4 RGBA PNG, generated here ───────────────────────────────────────────────────
function crc32(buffer) {
  const table = [];
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    table[n] = c >>> 0;
  }
  let crc = 0xffffffff;
  for (const byte of buffer) crc = table[(crc ^ byte) & 0xff] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length, 0);
  const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body), 0);
  return Buffer.concat([length, body, crc]);
}

function tinyPng(size = 4) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8;   // 8 bits per channel
  ihdr[9] = 6;   // RGBA
  const raw = Buffer.alloc((size * 4 + 1) * size); // every row keeps its 0 filter byte and clear pixels
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', zlib.deflateSync(raw)),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

const PNG_BYTES = Array.from(tinyPng(4));

// ── the two routes the composer talks to ───────────────────────────────────────────────────────
async function stubComposerRoutes(page) {
  const uploads = [];
  const sends = [];
  await page.route('**/api/mobile/attachments/upload**', async (route) => {
    const url = new URL(route.request().url());
    const filename = url.searchParams.get('filename') || 'phone-attachment.bin';
    uploads.push({
      path: url.pathname,
      kind: url.searchParams.get('kind') || 'file',
      filename,
      bytes: route.request().postDataBuffer()?.length || 0,
      contentType: route.request().headers()['content-type'] || '',
    });
    await json(route, {
      id: 700 + uploads.length,
      filename,
      path: `/tmp/ctm-example-uploads/${filename}`,
    }, 201);
  });
  await page.route('**/api/remote/messages', async (route) => {
    const payload = JSON.parse(route.request().postData() || '{}');
    sends.push(payload);
    await json(route, { ok: true, echo: payload, result: { ok: true, delivered: true } });
  });
  return { uploads: () => uploads.slice(), sends: () => sends.slice() };
}

async function openComposer(page) {
  await routePhone(page, {
    sessions: [card(SESSION_CARD)],
    messages: [
      { role: 'user', text: 'Inline placeholder fixture: please place the image mid-text.', timestamp: new Date(T0).toISOString(), uuid: 'inline-p' },
      { role: 'assistant', text: 'Reply so the transcript renders.', timestamp: new Date(T0 + 1000).toISOString(), uuid: 'inline-a' },
    ],
  });
  const routes = await stubComposerRoutes(page);
  await openTranscript(page, SESSION_CARD);
  await page.locator('#detail-input').click();
  return routes;
}

function composerText(page) {
  return page.evaluate(() => {
    const test = window.__CTM_MOBILE_TEST__;
    if (test && typeof test.getComposerText === 'function') return test.getComposerText();
    return document.querySelector('#detail-input')?.textContent || '';
  });
}

/**
 * Dispatch a real `paste` with one generated PNG. `caret` optionally moves the collapsed caret first:
 * a plain-text offset, or the string 'end' for the end of the text. Omitted, the caret is left exactly
 * where the app last put it — which is how a second paste in a row lands after the token just inserted.
 * The caret moves in the same evaluate call, so the app reads exactly the selection this spec set.
 */
async function pasteImage(page, { name, caret = null }) {
  await page.locator('#detail-input').evaluate((input, data) => {
    input.focus();
    if (data.caret !== null && data.caret !== undefined) {
      const length = String(input.textContent || '').length;
      const offset = data.caret === 'end' ? length : Math.max(0, Math.min(length, data.caret));
      const range = document.createRange();
      const node = input.firstChild;
      if (node && node.nodeType === 3) {
        range.setStart(node, offset);
        range.setEnd(node, offset);
      } else {
        range.selectNodeContents(input);
        range.collapse(false);
      }
      const selection = window.getSelection();
      selection.removeAllRanges();
      selection.addRange(range);
    }
    const clipboard = new DataTransfer();
    clipboard.items.add(new File([new Uint8Array(data.bytes)], data.name, { type: 'image/png' }));
    let event;
    try {
      event = new ClipboardEvent('paste', { bubbles: true, cancelable: true, clipboardData: clipboard });
    } catch {
      event = new Event('paste', { bubbles: true, cancelable: true });
    }
    if (!event.clipboardData || event.clipboardData.items.length !== clipboard.items.length) {
      Object.defineProperty(event, 'clipboardData', { value: clipboard });
    }
    input.dispatchEvent(event);
  }, { name, caret, bytes: PNG_BYTES });
}

async function expectReadyStatus(page, filename) {
  await expect(page.locator('#composer-status')).toContainText(`Attached ${filename}.`);
}

test('a pasted image becomes an inline token at the caret and the second one is numbered next', async ({ page }) => {
  const routes = await openComposer(page);
  await page.keyboard.type('see the shot');
  await expect.poll(() => composerText(page)).toBe('see the shot');

  await pasteImage(page, { name: 'phone-shot.png', caret: 4 });
  await expect.poll(() => composerText(page)).toBe('see [Image #1] the shot');
  await expectReadyStatus(page, 'phone-shot.png');
  await expect(page.locator('#composer-attachments')).toContainText('Image #1');
  expect(routes.uploads().map((entry) => entry.filename)).toEqual(['phone-shot.png']);

  // A second paste with the caret untouched lands where the app left it: right after the token it just
  // inserted, and it takes the NEXT number rather than reusing #1.
  await pasteImage(page, { name: 'phone-shot-two.png' });
  await expect.poll(() => composerText(page)).toBe('see [Image #1] [Image #2] the shot');
  await expectReadyStatus(page, 'phone-shot-two.png');
  await expect(page.locator('#composer-attachments')).toContainText('Image #2');
});

test('Backspace just after a token removes the whole token and its chip', async ({ page }) => {
  await openComposer(page);
  await page.keyboard.type('see the shot');
  await pasteImage(page, { name: 'phone-shot.png', caret: 4 });
  await expect.poll(() => composerText(page)).toBe('see [Image #1] the shot');
  await expectReadyStatus(page, 'phone-shot.png');
  await expect(page.locator('#composer-attachments')).toContainText('Image #1');

  // One press at the closing bracket — not eleven character deletions.
  await page.locator('#detail-input').evaluate((input) => {
    const offset = String(input.textContent || '').indexOf(']') + 1;
    const range = document.createRange();
    range.setStart(input.firstChild, offset);
    range.setEnd(input.firstChild, offset);
    const selection = window.getSelection();
    selection.removeAllRanges();
    selection.addRange(range);
  });
  await page.keyboard.press('Backspace');

  await expect.poll(() => composerText(page)).not.toContain('[Image #1]');
  await expect(page.locator('#composer-attachments')).toBeHidden();
});

test('Send expands every token where it sits, with no trailing block', async ({ page }) => {
  const routes = await openComposer(page);
  await page.keyboard.type('compare the two shots');
  await pasteImage(page, { name: 'phone-shot-a.png', caret: 8 });
  await expectReadyStatus(page, 'phone-shot-a.png');
  await pasteImage(page, { name: 'phone-shot-b.png', caret: 'end' });
  await expectReadyStatus(page, 'phone-shot-b.png');
  await expect.poll(() => composerText(page)).toBe('compare [Image #1] the two shots [Image #2] ');

  await page.locator('#detail-send').click();
  await expect(page.locator('#composer-status')).toHaveText('Sent.');

  await expect.poll(() => routes.sends().length).toBe(1);
  const payload = routes.sends().at(-1);
  expect(payload.message.type).toBe('session.send_message');
  expect(payload.message.body.text).toBe(
    'compare [Image #1: "/tmp/ctm-example-uploads/phone-shot-a.png"] the two shots [Image #2: "/tmp/ctm-example-uploads/phone-shot-b.png"]',
  );

  // The composer is cleared and its numbering starts over for the next draft.
  await expect.poll(() => composerText(page)).toBe('');
  await expect(page.locator('#composer-attachments')).toBeHidden();
});
