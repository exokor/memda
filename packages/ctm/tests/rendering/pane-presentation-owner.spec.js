// @ts-check
'use strict';

// After the cold path stops touching .active/.inert/aria-hidden
// directly (setPaneVisible), a warm->cold->warm switch across three sessions must
// still converge on exactly one live, interactive pane — the live defect this fixes was
// a container left `active:true, inert:true` (wheel/keyboard dead) after the cold path
// ran (see index.html ~17634-17931 at the time this was written).

const { test, expect } = require('@playwright/test');
const {
  createSession,
  installRenderIsolation,
  openCTM,
  switchTab,
} = require('./helpers/terminal-helpers');
const { getServerInfo } = require('./helpers/dev-server');

installRenderIsolation(test);

async function paneState(page, sessionId) {
  return page.evaluate((sid) => {
    const s = window._ctmState.sessions.get(sid);
    const container = s && s.container;
    if (!container) return null;
    return {
      active: container.classList.contains('active'),
      inert: !!container.inert,
      ariaHidden: container.getAttribute('aria-hidden'),
      warmRetainedHidden: container.classList.contains('warm-retained-hidden'),
    };
  }, sessionId);
}

test.describe('One owner for pane presentation', () => {
  test('warm -> forced-cold -> warm across three sessions leaves exactly one live pane', async ({ page }) => {
    await openCTM(page);

    const a = await createSession(page, 'bash', [], { readyText: '$' });
    const b = await createSession(page, 'bash', [], { readyText: '$' });
    const c = await createSession(page, 'bash', [], { readyText: '$' });

    // Sanity: creating a session activates it — warm select.
    await switchTab(page, a);
    expect(await paneState(page, a)).toMatchObject({ active: true, inert: false, ariaHidden: 'false' });

    // Force the cold/legacy resume path for b: mark its warm surface not-live so
    // _warmSessionSwitchEligible refuses the fast path and
    // _activateTabWithSurfaceResumePolicy's cold path runs instead — the exact path
    // that used to leave the container `active:true, inert:true`. b was already
    // hidden by the warm select of a above (setHidden set b's container
    // inert/aria-hidden/warm-retained-hidden), so clicking b now on the cold path is
    // exactly the live defect scenario: only .active gets touched unless setPaneVisible
    // Owns the whole cold resume too.
    await page.evaluate((sid) => {
      const runtime = _getSessionSurfaceRuntime();
      runtime.markLive(sid, false);
    }, b);
    await switchTab(page, b);

    // REGRESSION PIN: right after the forced-cold activation of b, the container
    // must be fully un-hidden — not just `.active` re-added over a stale
    // inert/aria-hidden/warm-retained-hidden left by the earlier warm hide.
    expect(await paneState(page, b)).toMatchObject({
      active: true,
      inert: false,
      ariaHidden: 'false',
      warmRetainedHidden: false,
    });

    // Re-mark b live again (as the real lazy-create/resume path would via
    // _registerWarmSessionSurface) so the next warm switch away from it is real.
    await page.evaluate((sid) => {
      const runtime = _getSessionSurfaceRuntime();
      runtime.markLive(sid, true);
    }, b);

    // warm switch to c
    await switchTab(page, c);

    const [stateA, stateB, stateC] = await Promise.all([
      paneState(page, a),
      paneState(page, b),
      paneState(page, c),
    ]);

    // Exactly one .term-container.active across the three, and it is fully interactive.
    const activeCount = [stateA, stateB, stateC].filter((s) => s.active).length;
    expect(activeCount).toBe(1);

    expect(stateC).toMatchObject({
      active: true,
      inert: false,
      ariaHidden: 'false',
      warmRetainedHidden: false,
    });
    for (const [id, s] of [['a', stateA], ['b', stateB]]) {
      expect(s.active, `${id}.active`).toBe(false);
      expect(s.inert, `${id}.inert`).toBe(true);
      // Invariant: active === !inert always, for every non-selected container too.
      expect(s.active).toBe(!s.inert);
    }

    // A real wheel gesture over the active pane must actually be delivered to
    // it. A `.term-container[inert]` (the exact defect this fixes — the cold path left
    // `active:true, inert:true`) removes the element from hit-testing entirely, so a
    // real dispatched wheel event never reaches a listener inside it; CTM's own
    // TerminalHistoryViewport / xterm wire scrollback through custom handlers rather
    // than native `.xterm-viewport` overflow, so "did the event arrive at all" is the
    // faithful, app-independent proxy for "the pane is interactive". Confirms no
    // unrelated composer scrollTop moved either.
    const composerScrollTopsBefore = await page.evaluate(() => (
      Array.from(document.querySelectorAll('[class*="composer"], .memda-input')).map((el) => el.scrollTop)
    ));
    const activeViewportSelector = `[id="term-${c}"] .xterm-viewport`;
    await page.evaluate(() => {
      window.__wp1WheelTarget = null;
      document.addEventListener('wheel', (ev) => {
        window.__wp1WheelTarget = ev.target && ev.target.closest
          ? (ev.target.closest('.term-container')?.id || ev.target.tagName)
          : String(ev.target);
      }, { once: true, capture: true });
    });
    const box = await page.locator(activeViewportSelector).boundingBox();
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    await page.mouse.wheel(0, -240);
    // The wheel is injected by the browser's input pipeline, so the listener's observation is the
    // state to wait on — not a 150 ms sleep. expect.poll has no deadline of its own; the
    // per-test guard bounds it.
    await expect.poll(() => page.evaluate(() => window.__wp1WheelTarget)).toBe(`term-${c}`);
    const wheelTarget = await page.evaluate(() => window.__wp1WheelTarget);
    expect(wheelTarget).toBe(`term-${c}`);

    const composerScrollTopsAfter = await page.evaluate(() => (
      Array.from(document.querySelectorAll('[class*="composer"], .memda-input')).map((el) => el.scrollTop)
    ));
    expect(composerScrollTopsAfter).toEqual(composerScrollTopsBefore);
  });
});

