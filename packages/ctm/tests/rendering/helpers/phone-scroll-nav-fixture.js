// @ts-check
'use strict';

/*
 * phone-scroll-nav-fixture.js — the shared harness for the two phone scroll-navigation specs:
 *   * scenarios/mobile-scroll-nav.spec.js      (the Top/Latest jump cluster)
 *   * scenarios/mobile-scroll-nav-steps.spec.js (the Prev/Next steps + sticky Show less)
 *
 * The harness is the phone spec pattern from scenarios/mobile-pwa.spec.js:381 (`routeMobileApi`) and its
 * "phone detail preserves the reading anchor" case — a dev CTM pair whose phone shell (/m/) boots against
 * `page.route()` stubs, a standup card, and `/api/session/messages` seeded with the session's own
 * transcript. `window.__CTM_MOBILE_TEST__` (public/m/app.js, published on loopback and under
 * `__CTM_MOBILE_TEST_DISABLE_SW`) drives what the spec cannot click: the private lease snapshot and the
 * WS frames `handleWsMessage` injects.
 *
 * Geometry at 390x844 (measured):
 * #detail-messages clientHeight = 619, #detail-composer top = 750, #detail-send = 326..378 x 761..813.
 * The transcript is a NESTED scroller (the document does not scroll), and every live repaint replaces
 * all of the scroller's children — which is what the cluster must survive.
 *
 * This module is NOT a Playwright spec: it lives under helpers/, so the rendering config's testMatch
 * ('*.spec.js', 'scenarios/**', 'soak/**') never picks it up. It imports `expect` itself and takes each
 * spec's own `page` as an argument, exactly like helpers/mobile-auth-fixture.js.
 */

const { expect } = require('@playwright/test');
const os = require('node:os');
const path = require('node:path');
const { getBaseURL } = require('./terminal-helpers');

const SHOTS_DIR = path.join(os.tmpdir(), 'phone-scroll-nav-shots', 'wp1');
const VIEWPORT = { width: 390, height: 844 };

// A point inside #detail-messages (top 131 .. bottom 750 in the measured layout).
const SCROLLER_POINT = { x: 195, y: 430 };

const SESSION_LONG = 'scroll-nav-long';
const SESSION_SHORT = 'scroll-nav-short';
const SESSION_FULLLOG = 'scroll-nav-fulllog';

async function json(route, body, status = 200) {
  await route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });
}

function card(id, extra = {}) {
  return {
    id,
    title: `scroll nav ${id}`,
    agent: 'claude',
    provider: 'anthropic',
    project: '/Users/test/ws/project/scroll-nav',
    branch: 'scroll-nav',
    lane: 'running',
    status: 'running',
    actionLabel: 'Open',
    goal: 'Long transcript fixture for the phone scroll-nav spec.',
    evidence: ['running'],
    lastActivity: new Date().toISOString(),
    ...extra,
  };
}

// A fixture transcript is HISTORY. app.js's compareTimelineMessages orders rows by timestamp, so a
// fixture dated in the future would sort live WS frames ABOVE the reader's anchor row and no frame
// could ever count as unread. Keep T0 in the past; the live frames use the real clock.
const T0 = Date.parse('2026-11-20T10:00:00.000Z');

/**
 * A transcript the phone renders as one `.prompt-turn` per user prompt (conversation mode) or one
 * row per message (normal mode). `replyLines` controls the height of each assistant row; the renderer
 * clamps a reply past 220 px, so a "long log" is built from MANY turns, not one tall card.
 */
function transcript(sessionId, { turns = 40, replyLines = 2 } = {}) {
  const out = [];
  for (let i = 0; i < turns; i += 1) {
    out.push({
      role: 'user',
      text: `Prompt ${i + 1}: please explain step ${i + 1} in detail.`,
      timestamp: new Date(T0 + i * 60_000).toISOString(),
      uuid: `${sessionId}-p-${i}`,
    });
    const text = replyLines > 1
      ? Array.from({ length: replyLines }, (_, n) => `turn ${i + 1} · line ${n + 1} — assistant body row`).join('\n')
      : `Response ${i + 1}: enough content to make the detail pane scroll.`;
    out.push({
      role: 'assistant',
      text,
      timestamp: new Date(T0 + i * 60_000 + 30_000).toISOString(),
      uuid: `${sessionId}-a-${i}`,
    });
  }
  return out;
}

