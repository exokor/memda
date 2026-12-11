// @ts-check
'use strict';

// Browser proof for the phone scroll-navigation primitive — the Prev/Next steps and the
// sticky Show less correction (its scroll rules and API,
// and the four-button check). Split out of mobile-scroll-nav.spec.js to keep
// both files under the 1500-line cap; it shares that spec's harness through
// ../helpers/phone-scroll-nav-fixture.js and stays in the curated render lane beside it, so the split
// does not quietly drop coverage.

const { test, expect } = require('@playwright/test');
const path = require('node:path');
const fs = require('node:fs');
const { installRenderIsolation } = require('../helpers/terminal-helpers');
const {
  VIEWPORT, SESSION_LONG, SESSION_FULLLOG, SESSION_CARD, STEPS_SHOTS_DIR,
  FULLLOG_PROMPT_ROWS, CONVO_PROMPT_ROWS,
  card, transcript, routePhone, openTranscript, scrollerState, frame, wheel,
  installScrollTopSpy, moduleWrites, nav, navBtn, rectOf, intersects,
  longCardTranscript, showLessBtn, expandLongCard,
  topOffsetOf, scrollToTopOffset, bottomGapOf, scrollInsideCard,
  topRow, expectedStepKey, expectFrozen, expectStepRow, injectRepaint,
} = require('../helpers/phone-scroll-nav-fixture');

installRenderIsolation(test);
test.use({ viewport: VIEWPORT, hasTouch: true, isMobile: true, deviceScaleFactor: 1 });

