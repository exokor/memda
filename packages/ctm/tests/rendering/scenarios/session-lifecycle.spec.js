// @ts-check
const { test, expect } = require('@playwright/test');
const { openCTM, installRenderIsolation } = require('../helpers/terminal-helpers');
installRenderIsolation(test);

test.describe('Session lifecycle controls', () => {
  test.beforeEach(async ({ page }, testInfo) => {
  // This case owns its pressure inputs: the host must not race lifecycle-pressure messages in here.
  if (testInfo.title.startsWith('shows actionable memory pressure')) {
    await page.routeWebSocket('**', (pageSocket) => {
      const server = pageSocket.connectToServer(); // both directions forward by default
      server.onMessage((raw) => {
        // Only JSON `lifecycle-pressure` frames are dropped; binary and malformed frames pass through.
        if (typeof raw === 'string') {
          let msg = null;
          try {
            msg = JSON.parse(raw);
          } catch (err) {
            msg = null; // non-JSON is NOT swallowed: it is forwarded below
          }
          if (msg && msg.type === 'lifecycle-pressure') return;
        }
        pageSocket.send(raw);
      });
    });
  }
  await openCTM(page);
});

  test('renders resource state, protects drafts, and transitions the parked resume surface', async ({ page }) => {
    const sid = 'lifecycle-render-session';
    await page.evaluate((id) => {
      const now = Date.now();
      const container = document.createElement('div');
      container.id = 'term-' + id;
      container.className = 'term-container active';
      container.dataset.sessionId = id;
      const cachedFrame = document.createElement('div');
      cachedFrame.className = 'cached-frame-sentinel';
      cachedFrame.textContent = 'cached terminal frame';
      container.appendChild(cachedFrame);
      document.getElementById('terminal-area').appendChild(container);
      state.sessions.set(id, {
        id,
        _id: id,
        meta: {
          id,
          label: 'lifecycle render',
          cmd: 'claude',
          createdAt: now - 60 * 60 * 1000,
          lastActivity: now - 42 * 60 * 1000,
          // sessionRecency reads lastAgentOutputAt; without it the chip falls back to createdAt (60 min -> "1h").
          lastAgentOutputAt: now - 42 * 60 * 1000,
          lastPtyActivity: now - 42 * 60 * 1000,
          lifecycleState: 'live',
          lifecyclePinned: false,
          idleMin: 42,
          rssMB: 512,
        },
        container,
        writer: { queue: '', followMode: true, _userScrollLocked: false },
        _serverLiveStatus: 'idle',
        _serverLiveStatusAt: now,
      });
      state.tabOrder = [id];
      state.activeTab = id;
      renderSessionList(true);
      renderTabs(true);
      navTo('sessions', { skipHash: true, skipPersist: true });
    }, sid);

    const sidebar = page.locator(`#session-list .session-item[data-session-id="${sid}"]`);
    const tab = page.locator(`#tabbar .tab[data-session-id="${sid}"]`);
    await expect(sidebar.locator('.session-lifecycle-chip')).toHaveText('42m');
    await expect(tab.locator('.session-lifecycle-chip')).toHaveText('42m');
    await expect(sidebar.locator('.session-lifecycle-chip')).toHaveAttribute('title', /Process tree RSS: 512 MB/);
    if (process.env.CTM_CAPTURE_LIFECYCLE_SCREENSHOT) {
      await page.screenshot({ path: process.env.CTM_CAPTURE_LIFECYCLE_SCREENSHOT, fullPage: true });
    }

    await tab.click({ button: 'right' });
    await expect(page.locator('#tab-context-menu')).toContainText('Park now');
    await expect(page.locator('#tab-context-menu')).toContainText('Pin');

    await page.evaluate((id) => {
      const s = state.sessions.get(id);
      s.meta.lifecycleState = 'deferred';
      s.meta.restoreDeferred = true;
      renderSessionList(true);
      renderTabs(true);
    }, sid);
    await expect(page.locator(`#tabbar .tab[data-session-id="${sid}"] .session-lifecycle-chip`)).toHaveText('deferred · 42m');

    await page.evaluate((id) => {
      const s = state.sessions.get(id);
      s.meta.lifecycleState = 'exited';
      s.meta.restoreDeferred = false;
      s.meta.rssMB = 512;
      renderSessionList(true);
      renderTabs(true);
    }, sid);
    const exitedChip = page.locator(`#tabbar .tab[data-session-id="${sid}"] .session-lifecycle-chip`);
    await expect(exitedChip).toHaveText('exited');
    await expect(exitedChip).not.toHaveAttribute('title', /Process tree RSS/);

    await page.evaluate((id) => {
      const s = state.sessions.get(id);
      s.meta.lifecycleState = 'parked';
      s.meta.restoreDeferred = true;
      renderSessionList(true);
      renderTabs(true);
    }, sid);
    await page.locator('body').click({ position: { x: 500, y: 500 } });
    await page.locator(`#tabbar .tab[data-session-id="${sid}"]`).click({ button: 'right' });
    await expect(page.locator('#tab-context-menu')).toContainText('Wake');

    const draftMessages = await page.evaluate((id) => {
      window.__lifecycleTestMessages = [];
      // The parked card latches "Resume requested..." only when send() reports that
      // the frame left the browser, so this spy -- standing in for the socket of a page openCTM left
      // connected (ws.readyState === 1) -- has to answer like the real send() and say so.
      window.__lifecycleSendSpy = function(payload) {
        if (payload && payload.type !== 'client-diag') window.__lifecycleTestMessages.push(payload); // client-diag telemetry (e.g. a load-induced loaf-burst) is not a lifecycle message
        return true;
      };
      window.send = window.__lifecycleSendSpy;
      _sendLifecycleDraftPresence(id, true, { force: true, immediate: true });
      _sendLifecycleDraftPresence(id, false, { force: true, immediate: true });
      return window.__lifecycleTestMessages;
    }, sid);
    expect(draftMessages).toEqual([
      { type: 'lifecycle-draft', id: sid, present: true },
      { type: 'lifecycle-draft', id: sid, present: false },
    ]);

    await page.evaluate((id) => {
      const s = state.sessions.get(id);
      // The server verdict lives in s._statusRow (the _serverPhase/_serverPhaseCls copy is gone);
      // _clearServerPhaseCopy now nulls the row, which is what a park must do to a live "running" verdict.
      applyStatusRow(s, { status: 'running', statusReason: 'turn:lifecycle-test', verdictAt: Date.now(), statusTimestamp: Date.now() });
      onSessionLifecycleEvent({ type: 'session-parked', id, reason: 'idle' });
    }, sid);
    expect(await page.evaluate((id) => state.sessions.get(id)._statusRow, sid)).toBeNull();
    await expect(sidebar.locator('.status-tag.running')).toHaveCount(0);
    const parkedOverlay = page.locator(`#term-${sid} > .session-lifecycle-overlay`);
    await expect(parkedOverlay).toBeVisible();
    await expect(parkedOverlay.locator('.session-lifecycle-overlay-title')).toHaveText('Session parked');
    await expect(parkedOverlay.locator('.session-lifecycle-overlay-detail')).toContainText('Paused after 42 minutes of inactivity');
    await expect(parkedOverlay.locator('.session-lifecycle-resume')).toHaveText('Resume session');
    await expect(parkedOverlay.locator('.session-lifecycle-overlay-hint')).toHaveText('or press any key in this terminal');
    await expect(page.locator(`#term-${sid} > .session-lifecycle-banner`)).toHaveCount(0);
    const wheelTarget = await page.evaluate((id) => new Promise((resolve) => {
      const container = document.getElementById(`term-${id}`);
      const onWheel = (event) => {
        container.removeEventListener('wheel', onWheel);
        resolve(event.target.className || event.target.id || event.target.tagName);
      };
      container.addEventListener('wheel', onWheel);
      const detail = container.querySelector('.session-lifecycle-overlay-detail').getBoundingClientRect();
      document.elementFromPoint(detail.left + 2, detail.top + 2)
        .dispatchEvent(new WheelEvent('wheel', { bubbles: true, deltaY: 120 }));
    }), sid);
    expect(String(wheelTarget)).not.toContain('session-lifecycle-overlay');

    await page.evaluate(() => { window.__lifecycleTestMessages = []; });
    await parkedOverlay.locator('.session-lifecycle-resume').click();
    expect(await page.evaluate(() => window.__lifecycleTestMessages)).toEqual([
      { type: 'wake', id: sid, clientKind: 'desktop' },
    ]);
    await page.evaluate((id) => {
      const s = state.sessions.get(id);
      _reconcileSessionLifecycleUi(s);
      renderSessionList(true);
      renderTabs(true);
    }, sid);
    await expect(parkedOverlay.locator('.session-lifecycle-resume')).toBeDisabled();
    await expect(parkedOverlay.locator('.session-lifecycle-resume')).toHaveText('Resume requested...');

    // The other half of the same contract: the latch is not a promise the browser
    // makes to itself. A click whose send never left the browser leaves the button clickable with its
    // original label and puts the reason in the hint -- so a stale tab cannot strand "Resume
    // requested..." for the life of the tab.
    await page.evaluate((id) => {
      const s = state.sessions.get(id);
      s._lifecycleWakeRequestedAt = 0;
      _reconcileSessionLifecycleUi(s);
      window.__lifecycleTestMessages = [];
      window.send = function(payload) {
        if (payload && payload.type !== 'client-diag') window.__lifecycleTestMessages.push(payload);
        return false;
      };
    }, sid);
    await parkedOverlay.locator('.session-lifecycle-resume').click();
    expect(await page.evaluate(() => window.__lifecycleTestMessages)).toEqual([
      { type: 'wake', id: sid, clientKind: 'desktop' },
    ]);
    await expect(parkedOverlay.locator('.session-lifecycle-resume')).toBeEnabled();
    await expect(parkedOverlay.locator('.session-lifecycle-resume')).toHaveText('Resume session');
    await expect(parkedOverlay.locator('.session-lifecycle-overlay-hint')).toHaveText('Not connected — reconnecting…');
    expect(await page.evaluate((id) => Number(state.sessions.get(id)._lifecycleWakeRequestedAt || 0), sid)).toBe(0);
    await page.evaluate(() => { window.send = window.__lifecycleSendSpy; });

    await page.evaluate((id) => {
      onSessionLifecycleEvent({ type: 'session-wake-blocked', id, code: 'live_session_cap' });
    }, sid);
    await expect(parkedOverlay.locator('.session-lifecycle-overlay-detail')).toContainText('live session limit');

    await page.evaluate((id) => {
      const s = state.sessions.get(id);
      s._cachedSnapshotAgeLabel = 'cached view from 5 minutes ago';
      onSessionLifecycleEvent({ type: 'session-waking', id, queued: true, position: 2 });
    }, sid);
    await expect(parkedOverlay).toBeVisible();
    await expect(parkedOverlay).toHaveAttribute('data-lifecycle-state', 'waking');
    await expect(page.locator(`#term-${sid} > .snapshot-loading-overlay`)).toHaveCount(0);
    await expect(page.locator(`#term-${sid} > .session-lifecycle-banner`))
      .toHaveText('Wake queued - position 2 - cached view from 5 minutes ago');
    await expect(page.locator(`#term-${sid} > .cached-frame-sentinel`)).toBeVisible();
    if (process.env.CTM_CAPTURE_LIFECYCLE_WAKE_SCREENSHOT) {
      await page.screenshot({ path: process.env.CTM_CAPTURE_LIFECYCLE_WAKE_SCREENSHOT, fullPage: true });
    }

    await page.evaluate((id) => {
      const s = state.sessions.get(id);
      _reconcileSessionLifecycleUi(s);
    }, sid);
    await expect(page.locator(`#term-${sid} > .session-lifecycle-banner`))
      .toHaveText('Wake queued - position 2 - cached view from 5 minutes ago');

    await page.evaluate((id) => {
      onSessionLifecycleEvent({ type: 'session-waking', id, queued: true, position: 1 });
    }, sid);
    await expect(page.locator(`#term-${sid} > .session-lifecycle-banner`))
      .toHaveText('Wake queued - position 1 - cached view from 5 minutes ago');

    await page.evaluate((id) => {
      onSessionLifecycleEvent({ type: 'session-waking', id, queued: false, position: 0 });
    }, sid);
    await expect(page.locator(`#term-${sid} > .session-lifecycle-banner`))
      .toHaveText('Waking session - cached terminal shown until live output arrives - cached view from 5 minutes ago');

    await page.evaluate((id) => {
      onSessionLifecycleEvent({ type: 'session-wake-ready', id, phase: 'runtime-ready', latencyMs: 123 });
    }, sid);
    await expect(page.locator(`#term-${sid} > .session-lifecycle-banner`)).toHaveCount(0);
    await expect(page.locator(`#tabbar .tab[data-session-id="${sid}"] .session-lifecycle-chip`)).toHaveText('42m');

    const bounds = await page.evaluate((id) => {
      const list = document.getElementById('session-list').getBoundingClientRect();
      const row = document.querySelector(`#session-list .session-item[data-session-id="${id}"]`).getBoundingClientRect();
      return { listRight: list.right, rowRight: row.right };
    }, sid);
    expect(bounds.rowRight).toBeLessThanOrEqual(bounds.listRight + 1);

    await page.setViewportSize({ width: 390, height: 844 });
    await page.evaluate((id) => {
      onSessionLifecycleEvent({ type: 'session-parked', id, reason: 'idle', idleMin: 42 });
    }, sid);
    await expect(parkedOverlay.locator('.session-lifecycle-resume')).toBeVisible();
    const mobileBounds = await parkedOverlay.locator('.session-lifecycle-overlay-card').boundingBox();
    expect(mobileBounds).not.toBeNull();
    expect(mobileBounds.x).toBeGreaterThanOrEqual(0);
    expect(mobileBounds.x + mobileBounds.width).toBeLessThanOrEqual(390);
  });

  test('shows actionable memory pressure and suppresses redisplay for two hours after dismissal', async ({ page }) => {
    await page.evaluate(() => {
      window.__lifecycleTestMessages = [];
      window.send = (payload) => { if (payload && payload.type !== 'client-diag') window.__lifecycleTestMessages.push(payload); }; // client-diag telemetry (e.g. a load-induced loaf-burst) is not a lifecycle message
      const id = 'pressure-active-session';
      state.activeTab = id;
      state.sessions.set(id, { id, meta: { lifecycleState: 'live' } });
      state.sessions.set('pressure-next-session', {
        id: 'pressure-next-session',
        meta: { lifecycleState: 'live' },
      });
      onLifecyclePressure({
        type: 'lifecycle-pressure',
        level: 'warn',
        liveCount: 9,
        actionAvailable: true,
        cause: { kind: 'swap', level: 'warn', value: 0.84 },
        eligibleCount: 2,
        blockers: [{ reason: 'running', count: 7 }],
        protectionsEnforced: true,
        candidates: [
          { id: 'pressure-next-session', title: 'db lock analysis', trueIdleMin: 125, rssMB: 384 },
          { id: 'pressure-third-session', title: 'worker pool', trueIdleMin: 40, rssMB: 220 },
        ],
      });
    });

    const banner = page.locator('#lifecycle-pressure-banner');
    await expect(banner).toBeVisible();
    await expect(banner).toContainText('Memory pressure');
    await expect(banner).toContainText('Swap 84% full');
    await expect(banner).toContainText('9 live sessions');
    await expect(banner).toContainText('Active work stays protected.');
    await expect(banner.locator('#lifecycle-pressure-candidate')).toHaveValue('pressure-next-session');
    await expect(banner.locator('#lifecycle-pressure-candidate')).toContainText('db lock analysis · idle 2h 5m · 384 MB');
    await expect(banner.getByRole('button', { name: 'Park db lock analysis' })).toBeVisible();
    await page.evaluate(() => document.getElementById('lifecycle-pressure-action').click());
    expect(await page.evaluate(() => window.__lifecycleTestMessages)).toEqual([
      { type: 'park', id: 'pressure-next-session', mode: 'pressure-relief' },
    ]);
    const bounds = await banner.boundingBox();
    expect(bounds.x + bounds.width).toBeLessThanOrEqual(1440);

    await page.evaluate(() => {
      onLifecyclePressure({
        type: 'lifecycle-pressure',
        level: 'warn',
        liveCount: 1,
        actionAvailable: false,
        cause: { kind: 'swap', level: 'warn', value: 0.86 },
        eligibleCount: 0,
        blockers: [{ reason: 'active-tab', count: 1 }],
        candidates: [],
      });
    });
    await expect(banner).toContainText('Swap 86% full');
    await expect(banner).toContainText('Cannot reclaim: 1 open here.');
    await expect(banner.getByRole('button', { name: /Park/ })).toBeHidden();

    await banner.getByRole('button', { name: 'Dismiss memory pressure' }).click();
    await expect(banner).toBeHidden();
    const dismissal = await page.evaluate(() => ({
      now: Date.now(),
      until: Number(localStorage.getItem('ctm.lifecyclePressureDismissedUntil')),
    }));
    expect(dismissal.until - dismissal.now).toBeGreaterThanOrEqual((2 * 60 * 60 * 1000) - 5_000);
    expect(dismissal.until - dismissal.now).toBeLessThanOrEqual((2 * 60 * 60 * 1000) + 5_000);

    await page.evaluate(() => {
      onLifecyclePressure({
        type: 'lifecycle-pressure',
        level: 'warn',
        liveCount: 1,
        actionAvailable: false,
        cause: { kind: 'swap', level: 'warn', value: 0.87 },
        eligibleCount: 0,
        blockers: [{ reason: 'active-tab', count: 1 }],
        candidates: [],
      });
    });
    await expect(banner).toBeHidden();

    await page.evaluate(() => {
      onLifecyclePressure({ type: 'lifecycle-pressure', level: 'normal', liveCount: 1, actionAvailable: false });
      onLifecyclePressure({
        type: 'lifecycle-pressure',
        level: 'critical',
        liveCount: 1,
        actionAvailable: false,
        cause: { kind: 'swap', level: 'critical', value: 0.9028 },
        eligibleCount: 0,
        blockers: [{ reason: 'running', count: 1 }],
        candidates: [],
      });
    });
    await expect(banner).toBeHidden();

    await page.reload({ waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => typeof onLifecyclePressure === 'function');
    await page.evaluate(() => {
      onLifecyclePressure({
        type: 'lifecycle-pressure',
        level: 'critical',
        liveCount: 1,
        actionAvailable: false,
        cause: { kind: 'swap', level: 'critical', value: 0.9028 },
        eligibleCount: 0,
        blockers: [{ reason: 'running', count: 1 }],
        candidates: [],
      });
    });
    await expect(banner).toBeHidden();

    await page.evaluate(() => {
      localStorage.setItem('ctm.lifecyclePressureDismissedUntil', String(Date.now() - 1));
      onLifecyclePressure({
        type: 'lifecycle-pressure',
        level: 'critical',
        liveCount: 1,
        actionAvailable: false,
        cause: { kind: 'swap', level: 'critical', value: 0.9028 },
        eligibleCount: 0,
        blockers: [{ reason: 'running', count: 1 }],
        candidates: [],
      });
    });
    await expect(banner).toBeVisible();
    await expect(banner).toContainText('Swap 90% full');
    await expect(banner).toContainText('Cannot reclaim: 1 running');
    await expect(banner.getByRole('button', { name: /Park/ })).toBeHidden();
    await page.setViewportSize({ width: 390, height: 844 });
    const mobileBounds = await banner.boundingBox();
    expect(mobileBounds).not.toBeNull();
    expect(mobileBounds.x).toBeGreaterThanOrEqual(0);
    expect(mobileBounds.x + mobileBounds.width).toBeLessThanOrEqual(390);
    expect(await banner.evaluate(element => element.scrollWidth)).toBeLessThanOrEqual(390);

    // _lifecyclePressureBannerHysteresisDecide: a warn/critical -> normal
    // reading is HELD visible for 30 s after the banner showed (the flappy direction drives terminal geometry),
    // and only hides once the clear has persisted that long.
    await page.evaluate(() => {
      onLifecyclePressure({ type: 'lifecycle-pressure', level: 'normal', liveCount: 8, actionAvailable: false });
    });
    await expect(banner).toBeVisible();
    await page.evaluate(() => {
      _lifecyclePressureBannerHold = { visible: true, clearSince: Date.now() - _LIFECYCLE_PRESSURE_BANNER_HOLD_MS - 1000 };
      onLifecyclePressure({ type: 'lifecycle-pressure', level: 'normal', liveCount: 8, actionAvailable: false });
    });
    await expect(banner).toBeHidden();
  });

  test('prewarms parked sessions after deliberate hover and on tab pointer intent', async ({ page }) => {
    const sid = 'lifecycle-prewarm-session';
    await page.evaluate((id) => {
      const now = Date.now();
      CTM_LIFECYCLE_FLAGS.prewarm = true;
      window.__lifecycleTestMessages = [];
      window.send = (payload) => { if (payload && payload.type !== 'client-diag') window.__lifecycleTestMessages.push(payload); }; // client-diag telemetry (e.g. a load-induced loaf-burst) is not a lifecycle message
      const container = document.createElement('div');
      container.id = 'term-' + id;
      container.className = 'term-container';
      container.dataset.sessionId = id;
      document.getElementById('terminal-area').appendChild(container);
      state.sessions.set(id, {
        id,
        _id: id,
        meta: {
          id,
          label: 'parked prewarm',
          cmd: 'claude',
          createdAt: now - 60_000,
          lastActivity: now - 60_000,
          lifecycleState: 'parked',
          restoreDeferred: true,
        },
        container,
        writer: { queue: '', followMode: true, _userScrollLocked: false },
      });
      state.tabOrder = [id];
      state.activeTab = 'rules';
      renderSessionList(true);
      renderTabs(true);
    }, sid);

    // The hover prewarm is gated by a production dwell timer (LIFECYCLE_PREWARM_HOVER_MS = 150,
    // public/index.html:26286). The old pair of real sleeps (100 ms, then 80 ms) raced that timer
    // in BOTH directions: on a loaded host the "nothing yet" reading could be taken after the
    // timer had already fired, and the "now it fired" reading before it did. Freeze the page's
    // clock instead, dispatch the hover, and advance the clock past the threshold explicitly.
    // install() lands before the handler arms its timer, so that timer is a held mock timer
    //      (the test drives the production timer; the absence is read with time stopped,
    // never after a real delay). pauseAt jumps forward only, and nothing this test asserts on is
    // armed before the hover below.
    // The row is rendered by the call above but painted into the list asynchronously: wait for it (on
    // real time) before the clock is installed and the hover is dispatched.
    await expect(page.locator(`#session-list .session-item[data-session-id="${sid}"]`)).toHaveCount(1);
    await page.clock.install();
    // pauseAt fast-forwards the fake clock to its target, firing every timer due before it. A 10 s jump
    // ran a periodic app timer that dropped this injected session (and its row) from the list on a
    // fraction of runs; jump only far enough to freeze time (1 s of due timers at most).
    await page.clock.pauseAt(Date.now() + 1_000);
    // A locator dispatch re-resolves the row (the sidebar can rebuild it between the wait above and
    // here) and auto-waits, instead of reading it once and finding null.
    await page.locator(`#session-list .session-item[data-session-id="${sid}"]`).dispatchEvent('pointerover', { bubbles: true });

    await page.clock.runFor(100);
    const beforeThreshold = await page.evaluate(() => [...window.__lifecycleTestMessages]);
    await page.clock.runFor(80);
    const afterThreshold = await page.evaluate(() => [...window.__lifecycleTestMessages]);
    expect(beforeThreshold).toEqual([]);
    expect(afterThreshold).toEqual([
      { type: 'prewarm', id: sid, clientKind: 'desktop', intent: 'sidebar-hover' },
    ]);

    await page.evaluate(() => { window.__lifecycleTestMessages = []; });
    const tab = page.locator(`#tabbar .tab[data-session-id="${sid}"]`);
    await tab.dispatchEvent('pointerdown', { button: 0 });
    expect(await page.evaluate(() => window.__lifecycleTestMessages)).toEqual([
      { type: 'prewarm', id: sid, clientKind: 'desktop', intent: 'tab-pointerdown' },
    ]);
    // Tab pointer intent has no dwell gate (index.html:28280 calls requestLifecyclePrewarm
    // synchronously), so the assertion above needs no clock. Hand real time back before teardown.
    await page.clock.resume();
  });


  test('provider pin keeps focus, saves once, and toggles with pointer and keyboard without activation', async ({ page }) => {
    let releasePin;
    let observedPin;
    const pinGate = new Promise(resolve => { releasePin = resolve; });
    const pinObserved = new Promise(resolve => { observedPin = resolve; });
    const requests = [];
    await page.route('**/api/sessions/provider-pin-target/pin', async route => {
      const body = route.request().postDataJSON();
      requests.push(body);
      if (body.pinned) { observedPin(); await pinGate; }
      await route.fulfill({ json: { ok: true, sessionId: 'provider-pin-target', pinned: body.pinned } });
    });
    await page.evaluate(() => {
      state.sessions.clear();
      state.tabOrder = ['provider-pin-other', 'provider-pin-target'];
      state.activeTab = 'rules';
      window.__pinMessages = [];
      window.send = message => { window.__pinMessages.push(message); return true; };
      for (const [id, pinned] of [['provider-pin-other', true], ['provider-pin-target', false]]) {
        state.sessions.set(id, { id, _id: id, meta: {
          id, label: id, cmd: 'codex', cwd: '/tmp/pin-fixture', lifecyclePinned: pinned,
          lifecycleState: 'parked', restoreDeferred: true, createdAt: Date.now(),
        }, linkedPrompts: [] });
      }
      state.sessions.set('provider-pin-worker', { id: 'provider-pin-worker', meta: {
        id: 'provider-pin-worker', label: 'Pinned child worker', cmd: 'codex', agentRole: 'worker',
        parentAgentSessionId: 'provider-pin-other', workerTerminal: false, createdAt: Date.now(),
      }, linkedPrompts: [] });
      state.tabOrder.push('provider-pin-worker');
      currentActiveComputerFilter = null;
      currentProjectFilter = ''; currentAgentFilter = '';
      document.getElementById('recent-search').value = '';
      currentActiveSort = 'by_activity';
      renderSessionList(true);
      navTo('sessions', { skipHash: true, skipPersist: true });
    });
    const activeBefore = await page.evaluate(() => { window.__pinMessages = []; return state.activeTab; });
    const pin = page.locator('[data-session-pin="provider-pin-target"]');
    await expect(pin).toHaveAttribute('aria-pressed', 'false');
    await expect(page.locator('.session-item.worker[data-session-id="provider-pin-worker"]')).toHaveCount(1);
    await expect(page.locator('.session-item.worker [data-session-pin]')).toHaveCount(0);
    const name = await pin.getAttribute('aria-label');
    const size = await pin.boundingBox();
    expect(size.width).toBeGreaterThanOrEqual(24);
    expect(size.height).toBeGreaterThanOrEqual(24);
    await pin.click();
    await pinObserved;
    await expect(pin).toHaveAttribute('aria-busy', 'true');
    await expect(pin).toBeFocused();
    await pin.press('Enter');
    await page.evaluate(() => {
      state.sessions.get('provider-pin-target').meta.rssMB = 123;
      renderSessionList(true);
    });
    await expect(pin).toBeFocused();
    const search = page.locator('#recent-search');
    await search.focus();
    releasePin();
    await expect(pin).toHaveAttribute('aria-pressed', 'true');
    await expect(pin).toHaveAttribute('aria-busy', 'false');
    await expect(search).toBeFocused();
    expect(requests).toEqual([{ pinned: true }]);
    await expect(page.locator('.session-pinned-sep')).toContainText('2');
    for (const mode of ['tab_order', 'by_project', 'by_activity']) {
      await page.evaluate(value => { currentActiveSort = value; renderSessionList(true); }, mode);
      expect(await page.locator('#session-list > .session-group').evaluateAll(nodes => nodes.map(n => n.getAttribute('data-session-id')))).toEqual(['provider-pin-other', 'provider-pin-target']);
      await expect(page.locator('#session-list .session-group-sep[data-status-bucket]')).toHaveCount(0);
    }
    await page.evaluate(() => {
      window.__pinControllerForTest = window.CTMActiveSessionPin;
      delete window.CTMActiveSessionPin;
      renderSessionList(true);
    });
    await expect(page.locator('#session-list [data-session-pin]')).toHaveCount(0);
    await expect(page.locator('#session-list > .session-group')).toHaveCount(2);
    await page.evaluate(() => { window.CTMActiveSessionPin = window.__pinControllerForTest; renderSessionList(true); });
    await pin.focus();

    expect(await page.evaluate(() => state.activeTab)).toBe(activeBefore);
    expect(await page.evaluate(() => window.__pinMessages.filter(m => ['wake', 'prewarm', 'activate'].includes(m.type)))).toEqual([]);
    if (process.env.CTM_CAPTURE_PIN_SCREENSHOT) {
      await page.screenshot({ path: process.env.CTM_CAPTURE_PIN_SCREENSHOT, fullPage: true });
      const originalViewport = page.viewportSize();
      await page.setViewportSize({ width: 900, height: 900 });
      await expect(pin).toBeVisible();
      const narrowTarget = await pin.boundingBox();
      expect(narrowTarget.width).toBeGreaterThanOrEqual(24);
      expect(narrowTarget.height).toBeGreaterThanOrEqual(24);
      await page.screenshot({ path: process.env.CTM_CAPTURE_PIN_SCREENSHOT.replace(/\.png$/, '-narrow.png'), fullPage: true });
      await page.setViewportSize(originalViewport);
      await page.evaluate(() => { document.documentElement.dataset.theme = 'light'; });
      await expect(page.locator('.session-pinned-sep')).toHaveCSS('color', 'rgb(146, 64, 14)');
      await page.screenshot({ path: process.env.CTM_CAPTURE_PIN_SCREENSHOT.replace(/\.png$/, '-light.png'), fullPage: true });
      await page.evaluate(() => { document.documentElement.dataset.theme = 'dark'; });


    }
    await pin.press('Space');
    await expect(pin).toHaveAttribute('aria-pressed', 'false');
    await expect(pin).toBeFocused();
    await expect(pin).toHaveAttribute('aria-label', name);
    expect(requests).toEqual([{ pinned: true }, { pinned: false }]);
    await pin.dispatchEvent('dblclick', { bubbles: true });
    await expect(page.locator('#session-list input')).toHaveCount(0);
    expect(await page.evaluate(() => state.activeTab)).toBe(activeBefore);
  });

  test('provider pin respects filters and project collapse, and handles rejected saves without moving focus', async ({ page }) => {
    let reject = true;
    await page.route('**/api/sessions/provider-pin-collapsed/pin', async route => {
      if (reject) { await route.fulfill({ status: 403, json: { ok: false } }); return; }
      await route.fulfill({ json: { ok: true, sessionId: 'provider-pin-collapsed', pinned: route.request().postDataJSON().pinned } });
    });
    await page.evaluate(() => {
      state.sessions.clear(); state.tabOrder = ['provider-pin-collapsed']; state.activeTab = 'rules';
      window.send = () => true;
      state.sessions.set('provider-pin-collapsed', { id: 'provider-pin-collapsed', meta: {
        id: 'provider-pin-collapsed', label: 'Pinned project', cmd: 'claude', cwd: '/tmp/pin-collapsed',
        lifecyclePinned: true, lifecycleState: 'live', createdAt: Date.now(),
      }, linkedPrompts: [] });
      currentActiveComputerFilter = null; currentProjectFilter = ''; currentAgentFilter = '';
      document.getElementById('recent-search').value = '';
      currentActiveSort = 'by_project';
      renderSessionList(true);
      navTo('sessions', { skipHash: true, skipPersist: true });
    });
    const pin = page.locator('[data-session-pin="provider-pin-collapsed"]');
    await pin.click();
    await expect(pin).toHaveAttribute('aria-busy', 'false');
    await expect(pin).toHaveAttribute('aria-pressed', 'true');
    await expect(pin).toBeFocused();
    await page.evaluate(() => {
      toggleActiveProjectGroup('/tmp/pin-collapsed');
      currentActiveComputerFilter = 'nonmatching-machine'; renderSessionList(true);
    });
    await expect(pin).toHaveCount(0);
    await page.evaluate(() => { currentActiveComputerFilter = null; renderSessionList(true); });
    await page.evaluate(() => { document.getElementById('recent-search').value = 'no-matching-session'; renderSessionList(true); });
    await expect(pin).toHaveCount(0);
    await page.evaluate(() => { document.getElementById('recent-search').value = ''; currentAgentFilter = 'codex'; renderSessionList(true); });
    await expect(pin).toHaveCount(0);
    await page.evaluate(() => { currentAgentFilter = ''; renderSessionList(true); });

    await expect(pin).toHaveCount(1);
    reject = false;
    await pin.click();
    await expect(pin).toHaveCount(0);
    await expect(page.locator('#active-sort')).toBeFocused();
    await expect(page.locator('[data-project-key="/tmp/pin-collapsed"]')).toHaveAttribute('aria-expanded', 'false');
  });

  test('provider hover cancels an existing row prewarm intent', async ({ page }) => {
    await page.evaluate(() => {
      state.sessions.clear(); state.activeTab = 'rules'; state.tabOrder = ['provider-pin-hover'];
      CTM_LIFECYCLE_FLAGS.prewarm = true;
      window.__pinMessages = []; window.send = m => { window.__pinMessages.push(m); return true; };
      state.sessions.set('provider-pin-hover', { meta: { id: 'provider-pin-hover', label: 'Hover pin', cmd: 'codex',
        lifecycleState: 'parked', restoreDeferred: true, createdAt: Date.now() }, linkedPrompts: [] });
      currentActiveComputerFilter = null; currentProjectFilter = ''; currentAgentFilter = '';
      document.getElementById('recent-search').value = ''; currentActiveSort = 'by_activity';
      renderSessionList(true);
    });
    const pin = page.locator('[data-session-pin="provider-pin-hover"]');
    await expect(pin).toHaveCount(1);
    await page.clock.install();
    await page.clock.pauseAt(Date.now() + 1000);
    await page.evaluate(() => {
      const row = document.querySelector('#session-list .session-item[data-session-id="provider-pin-hover"]');
      row.dispatchEvent(new PointerEvent('pointerover', { bubbles: true }));
      row.querySelector('[data-session-pin]').dispatchEvent(new PointerEvent('pointerover', { bubbles: true, relatedTarget: row }));
    });
    await page.clock.runFor(200);
    expect(await page.evaluate(() => window.__pinMessages.filter(m => m.type === 'prewarm'))).toEqual([]);
    await page.clock.resume();
  });
/* ---- append inside the existing describe(), before its final closing brace ---- */

const PIN_SELECTOR = '#session-list [data-pin-order]';
const grip = (page, id) => page.locator('#session-list [data-pin-order="' + id + '"]');
const group = (page, id) => page.locator('#session-list > .session-group[data-session-id="' + id + '"]');
const pinnedOrder = (page) => page.$$eval(PIN_SELECTOR, (n) => n.map((e) => e.getAttribute('data-pin-order')));
const activeEl = (page) => page.evaluate(() => (document.activeElement && (document.activeElement.id || document.activeElement.className)) || '');

async function seedPinnedSessions(page, initialOrder = []) {
  const snap = await page.evaluate((savedOrder) => {
    state.sessions.clear();
    state.tabOrder = ['order-a', 'order-b', 'order-c'];
    state.activeTab = 'rules';
    for (const id of ['order-a', 'order-b', 'order-c']) {
      state.sessions.set(id, {
        id,
        meta: {
          id, label: id, cmd: 'codex', cwd: '/tmp/' + id, lifecycleState: 'live',
          lifecyclePinned: true, createdAt: Date.now(), lastAgentOutputAt: Date.now()
        },
        _serverLiveStatus: 'idle',
        _serverLiveStatusAt: Date.now()
      });
    }
    state.sessions.set('order-worker', {
      id: 'order-worker',
      meta: {
        id: 'order-worker', label: 'attached worker', cmd: 'codex', agentRole: 'worker',
        parentAgentSessionId: 'order-a', createdAt: Date.now(), workerTerminal: false
      },
      _serverLiveStatus: 'running',
      _serverLiveStatusAt: Date.now()
    });
    state.tabOrder.push('order-worker');
    currentActiveComputerFilter = null; currentProjectFilter = ''; currentAgentFilter = '';
    document.getElementById('recent-search').value = '';
    currentActiveSort = 'by_activity';
    if (savedOrder !== null) CTMActivePinOrder.hydrate(savedOrder);
    window.send = () => {};
    renderSessionList(true);
    navTo('sessions', { skipHash: true, skipPersist: true });
    return { before: state.activeTab, after: state.activeTab, tabOrder: state.tabOrder.slice() };
  }, initialOrder);
  await expect(page.locator(PIN_SELECTOR)).toHaveCount(3);
  return snap;
}

// helper: a real-mouse press on one pinned grip and a move onto another row's top edge. The
// pointer-event controller activates after 4px, so the intermediate steps are the activation path.
async function startGripDrag(page, sourceId, targetId) {
  const s = await grip(page, sourceId).boundingBox();
  const t = await group(page, targetId).boundingBox();
  const x = Math.round(t.x + t.width / 2);
  await page.mouse.move(Math.round(s.x + s.width / 2), Math.round(s.y + s.height / 2));
  await page.mouse.down();
  await page.mouse.move(x, Math.round(t.y + 4), { steps: 3 });
  return { x, t };
}

// Instant read of the primitive's own state (no locator retry): the pointermove handler updates the DOM
// synchronously, so a page.evaluate right after a mouse.move is the honest observation.
const dragState = (page) => page.evaluate(() => ({
  active: document.documentElement.classList.contains('reorder-active'),
  dragging: document.querySelector('.reorder-dragging')?.getAttribute('data-session-id') || null,
  indicators: document.querySelectorAll('.reorder-drop-indicator').length,
}));
const DRAGGING_C = { active: true, dragging: 'order-c', indicators: 1 };
// The source's own slot is a no-op — a live drag with the pointer still on the source row paints no
// indicator, so "no indicator" is not the same thing as "no drag".
const DRAGGING_NO_SLOT = { active: true, dragging: 'order-c', indicators: 0 };
const SETTLED = { active: false, dragging: null, indicators: 0 };

async function recordSettings(page, requests, opts = {}) {
  await page.route('**/api/settings**', async (route) => {
    const req = route.request();
    if (req.method() !== 'PUT') return route.fallback();
    const body = JSON.parse(req.postData() || '{}');
    if (!('ui_active_pin_order' in body)) return route.fallback();
    requests.push(body.ui_active_pin_order);
    if (opts.gate) await opts.gate;
    if (opts.fail) return route.fulfill({ status: 202, contentType: 'application/json', body: JSON.stringify({ ok: false, busy: true }) });
    return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ok: true }) });
  });
}