function olderMessages(sessionId, count = 12) {
  return Array.from({ length: count }, (_, i) => ([
    {
      role: 'user',
      text: `Older prompt ${i + 1}: an earlier page of the session.`,
      timestamp: new Date(T0 - (count - i) * 120_000).toISOString(),
      uuid: `${sessionId}-old-p-${i}`,
    },
    {
      role: 'assistant',
      text: `Older response ${i + 1}: prepended by Load earlier messages.`,
      timestamp: new Date(T0 - (count - i) * 120_000 + 30_000).toISOString(),
      uuid: `${sessionId}-old-a-${i}`,
    },
  ])).flat();
}

/**
 * The phone shell's boot surface + the transcript read. Copied (trimmed) from
 * ./mobile-status-count-filter.spec.js's own `routeMobileApi`, whose comment documents why the
 * identity read is a fetch-through with the stubbed phone principal on top: the private scope only
 * binds when `/api/auth/identity` carries the phone auth half.
 */
async function routePhone(page, options = {}) {
  // The module's own timers (idle hide 2500 ms, jump settle 1500 ms, the 1000 ms gesture window) are
  // driven with page.clock (tools/test-timing-lint.js forbids sleeps and wall-clock budgets in browser
  // specs). install() leaves the clock flowing in real time — page loading and native smooth scrolling
  // keep working — and runFor() fast-forwards it to fire a specific timer on demand.
  await page.clock.install();
  const sessions = options.sessions || [];
  const messages = options.messages || [];
  const older = options.older || [];
  const hasMore = options.hasMore === true;
  const counts = sessions.reduce((acc, session) => {
    const lane = session.lane || session.status || 'continue_later';
    acc.total += 1;
    acc[lane] = (acc[lane] || 0) + 1;
    return acc;
  }, { total: 0, needs_user: 0, running: 0, ready_review: 0, continue_later: 0 });

  const authPayload = {
    authenticated: true,
    isLoopback: false,
    deviceId: 'device_phone',
    tokenLabel: 'Owner iPhone',
    scopes: ['read', 'respond', 'create'],
    stepUpFresh: false,
    source: 'device-token',
  };
  const remoteStatusPayload = {
    ok: true, connected: false, configured: true, current_origin: '',
    capabilities: { hosted_pairing: false },
    instance: { id: 'ctm_test', relay_account_id: 'acct_test', mobile_url: 'https://m.memda.sh' },
    relay: { mobile_url: 'https://m.memda.sh', status: 'local_ready', outbound_only: true },
  };

  await page.addInitScript(() => {
    window.__CTM_MOBILE_TEST_DISABLE_SW = true;
    window.__CTM_MOBILE_TEST_DISABLE_WS = true;
  });

  await page.route('**/api/auth/me', (route) => json(route, { auth: authPayload }));
  await page.route('**/api/auth/identity', async (route) => {
    const headers = { ...route.request().headers() };
    delete headers['if-none-match'];
    const real = await route.fetch({ headers });
    if (!real.ok()) return route.fulfill({ response: real });
    return json(route, { ...(await real.json()), auth: authPayload });
  });
  await page.route('**/api/sessions/standup**', (route) => json(route, {
    generatedAt: new Date().toISOString(), counts, lanes: [], sessions,
  }));
  await page.route('**/api/phone/health', (route) => json(route, {
    ok: true, level: 'ok', state: 'ready', title: 'Phone ready',
    message: 'This phone can use direct browser access.',
    diagnostic_level: 'warning', can_act_now: true, blocking_sections: [], degraded_enhancements: [],
    current_origin: new URL(route.request().url()).origin, updated_at: Date.now(),
    auth: {
      ...authPayload, is_loopback: false, device_id: authPayload.deviceId, token_label: authPayload.tokenLabel,
      task_profiles: ['Monitor', 'Reply', 'Resume sessions', 'Approve prompts'],
      step_up_fresh: false, repair_soon: false, hard_expires_at: null,
    },
    sections: [], remote: remoteStatusPayload, actions: [],
  }));
  await page.route('**/api/projects', (route) => json(route, [
    { id: 'tools', path: '/Users/test/ws/project', exists: true },
  ]));
  await page.route('**/api/push/settings', (route) => json(route, {
    ok: true,
    settings: {
      enabled: true, include_preview: false, quiet_start: '22:00', quiet_end: '07:00',
      quiet_suppresses_high: false, finished_min_runtime_ms: 300_000, updated_at: Date.now(),
    },
    subscriptions: [],
  }));
  await page.route('**/api/push/vapid-public-key', (route) => json(route, { ok: true, public_key: 'BTestPublicKey' }));

  await page.route('**/api/session/messages**', async (route) => {
    const url = new URL(route.request().url());
    const offset = Number(url.searchParams.get('offset') || 0);
    if (offset > 0) {
      return json(route, { messages: older, has_more: false, next_offset: offset + older.length, page_kind: 'turns' });
    }
    return json(route, { messages, has_more: hasMore, next_offset: messages.length, page_kind: 'turns' });
  });
  await page.route('**/api/session/prompts**', (route) => json(route, {
    sessionId: new URL(route.request().url()).searchParams.get('id') || '',
    source: 'test', prompts: [], count: 0, cacheAvailable: true, cacheFresh: true, stale: false,
  }));
}

