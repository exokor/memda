// @ts-check
'use strict';

// Browser proof for the phone composer row — the editor, the dictation mic and the send button
// share one height and one centre line, and the status line takes its own grid row that costs 0 px
// while it is empty.
//
// The harness (routePhone / openTranscript / frame) is shared and lives in
// ../helpers/phone-scroll-nav-fixture.js — this spec does not edit it. Safe-area insets are emulated
// through CDP `Emulation.setSafeAreaInsetsOverride` (the same probe mobile-landscape.spec.js:1223
// uses): env(safe-area-inset-*) can only be reached by the real thing, and a stylesheet stand-in could
// not reach env() at all. Every geometry read is asserted against the fixture's own arithmetic, never
// against a value this spec captured earlier.
//
// Chromium only: the config's `browserName: 'chromium'` is the only engine exercised here.

const { test, expect } = require('@playwright/test');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { installRenderIsolation } = require('../helpers/terminal-helpers');
const {
  SESSION_CARD, T0, card, routePhone, openTranscript, frame,
} = require('../helpers/phone-scroll-nav-fixture');

installRenderIsolation(test);
test.use({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true, deviceScaleFactor: 1 });

// Screenshots for the main composer-row cases, written outside the repo tree under the system temp dir.
const SHOTS_DIR = path.join(os.tmpdir(), 'phone-composer-row-shots', 'composer');

// Screenshots for the later status-row cases, same place, a different folder.
const COMPOSER_SHOTS_DIR = path.join(os.tmpdir(), 'phone-composer-row-shots', 'status');

// The fixture's insets: the notched phone's 59 px side gutters and 21 px bottom bar,
// the same numbers at every viewport so one probe proves the emulation reached env() for all of them.
const INSETS = { top: 0, right: 59, bottom: 21, left: 59 };

// The tested viewports: the two portrait phones and the same phone turned. `control` is the height the
// editor, the mic and the send button must each report — 52 px portrait, 44 px in compact landscape.
const VIEWPORTS = [
  { name: '390x844', width: 390, height: 844, control: 52 },
  { name: '375x667', width: 375, height: 667, control: 52 },
  { name: '844x390', width: 844, height: 390, control: 44 },
];

// The status copy: long enough to wrap at 390 px, which is the
// honest worst case for "the status row must not push the controls off their centre line".
const STATUS_TEXT = 'The agent transcript now contains this phone reply.';

/**
 * Route the phone shell, open one session's detail view, turn the emulated insets on and park the
 * shell at `viewport`. Leaves an empty single-line editor and an empty status line behind.
 */
async function openComposer(page, viewport) {
  await page.route('**/api/machines**', (route) => route.fulfill({
    status: 200, contentType: 'application/json', body: JSON.stringify({ machines: [] }),
  }));
  await routePhone(page, {
    sessions: [card(SESSION_CARD)],
    messages: [
      { role: 'user', text: 'Composer row fixture: please lay out the controls.', timestamp: new Date(T0).toISOString(), uuid: 'composer-p' },
      { role: 'assistant', text: 'Reply so the transcript renders.', timestamp: new Date(T0 + 1000).toISOString(), uuid: 'composer-a' },
    ],
  });
  await openTranscript(page, SESSION_CARD);

  const cdp = await page.context().newCDPSession(page);
  await page.setViewportSize({ width: viewport.width, height: viewport.height });
  await cdp.send('Emulation.setSafeAreaInsetsOverride', { insets: INSETS });
  await frame(page);
  await settle(page);

  // The empty, single-line editor — cleared through the app's own status path
  // (`__CTM_MOBILE_TEST__.setComposerStatus`) and with any autosize inline height dropped.
  await page.evaluate(() => {
    window.__CTM_MOBILE_TEST__.setComposerStatus('');
    const input = document.getElementById('detail-input');
    input.textContent = '';
    input.style.height = '';
  });
  await frame(page);
  await settle(page);

  // Prove the override really reached env() before trusting the arithmetic below (the guard,
  // mobile-landscape.spec.js:1226).
  const emulated = await page.evaluate(() => {
    const probe = document.createElement('div');
    probe.style.cssText = 'position:fixed;top:0;left:0;width:1px;height:1px;'
      + 'padding-bottom:env(safe-area-inset-bottom);padding-left:env(safe-area-inset-left)';
    document.body.appendChild(probe);
    const cs = getComputedStyle(probe);
    const out = { bottom: parseFloat(cs.paddingBottom) || 0, left: parseFloat(cs.paddingLeft) || 0 };
    probe.remove();
    return out;
  });
  expect(emulated, `${viewport.name}: the emulated safe-area insets reached env()`)
    .toEqual({ bottom: INSETS.bottom, left: INSETS.left });

  return cdp;
}

