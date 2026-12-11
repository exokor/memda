'use strict';

// Mobile reconnect and delta fixtures.
//
// mobile-pwa.spec.js is a frozen file (lint/file-size-freeze.json), so the two bodies live here and
// the spec only registers them — the same split tests/rendering/helpers/mobile-auth-recovery-fixtures.js
// uses for its own specs. The spec passes its own local helpers in `deps`.
//
// What these cover: a foreground `hello` still reconciles the list, but as a DELTA (`since=`) — a
// short blip must not refetch the whole list. A FULL list is asked for only after a measured
// disconnection of at least MOBILE_SESSION_CACHE_FRESH_AGE_MS (12 h, app.js:345). The server stays
// the authority for a stale `since` (it answers an unknown revision with a full snapshot), so the
// phone never has to guess.

const { expect } = require('@playwright/test');

// One standup answer whose `revision` the phone keeps, so the next reconnect can send `since=`.
function standupBody(revision) {
  return {
    generatedAt: new Date().toISOString(),
    revision,
    unchanged: false,
    counts: { total: 1, needs_user: 0, running: 1, ready_review: 0, continue_later: 0 },
    lanes: [],
    sessions: [{
      id: 'session-running', title: 'render tests', agent: 'codex', provider: 'openai', lane: 'running',
      status: 'running', actionLabel: 'Open', lastActivity: new Date().toISOString(),
    }],
  };
}

// Boot a phone that speaks the fake websocket, and wait until its first socket is live and its first
// standup answer has landed. Returns the route counters the caller asserts on.
async function bootPhone(page, deps, revision) {
  const { installFakeMobileWebSocket, routeMobileApi, json, mobileSessionRow, getBaseURL } = deps;
  await page.setViewportSize({ width: 390, height: 844 });
  await page.addInitScript(() => { window.__CTM_MOBILE_TEST_DISABLE_WS_JITTER = true; });
  await installFakeMobileWebSocket(page);
  const apiRoutes = await routeMobileApi(page, {
    disableWs: false,
    standupHandler: (route) => json(route, standupBody(revision)),
  });
  await page.goto(`${getBaseURL()}/m/`, { waitUntil: 'domcontentloaded' });
  await expect.poll(() => page.evaluate(() => window.__fakeMobileSockets?.length || 0)).toBeGreaterThan(0);
  await expect(page.locator('#connection-chip')).toContainText(/Live|Verified/);
  await expect(mobileSessionRow(page, 'session-running')).toBeVisible();
  await expect.poll(() => apiRoutes.standupRequests()).toBeGreaterThan(0);
  return apiRoutes;
}

// A short blip reconciles with a delta; a >= 12 h disconnect asks for the full list.
async function reconnectDeltaThenLongGapFull(page, deps) {
  const apiRoutes = await bootPhone(page, deps, 'rev-ws-reconnect');
  // The cold-boot fetch has no revision yet; it is the only full request this spec may observe.
  const beforeBlip = apiRoutes.standupRequestUrls().length;

  // (1) A short blip: close the socket and let the phone's OWN reconnect path open a fresh one.
  // A 1012 close retries at the fixed 1000 ms rung, so the gap stays far below the 12 h bound.
  await page.evaluate(() => {
    const sockets = window.__fakeMobileSockets || [];
    sockets[sockets.length - 1].emitClose(1012, 'ctm restart');
  });
  await expect.poll(() => page.evaluate(() => window.__fakeMobileSockets.length)).toBeGreaterThan(1);
  await expect.poll(() => apiRoutes.standupRequestUrls().length).toBeGreaterThan(beforeBlip);
  expect(apiRoutes.standupRequestUrls()[beforeBlip]).toContain('since=rev-ws-reconnect');

  // (2) A long disconnect: the page clock STEPS FORWARD >= 12 h between the close and the next
  // `hello`, so the same reconnect path must ask for the full list (no `since=`). The offset is a
  // mutable window value: the close stamps `wsDownSince` at the real time, then the clock jumps, so
  // `hello` measures a >= 12 h gap without waiting 12 h of wall time.
  const afterBlip = apiRoutes.standupRequestUrls().length;
  await page.evaluate(() => {
    window.__ctmClockOffsetMs = 0;
    const realNow = Date.now.bind(Date);
    Date.now = () => realNow() + window.__ctmClockOffsetMs;
  });
  await page.evaluate(() => {
    const sockets = window.__fakeMobileSockets || [];
    sockets[sockets.length - 1].emitClose(1012, 'ctm restart');
  });
  await page.evaluate(() => { window.__ctmClockOffsetMs = 13 * 60 * 60 * 1000; });
  await expect.poll(() => page.evaluate(() => window.__fakeMobileSockets.length)).toBeGreaterThan(2);
  await expect.poll(() => apiRoutes.standupRequestUrls().length).toBeGreaterThan(afterBlip);
  expect(apiRoutes.standupRequestUrls()[afterBlip]).not.toContain('since=');
}

