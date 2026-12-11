'use strict';

// Reproduction / measurement spec: a session opened from Recent Sessions search must end up
// highlighted in view.
//
// Scenario (CTM web client, desktop): the user has many sessions (the Active Sessions sidebar
// `#session-list` is scrollable, with PINNED / RUNNING / IDLE groups; the tab strip
// `#tabbar-scroll` overflows). They type a distinctive word into the Recent Sessions search box
// (`#recent-search`), click the matching row in `#recent-session-list`, then clear the box. The
// session opens in the main pane (URL `#session=<id>`), but neither its row in `#session-list`
// nor its tab in `#tabbar-scroll` reads as the highlighted current item — either it is not
// marked `.active`, or it is marked and left scrolled out of view.
//
// This spec MEASURES that behaviour. Its assertions encode the correct behaviour, so
// it is expected to FAIL today on whichever surface is broken. It does not fix anything.
//
// Fixture shape (mirrors tests/rendering/scenarios/active-sidebar-divider.spec.js for the
// scrollable `#session-list`, session-tab-status.spec.js for a crowded `#tabbar-scroll`, and
// session-search-dedupe.spec.js for the Recent search rows and their `data-active-session-id`):
//   * >= 40 live sessions in `state.sessions`, all rendered (expanded active list) so both the
//     list and the strip overflow at the default 1440x900 viewport;
//   * the target is last by activity and last in tab order, and the list/strip start parked at
//     the top / left edge, so its row and its tab begin OUT of view;
//   * `/api/recent-sessions` and `/api/sessions/search` are stubbed so the Recent list shows
//     exactly the target row, whose `data-active-session-id` names the live CTM id.

const { test, expect } = require('@playwright/test');
const { openCTM, installRenderIsolation } = require('../helpers/terminal-helpers');

installRenderIsolation(test);

const SESSION_COUNT = 44;
const QUERY = 'lantern';
// The live CTM session the Recent row points at. Last by activity and last in `state.tabOrder`.
const TARGET_ID = 'recent-open-sess-0043';
// A provider/agent id that differs from the CTM key, as in session-search-dedupe.spec.js.
const TARGET_AGENT_ID = '5e552d07-5e55-4119-84de-2ccd0aa250d0';
const TARGET_TITLE = 'lantern chapter migration';

// ── helpers ────────────────────────────────────────────────────────────────────────────────────

function json(route, status, body) {
  return route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });
}