// Renamed from "native drag …": the drag is a Pointer Events gesture now. The body is the
// same contract — pinned roots reorder and ui_active_pin_order persists without changing tab or active tab.
test('a grip drag reorders pinned roots and persists ui_active_pin_order without changing tab or active tab', async ({ page }) => {
  const requests = [];
  await recordSettings(page, requests);
  const snap = await seedPinnedSessions(page);
  expect(snap.after).toBe(snap.before);

  const s = await grip(page, 'order-c').boundingBox();
  const t = await group(page, 'order-a').boundingBox();
  const x = Math.round(t.x + t.width / 2);
  await page.mouse.move(Math.round(s.x + s.width / 2), Math.round(s.y + s.height / 2));
  await page.mouse.down();
  await page.mouse.move(x, Math.round(t.y + 4), { steps: 3 });
  await page.mouse.move(x, Math.round(t.y + 6), { steps: 2 });
  await page.mouse.move(x, Math.round(t.y + 8), { steps: 2 }); // the native dragstart fires off this step
  await expect(page.locator('.reorder-drop-indicator')).toHaveCount(1);
  await page.mouse.up();

  await expect.poll(() => pinnedOrder(page)).toEqual(['order-c', 'order-a', 'order-b']);
  await expect.poll(() => requests.length).toBe(1);
  expect(requests[0]).toEqual(['order-c', 'order-a', 'order-b']);
  expect(await page.evaluate(() => state.activeTab)).toBe(snap.before);
  expect(await page.evaluate(() => state.tabOrder.slice())).toEqual(snap.tabOrder);
  expect(await page.locator('#session-list .session-item').evaluateAll(nodes => nodes.map(node => node.getAttribute('data-session-id')))).toEqual(['order-c', 'order-a', 'order-worker', 'order-b']);
  await expect(page.locator('.session-item.worker [data-pin-order]')).toHaveCount(0);
  expect(await page.locator('#session-list > .session-group[data-session-id="order-a"]').count()).toBe(1);
  // A finished drop leaves no marker, no dragging class and no html.reorder-active
  await expect(page.locator('.reorder-dragging')).toHaveCount(0);
  await expect(page.locator('.reorder-drop-indicator')).toHaveCount(0);
  expect(await page.evaluate(() => document.documentElement.classList.contains('reorder-active'))).toBe(false);

  await grip(page, 'order-c').click();
  const up = page.locator('.pin-order-panel .pin-order-move[data-move="up"]');
  const down = page.locator('.pin-order-panel .pin-order-move[data-move="down"]');
  await expect(page.locator('.pin-order-panel')).toHaveCount(1);
  await expect(up).toBeDisabled(); // top visible boundary
  await expect(down).toBeEnabled();
  await down.click();
  await expect(page.locator('.pin-order-panel')).toHaveCount(0);
  await expect.poll(() => pinnedOrder(page)).toEqual(['order-a', 'order-c', 'order-b']);

  await grip(page, 'order-b').focus();
  await page.keyboard.press('Alt+ArrowUp');
  await expect.poll(() => pinnedOrder(page)).toEqual(['order-a', 'order-b', 'order-c']);

  // The lead and its visible workers are one drop block, although they are DOM siblings.
  const sourceBox = await grip(page, 'order-c').boundingBox();
  const childBox = await page.locator('.session-item.worker[data-session-id="order-worker"]').boundingBox();
  await page.mouse.move(sourceBox.x + sourceBox.width / 2, sourceBox.y + sourceBox.height / 2);
  await page.mouse.down();
  await page.mouse.move(childBox.x + childBox.width / 2, childBox.y + childBox.height - 3, { steps: 4 });
  await page.mouse.move(childBox.x + childBox.width / 2, childBox.y + childBox.height - 2);
  await expect(page.locator('.reorder-drop-indicator')).toHaveCount(1);
  await page.mouse.up();
  await expect.poll(() => pinnedOrder(page)).toEqual(['order-a', 'order-c', 'order-b']);
  expect(await page.locator('#session-list .session-item').evaluateAll(nodes => nodes.map(node => node.getAttribute('data-session-id')))).toEqual(['order-a', 'order-worker', 'order-c', 'order-b']);

  for (const sort of ['by_activity', 'tab_order', 'by_project']) {
    await page.evaluate((s) => { currentActiveSort = s; renderSessionList(true); }, sort);
    await expect.poll(() => pinnedOrder(page)).toEqual(['order-a', 'order-c', 'order-b']);
  }

  if (process.env.CTM_CAPTURE_PIN_ORDER_SCREENSHOT) {
    await page.screenshot({ path: process.env.CTM_CAPTURE_PIN_ORDER_SCREENSHOT, fullPage: true });
  }
});

