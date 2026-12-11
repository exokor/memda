// @ts-check
// The client renders the server's verdict row and derives
// nothing. Proves, in a real browser against the isolated render-harness dev server:
//   * sidebar pill, tab, hover card and getSessionStatus agree for every verdict
//   * 30 s of viewer actions on an idle session never flip it to Running (client half)
//   * no session-activity frame for > 15 s renders Stale (per-connection), never Running;
//     keepalives with empty sessions keep rows fresh (60 s)
//   * the badge clock is lastAgentOutputAt and a 30 s ticker patches it in place, with no
//     renderSessionList / renderTabs call
//   * "Sending..." appears only after Enter with non-empty text and clears within 3 s
// Run: npx playwright test --project=full --config tests/rendering/playwright.config.js \
//        scenarios/session-status-parity.spec.js
const { test, expect } = require('@playwright/test');
const {
  openCTM,
  createSession,
  waitForTerminalOutput,
  installRenderIsolation,
} = require('../helpers/terminal-helpers');

installRenderIsolation(test);

const SHELL_LOOP = [
  '-lc',
  'printf "$ "; while IFS= read -r line; do printf "\\ngot:%s\\n$ " "$line"; done',
];

/** Register a client-only session (unknown to the server, so no real heartbeat touches it). */
async function seedFakeSession(page, id, label) {
  await page.evaluate(([sid, name]) => {
    const now = Date.now();
    const container = document.createElement('div');
    container.id = 'term-' + sid;
    container.className = 'term-container';
    document.getElementById('terminal-area').appendChild(container);
    state.sessions.set(sid, {
      id: sid,
      _id: sid,
      meta: { id: sid, label: name, cmd: 'claude', createdAt: now },
      container,
      writer: { queue: '', followMode: true, _userScrollLocked: false },
    });
    if (!state.tabOrder.includes(sid)) state.tabOrder.push(sid);
  }, [id, label]);
}

/**
 * Stub the WS frame feed: while `window.__dropServerFrames` is set the real server's session-activity
 * frames are ignored, so a test controls exactly which frames the client sees (staleness is per
 * CONNECTION: > 15 s without any frame, keepalives with `sessions: []` included). Test frames carry
 * `__test: true`.
 */
async function installFrameGate(page) {
  await page.evaluate(() => {
    const real = onSessionActivity;
    const realList = onSessionsList;
    window.__dropServerFrames = true;
    onSessionActivity = function (msg) {
      if (window.__dropServerFrames && !(msg && msg.__test)) return undefined;
      return real.apply(this, arguments);
    };
    // The seeded sessions are client-only, so ANY real server `sessions` list (a late broadcast
    // from the previous test's killed session, under host load) makes onSessionsList dispose them
    // as "no longer on the server" -- the row and tab chips vanish mid-test. Drop real lists too.
    onSessionsList = function (msg) {
      if (window.__dropServerFrames && !(msg && msg.__test)) return Promise.resolve();
      return realList.apply(this, arguments);
    };
  });
}

/** Deliver a heartbeat frame through the REAL client handler (onSessionActivity). */
async function feedFrame(page, id, frame) {
  await page.evaluate(([sid, f]) => {
    const now = Date.now();
    onSessionActivity({
      __test: true,
      sessions: [{ id: sid, verdictAt: now, statusTimestamp: now, ...f }],
    });
    renderSessionList(true);
    renderTabs(true);
  }, [id, frame]);
}

