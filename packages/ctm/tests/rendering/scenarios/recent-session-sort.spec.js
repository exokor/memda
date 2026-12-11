// @ts-check
const { test, expect } = require('@playwright/test');
const { openCTM: openCTMRaw, installRenderIsolation } = require('../helpers/terminal-helpers');
installRenderIsolation(test);

// Every test here replaces `allRecentSessions` with a fixture. The page's own sidebar load
// (_runInitialSidebarBootstrap, delayed 1.2-2 s on a fast-panel route) calls loadRecentSessions(),
// which assigns it again when it lands and wipes the fixture mid-test; and a cold server answers
// that first load with a stale/degraded list, which schedules a bounded re-poll
// (_scheduleRecentStaleRepoll) that lands seconds later. Wait for the bootstrap load and for the
// catalog to be fresh (no re-poll pending, "refreshing" chip hidden) before the test injects.
async function openCTM(page) {
  let recentResponses = 0;
  page.on('response', (r) => { if (r.url().includes('/api/recent-sessions')) recentResponses += 1; });
  await openCTMRaw(page);
  await page.waitForFunction(() => _initialSidebarBootstrapStarted === true);
  await expect.poll(() => recentResponses).toBeGreaterThan(0);
  const frames = () => page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  await frames();
  await page.waitForFunction(() => _recentStaleRepollTimer === null && document.getElementById('recent-refreshing-chip')?.hidden !== false);
  await frames();
}