// Pinned rows re-render all the time (age, RSS, status). The keyed patch replaces the
// row whose HTML changed, which used to kill the drag for good. The mid-drag checks are soft and instant
// (no locator retry) so that a run against the old native-DnD code reports BOTH the missing primitive
// state AND the lost reorder, instead of burning the 60 s test budget on the first check.
test('a mid-drag re-render of the dragged pinned row does not lose the drag', async ({ page }) => {
  const requests = [];
  await recordSettings(page, requests);
  await seedPinnedSessions(page);
  const d = await startGripDrag(page, 'order-c', 'order-a');
  expect.soft(await dragState(page), 'live drag before the render').toEqual(DRAGGING_C);

  const replaced = await page.evaluate(() => {
    const before = document.querySelector('#session-list [data-pin-order="order-c"]');
    state.sessions.get('order-c').meta.label = 'order-c rerendered';
    renderSessionList(true);
    const after = document.querySelector('#session-list [data-pin-order="order-c"]');
    return { replaced: before !== after, connected: !!after };
  });
  expect(replaced.replaced).toBe(true); // the drag source really was replaced, not reused
  // afterRender -> reorder.refresh(): the class comes back on the NEW node, the indicator stays put
  expect.soft(await dragState(page), 'live drag after the source row was replaced').toEqual(DRAGGING_C);

  await page.mouse.move(d.x, Math.round(d.t.y + 4));
  await page.mouse.up();
  await expect.poll(() => pinnedOrder(page)).toEqual(['order-c', 'order-a', 'order-b']);
  expect(requests).toEqual([['order-c', 'order-a', 'order-b']]);
  expect(await dragState(page)).toEqual(SETTLED);
});

