// @ts-check
'use strict';

// Browser proof for the phone Show less DOCK: the dock refreshes on a
// viewport resize and on a transcript mutation, only a reader SCROLL reveals a hidden dock, and a
// Latest that rides in from unread output shows alone (no Next).
// Idle is a property of the DOCK, which belongs to the scroller — a repaint
// REPLACES the scroller's children, so a fresh `.msg-expand` (no `data-dock`) must be hidden from its
// FIRST frame by the scroller attribute `#detail-messages[data-show-less-idle]`, never by a per-button flag.
//
// The expanded reply card's own Show less (`.detail-messages .msg-text:not(.collapsed) + .msg-expand`) is
// a TAB of the card, not a jump pill: its sticky inset docks its bottom edge on the jump cluster's Prev
// row, aligned with the card's left inner edge, and — while the card's end is off-screen
// (`data-dock="stuck"`) — it hides 2.5 s after the reader's last scroll, so nothing covers reply
// text at rest. At the card's foot it is `data-dock="foot"`, in flow and always visible.
//
// The harness (routePhone / openTranscript / frame / scrollInsideCard / expandLongCard) is shared and
// lives in ../helpers/phone-scroll-nav-fixture.js — this spec does not edit it. Safe-area insets are
// emulated through CDP `Emulation.setSafeAreaInsetsOverride` (the mechanism mobile-landscape-panel.spec.js
// uses): env(safe-area-inset-*) can only be reached by the real thing. The idle timer is driven with
// page.clock (installed by the fixture's routePhone), so no wall-clock sleep is needed; the CSS opacity
// transition runs on the real animation timeline, so a state read is POLLED rather than sampled.
//
// Chromium only: this box has no WebKit host libraries, so the config's `browserName: 'chromium'` is the
// only engine available here.

const { test, expect } = require('@playwright/test');
const fs = require('node:fs');
const path = require('node:path');
const { installRenderIsolation } = require('../helpers/terminal-helpers');
const {
  VIEWPORT, T0, SESSION_CARD, SESSION_LONG, card, transcript, routePhone, openTranscript, frame,
  scrollInsideCard, scrollToTopOffset, cardMetrics, navBtn, expandLongCard, scrollerState,
} = require('../helpers/phone-scroll-nav-fixture');

installRenderIsolation(test);
test.use({ viewport: VIEWPORT, hasTouch: true, isMobile: true, deviceScaleFactor: 1 });

// The screenshots, outside the repo tree (`.lane/` is gitignored).
const SHOTS_DIR = path.resolve(__dirname, '..', '..', '..', '..', '.lane', 'show-less-dock', 'shots');
// The collapse shots, same `.lane/` convention.
const DOCK_SHOTS_DIR = path.resolve(__dirname, '..', '..', '..', '..', '.lane', 'show-less-dock-collapse', 'shots');

// The safe-area insets: the notched phone's 59 px side gutters and 21 px bottom bar.
const INSETS = { top: 0, right: 59, bottom: 21, left: 59 };

// The jump cluster's pill radius and weight — what a jump pill is, and what the dock must NOT be.
const PILL_RADIUS_PX = 22;
const PILL_WEIGHT = '800';

const PORTRAIT = { name: 'portrait', width: 390, height: 844 };
const LANDSCAPE = { name: 'landscape', width: 844, height: 390 };

/**
 * The long reply for the fixture: a markdown table inside enough prose
 * that the renderer collapses it (needsCollapse: > 1500 chars or > 30 lines) and the expanded card is
 * many screens tall. One reply is long; every other turn is a short 2-line reply, so exactly one card
 * carries a Show less dock.
 */
const LONG_TABLE_REPLY = (() => {
  const lines = ['## Findings', ''];
  for (let i = 0; i < 120; i += 1) {
    lines.push(`Paragraph ${i + 1}: the reply body has to be tall enough that the expanded card is several screens long, so the sticky dock is genuinely mid-card.`);
  }
  lines.push('', '| Check | Result | Notes |', '| --- | --- | --- |');
  for (let i = 0; i < 8; i += 1) lines.push(`| check-${i} | ok | detail ${i} |`);
  lines.push('');
  for (let i = 0; i < 40; i += 1) {
    lines.push(`Trailing paragraph ${i + 1}: enough prose after the table to keep scrolling past the dock line.`);
  }
  return lines.join('\n');
})();

/** One turn whose assistant reply is the table reply; short turns before/after give every scroll room. */
function tableCardTranscript(sessionId, { before = 4, after = 10 } = {}) {
  const out = [];
  let n = 0;
  const push = (role, text) => {
    out.push({ role, text, timestamp: new Date(T0 + n * 60_000).toISOString(), uuid: `${sessionId}-${role}-${n}` });
    n += 1;
  };
  for (let i = 0; i < before; i += 1) {
    push('user', `Prompt ${i + 1}: a short question.`);
    push('assistant', `reply ${i + 1} line 1\nreply ${i + 1} line 2`);
  }
  push('user', 'Prompt: summarise the findings in a table.');
  push('assistant', LONG_TABLE_REPLY);
  for (let i = 0; i < after; i += 1) {
    push('user', `Follow-up ${i + 1}: anything else?`);
    push('assistant', `follow-up ${i + 1} line 1\nfollow-up ${i + 1} line 2`);
  }
  return out;
}

