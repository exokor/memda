// @ts-check
// The phone changes a row's
// status, pill and section ONLY from a standup card or a session-activity heartbeat. Setup mirrors the
// "verdict for 7 statuses" test in mobile-pwa.spec.js (390x844, mocked auth/standup, WS pushes injected by hand).

const { test, expect } = require('@playwright/test');
const { getBaseURL, installRenderIsolation } = require('../helpers/terminal-helpers');
installRenderIsolation(test);

async function json(route, body, status = 200) {
  await route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });
}

function card(id, overrides = {}) {
  return {
    id,
    title: `${id} title`,
    agent: 'claude',
    provider: 'anthropic',
    model: 'claude-sonnet-4-6',
    project: `/Users/example-test/ws/project/${id}`,
    branch: id,
    lane: 'continue_later',
    status: 'idle',
    actionKind: '',
    actionLabel: 'Open',
    goal: 'parity goal',
    evidence: ['idle'],
    lastActivity: new Date().toISOString(),
    ...overrides,
  };
}

async function routeApi(page, sessions) {
  await page.addInitScript(() => {
    window.__CTM_MOBILE_TEST_DISABLE_SW = true;
    window.__CTM_MOBILE_TEST_DISABLE_WS = true;
  });
  await page.route('**/api/**', (route) => json(route, {}));
  await page.route('**/api/auth/me', (route) => json(route, {
    auth: { authenticated: true, isLoopback: false, deviceId: 'device_phone', tokenLabel: 'Owner iPhone', scopes: ['read', 'respond', 'create'], stepUpFresh: false, source: 'device-token' },
  }));
  await page.route('**/api/instance/manifest', (route) => json(route, {
    ok: true, instanceId: 'ctm_test', identity: { instanceId: 'ctm_test' },
  }));
  // The private scope reads auth + manifest in ONE atomic request; the
  // catch-all '**/api/**' above would otherwise answer it with `{}` and leave the phone
  // unverified (privateStateSnapshot().ready stays false).
  await page.route('**/api/auth/identity', (route) => json(route, {
    ok: true,
    auth: { authenticated: true, isLoopback: false, deviceId: 'device_phone', tokenLabel: 'Owner iPhone', scopes: ['read', 'respond', 'create'], stepUpFresh: false, source: 'device-token' },
    manifest: { ok: true, instanceId: 'ctm_test', identity: { instanceId: 'ctm_test' } },
  }));
  await page.route('**/api/auth/ws-ticket', (route) => json(route, { ok: true, ticket: 'ticket-phone', expiresAt: Date.now() + 30_000 }));
  await page.route('**/api/sessions/standup**', (route) => json(route, {
    generatedAt: new Date().toISOString(),
    counts: { total: sessions.length },
    lanes: [],
    sessions,
  }));
  await page.route('**/api/session/messages**', (route) => json(route, [
    { role: 'user', text: 'Please implement it.', timestamp: new Date().toISOString() },
    { role: 'assistant', text: 'Done.', timestamp: new Date().toISOString() },
  ]));
  await page.route('**/api/session/prompts**', (route) => json(route, { sessionId: 's', source: 'test', prompts: [], count: 0, cacheAvailable: true, cacheFresh: true, stale: false }));
  await page.route('**/api/projects', (route) => json(route, []));
}

const row = (page, id) => page.locator(`.session-row[data-open-session="${id}"]`);
const pillOf = (page, id) => row(page, id).locator('.state-chip.verdict');
const send = (page, msg) => page.evaluate((m) => window.__CTM_MOBILE_TEST__.handleWsMessage(m), msg);
const heartbeat = (page, id, entry) => send(page, { type: 'session-activity', sessions: [{ id, ts: Date.now(), ...entry }] });
const sectionOf = (page, id) => row(page, id).evaluate((el) => (el.closest('[id^="home-section-"]') || {}).id || '');