// The grip is an 18px overlay on the row's left edge, so a small leftward drift used
// to leave #session-list and refuse the drop. The slot is Y-only once the drag has started.
test('a sideways drift out of the pinned list does not lose the drag', async ({ page }) => {
  const requests = [];
  await recordSettings(page, requests);
  await seedPinnedSessions(page);
  const s = await grip(page, 'order-c').boundingBox();
  const t = await group(page, 'order-a').boundingBox();
  const list = await page.locator('#session-list').boundingBox();
  const driftX = Math.round(list.x - 150);

  await page.mouse.move(Math.round(s.x + s.width / 2), Math.round(s.y + s.height / 2));
  await page.mouse.down();
  await page.mouse.move(driftX, Math.round(s.y + s.height / 2), { steps: 3 }); // straight out to the left
  expect.soft(await dragState(page), `drag still live at x=${driftX} (outside #session-list)`).toEqual(DRAGGING_NO_SLOT);
  await page.mouse.move(driftX, Math.round(t.y + 4), { steps: 3 }); // then down to the target row at that X
  expect.soft(await dragState(page), 'slot resolved from Y alone, at a drifted X').toEqual(DRAGGING_C);
  await page.mouse.up();

  await expect.poll(() => pinnedOrder(page)).toEqual(['order-c', 'order-a', 'order-b']);
  expect(requests).toEqual([['order-c', 'order-a', 'order-b']]);
  expect(await dragState(page)).toEqual(SETTLED);
});

