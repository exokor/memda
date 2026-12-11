// @ts-check
'use strict';

// Shared fixture for the compact-landscape phone specs (split out of one spec file). Two scenario files
// drive the same phone session and both need these pieces:
//   - mobile-landscape.spec.js        — the reading anchor, the shell/header and their review fixes
//   - mobile-landscape-panel.spec.js  — the side panel
// The scroll/nav harness itself stays in ./phone-scroll-nav-fixture.js and is imported directly by each
// spec; this file carries the session fixture, the rotation viewports, the screen-strip drivers, the
// portrait band table and the band/geometry helpers both specs use.

const { expect } = require('@playwright/test');
const { card, routePhone, frame } = require('./phone-scroll-nav-fixture');

// Rotations both specs drive. 390x844 is the portrait phone, 844x390 is the same phone turned, and
// 844x220 is the height left when the software keyboard is up.
const PORTRAIT = { width: 390, height: 844 };
const LANDSCAPE = { width: 844, height: 390 };
const KEYBOARD = { width: 844, height: 220 };

const SESSION_WRAP = 'landscape-wrap';

// A paragraph long enough to re-wrap many times at 390 px and to collapse at 844 px — this is the
// fixture that reproduces the rotation reading-position loss (the short-row transcript
// in the shared fixture does not reflow: its rows do not wrap).
const LONG_PARA = 'The quick brown fox jumps over the lazy dog while the terminal scrolls past an '
  + 'unusually long assistant paragraph that has to wrap onto many lines at a narrow phone width yet '
  + 'collapses to far fewer lines once the phone turns to landscape and the layout is much wider than '
  + 'before. ';

/** A transcript whose rows are long wrapping paragraphs, so scrollHeight differs 390 <-> 844. */
function wrappingTranscript(sessionId, { turns = 16 } = {}) {
  const t0 = Date.parse('2026-11-20T10:00:00.000Z');
  const out = [];
  for (let i = 0; i < turns; i += 1) {
    out.push({
      role: 'user',
      text: `Prompt ${i + 1}: ${LONG_PARA.repeat(2)}`,
      timestamp: new Date(t0 + i * 60_000).toISOString(),
      uuid: `${sessionId}-p-${i}`,
    });
    out.push({
      role: 'assistant',
      text: LONG_PARA.repeat(3),
      timestamp: new Date(t0 + i * 60_000 + 30_000).toISOString(),
      uuid: `${sessionId}-a-${i}`,
    });
  }
  return out;
}

/** Install the phone stubs (scoping /api/session/messages by session id) and boot /m/. */
async function routePhoneSession(page, sessionId, { turns = 16, cardExtra = {} } = {}) {
  await page.route('**/api/machines**', (route) => route.fulfill({
    status: 200, contentType: 'application/json', body: JSON.stringify({ machines: [] }),
  }));
  await routePhone(page, { sessions: [card(sessionId, cardExtra)], messages: [] });
  // Registered AFTER routePhone, so it wins the glob (Playwright resolves routes last-registered first).
  await page.route('**/api/session/messages**', (route) => {
    const id = new URL(route.request().url()).searchParams.get('id') || '';
    const messages = String(id) === sessionId ? wrappingTranscript(sessionId, { turns }) : [];
    return route.fulfill({
      status: 200, contentType: 'application/json',
      body: JSON.stringify({ messages, has_more: false, next_offset: messages.length, page_kind: 'turns' }),
    });
  });
}

