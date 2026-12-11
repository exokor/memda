// @ts-check
// The landing queue's client surfaces, driven through the app's OWN render functions
// against the real public/css/app.css:
//
//   * the desktop sidebar's landing chip (`.landing-queue-chip`, a SIBLING of the amber git badge)
//     — including the guard case: a
//     CLEAN branch that is #1 in the queue still shows its position — and NO conflict-radar part
//     (the radar lives only in the details panel, never on the row);
//   * the Worktrees panel's "Landing queue" section and its "Run queue" button in both runner states
//     (a live runner from `GET /api/landing/status`, and a 409 from `POST /api/landing/run`);
//   * the phone chip, which must carry the byte-identical text (phone parity rule).
//
// Every HTTP route the surfaces touch is mocked — no landing runner is ever started.
const { test, expect } = require('@playwright/test');
const { getBaseURL, openCTM, installRenderIsolation } = require('../helpers/terminal-helpers');

installRenderIsolation(test);

const REPO = '/repo';
const LANDING_STATE = { runner: null, runStatus: 409, runBody: null, statusProbes: [], runBodies: [] };

function landingStatusBody() {
  return {
    ok: true,
    repo: REPO,
    queue: { depth: 1, order: ['job-1'] },
    runner: LANDING_STATE.runner,
    jobs: [{ id: 'job-1', branch: 'feat/a', state: 'queued', eta_s: null }],
    radar: { max: null, atLeastL2: null, unknown: null },
    forSession: {},
  };
}

// The worktrees list is one repo with a single main worktree: that is the repo the panel must probe.
async function installLandingRoutes(page) {
  // Reset the shared evidence arrays: `LANDING_STATE` is module-scoped and every test installs the
  // same routes, so a stale probe from a previous test would make the assertions vacuous.
  LANDING_STATE.statusProbes.length = 0;
  LANDING_STATE.runBodies.length = 0;
  await page.route('**/api/worktrees**', async (route) => {
    const url = new URL(route.request().url());
    if (url.pathname === '/api/worktrees/inventory') {
      return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ worktrees: [], branches: [], counts: {} }) });
    }
    return route.fulfill({
      status: 200, contentType: 'application/json',
      body: JSON.stringify({
        worktrees: [{ path: REPO, branch: 'main', isMain: true, state: 'clean', ahead: 0, behind: 0, dirtyFiles: 0, unmergedCommits: 0 }],
        cwd: REPO, counts: { total: 1, clean: 1 }, mainRemote: { branch: 'main', remote: 'origin', ahead: 0, behind: 0, state: 'synced' },
      }),
    });
  });
  await page.route('**/api/landing/status**', async (route) => {
    LANDING_STATE.statusProbes.push(new URL(route.request().url()).searchParams.get('repo'));
    return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(landingStatusBody()) });
  });
  await page.route('**/api/landing/run**', async (route) => {
    LANDING_STATE.runBodies.push(route.request().postDataJSON());
    return route.fulfill({
      status: LANDING_STATE.runStatus, contentType: 'application/json',
      body: JSON.stringify(LANDING_STATE.runBody || { ok: false, error: 'runner_live' }),
    });
  });
}

async function revealSidebar(page) {
  await page.evaluate(() => {
    state.sidebarCollapsed = false;
    state.sidebarManuallyHidden = false;
    document.getElementById('sidebar')?.classList.remove('collapsed');
    const handle = document.getElementById('sidebar-resize');
    if (handle) handle.style.display = '';
    const welcome = document.getElementById('welcome');
    if (welcome) welcome.style.display = 'none';
    const area = document.getElementById('terminal-area');
    if (area) {
      for (const child of Array.from(area.children)) {
        if (child.id && /-panel$/.test(child.id)) { child.classList.remove('active'); child.style.display = 'none'; }
      }
    }
  });
}

