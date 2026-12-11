'use strict';

const { test, expect } = require('@playwright/test');
const { getBaseURL, openCTM, installRenderIsolation } = require('../helpers/terminal-helpers');
installRenderIsolation(test);

async function seedActiveSessions(page, count = 9, options = {}) {
  await page.evaluate(({ sessionCount, capturePrefs, resetLayout }) => {
    if (typeof showStandupDashboard === 'function') {
      showStandupDashboard({ skipHash: true, skipPersist: true });
    }
    const now = Date.now();
    if (capturePrefs) {
      window.__activeDividerSavedLayouts = [];
      window.savePrefs = function(values) {
        window.__activeDividerSavedLayouts.push({ ...values });
      };
    }
    state.sessions.clear();
    state.tabOrder = [];
    for (let i = 1; i <= sessionCount; i += 1) {
      const id = `active-divider-${i}`;
      state.tabOrder.push(id);
      state.sessions.set(id, {
        meta: {
          id,
          label: `Divider Session ${i}`,
          title: `Divider Session ${i}`,
          cmd: 'claude',
          createdAt: now - i,
          lastActivity: now - i,
        },
        linkedPrompts: [],
      });
    }
    state.activeTab = 'active-divider-9';
    currentActiveSort = 'by_activity';
    if (resetLayout) {
      activeListExpanded = false;
      activeListVisibleLimit = 6;
    }
    renderSessionList(true);
  }, {
    sessionCount: count,
    capturePrefs: options.capturePrefs !== false,
    resetLayout: options.resetLayout !== false,
  });
}

// 30 expanded rows is
// the geometry the reveal has to work against — the 6-row default never scrolls.
async function seedExpandedActiveSessions(page, count = 30) {
  await seedActiveSessions(page, count, { resetLayout: false, capturePrefs: false });
  await page.evaluate(() => {
    activeListExpanded = true;
    activeListVisibleLimit = 30;
    renderSessionList(true);
  });
  await waitFrames(page, 2);
  const geometry = await page.evaluate(() => {
    const list = document.getElementById('session-list');
    return list
      ? { rows: list.querySelectorAll('.session-group').length, scrollable: list.scrollHeight - list.clientHeight }
      : { rows: 0, scrollable: 0 };
  });
  if (geometry.rows < 30 || geometry.scrollable < 200) {
    throw new Error(`expanded seed did not produce a scrollable 30-row list: ${JSON.stringify(geometry)}`);
  }
}

