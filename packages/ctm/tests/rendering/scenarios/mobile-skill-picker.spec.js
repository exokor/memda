'use strict';

const { test, expect } = require('@playwright/test');
const { getBaseURL, installRenderIsolation } = require('../helpers/terminal-helpers');
installRenderIsolation(test);

async function expectComposerText(page, expected) {
  await expect.poll(() => page.evaluate(() => window.__CTM_MOBILE_TEST__?.getComposerText?.() || document.querySelector('#detail-input')?.textContent || '')).toBe(expected);
}

test.use({
  viewport: { width: 390, height: 844 },
  isMobile: true,
  hasTouch: true,
});

// The phone shell reaches several live endpoints on boot; stub the ones this file touches so the
// picker can render deterministically. Returns the recorded autocomplete queries for callers that
// assert the request contract. `extraSkills` lets a caller overflow the picker (the drag test needs a
// list taller than the 260px max-height) without disturbing the two-skill contract the other tests
// assert.
async function installMobileSkillRoutes(page, extraSkills = []) {
  await page.addInitScript(() => { window.__CTM_MOBILE_TEST_DISABLE_SW = true; window.__CTM_MOBILE_TEST_DISABLE_WS = true; });

  await page.route('**/api/auth/me', (route) => route.fulfill({
    status: 200,
    contentType: 'application/json',
    body: JSON.stringify({
      auth: { authenticated: true, isLoopback: false, source: 'device-token', deviceId: 'mobile-skill-device', scopes: ['read', 'respond'], stepUpFresh: true },
    }),
  }));
  await page.route('**/api/sessions/standup**', (route) => route.fulfill({
    status: 200,
    contentType: 'application/json',
    body: JSON.stringify({
      sessions: [{
        id: 'mobile-skill-session',
        title: 'remote',
        agent: 'codex',
        cwd: '/tmp/ctm-mobile-test',
        lane: 'needs_user',
        status: 'waiting_input',
        goal: 'Waiting for reply',
      }],
      lanes: [],
    }),
  }));
  await page.route('**/api/remote/status', (route) => route.fulfill({
    status: 200,
    contentType: 'application/json',
    body: JSON.stringify({ ok: true, instance: { id: 'dev', relay_account_id: 'local' } }),
  }));
  await page.route('**/api/instance/manifest', (route) => route.fulfill({
    status: 200, json: { ok: true, instanceId: 'dev', identity: { instanceId: 'dev' } },
  }));
  // The private scope reads auth + manifest in ONE atomic request.
  await page.route('**/api/auth/identity', (route) => route.fulfill({
    status: 200,
    contentType: 'application/json',
    body: JSON.stringify({
      ok: true,
      auth: { authenticated: true, isLoopback: false, source: 'device-token', deviceId: 'mobile-skill-device', scopes: ['read', 'respond'], stepUpFresh: true },
      manifest: { ok: true, instanceId: 'dev', identity: { instanceId: 'dev' } },
    }),
  }));
  await page.route('**/api/projects', (route) => route.fulfill({
    status: 200,
    contentType: 'application/json',
    body: JSON.stringify({ projects: [] }),
  }));
  await page.route('**/api/session/messages**', (route) => route.fulfill({
    status: 200,
    contentType: 'application/json',
    body: JSON.stringify({ messages: [] }),
  }));

  const autocompleteRequests = [];
  await page.route('**/api/skills/autocomplete**', (route) => {
    const url = new URL(route.request().url());
    autocompleteRequests.push({
      q: url.searchParams.get('q'),
      agent: url.searchParams.get('agent'),
      cwd: url.searchParams.get('cwd'),
    });
    const query = (url.searchParams.get('q') || '').toLowerCase();
    const skills = [
      { name: 'demo-skill', description: 'Demo workflow', source: 'codex-user', frequency: 4 },
      { name: 'ctm-dev', description: 'Isolated CTM dev testing', source: 'codex-user', frequency: 3 },
    ].concat(extraSkills).filter((item) => item.name.includes(query));
    route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(skills) });
  });
  return autocompleteRequests;
}

// Boot the phone shell on the stubbed session and type `prefix` into the composer, leaving the
// slash picker open. Returns the composer locator.
async function openMobileSkillComposer(page, prefix) {
  await page.goto(`${getBaseURL()}/m/`, { waitUntil: 'domcontentloaded' });
  await page.getByRole('button', { name: /^remote\b/ }).click();
  const input = page.locator('#detail-input');
  await input.tap();
  await page.keyboard.type(prefix);
  await expect(page.locator('#mobile-skill-picker')).toBeVisible();
  await expect(page.locator('.mobile-skill-item').first()).toBeVisible();
  return input;
}

