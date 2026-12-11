'use strict';

// Active Sessions "Computers" filter, driven through the REAL #active-sort <select>.

const { test, expect } = require('@playwright/test');
const { getBaseURL, openCTM, installRenderIsolation } = require('../helpers/terminal-helpers');
installRenderIsolation(test);

const ROWS = [
  { id: 'cf-local-1', cwd: '/Users/example-tester/ws/alpha' },
  { id: 'cf-local-2', cwd: '/Users/example-tester/ws/beta' },
  { id: 'cf-laptop-1', cwd: '/Users/example-tester/ws/alpha', machine: 'm-laptop-a', machineName: 'laptop-a' },
  { id: 'cf-box-a-1', cwd: '/Users/example-tester/ws/alpha', machine: 'm-box-a', machineName: 'Box A' },
  { id: 'cf-box-a-2', cwd: '/Users/example-tester/ws/beta', machine: 'm-box-a', machineName: 'Box A' },
];

async function seed(page, rows, sort = 'by_activity') {
  await page.evaluate(({ rows, sort }) => {
    if (typeof showStandupDashboard === 'function') showStandupDashboard({ skipHash: true, skipPersist: true });
    window.savePref = function() {};
    window.savePrefs = function() {};
    currentActiveComputerFilter = null;
    const now = Date.now();
    state.sessions.clear();
    state.tabOrder = [];
    rows.forEach((r, i) => {
      state.tabOrder.push(r.id);
      const meta = { id: r.id, label: r.id, title: r.id, cmd: 'claude', cwd: r.cwd, createdAt: now - i, lastActivity: now - i };
      if (r.machine) { meta.machine = r.machine; meta.machineName = r.machineName; }
      state.sessions.set(r.id, { meta, linkedPrompts: [] });
    });
    state.activeTab = rows[0].id;
    currentActiveSort = sort;
    activeListExpanded = true;
    activeListVisibleLimit = 30;
    renderSessionList(true);
  }, { rows, sort });
}

const rowLoc = (page) => page.locator('#session-list .session-group[data-session-id]');

// The Recent Sessions search also narrows the Active list, and the Active header now NAMES that filter
// with a dismissible chip, so an almost-empty list reads as filtered rather than missing. Synthetic
// ids and cwds only (no real host).
test.describe('Active live-filter chip', () => {
  const liveChip = (page) => page.locator('#active-live-filter-chip button.live-filter-chip');

  test('a typed search shows the ⌕ chip, narrows the list, and the chip clears the search', async ({ page }) => {
    await openCTM(page);
    await seed(page, ROWS);
    await expect(rowLoc(page)).toHaveCount(5);
    await expect(liveChip(page)).toHaveCount(0);

    // Typing into the Recent search narrows the Active list and names the filter in its header.
    await page.locator('#recent-search').fill('local');
    await expect(liveChip(page)).toHaveCount(1);
    await expect(liveChip(page)).toHaveAttribute('data-live-filter', 'query');
    await expect(liveChip(page)).toContainText('⌕ “local”');
    await expect(liveChip(page)).toHaveAttribute('aria-label', 'Remove search filter: ⌕ “local”');
    await expect(liveChip(page)).toHaveAttribute('title', 'Active Sessions are also filtered by the Recent Sessions search — click to clear');
    await expect(rowLoc(page)).toHaveCount(2);
    expect(await rowLoc(page).evaluateAll((els) => els.map((e) => e.dataset.sessionId).sort()))
      .toEqual(['cf-local-1', 'cf-local-2']);

    // The empty-result early return still paints the chip (it is painted before the return).
    await page.locator('#recent-search').fill('local-zzz-none');
    await expect(rowLoc(page)).toHaveCount(0);
    await expect(liveChip(page)).toHaveCount(1);
    await page.locator('#recent-search').fill('local');
    await expect(rowLoc(page)).toHaveCount(2);

    // Clicking the chip clears the search, drops the chip and restores the full list.
    await liveChip(page).click();
    await expect(page.locator('#recent-search')).toHaveValue('');
    await expect(liveChip(page)).toHaveCount(0);
    await expect(rowLoc(page)).toHaveCount(5);
  });
});