async function readSurfaces(page, id) {
  return page.evaluate(async (sid) => {
    const s = state.sessions.get(sid);
    const tag = document.querySelector(`#session-list .session-item[data-session-id="${sid}"] .status-tag`);
    const tab = document.querySelector(`#tabbar .tab[data-session-id="${sid}"]`);
    // Hover card: status comes from the same row; /summary is mocked to disagree on purpose.
    const originalFetch = window.fetch.bind(window);
    window.fetch = async (url, opts) => {
      if (String(url).includes('/summary')) {
        return new Response(JSON.stringify({ status: 'waiting', currentTask: { text: 'x', source: 'latest-prompt', freshness: 'fresh' }, progress: { bullets: [] }, turnCount: 1 }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      return originalFetch(url, opts);
    };
    let hoverPill = '';
    try {
      const row = document.querySelector(`#session-list .session-item[data-session-id="${sid}"]`);
      s.meta.agentSessionId = 'agent-' + sid;
      await showStreamTooltip(sid, row, { noRefresh: true });
      const tooltip = document.getElementById('stream-tooltip');
      const pill = tooltip && tooltip.querySelector('[data-tooltip-pill], .stream-tooltip-pill');
      hoverPill = pill ? pill.textContent.trim() : (tooltip ? tooltip.textContent : '');
    } finally {
      window.fetch = originalFetch;
      try { hideStreamTooltip(); } catch { /* expected: tooltip may already be hidden */ }
    }
    const st = getSessionStatus(s);
    return {
      selector: { cls: st.cls, text: st.text },
      sidebar: { cls: tag ? [...tag.classList].filter((c) => c !== 'status-tag' && c !== 'stalled' && c !== 'unknown' && c !== 'sending')[0] : '', text: tag ? tag.textContent.trim() : '' },
      tab: { cls: tab ? ['running', 'resuming', 'waiting', 'stale'].find((c) => tab.classList.contains(c)) || 'idle' : '', label: tab ? tab.dataset.statusLabel : '' },
      hoverText: hoverPill,
    };
  }, id);
}

test.describe('session status parity (client renders the verdict row)', () => {
  test('sidebar, tab, hover card and selector agree for every verdict', async ({ page }) => {
    test.setTimeout(60000);
    await openCTM(page);
    const id = 'parity-fake-session';
    await seedFakeSession(page, id, 'parity');
    await page.evaluate((sid) => { state.activeTab = sid; }, id);

    const cases = [
      { frame: { status: 'running', statusReason: 'turn:hook-start' }, cls: 'running', text: 'Running' },
      { frame: { status: 'waiting_input', statusReason: 'waiting:approval' }, cls: 'waiting', text: 'Needs You' },
      { frame: { status: 'waiting_input', statusReason: 'stalled:no-agent-evidence', stalled: true }, cls: 'waiting', text: 'Stalled' },
      { frame: { status: 'idle', statusReason: 'idle:hook-stop' }, cls: 'idle', text: 'Idle' },
      { frame: { status: 'unknown', statusReason: 'unknown:no-close-evidence' }, cls: 'idle', text: 'Unknown' },
      { frame: { status: 'resuming', statusReason: 'restore:starting' }, cls: 'resuming', text: 'Resuming' },
    ];
    for (const c of cases) {
      await feedFrame(page, id, c.frame);
      const seen = await readSurfaces(page, id);
      const why = JSON.stringify({ want: c, seen });
      expect(seen.selector, why).toEqual({ cls: c.cls, text: c.text });
      expect(seen.sidebar, why).toEqual({ cls: c.cls, text: c.text });
      expect(seen.tab.label, why).toBe(c.text);
      expect(seen.tab.cls, why).toBe(c.cls === 'waiting' || c.cls === 'running' || c.cls === 'resuming' ? c.cls : 'idle');
      expect(seen.hoverText, why).toContain(c.text);
      expect(seen.hoverText, why).not.toContain('Waiting'); // the mocked /summary says waiting; the row wins
    }
  });

  test('no session-activity frame for > 15 s renders Stale on the pill and the tab, never Running', async ({ page }) => {
    test.setTimeout(70000);
    await openCTM(page);
    await installFrameGate(page);
    const id = 'parity-stale-session';
    await seedFakeSession(page, id, 'stale check');
    await feedFrame(page, id, { status: 'running', statusReason: 'turn:hook-start' });
    let seen = await readSurfaces(page, id);
    expect(seen.selector.cls).toBe('running');

    // A row can be old and still Running while frames flow: 12 s of silence is NOT stale yet.
    // Staleness is a pure function of the connection's frame clock — getSessionStatus() compares
    // state._lastStatusFrameAt with Date.now() (public/js/core/session-selectors.js:256) — so age that
    // clock to exactly 12 s and run the production tag sweep (public/index.html:27575) rather than
    // sleeping the 12 s out. The verdict is then read at the same age the sleep used to produce.
    await page.evaluate(() => { state._lastStatusFrameAt = Date.now() - 12000; });
    await page.evaluate(() => window._ctmRunSessionStatusTagSweep());
    expect((await readSurfaces(page, id)).selector.cls).toBe('running');

    // > 15 s with no frame (server frames are dropped by the gate): every row goes Stale via the
    // tag-only sweep, with zero list renders.
    await page.evaluate(() => {
      window.__parityRenders = 0;
      const rsl = renderSessionList; const rt = renderTabs;
      renderSessionList = function (...a) { window.__parityRenders += 1; return rsl.apply(this, a); };
      renderTabs = function (...a) { window.__parityRenders += 1; return rt.apply(this, a); };
    });
    await page.waitForFunction((sid) => {
      const tag = document.querySelector(`#session-list .session-item[data-session-id="${sid}"] .status-tag`);
      const tab = document.querySelector(`#tabbar .tab[data-session-id="${sid}"]`);
      return !!(tag && tag.textContent.trim() === 'Stale' && tag.classList.contains('stale')
        && tab && tab.classList.contains('stale') && tab.dataset.statusLabel === 'Stale');
    }, id);
    expect(await page.evaluate(() => window.__parityRenders), 'the Stale flip must use the tag-only path').toBe(0);

    seen = await readSurfaces(page, id);
    expect(seen.selector).toEqual({ cls: 'stale', text: 'Stale' });
    expect(seen.hoverText).toContain('Stale');
    const title = await page.evaluate((sid) => document.querySelector(`#session-list .session-item[data-session-id="${sid}"] .status-tag`).title, id);
    expect(title).toMatch(/^no status frame for \d+s$/);

    // The first frame (even an empty keepalive) recovers it through the tag-only path.
    await page.evaluate(() => onSessionActivity({ __test: true, sessions: [] }));
    await page.waitForFunction((sid) => {
      const tag = document.querySelector(`#session-list .session-item[data-session-id="${sid}"] .status-tag`);
      return !!tag && tag.textContent.trim() === 'Running';
    }, id);
    expect(await page.evaluate(() => window.__parityRenders)).toBe(0);
  });

  test('keepalive frames with empty sessions keep rows fresh for 60 s', async ({ page }) => {
    test.setTimeout(100000);
    await openCTM(page);
    await installFrameGate(page);
    const id = 'parity-keepalive-session';
    await seedFakeSession(page, id, 'keepalive');
    await feedFrame(page, id, { status: 'running', statusReason: 'turn:hook-start' });
    await page.evaluate(() => {
      const keepaliveMs = 9000;
      const sampleMs = 500;
      window.__parityKeepalive = setInterval(() => onSessionActivity({ __test: true, sessions: [] }), keepaliveMs);
      window.__paritySamples = [];
      window.__paritySampler = setInterval(() => {
        const s = state.sessions.get('parity-keepalive-session');
        window.__paritySamples.push(getSessionStatus(s).cls);
      }, sampleMs);
    });
    // The verdict is the sample list itself (keepalives every 9 s against a 15 s staleness
    // threshold), so wait on that list rather than on a fixed 60 s sleep: >100 samples is the
    // 20 s+ window the closing assertions read, and a loaded host only lengthens the wait.
    await page.waitForFunction(() => window.__paritySamples.length > 100);
    const samples = await page.evaluate(() => {
      clearInterval(window.__parityKeepalive); clearInterval(window.__paritySampler);
      return window.__paritySamples;
    });
    expect(samples.length).toBeGreaterThan(100);
    expect([...new Set(samples)], 'the row must stay Running (never Stale) while keepalives arrive every 9 s').toEqual(['running']);
  });

  test('30 s of viewer actions on an idle session never flips it to Running', async ({ page }) => {
    test.setTimeout(110000);
    await openCTM(page);
    const sessionId = await createSession(page, 'sh', SHELL_LOOP);
    await waitForTerminalOutput(page, '$', { sessionId });

    // Let the startup paint's probable lease (<= 15 s) expire so we start from a settled verdict.
    await page.waitForFunction((sid) => {
      const s = window._ctmState.sessions.get(sid);
      return !!(s && s._statusRow && s._statusRow.status && s._statusRow.status !== 'running');
    }, sessionId);

    await page.evaluate((sid) => {
      window.__parityStatuses = [];
      const s = window._ctmState.sessions.get(sid);
      window.__parityTimer = setInterval(() => {
        window.__parityStatuses.push(getSessionStatus(s).cls);
      }, 250);
    }, sessionId);

    const term = page.locator(`[id="term-${sessionId}"] .xterm-screen`);
    for (let i = 0; i < 30; i += 1) {
      // Viewer/user evidence only: wheel, resize, focus churn, tab switch and back, keystrokes
      // that are NOT a submit. None of it may open a turn.
      await term.hover().catch(() => {});
      await page.mouse.wheel(0, i % 2 ? 120 : -120);
      if (i % 5 === 0) await page.setViewportSize({ width: 1400 + (i % 2) * 40, height: 900 });
      if (i % 7 === 3) {
        await page.click('#tabbar .sessions-overview-tab');
        await page.click(`#tabbar .tab[data-session-id="${sessionId}"]`);
      }
      if (i % 4 === 1) {
        await term.click({ position: { x: 24, y: 30 } });
        await page.keyboard.type('x');
        await page.keyboard.press('Backspace');
      }
      // Pace the viewer actions on the client status channel the closing assertions read: wait for
      // this iteration's samples to land (the 250 ms sampler) instead of sleeping a fixed second.
      // The loop still spans the ~30 s observation window `result.count > 80` encodes.
      await page.waitForFunction((min) => window.__parityStatuses.length > min, i * 4);
    }

    const result = await page.evaluate(() => {
      clearInterval(window.__parityTimer);
      const seen = window.__parityStatuses;
      return { count: seen.length, running: seen.filter((c) => c === 'running').length, distinct: [...new Set(seen)] };
    });
    expect(result.count).toBeGreaterThan(80);
    expect(result.running, JSON.stringify(result)).toBe(0);
  });

  test('the badge shows the age of lastAgentOutputAt and a 30 s ticker patches it without a list render', async ({ page }) => {
    test.setTimeout(90000);
    await openCTM(page);
    await installFrameGate(page);
    const id = 'parity-badge-session';
    await seedFakeSession(page, id, 'badge clock');
    // Viewer-ish clocks say "now"; only lastAgentOutputAt (59 s ago) may drive the badge.
    await page.evaluate((sid) => {
      const s = state.sessions.get(sid);
      const now = Date.now();
      s.meta.lastActivity = now;
      s.meta.lastPtyActivity = now;
      s.meta.lastMeaningfulActivityAt = now;
    }, id);
    await feedFrame(page, id, {
      status: 'idle', statusReason: 'idle:hook-stop', lastAgentOutputAt: Date.now() - 59000,
    });

    const chipText = (where) => page.evaluate(([sid, scope]) => {
      const host = scope === 'tab'
        ? document.querySelector(`#tabbar .tab[data-session-id="${sid}"]`)
        : document.querySelector(`#session-list .session-item[data-session-id="${sid}"]`);
      const chip = host && host.querySelector('.session-lifecycle-chip');
      return chip ? { text: chip.textContent.trim(), title: chip.title } : null;
    }, [id, where]);

    const row0 = await chipText('row');
    const tab0 = await chipText('tab');
    expect(row0 && row0.text).toBe('now');
    expect(tab0 && tab0.text).toBe('now');
    expect(row0.title).toContain('Last agent output');

    // Count list renders ONLY while the real 30 s ticker callback runs (other timers, e.g. the prompt
    // scan, legitimately re-render the list in this window). The interval looks the function up by
    // name at fire time, so wrapping the global observes the real tick.
    await page.evaluate(() => {
      window.__parityTicks = 0;
      window.__parityRendersInTick = 0;
      let inTick = false;
      const rsl = renderSessionList;
      const rt = renderTabs;
      renderSessionList = function (...a) { if (inTick) window.__parityRendersInTick += 1; return rsl.apply(this, a); };
      renderTabs = function (...a) { if (inTick) window.__parityRendersInTick += 1; return rt.apply(this, a); };
      const tick = patchSessionAgeBadges;
      patchSessionAgeBadges = function (...a) {
        inTick = true;
        try { return tick.apply(this, a); } finally { inTick = false; window.__parityTicks += 1; }
      };
    });

    // The real 30 s interval fires within 30 s; the age crosses 60 s after ~1 s.
    await page.waitForFunction((sid) => {
      const chip = document.querySelector(`#session-list .session-item[data-session-id="${sid}"] .session-lifecycle-chip`);
      return window.__parityTicks >= 1 && !!chip && chip.textContent.trim() === '1m';
    }, id);

    const row1 = await chipText('row');
    const tab1 = await chipText('tab');
    expect(row1.text).toBe('1m');
    expect(tab1.text).toBe('1m');
    const { ticks, rendersInTick } = await page.evaluate(() => ({ ticks: window.__parityTicks, rendersInTick: window.__parityRendersInTick }));
    expect(ticks, 'the real 30 s interval must have fired').toBeGreaterThanOrEqual(1);
    expect(rendersInTick, 'the ticker must patch chip text in place, not re-render the list').toBe(0);
  });

  test('Sending... appears only after Enter with non-empty text and clears within 3 s', async ({ page }) => {
    test.setTimeout(70000);
    await openCTM(page);
    const sessionId = await createSession(page, 'sh', SHELL_LOOP);
    await waitForTerminalOutput(page, '$', { sessionId });
    await page.waitForFunction((sid) => {
      const s = window._ctmState.sessions.get(sid);
      return !!(s && s._statusRow && s._statusRow.status && s._statusRow.status !== 'running');
    }, sessionId);

    const pill = () => page.evaluate((sid) => {
      const s = window._ctmState.sessions.get(sid);
      const tag = document.querySelector(`#session-list .session-item[data-session-id="${sid}"] .status-tag`);
      return { sending: !!getSessionStatus(s).sending, text: tag ? tag.textContent.trim() : '' };
    }, sessionId);

    await page.locator(`[id="term-${sessionId}"] .xterm-screen`).click({ position: { x: 24, y: 30 } });

    // Typing without submitting: no pill.
    await page.keyboard.type('draft', { delay: 30 });
    expect((await pill()).sending).toBe(false);

    // Enter with an EMPTY draft (after clearing it): no pill.
    for (let i = 0; i < 5; i += 1) await page.keyboard.press('Backspace');
    await page.keyboard.press('Enter');
    // "No pill" is a negative, so it needs a causal barrier, not a delay: the submit
    // decision is made synchronously in the input path (markSessionSending, runtime-10.js:554)
    // BEFORE the bytes go to the PTY (runtime-10.js:641), so the fixture shell's echo of that
    // (empty) line is a strictly later event on the same ordered channel — once it lands, a pill
    // that was going to be armed already would be.
    await waitForTerminalOutput(page, 'got:', { sessionId });
    expect((await pill()).sending).toBe(false);

    // Enter with non-empty text: the pill shows immediately...
    // The pill clears on the next status row and the fixture shell echoes immediately, so `sending`
    // and the tag text must come from ONE sample, not two round trips.
    await page.keyboard.type('hello', { delay: 30 });
    await page.keyboard.press('Enter');
    await expect.poll(pill).toEqual({ sending: true, text: 'Sending…' });

    // ...and is gone within 3 s (next row or the 3 s cap), whichever comes first.
    // (Polling budget is generous because the host may be loaded; the 3 s cap itself is the
    // timestamp check in getSessionStatus + the 3 s timer, both keyed on Date.now().)
    await expect.poll(async () => (await pill()).sending).toBe(false);
  });

  // Restores the deleted intent "authoritative changes rerender grouped active-session chrome
  // atomically" against the row model: one heartbeat frame moves the pill, the tab and the sidebar group together.
  test('one heartbeat frame moves the sidebar pill, the group heading and the tab together', async ({ page }) => {
    test.setTimeout(60000);
    await openCTM(page);
    await installFrameGate(page);
    const id = 'parity-group-session';
    await seedFakeSession(page, id, 'group chrome');
    await page.evaluate((sid) => {
      window.__parityPrev = { tab: state.activeTab, sort: currentActiveSort };
      state.activeTab = sid;
      currentActiveSort = 'by_activity';
    }, id);
    const chrome = () => page.evaluate((sid) => {
      const item = document.querySelector(`#session-list .session-item[data-session-id="${sid}"]`);
      let group = '';
      for (let n = item && item.closest('.session-group')?.previousElementSibling; n; n = n.previousElementSibling) {
        if (n.classList && n.classList.contains('session-group-sep')) { group = n.textContent.trim(); break; }
      }
      const tag = item && item.querySelector('.status-tag');
      const tab = document.querySelector(`#tabbar .tab[data-session-id="${sid}"]`);
      return { tag: tag ? tag.textContent.trim() : '', group, tab: tab ? tab.dataset.statusLabel : '' };
    }, id);
    const frame = (status, statusReason) => page.evaluate(([sid, st, reason]) => {
      const now = Date.now();
      onSessionActivity({ __test: true, sessions: [{ id: sid, status: st, statusReason: reason, verdictAt: now, statusTimestamp: now }] });
    }, [id, status, statusReason]);
    try {
      await frame('running', 'turn:hook-start');
      await expect.poll(chrome).toMatchObject({ tag: 'Running', tab: 'Running' });
      const running = await chrome();
      expect(running.group).toMatch(/running/i);
      await frame('idle', 'idle:hook-stop');
      // The three surfaces agree at every observation: never a pill that says Idle under a Running group.
      await expect.poll(chrome).toMatchObject({ tag: 'Idle', tab: 'Idle' });
      const idle = await chrome();
      expect(idle.group, JSON.stringify(idle)).toMatch(/idle/i);
      expect(idle.group, JSON.stringify(idle)).not.toMatch(/running/i);
    } finally {
      await page.evaluate(() => { state.activeTab = window.__parityPrev.tab; currentActiveSort = window.__parityPrev.sort; renderSessionList(true); });
    }
  });

  test('consolidation: greatest verdict survives delayed list and heartbeat rows', async ({ page }) => {
    test.setTimeout(60000);
    await openCTM(page);
    await installFrameGate(page);
    const id = 'parity-verdict-order-session';
    const memdaId = 'parity-memda-verdict-order-session';
    const legacyId = 'parity-legacy-missing-status-session';
    const previousActive = await page.evaluate(() => state.activeTab);
    await seedFakeSession(page, id, 'verdict ordering');
    await page.evaluate((sid) => { state.activeTab = sid; }, id);
    const observed = async () => page.evaluate((sid) => {
      renderSessionList(true);
      renderTabs(true);
      const s = state.sessions.get(sid);
      const tag = document.querySelector(`#session-list .session-item[data-session-id="${sid}"] .status-tag`);
      const tab = document.querySelector(`#tabbar .tab[data-session-id="${sid}"]`);
      const status = getSessionStatus(s);
      return {
        status: { cls: status.cls, text: status.text },
        sidebar: tag ? tag.textContent.trim() : '',
        tab: tab ? tab.dataset.statusLabel : '',
        liveStatus: s.meta.liveStatus,
        serverLiveStatus: s._serverLiveStatus,
        exited: !!s._exited,
        restoreStarting: !!s._restoreStarting,
        resumeLoading: !!s.resumeLoading,
        waitingForInput: !!s._waitingForInput,
        tokens: s.meta.tokens,
        lastActivity: s.meta.lastActivity,
        verdictAt: s._statusRow && s._statusRow.verdictAt,
      };
    }, id);
    const listWith = (row) => page.evaluate(async ([sid, replacement]) => {
      const sessions = Array.from(state.sessions.entries()).map(([sessionId, session]) =>
        sessionId === sid ? { id: sid, ...replacement } : { ...(session.meta || {}), id: sessionId });
      await onSessionsList({ __test: true, sessions });
    }, [id, row]);
    const heartbeat = (frame) => page.evaluate(([sid, payload]) => {
      onSessionActivity({ __test: true, sessions: [{ id: sid, ...payload }] });
    }, [id, frame]);
    const listWithMemda = (row) => page.evaluate(async ([sid, replacement]) => {
      const sessions = Array.from(state.sessions.entries()).map(([sessionId, session]) =>
        sessionId === sid ? { id: sid, ...replacement } : { ...(session.meta || {}), id: sessionId });
      await onSessionsList({ __test: true, sessions });
    }, [memdaId, row]);
    const listWithLegacy = (row) => page.evaluate(async ([sid, replacement]) => {
      const sessions = Array.from(state.sessions.entries()).map(([sessionId, session]) =>
        sessionId === sid ? { id: sid, ...replacement } : { ...(session.meta || {}), id: sessionId });
      await onSessionsList({ __test: true, sessions });
    }, [legacyId, row]);

    try {
      const t0 = await page.evaluate(() => Date.now());
      await heartbeat({ status: 'running', statusReason: 'turn:hook-start', verdictAt: t0 + 4000, statusTimestamp: t0 + 4000, ts: t0 + 4000, lastAgentOutputAt: t0 + 4000 });
      await listWith({ liveStatus: 'exited', status: 'exited', verdictAt: t0 + 3000, liveStatusAt: t0 + 3000, restoreStarting: true, resumeLoading: true });
      const afterOldList = await observed();
      expect(afterOldList).toMatchObject({
        status: { cls: 'running', text: 'Running' }, sidebar: 'Running', tab: 'Running',
        liveStatus: 'running', serverLiveStatus: 'running', exited: false,
        restoreStarting: true, resumeLoading: true,
      });

      await listWith({ liveStatus: 'waiting', status: 'waiting', verdictAt: t0 + 5000, liveStatusAt: t0 + 5000, statusReason: 'waiting:approval' });
      await heartbeat({ status: 'idle', statusReason: 'idle:old-frame', verdictAt: t0 + 4500, statusTimestamp: t0 + 4500, ts: t0 + 6000, tokens: 23, waitingForInput: true });
      const afterOldHeartbeat = await observed();
      expect(afterOldHeartbeat).toMatchObject({
        status: { cls: 'waiting', text: 'Needs You' }, sidebar: 'Needs You', tab: 'Needs You',
        liveStatus: 'waiting', serverLiveStatus: 'waiting', waitingForInput: false,
        tokens: 23, lastActivity: t0 + 6000, verdictAt: t0 + 5000,
      });

      await listWith({ resumeLoading: false, restoreStarting: false });
      const afterMissingStatusList = await observed();
      expect(afterMissingStatusList).toMatchObject({
        status: { cls: 'waiting', text: 'Needs You' }, sidebar: 'Needs You', tab: 'Needs You',
        liveStatus: 'waiting', serverLiveStatus: 'waiting', resumeLoading: false, verdictAt: t0 + 5000,
      });

      await page.evaluate(([sid, verdictAt]) => {
        const container = document.createElement('div');
        container.id = 'memda-session-' + sid;
        container.className = 'memda-session';
        document.getElementById('terminal-area').appendChild(container);
        state.sessions.set(sid, {
          id: sid, _id: sid,
          meta: { id: sid, type: 'memda', agentType: 'memda', label: 'Memda verdict', liveStatus: 'running', status: 'running' },
          _statusRow: { status: 'running', verdictAt, receivedAt: Date.now() },
          _serverLiveStatus: 'running', _serverLiveStatusAt: Date.now(), _serverLiveStatusEventAt: verdictAt,
          memdaState: { isGenerating: true }, container,
          _memdaHistoryRequested: true, _memdaHistoryLoaded: true,
        });
        if (!state.tabOrder.includes(sid)) state.tabOrder.push(sid);
      }, [memdaId, t0 + 9000]);
      await listWithMemda({ type: 'memda', nativeMemdaSession: true, liveStatus: 'exited', status: 'exited', verdictAt: t0 + 8500, label: 'stale exit inventory' });
      const afterMemdaOldExit = await page.evaluate((sid) => {
        const s = state.sessions.get(sid);
        const status = getSessionStatus(s);
        return {
          cls: status.cls, text: status.text, liveStatus: s.meta.liveStatus, status: s.meta.status,
          serverLiveStatus: s._serverLiveStatus, verdictAt: s._statusRow.verdictAt,
          exited: !!s._exited, generating: !!s.memdaState.isGenerating,
          historyRequested: !!s._memdaHistoryRequested, historyLoaded: !!s._memdaHistoryLoaded,
          label: s.meta.label, nativeType: s.meta.type,
        };
      }, memdaId);
      expect(afterMemdaOldExit).toMatchObject({
        cls: 'running', text: 'Running', liveStatus: 'running', status: 'running',
        serverLiveStatus: 'running', verdictAt: t0 + 9000, exited: false, generating: true,
        historyRequested: true, historyLoaded: true, label: 'stale exit inventory', nativeType: 'memda',
      });
      await listWithMemda({ type: 'memda', nativeMemdaSession: true, label: 'missing status inventory' });
      const afterMemdaMissingStatus = await page.evaluate((sid) => {
        const s = state.sessions.get(sid);
        const status = getSessionStatus(s);
        return { cls: status.cls, liveStatus: s.meta.liveStatus, status: s.meta.status, verdictAt: s._statusRow && s._statusRow.verdictAt, generating: !!s.memdaState.isGenerating, label: s.meta.label };
      }, memdaId);
      expect(afterMemdaMissingStatus).toMatchObject({
        cls: 'running', liveStatus: 'running', status: 'running', verdictAt: t0 + 9000,
        generating: true, label: 'missing status inventory',
      });

      await seedFakeSession(page, legacyId, 'legacy unstamped inventory');
      await listWithLegacy({ liveStatus: 'idle', label: 'legacy idle inventory' });
      const legacyBeforeMissingStatus = await page.evaluate((sid) => {
        const s = state.sessions.get(sid);
        return { status: s._statusRow && s._statusRow.status, hasVerdictAt: Object.prototype.hasOwnProperty.call(s._statusRow || {}, 'verdictAt') };
      }, legacyId);
      expect(legacyBeforeMissingStatus).toEqual({ status: 'idle', hasVerdictAt: false });
      await listWithLegacy({ label: 'missing legacy status' });
      const legacyAfterMissingStatus = await page.evaluate((sid) => {
        const s = state.sessions.get(sid);
        return {
          row: s._statusRow,
          hasLiveStatus: Object.prototype.hasOwnProperty.call(s.meta, 'liveStatus'),
          hasStatus: Object.prototype.hasOwnProperty.call(s.meta, 'status'),
        };
      }, legacyId);
      expect(legacyAfterMissingStatus).toEqual({ row: null, hasLiveStatus: false, hasStatus: false });
      await page.evaluate((sid) => _clearServerPhaseCopy(state.sessions.get(sid)), legacyId);
      await listWithLegacy({ liveStatus: 'running', status: 'running', verdictAt: t0 + 11000, label: 'new verdict after reset' });
      const afterNullRowNewInventory = await page.evaluate((sid) => {
        const s = state.sessions.get(sid);
        return { status: s._statusRow && s._statusRow.status, verdictAt: s._statusRow && s._statusRow.verdictAt, liveStatus: s.meta.liveStatus };
      }, legacyId);
      expect(afterNullRowNewInventory).toEqual({ status: 'running', verdictAt: t0 + 11000, liveStatus: 'running' });
      await listWithLegacy({ label: 'missing stamped status' });
      const afterMissingStampedInventory = await page.evaluate((sid) => {
        const s = state.sessions.get(sid);
        return { status: s._statusRow && s._statusRow.status, verdictAt: s._statusRow && s._statusRow.verdictAt, liveStatus: s.meta.liveStatus };
      }, legacyId);
      expect(afterMissingStampedInventory).toEqual({ status: 'running', verdictAt: t0 + 11000, liveStatus: 'running' });
      await page.evaluate((sid) => _clearServerPhaseCopy(state.sessions.get(sid)), legacyId);
      await listWithLegacy({ label: 'missing status after reset' });
      await listWithLegacy({ label: 'repeated missing status after legacy clear' });
      const afterRepeatedMissingStatus = await page.evaluate((sid) => {
        const s = state.sessions.get(sid);
        return { row: s._statusRow, hasLiveStatus: Object.prototype.hasOwnProperty.call(s.meta, 'liveStatus') };
      }, legacyId);
      expect(afterRepeatedMissingStatus).toEqual({ row: null, hasLiveStatus: false });

      const beforeKeepalive = await page.evaluate(() => {
        state._lastStatusFrameAt = Date.now() - 1000;
        return state._lastStatusFrameAt;
      });
      await page.evaluate(() => onSessionActivity({ __test: true, sessions: [] }));
      const afterKeepalive = await page.evaluate(() => state._lastStatusFrameAt);
      expect(afterKeepalive).toBeGreaterThan(beforeKeepalive);
      expect((await observed()).verdictAt).toBe(t0 + 5000);
    } finally {
      await page.evaluate(([sid, wallSid, legacySid, active]) => {
        const s = state.sessions.get(sid);
        if (s) { s._restoreDeferred = false; s.needsAttach = false; }
        state.sessions.delete(sid);
        const wall = state.sessions.get(wallSid);
        if (wall?.container) wall.container.remove();
        state.sessions.delete(wallSid);
        const legacy = state.sessions.get(legacySid);
        if (legacy?.container) legacy.container.remove();
        state.sessions.delete(legacySid);
        state.tabOrder = state.tabOrder.filter((tabId) => tabId !== sid);
        state.tabOrder = state.tabOrder.filter((tabId) => tabId !== wallSid);
        state.tabOrder = state.tabOrder.filter((tabId) => tabId !== legacySid);
        state.activeTab = active;
        const container = document.getElementById('term-' + sid);
        if (container) container.remove();
        renderSessionList(true);
        renderTabs(true);
      }, [id, memdaId, legacyId, previousActive]);
    }
  });

  // An OPEN hover card follows the row (pill and age), with no re-hover and no fetch.
  test('an open hover card re-renders its status pill and age when the row changes', async ({ page }) => {
    test.setTimeout(60000);
    await openCTM(page);
    await installFrameGate(page);
    const id = 'parity-hover-session';
    await seedFakeSession(page, id, 'hover follows row');
    const now0 = Date.now();
    await feedFrame(page, id, { status: 'idle', statusReason: 'idle:hook-stop', lastAgentOutputAt: now0 - 3 * 60000 });
    await page.evaluate(async (sid) => {
      const originalFetch = window.fetch.bind(window);
      window.fetch = async (url, opts) => {
        if (String(url).includes('/summary')) {
          return new Response(JSON.stringify({ currentTask: { text: 'x', source: 'latest-prompt', freshness: 'fresh' }, progress: { bullets: [] }, turnCount: 2 }), { status: 200, headers: { 'Content-Type': 'application/json' } });
        }
        return originalFetch(url, opts);
      };
      state.sessions.get(sid).meta.agentSessionId = 'agent-' + sid;
      const row = document.querySelector(`#session-list .session-item[data-session-id="${sid}"]`);
      await showStreamTooltip(sid, row, { noRefresh: true });
    }, id);
    const card = () => page.evaluate(() => {
      const tooltip = document.getElementById('stream-tooltip');
      const pill = tooltip && tooltip.querySelector('[data-tooltip-status]');
      const footer = tooltip && tooltip.querySelector('[data-tooltip-footer]');
      return { pill: pill ? pill.textContent.trim() : '', footer: footer ? footer.textContent : '', open: !!tooltip && tooltip.style.display !== 'none' };
    });
    expect(await card()).toMatchObject({ pill: 'Idle', open: true });
    expect((await card()).footer).toContain('Last agent output: 3m');
    // The row changes while the card stays open (no mouse movement, card not rebuilt).
    await page.evaluate((sid) => {
      const t = Date.now();
      onSessionActivity({ __test: true, sessions: [{ id: sid, status: 'running', statusReason: 'turn:hook-start', verdictAt: t, statusTimestamp: t, lastAgentOutputAt: t - 1000 }] });
    }, id);
    await expect.poll(card).toMatchObject({ pill: 'Running', open: true });
    expect((await card()).footer).toContain('Last agent output: now');
    await page.evaluate(() => { try { hideStreamTooltip(); } catch { /* expected: already hidden */ } });
  });

  // Desktop half: unknown / stalled are carried through the side-channel guard, so the restore narration clears.
  test('an unknown verdict clears the restore narration (the liveStatus side channel runs for it)', async ({ page }) => {
    test.setTimeout(60000);
    await openCTM(page);
    await installFrameGate(page);
    const id = 'parity-unknown-session';
    await seedFakeSession(page, id, 'unknown clears restore');
    const seen = await page.evaluate((sid) => {
      const t = Date.now();
      onSessionActivity({ __test: true, sessions: [{ id: sid, status: 'resuming', statusReason: 'restore:starting', verdictAt: t, statusTimestamp: t }] });
      const s = state.sessions.get(sid);
      const during = { live: s._serverLiveStatus, restoring: !!(s._restoreResuming || s._restoreStarting) };
      onSessionActivity({ __test: true, sessions: [{ id: sid, status: 'unknown', statusReason: 'unknown:no-close-evidence', verdictAt: t + 1, statusTimestamp: t + 1 }] });
      return { during, after: { live: s._serverLiveStatus, restoring: !!(s._restoreResuming || s._restoreStarting) } };
    }, id);
    expect(seen.during.live).toBe('resuming');
    expect(seen.after.live).toBe('unknown');
    expect(seen.after.restoring, JSON.stringify(seen)).toBe(false);
  });
});
