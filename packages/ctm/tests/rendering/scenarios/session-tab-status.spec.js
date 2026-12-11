// @ts-check
const { test, expect } = require('@playwright/test');
const { openCTM, installRenderIsolation } = require('../helpers/terminal-helpers');
installRenderIsolation(test);

test.describe('Session tab status projection', () => {
  test.beforeEach(async ({ page }) => {
    await openCTM(page);
  });

  test('session tabs use the same resolved running status as the active sidebar', async ({ page }) => {
    const sid = 'tab-status-running-session';
    await page.evaluate((id) => {
      const now = Date.now();
      const container = document.createElement('div');
      container.id = 'term-' + id;
      container.className = 'term-container';
      document.getElementById('terminal-area').appendChild(container);
      state.sessions.set(id, {
        id,
        _id: id,
        meta: {
          id,
          label: 'tab status running',
          cmd: 'codex',
          createdAt: now,
          lastActivity: now,
          lastPtyActivity: now,
        },
        container,
        writer: { queue: '', followMode: true, _userScrollLocked: false },
      });
      // The client renders the server verdict row; it derives nothing.
      applyStatusRow(state.sessions.get(id), {
        status: 'running', statusReason: 'turn:hook-start', verdictAt: now, statusTimestamp: now,
      });
      state.tabOrder = [id];
      state.activeTab = id;
      renderSessionList(true);
      renderTabs(true);
    }, sid);

    const tab = page.locator(`#tabbar .tab[data-session-id="${sid}"]`);
    const sidebarRow = page.locator(`#session-list .session-item[data-session-id="${sid}"]`);
    await expect(tab).toHaveClass(/running/);
    await expect(tab).toHaveAttribute('data-status-bucket', 'running');
    await expect(sidebarRow).toHaveClass(/running/);
    await expect(sidebarRow).toHaveAttribute('data-status-bucket', 'running');

    await page.evaluate((id) => {
      const now = Date.now();
      const s = state.sessions.get(id);
      applyStatusRow(s, { status: 'idle', statusReason: 'idle:hook-stop', verdictAt: now, statusTimestamp: now });
      refreshSessionStatusTags({ allowGroupedClassUpdate: true });
    }, sid);

    await expect(tab).not.toHaveClass(/running/);
    await expect(tab).toHaveAttribute('data-status-bucket', 'idle');
  });
});