test.describe('Active sessions Computers filter', () => {
  test('real select filters to one computer and back', async ({ page }) => {
    await openCTM(page);
    await seed(page, ROWS);
    await expect(rowLoc(page)).toHaveCount(5);
    const sel = page.locator('#active-sort');
    await expect(sel).toHaveValue('by_activity');
    await expect(sel).not.toHaveClass(/computer-filtered/);

    // Option order inside the optgroup.
    const labels = await page.$$eval('#active-sort optgroup[label="Computers"] option', (os) =>
      os.map((o) => o.textContent.replace(/^✓ /, '').trim()));
    expect(labels).toEqual(['All computers', 'Local', 'laptop-a', 'Box A']);

    // Picking one computer narrows the list to its rows and marks the select as filtered.
    await sel.selectOption('computer:m-box-a');
    await expect(rowLoc(page)).toHaveCount(2);
    const ids = await rowLoc(page).evaluateAll((els) => els.map((e) => e.dataset.sessionId).sort());
    expect(ids).toEqual(['cf-box-a-1', 'cf-box-a-2']);
    await expect(sel).toHaveValue('by_activity');
    await expect(sel).toHaveClass(/computer-filtered/);
    const boxAText = await page.locator('#active-sort option[value="computer:m-box-a"]').textContent();
    expect(boxAText.startsWith('✓ ')).toBe(true);

    // All computers restores the full list and clears the filtered mark.
    await sel.selectOption('computer:*');
    await expect(rowLoc(page)).toHaveCount(5);
    await expect(sel).not.toHaveClass(/computer-filtered/);
    await expect(sel).toHaveValue('by_activity');
  });

  test('a single computer shows no Computers optgroup', async ({ page }) => {
    await openCTM(page);
    await seed(page, ROWS.slice(0, 2));
    await expect(rowLoc(page)).toHaveCount(2);
    await expect(page.locator('#active-sort optgroup')).toHaveCount(0);
  });

  test('filter combines with by_project', async ({ page }) => {
    await openCTM(page);
    await seed(page, ROWS);
    await page.locator('#active-sort').selectOption('computer:m-box-a');
    await page.locator('#active-sort').selectOption('by_project');
    await expect(page.locator('#active-sort')).toHaveValue('by_project');
    await expect(page.locator('#active-sort')).toHaveClass(/computer-filtered/);
    await expect(page.locator('#session-list .project-sep')).not.toHaveCount(0);
    const ids = await rowLoc(page).evaluateAll((els) => els.map((e) => e.dataset.sessionId).sort());
    expect(ids).toEqual(['cf-box-a-1', 'cf-box-a-2']);
  });

  // The computer filter chip clears both lists. Recent rows are seeded straight into allRecentSessions (the cache the
  // sidebar filters read) and drawn through the real renderFilteredSessions(); the filter is then driven
  // through the real #active-sort <select> and the chip is operated with a real click and a real Enter.
  async function seedRecent(page) {
    await page.evaluate(() => {
      const iso = new Date().toISOString();
      const mk = (id, extra) => Object.assign({
        sessionId: id, project: '/Users/example-tester/ws/alpha', cwd: '/Users/example-tester/ws/alpha', title: id, aiTitle: id,
        agent: 'claude', isEmpty: false, userMsgCount: 3, modifiedAt: iso, fileModifiedAt: iso, timestamp: iso,
      }, extra);
      window.fetch = () => new Promise(() => {}); // keep the periodic recent fetch from replacing the seeded rows
      allRecentSessions = [
        mk('rc-local-1', {}),
        mk('rc-laptop-1', { machine: 'm-laptop-a', machineName: 'laptop-a' }),
        mk('rc-box-a-1', { machine: 'm-box-a', machineName: 'Box A' }),
        mk('rc-box-a-2', { machine: 'm-box-a', machineName: 'Box A' }),
      ];
      renderFilteredSessions();
    });
  }
  const recentIds = (page) => page.locator('#recent-session-list .recent-item[data-session-id]')
    .evaluateAll((els) => els.map((e) => e.dataset.sessionId).sort());

  for (const how of ['click', 'Enter']) {
    test(`the chip clears the filter in both lists (${how})`, async ({ page }) => {
      await openCTM(page);
      await seed(page, ROWS);
      await seedRecent(page);
      expect(await recentIds(page)).toEqual(['rc-local-1', 'rc-laptop-1', 'rc-box-a-1', 'rc-box-a-2']);
      await expect(page.locator('.computer-filter-chip')).toHaveCount(0);

      await page.locator('#active-sort').selectOption('computer:m-box-a');
      await expect(rowLoc(page)).toHaveCount(2);
      await expect.poll(() => recentIds(page)).toEqual(['rc-box-a-1', 'rc-box-a-2']);
      const activeChip = page.locator('#active-computer-filter-chip button.computer-filter-chip');
      const recentChip = page.locator('#recent-computer-filter-chip button.computer-filter-chip');
      await expect(activeChip).toHaveCount(1);
      await expect(recentChip).toHaveCount(1);
      await expect(recentChip).toContainText('Box A');
      await expect(recentChip).toHaveAttribute('aria-label', 'Remove computer filter: Box A');

      const chip = how === 'click' ? activeChip : recentChip;
      if (how === 'click') await chip.click();
      else { await chip.focus(); await page.keyboard.press('Enter'); }

      await expect(page.locator('.computer-filter-chip')).toHaveCount(0);
      await expect(rowLoc(page)).toHaveCount(5);
      await expect.poll(() => recentIds(page)).toEqual(['rc-local-1', 'rc-laptop-1', 'rc-box-a-1', 'rc-box-a-2']);
      await expect(page.locator('#active-sort')).not.toHaveClass(/computer-filtered/);
    });
  }

  // Recent Sessions follows the selected computer too: its list, search, review and resume go to that
  // box, proved in a real browser with the three proxy routes mocked through page.route.
  const ISO = '2026-10-31T00:00:00.000Z';
  const recentJson = (body, status = 200) => ({ status, contentType: 'application/json', body: JSON.stringify(body) });
  const boxRow = (id) => ({
    sessionId: id, title: id, aiTitle: id, project: '/Users/example-tester/ws/alpha', cwd: '/Users/example-tester/ws/alpha',
    agent: 'claude', isEmpty: false, userMsgCount: 3, modifiedAt: ISO, fileModifiedAt: ISO, timestamp: ISO,
  });
  function deferred() {
    let resolve;
    const promise = new Promise((r) => { resolve = r; });
    return { promise, resolve };
  }
  async function mockRecentRoutes(page, opts = {}) {
    const seen = [];
    await page.route('**/api/recent-sessions*', async (route) => {
      const url = route.request().url();
      seen.push(url);
      if (url.includes('machine=m-laptop-a')) {
        if (opts.laptopGate) await opts.laptopGate.promise;
        return route.fulfill(recentJson({ sessions: [boxRow('rc-box-laptop-1')] }));
      }
      if (url.includes('machine=m-box-a')) return route.fulfill(recentJson({ error: 'machine_unreachable' }, 502));
      if (url.includes('machine=m-gone')) return route.fulfill(recentJson({ error: 'machine_unknown' }, 404));
      return route.fulfill(recentJson({ sessions: [boxRow('rc-hub-1')] }));
    });
    return seen;
  }

  test('a selected box answers Recent through &machine= and its rows are stamped', async ({ page }) => {
    await openCTM(page);
    await seed(page, ROWS);
    const seen = await mockRecentRoutes(page);

    await page.locator('#active-sort').selectOption('computer:m-laptop-a');
    await expect.poll(() => recentIds(page)).toEqual(['rc-box-laptop-1']);
    // The box request carries the instance id ...
    expect(seen.some((u) => u.includes('/api/recent-sessions') && u.includes('machine=m-laptop-a'))).toBe(true);
    // The box row is stamped from provenance, so it renders with its box chip and no hub row.
    await expect(page.locator('#recent-session-list .machine-chip')).toContainText('laptop-a');
    expect(await recentIds(page)).not.toContain('rc-hub-1');

    // All computers carries no machine param. The fleet session lists
    // (public/js/core/recent-machine-source.js recentRequestUrl) are the fleet source: exactly
    // today's URL plus &scope=fleet.
    await page.locator('#active-sort').selectOption('computer:*');
    await expect.poll(() => recentIds(page)).toEqual(['rc-hub-1']);
    const hubUrls = seen.filter((u) => u.includes('/api/recent-sessions') && !u.includes('machine='));
    expect(hubUrls.length).toBeGreaterThan(0);
    expect(hubUrls.every((u) => /\/api\/recent-sessions\?token=[^&]*&limit=200&scope=fleet$/.test(u))).toBe(true);
  });

  test('an unreachable or unpaired box is named, never shown as an empty hub list', async ({ page }) => {
    await openCTM(page);
    await seed(page, ROWS);
    await mockRecentRoutes(page);

    await page.locator('#active-sort').selectOption('computer:m-box-a'); // 502 machine_unreachable
    await expect(page.locator('#recent-session-list')).toContainText(
      "Box A is unreachable — its recent sessions can't be listed right now.");
    expect(await recentIds(page)).not.toContain('rc-hub-1');
    await expect(page.locator('#recent-computer-filter-chip button.computer-filter-chip')).toHaveCount(1);

    // A box the hub no longer knows (404 machine_unknown) says so, and still never falls back.
    await page.evaluate(() => setActiveComputerFilter('m-gone'));
    await expect(page.locator('#recent-session-list')).toContainText('m-gone is no longer paired.');
    expect(await recentIds(page)).not.toContain('rc-hub-1');
  });

  test('a superseded source never repaints the list (request token, not timing)', async ({ page }) => {
    await openCTM(page);
    await seed(page, ROWS);
    const laptopGate = deferred();
    await mockRecentRoutes(page, { laptopGate });

    const laptopResponse = page.waitForResponse((r) => r.url().includes('machine=m-laptop-a'));
    await page.locator('#active-sort').selectOption('computer:m-laptop-a');   // A starts and is held
    await page.locator('#active-sort').selectOption('computer:m-box-a'); // B supersedes A
    await expect.poll(() => recentIds(page)).toEqual([]);               // B failed → named empty state
    await page.locator('#active-sort').selectOption('computer:*');       // hub supersedes B
    await expect.poll(() => recentIds(page)).toEqual(['rc-hub-1']);

    laptopGate.resolve();          // A's response lands LAST — it must be discarded
    await laptopResponse;
    await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
    await expect(page.locator('#recent-session-list .recent-item[data-session-id="rc-box-laptop-1"]')).toHaveCount(0);
    expect(await recentIds(page)).toEqual(['rc-hub-1']);
  });

  test('search and single-click review carry the box through &machine=', async ({ page }) => {
    await openCTM(page);
    await seed(page, ROWS);
    await mockRecentRoutes(page);
    const searchUrls = [];
    const messageUrls = [];
    await page.route('**/api/sessions/search*', async (route) => {
      searchUrls.push(route.request().url());
      return route.fulfill(recentJson({ results: [boxRow('rc-box-laptop-1')] }));
    });
    await page.route('**/api/session/messages*', async (route) => {
      messageUrls.push(route.request().url());
      return route.fulfill(recentJson({ turns: [], status: 'ready', hasOlder: false, hasNewer: false }));
    });

    await page.locator('#active-sort').selectOption('computer:m-laptop-a');
    await expect.poll(() => recentIds(page)).toEqual(['rc-box-laptop-1']);

    // Single click -> review of a stamped row reads its transcript from the box.
    await page.locator('#recent-session-list .recent-item[data-session-id="rc-box-laptop-1"]').click();
    await expect.poll(() => messageUrls.length).toBeGreaterThan(0);
    expect(messageUrls[0]).toContain('/api/session/messages?');
    expect(messageUrls[0]).toContain('machine=m-laptop-a');

    // Deep search with a box selected is answered by that box.
    await page.locator('#recent-search').fill('box');
    await expect.poll(() => searchUrls.length).toBeGreaterThan(0);
    expect(searchUrls[0]).toContain('/api/sessions/search?');
    expect(searchUrls[0]).toContain('machine=m-laptop-a');
  });

  test('resuming a stamped row creates on the box and pre-checks its cwd there', async ({ page }) => {
    await openCTM(page);
    await seed(page, ROWS);
    await mockRecentRoutes(page);
    const pathStatusUrls = [];
    const sent = [];
    await page.route('**/api/path-status*', async (route) => {
      pathStatusUrls.push(route.request().url());
      return route.fulfill(recentJson({ paths: [{ path: '/Users/example-tester/ws/alpha', directory: true }] }));
    });
    await page.evaluate(() => {
      window.__ctmSent = [];
      const originalSend = window.send;
      window.send = function (msg) { window.__ctmSent.push(msg); return true; };
      window.__ctmOriginalSend = originalSend;
    });

    await page.locator('#active-sort').selectOption('computer:m-laptop-a');
    await expect.poll(() => recentIds(page)).toEqual(['rc-box-laptop-1']);
    await page.evaluate(() => resumeSession('rc-box-laptop-1', '/Users/example-tester/ws/alpha', 'rc-box-laptop-1'));

    await expect.poll(() => page.evaluate(() => window.__ctmSent.length)).toBeGreaterThan(0);
    const msg = await page.evaluate(() => window.__ctmSent[0]);
    expect(msg.type).toBe('create');
    expect(msg.machine).toBe('m-laptop-a');
    expect(Object.keys(msg).sort()).toEqual(['args', 'cmd', 'cwd', 'id', 'label', 'machine', 'type']);
    expect(pathStatusUrls.some((u) => u.includes('machine=m-laptop-a'))).toBe(true);
    // The box pre-check is the machine-scoped path-status, never the hub-local resume-cwd read.
    expect(pathStatusUrls.every((u) => !u.includes('/api/sessions/resume-cwd'))).toBe(true);

    // By contrast, an UNSTAMPED row's create is byte-identical to today — no `machine` key.
    await page.locator('#active-sort').selectOption('computer:*');
    await expect.poll(() => recentIds(page)).toEqual(['rc-hub-1']);
    await page.evaluate(() => resumeSession('rc-hub-1', '/Users/example-tester/ws/alpha', 'rc-hub-1'));
    await expect.poll(() => page.evaluate(() => window.__ctmSent.length)).toBeGreaterThan(1);
    const plain = await page.evaluate(() => window.__ctmSent[1]);
    expect(Object.keys(plain).sort()).toEqual(['args', 'cmd', 'cwd', 'id', 'label', 'type']);
    expect('machine' in plain).toBe(false);
  });
});

