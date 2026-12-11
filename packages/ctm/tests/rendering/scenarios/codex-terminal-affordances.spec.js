'use strict';

const { test, expect } = require('@playwright/test');
const fs = require('fs');
const path = require('path');
const {
  openCTM,
  createSession,
  installRenderIsolation,
  makeCodexTmpDir,
  pauseAuthoritativeTerminalFrames,
  waitForTerminalOutput,
} = require('../helpers/terminal-helpers');

installRenderIsolation(test);

const PROMPT = 'write tests for @filename';

function affordanceBody() {
  const lines = Array.from({ length: 120 }, (_, i) => `scrollback ${String(i + 1).padStart(3, '0')}`);
  return lines.join('\r\n') + `\r\n› ${PROMPT}\r\nassistant output\r\n` +
    Array.from({ length: 60 }, (_, i) => `tail ${String(i + 1).padStart(3, '0')}`).join('\r\n') +
    '\r\n';
}

function makeIdleRunner(name, body = 'READY\r\n') {
  const runner = path.join(makeCodexTmpDir('affordance'), `${name}-${process.pid}-${Date.now()}.js`);
  const frame = '\x1bc' + body + 'AFFORDANCE_READY\r\n';
  fs.writeFileSync(runner, `#!/usr/bin/env node
'use strict';
process.stdout.write(${JSON.stringify(frame)});
setInterval(() => {}, 60000);
`, 'utf8');
  fs.chmodSync(runner, 0o755);
  return runner;
}

async function waitForTerminalRowsSettled(page, sid) {
  await page.waitForFunction((sessionId) => {
    const s = window._ctmState && window._ctmState.sessions.get(sessionId);
    if (!s || !s.term) return false;
    const rows = s.term.rows;
    const prev = s.__ctmAffordanceTestPrevRows;
    s.__ctmAffordanceTestPrevRows = rows;
    return Number.isFinite(rows) && rows > 0 && prev === rows;
  }, sid, { polling: 100 });
}

