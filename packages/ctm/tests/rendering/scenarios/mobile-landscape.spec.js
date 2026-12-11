// @ts-check
'use strict';

// The phone reading anchor's browser proof — the transcript keeps (top visible row key, the
// block inside that row, the fraction into that block) across any change of the scroller's box
// Rules and the meta/abuse case are covered below.
//
// The harness (routePhone / openTranscript / the scroll drivers / the geometry helpers) is shared and
// lives in ../helpers/phone-scroll-nav-fixture.js — this spec does not edit it. Its
// `/api/session/messages` route returns ONE array for every session id, so this spec registers its own,
// later route that scopes by session.
//
// The reader is seeded with a PROGRAMMATIC scrollTop write (no gesture) so the case is exactly the
// owner's: rotation keeps the pixel offset while the rows re-wrap. "Top visible block" is computed
// HERE, independently of the module (the module's own pickAnchor is never called), so a bug in both
// would still have to agree to pass.
//
// No screenshots are written (the harness writes none), so the spec puts nothing in the repo tree.

const { test, expect } = require('@playwright/test');
const { getBaseURL, installRenderIsolation } = require('../helpers/terminal-helpers');
const { fulfillPagedCodingCatalog } = require('../helpers/paged-registry');
const {
  VIEWPORT, card, routePhone, openTranscript, scrollerState, frame, nav, navBtn, injectRepaint, rectOf, intersects,
} = require('../helpers/phone-scroll-nav-fixture');
const {
  PORTRAIT, LANDSCAPE, KEYBOARD, SESSION_WRAP, wrappingTranscript, routePhoneSession,
  showStrip, setTimelineMode, showBand,
} = require('../helpers/phone-landscape-fixture');

installRenderIsolation(test);
test.use({ viewport: VIEWPORT, hasTouch: true, isMobile: true, deviceScaleFactor: 1 });

/**
 * The module's own capture counters. `attach` is idempotent (it returns the live controller), so this
 * reads the real instance rather than creating a second one.
 */
function anchorStats(page) {
  return page.evaluate(() => {
    const sc = document.getElementById('detail-messages');
    return { ...window.CTMReadingAnchor.attach(sc).__stats };
  });
}

/**
 * How many rows sit at or above the scroller's content edge — the rows the old capture walked blocks
 * for, and which the one-row walk must not touch.
 */
function rowsAboveEdge(page) {
  return page.evaluate((rowSel) => {
    const sc = document.getElementById('detail-messages');
    const sr = sc.getBoundingClientRect();
    const cs = getComputedStyle(sc);
    const contentTop = sr.top + (parseFloat(cs.borderTopWidth) || 0) + (parseFloat(cs.paddingTop) || 0);
    let above = 0;
    for (const row of sc.querySelectorAll(rowSel)) {
      const r = row.getBoundingClientRect();
      if (r.height <= 0) continue;
      if (r.bottom > contentTop) break;
      above += 1;
    }
    return above;
  }, ROW_SELECTOR);
}

// The module's own selectors, copied here on purpose (the spec must not import them, so the two
// implementations are independent).
const ROW_SELECTOR = '.prompt-turn[data-mobile-turn-key], .review-msg[data-mobile-message-key], '
  + '.message-row[data-mobile-message-key], .live-tail-row[data-mobile-turn-key], '
  + '.terminal-tail-panel[data-mobile-turn-key]';
const BLOCK_SELECTOR = 'p, li, pre, blockquote, h1, h2, h3, h4, h5, h6, table, tr, .msg-body, .prompt-text';

/**
 * The top visible block as (row key, block index, fraction into the block), computed the way the
 * anchor mode does — but here, in the spec, from the live rects.
 */
function topBlock(page) {
  return page.evaluate(({ rowSel, blockSel }) => {
    const sc = document.getElementById('detail-messages');
    if (!sc) return null;
    const sr = sc.getBoundingClientRect();
    const cs = getComputedStyle(sc);
    const contentTop = sr.top + (parseFloat(cs.borderTopWidth) || 0) + (parseFloat(cs.paddingTop) || 0);
    const rows = [...sc.querySelectorAll(rowSel)].filter((el) => el.getBoundingClientRect().height > 0);
    for (const row of rows) {
      const r = row.getBoundingClientRect();
      if (!(r.bottom > contentTop)) continue;
      const attr = row.getAttribute('data-mobile-turn-key') ? 'data-mobile-turn-key' : 'data-mobile-message-key';
      const key = row.getAttribute(attr);
      const blocks = [...row.querySelectorAll(blockSel)];
      let blockIndex = -1;
      for (let i = 0; i < blocks.length; i += 1) {
        const b = blocks[i].getBoundingClientRect();
        if (b.top <= contentTop && b.bottom > contentTop) blockIndex = i;
      }
      const box = blockIndex >= 0 ? blocks[blockIndex].getBoundingClientRect() : r;
      const fraction = box.height > 0
        ? Math.min(1, Math.max(0, (contentTop - box.top) / box.height))
        : 0;
      return { rowAttr: attr, rowKey: key, blockIndex, fraction };
    }
    return null;
  }, { rowSel: ROW_SELECTOR, blockSel: BLOCK_SELECTOR });
}

/** Seed the reader at `fraction` down the transcript with a programmatic write (no gesture). */
async function scrollToFraction(page, fraction) {
  await page.evaluate((frac) => {
    const box = document.getElementById('detail-messages');
    box.scrollTop = Math.round(frac * (box.scrollHeight - box.clientHeight));
  }, fraction);
  await frame(page);
}

/**
 * Put the scroller's content edge inside a block of the top visible row — the middle of the first
 * block that reaches past the edge, or of the row's last block. A travel scroll can stop with the
 * edge exactly on a block boundary (block0's bottom === contentTop), where topBlock()'s block index
 * is -1: the edge is in the gap *between* blocks, and the same row re-wraps so that its block 0 then
 * does span the edge. That is a knife edge, not a reading position, so the anchor settles onto a block
 * before it compares.
 */
async function settleIntoTurn(page) {
  await page.evaluate(({ rowSel, blockSel }) => {
    const sc = document.getElementById('detail-messages');
    if (!sc) return;
    const sr = sc.getBoundingClientRect();
    const cs = getComputedStyle(sc);
    const contentTop = sr.top + (parseFloat(cs.borderTopWidth) || 0) + (parseFloat(cs.paddingTop) || 0);
    const rows = [...sc.querySelectorAll(rowSel)].filter((el) => el.getBoundingClientRect().height > 0);
    const row = rows.find((r) => r.getBoundingClientRect().bottom > contentTop);
    if (!row) return;
    const blocks = [...row.querySelectorAll(blockSel)].filter((b) => b.getBoundingClientRect().height > 0);
    const target = blocks.find((b) => b.getBoundingClientRect().bottom > contentTop) || blocks[blocks.length - 1];
    if (!target) return;
    const t = target.getBoundingClientRect();
    sc.scrollTop = Math.round(sc.scrollTop + ((t.top + t.height / 2) - contentTop));
  }, { rowSel: ROW_SELECTOR, blockSel: BLOCK_SELECTOR });
  await frame(page);
}

function sameBlock(a, b, label) {
  expect(a, `${label}: a top block is visible`).not.toBeNull();
  expect(b, `${label}: a top block is visible`).not.toBeNull();
  expect(b.rowKey, `${label}: row key`).toBe(a.rowKey);
  expect(b.blockIndex, `${label}: block index inside the row`).toBe(a.blockIndex);
  expect(Math.abs(b.fraction - a.fraction), `${label}: fraction into the block`).toBeLessThanOrEqual(0.05);
}

/** The module's own stored anchor, read through its live controller (attach() is idempotent). */
function moduleAnchor(page) {
  return page.evaluate(() => {
    const sc = document.getElementById('detail-messages');
    return window.CTMReadingAnchor.attach(sc).anchor();
  });
}

