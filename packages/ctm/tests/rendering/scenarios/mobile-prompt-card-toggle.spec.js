// @ts-check
'use strict';

// Phone: a tap ANYWHERE on the "You" prompt card folds/unfolds that turn's responses, exactly like the
// ▶ chevron does — while a control inside the card keeps its own action, and a gesture that only ENDED on
// the card (a drag-select of the prompt text, a scroll started on the card) is refused.
//
// Layout under test (390x844, phone shell /m/): `section.prompt-turn` > `div.prompt-turn-header`
// (`role="button"` + `tabindex="0"` + `aria-expanded`, the turn's ONE toggle) which contains the ▶
// chevron (decoration), the "You" prompt card (`.prompt-turn-prompt` — label, timestamp, prompt text) and
// `.prompt-turn-meta` (badges + the "Full prompt" control).  app.js's `wireMobilePromptTurns` binds the
// header through `window.CTMPromptTurnTap.bindTurnTap` (public/m/prompt-turn-tap.js).
//
// Harness: the shared phone fixture (../helpers/phone-scroll-nav-fixture.js) — a dev CTM pair whose phone
// shell boots against `page.route()` stubs with the transcript seeded from the session's own
// `/api/session/messages`, exactly as scenarios/mobile-scroll-nav.spec.js does it.

const { test, expect } = require('@playwright/test');
const { installRenderIsolation } = require('../helpers/terminal-helpers');
const {
  VIEWPORT, SESSION_LONG, card, transcript, routePhone, openTranscript, frame, scrollToTopOffset,
} = require('../helpers/phone-scroll-nav-fixture');

installRenderIsolation(test);
test.use({ viewport: VIEWPORT, hasTouch: true, isMobile: true, deviceScaleFactor: 1 });

const TURNS = '#detail-messages .prompt-turn:not(.setup-turn)';

/** The n-th By-prompt turn (the setup card is excluded: it carries no "You" prompt card). */
function turnAt(page, index = 0) {
  return page.locator(TURNS).nth(index);
}

/** Boot /m/, open the transcript, and return the first By-prompt turn. */
async function openFirstTurn(page) {
  await routePhone(page, {
    sessions: [card(SESSION_LONG)],
    messages: transcript(SESSION_LONG, { turns: 6, replyLines: 3 }),
  });
  await openTranscript(page, SESSION_LONG);
  const turn = turnAt(page, 0);
  await expect(turn).toHaveCount(1);
  await expect(turn.locator('.prompt-turn-prompt .msg-text')).toBeVisible();
  return turn;
}

test('a tap on the prompt text folds and unfolds the turn, like the chevron', async ({ page }) => {
  const turn = await openFirstTurn(page);
  const header = turn.locator('.prompt-turn-header');
  const promptText = turn.locator('.prompt-turn-prompt .msg-text');

  await expect(turn).not.toHaveClass(/expanded/);
  await expect(header).toHaveAttribute('aria-expanded', 'false');
  await expect(turn.locator('.prompt-turn-response')).toBeHidden();

  await promptText.tap();
  await expect(turn).toHaveClass(/expanded/);
  await expect(header).toHaveAttribute('aria-expanded', 'true');
  await expect(turn.locator('.prompt-turn-response')).toBeVisible();

  await promptText.tap();
  await expect(turn).not.toHaveClass(/expanded/);
  await expect(header).toHaveAttribute('aria-expanded', 'false');
  await expect(turn.locator('.prompt-turn-response')).toBeHidden();
});

test('a tap on the "You" label and on the card padding also folds the turn (the whole card is the target)', async ({ page }) => {
  const turn = await openFirstTurn(page);
  await turn.locator('.prompt-turn-prompt .msg-role').tap();
  await expect(turn).toHaveClass(/expanded/);
  // The card's own box, away from its inner text — a tap on the padding still toggles.
  const box = await turn.locator('.prompt-turn-prompt').boundingBox();
  expect(box).not.toBeNull();
  await page.touchscreen.tap(Math.round(box.x + 4), Math.round(box.y + box.height - 3));
  await expect(turn).not.toHaveClass(/expanded/);
});

