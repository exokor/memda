// @ts-check
'use strict';

// Browser proof for the phone scroll-navigation primitive — the Top/Latest jump cluster.
//
// The harness (routePhone / openTranscript / the scroll drivers / the geometry spies) is shared with
// the step spec and lives in ../helpers/phone-scroll-nav-fixture.js. Scrolling is driven with
// `page.mouse.wheel` (counted as user input) plus ONE real touch drag via CDP for the "reaching
// the bottom by swipe" half. Screenshots land in the phone-scroll-nav shots/
// — outside the repo tree (that directory is in .git/info/exclude), so this spec writes no in-tree
// artefacts.

const { test, expect } = require('@playwright/test');
const path = require('node:path');
const fs = require('node:fs');
const { installRenderIsolation } = require('../helpers/terminal-helpers');
const {
  VIEWPORT, SCROLLER_POINT, SHOTS_DIR,
  SESSION_LONG, SESSION_SHORT, SESSION_FULLLOG, T0,
  card, transcript, olderMessages, routePhone, openTranscript, scrollerState,
  frame, wheel, touchDrag, idleOut,
  installScrollTopSpy, moduleWrites, installScrollToSpy, scrollToCalls, tapJump, toBottom, parkAtBottom,
  nav, navBtn, rectOf, intersects,
} = require('../helpers/phone-scroll-nav-fixture');

installRenderIsolation(test);
test.use({ viewport: VIEWPORT, hasTouch: true, isMobile: true, deviceScaleFactor: 1 });