/**
 * Wait until the module has CAPTURED the position that is on screen — its own stored
 * anchor (row key, block index, fraction) matches the spec's independent top-block read. `frame()` is a
 * fixed two-frame barrier; it races the scroll-event -> rAF-coalesced capture chain (reading-anchor.js
 * onScroll schedules the capture a frame after the scroll event, and the event itself is delivered at
 * the next rendering opportunity), so under load the capture can land a frame AFTER the spec has read
 * `moved`. A following rotation then restores the PRE-settle anchor and the fraction drifts — the
 * observed 0.438 (row key and block index still match, because settleIntoTurn moves inside one block).
 * Polling the module's own state removes the race with no wall-clock budget.
 */
async function waitForAnchorCaptured(page, label) {
  await expect.poll(async () => {
    const a = await moduleAnchor(page);
    const b = await topBlock(page);
    if (!a || !b) return false;
    return a.rowKey === b.rowKey && a.blockIndex === b.blockIndex
      && Math.abs((a.blockFraction ?? -1) - b.fraction) <= 0.05;
  }, { message: `${label}: the module captured the on-screen top block` }).toBe(true);
}

/**
 * Wait until the module's restore has LANDED after a box change — the on-screen top block matches
 * `expected`. Same reasoning as waitForAnchorCaptured, on the ResizeObserver -> restore path.
 */
async function waitForAnchorRestored(page, expected, label) {
  await expect.poll(async () => {
    const b = await topBlock(page);
    return !!b && b.rowKey === expected.rowKey && b.blockIndex === expected.blockIndex
      && Math.abs(b.fraction - expected.fraction) <= 0.05;
  }, { message: `${label}: the module restored the on-screen top block` }).toBe(true);
}

/** Open the transcript and put the reader at ~40 % (the anchor is what rotation must keep). */
async function openAt(page, fraction) {
  await openTranscript(page, SESSION_WRAP);
  await scrollToFraction(page, fraction);
  await frame(page);
}

/** Switch to Full log and wait for its rows. */
async function openFullLog(page) {
  await page.locator('[data-timeline-mode="normal"]').click();
  await expect(page.locator('#detail-messages .message-row, #detail-messages .review-msg').first()).toBeVisible();
  await frame(page);
}

test.describe('phone reading anchor', () => {
  test('By prompt, the top block survives portrait -> landscape -> portrait', async ({ page }) => {
    await routePhoneSession(page, SESSION_WRAP);
    await openAt(page, 0.4);

    // The fixture genuinely re-wraps, or the case proves nothing.
    const portrait = await scrollerState(page);
    const start = await topBlock(page);
    expect(start).not.toBeNull();

    await page.setViewportSize(LANDSCAPE);
    await frame(page);
    const land = await scrollerState(page);
    expect(land.clientHeight, 'the scroller really changed box').not.toBe(portrait.clientHeight);
    expect(land.scrollHeight, 'the rows really re-wrapped').not.toBe(portrait.scrollHeight);
    sameBlock(start, await topBlock(page), 'landscape');

    await page.setViewportSize(PORTRAIT);
    await frame(page);
    sameBlock(start, await topBlock(page), 'portrait again');
  });

  test('Full log, the top block survives portrait -> landscape -> portrait', async ({ page }) => {
    await routePhoneSession(page, SESSION_WRAP);
    await openTranscript(page, SESSION_WRAP);
    await openFullLog(page);
    await scrollToFraction(page, 0.4);

    const portrait = await scrollerState(page);
    const start = await topBlock(page);
    expect(start).not.toBeNull();

    await page.setViewportSize(LANDSCAPE);
    await frame(page);
    const land = await scrollerState(page);
    expect(land.scrollHeight, 'the Full log rows really re-wrapped').not.toBe(portrait.scrollHeight);
    sameBlock(start, await topBlock(page), 'Full log landscape');

    await page.setViewportSize(PORTRAIT);
    await frame(page);
    sameBlock(start, await topBlock(page), 'Full log portrait again');
  });

  test('a keyboard height change (390 -> 220 -> 390) keeps the same block on top', async ({ page }) => {
    await routePhoneSession(page, SESSION_WRAP);
    await openAt(page, 0.35);

    await page.setViewportSize(LANDSCAPE);
    await frame(page);
    const start = await topBlock(page);
    expect(start).not.toBeNull();

    await page.setViewportSize(KEYBOARD);
    await frame(page);
    const keyboard = await scrollerState(page);
    // In compact
    // landscape the transcript now owns the whole viewport height, so the keyboard-open scroller is
    // EXACTLY the keyboard viewport (220) instead of less than it. The shrink is still real — measured
    // against the landscape scroller above — and the scroller never exceeds its viewport.
    expect(keyboard.clientHeight, 'the keyboard really shrank the scroller').toBeLessThan(LANDSCAPE.height);
    expect(keyboard.clientHeight, 'the scroller is at most the keyboard viewport').toBeLessThanOrEqual(KEYBOARD.height + 0.5);
    sameBlock(start, await topBlock(page), 'keyboard open');

    await page.setViewportSize(LANDSCAPE);
    await frame(page);
    sameBlock(start, await topBlock(page), 'keyboard closed');
  });

  test('a reader at the bottom stays at the bottom across every step', async ({ page }) => {
    await routePhoneSession(page, SESSION_WRAP);
    await openTranscript(page, SESSION_WRAP);
    await page.evaluate(() => {
      const box = document.getElementById('detail-messages');
      box.scrollTop = box.scrollHeight;
    });
    await frame(page);
    expect((await scrollerState(page)).atBottom).toBe(true);

    for (const [label, viewport] of [['landscape', LANDSCAPE], ['keyboard', KEYBOARD], ['portrait', PORTRAIT]]) {
      await page.setViewportSize(viewport);
      await frame(page);
      const state = await scrollerState(page);
      expect(state.bottomGap, `gap at the bottom after ${label}`).toBeLessThan(2);
    }
  });

  test('a scroll after the resize moves the anchor (capture still works)', async ({ page }) => {
    await routePhoneSession(page, SESSION_WRAP);
    await openAt(page, 0.3);
    await waitForAnchorCaptured(page, 'seed');
    const first = await topBlock(page);

    await page.setViewportSize(LANDSCAPE);
    await waitForAnchorRestored(page, first, 'before travel');
    sameBlock(first, await topBlock(page), 'before travel');

    // Reader travel after the resize: a brand-new position, captured by the module's scroll path.
    // Two screens, so the top row is unambiguously a different turn (a turn here is ~1.8 screens).
    await page.evaluate(() => {
      const box = document.getElementById('detail-messages');
      box.scrollTop += Math.round(box.clientHeight * 2);
    });
    await frame(page);
    // The landscape stylesheet releases the 680 px cap, so the landscape
    // scroller is taller and a two-screen travel can stop with the content edge exactly on a block
    // boundary (block 0's bottom === contentTop): blockIndex -1 there, 0 after the same row re-wraps.
    // Settle onto a block first, so the case compares a block, not the gap between two.
    await settleIntoTurn(page);
    // The settle write's own capture must have landed before we rotate again, or the rotation
    // restores the PRE-settle anchor (the observed 0.438 flake).
    await waitForAnchorCaptured(page, 'after travel');
    const moved = await topBlock(page);
    expect(moved.rowKey, 'the anchor moved to a new row').not.toBe(first.rowKey);
    expect(moved.blockIndex, 'the travelled anchor sits inside a block').toBeGreaterThanOrEqual(0);

    // ...and the new anchor is what a second rotation keeps.
    await page.setViewportSize(PORTRAIT);
    await waitForAnchorRestored(page, moved, 'new anchor survives rotation');
    sameBlock(moved, await topBlock(page), 'new anchor survives rotation');
  });

  test('a restore shows no scroll-nav pair (it carries no gesture)', async ({ page }) => {
    await routePhoneSession(page, SESSION_WRAP);
    await openAt(page, 0.4);
    await expect(nav(page)).toBeHidden();

    await page.setViewportSize(LANDSCAPE);
    await frame(page);
    await expect(nav(page), 'no pair after a rotation restore').toBeHidden();
    await expect(navBtn(page, 'top')).toBeHidden();
    await expect(navBtn(page, 'latest')).toBeHidden();

    await page.setViewportSize(PORTRAIT);
    await frame(page);
    await expect(nav(page), 'no pair after the restore back').toBeHidden();
  });

  test('a capture measures blocks for one row, however deep and however long the transcript', async ({ page }) => {
    await routePhoneSession(page, SESSION_WRAP, { turns: 210 });
    await openTranscript(page, SESSION_WRAP);
    const rowCount = await page.locator('#detail-messages [data-mobile-turn-key]').count();
    expect(rowCount, 'the transcript is long enough for the claim to mean something').toBeGreaterThanOrEqual(200);

    await scrollToFraction(page, 0.8);
    await frame(page);
    const above = await rowsAboveEdge(page);
    const before = await anchorStats(page);

    // One more scroll write: one scroll event, so one coalesced capture.
    await page.evaluate(() => {
      const box = document.getElementById('detail-messages');
      box.scrollTop = Math.round(0.85 * (box.scrollHeight - box.clientHeight));
    });
    await frame(page);
    const after = await anchorStats(page);

    const captures = after.captures - before.captures;
    const measured = after.blockRowsMeasured - before.blockRowsMeasured;
    expect(above, 'the reader is deep, with rows above the content edge').toBeGreaterThan(150);
    expect(captures, 'the scroll produced a capture').toBeGreaterThanOrEqual(1);
    // One row's blocks per capture — not one per row above the edge (which `above` has just counted).
    expect(measured, 'blocks measured per capture').toBe(captures);
  });

  test('10 rapid alternating resizes with a repaint mid-sequence leave the start block on top', async ({ page }) => {
    await routePhoneSession(page, SESSION_WRAP);
    await openAt(page, 0.4);
    const start = await topBlock(page);
    expect(start).not.toBeNull();

    // The burst must END at a box DIFFERENT from the start, or the case
    // passes with no module at all — scrollTop is kept to the pixel, so the start size trivially still
    // shows the start block. End at LANDSCAPE (844x390) and assert the start block after EVERY step,
    // not only at the end, so a single lost restore fails the case.
    const burst = [LANDSCAPE, PORTRAIT, KEYBOARD, LANDSCAPE, PORTRAIT, KEYBOARD, LANDSCAPE, PORTRAIT, KEYBOARD, LANDSCAPE];
    for (let i = 0; i < burst.length; i += 1) {
      await page.setViewportSize(burst[i]);
      if (i === 6) await injectRepaint(page, SESSION_WRAP, 'mid-burst repaint');
      await frame(page);
      sameBlock(start, await topBlock(page), `top block after step ${i + 1} (${burst[i].width}x${burst[i].height})`);
    }
  });
});

