'use strict';

// The Windows terminal paste routes: clipboard text reaches the PTY (never \x16) and a clipboard
// image reaches the composer as `[Image #1]`.
//
// These two cases were born in scenarios/slash-picker.spec.js, which is size-frozen; they live in
// their own file so the Ctrl+V family has a home that can grow. The Linux (`RECV:16`) and MacIntel
// siblings stay in slash-picker.spec.js, unchanged apart from pinning the client OS before load.

const fs = require('fs');
const os = require('os');
const path = require('path');
const { test, expect } = require('@playwright/test');
const {
  openCTM,
  createSession,
  getTerminalText,
  installRenderIsolation,
  waitForTerminalOutput,
} = require('../helpers/terminal-helpers');

installRenderIsolation(test);

// The client OS is pinned BEFORE the page loads, and BOTH readings are pinned. Two mechanisms force
// this: CtmClientPlatform.clientOs() memoises its answer per env object
// (public/js/core/client-platform.js:35) and the page calls it at init (public/index.html
// `_applyClientChordLabels`), so a post-load defineProperty is ignored; and clientOs() reads
// `navigator.userAgentData.platform` FIRST, which the harness cannot outvote because its
// http://127.0.0.1 origin is a secure context where Chromium exposes UA-CH.
const WINDOWS_CLIENT = { platform: 'Win32', uaPlatform: 'Windows' };

async function pinClientOsBeforeLoad(page, client) {
  await page.addInitScript((pinned) => {
    try {
      Object.defineProperty(navigator, 'userAgentData', { configurable: true, get: () => ({ platform: pinned.uaPlatform }) });
    } catch (_) { /* expected: a host without the UA-CH getter still resolves through platform */ }
    Object.defineProperty(navigator, 'platform', { configurable: true, value: pinned.platform });
  }, client);
}

async function installSkillAutocompleteStub(page) {
  const requests = [];
  await page.route('**/api/skills/autocomplete**', async (route) => {
    const url = new URL(route.request().url());
    const agent = url.searchParams.get('agent') || '';
    const cwd = url.searchParams.get('cwd') || '';
    const q = url.searchParams.get('q') || '';
    requests.push({ agent, cwd, q });
    const body = agent === 'memda'
      ? [
          { name: 'demo-skill', source: 'user', agents: ['memda'], frequency: 12 },
          { name: 'tl-commit', source: 'codex-user', agents: ['codex', 'memda'], frequency: 9 },
          { name: 'memda-bad;rm-rf', source: 'session', frequency: 1 },
        ]
      : agent === 'claude'
      ? [
          { name: 'claude-review', source: 'claude-user', agents: ['claude'], frequency: 2 },
          { name: 'shared-agent', source: 'agents-user', agents: ['claude', 'codex'], frequency: 1 },
        ]
      : [
          { name: 'ctm-dev', source: agent === 'codex' ? 'codex-user' : 'skill', agents: agent === 'codex' ? ['codex'] : [], frequency: 10 },
          { name: 'ctm-render-test', source: agent === 'codex' ? 'codex-user' : 'skill', agents: agent === 'codex' ? ['codex'] : [], frequency: 5 },
          { name: 'ctm-bad;rm-rf', source: 'session', frequency: 1 },
        ];
    const fuzzyMatch = (name, query) => {
      let qi = 0;
      for (const ch of String(name || '').toLowerCase()) {
        if (qi < query.length && ch === query[qi]) qi++;
      }
      return qi === query.length;
    };
    const filtered = q ? body.filter(item => fuzzyMatch(item.name, q.toLowerCase())) : body;
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify(filtered),
    });
  });
  return requests;
}

function readImageDimensions(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 24) return null;
  if (buffer.slice(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) {
    return { type: 'png', width: buffer.readUInt32BE(16), height: buffer.readUInt32BE(20) };
  }
  // Pasted images over the ~1MB target are re-encoded WebP-first, so a downsampled
  // screenshot may reach the upload route as WebP rather than PNG.
  if (buffer.slice(0, 4).toString('latin1') === 'RIFF' && buffer.slice(8, 12).toString('latin1') === 'WEBP') {
    const fourcc = buffer.slice(12, 16).toString('latin1');
    if (fourcc === 'VP8X') {
      return { type: 'webp', width: 1 + buffer.readUIntLE(24, 3), height: 1 + buffer.readUIntLE(27, 3) };
    }
    if (fourcc === 'VP8 ') {
      return { type: 'webp', width: buffer.readUInt16LE(26) & 0x3fff, height: buffer.readUInt16LE(28) & 0x3fff };
    }
    if (fourcc === 'VP8L') {
      const bits = buffer.readUInt32LE(21);
      return { type: 'webp', width: (bits & 0x3fff) + 1, height: ((bits >> 14) & 0x3fff) + 1 };
    }
    return null;
  }
  if (buffer[0] === 0xff && buffer[1] === 0xd8) {
    let offset = 2;
    while (offset + 8 < buffer.length) {
      while (buffer[offset] === 0xff) offset += 1;
      const marker = buffer[offset++];
      if (marker === 0xda || marker === 0xd9) break;
      const length = buffer.readUInt16BE(offset);
      if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) {
        return { type: 'jpeg', width: buffer.readUInt16BE(offset + 5), height: buffer.readUInt16BE(offset + 3) };
      }
      offset += length;
    }
  }
  return null;
}