test.describe('phone scroll navigation', () => {
  test('nothing is shown after open (at bottom) and after three seconds of rest', async ({ page }) => {
    await routePhone(page, {
      sessions: [card(SESSION_LONG)],
      messages: transcript(SESSION_LONG, { turns: 40 }),
    });
    await openTranscript(page, SESSION_LONG);

    // The cluster exists (the module is installed) but shows nothing while the reader is at the bottom.
    await expect(nav(page)).toHaveCount(1);
    await expect(nav(page)).toBeHidden();
    await expect(navBtn(page, 'top')).toBeHidden();
    await expect(navBtn(page, 'latest')).toBeHidden();

    // Nowhere else either: from the top of the transcript, at rest.
    await page.evaluate(() => { document.getElementById('detail-messages').scrollTop = 0; });
    await frame(page);
    await expect(nav(page)).toBeHidden();

    // And three seconds of rest changes nothing: run the module's own idle clock past IDLE_HIDE_MS
    // (the causal event that could show or hide a control) and read the state again.
    await page.clock.runFor(3_200);
    await frame(page);
    await expect(nav(page)).toBeHidden();
  });

  test('a transcript shorter than two screens never shows a control', async ({ page }) => {
    await routePhone(page, {
      sessions: [card(SESSION_SHORT)],
      messages: [
        { role: 'user', text: 'Short session.', timestamp: new Date(T0).toISOString(), uuid: 'short-p' },
        { role: 'assistant', text: 'One short reply.', timestamp: new Date(T0 + 1000).toISOString(), uuid: 'short-a' },
      ],
    });
    await openTranscript(page, SESSION_SHORT);

    const state = await scrollerState(page);
    expect(state.screens).toBeLessThan(2);

    await wheel(page, -400, { steps: 2 });
    await wheel(page, 400, { steps: 2 });
    await frame(page);
    await expect(nav(page)).toBeHidden();
    await expect(navBtn(page, 'top')).toBeHidden();
    await expect(navBtn(page, 'latest')).toBeHidden();
    // Read the scroller NOW — not the value captured before the wheels (a vacuous check otherwise).
    expect((await scrollerState(page)).scrollTop).toBe(0);
  });

  test('up travel shows Top, a reversal shows Latest, the end zones and the idle timer hide both', async ({ page }) => {
    await routePhone(page, {
      sessions: [card(SESSION_LONG)],
      messages: transcript(SESSION_LONG, { turns: 40 }),
    });
    await openTranscript(page, SESSION_LONG);

    const start = await scrollerState(page);
    expect(start.atBottom).toBe(true);

    // A user scroll up of more than one screen + 48 px shows the up pair.
    await wheel(page, -900, { steps: 5 }); // one screen (619) + 281 px, in five wheel events
    const up = await scrollerState(page);
    expect(up.scrollTop).toBeGreaterThanOrEqual(start.clientHeight);
    await expect(navBtn(page, 'top')).toBeVisible();
    // Prev shows with Top — there are prompt boundaries above this position.
    await expect(navBtn(page, 'prev')).toBeVisible();
    await expect(navBtn(page, 'latest')).toBeHidden();
    await expect(nav(page)).toHaveAttribute('data-scroll-nav-pair', 'up');

    // Scrolling down ≥ 48 px hides Top and shows Latest (the pair flips).
    await wheel(page, 200, { steps: 2 });
    await expect(navBtn(page, 'latest')).toBeVisible();
    await expect(navBtn(page, 'top')).toBeHidden();
    // Next shows with Latest — there are prompt boundaries below this position.
    await expect(navBtn(page, 'next')).toBeVisible();
    await expect(nav(page)).toHaveAttribute('data-scroll-nav-pair', 'down');

    // 2.5 s after the last scroll event the pair hides: run the module's idle clock past it.
    await idleOut(page);
    await frame(page);
    await expect(nav(page)).toBeHidden();

    // Within END_ZONE_PX of the bottom nothing shows, even on a fresh scroll.
    await wheel(page, 400, { steps: 3 });
    await frame(page);
    await wheel(page, 6_000, { steps: 6 }); // the end zone of the transcript
    const end = await scrollerState(page);
    expect(end.bottomGap).toBeLessThan(72);
    await expect(nav(page)).toBeHidden();

    // The end zone at the top: scrolling up from the very top keeps the up pair hidden.
    await wheel(page, -6_000, { steps: 6 });
    await frame(page);
    await wheel(page, -300, { steps: 2 });
    const top = await scrollerState(page);
    expect(top.scrollTop).toBeLessThan(72);
    await expect(nav(page)).toBeHidden();
  });

  test('Top lands at 0 and Latest lands at the bottom, both by a smooth scroll', async ({ page }) => {
    await routePhone(page, {
      sessions: [card(SESSION_LONG)],
      messages: transcript(SESSION_LONG, { turns: 40 }),
    });
    await openTranscript(page, SESSION_LONG);
    await installScrollToSpy(page);

    // Up more than 3 screens, so the Top jump is the instant + last-screen-smooth branch.
    await wheel(page, -2_200, { steps: 6 });
    await expect(navBtn(page, 'top')).toBeVisible();

    // Tap Top: the jump lands at 0 (the poll owns the wait — no wall-clock budget), by an animated
    // `scrollTo` to 0 rather than a direct write.
    await page.evaluate(() => { window.__ctmScrollToCalls.length = 0; });
    await navBtn(page, 'top').click();
    await expect.poll(() => page.evaluate(() => Math.round(document.getElementById('detail-messages').scrollTop))).toBe(0);
    expect(await scrollToCalls(page)).toContainEqual({ top: 0, behavior: 'smooth' });

    // Now scroll down far from the top so the down pair shows, then tap Latest.
    await wheel(page, 1_400, { steps: 5 });
    await expect(navBtn(page, 'latest')).toBeVisible();

    await page.evaluate(() => { window.__ctmScrollToCalls.length = 0; });
    await navBtn(page, 'latest').click();
    await expect.poll(() => scrollerState(page).then((s) => s.bottomGap)).toBeLessThan(2);
    const latestTarget = await page.evaluate(() => {
      const box = document.getElementById('detail-messages');
      return Math.round(box.scrollHeight - box.clientHeight);
    });
    expect(await scrollToCalls(page)).toContainEqual({ top: latestTarget, behavior: 'smooth' });
  });

  test('a repaint keeps the scroller and cluster nodes, holds the anchor, and neither shows nor hides a pair', async ({ page }) => {
    await routePhone(page, {
      sessions: [card(SESSION_LONG)],
      messages: transcript(SESSION_LONG, { turns: 40 }),
    });
    await openTranscript(page, SESSION_LONG);

    await wheel(page, -2_000, { steps: 5 });
    await expect(navBtn(page, 'top')).toBeVisible();

    // Hold references to the live nodes, then repaint three times. `memda-transcript-append` calls
    // renderUnifiedTimeline() directly (public/m/app.js:8322) — a full re-render of the same rows,
    // with no new message and no new identity key.
    await page.evaluate(() => {
      window.__scrollNavProbe = {
        scroller: document.getElementById('detail-messages'),
        cluster: document.querySelector('.scroll-nav'),
        top: Math.round(document.getElementById('detail-messages').scrollTop),
      };
    });

    for (let i = 0; i < 3; i += 1) {
      await page.evaluate((sessionId) => {
        window.__CTM_MOBILE_TEST__.handleWsMessage({ type: 'memda-transcript-append', id: sessionId, recordType: 'memda_part', partType: 'thinking', text: `repaint ${Date.now()}` });
      }, SESSION_LONG);
      await frame(page);
    }
    await frame(page);

    const after = await page.evaluate(() => {
      const probe = window.__scrollNavProbe;
      const box = document.getElementById('detail-messages');
      const cluster = document.querySelector('.scroll-nav');
      return {
        sameScroller: box === probe.scroller,
        scrollerConnected: probe.scroller.isConnected,
        sameCluster: cluster === probe.cluster,
        clusterConnected: probe.cluster.isConnected,
        scrollTop: Math.round(box.scrollTop),
        before: probe.top,
        pair: cluster.dataset.scrollNavPair,
      };
    });

    expect(after.sameScroller).toBe(true);
    expect(after.scrollerConnected).toBe(true);
    expect(after.sameCluster).toBe(true);
    expect(after.clusterConnected).toBe(true);
    expect(Math.abs(after.scrollTop - after.before)).toBeLessThanOrEqual(3);
    // The repaint alone neither shows nor hides a pair: Top is still the pair in force.
    expect(after.pair).toBe('up');
    await expect(navBtn(page, 'top')).toBeVisible();
    await expect(navBtn(page, 'latest')).toBeHidden();
  });

  test('rows arriving while scrolled up count as unread, and reaching the bottom clears it', async ({ page }) => {
    await routePhone(page, {
      sessions: [card(SESSION_FULLLOG)],
      messages: transcript(SESSION_FULLLOG, { turns: 40 }),
      older: olderMessages(SESSION_FULLLOG),
      hasMore: true,
    });
    await openTranscript(page, SESSION_FULLLOG);

    // Full log: every message is its own keyed row, so three new assistant rows are three new keys.
    await page.locator('[data-timeline-mode="normal"]').click();
    await expect(page.locator('#detail-messages .message-row, #detail-messages .review-msg').first()).toBeVisible();
    const state = await scrollerState(page);
    expect(state.atBottom).toBe(true);

    // Away from the bottom (3 screens), the down pair shows on the reader's own travel.
    await wheel(page, -1_900, { steps: 6 }); // three screens up
    const away = await scrollerState(page);
    expect(away.bottomGap).toBeGreaterThanOrEqual(72);

    // Three new assistant rows arrive.
    await page.evaluate((sessionId) => {
      for (let i = 0; i < 3; i += 1) {
        window.__CTM_MOBILE_TEST__.handleWsMessage({
          type: 'stream-event',
          ctmSessionId: sessionId,
          eventId: `live-${i}`,
          eventType: 'assistant',
          timestamp: Date.now() + i,
          data: { type: 'assistant', text: `Live reply ${i + 1}: new output while reading.`, uuid: `live-${i}` },
        });
      }
    }, SESSION_FULLLOG);

    await expect(navBtn(page, 'latest')).toContainText('3 new');
    await expect(navBtn(page, 'latest')).toBeVisible();

    // Latest carries information, so it survives the idle timer: run the module's idle clock past it.
    await idleOut(page);
    await frame(page);
    await expect(navBtn(page, 'latest')).toContainText('3 new');
    await expect(navBtn(page, 'latest')).toBeVisible();

    // "Load earlier messages" PREPENDS rows: the count does not change.
    const loadOlder = page.locator('[data-detail-load-older]');
    await expect(loadOlder).toHaveCount(1);
    await loadOlder.click();
    await expect(page.locator('#detail-messages')).toContainText('Older prompt 1');
    await frame(page);
    await expect(navBtn(page, 'latest')).toContainText('3 new');

    // A swipe to the bottom clears it.
    await touchDrag(page, { from: { x: 195, y: 300 }, to: { x: 195, y: 120 }, steps: 4 });
    await touchDrag(page, { from: { x: 195, y: 300 }, to: { x: 195, y: 120 }, steps: 4 });
    await page.evaluate(() => { const box = document.getElementById('detail-messages'); box.scrollTop = box.scrollHeight; });
    await frame(page);
    await expect.poll(() => scrollerState(page).then((s) => s.bottomGap)).toBeLessThan(72);
    await expect(nav(page)).toBeHidden();

    // And no tap is needed to clear it: the count is gone, so a later down travel away from the bottom
    // shows the plain label rather than a stale count.
    await wheel(page, -900, { steps: 3 });
    await frame(page);
    await expect(navBtn(page, 'latest')).not.toContainText('3 new');
    await wheel(page, 300, { steps: 3 }); // still ≥ END_ZONE_PX from the bottom (1900 − 900 + 300)
    const downAgain = await scrollerState(page);
    expect(downAgain.bottomGap).toBeGreaterThanOrEqual(72);
    await expect(nav(page)).toHaveAttribute('data-scroll-nav-pair', 'down');
    await expect(navBtn(page, 'latest')).toBeVisible();
    await expect(navBtn(page, 'latest')).toHaveText(/Latest$/);
    await expect(navBtn(page, 'latest')).not.toContainText('3 new');
  });

  test('rows prepended above the anchor never light "New output"', async ({ page }) => {
    await routePhone(page, {
      sessions: [card(SESSION_FULLLOG)],
      messages: transcript(SESSION_FULLLOG, { turns: 40 }),
      older: olderMessages(SESSION_FULLLOG),
      hasMore: true,
    });
    await openTranscript(page, SESSION_FULLLOG);
    await page.locator('[data-timeline-mode="normal"]').click();
    await expect(page.locator('#detail-messages .message-row, #detail-messages .review-msg').first()).toBeVisible();

    // Away from the bottom with nothing unread: the down pair shows the caller's plain label.
    await wheel(page, -1_900, { steps: 6 });
    await wheel(page, 300, { steps: 2 });
    await expect(nav(page)).toHaveAttribute('data-scroll-nav-pair', 'down');
    await expect(navBtn(page, 'latest')).toHaveText(/Latest$/);

    // "Load earlier messages" grows scrollHeight by PREPENDING rows above the anchor. The last keyed row
    // is unchanged and un-grown, so no phantom "New output" may appear (scrollHeight growth
    // alone is not new output).
    const before = await scrollerState(page);
    await page.locator('[data-detail-load-older]').click();
    await expect(page.locator('#detail-messages')).toContainText('Older prompt 1');
    await frame(page);
    const after = await scrollerState(page);
    expect(after.scrollHeight).toBeGreaterThan(before.scrollHeight);
    await expect(navBtn(page, 'latest')).toHaveText(/Latest$/);
    await expect(navBtn(page, 'latest')).not.toContainText('New output');
  });

  test('the cluster never covers the composer, the send button or the last row', async ({ page }, testInfo) => {
    fs.mkdirSync(SHOTS_DIR, { recursive: true });
    await routePhone(page, {
      sessions: [card(SESSION_LONG)],
      messages: transcript(SESSION_LONG, { turns: 40 }),
    });
    await openTranscript(page, SESSION_LONG);

    const composer = await rectOf(page, '#detail-composer');
    const send = await rectOf(page, '#detail-send');
    expect(composer).not.toBeNull();
    expect(send).not.toBeNull();

    // --- up pair visible -----------------------------------------------------------------------
    await wheel(page, -1_200, { steps: 5 });
    await expect(navBtn(page, 'top')).toBeVisible();
    const upCluster = await rectOf(page, '.scroll-nav');
    const upButton = await rectOf(page, '.scroll-nav-btn[data-scroll-nav="top"]');
    expect(intersects(upCluster, composer)).toBe(false);
    expect(intersects(upCluster, send)).toBe(false);
    expect(upCluster.bottom).toBeLessThanOrEqual(composer.top);
    expect(upButton.height).toBeGreaterThanOrEqual(44);
    await page.screenshot({ path: path.join(SHOTS_DIR, 'up-pair.png') });

    // --- down pair visible ---------------------------------------------------------------------
    await wheel(page, 320, { steps: 3 });
    await expect(navBtn(page, 'latest')).toBeVisible();
    const downCluster = await rectOf(page, '.scroll-nav');
    const downButton = await rectOf(page, '.scroll-nav-btn[data-scroll-nav="latest"]');
    expect(intersects(downCluster, composer)).toBe(false);
    expect(intersects(downCluster, send)).toBe(false);
    expect(downCluster.bottom).toBeLessThanOrEqual(composer.top);
    expect(downButton.height).toBeGreaterThanOrEqual(44);
    await page.screenshot({ path: path.join(SHOTS_DIR, 'down-pair.png') });

    // --- max scroll ----------------------------------------------------------------------------
    await page.evaluate(() => { const box = document.getElementById('detail-messages'); box.scrollTop = box.scrollHeight; });
    await frame(page);
    await expect(nav(page)).toBeHidden();
    const maxState = await scrollerState(page);
    const lastRow = await page.evaluate(() => {
      const box = document.getElementById('detail-messages');
      const rows = Array.from(box.querySelectorAll('.prompt-turn, .message-row, .review-msg'))
        .filter((node) => node.getBoundingClientRect().height > 0);
      const last = rows[rows.length - 1];
      const r = last.getBoundingClientRect();
      return { top: +r.top.toFixed(1), bottom: +r.bottom.toFixed(1) };
    });
    expect(maxState.atBottom).toBe(true);
    expect(lastRow.bottom).toBeLessThanOrEqual(composer.top + 0.5);
    await page.screenshot({ path: path.join(SHOTS_DIR, 'max-scroll.png') });

    // The rects this test asserted, for the report.
    fs.writeFileSync(path.join(SHOTS_DIR, 'rects.json'), JSON.stringify({
      viewport: VIEWPORT,
      composer,
      send,
      up: { cluster: upCluster, topButton: upButton },
      down: { cluster: downCluster, latestButton: downButton },
      maxScroll: { lastRow, scroller: maxState },
      testOutputDir: testInfo.outputDir,
    }, null, 2));
  });

  test('a Top tap from the bottom of a ~100-screen Full log pre-positions within one screen and lands at 0', async ({ page }) => {
    await routePhone(page, {
      sessions: [card(SESSION_FULLLOG)],
      messages: transcript(SESSION_FULLLOG, { turns: 240, replyLines: 8 }),
    });
    await openTranscript(page, SESSION_FULLLOG);
    await page.locator('[data-timeline-mode="normal"]').click();
    await expect(page.locator('#detail-messages .message-row, #detail-messages .review-msg').first()).toBeVisible();
    await page.evaluate(() => { const box = document.getElementById('detail-messages'); box.scrollTop = box.scrollHeight; });
    await frame(page);
    await expect.poll(() => scrollerState(page).then((s) => s.atBottom)).toBe(true);

    const state = await scrollerState(page);
    expect(state.atBottom).toBe(true);
    expect(state.screens).toBeGreaterThanOrEqual(90);

    // Show the up pair with a genuine reader scroll, then tap Top.
    await wheel(page, -1_200, { steps: 3 });
    await expect(navBtn(page, 'top')).toBeVisible();

    // Leaving the bottom must not scan the transcript. `captureAway()` walks back from the end
    // and stops at the trailing rows, so one leave-the-bottom on this ~100-screen log visits at most 16
    // elements of the scroller (chosen bound; observed 10 on this log — O(trailing rows), not
    // O(transcript), and independent of the ~480 rows it holds).
    const awayVisited = await page.evaluate(() => (
      window.CTMScrollNav.attach(document.getElementById('detail-messages')).__stats.awayVisited
    ));
    expect(awayVisited).toBeLessThanOrEqual(16);

    // A repaint on this ~100-screen log must not run the full boundary walk either. With the up
    // pair in force the stepper owes no walk at all (Prev is served by the cached geometry; Next is not
    // shown), so the rect reads the repaint path makes stay at the constant 2 (scroller + one row), not
    // one per row of the ~480 it holds. `renderUnifiedTimeline()` re-renders the same rows — no new key.
    await page.evaluate((sessionId) => {
      window.__CTM_MOBILE_TEST__.handleWsMessage({ type: 'memda-transcript-append', id: sessionId, recordType: 'memda_part', partType: 'thinking', text: 'repaint on the 240-turn log' });
    }, SESSION_FULLLOG);
    await frame(page);
    expect(await nav(page)).toHaveAttribute('data-scroll-nav-pair', 'up');
    const bigLogRects = await page.evaluate(() => (
      window.CTMScrollNav.attach(document.getElementById('detail-messages')).__stats.stepRects
    ));
    // eslint-disable-next-line no-console
    console.log(`[scroll-nav] 240-turn repaint stepRects=${bigLogRects}`);
    expect(bigLogRects).toBeLessThanOrEqual(2);

    // A jump from far below is instant to ONE screen short, then smooths the last screen. Read the
    // scroll position SYNCHRONOUSLY in the tap's own task: it is already within one clientHeight of 0
    // whatever the transcript length — a structural bound, not a wall-clock budget.
    const pre = await page.evaluate(() => {
      const box = document.getElementById('detail-messages');
      document.querySelector('.scroll-nav-btn[data-scroll-nav="top"]').click();
      return { scrollTop: Math.round(box.scrollTop), clientHeight: box.clientHeight };
    });
    expect(pre.scrollTop).toBeLessThanOrEqual(pre.clientHeight + 2);

    // …and then it lands at 0. "Landed" is defined as |scrollTop − target| ≤ 2 (the same
    // tolerance `settleJump` and the fixture's expectFrozen use): a native smooth scroll over ~100
    // screens can stop a fraction of a pixel short (observed once at scrollTop 1). A jump that never
    // travelled is still ~100 screens away, so this still proves the landing.
    await expect.poll(() => page.evaluate(() => Math.round(document.getElementById('detail-messages').scrollTop))).toBeLessThanOrEqual(2);
  });

  test('a real pointer tap jumps and leaves the composer editor focused', async ({ page }) => {
    await routePhone(page, {
      sessions: [card(SESSION_LONG)],
      messages: transcript(SESSION_LONG, { turns: 40 }),
    });
    await openTranscript(page, SESSION_LONG);

    await page.locator('#detail-input').click();
    await page.keyboard.type('a draft the keyboard should not lose');
    await expect(page.locator('#detail-input')).toBeFocused();

    await wheel(page, -900, { steps: 4 });
    await expect(navBtn(page, 'top')).toBeVisible();

    // A REAL pointer tap (the context is hasTouch): the module's pointerdown runs `preventDefault()`
    // before the click, and `click` then performs the jump. `locator.tap()` drives the genuine
    // pointerdown (prevented) -> click sequence, not a programmatic `.click()`.
    await navBtn(page, 'top').tap();
    // The jump happened…
    await expect.poll(() => page.evaluate(() => Math.round(document.getElementById('detail-messages').scrollTop))).toBe(0);
    // …and the prevented pointerdown kept the composer editor focused with its draft intact.
    const focused = await page.evaluate(() => ({
      id: document.activeElement && document.activeElement.id,
      draft: document.getElementById('detail-input').textContent,
    }));
    expect(focused.id).toBe('detail-input');
    expect(focused.draft).toContain('a draft the keyboard should not lose');
  });

  test('meta: a 40-repaint storm keeps one cluster node, bounds the work per repaint, and changes the pair only on the idle rule', async ({ page }) => {
    await routePhone(page, {
      sessions: [card(SESSION_LONG)],
      messages: transcript(SESSION_LONG, { turns: 40 }),
    });
    await openTranscript(page, SESSION_LONG);

    await wheel(page, -1_800, { steps: 4 });
    await expect(navBtn(page, 'top')).toBeVisible();

    // The storm runs INSIDE the page: 40 repaints from a page-side loop, one paint apart (a frame, not a
    // sleep — tools/test-timing-lint.js forbids sleeps and wall-clock budgets). Each sample records the
    // pair value and the module's own work counters `CTMScrollNav.attach(scroller).__stats`:
    // `keyedVisited` (the distinct keyed rows the last repaint inspected) and `stepRects` (the
    // the `getBoundingClientRect()` reads the stepper made for that repaint). The loop is well inside
    // IDLE_HIDE_MS of fake time, so no pair change can come from the idle rule; the rule itself is
    // proved at the end.
    const storm = await page.evaluate(async (sessionId) => {
      const cluster = document.querySelector('.scroll-nav');
      const scroller = document.getElementById('detail-messages');
      const stats = window.CTMScrollNav.attach(scroller).__stats;
      const samples = [];
      for (let i = 0; i < 40; i += 1) {
        const before = stats.repaints;
        window.__CTM_MOBILE_TEST__.handleWsMessage({ type: 'memda-transcript-append', id: sessionId, recordType: 'memda_part', partType: 'thinking', text: `storm ${i}` });
        await new Promise((resolve) => requestAnimationFrame(resolve));
        samples.push({
          i,
          pair: cluster.dataset.scrollNavPair || '',
          hidden: !!cluster.hidden,
          repainted: stats.repaints - before,
          keyedVisited: stats.keyedVisited,
          stepRects: stats.stepRects,
        });
      }
      return {
        sameCluster: cluster === document.querySelector('.scroll-nav'),
        samples,
        pair: cluster.dataset.scrollNavPair || '',
      };
    }, SESSION_LONG);

    const repainted = storm.samples.filter((sample) => sample.repainted >= 1).length;
    const maxVisited = storm.samples.reduce((max, sample) => Math.max(max, sample.keyedVisited), 0);
    const maxStepRects = storm.samples.reduce((max, sample) => Math.max(max, sample.stepRects), 0);
    const worstStep = storm.samples.find((sample) => sample.stepRects === maxStepRects);
    // eslint-disable-next-line no-console
    console.log(`[scroll-nav] storm: ${repainted}/40 samples repainted; max keyedVisited=${maxVisited}; max stepRects=${maxStepRects} (repaint ${worstStep ? worstStep.i : '-'}); final pair="${storm.pair}"`);

    expect(storm.sameCluster).toBe(true);
    expect(storm.samples.length).toBe(40);
    // The module's repaint observer ran for every append (this is its callback path).
    expect(repainted).toBe(40);
    // The repaint path visits at most (rows added by that repaint + 2) keyed rows. Each append here
    // re-renders the same rows with no new identity key, so the backward walk stops at the anchor.
    for (const sample of storm.samples) {
      expect(sample.keyedVisited, `repaint ${sample.i} visited ${sample.keyedVisited} keyed rows`).toBeLessThanOrEqual(2);
    }
    // A repaint must never run the FULL boundary walk. With the up pair in force the stepper owes
    // no walk at all (Prev is served by the cached geometry; Next is not shown), so its rect reads stay
    // at the constant 0 — bound 2 for slack (the scroller rect + one row rect), never one per row of the
    // 40-turn log. Previously this was ~3 reads per row (≈360 per repaint).
    for (const sample of storm.samples) {
      expect(sample.stepRects, `repaint ${sample.i} read ${sample.stepRects} rects`).toBeLessThanOrEqual(2);
    }
    // A repaint neither shows nor hides a pair: the Up pair is in force throughout the storm.
    expect(storm.samples.every((sample) => sample.pair === 'up' && sample.hidden === false)).toBe(true);

    // The DOWN pair's repaint path runs the BOUNDED next-check — a walk back from the scroller's
    // last row, stopping at the first boundary — so its rect reads stay a small constant (2: the scroller
    // rect + that one row), never one per row. Move away from the bottom and flip to the down pair first.
    await page.evaluate(() => {
      const box = document.getElementById('detail-messages');
      box.scrollTop = Math.max(0, box.scrollHeight - box.clientHeight * 4);
    });
    await frame(page);
    await wheel(page, 200, { steps: 2 }); // reader travel down flips the up pair to the down pair
    await expect(nav(page)).toHaveAttribute('data-scroll-nav-pair', 'down');
    await expect(navBtn(page, 'next')).toBeVisible();
    const downStorm = await page.evaluate(async (sessionId) => {
      const stats = window.CTMScrollNav.attach(document.getElementById('detail-messages')).__stats;
      const out = [];
      for (let i = 0; i < 20; i += 1) {
        window.__CTM_MOBILE_TEST__.handleWsMessage({ type: 'memda-transcript-append', id: sessionId, recordType: 'memda_part', partType: 'thinking', text: `down storm ${i}` });
        await new Promise((resolve) => requestAnimationFrame(resolve));
        out.push(stats.stepRects);
      }
      return out;
    }, SESSION_LONG);
    // eslint-disable-next-line no-console
    console.log(`[scroll-nav] down-pair repaint stepRects: ${JSON.stringify(downStorm)}`);
    expect(Math.max(...downStorm)).toBeLessThanOrEqual(2);

    // …and the idle rule DOES hide it: run the module's own clock past IDLE_HIDE_MS and read again.
    await page.clock.runFor(3_000);
    await frame(page);
    await expect(nav(page)).toBeHidden();
  });

  test('meta: 20 repaints and 50 scroll events with no tap write scrollTop zero times', async ({ page }) => {
    await routePhone(page, {
      sessions: [card(SESSION_LONG)],
      messages: transcript(SESSION_LONG, { turns: 40 }),
    });
    await openTranscript(page, SESSION_LONG);

    await installScrollTopSpy(page);

    await wheel(page, -1_800, { steps: 4 });
    await page.evaluate(() => { window.__ctmScrollTopWrites.length = 0; });

    // 20 repaints and 50 scroll events, no tap. A frame between repaints is the paint barrier (no
    // sleeps); the observer callback is a microtask, so two rAFs guarantee it ran before the next append.
    for (let i = 0; i < 20; i += 1) {
      await page.evaluate(({ sessionId, n }) => {
        window.__CTM_MOBILE_TEST__.handleWsMessage({ type: 'memda-transcript-append', id: sessionId, recordType: 'memda_part', partType: 'thinking', text: `no-tap ${n}` });
      }, { sessionId: SESSION_LONG, n: i });
      await frame(page);
    }
    for (let i = 0; i < 25; i += 1) {
      await page.evaluate(() => {
        const box = document.getElementById('detail-messages');
        box.scrollTop = box.scrollTop + 8;
      });
      await page.evaluate(() => {
        const box = document.getElementById('detail-messages');
        box.scrollTop = box.scrollTop - 8;
      });
    }
    // Past IDLE_HIDE_MS and the jump-settle timer, so nothing is merely "not yet fired".
    await page.clock.runFor(2_000);
    await frame(page);

    const writes = await moduleWrites(page);
    if (writes.length) {
      // eslint-disable-next-line no-console
      console.log('[scroll-nav] unexpected writes:', JSON.stringify(writes, null, 2));
    }
    expect(writes).toEqual([]);
  });

  test('the jump-settle re-check writes scrollTop only when the reader did not take over', async ({ page }) => {
    await routePhone(page, {
      sessions: [card(SESSION_FULLLOG)],
      messages: transcript(SESSION_FULLLOG, { turns: 240, replyLines: 8 }),
    });
    await openTranscript(page, SESSION_FULLLOG);
    await page.locator('[data-timeline-mode="normal"]').click();
    await expect(page.locator('#detail-messages .message-row, #detail-messages .review-msg').first()).toBeVisible();
    await toBottom(page);
    const screens = (await scrollerState(page)).screens;
    expect(screens).toBeGreaterThan(10); // a jump longer than JUMP_SMOOTH_MAX_SCREENS: instant, then smooth
    await installScrollTopSpy(page);

    // --- clean landing: the animation reaches 0, so the 1500 ms re-check finds nothing to fix --------
    await tapJump(page, 'top');
    await expect.poll(() => page.evaluate(() => Math.round(document.getElementById('detail-messages').scrollTop))).toBe(0);
    // Exactly the instant pre-position to one screen short (the smooth scroll itself is not a JS
    // scrollTop write), and nothing more.
    expect((await moduleWrites(page)).length).toBe(1);
    await page.clock.runFor(1_600); // past JUMP_SETTLE_MS
    await frame(page);
    expect((await moduleWrites(page)).length).toBe(1);

    // --- reader takeover: the animation is left far from the target, then the settle timer fires -----
    await toBottom(page);
    await page.evaluate(() => { window.__ctmScrollTopWrites.length = 0; });
    await tapJump(page, 'top');
    // A real reader gesture mid-jump (a wheel event on the scroller): no write may follow it.
    await page.mouse.move(SCROLLER_POINT.x, SCROLLER_POINT.y);
    await page.mouse.wheel(0, 600);
    await frame(page);
    // The reader keeps the position their own gesture left them at: park far from the jump target, so the
    // module's other "jump is over" path — onScroll clearing `jumpedAt` within 2 px of the target — can
    // never fire (exactly what a real touch-cancel of the native smooth scroll leaves behind). A
    // programmatic park is not itself reader travel; the wheel below is.
    await parkAtBottom(page);
    const parked = await scrollerState(page);
    expect(parked.scrollTop).toBeGreaterThanOrEqual(parked.clientHeight); // ≥ one screen from the top
    const afterInput = (await moduleWrites(page)).length;
    await page.clock.runFor(1_600); // the settle timer would have fired here
    await frame(page);
    expect((await moduleWrites(page)).length).toBe(afterInput);
    // The reader's own position stands: had the re-check fired, the module would have yanked scrollTop to
    // the jump target (0).

    // The takeover ENDED the jump (clearJump()), so the reader's own travel counts again. Travel
    // up ≥ INTENT_PX with a real wheel: the up pair must re-appear. Without the fix `jumpedAt` stayed
    // set, `sample().userInput` was false forever, and no later scroll could ever show a pair again.
    await wheel(page, -200, { steps: 2 });
    await expect(nav(page)).toHaveAttribute('data-scroll-nav-pair', 'up');
    await expect(navBtn(page, 'top')).toBeVisible();
    // …and that travel was the browser's own: the module wrote scrollTop zero extra times since the
    // reader took over.
    expect((await moduleWrites(page)).length).toBe(afterInput);
  });
});