/** The one turn whose reply is collapsible, i.e. the card that carries the dock. */
const longTurn = (page) => page.locator('#detail-messages .prompt-turn').filter({ has: page.locator('.msg-expand') });
const dockBtn = (page) => page.locator('#detail-messages .msg-expand');

/** Boot the phone shell on the table-card fixture, open the session and expand the long card. */
async function openDock(page) {
  await routePhone(page, {
    sessions: [card(SESSION_CARD)],
    messages: tableCardTranscript(SESSION_CARD),
  });
  await openTranscript(page, SESSION_CARD);
  // Expand the card the way a reader does — a real click on the chevron, then the reply's own Show
  // more — so the reply is unclamped and genuinely several screens tall.
  return expandLongCard(page);
}

/** Apply the safe-area insets through CDP and prove they reached env(). */
async function emulateInsets(page, insets = INSETS) {
  const cdp = await page.context().newCDPSession(page);
  await cdp.send('Emulation.setSafeAreaInsetsOverride', { insets });
  await frame(page);
  const got = await page.evaluate(() => {
    const probe = document.createElement('div');
    probe.style.cssText = 'position:fixed;top:0;left:0;width:1px;height:1px;'
      + 'padding:env(safe-area-inset-bottom) env(safe-area-inset-left)';
    document.body.appendChild(probe);
    const cs = getComputedStyle(probe);
    const out = { bottom: parseFloat(cs.paddingBottom) || 0, left: parseFloat(cs.paddingLeft) || 0 };
    probe.remove();
    return out;
  });
  expect(got, 'the emulated safe-area insets reached env()')
    .toEqual({ bottom: insets.bottom, left: insets.left });
  return cdp;
}

/**
 * A reader scroll of `totalPx` (negative = up), aimed at the SCROLLER's own centre. The shared fixture's
 * `wheel` points at a portrait coordinate; in compact landscape the transcript is the right-hand column,
 * so a portrait point would land in the side panel (or below the 390 px viewport) and never reach the
 * scroller. Reading the rect keeps this honest in both orientations.
 */
async function readerScroll(page, totalPx, { steps = 1 } = {}) {
  const center = await page.evaluate(() => {
    const r = document.getElementById('detail-messages').getBoundingClientRect();
    return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) };
  });
  await page.mouse.move(center.x, center.y);
  const per = totalPx / steps;
  for (let i = 0; i < steps; i += 1) {
    await page.mouse.wheel(0, per);
    await frame(page);
  }
}

/** The dock's box + the style values compared, plus the Prev pill it must align with. */
function dockMetrics(page) {
  return page.evaluate(() => {
    const box = document.getElementById('detail-messages');
    // The scroller attribute is the source of truth for "the dock is idle-hidden".
    const scrollerIdle = box.hasAttribute('data-show-less-idle');
    const rect = (el) => {
      const r = el.getBoundingClientRect();
      return {
        top: +r.top.toFixed(2), bottom: +r.bottom.toFixed(2), left: +r.left.toFixed(2),
        right: +r.right.toFixed(2), width: +r.width.toFixed(2), height: +r.height.toFixed(2),
      };
    };
    const btns = [...box.querySelectorAll('.msg-expand')].map((el) => {
      const cs = getComputedStyle(el);
      const dockState = el.dataset.dock || null;
      return {
        text: el.textContent.trim(),
        dock: dockState,
        // Idle is a property of the DOCK (the scroller), not of one button element, so
        // this tab is idle-hidden when the scroller carries the attribute and it is not at the card's foot.
        idle: scrollerIdle && dockState !== 'foot',
        opacity: parseFloat(cs.opacity),
        pointerEvents: cs.pointerEvents,
        fontWeight: cs.fontWeight,
        borderTopLeftRadius: parseFloat(cs.borderTopLeftRadius) || 0,
        borderTopRightRadius: parseFloat(cs.borderTopRightRadius) || 0,
        borderBottomLeftRadius: parseFloat(cs.borderBottomLeftRadius) || 0,
        borderBottomRightRadius: parseFloat(cs.borderBottomRightRadius) || 0,
        borderTopWidth: cs.borderTopWidth,
        rect: rect(el),
      };
    });
    // The CARD's inner left: the dock host's CONTENT-box left (its border-box left + border + padding).
    // The tab is `align-self: flex-start` inside that host, so this is that edge.
    const first = box.querySelector('.msg-expand');
    let cardInnerLeft = null;
    if (first && first.parentElement) {
      const host = first.parentElement;
      const cs = getComputedStyle(host);
      cardInnerLeft = +(host.getBoundingClientRect().left
        + parseFloat(cs.borderLeftWidth) + parseFloat(cs.paddingLeft)).toFixed(2);
    }
    const prevEl = document.querySelector('.scroll-nav-btn[data-scroll-nav="prev"]');
    const clusterEl = document.querySelector('.scroll-nav');
    return {
      scroller: rect(box),
      scrollerIdle,
      btns,
      cardInnerLeft,
      prev: prevEl && !prevEl.hidden ? rect(prevEl) : null,
      cluster: clusterEl && !clusterEl.hidden ? rect(clusterEl) : null,
    };
  });
}