/** Boot /m/, wait for the private lease, tap the session row, wait for the transcript. */
async function openTranscript(page, sessionId) {
  await page.goto(`${getBaseURL()}/m/`);
  await page.waitForFunction(() => !!window.__CTM_MOBILE_TEST__);
  await page.waitForFunction(() => window.__CTM_MOBILE_TEST__.privateStateSnapshot().ready === true);
  await page.locator(`.session-row[data-open-session="${sessionId}"]`).click();
  await expect(page.locator('#detail-messages .prompt-turn').first()).toBeVisible();
  // The first page lands at the bottom (openDetail -> loadMessages({forceBottom:true})).
  await expect.poll(() => scrollerState(page).then((s) => s.atBottom)).toBe(true);
}

/** scrollTop/scrollHeight/clientHeight/bottomGap of the phone transcript scroller. */
async function scrollerState(page) {
  return page.evaluate(() => {
    const box = document.getElementById('detail-messages');
    return {
      scrollTop: Math.round(box.scrollTop),
      scrollHeight: box.scrollHeight,
      clientHeight: box.clientHeight,
      bottomGap: Math.round(box.scrollHeight - box.scrollTop - box.clientHeight),
      atBottom: box.scrollHeight - box.scrollTop - box.clientHeight < 2,
      screens: +(box.scrollHeight / box.clientHeight).toFixed(2),
    };
  });
}

/**
 * Flush two animation frames — a paint, not a sleep (the repo's own frame-barrier pattern, e.g.
 * ./mobile-pwa.spec.js's doubleTapWithTouch). Lets a native scroll, a repaint and the module's
 * MutationObserver microtask settle before the next step. No wall-clock wait, no clock tick.
 */
async function frame(page) {
  await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
}

/**
 * A reader scroll of `totalPx` (negative = up), delivered as `steps` wheel events so the module sees
 * genuine reader travel rather than one giant jump. `mouse.wheel` fires a real `wheel` event on the
 * scroller, which counts as user input. A frame barrier replaces the per-step delay (a paint is the
 * causal event; a sleep is forbidden by tools/test-timing-lint.js).
 */
async function wheel(page, totalPx, { steps = 1 } = {}) {
  await page.mouse.move(SCROLLER_POINT.x, SCROLLER_POINT.y);
  const per = totalPx / steps;
  for (let i = 0; i < steps; i += 1) {
    await page.mouse.wheel(0, per);
    await frame(page);
  }
}

