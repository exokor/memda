// @ts-check
//
// Prove IN REAL CHROMIUM that a
// HIDDEN page cannot accumulate unbounded animation-frame callbacks from the tab bar, and keep it
// that way.
//
// Background: `scheduleTabNavigationRefresh()` (public/index.html) used to queue ONE
// `requestAnimationFrame` per `renderTabs` call. A hidden page never runs frames, so every callback
// piled up and ran in a single 2-31s frame on wake. The coalescing fix keeps ONE pending slot; these
// two cases are the browser-side proof, and the unit tests in tests/stream-chrome-coalescing.test.js
// are the node-side proof.
//
// Automation cannot make a page genuinely hidden, so this spec uses a SPEC-EQUIVALENT HOLD QUEUE.
// HTML's "run the animation frame callbacks" takes a snapshot of the callback keys and removes each
// entry BEFORE invoking it; the stub rAF below holds callbacks instead of running them and
// `__flushHeld()` performs exactly that snapshot-then-invoke in one task. That is what a wake-up
// frame does in the browser.
//
// The stub MUST be installed with `page.addInitScript(...)` BEFORE `page.goto`: public/index.html
// loads js/core/raf-hidden-accounting.js before any app script and wraps whatever
// `window.requestAnimationFrame` exists at that moment, so the stub has to be the thing it wraps for
// the page's own accounting (`window.__ctmRafHidden`) to count the held calls too.
//
// The same proof applies to the PER-TERMINAL scroll-overlay refresh. Each terminal's `term.onScroll`
// handler (public/index.html) used to call `requestAnimationFrame(refreshScrollOverlays)` on every
// scroll event -- 815 queued callbacks ran in one 8.7 s frame on the primary on. It now
// calls `_requestTerminalScrollOverlayRefresh(id, writer, current)`, which keeps ONE pending callback
// per terminal in `writer._scrollOverlayRaf`. This test scrolls a REAL terminal 300 times while the page
// believes it is hidden and asserts the hold queue contains exactly one overlay callback (the callback
// is a named function expression, so the queue's own source text identifies it).
//
// Nothing here reaches the primary: the Playwright globalSetup leases an isolated dev server port.

const { test, expect } = require('@playwright/test');
const {
  openCTM,
  installRenderIsolation,
  createSession,
  sendInput,
  waitForTerminalActivationSettled,
  waitForTerminalOutput,
} = require('../helpers/terminal-helpers');
const fs = require('fs');

// A real interactive shell: zsh where it exists (macOS), else bash. A default Ubuntu host has no /bin/zsh,
// so a hard-coded one made the session die and every sendInput report route_unavailable (a
// portability fix).
const INTERACTIVE_SHELL = fs.existsSync('/bin/zsh') ? '/bin/zsh' : '/bin/bash';
const { buildStorm } = require('../fixtures/hidden-storm');

installRenderIsolation(test);

// Sessions seeded into the tab strip. 75 is "far past the overflow threshold": the strip is wide
// enough to overflow at 1440px, which is what makes the backlog expensive.
const STORM_SESSIONS = 75;
// Tab renders per case (the storm the hidden page must survive).
const STORM_RENDERS = 500;
// Scroll events fired at a real terminal. One overlay refresh is queued per event on the
// pre-fix client, so this is also the size of the backlog guarded against.
const SCROLL_OVERLAY_STORM_SCROLLS = 300;
// How long to let deferred render work land: renderTabs(true) coalesces through a 100ms setTimeout,
// and the session-status handlers schedule their own reconcile timers.
const DEFERRED_SETTLE_MS = 500;
// Codex sessions and status rounds (rounds are spaced past the 60 ms reconcile debounce).
const CODEX_STORM_SESSIONS = 8;
const CODEX_STORM_ROUNDS = 50;

/**
 * Init-script hold-queue rAF + fake visibility. Runs before every page script.
 * Mirrors HTML's "run the animation frame callbacks": snapshot the keys, remove each entry BEFORE
 * invoking it.
 */
function installHoldQueueRaf() {
  window.__held = [];
  window.__holdRaf = false;
  window.__fakeHidden = false;
  const real = window.requestAnimationFrame.bind(window);
  window.__realRaf = real;
  window.requestAnimationFrame = (cb) => {
    if (!window.__holdRaf) return real(cb);
    window.__held.push(cb);
    return window.__held.length;
  };
  // `document.hidden` is a prototype getter; an own accessor on the instance overrides it for every
  // reader (`scheduleTabNavigationRefresh`'s counter and raf-hidden-accounting's `isHidden`).
  Object.defineProperty(document, 'hidden', { configurable: true, get: () => window.__fakeHidden });
  window.__flushHeld = () => {
    const t0 = performance.now();
    const batch = window.__held.splice(0);
    for (const cb of batch) cb(performance.now());
    return { ran: batch.length, ms: performance.now() - t0 };
  };
  window.__heldTabNavCallbacks = () => window.__held.filter(cb => String(cb).includes('updateTabNavigationState'));
  // The per-terminal scroll-overlay refresh. Both the coalesced callback
  // (`function refreshScrollOverlays() { ... _updateTerminalCurrentPromptChip(id); }`) and the
  // pre-fix per-event closure contain `_updateTerminalCurrentPromptChip`, so one filter counts the
  // backlog in either client.
  window.__heldOverlayCallbacks = () => window.__held.filter(cb => String(cb).includes('_updateTerminalCurrentPromptChip'));
}