// A Running row declared by background work reads
// "bg shell" / "bg ×N" under the Running group, the pill is not truncated, and the hover card lists each task.
test.describe('Background work pill and hover card', () => {
  test.beforeEach(async ({ page }) => {
    await openCTM(page);
  });

  const seed = (page, id, tasks, reason) => page.evaluate(({ id, tasks, reason }) => {
    const now = Date.now();
    const container = document.createElement('div');
    container.id = 'term-' + id;
    container.className = 'term-container';
    document.getElementById('terminal-area').appendChild(container);
    state.sessions.set(id, {
      id,
      _id: id,
      meta: { id, label: 'bg work ' + id, cmd: 'claude', agentSessionId: 'agent-' + id, createdAt: now, lastActivity: now, lastPtyActivity: now },
      container,
      writer: { queue: '', followMode: true, _userScrollLocked: false },
    });
    const types = {};
    for (const t of tasks) types[t.type] = (types[t.type] || 0) + 1;
    applyStatusRow(state.sessions.get(id), {
      status: 'running',
      statusReason: reason,
      verdictAt: now,
      statusTimestamp: now,
      backgroundWork: { count: tasks.length, types, tasks: tasks.map((t, i) => ({ id: 't' + i, since: now - 90_000, ...t })), observedAt: now, declared: true },
    });
    state.tabOrder = [id];
    state.activeTab = id;
    state.sidebarCollapsed = false;
    document.getElementById('sidebar').classList.remove('collapsed');
    renderSessionList(true);
    renderTabs(true);
  }, { id, tasks, reason });

  const pill = (page, id) => page.locator(`#session-list .session-item[data-session-id="${id}"] .status-tag`);

  test('one shell reads "bg shell" under Running, not truncated; three entries read "bg x3"', async ({ page }) => {
    const id = 'bg-pill-one-shell';
    await seed(page, id, [{ type: 'shell', label: 'npm run dev -- --port 4100' }], 'background:shell');
    const row = page.locator(`#session-list .session-item[data-session-id="${id}"]`);
    await expect(row).toHaveAttribute('data-status-bucket', 'running');
    await expect(pill(page, id)).toHaveText('bg shell');
    await expect.poll(() => pill(page, id).evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
    await expect(pill(page, id)).toHaveAttribute('title', /shell: npm run dev -- --port 4100 \u00b7 1m/);

    const id3 = 'bg-pill-three';
    await seed(page, id3, [
      { type: 'shell', label: 'sleep 1' }, { type: 'subagent', label: 'review the diff' }, { type: 'shell', label: 'sleep 3' },
    ], 'background:mixed');
    await expect(pill(page, id3)).toHaveText('bg \u00d73');
    await expect.poll(() => pill(page, id3).evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
  });

  test('the hover card lists each task with its label and age, escaped, and follows the row', async ({ page }) => {
    const id = 'bg-hover-card';
    await seed(page, id, [
      { type: 'shell', label: '<img src=x onerror=window.__bgxss=1> sleep 600' },
      { type: 'subagent', label: 'x'.repeat(200) },
    ], 'background:mixed');
    await page.evaluate(async (sid) => {
      const originalFetch = window.fetch.bind(window);
      window.fetch = async (url, opts) => (String(url).includes('/summary')
        ? new Response(JSON.stringify({ status: 'running', currentTask: { text: 'task' }, progress: { bullets: [] }, turnCount: 1 }), { status: 200, headers: { 'Content-Type': 'application/json' } })
        : originalFetch(url, opts));
      await showStreamTooltip(sid, document.querySelector(`#session-list .session-item[data-session-id="${sid}"]`), { noRefresh: true });
    }, id);
    const card = page.locator('#stream-tooltip [data-tooltip-background]');
    await expect(card).toContainText('Background work');
    const labels = card.locator('[data-tooltip-background-label]');
    await expect(labels).toHaveCount(2);
    await expect(labels.nth(0)).toHaveText('<img src=x onerror=window.__bgxss=1> sleep 600');
    await expect(card).toContainText('1m ago');
    expect((await labels.nth(1).textContent()).length).toBeLessThanOrEqual(80);
    expect(await page.evaluate(() => window.__bgxss)).toBeUndefined();

    await page.evaluate((sid) => {
      const now = Date.now();
      applyStatusRow(state.sessions.get(sid), { status: 'idle', statusReason: 'idle:hook-stop', verdictAt: now, statusTimestamp: now, backgroundWork: null });
      _syncStreamTooltipStatus();
    }, id);
    await expect(page.locator('#stream-tooltip [data-tooltip-background]')).toHaveCount(0);
  });
});

// Regression guard for the active tab's title: switching
// `.tab.active .tab-label` from overflow:visible/clip to hidden/ellipsis left
// the active tab sharing the crowded 120px floor with every other tab — the
// session you are IN was ellipsized down to a single character.
//
// The contract has two halves, and a fix that satisfies only one is not a fix:
//   1. the active tab's title is never ellipsized, and
//   2. it achieves that inside its own box — never painted over its neighbour
//      (the "floating overlay" that overflow:visible reintroduces).
// ─────────────────────────────────────────────────────────────────────────────
// Shared seeding for the tab-strip layout tests below.
//
// `POSITIVE_TITLE` is the crowding title: short enough that the ACTIVE tab can show all of it
// inside the title room (min(420px, 50%)) while its peers cannot.
//
// The strip is only "crowded" once the tabs hit the shared `.tab { min-width: 120px }` floor —
// flex items otherwise shrink to fit exactly and the strip never overflows. `TAB_ROOM_COUNT` is
// therefore chosen so `count x 120px` exceeds the strip at a 1400 px viewport (12 would be the
// bare minimum; 16 leaves margin for the strip's own affordances).
const TAB_ROOM_COUNT = 16;
const POSITIVE_TITLE = 'fs watcher - new session';
const OVERLONG_TITLE = 'fs watcher - new session ' + 'with a deliberately overlong title segment '.repeat(2);

async function seedTabRoom(page, activeTitle) {
  return page.evaluate(({ title, count }) => {
    const area = document.getElementById('terminal-area');
    const now = Date.now();
    const ids = [];
    for (let i = 0; i < count; i += 1) {
      const id = 'tab-room-' + String(i).padStart(2, '0');
      ids.push(id);
      const container = document.createElement('div');
      container.id = 'term-' + id;
      container.className = 'term-container';
      area.appendChild(container);
      const active = i === 0;
      state.sessions.set(id, {
        id,
        _id: id,
        meta: {
          id,
          // Peers carry long labels so every tab reaches the shared 120 px floor.
          label: active ? title : ('crowded peer session ' + i + ' with a name that cannot fit'),
          cmd: 'claude',
          createdAt: now - 60 * 60 * 1000,
          lastActivity: now - 42 * 60 * 1000,
          // sessionRecency reads lastAgentOutputAt; without it the chip falls back to createdAt.
          lastAgentOutputAt: now - 42 * 60 * 1000,
          lastPtyActivity: now - 42 * 60 * 1000,
          idleMin: 42,
          rssMB: 512,
          // The active tab carries all three chips — branch, machine and lifecycle.
          ...(active ? {
            branch: 'worktree-fs-watcher',
            machine: 'laptop-a',
            machineName: 'studio-a',
            lifecycleState: 'deferred',
            restoreDeferred: true,
          } : {}),
        },
        container,
        writer: { queue: '', followMode: true, _userScrollLocked: false },
        _serverLiveStatus: 'idle',
        _serverLiveStatusAt: now,
      });
    }
    state.tabOrder = ids;
    state.activeTab = ids[0];
    renderTabs(true);
    updateTabTitleTooltips();
    return ids;
  }, { title: activeTitle, count: TAB_ROOM_COUNT });
}

test.describe('Selected tab is projected onto the strip (warm path)', () => {
  test.beforeEach(async ({ page }) => {
    await openCTM(page);
  });

  // Before this change `_selectWarmSession` marked the tab with
  // `tabs[state.tabOrder.indexOf(id)]` — an index into `#tabbar .tab`, which also holds the
  // pinned Overview tab, so it was off by one — and never asked the strip to scroll. With a
  // crowded strip the freshly selected session stayed off-screen.
  const WARM_COUNT = 110;
  const SELECTED = 'warm-tab-099';
  const SIBLING = 'warm-tab-098';

  const settle = (page) => page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));

  async function seedWarmTabs(page, count) {
    return page.evaluate((count) => {
      const area = document.getElementById('terminal-area');
      const now = Date.now();
      const ids = [];
      for (let i = 0; i < count; i += 1) {
        const id = 'warm-tab-' + String(i).padStart(3, '0');
        ids.push(id);
        const container = document.createElement('div');
        container.id = 'term-' + id;
        container.className = 'term-container';
        area.appendChild(container);
        state.sessions.set(id, {
          id,
          _id: id,
          meta: { id, label: 'warm session ' + i, cmd: 'codex', createdAt: now, lastActivity: now, lastPtyActivity: now },
          container,
          writer: { queue: '', followMode: true, _userScrollLocked: false },
        });
      }
      state.tabOrder = ids;
      state.activeTab = ids[0];
      renderTabs(true);
      return ids;
    }, count);
  }

  // Wait out renderTabs' own rAF step and park the strip at its left edge, so the only thing
  // that can move it afterwards is the projection under test.
  async function parkStrip(page) {
    await settle(page);
    await page.evaluate(() => { document.getElementById('tabbar-scroll').scrollLeft = 0; });
    await settle(page);
  }

  test('props the selected tab by id and scrolls it into view', async ({ page }) => {
    await seedWarmTabs(page, WARM_COUNT);
    await parkStrip(page);
    await page.evaluate(({ selected, sibling }) => {
      for (const id of [selected, sibling]) {
        document.querySelector(`#tabbar .tab[data-session-id="${id}"]`)?.classList.add('waiting');
      }
    }, { selected: SELECTED, sibling: SIBLING });

    const before = await page.evaluate((id) => {
      const strip = document.getElementById('tabbar-scroll');
      const tab = document.querySelector(`#tabbar .tab[data-session-id="${id}"]`);
      const cRect = strip.getBoundingClientRect();
      return tab ? { tabRight: tab.getBoundingClientRect().right, stripRight: cRect.right, scrollLeft: strip.scrollLeft } : null;
    }, SELECTED);
    expect(before, 'precondition: the strip holds the 110th tab').toBeTruthy();
    expect(before.tabRight, 'precondition: the selected tab starts off-screen').toBeGreaterThan(before.stripRight);
    expect(before.scrollLeft, 'precondition: the strip starts parked at its left edge').toBe(0);

    const immediate = await page.evaluate((id) => {
      _projectTabStripSelection(id);
      return new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => {
        resolve({ active: document.querySelector(`#tabbar .tab[data-session-id="${id}"]`).classList.contains('active') });
      })));
    }, SELECTED);

    expect(immediate.active, 'the selected tab carries .active').toBe(true);
    const marks = await page.evaluate(({ selected, sibling }) => ({
      activeCount: document.querySelectorAll('#tabbar .tab.active[data-session-id]').length,
      selected: document.querySelector(`#tabbar .tab[data-session-id="${selected}"]`).classList.contains('active'),
      waitingSelected: document.querySelector(`#tabbar .tab[data-session-id="${selected}"]`).classList.contains('waiting'),
      waitingSibling: document.querySelector(`#tabbar .tab[data-session-id="${sibling}"]`).classList.contains('waiting'),
      overviewActive: document.querySelector('#tabbar .tab.pinned-tab')?.classList.contains('active') ?? null,
    }), { selected: SELECTED, sibling: SIBLING });
    expect(marks.activeCount, 'exactly one session tab is active').toBe(1);
    expect(marks.overviewActive, 'the projection clears .active from the Overview tab').toBe(false);
    expect(marks.waitingSelected, 'the selection clears the stale waiting badge on the selected tab').toBe(false);
    expect(marks.waitingSibling, 'a sibling tab keeps its waiting badge').toBe(true);

    // #tabbar-scroll is `scroll-behavior: smooth`, so await the animation rather than a frame.
    await page.waitForFunction((id) => {
      const strip = document.getElementById('tabbar-scroll');
      const tab = document.querySelector(`#tabbar .tab[data-session-id="${id}"]`);
      if (!tab) return false;
      const cRect = strip.getBoundingClientRect();
      const tRect = tab.getBoundingClientRect();
      return tRect.left >= cRect.left - 1 && tRect.right <= cRect.right + 1;
    }, SELECTED);

    const after = await page.evaluate((id) => {
      const strip = document.getElementById('tabbar-scroll');
      const tab = document.querySelector(`#tabbar .tab[data-session-id="${id}"]`);
      const cRect = strip.getBoundingClientRect();
      const tRect = tab.getBoundingClientRect();
      return { scrollLeft: strip.scrollLeft, tabLeft: tRect.left, tabRight: tRect.right, cLeft: cRect.left, cRight: cRect.right };
    }, SELECTED);
    expect(after.scrollLeft, 'the strip really moved').toBeGreaterThan(0);
    expect(after.tabLeft, `the selected tab (${Math.round(after.tabLeft)}) is inside the strip (${Math.round(after.cLeft)}..${Math.round(after.cRight)})`).toBeGreaterThanOrEqual(after.cLeft - 1);
    expect(after.tabRight).toBeLessThanOrEqual(after.cRight + 1);
  });

  test('a wheel gesture in the same frame owns the viewport instead', async ({ page }) => {
    await seedWarmTabs(page, WARM_COUNT);
    await parkStrip(page);

    await page.evaluate((id) => {
      const strip = document.getElementById('tabbar-scroll');
      _projectTabStripSelection(id);
      // `#tabbar-scroll`'s own wheel listener bumps _tabbarScrollInteractionEpoch and scrolls.
      strip.dispatchEvent(new WheelEvent('wheel', { deltaY: 240, bubbles: true, cancelable: true }));
    }, SELECTED);

    // #tabbar-scroll is `scroll-behavior: smooth`, so wait for the position to settle rather than for
    // a fixed delay: two consecutive equal reads (with the strip already moved) mean the animation is
    // done and no auto-scroll is still in flight.
    await page.waitForFunction(() => {
      const strip = document.getElementById('tabbar-scroll');
      const previous = strip.__previousScrollLeft;
      strip.__previousScrollLeft = strip.scrollLeft;
      return strip.scrollLeft > 0 && previous === strip.scrollLeft;
    });
    const after = await page.evaluate((id) => {
      const strip = document.getElementById('tabbar-scroll');
      const tab = document.querySelector(`#tabbar .tab[data-session-id="${id}"]`);
      const cRect = strip.getBoundingClientRect();
      const tRect = tab.getBoundingClientRect();
      return {
        scrollLeft: strip.scrollLeft,
        tabOffsetLeft: tab.offsetLeft,
        inView: tRect.left >= cRect.left - 1 && tRect.right <= cRect.right + 1,
      };
    }, SELECTED);

    // The wheel moved the strip by its own 240 px delta; the auto-scroll to the 110th tab (~12 000 px)
    // was suppressed, because the interaction epoch no longer matched the one captured at request.
    expect(after.scrollLeft, `the wheel moved the strip itself (${after.scrollLeft})`).toBeGreaterThan(0);
    expect(after.scrollLeft, `the strip stopped near the wheel position (${after.scrollLeft}), not at the selected tab (${after.tabOffsetLeft})`).toBeLessThan(1000);
    expect(after.inView, 'the selected tab was NOT scrolled into view — the user owns the viewport').toBe(false);
  });
});