/** One real touch drag through CDP (the "swipe" gesture), one frame per move step. */
async function touchDrag(page, { from, to, steps = 12 } = {}) {
  const client = await page.context().newCDPSession(page);
  const dx = (to.x - from.x) / steps;
  const dy = (to.y - from.y) / steps;
  await client.send('Input.dispatchTouchEvent', {
    type: 'touchStart',
    touchPoints: [{ x: from.x, y: from.y, id: 1 }],
  });
  for (let i = 1; i <= steps; i += 1) {
    await client.send('Input.dispatchTouchEvent', {
      type: 'touchMove',
      touchPoints: [{ x: from.x + dx * i, y: from.y + dy * i, id: 1 }],
    });
    await frame(page);
  }
  await client.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
  await client.detach();
}

/** Advance the module's own clock past its idle window (IDLE_HIDE_MS after the last scroll). */
async function idleOut(page) {
  await page.clock.runFor(2700);
}

/**
 * Record every write to #detail-messages' scroll offset, tagged with whether the writing frame is
 * scroll-nav.js (the part's own stack), so the scroll rules can be asserted on the module's writes alone.
 * Pattern: ./mobile-home-layout.spec.js installScrollTopSpy.
 */
async function installScrollTopSpy(page) {
  await page.evaluate(() => {
    const scroller = document.getElementById('detail-messages');
    const descriptor = Object.getOwnPropertyDescriptor(Element.prototype, 'scrollTop');
    window.__ctmScrollTopWrites = [];
    Object.defineProperty(Element.prototype, 'scrollTop', {
      configurable: true,
      enumerable: descriptor.enumerable,
      get: descriptor.get,
      set(value) {
        if (this === scroller) {
          const stack = String((new Error()).stack || '');
          window.__ctmScrollTopWrites.push({
            value: Number(value),
            module: stack.includes('scroll-nav'),
            stack: stack.split('\n').slice(0, 4).join(' | '),
          });
        }
        return descriptor.set.call(this, value);
      },
    });
  });
}

/** The scrollNav-authored writes the spy recorded. */
function moduleWrites(page) {
  return page.evaluate(() => (window.__ctmScrollTopWrites || []).filter((w) => w.module).map((w) => ({ ...w })));
}

/**
 * Record every `scrollTo({ top, behavior })` call on #detail-messages. The smooth/instant branch is
 * then asserted structurally — the module asks for `behavior: 'smooth'` (animated) or `'auto'`
 * (reduced motion, instant) — instead of a wall-clock budget (ms assertions are forbidden).
 */
async function installScrollToSpy(page) {
  await page.evaluate(() => {
    const scroller = document.getElementById('detail-messages');
    const original = Element.prototype.scrollTo;
    window.__ctmScrollToCalls = [];
    Element.prototype.scrollTo = function scrollToSpy(...args) {
      const first = args[0];
      if (this === scroller && first && typeof first === 'object') {
        window.__ctmScrollToCalls.push({ top: Math.round(first.top), behavior: first.behavior });
      }
      return original.apply(this, args);
    };
  });
}

/** The scrollTo({top, behavior}) calls the spy recorded on the transcript scroller. */
function scrollToCalls(page) {
  return page.evaluate(() => (window.__ctmScrollToCalls || []).map((call) => ({ ...call })));
}

/** Programmatic click — the pair buttons are `hidden` at the bottom, where the scroll jump starts. */
function tapJump(page, kind) {
  return page.evaluate((k) => document.querySelector(`.scroll-nav-btn[data-scroll-nav="${k}"]`).click(), kind);
}

/** Scroll the transcript to its bottom without a URL round-trip through the app's own loader. */
async function toBottom(page) {
  await page.evaluate(() => { const box = document.getElementById('detail-messages'); box.scrollTop = box.scrollHeight; });
  await frame(page);
  await expect.poll(() => scrollerState(page).then((s) => s.atBottom)).toBe(true);
}

/**
 * Put the reader at the bottom and KEEP them there — the write is re-applied on every poll attempt, so a
 * native smooth scroll still in flight cannot drag the position back. Used where the takeover must be
 * observed from a position the jump animation can never reach. Not a sleep; not reader travel.
 */