// The portrait control band heights at 390x844 with no strip and an empty status line. `h` is the
// border-box height getBoundingClientRect reports (the topbar/toggle include their 1px bottom border).
// The compact session header drops
// from 86 px to 61 px — ONE 44 px row (title and path side by side, as in landscape) + 8 px padding +
// 1 px border — so the scroller gains the 25 px (top 131 → 106, height 619 → 644). Landscape never
// touches portrait; the landscape cases below are unchanged.
// The compact composer row is one control high
// (52 px portrait) with a 0 px status row while it is empty, so the composer is 73 px, not 94 px, and
// the scroller gains the 21 px back (height 644 → 665, composer top 750 → 771). The side panel does not
// move any of these numbers (its rules are all inside the landscape query) — captured before the panel
// change on the unmodified tree, asserted live by the panel spec.
const PORTRAIT_BANDS = Object.freeze({
  '#detail-view .detail-topbar': { top: 0, height: 61 },
  '#detail-timeline-toggle': { top: 61, height: 45 },
  '#detail-messages': { top: 106, height: 665 },
  '#detail-composer': { top: 771, height: 73 },
});
const PORTRAIT_BAND_SELECTORS = Object.freeze(Object.keys(PORTRAIT_BANDS));

/** Arm the screen strip through the phone test hook. */
async function showStrip(page) {
  const id = await page.evaluate(() => (window.__ctmMobileActiveSessionId ? window.__ctmMobileActiveSessionId() : null));
  await page.evaluate((sessionId) => {
    window.__CTM_MOBILE_TEST__.handleWsMessage({ type: 'terminal-tail', id: sessionId, interactive: { active: true, screenClass: 'menu' } });
  }, id);
  // No explicit deadline: the render config's own 60000 ms timeout is the hang guard (tools/test-timing-lint.js TM-5).
  await page.waitForSelector('#phone-screen-banner:not([hidden])');
}

/** Clear the strip: a terminal-tail frame carrying neither `interactive` nor a screen means not interactive. */
async function hideStrip(page) {
  const id = await page.evaluate(() => (window.__ctmMobileActiveSessionId ? window.__ctmMobileActiveSessionId() : null));
  await page.evaluate((sessionId) => {
    window.__CTM_MOBILE_TEST__.handleWsMessage({ type: 'terminal-tail', id: sessionId });
  }, id);
  await page.waitForFunction(() => document.getElementById('phone-screen-banner')?.hidden === true);
}

/** Put a non-empty status line in the composer (the same copy the probe used). */
async function showStatusLine(page) {
  await page.evaluate(() => {
    const copy = window.CTMDeliveryStatusCopy;
    const line = copy ? copy.line('accepted_row', { box: 'This Mac' }) : 'Delivered to This Mac · waiting for the agent to accept it…';
    window.__CTM_MOBILE_TEST__.setComposerStatus(line, 'ok');
  });
  await page.waitForFunction(() => (document.getElementById('composer-status')?.textContent || '').length > 0);
}

async function clearStatusLine(page) {
  await page.evaluate(() => { window.__CTM_MOBILE_TEST__.setComposerStatus('', ''); });
  await page.waitForFunction(() => (document.getElementById('composer-status')?.textContent || '').length === 0);
}

/** The transcript's share of the viewport height. */
function contentShare(page) {
  return page.evaluate(() => document.getElementById('detail-messages').clientHeight / window.innerHeight);
}

/**
 * The rendered line boxes of a node's own text, and its line-height in px. A label that wraps to
 * two lines has two client rects and a text height near 2x the line-height; the rule is one line, i.e.
 * text height under 1.5x the line-height. (The segment's own BOX has a 44 px min-height, so the box
 * height says nothing about wrapping — the text is what must be measured.)
 */
function textLines(page, selector) {
  return page.evaluate((sel) => {
    const el = document.querySelector(sel);
    if (!el) return null;
    const cs = getComputedStyle(el);
    const lineHeight = parseFloat(cs.lineHeight) || parseFloat(cs.fontSize) * 1.2;
    const range = document.createRange();
    range.selectNodeContents(el);
    const rects = [...range.getClientRects()].filter((r) => r.height > 0 && r.width > 0);
    const textHeight = rects.reduce((max, r) => Math.max(max, r.height), 0);
    return { lines: rects.length, lineHeight, textHeight };
  }, selector);
}