async function seedScrollback(page, sid, agentType) {
  await waitForTerminalOutput(page, 'AFFORDANCE_READY', { sessionId: sid });
  await waitForTerminalRowsSettled(page, sid);
  await pauseAuthoritativeTerminalFrames(page);
  await page.evaluate(async ({ sessionId, agentType, prompt }) => {
    const s = window._ctmState.sessions.get(sessionId);
    if (!s || !s.term) throw new Error('missing terminal session');
    window.__ctmAffordancePromptRecords = window.__ctmAffordancePromptRecords || {};
    window.__ctmAffordancePromptRecords[sessionId] = [prompt];
    if (!window.__ctmAffordanceOriginalFetch) {
      window.__ctmAffordanceOriginalFetch = window.fetch.bind(window);
    }
    const originalFetch = window.__ctmAffordanceOriginalFetch;
    window.fetch = async (input, init) => {
      const url = new URL(String(input), location.href);
      const records = window.__ctmAffordancePromptRecords[url.searchParams.get('id')];
      if (url.pathname === '/api/session/prompts' && records) {
        return new Response(JSON.stringify({
          prompts: records.map((text) => ({ role: 'user', text })),
          count: records.length,
          cacheFresh: true,
          promptFingerprint: `affordance-${records.length}`,
        }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      if (url.pathname === '/api/session/prompt-version' && records) {
        return new Response(JSON.stringify({
          userPromptCount: records.length,
          lastPromptPreview: records[records.length - 1] || '',
          promptFingerprint: `affordance-${records.length}`,
        }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      return originalFetch(input, init);
    };
    s.meta = {
      ...(s.meta || {}),
      agentType,
      cmd: agentType === 'codex'
        ? '/opt/homebrew/bin/codex'
        : (agentType === 'claude' ? '/usr/local/bin/claude' : '/bin/sh'),
    };
    s.writer.queue = '';
    s.writer.scheduled = false;
    s.writer._chunking = false;
    s.writer.followMode = false;
    s.writer._userScrollLocked = true;

    const promptLine = 120;
    s.promptPreviews = [prompt];
    s.promptLines = [promptLine];
    s.promptNavIdx = -1;
    invalidatePromptScanCacheForSession(sessionId);
    promptNavUpdateBadge(sessionId);
    s.writer.followMode = false;
    s.writer._userScrollLocked = true;
    const targetLine = Math.min(promptLine + 20, Math.max(0, s.term.buffer.active.baseY - 3));
    // Each iteration re-scrolls and then waits out two animation frames — the paint the viewport
    // reading below is taken from. No extra spacer is needed: the frames order the attempts.
    for (let i = 0; i < 40; i += 1) {
      _withProgrammaticTerminalScroll(s, () => s.term.scrollToLine(targetLine), 'codex-affordance-test');
      await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      if (Math.abs(s.term.buffer.active.viewportY - targetLine) <= 1) {
        await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
        if (Math.abs(s.term.buffer.active.viewportY - targetLine) <= 1) break;
      }
    }
    s.writer.followMode = false;
    s.writer._userScrollLocked = true;
    _applyPromptCache(sessionId, { force: true });
    promptNavUpdateBadge(sessionId);
    window._ctmUpdateCodexTerminalAffordance(sessionId, 'test-seed');
  }, { sessionId: sid, agentType, prompt: PROMPT });
}

test('Codex terminal shows latest-prompt and jump-to-bottom affordances while scrolled up', async ({ page }) => {
  await openCTM(page);
  await page.evaluate(() => {
    localStorage.setItem('ctm:otelSetupPrompt:dismissed:codex', '1');
  });
  const sid = await createSession(page, makeIdleRunner('codex', affordanceBody()), [], { cols: 100, rows: 28 });

  await seedScrollback(page, sid, 'codex');

  const root = page.locator(`#term-${sid}`);
  await expect(root.locator('.terminal-current-prompt-chip')).toBeVisible();
  await expect(root.locator('.terminal-current-prompt-text')).toHaveText('write tests for @filename');
  await expect(root.locator('.terminal-current-prompt-jump')).toHaveText('Jump to prompt');
  await expect(root.locator('.codex-last-prompt-chip')).toBeHidden();
  await expect(root.locator('.codex-jump-bottom-chip')).toBeVisible();

  await root.locator('.codex-jump-bottom-chip').click();
  await page.waitForFunction((sessionId) => {
    const s = window._ctmState.sessions.get(sessionId);
    return !!(s && s.term && _isAtTerminalFollowBottom(s) && s.writer && s.writer.followMode && !s.writer._userScrollLocked);
  }, sid);
  await expect(root.locator('.codex-jump-bottom-chip')).toBeHidden();
});

test('Codex latest-prompt affordance does not jump to bottom for unmapped prompts', async ({ page }) => {
  await openCTM(page);
  await page.evaluate(() => {
    localStorage.setItem('ctm:otelSetupPrompt:dismissed:codex', '1');
  });
  const sid = await createSession(page, makeIdleRunner('codex-unmapped', affordanceBody()), [], { cols: 100, rows: 28 });

  await seedScrollback(page, sid, 'codex');
  await page.evaluate((sessionId) => {
    const s = window._ctmState.sessions.get(sessionId);
    if (!s || !s.term) throw new Error('missing terminal session');
    const prompt = 'review how images are organized & stored';
    window.__ctmAffordancePromptRecords[sessionId] = [prompt];
    s.promptPreviews = [prompt];
    s.promptLines = [-1];
    s.promptNavIdx = -1;
    s.writer.followMode = false;
    s.writer._userScrollLocked = true;
    promptNavUpdateBadge(sessionId);
    window._ctmUpdateCodexTerminalAffordance(sessionId, 'test-unmapped');
  }, sid);

  const root = page.locator(`#term-${sid}`);
  await expect(root.locator('.codex-jump-bottom-chip')).toBeVisible();
  await expect(root.locator('.codex-last-prompt-chip')).toBeHidden();
  await expect(root.locator('.terminal-current-prompt-chip')).toBeVisible();
  await expect(root.locator('.terminal-current-prompt-text')).toHaveText('review how images are organized & stored');

  const before = await page.evaluate((sessionId) => {
    const s = window._ctmState.sessions.get(sessionId);
    return {
      viewportY: s.term.buffer.active.viewportY,
      atBottom: _isAtTerminalFollowBottom(s),
      followMode: s.writer.followMode,
      scrollLocked: s.writer._userScrollLocked,
    };
  }, sid);

  await root.locator('.terminal-current-prompt-primary').click();

  await expect.poll(() => page.evaluate((sessionId) => {
    const s = window._ctmState.sessions.get(sessionId);
    return {
      viewportY: s.term.buffer.active.viewportY,
      atBottom: _isAtTerminalFollowBottom(s),
      followMode: s.writer.followMode,
      scrollLocked: s.writer._userScrollLocked,
    };
  }, sid)).toEqual({
    viewportY: before.viewportY,
    atBottom: false,
    followMode: false,
    scrollLocked: true,
  });
});

test('Codex terminal affordances stay disabled for non-agent sessions', async ({ page }) => {
  await openCTM(page);
  const sid = await createSession(page, makeIdleRunner('shell', affordanceBody()), [], { cols: 100, rows: 28 });

  await seedScrollback(page, sid, 'shell');

  const root = page.locator(`#term-${sid}`);
  await expect(root.locator('.codex-last-prompt-chip')).toBeHidden();
  await expect(root.locator('.codex-jump-bottom-chip')).toBeHidden();
});
