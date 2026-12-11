// @ts-check
// The phone program
// head's "Open main session" DOOR, end to end in a real browser.
//
// A phone program head whose EM is NOT among its rows draws one
// `<button class="phone-program-em-door" data-open-session="<em id>">Open main session</button>` as
// the first row of the group BODY — after `</summary>`, never inside it (WHATWG html#2272 / W3C APG:
// the summary stays a pure toggle). The phone's own delegated `[data-open-session]` click handler
// (public/m/app.js) opens the detail. With the EM present, there is no door.
//
// This change moved BOTH the
// EM row and the door OUT of the fold while the group is COLLAPSED: the owner's main session must be
// one tap away from any section that holds it, not hidden behind a `<details>` that opens closed. So
// the two states differ, and each case below asserts both:
//   COLLAPSED — the EM row (or the door, when the EM is elsewhere) is a SIBLING immediately BEFORE the
//               `<details class="phone-program">`, and is VISIBLE while the group is folded;
//   OPEN      — the door (or the EM row) is the first node INSIDE, after `</summary>`.
//
// The API mock below is the phone-boot minimum, kept local to this file the way mobile-ergonomics.spec.js
// keeps its own copy of mobile-home-layout.spec.js's routeMobileApi; only the standup feed differs.
const { test, expect } = require('@playwright/test');
const { getBaseURL, installRenderIsolation } = require('../helpers/terminal-helpers');
installRenderIsolation(test);

test.afterEach(async ({ page }) => {
  await page.unrouteAll({ behavior: 'wait' });
});

async function json(route, body, status = 200) {
  await route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });
}

// A phone boot with a stubbed phone principal and ONE synthetic standup feed. Every route the home
// needs is answered here; anything else falls through to the harness's own dev server.
async function routePhone(page, sessions) {
  await page.addInitScript(() => {
    window.__CTM_MOBILE_TEST_DISABLE_SW = true;
    window.__CTM_MOBILE_TEST_DISABLE_WS = true;
  });
  const auth = {
    authenticated: true, isLoopback: false, deviceId: 'device_door', tokenLabel: 'Owner iPhone',
    scopes: ['read', 'respond', 'create'], stepUpFresh: false, source: 'device-token',
  };
  await page.route('**/api/auth/me', (route) => json(route, { auth }));
  // The phone's private scope proves itself with ONE atomic /api/auth/identity read, which must
  // carry the same stubbed principal or the page never renders. The manifest half stays the real one.
  await page.route('**/api/auth/identity', async (route) => {
    const headers = { ...route.request().headers() };
    delete headers['if-none-match'];
    const real = await route.fetch({ headers });
    if (!real.ok()) return route.fulfill({ response: real });
    return json(route, { ...(await real.json()), auth });
  });
  await page.route('**/api/auth/ws-ticket', (route) => json(route, { ok: true, ticket: 'ticket-door', expiresAt: Date.now() + 30_000 }));
  await page.route('**/api/sessions/standup**', (route) => json(route, {
    generatedAt: new Date().toISOString(),
    counts: { total: sessions.length, running: sessions.length },
    lanes: [],
    sessions,
  }));
  await page.route('**/api/remote/status', (route) => json(route, {
    ok: true, connected: false, configured: true, current_origin: '', capabilities: { hosted_pairing: false },
    instance: { id: 'ctm_test', relay_account_id: 'acct_test', mobile_url: 'https://m.memda.sh' },
    relay: { mobile_url: 'https://m.memda.sh', status: 'local_ready', outbound_only: true },
  }));
  await page.route('**/api/phone/health', (route) => json(route, {
    ok: true, level: 'ok', state: 'ready', title: 'Phone ready', message: 'Direct browser access ready.',
    diagnostic_level: 'ok', can_act_now: true, blocking_sections: [], degraded_enhancements: [],
    current_origin: new URL(route.request().url()).origin, updated_at: Date.now(),
    auth: { authenticated: true, is_loopback: false, device_id: auth.deviceId, scopes: auth.scopes, task_profiles: [], step_up_fresh: false },
    sections: [], actions: [],
  }));
  await page.route('**/api/session/messages**', (route) => json(route, { messages: [], nextCursor: null, hasMore: false }));
  await page.route('**/api/sessions/search**', (route) => json(route, { results: [], total: 0 }));
  await page.route('**/api/machines', (route) => json(route, []));
  await page.route('**/api/models/coding-catalog**', (route) => json(route, { providers: [], models: [] }));
  await page.route('**/api/models/coding-availability**', (route) => json(route, { providers: [], models: [] }));
  await page.route('**/api/push/settings', (route) => json(route, { enabled: false, subscriptions: [] }));
  await page.route('**/api/push/vapid-public-key', (route) => json(route, { key: '' }));
  // The assistant's alerts feed (any /api/.../alerts path): empty, so no banner competes with the head.
  await page.route((url) => url.pathname.startsWith('/api/') && url.pathname.endsWith('/alerts'), (route) => json(route, { alerts: [], unread: 0 }));
}

// A phone home card, the shape public/m/app.js reads (status drives the bucket; terminalLive keeps it
// on the active side). `program` is the stamp the server writes onto every program row.
function runningCard(id, title, extra = {}) {
  return {
    id, title, agent: 'claude', provider: 'anthropic',
    project: '/Users/test/ws/project/project-a', cwd: '/Users/test/ws/project/project-a',
    status: 'running', terminalLive: true, actionLabel: 'Open', goal: 'A goal that must not render',
    lastActivity: new Date().toISOString(), lastAgentOutputAt: new Date().toISOString(),
    ...extra,
  };
}

