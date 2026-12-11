// @ts-check
'use strict';

// Browser proof,
// as amended by the phone transcript view change:
// inside ONE owner turn, everything after the first non-owner note folds into ONE
// collapsed "Session activity" strip, the turn's latest reply stays out under "Latest reply", and the
// strip header is the ONLY way to reveal the members. The Conv view's `Owner view | Everything` pill
// is retired: nothing mounts a `.convo-view-toggle`, nothing flips `html.convo-view-all`, and nothing
// reads or writes localStorage['ctm.convo.view'].
//
// Strip polish (this spec's own acceptance check): the header separates its parts with ' · ' exactly as
// `activityHeaderText` spells them, and a collapsed context note inside the strip is one header row
// tall — no empty band under its label. The measurements below are the browser's own
// (getBoundingClientRect / getComputedStyle), logged so the report can quote them.
//
// Harness: the contract-v4 whole-turn mock + fetch override of ./conversation-windowing.spec.js,
// mounting the real client path (`createConversationView` + `_primeConversationView`) the Conv tab
// boots. That path is the only one that runs stream-view.js's own
// `TurnActivityFold.bindTurnActivity(turnList)` (stream-view.js:5499/5558), which installs the
// delegated strip toggle — so the clicks below are real. The Conv view collapses a prompt-turn's body
// until its header is clicked (stream-view.js `_collapsePromptTurns`), so the turns under test are
// expanded the way ./conversation-prompt-jump and ./conversation-layout.spec.js do
// (`MR.setPromptTurnExpanded`).
//
// `tests/rendering/helpers/conversation-v4-mock.js`'s `buildConversationV4Page` only emits
// prompt/answer turns, so this spec writes its own contract-v4 body (with the two `context_note`
// rows, the stored shape) and serves it through the helper's own `window.__v4.response`
// wrapper. No helper, renderer, CSS or page file is touched.

const { test, expect } = require('@playwright/test');
const { getBaseURL, openCTM, installRenderIsolation } = require('../helpers/terminal-helpers');
const { installConversationV4Mock } = require('../helpers/conversation-v4-mock');
const { buildPhoneAccessHealth } = require('../../../lib/phone-access-health');
installRenderIsolation(test);

const SESSION_ID = 'turn-activity-strip-owner-view';
const OWNER_PROMPT = 'Please rebase the branch and run the gate.';
const FIRST_ANSWER = 'Rebasing now; the gate ran clean.';
const PEER_TEXT = 'Another Claude session sent a message:\n'
  + '<cross-session-message from="uds:/tmp/x.sock" from-name="worker-a" from-mode="prompting">\n'
  + 'please rebase\n'
  + '</cross-session-message>';
const TASK_TEXT = '<task-notification>\n'
  + '<task-id>b0000000a</task-id>\n'
  + '<status>completed</status>\n'
  + '<summary>Background command "gate" completed (exit code 0)</summary>\n'
  + '</task-notification>';
const REPLY_ONE = 'Reply one: pulling the latest main.';
const REPLY_TWO = 'Reply two: the gate is running.';
const FINAL_REPLY = 'Final reply: rebase finished, gate green.';

const T0 = Date.parse('2026-11-15T10:00:00.000Z');
const at = (minutes) => T0 + minutes * 60000;

// The counts half of the header the module actually renders for this fixture. N counts the
// two non-owner notes (peer + task notification); M counts the tail's `responses` entries EXCEPT
// the turn's latest reply, which renders outside the strip. The two consecutive `answer` entries
// (Reply one / Reply two) are ONE `responses` entry — lib/conversation-page-v4.js's server fold and
// public/js/message-renderer's `_turnFromRecord` both coalesce consecutive assistant rows — so M is
// 1, not 2. Measured, not assumed: the report carries the exact string.
const EXPECTED_COUNTS = '2 messages · 1 reply';
const EXPECTED_SENDERS = 'worker-a 1, tasks 1';
const RANGE_RE = /^\d{1,2}:\d{2} [AP]M[–-]\d{1,2}:\d{2} [AP]M$/;

