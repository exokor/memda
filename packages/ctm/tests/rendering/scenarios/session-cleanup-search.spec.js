// @ts-nocheck
'use strict';

const { test, expect } = require('@playwright/test');
const {
  openCTM,
  installRenderIsolation,
} = require('../helpers/terminal-helpers');

installRenderIsolation(test);

// Cleanup search + controls specs,
// moved from active-session-title-sync.spec.js for the 1500-line cap; the shared
// fixtures below are copied verbatim from that file's 'Inactive session cleanup' block.
test.describe('Inactive session cleanup — one matcher and controls', () => {
  const DAY_MS = 24 * 60 * 60 * 1000;
  const PREVIEW = '/api/sessions/cleanup/preview';
  const CLOSE = '/api/sessions/cleanup/close';

  const opener = (page) => page.getByRole('button', { name: 'Clean up inactive sessions', exact: true });

  const candidate = (id, label, daysOld, source) => ({
    id: id,
    label: label,
    cwd: '/tmp/ctm/' + id,
    atMs: Date.now() - daysOld * DAY_MS,
    source: source || 'lastAgentOutputAt'
  });

  const body = (days, candidates, extra) => Object.assign({
    days: days,
    cutoffAt: Date.now() - days * DAY_MS,
    candidates: candidates,
    total: candidates.length,
    protectedCount: 0,
    truncated: false,
    scope: 'local'
  }, extra || {});

  const reply = (route, status, payload) => route.fulfill({
    status: status,
    contentType: 'application/json',
    body: JSON.stringify(payload)
  });

  const requestDays = (request) => JSON.parse(request.postData() || '{}').days;
  const requestBody = (request) => JSON.parse(request.postData() || '{}');
  const requestIsAll = (request) => requestBody(request).mode === 'all';

  /* One days input, and 0 means mode 'all'. A stub answers the mode it was
     actually asked for, so the default (0 → all) and a typed n are both valid. */
  const replyFor = (route, rows, extra) => {
    const payload = requestBody(route.request());
    const all = payload.mode === 'all';
    const base = all
      ? Object.assign({}, body(null, rows), { mode: 'all', days: null })
      : body(payload.days, rows);
    return reply(route, 200, Object.assign(base, extra || {}));
  };

  /* A causal barrier, never a sleep: yield one macrotask in the page so everything the
     browser has already received (a reply the test just released) has run before an
     absence is asserted. No wall-clock time is waited on. */
  const flushTasks = (page) => page.evaluate(() => new Promise((resolve) => setTimeout(resolve, 0)));

  test.beforeEach(async ({ page }) => {
    await openCTM(page);
    expect(await opener(page).count()).toBe(1);
  });


  /* ── The dialog and the Active Sessions list are one matcher ──── */

  /* `.session-group` wraps `.session-item` and both carry the id, so the row
     selector names the item explicitly — one entry per rendered session. */
  const ACTIVE_ROWS = () => Array.from(
    document.querySelectorAll('#session-list .session-item[data-session-id]')
  ).map(row => row.getAttribute('data-session-id'));

  const DIALOG_ROWS = () => Array.from(
    document.querySelectorAll('#session-cleanup-list [data-session-row]')
  ).map(row => row.getAttribute('data-session-row'));

  /* 30 sessions, so the dialog and the Active list have to agree on the
     label, the path, the branch, the agent, the status word and the Recent/AI title —
     including the queries that match nothing. Several fixtures carry their only
     "fleet-sync"/"reader seam" in the AI title. */
  const parityFixtures = () => {
    const labels = ['Session one', 'Session two', 'Beta workspace', 'Gamma harness', 'Reader review', 'Standup notes'];
    const titles = [
      'Fleet-sync merge conflict job', 'Alpha release checklist', 'Reader seam repaint',
      'Beta rollout plan', 'Codex migration sweep', 'Merge queue triage',
    ];
    return Array.from({ length: 30 }, (_, index) => ({
      id: 'par-' + (index + 1),
      label: labels[index % labels.length] + ' ' + (index + 1),
      aiTitle: titles[index % titles.length],
      cwd: '/tmp/' + ['alpha', 'beta', 'gamma', 'delta', 'epsilon'][index % 5] + '-work',
      branch: ['feature/alpha', 'main', 'fix/gamma', 'release/beta'][index % 4],
      agent: index % 3 === 0 ? 'codex' : 'claude',
    }));
  };

  /* The page re-reads `/api/recent-sessions` periodically and replaces the whole cache
     (index.html:32012), which would silently drop the Recent/AI title — the field under
     test — halfway through a test. Serving the fixture from that
     endpoint as well makes the seeded title survive for the whole test. */
  const recentRows = (fixtures) => fixtures.map((spec) => {
    const iso = new Date().toISOString();
    return {
      sessionId: spec.id,
      provisionalId: spec.id,
      userRenamed: false,
      gitBranch: spec.branch,
      project: spec.cwd,
      cwd: spec.cwd,
      title: spec.aiTitle,
      aiTitle: spec.aiTitle,
      displayTitle: spec.aiTitle,
      agent: spec.agent,
      isEmpty: false,
      userMsgCount: 3,
      modifiedAt: iso,
      fileModifiedAt: iso,
      timestamp: iso,
    };
  });

  async function seedActive(page, fixtures) {
    const rows = recentRows(fixtures);
    await page.route('**/api/recent-sessions*', (route) => reply(route, 200, { sessions: rows, lastActiveProject: null }));
    await page.evaluate((specs) => {
      /* The page declares `let allRecentSessions` (index.html:31391), so the Recent
         cache must be assigned through the bare identifier — a window property is a
         different binding and the page would keep reading the empty array. */
      allRecentSessions = specs.map((spec) => ({
        sessionId: spec.id,
        provisionalId: spec.id,
        userRenamed: false,
        gitBranch: spec.branch,
        project: spec.cwd,
        cwd: spec.cwd,
        title: spec.aiTitle,
        aiTitle: spec.aiTitle,
        displayTitle: spec.aiTitle,
        agent: spec.agent,
        isEmpty: false,
        userMsgCount: 3,
        modifiedAt: new Date().toISOString(),
        fileModifiedAt: new Date().toISOString(),
        timestamp: new Date().toISOString(),
      }));
      specs.forEach((spec) => {
        const container = document.createElement('div');
        container.className = 'claude-session';
        container.id = 'claude-session-' + spec.id;
        document.getElementById('terminal-area').appendChild(container);
        window._ctmState.sessions.set(spec.id, {
          meta: {
            id: spec.id,
            label: spec.label,
            cwd: spec.cwd,
            gitBranch: spec.branch,
            type: spec.agent,
            agentType: spec.agent,
            createdAt: Date.now(),
            lastActivity: Date.now(),
          },
          _statusRow: { liveStatus: 'idle' },
          container,
        });
        window._ctmState.tabOrder.push(spec.id);
      });
      /* The Active list renders only its first ACTIVE_LIST_VISIBLE_LIMIT rows until
         it is expanded, so expand it (without writing the layout preference) before
         the parity comparison. */
      if (typeof setActiveListExpanded === 'function') setActiveListExpanded(true, { persist: false });
    }, fixtures);
  }

  test('the cleanup dialog keeps exactly the sessions the Active list keeps', async ({ page }) => {
    const fixtures = parityFixtures();
    await page.route('**' + PREVIEW, route => {
      const payload = requestBody(route.request());
      const rows = fixtures.map((spec, index) => candidate(spec.id, spec.label, 30 + (index % 40)));
      if (payload.mode === 'all') return replyFor(route, rows, { kept: [], keptTruncated: false });
      /* 7 days: every fixture is inside the window, so all 30 come back as kept rows —
         the dialog filters them in the browser with the same predicate. */
      const kept = fixtures.map(spec => ({
        id: spec.id, label: spec.label, cwd: spec.cwd, atMs: Date.now() - 3600000, reason: 'recent',
      }));
      return replyFor(route, [], { kept, keptTruncated: false });
    });
    await seedActive(page, fixtures);
    await opener(page).click();
    await expect(page.locator('#session-cleanup-list')).toContainText('Session one 1');
    await expect(page.locator('[data-session-row]')).toHaveCount(fixtures.length);

    /* 20 queries over the 30-session fixture: labels, paths, branches, agents,
       status words, the Recent/AI title, and queries that match nothing. */
    const queries = ['', 'session 1', 'SESSION 1', 'beta workspace', 'alpha-work', 'delta-work',
      'main', 'feature/', 'release/beta', 'codex', 'claude', 'idle', 'fleet-sync', 'merge',
      'reader seam', 'codex migration', 'beta rollout', 'standup', 'gamma harness 16', 'zzz-nope'];
    expect(queries).toHaveLength(20);
    const ids = new Set(fixtures.map(fixture => fixture.id));
    const readActive = async (query) => {
      /* the real Active Sessions list, rendered from the same page state */
      await page.evaluate((value) => {
        document.getElementById('recent-search').value = value;
        window.renderSessionList(true);
      }, query);
      /* any other live session in this dev instance is not part of the comparison */
      return (await page.evaluate(ACTIVE_ROWS)).filter(id => ids.has(id));
    };

    const seen = new Map();
    for (const query of queries) {
      const active = await readActive(query);
      await page.locator('#session-cleanup-search').fill(query);
      expect(new Set(await page.evaluate(DIALOG_ROWS)), 'query ' + JSON.stringify(query))
        .toEqual(new Set(active));
      seen.set(query, active);
    }

    /* The comparison is not vacuous: the empty query keeps all 30, one query matches
       exactly one session, and one query matches nothing. */
    expect(seen.get('')).toHaveLength(fixtures.length);
    expect(seen.get('gamma harness 16')).toEqual(['par-16']);
    expect(seen.get('zzz-nope')).toEqual([]);
    /* …and the title-only case is covered: "fleet-sync" lives only in the AI title of
       these fixtures, never in the label, path or branch. */
    const aiOnly = fixtures.filter(spec => spec.aiTitle.toLowerCase().includes('fleet-sync'));
    expect(aiOnly.length).toBeGreaterThan(0);
    expect(new Set(seen.get('fleet-sync'))).toEqual(new Set(aiOnly.map(spec => spec.id)));

    /* At 7 days every fixture is kept, so the dialog shows no rows and its kept
       sentence must count exactly what the Active list shows for the same query. */
    await page.locator('#session-cleanup-days').fill('7');
    await expect(page.locator('[data-session-row]')).toHaveCount(0);
    for (const query of queries.filter(value => value !== '')) {
      const active = await readActive(query);
      await page.locator('#session-cleanup-search').fill(query);
      const message = await page.locator('#session-cleanup-message').textContent();
      if (active.length) {
        const noun = active.length === 1 ? ' matching session is kept' : ' matching sessions are kept';
        expect(message).toContain(active.length + noun);
        expect(message, 'query ' + JSON.stringify(query)).not.toContain('No sessions match your search.');
      } else {
        expect(message, 'query ' + JSON.stringify(query)).toContain('No sessions match your search.');
      }
    }
    await page.locator('#session-cleanup-search').fill('');
    await page.evaluate(() => { document.getElementById('recent-search').value = ''; window.renderSessionList(true); });
  });

  /* ── "merge" lives in the AI title ────── */

  test('a session matched only by its Recent/AI title is kept, never reported as no match', async ({ page }) => {
    const fixtures = [1, 2, 3].map((n) => ({
      id: 'merge-' + n,
      label: 'Session ' + n,
      aiTitle: 'Fleet-sync merge conflict job ' + n,
      cwd: '/tmp/merge-' + n,
    }));
    await page.route('**' + PREVIEW, route => {
      const payload = route.request().postDataJSON();
      if (payload.mode === 'all') {
        const rows = fixtures.map((spec, index) => candidate(spec.id, spec.label, 1 + index * 0.1));
        return reply(route, 200, Object.assign({}, body(null, rows), { mode: 'all', days: null, kept: [], keptTruncated: false }));
      }
      /* 1 h old and no visible activity: a kept session, not a candidate. */
      const kept = fixtures.map((spec) => ({
        id: spec.id, label: spec.label, cwd: spec.cwd, atMs: Date.now() - 3600000, reason: 'recent',
      }));
      return reply(route, 200, body(payload.days, [], { kept, keptTruncated: false }));
    });
    await seedActive(page, fixtures);
    await opener(page).click();
    const search = page.getByRole('searchbox', { name: 'Search sessions', exact: true });
    /* With no age cut (0) the three sessions are candidates, and the search
       finds them through the AI title the owner reads. */
    await expect(page.locator('#session-cleanup-days')).toHaveValue('0');
    await search.fill('merge');
    await expect(page.locator('[data-session-row]')).toHaveCount(3);
    await expect(page.locator('#session-cleanup-list')).toContainText('Session 1');
    /* At 7 days the same three are kept, and the sentence names them. */
    await page.locator('#session-cleanup-days').fill('7');
    await expect(page.locator('[data-session-row]')).toHaveCount(0);
    await expect(page.locator('#session-cleanup-message'))
      .toHaveText('Nothing to close matches “merge”. 3 matching sessions are kept: 3 active in the last 7 days.');
    await expect(page.locator('#session-cleanup-message')).not.toContainText('No sessions match your search.');
    await expect(page.locator('#session-cleanup-select-all')).toBeDisabled();
    await expect(page.locator('#session-cleanup-confirm')).toBeDisabled();
    /* back to 0: the kept reason disappears with the age cut, rows come back */
    await page.locator('#session-cleanup-days').fill('0');
    await expect(page.locator('[data-session-row]')).toHaveCount(3);
    await page.locator('#session-cleanup-select-all').check();
    await expect(page.locator('#session-cleanup-confirm')).toHaveText('Close 3 sessions');
  });

  /* ── A box on an older build sends no kept rows ────────────────── */

  test('a preview without kept renders its candidates and never claims a kept match', async ({ page }) => {
    await page.route('**/api/machines', route => reply(route, 200, {
      machines: [{ instanceId: 'legacy', displayName: 'Legacy box', enabled: true }],
    }));
    await page.route('**' + PREVIEW + '*', route => {
      const payload = requestBody(route.request());
      const all = payload.mode === 'all';
      /* an older box: the payload has no `kept` key at all */
      return reply(route, 200, {
        mode: all ? 'all' : undefined, days: all ? null : payload.days,
        cutoffAt: all ? null : Date.now() - payload.days * DAY_MS,
        candidates: [candidate('legacy-1', 'Legacy merge job', all ? 0 : 40)],
        total: 1, protectedCount: 0, truncated: false, scope: 'local',
      });
    });
    await opener(page).click();
    await page.locator('#session-cleanup-computer').selectOption('legacy');
    await expect(page.locator('[data-session-row="legacy-1"]')).toBeVisible();
    const search = page.getByRole('searchbox', { name: 'Search sessions', exact: true });
    await search.fill('merge');
    await expect(page.locator('[data-session-row="legacy-1"]')).toBeVisible();
    await search.fill('absent');
    await expect(page.locator('[data-session-row]')).toHaveCount(0);
    await expect(page.locator('#session-cleanup-message')).toHaveText('No sessions match your search.');
    await expect(page.locator('#session-cleanup-fleet-status')).toHaveText('');
  });

  /* ── No presets, one days input, one 32 px bar ─────────────────── */

  test('the dialog has no preset chips: the one days input is the mode', async ({ page }) => {
    const previewBodies = [];
    await page.route('**' + PREVIEW, route => {
      previewBodies.push(requestBody(route.request()));
      return replyFor(route, []);
    });
    await opener(page).click();
    /* no preset chips anywhere in the dialog */
    await expect(page.locator('#session-cleanup-presets')).toHaveCount(0);
    await expect(page.locator('#session-cleanup-dialog [role="radio"]')).toHaveCount(0);
    expect(await page.locator('#session-cleanup-dialog button').evaluateAll(
      buttons => buttons.filter(button => button.className.indexOf('segment') !== -1).length
    )).toBe(0);
    /* a fresh dialog: 0, the hint, and mode all */
    const days = page.locator('#session-cleanup-days');
    await expect(days).toHaveAttribute('min', '0');
    await expect(days).toHaveValue('0');
    await expect(page.locator('#session-cleanup-age-hint')).toHaveText('0 = any age');
    await expect(page.locator('#session-cleanup-age-hint')).toBeVisible();
    expect(previewBodies).toEqual([{ mode: 'all' }]);
    /* 32 px tall, 6ch wide, spinner not drawn */
    const box = await days.boundingBox();
    expect(Math.round(box.height)).toBe(32);
    expect(box.width).toBeGreaterThanOrEqual(40);
    expect(box.width).toBeLessThanOrEqual(72);
    expect(await days.evaluate(el => getComputedStyle(el).appearance)).toBe('textfield');
    /* 7 previews inactive/7 … */
    await days.fill('7');
    await expect.poll(() => previewBodies.length).toBe(2);
    expect(previewBodies[1]).toEqual({ days: 7 });
    await expect(page.locator('#session-cleanup-age-hint')).toBeHidden();
    /* … and back to 0 previews all again */
    await days.fill('0');
    await expect.poll(() => previewBodies.length).toBe(3);
    expect(previewBodies[2]).toEqual({ mode: 'all' });
    await expect(page.locator('#session-cleanup-age-hint')).toBeVisible();
  });

  /* ── One 32 px filter bar, one clear, one aligned header row ── */

  test('the filter bar is one 32px row, one clear control, and one aligned list header', async ({ page }, testInfo) => {
    const rows = [candidate('one', 'First merge session', 40), candidate('two', 'Second merge session', 41)];
    await page.route('**' + PREVIEW, route => replyFor(route, rows));
    await opener(page).click();
    await expect(page.locator('[data-session-row]')).toHaveCount(2);

    /* Every control in the filter bar is exactly 32 px tall, at both widths. */
    const barHeights = async () => page.locator('.session-cleanup-filterbar').evaluate((bar) => (
      Array.from(bar.querySelectorAll('select, button, input')).map((el) => ({
        what: el.id || el.className,
        height: Math.round(el.getBoundingClientRect().height),
      }))
    ));
    const heights = await barHeights();
    expect(heights.map(entry => entry.what)).toEqual(['session-cleanup-computer', 'session-cleanup-days']);
    for (const entry of heights) expect(entry.height, JSON.stringify(entry)).toBe(32);

    /* Exactly one clear control, and the native WebKit ✕ is not drawn. */
    const clear = page.locator('.session-cleanup-search-row button');
    await expect(clear).toHaveCount(1);
    await expect(page.getByRole('button', { name: 'Clear search', exact: true })).toHaveCount(1);
    /* Chromium answers getComputedStyle() for a vendor pseudo-element with the host
       element's own style, so the native ✕ is asserted through the shipped rule:
       the stylesheet must hide ::-webkit-search-cancel-button outright. */
    const nativeCancelRule = await page.evaluate(() => {
      for (const sheet of Array.from(document.styleSheets)) {
        let rules = null;
        try { rules = sheet.cssRules; } catch (err) { continue; } /* cross-origin sheet */
        for (const rule of Array.from(rules || [])) {
          const selector = rule.selectorText || '';
          if (selector.indexOf('::-webkit-search-cancel-button') !== -1
            && rule.style && rule.style.display === 'none') return selector;
        }
      }
      return '';
    });
    expect(nativeCancelRule).toContain('::-webkit-search-cancel-button');
    expect(await page.locator('#session-cleanup-search').evaluate((el) => el.type)).toBe('search');

    /* The Select all checkbox and the row checkboxes share a left edge. */
    const header = await page.locator('#session-cleanup-select-all').boundingBox();
    const firstRow = await page.locator('input[data-session-cleanup-select="one"]').boundingBox();
    const secondRow = await page.locator('input[data-session-cleanup-select="two"]').boundingBox();
    expect(Math.abs(header.x - firstRow.x)).toBeLessThanOrEqual(1);
    expect(Math.abs(header.x - secondRow.x)).toBeLessThanOrEqual(1);
    expect(await page.locator('#session-cleanup-select-all').evaluate((el) => el.getBoundingClientRect().height)).toBeLessThanOrEqual(24);

    /* Tab walks computer → days → search → Select all → rows → footer.
       Rows are listed oldest-first, so the 41-day row ("two") precedes the
       40-day row ("one"). */
    await page.locator('#session-cleanup-computer').focus();
    await page.keyboard.press('Tab');
    await expect(page.locator('#session-cleanup-days')).toBeFocused();
    await page.keyboard.press('Tab');
    await expect(page.locator('#session-cleanup-search')).toBeFocused();
    await page.keyboard.press('Tab');
    await expect(page.locator('#session-cleanup-select-all')).toBeFocused();
    await page.keyboard.press('Tab');
    await expect(page.locator('input[data-session-cleanup-select="two"]')).toBeFocused();
    await page.keyboard.press('Tab');
    await expect(page.locator('input[data-session-cleanup-select="one"]')).toBeFocused();
    await page.keyboard.press('Tab');
    await expect(page.locator('#session-cleanup-refresh')).toBeFocused();
    await page.keyboard.press('Tab');
    await expect(page.locator('#session-cleanup-cancel')).toBeFocused();
    /* Esc clears a non-empty search and only then closes. */
    await page.locator('#session-cleanup-search').fill('merge');
    await page.keyboard.press('Escape');
    await expect(page.locator('#session-cleanup-search')).toHaveValue('');
    await expect(page.locator('#session-cleanup-dialog')).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(page.locator('#session-cleanup-dialog')).toBeHidden();
    await opener(page).click();
    await expect(page.locator('[data-session-row]')).toHaveCount(2);

    /* Light and dark, wide and narrow — no horizontal scroll, everything 32 px. */
    for (const viewport of [{ width: 1280, height: 800 }, { width: 400, height: 800 }]) {
      await page.setViewportSize(viewport);
      for (const theme of ['dark', 'light']) {
        await page.evaluate((value) => {
          document.documentElement.dataset.theme = value;
          document.documentElement.dataset.themeMode = value;
        }, theme);
        const geometry = await page.locator('#session-cleanup-dialog').evaluate((el) => ({
          width: el.clientWidth, scroll: el.scrollWidth,
        }));
        expect(geometry.scroll, theme + ' ' + viewport.width).toBeLessThanOrEqual(geometry.width + 1);
        for (const entry of await barHeights()) expect(entry.height, theme + ' ' + viewport.width).toBe(32);
        await page.screenshot({ path: testInfo.outputPath('cleanup-filterbar-' + viewport.width + '-' + theme + '.png') });
      }
    }
    await page.evaluate(() => { document.documentElement.dataset.theme = 'dark'; document.documentElement.dataset.themeMode = 'dark'; });
  });

});
