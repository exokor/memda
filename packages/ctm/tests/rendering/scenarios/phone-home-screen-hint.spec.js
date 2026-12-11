// @ts-check
'use strict';

// Browser proof for the phone "Add to Home Screen" hint.
//
// A page cannot hide Safari's own bars; the Home Screen web app is the one CTM-only way to
// read /m/ with no Safari UI. This spec drives the missing piece — the one-time, dismissible hint —
// against the real phone shell (the shared landscape fixture) with an iPhone Safari UA and CDP
// `Emulation.setSafeAreaInsetsOverride` 59/59/21, exactly as mobile-landscape-panel.spec.js does.
//
// Standalone is emulated with `page.addInitScript`: `navigator.standalone` is forced true AND
// `window.matchMedia('(display-mode: standalone)')` is made to match. The CDP `setEmulatedMedia`
// display-mode feature does NOT work on this Chromium (an earlier walk proved it), so this exercises the JS
// branch (public/m/home-screen-hint.js's `shouldShow`) only — it does not emulate WebKit's own layout.
//
// Chromium only: this box has no WebKit host libraries, so the config's `browserName: 'chromium'` is the
// only engine available here.
//
// The shot directory is `.lane/wp7/shots/` (gitignored, untracked), like phone-show-less-dock.spec.js's.

const { test, expect } = require('@playwright/test');
const fs = require('node:fs');
const path = require('node:path');
const { installRenderIsolation } = require('../helpers/terminal-helpers');
const {
  VIEWPORT, openTranscript, frame, rectOf, intersects,
} = require('../helpers/phone-scroll-nav-fixture');
const {
  PORTRAIT, LANDSCAPE, SESSION_WRAP, PORTRAIT_BANDS, routePhoneSession, contentShare, bandRects,
  hideStrip, clearStatusLine,
} = require('../helpers/phone-landscape-fixture');

installRenderIsolation(test);
test.use({ viewport: VIEWPORT, hasTouch: true, isMobile: true, deviceScaleFactor: 1 });

const HINT = '#phone-home-screen-hint';
const HINT_BUTTON = '#phone-home-screen-hint-dismiss';
const SHELL = '#detail-view > .detail-timeline-shell';

// The real iPhone Dynamic-Island-landscape safe-area insets.
const INSETS = { top: 0, right: 59, bottom: 21, left: 59 };

// The shots live outside the repo tree (`.lane/` is gitignored).
const SHOTS_DIR = path.resolve(__dirname, '..', '..', '..', '..', '.lane', 'wp7', 'shots');

const IOS_SAFARI_UA = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_5 like Mac OS X) AppleWebKit/605.1.15 '
  + '(KHTML, like Gecko) Version/18.5 Mobile/15E148 Safari/604.1';
const CRIOS_UA = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_5 like Mac OS X) AppleWebKit/605.1.15 '
  + '(KHTML, like Gecko) CriOS/136.0.7103.91 Mobile/15E148 Safari/604.1';
const DESKTOP_UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 '
  + '(KHTML, like Gecko) Version/18.5 Safari/605.1.15';

/** Install a UA before any page script runs (the shell itself does not branch on UA). */
async function useUserAgent(page, ua) {
  await page.addInitScript((value) => {
    Object.defineProperty(navigator, 'userAgent', { get: () => value, configurable: true });
  }, ua);
}

/**
 * Emulate the Home Screen (standalone) state the way an earlier walk did: `navigator.standalone` true AND
 * `matchMedia('(display-mode: standalone)')` matching. `addInitScript` runs on every navigation, so it
 * survives a reload. The stub keeps the real matchMedia for every other query.
 */
async function emulateStandalone(page) {
  await page.addInitScript(() => {
    Object.defineProperty(navigator, 'standalone', { get: () => true, configurable: true });
    const real = window.matchMedia.bind(window);
    window.matchMedia = (query) => (query === '(display-mode: standalone)'
      ? {
        matches: true, media: query, onchange: null,
        addListener() {}, removeListener() {}, addEventListener() {}, removeEventListener() {},
        dispatchEvent: () => false,
      }
      : real(query));
  });
}

