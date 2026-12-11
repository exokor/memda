// @ts-check
// The phone reopen-fresh return path.
//
// A phone-width (390x844) proof for the ONE return path: coming back to a visible phone (or back to a
// session view) revalidates the open transcript AT ONCE with the validator the last page carried, and
//   A 304 touches no row (the reader keeps exactly what it had);
//   A bfcache `pageshow` (`persisted`) is a return like any other;
//   A full reload paints the v2 cache, then clears (304) or updates IN PLACE (200);
//   The request starts within 50 ms of the event — no timer, no 700 ms debounce;
//   A scrolled-up reader keeps its anchor (<= 2 px), a reader at the bottom follows the new last row;
//   Reopening the session already on screen neither resets the timeline nor refetches it;
//   A hidden phone fetches nothing.
// Plus the anti-goal meta-test: sampled every animation frame, no frame ever shows the cached last turn
// as the newest row while the freshness marker claims there is nothing to check.
//
// `mobile-pwa.spec.js` is size-frozen (`packages/ctm/lint/file-size-freeze.json`), so this file
// carries its own trimmed API mock in the same style as `mobile-pending-echo.spec.js` and
// `mobile-status-count-filter.spec.js`: the phone shell's boot surface plus the reads this scenario
// reaches, and the private-scope seed is built against the REAL `public/js/private-state-scope.js`.
//
// Generic data only: no owner prompt text and no session names from real data.

const { test, expect } = require('@playwright/test');
const { webcrypto } = require('node:crypto');
const { createHash } = require('node:crypto');
const { getBaseURL, installRenderIsolation } = require('../helpers/terminal-helpers');
const { createPrivateStateScope } = require('../../../public/js/private-state-scope');
installRenderIsolation(test);

test.afterEach(async ({ page }) => {
  await page.unrouteAll({ behavior: 'wait' });
});

const SESSION_ID = 'session-reopen';
// The window the app requests for offset 0 in 'turns' mode: `detailMessageWindowSignature` sorts the
// window-shaping params and `&`-joins them, excluding `id` and `nocache` (public/m/app.js).
const WINDOW_SIG = 'compact=conversation&limit=8&max_bytes=262144&max_messages=180&mode=turns&offset=0';
const CACHE_KEY = 'detailTimeline.v2';

const CACHED_ROWS = [
  { role: 'user', kind: 'user_prompt', provenance: 'human', text: 'Cached prompt one is on screen.', timestamp: '2026-05-17T00:58:00.000Z', uuid: 'cached-1-user' },
  { role: 'assistant', text: 'Cached answer one is on screen.', timestamp: '2026-05-17T00:59:00.000Z', uuid: 'cached-1-assistant' },
];
const CACHED_LAST = 'Cached answer one is on screen.';
const NEW_REPLY = 'A newer durable answer arrived while the phone was away.';
const NEWER_ROWS = [...CACHED_ROWS, { role: 'assistant', text: NEW_REPLY, timestamp: '2026-05-17T01:05:00.000Z', uuid: 'cached-2-assistant' }];

/** The server's own tag shape (`lib/api/session-messages/parts/01-functions.js` `sessionMessagesEtag`). */
function etagFor(rows) {
  return `"sm1-${createHash('sha1').update(JSON.stringify(rows)).digest('hex').slice(0, 20)}"`;
}

async function json(route, body, status = 200) {
  await route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });
}

/**
 * The phone shell's boot surface plus the transcript read. `server.rows` is mutable state: change it from
 * a test to make the server's transcript move. `server.rows === 'syncing'` answers a 200 with NO ETag
 * (a transient page — the phone applies it but stays unverified).
 */