// The old capture-phase window blur listener saw every element blur, including a focus
// move. Only a non-capture window blur ends a drag now; Escape still does, with no leftovers.
test('a focus change mid-drag does not lose the drag, and Escape ends it with no leftovers', async ({ page }) => {
  const requests = [];
  await recordSettings(page, requests);
  await seedPinnedSessions(page);
  await startGripDrag(page, 'order-c', 'order-a');
  expect.soft(await dragState(page), 'live drag before the focus move').toEqual(DRAGGING_C);
  await page.evaluate(() => document.getElementById('recent-search').focus());
  expect.soft(await page.evaluate(() => document.activeElement?.id)).toBe('recent-search');
  expect.soft(await dragState(page), 'focus moved to another element: the drag is still live').toEqual(DRAGGING_C);

  const d = await page.evaluate(() => {
    const t = document.querySelector('#session-list > .session-group[data-session-id="order-a"]').getBoundingClientRect();
    return { x: Math.round(t.left + t.width / 2), y: Math.round(t.top + 4) };
  });
  await page.mouse.move(d.x, d.y);
  await page.mouse.up();
  await expect.poll(() => pinnedOrder(page)).toEqual(['order-c', 'order-a', 'order-b']);
  expect(requests).toEqual([['order-c', 'order-a', 'order-b']]);
  expect(await dragState(page)).toEqual(SETTLED);

  await startGripDrag(page, 'order-c', 'order-b');
  expect(await dragState(page)).toEqual(DRAGGING_C);
  await page.keyboard.press('Escape');
  await page.mouse.up();
  expect(await dragState(page), 'Escape ended the drag with no leftovers').toEqual(SETTLED);
  expect(requests).toEqual([['order-c', 'order-a', 'order-b']]); // the cancelled drag wrote nothing

  // a keyboard activation never goes through pointerdown/up: it must still open the move panel, once
  await grip(page, 'order-c').focus();
  await page.keyboard.press('Enter');
  await expect(page.locator('.pin-order-panel')).toHaveCount(1);
  await page.keyboard.press('Escape');
  await expect(page.locator('.pin-order-panel')).toHaveCount(0);
  expect(requests).toEqual([['order-c', 'order-a', 'order-b']]); // the panel writes nothing
});