test.describe('Active tab title legibility', () => {
  test.beforeEach(async ({ page }) => {
    await openCTM(page);
  });

  test('the active tab title is fully readable when the strip is crowded', async ({ page }) => {
    await page.setViewportSize({ width: 1100, height: 700 });
    const activeId = await page.evaluate(() => {
      const area = document.getElementById('terminal-area');
      const now = Date.now();
      const ids = [];
      for (let i = 0; i < 10; i += 1) {
        const id = 'tab-title-crowd-' + String(i).padStart(2, '0');
        ids.push(id);
        const container = document.createElement('div');
        container.id = 'term-' + id;
        container.className = 'term-container';
        area.appendChild(container);
        state.sessions.set(id, {
          id,
          _id: id,
          meta: {
            id,
            // Long enough that it cannot fit the shared 120px floor, short enough
            // that an appropriately sized active tab shows all of it.
            label: 'active session title ' + i,
            cmd: 'codex',
            createdAt: now,
            lastActivity: now - (i * 60000),
            lastPtyActivity: now - (i * 60000),
          },
          container,
          writer: { queue: '', followMode: true, _userScrollLocked: false },
        });
      }
      state.tabOrder = ids;
      // Activate through the app's own entry point so the tab bar is shown
      // exactly as it is for a real session selection.
      activateTab(ids[0]);
      renderTabs(true);
      updateTabTitleTooltips();
      return ids[0];
    });

    const m = await page.evaluate((id) => {
      const tab = document.querySelector('#tabbar .tab[data-session-id="' + id + '"]');
      const label = tab.querySelector('.tab-label');
      const next = tab.nextElementSibling;
      const strip = document.getElementById('tabbar-scroll');
      return {
        needed: label.scrollWidth,
        shown: label.clientWidth,
        title: label.dataset.fullTitle,
        tabRight: tab.getBoundingClientRect().right,
        nextLeft: next ? next.getBoundingClientRect().left : Number.POSITIVE_INFINITY,
        crowded: strip.scrollWidth > strip.clientWidth,
      };
    }, activeId);

    // Precondition: the strip really is crowded, otherwise this proves nothing.
    expect(m.crowded, 'the tab strip must be crowded for this test to mean anything').toBe(true);
    expect(
      m.needed,
      `active tab title "${m.title}" needs ${m.needed}px but only ${m.shown}px is shown`,
    ).toBeLessThanOrEqual(m.shown + 1);
    expect(
      m.tabRight,
      'the active tab must show its title inside its own box, not over its neighbour',
    ).toBeLessThanOrEqual(m.nextLeft + 1);
  });

  // ── Active-tab room ────────────────────────────────────────────────────────────
  // The active tab gets its own room (max-width: min(420px, 50%)); the title inside
  // it wins (chips shrink 50x before the label ellipsizes); and it gets a fill in the selection's
  // hue instead of the 1.17:1 `--bg-light`. These three tests pin each half.

  test('in the active tab the title is whole, and the branch/machine/lifecycle chips keep their minimums', async ({ page }) => {
    await page.setViewportSize({ width: 1400, height: 700 });
    const ids = await seedTabRoom(page, POSITIVE_TITLE);

    const m = await page.evaluate((id) => {
      const tab = document.querySelector(`#tabbar .tab[data-session-id="${id}"]`);
      const label = tab.querySelector('.tab-label');
      const next = tab.nextElementSibling;
      const strip = document.getElementById('tabbar-scroll');
      const machine = tab.querySelector(':scope > .machine-chip');
      const cs = machine ? getComputedStyle(machine) : null;
      return {
        needed: label.scrollWidth,
        shown: label.clientWidth,
        title: label.dataset.fullTitle,
        tabRight: tab.getBoundingClientRect().right,
        nextLeft: next ? next.getBoundingClientRect().left : Number.POSITIVE_INFINITY,
        crowded: strip.scrollWidth > strip.clientWidth,
        branchText: tab.querySelector(':scope > .branch-badge')?.textContent ?? null,
        lifecycleText: tab.querySelector(':scope > .session-lifecycle-chip')?.textContent ?? null,
        machineWidth: machine ? machine.getBoundingClientRect().width : null,
        machineFontSize: cs ? parseFloat(cs.fontSize) : null,
        machineText: machine?.textContent ?? null,
      };
    }, ids[0]);

    test.info().attach('active-tab.json', { body: Buffer.from(JSON.stringify(m, null, 2)), contentType: 'application/json' });

    expect(m.crowded, 'the tab strip must be crowded for this test to mean anything').toBe(true);
    // All three chips are on the active tab, so "the title wins" is a live question.
    expect(m.branchText, 'the active tab carries a branch badge').toBeTruthy();
    expect(m.machineText, 'the active tab carries a machine chip').toContain('studio-a');
    expect(m.lifecycleText, 'the active tab carries a lifecycle chip').toContain('deferred');

    // The active title is fully readable...
    expect(m.needed, `active tab title "${m.title}" needs ${m.needed}px but only ${m.shown}px is shown`).toBeLessThanOrEqual(m.shown + 1);
    // ...inside its own box, never painted over its neighbour.
    expect(m.tabRight, 'the active tab must show its title inside its own box, not over its neighbour').toBeLessThanOrEqual(m.nextLeft + 1);
    // The chips still read at their declared floor (`.tab > .machine-chip { min-width: 2.6em }`).
    expect(m.machineWidth, `the machine chip (${m.machineWidth}px) keeps its 2.6em floor`).toBeGreaterThanOrEqual(2.6 * m.machineFontSize - 0.5);
  });

  test('an overlong title ellipsizes inside its room instead of pushing the strip around', async ({ page }) => {
    await page.setViewportSize({ width: 1400, height: 700 });
    const ids = await seedTabRoom(page, OVERLONG_TITLE);

    const m = await page.evaluate((id) => {
      const tab = document.querySelector(`#tabbar .tab[data-session-id="${id}"]`);
      const label = tab.querySelector('.tab-label');
      const next = tab.nextElementSibling;
      const strip = document.getElementById('tabbar-scroll');
      return {
        titleLength: label.dataset.fullTitle.length,
        width: tab.getBoundingClientRect().width,
        stripWidth: strip.clientWidth,
        needed: label.scrollWidth,
        shown: label.clientWidth,
        tabRight: tab.getBoundingClientRect().right,
        nextLeft: next ? next.getBoundingClientRect().left : Number.POSITIVE_INFINITY,
      };
    }, ids[0]);

    test.info().attach('active-tab-2.json', { body: Buffer.from(JSON.stringify(m, null, 2)), contentType: 'application/json' });

    // Precondition: the title really is long enough to matter.
    expect(m.titleLength).toBeGreaterThan(100);
    // `max-width: min(420px, 50%)`.
    expect(m.width, `the active tab is capped at 420px (got ${m.width})`).toBeLessThanOrEqual(420.5);
    expect(m.width, `the active tab is capped at half the strip (got ${m.width} vs ${m.stripWidth / 2})`).toBeLessThanOrEqual((m.stripWidth / 2) + 0.5);
    // …and the overlong title takes the leftover, so it ellipsizes rather than overflowing the cap.
    expect(m.needed, `the overlong title (${m.needed}px) is ellipsized into ${m.shown}px`).toBeGreaterThan(m.shown);
    expect(m.tabRight, 'the capped active tab still does not paint over its neighbour').toBeLessThanOrEqual(m.nextLeft + 1);
  });

  test('the active fill separates from the strip and keeps the title at AA, in both themes', async ({ page }) => {
    await page.setViewportSize({ width: 1400, height: 700 });
    const ids = await seedTabRoom(page, POSITIVE_TITLE);

    const read = (id) => page.evaluate((sid) => {
      // `color-mix()` computes to `color(srgb r g b)` in Chromium, but a plain declaration still
      // computes to `rgb()`. Parse both, so this test does not silently pass on a parse failure.
      const parse = (css) => {
        if (!css) return null;
        let m = /^rgba?\(([^)]+)\)$/i.exec(css.trim());
        if (m) {
          const p = m[1].split(/[,\s/]+/).filter(Boolean).map(Number);
          return { r: p[0], g: p[1], b: p[2], a: p.length > 3 && Number.isFinite(p[3]) ? p[3] : 1 };
        }
        m = /^color\(srgb\s+([^)]+)\)$/i.exec(css.trim());
        if (m) {
          const p = m[1].split(/[\s/]+/).filter(Boolean).map(Number);
          return { r: p[0] * 255, g: p[1] * 255, b: p[2] * 255, a: p.length > 3 && Number.isFinite(p[3]) ? p[3] : 1 };
        }
        return null;
      };
      const lum = (c) => {
        const f = (v) => { const s = v / 255; return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4; };
        return 0.2126 * f(c.r) + 0.7152 * f(c.g) + 0.0722 * f(c.b);
      };
      const contrast = (a, b) => {
        const la = lum(a); const lb = lum(b);
        return (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05);
      };
      const tab = document.querySelector(`#tabbar .tab[data-session-id="${sid}"]`);
      const label = tab.querySelector('.tab-label');
      const tabBgCss = getComputedStyle(tab).backgroundColor;
      const labelCss = getComputedStyle(label).color;
      // The strip itself is transparent; walk up to the first fully opaque ancestor.
      let node = document.getElementById('tabbar-scroll');
      let stripCss = null;
      while (node) {
        const c = parse(getComputedStyle(node).backgroundColor);
        if (c && c.a >= 0.999) { stripCss = getComputedStyle(node).backgroundColor; break; }
        node = node.parentElement;
      }
      const tabBg = parse(tabBgCss);
      const stripBg = parse(stripCss);
      const labelC = parse(labelCss);
      return {
        theme: document.documentElement.dataset.theme || 'dark',
        tabBgCss, stripCss, labelCss,
        parsed: { tabBg, stripBg, labelC },
        fillContrast: tabBg && stripBg ? contrast(tabBg, stripBg) : null,
        textContrast: tabBg && labelC ? contrast(labelC, tabBg) : null,
        fillRgb: tabBg ? [tabBg.r, tabBg.g, tabBg.b].map((v) => Math.round(v)) : null,
        stripRgb: stripBg ? [stripBg.r, stripBg.g, stripBg.b].map((v) => Math.round(v)) : null,
      };
    }, id);

    // `.tab` carries `transition: color/background-color/border-color 0.1s`; a read that lands
    // mid-flight reports the previous theme's colour serialized in oklab rather than the settled
    // value. These assertions are about the settled static colour, so take the transition out.
    await page.addStyleTag({ content: '*, *::before, *::after { transition: none !important; animation: none !important; }' });

    const dark = await read(ids[0]);
    test.info().attach('dark.json', { body: Buffer.from(JSON.stringify(dark, null, 2)), contentType: 'application/json' });
    expect(dark.parsed.tabBg, `active tab background parsed (${dark.tabBgCss})`).toBeTruthy();
    expect(dark.parsed.stripBg, `strip background parsed (${dark.stripCss})`).toBeTruthy();
    expect(dark.parsed.labelC, `label color parsed (${dark.labelCss})`).toBeTruthy();
    // The fill must actually separate from the strip (the old `--bg-light` was 1.17:1).
    expect(dark.fillContrast, `active fill ${dark.tabBgCss} vs strip ${dark.stripCss}`).toBeGreaterThanOrEqual(1.5);
    // …and the title on it must stay AA.
    expect(dark.textContrast, `label ${dark.labelCss} on ${dark.tabBgCss}`).toBeGreaterThanOrEqual(4.5);

    await page.evaluate(() => { document.documentElement.dataset.theme = 'light'; });
    // A frame barrier, not a sleep: with transitions off the new theme is applied at the next recalc.
    await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
    const light = await read(ids[0]);
    test.info().attach('light.json', { body: Buffer.from(JSON.stringify(light, null, 2)), contentType: 'application/json' });
    expect(light.theme, 'the light theme is active').toBe('light');
    expect(light.textContrast, `label ${light.labelCss} on ${light.tabBgCss}`).toBeGreaterThanOrEqual(4.5);
    expect(
      light.fillRgb && light.stripRgb && light.fillRgb.some((v, i) => Math.abs(v - light.stripRgb[i]) > 2),
      `the light-mode active fill (${light.tabBgCss}) differs from the strip (${light.stripCss})`,
    ).toBe(true);
  });
});

