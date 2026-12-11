// @ts-check

// Phone private-data pause SELF-HEAL scenarios.
//
// These three scenarios lived inside the size-frozen `scenarios/mobile-pwa.spec.js` until that file hit its
// line freeze, so they moved here together with the one helper they alone use
// (`capturePrivatePausedEvidence`) and the minimal route fixture below. Nothing about their behaviour
// changed in the move: the assertions, the copy, the attributes and the timing are unchanged.
//
// The fixture stubs ONLY the reads these scenarios issue. The phone shell boot needs `/api/auth/me`,
// `/api/auth/identity`, `/api/sessions/standup`, `/api/phone/health`, `/api/remote/submissions`,
// `/api/models/delegate-prefs` and `/api/sessions/<id>/lead-model/request`; opening a transcript needs
// `/api/session/messages` and `/api/session/prompts`; the blocked surface reads `/api/projects`, and the
// "never signs the phone out" assertions read the `/api/auth/logout-local` counter. Everything else the
// shell asks for (`/api/settings`, `/api/hub-bridge/grants`, `/api/owner-asks`, `/api/phone/return-receipt`)
// is deliberately left unmocked, exactly as the sibling mobile specs leave it -- it is answered by the
// harness's own fresh dev server.

const { test, expect } = require('@playwright/test');
const fs = require('fs');
const path = require('path');
const { getBaseURL, installRenderIsolation } = require('../helpers/terminal-helpers');
installRenderIsolation(test);

async function json(route, body, status = 200) {
  await route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });
}

function mobileSessionRow(page, sessionId) {
  return page.locator(`.session-row[data-open-session="${sessionId}"]`);
}

// The phone transcript layout is chosen
// by the ONE `#detail-timeline-toggle` group -- two fixed-label segments (`By prompt` / `Full log`) whose
// state rides on `aria-pressed`. A segment tap SETS its mode, so unlike the retired label-flipping chip it
// is idempotent.
async function setPhoneLayout(page, mode) {
  const segment = page.locator(`#detail-timeline-toggle [data-timeline-mode="${mode}"]`);
  await expect(segment).toHaveCount(1);
  await segment.click();
  await expect(segment).toHaveAttribute('aria-pressed', 'true');
}