test('a deferred failing save is single-flight, never optimistically reorders, and never steals focus', async ({ page }) => {
  let release;
  const requests = [];
  await recordSettings(page, requests, { gate: new Promise((r) => { release = r; }), fail: true });
  await seedPinnedSessions(page);
  await page.evaluate(() => {
    window.__announcements = [];
    window.__errors = [];
    if (window.CTMActiveSessionPin && typeof window.CTMActiveSessionPin.announce === 'function') {
      const orig = window.CTMActiveSessionPin.announce.bind(window.pinUi);
      window.CTMActiveSessionPin.announce = (...a) => { window.__announcements.push(a); return orig(...a); };
    }
    if (window.CTMActiveSessionPin && typeof window.CTMActiveSessionPin.reportError === 'function') {
      const origErr = window.CTMActiveSessionPin.reportError;
      window.CTMActiveSessionPin.reportError = (...a) => { window.__errors.push(String(a[0])); return origErr.apply(window.CTMActiveSessionPin, a); };
    }
  });

  await grip(page, 'order-b').click();
  await page.locator('.pin-order-panel .pin-order-move[data-move="up"]').click();
  await expect(page.locator('.pin-order-panel')).toHaveCount(0);
  await expect.poll(() => page.evaluate(() => CTMActivePinOrder.pending())).toBe(true);
  await expect.poll(() => requests.length).toBe(1);
  expect(await pinnedOrder(page)).toEqual(['order-a', 'order-b', 'order-c']); // no optimistic reorder

  await grip(page, 'order-b').focus();
  await page.keyboard.press('Alt+ArrowUp'); // second move while the first is in flight
  await expect.poll(() => page.evaluate(() => CTMActivePinOrder.pending())).toBe(true);
  expect(requests.length).toBe(1); // single flight: exactly one write

  await page.locator('#recent-search').focus();
  release();
  await expect.poll(() => page.evaluate(() => CTMActivePinOrder.pending())).toBe(false);
  expect(await activeEl(page)).toBe('recent-search'); // failure path never steals focus
  await expect(page.locator('.session-pin-announcement')).toContainText('Could not save pinned session order. Try again.');
  expect(await page.evaluate(() => window.__errors.length)).toBeGreaterThan(0);
  expect(await pinnedOrder(page)).toEqual(['order-a', 'order-b', 'order-c']);

  await grip(page, 'order-b').click();
  await expect(page.locator('.pin-order-panel')).toHaveCount(1);
  await page.keyboard.press('Escape');
  await expect(page.locator('.pin-order-panel')).toHaveCount(0);
  await grip(page, 'order-b').click();
  await expect(page.locator('.pin-order-panel')).toHaveCount(1);
  await page.mouse.click(5, 5);
  await expect(page.locator('.pin-order-panel')).toHaveCount(0);
  await expect.poll(() => page.evaluate(() => CTMActivePinOrder.pending())).toBe(false);
  expect(requests.length).toBe(1); // panel cancel writes nothing
});