// An event, not a private clock: these tests assert what the page did after a paint.
async function waitFrames(page, count = 2) {
  await page.evaluate((frames) => new Promise((resolve) => {
    let left = frames;
    const tick = () => {
      left -= 1;
      if (left <= 0) resolve();
      else requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
  }), count);
}

async function dispatchListWheel(page) {
  await page.evaluate(() => {
    document.getElementById('session-list').dispatchEvent(
      new WheelEvent('wheel', { bubbles: true, cancelable: true, deltaY: 40 }),
    );
  });
}

async function dragSidebarDivider(page, deltaY) {
  const handle = page.locator('#sidebar-v-resize');
  const box = await handle.boundingBox();
  if (!box) throw new Error('missing sidebar vertical resize handle');
  const x = box.x + box.width / 2;
  const y = box.y + box.height / 2;
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.move(x, y + deltaY, { steps: 6 });
  await page.mouse.up();
}

test.describe('Active session sidebar divider', () => {
  test('by-activity ordering keeps stable tab order for waiting rows', async ({ page }) => {
    await openCTM(page);
    await page.evaluate(() => {
      const now = Date.now();
      state.sessions.clear();
      state.tabOrder = [];
      getSessionStatus = (session) => ({ cls: session.testStatus || 'idle', text: session.testStatus || 'Idle' });
      const rows = [
        {
          id: 'typed-in',
          label: 'Typed In',
          testStatus: 'waiting',
          lastAgentOutputAt: now - 60_000,
          lastOutputAt: now,
          lastActivity: now,
        },
        {
          id: 'agent-spoke',
          label: 'Agent Spoke',
          testStatus: 'waiting',
          lastAgentOutputAt: now - 5_000,
          lastOutputAt: now - 5_000,
          lastActivity: now - 5_000,
        },
        {
          id: 'meta-pty',
          label: 'Meta PTY',
          testStatus: 'waiting',
          lastPtyActivity: now - 1_000,
          lastActivity: now - 40_000,
        },
      ];
      for (const row of rows) {
        state.tabOrder.push(row.id);
        state.sessions.set(row.id, {
          testStatus: row.testStatus,
          _lastAgentOutputAt: row.lastAgentOutputAt,
          _lastOutputAt: row.lastOutputAt,
          meta: {
            id: row.id,
            label: row.label,
            title: row.label,
            cmd: 'codex',
            lastPtyActivity: row.lastPtyActivity,
            lastActivity: row.lastActivity,
            createdAt: row.lastActivity,
          },
          linkedPrompts: [],
        });
      }
      state.activeTab = null;
      currentActiveSort = 'by_activity';
      activeListExpanded = true;
      activeListVisibleLimit = rows.length;
      renderSessionList(true);
    });

    await expect(page.locator('#session-list .session-group')).toHaveCount(3);
    const ids = await page.locator('#session-list .session-group').evaluateAll((nodes) =>
      nodes.map((node) => node.getAttribute('data-session-id'))
    );
    expect(ids).toEqual(['typed-in', 'agent-spoke', 'meta-pty']);

    await page.evaluate(() => {
      const now = Date.now();
      state.sessions.get('typed-in')._lastAgentOutputAt = now - 120_000;
      state.sessions.get('agent-spoke')._lastAgentOutputAt = now - 90_000;
      state.sessions.get('meta-pty').meta.lastPtyActivity = now;
      renderSessionList(true);
    });

    const afterActivityUpdate = await page.locator('#session-list .session-group').evaluateAll((nodes) =>
      nodes.map((node) => node.getAttribute('data-session-id'))
    );
    expect(afterActivityUpdate).toEqual(['typed-in', 'agent-spoke', 'meta-pty']);
  });

  test('by-activity ordering sorts idle rows by newest real agent activity', async ({ page }) => {
    await openCTM(page);
    await page.evaluate(() => {
      const now = Date.now();
      state.sessions.clear();
      state.tabOrder = [];
      getSessionStatus = (session) => ({ cls: session.testStatus || 'idle', text: session.testStatus || 'Idle' });
      const rows = [
        {
          id: 'old-tab-first',
          label: 'Old Tab First',
          testStatus: 'idle',
          lastAgentOutputAt: now - 120_000,
          lastActivity: now - 120_000,
        },
        {
          id: 'fresh-tab-last',
          label: 'Fresh Tab Last',
          testStatus: 'idle',
          lastAgentOutputAt: now - 2_000,
          lastActivity: now - 2_000,
        },
        {
          id: 'missing-activity',
          label: 'Missing Activity',
          testStatus: 'idle',
        },
      ];
      for (const row of rows) {
        state.tabOrder.push(row.id);
        state.sessions.set(row.id, {
          testStatus: row.testStatus,
          _lastAgentOutputAt: row.lastAgentOutputAt,
          meta: {
            id: row.id,
            label: row.label,
            title: row.label,
            cmd: 'codex',
            lastActivity: row.lastActivity,
            createdAt: row.lastActivity,
          },
          linkedPrompts: [],
        });
      }
      state.activeTab = null;
      currentActiveSort = 'by_activity';
      activeListExpanded = true;
      activeListVisibleLimit = rows.length;
      renderSessionList(true);
    });

    await expect(page.locator('#session-list .session-group')).toHaveCount(3);
    const ids = await page.locator('#session-list .session-group').evaluateAll((nodes) =>
      nodes.map((node) => node.getAttribute('data-session-id'))
    );
    expect(ids).toEqual(['fresh-tab-last', 'old-tab-first', 'missing-activity']);
  });

  test('active session rows activate on pointerdown before status refresh can swallow click', async ({ page }) => {
    await openCTM(page);
    await page.evaluate(() => {
      const now = Date.now();
      state.sessions.clear();
      state.tabOrder = ['stable-a', 'stable-b'];
      state.sessions.set('stable-a', {
        meta: { id: 'stable-a', label: 'Stable A', title: 'Stable A', cmd: 'codex', createdAt: now - 2, lastActivity: now - 2 },
        linkedPrompts: [],
      });
      state.sessions.set('stable-b', {
        meta: { id: 'stable-b', label: 'Stable B', title: 'Stable B', cmd: 'codex', createdAt: now - 1, lastActivity: now - 1 },
        linkedPrompts: [],
      });
      state.activeTab = 'stable-a';
      currentActiveSort = 'by_activity';
      activeListExpanded = true;
      activeListVisibleLimit = 2;
      window.__activeSidebarActivations = [];
      window.__realActivateTabForSidebarTest = window.activateTab;
      window.activateTab = function(id) {
        state.activeTab = id;
        window.__activeSidebarActivations.push(id);
      };
      renderSessionList(true);
    });

    await page.locator('#session-list .session-item[data-session-id="stable-b"] .label').evaluate((label) => {
      label.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, button: 0, pointerId: 1, pointerType: 'mouse' }));
    });
    await page.evaluate(() => renderSessionList(true));

    await expect.poll(() => page.evaluate(() => window.__activeSidebarActivations)).toEqual(['stable-b']);

    await page.locator('#session-list .session-item[data-session-id="stable-a"] .close-btn').evaluate((button) => {
      button.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, button: 0, pointerId: 2, pointerType: 'mouse' }));
    });
    await expect.poll(() => page.evaluate(() => window.__activeSidebarActivations)).toEqual(['stable-b']);

    await page.evaluate(() => {
      if (window.__realActivateTabForSidebarTest) window.activateTab = window.__realActivateTabForSidebarTest;
    });
  });

  test('dragging the active/recent divider down expands active sessions and dragging up collapses them', async ({ page }) => {
    await openCTM(page);
    await seedActiveSessions(page, 9);

    await expect(page.locator('#session-list .session-group')).toHaveCount(6);
    await expect(page.locator('#session-list .active-list-more')).toContainText('Show 3 more');
    await expect(page.locator('#sidebar-v-resize')).toHaveAttribute('role', 'separator');
    await expect(page.locator('#sidebar-v-resize')).toHaveAttribute('aria-orientation', 'horizontal');
    await expect(page.locator('#sidebar-v-resize')).toHaveAttribute('aria-valuetext', /Showing 6 of 9 active sessions; 3 hidden/);

    await dragSidebarDivider(page, 96);
    await expect(page.locator('#session-list .session-group')).toHaveCount(8);
    await expect(page.locator('#session-list .active-list-more')).toContainText('Show 1 more');
    await expect(page.locator('#sidebar-v-resize')).toHaveAttribute('aria-valuetext', /Showing 8 of 9 active sessions; 1 hidden/);

    await dragSidebarDivider(page, 120);
    await expect(page.locator('#session-list .session-group')).toHaveCount(9);
    await expect(page.locator('#session-list .active-list-more')).toContainText('Show fewer');
    await expect(page.locator('#sidebar-v-resize')).toHaveAttribute('aria-valuetext', /All 9 active sessions shown/);

    const activeListGap = await page.evaluate(() => {
      const list = document.getElementById('session-list');
      const last = list?.lastElementChild;
      if (!list || !last) return 999;
      const listBox = list.getBoundingClientRect();
      const lastBox = last.getBoundingClientRect();
      return Math.round(listBox.bottom - lastBox.bottom);
    });
    expect(activeListGap).toBeLessThan(16);

    await expect.poll(() => page.evaluate(() => window.__activeDividerSavedLayouts || []))
      .toContainEqual({ active_list_visible_limit: 9, active_list_expanded: true });

    await dragSidebarDivider(page, -44);
    await expect(page.locator('#session-list .session-group')).toHaveCount(8);
    await expect(page.locator('#session-list .active-list-more')).toContainText('Show 1 more');
    await expect.poll(() => page.evaluate(() => window.__activeDividerSavedLayouts || []))
      .toContainEqual({ active_list_visible_limit: 8, active_list_expanded: false });

    await page.locator('#sidebar-v-resize').focus();
    await page.keyboard.press('ArrowDown');
    await expect(page.locator('#session-list .session-group')).toHaveCount(9);
    await expect(page.locator('#session-list .active-list-more')).toContainText('Show fewer');

    await page.keyboard.press('ArrowUp');
    await expect(page.locator('#session-list .session-group')).toHaveCount(8);
    await expect(page.locator('#session-list .active-list-more')).toContainText('Show 1 more');
  });

  test('persists the final active/recent divider position after a real drag and refresh', async ({ page }) => {
    const settingsUrl = `${getBaseURL()}/api/settings`;
    const originalResponse = await page.request.get(`${settingsUrl}?prefix=ui_`);
    expect(originalResponse.ok()).toBeTruthy();
    const original = await originalResponse.json();
    const layoutWrites = [];
    // The drag's own settings write, observed where it crosses the wire: the wait below
    // is on this event, not on a delay after the drag.
    let releaseLayoutWrite;
    const layoutWriteObserved = new Promise((resolve) => { releaseLayoutWrite = resolve; });

    try {
      const saveResponse = await page.request.put(settingsUrl, {
        data: {
          ui_active_list_visible_limit: 6,
          ui_active_list_expanded: false,
        },
      });
      expect(saveResponse.ok()).toBeTruthy();

      // Record every settings write the drag issues, in order, so a stale row-count write
      // that would land after the final one is visible to the assertion below.
      await page.route('**/api/settings*', async (route) => {
        const request = route.request();
        if (request.method() === 'PUT') {
          const payload = request.postDataJSON();
          if (payload && (
            Object.prototype.hasOwnProperty.call(payload, 'ui_active_list_visible_limit')
            || Object.prototype.hasOwnProperty.call(payload, 'ui_active_list_expanded')
          )) {
            layoutWrites.push(payload);
            releaseLayoutWrite();
          }
        }
        await route.continue();
      });

      await openCTM(page);
      await seedActiveSessions(page, 9, { capturePrefs: false, resetLayout: false });
      await expect(page.locator('#session-list .session-group')).toHaveCount(6);

      await dragSidebarDivider(page, 96);
      await expect(page.locator('#session-list .session-group')).toHaveCount(8);
      // EVENT: the drag's layout write has reached the wire, so `layoutWrites` — the
      // state this assertion reads — holds it. Bounded only by the test's own hang guard.
      await layoutWriteObserved;
      // Exactly one write, at the final row count: the drag coalesces instead of writing
      // per mousemove, so no stale seven-row write exists to arrive out of order. (The
      // dead 250 ms route-stub delay that used to hold a seven-row write open is gone;
      // verified live on this branch: no such write is ever issued.)
      expect(layoutWrites).toEqual([{
        ui_active_list_visible_limit: 8,
        ui_active_list_expanded: false,
      }]);

      await openCTM(page);
      await seedActiveSessions(page, 9, { capturePrefs: false, resetLayout: false });

      await expect(page.locator('#session-list .session-group')).toHaveCount(8);
      await expect(page.locator('#session-list .active-list-more')).toContainText('Show 1 more');

      const persistedResponse = await page.request.get(`${settingsUrl}?prefix=ui_active_list`);
      expect(persistedResponse.ok()).toBeTruthy();
      await expect(persistedResponse.json()).resolves.toMatchObject({
        ui_active_list_visible_limit: 8,
        ui_active_list_expanded: false,
      });
    } finally {
      await page.unroute('**/api/settings*');
      await page.request.put(settingsUrl, {
        data: {
          ui_active_list_visible_limit: original.ui_active_list_visible_limit ?? 6,
          ui_active_list_expanded: original.ui_active_list_expanded ?? false,
        },
      });
    }
  });

  test('by-project headers are prominent collapsible controls', async ({ page }) => {
    await openCTM(page);
    await page.evaluate(() => {
      const now = Date.now();
      state.sessions.clear();
      state.tabOrder = [];
      window.__activeDividerSavedPrefs = [];
      window.savePref = function(key, value) {
        window.__activeDividerSavedPrefs.push({ key, value });
      };
      const rows = [
        ['project-tools-a', 'Tools A', '/Users/example-tester/ws/project', 'codex'],
        ['project-tools-b', 'Tools B', '/Users/example-tester/ws/project/.claude/worktrees/branch-a', 'codex'],
        ['project-home-a', 'Home A', '/Users/example-tester/ws/home', 'claude'],
      ];
      for (const [id, title, cwd, cmd] of rows) {
        state.tabOrder.push(id);
        const container = document.createElement('div');
        container.className = 'term-container';
        container.id = 'term-' + id;
        container.dataset.sessionId = id;
        document.getElementById('terminal-area').appendChild(container);
        state.sessions.set(id, {
          meta: { id, title, label: title, cmd, cwd, createdAt: now, lastActivity: now },
          linkedPrompts: [],
          container,
          term: null,
          fitAddon: null,
        });
      }
      currentActiveSort = 'by_project';
      activeListExpanded = false;
      activeListVisibleLimit = 6;
      activateTab('project-tools-a');
      renderSessionList(true);
    });

    const toolsHeader = page.locator('#session-list .project-sep[data-project-key="/Users/example-tester/ws/project"]');
    await expect(toolsHeader).toBeVisible();
    await expect(toolsHeader).toHaveAttribute('aria-expanded', 'true');
    await expect(toolsHeader.locator('.project-sep-label')).toHaveText('tools');
    await expect(toolsHeader.locator('.project-sep-count')).toHaveText('2');
    await expect(toolsHeader).toHaveClass(/has-active/);

    await toolsHeader.click();

    await expect(toolsHeader).toHaveAttribute('aria-expanded', 'false');
    await expect(toolsHeader).toHaveClass(/collapsed/);
    await expect(page.locator('#session-list .session-group[data-session-id="project-tools-a"]')).toHaveCount(0);
    await expect(page.locator('#session-list .session-group[data-session-id="project-tools-b"]')).toHaveCount(0);
    await expect(page.locator('#session-list .session-group[data-session-id="project-home-a"]')).toHaveCount(1);
    await expect.poll(() => page.evaluate(() => window.__activeDividerSavedPrefs || []))
      .toContainEqual({ key: 'active_project_collapsed_keys', value: ['/Users/example-tester/ws/project'] });
  });
});