// The fix must hold across many blips, not just the first. Twenty close/reopen cycles each
// run the real hello handler; only the initial cold-boot load may fetch without `since=`.
async function twentyReconnectsNeverFull(page, deps) {
  deps.test.setTimeout(120000);
  const apiRoutes = await bootPhone(page, deps, 'rev-ws-cycle');
  const beforeCycles = apiRoutes.standupRequestUrls().length;

  for (let cycle = 0; cycle < 20; cycle += 1) {
    const socketCount = await page.evaluate(() => window.__fakeMobileSockets.length);
    const requestsBefore = apiRoutes.standupRequestUrls().length;
    // 1012 keeps the retry rung fixed at 1000 ms (no backoff climb), so twenty blips stay fast.
    await page.evaluate(() => {
      const sockets = window.__fakeMobileSockets || [];
      sockets[sockets.length - 1].emitClose(1012, 'ctm restart');
    });
    await expect.poll(() => page.evaluate(() => window.__fakeMobileSockets.length)).toBeGreaterThan(socketCount);
    await expect.poll(() => apiRoutes.standupRequestUrls().length).toBeGreaterThan(requestsBefore);
  }

  const urls = apiRoutes.standupRequestUrls();
  expect(urls.length).toBeGreaterThanOrEqual(beforeCycles + 20);
  const afterInitialLoad = urls.slice(beforeCycles);
  const withoutSince = afterInitialLoad.filter((url) => !new URL(url).searchParams.has('since'));
  expect(withoutSince).toEqual([]);
}

// ── The Status list is not repainted when nothing visible
// changed. renderStatus writes #status-head / #status-body through public/m/session-row.js
// #writeHtmlIfChanged, so an `unchanged` standup keeps every node; a real change still rewrites.

// Timestamps are fixed for the whole test (2 h old), so a row's "2h ago" meta cannot drift between two
// renders and turn a skipped write into a real one.
const FIXTURE_AT = new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString();
const FIXTURE_PROGRAM = { id: 'prg-fixture', label: 'fixture program', role: 'tl', emSessionId: 'em-fixture' };

function fixtureSessions(control) {
  const rows = [
    { id: 'session-running', title: control.title, agent: 'codex', provider: 'openai', lane: 'running',
      status: 'running', terminalLive: true, actionLabel: 'Open', lastActivity: FIXTURE_AT },
    // A program lane: the phone draws it as a `<details class="phone-program">`, the disclosure
    // proves survives a skipped write.
    { id: 'tl-fixture', title: 'fixture lane', agent: 'claude', provider: 'anthropic', lane: 'running',
      status: 'running', terminalLive: true, actionLabel: 'Open', lastActivity: FIXTURE_AT, program: FIXTURE_PROGRAM },
  ];
  if (control.extra) {
    rows.push({ id: 'session-extra', title: 'extra session', agent: 'codex', provider: 'openai', lane: 'running',
      status: 'running', terminalLive: true, actionLabel: 'Open', lastActivity: FIXTURE_AT });
  }
  return rows;
}

// A standup route the test steers: a request carrying `since=` while `control.mode === 'unchanged'` gets
// the server's own unchanged shape (lib/standup-incremental.js buildResponse); anything else gets a
// full snapshot of the current fixture rows.
function fixtureStandupHandler(json, control) {
  return (route, { url }) => {
    control.requests.push(url);
    const revision = `rev-fixture-${control.revision}`;
    const generatedAt = new Date().toISOString();
    if (new URL(url).searchParams.get('since') && control.mode === 'unchanged') {
      return json(route, { generatedAt, revision, incremental: true, unchanged: true, lanes: [],
        sessionOrder: fixtureSessions(control).map((row) => row.id), removedSessionIds: [], sessions: [] });
    }
    const sessions = fixtureSessions(control);
    return json(route, { generatedAt, revision, unchanged: false, lanes: [], sessions,
      counts: { total: sessions.length, needs_user: 0, running: sessions.length, ready_review: 0, continue_later: 0 } });
  };
}