test('a tap on the Full prompt control toggles exactly once (its own action; the card body never double-toggles)', async ({ page }) => {
  const turn = await openFirstTurn(page);
  const chip = turn.locator('[data-prompt-turn-action="toggle"]');
  await expect(chip).toHaveText('Full prompt');

  // The control is inside the header, so a bubbling click would reach the card-body handler too and the
  // two toggles would cancel out. Exactly one flip proves the control kept its own action.
  await chip.tap();
  await expect(turn).toHaveClass(/expanded/);
  await expect(chip).toHaveText('Hide details');

  await chip.tap();
  await expect(turn).not.toHaveClass(/expanded/);
  await expect(chip).toHaveText('Full prompt');
});

test('a drag that leaves a selection inside the prompt text does not toggle the turn', async ({ page }) => {
  const turn = await openFirstTurn(page);

  await page.evaluate((selector) => {
    const el = document.querySelector(`${selector} .prompt-turn-prompt .msg-text`);
    const range = document.createRange();
    range.selectNodeContents(el);
    const selection = window.getSelection();
    selection.removeAllRanges();
    selection.addRange(range);
    // The click the reader's release produces, over the selected text.
    el.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, clientX: 100, clientY: 300 }));
  }, TURNS);

  await expect(turn).not.toHaveClass(/expanded/);
  await expect(turn.locator('.prompt-turn-header')).toHaveAttribute('aria-expanded', 'false');
  // The selection is real (the guard suppressed the toggle, the browser did not clear it).
  expect(await page.evaluate(() => String(window.getSelection() || '').trim().length)).toBeGreaterThan(0);
});

test('a press that travelled more than 10 px off the card does not toggle the turn', async ({ page }) => {
  const turn = await openFirstTurn(page);

  await page.evaluate((selector) => {
    const header = document.querySelector(`${selector} .prompt-turn-header`);
    header.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, button: 0, clientX: 100, clientY: 300 }));
    // 40 px of travel: a drag, not a tap.
    header.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, clientX: 140, clientY: 300 }));
  }, TURNS);
  await expect(turn).not.toHaveClass(/expanded/);

  // …and the same press WITHOUT the travel is still a tap (the guard refuses drags, not taps).
  await page.evaluate((selector) => {
    const header = document.querySelector(`${selector} .prompt-turn-header`);
    header.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, button: 0, clientX: 100, clientY: 300 }));
    header.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, clientX: 103, clientY: 302 }));
  }, TURNS);
  await expect(turn).toHaveClass(/expanded/);
});

test('a motionless press held ~700 ms on the prompt text does not toggle the turn', async ({ page }) => {
  const turn = await openFirstTurn(page);
  const promptText = turn.locator('.prompt-turn-prompt .msg-text');
  const box = await promptText.boundingBox();
  expect(box).not.toBeNull();
  const x = Math.round(box.x + box.width / 2);
  const y = Math.round(box.y + box.height / 2);

  // The guard reads the press DURATION from the two events' own timeStamps, so the hold is an INPUT to the
  // gesture, not a settle: the press and its release are dispatched with the event clock 700 ms apart and
  // nothing sleeps (test-timing-lint TM-1 forbids page.waitForTimeout in a browser spec, and a faked
  // page.clock suppresses the browser's touch -> click synthesis entirely, which would make this vacuous).
  // The same hold driven as a real CDP touch was measured with holdMs 700 and did not toggle the turn.
  const press = (heldMs) => page.evaluate(({ selector, heldMs: held }) => {
    const header = document.querySelector(`${selector} .prompt-turn-header`);
    const seen = {};
    for (const type of ['pointerdown', 'click']) {
      header.addEventListener(type, (ev) => { seen[type] = ev.timeStamp; }, true);
    }
    const at = { bubbles: true, cancelable: true, clientX: 100, clientY: 300 };
    const down = new PointerEvent('pointerdown', { ...at, button: 0, pointerType: 'touch' });
    Object.defineProperty(down, 'timeStamp', { value: 1000 });
    header.dispatchEvent(down);
    // The release, on the same event clock — motionless, 700 ms later.
    const release = new MouseEvent('click', at);
    Object.defineProperty(release, 'timeStamp', { value: 1000 + held });
    header.dispatchEvent(release);
    return seen;
  }, { selector: TURNS, heldMs });

  const longHold = await press(700);
  // Non-vacuity: the click really reached the header, and it really was a long press on the event clock.
  expect(longHold.click).toBe(1700);
  expect(longHold.pointerdown).toBe(1000);

  await expect(turn).not.toHaveClass(/expanded/);
  await expect(turn.locator('.prompt-turn-header')).toHaveAttribute('aria-expanded', 'false');

  // …and a press under the threshold is still a tap, so the rule does not swallow taps.
  await press(120);
  await expect(turn).toHaveClass(/expanded/);
});