// The warm-selection source guard lives in tests/tab-title-tooltips-phases.test.js (commit gate).

// ── Session tab title room ──
// At the shared `.tab { min-width: 120px }` floor the icon, the branch badge, the machine chip, the
// lifecycle chip and an invisible-but-reserved 18px close button leave almost no room for the title.
// The rules under test: on a CLIPPED INACTIVE tab the branch badge and
// the lifecycle chip take no width, the machine chip keeps a glyph box, and the close button floats; the
// active tab is untouched. Tabs are built by the app's own `renderTabs(true)` and the class is set by the
// app's own `updateTabNavigationState()` -> `updateTabTitleTooltips()` clip pass, so a markup or
// selector change moves this spec with the app instead of making it vacuous.
const TAB_FLOOR_COUNT = 60;   // 60 x 120px floor = 7200px: the strip is crowded at any render-lane viewport
const TAB_FLOOR_UNCROWDED_COUNT = 3;

// Seed `count` box sessions, each carrying a branch badge, a remote machine chip and a lifecycle chip,
// through the app's own tab builder. `activeIndex` picks which one is selected (null = none). The chip
// contents are parameters because a tab is capped at `.tab { max-width: 240px }`: with wide chips even
// three tabs overflow their own cap and clip, which the assertions must NOT exercise.
async function seedTabFloor(page, {
  count,
  activeIndex = 0,
  titleTemplate = 'crowded box session {i} with a title that cannot fit',
  branchPrefix = 'worktree-tab-title-',
  machineName = 'Box A',
  deferred = true,
}) {
  return page.evaluate(({ n, active, titleFor, branch, machineLabel, isDeferred }) => {
    const area = document.getElementById('terminal-area');
    const now = Date.now();
    const ids = [];
    for (let i = 0; i < n; i += 1) {
      const id = 'tab-floor-' + String(i).padStart(2, '0');
      ids.push(id);
      const container = document.createElement('div');
      container.id = 'term-' + id;
      container.className = 'term-container';
      area.appendChild(container);
      state.sessions.set(id, {
        id,
        _id: id,
        meta: {
          id,
          label: titleFor.replace('{i}', String(i)),
          cmd: 'claude',
          createdAt: now - 60 * 60 * 1000,
          lastActivity: now - 42 * 60 * 1000,
          // sessionRecency reads lastAgentOutputAt; without it the chip falls back to createdAt.
          lastAgentOutputAt: now - 42 * 60 * 1000,
          lastPtyActivity: now - 42 * 60 * 1000,
          branch: branch + i,
          machine: 'ctm-test-0001',
          machineName: machineLabel,
          ...(isDeferred ? { lifecycleState: 'deferred', restoreDeferred: true } : {}),
        },
        container,
        writer: { queue: '', followMode: true, _userScrollLocked: false },
        _serverLiveStatus: 'idle',
        _serverLiveStatusAt: now,
      });
    }
    state.tabOrder = ids;
    state.activeTab = active === null ? null : ids[active];
    renderTabs(true);
    // The clip pass that sets `tab-title-clipped`; `renderTabs` only schedules it (a rAF).
    updateTabNavigationState();
    return ids;
  }, { n: count, active: activeIndex, titleFor: titleTemplate, branch: branchPrefix, machineLabel: machineName, isDeferred: deferred });
}