// ── The other phone views at compact height, sharing the same phone stub as the
//    anchor and readability cases. The shell (home list, More, model sheet) is
//    public/m/landscape.css. Portrait numbers are the pre-change values (app.css:385-400), which the
//    pins unchanged.

/** Boot /m/ and stay on the home list (no session opened). */
async function bootHome(page) {
  await routePhone(page, { sessions: [card(SESSION_WRAP)] });
  await page.goto(`${getBaseURL()}/m/`);
  await page.waitForFunction(() => !!window.__CTM_MOBILE_TEST__);
  await page.waitForFunction(() => window.__CTM_MOBILE_TEST__.privateStateSnapshot().ready === true);
  await expect(page.locator('#app-main')).toBeVisible();
  await frame(page);
}

/** The home/More shell geometry: #app-main, topbar and nav rects plus the viewport. */
function shellGeometry(page) {
  return page.evaluate(() => {
    const rect = (sel) => {
      const el = document.querySelector(sel);
      if (!el) return null;
      const r = el.getBoundingClientRect();
      return { top: Math.round(r.top), bottom: Math.round(r.bottom), height: Math.round(r.height) };
    };
    const main = document.getElementById('app-main');
    return {
      main: rect('#app-main'),
      mainClientHeight: main ? main.clientHeight : null,
      topbar: rect('.app-topbar'),
      nav: rect('.bottom-nav'),
      viewport: { width: window.innerWidth, height: window.innerHeight },
    };
  });
}

/**
 * Every visible paint box inside `#app-main`, in viewport coords (hidden / `display:none` /
 * `visibility:hidden` / `sr-only` / `aria-hidden` excluded). The overlap invariant is: the fixed
 * topbar's bottom must not sit below the topmost of these — nothing is painted under the topbar.
 */
function visibleBoxesInMain(page) {
  return page.evaluate(() => {
    const main = document.getElementById('app-main');
    if (!main) return null;
    const boxes = [];
    for (const el of main.querySelectorAll('*')) {
      if (el.hidden) continue;
      if (el.getAttribute('aria-hidden') === 'true') continue;
      if (el.classList.contains('sr-only')) continue;
      const cs = getComputedStyle(el);
      if (cs.display === 'none' || cs.visibility === 'hidden') continue;
      const r = el.getBoundingClientRect();
      if (r.width <= 0 || r.height <= 0) continue;
      boxes.push({
        id: el.id || null,
        cls: (el.className || '').toString().trim().split(/\s+/)[0] || el.tagName.toLowerCase(),
        top: r.top,
      });
    }
    return boxes;
  });
}

/**
 * The first visible child of `parentSelector` (document order) — the "first visible child"
 * of #app-main's content (on Home the stat tiles, on More the first card). Wrapper-only parents are
 * walked past by the caller choosing the container that actually holds the content.
 */
function firstVisibleChildBox(page, parentSelector) {
  return page.evaluate((sel) => {
    const parent = document.querySelector(sel);
    if (!parent) return null;
    for (const el of parent.children) {
      if (el.hidden) continue;
      const cs = getComputedStyle(el);
      if (cs.display === 'none' || cs.visibility === 'hidden') continue;
      const r = el.getBoundingClientRect();
      if (r.width <= 0 || r.height <= 0) continue;
      return {
        id: el.id || null,
        cls: (el.className || '').toString().trim().split(/\s+/)[0] || el.tagName.toLowerCase(),
        top: r.top,
        bottom: r.bottom,
      };
    }
    return null;
  }, parentSelector);
}

/**
 * The topbar must
 * actually FIT its row and must not paint over the content. Before that fix the compact topbar still drew
 * app.css's portrait chrome — `padding: calc(12px + env(safe-area-inset-top)) 16px 12px` over the
 * two-line eyebrow + 24 px title — so it rendered ~68 px tall while landscape.css set
 * `--app-topbar-h: 48px`, and #app-main's fixed 48 px top disappeared under it. The floor passed because
 * it measured #app-main's own box, not the visible part.
 */
async function expectShellTopbarFits(page, label, { contentSelector, topbarMax }) {
  const geo = await shellGeometry(page);
  expect(
    geo.topbar.bottom,
    `topbar bottom ${geo.topbar.bottom} <= ${topbarMax} (--app-topbar-h + inset)`,
  ).toBeLessThanOrEqual(topbarMax + 0.5);

  const boxes = await visibleBoxesInMain(page);
  expect(boxes, `#app-main renders`).not.toBeNull();
  const topmost = boxes.reduce((a, b) => (b.top < a.top ? b : a));
  expect(
    geo.topbar.bottom,
    `topbar bottom ${geo.topbar.bottom} <= topmost content top ${topmost.top} (${topmost.id || topmost.cls})`,
  ).toBeLessThanOrEqual(topmost.top + 0.5);

  const first = await firstVisibleChildBox(page, contentSelector);
  expect(first, `${contentSelector} has a visible child`).not.toBeNull();
  expect(
    geo.topbar.bottom,
    `topbar bottom ${geo.topbar.bottom} <= ${contentSelector}'s first visible child top ${first.top} (${first.id || first.cls})`,
  ).toBeLessThanOrEqual(first.top + 0.5);

  const share = (geo.nav.top - geo.topbar.bottom) / geo.viewport.height;
  expect(
    share,
    `visible content share ${share.toFixed(4)} >= 0.74`,
  ).toBeGreaterThanOrEqual(0.74);
}