async function installTerminalImageUploadStub(page, opts = {}) {
  let uploadCount = 0;
  const uploads = [];
  await page.route('**/api/sessions/**/image-drafts**', async (route) => {
    const request = route.request();
    const pathname = new URL(request.url()).pathname;
    if (request.method() === 'POST' && /\/image-drafts$/.test(pathname)) {
      uploadCount += 1;
      const body = request.postDataBuffer() || Buffer.alloc(0);
      uploads.push({
        contentType: request.headers()['content-type'] || '',
        bytes: body.length,
        dimensions: readImageDimensions(body),
        url: request.url(),
      });
      const delayMs = Math.max(0, Number(opts.draftUploadDelayMs || 0));
      if (delayMs) await new Promise(resolve => setTimeout(resolve, delayMs));
    }
    await route.continue();
  });
  await page.route('**/api/images/upload**', async (route) => {
    uploadCount += 1;
    const body = route.request().postDataBuffer() || Buffer.alloc(0);
    uploads.push({
      contentType: route.request().headers()['content-type'] || '',
      bytes: body.length,
      dimensions: readImageDimensions(body),
      url: route.request().url(),
    });
    const pathIndex = uploadCount >= (opts.samePathFrom || Infinity) ? opts.samePathFrom : uploadCount;
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        id: 100 + uploadCount,
        filename: `terminal-paste-test-${pathIndex}.png`,
        path: `/tmp/terminal-paste-test-${pathIndex}.png`,
      }),
    });
  });
  const getUploadCount = () => uploadCount;
  getUploadCount.uploads = uploads;
  return getUploadCount;
}

async function terminalPickerState(page) {
  return page.evaluate(() => {
    const picker = document.getElementById('slash-picker');
    const active = document.querySelector('#slash-picker-list .slash-picker-item.active');
    return {
      display: picker ? getComputedStyle(picker).display : 'missing',
      items: Array.from(document.querySelectorAll('#slash-picker-list .slash-picker-item'))
        .map(el => el.textContent.trim()),
      active: active ? active.textContent.trim() : '',
      activeElementClass: document.activeElement?.className || '',
    };
  });
}

// The terminal does NOT claim plain Ctrl+V on Windows -- the custom key handler returns false
// with NO preventDefault, so the browser's own `paste` reaches xterm's textarea and the text reaches
// the PTY (bracketed or plain), never the `\x16`.
test('non-Codex terminal Ctrl+V on a Windows browser pastes the text and never sends ^V', async ({ page }) => {
  test.setTimeout(45000);

  await installSkillAutocompleteStub(page);
  await installTerminalImageUploadStub(page);
  await pinClientOsBeforeLoad(page, WINDOWS_CLIENT);
  await openCTM(page);

  const runner = path.join(os.tmpdir(), `ctm-terminal-ctrl-v-term_ctrl_v_win-${process.pid}-${Date.now()}.js`);
  fs.writeFileSync(runner, `#!/usr/bin/env node
'use strict';
function write(data) { process.stdout.write(data); }
write('TERM_CTRL_V_WIN_READY\\r\\n');
if (process.stdin.isTTY) process.stdin.setRawMode(true);
process.stdin.resume();
process.stdin.on('data', (chunk) => {
  write('RECV:' + Buffer.from(chunk).toString('hex') + '\\r\\n');
});
setInterval(() => {}, 60000);
`, 'utf8');
  fs.chmodSync(runner, 0o755);

  try {
    const sid = await createSession(page, runner, [], { cols: 100, rows: 20 });
    await waitForTerminalOutput(page, 'TERM_CTRL_V_WIN_READY', { sessionId: sid });
    await page.evaluate((sessionId) => {
      const s = window._ctmState.sessions.get(sessionId);
      s.meta = { ...(s.meta || {}), agentType: 'shell', type: 'shell' };
      Object.defineProperty(navigator, 'clipboard', {
        configurable: true,
        value: {
          read: async () => [{ types: ['text/plain'], getType: async (type) => new Blob(['hello'], { type }) }],
          readText: async () => 'hello',
        },
      });
    }, sid);

    const helper = page.locator(`[id="term-${sid}"] .xterm-helper-textarea`);
    await helper.focus();
    // The Ctrl+V keydown is released on Windows -- it must not be turned into a CTM paste.
    await page.keyboard.press('Control+V');
    // The browser's native paste then delivers the text to xterm's own handler (the real Windows
    // route). `page.keyboard.press` does not synthesise a native clipboard paste, so dispatch the
    // event the browser would fire -- exactly as the harness's own image-paste cases do.
    await helper.evaluate((target) => {
      const transfer = new DataTransfer();
      transfer.setData('text/plain', 'hello');
      target.dispatchEvent(new ClipboardEvent('paste', { clipboardData: transfer, bubbles: true, cancelable: true }));
    });
    await waitForTerminalOutput(page, 'RECV:68656c6c6f', { sessionId: sid });
    const text = await getTerminalText(page, sid);
    expect(text).toContain('RECV:68656c6c6f');
    expect(text).not.toContain('RECV:16');
  } finally {
    try { fs.unlinkSync(runner); } catch {}
  }
});

