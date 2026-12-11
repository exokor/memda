// @ts-nocheck
'use strict';

const { test, expect } = require('@playwright/test');
const {
  openCTM,
  installRenderIsolation,
} = require('../helpers/terminal-helpers');

installRenderIsolation(test);

test.describe('Active session title sync', () => {
  test.beforeEach(async ({ page }) => { await openCTM(page); });

  test('active Memda chrome keeps user title ahead of AI-generated recent title', async ({ page }) => {
    // Synthetic fixture data: an obviously fake title, AI title and first message, not a real session.
    const result = await page.evaluate(() => {
      const id = '5e558653-5e55-48db-8366-8f8df4bc9363';
      const agentId = 'memda-5e558653-5e55-48db-8366-8f8df4bc9363';
      const userTitle = 'example-user-title';
      const aiTitle = 'Example AI-generated recent title';
      allRecentSessions = [{
        sessionId: id,
        provisionalId: id,
        agentSessionId: agentId,
        agentSessionIds: [agentId],
        agentSessions: [{ agentSessionId: agentId, ctmSessionId: id, provider: 'memda' }],
        agent: 'memda',
        project: '/Users/example/ws/home',
        cwd: '/Users/example/ws/home',
        firstMessage: 'A synthetic first message for the fixture.',
        title: aiTitle,
        aiTitle,
        displayTitle: aiTitle,
        userRenamed: false,
        userMsgCount: 27,
        modifiedAt: new Date().toISOString(),
      }];

      const container = document.createElement('div');
      container.className = 'memda-session';
      container.id = 'memda-session-' + id;
      document.getElementById('terminal-area').appendChild(container);
      state.sessions.set(id, {
        meta: {
          id,
          label: userTitle,
          title: userTitle,
          type: 'memda',
          agentType: 'memda',
          agentSessionId: agentId,
          agentSessionIds: [agentId],
          cwd: '/Users/example/ws/home',
          createdAt: Date.now(),
          lastActivity: Date.now(),
        },
        memdaState: { messages: [], messageCount: 0 },
        container,
      });
      state.tabOrder = state.tabOrder.filter(tabId => tabId !== id);
      state.tabOrder.push(id);
      state.activeTab = id;

      hydrateActiveSessionTitlesFromRecents();
      renderSessionList(true);
      renderTabs(true);
      MemdaSession.renderSession(id);

      const activeRow = document.querySelector('#session-list .session-item[data-session-id="' + id + '"] .label')?.textContent || '';
      const tabLabel = document.querySelector('#tabbar-scroll .tab[data-session-id="' + id + '"] .tab-label')?.textContent || '';
      const headerHasLegacyTitle = !!document.querySelector('#memda-session-' + id + ' .session-title');
      const meta = state.sessions.get(id).meta;
      return {
        display: activeSessionDisplayLabel(state.sessions.get(id), id),
        activeRow,
        tabLabel,
        headerHasLegacyTitle,
        metaTitle: meta.title,
        metaLabel: meta.label,
      };
    });

    expect(result.display).toBe('example-user-title');
    expect(result.activeRow).toBe('example-user-title');
    expect(result.tabLabel).toBe('example-user-title');
    expect(result.headerHasLegacyTitle).toBe(false);
    expect(result.metaTitle).toBe('example-user-title');
    expect(result.metaLabel).toBe('example-user-title');
  });
});