async function parkAtBottom(page) {
  await expect.poll(() => page.evaluate(() => {
    const box = document.getElementById('detail-messages');
    box.scrollTop = box.scrollHeight;
    return Math.round(box.scrollHeight - box.scrollTop - box.clientHeight);
  })).toBeLessThan(2);
}

const nav = (page) => page.locator('.scroll-nav');
const navBtn = (page, kind) => page.locator(`.scroll-nav-btn[data-scroll-nav="${kind}"]`);

/** Rect of an element, in viewport coordinates, rounded to 0.1 px. */
async function rectOf(page, selector) {
  return page.evaluate((sel) => {
    const el = document.querySelector(sel);
    if (!el) return null;
    const r = el.getBoundingClientRect();
    return {
      top: +r.top.toFixed(1), bottom: +r.bottom.toFixed(1),
      left: +r.left.toFixed(1), right: +r.right.toFixed(1),
      width: +r.width.toFixed(1), height: +r.height.toFixed(1),
    };
  }, selector);
}

const intersects = (a, b) => !!a && !!b
  && !(a.right <= b.left || a.left >= b.right || a.bottom <= b.top || a.top >= b.bottom);

// ── Helpers (Show less, steps) ─────────────────────────────────────────────────────────────

const STEPS_SHOTS_DIR = path.join(os.tmpdir(), 'phone-scroll-nav-shots', 'wp2');
const SESSION_CARD = 'scroll-nav-card';
// The module's own normal-mode ("Full log") prompt selector — the rows a step must land on.
const FULLLOG_PROMPT_ROWS = '#detail-messages .review-msg.user, #detail-messages .message-row.self, #detail-messages .message-row.peer';
const CONVO_PROMPT_ROWS = '#detail-messages .prompt-turn';

/**
 * One turn whose assistant reply is `lines` lines — the "long card" (13,013 px when expanded
 * from 200 lines, 21 screens). Short turns before and after it give every step a boundary on each side.
 */
function longCardTranscript(sessionId, { lines = 200, before = 6, after = 12 } = {}) {
  const out = [];
  let n = 0;
  const turn = (idx, replyLines) => {
    out.push({
      role: 'user',
      text: `Prompt ${idx}: explain step ${idx}.`,
      timestamp: new Date(T0 + n * 60_000).toISOString(),
      uuid: `${sessionId}-p-${idx}`,
    });
    n += 1;
    out.push({
      role: 'assistant',
      text: Array.from({ length: replyLines }, (_, k) => `reply ${idx} line ${k + 1} — long card body`).join('\n'),
      timestamp: new Date(T0 + n * 60_000).toISOString(),
      uuid: `${sessionId}-a-${idx}`,
    });
    n += 1;
  };
  for (let i = 0; i < before; i += 1) turn(i, 3);
  turn(before, lines);
  for (let i = before + 1; i <= before + after; i += 1) turn(i, 3);
  return out;
}

/** The long card's turn node (the only `.prompt-turn` whose reply is collapsible). */
function longTurn(page) {
  return page.locator(CONVO_PROMPT_ROWS).filter({ has: page.locator('.msg-expand') });
}

/** Its sticky Show more / Show less button. */
function showLessBtn(page) {
  return page.locator('#detail-messages .msg-expand').first();
}

/** Expand the long turn and its reply the way a reader does — a real click on the chevron, then the
 *  reply's own Show more button — and return the turn locator. */
async function expandLongCard(page) {
  const turn = longTurn(page);
  await expect(turn).toHaveCount(1);
  await turn.locator('.prompt-turn-chevron').click();
  await expect(turn).toHaveClass(/expanded/);
  await turn.locator('.msg-expand').click();
  await expect(turn.locator('.msg-expand')).toHaveText(/Show less/);
  // The REPLY's text: `.msg-text` also names the prompt block in the turn header (app.css:2537).
  await expect(turn.locator('.prompt-turn-response .msg-text').first()).not.toHaveClass(/collapsed/);
  return turn;
}