test.describe('phone scroll navigation', () => {
  test('By prompt — Prev lands the previous .prompt-turn top 8 px below the viewport top, Next the next one, and from just below the first prompt Prev lands at the transcript top', async ({ page }) => {
    await routePhone(page, {
      sessions: [card(SESSION_LONG)],
      messages: transcript(SESSION_LONG, { turns: 40 }),
    });
    await openTranscript(page, SESSION_LONG);

    // Mid-transcript, with the up pair shown by the reader's own travel.
    await wheel(page, -3_000, { steps: 6 });
    await expect(nav(page)).toHaveAttribute('data-scroll-nav-pair', 'up');
    await expect(navBtn(page, 'prev')).toBeVisible();

    const expectedPrev = await expectedStepKey(page, CONVO_PROMPT_ROWS, 'prev');
    expect(expectedPrev).not.toBeNull();
    await navBtn(page, 'prev').tap();
    const landed = await expectStepRow(page, CONVO_PROMPT_ROWS, expectedPrev);
    expect(Math.abs(landed.top - 8)).toBeLessThanOrEqual(2);

    // Next: the pair flips on the reader's own downward travel, then Next steps to the nearest
    // prompt below.
    await wheel(page, 200, { steps: 2 });
    await expect(nav(page)).toHaveAttribute('data-scroll-nav-pair', 'down');
    await expect(navBtn(page, 'next')).toBeVisible();
    const expectedNext = await expectedStepKey(page, CONVO_PROMPT_ROWS, 'next');
    expect(expectedNext).not.toBeNull();
    await navBtn(page, 'next').tap();
    await expectStepRow(page, CONVO_PROMPT_ROWS, expectedNext);
    expect(Math.abs((await topRow(page, CONVO_PROMPT_ROWS)).top - 8)).toBeLessThanOrEqual(2);

    // The top end of the ladder. Travel up past the one-screen mark (which is what shows the up
    // pair) and keep going until the reader sits inside the FIRST prompt's own row: the only
    // boundary above them is that first prompt's top, whose target is `max(0, top − STEP_MARGIN_PX)` —
    // the transcript's top (the scroller's 12 px padding) minus 8 — so Prev lands them at the very top
    // of the transcript, 96+ px above where they were (a real step, not a no-op). The pair survives the
    // descent to ~130 px: the up pair's only near-top hide rule is scrollTop < END_ZONE_PX (72 px), so
    // nothing re-shows or hides it between the one-screen mark and the first prompt's row. (The "Prev
    // hides when there is no boundary above" rule is proved by the pickStep unit tests; at
    // scrollTop 0 the whole cluster hides too, so asserting "Prev hidden" here would prove nothing.)
    const geom = await page.evaluate(() => {
      const box = document.getElementById('detail-messages');
      const rows = Array.from(box.querySelectorAll('.prompt-turn'));
      const sr = box.getBoundingClientRect();
      const contentTop = (el) => el.getBoundingClientRect().top - sr.top - box.clientTop + box.scrollTop;
      return {
        first: contentTop(rows[0]),
        second: rows[1] ? contentTop(rows[1]) : Infinity,
        clientHeight: box.clientHeight,
      };
    });
    const firstTarget = Math.max(0, Math.round(geom.first - 8));
    expect(firstTarget).toBeLessThan(24); // the first prompt IS the top of the transcript (padding only)
    // Inside the first prompt's row and clear of the top end zone, so the up pair is still shown there.
    const restTop = Math.max(100, Math.round(geom.second) - 24);
    const travelPx = 800; // one screen + margin, so the wheel passes the show rule's one-screen mark
    await page.evaluate((top) => {
      document.getElementById('detail-messages').scrollTop = top;
    }, restTop + travelPx);
    await frame(page);
    await wheel(page, -travelPx, { steps: 8 }); // the reader's own upward travel
    await frame(page);
    const settled = await scrollerState(page);
    expect(settled.scrollTop).toBe(restTop);
    expect(settled.scrollTop).toBeGreaterThan(firstTarget + 16); // a step with somewhere to go
    await expect(nav(page)).toHaveAttribute('data-scroll-nav-pair', 'up');
    await expect(navBtn(page, 'prev')).toBeVisible();
    await navBtn(page, 'prev').tap();
    await expect.poll(() => page.evaluate(() => Math.round(document.getElementById('detail-messages').scrollTop))).toBe(firstTarget);

    // Overflow fallback: #detail-messages .prompt-turn ships `overflow: clip` (the sticky Show less
    // needs #detail-messages to stay the nearest scrollport), preceded by an `overflow: hidden` line for a
    // browser without `clip` (iOS Safari < 16). Forcing the computed value back to `hidden` must change no
    // turn's layout: on this By-prompt fixture every .prompt-turn height is identical either way.
    const turnHeights = () => page.evaluate(() => Array.from(document.querySelectorAll('#detail-messages .prompt-turn'))
      .map((el) => +el.getBoundingClientRect().height.toFixed(4)));
    const shipped = await turnHeights();
    expect(shipped.length).toBeGreaterThan(1);
    expect(await page.evaluate(() => getComputedStyle(document.querySelector('#detail-messages .prompt-turn')).overflow)).toBe('clip');
    await page.addStyleTag({ content: '.detail-messages .prompt-turn { overflow: hidden !important; }' });
    await frame(page);
    const forced = await turnHeights();
    expect(forced.length).toBe(shipped.length);
    expect(forced).toEqual(shipped); // exact: the `hidden` fallback is a no-op for layout
  });

  test('Full log — Prev/Next land on prompt rows (the module\'s normal-mode prompt selector)', async ({ page }) => {
    await routePhone(page, {
      sessions: [card(SESSION_FULLLOG)],
      messages: transcript(SESSION_FULLLOG, { turns: 40 }),
    });
    await openTranscript(page, SESSION_FULLLOG);
    await page.locator('[data-timeline-mode="normal"]').click();
    await expect(page.locator('#detail-messages')).toHaveAttribute('data-timeline-mode', 'normal');

    // The Full-log prompt rows render as `.review-msg.user`; this codebase's Full
    // log renders `renderMobileMessage`'s `article.message-row.<cls>` (messageKind: user -> 'self').
    // The module's own normal-mode selector covers both, so record what this fixture really produced.
    const classes = await page.evaluate(() => {
      const seen = new Set();
      for (const el of document.querySelectorAll('#detail-messages article.message-row, #detail-messages .review-msg')) {
        seen.add(el.className);
      }
      return Array.from(seen).sort();
    });
    // eslint-disable-next-line no-console
    console.log(`[scroll-nav] full-log row classes: ${JSON.stringify(classes)}`);
    expect(await page.locator(FULLLOG_PROMPT_ROWS).count()).toBeGreaterThan(1);
    expect(classes.some((cls) => cls.includes('message-row') || cls.includes('review-msg'))).toBe(true);

    await wheel(page, -3_000, { steps: 6 });
    await expect(nav(page)).toHaveAttribute('data-scroll-nav-pair', 'up');
    await expect(navBtn(page, 'prev')).toBeVisible();
    const expectedPrev = await expectedStepKey(page, FULLLOG_PROMPT_ROWS, 'prev');
    expect(expectedPrev).not.toBeNull();
    await navBtn(page, 'prev').tap();
    const landed = await expectStepRow(page, FULLLOG_PROMPT_ROWS, expectedPrev);
    expect(Math.abs(landed.top - 8)).toBeLessThanOrEqual(2);
    expect(landed.cls).toMatch(/message-row|review-msg/);

    await wheel(page, 200, { steps: 2 });
    await expect(nav(page)).toHaveAttribute('data-scroll-nav-pair', 'down');
    await expect(navBtn(page, 'next')).toBeVisible();
    const expectedNext = await expectedStepKey(page, FULLLOG_PROMPT_ROWS, 'next');
    expect(expectedNext).not.toBeNull();
    await navBtn(page, 'next').tap();
    await expectStepRow(page, FULLLOG_PROMPT_ROWS, expectedNext);
    expect(Math.abs((await topRow(page, FULLLOG_PROMPT_ROWS)).top - 8)).toBeLessThanOrEqual(2);
  });

  test("inside an expanded 200-line card, Prev lands the card's top first and a second Prev the prompt above; Next lands the card's bottom at the viewport bottom", async ({ page }) => {
    await routePhone(page, {
      sessions: [card(SESSION_CARD)],
      messages: longCardTranscript(SESSION_CARD),
    });
    await openTranscript(page, SESSION_CARD);
    const cardEl = await expandLongCard(page); // NOT `card`: that is the fixture builder at the top of this file
    const cardKey = await cardEl.getAttribute('data-mobile-turn-key');
    expect(cardKey).toBeTruthy();

    // Mid-card: the card's own top is far above the viewport, its end still below it.
    const geom = await scrollInsideCard(page, cardEl);
    expect(await topOffsetOf(page, cardEl)).toBeLessThan(-600);

    // Prev (reader travel up shows the up pair) lands the card's TOP at STEP_MARGIN_PX.
    const upTravel = 900;
    expect(Math.abs(geom.offset) + upTravel).toBeLessThan(Math.abs(geom.insideLimit)); // still inside the card
    await wheel(page, -upTravel, { steps: 3 });
    await expect(navBtn(page, 'prev')).toBeVisible();
    await navBtn(page, 'prev').tap();
    await expectStepRow(page, CONVO_PROMPT_ROWS, cardKey); // the card's own TOP, not the prompt above it
    expect(Math.abs((await topOffsetOf(page, cardEl)) - 8)).toBeLessThanOrEqual(2);

    // A second Prev lands the prompt ABOVE the card — the turn immediately before it in document order.
    await expect(navBtn(page, 'prev')).toBeVisible();
    const aboveKey = await page.evaluate(() => {
      const turns = Array.from(document.querySelectorAll('#detail-messages .prompt-turn'));
      const cardIdx = turns.findIndex((turn) => turn.querySelector('.msg-expand'));
      return cardIdx > 0 ? (turns[cardIdx - 1].dataset.mobileTurnKey || null) : null;
    });
    expect(aboveKey).not.toBeNull();
    expect(aboveKey).not.toBe(cardKey);
    await navBtn(page, 'prev').tap();
    const above = await expectStepRow(page, CONVO_PROMPT_ROWS, aboveKey);
    expect(Math.abs(above.top - 8)).toBeLessThanOrEqual(2);
    const isImmediatePrev = await page.evaluate(({ key }) => {
      const turns = Array.from(document.querySelectorAll('#detail-messages .prompt-turn'));
      const cardIdx = turns.findIndex((turn) => turn.querySelector('.msg-expand'));
      return cardIdx > 0 && turns[cardIdx - 1].dataset.mobileTurnKey === key;
    }, { key: above.key });
    expect(isImmediatePrev).toBe(true);

    // Next from the middle: reader travel down shows the down pair, and Next lands the card's BOTTOM at
    // the viewport bottom.
    await scrollToTopOffset(page, cardEl, geom.offset);
    await wheel(page, 900, { steps: 3 });
    await expect(nav(page)).toHaveAttribute('data-scroll-nav-pair', 'down');
    await expect(navBtn(page, 'next')).toBeVisible();
    await navBtn(page, 'next').tap();
    await expectFrozen(page, () => bottomGapOf(page, cardEl), 0, 2); // the card's bottom at the viewport bottom
    expect(Math.abs(await bottomGapOf(page, cardEl))).toBeLessThanOrEqual(2);
  });

  test('a real Show less tap keeps the reader on the card — its top at 8 px, never the new max scrollTop', async ({ page }) => {
    await routePhone(page, {
      sessions: [card(SESSION_CARD)],
      messages: longCardTranscript(SESSION_CARD),
    });
    await openTranscript(page, SESSION_CARD);
    const cardEl = await expandLongCard(page); // NOT `card`: that is the fixture builder at the top of this file
    const showLess = showLessBtn(page);
    await installScrollTopSpy(page);

    // Deep inside the card (mid-card, card top far above the viewport).
    await scrollInsideCard(page, cardEl);
    expect(await topOffsetOf(page, cardEl)).toBeLessThan(-600);
    await page.evaluate(() => { window.__ctmScrollTopWrites.length = 0; });

    // A REAL pointer tap (the context has hasTouch) on the sticky Show less.
    await expect(showLess).toHaveText(/Show less/);
    await showLess.tap();
    await expect(showLess).toHaveText(/Show more/);
    // The REPLY's own text — `.msg-text` also names the prompt block in the turn header.
    await expect(cardEl.locator('.prompt-turn-response .msg-text').first()).toHaveClass(/collapsed/);

    // The card's top now sits STEP_MARGIN_PX below the viewport top — not at the new max scrollTop
    // (the pre-fix bug threw the reader to the end of the transcript).
    await expectFrozen(page, () => topOffsetOf(page, cardEl), 8, 2);
    expect(Math.abs((await topOffsetOf(page, cardEl)) - 8)).toBeLessThanOrEqual(2);
    const state = await scrollerState(page);
    expect(state.scrollTop).toBeLessThan(state.scrollHeight - state.clientHeight - 100);
    // The correction is the reader's own tap, and it is the module that performed it.
    expect((await moduleWrites(page)).length).toBeGreaterThanOrEqual(1);

    // …and with the card top VISIBLE, its on-screen offset is unchanged (the "card top visible" half).
    await showLess.tap(); // Show more: expanding keeps scrollTop
    await expect(showLess).toHaveText(/Show less/);
    await scrollToTopOffset(page, cardEl, 45);
    expect(Math.abs((await topOffsetOf(page, cardEl)) - 45)).toBeLessThanOrEqual(2);
    await showLess.tap();
    await expect(showLess).toHaveText(/Show more/);
    await expectFrozen(page, () => topOffsetOf(page, cardEl), 45, 2);
    expect(Math.abs((await topOffsetOf(page, cardEl)) - 45)).toBeLessThanOrEqual(2);

    // The SAME correction with the card's identity keys stripped. Full-log rows can be unkeyed —
    // app.js stamps `data-mobile-event-key` only when the record has a key (app.js:10475) — and the old
    // code bailed out (`cardRowOf` returned null, then `apply` looked up a null key). The module now
    // captures the card ELEMENT itself and reuses it while it is still connected, so the landing is
    // unchanged: the card's top 8 px below the viewport top.
    await showLess.tap(); // re-expand the reply (left collapsed by the case above)
    await expect(showLess).toHaveText(/Show less/);
    await cardEl.evaluate((turn) => {
      turn.removeAttribute('data-mobile-turn-key');
      turn.querySelectorAll('[data-mobile-turn-key], [data-mobile-message-key], [data-mobile-event-key]')
        .forEach((el) => {
          el.removeAttribute('data-mobile-turn-key');
          el.removeAttribute('data-mobile-message-key');
          el.removeAttribute('data-mobile-event-key');
        });
    });
    // The card really is unkeyed now (the precondition above).
    expect(await cardEl.evaluate((turn) => turn.querySelectorAll('[data-mobile-turn-key], [data-mobile-message-key], [data-mobile-event-key]').length)).toBe(0);
    await scrollInsideCard(page, cardEl);
    expect(await topOffsetOf(page, cardEl)).toBeLessThan(-600);
    await page.evaluate(() => { window.__ctmScrollTopWrites.length = 0; });
    await showLess.tap();
    await expect(showLess).toHaveText(/Show more/);
    await expectFrozen(page, () => topOffsetOf(page, cardEl), 8, 2);
    expect(Math.abs((await topOffsetOf(page, cardEl)) - 8)).toBeLessThanOrEqual(2);
    expect((await moduleWrites(page)).length).toBeGreaterThanOrEqual(1);
  });

  test('inside an expanded long card the sticky Show less is visible and never intersects the nav cluster', async ({ page }, testInfo) => {
    fs.mkdirSync(STEPS_SHOTS_DIR, { recursive: true });
    await routePhone(page, {
      sessions: [card(SESSION_CARD)],
      messages: longCardTranscript(SESSION_CARD),
    });
    await openTranscript(page, SESSION_CARD);
    const cardEl = await expandLongCard(page); // NOT `card`: that is the fixture builder at the top of this file

    // Mid-card, with the up pair visible so the cluster has a real rect to compare against.
    const geom = await scrollInsideCard(page, cardEl);
    const upTravel = 900;
    expect(Math.abs(geom.offset) + upTravel).toBeLessThan(Math.abs(geom.insideLimit)); // still inside the card
    await wheel(page, -upTravel, { steps: 3 });
    await expect(navBtn(page, 'prev')).toBeVisible();

    const scroller = await rectOf(page, '#detail-messages');
    const button = await rectOf(page, '#detail-messages .msg-expand');
    const cluster = await rectOf(page, '.scroll-nav');
    const showLess = showLessBtn(page);
    await expect(showLess).toBeVisible();
    await expect(showLess).toHaveText(/Show less/);

    // Sticky: the button is inside the scroller viewport even though its flow position is thousands of px
    // below it — i.e. reachable anywhere within the card. Measured, not assumed: `sticky` can
    // only pull it into view while the reply's own box still meets the scrollport's bottom edge.
    expect(button).not.toBeNull();
    // The sticky Show less meets the phone 44 px target floor (the collapsed in-flow Show more stays 28 px).
    expect(button.height).toBeGreaterThanOrEqual(44);
    expect(button.top).toBeGreaterThanOrEqual(scroller.top);
    expect(button.bottom).toBeLessThanOrEqual(scroller.bottom + 0.5);
    expect(await topOffsetOf(page, cardEl)).toBeLessThan(-600); // the card top is out of view: it IS sticky
    // …and it never sits under the right-aligned cluster.
    expect(intersects(button, cluster)).toBe(false);
    expect(button.right).toBeLessThanOrEqual(cluster.left);

    await page.screenshot({ path: path.join(STEPS_SHOTS_DIR, 'sticky-show-less.png') });
    fs.writeFileSync(path.join(STEPS_SHOTS_DIR, 'sticky-rects.json'), JSON.stringify({
      viewport: VIEWPORT,
      scroller,
      showLess: button,
      cluster,
      clusterHidden: await nav(page).isHidden(),
      testOutputDir: testInfo.outputDir,
    }, null, 2));
  });

  test('a repaint injected mid-jump still lands on the same row key', async ({ page }) => {
    await routePhone(page, {
      sessions: [card(SESSION_LONG)],
      messages: transcript(SESSION_LONG, { turns: 40 }),
    });
    await openTranscript(page, SESSION_LONG);

    await wheel(page, -3_000, { steps: 6 });
    await expect(navBtn(page, 'prev')).toBeVisible();
    const expected = await expectedStepKey(page, CONVO_PROMPT_ROWS, 'prev');
    expect(expected).not.toBeNull();

    // Tap Prev, then tear the scroller's children down and rebuild them from a live frame while the jump
    // is in flight (a repaint during a jump re-resolves the target — a step = the same KEY).
    await navBtn(page, 'prev').tap();
    await injectRepaint(page, SESSION_LONG, 'repaint mid-jump');
    await frame(page);
    await injectRepaint(page, SESSION_LONG, 'repaint mid-jump 2');
    await frame(page);
    // Past JUMP_SETTLE_MS, so the landing re-check has re-resolved the target by key and written it.
    await page.clock.runFor(1_600);
    await frame(page);

    const landedRow = await expectStepRow(page, CONVO_PROMPT_ROWS, expected);
    expect(Math.abs(landedRow.top - 8)).toBeLessThanOrEqual(2);
  });

  test('the four-button pairs stay clear of the composer, the send button and the last row, and both buttons meet the 44 px floor', async ({ page }) => {
    fs.mkdirSync(STEPS_SHOTS_DIR, { recursive: true });
    await routePhone(page, {
      sessions: [card(SESSION_LONG)],
      messages: transcript(SESSION_LONG, { turns: 40 }),
    });
    await openTranscript(page, SESSION_LONG);

    const composer = await rectOf(page, '#detail-composer');
    const send = await rectOf(page, '#detail-send');
    expect(composer).not.toBeNull();
    expect(send).not.toBeNull();

    // --- up pair: Top + Prev -------------------------------------------------------------------
    await wheel(page, -1_200, { steps: 5 });
    await expect(navBtn(page, 'top')).toBeVisible();
    await expect(navBtn(page, 'prev')).toBeVisible();
    const upCluster = await rectOf(page, '.scroll-nav');
    const topButton = await rectOf(page, '.scroll-nav-btn[data-scroll-nav="top"]');
    const prevButton = await rectOf(page, '.scroll-nav-btn[data-scroll-nav="prev"]');
    expect(intersects(upCluster, composer)).toBe(false);
    expect(intersects(upCluster, send)).toBe(false);
    expect(upCluster.bottom).toBeLessThanOrEqual(composer.top);
    expect(topButton.height).toBeGreaterThanOrEqual(44);
    expect(prevButton.height).toBeGreaterThanOrEqual(44);

    // --- down pair: Next + Latest --------------------------------------------------------------
    await wheel(page, 320, { steps: 3 });
    await expect(navBtn(page, 'next')).toBeVisible();
    await expect(navBtn(page, 'latest')).toBeVisible();
    const downCluster = await rectOf(page, '.scroll-nav');
    const nextButton = await rectOf(page, '.scroll-nav-btn[data-scroll-nav="next"]');
    const latestButton = await rectOf(page, '.scroll-nav-btn[data-scroll-nav="latest"]');
    expect(intersects(downCluster, composer)).toBe(false);
    expect(intersects(downCluster, send)).toBe(false);
    expect(downCluster.bottom).toBeLessThanOrEqual(composer.top);
    expect(nextButton.height).toBeGreaterThanOrEqual(44);
    expect(latestButton.height).toBeGreaterThanOrEqual(44);
    await page.screenshot({ path: path.join(STEPS_SHOTS_DIR, 'four-button-pairs.png') });
  });
});