/** Assertion: both folded-header segment labels are a single line, in the bare and strip states. */
async function expectSegmentsSingleLine(page, state) {
  for (const mode of ['conversation', 'normal']) {
    const sel = `#detail-timeline-toggle [data-timeline-mode="${mode}"]`;
    const m = await textLines(page, sel);
    expect(m, `${state}: ${mode} segment present`).not.toBeNull();
    expect(m.lines, `${state}: ${mode} label is one line (rect count)`).toBe(1);
    expect(m.textHeight, `${state}: ${mode} text height ${m.textHeight} < 1.5 x line-height ${m.lineHeight}`)
      .toBeLessThan(1.5 * m.lineHeight);
  }
}

/** Portrait control bands, rounded to whole px. */
function bandRects(page) {
  return page.evaluate((sels) => {
    const out = {};
    for (const sel of sels) {
      const el = document.querySelector(sel);
      if (!el) { out[sel] = null; continue; }
      const r = el.getBoundingClientRect();
      out[sel] = { top: Math.round(r.top), height: Math.round(r.height) };
    }
    return out;
  }, PORTRAIT_BAND_SELECTORS);
}

/** Switch the transcript mode through the folded-header segments and wait for the mode to stick. */
async function setTimelineMode(page, mode) {
  await page.locator(`#detail-timeline-toggle [data-timeline-mode="${mode}"]`).click();
  await expect(page.locator('#detail-messages')).toHaveAttribute('data-timeline-mode', mode);
  await frame(page);
}

/** Show a `hidden`-unless-active band (#detail-fold, #detail-alert, ...) with optional inner HTML. */
function showBand(page, id, html) {
  return page.evaluate(({ id, html }) => {
    const el = document.getElementById(id);
    if (!el) return false;
    if (typeof html === 'string') el.innerHTML = html;
    el.hidden = false;
    return true;
  }, { id, html });
}

/**
 * Render the session-control band (`#detail-controls`) through the app's OWN notice renderer —
 * `window.CTMSessionChrome.applyNotice` (public/m/session-chrome.js), the same function wake-status.js
 * calls (wake-status.js:224) — so the case measures the real DOM the app draws: the element carries
 * `phone-notice phone-notice--banner phone-notice--<tone>` and its innerHTML is
 * `<div class="phone-notice-copy">…</div><div class="phone-notice-actions">…</div>`. The default spec is
 * the real asleep banner ("Asleep on box_abc" + activate action) with the machine name and copy
 * wake-status.js builds, so a case that is about the notice's geometry is not measuring a hand-rolled
 * imitation of it. Throws if the module is absent — a silent no-op would make the case vacuous.
 */
const ASLEEP_NOTICE_SPEC = Object.freeze({
  tone: 'info',
  variant: 'banner',
  title: 'Asleep on box_abc',
  detail: 'Sending a message activates it first.',
  status: { id: 'detail-control-status', role: 'status', kind: '', text: '' },
  actions: [{ label: 'Activate', primary: true, attrs: { 'data-detail-activate': true }, ariaLabel: 'Activate on box_abc' }],
});

function showNoticeBand(page, spec = ASLEEP_NOTICE_SPEC) {
  return page.evaluate((notice) => {
    const apply = globalThis.CTMSessionChrome && globalThis.CTMSessionChrome.applyNotice;
    if (typeof apply !== 'function') throw new Error('CTMSessionChrome.applyNotice is missing on this page');
    apply(document.getElementById('detail-controls'), notice, (s) => String(s == null ? '' : s));
    return true;
  }, spec);
}


module.exports = {
  PORTRAIT, LANDSCAPE, KEYBOARD, SESSION_WRAP, LONG_PARA,
  wrappingTranscript, routePhoneSession,
  PORTRAIT_BANDS, PORTRAIT_BAND_SELECTORS,
  showStrip, hideStrip, showStatusLine, clearStatusLine,
  contentShare, textLines, expectSegmentsSingleLine, bandRects, setTimelineMode,
  showBand, showNoticeBand, ASLEEP_NOTICE_SPEC,
};