// On a Windows browser the Ctrl+V keydown is released, so a clipboard image arrives through
// the native `paste` event and CTM's paste listener (public/index.html:14011) takes it -- the composer
// shows `[Image #1]`, exactly as the macOS shortcut path already does in slash-picker.spec.js.
test('non-Codex terminal Ctrl+V on a Windows browser takes a clipboard image', async ({ page }) => {
  test.setTimeout(45000);

  await installSkillAutocompleteStub(page);
  const uploadCount = await installTerminalImageUploadStub(page);
  await pinClientOsBeforeLoad(page, WINDOWS_CLIENT);
  await openCTM(page);

  // The fixture echoes the token CTM forwards, exactly like the sibling image-paste cases: the
  // `[Image #1]` text is what the PTY reads back, so a fixture that swallows stdin would never
  // show it.
  const runner = path.join(os.tmpdir(), `ctm-terminal-ctrl-v-win-image-paste-${process.pid}-${Date.now()}.js`);
  fs.writeFileSync(runner, `#!/usr/bin/env node
'use strict';
let input = '';
function write(data) { process.stdout.write(data); }
function redraw() { write('\\r\\x1b[2K› ' + input); }
write('TERM_CTRL_V_WIN_IMAGE_PASTE_READY\\r\\n› ');
if (process.stdin.isTTY) process.stdin.setRawMode(true);
process.stdin.resume();
process.stdin.on('data', (chunk) => {
  const data = chunk.toString('utf8');
  for (const ch of data) {
    if (ch === '\\u0003') process.exit(0);
    if (ch === '\\r' || ch === '\\n') {
      write('\\r\\nSUBMITTED:' + input + '\\r\\n› ');
      input = '';
    } else if (ch >= ' ') {
      input += ch;
      redraw();
    }
  }
});
setInterval(() => {}, 60000);
`, 'utf8');
  fs.chmodSync(runner, 0o755);

  try {
    const sid = await createSession(page, runner, [], { cols: 100, rows: 20 });
    await waitForTerminalOutput(page, 'TERM_CTRL_V_WIN_IMAGE_PASTE_READY', { sessionId: sid });
    await page.evaluate((sessionId) => {
      const s = window._ctmState.sessions.get(sessionId);
      s.meta = { ...(s.meta || {}), agentType: 'shell', type: 'shell' };
    }, sid);

    await page.locator(`[id="term-${sid}"] .xterm-screen`).click({ position: { x: 20, y: 40 } });
    await page.keyboard.press('Control+V');
    await page.locator(`[id="term-${sid}"] .xterm-helper-textarea`).evaluate(async (target) => {
      const canvas = document.createElement('canvas');
      canvas.width = 16;
      canvas.height = 16;
      const blob = await new Promise((resolve) => canvas.toBlob(resolve, 'image/png'));
      if (!blob) throw new Error('Browser failed to encode clipboard PNG');
      const transfer = new DataTransfer();
      transfer.items.add(new File([blob], 'clipboard.png', { type: 'image/png' }));
      target.dispatchEvent(new ClipboardEvent('paste', { clipboardData: transfer, bubbles: true, cancelable: true }));
    });
    await waitForTerminalOutput(page, '[Image #1]', { sessionId: sid });

    const text = await getTerminalText(page, sid);
    const picker = await terminalPickerState(page);
    expect(uploadCount()).toBe(1);
    expect(text).toContain('[Image #1]');
    expect(text).not.toContain('data:image');
    expect(text).not.toContain('Attached image');
    expect(picker.display).toBe('none');
  } finally {
    try { fs.unlinkSync(runner); } catch {}
  }
});