/** A node's top offset from the scroller's own top, in viewport coordinates (the "8 px" measure). */
function topOffsetOf(page, locator) {
  return locator.evaluate((el) => {
    const box = document.getElementById('detail-messages');
    return +(el.getBoundingClientRect().top - box.getBoundingClientRect().top).toFixed(1);
  });
}

/** Scroll so that `locator`'s top sits `offset` px below the scroller's top (negative = above it). */
async function scrollToTopOffset(page, locator, offset) {
  await locator.evaluate((el, off) => {
    const box = document.getElementById('detail-messages');
    const top = el.getBoundingClientRect().top - box.getBoundingClientRect().top + box.scrollTop;
    box.scrollTop = Math.max(0, top - off);
  }, offset);
  await frame(page);
}

/** Gap between a row's bottom and the scroller viewport's bottom (0 = flush with the viewport bottom). */
function bottomGapOf(page, locator) {
  return locator.evaluate((el) => {
    const box = document.getElementById('detail-messages');
    return +(box.getBoundingClientRect().bottom - el.getBoundingClientRect().bottom).toFixed(1);
  });
}

/**
 * A card's live geometry relative to the scroller. `insideLimit` is the LAST top-offset at which the
 * card's own end is still at/below the viewport bottom, i.e. the deepest offset that is still "inside
 * the card" — the boundary the tall-row bottom edge targets. Measured, never assumed: the reply
 * height depends on the renderer's per-line markup, so a fixture edit must not silently move the reader
 * past the card (which is what an over-deep -6000 px offset did).
 */
function cardMetrics(page, locator) {
  return locator.evaluate((el) => {
    const box = document.getElementById('detail-messages');
    const sr = box.getBoundingClientRect();
    const r = el.getBoundingClientRect();
    return {
      height: +r.height.toFixed(1),
      clientHeight: box.clientHeight,
      contentTop: +(r.top - sr.top + box.scrollTop).toFixed(1),
      insideLimit: -Math.max(0, Math.round(r.height - box.clientHeight)),
      scrollTop: box.scrollTop,
    };
  });
}

/**
 * Put the reader HALF-WAY inside the card: the card's top far above the viewport and its end still below
 * it, so Prev must reach the card's top, Next the card's bottom edge and the sticky Show less is
 * the reader's nearest control. Returns the metrics it used.
 */
async function scrollInsideCard(page, locator) {
  const geom = await cardMetrics(page, locator);
  expect(geom.height).toBeGreaterThan(geom.clientHeight * 2); // TALL_CARD_SCREENS: a genuinely tall card
  const offset = Math.round(geom.insideLimit * 0.5);
  expect(offset).toBeLessThan(-600);             // card top well above the viewport ("mid-card")
  expect(offset).toBeGreaterThan(geom.insideLimit); // …and still inside the card, not past its end
  await scrollToTopOffset(page, locator, offset);
  return { ...geom, offset };
}

/**
 * The topmost row matching `selector` that is at least partly inside the scroller, with its identity key
 * and top offset — i.e. "which row did a step land on".
 */
function topRow(page, selector) {
  return page.evaluate((sel) => {
    const box = document.getElementById('detail-messages');
    const sr = box.getBoundingClientRect();
    let best = null;
    for (const el of box.querySelectorAll(sel)) {
      const rect = el.getBoundingClientRect();
      if (rect.height <= 0) continue;
      const top = +(rect.top - sr.top).toFixed(1);
      if (top < -1 || top > sr.height) continue; // outside the viewport
      if (best === null || top < best.top) {
        best = {
          top,
          key: el.dataset.mobileTurnKey || el.dataset.mobileMessageKey || el.dataset.mobileEventKey || null,
          cls: el.className,
        };
      }
    }
    return best;
  }, selector);
}

/**
 * The identity key of the row a Prev/Next step must land on, computed from the LIVE DOM (an independent
 * re-derivation: nearest boundary more than 8 px above / below). Used to assert the step landed
 * on the right key, not merely at some offset.
 */