// At 5+ computers the native Computers optgroup is capped and ends with a "Search all N computers…"
// row; choosing it opens the .active-computer-picker popover, which finds and picks a computer.
// Six computers = Local + five invented machines (never a real host or machine name).
const ROWS6 = [
  { id: 'cf6-local-1', cwd: '/Users/example-tester/ws/alpha' },
  { id: 'cf6-boxa-1', cwd: '/Users/example-tester/ws/alpha', machine: 'm-boxa', machineName: 'Box-Alpha' },
  { id: 'cf6-spa-1', cwd: '/Users/example-tester/ws/beta', machine: 'm-spa', machineName: 'sparrow-7f2a' },
  { id: 'cf6-kest-1', cwd: '/Users/example-tester/ws/beta', machine: 'm-kest', machineName: 'Kestrel-lab' },
  { id: 'cf6-her-1', cwd: '/Users/example-tester/ws/alpha', machine: 'm-her', machineName: 'Heron-02' },
  { id: 'cf6-osp-1', cwd: '/Users/example-tester/ws/beta', machine: 'm-osp', machineName: 'Osprey-x' },
];

const picker = (page) => page.locator('.active-computer-picker');
const pickerInput = (page) => page.locator('.active-computer-picker-search');
const pickerRows = (page) => page.locator('.active-computer-picker-row');
const activeFilter = (page) => page.evaluate(() => currentActiveComputerFilter);