// The sidebar active-row reveal, in this first stage, is a read-only observer:
// public/js/sidebar-active-reveal.js records who moved #session-list and never moves it.
test.describe('Sidebar active-row reveal — attribution log', () => {
  test('a programmatic scroll is logged with scrollTop, delta, vis and source', async ({ page }) => {
    await openCTM(page);
    await seedExpandedActiveSessions(page);

    // Land on 0 first, so the delta under test is the moved distance alone.
    await page.evaluate(() => { document.getElementById('session-list').scrollTop = 0; });
    await waitFrames(page, 2);
    await page.evaluate(() => { document.getElementById('session-list').scrollTop = 120; });
    await waitFrames(page, 2);

    const entry = await page.evaluate(() => {
      const entries = window.CtmSidebarActiveReveal.log();
      return entries[entries.length - 1];
    });
    expect(entry.scrollTop).toBe(120);
    expect(entry.delta).toBe(120);
    expect(entry.vis).toBe('visible');
    expect(entry.source).toBe('other');
    expect(typeof entry.t).toBe('number');
  });

  test('a wheel on the list attributes the next scroll to the user and disarms', async ({ page }) => {
    await openCTM(page);
    await seedExpandedActiveSessions(page);

    // Arm through the documented return path, so a false reading afterwards is real.
    await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
    await expect(page.evaluate(() => window.CtmSidebarActiveReveal.armed())).resolves.toBe(true);

    await dispatchListWheel(page);
    await expect(page.evaluate(() => window.CtmSidebarActiveReveal.armed())).resolves.toBe(false);

    await page.evaluate(() => { document.getElementById('session-list').scrollTop = 200; });
    await waitFrames(page, 2);

    const entry = await page.evaluate(() => {
      const entries = window.CtmSidebarActiveReveal.log();
      return entries[entries.length - 1];
    });
    expect(entry.scrollTop).toBe(200);
    expect(entry.source).toBe('user');
    expect(entry.armed).toBe(false);
  });

  test('the ring buffer keeps the newest 200 entries and drops the oldest', async ({ page }) => {
    await openCTM(page);
    await seedExpandedActiveSessions(page);

    // Sample the same stream the module logs, from inside the page: one scroll event per frame.
    // The prime write alternates strictly with everything after it, so the entry that survives
    // the drop is provably not the first value written.
    const observed = await page.evaluate(async () => {
      const list = document.getElementById('session-list');
      const frame = () => new Promise((resolve) => requestAnimationFrame(resolve));
      const seen = [];
      const record = () => seen.push(list.scrollTop);
      list.addEventListener('scroll', record);
      const first = list.scrollTop === 10 ? 60 : 10;
      const second = first === 10 ? 60 : 10;
      try {
        list.scrollTop = first;
        await frame();
        for (let i = 0; i < 250; i += 1) {
          list.scrollTop = (i % 2 === 0) ? second : first;
          await frame();
        }
      } finally {
        list.removeEventListener('scroll', record);
      }
      return seen;
    });

    expect(observed.length).toBe(251);
    const log = await page.evaluate(() => window.CtmSidebarActiveReveal.log());
    expect(log.length).toBe(200);
    // The oldest 51 events are gone: the buffer's first entry is the 52nd observed value...
    expect(log[0].scrollTop).toBe(observed[observed.length - 200]);
    // ...which is not the first value written.
    expect(log[0].scrollTop).not.toBe(observed[0]);
    expect(log[log.length - 1].scrollTop).toBe(observed[observed.length - 1]);
  });

  test('200 mutations in one task coalesce into exactly one rAF batch', async ({ page }) => {
    await openCTM(page);
    await seedExpandedActiveSessions(page);
    await waitFrames(page, 3);

    const before = await page.evaluate(() => window.CtmSidebarActiveReveal._batchCount());
    await page.evaluate(() => {
      const row = document.querySelector('#session-list .session-group');
      for (let i = 0; i < 200; i += 1) row.classList.toggle('ctm-reveal-probe', i % 2 === 0);
    });
    await waitFrames(page, 3);
    const after = await page.evaluate(() => window.CtmSidebarActiveReveal._batchCount());

    expect(after - before).toBe(1);
  });

  test('cross-task: mutation bursts from two tasks in one frame share one batch', async ({ page }) => {
    await openCTM(page);
    await seedExpandedActiveSessions(page);
    await waitFrames(page, 3);

    const before = await page.evaluate(() => window.CtmSidebarActiveReveal._batchCount());
    await page.evaluate(async () => {
      const row = document.querySelector('#session-list .session-group');
      // Two macrotasks, neither yielding a paint: both MutationObserver callbacks run before the
      // next animation frame, so the module's own coalescing guard — not the observer — decides
      // how many batches run. (A single task cannot exercise the guard: the observer reports every
      // record of one task in one callback.)
      const channel = new MessageChannel();
      let seen = 0;
      const both = new Promise((resolve) => {
        channel.port1.onmessage = () => {
          row.classList.toggle('ctm-reveal-probe-task');
          seen += 1;
          if (seen === 2) resolve();
        };
      });
      channel.port2.postMessage(1);
      channel.port2.postMessage(2);
      await both;
      await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    });
    const after = await page.evaluate(() => window.CtmSidebarActiveReveal._batchCount());

    expect(after - before).toBe(1);
  });

  test('neither an activation, a return nor a render writes the list scroll offset', async ({ page }) => {
    await openCTM(page);
    await seedExpandedActiveSessions(page);

    const result = await page.evaluate(async () => {
      const descriptor = Object.getOwnPropertyDescriptor(Element.prototype, 'scrollTop');
      const seen = [];
      Object.defineProperty(Element.prototype, 'scrollTop', {
        configurable: true,
        enumerable: descriptor.enumerable,
        get() { return descriptor.get.call(this); },
        set(value) {
          seen.push({ id: this.id || null, value });
          descriptor.set.call(this, value);
        },
      });
      try {
        const api = window.CtmSidebarActiveReveal;
        const before = api._batchCount();
        // Every observed path that could plausibly move the list: a non-sidebar activation, a
        // return to the page, and a forced re-render — all while armed.
        state.activeTab = 'active-divider-12';
        document.dispatchEvent(new Event('visibilitychange'));
        renderSessionList(true);
        await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
        // Positive control: a write on a throwaway element proves the spy is live, so an empty
        // `writes` list below means "no write happened", not "no write was seen".
        const probe = document.createElement('div');
        probe.id = 'ctm-reveal-spy-probe';
        document.body.appendChild(probe);
        probe.scrollTop = 5;
        probe.remove();
        return {
          writes: seen.filter((write) => write.id === 'session-list'),
          spyLive: seen.some((write) => write.id === 'ctm-reveal-spy-probe'),
          batchDelta: api._batchCount() - before,
          armed: api.armed(),
        };
      } finally {
        Object.defineProperty(Element.prototype, 'scrollTop', descriptor);
      }
    });

    expect(result.writes).toEqual([]);
    expect(result.spyLive).toBe(true);
    expect(result.batchDelta).toBeGreaterThanOrEqual(1);
    expect(result.armed).toBe(true);
  });

  test('install() is idempotent on the same list element', async ({ page }) => {
    await openCTM(page);
    await seedExpandedActiveSessions(page);
    await waitFrames(page, 3);

    const before = await page.evaluate(() => {
      const api = window.CtmSidebarActiveReveal;
      const list = document.getElementById('session-list');
      // The self-install already ran: a delta of 1 below is a second call being a no-op, not a
      // first call finally taking effect.
      window.__ctmRevealInstalledBefore = list._ctmRevealInstalled === true;
      api.install();
      api.install();
      return api._batchCount();
    });
    await expect(page.evaluate(() => window.__ctmRevealInstalledBefore)).resolves.toBe(true);
    await page.evaluate(() => {
      document.querySelector('#session-list .session-group').classList.toggle('ctm-reveal-install-probe');
    });
    await waitFrames(page, 3);
    const after = await page.evaluate(() => window.CtmSidebarActiveReveal._batchCount());

    expect(after - before).toBe(1);
  });

  test('computeRevealScrollTop is exported and null for a fully visible row', async ({ page }) => {
    await openCTM(page);
    const target = await page.evaluate(() => {
      const fn = window.CtmSidebarActiveReveal.computeRevealScrollTop;
      if (typeof fn !== 'function') return 'not-exported';
      return fn({ scrollTop: 100, clientHeight: 400, scrollHeight: 1200, rowTop: 200, rowHeight: 40 });
    });
    expect(target).toBeNull();
  });

  // Phone parity: the module is a singleton per
  // document and takes its rows from install(), so a second install() on another list with its own
  // `findRow` must reveal that list's rows. The desktop default (findActiveRow) is what every other
  // test in this file exercises; this one is the phone-shaped list, which names its rows
  // differently and therefore has to supply the lookup.
  test('phone parity: install() honours a custom findRow', async ({ page }) => {
    await openRevealPage(page);

    const result = await page.evaluate(async () => {
      const box = document.createElement('div');
      box.id = 'phone-parity-scroll-box';
      // A list of its own, outside #session-list: 30 x 40 px rows in a 200 px box, so five rows
      // are visible at scrollTop 0 and r25 (content top 1000 px) is far below the visible area.
      box.style.cssText = 'position:fixed;top:0;left:0;width:240px;height:200px;overflow-y:auto;';
      for (let i = 0; i < 30; i += 1) {
        const row = document.createElement('div');
        row.setAttribute('data-x', `r${i}`);
        row.style.cssText = 'height:40px;';
        row.textContent = `r${i}`;
        box.appendChild(row);
      }
      document.body.appendChild(box);

      window.__testActive = null;
      const installed = window.CtmSidebarActiveReveal.install({
        list: box,
        getActiveId: () => window.__testActive || null,
        sidebarOriginFresh: () => false,
        findRow: (root, id) => (id == null
          ? null
          : root.querySelector(`[data-x="${CSS.escape(String(id))}"]`)),
      });

      box.scrollTop = 0;
      window.__testActive = 'r25';
      // A mutation inside the box is what schedules the batch: the observer, not a timer.
      box.firstElementChild.classList.toggle('ctm-reveal-phone-probe');
      await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));

      const row = box.querySelector('[data-x="r25"]');
      const rowBox = row.getBoundingClientRect();
      const boxBox = box.getBoundingClientRect();
      return {
        installedTheBox: installed === box,
        rows: box.children.length,
        scrollTop: box.scrollTop,
        top: rowBox.top - boxBox.top,
        bottom: rowBox.bottom - boxBox.top,
        clientHeight: box.clientHeight,
      };
    });

    expect(result.installedTheBox).toBe(true);
    expect(result.rows).toBe(30);
    // The custom findRow resolved r25 inside this list, and the reveal put it fully inside the
    // list's rect (±1 px) — an off-screen row after a mutation batch, reached from scrollTop 0.
    expect(result.top).toBeGreaterThanOrEqual(-1);
    expect(result.bottom).toBeLessThanOrEqual(result.clientHeight + 1);
    expect(result.scrollTop).toBeGreaterThan(0);
  });
});

