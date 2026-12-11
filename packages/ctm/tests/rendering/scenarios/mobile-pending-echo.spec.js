// @ts-check
//
// A phone-width (390x844) proof for the stale "Sent from phone" echo block: a server submission row in
// status `queued_by_agent` whose 240-char `text_preview` is cut MID-TOKEN inside a trailing
// `[Image #1: "…"]` attachment token, a transcript that already holds the full prompt as a real
// `user_prompt` turn, and a NEWER human prompt after it. The phone must draw no echo — but must
// still draw one when the prompt is genuinely queued (case 2), and must not be fooled by a role-'user'
// `context_note` row that is not a prompt turn (case 3).
//
// `mobile-pwa.spec.js` is size-frozen (`packages/ctm/lint/file-size-freeze.json`), so this file
// carries its own trimmed API mock, in the same style as `mobile-status-count-filter.spec.js` (which
// also moved out of a frozen file): it names no repository path, answers the endpoints the phone shell
// boots with plus the ones this scenario reaches, and lets anything else fall through to the harness's
// own dev server.
//
// `smoke` in tests/rendering/playwright.config.js matches this file, so `render-ungated-lint` counts it
// as gated.
//
// Generic data only: no owner prompt text and no session names from real data.

const { test, expect } = require('@playwright/test');
const fs = require('fs').promises;
const { getBaseURL, installRenderIsolation } = require('../helpers/terminal-helpers');
installRenderIsolation(test);

test.afterEach(async ({ page }) => {
  await page.unrouteAll({ behavior: 'wait' });
});

async function json(route, body, status = 200) {
  await route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });
}

const SESSION_ID = 'session-echo';
// On the phone's OWN clock: the observed record was read 16 min after the queued row was
// accepted, its prompt turn landed 14 s after that, and the newer human prompt arrived 4 min before the
// read. All three sit inside the 30-min echo horizon (`REMOTE_SUBMISSION_PROMPT_ECHO_MAX_AGE_MS`), so the
// age backstop never hides the row on its own — only the fix under test can.
const NOW = Date.now();
const ACCEPTED_AT = NOW - 16 * 60 * 1000;
const PROMPT_TURN_AT = ACCEPTED_AT + 14 * 1000;
const NEWER_AT = NOW - 4 * 60 * 1000;

// The submitted text, exactly as the phone builds it: the body then the attachment token
// `mobileAttachmentReference` appends (public/m/app.js). Synthetic text only.
const ATTACHMENT_TOKEN = '[Image #1: "/data/long-path/x.png"]';
const PROMPT_BASE = (() => {
  const sentence = 'Please review the screenshot I attached from my phone and tell me whether the sticky block above the newer turn is still stale for this session.';
  let out = '';
  while (out.length < 210) out += `${sentence} `;
  return out.trim().slice(0, 210).replace(/\s+$/, '');
})();
const FULL_PROMPT = `${PROMPT_BASE} ${ATTACHMENT_TOKEN}`.replace(/\s+/g, ' ').trim();
// The server's own preview (lib/remote-relay-store.js: whitespace-collapsed, trimmed, 240 chars) — which
// for this prompt lands MID-TOKEN inside the attachment token.
const TEXT_PREVIEW = FULL_PROMPT.replace(/\s+/g, ' ').trim().slice(0, 240);
const NEWER_PROMPT = 'Now please summarise the phone layout changes you made.';