// A workspaceTracking row the presenter renders as a fresh, matching, CLEAN snapshot — so the amber
// attention gate stays closed and only the landing parts can produce a badge. The `landing` view is
// carried ON the tracking object (SessionWorkspaceTracking.trackingForSession reads
// `session.meta.workspaceTracking`, and present() normalises `tracking.landing`).
function cleanTracking(branch, landing) {
  return {
    sessionEpoch: 1, selectionVersion: 1,
    workspaceKey: 'repo-a', workspaceIncarnation: 'v2:1:1',
    landing,
    selection: { workspaceKey: 'repo-a', workspaceIncarnation: 'v2:1:1', path: `/repo/${branch}`, evidence: 'executor-cwd', observedAt: '2026-10-26T00:00:00.000Z' },
    git: {
      workspaceKey: 'repo-a', workspaceIncarnation: 'v2:1:1', state: 'known', freshness: 'fresh', errorCode: null,
      checkout: { kind: 'branch', branch, ref: `refs/heads/${branch}`, oid: 'a'.repeat(40) },
      tracked: { state: 'known', dirtyPaths: 0, staged: 0, unstaged: 0, conflicts: 0 },
      integration: { state: 'known', patchUniqueCommits: 0, baseRef: 'main', mergeEffect: 'unchanged' },
      collectedAt: '2026-10-26T00:00:00.000Z',
    },
  };
}

async function seedLandingRows(page) {
  return page.evaluate(({ a, b, c }) => {
    const now = Date.now();
    const add = (id, meta) => {
      const container = document.createElement('div');
      container.id = 'term-' + id;
      document.getElementById('terminal-area').appendChild(container);
      state.sessions.set(id, { meta: { id, cmd: '/bin/zsh', cwd: '/repo', createdAt: now, lastActivity: now, ...meta }, container });
      if (!state.tabOrder.includes(id)) state.tabOrder.push(id);
    };
    // A: #1 in the queue with an L3 conflict. C: no queue position, but the same L3 radar — the
    // radar part must render on its own. B: no landing at all.
    add('landing-a', { label: 'Landing A', branch: 'feat/a', workspaceTracking: a });
    add('landing-b', { label: 'Landing B', branch: 'feat/b', workspaceTracking: b });
    add('landing-c', { label: 'Landing C', branch: 'feat/c', workspaceTracking: c });
    activeListExpanded = true;
    state.activeTab = 'landing-a';
    renderSessionList(true);
  }, {
    a: cleanTracking('feat/a', { jobId: 'job-1', state: 'queued', position: 1, total: 1, eta_s: null, radar: { max: 'L3', with: [{ session: 'landing-c', branch: 'feat/c', level: 'L3' }] } }),
    b: cleanTracking('feat/b', null),
    c: cleanTracking('feat/c', { jobId: null, state: null, position: null, total: 1, eta_s: null, radar: { max: 'L3', with: [{ session: 'landing-a', branch: 'feat/a', level: 'L3' }] } }),
  });
}

const badgeText = (page, id, selector) => page.evaluate(({ id, selector }) => {
  const row = document.querySelector(`#session-list .session-item[data-session-id="${id}"]`);
  const node = row && row.querySelector(selector);
  return node ? node.textContent : null;
}, { id, selector });