/**
 * Wait for the transitions a layout or state change started. The shared sheet animates the mic
 * (`.memda-dictation-mic { transition: all 0.15s }`, public/css/memda.css) and the send button its
 * transform/shadow/opacity, so a metric read taken mid-flight is a stale number, never a layout
 * verdict: this spec measures the settled row, and every read below waits the animations out first.
 * The mic's recording pulse is `infinite` by design and never finishes, so it is skipped — it is an
 * animation, not a transition.
 */
async function settle(page) {
  await page.evaluate(async () => {
    const selectors = ['#detail-composer', '.composer-editor', '.memda-dictation-mic', '.send-btn'];
    const finite = (el) => el.getAnimations().filter((animation) => {
      const timing = animation.effect && animation.effect.getTiming();
      return !timing || timing.iterations !== Infinity;
    });
    for (let pass = 0; pass < 8; pass += 1) {
      const running = selectors.flatMap((selector) => {
        const el = document.querySelector(selector);
        return el ? finite(el) : [];
      });
      if (!running.length) return;
      // A transition replaced by another change is cancelled and rejects; the next pass picks the
      // replacement up.
      await Promise.all(running.map((animation) => animation.finished.catch(() => {})));
    }
  });
}

/** Rects + the computed style values compared, read in one round trip. */
function rowMetrics(page) {
  return page.evaluate(() => {
    const read = (selector) => {
      const el = document.querySelector(selector);
      if (!el) return null;
      const rect = el.getBoundingClientRect();
      const cs = getComputedStyle(el);
      return {
        top: rect.top,
        bottom: rect.bottom,
        height: rect.height,
        left: rect.left,
        right: rect.right,
        center: rect.top + rect.height / 2,
        borderRadius: cs.borderTopLeftRadius,
        borderColor: cs.borderTopColor,
        boxShadow: cs.boxShadow,
        opacity: cs.opacity,
        color: cs.color,
        background: cs.backgroundColor,
        disabled: el.disabled === true,
        classes: el.className,
      };
    };
    return {
      composer: read('#detail-composer'),
      editor: read('.composer-editor'),
      mic: read('.memda-dictation-mic'),
      send: read('.send-btn'),
      status: read('#composer-status'),
      statusText: document.getElementById('composer-status')?.textContent || '',
    };
  });
}

/**
 * The focused editor's ring, read from getComputedStyle — the outline (width + offset) and the
 * box-shadow's spread, whichever the element actually draws. Chromium serialises a shadow layer as
 * `<color> <x> <y> <blur> <spread>`; the colour's own numbers (`rgba(…)`) are unitless, so only a
 * trailing `px` length is geometry. The ring's extent past the border box is the larger of the two.
 */
function ringExtent(page, selector) {
  return page.evaluate((sel) => {
    const el = document.querySelector(sel);
    if (!el) return null;
    const cs = getComputedStyle(el);
    const outline = cs.outlineStyle !== 'none'
      ? (parseFloat(cs.outlineWidth) || 0) + (parseFloat(cs.outlineOffset) || 0)
      : 0;
    const shadow = cs.boxShadow && cs.boxShadow !== 'none' ? cs.boxShadow : '';
    // Split the shadow list on top-level commas only (a colour's own commas are inside parens).
    const layers = [];
    let depth = 0;
    let cur = '';
    for (const ch of shadow) {
      if (ch === '(') depth += 1;
      else if (ch === ')') depth -= 1;
      if (ch === ',' && depth === 0) { layers.push(cur); cur = ''; } else { cur += ch; }
    }
    if (cur.trim()) layers.push(cur);
    let spread = 0;
    for (const layer of layers) {
      const px = [...layer.matchAll(/-?[\d.]+px/g)].map((m) => parseFloat(m[0]));
      if (px.length >= 4) spread = Math.max(spread, px[3]);
    }
    return { outline, spread, extent: Math.max(outline, spread) };
  }, selector);
}