async function routeMobileApi(page, server = {}) {
  const requests = [];
  const standupSessions = server.standupSessions || [{
    id: SESSION_ID,
    title: 'reopen fixture session',
    agent: 'claude',
    provider: 'anthropic',
    model: 'claude-sonnet-4-6',
    project: '/tmp/reopen-fixture',
    cwd: '/tmp/reopen-fixture',
    branch: 'fixture',
    lane: 'running',
    status: 'running',
    actionLabel: 'Open',
    goal: 'Fixture session for the reopen-fresh proof.',
    capabilities: { terminalControl: true, promptNavigation: 'transcript' },
    lastActivity: new Date().toISOString(),
  }];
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
  await page.addInitScript(() => {
    window.__CTM_MOBILE_TEST_DISABLE_SW = true;
    window.__CTM_MOBILE_TEST_DISABLE_WS = true;
    // The one clock this spec reads: when the DOM event was dispatched, and when the transcript read
    // reached the transport (the 50 ms bound).
    window.__transcriptRequests = [];
    const realFetch = window.fetch.bind(window);
    window.fetch = (input, init) => {
      const url = typeof input === 'string' ? input : (input && input.url) || '';
      if (url.indexOf('/api/session/messages') >= 0) {
        const headers = (init && init.headers) || {};
        window.__transcriptRequests.push({
          url,
          ifNoneMatch: String(headers['If-None-Match'] || headers['if-none-match'] || ''),
          cache: String((init && init.cache) || ''),
          at: performance.now(),
        });
      }
      return realFetch(input, init);
    };
  });
  await page.route('**/api/auth/me', (route) => json(route, { auth: authPayload }));
  // The instance id is one of the three inputs to the private scope's storage namespace
  // (`stateNamespaceCanonical(origin, instanceId, partition)`), so the seed's key and the app's key only
  // agree when this read answers the same id the seed was built with (mobile-pwa.spec.js:573 does the same).
  await page.route('**/api/instance/manifest', (route) => json(route, { ok: true, instanceId: 'ctm_test', identity: { instanceId: 'ctm_test' } }));
  await page.route('**/api/auth/identity', (route) => json(route, {
    ok: true,
    auth: authPayload,
    manifest: { ok: true, instanceId: 'ctm_test', identity: { instanceId: 'ctm_test' } },
  }));
  await page.route('**/api/sessions/standup**', (route) => json(route, {
    generatedAt: new Date().toISOString(),
    counts: standupCounts,
    lanes: [],
    sessions: standupSessions,
  }));
  await page.route('**/api/remote/status', (route) => json(route, {
    ok: true,
    connected: false,
    configured: true,
    current_origin: '',
    capabilities: { hosted_pairing: false },
    instance: { id: 'ctm_test', relay_account_id: 'acct_test', mobile_url: 'https://m.memda.sh' },
    relay: { mobile_url: 'https://m.memda.sh', status: 'local_ready', outbound_only: true },
  }));
  await page.route('**/api/remote/submissions**', (route) => json(route, { ok: true, submissions: [] }));
  await page.route('**/api/session/messages**', async (route) => {
    const request = route.request();
    const ifNoneMatch = String(request.headers()['if-none-match'] || '');
    requests.push({ url: request.url(), ifNoneMatch, at: Date.now() });
    if (server.gate) await server.gate;
    if (server.delayMs) await new Promise((resolve) => setTimeout(resolve, server.delayMs));
    const rows = server.rows || CACHED_ROWS;
    if (server.noEtag) return json(route, rows); // a transient (`syncing`) page: nothing to revalidate with next time
    const etag = etagFor(rows);
    const headers = { ETag: etag, 'Cache-Control': 'private, no-cache' };
    if (ifNoneMatch.split(',').some((entry) => entry.trim() === etag)) {
      return route.fulfill({ status: 304, headers });
    }
    return route.fulfill({ status: 200, headers, contentType: 'application/json', body: JSON.stringify(rows) });
  });
  await page.route('**/api/session/prompts**', (route) => json(route, {
    sessionId: SESSION_ID,
    source: 'test',
    prompts: [],
    count: 0,
    cacheAvailable: true,
    cacheFresh: true,
    stale: false,
  }));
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
    actions: [],
  }));
  await page.route('**/api/projects', (route) => json(route, [{ id: 'reopen-fixture', path: '/tmp/reopen-fixture', exists: true }]));
  await page.route('**/api/push/settings', (route) => json(route, {
    ok: true,
    settings: {
      enabled: true, include_preview: false, quiet_start: '22:00', quiet_end: '07:00', quiet_suppresses_high: false,
      finished_min_runtime_ms: 300000, updated_at: Date.now(),
    },
    subscriptions: [],
  }));
  await page.route('**/api/push/vapid-public-key', (route) => json(route, { ok: true, public_key: 'BTestPublicKey' }));
  return { requests: () => requests.slice() };
}

