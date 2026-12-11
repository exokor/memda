'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { test, expect } = require('@playwright/test');
const {
  openCTM,
  createSession,
  getBaseURL,
  getTerminalText,
  getTerminalLogicalText,
  installRenderIsolation,
  restartServer,
  waitForTerminalOutput,
} = require('../helpers/terminal-helpers');

installRenderIsolation(test);

// The client OS is pinned BEFORE the page loads, and BOTH readings are pinned: clientOs() memoises per
// env object (public/js/core/client-platform.js:35) and the page calls it at init, and clientOs() reads
// `navigator.userAgentData.platform` FIRST -- which the harness's secure origin would otherwise win.
const MACOS_CLIENT = { platform: 'MacIntel', uaPlatform: 'macOS' };
const LINUX_CLIENT = { platform: 'Linux x86_64', uaPlatform: 'Linux' };

async function pinClientOsBeforeLoad(page, client) {
  await page.addInitScript((pinned) => {
    try {
      Object.defineProperty(navigator, 'userAgentData', { configurable: true, get: () => ({ platform: pinned.uaPlatform }) });
    } catch (_) { /* expected: a host without the UA-CH getter still resolves through platform */ }
    Object.defineProperty(navigator, 'platform', { configurable: true, value: pinned.platform });
  }, client);
}

// --- Causal barrier -----------------------------------------------------------------------------
// This is the event a `page.waitForTimeout` in this file stood in for, read from the page instead of
// guessed from a clock. It carries no inner deadline: it is bounded only by the calling test's own
// hang guard (playwright.config.js:24 `timeout: 60000`, and the per-test `test.setTimeout(N)` where a
// test raises it).

// The client's terminal write pipeline for this session has drained and painted, and the Codex
// composer machinery that can start a write of its own is idle. Every byte that reaches `s.term`
// goes through this session's writer, whose own counters are `chunking`/`scheduled`/`queuedChars`/
// `pendingWriteCount` (public/js/terminal/runtime-15.js:841); the two client-side schedulers that can
// enqueue more is the per-session composer maintenance timer (public/js/terminal/runtime-10.js:272,
// which re-arms itself only while the writer is busy). All of them clear means no later write and no
// later sample can arrive -- the window an absence assertion needs.
async function waitForRenderPipelineQuiescent(page, sessionId) {
  await page.waitForFunction((sid) => {
    const s = window._ctmState?.sessions?.get(sid);
    if (!s || !s.term) return false;
    const render = window._ctmGetTerminalRenderState?.(sid) || {};
    if (render.chunking || render.scheduled || render.queuedChars || render.pendingWriteCount) return false;
    if (s._codexNativeComposerMaintenanceTimer) return false;
    return true;
  }, sessionId);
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

// deferred-restore-input-release.spec.js pattern: with session hosts a hosted PTY outlives an abrupt server kill and is
// adopted live instead of being restored, so a spec that needs a restore in progress runs on a server without hosts.
const NO_SESSION_HOSTS_ENV = { CTM_SESSION_HOST_PROCESS: '0', CTM_SESSION_HOST_POOL: '0' };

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

async function installSessionImageRefsStub(page, opts = {}) {
  const calls = [];
  let release = null;
  const gate = opts.hold === true ? new Promise(resolve => { release = resolve; }) : null;
  calls.release = () => { if (release) release(); };
  await page.route('**/api/sessions/*/image-refs**', async (route) => {
    let body = {};
    try {
      body = route.request().postDataJSON();
    } catch {
      try { body = JSON.parse(route.request().postData() || '{}'); } catch {}
    }
    calls.push(body);
    if (gate) await gate;
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        ok: true,
        links: (body.images || []).map((image, index) => ({
          attachment_id: image.attachmentId || null,
          attachment_revision: image.revision || null,
          label: image.label || `[Image #${index + 1}]`,
        })),
        skipped: [],
      }),
    });
  });
  return calls;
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

async function openPromptEditorWithPrompt(page) {
  // Earlier specs on this shared server persist active_nav=prompts and active_prompt; boot then re-opens that saved
  // prompt ~200ms later (index.html restore setTimeout), replacing the editor content mid-test. Start from clean prefs.
  const reset = await page.request.put(`${getBaseURL()}/api/settings`, {
    data: { ui_active_nav: 'sessions', ui_active_prompt: '' },
  });
  expect(reset.ok()).toBe(true);
  await openCTM(page);
  const promptId = await page.evaluate(async () => {
    navTo('prompts');
    if (!PE.state.currentPromptId) await PE.createNewPrompt();
    return PE.state.currentPromptId;
  });
  await page.waitForFunction((id) => {
    const editor = document.getElementById('pe-editor');
    return PE.state.currentPromptId === id &&
      editor && editor.isContentEditable && editor.offsetParent !== null;
  }, promptId);
}