test.describe('Recent session sorting', () => {
  // Choosing a project in the filter persists `project_filter` as a server-side UI pref that every
  // later page load (in this spec and the next one) re-applies; clear it so no later test starts filtered.
  test.afterEach(async ({ page }) => {
    await page.evaluate(() => (typeof savePrefs === 'function' ? savePrefs({ project_filter: '', agent_filter: '', session_sort: 'recent' }) : null)).catch(() => {});
  });

  test('project filter is searchable and preserves normalized worktree grouping', async ({ page }) => {
    await openCTM(page);

    await page.evaluate(() => {
      const base = Date.parse('2026-05-04T12:00:00.000Z');
      const isoAgo = (ms) => new Date(base - ms).toISOString();
      const minute = 60 * 1000;

      document.getElementById('show-titles').checked = true;
      document.getElementById('this-device').checked = false;
      document.getElementById('recent-search').value = '';
      currentProjectFilter = '';
      currentAgentFilter = '';
      showEmptyOnly = false;
      currentSessionSort = 'recent';
      pinnedSessionIds = [];
      allRecentSessions = [
        {
          sessionId: 'tools-main',
          project: '/Users/example-test/ws/project',
          cwd: '/Users/example-test/ws/project',
          title: 'tools',
          aiTitle: 'tools',
          agent: 'codex',
          isEmpty: false,
          userMsgCount: 1,
          modifiedAt: isoAgo(minute),
          fileModifiedAt: isoAgo(minute),
          timestamp: isoAgo(minute),
        },
        {
          sessionId: 'app-cms-root',
          project: '/Users/example-test/ws/app-cms',
          cwd: '/Users/example-test/ws/app-cms',
          title: 'app cms',
          aiTitle: 'app cms',
          agent: 'claude',
          isEmpty: false,
          userMsgCount: 2,
          modifiedAt: isoAgo(2 * minute),
          fileModifiedAt: isoAgo(2 * minute),
          timestamp: isoAgo(2 * minute),
        },
        {
          sessionId: 'app-cms-worktree',
          project: '/Users/example-test/ws/app-cms/.claude/worktrees/fix-a',
          cwd: '/Users/example-test/ws/app-cms/.claude/worktrees/fix-a',
          title: 'app cms worktree',
          aiTitle: 'app cms worktree',
          agent: 'claude',
          isEmpty: false,
          userMsgCount: 3,
          modifiedAt: isoAgo(3 * minute),
          fileModifiedAt: isoAgo(3 * minute),
          timestamp: isoAgo(3 * minute),
        },
        {
          sessionId: 'home',
          project: '/Users/example-test/ws/home',
          cwd: '/Users/example-test/ws/home',
          title: 'home',
          aiTitle: 'home',
          agent: 'memda',
          isEmpty: false,
          userMsgCount: 4,
          modifiedAt: isoAgo(4 * minute),
          fileModifiedAt: isoAgo(4 * minute),
          timestamp: isoAgo(4 * minute),
        },
      ];

      populateProjectFilter(allRecentSessions);
      renderFilteredSessions();
    });

    await page.locator('#project-filter-trigger').click();
    await expect(page.locator('#project-filter-popover')).toBeVisible();
    await page.locator('#project-filter-search').fill('app-cms');

    const visibleOptions = page.locator('#project-filter-results .project-filter-option');
    await expect(visibleOptions).toHaveCount(1);
    await expect(visibleOptions.first()).toContainText('~/ws/app-cms');
    await expect(visibleOptions.first()).toContainText('2');

    await visibleOptions.first().click();
    await expect(page.locator('#project-filter-label')).toHaveText('~/ws/app-cms');
    await expect(page.locator('#project-filter')).toHaveValue('/Users/example-test/ws/app-cms');
    await expect(page.locator('#project-filter-popover')).toBeHidden();

    // A filter change schedules the local render (150 ms coalesce), so wait for it.
    await expect(page.locator('#recent-session-list .recent-item')).toHaveCount(2);
    const ids = await page.$$eval('#recent-session-list .recent-item', rows => rows.map(row => row.getAttribute('data-session-id')));
    expect(ids).toEqual(['app-cms-root', 'app-cms-worktree']);
  });

  test('project filter popover stays viewport-anchored without scrolling the sidebar', async ({ page }) => {
    await openCTM(page);
    await page.setViewportSize({ width: 1200, height: 900 });

    await page.evaluate(() => {
      const sidebar = document.getElementById('sidebar');
      const activeList = document.getElementById('session-list');
      const recentList = document.getElementById('recent-session-list');
      if (!sidebar || !activeList || !recentList) throw new Error('sidebar fixture is unavailable');

      // Match a user-resized sidebar with a tall Active Sessions pane. The Recent
      // Sessions controls then sit near the viewport bottom, where the picker must
      // open upward without asking the overflow-hidden sidebar to reveal it.
      sidebar.style.width = '390px';
      activeList.style.flex = '1 1 auto';
      recentList.style.flex = '0 0 0px';

      currentProjectFilter = '';
      _projectFilterOptions = [
        { value: '', label: 'All Projects', shortLabel: 'All Projects', count: 204 },
        ...Array.from({ length: 12 }, (_, index) => ({
          value: `/Users/example-test/ws/project-${index}`,
          label: `~/ws/project-${index}`,
          shortLabel: `~/ws/project-${index}`,
          count: index + 1,
        })),
      ];
      renderProjectFilterControl();
    });

    const sidebar = page.locator('#sidebar');
    const trigger = page.locator('#project-filter-trigger');
    const popover = page.locator('#project-filter-popover');
    await expect(sidebar).toHaveJSProperty('scrollLeft', 0);

    await trigger.click();
    await expect(popover).toBeVisible();
    await expect(page.locator('#project-filter-search')).toBeFocused();
    await expect(sidebar).toHaveJSProperty('scrollLeft', 0);

    const geometry = await page.evaluate(() => {
      const sidebarRect = document.getElementById('sidebar').getBoundingClientRect();
      const triggerRect = document.getElementById('project-filter-trigger').getBoundingClientRect();
      const popoverRect = document.getElementById('project-filter-popover').getBoundingClientRect();
      const sampleX = Math.min(window.innerWidth - 2, popoverRect.right - 2);
      const sampleY = Math.min(window.innerHeight - 2, popoverRect.top + 18);
      const hit = document.elementFromPoint(sampleX, sampleY);
      return {
        sidebarRight: sidebarRect.right,
        triggerTop: triggerRect.top,
        popover: {
          top: popoverRect.top,
          right: popoverRect.right,
          bottom: popoverRect.bottom,
        },
        popoverOwnsVisibleEdge: !!hit && !!hit.closest('#project-filter-popover'),
        viewport: { width: window.innerWidth, height: window.innerHeight },
      };
    });

    expect(geometry.popover.right).toBeGreaterThan(geometry.sidebarRight);
    expect(geometry.popover.right).toBeLessThanOrEqual(geometry.viewport.width - 10);
    expect(geometry.popover.top).toBeGreaterThanOrEqual(10);
    expect(geometry.popover.bottom).toBeLessThanOrEqual(geometry.triggerTop - 5);
    expect(geometry.popoverOwnsVisibleEdge).toBe(true);
  });

  test('shows compact model provider badges in recent rows', async ({ page }) => {
    await openCTM(page);

    const badges = await page.evaluate(() => {
      const base = Date.parse('2026-05-04T12:00:00.000Z');
      const isoAgo = (ms) => new Date(base - ms).toISOString();
      const minute = 60 * 1000;

      document.getElementById('show-titles').checked = true;
      document.getElementById('this-device').checked = false;
      document.getElementById('recent-search').value = '';
      currentProjectFilter = '';
      currentAgentFilter = '';
      showEmptyOnly = false;
      currentSessionSort = 'recent';
      pinnedSessionIds = [];
      allRecentSessions = [
        {
          sessionId: 'codex-openai',
          project: '/Users/example-test/ws/project',
          cwd: '/Users/example-test/ws/project',
          title: 'Codex review',
          aiTitle: 'Codex review',
          agent: 'codex',
          model: 'gpt-5.5',
          isEmpty: false,
          userMsgCount: 2,
          modifiedAt: isoAgo(minute),
          fileModifiedAt: isoAgo(minute),
          timestamp: isoAgo(minute),
        },
        {
          sessionId: 'claude-desktop-anthropic',
          project: 'Claude Desktop',
          cwd: '',
          title: 'Home task',
          aiTitle: 'Home task',
          agent: 'claude-desktop',
          isEmpty: false,
          userMsgCount: 1,
          modifiedAt: isoAgo(2 * minute),
          fileModifiedAt: isoAgo(2 * minute),
          timestamp: isoAgo(2 * minute),
        },
        {
          sessionId: 'memda-deepseek',
          project: '/repo',
          cwd: '/repo',
          title: 'Memda task',
          aiTitle: 'Memda task',
          agent: 'memda',
          model: 'deepseek-v4-pro',
          modelProvider: 'deepseek',
          isEmpty: false,
          userMsgCount: 3,
          modifiedAt: isoAgo(3 * minute),
          fileModifiedAt: isoAgo(3 * minute),
          timestamp: isoAgo(3 * minute),
        },
        {
          sessionId: 'cursor-agent',
          project: '/Users/example-test/ws/project/.claude/worktrees/agent',
          cwd: '/Users/example-test/ws/project/.claude/worktrees/agent',
          title: 'agent',
          aiTitle: 'agent',
          agent: 'cursor',
          isEmpty: false,
          userMsgCount: 0,
          modifiedAt: isoAgo(4 * minute),
          fileModifiedAt: isoAgo(4 * minute),
          timestamp: isoAgo(4 * minute),
        },
      ];

      renderFilteredSessions();
      return Array.from(document.querySelectorAll('#recent-session-list .recent-item'))
        .map(row => {
          const badge = row.querySelector('.recent-model-provider');
          return {
            id: row.getAttribute('data-session-id'),
            text: badge ? badge.textContent.trim() : '',
            title: badge ? badge.getAttribute('title') : '',
          };
        });
    });

    // The chip names the coding agent; the model/provider rides in the tooltip.
    expect(badges).toEqual([
      { id: 'codex-openai', text: 'Codex', title: 'Codex · gpt-5.5' },
      { id: 'claude-desktop-anthropic', text: 'Claude Desktop', title: 'Agent: Claude Desktop' },
      { id: 'memda-deepseek', text: 'Memda', title: 'Memda · DeepSeek · deepseek-v4-pro' },
      { id: 'cursor-agent', text: 'Cursor', title: 'Agent: Cursor' },
    ]);
  });

  test('marks recent rows that are already open active sessions', async ({ page }) => {
    await openCTM(page);

    const result = await page.evaluate(() => {
      const base = Date.parse('2026-05-04T12:00:00.000Z');
      const isoAgo = (ms) => new Date(base - ms).toISOString();
      const minute = 60 * 1000;

      document.getElementById('show-titles').checked = true;
      document.getElementById('this-device').checked = false;
      document.getElementById('recent-search').value = '';
      currentProjectFilter = '';
      currentAgentFilter = '';
      showEmptyOnly = false;
      currentSessionSort = 'recent';
      pinnedSessionIds = [];
      state.sessions.clear();
      state.sessions.set('ctm-active-session', {
        meta: {
          id: 'ctm-active-session',
          sessionId: 'ctm-active-session',
          label: 'Open Memda Coding tab',
          cwd: '/repo',
          agentType: 'codex',
          agentSessionId: 'agent-active-session',
          agentSessionIds: ['agent-active-session'],
          providerResumeIds: ['resume-active-session'],
        },
      });

      allRecentSessions = [
        {
          sessionId: 'agent-active-session',
          project: '/repo',
          cwd: '/repo',
          title: 'Memda Coding',
          aiTitle: 'Memda Coding',
          agent: 'codex',
          model: 'gpt-5.5',
          isEmpty: false,
          userMsgCount: 8,
          modifiedAt: isoAgo(minute),
          fileModifiedAt: isoAgo(minute),
          timestamp: isoAgo(minute),
        },
        {
          sessionId: 'agent-duplicate-title',
          project: '/repo',
          cwd: '/repo',
          title: 'Memda Coding',
          aiTitle: 'Memda Coding',
          agent: 'codex',
          model: 'gpt-5.5',
          isEmpty: false,
          userMsgCount: 4,
          modifiedAt: isoAgo(2 * minute),
          fileModifiedAt: isoAgo(2 * minute),
          timestamp: isoAgo(2 * minute),
        },
      ];

      const readRows = () => Array.from(document.querySelectorAll('#recent-session-list .recent-item'))
        .map(row => {
          const badge = row.querySelector('.recent-active-badge');
          return {
            id: row.getAttribute('data-session-id'),
            active: row.classList.contains('active-session'),
            activeId: row.getAttribute('data-active-session-id'),
            badge: badge ? badge.textContent.trim() : '',
            title: badge ? badge.getAttribute('title') : '',
          };
        });

      renderFilteredSessions();
      const sidebarRows = readRows();

      state.sessions.delete('ctm-active-session');
      refreshRecentActiveSessionBadges();
      const afterCloseRows = readRows();

      state.sessions.set('ctm-active-session', {
        meta: {
          id: 'ctm-active-session',
          label: 'Open Memda Coding tab',
          agentType: 'codex',
          agentSessionId: 'agent-active-session',
          agentSessionIds: ['agent-active-session'],
        },
      });
      renderServerSearchResults(allRecentSessions, allRecentSessions.length, 'Memda');
      const serverSearchRows = readRows();

      window.__recentActiveClickActivations = [];
      window.__recentActiveClickReviews = [];
      window.__realActivateTabForRecentActiveTest = window.activateTab;
      window.__realOpenSessionReviewForRecentActiveTest = window.openSessionReview;
      window.activateTab = function(id) {
        state.activeTab = id;
        window.__recentActiveClickActivations.push(id);
      };
      window.openSessionReview = function(id) {
        window.__recentActiveClickReviews.push(id);
      };

      return { sidebarRows, afterCloseRows, serverSearchRows };
    });

    expect(result.sidebarRows).toEqual([
      {
        id: 'agent-active-session',
        active: true,
        activeId: 'ctm-active-session',
        badge: 'Active',
        title: 'Already open in Active Sessions: Open Memda Coding tab',
      },
      {
        id: 'agent-duplicate-title',
        active: false,
        activeId: null,
        badge: '',
        title: '',
      },
    ]);
    expect(result.afterCloseRows.every(row => !row.active && !row.badge && row.activeId === null)).toBe(true);
    expect(result.serverSearchRows[0]).toMatchObject({
      id: 'agent-active-session',
      active: true,
      activeId: 'ctm-active-session',
      badge: 'Active',
    });
    expect(result.serverSearchRows[1]).toMatchObject({
      id: 'agent-duplicate-title',
      active: false,
      activeId: null,
      badge: '',
    });

    await page.locator('#recent-session-list .recent-item[data-session-id="agent-active-session"]').click();
    // No settle sleep: the poll below waits on the exact state the click must produce (active tab
    // plus the activation spy), bounded by the config's expect.timeout
    // (tests/rendering/playwright.config.js:28) -- no shorter than the 350 ms it replaced.
    await expect.poll(() => page.evaluate(() => ({
      activeTab: state.activeTab,
      activations: window.__recentActiveClickActivations,
      reviews: window.__recentActiveClickReviews,
    }))).toEqual({
      activeTab: 'ctm-active-session',
      activations: ['ctm-active-session'],
      reviews: [],
    });

    await page.evaluate(() => {
      if (window.__realActivateTabForRecentActiveTest) window.activateTab = window.__realActivateTabForRecentActiveTest;
      if (window.__realOpenSessionReviewForRecentActiveTest) window.openSessionReview = window.__realOpenSessionReviewForRecentActiveTest;
    });
  });

  test('Newest orders by durable update time even when sessions are starred or active', async ({ page }) => {
    await openCTM(page);

    const order = await page.evaluate(() => {
      const base = Date.parse('2026-05-04T12:00:00.000Z');
      const isoAgo = (ms) => new Date(base - ms).toISOString();
      const day = 24 * 60 * 60 * 1000;
      const hour = 60 * 60 * 1000;

      document.getElementById('show-titles').checked = true;
      document.getElementById('this-device').checked = false;
      document.getElementById('recent-search').value = '';
      currentProjectFilter = '';
      currentAgentFilter = '';
      showEmptyOnly = false;
      currentSessionSort = 'recent';
      pinnedSessionIds = ['pinned-thirteen-days', 'pinned-six-days'];
      allRecentSessions = [
        {
          sessionId: 'pinned-thirteen-days',
          project: '/repo',
          cwd: '/repo',
          title: 'Pinned thirteen days',
          aiTitle: 'Pinned thirteen days',
          isEmpty: false,
          userMsgCount: 11,
          modifiedAt: isoAgo(13 * day),
          fileModifiedAt: isoAgo(13 * day),
          lastActivity: new Date().toISOString(),
          timestamp: isoAgo(20 * day),
        },
        {
          sessionId: 'unpinned-one-hour',
          project: '/repo',
          cwd: '/repo',
          title: 'Unpinned one hour',
          aiTitle: 'Unpinned one hour',
          isEmpty: false,
          userMsgCount: 12,
          modifiedAt: isoAgo(hour),
          fileModifiedAt: isoAgo(hour),
          timestamp: isoAgo(20 * day),
        },
        {
          sessionId: 'pinned-six-days',
          project: '/repo',
          cwd: '/repo',
          title: 'Pinned six days',
          aiTitle: 'Pinned six days',
          isEmpty: false,
          userMsgCount: 13,
          modifiedAt: isoAgo(6 * day),
          fileModifiedAt: isoAgo(6 * day),
          timestamp: isoAgo(20 * day),
        },
        {
          sessionId: 'unpinned-twenty-eight-days',
          project: '/repo',
          cwd: '/repo',
          title: 'Unpinned twenty eight days',
          aiTitle: 'Unpinned twenty eight days',
          isEmpty: false,
          userMsgCount: 14,
          modifiedAt: isoAgo(28 * day),
          fileModifiedAt: isoAgo(28 * day),
          timestamp: isoAgo(28 * day),
        },
      ];

      renderFilteredSessions();
      return Array.from(document.querySelectorAll('#recent-session-list .recent-item'))
        .map(el => el.getAttribute('data-session-id'));
    });

    expect(order).toEqual([
      'unpinned-one-hour',
      'pinned-six-days',
      'pinned-thirteen-days',
      'unpinned-twenty-eight-days',
    ]);
  });
});