// The reveal itself.
//
// The module's entire vocabulary of movement is one `#session-list.scrollTop = next`, so a
// wrapper on Element.prototype.scrollTop filtered to that element is a complete count of what the
// reveal did, and the frame the wrapper was called in bounds how often the reveal can write.
//
// Fixture note: the 30-row fixture is 946 px of content in a 645 px box — max offset 301 —
// so at scrollTop 0 a row below the fold has a centre target of 323 or more, past the clamp. With
// 30 rows the ±2 px centring rule is therefore unobservable by arithmetic, not by behaviour: the
// only reachable reveal at that offset is the clamp. TALLER_ROWS (34 rows: 1066 px of content, max
// offset 411, first-off-screen-row target 323) is used for the centring test alone, so that the
// assertion measures the centre rule rather than the clamp.
const TALLER_ROWS = 34;

// tab_order makes `state.tabOrder` the order lever the original probe used, so "rotate N" below
// is exactly the measured reorder.
async function useTabOrder(page) {
  await page.evaluate(() => {
    currentActiveSort = 'tab_order';
    renderSessionList(true);
  });
  await waitFrames(page, 2);
}

async function rotateTabOrder(page, count) {
  await page.evaluate((n) => {
    state.tabOrder = state.tabOrder.slice(n).concat(state.tabOrder.slice(0, n));
    renderSessionList(true);
  }, count);
}

