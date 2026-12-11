// @ts-check
'use strict';

// The desktop Conv composer's "/" skill picker, proven in a REAL browser against the harness's own
// dev server.
//
// The mount harness is the one tests/rendering/conv-composer.spec.js uses (a synthetic
// `.term-container` carrying the view toggle and the conversation view, switched to Conv) — that file
// is NOT edited by this lane. The autocomplete route is stubbed through `page.route`, the same way
// tests/rendering/scenarios/slash-picker.spec.js stubs it, so the case needs no fixture skill in the
// dev HOME and asserts the EXACT request the composer issues.
//
// The module under test is public/js/terminal/conv-composer-slash.js (loaded by index.html before
// conv-composer.js). The lead wires `attach()` into conv-composer.js's createComposer call; until that
// lands, this spec attaches it from the page the way that call will.

const { test, expect } = require('@playwright/test');
const fs = require('node:fs');
const path = require('node:path');
const { openCTM, installRenderIsolation } = require('../helpers/terminal-helpers');
installRenderIsolation(test);

const PICKER_SCREENSHOT = process.env.CTM_SLASH_PICKER_SCREENSHOT || '/tmp/conv-composer-slash/picker.png';

/** The accepted Conv-composer mount (copied from tests/rendering/conv-composer.spec.js:29-60). */
async function mountComposerSession(page, sessionId) {
  await page.evaluate(({ sessionId }) => {
    const area = document.getElementById('terminal-area');
    const container = document.createElement('div');
    container.className = 'term-container active';
    container.dataset.sessionId = sessionId;
    container.style.cssText = 'display:flex;flex-direction:column;width:900px;height:600px;position:relative;';

    window._ctmState.sessions.set(sessionId, {
      id: sessionId,
      container,
      meta: { cmd: 'claude', cwd: '/tmp/conv-composer-slash' },
      term: { focus() {} },
    });

    const xterm = document.createElement('div');
    xterm.className = 'xterm';
    xterm.textContent = 'Terminal placeholder';
    xterm.style.cssText = 'display:block;flex:1;';

    const conv = createConversationView(sessionId);
    container.appendChild(xterm);
    container.appendChild(conv);
    area.appendChild(container);

    setSessionView(sessionId, 'conversation', { focus: false });
  }, { sessionId });
}

/** Stub GET /api/skills/autocomplete and record every request the picker makes. */
async function installSkillAutocompleteStub(page, items) {
  const requests = [];
  await page.route('**/api/skills/autocomplete**', async (route) => {
    const url = new URL(route.request().url());
    requests.push({
      q: url.searchParams.get('q'),
      agent: url.searchParams.get('agent'),
      cwd: url.searchParams.get('cwd'),
      sessionId: url.searchParams.get('sessionId'),
    });
    await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(items) });
  });
  return requests;
}

function composerFor(page, sessionId) {
  return page.locator(`.term-container[data-session-id="${sessionId}"] > .conv-composer`);
}

/** Count the composer's own calls to window.submitPrompt (conv-composer.js reads it at send time). */
async function wrapSubmitPrompt(page) {
  await page.evaluate(() => {
    window.__slashSubmits = [];
    if (typeof window.submitPrompt !== 'function') return;
    const original = window.submitPrompt;
    window.submitPrompt = (id, text, opts) => {
      window.__slashSubmits.push({ id, text });
      return Promise.resolve({ ok: true, status: 'sent' });
    };
    window.__slashRestoreSubmitPrompt = () => { window.submitPrompt = original; };
  });
}