test.describe('Computer search popover', () => {
  // The shown set is capped at 3 keys, so 6 computers render All + the 3 shown + the find row.
  test('six computers cap the optgroup and end with the find row', async ({ page }) => {
    await openCTM(page);
    await seed(page, ROWS6);
    await expect(rowLoc(page)).toHaveCount(6);
    await expect(page.locator('#active-sort')).toHaveValue('by_activity');
    const labels = await page.$$eval('#active-sort optgroup[label="Computers"] option', (os) =>
      os.map((o) => o.textContent.replace(/^✓ /, '').trim()));
    expect(labels).toEqual(['All computers', 'Local', 'Box-Alpha', 'Heron-02', 'Search all 6 computers…']);
    const values = await page.$$eval('#active-sort optgroup[label="Computers"] option', (os) => os.map((o) => o.value));
    expect(values[values.length - 1]).toBe('computer-find');
  });

  test('the find row opens the popover, focuses search, leaves sort mode and filter alone', async ({ page }) => {
    await openCTM(page);
    await seed(page, ROWS6);
    await page.locator('#active-sort').selectOption('computer-find');
    await expect(picker(page)).toHaveCount(1);
    await expect(picker(page)).toHaveAttribute('role', 'dialog');
    await expect(picker(page)).toHaveAttribute('aria-label', 'Find a computer');
    await expect(pickerInput(page)).toBeFocused();
    await expect(pickerInput(page)).toHaveAttribute('role', 'combobox');
    await expect(pickerInput(page)).toHaveAttribute('aria-autocomplete', 'list');
    await expect(pickerInput(page)).toHaveAttribute('aria-expanded', 'true');
    await expect(pickerInput(page)).toHaveAttribute('placeholder', 'Search 6 computers');
    await expect(page.locator('#active-sort')).toHaveValue('by_activity');
    expect(await activeFilter(page)).toBe(null);
    await expect(rowLoc(page)).toHaveCount(6);
  });

  test('typing filters, ArrowDown/Enter picks the computer and returns focus', async ({ page }) => {
    await openCTM(page);
    await seed(page, ROWS6);
    await page.locator('#active-sort').selectOption('computer-find');
    await pickerInput(page).fill('spa');
    await expect(pickerRows(page)).toHaveCount(1);
    await expect(page.locator('.active-computer-picker-row .acp-hit')).toHaveText('spa');
    await page.keyboard.press('ArrowDown');
    await page.keyboard.press('Enter');
    await expect(picker(page)).toHaveCount(0);
    await expect(rowLoc(page)).toHaveCount(1);
    const ids = await rowLoc(page).evaluateAll((els) => els.map((e) => e.dataset.sessionId));
    expect(ids).toEqual(['cf6-spa-1']);
    await expect(page.locator('#active-computer-filter-chip .computer-filter-chip')).toContainText('sparrow-7f2a');
    await expect(page.locator('#active-sort')).toBeFocused();
  });

  test('Escape and an outside mousedown close without changing the filter; a miss shows the empty state', async ({ page }) => {
    await openCTM(page);
    await seed(page, ROWS6);

    await page.locator('#active-sort').selectOption('computer-find');
    await expect(picker(page)).toHaveCount(1);
    await page.keyboard.press('Escape');
    await expect(picker(page)).toHaveCount(0);
    expect(await activeFilter(page)).toBe(null);
    await expect(page.locator('#active-sort')).toBeFocused();

    await page.locator('#active-sort').selectOption('computer-find');
    await expect(picker(page)).toHaveCount(1);
    await page.locator('.active-sessions-head').click();
    await expect(picker(page)).toHaveCount(0);
    expect(await activeFilter(page)).toBe(null);
    await expect(rowLoc(page)).toHaveCount(6);

    await page.locator('#active-sort').selectOption('computer-find');
    await pickerInput(page).fill('zzz');
    await expect(pickerRows(page)).toHaveCount(0);
    await expect(page.locator('.active-computer-picker-empty')).toBeVisible();
    await expect(page.locator('.active-computer-picker-empty')).toHaveText('No computer matches "zzz"');
  });

  test('the current row is marked; clicking All computers clears a set filter', async ({ page }) => {
    await openCTM(page);
    await seed(page, ROWS6);
    await page.evaluate(() => setActiveComputerFilter('m-spa'));
    await expect(rowLoc(page)).toHaveCount(1);

    await page.locator('#active-sort').selectOption('computer-find');
    const current = page.locator('.active-computer-picker-row[aria-selected="true"]');
    await expect(current).toHaveCount(1);
    await expect(current).toContainText('sparrow-7f2a');
    await expect(current.locator('.active-computer-picker-check')).toHaveText('✓');

    await page.locator('.active-computer-picker-row', { hasText: 'All computers' }).click();
    await expect(picker(page)).toHaveCount(0);
    expect(await activeFilter(page)).toBe(null);
    await expect(rowLoc(page)).toHaveCount(6);
  });

  test('30 computers at 1024x600 keep the popover on screen and the list scrolling', async ({ page }) => {
    await page.setViewportSize({ width: 1024, height: 600 });
    await openCTM(page);
    const big = [{ id: 'cf30-local-1', cwd: '/Users/example-tester/ws/alpha' }];
    for (let i = 0; i < 30; i += 1) {
      const n = String(i).padStart(2, '0');
      big.push({ id: `cf30-m${n}`, cwd: '/Users/example-tester/ws/alpha', machine: `m-big${n}`, machineName: `Test-Box-${n}` });
    }
    await seed(page, big);

    await page.locator('#active-sort').selectOption('computer-find');
    await expect(picker(page)).toHaveCount(1);
    const box = await picker(page).boundingBox();
    const vp = page.viewportSize();
    expect(box.x).toBeGreaterThanOrEqual(0);
    expect(box.y).toBeGreaterThanOrEqual(0);
    expect(box.x + box.width).toBeLessThanOrEqual(vp.width);
    expect(box.y + box.height).toBeLessThanOrEqual(vp.height);
    const scrolls = await page.locator('.active-computer-picker-list')
      .evaluate((el) => el.scrollHeight > el.clientHeight);
    expect(scrolls).toBe(true);
  });
});