async function boot(page, sessions) {
  await page.setViewportSize({ width: 390, height: 844 });
  await routeApi(page, sessions);
  await page.goto(`${getBaseURL()}/m/`, { waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => !!window.__CTM_MOBILE_TEST__?.handleWsMessage);
  await expect.poll(() => page.evaluate(() => window.__CTM_MOBILE_TEST__?.privateStateSnapshot?.().ready === true)).toBe(true);
  await expect(row(page, sessions[0].id)).toBeVisible();
}

test.describe('Mobile status parity (ledger verdict only)', () => {
  test('non-ledger messages leave section and pill alone; a heartbeat moves the row', async ({ page }) => {
    await boot(page, [card('only-row')]);
    await expect(row(page, 'only-row')).toBeVisible();
    await expect(pillOf(page, 'only-row')).toHaveText('Idle');
    const before = await sectionOf(page, 'only-row');
    expect(before).toBe('home-section-recent');

    await send(page, { type: 'waiting-for-input', id: 'only-row', sessionId: 'only-row', reason: 'approval', snippet: 'Allow?' });
    await send(page, { type: 'session-resumed', id: 'only-row', sessionId: 'only-row' });
    await send(page, { type: 'session.status', ctmSessionId: 'only-row', sessionId: 'only-row', working: true });
    await send(page, { type: 'stream-status', ctmSessionId: 'only-row', newStatus: 'running' });
    await expect(pillOf(page, 'only-row')).toHaveText('Idle');
    expect(await sectionOf(page, 'only-row')).toBe(before);

    await heartbeat(page, 'only-row', { status: 'running' });
    await expect(pillOf(page, 'only-row')).toHaveText('Running');
    await expect(page.locator('#home-section-running .session-row[data-open-session="only-row"]')).toBeVisible();
  });

  // Row pill == detail-header pill == the desktop label map.
  test('row pill, detail header pill and SessionPhase.renderFromRow agree for all seven statuses', async ({ page }) => {
    await boot(page, [card('parity-row', { status: 'running', lane: 'running' })]);
    await expect(pillOf(page, 'parity-row')).toBeVisible();
    for (const status of ['running', 'resuming', 'waiting_input', 'stalled', 'idle', 'unknown', 'exited']) {
      await heartbeat(page, 'parity-row', { status });
      // exited is the Inactive section: collapsed on load, so open its header before looking for the row.
      if (status === 'exited') {
        const head = page.locator('[data-home-inactive-toggle]');
        await expect(head).toBeVisible();
        if ((await head.getAttribute('aria-expanded')) !== 'true') await head.click();
      }
      const expected = await page.evaluate((s) => window.SessionPhase.renderFromRow({ status: s }).label, status);
      await expect(pillOf(page, 'parity-row'), status).toHaveText(expected);
      await row(page, 'parity-row').click();
      await expect(page.locator('#detail-view')).toHaveClass(/active/);
      await expect(page.locator('#detail-status'), status).toHaveText(expected);
      await page.locator('#detail-back').click().catch(() => {});
      await expect(page.locator('#detail-view')).not.toHaveClass(/active/);
    }
  });

  test('200 non-ledger messages between two heartbeats change no row section or pill', async ({ page }) => {
    const ids = ['m3-a', 'm3-b', 'm3-c'];
    await boot(page, [card('m3-a'), card('m3-b'), card('m3-c')]);
    for (const id of ids) await expect(row(page, id)).toBeVisible();
    await heartbeat(page, 'm3-a', { status: 'running' });
    await heartbeat(page, 'm3-b', { status: 'waiting_input', waitingForInput: true, waitingReason: 'approval' });
    await heartbeat(page, 'm3-c', { status: 'idle' });
    const snapshot = async () => {
      const out = {};
      for (const id of ids) out[id] = { section: await sectionOf(page, id), pill: await pillOf(page, id).innerText() };
      return out;
    };
    await expect(pillOf(page, 'm3-a')).toHaveText('Running');
    const before = await snapshot();
    await page.evaluate((list) => {
      const kinds = [
        (id) => ({ type: 'waiting-for-input', id, sessionId: id, reason: 'approval' }),
        (id) => ({ type: 'session-resumed', id, sessionId: id }),
        (id) => ({ type: 'session.status', ctmSessionId: id, sessionId: id, working: true }),
        (id) => ({ type: 'session.status', ctmSessionId: id, sessionId: id, working: false }),
        (id) => ({ type: 'stream-status', ctmSessionId: id, newStatus: 'running' }),
        (id) => ({ type: 'stream-status', ctmSessionId: id, newStatus: 'idle' }),
      ];
      for (let i = 0; i < 200; i += 1) window.__CTM_MOBILE_TEST__.handleWsMessage(kinds[i % kinds.length](list[i % list.length]));
    }, ids);
    expect(await snapshot()).toEqual(before);
    await heartbeat(page, 'm3-c', { status: 'idle' });
    expect(await snapshot()).toEqual(before);
  });
});