function v4Body() {
  return {
    contractVersion: 4,
    status: 'ready',
    generation: '2',
    hasOlder: false,
    hasNewer: false,
    turnCount: 2,
    rowHwm: { maxRowId: 8, indexSpace: 'global-item-id' },
    turns: [
      {
        turnId: 'turn-owner-1', kind: 'human', ordinal: 0, firstPositionKey: '000001',
        startedAtMs: at(0), endedAtMs: at(5), rowCount: 6, byteCount: 400,
        prompt: { stableKey: 'p1', text: OWNER_PROMPT, createdAtMs: at(-1), provenance: 'human' },
        cursor: '000001|turn-owner-1|2',
        entries: [
          { kind: 'answer', stableKeys: ['a1'], text: FIRST_ANSWER, createdAtMs: at(0), final: false, hiddenReasoningCount: 0 },
          { kind: 'context_note', stableKey: 'n1', provenance: 'peer', text: PEER_TEXT, createdAtMs: at(1) },
          { kind: 'answer', stableKeys: ['a2'], text: REPLY_ONE, createdAtMs: at(2), final: false, hiddenReasoningCount: 0 },
          { kind: 'answer', stableKeys: ['a3'], text: REPLY_TWO, createdAtMs: at(3), final: false, hiddenReasoningCount: 0 },
          { kind: 'context_note', stableKey: 'n2', provenance: 'task_notification', text: TASK_TEXT, createdAtMs: at(4) },
          { kind: 'answer', stableKeys: ['a4'], text: FINAL_REPLY, createdAtMs: at(5), final: true, hiddenReasoningCount: 0 },
        ],
      },
      // A turn with no non-owner note renders NO strip.
      {
        turnId: 'turn-owner-2', kind: 'human', ordinal: 1, firstPositionKey: '000008',
        startedAtMs: at(6), endedAtMs: at(7), rowCount: 2, byteCount: 40,
        prompt: { stableKey: 'p2', text: 'Second owner prompt.', createdAtMs: at(6), provenance: 'human' },
        cursor: '000008|turn-owner-2|2',
        entries: [
          { kind: 'answer', stableKeys: ['b1'], text: 'Second answer, no notes in this turn.', createdAtMs: at(7), final: true, hiddenReasoningCount: 0 },
        ],
      },
    ],
  };
}

/**
 * Mount the Conv view for `SESSION_ID` through the real client path: a visible ad-hoc host, the
 * v4 fetch override, `_primeConversationView`, then expand the prompt-turn bodies (the Conv view
 * collapses them until the reader clicks the header). Mirrors conversation-windowing.spec.js.
 */
async function mountConversationView(page) {
  await page.evaluate(async ({ sessionId, body }) => {
    const realFetch = window.fetch.bind(window);
    window.__turnActivityRealFetch = realFetch;
    window.fetch = async (input, options) => {
      const url = new URL(String(input || ''), location.href);
      if (!url.pathname.includes('/api/session/messages')) return realFetch(input, options);
      if (String(url.searchParams.get('id') || '') !== sessionId) return realFetch(input, options);
      return window.__v4.response(body);
    };
    const host = document.createElement('div');
    host.id = 'turn-activity-host';
    host.className = 'term-container active';
    host.dataset.sessionId = sessionId;
    host.style.cssText = 'width:900px;height:700px;position:fixed;left:240px;top:110px;z-index:10000;';
    const view = createConversationView(sessionId);
    view.style.cssText += ';display:flex;height:700px;min-height:700px;width:100%;overflow-y:auto;';
    host.appendChild(view);
    document.getElementById('terminal-area').appendChild(host);
    _streamState.activeView.set(sessionId, 'conversation');
    // A real Conv-tab open runs this: it un-hides `.conversation-chrome` (`_ensureConversationChrome`
    // builds it hidden while the view is detached), which the strip's own render path needs.
    setConversationSurfaceVisible(sessionId, view, true, { prime: false });
    await _primeConversationView(sessionId, view, { force: true, fresh: true });
    for (const turn of Array.from(document.querySelectorAll('#turn-activity-host .prompt-turn'))) {
      MR.setPromptTurnExpanded(turn, true);
    }
  }, { sessionId: SESSION_ID, body: v4Body() });
}

async function waitForBooted(page) {
  await page.waitForFunction(() => window._ctmState && window._ctmState.ws && window._ctmState.ws.readyState === 1);
  await page.waitForFunction(() => window._ctmState && window._ctmState._serverReady === true && window._ctmState._serverReadyOrchestrated !== false);
}