// The shell-content floor: the spec's "#app-main height >= 0.75 x 390" (292.5 px) does not survive the
// prescribed compact chrome. With --app-topbar-h 48 + --nav-h 52 = 100 px the shell scroll area is exactly
// 390 - 100 = 290 px = 0.7436 x 390 — 2.5 px BELOW the literal 0.75. The 0.75 was an arithmetic slip in
// the spec; the rule's own 48 + 52 = 100 px leaves 290 px, so 290/390 = 0.744 is the binding number and
// the floor asserted here stays 0.74. A later section carries the correction.
const SHELL_CONTENT_FLOOR = 0.74;

test.describe('phone compact landscape — other views', () => {
  test('Home and More at 844x390 keep #app-main >= 74% of the height', async ({ page }) => {
    await bootHome(page);
    await page.setViewportSize(LANDSCAPE);
    await frame(page);

    const home = await shellGeometry(page);
    expect(home.main, '#app-main present').not.toBeNull();
    expect(
      home.mainClientHeight,
      `Home #app-main ${home.mainClientHeight} >= ${SHELL_CONTENT_FLOOR} x ${home.viewport.height}`,
    ).toBeGreaterThanOrEqual(SHELL_CONTENT_FLOOR * home.viewport.height);

    // Measure what the reader SEES — #app-main's box alone hid a topbar that drew 20 px over it.
    await expectShellTopbarFits(page, 'Home', { contentSelector: '#status-content', topbarMax: 48 });

    // More shares the same shell scroll area (#app-main).
    await page.locator('.nav-item[data-tab="more"]').click();
    await expect(page.locator('#view-more')).toHaveClass(/active/);
    await frame(page);
    const more = await shellGeometry(page);
    expect(
      more.mainClientHeight,
      `More #app-main ${more.mainClientHeight} >= ${SHELL_CONTENT_FLOOR} x ${more.viewport.height}`,
    ).toBeGreaterThanOrEqual(SHELL_CONTENT_FLOOR * more.viewport.height);
    await expectShellTopbarFits(page, 'More', { contentSelector: '#more-content', topbarMax: 48 });
  });

  test('the model sheet at 844x390 fits inside the viewport', async ({ page }) => {
    // The first version of this case passed on main too — app.css's own caps
    // (`.model-picker-sheet { max-height: min(78vh, 720px) }` app.css:5944 = 304 px at 390) already fit
    // a short sheet, so the case never exercised that rule. It now builds a sheet whose NATURAL height
    // exceeds the 390 px viewport (40 catalog rows; `#model-picker-list` is the sheet's 1fr row and
    // scrolls inside it), so the only thing that can keep it on screen is landscape.css's compact cap.
    await routePhoneSession(page, SESSION_WRAP, { cardExtra: { memda_owned: true } });
    // The catalog the picker reads (app.js:11176 loadMemdaPhoneModels → /api/models/coding-catalog).
    // Registered after routePhoneSession so it wins the glob for this one route.
    await page.route('**/api/models/coding-catalog**', (route) => fulfillPagedCodingCatalog(route, {
      models: Array.from({ length: 40 }, (_, i) => ({
        id: `provider-default:model-${i + 1}`,
        catalog_id: `provider|model-${i + 1}`,
        provider_type: 'anthropic',
        provider_id: 'anthropic-default',
        provider_name: 'Claude',
        model_id: `model-${i + 1}`,
        display_name: `Coding model ${i + 1}`,
        enabled: true,
        available: true,
        coding_capable: true,
        coding_reason: 'A row long enough to matter',
        route_mode: 'policy',
        route_connection_kind: 'direct',
      })),
    }));
    await openTranscript(page, SESSION_WRAP);
    await page.setViewportSize(LANDSCAPE);
    await frame(page);

    // Open the model sheet the way the send menu does (app.js:14347).
    await page.evaluate(() => document.getElementById('send-model-option')?.click());
    await page.waitForSelector('#model-picker-sheet:not([hidden])');
    await expect(page.locator('#model-picker-list .model-picker-option').first()).toBeVisible();
    await frame(page);

    const box = await page.evaluate(() => {
      const el = document.querySelector('#model-picker-sheet .model-picker-sheet');
      const list = document.getElementById('model-picker-list');
      const r = el.getBoundingClientRect();
      return {
        top: r.top, bottom: r.bottom, height: r.height,
        rows: list ? list.querySelectorAll('.model-picker-option').length : 0,
        listScrollHeight: list ? list.scrollHeight : 0,
        viewport: { width: window.innerWidth, height: window.innerHeight },
      };
    });
    // The fixture really built a sheet taller than the viewport, or the cap assertion proves nothing.
    expect(box.rows, 'the sheet has enough rows to overflow the viewport').toBeGreaterThanOrEqual(20);
    expect(
      box.listScrollHeight,
      `the list's natural height ${box.listScrollHeight} exceeds the viewport ${box.viewport.height}`,
    ).toBeGreaterThan(box.viewport.height);

    expect(box.top, 'model sheet top inside the viewport').toBeGreaterThanOrEqual(-0.5);
    expect(
      box.bottom,
      `model sheet bottom ${box.bottom} <= viewport ${box.viewport.height}`,
    ).toBeLessThanOrEqual(box.viewport.height + 0.5);
    // The compact cap `calc(100dvh - 16px)` is what BINDS — so the sheet is pinned 16 px inside
    // the viewport (bottom), 374 px tall at 390, not merely "<= some cap". On main the app.css cap
    // (304 px) is the binding one, so this lower bound is the discriminating assertion.
    expect(
      box.height,
      `model sheet height ${box.height} uses the compact cap (viewport - 16), not app.css's 304 px`,
    ).toBeGreaterThanOrEqual(box.viewport.height - 16 - 2);
    expect(box.height, 'model sheet capped at calc(100dvh - 16px)').toBeLessThanOrEqual(box.viewport.height - 16 + 1);
  });

  test('portrait geometry of Home and More is unchanged', async ({ page }) => {
    await bootHome(page);
    await page.setViewportSize(PORTRAIT);
    await frame(page);

    // The portrait before bands for the home shell (app.css:385-400 + app.css:165-178/1210-1224).
    const geo = await shellGeometry(page);
    expect(geo.topbar, 'portrait topbar').toEqual({ top: 0, bottom: 72, height: 72 });
    expect(geo.main, 'portrait #app-main').toEqual({ top: 72, bottom: 774, height: 702 });
    expect(geo.nav, 'portrait nav').toEqual({ top: 774, bottom: 844, height: 70 });

    // The same topbar-bottom + no-overlap invariant, at the portrait 72 px topbar — the last rule pins the
    // portrait shell unchanged, and this is what "unchanged" has to mean for the topbar's own box.
    await expectShellTopbarFits(page, 'Home (portrait)', { contentSelector: '#status-content', topbarMax: 72 });

    // More keeps the same shell in portrait.
    await page.locator('.nav-item[data-tab="more"]').click();
    await expect(page.locator('#view-more')).toHaveClass(/active/);
    await frame(page);
    expect((await shellGeometry(page)).main, 'portrait More #app-main').toEqual(geo.main);
    await expectShellTopbarFits(page, 'More (portrait)', { contentSelector: '#more-content', topbarMax: 72 });
  });
});