/** The same one-height/one-centre-line assertion set, so one case re-runs the other verbatim. */
function expectOneRow(m, viewport, label) {
  for (const [name, el] of [['editor', m.editor], ['mic', m.mic], ['send', m.send]]) {
    expect(el, `${label}: ${name} is in the DOM`).not.toBeNull();
  }
  for (const name of ['editor', 'mic', 'send']) {
    expect(
      Math.abs(m[name].height - viewport.control),
      `${label}: ${name} height ${m[name].height} is ${viewport.control} ± 1`,
    ).toBeLessThanOrEqual(1);
  }
  for (const name of ['mic', 'send']) {
    expect(
      Math.abs(m[name].center - m.editor.center),
      `${label}: ${name} centre ${m[name].center} is on the editor centre ${m.editor.center} ± 1`,
    ).toBeLessThanOrEqual(1);
  }
}

test.describe('phone composer row', () => {
  test('the editor, the dictation mic and the send button share one height and one centre line at 390x844, 375x667 and 844x390', async ({ page }) => {
    await openComposer(page, VIEWPORTS[0]);
    for (const viewport of VIEWPORTS) {
      await page.setViewportSize({ width: viewport.width, height: viewport.height });
      await frame(page);
      await settle(page);
      const m = await rowMetrics(page);
      // The measured row, in the receipt: heights and centre lines, all in CSS px.
      // eslint-disable-next-line no-console
      console.log(`[composer-row] ${viewport.name}: editor ${m.editor.height}@${m.editor.center.toFixed(2)}`
        + ` mic ${m.mic.height}@${m.mic.center.toFixed(2)} send ${m.send.height}@${m.send.center.toFixed(2)}`
        + ` composer ${m.composer.height} top ${m.composer.top}`);
      expectOneRow(m, viewport, viewport.name);
    }
  });

  test('with the status line showing, the row still holds and the status starts at or below the editor bottom', async ({ page }) => {
    await openComposer(page, VIEWPORTS[0]);
    for (const viewport of VIEWPORTS) {
      await page.setViewportSize({ width: viewport.width, height: viewport.height });
      // Re-set for every rotation: a re-render is free to clear the line, and the case is about the
      // laid-out row with the line present.
      await page.evaluate((text) => { window.__CTM_MOBILE_TEST__.setComposerStatus(text); }, STATUS_TEXT);
      await frame(page);
      await settle(page);
      const m = await rowMetrics(page);
      expect(m.statusText, `${viewport.name}: the status line carries the copy`).toBe(STATUS_TEXT);
      expect(
        m.status.top,
        `${viewport.name}: status top ${m.status.top} is at or below the editor bottom ${m.editor.bottom}`,
      ).toBeGreaterThanOrEqual(m.editor.bottom - 1);
      expectOneRow(m, viewport, `${viewport.name} (status shown)`);
    }
  });

  test('the mic wears the send button style, and the recording and disabled states render at 390x844 and 844x390', async ({ page }) => {
    fs.mkdirSync(SHOTS_DIR, { recursive: true });
    await openComposer(page, VIEWPORTS[0]);
    for (const viewport of [VIEWPORTS[0], VIEWPORTS[2]]) {
      await page.setViewportSize({ width: viewport.width, height: viewport.height });
      // A non-empty composer: the phone's send button drops its `hold-only` (secondary) class the
      // moment the composer has text (app.js updateComposerState), so the normal send style — the one
      // is what the mic must equal.
      const input = page.locator('.composer-editor');
      await input.fill('ready to send');
      await frame(page);
      await settle(page);

      const idle = await rowMetrics(page);
      expect(idle.send.classes, `${viewport.name}: the send button is in its normal style`).not.toContain('hold-only');
      expect(idle.mic.borderRadius, `${viewport.name}: mic border-radius equals send`).toBe(idle.send.borderRadius);
      expect(idle.mic.borderColor, `${viewport.name}: mic border-color equals send`).toBe(idle.send.borderColor);
      expect(idle.mic.boxShadow, `${viewport.name}: mic box-shadow equals send`).toBe(idle.send.boxShadow);
      await page.screenshot({ path: path.join(SHOTS_DIR, `composer-mic-idle-${viewport.name}.png`) });

      // Recording: the module's own state class, which keeps the accent colour.
      await page.evaluate(() => {
        document.querySelector('.memda-dictation-mic').classList.add('memda-dictation-mic-active');
      });
      await frame(page);
      await settle(page);
      const recording = await rowMetrics(page);
      expect(recording.mic.classes, `${viewport.name}: the recording class is on the mic`).toContain('memda-dictation-mic-active');
      expect(recording.mic.borderColor, `${viewport.name}: recording keeps its own accent colour`).not.toBe(idle.mic.borderColor);
      await page.screenshot({ path: path.join(SHOTS_DIR, `composer-mic-recording-${viewport.name}.png`) });

      // Disabled: the mic takes the send button's disabled look. Both controls FADE their opacity
      // (the mic's `transition: all 0.15s`, Send's `transition: opacity 120ms`), so sampling the first
      // frame reads 1 on both; `expect.poll` retries the pair until the fade has landed (and `settle`
      // keeps the screenshot honest).
      await page.evaluate(() => {
        const mic = document.querySelector('.memda-dictation-mic');
        const send = document.querySelector('.send-btn');
        mic.classList.remove('memda-dictation-mic-active');
        mic.disabled = true;
        send.disabled = true;
      });
      await settle(page);
      const disabledOpacity = () => page.evaluate(() => ({
        mic: getComputedStyle(document.querySelector('.memda-dictation-mic')).opacity,
        send: getComputedStyle(document.querySelector('.send-btn')).opacity,
      }));
      await expect.poll(async () => {
        const { mic, send } = await disabledOpacity();
        return mic === send && parseFloat(mic) < 1 ? 'settled' : `mic ${mic}, send ${send}`;
      }, { message: `${viewport.name}: the disabled mic settles on the send button's reduced opacity` }).toBe('settled');
      const disabled = await disabledOpacity();
      expect(disabled.mic, `${viewport.name}: disabled mic opacity equals the send button's`).toBe(disabled.send);
      expect(parseFloat(disabled.mic), `${viewport.name}: disabled opacity is a real reduction`).toBeLessThan(1);
      await page.screenshot({ path: path.join(SHOTS_DIR, `composer-mic-disabled-${viewport.name}.png`) });
      await page.evaluate(() => { document.querySelector('.memda-dictation-mic').disabled = false; });
    }
  });

  test('the empty status row adds 0 px — the portrait composer is 1 (border) + 10 + 52 + 10 + bottom inset', async ({ page }) => {
    await openComposer(page, VIEWPORTS[0]);
    const m = await rowMetrics(page);
    expect(m.statusText, 'the status line is empty').toBe('');
    expect(m.status.height, 'an empty status line is 0 px tall').toBeLessThanOrEqual(0.5);
    expect(
      m.composer.height,
      `the 390x844 composer is 1 + 10 + 52 + 10 + ${INSETS.bottom}`,
    ).toBe(1 + 10 + 52 + 10 + INSETS.bottom);
  });

  // With the status row on its own track at row-gap 0, a non-empty line started at the editor's
  // border-box bottom — inside the ring the focused editor paints OUTSIDE that box. The line must clear
  // the larger ring, in landscape and (as the walk suspected) in portrait too. An EMPTY status still
  // costs 0px and the editor/mic/Send still share one centre line.
  test('a non-empty status line clears the focused editor ring at 390x844 and 844x390', async ({ page }) => {
    fs.mkdirSync(COMPOSER_SHOTS_DIR, { recursive: true });
    await openComposer(page, VIEWPORTS[0]);
    for (const viewport of [VIEWPORTS[0], VIEWPORTS[2]]) {
      await page.setViewportSize({ width: viewport.width, height: viewport.height });
      await page.evaluate((text) => { window.__CTM_MOBILE_TEST__.setComposerStatus(text); }, STATUS_TEXT);
      await page.locator('#detail-input').focus();
      await frame(page);
      await settle(page);

      const m = await rowMetrics(page);
      expect(m.statusText, `${viewport.name}: the status line carries the copy`).toBe(STATUS_TEXT);
      const ring = await ringExtent(page, '.composer-editor');
      // The ring is real: if neither the outline nor the shadow applied, this case would be vacuous.
      expect(ring.extent, `${viewport.name}: the focused editor draws a ring (outline ${ring.outline}, shadow spread ${ring.spread})`).toBeGreaterThan(0);
      // eslint-disable-next-line no-console
      console.log(`[composer-row] ${viewport.name}: focused, status top ${m.status.top} editor bottom ${m.editor.bottom}`
        + ` ring ${ring.extent} (outline ${ring.outline}, shadow spread ${ring.spread})`);
      expect(
        m.status.top,
        `${viewport.name}: status top ${m.status.top} >= editor bottom ${m.editor.bottom} + ring ${ring.extent} - 0.5`,
      ).toBeGreaterThanOrEqual(m.editor.bottom + ring.extent - 0.5);
      // The assertion still holds with the line present and the editor focused.
      expectOneRow(m, viewport, `${viewport.name} (focused, status shown)`);
      await page.screenshot({ path: path.join(COMPOSER_SHOTS_DIR, `composer-focused-status-${viewport.name}.png`) });
    }
  });
});