/** The v2 entry `{sessionId, etag, savedAt, windowSig, messages}`, seeded through the REAL scope. */
async function createScopedPhoneStorageSeed(name, value) {
  const backing = new Map();
  const auth = { authenticated: true, source: 'device-token', deviceId: 'device_phone', isLoopback: false };
  const scope = createPrivateStateScope({
    location: new URL(getBaseURL()),
    crypto: webcrypto,
    fetch: async (path) => ({ ok: true, json: async () => (path === '/api/auth/identity'
      ? { ok: true, auth, manifest: { ok: true, instanceId: 'ctm_test', identity: { instanceId: 'ctm_test' } } }
      : (path === '/api/instance/manifest'
        ? { ok: true, instanceId: 'ctm_test', identity: { instanceId: 'ctm_test' } }
        : { auth })) }),
    storage: {
      getItem: (key) => backing.get(key) ?? null,
      setItem: (key, content) => backing.set(key, String(content)),
      removeItem: (key) => backing.delete(key),
    },
  });
  const lease = await scope.prepare();
  if (!lease) throw new Error('verified_phone_private_scope_fixture_failed');
  scope.storageFor(lease).setItem(name, JSON.stringify(value));
  const seed = { key: [...backing.keys()][0], value: [...backing.values()][0], continuityKey: scope.continuityKey(lease) };
  scope.invalidate();
  return seed;
}

function installSeed(page, seed) {
  return page.addInitScript(({ key, value }) => localStorage.setItem(key, value), seed);
}

const v2Cache = (rows, etag = etagFor(CACHED_ROWS), savedAt = Date.now()) => ({
  version: 2,
  updatedAt: savedAt,
  sessions: [{ sessionId: SESSION_ID, etag, savedAt, windowSig: WINDOW_SIG, messages: rows }],
});

/**
 * The page's one visibility switch: the DOM event the phone listens to, plus the two properties the app
 * reads on the same edge. Returns the moment it was dispatched, so a spec can measure.
 */
function setMobileVisibility(page, visible) {
  return page.evaluate((isVisible) => {
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => (isVisible ? 'visible' : 'hidden') });
    Object.defineProperty(document, 'hidden', { configurable: true, get: () => !isVisible });
    const at = performance.now();
    window.__ctmVisibilityEventAt = at;
    document.dispatchEvent(new Event('visibilitychange'));
    return at;
  }, visible);
}

/**
 * A real bfcache round trip: the page is hidden first — which is what actually happens on the way
 * INTO the cache, and drops the app's `verified` flag — and then comes back through `pageshow` with
 * `persisted: true`, the event iOS fires on restore. No `visibilitychange`-to-visible is dispatched, so the
 * read under test is the `pageshow` one and not the visibility one.
 */
async function bfcacheRoundTrip(page) {
  await setMobileVisibility(page, false);
  await settleFrames(page);
  await page.evaluate(() => {
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'visible' });
    Object.defineProperty(document, 'hidden', { configurable: true, get: () => false });
    window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true }));
  });
}

/**
 * A causal barrier, never a delay: two animation frames, so every synchronous and microtask effect of the
 * event just dispatched has landed before the next assertion. No wall-clock budget is asserted on it.
 */
const settleFrames = (page) => page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));

/** Open the fixture session's detail view through the phone's own deep link and wait for the paint. */
async function openDetailViaHash(page, text) {
  await page.goto(`${getBaseURL()}/m/#agent/${SESSION_ID}`);
  await expect(page.locator('#detail-view')).toHaveClass(/active/);
  if (text) await expect(page.locator('#detail-messages')).toContainText(text);
}