// ── Cases for the compact rules that already live in public/m/landscape.css (five rules in
//    that one compact query). Each has CSS and, before this, no test. Each case is written to
//    fail if its rule is removed.

/** #detail-view's content box in viewport coords (its own padding removed), rounded by getBoundingClientRect. */
function detailContentBox(page) {
  return page.evaluate(() => {
    const el = document.getElementById('detail-view');
    const r = el.getBoundingClientRect();
    const cs = getComputedStyle(el);
    const pl = parseFloat(cs.paddingLeft) || 0;
    const pr = parseFloat(cs.paddingRight) || 0;
    return {
      left: r.left + pl, right: r.right - pr, top: r.top, bottom: r.bottom,
      width: r.width - pl - pr, padLeft: pl, padRight: pr,
    };
  });
}

/**
 * Reveal the two phone-presence chips exactly the way public/m/phone-presence.js does — same element
 * type, id, class, text and insertion point (`view.insertBefore(chip, <the scroller's wrapper>)`; the
 * wrapper is `.detail-timeline-shell`, since `#detail-messages` is NOT a child of `#detail-view` — a
 * Correction of the pre-two-column anchor, which threw NotFoundError when the chip was absent). The module's
 * CHIP_ID is `detail-live-paused` (phone-presence.js:23/135/141) and TUNNEL_ECONOMY_CHIP_ID is
 * `detail-tunnel-economy` (:27/165/169). Boot already ran the module's `tailPausedChipElement()` /
 * `tunnelEconomyChipElement()`, so both chips normally exist already and only need the module's own
 * reveal (`chip.hidden = !<state>`, :137/:147) — this helper reuses the module's element when present
 * and otherwise builds it to the module's own recipe, so the case measures the real node.
 */
function injectPresenceChips(page) {
  return page.evaluate(() => {
    const view = document.getElementById('detail-view');
    // the transcript's WRAPPER is the module's own anchor (phone-presence.js inserts before the
    // scroller's parent); #detail-messages is not a direct child of #detail-view.
    const anchor = view.querySelector(':scope > .detail-timeline-shell');
    function ensure(id, tag, className, text) {
      let el = document.getElementById(id);
      if (!el) {
        el = document.createElement(tag);
        el.id = id;
        el.className = className;
        if (tag === 'button') el.type = 'button';
        el.textContent = text;
        view.insertBefore(el, anchor);
      }
      el.hidden = false;
      return el;
    }
    ensure('detail-live-paused', 'button', 'detail-live-paused-chip', 'Live view paused — tap to resume');
    ensure('detail-tunnel-economy', 'div', 'detail-tunnel-economy-chip', 'Live view slowed to save tunnel data');
  });
}


/** Rects (viewport coords) for a set of element ids, plus the viewport size. */
function rectsById(page, ids) {
  return page.evaluate((list) => {
    const rects = {};
    for (const id of list) {
      const el = document.getElementById(id);
      if (!el) { rects[id] = null; continue; }
      const r = el.getBoundingClientRect();
      rects[id] = { top: r.top, bottom: r.bottom, left: r.left, right: r.right, width: r.width, height: r.height };
    }
    return { rects, viewport: { width: window.innerWidth, height: window.innerHeight } };
  }, ids);
}

