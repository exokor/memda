'use strict';

//
// The resume lifecycle used to move a Conv reader onto the terminal (runtime-19.js `_applyResumeProjection`
// -> setSessionView 'terminal'; stream-view.js `applySessionSurfacePreference` -> 'terminal'). That rule is
// deleted, so these three browser cases prove the Conv surface is usable for the WHOLE resume window:
//
//   C2: with the resume in phase `loading`, the Conv pane is the visible surface, it has rendered
//       turns, and a wheel-up scroll moves it.
//   C3: a reader scrolled up keeps their anchor turn within 2 px when `ready` and a newer live
//       turn arrive, and the pane is still Conv.
//   C4: while the history page is held pending, "Loading conversation history..." shows in
//       `.conversation-chrome` (outside the scroller) during `loading`.
//
// The surface is a synthetic `.term-container` (xterm placeholder + a real `createConversationView` primed
// through the contract-v4 mock), the shape conversation-ux-scroll.spec.js / conversation-reprime.spec.js
// use; the resume state is driven through the app's own `_applyResumeProjection`, the shape
// resume-lifecycle-agent-agnostic.spec.js uses. Registered in the `smoke` project of
// tests/rendering/playwright.config.js (a gated project) so it never rises bin/render-ungated-lint.js.

const { test, expect } = require('@playwright/test');
const { openCTM, installRenderIsolation } = require('../helpers/terminal-helpers');
const { installConversationV4Mock } = require('../helpers/conversation-v4-mock');

installRenderIsolation(test);

const SID = 'conv-scroll-during-resume';
const TURN_COUNT = 40;

// Mount the synthetic surface: an xterm placeholder and a real conversation view inside a
// `.term-container[data-session-id]`, with `/api/session/messages` answered from the v4 mock (or held
// pending for C4). `setSessionView` runs the app's real surface switch so the pane verdict is the app's.
async function mountConvSession(page, opts = {}) {
  const turnCount = opts.turnCount || TURN_COUNT;
  const hold = opts.holdHistory === true;
  const sid = opts.sid || SID;
  await page.evaluate(async ({ sessionId, turns, holdHistory }) => {
    const messages = [];
    for (let turn = 0; turn < turns; turn += 1) {
      messages.push({ id: `rs-user-${turn}`, role: 'user', text: `Prompt ${turn}: ` + 'p'.repeat(80) });
      messages.push({ id: `rs-answer-${turn}`, role: 'assistant', text: `Answer ${turn}: ` + 'a'.repeat(240) });
    }
    window.__rsMessages = messages;
    const realFetch = window.fetch.bind(window);
    window.__rsRealFetch = realFetch;
    window.fetch = (input, options) => {
      const url = new URL(String(input || ''), location.href);
      if (!url.pathname.includes('/api/session/messages') || url.searchParams.get('id') !== sessionId) return realFetch(input, options);
      if (holdHistory) return new Promise(() => {}); // held pending -> the C4 empty-cache loading state
      return window.__v4.response(window.__v4.page(window.__rsMessages, { firstOrdinal: 0, hasOlder: false }));
    };
    const host = document.createElement('div');
    host.className = 'term-container active';
    host.dataset.sessionId = sessionId;
    host.style.cssText = 'position:fixed;left:0;top:0;width:900px;height:560px;display:flex;flex-direction:column;';
    const xterm = document.createElement('div');
    xterm.className = 'xterm';
    xterm.textContent = 'Terminal placeholder';
    xterm.style.cssText = 'flex:1 1 auto;';
    const conv = createConversationView(sessionId);
    host.appendChild(xterm);
    host.appendChild(conv);
    document.getElementById('terminal-area').appendChild(host);
    window._ctmState.sessions.set(sessionId, { id: sessionId, container: host, meta: { agentType: 'claude' }, term: null, resume: null });
    setSessionView(sessionId, 'conversation');
    if (holdHistory) { _primeConversationView(sessionId, conv, { force: true, fresh: true }); return; }
    await _primeConversationView(sessionId, conv, { force: true, fresh: true });
  }, { sessionId: sid, turns: turnCount, holdHistory: hold });
}

// Feed projections through the app's own resume path, recording every setSessionView the lifecycle reaches.
async function feedResume(page, phases, sid = SID) {
  return page.evaluate(({ sessionId, list }) => {
    const session = window._ctmState.sessions.get(sessionId);
    const sideEffects = [];
    const real = window.setSessionView;
    window.setSessionView = function (...args) { sideEffects.push({ view: args[1], source: args[2] && args[2].source }); return real.apply(this, args); };
    try {
      let revision = 0;
      for (const phase of list) {
        revision += 1;
        window._applyResumeProjection(session, { schemaVersion: 2, generation: 1, revision, phase });
      }
    } finally {
      window.setSessionView = real;
    }
    return sideEffects;
  }, { sessionId: sid, list: phases });
}

// What the active pane actually renders (conv-view-sticky-session-switch.spec.js's verdict).
function paneVerdict(page, sessionId) {
  return page.evaluate((sid) => {
    const container = document.querySelector(`.term-container[data-session-id="${CSS.escape(sid)}"]`);
    if (!container) return 'no-container';
    const conv = container.querySelector('.conversation-view');
    const xterm = container.querySelector('.xterm');
    if (!xterm) return conv && getComputedStyle(conv).display !== 'none' ? 'conv' : 'no-xterm';
    if (getComputedStyle(xterm).display !== 'none') return 'terminal';
    return conv && getComputedStyle(conv).display !== 'none' ? 'conv' : 'blank';
  }, sessionId);
}