/* ================================================================================================
 * The phone Home shows every enabled box and says which it could not cover.
 *
 * The route set is the phone boot, trimmed to what Home reads (mobile-pwa.spec.js's routeMobileApi);
 * the box list rides the standup snapshot's `machines: [{instanceId, displayName, health}]`
 * (server/parts/19-mark-server.js), which the phone used to discard. A box the phone cannot reach
 * keeps its away chip and is NAMED in the status line instead of vanishing. Invented box names only.
 * ============================================================================================== */

async function json(route, body, status = 200) {
  await route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });
}

const BOX_ALPHA = { instanceId: 'ctm-box-alpha-3456', displayName: 'Box Alpha', health: 'reachable' };
const BOX_AWAY = { instanceId: 'ctm-Example-Box.local-3456', displayName: '', health: 'unreachable' };
const BOX_CHARLIE = { instanceId: 'ctm-box-charlie-3456', displayName: 'Box Charlie', health: 'reachable' };

const phoneRow = (id, title, extra = {}) => ({
  id, title, agent: 'claude', provider: 'anthropic', model: 'claude-sonnet-4-6',
  project: '/Users/test/ws/project/phone', branch: 'phone', lane: 'running', status: 'running',
  actionLabel: 'Open', goal: title, evidence: ['running'], lastActivity: new Date().toISOString(), ...extra,
});

// Two cards: this Mac's own row (no machine fields) and one on Box Alpha.
const phoneHomeCards = (extra = []) => [
  phoneRow('phone-self-1', 'phone access'),
  phoneRow('phone-box-1', 'ux review', { machine: BOX_ALPHA.instanceId, machineName: 'Box Alpha' }),
  ...extra,
];

async function stubPhoneHome(page, { machines, sessions, apiMachines = [], auth: authOverride = null, remoteResponder = null }) {
  const auth = {
    authenticated: true, isLoopback: false, deviceId: 'device_phone', tokenLabel: 'Owner iPhone',
    scopes: ['read', 'respond', 'create'], stepUpFresh: true, source: 'device-token',
    ...(authOverride || {}),
  };
  const manifest = { ok: true, instanceId: 'ctm_test', identity: { instanceId: 'ctm_test' } };
  await page.addInitScript(() => {
    window.__CTM_MOBILE_TEST_DISABLE_WS = true;
    window.__CTM_MOBILE_TEST_DISABLE_SW = true;
  });
  await page.route('**/api/auth/me', (route) => json(route, { auth }));
  await page.route('**/api/auth/identity', (route) => json(route, { ok: true, auth, manifest }));
  await page.route('**/api/instance/manifest', (route) => json(route, manifest));
  await page.route('**/api/auth/ws-ticket', (route) => json(route, { ok: true, ticket: 'ticket-device_phone', expiresAt: Date.now() + 30000 }));
  await page.route('**/api/sessions/standup**', (route) => json(route, {
    generatedAt: new Date().toISOString(),
    counts: { total: sessions.length, needs_user: 0, running: sessions.length, ready_review: 0, continue_later: 0 },
    lanes: [],
    sessions,
    machines,
  }));
  // The new-session sheet's own read (loadMachines); the snapshot's list must survive the merge.
  await page.route('**/api/machines**', (route) => json(route, { machines: apiMachines }));
  await page.route('**/api/remote/status', (route) => json(route, {
    ok: true, connected: false, configured: true, current_origin: '',
    capabilities: { hosted_pairing: false },
    instance: { id: 'ctm_test', relay_account_id: 'acct_test', mobile_url: 'https://m.memda.sh' },
    relay: { mobile_url: 'https://m.memda.sh', status: 'local_ready', outbound_only: true },
  }));
  await page.route('**/api/phone/health', (route) => json(route, {
    ok: true, level: 'ok', state: 'ready', title: 'Phone ready', message: 'Ready.',
    sections: [], blocking_sections: [], degraded_enhancements: [],
  }));
  await page.route('**/api/projects', (route) => json(route, [{ id: 'phone', path: '/Users/test/ws/project/phone', exists: true }]));
  // Every wake/activate leave the phone as POST /api/remote/messages with type "session.activate".
  // Record each one so a spec can prove the tap either sent exactly one, or sent nothing at all.
  const remotePayloads = [];
  await page.route('**/api/remote/messages', async (route) => {
    let payload = {};
    try { payload = route.request().postDataJSON(); } catch { payload = {}; } /* expected: a bodiless probe is not a wake */
    remotePayloads.push(payload);
    if (remoteResponder) return remoteResponder(route, payload);
    return json(route, { ok: true, echo: payload, result: { ok: true, status: 'activating' } });
  });
  return { remotePayloads };
}