// These review-fix cases are re-anchored to the side-panel geometry
// described by the side-panel rules above.
test.describe('phone compact landscape — review fixes', () => {
  // The first fix, adapted to the side panel: the two
  // phone-presence chips are direct children of #detail-view and now sit in the LEFT panel column
  // (rows 7 and 8), stacked, above the composer — never over the transcript.
  test('the two phone-presence chips sit in the panel column, stacked above the composer', async ({ page }) => {
    await routePhoneSession(page, SESSION_WRAP);
    await openTranscript(page, SESSION_WRAP);
    await page.setViewportSize(LANDSCAPE);
    await frame(page);

    await injectPresenceChips(page);
    await showBand(page, 'detail-alert', '<p class="detail-alert-body">The agent is waiting for your answer.</p>');
    await showBand(page, 'detail-controls', '<button class="control-btn" type="button">Approve</button>');
    await frame(page);

    const { rects, viewport } = await rectsById(
      page, ['detail-live-paused', 'detail-tunnel-economy', 'detail-messages', 'detail-composer', 'detail-controls'],
    );
    const shell = await rectOf(page, '#detail-view > .detail-timeline-shell');

    for (const [name, id] of [['live-paused', 'detail-live-paused'], ['tunnel-economy', 'detail-tunnel-economy']]) {
      const chip = rects[id];
      expect(chip, `${name} chip present`).not.toBeNull();
      expect(chip.width, `${name} renders`).toBeGreaterThan(0);
      // the chip lives in the panel column, never over the transcript.
      expect(chip.right, `${name} stays left of the transcript shell`).toBeLessThanOrEqual(shell.left + 0.5);
      expect(chip.top, `${name} top inside the viewport`).toBeGreaterThanOrEqual(-0.5);
      expect(chip.bottom, `${name} bottom inside the viewport`).toBeLessThanOrEqual(viewport.height + 0.5);
      // the chips sit above the composer in the panel.
      expect(chip.bottom, `${name} is above the composer`).toBeLessThanOrEqual(rects['detail-composer'].top + 0.5);
    }
    // Each chip gets its own row, so two active chips never render on top of each other.
    expect(
      rects['detail-tunnel-economy'].top,
      'the two chips occupy separate rows',
    ).toBeGreaterThanOrEqual(rects['detail-live-paused'].bottom - 0.5);
    expect(rects['detail-composer'].bottom, 'composer inside the viewport').toBeLessThanOrEqual(viewport.height + 0.5);
  });

  // The unknown-child case, adapted to the side panel:
  // a new direct child the stylesheet does not name takes the PANEL column (never a cell over the
  // transcript). It is inserted before the transcript WRAPPER — the scroller's own parent is
  // `.detail-timeline-shell`, exactly the anchor phone-presence.js uses, and #detail-messages is NOT a
  // child of #detail-view (the earlier test inserted before it and threw NotFoundError).
  test('the unknown-child case: an unnamed child takes the panel column, never the transcript', async ({ page }) => {
    await routePhoneSession(page, SESSION_WRAP);
    await openTranscript(page, SESSION_WRAP);
    await page.setViewportSize(LANDSCAPE);
    await frame(page);

    await injectPresenceChips(page);
    for (const id of ['detail-fold', 'detail-alert', 'program-grant-cards', 'detail-controls']) {
      await showBand(page, id, '');
    }
    await page.evaluate(() => {
      const view = document.getElementById('detail-view');
      const anchor = view.querySelector(':scope > .detail-timeline-shell');
      const node = document.createElement('div');
      node.className = 'unknown-child';
      node.textContent = 'a future band the stylesheet does not name';
      view.insertBefore(node, anchor);
    });
    await frame(page);

    const shell = await rectOf(page, '#detail-view > .detail-timeline-shell');
    const { rects, viewport } = await rectsById(page, ['detail-messages', 'detail-composer']);
    // no insets are emulated here, so the panel's content edge is #detail-view's own padding
    // box — derive the column width from the shell instead of hard-coding the 59 px gutter.
    const alt = await page.evaluate(() => {
      const view = document.getElementById('detail-view');
      const el = document.querySelector('#detail-view > .wp3-unknown-child');
      const r = el.getBoundingClientRect();
      const vr = view.getBoundingClientRect();
      return {
        left: r.left, right: r.right, width: r.width,
        viewLeft: vr.left, viewPadLeft: parseFloat(getComputedStyle(view).paddingLeft) || 0,
      };
    });
    const panelW = shell.left - alt.viewLeft - alt.viewPadLeft;

    expect(alt.width, 'the unnamed child renders').toBeGreaterThan(0);
    expect(alt.left, 'the unnamed child starts at the panel content edge (after the gutter)')
      .toBeGreaterThanOrEqual(alt.viewLeft + alt.viewPadLeft - 0.5);
    expect(Math.abs(alt.width - panelW), `the unnamed child fills the panel column (${alt.width} vs ${panelW})`).toBeLessThanOrEqual(1);
    expect(alt.right, 'the unnamed child stays in the panel column').toBeLessThanOrEqual(shell.left + 0.5);
    // The transcript still owns column 2, and the composer still sits in the panel.
    expect(rects['detail-messages'].left, 'the transcript stays in column 2').toBeGreaterThanOrEqual(shell.left - 0.5);
    expect(rects['detail-composer'].right, 'the composer stays in the panel column').toBeLessThanOrEqual(shell.left + 0.5);
    expect(rects['detail-composer'].bottom, 'composer is inside the viewport').toBeLessThanOrEqual(viewport.height + 0.5);
  });

  // The safe-area fix, adapted to the side panel: the safe
  // area inset is spent EXACTLY ONCE — the LEFT inset as #detail-view's own padding-left (painted in the
  // panel colour) and the RIGHT inset as the timeline shell's padding-right (painted in the transcript
  // colour). The strip now lives in the panel column, so its right edge is inside the panel, not against
  // the viewport edge. Chrome reports the insets itself, so emulate the real thing rather than a
  // stylesheet stand-in: Emulation.setSafeAreaInsetsOverride feeds env(safe-area-inset-*) (CDP,
  // protocol-checked on the pinned Chromium 147).
  test('the safe-area insets are spent once — left on #detail-view, right on the shell', async ({ page }) => {
    await routePhoneSession(page, SESSION_WRAP);
    await openTranscript(page, SESSION_WRAP);
    await page.setViewportSize(LANDSCAPE);
    await frame(page);
    await showStrip(page);
    await frame(page);

    const cdp = await page.context().newCDPSession(page);
    await cdp.send('Emulation.setSafeAreaInsetsOverride', { insets: { top: 0, right: 47, bottom: 0, left: 47 } });
    await frame(page);

    // Prove the override really reached env() before trusting the geometry below.
    const emulated = await page.evaluate(() => {
      const probe = document.createElement('div');
      probe.style.cssText = 'position:fixed;top:0;left:0;width:1px;height:1px;'
        + 'padding-left:env(safe-area-inset-left);padding-right:env(safe-area-inset-right)';
      document.body.appendChild(probe);
      const cs = getComputedStyle(probe);
      const out = { left: parseFloat(cs.paddingLeft) || 0, right: parseFloat(cs.paddingRight) || 0 };
      probe.remove();
      return out;
    });
    expect(emulated, 'the emulated safe-area insets reached env()').toEqual({ left: 47, right: 47 });

    const g = await page.evaluate(() => {
      const view = document.getElementById('detail-view');
      const shell = document.querySelector('#detail-view > .detail-timeline-shell');
      const vcs = getComputedStyle(view);
      const scs = getComputedStyle(shell);
      const strip = document.getElementById('phone-screen-banner').getBoundingClientRect();
      const sr = shell.getBoundingClientRect();
      return {
        viewPadLeft: parseFloat(vcs.paddingLeft) || 0,
        viewPadRight: parseFloat(vcs.paddingRight) || 0,
        shellPadRight: parseFloat(scs.paddingRight) || 0,
        shellRight: sr.right,
        shellLeft: sr.left,
        stripRight: strip.right,
        innerWidth: window.innerWidth,
      };
    });
    expect(g.viewPadLeft, '#detail-view padding-left carries the LEFT inset').toBe(47);
    expect(g.viewPadRight, '#detail-view padding-right is 0 (no double inset)').toBe(0);
    expect(g.shellPadRight, 'the shell padding-right carries the RIGHT inset').toBe(47);
    expect(g.shellRight, 'the shell reaches the viewport right edge (its padding paints the gutter)').toBe(g.innerWidth);
    expect(g.stripRight, 'the strip stays inside the panel, left of the shell').toBeLessThanOrEqual(g.shellLeft + 0.5);
  });

  // A real claude walk found
  // the focused composer running to innerWidth at 844x390 — the composer spans both columns, and the
  // RIGHT inset on the shell, which has given this last row up (`grid-row: 1 / -2`), so nothing spent
  // the inset there. Each side inset must be spent exactly ONCE: focused, the composer carries
  // it itself, so its border box — and Send — stops at innerWidth - 59, and the shell still ends above.
  test('the focused composer and Send stop at innerWidth - the right inset, at 844x390 and 844x294', async ({ page }) => {
    await routePhoneSession(page, SESSION_WRAP);
    await openTranscript(page, SESSION_WRAP);

    const cdp = await page.context().newCDPSession(page);
    const insets = { top: 0, right: 59, bottom: 21, left: 59 };
    for (const vp of [{ width: 844, height: 390 }, { width: 844, height: 294 }]) {
      await page.setViewportSize(vp);
      await cdp.send('Emulation.setSafeAreaInsetsOverride', { insets });
      await frame(page);

      // Prove the override really reached env() before trusting the geometry.
      const emulated = await page.evaluate(() => {
        const probe = document.createElement('div');
        probe.style.cssText = 'position:fixed;top:0;left:0;width:1px;height:1px;'
          + 'padding-left:env(safe-area-inset-left);padding-right:env(safe-area-inset-right)';
        document.body.appendChild(probe);
        const cs = getComputedStyle(probe);
        const out = { left: parseFloat(cs.paddingLeft) || 0, right: parseFloat(cs.paddingRight) || 0 };
        probe.remove();
        return out;
      });
      expect(emulated, 'the emulated safe-area insets reached env()').toEqual({ left: insets.left, right: insets.right });

      await page.locator('#detail-input').focus();
      await frame(page);

      const g = await page.evaluate(() => {
        const rect = (sel) => {
          const el = document.querySelector(sel);
          if (!el) return null;
          const r = el.getBoundingClientRect();
          return { top: r.top, bottom: r.bottom, left: r.left, right: r.right, width: r.width, height: r.height };
        };
        return {
          innerWidth: window.innerWidth,
          composer: rect('#detail-composer'),
          send: rect('#detail-send'),
          shell: rect('#detail-view > .detail-timeline-shell'),
        };
      });
      const label = `${vp.width}x${vp.height}`;
      const rightLimit = g.innerWidth - insets.right + 1;
      // The measured geometry, in the receipt: focused composer box + Send right edge, all in CSS px.
      // eslint-disable-next-line no-console
      console.log(`[focused composer] ${vp.width}x${vp.height}: innerWidth ${g.innerWidth}`
        + ` composer right ${g.composer.right} width ${g.composer.width}`
        + ` Send right ${g.send.right} | shell bottom ${g.shell.bottom} composer top ${g.composer.top}`);
      expect(
        g.composer.right,
        `${label}: focused composer right ${g.composer.right} <= innerWidth - ${insets.right}`,
      ).toBeLessThanOrEqual(rightLimit);
      expect(
        g.send.right,
        `${label}: Send right ${g.send.right} <= innerWidth - ${insets.right}`,
      ).toBeLessThanOrEqual(rightLimit);
      // The focused composer still spans both columns.
      expect(
        g.composer.width,
        `${label}: focused composer width ${g.composer.width} >= 0.9 x (${g.innerWidth} - 118)`,
      ).toBeGreaterThanOrEqual(0.9 * (g.innerWidth - 118));
      expect(
        g.shell.bottom,
        `${label}: shell bottom ${g.shell.bottom} <= composer top ${g.composer.top}`,
      ).toBeLessThanOrEqual(g.composer.top + 0.5);
    }
  });

  test('the Home and More topbar keeps a 16px side gutter at 844x390', async ({ page }) => {
    await bootHome(page);
    await page.setViewportSize(LANDSCAPE);
    await frame(page);

    for (const label of ['Home', 'More']) {
      if (label === 'More') {
        await page.locator('.nav-item[data-tab="more"]').click();
        await expect(page.locator('#view-more')).toHaveClass(/active/);
        await frame(page);
      }
      const m = await page.evaluate(() => {
        const bar = document.querySelector('.app-topbar');
        const cs = getComputedStyle(bar);
        const first = [...bar.children].find((el) => {
          const r = el.getBoundingClientRect();
          return r.width > 0 && r.height > 0 && getComputedStyle(el).display !== 'none';
        });
        return {
          paddingLeft: parseFloat(cs.paddingLeft) || 0,
          paddingRight: parseFloat(cs.paddingRight) || 0,
          firstLeft: first ? first.getBoundingClientRect().left : null,
        };
      });
      expect(m.paddingLeft, `${label}: topbar padding-left >= 16`).toBeGreaterThanOrEqual(16 - 0.5);
      expect(m.paddingRight, `${label}: topbar padding-right >= 16`).toBeGreaterThanOrEqual(16 - 0.5);
      expect(m.firstLeft, `${label}: first topbar child left edge >= 16`).toBeGreaterThanOrEqual(16 - 0.5);
    }
  });

  // The tall-alert fix, adapted to the side panel: the
  // tall alert is a panel-column item capped at 40 dvh, so it scrolls INSIDE the panel and the
  // transcript keeps its full height. (Previously the alert shared the single column with the scroller.)
  test('a 14-line alert at 844x390 scrolls inside the panel and the transcript keeps its height', async ({ page }) => {
    await routePhoneSession(page, SESSION_WRAP);
    await openTranscript(page, SESSION_WRAP);
    await page.setViewportSize(LANDSCAPE);
    await frame(page);

    const lines = Array.from({ length: 14 }, (_, i) => `<p class="detail-alert-body">Alert line ${i + 1} — the agent needs a decision before it can continue the run.</p>`).join('');
    const shown = await showBand(page, 'detail-alert', `<div class="detail-alert-head"><h3>Needs attention</h3></div>${lines}`);
    expect(shown, '#detail-alert present').toBe(true);
    await frame(page);

    const m = await page.evaluate(() => {
      const alert = document.getElementById('detail-alert');
      const messages = document.getElementById('detail-messages');
      const composer = document.getElementById('detail-composer');
      const shell = document.querySelector('#detail-view > .detail-timeline-shell');
      return {
        alertScrollHeight: alert.scrollHeight,
        alertClientHeight: alert.clientHeight,
        alertRight: alert.getBoundingClientRect().right,
        shellLeft: shell.getBoundingClientRect().left,
        messagesClientHeight: messages.clientHeight,
        composerBottom: composer.getBoundingClientRect().bottom,
        innerHeight: window.innerHeight,
      };
    });
    expect(m.composerBottom, 'composer bottom <= innerHeight').toBeLessThanOrEqual(m.innerHeight + 0.5);
    // the transcript owns column 2 at full height even with a tall panel band.
    expect(m.messagesClientHeight, 'scroller keeps >= 97% of the viewport').toBeGreaterThanOrEqual(0.97 * m.innerHeight);
    expect(m.alertScrollHeight, 'the alert scrolls internally').toBeGreaterThan(m.alertClientHeight);
    expect(m.alertRight, 'the alert stays inside the panel column').toBeLessThanOrEqual(m.shellLeft + 0.5);
  });
});

