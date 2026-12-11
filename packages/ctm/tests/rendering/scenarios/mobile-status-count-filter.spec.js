// @ts-check
// The phone Status count buttons (Running / Needs you / Recent) FILTER the session list — the tap used
// to scroll/focus
// `#home-section-<key>`, which silently did nothing whenever that section was not drawn (the owner's
// pinned/grouped layout).
//
// These four cases moved here out of `mobile-pwa.spec.js` and `mobile-home-layout.spec.js`,
// both size-frozen in `packages/ctm/lint/file-size-freeze.json` (a frozen file may only shrink).
// The copied mock is trimmed to what these cases actually reach: `tools/layout-literal-lint.js`
// counts each test file's layout literals against a baseline that only shrinks, and the copied mock
// carried nine `**/api/memda/*` route globs. The mock below therefore names no repository path — it
// answers the endpoints the phone shell boots with (found by logging the page's own requests) and lets
// anything else fall through to the harness's own dev server, which is what these cases have always
// relied on for the two endpoints no assertion here touches.
//
// `full` in tests/rendering/playwright.config.js sets no testMatch (it inherits the root match), so it
// picks this file up.

const { test, expect } = require('@playwright/test');
const { getBaseURL, installRenderIsolation } = require('../helpers/terminal-helpers');
installRenderIsolation(test);

test.afterEach(async ({ page }) => {
  await page.unrouteAll({ behavior: 'wait' });
});

async function json(route, body, status = 200) {
  await route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });
}

// The phone shell's boot surface, and nothing else: identity (`/api/auth/me` plus the atomic
// `/api/auth/identity` read that binds the private scope), the standup session list these cases filter,
// the health banner the topbar reads, the project list the row subtitles use, and the push settings.
async function routeMobileApi(page, options = {}) {
  const standupSessions = options.standupSessions || [];
  const standupRequestUrls = [];
  const standupCounts = standupSessions.reduce((counts, session) => {
    const lane = session.lane || session.status || 'continue_later';
    counts.total += 1;
    counts[lane] = (counts[lane] || 0) + 1;
    return counts;
  }, { total: 0, needs_user: 0, running: 0, ready_review: 0, continue_later: 0 });
  const authPayload = {
    authenticated: true,
    isLoopback: false,
    deviceId: 'device_phone',
    tokenLabel: 'Owner iPhone',
    scopes: ['read', 'respond', 'create'],
    stepUpFresh: false,
    source: 'device-token',
  };
  const remoteStatusPayload = {
    ok: true,
    connected: false,
    configured: true,
    current_origin: '',
    capabilities: { hosted_pairing: false },
    instance: { id: 'ctm_test', relay_account_id: 'acct_test', mobile_url: 'https://m.memda.sh' },
    relay: { mobile_url: 'https://m.memda.sh', status: 'local_ready', outbound_only: true },
  };
  await page.addInitScript(() => {
    window.__CTM_MOBILE_TEST_DISABLE_SW = true;
    window.__CTM_MOBILE_TEST_DISABLE_WS = true;
  });
  await page.route('**/api/auth/me', (route) => json(route, { auth: authPayload }));
  // The phone's private scope proves itself with ONE atomic identity read, so that read
  // must carry the stubbed phone principal on top of the real server's manifest half, or the scope
  // binds the loopback identity, never matches the phone lease, and the page never renders.
  await page.route('**/api/auth/identity', async (route) => {
    const headers = { ...route.request().headers() };
    delete headers['if-none-match'];
    const real = await route.fetch({ headers });
    if (!real.ok()) return route.fulfill({ response: real });
    return json(route, { ...(await real.json()), auth: authPayload });
  });
  await page.route('**/api/sessions/standup**', (route) => {
    standupRequestUrls.push(route.request().url());
    return json(route, {
      generatedAt: new Date().toISOString(),
      counts: standupCounts,
      lanes: [],
      sessions: standupSessions,
    });
  });
  await page.route('**/api/phone/health', (route) => json(route, {
    ok: true,
    level: 'ok',
    state: 'ready',
    title: 'Phone ready',
    message: 'This phone can use direct browser access.',
    diagnostic_level: 'warning',
    can_act_now: true,
    blocking_sections: [],
    degraded_enhancements: [],
    current_origin: new URL(route.request().url()).origin,
    updated_at: Date.now(),
    auth: {
      ...authPayload,
      is_loopback: false,
      device_id: authPayload.deviceId,
      token_label: authPayload.tokenLabel,
      task_profiles: ['Monitor', 'Reply', 'Resume sessions', 'Approve prompts'],
      step_up_fresh: false,
      repair_soon: false,
      hard_expires_at: null,
    },
    sections: [],
    remote: remoteStatusPayload,
    actions: [],
  }));
  await page.route('**/api/projects', (route) => json(route, [
    { id: 'tools', path: '/Users/test/ws/project', exists: true },
    { id: 'phone', path: '/Users/test/ws/project/phone', exists: true },
  ]));
  await page.route('**/api/push/settings', (route) => json(route, {
    ok: true,
    settings: {
      enabled: true,
      include_preview: false,
      quiet_start: '22:00',
      quiet_end: '07:00',
      quiet_suppresses_high: false,
      finished_min_runtime_ms: 300000,
      updated_at: Date.now(),
    },
    subscriptions: [],
  }));
  await page.route('**/api/push/vapid-public-key', (route) => json(route, { ok: true, public_key: 'BTestPublicKey' }));
  return { standupRequestUrls: () => standupRequestUrls.slice() };
}