test('a scroll started on the card does not toggle the turn', async ({ page }) => {
  const turn = await openFirstTurn(page);
  // The transcript opens at the bottom (openTranscript), where scrollTop can only go DOWN — move up so the
  // scroller genuinely changes between the press and the click.
  await page.evaluate(() => { document.getElementById('detail-messages').scrollTop -= 80; });
  await frame(page);

  const moved = await page.evaluate((selector) => {
    const header = document.querySelector(`${selector} .prompt-turn-header`);
    const box = document.getElementById('detail-messages');
    const before = box.scrollTop;
    header.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, button: 0, clientX: 100, clientY: 300 }));
    box.scrollTop -= 40; // the transcript moved between down and up
    header.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, clientX: 101, clientY: 301 }));
    return { before, after: box.scrollTop };
  }, TURNS);
  expect(moved.after).not.toBe(moved.before); // the scroll really happened

  await expect(turn).not.toHaveClass(/expanded/);
});

test('a toggle keeps the tapped turn at the same screen position (no reading jump)', async ({ page }) => {
  const turn = await openFirstTurn(page);
  // Park the turn near the top of the transcript viewport, mid-scroll: content ABOVE it is what a reading
  // anchor pins, and nothing about the fold may move it.
  await scrollToTopOffset(page, turn, 120);
  const readTop = () => turn.evaluate((el) => el.getBoundingClientRect().top);
  const before = await readTop();

  await turn.locator('.prompt-turn-prompt .msg-text').tap();
  await expect(turn).toHaveClass(/expanded/);
  await frame(page);
  const expandedTop = await readTop();
  expect(Math.abs(expandedTop - before)).toBeLessThanOrEqual(2);

  await turn.locator('.prompt-turn-prompt .msg-text').tap();
  await expect(turn).not.toHaveClass(/expanded/);
  await frame(page);
  const collapsedTop = await readTop();
  expect(Math.abs(collapsedTop - before)).toBeLessThanOrEqual(2);
});

test('exactly one control in the turn header is the turn toggle, and the chevron is decoration', async ({ page }) => {
  const turn = await openFirstTurn(page);
  const header = turn.locator('.prompt-turn-header');

  // ONE element exposes the toggle: the header itself. No second role=button is nested inside it next to
  // the chevron, and the header's accessible name is the action, never the prompt dump.
  await expect(turn.locator('.prompt-turn-header[role="button"]')).toHaveCount(1);
  await expect(turn.locator('.prompt-turn-header [role="button"]')).toHaveCount(0);
  await expect(header).toHaveAttribute('tabindex', '0');
  await expect(header).toHaveAttribute('aria-label', 'Show replies');
  await expect(turn.locator('.prompt-turn-chevron')).toHaveAttribute('aria-hidden', 'true');

  await header.tap();
  await expect(header).toHaveAttribute('aria-expanded', 'true');
  await expect(header).toHaveAttribute('aria-label', 'Hide replies');

  // Enter and Space still toggle from the keyboard.
  await page.keyboard.press('Enter');
  await expect(turn).not.toHaveClass(/expanded/);
  await page.keyboard.press('Space');
  await expect(turn).toHaveClass(/expanded/);
});

test('Full log keeps the row form: it renders no turn header and no chevron to wire', async ({ page }) => {
  const turn = await openFirstTurn(page);
  await expect(turn.locator('.prompt-turn-header')).toHaveCount(1);

  await page.locator('#detail-timeline-toggle [data-timeline-mode="normal"]').click();
  await expect(page.locator('#detail-messages')).toHaveAttribute('data-timeline-mode', 'normal');

  await expect(page.locator('#detail-messages .prompt-turn-header')).toHaveCount(0);
  await expect(page.locator('#detail-messages .prompt-turn-chevron')).toHaveCount(0);
  await expect(page.locator('#detail-messages .message-row').first()).toBeVisible();
});