/**
 * Every TRANSCRIPT text line's client rect inside #detail-messages (Range.getClientRects over the text
 * nodes). A control's own label — the dock's "Show less", a jump pill — is not transcript text: the criterion
 * is "no control covers reply text", so a control's label inside its own box is not evidence
 * that it covers anything, and a visible control must not be its own counterexample.
 */
function textLineRects(page) {
  return page.evaluate(() => {
    const box = document.getElementById('detail-messages');
    const out = [];
    const walker = document.createTreeWalker(box, NodeFilter.SHOW_TEXT, {
      acceptNode(node) {
        if (!node.nodeValue || !node.nodeValue.trim()) return NodeFilter.FILTER_REJECT;
        if (node.parentElement && node.parentElement.closest('button')) return NodeFilter.FILTER_REJECT;
        return NodeFilter.FILTER_ACCEPT;
      },
    });
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      const range = document.createRange();
      range.selectNodeContents(node);
      for (const r of range.getClientRects()) {
        if (r.width > 0 && r.height > 0) out.push({ left: r.left, top: r.top, right: r.right, bottom: r.bottom });
      }
    }
    return out;
  });
}

/** Every th/td rect inside #detail-messages. */
function cellRects(page) {
  return page.evaluate(() => [...document.querySelectorAll('#detail-messages th, #detail-messages td')].map((el) => {
    const r = el.getBoundingClientRect();
    return { left: r.left, top: r.top, right: r.right, bottom: r.bottom };
  }));
}

const intersects = (a, b) => !!a && !!b
  && !(a.right <= b.left || a.left >= b.right || a.bottom <= b.top || a.top >= b.bottom);

const dock = (m) => {
  expect(m.btns.length, 'exactly one expanded card carries a Show less dock').toBe(1);
  return m.btns[0];
};

const dockOpacity = (page) => dockMetrics(page).then((m) => dock(m).opacity);

/**
 * The idle window: advance the mocked clock past 2500 ms and let the 160 ms opacity transition settle
 * (the transition is on the real animation timeline, so the 0 is awaited, never sampled).
 */
async function idleOut(page) {
  await page.clock.runFor(2700);
  await frame(page);
  await expect.poll(() => dockMetrics(page).then((m) => m.btns.filter((b) => b.idle).length)).toBeGreaterThan(0);
  await expect.poll(() => dockOpacity(page), { message: 'the idle dock fades to 0' }).toBe(0);
}

/**
 * Boot the phone shell on a SINGLE long turn, so the collapsed card is shorter than the
 * scroller and `openTranscript` rests at scrollTop 0. Expanding it then spans the whole viewport with the
 * card's end far below — the dock is `stuck` — while the reader never scrolls.
 */
async function openSingleCard(page, { count = false } = {}) {
  await routePhone(page, {
    sessions: [card(SESSION_CARD)],
    messages: tableCardTranscript(SESSION_CARD, { before: 0, after: 0 }),
  });
  await openTranscript(page, SESSION_CARD);
  if (count) await countScrolls(page);
  return expandLongCard(page);
}

/**
 * Advance the module's own 2500 ms timer (the mocked clock) and `waitForFunction` until the
 * dock is idle-hidden — `waitForFunction`, not a fixed sleep, so the 160 ms opacity transition (on the
 * real animation timeline) is awaited rather than sampled.
 */
async function waitForDockHidden(page) {
  await page.clock.runFor(2700);
  await frame(page);
  await page.clock.runFor(2700);
  await page.waitForFunction(() => {
    const box = document.getElementById('detail-messages');
    const btn = box && box.querySelector('.msg-expand');
    if (!btn) return false;
    const cs = getComputedStyle(btn);
    // The scroller carries the idle state (not the button).
    return btn.dataset.dock === 'stuck' && box.hasAttribute('data-show-less-idle')
      && cs.opacity === '0' && cs.pointerEvents === 'none';
  });
}

/**
 * The receipts. `__dockScrolls` counts every `scroll` event the scroller dispatches (its own writes
 * included); `__dockReaderScrolls` counts only READER scroll INPUT (`wheel`/`touchmove` on the scroller) —
 * the "the reader never scrolled" half of the acceptance criteria, which is what the dock's reveal rule is about: only a
 * reader scroll may reveal a hidden dock, and a viewport resize or a transcript mutation never may.
 */
function countScrolls(page) {
  return page.evaluate(() => {
    window.__dockScrolls = 0;
    window.__dockReaderScrolls = 0;
    const box = document.getElementById('detail-messages');
    box.addEventListener('scroll', () => { window.__dockScrolls += 1; });
    box.addEventListener('wheel', () => { window.__dockReaderScrolls += 1; }, { passive: true });
    box.addEventListener('touchmove', () => { window.__dockReaderScrolls += 1; }, { passive: true });
  });
}

const scrollsSeen = (page) => page.evaluate(() => window.__dockScrolls || 0);
const readerScrollsSeen = (page) => page.evaluate(() => window.__dockReaderScrolls || 0);