// Counts every write to #session-list.scrollTop together with the animation frame it happened in.
// A frame ticker runs alongside, so each write is attributed to the frame that produced it.
// Install AFTER installFramePump when the test drives its own frames, so the ticker runs in them.
async function installScrollTopSpy(page) {
  await page.evaluate(() => {
    if (window.__ctmScrollSpy) return;
    const descriptor = Object.getOwnPropertyDescriptor(Element.prototype, 'scrollTop');
    const spy = { writes: [], frame: 0 };
    window.__ctmScrollSpy = spy;
    window.__ctmScrollSpyRestore = () => {
      Object.defineProperty(Element.prototype, 'scrollTop', descriptor);
    };
    const tick = () => {
      spy.frame += 1;
      requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
    Object.defineProperty(Element.prototype, 'scrollTop', {
      configurable: true,
      enumerable: descriptor.enumerable,
      get() { return descriptor.get.call(this); },
      set(value) {
        if (this.id === 'session-list') {
          spy.writes.push({ frame: spy.frame, value, before: descriptor.get.call(this) });
        }
        descriptor.set.call(this, value);
      },
    });
  });
}

// The churn test's frame driver (clock-free rule: no verdict may be a wall-clock number). The unit it
// asserts is a frame boundary — "at most one write per animation frame" — so the test decides WHEN a
// frame happens instead of waiting for the display to produce one. A real frame is a load-dependent
// wait: measured on this host at load1 190, 100 rounds cost 8.4 s in `requestAnimationFrame` and
// 45 ms in the render each round stands for, i.e. the run's verdict was the host's frame latency
// (the same 1000 rounds need ~95 s idle and 218-246 s under load, which is why the 180 s deadline
// expired). Only the timing is replaced: the module still schedules with `requestAnimationFrame`,
// still coalesces behind its own `batchScheduled` guard, and the spy ticker still counts exactly one
// frame per pump, so a second write inside one frame is still caught.
//
// The pump drains the queue on `await` — after the render's MutationObserver callback (a microtask)
// has run, because that callback is what queues the module's rAF. Callbacks queued while pumping
// (the ticker re-arms, a batch the reveal's own write schedules) wait for the next pump, exactly as
// they wait for the next display frame.
async function installFramePump(page) {
  await page.evaluate(() => {
    const queued = new Map();
    let handle = 0;
    window.__ctmFramePump = {
      pending: () => queued.size,
      async pump() {
        await Promise.resolve();
        const batch = Array.from(queued.values());
        queued.clear();
        for (const callback of batch) callback(performance.now());
      },
    };
    window.requestAnimationFrame = (callback) => {
      handle += 1;
      queued.set(handle, callback);
      return handle;
    };
    window.cancelAnimationFrame = (id) => { queued.delete(id); };
  });
}

async function spyWrites(page) {
  return page.evaluate(() => (window.__ctmScrollSpy
    ? window.__ctmScrollSpy.writes.map((write) => ({ ...write }))
    : []));
}

async function clearSpyWrites(page) {
  await page.evaluate(() => {
    if (window.__ctmScrollSpy) window.__ctmScrollSpy.writes.length = 0;
  });
}

// A scroll event is dispatched asynchronously after the offset changes, so a write the module made
// in the frame just gone may not be in the attribution log yet when the very next protocol round
// trip reads it — a single sample is a race, not an assertion. Poll for a bounded number of frames
// instead: a write that really happened is found, and one that did not still resolves null.
async function waitForOwnWrite(page) {
  return page.evaluate(() => new Promise((resolve) => {
    let left = 20;
    const tick = () => {
      const entry = window.CtmSidebarActiveReveal.log().filter((item) => item.source === 'own').pop();
      if (entry || left <= 0) {
        resolve(entry || null);
        return;
      }
      left -= 1;
      requestAnimationFrame(tick);
    };
    tick();
  }));
}

// The active row measured against the list's own box: "fully visible" is the visibility rule (the row's
// rect inside the list's rect, ±1 px).
async function activeRowGeometry(page) {
  return page.evaluate(() => {
    const list = document.getElementById('session-list');
    const listBox = list.getBoundingClientRect();
    const activeId = state.activeTab;
    const row = list.querySelector(
      `.session-group[data-session-id="${CSS.escape(String(activeId))}"]`,
    );
    if (!row) {
      return { missing: true, activeId, scrollTop: list.scrollTop };
    }
    const box = row.getBoundingClientRect();
    const top = box.top - listBox.top;
    const bottom = box.bottom - listBox.top;
    return {
      missing: false,
      activeId,
      scrollTop: list.scrollTop,
      top,
      bottom,
      rowHeight: box.height,
      rowCentre: top + box.height / 2,
      listCentre: listBox.height / 2,
      clientHeight: list.clientHeight,
      scrollHeight: list.scrollHeight,
      fullyVisible: top >= -1 && bottom <= list.clientHeight + 1,
    };
  });
}

// Fixture isolation: the dev server's ui_* prefs outlive a page (installRenderIsolation
// makes a fresh server per spec FILE, not per test), so a selection an earlier test persisted
// (savePref('active_session', id) -> ui_active_session, and likewise tab_order / the expanded-list
// limits) is re-applied to a later page by loadPrefs + onServerReady -- including the background
// retry loadPrefs schedules. openCTM only waits for the FIRST orchestrated pass, so that restore
// can land after the fixture has seeded and steal `state.activeTab` mid-test (measured: an earlier
// test's row id winning over the fixture's, which then re-arms the reveal under test). The
// transport leaks the same way: a real `window-hidden` declaration
// earns one fresh list on the next shown view, disposing these client-only fixture rows.
const FIXTURE_OWNED_PREFS = [
  'ui_active_session',
  'ui_tab_order',
  'ui_active_list_expanded',
  'ui_active_list_visible_limit',
];

async function openRevealPage(page) {
  await page.route(/\/api\/settings(?:\?|$)/, async (route) => {
    if (route.request().method() !== 'GET') return route.continue();
    let response;
    try {
      response = await route.fetch();
    } catch { /* expected: the page may navigate away mid-flight */ return route.continue(); }
    let body = null;
    try { body = await response.json(); } catch { /* expected: a non-JSON settings body passes through */ }
    if (!body || typeof body !== 'object' || !FIXTURE_OWNED_PREFS.some((key) => key in body)) {
      return route.fulfill({ response, ...(body ? { body: JSON.stringify(body) } : {}) });
    }
    for (const key of FIXTURE_OWNED_PREFS) delete body[key];
    return route.fulfill({ response, body: JSON.stringify(body) });
  });
  await openCTM(page);
  await page.evaluate(() => {
    window.savePrefs = () => Promise.resolve(null);
    // A simulated window-hide is a fact about the page, not about this page's transport (see above).
    window._declareView = ((orig) => (reason) => (reason === 'window-hidden' ? true : orig(reason)))(window._declareView);
  });
}

test.describe('Sidebar active-row reveal — reveal', () => {
  test('a mid-list active row is already fully inside the list and costs no write', async ({ page }) => {
    await openRevealPage(page);
    await seedExpandedActiveSessions(page);
    await useTabOrder(page);
    await installScrollTopSpy(page);

    // Land on offset 0 before the spy is read: the test's own prime write is not the module's.
    await page.evaluate(() => { document.getElementById('session-list').scrollTop = 0; });
    await waitFrames(page, 1);
    await clearSpyWrites(page);

    const armed = await page.evaluate(async () => {
      state.activeTab = 'active-divider-15';
      renderSessionList(true);
      await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      return window.CtmSidebarActiveReveal.armed();
    });

    const geometry = await activeRowGeometry(page);
    expect(geometry.fullyVisible).toBe(true);
    expect(geometry.scrollTop).toBe(0);
    // Already fully in view, so nothing moves and armed is untouched. The centring half of
    // this case is measured by the next test, on a fixture where a row is really off-screen.
    expect(await spyWrites(page)).toEqual([]);
    expect(armed).toBe(true);
  });

  test('an off-screen active row is revealed, centred within 2 px', async ({ page }) => {
    await openRevealPage(page);
    await seedExpandedActiveSessions(page, TALLER_ROWS);
    await useTabOrder(page);
    await installScrollTopSpy(page);

    const targetId = await page.evaluate(() => {
      const list = document.getElementById('session-list');
      list.scrollTop = 0;
      const listBox = list.getBoundingClientRect();
      const row = Array.from(list.querySelectorAll('.session-group'))
        .find((node) => node.getBoundingClientRect().bottom - listBox.top > list.clientHeight + 1);
      return row ? row.getAttribute('data-session-id') : null;
    });
    expect(targetId).toBeTruthy();

    await clearSpyWrites(page);
    await page.evaluate((id) => {
      state.activeTab = id;
      renderSessionList(true);
    }, targetId);
    await waitFrames(page, 2);

    const geometry = await activeRowGeometry(page);
    expect(geometry.fullyVisible).toBe(true);
    expect(Math.abs(geometry.rowCentre - geometry.listCentre)).toBeLessThanOrEqual(2);
    // One batch, one write — the row was off-screen, so silence here would be the bug.
    expect(await spyWrites(page)).toHaveLength(1);
  });

  test('a row near the end is revealed and the centre rule clamps at max scroll', async ({ page }) => {
    await openRevealPage(page);
    await seedExpandedActiveSessions(page);
    await useTabOrder(page);
    await installScrollTopSpy(page);

    await page.evaluate(() => { document.getElementById('session-list').scrollTop = 0; });
    await waitFrames(page, 1);
    await clearSpyWrites(page);
    await page.evaluate(() => {
      state.activeTab = 'active-divider-25';
      renderSessionList(true);
    });
    await waitFrames(page, 2);

    const geometry = await activeRowGeometry(page);
    expect(geometry.fullyVisible).toBe(true);
    expect(geometry.scrollTop).toBe(geometry.scrollHeight - geometry.clientHeight);
    // The clamp is real, and this is the arithmetic that makes it unavoidable at this offset: a
    // true centre for this row would need more run-out than the list has.
    expect(geometry.rowCentre - geometry.listCentre).toBeGreaterThan(2);
    expect(await spyWrites(page)).toHaveLength(1);
  });

  test('the measured rotate-7 / rotate-9 reorder keeps the active row visible', async ({ page }) => {
    await openRevealPage(page);
    await seedExpandedActiveSessions(page);
    await useTabOrder(page);
    await installScrollTopSpy(page);

    // Armed by a selection change. At this offset the row is revealed to the clamp, not to
    // the centre, which is enough: the reorder is what this test is about.
    await page.evaluate(() => { document.getElementById('session-list').scrollTop = 0; });
    await waitFrames(page, 1);
    await clearSpyWrites(page);
    await page.evaluate(() => {
      state.activeTab = 'active-divider-22';
      renderSessionList(true);
    });
    await waitFrames(page, 2);
    const start = await activeRowGeometry(page);
    expect(start.fullyVisible).toBe(true);

    await rotateTabOrder(page, 7);
    await waitFrames(page, 2);
    const afterFirst = await activeRowGeometry(page);
    expect(afterFirst.fullyVisible).toBe(true);

    // The second rotation moves the row from index 14 to index 5, i.e. back above the fold: this
    // is the batch that measured as "the row got lost" in the original probe, so it must write.
    await rotateTabOrder(page, 9);
    await waitFrames(page, 2);
    const afterSecond = await activeRowGeometry(page);
    expect(afterSecond.fullyVisible).toBe(true);
    expect(afterSecond.top).toBeLessThan(afterSecond.clientHeight);
    // One write for the off-screen activation, and at least one more for the batch that pushed the
    // row back out of view — silence here would mean the row was only visible by luck.
    expect((await spyWrites(page)).length).toBeGreaterThanOrEqual(2);
  });

  test('a reorder after a wheel on the list leaves scrollTop exactly unchanged', async ({ page }) => {
    await openRevealPage(page);
    await seedExpandedActiveSessions(page);
    await useTabOrder(page);
    await installScrollTopSpy(page);

    await page.evaluate(() => {
      document.getElementById('session-list').scrollTop = 0;
      state.activeTab = 'active-divider-9';
      renderSessionList(true);
    });
    await waitFrames(page, 2);
    expect((await activeRowGeometry(page)).fullyVisible).toBe(true);

    await dispatchListWheel(page);
    await expect(page.evaluate(() => window.CtmSidebarActiveReveal.armed())).resolves.toBe(false);

    const before = await page.evaluate(() => document.getElementById('session-list').scrollTop);
    await clearSpyWrites(page);
    // Rotating the first 16 ids to the end leaves active-divider-9 at index 22: content 683 px in
    // a 645 px box, i.e. genuinely out of view if nothing follows it.
    await rotateTabOrder(page, 16);
    await waitFrames(page, 3);

    const after = await activeRowGeometry(page);
    expect(after.fullyVisible).toBe(false);
    expect(after.scrollTop).toBe(before);
    await expect(page.evaluate(() => window.CtmSidebarActiveReveal.armed())).resolves.toBe(false);
    expect(await spyWrites(page)).toEqual([]);
  });

  test('a real pointerdown on a sidebar row activates it without moving the list', async ({ page }) => {
    await openRevealPage(page);
    await seedExpandedActiveSessions(page);
    await useTabOrder(page);
    await installScrollTopSpy(page);

    await page.evaluate(() => {
      document.getElementById('session-list').scrollTop = 0;
      state.activeTab = 'active-divider-9';
      renderSessionList(true);
    });
    await waitFrames(page, 2);

    // Take the module's arming out of the picture first, so `armed()` afterwards can only
    // have come from the selection this test makes.
    await dispatchListWheel(page);
    await clearSpyWrites(page);

    // active-divider-21 straddles the bottom edge of the list: if this selection armed the reveal
    // it would be centred and scrollTop would move. A sidebar-origin activation must not arm.
    const dispatched = await page.evaluate(() => {
      const label = document.querySelector('#session-list .session-item[data-session-id="active-divider-21"] .label');
      if (!label) return false;
      label.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, button: 0, pointerId: 7, pointerType: 'mouse' }));
      return true;
    });
    expect(dispatched).toBe(true);
    await waitFrames(page, 3);

    const result = await page.evaluate(() => ({
      activeTab: state.activeTab,
      scrollTop: document.getElementById('session-list').scrollTop,
      armed: window.CtmSidebarActiveReveal.armed(),
    }));
    expect(result.activeTab).toBe('active-divider-21');
    expect(result.scrollTop).toBe(0);
    expect(result.armed).toBe(false);
    expect(await spyWrites(page)).toEqual([]);
  });

  test('a return reveals the active row with no list mutation after the event', async ({ page }) => {
    await openRevealPage(page);
    await seedExpandedActiveSessions(page);
    await useTabOrder(page);
    await installScrollTopSpy(page);

    const parked = await page.evaluate(async () => {
      const list = document.getElementById('session-list');
      // A selection change arms the reveal. The programmatic scroll below is not a user
      // gesture, so the module stays armed with the row off-screen.
      state.activeTab = 'active-divider-2';
      renderSessionList(true);
      await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      list.scrollTop = list.scrollHeight;
      await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      const listBox = list.getBoundingClientRect();
      const row = list.querySelector('.session-group[data-session-id="active-divider-2"]');
      const box = row.getBoundingClientRect();
      return {
        armed: window.CtmSidebarActiveReveal.armed(),
        scrollTop: list.scrollTop,
        fullyVisible: box.top - listBox.top >= -1 && box.bottom - listBox.top <= list.clientHeight + 1,
      };
    });
    expect(parked.armed).toBe(true);
    expect(parked.fullyVisible).toBe(false);
    expect(parked.scrollTop).toBeGreaterThan(0);

    // Hide the document the way a background tab is hidden. The module must not write while it
    // cannot see the list, even though the row is off-screen and the reveal is armed.
    await page.evaluate(() => {
      window.__ctmVisibilityOverride = (value) => Object.defineProperty(document, 'visibilityState', {
        configurable: true,
        get: () => value,
      });
      window.__ctmVisibilityOverride('hidden');
      document.dispatchEvent(new Event('visibilitychange'));
    });
    await clearSpyWrites(page);
    await waitFrames(page, 3);
    expect(await spyWrites(page)).toEqual([]);

    // ...and on the way back in, with no list mutation after the event at all: the arming path
    // itself has to schedule the check (the observer is the only other way into runBatch).
    await page.evaluate(() => {
      window.__ctmVisibilityOverride('visible');
      document.dispatchEvent(new Event('visibilitychange'));
    });
    await waitFrames(page, 2);

    const after = await activeRowGeometry(page);
    expect(after.missing).toBe(false);
    expect(after.fullyVisible).toBe(true);
  });

  test('a return whose list re-renders afterwards still reveals the row', async ({ page }) => {
    await openRevealPage(page);
    await seedExpandedActiveSessions(page);
    await useTabOrder(page);
    await installScrollTopSpy(page);

    const parked = await page.evaluate(async () => {
      const list = document.getElementById('session-list');
      state.activeTab = 'active-divider-2';
      renderSessionList(true);
      await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      list.scrollTop = list.scrollHeight;
      window.__ctmVisibilityOverride = (value) => Object.defineProperty(document, 'visibilityState', {
        configurable: true,
        get: () => value,
      });
      window.__ctmVisibilityOverride('hidden');
      document.dispatchEvent(new Event('visibilitychange'));
      await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      window.__ctmVisibilityOverride('visible');
      document.dispatchEvent(new Event('visibilitychange'));
      // The reorder lands in the SAME task as the return, so the batch the return scheduled runs
      // against a list that has already moved the active row: rotation 24 leaves active-divider-2
      // at index 7 — content 233 px — while the list is still parked at its maximum offset, i.e.
      // the row sits above the fold. The boxes below are read synchronously, before any frame can
      // run, so they are exactly what that batch sees: the reveal is what brings the row back, not
      // a browser-side reset of the offset that happened to land it in view.
      state.tabOrder = state.tabOrder.slice(24).concat(state.tabOrder.slice(0, 24));
      renderSessionList(true);
      const row = list.querySelector('.session-group[data-session-id="active-divider-2"]');
      const listBox = list.getBoundingClientRect();
      const box = row.getBoundingClientRect();
      return {
        scrollTop: list.scrollTop,
        maxScrollTop: list.scrollHeight - list.clientHeight,
        rowTop: box.top - listBox.top,
        rowBottom: box.bottom - listBox.top,
      };
    });
    // Parked as intended: at the very bottom of the list, with the row above the fold.
    expect(parked.scrollTop).toBe(parked.maxScrollTop);
    expect(parked.rowTop).toBeLessThan(-1);
    expect(parked.rowBottom).toBeLessThan(0);

    await waitFrames(page, 2);

    const after = await activeRowGeometry(page);
    expect(after.missing).toBe(false);
    expect(after.fullyVisible).toBe(true);
    expect(after.scrollTop).toBeLessThan(parked.scrollTop);

    // The move is the module's, and it keeps the reveal armed: a scroll event whose offset matches
    // the value the module itself wrote is logged 'own', and only a user gesture disarms.
    const own = await waitForOwnWrite(page);
    expect(own).not.toBeNull();
    expect(own.scrollTop).toBe(after.scrollTop);
    expect(await page.evaluate(() => window.CtmSidebarActiveReveal.armed())).toBe(true);
  });

  // Brief item 4: `pageshow` (persisted) and `resume` are the other two ways back into a page that
  // was never torn down — a return whose list does not re-render afterwards would otherwise never be
  // checked, because the observer is the only other way into runBatch. Only the visibilitychange
  // path is exercised above.
  test('pageshow(persisted) and resume also schedule the reveal check', async ({ page }) => {
    await openRevealPage(page);
    await seedExpandedActiveSessions(page);
    await useTabOrder(page);
    await installScrollTopSpy(page);

    const park = () => page.evaluate(async () => {
      const list = document.getElementById('session-list');
      state.activeTab = 'active-divider-2';
      renderSessionList(true);
      await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      list.scrollTop = list.scrollHeight;
      await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      const listBox = list.getBoundingClientRect();
      const row = list.querySelector('.session-group[data-session-id="active-divider-2"]');
      const box = row.getBoundingClientRect();
      return {
        armed: window.CtmSidebarActiveReveal.armed(),
        scrollTop: list.scrollTop,
        fullyVisible: box.top - listBox.top >= -1 && box.bottom - listBox.top <= list.clientHeight + 1,
      };
    });

    const first = await park();
    expect(first.armed).toBe(true);
    expect(first.fullyVisible).toBe(false);

    // No list mutation after the event — only the lifecycle listener can lead to the reveal.
    await page.evaluate(() => {
      window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true }));
    });
    await waitFrames(page, 2);
    const afterPageShow = await activeRowGeometry(page);
    expect(afterPageShow.fullyVisible).toBe(true);

    const second = await park();
    expect(second.fullyVisible).toBe(false);
    expect(second.scrollTop).toBeGreaterThan(0);

    await page.evaluate(() => {
      document.dispatchEvent(new Event('resume'));
    });
    await waitFrames(page, 2);
    const afterResume = await activeRowGeometry(page);
    expect(afterResume.fullyVisible).toBe(true);

    // Neither path is a user gesture: the reveal is still armed after both.
    expect(await page.evaluate(() => window.CtmSidebarActiveReveal.armed())).toBe(true);
  });

  test('an already fully visible row is not written to across a batch', async ({ page }) => {
    await openRevealPage(page);
    await seedExpandedActiveSessions(page);
    await useTabOrder(page);
    await installScrollTopSpy(page);

    const armed = await page.evaluate(async () => {
      document.getElementById('session-list').scrollTop = 0;
      state.activeTab = 'active-divider-9';
      renderSessionList(true);
      await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      return window.CtmSidebarActiveReveal.armed();
    });
    expect(armed).toBe(true);

    await clearSpyWrites(page);
    await page.evaluate(() => {
      document.querySelector('#session-list .session-group').classList.toggle('ctm-reveal-probe-1f');
    });
    await waitFrames(page, 3);

    const geometry = await activeRowGeometry(page);
    expect(geometry.fullyVisible).toBe(true);
    expect(geometry.scrollTop).toBe(0);
    expect(await spyWrites(page)).toEqual([]);

    // Positive control: the spy is live, so an empty list above means "no write", not "no spy".
    const spyLive = await page.evaluate(() => {
      document.getElementById('session-list').scrollTop = 7;
      return window.__ctmScrollSpy.writes.length > 0;
    });
    expect(spyLive).toBe(true);
  });

  test('computeRevealScrollTop top-aligns, clamps and stays silent when nothing is needed', async ({ page }) => {
    await openRevealPage(page);
    const cases = await page.evaluate(() => {
      const fn = window.CtmSidebarActiveReveal.computeRevealScrollTop;
      return {
        tallRow: fn({ scrollTop: 100, clientHeight: 200, scrollHeight: 900, rowTop: 300, rowHeight: 250 }),
        contentEnd: fn({ scrollTop: 0, clientHeight: 200, scrollHeight: 900, rowTop: 850, rowHeight: 40 }),
        visible: fn({ scrollTop: 100, clientHeight: 400, scrollHeight: 1200, rowTop: 200, rowHeight: 40 }),
        alreadyAtTarget: fn({ scrollTop: 5, clientHeight: 200, scrollHeight: 900, rowTop: 5, rowHeight: 250 }),
      };
    });
    // A row taller than the list is top-aligned.
    expect(cases.tallRow).toBe(300);
    // A row at the content end clamps to scrollHeight - clientHeight.
    expect(cases.contentEnd).toBe(700);
    // Already visible: no write.
    expect(cases.visible).toBeNull();
    // Not fully visible, but its (top-aligned) target is where the list already is: no write.
    expect(cases.alreadyAtTarget).toBeNull();
  });

  test('an active id with no rendered row is a silent no-op', async ({ page }) => {
    const pageErrors = [];
    page.on('pageerror', (error) => pageErrors.push(String(error)));
    await openRevealPage(page);
    await seedExpandedActiveSessions(page);
    await useTabOrder(page);
    await installScrollTopSpy(page);
    await page.evaluate(() => { document.getElementById('session-list').scrollTop = 0; });
    await waitFrames(page, 2);

    await clearSpyWrites(page);
    const missing = await page.evaluate(async () => {
      state.activeTab = 'no-such-session';
      renderSessionList(true);
      await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      return {
        rendered: document.querySelectorAll('#session-list .session-group[data-session-id="no-such-session"]').length,
        armed: window.CtmSidebarActiveReveal.armed(),
        scrollTop: document.getElementById('session-list').scrollTop,
      };
    });
    expect(missing.rendered).toBe(0);
    expect(missing.scrollTop).toBe(0);
    expect(missing.armed).toBe(true);
    expect(await spyWrites(page)).toEqual([]);

    await clearSpyWrites(page);
    const nullId = await page.evaluate(async () => {
      state.activeTab = null;
      renderSessionList(true);
      await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      return {
        activeTab: state.activeTab,
        armed: window.CtmSidebarActiveReveal.armed(),
        scrollTop: document.getElementById('session-list').scrollTop,
      };
    });
    expect(nullId.activeTab).toBeNull();
    expect(nullId.scrollTop).toBe(0);
    expect(nullId.armed).toBe(true);
    expect(await spyWrites(page)).toEqual([]);
    expect(pageErrors).toEqual([]);
  });

  test('scroll anchoring is untouched before and after a reveal', async ({ page }) => {
    await openRevealPage(page);
    await seedExpandedActiveSessions(page);
    await useTabOrder(page);

    const before = await page.evaluate(() => getComputedStyle(document.getElementById('session-list')).overflowAnchor);
    await page.evaluate(() => {
      document.getElementById('session-list').scrollTop = 0;
      state.activeTab = 'active-divider-25';
      renderSessionList(true);
    });
    await waitFrames(page, 2);
    const after = await page.evaluate(() => getComputedStyle(document.getElementById('session-list')).overflowAnchor);

    expect((await activeRowGeometry(page)).fullyVisible).toBe(true);
    expect(before).toBe('auto');
    expect(after).toBe('auto');
  });

  test('500 random reorders write at most once per frame, and none after a wheel', async ({ page }) => {
    await openRevealPage(page);
    await seedExpandedActiveSessions(page);
    await useTabOrder(page);
    // The pump goes in first, so the spy's frame ticker is one of the callbacks the pump runs (see
    // installFramePump): the test's frame count and the module's batch are then the same frame.
    await installFramePump(page);
    await installScrollTopSpy(page);

    const result = await page.evaluate(async () => {
      const list = document.getElementById('session-list');
      // One frame per reorder, produced by the pump instead of waited for from the display.
      const frame = () => window.__ctmFramePump.pump();
      const spy = window.__ctmScrollSpy;
      let seed = 20261016;
      const random = () => {
        seed = (seed * 1103515245 + 12345) % 2147483648;
        return seed / 2147483648;
      };
      const phase = async (rounds) => {
        spy.writes.length = 0;
        const startFrame = spy.frame;
        for (let i = 0; i < rounds; i += 1) {
          const n = 1 + Math.floor(random() * (state.tabOrder.length - 1));
          state.tabOrder = state.tabOrder.slice(n).concat(state.tabOrder.slice(0, n));
          renderSessionList(true);
          // One frame per reorder: the observer callback runs as a microtask, so the module's batch
          // for this render runs inside this frame.
          await frame();
        }
        return { writes: spy.writes.map((write) => ({ ...write })), frames: spy.frame - startFrame };
      };
      const visible = () => {
        const listBox = list.getBoundingClientRect();
        const row = list.querySelector(`.session-group[data-session-id="${CSS.escape(String(state.activeTab))}"]`);
        if (!row) return false;
        const box = row.getBoundingClientRect();
        return box.top - listBox.top >= -1 && box.bottom - listBox.top <= list.clientHeight + 1;
      };

      // Start with the active row past the fold, so the armed phase really has something to chase.
      state.tabOrder = state.tabOrder.filter((id) => id !== state.activeTab).concat([state.activeTab]);
      list.scrollTop = 0;
      renderSessionList(true);
      await frame();
      await frame();

      const armedPhase = await phase(500);
      const armedVisible = visible();

      list.dispatchEvent(new WheelEvent('wheel', { bubbles: true, cancelable: true, deltaY: 40 }));
      const disarmedStart = list.scrollTop;
      const disarmedPhase = await phase(500);

      return {
        armedPhase,
        armedVisible,
        disarmedPhase,
        disarmedStart,
        disarmedEnd: list.scrollTop,
        armed: window.CtmSidebarActiveReveal.armed(),
      };
    });

    // The rule for a measurement the test must not gate on: record it, do not assert it.
    test.info().annotations.push({
      type: 'measurement',
      description: `reorder churn: armed ${result.armedPhase.frames} frames / ${result.armedPhase.writes.length} writes, `
        + `disarmed ${result.disarmedPhase.frames} frames / ${result.disarmedPhase.writes.length} writes`,
    });
    const perFrame = new Map();
    for (const write of result.armedPhase.writes) {
      perFrame.set(write.frame, (perFrame.get(write.frame) || 0) + 1);
    }
    expect(Math.max(0, ...perFrame.values())).toBeLessThanOrEqual(1);
    // Non-vacuous: the armed phase really did chase the row...
    expect(result.armedPhase.writes.length).toBeGreaterThan(0);
    expect(result.armedPhase.frames).toBeGreaterThanOrEqual(500);
    // ...and ended with it fully visible.
    expect(result.armedVisible).toBe(true);
    // One wheel on the list hands ownership over for good.
    expect(result.armed).toBe(false);
    expect(result.disarmedPhase.writes).toEqual([]);
    expect(result.disarmedEnd).toBe(result.disarmedStart);
  });

  test('the rotate-7 scrollTop delta is annotated, not asserted', async ({ page }) => {
    await openRevealPage(page);
    await seedExpandedActiveSessions(page);
    await useTabOrder(page);

    await page.evaluate(() => {
      document.getElementById('session-list').scrollTop = 0;
      state.activeTab = 'active-divider-15';
      renderSessionList(true);
    });
    await waitFrames(page, 2);
    const preRotate = await page.evaluate(() => document.getElementById('session-list').scrollTop);

    await rotateTabOrder(page, 7);
    await waitFrames(page, 2);
    const post = await page.evaluate(() => {
      const list = document.getElementById('session-list');
      return { scrollTop: list.scrollTop, anchor: getComputedStyle(list).overflowAnchor };
    });

    // The original measurement (scrollTop 188 -> 291 under default anchoring) is recorded as an
    // annotation: a browser change in anchoring behaviour must be visible without gating the run.
    // A separate test guards that we did not switch anchoring off to get here.
    test.info().annotations.push({
      type: 'measurement',
      description: `rotate-7 reorder with the reveal armed: scrollTop ${preRotate} -> ${post.scrollTop}, overflowAnchor ${post.anchor}`,
    });
    expect(post.anchor).toBe('auto');
    expect((await activeRowGeometry(page)).fullyVisible).toBe(true);
  });
});