const transcriptRequests = (page) => page.evaluate(() => window.__transcriptRequests || []);
const markerState = (page) => page.evaluate(() => {
  const marker = document.getElementById('detail-freshness');
  return { hidden: !!marker?.hidden, freshness: marker?.dataset?.freshness || '', text: (marker?.textContent || '').trim() };
});
/** Stamp every rendered row, so "this row's DOM node survived" is a fact and not an inference. */
const stampRows = (page) => page.evaluate(() => {
  const box = document.getElementById('detail-messages');
  Array.from(box.children).forEach((row, index) => { row.dataset.fixtureStamp = `row-${index}`; });
  return Array.from(box.children).map((row) => row.dataset.fixtureStamp);
});
const stampsSurvived = (page, stamps) => page.evaluate((expected) => {
  const box = document.getElementById('detail-messages');
  const now = Array.from(box.children).map((row) => row.dataset.fixtureStamp || '');
  return now.length === expected.length && now.every((value, index) => value === expected[index]);
}, stamps);
const rowKeys = (page) => page.evaluate(() => Array.from(document.querySelectorAll('#detail-messages [data-mobile-turn-key], #detail-messages [data-mobile-message-key]'))
  .map((node) => node.getAttribute('data-mobile-turn-key') || node.getAttribute('data-mobile-message-key')));