test.describe('phone scroll navigation — prefers-reduced-motion: reduce', () => {
  test('with prefers-reduced-motion both jumps are instant', async ({ page }) => {
    // The repo's own pattern for this (./conversation-prompt-jump.spec.js:9, ./memda-website.spec.js:139):
    // emulate the media feature on the page. The assertion below is what makes the test non-vacuous.
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await routePhone(page, {
      sessions: [card(SESSION_LONG)],
      messages: transcript(SESSION_LONG, { turns: 40 }),
    });
    await openTranscript(page, SESSION_LONG);
    expect(await page.evaluate(() => matchMedia('(prefers-reduced-motion: reduce)').matches)).toBe(true);
    await installScrollToSpy(page);

    // A jump longer than JUMP_SMOOTH_MAX_SCREENS, which is exactly the branch that must still be
    // instant under reduced motion (reduced motion → instant).
    await wheel(page, -2_200, { steps: 6 });
    await expect(navBtn(page, 'top')).toBeVisible();
    expect((await scrollerState(page)).clientHeight * 3).toBeLessThan(2_200);

    // Reduced motion is an INSTANT jump — scrollTop is already at the target synchronously after
    // the tap (read in the tap's own task), and the module asked for `behavior: 'auto'`. Structural, not
    // a wall-clock budget.
    await page.evaluate(() => { window.__ctmScrollToCalls.length = 0; });
    const top = await page.evaluate(() => {
      const box = document.getElementById('detail-messages');
      document.querySelector('.scroll-nav-btn[data-scroll-nav="top"]').click();
      return { scrollTop: Math.round(box.scrollTop) };
    });
    expect(top.scrollTop).toBe(0);
    expect(await scrollToCalls(page)).toContainEqual({ top: 0, behavior: 'auto' });

    await wheel(page, 1_200, { steps: 5 });
    await expect(navBtn(page, 'latest')).toBeVisible();
    await page.evaluate(() => { window.__ctmScrollToCalls.length = 0; });
    const latest = await page.evaluate(() => {
      const box = document.getElementById('detail-messages');
      document.querySelector('.scroll-nav-btn[data-scroll-nav="latest"]').click();
      return { bottomGap: Math.round(box.scrollHeight - box.scrollTop - box.clientHeight) };
    });
    expect(latest.bottomGap).toBeLessThan(2);
    const latestTarget = await page.evaluate(() => {
      const box = document.getElementById('detail-messages');
      return Math.round(box.scrollHeight - box.clientHeight);
    });
    expect(await scrollToCalls(page)).toContainEqual({ top: latestTarget, behavior: 'auto' });
  });
});