test.describe('landing queue chips', () => {
  test('the desktop badge carries the queue part only, and only for sessions the server spoke about', async ({ page }) => {
    await installLandingRoutes(page);
    await openCTM(page);
    await revealSidebar(page);
    await seedLandingRows(page);

    // The queue chip renders on a CLEAN branch (the attention guard would otherwise return ''), and
    // the row text is the place in line — no duration.
    await expect.poll(() => badgeText(page, 'landing-a', '.landing-queue-chip')).toBe('⇡#1/1');
    // …and it came from the ONE shared module this page's own <script> tag loads,
    // not from a private copy: the page global is the module's frozen API.
    expect(await page.evaluate(() => typeof window.CTMLandingChipText?.queueText)).toBe('function');
    // A landing-only row has NO amber git badge beside it.
    expect(await badgeText(page, 'landing-a', '.worktree-attn-badge')).toBe(null);
    // An L3 radar never renders on the row: not beside a queue chip, and not on its own.
    await expect.poll(() => badgeText(page, 'landing-c', '.landing-queue-chip')).toBe(null);
    expect(await badgeText(page, 'landing-a', '.wt-radar')).toBe(null);
    expect(await badgeText(page, 'landing-c', '.wt-radar')).toBe(null);
    expect(await badgeText(page, 'landing-c', '.worktree-attn-badge')).toBe(null);
    // `landing: null` renders no landing chrome at all.
    await expect.poll(() => badgeText(page, 'landing-b', '.landing-queue-chip')).toBe(null);

    const tooltips = await page.evaluate(() => {
      const row = document.querySelector('#session-list .session-item[data-session-id="landing-a"]');
      return row ? row.querySelector('.landing-queue-chip')?.getAttribute('title') : null;
    });
    expect(tooltips).not.toContain('radar');
  });

  test('the Run queue button is disabled for a live runner, and a 409 disables it with the runner\'s job', async ({ page }) => {
    LANDING_STATE.runner = null;
    LANDING_STATE.runStatus = 409;
    LANDING_STATE.runBody = { ok: false, error: 'runner_live', runner: { pid: 4242, jobId: 'job-7', host: 'box', startedAt: '2026-10-26T00:00:00.000Z', heartbeatAt: '2026-10-26T00:00:05.000Z', alive: true } };
    await installLandingRoutes(page);
    await openCTM(page);
    await page.evaluate(() => _activateSpecialPanel('worktrees'));

    const section = page.locator('#wt-landing-section');
    await expect.poll(() => section.count()).toBe(1);
    // `_wtRenderLandingSection` paints the title synchronously and fills from an UN-AWAITED fetch, so
    // the body assertions must retry (a bare `textContent()` snapshot races the response). The
    // section probe is recorded in the route handler, which — being the first observable effect of
    // the fill — proves the request was issued and answered by our mock.
    await expect(section).toContainText('1 queued');
    await expect(section).toContainText('feat/a');
    // The section probes the repo the panel itself listed — not a hard-coded one.
    expect(LANDING_STATE.statusProbes.length).toBeGreaterThan(0);
    expect(LANDING_STATE.statusProbes.every((repoProbe) => repoProbe === REPO)).toBe(true);

    const run = page.locator('#wt-landing-section .wt-landing-run');
    await expect(run).toHaveText('Run queue');
    await expect(run).toBeEnabled();
    await run.click();
    // The mocked 409 names a live runner, so the button takes that same disabled state.
    await expect(run).toHaveText('Runner live (job job-7)');
    await expect(run).toBeDisabled();
    expect(LANDING_STATE.runBodies).toContainEqual({ repo: REPO });
  });

  test('a runner the status call already reports live disables the button on first paint', async ({ page }) => {
    LANDING_STATE.runner = { pid: 99, jobId: 'job-9', host: 'box', startedAt: '2026-10-26T00:00:00.000Z', heartbeatAt: '2026-10-26T00:00:05.000Z', alive: true };
    await installLandingRoutes(page);
    await openCTM(page);
    await page.evaluate(() => _activateSpecialPanel('worktrees'));

    const run = page.locator('#wt-landing-section .wt-landing-run');
    await expect(run).toHaveText('Runner live (job job-9)');
    await expect(run).toBeDisabled();
    LANDING_STATE.runner = null;
  });

  test('the phone card shows the same landing text as the desktop chip', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await page.addInitScript(() => {
      window.__CTM_MOBILE_TEST_DISABLE_SW = true;
      window.__CTM_MOBILE_TEST_DISABLE_WS = true;
    });
    await page.route('**/api/**', (route) => route.fulfill({ status: 200, contentType: 'application/json', body: '{}' }));
    await page.route('**/api/auth/me', (route) => route.fulfill({
      status: 200, contentType: 'application/json',
      body: JSON.stringify({ auth: { authenticated: true, isLoopback: false, deviceId: 'device_phone', tokenLabel: 'Owner iPhone', scopes: ['read', 'respond', 'create'], stepUpFresh: false, source: 'device-token' } }),
    }));
    await page.route('**/api/instance/manifest', (route) => route.fulfill({
      status: 200, contentType: 'application/json',
      body: JSON.stringify({ ok: true, instanceId: 'ctm_test', identity: { instanceId: 'ctm_test' } }),
    }));
    // The private scope reads auth + manifest in ONE atomic request; the
    // catch-all '**/api/**' above would otherwise answer it with `{}` and leave the phone
    // unverified (`privateStateSnapshot().ready` stays false).
    await page.route('**/api/auth/identity', (route) => route.fulfill({
      status: 200, contentType: 'application/json',
      body: JSON.stringify({ ok: true, auth: { authenticated: true, isLoopback: false, deviceId: 'device_phone', tokenLabel: 'Owner iPhone', scopes: ['read', 'respond', 'create'], stepUpFresh: false, source: 'device-token' }, manifest: { ok: true, instanceId: 'ctm_test', identity: { instanceId: 'ctm_test' } } }),
    }));
    await page.route('**/api/auth/ws-ticket', (route) => route.fulfill({
      status: 200, contentType: 'application/json',
      body: JSON.stringify({ ok: true, ticket: 'ticket-phone', expiresAt: Date.now() + 30_000 }),
    }));
    await page.route('**/api/sessions/standup**', (route) => route.fulfill({
      status: 200, contentType: 'application/json',
      body: JSON.stringify({
        generatedAt: new Date().toISOString(), counts: { total: 2 }, lanes: [],
        sessions: [
          // The same input the desktop test asserts: `⇡#1/1 ⚠L3 ×1`.
          { id: 'phone-landing', title: 'Landing A', agent: 'claude', provider: 'anthropic', model: 'claude-sonnet-4-6', project: REPO, branch: 'feat/a', lane: 'continue_later', status: 'idle', actionKind: '', actionLabel: 'Open', lastActivity: new Date().toISOString(), workspaceTracking: cleanTracking('feat/a', { jobId: 'job-1', state: 'queued', position: 1, total: 1, eta_s: null, radar: { max: 'L3', with: [{ session: 'phone-other', branch: 'feat/c', level: 'L3' }] } }) },
          { id: 'phone-quiet', title: 'Quiet row', agent: 'claude', provider: 'anthropic', model: 'claude-sonnet-4-6', project: REPO, branch: 'feat/b', lane: 'continue_later', status: 'idle', actionKind: '', actionLabel: 'Open', lastActivity: new Date().toISOString(), workspaceTracking: cleanTracking('feat/b', null) },
        ],
      }),
    }));
    await page.route('**/api/projects', (route) => route.fulfill({ status: 200, contentType: 'application/json', body: '[]' }));

    await page.goto(`${getBaseURL()}/m/`, { waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => !!window.__CTM_MOBILE_TEST__?.handleWsMessage);
    await expect.poll(() => page.evaluate(() => window.__CTM_MOBILE_TEST__?.privateStateSnapshot?.().ready === true)).toBe(true);

    // The SESSION ROW carries the landing mark. (`.session-diff-chip` mounts only in the worktree
    // SHEET — `sessionDiffTags` inside renderWorktreeSummary — so it is not a row locator.)
    const mark = page.locator('.session-row[data-open-session="phone-landing"] .row-diff-mark.landing');
    await expect(mark).toHaveText('⇡#1/1');
    // The phone page loads the same module through its own <script> tag (`/js/landing-chip-text.js`).
    expect(await page.evaluate(() => typeof window.CTMLandingChipText?.queueText)).toBe('function');
    await expect(page.locator('.session-row[data-open-session="phone-quiet"] .row-diff-mark.landing')).toHaveCount(0);
    // …and no sheet chip until the worktree sheet is opened for that session.
    await expect(page.locator('.session-diff-chip.landing')).toHaveCount(0);
  });
});