/** Put the reader mid-card on `turn` with the up pair showing (the shared scrollInsideCard + an up-scroll). */
async function midCardWithPair(page, turn) {
  await scrollInsideCard(page, turn);
  await readerScroll(page, -900, { steps: 3 });
  await expect(navBtn(page, 'prev'), 'the up pair shows the Prev pill').toBeVisible();
}

test.describe('phone Show less dock', () => {
  test('mid-card the dock bottom sits on the Prev row (|Δ| <= 1) and its left edge is the card inner left, in portrait and landscape', async ({ page }) => {
    const turn = await openDock(page);

    for (const vp of [PORTRAIT, LANDSCAPE]) {
      await page.setViewportSize({ width: vp.width, height: vp.height });
      if (vp.width > vp.height) await emulateInsets(page, INSETS);
      await frame(page);
      await midCardWithPair(page, turn);

      const m = await dockMetrics(page);
      const d = dock(m);
      expect(d.dock, `${vp.name}: the dock is stuck mid-card`).toBe('stuck');
      expect(m.prev, `${vp.name}: the Prev pill has a rect`).not.toBeNull();
      // eslint-disable-next-line no-console
      console.log(`[show-less-dock] ${vp.name}: dock.bottom=${d.rect.bottom} prev.bottom=${m.prev.bottom}`
        + ` deltaBottom=${Math.abs(d.rect.bottom - m.prev.bottom).toFixed(2)}`
        + ` dock.left=${d.rect.left} cardInnerLeft=${m.cardInnerLeft}`
        + ` deltaLeft=${Math.abs(d.rect.left - m.cardInnerLeft).toFixed(2)}`);
      expect(
        Math.abs(d.rect.bottom - m.prev.bottom),
        `${vp.name}: dock bottom ${d.rect.bottom} is on the Prev row ${m.prev.bottom} ± 1`,
      ).toBeLessThanOrEqual(1);
      expect(
        Math.abs(d.rect.left - m.cardInnerLeft),
        `${vp.name}: dock left ${d.rect.left} is the card inner left ${m.cardInnerLeft} ± 1`,
      ).toBeLessThanOrEqual(1);
    }
  });

  test('a stuck dock hides (opacity 0, pointer-events none) 2500 ms after the last scroll, and a scroll brings it back', async ({ page }) => {
    const turn = await openDock(page);
    await midCardWithPair(page, turn);

    // Shown on the scroll: opacity 1, not idle yet.
    let m = await dockMetrics(page);
    expect(dock(m).dock, 'stuck mid-card').toBe('stuck');
    expect(dock(m).idle, 'revealed by the scroll').toBe(false);
    await expect.poll(() => dockOpacity(page)).toBe(1);

    // Still shown 2000 ms after the last scroll — the delay is genuinely the module's own 2500 ms.
    await page.clock.runFor(2000);
    await frame(page);
    m = await dockMetrics(page);
    expect(dock(m).idle, 'still revealed 2000 ms after the last scroll').toBe(false);
    expect(dock(m).opacity, 'still opaque at 2000 ms').toBe(1);

    // Idle: by 2500 ms + the transition the dock is hidden (opacity 0, no pointer events).
    await idleOut(page);
    m = await dockMetrics(page);
    expect(dock(m).idle, 'the idle flag is set').toBe(true);
    expect(dock(m).opacity, 'the idle dock is fully transparent').toBe(0);
    expect(dock(m).pointerEvents, 'the idle dock takes no pointer events').toBe('none');

    // A scroll brings it back.
    await readerScroll(page, -400, { steps: 2 });
    await expect.poll(() => dockOpacity(page)).toBe(1);
    m = await dockMetrics(page);
    expect(dock(m).idle, 'a scroll clears the idle flag').toBe(false);
  });

  test('at the card foot the dock is in flow (`data-dock="foot"`), opacity 1, and no timer hides it', async ({ page }) => {
    const turn = await openDock(page);
    fs.mkdirSync(SHOTS_DIR, { recursive: true });
    // Park the card's end 400 px inside the viewport, then a reader scroll paints the foot state.
    // `insideLimit` is the top-offset at which the card's END is exactly at the viewport bottom, so the
    // offset must be MORE negative (deeper) than it for the end — and the dock in flow below it — to be
    // on screen.
    await scrollInsideCard(page, turn);
    const geom = await cardMetrics(page, turn);
    await scrollToTopOffset(page, turn, geom.insideLimit - 400);
    await readerScroll(page, -120, { steps: 2 });
    await frame(page);

    const m = await dockMetrics(page);
    const d = dock(m);
    expect(d.dock, 'the dock is at the card foot, in flow').toBe('foot');
    expect(d.idle, 'a foot dock carries no idle flag').toBe(false);
    await expect.poll(() => dockOpacity(page)).toBe(1);
    // The foot button sits below its own text (in flow, not stuck over it).
    const inFlow = await page.evaluate(() => {
      const btn = document.querySelector('#detail-messages .msg-text:not(.collapsed) + .msg-expand');
      return btn.getBoundingClientRect().top >= btn.previousElementSibling.getBoundingClientRect().bottom - 1;
    });
    expect(inFlow, 'the foot dock is below its text').toBe(true);

    await page.screenshot({ path: path.join(SHOTS_DIR, 'show-less-at-card-foot-portrait.png') });

    // "No timer": a full idle window changes nothing at the foot.
    await page.clock.runFor(2700);
    await frame(page);
    const after = await dockMetrics(page);
    expect(dock(after).dock, 'still at the foot after an idle window').toBe('foot');
    expect(dock(after).idle, 'no timer sets an idle flag at the foot').toBe(false);
    expect(dock(after).opacity, 'still opaque after an idle window').toBe(1);
  });

  test('keyboard focus reveals an idle-hidden dock (opacity 1) while it stays idle', async ({ page }) => {
    const turn = await openDock(page);
    await midCardWithPair(page, turn);
    await idleOut(page);
    expect(await dockOpacity(page), 'the dock is hidden before focus').toBe(0);

    // Chromium only grants :focus-visible to a script focus once a real key event has set the keyboard
    // modality (a preceding pointer interaction clears it), so move focus with one real Tab first.
    await page.keyboard.press('Tab');
    // Re-park mid-card (the Tab may have scrolled) and let the dock go idle again.
    await midCardWithPair(page, turn);
    await idleOut(page);
    expect(await dockOpacity(page), 'idle again before the focus step').toBe(0);

    const state = await page.evaluate(() => {
      const btn = document.querySelector('#detail-messages .msg-expand');
      btn.focus();
      return { focused: document.activeElement === btn, focusVisible: btn.matches(':focus-visible') };
    });
    expect(state.focused, 'the dock took focus').toBe(true);
    expect(state.focusVisible, 'the dock matches :focus-visible under keyboard focus').toBe(true);

    // The reveal must be the :focus-visible rule, not a scroll: the dock is still idle-flagged.
    const m = await dockMetrics(page);
    const d = dock(m);
    expect(d.dock, 'still stuck mid-card').toBe('stuck');
    expect(d.idle, 'still idle-flagged — the reveal is :focus-visible, not the scroll').toBe(true);
    await expect.poll(() => dockOpacity(page)).toBe(1);
  });

  test('at rest no VISIBLE dock rect intersects any text line or table cell — including a table header on the dock line', async ({ page }) => {
    const turn = await openDock(page);
    fs.mkdirSync(SHOTS_DIR, { recursive: true });
    // Park a table header row on the dock line, then idle.
    const th = page.locator('#detail-messages th').first();
    expect(await page.locator('#detail-messages th').count(), 'the fixture reply renders table headers').toBeGreaterThan(0);
    await scrollInsideCard(page, turn);
    const clientHeight = await page.evaluate(() => document.getElementById('detail-messages').clientHeight);
    await scrollToTopOffset(page, th, clientHeight - 50);
    await readerScroll(page, -20, { steps: 1 });
    await idleOut(page);

    const m = await dockMetrics(page);
    const d = dock(m);
    expect(d.dock, 'still stuck mid-card, over the table').toBe('stuck');
    expect(d.opacity, 'the dock is idle-hidden at rest').toBe(0);
    expect(d.pointerEvents, 'the idle dock takes no pointer events').toBe('none');

    const lines = await textLineRects(page);
    const cells = await cellRects(page);
    expect(lines.length, 'the transcript has text lines to test against').toBeGreaterThan(0);
    expect(cells.length, 'the transcript has table cells to test against').toBeGreaterThan(0);

    // The case is real: the dock's geometric box overlaps reply content (a th/td under the dock line).
    const overCell = cells.some((c) => intersects(d.rect, c));
    const overLine = lines.some((l) => intersects(d.rect, l));
    // eslint-disable-next-line no-console
    console.log(`[show-less-dock] dockRect=${JSON.stringify(d.rect)} lines=${lines.length} cells=${cells.length}`
      + ` overCell=${overCell} overLine=${overLine} opacity=${d.opacity}`);
    expect(overCell || overLine, 'the dock line has reply content under it (the case is not vacuous)').toBe(true);

    // The contract: no VISIBLE Show less rect intersects any text line or table cell at rest.
    const visible = m.btns.filter((b) => b.opacity > 0);
    const bad = visible.filter((b) => lines.some((l) => intersects(b.rect, l)) || cells.some((c) => intersects(b.rect, c)));
    expect(bad, 'no visible Show less rect covers reply text at rest').toEqual([]);

    await page.screenshot({ path: path.join(SHOTS_DIR, 'show-less-table-header-on-dock-line-idle-portrait.png') });
  });

  test('a real tap on the dock still collapses the card', async ({ page }) => {
    const turn = await openDock(page);
    await midCardWithPair(page, turn);
    await expect(dockBtn(page)).toHaveText(/Show less/);
    // The reply's own text, scoped to the LONG card (every turn has a `.prompt-turn-response`, and the
    // prompt block in the turn header also carries `.msg-text`). The dock's selector stops matching once
    // the reply is collapsed, so this locator is read by its own stable selector, not through the dock.
    const replyText = turn.locator('.prompt-turn-response .msg-text').first();
    await expect(replyText, 'the reply starts expanded').not.toHaveClass(/collapsed/);

    await dockBtn(page).click();
    await frame(page);
    await expect(dockBtn(page)).toHaveText(/Show more/);
    await expect(replyText, 'the tap collapsed the reply').toHaveClass(/collapsed/);
  });

  test('the dock is a card tab, not a pill (radius != 22 px, weight != 800), with screenshots in both orientations', async ({ page }) => {
    fs.mkdirSync(SHOTS_DIR, { recursive: true });
    const turn = await openDock(page);

    for (const vp of [PORTRAIT, LANDSCAPE]) {
      await page.setViewportSize({ width: vp.width, height: vp.height });
      if (vp.width > vp.height) await emulateInsets(page, INSETS);
      await frame(page);
      await midCardWithPair(page, turn);

      const m = await dockMetrics(page);
      const d = dock(m);
      expect(d.dock, `${vp.name}: stuck mid-card`).toBe('stuck');
      expect(d.idle, `${vp.name}: shown while scrolling`).toBe(false);
      // Tab style: the top edge is open to the card (0 px radius) and the bottom radius is the card's,
      // never the jump pill's 22 px; the text is body weight, never the pill's 800.
      expect(d.borderTopLeftRadius, `${vp.name}: the tab top edge is open (0 px radius)`).toBe(0);
      expect(d.borderTopRightRadius, `${vp.name}: the tab top edge is open (0 px radius)`).toBe(0);
      expect(d.borderBottomLeftRadius, `${vp.name}: the tab radius is not the pill radius`).not.toBe(PILL_RADIUS_PX);
      expect(String(d.fontWeight), `${vp.name}: the tab text is not the pill weight`).not.toBe(PILL_WEIGHT);
      expect(d.borderTopWidth, `${vp.name}: the tab has no border on the side facing the text`).toBe('0px');
      // eslint-disable-next-line no-console
      console.log(`[show-less-dock] ${vp.name}: radiusTop=${d.borderTopLeftRadius}`
        + ` radiusBottom=${d.borderBottomLeftRadius} weight=${d.fontWeight}`
        + ` borderTop=${d.borderTopWidth} dock=${d.dock} idle=${d.idle}`);

      await page.screenshot({ path: path.join(SHOTS_DIR, `show-less-mid-card-scrolling-${vp.name}.png`) });
      // The receipt, so the alignment claim is auditable beside the shot.
      fs.writeFileSync(path.join(SHOTS_DIR, `show-less-rects-${vp.name}.json`), JSON.stringify({
        viewport: vp, dock: d, prev: m.prev, cluster: m.cluster, cardInnerLeft: m.cardInnerLeft,
      }, null, 2));

      // Mid-card idle (hidden) shot.
      await idleOut(page);
      expect(await dockOpacity(page), `${vp.name}: idle shot has the dock hidden`).toBe(0);
      await page.screenshot({ path: path.join(SHOTS_DIR, `show-less-mid-card-idle-${vp.name}.png`) });
    }
  });
});