test('pinned order persists, survives reload, filters, remote prefs, and cancels invalid drags', async ({ page }) => {
  const shot = process.env.CTM_CAPTURE_PIN_ORDER_SCREENSHOT;
  await seedPinnedSessions(page, []);
  expect(await pinnedOrder(page)).toEqual(['order-a', 'order-b', 'order-c']);

  // real save through the UI keyboard path, then through the public API (no /api/settings mock)
  await grip(page, 'order-c').focus();
  await page.keyboard.press('Alt+ArrowUp');
  await expect.poll(() => pinnedOrder(page)).toEqual(['order-a', 'order-c', 'order-b']);
  await page.keyboard.press('Alt+ArrowUp');
  await expect.poll(() => pinnedOrder(page)).toEqual(['order-c', 'order-a', 'order-b']);
  await expect.poll(() => page.evaluate(() => CTMActivePinOrder.order())).toEqual(['order-c', 'order-a', 'order-b']);

  const saved = await page.evaluate(async () => (await (await fetch('/api/settings?prefix=ui_&token=' + state.token)).json()));
  expect(Array.isArray(saved.ui_active_pin_order)).toBe(true);
  expect(saved.ui_active_pin_order).toEqual(['order-c', 'order-a', 'order-b']);

  // survives a real reload
  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => window.CTMActivePinOrder && window.CTMActivePinOrder.ready());
  expect(await page.evaluate(() => CTMActivePinOrder.order())).toEqual(['order-c', 'order-a', 'order-b']);
  await seedPinnedSessions(page, null); // null: keep the loaded pref, never re-hydrate
  expect(await pinnedOrder(page)).toEqual(['order-c', 'order-a', 'order-b']);

  // a hidden boundary drops out of the move space; clearing the filter brings it back
  await page.evaluate(() => {
    state.sessions.get('order-a').meta.label = 'focus a';
    state.sessions.get('order-c').meta.label = 'focus c';
    document.getElementById('recent-search').value = 'focus';
    renderSessionList(true);
  });
  await expect.poll(() => pinnedOrder(page)).toEqual(['order-c', 'order-a']);
  await grip(page, 'order-a').focus();
  await page.keyboard.press('Alt+ArrowUp');
  await expect.poll(() => pinnedOrder(page)).toEqual(['order-a', 'order-c']);
  await page.evaluate(() => { document.getElementById('recent-search').value = ''; renderSessionList(true); });
  await expect.poll(() => pinnedOrder(page)).toEqual(['order-a', 'order-c', 'order-b']);
  expect(await page.evaluate(() => CTMActivePinOrder.order())).toContain('order-b');

  // A remote reorder retains focus even when the renderer moves a connected keyed row.
  await grip(page, 'order-c').focus();
  await page.evaluate(() => applyRemotePrefs({ ui_active_pin_order: ['order-b', 'order-c', 'order-a'] }, ['ui_active_pin_order']));
  await expect.poll(() => pinnedOrder(page)).toEqual(['order-b', 'order-c', 'order-a']);
  expect(await page.evaluate(() => document.activeElement?.getAttribute('data-pin-order'))).toBe('order-c');

  // The pin list has no HTML5 DnD left. Synthetic dragstart/dragover/drop events are inert:
  // no marker, no write, no reorder. (A live drag is covered by the cases below.)
  const requests = [];
  await recordSettings(page, requests);
  await page.evaluate(() => {
    window.__orderWriteCalls = 0; const save = window.savePref;
    window.savePref = (key, value) => { if (key === 'active_pin_order') window.__orderWriteCalls++; return save(key, value); };
  });
  const dt = await page.evaluateHandle(() => new DataTransfer());
  await grip(page, 'order-b').dispatchEvent('dragstart', { dataTransfer: dt });
  const cRect = await group(page, 'order-c').boundingBox();
  await group(page, 'order-c').dispatchEvent('dragover', { dataTransfer: dt, clientY: Math.round(cRect.y) + 2 });
  await expect(page.locator('.reorder-drop-indicator')).toHaveCount(0);
  await page.evaluate(() => { state.sessions.get('order-b').meta.rssMB = 87; renderSessionList(true); });
  await group(page, 'order-c').dispatchEvent('drop', { dataTransfer: dt });
  await page.evaluate(() => Promise.resolve());
  expect(requests).toEqual([]);
  expect(await page.evaluate(() => window.__orderWriteCalls)).toBe(0);
  expect(await pinnedOrder(page)).toEqual(['order-b', 'order-c', 'order-a']);

  // a forged external dragover/drop with no internal source is ignored
  const forged = await page.evaluateHandle(() => new DataTransfer());
  const cRect2 = await group(page, 'order-c').boundingBox();
  await group(page, 'order-c').dispatchEvent('dragover', { dataTransfer: forged, clientY: Math.round(cRect2.y) + 2 });
  await group(page, 'order-c').dispatchEvent('drop', { dataTransfer: forged });
  await page.evaluate(() => Promise.resolve());
  await expect(page.locator('.reorder-drop-indicator')).toHaveCount(0);
  expect(requests).toEqual([]);
  expect(await page.evaluate(() => window.__orderWriteCalls)).toBe(0);
  expect(await pinnedOrder(page)).toEqual(['order-b', 'order-c', 'order-a']);

  // Unrelated leadless workers following the final pin are outside every pinned drop block.
  await page.evaluate(() => {
    state.sessions.set('order-orphan', { id: 'order-orphan', meta: { id: 'order-orphan', label: 'Unrelated worker', cmd: 'codex', agentRole: 'worker', parentAgentSessionId: 'missing-lead', workerTerminal: false }, _serverLiveStatus: 'running', _serverLiveStatusAt: Date.now() });
    state.tabOrder.push('order-orphan'); renderSessionList(true);
  });
  const orphan = page.locator('.session-item.worker[data-session-id="order-orphan"]');
  await expect(orphan).toBeVisible();
  const orphanBox = await orphan.boundingBox();
  await grip(page, 'order-b').dispatchEvent('dragstart', { dataTransfer: dt });
  await orphan.dispatchEvent('dragover', { dataTransfer: dt, clientY: orphanBox.y + 2 });
  await expect(page.locator('.reorder-drop-indicator')).toHaveCount(0);
  await orphan.dispatchEvent('drop', { dataTransfer: dt, clientY: orphanBox.y + 2 });
  await page.evaluate(() => Promise.resolve());
  expect(await page.evaluate(() => window.__orderWriteCalls)).toBe(0);

  // the move panel is clamped inside the viewport
  await grip(page, 'order-c').click();
  const panel = await page.locator('.pin-order-panel').boundingBox();
  const vw = await page.evaluate(() => window.innerWidth);
  expect(panel.x).toBeGreaterThanOrEqual(0);
  expect(panel.x + panel.width).toBeLessThanOrEqual(vw);
  if (shot) await page.screenshot({ path: shot.replace(/\.png$/, '') + '-controls.png' });
  await page.keyboard.press('Escape');
  await expect(page.locator('.pin-order-panel')).toHaveCount(0);

  if (shot) {
    await page.screenshot({ path: shot });
    await page.setViewportSize({ width: 900, height: 700 });
    await page.screenshot({ path: shot.replace(/\.png$/, '') + '-narrow.png' });
    await page.evaluate(() => document.documentElement.setAttribute('data-theme', 'light'));
    await page.screenshot({ path: shot.replace(/\.png$/, '') + '-light.png' });
  }
});

});