// Record blur/focusout on the composer AND every pointing event that lands outside the picker while
// the tap is delivered (a "ghost click" — the tap reaching the node under a picker hidden mid-gesture
// — is what moves focus off the composer on iOS). Read them back alongside the focus + caret state.
async function instrumentComposerFocus(page) {
  await page.evaluate(() => {
    window.__composerBlurCount = 0;
    window.__composerFocusoutCount = 0;
    window.__outsidePickerEvents = [];
    const el = document.getElementById('detail-input');
    el.addEventListener('blur', () => { window.__composerBlurCount += 1; });
    el.addEventListener('focusout', () => { window.__composerFocusoutCount += 1; });
    const picker = document.getElementById('mobile-skill-picker');
    for (const type of ['pointerdown', 'pointerup', 'mousedown', 'mouseup', 'touchstart', 'touchend', 'click']) {
      document.addEventListener(type, (event) => {
        if (picker && picker.contains(event.target)) return;
        const target = event.target;
        window.__outsidePickerEvents.push(`${type}:${target?.id || target?.className || target?.tagName || '?'}`);
      }, true);
    }
  });
}

async function composerFocusSnapshot(page, sameNodeHandle) {
  const sameNode = sameNodeHandle
    ? await page.evaluate((el) => !!el && !!document.activeElement && document.activeElement.isSameNode(el), sameNodeHandle)
    : null;
  const state = await page.evaluate(() => {
    const el = document.getElementById('detail-input');
    const selection = window.getSelection?.();
    let caret = null;
    if (selection && selection.rangeCount > 0 && el.contains(selection.anchorNode)) {
      const range = selection.getRangeAt(0);
      const startRange = document.createRange();
      startRange.selectNodeContents(el);
      startRange.setEnd(range.startContainer, range.startOffset);
      const endRange = document.createRange();
      endRange.selectNodeContents(el);
      endRange.setEnd(range.endContainer, range.endOffset);
      caret = { start: startRange.toString().length, end: endRange.toString().length };
    }
    return {
      activeId: document.activeElement?.id || '',
      text: window.__CTM_MOBILE_TEST__?.getComposerText?.() ?? el.textContent,
      blurCount: window.__composerBlurCount,
      focusoutCount: window.__composerFocusoutCount,
      outsidePickerEvents: (window.__outsidePickerEvents || []).slice(),
      caret,
    };
  });
  return { ...state, sameNode };
}

test('mobile detail composer autocompletes $ and / skill prompts', async ({ page }) => {
  const autocompleteRequests = await installMobileSkillRoutes(page);

  await page.goto(`${getBaseURL()}/m/`, { waitUntil: 'domcontentloaded' });
  await page.getByRole('button', { name: /^remote\b/ }).click();

  const input = page.locator('#detail-input');
  await input.tap();
  await expect(input).toHaveAttribute('autocorrect', 'on');
  await expect(input).toHaveAttribute('spellcheck', 'true');
  await expect(input).toHaveAttribute('data-text-assist', 'natural');
  await page.keyboard.type('$hi');
  await expect(input).toHaveAttribute('autocorrect', 'off');
  await expect(input).toHaveAttribute('autocapitalize', 'none');
  await expect(input).toHaveAttribute('spellcheck', 'false');
  await expect(input).toHaveAttribute('data-text-assist', 'literal');
  await expect(page.locator('#mobile-skill-picker')).toBeVisible();
  await expect(page.locator('.mobile-skill-item').first().locator('.mobile-skill-name')).toHaveText('$demo-skill');
  await page.keyboard.press('Enter');
  await expectComposerText(page, '$demo-skill ');
  await expect(input).toHaveAttribute('autocorrect', 'on');
  await expect(input).toHaveAttribute('autocapitalize', 'sentences');
  await expect(input).toHaveAttribute('spellcheck', 'true');
  await expect(input).toHaveAttribute('data-text-assist', 'natural');

  await input.fill('/ctm');
  await expect(input).toHaveAttribute('autocorrect', 'off');
  await expect(input).toHaveAttribute('data-text-assist', 'literal');
  await expect(page.locator('#mobile-skill-picker')).toBeVisible();
  await expect(page.locator('.mobile-skill-item').first().locator('.mobile-skill-name')).toHaveText('/ctm-dev');
  await page.locator('.mobile-skill-item').first().tap();
  await expectComposerText(page, '/ctm-dev ');
  await expect(input).toHaveAttribute('autocorrect', 'on');
  await expect(input).toHaveAttribute('data-text-assist', 'natural');

  expect(autocompleteRequests.map((r) => [r.q, r.agent, r.cwd])).toEqual([
    ['', 'codex', '/tmp/ctm-mobile-test'],
    ['h', 'codex', '/tmp/ctm-mobile-test'],
    ['hi', 'codex', '/tmp/ctm-mobile-test'],
    ['ctm', 'codex', '/tmp/ctm-mobile-test'],
  ]);
});

