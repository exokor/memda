// @ts-check
'use strict';

const { test, expect } = require('@playwright/test');
const {
  getBaseURL,
  openCTM,
  createSession,
  waitForTerminalOutput,
  installRenderIsolation,
} = require('../helpers/terminal-helpers');

installRenderIsolation(test);

async function createMemdaSession(page, label = 'Memda session') {
  // Record arrival on a window flag instead of a Promise+setTimeout watchdog inside the
  // browser context; the deadline is enforced by Playwright's own waitForFunction timeout.
  await page.evaluate(({ label }) => {
    window.__memdaCreatedId = null;
    function onMessage(ev) {
      try {
        const msg = JSON.parse(ev.data);
        if (msg.type === 'created' && msg.sessionType === 'memda') {
          window._ctmState.ws.removeEventListener('message', onMessage);
          window.__memdaCreatedId = msg.id;
        }
      } catch {}
    }
    window._ctmState.ws.addEventListener('message', onMessage);
    window._ctmState.ws.send(JSON.stringify({
      type: 'create',
      cmd: 'memda',
      agentType: 'memda',
      label,
      cwd: '/tmp',
      cols: 120,
      rows: 30,
    }));
  }, { label });

  await page.waitForFunction(() => !!window.__memdaCreatedId);
  const sessionId = await page.evaluate(() => window.__memdaCreatedId);

  await page.waitForFunction((sid) => {
    const session = window._ctmState?.sessions?.get(sid);
    return !!(session && session.meta?.type === 'memda');
  }, sessionId);

  return sessionId;
}