test.describe('Turn activity strip — the header is the only reveal', () => {
  test.beforeEach(async ({ page }) => {
    await openCTM(page);
    await installConversationV4Mock(page);
  });

  test('folds the tail, reveals members only from the strip header, and keeps them open across a re-render', async ({ page }, testInfo) => {
    await mountConversationView(page);

    const strips = page.locator('#turn-activity-host .turn-activity');
    const headers = page.locator('#turn-activity-host .turn-activity-header');
    const members = page.locator('#turn-activity-host .turn-activity-members').first();

    // Owner view (default): the prompt and the pre-tail answer are on screen.
    await expect(page.locator('#turn-activity-host .prompt-turn').first().locator('.prompt-turn-prompt .msg-text')).toHaveText(OWNER_PROMPT);
    // The `Owner view | Everything` pill is RETIRED — the shared module mounts no view
    // switch anywhere in the chrome row, and nothing flips `html.convo-view-all`.
    await expect(page.locator('.convo-view-toggle')).toHaveCount(0);
    await expect(page.locator('#turn-activity-host .conversation-chrome .convo-view-toggle')).toHaveCount(0);
    await expect(page.locator('html')).not.toHaveClass(/convo-view-all/);
    await expect(page.locator('#turn-activity-host').getByText(FIRST_ANSWER, { exact: false })).toBeVisible();

    // (The pill's right-inset / radius / accent geometry retired with it; the one remaining layout
    // control is measured in tests/rendering/scenarios/mobile-pwa.spec.js's transcript-layout gate.)

    // Exactly ONE strip (the second turn has no non-owner note), one header, members collapsed.
    await expect(strips).toHaveCount(1);
    await expect(headers).toHaveCount(1);
    await expect(headers.first()).toHaveAttribute('aria-expanded', 'false');

    // The DOM header separates its parts with ' · ' in activityHeaderText's order.
    const headerParts = await headers.first().evaluate((el) => {
      const part = (sel) => (el.querySelector(sel)?.textContent || '').replace(/^\s*·\s*/, '');
      return {
        title: part('.turn-activity-title'),
        counts: part('.turn-activity-counts'),
        senders: part('.turn-activity-senders'),
        range: part('.turn-activity-range'),
      };
    });
    const headerText = await headers.first().evaluate((el) => el.textContent);
    // eslint-disable-next-line no-console
    console.log('[turn-activity-strip] DOM header text:', JSON.stringify(headerText));
    expect(headerParts.title).toBe('Session activity');
    expect(headerParts.counts).toBe(EXPECTED_COUNTS);
    expect(headerParts.senders).toBe(EXPECTED_SENDERS);
    expect(headerParts.range).toMatch(RANGE_RE);
    expect(headerText).toBe(`Session activity · ${EXPECTED_COUNTS} · ${EXPECTED_SENDERS} · ${headerParts.range}▶`);
    await expect(headers.first()).not.toContainText('needs you');
    // The range + chevron stay right-aligned at the end of the header row.
    const rangeAlign = await headers.first().evaluate((el) => {
      const chevron = el.querySelector('.turn-activity-chevron').getBoundingClientRect();
      return +(el.getBoundingClientRect().right - chevron.right).toFixed(1);
    });
    expect(rangeAlign).toBeLessThanOrEqual(12);

    // Collapsed: the tail's members (2 context notes + the merged reply run) are hidden.
    await expect(members).toBeHidden();
    await expect(strips.first().locator('.review-msg.context-note')).toHaveCount(2);

    // The latest reply renders OUTSIDE the strip, labelled.
    await expect(page.locator('#turn-activity-host .turn-activity-latest-label')).toHaveCount(1);
    await expect(page.locator('#turn-activity-host .turn-activity-latest-label')).toHaveText('Latest reply');
    await expect(page.locator('#turn-activity-host').getByText(FINAL_REPLY, { exact: false })).toBeVisible();

    await page.screenshot({ path: testInfo.outputPath('owner-view-collapsed.png') });

    // ── expand / collapse by clicking the strip header ─────────────────────────────
    await headers.first().click();
    await expect(headers.first()).toHaveAttribute('aria-expanded', 'true');
    await expect(strips.first()).toHaveClass(/expanded/);
    await expect(members).toBeVisible();
    await expect(members.locator('.review-msg.context-note').first()).toBeVisible();
    await expect(members.getByText(REPLY_ONE, { exact: false })).toBeVisible();

    // A collapsed note inside the strip is exactly ONE header row tall — no empty band
    // under the label (the body is display:none, so the card may not add padding/margin of its own).
    const noteRows = await members.locator('.review-msg.context-note').evaluateAll((els) => els.map((el) => {
      const header = el.querySelector('.msg-header');
      const body = el.querySelector('.msg-text');
      return {
        card: +el.getBoundingClientRect().height.toFixed(1),
        header: +header.getBoundingClientRect().height.toFixed(1),
        padTop: getComputedStyle(el).paddingTop,
        padBottom: getComputedStyle(el).paddingBottom,
        headerMarginBottom: getComputedStyle(header).marginBottom,
        bodyHidden: getComputedStyle(body).display === 'none',
        label: el.textContent.trim().slice(0, 40),
      };
    }));
    // eslint-disable-next-line no-console
    console.log('[turn-activity-strip] collapsed note rows:', JSON.stringify(noteRows));
    expect(noteRows.length).toBe(2);
    for (const row of noteRows) {
      expect(row.bodyHidden).toBe(true);
      expect(row.padTop).toBe('0px');
      expect(row.padBottom).toBe('0px');
      expect(row.headerMarginBottom).toBe('0px');
      expect(row.card - row.header).toBeLessThanOrEqual(1.5);
    }
    await page.screenshot({ path: testInfo.outputPath('owner-view-expanded.png') });

    await headers.first().click();
    await expect(headers.first()).toHaveAttribute('aria-expanded', 'false');
    await expect(members).toBeHidden();

    // ── The header is the ONLY reveal, and a fresh render keeps the strip open ────────
    // `_expandedKeys` is page-lifetime state, so a re-render of the turn list (what a window slice or
    // a live refresh does) must bring the strip back expanded — the behaviour the retired pill owned.
    await headers.first().click();
    await expect(headers.first()).toHaveAttribute('aria-expanded', 'true');
    await expect(members).toBeVisible();
    await expect(members.locator('.review-msg.context-note')).toHaveCount(2);
    await expect(members.locator('.review-msg.context-note').first()).toBeVisible();
    await page.screenshot({ path: testInfo.outputPath('header-reveal.png') });

    // The retired pill was the only reader/writer of localStorage['ctm.convo.view'] — the strip
    // must never touch it.
    expect(await page.evaluate(() => {
      try { return localStorage.getItem('ctm.convo.view'); } catch { return '<blocked>'; }
    })).toBe(null);

    await page.evaluate(async (sid) => {
      const conv = document.querySelector('#turn-activity-host .conversation-view');
      await _primeConversationView(sid, conv, { force: true });
      for (const turn of Array.from(document.querySelectorAll('#turn-activity-host .prompt-turn'))) {
        MR.setPromptTurnExpanded(turn, true);
      }
    }, SESSION_ID);
    await expect(page.locator('#turn-activity-host .turn-activity')).toHaveCount(1);
    await expect(page.locator('#turn-activity-host .turn-activity-header').first()).toHaveAttribute('aria-expanded', 'true');
    await expect(page.locator('#turn-activity-host .turn-activity-members').first()).toBeVisible();
    await expect(page.locator('#turn-activity-host .turn-activity-members .review-msg.context-note')).toHaveCount(2);

    // ── and only the header closes it again ──────────────────────────────────────────────────────
    await page.locator('#turn-activity-host .turn-activity-header').first().click();
    await expect(page.locator('#turn-activity-host .turn-activity-header').first()).toHaveAttribute('aria-expanded', 'false');
    await expect(page.locator('#turn-activity-host .turn-activity-members').first()).toBeHidden();

    // ── a reload starts collapsed: the fold state is page-lifetime, never persisted, and the reload
    //    mounts no view switch ──────────────────────────────────────────────────────────
    await page.reload({ waitUntil: 'domcontentloaded' });
    await waitForBooted(page);
    await installConversationV4Mock(page);
    await mountConversationView(page);
    await expect(page.locator('#turn-activity-host .turn-activity')).toHaveCount(1);
    await expect(page.locator('#turn-activity-host .turn-activity-header').first()).toHaveAttribute('aria-expanded', 'false');
    await expect(page.locator('#turn-activity-host .turn-activity-members').first()).toBeHidden();
    await expect(page.locator('.convo-view-toggle')).toHaveCount(0);
    await expect(page.locator('html')).not.toHaveClass(/convo-view-all/);
  });

  test('a turn with no non-owner note renders no strip', async ({ page }) => {
    await mountConversationView(page);
    // Both turns render; only the first (peer + task notes) folds.
    await expect(page.locator('#turn-activity-host .prompt-turn')).toHaveCount(2);
    await expect(page.locator('#turn-activity-host .turn-activity')).toHaveCount(1);
    await expect(page.locator('#turn-activity-host').getByText('Second answer, no notes in this turn.', { exact: false })).toBeVisible();
  });
});