// Picking a skill must not close the keyboard. On the phone the composer keeps focus through
// the tap — no blur/focusout — and the caret lands right after the inserted text.
test('tapping a skill row keeps the composer focused and the caret after the insert', async ({ page }) => {
  await installMobileSkillRoutes(page);
  const input = await openMobileSkillComposer(page, 'after i /');
  await expect(page.locator('.mobile-skill-item').first().locator('.mobile-skill-name')).toHaveText('/demo-skill');

  // The SAME node must still be active after the tap — a re-render that swapped the composer would
  // otherwise pass an id-only check.
  const beforeHandle = await input.elementHandle();
  await instrumentComposerFocus(page);

  await page.locator('.mobile-skill-item').first().tap();

  await expectComposerText(page, 'after i /demo-skill ');
  const snapshot = await composerFocusSnapshot(page, beforeHandle);

  expect(snapshot.blurCount, 'no blur event fired on the composer during the tap').toBe(0);
  expect(snapshot.focusoutCount, 'no focusout event fired on the composer during the tap').toBe(0);
  expect(snapshot.outsidePickerEvents, 'no event of the tap reached a node beneath the picker').toEqual([]);
  expect(snapshot.activeId).toBe('detail-input');
  expect(snapshot.sameNode).toBe(true);
  expect(snapshot.caret).toEqual({ start: 'after i /demo-skill '.length, end: 'after i /demo-skill '.length });
});

// The keyboard path (Enter confirms the highlighted row) holds the same contract.
test('pressing Enter on a skill row keeps the composer focused and the caret after the insert', async ({ page }) => {
  await installMobileSkillRoutes(page);
  const input = await openMobileSkillComposer(page, 'after i /');
  await expect(page.locator('.mobile-skill-item').first().locator('.mobile-skill-name')).toHaveText('/demo-skill');

  const beforeHandle = await input.elementHandle();
  await instrumentComposerFocus(page);

  await page.keyboard.press('Enter');

  await expectComposerText(page, 'after i /demo-skill ');
  const snapshot = await composerFocusSnapshot(page, beforeHandle);

  expect(snapshot.blurCount, 'no blur event fired on the composer during Enter selection').toBe(0);
  expect(snapshot.focusoutCount, 'no focusout event fired on the composer during Enter selection').toBe(0);
  expect(snapshot.outsidePickerEvents, 'no event reached a node beneath the picker').toEqual([]);
  expect(snapshot.activeId).toBe('detail-input');
  expect(snapshot.sameNode).toBe(true);
  expect(snapshot.caret).toEqual({ start: 'after i /demo-skill '.length, end: 'after i /demo-skill '.length });
});

// A bare finger drag over the list, dispatched as raw touch input (Playwright has no drag-by-touch
// gesture). `Input.dispatchTouchEvent` is the only way to drive the browser's own scroll pipeline, so
// this is what proves the picker is still finger-scrollable.
async function dragFingerOverPicker(page, box) {
  const client = await page.context().newCDPSession(page);
  const x = Math.round(box.x + box.width / 2);
  const startY = Math.round(box.y + box.height - 24);
  await client.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x, y: startY, id: 1 }] });
  for (let step = 1; step <= 14; step += 1) {
    await client.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x, y: startY - step * 12, id: 1 }] });
  }
  await client.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
  return client;
}

// A long skill list (several skill commands, …) makes the picker scroll, so a
// finger must still be able to scroll it. A drag is not a tap: it selects nothing and never moves
// focus off the composer.
test('dragging a finger over the picker scrolls the list and selects nothing', async ({ page }) => {
  const bulk = Array.from({ length: 38 }, (_, index) => ({
    name: `skill-${String(index).padStart(2, '0')}`,
    description: 'Bulk skill for the scroll case',
    source: 'codex-user',
    frequency: 1,
  }));
  await installMobileSkillRoutes(page, bulk);
  await openMobileSkillComposer(page, 'after i /');
  const picker = page.locator('#mobile-skill-picker');
  await expect(picker.locator('.mobile-skill-item')).toHaveCount(40);
  await instrumentComposerFocus(page);

  const box = await picker.boundingBox();
  const before = await picker.evaluate((el) => el.scrollTop);
  const client = await dragFingerOverPicker(page, box);
  // Condition, not a delay: the scroll settling is the causal barrier for everything asserted below.
  await expect.poll(() => picker.evaluate((el) => el.scrollTop), { message: 'the finger drag scrolls the picker list' }).toBeGreaterThan(before);
  await client.detach();

  const after = await picker.evaluate((el) => el.scrollTop);
  expect(after, 'the finger drag scrolled the picker list').toBeGreaterThan(before);
  await expectComposerText(page, 'after i /');
  const snapshot = await page.evaluate(() => ({
    activeId: document.activeElement?.id || '',
    blurCount: window.__composerBlurCount,
    focusoutCount: window.__composerFocusoutCount,
    outsidePickerEvents: (window.__outsidePickerEvents || []).slice(),
  }));
  expect(snapshot.blurCount, 'no blur event fired on the composer during the drag').toBe(0);
  expect(snapshot.focusoutCount, 'no focusout event fired on the composer during the drag').toBe(0);
  expect(snapshot.outsidePickerEvents, 'the drag reached no node beneath the picker').toEqual([]);
  expect(snapshot.activeId).toBe('detail-input');
});