/** Apply the safe-area insets through CDP and prove they reached env(). */
async function emulateInsets(page, insets = INSETS) {
  const cdp = await page.context().newCDPSession(page);
  await cdp.send('Emulation.setSafeAreaInsetsOverride', { insets });
  await frame(page);
  const got = await page.evaluate(() => {
    const probe = document.createElement('div');
    probe.style.cssText = 'position:fixed;top:0;left:0;width:1px;height:1px;'
      + 'padding:env(safe-area-inset-top) env(safe-area-inset-right)'
      + ' env(safe-area-inset-bottom) env(safe-area-inset-left)';
    document.body.appendChild(probe);
    const cs = getComputedStyle(probe);
    const out = {
      top: parseFloat(cs.paddingTop) || 0, right: parseFloat(cs.paddingRight) || 0,
      bottom: parseFloat(cs.paddingBottom) || 0, left: parseFloat(cs.paddingLeft) || 0,
    };
    probe.remove();
    return out;
  });
  expect(got, 'the emulated safe-area insets reached env()').toEqual(insets);
}

/** One element's box plus its rendered state. */
function boxOf(page, selector) {
  return page.evaluate((sel) => {
    const el = document.querySelector(sel);
    if (!el) return null;
    const r = el.getBoundingClientRect();
    const cs = getComputedStyle(el);
    return {
      top: r.top, bottom: r.bottom, left: r.left, right: r.right, width: r.width, height: r.height,
      display: cs.display, visibility: cs.visibility, hidden: el.hidden,
    };
  }, selector);
}

/** Is the hint's inner content hit-testable at its own centre? */
function hitsItself(page, selector) {
  return page.evaluate((sel) => {
    const el = document.querySelector(sel);
    if (!el) return null;
    const r = el.getBoundingClientRect();
    const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
    return !!hit && (hit === el || el.contains(hit));
  }, selector);
}

/** The stored dismissal flag, read straight from the page's localStorage. */
function dismissedFlag(page) {
  return page.evaluate(() => {
    try { return window.localStorage.getItem('ctm.m.homeScreenHint.dismissed'); }
    catch { /* expected: privacy mode may deny localStorage reads */ return null; }
  });
}

/** Boot the phone session with the hint harness and open the transcript. */
async function openHintSession(page, { ua = IOS_SAFARI_UA, standalone = false } = {}) {
  await useUserAgent(page, ua);
  if (standalone) await emulateStandalone(page);
  await routePhoneSession(page, SESSION_WRAP);
  await openTranscript(page, SESSION_WRAP);
}