function expectedStepKey(page, selector, direction) {
  return page.evaluate(({ sel, dir }) => {
    const box = document.getElementById('detail-messages');
    const sr = box.getBoundingClientRect();
    const margin = 8;
    const st = box.scrollTop;
    let best = null;
    for (const el of box.querySelectorAll(sel)) {
      const rect = el.getBoundingClientRect();
      if (rect.height <= 0) continue;
      // Content coordinates exactly as the module computes them (scroll-nav.js contentTopOf):
      // rect.top − scrollerRect.top − scroller.clientTop + scrollTop, so a future border on
      // #detail-messages cannot make this oracle assert the wrong target.
      const target = Math.max(0, rect.top - sr.top - box.clientTop + st - margin); // top edge
      const delta = target - st;
      if (dir === 'prev' ? delta >= -margin : delta <= margin) continue;
      if (best === null || (dir === 'prev' ? target > best.target : target < best.target)) {
        best = { target, key: el.dataset.mobileTurnKey || el.dataset.mobileMessageKey || el.dataset.mobileEventKey || null };
      }
    }
    return best ? best.key : null;
  }, { sel: selector, dir: direction });
}

/**
 * Wait until `read()` is FROZEN (the same value one frame later) inside ±tol of `expected`.
 *
 * A tap-driven jump is animated (`scrollTo({behavior:'smooth'})`) unless the reader asked for
 * reduced motion, and a step of a few px to a few screens finishes in a fraction of a second — so a plain
 * poll can read a position mid-flight. Requiring the value to survive a whole frame is convergence, not a
 * wall-clock budget (ms assertions and sleeps are forbidden). Returns the frozen value.
 */
async function expectFrozen(page, read, expected, tol = 2) {
  await expect.poll(async () => {
    const first = await read();
    await frame(page);
    const second = await read();
    if (first == null || second == null) return false;
    if (Math.abs(first - second) > 0.5) return false; // still moving
    return Math.abs(second - expected) <= tol;
  }).toBe(true);
  return read();
}

/**
 * Wait until a Prev/Next step has LANDED on `key` — i.e. the topmost row matching `selector` is that row
 * key AND sits `offset` (STEP_MARGIN_PX) ± tol below the scroller top AND is frozen. The key alone is not
 * a landing: a matching row can already be the topmost one before the jump moves anything (a tall
 * non-matching neighbour above it hides the rows in between), and the offset alone can be satisfied while
 * the jump is still animating.
 */
async function expectStepRow(page, selector, key, offset = 8, tol = 2) {
  const landed = await expectFrozen(
    page,
    () => topRow(page, selector).then((row) => (row && row.key === key ? row.top : null)),
    offset,
    tol,
  );
  expect(landed).not.toBeNull();
  return topRow(page, selector);
}

/** Inject a live repaint (a full re-render of the scroller's children) through the phone test hook. */
function injectRepaint(page, sessionId, tag) {
  return page.evaluate(({ id, text }) => {
    window.__CTM_MOBILE_TEST__.handleWsMessage({ type: 'memda-transcript-append', id, recordType: 'memda_part', partType: 'thinking', text });
  }, { id: sessionId, text: tag });
}


module.exports = {
  SHOTS_DIR, VIEWPORT, SCROLLER_POINT,
  SESSION_LONG, SESSION_SHORT, SESSION_FULLLOG, SESSION_CARD,
  T0, json, card, transcript, olderMessages, routePhone, openTranscript, scrollerState,
  frame, wheel, touchDrag, idleOut,
  installScrollTopSpy, moduleWrites, installScrollToSpy, scrollToCalls, tapJump, toBottom, parkAtBottom,
  nav, navBtn, rectOf, intersects,
  STEPS_SHOTS_DIR, FULLLOG_PROMPT_ROWS, CONVO_PROMPT_ROWS,
  longCardTranscript, longTurn, showLessBtn, expandLongCard,
  topOffsetOf, scrollToTopOffset, bottomGapOf, cardMetrics, scrollInsideCard,
  topRow, expectedStepKey,
  expectFrozen, expectStepRow, injectRepaint,
};