async function bootFixturePage(page, deps, control, extraOptions = {}) {
  const { routeMobileApi, json, mobileSessionRow, getBaseURL } = deps;
  await page.setViewportSize({ width: 390, height: 844 });
  await routeMobileApi(page, { standupHandler: fixtureStandupHandler(json, control), ...extraOptions });
  await page.goto(`${getBaseURL()}/m/`, { waitUntil: 'domcontentloaded' });
  await expect(mobileSessionRow(page, 'session-running')).toContainText(control.title);
  await expect(page.locator('#status-body .phone-program[data-program-id="prg-fixture"]')).toHaveCount(1);
}

// One refresh through the phone's own refresh() (the path every hello / push / poll takes), and the
// proof that it reached the route (so a skipped write is not just a refresh that never ran).
async function refreshFixturePage(page, control) {
  const before = control.requests.length;
  await page.evaluate(() => window.__CTM_MOBILE_TEST__.refresh());
  await expect.poll(() => control.requests.length).toBeGreaterThan(before);
  return control.requests[control.requests.length - 1];
}

// An `unchanged` standup leaves #status-body's first element child the SAME node, and a
// `<details>` the user opened stays open.
async function unchangedStandupKeepsStatusNodes(page, deps) {
  const control = { mode: 'full', title: 'render tests', revision: 1, extra: false, requests: [] };
  await bootFixturePage(page, deps, control);
  control.mode = 'unchanged';

  await page.evaluate(() => {
    const body = document.getElementById('status-body');
    window.__probeNode = body.firstElementChild;
    window.__probeRow = body.querySelector('.session-row[data-open-session="session-running"]');
    window.__probeHead = document.getElementById('status-head').firstElementChild;
  });
  for (let i = 0; i < 3; i += 1) {
    expect(await refreshFixturePage(page, control)).toContain('since=rev-fixture-1');
    expect(await page.evaluate(() => ({
      first: document.getElementById('status-body').firstElementChild === window.__probeNode && !!window.__probeNode,
      row: document.querySelector('#status-body .session-row[data-open-session="session-running"]') === window.__probeRow,
      head: document.getElementById('status-head').firstElementChild === window.__probeHead,
      connected: window.__probeNode.isConnected,
    }))).toEqual({ first: true, row: true, head: true, connected: true });
  }

  // The user opens a program group. The first render after the gesture may rewrite (the markup now
  // carries `open`, read back from public/m/program-collapse.js); from then on an unchanged standup
  // keeps that very node, and it stays open.
  const program = page.locator('#status-body .phone-program[data-program-id="prg-fixture"]');
  await program.locator('summary.phone-program-summary').click();
  await expect.poll(() => program.evaluate((el) => el.open)).toBe(true);
  await refreshFixturePage(page, control);
  await expect.poll(() => program.evaluate((el) => el.open)).toBe(true);
  await page.evaluate(() => {
    window.__probeDetails = document.querySelector('#status-body .phone-program[data-program-id="prg-fixture"]');
    window.__probeNode = document.getElementById('status-body').firstElementChild;
  });
  for (let i = 0; i < 2; i += 1) {
    await refreshFixturePage(page, control);
    expect(await page.evaluate(() => ({
      same: document.querySelector('#status-body .phone-program[data-program-id="prg-fixture"]') === window.__probeDetails,
      first: document.getElementById('status-body').firstElementChild === window.__probeNode,
      open: window.__probeDetails.open === true,
    }))).toEqual({ same: true, first: true, open: true });
  }
}

// A changed standup (a renamed row) rewrites the list and the new title is visible.
async function changedStandupRewritesStatus(page, deps) {
  const control = { mode: 'full', title: 'render tests', revision: 1, extra: false, requests: [] };
  await bootFixturePage(page, deps, control);
  control.mode = 'unchanged';
  await refreshFixturePage(page, control);
  await page.evaluate(() => { window.__probeNode = document.getElementById('status-body').firstElementChild; });

  control.mode = 'full';
  control.revision = 2;
  control.title = 'render tests renamed';
  await refreshFixturePage(page, control);
  await expect(deps.mobileSessionRow(page, 'session-running')).toContainText('render tests renamed');
  await expect(deps.mobileSessionRow(page, 'session-running')).toBeVisible();
  expect(await page.evaluate(() => ({
    rewritten: document.getElementById('status-body').firstElementChild !== window.__probeNode,
    detached: window.__probeNode.isConnected === false,
  }))).toEqual({ rewritten: true, detached: true });

  // And the next unchanged standup keeps the REWRITTEN node (the stored markup is the renamed one).
  control.mode = 'unchanged';
  await page.evaluate(() => { window.__probeNode = document.getElementById('status-body').firstElementChild; });
  expect(await refreshFixturePage(page, control)).toContain('since=rev-fixture-2');
  expect(await page.evaluate(() => document.getElementById('status-body').firstElementChild === window.__probeNode)).toBe(true);
  await expect(deps.mobileSessionRow(page, 'session-running')).toContainText('render tests renamed');
}