// The browser global `CSS.escape` only exists inside page.evaluate; Node-side locator strings use this
// minimal attribute-selector escaper (the session ids here are known slugs).
const esc = (value) => String(value).replace(/["\\]/g, '\\$&');
const scroller = (page, sid = SID) => page.locator(`.term-container[data-session-id="${esc(sid)}"] .conversation-view`);
const turnCount = (page, sid = SID) => page.evaluate((sessionId) => document
  .querySelector(`.term-container[data-session-id="${CSS.escape(sessionId)}"] .conversation-view`)
  ?.querySelectorAll('[data-turn-id]').length || 0, sid);
const scrollTop = (page, sid = SID) => page.evaluate((sessionId) => document
  .querySelector(`.term-container[data-session-id="${CSS.escape(sessionId)}"] .conversation-view`)?.scrollTop || 0, sid);

// The topmost turn still intersecting the viewport — the reader's reading position.
const readAnchor = (page, sid = SID) => page.evaluate((sessionId) => {
  const view = document.querySelector(`.term-container[data-session-id="${CSS.escape(sessionId)}"] .conversation-view`);
  const top = view.getBoundingClientRect().top;
  const anchor = [...view.querySelectorAll('[data-turn-id]')].find((node) => node.getBoundingClientRect().bottom > top + 1);
  return anchor ? { id: anchor.dataset.turnId, top: anchor.getBoundingClientRect().top } : null;
}, sid);
const anchorTopById = (page, id, sid = SID) => page.evaluate(({ sessionId, turnId }) => {
  const node = document.querySelector(`.term-container[data-session-id="${CSS.escape(sessionId)}"] [data-turn-id="${CSS.escape(turnId)}"]`);
  return node ? node.getBoundingClientRect().top : null;
}, { sessionId: sid, turnId: id });

// A wheel scroll settles once scrollTop held still for 10 frames (the page's own paint clock — never a sleep).
const scrollSettled = (page, sid = SID) => page.evaluate((sessionId) => new Promise((resolve) => {
  const view = document.querySelector(`.term-container[data-session-id="${CSS.escape(sessionId)}"] .conversation-view`);
  let last = view.scrollTop;
  let still = 0;
  const tick = () => {
    if (Math.abs(view.scrollTop - last) < 0.5) still += 1; else still = 0;
    last = view.scrollTop;
    if (still >= 10) resolve(); else requestAnimationFrame(tick);
  };
  requestAnimationFrame(tick);
}), sid);

async function wheelUp(page, pixels, sid = SID) {
  const box = await scroller(page, sid).boundingBox();
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  for (let moved = 0; moved < pixels; moved += 200) await page.mouse.wheel(0, -200);
  await scrollSettled(page, sid);
}

test.describe('Conv stays usable during session resume', () => {
  test.beforeEach(async ({ page }) => {
    await openCTM(page);
    // A fresh dev instance lands on the Setup nav panel, which overlays the synthetic term-container.
    await page.evaluate(() => navTo('sessions', { skipPersist: true, skipHash: true }));
    await installConversationV4Mock(page);
  });

  test.afterEach(async ({ page }) => {
    await page.evaluate(() => { if (window.__rsRealFetch) window.fetch = window.__rsRealFetch; });
  });

  test('C2: the Conv pane renders and scrolls while the resume is still loading', async ({ page }) => {
    await mountConvSession(page);
    const sideEffects = await feedResume(page, ['preparing', 'spawning', 'loading', 'streaming']);
    expect(sideEffects.filter((call) => call.view === 'terminal')).toEqual([]);
    await expect.poll(() => paneVerdict(page, SID)).toBe('conv');
    await expect.poll(() => turnCount(page, SID)).toBeGreaterThan(0);

    const before = await scrollTop(page, SID);
    expect(before).toBeGreaterThan(0);
    await wheelUp(page, 200);
    expect(await scrollTop(page, SID)).toBeLessThan(before);
  });

  test('C3: ready plus a newer live turn keeps the anchor within 2px and the pane on Conv', async ({ page }) => {
    await mountConvSession(page);
    await feedResume(page, ['loading']);
    await wheelUp(page, 300);
    const anchor = await readAnchor(page, SID);
    expect(anchor, 'a turn is visible at the reader position').not.toBeNull();

    const sideEffects = await feedResume(page, ['ready']);
    expect(sideEffects.filter((call) => call.view === 'terminal')).toEqual([]);

    await page.evaluate((sessionId) => {
      const view = document.querySelector(`.term-container[data-session-id="${CSS.escape(sessionId)}"] .conversation-view`);
      _applyStreamEvent(sessionId, view, {
        type: 'stream-event', id: 'rs-live-after-ready', turnId: 'turn-rs-live-after-ready', kind: 'assistant_final',
        eventType: 'assistant', data: { type: 'assistant', text: 'A newer live turn arrives after the resume became ready.', parentUuid: 'rs-live-after-ready' },
        timestamp: new Date().toISOString(),
      });
    }, SID);

    await expect.poll(() => paneVerdict(page, SID)).toBe('conv');
    const after = await anchorTopById(page, anchor.id);
    expect(after, 'the anchor turn is still rendered').not.toBeNull();
    expect(Math.abs(after - anchor.top)).toBeLessThanOrEqual(2);
  });

  test('C4: the empty-cache loading state shows in the chrome during loading', async ({ page }) => {
    await mountConvSession(page, { holdHistory: true });
    await feedResume(page, ['spawning', 'loading']);
    const chromeText = await page.evaluate((sessionId) => document
      .querySelector(`.term-container[data-session-id="${CSS.escape(sessionId)}"] .conversation-chrome`)?.textContent || '', SID);
    expect(chromeText).toContain('Loading conversation history...');
    await expect.poll(() => paneVerdict(page, SID)).toBe('conv');
  });
});