async function pickerState(page) {
  return page.evaluate(() => {
    const picker = document.getElementById('slash-picker');
    const items = Array.from(document.querySelectorAll('#slash-picker-list .slash-picker-item'))
      .map(el => el.textContent.trim());
    return {
      display: picker ? getComputedStyle(picker).display : 'missing',
      items,
      editorText: document.getElementById('pe-editor')?.textContent || '',
      queueText: document.getElementById('qp-inline-input')?.value || '',
      queueEditText: document.getElementById('qp-edit-input')?.value || '',
      memdaInputText: document.querySelector('.memda-session.active .memda-input')?.value ||
        document.querySelector('.memda-session .memda-input')?.value || '',
      activeElement: document.activeElement?.id || '',
      activeElementClass: document.activeElement?.className || '',
    };
  });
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

async function terminalLayoutState(page, sessionId) {
  return page.evaluate((sid) => {
    const term = document.getElementById(`term-${sid}`);
    const area = document.getElementById('terminal-area');
    const screen = term?.querySelector('.xterm-screen');
    const termRect = term?.getBoundingClientRect();
    const areaRect = area?.getBoundingClientRect();
    const screenRect = screen?.getBoundingClientRect();
    return {
      bodyScrollWidth: document.documentElement.scrollWidth,
      innerWidth: window.innerWidth,
      areaRight: areaRect ? areaRect.right : 0,
      termRight: termRect ? termRect.right : 0,
      screenRight: screenRect ? screenRect.right : 0,
      termWidth: termRect ? termRect.width : 0,
      termHeight: termRect ? termRect.height : 0,
    };
  }, sessionId);
}

async function showQueuePickerAfterPromptBlur(page, triggerText) {
  await page.evaluate((text) => {
    const panel = document.getElementById('queue-panel');
    if (panel && getComputedStyle(panel).display === 'none') toggleQueuePanel();

    const editor = document.getElementById('pe-editor');
    editor.focus();
    editor.dispatchEvent(new FocusEvent('blur'));

    const input = document.getElementById('qp-inline-input');
    input.value = text;
    input.selectionStart = input.selectionEnd = input.value.length;
    input.focus();
    PE.checkSlashTriggerAtCursor(input);
  }, triggerText);
}

async function openSyntheticMemdaComposer(page, sessionId) {
  await page.evaluate((id) => {
    const state = window._ctmState;
    const now = Date.now();
    const container = document.createElement('div');
    container.className = 'memda-session';
    container.id = 'memda-session-' + id;
    document.getElementById('terminal-area').appendChild(container);
    state.sessions.set(id, {
      meta: {
        id,
        label: 'Memda Skill Picker',
        cwd: '/repo/memda-skill-picker',
        type: 'memda',
        agentType: 'memda',
        model_id: 'fake-memda-model',
        model_provider: 'fake',
        createdAt: now,
        lastActivity: now,
        status: 'idle',
      },
      container,
      needsAttach: false,
      _memdaHistoryRequested: true,
      _memdaHistoryLoading: false,
      _memdaHistoryLoaded: true,
      _memdaHistoryLoadedAt: now,
      memdaState: {
        messages: [],
        messageCount: 0,
        historyStatus: 'loaded',
        historyRequestedAt: now,
        historyLoadedAt: now,
      },
    });
    if (Array.isArray(state.tabOrder) && !state.tabOrder.includes(id)) state.tabOrder.push(id);
    window.MemdaSession.renderSession(id);
    window.activateTab(id);
  }, sessionId);
  const input = page.locator(`#memda-session-${sessionId} .memda-input`);
  await expect(input).toBeFocused();
  return input;
}

test.describe('Prompt skill autocomplete', () => {
  test('queue composer coalesces an eight-character skill burst to at most two fetches', async ({ page }) => {
    const autocompleteRequests = await installSkillAutocompleteStub(page);
    await openCTM(page);
    await page.waitForFunction(() =>
      typeof PE !== 'undefined' &&
      typeof PE.checkSlashTriggerAtCursor === 'function'
    );
    await page.evaluate(() => {
      const panel = document.getElementById('queue-panel');
      if (panel && getComputedStyle(panel).display === 'none') toggleQueuePanel();
      const input = document.getElementById('qp-inline-input');
      input.value = '';
      input.focus();
    });

    await page.keyboard.type('/ctm-dev', { delay: 20 });
    await expect.poll(() => autocompleteRequests.length).toBeGreaterThan(0);
    // barrier: wait on the state the assertions below read, not on elapsed time. The slash-picker
    // debounce (public/js/prompts.js:4687) issues one fetch per surviving timer, and every keystroke of
    // the burst clears the previous timer (:4672), so the request carrying the final query is the last
    // one this burst can issue — `page.keyboard.type` has already returned, so no later keystroke can
    // arm another. Reaching it is the ordered event the removed sleep stood in for.
    await expect.poll(() => autocompleteRequests.at(-1)?.q).toBe('ctm-dev');

    expect(autocompleteRequests.length).toBeLessThanOrEqual(2);
    expect(autocompleteRequests.at(-1)?.q).toBe('ctm-dev');
  });

  test('modified Enter reaches queue submission while slash lookup is pending', async ({ page }) => {
    await installSkillAutocompleteStub(page);
    await openCTM(page);
    await page.waitForFunction(() =>
      typeof PE !== 'undefined' &&
      typeof PE.checkSlashTriggerAtCursor === 'function'
    );
    const before = await page.evaluate(() => {
      const panel = document.getElementById('queue-panel');
      if (panel && getComputedStyle(panel).display === 'none') toggleQueuePanel();
      const input = document.getElementById('qp-inline-input');
      input.value = '';
      input.focus();
      return qpItems.length;
    });

    await page.keyboard.type('/ctm', { delay: 10 });
    await page.keyboard.press('Meta+Enter');

    await expect.poll(() => page.evaluate(() => qpItems.length)).toBe(before + 1);
    expect(await page.evaluate(() => qpItems.at(-1)?.text || '')).toBe('/ctm');
  });

  test('modified Enter reaches Memda newline handling while slash lookup is pending', async ({ page }) => {
    await installSkillAutocompleteStub(page);
    await openCTM(page);
    await page.waitForFunction(() =>
      typeof PE !== 'undefined' &&
      typeof PE.onSlashPickerKeydown === 'function'
    );
    const input = await openSyntheticMemdaComposer(page, 'memda-modified-enter');

    await page.keyboard.type('$hi', { delay: 10 });
    await page.keyboard.press('Shift+Enter');

    await expect(input).toHaveValue('$hi\n');
  });

  test('prompt editor adds at most one layout beyond native contenteditable work', async ({ page }) => {
    // Measured: the boot /api/instance/manifest continuation (loadInstanceManifestBadge) once
    // resolved inside the ~11 ms sample window and added an unrelated layout. Wait for it to
    // settle, and take min-of-5 per probe: noise is additive only, so the minimum estimates cost.
    await openPromptEditorWithPrompt(page);
    await page.waitForFunction(() =>
      typeof _instanceManifestLoaded !== 'undefined' && _instanceManifestLoaded === true
    );
    const cdp = await page.context().newCDPSession(page);
    await cdp.send('Performance.enable');
    const layoutCount = async () => {
      const { metrics } = await cdp.send('Performance.getMetrics');
      return metrics.find(metric => metric.name === 'LayoutCount')?.value || 0;
    };
    async function layoutDelta(cdp, page) {
      await page.evaluate(() => new Promise(resolve =>
        requestAnimationFrame(() => requestAnimationFrame(resolve))
      ));
      const before = await layoutCount();
      await page.keyboard.type('x');
      const after = await layoutCount();
      return after - before;
    }
    await page.evaluate(() => {
      const probe = document.createElement('div');
      probe.id = 'wp4-layout-probe';
      probe.contentEditable = 'true';
      probe.style.cssText = 'position:fixed;left:0;top:0;width:400px;min-height:40px;';
      document.body.appendChild(probe);
      probe.focus();
    });
    const native = [];
    for (let i = 0; i < 5; i++) native.push(await layoutDelta(cdp, page));

    await page.evaluate(() => document.getElementById('wp4-layout-probe')?.remove());
    await page.locator('#pe-editor').click();
    const editor = [];
    for (let i = 0; i < 5; i++) editor.push(await layoutDelta(cdp, page));

    const diff = Math.min(...editor) - Math.min(...native);
    expect(diff, JSON.stringify({ native, editor })).toBeLessThanOrEqual(1);
  });

  test('picker geometry keeps a bottom queue picker above its textarea and inside the viewport', async ({ page }) => {
    await installSkillAutocompleteStub(page);
    await openCTM(page);
    await page.waitForFunction(() =>
      typeof PE !== 'undefined' &&
      typeof PE.checkSlashTriggerAtCursor === 'function'
    );
    await page.evaluate(() => {
      const panel = document.getElementById('queue-panel');
      if (panel && getComputedStyle(panel).display === 'none') toggleQueuePanel();
      const input = document.getElementById('qp-inline-input');
      input.style.cssText += ';position:fixed;right:2px;bottom:2px;width:220px;z-index:301;';
      input.value = '/ctm';
      input.selectionStart = input.selectionEnd = input.value.length;
      input.focus();
      PE.checkSlashTriggerAtCursor(input);
    });
    await expect.poll(() => pickerState(page)).toMatchObject({ display: 'block' });

    const bounds = await page.evaluate(() => {
      const picker = document.getElementById('slash-picker').getBoundingClientRect();
      const input = document.getElementById('qp-inline-input').getBoundingClientRect();
      return {
        picker: { left: picker.left, right: picker.right, top: picker.top, bottom: picker.bottom },
        input: { top: input.top, bottom: input.bottom },
        viewport: { width: innerWidth, height: innerHeight },
      };
    });
    expect(bounds.picker.top).toBeGreaterThanOrEqual(0);
    expect(bounds.picker.left).toBeGreaterThanOrEqual(0);
    expect(bounds.picker.right).toBeLessThanOrEqual(bounds.viewport.width);
    expect(bounds.picker.bottom).toBeLessThanOrEqual(bounds.viewport.height);
    expect(bounds.picker.bottom).toBeLessThanOrEqual(bounds.input.top);
  });

  test('picker geometry anchors rich contenteditable results at the caret and clamps the viewport', async ({ page }) => {
    await installSkillAutocompleteStub(page);
    await openCTM(page);
    await page.waitForFunction(() =>
      typeof PE !== 'undefined' &&
      typeof PE.checkSlashTriggerAtCursor === 'function'
    );
    await page.evaluate(() => {
      const editor = document.createElement('div');
      editor.id = 'wp4-caret-editor';
      editor.contentEditable = 'true';
      editor.dataset.skillAgent = 'codex';
      editor.dataset.skillCwd = '/repo/wp4';
      editor.dataset.skillMode = 'prompt';
      editor.dataset.skillPickerOwner = 'prompt';
      editor.style.cssText = 'position:fixed;left:80px;top:180px;width:600px;min-height:80px;z-index:301;';
      editor.innerHTML = '<p><span style="display:inline-block;width:180px"></span><span id="wp4-caret-text">/ctm</span></p>';
      document.body.appendChild(editor);
      editor.focus();
      const text = document.getElementById('wp4-caret-text').firstChild;
      const range = document.createRange();
      range.setStart(text, text.data.length);
      range.collapse(true);
      const selection = window.getSelection();
      selection.removeAllRanges();
      selection.addRange(range);
      const caret = range.getBoundingClientRect();
      window.__wp4CaretBounds = {
        left: caret.left,
        right: caret.right,
        top: caret.top,
        bottom: caret.bottom,
        editorLeft: editor.getBoundingClientRect().left,
      };
      PE.checkSlashTriggerAtCursor(editor);
    });
    await expect.poll(() => pickerState(page)).toMatchObject({ display: 'block' });

    const bounds = await page.evaluate(() => {
      const picker = document.getElementById('slash-picker').getBoundingClientRect();
      return {
        picker: { left: picker.left, right: picker.right, top: picker.top, bottom: picker.bottom },
        caret: window.__wp4CaretBounds,
        viewport: { width: innerWidth, height: innerHeight },
      };
    });
    expect(Math.abs(bounds.picker.left - bounds.caret.left)).toBeLessThanOrEqual(2);
    expect(bounds.picker.left - bounds.caret.editorLeft).toBeGreaterThan(100);
    expect(bounds.picker.top).toBeGreaterThanOrEqual(0);
    expect(bounds.picker.left).toBeGreaterThanOrEqual(0);
    expect(bounds.picker.right).toBeLessThanOrEqual(bounds.viewport.width);
    expect(bounds.picker.bottom).toBeLessThanOrEqual(bounds.viewport.height);
  });

  test('constrained picker keeps the last result scrollable and selectable in a short viewport', async ({ page }) => {
    await page.setViewportSize({ width: 800, height: 280 });
    await page.route('**/api/skills/autocomplete**', async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify(Array.from({ length: 40 }, (_, index) => ({
          name: `item-${String(index).padStart(2, '0')}`,
          source: 'skill',
          frequency: 40 - index,
        }))),
      });
    });
    await openCTM(page);
    await page.waitForFunction(() =>
      typeof PE !== 'undefined' &&
      typeof PE.checkSlashTriggerAtCursor === 'function'
    );
    await page.evaluate(() => {
      const input = document.createElement('textarea');
      input.id = 'wp4-short-picker-input';
      input.dataset.skillAgent = 'codex';
      input.dataset.skillCwd = '/repo/wp4';
      input.dataset.skillMode = 'queue';
      input.dataset.skillPickerOwner = 'queue';
      input.style.cssText = 'position:fixed;left:20px;bottom:4px;width:280px;height:32px;z-index:301;';
      input.value = '/item';
      input.selectionStart = input.selectionEnd = input.value.length;
      input.addEventListener('keydown', event => {
        if (PE.onSlashPickerKeydown(event)) return;
      });
      document.body.appendChild(input);
      input.focus();
      PE.checkSlashTriggerAtCursor(input);
    });
    await expect.poll(() => pickerState(page)).toMatchObject({ display: 'block' });

    for (let index = 1; index < 40; index++) await page.keyboard.press('ArrowDown');

    const scrollState = await page.evaluate(() => {
      const picker = document.getElementById('slash-picker');
      const list = document.getElementById('slash-picker-list');
      const active = list.querySelector('.slash-picker-item.active');
      const pickerRect = picker.getBoundingClientRect();
      const listRect = list.getBoundingClientRect();
      const activeRect = active.getBoundingClientRect();
      return {
        activeIndex: active.dataset.idx,
        overflowY: getComputedStyle(list).overflowY,
        scrollTop: list.scrollTop,
        scrollHeight: list.scrollHeight,
        clientHeight: list.clientHeight,
        listBottom: listRect.bottom,
        pickerBottom: pickerRect.bottom,
        activeTop: activeRect.top,
        activeBottom: activeRect.bottom,
        listTop: listRect.top,
      };
    });
    expect(scrollState.activeIndex).toBe('39');
    expect(scrollState.overflowY).toBe('auto');
    expect(scrollState.scrollHeight).toBeGreaterThan(scrollState.clientHeight);
    expect(scrollState.scrollTop).toBeGreaterThan(0);
    expect(scrollState.listBottom).toBeLessThanOrEqual(scrollState.pickerBottom + 1);
    expect(scrollState.activeTop).toBeGreaterThanOrEqual(scrollState.listTop);
    expect(scrollState.activeBottom).toBeLessThanOrEqual(scrollState.listBottom);

    await page.locator('#slash-picker-list .slash-picker-item').last().click();
    await expect(page.locator('#wp4-short-picker-input')).toHaveValue('/item-39 ');
  });

  test('prompt editor and queue editor preserve $ and / picker ownership across focus handoff', async ({ page }) => {
    await installSkillAutocompleteStub(page);
    await openPromptEditorWithPrompt(page);

    await page.locator('#pe-editor').click();
    await page.keyboard.type('$ctm');
    await expect.poll(() => pickerState(page)).toMatchObject({
      display: 'block',
      activeElement: 'pe-editor',
    });
    expect((await pickerState(page)).items[0]).toContain('$ctm-dev');
    await page.keyboard.press('Enter');
    await expect.poll(() => pickerState(page)).toMatchObject({
      display: 'none',
      editorText: expect.stringContaining('$ctm-dev'),
    });

    await showQueuePickerAfterPromptBlur(page, '$ctm');
    await expect.poll(() => pickerState(page)).toMatchObject({
      display: 'block',
      activeElement: 'qp-inline-input',
    });
    let state = await pickerState(page);
    expect(state.display, JSON.stringify(state)).toBe('block');
    expect(state.activeElement).toBe('qp-inline-input');
    expect(state.items[0]).toContain('$ctm-dev');
    await page.keyboard.press('Enter');
    await expect.poll(() => pickerState(page)).toMatchObject({
      display: 'none',
      queueText: '$ctm-dev ',
    });

    await showQueuePickerAfterPromptBlur(page, '/ctm');
    await expect.poll(() => pickerState(page)).toMatchObject({
      display: 'block',
      activeElement: 'qp-inline-input',
    });
    state = await pickerState(page);
    expect(state.display, JSON.stringify(state)).toBe('block');
    expect(state.activeElement).toBe('qp-inline-input');
    expect(state.items[0]).toContain('/ctm-dev');
    await page.keyboard.press('Enter');
    await expect.poll(() => pickerState(page)).toMatchObject({
      display: 'none',
      queueText: '/ctm-dev ',
    });
  });

  test('skill picker accepts mouse selections in rich prompt and queue edit contexts', async ({ page }) => {
    await installSkillAutocompleteStub(page);
    await openPromptEditorWithPrompt(page);

    await page.evaluate(() => {
      PE.hideSlashPicker();
      const editor = document.getElementById('pe-editor');
      editor.innerHTML = '<p>Existing <strong>$ctm</strong></p>';
      editor.focus();
      const strong = editor.querySelector('strong');
      const range = document.createRange();
      range.setStart(strong, 1);
      range.collapse(true);
      const sel = window.getSelection();
      sel.removeAllRanges();
      sel.addRange(range);
      PE.checkSlashTriggerAtCursor(editor);
    });
    await expect.poll(() => pickerState(page)).toMatchObject({ display: 'block' });
    expect((await pickerState(page)).items[0]).toContain('$ctm-dev');
    await page.locator('#slash-picker-list .slash-picker-item').first().click();
    await expect.poll(() => pickerState(page)).toMatchObject({
      display: 'none',
      editorText: expect.stringContaining('Existing $ctm-dev'),
    });

    await page.evaluate(() => {
      PE.hideSlashPicker();
      const panel = document.getElementById('queue-panel');
      if (panel && getComputedStyle(panel).display === 'none') toggleQueuePanel();
      qpItems = [{ type: 'inline', promptId: null, title: '$ctm', text: '$ctm', images: [] }];
      qpEditingIdx = 0;
      renderQpItems();
      const input = document.getElementById('qp-edit-input');
      input.focus();
      input.selectionStart = input.selectionEnd = input.value.length;
      PE.checkSlashTriggerAtCursor(input);
    });
    await expect.poll(() => pickerState(page)).toMatchObject({
      display: 'block',
      activeElement: 'qp-edit-input',
    });
    await page.locator('#slash-picker-list .slash-picker-item').first().click();
    await expect.poll(() => pickerState(page)).toMatchObject({
      display: 'none',
      queueEditText: '$ctm-dev ',
    });
  });

  test('Memda session composer owns $ and / skill picker selection', async ({ page }) => {
    const autocompleteRequests = await installSkillAutocompleteStub(page);
    await openCTM(page);
    await page.waitForFunction(() =>
      typeof PE !== 'undefined' &&
      typeof PE.checkSlashTriggerAtCursor === 'function' &&
      typeof PE.onSlashPickerKeydown === 'function'
    );

    const sessionId = 'memda-composer-skill-picker';
    const input = await openSyntheticMemdaComposer(page, sessionId);

    await page.keyboard.type('$high', { delay: 20 });

    await expect.poll(() => pickerState(page)).toMatchObject({ display: 'block' });
    expect(autocompleteRequests.some(req =>
      req.agent === 'memda' && req.q === 'high' && req.cwd === '/repo/memda-skill-picker'
    )).toBe(true);
    let state = await pickerState(page);
    expect(state.items[0]).toContain('$demo-skill');

    await page.keyboard.press('Enter');
    await expect.poll(() => pickerState(page)).toMatchObject({
      display: 'none',
      memdaInputText: '$demo-skill ',
    });

    // A leading "/token" in the Memda composer belongs to Memda's own command picker
    // (isCodingCommand skips the skill picker), so exercise the skill picker with a "/" after other text.
    await input.fill('');
    await page.keyboard.type('use /tl', { delay: 20 });
    await expect.poll(() => pickerState(page)).toMatchObject({ display: 'block' });
    expect(autocompleteRequests.some(req =>
      req.agent === 'memda' && req.q === 'tl' && req.cwd === '/repo/memda-skill-picker'
    )).toBe(true);
    await expect.poll(async () => (await pickerState(page)).items[0] || '').toContain('/tl-commit');

    await page.keyboard.press('Enter');
    await expect.poll(() => pickerState(page)).toMatchObject({
      display: 'none',
      memdaInputText: 'use /tl-commit ',
    });
  });

  test('Codex terminal keeps native $ skill input by default', async ({ page }) => {
    test.setTimeout(45000);

    const autocompleteRequests = await installSkillAutocompleteStub(page);
    await openCTM(page);

    const runner = path.join(os.tmpdir(), `ctm-terminal-skill-picker-${process.pid}-${Date.now()}.js`);
    fs.writeFileSync(runner, `#!/usr/bin/env node
'use strict';
let input = '';
let nativePickerShown = false;
function write(data) { process.stdout.write(data); }
function redraw() {
  write('\\r\\x1b[2K› ' + input);
}
function maybeShowNativePicker() {
  if (!nativePickerShown && input === '$ctm') {
    nativePickerShown = true;
    write('\\r\\nNATIVE_CODEX_PICKER_SHOWN\\r\\n› ' + input);
  }
}
write('TERM_SKILL_READY\\r\\n› ');
if (process.stdin.isTTY) process.stdin.setRawMode(true);
process.stdin.resume();
process.stdin.on('data', (chunk) => {
  const data = chunk.toString('utf8');
  if (data.startsWith('\\x1b[200~') && data.endsWith('\\x1b[201~')) {
    input += data.slice(6, -6);
    redraw();
    return;
  }
  if (data.startsWith('\\x1b')) {
    write('\\r\\nESC_FORWARDED:' + Buffer.from(data).toString('hex') + '\\r\\n› ' + input);
    return;
  }
  for (const ch of data) {
    if (ch === '\\u0003') process.exit(0);
    if (ch === '\\r' || ch === '\\n') {
      write('\\r\\nSUBMITTED:' + input + '\\r\\n› ');
      input = '';
    } else if (ch === '\\u007f' || ch === '\\b') {
      input = input.slice(0, -1);
      redraw();
    } else if (ch === '\\t') {
      write('\\r\\nTAB_FORWARDED\\r\\n› ' + input);
    } else if (ch >= ' ') {
      input += ch;
      redraw();
      maybeShowNativePicker();
    }
  }
});
setInterval(() => {}, 60000);
`, 'utf8');
    fs.chmodSync(runner, 0o755);

    try {
      const sid = await createSession(page, runner, [], { cols: 100, rows: 20 });
      // readiness waits are bounded by the test's own timeout (helper rule), not a private 10 s clock a loaded host blows through
      await waitForTerminalOutput(page, 'TERM_SKILL_READY', { sessionId: sid });
      await page.evaluate((sessionId) => {
        const s = window._ctmState.sessions.get(sessionId);
        s.meta = { ...(s.meta || {}), agentType: 'codex', cmd: '/opt/homebrew/bin/codex' };
      }, sid);

      await page.locator(`[id="term-${sid}"] .xterm-screen`).click({ position: { x: 20, y: 40 } });
      await page.keyboard.type('$ctm', { delay: 20 });

      await expect.poll(() => terminalPickerState(page)).toMatchObject({ display: 'none' });
      expect(autocompleteRequests.some(req => req.agent === 'codex')).toBe(false);
      await waitForTerminalOutput(page, 'NATIVE_CODEX_PICKER_SHOWN', { sessionId: sid });

      await page.keyboard.type(' run', { delay: 20 });
      await page.keyboard.press('Enter');
      await waitForTerminalOutput(page, 'SUBMITTED:$ctm run', { sessionId: sid });

      const text = await getTerminalText(page, sid);
      expect(text).toContain('NATIVE_CODEX_PICKER_SHOWN');
      expect(text).toContain('SUBMITTED:$ctm run');
      expect(text).not.toContain('TAB_FORWARDED');
    } finally {
      try { fs.unlinkSync(runner); } catch {}
    }
  });

  test('Codex native $ skill picker keeps keyboard navigation after $ctm', async ({ page }) => {
    test.setTimeout(45000);

    const autocompleteRequests = await installSkillAutocompleteStub(page);
    await openCTM(page);
    const nativePrompt = '$demo-skill $ctm';

    const runner = path.join(os.tmpdir(), `ctm-codex-native-skill-nav-${process.pid}-${Date.now()}.js`);
    fs.writeFileSync(runner, `#!/usr/bin/env node
'use strict';
let input = '';
let selected = 0;
const items = ['ctm-dev', 'ctm-render-test', 'ctm-session'];
function write(data) { process.stdout.write(data); }
function pickerFrame() {
  write('\\x1b[?2026h');
  write('\\x1b[2J\\x1b[H');
  write('Codex native skill picker nav\\r\\n\\r\\n');
  write('› ' + input + '\\r\\n\\r\\n');
  for (let i = 0; i < items.length; i++) {
    write((i === selected ? '>' : ' ') + ' ' + items[i] + '  [Skill] CTM skill ' + i + '\\r\\n');
  }
  write('\\r\\nSELECTED:' + items[selected] + '\\r\\n');
  const pad = ' '.repeat(260);
  for (let i = 0; i < 90; i++) {
    write('\\x1b[' + (12 + (i % 14)) + ';1H\\x1b[2K' + pad);
  }
  write('\\x1b[4;' + (3 + input.length) + 'H');
  write('\\x1b[?2026l');
}
function redrawPrompt() {
  write('\\r\\x1b[2K› ' + input);
}
write('CODEX_NATIVE_SKILL_NAV_READY\\r\\n› ');
if (process.stdin.isTTY) process.stdin.setRawMode(true);
process.stdin.resume();
process.stdin.on('data', (chunk) => {
  const data = chunk.toString('utf8');
  if (data === '\\x1b[B' || data === '\\x1bOB') {
    selected = Math.min(selected + 1, items.length - 1);
    pickerFrame();
    return;
  }
  if (data === '\\x1b[A' || data === '\\x1bOA') {
    selected = Math.max(selected - 1, 0);
    pickerFrame();
    return;
  }
  if (data === '\\r' || data === '\\n') {
    write('\\r\\nSUBMITTED:' + items[selected] + '\\r\\n› ');
    input = '';
    selected = 0;
    return;
  }
  for (const ch of data) {
    if (ch === '\\u0003') process.exit(0);
    if (ch === '\\u007f' || ch === '\\b') {
      input = input.slice(0, -1);
      redrawPrompt();
    } else if (ch >= ' ') {
      input += ch;
      if (input.endsWith('$ctm')) pickerFrame();
      else redrawPrompt();
    }
  }
});
setInterval(() => {}, 60000);
`, 'utf8');
    fs.chmodSync(runner, 0o755);

    try {
      const sid = await createSession(page, runner, [], { cols: 140, rows: 32 });
      await waitForTerminalOutput(page, 'CODEX_NATIVE_SKILL_NAV_READY', { sessionId: sid });
      await page.evaluate((sessionId) => {
        const s = window._ctmState.sessions.get(sessionId);
        s.meta = { ...(s.meta || {}), agentType: 'codex', cmd: '/opt/homebrew/bin/codex' };
        window.__codexNativeSkillNavWrites = [];
        const originalWrite = s.term.write.bind(s.term);
        s.term.write = (data, cb) => {
          const raw = String(data || '');
          if (raw.includes('Codex native skill picker nav') || raw.includes('SELECTED:')) {
            window.__codexNativeSkillNavWrites.push({
              len: raw.length,
              // frame payloads end in mode resets, not CRLF, so capture just the skill name
              selected: (raw.match(/SELECTED:([A-Za-z0-9_-]+)/) || [])[1] || '',
            });
          }
          return originalWrite(data, cb);
        };
      }, sid);

      await page.locator(`[id="term-${sid}"] .xterm-screen`).click({ position: { x: 20, y: 40 } });
      await page.keyboard.type(nativePrompt, { delay: 20 });
      await waitForTerminalOutput(page, 'SELECTED:ctm-dev', { sessionId: sid });
      await expect.poll(() => page.evaluate((sessionId) => {
        const s = window._ctmState.sessions.get(sessionId);
        return window._terminalInputDraftState(s)?.text || '';
      }, sid)).toBe(nativePrompt);
      await page.keyboard.press('ArrowDown');
      await waitForTerminalOutput(page, 'SELECTED:ctm-render-test', { sessionId: sid });
      expect(await page.evaluate((sessionId) => {
        const s = window._ctmState.sessions.get(sessionId);
        return window._terminalInputDraftState(s)?.text || '';
      }, sid)).toBe(nativePrompt);
      await page.keyboard.press('ArrowDown');
      await waitForTerminalOutput(page, 'SELECTED:ctm-session', { sessionId: sid });
      expect(await page.evaluate((sessionId) => {
        const s = window._ctmState.sessions.get(sessionId);
        return window._terminalInputDraftState(s)?.text || '';
      }, sid)).toBe(nativePrompt);
      await page.keyboard.press('ArrowUp');
      await waitForTerminalOutput(page, 'SELECTED:ctm-render-test', { sessionId: sid });
      expect(await page.evaluate((sessionId) => {
        const s = window._ctmState.sessions.get(sessionId);
        return window._terminalInputDraftState(s)?.text || '';
      }, sid)).toBe(nativePrompt);

      const state = await page.evaluate(() => ({
        navWrites: window.__codexNativeSkillNavWrites || [],
        picker: window.getComputedStyle(document.getElementById('slash-picker')).display,
      }));
      expect(autocompleteRequests.some(req => req.agent === 'codex')).toBe(false);
      expect(state.picker).toBe('none');
      expect(state.navWrites.map(w => w.selected)).toEqual([
        'ctm-dev',
        'ctm-render-test',
        'ctm-session',
        'ctm-render-test',
      ]);
    } finally {
      try { fs.unlinkSync(runner); } catch {}
    }
  });

  test('Codex native no-match skill redraw preserves the clear frame before row-only updates', async ({ page }) => {
    test.setTimeout(45000);

    await openCTM(page);

    const runner = path.join(os.tmpdir(), `ctm-codex-skill-no-match-clear-${process.pid}-${Date.now()}.js`);
    fs.writeFileSync(runner, `#!/usr/bin/env node
'use strict';
let transitioned = false;
function write(data) { process.stdout.write(data); }
function row(r, text) { return '\\x1b[' + r + ';1H\\x1b[2K' + text; }
function frame(parts) { return '\\x1b[?2026h' + parts.join('') + '\\x1b[?2026l'; }
function initialFrame() {
  write(frame([
    '\\x1b[2J\\x1b[3J\\x1b[H',
    'Codex native skill picker\\r\\n',
    row(5, '› $ctm'),
    row(7, '> ctm-dev          [Skill] Develop and test CTM'),
    row(8, '  ctm-render-test  [Skill] Run, debug, and extend CTM rendering regressions'),
    row(9, '  hf-cli           [Skill] Example CLI'),
    row(10, 'Press enter to insert or esc to close'),
    row(5, '› $ctm')
  ]));
}
function transitionToNoMatches() {
  const clearPickerRows = frame([
    row(7, ''),
    row(8, ''),
    row(9, ''),
    row(10, ''),
    row(11, ''),
    row(12, '')
  ]);
  const rowOnlyNoMatch = frame([
    row(5, '› $hi'),
    row(7, 'no matches'),
    row(15, 'gpt-5.5 xhigh fast · ~/ws/project/.claude/worktrees/codex-remote'),
    '\\x1b[5;6H'
  ]);
  write(clearPickerRows + rowOnlyNoMatch);
}
write('CODEX_NO_MATCH_CLEAR_READY\\r\\n');
setTimeout(initialFrame, 30);
if (process.stdin.isTTY) process.stdin.setRawMode(true);
process.stdin.resume();
process.stdin.on('data', () => {
  if (transitioned) return;
  transitioned = true;
  transitionToNoMatches();
});
setInterval(() => {}, 60000);
`, 'utf8');
    fs.chmodSync(runner, 0o755);

    try {
      const sid = await createSession(page, runner, [], { cols: 150, rows: 28 });
      await waitForTerminalOutput(page, 'ctm-render-test', { sessionId: sid });
      await page.evaluate((sessionId) => {
        const s = window._ctmState.sessions.get(sessionId);
        s.meta = { ...(s.meta || {}), agentType: 'codex', cmd: '/opt/homebrew/bin/codex' };
      }, sid);

      await page.locator(`[id="term-${sid}"] .xterm-screen`).click({ position: { x: 20, y: 40 } });
      await page.keyboard.type('i');
      await waitForTerminalOutput(page, 'no matches', { sessionId: sid });
      await waitForRenderPipelineQuiescent(page, sid);

      const text = await getTerminalText(page, sid);
      expect(text).toContain('› $hi');
      expect(text).toContain('no matches');
      expect(text).not.toContain('ctm-render-test');
      expect(text).not.toContain('Example CLI');
      expect(text).not.toContain('Press enter to insert or esc to close');
    } finally {
      try { fs.unlinkSync(runner); } catch {}
    }
  });

  test('Codex prompt redraw does not drop the frame that restores missing typed characters', async ({ page }) => {
    test.setTimeout(45000);

    await openCTM(page);

    const runner = path.join(os.tmpdir(), `ctm-codex-prompt-missing-char-${process.pid}-${Date.now()}.js`);
    fs.writeFileSync(runner, `#!/usr/bin/env node
'use strict';
let transitioned = false;
function write(data) { process.stdout.write(data); }
function row(r, text) { return '\\x1b[' + r + ';1H\\x1b[2K' + text; }
function frame(parts) { return '\\x1b[?2026h' + parts.join('') + '\\x1b[?2026l'; }
function initialFrame() {
  write(frame([
    '\\x1b[2J\\x1b[3J\\x1b[H',
    'Codex prompt redraw missing char repro\\r\\n',
    row(12, '› $demo-skill rest rt the service'),
    row(14, 'gpt-5.5 xhigh fast · ~/ws/project/.claude/worktrees/codex-remote'),
    '\\x1b[12;35H'
  ]));
}
function transitionToCorrectPrompt() {
  const restoredPrompt = frame([
    row(12, '› $demo-skill restart the service'),
    '\\x1b[12;36H'
  ]);
  const statusOnlyFrame = frame([
    row(14, 'gpt-5.5 xhigh fast · ~/ws/project/.claude/worktrees/codex-remote'),
    row(16, 'Use /skills to list available skills')
  ]);
  write(restoredPrompt + statusOnlyFrame);
}
write('CODEX_MISSING_CHAR_READY\\r\\n');
setTimeout(initialFrame, 30);
if (process.stdin.isTTY) process.stdin.setRawMode(true);
process.stdin.resume();
process.stdin.on('data', () => {
  if (transitioned) return;
  transitioned = true;
  transitionToCorrectPrompt();
});
setInterval(() => {}, 60000);
`, 'utf8');
    fs.chmodSync(runner, 0o755);

    try {
      const sid = await createSession(page, runner, [], { cols: 150, rows: 28 });
      await waitForTerminalOutput(page, 'rest rt the service', { sessionId: sid });
      await page.evaluate((sessionId) => {
        const s = window._ctmState.sessions.get(sessionId);
        s.meta = { ...(s.meta || {}), agentType: 'codex', cmd: '/opt/homebrew/bin/codex' };
      }, sid);

      await page.locator(`[id="term-${sid}"] .xterm-screen`).click({ position: { x: 20, y: 40 } });
      await page.keyboard.type('a');
      await waitForTerminalOutput(page, 'restart the service', { sessionId: sid });
      // The order assertion below compares the two prompt lines' last occurrences, so it needs every
      // write of the transition (the runner emits the restoring frame and the status-only frame) to
      // have landed -- not a fixed 250 ms of wall clock.
      await waitForRenderPipelineQuiescent(page, sid);

      const text = await getTerminalText(page, sid);
      // The redraw frame must land: the restored line is the prompt the terminal is showing.
      expect(text).toContain('› $demo-skill restart the service');
      // ...and it must be the LIVE prompt line, not the stale one. This is an ORDER assertion, not
      // an absence assertion, because "the pre-transition text appears nowhere in the buffer" is
      // not a contract a terminal can hold: CTM's codex blank-gap compactor deletes blank rows out
      // of the live screen (`_compactCodexInternalBlankGap`, public/js/terminal/runtime-17.js:626;
      // its write at :651 is `\x1b[{row};1H\x1b[{n}M\x1b[{r};{c}H` -> a Delete-Lines scroll) and
      // every retained row below the deleted gap moves UP with it. A codex screen with an internal
      // blank island (exactly what this runner paints: header row 1, prompt row 12) is the
      // compactor's target, so on a run where a `terminal-fit` lands between the two frames the old
      // line survives higher in the buffer while the restored line is written at its own absolute
      // row. Only the relative order is meaningful: if the restoring frame were dropped, the stale
      // line would be the last (or only) occurrence.
      expect(text.lastIndexOf('rest rt the service')).toBeLessThan(text.lastIndexOf('restart the service'));
    } finally {
      try { fs.unlinkSync(runner); } catch {}
    }
  });

  test('terminal input preserves immediate repeated printable data events', async ({ page }) => {
    test.setTimeout(45000);

    await openCTM(page);

    const runner = path.join(os.tmpdir(), `ctm-repeat-input-${process.pid}-${Date.now()}.js`);
    fs.writeFileSync(runner, `#!/usr/bin/env node
'use strict';
let input = '';
function write(data) { process.stdout.write(data); }
function redraw() { write('\\r\\x1b[2K› ' + input); }
write('REPEAT_INPUT_READY\\r\\n› ');
if (process.stdin.isTTY) process.stdin.setRawMode(true);
process.stdin.resume();
process.stdin.on('data', (chunk) => {
  const data = chunk.toString('utf8');
  for (const ch of data) {
    if (ch === '\\u0003') process.exit(0);
    if (ch === '\\r' || ch === '\\n') {
      write('\\r\\nSUBMITTED:' + input + '\\r\\n› ');
      input = '';
    } else if (ch === '\\u007f' || ch === '\\b') {
      input = input.slice(0, -1);
      redraw();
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
      const sid = await createSession(page, runner, [], { cols: 120, rows: 24 });
      await waitForTerminalOutput(page, 'REPEAT_INPUT_READY', { sessionId: sid });

      const sent = await page.evaluate((sessionId) => {
        const s = window._ctmState.sessions.get(sessionId);
        const originalSend = window._ctmState.ws.send.bind(window._ctmState.ws);
        const inputs = [];
        window._ctmState.ws.send = (payload) => {
          const msg = JSON.parse(payload);
          if (msg.type === 'input' && msg.id === sessionId) inputs.push(msg.data);
        };
        try {
          s.term._core.coreService.triggerDataEvent('s', true);
          s.term._core.coreService.triggerDataEvent('s', true);
          return inputs;
        } finally {
          window._ctmState.ws.send = originalSend;
        }
      }, sid);
      expect(sent).toEqual(['s', 's']);
    } finally {
      try { fs.unlinkSync(runner); } catch {}
    }
  });

  test('Codex synchronized TUI frames are delivered atomically even when the first chunk is only control bytes', async ({ page }) => {
    test.setTimeout(45000);

    await openCTM(page);

    const runner = path.join(os.tmpdir(), `ctm-codex-split-sync-frame-${process.pid}-${Date.now()}.js`);
    fs.writeFileSync(runner, `#!/usr/bin/env node
'use strict';
function write(data) { process.stdout.write(data); }
write('SPLIT_SYNC_READY\\r\\nSTALE_TAIL_});\\r\\n');
if (process.stdin.isTTY) process.stdin.setRawMode(true);
process.stdin.resume();
process.stdin.on('data', (chunk) => {
  if (!chunk.toString('utf8').includes('\\u000e')) return;
  write('\\x1b[?2026h\\x1b[?25l\\x1b[2J\\x1b[H');
  setTimeout(() => {
    write('SPLIT_SYNC_FINAL\\r\\n\\r\\n');
    write('› $demo-skill take a look: [Image #1]\\r\\n');
    write('gpt-5.5 xhigh fast · ~/ws/project/.claude/worktrees/memda-coding');
    write('\\x1b[3;39H\\x1b[?25h\\x1b[?2026l');
  }, 80);
});
setInterval(() => {}, 60000);
`, 'utf8');
    fs.chmodSync(runner, 0o755);

    try {
      const sid = await createSession(page, runner, [], { cols: 140, rows: 30 });
      await waitForTerminalOutput(page, 'SPLIT_SYNC_READY', { sessionId: sid });

      // Terminal state-sync (the byte-stream path is removed; the server now sends only 'frame-v2'
      // cell frames, never raw 'output' chunks), so atomicity of a synchronized TUI frame is observed on the
      // screen the user sees: after every write the viewport is either the old screen or the complete new one.
      await page.evaluate((sessionId) => {
        const s = window._ctmState.sessions.get(sessionId);
        s.meta = { ...(s.meta || {}), agentType: 'codex', cmd: '/opt/homebrew/bin/codex' };
        window.__codexSplitSyncScreens = [];
        const snapshot = () => {
          const buf = s.term.buffer.active;
          const rows = [];
          for (let i = 0; i < s.term.rows; i += 1) {
            const line = buf.getLine(buf.viewportY + i);
            rows.push(line ? line.translateToString(true) : '');
          }
          return rows.join('\n');
        };
        const originalWrite = s.term.write.bind(s.term);
        s.term.write = (data, cb) => originalWrite(data, (...args) => {
          window.__codexSplitSyncScreens.push(snapshot());
          if (typeof cb === 'function') cb(...args);
        });
      }, sid);

      await page.evaluate((sessionId) => {
        window.send({ type: 'input', id: sessionId, data: '\u000e' });
      }, sid);
      await waitForTerminalOutput(page, 'SPLIT_SYNC_FINAL', { sessionId: sid });

      const screens = await page.evaluate(() => window.__codexSplitSyncScreens || []);
      expect(screens.length).toBeGreaterThan(0);
      // Never a half-painted frame: the screen has been cleared (READY gone) but the final frame is not there yet,
      // or the final frame is shown together with the stale tail it was meant to replace.
      const halfPainted = screens.filter((screen) => (
        (!screen.includes('SPLIT_SYNC_READY') && !screen.includes('SPLIT_SYNC_FINAL')) ||
        (screen.includes('SPLIT_SYNC_FINAL') && screen.includes('STALE_TAIL_});'))
      ));
      expect(halfPainted).toEqual([]);
      expect(screens.some((screen) => screen.includes('SPLIT_SYNC_FINAL'))).toBe(true);

      const text = await getTerminalText(page, sid);
      expect(text).toContain('SPLIT_SYNC_FINAL');
      expect(text).toContain('› $demo-skill take a look: [Image #1]');
      expect(text).not.toContain('STALE_TAIL_});');
    } finally {
      try { fs.unlinkSync(runner); } catch {}
    }
  });

  test('Codex native skill picker frames pass through without CTM autowrap mutation', async ({ page }) => {
    test.setTimeout(45000);

    const autocompleteRequests = await installSkillAutocompleteStub(page);
    await openCTM(page);

    const runner = path.join(os.tmpdir(), `ctm-codex-native-skill-wrap-${process.pid}-${Date.now()}.js`);
    fs.writeFileSync(runner, `#!/usr/bin/env node
'use strict';
let input = '';
function write(data) { process.stdout.write(data); }
function redraw() {
  const veryLongDescription = 'Diagnose and fix CTM Memda performance issues — input lag, UI freezes, high CPU, slow responses. ' +
    'This intentionally exceeds the browser terminal width so a renderer with DECAWM still enabled wraps into the next skill row. ' +
    'WRAPPED_FROM_CTM_PERF_SHOULD_NOT_RENDER';
  write('\\x1b[?2026h');
  write('\\x1b[2J\\x1b[H');
  write('Codex native skill picker long rows\\r\\n\\r\\n');
  write('› ' + input + '\\r\\n\\r\\n');
  write('  ctm-dev          [Skill] Develop and test CTM\\r\\n');
  write('> ctm-perf         [Skill] ' + veryLongDescription + '\\r\\n');
  write('  ctm-render-test  [Skill] Run, debug, and extend CTM rendering regressions\\r\\n');
  write('  ctm-restart-verify [Skill] Verify restart restore behavior\\r\\n');
  write('\\r\\nPress enter to insert or esc to close');
  write('\\x1b[4;' + (3 + input.length) + 'H');
  write('\\x1b[?2026l');
}
write('CODEX_NATIVE_SKILL_WRAP_READY\\r\\n› ');
if (process.stdin.isTTY) process.stdin.setRawMode(true);
process.stdin.resume();
process.stdin.on('data', (chunk) => {
  for (const ch of chunk.toString('utf8')) {
    if (ch === '\\u0003') process.exit(0);
    if (ch === '\\r' || ch === '\\n') {
      write('\\r\\nNORMAL_WRAP_BEGIN ' + 'x'.repeat(140) + ' NORMAL_WRAP_SENTINEL_SHOULD_RENDER\\r\\n› ');
      input = '';
      continue;
    }
    if (ch >= ' ') input += ch;
  }
  if (input.endsWith('$ctm')) redraw();
});
setInterval(() => {}, 60000);
`, 'utf8');
    fs.chmodSync(runner, 0o755);

    try {
      const sid = await createSession(page, runner, [], { cols: 90, rows: 28 });
      await waitForTerminalOutput(page, 'CODEX_NATIVE_SKILL_WRAP_READY', { sessionId: sid });
      await page.evaluate((sessionId) => {
        const s = window._ctmState.sessions.get(sessionId);
        s.meta = { ...(s.meta || {}), agentType: 'codex', cmd: '/opt/homebrew/bin/codex' };
        window.__codexSkillRawWrites = [];
        const originalWrite = s.term.write.bind(s.term);
        s.term.write = (data, cb) => {
          const raw = String(data || '');
          if (raw.includes('[Skill]') || raw.includes('WRAPPED_FROM_CTM_PERF_SHOULD_NOT_RENDER')) {
            window.__codexSkillRawWrites.push(raw);
          }
          return originalWrite(data, cb);
        };
      }, sid);

      await page.locator(`[id="term-${sid}"] .xterm-screen`).click({ position: { x: 20, y: 40 } });
      await page.keyboard.type('$ctm', { delay: 15 });
      await waitForTerminalOutput(page, 'ctm-render-test', { sessionId: sid });
      // `__codexSkillRawWrites` is append-only and the assertions below read it, so wait for the
      // redraw's own writes (the runner emits it in pieces, ending at `\x1b[?2026l`) to be drained
      // rather than for a fixed 250 ms.
      await waitForRenderPipelineQuiescent(page, sid);

      const rawWrites = await page.evaluate(() => window.__codexSkillRawWrites || []);
      expect(rawWrites.some((raw) => raw.includes('WRAPPED_FROM_CTM_PERF_SHOULD_NOT_RENDER')), JSON.stringify(rawWrites)).toBe(true);
      expect(rawWrites.filter((raw) => raw.includes('\x1b[?7l') || raw.includes('\x1b[?7h')), JSON.stringify(rawWrites)).toEqual([]);
      expect(autocompleteRequests.some(req => req.agent === 'codex')).toBe(false);

      await page.keyboard.press('Enter');
      await waitForTerminalOutput(page, 'NORMAL_WRAP_SENTINEL_SHOULD_RENDER', { sessionId: sid });
    } finally {
      try { fs.unlinkSync(runner); } catch {}
    }
  });

  test('Codex native skill picker redraws while typing the reported two-skill prompt do not flash', async ({ page }) => {
    test.setTimeout(60000);

    const autocompleteRequests = await installSkillAutocompleteStub(page);
    await openCTM(page);
    const reportedPrompt = '$demo-skill $ctm-session compare the latest run against the previous one. The numbers look wrong';

    const runner = path.join(os.tmpdir(), `ctm-codex-native-skill-redraw-${process.pid}-${Date.now()}.js`);
    fs.writeFileSync(runner, `#!/usr/bin/env node
'use strict';
let input = '';
let delayedHiddenFrameScheduled = false;
const COLS = 160;
function write(data) { process.stdout.write(data); }
function rowAt(row, text) {
  write('\\x1b[' + row + ';1H\\x1b[2K' + String(text || '').slice(0, COLS - 1));
}
function prompt() {
  rowAt(20, '› ' + input);
  write('\\x1b[20;' + Math.min(COLS, 3 + input.length) + 'H');
}
function delayedHiddenFrame() {
  if (delayedHiddenFrameScheduled) return;
  delayedHiddenFrameScheduled = true;
  setTimeout(() => {
    write('\\x1b[?2026h');
    write('\\x1b[2J\\x1b[H');
    write('Codex delayed hidden picker continuation\\r\\n');
    rowAt(22, 'gpt-5.5 xhigh fast · ~/ws/project/.claude/worktrees/evaluation');
    const pad = ' '.repeat(360);
    for (let i = 0; i < 260; i++) {
      rowAt(23 + (i % 12), pad);
    }
    setTimeout(() => {
      prompt();
      write('\\x1b[?2026l');
    }, 350);
  }, 1150);
}
function redraw() {
  write('\\x1b[?2026h');
  write('\\x1b[2J\\x1b[H');
  write('Codex native skill picker redraw\\r\\n');
  prompt();
  const afterFirstSkill = input.startsWith('$demo-skill ') ? input.slice('$demo-skill '.length) : '';
  const showPicker = input.includes('$') && (!input.startsWith('$demo-skill ') || afterFirstSkill.includes('$'));
  if (showPicker) {
    rowAt(22, '  demo-skill  [Skill] sustained agency and self-recovery');
    rowAt(23, '  ctm-session  [Skill] CTM session audit and repair');
    rowAt(24, '  ctm-render-test  [Skill] CTM render regression tests');
    rowAt(25, '  Press enter to insert or esc to close');
    const pad = 'x'.repeat(320);
    for (let i = 0; i < 100; i++) {
      rowAt(26 + (i % 10), '  [Skill] ctm-redraw-' + i + ' ' + pad);
    }
    prompt();
  } else if (input.includes('$')) {
    rowAt(22, 'gpt-5.5 xhigh fast · ~/ws/project/.claude/worktrees/evaluation');
    const pad = ' '.repeat(320);
    for (let i = 0; i < 240; i++) {
      rowAt(23 + (i % 12), pad);
    }
    if (input === '$demo-skill ') delayedHiddenFrame();
    prompt();
  }
  write('\\x1b[?2026l');
}
write('CODEX_NATIVE_SKILL_REDRAW_READY\\r\\n› ');
if (process.stdin.isTTY) process.stdin.setRawMode(true);
process.stdin.resume();
process.stdin.on('data', (chunk) => {
  const data = chunk.toString('utf8');
  for (const ch of data) {
    if (ch === '\\u0003') process.exit(0);
    if (ch === '\\r' || ch === '\\n') {
      write('\\r\\nSUBMITTED:' + input + '\\r\\n› ');
      input = '';
    } else if (ch === '\\u007f' || ch === '\\b') {
      input = input.slice(0, -1);
      redraw();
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
      const sid = await createSession(page, runner, [], { cols: 160, rows: 36 });
      await waitForTerminalOutput(page, 'CODEX_NATIVE_SKILL_REDRAW_READY', { sessionId: sid });
      await page.evaluate((sessionId) => {
        const s = window._ctmState.sessions.get(sessionId);
        s.meta = { ...(s.meta || {}), agentType: 'codex', cmd: '/opt/homebrew/bin/codex' };
        window.__codexSkillRecoveryMessages = [];
        window.__codexSkillOverlayMutations = 0;
        window.__codexSkillWriteSizes = [];
        window.__codexSkillPartialSyncWrites = 0;
        window.__codexSkillCompleteSyncWrites = 0;
        window.__codexSkillPartialSyncSamples = [];
        window.__codexSkillSyncBalance = 0;
        window.__codexSkillSyncMinBalance = 0;
        window.__codexSkillSyncMaxBalance = 0;
        window.__codexSkillCursorRepairWrites = 0;
        window.__codexSkillSyncScanTail = '';
        const originalWrite = s.term.write.bind(s.term);
        s.term.write = (data, cb) => {
          const raw = String(data || '');
          if (/^\x1b\[\d+;\d+H$/.test(raw)) window.__codexSkillCursorRepairWrites += 1;
          if (raw.includes('\x1b[?2026h') && !raw.includes('\x1b[?2026l')) {
            window.__codexSkillPartialSyncWrites += 1;
            window.__codexSkillPartialSyncSamples.push({
              length: raw.length,
              source: s.terminalRenderController?.currentWriteSource || s.terminalRenderController?.lastWriteSource || '',
              head: raw.slice(0, 160),
              tail: raw.slice(-160),
            });
          }
          if (raw.includes('\x1b[?2026h') && raw.includes('\x1b[?2026l')) {
            window.__codexSkillCompleteSyncWrites += 1;
          }
          const syncScan = String(window.__codexSkillSyncScanTail || '') + raw;
          const syncStarts = (syncScan.match(/\x1b\[\?2026h/g) || []).length;
          const syncEnds = (syncScan.match(/\x1b\[\?2026l/g) || []).length;
          window.__codexSkillSyncScanTail = syncScan.slice(-7);
          window.__codexSkillSyncBalance += syncStarts - syncEnds;
          window.__codexSkillSyncMinBalance = Math.min(window.__codexSkillSyncMinBalance, window.__codexSkillSyncBalance);
          window.__codexSkillSyncMaxBalance = Math.max(window.__codexSkillSyncMaxBalance, window.__codexSkillSyncBalance);
          if (raw.includes('\x1b[2J') || raw.includes('[Skill]') || raw.includes('Codex native skill picker redraw')) {
            window.__codexSkillWriteSizes.push(raw.length);
          }
          return originalWrite(data, cb);
        };
        const area = document.getElementById('terminal-area');
        if (area) {
          window.__codexSkillOverlayObserver = new MutationObserver((records) => {
            for (const record of records) {
              for (const node of record.addedNodes || []) {
                if (node?.classList?.contains?.('snapshot-loading-overlay') ||
                    node?.querySelector?.('.snapshot-loading-overlay')) {
                  window.__codexSkillOverlayMutations += 1;
                }
              }
            }
          });
          window.__codexSkillOverlayObserver.observe(area, { childList: true, subtree: true });
        }
        window._ctmState.ws.addEventListener('message', (ev) => {
          try {
            const msg = JSON.parse(ev.data);
            if (msg && msg.id === sessionId && (msg.type === 'terminal-dirty' || msg.type === 'snapshot')) {
              window.__codexSkillRecoveryMessages.push({
                type: msg.type,
                reason: msg.reason || '',
                at: Date.now(),
              });
            }
          } catch {}
        });
      }, sid);

      await page.locator(`[id="term-${sid}"] .xterm-screen`).click({ position: { x: 20, y: 40 } });
      await page.keyboard.type('$demo-skill ', { delay: 20 });
      // Causal barrier for the pause the fixed 1900 ms sleep stood in for: the runner's
      // `delayedHiddenFrame` opens a synchronized frame 1150 ms after the trailing space and closes it
      // 350 ms later. `\x1b[?2026h` precedes the frame's first row in the same byte stream, so that row
      // parsing proves the frame opened; synchronized output going back off is the frame's own
      // completion event, so the rest of the prompt is typed strictly after the delayed frame is done.
      await waitForTerminalOutput(page, 'Codex delayed hidden picker continuation', { sessionId: sid });
      await page.waitForFunction((sessionId) => {
        const s = window._ctmState.sessions.get(sessionId);
        return !!(s && s.term && s.term.modes) && s.term.modes.synchronizedOutputMode === false;
      }, sid);
      await page.keyboard.type(reportedPrompt.slice('$demo-skill '.length), { delay: 20 });
      // The assertions below read the whole redraw history (sync-balance counters, the write-size log,
      // the terminal-dirty and overlay counters). `look wrong` is the tail of the typed prompt, so it
      // is written only by the final redraw; waiting for it to parse replaces the fixed 750 ms sleep.
      await waitForTerminalOutput(page, 'look wrong', { sessionId: sid });
      await waitForRenderPipelineQuiescent(page, sid);
      await expect.poll(async () => page.evaluate((sessionId) => {
        const s = window._ctmState.sessions.get(sessionId);
        const render = window._ctmGetTerminalRenderState?.(sessionId) || {};
        return {
          balance: window.__codexSkillSyncBalance || 0,
          chunking: !!render.chunking,
          pendingWriteCount: Number(render.pendingWriteCount || 0),
          queuedChars: Number(render.queuedChars || 0),
          scheduled: !!render.scheduled,
          syncMode: !!(s && s.term && s.term.modes && s.term.modes.synchronizedOutputMode),
        };
      }, sid), {
        intervals: [100, 250, 500],
      }).toMatchObject({
        chunking: false,
        pendingWriteCount: 0,
        queuedChars: 0,
        scheduled: false,
        syncMode: false,
      });

      const recoveryMessages = await page.evaluate(() => window.__codexSkillRecoveryMessages || []);
      expect(recoveryMessages.filter((msg) => msg.type === 'terminal-dirty')).toEqual([]);
      const overlayMutations = await page.evaluate(() => window.__codexSkillOverlayMutations || 0);
      expect(overlayMutations).toBe(0);
      const syncState = await page.evaluate(() => ({
        partialSyncWrites: window.__codexSkillPartialSyncWrites || 0,
        completeSyncWrites: window.__codexSkillCompleteSyncWrites || 0,
        balance: window.__codexSkillSyncBalance || 0,
        minBalance: window.__codexSkillSyncMinBalance || 0,
        maxBalance: window.__codexSkillSyncMaxBalance || 0,
        partialSamples: window.__codexSkillPartialSyncSamples || [],
        syncMode: !!(window._ctmState.sessions.get(window._ctmState.activeTab)?.term?.modes?.synchronizedOutputMode),
      }));
      expect(syncState.syncMode, JSON.stringify(syncState)).toBe(false);
      expect(syncState.minBalance, JSON.stringify(syncState)).toBeGreaterThanOrEqual(0);
      expect(syncState.partialSyncWrites, JSON.stringify(syncState)).toBe(0);
      expect(syncState.completeSyncWrites, JSON.stringify(syncState)).toBeGreaterThan(0);
      const writeSizes = await page.evaluate(() => window.__codexSkillWriteSizes || []);
      // Server state-sync coalesces the runner's many redraws into a few complete frames before they reach
      // the browser, so only require that redraw frames were delivered (each is checked above to be a whole
      // synchronized frame); the byte-stream era's >10 writes / >=4096-byte write no longer exists.
      expect(writeSizes.length, JSON.stringify(writeSizes.slice(0, 8))).toBeGreaterThan(0);
      const cursorRepairWrites = await page.evaluate(() => window.__codexSkillCursorRepairWrites || 0);
      expect(cursorRepairWrites).toBeLessThanOrEqual(3);
      const picker = await terminalPickerState(page);
      expect(picker.display, JSON.stringify(picker)).toBe('none');
      expect(autocompleteRequests.some(req => req.agent === 'codex')).toBe(false);

      const promptState = await page.evaluate(({ sessionId, expected }) => {
        const s = window._ctmState.sessions.get(sessionId);
        const buf = s && s.term && s.term.buffer && s.term.buffer.active;
        const rows = [];
        const promptDrafts = [];
        const seenPromptStarts = new Set();
        const first = Math.max(0, Number(buf?.viewportY || 0));
        const last = Math.min(Number(buf?.length || 0) - 1, first + Number(s?.term?.rows || 0) - 1);
        for (let abs = first; abs <= last; abs += 1) {
          const line = buf.getLine(abs);
          const text = line ? line.translateToString(true) : '';
          rows.push(text);
          const group = typeof window._ctmCodexWrappedPromptGroupAt === 'function'
            ? window._ctmCodexWrappedPromptGroupAt(s, abs, first, last)
            : null;
          if (!group || seenPromptStarts.has(group.startRow)) continue;
          seenPromptStarts.add(group.startRow);
          promptDrafts.push(String(group.composedVisibleDraft || group.visibleDraft || '').replace(/\s+$/g, ''));
        }
        return {
          expected,
          draft: String(s?._terminalInputDraft?.text || ''),
          promptDrafts,
          text: rows.join('\n'),
        };
      }, { sessionId: sid, expected: reportedPrompt });
      expect(promptState.draft, JSON.stringify(promptState)).toBe(reportedPrompt);
      expect(promptState.promptDrafts, JSON.stringify(promptState)).toContain(reportedPrompt);
      expect(promptState.text).toContain('demo-skill');
      expect(promptState.text).toContain('ctm-session');
      expect(promptState.text).toContain('[Skill]');
    } finally {
      try {
        await page.evaluate(() => {
          try { window.__codexSkillOverlayObserver?.disconnect?.(); } catch {}
          delete window.__codexSkillOverlayObserver;
        });
      } catch {}
      try { fs.unlinkSync(runner); } catch {}
    }
  });

  test('Codex native skill typing force-dismisses stale CTM terminal picker overlay', async ({ page }) => {
    test.setTimeout(60000);

    const autocompleteRequests = await installSkillAutocompleteStub(page);
    await openCTM(page);
    const reportedPrompt = '$demo-skill $ctm-session compare the latest run against the previous one. The numbers look wrong';

    const runner = path.join(os.tmpdir(), `ctm-codex-stale-terminal-picker-${process.pid}-${Date.now()}.js`);
    fs.writeFileSync(runner, `#!/usr/bin/env node
'use strict';
let input = '';
let timer = null;
function write(data) { process.stdout.write(data); }
function redraw() {
  write('\\x1b[?2026h');
  write('\\x1b[2J\\x1b[3J\\x1b[H');
  write('Use /skills to list available skills\\r\\n\\r\\n');
  write('gpt-5.5 xhigh fast · ~/ws/project/.claude/worktrees/evaluation\\r\\n\\r\\n');
  write('› ' + input);
  if (input.includes('$')) {
    write('\\x1b[18;1H\\x1b[2KSKILLS');
    write('\\x1b[19;1H\\x1b[2K  $demo-skill    114x  codex');
    write('\\x1b[20;1H\\x1b[2K  $ctm-session     25x  codex');
    write('\\x1b[21;1H\\x1b[2K  $ctm-render-test  10x  codex');
    write('\\x1b[22;1H\\x1b[2KPress enter to insert or esc to close');
    for (let i = 0; i < 160; i++) write('\\x1b[' + (23 + (i % 12)) + ';1H\\x1b[2K' + ' '.repeat(280));
    write('\\x1b[17;' + (3 + input.length) + 'H');
  }
  write('\\x1b[?2026l');
}
write('CODEX_STALE_TERMINAL_PICKER_READY\\r\\n› ');
if (process.stdin.isTTY) process.stdin.setRawMode(true);
process.stdin.resume();
process.stdin.on('data', (chunk) => {
  for (const ch of chunk.toString('utf8')) {
    if (ch === '\\u0003') process.exit(0);
    if (ch === '\\r' || ch === '\\n') {
      input = '';
      write('\\r\\nSUBMITTED\\r\\n› ');
    } else if (ch === '\\u007f' || ch === '\\b') {
      input = input.slice(0, -1);
    } else if (ch >= ' ') {
      input += ch;
    }
  }
  clearTimeout(timer);
  timer = setTimeout(redraw, 120);
});
setInterval(() => {}, 60000);
`, 'utf8');
    fs.chmodSync(runner, 0o755);

    try {
      const sid = await createSession(page, runner, [], { cols: 160, rows: 36 });
      await waitForTerminalOutput(page, 'CODEX_STALE_TERMINAL_PICKER_READY', { sessionId: sid });
      await page.locator(`[id="term-${sid}"] .xterm-screen`).click({ position: { x: 20, y: 40 } });
      await page.evaluate((sessionId) => {
        const s = window._ctmState.sessions.get(sessionId);
        s.meta = { ...(s.meta || {}), agentType: 'codex', cmd: '/opt/homebrew/bin/codex' };
        window.__seedCodexStaleTerminalPicker = () => {
          const picker = document.getElementById('slash-picker');
          const list = document.getElementById('slash-picker-list');
          if (picker && list) {
            if (picker.parentElement !== document.body) document.body.appendChild(picker);
            picker.dataset.owner = 'terminal';
            picker.style.display = 'block';
            picker.style.left = '80px';
            picker.style.top = '120px';
            list.innerHTML =
              '<div class="slash-picker-item active"><span class="skill-name">$tl-commit</span><span class="skill-source">codex</span></div>' +
              '<div class="slash-picker-item"><span class="skill-name">$ctm-session</span><span class="skill-source">codex</span></div>';
          }
        };
        window.__seedCodexStaleTerminalPicker();
        window.__codexStalePickerCursorRepairWrites = 0;
        window.__codexStalePickerCursorRepairLog = [];
        const originalWrite = s.term.write.bind(s.term);
        s.term.write = (data, cb) => {
          const raw = String(data || '');
          if (/^\x1b\[\d+;\d+H$/.test(raw)) {
            window.__codexStalePickerCursorRepairWrites += 1;
            window.__codexStalePickerCursorRepairLog.push({
              raw,
              at: Date.now(),
              draft: String(window._terminalInputDraftState?.(s)?.text || ''),
              repairedAt: Number(s._codexNativeComposerCursorRepairedAt || 0),
              seq: String(s._codexNativeComposerCursorRepairSeq || ''),
            });
          }
          return originalWrite(data, cb);
        };
      }, sid);

      const initialPicker = await terminalPickerState(page);
      expect(initialPicker.display, JSON.stringify(initialPicker)).toBe('block');
      await page.evaluate((sessionId) => focusTerminalIfSafe(sessionId, { force: true }), sid);
      await expect.poll(() => terminalPickerState(page)).toMatchObject({ display: 'none' });
      await page.evaluate(() => window.__seedCodexStaleTerminalPicker());
      await expect.poll(() => terminalPickerState(page)).toMatchObject({ display: 'block' });
      await page.keyboard.type(reportedPrompt, { delay: 12 });
      // The runner redraws 120 ms after the last keystroke (`timer = setTimeout(redraw, 120)`), so its
      // redraw is the later ordered event this test needs; wait for that redraw's own prompt line and
      // for the client to have finished reacting to it, instead of a fixed 850 ms.
      await waitForTerminalOutput(page, '› ' + reportedPrompt, { sessionId: sid });
      await waitForRenderPipelineQuiescent(page, sid);

      const picker = await terminalPickerState(page);
      expect(picker.display, JSON.stringify(picker)).toBe('none');
      expect(autocompleteRequests.some(req => req.agent === 'codex')).toBe(false);
      const cursorRepairWrites = await page.evaluate(() => window.__codexStalePickerCursorRepairWrites || 0);
      const cursorRepairLog = await page.evaluate(() => window.__codexStalePickerCursorRepairLog || []);
      expect(cursorRepairWrites, JSON.stringify(cursorRepairLog)).toBeLessThanOrEqual(1);
      await expect.poll(() => getTerminalText(page, sid))
        .toContain('› ' + reportedPrompt);
      const text = await getTerminalText(page, sid);
      expect(text).toContain('› ' + reportedPrompt);
      expect(text).toContain('$demo-skill');
      expect(text).toContain('$ctm-session');
    } finally {
      try { fs.unlinkSync(runner); } catch {}
    }
  });

  test('Codex native skill input does not show stale CTM ghost echo or compact rows while typing', async ({ page }) => {
    test.setTimeout(60000);

    await openCTM(page);
    const reportedPrompt = '$demo-skill $ctm-session compare the latest run against the previous one. The numbers look wrong';

    const runner = path.join(os.tmpdir(), `ctm-codex-native-skill-no-ghost-${process.pid}-${Date.now()}.js`);
    fs.writeFileSync(runner, `#!/usr/bin/env node
'use strict';
let input = '';
let selected = 0;
let timer = null;
let pendingEscape = '';
const items = [
  ['$demo-skill', '114x', 'codex'],
  ['$ctm-session', '25x', 'codex'],
  ['$ctm-render-test', '10x', 'codex'],
];
function write(data) { process.stdout.write(data); }
function redraw() {
  write('\\x1b[?2026h');
  write('\\x1b[2J\\x1b[3J\\x1b[H');
  write('Use /skills to list available skills\\r\\n\\r\\n');
  write('gpt-5.5 xhigh fast · ~/ws/project/.claude/worktrees/evaluation\\r\\n\\r\\n');
  write('› ' + input);
  if (input.includes('$')) {
    write('\\x1b[18;1H\\x1b[2KSKILLS selected=' + items[selected][0]);
    for (let i = 0; i < items.length; i++) {
      const marker = i === selected ? '> ' : '  ';
      write('\\x1b[' + (19 + i) + ';1H\\x1b[2K' + marker + items[i][0] + '    ' + items[i][1] + '  ' + items[i][2]);
    }
    write('\\x1b[22;1H\\x1b[2KPress enter to insert or esc to close');
    const pad = ' '.repeat(280);
    for (let i = 0; i < 120; i++) write('\\x1b[' + (23 + (i % 12)) + ';1H\\x1b[2K' + pad);
    write('\\x1b[17;' + (3 + input.length) + 'H');
  }
  write('\\x1b[?2026l');
}
write('CODEX_NATIVE_SKILL_NO_GHOST_READY\\r\\n› ');
if (process.stdin.isTTY) process.stdin.setRawMode(true);
process.stdin.resume();
process.stdin.on('data', (chunk) => {
  let data = pendingEscape + chunk.toString('utf8');
  pendingEscape = '';
  while (data.length) {
    if (data[0] === '\\x1b') {
      const arrow = data.match(/^\\x1b(?:\\[[0-9;?]*([ABCD])|O([ABCD]))/);
      if (arrow) {
        const key = arrow[1] || arrow[2] || '';
        if (key === 'B') selected = Math.min(items.length - 1, selected + 1);
        if (key === 'A') selected = Math.max(0, selected - 1);
        data = data.slice(arrow[0].length);
        continue;
      }
      if (data.length < 8) {
        pendingEscape = data;
        break;
      }
    }
    const ch = data[0];
    data = data.slice(1);
    if (ch === '\\u0003') process.exit(0);
    if (ch === '\\r' || ch === '\\n') {
      input = '';
      write('\\r\\nSUBMITTED\\r\\n› ');
    } else if (ch === '\\u007f' || ch === '\\b') {
      input = input.slice(0, -1);
    } else if (ch >= ' ') {
      input += ch;
    }
  }
  clearTimeout(timer);
  timer = setTimeout(redraw, 220);
});
setInterval(() => {}, 60000);
`, 'utf8');
    fs.chmodSync(runner, 0o755);

    try {
      const sid = await createSession(page, runner, [], { cols: 160, rows: 36 });
      await waitForTerminalOutput(page, 'CODEX_NATIVE_SKILL_NO_GHOST_READY', { sessionId: sid });
      await page.evaluate((sessionId) => {
        const s = window._ctmState.sessions.get(sessionId);
        s.meta = { ...(s.meta || {}), agentType: 'codex', cmd: '/opt/homebrew/bin/codex' };
        window.__codexNativeDeleteLineWrites = 0;
        const originalWrite = s.term.write.bind(s.term);
        s.term.write = (data, cb) => {
          const raw = String(data || '');
          if (/\x1b\[[0-9]*M/.test(raw)) window.__codexNativeDeleteLineWrites += 1;
          return originalWrite(data, cb);
        };
      }, sid);

      await page.locator(`[id="term-${sid}"] .xterm-screen`).click({ position: { x: 20, y: 40 } });
      await page.keyboard.type(reportedPrompt, { delay: 12 });
      await waitForTerminalOutput(page, 'SKILLS selected=$demo-skill', { sessionId: sid });
      await page.keyboard.press('ArrowDown');
      await waitForTerminalOutput(page, 'SKILLS selected=$ctm-session', { sessionId: sid });
      await page.keyboard.press('ArrowDown');
      await waitForTerminalOutput(page, 'SKILLS selected=$ctm-render-test', { sessionId: sid });
      await page.keyboard.press('ArrowUp');
      await waitForTerminalOutput(page, 'SKILLS selected=$ctm-session', { sessionId: sid });
      // Waiting for the client's write pipeline to go idle is the event that closes the observation
      // window: no later write can be scheduled after it, so this is strictly stronger than a fixed
      // 1400 ms.
      await waitForRenderPipelineQuiescent(page, sid);

      const deleteLineWrites = await page.evaluate(() => window.__codexNativeDeleteLineWrites || 0);
      expect(deleteLineWrites).toBe(0);
      const text = await getTerminalText(page, sid);
      expect(text).toContain('› ' + reportedPrompt);
      expect(text).toContain('$demo-skill');
      expect(text).toContain('$ctm-session');
      const parsedSkillPromptRows = await page.evaluate(({ sessionId }) => {
        const s = window._ctmState.sessions.get(sessionId);
        const buf = s.term.buffer.active;
        const first = Math.max(0, Number(buf.viewportY || 0));
        const last = Math.min(Number(buf.length || 0) - 1, first + Number(s.term.rows || 0) - 1);
        const rows = [];
        const seen = new Set();
        for (let abs = first; abs <= last; abs++) {
          const group = window._ctmCodexWrappedPromptGroupAt
            ? window._ctmCodexWrappedPromptGroupAt(s, abs, first, last)
            : null;
          if (!group || seen.has(group.startRow)) continue;
          seen.add(group.startRow);
          if (/\\d+x\\s+codex/.test(String(group.visibleDraft || ''))) {
            rows.push({ row: group.startRow - first, draft: group.visibleDraft });
          }
        }
        return rows;
      }, { sessionId: sid });
      expect(parsedSkillPromptRows, JSON.stringify(parsedSkillPromptRows)).toEqual([]);
      const readCursor = () => page.evaluate(({ sessionId, prompt }) => {
        const s = window._ctmState.sessions.get(sessionId);
        const buf = s.term.buffer.active;
        const baseY = Number(buf.baseY || 0);
        const cursorAbs = baseY + Number(buf.cursorY || 0);
        let promptAbs = -1;
        for (let i = Math.max(0, Number(buf.viewportY || 0)); i < Math.min(Number(buf.length || 0), Number(buf.viewportY || 0) + Number(s.term.rows || 0)); i++) {
          const line = buf.getLine(i);
          const text = line ? line.translateToString(true) : '';
          if (text.includes('› ' + prompt)) promptAbs = i;
        }
        return {
          cursorAbs,
          promptAbs,
          cursorX: Number(buf.cursorX || 0),
          repairedAt: Number(s._codexNativeComposerCursorRepairedAt || 0),
          // content-v2 frames are authoritative, so CTM no longer repairs the Codex
          // composer cursor itself ('content-v2-authority'); it stays exactly where the provider's frame put it
          // (the runner parks it at column 3 + prompt length on its picker row).
          settled: promptAbs >= 0 &&
            Number(buf.cursorX || 0) === 2 + prompt.length &&
            Number(s._codexNativeComposerCursorRepairedAt || 0) === 0,
        };
      }, { sessionId: sid, prompt: reportedPrompt });
      await expect.poll(readCursor, {
        message: 'Codex native composer cursor should stay where the provider frame put it, with no client repair',
      }).toMatchObject({ settled: true });
      const cursor = await readCursor();
      expect(cursor.promptAbs, JSON.stringify(cursor)).toBeGreaterThanOrEqual(0);
      // content-v2 frames are authoritative ('content-v2-authority' blocks the synthetic
      // Codex cursor repair), so the cursor is the provider's: column 3 + prompt length on the runner's picker row.
      expect(cursor.cursorX, JSON.stringify(cursor)).toBe(2 + reportedPrompt.length);
      expect(cursor.repairedAt, JSON.stringify(cursor)).toBe(0);
    } finally {
      try {
        await page.evaluate(() => {
        });
      } catch {}
      try { fs.unlinkSync(runner); } catch {}
    }
  });

  test('stale Codex terminal enhancement flag cannot hijack native skill typing', async ({ page }) => {
    test.setTimeout(60000);

    const autocompleteRequests = await installSkillAutocompleteStub(page);
    await page.addInitScript(() => {
      localStorage.setItem('ctm.codexTerminalInputEnhancements', '1');
    });
    await openCTM(page);
    const reportedPrompt = '$demo-skill $ctm-session compare the latest run against the previous one. The numbers look wrong';

    const runner = path.join(os.tmpdir(), `ctm-codex-stale-enhancement-flag-${process.pid}-${Date.now()}.js`);
    fs.writeFileSync(runner, `#!/usr/bin/env node
'use strict';
let input = '';
let timer = null;
function write(data) { process.stdout.write(data); }
function redraw() {
  write('\\x1b[?2026h');
  write('\\x1b[2J\\x1b[3J\\x1b[H');
  write('Use /skills to list available skills\\r\\n\\r\\n');
  write('gpt-5.5 xhigh fast · ~/ws/project/.claude/worktrees/evaluation\\r\\n\\r\\n');
  write('› ' + input);
  if (input.includes('$')) {
    write('\\x1b[18;1H\\x1b[2KSKILLS');
    write('\\x1b[19;1H\\x1b[2K  $demo-skill    114x  codex');
    write('\\x1b[20;1H\\x1b[2K  $ctm-session     25x  codex');
    write('\\x1b[21;1H\\x1b[2K  $ctm-render-test  10x  codex');
    write('\\x1b[22;1H\\x1b[2KPress enter to insert or esc to close');
    for (let i = 0; i < 120; i++) write('\\x1b[' + (23 + (i % 12)) + ';1H\\x1b[2K' + ' '.repeat(260));
    write('\\x1b[17;' + (3 + input.length) + 'H');
  }
  write('\\x1b[?2026l');
}
write('CODEX_STALE_ENHANCEMENT_FLAG_READY\\r\\n› ');
if (process.stdin.isTTY) process.stdin.setRawMode(true);
process.stdin.resume();
process.stdin.on('data', (chunk) => {
  for (const ch of chunk.toString('utf8')) {
    if (ch === '\\u0003') process.exit(0);
    if (ch === '\\r' || ch === '\\n') {
      input = '';
      write('\\r\\nSUBMITTED\\r\\n› ');
    } else if (ch === '\\u007f' || ch === '\\b') {
      input = input.slice(0, -1);
    } else if (ch >= ' ') {
      input += ch;
    }
  }
  clearTimeout(timer);
  timer = setTimeout(redraw, 160);
});
setInterval(() => {}, 60000);
`, 'utf8');
    fs.chmodSync(runner, 0o755);

    try {
      const sid = await createSession(page, runner, [], { cols: 160, rows: 36 });
      await waitForTerminalOutput(page, 'CODEX_STALE_ENHANCEMENT_FLAG_READY', { sessionId: sid });
      await page.evaluate((sessionId) => {
        const s = window._ctmState.sessions.get(sessionId);
        s.meta = { ...(s.meta || {}), agentType: 'codex', cmd: '/opt/homebrew/bin/codex' };
        window.__codexStaleFlagRecoveryMessages = [];
        window.__codexStaleFlagOverlayMutations = 0;
        const area = document.getElementById('terminal-area');
        if (area) {
          window.__codexStaleFlagOverlayObserver = new MutationObserver((records) => {
            for (const record of records) {
              for (const node of record.addedNodes || []) {
                if (node?.classList?.contains?.('snapshot-loading-overlay') ||
                    node?.querySelector?.('.snapshot-loading-overlay')) {
                  window.__codexStaleFlagOverlayMutations += 1;
                }
              }
            }
          });
          window.__codexStaleFlagOverlayObserver.observe(area, { childList: true, subtree: true });
        }
        window._ctmState.ws.addEventListener('message', (ev) => {
          try {
            const msg = JSON.parse(ev.data);
            if (msg && msg.id === sessionId && (msg.type === 'terminal-dirty' || msg.type === 'snapshot')) {
              window.__codexStaleFlagRecoveryMessages.push({ type: msg.type, reason: msg.reason || '', at: Date.now() });
            }
          } catch {}
        });
      }, sid);

      await page.locator(`[id="term-${sid}"] .xterm-screen`).click({ position: { x: 20, y: 40 } });
      await page.keyboard.type(reportedPrompt, { delay: 12 });
      // The runner redraws 160 ms after the last keystroke (`timer = setTimeout(redraw, 160)`); wait for
      // that redraw's own prompt line and for the client to finish reacting to it -- the window the
      // overlay sampler above reads -- instead of a fixed 1000 ms.
      await waitForTerminalOutput(page, '› ' + reportedPrompt, { sessionId: sid });
      await waitForRenderPipelineQuiescent(page, sid);

      const picker = await terminalPickerState(page);
      expect(picker.display, JSON.stringify(picker)).toBe('none');
      await expect.poll(async () => page.evaluate(() => localStorage.getItem('ctm.codexTerminalInputEnhancements'))).toBe(null);
      expect(autocompleteRequests.some(req => req.agent === 'codex')).toBe(false);
      const recoveryMessages = await page.evaluate(() => window.__codexStaleFlagRecoveryMessages || []);
      expect(recoveryMessages.filter((msg) => msg.type === 'terminal-dirty')).toEqual([]);
      const overlayMutations = await page.evaluate(() => window.__codexStaleFlagOverlayMutations || 0);
      expect(overlayMutations).toBe(0);
      const text = await getTerminalText(page, sid);
      expect(text).toContain('$demo-skill');
      expect(text).toContain('$ctm-session');
      const composedPromptState = await page.evaluate(({ sessionId }) => {
        const s = window._ctmState.sessions.get(sessionId);
        const buf = s && s.term && s.term.buffer && s.term.buffer.active;
        const first = Math.max(0, Number(buf?.viewportY || 0));
        const last = Math.min(Number(buf?.length || 0) - 1, first + Number(s?.term?.rows || 0) - 1);
        const promptDrafts = [];
        const seenPromptStarts = new Set();
        for (let abs = first; abs <= last; abs += 1) {
          const group = typeof window._ctmCodexWrappedPromptGroupAt === 'function'
            ? window._ctmCodexWrappedPromptGroupAt(s, abs, first, last)
            : null;
          if (!group || seenPromptStarts.has(group.startRow)) continue;
          seenPromptStarts.add(group.startRow);
          promptDrafts.push(String(group.composedVisibleDraft || group.visibleDraft || '').replace(/\s+$/g, ''));
        }
        return { promptDrafts };
      }, { sessionId: sid });
      expect(composedPromptState.promptDrafts, JSON.stringify(composedPromptState)).toContain(reportedPrompt);
      const cursor = await page.evaluate(({ sessionId, prompt }) => {
        const s = window._ctmState.sessions.get(sessionId);
        const buf = s.term.buffer.active;
        const baseY = Number(buf.baseY || 0);
        const cursorAbs = baseY + Number(buf.cursorY || 0);
        let promptAbs = -1;
        const first = Math.max(0, Number(buf.viewportY || 0));
        const last = Math.min(Number(buf.length || 0) - 1, first + Number(s.term.rows || 0) - 1);
        const seenPromptStarts = new Set();
        for (let i = first; i <= last; i++) {
          const group = typeof window._ctmCodexWrappedPromptGroupAt === 'function'
            ? window._ctmCodexWrappedPromptGroupAt(s, i, first, last)
            : null;
          if (!group || seenPromptStarts.has(group.startRow)) continue;
          seenPromptStarts.add(group.startRow);
          const draft = String(group.composedVisibleDraft || group.visibleDraft || '').replace(/\s+$/g, '');
          if (draft === prompt) promptAbs = group.startRow;
        }
        return {
          cursorAbs,
          promptAbs,
          cursorX: Number(buf.cursorX || 0),
          repairedAt: Number(s._codexNativeComposerCursorRepairedAt || 0),
        };
      }, { sessionId: sid, prompt: reportedPrompt });
      expect(cursor.promptAbs, JSON.stringify(cursor)).toBeGreaterThanOrEqual(0);
      // content-v2 frames are authoritative ('content-v2-authority' blocks the synthetic
      // Codex cursor repair), so the cursor is the provider's: column 3 + prompt length on the runner's picker row.
      expect(cursor.cursorX, JSON.stringify(cursor)).toBe(2 + reportedPrompt.length);
      expect(cursor.repairedAt, JSON.stringify(cursor)).toBe(0);
    } finally {
      try {
        await page.evaluate(() => {
          try { clearInterval(window.__codexStaleFlagSampler); } catch {}
          try { window.__codexStaleFlagOverlayObserver?.disconnect?.(); } catch {}
          delete window.__codexStaleFlagSampler;
          delete window.__codexStaleFlagOverlayObserver;
        });
      } catch {}
      try { fs.unlinkSync(runner); } catch {}
    }
  });

  test('restored Codex tab keeps exact skill prompt stable after CTM restart', async ({ page }) => {
    test.setTimeout(120000);

    await openCTM(page);
    const reportedPrompt = '$demo-skill $ctm-session compare the latest run against the previous one. The numbers look wrong';

    const runnerDir = fs.mkdtempSync(path.join(os.tmpdir(), `ctm-codex-native-restart-${process.pid}-`));
    const runner = path.join(runnerDir, 'codex');
    fs.writeFileSync(runner, `#!/usr/bin/env node
'use strict';
let input = '';
let timer = null;
function write(data) { process.stdout.write(data); }
function redraw() {
  write('\\x1b[?2026h');
  write('\\x1b[2J\\x1b[3J\\x1b[H');
  write('Use /skills to list available skills\\r\\n\\r\\n');
  write('gpt-5.5 xhigh fast · ~/ws/project/.claude/worktrees/evaluation\\r\\n\\r\\n');
  write('› ' + input);
  if (input.includes('$')) {
    write('\\x1b[18;1H\\x1b[2KSKILLS');
    write('\\x1b[19;1H\\x1b[2K  $demo-skill    114x  codex');
    write('\\x1b[20;1H\\x1b[2K  $ctm-session     25x  codex');
    write('\\x1b[21;1H\\x1b[2K  $ctm-render-test  10x  codex');
    write('\\x1b[22;1H\\x1b[2KPress enter to insert or esc to close');
    for (let i = 0; i < 100; i++) write('\\x1b[' + (23 + (i % 12)) + ';1H\\x1b[2K' + ' '.repeat(240));
    write('\\x1b[17;' + (3 + input.length) + 'H');
  }
  write('\\x1b[?2026l');
}
write('CODEX_NATIVE_RESTART_READY\\r\\n› ');
if (process.stdin.isTTY) process.stdin.setRawMode(true);
process.stdin.resume();
process.stdin.on('data', (chunk) => {
  for (const ch of chunk.toString('utf8')) {
    if (ch === '\\u0003') process.exit(0);
    if (ch === '\\r' || ch === '\\n') {
      input = '';
      write('\\r\\nSUBMITTED\\r\\n› ');
    } else if (ch === '\\u007f' || ch === '\\b') {
      input = input.slice(0, -1);
    } else if (ch >= ' ') {
      input += ch;
    }
  }
  clearTimeout(timer);
  timer = setTimeout(redraw, 180);
});
setInterval(() => {}, 60000);
`, 'utf8');
    fs.chmodSync(runner, 0o755);

    try {
      const sid = await createSession(page, runner, [], { cols: 160, rows: 36 });
      await waitForTerminalOutput(page, 'CODEX_NATIVE_RESTART_READY', { sessionId: sid });

      await restartServer({ abrupt: true });
      await page.goto(`${getBaseURL()}/index.html#session=${sid}`, { waitUntil: 'domcontentloaded' });
      await page.waitForFunction(() => {
        return window._ctmState && window._ctmState.ws && window._ctmState.ws.readyState === 1;
      });
      await page.waitForFunction((sessionId) => {
        const s = window._ctmState && window._ctmState.sessions && window._ctmState.sessions.get(sessionId);
        return !!(s && s.term && document.querySelector(`[id="term-${sessionId}"] .xterm-screen`));
      }, sid);
      await waitForTerminalOutput(page, 'CODEX_NATIVE_RESTART_READY', { sessionId: sid });

      await page.evaluate((sessionId) => {
        const s = window._ctmState.sessions.get(sessionId);
        s.meta = { ...(s.meta || {}), agentType: 'codex', cmd: '/opt/homebrew/bin/codex' };
        window.__codexRestartDeleteLineWrites = 0;
        const originalWrite = s.term.write.bind(s.term);
        s.term.write = (data, cb) => {
          const raw = String(data || '');
          if (/\x1b\[[0-9]*M/.test(raw)) window.__codexRestartDeleteLineWrites += 1;
          return originalWrite(data, cb);
        };
      }, sid);

      await page.locator(`[id="term-${sid}"] .xterm-screen`).click({ position: { x: 20, y: 40 } });
      await page.keyboard.type(reportedPrompt, { delay: 12 });
      // The runner redraws 180 ms after the last keystroke (`timer = setTimeout(redraw, 180)`); wait for
      // that redraw's own prompt line and for the client to finish reacting to it -- the window this
      // observation reads -- instead of a fixed 900 ms.
      await waitForTerminalOutput(page, '› ' + reportedPrompt, { sessionId: sid });
      await waitForRenderPipelineQuiescent(page, sid);

      const deleteLineWrites = await page.evaluate(() => window.__codexRestartDeleteLineWrites || 0);
      expect(deleteLineWrites).toBe(0);
      const text = await getTerminalText(page, sid);
      expect(text).toContain('› ' + reportedPrompt);
    } finally {
      try {
        await page.evaluate(() => {
        });
      } catch {}
      try { fs.rmSync(runnerDir, { recursive: true, force: true }); } catch {}
    }
  });

  test('non-Codex terminal skill triggers pass through to the agent', async ({ page }) => {
    test.setTimeout(45000);

    const autocompleteRequests = await installSkillAutocompleteStub(page);
    await openCTM(page);

    const runner = path.join(os.tmpdir(), `ctm-memda-terminal-skill-picker-${process.pid}-${Date.now()}.js`);
    fs.writeFileSync(runner, `#!/usr/bin/env node
'use strict';
let input = '';
function write(data) { process.stdout.write(data); }
function redraw() {
  write('\\r\\x1b[2KWE> ' + input);
}
write('MEMDA_TERM_SKILL_READY\\r\\nWE> ');
if (process.stdin.isTTY) process.stdin.setRawMode(true);
process.stdin.resume();
process.stdin.on('data', (chunk) => {
  const data = chunk.toString('utf8');
  for (const ch of data) {
    if (ch === '\\u0003') process.exit(0);
    if (ch === '\\r' || ch === '\\n') {
      write('\\r\\nSUBMITTED:' + input + '\\r\\nWE> ');
      input = '';
    } else if (ch === '\\u007f' || ch === '\\b') {
      input = input.slice(0, -1);
      redraw();
    } else if (ch === '\\t') {
      write('\\r\\nTAB_FORWARDED\\r\\nWE> ' + input);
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
      await waitForTerminalOutput(page, 'MEMDA_TERM_SKILL_READY', { sessionId: sid });
      await page.evaluate((sessionId) => {
        const s = window._ctmState.sessions.get(sessionId);
        // This is a real PTY/xterm session (the `createSession` above), so it must NOT carry
        // `meta.type: 'memda'`. That label declares a native Memda *chat* surface, not a terminal:
        // any later surface resume re-shapes the tab through `_resumeSessionSurface`
        // (public/index.html:17358) -> `MemdaSession.renderSession`, which empties `#term-<sid>`
        // (public/js/memda-session.js:9099-9106), and `_ensureTerminalSessionClientShape`
        // (public/js/terminal/runtime-20.js:1456-1473) instead recreates it as a fresh empty xterm.
        // Either way `.xterm-screen` is detached, so the next `.click()` hangs for the whole test
        // timeout once a late resume lands under load. Dropping `type` keeps the assertion intact:
        // `_clientAgentTypeForSession` (public/index.html:8072) tests `_sessionIsNativeMemda` FIRST --
        // which does read `meta.type` (:8079-8086) -- and only otherwise falls through to
        // `_clientNormalizeAgentType(meta.agentType)`. `agentType: 'memda'` is still set below, so both
        // branches resolve to 'memda' and the non-Codex picker path is unchanged. What goes away is
        // only the native-Memda surface classification that triggers the re-shape described above.
        s.meta = { ...(s.meta || {}), agentType: 'memda', cmd: 'memda coding' };
      }, sid);

      await page.locator(`[id="term-${sid}"] .xterm-screen`).click({ position: { x: 20, y: 40 } });
      await page.keyboard.type('$high', { delay: 20 });

      await expect.poll(() => terminalPickerState(page)).toMatchObject({ display: 'none' });
      expect(autocompleteRequests.some(req => req.agent === 'memda')).toBe(false);
      await page.keyboard.type(' please', { delay: 20 });
      await page.keyboard.press('Enter');
      await waitForTerminalOutput(page, 'SUBMITTED:$high please', { sessionId: sid });

      await page.keyboard.type('/tl', { delay: 20 });
      await expect.poll(() => terminalPickerState(page)).toMatchObject({ display: 'none' });
      expect(autocompleteRequests.some(req => req.agent === 'memda')).toBe(false);
      await page.keyboard.type(' now', { delay: 20 });
      await page.keyboard.press('Enter');
      await waitForTerminalOutput(page, 'SUBMITTED:/tl now', { sessionId: sid });

      const text = await getTerminalText(page, sid);
      expect(text).toContain('SUBMITTED:$high please');
      expect(text).toContain('SUBMITTED:/tl now');
      expect(text).not.toContain('TAB_FORWARDED');
    } finally {
      try { fs.unlinkSync(runner); } catch {}
    }
  });

  test('Codex terminal image paste shows a compact preview while preserving the native provider token', async ({ page }) => {
    test.setTimeout(120000);

    const uploadCount = await installTerminalImageUploadStub(page);
    await openCTM(page);

    const runner = path.join(os.tmpdir(), `ctm-codex-image-paste-pass-through-${process.pid}-${Date.now()}.js`);
    fs.writeFileSync(runner, `#!/usr/bin/env node
'use strict';
process.stdout.write('CODEX_IMAGE_PASTE_READY\\r\\n› ');
if (process.stdin.isTTY) process.stdin.setRawMode(true);
process.stdin.resume();
let imageCount = 0;
let input = '';
function redraw() { process.stdout.write('\\r\\x1b[2K› ' + input); }
function appendInput(text) {
  const cleaned = String(text || '').replace(/\\u001b\\[[0-9;]*[A-Za-z]/g, '');
  for (const ch of cleaned) {
    if (ch === '\\r' || ch === '\\n') {
      process.stdout.write('\\r\\nSUBMITTED:' + input + '\\r\\n› ');
      input = '';
    } else {
      input += ch;
    }
  }
}
process.stdin.on('data', (chunk) => {
  const data = chunk.toString('utf8');
  if (data.includes('\\u0003')) process.exit(0);
  const re = /\\u001b\\[200~([\\s\\S]*?)\\u001b\\[201~/g;
  let last = 0;
  let match;
  while ((match = re.exec(data))) {
    appendInput(data.slice(last, match.index));
    input += '[Image #' + (++imageCount) + ']';
    last = match.index + match[0].length;
  }
  appendInput(data.slice(last));
  redraw();
});
setInterval(() => {}, 60000);
`, 'utf8');
    fs.chmodSync(runner, 0o755);

    try {
      const sid = await createSession(page, runner, [], { cols: 100, rows: 20 });
      await waitForTerminalOutput(page, 'CODEX_IMAGE_PASTE_READY', { sessionId: sid });
      await page.evaluate((sessionId) => {
        const s = window._ctmState.sessions.get(sessionId);
        s.meta = { ...(s.meta || {}), agentType: 'codex', cmd: '/opt/homebrew/bin/codex' };
      }, sid);

      await page.locator(`[id="term-${sid}"] .xterm-screen`).click({ position: { x: 20, y: 40 } });
      const pasteResult = await page.evaluate((sessionId) => {
        const target = document.querySelector(`[id="term-${sessionId}"] .xterm-helper-textarea`) ||
          document.querySelector(`[id="term-${sessionId}"]`);
        const dt = new DataTransfer();
        dt.items.add(new File([Uint8Array.from(atob('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/p9sAAAAASUVORK5CYII='), c => c.charCodeAt(0))], 'clipboard.png', { type: 'image/png' }));
        const event = new ClipboardEvent('paste', {
          clipboardData: dt,
          bubbles: true,
          cancelable: true,
        });
        const dispatched = target.dispatchEvent(event);
        return { dispatched, defaultPrevented: event.defaultPrevented };
      }, sid);

      expect(pasteResult.defaultPrevented).toBe(true);
      await expect.poll(() => uploadCount()).toBe(1);
      await expect(page.locator(`#tray-chip-region .terminal-attachment-chip`)).toHaveCount(1);
      await expect(page.locator(`#tray-chip-region .terminal-attachment-chip`)).toHaveAttribute('data-status', 'attached');
      await expect.poll(() => page.evaluate((sessionId) => {
        const s = window._ctmState.sessions.get(sessionId);
        const xterm = s.container.querySelector('.xterm');
        // The image shelf is the permanent #session-attachment-tray below the terminal area
        const shelf = document.getElementById('session-attachment-tray');
        const xtermRect = xterm && xterm.getBoundingClientRect();
        const screenRect = s.container.querySelector('.xterm-screen')?.getBoundingClientRect();
        const shelfRect = shelf && shelf.getBoundingClientRect();
        let cellHeight = 0;
        try { cellHeight = s.term._core._renderService.dimensions.css.cell.height; } catch {}
        return {
          rows: s.term.rows,
          xtermHeight: xtermRect ? Math.round(xtermRect.height * 100) / 100 : 0,
          screenHeight: screenRect ? Math.round(screenRect.height * 100) / 100 : 0,
          cellHeight: Math.round(cellHeight * 100) / 100,
          separated: !!(xtermRect && shelfRect && xtermRect.bottom <= shelfRect.top + 1),
          shelfInside: !!(shelfRect && shelfRect.top >= s.container.getBoundingClientRect().bottom - 1),
          screenInside: !!(xtermRect && screenRect && screenRect.bottom <= xtermRect.bottom + 1),
          rowsFit: !!(xtermRect && cellHeight > 0 && s.term.rows * cellHeight <= xtermRect.height + 1),
        };
      }, sid)).toMatchObject({
        rows: expect.any(Number),
        separated: true,
        shelfInside: true,
        screenInside: true,
        rowsFit: true,
      });
      await page.locator(`#tray-chip-region .terminal-attachment-chip`).click();
      await expect(page.locator('#screenshot-editor')).toHaveClass(/active/);
      await expect(page.locator('#screenshot-editor .ss-toolbar')).toHaveCount(1);
      await expect(page.locator('#screenshot-editor .ss-title, #screenshot-editor .ss-actions')).toHaveCount(0);
      await page.locator('#screenshot-editor [data-action="cancel"]').click();
      let text = await getTerminalText(page, sid);
      expect(text).toContain('[Image #1]');
      expect(text).not.toContain('/tmp/terminal-paste-test-1.png');
      expect(text).not.toContain('Attached image');
      await page.keyboard.press('Enter');
      await waitForTerminalOutput(page, 'SUBMITTED:[Image #1]', { sessionId: sid });
      text = await getTerminalText(page, sid);
      expect(text).toContain('[Image #1]');
    } finally {
      try { fs.unlinkSync(runner); } catch {}
    }
  });

  test('provider placeholder deletion removes the cursor-targeted image after relabeling', async ({ page }) => {
    test.setTimeout(120000);

    await installTerminalImageUploadStub(page);
    const deleteCalls = [];
    await page.route('**/api/sessions/**/image-drafts/**', async (route) => {
      if (route.request().method() === 'DELETE') deleteCalls.push(route.request().url());
      await route.continue();
    });
    await openCTM(page);

    const runner = path.join(os.tmpdir(), `ctm-codex-image-delete-${process.pid}-${Date.now()}.js`);
    fs.writeFileSync(runner, `#!/usr/bin/env node
'use strict';
if (process.stdin.isTTY) process.stdin.setRawMode(true);
process.stdin.resume();
let nextImage = 0;
let items = [];
let cursor = 0;
function visibleItems() {
  let ordinal = 0;
  return items.map(item => item.type === 'image' ? '[Image #' + (++ordinal) + ']' : item.value);
}
function redraw() {
  const values = visibleItems();
  const before = values.slice(0, cursor).join('');
  const after = values.slice(cursor).join('');
  const cursorMove = after.length ? '\\x1b[' + after.length + 'D' : '';
  process.stdout.write('\\r\\x1b[2K› ' + before + after + cursorMove);
}
function insert(item) { items.splice(cursor, 0, item); cursor += 1; }
function consumeText(text) {
  for (let i = 0; i < text.length;) {
    if (text.startsWith('\\u001b[D', i)) { cursor = Math.max(0, cursor - 1); i += 3; redraw(); continue; }
    if (text.startsWith('\\u001b[C', i)) { cursor = Math.min(items.length, cursor + 1); i += 3; redraw(); continue; }
    if (text.startsWith('\\u001b[3~', i)) { if (cursor < items.length) items.splice(cursor, 1); i += 4; redraw(); continue; }
    const ch = text[i++];
    if (ch === '\\u0003') process.exit(0);
    if (ch === '\\u007f' || ch === '\\b') { if (cursor > 0) items.splice(--cursor, 1); redraw(); continue; }
    if (ch === '\\r' || ch === '\\n') { items = []; cursor = 0; process.stdout.write('\\r\\n› '); continue; }
    if (ch >= ' ') { insert({ type: 'text', value: ch }); redraw(); }
  }
}
process.stdout.write('CODEX_IMAGE_DELETE_READY\\r\\n› ');
process.stdin.on('data', chunk => {
  const data = chunk.toString('utf8');
  const re = /\\u001b\\[200~([\\s\\S]*?)\\u001b\\[201~/g;
  let last = 0;
  let match;
  while ((match = re.exec(data))) {
    consumeText(data.slice(last, match.index));
    insert({ type: 'image', id: ++nextImage });
    redraw();
    last = match.index + match[0].length;
  }
  consumeText(data.slice(last));
});
process.on('SIGWINCH', redraw);
setInterval(() => {}, 60000);
`, 'utf8');
    fs.chmodSync(runner, 0o755);

    try {
      const sid = await createSession(page, runner, [], { cols: 100, rows: 20 });
      await waitForTerminalOutput(page, 'CODEX_IMAGE_DELETE_READY', { sessionId: sid });
      await page.evaluate((sessionId) => {
        const s = window._ctmState.sessions.get(sessionId);
        s.meta = { ...(s.meta || {}), agentType: 'codex', cmd: '/opt/homebrew/bin/codex' };
        window.CTM_TERMINAL_ATTACHMENT_ACK_FALLBACK = true;
      }, sid);
      const target = page.locator(`[id="term-${sid}"] .xterm-helper-textarea`);
      await target.focus();
      const rowsWithoutShelf = await page.evaluate((sessionId) => window._ctmState.sessions.get(sessionId).term.rows, sid);

      const pasteImage = async () => page.evaluate((sessionId) => {
        const el = document.querySelector(`[id="term-${sessionId}"] .xterm-helper-textarea`);
        const dt = new DataTransfer();
        dt.items.add(new File([Uint8Array.from(atob('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/p9sAAAAASUVORK5CYII='), c => c.charCodeAt(0))], 'clipboard.png', { type: 'image/png' }));
        el.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }));
      }, sid);

      await pasteImage();
      await expect(page.locator(`#tray-chip-region .terminal-attachment-chip`)).toHaveCount(1);
      await expect(page.locator(`#tray-chip-region .terminal-attachment-chip`).first())
        .toHaveAttribute('data-status', 'attached');
      await expect.poll(() => page.evaluate((sessionId) => {
        const s = window._ctmState.sessions.get(sessionId);
        const snapshot = s._terminalAttachmentComposerSnapshot;
        return snapshot && {
          cursorOffset: snapshot.cursorOffset,
          content: snapshot.content.trimEnd(),
        };
      }, sid)).toEqual({ cursorOffset: 10, content: '[Image #1]' });
      await pasteImage();
      await expect(page.locator(`#tray-chip-region .terminal-attachment-chip`)).toHaveCount(2);
      await expect(page.locator(`#tray-chip-region .terminal-attachment-chip`).nth(1))
        .toHaveAttribute('data-status', 'attached');
      await expect.poll(() => page.evaluate((sessionId) => {
        const s = window._ctmState.sessions.get(sessionId);
        const snapshot = s._terminalAttachmentComposerSnapshot;
        return snapshot && {
          cursorOffset: snapshot.cursorOffset,
          content: snapshot.content.trimEnd(),
        };
      }, sid)).toEqual({ cursorOffset: 20, content: '[Image #1][Image #2]' });
      // The permanent tray sits outside the terminal grid, so mounting chips never changes the row count.
      await expect.poll(() => page.evaluate((sessionId) => window._ctmState.sessions.get(sessionId).term.rows, sid))
        .toBe(rowsWithoutShelf);

      const identitiesBefore = await page.evaluate((sessionId) => {
        return window._ctmState.sessions.get(sessionId)._terminalAttachmentDraft.attachments
          .map(item => ({ clientId: item.clientId, attachmentId: item.attachmentId, label: item.label }));
      }, sid);
      expect(identitiesBefore).toHaveLength(2);

      await target.focus();
      await page.keyboard.type('x');
      await page.keyboard.press('Backspace');
      // The metrics array is reset below and then read by count, so the client's write pipeline must be
      // drained first: otherwise a step-1 event could still be recorded after the reset. A fixed 250 ms
      // cannot promise that under load.
      await waitForRenderPipelineQuiescent(page, sid);
      await expect(page.locator(`#tray-chip-region .terminal-attachment-chip`)).toHaveCount(2);
      await page.evaluate(() => { window.__ctmTerminalAttachmentMetrics = []; });

      // The provider cursor is after image 2. Move left over that atomic token,
      // then Backspace image 1. The provider relabels surviving image 2 to #1.
      await page.keyboard.press('ArrowLeft');
      await expect.poll(() => page.evaluate((sessionId) => {
        const s = window._ctmState.sessions.get(sessionId);
        const snapshot = s._terminalAttachmentComposerSnapshot;
        return snapshot && {
          currentInput: Number(snapshot.inputSeq || 0) === Number(s._terminalProviderInputSeq || 0),
          cursorOffset: snapshot.cursorOffset,
          content: snapshot.content.trimEnd(),
        };
      }, sid)).toEqual({
        currentInput: true,
        cursorOffset: 10,
        content: '[Image #1][Image #2]',
      });
      await page.keyboard.press('Backspace');

      await expect.poll(() => page.evaluate(() => (
        (window.__ctmTerminalAttachmentMetrics || []).filter(item => item.event === 'provider_delete_intent').length
      ))).toBe(1);

      await expect(page.locator(`#tray-chip-region .terminal-attachment-chip`)).toHaveCount(1);
      const identitiesAfter = await page.evaluate((sessionId) => {
        return window._ctmState.sessions.get(sessionId)._terminalAttachmentDraft.attachments
          .map(item => ({ clientId: item.clientId, attachmentId: item.attachmentId, label: item.label }));
      }, sid);
      expect(identitiesAfter).toEqual([{
        clientId: identitiesBefore[1].clientId,
        attachmentId: identitiesBefore[1].attachmentId,
        label: '[Image #1]',
      }]);
      await expect.poll(() => deleteCalls.length).toBe(1);
      expect(deleteCalls[0]).toContain(encodeURIComponent(identitiesBefore[0].attachmentId));

      const rowsAfterDelete = await page.evaluate((sessionId) => window._ctmState.sessions.get(sessionId).term.rows, sid);
      // The provider cursor remains before the survivor, so forward Delete.
      await target.focus();
      await page.keyboard.press('Delete');
      await expect.poll(() => page.evaluate(() => (
        (window.__ctmTerminalAttachmentMetrics || []).filter(item => item.event === 'provider_delete_intent').length
      ))).toBe(2);
      await expect(page.locator(`#tray-chip-region .terminal-attachment-chip`)).toHaveCount(0);
      await expect.poll(() => page.evaluate((sessionId) => window._ctmState.sessions.get(sessionId).term.rows, sid))
        .toBe(rowsAfterDelete); // the tray never changes the grid row count

      await target.focus();
      await page.keyboard.type('[Image #1]');
      await expect(page.locator(`#tray-chip-region .terminal-attachment-chip`)).toHaveCount(0);
      await expect.poll(() => deleteCalls.length).toBe(2);
    } finally {
      try { fs.unlinkSync(runner); } catch {}
    }
  });

  test('Claude uses the same preview shelf and provider-owned removal path', async ({ page }) => {
    test.setTimeout(120000);

    await installTerminalImageUploadStub(page);
    let deleteCount = 0;
    await page.route('**/api/sessions/**/image-drafts/**', async (route) => {
      if (route.request().method() === 'DELETE') deleteCount += 1;
      await route.continue();
    });
    await openCTM(page);

    const runner = path.join(os.tmpdir(), `ctm-claude-image-delete-${process.pid}-${Date.now()}.js`);
    fs.writeFileSync(runner, `#!/usr/bin/env node
'use strict';
if (process.stdin.isTTY) process.stdin.setRawMode(true);
process.stdin.resume();
let image = false;
function redraw() { process.stdout.write('\\r\\x1b[2K❯ ' + (image ? '[Image #1]' : '')); }
process.stdout.write('CLAUDE_IMAGE_DELETE_READY\\r\\n❯ ');
process.stdin.on('data', chunk => {
  const data = chunk.toString('utf8');
  if (data.includes('\\u0003')) process.exit(0);
  if (/\\u001b\\[200~[\\s\\S]*?\\u001b\\[201~/.test(data)) image = true;
  if (data.includes('\\u007f') || data.includes('\\b')) image = false;
  redraw();
});
process.on('SIGWINCH', redraw);
setInterval(() => {}, 60000);
`, 'utf8');
    fs.chmodSync(runner, 0o755);

    try {
      const sid = await createSession(page, runner, [], { cols: 100, rows: 20 });
      await waitForTerminalOutput(page, 'CLAUDE_IMAGE_DELETE_READY', { sessionId: sid });
      await page.evaluate((sessionId) => {
        const s = window._ctmState.sessions.get(sessionId);
        s.meta = { ...(s.meta || {}), agentType: 'claude', cmd: '/opt/homebrew/bin/claude' };
        window.CTM_TERMINAL_ATTACHMENT_ACK_FALLBACK = true;
      }, sid);
      const target = page.locator(`[id="term-${sid}"] .xterm-helper-textarea`);
      await target.focus();
      await page.evaluate((sessionId) => {
        const el = document.querySelector(`[id="term-${sessionId}"] .xterm-helper-textarea`);
        const dt = new DataTransfer();
        dt.items.add(new File([Uint8Array.from(atob('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/p9sAAAAASUVORK5CYII='), c => c.charCodeAt(0))], 'clipboard.png', { type: 'image/png' }));
        el.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }));
      }, sid);

      const chip = page.locator(`#tray-chip-region .terminal-attachment-chip`);
      await expect(chip).toHaveCount(1);
      await expect(chip).toHaveAttribute('data-status', 'attached');
      await expect.poll(() => page.evaluate((sessionId) => {
        const s = window._ctmState.sessions.get(sessionId);
        const xterm = s.container.querySelector('.xterm')?.getBoundingClientRect();
        const shelf = document.getElementById('session-attachment-tray')?.getBoundingClientRect();
        return !!(xterm && shelf && xterm.bottom <= shelf.top + 1);
      }, sid)).toBe(true);
      await expect.poll(() => page.evaluate((sessionId) => {
        const s = window._ctmState.sessions.get(sessionId);
        const snapshot = s._terminalAttachmentComposerSnapshot;
        return snapshot && {
          currentInput: Number(snapshot.inputSeq || 0) === Number(s._terminalProviderInputSeq || 0),
          cursorOffset: snapshot.cursorOffset,
          content: snapshot.content.trimEnd(),
        };
      }, sid)).toEqual({
        currentInput: true,
        cursorOffset: 10,
        content: '[Image #1]',
      });

      await expect(chip).toHaveAttribute('tabindex', '0');
      await expect(chip).toHaveAttribute('title', /click to view/);
      await chip.click();
      const editor = page.locator('#screenshot-editor');
      await expect(editor).toHaveClass(/active/);
      await expect(editor.locator('[data-action="attach"]')).toHaveCount(0);
      await expect(editor.locator('[data-action="copy"]')).toBeVisible();
      await editor.locator('[data-action="cancel"]').click();
      await expect(editor).not.toHaveClass(/active/);
      await expect(target).toBeFocused();

      await page.keyboard.press('Backspace');
      await expect.poll(() => page.evaluate(() => (
        (window.__ctmTerminalAttachmentMetrics || []).filter(item => item.event === 'provider_delete_intent').length
      ))).toBe(1);
      await expect.poll(() => page.evaluate(() => (
        (window.__ctmTerminalAttachmentMetrics || []).filter(item => item.event === 'provider_delete_confirmed').length
      ))).toBe(1);
      await expect(chip).toHaveCount(0);
      await expect.poll(() => deleteCount).toBe(1);
    } finally {
      try { fs.unlinkSync(runner); } catch {}
    }
  });

  test('Claude late provider echo attaches across reload without creating another image', async ({ page }) => {
    test.setTimeout(120000);

    const uploadCount = await installTerminalImageUploadStub(page);
    await openCTM(page);
    const runner = path.join(os.tmpdir(), `ctm-claude-image-delivery-${process.pid}-${Date.now()}.js`);
    fs.writeFileSync(runner, `#!/usr/bin/env node
'use strict';
if (process.stdin.isTTY) process.stdin.setRawMode(true);
process.stdin.resume();
let pasteCount = 0;
let image = false;
function redraw() { process.stdout.write('\\r\\x1b[2K❯ ' + (image ? '[Image #1]' : '')); }
process.stdout.write('CLAUDE_IMAGE_DELIVERY_READY\\r\\n❯ ');
process.stdin.on('data', chunk => {
  const data = chunk.toString('utf8');
  if (data.includes('\\u0003')) process.exit(0);
  const matches = data.match(/\\u001b\\[200~[\\s\\S]*?\\u001b\\[201~/g) || [];
  for (const ignored of matches) {
    pasteCount += 1;
    // The server reconciler's ack window is 8000 ms from the delivery start (lib/image-delivery-reconciler.js
    // DEFAULT_ACK_WINDOW_MS). An echo at exactly 8000 ms lands ON the window edge: it always misses the first
    // window and races the retry's baseline capture (a few ms apart; under host load the echo can land before
    // the retry's baseline, so the retry sees no addition and fails ack_timeout). 4000 ms is still 16x the
    // client's 250 ms ack and well inside the first window, so the late echo confirms deterministically.
    if (pasteCount === 1) setTimeout(() => { image = true; redraw(); }, 4000);
  }
  redraw();
});
process.on('SIGWINCH', redraw);
setInterval(() => {}, 60000);
`, 'utf8');
    fs.chmodSync(runner, 0o755);

    try {
      const sid = await createSession(page, runner, [], { cols: 100, rows: 20 });
      await waitForTerminalOutput(page, 'CLAUDE_IMAGE_DELIVERY_READY', { sessionId: sid });
      await page.evaluate((sessionId) => {
        const s = window._ctmState.sessions.get(sessionId);
        s.meta = { ...(s.meta || {}), agentType: 'claude', cmd: '/opt/homebrew/bin/claude' };
        s._working = false;
        window.CTM_TERMINAL_PROVIDER_IMAGE_ACK_MS = 250;
      }, sid);
      const target = page.locator(`[id="term-${sid}"] .xterm-helper-textarea`);
      await target.focus();
      await page.evaluate((sessionId) => {
        const el = document.querySelector(`[id="term-${sessionId}"] .xterm-helper-textarea`);
        const dt = new DataTransfer();
        dt.items.add(new File([Uint8Array.from(atob('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/p9sAAAAASUVORK5CYII='), c => c.charCodeAt(0))], 'clipboard.png', { type: 'image/png' }));
        el.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }));
      }, sid);

      const chip = page.locator(`#tray-chip-region .terminal-attachment-chip`);
      await expect(chip).toHaveCount(1);
      // The client 'unconfirmed' limbo is gone. The server mirror
      // owns the ack, so the late (4s, inside the server's 8s ack window) provider echo lands the draft directly on 'attached', still as one image.
      await expect(chip).toHaveAttribute('data-status', 'attached');
      await expect.poll(() => uploadCount()).toBe(1);
      await expect.poll(() => page.evaluate(async (sessionId) => {
        const response = await fetch('/api/sessions/' + encodeURIComponent(sessionId) + '/image-drafts');
        const data = await response.json();
        return (data.images || []).map(item => item.state);
      }, sid)).toEqual(['attached']);

      await page.reload({ waitUntil: 'domcontentloaded' });
      await page.waitForFunction(() => window._ctmState?.ws?.readyState === 1 && window._ctmState?._serverReadyOrchestrated === true);
      await page.evaluate((sessionId) => activateTab(sessionId), sid);
      await page.waitForFunction((sessionId) => window._ctmState.sessions.get(sessionId)?.term, sid);
      const restored = page.locator(`#tray-chip-region .terminal-attachment-chip`);
      await expect(restored).toHaveCount(1);
      await expect(restored).toHaveAttribute('data-status', 'attached');
      await expect(restored.locator('.terminal-attachment-retry')).toHaveCount(0);
      await expect.poll(() => uploadCount()).toBe(1);
    } finally {
      try { fs.unlinkSync(runner); } catch {}
    }
  });

  test('stable empty Claude composer demotes legacy unconfirmed delivery rows without deleting them', async ({ page }) => {
    test.setTimeout(60000);

    await page.addInitScript(() => {
      window.CTM_TERMINAL_LEGACY_RECONCILE_MS = 3000;
      window.CTM_TERMINAL_LEGACY_RECONCILE_POLL_MS = 100;
    });
    let targetSessionId = '';
    const deleteCalls = [];
    await page.route('**/api/sessions/**/image-drafts**', async (route) => {
      const request = route.request();
      const url = new URL(request.url());
      const collectionMatch = url.pathname.match(/^\/api\/sessions\/([^/]+)\/image-drafts$/);
      if (request.method() === 'GET' && collectionMatch) {
        if (!targetSessionId) targetSessionId = decodeURIComponent(collectionMatch[1]);
        const images = [1, 2, 3].map(index => ({
          attachmentId: `legacy-${index}`,
          sessionId: targetSessionId,
          ownerHostId: 'local-test',
          provider: 'claude',
          ordinal: index,
          revision: 1,
          etag: `"terminal-draft-legacy-${index}-1"`,
          state: 'attached',
          deliveryConfirmed: false,
          deliveryConfirmedAt: '',
          legacyUnconfirmed: true,
          previewUrl: `/api/sessions/${targetSessionId}/image-drafts/legacy-${index}/content`,
          editable: false,
          createdAt: new Date(Date.now() + index).toISOString(),
        }));
        await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ images }) });
        return;
      }
      if (targetSessionId && request.method() === 'DELETE' && url.pathname.includes(`/api/sessions/${targetSessionId}/image-drafts/`)) {
        deleteCalls.push(url.pathname);
        await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ state: 'orphaned' }) });
        return;
      }
      await route.fallback();
    });
    await openCTM(page);
    const runnerDir = fs.mkdtempSync(path.join(os.tmpdir(), `ctm-claude-legacy-images-${process.pid}-`));
    const runner = path.join(runnerDir, 'claude');
    fs.writeFileSync(runner, `#!/usr/bin/env node
'use strict';
if (process.stdin.isTTY) process.stdin.setRawMode(true);
process.stdin.resume();
function redraw() { process.stdout.write('\\r\\x1b[2K❯ '); }
process.stdout.write('CLAUDE_LEGACY_IMAGES_READY\\r\\n❯ ');
process.stdin.on('data', data => { if (data.toString('utf8').includes('\\u0003')) process.exit(0); redraw(); });
process.on('SIGWINCH', redraw);
setInterval(() => {}, 60000);
`, 'utf8');
    fs.chmodSync(runner, 0o755);

    try {
      const sid = await createSession(page, runner, [], { cols: 100, rows: 20 });
      targetSessionId = sid;
      await waitForTerminalOutput(page, 'CLAUDE_LEGACY_IMAGES_READY', { sessionId: sid });
      await page.evaluate((sessionId) => {
        const s = window._ctmState.sessions.get(sessionId);
        s.meta = { ...(s.meta || {}), agentType: 'claude', cmd: '/opt/homebrew/bin/claude' };
      }, sid);

      const chips = page.locator(`#tray-chip-region .terminal-attachment-chip`);
      await expect(chips).toHaveCount(3);
      // A stable composer scan that no longer shows the provider token demotes the row to
      // 'unconfirmed' (its 750ms settle beats the 3s legacy reconcile) and "reserves deletion for explicit
      // user-confirmed paths", so nothing is deleted automatically any more.
      await expect(chips.nth(0)).toHaveAttribute('data-status', 'unconfirmed');
      await expect(chips.nth(1)).toHaveAttribute('data-status', 'unconfirmed');
      await expect(chips.nth(2)).toHaveAttribute('data-status', 'unconfirmed');
      await expect(chips).toHaveCount(3);
      expect(deleteCalls).toHaveLength(0);
    } finally {
      try { fs.rmSync(runnerDir, { recursive: true, force: true }); } catch {}
    }
  });

  test('first Claude image waits for a deferred Claude restore to accept provider input', async ({ page }) => {
    test.setTimeout(120000);

    await restartServer({ env: NO_SESSION_HOSTS_ENV });
    await openCTM(page);
    const runnerDir = fs.mkdtempSync(path.join(os.tmpdir(), `ctm-claude-deferred-image-${process.pid}-`));
    const runner = path.join(runnerDir, 'claude');
    const runnerLaunchMarker = path.join(runnerDir, 'launched');
    const restoredReadySignal = path.join(runnerDir, 'resume-ready');
    fs.writeFileSync(runner, `#!/usr/bin/env node
'use strict';
const fs = require('node:fs');
if (process.stdin.isTTY) process.stdin.setRawMode(true);
const launchMarker = ${JSON.stringify(runnerLaunchMarker)};
const restoredLaunch = fs.existsSync(launchMarker);
const { waitFor } = require(${JSON.stringify(path.resolve(__dirname, '../../../../../tools/wait-for.js'))});
const readySignal = ${JSON.stringify(restoredReadySignal)};
let providerReady = false;
if (!restoredLaunch) fs.writeFileSync(launchMarker, '1');
let imageCount = 0;
let input = '';
function redraw() { process.stdout.write('\\r\\x1b[2K❯ ' + input); }
function append(text) {
  for (const ch of String(text || '')) {
    if (ch === '\\u0003') process.exit(0);
    if (ch === '\\u007f' || ch === '\\b') input = input.slice(0, -1);
    else if (ch === '\\r' || ch === '\\n') input = '';
    else if (ch >= ' ') input += ch;
  }
}
let pending = '';
function handleInput(chunk) {
  pending += chunk.toString('utf8');
  while (pending) {
    const start = pending.indexOf('\\u001b[200~');
    if (start < 0) {
      append(pending);
      pending = '';
      break;
    }
    append(pending.slice(0, start));
    const end = pending.indexOf('\\u001b[201~', start + 6);
    if (end < 0) {
      pending = pending.slice(start);
      break;
    }
    input += '[Image #' + (++imageCount) + ']';
    pending = pending.slice(end + 6);
  }
  redraw();
}
// A restored Claude process can spend several seconds loading its transcript
// before it paints its composer or consumes the path paste. Keep stdin paused
// so the PTY buffers the first image while the provider is still starting.
async function becomeReady() {
  if (restoredLaunch) await waitFor(() => fs.existsSync(readySignal), { timeoutMs: 60000, label: 'restore composer release' });
  providerReady = true;
  process.stdout.write('CLAUDE_DEFERRED_IMAGE_READY\\r\\n❯ ');
  process.stdin.on('data', handleInput);
  process.stdin.resume();
}
becomeReady().catch(error => { process.stderr.write(String(error)); process.exitCode = 1; });
process.on('SIGWINCH', () => { if (providerReady) redraw(); });
setInterval(() => {}, 60000);
`, 'utf8');
    fs.chmodSync(runner, 0o755);

    let restorePolicyOverridden = false;
    try {
      const sid = await createSession(page, runner, [], { cols: 100, rows: 20 });
      await waitForTerminalOutput(page, 'CLAUDE_DEFERRED_IMAGE_READY', { sessionId: sid });

      // Disconnect the browser before restart so its formerly active tab cannot
      // eagerly revive the session. Activate it after reconnect, then paste while
      // the restored provider is starting but has not painted a composer yet.
      await page.goto('about:blank');
      await restartServer({ abrupt: true, env: { CTM_AUTO_RESUME_DEFERRED: '0', ...NO_SESSION_HOSTS_ENV } });
      restorePolicyOverridden = true;
      await page.goto(`${getBaseURL()}/index.html#prompts`, { waitUntil: 'domcontentloaded' });
      await page.waitForFunction(() => (
        window._ctmState && window._ctmState.ws && window._ctmState.ws.readyState === 1 &&
        window._ctmState._serverReadyOrchestrated === true
      ));
      await page.waitForFunction((sessionId) => window._ctmState.sessions.has(sessionId), sid);
      await page.evaluate((sessionId) => activateTab(sessionId), sid);
      await page.waitForFunction((sessionId) => {
        const s = window._ctmState.sessions.get(sessionId);
        return !!(s && s.term && document.querySelector(`[id="term-${sessionId}"] .xterm-helper-textarea`));
      }, sid);
      await expect.poll(() => page.evaluate((sessionId) => {
        const s = window._ctmState.sessions.get(sessionId);
        return !!(s && (s._restoreDeferred || s._restoreResuming || s._restoreStarting ||
          s.meta?.restoreDeferred || s.meta?.restore_deferred));
      }, sid)).toBe(true);

      // The paste handler refuses while the route is unavailable (ownership blocker 'route_unavailable') right
      // after activation; wait for the transport to admit raw input, as deferred-restore-input-release.spec.js does.
      await expect.poll(() => page.evaluate((sessionId) => {
        const s = window._ctmState.sessions.get(sessionId);
        return _terminalInputOwnershipForSession(s, _resumeStateForSession(s)).rawTerminalInputEnabled === true;
      }, sid)).toBe(true);
      const target = page.locator(`[id="term-${sid}"] .xterm-helper-textarea`);
      await target.focus();
      await page.evaluate((sessionId) => {
        const el = document.querySelector(`[id="term-${sessionId}"] .xterm-helper-textarea`);
        const dt = new DataTransfer();
        dt.items.add(new File([Uint8Array.from(atob('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/p9sAAAAASUVORK5CYII='), c => c.charCodeAt(0))], 'clipboard.png', { type: 'image/png' }));
        el.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }));
      }, sid);

      const chip = page.locator(`#tray-chip-region .terminal-attachment-chip`);
      const draftStates = () => page.evaluate(async (sessionId) => {
        const response = await fetch('/api/sessions/' + encodeURIComponent(sessionId) + '/image-drafts');
        const data = await response.json();
        return (data.images || []).map(item => item.state);
      }, sid);
      await expect(chip).toHaveCount(1);
      await expect(chip).toHaveAttribute('data-status', 'ready');
      await expect(chip).toHaveAttribute('data-waiting', 'true');
      // Delivery is server-owned (no client attach-image / terminal-image-attach-result frames any
      // more); while the restored provider is starting the server keeps the draft 'ready' and writes nothing.
      expect(await draftStates()).toEqual(['ready']);
      fs.writeFileSync(restoredReadySignal, 'ready');
      await waitForTerminalOutput(page, 'CLAUDE_DEFERRED_IMAGE_READY', { sessionId: sid });
      await expect(chip).toHaveAttribute('data-status', 'attached');
      await expect.poll(draftStates).toEqual(['attached']);
      await waitForTerminalOutput(page, '[Image #1]', { sessionId: sid });
    } finally {
      if (restorePolicyOverridden) {
        try {
          await page.goto('about:blank');
          await restartServer();
        } catch {}
      }
      try { fs.rmSync(runnerDir, { recursive: true, force: true }); } catch {}
    }
  });

  test('failed terminal image upload retries without shifting provider-owned labels', async ({ page }) => {
    test.setTimeout(120000);

    await installTerminalImageUploadStub(page);
    let createAttempts = 0;
    const deleteCalls = [];
    await page.route('**/api/sessions/**/image-drafts**', async (route) => {
      const request = route.request();
      const pathname = new URL(request.url()).pathname;
      if (request.method() === 'POST' && /\/image-drafts$/.test(pathname)) {
        createAttempts += 1;
        // CTMUploader retries 503 itself (4 attempts), so the first paste only ends 'failed'
        // once every one of its attempts has failed.
        if (createAttempts <= 4) {
          await route.fulfill({
            status: 503,
            contentType: 'application/json',
            body: JSON.stringify({ error: 'Temporary upload failure' }),
          });
          return;
        }
      }
      if (request.method() === 'DELETE' && /\/image-drafts\//.test(pathname)) {
        deleteCalls.push(request.url());
      }
      await route.fallback();
    });
    await openCTM(page);

    const runner = path.join(os.tmpdir(), `ctm-claude-image-retry-${process.pid}-${Date.now()}.js`);
    fs.writeFileSync(runner, `#!/usr/bin/env node
'use strict';
if (process.stdin.isTTY) process.stdin.setRawMode(true);
process.stdin.resume();
let items = [];
function redraw() {
  let ordinal = 0;
  const value = items.map(item => item === 'image' ? '[Image #' + (++ordinal) + ']' : item).join('');
  process.stdout.write('\\r\\x1b[2K❯ ' + value);
}
function consume(text) {
  for (const ch of String(text || '')) {
    if (ch === '\\u0003') process.exit(0);
    if (ch === '\\u007f' || ch === '\\b') items.pop();
    else if (ch === '\\r' || ch === '\\n') items = [];
    else if (ch >= ' ') items.push(ch);
  }
  redraw();
}
process.stdout.write('CLAUDE_IMAGE_RETRY_READY\\r\\n❯ ');
process.stdin.on('data', chunk => {
  const data = chunk.toString('utf8');
  const re = /\\u001b\\[200~([\\s\\S]*?)\\u001b\\[201~/g;
  let last = 0;
  let match;
  while ((match = re.exec(data))) {
    consume(data.slice(last, match.index));
    items.push('image');
    redraw();
    last = match.index + match[0].length;
  }
  consume(data.slice(last));
});
process.on('SIGWINCH', redraw);
setInterval(() => {}, 60000);
`, 'utf8');
    fs.chmodSync(runner, 0o755);

    const pasteImage = async (sessionId) => page.evaluate((sid) => {
      const target = document.querySelector(`[id="term-${sid}"] .xterm-helper-textarea`);
      const dt = new DataTransfer();
      dt.items.add(new File([Uint8Array.from(atob('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/p9sAAAAASUVORK5CYII='), c => c.charCodeAt(0))], 'clipboard.png', { type: 'image/png' }));
      target.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }));
    }, sessionId);

    try {
      const sid = await createSession(page, runner, [], { cols: 100, rows: 20 });
      await waitForTerminalOutput(page, 'CLAUDE_IMAGE_RETRY_READY', { sessionId: sid });
      await page.evaluate((sessionId) => {
        const s = window._ctmState.sessions.get(sessionId);
        s.meta = { ...(s.meta || {}), agentType: 'claude', cmd: '/opt/homebrew/bin/claude' };
        window.CTM_TERMINAL_ATTACHMENT_ACK_FALLBACK = true;
      }, sid);
      const target = page.locator(`[id="term-${sid}"] .xterm-helper-textarea`);
      const chips = page.locator(`#tray-chip-region .terminal-attachment-chip`);
      await target.focus();

      await pasteImage(sid);
      await expect(chips).toHaveCount(1);
      await expect(chips.first()).toHaveAttribute('data-status', 'failed');
      // Tray: the failed chip's retry button shows the failure reason; its aria-label names the action.
      await expect(chips.first().locator('.terminal-attachment-retry')).toHaveAttribute('aria-label', 'Retry failed image attachment');
      await expect(chips.first().locator('.terminal-attachment-retry')).toHaveText('Temporary upload failure');
      await expect.poll(() => page.evaluate((sessionId) => (
        window._ctmState.sessions.get(sessionId)._terminalAttachmentDraft.attachments
          .map(item => ({ status: item.status, label: item.label }))
      ), sid)).toEqual([{ status: 'failed', label: '' }]);

      await pasteImage(sid);
      await expect(chips).toHaveCount(2);
      await expect(chips.nth(1)).toHaveAttribute('data-status', 'attached');
      await pasteImage(sid);
      await expect(chips).toHaveCount(3);
      await expect(chips.nth(2)).toHaveAttribute('data-status', 'attached');
      await expect.poll(() => page.evaluate((sessionId) => (
        window._ctmState.sessions.get(sessionId)._terminalAttachmentDraft.attachments
          .map(item => ({ status: item.status, label: item.label }))
      ), sid)).toEqual([
        { status: 'failed', label: '' },
        { status: 'attached', label: '[Image #1]' },
        { status: 'attached', label: '[Image #2]' },
      ]);
      await expect.poll(() => page.evaluate((sessionId) => {
        const snapshot = window._ctmState.sessions.get(sessionId)._terminalAttachmentComposerSnapshot;
        return snapshot && {
          cursorOffset: snapshot.cursorOffset,
          content: snapshot.content.trimEnd(),
        };
      }, sid)).toEqual({ cursorOffset: 20, content: '[Image #1][Image #2]' });

      await page.keyboard.press('Backspace');
      await expect(chips).toHaveCount(2);
      await expect.poll(() => deleteCalls.length).toBe(1);
      await expect.poll(() => page.evaluate((sessionId) => (
        window._ctmState.sessions.get(sessionId)._terminalAttachmentDraft.attachments
          .map(item => ({ status: item.status, label: item.label }))
      ), sid)).toEqual([
        { status: 'failed', label: '' },
        { status: 'attached', label: '[Image #1]' },
      ]);

      await chips.first().locator('.terminal-attachment-retry').click();
      await expect(chips.first()).toHaveAttribute('data-status', 'attached');
      await expect(chips.first().locator('.terminal-attachment-retry')).toHaveCount(0);
      await expect.poll(() => page.evaluate((sessionId) => (
        window._ctmState.sessions.get(sessionId)._terminalAttachmentDraft.attachments
          .map(item => ({ status: item.status, label: item.label }))
      ), sid)).toEqual([
        { status: 'attached', label: '[Image #2]' },
        { status: 'attached', label: '[Image #1]' },
      ]);
      await expect.poll(() => getTerminalText(page, sid))
        .toContain('[Image #1][Image #2]');
    } finally {
      try { fs.unlinkSync(runner); } catch {}
    }
  });

  test('Claude session-wide image ordinals are acknowledged, persisted, and restored', async ({ page }) => {
    test.setTimeout(120000);

    await installTerminalImageUploadStub(page);
    await openCTM(page);

    const runner = path.join(os.tmpdir(), `ctm-claude-session-image-ordinal-${process.pid}-${Date.now()}.js`);
    fs.writeFileSync(runner, `#!/usr/bin/env node
'use strict';
if (process.stdin.isTTY) process.stdin.setRawMode(true);
process.stdin.resume();
let input = '';
let nextImageOrdinal = 10;
function redraw() { process.stdout.write('\\r\\x1b[2K❯ ' + input); }
function consume(text) {
  for (const ch of String(text || '')) {
    if (ch === '\\u0003') process.exit(0);
    if (ch === '\\u007f' || ch === '\\b') {
      const withoutImage = input.replace(/\\[Image #\\d+\\]$/, '');
      input = withoutImage !== input ? withoutImage : input.slice(0, -1);
    } else if (ch === '\\r' || ch === '\\n') input = '';
    else if (ch >= ' ') input += ch;
  }
  redraw();
}
process.stdout.write('CLAUDE_SESSION_IMAGE_ORDINAL_READY\\r\\n❯ ');
process.stdin.on('data', chunk => {
  const data = chunk.toString('utf8');
  const re = /\\u001b\\[200~([\\s\\S]*?)\\u001b\\[201~/g;
  let last = 0;
  let match;
  while ((match = re.exec(data))) {
    consume(data.slice(last, match.index));
    input += '[Image #' + (++nextImageOrdinal) + ']';
    redraw();
    last = match.index + match[0].length;
  }
  consume(data.slice(last));
});
process.on('SIGWINCH', redraw);
setInterval(() => {}, 60000);
`, 'utf8');
    fs.chmodSync(runner, 0o755);

    try {
      const sid = await createSession(page, runner, [], { cols: 100, rows: 20 });
      await waitForTerminalOutput(page, 'CLAUDE_SESSION_IMAGE_ORDINAL_READY', { sessionId: sid });
      await page.evaluate((sessionId) => {
        const s = window._ctmState.sessions.get(sessionId);
        s.meta = { ...(s.meta || {}), agentType: 'claude', cmd: '/opt/homebrew/bin/claude' };
        window.CTM_TERMINAL_ATTACHMENT_ACK_FALLBACK = false;
      }, sid);

      const target = page.locator(`[id="term-${sid}"] .xterm-helper-textarea`);
      const chip = page.locator(`#tray-chip-region .terminal-attachment-chip`);
      await target.focus();
      await page.evaluate((sessionId) => {
        const el = document.querySelector(`[id="term-${sessionId}"] .xterm-helper-textarea`);
        const dt = new DataTransfer();
        dt.items.add(new File([Uint8Array.from(atob('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/p9sAAAAASUVORK5CYII='), c => c.charCodeAt(0))], 'clipboard.png', { type: 'image/png' }));
        el.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }));
      }, sid);

      await expect(chip).toHaveAttribute('data-status', 'attached');
      await expect.poll(() => page.evaluate((sessionId) => {
        const item = window._ctmState.sessions.get(sessionId)?._terminalAttachmentDraft?.attachments?.[0];
        return item && { label: item.label, providerOrdinal: item.providerOrdinal, status: item.status };
      }, sid)).toEqual({ label: '[Image #11]', providerOrdinal: 11, status: 'attached' });
      // The server reconciler owns delivery and acks from its mirror (the client-posted
      // /delivery completion no longer exists), so the persisted ordinal is read from the draft store.
      await expect.poll(() => page.evaluate(async (sessionId) => {
        const response = await fetch('/api/sessions/' + encodeURIComponent(sessionId) + '/image-drafts');
        const data = await response.json();
        const item = data.images?.[0];
        return item && { ordinal: item.ordinal, state: item.state, deliveryConfirmed: item.deliveryConfirmed };
      }, sid)).toEqual({ ordinal: 11, state: 'attached', deliveryConfirmed: true });
      await expect.poll(() => getTerminalText(page, sid)).toContain('[Image #11]');
      await expect(chip.locator('.terminal-attachment-retry')).toHaveCount(0);

      await page.reload({ waitUntil: 'domcontentloaded' });
      await expect.poll(() => page.evaluate((sessionId) => {
        const item = window._ctmState.sessions.get(sessionId)?._terminalAttachmentDraft?.attachments?.[0];
        return item && { label: item.label, providerOrdinal: item.providerOrdinal, status: item.status };
      }, sid)).toEqual({ label: '[Image #11]', providerOrdinal: 11, status: 'attached' });
      await expect(page.locator(`#tray-chip-region .terminal-attachment-retry`)).toHaveCount(0);
    } finally {
      try { fs.unlinkSync(runner); } catch {}
    }
  });

  test('Codex keeps pasted image transport server-side while prompt editing continues', async ({ page }) => {
    test.setTimeout(120000);

    const uploadCount = await installTerminalImageUploadStub(page);
    const imageRefs = await installSessionImageRefsStub(page);
    await openCTM(page);

    const runner = path.join(os.tmpdir(), `ctm-codex-staged-image-${process.pid}-${Date.now()}.js`);
    fs.writeFileSync(runner, `#!/usr/bin/env node
'use strict';
process.stdout.write('CODEX_STAGED_IMAGE_READY\\r\\n› ');
if (process.stdin.isTTY) process.stdin.setRawMode(true);
process.stdin.resume();
let imageCount = 0;
let input = '';
function redraw() { process.stdout.write('\\r\\x1b[2K› ' + input); }
function appendInput(text) {
  const cleaned = String(text || '').replace(/\\u001b\\[[0-9;]*[A-Za-z]/g, '');
  for (const ch of cleaned) {
    if (ch === '\\r' || ch === '\\n') {
      process.stdout.write('\\r\\nSUBMITTED:' + input + '\\r\\n› ');
      input = '';
    } else {
      input += ch;
    }
  }
}
process.stdin.on('data', (chunk) => {
  const data = chunk.toString('utf8');
  if (data.includes('\\u0003')) process.exit(0);
  const re = /\\u001b\\[200~([\\s\\S]*?)\\u001b\\[201~/g;
  let last = 0;
  let match;
  while ((match = re.exec(data))) {
    appendInput(data.slice(last, match.index));
    input += '[Image #' + (++imageCount) + ']';
    last = match.index + match[0].length;
  }
  appendInput(data.slice(last));
  redraw();
});
setInterval(() => {}, 60000);
`, 'utf8');
    fs.chmodSync(runner, 0o755);

    try {
      const sid = await createSession(page, runner, [], { cols: 100, rows: 20 });
      await waitForTerminalOutput(page, 'CODEX_STAGED_IMAGE_READY', { sessionId: sid });
      await page.evaluate((sessionId) => {
        const s = window._ctmState.sessions.get(sessionId);
        s.meta = { ...(s.meta || {}), agentType: 'codex', cmd: '/opt/homebrew/bin/codex' };
        window.__terminalForwardedInputText = [];
        if (typeof window._forwardTerminalInput === 'function' && !window._forwardTerminalInput.__ctmCaptureWrapped) {
          const original = window._forwardTerminalInput;
          const wrapped = function(id, text, opts) {
            window.__terminalForwardedInputText.push(String(text || ''));
            return original.call(this, id, text, opts);
          };
          wrapped.__ctmCaptureWrapped = true;
          wrapped.__ctmCaptureOriginal = original;
          window._forwardTerminalInput = wrapped;
        }
      }, sid);

      const target = page.locator(`[id="term-${sid}"] .xterm-helper-textarea`);
      await target.focus();
      await page.keyboard.type('Explain this screen');
      const pasteResult = await page.evaluate((sessionId) => {
        const el = document.querySelector(`[id="term-${sessionId}"] .xterm-helper-textarea`) ||
          document.querySelector(`[id="term-${sessionId}"]`);
        const dt = new DataTransfer();
        dt.items.add(new File([Uint8Array.from(atob('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/p9sAAAAASUVORK5CYII='), c => c.charCodeAt(0))], 'clipboard.png', { type: 'image/png' }));
        const event = new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true });
        el.dispatchEvent(event);
        return { defaultPrevented: event.defaultPrevented };
      }, sid);

      expect(pasteResult.defaultPrevented).toBe(true);
      await expect.poll(() => uploadCount()).toBe(1);
      await expect(page.locator(`#tray-chip-region .terminal-attachment-chip`)).toHaveCount(1);
      // The typed-input hold ends at the provider write and is
      // never widened to 'ready', so text typed before the server wrote the token lands ahead of it. Type after the token.
      await expect(page.locator(`#tray-chip-region .terminal-attachment-chip`)).toHaveAttribute('data-status', 'attached');
      await page.keyboard.type(' while editing');
      const beforeSubmitInputs = await page.evaluate(() => window.__terminalForwardedInputText || []);
      expect(beforeSubmitInputs.some(input => String(input).includes('\u001b[200~'))).toBe(false);
      await expect.poll(async () => page.evaluate((sessionId) => {
        const s = window._ctmState.sessions.get(sessionId);
        return String(s?._terminalInputDraft?.text || '');
      }, sid)).toBe('Explain this screen while editing');
      const beforeSubmitDraft = await page.evaluate((sessionId) => {
        const s = window._ctmState.sessions.get(sessionId);
        return String(s?._terminalInputDraft?.text || '');
      }, sid);
      expect(beforeSubmitDraft).not.toContain('/tmp/terminal-paste-test-1.png');

      await page.keyboard.press('Enter');
      await waitForTerminalOutput(page, 'SUBMITTED:Explain this screen[Image #1] while editing', { sessionId: sid });
      const afterSubmitInputs = await page.evaluate(() => window.__terminalForwardedInputText || []);
      expect(afterSubmitInputs.filter(input => String(input).includes('\u001b[200~'))).toHaveLength(0);
      expect(afterSubmitInputs.filter(input => input === '\r')).toHaveLength(1);
      await expect(page.locator(`#tray-chip-region .terminal-attachment-chip`)).toHaveCount(0);
      await expect.poll(() => imageRefs.length).toBe(1);
      expect(imageRefs[0].promptText).toBe('Explain this screen[Image #1] while editing');
    } finally {
      try { fs.unlinkSync(runner); } catch {}
    }
  });

  test('Codex image that is never acknowledged fails without blocking text submission or leaving a thumbnail', async ({ page }) => {
    test.setTimeout(120000);

    const uploadCount = await installTerminalImageUploadStub(page);
    const deleteCalls = [];
    page.on('request', (request) => {
      const pathname = new URL(request.url()).pathname;
      if (request.method() === 'DELETE' && /\/image-drafts\/[^/]+$/.test(pathname)) {
        deleteCalls.push(request.url());
      }
    });
    await openCTM(page);

    const runner = path.join(os.tmpdir(), `ctm-codex-image-timeout-${process.pid}-${Date.now()}.js`);
    fs.writeFileSync(runner, `#!/usr/bin/env node
'use strict';
process.stdout.write('CODEX_IMAGE_TIMEOUT_READY\\r\\n› ');
if (process.stdin.isTTY) process.stdin.setRawMode(true);
process.stdin.resume();
let input = '';
process.stdin.on('data', (chunk) => {
  const data = chunk.toString('utf8');
  if (data.includes('\\u0003')) process.exit(0);
  const withoutPastes = data.replace(/\\u001b\\[200~[\\s\\S]*?\\u001b\\[201~/g, () => {
    process.stdout.write('\\r\\nPATH_RECEIVED_WITHOUT_ACK\\r\\n› ' + input);
    return '';
  });
  for (const ch of withoutPastes) {
    if (ch === '\\r' || ch === '\\n') {
      process.stdout.write('\\r\\nSUBMITTED:' + input + '\\r\\n› ');
      input = '';
    } else if (ch >= ' ') {
      input += ch;
      process.stdout.write('\\r\\nCOMPOSER:' + input + '\\r\\n› ');
    }
  }
});
setInterval(() => {}, 60000);
`, 'utf8');
    fs.chmodSync(runner, 0o755);

    try {
      const sid = await createSession(page, runner, [], { cols: 100, rows: 20 });
      await waitForTerminalOutput(page, 'CODEX_IMAGE_TIMEOUT_READY', { sessionId: sid });
      await page.evaluate((sessionId) => {
        const s = window._ctmState.sessions.get(sessionId);
        s.meta = { ...(s.meta || {}), agentType: 'codex', cmd: '/opt/homebrew/bin/codex' };
        s._working = false;
        window.CTM_TERMINAL_PROVIDER_IMAGE_ACK_MS = 250;
        window.__terminalForwardedInputText = [];
        const original = window._forwardTerminalInput;
        window._forwardTerminalInput = function(id, text, opts) {
          window.__terminalForwardedInputText.push(String(text || ''));
          return original.call(this, id, text, opts);
        };
      }, sid);

      const target = page.locator(`[id="term-${sid}"] .xterm-helper-textarea`);
      await target.focus();
      await page.keyboard.type('Do not submit');
      await page.evaluate((sessionId) => {
        const target = document.querySelector(`[id="term-${sessionId}"] .xterm-helper-textarea`);
        const dt = new DataTransfer();
        dt.items.add(new File([Uint8Array.from(atob('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/p9sAAAAASUVORK5CYII='), c => c.charCodeAt(0))], 'timeout.png', { type: 'image/png' }));
        target.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }));
      }, sid);
      await expect(page.locator(`#tray-chip-region .terminal-attachment-chip`)).toHaveCount(1);

      await waitForTerminalOutput(page, 'PATH_RECEIVED_WITHOUT_ACK', { sessionId: sid });
      // No 'unconfirmed' tier under the reconciler. An image the provider never echoes is retried
      // once by the server and then ends 'failed'; the failed row is discarded when the text is sent.
      await expect.poll(async () => page.evaluate((sessionId) => {
        const s = window._ctmState.sessions.get(sessionId);
        return s?._terminalAttachmentDraft?.attachments?.[0]?.status || '';
      }, sid)).toBe('failed');

      await page.keyboard.press('Enter');

      await waitForTerminalOutput(page, 'SUBMITTED:Do not submit', { sessionId: sid });
      await expect(page.locator(`#tray-chip-region .terminal-attachment-chip`)).toHaveCount(0);
      // Sending discards the failed row, which deletes its server draft exactly once.
      expect(deleteCalls).toHaveLength(1);
      const forwarded = await page.evaluate(() => window.__terminalForwardedInputText || []);
      expect(forwarded.filter(input => input.includes('\u001b[200~'))).toHaveLength(0);
      expect(forwarded.filter(input => input === '\r')).toHaveLength(1);
      expect(uploadCount()).toBe(1);
    } finally {
      try { fs.unlinkSync(runner); } catch {}
    }
  });

  test('terminal native clipboard image shortcut stages an attachment', async ({ page }) => {
    test.setTimeout(120000);

    const uploadCount = await installTerminalImageUploadStub(page);
    const imageRefs = await installSessionImageRefsStub(page, { hold: true });
    await page.context().grantPermissions(['clipboard-read', 'clipboard-write'], { origin: getBaseURL() });
    await openCTM(page);

    const runner = path.join(os.tmpdir(), `ctm-codex-terminal-native-image-paste-${process.pid}-${Date.now()}.js`);
    fs.writeFileSync(runner, `#!/usr/bin/env node
'use strict';
process.stdout.write('TERM_NATIVE_IMAGE_PASTE_READY\\r\\n› ');
if (process.stdin.isTTY) process.stdin.setRawMode(true);
process.stdin.resume();
let imageCount = 0;
let input = '';
function redraw() { process.stdout.write('\\r\\x1b[2K› ' + input); }
function appendInput(text) {
  const cleaned = String(text || '').replace(/\\u001b\\[[0-9;]*[A-Za-z]/g, '');
  for (const ch of cleaned) {
    if (ch === '\\r' || ch === '\\n') {
      process.stdout.write('\\r\\nSUBMITTED:' + input + '\\r\\n› ');
      input = '';
    } else {
      input += ch;
    }
  }
}
process.stdin.on('data', (chunk) => {
  const data = chunk.toString('utf8');
  if (data.includes('\\u0003')) process.exit(0);
  const re = /\\u001b\\[200~([\\s\\S]*?)\\u001b\\[201~/g;
  let last = 0;
  let match;
  while ((match = re.exec(data))) {
    appendInput(data.slice(last, match.index));
    input += '[Image #' + (++imageCount) + ']';
    last = match.index + match[0].length;
  }
  appendInput(data.slice(last));
  redraw();
});
setInterval(() => {}, 60000);
`, 'utf8');
    fs.chmodSync(runner, 0o755);

    try {
      const sid = await createSession(page, runner, [], { cols: 100, rows: 20 });
      await waitForTerminalOutput(page, 'TERM_NATIVE_IMAGE_PASTE_READY', { sessionId: sid });
      await page.evaluate((sessionId) => {
        window.__terminalForwardedInputText = [];
        if (typeof window._forwardTerminalInput === 'function' && !window._forwardTerminalInput.__ctmCaptureWrapped) {
          const original = window._forwardTerminalInput;
          const wrapped = function(id, text, opts) {
            window.__terminalForwardedInputText.push(String(text || ''));
            return original.call(this, id, text, opts);
          };
          wrapped.__ctmCaptureWrapped = true;
          wrapped.__ctmCaptureOriginal = original;
          window._forwardTerminalInput = wrapped;
        }
      }, sid);
      await expect.poll(async () => page.evaluate((sessionId) => {
        const s = window._ctmState.sessions.get(sessionId);
        return _clientAgentTypeForSession(s);
      }, sid)).toBe('codex');

      await page.evaluate(async () => {
        const canvas = document.createElement('canvas');
        canvas.width = 220;
        canvas.height = 120;
        const ctx = canvas.getContext('2d');
        ctx.fillStyle = '#ffffff';
        ctx.fillRect(0, 0, canvas.width, canvas.height);
        ctx.fillStyle = '#2563eb';
        ctx.fillRect(20, 20, 180, 80);
        ctx.fillStyle = '#ffffff';
        ctx.font = 'bold 24px sans-serif';
        ctx.fillText('CTM PASTE', 42, 70);
        const blob = await new Promise(resolve => canvas.toBlob(resolve, 'image/png'));
        await navigator.clipboard.write([new ClipboardItem({ 'image/png': blob })]);
      });

      await page.locator(`[id="term-${sid}"] .xterm-screen`).click({ position: { x: 20, y: 40 } });
      const pasteShortcut = process.platform === 'darwin' ? 'Meta+V' : 'Control+V';
      await page.keyboard.press(pasteShortcut);

      await expect(page.locator(`#tray-chip-region .terminal-attachment-chip`)).toHaveCount(1);
      // Only uploading / not-yet-written attaching drafts defer typed bytes; text typed while the
      // draft is still 'ready' reaches the PTY before the server-written token, so type after the token landed.
      await expect(page.locator(`#tray-chip-region .terminal-attachment-chip`)).toHaveAttribute('data-status', 'attached');
      await page.keyboard.type(' Fast submit', { delay: 1 });
      await expect.poll(async () => page.evaluate((sessionId) => {
        const s = window._ctmState.sessions.get(sessionId);
        const draft = s?._terminalInputDraft;
        return {
          agentType: _clientAgentTypeForSession(s),
          text: String(draft?.text || ''),
          attachments: Array.isArray(s?._terminalAttachmentDraft?.attachments) ? s._terminalAttachmentDraft.attachments.length : 0,
        };
      }, sid)).toEqual({
        agentType: 'codex',
        text: ' Fast submit',
        attachments: 1,
      });
      await page.keyboard.press('Enter');
      await expect.poll(() => imageRefs.length).toBe(1);
      expect(await getTerminalText(page, sid)).not.toContain('SUBMITTED:[Image #1] Fast submit');
      imageRefs.release();
      await waitForTerminalOutput(page, 'SUBMITTED:[Image #1] Fast submit', { sessionId: sid });
      await expect.poll(() => uploadCount()).toBe(1);
      await expect.poll(async () => {
        const inputs = await page.evaluate(() => window.__terminalForwardedInputText || []);
        return inputs.filter(input => String(input || '').includes('\u001b[200~')).length;
      }).toBe(0);
      const forwarded = await page.evaluate(() => {
        const inputs = window.__terminalForwardedInputText || [];
        return inputs.find(input => String(input || '').includes('\u001b[200~')) || '';
      });
      const allForwarded = await page.evaluate(() => (window.__terminalForwardedInputText || []).join(''));
      const text = await getTerminalText(page, sid);
      expect(forwarded).toBe('');
      expect(forwarded).not.toContain('Attached image');
      expect(forwarded).not.toContain('data:image');
      expect(allForwarded).not.toContain('[Attached image:');
      expect(text).toContain('[Image #1]');
      expect(text).not.toContain('/tmp/terminal-paste-test-1.png');
      expect(text).not.toContain('data:image');
      await expect.poll(() => imageRefs.length).toBe(1);
      expect(imageRefs[0].sessionId).toBe(sid);
      expect(imageRefs[0].submissionId).toMatch(/^submit_/);
      expect(imageRefs[0].submittedAt).toEqual(expect.any(Number));
      expect(imageRefs[0].promptText).toBe('[Image #1] Fast submit');
      expect(imageRefs[0].images).toEqual([
        expect.objectContaining({
          attachmentId: expect.stringMatching(/^[0-9a-f-]{36}$/),
          revision: 1,
          label: '[Image #1]',
        }),
      ]);

      await page.keyboard.type(' Second submit', { delay: 1 });
      await page.keyboard.press('Enter');
      await waitForTerminalOutput(page, 'SUBMITTED: Second submit', { sessionId: sid });
      const secondMetadataInputs = await page.evaluate(() =>
        (window.__terminalForwardedInputText || []).filter(input => String(input || '').includes('[Attached image:'))
      );
      expect(secondMetadataInputs.length).toBe(0);
      expect(imageRefs.length).toBe(1);
    } finally {
      try { fs.unlinkSync(runner); } catch {}
    }
  });

  test('Claude terminal image submit keeps CTM metadata out of the live PTY input', async ({ page }) => {
    test.setTimeout(120000);

    const uploadCount = await installTerminalImageUploadStub(page);
    const imageRefs = await installSessionImageRefsStub(page);
    await openCTM(page);

    const runner = path.join(os.tmpdir(), `ctm-claude-image-submit-metadata-${process.pid}-${Date.now()}.js`);
    fs.writeFileSync(runner, `#!/usr/bin/env node
'use strict';
process.stdout.write('CLAUDE_IMAGE_METADATA_READY\\r\\n❯ ');
if (process.stdin.isTTY) process.stdin.setRawMode(true);
process.stdin.resume();
let imageCount = 0;
let input = '';
function redraw() { process.stdout.write('\\r\\x1b[2K❯ ' + input); }
function appendInput(text) {
  const cleaned = String(text || '').replace(/\\u001b\\[[0-9;]*[A-Za-z]/g, '');
  for (const ch of cleaned) {
    if (ch === '\\r' || ch === '\\n') {
      process.stdout.write('\\r\\nSUBMITTED:' + input + '\\r\\n❯ ');
      input = '';
    } else {
      input += ch;
    }
  }
}
process.stdin.on('data', (chunk) => {
  const data = chunk.toString('utf8');
  if (data.includes('\\u0003')) process.exit(0);
  const re = /\\u001b\\[200~([\\s\\S]*?)\\u001b\\[201~/g;
  let last = 0;
  let match;
  while ((match = re.exec(data))) {
    appendInput(data.slice(last, match.index));
    input += '[Image #' + (++imageCount) + ']';
    last = match.index + match[0].length;
  }
  appendInput(data.slice(last));
  redraw();
});
setInterval(() => {}, 60000);
`, 'utf8');
    fs.chmodSync(runner, 0o755);

    try {
      const sid = await createSession(page, runner, [], { cols: 100, rows: 20 });
      await waitForTerminalOutput(page, 'CLAUDE_IMAGE_METADATA_READY', { sessionId: sid });
      await page.evaluate((sessionId) => {
        const s = window._ctmState.sessions.get(sessionId);
        s.meta = { ...(s.meta || {}), agentType: 'claude', cmd: '/opt/homebrew/bin/claude' };
        window.__terminalForwardedInputText = [];
        if (typeof window._forwardTerminalInput === 'function' && !window._forwardTerminalInput.__ctmCaptureWrapped) {
          const original = window._forwardTerminalInput;
          const wrapped = function(id, text, opts) {
            window.__terminalForwardedInputText.push(String(text || ''));
            return original.call(this, id, text, opts);
          };
          wrapped.__ctmCaptureWrapped = true;
          wrapped.__ctmCaptureOriginal = original;
          window._forwardTerminalInput = wrapped;
        }
      }, sid);

      await page.locator(`[id="term-${sid}"] .xterm-screen`).click({ position: { x: 20, y: 40 } });
      const pasteResult = await page.evaluate((sessionId) => {
        const target = document.querySelector(`[id="term-${sessionId}"] .xterm-helper-textarea`) ||
          document.querySelector(`[id="term-${sessionId}"]`);
        const dt = new DataTransfer();
        dt.items.add(new File([Uint8Array.from(atob('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/p9sAAAAASUVORK5CYII='), c => c.charCodeAt(0))], 'claude-clipboard.png', { type: 'image/png' }));
        const event = new ClipboardEvent('paste', {
          clipboardData: dt,
          bubbles: true,
          cancelable: true,
        });
        const dispatched = target.dispatchEvent(event);
        return { dispatched, defaultPrevented: event.defaultPrevented };
      }, sid);

      expect(pasteResult.defaultPrevented).toBe(true);
      await expect.poll(() => uploadCount()).toBe(1);
      await waitForTerminalOutput(page, '[Image #1]', { sessionId: sid });
      let text = await getTerminalText(page, sid);
      expect(text).toContain('[Image #1]');
      expect(text).not.toContain('/tmp/terminal-paste-test-1.png');
      expect(text).not.toContain('Attached image');

      await page.keyboard.type(' Describe this', { delay: 1 });
      await page.keyboard.press('Enter');
      await waitForTerminalOutput(page, 'SUBMITTED:[Image #1] Describe this', { sessionId: sid });

      const forwarded = await page.evaluate(() => window.__terminalForwardedInputText || []);
      const bracketPaste = forwarded.find(input => String(input || '').includes('\u001b[200~')) || '';
      const sentText = forwarded.join('');
      text = await getTerminalText(page, sid);
      expect(bracketPaste).toBe('');
      expect(sentText).not.toContain('[Attached image:');
      expect(text).not.toContain('/tmp/terminal-paste-test-1.png');
      expect(text).not.toContain('data:image');
      await expect.poll(() => imageRefs.length).toBe(1);
      expect(imageRefs[0].sessionId).toBe(sid);
      expect(imageRefs[0].submissionId).toMatch(/^submit_/);
      expect(imageRefs[0].promptText).toContain('[Image #1]');
      expect(imageRefs[0].promptText).toContain('Describe this');
      expect(imageRefs[0].images).toEqual([
        expect.objectContaining({
          attachmentId: expect.stringMatching(/^[0-9a-f-]{36}$/),
          revision: 1,
          label: '[Image #1]',
        }),
      ]);
    } finally {
      try { fs.unlinkSync(runner); } catch {}
    }
  });

  test('terminal image reference text paste collapses paths into compact tokens', async ({ page }) => {
    test.setTimeout(45000);

    await openCTM(page);

    // Identity is pinned by the runner NAME (the server's detectAgentType, which onSessionsList re-asserts over
    // any client-side meta), so it stays 'codex' even if the client rebuilds the session.
    const runner = path.join(os.tmpdir(), `ctm-codex-terminal-image-reference-text-paste-${process.pid}-${Date.now()}.js`);
    fs.writeFileSync(runner, `#!/usr/bin/env node
'use strict';
process.stdout.write('TERM_IMAGE_REFERENCE_TEXT_READY\\r\\n› ');
if (process.stdin.isTTY) process.stdin.setRawMode(true);
process.stdin.resume();
let imageCount = 0;
let input = '';
function redraw() { process.stdout.write('\\r\\x1b[2K› ' + input); }
function appendVisible(text) { input += String(text || '').replace(/\\u001b\\[[0-9;]*[A-Za-z]/g, '').replace(/[\\r\\n]/g, ''); }
process.stdin.on('data', (chunk) => {
  const data = chunk.toString('utf8');
  if (data.includes('\\u0003')) process.exit(0);
  const re = /\\u001b\\[200~([\\s\\S]*?)\\u001b\\[201~/g;
  let last = 0;
  let match;
  while ((match = re.exec(data))) {
    appendVisible(data.slice(last, match.index));
    input += '[Image #' + (++imageCount) + ']';
    last = match.index + match[0].length;
  }
  appendVisible(data.slice(last));
  redraw();
});
setInterval(() => {}, 60000);
`, 'utf8');
    fs.chmodSync(runner, 0o755);

    try {
      const sid = await createSession(page, runner, [], { cols: 120, rows: 20 });
      await waitForTerminalOutput(page, 'TERM_IMAGE_REFERENCE_TEXT_READY', { sessionId: sid });
      await expect.poll(async () => page.evaluate((sessionId) => {
        const s = window._ctmState.sessions.get(sessionId);
        return _clientAgentTypeForSession(s);
      }, sid)).toBe('codex');
      await page.evaluate((sessionId) => {
        window.__terminalForwardedInputText = [];
        if (typeof window._forwardTerminalInput === 'function' && !window._forwardTerminalInput.__ctmCaptureWrapped) {
          const original = window._forwardTerminalInput;
          const wrapped = function(id, text, opts) {
            window.__terminalForwardedInputText.push(String(text || ''));
            return original.call(this, id, text, opts);
          };
          wrapped.__ctmCaptureWrapped = true;
          wrapped.__ctmCaptureOriginal = original;
          window._forwardTerminalInput = wrapped;
        }
      }, sid);

      await page.locator(`[id="term-${sid}"] .xterm-screen`).click({ position: { x: 20, y: 40 } });
      const duplicatePathPaste = await page.evaluate((sessionId) => {
        const target = document.querySelector(`[id="term-${sessionId}"] .xterm-helper-textarea`) ||
          document.querySelector(`[id="term-${sessionId}"]`);
        const imagePath = '/Users/example/Pictures/ctm-fixtures/fdb2391f832fc14c0a33cec73d3cf169.png';
        const dt = new DataTransfer();
        dt.setData('text/plain', `can you see this image? [Image #1: "${imagePath}"] [Image #2: "${imagePath}"]`);
        const event = new ClipboardEvent('paste', {
          clipboardData: dt,
          bubbles: true,
          cancelable: true,
        });
        const dispatched = target.dispatchEvent(event);
        return { dispatched, defaultPrevented: event.defaultPrevented };
      }, sid);
      expect(duplicatePathPaste.defaultPrevented).toBe(true);
      await waitForTerminalOutput(page, 'can you see this image?', { sessionId: sid });
      await expect(page.locator(`#tray-chip-region .terminal-attachment-chip`)).toHaveCount(1);
      await expect.poll(async () => {
        const inputs = await page.evaluate(() => window.__terminalForwardedInputText || []);
        return inputs.join('\\n');
      }).not.toContain('/Users/example/Pictures/ctm-fixtures/fdb2391f832fc14c0a33cec73d3cf169.png');

      let text = await getTerminalText(page, sid);
      expect(text).toContain('can you see this image?');
      expect(text).toContain('[Image #1]');
      expect(text).not.toContain('fdb2391f832fc14c0a33cec73d3cf169.png');
      expect(text).not.toContain('[Image #1:');
      expect(text).not.toContain('[Image #2]');

      await page.keyboard.press('Enter');
      // Wait for the sent chip gone: the submit finalizes asynchronously (pre-submit wait, freeze, completion).
      await expect(page.locator(`#tray-chip-region .terminal-attachment-chip`)).toHaveCount(0);
      await expect.poll(async () => {
        const inputs = await page.evaluate(() => window.__terminalForwardedInputText || []);
        return inputs.join('\\n');
      }).not.toContain('/Users/example/Pictures/ctm-fixtures/fdb2391f832fc14c0a33cec73d3cf169.png');

      const apiUrlPaste = await page.evaluate((sessionId) => {
        const target = document.querySelector(`[id="term-${sessionId}"] .xterm-helper-textarea`) ||
          document.querySelector(`[id="term-${sessionId}"]`);
        const dt = new DataTransfer();
        dt.setData('text/plain', '/api/images/file/ctm-reference-paste.png');
        dt.setData('text/html', '<img src="/api/images/file/ctm-reference-paste.png" alt="clipboard">');
        const event = new ClipboardEvent('paste', {
          clipboardData: dt,
          bubbles: true,
          cancelable: true,
        });
        const dispatched = target.dispatchEvent(event);
        return { dispatched, defaultPrevented: event.defaultPrevented };
      }, sid);
      expect(apiUrlPaste.defaultPrevented).toBe(true);
      await expect(page.locator(`#tray-chip-region .terminal-attachment-chip`)).toHaveCount(1);
      await expect(page.locator(`#tray-chip-region .terminal-attachment-chip`)).toHaveAttribute('data-status', 'failed');
      text = await getTerminalText(page, sid);
      expect(text).not.toContain('/api/images/file/ctm-reference-paste.png');
    } finally {
      try { fs.unlinkSync(runner); } catch {}
    }
  });

  test('Codex terminal preserves long Markdown prompt paste with image links', async ({ page }) => {
    test.setTimeout(45000);

    await openCTM(page);

    const runner = path.join(os.tmpdir(), `ctm-codex-markdown-image-paste-${process.pid}-${Date.now()}.js`);
    fs.writeFileSync(runner, `#!/usr/bin/env node
'use strict';
process.stdout.write('CODEX_MARKDOWN_IMAGE_PASTE_READY\\r\\n› ');
if (process.stdin.isTTY) process.stdin.setRawMode(true);
process.stdin.resume();
let input = '';
function appendInput(text) {
  const cleaned = String(text || '')
    .replace(/\\u001b\\[200~/g, '')
    .replace(/\\u001b\\[201~/g, '')
    .replace(/\\u001b\\[[0-9;?]*[A-Za-z]/g, '');
  input += cleaned.replace(/\\r/g, '\\n');
}
process.stdin.on('data', (chunk) => {
  const data = chunk.toString('utf8');
  if (data.includes('\\u0003')) process.exit(0);
  appendInput(data);
  process.stdout.write('\\r\\nCAPTURED:' + input.replace(/\\n/g, '<LF>') + '\\r\\n› ');
});
setInterval(() => {}, 60000);
`, 'utf8');
    fs.chmodSync(runner, 0o755);

    const pastedPrompt = `$ux-design $web-dev-ux let's review the onboarding flow. New users land on an empty workspace and the first-run tips are easy to miss. What should the empty state say? How do we guide them to their first task? Let's discuss the copy. Don't take any actions yet.

A couple of details to keep in mind:
1. First-run tips: shown once per workspace
2. Empty state: shown until the first task exists

![aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.png](/Users/example-test/sample/images/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.png)

![bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb.png](/Users/example-test/sample/images/bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb.png)`;

    try {
      const sid = await createSession(page, runner, [], { cols: 140, rows: 24 });
      await waitForTerminalOutput(page, 'CODEX_MARKDOWN_IMAGE_PASTE_READY', { sessionId: sid });
      await page.evaluate((sessionId) => {
        const s = window._ctmState.sessions.get(sessionId);
        s.meta = { ...(s.meta || {}), agentType: 'codex', cmd: '/opt/homebrew/bin/codex' };
        window.__terminalForwardedInputText = [];
        if (typeof window._forwardTerminalInput === 'function' && !window._forwardTerminalInput.__ctmCaptureWrapped) {
          const original = window._forwardTerminalInput;
          const wrapped = function(id, text, opts) {
            window.__terminalForwardedInputText.push(String(text || ''));
            return original.call(this, id, text, opts);
          };
          wrapped.__ctmCaptureWrapped = true;
          wrapped.__ctmCaptureOriginal = original;
          window._forwardTerminalInput = wrapped;
        }
      }, sid);

      await page.locator(`[id="term-${sid}"] .xterm-screen`).click({ position: { x: 20, y: 40 } });
      const pasteResult = await page.evaluate(({ sessionId, text }) => {
        const target = document.querySelector(`[id="term-${sessionId}"] .xterm-helper-textarea`) ||
          document.querySelector(`[id="term-${sessionId}"]`);
        const dt = new DataTransfer();
        dt.setData('text/plain', text);
        const event = new ClipboardEvent('paste', {
          clipboardData: dt,
          bubbles: true,
          cancelable: true,
        });
        const dispatched = target.dispatchEvent(event);
        return { dispatched, defaultPrevented: event.defaultPrevented };
      }, { sessionId: sid, text: pastedPrompt });

      expect(pasteResult.defaultPrevented, JSON.stringify(pasteResult)).toBe(false);
      await expect.poll(async () => {
        const inputs = await page.evaluate(() => (window.__terminalForwardedInputText || []).join(''));
        return inputs;
      }).toContain('bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb.png)');

      const forwarded = await page.evaluate(() => (window.__terminalForwardedInputText || []).join(''));
      expect(forwarded).toContain('$ux-design $web-dev-ux');
      expect(forwarded).toContain('1. Coding agents: ExampleA, ExampleB, ExampleC');
      expect(forwarded).toContain('![aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.png](/Users/example-test/sample/images/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.png)');
      expect(forwarded).toContain('![bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb.png](/Users/example-test/sample/images/bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb.png)');
      expect(forwarded).not.toContain('[Image #1]');
      expect(forwarded).not.toContain('[Attached image:');

      await waitForTerminalOutput(page, 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb.png)', { sessionId: sid });
      const text = await getTerminalText(page, sid);
      expect(text).toContain('CAPTURED:$ux-design $web-dev-ux');
      expect(text.replace(/\s+/g, '')).toContain('bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb.png)');
      expect(text).not.toContain('[Image #1]');
    } finally {
      try { fs.unlinkSync(runner); } catch {}
    }
  });

  test('terminal image paste accepts clipboard files identified by filename', async ({ page }) => {
    test.setTimeout(45000);

    const uploadCount = await installTerminalImageUploadStub(page);
    await openCTM(page);

    const runner = path.join(os.tmpdir(), `ctm-codex-terminal-image-empty-mime-paste-${process.pid}-${Date.now()}.js`);
    fs.writeFileSync(runner, `#!/usr/bin/env node
'use strict';
process.stdout.write('TERM_EMPTY_MIME_IMAGE_READY\\r\\n› ');
if (process.stdin.isTTY) process.stdin.setRawMode(true);
process.stdin.resume();
let imageCount = 0;
let input = '';
function redraw() { process.stdout.write('\\r\\x1b[2K› ' + input); }
function appendVisible(text) { input += String(text || '').replace(/\\u001b\\[[0-9;]*[A-Za-z]/g, '').replace(/[\\r\\n]/g, ''); }
process.stdin.on('data', (chunk) => {
  const data = chunk.toString('utf8');
  if (data.includes('\\u0003')) process.exit(0);
  const re = /\\u001b\\[200~([\\s\\S]*?)\\u001b\\[201~/g;
  let last = 0;
  let match;
  while ((match = re.exec(data))) {
    appendVisible(data.slice(last, match.index));
    input += '[Image #' + (++imageCount) + ']';
    last = match.index + match[0].length;
  }
  appendVisible(data.slice(last));
  redraw();
});
setInterval(() => {}, 60000);
`, 'utf8');
    fs.chmodSync(runner, 0o755);

    try {
      const sid = await createSession(page, runner, [], { cols: 100, rows: 20 });
      await waitForTerminalOutput(page, 'TERM_EMPTY_MIME_IMAGE_READY', { sessionId: sid });
      await page.evaluate((sessionId) => {
        const s = window._ctmState.sessions.get(sessionId);
        s.meta = { ...(s.meta || {}), agentType: 'codex', cmd: '/opt/homebrew/bin/codex' };
      }, sid);

      await page.locator(`[id="term-${sid}"] .xterm-screen`).click({ position: { x: 20, y: 40 } });
      const pasteResult = await page.evaluate((sessionId) => {
        const target = document.querySelector(`[id="term-${sessionId}"] .xterm-helper-textarea`) ||
          document.querySelector(`[id="term-${sessionId}"]`);
        const dt = new DataTransfer();
        dt.items.add(new File([Uint8Array.from(atob('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/p9sAAAAASUVORK5CYII='), c => c.charCodeAt(0))], 'macos-screenshot.png', { type: '' }));
        const event = new ClipboardEvent('paste', {
          clipboardData: dt,
          bubbles: true,
          cancelable: true,
        });
        const dispatched = target.dispatchEvent(event);
        return {
          dispatched,
          defaultPrevented: event.defaultPrevented,
          itemTypes: Array.from(dt.items).map(item => item.type),
          fileTypes: Array.from(dt.files).map(file => file.type),
        };
      }, sid);

      expect(pasteResult.defaultPrevented, JSON.stringify(pasteResult)).toBe(true);
      await expect.poll(() => uploadCount()).toBe(1);
      await expect(page.locator(`#tray-chip-region .terminal-attachment-chip`)).toHaveCount(1);
      // The server-side reconciler writes the provider token asynchronously, and picks the
      // provider from the session command (the runner file name says codex), so wait for the token.
      await waitForTerminalOutput(page, '[Image #1]', { sessionId: sid });
      let text = await getTerminalText(page, sid);
      expect(text).toContain('[Image #1]');
      expect(text).not.toContain('macos-screenshot.png');
      expect(text).not.toContain('/tmp/terminal-paste-test-1.png');
      expect(uploadCount.uploads[0].contentType).toBe('image/png');
      await page.keyboard.press('Enter');
      await waitForTerminalOutput(page, '[Image #1]', { sessionId: sid });
      text = await getTerminalText(page, sid);
      expect(text).toContain('[Image #1]');
    } finally {
      try { fs.unlinkSync(runner); } catch {}
    }
  });

  test('terminal image paste downsamples oversized screenshots before upload', async ({ page }) => {
    test.setTimeout(120000);

    const uploadCount = await installTerminalImageUploadStub(page);
    await openCTM(page);

    const runner = path.join(os.tmpdir(), `ctm-large-image-paste-${process.pid}-${Date.now()}.js`);
    fs.writeFileSync(runner, `#!/usr/bin/env node
'use strict';
process.stdout.write('LARGE_IMAGE_READY\\r\\n> ');
if (process.stdin.isTTY) process.stdin.setRawMode(true);
process.stdin.resume();
process.stdin.on('data', (chunk) => {
  const data = chunk.toString('utf8');
  if (data === '\\u0003') process.exit(0);
  process.stdout.write('\\r\\nDATA:' + data.replace(/\\r/g, '<CR>').replace(/\\n/g, '<LF>') + '\\r\\n> ');
});
setInterval(() => {}, 60000);
`, 'utf8');
    fs.chmodSync(runner, 0o755);

    try {
      const sid = await createSession(page, runner, [], { cols: 100, rows: 20 });
      await waitForTerminalOutput(page, 'LARGE_IMAGE_READY', { sessionId: sid });

      await page.evaluate((sessionId) => {
        const target = document.querySelector(`[id="term-${sessionId}"] .xterm-helper-textarea`) ||
          document.querySelector(`[id="term-${sessionId}"]`);
        if (target && typeof target.focus === 'function') target.focus();
      }, sid);
      const pasteResult = await page.evaluate(async (sessionId) => {
        const target = document.querySelector(`[id="term-${sessionId}"] .xterm-helper-textarea`) ||
          document.querySelector(`[id="term-${sessionId}"]`);
        const canvas = document.createElement('canvas');
        canvas.width = 2884;
        canvas.height = 524;
        const ctx = canvas.getContext('2d');
        ctx.fillStyle = '#ffffff';
        ctx.fillRect(0, 0, canvas.width, canvas.height);
        ctx.fillStyle = '#111827';
        ctx.font = 'bold 96px sans-serif';
        ctx.fillText('CTM LARGE IMAGE', 120, 280);
        const blob = await new Promise(resolve => canvas.toBlob(resolve, 'image/png'));
        const dt = new DataTransfer();
        dt.items.add(new File([blob], 'large-screenshot.png', { type: 'image/png' }));
        const event = new ClipboardEvent('paste', {
          clipboardData: dt,
          bubbles: true,
          cancelable: true,
        });
        const dispatched = target.dispatchEvent(event);
        return { dispatched, defaultPrevented: event.defaultPrevented };
      }, sid);

      expect(pasteResult.defaultPrevented).toBe(true);
      await expect.poll(() => uploadCount()).toBe(1);
      expect(uploadCount.uploads[0].dimensions).toMatchObject({ width: 1568, height: 285 });
      expect(['png', 'webp']).toContain(uploadCount.uploads[0].dimensions.type);
      expect(uploadCount.uploads[0].bytes).toBeLessThan(8 * 1024 * 1024);
      await waitForTerminalOutput(page, '[Image #1]', { sessionId: sid });
    } finally {
      try { fs.unlinkSync(runner); } catch {}
    }
  });

  test('Claude terminal image paste uploads a real provider-safe file before path handoff', async ({ page }) => {
    test.setTimeout(120000);

    const uploadCount = await installTerminalImageUploadStub(page);
    await openCTM(page);

    const runner = path.join(os.tmpdir(), `ctm-claude-real-image-upload-${process.pid}-${Date.now()}.js`);
    fs.writeFileSync(runner, `#!/usr/bin/env node
'use strict';
process.stdout.write('CLAUDE_REAL_IMAGE_UPLOAD_READY\\r\\n❯ ');
if (process.stdin.isTTY) process.stdin.setRawMode(true);
process.stdin.resume();
let imageCount = 0;
let input = '';
function redraw() { process.stdout.write('\\r\\x1b[2K❯ ' + input); }
function appendInput(text) {
  const cleaned = String(text || '').replace(/\\u001b\\[[0-9;]*[A-Za-z]/g, '');
  for (const ch of cleaned) {
    if (ch === '\\r' || ch === '\\n') {
      process.stdout.write('\\r\\nSUBMITTED:' + input + '\\r\\n❯ ');
      input = '';
    } else {
      input += ch;
    }
  }
}
process.stdin.on('data', (chunk) => {
  const data = chunk.toString('utf8');
  if (data.includes('\\u0003')) process.exit(0);
  const re = /\\u001b\\[200~([\\s\\S]*?)\\u001b\\[201~/g;
  let last = 0;
  let match;
  while ((match = re.exec(data))) {
    appendInput(data.slice(last, match.index));
    input += '[Image #' + (++imageCount) + ']';
    last = match.index + match[0].length;
  }
  appendInput(data.slice(last));
  redraw();
});
setInterval(() => {}, 60000);
`, 'utf8');
    fs.chmodSync(runner, 0o755);

    try {
      const sid = await createSession(page, runner, [], { cols: 100, rows: 20 });
      await waitForTerminalOutput(page, 'CLAUDE_REAL_IMAGE_UPLOAD_READY', { sessionId: sid });
      await page.evaluate((sessionId) => {
        const s = window._ctmState.sessions.get(sessionId);
        s.meta = { ...(s.meta || {}), agentType: 'claude', cmd: '/opt/homebrew/bin/claude' };
        window.__terminalForwardedInputText = [];
        if (typeof window._forwardTerminalInput === 'function' && !window._forwardTerminalInput.__ctmCaptureWrapped) {
          const original = window._forwardTerminalInput;
          const wrapped = function(id, text, opts) {
            window.__terminalForwardedInputText.push(String(text || ''));
            return original.call(this, id, text, opts);
          };
          wrapped.__ctmCaptureWrapped = true;
          wrapped.__ctmCaptureOriginal = original;
          window._forwardTerminalInput = wrapped;
        }
      }, sid);

      await page.evaluate((sessionId) => {
        const target = document.querySelector(`[id="term-${sessionId}"] .xterm-helper-textarea`) ||
          document.querySelector(`[id="term-${sessionId}"]`);
        if (target && typeof target.focus === 'function') target.focus();
      }, sid);
      const pasteResult = await page.evaluate(async (sessionId) => {
        const target = document.querySelector(`[id="term-${sessionId}"] .xterm-helper-textarea`) ||
          document.querySelector(`[id="term-${sessionId}"]`);
        const canvas = document.createElement('canvas');
        canvas.width = 2000;
        canvas.height = 1136;
        const ctx = canvas.getContext('2d');
        ctx.fillStyle = '#0f172a';
        ctx.fillRect(0, 0, canvas.width, canvas.height);
        ctx.fillStyle = '#dbeafe';
        ctx.font = 'bold 96px sans-serif';
        ctx.fillText('CLAUDE IMAGE LIMIT REGRESSION', 120, 280);
        ctx.fillStyle = '#93c5fd';
        ctx.font = '48px sans-serif';
        ctx.fillText('This simulated screenshot starts at exactly 2000px wide.', 120, 380);
        const blob = await new Promise(resolve => canvas.toBlob(resolve, 'image/png'));
        const dt = new DataTransfer();
        dt.items.add(new File([blob], 'claude-exact-limit.png', { type: 'image/png' }));
        const event = new ClipboardEvent('paste', {
          clipboardData: dt,
          bubbles: true,
          cancelable: true,
        });
        const dispatched = target.dispatchEvent(event);
        return { dispatched, defaultPrevented: event.defaultPrevented };
      }, sid);

      expect(pasteResult.defaultPrevented).toBe(true);
      await expect.poll(async () => page.evaluate((sessionId) => {
        const s = window._ctmState.sessions.get(sessionId);
        const attachments = s?._terminalImageAttachments || [];
        return attachments.length === 1 && attachments[0].status === 'attached';
      }, sid)).toBe(true);
      await expect(page.locator(`#tray-chip-region .terminal-attachment-chip`)).toHaveCount(1);
      expect(await page.evaluate(() => (window.__terminalForwardedInputText || [])
        .some(input => String(input || '').includes('\u001b[200~')))).toBe(false);

      // The provider-safe file is proven at the upload boundary, not on the staged draft row:
      // under the staged-attachment contract (`_terminalStagedAttachmentsEnabled`) the row is the
      // server's canonical snapshot (terminal-attachment-draft.js SERVER_PROJECTION_FIELDS), so
      // client-side normalizeForProvider metadata (imageWidth/originalWidth/resizedForProvider)
      // never lands on it -- same assertion shape as "terminal image paste downsamples oversized
      // screenshots before upload" above.
      expect(uploadCount.uploads).toHaveLength(1);
      expect(uploadCount.uploads[0].dimensions).toMatchObject({ width: 1568, height: 891 });
      // 2000x1136 source -> 1568x891 upload: the long edge was clamped to the provider limit.
      expect(uploadCount.uploads[0].dimensions.width).toBeLessThan(2000);
      expect(uploadCount.uploads[0].bytes).toBeLessThan(8 * 1024 * 1024);
      const attachment = await page.evaluate((sessionId) => {
        const s = window._ctmState.sessions.get(sessionId);
        return (s._terminalImageAttachments || [])[0] || null;
      }, sid);
      expect(attachment.path).toBeUndefined();
      await waitForTerminalOutput(page, '[Image #1]', { sessionId: sid });

      await page.keyboard.press('Enter');
      await expect.poll(async () => {
        const inputs = await page.evaluate(() => window.__terminalForwardedInputText || []);
        return inputs.find(input => String(input || '').includes('\u001b[200~')) || '';
      }).toBe('');

      const terminalText = await getTerminalText(page, sid);
      expect(terminalText).toContain('[Image #1]');
      expect(terminalText).not.toContain('/images/');
      expect(terminalText).not.toContain('Attached image');
    } finally {
      try { fs.unlinkSync(runner); } catch {}
    }
  });

  test('non-Codex terminal Ctrl+V reads clipboard images on macOS shortcut path', async ({ page }) => {
    test.setTimeout(45000);

    await installSkillAutocompleteStub(page);
    const uploadCount = await installTerminalImageUploadStub(page);
    await pinClientOsBeforeLoad(page, MACOS_CLIENT);
    await openCTM(page);

    const runner = path.join(os.tmpdir(), `ctm-terminal-ctrl-v-image-paste-${process.pid}-${Date.now()}.js`);
    fs.writeFileSync(runner, `#!/usr/bin/env node
'use strict';
let input = '';
function write(data) { process.stdout.write(data); }
function redraw() { write('\\r\\x1b[2K› ' + input); }
write('TERM_CTRL_V_IMAGE_PASTE_READY\\r\\n› ');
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
      await waitForTerminalOutput(page, 'TERM_CTRL_V_IMAGE_PASTE_READY', { sessionId: sid });
      await page.evaluate((sessionId) => {
        const s = window._ctmState.sessions.get(sessionId);
        // Preserve the actual Shell fixture identity; the Memda coding route is a different transport.
        s.meta = { ...(s.meta || {}), agentType: 'shell', type: 'shell' };
        // Pinned to macOS before load above, so the page's CtmClientPlatform.isMacClient() owns this.
        const imageBytes = Uint8Array.from(atob('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/p9sAAAAASUVORK5CYII='), c => c.charCodeAt(0));
        Object.defineProperty(navigator, 'clipboard', {
          configurable: true,
          value: {
            read: async () => [{
              types: ['image/png'],
              getType: async (type) => new Blob([imageBytes], { type }),
            }],
            readText: async () => '',
          },
        });
      }, sid);

      await page.locator(`[id="term-${sid}"] .xterm-screen`).click({ position: { x: 20, y: 40 } });
      await page.keyboard.press('Control+V');
      await waitForTerminalOutput(page, '[Image #1]', { sessionId: sid });

      const text = await getTerminalText(page, sid);
      const picker = await terminalPickerState(page);
      expect(uploadCount()).toBe(1);
      expect(text).toContain('[Image #1]');
      expect(text).not.toContain('/tmp/terminal-paste-test-1.png');
      expect(text).not.toContain('Attached image');
      expect(text).not.toContain('data:image');
      expect(picker.display).toBe('none');

      // Platform-correct path-paste chord: `_terminalShouldHandlePasteAsPathShortcut` reads the PAGE's
      // client OS (CtmClientPlatform, pinned to MACOS_CLIENT above), so it is Meta+Shift+V on every host.
      await page.keyboard.press('Meta+Shift+V');
      await waitForTerminalOutput(page, '/tmp/terminal-paste-test-2.png', { sessionId: sid });
      // The subject is a PATH, so read logical lines -- a wrap between '[Attached image: ' and
      // the path must not read as two rows (see getTerminalLogicalText).
      const pathText = await getTerminalLogicalText(page, sid);
      expect(uploadCount()).toBe(2);
      expect(pathText).toContain('[Attached image:');
      expect(pathText).toContain('/tmp/terminal-paste-test-2.png');
    } finally {
      try { fs.unlinkSync(runner); } catch {}
    }
  });

  test('non-Codex terminal Ctrl+V reads clipboard images with no platform override (Linux/Windows)', async ({ page }) => {
    test.setTimeout(45000);

    await installSkillAutocompleteStub(page);
    const uploadCount = await installTerminalImageUploadStub(page);
    await openCTM(page);

    const runner = path.join(os.tmpdir(), `ctm-terminal-ctrl-v-image-paste-${process.pid}-${Date.now()}.js`);
    fs.writeFileSync(runner, `#!/usr/bin/env node
'use strict';
let input = '';
function write(data) { process.stdout.write(data); }
function redraw() { write('\\r\\x1b[2K› ' + input); }
write('TERM_CTRL_V_IMAGE_PASTE_READY\\r\\n› ');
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
      await waitForTerminalOutput(page, 'TERM_CTRL_V_IMAGE_PASTE_READY', { sessionId: sid });
      await page.evaluate((sessionId) => {
        const s = window._ctmState.sessions.get(sessionId);
        // Preserve the actual Shell fixture identity; the Memda coding route is a different transport.
        s.meta = { ...(s.meta || {}), agentType: 'shell', type: 'shell' };
        const imageBytes = Uint8Array.from(atob('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/p9sAAAAASUVORK5CYII='), c => c.charCodeAt(0));
        Object.defineProperty(navigator, 'clipboard', {
          configurable: true,
          value: {
            read: async () => [{
              types: ['image/png'],
              getType: async (type) => new Blob([imageBytes], { type }),
            }],
            readText: async () => '',
          },
        });
      }, sid);

      await page.locator(`[id="term-${sid}"] .xterm-screen`).click({ position: { x: 20, y: 40 } });
      await page.keyboard.press('Control+V');
      await waitForTerminalOutput(page, '[Image #1]', { sessionId: sid });

      const text = await getTerminalText(page, sid);
      const picker = await terminalPickerState(page);
      expect(uploadCount()).toBe(1);
      expect(text).toContain('[Image #1]');
      expect(text).not.toContain('/tmp/terminal-paste-test-1.png');
      expect(text).not.toContain('Attached image');
      expect(text).not.toContain('data:image');
      expect(picker.display).toBe('none');

    } finally {
      try { fs.unlinkSync(runner); } catch {}
    }
  });


  test('non-Codex terminal Ctrl+V with a text-only clipboard sends exactly ^V off macOS', async ({ page }) => {
    test.setTimeout(45000);

    await installSkillAutocompleteStub(page);
    await installTerminalImageUploadStub(page);
    await pinClientOsBeforeLoad(page, LINUX_CLIENT);
    await openCTM(page);

    const runner = path.join(os.tmpdir(), `ctm-terminal-ctrl-v-term_ctrl_v_raw-${process.pid}-${Date.now()}.js`);
    fs.writeFileSync(runner, `#!/usr/bin/env node
'use strict';
function write(data) { process.stdout.write(data); }
write('TERM_CTRL_V_RAW_READY\\r\\n');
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
      await waitForTerminalOutput(page, 'TERM_CTRL_V_RAW_READY', { sessionId: sid });
      await page.evaluate((sessionId) => {
        const s = window._ctmState.sessions.get(sessionId);
        s.meta = { ...(s.meta || {}), agentType: 'shell', type: 'shell' };
        // Pinned to Linux before load above, so "off macOS" holds on a Mac host too.
        Object.defineProperty(navigator, 'clipboard', {
          configurable: true,
          value: {
            read: async () => [{
              types: ['text/plain'],
              getType: async (type) => new Blob(['hello'], { type }),
            }],
            readText: async () => 'hello',
          },
        });
      }, sid);

      await page.locator(`[id="term-${sid}"] .xterm-screen`).click({ position: { x: 20, y: 40 } });
      await page.keyboard.press('Control+V');
      await waitForTerminalOutput(page, 'RECV:16', { sessionId: sid });
      const text = await getTerminalText(page, sid);
      expect(text).toContain('RECV:16');
      expect(text).not.toContain('RECV:68656c6c6f');
      expect(text).not.toContain('hello');
    } finally {
      try { fs.unlinkSync(runner); } catch {}
    }
  });

  test('non-Codex terminal Ctrl+V with a text-only clipboard still forwards the text on macOS', async ({ page }) => {
    test.setTimeout(45000);

    await installSkillAutocompleteStub(page);
    await installTerminalImageUploadStub(page);
    await pinClientOsBeforeLoad(page, MACOS_CLIENT);
    await openCTM(page);

    const runner = path.join(os.tmpdir(), `ctm-terminal-ctrl-v-term_ctrl_v_mac-${process.pid}-${Date.now()}.js`);
    fs.writeFileSync(runner, `#!/usr/bin/env node
'use strict';
function write(data) { process.stdout.write(data); }
write('TERM_CTRL_V_MAC_READY\\r\\n');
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
      await waitForTerminalOutput(page, 'TERM_CTRL_V_MAC_READY', { sessionId: sid });
      await page.evaluate((sessionId) => {
        const s = window._ctmState.sessions.get(sessionId);
        s.meta = { ...(s.meta || {}), agentType: 'shell', type: 'shell' };
        // Pinned to macOS before load above, so the page's CtmClientPlatform.isMacClient() owns this.
        Object.defineProperty(navigator, 'clipboard', {
          configurable: true,
          value: {
            read: async () => [{
              types: ['text/plain'],
              getType: async (type) => new Blob(['hello'], { type }),
            }],
            readText: async () => 'hello',
          },
        });
      }, sid);

      await page.locator(`[id="term-${sid}"] .xterm-screen`).click({ position: { x: 20, y: 40 } });
      await page.keyboard.press('Control+V');
      await waitForTerminalOutput(page, 'RECV:68656c6c6f', { sessionId: sid });
      const text = await getTerminalText(page, sid);
      expect(text).not.toContain('RECV:16');
    } finally {
      try { fs.unlinkSync(runner); } catch {}
    }
  });

  test('non-Codex terminal image paste inserts a stable compact token without opening autocomplete', async ({ page }) => {
    test.setTimeout(45000);

    await installSkillAutocompleteStub(page);
    const uploadCount = await installTerminalImageUploadStub(page, { samePathFrom: 3 });
    await openCTM(page);

    const runner = path.join(os.tmpdir(), `ctm-terminal-image-paste-${process.pid}-${Date.now()}.js`);
    fs.writeFileSync(runner, `#!/usr/bin/env node
'use strict';
let input = '';
function write(data) { process.stdout.write(data); }
function redraw() { write('\\r\\x1b[2K› ' + input); }
write('TERM_IMAGE_PASTE_READY\\r\\n› ');
if (process.stdin.isTTY) process.stdin.setRawMode(true);
process.stdin.resume();
process.stdin.on('data', (chunk) => {
  const data = chunk.toString('utf8');
  for (const ch of data) {
    if (ch === '\\u0003') process.exit(0);
    if (ch === '\\r' || ch === '\\n') {
      write('\\r\\nSUBMITTED:' + input + '\\r\\n› ');
      input = '';
    } else if (ch === '\\u007f' || ch === '\\b') {
      input = input.slice(0, -1);
      redraw();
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
      await waitForTerminalOutput(page, 'TERM_IMAGE_PASTE_READY', { sessionId: sid });
      await page.evaluate((sessionId) => {
        const s = window._ctmState.sessions.get(sessionId);
        // See the matching note on the skill-trigger case above — a real PTY/xterm session
        // (the `createSession` above) must not be labelled `meta.type: 'memda'` (a native Memda chat
        // surface). A later surface resume then empties/recreates `#term-<sid>` and detaches
        // `.xterm-screen`, hanging the click below. `agentType: 'memda'` (still set below) keeps
        // `_clientAgentTypeForSession` resolving to 'memda' through its `meta.agentType` fallthrough,
        // so the non-Codex picker path this test asserts on is unchanged.
        s.meta = { ...(s.meta || {}), agentType: 'memda', cmd: 'memda coding' };
      }, sid);

      const before = await page.locator(`#term-${sid}`).boundingBox();
      await page.locator(`[id="term-${sid}"] .xterm-screen`).click({ position: { x: 20, y: 40 } });
      const pasteResult = await page.evaluate((sessionId) => {
        const target = document.querySelector(`[id="term-${sessionId}"] .xterm-helper-textarea`) ||
          document.querySelector(`[id="term-${sessionId}"]`);
        const dt = new DataTransfer();
        const dataUrl = 'data:image/png;base64,' + 'A'.repeat(12000);
        dt.items.add(new File([Uint8Array.from(atob('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/p9sAAAAASUVORK5CYII='), c => c.charCodeAt(0))], 'clipboard.png', { type: 'image/png' }));
        dt.items.add(dataUrl, 'text/plain');
        dt.items.add(`<img src="${dataUrl}" alt="clipboard">`, 'text/html');
        const event = new ClipboardEvent('paste', {
          clipboardData: dt,
          bubbles: true,
          cancelable: true,
        });
        const dispatched = target.dispatchEvent(event);
        return { dispatched, defaultPrevented: event.defaultPrevented };
      }, sid);
      expect(pasteResult.defaultPrevented).toBe(true);

      await waitForTerminalOutput(page, '[Image #1]', { sessionId: sid });
      const after = await page.locator(`#term-${sid}`).boundingBox();
      const text = await getTerminalText(page, sid);
      const picker = await terminalPickerState(page);
      const layout = await terminalLayoutState(page, sid);

      expect(text).toContain('[Image #1]');
      expect(text).not.toContain('/tmp/terminal-paste-test-1.png');
      expect(text).not.toContain('data:image');
      expect(text).not.toContain('<img');
      expect(text).not.toContain('AAAAAAAAAAAAAAAA');
      expect(uploadCount()).toBe(1);
      expect(picker.display).toBe('none');
      expect(Math.abs((after?.width || 0) - (before?.width || 0))).toBeLessThan(2);
      expect(Math.abs((after?.height || 0) - (before?.height || 0))).toBeLessThan(2);
      expect(layout.bodyScrollWidth).toBeLessThanOrEqual(layout.innerWidth + 2);
      expect(layout.screenRight).toBeLessThanOrEqual(layout.areaRight + 2);

      const noFilePasteResult = await page.evaluate((sessionId) => {
        const target = document.querySelector(`[id="term-${sessionId}"] .xterm-helper-textarea`) ||
          document.querySelector(`[id="term-${sessionId}"]`);
        const dt = new DataTransfer();
        const dataUrl = 'data:image/png;base64,' + 'B'.repeat(12000);
        dt.items.add(dataUrl, 'text/plain');
        dt.items.add(`<img src="${dataUrl}" alt="clipboard">`, 'text/html');
        const event = new ClipboardEvent('paste', {
          clipboardData: dt,
          bubbles: true,
          cancelable: true,
        });
        const dispatched = target.dispatchEvent(event);
        return { dispatched, defaultPrevented: event.defaultPrevented };
      }, sid);
      expect(noFilePasteResult.defaultPrevented).toBe(true);
      await expect.poll(() => uploadCount()).toBe(2);
      await waitForTerminalOutput(page, '[Image #2]', { sessionId: sid });

      const afterBlockedText = await getTerminalText(page, sid);
      const afterBlockedLayout = await terminalLayoutState(page, sid);
      expect(afterBlockedText).toContain('[Image #2]');
      expect(afterBlockedText).not.toContain('/tmp/terminal-paste-test-2.png');
      expect(afterBlockedText).not.toContain('data:image');
      expect(afterBlockedText).not.toContain('<img');
      expect(afterBlockedText).not.toContain('BBBBBBBBBBBBBBBB');
      expect(afterBlockedLayout.bodyScrollWidth).toBeLessThanOrEqual(afterBlockedLayout.innerWidth + 2);
      expect(afterBlockedLayout.screenRight).toBeLessThanOrEqual(afterBlockedLayout.areaRight + 2);

      await page.evaluate(() => {
        window.__terminalForwardedInputText = [];
        if (typeof window._forwardTerminalInput === 'function' && !window._forwardTerminalInput.__ctmCaptureWrapped) {
          const original = window._forwardTerminalInput;
          const wrapped = function(id, text, opts) {
            window.__terminalForwardedInputText.push(String(text || ''));
            return original.call(this, id, text, opts);
          };
          wrapped.__ctmCaptureWrapped = true;
          wrapped.__ctmCaptureOriginal = original;
          window._forwardTerminalInput = wrapped;
        }
      });
      const duplicatePathPasteResult = await page.evaluate((sessionId) => {
        const target = document.querySelector(`[id="term-${sessionId}"] .xterm-helper-textarea`) ||
          document.querySelector(`[id="term-${sessionId}"]`);
        const imageBytes = Uint8Array.from(atob('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/p9sAAAAASUVORK5CYII='), c => c.charCodeAt(0));
        const itemFile = new File([imageBytes], 'clipboard-item.png', { type: 'image/png', lastModified: 1 });
        const fileListCopy = new File([imageBytes], 'clipboard-file-list.png', { type: 'image/png', lastModified: 2 });
        const event = new Event('paste', {
          bubbles: true,
          cancelable: true,
        });
        Object.defineProperty(event, 'clipboardData', {
          value: {
            items: [
              { type: 'image/png', getAsFile: () => itemFile },
              { type: 'image/png', getAsFile: () => fileListCopy },
            ],
            files: [],
            getData: () => '',
          },
        });
        const dispatched = target.dispatchEvent(event);
        return { dispatched, defaultPrevented: event.defaultPrevented };
      }, sid);
      expect(duplicatePathPasteResult.defaultPrevented).toBe(true);
      await expect.poll(() => uploadCount()).toBeGreaterThanOrEqual(3);
      await expect.poll(async () => {
        const inputs = await page.evaluate(() => window.__terminalForwardedInputText || []);
        return inputs[inputs.length - 1] || '';
      }).toContain('[Image #3]');
      const forwardedDuplicatePathText = await page.evaluate(() => {
        const inputs = window.__terminalForwardedInputText || [];
        return inputs[inputs.length - 1] || '';
      });
      const forwardedDuplicateTokenMatches = forwardedDuplicatePathText.match(/\[Image #3\]/g) || [];
      expect(forwardedDuplicateTokenMatches.length).toBe(1);
      expect(forwardedDuplicatePathText).not.toContain('/tmp/terminal-paste-test-3.png');
      expect(forwardedDuplicatePathText).not.toContain('[Attached image:');
    } finally {
      try { fs.unlinkSync(runner); } catch {}
    }
  });
});