test.describe('phone "Add to Home Screen" hint', () => {
  test('iOS Safari, not standalone, not dismissed — the hint shows in the panel at 844x390 and 844x294', async ({ page }) => {
    await openHintSession(page);

    for (const vp of [{ width: 844, height: 390 }, { width: 844, height: 294 }]) {
      const label = `${vp.width}x${vp.height}`;
      await page.setViewportSize(vp);
      await emulateInsets(page);
      await hideStrip(page);
      await clearStatusLine(page);
      await frame(page);

      const hint = await boxOf(page, HINT);
      expect(hint, `${label}: the hint element exists`).not.toBeNull();
      expect(hint.display, `${label}: the hint is rendered (display ${hint.display})`).not.toBe('none');
      expect(hint.hidden, `${label}: the JS gate cleared the hidden attribute`).toBe(false);
      expect(hint.width, `${label}: the hint has a real box`).toBeGreaterThan(0);
      expect(hint.height, `${label}: the hint has a real box`).toBeGreaterThan(0);

      const shell = await rectOf(page, SHELL);
      const composer = await rectOf(page, '#detail-composer');
      expect(hint.left, `${label}: hint.left ${hint.left} >= left inset ${INSETS.left}`).toBeGreaterThanOrEqual(INSETS.left - 0.5);
      expect(hint.right, `${label}: hint.right ${hint.right} <= shell.left ${shell.left} (column 1 only)`).toBeLessThanOrEqual(shell.left + 0.5);
      expect(hint.right, `${label}: hint.right ${hint.right} <= innerWidth - right inset ${vp.width - INSETS.right}`).toBeLessThanOrEqual(vp.width - INSETS.right + 0.5);
      expect(intersects(hint, shell), `${label}: the hint must not intersect the transcript shell`).toBe(false);
      expect(intersects(hint, composer), `${label}: the hint must not intersect the composer`).toBe(false);

      // Still holds: the transcript keeps >= 97% of the viewport height.
      const share = await contentShare(page);
      expect(share, `${label}: scroller share ${share} >= 0.97`).toBeGreaterThanOrEqual(0.97);

      // "Got it" is a real >= 44x44 target, hit-testable at its centre.
      const button = await boxOf(page, HINT_BUTTON);
      expect(button, `${label}: the "Got it" button exists`).not.toBeNull();
      expect(button.display, `${label}: the button is rendered`).not.toBe('none');
      expect(button.width, `${label}: button width ${button.width} >= 44`).toBeGreaterThanOrEqual(44 - 0.5);
      expect(button.height, `${label}: button height ${button.height} >= 44`).toBeGreaterThanOrEqual(44 - 0.5);
      expect(
        button.top, `${label}: the button is inside the hint box (top ${button.top} >= ${hint.top})`,
      ).toBeGreaterThanOrEqual(hint.top - 0.5);
      expect(
        button.bottom, `${label}: the button is inside the hint box (bottom ${button.bottom} <= ${hint.bottom})`,
      ).toBeLessThanOrEqual(hint.bottom + 0.5);
      expect(await hitsItself(page, HINT_BUTTON), `${label}: elementFromPoint at the button centre hits it`).toBe(true);

      // The receipt for the report: the resolved panel grid rows (row 9 is the 1fr spacer the hint
      // lives in), the hint and button boxes, and the transcript share — printed so the numbers are
      // auditable beside the run (the same "receipt" idiom phone-show-less-dock.spec.js uses).
      const rows = await page.evaluate(() => getComputedStyle(document.getElementById('detail-view')).gridTemplateRows);
      console.log(`[home-hint] ${vp.width}x${vp.height} gridRows=${rows} hint=${hint.left.toFixed(1)},${hint.top.toFixed(1)} `
        + `${hint.width.toFixed(1)}x${hint.height.toFixed(1)} button=${button.width.toFixed(1)}x${button.height.toFixed(1)} `
        + `shellLeft=${shell.left.toFixed(1)} share=${share.toFixed(4)}`);
    }
  });

  test('"Got it" hides the hint, sets the localStorage flag, and it stays hidden after a reload', async ({ page }) => {
    await openHintSession(page);
    await page.setViewportSize(LANDSCAPE);
    await emulateInsets(page);
    await frame(page);

    expect((await boxOf(page, HINT)).display, 'visible before the tap').not.toBe('none');
    expect(await dismissedFlag(page), 'nothing stored before the tap').toBeNull();

    // A real tap, not element.click() — the button must be a genuine target.
    const button = await boxOf(page, HINT_BUTTON);
    await page.touchscreen.tap(button.left + button.width / 2, button.top + button.height / 2);
    await frame(page);

    expect((await boxOf(page, HINT)).display, 'hidden after the tap').toBe('none');
    expect(await dismissedFlag(page), 'the localStorage flag is set').toBe('1');

    // Reload and re-open the session so #detail-view is `.active` again — the ONLY reason the hint can
    // then be hidden is the stored flag (the UA and the media query are still iOS-browser).
    await page.reload();
    await openTranscript(page, SESSION_WRAP);
    await emulateInsets(page);
    await frame(page);
    const after = await boxOf(page, HINT);
    expect(after.display, 'still hidden after the reload').toBe('none');
    expect(await dismissedFlag(page), 'the flag survives the reload').toBe('1');
  });

  test('the pure gate — only iOS Safari, not standalone, not dismissed', async ({ page }) => {
    await openHintSession(page);
    await page.setViewportSize(LANDSCAPE);
    await frame(page);

    const verdicts = await page.evaluate(() => {
      const api = window.PhoneHomeScreenHint;
      if (!api || typeof api.shouldShow !== 'function') throw new Error('PhoneHomeScreenHint.shouldShow is missing');
      const IOS = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.5 Mobile/15E148 Safari/604.1';
      const CRIOS = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) CriOS/136.0.7103.91 Mobile/15E148 Safari/604.1';
      const FXIOS = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) FxiOS/136.0 Mobile/15E148 Safari/605.1.15';
      const DESKTOP = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.5 Safari/605.1.15';
      const ANDROID = 'Mozilla/5.0 (Linux; Android 15; Pixel 9) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/136.0 Mobile Safari/537.36';
      return {
        iosBrowser: api.shouldShow({ userAgent: IOS }),
        iosStandalone: api.shouldShow({ userAgent: IOS, standalone: true }),
        iosDisplayMode: api.shouldShow({ userAgent: IOS, displayModeStandalone: true }),
        iosDismissed: api.shouldShow({ userAgent: IOS, dismissed: true }),
        crios: api.shouldShow({ userAgent: CRIOS }),
        fxios: api.shouldShow({ userAgent: FXIOS }),
        desktop: api.shouldShow({ userAgent: DESKTOP }),
        android: api.shouldShow({ userAgent: ANDROID }),
        ipadSafari: api.shouldShow({ userAgent: 'Mozilla/5.0 (iPad; CPU OS 18_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.5 Mobile/15E148 Safari/604.1' }),
        ipodSafari: api.shouldShow({ userAgent: 'Mozilla/5.0 (iPod touch; CPU iPhone OS 18_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.5 Mobile/15E148 Safari/604.1' }),
      };
    });

    expect(verdicts.iosBrowser, 'iOS Safari, not standalone, not dismissed -> true').toBe(true);
    expect(verdicts.iosStandalone, 'navigator.standalone true -> false').toBe(false);
    expect(verdicts.iosDisplayMode, 'display-mode standalone -> false').toBe(false);
    expect(verdicts.iosDismissed, 'dismissed -> false').toBe(false);
    expect(verdicts.crios, 'CriOS -> false').toBe(false);
    expect(verdicts.fxios, 'FxiOS -> false').toBe(false);
    expect(verdicts.desktop, 'desktop Safari -> false').toBe(false);
    expect(verdicts.android, 'Android Chrome -> false').toBe(false);
    expect(verdicts.ipadSafari, 'iPad Safari -> true').toBe(true);
    expect(verdicts.ipodSafari, 'iPod touch Safari -> true').toBe(true);
  });

  test('the standalone (Home Screen) state keeps the hint hidden', async ({ page }) => {
    await openHintSession(page, { standalone: true });
    await page.setViewportSize(LANDSCAPE);
    await emulateInsets(page);
    await frame(page);

    const env = await page.evaluate(() => ({
      userAgentIsSafari: /iP(hone|ad|od)/.test(navigator.userAgent)
        && /Safari\//.test(navigator.userAgent) && !/CriOS|FxiOS|EdgiOS|OPiOS/.test(navigator.userAgent),
      standalone: navigator.standalone === true,
      displayModeStandalone: window.matchMedia('(display-mode: standalone)').matches,
    }));
    expect(env.userAgentIsSafari, 'standalone: the UA is still iOS Safari (the gate here is standalone, not the UA)').toBe(true);
    expect(env.standalone && env.displayModeStandalone, 'standalone: both standalone signals are on').toBe(true);

    const hint = await boxOf(page, HINT);
    expect(hint.display, 'standalone: the hint is display:none').toBe('none');
    expect(hint.hidden, 'standalone: the JS gate kept the hidden attribute').toBe(true);
  });

  test('a Chrome iOS UA (CriOS) keeps the hint hidden', async ({ page }) => {
    await openHintSession(page, { ua: CRIOS_UA });
    await page.setViewportSize(LANDSCAPE);
    await emulateInsets(page);
    await frame(page);
    const hint = await boxOf(page, HINT);
    expect(hint.display, 'CriOS: the hint is display:none').toBe('none');
    expect(hint.hidden, 'CriOS: the JS gate kept the hidden attribute').toBe(true);
  });

  test('a desktop UA keeps the hint hidden', async ({ page }) => {
    await openHintSession(page, { ua: DESKTOP_UA });
    await page.setViewportSize(LANDSCAPE);
    await emulateInsets(page);
    await frame(page);
    const hint = await boxOf(page, HINT);
    expect(hint.display, 'desktop: the hint is display:none').toBe('none');
    expect(hint.hidden, 'desktop: the JS gate kept the hidden attribute').toBe(true);
  });

  test('in portrait the hint is display:none and the band rects are unchanged', async ({ page }) => {
    await openHintSession(page);
    await hideStrip(page);
    await clearStatusLine(page);

    // The band model (the fixture's HEAD capture at 390x844: topbar 61, toggle 45, transcript between,
    // composer 73 pinned to the bottom). The same documented model gives 375x667 — the two fixed rows
    // and the composer height do not depend on width, so only the transcript's share moves. No CDP
    // insets here: the model is measured on the plain portrait (an emulated 21 px bottom inset would grow
    // the composer and shrink the transcript by 21 px, which is not what PORTRAIT_BANDS was captured
    // with).
    const portraitBandsFor = (height) => ({
      '#detail-view .detail-topbar': { top: 0, height: 61 },
      '#detail-timeline-toggle': { top: 61, height: 45 },
      '#detail-messages': { top: 106, height: height - 106 - 73 },
      '#detail-composer': { top: height - 73, height: 73 },
    });
    // The derivation must reproduce the HEAD capture exactly, or the 375x667 numbers prove nothing.
    expect(portraitBandsFor(PORTRAIT.height), 'the model reproduces the fixture HEAD capture').toEqual(PORTRAIT_BANDS);

    for (const vp of [PORTRAIT, { width: 375, height: 667 }]) {
      const label = `${vp.width}x${vp.height}`;
      await page.setViewportSize(vp);
      await frame(page);

      const hint = await boxOf(page, HINT);
      expect(hint.display, `${label}: the hint is display:none in portrait`).toBe('none');

      const bands = await bandRects(page);
      for (const [sel, expected] of Object.entries(portraitBandsFor(vp.height))) {
        expect(bands[sel], `${label}: ${sel} present`).not.toBeNull();
        expect(bands[sel], `${label}: ${sel} (portrait geometry must not move)`).toEqual(expected);
      }
      console.log(`[home-hint] ${label} bands=${JSON.stringify(bands)} hintDisplay=${hint.display}`);
    }
  });

  test('the copy is not clipped at 844x390; the card scrolls within its cell instead of growing a row at 844x294', async ({ page }) => {
    await openHintSession(page);
    await hideStrip(page);
    await clearStatusLine(page);

    const metrics = (selector) => page.evaluate((sel) => {
      const el = document.querySelector(sel);
      if (!el) return null;
      const cs = getComputedStyle(el);
      return {
        scrollHeight: el.scrollHeight, clientHeight: el.clientHeight,
        scrollWidth: el.scrollWidth, clientWidth: el.clientWidth, overflowY: cs.overflowY,
      };
    }, selector);

    // 844x390: the full copy — including the pairing sentence the EM requires — fits, so neither the
    // copy element nor the card is clipped.
    await page.setViewportSize({ width: 844, height: 390 });
    await emulateInsets(page);
    await frame(page);
    const copy390 = await metrics(`${HINT} .phone-home-screen-hint-copy`);
    const card390 = await metrics(HINT);
    console.log(`[home-hint] 844x390 copy scrollH=${copy390.scrollHeight} clientH=${copy390.clientHeight} `
      + `card scrollH=${card390.scrollHeight} clientH=${card390.clientHeight} overflowY=${card390.overflowY}`);
    expect(copy390.scrollHeight, 'the copy is not clipped at 844x390').toBeLessThanOrEqual(copy390.clientHeight + 1);
    expect(card390.scrollHeight, 'the card is not clipped at 844x390').toBeLessThanOrEqual(card390.clientHeight + 1);

    // 844x294: report whether the copy fits; if it does not, prove the card scrolls WITHIN its cell and
    // that nothing moved (the row, and therefore the composer, is unchanged by the hint).
    await page.setViewportSize({ width: 844, height: 294 });
    await emulateInsets(page);
    await frame(page);
    const copy294 = await metrics(`${HINT} .phone-home-screen-hint-copy`);
    const card294 = await metrics(HINT);
    const fits = card294.scrollHeight <= card294.clientHeight + 1;
    const shell = await rectOf(page, SHELL);
    const hint = await boxOf(page, HINT);
    const composer = await rectOf(page, '#detail-composer');
    console.log(`[home-hint] 844x294 copy scrollH=${copy294.scrollHeight} clientH=${copy294.clientHeight} `
      + `card scrollH=${card294.scrollHeight} clientH=${card294.clientHeight} overflowY=${card294.overflowY} fits=${fits}`);
    expect(intersects(hint, shell), 'the hint never intersects the transcript shell').toBe(false);
    expect(intersects(hint, composer), 'the hint never intersects the composer').toBe(false);

    if (fits) {
      expect(copy294.scrollHeight, 'the copy fits at 844x294').toBeLessThanOrEqual(copy294.clientHeight + 1);
    } else {
      // Taller than its cell: it must SCROLL inside the row, and neither the row nor the composer moves.
      expect(card294.overflowY, 'an overflowing card scrolls within its cell').toMatch(/auto|scroll/);
      const shownRows = await page.evaluate(() => getComputedStyle(document.getElementById('detail-view')).gridTemplateRows);
      await page.evaluate(() => { document.getElementById('phone-home-screen-hint').hidden = true; });
      await frame(page);
      const hiddenRows = await page.evaluate(() => getComputedStyle(document.getElementById('detail-view')).gridTemplateRows);
      const hiddenComposer = await rectOf(page, '#detail-composer');
      expect(hiddenRows, 'the hint grows no grid row').toBe(shownRows);
      expect(hiddenComposer, 'the composer rect is unchanged by the hint').toEqual(composer);
    }
  });

  test('the Home Screen hint shots (visible, dismissed, standalone)', async ({ page }) => {
    fs.mkdirSync(SHOTS_DIR, { recursive: true });
    await openHintSession(page);
    await hideStrip(page);
    await clearStatusLine(page);

    for (const vp of [{ width: 844, height: 390 }, { width: 844, height: 294 }]) {
      await page.setViewportSize(vp);
      await emulateInsets(page);
      await frame(page);
      expect((await boxOf(page, HINT)).display, `${vp.width}x${vp.height}: the hint is visible`).not.toBe('none');
      await page.screenshot({ path: path.join(SHOTS_DIR, `hint-${vp.width}x${vp.height}.png`) });
    }

    // Dismissed at 844x390.
    await page.setViewportSize(LANDSCAPE);
    await emulateInsets(page);
    await frame(page);
    const button = await boxOf(page, HINT_BUTTON);
    await page.touchscreen.tap(button.left + button.width / 2, button.top + button.height / 2);
    await frame(page);
    expect((await boxOf(page, HINT)).display, 'dismissed -> hidden').toBe('none');
    await page.screenshot({ path: path.join(SHOTS_DIR, 'hint-dismissed-844x390.png') });
  });

  test('the standalone shots (hint hidden by the JS gate)', async ({ page }) => {
    fs.mkdirSync(SHOTS_DIR, { recursive: true });
    await openHintSession(page, { standalone: true });
    await page.setViewportSize(LANDSCAPE);
    await emulateInsets(page);
    await frame(page);
    expect((await boxOf(page, HINT)).display, 'standalone 844x390: hidden').toBe('none');
    await page.screenshot({ path: path.join(SHOTS_DIR, 'standalone-844x390.png') });

    await page.setViewportSize(PORTRAIT);
    await emulateInsets(page);
    await frame(page);
    expect((await boxOf(page, HINT)).display, 'standalone 390x844: hidden').toBe('none');
    await page.screenshot({ path: path.join(SHOTS_DIR, 'standalone-390x844.png') });
  });
});