test.describe('Phone reopen freshness', () => {
  // The return is ONE conditional read; a 304 leaves every row (and every DOM node)
  // exactly as it was, and nothing at all is fetched while the phone is hidden.
  test('a visible return answers 304 and touches no row; a hidden phone fetches nothing', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    const api = await routeMobileApi(page, { rows: CACHED_ROWS });
    await installSeed(page, await createScopedPhoneStorageSeed(CACHE_KEY, v2Cache(CACHED_ROWS)));
    await openDetailViaHash(page, CACHED_LAST);
    // The first open revalidates too ('load'), and the cached rows are already the server's: 304, hidden.
    await expect.poll(async () => (await transcriptRequests(page)).length).toBeGreaterThan(0);
    await expect.poll(async () => (await markerState(page)).hidden).toBe(true);
    await expect(page.locator('#detail-messages')).toContainText(CACHED_LAST);

    // From here on, count every childList mutation inside the timeline.
    await page.evaluate(() => {
      window.__timelineMutations = 0;
      const box = document.getElementById('detail-messages');
      window.__timelineObserver = new MutationObserver((records) => {
        for (const record of records) if (record.type === 'childList') window.__timelineMutations += 1;
      });
      window.__timelineObserver.observe(box, { childList: true, subtree: true });
    });
    const stamps = await stampRows(page);

    // Hidden => no transcript read at all, whatever the socket/debounce would have done. The frame
    // fed here is the one whose whole job is to schedule a transcript refresh (`stream-init`), so the
    // absence is asserted after a CAUSE that would have fetched, never after a clock budget.
    await setMobileVisibility(page, false);
    const requestsAtHide = (await transcriptRequests(page)).length;
    await page.evaluate((id) => window.__CTM_MOBILE_TEST__.handleWsMessage({ type: 'stream-init', ctmSessionId: id, events: [] }), SESSION_ID);
    await settleFrames(page);
    expect((await transcriptRequests(page)).length).toBe(requestsAtHide);

    await setMobileVisibility(page, true);
    await expect.poll(async () => (await transcriptRequests(page)).length).toBe(requestsAtHide + 1);
    await expect.poll(async () => (await markerState(page)).hidden).toBe(true);

    const [last] = (await transcriptRequests(page)).slice(-1);
    expect(last.ifNoneMatch).toBe(etagFor(CACHED_ROWS)); // the validator the last page carried went back on the wire
    expect(last.cache).toBe('no-store'); // Still no browser cache, the validator is the only conditional
    expect(await page.evaluate(() => window.__timelineMutations)).toBe(0);
    expect(await stampsSurvived(page, stamps)).toBe(true);
    expect(api.requests().length).toBeGreaterThan(0);
  });

  // The request starts within 50 ms of the visibility edge (no 700 ms debounce in the way), and
  // the new reply is applied in place.
  test('a visible return asks within 50 ms and applies a new reply in place', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await routeMobileApi(page, { rows: CACHED_ROWS });
    await installSeed(page, await createScopedPhoneStorageSeed(CACHE_KEY, v2Cache(CACHED_ROWS)));
    await openDetailViaHash(page, CACHED_LAST);
    await expect.poll(async () => (await markerState(page)).hidden).toBe(true);

    // The transcript moves while the phone is away: only this one read changes.
    await page.unroute('**/api/session/messages**');
    await page.route('**/api/session/messages**', async (route) => {
      const ifNoneMatch = String(route.request().headers()['if-none-match'] || '');
      const etag = etagFor(NEWER_ROWS);
      const headers = { ETag: etag, 'Cache-Control': 'private, no-cache' };
      if (ifNoneMatch.split(',').some((entry) => entry.trim() === etag)) return route.fulfill({ status: 304, headers });
      return route.fulfill({ status: 200, headers, contentType: 'application/json', body: JSON.stringify(NEWER_ROWS) });
    });

    await setMobileVisibility(page, false);
    await settleFrames(page);
    const before = (await transcriptRequests(page)).length;
    await setMobileVisibility(page, true);
    await expect.poll(async () => (await transcriptRequests(page)).length).toBeGreaterThan(before);
    const [request] = (await transcriptRequests(page)).slice(before);
    const eventAt = await page.evaluate(() => window.__ctmVisibilityEventAt);
    expect(request.at - eventAt).toBeLessThanOrEqual(50);
    await expect(page.locator('#detail-messages')).toContainText(NEW_REPLY);
    await expect.poll(async () => (await markerState(page)).hidden).toBe(true);
  });

  // A bfcache restore (`pageshow` with `persisted`) is a return like any other.
  test('a persisted pageshow revalidates the open transcript at once', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await routeMobileApi(page, { rows: CACHED_ROWS });
    await installSeed(page, await createScopedPhoneStorageSeed(CACHE_KEY, v2Cache(CACHED_ROWS)));
    await openDetailViaHash(page, CACHED_LAST);
    await expect.poll(async () => (await markerState(page)).hidden).toBe(true);

    const before = (await transcriptRequests(page)).length;
    await bfcacheRoundTrip(page);
    await expect.poll(async () => (await transcriptRequests(page)).length).toBe(before + 1);
    const [request] = (await transcriptRequests(page)).slice(before);
    expect(request.ifNoneMatch).toBe(etagFor(CACHED_ROWS));
    await expect.poll(async () => (await markerState(page)).hidden).toBe(true);
  });

  // (i): reload with the v2 cache + an unchanged server page => the cache paints, the 304 clears
  // the check, and not one row is replaced.
  test('a reload with the v2 cache clears on 304 without replacing a row', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await routeMobileApi(page, { rows: CACHED_ROWS });
    await installSeed(page, await createScopedPhoneStorageSeed(CACHE_KEY, v2Cache(CACHED_ROWS)));
    await openDetailViaHash(page, CACHED_LAST);
    await expect.poll(async () => (await markerState(page)).hidden).toBe(true);

    // The cached paint is what the reader sees before the check lands: gate the server, reload, and
    // prove the marker is up while the cached turn is the newest row on screen.
    let release;
    const gate = new Promise((resolve) => { release = resolve; });
    await page.unroute('**/api/session/messages**');
    await page.route('**/api/session/messages**', async (route) => {
      await gate;
      const etag = etagFor(CACHED_ROWS);
      const headers = { ETag: etag, 'Cache-Control': 'private, no-cache' };
      if (String(route.request().headers()['if-none-match'] || '').split(',').some((entry) => entry.trim() === etag)) return route.fulfill({ status: 304, headers });
      return route.fulfill({ status: 200, headers, contentType: 'application/json', body: JSON.stringify(CACHED_ROWS) });
    });
    await page.reload();
    await expect(page.locator('#detail-view')).toHaveClass(/active/);
    await expect(page.locator('#detail-messages')).toContainText(CACHED_LAST);
    expect((await markerState(page)).hidden).toBe(false);
    const stamps = await stampRows(page);
    release();
    await expect.poll(async () => (await markerState(page)).hidden).toBe(true);
    expect(await stampsSurvived(page, stamps)).toBe(true);
  });

  // (ii): the same reload against a MOVED server page updates in place (the reader is not reset
  // to the top and the cached rows are replaced by the durable ones).
  test('a reload with the v2 cache updates in place when the server moved on', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await routeMobileApi(page, { rows: NEWER_ROWS });
    await installSeed(page, await createScopedPhoneStorageSeed(CACHE_KEY, v2Cache(CACHED_ROWS)));
    await openDetailViaHash(page, CACHED_LAST);
    await expect(page.locator('#detail-messages')).toContainText(NEW_REPLY);
    await expect.poll(async () => (await markerState(page)).hidden).toBe(true);
    const [request] = (await transcriptRequests(page)).slice(-1);
    expect(request.ifNoneMatch).toBe(etagFor(CACHED_ROWS)); // the stale validator was sent; the moved page answered 200
    // The in-place update re-armed the validator with the NEW page's tag, so the next check is a 304.
    const before = (await transcriptRequests(page)).length;
    await bfcacheRoundTrip(page);
    await expect.poll(async () => (await transcriptRequests(page)).length).toBe(before + 1);
    expect((await transcriptRequests(page)).slice(-1)[0].ifNoneMatch).toBe(etagFor(NEWER_ROWS));
  });

  // A reader scrolled up keeps its anchor (<= 2 px); a reader at the bottom follows the new last
  // row. `renderUnifiedTimeline` is the only writer of scrollTop and owns both (no forceBottom here).
  test('an in-place update keeps the anchor within 2 px and still follows the bottom', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    const long = Array.from({ length: 40 }, (_, index) => ({
      role: index % 2 === 0 ? 'user' : 'assistant',
      kind: index % 2 === 0 ? 'user_prompt' : undefined,
      provenance: index % 2 === 0 ? 'human' : undefined,
      text: `Fixture row number ${index} of the phone transcript, long enough to fill a line.`,
      timestamp: new Date(Date.UTC(2026, 4, 17, 0, index)).toISOString(),
      uuid: `long-${index}`,
    }));
    const grown = [...long, { role: 'assistant', text: NEW_REPLY, timestamp: '2026-05-17T02:00:00.000Z', uuid: 'long-new' }];
    await routeMobileApi(page, { rows: long });
    await installSeed(page, await createScopedPhoneStorageSeed(CACHE_KEY, v2Cache(long, etagFor(long))));
    await openDetailViaHash(page, 'Fixture row number 39');
    await expect.poll(async () => (await markerState(page)).hidden).toBe(true);

    // A reader scrolled up: remember the top visible row's on-screen offset.
    await page.evaluate(() => { const box = document.getElementById('detail-messages'); box.scrollTop = Math.round(box.scrollHeight / 2); });
    const anchorBefore = await page.evaluate(() => {
      const box = document.getElementById('detail-messages');
      const boxTop = box.getBoundingClientRect().top;
      const rows = Array.from(box.querySelectorAll('[data-mobile-turn-key], [data-mobile-message-key]'));
      const node = rows.find((row) => row.getBoundingClientRect().bottom > box.getBoundingClientRect().top + 1);
      return { key: node.getAttribute('data-mobile-turn-key') || node.getAttribute('data-mobile-message-key'), offsetTop: node.getBoundingClientRect().top - boxTop };
    });
    await page.unroute('**/api/session/messages**');
    await page.route('**/api/session/messages**', (route) => route.fulfill({ status: 200, headers: { ETag: etagFor(grown), 'Cache-Control': 'private, no-cache' }, contentType: 'application/json', body: JSON.stringify(grown) }));
    await bfcacheRoundTrip(page);
    await expect(page.locator('#detail-messages')).toContainText(NEW_REPLY);
    const anchorAfter = await page.evaluate((key) => {
      const box = document.getElementById('detail-messages');
      const node = Array.from(box.querySelectorAll('[data-mobile-turn-key], [data-mobile-message-key]')).find((row) => (row.getAttribute('data-mobile-turn-key') || row.getAttribute('data-mobile-message-key')) === key);
      return node ? node.getBoundingClientRect().top - box.getBoundingClientRect().top : null;
    }, anchorBefore.key);
    expect(anchorAfter).not.toBeNull();
    expect(Math.abs(anchorAfter - anchorBefore.offsetTop)).toBeLessThanOrEqual(2);

    // And a reader parked at the bottom ends at the NEW last row.
    await page.evaluate(() => { const box = document.getElementById('detail-messages'); box.scrollTop = box.scrollHeight; });
    const grownAgain = [...grown, { role: 'assistant', text: 'One more durable answer after the bottom reader stayed put.', timestamp: '2026-05-17T03:00:00.000Z', uuid: 'long-newest' }];
    await page.unroute('**/api/session/messages**');
    await page.route('**/api/session/messages**', (route) => route.fulfill({ status: 200, headers: { ETag: etagFor(grownAgain), 'Cache-Control': 'private, no-cache' }, contentType: 'application/json', body: JSON.stringify(grownAgain) }));
    await bfcacheRoundTrip(page);
    await expect(page.locator('#detail-messages')).toContainText('One more durable answer after the bottom reader stayed put.');
    const atBottom = await page.evaluate(() => {
      const box = document.getElementById('detail-messages');
      return { gap: box.scrollHeight - box.scrollTop - box.clientHeight, last: box.lastElementChild ? box.lastElementChild.textContent : '' };
    });
    expect(atBottom.gap).toBeLessThanOrEqual(2);
    expect(atBottom.last).toContain('One more durable answer');
  });

  // Reopening the session that is ALREADY on screen neither resets the timeline nor refetches it
  // (the rows keep their DOM nodes); a list -> reopen round trip still repaints the same rows from the
  // v2 cache, with the same row keys, and revalidates conditionally.
  test('reopening the same session keeps the timeline and its DOM rows', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await routeMobileApi(page, { rows: CACHED_ROWS });
    await installSeed(page, await createScopedPhoneStorageSeed(CACHE_KEY, v2Cache(CACHED_ROWS)));
    await openDetailViaHash(page, CACHED_LAST);
    await expect.poll(async () => (await markerState(page)).hidden).toBe(true);

    // Already open on this session: a re-entrant open (the deep link the phone itself uses) is a no-op
    // for the timeline — verified rows, no reset, no request.
    const stamps = await stampRows(page);
    const requestsBefore = (await transcriptRequests(page)).length;
    await page.evaluate((id) => window.__CTM_MOBILE_TEST__.openDetail(id), SESSION_ID);
    await expect(page.locator('#detail-messages')).toContainText(CACHED_LAST);
    expect(await stampsSurvived(page, stamps)).toBe(true);
    expect((await transcriptRequests(page)).length).toBe(requestsBefore);

    // Back to the list, then reopen the same row: the same row KEYS come back (from the v2 cache) and
    // the check that follows is conditional.
    const keysBefore = await rowKeys(page);
    expect(keysBefore.length).toBeGreaterThan(0);
    await page.locator('#detail-back').click();
    await expect(page.locator('#detail-view')).not.toHaveClass(/active/);
    const row = page.locator(`[data-open-session="${SESSION_ID}"]`);
    await expect(row).toBeVisible();
    await row.click();
    await expect(page.locator('#detail-view')).toHaveClass(/active/);
    await expect(page.locator('#detail-messages')).toContainText(CACHED_LAST);
    const keysAfter = await rowKeys(page);
    expect(keysAfter).toEqual(keysBefore);
    await expect.poll(async () => (await markerState(page)).hidden).toBe(true);
    const [last] = (await transcriptRequests(page)).slice(-1);
    expect([etagFor(CACHED_ROWS), '']).toContain(last.ifNoneMatch); // conditional when the cache carried a tag
  });

  // A `fresh` read (nocache=1) can NEVER answer 304, so a 200 that carries the ETag we already hold
  // FOR THIS WINDOW must be recognised as "the server has nothing new" — no repaint at all, exactly like a
  // 304. `terminal-tail` is the real producer of a fresh read. The tail frame itself repaints the live-tail
  // row, so the counter is zeroed AFTER that frame settles and BEFORE the read lands; only the read's own
  // effect is measured.
  test('a fresh read that repeats the held ETag repaints nothing', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await routeMobileApi(page, { rows: CACHED_ROWS });
    await installSeed(page, await createScopedPhoneStorageSeed(CACHE_KEY, v2Cache(CACHED_ROWS)));
    await openDetailViaHash(page, CACHED_LAST);
    await expect.poll(async () => (await markerState(page)).hidden).toBe(true);

    // A terminal-tail frame is what schedules a FRESH (nocache=1) transcript read.
    await page.evaluate((id) => window.__CTM_MOBILE_TEST__.handleWsMessage({ type: 'terminal-tail', id, reason: 'tail', text: '' }), SESSION_ID);
    await settleFrames(page); // the frame's own live-tail repaint lands here, before the read is measured

    await page.evaluate(() => {
      window.__f3Mutations = 0;
      const box = document.getElementById('detail-messages');
      window.__f3Observer = new MutationObserver((records) => {
        for (const record of records) if (record.type === 'childList') window.__f3Mutations += 1;
      });
      window.__f3Observer.observe(box, { childList: true, subtree: true });
    });
    const stamps = await stampRows(page);
    const before = (await transcriptRequests(page)).length;

    await expect.poll(async () => (await transcriptRequests(page)).length).toBeGreaterThan(before);
    const [request] = (await transcriptRequests(page)).slice(before);
    expect(request.url).toContain('nocache=1'); // a FRESH read — unconditional by construction…
    expect(request.ifNoneMatch).toBe(''); // …so no validator rides the wire; the 200's ETag is the only signal

    expect(await page.evaluate(() => window.__f3Mutations)).toBe(0); // the equal-ETag 200 was a no-op on the DOM
    expect(await stampsSurvived(page, stamps)).toBe(true);
    await expect(page.locator('#detail-messages')).toContainText(CACHED_LAST);
    await expect.poll(async () => (await markerState(page)).hidden).toBe(true);
  });

  // The anti-goal meta-test: the marker is the ONLY thing standing between the reader and a stale
  // transcript, so no sampled animation frame may show the cached last turn as the newest row while the
  // marker claims there is nothing to check. A 3 s server delay makes the window wide and the sampling
  // real (frames, not timers).
  test('(meta) no frame shows the cached last turn unmarked while a slow server catches up', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await routeMobileApi(page, { rows: NEWER_ROWS, delayMs: 3000 });
    await installSeed(page, await createScopedPhoneStorageSeed(CACHE_KEY, v2Cache(CACHED_ROWS)));
    await page.addInitScript(() => {
      window.__frameSamples = [];
      const sample = () => {
        const box = document.getElementById('detail-messages');
        const marker = document.getElementById('detail-freshness');
        // The NEWEST message on screen, not the container: conversation mode folds a prompt-less reply
        // into the open turn, so `box.lastElementChild.textContent` is every row of that turn at once.
        const bodies = box ? box.querySelectorAll('.msg-text') : [];
        const last = bodies.length ? (bodies[bodies.length - 1].textContent || '') : '';
        window.__frameSamples.push({ last, markerHidden: !marker || !!marker.hidden, at: performance.now() });
        if (window.__frameSamples.length < 2000) requestAnimationFrame(sample);
      };
      requestAnimationFrame(sample);
    });
    await openDetailViaHash(page, CACHED_LAST);
    await expect(page.locator('#detail-messages')).toContainText(NEW_REPLY);
    await expect.poll(async () => (await markerState(page)).hidden).toBe(true);

    const samples = await page.evaluate(() => window.__frameSamples || []);
    expect(samples.length).toBeGreaterThan(20);
    // The cached rows really were on screen as the newest thing, with the marker up: the check is real.
    expect(samples.some((frame) => frame.last.indexOf(CACHED_LAST) >= 0 && frame.markerHidden === false)).toBe(true);
    // …and not one frame claimed "nothing to check" while showing those rows.
    const unmarkedStale = samples.filter((frame) => frame.last.indexOf(CACHED_LAST) >= 0 && frame.markerHidden === true);
    expect(unmarkedStale).toEqual([]);
  });
});