// The phone-private-pause fixture: the phone shell boot + the open transcript, and nothing else. `auth`,
// `standupSessions` and `sessionPrompts` may be overridden; `identityHandler` and `sessionMessagesHandler`
// take over their route entirely (the scenarios below use them to control the identity verify and to mint
// an ETag validator).
async function routePrivateApi(page, options = {}) {
  let identityRequests = 0;
  let sessionMessagesRequests = 0;
  let logoutLocalRequests = 0;
  const authPayload = {
    authenticated: true,
    isLoopback: false,
    deviceId: 'device_phone',
    tokenLabel: 'Owner iPhone',
    scopes: ['read', 'respond', 'create'],
    stepUpFresh: false,
    source: 'device-token',
    ...(options.auth || {}),
  };
  const standupSessions = options.standupSessions || [
    {
      id: 'session-waiting',
      title: 'phone access',
      agent: 'claude',
      provider: 'anthropic',
      model: 'claude-sonnet-4-6',
      project: '/Users/test/ws/project/phone',
      branch: 'phone',
      lane: 'needs_user',
      status: 'waiting_input',
      actionKind: 'approval_needed',
      actionLabel: 'Respond',
      recommendation: 'Approval needed: npm test',
      goal: 'Run npm test before commit?',
      evidence: ['waiting input', 'branch phone'],
      lastActivity: new Date().toISOString(),
    },
    {
      id: 'session-running',
      title: 'render tests',
      agent: 'codex',
      provider: 'openai',
      model: 'gpt-5.5',
      project: '/Users/test/ws/project/render',
      lane: 'running',
      status: 'running',
      actionLabel: 'Open',
      goal: 'Running browser checks',
      evidence: ['running'],
      lastActivity: new Date(Date.now() - 120000).toISOString(),
    },
    {
      id: 'session-ready',
      title: 'auth cleanup',
      agent: 'claude',
      model: 'claude-haiku-4-5',
      project: '/Users/test/ws/project/auth',
      branch: 'auth-cleanup',
      lane: 'ready_review',
      status: 'idle',
      actionLabel: 'Review',
      goal: 'Ready for review',
      evidence: ['worktree 2 dirty'],
      lastActivity: new Date(Date.now() - 3600000).toISOString(),
    },
  ];
  const standupCounts = options.standupCounts || standupSessions.reduce((counts, session) => {
    const lane = session.lane || session.status || 'continue_later';
    counts.total += 1;
    counts[lane] = (counts[lane] || 0) + 1;
    return counts;
  }, { total: 0, needs_user: 0, running: 0, ready_review: 0, continue_later: 0 });
  const sessionPrompts = options.sessionPrompts || [
    { text: 'First historical prompt', timestamp: '2026-05-17T01:00:00.000Z' },
    { text: 'Second historical prompt', timestamp: '2026-05-17T01:01:00.000Z' },
    { text: '  Third historical prompt\nwith detail  ', timestamp: '2026-05-17T01:02:00.000Z' },
  ];
  // The harness's own switches: a spec must opt IN to the service worker or to a real websocket, never the
  // other way round (the sibling mobile specs default them off the same way).
  if (options.enableServiceWorker !== true) {
    await page.addInitScript(() => {
      window.__CTM_MOBILE_TEST_DISABLE_SW = true;
    });
  }
  if (options.disableWs !== false) {
    await page.addInitScript(() => {
      window.__CTM_MOBILE_TEST_DISABLE_WS = true;
    });
  }
  await page.route('**/api/auth/me', async (route) => json(route, { auth: { ...authPayload } }));
  // The ONE atomic read that answers what `/api/auth/me` + `/api/instance/manifest` used to
  // answer as a three-request bracket: the private scope's prepare and every verify go through it. A
  // `identityHandler` owns the answer outright, so a scenario can gate it (503 / never-answered / 401).
  await page.route('**/api/auth/identity', async (route) => {
    identityRequests += 1;
    if (options.identityHandler) return options.identityHandler(route, { requestNumber: identityRequests });
    return json(route, {
      ok: true,
      auth: { ...authPayload },
      manifest: { ok: true, instanceId: 'ctm_test', identity: { instanceId: 'ctm_test' } },
    });
  });
  await page.route('**/api/auth/logout-local', async (route) => {
    logoutLocalRequests += 1;
    return json(route, { ok: true });
  });
  await page.route('**/api/sessions/standup**', async (route) => json(route, {
    generatedAt: new Date().toISOString(),
    counts: standupCounts,
    lanes: [],
    sessions: standupSessions,
  }));
  await page.route('**/api/phone/health', async (route) => json(route, options.phoneHealth || {
    ok: true,
    level: 'ok',
    state: 'ready',
    title: 'Phone ready',
    message: 'This phone can use direct browser access. Optional relay or notification setup can be finished later.',
    diagnostic_level: 'warning',
    can_act_now: true,
    blocking_sections: [],
    degraded_enhancements: [],
    current_origin: new URL(route.request().url()).origin,
    updated_at: Date.now(),
    sections: [],
  }));
  await page.route('**/api/remote/submissions**', async (route) => json(route, { ok: true, submissions: [] }));
  await page.route('**/api/models/delegate-prefs**', async (route) => json(route, {
    effective: { lane: 'native', model: 'sonnet', route_id: '', identity_id: '', display: '', source: 'vendor' },
    ladder: [{ rung: 'session', value: null }, { rung: 'default', value: null }, { rung: 'vendor', value: { lane: 'native', model: 'sonnet' } }],
  }));
  await page.route('**/api/sessions/*/lead-model/request', async (route) => json(route, { request: null }));
  await page.route('**/api/session/messages**', async (route) => {
    sessionMessagesRequests += 1;
    if (options.sessionMessagesHandler) {
      await options.sessionMessagesHandler(route, { requestNumber: sessionMessagesRequests, url: route.request().url() });
      return;
    }
    return json(route, options.sessionMessages || [
      { role: 'user', text: 'Please implement the phone access UI.', timestamp: new Date().toISOString() },
      { role: 'assistant', text: 'I added the mobile PWA shell and tests.', timestamp: new Date().toISOString() },
    ]);
  });
  await page.route('**/api/session/prompts**', async (route) => json(route, {
    sessionId: new URL(route.request().url()).searchParams.get('id') || 'session-test',
    source: 'test',
    prompts: sessionPrompts,
    count: sessionPrompts.length,
    cacheAvailable: true,
    cacheFresh: true,
    stale: false,
  }));
  await page.route('**/api/projects', (route) => json(route, [
    { id: 'tools', path: '/Users/test/ws/project', exists: true },
    { id: 'phone', path: '/Users/test/ws/project/phone', exists: true },
  ]));
  return {
    identityRequests: () => identityRequests,
    sessionMessagesRequests: () => sessionMessagesRequests,
    logoutLocalRequests: () => logoutLocalRequests,
  };
}