// Guard the fixture's own shape: the preview must be a genuine mid-token cut, or the repro proves nothing.
test.beforeAll(() => {
  expect(TEXT_PREVIEW).toHaveLength(240);
  expect(TEXT_PREVIEW).toMatch(/\[Image #1: "\/data\/long-path\/x$/);
  expect(FULL_PROMPT).toContain(ATTACHMENT_TOKEN);
  expect(FULL_PROMPT.length).toBeGreaterThan(TEXT_PREVIEW.length);
});

function submissionRow(overrides) {
  return {
    message_id: 'phone-echo-row',
    session_id: SESSION_ID,
    message_type: 'session.send_message',
    text_hash: 'phone-echo-hash',
    text_preview: TEXT_PREVIEW,
    status: 'queued_by_agent',
    result: { message: 'The agent queued this prompt for its next turn.' },
    created_at: ACCEPTED_AT,
    updated_at: ACCEPTED_AT,
    accepted_at: ACCEPTED_AT,
    ...overrides,
  };
}

// The phone shell's boot surface plus the detail-view reads this scenario reaches. Copied in the trimmed
// style of mobile-status-count-filter.spec.js (it must stay self-contained; the mobile-pwa mock is frozen).
async function routeMobileApi(page, options = {}) {
  const standupSessions = options.standupSessions || [{
    id: SESSION_ID,
    title: 'echo fixture session',
    agent: 'claude',
    provider: 'anthropic',
    model: 'claude-sonnet-4-6',
    project: '/tmp/echo-fixture',
    cwd: '/tmp/echo-fixture',
    branch: 'fixture',
    lane: 'running',
    status: 'running',
    actionLabel: 'Open',
    goal: 'Fixture session for the pending-echo proof.',
    lastActivity: new Date(ACCEPTED_AT).toISOString(),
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
  });
  await page.route('**/api/auth/me', (route) => json(route, { auth: authPayload }));
  // The phone's private scope proves itself with ONE atomic identity read; carry the stubbed phone
  // principal on top of the real server's manifest half (same shape as mobile-status-count-filter.spec.js).
  await page.route('**/api/auth/identity', async (route) => {
    const headers = { ...route.request().headers() };
    delete headers['if-none-match'];
    const real = await route.fetch({ headers });
    if (!real.ok()) return route.fulfill({ response: real });
    return json(route, { ...(await real.json()), auth: authPayload });
  });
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
  await page.route('**/api/remote/submissions**', (route) => json(route, {
    ok: true,
    submissions: options.remoteSubmissions || [],
  }));
  await page.route('**/api/session/messages**', (route) => json(route, options.sessionMessages || []));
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
  await page.route('**/api/projects', (route) => json(route, [
    { id: 'echo-fixture', path: '/tmp/echo-fixture', exists: true },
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
}

/** Open the fixture session's detail view and wait for the transcript to paint. */
async function openEchoSession(page, expectText) {
  await page.goto(`${getBaseURL()}/m/`);
  const row = page.locator(`.session-row[data-open-session="${SESSION_ID}"]`);
  await expect(row).toBeVisible();
  await row.click();
  await expect(page.locator('#detail-view')).toHaveClass(/active/);
  if (expectText) await expect(page.locator('#detail-messages')).toContainText(expectText);
}

/**
 * Is any "Sent from phone" echo row positioned AFTER the newest `.prompt-turn`?
 * A row drawn below a newer turn is exactly the stale-block shape.
 */
function echoRowAfterNewestPromptTurn(page) {
  return page.evaluate(() => {
    const turns = Array.from(document.querySelectorAll('#detail-messages .prompt-turn'));
    if (!turns.length) return false;
    const newest = turns[turns.length - 1];
    const echoes = Array.from(document.querySelectorAll('#detail-messages .remote-submission-row'))
      .filter((row) => /Sent from phone/.test(row.textContent || ''));
    return echoes.some((row) => (newest.compareDocumentPosition(row) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0);
  });
}

test.describe('Phone pending-echo supersede', () => {
  // Pre-fix this renders the stale "Sent from phone" block below the newer You card.
  test('phone hides a stale "Sent from phone" echo whose preview was cut mid attachment token', async ({ page }, testInfo) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await routeMobileApi(page, {
      remoteSubmissions: [
        submissionRow({ message_id: 'phone-echo-queued' }),
        submissionRow({
          message_id: 'phone-echo-durable',
          text_hash: 'phone-echo-durable-hash',
          text_preview: NEWER_PROMPT,
          status: 'durable_user_message_seen',
          result: { message: 'The agent transcript now contains this phone reply.' },
          created_at: NEWER_AT,
          updated_at: NEWER_AT,
          accepted_at: NEWER_AT,
        }),
      ],
      sessionMessages: [
        // The transcript page's own row shape (lib/session-messages-page.js `_v2RowToMessage`): a real
        // prompt turn is `kind: 'user_prompt'` with `provenance: 'human'`, carrying the COMPLETE token.
        { role: 'user', kind: 'user_prompt', provenance: 'human', text: FULL_PROMPT, timestamp: new Date(PROMPT_TURN_AT).toISOString(), uuid: 'turn-1-user' },
        { role: 'assistant', text: 'I read the screenshot and the layout is correct now.', timestamp: new Date(PROMPT_TURN_AT + 11000).toISOString(), uuid: 'turn-1-assistant' },
        { role: 'user', kind: 'user_prompt', provenance: 'human', text: NEWER_PROMPT, timestamp: new Date(NEWER_AT).toISOString(), uuid: 'turn-2-user' },
      ],
    });
    await openEchoSession(page, NEWER_PROMPT);
    await expect(page.locator('#detail-messages .prompt-turn')).toHaveCount(2);

    const shot = testInfo.outputPath('phone-sent-stale-ac3a.png');
    await page.screenshot({ path: shot });
    await testInfo.attach('phone-sent-stale-ac3a', { path: shot, contentType: 'image/png' });
    // The capture's own text, written beside the PNG, so the two artefacts can be read against
    // each other without a raster reader. Outside the tree:
    // testInfo.outputPath is CTM_RENDER_OUTPUT_DIR.
    const textPath = testInfo.outputPath('phone-sent-stale-ac3a-text.txt');
    await fs.writeFile(textPath, await page.locator('#detail-view').innerText());
    await testInfo.attach('phone-sent-stale-ac3a-text', { path: textPath, contentType: 'text/plain' });

    // No echo row at all.
    await expect(page.locator('#detail-messages .remote-submission-row', { hasText: 'Sent from phone' })).toHaveCount(0);
    // And no echo row positioned after the newest .prompt-turn.
    expect(await echoRowAfterNewestPromptTurn(page)).toBe(false);
    // Nothing in the block still names the queued prompt or its server copy.
    await expect(page.locator('#detail-messages')).not.toContainText('Sent from phone');
    await expect(page.locator('#composer-status')).toHaveText('');
  });

  // The row still works when the prompt is genuinely queued: the transcript has no matching turn and no
  // newer prompt follows, so the echo is shown (and correctly sits last).
  test('phone still shows a "Sent from phone" echo while the prompt is genuinely queued', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await routeMobileApi(page, {
      remoteSubmissions: [submissionRow({ message_id: 'phone-echo-still-queued' })],
      sessionMessages: [
        { role: 'user', kind: 'user_prompt', provenance: 'human', text: 'An earlier prompt that is not the queued one.', timestamp: new Date(ACCEPTED_AT - 3600000).toISOString(), uuid: 'older-1-user' },
        { role: 'assistant', text: 'An earlier answer.', timestamp: new Date(ACCEPTED_AT - 3590000).toISOString(), uuid: 'older-1-assistant' },
      ],
    });
    await openEchoSession(page, 'An earlier prompt that is not the queued one.');

    const echo = page.locator('#detail-messages .remote-submission-row', { hasText: 'Sent from phone' });
    await expect(echo).toHaveCount(1);
    await expect(echo).toContainText('Sent from phone');
    // The preview's mid-token cut is still what the row carries.
    await expect(echo).toContainText('/data/long-path/x');
    // Correctly last: with no newer prompt turn, the echo is positioned after the only turn.
    expect(await echoRowAfterNewestPromptTurn(page)).toBe(true);
  });

  // A role-'user' `context_note` row (a task notification, a [CTM] notice) is NOT a prompt turn and
  // must never be read as evidence that the queue drained past a genuinely queued echo.
  test('phone keeps a queued echo visible when only a context_note user row lands after it', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    const note = '[CTM] Task notification: the nightly gate finished on the fixture box.';
    await routeMobileApi(page, {
      remoteSubmissions: [submissionRow({ message_id: 'phone-echo-context-note' })],
      sessionMessages: [
        { role: 'assistant', text: 'Recorded the task notification.', timestamp: new Date(ACCEPTED_AT + 60000).toISOString(), uuid: 'note-0-assistant' },
        { role: 'user', kind: 'context_note', provenance: 'automation', text: note, timestamp: new Date(ACCEPTED_AT + 300000).toISOString(), uuid: 'note-1-user' },
      ],
    });
    await openEchoSession(page, note);

    const echo = page.locator('#detail-messages .remote-submission-row', { hasText: 'Sent from phone' });
    await expect(echo).toHaveCount(1);
    await expect(echo).toContainText('Sent from phone');
  });
});