test.describe('Conv composer slash picker', () => {
  test.beforeEach(async ({ page }) => {
    await openCTM(page);
    // A fresh dev instance lands on the Setup nav panel, which overlays #terminal-area.
    await page.evaluate(() => navTo('sessions', { skipPersist: true, skipHash: true }));
  });

  test('a bare "/" opens the picker for the session; ArrowDown+Enter inserts without sending', async ({ page }) => {
    const sessionId = 'cc-slash-open';
    const requests = await installSkillAutocompleteStub(page, [
      { name: 'claude-review', source: 'claude-user', agents: ['claude'], frequency: 2 },
      { name: 'shared-agent', source: 'agents-user', agents: ['claude'], frequency: 1 },
    ]);
    await mountComposerSession(page, sessionId);
    await wrapSubmitPrompt(page);

    const composer = composerFor(page, sessionId);
    await expect(composer).toHaveCount(1);
    const textarea = composer.locator('textarea.agent-ui-composer-input');
    await textarea.click();

    // The lead's one-line wiring, applied from the page until it lands in conv-composer.js.
    await page.evaluate(({ sessionId }) => {
      const el = document.querySelector(`.term-container[data-session-id="${sessionId}"] > .conv-composer`);
      window.__slashDetach = window.CTMConvComposerSlash.attach(el, { sessionId, agent: 'claude', cwd: '/tmp/conv-composer-slash' });
    }, { sessionId });

    // A BARE "/" opens the list (open-on-empty), the way the phone's composer does.
    await textarea.fill('/');
    const picker = page.locator('#slash-picker');
    await expect(picker).toBeVisible();
    await expect(page.locator('#slash-picker-list .slash-picker-item')).toHaveCount(2);

    expect(requests.length).toBeGreaterThanOrEqual(1);
    const last = requests[requests.length - 1];
    expect(last.q).toBe('', 'the query is empty for a bare "/"');
    expect(last.agent).toBe('claude');
    expect(last.cwd).toBe('/tmp/conv-composer-slash');
    expect(last.sessionId).toBe(sessionId);

    // The picker sits ABOVE the bottom-anchored composer (it is position:fixed, moved to <body>, so
    // the composer's own overflow cannot clip it).
    const geometry = await page.evaluate(() => {
      const pickerEl = document.getElementById('slash-picker');
      const input = document.querySelector('.conv-composer textarea.agent-ui-composer-input');
      const p = pickerEl.getBoundingClientRect();
      const i = input.getBoundingClientRect();
      return { pickerBottom: p.bottom, pickerTop: p.top, inputTop: i.top, viewportH: window.innerHeight,
        display: getComputedStyle(pickerEl).display };
    });
    expect(geometry.display).not.toBe('none');
    expect(geometry.pickerTop).toBeGreaterThanOrEqual(0);
    expect(geometry.pickerBottom).toBeLessThanOrEqual(geometry.viewportH + 1);
    expect(geometry.pickerBottom).toBeLessThanOrEqual(geometry.inputTop + 1, 'the picker is anchored above the composer input');

    fs.mkdirSync(path.dirname(PICKER_SCREENSHOT), { recursive: true });
    await page.screenshot({ path: PICKER_SCREENSHOT });

    // ArrowDown moves the highlight; Enter inserts it and does NOT send the prompt.
    await page.keyboard.press('ArrowDown');
    await page.keyboard.press('Enter');
    await expect(textarea).toHaveValue('/shared-agent ');
    await expect(picker).toBeHidden();

    // The insert replaced the trigger and the caret sits after the trailing space.
    const caret = await textarea.evaluate((el) => el.selectionStart);
    expect(caret).toBe('/shared-agent '.length);

    // The Enter did not submit — the composer never reached window.submitPrompt.
    const submits = await page.evaluate(() => window.__slashSubmits);
    expect(submits.length).toBe(0, 'the picker Enter never sent a prompt');
  });

  test('Escape closes without clearing the text; with the picker closed Enter is the composer\'s', async ({ page }) => {
    const sessionId = 'cc-slash-escape';
    await installSkillAutocompleteStub(page, [{ name: 'claude-review', source: 'claude-user', frequency: 2 }]);
    await mountComposerSession(page, sessionId);
    await wrapSubmitPrompt(page);

    const composer = composerFor(page, sessionId);
    const textarea = composer.locator('textarea.agent-ui-composer-input');
    await textarea.click();
    await page.evaluate(({ sessionId }) => {
      const el = document.querySelector(`.term-container[data-session-id="${sessionId}"] > .conv-composer`);
      window.CTMConvComposerSlash.attach(el, { sessionId, agent: 'claude', cwd: '/tmp/conv-composer-slash' });
    }, { sessionId });

    await textarea.fill('/cla');
    const picker = page.locator('#slash-picker');
    await expect(picker).toBeVisible();

    await page.keyboard.press('Escape');
    await expect(picker).toBeHidden();
    await expect(textarea).toHaveValue('/cla', 'Escape must not clear the draft');

    // With the picker closed, Enter belongs to the composer (it reaches window.submitPrompt).
    await textarea.fill('a plain prompt');
    await expect(picker).toBeHidden();
    await page.keyboard.press('Enter');
    await expect.poll(() => page.evaluate(() => window.__slashSubmits.length)).toBe(1);
    const submitted = await page.evaluate(() => window.__slashSubmits[0]);
    expect(submitted.id).toBe(sessionId);
    expect(submitted.text).toBe('a plain prompt');
  });
});