// A two-frame boundary (an event, not a private clock): everything the app scheduled in a rAF is
// allowed to run and paint before the read.
async function waitFrames(page, count = 2) {
  await page.evaluate((frames) => new Promise((resolve) => {
    let left = frames;
    const tick = () => {
      left -= 1;
      if (left <= 0) resolve();
      else requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
  }), count);
}

// #tabbar-scroll is `scroll-behavior: smooth`, so a selection-driven scroll animates over many
// frames. Two frames after the clear only samples the animation mid-flight, so wait until both
// scrollers stop moving (three consecutive equal frames) or a frame cap is hit — a frame-bounded
// wait, never a wall-clock sleep. The sampled series is recorded, so a scroll that never happens is
// visible in the report rather than hidden by the wait.
async function settleScrollables(page, frameCap = 120) {
  return page.evaluate((cap) => new Promise((resolve) => {
    const strip = document.getElementById('tabbar-scroll');
    const list = document.getElementById('session-list');
    const samples = [];
    let prev = null;
    let stable = 0;
    let frames = 0;
    const tick = () => {
      const now = { strip: Math.round(strip.scrollLeft), list: Math.round(list.scrollTop) };
      samples.push(now);
      stable = (prev && prev.strip === now.strip && prev.list === now.list) ? stable + 1 : 0;
      prev = now;
      frames += 1;
      if (stable >= 3 || frames >= cap) {
        resolve({ frames, samples });
        return;
      }
      requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
  }), frameCap);
}

// A recent/search row naming the target. `sessionId` is what the row carries in
// `data-session-id`; `provisionalId` is the CTM key when the two differ.
function recentRow({ sessionId, provisionalId = null, agentSessionId = null }) {
  return {
    sessionId,
    ...(provisionalId ? { provisionalId } : {}),
    ...(agentSessionId ? { agentSessionId, agentSessionIds: [agentSessionId] } : {}),
    project: '/tmp/recent-open-fixture',
    cwd: '/tmp/recent-open-fixture',
    firstMessage: TARGET_TITLE,
    title: TARGET_TITLE,
    aiTitle: TARGET_TITLE,
    isEmpty: false,
    userMsgCount: 12,
    modifiedAt: '2026-05-01T18:00:00.000Z',
    fileModifiedAt: '2026-05-01T18:00:00.000Z',
    timestamp: '2026-05-01T18:00:00.000Z',
    gitBranch: 'main',
    fileSize: 4096,
    agent: 'codex',
  };
}

// >= 40 live sessions; the target is last by activity and last in tab order.
async function seedLiveSessions(page, { targetId = TARGET_ID, count = SESSION_COUNT } = {}) {
  return page.evaluate(({ n, target, title, agentId }) => {
    if (typeof showStandupDashboard === 'function') {
      showStandupDashboard({ skipHash: true, skipPersist: true });
    }
    state.sessions.clear();
    state.tabOrder = [];
    const now = Date.now();
    const ids = [];
    for (let i = 0; i < n; i += 1) {
      const id = 'recent-open-sess-' + String(i).padStart(4, '0');
      ids.push(id);
      const isTarget = id === target;
      // i = 0 newest ... i = n-1 oldest. The target (i = n-1) is the oldest by activity, so a
      // by-activity sort places it last, and it is appended last in tab order.
      const ageMs = (i + 1) * 60_000;
      state.sessions.set(id, {
        id,
        _id: id,
        meta: {
          id,
          label: isTarget ? title : ('fixture session ' + i),
          title: isTarget ? title : ('fixture session ' + i),
          cmd: 'codex',
          cwd: '/tmp/recent-open-fixture',
          createdAt: now - ageMs,
          lastActivity: now - ageMs,
          lastPtyActivity: now - ageMs,
          lastAgentOutputAt: now - ageMs,
          ...(isTarget ? { agentSessionId: agentId } : {}),
        },
        linkedPrompts: [],
      });
    }
    state.tabOrder = ids;
    state.activeTab = ids[0]; // a non-target session, so the target starts unselected
    currentActiveSort = 'by_activity';
    activeListExpanded = true;
    activeListVisibleLimit = n;
    renderSessionList(true);
    renderTabs(true);
    return ids;
  }, { n: count, target: targetId, title: TARGET_TITLE, agentId: TARGET_AGENT_ID });
}

// Park both scrollers at their start edge, so the target row/tab begin out of view.
async function parkScrollers(page) {
  await page.evaluate(() => {
    document.getElementById('session-list').scrollTop = 0;
    document.getElementById('tabbar-scroll').scrollLeft = 0;
  });
  await waitFrames(page, 2);
}

async function scrollOffsets(page) {
  return page.evaluate(() => ({
    listScrollTop: document.getElementById('session-list').scrollTop,
    stripScrollLeft: document.getElementById('tabbar-scroll').scrollLeft,
  }));
}

// A real wheel gesture over `#session-list`, up to the top. `#session-list` is not
// `scroll-behavior: smooth` (public/css/app.css:2064), so one wheel moves it immediately; the loop
// only guards against sub-pixel/interrupt shortfalls. Returns the offsets it saw, for the record.
async function wheelListToTop(page, { cap = 40 } = {}) {
  const box = await page.locator('#session-list').boundingBox();
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  const seen = [];
  for (let i = 0; i < cap; i += 1) {
    const top = await page.evaluate(() => document.getElementById('session-list').scrollTop);
    seen.push(top);
    if (top <= 0) break;
    await page.mouse.wheel(0, -Math.max(240, top + 40));
    await waitFrames(page, 2);
  }
  return { seen, final: await page.evaluate(() => document.getElementById('session-list').scrollTop) };
}

// A real wheel gesture over `#tabbar-scroll`, back to the start. The app maps a *vertical* wheel
// (|deltaY| > |deltaX|) to a horizontal `scrollLeft` move (public/index.html:28687), and the strip
// IS `scroll-behavior: smooth` (public/css/app.css:4872), so each step animates; the loop waits a
// few frames per step and stops at 0. Returns the offsets it saw, for the record.
async function wheelStripToStart(page, { cap = 60 } = {}) {
  const box = await page.locator('#tabbar-scroll').boundingBox();
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  const seen = [];
  for (let i = 0; i < cap; i += 1) {
    const left = await page.evaluate(() => document.getElementById('tabbar-scroll').scrollLeft);
    seen.push(left);
    if (left <= 0) break;
    await page.mouse.wheel(0, -Math.max(320, left + 40));
    await waitFrames(page, 3);
  }
  return { seen, final: await page.evaluate(() => document.getElementById('tabbar-scroll').scrollLeft) };
}

// The three assertions as plain booleans, so a case that FAILS still reports all three
// (the failing `expect` would otherwise stop the test at the first miss).
function assertionOutcomes(m, expectedId) {
  return {
    a1: m.activeTab === expectedId && m.hash === `#session=${expectedId}`,
    a2: !!m.rowPresent && m.activeGroupCount === 1 && m.rowIsActive === true && inside(m.rowBox, m.listBox),
    a3: !!m.tabPresent && m.activeTabCount === 1 && m.tabIsActive === true && inside(m.tabBox, m.stripBox),
  };
}

// The full recorded measurement of both surfaces after the interaction settles.
async function measure(page, targetId) {
  return page.evaluate(({ target, query }) => {
    const api = window.CtmSidebarActiveReveal;
    const list = document.getElementById('session-list');
    const strip = document.getElementById('tabbar-scroll');
    const esc = (v) => (window.CSS && CSS.escape ? CSS.escape(String(v)) : String(v));
    const rowGroup = list.querySelector('.session-group[data-session-id="' + esc(target) + '"]');
    const rowItem = list.querySelector('.session-item[data-session-id="' + esc(target) + '"]');
    const tab = document.querySelector('#tabbar .tab[data-session-id="' + esc(target) + '"]');
    const rect = (el) => (el ? el.getBoundingClientRect().toJSON() : null);
    const activeRows = list.querySelectorAll('[data-session-id].active');
    const activeGroups = list.querySelectorAll('.session-group[data-session-id].active');
    const activeTabs = document.querySelectorAll('#tabbar .tab.active[data-session-id]');
    const input = document.getElementById('recent-search');
    const groupIds = [...list.querySelectorAll('.session-group[data-session-id]')].map((n) => n.dataset.sessionId);
    return {
      sortMode: typeof currentActiveSort !== 'undefined' ? currentActiveSort : null,
      groupCount: groupIds.length,
      targetIndex: groupIds.indexOf(String(target)),
      groupHead: groupIds.slice(0, 4),
      groupTail: groupIds.slice(-4),
      activeTab: window._ctmState ? window._ctmState.activeTab : null,
      hash: location.hash,
      searchValue: input ? input.value : null,
      rowPresent: !!rowGroup,
      rowIsActive: rowGroup ? rowGroup.classList.contains('active') : null,
      rowItemIsActive: rowItem ? rowItem.classList.contains('active') : null,
      activeRowCount: activeRows.length,
      activeGroupCount: activeGroups.length,
      listBox: rect(list),
      rowBox: rect(rowGroup),
      listScrollTop: list.scrollTop,
      listScrollHeight: list.scrollHeight,
      listClientHeight: list.clientHeight,
      tabPresent: !!tab,
      tabIsActive: tab ? tab.classList.contains('active') : null,
      activeTabCount: activeTabs.length,
      stripBox: rect(strip),
      tabBox: rect(tab),
      stripScrollLeft: strip.scrollLeft,
      stripScrollWidth: strip.scrollWidth,
      stripClientWidth: strip.clientWidth,
      revealArmed: api ? api.armed() : null,
      revealLog: api ? api.log().slice(-10) : null,
    };
  }, { target: targetId, query: QUERY });
}

function inside(inner, outer, tol = 1) {
  if (!inner || !outer) return false;
  return inner.top >= outer.top - tol
    && inner.bottom <= outer.bottom + tol
    && inner.left >= outer.left - tol
    && inner.right <= outer.right + tol;
}

function recordAnnotations(testInfo, label, m, before, after, settle, expectedId = TARGET_ID) {
  // Also print to the runner's stdout: the line reporter prints neither annotations nor
  // attachments, and the report needs the measured rects and scroll offsets verbatim.
  console.log(`[recent-open-reveal] ${label} measurement ${JSON.stringify({ before, after, settle, measurement: m })}`);
  // Per-assertion outcome, recorded even when the case fails (a hard `expect` stops the test at
  // the first miss, so this is the only place all three are visible together).
  const outcomes = assertionOutcomes(m, expectedId);
  console.log(`[recent-open-reveal] ${label} outcomes ${JSON.stringify(outcomes)}`);
  testInfo.annotations.push({
    type: 'outcome',
    description: `${label}: A1=${outcomes.a1 ? 'PASS' : 'FAIL'} A2=${outcomes.a2 ? 'PASS' : 'FAIL'} A3=${outcomes.a3 ? 'PASS' : 'FAIL'}`,
  });
  testInfo.annotations.push({
    type: 'measurement',
    description: `${label}: activeTab=${m.activeTab} hash=${m.hash} search="${m.searchValue}"`,
  });
  testInfo.annotations.push({
    type: 'measurement',
    description: `${label}: list scrollTop ${before.listScrollTop} -> ${after.listScrollTop} `
      + `(scrollHeight ${m.listScrollHeight}, clientHeight ${m.listClientHeight}); `
      + `row present=${m.rowPresent} active=${m.rowIsActive} rect=${JSON.stringify(m.rowBox)}; `
      + `list rect=${JSON.stringify(m.listBox)}`,
  });
  testInfo.annotations.push({
    type: 'measurement',
    description: `${label}: strip scrollLeft ${before.stripScrollLeft} -> ${after.stripScrollLeft} `
      + `(scrollWidth ${m.stripScrollWidth}, clientWidth ${m.stripClientWidth}); `
      + `tab present=${m.tabPresent} active=${m.tabIsActive} rect=${JSON.stringify(m.tabBox)}; `
      + `strip rect=${JSON.stringify(m.stripBox)}`,
  });
  testInfo.annotations.push({
    type: 'measurement',
    description: `${label}: activeRowCount=${m.activeRowCount} activeGroupCount=${m.activeGroupCount} `
      + `activeTabCount=${m.activeTabCount} revealArmed=${m.revealArmed}`,
  });
  testInfo.annotations.push({
    type: 'measurement',
    description: `${label}: reveal log (last 10)=${JSON.stringify(m.revealLog)}`,
  });
}

// The three required assertions, reported per surface. `soft` keeps every assertion
// running so a failing case reports all three, not just the first miss.
function assertHighlightedInView(testInfo, label, m, expectedId, opts = {}) {
  const check = opts.soft ? expect.soft : expect;

  // 1) the app's own selection state
  check(m.activeTab, `${label}: state.activeTab is the target CTM id`).toBe(expectedId);
  check(m.hash, `${label}: location.hash names the target session`).toBe(`#session=${expectedId}`);

  // 2) exactly one active row in #session-list, fully inside the list box
  check(m.rowPresent, `${label}: the target row is rendered in #session-list`).toBe(true);
  check(m.activeGroupCount, `${label}: exactly one #session-list group row is .active`).toBe(1);
  check(m.rowIsActive, `${label}: the target row carries .active`).toBe(true);
  check(
    inside(m.rowBox, m.listBox),
    `${label}: the target row ${JSON.stringify(m.rowBox)} lies inside #session-list ${JSON.stringify(m.listBox)}`,
  ).toBe(true);

  // 3) exactly one active tab in #tabbar, fully inside #tabbar-scroll
  check(m.tabPresent, `${label}: the target tab is rendered in #tabbar`).toBe(true);
  check(m.activeTabCount, `${label}: exactly one #tabbar session tab is .active`).toBe(1);
  check(m.tabIsActive, `${label}: the target tab carries .active`).toBe(true);
  check(
    inside(m.tabBox, m.stripBox),
    `${label}: the target tab ${JSON.stringify(m.tabBox)} lies inside #tabbar-scroll ${JSON.stringify(m.stripBox)}`,
  ).toBe(true);

  // Keep the recorded values reachable in the report even on pass.
  void testInfo;
}

// ── cases ────────────────────────────────────────────────────────────────────────────────────

test.describe('Recent Sessions open → current item highlighted in view', () => {
  // C1 — live session, the recent row's id IS the CTM id.
  test('C1: opened from a Recent row with the same id is marked active and scrolled into view', async ({ page }, testInfo) => {
    const row = recentRow({ sessionId: TARGET_ID });
    await page.route('**/api/recent-sessions**', (route) => json(route, 200, { sessions: [row], lastActiveProject: null }));
    await page.route('**/api/sessions/search**', (route) => json(route, 200, { results: [row], total: 1 }));

    await openCTM(page);
    await seedLiveSessions(page);
    await parkScrollers(page);

    // Type the distinctive title; both the Active list and the Recent list narrow.
    await page.locator('#recent-search').fill(QUERY);
    await expect(page.locator('#recent-session-list .recent-item')).toHaveCount(1);
    await expect(page.locator('#recent-session-list .recent-item')).toContainText(TARGET_TITLE);
    await expect(page.locator('#recent-session-list .recent-item')).toHaveAttribute('data-active-session-id', TARGET_ID);
    // The reveal must not have been armed by the search box itself (it is not a list gesture, but a
    // typed filter re-renders the list — record the state the click begins from).
    const before = await scrollOffsets(page);

    // REAL mouse click on the result.
    await page.locator('#recent-session-list .recent-item').first().click();
    await waitFrames(page, 2);

    // Clear the box the way a user does.
    await page.locator('#recent-search').click();
    await page.keyboard.press(process.platform === 'darwin' ? 'Meta+a' : 'Control+a');
    await page.keyboard.press('Backspace');
    await expect(page.locator('#recent-search')).toHaveValue('');
    // Let the 150 ms local-search debounce and the 100 ms render debounce land, then a frame.
    await expect(page.locator('#session-list .session-group')).toHaveCount(SESSION_COUNT);
    const settle = await settleScrollables(page);

    const m = await measure(page, TARGET_ID);
    const after = await scrollOffsets(page);
    recordAnnotations(testInfo, 'C1', m, before, after, settle);
    testInfo.attach('c1-measurement.json', {
      body: JSON.stringify({ before, after, measurement: m }, null, 2),
      contentType: 'application/json',
    });

    assertHighlightedInView(testInfo, 'C1', m, TARGET_ID);
  });

  // C2 — live session, the recent row's id is the provider/agent id (differs from the CTM key).
  test('C2: opened from a Recent row whose id differs from the CTM key resolves and reveals the live tab', async ({ page }, testInfo) => {
    const row = recentRow({ sessionId: TARGET_AGENT_ID, provisionalId: TARGET_ID, agentSessionId: TARGET_AGENT_ID });
    await page.route('**/api/recent-sessions**', (route) => json(route, 200, { sessions: [row], lastActiveProject: null }));
    await page.route('**/api/sessions/search**', (route) => json(route, 200, { results: [row], total: 1 }));

    await openCTM(page);
    await seedLiveSessions(page);
    await parkScrollers(page);

    await page.locator('#recent-search').fill(QUERY);
    await expect(page.locator('#recent-session-list .recent-item')).toHaveCount(1);
    await expect(page.locator('#recent-session-list .recent-item')).toContainText(TARGET_TITLE);
    // The row's visible id is the agent id, but its active id is the live CTM key.
    await expect(page.locator('#recent-session-list .recent-item')).toHaveAttribute('data-session-id', TARGET_AGENT_ID);
    await expect(page.locator('#recent-session-list .recent-item')).toHaveAttribute('data-active-session-id', TARGET_ID);
    const before = await scrollOffsets(page);

    await page.locator('#recent-session-list .recent-item').first().click();
    await waitFrames(page, 2);

    await page.locator('#recent-search').click();
    await page.keyboard.press(process.platform === 'darwin' ? 'Meta+a' : 'Control+a');
    await page.keyboard.press('Backspace');
    await expect(page.locator('#recent-search')).toHaveValue('');
    await expect(page.locator('#session-list .session-group')).toHaveCount(SESSION_COUNT);
    const settle = await settleScrollables(page);

    const m = await measure(page, TARGET_ID);
    const after = await scrollOffsets(page);
    recordAnnotations(testInfo, 'C2', m, before, after, settle);
    testInfo.attach('c2-measurement.json', {
      body: JSON.stringify({ before, after, measurement: m }, null, 2),
      contentType: 'application/json',
    });

    assertHighlightedInView(testInfo, 'C2', m, TARGET_ID);
  });

  // C3 — keyboard selection of the result, if the Recent list supports it.
  test('C3: keyboard selection of a Recent result (or a recorded "not supported")', async ({ page }, testInfo) => {
    const row = recentRow({ sessionId: TARGET_ID });
    await page.route('**/api/recent-sessions**', (route) => json(route, 200, { sessions: [row], lastActiveProject: null }));
    await page.route('**/api/sessions/search**', (route) => json(route, 200, { results: [row], total: 1 }));

    await openCTM(page);
    await seedLiveSessions(page);
    await parkScrollers(page);

    await page.locator('#recent-search').fill(QUERY);
    await expect(page.locator('#recent-session-list .recent-item')).toHaveCount(1);

    // Does the Recent list expose a keyboard cursor? The `#recent-search` keydown handler claims
    // Enter/ArrowDown/ArrowUp only to flush the local search; probe for a highlighted result row.
    await page.locator('#recent-search').press('ArrowDown');
    await waitFrames(page, 1);
    const keyboardTarget = await page.evaluate(() => {
      const list = document.getElementById('recent-session-list');
      const nodes = [...list.querySelectorAll('.recent-item[data-session-id]')];
      const highlighted = nodes.filter((n) => n.classList.contains('keyboard-active')
        || n.classList.contains('selected')
        || n.getAttribute('aria-selected') === 'true'
        || n === document.activeElement);
      return { count: nodes.length, highlighted: highlighted.map((n) => n.getAttribute('data-session-id')) };
    });
    testInfo.annotations.push({
      type: 'measurement',
      description: `C3: recent list rows=${keyboardTarget.count} keyboard-highlighted=${JSON.stringify(keyboardTarget.highlighted)}`,
    });

    if (keyboardTarget.highlighted.length === 0) {
      testInfo.annotations.push({ type: 'skip', description: 'C3: keyboard selection not supported by the Recent list' });
      test.skip(true, 'Recent Sessions list does not support keyboard selection (no highlighted row after ArrowDown)');
      return;
    }

    await page.locator('#recent-search').press('Enter');
    await waitFrames(page, 2);
    await page.locator('#recent-search').click();
    await page.keyboard.press(process.platform === 'darwin' ? 'Meta+a' : 'Control+a');
    await page.keyboard.press('Backspace');
    await expect(page.locator('#recent-search')).toHaveValue('');
    await expect(page.locator('#session-list .session-group')).toHaveCount(SESSION_COUNT);
    const settle = await settleScrollables(page);

    const before = { listScrollTop: 0, stripScrollLeft: 0 };
    const m = await measure(page, TARGET_ID);
    const after = await scrollOffsets(page);
    recordAnnotations(testInfo, 'C3', m, before, after, settle);
    testInfo.attach('c3-measurement.json', {
      body: JSON.stringify({ before, after, measurement: m }, null, 2),
      contentType: 'application/json',
    });
    assertHighlightedInView(testInfo, 'C3', m, TARGET_ID);
  });

  // C4 — re-select the session that is ALREADY current, after the user has wheeled both scrollers
  // away from it. This used to FAIL assertions 2 and 3 (the sidebar reveal only armed on an
  // active-id *change*, public/js/sidebar-active-reveal.js:144-148, and the wheel disarmed it,
  // while the strip auto-scroll was skipped once `_tabbarAutoScrollSelectionId` already equalled
  // the active id, public/index.html:28605). The fix: an explicit Recent pick arms the reveal
  // and re-triggers the strip auto-scroll regardless of whether the id changed.
  test('C4: re-opening the ALREADY-CURRENT session from Recent reveals it again', async ({ page }, testInfo) => {
    const row = recentRow({ sessionId: TARGET_ID });
    await page.route('**/api/recent-sessions**', (route) => json(route, 200, { sessions: [row], lastActiveProject: null }));
    await page.route('**/api/sessions/search**', (route) => json(route, 200, { results: [row], total: 1 }));

    await openCTM(page);
    await seedLiveSessions(page); // state.activeTab = ids[0] (a non-target session)
    await parkScrollers(page);

    // 1) Make the target the CURRENT session, via its sidebar row (a real user gesture). Clicking
    // a row scrolls it into view, and the tab strip auto-scrolls to reveal the tab.
    await page.locator(`#session-list .session-item[data-session-id="${TARGET_ID}"]`).click();
    await expect(page.locator(`#session-list .session-item.active[data-session-id="${TARGET_ID}"]`)).toHaveCount(1);
    await expect(page.locator(`#tabbar .tab.active[data-session-id="${TARGET_ID}"]`)).toHaveCount(1);
    const activatedSettle = await settleScrollables(page);
    const activatedOffsets = await scrollOffsets(page);
    const activated = await measure(page, TARGET_ID);

    // 2) Wheel BOTH scrollers away from the current session with real gestures.
    const listWheel = await wheelListToTop(page);
    const stripWheel = await wheelStripToStart(page);
    const parked = await scrollOffsets(page);
    const pre = await measure(page, TARGET_ID);

    // Precondition: both surfaces are now OUT of view.
    expect(parked.listScrollTop, 'C4 precondition: #session-list wheeled to the top').toBeLessThanOrEqual(1);
    expect(parked.stripScrollLeft, 'C4 precondition: #tabbar-scroll wheeled to the start').toBeLessThanOrEqual(1);
    expect(
      inside(pre.rowBox, pre.listBox),
      `C4 precondition: row ${JSON.stringify(pre.rowBox)} is OUT of view in ${JSON.stringify(pre.listBox)}`,
    ).toBe(false);
    expect(
      inside(pre.tabBox, pre.stripBox),
      `C4 precondition: tab ${JSON.stringify(pre.tabBox)} is OUT of view in ${JSON.stringify(pre.stripBox)}`,
    ).toBe(false);

    const before = parked;

    // 3) The user's search interaction: type the title, real-click the Recent row, clear the box.
    await page.locator('#recent-search').fill(QUERY);
    await expect(page.locator('#recent-session-list .recent-item')).toHaveCount(1);
    await expect(page.locator('#recent-session-list .recent-item')).toHaveAttribute('data-active-session-id', TARGET_ID);
    await page.locator('#recent-session-list .recent-item').first().click();
    await waitFrames(page, 2);
    await page.locator('#recent-search').click();
    await page.keyboard.press(process.platform === 'darwin' ? 'Meta+a' : 'Control+a');
    await page.keyboard.press('Backspace');
    await expect(page.locator('#recent-search')).toHaveValue('');
    await expect(page.locator('#session-list .session-group')).toHaveCount(SESSION_COUNT);
    const settle = await settleScrollables(page);

    const m = await measure(page, TARGET_ID);
    const after = await scrollOffsets(page);
    recordAnnotations(testInfo, 'C4', m, before, after, settle, TARGET_ID);
    console.log(`[recent-open-reveal] C4 evidence ${JSON.stringify({ activatedOffsets, activatedSettle: activatedSettle.frames, listWheel, stripWheel, parked, preArmed: pre.revealArmed, preRowVisible: inside(pre.rowBox, pre.listBox), preTabVisible: inside(pre.tabBox, pre.stripBox), activatedRevealLog: activated.revealLog })}`);
    testInfo.annotations.push({
      type: 'measurement',
      description: `C4: after activation offsets=${JSON.stringify(activatedOffsets)}`,
    });
    testInfo.attach('c4-measurement.json', {
      body: JSON.stringify({ activatedOffsets, listWheel, stripWheel, parked, before, after, measurement: m }, null, 2),
      contentType: 'application/json',
    });

    assertHighlightedInView(testInfo, 'C4', m, TARGET_ID);
  });

  // C5 — a sidebar click never moves the list. Selecting an already-current row that is already
  // fully visible (the common case: the user clicks the highlighted row) must leave #session-list
  // exactly where it was, and must not record a module ("own") write.
  test('C5: clicking a visible sidebar row for an already-current session does not move the list', async ({ page }, testInfo) => {
    const row = recentRow({ sessionId: TARGET_ID });
    await page.route('**/api/recent-sessions**', (route) => json(route, 200, { sessions: [row], lastActiveProject: null }));
    await page.route('**/api/sessions/search**', (route) => json(route, 200, { results: [row], total: 1 }));

    await openCTM(page);
    await seedLiveSessions(page);
    await parkScrollers(page);

    // 1) Make the target the CURRENT session via a real click on its sidebar row, then let the
    // activation's own scrolling settle. Whatever moved is the baseline for step 2.
    await page.locator(`#session-list .session-item[data-session-id="${TARGET_ID}"]`).click();
    await expect(page.locator(`#session-list .session-item.active[data-session-id="${TARGET_ID}"]`)).toHaveCount(1);
    await settleScrollables(page);
    const before = await scrollOffsets(page);
    const visible = await measure(page, TARGET_ID);
    expect(
      inside(visible.rowBox, visible.listBox),
      `C5 precondition: the row ${JSON.stringify(visible.rowBox)} is already fully visible in ${JSON.stringify(visible.listBox)}`,
    ).toBe(true);
    const logLength = await page.evaluate(() => window.CtmSidebarActiveReveal.log().length);

    // 2) Click the SAME, already-visible row again. Nothing may move, and no module write may occur.
    await page.locator(`#session-list .session-item[data-session-id="${TARGET_ID}"]`).click();
    await settleScrollables(page);
    const after = await scrollOffsets(page);
    const newEntries = await page.evaluate((n) => window.CtmSidebarActiveReveal.log().slice(n), logLength);
    console.log(`[recent-open-reveal] C5 evidence ${JSON.stringify({ before, after, logLength, newEntries })}`);
    testInfo.annotations.push({
      type: 'measurement',
      description: `C5: #session-list scrollTop ${before.listScrollTop} -> ${after.listScrollTop}; new reveal entries=${JSON.stringify(newEntries)}`,
    });
    testInfo.attach('c5-measurement.json', {
      body: JSON.stringify({ before, after, newEntries }, null, 2),
      contentType: 'application/json',
    });

    expect(after.listScrollTop, 'C5: a sidebar click on a visible row leaves #session-list.scrollTop unchanged').toBe(before.listScrollTop);
    expect(
      newEntries.filter((e) => e.source === 'own'),
      'C5: no module ("own") write is recorded after the sidebar click',
    ).toHaveLength(0);
  });

  // C6 — the user's gesture wins even in the same frame as the pick. As C4, but a real wheel on
  // #session-list is issued immediately after the Recent click, before the reveal's rAF can settle:
  // the pick arms a reveal, the wheel takes ownership before that frame can write, so no
  // `source:"own"` entry may ever follow the wheel's `source:"user"` entry.
  //
  // The search box is deliberately left empty here: a typed query narrows the ACTIVE list to the one
  // matching row (too short to scroll), so a wheel at that instant cannot produce a real scroll. The
  // stubbed /api/recent-sessions already renders the single target row, and an unfiltered active list
  // (44 rows, parked at the top) really scrolls — which is what makes the reverse ordering possible.
  test('C6: a wheel right after the Recent pick owns the list, ahead of the reveal', async ({ page }, testInfo) => {
    const row = recentRow({ sessionId: TARGET_ID });
    await page.route('**/api/recent-sessions**', (route) => json(route, 200, { sessions: [row], lastActiveProject: null }));
    await page.route('**/api/sessions/search**', (route) => json(route, 200, { results: [row], total: 1 }));

    await openCTM(page);
    await seedLiveSessions(page);
    await parkScrollers(page);
    // The Recent list was rendered before the fixture existed; refresh its Active badge so the row
    // carries the same `data-active-session-id` that C1/C2/C4 get from a typed search.
    await page.evaluate(() => refreshRecentActiveSessionBadges());

    // 1) Make the target current, then wheel both scrollers away from it (as C4).
    await page.locator(`#session-list .session-item[data-session-id="${TARGET_ID}"]`).click();
    await expect(page.locator(`#session-list .session-item.active[data-session-id="${TARGET_ID}"]`)).toHaveCount(1);
    await settleScrollables(page);
    await wheelListToTop(page);
    await wheelStripToStart(page);
    const parked = await scrollOffsets(page);
    const pre = await measure(page, TARGET_ID);

    // Preconditions: the target row is out of view and the list really overflows (so the wheel
    // below scrolls it), and the stubbed Recent row is present without any typed query.
    await expect(page.locator('#recent-session-list .recent-item')).toHaveCount(1);
    await expect(page.locator('#recent-session-list .recent-item')).toHaveAttribute('data-active-session-id', TARGET_ID);
    expect(parked.listScrollTop, 'C6 precondition: #session-list parked at the top').toBeLessThanOrEqual(1);
    expect(inside(pre.rowBox, pre.listBox), 'C6 precondition: the target row is OUT of view').toBe(false);
    expect(pre.listScrollHeight, 'C6 precondition: #session-list overflows').toBeGreaterThan(pre.listClientHeight + 100);

    const recentBox = await page.locator('#recent-session-list .recent-item').first().boundingBox();
    const listBox = await page.locator('#session-list').boundingBox();
    const logLength = await page.evaluate(() => window.CtmSidebarActiveReveal.log().length);

    // 2) Real click on the Recent row, then a real wheel down the list with no settling in between.
    await page.mouse.move(recentBox.x + recentBox.width / 2, recentBox.y + recentBox.height / 2);
    await page.mouse.down();
    await page.mouse.up();
    await page.mouse.move(listBox.x + listBox.width / 2, listBox.y + listBox.height / 2);
    await page.mouse.wheel(0, 640);
    await waitFrames(page, 3);
    const afterWheel = await scrollOffsets(page);

    // 3) Let everything settle, then read the whole log slice recorded since the click.
    const settle = await settleScrollables(page);
    const after = await scrollOffsets(page);
    const m = await measure(page, TARGET_ID);
    const newEntries = await page.evaluate((n) => window.CtmSidebarActiveReveal.log().slice(n), logLength);
    const userIndex = newEntries.findIndex((e) => e.source === 'user');
    const ownAfterUser = userIndex >= 0 && newEntries.slice(userIndex + 1).some((e) => e.source === 'own');
    console.log(`[recent-open-reveal] C6 evidence ${JSON.stringify({ parked, afterWheel, after, newEntries, userIndex, ownAfterUser })}`);
    testInfo.annotations.push({
      type: 'measurement',
      description: `C6: parked=${JSON.stringify(parked)} afterWheel=${JSON.stringify(afterWheel)} after=${JSON.stringify(after)} `
        + `userIndex=${userIndex} ownAfterUser=${ownAfterUser} newEntries=${JSON.stringify(newEntries)}`,
    });
    testInfo.attach('c6-measurement.json', {
      body: JSON.stringify({ parked, afterWheel, after, newEntries, settle, measurement: m }, null, 2),
      contentType: 'application/json',
    });

    expect(userIndex, `C6: the wheel recorded a "user" scroll entry (entries=${JSON.stringify(newEntries)})`).toBeGreaterThanOrEqual(0);
    expect(ownAfterUser, 'C6: no module ("own") write follows the user wheel').toBe(false);
  });
});