// ── Phone transcript layout control ────────────────────────────────────────────────────────────────
// Browser gate: the phone
// transcript has exactly ONE layout control — a two-segment group whose labels never change and whose
// state rides on `aria-pressed` — and it is honest in the DEFAULT (collapsed) state, which the retired
// `Owner view | Everything` pill was not (its only effect lived inside a collapsed subtree).
//
// This proof used to live inside two frozen render specs and is relocated here, whole and unweakened:
//   * mobile-pwa.spec.js's transcript-layout gate (the group/labels/aria-pressed geometry), and
//   * mobile-home-layout.spec.js's topbar→control→transcript geometry (the control is a `<div
//     role="group">` that exactly fills the one row between `#detail-view > .detail-topbar` and
//     `#detail-messages`, ≥ 44 px, full width, last row above the transcript).
// Both files are frozen, so the natural home for transcript-layout cases carries the assertions now.
const PHONE_LAYOUT_SESSION = 'session-waiting';

// Mount the phone detail view for PHONE_LAYOUT_SESSION: the same shape the frozen phone specs used —
// a stubbed phone principal, a one-card standup, and the two-message transcript. `/api/auth/identity`
// is the real server's answer merged with the stubbed `auth` so the phone's private scope binds the
// phone lease (not the loopback owner) and the page renders.
async function routePhoneStandup(page) {
  const json = (route, body, status = 200) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });
  const auth = {
    authenticated: true, isLoopback: false, deviceId: 'device_phone', tokenLabel: 'Owner iPhone',
    scopes: ['read', 'respond', 'create'], stepUpFresh: false, source: 'device-token',
  };
  const remote = {
    ok: true, connected: false, configured: true, current_origin: '',
    capabilities: { hosted_pairing: false },
    instance: { id: 'ctm_test', relay_account_id: 'acct_test', mobile_url: 'https://m.memda.sh' },
    relay: { mobile_url: 'https://m.memda.sh', status: 'local_ready', outbound_only: true },
  };
  await page.addInitScript(() => {
    window.__CTM_MOBILE_TEST_DISABLE_SW = true;
    window.__CTM_MOBILE_TEST_DISABLE_WS = true;
  });
  await page.route('**/api/auth/me', (route) => json(route, { auth }));
  await page.route('**/api/auth/identity', async (route) => {
    const headers = { ...route.request().headers() };
    delete headers['if-none-match'];
    const real = await route.fetch({ headers });
    if (!real.ok()) return route.fulfill({ response: real });
    const body = await real.json();
    return json(route, { ...body, auth });
  });
  await page.route('**/api/auth/ws-ticket', (route) => json(route, { ok: true, ticket: 'ticket-device_phone' }));
  await page.route('**/api/sessions/standup**', (route) => json(route, {
    generatedAt: new Date().toISOString(),
    counts: { total: 1, needs_user: 1, running: 0, ready_review: 0, continue_later: 0 },
    lanes: [],
    sessions: [{
      id: PHONE_LAYOUT_SESSION, title: 'phone access', agent: 'claude', provider: 'anthropic',
      model: 'claude-sonnet-4-6', project: '/Users/test/ws/project/phone', branch: 'phone',
      lane: 'needs_user', status: 'waiting_input', actionLabel: 'Respond',
      goal: 'Run npm test before commit?', evidence: ['waiting input'], lastActivity: new Date().toISOString(),
    }],
  }));
  await page.route('**/api/remote/status', (route) => json(route, remote));
  await page.route('**/api/phone/health', (route) => json(route,
    buildPhoneAccessHealth({ auth, origin: new URL(route.request().url()).origin, remote })));
  await page.route('**/api/session/messages**', (route) => json(route, [
    { role: 'user', text: 'Please implement the phone access UI.', timestamp: new Date().toISOString() },
    { role: 'assistant', text: 'I added the mobile PWA shell and tests.', timestamp: new Date().toISOString() },
  ]));
}