test('session usage page renders the schema-3 ledger safely and switches session', async ({ page }) => {
  const requests = [];
  const XSS = '<img src=x onerror=window.__xss=1>';
  const payload = (sessionId) => ({
    schema_version: 3, session_id: sessionId,
    scope: { provider_sessions: [{ session_id: 'claude-root', provider: 'claude', ctm_session_id: sessionId, role: 'self' }], delegated_ctm_sessions: [] },
    coverage: { files_total: 2, files_current: 2, files_error: 0, bytes_total: 20, bytes_read: 20, skipped_lines: 0, backfill: null },
    rollup: [
      { session_id: 'claude-root', prompt_id: XSS, agent_id: '', model: 'model-x', calls: 2, input: 40, output: 6, output_lower_bound: 0, cache_read: 3, cache_write_5m: 1, cache_write_1h: 0, reasoning: 0, cost_micros: 1200000, unpriced_calls: 0, first_ts: 2000, last_ts: 2000 },
      { session_id: 'claude-root', prompt_id: '', agent_id: 'child', model: null, calls: 1, input: 5, output: 1, output_lower_bound: 0, cache_read: 0, cache_write_5m: 0, cache_write_1h: 0, reasoning: 0, cost_micros: null, unpriced_calls: 1, first_ts: 1000, last_ts: 1000 },
    ],
    rollup_truncated: false,
    prompts: [{ session_id: 'claude-root', prompt_id: XSS, ts: 2000, preview: XSS + ' fix it' }],
    agents: [{ session_id: 'claude-root', agent_id: 'child', parent_agent_id: '', parent_tool_use_id: 'tool-1', agent_type: 'Explore', description: 'Reads files', spawn_prompt_id: XSS }],
    reported: [{ session_id: 'claude-root', total_cost_usd: 1.35, model_usage: {} }],
    price_version: 'v1',
  });
  await page.route('**/api/sessions**', async (route) => {
    const url = new URL(route.request().url());
    requests.push(url.pathname + url.search);
    if (url.pathname === '/api/sessions/standup') {
      await route.fulfill({ json: { sessions: [{ id: 'session-1', title: 'A useful session' }, { id: 'session-2', title: 'A second session' }] } });
      return;
    }
    if (url.pathname.endsWith('/usage/calls')) { await route.fulfill({ json: { calls: [], next: null } }); return; }
    if (url.pathname.endsWith('/session-2/usage')) { await route.fulfill({ json: payload('session-2') }); return; }
    await route.fulfill({ json: payload('session-1') });
  });
  const { port } = getServerInfo();
  await page.goto(`http://127.0.0.1:${port}/usage.html?session_id=session-1`);
  await expect(page.locator('select#session option:checked')).toHaveText('A useful session');
  await expect(page.locator('[data-chip="coverage"]')).toHaveText('2 of 2 files');
  await expect(page.locator('[data-reported]')).toContainText('Claude Code reports');
  // Tasks is the default tab (`['tasks','Tasks']` at TABS[0], `var active = 'tasks'`); the four-tab,
  // Tasks-by-default contract is pinned by models-gateways.spec.js. The hostile preview is
  // rendered by the Prompts tab, whose row button carries the raw prompt id in its title.
  await expect(page.getByRole('tab', { name: 'Tasks' })).toHaveAttribute('aria-selected', 'true');
  await page.getByRole('tab', { name: 'Prompts' }).click();
  await expect(page.getByRole('tab', { name: 'Prompts' })).toHaveAttribute('aria-selected', 'true');
  await expect(page.locator('button.prompt').first()).toHaveAttribute('title', `Prompt ID: ${XSS}`);
  expect(await page.evaluate(() => window.__xss)).toBeUndefined();
  await page.getByRole('tab', { name: 'Models' }).click();
  await expect(page.getByText('model-x', { exact: true })).toBeVisible();
  await expect(page.getByText('unknown model', { exact: true })).toBeVisible();
  await page.getByRole('tab', { name: 'Agents' }).click();
  await expect(page.locator('.agent-node[data-agent="child"]')).toHaveText(/Reads files/);
  await page.locator('#session').selectOption('session-2');
  await expect(page.locator('#session')).toHaveValue('session-2');
  await expect(page.locator('#session-name')).toHaveText('A second session');
  await expect(page).toHaveURL(/usage\.html\?session_id=session-2$/);
  // The usage read carries the page-level grouping mode (`/api/sessions/<id>/usage?grouping=<mode>`),
  // so match the path with its query and not the bare path — the trailing "?" is what keeps
  // `/usage/calls` out of the match.
  await expect.poll(() => requests.some((r) => r.startsWith('/api/sessions/session-2/usage?'))).toBe(true);
  // No Advanced toolbar any more.
  await expect(page.locator('details.advanced')).toHaveCount(0);
  await expect(page.getByRole('combobox', { name: 'Accounting scope' })).toHaveCount(0);
  await page.setViewportSize({ width: 390, height: 844 });
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);
});