// ── The session-control band (`#detail-controls`) on a REAL session. A real-flow
//    walk at 844x390 found the band eating
//    95 px of the 290 px #app-main — the "Asleep on <machine>" card (bold title + three-line
//    explanation + hero "Activate on <machine>" button) — which left the transcript 182/390 = 0.4667,
//    below the 0.55 floor. The fixture walk never rendered it because its cards are live, so the
//    0.710 missed the state entirely. These cases render the card through the app's OWN path: a
//    `restoreDeferred` card (app.js:7953 isDeferredRestoreSession reads that flag, the app's own
//    deferred-restore truth) makes wake-status.js render the notice into #detail-controls — no injected
//    HTML, no state stubbed beyond the fixture card the app reads.

const ASLEEP_SESSION = 'asleep-844';

/** Boot /m/ with one deferred (asleep) session, whose transcript wraps (so By prompt and Full log both
 *  render rows and the strip's own row is real). */
async function routeAsleepSession(page) {
  await page.route('**/api/machines**', (route) => route.fulfill({
    status: 200, contentType: 'application/json', body: JSON.stringify({ machines: [] }),
  }));
  await routePhone(page, {
    sessions: [card(ASLEEP_SESSION, {
      restoreDeferred: true, machine: 'box_abc', cwd: '/Users/test/ws/project/scroll-nav',
    })],
    messages: [],
  });
  await page.route('**/api/session/messages**', (route) => route.fulfill({
    status: 200, contentType: 'application/json',
    body: JSON.stringify({
      messages: wrappingTranscript(ASLEEP_SESSION, { turns: 6 }),
      has_more: false, next_offset: 12, page_kind: 'turns',
    }),
  }));
}

/**
 * The band's geometry at the current viewport: `#detail-controls`'s box, its action button (with the
 * hit test at the button's own centre), the transcript's share, the composer/strip boxes, and `labels`
 * — every label the band paints, deduped, with its own horizontal overflow and whether its own rect
 * sits inside the nearest ancestor that clips.
 * The button is `#detail-controls button` — the notice's `.phone-notice-action` and the fallback's
 * `.control-btn` are both one `<button>`, and both carry `data-detail-activate`/`data-detail-resume`.
 *
 * The label read is the two-part one on purpose: `scrollWidth <= clientWidth` alone is a property of the
 * label's OWN box and stays true for a label that paints outside its parent (an earlier fix's one-row
 * nowrap measured exactly that — the title's 145.8 px box in a 140.1 px column), so the label's rect is
 * also compared against the box that actually clips it.
 */
function asleepBand(page) {
  return page.evaluate(() => {
    const band = document.getElementById('detail-controls');
    const btn = band.querySelector('button');
    const composer = document.getElementById('detail-composer');
    const strip = document.getElementById('phone-screen-banner');
    const msg = document.getElementById('detail-messages');
    const rect = (el) => {
      const r = el.getBoundingClientRect();
      return { top: r.top, bottom: r.bottom, left: r.left, right: r.right, width: r.width, height: r.height };
    };
    const br = btn.getBoundingClientRect();
    const hit = document.elementFromPoint(br.left + br.width / 2, br.top + br.height / 2);

    const LABEL_SELECTORS = [
      '.phone-notice-title', '.phone-notice-detail', '.phone-notice-status', '.phone-notice-note',
      'strong', 'span',
    ];
    const labels = [];
    const seen = new Set();
    for (const sel of LABEL_SELECTORS) {
      for (const el of band.querySelectorAll(`.phone-notice-copy ${sel}, .control-copy ${sel}`)) {
        if (seen.has(el)) continue;
        seen.add(el);
        const text = (el.textContent || '').trim();
        const r = el.getBoundingClientRect();
        if (!text || r.width <= 0 || r.height <= 0) continue; // nothing painted (e.g. a collapsed panel row)
        let clip = null;
        for (let n = el.parentElement; n && n !== document.body; n = n.parentElement) {
          if (getComputedStyle(n).overflowX !== 'visible') { clip = n; break; }
        }
        const cr = clip ? clip.getBoundingClientRect() : null;
        labels.push({
          sel, text: text.slice(0, 40),
          scrollWidth: el.scrollWidth, clientWidth: el.clientWidth,
          overflow: el.scrollWidth - el.clientWidth,
          clip: clip ? (clip.id || String(clip.className)) : null,
          inside: !cr || (r.left >= cr.left - 0.5 && r.right <= cr.right + 0.5),
        });
      }
    }

    return {
      viewport: { width: window.innerWidth, height: window.innerHeight },
      band: rect(band),
      bandClass: band.className,
      title: (band.querySelector('.phone-notice-title, .control-copy strong') || {}).textContent || '',
      detail: (band.querySelector('.phone-notice-detail, .control-copy span') || {}).textContent || '',
      button: { text: btn.textContent, ...rect(btn) },
      hits: !!hit && (hit === btn || btn.contains(hit)),
      share: msg.clientHeight / window.innerHeight,
      composer: rect(composer),
      strip: rect(strip),
      stripHidden: strip.hidden,
      labels,
    };
  });
}