// Evidence:
// the before/after PNGs at 390x844 are captured by the SCENARIOS themselves (never a second harness) and
// only when CTM_EVIDENCE_PNG=1, so a normal run writes nothing into the tree. `requests` is the
// per-/api request receipt (path, status or 'timeout', error code) the check asks for; the png is `<name>.png`
// (e.g. after-heal-390x844) and the receipt `<prefix>-requests.json` (e.g. before-requests).
const PRIVATE_PAUSED_EVIDENCE_DIR = path.join(__dirname, '..', '..', '..', 'docs', 'evidence', 'phone-private-paused');
async function capturePrivatePausedEvidence(page, testInfo, name, requests = null) {
  if (String(process.env.CTM_EVIDENCE_PNG || '') !== '1') return null;
  fs.mkdirSync(PRIVATE_PAUSED_EVIDENCE_DIR, { recursive: true });
  const file = path.join(PRIVATE_PAUSED_EVIDENCE_DIR, `${name}.png`);
  await page.screenshot({ path: file });
  if (requests) {
    fs.writeFileSync(path.join(PRIVATE_PAUSED_EVIDENCE_DIR, `${name.replace(/-390x844$/, '')}-requests.json`), `${JSON.stringify(requests, null, 2)}\n`);
  }
  await testInfo.attach(`${name}.png`, { path: file, contentType: 'image/png' });
  return file;
}