const phoneChipIds = (page) => page.locator('#home-box-filter [data-box-filter]')
  .evaluateAll((els) => els.map((el) => el.dataset.boxFilter));

test.describe('Phone Home box coverage', () => {
  test('a snapshot alone renders the self, Box Alpha and away Example-Box chips, and the status names the box it did not search', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await stubPhoneHome(page, { machines: [BOX_ALPHA, BOX_AWAY], sessions: phoneHomeCards() });
    await page.goto(`${getBaseURL()}/m/`);
    await expect(page.locator('#home-search-input')).toBeVisible();
    await expect(page.locator('[data-open-session]')).toHaveCount(2);

    // The chips come from the snapshot alone — the new-session sheet was never opened, so
    // /api/machines was never read.
    expect(await phoneChipIds(page)).toEqual(['__all__', '__self__', BOX_ALPHA.instanceId, BOX_AWAY.instanceId]);
    const away = page.locator(`#home-box-filter [data-box-filter="${BOX_AWAY.instanceId}"]`);
    await expect(away).toHaveClass(/box-filter-chip-away/);
    await expect(away).toContainText('Example-Box'); // displayName is '' -> the short instance-id label
    await expect(away.locator('.box-filter-chip-count')).toHaveText('0');
    await expect(away).toHaveAttribute('title', 'Example-Box — away (unreachable)');
    await expect(page.locator(`#home-box-filter [data-box-filter="${BOX_ALPHA.instanceId}"]`)).not.toHaveClass(/box-filter-chip-away/);

    // No query: the count says "sessions" (it includes ended cards) and names the box.
    await expect(page.locator('#home-search-status')).toHaveText('2 sessions · Example-Box unreachable');

    // With a query matching exactly one card: the count, then what was not searched.
    await page.locator('#home-search-input').fill('ux');
    await expect(page.locator('[data-open-session]')).toHaveCount(1);
    await expect(page.locator('#home-search-status')).toHaveText('1/2 matches · not searched: Example-Box (unreachable)');

    // Clearing the query restores the no-query sentence.
    await page.locator('#home-search-input').fill('');
    await expect(page.locator('#home-search-status')).toHaveText('2 sessions · Example-Box unreachable');
  });

  test('a box that is reachable and owns a card leaves no note, and its chip is counted', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    const cards = phoneHomeCards([phoneRow('phone-box-2', 'spreadsheet cleanup', { machine: BOX_AWAY.instanceId })]);
    await stubPhoneHome(page, {
      machines: [BOX_ALPHA, { ...BOX_AWAY, health: 'reachable' }],
      sessions: cards,
    });
    await page.goto(`${getBaseURL()}/m/`);
    await expect(page.locator('[data-open-session]')).toHaveCount(3);
    expect(await phoneChipIds(page)).toEqual(['__all__', '__self__', BOX_ALPHA.instanceId, BOX_AWAY.instanceId]);
    const example = page.locator(`#home-box-filter [data-box-filter="${BOX_AWAY.instanceId}"]`);
    await expect(example).not.toHaveClass(/box-filter-chip-away/);
    await expect(example.locator('.box-filter-chip-count')).toHaveText('1');
    await expect(page.locator('#home-search-status')).toHaveText('3 sessions');
    await page.locator('#home-search-input').fill('spreadsheet');
    await expect(page.locator('#home-search-status')).toHaveText('1/3 matches');
  });

  test('reading /api/machines through the new-session sheet neither drops nor duplicates a chip', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await stubPhoneHome(page, {
      machines: [BOX_ALPHA, BOX_AWAY],
      sessions: phoneHomeCards(),
      // The sheet's row for Box Alpha (the richer entry wins) plus a box the snapshot did not carry.
      apiMachines: [BOX_ALPHA, BOX_CHARLIE],
    });
    await page.goto(`${getBaseURL()}/m/`);
    await expect(page.locator('[data-open-session]')).toHaveCount(2);
    await expect.poll(() => phoneChipIds(page)).toEqual(['__all__', '__self__', BOX_ALPHA.instanceId, BOX_AWAY.instanceId]);

    // The New Session button lives on the Agents tab; opening the sheet is what reads /api/machines.
    await page.locator('[data-tab="agents"]').click();
    const machinesRead = page.waitForRequest((request) => request.url().includes('/api/machines'));
    await page.locator('#new-session-btn').click();
    await machinesRead;
    await expect(page.locator('#new-session-sheet')).toBeVisible();
    await page.locator('#new-session-cancel').click();
    await expect(page.locator('#new-session-sheet')).toBeHidden();
    await page.locator('[data-tab="status"]').click();
    await expect(page.locator('#home-search-input')).toBeVisible();

    // The merged list is one entry per instance id: the snapshot's away box is still here, Box Alpha
    // is not duplicated, and the sheet-only box joins the row.
    const expected = ['__all__', '__self__', BOX_ALPHA.instanceId, BOX_CHARLIE.instanceId, BOX_AWAY.instanceId]; // label order: Box Alpha, Box Charlie, Example-Box
    await expect.poll(() => phoneChipIds(page)).toEqual(expected);
    await expect(page.locator(`#home-box-filter [data-box-filter="${BOX_AWAY.instanceId}"]`)).toHaveClass(/box-filter-chip-away/);

    // A chip tap re-renders through the same merged list (no reload, no second read of /api/machines).
    await page.locator('#home-box-filter [data-box-filter="__all__"]').click();
    expect(await phoneChipIds(page)).toEqual(expected);
    expect(expected).toEqual([...new Set(expected)]);
  });
});