// A segment tap SETS its mode (re-tapping the segment already in force is a no-op), so unlike the
// retired label-flipping chip this is idempotent.
async function setPhoneLayout(page, mode) {
  const segment = page.locator(`#detail-timeline-toggle [data-timeline-mode="${mode}"]`);
  await expect(segment).toHaveCount(1);
  await segment.click();
  await expect(segment).toHaveAttribute('aria-pressed', 'true');
}

test.describe('Phone transcript layout control', () => {
  test('phone session detail has one honest transcript layout control (By prompt | Full log)', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await routePhoneStandup(page);

    await page.goto(`${getBaseURL()}/m/`);
    await page.locator('.session-row[data-open-session="session-waiting"]').click();
    await expect(page.locator('#detail-view')).toHaveClass(/active/);
    await expect(page.locator('#detail-status')).toHaveText('Needs You');

    // The retired pill is gone from this page, and nothing flips `html.convo-view-all`.
    await expect(page.locator('.convo-view-toggle')).toHaveCount(0);
    await expect(page.locator('html')).not.toHaveClass(/convo-view-all/);

    // Exactly ONE control — a group with a fixed accessible name, two fixed-noun segments,
    // and the state in `aria-pressed` (never in the label).
    const group = page.locator('[role="group"][aria-label="Transcript layout"]');
    await expect(group).toHaveCount(1);
    await expect(group).toHaveId('detail-timeline-toggle');
    // …and it is NOT the old inline header chip: the topbar action row holds only the status chip.
    await expect(page.locator('.detail-topbar-actions #detail-timeline-toggle')).toHaveCount(0);
    await expect(page.locator('.detail-topbar-actions .state-chip')).toHaveCount(1);
    const byPrompt = group.locator('[data-timeline-mode="conversation"]');
    const fullLog = group.locator('[data-timeline-mode="normal"]');
    await expect(byPrompt).toHaveCount(1);
    await expect(fullLog).toHaveCount(1);
    await expect(byPrompt).toHaveText('By prompt');
    await expect(fullLog).toHaveText('Full log');
    await expect(group).toHaveAttribute('data-mode', 'conversation');
    await expect(byPrompt).toHaveAttribute('aria-pressed', 'true');
    await expect(fullLog).toHaveAttribute('aria-pressed', 'false');
    await expect(page.locator('#detail-messages')).toHaveAttribute('data-timeline-mode', 'conversation');

    // Default/collapsed state + the phone-home geometry: the control is a visible full-width
    // >= 44 px `<div role="group">` row that is the LAST row between the topbar and the transcript —
    // it exactly fills the gap the retired pill left — the segment in force already carries the accent
    // + weight, and the turn below really is collapsed, so what the control says is what the reader
    // sees without expanding.
    const groupedTurn = page.locator('#detail-messages .prompt-turn').first();
    await expect(groupedTurn).not.toHaveClass(/expanded/);
    const control = await page.evaluate(() => {
      const el = document.querySelector('#detail-view > #detail-timeline-toggle');
      const active = el.querySelector('[data-timeline-mode="conversation"]');
      const inactive = el.querySelector('[data-timeline-mode="normal"]');
      const topbar = document.querySelector('#detail-view > .detail-topbar').getBoundingClientRect();
      const box = el.getBoundingClientRect();
      const messages = document.querySelector('#detail-messages').getBoundingClientRect();
      const cs = (n) => getComputedStyle(n);
      return {
        tag: el.tagName,
        role: el.getAttribute('role'),
        height: +box.height.toFixed(1),
        width: +box.width.toFixed(1),
        viewWidth: window.innerWidth,
        top: box.top,
        bottom: box.bottom,
        headerBottom: topbar.bottom,
        messagesTop: messages.top,
        insideRow: box.top >= topbar.bottom - 1 && box.bottom <= messages.top + 1,
        gapBelow: +(messages.top - box.bottom).toFixed(1),
        gapAbove: +(box.top - topbar.bottom).toFixed(1),
        activeInk: cs(active).color,
        inactiveInk: cs(inactive).color,
        activeWeight: cs(active).fontWeight,
        inactiveWeight: cs(inactive).fontWeight,
      };
    });
    // eslint-disable-next-line no-console
    console.log('[turn-activity-strip] phone transcript layout control (collapsed default):', JSON.stringify(control));
    expect(control.tag).toBe('DIV');
    expect(control.role).toBe('group');
    expect(control.height).toBeGreaterThanOrEqual(44);
    expect(control.width).toBeGreaterThanOrEqual(control.viewWidth - 1);
    expect(control.insideRow).toBe(true);
    // The control is the LAST row before the transcript — the full-width row the pill used to occupy:
    // topbar.bottom … control … messages.top, no gap at either seam.
    expect(control.gapBelow).toBeLessThanOrEqual(1);
    expect(control.top).toBeGreaterThanOrEqual(control.headerBottom - 1);
    expect(control.bottom).toBeLessThanOrEqual(control.messagesTop + 1);
    expect(Math.abs((control.messagesTop - control.headerBottom) - control.height)).toBeLessThanOrEqual(1);
    expect(control.activeInk).not.toBe(control.inactiveInk);
    expect(Number(control.activeWeight)).toBeGreaterThan(Number(control.inactiveWeight));

    // By prompt is the default layout: one collapsed prompt-turn per owner prompt.
    await expect(page.locator('#detail-messages .prompt-turn')).toHaveCount(1);
    await expect(page.locator('#detail-messages .message-row')).toHaveCount(0);
    await expect(groupedTurn.locator('.prompt-turn-header')).toHaveAttribute('aria-expanded', 'false');
    await expect(groupedTurn.locator('.prompt-turn-response')).toBeHidden();
    await groupedTurn.locator('.prompt-turn-chevron').click();
    await expect(groupedTurn).toHaveClass(/expanded/);
    await expect(groupedTurn.locator('.prompt-turn-header')).toHaveAttribute('aria-expanded', 'true');
    await expect(groupedTurn.locator('.prompt-turn-response')).toBeVisible();

    // Full log: the flat per-message transcript. The labels do not move; `aria-pressed`/`data-mode` do.
    await setPhoneLayout(page, 'normal');
    await expect(byPrompt).toHaveText('By prompt');
    await expect(fullLog).toHaveText('Full log');
    await expect(byPrompt).toHaveAttribute('aria-pressed', 'false');
    await expect(fullLog).toHaveAttribute('aria-pressed', 'true');
    await expect(group).toHaveAttribute('data-mode', 'normal');
    await expect(page.locator('.convo-view-toggle')).toHaveCount(0);
    await expect(page.locator('#detail-messages')).toHaveAttribute('data-timeline-mode', 'normal');
    await expect(page.locator('#detail-messages')).not.toHaveAttribute('role', 'feed');
    await expect(page.locator('#detail-messages .prompt-turn')).toHaveCount(0);
    await expect(page.locator('#detail-messages .message-row')).toHaveCount(2);
    await expect(page.locator('#detail-messages .message-row.self .message-body')).toContainText('Please implement the phone access UI.');
    await expect(page.locator('#detail-messages .message-row.assistant .message-body')).toContainText('I added the mobile PWA shell and tests.');

    // Back to By prompt: `role="feed"` returns, and re-tapping the segment already in force is a no-op.
    await setPhoneLayout(page, 'conversation');
    await expect(page.locator('#detail-messages')).toHaveAttribute('data-timeline-mode', 'conversation');
    await expect(page.locator('#detail-messages')).toHaveAttribute('role', 'feed');
    await expect(page.locator('#detail-messages .prompt-turn')).toHaveCount(1);
    await byPrompt.click();
    await expect(byPrompt).toHaveAttribute('aria-pressed', 'true');
    await expect(group).toHaveAttribute('data-mode', 'conversation');
    await expect(page.locator('#detail-messages')).toHaveAttribute('data-timeline-mode', 'conversation');
  });
});