const DOOR_PROGRAM = { id: 'prg-door', label: 'door program', role: 'tl', emSessionId: 'em-door' };

async function openPhoneHome(page, sessions) {
  await page.setViewportSize({ width: 390, height: 664 });
  await routePhone(page, sessions);
  await page.goto(`${getBaseURL()}/m/`);
  await expect(page.locator('#status-content .section-block').first()).toBeVisible();
  return page.locator('#status-content');
}

test.describe('Phone program head — the EM door', () => {
  test('a program head whose EM is not in the list opens it through the door (folded: above the fold)', async ({ page }) => {
    const content = await openPhoneHome(page, [
      runningCard('tl-door', 'door lane', { program: DOOR_PROGRAM }),
      runningCard('plain-1', 'unrelated session'),
    ]);

    const head = content.locator('.phone-program[data-program-id="prg-door"]');
    await expect(head).toHaveCount(1);
    await expect(head.locator('summary.phone-program-summary')).toContainText('door program');

    // Per WHATWG html#2272 / APG: the summary is a pure toggle — no button inside it.
    expect(await head.locator('summary.phone-program-summary button').count()).toBe(0);

    // While COLLAPSED the door sits in the
    // `.phone-program-em-outside` wrapper immediately AFTER the <details> — never inside it, never before
    // its head — and it is VISIBLE while the group is folded (the owner's main session is one tap away).
    const door = content.locator('button.phone-program-em-door');
    await expect(door).toHaveCount(1);
    expect(await head.evaluate((el) => (el.nextElementSibling?.classList.contains('phone-program-em-outside') && el.nextElementSibling.querySelector('.phone-program-em-door')) ? 'phone-program-em-door' : '')).toContain('phone-program-em-door');
    await expect(door).toBeVisible();
    await expect(door).toHaveAttribute('data-open-session', 'em-door');
    await expect(door).toHaveText('Open main session');
    // Nothing inside the folded body carries the door a second time.
    expect(await head.locator('button.phone-program-em-door').count()).toBe(0);

    // 44px touch target at 390px, and no horizontal scroll from the door row.
    const box = await door.boundingBox();
    expect(box.height).toBeGreaterThanOrEqual(44);
    expect(box.x).toBeGreaterThanOrEqual(0);
    expect(box.x + box.width).toBeLessThanOrEqual(390);
    const overflow = await page.evaluate(() => ({
      doc: document.documentElement.scrollWidth, body: document.body.scrollWidth, view: window.innerWidth,
    }));
    expect(overflow.doc).toBeLessThanOrEqual(overflow.view);
    expect(overflow.body).toBeLessThanOrEqual(overflow.view);

    // OPEN: the door is the first node inside the body, right after `</summary>`.
    await head.locator('summary.phone-program-summary').click();
    const insideDoor = head.locator('button.phone-program-em-door');
    await expect(insideDoor).toHaveCount(1);
    expect(await head.evaluate((el) => el.querySelector('summary').nextElementSibling?.className || '')).toContain('phone-program-em-door');
    // ... and no stale copy is left OUTSIDE the now-open <details>.
    expect(await head.evaluate((el) => !!el.nextElementSibling?.querySelector?.('.phone-program-em-door'))).toBe(false);

    // Tapping the door opens the detail for the stamped id. `em-door` is not in the list, so
    // public/m/app.js's ensureSessionCard resolves it to the placeholder card and its detail opens.
    await insideDoor.click();
    await expect(page.locator('#detail-view')).toHaveClass(/active/);
    await expect(page.locator('#detail-view')).toBeVisible();
    await expect(page.locator('#detail-title')).toContainText('Loading session');
  });

  test('with the EM card among the rows the EM row is drawn above the fold, and there is no door', async ({ page }) => {
    const content = await openPhoneHome(page, [
      runningCard('em-door', 'door main', { program: { ...DOOR_PROGRAM, role: 'em' } }),
      runningCard('tl-door', 'door lane', { program: DOOR_PROGRAM }),
      runningCard('plain-1', 'unrelated session'),
    ]);

    const head = content.locator('.phone-program[data-program-id="prg-door"]');
    await expect(head).toHaveCount(1);
    // COLLAPSED: the EM row sits in the `.phone-program-em-outside` wrapper immediately AFTER
    // the <details> (under its own header), visible; it is not repeated inside the folded body.
    const emRow = content.locator('.session-row[data-open-session="em-door"]');
    await expect(emRow).toHaveCount(1);
    await expect(emRow).toBeVisible();
    expect(await head.evaluate((el) => (el.nextElementSibling?.classList.contains('phone-program-em-outside') && el.nextElementSibling.querySelector('.session-row')?.getAttribute('data-open-session')) || '')).toBe('em-door');
    expect(await head.locator('.session-row[data-open-session="em-door"]').count()).toBe(0);
    // With the EM present there is no door anywhere, folded or open.
    expect(await content.locator('button.phone-program-em-door').count()).toBe(0);

    // OPEN: the EM is the first row of the group body, still exactly once.
    await head.locator('summary.phone-program-summary').click();
    await expect(head.locator('.session-row[data-open-session="em-door"]')).toHaveCount(1);
    expect(await head.evaluate((el) => el.querySelector('summary').nextElementSibling?.getAttribute('data-open-session') || '')).toBe('em-door');
    expect(await content.locator('.session-row[data-open-session="em-door"]').count()).toBe(1);
    expect(await content.locator('button.phone-program-em-door').count()).toBe(0);
  });
});