const NOW = Date.now();
const ago = (ms) => new Date(NOW - ms).toISOString();

// Same fixture shape as `mobile-home-layout.spec.js`'s own `card()` builder (the fourth case moved out
// of that file).
function card(id, bucketKind, extra = {}) {
  const base = {
    id,
    title: `${bucketKind} ${id}`,
    agent: 'claude',
    provider: 'anthropic',
    project: '/Users/test/ws/project/project-a',
    cwd: '/Users/test/ws/project/project-a',
    actionLabel: 'Open',
    goal: 'A goal that must not render on the row.',
    lastActivity: ago(60_000),
  };
  if (bucketKind === 'running') return { ...base, status: 'running', terminalLive: true, lastAgentOutputAt: ago(5_000), ...extra };
  if (bucketKind === 'needs_you') return { ...base, status: 'waiting_input', terminalLive: true, waitingForInputAt: ago(30_000), ...extra };
  if (bucketKind === 'recent') return { ...base, status: 'idle', terminalLive: true, lastActivity: ago(3_600_000), ...extra };
  return { ...base, status: 'idle', lifecycleState: 'deferred', restoreDeferred: true, terminalLive: false, lastActivity: ago(5 * 86_400_000), ...extra };
}

test.describe('Phone status count filter', () => {
  // The retired "summary cards jump to their session sections" contract, re-pointed.
  test('phone status count buttons filter the session list (Running / Needs you / Recent)', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    const now = Date.now();
    const card = (id, title, lane, status) => ({
      id, title, agent: 'codex', provider: 'openai', project: `/Users/test/ws/project/${lane}`,
      lane, status, actionLabel: 'Open', goal: 'Fixture session.', lastActivity: new Date(now).toISOString(),
    });
    const sessions = [
      ...Array.from({ length: 4 }, (_, i) => card(`waiting-${i}`, `waiting task ${i + 1}`, 'needs_user', 'waiting_input')),
      ...Array.from({ length: 5 }, (_, i) => card(`running-${i}`, `running task ${i + 1}`, 'running', 'running')),
      ...Array.from({ length: 2 }, (_, i) => card(`ready-${i}`, `ready task ${i + 1}`, 'ready_review', 'idle')),
      ...Array.from({ length: 6 }, (_, i) => card(`saved-${i}`, `saved task ${i + 1}`, 'continue_later', 'idle')),
    ];
    await routeMobileApi(page, { standupSessions: sessions });

    await page.goto(`${getBaseURL()}/m/`);
    const counts = page.locator('.home-counts .home-count');
    const recent = counts.nth(2);
    const rows = page.locator('#status-body .session-row[data-open-session]');
    await expect(page.locator('.home-count.needs')).toContainText('4');
    await expect(page.locator('.home-count.running')).toContainText('5');
    await expect(recent).toContainText('8');
    await expect(page.locator('#status-body [data-home-section="needs_you"]')).toHaveCount(1);
    await expect(page.locator('#status-body [data-home-section="running"]')).toHaveCount(1);
    expect(await rows.count()).toBe(17);

    // The first tap FILTERS: the selection is announced, and the non-matching buckets are gone —
    // not "scrolled past".
    await recent.click();
    await expect(recent).toHaveAttribute('aria-pressed', 'true');
    await expect(recent).toHaveClass(/selected/);
    await expect(page.locator('.home-count.running')).toHaveAttribute('aria-pressed', 'false');
    await expect(page.locator('.home-count.needs')).toHaveAttribute('aria-pressed', 'false');
    await expect(page.locator('#status-body [data-home-section="needs_you"]')).toHaveCount(0);
    await expect(page.locator('#status-body [data-home-section="running"]')).toHaveCount(0);
    await expect(page.locator('#status-body [data-home-section="recent"] > .section-rows > .session-row')).toHaveCount(8);
    expect(await rows.count()).toBe(8);
    expect(await rows.evaluateAll((nodes) => nodes.every((n) => /^(ready|saved)-/.test(n.dataset.openSession)))).toBe(true);

    // A second tap restores the full list.
    await recent.click();
    await expect(recent).toHaveAttribute('aria-pressed', 'false');
    await expect(recent).not.toHaveClass(/selected/);
    await expect(page.locator('#status-body [data-home-section="needs_you"]')).toHaveCount(1);
    await expect(page.locator('#status-body [data-home-section="running"]')).toHaveCount(1);
    expect(await rows.count()).toBe(17);

    // The filter survives one more live update: new sessions arrive while Recent is selected.
    await recent.click();
    await expect(recent).toHaveAttribute('aria-pressed', 'true');
    sessions.push(card('late-needs', 'late needs you', 'needs_user', 'waiting_input'));
    sessions.push(card('late-recent', 'late recent', 'continue_later', 'idle'));
    await page.locator('#refresh-btn').click();
    await expect(page.locator('.home-count.needs')).toContainText('5'); // the counts still count the whole list
    await expect(page.locator('#status-body [data-open-session="late-recent"]')).toHaveCount(1);
    await expect(page.locator('#status-body [data-open-session="late-needs"]')).toHaveCount(0);
    await expect(page.locator('#status-body [data-home-section="needs_you"]')).toHaveCount(0);
    await expect(page.locator('#status-body [data-home-section="recent"] > .section-rows > .session-row')).toHaveCount(9);
    await expect(recent).toHaveAttribute('aria-pressed', 'true');
    await expect(recent).toHaveClass(/selected/);
  });

  test('phone status count under a count filter is a FLAT list: a counted session inside a collapsed group is visible with no tap', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    const now = Date.now();
    // The owner's layout hides sessions inside COLLAPSED disclosure heads — a program
    // group (`<details class="phone-program">`, the `card.program` stamp, the shape
    // mobile-program-em-door.spec.js builds) and a PINNED user group (its members are pinned
    // roots, drawn in Pinned, so the session never appears under a needs_you section either). The flat
    // render draws the selected bucket as ordinary rows, so neither head can hide a counted card.
    const program = { id: 'prg-owner', label: 'Owner program', role: 'tl' };
    const group = { id: 'grp-owner', name: 'Owner group', pinned: true, position: 0, kind: 'user' };
    const sessions = [
      { id: 'program-needs', title: 'needs you inside a program group', agent: 'codex', provider: 'openai',
        project: '/Users/test/ws/project/grouped', lane: 'needs_user', status: 'waiting_input', actionLabel: 'Respond',
        goal: 'Waiting on the owner.', program, lastActivity: new Date(now).toISOString() },
      { id: 'group-needs', title: 'needs you inside a pinned group', agent: 'codex', provider: 'openai',
        project: '/Users/test/ws/project/grouped', lane: 'needs_user', status: 'waiting_input', actionLabel: 'Respond',
        goal: 'Waiting on the owner.', group, lastActivity: new Date(now).toISOString() },
      { id: 'loose-running', title: 'loose running', agent: 'codex', provider: 'openai',
        project: '/Users/test/ws/project/running', lane: 'running', status: 'running', actionLabel: 'Watch',
        goal: 'Running browser checks.', lastActivity: new Date(now - 1000).toISOString() },
      { id: 'loose-recent', title: 'loose recent', agent: 'codex', provider: 'openai',
        project: '/Users/test/ws/project/saved', lane: 'continue_later', status: 'idle', actionLabel: 'Open',
        goal: 'Saved for later.', lastActivity: new Date(now - 2000).toISOString() },
    ];
    await routeMobileApi(page, { standupSessions: sessions });
    // The disclosure store's remembered state is SEEDED (public/m/program-collapse.js#
    // STORAGE_KEY), so "unchanged" is a byte-for-byte claim about a non-empty value: a render that
    // force-opens a group would append `prg-owner` / `group:grp-owner` to this list.
    await page.addInitScript(() => {
      try { localStorage.setItem('ctm.mobile.openPrograms', '["prg-seed"]'); } catch { /* expected: a browser whose storage is denied */ }
    });
    const remembered = () => page.evaluate(() => localStorage.getItem('ctm.mobile.openPrograms'));
    await page.goto(`${getBaseURL()}/m/`);

    // The owner's layout: both counted sessions live inside a collapsed head (the program group's card
    // is a needs_you row, the pinned group's is a Pinned row), so NEITHER is on screen.
    const programHead = page.locator('#status-body details[data-program-id="prg-owner"]');
    const userHead = page.locator('#status-body details[data-group-id="grp-owner"]');
    await expect(page.locator('.home-count.needs')).toContainText('2');
    await expect(programHead).toHaveCount(1);
    await expect(userHead).toHaveCount(1);
    expect(await programHead.evaluate((node) => node.hasAttribute('open'))).toBe(false);
    expect(await userHead.evaluate((node) => node.hasAttribute('open'))).toBe(false);
    await expect(page.locator('#status-body [data-open-session="program-needs"]')).not.toBeVisible();
    await expect(page.locator('#status-body [data-open-session="group-needs"]')).not.toBeVisible();
    expect(await remembered()).toBe('["prg-seed"]');

    // One tap on the count: the list becomes the two counted sessions, flat — one section, no head at
    // all — and BOTH are visible with no further tap.
    await page.locator('.home-count.needs').click();
    await expect(page.locator('.home-count.needs')).toHaveAttribute('aria-pressed', 'true');
    await expect(page.locator('.home-count.needs')).toHaveClass(/selected/);
    await expect(page.locator('#status-body [data-home-section="needs_you"]')).toHaveCount(1);
    await expect(page.locator('#status-body details')).toHaveCount(0);
    await expect(page.locator('#status-body [data-open-session="program-needs"]')).toBeVisible();
    await expect(page.locator('#status-body [data-open-session="group-needs"]')).toBeVisible();
    await expect(page.locator('#status-body [data-open-session="loose-running"]')).toHaveCount(0);
    await expect(page.locator('#status-body [data-open-session="loose-recent"]')).toHaveCount(0);
    expect(await page.locator('#status-body .session-row[data-open-session]').count()).toBe(2);
    // The filtered render painted no `<details>`, so no `toggle` could record a forced open.
    expect(await remembered()).toBe('["prg-seed"]');

    // Clearing the filter restores the owner's layout and still remembers nothing new.
    await page.locator('.home-count.needs').click();
    await expect(page.locator('.home-count.needs')).toHaveAttribute('aria-pressed', 'false');
    await expect(page.locator('#status-body details[data-program-id="prg-owner"]')).toHaveCount(1);
    await expect(page.locator('#status-body details[data-group-id="grp-owner"]')).toHaveCount(1);
    expect(await page.locator('#status-body .session-row[data-open-session]').count()).toBe(4);
    expect(await remembered()).toBe('["prg-seed"]');
  });

  // The count filter
  // used to render a worker whose lead sat in another bucket as a BARE top-level row (the lead's
  // row vanished and the worker read as if it had no lane). The lead is drawn as a dimmed CONTEXT row
  // (`data-lead-context="1"`, `.home-lead-context`) with the counted worker nested beneath it — the
  // worker is never a bare row, and the Running tile still counts the running cards only.
  test('a running worker whose lead is in another bucket rides a dimmed context lead', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    const sessions = [
      card('ctx-lead', 'recent'),
      card('ctx-worker', 'running', { agentRole: 'worker', parentAgentSessionId: 'ctx-lead' }),
      card('ctx-other', 'running'),
    ];
    await routeMobileApi(page, { standupSessions: sessions });
    await page.goto(`${getBaseURL()}/m/`);
    await expect(page.locator('#status-content .section-block').first()).toBeVisible();

    // The tile counts running cards only — the recent lead is context, never counted.
    const running = page.locator('.home-counts .home-count.running');
    await expect(running).toContainText('2');
    await running.click();
    await expect(running).toHaveAttribute('aria-pressed', 'true');

    const section = page.locator('#status-body [data-home-section="running"]');
    await expect(section).toHaveCount(1);
    // ONE context-lead unit: the (recent) lead, dimmed, with its running worker nested beneath it.
    const unit = section.locator('[data-lead-context="1"]');
    await expect(unit).toHaveCount(1);
    await expect(unit.locator('.session-row[data-open-session="ctx-lead"]')).toHaveCount(1);
    await expect(unit.locator('.home-worker-rows > .session-row[data-open-session="ctx-worker"]')).toHaveCount(1);
    // The worker is NEVER a bare top-level row of the section.
    expect(await section.locator(':scope > .section-rows > .session-row[data-open-session="ctx-worker"]').count()).toBe(0);
    // The dimmed look is the one public/m/app.css sets for the context lead.
    const opacity = await unit.locator('.session-row[data-open-session="ctx-lead"]').evaluate((el) => Number(getComputedStyle(el).opacity));
    expect(opacity).toBeLessThan(1);
    // The unrelated running card is still an ordinary counted row, so the list and the tile agree.
    await expect(section.locator('.session-row[data-open-session="ctx-other"]')).toHaveCount(1);
    expect(await section.locator('.session-row[data-open-session]').count()).toBe(3);
  });

  test('phone status count with a zero-count bucket draws one empty state', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    const now = Date.now();
    const sessions = Array.from({ length: 2 }, (_, i) => ({
      id: `only-running-${i}`, title: `only running ${i + 1}`, agent: 'codex', provider: 'openai',
      project: '/Users/test/ws/project/running', lane: 'running', status: 'running', actionLabel: 'Watch',
      goal: 'Running browser checks.', lastActivity: new Date(now - i * 1000).toISOString(),
    }));
    await routeMobileApi(page, { standupSessions: sessions });
    await page.goto(`${getBaseURL()}/m/`);

    // A bucket with nothing in it draws exactly one line, and no section headers at all.
    const recent = page.locator('.home-counts .home-count').nth(2);
    await expect(recent).toContainText('0');
    await recent.click();
    await expect(recent).toHaveAttribute('aria-pressed', 'true');
    await expect(page.locator('#status-body .empty-state')).toHaveCount(1);
    await expect(page.locator('#status-body .empty-state')).toHaveText('No recent sessions.');
    await expect(page.locator('#status-body [data-home-section]')).toHaveCount(0);
  });

  // Moved out of mobile-home-layout.spec.js (same fixture shape as that file's `fixture()`),
  // where the assertion had been "tapping Needs you scrolls that section into view".
  test('counts row: tapping Needs you filters the list to that bucket in view', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 664 });
    const sessions = [
      card('run-1', 'running'),
      card('run-2', 'running'),
      card('need-1', 'needs_you', { worktreeStatus: { branch: 'feature/x', dirtyFiles: 2, unmergedCommits: 1 } }),
      ...Array.from({ length: 4 }, (_, i) => card(`rec-${i + 1}`, 'recent')),
    ];
    const api = await routeMobileApi(page, { standupSessions: sessions });
    expect(api).toBeTruthy();
    await page.goto(`${getBaseURL()}/m/`);
    await expect(page.locator('#status-content .section-block').first()).toBeVisible();

    await page.locator('.home-count.needs').click();
    await expect(page.locator('.home-count.needs')).toHaveAttribute('aria-pressed', 'true');
    await expect(page.locator('.home-count.needs')).toHaveClass(/selected/);
    await expect(page.locator('#status-body [data-home-section="running"]')).toHaveCount(0);
    await expect(page.locator('#status-body [data-home-section="recent"]')).toHaveCount(0);
    await expect(page.locator('#status-body [data-home-section="needs_you"]')).toHaveCount(1);
    const inView = await page.evaluate(() => {
      const main = document.querySelector('#app-main').getBoundingClientRect();
      const t = document.querySelector('#home-section-needs_you').getBoundingClientRect();
      return t.top >= main.top - 1 && t.top < main.bottom;
    });
    expect(inView).toBe(true);
  });
});