/** Open the asleep session, show the screen strip, and switch to `mode` at 844x390. */
async function openAsleepLandscape(page, mode) {
  await routeAsleepSession(page);
  await openTranscript(page, ASLEEP_SESSION);
  await page.setViewportSize(LANDSCAPE);
  await frame(page);
  await showStrip(page);
  await setTimelineMode(page, mode);
  await frame(page);
}

/**
 * Every landscape assertion for this band, so the notice and fallback paths assert the same invariants.
 * `bandMaxPx` is the ceiling for the path that rendered: 92 px for the notice banner and 140 px for the
 * fallback card. An earlier iteration had
 * compacted the band to one nowrap row and pinned it at 52 px — that row is what cut the label, so the
 * band now wraps to its natural rows (copy over the 44 px action) and the ceiling is the measured height
 * plus slack: 86 <= 92 on the notice path, 131 <= 140 on the fallback path.
 */
function expectAsleepBand(geo, label, bandMaxPx = 92) {
  // The state really rendered, or the numbers prove nothing.
  expect(geo.bandClass, `${label}: the band is the asleep notice/card, not an empty band`).toMatch(/phone-notice--banner|detail-controls/);
  expect(geo.title.length, `${label}: the band carries the asleep title`).toBeGreaterThan(0);
  expect(geo.stripHidden, `${label}: the screen strip is shown`).toBe(false);

  // The floor the real-flow walk missed: 182/390 = 0.4667 on the pre-merge card. The
  // side panel now puts the band in the LEFT
  // panel column and lets the transcript own column 2 at full height, so this share is ~1.0 — the 0.55
  // floor is kept only as the historical regression guard.
  expect(geo.share, `${label}: transcript share ${geo.share.toFixed(4)} >= 0.55`).toBeGreaterThanOrEqual(0.55);

  // The band budget: the notice banner is 36 px copy + 6 px gap + 44 px action = 86 px, and the
  // fallback card (three copy lines over the hero button) 131 px — an earlier fix. The
  // 52 px one-line pin this replaces was the clipped state.
  expect(geo.band.height, `${label}: #detail-controls height ${geo.band.height} <= ${bandMaxPx}`)
    .toBeLessThanOrEqual(bandMaxPx);

  // No label is cut, in either of the two senses: its own box does not overflow, and its own rect sits
  // inside the ancestor that clips it (the
  // round-1 row painted the title 5.7 px outside its column and shrank the detail to clientWidth 0).
  expect(geo.labels.length, `${label}: the band shows at least one label to check`).toBeGreaterThan(0);
  for (const l of geo.labels) {
    expect(
      l.overflow,
      `${label}: ${l.sel} "${l.text}" scrollWidth ${l.scrollWidth} <= clientWidth ${l.clientWidth}`,
    ).toBeLessThanOrEqual(0.5);
    expect(
      l.inside,
      `${label}: ${l.sel} "${l.text}" is painted inside its clipping ancestor (${l.clip})`,
    ).toBe(true);
  }

  // The action stays a real 44 px target, on screen, and hit-testable at its centre.
  expect(geo.button.height, `${label}: the action is a 44 px target`).toBeGreaterThanOrEqual(44 - 0.5);
  expect(geo.button.top, `${label}: the action top is inside the viewport`).toBeGreaterThanOrEqual(-0.5);
  expect(geo.button.bottom, `${label}: the action bottom is inside the viewport`).toBeLessThanOrEqual(geo.viewport.height + 0.5);
  expect(geo.button.left, `${label}: the action left is inside the viewport`).toBeGreaterThanOrEqual(-0.5);
  expect(geo.button.right, `${label}: the action right is inside the viewport`).toBeLessThanOrEqual(geo.viewport.width + 0.5);
  expect(geo.hits, `${label}: elementFromPoint at the action's centre returns it`).toBe(true);

  // The composer (panel row -1) and the strip (panel row -2) are stacked rows of the LEFT column,
  // both on screen, and never overlap.
  for (const [name, box] of [['composer', geo.composer], ['strip', geo.strip]]) {
    expect(box.top, `${label}: ${name} top is inside the viewport`).toBeGreaterThanOrEqual(-0.5);
    expect(box.bottom, `${label}: ${name} bottom is inside the viewport`).toBeLessThanOrEqual(geo.viewport.height + 0.5);
    expect(box.left, `${label}: ${name} left is inside the viewport`).toBeGreaterThanOrEqual(-0.5);
    expect(box.right, `${label}: ${name} right is inside the viewport`).toBeLessThanOrEqual(geo.viewport.width + 0.5);
  }
  expect(intersects(geo.composer, geo.strip), `${label}: the composer and the strip must not overlap`).toBe(false);
}

test.describe('phone compact landscape — the session-control band', () => {
  for (const mode of ['conversation', 'normal']) {
    const label = mode === 'conversation' ? 'By prompt' : 'Full log';
    test(`the asleep band at 844x390 is <= 92px and the transcript keeps >= 55% (${label})`, async ({ page }) => {
      await openAsleepLandscape(page, mode);
      expectAsleepBand(await asleepBand(page), `asleep band ${label}`);
    });
  }

  test('the fallback path: the same band fits when public/m/session-chrome.js is absent', async ({ page }) => {
    // A tree whose wake-status.js has NO notice foundation renders the fallback markup — the
    // three-line explanation and the hero "Activate on <machine>" button — so `#detail-controls`
    // is taller and the transcript ends up below the 0.55 floor. wake-status.js keeps that markup for
    // a bare module sandbox, so the same regression is reachable again if session-chrome.js ever fails
    // to load. This case pins it: with the compact rules removed it fails on the SHARE, which the
    // notice path cannot show.
    await page.addInitScript(() => {
      Object.defineProperty(window, 'CTMSessionChrome', { configurable: true, get: () => undefined, set: () => {} });
    });
    await openAsleepLandscape(page, 'conversation');
    // The fallback card is three copy lines over the hero button, so this path carries the wider
    // ceiling — the notice path's smaller budget would be wrong for it.
    expectAsleepBand(await asleepBand(page), 'fallback', 140);
  });

  test('portrait: the asleep band at 390x844 is unchanged by the compact rules', async ({ page }) => {
    // The band 61..116 (55 px) is the notice banner's own frame: 5 + 44 + 5 + the 1 px border.
    // Every rule here lives inside `@media (orientation: landscape) and (max-height: 500px)`, so
    // this number is the same with the compact rules removed.
    const PORTRAIT_BAND = { top: 61, height: 55 };
    await routeAsleepSession(page);
    await openTranscript(page, ASLEEP_SESSION);
    await page.setViewportSize(PORTRAIT);
    await frame(page);
    await showStrip(page);
    await frame(page);
    const geo = await asleepBand(page);
    expect(Math.round(geo.band.top), 'portrait: band top').toBe(PORTRAIT_BAND.top);
    expect(Math.round(geo.band.height), 'portrait: band height').toBe(PORTRAIT_BAND.height);
    // The explanation is never removed — it stays in the DOM (and is whole in portrait).
    expect(geo.detail.length, 'portrait: the explanation is still in the DOM').toBeGreaterThan(0);
  });
});