// A phone-health action button fires its action exactly once per click after several skipped
// and real renders. The Status head draws one only when access is degraded (renderHomeAccessStrip:
// a `data-phone-health-action="open-more"` strip), so the health answer below is a degraded one. An
// init script wraps every click listener bound to a `[data-phone-health-action]` node with a counter,
// so a second binding (the bug this guards against) would count twice for one click.
async function phoneHealthActionFiresOncePerClick(page, deps) {
  await page.addInitScript(() => {
    window.__healthActionFires = 0;
    const original = EventTarget.prototype.addEventListener;
    EventTarget.prototype.addEventListener = function addEventListenerCounted(type, listener, options) {
      if (type === 'click' && typeof listener === 'function' && typeof Element !== 'undefined'
        && this instanceof Element && this.hasAttribute('data-phone-health-action')) {
        const counted = function countedHealthAction(...args) { window.__healthActionFires += 1; return listener.apply(this, args); };
        return original.call(this, type, counted, options);
      }
      return original.call(this, type, listener, options);
    };
  });
  const control = { mode: 'full', title: 'render tests', revision: 1, extra: false, requests: [] };
  const degraded = { level: 'warning', status: 'warning', message: 'Not reachable', blocking: true, id: 'direct_browser', title: 'Direct URL' };
  await bootFixturePage(page, deps, control, {
    phoneHealth: {
      ok: true, level: 'warning', state: 'degraded', can_act_now: false, title: 'Phone access needs attention',
      message: 'Direct browser access is not reachable.', sections: [degraded], blocking_sections: [degraded],
    },
  });
  const strip = page.locator('#status-head .home-access-strip[data-phone-health-action="open-more"]');
  await expect(strip).toBeVisible();

  // Skipped, body-only, head-and-body and skipped renders, in that order. The rename changes ONLY the
  // body, so the head (and the strip in it) is KEPT -- exactly the render where binding the whole
  // #status-content would put a second listener on the kept strip.
  const renders = async () => {
    control.mode = 'unchanged';
    await refreshFixturePage(page, control);
    await refreshFixturePage(page, control);
    await page.evaluate(() => { window.__probeStrip = document.querySelector('#status-head .home-access-strip'); });
    control.mode = 'full'; control.revision += 1; control.title = `render tests r${control.revision}`;
    await refreshFixturePage(page, control);
    await expect(deps.mobileSessionRow(page, 'session-running')).toContainText(control.title);
    expect(await page.evaluate(() => document.querySelector('#status-head .home-access-strip') === window.__probeStrip)).toBe(true);
    control.revision += 1; control.extra = !control.extra; // the running count changes: the head is rewritten
    await refreshFixturePage(page, control);
    await expect(page.locator('#status-head .home-count.running strong')).toHaveText(String(control.extra ? 3 : 2));
    expect(await page.evaluate(() => document.querySelector('#status-head .home-access-strip') === window.__probeStrip)).toBe(false);
    control.mode = 'unchanged';
    await refreshFixturePage(page, control);
  };

  await renders();
  await page.evaluate(() => { window.__healthActionFires = 0; });
  await strip.click();
  await expect(page.locator('body[data-mobile-tab="more"]')).toHaveCount(1);
  expect(await page.evaluate(() => window.__healthActionFires)).toBe(1);

  // Back on Status (a render whose markup equals the last write keeps the strip), more renders, and a
  // second click: still exactly one firing per click.
  await page.evaluate(() => window.__CTM_MOBILE_TEST__.openPrimaryTab('status'));
  await expect(strip).toBeVisible();
  await renders();
  await strip.click();
  await expect(page.locator('body[data-mobile-tab="more"]')).toHaveCount(1);
  expect(await page.evaluate(() => window.__healthActionFires)).toBe(2);
}

module.exports = {
  reconnectDeltaThenLongGapFull, twentyReconnectsNeverFull,
  unchangedStandupKeepsStatusNodes, changedStandupRewritesStatus, phoneHealthActionFiresOncePerClick,
};