/* ================================================================================================
 * The phone's Search tab searches every computer and reports each one.
 *
 * The Search tab used to read only this coordinator's own DB (`/api/sessions/search` with no `scope`);
 * it now sends `scope=fleet` and renders one muted line per fleet member that did not answer `ok`. The
 * Home filter hands off to it when a query matches fewer than 3 cards. Invented box names only.
 * ============================================================================================== */

const phoneSearchHit = (id, title, extra = {}) => ({
  id, sessionId: id, displayTitle: title, agent: 'claude', provider: 'anthropic', model: 'claude-sonnet-4-6',
  cwd: '/Users/test/ws/project/phone', gitBranch: 'phone', modifiedAt: new Date().toISOString(),
  firstMessage: title, _matchField: 'firstMessage', _matchSnippet: title, ...extra,
});

test.describe('Phone Search covers every computer', () => {
  test('the Search tab asks scope=fleet and names every member that did not answer ok', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await stubPhoneHome(page, { machines: [BOX_ALPHA, BOX_AWAY], sessions: phoneHomeCards() });
    const searchUrls = [];
    await page.route('**/api/sessions/search**', async (route) => {
      searchUrls.push(route.request().url());
      return json(route, {
        total: 1,
        sources: { analysisFts: 1, messageFts: 0, ids: 0, metadata: 0, codex: 0, semantic: 0 },
        // The fleet fan-out's own per-member report (lib/fleet-session-lists.js): ok members are silent,
        // the rest are named on the phone.
        machines: [
          { machine_id: 'ctm_test', machine_name: 'This Mac', status: 'ok', count: 1 },
          { machine_id: BOX_ALPHA.instanceId, machine_name: 'Box Alpha', status: 'ok', count: 0 },
          { machine_id: BOX_AWAY.instanceId, machine_name: 'Example-Box', status: 'unreachable', count: 0 },
          { machine_id: 'ctm-box-bravo-3456', machine_name: 'Box Bravo', status: 'stale', count: 0, as_of: Date.now() - 10 * 60000 },
        ],
        results: [phoneSearchHit('phone-box-1', 'ux review')],
      });
    });

    await page.goto(`${getBaseURL()}/m/#search`, { waitUntil: 'domcontentloaded' });
    await page.locator('#search-input').fill('ux');

    // The request is the FLEET form, not the coordinator-local one.
    await expect.poll(() => searchUrls.length).toBeGreaterThan(0);
    expect(searchUrls[0]).toContain('/api/sessions/search?');
    expect(searchUrls[0]).toContain('scope=fleet');

    // The count, then one line per member that did not answer ok (ok members are silent).
    await expect(page.locator('.search-result-summary')).toContainText('1 match');
    await expect(page.locator('#search-content')).toContainText('Not searched: Example-Box (unreachable)');
    await expect(page.locator('#search-content')).toContainText('Box Bravo: results from 10 min ago');
    await expect(page.locator('#search-content [data-open-session="phone-box-1"]')).toBeVisible();
  });

  test('a hit from another box shows its machine chip and opens through data-open-session', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await stubPhoneHome(page, { machines: [BOX_ALPHA], sessions: phoneHomeCards() });
    await page.route('**/api/sessions/search**', (route) => json(route, {
      total: 1,
      machines: [{ machine_id: BOX_ALPHA.instanceId, machine_name: 'Box Alpha', status: 'ok', count: 1 }],
      results: [phoneSearchHit('phone-box-1', 'ux review', { machine: BOX_ALPHA.instanceId, machineName: 'Box Alpha' })],
    }));

    await page.goto(`${getBaseURL()}/m/#search`, { waitUntil: 'domcontentloaded' });
    await page.locator('#search-input').fill('ux');
    const row = page.locator('#search-content [data-open-session="phone-box-1"]');
    await expect(row).toBeVisible();
    await expect(row.locator('.machine-chip')).toContainText('Box Alpha');
    // The existing data-open-session path opens the session on its own box (no phone-only route).
    await row.click();
    await expect(page.locator('#detail-view')).toHaveClass(/active/);
  });

  test('a Home query with fewer than 3 matches hands off to Search with the same query', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await stubPhoneHome(page, { machines: [BOX_ALPHA, BOX_AWAY], sessions: phoneHomeCards() });
    const searchUrls = [];
    await page.route('**/api/sessions/search**', async (route) => {
      searchUrls.push(route.request().url());
      return json(route, { total: 0, results: [] });
    });

    await page.goto(`${getBaseURL()}/m/`, { waitUntil: 'domcontentloaded' });
    await expect(page.locator('#home-search-input')).toBeVisible();
    await expect(page.locator('#home-search-all')).toHaveCount(0);

    // One card matches "ux" (< 3): the status area offers the hand-off.
    await page.locator('#home-search-input').fill('ux');
    await expect(page.locator('[data-open-session]')).toHaveCount(1);
    const control = page.locator('#home-search-all [data-search-all]');
    await expect(control).toBeVisible();
    await expect(control).toHaveText('Search all sessions, including ended →');

    await control.click();
    await expect(page.locator('#app-title')).toHaveText('Search');
    await expect(page.locator('#search-input')).toHaveValue('ux');
    await expect.poll(() => searchUrls.length).toBe(1);
    expect(searchUrls[0]).toContain('scope=fleet');
  });
});

/* ================================================================================================
 * The phone offers only what its access allows, and says what is missing.
 *
 * ONE predicate (public/m/principal-ui-policy.js phoneCan) decides BOTH what renders disabled and
 * what the click guard refuses. A wake of an EXISTING session carries only its id + text, so it is a
 * reply-level act (respond); creating a session still takes `create`. A phone without the scope is
 * told the remedy (Setup → Access on the Mac), and a server refusal that
 * named the scope it wanted (required_scope) is turned into that same remedy. Invented names only.
 * ============================================================================================== */