/** Seed `count` sessions into the tab strip (same shape the overflow/tab specs use). */
async function seedSessions(page, count) {
  return page.evaluate((sessionCount) => {
    const ids = [];
    const terminalArea = document.getElementById('terminal-area');
    for (let i = 0; i < sessionCount; i++) {
      const id = `hidden-storm-${i}`;
      let container = document.getElementById(`term-${id}`);
      if (!container) {
        container = document.createElement('div');
        container.id = `term-${id}`;
        terminalArea.appendChild(container);
      }
      state.sessions.set(id, {
        meta: {
          id,
          label: `storm session ${String(i + 1).padStart(3, '0')}`,
          branch: '',
          cmd: '/bin/zsh',
          cwd: '/tmp/hidden-render-storm',
          createdAt: Date.now(),
          lastActivity: Date.now(),
        },
        container,
      });
      if (!state.tabOrder.includes(id)) state.tabOrder.push(id);
      ids.push(id);
    }
    state.activeTab = ids[0];
    return ids;
  }, count);
}

test.describe('Hidden render storm (tab-bar rAF backlog)', () => {
  test.beforeEach(async ({ page }) => {
    await page.addInitScript(installHoldQueueRaf);
  });

  test('500 hidden tab renders hold exactly one tab-nav rAF callback and flush as one frame', async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await openCTM(page);
    const ids = await seedSessions(page, STORM_SESSIONS);
    expect(ids.length).toBe(STORM_SESSIONS);
    // Seeding renders the tab bar too. scheduleTabNavigationRefresh() calls requestAnimationFrame only
    // when no tab-nav frame is pending (index.html `_tabNavRefreshPending`), so a frame still pending
    // from the seed would absorb the whole storm with ZERO hidden rAF calls (observed in a deflake run:
    // 8/10, both failures hiddenCalls 0 with requests 500). Start the episode once that frame has run.
    await page.waitForFunction(() => _tabNavRefreshPending === null);

    const observed = await page.evaluate(async ({ sessionIds, renders }) => {
      // The waitForFunction above resolves in its own turn and this evaluate starts in a LATER one, so
      // anything that calls scheduleTabNavigationRefresh() in between (a status poll's renderTabs, the
      // seed's own coalesced renderTabs) re-arms the ONE pending slot (index.html:28531) -- and that
      // pending REAL frame then absorbs the whole storm: requests 500, hiddenCalls 0. A prior release
      // run failed at :202 exactly this way (its trace's only console line is a 413 ms main-thread
      // block), and the deflake this guard came from saw the same 0-call failure 2/10.
      // Re-check for a free slot inside THIS turn, on the page's own real rAF, so the episode below
      // starts with the slot provably empty and no other task can slip a pending frame in behind it.
      await new Promise((resolve) => {
        const wait = () => { if (_tabNavRefreshPending === null) resolve(); else window.__realRaf(wait); };
        wait();
      });

      // A fresh measurement episode on both counters, then hide + hold.
      window._tabNavStatsReset();
      window.__ctmRafHidden.beginEpisode();
      window.__fakeHidden = true;
      window.__holdRaf = true;

      for (let i = 0; i < renders; i++) {
        // A label change is structural: renderTabs(true) cannot take its hash early-return, so
        // every iteration really reaches scheduleTabNavigationRefresh().
        const session = state.sessions.get(sessionIds[i % sessionIds.length]);
        session.meta.label = `storm render ${String(i).padStart(3, '0')}`;
        renderTabs(true);
      }

      const statsDuringHidden = window._tabNavStatsSnapshot();
      const rafSnapshot = window.__ctmRafHidden.snapshot();
      const heldTabNav = window.__heldTabNavCallbacks();
      const heldTotal = window.__held.length;

      // Wake: the page becomes visible and the one queued frame runs (spec "run the animation frame
      // callbacks": snapshot of the keys, each entry removed before invocation).
      window.__fakeHidden = false;
      const flush = window.__flushHeld();
      const statsAfterFlush = window._tabNavStatsSnapshot();
      const heldTabNavAfter = window.__heldTabNavCallbacks().length;
      const heldTotalAfter = window.__held.length;

      return {
        statsDuringHidden,
        rafSnapshot,
        heldTabNav: heldTabNav.length,
        heldTabNavSites: heldTabNav.map(cb => String(cb).slice(0, 200)),
        heldTotal,
        flush,
        statsAfterFlush,
        heldTabNavAfter,
        heldTotalAfter,
      };
    }, { sessionIds: ids, renders: STORM_RENDERS });

    // The storm really reached the scheduler — otherwise the whole case is vacuous.
    expect(
      observed.statsDuringHidden.requests,
      `storm requests (expected >= 100): ${JSON.stringify(observed)}`,
    ).toBeGreaterThanOrEqual(100);
    expect(
      observed.statsDuringHidden.requestsHidden,
      `requests made while hidden (expected to equal requests): ${JSON.stringify(observed.statsDuringHidden)}`,
    ).toBe(observed.statsDuringHidden.requests);
    // The page's own rAF accounting saw the storm: N requests, ONE call. (The counter counts CALLS
    // to requestAnimationFrame, not requests — one call for 500 renders is the coalescing itself.)
    expect(observed.rafSnapshot.hiddenCalls).toBeGreaterThanOrEqual(1);
    expect(observed.rafSnapshot.calls).toBe(observed.rafSnapshot.hiddenCalls);

    // The backlog: exactly ONE held tab-nav callback for 500 renders.
    expect(observed.heldTabNav, `held tab-nav callbacks: ${JSON.stringify(observed.heldTabNavSites)}`).toBe(1);

    // The wake frame: it ran exactly once (one coalesced run, not one per render).
    expect(observed.flush.ran).toBeGreaterThanOrEqual(1);
    expect(observed.statsAfterFlush.runs).toBe(1);
    expect(observed.heldTabNavAfter).toBe(0);
    expect(observed.heldTotalAfter).toBe(0);

    console.log(`[hidden-render-storm held-tab] requests=${observed.statsDuringHidden.requests}`
      + ` requestsHidden=${observed.statsDuringHidden.requestsHidden}`
      + ` heldTabNav=${observed.heldTabNav} heldTotal=${observed.heldTotal}`
      + ` ran=${observed.flush.ran} runs=${observed.statsAfterFlush.runs}`
      + ` runMs=${observed.statsAfterFlush.runMsSum}`
      + ` rafHidden=${JSON.stringify(observed.rafSnapshot)}`);
  });

  test('the non-output WebSocket storm holds at most one tab-nav rAF callback while hidden', async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await openCTM(page);
    const ids = await seedSessions(page, STORM_SESSIONS);
    const storm = buildStorm(ids);
    expect(storm.length).toBeGreaterThanOrEqual(500);

    const observed = await page.evaluate(async ({ messages, settleMs }) => {
      window._tabNavStatsReset();
      window.__ctmRafHidden.beginEpisode();
      window.__fakeHidden = true;
      window.__holdRaf = true;

      // The page's REAL receive path (public/index.html ws.onmessage: JSON.parse + dispatch). A
      // handler that throws is caught and logged by onmessage, so the storm cannot abort the case.
      const socket = window._ctmState.ws;
      const socketOwnsMessages = typeof socket?.onmessage === 'function';
      let dispatched = 0;
      for (const message of messages) {
        socket.onmessage({ data: JSON.stringify(message) });
        dispatched += 1;
      }

      // Let the deferred render paths land: the 100ms renderTabs coalescer and the status handlers'
      // own reconcile timers all run while the hold queue is still armed.
      await new Promise(resolve => setTimeout(resolve, settleMs));

      const statsDuringHidden = window._tabNavStatsSnapshot();
      const rafSnapshot = window.__ctmRafHidden.snapshot();
      const heldTabNav = window.__heldTabNavCallbacks();
      const heldTotal = window.__held.length;

      window.__fakeHidden = false;
      const flush = window.__flushHeld();
      const statsAfterFlush = window._tabNavStatsSnapshot();
      const heldTabNavAfter = window.__heldTabNavCallbacks().length;

      return {
        socketOwnsMessages,
        dispatched,
        statsDuringHidden,
        rafSnapshot,
        heldTabNav: heldTabNav.length,
        heldTabNavSites: heldTabNav.map(cb => String(cb).slice(0, 200)),
        heldTotal,
        flush,
        statsAfterFlush,
        heldTabNavAfter,
      };
    }, { messages: storm, settleMs: DEFERRED_SETTLE_MS });

    // Non-vacuity: the messages reached a live, owned socket, and the storm really asked for frames
    // while the page believed it was hidden.
    expect(observed.socketOwnsMessages, 'the page socket must have a receive handler').toBe(true);
    expect(observed.dispatched).toBe(storm.length);
    expect(
      observed.rafSnapshot.hiddenCalls,
      `storm produced no hidden rAF calls at all: ${JSON.stringify(observed)}`,
    ).toBeGreaterThanOrEqual(1);
    expect(
      observed.statsDuringHidden.requests,
      `storm produced no tab-nav request at all: ${JSON.stringify(observed.statsDuringHidden)}`,
    ).toBeGreaterThanOrEqual(1);

    // THE invariant: whatever the storm's per-site queuing, the tab-nav call site holds at most one.
    expect(observed.heldTabNav, `held tab-nav callbacks: ${JSON.stringify(observed.heldTabNavSites)}`).toBeLessThanOrEqual(1);

    // Evidence for the open question: which rAF sites queue while hidden, and how many.
    // `rafHidden.sites` is the per-site table ([file:line, count], from the page's own accounting
    // module) — read it, do not assert it: the bound is unknown by design.
    const evidence = {
      case: 'raf-hidden',
      stormMessages: storm.length,
      requests: observed.statsDuringHidden.requests,
      requestsHidden: observed.statsDuringHidden.requestsHidden,
      heldTotal: observed.heldTotal,
      heldTabNav: observed.heldTabNav,
      rAFSites: observed.rafSnapshot.sites,
      flush: observed.flush,
      runsAfterFlush: observed.statsAfterFlush.runs,
      heldTabNavAfterFlush: observed.heldTabNavAfter,
      rafHidden: observed.rafSnapshot,
    };
    test.info().annotations.push({ type: 'rafHidden', description: JSON.stringify(observed.rafSnapshot) });
    test.info().annotations.push({ type: 'stormCounts', description: JSON.stringify({
      requests: evidence.requests,
      requestsHidden: evidence.requestsHidden,
      heldTotal: evidence.heldTotal,
      heldTabNav: evidence.heldTabNav,
    }) });
    await test.info().attach('hidden-render-storm-t4.json', {
      body: JSON.stringify(evidence, null, 2),
      contentType: 'application/json',
    });

    console.log(`[hidden-render-storm raf-hidden] messages=${evidence.stormMessages}`
      + ` requests=${evidence.requests} requestsHidden=${evidence.requestsHidden}`
      + ` heldTabNav=${evidence.heldTabNav} heldTotal=${evidence.heldTotal}`
      + ` ran=${evidence.flush.ran} runs=${evidence.runsAfterFlush}`);
    console.log('[hidden-render-storm raf-hidden] held rAF callbacks by site ([file:line, count]): '
      + JSON.stringify(evidence.rAFSites));
    console.log('[hidden-render-storm raf-hidden] accounting: '
      + JSON.stringify(evidence.rafHidden));
  });

  test('a real terminal scrolled 300 times while hidden holds exactly one overlay rAF callback', async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await openCTM(page);
    // ONE real session: a real PTY, a real xterm 6 Terminal, its real `term.onScroll` handler and its
    // real writer. installRenderIsolation's afterEach kills it (createSession registers it).
    const sessionId = await createSession(page, INTERACTIVE_SHELL);
    await waitForTerminalActivationSettled(page, sessionId);

    // Scrollback from the real PTY, not a client-only write: the storm below needs >= 300 rows of
    // travel above the viewport. `scrollLines(1)` stops firing scroll events once the viewport reaches
    // the bottom, so a short buffer would silently shrink the storm to a handful of events.
    expect(await sendInput(page, 'for i in $(seq 1 400); do echo "storm line $i"; done\n')).toBe(true);
    await waitForTerminalOutput(page, 'storm line 400', { sessionId });
    const baseY = await page.evaluate((id) => (
      Number(window._ctmState.sessions.get(id)?.term?.buffer?.active?.baseY || 0)
    ), sessionId);
    expect(
      baseY,
      `scrollback rows above the viewport (the storm needs >= ${SCROLL_OVERLAY_STORM_SCROLLS}): ${baseY}`,
    ).toBeGreaterThanOrEqual(300);

    const observed = await page.evaluate(async ({ id, scrolls }) => {
      window.__ctmRafHidden.beginEpisode();
      window.__fakeHidden = true;
      window.__holdRaf = true;

      const s = state.sessions.get(id);
      // The storm is a USER scroll. Clear any programmatic-scroll grace left over from the output that
      // filled the scrollback, so every event below really takes the user path and bumps `_scrollSeq`
      // (otherwise the handler takes its programmatic branch and the non-vacuity counter stays 0).
      s.writer._programmaticScrollUntil = 0;
      s.writer._programmaticScrollDepth = 0;

      // `_scrollSeq` is monotonic for the life of the terminal (the output that filled the scrollback
      // bumped it too), so the storm's own contribution is the delta, not the absolute value.
      const seqBefore = Number(s.writer._scrollSeq || 0);
      s.term.scrollToTop();
      // xterm fires onScroll synchronously per viewport move (Viewport -> Scrollable.onScroll ->
      // terminal onScroll). The real frame below (bypassing the hold queue) is a delivery fence, so the
      // count cannot depend on that being true of every xterm version.
      for (let i = 0; i < scrolls; i++) s.term.scrollLines(1);
      await new Promise((resolve) => window.__realRaf(() => resolve()));

      const heldOverlaySites = window.__heldOverlayCallbacks().map(cb => String(cb).slice(0, 200));
      const heldOverlay = heldOverlaySites.length;
      const heldTotal = window.__held.length;
      const scrollSeq = s.writer._scrollSeq;
      const scrollSeqDelta = Number(scrollSeq || 0) - seqBefore;
      const slot = s.writer._scrollOverlayRaf;

      window.__fakeHidden = false;
      const flush = window.__flushHeld();
      const heldOverlayAfter = window.__heldOverlayCallbacks().length;
      const slotAfter = s.writer._scrollOverlayRaf;

      return {
        heldOverlay,
        heldOverlaySites,
        heldTotal,
        scrollSeq,
        scrollSeqDelta,
        slot,
        flush,
        heldOverlayAfter,
        slotAfter,
        rafSnapshot: window.__ctmRafHidden.snapshot(),
      };
    }, { id: sessionId, scrolls: SCROLL_OVERLAY_STORM_SCROLLS });

    // Non-vacuity: the storm really reached the handler, per event, and the page's own rAF accounting
    // saw it happen while the page believed it was hidden.
    expect(
      observed.scrollSeq,
      `user-path scroll events (expected >= 100): ${JSON.stringify(observed)}`,
    ).toBeGreaterThanOrEqual(100);
    expect(
      observed.scrollSeqDelta,
      `user-path scroll events caused BY the storm (expected >= 100): ${JSON.stringify(observed)}`,
    ).toBeGreaterThanOrEqual(100);
    expect(observed.rafSnapshot.hiddenCalls).toBeGreaterThanOrEqual(1);

    // THE invariant: 300 scroll events, ONE pending overlay refresh for this terminal.
    expect(
      observed.heldOverlay,
      `held overlay callbacks: ${JSON.stringify(observed.heldOverlaySites)}`,
    ).toBe(1);
    expect(observed.slot).toBeGreaterThan(0);

    // The wake frame: the one queued refresh ran and released the slot.
    expect(observed.flush.ran).toBeGreaterThanOrEqual(1);
    expect(observed.heldOverlayAfter).toBe(0);
    expect(observed.slotAfter).toBe(0);

    console.log(`[hidden-render-storm overlay-scroll] scrolls=${SCROLL_OVERLAY_STORM_SCROLLS}`
      + ` baseY=${baseY} scrollSeq=${observed.scrollSeq} scrollSeqDelta=${observed.scrollSeqDelta}`
      + ` heldOverlay=${observed.heldOverlay} heldTotal=${observed.heldTotal}`
      + ` slot=${observed.slot} ran=${observed.flush.ran} flushMs=${observed.flush.ms}`
      + ` heldOverlayAfter=${observed.heldOverlayAfter} slotAfter=${observed.slotAfter}`
      + ` rafHidden=${JSON.stringify(observed.rafSnapshot)}`);
  });

  // Idle-wake hidden-driver rAF burn-down: `_scheduleCodexTransientStatusReconcile`
  // used to queue a nested requestAnimationFrame pair from every debounced timer fire. 8 Codex
  // sessions x 50 status rounds therefore held 400 callbacks on a hidden page. It now uses one
  // `requestOwnerFrame` slot per session.
  //
  // The fixture's codex-ness is CLIENT-ONLY: `createSession()` makes a real shell session and this
  // spec then overwrites `meta.agentType = 'codex'` so the Codex reconcile path runs at all. The page
  // re-hydrates `session.meta` from the server row whenever a `sessions` / `sessions-delta` list frame
  // lands (`existing.meta = isMemdaSession ? _clientMemdaSessionMeta(sess) : { ...sess }`,
  // public/index.html onSessionsList), and the dev server's row for a plain zsh/bash session carries
  // agentType 'shell' -- so ONE such frame landing after the injection silently revokes the fixture and
  // `_scheduleCodexTransientStatusReconcile` early-returns at public/js/terminal/runtime-11.js:663
  // without arming its 60 ms debounce timer. That is why the old `reconcileTimers >= 0.9 * 400`
  // precondition was load-sensitive (the arm count varies run to run under the storm). It is not a
  // product defect -- on a real Codex session the server row carries agentType 'codex' itself -- but
  // the injection has to survive the storm, so the storm re-pins it (see `pinClientCodex` below).
  test('a Codex status storm across 8 sessions holds at most one reconcile rAF callback per session while hidden', async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await openCTM(page);
    const ids = [];
    for (let i = 0; i < CODEX_STORM_SESSIONS; i++) {
      const id = await createSession(page, INTERACTIVE_SHELL);
      await waitForTerminalActivationSettled(page, id);
      ids.push(id);
    }
    await page.evaluate((list) => {
      for (const id of list) state.sessions.get(id).meta.agentType = 'codex';
    }, ids);

    const observed = await page.evaluate(async ({ list, rounds, intervalMs }) => {
      // Count the debounce timers the reconcile scheduler really arms (60 ms default delay).
      let reconcileTimers = 0;
      const realSetTimeout = window.setTimeout.bind(window);
      window.setTimeout = function countingSetTimeout(fn, ms, ...rest) {
        if (ms === 60 && String(fn).includes('_codexTransientStatusReconcileTimer')) reconcileTimers += 1;
        return realSetTimeout(fn, ms, ...rest);
      };
      window.__ctmRafHidden.beginEpisode();
      window.__fakeHidden = true;
      window.__holdRaf = true;

      // Re-pin the fixture's client-only codex-ness (see the comment above). Called at the top of
      // every round, i.e. inside the same task as that round's dispatches, so a server list frame can
      // only ever revoke it for the gap between rounds -- never mid-round. The arm count below is then
      // the storm's own event count: one debounce timer per delivered row.
      const pinClientCodex = () => {
        for (const id of list) {
          const s = state.sessions.get(id);
          if (s && s.meta) s.meta.agentType = 'codex';
        }
      };

      const socket = window._ctmState.ws;
      const socketOwnsMessages = typeof socket?.onmessage === 'function';
      let dispatched = 0;
      // Verdict stamps start ahead of the live server's own heartbeats so the page keeps accepting
      // every storm row (applyStatusRow drops a row older than the stored verdict).
      let stamp = Date.now() + 3600000;
      for (let round = 0; round < rounds; round++) {
        pinClientCodex();
        for (const id of list) {
          stamp += 1;
          socket.onmessage({ data: JSON.stringify({
            type: 'session-activity',
            serverNow: stamp,
            sessions: [{ id, ts: stamp, status: 'idle', statusTimestamp: stamp }],
          }) });
          dispatched += 1;
        }
        await new Promise(resolve => realSetTimeout(resolve, intervalMs));
      }
      await new Promise(resolve => realSetTimeout(resolve, intervalMs));
      window.setTimeout = realSetTimeout;

      // Pre-fix each timer fire queued an anonymous nested closure naming _reconcileCodexTransientStatusRows.
      // Post-fix the only held frames are requestOwnerFrame's own outer callbacks (core/frame-slot.js),
      // one per pending slot, so count those through the sessions' slot fields.
      const isLegacyReconcile = cb => String(cb).includes('_reconcileCodexTransientStatusRows');
      const pendingSlots = () => list.filter(id => state.sessions.get(id)._codexTransientStatusReconcileRaf).length;
      const heldOwnerFrames = window.__held.filter(cb => String(cb).includes('ownerFrameOuter')).length;
      const heldLegacy = window.__held.filter(isLegacyReconcile).length;
      const slotsPending = pendingSlots();
      const heldReconcile = heldLegacy + slotsPending;
      const heldTotal = window.__held.length;
      const heldTabNav = window.__heldTabNavCallbacks().length;
      const rafSnapshot = window.__ctmRafHidden.snapshot();

      window.__fakeHidden = false;
      const flush1 = window.__flushHeld();
      const flush2 = window.__flushHeld();
      return {
        socketOwnsMessages, dispatched, reconcileTimers, heldReconcile, heldLegacy, slotsPending,
        heldOwnerFrames, heldTotal, heldTabNav, rafSnapshot, flush1, flush2,
        heldReconcileAfter: window.__held.filter(isLegacyReconcile).length + pendingSlots(),
      };
    }, { list: ids, rounds: CODEX_STORM_ROUNDS, intervalMs: 75 });

    expect(observed.socketOwnsMessages).toBe(true);
    expect(observed.dispatched).toBe(CODEX_STORM_SESSIONS * CODEX_STORM_ROUNDS);
    expect(observed.dispatched).toBe(400);
    // Non-vacuity: the debounce timers really fired through the storm. With the fixture pinned per
    // round this is the storm's own event count -- one arm per delivered row -- so the bound is the
    // full storm rather than a 90% timing tolerance (see the comment above: a mid-storm list frame
    // used to revoke the codex-ness and silently drop the rest of the arms).
    expect(
      observed.reconcileTimers,
      `reconcile timers armed by the storm: ${JSON.stringify(observed)}`,
    ).toBeGreaterThanOrEqual(CODEX_STORM_SESSIONS * CODEX_STORM_ROUNDS);
    expect(observed.rafSnapshot.hiddenCalls).toBeGreaterThanOrEqual(1);

    // THE invariant: one reconcile callback per session, not one per timer fire.
    expect(observed.heldReconcile, `held reconcile callbacks: ${JSON.stringify(observed)}`)
      .toBeLessThanOrEqual(CODEX_STORM_SESSIONS);
    // Every held two-frame owner slot on the page: at most one per session for the reconcile, plus
    // one for the programmatic-scroll release slot owned by the writer -- the measured
    // bound is 8 owners + 1.
    expect(observed.heldOwnerFrames, `held owner frames: ${JSON.stringify(observed)}`)
      .toBeLessThanOrEqual(CODEX_STORM_SESSIONS + 1);
    // Wake: the outer frames run, queue the inner frames; the second flush drains them.
    expect(observed.flush1.ran).toBeGreaterThanOrEqual(1);
    expect(observed.heldReconcileAfter).toBe(0);

    console.log(`[hidden-render-storm reconcile] dispatched=${observed.dispatched}`
      + ` reconcileTimers=${observed.reconcileTimers} heldReconcile=${observed.heldReconcile}`
      + ` heldOwnerFrames=${observed.heldOwnerFrames} slotsPending=${observed.slotsPending} heldTotal=${observed.heldTotal} heldTabNav=${observed.heldTabNav}`
      + ` flush1=${JSON.stringify(observed.flush1)} flush2=${JSON.stringify(observed.flush2)}`
      + ` heldReconcileAfter=${observed.heldReconcileAfter}`);
  });
  // The 14 bare `requestAnimationFrame(() => _alignXtermHelperTextareaToViewport(s))`
  // sites are now one `_requestHelperTextareaAlign(s)` slot per session. Drive path used: the REAL
  // `_scheduleCodexNativeComposerMaintenance` (runtime-10.js, the global the writer-health /
  // output-idle / ensure-bottom callers invoke) on a real terminal marked Codex, with a native-command
  // draft (`/model`) and no terminal focus, which takes the synchronous "draft active" branch that
  // used to queue a bare align frame per call.
  test('500 Codex composer-maintenance calls while hidden hold at most one helper-textarea align rAF callback', async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await openCTM(page);
    const sessionId = await createSession(page, INTERACTIVE_SHELL);
    await waitForTerminalActivationSettled(page, sessionId);
    await page.evaluate((id) => { state.sessions.get(id).meta.agentType = 'codex'; }, sessionId);

    const observed = await page.evaluate(async ({ id, calls }) => {
      const s = state.sessions.get(id);
      if (document.activeElement && document.activeElement.blur) document.activeElement.blur();
      s._terminalInputDraft = { text: '/model' };
      s._codexNativeComposerProviderNavigationActive = false;
      // Pin the drive path: the two other `true` returns of the scheduler (an away-wake in
      // progress, or the synthetic-maintenance block once a content-v2 state-sync frame has
      // landed for this session) never request an align, and which one the page is in at this
      // instant depends on server timing. Clear both so every call takes the draft-align branch.
      window.__ctmAwayWakeActive = false;
      s._stateSyncFrameContentV2 = false;
      s._exited = false;
      s._codexNativeComposerMaintenanceBlockedReason = '';
      // Drain the REAL frame queue before arming the hold: an align slot already pending on a real
      // frame (activation settle) would absorb all 500 requests and then run -- and clear the slot
      // field -- before the assertion, reading as "nothing held".
      await new Promise((resolve) => window.__realRaf(() => window.__realRaf(() => resolve())));
      window.__ctmRafHidden.beginEpisode();
      window.__fakeHidden = true;
      window.__holdRaf = true;
      window.__held.length = 0;
      let returnedTrue = 0;
      for (let i = 0; i < calls; i++) {
        if (window._scheduleCodexNativeComposerMaintenance(s, 'storm-' + i)) returnedTrue += 1;
      }
      await new Promise((resolve) => window.__realRaf(() => resolve()));
      // The slot's held callback is the primitive's generic `ownerFrameRun`, so count it through the
      // session's slot field; pre-fix bare closures are counted by their source text.
      const isAlign = (cb) => String(cb).includes('alignHelperTextarea') || String(cb).includes('_alignXtermHelperTextareaToViewport');
      const heldAlign = window.__held.filter(isAlign).length + (s._helperTextareaAlignRaf ? 1 : 0);
      const heldTotal = window.__held.length;
      const heldSites = window.__held.map(cb => String(cb).slice(0, 90));
      window.__fakeHidden = false;
      const flush = window.__flushHeld();
      return {
        heldSites, returnedTrue, heldAlign, heldTotal, flush, heldAfter: window.__held.length,
        blockedReason: s._codexNativeComposerMaintenanceBlockedReason || '',
        awayWake: !!window.__ctmAwayWakeActive,
      };
    }, { id: sessionId, calls: 500 });

    // Non-vacuity: the maintenance path really took the align branch on every call.
    expect(observed.returnedTrue, JSON.stringify(observed)).toBe(500);
    expect(observed.blockedReason, JSON.stringify(observed)).toBe('');
    expect(observed.awayWake, JSON.stringify(observed)).toBe(false);
    expect(observed.heldAlign, JSON.stringify(observed)).toBeLessThanOrEqual(1);
    expect(observed.heldAlign, JSON.stringify(observed)).toBeGreaterThanOrEqual(1);
    // Total held is a small constant (one slot/singleton per other site: affordance, perf check,
    // owner-frame outer, batch runner, ...), never proportional to the 500 calls. Observed 4-6.
    expect(observed.heldTotal, JSON.stringify(observed)).toBeLessThanOrEqual(10);
    expect(observed.flush.ran).toBeGreaterThanOrEqual(1);
    console.log(`[hidden-render-storm align-flush] calls=500 returnedTrue=${observed.returnedTrue}`
      + ` heldAlign=${observed.heldAlign} heldTotal=${observed.heldTotal}`
      + ` flush=${JSON.stringify(observed.flush)} heldAfter=${observed.heldAfter}`);
  });
  // The tab
  // bar's coalesced wake frame. `updateTabTitleTooltips` used to interleave a class write with a
  // geometry read PER TAB — one forced synchronous layout each (a single wake frame paid
  // one forced layout per tab). It now writes,
  // then reads, then writes. This case renders 75 tabs on the real page, runs BOTH bodies over that
  // DOM, and measures `updateTabNavigationState()` — the call the wake frame makes — unthrottled and
  // under CDP CPU throttling 6x, plus the forced-layout count each body costs (CDP
  // `Performance.getMetrics` LayoutCount). Nothing here reaches the primary: the render suite leases
  // its own dev server.
  //
  // Ratio note (the target is "new <= old / 5"): the MEASURED wall-time ratio is only ~2.8-2.9x,
  // because with the per-tab forced layout gone, a run's fixed JS cost (~0.6 ms: one
  // querySelectorAll, 75 object literals, closest()/`:scope` lookups, four loops) dominates its
  // ~0.05 ms/layout saving -- and it is clock-dependent either way (AGENTS.md: "gate tests must not
  // assert real elapsed-time performance"). No wall-time budget is asserted here. The 5x claim is
  // carried by the 75-tab case (75 -> 2 forced layouts for 75 tabs) and by the layout-count assertions below,
  // which measure the mechanism itself: 2 layouts per run vs 2 per badged tab. The wall times
  // printed below are recorded for the log only.
  //
  // The pre-split body, copied verbatim from `git show HEAD:packages/ctm/public/index.html`
  // (never a stash/checkout) and installed as a second binding on the page.
  const OLD_TITLE_SOURCE = `function updateTabTitleTooltips() {
  const labels = document.querySelectorAll('#tabbar-scroll .tab .tab-label');
  labels.forEach(label => {
    if (label.querySelector('input')) return;
    const tab = label.closest('.tab');
    if (tab) tab.classList.remove('tab-title-clipped');
    const fullTitle = (label.dataset.fullTitle || label.textContent || '').trim();
    if (!fullTitle) {
      label.removeAttribute('title');
      label.removeAttribute('aria-label');
      return;
    }
    let isClipped = label.scrollWidth > label.clientWidth + 1;
    if (isClipped && tab && tab.querySelector(':scope > .branch-badge, :scope > .machine-chip, :scope > .session-lifecycle-chip')) {
      tab.classList.add('tab-title-clipped');
      isClipped = label.scrollWidth > label.clientWidth + 1;
    }
    if (isClipped) {
      label.title = fullTitle;
      label.setAttribute('aria-label', fullTitle);
    } else {
      label.removeAttribute('title');
      label.removeAttribute('aria-label');
    }
  });
}`;

  test('a 75-tab run is one write phase, one read phase — constant forced layouts instead of two per badged tab, with identical title state on every tab', async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await openCTM(page);
    // seedSessions() plants client-only rows; onSessionsList (public/index.html) deletes every id
    // the server does not list. The server sends one more `sessions` frame ~400 ms after answering
    // this socket's `list` request (a coalesced broadcastSessionList, 200 ms timer), i.e. AFTER
    // server-ready and after openCTM resolves. Under a loaded commit gate it landed after the
    // seeding and emptied the strip before the layout measurement (`layoutsPerRun new=1 old=0`,
    // recalcs 0); alone it lands before. Seed only once the list stream has been quiet for 750 ms,
    // and prove below that the seeded rows survived the measurement window itself.
    await page.evaluate(() => {
      window.__lastSessionsFrameAt = performance.now();
      window._ws.addEventListener('message', (ev) => {
        // After the first full list the page is served `sessions-delta` frames —
        // both are session-list traffic, and this listener only needs the timestamp, never rows.
        try {
          const type = JSON.parse(ev.data).type;
          if (type === 'sessions' || type === 'sessions-delta') window.__lastSessionsFrameAt = performance.now();
        } catch {}
      });
    });
    await page.waitForFunction(() => performance.now() - window.__lastSessionsFrameAt > 750);
    const ids = await seedSessions(page, STORM_SESSIONS);
    expect(ids.length).toBe(STORM_SESSIONS);

    // Every third tab carries a branch chip: `.branch-badge` is what makes phase 3 exist (the
    // `tab-title-clipped` class hides the badge, so removing it can un-clip the label) and it is what
    // made the old body write *between* its reads.
    const rendered = await page.evaluate((sessionIds) => {
      sessionIds.forEach((id, index) => {
        state.sessions.get(id).meta.workspaceTracking = null;
        state.sessions.get(id).meta.branch = index % 3 === 0 ? 'feature/wake-run-cost' : '';
      });
      renderTabs(true);
      const labels = [...document.querySelectorAll('#tabbar-scroll .tab .tab-label')];
      return {
        labels: labels.length,
        clipped: labels.filter((label) => label.scrollWidth > label.clientWidth + 1).length,
        badges: document.querySelectorAll('#tabbar-scroll .tab > .branch-badge').length,
      };
    }, ids);
    expect(rendered.labels).toBeGreaterThanOrEqual(STORM_SESSIONS);
    expect(rendered.badges).toBeGreaterThan(0);
    expect(rendered.clipped).toBeGreaterThan(0);

    await page.evaluate((oldSource) => {
      window.__oldTitleFn = new Function(`${oldSource}\nreturn updateTabTitleTooltips;`)();
      window.__newTitleFn = updateTabTitleTooltips;
      window.__oldTitleCalls = 0;
      // The inline script's top-level `function updateTabTitleTooltips` is a plain global binding, so
      // swapping the property swaps what `updateTabNavigationState()` resolves (asserted below).
      window.__swapTitleFn = (useOld) => {
        window.updateTabTitleTooltips = useOld
          ? (...args) => { window.__oldTitleCalls += 1; return window.__oldTitleFn(...args); }
          : window.__newTitleFn;
      };
      window.__swapTitleFn(false);
      updateTabNavigationState(); // warm-up: the first run pays the render's own layout flush
    }, OLD_TITLE_SOURCE);

    const measure = () => page.evaluate(({ repeats }) => {
      const sampleRuns = (fn) => {
        const runs = [];
        for (let i = 0; i < repeats; i += 1) {
          const startedAt = performance.now();
          fn();
          runs.push(performance.now() - startedAt);
        }
        runs.sort((a, b) => a - b);
        return { min: runs[0], mid: runs[Math.floor(runs.length / 2)], max: runs[runs.length - 1] };
      };
      const readLabels = () => [...document.querySelectorAll('#tabbar-scroll .tab .tab-label')]
        .map((label) => [label.textContent, label.getAttribute('title') || '',
          label.getAttribute('aria-label') || '',
          label.closest('.tab').classList.contains('tab-title-clipped')]);

      const titleNew = sampleRuns(() => window.__newTitleFn());
      const titleOld = sampleRuns(() => window.__oldTitleFn());
      window.__newTitleFn();
      const labelsNew = readLabels();
      window.__oldTitleFn();
      const labelsOld = readLabels();
      window.__swapTitleFn(false);
      const navNew = sampleRuns(() => updateTabNavigationState());
      const callsBefore = window.__oldTitleCalls;
      window.__swapTitleFn(true);
      const navOld = sampleRuns(() => updateTabNavigationState());
      const oldCalls = window.__oldTitleCalls - callsBefore;
      window.__swapTitleFn(false);
      return { titleNew, titleOld, navNew, navOld, oldCalls, labelsNew, labelsOld };
    }, { repeats: 5 });

    const plain = await measure();
    const cdp = await page.context().newCDPSession(page);
    await cdp.send('Emulation.setCPUThrottlingRate', { rate: 6 });
    const slowed = await measure();
    await cdp.send('Emulation.setCPUThrottlingRate', { rate: 1 });

    // Forced layouts per run (the measured mechanism, not inferred). Only the 25 badged tabs
    // invalidate: the old body costs 2 layouts each (remove -> read, add -> read), the phased body
    // costs one for the whole strip plus one for the badged re-check.
    // Re-arm the chips (branch AND the workspace tracking that shadows it) right before the counter
    // measurement, so a late list frame shows up here as a named failure instead of `old=0`.
    const armBadges = (sessionIds) => page.evaluate((idsToArm) => {
      idsToArm.forEach((id, index) => {
        const session = state.sessions.get(id);
        if (!session) return;
        // activeSessionBranchBadge reads meta.workspaceTracking first and meta.branch only when
        // tracking is absent.
        session.meta.workspaceTracking = null;
        session.meta.branch = index % 3 === 0 ? 'feature/wake-run-cost' : '';
      });
      renderTabs(true);
      updateTabNavigationState();
      return document.querySelectorAll('#tabbar-scroll .tab > .branch-badge').length;
    }, sessionIds);
    expect(await armBadges(ids), 'the tab strip lost its seeded sessions before the layout measurement').toBe(rendered.badges);
    await cdp.send('Performance.enable');
    const perfCounters = async () => {
      const metrics = (await cdp.send('Performance.getMetrics')).metrics;
      const value = (name) => metrics.find((entry) => entry.name === name).value;
      return { layouts: value('LayoutCount'), recalcs: value('RecalcStyleCount') };
    };
    const countersBefore = await perfCounters();
    await page.evaluate(() => window.__newTitleFn());
    const countersAfterNew = await perfCounters();
    await page.evaluate(() => window.__oldTitleFn());
    const countersAfterOld = await perfCounters();
    const badgesAfterMeasure = await page.evaluate(() => document.querySelectorAll('#tabbar-scroll .tab > .branch-badge').length);
    expect(badgesAfterMeasure, 'a sessions frame rebuilt the tab strip inside the measurement window').toBe(rendered.badges);
    const layoutNew = countersAfterNew.layouts - countersBefore.layouts;
    const layoutOld = countersAfterOld.layouts - countersAfterNew.layouts;
    const recalcNew = countersAfterNew.recalcs - countersBefore.recalcs;
    const recalcOld = countersAfterOld.recalcs - countersAfterNew.recalcs;

    console.log(`[hidden-render-storm layout] labels=${rendered.labels} clipped=${rendered.clipped}`
      + ` badges=${rendered.badges} layoutsPerRun new=${layoutNew} old=${layoutOld}`
      + ` (recalcs new=${recalcNew} old=${recalcOld})`
      + ` | unthrottled titleNew=${JSON.stringify(plain.titleNew)} titleOld=${JSON.stringify(plain.titleOld)}`
      + ` navNew=${JSON.stringify(plain.navNew)} navOld=${JSON.stringify(plain.navOld)}`
      + ` | 6x titleNew=${JSON.stringify(slowed.titleNew)} titleOld=${JSON.stringify(slowed.titleOld)}`
      + ` navNew=${JSON.stringify(slowed.navNew)} navOld=${JSON.stringify(slowed.navOld)}`
      + ` oldCallsDuringNavOld=${slowed.oldCalls}`);

    // The unthrottled `runMsMax <= 60 ms` budget is deliberately NOT asserted: it bounds real
    // elapsed time on a shared host, which AGENTS.md forbids in a gate test. The contract is the
    // deterministic forced-layout counts and title-state parity below, never a clock.
    // The pre-split body really ran inside `updateTabNavigationState()`, so the comparison is not
    // vacuous (the swap redefines a global property the call site resolves at call time).
    expect(slowed.oldCalls).toBeGreaterThanOrEqual(1);
    // The mechanism: a constant number of forced layouts per run, vs 2 per badged tab. The count
    // is measured over a live page, so it carries incidental framework layout (the `full` project
    // lands 2-3, `smoke` 2); the 5x floor, the >= 20 and the one-per-badged-tab floor derived from
    // the rendered DOM are what the phase split buys (the pre-split body was >= 2 per badged tab, so
    // 25 badged tabs measured ~50).
    expect(layoutNew).toBeLessThanOrEqual(5);
    expect(layoutOld).toBeGreaterThanOrEqual(20);
    expect(layoutOld).toBeGreaterThanOrEqual(rendered.badges);
    expect(layoutOld).toBeGreaterThanOrEqual(layoutNew * 5);
    // Wall time -- unthrottled and at 6x -- is recorded (console line below) but never asserted, as a
    // ratio or as a budget: sub-millisecond numbers under a shared, loaded host are clock-dependent
    // (observed 2.4-3.9x new vs old); the layout-count assertions above are the deterministic proof
    // of the mechanism.
    // Same DOM, same inputs: both bodies leave identical title/aria-label/class state on every tab.
    expect(plain.labelsNew.length).toBe(rendered.labels);
    expect(plain.labelsOld).toEqual(plain.labelsNew);
    expect(slowed.labelsOld).toEqual(slowed.labelsNew);
  });
});