test.describe('nothing stays over text at rest', () => {
  test('with no reader scroll, an expanded card’s stuck Show less hides after 2500 ms in portrait, and again in landscape after the rotation re-seats the reader', async ({ page }) => {
    fs.mkdirSync(DOCK_SHOTS_DIR, { recursive: true });
    const turn = await openSingleCard(page, { count: true });
    await frame(page);

    // Portrait: the reader never scrolls — the dock is stuck by the expand alone (a fresh `.msg-expand`
    // from the repaint) and must arm its own 2500 ms timer. The receipt is the scroll
    // counter: 0, i.e. the hide came from the module's own timer, never from a scroll.
    let m = await dockMetrics(page);
    let d = dock(m);
    expect(d.dock, 'portrait: the expanded card’s dock is stuck').toBe('stuck');
    expect(d.idle, 'portrait: not idle yet').toBe(false);
    await expect.poll(() => dockOpacity(page), { message: 'portrait: the fresh dock shows first' }).toBe(1);
    expect(await scrollsSeen(page), 'portrait: the expand fired no scroll event at all').toBe(0);

    await waitForDockHidden(page);
    m = await dockMetrics(page);
    d = dock(m);
    expect(d.opacity, 'portrait: the stuck dock fades to 0 after the idle time').toBe(0);
    expect(d.pointerEvents, 'portrait: the idle dock takes no pointer events').toBe('none');
    // No VISIBLE Show less rect covers reply text at rest.
    const linesPortrait = await textLineRects(page);
    expect(linesPortrait.length, 'portrait: the transcript has text lines to test against').toBeGreaterThan(0);
    const visiblePortrait = m.btns.filter((b) => b.opacity > 0);
    expect(
      visiblePortrait.filter((b) => linesPortrait.some((l) => intersects(b.rect, l))),
      'portrait: no visible Show less rect covers reply text at rest',
    ).toEqual([]);
    expect(await scrollsSeen(page), 'portrait: still no scroll event').toBe(0);

    // Landscape (rotate 390x844 -> 844x390, no reader scroll). The rotation is the app's OWN repaint and
    // its reading-anchor re-seats the reader; in this single-card fixture the re-seat lands at
    // the live bottom, where the card's end is on screen and the dock is therefore `foot` — in flow, BELOW
    // its text, never over it. The rule must still hold at rest for whatever the resize painted, with no reader
    // input and no idle window of its own.
    await page.setViewportSize({ width: LANDSCAPE.width, height: LANDSCAPE.height });
    await emulateInsets(page, INSETS);
    await frame(page);
    await page.clock.runFor(2700);
    await frame(page);
    const rest = await dockMetrics(page);
    const linesLandscape = await textLineRects(page);
    expect(linesLandscape.length, 'landscape: the transcript has text lines to test against').toBeGreaterThan(0);
    expect(
      rest.btns.filter((b) => b.opacity > 0).filter((b) => linesLandscape.some((l) => intersects(b.rect, l))),
      'landscape: no visible Show less rect covers reply text at rest',
    ).toEqual([]);
    if (dock(rest).dock === 'foot') {
      // A foot dock is in flow below its own text (the resize re-seated the reader onto the card's
      // end, so there is nothing to cover).
      const inFlow = await page.evaluate(() => {
        const btn = document.querySelector('#detail-messages .msg-text:not(.collapsed) + .msg-expand');
        return btn.getBoundingClientRect().top >= btn.previousElementSibling.getBoundingClientRect().bottom - 1;
      });
      expect(inFlow, 'landscape: a foot dock sits below its text').toBe(true);
    }

    // Repeat the same observation in landscape — "expand a long reply so its Show less is stuck at the
    // scroller bottom (via 'Show more' tap)" — with taps only, so the reader still never scrolls: collapse
    // the card and expand it again. The fresh stuck dock must hide after the idle window:
    // the resize/mutation paint arms the module's timer and never reveals).
    await dockBtn(page).click();
    await frame(page);
    await dockBtn(page).click();
    await frame(page);
    await expect.poll(() => dockMetrics(page).then((mm) => dock(mm).dock), {
      message: 'landscape: the re-expanded card’s dock is stuck',
    }).toBe('stuck');
    await waitForDockHidden(page);
    m = await dockMetrics(page);
    d = dock(m);
    expect(d.dock, 'landscape: still stuck mid-card').toBe('stuck');
    expect(d.opacity, 'landscape: hidden again after the idle time').toBe(0);
    expect(d.pointerEvents, 'landscape: the idle dock takes no pointer events').toBe('none');
    const linesAtRest = await textLineRects(page);
    expect(linesAtRest.length, 'landscape: the transcript has text lines to test against').toBeGreaterThan(0);
    expect(
      m.btns.filter((b) => b.opacity > 0).filter((b) => linesAtRest.some((l) => intersects(b.rect, l))),
      'landscape: no visible Show less rect covers reply text at rest',
    ).toEqual([]);
    expect(await readerScrollsSeen(page), 'the reader never scrolled (no wheel/touch input)').toBe(0);

    await page.screenshot({ path: path.join(DOCK_SHOTS_DIR, 'idle-after-expand-844x390.png') });
    void turn;
  });

  test('a streamed DOM append keeps the idle-hidden dock hidden; a real scroll reveals it', async ({ page }) => {
    await openSingleCard(page);
    await waitForDockHidden(page);
    expect(await dockOpacity(page), 'the dock is idle-hidden before the append').toBe(0);

    // Simulate streaming: append a child inside the expanded card's text (a real DOM childList mutation —
    // exactly what a live repaint does). A resize/mutation paint must NOT reveal the dock.
    await page.evaluate(() => {
      const text = document.querySelector('#detail-messages .msg-text:not(.collapsed)');
      const p = document.createElement('p');
      p.textContent = 'streamed line — appended while the reader is at rest';
      text.appendChild(p);
    });
    await frame(page);
    await frame(page);
    let m = await dockMetrics(page);
    expect(dock(m).dock, 'still stuck after the append').toBe('stuck');
    expect(dock(m).idle, 'the mutation paint kept the idle flag').toBe(true);
    expect(dock(m).opacity, 'the streamed append does not reveal the dock').toBe(0);

    // A real reader scroll DOES reveal it.
    await readerScroll(page, 400, { steps: 2 });
    await expect.poll(() => dockOpacity(page), { message: 'a real scroll reveals the dock' }).toBe(1);
    m = await dockMetrics(page);
    expect(dock(m).idle, 'the scroll cleared the idle flag').toBe(false);
  });

  test('a repainted card’s FRESH Show less is hidden from its first frame while the dock is idle', async ({ page }) => {
    await openSingleCard(page);
    await waitForDockHidden(page);
    expect(
      await dockMetrics(page).then((mm) => mm.scrollerIdle),
      'the scroller carries the idle attribute before the repaint',
    ).toBe(true);

    // A renderer repaint REPLACES the scroller's children: clone the expanded card, strip every dock
    // attribute from the clone's FRESH `.msg-expand` (a repaint makes a button with no `data-dock` at all),
    // and swap it in. In the SAME task — before any rAF, so before the mutation observer can paint — the
    // fresh tab must ALREADY be hidden by the scroller's idle attribute. The pre-fix CSS only hid
    // `[data-dock="stuck"][data-dock-idle]`, so this fresh tab flashed visible over text for a frame.
    const firstFrame = await page.evaluate(() => {
      const box = document.getElementById('detail-messages');
      const btn = box.querySelector('.msg-expand');
      const card = btn.closest('.prompt-turn') || btn.parentElement;
      const clone = card.cloneNode(true);
      for (const b of clone.querySelectorAll('.msg-expand')) {
        b.removeAttribute('data-dock');
        b.removeAttribute('data-dock-idle');
      }
      card.replaceWith(clone);
      const fresh = box.querySelector('.msg-expand');
      const cs = getComputedStyle(fresh);
      return { dock: fresh.dataset.dock || null, opacity: cs.opacity, pointerEvents: cs.pointerEvents };
    });
    expect(firstFrame.dock, 'the fresh tab carries no data-dock yet').toBe(null);
    expect(firstFrame.opacity, 'the fresh tab is hidden in the SAME task, before any rAF').toBe('0');
    expect(firstFrame.pointerEvents, 'the fresh hidden tab takes no pointer events').toBe('none');

    // Two frames later (the mutation rAF has painted) it is still hidden — no flash window at all.
    await frame(page);
    await frame(page);
    let m = await dockMetrics(page);
    expect(dock(m).dock, 'the painted fresh tab is stuck').toBe('stuck');
    expect(dock(m).opacity, 'still hidden after the mutation paint').toBe(0);
    expect(m.scrollerIdle, 'still idle after the mutation paint').toBe(true);

    // A reader scroll is the ONE reveal.
    await readerScroll(page, 400, { steps: 2 });
    await expect.poll(() => dockOpacity(page), { message: 'a reader scroll reveals the fresh tab' }).toBe(1);
    m = await dockMetrics(page);
    expect(dock(m).idle, 'the scroll cleared the idle state').toBe(false);

    // detach() takes the scroller attribute with it — it is this module's own state.
    await idleOut(page); // re-arm: clock past IDLE_HIDE_MS again
    expect(
      await dockMetrics(page).then((mm) => mm.scrollerIdle),
      'idle again before detach',
    ).toBe(true);
    const idleAfterDetach = await page.evaluate(() => {
      const box = document.getElementById('detail-messages');
      const detach = window.PhoneShowLessDock.attach(box);
      detach();
      return box.hasAttribute('data-show-less-idle');
    });
    expect(idleAfterDetach, 'detach() removes the scroller idle attribute').toBe(false);
  });

  test('at 844x390 unread output shows Latest alone after idle — no Next', async ({ page }) => {
    fs.mkdirSync(DOCK_SHOTS_DIR, { recursive: true });
    await routePhone(page, {
      sessions: [card(SESSION_LONG)],
      messages: transcript(SESSION_LONG, { turns: 40 }),
    });
    await openTranscript(page, SESSION_LONG);
    // Full log: every message is its own keyed row, so a live assistant frame is a NEW key below the
    // reader. In conversation mode the frame folds into the turn the reader is already inside and never
    // counts as unread — the same reason mobile-scroll-nav.spec.js switches mode first.
    await page.locator('[data-timeline-mode="normal"]').click();
    await expect(page.locator('#detail-messages .message-row, #detail-messages .review-msg').first()).toBeVisible();
    await page.setViewportSize({ width: LANDSCAPE.width, height: LANDSCAPE.height });
    await emulateInsets(page, INSETS);
    await frame(page);

    // Reader travel up, away from the bottom …
    await readerScroll(page, -1200, { steps: 4 });
    await expect.poll(() => scrollerState(page).then((s) => s.bottomGap), {
      message: 'the reader is away from the bottom',
    }).toBeGreaterThanOrEqual(72);

    // … then one new assistant row arrives: the count shows and the down pair is Latest.
    await page.evaluate((sessionId) => {
      window.__CTM_MOBILE_TEST__.handleWsMessage({
        type: 'stream-event',
        ctmSessionId: sessionId,
        eventId: 'live-reply-0',
        eventType: 'assistant',
        timestamp: Date.now(),
        data: { type: 'assistant', text: 'Live reply: new output while the reader is away.', uuid: 'live-reply-0' },
      });
    }, SESSION_LONG);
    await expect(navBtn(page, 'latest'), 'the unread count shows on Latest').toContainText('1 new');
    await expect(navBtn(page, 'latest'), 'Latest is visible').toBeVisible();
    // Next is a travel aid; the pair in force is the reader's UP travel, so no Next.
    await expect(navBtn(page, 'next'), 'Next is not allowed while pinned to Latest').toBeHidden();

    // Idle: the travelled pair is dropped, but Latest stays while output is unread. Next is a
    // travel aid and must NOT ride along.
    await page.clock.runFor(3000);
    await frame(page);
    const st = await scrollerState(page);
    expect(st.bottomGap, 'the reader is still away from the bottom').toBeGreaterThanOrEqual(72);
    await expect(navBtn(page, 'latest'), 'Latest still shows the count').toContainText('1 new');
    await expect(navBtn(page, 'latest'), 'Latest is visible').toBeVisible();
    await expect(navBtn(page, 'next'), 'Next is not allowed with no travel').toBeHidden();
    await expect(navBtn(page, 'top'), 'the up pair is dropped').toBeHidden();

    await page.screenshot({ path: path.join(DOCK_SHOTS_DIR, 'idle-latest-only-844x390.png') });
  });
});