test.describe('Phone private-data pause self-heal', () => {
  // The reported incident: the identity read that guards a private transcript read answers a RETRYABLE
  // 503 (the jammed database worker's shape), so the scope's verification does not prove the lease and
  // the read fails transiently. Before this change the phone threw `private_scope_changed` and left the
  // red "Private phone data is paused" sentence over the rows for good. It must now paint NO red text,
  // register exactly ONE re-run, and render the transcript when that re-run lands.
  test('a transient identity answer heals the phone detail view with no red text', async ({ page }, testInfo) => {
    await page.setViewportSize({ width: 390, height: 844 });
    let identityReads = 0;
    const routes = await routePrivateApi(page, {
      identityHandler: async (route) => {
        identityReads += 1;
        // Read 1 is the open's own prepare (the phone becomes ready). Read 2 is the VERIFY the first
        // transcript read issues: the identity check is retryable, so it answers 503 -- an OPERATION
        // failure, never an identity verdict. Read 3 answers normally.
        if (identityReads === 2) {
          return json(route, {
            error: 'unauthorized',
            auth_error: 'device_token_lookup_failed',
            retryable: true,
            message: 'CTM could not verify this phone token yet. Retrying without signing out.',
          }, 503);
        }
        return json(route, {
          ok: true,
          auth: {
            authenticated: true, isLoopback: false, deviceId: 'device_phone', tokenLabel: 'Owner iPhone',
            scopes: ['read', 'respond', 'create'], stepUpFresh: false, source: 'device-token',
          },
          manifest: { ok: true, instanceId: 'ctm_test', identity: { instanceId: 'ctm_test' } },
        });
      },
    });

    await page.goto(`${getBaseURL()}/m/`, { waitUntil: 'domcontentloaded' });
    await mobileSessionRow(page, 'session-running').click();
    // The By-prompt segment exists only once the timeline carries prompt rows; the behaviour
    // asserted below is layout-independent, so an absent toggle is not a failure here.
    const promptSegment = page.locator('#detail-timeline-toggle [data-timeline-mode="prompt"]');
    if (await promptSegment.count()) await setPhoneLayout(page, 'prompt');

    // The transient identity answer is never mislabelled as an identity change, and nothing red
    // is painted over (or instead of) the rows.
    await expect.poll(() => identityReads).toBeGreaterThanOrEqual(2);
    await expect(page.locator('#detail-messages')).not.toContainText('Private phone data is paused');
    await expect(page.locator('#detail-messages .error-state')).toHaveCount(0);
    expect(await page.evaluate(() => window.__CTM_MOBILE_TEST__.privateStateSnapshot().status.status)).toBe('ready');

    // Exactly one re-run is armed and it heals -- the transcript renders and the pill settles.
    // No deadline option: the poll waits on the condition under the project's own expect guard, so a busy
    // host cannot turn a healthy app into a failure (tools/test-timing-lint.js).
    await expect.poll(() => identityReads).toBeGreaterThanOrEqual(3);
    await expect(page.locator('#detail-messages')).toContainText('mobile PWA shell');
    await expect(page.locator('#detail-messages .error-state')).toHaveCount(0);
    expect(routes.logoutLocalRequests()).toBe(0);
  });

  // The reported
  // incident, replayed. The identity read guarding the open transcript NEVER ANSWERS, so the app's own read
  // deadline (30-60 s, private-api.js) is what ends it -- the status-0 "no response" shape the scope
  // already treats as an operation failure. This branch names it `private_verify_unavailable`, paints nothing
  // red, and heals when the read answers; the old behaviour called it `private_scope_changed`, prefixed the
  // bare red sentence, and kept it there.
  test('an identity read that never answers heals the phone detail view with no red text', async ({ page }, testInfo) => {
    test.setTimeout(150000);   // an unanswered read ends at the app's own 30-60 s deadline, not the file's 60 s default
    await page.setViewportSize({ width: 390, height: 844 });
    const requests = [];
    let stalled = false;
    let aborted = false;        // the app's OWN read deadline has ended an identity read
    let readsAfterAbort = 0;    // identity reads ISSUED after that abort: the app's failure path reacted
    page.on('response', (res) => { requests.push({ path: new URL(res.url()).pathname, status: res.status() }); });
    page.on('requestfailed', (req) => {
      const path = new URL(req.url()).pathname;
      requests.push({ path, status: 'timeout', error: req.failure()?.errorText || '' });
      if (path === '/api/auth/identity') aborted = true;
    });
    let releaseStall = () => {};
    const stallGate = new Promise((resolve) => { releaseStall = resolve; });
    const identityAborts = () => requests.filter((r) => r.path === '/api/auth/identity' && r.status === 'timeout').length;
    const identityAnswers = () => requests.filter((r) => r.path === '/api/auth/identity' && r.status === 200).length;
    const routes = await routePrivateApi(page, {
      // The incident: the check is never ANSWERED (the jammed DB owner). This handler never aborts a request
      // itself -- the app's own deadline does -- so the status-0 "no response" shape is the only one possible.
      identityHandler: async (route) => {
        if (aborted) readsAfterAbort += 1;   // issued AFTER the app's own deadline ended its predecessor
        if (stalled) await stallGate;
        try {
          return await json(route, { ok: true, auth: { authenticated: true, isLoopback: false, deviceId: 'device_phone', tokenLabel: 'Owner iPhone', scopes: ['read', 'respond', 'create'], stepUpFresh: false, source: 'device-token' }, manifest: { ok: true, instanceId: 'ctm_test', identity: { instanceId: 'ctm_test' } } });
        } catch { /* expected: the app already aborted this read at its own deadline */ return undefined; }
      },
      // A validator, the way the real server mints one: the pill settles to 'verified' only for a read the
      // phone can prove current, so the mock must be able to say "these are the rows".
      sessionMessagesHandler: async (route) => route.fulfill({
        status: 200,
        contentType: 'application/json',
        headers: { ETag: '"stall-heal"' },
        body: JSON.stringify([
          { role: 'user', text: 'Please implement the phone access UI.', timestamp: '2026-11-30T19:00:00.000Z' },
          { role: 'assistant', text: 'I added the mobile PWA shell and tests.', timestamp: '2026-11-30T19:00:01.000Z' },
        ]),
      }),
    });

    await page.goto(`${getBaseURL()}/m/`, { waitUntil: 'domcontentloaded' });
    await expect(mobileSessionRow(page, 'session-running')).toBeVisible();
    stalled = true;
    await mobileSessionRow(page, 'session-running').click();
    // The By-prompt view is the reported screen; the assertion below is layout-independent.
    const promptSegment = page.locator('#detail-timeline-toggle [data-timeline-mode="prompt"]');
    if (await promptSegment.count()) await setPhoneLayout(page, 'prompt');
    await expect(page.locator('#detail-messages')).toContainText('mobile PWA shell');   // the rows it already has

    // The verify ended with no answer (status 0), so the phone must NOT say "Private phone data is
    // paused", paint no error surface, and leave the lease alone. This poll passes only once the app's own
    // deadline aborted the read, so the failure below is always a real one, never a timing coincidence.
    await expect.poll(identityAborts).toBeGreaterThanOrEqual(1);
    // A CAUSAL BARRIER, never a delay: that abort IS the app's own deadline, and the only way a further
    // identity read gets issued is the app's failure path deciding to re-check. Waiting on that
    // counter means the absence assertions below describe what the app painted IN RESPONSE to the
    // transient failure, on any host and however slow, instead of what a sleeping host left on screen.
    await expect.poll(() => readsAfterAbort).toBeGreaterThanOrEqual(1);
    await expect(page.locator('#detail-messages')).not.toContainText('Private phone data is paused');
    await expect(page.locator('#detail-messages .error-state')).toHaveCount(0);
    await expect(page.locator('#detail-messages [data-detail-notice]')).toHaveCount(0);
    expect(await page.evaluate(() => window.__CTM_MOBILE_TEST__.privateStateSnapshot().status.status)).toBe('ready');

    // The check answers again (the stall lifts -- the read the re-run issues is served).
    stalled = false;
    const answersBeforeRelease = identityAnswers();   // captured synchronously before the gate lifts: no race
    releaseStall();
    await expect(page.locator('#detail-messages')).toContainText('mobile PWA shell');
    await expect(page.locator('#detail-freshness')).toBeHidden();
    await expect(page.locator('#detail-messages .error-state')).toHaveCount(0);
    await expect(page.locator('#detail-messages [data-detail-notice]')).toHaveCount(0);
    await expect.poll(identityAnswers).toBeGreaterThan(answersBeforeRelease);   // and the re-run's read was ANSWERED
    expect(await page.evaluate(() => window.__CTM_MOBILE_TEST__.privateStateSnapshot().status.status)).toBe('ready');
    expect(routes.logoutLocalRequests()).toBe(0);
    await capturePrivatePausedEvidence(page, testInfo, 'after-heal-390x844');
  });

  // The GENUINE pause -- a
  // real identity verdict, not a slow check. The security boundary holds: a verify answered 401
  // still calls rejectFor, so the lease retires, the private surfaces come down and the detail view
  // closes. What the owner must be left with is ONE honest surface with ONE control and NO stale red
  // line over the rows it can no longer refresh (the reported incident's exact symptom).
  // Reachability note (this dev instance): with the lease retired there is no
  // `#detail-messages` on screen, so the notice cannot be the visible surface in this state -- the
  // blocked card is, and its control carries the SAME `data-private-scope-retry` attribute the notice
  // uses. The notice itself (copy + label + renderer) is covered by tests/phone-session-unreachable.test.js
  // and by public/m/transcript-retry.js's createDetailPauseSync.
  test('a genuine identity refusal leaves one honest surface, one tap, and no stale red line', async ({ page }, testInfo) => {
    await page.setViewportSize({ width: 390, height: 844 });
    // The scope's settled-ok verify-reuse window is a PRODUCTION timer (1000 ms, public/js/private-state-scope.js
    // VERIFY_REUSE_MS), so this scenario drives the page clock: page.clock.install() leaves it flowing in real
    // time (page load and rendering keep working) and runFor() ticks it on demand -- the repo's phone-spec idiom
    // (tests/rendering/helpers/phone-scroll-nav-fixture.js). Installed before the first navigation so the boot
    // document is the clock-bearing one.
    await page.clock.install();
    const okAuth = {
      authenticated: true, isLoopback: false, deviceId: 'device_phone', tokenLabel: 'Owner iPhone',
      scopes: ['read', 'respond', 'create'], stepUpFresh: false, source: 'device-token',
    };
    let moved = false;
    const identity = (route) => (moved
      ? json(route, { error: 'unauthorized', auth_error: 'unauthorized', message: 'Sign in again.' }, 401)
      : json(route, { ok: true, auth: okAuth, manifest: { ok: true, instanceId: 'ctm_test', identity: { instanceId: 'ctm_test' } } }));
    await routePrivateApi(page, { identityHandler: async (route) => identity(route) });

    await page.goto(`${getBaseURL()}/m/`, { waitUntil: 'domcontentloaded' });
    await mobileSessionRow(page, 'session-running').click();
    await expect(page.locator('#detail-messages')).toContainText('mobile PWA shell');

    // The origin's identity starts refusing this phone; the app's own return path (a bfcache restore)
    // re-reads the open transcript at once, and that read's identity verify proves it. The clock tick
    // expires the scope's 1000 ms settled-ok verify-reuse window (a reused verify issues NO request at
    // all), so the verify really reads the route -- advanced by the fake clock, never by a sleeping test.
    moved = true;
    await page.clock.runFor(1500);
    await page.evaluate(() => window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true })));

    // (the reachable half): the scope is blocked with a GENUINE code, the private surfaces are
    // down, and nothing red is left behind over the rows.
    await expect.poll(() => page.evaluate(() => window.__CTM_MOBILE_TEST__.privateStateSnapshot().status.code)).toBe('unauthorized');
    expect(await page.evaluate(() => window.__CTM_MOBILE_TEST__.privateStateSnapshot().ready)).toBe(false);
    await expect(page.locator('body')).toHaveClass(/phone-blocked/);
    await expect(page.locator('#detail-messages .error-state')).toHaveCount(0);
    await expect(page.locator('#detail-messages [data-detail-notice]')).toHaveCount(0);

    // One surface, one control: the attribute on the blocked card's own identity re-check.
    const retry = page.locator('#status-body [data-private-scope-retry]').first();
    await expect(retry).toBeVisible();
    await capturePrivatePausedEvidence(page, testInfo, 'after-identity-390x844');

    // The identity is back: the ONE tap re-checks, the phone recovers and the transcript renders.
    moved = false;
    await retry.click();
    await expect.poll(() => page.evaluate(() => window.__CTM_MOBILE_TEST__.privateStateSnapshot().ready)).toBe(true);
    await expect(page.locator('body')).not.toHaveClass(/phone-blocked/);
    // The new lease's own deep link re-opens the session the phone was showing; if the app settled on
    // the list instead, open it the way the owner would.
    if (!(await page.locator('#detail-view.active').count())) await mobileSessionRow(page, 'session-running').click();
    await expect(page.locator('#detail-messages')).toContainText('mobile PWA shell');
    await expect(page.locator('#detail-messages .error-state')).toHaveCount(0);
  });
});