test.describe('Sessions overview tab', () => {
  test('Overview shows integration reauth service alerts with shared actions', async ({ page }) => {
    test.setTimeout(60000);

    let reauthBody = null;
    await page.route('**/api/memda/provider/status**', async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ configured: true, anyAvailable: true, providers: [], setupAction: 'ready' }),
      });
    });
    await page.route('**/api/memda/alerts**', async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          alerts: [
            {
              id: 'gws:auth_expired:system:user@example.com',
              service: 'gws',
              type: 'auth_expired',
              message: 'Google account user@example.com needs reconnection.',
              action: 'gws_reauth',
              action_label: 'Reconnect',
              account_email: 'user@example.com',
              profile_id: 'system',
            },
            {
              id: 'slack:owner_identity_missing:1',
              service: 'slack',
              type: 'owner_identity_missing',
              message: 'Slack sync needs to know which Slack user is you.',
              action: 'repair_slack_owner',
              action_label: 'Fix automatically',
            },
          ],
        }),
      });
    });
    await page.route('**/api/memda/gws/accounts/reauth**', async (route) => {
      reauthBody = JSON.parse(route.request().postData() || '{}');
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ ok: true, flowId: 'test-flow' }),
      });
    });
    await page.route('**/api/memda/gws/accounts/poll/test-flow**', async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ ok: true, status: 'complete' }),
      });
    });

    await openCTM(page);
    const overviewTab = page.locator('#tabbar .sessions-overview-tab');
    if (await overviewTab.isVisible()) {
      await overviewTab.click();
    } else {
      await page.locator('#topbar-nav [data-nav="sessions"]').click();
    }

    const banner = page.locator('#standup-service-alerts');
    await expect(banner).toBeVisible();
    await expect(banner).toContainText('Integration Alerts');
    await expect(banner).toContainText('Google account user@example.com needs reconnection.');
    await expect(banner).toContainText('Slack sync needs to know which Slack user is you.');
    await expect(banner).not.toContainText('A Memda update is available.');

    await banner.getByRole('button', { name: 'Reconnect' }).click();
    await expect.poll(() => reauthBody).toEqual({ email: 'user@example.com', profileId: 'system' });
  });

  test('Overview is pinned inside Sessions and returns to the active session', async ({ page }) => {
    test.setTimeout(90000);
    await openCTM(page);

    const sessionId = await createSession(page, 'node', ['-e',
      'process.stdout.write("COMMAND_NAV_READY\\n"); setInterval(()=>{}, 60000)']);
    await waitForTerminalOutput(page, 'COMMAND_NAV_READY', { sessionId });

    await expect(page.locator('#topbar-nav [data-nav="command"]')).toHaveCount(0);
    await expect(page.locator('#topbar-nav [data-nav="sessions"]')).toHaveClass(/active/);

    const overviewTab = page.locator('#tabbar .sessions-overview-tab');
    await expect(overviewTab).toBeVisible();
    await expect(overviewTab).toHaveText('Overview');
    await expect(overviewTab.locator('.close-tab')).toHaveCount(0);
    await expect.poll(() => overviewTab.evaluate(el => el.draggable)).toBe(false);

    await overviewTab.click();
    await expect(page.locator('#standup-dashboard')).toBeVisible();
    await expect(page.locator('#standup-dashboard .standup-title')).toHaveText('Session Overview');
    await expect(page.locator('#standup-dashboard .standup-heading')).not.toContainText('Standup');
    await expect(overviewTab).toHaveClass(/active/);
    await expect(page.locator('#topbar-nav [data-nav="sessions"]')).toHaveClass(/active/);
    await expect.poll(() => page.evaluate(() => location.hash)).toBe('');

    await page.locator('#topbar-nav [data-nav="sessions"]').click();
    await expect.poll(() => page.evaluate(() => window._ctmState.activeTab)).toBe(sessionId);
    await expect(page.locator(`[id="term-${sessionId}"]`)).toHaveClass(/active/);
    await expect(page.locator('#topbar-nav [data-nav="sessions"]')).toHaveClass(/active/);
  });

  test('dropping a session tab on Overview moves it to the first movable tab slot', async ({ page }) => {
    await openCTM(page);

    await createSession(page, 'node', ['-e', 'setInterval(()=>{},60000)']);
    await createSession(page, 'node', ['-e', 'setInterval(()=>{},60000)']);
    await expect(page.locator('#tabbar .sessions-overview-tab')).toBeVisible();
    // renderTabs is debounced; wait for the session tabs to exist in the DOM before dragging.
    await expect(page.locator('#tabbar .tab[data-session-id]:not(.sessions-overview-tab)')).toHaveCount(2);

    const result = await page.evaluate(() => {
      const before = window._ctmState.tabOrder.filter(id => window._ctmState.sessions.has(id));
      if (before.length < 2) return { error: 'expected at least two session tabs' };
      const sourceId = before[before.length - 1];
      const source = document.querySelector(`#tabbar .tab[data-session-id="${sourceId}"]`);
      const overview = document.querySelector('#tabbar .sessions-overview-tab');
      if (!source || !overview) {
        return {
          error: 'missing tabs',
          tabbarHtmlLength: document.querySelector('#tabbar')?.innerHTML.length,
          tabCount: document.querySelectorAll('#tabbar .tab').length,
          sessions: window._ctmState.sessions.size,
          before,
        };
      }

      const dataTransfer = new DataTransfer();
      source.dispatchEvent(new DragEvent('dragstart', {
        bubbles: true,
        cancelable: true,
        dataTransfer,
      }));
      overview.dispatchEvent(new DragEvent('dragover', {
        bubbles: true,
        cancelable: true,
        dataTransfer,
      }));
      overview.dispatchEvent(new DragEvent('drop', {
        bubbles: true,
        cancelable: true,
        dataTransfer,
      }));
      source.dispatchEvent(new DragEvent('dragend', {
        bubbles: true,
        cancelable: true,
        dataTransfer,
      }));

      return {
        before,
        order: window._ctmState.tabOrder.slice(),
        sourceId,
      };
    });

    expect(result.error, JSON.stringify(result)).toBeUndefined();
    expect(result.order[0]).toBe(result.sourceId);
    await expect.poll(() => page.evaluate(() => {
      return Array.from(document.querySelectorAll('#tabbar .tab'))
        .map(tab => tab.getAttribute('data-session-id'))
        .slice(0, 2);
    })).toEqual(['__sessions_overview__', result.sourceId]);
  });

  test('#command links open the pinned Sessions overview alias', async ({ page }) => {
    // /index.html, not bare `/`: the latter 302s to #setup (lib/api/static.js:39) and drops the hash.
    await page.goto(`${getBaseURL()}/index.html#command`);
    await page.waitForFunction(() => {
      return window._ctmState && window._ctmState.ws && window._ctmState.ws.readyState === 1;
    });

    await expect(page.locator('#standup-dashboard')).toBeVisible();
    await expect(page.locator('#tabbar .sessions-overview-tab')).toHaveClass(/active/);
    await expect(page.locator('#topbar-nav [data-nav="sessions"]')).toHaveClass(/active/);
    await expect(page.locator('#topbar-nav [data-nav="command"]')).toHaveCount(0);
  });

  test('idle Memda chats do not show as needs-user overview alerts', async ({ page }) => {
    await openCTM(page);
    const sessionId = await createMemdaSession(page);

    await page.locator('#tabbar .sessions-overview-tab').click();
    await expect(page.locator('#standup-dashboard')).toBeVisible();
    await page.click('[data-standup-action="refresh"]');

    await expect.poll(async () => page.evaluate((sid) => {
      const cards = Array.from(document.querySelectorAll('.standup-card'));
      for (const card of cards) {
        const button = card.querySelector(`[data-session-id="${sid}"]`);
        if (!button) continue;
        return {
          lane: card.closest('.standup-lane')?.dataset.lane || '',
          status: card.querySelector('.standup-badge')?.textContent.trim() || '',
          action: card.querySelector('.standup-card-text strong')?.textContent.trim() || '',
          attention: document.querySelector('#standup-attention')?.classList.contains('active') || false,
          attentionText: document.querySelector('#standup-attention')?.textContent || '',
        };
      }
      return null;
    }, sessionId)).toEqual({
      lane: 'continue_later',
      status: 'idle',
      action: 'Continue',
      attention: false,
      attentionText: '',
    });

    await expect(page.locator('#standup-attention')).not.toHaveClass(/active/);
    await expect(page.getByText('Respond: Memda session')).toHaveCount(0);
  });

  test('overview card actions show dismiss only for Needs You cards', async ({ page }) => {
    const data = {
      generatedAt: new Date().toISOString(),
      counts: { total: 3, needs_user: 1, ready_review: 1, running: 1, continue_later: 0 },
      sessions: [],
      lanes: [
        {
          id: 'needs_user',
          title: 'Needs You',
          sessions: [{
            id: 'needs-user-session',
            title: 'bad - mcp',
            agent: 'codex',
            model: 'gpt-5.5',
            branch: 'main',
            status: 'idle',
            lane: 'needs_user',
            actionKind: 'investigate',
            actionLabel: 'Inspect',
            recommendation: 'Failure or blocker language appeared in the latest session context.',
            capabilities: { review: true },
            evidence: ['possible blocker'],
          }],
        },
        {
          id: 'ready_review',
          title: 'Ready Review',
          sessions: [{
            id: 'review-session',
            title: 'ready work',
            agent: 'codex',
            status: 'idle',
            lane: 'ready_review',
            actionKind: 'review',
            actionLabel: 'Review',
            recommendation: 'Review the session output.',
            capabilities: { review: true },
            evidence: [],
          }],
        },
        {
          id: 'running',
          title: 'Running',
          sessions: [{
            id: 'running-session',
            title: 'running work',
            agent: 'codex',
            status: 'running',
            lane: 'running',
            actionKind: 'watch',
            actionLabel: 'Open',
            recommendation: 'Work is still running.',
            capabilities: { review: true },
            evidence: ['running'],
          }],
        },
      ],
    };
    // Cause: the page's own standup load finishes after an injected render and overwrites it; serve the payload from the API and open the Overview.
    await page.route('**/api/sessions/standup**', route => route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify(data),
    }));
    await openCTM(page);
    await page.locator('#tabbar .sessions-overview-tab').click();
    await expect(page.locator('#standup-dashboard')).toBeVisible();

    await expect.poll(() => page.evaluate(() => {
      const cards = {};
      for (const card of document.querySelectorAll('.standup-card')) {
        const title = card.querySelector('.standup-card-title')?.textContent.trim();
        cards[title] = Array.from(card.querySelectorAll('.standup-card-actions button')).map(btn => btn.textContent.trim());
      }
      return cards;
    })).toEqual(expect.objectContaining({
      'bad - mcp': ['Open', 'Review', 'Dismiss'],
    }));

    const finalActionTexts = await page.evaluate(() => {
      const cards = {};
      for (const card of document.querySelectorAll('.standup-card')) {
        const title = card.querySelector('.standup-card-title')?.textContent.trim();
        cards[title] = Array.from(card.querySelectorAll('.standup-card-actions button')).map(btn => btn.textContent.trim());
      }
      return cards;
    });
    expect(finalActionTexts['bad - mcp']).toEqual(['Open', 'Review', 'Dismiss']);
    expect(finalActionTexts['ready work']).toEqual(['Open', 'Review']);
    expect(finalActionTexts['running work']).toEqual(['Open', 'Review']);
  });

  test('overview orders counts and lanes by operator workflow', async ({ page }) => {
    const makeLane = (id, title) => ({
      id,
      title,
      sessions: [{
        id: `${id}-session`,
        title,
        agent: 'codex',
        status: id === 'running' ? 'running' : 'idle',
        lane: id,
        actionKind: id === 'ready_review' ? 'review' : id === 'needs_user' ? 'needs_input' : id === 'running' ? 'watch' : 'resume',
        actionLabel: id === 'ready_review' ? 'Review' : id === 'needs_user' ? 'Respond' : id === 'running' ? 'Open' : 'Resume',
        recommendation: `${title} recommendation.`,
        capabilities: { review: true },
        evidence: [],
      }],
    });
    const data = {
      generatedAt: new Date().toISOString(),
      counts: { total: 4, needs_user: 1, ready_review: 1, running: 1, continue_later: 1 },
      sessions: [],
      lanes: [
        makeLane('needs_user', 'Needs You'),
        makeLane('continue_later', 'Ready'),
        makeLane('ready_review', 'Ready Review'),
        makeLane('running', 'Running'),
      ],
    };
    // Cause: the page's own standup load finishes after an injected render and overwrites it; serve the payload from the API and open the Overview.
    await page.route('**/api/sessions/standup**', route => route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify(data),
    }));
    await openCTM(page);
    await page.locator('#tabbar .sessions-overview-tab').click();
    await expect(page.locator('#standup-dashboard')).toBeVisible();

    const countLabels = await page.locator('#standup-counts .standup-count').evaluateAll(nodes => nodes.map((node) => {
      const strong = node.querySelector('strong');
      return (node.textContent || '').replace(strong ? strong.textContent || '' : '', '').trim();
    }));
    expect(countLabels).toEqual(['Total', 'Running', 'Ready Review', 'Needs You', 'Ready']);

    const laneTitles = await page.locator('.standup-lane-title').evaluateAll(nodes => nodes.map(node => (node.textContent || '').trim()));
    expect(laneTitles).toEqual(['Running', 'Ready Review', 'Needs You', 'Ready']);
  });

  test('overview cards render goal and progress as separate rows', async ({ page }) => {
    await openCTM(page);

    // Cause: setup redirect -> Overview fetch overwrite; serve the payload from the API and open the Overview.
    await page.route('**/api/sessions/standup**', route => route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        generatedAt: new Date().toISOString(),
        counts: { total: 1, needs_user: 0, ready_review: 0, running: 1, continue_later: 0 },
        sessions: [],
        lanes: [{
          id: 'running',
          title: 'Running',
          sessions: [{
            id: 'overview-signal-session',
            title: 'session ui',
            agent: 'codex',
            model: 'gpt-5.5',
            branch: 'codex-evaluation',
            status: 'running',
            lane: 'running',
            actionKind: 'watch',
            actionLabel: 'Open',
            recommendation: 'Work is still running; no operator action is needed yet.',
            goal: 'Summarize current task: Implement overview cards that show the user goal.',
            goalSource: 'latest-prompt',
            goalFreshness: 'updating',
            progressSummary: 'Backend fields are committed; UI rendering is being verified.',
            progressSource: 'assistant-events',
            progressPhase: 'verifying',
            capabilities: { review: true },
            evidence: ['running', 'phase verifying'],
          }],
        }],
      }),
    }));
    await page.locator('#tabbar .sessions-overview-tab').click();
    await expect(page.locator('#standup-dashboard')).toBeVisible();

    const card = page.locator('.standup-card', { hasText: 'session ui' });
    await expect(card.locator('[data-standup-line="goal"] .standup-card-line-text')).toHaveText('Implement overview cards that show the user goal.');
    await expect(card.locator('[data-standup-line="progress"] .standup-card-line-text')).toHaveText('Backend fields are committed; UI rendering is being verified.');
    await expect(card.locator('.standup-card-recommendation')).toContainText('Open Work is still running');

    const order = await card.evaluate((el) => {
      const text = el.textContent || '';
      return {
        goal: text.indexOf('Goal'),
        progress: text.indexOf('Progress'),
        action: text.indexOf('Open Work is still running'),
      };
    });
    expect(order.goal).toBeGreaterThanOrEqual(0);
    expect(order.progress).toBeGreaterThan(order.goal);
    expect(order.action).toBeGreaterThan(order.progress);
  });

  test('overview refreshes summary fields on stream events without dropping in-flight refreshes', async ({ page }) => {
    await openCTM(page);
    await page.locator('#tabbar .sessions-overview-tab').click();
    await expect(page.locator('#standup-dashboard')).toBeVisible();
    await page.waitForFunction(() => !window._ctmState?.standup?.loading, null);

    await page.evaluate(() => {
      const oldData = {
        generatedAt: new Date(Date.now() - 60_000).toISOString(),
        counts: { total: 1, needs_user: 0, ready_review: 0, running: 1, continue_later: 0 },
        sessions: [],
        lanes: [{
          id: 'running',
          title: 'Running',
          sessions: [{
            id: 'overview-refresh-session',
            title: 'overview refresh',
            agent: 'codex',
            model: 'gpt-5.5',
            status: 'running',
            lane: 'running',
            actionKind: 'watch',
            actionLabel: 'Open',
            recommendation: 'Work is still running; no operator action is needed yet.',
            goal: 'Old prompt goal from the stale snapshot.',
            progressSummary: 'Old progress from the stale snapshot.',
            evidence: ['running'],
          }],
        }],
      };
      const newData = {
        generatedAt: new Date().toISOString(),
        counts: { total: 1, needs_user: 0, ready_review: 0, running: 1, continue_later: 0 },
        sessions: [],
        lanes: [{
          id: 'running',
          title: 'Running',
          sessions: [{
            id: 'overview-refresh-session',
            title: 'overview refresh',
            agent: 'codex',
            model: 'gpt-5.5',
            status: 'running',
            lane: 'running',
            actionKind: 'watch',
            actionLabel: 'Open',
            recommendation: 'Work is still running; no operator action is needed yet.',
            goal: 'New prompt goal from durable conversation.',
            progressSummary: 'New assistant progress from durable conversation.',
            evidence: ['running', 'prompt: New prompt goal'],
          }],
        }],
      };

      window.renderStandupDashboard(oldData);
      window.__standupRefreshFetchCalls = 0;
      const originalFetch = window.fetch.bind(window);
      window.fetch = async (url, opts) => {
        if (String(url).includes('/api/sessions/standup')) {
          window.__standupRefreshFetchCalls += 1;
          const call = window.__standupRefreshFetchCalls;
          return new Response(JSON.stringify(call === 1 ? oldData : newData), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        return originalFetch(url, opts);
      };

      window.loadStandupDashboard({ silent: true, reason: 'test-initial' });
      // Deterministic interleaving, no sleep: loadStandupDashboard sets state.standup.loading
      // before it reaches its first await, so a stream event dispatched in this same synchronous
      // block provably arrives while the first refresh is still in flight -- exactly the state
      // this case is about. The refresh it asks for is not dropped; the poll below waits for the
      // follow-up fetch it produces.
      window.__standupLoadingAtStreamEvent = window._ctmState.standup.loading === true;
      window.handleStreamMessage({
        type: 'stream-event',
        eventType: 'user',
        sessionId: 'agent-overview-refresh',
        ctmSessionId: 'overview-refresh-session',
        data: { type: 'user', text: 'New prompt goal from durable conversation.' },
      });
    });

    expect(await page.evaluate(() => window.__standupLoadingAtStreamEvent)).toBe(true);
    await expect.poll(() => page.evaluate(() => window.__standupRefreshFetchCalls || 0)).toBeGreaterThanOrEqual(2);
    const card = page.locator('.standup-card', { hasText: 'overview refresh' });
    await expect(card.locator('[data-standup-line="goal"] .standup-card-line-text')).toHaveText('New prompt goal from durable conversation.');
    await expect(card.locator('[data-standup-line="progress"] .standup-card-line-text')).toHaveText('New assistant progress from durable conversation.');
  });

  test('overview restores cached cards immediately and refreshes incrementally', async ({ page }) => {
    const cachedSnapshot = {
      generatedAt: new Date(Date.now() - 120_000).toISOString(),
      revision: 'rev-cached',
      counts: { total: 1, needs_user: 0, ready_review: 0, running: 1, continue_later: 0 },
      lanes: [{ id: 'running', title: 'Running', sessions: [] }],
      sessions: [{
        id: 'cached-overview-session',
        title: 'cached overview',
        agent: 'codex',
        model: 'gpt-5.5',
        status: 'running',
        lane: 'running',
        actionKind: 'watch',
        actionLabel: 'Open',
        recommendation: 'Cached recommendation.',
        goal: 'Cached goal renders before the network returns.',
        progressSummary: 'Cached progress.',
        evidence: ['cached'],
      }],
    };
    await page.addInitScript((snapshot) => {
      window.localStorage.setItem('ctm.standup.dashboardSnapshot.v1', JSON.stringify({
        updatedAt: Date.now(),
        revision: snapshot.revision,
        snapshot,
      }));
    }, cachedSnapshot);

    const urls = [];
    let releaseStandupResponse;
    const standupResponseRelease = new Promise(resolve => { releaseStandupResponse = resolve; });
    await page.route('**/api/sessions/standup**', async (route) => {
      urls.push(route.request().url());
      await standupResponseRelease;
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          generatedAt: new Date().toISOString(),
          revision: 'rev-fresh',
          incremental: true,
          unchanged: false,
          stale: false,
          refreshing: false,
          counts: { total: 1, needs_user: 0, ready_review: 0, running: 1, continue_later: 0 },
          lanes: [{ id: 'running', title: 'Running', count: 1 }],
          sessionOrder: ['cached-overview-session'],
          removedSessionIds: [],
          sessions: [{
            id: 'cached-overview-session',
            title: 'cached overview',
            agent: 'codex',
            model: 'gpt-5.5',
            status: 'running',
            lane: 'running',
            actionKind: 'watch',
            actionLabel: 'Open',
            recommendation: 'Fresh recommendation.',
            goal: 'Cached goal renders before the network returns.',
            progressSummary: 'Fresh progress after incremental refresh.',
            evidence: ['running'],
          }],
        }),
      });
    });

    await openCTM(page);
    await page.locator('#tabbar .sessions-overview-tab').click();

    const card = page.locator('.standup-card', { hasText: 'cached overview' });
    await expect(card.locator('[data-standup-line="progress"] .standup-card-line-text')).toHaveText('Cached progress.');
    await expect.poll(() => urls[0] || '').toContain('since=rev-cached');
    releaseStandupResponse();
    await expect(card.locator('[data-standup-line="progress"] .standup-card-line-text')).toHaveText('Fresh progress after incremental refresh.');
  });

  test('overview cards show a scannable provider badge', async ({ page }) => {
    const standupData = {
      generatedAt: new Date().toISOString(),
      counts: { total: 4, needs_user: 0, ready_review: 0, running: 2, continue_later: 2 },
      sessions: [],
      lanes: [{
        id: 'running',
        title: 'Running',
        sessions: [{
          id: 'provider-openai',
          title: 'codex provider',
          agent: 'codex',
          model: 'gpt-5.5',
          branch: 'main',
          status: 'running',
          lane: 'running',
          actionKind: 'watch',
          actionLabel: 'Open',
          recommendation: 'Work is still running.',
          capabilities: { review: true },
          evidence: [],
        }, {
          id: 'provider-codex-memda-title',
          title: 'Memda Coding',
          agent: 'codex',
          provider: 'openai',
          model: 'gpt-5.5',
          branch: 'main-handoff-memda-coding-20260518',
          status: 'running',
          lane: 'running',
          actionKind: 'watch',
          actionLabel: 'Open',
          recommendation: 'Work is still running.',
          capabilities: { review: true },
          evidence: [],
        }],
      }, {
        id: 'continue_later',
        title: 'Ready',
        sessions: [{
          id: 'provider-anthropic',
          title: 'claude provider',
          agent: 'claude',
          provider: '',
          model: 'claude-sonnet-4-6',
          branch: 'main',
          status: 'idle',
          lane: 'continue_later',
          actionKind: 'resume',
          actionLabel: 'Resume',
          recommendation: 'Session is quiet.',
          capabilities: { review: true },
          evidence: [],
        }, {
          id: 'provider-deepseek',
          title: 'memda provider',
          agent: 'memda',
          provider: 'memda',
          modelProvider: 'deepseek',
          model: 'deepseek-v4-pro',
          branch: 'main',
          status: 'idle',
          lane: 'continue_later',
          actionKind: 'resume',
          actionLabel: 'Resume',
          recommendation: 'Session is quiet.',
          capabilities: { review: true },
          evidence: [],
        }],
      }],
    };
    // Cause: the page's own standup load finishes after an injected render and overwrites it; serve the payload from the API and open the Overview.
    await page.route('**/api/sessions/standup**', route => route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify(standupData),
    }));
    await openCTM(page);
    await page.locator('#tabbar .sessions-overview-tab').click();
    await expect(page.locator('#standup-dashboard')).toBeVisible();

    const openaiCard = page.locator('.standup-card', { hasText: 'codex provider' });
    await expect(openaiCard.locator('.standup-provider-badge')).toHaveText('OpenAI');
    await expect(openaiCard.locator('.standup-provider-badge')).toHaveAttribute('title', /OpenAI provider .* gpt-5\.5/);
    await expect(openaiCard.locator('.standup-card-subtitle')).toHaveText('codex / gpt-5.5 / main');

    const codexMemdaTitleCard = page.locator('.standup-card', { hasText: 'Memda Coding' });
    await expect(codexMemdaTitleCard.locator('.standup-provider-badge')).toHaveText('OpenAI');
    await expect(codexMemdaTitleCard.locator('.standup-card-subtitle')).toHaveText('codex / gpt-5.5 / main-handoff-memda-coding-20260518');

    const anthropicCard = page.locator('.standup-card', { hasText: 'claude provider' });
    await expect(anthropicCard.locator('.standup-provider-badge')).toHaveText('Anthropic');

    const deepseekCard = page.locator('.standup-card', { hasText: 'memda provider' });
    await expect(deepseekCard.locator('.standup-provider-badge')).toHaveText('Memda');
    await expect(deepseekCard.locator('.standup-provider-badge')).toHaveAttribute('title', /Memda provider .* deepseek-v4-pro/);
    await expect(deepseekCard.locator('.standup-card-subtitle')).toHaveText('memda / deepseek-v4-pro / main');
  });

  test('overview search filters active session cards and lane counts', async ({ page }) => {
    await openCTM(page);

    {
      const sessions = [
        {
          id: 'billing-runner',
          title: 'billing migration',
          agent: 'codex',
          model: 'gpt-5.5',
          status: 'running',
          lane: 'running',
          actionKind: 'watch',
          actionLabel: 'Open',
          recommendation: 'Work is still running.',
          goal: 'Fix billing export filters.',
          progressSummary: 'Backend billing checks are running.',
          searchText: 'billing migration Fix billing export filters Backend billing checks are running',
          capabilities: { review: true },
          evidence: ['running'],
        },
        {
          id: 'render-runner',
          title: 'render ledger',
          agent: 'codex',
          model: 'gpt-5.5',
          status: 'running',
          lane: 'running',
          actionKind: 'watch',
          actionLabel: 'Open',
          recommendation: 'Work is still running.',
          goal: 'Track terminal render completion.',
          progressSummary: 'Render checks are running.',
          searchText: 'render ledger terminal completion checks',
          capabilities: { review: true },
          evidence: ['running'],
        },
        {
          id: 'review-session',
          title: 'review queue',
          agent: 'codex',
          status: 'idle',
          lane: 'ready_review',
          actionKind: 'review',
          actionLabel: 'Review',
          recommendation: 'Review the session output.',
          searchText: 'review queue',
          capabilities: { review: true },
          evidence: [],
        },
      ];
      // Serve the fixture from the standup API so the Overview's own fetch (and any later refresh)
      // cannot overwrite an injected view with the empty live data.
      const payload = {
        generatedAt: new Date().toISOString(),
        counts: { total: 3, needs_user: 0, ready_review: 1, running: 2, continue_later: 0 },
        sessions,
        lanes: [
          { id: 'running', title: 'Running', sessions: sessions.filter(s => s.lane === 'running') },
          { id: 'ready_review', title: 'Ready Review', sessions: sessions.filter(s => s.lane === 'ready_review') },
          { id: 'needs_user', title: 'Needs You', sessions: [] },
          { id: 'continue_later', title: 'Ready', sessions: [] },
        ],
      };
      await page.route('**/api/sessions/standup**', route => route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify(payload),
      }));
    }

    // The dashboard lives inside #welcome, hidden until the Overview tab is opened.
    await page.locator('#tabbar .sessions-overview-tab').click();
    await expect(page.locator('#standup-dashboard')).toBeVisible();
    await expect(page.locator('.standup-card')).toHaveCount(3);

    await expect(page.locator('#standup-search-input')).toBeVisible();
    await page.locator('#standup-search-input').fill('billing');
    // Two-tier deep search is ON by default, so the status carries the history part.
    await expect(page.locator('#standup-search-status')).toHaveText(/^1\/3 active · (searching history…|\d+ in history)$/);
    await expect(page.locator('.standup-card')).toHaveCount(1);
    await expect(page.locator('.standup-card')).toContainText('billing migration');
    await expect(page.locator('.standup-lane[data-lane="running"] .standup-lane-count')).toHaveText('1/2');
    await expect(page.locator('.standup-lane[data-lane="ready_review"] .standup-lane-count')).toHaveText('0/1');
    await expect(page.locator('#standup-empty')).toBeHidden();

    await page.getByLabel('Clear overview search').click();
    await expect(page.locator('#standup-search-status')).toHaveText('3 active');
    await expect(page.locator('.standup-card')).toHaveCount(3);
    await expect(page.locator('.standup-lane[data-lane="running"] .standup-lane-count')).toHaveText('2');
  });

  test('overview search matches recent hidden prompt and response snippets', async ({ page }) => {
    await openCTM(page);

    // Cause: setup redirect -> Overview fetch overwrite; serve the fixture from the API instead of injecting it.
    {
      const sessions = [
        {
          id: 'hidden-match',
          title: 'ordinary session',
          agent: 'codex',
          model: 'gpt-5.5',
          status: 'idle',
          lane: 'continue_later',
          actionKind: 'resume',
          actionLabel: 'Resume',
          recommendation: 'Session is quiet.',
          goal: 'Keep overview context current.',
          progressSummary: 'Waiting for the next instruction.',
          searchText: 'ordinary session Keep overview context current Assistant: Found the dragonfruit route in the latest response.',
          searchSnippets: [
            { field: 'Assistant', text: 'Found the dragonfruit route in the latest response.' },
          ],
          capabilities: { review: true },
          evidence: [],
        },
        {
          id: 'visible-other',
          title: 'unrelated session',
          agent: 'codex',
          status: 'idle',
          lane: 'continue_later',
          actionKind: 'resume',
          actionLabel: 'Resume',
          recommendation: 'Session is quiet.',
          searchText: 'unrelated session',
          capabilities: { review: true },
          evidence: [],
        },
      ];
      const payload = {
        generatedAt: new Date().toISOString(),
        counts: { total: 2, needs_user: 0, ready_review: 0, running: 0, continue_later: 2 },
        sessions,
        lanes: [
          { id: 'running', title: 'Running', sessions: [] },
          { id: 'ready_review', title: 'Ready Review', sessions: [] },
          { id: 'needs_user', title: 'Needs You', sessions: [] },
          { id: 'continue_later', title: 'Ready', sessions },
        ],
      };
      await page.route('**/api/sessions/standup**', route => route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify(payload),
      }));
    }

    await page.locator('#tabbar .sessions-overview-tab').click();
    await expect(page.locator('#standup-dashboard')).toBeVisible();
    await expect(page.locator('.standup-card')).toHaveCount(2);
    await page.locator('#standup-search-input').fill('dragonfruit');
    const card = page.locator('.standup-card');
    await expect(card).toHaveCount(1);
    await expect(card).toContainText('ordinary session');
    await expect(card.locator('.standup-search-match')).toContainText('Assistant');
    await expect(card.locator('.standup-search-match')).toContainText('dragonfruit route');
    await expect(card.locator('.standup-search-hit')).toHaveText('dragonfruit');
  });

  test('overview warning attention stays visible across rerenders', async ({ page }) => {
    await openCTM(page);

    const warningData = {
      generatedAt: new Date().toISOString(),
      counts: { total: 1, needs_user: 1, ready_review: 0, running: 0, continue_later: 0 },
      sessions: [],
      lanes: [
        {
          id: 'needs_user',
          title: 'Needs You',
          sessions: [{
            id: 'warning-session',
            title: 'bad - mcp',
            agent: 'codex',
            model: 'gpt-5.5',
            branch: 'main',
            status: 'idle',
            lane: 'needs_user',
            actionKind: 'warning',
            actionLabel: 'Review',
            recommendation: 'MCP setup emitted a warning; review it before continuing.',
            capabilities: { review: true },
            evidence: ['MCP warning'],
            attention: {
              severity: 'warning',
              recommendation: 'MCP setup emitted a warning; review it before continuing.',
              evidence: ['MCP warning'],
              confidence: 'high',
            },
          }],
        },
      ],
    };

    // Cause: setup redirect -> Overview fetch overwrite; serve the payload from the API and open the Overview.
    await page.route('**/api/sessions/standup**', route => route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify(warningData),
    }));
    await page.locator('#tabbar .sessions-overview-tab').click();
    await expect(page.locator('#standup-dashboard')).toBeVisible();
    await expect(page.locator('#standup-attention')).toHaveClass(/active/);
    await expect(page.locator('#standup-attention')).toContainText('Review: bad - mcp');
    await expect(page.locator('#standup-attention')).not.toContainText('Inspect: bad - mcp');

    // The rerender re-injects the SAME payload the route serves, so a racing refresh cannot change the outcome.
    await page.evaluate((data) => window.renderStandupDashboard(data), warningData);
    await expect(page.locator('#standup-attention')).toHaveClass(/active/);
    await expect(page.locator('#standup-attention')).toContainText('MCP setup emitted a warning');
  });

  test('overview attention banner dismisses in memory until reset', async ({ page }) => {
    const dismissCalls = [];
    await page.route('**/api/sessions/*/attention-dismiss', async (route) => {
      dismissCalls.push({
        url: route.request().url(),
        body: JSON.parse(route.request().postData() || '{}'),
      });
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          ok: true,
          sessionId: 'approval-session',
          dismissed: true,
          attentionDismissedAt: Date.now(),
          attentionDismissedInputAt: 0,
          lastUserPromptInputAt: 0,
          attentionDismissedActive: true,
        }),
      });
    });
    await openCTM(page);

    const attentionData = {
      generatedAt: new Date().toISOString(),
      counts: { total: 2, needs_user: 2, ready_review: 0, running: 0, continue_later: 0 },
      sessions: [],
      lanes: [{
        id: 'needs_user',
        title: 'Needs You',
        sessions: [
          {
            id: 'approval-session',
            title: 'Approve deploy',
            agent: 'codex',
            model: 'gpt-5.5',
            status: 'waiting_input',
            lane: 'needs_user',
            actionKind: 'approval_needed',
            actionLabel: 'Respond',
            recommendation: 'Approval needed: npm test',
            capabilities: { review: true },
            evidence: ['waiting input'],
          },
          {
            id: 'warning-session',
            title: 'Review warning',
            agent: 'codex',
            model: 'gpt-5.5',
            status: 'idle',
            lane: 'needs_user',
            actionKind: 'warning',
            actionLabel: 'Review',
            recommendation: 'Warning needs a quick look.',
            capabilities: { review: true },
            evidence: ['warning'],
          },
        ],
      }],
    };

    await page.evaluate((data) => {
      window.scheduleStandupRefresh = () => {};
      window._ctmState.standup.data = data;
      window.renderStandupDashboard(data);
    }, attentionData);
    await expect(page.locator('#standup-attention')).toHaveClass(/active/);
    await expect(page.locator('#standup-attention')).toContainText('Respond: Approve deploy');

    await page.getByLabel('Dismiss notification').click();
    await expect.poll(() => dismissCalls.length).toBe(1);
    expect(dismissCalls[0].body).toEqual({ dismissed: true });
    await expect(page.locator('#standup-attention')).toHaveClass(/active/);
    await expect(page.locator('#standup-attention')).not.toContainText('Approve deploy');
    await expect(page.locator('#standup-attention')).toContainText('Review: Review warning');

    await page.evaluate((data) => window.renderStandupDashboard(data), attentionData);
    await expect(page.locator('#standup-attention')).not.toContainText('Approve deploy');
    await expect(page.locator('#standup-attention')).toContainText('Review: Review warning');

    await page.evaluate((data) => {
      window.standupResetDismissedAttention();
      window.renderStandupDashboard(data);
    }, attentionData);
    await expect(page.locator('#standup-attention')).toContainText('Respond: Approve deploy');
  });
});