// The hub returns retained telemetry independently of a member’s current reachability.
test('machine cards preserve retained history through restarts, reloads and failed refreshes',
  async ({ page }, testInfo) => {
    const pageErrors = [];
    page.on('pageerror', error => pageErrors.push(error.message));
    const GIB = 1024 ** 3;
    const now = Date.now();
    const sample = { at: now, cpuPct: 81, memUsedBytes: 37 * GIB, memTotalBytes: 48 * GIB, cores: 16 };
    const machine = { instanceId: 'graph-laptop', displayName: 'Test laptop', health: 'restarting',
      lastSeenAt: now, stats: { checkedAt: now, sample } };
    const twoSamples = [{ ...sample, at: now - 60000, cpuPct: 20 }, sample];
    let historySamples = twoSamples;
    let historyState = 'cached';
    let historyFails = false;
    const remoteCalls = [];
    const json = (body, status = 200) => ({ status, contentType: 'application/json', body: JSON.stringify(body) });
    await page.route(/\/api\/machines(?:\?|$)/, route => route.fulfill(json({ ok: true, machines: [machine] })));
    await page.route(/\/api\/host\/stats(?:\?|$)/, route => {
      const id = new URL(route.request().url()).searchParams.get('machine');
      if (!id) return route.fulfill(json({ ok: true, instanceId: 'self', latest: sample, samples: [sample] }));
      remoteCalls.push(route.request().url());
      if (historyFails) return route.fulfill(json({ error: 'host stats unavailable' }, 503));
      return route.fulfill(json({ ok: true, instanceId: id, latest: historySamples.at(-1) || null, samples: historySamples,
        history: { state: historyState, checkedAt: now, lastSampleAt: historySamples.at(-1)?.at || 0 } }));
    });
    const show = async () => page.evaluate(async () => { await showMachinesPanel(); machinesPageStopPolling(); });
    const reload = async () => { await page.reload(); await show(); };
    const shot = async name => {
      const path = testInfo.outputPath(name);
      await page.screenshot({ path });
      await testInfo.attach(name, { path, contentType: 'image/png' });
    };
    await openCTM(page);
    await show();
    const card = page.locator('#machines-panel .machine-page-card[data-machine-id="graph-laptop"]');
    const values = card.locator('.mpc-spark-val');
    // The card's
    // "History delayed" chip, `.machine-history-note` and the "last known stats" pill are GONE — the
    // Details section ends in ONE ⓘ whose tooltip carries the same facts. Each render is asserted with
    // that section open, as a viewer would open it.
    const openDetails = () => card.locator('details[data-section="details"]').evaluate((d) => { d.open = true; });
    const info = card.locator('.machine-info');
    const infoIcon = info.locator('.machine-info-icon');
    const infoTip = info.locator('.machine-info-tip');
    await expect(card.locator('svg path')).toHaveCount(2);
    await openDetails();
    await expect(info).toHaveCount(1, 'one ⓘ for the whole freshness block, never one line per fact');
    await expect(card.getByText('History delayed', { exact: true })).toHaveCount(0);
    await expect(card.getByText('last known stats', { exact: true })).toHaveCount(0);
    // Hidden until asked: nothing in the tooltip occupies space in the card.
    await expect(infoTip).toBeHidden();
    await expect(infoIcon).toHaveAttribute('aria-describedby', /^machine-info-tip-/);
    await infoIcon.hover();
    await expect(infoTip).toBeVisible();
    await expect(infoTip).toHaveAttribute('role', 'tooltip');
    await expect(infoTip).toContainText('Stats last read');
    await expect(infoTip).toContainText('Chart history cached through');
    // WCAG 1.4.13: Escape dismisses it without moving the pointer or the focus…
    await page.keyboard.press('Escape');
    await expect(infoTip).toBeHidden();
    // …and leaving the wrapper re-arms it, so the reader's next hover still finds it.
    await page.mouse.move(0, 0);
    await infoIcon.hover();
    await expect(infoTip).toBeVisible();
    await expect(values.nth(0)).toHaveText('81%');
    await expect(values.nth(1)).toHaveText('77%');
    expect(remoteCalls.length).toBeGreaterThan(0);
    await shot('machine-history-retained-dark.png');
    await page.evaluate(() => document.documentElement.setAttribute('data-theme', 'light'));
    await shot('machine-history-retained-light.png');
    await page.setViewportSize({ width: 393, height: 852 });
    await shot('machine-history-retained-narrow.png');
    await page.setViewportSize({ width: 1280, height: 900 });
    await reload();
    await expect(card.locator('svg path')).toHaveCount(2);
    await openDetails();
    await expect(card.locator('.machine-info-tip')).toContainText('Chart history cached through',
      'a reload still discloses the retained history');
    historyFails = true;
    await page.evaluate(() => loadMachinesPanel());
    await expect(card.locator('svg path')).toHaveCount(2);
    await openDetails();
    await expect(card.locator('.machine-info-tip')).toContainText('Chart history cached through',
      'a failed refresh keeps the retained history note, not a silent blank');
    historyFails = false;
    machine.health = 'reachable';
    historyState = 'live';
    await page.evaluate(() => loadMachinesPanel());
    await expect(card.locator('.machine-info-tip')).not.toContainText('Chart history cached through',
      'live history has nothing cached left to disclose');
    await expect(card.locator('svg path')).toHaveCount(2);

    // A fresh page has no client observations to retain: show actual empty/unavailable states.
    historySamples = [];
    historyState = 'unavailable';
    await reload();
    await expect(card.getByRole('img', { name: 'Unavailable', exact: true })).toHaveCount(2);
    historyState = 'empty';
    await page.evaluate(() => loadMachinesPanel());
    await expect(card.getByRole('img', { name: 'No samples', exact: true })).toHaveCount(2);
    historySamples = [{ ...sample, memUsedBytes: null }];
    historyState = 'live';
    await page.evaluate(() => loadMachinesPanel());
    await expect(card.getByRole('img', { name: 'No samples', exact: true })).toHaveCount(1);
    await expect(card.locator('svg path')).toHaveCount(1);
    historySamples = [sample];
    await page.evaluate(() => loadMachinesPanel());
    await expect(card.locator('svg path')).toHaveCount(2);
    await expect(card.locator('svg path').first()).toHaveAttribute('d', 'M60.00 14.00 L60.01 14.00');
    const pathLength = await card.locator('svg path').first().evaluate(p => p.getTotalLength());
    expect(pathLength).toBeGreaterThan(0);

    // The shipped phone renderer uses the same retained sample data and history status.
    await page.addScriptTag({ url: new URL('/m/machines.js', page.url()).href });
    await page.addStyleTag({ url: new URL('/m/app.css', page.url()).href });
    await page.setViewportSize({ width: 430, height: 932 });
    await page.evaluate(({ machine, samples, now }) => {
      // The phone renderer installs ITS page state as _machinesPageState (public/m/machines.js
      // installPageSeams). The desktop-only access-block seam does not exist on the phone, so remove it
      // here: otherwise the desktop seam reads the phone's state, which has no access audit.
      window.machinesPageAccessBlockHtml = undefined;
      const esc = window.escHtml || (v => String(v == null ? '' : v));
      const history = { samples, latest: samples.at(-1), history: { state: 'cached', checkedAt: now, lastSampleAt: now } };
      const row = { ...machine, health: 'restarting' };
      // The phone passes each row its view-model card (public/m/machines.js listHtml); build it the same way.
      const facts = window.machinesFleetFacts({ machines: [row], histories: { [row.instanceId]: history }, self: null, pool: null }, now);
      const card = ((window.machinesViewModel(facts) || {}).cards || []).find((c) => !c.self && String(c.id) === String(row.instanceId));
      const html = window.CtmPhoneMachines.create({ now: () => now, esc }).machineCardHtml(row, history, card);
      const host = document.createElement('div');
      host.id = 'phone-metric-probe';
      host.style.cssText = 'position:fixed;inset:0;overflow:auto;z-index:10000;background:var(--bg);padding:12px';
      host.innerHTML = '<section id="phone-machines-card">' + html + '</section>';
      document.body.appendChild(host);
    }, { machine, samples: twoSamples, now });
    const probe = page.locator('#phone-metric-probe');
    await expect(probe.locator('svg path')).toHaveCount(2);
    await expect(probe.locator('.mp-spark-val').nth(1)).toHaveText('77%');
    // The phone card renders the SAME ⓘ (machinesCardDetailsHtml -> machinesCardFreshnessHtml →
    // machineInfoIconHtml), so the removed chip is asserted through the tooltip here too.
    await expect(probe.locator('.machine-info')).toHaveCount(1);
    await expect(probe.locator('.machine-info-tip')).toContainText('Chart history cached through');
    await expect(probe.getByText('History delayed', { exact: true })).toHaveCount(0);
    await shot('machine-history-retained-phone.png');
    expect(pageErrors).toEqual([]);
  });
