'use strict';

// Conv view UX — scroll, Jump to latest and the Updating… pill (a "placeholder storm" meta-test).
// A synthetic .term-container holds a real createConversationView primed through the contract-v4 mock
// (tests/rendering/helpers/conversation-v4-mock.js): 12 turns whose cards carry content-visibility:auto
// placeholder heights, exactly the shape that opened ~1 000 px short of the bottom before the fix.

const { test, expect } = require('@playwright/test');
const { openCTM, installRenderIsolation } = require('../helpers/terminal-helpers');
const { installConversationV4Mock } = require('../helpers/conversation-v4-mock');
installRenderIsolation(test);

const SID = 'conversation-ux-scroll';

async function mountPrimedView(page) {
  await page.evaluate(async (sid) => {
    const paragraph = (turn, index) => `Turn ${turn} answer paragraph ${index}: the agent explains what it changed, `
      + 'which tests it ran, and what is left. This sentence is long so every card wraps over several lines.';
    const messages = [];
    for (let turn = 0; turn < 12; turn += 1) {
      messages.push({ id: `ux-user-${turn}`, role: 'user', text: `Prompt ${turn}: please do the next step of the plan.`,
        timestamp: new Date(1770000000000 + turn * 60000).toISOString() });
      messages.push({ id: `ux-answer-${turn}`, role: 'assistant',
        text: Array.from({ length: 6 }, (_, index) => paragraph(turn, index)).join('\n\n'),
        timestamp: new Date(1770000000000 + turn * 60000 + 30000).toISOString() });
    }
    const body = window.__v4.page(messages, { firstOrdinal: 0, hasOlder: false });
    // Prime fetches the turn outline too (`outline=1`); without it the outline panel is
    // never built, so the Expand all / Collapse all pair would have no host to live in.
    const outline = body.turns.map((turn, index) => ({ turnId: turn.turnId, ordinal: turn.ordinal, kind: turn.kind,
      promptPreview: `Prompt ${index}: please do the next step of the plan.`, startedAtMs: turn.startedAtMs }));
    const realFetch = window.fetch.bind(window);
    window.__uxRealFetch = realFetch;
    window.fetch = async (input, options) => {
      const url = new URL(String(input || ''), location.href);
      if (!url.pathname.includes('/api/session/messages') || url.searchParams.get('id') !== sid) return realFetch(input, options);
      return window.__v4.response({ ...body, outline });
    };
    const host = document.createElement('div');
    host.id = 'conversation-ux-host';
    host.className = 'term-container active';
    host.dataset.sessionId = sid;
    host.style.cssText = 'position:fixed;left:280px;top:120px;width:900px;height:520px;z-index:10000;display:flex;flex-direction:column;';
    const view = createConversationView(sid);
    view.style.cssText += ';display:flex;flex:1 1 auto;min-height:0;width:100%;overflow-y:auto;';
    host.appendChild(view);
    document.getElementById('terminal-area').appendChild(host);
    _streamState.activeView.set(sid, 'conversation');
    await _primeConversationView(sid, view, { force: true, fresh: true });
  }, SID);
}

const metrics = (page) => page.evaluate(() => {
  const host = document.getElementById('conversation-ux-host');
  const view = host.querySelector('.conversation-view');
  const jump = host.querySelector('.conversation-jump-latest');
  const pill = host.querySelector('.conversation-update-pill');
  return {
    scrollTop: view.scrollTop,
    clientHeight: view.clientHeight,
    gap: view.scrollHeight - view.scrollTop - view.clientHeight,
    turns: view.querySelectorAll('.prompt-turn').length,
    following: !!(view._ctmFollow && view._ctmFollow.isFollowing()),
    jumpVisible: !!(jump && !jump.hidden && jump.getBoundingClientRect().height > 0),
    jumpText: jump ? jump.textContent : '',
    pillVisible: !!(pill && !pill.hidden),
    pillText: pill ? pill.textContent : '',
  };
});

// Waits N animation frames (the page's own paint clock): never a wall-clock sleep (tools/test-timing-lint.js TM-1).
const frames = (page, count) => page.evaluate((n) => new Promise((resolve) => {
  let seen = 0;
  const tick = () => { seen += 1; if (seen >= n) resolve(); else requestAnimationFrame(tick); };
  requestAnimationFrame(tick);
}), count);

// A wheel scroll is animated over several frames: resolve once scrollTop held still for 10 frames.
const scrollSettled = (page) => page.evaluate(() => new Promise((resolve) => {
  const view = document.querySelector('#conversation-ux-host .conversation-view');
  let last = view.scrollTop;
  let still = 0;
  const tick = () => {
    if (Math.abs(view.scrollTop - last) < 0.5) still += 1; else still = 0;
    last = view.scrollTop;
    if (still >= 10) resolve(); else requestAnimationFrame(tick);
  };
  requestAnimationFrame(tick);
}));