test.describe('Inactive tab title room at the floor', () => {
  test.beforeEach(async ({ page }) => {
    await openCTM(page);
  });

  test('every inactive tab still shows >= 40px of its title when the strip is at the floor', async ({ page }) => {
    await page.setViewportSize({ width: 1100, height: 700 });
    await seedTabFloor(page, { count: TAB_FLOOR_COUNT });

    const m = await page.evaluate(() => {
      const strip = document.getElementById('tabbar-scroll');
      // The seeded session tabs only: `#tabbar` also holds the pinned Overview tab, which is not a
      // session tab and carries its own rules (out of scope here).
      const labels = [...document.querySelectorAll('#tabbar .tab[data-session-id^="tab-floor-"]:not(.active) .tab-label')];
      const widths = labels.map((label) => label.clientWidth).sort((a, b) => a - b);
      return {
        crowded: strip.scrollWidth > strip.clientWidth,
        tabCount: document.querySelectorAll('#tabbar .tab[data-session-id^="tab-floor-"]').length,
        inactiveCount: labels.length,
        narrowest: widths[0],
        median: widths[Math.floor(widths.length / 2)],
        widest: widths[widths.length - 1],
        clippedCount: document.querySelectorAll('#tabbar .tab[data-session-id^="tab-floor-"].tab-title-clipped').length,
        sample: labels.slice(0, 8).map((label) => {
          const tab = label.closest('.tab');
          const w = (sel) => Math.round(tab.querySelector(':scope > ' + sel)?.getBoundingClientRect().width ?? 0);
          return {
            id: tab.dataset.sessionId,
            label: label.clientWidth,
            branch: w('.branch-badge'),
            machine: w('.machine-chip'),
            lifecycle: w('.session-lifecycle-chip'),
          };
        }),
      };
    });
    test.info().attach('inactive-labels.json', { body: Buffer.from(JSON.stringify(m, null, 2)), contentType: 'application/json' });

    // Precondition: the strip really is at the floor, otherwise this proves nothing.
    expect(m.crowded, 'the tab strip must be crowded for this test to mean anything').toBe(true);
    expect(m.tabCount, 'all seeded tabs are on the strip').toBe(TAB_FLOOR_COUNT);
    expect(m.inactiveCount, 'every seeded tab is inactive except the selected one').toBe(TAB_FLOOR_COUNT - 1);
    expect(
      m.narrowest,
      `narrowest inactive label ${m.narrowest}px (median ${m.median}px, widest ${m.widest}px) over ${m.inactiveCount} tabs`
        + `; ${m.clippedCount} clipped. Sample: ${JSON.stringify(m.sample)}`,
    ).toBeGreaterThanOrEqual(40);
  });

  test('a clipped inactive box tab keeps its machine glyph and yields its branch and lifecycle chips', async ({ page }) => {
    await page.setViewportSize({ width: 1100, height: 700 });
    await seedTabFloor(page, { count: TAB_FLOOR_COUNT });

    const m = await page.evaluate(() => {
      const tabs = [...document.querySelectorAll('#tabbar .tab[data-session-id^="tab-floor-"]:not(.active)')];
      const clipped = tabs.filter((tab) => tab.classList.contains('tab-title-clipped'));
      const w = (tab, sel) => tab.querySelector(':scope > ' + sel)?.getBoundingClientRect().width ?? null;
      const boxes = clipped.map((tab) => ({
        id: tab.dataset.sessionId,
        branch: w(tab, '.branch-badge'),
        machine: w(tab, '.machine-chip'),
        lifecycle: w(tab, '.session-lifecycle-chip'),
      }));
      const machine = clipped[0]?.querySelector(':scope > .machine-chip');
      return {
        clippedCount: clipped.length,
        total: tabs.length,
        widths: boxes,
        machineWidth: machine ? machine.getBoundingClientRect().width : null,
        machineFontSize: machine ? parseFloat(getComputedStyle(machine).fontSize) : null,
        machineText: machine?.textContent ?? null,
      };
    });
    test.info().attach('clipped-chips.json', { body: Buffer.from(JSON.stringify(m, null, 2)), contentType: 'application/json' });

    expect(m.total, 'the seeded tab set is on the strip').toBe(TAB_FLOOR_COUNT - 1);
    expect(m.clippedCount, 'at this count every inactive tab is clipped').toBe(TAB_FLOOR_COUNT - 1);
    // The machine chip keeps a glyph box (2.1em at the 9px chip font-size = ~19px) — it never hides.
    expect(m.machineText, 'the machine chip is built for a remote session').toContain('Box A');
    expect(m.machineWidth, `the machine glyph box (${m.machineWidth}px at ${m.machineFontSize}px)`).toBeGreaterThanOrEqual(12);
    // Branch badge and lifecycle chip take no width.
    for (const row of m.widths) {
      expect(row.branch, `branch badge on ${row.id} takes no width`).toBe(0);
      expect(row.lifecycle, `lifecycle chip on ${row.id} takes no width`).toBe(0);
    }
  });

  test('with only 3 tabs nothing is clipped and every chip keeps its width', async ({ page }) => {
    await page.setViewportSize({ width: 1400, height: 700 });
    await seedTabFloor(page, {
      count: TAB_FLOOR_UNCROWDED_COUNT,
      titleTemplate: 'alpha {i}',
      branchPrefix: 'wip-',
      machineName: 'box-a',
      deferred: false,
    });

    const m = await page.evaluate(() => {
      const strip = document.getElementById('tabbar-scroll');
      const tabs = [...document.querySelectorAll('#tabbar .tab[data-session-id^="tab-floor-"]')];
      const w = (tab, sel) => tab.querySelector(':scope > ' + sel)?.getBoundingClientRect().width ?? null;
      return {
        crowded: strip.scrollWidth > strip.clientWidth,
        tabCount: tabs.length,
        clipped: tabs.filter((tab) => tab.classList.contains('tab-title-clipped')).map((tab) => tab.dataset.sessionId),
        chips: tabs.map((tab) => ({
          id: tab.dataset.sessionId,
          branch: w(tab, '.branch-badge'),
          machine: w(tab, '.machine-chip'),
          lifecycle: w(tab, '.session-lifecycle-chip'),
        })),
      };
    });
    test.info().attach('uncrowded.json', { body: Buffer.from(JSON.stringify(m, null, 2)), contentType: 'application/json' });

    // Precondition: the gate is the clip class, not "every inactive tab" — with room, chips stay.
    expect(m.crowded, 'the strip must NOT be crowded, so the clip pass has nothing to mark').toBe(false);
    expect(m.tabCount, 'the three seeded tabs are on the strip').toBe(TAB_FLOOR_UNCROWDED_COUNT);
    expect(m.clipped, 'no tab is marked clipped while the chips fit').toEqual([]);
    for (const row of m.chips) {
      expect(row.branch, `branch badge on ${row.id}`).toBeGreaterThan(0);
      expect(row.machine, `machine chip on ${row.id}`).toBeGreaterThan(0);
      expect(row.lifecycle, `lifecycle chip on ${row.id}`).toBeGreaterThan(0);
    }
  });

  test('an inactive close button floats, still shows on hover, and still kills its session', async ({ page }) => {
    await page.setViewportSize({ width: 1100, height: 700 });
    const ids = await seedTabFloor(page, { count: TAB_FLOOR_COUNT });
    const target = ids[1];

    await page.evaluate(() => {
      // The tab's own handler calls the global `killSession`; record the call instead of killing.
      window.__ctmKilled = [];
      window.killSession = function killSession(id) { window.__ctmKilled.push(id); };
    });

    const tab = page.locator(`#tabbar .tab[data-session-id="${target}"]`);
    const close = tab.locator('.close-tab');

    // The button is out of flow, so it reserves no title width.
    expect(await close.evaluate((el) => getComputedStyle(el).position), 'an inactive close button floats').toBe('absolute');
    expect(await page.evaluate((id) => document.querySelector(`#tabbar .tab[data-session-id="${id}"]`).classList.contains('active'), target),
      'precondition: the measured tab is inactive').toBe(false);

    // Its existing visibility rules are kept: hidden until the tab is hovered, 0.5 then.
    await expect(close).toHaveCSS('opacity', '0');
    await tab.hover();
    await expect(close).toHaveCSS('opacity', '0.5');

    await close.click();
    expect(await page.evaluate(() => window.__ctmKilled), 'clicking the × still kills that session').toEqual([target]);
  });

  test('a toast starts below the tab strip, never over the tab a selection scrolled into view', async ({ page }) => {
    await page.setViewportSize({ width: 1100, height: 700 });
    await seedTabFloor(page, { count: TAB_FLOOR_COUNT });

    const m = await page.evaluate(() => {
      showApprovalToast('x', 'var(--green)', 5000);
      const toast = document.getElementById('toast-container').firstElementChild;
      const strip = document.getElementById('tabbar');
      return {
        toast: toast ? toast.getBoundingClientRect().top : null,
        stripBottom: strip.getBoundingClientRect().bottom,
        toastCount: document.getElementById('toast-container').children.length,
      };
    });
    test.info().attach('toast-below-strip.json', { body: Buffer.from(JSON.stringify(m, null, 2)), contentType: 'application/json' });

    expect(m.toastCount, 'the toast is mounted').toBeGreaterThan(0);
    // Precondition: the strip is really laid out, otherwise "below it" would be satisfied by 0.
    expect(m.stripBottom, 'the tab strip has a layout box').toBeGreaterThan(0);
    expect(m.toast, `the toast top (${m.toast}) must be at or below the strip bottom (${m.stripBottom})`).toBeGreaterThanOrEqual(m.stripBottom);
  });
});