// A post-restart deferred card: it is the phone's one "asleep" shape — a home Wake row and a detail
// "Activate on Mac" control, both driven by the same scope decision (deferred + restoreDeferred).
const wakeCard = (extra = {}) => ({
  id: 'wake-card', sessionId: 'wake-card', title: 'wake card', agent: 'claude', provider: 'anthropic',
  model: 'claude-sonnet-4-6', project: '/Users/test/ws/project/phone', cwd: '/Users/test/ws/project/phone',
  lane: 'continue_later', status: 'unknown', actionLabel: 'Activate',
  restoreDeferred: true, restore_deferred: true, lifecycleState: 'deferred',
  goal: 'Deferred after Mac restart.', lastActivity: new Date().toISOString(), ...extra,
});

const wakeRow = (page) => page.locator('[data-home-section="recent"] .session-row[data-open-session="wake-card"]');

test.describe('Phone offers only what its access allows', () => {
  // The phone is an iPhone; run these four in the real page with the iPhone 13
  // profile (390x844, DPR 3, touch, the iOS UA) so a scope decision is judged where it ships.
  test.use({
    viewport: { width: 390, height: 844 },
    deviceScaleFactor: 3,
    isMobile: true,
    hasTouch: true,
    userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1',
  });

  test('read+respond wakes — the tap sends exactly one session.activate, and send auto-activates', async ({ page }) => {
    const { remotePayloads } = await stubPhoneHome(page, {
      machines: [], sessions: [wakeCard()],
      auth: { scopes: ['read', 'respond'] },
    });

    await page.goto(`${getBaseURL()}/m/`);
    const row = wakeRow(page);
    await expect(row).toHaveCount(1);
    const wake = row.locator('[data-wake-session]');
    // read+respond is enough: the row offers the Wake action and does not name a missing scope.
    await expect(wake).toBeEnabled();
    await expect(wake).not.toHaveAttribute('title', /needs .* access/);

    await wake.click();
    await expect.poll(() => remotePayloads.length).toBe(1);
    expect(remotePayloads[0].message.type).toBe('session.activate');
    expect(remotePayloads[0].message.body.session_id).toBe('wake-card');
    expect(remotePayloads[0].message.body.pending_text).toBeUndefined();

    // Send auto-activates: the reply is carried as pending_text on a session.activate, not a plain send.
    await row.click();
    await expect(page.locator('#detail-view')).toHaveClass(/active/);
    await expect(page.locator('[data-detail-activate]')).toBeEnabled();
    await page.locator('#detail-input').fill('continue after wake');
    await page.locator('#detail-send').click();
    await expect.poll(() => remotePayloads.length).toBe(2);
    expect(remotePayloads[1].message.type).toBe('session.activate');
    expect(remotePayloads[1].message.body.session_id).toBe('wake-card');
    expect(remotePayloads[1].message.body.pending_text).toBe('continue after wake');
  });

  test('read-only is offered no wake — the row and the detail control are disabled and name Respond, and a tap sends nothing', async ({ page }) => {
    const { remotePayloads } = await stubPhoneHome(page, {
      machines: [], sessions: [wakeCard()],
      auth: { scopes: ['read'] },
    });

    await page.goto(`${getBaseURL()}/m/`);
    const row = wakeRow(page);
    await expect(row).toHaveCount(1);
    const wake = row.locator('[data-wake-session]');
    const hint = 'This phone needs Respond access. On your Mac: Setup → Access → Owner iPhone → tick Respond.';
    await expect(wake).toBeVisible();
    await expect(wake).toBeDisabled();
    await expect(wake).toHaveAttribute('title', hint);

    // A real tap at the Wake button's own point cannot wake: the button is disabled, so nothing is sent.
    let box = null;
    await expect.poll(async () => { box = await wake.boundingBox(); return !!box; }).toBe(true);
    await row.evaluate((element, point) => {
      element.dispatchEvent(new MouseEvent('click', {
        bubbles: true, cancelable: true, clientX: point.x, clientY: point.y, view: window,
      }));
    }, { x: box.x + box.width / 2, y: box.y + box.height / 2 });
    expect(remotePayloads.length).toBe(0);

    // The detail surface draws the same decision: disabled Activate + the remedy as its description.
    await row.click();
    await expect(page.locator('#detail-view')).toHaveClass(/active/);
    const activate = page.locator('[data-detail-activate]');
    await expect(activate).toBeDisabled();
    await expect(activate).toHaveAttribute('aria-describedby', 'detail-activate-scope-hint');
    await expect(page.locator('#detail-activate-scope-hint')).toHaveText(hint);
    expect(remotePayloads.length).toBe(0);
  });

  test('read+respond may wake but may not create — New session refuses and names Create', async ({ page }) => {
    await stubPhoneHome(page, {
      machines: [], sessions: [wakeCard()],
      auth: { scopes: ['read', 'respond'] },
    });

    await page.goto(`${getBaseURL()}/m/`);
    await expect(page.locator('[data-open-session]')).toHaveCount(1);
    await page.locator('[data-tab="agents"]').click();
    await page.locator('#new-session-btn').click();

    await expect(page.locator('#new-session-sheet')).toBeHidden();
    await expect(page.locator('#app-toast')).toHaveText(
      'This phone needs Create access. On your Mac: Setup → Access → Owner iPhone → tick Create.');
  });

  test('a server refusal that names required_scope is turned into the same remedy', async ({ page }) => {
    // read+respond may wake, so the tap is allowed to leave the phone; the SERVER then refuses and names
    // the scope it wanted. The phone never guesses — it renders the remedy for that scope.
    await stubPhoneHome(page, {
      machines: [], sessions: [wakeCard()],
      auth: { scopes: ['read', 'respond'] },
      remoteResponder: (route) => json(route, {
        ok: false, error: 'insufficient_scope', required_scope: 'create',
        message: 'this token may not do that',
      }),
    });

    await page.goto(`${getBaseURL()}/m/`);
    await wakeRow(page).click();
    await expect(page.locator('#detail-view')).toHaveClass(/active/);
    await page.locator('[data-detail-activate]').click();

    await expect(page.locator('#detail-control-status')).toHaveText(
      'This phone needs Create access. On your Mac: Setup → Access → Owner iPhone → tick Create.');
  });
});