async function wheelUp(page, pixels) {
  const box = await page.locator('#conversation-ux-host .conversation-view').boundingBox();
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  for (let moved = 0; moved < pixels; moved += 200) await page.mouse.wheel(0, -200);
  await scrollSettled(page);
}

test.describe('Conversation UX — scroll, jump and update pill', () => {
  test.beforeEach(async ({ page }) => {
    await openCTM(page);
    await installConversationV4Mock(page);
    await mountPrimedView(page);
  });

  test.afterEach(async ({ page }) => {
    await page.evaluate(() => {
      if (window.__uxRealFetch) window.fetch = window.__uxRealFetch;
      document.getElementById('conversation-ux-host')?.remove();
    });
  });

  test('opens pinned to the bottom and stays there while placeholders settle', async ({ page }) => {
    await expect.poll(async () => (await metrics(page)).turns).toBe(12);
    await expect.poll(async () => (await metrics(page)).gap).toBeLessThanOrEqual(2);
    // ~2 s of frames: every placeholder that came into view has rendered at its real height by now.
    await frames(page, 120);
    const settled = await metrics(page);
    expect(settled.gap).toBeLessThanOrEqual(2);
    expect(settled.following).toBe(true);
    expect(settled.jumpVisible).toBe(false);
  });

  test('placeholder storm: late growth of every turn keeps the pin; while released nothing moves', async ({ page }) => {
    await expect.poll(async () => (await metrics(page)).turns).toBe(12);
    // Every card grows late (an image that decodes ~1 s after open) and the latest turn by 3 000 px.
    await frames(page, 60);
    await page.evaluate(() => {
      const view = document.querySelector('#conversation-ux-host .conversation-view');
      const turns = Array.from(view.querySelectorAll('.prompt-turn'));
      turns.forEach((turn, index) => {
        const block = document.createElement('div');
        block.className = 'ux-late-growth';
        block.style.height = (index === turns.length - 1 ? 3000 : 80) + 'px';
        turn.appendChild(block);
      });
    });
    await expect.poll(async () => (await metrics(page)).gap).toBeLessThanOrEqual(2);
    expect((await metrics(page)).following).toBe(true);

    // Released: the reader scrolled up; a late growth below and above them must not move what they read.
    await wheelUp(page, 1200);
    await expect.poll(async () => (await metrics(page)).following).toBe(false);
    const before = await page.evaluate(() => {
      const view = document.querySelector('#conversation-ux-host .conversation-view');
      const viewTop = view.getBoundingClientRect().top;
      const anchor = Array.from(view.querySelectorAll('.prompt-turn')).find(turn => turn.getBoundingClientRect().bottom > viewTop + 40);
      anchor.dataset.uxAnchor = '1';
      return { scrollTop: view.scrollTop, anchorTop: anchor.getBoundingClientRect().top - viewTop };
    });
    await page.evaluate(() => {
      const view = document.querySelector('#conversation-ux-host .conversation-view');
      const turns = Array.from(view.querySelectorAll('.prompt-turn'));
      const block = document.createElement('div');
      block.style.height = '2000px';
      turns[turns.length - 1].appendChild(block);
    });
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    const after = await page.evaluate(() => {
      const view = document.querySelector('#conversation-ux-host .conversation-view');
      const anchor = view.querySelector('[data-ux-anchor="1"]');
      return { scrollTop: view.scrollTop, anchorTop: anchor.getBoundingClientRect().top - view.getBoundingClientRect().top };
    });
    expect(Math.abs(after.scrollTop - before.scrollTop)).toBeLessThanOrEqual(1);
    expect(Math.abs(after.anchorTop - before.anchorTop)).toBeLessThanOrEqual(2);
    expect((await metrics(page)).following).toBe(false);
  });

  test('Jump to latest appears when scrolled up, counts a new turn, and returns to the bottom', async ({ page }) => {
    await expect.poll(async () => (await metrics(page)).turns).toBe(12);
    await expect.poll(async () => (await metrics(page)).gap).toBeLessThanOrEqual(2);
    expect((await metrics(page)).jumpVisible).toBe(false);

    await wheelUp(page, 1400);
    await expect.poll(async () => (await metrics(page)).jumpVisible).toBe(true);
    const scrolled = await metrics(page);
    expect(scrolled.following).toBe(false);
    expect(scrolled.gap).toBeGreaterThan(scrolled.clientHeight);
    expect(scrolled.jumpText).toBe('↓ Jump to latest');
    // The button floats over the scroller; it takes no layout space and sits in its bottom-right corner.
    const geometry = await page.evaluate(() => {
      const host = document.getElementById('conversation-ux-host');
      const view = host.querySelector('.conversation-view');
      const jump = host.querySelector('.conversation-jump-latest');
      const v = view.getBoundingClientRect();
      const b = jump.getBoundingClientRect();
      return { position: getComputedStyle(jump).position, inside: b.left >= v.left && b.right <= v.right && b.top >= v.top && b.bottom <= v.bottom,
        rightInset: v.right - b.right, bottomInset: v.bottom - b.bottom, inChrome: !!jump.closest('.conversation-chrome') };
    });
    expect(geometry.position).toBe('absolute');
    expect(geometry.inside).toBe(true);
    expect(geometry.inChrome).toBe(false);
    expect(geometry.bottomInset).toBeLessThanOrEqual(24);
    expect(geometry.rightInset).toBeLessThanOrEqual(32);
    expect(await page.locator('#conversation-ux-host .conversation-newer-chip').count()).toBe(0);

    // A new turn arriving while scrolled up does not move the reader; the button counts it.
    const beforeTop = scrolled.scrollTop;
    await page.evaluate((sid) => {
      handleStreamMessage({
        type: 'stream-event', ctmSessionId: sid, id: 'ux-live-prompt', turnId: 'live-ux-13', kind: 'user_prompt', provenance: 'human',
        data: { type: 'user', text: 'A new prompt typed while the reader was scrolled up' }, timestamp: new Date(1770000000000 + 13 * 60000).toISOString(),
      });
    }, SID);
    await expect.poll(async () => (await metrics(page)).turns).toBe(13);
    await expect.poll(async () => (await metrics(page)).jumpText).toBe('↓ Jump to latest · 1 new');
    const appended = await metrics(page);
    expect(Math.abs(appended.scrollTop - beforeTop)).toBeLessThanOrEqual(1);
    expect(appended.following).toBe(false);

    // The click returns to the bottom and following resumes (the button hides).
    await page.locator('#conversation-ux-host .conversation-jump-latest').click();
    await expect.poll(async () => (await metrics(page)).gap).toBeLessThanOrEqual(2);
    const back = await metrics(page);
    expect(back.following).toBe(true);
    expect(back.jumpVisible).toBe(false);
  });

  test('an exited session with zero turns says it ended, not that the load is broken', async ({ page }) => {
    const text = await page.evaluate(async () => {
      const sid = 'conversation-ux-ended-empty';
      state.sessions.set(sid, { id: sid, name: 'ended empty', status: 'exited', _exited: true, meta: { status: 'exited', liveStatus: 'exited' } });
      const body = window.__v4.page([], { firstOrdinal: 0, hasOlder: false });
      const priorFetch = window.fetch;
      window.fetch = async (input, options) => {
        const url = new URL(String(input || ''), location.href);
        if (url.pathname.includes('/api/session/messages') && url.searchParams.get('id') === sid) return window.__v4.response(body);
        return priorFetch(input, options);
      };
      const host = document.createElement('div');
      host.className = 'term-container active';
      host.dataset.sessionId = sid;
      host.style.cssText = 'position:fixed;left:280px;top:120px;width:600px;height:300px;z-index:10001;display:flex;flex-direction:column;';
      const view = createConversationView(sid);
      view.style.cssText += ';display:flex;flex:1 1 auto;min-height:0;width:100%;overflow-y:auto;';
      host.appendChild(view);
      document.getElementById('terminal-area').appendChild(host);
      _streamState.activeView.set(sid, 'conversation');
      try {
        await _primeConversationView(sid, view, { force: true, fresh: true });
        return { status: _conversationEffectiveStatus(sid), text: host.textContent }; // the chrome (a sibling of the scroller) owns state nodes
      } finally {
        window.fetch = priorFetch;
        host.remove();
        state.sessions.delete(sid);
      }
    });
    expect(text.status).toBe('exited');
    expect(text.text).toContain('This session ended before any messages were recorded.');
    expect(text.text).not.toContain('No transcript messages found');
  });

  test('a short catch-up shows nothing; a long one shows the overlay pill without resizing the scroller', async ({ page }) => {
    await expect.poll(async () => (await metrics(page)).turns).toBe(12);
    const baseHeight = (await metrics(page)).clientHeight;
    const present = (input) => page.evaluate(([sid, value]) => {
      const view = document.querySelector('#conversation-ux-host .conversation-view');
      return _presentConversationLoadingState(sid, view, value).state;
    }, [SID, input]);

    const pillPending = () => page.evaluate(() => {
      const state = document.querySelector('#conversation-ux-host .conversation-view')._ctmUpdatePill;
      return !!(state && state.timer !== null);
    });

    // Catching up for ~300 ms (18 frames) then idle: the pill never appears.
    expect(await present({ catchingUp: true, pendingEvents: 0 })).toBe('catching-up');
    expect(await pillPending()).toBe(true);
    await frames(page, 18);
    expect((await metrics(page)).pillVisible).toBe(false);
    expect(await present({ justSynced: true })).toBe('idle');
    expect(await pillPending()).toBe(false);
    await frames(page, 90);
    expect((await metrics(page)).pillVisible).toBe(false);

    // A catch-up that is still active past the delay shows the pill; the scroller keeps its size.
    expect(await present({ catchingUp: true, pendingEvents: 3 })).toBe('catching-up');
    expect((await metrics(page)).clientHeight).toBe(baseHeight);
    await frames(page, 18);
    expect((await metrics(page)).pillVisible).toBe(false);
    await expect.poll(async () => (await metrics(page)).pillVisible).toBe(true);
    const shown = await metrics(page);
    expect(shown.pillVisible).toBe(true);
    expect(shown.pillText).toBe('Updating… (3 pending)');
    expect(shown.clientHeight).toBe(baseHeight);
    expect(await page.locator('#conversation-ux-host .conversation-history-banner').count()).toBe(0);
    const pillGeometry = await page.evaluate(() => {
      const host = document.getElementById('conversation-ux-host');
      const v = host.querySelector('.conversation-view').getBoundingClientRect();
      const p = host.querySelector('.conversation-update-pill').getBoundingClientRect();
      return { role: host.querySelector('.conversation-update-pill').getAttribute('role'), topInset: p.top - v.top,
        centre: Math.abs((p.left + p.right) / 2 - (v.left + v.right) / 2) };
    });
    expect(pillGeometry.role).toBe('status');
    expect(pillGeometry.topInset).toBeGreaterThanOrEqual(0);
    expect(pillGeometry.topInset).toBeLessThanOrEqual(16);
    expect(pillGeometry.centre).toBeLessThanOrEqual(2);

    // An error state keeps its in-flow banner and takes the pill down.
    expect(await present({ error: true })).toBe('retrying');
    const errored = await metrics(page);
    expect(errored.pillVisible).toBe(false);
    expect(await page.locator('#conversation-ux-host .conversation-history-banner').count()).toBe(1);
  });

  test('Expand all / Collapse all flip every loaded turn from the outline row', async ({ page }) => {
    await expect.poll(async () => (await metrics(page)).turns).toBe(12);
    // The outline is a control in the chrome, a sibling of the scroller — never a turn row.
    const outline = page.locator('#conversation-ux-host .conversation-outline');
    await expect(outline).toHaveCount(1);
    await outline.locator('> summary').click();
    const actions = outline.locator('.conversation-outline-action');
    await expect(actions).toHaveCount(2);
    await expect(actions.nth(0)).toHaveAttribute('data-label', 'Expand all');
    await expect(actions.nth(1)).toHaveAttribute('data-label', 'Collapse all');
    // The pair sits outside the scroller — never a turn row, never taking transcript space.
    expect(await page.evaluate(() => document.querySelectorAll('#conversation-ux-host .conversation-view .conversation-outline').length)).toBe(0);

    const headerStates = () => page.evaluate(() => Array.from(
      document.querySelectorAll('#conversation-ux-host .conversation-view .prompt-turn .prompt-turn-header'),
    ).map((header) => header.getAttribute('aria-expanded')));

    await actions.nth(0).click();
    await expect.poll(async () => {
      const states = await headerStates();
      return states.length === 12 && states.every((value) => value === 'true');
    }).toBe(true);

    // Every turn's choice is recorded in the disclosure store under the renderer's own kinds,
    // so a re-render re-applies it instead of falling back to the latest-turn default.
    const recorded = () => page.evaluate((sid) => {
      const turns = Array.from(document.querySelectorAll('#conversation-ux-host .conversation-view .prompt-turn'));
      const keyOf = (turn) => 'id:' + String(turn.dataset.turnKey || '');
      return {
        keys: turns.length,
        open: turns.every((turn) => DisclosureState.isOpen(sid, 'conv-turn', keyOf(turn), '')),
        closed: turns.every((turn) => DisclosureState.isOpen(sid, 'conv-turn-closed', keyOf(turn), '')),
      };
    }, SID);
    await expect.poll(async () => (await recorded()).open).toBe(true);

    await actions.nth(1).click();
    await expect.poll(async () => {
      const states = await headerStates();
      return states.length === 12 && states.every((value) => value === 'false');
    }).toBe(true);
    const collapsed = await recorded();
    expect(collapsed.keys).toBe(12);
    expect(collapsed.open).toBe(false);
    expect(collapsed.closed).toBe(true);
  });
});