test.describe('Inactive session cleanup', () => {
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


  test('computer scope finds a remote merge and closes only filtered owner rows', async ({ page }, testInfo) => {
    const posted=[];
    const previews=[];
    await page.route('**/api/machines',route=>reply(route,200,{machines:[{instanceId:'box-a',displayName:'Box A',enabled:true}]}));
    await page.route('**'+PREVIEW+'*',route=>{const req=route.request().postDataJSON();previews.push(req);const owner=new URL(route.request().url()).searchParams.get('machine');const rows=owner==='box-a'?[candidate('remote-merge','Fleet-sync merge conflict job example',50),candidate('other','Other job',50)].map(row=>({...row,presentation:{agentType:'claude',machine:{id:'wrong',name:'Wrong owner'},workspace:null}})):[];return reply(route,200,body(req.days,rows,{mode:req.mode||'inactive',days:req.mode==='all'?null:req.days}));});
    await page.route('**'+CLOSE+'*',route=>{const req=route.request().postDataJSON();posted.push({owner:new URL(route.request().url()).searchParams.get('machine'),body:req});return reply(route,200,{closed:req.selections.map(row=>row.id),skipped:[],failed:[]});});
    await opener(page).click();
    const computer=page.getByRole('combobox',{name:'Computer',exact:true});
    expect(await computer.count()).toBe(1);
    await expect(computer).toHaveValue('*');
    /* Let the preview the dialog opened with finish (both legs), so "typing sends no
       request" is measured against a settled count instead of a request in flight. */
    await expect(page.locator('[data-session-row]')).toHaveCount(2);
    const search=page.getByRole('searchbox',{name:'Search sessions',exact:true});
    const previewsBefore=previews.length;
    await search.fill('merge');
    /* The server holds the whole inventory; the dialog narrows it in the browser. */
    expect(previews.length).toBe(previewsBefore);
    expect(previews.every(item=>!('query' in item))).toBe(true);
    await expect(page.locator('[data-session-row]')).toHaveCount(1);
    await expect(page.locator('#session-cleanup-list')).toContainText('Fleet-sync merge');
    await expect(page.locator('#session-cleanup-list')).toContainText('Box A');
    await expect(page.locator('.session-cleanup-row-agent')).toHaveText('Claude Code');
    await page.locator('#session-cleanup-select-all').check();
    await expect(page.locator('#session-cleanup-selected')).toHaveText('1 selected');
    await computer.selectOption('');
    await expect(page.locator('[data-session-row]')).toHaveCount(0);
    await expect(page.locator('#session-cleanup-scope')).toContainText('This computer');
    await expect(page.locator('#session-cleanup-selected')).toHaveText('0 selected');
    await computer.selectOption('box-a');
    await expect(page.locator('[data-session-row]')).toHaveCount(1);
    await page.locator('#session-cleanup-select-all').check();
    await page.screenshot({path:testInfo.outputPath('cleanup-computer-merge.png')});
    await page.locator('#session-cleanup-confirm').click();
    await expect(page.locator('#session-cleanup-summary')).toHaveText('1 closed · 0 skipped · 0 failed');
    expect(posted).toHaveLength(1);expect(posted[0].owner).toBe('box-a');expect(posted[0].body.selections.map(row=>row.id)).toEqual(['remote-merge']);expect('query' in posted[0].body).toBe(false);
  });
  test('a computer failure stays visible and a late reply for another computer cannot repaint rows', async ({page},testInfo) => {
    await page.route('**/api/machines',route=>reply(route,200,{machines:[{instanceId:'box-a',displayName:'Box A',enabled:true},{instanceId:'down',displayName:'Offline box',enabled:true}]}));
    let release;const held=new Promise(resolve=>{release=resolve;});let boxAStarted;const started=new Promise(resolve=>{boxAStarted=resolve;});
    let boxAReplied;const replied=new Promise(resolve=>{boxAReplied=resolve;});
    await page.route('**'+PREVIEW+'*',async route=>{const owner=new URL(route.request().url()).searchParams.get('machine');const payload=requestBody(route.request());if(owner==='down')return reply(route,502,{error:'machine_unreachable'});/* the later 7-day fetch is held, so its reply is provably late */if(owner==='box-a'&&payload.days===7){boxAStarted();await held;const sent=await replyFor(route,[candidate('remote','Remote merge',50)]);boxAReplied();return sent;}return replyFor(route,[candidate(owner?'remote':'local',owner?'Remote merge':'Local merge',50)]);});
    await opener(page).click();
    /* The freshness guard is (scope, mode, days) — never a query. A failed
       machine is reported as soon as the fleet preview it belongs to lands. */
    await expect(page.locator('#session-cleanup-fleet-status')).toContainText('Offline box');
    /* Typing narrows the rows in the browser and sends no request at all. */
    await page.locator('#session-cleanup-search').fill('merge');
    await page.locator('#session-cleanup-days').fill('7');
    await started;
    await page.locator('#session-cleanup-computer').selectOption('');
    await expect(page.locator('[data-session-row="local"]')).toBeVisible();
    await page.locator('#session-cleanup-select-all').check();
    await expect(page.locator('#session-cleanup-fleet-status')).toHaveText('');
    release();
    /* Causal barrier, never a sleep: the held reply is delivered to the browser before
       the assertions run, so what they see is the dialog's own epoch check — not a
       response that simply had not arrived yet. */
    await replied;
    await flushTasks(page);
    await expect(page.locator('[data-session-row="remote"]')).toHaveCount(0);
    await expect(page.locator('[data-session-row="local"]')).toBeVisible();
    await expect(page.locator('#session-cleanup-selected')).toHaveText('1 selected');
    await page.setViewportSize({width:320,height:720});const g=await page.locator('.session-cleanup-body').evaluate(el=>({width:el.clientWidth,scroll:el.scrollWidth}));expect(g.scroll).toBeLessThanOrEqual(g.width+1);await page.screenshot({path:testInfo.outputPath('cleanup-computer-320.png')});
  });

  test('computer scope survives discovery failure and retries the selected owner', async ({ page }, testInfo) => {
    let available = false;
    const owners = [];
    await page.route('**/api/machines', route => reply(route, available ? 200 : 503,
      available ? {machines:[{instanceId:'box-a',displayName:'Paired workstation with a long display name',enabled:true}]} : {error:'unavailable'}));
    await page.route('**' + PREVIEW + '*', route => {
      const owner = new URL(route.request().url()).searchParams.get('machine');
      owners.push(owner);
      /* The dialog opens on 0 = any age, so the reply must answer the mode it
         was actually asked for. */
      return replyFor(route, [candidate(owner || 'local', 'Merge workspace', 30)]);
    });
    await page.evaluate(() => { window.ctmActiveComputerFilter = () => 'box-a'; });
    await opener(page).click();
    await expect(page.locator('#session-cleanup-computer')).toHaveValue('box-a');
    await expect(page.locator('#session-cleanup-message')).toHaveText('Could not load inactive sessions. Refresh the preview to try again.');
    await expect(page.locator('#session-cleanup-fleet-status')).toContainText('Could not load the computer list');
    // The named missing owner must never fall back to this computer.
    expect(owners).toEqual([]);
    available = true;
    await page.locator('#session-cleanup-refresh').click();
    await expect(page.locator('[data-session-row="box-a"]')).toBeVisible();
    await expect(page.locator('#session-cleanup-fleet-status')).toHaveText('');
    await expect(page.locator('#session-cleanup-scope')).toHaveText('Paired workstation with a long display name');
    await page.locator('#session-cleanup-search').fill('merge');
    await expect(page.locator('[data-session-row="box-a"]')).toBeVisible();
    await page.setViewportSize({width:320,height:720});
    const geometry = await page.locator('#session-cleanup-dialog').evaluate(el => ({width:el.clientWidth,scroll:el.scrollWidth}));
    expect(geometry.scroll).toBeLessThanOrEqual(geometry.width + 1);
    const checkbox = await page.locator('input[data-session-cleanup-select="box-a"]').boundingBox();
    const list = await page.locator('#session-cleanup-list').boundingBox();
    const bodyBox = await page.locator('.session-cleanup-body').boundingBox();
    expect(checkbox.y).toBeGreaterThanOrEqual(list.y);
    expect(checkbox.y + checkbox.height).toBeLessThanOrEqual(Math.min(list.y + list.height, bodyBox.y + bodyBox.height));
    await page.screenshot({path:testInfo.outputPath('cleanup-selected-computer-320.png')});
    expect(owners.every(owner => owner === 'box-a')).toBe(true);
  });

  test('search selects and closes only the matching preview rows', async ({ page }, testInfo) => {
    const Search = require('../../../public/js/session-search-utils');
    const rows = [candidate('alpha', 'Alpha workspace', 60), candidate('path', 'Path match', 60), candidate('beta', 'Beta workspace', 60)];
    rows[1].cwd = '/tmp/alpha-project';
    const closes = [];
    await page.route('**' + PREVIEW, route => {
      const req = route.request().postDataJSON();
      const query = req.query || '';
      const filtered = rows.filter(row => Search.sessionMatchesRecentSearchQuery({ sessionId: row.id, title: row.label, project: row.cwd }, query));
      return replyFor(route, filtered, { query });
    });
    await page.route('**' + CLOSE, route => {
      const req = route.request().postDataJSON();
      closes.push(req);
      return reply(route, 200, { days: req.days, closed: req.selections.map(row => row.id), skipped: [], failed: [] });
    });
    await opener(page).click();
    expect(await page.locator('#session-cleanup-search').count()).toBe(1);
    await expect(page.locator('[data-session-row]')).toHaveCount(3);
    await page.locator('#session-cleanup-select-all').check();
    await expect(page.locator('#session-cleanup-selected')).toHaveText('3 selected');
    const search = page.getByRole('searchbox', { name: 'Search sessions', exact: true });
    await search.fill('ALPHA');
    await expect(page.locator('[data-session-row]')).toHaveCount(2);
    await expect(search).toBeFocused();
    await expect(page.locator('#session-cleanup-selected')).toHaveText('0 selected');
    await expect(page.locator('#session-cleanup-confirm')).toBeDisabled();
    await expect(page.locator('#session-cleanup-message')).toHaveText('2 matching');
    await page.locator('#session-cleanup-select-all').check();
    await expect(page.locator('#session-cleanup-confirm')).toHaveText('Close 2 sessions');
    await page.screenshot({ path: testInfo.outputPath('cleanup-search-desktop.png') });
    await page.locator('#session-cleanup-confirm').click();
    await expect(page.locator('#session-cleanup-summary')).toHaveText('2 closed · 0 skipped · 0 failed');
    expect(closes).toEqual([{ mode: 'all', selections: rows.slice(0, 2).map(({ id, atMs }) => ({ id, atMs })) }]);
  });

  test('typing filters the fetched rows and never queries the server', async ({ page }) => {
    const bodies = [];
    const rows = [candidate('alpha', 'Alpha workspace', 60), candidate('beta', 'Beta workspace', 60)];
    await page.route('**' + PREVIEW, route => { bodies.push(route.request().postDataJSON()); return replyFor(route, rows); });
    await opener(page).click();
    await expect(page.locator('[data-session-row]')).toHaveCount(2);
    const fetched = bodies.length;
    const search = page.getByRole('searchbox', { name: 'Search sessions', exact: true });
    await search.fill('alpha');
    await expect(page.locator('[data-session-row]')).toHaveCount(1);
    await expect(page.locator('[data-session-row="alpha"]')).toBeVisible();
    /* six characters typed, zero preview requests, and no query in any body */
    for (const value of ['a', 'al', 'alp', 'alph', 'alpha']) await search.fill(value);
    /* Causal barrier, never a sleep: the days input does issue exactly one preview and
       this test awaits its response, so typing can neither hide a request behind a
       delay nor smuggle a `query` field into any body. */
    const daysPreview = page.waitForResponse((response) => response.url().includes(PREVIEW));
    await page.locator('#session-cleanup-days').fill('30');
    await daysPreview;
    const afterDays = bodies.length;
    expect(afterDays).toBe(fetched + 1);
    expect(bodies.every(item => !('query' in item))).toBe(true);
    await search.fill('no-such-session');
    await expect(page.locator('#session-cleanup-message')).toHaveText('No sessions match your search.');
    await expect(page.locator('[data-session-row]')).toHaveCount(0);
    await expect(page.locator('#session-cleanup-select-all')).toBeDisabled();
    await expect(page.locator('#session-cleanup-confirm')).toBeDisabled();
    expect(bodies.length).toBe(afterDays);
  });

  test('search composes with ranges, clears safely, and resets on reopen at 320px', async ({ page }, testInfo) => {
    const requests = [];
    await page.route('**' + PREVIEW, route => {
      const req = route.request().postDataJSON();
      requests.push(req);
      return reply(route, 200, body(req.days, [candidate('current', 'Unfiltered row', 50)], { mode: req.mode || 'inactive', days: req.mode === 'all' ? null : req.days }));
    });
    await opener(page).click();
    expect(await page.locator('#session-cleanup-search').count()).toBe(1);
    const search = page.getByRole('searchbox', { name: 'Search sessions', exact: true });
    /* exactly one clear control, and it is the dialog's own */
    const clear = page.locator('.session-cleanup-search-row button');
    await expect(clear).toHaveCount(1);
    await expect(clear).toBeDisabled();
    await search.fill('unfiltered');
    await expect(page.locator('#session-cleanup-list')).toContainText('Unfiltered row');
    await page.locator('#session-cleanup-select-all').check();
    const allReply = page.waitForResponse(res => res.url().includes(PREVIEW) && res.request().postDataJSON().mode === 'all');
    await page.locator('#session-cleanup-days').fill('0');
    await (await allReply).finished();
    await expect(page.locator('#session-cleanup-selected')).toHaveText('0 selected');
    expect(requests.at(-1)).toEqual({ mode: 'all' });
    const refreshed = page.waitForResponse(res => res.url().includes(PREVIEW));
    await page.locator('#session-cleanup-refresh').click();
    await (await refreshed).finished();
    expect(requests.at(-1)).toEqual({ mode: 'all' });
    await expect(search).toHaveValue('unfiltered');
    await page.setViewportSize({ width: 320, height: 720 });
    await search.fill('absent');
    await expect(page.locator('#session-cleanup-message')).toHaveText('No sessions match your search.');
    await expect(page.locator('#session-cleanup-confirm')).toBeDisabled();
    await expect(page.locator('#session-cleanup-select-all')).toBeDisabled();
    const geometry = await page.locator('.session-cleanup-search-row').evaluate(el => ({ width: el.clientWidth, scroll: el.scrollWidth }));
    expect(geometry.scroll).toBeLessThanOrEqual(geometry.width + 1);
    await expect(search).toHaveAttribute('aria-label', 'Search sessions');
    await page.screenshot({ path: testInfo.outputPath('cleanup-search-320.png') });
    /* Esc clears a non-empty field (and only the second Esc closes) */
    await page.keyboard.press('Escape');
    await expect(search).toHaveValue('');
    await expect(page.locator('#session-cleanup-dialog')).toBeVisible();
    await expect(page.locator('#session-cleanup-list')).toContainText('Unfiltered row');
    await expect(search).toBeFocused();
    /* the one clear control clears the field and keeps the focus */
    await search.fill('unfiltered');
    await expect(clear).toBeEnabled();
    await clear.click();
    await expect(search).toHaveValue('');
    await expect(search).toBeFocused();
    await expect(page.locator('#session-cleanup-list')).toContainText('Unfiltered row');
    await expect(clear).toBeDisabled();
    await search.fill('unfiltered');
    await expect(page.locator('#session-cleanup-list')).toContainText('Unfiltered row');
    await page.locator('#session-cleanup-cancel').click();
    await opener(page).click();
    await expect(search).toHaveValue('');
    await expect(page.locator('#session-cleanup-list')).toContainText('Unfiltered row');
    /* 0 is ephemeral (it is the default), so reopening previews all again. */
    expect(requests.at(-1)).toEqual({ mode: 'all' });
  });

  test('previews the default threshold and closes only the selected sessions', async ({ page }) => {
    const rows = [candidate('s1', 'First session', 20), candidate('s2', 'Second session', 40), candidate('s3', 'Keep this session', 60)];
    const posted = [];

    await page.route('**' + PREVIEW, (route) => replyFor(route, rows, { protectedCount: 1 }));
    await page.route('**' + CLOSE, (route) => {
      posted.push(JSON.parse(route.request().postData() || '{}'));
      return reply(route, 200, { days: 14, closed: ['s1'], skipped: [{ id: 's2', reason: 'protected' }], failed: [] });
    });

    expect(await opener(page).count()).toBe(1);
    await opener(page).click();

    await expect(page.locator('#session-cleanup-dialog')).toBeVisible();
    /* The default is 0 = any age, so a fresh dialog previews mode all. */
    await expect(page.locator('#session-cleanup-days')).toHaveValue('0');
    await expect(page.locator('#session-cleanup-age-hint')).toHaveText('0 = any age');
    await expect(page.locator('#session-cleanup-list [data-session-row]')).toHaveCount(3);
    await expect(page.locator('#session-cleanup-list')).toContainText('Inactive 20 days');
    await expect(page.locator('#session-cleanup-protected')).toContainText('1 session is kept for active work or safety checks');

    await page.locator("input[data-session-cleanup-select='s1']").check();
    await page.locator("input[data-session-cleanup-select='s3']").uncheck();
    await page.locator("input[data-session-cleanup-select='s2']").uncheck();
    await expect(page.locator('#session-cleanup-confirm')).toHaveText('Close 1 session');
    await page.locator("input[data-session-cleanup-select='s2']").check();
    await expect(page.locator('#session-cleanup-confirm')).toHaveText('Close 2 sessions');

    await page.screenshot({ path: test.info().outputPath('cleanup-dialog.png') });

    const kills = [];
    page.on('request', (request) => {
      if (request.url().indexOf('/kill') !== -1) kills.push(request.url());
    });
    const rowsBefore = await page.locator('#session-cleanup-list [data-session-row]').count();

    await page.locator('#session-cleanup-confirm').click();

    await expect(page.locator('#session-cleanup-summary')).toHaveText('1 closed · 1 skipped · 0 failed');
    await expect(page.locator('#session-cleanup-detail li')).toHaveCount(1);
    await expect(page.locator('#session-cleanup-detail li')).toContainText('Second session');
    await expect(page.locator('#session-cleanup-detail li')).toContainText('Kept open: the session is working, pinned, or currently viewed.');

    expect(posted).toHaveLength(1);
    expect(posted[0].mode).toBe('all');
    expect(posted[0].selections).toEqual([
      { id: 's2', atMs: rows[1].atMs },
      { id: 's1', atMs: rows[0].atMs }
    ]);

    /* no optimistic local state change and no per-session kill request */
    expect(await page.locator('#session-cleanup-list [data-session-row]').count()).toBe(rowsBefore);
    expect(kills).toEqual([]);
    await expect(page.locator('#session-cleanup-confirm')).toBeDisabled();
  });

  test('remembers a valid threshold, rejects invalid input, and fits a small screen', async ({ page }) => {
    const seen = [];
    await page.route('**' + PREVIEW, (route) => {
      const payload = requestBody(route.request());
      seen.push(payload.mode === 'all' ? 'all' : payload.days);
      const label = payload.mode === 'all' ? 'All ages row' : 'Session ' + payload.days;
      return replyFor(route, [candidate(payload.mode === 'all' ? 'sall' : 's' + payload.days, label, 60)]);
    });

    await opener(page).click();
    const days = page.locator('#session-cleanup-days');
    /* Nothing saved → 0 = any age → mode all */
    await expect(days).toHaveValue('0');
    await expect(page.locator('#session-cleanup-age-hint')).toBeVisible();
    await expect(page.locator('#session-cleanup-list')).toContainText('All ages row');
    expect(seen[0]).toBe('all');

    const secondPreview = page.waitForResponse((response) => response.url().indexOf(PREVIEW) !== -1 && requestDays(response.request()) === 30);
    await days.fill('30');
    await secondPreview;
    await expect(page.locator('#session-cleanup-list')).toContainText('Session 30');
    await expect(page.locator('#session-cleanup-age-hint')).toBeHidden();
    expect(seen).toContain(30);

    /* close and reopen: the saved non-zero value still applies */
    await page.locator('#session-cleanup-cancel').click();
    await expect(page.locator('#session-cleanup-dialog')).toBeHidden();
    await opener(page).click();
    await expect(page.locator('#session-cleanup-days')).toHaveValue('30');
    await expect(page.locator('#session-cleanup-list')).toContainText('Session 30');

    /* back to 0: mode all again (and 0 is never saved over the preference) */
    const allAgain = page.waitForResponse((response) => response.url().indexOf(PREVIEW) !== -1 && requestIsAll(response.request()));
    await days.fill('0');
    await (await allAgain).finished();
    await expect(page.locator('#session-cleanup-list')).toContainText('All ages row');
    expect(seen).toContain('all');

    /* invalid input clears the preview, disables closing, and never queries */
    const seenBefore = seen.length;
    await days.fill('4000');
    await expect(page.locator('#session-cleanup-message')).toHaveText('Enter a whole number from 0 to 3650.');
    await expect(page.locator('#session-cleanup-list [data-session-row]')).toHaveCount(0);
    await expect(page.locator('#session-cleanup-confirm')).toBeDisabled();
    expect(seen.length).toBe(seenBefore);

    /* Escape closes and the opener takes focus back */
    await page.keyboard.press('Escape');
    await expect(page.locator('#session-cleanup-dialog')).toBeHidden();
    await expect(page.locator('#session-cleanup-open')).toBeFocused();

    /* small screen: no horizontal overflow, footer still reachable */
    await page.setViewportSize({ width: 375, height: 667 });
    const existingOverflow = await page.evaluate(() =>
      document.documentElement.scrollWidth - document.documentElement.clientWidth);
    await opener(page).click();
    await expect(page.locator('#session-cleanup-dialog')).toBeVisible();
    await expect(page.locator('#session-cleanup-list [data-session-row]')).toHaveCount(1);

    const overflow = await page.evaluate(() => {
      const dialog = document.getElementById('session-cleanup-dialog');
      return {
        page: document.documentElement.scrollWidth - document.documentElement.clientWidth,
        dialog: dialog.scrollWidth - dialog.clientWidth
      };
    });
    expect(overflow.page).toBeLessThanOrEqual(existingOverflow);
    expect(overflow.dialog).toBeLessThanOrEqual(1);
    const dialogBounds = await page.locator('#session-cleanup-dialog').boundingBox();
    expect(dialogBounds.x).toBeGreaterThanOrEqual(0);
    expect(dialogBounds.x + dialogBounds.width).toBeLessThanOrEqual(375);

    const confirm = page.locator('#session-cleanup-confirm');
    await expect(confirm).toBeVisible();
    const box = await confirm.boundingBox();
    expect(box.y + box.height).toBeLessThanOrEqual(667);

    await page.screenshot({ path: test.info().outputPath('cleanup-dialog-mobile.png') });

    await page.locator('#session-cleanup-cancel').click();
    await page.evaluate(() => {
      const original = Storage.prototype.getItem;
      Storage.prototype.getItem = function (key) {
        if (key === 'ctm.sessionCleanup.days') throw new Error('storage blocked');
        return original.call(this, key);
      };
    });
    await opener(page).click();
    await expect(days).toHaveValue('0');
    await expect(page.locator('#session-cleanup-list')).toContainText('All ages row');
  });

  test('ignores a stale preview and refreshes explicitly after empty or failed replies', async ({ page }) => {
    let releaseFirst;
    const firstGate = new Promise((resolve) => { releaseFirst = resolve; });
    const stale = candidate('stale', 'Stale session', 99);
    const fresh = candidate('fresh', 'Fresh session', 31);
    const hostile = candidate('xss', '<img src=x onerror=window.__cleanupXss=1>', 45);
    let calls = 0;
    let mode = 'race';

    await page.route('**' + PREVIEW, async (route) => {
      if (mode === 'empty') return replyFor(route, [], { protectedCount: 3 });
      if (mode === 'forbidden') return reply(route, 403, { error: 'forbidden' });
      if (mode === 'error') return reply(route, 500, { error: 'boom' });
      if (mode === 'xss') return replyFor(route, [hostile]);
      calls += 1;
      if (calls === 1) {
        await firstGate;
        return replyFor(route, [stale]);
      }
      return replyFor(route, [fresh]);
    });

    const firstRequest = page.waitForRequest((request) => request.url().indexOf(PREVIEW) !== -1);
    await opener(page).click();
    /* Nothing saved, so the first preview is mode all */
    expect(requestIsAll(await firstRequest)).toBe(true);

    /* change the threshold while the first preview is still in flight */
    const secondResponse = page.waitForResponse((response) => response.url().indexOf(PREVIEW) !== -1 && requestDays(response.request()) === 30);
    await page.locator('#session-cleanup-days').fill('30');
    await secondResponse;
    await expect(page.locator('#session-cleanup-list')).toContainText('Fresh session');
    await expect(page.locator('#session-cleanup-list [data-session-row]')).toHaveCount(1);

    /* release the stale reply and wait on it: the newer epoch must still win */
    const staleResponse = page.waitForResponse((response) => response.url().indexOf(PREVIEW) !== -1 && requestIsAll(response.request()));
    releaseFirst();
    await (await staleResponse).finished();
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => resolve())));
    await expect(page.locator('#session-cleanup-list')).not.toContainText('Stale session');
    await expect(page.locator('#session-cleanup-list [data-session-row]')).toHaveCount(1);

    /* empty result */
    mode = 'empty';
    await page.locator('#session-cleanup-refresh').click();
    await expect(page.locator('#session-cleanup-message')).toHaveText('No sessions to clean up.');
    await expect(page.locator('#session-cleanup-confirm')).toBeDisabled();
    await expect(page.locator('#session-cleanup-select-all')).toBeDisabled();

    /* authorization failure */
    mode = 'forbidden';
    await page.locator('#session-cleanup-refresh').click();
    await expect(page.locator('#session-cleanup-message')).toHaveText('Permission needed. Complete authentication and try again.');

    /* server failure: inline message only, no raw error text */
    mode = 'error';
    await page.locator('#session-cleanup-refresh').click();
    await expect(page.locator('#session-cleanup-message')).toHaveText('Could not load inactive sessions. Refresh the preview to try again.');
    await expect(page.locator('#session-cleanup-dialog')).not.toContainText('boom');

    /* titles are rendered as text, never as markup */
    mode = 'xss';
    await page.locator('#session-cleanup-refresh').click();
    await expect(page.locator('#session-cleanup-list [data-session-row]')).toHaveCount(1);
    await expect(page.locator('#session-cleanup-list')).toContainText('<img src=x onerror=window.__cleanupXss=1>');
    await expect(page.locator('#session-cleanup-list img')).toHaveCount(0);
    expect(await page.evaluate(() => window.__cleanupXss)).toBeUndefined();
  });

  test('holds a close in flight and requires a refresh after an unreadable result', async ({ page }) => {
    const row = candidate('pending', 'Older session', 40);
    let releaseClose;
    const closeGate = new Promise(resolve => { releaseClose = resolve; });
    let markStarted;
    const closeStarted = new Promise(resolve => { markStarted = resolve; });
    let requests = 0;
    let malformed = true;
    await page.route('**' + PREVIEW, route => replyFor(route, [row]));
    await page.route('**' + CLOSE, async route => {
      requests += 1;
      markStarted();
      if (malformed) {
        await closeGate;
        return reply(route, 200, {});
      }
      return reply(route, 200, { days: 14, closed: [], skipped: [], failed: [{ id: row.id, reason: 'close_failed' }] });
    });
    await page.evaluate(() => {
      window.__cleanupOptimistic = false;
      window.killSession = window._killTabSilent = () => { window.__cleanupOptimistic = true; };
    });
    await opener(page).click();
    const confirm = page.locator('#session-cleanup-confirm');
    await page.locator('#session-cleanup-select-all').check();
    await expect(confirm).toBeEnabled();
    await confirm.focus();
    await page.keyboard.press('Tab');
    // Chromium may traverse browser chrome before wrapping the native modal's
    // DOM focus scope; background application controls must never receive focus.
    const forward = await page.evaluate(() => ({ focused: document.hasFocus(),
      inside: document.getElementById('session-cleanup-dialog').contains(document.activeElement) }));
    expect(forward.inside || !forward.focused).toBe(true);
    if (!forward.focused) await page.keyboard.press('Tab');
    await expect(page.locator('#session-cleanup-top-close')).toBeFocused();
    await page.keyboard.press('Shift+Tab');
    const backward = await page.evaluate(() => ({ focused: document.hasFocus(),
      inside: document.getElementById('session-cleanup-dialog').contains(document.activeElement) }));
    expect(backward.inside || !backward.focused).toBe(true);
    if (!backward.focused) await page.keyboard.press('Shift+Tab');
    await expect(confirm).toBeFocused();
    await confirm.click();
    await closeStarted;
    await expect(confirm).toBeDisabled();
    await expect(page.locator('#session-cleanup-days')).toBeDisabled();
    await expect(page.locator('#session-cleanup-search')).toBeDisabled();
    await expect(page.locator('#session-cleanup-computer')).toBeDisabled();
    await expect(page.locator('#session-cleanup-search-clear')).toBeDisabled();
    await expect(page.locator('#session-cleanup-cancel')).toBeDisabled();
    await page.keyboard.press('Escape');
    await expect(page.locator('#session-cleanup-dialog')).toBeVisible();
    await page.evaluate(() => document.getElementById('session-cleanup-confirm').click());
    releaseClose();
    await expect(page.locator('#session-cleanup-message')).toHaveText('Could not confirm cleanup. Refresh the preview before trying again.');
    expect(requests).toBe(1);
    await expect(confirm).toBeDisabled();
    await expect(page.locator('#session-cleanup-summary')).toBeHidden();
    malformed = false;
    await page.locator('#session-cleanup-refresh').click();
    await page.locator('#session-cleanup-select-all').check();
    await expect(confirm).toBeEnabled();
    await confirm.click();
    await expect(page.locator('#session-cleanup-summary')).toHaveText('0 closed · 0 skipped · 1 failed');
    await expect(page.locator('#session-cleanup-detail')).toContainText('The session could not be closed. Refresh the preview.');
    expect(requests).toBe(2);
    expect(await page.evaluate(() => window.__cleanupOptimistic)).toBe(false);
  });

  test('reconciles an exited tab only after the server accepts its close', async ({ page }) => {
    const row = candidate('old-exited-tab', 'Finished session', 40);
    let releaseClose;
    const closeGate = new Promise(resolve => { releaseClose = resolve; });
    let markStarted;
    const closeStarted = new Promise(resolve => { markStarted = resolve; });
    await page.route('**' + PREVIEW, route => replyFor(route, [row]));
    await page.route('**' + CLOSE, async route => {
      markStarted();
      await closeGate;
      return reply(route, 200, { mode: 'all', days: null, closed: [row.id], skipped: [], failed: [] });
    });
    await page.evaluate(id => {
      window.__cleanupListRequests = [];
      window.send = msg => { window.__cleanupListRequests.push(msg.type); };
      window._ctmState.sessions.set(id, {
        meta: { id, label: 'Finished session', type: 'shell' },
        _exited: true, _exitIntentional: false, container: document.createElement('div'),
      });
    }, row.id);
    await opener(page).click();
    await page.locator('#session-cleanup-select-all').check();
    await expect(page.locator('#session-cleanup-confirm')).toBeEnabled();
    await page.locator('#session-cleanup-confirm').click();
    await closeStarted;
    expect(await page.evaluate(id => window._ctmState.sessions.get(id)._exitIntentional, row.id)).toBe(false);
    releaseClose();
    await expect(page.locator('#session-cleanup-summary')).toHaveText('1 closed · 0 skipped · 0 failed');
    expect(await page.evaluate(() => window.__cleanupListRequests)).toContain('list');
    expect(await page.evaluate(id => window._ctmState.sessions.has(id), row.id)).toBe(true);
    // The real inventory reconciler owns disposal, after authoritative absence.
    await page.evaluate(() => onSessionsList({ sessions: [], restoring: false }, { skipStreamStatusRefresh: true }));
    expect(await page.evaluate(id => window._ctmState.sessions.has(id), row.id)).toBe(false);
  });
  test('days 0 closes the selected sessions in all mode', async ({ page }) => {
    const previewBodies = [];
    const closeBodies = [];

    await page.route('**' + PREVIEW, async (route) => {
      previewBodies.push(JSON.parse(route.request().postData() || '{}'));
      const last = previewBodies[previewBodies.length - 1];
      if (last.mode === 'all') {
        await reply(route, 200, {
          mode: 'all',
          query: last.query || '',
          days: null,
          candidates: [candidate('s1', 'zero day old', 0, 'local'), candidate('s2', 'old', 40, 'local')],
          total: 2,
          protectedCount: 0,
          truncated: false,
          scope: 'local'
        });
        return;
      }
      await reply(route, 200, body(last.days, [candidate('s1', 'zero day old', 0, 'local'), candidate('s2', 'old', 40, 'local')]));
    });

    await page.route('**' + CLOSE, async (route) => {
      closeBodies.push(JSON.parse(route.request().postData() || '{}'));
      await reply(route, 200, { mode: 'all', days: null, closed: ['s1'], skipped: [], failed: [] });
    });

    await opener(page).click();
    await expect.poll(() => previewBodies.length).toBeGreaterThan(0);
    /* nothing saved → the default 0 is already mode all */
    expect(previewBodies[previewBodies.length - 1]).toEqual({ mode: 'all' });

    await page.locator('#session-cleanup-days').fill('7');
    await expect.poll(() => previewBodies.length).toBeGreaterThan(1);
    expect(previewBodies[previewBodies.length - 1]).toEqual({ days: 7 });
    await expect(page.locator('#session-cleanup-age-hint')).toBeHidden();

    /* back to 0: mode all again, and the hint explains the 0 */
    await page.locator('#session-cleanup-days').fill('0');
    await expect.poll(() => previewBodies.length).toBeGreaterThan(2);
    const allBody = previewBodies[previewBodies.length - 1];
    expect(allBody).toEqual({ mode: 'all' });
    expect('days' in allBody).toBe(false);
    await expect(page.locator('#session-cleanup-threshold')).toBeVisible();
    await expect(page.locator('#session-cleanup-age-hint')).toHaveText('0 = any age');
    await expect(page.locator('#session-cleanup-age-hint')).toBeVisible();

    const first = page.locator('input[data-session-cleanup-select="s1"]');
    await expect(first).not.toBeChecked();
    await first.check();
    await expect(page.locator('#session-cleanup-confirm')).toBeEnabled();
    await expect(page.locator('#session-cleanup-confirm')).toHaveText('Close 1 session');
    await expect(page.locator('#session-cleanup-selected')).toHaveText('1 selected');

    await page.locator('#session-cleanup-refresh').click();
    await expect.poll(() => previewBodies.length).toBeGreaterThan(3);
    await expect(page.locator('input[data-session-cleanup-select="s1"]')).not.toBeChecked();
    await expect(page.locator('#session-cleanup-confirm')).toBeDisabled();

    const bodiesBeforeTyping = previewBodies.length;
    await page.locator('#session-cleanup-search').fill('zero');
    await expect(page.locator('[data-session-row]')).toHaveCount(1);
    await expect(page.locator('#session-cleanup-list')).toContainText('zero day old');
    await expect(page.locator('#session-cleanup-selected')).toHaveText('0 selected');
    expect(previewBodies.length).toBe(bodiesBeforeTyping);
    expect(previewBodies.at(-1)).toEqual({ mode: 'all' });
    await page.locator('input[data-session-cleanup-select="s1"]').check();
    await page.locator('#session-cleanup-confirm').click();
    await expect.poll(() => closeBodies.length).toBe(1);
    expect(closeBodies[0].mode).toBe('all');
    expect('days' in closeBodies[0]).toBe(false);
    expect('query' in closeBodies[0]).toBe(false);
    expect(closeBodies[0].selections).toEqual([{ id: 's1', atMs: expect.any(Number) }]);
  });

  test('metadata rows render agent, machine, branch and counts literally', async ({ page }, testInfo) => {
    const withPresentation = (row, presentation) => {
      row.presentation = presentation;
      return row;
    };

    const rows = [
      withPresentation(candidate('a1', 'codex work', 30, 'local'), {
        agentType: 'codex',
        machine: { id: 'm1', name: 'Studio' },
        workspace: {
          state: 'known',
          freshness: 'fresh',
          matching: true,
          branch: { ref: 'refs/heads/main', display: 'main', label: 'last observed 2 minutes ago' },
          trackedDirtyPaths: 3,
          comparison: { kind: 'patches', count: 2, baseRef: 'main' },
          collectedAt: '2026-11-06T10:00:00Z',
          untrackedState: 'none'
        }
      }),
      withPresentation(candidate('a2', 'claude work', 30, 'local'), {
        agentType: 'claude',
        machine: { id: 'm1', name: 'Studio' },
        workspace: {
          state: 'known',
          freshness: 'fresh',
          matching: true,
          branch: { ref: 'refs/heads/main', display: 'main', label: '' },
          trackedDirtyPaths: 0,
          comparison: { kind: 'none', baseRef: 'main' },
          collectedAt: '2026-11-06T10:00:00Z',
          untrackedState: 'none'
        }
      }),
      withPresentation(candidate('a3', 'dsh work', 30, 'local'), {
        agentType: 'dsh',
        machine: { id: null, name: 'Box A' },
        workspace: {
          state: 'known',
          freshness: 'fresh',
          matching: true,
          branch: { ref: 'refs/heads/main', display: 'main', label: '' },
          trackedDirtyPaths: null,
          comparison: { kind: 'patches', count: 2, baseRef: 'main' },
          collectedAt: '2026-11-06T10:00:00Z',
          untrackedState: 'unknown'
        }
      }),
      withPresentation(candidate('a4', 'shell work', 30, 'local'), {
        agentType: 'shell',
        machine: { id: 'm3', name: '<img src=x onerror=alert(1)>' },
        workspace: {
          state: 'known',
          freshness: 'stale',
          matching: true,
          branch: { ref: 'refs/heads/main', display: '<img src=y onerror=alert(2)>', label: '' },
          trackedDirtyPaths: 9,
          comparison: { kind: 'patches', count: 4, baseRef: 'main' },
          collectedAt: '2026-11-06T10:00:00Z',
          untrackedState: 'none'
        }
      }),
      withPresentation(candidate('a5', 'comparison unknown', 30, 'local'), {
        agentType: 'codex',
        machine: { id: 'm1', name: 'Studio' },
        workspace: {
          state: 'known',
          freshness: 'fresh',
          matching: true,
          branch: { ref: 'refs/heads/main', display: 'main', label: '' },
          trackedDirtyPaths: 3,
          comparison: { kind: 'unknown' },
          collectedAt: '2026-11-06T10:00:00Z',
          untrackedState: 'none'
        }
      }),
      candidate('a6', 'no metadata', 30, 'local')
    ];

    await page.route('**' + PREVIEW, async (route) => replyFor(route, rows));
    await opener(page).click();
    await expect(page.locator('[data-session-row]')).toHaveCount(6);

    await expect(page.locator('[data-session-row="a1"] .session-cleanup-row-agent')).toHaveText('Codex');
    await expect(page.locator('[data-session-row="a2"] .session-cleanup-row-agent')).toHaveText('Claude Code');
    await expect(page.locator('[data-session-row="a3"] .session-cleanup-row-agent')).toHaveText('DeepSeek Harness');
    await expect(page.locator('[data-session-row="a4"] .session-cleanup-row-agent')).toHaveText('Shell');
    await expect(page.locator('[data-session-row="a6"] .session-cleanup-row-agent')).toHaveText('Unknown agent');

    await expect(page.locator('[data-session-row="a1"] .machine-chip')).toHaveText('Studio');
    await expect(page.locator('[data-session-row="a3"] .machine-chip')).toHaveText('Box A');
    await expect(page.locator('[data-session-row="a6"] .machine-chip')).toHaveText('This computer');
    await expect(page.locator('[data-session-row="a1"] .session-cleanup-row-branch')).toHaveText('main');

    await expect(page.locator('[data-session-row="a1"] .session-cleanup-row-badge')).toHaveText(['✎3', '↑2']);
    await expect(page.locator('[data-session-row="a2"] .session-cleanup-row-badge')).toHaveText(['✎0', '↑0']);
    await expect(page.locator('[data-session-row="a3"] .session-cleanup-row-badge')).toHaveText('↑2');
    await expect(page.locator('[data-session-row="a3"] .session-cleanup-row-git')).toHaveText('Tracked changes unknown');
    await expect(page.locator('[data-session-row="a5"] .session-cleanup-row-badge')).toHaveText('✎3');
    await expect(page.locator('[data-session-row="a5"] .session-cleanup-row-git')).toHaveText('Comparison unknown');

    await expect(page.locator('[data-session-row="a4"] .session-cleanup-row-badge')).toHaveCount(0);
    await expect(page.locator('[data-session-row="a4"] .session-cleanup-row-git')).toHaveText('Git status unavailable');
    await expect(page.locator('[data-session-row="a6"] .session-cleanup-row-git')).toHaveText('Git status unavailable');
    expect(await page.locator('[data-session-row="a4"]').innerText()).toContain('<img src=y');
    await expect(page.locator('.session-cleanup-list img')).toHaveCount(0);

    await page.screenshot({ path: testInfo.outputPath('session-cleanup-desktop.png') });
    await page.setViewportSize({ width: 320, height: 720 });
    const footer = await page.locator('.session-cleanup-foot').boundingBox();
    expect(footer.x).toBeGreaterThanOrEqual(0);
    expect(footer.x + footer.width).toBeLessThanOrEqual(320);
    const wrap = await page.locator('[data-session-row="a1"]').boundingBox();
    expect(wrap.width).toBeLessThanOrEqual(320);
    await page.screenshot({ path: testInfo.outputPath('session-cleanup-320.png') });
  });

  test('All mode reaches the real preview endpoint', async ({ page }) => {
    /* Preview requests are listened for from the very first one: the opener's own preview
       is the causal barrier below, so no sleep is needed to "let things settle". */
    const previewRequests = [];
    page.on('request', request => { if (request.url().includes(PREVIEW)) previewRequests.push(request.postDataJSON()); });
    const openingPreview = page.waitForResponse(response => response.url().includes(PREVIEW));
    await opener(page).click();
    await openingPreview;
    const result = await page.evaluate(async (previewPath) => {
      const response = await fetch(previewPath, {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ mode: 'all' })
      });
      return { status: response.status, payload: await response.json() };
    }, PREVIEW);

    expect(result.status).toBe(200);
    expect(result.payload.mode).toBe('all');
    expect(result.payload.days).toBeNull();
    expect(result.payload.scope).toBe('local');
    expect(Array.isArray(result.payload.candidates)).toBe(true);
    /* The real endpoint carries the kept inventory and its reasons. */
    expect(Array.isArray(result.payload.kept)).toBe(true);
    for (const row of result.payload.kept) {
      expect(typeof row.id).toBe('string');
      expect(['recent', 'protected', 'unreadable']).toContain(row.reason);
    }
    expect(typeof result.payload.keptTruncated).toBe('boolean');
    const bounds = await page.evaluate(async previewPath => Promise.all([256, 257].map(async length => {
      const res = await fetch(previewPath, { method: 'POST', credentials: 'same-origin', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ query: 'x'.repeat(length) }) });
      return { status: res.status, payload: await res.json() };
    })), PREVIEW);
    expect(bounds[0].status).toBe(200);
    expect(bounds[1].status).toBe(400);
    expect(bounds[1].payload.error).toBe('invalid_request');

    /* The dialog never asks the real server to search. Typing narrows the
       rows already fetched; the one request that follows is the dialog's own refresh,
       awaited here as a causal barrier, and it carries no query field. Exactly one
       request — a search-shaped request of its own would make it two. */
    const before = previewRequests.length;
    await page.locator('#session-cleanup-search').fill('no-such-session');
    await expect(page.locator('#session-cleanup-message')).toHaveText('No sessions match your search.');
    await expect(page.locator('[data-session-row]')).toHaveCount(0);
    const refreshPreview = page.waitForResponse(response => response.url().includes(PREVIEW));
    await page.locator('#session-cleanup-refresh').click();
    await refreshPreview;
    expect(previewRequests.length).toBe(before + 1);
    expect('query' in previewRequests[before]).toBe(false);

  });

  test('0 is ephemeral and a saved numeric preference survives close and reopen', async ({ page }) => {
    const previewBodies = [];
    const waiters = [];
    const nextRequest = (match) => new Promise((resolve) => { waiters.push({ match, resolve }); });
    const fireRequest = (payload) => {
      for (let i = waiters.length - 1; i >= 0; i--) {
        if (waiters[i].match(payload)) waiters.splice(i, 1)[0].resolve(payload);
      }
    };

    await page.route('**' + PREVIEW, async (route) => {
      const payload = JSON.parse(route.request().postData() || '{}');
      previewBodies.push(payload);
      fireRequest(payload);
      if (payload.mode === 'all') {
        await reply(route, 200, Object.assign({}, body(21, [candidate('s1', 'three week old', 21, 'none')]), { mode: 'all', days: null }));
        return;
      }
      await reply(route, 200, body(payload.days, [candidate('s1', 'three week old', 21, 'none')]));
    });

    await opener(page).click();
    const customSeen = nextRequest((payload) => payload.days === 21);
    await page.locator('#session-cleanup-days').fill('21');
    await customSeen;
    expect(previewBodies[previewBodies.length - 1]).toEqual({ days: 21 });
    await expect(page.locator('[data-session-row]')).toHaveCount(1);

    const savedNumeric = await page.evaluate(() => window.localStorage.getItem('ctm.sessionCleanup.days'));
    expect(savedNumeric).toBe('21');

    const allSeen = nextRequest((payload) => payload.mode === 'all');
    await page.locator('#session-cleanup-days').fill('0');
    await allSeen;
    expect(previewBodies[previewBodies.length - 1]).toEqual({ mode: 'all' });
    await expect(page.locator('#session-cleanup-threshold')).toBeVisible();
    await expect(page.locator('#session-cleanup-age-hint')).toHaveText('0 = any age');
    await expect(page.locator('#session-cleanup-age-hint')).toBeVisible();

    const storedAfterAll = await page.evaluate(() => window.localStorage.getItem('ctm.sessionCleanup.days'));
    expect(storedAfterAll).toBe(savedNumeric);

    await page.locator('#session-cleanup-cancel').click();
    await expect(page.locator('#session-cleanup-dialog')).toBeHidden();

    /* The saved non-zero preference is restored on open and drives the preview; wait
       for that request, so the body assertion can never read the previous one. */
    const restored = nextRequest((payload) => payload.days === 21);
    await opener(page).click();
    await expect(page.locator('#session-cleanup-days')).toHaveValue('21');
    await expect(page.locator('#session-cleanup-age-hint')).toBeHidden();
    await restored;
    expect(previewBodies[previewBodies.length - 1]).toEqual({ days: 21 });
    await expect(page.locator('[data-session-row]')).toHaveCount(1);
  });

  test('a truncated preview labels the select-all control and closes only the shown sessions', async ({ page }) => {
    const rows = [];
    for (let i = 0; i < 200; i++) rows.push(candidate('s' + i, 'inactive session ' + i, 30, 'none'));
    const closeBodies = [];
    let closeSeen = null;
    const closeArrived = new Promise((resolve) => { closeSeen = resolve; });

    await page.route('**' + PREVIEW, async (route) => {
      await replyFor(route, rows, { total: 201, truncated: true });
    });
    await page.route('**' + CLOSE, async (route) => {
      closeBodies.push(JSON.parse(route.request().postData() || '{}'));
      closeSeen();
      await reply(route, 200, { mode: 'all', days: null, closed: rows.map(row => row.id), skipped: [], failed: [] });
    });

    await opener(page).click();
    await expect(page.locator('[data-session-row]')).toHaveCount(200);
    await expect(page.locator('#session-cleanup-select-all-text')).toHaveText('Select shown');

    await page.locator('#session-cleanup-select-all').check();
    await expect(page.locator('#session-cleanup-selected')).toHaveText('200 selected');
    await expect(page.locator('#session-cleanup-confirm')).toHaveText('Close 200 sessions');
    await expect(page.locator('#session-cleanup-confirm')).toBeEnabled();

    await page.locator('#session-cleanup-confirm').click();
    await closeArrived;
    expect(closeBodies).toHaveLength(1);
    expect(closeBodies[0].selections).toHaveLength(200);
    expect(closeBodies[0].selections.map(row => row.id).sort()).toEqual(rows.map(row => row.id).sort());
    for (let i = 0; i < closeBodies[0].selections.length; i++) {
      expect(typeof closeBodies[0].selections[i].atMs).toBe('number');
    }
  });

  test('a server that ignores all mode reports an error and blocks closing', async ({ page }) => {
    const previewBodies = [];
    const closeBodies = [];
    const waiters = [];
    const nextRequest = (match) => new Promise((resolve) => { waiters.push({ match, resolve }); });
    const fireRequest = (payload) => {
      for (let i = waiters.length - 1; i >= 0; i--) {
        if (waiters[i].match(payload)) waiters.splice(i, 1)[0].resolve(payload);
      }
    };

    await page.route('**' + PREVIEW, async (route) => {
      const payload = JSON.parse(route.request().postData() || '{}');
      previewBodies.push(payload);
      fireRequest(payload);
      /* A server that ignores all mode: it answers an age cut whatever it was asked. */
      await reply(route, 200, body(14, [candidate('s1', 'old session', 40, 'none')]));
    });
    await page.route('**' + CLOSE, async (route) => {
      closeBodies.push(JSON.parse(route.request().postData() || '{}'));
      await reply(route, 200, { mode: 'all', days: null, closed: [], skipped: [], failed: [] });
    });

    await opener(page).click();
    /* the default is already mode all, so this first reply is the ignored one … */
    await expect(page.locator('#session-cleanup-message')).toHaveText('Could not load inactive sessions. Refresh the preview to try again.');
    await expect(page.locator('[data-session-row]')).toHaveCount(0);
    expect(previewBodies[previewBodies.length - 1]).toEqual({ mode: 'all' });

    /* … and a typed age cut still reports the mismatch the same way */
    const daysSeen = nextRequest((payload) => payload.days === 7);
    await page.locator('#session-cleanup-days').fill('7');
    await daysSeen;
    await expect(page.locator('#session-cleanup-message')).toHaveText('Could not load inactive sessions. Refresh the preview to try again.');
    expect(previewBodies[previewBodies.length - 1]).toEqual({ days: 7 });

    await expect(page.locator('#session-cleanup-message')).toHaveText('Could not load inactive sessions. Refresh the preview to try again.');
    await expect(page.locator('[data-session-row]')).toHaveCount(0);
    await expect(page.locator('#session-cleanup-confirm')).toBeDisabled();
    await expect(page.locator('#session-cleanup-select-all')).toBeDisabled();
    await page.evaluate(() => document.getElementById('session-cleanup-confirm').click());
    expect(closeBodies).toHaveLength(0);
  });

  test('malformed optional metadata keeps rows eligible and __proto__ ids survive the round trip', async ({ page }) => {
    const withPresentation = (row, presentation) => {
      row.presentation = presentation;
      return row;
    };

    const rows = [
      withPresentation(candidate('__proto__', 'proto row', 30, 'none'), {
        agentType: 'codex',
        machine: { id: null, name: 'Box A' },
        workspace: { state: 'known', freshness: 'fresh', matching: true, trackedDirtyPaths: 0, comparison: { kind: 'none' } }
      }),
      withPresentation(candidate('constructor', 'constructor row', 30, 'none'), {
        agentType: 42,
        machine: 'not-an-object',
        workspace: 'not-an-object'
      }),
      withPresentation(candidate('bad-types', 'bad type row', 30, 'none'), {
        agentType: 'claude',
        machine: { id: 'm1', name: 'Studio' },
        workspace: {
          state: 'known',
          freshness: 'fresh',
          matching: 'true',
          trackedDirtyPaths: 1.5,
          comparison: { kind: 'patch', count: 2 },
          collectedAt: 'not-a-timestamp',
          untrackedState: 7
        }
      }),
      withPresentation(candidate('plain', 'plain row', 30, 'none'), 'not-an-object'),
      candidate('no-metadata', 'no metadata row', 30, 'none')
    ];

    const closeBodies = [];
    let closeSeen = null;
    const closeArrived = new Promise((resolve) => { closeSeen = resolve; });

    await page.route('**' + PREVIEW, async (route) => {
      await replyFor(route, rows);
    });
    await page.route('**' + CLOSE, async (route) => {
      closeBodies.push(JSON.parse(route.request().postData() || '{}'));
      closeSeen();
      await reply(route, 200, { mode: 'all', days: null, closed: ['__proto__'], skipped: [], failed: [] });
    });

    await opener(page).click();
    await expect(page.locator('[data-session-row]')).toHaveCount(5);

    await expect(page.locator('[data-session-row="__proto__"] .session-cleanup-row-agent')).toHaveText('Codex');
    await expect(page.locator('[data-session-row="__proto__"] .machine-chip')).toHaveText('Box A');
    await expect(page.locator('[data-session-row="constructor"] .session-cleanup-row-agent')).toHaveText('Unknown agent');
    await expect(page.locator('[data-session-row="constructor"] .machine-chip')).toHaveText('This computer');
    await expect(page.locator('[data-session-row="constructor"] .session-cleanup-row-git')).toHaveText('Git status unavailable');
    await expect(page.locator('[data-session-row="bad-types"] .session-cleanup-row-git')).toHaveText('Git status unavailable');
    await expect(page.locator('[data-session-row="plain"] .session-cleanup-row-git')).toHaveText('Git status unavailable');
    await expect(page.locator('[data-session-row="no-metadata"] .session-cleanup-row-git')).toHaveText('Git status unavailable');
    await expect(page.locator('[data-session-row="bad-types"] .session-cleanup-row-badge')).toHaveCount(0);

    await page.locator('input[data-session-cleanup-select="__proto__"]').check();
    await expect(page.locator('#session-cleanup-selected')).toHaveText('1 selected');
    await expect(page.locator('#session-cleanup-confirm')).toHaveText('Close 1 session');
    await page.locator('#session-cleanup-confirm').click();
    await closeArrived;

    expect(closeBodies).toHaveLength(1);
    expect(closeBodies[0].selections).toHaveLength(1);
    expect(closeBodies[0].selections[0].id).toBe('__proto__');
    expect(typeof closeBodies[0].selections[0].atMs).toBe('number');
  });

  test('a late all-mode response is ignored after switching to 7 days', async ({ page }) => {
    const previewBodies = [];
    const waiters = [];
    const nextRequest = (match) => new Promise((resolve) => { waiters.push({ match, resolve }); });
    const fireRequest = (payload) => {
      for (let i = waiters.length - 1; i >= 0; i--) {
        if (waiters[i].match(payload)) waiters.splice(i, 1)[0].resolve(payload);
      }
    };
    let releaseAll = null;
    const allReleased = new Promise((resolve) => { releaseAll = resolve; });

    await page.route('**' + PREVIEW, async (route) => {
      const payload = JSON.parse(route.request().postData() || '{}');
      previewBodies.push(payload);
      fireRequest(payload);
      if (payload.mode === 'all') {
        await allReleased;
        await reply(route, 200, Object.assign({}, body(null, [candidate('stale-all', 'stale all row', 0, 'none')]), { mode: 'all', days: null }));
        return;
      }
      const rows = payload.days === 7
        ? [candidate('seven', 'seven day row', 7, 'none')]
        : [candidate('fourteen', 'fourteen day row', 14, 'none')];
      await reply(route, 200, body(payload.days, rows));
    });

    /* the dialog opens on 0 = any age, and that reply is held */
    const allSeen = nextRequest((payload) => payload.mode === 'all');
    await opener(page).click();
    await allSeen;
    await expect(page.locator('#session-cleanup-days')).toHaveValue('0');

    const sevenSeen = nextRequest((payload) => payload.days === 7);
    await page.locator('#session-cleanup-days').fill('7');
    await sevenSeen;
    await expect(page.locator('[data-session-row="seven"]')).toBeVisible();
    await expect(page.locator('[data-session-row="fourteen"]')).toHaveCount(0);
    await expect(page.locator('#session-cleanup-days')).toHaveValue('7');

    await page.locator('input[data-session-cleanup-select="seven"]').check();
    const staleResponse = page.waitForResponse(response => response.url().includes(PREVIEW) &&
      requestIsAll(response.request()));
    releaseAll();
    await (await staleResponse).finished();
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => resolve())));
    await expect(page.locator('#session-cleanup-selected')).toHaveText('1 selected');
    await expect(page.locator('[data-session-row="seven"]')).toBeVisible();
    await expect(page.locator('[data-session-row="stale-all"]')).toHaveCount(0);
    await expect(page.locator('#session-cleanup-select-all-text')).toHaveText('Select all');
    await expect(page.locator('#session-cleanup-message')).not.toContainText('inactive sessions');
    expect(previewBodies[previewBodies.length - 1]).toEqual({ days: 7 });
  });

});
